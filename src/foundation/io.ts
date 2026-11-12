/** [TDD]-atomic_io — scoped byte IO and finite, call-local file writes. */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import type * as Protocol from "../protocol/types.js";
import type {
  Before,
  CommitResult,
  FileState,
  JsonValue,
  NormalizedPath,
  PathScope,
  WriteSet,
} from "./types.js";

type PathPlatform = "win32" | "posix";
type Effect = "none" | "rolled-back" | "partial";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function fileIssue(code: string, message: string, file?: string): Protocol.Issue {
  return {
    code,
    message,
    severity: "block",
    ...(file === undefined ? {} : { file }),
  };
}

function failure(
  code: Protocol.ErrorCode,
  error: string,
  options: { field?: string; file?: string; effect?: Effect; issues?: Protocol.Issue[] } = {},
): Protocol.Failure {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: options.issues ?? [{
        ...fileIssue(code, error, options.file),
        ...(options.field === undefined ? {} : { field: options.field }),
      }],
      retryable: false,
      effect: options.effect ?? "none",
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
  return Object.keys(value).every((key) => keys.includes(key));
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === keys.length && hasOnlyKeys(value, keys);
}

function isPermissionMode(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0o777;
}

function modeMatches(actual: number, expected: number): boolean {
  return process.platform === "win32"
    ? (actual & fs.constants.S_IWUSR) === (expected & fs.constants.S_IWUSR)
    : (actual & 0o7777) === expected;
}

function currentPlatform(): PathPlatform {
  return process.platform === "win32" ? "win32" : "posix";
}

function pathApi(platform: PathPlatform): typeof path.win32 | typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function pathIdentity(absolute: string, platform = currentPlatform()): string {
  return platform === "win32" ? absolute.toLowerCase() : absolute;
}

function normalizeAbsolute(
  value: unknown,
  field: string,
  platform = currentPlatform(),
): Protocol.Result<{ absolute: string; identity: string }> {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    return failure("INVALID_PATH", `${field} must be a non-empty absolute path`, { field });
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
      return failure("INVALID_PATH", `${field} must include a drive or UNC share`, { field });
    }
  }
  const absolute = api.normalize(value);
  return success({ absolute, identity: pathIdentity(absolute, platform) });
}

