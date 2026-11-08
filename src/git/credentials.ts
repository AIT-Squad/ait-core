import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

import type * as Protocol from "../protocol/types.js";
import { runGitSync } from "./runner.js";
import type {
  GitAuthenticationOptions,
  GitCredentialRequest,
  GitCredentialResponse,
  GitOptions,
  GitResult,
  RemoteContext,
  RepositoryState,
} from "./types.js";

interface AuthenticationContext extends GitAuthenticationOptions {
  readonly requestingCredential: boolean;
}

interface StoredCredential {
  username: string;
  password: string;
}

type FailureKind = "authentication" | "denied" | "undetermined" | "other";

type HelperInspection =
  | { kind: "ready"; configured: boolean }
  | { kind: "failed"; result: GitResult };

type CredentialLookup =
  | { kind: "found"; credential: StoredCredential; canStore: boolean }
  | { kind: "missing"; canStore: boolean }
  | { kind: "failed"; result: GitResult };

type HelperPreparation =
  | { kind: "ready" }
  | { kind: "missing" }
  | { kind: "read-failed"; message: string }
  | { kind: "store-failed"; message: string };

type CredentialVerification =
  | { kind: "verified" }
  | { kind: "failed"; message: string };

type CredentialInvocation =
  | { kind: "response"; value: unknown }
  | { kind: "failure"; result: GitResult };

type MarkerState = "absent" | "present" | "unreadable";

const authentication = new AsyncLocalStorage<AuthenticationContext>();
const CREDENTIAL_CALLBACK_TIMEOUT_MS = 120_000;
const REPOSITORY_READ_OPTIONS: GitOptions = {
  env: { GIT_OPTIONAL_LOCKS: "0" },
};

const FAILURE_MESSAGES: Record<string, string> = {
  GIT_FAILED: "Git operation failed",
  GIT_AUTH_REQUIRED: "Git remote authentication is required",
  GIT_AUTH_CANCELLED: "Git remote authentication was cancelled",
  GIT_AUTH_REJECTED: "Git rejected the selected credential",
  GIT_REMOTE_ACCESS_DENIED: "The selected account does not have access to the Git remote",
  GIT_REMOTE_ACCESS_UNDETERMINED: "Git remote access could not be determined safely",
  GIT_CREDENTIAL_HELPER_REQUIRED: "A configured Git credential helper is required to store credentials",
  GIT_CREDENTIAL_STORE_FAILED: "Git credential helper did not save the selected credential",
};

export function withGitAuthentication<T>(
  options: GitAuthenticationOptions,
  work: () => Promise<T>,
): Promise<T> {
  const parent = authentication.getStore();
  if (parent?.requestingCredential) {
    return Promise.reject(authError("GIT_AUTH_REQUIRED", "Credential callbacks cannot start another authenticated Git operation"));
  }
  return authentication.run({ ...options, requestingCredential: false }, work);
}

export async function executeAuthenticatedGit(
  cwd: string,
  args: readonly string[],
  options: GitOptions,
): Promise<GitResult> {
  const remote = options.remote;
  if (!remote) return runGitSync(cwd, args, withoutRemote(options));
  if (hasUnsafeRemoteSecret(remote.url)) {
    return failure("GIT_AUTH_REQUIRED", "Credentials embedded in a Git remote URL are not supported");
  }

  const endpoint = remote.operation === "write" ? remote.url : resolveEffectiveEndpoint(cwd, remote.url, options);
  if (typeof endpoint !== "string") return endpoint;
  if (hasUnsafeRemoteSecret(endpoint)) {
    return failure("GIT_AUTH_REQUIRED", "Credentials embedded in a Git remote URL are not supported");
  }
  if (!isHttpUrl(endpoint)) return runGitSync(cwd, args, sshOptions(cwd, endpoint, options));

  const context = authentication.getStore();
  const hint = context?.username;
  if (hint !== undefined && !validCredentialField(hint)) {
    return failure("GIT_AUTH_REQUIRED", "Git account hint is invalid");
  }

  const lookup = lookupCredential(cwd, endpoint, hint, options);
  if (lookup.kind === "failed") return lookup.result;
  const credential = lookup.kind === "found" ? lookup.credential : null;
  const mismatched = credential !== null && hint !== undefined && credential.username !== hint;
  if (credential && !mismatched) {
    const attempted = runGitSync(cwd, args, operationOptions(options, endpoint, credential.username));
    if (attempted.status === 0) return scrubResult(attempted, [credential.password]);
    return await recoverAfterFailure(cwd, args, options, endpoint, attempted, credential, "rejected");
  }

  if (remote.operation === "read" && !mismatched) {
    const anonymous = anonymousReadProbe(cwd, endpoint, options);
    if (anonymous.status === 0) return runGitSync(cwd, args, anonymousOptions(options));
    const anonymousKind = classifyFailure(anonymous);
    if (anonymousKind === "undetermined") return classifiedFailure("GIT_REMOTE_ACCESS_UNDETERMINED", anonymous);
    if (anonymousKind === "other") return anonymous;
    return await prepareAndRetry(cwd, args, options, endpoint, anonymousKind === "denied" ? "denied" : "missing", hint);
  }

  return await prepareAndRetry(cwd, args, options, endpoint, mismatched ? "rejected" : "missing", hint);
}

