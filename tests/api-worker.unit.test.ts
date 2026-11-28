import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

const require = createRequire(import.meta.url);
const tempRoot = path.resolve(os.tmpdir());
const fixturePrefix = "ait-api-transport-";
const owned = new Set<string>();
const retained = new Set<string>();
let transportTestTimedOut = false;

function compiledWorker(): string {
  return path.join(path.dirname(require.resolve("ait-core")), "api", "worker.js");
}

function directory(): string {
  const root = fs.mkdtempSync(path.join(tempRoot, fixturePrefix));
  owned.add(root);
  return root;
}

beforeEach(() => {
  if (transportTestTimedOut) throw new Error("Prior transport timeout retained a live original worker fixture; later tests are blocked");
});

afterEach((context) => {
  const errors = context.task.result?.errors?.map((error) => error.message) ?? [];
  const timedOut = errors.some((message) => /timed out|timeout of/i.test(message));
  if (timedOut || context.task.result?.state === "fail") {
    if (timedOut) transportTestTimedOut = true;
    const diagnostic = directory();
    for (const root of owned) retained.add(root);
    fs.writeFileSync(path.join(diagnostic, "retained-test-result.json"), JSON.stringify({
      test: context.task.name, timedOut, roots: [...owned], errors, retained: true,
    }, null, 2) + "\n");
    console.error(JSON.stringify({ transportTest: context.task.name, timedOut, diagnostic, retainedRoots: [...owned] }));
  }
  // A runner timeout does not establish that the original worker has exited.
  if (transportTestTimedOut) return;
  for (const root of owned) {
    if (retained.has(root)) continue;
    if (path.dirname(root) !== tempRoot || !path.basename(root).startsWith(fixturePrefix)) {
      throw new Error("Unsafe transport fixture cleanup");
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  owned.clear();
});

interface OperationRequest {
  cwd: string;
  operation: string;
  operationId: string;
  input: unknown;
  credentialEnabled: boolean;
}

function hasKind(message: unknown, kind: string): message is Record<string, unknown> {
  return message !== null && typeof message === "object" && (message as { kind?: unknown }).kind === kind;
}

function isCredentialMessage(message: unknown): message is { kind: "credential"; requestId: string; request: unknown } {
  return hasKind(message, "credential") && typeof message.requestId === "string";
}

async function runWorker(
  entry: string,
  workerData: OperationRequest,
  respond?: (worker: Worker, requestId: string) => void,
): Promise<unknown[]> {
  const worker = new Worker(entry, { workerData, stdout: true, stderr: true });
  const messages: unknown[] = [];
  worker.on("message", (message: unknown) => {
    messages.push(message);
    if (isCredentialMessage(message)) respond?.(worker, message.requestId);
  });
  worker.stdout?.resume();
  worker.stderr?.resume();
  const exit = await new Promise<number>((resolve, reject) => {
    worker.once("error", reject);
    worker.once("exit", resolve);
  });
  expect(exit).toBe(0);
  return messages;
}

function results(messages: unknown[]): unknown[] {
  return messages.filter((message) => hasKind(message, "result"));
}

const credentialRequest = {
  url: "https://example.invalid/repo.git", operation: "read", reason: "missing", attempt: 1, canStore: true,
};
const credentials = { username: "alice", password: "bridge-secret", storage: "store" };
const credentialOperation = `
export async function executeOperation() {
  const credential = await globalThis.credential(${JSON.stringify(credentialRequest)});
  return { cancelled: credential === null };
}`;

function controlledWorker(operations: string, setup?: string): { entry: string; request: OperationRequest } {
  const root = directory();
  for (const part of ["api", "git", "foundation"]) fs.mkdirSync(path.join(root, part));
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  const compiled = path.join(root, "api", "worker.js");
  fs.copyFileSync(compiledWorker(), compiled);
  fs.writeFileSync(path.join(root, "api", "operations.js"), operations);
  fs.writeFileSync(path.join(root, "git", "credentials.js"), `
export function withGitAuthentication(options, work) {
  globalThis.credential = options.onCredential;
  return work();
}`);
  fs.writeFileSync(path.join(root, "foundation", "progress.js"), `
export function withProgress(listener, work) {
  globalThis.reportControlledProgress = listener;
  return work();
}`);
  const request: OperationRequest = {
    cwd: root, operation: "controlled.credential", operationId: "controlled-1", input: {}, credentialEnabled: true,
  };
  if (setup === undefined) return { entry: compiled, request };

  const entry = path.join(root, "worker-fixture.mjs");
  fs.writeFileSync(entry, `${setup}\nawait import("./api/worker.js");\n`);
  return { entry, request };
}

function respond(worker: Worker, requestId: string, response: unknown, error?: string): void {
  worker.postMessage({ kind: "credential-response", requestId, response, ...(error === undefined ? {} : { error }) });
}

describe("unit_api_worker", () => {
  it("imports the compiled worker on the main thread without adding listeners or files", () => {
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
import assert from "node:assert/strict";
import fs from "node:fs";
const events = ["uncaughtException", "unhandledRejection"];
const listeners = events.map((event) => process.listenerCount(event));
const files = fs.readdirSync(process.cwd());
await import(process.argv[1]);
assert.deepEqual(events.map((event) => process.listenerCount(event)), listeners);
assert.deepEqual(fs.readdirSync(process.cwd()), files);
`, pathToFileURL(compiledWorker()).href], { cwd: directory(), encoding: "utf8", timeout: 10_000, windowsHide: true });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe("");
    expect(child.stderr).toBe("");
  });

  it("a real worker reports invalid business input through one failure result and actual progress", async () => {
    const messages = await runWorker(compiledWorker(), {
      cwd: directory(), operation: "version.status", operationId: "invalid-version", input: { version: "invalid" }, credentialEnabled: false,
    });
    expect(results(messages)).toEqual([{ kind: "result", result: {
      ok: false, code: "USAGE_ERROR", error: expect.stringContaining("版本名须为vMAJOR.MINOR"),
      details: { effect: "none", retryable: false, issues: [] },
    } }]);
    expect(messages).toContainEqual({ kind: "progress", event: {
      operation: "version.status", operationId: "invalid-version", stage: "validate", status: "failed",
    } });
  });

  it.each([
    { name: "cancellation", response: null, error: undefined, result: { ok: true, data: { cancelled: true } } },
    { name: "credentials", response: credentials, error: undefined, result: { ok: true, data: { cancelled: false } } },
    { name: "callback failure", response: null, error: "Git credential callback failed",
      result: { ok: false, code: "INTERNAL_ERROR", error: "Git credential callback failed" } },
    { name: "invalid response", response: "invalid", error: undefined,
      result: { ok: false, code: "INTERNAL_ERROR", error: "Git credential callback failed" } },
    { name: "invalid storage", response: { ...credentials, storage: "invalid" }, error: undefined,
      result: { ok: false, code: "INTERNAL_ERROR", error: "Git credential callback failed" } },
  ])("the real worker bridge correlates credential responses and reports $name", async ({ response, error, result }) => {
    const { entry, request } = controlledWorker(credentialOperation);
    const messages = await runWorker(entry, request, (worker, requestId) => {
      respond(worker, "stranger", null);
      respond(worker, requestId, response, error);
    });
    expect(messages.filter(isCredentialMessage)).toEqual([
      { kind: "credential", requestId: expect.any(String), request: credentialRequest },
    ]);
    expect(messages.filter((message) => !isCredentialMessage(message))).toEqual([{ kind: "result", result }]);
    expect(JSON.stringify(messages)).not.toContain("bridge-secret");
  });

  it("ignores a duplicate response while another credential request is pending", async () => {
    const { entry, request } = controlledWorker(`
const request = ${JSON.stringify(credentialRequest)};
export async function executeOperation() {
  const first = await globalThis.credential(request);
  const second = await globalThis.credential({ ...request, attempt: 2 });
  return { first: first?.username, second: second?.username };
}`);
    const requestIds: string[] = [];
    const messages = await runWorker(entry, request, (worker, requestId) => {
      const first = requestIds[0];
      if (first !== undefined) respond(worker, first, null);
      requestIds.push(requestId);
      respond(worker, requestId, { ...credentials, username: first === undefined ? "alice" : "bob" });
    });
    expect(requestIds).toHaveLength(2);
    expect(new Set(requestIds).size).toBe(2);
    expect(results(messages)).toEqual([{ kind: "result", result: { ok: true, data: { first: "alice", second: "bob" } } }]);
    expect(JSON.stringify(messages)).not.toContain("bridge-secret");
  });

  it("sends one failure when the worker credential deadline expires", async () => {
    const { entry, request } = controlledWorker(credentialOperation, `
import { parentPort } from "node:worker_threads";
const setTimer = globalThis.setTimeout;
// Use the real worker's timeout handler without spending two minutes in a unit test.
globalThis.setTimeout = (callback, milliseconds, ...args) => {
  parentPort.postMessage({ kind: "fixture-deadline", milliseconds });
  return setTimer(callback, 10, ...args);
};`);
    const messages = await runWorker(entry, request);
    expect(messages).toContainEqual({ kind: "fixture-deadline", milliseconds: 120_000 });
    expect(messages.filter(isCredentialMessage)).toHaveLength(1);
    expect(results(messages)).toEqual([{ kind: "result", result: {
      ok: false, code: "INTERNAL_ERROR", error: "Git credential callback timed out",
    } }]);
  });

  it("executes once despite a progress callback error and lets the parent run a timer during the operation", async () => {
    const { entry, request } = controlledWorker(`
let calls = 0;
export async function executeOperation(cwd, operation, input) {
  calls += 1;
  globalThis.reportControlledProgress({ stage: "read", status: "started" });
  const credential = await globalThis.credential(${JSON.stringify(credentialRequest)});
  return { cwd, operation, input, calls, progressAttempts: globalThis.progressAttempts, cancelled: credential === null };
}`, `
import { parentPort } from "node:worker_threads";
const postMessage = parentPort.postMessage.bind(parentPort);
globalThis.progressAttempts = 0;
parentPort.postMessage = (message) => {
  if (message.kind === "progress") {
    globalThis.progressAttempts += 1;
    throw new Error("display only");
  }
  postMessage(message);
};`);
    request.input = { name: "round trip", nested: [1, null, { enabled: true }] };
    let parentTimerRan = false;
    const messages = await runWorker(entry, request, (worker, requestId) => {
      setTimeout(() => {
        parentTimerRan = true;
        respond(worker, requestId, credentials);
      }, 25);
    });
    expect(parentTimerRan).toBe(true);
    expect(messages.filter(isCredentialMessage)).toHaveLength(1);
    expect(results(messages)).toEqual([{ kind: "result", result: { ok: true, data: {
      cwd: request.cwd, operation: request.operation, input: request.input,
      calls: 1, progressAttempts: 1, cancelled: false,
    } } }]);
    expect(JSON.stringify(messages)).not.toContain("bridge-secret");
  });

  it("returns the worker's uncaught exception as one failure envelope", async () => {
    const { entry, request } = controlledWorker(`
export async function executeOperation() {
  setImmediate(() => {
    throw Object.assign(new Error("controlled worker exception"), {
      code: "CONTROLLED_WORKER_FAILURE",
      details: { effect: "none", retryable: false, issues: [{ code: "ACTUAL", message: "original issue" }] },
    });
  });
  await new Promise(() => {});
}`);
    const messages = await runWorker(entry, { ...request, credentialEnabled: false });
    expect(messages).toEqual([{ kind: "result", result: {
      ok: false, code: "CONTROLLED_WORKER_FAILURE", error: "controlled worker exception",
      details: { effect: "none", retryable: false, issues: [{ code: "ACTUAL", message: "original issue" }] },
    } }]);
  });
});
