import { randomUUID } from "node:crypto";
import { isMainThread, parentPort, workerData, type MessagePort } from "node:worker_threads";
import type { ApiResult, CoreProgressEvent, FailureDetails } from "./types.js";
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function publicDetails(value: unknown): FailureDetails | undefined {
  if (!isRecord(value)
    || typeof value.effect !== "string" || !["none", "rolled_back", "rolled-back", "partial"].includes(value.effect)
    || typeof value.retryable !== "boolean" || !Array.isArray(value.issues)) return undefined;
  const issues: FailureDetails["issues"] = [];
  for (const issue of value.issues) {
    if (!isRecord(issue) || typeof issue.code !== "string" || typeof issue.message !== "string") return undefined;
    const chunk = typeof issue.chunk_id === "string" ? issue.chunk_id : issue.chunk;
    issues.push({
      code: issue.code,
      message: issue.message,
      ...(typeof chunk === "string" ? { chunk_id: chunk } : {}),
      ...(typeof issue.file === "string" ? { file: issue.file } : {}),
    });
  }
  return {
    effect: value.effect === "rolled-back" ? "rolled_back" : value.effect as FailureDetails["effect"],
    retryable: value.retryable,
    issues,
  };
}

function unknownResult(message: string): Failure {
  return { ok: false, code: "TRANSPORT_RESULT_UNKNOWN", error: message };
}

function failure(error: unknown): Failure {
  const record = isRecord(error) ? error : undefined;
  const code = typeof record?.code === "string" && record.code.length > 0 ? record.code : "INTERNAL_ERROR";
  const message = typeof record?.message === "string" ? record.message : String(error);
  if (code === "TRANSPORT_RESULT_UNKNOWN") return unknownResult(message);
  const details = publicDetails(record?.details);
  return {
    ok: false,
    code,
    error: message,
    ...(details === undefined ? {} : { details }),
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
const credentialFailure = (message = "Git credential callback failed"): Error => new Error(message);

async function run(port: MessagePort, operation: OperationRequest): Promise<void> {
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
      } catch {
        // A domain result that cannot be cloned is a transport failure. The
        // fallback contains only strings and booleans and is always cloneable.
        port.postMessage({ kind: "result", result: unknownResult("领域结果无法传输，结果未知") });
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
    if (typeof record.error === "string") {
      pending.reject(credentialFailure(record.error));
      return;
    }
    if (record.error !== undefined || !credentialResponse(record.response)) {
      pending.reject(credentialFailure());
      return;
    }
    pending.resolve(record.response);
  };
  port.on("message", onMessage);
  process.on("uncaughtException", onUnhandled);
  process.on("unhandledRejection", onUnhandled);

  try {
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
          pending.reject(credentialFailure("Git credential callback timed out"));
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
  void run(parentPort, workerData as OperationRequest);
}
