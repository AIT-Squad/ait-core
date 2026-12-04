import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as T from "../src/index.js";

const initialCwd = process.cwd();
let testDirectory: string | undefined;

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => {
  process.chdir(initialCwd);
  vi.useRealTimers();
  vi.doUnmock("node:worker_threads");
  vi.resetModules();
  if (testDirectory !== undefined) {
    const directory = path.resolve(testDirectory);
    testDirectory = undefined;
    if (path.dirname(directory) !== path.resolve(os.tmpdir()) || !path.basename(directory).startsWith("ait-api-core-unit-")) {
      throw new Error("Unsafe API core fixture cleanup path");
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

interface WorkerOptions {
  workerData: {
    cwd: string;
    operation: string;
    operationId: string;
    input: unknown;
    credentialEnabled: boolean;
    gitUsername?: string;
  };
}

const domainFailure = {
  ok: false,
  code: "CONTROLLED_DOMAIN_FAILURE",
  error: "controlled domain failure",
  details: {
    effect: "partial",
    retryable: false,
    issues: [{ code: "ACTUAL", message: "original issue", chunk_id: "[TDD]-one", file: "src/one.ts" }],
  },
} satisfies T.ApiResult<object>;

const credentialRequest = {
  url: "https://example.invalid/repo.git",
  operation: "read",
  reason: "missing",
  attempt: 1,
  canStore: false,
} satisfies T.GitCredentialRequest;

function prdApply(): T.PrdInput {
  return {
    id: "[PRD]-one",
    contextToken: "opaque",
    evolution: {
      protocol: "spec-evolution/1",
      kind: "apply",
      userRequest: "change",
      decisions: [],
      graph: {
        nodes: { set: [], remove: [] },
        add: [],
        remove: [],
        artifacts: { set: [], remove: [] },
        tests: { set: [], remove: [] },
        interfaces: { set: [], remove: [] },
        uses: { set: [], remove: [] },
      },
    },
  };
}

class ControlledWorker extends EventEmitter {
  static instances: ControlledWorker[] = [];
  static throwOnStart = false;

  readonly stdout = { resume() {} };
  readonly stderr = { resume() {} };
  readonly sent: unknown[] = [];
  rejectTermination = false;

  constructor(_url: URL, readonly options: WorkerOptions) {
    super();
    if (ControlledWorker.throwOnStart) throw new Error("controlled worker startup failed");
    ControlledWorker.instances.push(this);
  }

  terminate(): Promise<number> {
    if (this.rejectTermination) return Promise.reject(new Error("controlled terminate rejection"));
    queueMicrotask(() => this.emit("exit", 0));
    return Promise.resolve(0);
  }

  postMessage(value: unknown): void {
    this.sent.push(value);
  }

  progress(): void {
    const { operation, operationId } = this.options.workerData;
    this.emit("message", { kind: "progress", event: { operation, operationId, stage: "read", status: "started" } });
  }

  credential(requestId: string, request: unknown = credentialRequest): void {
    this.emit("message", { kind: "credential", requestId, request });
  }

  result(result: T.ApiResult<object> = domainFailure): void {
    this.emit("message", { kind: "result", result });
  }

  finish(result: T.ApiResult<object> = domainFailure): void {
    this.result(result);
    this.emit("exit", 0);
  }
}

async function controlledFactory(): Promise<typeof import("../src/api/core.js").createCoreApi> {
  ControlledWorker.instances = [];
  ControlledWorker.throwOnStart = false;
  vi.resetModules();
  vi.doMock("node:worker_threads", () => ({ Worker: ControlledWorker }));
  const { createCoreApi } = await import("../src/api/core.js");
  return createCoreApi;
}

async function controlled(options?: T.CoreApiOptions): Promise<T.CoreApi> {
  return (await controlledFactory())(options);
}

function latest(): ControlledWorker {
  const worker = ControlledWorker.instances.at(-1);
  if (worker === undefined) throw new Error("Worker did not start");
  return worker;
}

describe("unit_api_core", () => {
  it("constructs an inert client without starting a worker or writing files", async () => {
    testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "ait-api-core-unit-"));
    const before = fs.readdirSync(testDirectory);
    process.chdir(testDirectory);

    const createCoreApi = await controlledFactory();
    createCoreApi();
    expect(ControlledWorker.instances).toEqual([]);
    expect(fs.readdirSync(testDirectory)).toEqual(before);
  });

  it("snapshots ordinary inputs before worker dispatch", async () => {
    const api = await controlled();
    const input = { version: "v1.0" };
    const pending = api.version.status(input);
    input.version = "v9.9";

    await tick();
    const worker = latest();
    expect(worker.options.workerData).toMatchObject({ cwd: process.cwd(), operation: "version.status", input: { version: "v1.0" } });
    worker.finish();
    expect(await pending).toEqual(domainFailure);
  });

  it("rejects unknown ordinary fields at their normal validation entries", async () => {
    const createCoreApi = await controlledFactory();
    const options = { onProgress: () => {}, cwd: process.cwd() };
    expect(() => createCoreApi(options)).toThrow(expect.objectContaining({ code: "USAGE_ERROR" }));
    expect(ControlledWorker.instances).toHaveLength(0);

    const api = createCoreApi();
    const input = { version: "v1.0", unexpected: true };
    const pending = api.version.status(input);
    await tick();
    const worker = latest();
    const { cwd, operation, input: transmitted } = worker.options.workerData;
    expect(transmitted).toEqual(input);
    const { executeOperation } = await import("../src/api/operations.js");
    const validation = await executeOperation(cwd, operation, transmitted).then(
      () => { throw new Error("Expected the operation to reject the unknown field"); },
      (error: { code: string; message: string }) => ({ ok: false as const, code: error.code, error: error.message }),
    );
    expect(validation).toMatchObject({ code: "USAGE_ERROR" });
    worker.finish(validation);
    expect(await pending).toEqual(validation);
  });

  it("returns the complete successful worker result", async () => {
    const api = await controlled();
    const pending = api.version.list();
    const result = { ok: true, data: { versions: [] } } as const;

    await tick();
    latest().finish(result);
    expect(await pending).toEqual(result);
  });

  it("preserves a known acceptance failure and its complete business details", async () => {
    const api = await controlled();
    const pending = api.acceptance.run();
    const result = {
      ok: false,
      code: "ACCEPTANCE_FAILED",
      error: "Acceptance command exited with code 7",
      details: { effect: "partial", retryable: false, issues: [{ code: "ACCEPTANCE_FAILED", message: "exitCode=7" }] },
    } satisfies T.ApiResult<object>;

    await tick();
    latest().finish(result);
    expect(await pending).toEqual(result);
  });

  it.each([0, 1])("reports an exit without a domain result as unknown (exitCode=%i)", async (exitCode) => {
    const api = await controlled();
    const pending = api.version.list();
    await tick();
    latest().emit("exit", exitCode);
    const result = await pending;
    expect(result).toEqual({ ok: false, code: "TRANSPORT_RESULT_UNKNOWN", error: expect.stringContaining(`exitCode=${exitCode}`) });
    expect(Object.hasOwn(result, "details")).toBe(false);
  });

  it("does not report success when a worker sends two results before exiting", async () => {
    const api = await controlled();
    const pending = api.version.list();
    await tick();
    const worker = latest();
    const result = { ok: true, data: { versions: [] } } as const;
    worker.result(result);
    worker.finish(result);
    expect(await pending).toEqual({ ok: false, code: "TRANSPORT_RESULT_UNKNOWN", error: expect.any(String) });
  });

  it.each([
    { kind: "progress", event: { operation: "wrong", operationId: "wrong", stage: "read", status: "started" } },
    { kind: "result", result: { ok: false, code: "BAD", error: "bad", details: { effect: "partial", retryable: "invalid", issues: [] } } },
    { kind: "result", result: { ok: false, code: "TRANSPORT_RESULT_UNKNOWN", error: "unknown", details: { effect: "none", retryable: false, issues: [] } } },
    { kind: "result", result: { ok: true, data: {} }, unexpected: true },
  ])("rejects malformed transport envelopes without inventing effects: %j", async (message) => {
    const onProgress = vi.fn();
    const api = await controlled({ onProgress });
    const pending = api.version.list();
    await tick();
    latest().emit("message", message);

    expect(await pending).toEqual({
      ok: false,
      code: "TRANSPORT_RESULT_UNKNOWN",
      error: "Worker 返回了无效消息，领域结果未知",
    });
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("does not retry a write whose worker transport failed", async () => {
    const api = await controlled();
    const pending = api.version.create({ version: "v1.0" });
    await tick();
    latest().emit("error", new Error("controlled transport failure"));
    expect(await pending).toEqual({ ok: false, code: "TRANSPORT_RESULT_UNKNOWN", error: "Worker 传输失败，领域结果未知" });

    await tick();
    expect(ControlledWorker.instances).toHaveLength(1);
    const next = api.version.create({ version: "v2.0" });
    await tick();
    expect(ControlledWorker.instances).toHaveLength(2);
    expect(latest().options.workerData.input).toEqual({ version: "v2.0" });
    latest().finish();
    expect(await next).toEqual(domainFailure);
  });

  it("keeps a same-cwd write gate until actual worker stop even after authoritative failure and rejected terminate", async () => {
    const createCoreApi = await controlledFactory();
    const first = createCoreApi();
    const second = createCoreApi();
    const apply = prdApply();
    const one = first.prd.create(apply);
    await tick();
    const worker = latest();
    expect(worker.options.workerData).toMatchObject({ operation: "prd.create", input: apply });
    worker.rejectTermination = true;

    const two = second.version.create({ version: "v1.0" });
    await tick();
    expect(ControlledWorker.instances).toHaveLength(1);
    worker.result();
    expect(await one).toEqual(domainFailure);
    await tick();
    expect(ControlledWorker.instances).toHaveLength(1);

    worker.result({ ok: true, data: { versions: [] } });
    expect(await one).toEqual(domainFailure);
    worker.emit("exit", 0);
    await tick();
    expect(ControlledWorker.instances).toHaveLength(2);
    expect(latest().options.workerData.operation).toBe("version.create");
    latest().finish();
    expect(await two).toEqual(domainFailure);
  });

  it("allows read review context alongside a write and rejects callback write reentry", async () => {
    let reentrant: Promise<T.ApiResult<object>> | undefined;
    let applyReentry: Promise<T.ApiResult<object>> | undefined;
    const api = await controlled({ onProgress: () => {
      reentrant = api.version.create({ version: "v2.0" });
      applyReentry = api.prd.create(prdApply());
      throw new Error("display failure");
    } });
    const write = api.version.create({ version: "v1.0" });
    await tick();
    const writer = latest();
    const review = api.fsd.confirm({ reviewContext: true });
    await tick();
    expect(ControlledWorker.instances).toHaveLength(2);
    const reviewer = latest();
    expect(reviewer.options.workerData).toMatchObject({ operation: "fsd.confirm", input: { reviewContext: true } });
    writer.progress();
    expect(await reentrant).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(await applyReentry).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    reviewer.finish();
    writer.finish();
    expect(await Promise.all([write, review])).toEqual([domainFailure, domainFailure]);
  });

  it("dispatches a version revert preview alongside a write without joining the write queue", async () => {
    const api = await controlled();
    const write = api.version.create({ version: "v1.0" });
    await tick();
    const writer = latest();
    const input = { version: "v1.0", preview: true } as const;
    const preview = api.version.revert(input);
    await tick();
    expect(ControlledWorker.instances).toHaveLength(2);
    const reader = latest();
    expect(reader.options.workerData).toMatchObject({ operation: "version.revert", input });
    reader.finish();
    writer.finish();
    expect(await Promise.all([write, preview])).toEqual([domainFailure, domainFailure]);
  });

  it("settles startup failure without blocking the next queued write", async () => {
    const api = await controlled();
    ControlledWorker.throwOnStart = true;
    const first = await api.version.create({ version: "v1.0" });
    expect(first).toEqual({
      ok: false,
      code: "INTERNAL_ERROR",
      error: "controlled worker startup failed",
      details: { effect: "none", retryable: false, issues: [] },
    });

    ControlledWorker.throwOnStart = false;
    const second = api.version.create({ version: "v2.0" });
    await tick();
    latest().finish();
    expect(await second).toEqual(domainFailure);
  });

  it.each([false, true])("bridges an asynchronous credential response (store=%s)", async (store) => {
    const response: T.GitCredentialResponse = store
      ? { username: "alice", password: "callback-secret", storage: "store" }
      : { username: "alice", password: "callback-secret" };
    let respond!: (value: T.GitCredentialResponse) => void;
    const reply = new Promise<T.GitCredentialResponse>((resolve) => { respond = resolve; });
    const onCredential = vi.fn(async () => reply);
    const api = await controlled({ onCredential, gitUsername: "alice" });
    const pending = api.version.list();
    await tick();
    const worker = latest();
    const request = { ...credentialRequest, username: "alice", canStore: true };
    expect(worker.options.workerData).toMatchObject({ credentialEnabled: true, gitUsername: "alice" });

    worker.credential("request-success", request);
    expect(onCredential).toHaveBeenCalledTimes(1);
    expect(onCredential).toHaveBeenCalledWith(request);
    expect(worker.sent).toEqual([]);
    respond(response);
    await tick();
    expect(worker.sent).toEqual([{ kind: "credential-response", requestId: "request-success", response }]);
    worker.finish();
    expect(await pending).toEqual(domainFailure);
  });

  it("bridges credential cancellation and rejects duplicate request ids", async () => {
    const api = await controlled({ onCredential: async () => null });
    const pending = api.version.list();
    await tick();
    const worker = latest();
    worker.credential("request-1");
    await tick();
    expect(worker.sent).toEqual([{ kind: "credential-response", requestId: "request-1", response: null }]);

    worker.credential("request-1");
    expect(await pending).toMatchObject({ ok: false, code: "TRANSPORT_RESULT_UNKNOWN" });
  });

  it("rejects a missing credential request identity before invoking the callback", async () => {
    const onCredential = vi.fn(async () => null);
    const api = await controlled({ onCredential });
    const pending = api.version.list();
    const worker = latest();
    worker.credential("");
    expect(await pending).toMatchObject({ ok: false, code: "TRANSPORT_RESULT_UNKNOWN" });
    expect(onCredential).not.toHaveBeenCalled();
    expect(worker.sent).toEqual([]);
  });

  it("rejects a credential request missing its storage capability before invoking the callback", async () => {
    const onCredential = vi.fn(async () => null);
    const api = await controlled({ onCredential });
    const pending = api.version.list();
    await tick();
    const worker = latest();
    const { canStore: _canStore, ...request } = credentialRequest;
    worker.credential("missing-can-store", request);

    expect(await pending).toEqual({
      ok: false,
      code: "TRANSPORT_RESULT_UNKNOWN",
      error: "Worker 返回了无效消息，领域结果未知",
    });
    expect(onCredential).not.toHaveBeenCalled();
    expect(worker.sent).toEqual([]);
  });

  it.each([{ storage: "invalid" }, { unexpected: true }])("reports invalid credential callback values and malformed requests without leaking secrets (%j)", async (fields) => {
    const response = { username: "alice", password: "callback-secret", ...fields };
    const api = await controlled({ onCredential: async () => response as unknown as T.GitCredentialResponse });
    const pending = api.version.list();
    await tick();
    const worker = latest();
    worker.credential("bad-storage", { ...credentialRequest, canStore: true });
    await tick();
    expect(worker.sent).toEqual([{
      kind: "credential-response",
      requestId: "bad-storage",
      response: null,
      error: "Git credential callback returned an invalid response",
    }]);
    expect(JSON.stringify(worker.sent)).not.toContain("callback-secret");

    worker.credential("wrong-keys", { ...credentialRequest, unexpected: true });
    expect(await pending).toMatchObject({ ok: false, code: "TRANSPORT_RESULT_UNKNOWN" });
  });

  it("returns a bounded timeout response for an unresolved credential callback", async () => {
    vi.useFakeTimers();
    const api = await controlled({ onCredential: () => new Promise<null>(() => {}) });
    const pending = api.version.list();
    await Promise.resolve();
    const worker = latest();
    worker.credential("request-timeout");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(worker.sent).toEqual([{
      kind: "credential-response",
      requestId: "request-timeout",
      response: null,
      error: "Git credential callback timed out",
    }]);
    worker.finish();
    expect(await pending).toEqual(domainFailure);
  });
});