export async function inspectRepository(input: {
  cwd: Protocol.AbsolutePath;
}): Protocol.AsyncResult<RepositoryState> {
  const record = dataRecord(input);
  if (record === null || !hasOnlyKeys(record, ["cwd"]) || !Object.hasOwn(record, "cwd")) {
    return protocolFailure("USAGE_ERROR", "Git repository inspection input is invalid");
  }
  if (!validAbsolutePath(record.cwd)) {
    return protocolFailure("INVALID_PATH", "Git repository cwd must be an absolute path");
  }

  const directory = await canonicalDirectory(record.cwd);
  if (!directory.ok) return directory;

  const repository = runGitSync(directory.data, ["rev-parse", "--absolute-git-dir"], REPOSITORY_READ_OPTIONS);
  if (repository.status !== 0) {
    if (isNotRepositoryResult(repository)) {
      const marker = await repositoryMarkerState(directory.data);
      if (marker === "absent") {
        return { ok: true, data: { available: false, directory: directory.data } };
      }
      return protocolFailure(
        "GIT_FAILED",
        marker === "unreadable"
          ? `Git repository metadata is not readable: ${directory.data}`
          : `Git repository metadata is present but invalid: ${directory.data}`,
      );
    }
    return gitProtocolFailure("Git repository could not be inspected", repository);
  }

  const headResult = runGitSync(
    directory.data,
    ["rev-parse", "--verify", "--quiet", "HEAD"],
    REPOSITORY_READ_OPTIONS,
  );
  const head = optionalGitLine(headResult, [1]);
  if (!head.ok) return gitProtocolFailure("Git HEAD could not be read", head.result);

  const branchResult = runGitSync(
    directory.data,
    ["symbolic-ref", "--quiet", "--short", "HEAD"],
    REPOSITORY_READ_OPTIONS,
  );
  const branch = optionalGitLine(branchResult, [1]);
  if (!branch.ok) return gitProtocolFailure("Git branch could not be read", branch.result);

  let upstream: string | null = null;
  if (branch.value !== null) {
    const upstreamResult = runGitSync(directory.data, [
      "for-each-ref",
      "--format=%(upstream:short)",
      "--count=1",
      `refs/heads/${branch.value}`,
    ], REPOSITORY_READ_OPTIONS);
    if (upstreamResult.status !== 0) {
      return gitProtocolFailure("Git upstream could not be read", upstreamResult);
    }
    upstream = singleOutputLine(upstreamResult.stdout);
  }

  const statusResult = runGitSync(
    directory.data,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    REPOSITORY_READ_OPTIONS,
  );
  if (statusResult.status !== 0) return gitProtocolFailure("Git working tree status could not be read", statusResult);
  const paths = parsePorcelainStatus(statusResult.stdout);
  if (paths === null) return protocolFailure("GIT_FAILED", "Git working tree status output was malformed");

  return {
    ok: true,
    data: {
      available: true,
      directory: directory.data,
      head: head.value,
      branch: branch.value,
      upstream,
      staged: paths.staged,
      modified: paths.modified,
      untracked: paths.untracked,
    },
  };
}

