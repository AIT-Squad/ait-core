/**
 * [TDD]-atomic_io — bounded byte IO, path identity, and scoped operation use.
 *
 * This module has no import-time IO. Existing writers still use the legacy
 * atomic helpers. Independent scoped path/read/operation mechanisms are
 * implemented here. Governed finite writes consume transaction-owned,
 * persisted recovery records; this module never invents a private store.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { operationBrand } from "../protocol/types.js";
import type * as Protocol from "../protocol/types.js";
import type {
  Before,
  CommitResult,
  FileState,
  JsonValue,
  NormalizedPath,
  OperationApproval,
  OperationEffect,
  OperationGrant,
  OperationUse,
  PathScope,
  WriteRecovery,
  WriteRecoveryFile,
  WriteSet,
} from "./types.js";

type PathPlatform = "win32" | "posix";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const OPERATION_EFFECTS = new Set<OperationEffect>([
  "file.write",
  "file.delete",
  "repository.commit",
  "repository.restore",
  "repository.refs",
  "process.acceptance",
  "transaction.execute",
  "restore.plan",
]);

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure(
  code: Protocol.ErrorCode,
  error: string,
  options: {
    issueCode?: string;
    field?: string;
    retryable?: boolean;
    effect?: "none" | "rolled-back" | "partial";
    recoveryId?: string | null;
  } = {},
): Protocol.Failure {
  const issue: Protocol.Issue = {
    code: options.issueCode ?? code,
    message: error,
    severity: "block",
    ...(options.field === undefined ? {} : { field: options.field }),
  };
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [issue],
      retryable: options.retryable ?? false,
      effect: options.effect ?? "none",
      recoveryId: options.recoveryId ?? null,
    },
  };
}

function asErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const expected = new Set(keys);
  return Object.keys(value).every((key) => expected.has(key));
}

function isPermissionMode(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0o777;
}

function modeMatchesSupportedSemantics(actual: number, expected: number): boolean {
  if (process.platform === "win32") {
    return (actual & fs.constants.S_IWUSR) === (expected & fs.constants.S_IWUSR);
  }
  return (actual & 0o7777) === expected;
}

function currentPlatform(): PathPlatform {
  return process.platform === "win32" ? "win32" : "posix";
}

function pathApi(platform: PathPlatform): typeof path.win32 | typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function pathIdentity(absolute: string, platform: PathPlatform): string {
  return platform === "win32" ? absolute.toLowerCase() : absolute;
}

function normalizeAbsolute(
  value: unknown,
  field: string,
  platform: PathPlatform = currentPlatform(),
): Protocol.Result<{ absolute: Protocol.AbsolutePath; identity: string }> {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    return failure("INVALID_PATH", `${field} must be a non-empty absolute path`, {
      field,
    });
  }
  const api = pathApi(platform);
  if (!api.isAbsolute(value)) {
    return failure("INVALID_PATH", `${field} must be absolute: ${value}`, { field });
  }
  if (platform === "win32") {
    const driveAbsolute = /^[A-Za-z]:[\\/]/.test(value);
    const uncAbsolute = /^[\\/]{2}[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/.test(value);
    const devicePath = /^[\\/]{2}\.([\\/]|$)/.test(value);
    if ((!driveAbsolute && !uncAbsolute) || devicePath) {
      return failure("INVALID_PATH", `${field} must include a drive or UNC share`, {
        field,
      });
    }
  }
  const absolute = api.normalize(value);
  return success({ absolute, identity: pathIdentity(absolute, platform) });
}

function relativeEscapes(relative: string, platform: PathPlatform): boolean {
  const api = pathApi(platform);
  return (
    api.isAbsolute(relative) ||
    relative === ".." ||
    relative.startsWith(`..${api.sep}`)
  );
}

function isContainedAbsolute(
  root: string,
  target: string,
  allowRoot: boolean,
  platform: PathPlatform = currentPlatform(),
): boolean {
  const api = pathApi(platform);
  const relative = api.relative(root, target);
  if (relative === "") return allowRoot;
  return !relativeEscapes(relative, platform);
}

/**
 * Pure lexical normalization for a path relative to an explicit root.
 * Filesystem traversal must still revalidate real ancestors immediately before
 * use.
 */
export function normalizePath(input: {
  scope: PathScope;
  path: string;
  platform?: PathPlatform;
}): Protocol.Result<NormalizedPath> {
  if (!isRecord(input) || !hasOnlyKeys(input, ["scope", "path", "platform"])) {
    return failure("INVALID_PATH", "normalizePath requires scope and path", {
      field: "input",
    });
  }

  const platform = input.platform ?? currentPlatform();
  if (platform !== "win32" && platform !== "posix") {
    return failure("INVALID_PATH", `Unsupported path platform: ${String(platform)}`, {
      field: "platform",
    });
  }
  if (
    !isRecord(input.scope) ||
    !hasOnlyKeys(input.scope, ["root", "allowRoot", "directoryMode"])
  ) {
    return failure("INVALID_PATH", "scope must contain an absolute root", {
      field: "scope",
    });
  }
  if (
    input.scope.allowRoot !== undefined &&
    typeof input.scope.allowRoot !== "boolean"
  ) {
    return failure("INVALID_PATH", "scope.allowRoot must be boolean", {
      field: "scope.allowRoot",
    });
  }
  if (
    input.scope.directoryMode !== undefined &&
    !isPermissionMode(input.scope.directoryMode)
  ) {
    return failure("INVALID_PATH", "scope.directoryMode must be an integer from 0 to 0o777", {
      field: "scope.directoryMode",
    });
  }
  const rootResult = normalizeAbsolute(input.scope.root, "scope.root", platform);
  if (!rootResult.ok) return rootResult;
  if (typeof input.path !== "string" || input.path.includes("\0")) {
    return failure("INVALID_PATH", "path must be a relative path without NUL", {
      field: "path",
    });
  }

  const api = pathApi(platform);
  if (
    api.isAbsolute(input.path) ||
    (platform === "win32" && /^[A-Za-z]:/.test(input.path))
  ) {
    return failure("INVALID_PATH", `path must be relative to scope.root: ${input.path}`, {
      field: "path",
    });
  }

  const absolute = api.resolve(rootResult.data.absolute, input.path);
  const relative = api.relative(rootResult.data.absolute, absolute);
  if (relativeEscapes(relative, platform)) {
    return failure("INVALID_PATH", `path escapes scope.root: ${input.path}`, {
      field: "path",
    });
  }
  if (relative === "" && input.scope.allowRoot !== true) {
    return failure("INVALID_PATH", "path may not identify scope.root", {
      field: "path",
    });
  }

  return success({
    absolute,
    relative: platform === "win32" ? relative.replace(/\\/g, "/") : relative,
    identity: pathIdentity(absolute, platform),
  });
}

/** Target paths outside the requested project root are rejected. */
export class PathOutsideProjectError extends Error {
  readonly code = "PATH_OUTSIDE_PROJECT";

  constructor(projectRoot: string, target: string) {
    super(
      `Path outside project: root=${projectRoot} target=${target} resolves outside the project root`,
    );
    this.name = "PathOutsideProjectError";
  }
}

function tmpPathFor(target: string): string {
  const dir = path.dirname(target);
  const rand = crypto.randomBytes(8).toString("hex");
  return path.join(dir, `.tmp-${process.pid}-${rand}`);
}

/** Legacy single-file atomic replacement. It deliberately does not create parents. */
function writeAtomic(target: string, data: Buffer | Uint8Array): void {
  const tmp = tmpPathFor(target);
  const bytes = Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  try {
    const fd = fs.openSync(tmp, "w");
    let primaryError: unknown;
    try {
      let offset = 0;
      while (offset < bytes.byteLength) {
        const written = fs.writeSync(
          fd,
          bytes,
          offset,
          bytes.byteLength - offset,
          null,
        );
        if (written <= 0) {
          const shortWrite = new Error(`Short write while persisting ${target}`);
          Object.assign(shortWrite, { code: "EIO" });
          throw shortWrite;
        }
        offset += written;
      }
      fs.fsyncSync(fd);
    } catch (error) {
      primaryError = error;
    }
    try {
      fs.closeSync(fd);
    } catch (error) {
      primaryError ??= error;
    }
    if (primaryError !== undefined) throw primaryError;
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Cleanup is best effort and never replaces the original failure.
    }
    throw error;
  }
}

/** Legacy text write: normalize CRLF only, then persist UTF-8 bytes. */
export function atomicWriteText(target: string, content: string): void {
  const normalized = content.replace(/\r\n/g, "\n");
  writeAtomic(target, Buffer.from(normalized, "utf-8"));
}

/** Legacy byte-preserving single-file write. */
export function atomicWriteBytes(target: string, data: Buffer | Uint8Array): void {
  writeAtomic(target, data);
}

function realContainmentSync(root: string, target: string): void {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync.native(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }

  let candidate = target;
  while (true) {
    try {
      const realCandidate = fs.realpathSync.native(candidate);
      if (!isContainedAbsolute(realRoot, realCandidate, true)) {
        throw new PathOutsideProjectError(root, target);
      }
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (error instanceof PathOutsideProjectError) throw error;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      if (pathIdentity(candidate, currentPlatform()) === pathIdentity(root, currentPlatform())) {
        return;
      }
      const parent = path.dirname(candidate);
      if (parent === candidate) return;
      candidate = parent;
    }
  }
}

/**
 * Legacy path guard. Absolute in-root targets remain accepted, but containment
 * now uses path segments and verifies the nearest existing real ancestor.
 */
export function ensureWithin(projectRoot: string, target: string): string {
  if (
    typeof projectRoot !== "string" ||
    typeof target !== "string" ||
    projectRoot.includes("\0") ||
    target.includes("\0")
  ) {
    throw new PathOutsideProjectError(projectRoot, target);
  }
  const root = path.resolve(projectRoot);
  const absolute = path.resolve(root, target);
  if (!isContainedAbsolute(root, absolute, false)) {
    throw new PathOutsideProjectError(projectRoot, target);
  }
  realContainmentSync(root, absolute);
  return absolute;
}

/** Relative path using POSIX separators. */
export function toPosixRel(root: string, target: string): string {
  return path.relative(root, target).replace(/\\/g, "/");
}

/** Remove a final `.md` suffix only. */
export function stripMdExt(relativePath: string): string {
  return relativePath.endsWith(".md")
    ? relativePath.slice(0, -".md".length)
    : relativePath;
}

async function realRootForRead(root: string): Promise<string | null> {
  try {
    return await fs.promises.realpath(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

async function verifyAbsentAncestor(
  root: string,
  absolute: string,
): Promise<"absent" | Protocol.Failure> {
  const realRoot = await realRootForRead(root);
  if (realRoot === null) return "absent";

  let candidate = path.dirname(absolute);
  while (true) {
    try {
      const realCandidate = await fs.promises.realpath(candidate);
      if (!isContainedAbsolute(realRoot, realCandidate, true)) {
        return failure("INVALID_PATH", `real path escapes scope.root: ${absolute}`, {
          field: "path",
        });
      }
      return "absent";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      if (pathIdentity(candidate, currentPlatform()) === pathIdentity(root, currentPlatform())) {
        return "absent";
      }
      const parent = path.dirname(candidate);
      if (parent === candidate) return "absent";
      candidate = parent;
    }
  }
}

function unreadable(relative: string, error: unknown): Protocol.Result<FileState> {
  const message = `Unable to read ${relative}: ${asErrorMessage(error)}`;
  return success({
    state: "unreadable",
    issue: {
      code: "READ_FAILED",
      message,
      severity: "block",
      file: relative,
    },
  });
}

/** Read exact bytes within a lexical and real-path checked scope. */
export async function readBytes(input: {
  scope: PathScope;
  path: Protocol.ProjectPath;
}): Protocol.AsyncResult<FileState> {
  const normalized = normalizePath({ scope: input?.scope, path: input?.path });
  if (!normalized.ok) return normalized;

  let entry: fs.Stats;
  try {
    entry = await fs.promises.lstat(normalized.data.absolute);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      try {
        const absent = await verifyAbsentAncestor(
          path.resolve(input.scope.root),
          normalized.data.absolute,
        );
        return absent === "absent" ? success({ state: "absent" }) : absent;
      } catch (ancestorError) {
        return unreadable(normalized.data.relative, ancestorError);
      }
    }
    return unreadable(normalized.data.relative, error);
  }

  let realRoot: string;
  let realTarget: string;
  try {
    const resolvedRoot = await realRootForRead(path.resolve(input.scope.root));
    if (resolvedRoot === null) return success({ state: "absent" });
    realRoot = resolvedRoot;
    realTarget = await fs.promises.realpath(normalized.data.absolute);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ((code === "ENOENT" || code === "ENOTDIR") && !entry.isSymbolicLink()) {
      return success({ state: "absent" });
    }
    return unreadable(normalized.data.relative, error);
  }

  if (!isContainedAbsolute(realRoot, realTarget, true)) {
    return failure("INVALID_PATH", `real path escapes scope.root: ${input.path}`, {
      field: "path",
    });
  }

  const noFollow =
    typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(realTarget, fs.constants.O_RDONLY | noFollow);
    const [openedStat, currentReal] = await Promise.all([
      handle.stat(),
      fs.promises.realpath(realTarget),
    ]);
    if (!isContainedAbsolute(realRoot, currentReal, true)) {
      return failure("INVALID_PATH", `real path escapes scope.root: ${input.path}`, {
        field: "path",
      });
    }
    const currentStat = await fs.promises.stat(currentReal);
    if (
      openedStat.dev !== currentStat.dev ||
      (openedStat.ino !== 0 && currentStat.ino !== 0 && openedStat.ino !== currentStat.ino)
    ) {
      return unreadable(
        normalized.data.relative,
        new Error("path identity changed while opening"),
      );
    }
    const bytes = await handle.readFile();
    return success({
      state: "loaded",
      bytes: new Uint8Array(bytes),
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return success({ state: "absent" });
    return unreadable(normalized.data.relative, error);
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // The returned read fact is already complete; close failure has no write effect.
      }
    }
  }
}

function canonicalizeProject(
  value: unknown,
): Protocol.Result<Protocol.ProjectContext> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["cwd", "docsRoot", "metaRoot"])
  ) {
    return failure("USAGE_ERROR", "project must contain cwd, docsRoot, and metaRoot", {
      field: "project",
    });
  }
  const cwd = normalizeAbsolute(value.cwd, "project.cwd");
  if (!cwd.ok) return failure("USAGE_ERROR", cwd.error, { field: "project.cwd" });
  const docsRoot = normalizeAbsolute(value.docsRoot, "project.docsRoot");
  if (!docsRoot.ok) {
    return failure("USAGE_ERROR", docsRoot.error, { field: "project.docsRoot" });
  }
  const metaRoot = normalizeAbsolute(value.metaRoot, "project.metaRoot");
  if (!metaRoot.ok) {
    return failure("USAGE_ERROR", metaRoot.error, { field: "project.metaRoot" });
  }
  return success({
    cwd: cwd.data.absolute,
    docsRoot: docsRoot.data.absolute,
    metaRoot: metaRoot.data.absolute,
  });
}

function canonicalizeVersion(value: unknown): Protocol.Result<Protocol.VersionRef> {
  if (!isRecord(value) || typeof value.kind !== "string") {
    return failure("USAGE_ERROR", "version must be baseline or a version reference", {
      field: "version",
    });
  }
  if (value.kind === "baseline" && hasOnlyKeys(value, ["kind"])) {
    return success({ kind: "baseline" });
  }
  if (
    value.kind === "version" &&
    hasOnlyKeys(value, ["kind", "id"]) &&
    typeof value.id === "string" &&
    value.id.length > 0
  ) {
    return success({ kind: "version", id: value.id });
  }
  return failure("USAGE_ERROR", "version reference is invalid", { field: "version" });
}