function relativeEscapes(relative: string, platform = currentPlatform()): boolean {
  const api = pathApi(platform);
  return api.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${api.sep}`);
}

function isContainedAbsolute(
  root: string,
  target: string,
  allowRoot: boolean,
  platform = currentPlatform(),
): boolean {
  const relative = pathApi(platform).relative(root, target);
  return relative === "" ? allowRoot : !relativeEscapes(relative, platform);
}

/** Pure lexical normalization relative to an explicit root. */
export function normalizePath(input: {
  scope: PathScope;
  path: string;
  platform?: PathPlatform;
}): Protocol.Result<NormalizedPath> {
  if (!isRecord(input) || !hasOnlyKeys(input, ["scope", "path", "platform"])) {
    return failure("INVALID_PATH", "normalizePath requires scope and path", { field: "input" });
  }
  const platform = input.platform ?? currentPlatform();
  if (platform !== "win32" && platform !== "posix") {
    return failure("INVALID_PATH", `Unsupported path platform: ${String(platform)}`, { field: "platform" });
  }
  if (!isRecord(input.scope) || !hasOnlyKeys(input.scope, ["root", "allowRoot", "directoryMode"])) {
    return failure("INVALID_PATH", "scope must contain an absolute root", { field: "scope" });
  }
  if (input.scope.allowRoot !== undefined && typeof input.scope.allowRoot !== "boolean") {
    return failure("INVALID_PATH", "scope.allowRoot must be boolean", { field: "scope.allowRoot" });
  }
  if (input.scope.directoryMode !== undefined && !isPermissionMode(input.scope.directoryMode)) {
    return failure("INVALID_PATH", "scope.directoryMode must be an integer from 0 to 0o777", {
      field: "scope.directoryMode",
    });
  }
  const root = normalizeAbsolute(input.scope.root, "scope.root", platform);
  if (!root.ok) return root;
  if (typeof input.path !== "string" || input.path.includes("\0")) {
    return failure("INVALID_PATH", "path must be a relative path without NUL", { field: "path" });
  }
  const api = pathApi(platform);
  if (api.isAbsolute(input.path) || (platform === "win32" && /^[A-Za-z]:/.test(input.path))) {
    return failure("INVALID_PATH", `path must be relative to scope.root: ${input.path}`, { field: "path" });
  }
  const absolute = api.resolve(root.data.absolute, input.path);
  const relative = api.relative(root.data.absolute, absolute);
  if (relativeEscapes(relative, platform)) {
    return failure("INVALID_PATH", `path escapes scope.root: ${input.path}`, { field: "path" });
  }
  if (relative === "" && input.scope.allowRoot !== true) {
    return failure("INVALID_PATH", "path may not identify scope.root", { field: "path" });
  }
  return success({
    absolute,
    relative: platform === "win32" ? relative.replace(/\\/g, "/") : relative,
    identity: pathIdentity(absolute, platform),
  });
}

export class PathOutsideProjectError extends Error {
  readonly code = "PATH_OUTSIDE_PROJECT";

  constructor(projectRoot: string, target: string) {
    super(`Path outside project: root=${projectRoot} target=${target} resolves outside the project root`);
    this.name = "PathOutsideProjectError";
  }
}

function tmpPathFor(target: string): string {
  return path.join(path.dirname(target), `.tmp-${process.pid}-${crypto.randomBytes(8).toString("hex")}`);
}

/** Single-file replacement; the caller supplies an existing parent directory. */
function writeAtomic(target: string, data: Buffer | Uint8Array): void {
  if (typeof target !== "string" || !path.isAbsolute(target) || target.includes("\0")) {
    throw new TypeError("Atomic write target must be an absolute path without NUL");
  }
  const tmp = tmpPathFor(target);
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let owned = false;
  try {
    const fd = fs.openSync(tmp, "wx");
    owned = true;
    let primary: unknown;
    try {
      let offset = 0;
      while (offset < bytes.byteLength) {
        const written = fs.writeSync(fd, bytes, offset, bytes.byteLength - offset, null);
        if (written <= 0) throw new Error(`Short write while persisting ${target}`);
        offset += written;
      }
      fs.fsyncSync(fd);
    } catch (error) {
      primary = error;
    }
    try {
      fs.closeSync(fd);
    } catch (error) {
      primary ??= error;
    }
    if (primary !== undefined) throw primary;
    fs.renameSync(tmp, target);
    owned = false;
  } catch (error) {
    if (owned) {
      try { fs.unlinkSync(tmp); } catch { /* Preserve the original IO error. */ }
    }
    throw error;
  }
}

/** Normalize CRLF and persist the complete UTF-8 content. */
export function atomicWriteText(target: string, content: string): void {
  writeAtomic(target, Buffer.from(content.replace(/\r\n/g, "\n"), "utf8"));
}

export function atomicWriteBytes(target: string, data: Buffer | Uint8Array): void {
  writeAtomic(target, data);
}

function nearestEntrySync(absolute: string): { absolute: string; stat: fs.Stats } {
  let candidate = absolute;
  while (true) {
    try {
      return { absolute: candidate, stat: fs.lstatSync(candidate) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
}

function realContainmentSync(root: string, target: string): void {
  const rootEntry = nearestEntrySync(root);
  const rootReal = fs.realpathSync.native(rootEntry.absolute);
  if (!fs.statSync(rootEntry.absolute).isDirectory()) {
    throw new Error(`Project root has a non-directory ancestor: ${root}`);
  }
  if (pathIdentity(rootEntry.absolute) !== pathIdentity(root)) return;
  const targetEntry = nearestEntrySync(target);
  const targetReal = fs.realpathSync.native(targetEntry.absolute);
  if (!isContainedAbsolute(rootReal, targetReal, true)) {
    throw new PathOutsideProjectError(root, target);
  }
}

/** Guard lexical containment and the nearest existing real path. */
export function ensureWithin(projectRoot: string, target: string): string {
  if (
    typeof projectRoot !== "string" || typeof target !== "string" ||
    projectRoot.includes("\0") || target.includes("\0") || !path.isAbsolute(projectRoot)
  ) {
    throw new PathOutsideProjectError(projectRoot, target);
  }
  const root = path.normalize(projectRoot);
  const absolute = path.resolve(root, target);
  if (!isContainedAbsolute(root, absolute, false)) throw new PathOutsideProjectError(root, target);
  realContainmentSync(root, absolute);
  return absolute;
}

export function toPosixRel(root: string, target: string): string {
  return path.relative(root, ensureWithin(root, target)).replace(/\\/g, "/");
}

export function stripMdExt(relativePath: string): string {
  return relativePath.endsWith(".md") ? relativePath.slice(0, -3) : relativePath;
}

async function nearestEntry(absolute: string): Promise<{ absolute: string; stat: fs.Stats }> {
  let candidate = absolute;
  while (true) {
    try {
      return { absolute: candidate, stat: await fs.promises.lstat(candidate) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
}

/** Check the selected path once; missing files and broken paths stay distinct. */
async function readablePathExists(root: string, target: string): Promise<boolean> {
  const rootEntry = await nearestEntry(root);
  const rootReal = await fs.promises.realpath(rootEntry.absolute);
  if (!(await fs.promises.stat(rootEntry.absolute)).isDirectory()) {
    throw new Error(`Scope root has a non-directory ancestor: ${root}`);
  }
  if (pathIdentity(rootEntry.absolute) !== pathIdentity(root)) return false;
  const targetEntry = await nearestEntry(target);
  const targetReal = await fs.promises.realpath(targetEntry.absolute);
  if (!isContainedAbsolute(rootReal, targetReal, true)) throw new PathOutsideProjectError(root, target);
  const exists = pathIdentity(targetEntry.absolute) === pathIdentity(target);
  const stat = targetEntry.stat.isSymbolicLink()
    ? await fs.promises.stat(targetEntry.absolute)
    : targetEntry.stat;
  if (exists ? !stat.isFile() : !stat.isDirectory()) {
    throw new Error(`Path is not a regular file or has a non-directory ancestor: ${target}`);
  }
  return exists;
}

export async function readBytes(input: {
  scope: PathScope;
  path: Protocol.ProjectPath;
}): Protocol.AsyncResult<FileState> {
  if (!hasExactKeys(input, ["scope", "path"])) {
    return failure("USAGE_ERROR", "readBytes requires scope and path", { field: "input" });
  }
  const normalized = normalizePath({ scope: input.scope, path: input.path });
  if (!normalized.ok) return normalized;
  try {
    if (!await readablePathExists(path.normalize(input.scope.root), normalized.data.absolute)) {
      return success({ state: "absent" });
    }
    const bytes = await fs.promises.readFile(normalized.data.absolute);
    return success({ state: "loaded", bytes: new Uint8Array(bytes), sha256: hashBytes(bytes) });
  } catch (error) {
    if (error instanceof PathOutsideProjectError) {
      return failure("INVALID_PATH", error.message, { file: normalized.data.relative });
    }
    return success({
      state: "unreadable",
      issue: fileIssue("READ_FAILED", `Unable to read ${normalized.data.relative}: ${asErrorMessage(error)}`,
        normalized.data.relative),
    });
  }
}

function hashBytes(bytes: Uint8Array): Protocol.Sha256 {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function serializeCanonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(serializeCanonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) =>
    `${JSON.stringify(key)}:${serializeCanonicalJson(value[key] as JsonValue)}`).join(",")}}`;
}

