import { AsyncLocalStorage } from "node:async_hooks";

import { runGitSync } from "./runner.js";
import type {
  GitAuthenticationOptions,
  GitCredentialRequest,
  GitCredentialResponse,
  GitOptions,
  GitResult,
} from "./types.js";

interface AuthenticationContext extends GitAuthenticationOptions {
  requestingCredential: boolean;
}

interface StoredCredential {
  username: string;
  password: string;
}

type FailureKind = "authentication" | "denied" | "undetermined" | "other";

const authentication = new AsyncLocalStorage<AuthenticationContext>();

const FAILURE_MESSAGES: Record<string, string> = {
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

  const endpoint = remote.operation === "write" ? remote.url : resolveEffectiveEndpoint(cwd, remote.url, options);
  if (typeof endpoint !== "string") return endpoint;
  if (!isHttpUrl(endpoint)) return runGitSync(cwd, args, sshOptions(cwd, endpoint, options));
  if (hasEmbeddedSecret(endpoint)) {
    return failure("GIT_AUTH_REQUIRED", "Credentials embedded in a Git remote URL are not supported");
  }

  const context = authentication.getStore();
  const hint = context?.username;
  if (hint !== undefined && !validCredentialField(hint)) {
    return failure("GIT_AUTH_REQUIRED", "Git account hint is invalid");
  }

  const credential = fillCredential(cwd, endpoint, hint, options);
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
  if (!context?.onCredential) return failure(reason === "rejected" ? "GIT_AUTH_REJECTED" : reason === "denied" ? "GIT_REMOTE_ACCESS_DENIED" : "GIT_AUTH_REQUIRED");

  const canStore = hasCredentialHelper(cwd, endpoint, options);

  let response: GitCredentialResponse | null;
  context.requestingCredential = true;
  try {
    response = await context.onCredential({
      url: safeRemoteUrl(endpoint),
      operation: options.remote?.operation ?? "read",
      reason,
      ...(username === undefined ? {} : { username }),
      attempt: 1,
      canStore,
    });
  } catch {
    return failure("GIT_AUTH_REQUIRED", "Git credential callback failed");
  } finally {
    context.requestingCredential = false;
  }

  if (response === null) return failure("GIT_AUTH_CANCELLED");
  if (!validCredentialResponse(response)) return failure("GIT_AUTH_REJECTED", "Git credential response is invalid");
  if (reason === "denied" && username === response.username) {
    return failure("GIT_REMOTE_ACCESS_DENIED", "The selected account lacks permission; its existing credential was preserved");
  }
  const helperPreparation = ensureCredentialHelper(cwd, endpoint, response, options);
  if (helperPreparation !== "ready") {
    return failure(helperPreparation === "missing" ? "GIT_CREDENTIAL_HELPER_REQUIRED" : "GIT_CREDENTIAL_STORE_FAILED");
  }
  if (!storeAndVerifyCredential(cwd, endpoint, response, options)) {
    return failure("GIT_CREDENTIAL_STORE_FAILED");
  }

  const retried = scrubResult(runGitSync(cwd, args, operationOptions(options, endpoint, response.username)), [response.password]);
  if (retried.status === 0) return retried;
  const kind = classifyFailure(retried);
  if (kind === "denied") return classifiedFailure("GIT_REMOTE_ACCESS_DENIED", retried);
  if (kind === "undetermined") return classifiedFailure("GIT_REMOTE_ACCESS_UNDETERMINED", retried);
  if (kind === "authentication") return classifiedFailure("GIT_AUTH_REJECTED", retried);
  return retried;
}

function resolveEffectiveEndpoint(cwd: string, rawUrl: string, options: GitOptions): string | GitResult {
  const resolved = runGitSync(cwd, ["ls-remote", "--get-url", rawUrl], plumbingOptions(options));
  if (resolved.status !== 0) return resolved;
  const value = resolved.stdout.replace(/[\r\n]+$/u, "");
  return value.length > 0 ? value : rawUrl;
}