function canonicalizeJson(
  value: unknown,
  active: Set<object> = new Set(),
  field = "request",
): Protocol.Result<JsonValue> {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return success(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? success(value)
      : failure("USAGE_ERROR", `${field} contains a non-finite number`, { field });
  }
  if (typeof value !== "object") {
    return failure("USAGE_ERROR", `${field} is not JSON data`, { field });
  }
  if (active.has(value)) {
    return failure("USAGE_ERROR", `${field} contains a cycle`, { field });
  }

  active.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getOwnPropertySymbols(value).length > 0) {
        return failure("USAGE_ERROR", `${field} may not contain symbol keys`, { field });
      }
      const descriptors = Object.getOwnPropertyDescriptors(value);
      const validKeys = new Set<string>(["length"]);
      const output: JsonValue[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const key = String(index);
        validKeys.add(key);
        const descriptor = descriptors[key];
        if (
          descriptor === undefined ||
          descriptor.enumerable !== true ||
          !("value" in descriptor)
        ) {
          return failure("USAGE_ERROR", `${field}[${index}] is not a JSON data item`, {
            field: `${field}[${index}]`,
          });
        }
        const item = canonicalizeJson(descriptor.value, active, `${field}[${index}]`);
        if (!item.ok) return item;
        output.push(item.data);
      }
      if (Object.keys(descriptors).some((key) => !validKeys.has(key))) {
        return failure("USAGE_ERROR", `${field} contains non-index array properties`, {
          field,
        });
      }
      return success(output);
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return failure("USAGE_ERROR", `${field} must be a plain JSON object`, { field });
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      return failure("USAGE_ERROR", `${field} may not contain symbol keys`, { field });
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const output = Object.create(null) as { [key: string]: JsonValue };
    for (const key of Object.keys(descriptors).sort()) {
      const descriptor = descriptors[key];
      if (
        descriptor === undefined ||
        descriptor.enumerable !== true ||
        !("value" in descriptor)
      ) {
        return failure("USAGE_ERROR", `${field}.${key} is not a JSON data property`, {
          field: `${field}.${key}`,
        });
      }
      const item = canonicalizeJson(descriptor.value, active, `${field}.${key}`);
      if (!item.ok) return item;
      Object.defineProperty(output, key, {
        value: item.data,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return success(output);
  } finally {
    active.delete(value);
  }
}

function serializeCanonicalJson(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeCanonicalJson(item)).join(",")}]`;
  }
  return `{${Object.keys(value)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${serializeCanonicalJson(value[key] as JsonValue)}`,
    )
    .join(",")}}`;
}

function canonicalizePaths(
  root: Protocol.AbsolutePath,
  values: unknown,
  effect: OperationEffect,
): Protocol.Result<readonly Protocol.ProjectPath[]> {
  if (!Array.isArray(values)) {
    return failure("USAGE_ERROR", "paths must be an explicit finite array", {
      field: "paths",
    });
  }
  if (values.length === 0 && effect !== "restore.plan") {
    return failure("INVALID_PATH", "empty paths are allowed only for restore.plan", {
      field: "paths",
    });
  }

  const identities = new Set<string>();
  const normalizedPaths: Protocol.ProjectPath[] = [];
  for (let index = 0; index < values.length; index += 1) {
    const candidate = values[index];
    if (typeof candidate !== "string" || /[*?]/.test(candidate)) {
      return failure("INVALID_PATH", `paths[${index}] is not a concrete file path`, {
        field: `paths[${index}]`,
      });
    }
    const normalized = normalizePath({ scope: { root }, path: candidate });
    if (!normalized.ok) return normalized;
    if (identities.has(normalized.data.identity)) {
      return failure("INVALID_PATH", `duplicate path: ${candidate}`, {
        field: `paths[${index}]`,
      });
    }
    identities.add(normalized.data.identity);
    normalizedPaths.push(normalized.data.relative);
  }
  return success(normalizedPaths);
}

function canonicalizeGrant(value: unknown): Protocol.Result<OperationGrant> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["root", "paths", "effect", "requestFingerprint"]) ||
    typeof value.effect !== "string" ||
    !OPERATION_EFFECTS.has(value.effect as OperationEffect)
  ) {
    return failure("USAGE_ERROR", "operation grant is invalid", { field: "grant" });
  }
  const effect = value.effect as OperationEffect;
  const root = normalizeAbsolute(value.root, "grant.root");
  if (!root.ok) return failure("USAGE_ERROR", root.error, { field: "grant.root" });
  const paths = canonicalizePaths(root.data.absolute, value.paths, effect);
  if (!paths.ok) return paths;
  if (
    typeof value.requestFingerprint !== "string" ||
    !SHA256_PATTERN.test(value.requestFingerprint)
  ) {
    return failure("USAGE_ERROR", "grant.requestFingerprint must be lowercase SHA-256", {
      field: "grant.requestFingerprint",
    });
  }
  return success({
    root: root.data.absolute,
    paths: paths.data,
    effect,
    requestFingerprint: value.requestFingerprint,
  });
}

/** Build the one canonical operation-use description and request fingerprint. */
export function describeOperation(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  purpose: string;
  method: string;
  root: Protocol.AbsolutePath;
  paths: Protocol.ProjectPath[];
  effect: OperationEffect;
  request: JsonValue;
}): Protocol.Result<OperationUse> {
  if (
    !isRecord(input) ||
    !hasOnlyKeys(input, [
      "project",
      "version",
      "purpose",
      "method",
      "root",
      "paths",
      "effect",
      "request",
    ])
  ) {
    return failure("USAGE_ERROR", "describeOperation input is incomplete", {
      field: "input",
    });
  }
  const project = canonicalizeProject(input.project);
  if (!project.ok) return project;
  const version = canonicalizeVersion(input.version);
  if (!version.ok) return version;
  if (typeof input.purpose !== "string" || input.purpose.trim().length === 0) {
    return failure("USAGE_ERROR", "purpose must be non-empty", { field: "purpose" });
  }
  if (typeof input.method !== "string" || input.method.trim().length === 0) {
    return failure("USAGE_ERROR", "method must be non-empty", { field: "method" });
  }
  if (typeof input.effect !== "string" || !OPERATION_EFFECTS.has(input.effect)) {
    return failure("USAGE_ERROR", "effect is invalid", { field: "effect" });
  }
  const root = normalizeAbsolute(input.root, "root");
  if (!root.ok) return root;
  const paths = canonicalizePaths(root.data.absolute, input.paths, input.effect);
  if (!paths.ok) return paths;
  const request = canonicalizeJson(input.request);
  if (!request.ok) return request;

  const canonicalEnvelope = canonicalizeJson({
    method: input.method,
    purpose: input.purpose,
    arguments: request.data,
  });
  if (!canonicalEnvelope.ok) return canonicalEnvelope;
  const requestFingerprint = crypto
    .createHash("sha256")
    .update(Buffer.from(serializeCanonicalJson(canonicalEnvelope.data), "utf8"))
    .digest("hex");

  return success({
    project: project.data,
    version: version.data,
    purpose: input.purpose,
    grant: {
      root: root.data.absolute,
      paths: paths.data,
      effect: input.effect,
      requestFingerprint,
    },
  });
}

function freezeApproval(value: OperationApproval): Readonly<OperationApproval> {
  const project = Object.freeze({ ...value.project });
  const version = Object.freeze({ ...value.version }) as Protocol.VersionRef;
  const grants = Object.freeze(
    value.grants.map((grant) =>
      Object.freeze({ ...grant, paths: Object.freeze([...grant.paths]) }),
    ),
  );
  return Object.freeze({ ...value, project, version, grants });
}

function canonicalizeApproval(value: unknown): Protocol.Result<Readonly<OperationApproval>> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["project", "version", "purpose", "expectedRevision", "grants"])
  ) {
    return failure("USAGE_ERROR", "authorize returned an invalid approval", {
      field: "approval",
    });
  }
  const project = canonicalizeProject(value.project);
  if (!project.ok) return project;
  const version = canonicalizeVersion(value.version);
  if (!version.ok) return version;
  if (typeof value.purpose !== "string" || value.purpose.trim().length === 0) {
    return failure("USAGE_ERROR", "approval purpose must be non-empty", {
      field: "approval.purpose",
    });
  }
  if (
    typeof value.expectedRevision !== "string" ||
    !SHA256_PATTERN.test(value.expectedRevision)
  ) {
    return failure("USAGE_ERROR", "approval expectedRevision must be lowercase SHA-256", {
      field: "approval.expectedRevision",
    });
  }
  if (!Array.isArray(value.grants) || value.grants.length === 0) {
    return failure("USAGE_ERROR", "approval grants must be non-empty", {
      field: "approval.grants",
    });
  }
  const grants: OperationGrant[] = [];
  for (const candidate of value.grants) {
    const grant = canonicalizeGrant(candidate);
    if (!grant.ok) return grant;
    grants.push(grant.data);
  }
  return success(
    freezeApproval({
      project: project.data,
      version: version.data,
      purpose: value.purpose,
      expectedRevision: value.expectedRevision,
      grants,
    }),
  );
}

type Revalidate = (
  approval: Readonly<OperationApproval>,
) => Protocol.AsyncResult<{ revision: Protocol.Sha256 }>;

interface OperationRecord {
  state: "live" | "expired";
  operationId: string;
  approval: Readonly<OperationApproval> | undefined;
  revalidate: Revalidate | undefined;
  validating: boolean;
}

const operationRecords = new WeakMap<object, OperationRecord>();
const activeProjects = new Set<string>();

function sameProject(
  left: Protocol.ProjectContext,
  right: Protocol.ProjectContext,
): boolean {
  const platform = currentPlatform();
  return (
    pathIdentity(left.cwd, platform) === pathIdentity(right.cwd, platform) &&
    pathIdentity(left.docsRoot, platform) === pathIdentity(right.docsRoot, platform) &&
    pathIdentity(left.metaRoot, platform) === pathIdentity(right.metaRoot, platform)
  );
}

function projectExecutionKey(project: Protocol.ProjectContext): string {
  return pathIdentity(project.cwd, currentPlatform());
}

function sameVersion(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return (
    left.kind === right.kind &&
    (left.kind === "baseline" ||
      (right.kind === "version" && left.id === right.id))
  );
}

function projectAllowedPaths(approval: Readonly<OperationApproval>): readonly string[] {
  const output: string[] = [];
  const identities = new Set<string>();
  for (const grant of approval.grants) {
    for (const relative of grant.paths) {
      const absolute = path.resolve(grant.root, relative);
      if (!isContainedAbsolute(approval.project.cwd, absolute, false)) continue;
      const projected = path.relative(approval.project.cwd, absolute);
      const identity = pathIdentity(absolute, currentPlatform());
      if (!identities.has(identity)) {
        identities.add(identity);
        output.push(projected.replace(/\\/g, "/"));
      }
    }
  }
  return Object.freeze(output);
}

function isResult(value: unknown): value is Protocol.Result<unknown> {
  return (
    isRecord(value) &&
    (value.ok === true
      ? Object.prototype.hasOwnProperty.call(value, "data")
      : value.ok === false &&
        typeof value.code === "string" &&
        typeof value.error === "string")
  );
}

async function callRevalidate(
  revalidate: Revalidate,
  approval: Readonly<OperationApproval>,
): Protocol.AsyncResult<{ revision: Protocol.Sha256 }> {
  let result: unknown;
  try {
    result = await revalidate(approval);
  } catch {
    return failure("INTERNAL_ERROR", "operation revalidation threw an unexpected error");
  }
  if (!isResult(result)) {
    return failure("INTERNAL_ERROR", "operation revalidation returned an invalid Result");
  }
  if (!result.ok) return result;
  if (
    !isRecord(result.data) ||
    !hasOnlyKeys(result.data, ["revision"]) ||
    typeof result.data.revision !== "string" ||
    !SHA256_PATTERN.test(result.data.revision)
  ) {
    return failure("INTERNAL_ERROR", "operation revalidation returned an invalid revision");
  }
  if (result.data.revision !== approval.expectedRevision) {
    return failure("STALE_INPUT", "approved source revision changed");
  }
  return success({ revision: result.data.revision });
}

/** Issue a live object-identity-bound operation for exactly one execute scope. */
export async function withVerifiedOperation<T>(input: {
  authorize: () => Protocol.AsyncResult<OperationApproval>;
  revalidate: Revalidate;
  execute: (operation: Protocol.VerifiedOperation) => Protocol.AsyncResult<T>;
}): Protocol.AsyncResult<T> {
  if (
    !isRecord(input) ||
    !hasOnlyKeys(input, ["authorize", "revalidate", "execute"]) ||
    typeof input.authorize !== "function" ||
    typeof input.revalidate !== "function" ||
    typeof input.execute !== "function"
  ) {
    return failure("USAGE_ERROR", "authorize, revalidate, and execute are required");
  }

  let authorization: unknown;
  try {
    authorization = await input.authorize();
  } catch {
    return failure("INTERNAL_ERROR", "operation authorization threw an unexpected error");
  }
  if (!isResult(authorization)) {
    return failure("INTERNAL_ERROR", "operation authorization returned an invalid Result");
  }
  if (!authorization.ok) return authorization;
  const approval = canonicalizeApproval(authorization.data);
  if (!approval.ok) return approval;

  const projectKey = projectExecutionKey(approval.data.project);
  if (activeProjects.has(projectKey)) {
    return failure("MUTATION_CONFLICT", "another operation is active for this project");
  }
  activeProjects.add(projectKey);

  let record: OperationRecord | undefined;
  try {
    const initialRevision = await callRevalidate(input.revalidate, approval.data);
    if (!initialRevision.ok) return initialRevision;

    const operationId = crypto.randomUUID();
    const operation = Object.freeze({
      [operationBrand]: true as const,
      operationId,
      project: approval.data.project,
      version: approval.data.version,
      expectedRevision: approval.data.expectedRevision,
      purpose: approval.data.purpose,
      allowedPaths: projectAllowedPaths(approval.data),
    }) satisfies Protocol.VerifiedOperation;
    record = {
      state: "live",
      operationId,
      approval: approval.data,
      revalidate: input.revalidate,
      validating: false,
    };
    operationRecords.set(operation, record);

    let result: unknown;
    try {
      result = await input.execute(operation);
    } catch (error) {
      return failure(
        "RECOVERY_PENDING",
        "operation execute threw; its effects require recovery inspection",
        { effect: "partial" },
      );
    }
    if (!isResult(result)) {
      return failure("RECOVERY_PENDING", "operation execute returned an invalid Result", {
        effect: "partial",
      });
    }
    return result as Protocol.Result<T>;
  } finally {
    if (record !== undefined) {
      record.state = "expired";
      record.validating = false;
      record.approval = undefined;
      record.revalidate = undefined;
    }
    activeProjects.delete(projectKey);
  }
}

function scopeMismatch(message: string): Protocol.Failure {
  return failure("OPERATION_SCOPE_MISMATCH", message);
}

function canonicalizeUse(value: unknown): Protocol.Result<OperationUse> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["project", "version", "purpose", "grant"])
  ) {
    return scopeMismatch("operation use is incomplete");
  }
  const project = canonicalizeProject(value.project);
  if (!project.ok) return scopeMismatch(project.error);
  const version = canonicalizeVersion(value.version);
  if (!version.ok) return scopeMismatch(version.error);
  if (typeof value.purpose !== "string" || value.purpose.trim().length === 0) {
    return scopeMismatch("operation use purpose is invalid");
  }
  const grant = canonicalizeGrant(value.grant);
  if (!grant.ok) return scopeMismatch(grant.error);
  return success({
    project: project.data,
    version: version.data,
    purpose: value.purpose,
    grant: grant.data,
  });
}

function grantIncludes(approved: OperationGrant, actual: OperationGrant): boolean {
  if (
    pathIdentity(approved.root, currentPlatform()) !==
      pathIdentity(actual.root, currentPlatform()) ||
    approved.effect !== actual.effect ||
    approved.requestFingerprint !== actual.requestFingerprint
  ) {
    return false;
  }
  const allowed = new Set(
    approved.paths.map((relative) =>
      pathIdentity(path.resolve(approved.root, relative), currentPlatform()),
    ),
  );
  return actual.paths.every((relative) =>
    allowed.has(pathIdentity(path.resolve(actual.root, relative), currentPlatform())),
  );
}

/** Validate a registered live operation and recheck its approved source. */
export async function validateOperation(input: {
  operation: Protocol.VerifiedOperation;
  use: OperationUse;
}): Protocol.AsyncResult<{ operationId: string }> {
  const operation = isRecord(input) ? input.operation : undefined;
  if (typeof operation !== "object" || operation === null) {
    return failure("OPERATION_INVALID", "operation is not registered");
  }
  const record = operationRecords.get(operation);
  if (record === undefined) {
    return failure("OPERATION_INVALID", "operation is not registered");
  }
  if (record.state !== "live") {
    return failure("OPERATION_EXPIRED", "operation scope has ended");
  }
  const approval = record.approval;
  const revalidate = record.revalidate;
  if (approval === undefined || revalidate === undefined) {
    return failure("INTERNAL_ERROR", "live operation registration is incomplete");
  }

  const use = canonicalizeUse(isRecord(input) ? input.use : undefined);
  if (!use.ok) return use;
  if (
    !sameProject(approval.project, use.data.project) ||
    !sameVersion(approval.version, use.data.version) ||
    approval.purpose !== use.data.purpose
  ) {
    return scopeMismatch("operation project, version, or purpose does not match");
  }
  if (!approval.grants.some((grant) => grantIncludes(grant, use.data.grant))) {
    return scopeMismatch("operation grant does not match the approved finite scope");
  }
  if (record.validating) {
    return failure("MUTATION_CONFLICT", "operation validation is already in progress");
  }

  record.validating = true;
  try {
    const revision = await callRevalidate(revalidate, approval);
    if (
      record.state !== "live" ||
      record.approval !== approval ||
      record.revalidate !== revalidate
    ) {
      return failure("OPERATION_EXPIRED", "operation scope ended during revalidation");
    }
    if (!revision.ok) return revision;
    return success({ operationId: record.operationId });
  } finally {
    record.validating = false;
  }
}