function canonicalHash(value: JsonValue): Protocol.Sha256 {
  return hashBytes(Buffer.from(serializeCanonicalJson(value), "utf8"));
}

interface FileChange {
  path: string;
  absolute: string;
  identity: string;
  before: Before;
  action: "write" | "delete";
  bytes: Uint8Array | null;
  sha256: Protocol.Sha256 | null;
  afterMode?: number;
}

interface FileSet {
  scope: PathScope;
  changes: FileChange[];
  fingerprint: Protocol.Sha256;
}

function canonicalizeBefore(value: unknown, field: string): Protocol.Result<Before> {
  if (hasExactKeys(value, ["state"]) && value.state === "absent") return success({ state: "absent" });
  if (hasExactKeys(value, ["state", "sha256"]) && value.state === "loaded" &&
      typeof value.sha256 === "string" && SHA256_PATTERN.test(value.sha256)) {
    return success({ state: "loaded", sha256: value.sha256 });
  }
  return failure("USAGE_ERROR", `${field} must be an explicit absent/loaded state`, { field });
}

function canonicalizeWriteSet(value: unknown): Protocol.Result<FileSet> {
  if (!hasExactKeys(value, ["scope", "changes"])) {
    return failure("USAGE_ERROR", "writeSet must contain scope and changes", { field: "writeSet" });
  }
  if (!isRecord(value.scope) || !hasOnlyKeys(value.scope, ["root", "allowRoot", "directoryMode"])) {
    return failure("USAGE_ERROR", "writeSet.scope is invalid", { field: "writeSet.scope" });
  }
  const root = normalizeAbsolute(value.scope.root, "writeSet.scope.root");
  if (!root.ok) return root;
  if (value.scope.allowRoot !== undefined && typeof value.scope.allowRoot !== "boolean") {
    return failure("USAGE_ERROR", "writeSet.scope.allowRoot must be boolean", { field: "writeSet.scope.allowRoot" });
  }
  if (value.scope.directoryMode !== undefined && !isPermissionMode(value.scope.directoryMode)) {
    return failure("USAGE_ERROR", "writeSet.scope.directoryMode must be an integer from 0 to 0o777", {
      field: "writeSet.scope.directoryMode",
    });
  }
  if (!Array.isArray(value.changes)) {
    return failure("USAGE_ERROR", "writeSet.changes must be a finite array", { field: "writeSet.changes" });
  }
  const scope: PathScope = {
    root: root.data.absolute,
    allowRoot: value.scope.allowRoot === true,
    ...(value.scope.directoryMode === undefined ? {} : { directoryMode: value.scope.directoryMode }),
  };
  const changes: FileChange[] = [];
  const identities = new Set<string>();
  for (let index = 0; index < value.changes.length; index += 1) {
    const candidate: unknown = value.changes[index];
    const field = `writeSet.changes[${index}]`;
    if (!isRecord(candidate)) return failure("USAGE_ERROR", `${field} is invalid`, { field });
    const isWrite = candidate.action === "write";
    const hasAfterMode = Object.prototype.hasOwnProperty.call(candidate, "afterMode");
    if ((candidate.action !== "write" && candidate.action !== "delete") || !hasExactKeys(candidate,
      isWrite ? ["path", "before", "action", "bytes", ...(hasAfterMode ? ["afterMode"] : [])]
        : ["path", "before", "action"])) {
      return failure("USAGE_ERROR", `${field} has invalid action fields`, { field });
    }
    if (typeof candidate.path !== "string" || candidate.path.length === 0 || /[*?]/.test(candidate.path)) {
      return failure("INVALID_PATH", `${field}.path must be a concrete file path`, { field: `${field}.path` });
    }
    const normalized = normalizePath({ scope, path: candidate.path });
    if (!normalized.ok) return normalized;
    if (normalized.data.relative === "" || identities.has(normalized.data.identity)) {
      return failure("INVALID_PATH", `duplicate or root write target: ${candidate.path}`, { field: `${field}.path` });
    }
    const before = canonicalizeBefore(candidate.before, `${field}.before`);
    if (!before.ok) return before;
    if (isWrite && (!(candidate.bytes instanceof Uint8Array) ||
      (hasAfterMode && !isPermissionMode(candidate.afterMode)))) {
      return failure("USAGE_ERROR", `${field} requires bytes and an optional valid afterMode`, { field });
    }
    identities.add(normalized.data.identity);
    const bytes = isWrite ? new Uint8Array(candidate.bytes as Uint8Array) : null;
    changes.push({
      path: normalized.data.relative,
      absolute: normalized.data.absolute,
      identity: normalized.data.identity,
      before: before.data,
      action: isWrite ? "write" : "delete",
      bytes,
      sha256: bytes === null ? null : hashBytes(bytes),
      ...(isWrite && hasAfterMode ? { afterMode: candidate.afterMode as number } : {}),
    });
  }
  changes.sort((left, right) => left.identity < right.identity ? -1 : left.identity > right.identity ? 1 : 0);
  for (const change of changes) {
    let parent = path.dirname(change.absolute);
    while (isContainedAbsolute(scope.root, parent, false)) {
      if (identities.has(pathIdentity(parent))) {
        return failure("INVALID_PATH", `write targets overlap at ${change.path}`, { field: "writeSet.changes" });
      }
      parent = path.dirname(parent);
    }
  }
  const projection: JsonValue = {
    scope: { root: scope.root, allowRoot: scope.allowRoot === true,
      ...(scope.directoryMode === undefined ? {} : { directoryMode: scope.directoryMode }) },
    changes: changes.map((change) => ({
      path: change.path,
      before: { ...change.before },
      action: change.action,
      ...(change.bytes === null ? {} : { bytes: { $bytes: { sha256: change.sha256, length: change.bytes.byteLength } } }),
      ...(change.afterMode === undefined ? {} : { afterMode: change.afterMode }),
    })),
  };
  return success({ scope, changes, fingerprint: canonicalHash(projection) });
}

