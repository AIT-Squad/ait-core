import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { reportProgress, withProgress } from "../src/foundation/progress.js";
import type * as T from "../src/index.js";

const require = createRequire(import.meta.url), owned = new Set<string>();
// Source-only unit groups can be collected before a compiled package exists.
// Real worker/module groups still resolve and require the actual built entry.
function compiledEntry(): string { return require.resolve("ait-core"); }
const originalCwd = process.cwd();
const retainedTransportFixtures = new Set<string>();
let transportTestTimedOut = false;
beforeEach(() => {
  if (transportTestTimedOut) throw new Error("Prior transport timeout retained a live original worker/host fixture; later tests are blocked");
});
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
function directory(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ait-api-transport-")); owned.add(root); return root;
}
afterEach((context) => {
  const timedOut = context.task.result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (timedOut || context.task.result?.state === "fail") {
    if (timedOut) transportTestTimedOut = true;
    const diagnostic = directory();
    for (const root of owned) retainedTransportFixtures.add(root);
    fs.writeFileSync(path.join(diagnostic, "retained-test-result.json"), JSON.stringify({ test: context.task.name,
      timedOut, roots: [...owned], errors: context.task.result?.errors?.map((error) => error.message) ?? [], retained: true }, null, 2) + "\n");
    console.error(JSON.stringify({ transportTest: context.task.name, timedOut, diagnostic, retainedRoots: [...owned] }));
  }
  // A runner timeout is not an actual Worker/child exit. Preserve the exact
  // cwd/timers/module mocks and files until this isolated test process ends.
  if (transportTestTimedOut) return;
  process.chdir(originalCwd); vi.useRealTimers(); vi.doUnmock("node:worker_threads"); vi.resetModules();
  for (const root of owned) {
    if (retainedTransportFixtures.has(root)) continue;
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith("ait-api-transport-")) throw new Error("Unsafe transport fixture cleanup");
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  owned.clear();
});

interface FakeOptions { workerData: { cwd: string; operation: string; operationId: string; input: unknown; credentialEnabled: boolean; gitUsername?: string }; }
const domainFailure = {
  ok: false, code: "CONTROLLED_DOMAIN_FAILURE", error: "controlled domain failure",
  details: { effect: "partial", retryable: false,
    issues: [{ code: "ACTUAL", message: "original issue", chunk_id: "[TDD]-one", file: "src/one.ts" }] },
} satisfies T.ApiResult<object>;
class ControlledWorker extends EventEmitter {
  static instances: ControlledWorker[] = [];
  static throwOnStart = false;
  readonly options: FakeOptions;
  readonly stdout = { resume() {} };
  readonly stderr = { resume() {} };
  readonly sent: unknown[] = [];
  rejectTermination = false;
  constructor(_url: URL, options: FakeOptions) {
    super();
    if (ControlledWorker.throwOnStart) throw new Error("controlled worker startup failed");
    this.options = options; ControlledWorker.instances.push(this);
  }
  terminate(): Promise<number> {
    if (this.rejectTermination) return Promise.reject(new Error("controlled terminate rejection"));
    queueMicrotask(() => this.emit("exit", 0)); return Promise.resolve(0);
  }
  postMessage(value: unknown): void { this.sent.push(value); }
  progress(): void {
    this.emit("message", { kind: "progress", event: { operation: this.options.workerData.operation,
      operationId: this.options.workerData.operationId, stage: "read", status: "started" } });
  }
  failure(): void { this.emit("message", { kind: "result", result: domainFailure }); }
}
async function controlled(options?: T.CoreApiOptions): Promise<T.CoreApi> {
  ControlledWorker.instances = []; ControlledWorker.throwOnStart = false;
  vi.resetModules(); vi.doMock("node:worker_threads", () => ({ Worker: ControlledWorker }));
  const { createCoreApi } = await import("../src/api/core.js");
  return createCoreApi(options);
}
function latest(): ControlledWorker {
  const worker = ControlledWorker.instances.at(-1); if (worker === undefined) throw new Error("Worker did not start"); return worker;
}

describe("quality_api_transport_tests", () => {
  it.each([0, 1])("reports an exit without a domain result as unknown (exitCode=%i)", async (exitCode) => {
    const api = await controlled();
    const result = api.version.list(); await tick(); latest().emit("exit", exitCode);
    expect(await result).toEqual({ ok: false, code: "TRANSPORT_RESULT_UNKNOWN", error: expect.stringContaining(`exitCode=${exitCode}`) });
    expect(await result).not.toHaveProperty("details");
  });
});