type WriteMode = "apply" | "restore";

interface CanonicalWriteChange {
  path: Protocol.ProjectPath;
  absolute: Protocol.AbsolutePath;
  identity: string;
  before: Before;
  after: Before;
  action: "write" | "delete";
  bytes: Uint8Array | null;
  bytesSha256: Protocol.Sha256 | null;
  afterMode?: number;
}

interface CanonicalWriteSet {
  scope: {
    root: Protocol.AbsolutePath;
    allowRoot: boolean;
    directoryMode?: number;
  };
  changes: CanonicalWriteChange[];
  projection: JsonValue;
  fingerprint: Protocol.Sha256;
}

interface CanonicalRecoveryFile extends WriteRecoveryFile {
  targetAbsolute: Protocol.AbsolutePath;
  targetIdentity: string;
  backupAbsolute: Protocol.AbsolutePath | null;
  stageAbsolute: Protocol.AbsolutePath;
  stageIdentity: string;
  restoreAbsolute: Protocol.AbsolutePath;
  restoreIdentity: string;
  effectiveAfterMode: number | null;
}

interface CanonicalRecovery extends WriteRecovery {
  recordDirectory: Protocol.AbsolutePath;
  manifestFile: Protocol.ProjectPath;
  manifestAbsolute: Protocol.AbsolutePath;
  files: CanonicalRecoveryFile[];
  createdDirectories: Protocol.ProjectPath[];
  createdDirectoryPaths: {
    relative: Protocol.ProjectPath;
    absolute: Protocol.AbsolutePath;
    identity: string;
  }[];
  externalCheckpointLayout: ExternalCheckpointLayout | null;
}

interface ExternalCheckpointLayout {
  sharedRoot: Protocol.AbsolutePath;
  checkpointParent: Protocol.AbsolutePath;
  checkpointRoot: Protocol.AbsolutePath;
  recoveryRoot: Protocol.AbsolutePath;
  projectKey: Protocol.Sha256;
}

interface WriteDescription {
  mode: WriteMode;
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  purpose: string;
  writeSet: CanonicalWriteSet;
  recovery: CanonicalRecovery;
  request: JsonValue;
  uses: OperationUse[];
}

function isPlainDataRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  return Object.values(Object.getOwnPropertyDescriptors(value)).every(
    (descriptor) =>
      descriptor.enumerable === true && Object.prototype.hasOwnProperty.call(descriptor, "value"),
  );
}

function hasExactDataKeys(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (!isPlainDataRecord(value)) return false;
  const actual = Object.keys(value);
  return (
    actual.length === keys.length &&
    actual.every((key) => keys.includes(key))
  );
}