export async function resolveRemoteContext(input: {
  cwd: Protocol.AbsolutePath;
  url: string;
  purpose: "read" | "write";
  username?: string;
}): Protocol.AsyncResult<RemoteContext> {
  const record = dataRecord(input);
  if (
    record === null ||
    !hasOnlyKeys(record, ["cwd", "url", "purpose", "username"]) ||
    !Object.hasOwn(record, "cwd") ||
    !Object.hasOwn(record, "url") ||
    !Object.hasOwn(record, "purpose")
  ) {
    return protocolFailure("USAGE_ERROR", "Git remote context input is invalid");
  }
  if (!validAbsolutePath(record.cwd)) {
    return protocolFailure("INVALID_PATH", "Git remote context cwd must be an absolute path");
  }
  if (typeof record.url !== "string" || record.url.trim().length === 0 || /[\r\n\0]/u.test(record.url)) {
    return protocolFailure("USAGE_ERROR", "Git remote URL must be a non-empty string without CR, LF, or NUL characters");
  }
  if (record.purpose !== "read" && record.purpose !== "write") {
    return protocolFailure("USAGE_ERROR", "Git remote purpose must be read or write");
  }
  if (record.username !== undefined && (typeof record.username !== "string" || !validCredentialField(record.username))) {
    return protocolFailure("USAGE_ERROR", "Git username must be non-empty and contain no CR, LF, or NUL characters");
  }

  const rawUrl = record.url;
  const purpose = record.purpose;
  const requestedUsername = typeof record.username === "string" ? record.username : null;
  if (hasUnsafeRemoteSecret(rawUrl)) {
    return protocolFailure("USAGE_ERROR", "Credentials embedded in a Git remote URL are not supported");
  }

  const directory = await canonicalDirectory(record.cwd);
  if (!directory.ok) return directory;

  const effective = resolveRemoteUrl(directory.data, rawUrl, purpose);
  if (!effective.ok) return effective;
  if (hasUnsafeRemoteSecret(effective.data)) {
    return protocolFailure("GIT_FAILED", "Git URL mapping resolved to an address containing embedded credentials");
  }

  const transport = classifyTransport(effective.data);
  if (transport === null) {
    return protocolFailure("USAGE_ERROR", "Git remote transport must be HTTP(S), SSH/SCP, file, or a local path");
  }

  let useHttpPath = false;
  let username = requestedUsername;
  if (transport === "http") {
    const pathSetting = readUseHttpPath(directory.data, effective.data, {});
    if (pathSetting.kind === "failed") {
      return gitProtocolFailure("Git credential path scope could not be read", pathSetting.result);
    }
    useHttpPath = pathSetting.value;
    if (username === null) {
      const configuredUsername = readConfiguredUsername(directory.data, effective.data);
      if (configuredUsername.kind === "failed") {
        return gitProtocolFailure("Git credential username context could not be read", configuredUsername.result);
      }
      username = configuredUsername.value;
    }
  }

  return {
    ok: true,
    data: {
      originalUrl: rawUrl,
      effectiveUrl: effective.data,
      transport,
      purpose,
      username,
      useHttpPath,
    },
  };
}

async function recoverAfterFailure(
  cwd: string,
  args: readonly string[],
  options: GitOptions,
  endpoint: string,
  result: GitResult,
  credential: StoredCredential,
  defaultReason: GitCredentialRequest["reason"],
): Promise<GitResult> {
  const clean = scrubResult(result, [credential.password]);
  const kind = classifyFailure(clean);
  if (kind === "other") return clean;
  if (kind === "undetermined") return classifiedFailure("GIT_REMOTE_ACCESS_UNDETERMINED", clean);
  return await prepareAndRetry(
    cwd,
    args,
    options,
    endpoint,
    kind === "denied" ? "denied" : defaultReason,
    credential.username,
  );
}

async function prepareAndRetry(
  cwd: string,
  args: readonly string[],
  options: GitOptions,
  endpoint: string,
  reason: GitCredentialRequest["reason"],
  username: string | undefined,
): Promise<GitResult> {
  const context = authentication.getStore();
  const handler = context?.onCredential;
  if (!context || !handler) {
    return failure(reason === "rejected" ? "GIT_AUTH_REJECTED" : reason === "denied" ? "GIT_REMOTE_ACCESS_DENIED" : "GIT_AUTH_REQUIRED");
  }

  const helper = inspectCredentialHelper(cwd, endpoint, options);
  if (helper.kind === "failed") {
    return failure("GIT_FAILED", "Git credential helper configuration could not be read safely");
  }

  const response = await invokeCredentialHandler(context, handler, {
    url: safeRemoteUrl(endpoint),
    operation: options.remote?.operation ?? "read",
    reason,
    ...(username === undefined ? {} : { username }),
    attempt: 1,
    canStore: helper.configured,
  });
  if (response.kind === "failure") return response.result;

  if (response.value === null) return failure("GIT_AUTH_CANCELLED");
  if (!validCredentialResponse(response.value)) return failure("GIT_AUTH_REJECTED", "Git credential response is invalid");
  const credentialResponse = response.value;
  if (reason === "denied" && username === credentialResponse.username) {
    return failure("GIT_REMOTE_ACCESS_DENIED", "The selected account lacks permission; its existing credential was preserved");
  }

  const helperPreparation = ensureCredentialHelper(cwd, endpoint, credentialResponse, options);
  if (helperPreparation.kind === "read-failed") {
    return failure("GIT_FAILED", helperPreparation.message);
  }
  if (helperPreparation.kind === "missing") {
    return failure("GIT_CREDENTIAL_HELPER_REQUIRED");
  }
  if (helperPreparation.kind === "store-failed") {
    return failure("GIT_CREDENTIAL_STORE_FAILED", helperPreparation.message);
  }

  const verified = storeAndVerifyCredential(cwd, endpoint, credentialResponse, options);
  if (verified.kind === "failed") {
    return failure("GIT_CREDENTIAL_STORE_FAILED", verified.message);
  }

  const retried = scrubResult(
    runGitSync(cwd, args, operationOptions(options, endpoint, credentialResponse.username)),
    [credentialResponse.password],
  );
  if (retried.status === 0) return retried;
  const kind = classifyFailure(retried);
  if (kind === "denied") return classifiedFailure("GIT_REMOTE_ACCESS_DENIED", retried);
  if (kind === "undetermined") return classifiedFailure("GIT_REMOTE_ACCESS_UNDETERMINED", retried);
  if (kind === "authentication") return classifiedFailure("GIT_AUTH_REJECTED", retried);
  return retried;
}