describe("unit_api_core", () => {
  it("constructs an inert client without starting a worker or writing files", async () => {
    const root = directory(), before = fs.readdirSync(root); process.chdir(root);
    await controlled();
    expect(ControlledWorker.instances).toEqual([]); expect(fs.readdirSync(root)).toEqual(before);
  });
  it("snapshots ordinary inputs before worker dispatch", async () => {
    const api = await controlled();
    const input = { version: "v1.0" }, pending = api.version.status(input); input.version = "v9.9";
    await tick(); expect(latest().options.workerData.input).toEqual({ version: "v1.0" }); latest().failure(); await pending;
    expect(await pending).toEqual(domainFailure);
  });
  it("returns the complete successful worker result", async () => {
    const api = await controlled(), pending = api.version.list(); await tick();
    const result = { ok: true, data: { versions: [] } } as const;
    latest().emit("message", { kind: "result", result });
    expect(await pending).toEqual(result);
  });
  it("preserves a known acceptance failure and its complete business details", async () => {
    const api = await controlled(), pending = api.acceptance.run(); await tick();
    const result = { ok: false, code: "ACCEPTANCE_FAILED", error: "Acceptance command exited with code 7",
      details: { effect: "partial", retryable: false, issues: [{ code: "ACCEPTANCE_FAILED", message: "exitCode=7" }] } } satisfies T.ApiResult<object>;
    latest().emit("message", { kind: "result", result });
    expect(await pending).toEqual(result);
  });
  it("does not retry a write whose worker transport failed", async () => {
    const api = await controlled(), pending = api.version.create({ version: "v1.0" }); await tick();
    latest().emit("error", new Error("controlled transport failure"));
    expect(await pending).toEqual({ ok: false, code: "TRANSPORT_RESULT_UNKNOWN", error: "Worker 传输失败，领域结果未知" });
    await tick(); expect(ControlledWorker.instances).toHaveLength(1);
    const next = api.version.create({ version: "v2.0" }); await tick();
    expect(ControlledWorker.instances).toHaveLength(2); expect(latest().options.workerData.input).toEqual({ version: "v2.0" });
    latest().failure(); expect(await next).toEqual(domainFailure);
  });
  it("keeps a same-cwd write gate until actual worker stop even after authoritative failure and rejected terminate", async () => {
    const first = await controlled(), { createCoreApi } = await import("../src/api/core.js"), second = createCoreApi();
    const apply: T.PrdInput = { id: "[PRD]-one", contextToken: "opaque", evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: "change",
      decisions: [], graph: { nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
        tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } } } };
    const one = first.prd.create(apply); await tick(); const worker = latest(); worker.rejectTermination = true;
    const two = second.version.create({ version: "v1.0" }); await tick(); expect(ControlledWorker.instances).toHaveLength(1);
    worker.failure(); expect(await one).toEqual(domainFailure);
    await tick(); expect(ControlledWorker.instances).toHaveLength(1);
    // Duplicate results cannot replace the original domain outcome.
    worker.emit("message", { kind: "result", result: { ok: true, data: { versions: [] } } });
    expect(await one).toEqual(domainFailure);
    worker.emit("exit", 0); await tick(); expect(ControlledWorker.instances).toHaveLength(2);
    expect(latest().options.workerData.operation).toBe("version.create"); latest().failure(); expect(await two).toEqual(domainFailure);
  });
  it("allows read review context alongside a write and rejects callback write reentry", async () => {
    let reentrant: Promise<T.ApiResult<object>> | undefined;
    let api: T.CoreApi;
    api = await controlled({ onProgress: () => { reentrant = api.version.create({ version: "v2.0" }); throw new Error("display failure"); } });
    const write = api.version.create({ version: "v1.0" }); await tick(); const writer = latest();
    const read = api.fsd.confirm({ reviewContext: true }); await tick(); expect(ControlledWorker.instances).toHaveLength(2);
    writer.progress(); expect(await reentrant).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    latest().failure(); writer.failure(); await Promise.all([write, read]);
  });
  it.each([
    { kind: "progress", event: { operation: "wrong", operationId: "wrong", stage: "read", status: "started" } },
    { kind: "result", result: { ok: false, code: "BAD", error: "bad", details: { effect: "partial", retryable: "invalid", issues: [] } } },
    { kind: "result", result: { ok: false, code: "TRANSPORT_RESULT_UNKNOWN", error: "unknown", details: { effect: "none", retryable: false, issues: [] } } },
    { kind: "result", result: { ok: true, data: {} }, unexpected: true },
  ])("rejects malformed transport envelopes without inventing effects: %j", async (message) => {
    const api = await controlled(), result = api.version.list(); await tick(); latest().emit("message", message);
    expect(await result).toMatchObject({ ok: false, code: "TRANSPORT_RESULT_UNKNOWN" }); expect(await result).not.toHaveProperty("details");
  });
  it("settles startup failure without blocking the next queued write", async () => {
    const api = await controlled(); ControlledWorker.throwOnStart = true;
    const first = await api.version.create({ version: "v1.0" });
    expect(first).toEqual({ ok: false, code: "INTERNAL_ERROR", error: "controlled worker startup failed", details: { effect: "none", retryable: false, issues: [] } });
    ControlledWorker.throwOnStart = false; const second = api.version.create({ version: "v2.0" }); await tick(); latest().failure(); expect((await second).ok).toBe(false);
  });
  it.each([false, true])("bridges an asynchronous credential response (store=%s)", async (store) => {
    const response: T.GitCredentialResponse = store
      ? { username: "alice", password: "callback-secret", storage: "store" }
      : { username: "alice", password: "callback-secret" };
    const onCredential = vi.fn(async () => response), api = await controlled({ onCredential, gitUsername: "alice" });
    const pending = api.version.list(); await tick(); const worker = latest();
    const request = { url: "https://example.invalid/repo.git", operation: "read", reason: "missing", username: "alice", attempt: 1, canStore: true };
    expect(worker.options.workerData).toMatchObject({ credentialEnabled: true, gitUsername: "alice" });
    worker.emit("message", { kind: "credential", requestId: "request-success", request });
    await tick(); expect(onCredential).toHaveBeenCalledWith(request);
    expect(worker.sent).toEqual([{ kind: "credential-response", requestId: "request-success", response }]);
    worker.failure(); expect(await pending).toEqual(domainFailure);
  });
  it("bridges credential cancellation and rejects duplicate request ids", async () => {
    const api = await controlled({ onCredential: async () => null });
    const pending = api.version.list(); await tick(); const worker = latest();
    worker.emit("message", { kind: "credential", requestId: "request-1", request: { url: "https://example.invalid/repo.git", operation: "read", reason: "missing", attempt: 1, canStore: false } });
    await tick(); expect(worker.sent).toEqual([{ kind: "credential-response", requestId: "request-1", response: null }]);
    worker.emit("message", { kind: "credential", requestId: "request-1", request: { url: "https://example.invalid/repo.git", operation: "read", reason: "missing", attempt: 1, canStore: false } });
    expect(await pending).toMatchObject({ ok: false, code: "TRANSPORT_RESULT_UNKNOWN" });
  });
  it("reports invalid credential callback values and malformed requests without leaking secrets", async () => {
    const api = await controlled({ onCredential: async () => ({ username: "alice", password: "callback-secret", storage: "invalid" } as unknown as T.GitCredentialResponse) });
    const pending = api.version.list(); await tick(); const worker = latest();
    worker.emit("message", { kind: "credential", requestId: "bad-storage", request: { url: "https://example.invalid/repo.git", operation: "read", reason: "missing", attempt: 1, canStore: true } });
    await tick(); expect(worker.sent).toEqual([{ kind: "credential-response", requestId: "bad-storage", response: null, error: "Git credential callback returned an invalid response" }]);
    expect(JSON.stringify(worker.sent)).not.toContain("callback-secret");
    worker.emit("message", { kind: "credential", requestId: "wrong-keys", request: { url: "https://example.invalid/repo.git", operation: "read", reason: "missing", attempt: 1, unexpected: true } });
    expect(await pending).toMatchObject({ ok: false, code: "TRANSPORT_RESULT_UNKNOWN" });
  });
  it("returns a bounded timeout response for an unresolved credential callback", async () => {
    vi.useFakeTimers(); const api = await controlled({ onCredential: () => new Promise<null>(() => {}) });
    const pending = api.version.list(); await Promise.resolve(); const worker = latest();
    worker.emit("message", { kind: "credential", requestId: "request-timeout", request: { url: "https://example.invalid/repo.git", operation: "read", reason: "missing", attempt: 1, canStore: false } });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(worker.sent).toEqual([{ kind: "credential-response", requestId: "request-timeout", response: null, error: "Git credential callback timed out" }]);
    worker.failure(); await pending;
  });
});