function fillCredential(
  cwd: string,
  endpoint: string,
  username: string | undefined,
  options: GitOptions,
): StoredCredential | null {
  const result = runGitSync(cwd, ["credential", "fill"], {
    ...plumbingOptions(options),
    input: credentialInput(endpoint, username),
    sensitive: true,
  });
  if (result.status !== 0) return null;
  const values = parseCredentialOutput(result.stdout);
  const foundUsername = values.get("username");
  const password = values.get("password");
  if (!foundUsername || !password || !validCredentialField(foundUsername) || !validCredentialField(password)) return null;
  const expiry = values.get("password_expiry_utc");
  if (expiry !== undefined && /^\d+$/u.test(expiry) && Number(expiry) <= Math.floor(Date.now() / 1000)) return null;
  return { username: foundUsername, password };
}

function hasCredentialHelper(cwd: string, endpoint: string, options: GitOptions): boolean {
  const result = runGitSync(cwd, ["config", "--get-urlmatch", "credential.helper", safeRemoteUrl(endpoint)], plumbingOptions(options));
  if (result.status !== 0 && result.stdout.length === 0) return false;
  let configured = false;
  const output = result.stdout.replace(/\r\n/gu, "\n").replace(/\n$/u, "");
  for (const line of output.split("\n")) {
    if (line.trim().length === 0) configured = false;
    else configured = true;
  }
  return configured;
}

function ensureCredentialHelper(
  cwd: string,
  endpoint: string,
  response: GitCredentialResponse,
  options: GitOptions,
): "ready" | "missing" | "failed" {
  if (hasCredentialHelper(cwd, endpoint, options)) return "ready";
  if (credentialStorage(response) !== "store") return "missing";

  const scope = safeRemoteUrl(endpoint);
  const useHttpPathKey = `credential.${scope}.useHttpPath`;
  const helperKey = `credential.${scope}.helper`;
  const plumbing = plumbingOptions(options);
  const useHttpPath = runGitSync(cwd, ["config", "--global", useHttpPathKey, "true"], plumbing);
  if (useHttpPath.status !== 0) return "failed";
  const helper = runGitSync(cwd, ["config", "--global", "--add", helperKey, "store"], {
    ...plumbing,
    config: [...(plumbing.config ?? []), "credential.helper="],
  });
  if (helper.status !== 0) return "failed";
  return hasCredentialHelper(cwd, endpoint, options) && hasUseHttpPath(cwd, endpoint, options) ? "ready" : "failed";
}

function hasUseHttpPath(cwd: string, endpoint: string, options: GitOptions): boolean {
  const result = runGitSync(
    cwd,
    ["config", "--get-urlmatch", "credential.useHttpPath", safeRemoteUrl(endpoint)],
    plumbingOptions(options),
  );
  if (result.status !== 0) return false;
  const values = result.stdout.replace(/\r\n/gu, "\n").trimEnd().split("\n");
  return values.length > 0 && values.at(-1)?.trim().toLowerCase() === "true";
}

function storeAndVerifyCredential(
  cwd: string,
  endpoint: string,
  response: GitCredentialResponse,
  options: GitOptions,
): boolean {
  const input = credentialInput(endpoint, response.username, response.password);
  const approved = runGitSync(cwd, ["credential", "approve"], {
    ...plumbingOptions(options), input, sensitive: true,
  });
  if (approved.status !== 0) return false;
  const stored = fillCredential(cwd, endpoint, response.username, options);
  return stored?.username === response.username && stored.password === response.password;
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
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return value.replace(/\/\/[^/@\s]+@/u, "//");
  }
}

function hasEmbeddedSecret(value: string): boolean {
  if (/[\r\n\0]/u.test(value)) return true;
  try {
    const url = new URL(value);
    return url.username.length > 0 || url.password.length > 0 || url.search.length > 0 || url.hash.length > 0;
  } catch {
    return false;
  }
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//iu.test(value);
}

function validCredentialField(value: string): boolean {
  return value.trim().length > 0 && !/[\r\n\0]/u.test(value);
}

function validCredentialResponse(value: unknown): value is GitCredentialResponse {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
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