export function describeWriteSet(input: {
  writeSet: WriteSet;
}): Protocol.Result<{ fingerprint: Protocol.Sha256; paths: Protocol.ProjectPath[] }> {
  if (!hasExactKeys(input, ["writeSet"])) return failure("USAGE_ERROR", "describeWriteSet requires writeSet", { field: "input" });
  const prepared = canonicalizeWriteSet(input.writeSet);
  return prepared.ok ? success({ fingerprint: prepared.data.fingerprint,
    paths: prepared.data.changes.map((change) => change.path) }) : prepared;
}

type FileSnapshot = { state: "absent" } | {
  state: "loaded";
  bytes: Uint8Array;
  sha256: string;
  mode: number;
};

interface Entry {
  change: FileChange;
  initial: FileSnapshot;
  missingParents: string[];
}

class FileIoError extends Error {
  constructor(readonly code: Protocol.ErrorCode, message: string, readonly file?: string) {
    super(message);
    this.name = "FileIoError";
  }
}

async function lstatOrAbsent(absolute: string): Promise<fs.Stats | null> {
  try { return await fs.promises.lstat(absolute); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function inspectEntry(scope: PathScope, change: FileChange): Promise<Entry> {
  const missingParents: string[] = [];
  let parent = scope.root;
  const relativeParent = path.relative(scope.root, path.dirname(change.absolute));
  for (const piece of relativeParent.split(path.sep).filter(Boolean)) {
    parent = path.join(parent, piece);
    const stat = await lstatOrAbsent(parent);
    if (stat === null) missingParents.push(parent);
    else if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new FileIoError("INVALID_PATH", `Path has a non-directory or link ancestor: ${change.path}`, change.path);
    }
  }
  const stat = await lstatOrAbsent(change.absolute);
  let initial: FileSnapshot = { state: "absent" };
  if (stat !== null) {
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new FileIoError("INVALID_PATH", `Path is not a regular non-link file: ${change.path}`, change.path);
    }
    const bytes = await fs.promises.readFile(change.absolute);
    initial = { state: "loaded", bytes: new Uint8Array(bytes), sha256: hashBytes(bytes), mode: stat.mode & 0o7777 };
  }
  if (initial.state !== change.before.state ||
    (initial.state === "loaded" && change.before.state === "loaded" && initial.sha256 !== change.before.sha256)) {
    throw new FileIoError("STALE_INPUT", `Target is not at its requested before state: ${change.path}`, change.path);
  }
  return { change, initial, missingParents };
}