describe("unit_api_worker", () => {
  it("imports the compiled worker on the main thread without adding listeners or files", async () => {
    const root = directory(), before = fs.readdirSync(root), events = ["uncaughtException", "unhandledRejection"] as const;
    const listeners = events.map((event) => process.listenerCount(event));
    await import(pathToFileURL(path.join(path.dirname(compiledEntry()), "api", "worker.js")).href);
    expect(events.map((event) => process.listenerCount(event))).toEqual(listeners); expect(fs.readdirSync(root)).toEqual(before);
  });
  it("a real worker reports invalid business input through one failure result and actual progress", async () => {
    const worker = new Worker(path.join(path.dirname(compiledEntry()), "api", "worker.js"), { workerData: {
      cwd: directory(), operation: "version.status", operationId: "invalid-version", input: { version: "invalid" }, credentialEnabled: false,
    }, stdout: true, stderr: true });
    const messages: unknown[] = []; worker.on("message", (message: unknown) => messages.push(message));
    worker.stdout?.resume(); worker.stderr?.resume();
    await new Promise<void>((resolve, reject) => { worker.once("error", reject); worker.once("exit", () => resolve()); });
    const results = messages.filter((message) => message !== null && typeof message === "object" && (message as { kind?: unknown }).kind === "result");
    expect(results).toEqual([{ kind: "result", result: { ok: false, code: "USAGE_ERROR",
      error: expect.stringContaining("版本名须为vMAJOR.MINOR"),
      details: { effect: "none", retryable: false, issues: [] },
    } }]);
    expect(messages).toContainEqual({ kind: "progress", event: { operation: "version.status", operationId: "invalid-version", stage: "validate", status: "failed" } });
  });
  it.each([
    { name: "cancellation", response: null, error: undefined, result: { ok: true, data: { cancelled: true } } },
    { name: "credentials", response: { username: "alice", password: "bridge-secret", storage: "store" }, error: undefined,
      result: { ok: true, data: { cancelled: false } } },
    { name: "callback failure", response: null, error: "Git credential callback failed",
      result: { ok: false, code: "INTERNAL_ERROR", error: "Git credential callback failed" } },
    { name: "invalid response", response: "invalid", error: undefined,
      result: { ok: false, code: "INTERNAL_ERROR", error: "Git credential callback failed" } },
  ])("the real worker bridge correlates credential responses and reports $name", async ({ response, error, result }) => {
    // Only the domain providers are controlled in this bridge test.
    // The independent-host module test below exercises actual project writes.
    const root = directory(), apiDirectory = path.join(root, "api"), gitDirectory = path.join(root, "git"), foundationDirectory = path.join(root, "foundation");
    fs.mkdirSync(apiDirectory); fs.mkdirSync(gitDirectory); fs.mkdirSync(foundationDirectory);
    fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
    fs.copyFileSync(path.join(path.dirname(compiledEntry()), "api", "worker.js"), path.join(apiDirectory, "worker.js"));
    fs.writeFileSync(path.join(apiDirectory, "operations.js"), `export async function executeOperation(){const credential=await globalThis.credential({url:'https://example.invalid/repo.git',operation:'read',reason:'missing',attempt:1,canStore:true});return {cancelled:credential===null};}`);
    fs.writeFileSync(path.join(gitDirectory, "credentials.js"), `export function withGitAuthentication(options,work){globalThis.credential=options.onCredential;return work();}`);
    fs.writeFileSync(path.join(foundationDirectory, "progress.js"), `export function withProgress(listener,work){return work();}`);
    const worker = new Worker(path.join(apiDirectory, "worker.js"), { workerData: { cwd: root, operation: "controlled.credential", operationId: "controlled-1", input: {}, credentialEnabled: true }, stdout: true, stderr: true });
    const results: unknown[] = [], requests: string[] = [];
    worker.stdout?.resume(); worker.stderr?.resume();
    worker.on("message", (message: unknown) => {
      if (message === null || typeof message !== "object") return;
      const value = message as { kind?: unknown; requestId?: unknown };
      if (value.kind === "credential" && typeof value.requestId === "string") {
        requests.push(value.requestId);
        worker.postMessage({ kind: "credential-response", requestId: "stranger", response: null });
        worker.postMessage({ kind: "credential-response", requestId: value.requestId, response,
          ...(error === undefined ? {} : { error }) });
      } else results.push(message);
    });
    await new Promise<void>((resolve, reject) => { worker.once("error", reject); worker.once("exit", () => resolve()); });
    expect(requests).toHaveLength(1); expect(results).toHaveLength(1);
    expect(results[0]).toEqual({ kind: "result", result });
    expect(JSON.stringify(results)).not.toContain("bridge-secret");
  });
});

