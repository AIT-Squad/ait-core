import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type {
  GitCredentialHandler,
  GitCredentialRequest,
  GitCredentialResponse,
} from "../git/types.js";
import { evaluateWriteGuard } from "../orchestration/guard-decisions.js";
import type { ApiResult, CoreApi, CoreApiOptions, CoreProgressEvent, FailureDetails } from "./types.js";

type IoGroup = Exclude<keyof CoreApi, "guard">;
type Operation = {
  [Group in IoGroup]: `${Group}.${keyof CoreApi[Group] & string}`;
}[IoGroup];
type Failure = Extract<ApiResult<object>, { ok: false }>;
type IoMethod = (...args: never[]) => Promise<ApiResult<object>>;

class UsageError extends Error {
  readonly code = "USAGE_ERROR";

  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/**
 * Capture normal call data before waiting for the project's write queue.
 * executeOperation owns the business schemas, including unknown fields.
 */
function snapshotArgument(args: unknown[]): unknown {
  if (args.length > 1) throw new UsageError("只接受一个参数对象");
  try {
    return structuredClone(args[0]);
  } catch {
    throw new UsageError("参数包含无法传输的数据");
  }
}

/** Factory options and the synchronous guard never cross the worker boundary. */
function localInput(args: unknown[], allowed: readonly string[], optional = false): Record<string, unknown> {
  if (args.length > 1) throw new UsageError("只接受一个参数对象");
  const input = args[0] === undefined && optional ? {} : args[0];
  if (!isRecord(input)) throw new UsageError("参数须为对象");
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new UsageError(`未知参数：${key}`);
  }
  return input;
}

const writeOperations = new Set<Operation>([
  "project.clone", "project.setRepositories",
  "version.create", "version.commit", "version.confirm", "version.merge", "version.backfillTags",
  "prd.confirm", "prd.revert", "fsd.confirm", "fsd.revert", "tdd.confirm", "tdd.revert",
  "delivery.prepare", "graph.sync", "state.save", "index.rebuild",
  "acceptance.set", "acceptance.run", "generation.registerReceipt",
]);

/** Scheduling classification is independent of parameter validity. */
function isWrite(operation: Operation, input: unknown): boolean {
  if (operation === "project.init") return !isRecord(input) || input.check !== true;
  if (operation === "publish.push") return !isRecord(input) || input.dryRun !== true;
  if (operation === "version.revert") return !isRecord(input) || input.preview !== true;
  if (operation === "fsd.confirm" && isRecord(input) && input.reviewContext === true) return false;
  if (operation === "prd.create" || operation === "fsd.create"
    || operation === "tdd.create" || operation === "fsd.decompose") {
    if (!isRecord(input)) return true;
    if (Object.hasOwn(input, "evolution")) {
      return !isRecord(input.evolution) || input.evolution.kind !== "analyze";
    }
    return input.content !== undefined;
  }
  return writeOperations.has(operation);
}

function failure(error: unknown): Failure {
  const record = typeof error === "object" && error !== null ? error as Record<string, unknown> : undefined;
  const details = failureDetails(record?.details);
  return {
    ok: false,
    code: typeof record?.code === "string" && record.code.length > 0 ? record.code : "INTERNAL_ERROR",
    error: typeof record?.message === "string" ? record.message : String(error),
    ...(details === null ? {} : { details }),
  };
}

function beforeDispatchFailure(error: unknown): Failure {
  const result = failure(error);
  return { ...result, details: { effect: "none", retryable: false, issues: [] } };
}

function transportUnknown(message: string): Failure {
  return { ok: false, code: "TRANSPORT_RESULT_UNKNOWN", error: message };
}

// All clients in this module share the queue and callback context. No project
// lookup, filesystem access or worker startup happens while creating a client.
const writes = new Map<string, Promise<void>>();
const callbackContext = new AsyncLocalStorage<boolean>();

interface WorkerRun {
  result: Promise<ApiResult<object>>;
  /** Resolves only when no worker was started or its thread really stopped. */
  stopped: Promise<void>;
}

function serialize(cwd: string, work: () => WorkerRun): Promise<ApiResult<object>> {
  const normalized = path.normalize(cwd);
  const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  const previous = writes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const finished = new Promise<void>((resolve) => { release = resolve; });
  writes.set(key, finished);
  const start = (): Promise<ApiResult<object>> => {
    try {
      const execution = work();
      void execution.stopped.then(release);
      return execution.result;
    } catch (error) {
      release();
      return Promise.resolve(beforeDispatchFailure(error));
    }
  };
  const result = previous.then(start, start);
  void finished.then(() => {
    if (writes.get(key) === finished) writes.delete(key);
  });
  return result;
}

