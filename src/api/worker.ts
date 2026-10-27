import { randomUUID } from "node:crypto";
import { isMainThread, parentPort, workerData, type MessagePort } from "node:worker_threads";
import type { ApiResult, CoreProgressEvent } from "./types.js";
import type { GitCredentialRequest, GitCredentialResponse } from "../git/types.js";

interface OperationRequest {
  cwd: string;
  operation: string;
  input: unknown;
  operationId: string;
  credentialEnabled: boolean;
  gitUsername?: string;
}

type Failure = Extract<ApiResult<object>, { ok: false }>;

function failure(error: unknown): Failure {
  let code = "INTERNAL_ERROR";
  let message = "Worker 执行失败";
  try {
    message = String(error);
  } catch {
    // Even an unprintable thrown value must produce a valid error envelope.
  }
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    try {
      const value: unknown = Reflect.get(error, "code");
      if (typeof value === "string" && value.length > 0) code = value;
    } catch {
      // Error accessors are not allowed to prevent reporting the failure.
    }
    try {
      const value: unknown = Reflect.get(error, "message");
      if (typeof value === "string") message = value;
    } catch {
      // Keep the best available printable representation.
    }
  }
  return { ok: false, code, error: message };
}

/** Check the transport envelope; business input validation belongs to operations. */
function request(value: unknown): OperationRequest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Worker 请求须为对象");
  }
  const record = value as Record<string, unknown>;
  const fields = ["cwd", "operation", "input", "operationId", "credentialEnabled", "gitUsername"];
  const required = ["cwd", "operation", "input", "operationId", "credentialEnabled"];
  if (Object.keys(record).some((key) => !fields.includes(key))
    || required.some((key) => !Object.hasOwn(record, key))) {
    throw new Error("Worker 请求字段非法");
  }
  if (typeof record.cwd !== "string" || record.cwd.trim().length === 0
    || typeof record.operation !== "string" || record.operation.trim().length === 0
    || typeof record.operationId !== "string" || record.operationId.trim().length === 0
    || typeof record.credentialEnabled !== "boolean"
    || (record.gitUsername !== undefined && !credentialField(record.gitUsername))) {
    throw new Error("Worker 请求缺少有效的 cwd、operation 或 operationId");
  }
  return {
    cwd: record.cwd, operation: record.operation,
    input: record.input, operationId: record.operationId,
    credentialEnabled: record.credentialEnabled,
    ...(record.gitUsername === undefined ? {} : { gitUsername: record.gitUsername as string }),
  };
}

function credentialField(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !/[\r\n\0]/u.test(value);
}

function credentialResponse(value: unknown): value is GitCredentialResponse | null {
  if (value === null) return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  return (keys.length === 2 || keys.length === 3)
    && keys.every((key) => key === "username" || key === "password" || key === "storage")
    && Object.hasOwn(record, "username") && Object.hasOwn(record, "password")
    && credentialField(record.username) && credentialField(record.password)
    && (record.storage === undefined || record.storage === "store");
}

interface PendingCredential {
  resolve: (response: GitCredentialResponse | null) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const credentialTimeoutMs = 120_000;
const credentialFailure = (): Error => new Error("Git credential callback failed");

async function run(port: MessagePort, input: unknown): Promise<void> {
  let completed = false;
  const pendingCredentials = new Map<string, PendingCredential>();
  const clearCredentials = (): void => {
    port.off("message", onMessage);
    for (const pending of pendingCredentials.values()) {
      clearTimeout(pending.timer);
      pending.reject(credentialFailure());
    }
    pendingCredentials.clear();
  };
  const finish = (result: ApiResult<object>): void => {
    if (completed) return;
    completed = true;
    try {
      try {
        port.postMessage({ kind: "result", result });
      } catch (error) {
        // A domain result that cannot be cloned is a transport failure. The
        // fallback contains only strings and booleans and is always cloneable.
        port.postMessage({ kind: "result", result: failure(error) });
      }
    } catch {
      // A closed parent port cannot receive a result; still release our handles.
    } finally {
      clearCredentials();
      process.off("uncaughtException", onUnhandled);
      process.off("unhandledRejection", onUnhandled);
      port.close();
    }
  };
  const onUnhandled = (error: unknown): void => finish(failure(error));
  const onMessage = (message: unknown): void => {
    if (completed || message === null || typeof message !== "object" || Array.isArray(message)) return;
    const record = message as Record<string, unknown>;
    if (record.kind !== "credential-response"
      || typeof record.requestId !== "string"
      || !pendingCredentials.has(record.requestId)) return;
    const pending = pendingCredentials.get(record.requestId)!;
    pendingCredentials.delete(record.requestId);
    clearTimeout(pending.timer);
    const keys = Object.keys(record);
    const validKeys = keys.length === 3 || (keys.length === 4 && Object.hasOwn(record, "error"));
    if (!validKeys || !Object.hasOwn(record, "response")
      || (record.error !== undefined && typeof record.error !== "string")
      || !credentialResponse(record.response)) {
      pending.reject(credentialFailure());
      return;
    }
    if (record.error !== undefined) {
      pending.reject(credentialFailure());
      return;
    }
    pending.resolve(record.response);
  };
  port.on("message", onMessage);
  process.on("uncaughtException", onUnhandled);
  process.on("unhandledRejection", onUnhandled);

  try {
    const operation = request(input);
    // Loading failures are reported through the same envelope. Importing this
    // entry on the main thread never loads the domain graph or installs hooks.
    const [{ executeOperation }, { withProgress }, { withGitAuthentication }] = await Promise.all([
      import("./operations.js"),
      import("../foundation/progress.js"),
      import("../git/credentials.js"),
    ]);
    const onCredential = operation.credentialEnabled
      ? (credentialRequest: GitCredentialRequest): Promise<GitCredentialResponse | null> => new Promise((resolve, reject) => {
        const requestId = randomUUID();
        const timer = setTimeout(() => {
          const pending = pendingCredentials.get(requestId);
          if (pending === undefined) return;
          pendingCredentials.delete(requestId);
          pending.reject(credentialFailure());
        }, credentialTimeoutMs);
        pendingCredentials.set(requestId, { resolve, reject, timer });
        try {
          port.postMessage({ kind: "credential", requestId, request: credentialRequest });
        } catch {
          clearTimeout(timer);
          pendingCredentials.delete(requestId);
          reject(credentialFailure());
        }
      })
      : undefined;
    const data = await withGitAuthentication({
      ...(onCredential === undefined ? {} : { onCredential }),
      ...(operation.gitUsername === undefined ? {} : { username: operation.gitUsername }),
    }, () => withProgress((progress) => {
        if (completed) return;
        const event: CoreProgressEvent = {
          stage: progress.stage,
          status: progress.status,
          operation: operation.operation,
          operationId: operation.operationId,
        };
        try {
          port.postMessage({ kind: "progress", event });
        } catch {
          // Display delivery must never change or retry an executed operation.
        }
      }, () => executeOperation(operation.cwd, operation.operation, operation.input)));
    finish({ ok: true, data });
  } catch (error) {
    finish(failure(error));
  }
}

// The entry has no filesystem, output or listener side effects when imported
// by the host. Only a worker's dedicated parent port activates execution.
if (!isMainThread && parentPort !== null) {
  void run(parentPort, workerData);
}