function hashBytes(bytes: Uint8Array): Protocol.Sha256 {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function canonicalHash(value: JsonValue): Protocol.Sha256 {
  return crypto
    .createHash("sha256")
    .update(Buffer.from(serializeCanonicalJson(value), "utf8"))
    .digest("hex");
}

function cloneBefore(value: Before): Before {
  return value.state === "absent"
    ? { state: "absent" }
    : { state: "loaded", sha256: value.sha256 };
}

function sameBefore(left: Before, right: Before): boolean {
  return (
    left.state === right.state &&
    (left.state === "absent" ||
      (right.state === "loaded" && left.sha256 === right.sha256))
  );
}

function beforeJson(value: Before): JsonValue {
  return value.state === "absent"
    ? { state: "absent" }
    : { state: "loaded", sha256: value.sha256 };
}

function canonicalizeBefore(
  value: unknown,
  field: string,
): Protocol.Result<Before> {
  if (
    hasExactDataKeys(value, ["state"]) &&
    value.state === "absent"
  ) {
    return success({ state: "absent" });
  }
  if (
    hasExactDataKeys(value, ["state", "sha256"]) &&
    value.state === "loaded" &&
    typeof value.sha256 === "string" &&
    SHA256_PATTERN.test(value.sha256)
  ) {
    return success({ state: "loaded", sha256: value.sha256 });
  }
  return failure("USAGE_ERROR", `${field} must be an explicit absent/loaded state`, {
    field,
  });
}

function canonicalizeWriteSet(value: unknown): Protocol.Result<CanonicalWriteSet> {
  if (!hasExactDataKeys(value, ["scope", "changes"])) {
    return failure("USAGE_ERROR", "writeSet must contain scope and changes", {
      field: "writeSet",
    });
  }
  if (
    !isPlainDataRecord(value.scope) ||
    !hasOnlyKeys(value.scope, ["root", "allowRoot", "directoryMode"]) ||
    !Object.prototype.hasOwnProperty.call(value.scope, "root")
  ) {
    return failure("USAGE_ERROR", "writeSet.scope is invalid", {
      field: "writeSet.scope",
    });
  }
  if (
    value.scope.allowRoot !== undefined &&
    typeof value.scope.allowRoot !== "boolean"
  ) {
    return failure("USAGE_ERROR", "writeSet.scope.allowRoot must be boolean", {
      field: "writeSet.scope.allowRoot",
    });
  }
  if (
    value.scope.directoryMode !== undefined &&
    !isPermissionMode(value.scope.directoryMode)
  ) {
    return failure(
      "USAGE_ERROR",
      "writeSet.scope.directoryMode must be an integer from 0 to 0o777",
      { field: "writeSet.scope.directoryMode" },
    );
  }
  const root = normalizeAbsolute(value.scope.root, "writeSet.scope.root");
  if (!root.ok) return root;
  if (!Array.isArray(value.changes) || value.changes.length === 0) {
    return failure("USAGE_ERROR", "writeSet.changes must be a non-empty finite array", {
      field: "writeSet.changes",
    });
  }

  const scope: CanonicalWriteSet["scope"] = {
    root: root.data.absolute,
    allowRoot: value.scope.allowRoot === true,
    ...(value.scope.directoryMode === undefined
      ? {}
      : { directoryMode: value.scope.directoryMode }),
  };
  const identities = new Set<string>();
  const changes: CanonicalWriteChange[] = [];
  const projectionChanges: JsonValue[] = [];
  for (let index = 0; index < value.changes.length; index += 1) {
    const candidate = value.changes[index];
    const prefix = `writeSet.changes[${index}]`;
    if (!isPlainDataRecord(candidate) || typeof candidate.action !== "string") {
      return failure("USAGE_ERROR", `${prefix} is invalid`, { field: prefix });
    }
    const isWrite = candidate.action === "write";
    const isDelete = candidate.action === "delete";
    const hasAfterMode = Object.prototype.hasOwnProperty.call(
      candidate,
      "afterMode",
    );
    if (
      (!isWrite && !isDelete) ||
      !hasExactDataKeys(
        candidate,
        isWrite
          ? hasAfterMode
            ? ["path", "before", "action", "bytes", "afterMode"]
            : ["path", "before", "action", "bytes"]
          : ["path", "before", "action"],
      )
    ) {
      return failure("USAGE_ERROR", `${prefix} has invalid action fields`, {
        field: prefix,
      });
    }
    if (
      typeof candidate.path !== "string" ||
      candidate.path.length === 0 ||
      /[*?]/.test(candidate.path)
    ) {
      return failure("INVALID_PATH", `${prefix}.path must be a concrete file path`, {
        field: `${prefix}.path`,
      });
    }
    const normalized = normalizePath({ scope, path: candidate.path });
    if (!normalized.ok) return normalized;
    if (normalized.data.relative === "") {
      return failure("INVALID_PATH", `${prefix}.path may not identify scope.root`, {
        field: `${prefix}.path`,
      });
    }
    if (identities.has(normalized.data.identity)) {
      return failure("INVALID_PATH", `duplicate write target: ${candidate.path}`, {
        field: `${prefix}.path`,
      });
    }
    identities.add(normalized.data.identity);

    const before = canonicalizeBefore(candidate.before, `${prefix}.before`);
    if (!before.ok) return before;
    if (isWrite) {
      if (hasAfterMode && !isPermissionMode(candidate.afterMode)) {
        return failure(
          "USAGE_ERROR",
          `${prefix}.afterMode must be an integer from 0 to 0o777`,
          { field: `${prefix}.afterMode` },
        );
      }
      const afterMode = hasAfterMode ? (candidate.afterMode as number) : undefined;
      if (!(candidate.bytes instanceof Uint8Array)) {
        return failure("USAGE_ERROR", `${prefix}.bytes must be Uint8Array`, {
          field: `${prefix}.bytes`,
        });
      }
      const bytes = new Uint8Array(candidate.bytes);
      const bytesSha256 = hashBytes(bytes);
      const after: Before = { state: "loaded", sha256: bytesSha256 };
      changes.push({
        path: normalized.data.relative,
        absolute: normalized.data.absolute,
        identity: normalized.data.identity,
        before: cloneBefore(before.data),
        after,
        action: "write",
        bytes,
        bytesSha256,
        ...(afterMode === undefined ? {} : { afterMode }),
      });
      projectionChanges.push({
        path: normalized.data.relative,
        before: beforeJson(before.data),
        action: "write",
        bytes: { $bytes: { sha256: bytesSha256, length: bytes.byteLength } },
        ...(afterMode === undefined ? {} : { afterMode }),
      });
    } else {
      const after: Before = { state: "absent" };
      changes.push({
        path: normalized.data.relative,
        absolute: normalized.data.absolute,
        identity: normalized.data.identity,
        before: cloneBefore(before.data),
        after,
        action: "delete",
        bytes: null,
        bytesSha256: null,
      });
      projectionChanges.push({
        path: normalized.data.relative,
        before: beforeJson(before.data),
        action: "delete",
      });
    }
  }

  const projection: JsonValue = {
    scope: {
      root: scope.root,
      allowRoot: scope.allowRoot,
      ...(scope.directoryMode === undefined
        ? {}
        : { directoryMode: scope.directoryMode }),
    },
    changes: projectionChanges,
  };
  return success({
    scope,
    changes,
    projection,
    fingerprint: canonicalHash(projection),
  });
}

function pathsOverlapLexically(left: string, right: string): boolean {
  return (
    isContainedAbsolute(left, right, true) ||
    isContainedAbsolute(right, left, true)
  );
}

const EXTERNAL_CHECKPOINT_PURPOSES = new Set([
  "project.checkpoint",
  "version.revert.plan",
  "version.create",
  "generation.prepare",
]);

function sameAbsolute(left: string, right: string): boolean {
  return (
    pathIdentity(path.normalize(left), currentPlatform()) ===
    pathIdentity(path.normalize(right), currentPlatform())
  );
}

function fixedExternalCheckpointLayout(
  recordDirectory: Protocol.AbsolutePath,
): Protocol.Result<ExternalCheckpointLayout> {
  const recordId = path.basename(recordDirectory);
  const recordsDirectory = path.dirname(recordDirectory);
  const recoveryRoot = path.dirname(recordsDirectory);
  const projectKey = path.basename(recoveryRoot);
  const recoveryParent = path.dirname(recoveryRoot);
  const sharedRoot = path.dirname(recoveryParent);
  if (
    !/^mu-[0-9a-f]{64}$/u.test(recordId) ||
    path.basename(recordsDirectory) !== "records" ||
    !SHA256_PATTERN.test(projectKey) ||
    path.basename(recoveryParent) !== "recovery" ||
    sharedRoot === recoveryParent
  ) {
    return failure(
      "INVALID_PATH",
      "recovery.recordDirectory is not a fixed project recovery record",
      { field: "recovery.recordDirectory" },
    );
  }
  return success({
    sharedRoot,
    checkpointParent: path.join(sharedRoot, "checkpoints"),
    checkpointRoot: path.join(sharedRoot, "checkpoints", projectKey),
    recoveryRoot,
    projectKey,
  });
}

function validateExternalCheckpointLayout(input: {
  purpose: string;
  scopeRoot: Protocol.AbsolutePath;
  recordDirectory: Protocol.AbsolutePath;
  changes: readonly CanonicalWriteChange[];
  files: readonly CanonicalRecoveryFile[];
  createdDirectories: readonly CanonicalRecovery["createdDirectoryPaths"][number][];
}): Protocol.Result<ExternalCheckpointLayout> {
  if (!EXTERNAL_CHECKPOINT_PURPOSES.has(input.purpose)) {
    return failure(
      "INVALID_PATH",
      "recovery.recordDirectory may not be inside this write scope",
      { field: "recovery.recordDirectory" },
    );
  }
  const layout = fixedExternalCheckpointLayout(input.recordDirectory);
  if (!layout.ok) return layout;
  if (
    !isContainedAbsolute(
      input.scopeRoot,
      layout.data.sharedRoot,
      true,
    )
  ) {
    return failure(
      "INVALID_PATH",
      "external checkpoint overlap requires the fixed shared .ait ancestor scope",
      { field: "writeSet.scope.root" },
    );
  }
  for (const change of input.changes) {
    if (
      !isContainedAbsolute(
        layout.data.checkpointRoot,
        change.absolute,
        false,
      )
    ) {
      return failure(
        "INVALID_PATH",
        `external checkpoint target is outside its projectKey branch: ${change.path}`,
        { field: "writeSet.changes" },
      );
    }
  }
  for (const file of input.files) {
    for (const candidate of [
      file.targetAbsolute,
      file.stageAbsolute,
      file.restoreAbsolute,
    ]) {
      if (
        !isContainedAbsolute(
          layout.data.checkpointRoot,
          candidate,
          false,
        ) ||
        pathsOverlapLexically(candidate, input.recordDirectory)
      ) {
        return failure(
          "INVALID_PATH",
          `external checkpoint auxiliary path escapes its projectKey branch: ${file.path}`,
          { field: "recovery.files" },
        );
      }
    }
  }
  for (const directory of input.createdDirectories) {
    if (
      !sameAbsolute(directory.absolute, layout.data.checkpointParent) &&
      !isContainedAbsolute(
        layout.data.checkpointRoot,
        directory.absolute,
        true,
      )
    ) {
      return failure(
        "INVALID_PATH",
        `external checkpoint created directory is outside the checkpoint branch: ${directory.relative}`,
        { field: "recovery.createdDirectories" },
      );
    }
    if (
      sameAbsolute(directory.absolute, layout.data.sharedRoot) ||
      pathsOverlapLexically(directory.absolute, input.recordDirectory)
    ) {
      return failure(
        "INVALID_PATH",
        "shared recovery ancestors cannot be business createdDirectories",
        { field: "recovery.createdDirectories" },
      );
    }
  }
  return layout;
}

function recoveryFileJson(value: CanonicalRecoveryFile): JsonValue {
  return {
    path: value.path,
    before: beforeJson(value.before),
    after: beforeJson(value.after),
    backupFile: value.backupFile,
    mode: value.mode,
    ...(value.afterMode === undefined ? {} : { afterMode: value.afterMode }),
    stagePath: value.stagePath,
    restorePath: value.restorePath,
  };
}

function recoveryJson(value: CanonicalRecovery): JsonValue {
  return {
    schema: value.schema,
    recoveryId: value.recoveryId,
    project: {
      cwd: value.project.cwd,
      docsRoot: value.project.docsRoot,
      metaRoot: value.project.metaRoot,
    },
    intent: {
      version: { ...value.intent.version },
      purpose: value.intent.purpose,
      sourceRevision: value.intent.sourceRevision,
    },
    recordDirectory: value.recordDirectory,
    manifestFile: value.manifestFile,
    manifestSha256: value.manifestSha256,
    setIndex: value.setIndex,
    setFingerprint: value.setFingerprint,
    files: value.files.map((file) => recoveryFileJson(file)),
    createdDirectories: [...value.createdDirectories],
  };
}

function canonicalizeRecovery(
  value: unknown,
  writeSet: CanonicalWriteSet,
  expected: {
    project: Protocol.ProjectContext;
    version: Protocol.VersionRef;
    purpose: string;
  },
): Protocol.Result<CanonicalRecovery> {
  const recoveryKeys = [
    "schema",
    "recoveryId",
    "project",
    "intent",
    "recordDirectory",
    "manifestFile",
    "manifestSha256",
    "setIndex",
    "setFingerprint",
    "files",
    "createdDirectories",
  ] as const;
  if (!hasExactDataKeys(value, recoveryKeys)) {
    return failure("USAGE_ERROR", "recovery descriptor is incomplete", {
      field: "recovery",
    });
  }
  if (value.schema !== "ait-file-recovery/1") {
    return failure("USAGE_ERROR", "recovery.schema is unsupported", {
      field: "recovery.schema",
    });
  }
  if (typeof value.recoveryId !== "string" || value.recoveryId.trim().length === 0) {
    return failure("USAGE_ERROR", "recovery.recoveryId must be non-empty", {
      field: "recovery.recoveryId",
    });
  }
  const project = canonicalizeProject(value.project);
  if (!project.ok) return project;
  if (
    !hasExactDataKeys(value.intent, ["version", "purpose", "sourceRevision"])
  ) {
    return failure("USAGE_ERROR", "recovery.intent is invalid", {
      field: "recovery.intent",
    });
  }
  const version = canonicalizeVersion(value.intent.version);
  if (!version.ok) return version;
  if (
    typeof value.intent.purpose !== "string" ||
    value.intent.purpose.trim().length === 0 ||
    typeof value.intent.sourceRevision !== "string" ||
    !SHA256_PATTERN.test(value.intent.sourceRevision)
  ) {
    return failure("USAGE_ERROR", "recovery.intent fields are invalid", {
      field: "recovery.intent",
    });
  }
  if (
    !sameProject(project.data, expected.project) ||
    !sameVersion(version.data, expected.version) ||
    value.intent.purpose !== expected.purpose
  ) {
    return failure("USAGE_ERROR", "recovery identity does not match this write request", {
      field: "recovery.intent",
    });
  }
  const recordDirectory = normalizeAbsolute(
    value.recordDirectory,
    "recovery.recordDirectory",
  );
  if (!recordDirectory.ok) return recordDirectory;
  if (
    pathsOverlapLexically(recordDirectory.data.absolute, expected.project.cwd) ||
    pathsOverlapLexically(recordDirectory.data.absolute, expected.project.docsRoot) ||
    pathsOverlapLexically(recordDirectory.data.absolute, expected.project.metaRoot)
  ) {
    return failure(
      "INVALID_PATH",
      "recovery.recordDirectory must be independent from project roots",
      { field: "recovery.recordDirectory" },
    );
  }
  const recordOverlapsScope = pathsOverlapLexically(
    recordDirectory.data.absolute,
    writeSet.scope.root,
  );
  if (
    typeof value.manifestFile !== "string" ||
    value.manifestFile.length === 0 ||
    /[*?]/.test(value.manifestFile)
  ) {
    return failure("INVALID_PATH", "recovery.manifestFile is invalid", {
      field: "recovery.manifestFile",
    });
  }
  const manifest = normalizePath({
    scope: { root: recordDirectory.data.absolute },
    path: value.manifestFile,
  });
  if (!manifest.ok) return manifest;
  if (
    typeof value.manifestSha256 !== "string" ||
    !SHA256_PATTERN.test(value.manifestSha256) ||
    typeof value.setFingerprint !== "string" ||
    !SHA256_PATTERN.test(value.setFingerprint) ||
    !Number.isSafeInteger(value.setIndex) ||
    (value.setIndex as number) < 0
  ) {
    return failure("USAGE_ERROR", "recovery hashes or setIndex are invalid", {
      field: "recovery",
    });
  }
  if (value.setFingerprint !== writeSet.fingerprint) {
    return failure("SOURCE_INVALID", "recovery.setFingerprint does not match writeSet", {
      field: "recovery.setFingerprint",
    });
  }
  if (!Array.isArray(value.files) || value.files.length !== writeSet.changes.length) {
    return failure("USAGE_ERROR", "recovery.files must match writeSet.changes", {
      field: "recovery.files",
    });
  }

  const allWorkIdentities = new Set(writeSet.changes.map((change) => change.identity));
  const recordIdentities = new Set<string>([manifest.data.identity]);
  const files: CanonicalRecoveryFile[] = [];
  for (let index = 0; index < value.files.length; index += 1) {
    const candidate = value.files[index];
    const change = writeSet.changes[index];
    const prefix = `recovery.files[${index}]`;
    const hasAfterMode =
      isPlainDataRecord(candidate) &&
      Object.prototype.hasOwnProperty.call(candidate, "afterMode");
    if (
      change === undefined ||
      !hasExactDataKeys(candidate, [
        "path",
        "before",
        "after",
        "backupFile",
        "mode",
        ...(hasAfterMode ? ["afterMode"] : []),
        "stagePath",
        "restorePath",
      ])
    ) {
      return failure("USAGE_ERROR", `${prefix} is invalid`, { field: prefix });
    }
    const target = normalizePath({ scope: writeSet.scope, path: candidate.path as string });
    if (!target.ok) return target;
    const before = canonicalizeBefore(candidate.before, `${prefix}.before`);
    if (!before.ok) return before;
    const after = canonicalizeBefore(candidate.after, `${prefix}.after`);
    if (!after.ok) return after;
    if (
      target.data.identity !== change.identity ||
      !sameBefore(before.data, change.before) ||
      !sameBefore(after.data, change.after)
    ) {
      return failure("SOURCE_INVALID", `${prefix} does not bind the matching change`, {
        field: prefix,
      });
    }

    let backupFile: Protocol.ProjectPath | null = null;
    let backupAbsolute: Protocol.AbsolutePath | null = null;
    if (before.data.state === "loaded") {
      if (
        typeof candidate.backupFile !== "string" ||
        candidate.backupFile.length === 0 ||
        /[*?]/.test(candidate.backupFile)
      ) {
        return failure("SOURCE_INVALID", `${prefix}.backupFile is required`, {
          field: `${prefix}.backupFile`,
        });
      }
      const backup = normalizePath({
        scope: { root: recordDirectory.data.absolute },
        path: candidate.backupFile,
      });
      if (!backup.ok) return backup;
      if (recordIdentities.has(backup.data.identity)) {
        return failure("INVALID_PATH", `${prefix}.backupFile is duplicated`, {
          field: `${prefix}.backupFile`,
        });
      }
      recordIdentities.add(backup.data.identity);
      backupFile = backup.data.relative;
      backupAbsolute = backup.data.absolute;
      if (
        !Number.isInteger(candidate.mode) ||
        (candidate.mode as number) < 0 ||
        (candidate.mode as number) > 0o7777
      ) {
        return failure("SOURCE_INVALID", `${prefix}.mode is invalid`, {
          field: `${prefix}.mode`,
        });
      }
    } else if (candidate.backupFile !== null || candidate.mode !== null) {
      return failure(
        "SOURCE_INVALID",
        `${prefix} must not name a backup or mode for an absent before state`,
        { field: prefix },
      );
    }

    let afterMode: number | null | undefined;
    if (hasAfterMode) {
      if (candidate.afterMode !== null && !isPermissionMode(candidate.afterMode)) {
        return failure(
          "SOURCE_INVALID",
          `${prefix}.afterMode must be null or an integer from 0 to 0o777`,
          { field: `${prefix}.afterMode` },
        );
      }
      afterMode = candidate.afterMode as number | null;
    }
    if (change.action === "write" && change.afterMode !== undefined) {
      if (afterMode !== change.afterMode) {
        return failure(
          "SOURCE_INVALID",
          `${prefix}.afterMode does not match the write request`,
          { field: `${prefix}.afterMode` },
        );
      }
    } else if (change.action === "write" && afterMode !== undefined) {
      if (
        (before.data.state === "absent" && afterMode !== null) ||
        (before.data.state === "loaded" &&
          afterMode !== ((candidate.mode as number) & 0o777))
      ) {
        return failure(
          "SOURCE_INVALID",
          `${prefix}.afterMode changes legacy mode semantics without a write request`,
          { field: `${prefix}.afterMode` },
        );
      }
    } else if (change.action === "delete" && afterMode !== undefined && afterMode !== null) {
      return failure(
        "SOURCE_INVALID",
        `${prefix}.afterMode must be null or absent for a delete`,
        { field: `${prefix}.afterMode` },
      );
    }
    const effectiveAfterMode =
      change.action === "write" && change.afterMode !== undefined
        ? change.afterMode
        : before.data.state === "loaded"
          ? (candidate.mode as number)
          : null;

    if (
      typeof candidate.stagePath !== "string" ||
      typeof candidate.restorePath !== "string" ||
      /[*?]/.test(candidate.stagePath) ||
      /[*?]/.test(candidate.restorePath)
    ) {
      return failure("INVALID_PATH", `${prefix} auxiliary paths are invalid`, {
        field: prefix,
      });
    }
    const stage = normalizePath({ scope: writeSet.scope, path: candidate.stagePath });
    if (!stage.ok) return stage;
    const restore = normalizePath({ scope: writeSet.scope, path: candidate.restorePath });
    if (!restore.ok) return restore;
    const targetParent = pathIdentity(path.dirname(target.data.absolute), currentPlatform());
    if (
      pathIdentity(path.dirname(stage.data.absolute), currentPlatform()) !== targetParent ||
      pathIdentity(path.dirname(restore.data.absolute), currentPlatform()) !== targetParent
    ) {
      return failure("INVALID_PATH", `${prefix} auxiliary paths must share target directory`, {
        field: prefix,
      });
    }
    const stageName = path.basename(stage.data.absolute).match(/^\.ait-([0-9a-f]{32})\.stage$/);
    const restoreName = path
      .basename(restore.data.absolute)
      .match(/^\.ait-([0-9a-f]{32})\.restore$/);
    if (
      stageName === null ||
      restoreName === null ||
      stageName[1] !== restoreName[1] ||
      allWorkIdentities.has(stage.data.identity) ||
      allWorkIdentities.has(restore.data.identity) ||
      stage.data.identity === restore.data.identity
    ) {
      return failure("INVALID_PATH", `${prefix} auxiliary paths conflict`, {
        field: prefix,
      });
    }
    allWorkIdentities.add(stage.data.identity);
    allWorkIdentities.add(restore.data.identity);

    files.push({
      path: target.data.relative,
      before: cloneBefore(before.data),
      after: cloneBefore(after.data),
      backupFile,
      mode: before.data.state === "loaded" ? (candidate.mode as number) : null,
      ...(afterMode === undefined ? {} : { afterMode }),
      stagePath: stage.data.relative,
      restorePath: restore.data.relative,
      targetAbsolute: target.data.absolute,
      targetIdentity: target.data.identity,
      backupAbsolute,
      stageAbsolute: stage.data.absolute,
      stageIdentity: stage.data.identity,
      restoreAbsolute: restore.data.absolute,
      restoreIdentity: restore.data.identity,
      effectiveAfterMode,
    });
  }

  if (!Array.isArray(value.createdDirectories)) {
    return failure("USAGE_ERROR", "recovery.createdDirectories must be an array", {
      field: "recovery.createdDirectories",
    });
  }
  const createdDirectories: Protocol.ProjectPath[] = [];
  const createdDirectoryPaths: CanonicalRecovery["createdDirectoryPaths"] = [];
  const createdIdentities = new Set<string>();
  let previousDepth = 0;
  for (let index = 0; index < value.createdDirectories.length; index += 1) {
    const candidate = value.createdDirectories[index];
    const field = `recovery.createdDirectories[${index}]`;
    if (
      typeof candidate !== "string" ||
      candidate.length === 0 ||
      /[*?]/.test(candidate)
    ) {
      return failure("INVALID_PATH", `${field} is invalid`, { field });
    }
    const normalized = normalizePath({ scope: writeSet.scope, path: candidate });
    if (!normalized.ok) return normalized;
    const depth = normalized.data.relative.split("/").length;
    if (depth < previousDepth || createdIdentities.has(normalized.data.identity)) {
      return failure(
        "INVALID_PATH",
        "createdDirectories must be unique and ordered shallow-to-deep",
        { field },
      );
    }
    if (
      !writeSet.changes.some((change) =>
        isContainedAbsolute(normalized.data.absolute, change.absolute, false),
      )
    ) {
      return failure("INVALID_PATH", `${field} is not a target ancestor`, { field });
    }
    previousDepth = depth;
    createdIdentities.add(normalized.data.identity);
    createdDirectories.push(normalized.data.relative);
    createdDirectoryPaths.push({
      relative: normalized.data.relative,
      absolute: normalized.data.absolute,
      identity: normalized.data.identity,
    });
  }

  let externalCheckpointLayout: ExternalCheckpointLayout | null = null;
  if (recordOverlapsScope) {
    const external = validateExternalCheckpointLayout({
      purpose: value.intent.purpose,
      scopeRoot: writeSet.scope.root,
      recordDirectory: recordDirectory.data.absolute,
      changes: writeSet.changes,
      files,
      createdDirectories: createdDirectoryPaths,
    });
    if (!external.ok) return external;
    externalCheckpointLayout = external.data;
  }

  return success({
    schema: "ait-file-recovery/1",
    recoveryId: value.recoveryId,
    project: project.data,
    intent: {
      version: version.data,
      purpose: value.intent.purpose,
      sourceRevision: value.intent.sourceRevision,
    },
    recordDirectory: recordDirectory.data.absolute,
    manifestFile: manifest.data.relative,
    manifestAbsolute: manifest.data.absolute,
    manifestSha256: value.manifestSha256,
    setIndex: value.setIndex as number,
    setFingerprint: value.setFingerprint,
    files,
    createdDirectories,
    createdDirectoryPaths,
    externalCheckpointLayout,
  });
}

function collectEffectPaths(
  mode: WriteMode,
  writeSet: CanonicalWriteSet,
  recovery: CanonicalRecovery,
): Map<OperationEffect, Protocol.ProjectPath[]> {
  const output = new Map<OperationEffect, Protocol.ProjectPath[]>();
  const identities = new Map<OperationEffect, Set<string>>();
  const add = (effect: OperationEffect, relative: Protocol.ProjectPath): void => {
    const normalized = normalizePath({ scope: writeSet.scope, path: relative });
    if (!normalized.ok) return;
    let seen = identities.get(effect);
    if (seen === undefined) {
      seen = new Set<string>();
      identities.set(effect, seen);
    }
    if (seen.has(normalized.data.identity)) return;
    seen.add(normalized.data.identity);
    const paths = output.get(effect) ?? [];
    paths.push(normalized.data.relative);
    output.set(effect, paths);
  };

  for (let index = 0; index < writeSet.changes.length; index += 1) {
    const change = writeSet.changes[index];
    const file = recovery.files[index];
    if (change === undefined || file === undefined) continue;
    if (mode === "apply") {
      if (change.action === "write") {
        add("file.write", file.stagePath);
        add("file.write", file.path);
        add("file.delete", file.stagePath);
      } else {
        add("file.delete", file.path);
      }
      if (file.before.state === "loaded") {
        add("file.write", file.restorePath);
        add("file.write", file.path);
        add("file.delete", file.restorePath);
      } else if (file.after.state === "loaded") {
        add("file.delete", file.path);
      }
    } else {
      if (file.before.state === "loaded") {
        add("file.write", file.restorePath);
        add("file.write", file.path);
        add("file.delete", file.restorePath);
      } else if (file.after.state === "loaded") {
        add("file.delete", file.path);
      }
      if (file.after.state === "loaded") add("file.delete", file.stagePath);
    }
  }
  if (writeSet.scope.directoryMode !== undefined) {
    for (const directory of recovery.createdDirectoryPaths) {
      const descendant = recovery.files.find((file) =>
        isContainedAbsolute(directory.absolute, file.targetAbsolute, false),
      );
      if (descendant !== undefined) add("file.write", descendant.path);
    }
  }
  return output;
}

function describeWriteSetInternal(value: unknown): Protocol.Result<WriteDescription> {
  if (!isPlainDataRecord(value) || !hasOnlyKeys(value, [
    "project",
    "version",
    "purpose",
    "writeSet",
    "recovery",
    "mode",
  ])) {
    return failure("USAGE_ERROR", "describeWriteSet input is invalid", {
      field: "input",
    });
  }
  for (const required of ["project", "version", "purpose", "writeSet", "recovery"]) {
    if (!Object.prototype.hasOwnProperty.call(value, required)) {
      return failure("USAGE_ERROR", `describeWriteSet requires ${required}`, {
        field: required,
      });
    }
  }
  const mode = value.mode === undefined ? "apply" : value.mode;
  if (mode !== "apply" && mode !== "restore") {
    return failure("USAGE_ERROR", "mode must be apply or restore", { field: "mode" });
  }
  const project = canonicalizeProject(value.project);
  if (!project.ok) return project;
  const version = canonicalizeVersion(value.version);
  if (!version.ok) return version;
  if (typeof value.purpose !== "string" || value.purpose.trim().length === 0) {
    return failure("USAGE_ERROR", "purpose must be non-empty", { field: "purpose" });
  }
  const writeSet = canonicalizeWriteSet(value.writeSet);
  if (!writeSet.ok) return writeSet;
  const recovery = canonicalizeRecovery(value.recovery, writeSet.data, {
    project: project.data,
    version: version.data,
    purpose: value.purpose,
  });
  if (!recovery.ok) return recovery;
  const request: JsonValue = {
    writeSet: writeSet.data.projection,
    recovery: recoveryJson(recovery.data),
    mode,
  };
  const paths = collectEffectPaths(mode, writeSet.data, recovery.data);
  const uses: OperationUse[] = [];
  for (const effect of ["file.write", "file.delete"] as const) {
    const effectPaths = paths.get(effect);
    if (effectPaths === undefined || effectPaths.length === 0) continue;
    const described = describeOperation({
      project: project.data,
      version: version.data,
      purpose: value.purpose,
      method: "Foundation.commitWriteSet",
      root: writeSet.data.scope.root,
      paths: effectPaths,
      effect,
      request,
    });
    if (!described.ok) return described;
    uses.push(described.data);
  }
  if (uses.length === 0) {
    return failure("USAGE_ERROR", "writeSet has no describable finite file effect", {
      field: "writeSet.changes",
    });
  }
  return success({
    mode,
    project: project.data,
    version: version.data,
    purpose: value.purpose,
    writeSet: writeSet.data,
    recovery: recovery.data,
    request,
    uses,
  });
}

/** Describe every finite file effect needed by apply or restore, without IO. */
export function describeWriteSet(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  purpose: string;
  writeSet: WriteSet;
  recovery: WriteRecovery;
  mode?: WriteMode;
}): Protocol.Result<OperationUse[]> {
  const described = describeWriteSetInternal(input);
  return described.ok ? success(described.data.uses) : described;
}

