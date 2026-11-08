import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";

import { createSyncFn } from "synckit";

import type {
  AsyncResult,
  ErrorCode,
  Progress,
  ProgressHandler,
  Result,
} from "../protocol/types.js";
import type {
  CredentialHandler,
  Execution,
  GitCommand,
  GitOptions,
  GitRequest,
  GitResult,
  Purpose,
} from "./types.js";

type GitWorker = (request: GitRequest) => Promise<GitResult>;

let syncWorker: ((request: GitRequest) => GitResult) | undefined;

const DEFAULT_TIMEOUT_MS = 120_000;
const CREDENTIAL_CALLBACK_TIMEOUT_MS = 120_000;

interface ValidatedExecutionInput {
  cwd: string;
  args: string[];
  purpose: Purpose;
  options: GitOptions;
  username?: string;
  onCredential?: CredentialHandler;
  onProgress?: ProgressHandler;
}

function workerUrl(): URL {
  return import.meta.url.endsWith(".ts")
    ? new URL("../../dist/src/git/worker.js", import.meta.url)
    : new URL("./worker.js", import.meta.url);
}

function getSyncWorker(): (request: GitRequest) => GitResult {
  syncWorker ??= createSyncFn<GitWorker>(workerUrl(), {
    execArgv: [],
    globalShims: [],
  });
  return syncWorker;
}

function requestOptions(options: GitOptions): GitOptions {
  return {
    ...options,
    env: {
      ...process.env,
      ...options.env,
    },
  };
}

export function runGitSync(
  cwd: string,
  args: readonly string[],
  options: GitOptions = {},
): GitResult {
  try {
    return getSyncWorker()({
      cwd,
      args: [...args],
      options: requestOptions(options),
    });
  } catch (error) {
    return {
      status: null, signal: null, stdout: "", stderr: "",
      error: { message: options.sensitive ? "Git command failed" : error instanceof Error ? error.message : String(error) },
    };
  }
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  options: GitOptions = {},
): Promise<GitResult> {
  if (options.remote === undefined) {
    return runGitSync(cwd, args, options);
  }

  const { executeAuthenticatedGit } = await import("./credentials.js");
  return executeAuthenticatedGit(cwd, args, options);
}

export async function executeGit(input: {
  cwd: string;
  command: GitCommand;
  username?: string;
  onCredential?: CredentialHandler;
  onProgress?: ProgressHandler;
}): AsyncResult<Execution> {
  const validated = validateExecutionInput(input);
  if (!validated.ok) return validated;

  const operationId = randomUUID();
  reportProgress(validated.data.onProgress, {
    operationId,
    operation: "git.execute",
    stage: "git",
    status: "started",
  });

  let result: Result<Execution>;
  try {
    const gitResult = await executeValidated(validated.data);
    result = mapGitResult(gitResult);
  } catch (error) {
    result = failure(
      errorCode(error),
      safeExecutionError(error),
    );
  }

  reportProgress(validated.data.onProgress, {
    operationId,
    operation: "git.execute",
    stage: "git",
    status: result.ok && result.data.failureKind === "none" ? "completed" : "failed",
  });
  return result;
}

async function executeValidated(input: ValidatedExecutionInput): Promise<GitResult> {
  const work = (): Promise<GitResult> => runGit(input.cwd, input.args, input.options);
  if (
    input.purpose === "local" ||
    (input.username === undefined && input.onCredential === undefined)
  ) {
    return work();
  }

  const { withGitAuthentication } = await import("./credentials.js");
  return withGitAuthentication(
    {
      ...(input.username === undefined ? {} : { username: input.username }),
      ...(input.onCredential === undefined
        ? {}
        : { onCredential: boundedCredentialHandler(input.onCredential) }),
    },
    work,
  );
}