async function invokeCredentialHandler(
  context: AuthenticationContext,
  handler: NonNullable<GitAuthenticationOptions["onCredential"]>,
  request: GitCredentialRequest,
): Promise<CredentialInvocation> {
  const callbackContext: AuthenticationContext = { ...context, requestingCredential: true };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Git credential callback timed out")), CREDENTIAL_CALLBACK_TIMEOUT_MS);
  });

  try {
    const callback = authentication.run(callbackContext, () => Promise.resolve().then(() => handler(request)));
    const value: unknown = await Promise.race([callback, timeout]);
    return { kind: "response", value };
  } catch (error) {
    return {
      kind: "failure",
      result: failure(
        "GIT_AUTH_REQUIRED",
        error instanceof Error && error.message === "Git credential callback timed out"
          ? "Git credential callback timed out"
          : "Git credential callback failed",
      ),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function resolveEffectiveEndpoint(cwd: string, rawUrl: string, options: GitOptions): string | GitResult {
  const resolved = runGitSync(cwd, ["ls-remote", "--get-url", rawUrl], plumbingOptions(options));
  if (resolved.status !== 0) return resolved;
  const value = singleOutputLine(resolved.stdout);
  return value === null ? failure("GIT_FAILED", "Git remote URL mapping returned no endpoint") : value;
}

function lookupCredential(
  cwd: string,
  endpoint: string,
  username: string | undefined,
  options: GitOptions,
): CredentialLookup {
  const helper = inspectCredentialHelper(cwd, endpoint, options);
  if (helper.kind === "failed") {
    return { kind: "failed", result: failure("GIT_FAILED", "Git credential helper configuration could not be read safely") };
  }

  const result = runGitSync(cwd, ["credential", "fill"], {
    ...plumbingOptions(options),
    input: credentialInput(endpoint, username),
    sensitive: true,
  });
  if (result.status !== 0) {
    if (isCredentialMiss(result)) return { kind: "missing", canStore: helper.configured };
    return { kind: "failed", result: failure("GIT_FAILED", "Configured Git credential helper failed while reading credentials") };
  }

  const values = parseCredentialOutput(result.stdout);
  const foundUsername = values.get("username");
  const password = values.get("password");
  if (foundUsername === undefined && password === undefined) {
    return { kind: "missing", canStore: helper.configured };
  }
  if (
    foundUsername === undefined ||
    password === undefined ||
    !validCredentialField(foundUsername) ||
    !validCredentialField(password)
  ) {
    return { kind: "failed", result: failure("GIT_FAILED", "Configured Git credential helper returned invalid credential data") };
  }

  const expiry = values.get("password_expiry_utc");
  if (expiry !== undefined) {
    if (!/^\d+$/u.test(expiry)) {
      return { kind: "failed", result: failure("GIT_FAILED", "Configured Git credential helper returned an invalid expiry value") };
    }
    if (Number(expiry) <= Math.floor(Date.now() / 1000)) {
      return { kind: "missing", canStore: helper.configured };
    }
  }
  return { kind: "found", credential: { username: foundUsername, password }, canStore: helper.configured };
}

function inspectCredentialHelper(cwd: string, endpoint: string, options: GitOptions): HelperInspection {
  const result = runGitSync(
    cwd,
    ["config", "--get-urlmatch", "credential.helper", safeRemoteUrl(endpoint)],
    plumbingOptions(options),
  );
  if (result.status === 1 && result.stdout.length === 0 && result.stderr.length === 0) {
    return { kind: "ready", configured: false };
  }
  if (result.status !== 0) return { kind: "failed", result };

  let configured = false;
  const output = result.stdout.replace(/\r\n/gu, "\n").replace(/\n$/u, "");
  for (const line of output.split("\n")) configured = line.trim().length > 0;
  return { kind: "ready", configured };
}

function ensureCredentialHelper(
  cwd: string,
  endpoint: string,
  response: GitCredentialResponse,
  options: GitOptions,
): HelperPreparation {
  const existing = inspectCredentialHelper(cwd, endpoint, options);
  if (existing.kind === "failed") {
    return { kind: "read-failed", message: "Git credential helper configuration could not be read safely" };
  }
  if (existing.configured) return { kind: "ready" };
  if (credentialStorage(response) !== "store") return { kind: "missing" };

  const scope = safeRemoteUrl(endpoint);
  const useHttpPathKey = `credential.${scope}.useHttpPath`;
  const helperKey = `credential.${scope}.helper`;
  const plumbing = plumbingOptions(options);

  const useHttpPath = runGitSync(cwd, ["config", "--global", useHttpPathKey, "true"], plumbing);
  if (useHttpPath.status !== 0) {
    return {
      kind: "store-failed",
      message: "Git credential storage setup failed while configuring repository path scope; configuration may be partially applied",
    };
  }

  const scoped = readUseHttpPath(cwd, endpoint, options);
  if (scoped.kind === "failed" || !scoped.value) {
    return {
      kind: "store-failed",
      message: "Git credential repository path scope was written but could not be verified; configuration may be partially applied",
    };
  }

  const helper = runGitSync(cwd, ["config", "--global", "--add", helperKey, "store"], {
    ...plumbing,
    config: [...(plumbing.config ?? []), "credential.helper="],
  });
  if (helper.status !== 0) {
    return {
      kind: "store-failed",
      message: "Git credential repository path scope was configured, but the scoped credential helper was not configured",
    };
  }

  const configured = inspectCredentialHelper(cwd, endpoint, options);
  const verifiedScope = readUseHttpPath(cwd, endpoint, options);
  if (
    configured.kind === "failed" ||
    !configured.configured ||
    verifiedScope.kind === "failed" ||
    !verifiedScope.value
  ) {
    return {
      kind: "store-failed",
      message: "Git credential storage configuration could not be verified and may be partially applied",
    };
  }
  return { kind: "ready" };
}

function readUseHttpPath(
  cwd: string,
  endpoint: string,
  options: GitOptions,
): { kind: "ready"; value: boolean } | { kind: "failed"; result: GitResult } {
  const result = runGitSync(
    cwd,
    ["config", "--type=bool", "--get-urlmatch", "credential.useHttpPath", safeRemoteUrl(endpoint)],
    plumbingOptions(options),
  );
  if (result.status === 1 && result.stdout.length === 0 && result.stderr.length === 0) {
    return { kind: "ready", value: false };
  }
  if (result.status !== 0) return { kind: "failed", result };
  const value = singleOutputLine(result.stdout)?.toLowerCase();
  if (value !== "true" && value !== "false") return { kind: "failed", result };
  return { kind: "ready", value: value === "true" };
}

function readConfiguredUsername(
  cwd: string,
  endpoint: string,
): { kind: "ready"; value: string | null } | { kind: "failed"; result: GitResult } {
  const result = runGitSync(
    cwd,
    ["config", "--get-urlmatch", "credential.username", safeRemoteUrl(endpoint)],
    { sensitive: true },
  );
  if (result.status === 1 && result.stdout.length === 0 && result.stderr.length === 0) {
    return { kind: "ready", value: null };
  }
  if (result.status !== 0) return { kind: "failed", result };
  const value = singleOutputLine(result.stdout);
  if (value === null || value.length === 0) return { kind: "ready", value: null };
  if (!validCredentialField(value)) return { kind: "failed", result };
  return { kind: "ready", value };
}

function storeAndVerifyCredential(
  cwd: string,
  endpoint: string,
  response: GitCredentialResponse,
  options: GitOptions,
): CredentialVerification {
  const input = credentialInput(endpoint, response.username, response.password);
  const approved = runGitSync(cwd, ["credential", "approve"], {
    ...plumbingOptions(options),
    input,
    sensitive: true,
  });
  if (approved.status !== 0) {
    return { kind: "failed", message: "Configured Git credential helper failed while saving the selected credential" };
  }

  const stored = lookupCredential(cwd, endpoint, response.username, options);
  if (
    stored.kind !== "found" ||
    stored.credential.username !== response.username ||
    stored.credential.password !== response.password
  ) {
    return { kind: "failed", message: "Configured Git credential helper did not return the saved credential for verification" };
  }
  return { kind: "verified" };
}

function anonymousReadProbe(cwd: string, endpoint: string, options: GitOptions): GitResult {
  return runGitSync(cwd, ["ls-remote", endpoint, "HEAD"], {
    ...anonymousOptions(options),
    sensitive: true,
  });
}

function credentialInput(endpoint: string, username?: string, password?: string): string {
  const lines = [`url=${endpoint}`];
  if (username !== undefined) lines.push(`username=${username}`);
  if (password !== undefined) lines.push(`password=${password}`);
  return `${lines.join("\n")}\n\n`;
}

function parseCredentialOutput(output: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of output.replace(/\r\n/gu, "\n").split("\n")) {
    const separator = line.indexOf("=");
    if (separator > 0) values.set(line.slice(0, separator), line.slice(separator + 1));
  }
  return values;
}

function isCredentialMiss(result: GitResult): boolean {
  if (result.status === null) return false;
  const lines = result.stderr
    .replace(/\r\n/gu, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return true;
  return lines.every((line) =>
    /^(?:fatal:\s*)?(?:unable to get (?:username|password) from user|could not read (?:username|password).*(?:terminal prompts disabled|no such device or address|input\/output error))$/iu.test(line)
  );
}

function classifyFailure(result: GitResult): FailureKind {
  const text = `${result.stderr}\n${result.error?.message ?? ""}`.toLowerCase();
  if (/\b403\b|forbidden|permission denied|access denied|write access (?:to repository )?not granted|not permitted/u.test(text)) return "denied";
  if (/\b404\b|repository not found|remote[^\n]*not found|project not found/u.test(text)) return "undetermined";
  if (/\b401\b|unauthorized|authentication failed|invalid (?:username|password|credentials?)|could not read (?:username|password)|unable to get (?:username|password) from user|terminal prompts disabled|authentication required/u.test(text)) return "authentication";
  return "other";
}

function classifiedFailure(code: string, underlying: GitResult): GitResult {
  return failure(code, undefined, underlying.status, underlying.signal);
}

function failure(code: string, message?: string, status: number | null = 1, signal: string | null = null): GitResult {
  return {
    status,
    signal,
    stdout: "",
    stderr: "",
    error: { message: message ?? FAILURE_MESSAGES[code] ?? "Git authentication failed", code },
  };
}

function authError(code: string, message?: string): Error & { code: string } {
  return Object.assign(new Error(message ?? FAILURE_MESSAGES[code] ?? "Git authentication failed"), { code });
}

function scrubResult(result: GitResult, secrets: readonly string[]): GitResult {
  const usable = secrets.filter((secret) => secret.length > 0);
  if (usable.length === 0) return result;
  const scrub = (value: string): string => usable.reduce((text, secret) => text.split(secret).join("[REDACTED]"), value);
  return {
    ...result,
    stdout: scrub(result.stdout),
    stderr: scrub(result.stderr),
    ...(result.error ? { error: { ...result.error, message: scrub(result.error.message) } } : {}),
  };
}

function safeRemoteUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return value;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return value.replace(/\/\/[^/@\s]+@/u, "//");
  }
}