type ConcreteFileFact =
  | { state: "absent"; missingDirectories: Protocol.ProjectPath[] }
  | {
      state: "loaded";
      sha256: Protocol.Sha256;
      bytes: Uint8Array;
      mode: number;
      dev: number;
      ino: number;
      birthtimeMs: number;
      missingDirectories: [];
    };

interface ExecutionEntry {
  change: CanonicalWriteChange;
  recovery: CanonicalRecoveryFile;
  initial: ConcreteFileFact;
  backup: Uint8Array | null;
}

interface OwnedScratch {
  relative: Protocol.ProjectPath;
  absolute: Protocol.AbsolutePath;
  identity: string;
  dev: number;
  ino: number;
  birthtimeMs: number;
}

class CommitAbort extends Error {
  readonly result: Protocol.Failure;

  constructor(result: Protocol.Failure) {
    super(result.error);
    this.name = "CommitAbort";
    this.result = result;
  }
}

function issuesFailure(
  code: Protocol.ErrorCode,
  error: string,
  issues: Protocol.Issue[],
  options: {
    retryable?: boolean;
    effect?: "none" | "rolled-back" | "partial";
    recoveryId?: string | null;
  } = {},
): Protocol.Failure {
  return {
    ok: false,
    code,
    error,
    details: {
      issues,
      retryable: options.retryable ?? false,
      effect: options.effect ?? "none",
      recoveryId: options.recoveryId ?? null,
    },
  };
}

function fileIssue(
  code: string,
  message: string,
  file?: Protocol.ProjectPath,
): Protocol.Issue {
  return {
    code,
    message,
    severity: "block",
    ...(file === undefined ? {} : { file }),
  };
}

function abortFailure(result: Protocol.Failure): never {
  throw new CommitAbort(result);
}

function ioAbort(
  code: Protocol.ErrorCode,
  step: string,
  relative: Protocol.ProjectPath,
  error: unknown,
): never {
  const message = `${step} failed for ${relative}: ${asErrorMessage(error)}`;
  abortFailure(
    issuesFailure(code, message, [fileIssue(step, message, relative)]),
  );
}

function contextualFailure(
  result: Protocol.Failure,
  recoveryId: string,
  partial: boolean,
): Protocol.Failure {
  if (!partial) return result;
  return {
    ...result,
    details: {
      issues:
        result.details?.issues ?? [fileIssue(result.code, result.error)],
      retryable: result.details?.retryable ?? false,
      effect: "partial",
      recoveryId,
    },
  };
}

async function lstatOrNull(absolute: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(absolute);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw error;
  }
}

async function strictDirectoryRealPath(
  absolute: Protocol.AbsolutePath,
  label: string,
  missingCode: Protocol.ErrorCode,
): Promise<Protocol.AbsolutePath> {
  let entry: fs.Stats | null;
  try {
    entry = await lstatOrNull(absolute);
  } catch (error) {
    ioAbort(missingCode, `${label}.lstat`, label, error);
  }
  if (entry === null) {
    abortFailure(failure(missingCode, `${label} does not exist`, { field: label }));
  }
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    abortFailure(failure("INVALID_PATH", `${label} must be a real directory`, {
      field: label,
    }));
  }
  try {
    return await fs.promises.realpath(absolute);
  } catch (error) {
    ioAbort(missingCode, `${label}.realpath`, label, error);
  }
}

async function optionalStrictDirectoryRealPath(
  absolute: Protocol.AbsolutePath,
  label: string,
): Promise<Protocol.AbsolutePath | null> {
  let entry: fs.Stats | null;
  try {
    entry = await lstatOrNull(absolute);
  } catch (error) {
    ioAbort("SOURCE_INVALID", `${label}.lstat`, label, error);
  }
  if (entry === null) return null;
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    abortFailure(failure("INVALID_PATH", `${label} must be a real directory`, {
      field: label,
    }));
  }
  try {
    return await fs.promises.realpath(absolute);
  } catch (error) {
    ioAbort("SOURCE_INVALID", `${label}.realpath`, label, error);
  }
}

async function projectedSafeRealPath(
  sharedRoot: Protocol.AbsolutePath,
  sharedReal: Protocol.AbsolutePath,
  target: Protocol.AbsolutePath,
  label: string,
): Promise<Protocol.AbsolutePath> {
  const relative = path.relative(sharedRoot, target);
  if (relativeEscapes(relative, currentPlatform())) {
    abortFailure(
      failure("INVALID_PATH", `${label} escapes the fixed external storage root`, {
        field: label,
      }),
    );
  }
  if (relative === "") return sharedReal;
  const pieces = relative.split(path.sep).filter((piece) => piece.length > 0);
  let lexical = sharedRoot;
  let real = sharedReal;
  for (let index = 0; index < pieces.length; index += 1) {
    lexical = path.join(lexical, pieces[index] as string);
    let entry: fs.Stats | null;
    try {
      entry = await lstatOrNull(lexical);
    } catch (error) {
      ioAbort("READ_FAILED", `${label}.lstat`, label, error);
    }
    if (entry === null) {
      return path.resolve(real, ...pieces.slice(index));
    }
    if (entry.isSymbolicLink()) {
      abortFailure(
        failure("INVALID_PATH", `${label} contains a symbolic link`, {
          field: label,
        }),
      );
    }
    if (index < pieces.length - 1 && !entry.isDirectory()) {
      abortFailure(
        failure("INVALID_PATH", `${label} has a non-directory ancestor`, {
          field: label,
        }),
      );
    }
    try {
      real = await fs.promises.realpath(lexical);
    } catch (error) {
      ioAbort("READ_FAILED", `${label}.realpath`, label, error);
    }
    if (!isContainedAbsolute(sharedReal, real, true)) {
      abortFailure(
        failure("INVALID_PATH", `${label} resolves outside external storage`, {
          field: label,
        }),
      );
    }
  }
  return real;
}

async function validateExternalCheckpointRuntime(
  description: WriteDescription,
  rootReal: Protocol.AbsolutePath,
  recordReal: Protocol.AbsolutePath,
): Promise<void> {
  const layout = description.recovery.externalCheckpointLayout;
  if (layout === null) {
    abortFailure(
      failure(
        "INVALID_PATH",
        "recovery record resolves inside the write scope",
        { field: "recovery.recordDirectory" },
      ),
    );
  }
  if (
    !isContainedAbsolute(
      description.writeSet.scope.root,
      layout.sharedRoot,
      true,
    )
  ) {
    abortFailure(
      failure("INVALID_PATH", "external checkpoint scope changed after planning", {
        field: "writeSet.scope.root",
      }),
    );
  }
  const sharedRootReal = await projectedSafeRealPath(
    description.writeSet.scope.root,
    rootReal,
    layout.sharedRoot,
    "recovery.sharedRoot",
  );
  const recoveryRootReal = await projectedSafeRealPath(
    description.writeSet.scope.root,
    rootReal,
    layout.recoveryRoot,
    "recovery.recoveryRoot",
  );
  const checkpointParentReal = await projectedSafeRealPath(
    description.writeSet.scope.root,
    rootReal,
    layout.checkpointParent,
    "recovery.checkpointParent",
  );
  const checkpointRootReal = await projectedSafeRealPath(
    description.writeSet.scope.root,
    rootReal,
    layout.checkpointRoot,
    "recovery.checkpointRoot",
  );
  const projectedRecord = await projectedSafeRealPath(
    description.writeSet.scope.root,
    rootReal,
    description.recovery.recordDirectory,
    "recovery.recordDirectory",
  );
  if (
    !sameAbsolute(recordReal, projectedRecord) ||
    !isContainedAbsolute(recoveryRootReal, recordReal, false) ||
    pathsOverlapLexically(recoveryRootReal, checkpointRootReal)
  ) {
    abortFailure(
      failure("INVALID_PATH", "external checkpoint recovery layout is inconsistent", {
        field: "recovery.recordDirectory",
      }),
    );
  }
  for (const file of description.recovery.files) {
    for (const [label, candidate] of [
      ["target", file.targetAbsolute],
      ["stage", file.stageAbsolute],
      ["restore", file.restoreAbsolute],
    ] as const) {
      const projected = await projectedSafeRealPath(
        description.writeSet.scope.root,
        rootReal,
        candidate,
        `recovery.files.${label}`,
      );
      if (
        !isContainedAbsolute(checkpointRootReal, projected, false) ||
        pathsOverlapLexically(projected, recordReal)
      ) {
        abortFailure(
          failure(
            "INVALID_PATH",
            `external checkpoint ${label} path is outside its projectKey branch`,
            { field: "recovery.files" },
          ),
        );
      }
    }
  }
  for (const directory of description.recovery.createdDirectoryPaths) {
    const projected = await projectedSafeRealPath(
      description.writeSet.scope.root,
      rootReal,
      directory.absolute,
      "recovery.createdDirectories",
    );
    if (
      (!sameAbsolute(projected, checkpointParentReal) &&
        !isContainedAbsolute(checkpointRootReal, projected, true)) ||
      sameAbsolute(projected, rootReal) ||
      sameAbsolute(projected, sharedRootReal) ||
      pathsOverlapLexically(projected, recordReal)
    ) {
      abortFailure(
        failure(
          "INVALID_PATH",
          "external checkpoint createdDirectories escape the business branch",
          { field: "recovery.createdDirectories" },
        ),
      );
    }
  }
}

async function verifyDirectoryChain(
  rootAbsolute: Protocol.AbsolutePath,
  rootReal: Protocol.AbsolutePath,
  targetAbsolute: Protocol.AbsolutePath,
  targetRelative: Protocol.ProjectPath,
): Promise<Protocol.ProjectPath[]> {
  const parent = path.dirname(targetAbsolute);
  const relativeParent = path.relative(rootAbsolute, parent);
  if (relativeEscapes(relativeParent, currentPlatform())) {
    abortFailure(
      failure("INVALID_PATH", `path escapes scope.root: ${targetRelative}`, {
        field: "path",
      }),
    );
  }
  if (relativeParent === "") return [];
  const pieces = relativeParent.split(path.sep).filter((piece) => piece.length > 0);
  const missing: Protocol.ProjectPath[] = [];
  let candidate = rootAbsolute;
  let sawMissing = false;
  for (const piece of pieces) {
    candidate = path.join(candidate, piece);
    let entry: fs.Stats | null;
    try {
      entry = await lstatOrNull(candidate);
    } catch (error) {
      ioAbort("READ_FAILED", "path-ancestor-lstat", targetRelative, error);
    }
    if (entry === null) {
      sawMissing = true;
      missing.push(path.relative(rootAbsolute, candidate).replace(/\\/g, "/"));
      continue;
    }
    if (sawMissing || entry.isSymbolicLink() || !entry.isDirectory()) {
      abortFailure(
        failure("INVALID_PATH", `unsafe path ancestor for ${targetRelative}`, {
          field: "path",
        }),
      );
    }
    let realCandidate: string;
    try {
      realCandidate = await fs.promises.realpath(candidate);
    } catch (error) {
      ioAbort("READ_FAILED", "path-ancestor-realpath", targetRelative, error);
    }
    if (!isContainedAbsolute(rootReal, realCandidate, true)) {
      abortFailure(
        failure("INVALID_PATH", `real path escapes scope.root: ${targetRelative}`, {
          field: "path",
        }),
      );
    }
  }
  return missing;
}

function sameOpenedIdentity(
  opened: { dev: number; ino: number; birthtimeMs: number },
  current: { dev: number; ino: number; birthtimeMs: number },
): boolean {
  if (opened.dev !== current.dev) return false;
  if (opened.ino !== 0 && current.ino !== 0) return opened.ino === current.ino;
  return opened.birthtimeMs === current.birthtimeMs;
}

async function inspectConcreteFile(
  rootAbsolute: Protocol.AbsolutePath,
  rootReal: Protocol.AbsolutePath,
  absolute: Protocol.AbsolutePath,
  relative: Protocol.ProjectPath,
): Promise<ConcreteFileFact> {
  const missingDirectories = await verifyDirectoryChain(
    rootAbsolute,
    rootReal,
    absolute,
    relative,
  );
  let entry: fs.Stats | null;
  try {
    entry = await lstatOrNull(absolute);
  } catch (error) {
    ioAbort("READ_FAILED", "file-lstat", relative, error);
  }
  if (entry === null) return { state: "absent", missingDirectories };
  if (entry.isSymbolicLink() || !entry.isFile()) {
    abortFailure(
      failure("INVALID_PATH", `path is not a regular non-link file: ${relative}`, {
        field: "path",
      }),
    );
  }
  if (missingDirectories.length > 0) {
    abortFailure(failure("INVALID_PATH", `file has a missing ancestor: ${relative}`));
  }

  const noFollow =
    typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(absolute, fs.constants.O_RDONLY | noFollow);
    const opened = await handle.stat();
    if (!opened.isFile()) {
      abortFailure(failure("INVALID_PATH", `path is not a regular file: ${relative}`));
    }
    const bytes = await handle.readFile();
    const current = await fs.promises.lstat(absolute);
    if (
      current.isSymbolicLink() ||
      !current.isFile() ||
      !sameOpenedIdentity(opened, current)
    ) {
      abortFailure(failure("STALE_INPUT", `path identity changed while reading ${relative}`));
    }
    return {
      state: "loaded",
      sha256: hashBytes(bytes),
      bytes: new Uint8Array(bytes),
      mode: opened.mode & 0o7777,
      dev: opened.dev,
      ino: opened.ino,
      birthtimeMs: opened.birthtimeMs,
      missingDirectories: [],
    };
  } catch (error) {
    if (error instanceof CommitAbort) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      const missing = await verifyDirectoryChain(
        rootAbsolute,
        rootReal,
        absolute,
        relative,
      );
      return { state: "absent", missingDirectories: missing };
    }
    ioAbort("READ_FAILED", "file-read", relative, error);
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Read facts are already complete and no write effect occurred.
      }
    }
  }
  abortFailure(failure("INTERNAL_ERROR", `file inspection did not complete: ${relative}`));
}

function factMatches(fact: ConcreteFileFact, expected: Before): boolean {
  return (
    (fact.state === "absent" && expected.state === "absent") ||
    (fact.state === "loaded" &&
      expected.state === "loaded" &&
      fact.sha256 === expected.sha256)
  );
}

function factMatchesRecordedState(
  fact: ConcreteFileFact,
  recovery: CanonicalRecoveryFile,
  state: "before" | "after",
): boolean {
  const expected = state === "before" ? recovery.before : recovery.after;
  if (!factMatches(fact, expected)) return false;
  if (expected.state === "absent") return true;
  const expectedMode =
    state === "before" ? recovery.mode : recovery.effectiveAfterMode;
  return (
    expectedMode === null ||
    (fact.state === "loaded" &&
      modeMatchesSupportedSemantics(fact.mode, expectedMode))
  );
}