function workerUrl(): URL {
  // Source tests execute only this checkout's freshly built JavaScript worker.
  // Installed packages always use the adjacent compiled worker, never user cwd.
  return new URL(import.meta.url.endsWith(".ts") ? "../../dist/src/api/worker.js" : "./worker.js", import.meta.url);
}

const progressStages = new Set(["read", "validate", "assemble", "write_bundle", "register_delivery", "acceptance", "git", "persist"]);
const progressStatuses = new Set(["started", "completed", "failed"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every((key) => Object.hasOwn(value, key))
    && keys.every((key) => required.includes(key) || optional.includes(key));
}

function failureDetails(value: unknown): FailureDetails | null {
  if (!isRecord(value) || !exactKeys(value, ["effect", "retryable", "issues"])) return null;
  if (typeof value.effect !== "string" || !["none", "rolled_back", "partial"].includes(value.effect)
    || typeof value.retryable !== "boolean"
    || !Array.isArray(value.issues)) return null;
  const issues: FailureDetails["issues"] = [];
  for (const issue of value.issues) {
    if (!isRecord(issue) || !exactKeys(issue, ["code", "message"], ["chunk_id", "file"])
      || typeof issue.code !== "string" || issue.code.length === 0 || typeof issue.message !== "string"
      || Object.hasOwn(issue, "chunk_id") && typeof issue.chunk_id !== "string"
      || Object.hasOwn(issue, "file") && typeof issue.file !== "string") return null;
    issues.push({ code: issue.code, message: issue.message,
      ...(typeof issue.chunk_id === "string" ? { chunk_id: issue.chunk_id } : {}),
      ...(typeof issue.file === "string" ? { file: issue.file } : {}) });
  }
  return { effect: value.effect as FailureDetails["effect"], retryable: value.retryable, issues };
}

function isResult(value: unknown): value is ApiResult<object> {
  if (!isRecord(value)) return false;
  if (value.ok === true) return exactKeys(value, ["ok", "data"]) && isRecord(value.data);
  if (value.ok !== false || typeof value.code !== "string" || value.code.length === 0 || typeof value.error !== "string") return false;
  if (value.code === "TRANSPORT_RESULT_UNKNOWN") return exactKeys(value, ["ok", "code", "error"]);
  return exactKeys(value, ["ok", "code", "error"], ["details"])
    && (!Object.hasOwn(value, "details") || failureDetails(value.details) !== null);
}

function isProgress(value: unknown, operation: string, operationId: string): value is CoreProgressEvent {
  return isRecord(value) && exactKeys(value, ["operation", "operationId", "stage", "status"])
    && value.operation === operation && value.operationId === operationId
    && typeof value.stage === "string" && progressStages.has(value.stage)
    && typeof value.status === "string" && progressStatuses.has(value.status);
}

function notify(listener: CoreApiOptions["onProgress"], event: CoreProgressEvent): void {
  if (listener === undefined) return;
  callbackContext.run(true, () => {
    try {
      // Void callbacks may still be async at runtime. Observe their rejection
      // without delaying the operation or letting presentation affect its result.
      const returned: unknown = listener(event);
      void Promise.resolve(returned).catch(() => undefined);
    } catch {
      // Progress is an observation, not a transaction hook.
    }
  });
}

const credentialReasons = new Set(["missing", "rejected", "denied", "unknown"]);

function isCredentialRequest(value: unknown): value is GitCredentialRequest {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !["url", "operation", "reason", "username", "attempt", "canStore"].includes(key))
    || !["url", "operation", "reason", "attempt", "canStore"].every((key) => Object.hasOwn(value, key))) {
    return false;
  }
  return typeof value.url === "string" && value.url.trim().length > 0
    && (value.operation === "read" || value.operation === "write")
    && typeof value.reason === "string" && credentialReasons.has(value.reason)
    && (value.username === undefined || credentialField(value.username))
    && Number.isSafeInteger(value.attempt) && (value.attempt as number) >= 1
    && typeof value.canStore === "boolean";
}

function credentialField(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !/[\r\n\0]/u.test(value);
}

function credentialResponse(value: unknown): GitCredentialResponse | null {
  if (!isRecord(value) || !exactKeys(value, ["username", "password"], ["storage"])) return null;
  const storage = value.storage;
  if (!credentialField(value.username) || !credentialField(value.password)
    || (storage !== undefined && storage !== "store")) {
    return null;
  }
  return {
    username: value.username,
    password: value.password,
    ...(storage === "store" ? { storage } : {}),
  };
}

const credentialCallbackFailed = "Git credential callback failed";
const credentialCallbackInvalid = "Git credential callback returned an invalid response";
const credentialCallbackTimedOut = "Git credential callback timed out";
const credentialTimeoutMs = 120_000;