async function writeAtomicAsync(target: string, bytes: Uint8Array, mode: number | undefined,
  temporaryFiles: Set<string>): Promise<void> {
  const tmp = tmpPathFor(target);
  let handle: fs.promises.FileHandle | undefined;
  let primary: unknown;
  try {
    handle = await fs.promises.open(tmp, "wx", mode ?? 0o666);
    temporaryFiles.add(tmp);
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const written = await handle.write(buffer, offset, buffer.byteLength - offset, null);
      if (written.bytesWritten <= 0) throw new Error(`Short write while persisting ${target}`);
      offset += written.bytesWritten;
    }
    if (mode !== undefined) await handle.chmod(mode);
    await handle.sync();
  } catch (error) {
    primary = error;
  }
  if (handle !== undefined) {
    try { await handle.close(); } catch (error) { primary ??= error; }
  }
  if (primary !== undefined) throw primary;
  await fs.promises.rename(tmp, target);
  temporaryFiles.delete(tmp);
}

/** Apply one explicit finite set, retaining its original files only for this call. */
export async function commitWriteSet(input: { writeSet: WriteSet }): Protocol.AsyncResult<CommitResult> {
  if (!hasExactKeys(input, ["writeSet"])) {
    return failure("USAGE_ERROR", "commitWriteSet requires writeSet", { field: "input" });
  }
  const prepared = canonicalizeWriteSet(input.writeSet);
  if (!prepared.ok) return prepared;
  const fileSet = prepared.data;
  if (fileSet.changes.length === 0) {
    return success({ changed: [], afterFingerprint: canonicalHash([]) });
  }
  const entries: Entry[] = [];
  let currentFile: string | undefined;
  try {
    const rootStat = await fs.promises.lstat(fileSet.scope.root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return failure("INVALID_PATH", "writeSet.scope.root must be an existing non-link directory", { field: "writeSet.scope.root" });
    }
    for (const change of fileSet.changes) {
      currentFile = change.path;
      entries.push(await inspectEntry(fileSet.scope, change));
    }
  } catch (error) {
    const file = error instanceof FileIoError ? error.file : currentFile;
    return failure(error instanceof FileIoError ? error.code : "READ_FAILED", asErrorMessage(error),
      file === undefined ? {} : { file });
  }

  const changed: Entry[] = [];
  const createdDirectories: string[] = [];
  const created = new Set<string>();
  const temporaryFiles = new Set<string>();
  try {
    for (const entry of entries) {
      const { change, initial } = entry;
      currentFile = change.path;
      if (change.action === "delete") {
        if (initial.state === "absent") continue;
        await fs.promises.unlink(change.absolute);
      } else {
        if (initial.state === "loaded" && initial.sha256 === change.sha256 &&
          (change.afterMode === undefined || modeMatches(initial.mode, change.afterMode))) continue;
        for (const directory of entry.missingParents) {
          if (created.has(pathIdentity(directory))) continue;
          await fs.promises.mkdir(directory, fileSet.scope.directoryMode === undefined ? {} : { mode: 0o700 });
          created.add(pathIdentity(directory));
          createdDirectories.push(directory);
        }
        await writeAtomicAsync(change.absolute, change.bytes!, change.afterMode ??
          (initial.state === "loaded" ? initial.mode : undefined), temporaryFiles);
      }
      changed.push(entry);
    }
    if (fileSet.scope.directoryMode !== undefined) {
      for (const directory of [...createdDirectories].reverse()) {
        currentFile = path.relative(fileSet.scope.root, directory).replace(/\\/g, "/");
        await fs.promises.chmod(directory, fileSet.scope.directoryMode);
      }
    }
    return success({
      changed: changed.map((entry) => entry.change.path),
      afterFingerprint: canonicalHash(entries.map(({ change }) => change.action === "delete"
        ? { path: change.path, state: "absent" }
        : { path: change.path, state: "loaded", sha256: change.sha256 })),
    });
  } catch (error) {
    const primary = fileIssue("WRITE_FAILED", `Unable to write ${currentFile ?? "write set"}: ${asErrorMessage(error)}`, currentFile);
    const issues: Protocol.Issue[] = [primary];
    let incomplete = false;
    if (fileSet.scope.directoryMode !== undefined) {
      for (const directory of createdDirectories) {
        try { await fs.promises.chmod(directory, 0o700); }
        catch (restoreError) {
          issues.push(fileIssue("DIRECTORY_RESTORE_FAILED", asErrorMessage(restoreError),
            path.relative(fileSet.scope.root, directory).replace(/\\/g, "/")));
        }
      }
    }
    for (const { change, initial } of [...changed].reverse()) {
      try {
        if (initial.state === "loaded") await writeAtomicAsync(change.absolute, initial.bytes, initial.mode, temporaryFiles);
        else await fs.promises.unlink(change.absolute);
      } catch (restoreError) {
        incomplete = true;
        issues.push(fileIssue("FILE_RESTORE_FAILED", asErrorMessage(restoreError), change.path));
      }
    }
    for (const temporary of temporaryFiles) {
      try { await fs.promises.unlink(temporary); }
      catch (cleanupError) {
        incomplete = true;
        issues.push(fileIssue("TEMP_REMOVE_FAILED", asErrorMessage(cleanupError),
          path.relative(fileSet.scope.root, temporary).replace(/\\/g, "/")));
      }
    }
    for (const directory of [...createdDirectories].reverse()) {
      try { await fs.promises.rmdir(directory); }
      catch (cleanupError) {
        incomplete = true;
        issues.push(fileIssue("DIRECTORY_REMOVE_FAILED", asErrorMessage(cleanupError),
          path.relative(fileSet.scope.root, directory).replace(/\\/g, "/")));
      }
    }
    return failure("WRITE_FAILED", primary.message, {
      issues,
      effect: incomplete ? "partial" : changed.length > 0 || createdDirectories.length > 0 ? "rolled-back" : "none",
    });
  }
}