function beforeDiffers(left: Before, right: Before): boolean {
  return !sameBefore(left, right);
}

function recordedStatesDiffer(recovery: CanonicalRecoveryFile): boolean {
  if (beforeDiffers(recovery.before, recovery.after)) return true;
  if (
    recovery.before.state !== "loaded" ||
    recovery.after.state !== "loaded" ||
    recovery.mode === null ||
    recovery.effectiveAfterMode === null
  ) {
    return false;
  }
  return !modeMatchesSupportedSemantics(
    recovery.mode,
    recovery.effectiveAfterMode,
  );
}

function expectedManifestBytes(description: WriteDescription): Buffer {
  const recovery = description.recovery;
  const manifest: JsonValue = {
    schema: recovery.schema,
    recoveryId: recovery.recoveryId,
    project: {
      cwd: recovery.project.cwd,
      docsRoot: recovery.project.docsRoot,
      metaRoot: recovery.project.metaRoot,
    },
    intent: {
      version: { ...recovery.intent.version },
      purpose: recovery.intent.purpose,
      sourceRevision: recovery.intent.sourceRevision,
    },
    setIndex: recovery.setIndex,
    setFingerprint: recovery.setFingerprint,
    scopeRoot: description.writeSet.scope.root,
    files: recovery.files.map((file) => recoveryFileJson(file)),
    createdDirectories: [...recovery.createdDirectories],
  };
  return Buffer.from(`${serializeCanonicalJson(manifest)}\n`, "utf8");
}

function finalFactsFingerprint(
  entries: readonly { recovery: CanonicalRecoveryFile; fact: ConcreteFileFact }[],
): Protocol.Sha256 {
  const facts: JsonValue[] = entries.map(({ recovery, fact }) =>
    fact.state === "absent"
      ? { path: recovery.path, state: "absent" }
      : { path: recovery.path, state: "loaded", sha256: fact.sha256 },
  );
  return canonicalHash(facts);
}

function useForPath(
  description: WriteDescription,
  effect: "file.write" | "file.delete",
  relative: Protocol.ProjectPath,
): OperationUse | null {
  const base = description.uses.find((candidate) => candidate.grant.effect === effect);
  if (base === undefined) return null;
  const normalized = normalizePath({ scope: description.writeSet.scope, path: relative });
  if (!normalized.ok) return null;
  const allowed = base.grant.paths.some((candidate) => {
    const pathResult = normalizePath({
      scope: description.writeSet.scope,
      path: candidate,
    });
    return pathResult.ok && pathResult.data.identity === normalized.data.identity;
  });
  if (!allowed) return null;
  return {
    project: base.project,
    version: base.version,
    purpose: base.purpose,
    grant: { ...base.grant, paths: [normalized.data.relative] },
  };
}

async function authorizeFileEffect(
  operation: Protocol.VerifiedOperation,
  description: WriteDescription,
  effect: "file.write" | "file.delete",
  relative: Protocol.ProjectPath,
): Promise<void> {
  const use = useForPath(description, effect, relative);
  if (use === null) {
    abortFailure(
      failure("OPERATION_SCOPE_MISMATCH", `${effect} was not described for ${relative}`),
    );
  }
  const validated = await validateOperation({ operation, use });
  if (!validated.ok) abortFailure(validated);
}

async function validateAllUses(
  operation: Protocol.VerifiedOperation,
  description: WriteDescription,
): Promise<void> {
  for (const use of description.uses) {
    const validated = await validateOperation({ operation, use });
    if (!validated.ok) abortFailure(validated);
  }
}

function ownedScratchMatches(entry: fs.Stats, owned: OwnedScratch): boolean {
  return (
    !entry.isSymbolicLink() &&
    entry.isFile() &&
    sameOpenedIdentity(owned, entry)
  );
}

async function writeScratchFile(
  operation: Protocol.VerifiedOperation,
  description: WriteDescription,
  rootReal: Protocol.AbsolutePath,
  relative: Protocol.ProjectPath,
  absolute: Protocol.AbsolutePath,
  identity: string,
  bytes: Uint8Array,
  expectedSha256: Protocol.Sha256,
  mode: number | null,
  owned: Map<string, OwnedScratch>,
): Promise<void> {
  const existing = await inspectConcreteFile(
    description.writeSet.scope.root,
    rootReal,
    absolute,
    relative,
  );
  if (existing.state === "loaded") {
    if (existing.sha256 !== expectedSha256) {
      abortFailure(
        issuesFailure(
          "RECOVERY_PENDING",
          `scratch path contains unrecognized bytes: ${relative}`,
          [fileIssue("SCRATCH_UNKNOWN", "Scratch bytes do not match the recovery plan", relative)],
          { effect: "partial", recoveryId: description.recovery.recoveryId },
        ),
      );
    }
    if (
      mode !== null &&
      !modeMatchesSupportedSemantics(existing.mode, mode)
    ) {
      await authorizeFileEffect(operation, description, "file.write", relative);
      let modeHandle: fs.promises.FileHandle | undefined;
      let modeError: unknown;
      try {
        const noFollow =
          typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
        modeHandle = await fs.promises.open(
          absolute,
          fs.constants.O_WRONLY | noFollow,
        );
        const opened = await modeHandle.stat();
        const current = await fs.promises.lstat(absolute);
        if (
          current.isSymbolicLink() ||
          !sameOpenedIdentity(opened, current)
        ) {
          abortFailure(
            failure("STALE_INPUT", `scratch identity changed before chmod: ${relative}`),
          );
        }
        await modeHandle.chmod(mode);
        await modeHandle.sync();
      } catch (error) {
        modeError = error;
      }
      if (modeHandle !== undefined) {
        try {
          await modeHandle.close();
        } catch (error) {
          modeError ??= error;
        }
      }
      if (modeError instanceof CommitAbort) throw modeError;
      if (modeError !== undefined) {
        ioAbort("WRITE_FAILED", "scratch-mode", relative, modeError);
      }
    }
    const verified = await inspectConcreteFile(
      description.writeSet.scope.root,
      rootReal,
      absolute,
      relative,
    );
    if (
      verified.state !== "loaded" ||
      verified.sha256 !== expectedSha256 ||
      (mode !== null &&
        !modeMatchesSupportedSemantics(verified.mode, mode))
    ) {
      abortFailure(
        failure("WRITE_FAILED", `scratch verification failed for ${relative}`),
      );
    }
    return;
  }
  if (existing.missingDirectories.length > 0) {
    abortFailure(
      failure("INVALID_PATH", `scratch parent is missing for ${relative}`, {
        field: "path",
      }),
    );
  }

  await authorizeFileEffect(operation, description, "file.write", relative);
  let handle: fs.promises.FileHandle | undefined;
  let primary: unknown;
  try {
    handle = await fs.promises.open(
      absolute,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      mode ?? 0o666,
    );
    const opened = await handle.stat();
    owned.set(identity, {
      relative,
      absolute,
      identity,
      dev: opened.dev,
      ino: opened.ino,
      birthtimeMs: opened.birthtimeMs,
    });
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const result = await handle.write(
        buffer,
        offset,
        buffer.byteLength - offset,
        null,
      );
      if (result.bytesWritten <= 0) {
        const shortWrite = new Error(`zero-length write for ${relative}`);
        Object.assign(shortWrite, { code: "EIO" });
        throw shortWrite;
      }
      offset += result.bytesWritten;
    }
    if (mode !== null) await handle.chmod(mode);
    await handle.sync();
  } catch (error) {
    primary = error;
  }
  if (handle !== undefined) {
    try {
      await handle.close();
    } catch (error) {
      primary ??= error;
    }
  }
  if (primary !== undefined) {
    ioAbort("WRITE_FAILED", "scratch-write", relative, primary);
  }
  const persisted = await inspectConcreteFile(
    description.writeSet.scope.root,
    rootReal,
    absolute,
    relative,
  );
  if (persisted.state !== "loaded" || persisted.sha256 !== expectedSha256) {
    abortFailure(
      failure("WRITE_FAILED", `scratch verification failed for ${relative}`),
    );
  }
  if (
    mode !== null &&
    !modeMatchesSupportedSemantics(persisted.mode, mode)
  ) {
    abortFailure(
      failure("WRITE_FAILED", `scratch mode verification failed for ${relative}`),
    );
  }
}

async function cleanupScratchFile(
  operation: Protocol.VerifiedOperation,
  description: WriteDescription,
  rootReal: Protocol.AbsolutePath,
  relative: Protocol.ProjectPath,
  absolute: Protocol.AbsolutePath,
  identity: string,
  expectedSha256: Protocol.Sha256 | null,
  owned: Map<string, OwnedScratch>,
): Promise<boolean> {
  const current = await inspectConcreteFile(
    description.writeSet.scope.root,
    rootReal,
    absolute,
    relative,
  );
  if (current.state === "absent") {
    owned.delete(identity);
    return false;
  }
  const ownedEntry = owned.get(identity);
  if (ownedEntry !== undefined) {
    let entry: fs.Stats;
    try {
      entry = await fs.promises.lstat(absolute);
    } catch (error) {
      ioAbort("RECOVERY_PENDING", "scratch-cleanup-lstat", relative, error);
    }
    if (!ownedScratchMatches(entry, ownedEntry)) {
      abortFailure(
        issuesFailure(
          "RECOVERY_PENDING",
          `scratch path was replaced: ${relative}`,
          [fileIssue("SCRATCH_REPLACED", "Owned scratch identity changed", relative)],
          { effect: "partial", recoveryId: description.recovery.recoveryId },
        ),
      );
    }
  } else if (expectedSha256 === null || current.sha256 !== expectedSha256) {
    abortFailure(
      issuesFailure(
        "RECOVERY_PENDING",
        `scratch path contains unrecognized bytes: ${relative}`,
        [fileIssue("SCRATCH_UNKNOWN", "Scratch bytes do not match the recovery plan", relative)],
        { effect: "partial", recoveryId: description.recovery.recoveryId },
      ),
    );
  }
  await authorizeFileEffect(operation, description, "file.delete", relative);
  try {
    await fs.promises.unlink(absolute);
    owned.delete(identity);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      owned.delete(identity);
      return false;
    }
    ioAbort("RECOVERY_PENDING", "scratch-cleanup", relative, error);
  }
}

async function replaceTargetFromScratch(
  operation: Protocol.VerifiedOperation,
  description: WriteDescription,
  rootReal: Protocol.AbsolutePath,
  target: CanonicalRecoveryFile,
  scratch: {
    relative: Protocol.ProjectPath;
    absolute: Protocol.AbsolutePath;
    identity: string;
    sha256: Protocol.Sha256;
  },
  expectedCurrent: "before" | "after",
  expectedResult: "before" | "after",
  owned: Map<string, OwnedScratch>,
): Promise<void> {
  const scratchFact = await inspectConcreteFile(
    description.writeSet.scope.root,
    rootReal,
    scratch.absolute,
    scratch.relative,
  );
  if (scratchFact.state !== "loaded" || scratchFact.sha256 !== scratch.sha256) {
    abortFailure(
      issuesFailure(
        "RECOVERY_PENDING",
        `scratch path is unavailable for ${target.path}`,
        [fileIssue("SCRATCH_INVALID", "Scratch is absent or changed", scratch.relative)],
        { effect: "partial", recoveryId: description.recovery.recoveryId },
      ),
    );
  }
  const targetFact = await inspectConcreteFile(
    description.writeSet.scope.root,
    rootReal,
    target.targetAbsolute,
    target.path,
  );
  if (!factMatchesRecordedState(targetFact, target, expectedCurrent)) {
    abortFailure(failure("STALE_INPUT", `target changed before replace: ${target.path}`));
  }
  await authorizeFileEffect(operation, description, "file.write", target.path);
  await authorizeFileEffect(operation, description, "file.delete", scratch.relative);
  try {
    await fs.promises.rename(scratch.absolute, target.targetAbsolute);
    owned.delete(scratch.identity);
  } catch (error) {
    ioAbort("WRITE_FAILED", "target-rename", target.path, error);
  }
  const finalFact = await inspectConcreteFile(
    description.writeSet.scope.root,
    rootReal,
    target.targetAbsolute,
    target.path,
  );
  if (!factMatchesRecordedState(finalFact, target, expectedResult)) {
    abortFailure(failure("WRITE_FAILED", `target verification failed: ${target.path}`));
  }
}

async function removeTarget(
  operation: Protocol.VerifiedOperation,
  description: WriteDescription,
  rootReal: Protocol.AbsolutePath,
  target: CanonicalRecoveryFile,
  expectedCurrent: "before" | "after",
): Promise<void> {
  const current = await inspectConcreteFile(
    description.writeSet.scope.root,
    rootReal,
    target.targetAbsolute,
    target.path,
  );
  const expectedState =
    expectedCurrent === "before" ? target.before : target.after;
  if (current.state === "absent" && expectedState.state === "absent") return;
  if (!factMatchesRecordedState(current, target, expectedCurrent)) {
    abortFailure(failure("STALE_INPUT", `target changed before delete: ${target.path}`));
  }
  await authorizeFileEffect(operation, description, "file.delete", target.path);
  try {
    await fs.promises.unlink(target.targetAbsolute);
  } catch (error) {
    ioAbort("WRITE_FAILED", "target-delete", target.path, error);
  }
  const absent = await inspectConcreteFile(
    description.writeSet.scope.root,
    rootReal,
    target.targetAbsolute,
    target.path,
  );
  if (absent.state !== "absent") {
    abortFailure(failure("WRITE_FAILED", `target still exists after delete: ${target.path}`));
  }
}

async function applyEntry(
  operation: Protocol.VerifiedOperation,
  description: WriteDescription,
  rootReal: Protocol.AbsolutePath,
  entry: ExecutionEntry,
  owned: Map<string, OwnedScratch>,
): Promise<boolean> {
  const current = await inspectConcreteFile(
    description.writeSet.scope.root,
    rootReal,
    entry.recovery.targetAbsolute,
    entry.recovery.path,
  );
  if (factMatchesRecordedState(current, entry.recovery, "after")) return false;
  if (!factMatchesRecordedState(current, entry.recovery, "before")) {
    abortFailure(failure("STALE_INPUT", `target is not at before state: ${entry.recovery.path}`));
  }
  if (!recordedStatesDiffer(entry.recovery)) return false;
  if (entry.change.action === "delete") {
    await removeTarget(
      operation,
      description,
      rootReal,
      entry.recovery,
      "before",
    );
    return true;
  }
  if (entry.change.bytes === null || entry.change.bytesSha256 === null) {
    abortFailure(failure("INTERNAL_ERROR", `write bytes are missing: ${entry.recovery.path}`));
  }
  await writeScratchFile(
    operation,
    description,
    rootReal,
    entry.recovery.stagePath,
    entry.recovery.stageAbsolute,
    entry.recovery.stageIdentity,
    entry.change.bytes,
    entry.change.bytesSha256,
    entry.recovery.effectiveAfterMode,
    owned,
  );
  await replaceTargetFromScratch(
    operation,
    description,
    rootReal,
    entry.recovery,
    {
      relative: entry.recovery.stagePath,
      absolute: entry.recovery.stageAbsolute,
      identity: entry.recovery.stageIdentity,
      sha256: entry.change.bytesSha256,
    },
    "before",
    "after",
    owned,
  );
  return true;
}

async function restoreEntry(
  operation: Protocol.VerifiedOperation,
  description: WriteDescription,
  rootReal: Protocol.AbsolutePath,
  entry: ExecutionEntry,
  owned: Map<string, OwnedScratch>,
): Promise<boolean> {
  const current = await inspectConcreteFile(
    description.writeSet.scope.root,
    rootReal,
    entry.recovery.targetAbsolute,
    entry.recovery.path,
  );
  if (factMatchesRecordedState(current, entry.recovery, "before")) return false;
  if (!factMatchesRecordedState(current, entry.recovery, "after")) {
    abortFailure(
      issuesFailure(
        "RECOVERY_PENDING",
        `target cannot be safely restored: ${entry.recovery.path}`,
        [fileIssue("RESTORE_CONFLICT", "Target matches neither before nor after", entry.recovery.path)],
        { effect: "partial", recoveryId: description.recovery.recoveryId },
      ),
    );
  }
  if (!recordedStatesDiffer(entry.recovery)) return false;
  if (entry.recovery.before.state === "absent") {
    await removeTarget(
      operation,
      description,
      rootReal,
      entry.recovery,
      "after",
    );
    return true;
  }
  if (entry.backup === null || entry.recovery.mode === null) {
    abortFailure(
      issuesFailure(
        "SOURCE_INVALID",
        `backup is unavailable for ${entry.recovery.path}`,
        [fileIssue("BACKUP_INVALID", "Verified before bytes are unavailable", entry.recovery.path)],
        { effect: "partial", recoveryId: description.recovery.recoveryId },
      ),
    );
  }
  await writeScratchFile(
    operation,
    description,
    rootReal,
    entry.recovery.restorePath,
    entry.recovery.restoreAbsolute,
    entry.recovery.restoreIdentity,
    entry.backup,
    entry.recovery.before.sha256,
    entry.recovery.mode,
    owned,
  );
  await replaceTargetFromScratch(
    operation,
    description,
    rootReal,
    entry.recovery,
    {
      relative: entry.recovery.restorePath,
      absolute: entry.recovery.restoreAbsolute,
      identity: entry.recovery.restoreIdentity,
      sha256: entry.recovery.before.sha256,
    },
    "after",
    "before",
    owned,
  );
  return true;
}