describe("unit_progress", () => {
  it("isolates parallel asynchronous observers and ignores observer failures", async () => {
    const left: string[] = [], right: string[] = [];
    await Promise.all([withProgress((event) => left.push(`${event.stage}:${event.status}`), async () => { reportProgress("read", "started"); await tick(); reportProgress("read", "completed"); }),
      withProgress((event) => right.push(`${event.stage}:${event.status}`), async () => { reportProgress("persist", "started"); await tick(); reportProgress("persist", "failed"); })]);
    expect(left).toEqual(["read:started", "read:completed"]); expect(right).toEqual(["persist:started", "persist:failed"]);
    expect(withProgress(() => { throw new Error("display"); }, () => { reportProgress("read", "started"); return 42; })).toBe(42);
    expect(withProgress(async () => { throw new Error("async display"); }, () => { reportProgress("read", "started"); return 43; })).toBe(43);
    reportProgress("git", "started"); await tick(); expect(left).toHaveLength(2); expect(right).toHaveLength(2);
  });
});

describe("module_api_transport_api_transport_tests", () => {
  it("keeps a real independent Node host responsive and clients bound to their captured cwd", async () => {
    const cwd = directory(), other = directory(), script = path.join(directory(), "host.mjs");
    fs.writeFileSync(script, `import {createCoreApi} from ${JSON.stringify(pathToFileURL(compiledEntry()).href)};import fs from 'node:fs';import path from 'node:path';
let ticks=0;const timer=setInterval(()=>ticks++,5);const events=[];const first=createCoreApi({onProgress:event=>{events.push(event);throw Error('display only');}}),second=createCoreApi();process.chdir(${JSON.stringify(other)});
let results;try{results=await Promise.all([first.project.init({name:'transport'}),second.project.init({name:'transport'})]);}finally{clearInterval(timer);}console.log(JSON.stringify({results,ticks,events,bound:fs.existsSync(path.join(${JSON.stringify(cwd)},'project-docs')),other:fs.readdirSync(${JSON.stringify(other)})}));`);
    const child = spawn(process.execPath, [script], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = ""; child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (text: string) => { stdout += text; }); child.stderr.on("data", (text: string) => { stderr += text; });
    // One observed init took 47.8s; both clients serialize real init writes.
    // Bound this module host independently without raising cheap unit budgets.
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 180_000);
    let exit: number | null;
    try {
      exit = await new Promise<number | null>((resolve, reject) => {
        let failure: Error | undefined;
        const onError = (error: Error): void => { failure = error; };
        child.once("error", onError);
        // close follows spawn errors and waits for stdout/stderr to drain.
        child.once("close", (code) => {
          child.removeListener("error", onError);
          if (failure === undefined) resolve(code); else reject(failure);
        });
      });
    } finally { clearTimeout(timer); }
    expect(timedOut, stderr || stdout).toBe(false);
    expect(exit, stderr).toBe(0);
    const data: { results: T.ApiResult<T.InitResponse>[]; ticks: number; events: T.CoreProgressEvent[]; bound: boolean; other: string[] } = JSON.parse(stdout);
    expect(data.results).toHaveLength(2); expect(data.results.every((result) => result.ok === true)).toBe(true);
    expect(data.ticks).toBeGreaterThan(0); expect(data.bound).toBe(true); expect(data.other).toEqual([]);
    expect(data.events.length).toBeGreaterThan(0); expect(new Set(data.events.map((event) => event.operationId)).size).toBe(1);
  }, 210_000);
});