function runWorker(
  cwd: string,
  operation: Operation,
  input: unknown,
  listener: CoreApiOptions["onProgress"],
  credentialHandler: GitCredentialHandler | undefined,
  gitUsername: string | undefined,
): WorkerRun {
  let resolveResult!: (result: ApiResult<object>) => void;
  let resolveStopped!: () => void;
  const result = new Promise<ApiResult<object>>((resolve) => { resolveResult = resolve; });
  const stopped = new Promise<void>((resolve) => { resolveStopped = resolve; });
  {
    let worker: Worker;
    const operationId = randomUUID();
    try {
      worker = new Worker(workerUrl(), {
        workerData: {
          cwd, operation, input, operationId,
          credentialEnabled: credentialHandler !== undefined,
          ...(gitUsername === undefined ? {} : { gitUsername }),
        },
        // The entry is compiled JS; host eval/TS-loader flags are not required.
        execArgv: [], stdout: true, stderr: true,
      });
    } catch (error) {
      resolveResult(beforeDispatchFailure(error));
      resolveStopped();
      return { result, stopped };
    }
    let pendingSuccess: Extract<ApiResult<object>, { ok: true }> | undefined;
    let settled = false;
    let threadStopped = false;
    let terminationRequested = false;
    const credentialRequests = new Set<string>();
    const credentialTimers = new Map<string, NodeJS.Timeout>();
    const clearCredentialRequests = (): void => {
      for (const timer of credentialTimers.values()) clearTimeout(timer);
      credentialTimers.clear();
      credentialRequests.clear();
    };
    const finish = (value: ApiResult<object>): void => {
      if (settled) return;
      settled = true;
      pendingSuccess = undefined;
      clearCredentialRequests();
      resolveResult(value);
    };
    const finishStopped = (): void => {
      if (threadStopped) return;
      threadStopped = true;
      clearCredentialRequests();
      worker.off("message", onMessage);
      worker.off("messageerror", onError);
      worker.off("error", onError);
      worker.off("exit", onExit);
      resolveStopped();
    };
    const stop = (): void => {
      if (threadStopped || terminationRequested) return;
      terminationRequested = true;
      try {
        void worker.terminate().then(onExit, () => {
          // A rejection proves neither thread exit nor a domain failure.
          // The exit listener and write gate remain until actual termination.
        });
      } catch {
        // Keep the actual exit observer and the same-cwd write gate.
      }
    };
    const fail = (value: Failure): void => {
      finish(value);
      stop();
    };
    const onError = (): void => fail(transportUnknown("Worker 传输失败，领域结果未知"));
    const onExit = (code: number): void => {
      finish(pendingSuccess ?? transportUnknown(`Worker 在返回有效领域结果前退出（exitCode=${code}），领域结果未知`));
      finishStopped();
    };
    const respondToCredential = (requestId: string, request: GitCredentialRequest): void => {
      if (credentialHandler === undefined || credentialRequests.has(requestId)) {
        fail(transportUnknown("Worker 返回了无效认证请求，领域结果未知"));
        return;
      }
      credentialRequests.add(requestId);
      let callbackSettled = false;
      const send = (response: GitCredentialResponse | null, error?: string): void => {
        if (callbackSettled) return;
        callbackSettled = true;
        const timer = credentialTimers.get(requestId);
        if (timer !== undefined) clearTimeout(timer);
        credentialTimers.delete(requestId);
        if (settled || pendingSuccess !== undefined) return;
        try {
          worker.postMessage({
            kind: "credential-response", requestId, response,
            ...(error === undefined ? {} : { error }),
          });
        } catch {
          fail(transportUnknown("无法传输认证响应，领域结果未知"));
        }
      };
      credentialTimers.set(requestId, setTimeout(() => {
        send(null, credentialCallbackTimedOut);
      }, credentialTimeoutMs));
      void callbackContext.run(true, async () => {
        try {
          const response = await credentialHandler(request);
          if (response === null) {
            send(null);
            return;
          }
          const snapshot = credentialResponse(response);
          if (snapshot === null) {
            send(null, credentialCallbackInvalid);
            return;
          }
          send(snapshot);
        } catch {
          send(null, credentialCallbackFailed);
        }
      });
    };
    const onMessage = (message: unknown): void => {
      if (settled) return;
      if (pendingSuccess !== undefined) {
        fail(transportUnknown("Worker 返回终态后又发送消息，领域结果未知"));
        return;
      }
      if (isRecord(message) && exactKeys(message, ["kind", "event"]) && message.kind === "progress"
        && isProgress(message.event, operation, operationId)) {
        notify(listener, message.event);
      } else if (isRecord(message) && exactKeys(message, ["kind", "requestId", "request"]) && message.kind === "credential"
        && typeof message.requestId === "string" && message.requestId.length > 0
        && isCredentialRequest(message.request)) {
        respondToCredential(message.requestId, message.request);
      } else if (isRecord(message) && exactKeys(message, ["kind", "result"]) && message.kind === "result" && isResult(message.result)) {
        if (!message.result.ok) {
          fail(message.result);
          return;
        }
        // A valid success is provisional until all worker messages have arrived.
        pendingSuccess = message.result;
        clearCredentialRequests();
        stop();
      } else {
        fail(transportUnknown("Worker 返回了无效消息，领域结果未知"));
      }
    };
    worker.on("message", onMessage);
    worker.on("messageerror", onError);
    worker.on("error", onError);
    worker.once("exit", onExit);
    // Explicit streams keep incidental domain output off the host's stdout.
    worker.stdout?.resume();
    worker.stderr?.resume();
  }
  return { result, stopped };
}