type PlannedDirectoryFact =
  | { state: "absent" }
  | { state: "directory"; mode: number };

async function inspectPlannedDirectory(
  description: WriteDescription,
  rootReal: Protocol.AbsolutePath,
  directory: CanonicalRecovery["createdDirectoryPaths"][number],
): Promise<PlannedDirectoryFact> {
  const missingParents = await verifyDirectoryChain(
    description.writeSet.scope.root,
    rootReal,
    directory.absolute,
    directory.relative,
  );
  let entry: fs.Stats | null;
  try {
    entry = await lstatOrNull(directory.absolute);
  } catch (error) {
    ioAbort("READ_FAILED", "directory-lstat", directory.relative, error);
  }
  if (entry === null) return { state: "absent" };
  if (
    missingParents.length > 0 ||
    entry.isSymbolicLink() ||
    !entry.isDirectory()
  ) {
    abortFailure(
      failure("INVALID_PATH", `planned directory is unsafe: ${directory.relative}`),
    );
  }
  let real: string;
  try {
    real = await fs.promises.realpath(directory.absolute);
  } catch (error) {
    ioAbort("READ_FAILED", "directory-realpath", directory.relative, error);
  }
  if (!isContainedAbsolute(rootReal, real, true)) {
    abortFailure(
      failure("INVALID_PATH", `planned directory escapes scope: ${directory.relative}`),
    );
  }
  return { state: "directory", mode: entry.mode & 0o7777 };
}

function descendantEntryForDirectory(
  description: WriteDescription,
  entries: readonly ExecutionEntry[],
  directory: CanonicalRecovery["createdDirectoryPaths"][number],
  effect: "file.write" | "file.delete",
): ExecutionEntry | undefined {
  return entries.find(
    (entry) =>
      isContainedAbsolute(directory.absolute, entry.recovery.targetAbsolute, false) &&
      useForPath(description, effect, entry.recovery.path) !== null,
  );
}

async function ensurePlannedDirectoryMode(
  operation: Protocol.VerifiedOperation,
  description: WriteDescription,
  rootReal: Protocol.AbsolutePath,
  representative: ExecutionEntry,
  directory: CanonicalRecovery["createdDirectoryPaths"][number],
  fact: PlannedDirectoryFact,
  expectedMode: number,
): Promise<void> {
  if (
    (fact.state === "directory" &&
      modeMatchesSupportedSemantics(fact.mode, expectedMode))
  ) {
    return;
  }
  await authorizeFileEffect(
    operation,
    description,
    "file.write",
    representative.recovery.path,
  );
  try {
    await fs.promises.chmod(directory.absolute, expectedMode);
  } catch (error) {
    ioAbort("WRITE_FAILED", "directory-mode", directory.relative, error);
  }
  const verified = await inspectPlannedDirectory(
    description,
    rootReal,
    directory,
  );
  if (
    verified.state !== "directory" ||
    !modeMatchesSupportedSemantics(verified.mode, expectedMode)
  ) {
    abortFailure(
      failure(
        "WRITE_FAILED",
        `directory mode verification failed: ${directory.relative}`,
      ),
    );
  }
}

async function createNeededDirectories(
  operation: Protocol.VerifiedOperation,
  description: WriteDescription,
  rootReal: Protocol.AbsolutePath,
  entries: readonly ExecutionEntry[],
  neededTargets: ReadonlySet<string>,
  provenDirectories: ReadonlySet<string>,
  createdThisCall: Set<string>,
): Promise<void> {
  for (const directory of description.recovery.createdDirectoryPaths) {
    const neededRepresentative = entries.find(
      (entry) =>
        neededTargets.has(entry.recovery.targetIdentity) &&
        isContainedAbsolute(directory.absolute, entry.recovery.targetAbsolute, false),
    );
    const proven = provenDirectories.has(directory.identity);
    if (neededRepresentative === undefined && !proven) continue;
    const representative =
      neededRepresentative ??
      descendantEntryForDirectory(
        description,
        entries,
        directory,
        "file.write",
      );
    if (representative === undefined) {
      abortFailure(
        failure(
          "OPERATION_SCOPE_MISMATCH",
          `no approved write covers planned directory: ${directory.relative}`,
        ),
      );
    }
    const state = await inspectPlannedDirectory(description, rootReal, directory);
    if (state.state === "directory") {
      if (!proven) {
        abortFailure(
          issuesFailure(
            "RECOVERY_PENDING",
            `planned directory is not owned by this execution: ${directory.relative}`,
            [
              fileIssue(
                "DIRECTORY_UNPROVEN",
                "Existing directory has no matching target or scratch evidence",
                directory.relative,
              ),
            ],
            {
              effect: "partial",
              recoveryId: description.recovery.recoveryId,
            },
          ),
        );
      }
      if (description.writeSet.scope.directoryMode !== undefined) {
        await ensurePlannedDirectoryMode(
          operation,
          description,
          rootReal,
          representative,
          directory,
          state,
          0o700,
        );
      }
      continue;
    }
    if (neededRepresentative === undefined) continue;
    const missingParents = await verifyDirectoryChain(
      description.writeSet.scope.root,
      rootReal,
      directory.absolute,
      directory.relative,
    );
    if (missingParents.length > 0) {
      abortFailure(
        failure("INVALID_PATH", `planned parent is still missing: ${directory.relative}`),
      );
    }
    await authorizeFileEffect(
      operation,
      description,
      "file.write",
      representative.recovery.path,
    );
    try {
      await fs.promises.mkdir(directory.absolute, {
        ...(description.writeSet.scope.directoryMode === undefined
          ? {}
          : { mode: 0o700 }),
      });
      createdThisCall.add(directory.identity);
    } catch (error) {
      ioAbort("WRITE_FAILED", "directory-create", directory.relative, error);
    }
    const created = await inspectPlannedDirectory(
      description,
      rootReal,
      directory,
    );
    if (created.state !== "directory") {
      abortFailure(
        failure("WRITE_FAILED", `directory creation was not durable: ${directory.relative}`),
      );
    }
    if (description.writeSet.scope.directoryMode !== undefined) {
      await ensurePlannedDirectoryMode(
        operation,
        description,
        rootReal,
        representative,
        directory,
        created,
        0o700,
      );
    }
  }
}

async function finalizePlannedDirectories(
  operation: Protocol.VerifiedOperation,
  description: WriteDescription,
  rootReal: Protocol.AbsolutePath,
  entries: readonly ExecutionEntry[],
): Promise<void> {
  const expectedMode = description.writeSet.scope.directoryMode;
  for (const directory of [...description.recovery.createdDirectoryPaths].reverse()) {
    const fact = await inspectPlannedDirectory(description, rootReal, directory);
    if (fact.state !== "directory") {
      abortFailure(
        failure("WRITE_FAILED", `planned directory is missing: ${directory.relative}`),
      );
    }
    if (expectedMode === undefined) continue;
    const representative = descendantEntryForDirectory(
      description,
      entries,
      directory,
      "file.write",
    );
    if (representative === undefined) {
      abortFailure(
        failure(
          "OPERATION_SCOPE_MISMATCH",
          `no approved write covers planned directory: ${directory.relative}`,
        ),
      );
    }
    await ensurePlannedDirectoryMode(
      operation,
      description,
      rootReal,
      representative,
      directory,
      fact,
      expectedMode,
    );
  }
}

async function removePlannedDirectories(
  operation: Protocol.VerifiedOperation,
  description: WriteDescription,
  rootReal: Protocol.AbsolutePath,
  entries: readonly ExecutionEntry[],
): Promise<{ acted: boolean; issues: Protocol.Issue[] }> {
  let acted = false;
  const issues: Protocol.Issue[] = [];
  for (const directory of [...description.recovery.createdDirectoryPaths].reverse()) {
    try {
      const state = await inspectPlannedDirectory(description, rootReal, directory);
      if (state.state === "absent") continue;
      const representative = descendantEntryForDirectory(
        description,
        entries,
        directory,
        "file.delete",
      );
      if (representative === undefined) {
        issues.push(
          fileIssue(
            "DIRECTORY_SCOPE_MISSING",
            "No approved delete effect covers this planned directory",
            directory.relative,
          ),
        );
        continue;
      }
      await authorizeFileEffect(
        operation,
        description,
        "file.delete",
        representative.recovery.path,
      );
      try {
        await fs.promises.rmdir(directory.absolute);
        acted = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue;
        issues.push(
          fileIssue(
            code === "ENOTEMPTY" || code === "EEXIST"
              ? "DIRECTORY_NOT_EMPTY"
              : "DIRECTORY_REMOVE_FAILED",
            `Unable to remove planned directory: ${asErrorMessage(error)}`,
            directory.relative,
          ),
        );
      }
    } catch (error) {
      const result =
        error instanceof CommitAbort
          ? error.result
          : failure("RECOVERY_PENDING", asErrorMessage(error));
      issues.push(...(result.details?.issues ?? [fileIssue(result.code, result.error)]));
    }
  }
  return { acted, issues };
}

async function cleanupAllScratch(
  operation: Protocol.VerifiedOperation,
  description: WriteDescription,
  rootReal: Protocol.AbsolutePath,
  entries: readonly ExecutionEntry[],
  owned: Map<string, OwnedScratch>,
): Promise<boolean> {
  let acted = false;
  for (const entry of [...entries].reverse()) {
    if (entry.recovery.after.state === "loaded") {
      acted =
        (await cleanupScratchFile(
          operation,
          description,
          rootReal,
          entry.recovery.stagePath,
          entry.recovery.stageAbsolute,
          entry.recovery.stageIdentity,
          entry.recovery.after.sha256,
          owned,
        )) || acted;
    }
    if (entry.recovery.before.state === "loaded") {
      acted =
        (await cleanupScratchFile(
          operation,
          description,
          rootReal,
          entry.recovery.restorePath,
          entry.recovery.restoreAbsolute,
          entry.recovery.restoreIdentity,
          entry.recovery.before.sha256,
          owned,
        )) || acted;
    }
  }
  return acted;
}

async function compensateApplyFailure(
  operation: Protocol.VerifiedOperation,
  description: WriteDescription,
  rootReal: Protocol.AbsolutePath,
  entries: readonly ExecutionEntry[],
  owned: Map<string, OwnedScratch>,
): Promise<{ acted: boolean; issues: Protocol.Issue[] }> {
  let acted = false;
  const issues: Protocol.Issue[] = [];
  for (const entry of [...entries].reverse()) {
    try {
      acted = (await restoreEntry(
        operation,
        description,
        rootReal,
        entry,
        owned,
      )) || acted;
    } catch (error) {
      const result =
        error instanceof CommitAbort
          ? error.result
          : failure("RECOVERY_PENDING", asErrorMessage(error));
      issues.push(...(result.details?.issues ?? [fileIssue(result.code, result.error, entry.recovery.path)]));
    }
  }
  for (const entry of [...entries].reverse()) {
    for (const scratch of [
      {
        relative: entry.recovery.stagePath,
        absolute: entry.recovery.stageAbsolute,
        identity: entry.recovery.stageIdentity,
        expected:
          entry.recovery.after.state === "loaded"
            ? entry.recovery.after.sha256
            : null,
      },
      {
        relative: entry.recovery.restorePath,
        absolute: entry.recovery.restoreAbsolute,
        identity: entry.recovery.restoreIdentity,
        expected:
          entry.recovery.before.state === "loaded"
            ? entry.recovery.before.sha256
            : null,
      },
    ]) {
      if (scratch.expected === null && !owned.has(scratch.identity)) continue;
      try {
        acted =
          (await cleanupScratchFile(
            operation,
            description,
            rootReal,
            scratch.relative,
            scratch.absolute,
            scratch.identity,
            scratch.expected,
            owned,
          )) || acted;
      } catch (error) {
        const result =
          error instanceof CommitAbort
            ? error.result
            : failure("RECOVERY_PENDING", asErrorMessage(error));
        issues.push(...(result.details?.issues ?? [fileIssue(result.code, result.error, scratch.relative)]));
      }
    }
  }
  const directories = await removePlannedDirectories(
    operation,
    description,
    rootReal,
    entries,
  );
  acted = directories.acted || acted;
  issues.push(...directories.issues);

  for (const entry of entries) {
    try {
      const current = await inspectConcreteFile(
        description.writeSet.scope.root,
        rootReal,
        entry.recovery.targetAbsolute,
        entry.recovery.path,
      );
      if (!factMatchesRecordedState(current, entry.recovery, "before")) {
        issues.push(
          fileIssue(
            factMatches(current, entry.recovery.before)
              ? "RESTORE_MODE_MISMATCH"
              : "RESTORE_INCOMPLETE",
            factMatches(current, entry.recovery.before)
              ? "Target permissions are not at the recorded before mode"
              : "Target is not at its recorded before state",
            entry.recovery.path,
          ),
        );
      }
    } catch (error) {
      const result =
        error instanceof CommitAbort
          ? error.result
          : failure("RECOVERY_PENDING", asErrorMessage(error));
      issues.push(...(result.details?.issues ?? [fileIssue(result.code, result.error, entry.recovery.path)]));
    }
  }
  return { acted, issues };
}

/**
 * Apply or restore one finite write set using a transaction-owned persisted
 * recovery record. No recovery directory, manifest, backup, or journal is
 * created or deleted here.
 */