function validateExecutionInput(value: unknown): Result<ValidatedExecutionInput> {
  const record = dataRecord(value);
  if (
    record === null ||
    !Object.hasOwn(record, "cwd") ||
    !Object.hasOwn(record, "command") ||
    !hasOnlyKeys(record, ["cwd", "command", "username", "onCredential", "onProgress"])
  ) {
    return failure("USAGE_ERROR", "Git execution input is invalid");
  }
  if (typeof record.cwd !== "string" || record.cwd.length === 0 || record.cwd.includes("\0") || !isAbsolute(record.cwd)) {
    return failure("INVALID_PATH", "Git execution cwd must be an absolute path");
  }

  const command = dataRecord(record.command);
  if (
    command === null ||
    !Object.hasOwn(command, "args") ||
    !Object.hasOwn(command, "purpose") ||
    !hasOnlyKeys(command, ["args", "purpose", "remote", "stdin", "timeoutMs", "config"])
  ) {
    return failure("USAGE_ERROR", "Git command is invalid");
  }

  const args = denseStringArray(command.args);
  if (args === null) {
    return failure("USAGE_ERROR", "Git command args must be an array of strings without NUL characters");
  }
  if (command.purpose !== "local" && command.purpose !== "read" && command.purpose !== "write") {
    return failure("USAGE_ERROR", "Git command purpose must be local, read, or write");
  }

  const purpose = command.purpose;
  const remote = command.remote;
  if (purpose === "local" && Object.hasOwn(command, "remote")) {
    return failure("USAGE_ERROR", "Local Git commands cannot declare a remote");
  }
  if (
    purpose !== "local" &&
    (typeof remote !== "string" || remote.trim().length === 0 || /[\r\n\0]/u.test(remote))
  ) {
    return failure("USAGE_ERROR", "Remote Git commands require a safe non-empty remote");
  }
  if (typeof remote === "string" && hasHttpUserInfo(remote)) {
    return failure("USAGE_ERROR", "Credentials embedded in a Git remote are not supported");
  }

  const stdin = command.stdin;
  if (stdin !== undefined && typeof stdin !== "string") {
    return failure("USAGE_ERROR", "Git command stdin must be a string");
  }
  const requestedTimeout = command.timeoutMs;
  if (
    requestedTimeout !== undefined &&
    (typeof requestedTimeout !== "number" || !Number.isSafeInteger(requestedTimeout) || requestedTimeout <= 0)
  ) {
    return failure("USAGE_ERROR", "Git command timeoutMs must be a positive integer");
  }
  const timeoutMs = requestedTimeout ?? DEFAULT_TIMEOUT_MS;

  const config = validateConfig(command.config);
  if (!config.ok) return config;
  const username = record.username;
  if (username !== undefined && !validUsername(username)) {
    return failure("USAGE_ERROR", "Git username must be non-empty and contain no CR, LF, or NUL characters");
  }
  const onCredential = record.onCredential;
  if (onCredential !== undefined && typeof onCredential !== "function") {
    return failure("USAGE_ERROR", "Git onCredential must be a function");
  }
  const onProgress = record.onProgress;
  if (onProgress !== undefined && typeof onProgress !== "function") {
    return failure("USAGE_ERROR", "Git onProgress must be a function");
  }

  const options: GitOptions = {
    timeoutMs,
    sensitive: purpose !== "local" || stdin !== undefined,
    ...(stdin === undefined ? {} : { input: stdin }),
    ...(config.data.length === 0 ? {} : { config: config.data }),
    ...(purpose === "local"
      ? {}
      : { remote: { url: remote as string, operation: purpose } }),
  };

  return {
    ok: true,
    data: {
      cwd: record.cwd,
      args,
      purpose,
      options,
      ...(username === undefined ? {} : { username }),
      ...(onCredential === undefined ? {} : { onCredential: onCredential as CredentialHandler }),
      ...(onProgress === undefined ? {} : { onProgress: onProgress as ProgressHandler }),
    },
  };
}

function validateConfig(value: unknown): Result<string[]> {
  if (value === undefined) return { ok: true, data: [] };
  const record = dataRecord(value);
  if (record === null) {
    return failure("USAGE_ERROR", "Git command config must be a string record");
  }

  const config: string[] = [];
  for (const [key, entry] of Object.entries(record)) {
    if (
      key.length === 0 ||
      key !== key.trim() ||
      /[=\r\n\0]/u.test(key) ||
      typeof entry !== "string" ||
      entry.includes("\0")
    ) {
      return failure("USAGE_ERROR", "Git command config contains an invalid key or value");
    }
    config.push(`${key}=${entry}`);
  }
  return { ok: true, data: config };
}

function mapGitResult(result: GitResult): Result<Execution> {
  if (result.error !== undefined && !isTimeoutResult(result)) {
    return failure(
      errorCode(result.error),
      result.error.message || "Git command failed",
      legacyAuthenticationIssue(result.error),
    );
  }

  return {
    ok: true,
    data: {
      exitCode: result.status,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
      failureKind: classifyExecutionFailure(result),
    },
  };
}