function hasEmbeddedHttpSecret(value: string): boolean {
  if (/[\r\n\0]/u.test(value)) return true;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (url.username.length > 0 || url.password.length > 0 || url.search.length > 0 || url.hash.length > 0)
    );
  } catch {
    return false;
  }
}

function hasUnsafeRemoteSecret(value: string): boolean {
  if (hasEmbeddedHttpSecret(value)) return true;
  if (/^[^/@:\s]+:[^/@\s]+@[^/\s]+:.+/u.test(value)) return true;
  if (!/^ssh:\/\//iu.test(value)) return false;
  try {
    const url = new URL(value);
    return url.password.length > 0 || url.search.length > 0 || url.hash.length > 0;
  } catch {
    return true;
  }
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//iu.test(value);
}

function validCredentialField(value: string): boolean {
  return value.trim().length > 0 && !/[\r\n\0]/u.test(value);
}

function validCredentialResponse(value: unknown): value is GitCredentialResponse {
  const candidate = dataRecord(value);
  if (candidate === null) return false;
  if (!Object.keys(candidate).every((key) => key === "username" || key === "password" || key === "storage")) return false;
  return Object.hasOwn(candidate, "username") && Object.hasOwn(candidate, "password")
    && typeof candidate.username === "string" && typeof candidate.password === "string"
    && validCredentialField(candidate.username) && validCredentialField(candidate.password)
    && (candidate.storage === undefined || candidate.storage === "store");
}

function credentialStorage(value: GitCredentialResponse): "store" | undefined {
  const storage = (value as GitCredentialResponse & { storage?: unknown }).storage;
  return storage === "store" ? storage : undefined;
}

function withoutRemote(options: GitOptions): GitOptions {
  const { remote: _remote, ...local } = options;
  return local;
}

function sshOptions(cwd: string, endpoint: string, options: GitOptions): GitOptions {
  const local = withoutRemote(options);
  if (!/^ssh:\/\//iu.test(endpoint) && !/^(?:[^/@:\s]+@)?[^/:\s]+:.+/u.test(endpoint)) return local;
  if (/^[a-z]:[\\/]/iu.test(endpoint)) return local;
  const environment = { ...process.env, ...options.env };
  const configured = runGitSync(cwd, ["config", "--get", "core.sshCommand"], plumbingOptions(options));
  const executable = environment.GIT_SSH_COMMAND || configured.stdout.trim() || environment.GIT_SSH || "ssh";
  const variant = environment.GIT_SSH_VARIANT || runGitSync(cwd, ["config", "--get", "ssh.variant"], plumbingOptions(options)).stdout.trim();
  const putty = /^(?:plink|putty|tortoiseplink)$/iu.test(variant) || /(?:^|[\\/\s"])\w*plink(?:\.exe)?(?:\s|"|$)/iu.test(executable);
  const command = putty ? `${executable} -batch` : `${executable} -oBatchMode=yes -oStrictHostKeyChecking=yes`;
  return { ...local, config: [...(local.config ?? []), `core.sshCommand=${command}`] };
}

function operationOptions(options: GitOptions, endpoint: string, username: string): GitOptions {
  const local = withoutRemote(options);
  return {
    ...local,
    sensitive: true,
    config: [...(local.config ?? []), `credential.${safeRemoteUrl(endpoint)}.username=${username}`],
  };
}

function anonymousOptions(options: GitOptions): GitOptions {
  const local = withoutRemote(options);
  return { ...local, config: [...(local.config ?? []), "credential.helper="] };
}

function plumbingOptions(options: GitOptions): GitOptions {
  const { remote: _remote, input: _input, ...plumbing } = options;
  return { ...plumbing, sensitive: true };
}

async function canonicalDirectory(cwd: string): Protocol.AsyncResult<Protocol.AbsolutePath> {
  const normalized = resolve(cwd);
  try {
    const actual = await realpath(normalized);
    const facts = await stat(actual);
    if (!facts.isDirectory()) return protocolFailure("GIT_FAILED", `Git directory path is not a directory: ${normalized}`);
    return { ok: true, data: actual };
  } catch (error) {
    const code = nodeErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return protocolFailure("GIT_FAILED", `Git directory does not exist: ${normalized}`);
    }
    if (code === "EACCES" || code === "EPERM") {
      return protocolFailure("GIT_FAILED", `Git directory is not readable: ${normalized}`);
    }
    return protocolFailure("GIT_FAILED", `Git directory could not be inspected: ${normalized}`);
  }
}

async function repositoryMarkerState(directory: string): Promise<MarkerState> {
  let current = directory;
  while (true) {
    const marker = await pathMarkerState(join(current, ".git"));
    if (marker !== "absent") return marker;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const head = await pathMarkerState(join(directory, "HEAD"));
  const objects = await pathMarkerState(join(directory, "objects"));
  const refs = await pathMarkerState(join(directory, "refs"));
  if (head === "unreadable" || objects === "unreadable" || refs === "unreadable") return "unreadable";
  return head === "present" && (objects === "present" || refs === "present") ? "present" : "absent";
}

async function pathMarkerState(path: string): Promise<MarkerState> {
  try {
    await lstat(path);
    return "present";
  } catch (error) {
    const code = nodeErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return "absent";
    return "unreadable";
  }
}

function nodeErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isNotRepositoryResult(result: GitResult): boolean {
  const text = `${result.stderr}\n${result.error?.message ?? ""}`.toLowerCase();
  return /not a git repository|outside repository/u.test(text);
}

function optionalGitLine(
  result: GitResult,
  absentStatuses: readonly number[],
): { ok: true; value: string | null } | { ok: false; result: GitResult } {
  if (result.status === 0) return { ok: true, value: singleOutputLine(result.stdout) };
  if (result.status !== null && absentStatuses.includes(result.status) && result.stderr.length === 0) {
    return { ok: true, value: null };
  }
  return { ok: false, result };
}

function singleOutputLine(output: string): string | null {
  const normalized = output.replace(/\r\n/gu, "\n").replace(/[\r\n]+$/u, "");
  if (normalized.length === 0) return null;
  return /[\r\n]/u.test(normalized) ? null : normalized;
}

function parsePorcelainStatus(output: string): {
  staged: Protocol.ProjectPath[];
  modified: Protocol.ProjectPath[];
  untracked: Protocol.ProjectPath[];
} | null {
  const staged = new Set<Protocol.ProjectPath>();
  const modified = new Set<Protocol.ProjectPath>();
  const untracked = new Set<Protocol.ProjectPath>();
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();

  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index];
    if (entry === undefined || entry.length < 4 || entry[2] !== " ") return null;
    const x = entry[0];
    const y = entry[1];
    const path = entry.slice(3);
    if (x === undefined || y === undefined || path.length === 0) return null;

    if (x === "?" && y === "?") {
      untracked.add(path);
    } else if (!(x === "!" && y === "!")) {
      if (x !== " " && x !== "?" && x !== "!") staged.add(path);
      if (y !== " " && y !== "?" && y !== "!") modified.add(path);
    }

    if (x === "R" || x === "C" || y === "R" || y === "C") {
      index += 1;
      if (fields[index] === undefined || fields[index]?.length === 0) return null;
    }
  }

  return { staged: [...staged], modified: [...modified], untracked: [...untracked] };
}

function resolveRemoteUrl(
  cwd: string,
  rawUrl: string,
  purpose: "read" | "write",
): Protocol.Result<string> {
  if (purpose === "read") {
    const result = runGitSync(cwd, ["ls-remote", "--get-url", rawUrl], { sensitive: true });
    if (result.status !== 0) return gitProtocolFailure("Git read remote URL could not be resolved", result);
    const value = singleOutputLine(result.stdout);
    return value === null
      ? protocolFailure("GIT_FAILED", "Git read remote URL resolution returned no endpoint")
      : { ok: true, data: value };
  }

  const name = `__ait_context_${randomUUID().replace(/-/gu, "")}`;
  const result = runGitSync(cwd, ["remote", "-v"], {
    sensitive: true,
    config: [`remote.${name}.url=${rawUrl}`],
  });
  if (result.status !== 0) return gitProtocolFailure("Git write remote URL could not be resolved", result);
  const prefix = `${name}\t`;
  const suffix = " (push)";
  const values = result.stdout
    .replace(/\r\n/gu, "\n")
    .split("\n")
    .filter((line) => line.startsWith(prefix) && line.endsWith(suffix))
    .map((line) => line.slice(prefix.length, -suffix.length));
  return values.length !== 1 || values[0] === undefined || values[0].length === 0
    ? protocolFailure("GIT_FAILED", "Git write remote URL resolution returned no unique endpoint")
    : { ok: true, data: values[0] };
}

function classifyTransport(value: string): RemoteContext["transport"] | null {
  if (/^https?:\/\//iu.test(value)) {
    try {
      const url = new URL(value);
      return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0 ? "http" : null;
    } catch {
      return null;
    }
  }
  if (/^ssh:\/\//iu.test(value)) {
    try {
      const url = new URL(value);
      return url.protocol === "ssh:" && url.hostname.length > 0 ? "ssh" : null;
    } catch {
      return null;
    }
  }
  if (/^file:\/\//iu.test(value)) {
    try {
      return new URL(value).protocol === "file:" ? "local" : null;
    } catch {
      return null;
    }
  }
  if (/^[a-z][a-z\d+.-]*:\/\//iu.test(value)) return null;
  if (/^[a-z]:[\\/]/iu.test(value) || /^\\\\/u.test(value) || isAbsolute(value)) return "local";
  if (/^[a-z]:/iu.test(value)) return null;
  if (/^(?:[^/@:\s]+@)?[^/:\s]+:.+/u.test(value)) return "ssh";
  return null;
}

function protocolFailure<T>(code: Protocol.ErrorCode, error: string): Protocol.Result<T> {
  return { ok: false, code, error };
}

function gitProtocolFailure<T>(context: string, result: GitResult): Protocol.Result<T> {
  const code = safeGitErrorCode(result);
  return protocolFailure("GIT_FAILED", code === null ? context : `${context} (${code})`);
}

function safeGitErrorCode(result: GitResult): string | null {
  const code = result.error?.code;
  return typeof code === "string" && /^[A-Z\d_-]+$/iu.test(code) ? code : null;
}

function validAbsolutePath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0") && isAbsolute(value);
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