/** Create an inert client bound to the caller's current working directory. */
export function createCoreApi(options?: CoreApiOptions): CoreApi {
  const settings = localInput(Array.from(arguments), ["onProgress", "onCredential", "gitUsername"], true);
  if (settings.onProgress !== undefined && typeof settings.onProgress !== "function") {
    throw new UsageError("参数非法：onProgress");
  }
  if (settings.onCredential !== undefined && typeof settings.onCredential !== "function") {
    throw new UsageError("参数非法：onCredential");
  }
  if (settings.gitUsername !== undefined && !credentialField(settings.gitUsername)) {
    throw new UsageError("参数非法：gitUsername");
  }
  const listener = settings.onProgress as CoreApiOptions["onProgress"];
  const credentialHandler = settings.onCredential as GitCredentialHandler | undefined;
  const gitUsername = settings.gitUsername as string | undefined;
  const cwd = process.cwd();

  const invoke = async (operation: Operation, args: unknown[]): Promise<ApiResult<object>> => {
    try {
      const input = snapshotArgument(args);
      const writing = isWrite(operation, input);
      if (writing && callbackContext.getStore() === true) {
        throw new UsageError("回调不能重入写操作");
      }
      const work = (): WorkerRun => runWorker(
        cwd, operation, input, listener, credentialHandler, gitUsername,
      );
      return await (writing ? serialize(cwd, work) : work().result);
    } catch (error) {
      return beforeDispatchFailure(error);
    }
  };
  // The public signatures (including delivery overloads) are supplied by
  // CoreApi. Only this private bridge crosses the structured-clone boundary.
  const method = <Method extends IoMethod>(operation: Operation): Method =>
    ((...args: unknown[]) => invoke(operation, args)) as unknown as Method;

  return {
    project: {
      documentVersion: method("project.documentVersion"), init: method("project.init"), clone: method("project.clone"),
      getRepositories: method("project.getRepositories"), setRepositories: method("project.setRepositories"),
    },
    version: {
      create: method("version.create"), commit: method("version.commit"), status: method("version.status"),
      confirm: method("version.confirm"), merge: method("version.merge"), revert: method("version.revert"),
      backfillTags: method("version.backfillTags"), list: method("version.list"), inspect: method("version.inspect"),
    },
    prd: { create: method("prd.create"), confirm: method("prd.confirm"), revert: method("prd.revert") },
    fsd: {
      create: method("fsd.create"), confirm: method("fsd.confirm"), revert: method("fsd.revert"),
      decompose: method("fsd.decompose"),
    },
    tdd: { create: method("tdd.create"), confirm: method("tdd.confirm"), revert: method("tdd.revert") },
    delivery: { prepare: method("delivery.prepare") },
    graph: {
      query: method("graph.query"), impact: method("graph.impact"), sync: method("graph.sync"),
      export: method("graph.export"), validateNewModel: method("graph.validateNewModel"),
    },
    search: {
      query: method("search.query"), baselineSummary: method("search.baselineSummary"),
      baselineStats: method("search.baselineStats"),
    },
    state: { get: method("state.get"), render: method("state.render"), save: method("state.save") },
    index: { rebuild: method("index.rebuild") },
    acceptance: { set: method("acceptance.set"), show: method("acceptance.show"), run: method("acceptance.run") },
    publish: { push: method("publish.push") },
    session: { get: method("session.get") },
    generation: {
      registerReceipt: method("generation.registerReceipt"), verifyReceipts: method("generation.verifyReceipts"),
      status: method("generation.status"),
    },
    governance: { getPolicy: method("governance.getPolicy") },
    guard: {
      evaluate(...args: unknown[]) {
        try {
          const input = localInput(args, ["toolName", "input"]);
          if (typeof input.toolName !== "string" || input.toolName.trim().length === 0) {
            throw new UsageError("参数非法：toolName");
          }
          if (!Object.hasOwn(input, "input")) throw new UsageError("缺参数：input");
          return {
            ok: true,
            data: evaluateWriteGuard({ projectRoot: cwd, cwd, toolName: input.toolName, input: input.input }),
          };
        } catch (error) {
          return failure(error);
        }
      },
    },
  };
}