function classifyExecutionFailure(result: GitResult): Execution["failureKind"] {
  if (result.status === 0 && result.signal === null && result.error === undefined) return "none";
  if (isTimeoutResult(result)) return "timeout";

  const text = `${result.stderr}\n${result.error?.message ?? ""}`.toLowerCase();
  if (
    /\b401\b|unauthori[sz]ed|authentication (?:failed|required)|invalid (?:username|password|credentials?)|could not read (?:username|password)|unable to get (?:username|password) from user|terminal prompts disabled|permission denied \((?:publickey|password|keyboard-interactive)[^)]*\)/u.test(text)
  ) {
    return "authentication";
  }
  if (
    /\b403\b|forbidden|access denied|write access (?:to repository )?not granted|not permitted|permission denied/u.test(text)
  ) {
    return "permission";
  }
  if (
    /could not resolve host|failed to connect|connection (?:refused|reset|closed)|network is unreachable|could not read from remote repository|remote end hung up|rpc failed|proxy|\b(?:ssl|tls)\b|http2 framing/u.test(text)
  ) {
    return "transport";
  }
  return "unknown";
}

function isTimeoutResult(result: GitResult): boolean {
  return result.error?.code?.toUpperCase() === "ETIMEDOUT";
}

function boundedCredentialHandler(handler: CredentialHandler): CredentialHandler {
  return (request) => new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Git credential callback timed out")),
      CREDENTIAL_CALLBACK_TIMEOUT_MS,
    );
    Promise.resolve()
      .then(() => handler(request))
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}

function reportProgress(handler: ProgressHandler | undefined, event: Progress): void {
  if (handler === undefined) return;
  try {
    const returned = handler(event) as unknown;
    if (isPromiseLike(returned)) void Promise.resolve(returned).catch(() => undefined);
  } catch {
    // Progress observers cannot change an already-running Git operation.
  }
}

function errorCode(error: unknown): ErrorCode {
  if (typeof error !== "object" || error === null || !("code" in error)) return "GIT_FAILED";
  const code = (error as { code?: unknown }).code;
  switch (code) {
    case "GIT_AUTH_REQUIRED":
    case "GIT_AUTH_REJECTED":
    case "GIT_REMOTE_ACCESS_DENIED":
    case "GIT_CREDENTIAL_HELPER_REQUIRED":
    case "GIT_AUTH_CANCELLED":
      return code;
    default:
      return "GIT_FAILED";
  }
}

function safeExecutionError(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return "Git command failed";
}

function legacyAuthenticationIssue(error: GitResult["error"]): string | undefined {
  return error?.code === "GIT_REMOTE_ACCESS_UNDETERMINED" || error?.code === "GIT_CREDENTIAL_STORE_FAILED"
    ? error.code
    : undefined;
}

function failure<T>(code: ErrorCode, error: string, issueCode?: string): Result<T> {
  return {
    ok: false,
    code,
    error,
    ...(issueCode === undefined
      ? {}
      : {
          details: {
            issues: [{ code: issueCode, message: error, severity: "block" }],
            retryable: false,
            effect: issueCode === "GIT_CREDENTIAL_STORE_FAILED" ? "partial" : "none",
            recoveryId: null,
          },
        }),
  };
}

function validUsername(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !/[\r\n\0]/u.test(value);
}

function hasHttpUserInfo(value: string): boolean {
  if (!/^https?:\/\//iu.test(value)) return false;
  try {
    const url = new URL(value);
    return url.username.length > 0 || url.password.length > 0;
  } catch {
    return false;
  }
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function dataRecord(value: unknown): Record<string, unknown> | null {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.some((key) => typeof key !== "string")) return null;
    const result = Object.create(null) as Record<string, unknown>;
    for (const key of keys as string[]) {
      const descriptor = descriptors[key];
      if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) return null;
      result[key] = descriptor.value;
    }
    return result;
  } catch {
    return null;
  }
}

function denseStringArray(value: unknown): string[] | null {
  try {
    if (!Array.isArray(value)) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.some((key) => typeof key !== "string")) return null;
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
    if (
      lengthDescriptor === undefined ||
      typeof lengthDescriptor.value !== "number" ||
      !Number.isSafeInteger(lengthDescriptor.value) ||
      lengthDescriptor.value < 0 ||
      keys.length !== lengthDescriptor.value + 1
    ) {
      return null;
    }

    const result: string[] = [];
    for (let index = 0; index < lengthDescriptor.value; index += 1) {
      const descriptor = descriptors[String(index)];
      if (
        descriptor === undefined ||
        descriptor.enumerable !== true ||
        !("value" in descriptor) ||
        typeof descriptor.value !== "string" ||
        descriptor.value.includes("\0")
      ) {
        return null;
      }
      result.push(descriptor.value);
    }
    return result;
  } catch {
    return null;
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && "then" in value && typeof value.then === "function";
}