export async function commitWriteSet(input: {
  operation: Protocol.VerifiedOperation;
  writeSet: WriteSet;
  recovery: WriteRecovery;
  mode?: WriteMode;
}): Protocol.AsyncResult<CommitResult> {
  if (
    !isPlainDataRecord(input) ||
    !hasOnlyKeys(input, ["operation", "writeSet", "recovery", "mode"]) ||
    !Object.prototype.hasOwnProperty.call(input, "operation") ||
    !Object.prototype.hasOwnProperty.call(input, "writeSet") ||
    !Object.prototype.hasOwnProperty.call(input, "recovery")
  ) {
    return failure("USAGE_ERROR", "commitWriteSet input is invalid", {
      field: "input",
    });
  }
  const operation = input.operation;
  if (!isRecord(operation)) {
    return failure("OPERATION_INVALID", "operation is not registered");
  }
  const registered = operationRecords.get(operation);
  if (registered === undefined) {
    return failure("OPERATION_INVALID", "operation is not registered");
  }
  if (registered.state !== "live") {
    return failure("OPERATION_EXPIRED", "operation scope has ended");
  }

  // This complete structural snapshot is built before the first await. Mutable
  // caller data and Uint8Array views cannot change the approved request later.
  const descriptionResult = describeWriteSetInternal({
    project: operation.project,
    version: operation.version,
    purpose: operation.purpose,
    writeSet: input.writeSet,
    recovery: input.recovery,
    ...(input.mode === undefined ? {} : { mode: input.mode }),
  });
  if (!descriptionResult.ok) return descriptionResult;
  const description = descriptionResult.data;
  const restoreApprovalResult =
    description.mode === "apply"
      ? describeWriteSetInternal({
          project: operation.project,
          version: operation.version,
          purpose: operation.purpose,
          writeSet: input.writeSet,
          recovery: input.recovery,
          mode: "restore",
        })
      : null;
  if (restoreApprovalResult !== null && !restoreApprovalResult.ok) {
    return restoreApprovalResult;
  }
  const restoreApproval =
    restoreApprovalResult !== null && restoreApprovalResult.ok
      ? restoreApprovalResult.data
      : null;

  let recordVerified = false;
  let existingEffect = false;
  let rootReal: Protocol.AbsolutePath;
  let entries: ExecutionEntry[] = [];
  try {
    await validateAllUses(operation, description);
    if (restoreApproval !== null) {
      await validateAllUses(operation, restoreApproval);
    }
    if (
      typeof operation.expectedRevision !== "string" ||
      operation.expectedRevision !== description.recovery.intent.sourceRevision
    ) {
      abortFailure(
        failure(
          "OPERATION_SCOPE_MISMATCH",
          "operation source revision does not match recovery intent",
        ),
      );
    }

    rootReal = await strictDirectoryRealPath(
      description.writeSet.scope.root,
      "writeSet.scope.root",
      "INVALID_PATH",
    );
    const recordReal = await strictDirectoryRealPath(
      description.recovery.recordDirectory,
      "recovery.recordDirectory",
      "SOURCE_MISSING",
    );
    const protectedRoots: (Protocol.AbsolutePath | null)[] = [
      await strictDirectoryRealPath(
        description.project.cwd,
        "recovery.projectRoot[0]",
        "SOURCE_INVALID",
      ),
      await optionalStrictDirectoryRealPath(
        description.project.docsRoot,
        "recovery.projectRoot[1]",
      ),
      await optionalStrictDirectoryRealPath(
        description.project.metaRoot,
        "recovery.projectRoot[2]",
      ),
    ];
    for (const protectedReal of protectedRoots) {
      if (protectedReal === null) continue;
      if (pathsOverlapLexically(recordReal, protectedReal)) {
        abortFailure(
          failure(
            "INVALID_PATH",
            "recovery record resolves inside an affected project tree",
            { field: "recovery.recordDirectory" },
          ),
        );
      }
    }
    if (pathsOverlapLexically(recordReal, rootReal)) {
      await validateExternalCheckpointRuntime(
        description,
        rootReal,
        recordReal,
      );
    } else if (description.recovery.externalCheckpointLayout !== null) {
      abortFailure(
        failure(
          "INVALID_PATH",
          "external checkpoint layout no longer shares its approved ancestor",
          { field: "recovery.recordDirectory" },
        ),
      );
    }

    const manifest = await inspectConcreteFile(
      description.recovery.recordDirectory,
      recordReal,
      description.recovery.manifestAbsolute,
      description.recovery.manifestFile,
    );
    if (manifest.state === "absent") {
      abortFailure(
        failure("SOURCE_MISSING", "recovery manifest is missing", {
          field: "recovery.manifestFile",
        }),
      );
    }
    const expectedManifest = expectedManifestBytes(description);
    if (
      manifest.sha256 !== description.recovery.manifestSha256 ||
      manifest.bytes.byteLength !== expectedManifest.byteLength ||
      !Buffer.from(manifest.bytes).equals(expectedManifest)
    ) {
      abortFailure(
        failure("SOURCE_INVALID", "recovery manifest bytes do not match the descriptor", {
          field: "recovery.manifestFile",
        }),
      );
    }
    recordVerified = true;

    const staleIssues: Protocol.Issue[] = [];
    entries = [];
    for (let index = 0; index < description.writeSet.changes.length; index += 1) {
      const change = description.writeSet.changes[index];
      const recovery = description.recovery.files[index];
      if (change === undefined || recovery === undefined) {
        abortFailure(failure("INTERNAL_ERROR", "write/recovery entry alignment failed"));
      }
      const initial = await inspectConcreteFile(
        description.writeSet.scope.root,
        rootReal,
        recovery.targetAbsolute,
        recovery.path,
      );
      const matchesBefore = factMatchesRecordedState(
        initial,
        recovery,
        "before",
      );
      const matchesAfter = factMatchesRecordedState(
        initial,
        recovery,
        "after",
      );
      const matchesBeforeBytes = factMatches(initial, recovery.before);
      const matchesAfterBytes = factMatches(initial, recovery.after);
      if (!matchesBefore && !matchesAfter) {
        staleIssues.push(
          fileIssue(
            matchesBeforeBytes || matchesAfterBytes
              ? "TARGET_MODE_MISMATCH"
              : "TARGET_STATE_MISMATCH",
            matchesBeforeBytes || matchesAfterBytes
              ? "Target permissions match neither the recorded before nor after mode"
              : "Target matches neither the recorded before nor after state",
            recovery.path,
          ),
        );
      }
      if (
        recordedStatesDiffer(recovery) &&
        (matchesAfter ||
          (beforeDiffers(recovery.before, recovery.after) && matchesAfterBytes))
      ) {
        existingEffect = true;
      }
      entries.push({ change, recovery, initial, backup: null });
    }
    if (staleIssues.length > 0) {
      const partial = existingEffect || description.mode === "restore";
      abortFailure(
        issuesFailure(
          partial ? "RECOVERY_PENDING" : "STALE_INPUT",
          "write targets changed outside the recorded recovery states",
          staleIssues,
          partial
            ? { effect: "partial", recoveryId: description.recovery.recoveryId }
            : {},
        ),
      );
    }

    for (const entry of entries) {
      if (entry.recovery.before.state !== "loaded") continue;
      if (
        entry.recovery.backupAbsolute === null ||
        entry.recovery.backupFile === null
      ) {
        abortFailure(failure("SOURCE_INVALID", "loaded before state has no backup"));
      }
      const backup = await inspectConcreteFile(
        description.recovery.recordDirectory,
        recordReal,
        entry.recovery.backupAbsolute,
        entry.recovery.backupFile,
      );
      if (backup.state === "absent") {
        abortFailure(
          failure("SOURCE_MISSING", `recovery backup is missing: ${entry.recovery.backupFile}`),
        );
      }
      if (backup.sha256 !== entry.recovery.before.sha256) {
        abortFailure(
          failure("SOURCE_INVALID", `recovery backup is corrupt: ${entry.recovery.backupFile}`),
        );
      }
      entry.backup = new Uint8Array(backup.bytes);
    }

    const recognizedScratchTargets = new Set<string>();
    for (const entry of entries) {
      const stage = await inspectConcreteFile(
        description.writeSet.scope.root,
        rootReal,
        entry.recovery.stageAbsolute,
        entry.recovery.stagePath,
      );
      if (stage.state === "loaded") {
        existingEffect = true;
        if (
          entry.recovery.after.state !== "loaded" ||
          stage.sha256 !== entry.recovery.after.sha256
        ) {
          abortFailure(
            issuesFailure(
              "RECOVERY_PENDING",
              `stage path contains unknown bytes: ${entry.recovery.stagePath}`,
              [fileIssue("SCRATCH_UNKNOWN", "Stage bytes are not recognized", entry.recovery.stagePath)],
              { effect: "partial", recoveryId: description.recovery.recoveryId },
            ),
          );
        }
        recognizedScratchTargets.add(entry.recovery.targetIdentity);
      }
      const restore = await inspectConcreteFile(
        description.writeSet.scope.root,
        rootReal,
        entry.recovery.restoreAbsolute,
        entry.recovery.restorePath,
      );
      if (restore.state === "loaded") {
        existingEffect = true;
        if (
          entry.recovery.before.state !== "loaded" ||
          restore.sha256 !== entry.recovery.before.sha256
        ) {
          abortFailure(
            issuesFailure(
              "RECOVERY_PENDING",
              `restore path contains unknown bytes: ${entry.recovery.restorePath}`,
              [fileIssue("SCRATCH_UNKNOWN", "Restore bytes are not recognized", entry.recovery.restorePath)],
              { effect: "partial", recoveryId: description.recovery.recoveryId },
            ),
          );
        }
        recognizedScratchTargets.add(entry.recovery.targetIdentity);
      }
    }

    const plannedDirectoryIdentities = new Set(
      description.recovery.createdDirectoryPaths.map((directory) => directory.identity),
    );
    const provenDirectoryIdentities = new Set<string>();
    for (const directory of description.recovery.createdDirectoryPaths) {
      if (
        entries.some(
          (entry) =>
            isContainedAbsolute(
              directory.absolute,
              entry.recovery.targetAbsolute,
              false,
            ) &&
            (recognizedScratchTargets.has(entry.recovery.targetIdentity) ||
              (recordedStatesDiffer(entry.recovery) &&
                factMatchesRecordedState(
                  entry.initial,
                  entry.recovery,
                  "after",
                ))),
        )
      ) {
        provenDirectoryIdentities.add(directory.identity);
      }
    }
    for (const directory of description.recovery.createdDirectoryPaths) {
      const directoryFact = await inspectPlannedDirectory(
        description,
        rootReal,
        directory,
      );
      if (directoryFact.state !== "directory") continue;
      existingEffect = true;
      if (!provenDirectoryIdentities.has(directory.identity)) {
        abortFailure(
          issuesFailure(
            "RECOVERY_PENDING",
            `planned directory exists without a matching execution fact: ${directory.relative}`,
            [
              fileIssue(
                "DIRECTORY_UNPROVEN",
                "Directory existence is not proven to belong to this recovery plan",
                directory.relative,
              ),
            ],
            {
              effect: "partial",
              recoveryId: description.recovery.recoveryId,
            },
          ),
        );
      }
      const expectedMode = description.writeSet.scope.directoryMode;
      if (
        description.mode === "apply" &&
        expectedMode !== undefined &&
        !modeMatchesSupportedSemantics(directoryFact.mode, expectedMode) &&
        !modeMatchesSupportedSemantics(directoryFact.mode, 0o700)
      ) {
        abortFailure(
          issuesFailure(
            "RECOVERY_PENDING",
            `planned directory permissions changed: ${directory.relative}`,
            [
              fileIssue(
                "DIRECTORY_MODE_MISMATCH",
                "Planned directory has neither its carrier nor final mode",
                directory.relative,
              ),
            ],
            {
              effect: "partial",
              recoveryId: description.recovery.recoveryId,
            },
          ),
        );
      }
    }
    for (const entry of entries) {
      const matchesBefore = factMatchesRecordedState(
        entry.initial,
        entry.recovery,
        "before",
      );
      const matchesAfter = factMatchesRecordedState(
        entry.initial,
        entry.recovery,
        "after",
      );
      const needsForwardWrite =
        description.mode === "apply" &&
        entry.change.action === "write" &&
        matchesBefore &&
        !matchesAfter;
      if (needsForwardWrite) {
        for (const missing of entry.initial.missingDirectories) {
          const normalized = normalizePath({
            scope: description.writeSet.scope,
            path: missing,
          });
          if (!normalized.ok || !plannedDirectoryIdentities.has(normalized.data.identity)) {
            abortFailure(
              failure("INVALID_PATH", `missing parent is not in createdDirectories: ${missing}`),
            );
          }
        }
      } else if (
        description.mode === "restore" &&
        entry.recovery.before.state === "loaded" &&
        matchesAfter &&
        entry.initial.missingDirectories.length > 0
      ) {
        abortFailure(
          issuesFailure(
            "RECOVERY_PENDING",
            `original parent directory is missing for ${entry.recovery.path}`,
            [fileIssue("RESTORE_PARENT_MISSING", "Original parent directory is missing", entry.recovery.path)],
            { effect: "partial", recoveryId: description.recovery.recoveryId },
          ),
        );
      }
    }

    const owned = new Map<string, OwnedScratch>();
    const createdThisCall = new Set<string>();
    if (description.mode === "apply") {
      const neededTargets = new Set(
        entries
          .filter(
            (entry) =>
              entry.change.action === "write" &&
              factMatchesRecordedState(
                entry.initial,
                entry.recovery,
                "before",
              ) &&
              !factMatchesRecordedState(
                entry.initial,
                entry.recovery,
                "after",
              ),
          )
          .map((entry) => entry.recovery.targetIdentity),
      );
      const changed = new Set<string>();
      try {
        await createNeededDirectories(
          operation,
          description,
          rootReal,
          entries,
          neededTargets,
          provenDirectoryIdentities,
          createdThisCall,
        );
        for (const entry of entries) {
          if (await applyEntry(operation, description, rootReal, entry, owned)) {
            changed.add(entry.recovery.targetIdentity);
          }
        }
        await cleanupAllScratch(
          operation,
          description,
          rootReal,
          entries,
          owned,
        );
        const finalFacts: { recovery: CanonicalRecoveryFile; fact: ConcreteFileFact }[] = [];
        for (const entry of entries) {
          const fact = await inspectConcreteFile(
            description.writeSet.scope.root,
            rootReal,
            entry.recovery.targetAbsolute,
            entry.recovery.path,
          );
          if (!factMatchesRecordedState(fact, entry.recovery, "after")) {
            abortFailure(failure("WRITE_FAILED", `after state was not retained: ${entry.recovery.path}`));
          }
          finalFacts.push({ recovery: entry.recovery, fact });
        }
        await finalizePlannedDirectories(
          operation,
          description,
          rootReal,
          entries,
        );
        return success({
          changed: entries
            .filter((entry) => changed.has(entry.recovery.targetIdentity))
            .map((entry) => entry.recovery.path),
          recoveryId: description.recovery.recoveryId,
          afterFingerprint: finalFactsFingerprint(finalFacts),
        });
      } catch (error) {
        const primary =
          error instanceof CommitAbort
            ? error.result
            : failure("WRITE_FAILED", asErrorMessage(error));
        const compensation = await compensateApplyFailure(
          operation,
          description,
          rootReal,
          entries,
          owned,
        );
        const primaryIssues =
          primary.details?.issues ?? [fileIssue(primary.code, primary.error)];
        if (compensation.issues.length === 0) {
          if (!compensation.acted && createdThisCall.size === 0 && !existingEffect) {
            return primary;
          }
          return issuesFailure(
            "WRITE_FAILED",
            `write set failed and was restored: ${primary.error}`,
            primaryIssues,
            {
              effect: "rolled-back",
              recoveryId: description.recovery.recoveryId,
            },
          );
        }
        return issuesFailure(
          "RECOVERY_PENDING",
          `write set failed and recovery is incomplete: ${primary.error}`,
          [...primaryIssues, ...compensation.issues],
          { effect: "partial", recoveryId: description.recovery.recoveryId },
        );
      }
    }

    const changed = new Set<string>();
    try {
      for (const entry of [...entries].reverse()) {
        if (await restoreEntry(operation, description, rootReal, entry, owned)) {
          changed.add(entry.recovery.targetIdentity);
        }
      }
      await cleanupAllScratch(
        operation,
        description,
        rootReal,
        entries,
        owned,
      );
      const directoryResult = await removePlannedDirectories(
        operation,
        description,
        rootReal,
        entries,
      );
      if (directoryResult.issues.length > 0) {
        abortFailure(
          issuesFailure(
            "RECOVERY_PENDING",
            "restore left planned directories behind",
            directoryResult.issues,
            { effect: "partial", recoveryId: description.recovery.recoveryId },
          ),
        );
      }
      const finalFacts: { recovery: CanonicalRecoveryFile; fact: ConcreteFileFact }[] = [];
      for (const entry of entries) {
        const fact = await inspectConcreteFile(
          description.writeSet.scope.root,
          rootReal,
          entry.recovery.targetAbsolute,
          entry.recovery.path,
        );
        if (!factMatchesRecordedState(fact, entry.recovery, "before")) {
          abortFailure(
            issuesFailure(
              "RECOVERY_PENDING",
              `restore did not reach before state: ${entry.recovery.path}`,
              [fileIssue("RESTORE_INCOMPLETE", "Target was not restored", entry.recovery.path)],
              { effect: "partial", recoveryId: description.recovery.recoveryId },
            ),
          );
        }
        finalFacts.push({ recovery: entry.recovery, fact });
      }
      return success({
        changed: entries
          .filter((entry) => changed.has(entry.recovery.targetIdentity))
          .map((entry) => entry.recovery.path),
        recoveryId: description.recovery.recoveryId,
        afterFingerprint: finalFactsFingerprint(finalFacts),
      });
    } catch (error) {
      const primary =
        error instanceof CommitAbort
          ? error.result
          : failure("RECOVERY_PENDING", asErrorMessage(error));
      const cleanupIssues: Protocol.Issue[] = [];
      try {
        await cleanupAllScratch(
          operation,
          description,
          rootReal,
          entries,
          owned,
        );
      } catch (cleanupError) {
        const result =
          cleanupError instanceof CommitAbort
            ? cleanupError.result
            : failure("RECOVERY_PENDING", asErrorMessage(cleanupError));
        cleanupIssues.push(...(result.details?.issues ?? [fileIssue(result.code, result.error)]));
      }
      return issuesFailure(
        "RECOVERY_PENDING",
        `restore is incomplete: ${primary.error}`,
        [
          ...(primary.details?.issues ?? [fileIssue(primary.code, primary.error)]),
          ...cleanupIssues,
        ],
        { effect: "partial", recoveryId: description.recovery.recoveryId },
      );
    }
  } catch (error) {
    const result =
      error instanceof CommitAbort
        ? error.result
        : failure("INTERNAL_ERROR", asErrorMessage(error));
    return recordVerified
      ? contextualFailure(result, description.recovery.recoveryId, existingEffect)
      : result;
  }
}
