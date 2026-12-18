/**
 * [TDD]-repository_history - explicit version repository boundaries.
 *
 * Version confirmation, merge, explicit revert, and cross-version checkout verification use these operations.
 * Before states live in this call and cover its files and Git index only.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { VersionMetaSchema, type VersionMeta } from "../doc-model/schemas.js";
import { atomicWriteBytes, ensureWithin, normalizePath, readBytes } from "../foundation/io.js";
import { decodeRecord } from "../foundation/yaml.js";
import { inspectRepository } from "../git/credentials.js";
import { runGitSync } from "../git/runner.js";
import type { RepositoryState } from "../git/types.js";
import type * as Protocol from "../protocol/types.js";

const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const VERSION_PATTERN = /^v\d+\.\d+$/u;
const CANONICAL_VERSION_PATTERN = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const EVIDENCE_KINDS = ["review", "generation", "acceptance"] as const;
const EVIDENCE_BLOB_BATCH_BYTES = 24 * 1024 * 1024;

type RepositoryName = "docs" | "host";
type Effect = "none" | "rolled-back" | "partial";
type AvailableRepository = Extract<RepositoryState, { available: true }>;
type FileBefore = { state: "absent" } | { state: "loaded"; bytes: Uint8Array; mode: number };

export interface Binding {
  version: Protocol.VersionId;
  docsCommit: string;
  hostCommit: string | null;
  /** Current versions use vx.x; legacy restore retains its saved tag/ref or SHA. */
  docsAnchor: string;
}

export interface BindArtifactCommitInput {
  project: Protocol.ProjectContext;
  paths: Protocol.ProjectPath[];
  message: string;
}

export interface CommitSpecificationCheckpointInput {
  project: Protocol.ProjectContext;
  docsPaths: Protocol.ProjectPath[];
  binding: { hostCommit: string | null };
  message: string;
  version: Protocol.VersionId;
  metadataPath: Protocol.ProjectPath;
  historicalEvidence?: Protocol.VersionId[];
}

export interface RestoreRepositoriesInput {
  project: Protocol.ProjectContext;
  target: Binding;
  scope: "both" | "docs" | "host";
  paths: Protocol.ProjectPath[];
}

export interface RestoreResult {
  restored: RepositoryName[];
  /** The selected version binding; restored identifies the sides switched. */
  binding: Binding;
  files: Protocol.ProjectPath[];
}

interface Repository {
  name: RepositoryName;
  cwd: string;
  state: AvailableRepository;
  ref: string;
  indexPath: string;
  index: FileBefore;
}

interface CommitCandidate {
  commit: string | null;
  paths: string[];
  files: string[];
  created: boolean;
  entries: TreeLeaf[];
}

interface TreeLeaf {
  path: string;
  mode: string;
  type: "blob" | "commit";
  oid: string;
}

interface EvidenceFile extends TreeLeaf {
  size: number;
  workMode: number;
}

interface EvidenceRemoval {
  directory: string;
  reference: string;
  metadata: TreeLeaf;
  bytes: Buffer;
  files: EvidenceFile[];
  directories: { path: string; mode: number }[];
  filesRemoved: number;
  directoriesRemoved: number;
  referenceCreated: boolean;
}

type GitTreeEntry = Omit<TreeLeaf, "type"> & { type: TreeLeaf["type"] | "tree" };

interface RestoreSide {
  repository: Repository;
  commit: string;
  paths: string[];
  targetFiles: string[];
  originals: Map<string, FileBefore>;
  missingDirectories: string[];
  entries: TreeLeaf[];
  refAttempted: boolean;
}

class RepositoryError extends Error {
  constructor(readonly result: Protocol.Failure) {
    super(result.error);
  }
}

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure(code: Protocol.ErrorCode, error: string, options: {
  file?: string;
  field?: string;
  issues?: Protocol.Issue[];
  effect?: Effect;
} = {}): Protocol.Failure {
  return { ok: false, code, error, details: {
    issues: options.issues ?? [{ code, message: error, severity: "block",
      ...(options.file === undefined ? {} : { file: options.file }),
      ...(options.field === undefined ? {} : { field: options.field }) }],
    retryable: false,
    effect: options.effect ?? "none",
  } };
}

function reject(code: Protocol.ErrorCode, error: string, options: {
  file?: string; field?: string;
} = {}): never {
  throw new RepositoryError(failure(code, error, options));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failureOf(error: unknown): Protocol.Failure {
  if (!(error instanceof RepositoryError)) return failure("WRITE_FAILED", messageOf(error));
  const result = error.result;
  return { ok: false, code: result.code, error: result.error,
    ...(result.details === undefined ? {} : { details: {
      issues: result.details.issues, retryable: result.details.retryable, effect: result.details.effect,
    } }) };
}

function take<T>(result: Protocol.Result<T>): T {
  if (!result.ok) throw new RepositoryError(result);
  return result.data;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]";
}

function exact(value: unknown, keys: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  return record(value) && keys.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => keys.includes(key) || optional.includes(key));
}

function identity(...segments: string[]): string {
  const normalized = path.resolve(...segments);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function samePath(left: string, right: string): boolean {
  return identity(left) === identity(right);
}

function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && !path.isAbsolute(relative) && relative !== ".." &&
    !relative.startsWith(`..${path.sep}`);
}

function canonicalProject(value: unknown): Protocol.ProjectContext {
  if (!exact(value, ["cwd", "docsRoot", "metaRoot"])) {
    reject("USAGE_ERROR", "project must contain cwd, docsRoot, and metaRoot", { field: "project" });
  }
  for (const key of ["cwd", "docsRoot", "metaRoot"] as const) {
    if (typeof value[key] !== "string" || value[key].length === 0 ||
      value[key].includes("\0") || !path.isAbsolute(value[key])) {
      reject("INVALID_PATH", `project.${key} must be an absolute path`, { field: `project.${key}` });
    }
  }
  const project = { cwd: path.normalize(value.cwd as string),
    docsRoot: path.normalize(value.docsRoot as string), metaRoot: path.normalize(value.metaRoot as string) };
  const docsCwd = path.dirname(project.docsRoot);
  if (!samePath(docsCwd, path.dirname(project.metaRoot)) || samePath(project.docsRoot, project.metaRoot)) {
    reject("PROJECT_NOT_READY", "docsRoot and metaRoot must be distinct children of one document repository");
  }
  if (!within(project.cwd, docsCwd)) {
    reject("INVALID_PATH", "document repository must be inside project.cwd", { field: "project.docsRoot" });
  }
  return project;
}

function canonicalPaths(root: string, values: unknown, field: string): string[] {
  if (!Array.isArray(values)) reject("USAGE_ERROR", `${field} must be an array`, { field });
  if (Object.keys(values).some((key) => !/^(?:0|[1-9]\d*)$/u.test(key) || Number(key) >= values.length)) {
    reject("USAGE_ERROR", `${field} must be a dense array without extra fields`, { field });
  }
  const output: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < values.length; index++) {
    if (!Object.hasOwn(values, index)) {
      reject("USAGE_ERROR", `${field} must be a dense array without extra fields`, { field });
    }
    const value: unknown = values[index];
    if (typeof value !== "string" || value.length === 0 || value.includes("\0") ||
      path.isAbsolute(value) || /^[A-Za-z]:/u.test(value) || /[*?]/u.test(value)) {
      reject("INVALID_PATH", `${field}[${index}] must be a concrete relative file path`, { field: `${field}[${index}]` });
    }
    const normalized = take(normalizePath({ scope: { root }, path: value }));
    if (normalized.relative === "" || normalized.relative.split("/").some((part) => part.toLowerCase() === ".git") ||
      seen.has(normalized.identity)) {
      reject("INVALID_PATH", `${field}[${index}] is duplicated or identifies repository metadata`, { field: `${field}[${index}]` });
    }
    seen.add(normalized.identity);
    output.push(normalized.relative);
  }
  return output.sort();
}

function splitPaths(project: Protocol.ProjectContext, values: unknown): {
  paths: string[]; host: string[]; docs: string[];
} {
  const paths = canonicalPaths(project.cwd, values, "paths");
  const docsCwd = path.dirname(project.docsRoot);
  const host: string[] = [];
  const docs: string[] = [];
  for (const relative of paths) {
    const absolute = path.resolve(project.cwd, relative);
    if (samePath(absolute, docsCwd)) reject("INVALID_PATH", "paths may not select the document repository directory");
    if (within(docsCwd, absolute)) docs.push(path.relative(docsCwd, absolute).replace(/\\/gu, "/"));
    else host.push(relative);
  }
  return { paths, host, docs };
}

function canonicalMessage(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    reject("USAGE_ERROR", "message must be non-empty text without NUL", { field: "message" });
  }
  return value.endsWith("\n") ? value : `${value}\n`;
}

function canonicalBinding(value: unknown): Binding {
  if (!exact(value, ["version", "docsCommit", "hostCommit", "docsAnchor"]) ||
    typeof value.version !== "string" || !VERSION_PATTERN.test(value.version) ||
    typeof value.docsCommit !== "string" || !OBJECT_ID_PATTERN.test(value.docsCommit) ||
    (value.hostCommit !== null && (typeof value.hostCommit !== "string" || !OBJECT_ID_PATTERN.test(value.hostCommit))) ||
    typeof value.docsAnchor !== "string" || !validDocumentAnchor(value.docsAnchor)) {
    reject("USAGE_ERROR", "target must contain a complete version binding and a safe saved document anchor", { field: "target" });
  }
  return { version: value.version, docsCommit: value.docsCommit,
    hostCommit: value.hostCommit as string | null, docsAnchor: value.docsAnchor as string };
}

function validDocumentAnchor(value: string): boolean {
  if (OBJECT_ID_PATTERN.test(value)) return true;
  const name = value.startsWith("refs/") ? value.slice("refs/".length) : value;
  return name.length > 0 && name !== "HEAD" && name !== "@" && !name.startsWith("-") &&
    !/[\u0000-\u0020\u007f~^:?*\[\\]/u.test(name) && !name.includes("@{") &&
    name.split("/").every((part) => part !== "" && !part.startsWith(".") &&
      !part.endsWith(".") && !part.endsWith(".lock") && !part.includes(".."));
}

function documentRef(anchor: string): string {
  return anchor.startsWith("refs/") ? anchor : `refs/tags/${anchor}`;
}

function git(cwd: string, args: readonly string[], options: {
  input?: string; accepted?: readonly number[]; indexFile?: string; boundObjects?: boolean; localObjects?: boolean;
} = {}): { status: number; stdout: string } {
  const config = [`core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`];
  if (options.indexFile !== undefined) config.push("core.splitIndex=false");
  const globalOptions = options.boundObjects || options.localObjects
    ? ["--literal-pathspecs", "--no-replace-objects"] : ["--literal-pathspecs"];
  const result = runGitSync(cwd, [...globalOptions, ...args], {
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0",
      ...(options.localObjects ? { GIT_ALLOW_PROTOCOL: "" } : {}) },
    config,
    timeoutMs: 120_000,
    ...(options.input === undefined ? {} : { input: options.input }),
    ...(options.indexFile === undefined ? {} : { indexFile: options.indexFile }),
  });
  if (result.error !== undefined || result.signal !== null || result.status === null ||
    !(options.accepted ?? [0]).includes(result.status)) {
    reject("GIT_FAILED", `git ${args[0] ?? "command"} failed: ${result.stderr.trim() ||
      result.error?.message || `exit ${result.status ?? "unknown"}`}`, { file: cwd });
  }
  return { status: result.status, stdout: result.stdout };
}

function gitLine(cwd: string, args: readonly string[], options: {
  input?: string; indexFile?: string; localObjects?: boolean;
} = {}): string {
  const line = git(cwd, args, options).stdout.replace(/\r?\n$/u, "");
  if (line.length === 0 || /[\r\n\0]/u.test(line)) reject("GIT_FAILED", `git ${args[0]} returned an invalid value`, { file: cwd });
  return line;
}

function objectId(value: string, field: string): string {
  if (!OBJECT_ID_PATTERN.test(value)) reject("GIT_FAILED", `${field} is not a full Git object ID`);
  return value;
}

function nulPaths(stdout: string): string[] {
  if (stdout === "") return [];
  const values = stdout.split("\0");
  if (values.pop() !== "") reject("GIT_FAILED", "Git path output did not end with NUL");
  return values;
}

async function readIndex(absolute: string): Promise<FileBefore> {
  try {
    const stat = await fs.promises.lstat(absolute);
    if (!stat.isFile() || stat.isSymbolicLink()) reject("SOURCE_INVALID", "Git index is not a regular file", { file: absolute });
    return { state: "loaded", bytes: new Uint8Array(await fs.promises.readFile(absolute)), mode: stat.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
    if (error instanceof RepositoryError) throw error;
    reject("READ_FAILED", `Unable to read Git index: ${messageOf(error)}`, { file: absolute });
  }
}

async function repository(name: RepositoryName, cwd: string): Promise<Repository | null> {
  const state = take(await inspectRepository({ cwd }));
  if (!state.available) return null;
  const root = gitLine(cwd, ["rev-parse", "--show-toplevel"]);
  if (!samePath(root, cwd)) {
    if (name === "host") return null;
    reject("PROJECT_NOT_READY", "document repository must be an independent Git root", { file: cwd });
  }
  if (state.head !== null) objectId(state.head, "repository HEAD");
  const indexPath = path.resolve(cwd, gitLine(cwd, ["rev-parse", "--git-path", "index"]));
  return { name, cwd, state, ref: state.branch === null ? "HEAD" : `refs/heads/${state.branch}`,
    indexPath, index: await readIndex(indexPath) };
}

async function inspectRepositoryFile(cwd: string, relative: string,
  options: { checkReadable?: boolean } = {}): Promise<{ absolute: string; mode: number } | null> {
  let absolute: string;
  try { absolute = ensureWithin(cwd, relative); }
  catch (error) { reject("INVALID_PATH", messageOf(error), { file: relative }); }
  try {
    const stat = await fs.promises.lstat(absolute);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      reject("REVERT_PRECHECK_FAILED", `Repository path is not a regular file: ${relative}`, { file: relative });
    }
    if (options.checkReadable) {
      // Check read permission without opening the file before Git stages the batch.
      await fs.promises.access(absolute, fs.constants.R_OK);
    }
    return { absolute, mode: stat.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (error instanceof RepositoryError) throw error;
    reject("READ_FAILED", `Unable to read repository file: ${messageOf(error)}`, { file: relative });
  }
}

async function fileBefore(cwd: string, relative: string): Promise<FileBefore> {
  const file = await inspectRepositoryFile(cwd, relative);
  if (file === null) return { state: "absent" };
  try {
    return { state: "loaded", bytes: new Uint8Array(await fs.promises.readFile(file.absolute)), mode: file.mode };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
    reject("READ_FAILED", `Unable to read repository file: ${messageOf(error)}`, { file: relative });
  }
}

function readPathRecords(cwd: string, args: string[], paths: readonly string[]): string[] {
  const rows = new Set<string>();
  const pathspecBudget = 8_000;
  let batch: string[] = [];
  let batchCost = 0;
  const readBatch = (): void => {
    for (const row of nulPaths(git(cwd, [...args, "--", ...batch]).stdout)) rows.add(row);
    batch = [];
    batchCost = 0;
  };
  for (const relative of paths) {
    // Reserve space for quoting, escaping, and the argument separator.
    const cost = Math.max(Buffer.byteLength(relative, "utf8"), relative.length) * 2 + 3;
    if (batch.length > 0 && batchCost + cost > pathspecBudget) readBatch();
    batch.push(relative);
    batchCost += cost;
  }
  if (batch.length > 0) readBatch();
  return [...rows];
}

function readTree(cwd: string, commit: string | null, paths?: readonly string[], localObjects = false): TreeLeaf[] {
  if (commit === null) return [];
  const args = ["ls-tree", "-r", "-z", "--full-tree", commit];
  const rows = paths === undefined ? nulPaths(git(cwd, args, { localObjects }).stdout) : readPathRecords(cwd, args, paths);
  return rows.map((row) => {
    const entry = /^([0-7]{6}) (blob|commit) ([0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]+)$/u.exec(row);
    if (entry === null) reject("GIT_FAILED", "Git tree listing is malformed");
    return { mode: entry[1]!, type: entry[2] as "blob" | "commit", oid: entry[3]!, path: entry[4]! };
  });
}

function relativeIdentity(relative: string): string {
  return process.platform === "win32" ? relative.toLowerCase() : relative;
}

function sameEntry(left: TreeLeaf | undefined, right: TreeLeaf | undefined): boolean {
  return left?.oid === right?.oid && left?.mode === right?.mode && left?.type === right?.type;
}

function regularEntry(entry: TreeLeaf): boolean {
  return entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755");
}

function readSelectedIndex(repository: Repository, paths: readonly string[]): Map<string, TreeLeaf> {
  const selected = new Map(paths.map((relative) => [relativeIdentity(relative), relative]));
  const entries = new Map<string, TreeLeaf>();
  for (const row of readPathRecords(repository.cwd, ["ls-files", "--stage", "-z"], paths)) {
    const match = /^([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-3])\t([\s\S]+)$/u.exec(row);
    if (match === null) reject("GIT_FAILED", "Git index listing is malformed", { file: repository.cwd });
    const mode = match[1]!;
    const oid = match[2]!;
    const stage = match[3]!;
    const relative = match[4]!;
    const key = relativeIdentity(relative);
    const approved = selected.get(key);
    if (approved === undefined) {
      reject("REVERT_PRECHECK_FAILED", "Selected path would change a directory in the index", { file: relative });
    }
    if (stage !== "0" || entries.has(key)) {
      reject("REVERT_PRECHECK_FAILED", "Selected path has unresolved or ambiguous index entries", { file: approved });
    }
    if (mode === "160000") {
      reject("REVERT_PRECHECK_FAILED", "Selected path identifies a nested repository", { file: approved });
    }
    entries.set(key, { path: relative, mode, type: "blob", oid });
  }
  return entries;
}

function readStagedChanges(repository: Repository, paths: string[], localObjects: boolean): Map<string, TreeLeaf | undefined> {
  const changes = new Map<string, TreeLeaf | undefined>();
  if (repository.state.staged.length === 0) return changes;
  const selected = new Map(paths.map((relative) => [relativeIdentity(relative), relative]));
  // A single staged diff covers removals and both names of renames, including on an unborn branch.
  const rows = nulPaths(git(repository.cwd, ["diff", "--cached", "--raw", "--no-abbrev", "--no-renames",
    "--ita-invisible-in-index", "-z"], { localObjects }).stdout);
  if (rows.length % 2 !== 0) reject("GIT_FAILED", "Git staged diff is malformed", { file: repository.cwd });
  for (let offset = 0; offset < rows.length; offset += 2) {
    const relative = rows[offset + 1]!;
    const key = relativeIdentity(relative);
    const approved = selected.get(key);
    if (approved === undefined) continue;
    const match = /^:[0-7]{6} ([0-7]{6}) (?:[0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) ([ADMTU])$/u.exec(rows[offset]!);
    if (match === null) reject("GIT_FAILED", "Git staged diff is malformed", { file: approved });
    const mode = match[1]!;
    if (match[3] === "U" || changes.has(key)) {
      reject("REVERT_PRECHECK_FAILED", "Selected path has unresolved or ambiguous index entries", { file: approved });
    }
    if (mode === "160000") {
      reject("REVERT_PRECHECK_FAILED", "Selected path identifies a nested repository", { file: approved });
    }
    changes.set(key, mode === "000000" ? undefined : { path: relative, mode, type: "blob", oid: match[2]! });
  }
  return changes;
}

function rejectIndependentStaging(relative: string): never {
  reject("REVERT_PRECHECK_FAILED", "Selected path has independent staged content: " + relative, { file: relative });
}

function* pathAncestors(value: string): Iterable<string> {
  for (let parent = path.dirname(value); parent !== value; parent = path.dirname(value)) {
    yield parent;
    value = parent;
  }
}

function checkOutsidePaths(repository: Repository, paths: string[]): void {
  if (paths.length === 0) return;
  const selected = new Map(paths.map((relative) => [identity(repository.cwd, relative), relative]));
  const { staged, modified, untracked } = repository.state;
  const outside = new Set<string>();
  const outsideAncestors = new Set<string>();
  for (const relative of new Set([...staged, ...modified, ...untracked])) {
    const normalized = identity(repository.cwd, relative);
    if (selected.has(normalized) || outside.has(normalized)) continue;
    outside.add(normalized);
    for (const parent of pathAncestors(normalized)) {
      if (outsideAncestors.has(parent)) break;
      outsideAncestors.add(parent);
    }
  }

  if (outside.size === 0) return;
  for (const [normalized, relative] of selected) {
    let conflict = outsideAncestors.has(normalized);
    if (!conflict) {
      for (const parent of pathAncestors(normalized)) {
        if (!outside.has(parent)) continue;
        conflict = true;
        break;
      }
    }
    if (conflict) {
      reject("REVERT_PRECHECK_FAILED", `Selected path conflicts with an unselected user path: ${relative}`, { file: relative });
    }
  }
}

/** Replace just the selected index entries; other staged blobs remain intact. */
function installSelectedIndex(repository: Repository, paths: string[], entries: TreeLeaf[]): void {
  if (paths.length === 0) return;
  const length = entries[0]?.oid.length ?? repository.state.head?.length ??
    (gitLine(repository.cwd, ["rev-parse", "--show-object-format"]) === "sha256" ? 64 : 40);
  const rows = paths.map((relative) => `0 ${"0".repeat(length)}\t${relative}\0`);
  for (const leaf of entries) rows.push(`${leaf.mode} ${leaf.oid}\t${leaf.path}\0`);
  git(repository.cwd, ["update-index", "-z", "--index-info"], { input: rows.join("") });
}

function commitTree(repository: Repository, tree: string, message: string, localObjects: boolean): string {
  return objectId(gitLine(repository.cwd,
    ["commit-tree", tree, ...(repository.state.head === null ? [] : ["-p", repository.state.head]), "-F", "-"],
    { input: message, localObjects }), "created commit");
}

async function writeCandidateTree(repository: Repository, paths: string[], localObjects: boolean): Promise<string> {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ait-commit-index-"));
  const indexFile = path.join(directory, "index");
  let preparationError: unknown;
  try {
    const head = repository.state.head;
    git(repository.cwd, ["read-tree", head ?? "--empty"], { indexFile, localObjects });
    git(repository.cwd, ["add", "-A", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"], {
      indexFile, localObjects, input: `${paths.join("\0")}\0`,
    });
    return objectId(gitLine(repository.cwd, ["write-tree"], { indexFile, localObjects }), "created tree");
  } catch (error) {
    preparationError = error;
    throw error;
  } finally {
    try {
      await fs.promises.rm(indexFile, { force: true });
      await fs.promises.rm(`${indexFile}.lock`, { force: true });
      await fs.promises.rmdir(directory);
    } catch (cleanupError) {
      if (preparationError === undefined) {
        throw new RepositoryError(failure("WRITE_FAILED", messageOf(cleanupError), { file: indexFile, effect: "partial" }));
      }
      throw new RepositoryError(failedAfter(preparationError, issuesOf(cleanupError, indexFile), false));
    }
  }
}

async function prepareCommit(repository: Repository, paths: string[], message: string, localObjects = false): Promise<CommitCandidate> {
  const head = repository.state.head;
  const unchanged: CommitCandidate = { commit: head, paths: [], files: [], created: false, entries: [] };
  if (paths.length === 0) return unchanged;
  checkOutsidePaths(repository, paths);
  const before = new Map(readTree(repository.cwd, head, undefined, localObjects).map((leaf) => [relativeIdentity(leaf.path), leaf]));
  const trackedDirectories = new Set<string>();
  for (const relative of before.keys()) {
    let parent = path.posix.dirname(relative);
    while (parent !== "." && !trackedDirectories.has(parent)) {
      trackedDirectories.add(parent);
      parent = path.posix.dirname(parent);
    }
  }

  const parents = new Map<string, boolean>();
  const batch = new Map<string, { path: string; present: boolean }>();
  for (const relative of paths) {
    const key = relativeIdentity(relative);
    if (trackedDirectories.has(key)) {
      reject("REVERT_PRECHECK_FAILED", "Selected path is a tracked directory: " + relative, { file: relative });
    }
    for (let parent = path.posix.dirname(key); parent !== "."; parent = path.posix.dirname(parent)) {
      const ancestor = before.get(parent);
      if (ancestor?.type === "commit") {
        reject("REVERT_PRECHECK_FAILED", "Selected path enters a nested repository: " + relative, { file: relative });
      }
      if (ancestor !== undefined) reject("INVALID_PATH", "File/directory conflict: " + relative, { file: relative });
    }
    const previous = before.get(key);
    if (previous !== undefined && !regularEntry(previous)) {
      reject("REVERT_PRECHECK_FAILED", "Selected path is not a regular tracked file: " + relative, { file: relative });
    }
    await inspectParentDirectories(repository.cwd, relative, parents);
    const file = await inspectRepositoryFile(repository.cwd, relative, { checkReadable: true });
    if (file !== null || previous !== undefined) {
      batch.set(key, { path: previous?.path ?? relative, present: file !== null });
    }
  }

  const staged = readStagedChanges(repository, paths, localObjects);
  const after = new Map<string, TreeLeaf>();
  let tree: string | null = null;
  if (batch.size > 0) {
    const batchPaths = [...batch.values()].map((entry) => entry.path);
    tree = await writeCandidateTree(repository, batchPaths, localObjects);
    for (const leaf of readTree(repository.cwd, tree, undefined, localObjects)) {
      const key = relativeIdentity(leaf.path);
      const expected = batch.get(key);
      if (expected === undefined) continue;
      if (!expected.present || !regularEntry(leaf) || after.has(key)) {
        reject("REVERT_PRECHECK_FAILED", "Candidate tree contains an unexpected path or mode: " + leaf.path, { file: leaf.path });
      }
      after.set(key, leaf);
    }
    for (const [key, expected] of batch) {
      if (expected.present && !after.has(key)) {
        reject("REVERT_PRECHECK_FAILED", "Candidate tree omitted a selected file: " + expected.path, { file: expected.path });
      }
    }
  }

  const files: string[] = [];
  const indexPaths: string[] = [];
  const entries: TreeLeaf[] = [];
  for (const relative of paths) {
    const key = relativeIdentity(relative);
    const previous = before.get(key);
    const indexed = staged.has(key) ? staged.get(key) : previous;
    const next = after.get(key);
    if (staged.has(key) && !sameEntry(indexed, next)) rejectIndependentStaging(relative);
    if (sameEntry(previous, next)) continue;
    files.push(relative);
    if (sameEntry(indexed, next) && indexed?.path === next?.path) continue;
    indexPaths.push(indexed?.path ?? previous?.path ?? next?.path ?? relative);
    if (next !== undefined) entries.push(next);
  }
  if (tree === null || files.length === 0) return unchanged;
  return { commit: commitTree(repository, tree, message, localObjects), paths: indexPaths, files, created: true, entries };
}

function updateRefs(repository: Repository, commit: string | null, tag?: string): void {
  const rows = ["start"];
  if (commit !== repository.state.head) {
    if (commit === null) reject("INTERNAL_ERROR", "A repository update cannot remove its target commit");
    rows.push(repository.state.head === null ? `create ${repository.ref} ${commit}`
      : `update ${repository.ref} ${commit} ${repository.state.head}`);
  }
  if (tag !== undefined) {
    if (!VERSION_PATTERN.test(tag) || commit === null) reject("SOURCE_INVALID", "Document tag must come from committed version metadata");
    rows.push(`create refs/tags/${tag} ${commit}`);
  }
  if (rows.length === 1) return;
  rows.push("prepare", "commit", "");
  git(repository.cwd, ["update-ref", "--stdin"], { input: rows.join("\n") });
}

function readRef(cwd: string, ref: string): string | null {
  const result = git(cwd, ["rev-parse", "--verify", "--quiet", ref], { accepted: [0, 1] });
  return result.status === 1 ? null : objectId(result.stdout.trim(), `reference ${ref}`);
}

/** Only a failed call inspects the references it may already have changed. */
function restoreRefs(repository: Repository, commit: string | null, tag?: string): void {
  const rows = ["start"];
  const current = readRef(repository.cwd, repository.ref);
  if (current !== repository.state.head) {
    if (current !== commit || commit === null) {
      reject("GIT_FAILED", "Failed reference update left an unexpected repository target", { file: repository.cwd });
    }
    rows.push(repository.state.head === null ? `delete ${repository.ref} ${current}`
      : `update ${repository.ref} ${repository.state.head} ${current}`);
  }
  if (tag !== undefined) {
    const tagged = readRef(repository.cwd, `refs/tags/${tag}`);
    if (tagged !== null) {
      if (tagged !== commit) reject("GIT_FAILED", "Failed merge left an unexpected document tag", { file: repository.cwd });
      rows.push(`delete refs/tags/${tag} ${tagged}`);
    }
  }
  if (rows.length === 1) return;
  rows.push("prepare", "commit", "");
  git(repository.cwd, ["update-ref", "--stdin"], { input: rows.join("\n") });
}

async function installIndex(repository: Repository, index: FileBefore): Promise<void> {
  if (index.state === "absent") await fs.promises.rm(repository.indexPath, { force: true });
  else {
    atomicWriteBytes(repository.indexPath, index.bytes);
    await fs.promises.chmod(repository.indexPath, index.mode);
  }
}

function issuesOf(error: unknown, file?: string): Protocol.Issue[] {
  const result = failureOf(error);
  const issues = result.details?.issues ?? [{ code: result.code, message: result.error, severity: "block" as const }];
  return file === undefined ? issues : issues.map((issue) => ({ file, ...issue }));
}

function failedAfter(error: unknown, issues: Protocol.Issue[], touched: boolean): Protocol.Failure {
  const original = failureOf(error);
  return failure(original.code, original.error, {
    issues: [...(original.details?.issues ?? issuesOf(error)), ...issues],
    effect: issues.length > 0 || original.details?.effect === "partial" ? "partial" :
      touched || original.details?.effect === "rolled-back" ? "rolled-back" : "none",
  });
}

async function applyCommit(repository: Repository, candidate: CommitCandidate, tag?: string): Promise<void> {
  if (candidate.paths.length === 0 && candidate.commit === repository.state.head && tag === undefined) return;
  let indexAttempted = false;
  let refsAttempted = false;
  try {
    // Git replaces only selected entries and preserves all unselected staging.
    if (candidate.paths.length > 0) {
      indexAttempted = true;
      installSelectedIndex(repository, candidate.paths, candidate.entries);
    }
    refsAttempted = true;
    updateRefs(repository, candidate.commit, tag);
  } catch (error) {
    const issues: Protocol.Issue[] = [];
    if (refsAttempted) {
      try { restoreRefs(repository, candidate.commit, tag); }
      catch (restoreError) { issues.push(...issuesOf(restoreError, repository.cwd)); }
    }
    if (indexAttempted) {
      try { await installIndex(repository, repository.index); }
      catch (restoreError) { issues.push(...issuesOf(restoreError, repository.indexPath)); }
    }
    throw new RepositoryError(failedAfter(error, issues, indexAttempted || refsAttempted));
  }
}

function historicalHostCandidates(metadata: VersionMeta): string[] {
  return [...new Set([metadata.revert_anchor?.code_result, metadata.code_result, metadata.code_base]
    .filter((value): value is string => typeof value === "string" && value.length > 0))];
}

function parseMetadata(bytes: Uint8Array, version: string, metadataPath: string,
  expectedHostCommit: string | null, allowLegacy = false): VersionMeta {
  const decoded = take(decodeRecord({ format: "yaml", bytes }));
  const parsed = VersionMetaSchema.safeParse(decoded.value);
  if (!parsed.success) reject("SOURCE_INVALID", `Version metadata is invalid: ${parsed.error.issues[0]?.message ?? metadataPath}`, { file: metadataPath });
  const metadata = parsed.data;
  if (metadata.version !== version || metadata.phase !== "merged" && metadata.merged_at === null) {
    reject("SOURCE_INVALID", "Target metadata must describe the selected merged version", { file: metadataPath });
  }
  if (allowLegacy && metadata.lifecycle === undefined) {
    const candidates = historicalHostCandidates(metadata);
    if (expectedHostCommit === null ? candidates.length !== 0 : !candidates.includes(expectedHostCommit)) {
      reject("SOURCE_INVALID", "Historical metadata does not contain the selected saved code binding", { file: metadataPath });
    }
    return metadata;
  }
  if (metadata.docs_commit !== null || metadata.revert_anchor?.docs_ref !== version ||
    metadata.code_result !== expectedHostCommit || metadata.revert_anchor.code_result !== expectedHostCommit) {
    reject("SOURCE_INVALID", "Merged metadata must contain the selected version, code_result, and vx.x docs_ref without a self commit", { file: metadataPath });
  }
  return metadata;
}

async function workingMetadata(cwd: string, metadataPath: string, version: string,
  hostCommit: string | null, allowLegacy = false): Promise<VersionMeta> {
  const state = take(await readBytes({ scope: { root: cwd }, path: metadataPath }));
  if (state.state === "absent") reject("SOURCE_MISSING", "Version metadata is missing", { file: metadataPath });
  if (state.state === "unreadable") throw new RepositoryError(failure("READ_FAILED", state.issue.message, { issues: [state.issue] }));
  return parseMetadata(state.bytes, version, metadataPath, hostCommit, allowLegacy);
}

function committedMetadata(cwd: string, commit: string, metadataPath: string, version: string,
  hostCommit: string | null, allowLegacy = false, localObjects = false): VersionMeta {
  const text = git(cwd, ["show", `${commit}:${metadataPath}`], { localObjects }).stdout;
  return parseMetadata(new Uint8Array(Buffer.from(text, "utf8")), version, metadataPath, hostCommit, allowLegacy);
}

function verifyHistoricalHostBinding(cwd: string, metadata: VersionMeta, expected: string | null): void {
  const candidates = historicalHostCandidates(metadata);
  if (candidates.length === 0 && expected === null) return;
  for (const candidate of candidates) {
    if (!OBJECT_ID_PATTERN.test(candidate)) continue;
    const resolved = git(cwd, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`], { accepted: [0, 1] });
    if (resolved.status !== 0) continue;
    if (objectId(resolved.stdout.trim(), "historical code commit") !== candidate) continue;
    if (expected !== candidate) reject("REVERT_PRECHECK_FAILED", "Historical code binding must use its first available saved commit");
    return;
  }
  reject("REVERT_PRECHECK_FAILED", "All saved historical code bindings are unavailable");
}

async function verifyRestoreAnchor(cwd: string, metadataPath: string, target: Binding,
  metadata: VersionMeta): Promise<void> {
  if (metadata.lifecycle !== undefined) {
    if (target.docsAnchor !== target.version) {
      reject("SOURCE_INVALID", "Current metadata requires its exact vx.x document tag");
    }
  } else if (OBJECT_ID_PATTERN.test(target.docsAnchor)) {
    if (target.docsAnchor !== target.docsCommit) reject("REVERT_PRECHECK_FAILED", "Historical document SHA must equal its selected commit");
    let registered = metadata.docs_commit === target.docsCommit || metadata.revert_anchor?.docs_ref === target.docsCommit;
    if (!registered) {
      // Legacy writers could save D only after D existed. Read that ordinary
      // historical record; never infer a missing binding from the current HEAD.
      const saved = await workingMetadata(cwd, metadataPath, target.version, target.hostCommit, true);
      registered = saved.lifecycle === undefined &&
        (saved.docs_commit === target.docsCommit || saved.revert_anchor?.docs_ref === target.docsCommit);
    }
    if (!registered) reject("REVERT_PRECHECK_FAILED", "Historical document SHA is not a saved version anchor");
    const resolved = objectId(gitLine(cwd, ["rev-parse", "--verify", `${target.docsCommit}^{commit}`]), "historical document commit");
    if (resolved !== target.docsCommit) reject("REVERT_PRECHECK_FAILED", "Historical document commit is not canonical");
    return;
  } else {
    const tag = documentRef(target.docsAnchor);
    const saved = metadata.revert_anchor?.docs_ref;
    const savedTag = saved === undefined || saved === "" || OBJECT_ID_PATTERN.test(saved) ? null
      : documentRef(saved);
    if (tag !== savedTag && tag !== `refs/tags/ait/${target.version}`) {
      const registered = await workingMetadata(cwd, metadataPath, target.version, target.hostCommit, true);
      const anchor = registered.revert_anchor?.docs_ref;
      if (registered.lifecycle !== undefined || anchor === undefined || anchor === "" ||
        OBJECT_ID_PATTERN.test(anchor) || documentRef(anchor) !== tag) {
        reject("REVERT_PRECHECK_FAILED", "Historical document reference is not its saved anchor or legacy version tag");
      }
    }
  }
  const tag = documentRef(target.docsAnchor);
  const resolved = objectId(gitLine(cwd, ["rev-parse", "--verify", `${tag}^{commit}`]), "document tag");
  if (resolved !== target.docsCommit) reject("REVERT_PRECHECK_FAILED", "Document tag does not identify the selected binding");
}

function gitBlobId(bytes: Uint8Array, oid: string): string {
  return createHash(oid.length === 40 ? "sha1" : "sha256")
    .update("blob " + bytes.byteLength + "\0").update(bytes).digest("hex");
}

function matchesCrLfCheckout(cwd: string, target: string, blob: string, bytes: Buffer): boolean {
  const checkout = bytes.toString("utf8");
  // The runner decodes Git output as UTF-8. That protocol can prove EOL
  // equivalence only for losslessly representable text.
  if (!Buffer.from(checkout).equals(bytes)) return false;
  const lf = checkout.replaceAll("\r\n", "\n");
  if (lf === checkout || lf.includes("\r") || lf.replaceAll("\n", "\r\n") !== checkout ||
    gitBlobId(Buffer.from(lf), blob) !== blob) return false;

  const eol = nulPaths(git(cwd, ["ls-files", "--cached", "--others", "--eol", "-z", "--", target]).stdout);
  if (!eol.some((row) => {
    const separator = row.indexOf("\t");
    return row.slice(separator + 1) === target && /^i\/\S* +w\/crlf +attr\//u.test(row.slice(0, separator));
  })) return false;

  const options = { boundObjects: true };
  // Inspect attributes before asking Git to apply its effective checkout EOL rules.
  const attributes = nulPaths(git(cwd, ["check-attr", "-z", "--all", "--", target], options).stdout);
  if (attributes.length % 3 !== 0) reject("GIT_FAILED", "Git attributes output is malformed", { file: target });
  for (let index = 0; index < attributes.length; index += 3) {
    const [file, name, value] = attributes.slice(index, index + 3);
    if (file !== target) reject("GIT_FAILED", "Git attributes output did not identify the requested path", { file: target });
    if (name === "working-tree-encoding" || (name === "ident" && value === "set")) return false;
    if (name === "filter") {
      // check-attr prints the same value for a disabled filter and a driver literally named "unset".
      if (value !== "unset" || git(cwd, ["config", "--get-regexp", "^filter\\.unset\\."], {
        accepted: [0, 1],
      }).status === 0) return false;
    }
  }
  const filtered = git(cwd, ["cat-file", "--filters", "--path=" + target, blob], options).stdout;
  // The normalized candidate already has the raw blob ID. The only permitted
  // conversion changes ASCII line endings, which survive the runner's UTF-8 decoding.
  return filtered === checkout;
}

/** Prove a portable checkout against the exact code commit recorded by a prior version. */
export function readBaselineArtifactCheckout(input: {
  project: Protocol.ProjectContext;
  commit: string;
  target: Protocol.ProjectPath;
  bytes: Uint8Array;
  mode: number;
}): Protocol.Result<{ matches: boolean; blob: string | null; executable: boolean | null }> {
  try {
    if (!exact(input, ["project", "commit", "target", "bytes", "mode"]) ||
      typeof input.commit !== "string" || !OBJECT_ID_PATTERN.test(input.commit) ||
      !(input.bytes instanceof Uint8Array) || !Number.isInteger(input.mode) || input.mode < 0 || input.mode > 0o177777) {
      reject("USAGE_ERROR", "A baseline checkout requires a full commit ID, bytes, and file mode");
    }
    const { cwd, docsRoot } = canonicalProject(input.project);
    const target = canonicalPaths(cwd, [input.target], "target")[0]!;
    const absolute = path.resolve(cwd, target);
    const docs = path.dirname(docsRoot);
    if (target !== input.target || (process.platform === "win32" && target.includes(":")) ||
      samePath(absolute, docs) || within(docs, absolute)) {
      reject("INVALID_PATH", "A baseline checkout requires a canonical host file path", { field: "target" });
    }
    if (!samePath(gitLine(cwd, ["rev-parse", "--show-toplevel"]), cwd)) {
      reject("PROJECT_NOT_READY", "The baseline checkout requires the host Git root", { file: cwd });
    }
    const options = { boundObjects: true };
    const commit = git(cwd, ["rev-parse", "--verify", input.commit + "^{commit}"], options).stdout.trim();
    if (commit !== input.commit) reject("SOURCE_INVALID", "The baseline code binding must name its exact commit");
    const entries = nulPaths(git(cwd, ["ls-tree", "--full-tree", "-z", commit, "--", target], options).stdout);
    const leaf = /^(100644|100755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]+)$/u.exec(entries[0] ?? "");
    if (entries.length !== 1 || leaf === null || leaf[3] !== target) {
      return success({ matches: false, blob: null, executable: null });
    }
    const blob = leaf[2]!;
    const executable = leaf[1] === "100755";
    const mismatch = success({ matches: false, blob, executable });
    try {
      let directory = cwd;
      for (const part of target.split("/").slice(0, -1)) {
        directory = path.join(directory, part);
        if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return mismatch;
      }
      if (!fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile()) return mismatch;
    } catch (error) {
      reject("READ_FAILED", "Unable to inspect the baseline checkout: " + messageOf(error), { file: target });
    }

    const filemode = git(cwd, ["config", "--bool", "--get", "core.filemode"], { accepted: [0, 1] });
    if (filemode.stdout.trim() === "false") {
      const rows = nulPaths(git(cwd, ["ls-files", "--stage", "-z", "--", target]).stdout);
      const staged = /^(100644|100755) (?:[0-9a-f]{40}|[0-9a-f]{64}) 0\t([\s\S]+)$/u.exec(rows[0] ?? "");
      if (rows.length !== 1 || staged === null || staged[2] !== target || staged[1] !== leaf[1]) return mismatch;
    } else if (Boolean(input.mode & 0o100) !== executable) {
      return mismatch;
    }

    if (git(cwd, ["cat-file", "-t", blob], options).stdout.trim() !== "blob") {
      reject("SOURCE_INVALID", "The baseline tree entry does not identify a Git blob", { file: target });
    }
    const bytes = Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength);
    const matches = gitBlobId(bytes, blob) === blob || matchesCrLfCheckout(cwd, target, blob, bytes);
    return success({ matches, blob, executable });
  } catch (error) { return failureOf(error); }
}

/** Commit only the approved host files at final version confirmation. */
export async function bindArtifactCommit(input: BindArtifactCommitInput): Protocol.AsyncResult<{
  commit: string | null; files: Protocol.ProjectPath[]; created: boolean;
}> {
  try {
    if (!exact(input, ["project", "paths", "message"])) reject("USAGE_ERROR", "bindArtifactCommit input is invalid");
    const project = canonicalProject(input.project);
    const paths = splitPaths(project, input.paths);
    const message = canonicalMessage(input.message);
    if (paths.docs.length > 0) reject("INVALID_PATH", "Artifact paths must belong to the host repository");
    const host = await repository("host", project.cwd);
    if (host === null) return success({ commit: null, files: [], created: false });
    const candidate = await prepareCommit(host, paths.host, message);
    await applyCommit(host, candidate);
    return success({ commit: candidate.commit, files: candidate.files, created: candidate.created });
  } catch (error) { return failureOf(error); }
}

function evidencePaths(version: string): { directory: string; reference: string; metadata: string } {
  const directory = `.meta/evidence/${version}`;
  return { directory, reference: `${directory}.ref.json`, metadata: `.meta/versions/${version}.yaml` };
}

function canonicalHistoricalEvidence(input: CommitSpecificationCheckpointInput, docsPaths: string[]): string[] {
  if (!Object.hasOwn(input, "historicalEvidence")) return [];
  const values: unknown = input.historicalEvidence;
  if (!Array.isArray(values) || Object.keys(values).some((key) =>
    !/^(?:0|[1-9]\d*)$/u.test(key) || Number(key) >= values.length)) {
    reject("USAGE_ERROR", "historicalEvidence must be a dense version array", { field: "historicalEvidence" });
  }
  if (values.length === 0) return [];
  const approved = new Set(docsPaths.map(relativeIdentity));
  const parents = new Set<string>();
  for (const relative of approved) {
    for (let parent = path.posix.dirname(relative); parent !== "."; parent = path.posix.dirname(parent)) {
      if (parents.has(parent)) break;
      parents.add(parent);
    }
  }
  const versions = new Set<string>();
  for (let index = 0; index < values.length; index++) {
    const value: unknown = values[index];
    if (!Object.hasOwn(values, index) || typeof value !== "string" || !CANONICAL_VERSION_PATTERN.test(value) ||
      value === input.version || versions.has(value)) {
      reject("USAGE_ERROR", "historicalEvidence must contain unique canonical versions other than the merging version",
        { field: `historicalEvidence[${index}]` });
    }
    for (const selected of Object.values(evidencePaths(value))) {
      const relative = relativeIdentity(selected);
      if (approved.has(relative) || parents.has(relative)) {
        reject("INVALID_PATH", `Historical evidence overlaps docsPaths: ${selected}`, { file: selected });
      }
      for (let parent = path.posix.dirname(relative); parent !== "."; parent = path.posix.dirname(parent)) {
        if (approved.has(parent)) reject("INVALID_PATH", `Historical evidence overlaps docsPaths: ${parent}`, { file: parent });
      }
    }
    versions.add(value);
  }
  return [...versions];
}

function evidenceTree(cwd: string, object: string, paths: readonly string[], recursive = false): Map<string, GitTreeEntry> {
  const rows = nulPaths(git(cwd, ["ls-tree", "-z", "--full-tree", ...(recursive ? ["-r", "-t"] : []),
    object, "--", ...paths], { localObjects: true }).stdout);
  const entries = new Map<string, GitTreeEntry>();
  for (const row of rows) {
    const entry = /^([0-7]{6}) (blob|commit|tree) ([0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]+)$/u.exec(row);
    if (entry === null || entries.has(entry[4]!)) reject("GIT_FAILED", "Historical tree listing is malformed");
    entries.set(entry[4]!, { mode: entry[1]!, type: entry[2] as GitTreeEntry["type"], oid: entry[3]!, path: entry[4]! });
  }
  return entries;
}

function checkEvidenceIndex(cwd: string, paths: string[], expected: Map<string, TreeLeaf>): void {
  const entries = nulPaths(git(cwd, ["ls-files", "-v", "--stage", "-z", "--", ...paths], { localObjects: true }).stdout);
  const seen = new Set<string>();
  for (const row of entries) {
    const entry = /^H (100644|100755) ([0-9a-f]{40}|[0-9a-f]{64}) 0\t([\s\S]+)$/u.exec(row);
    const relative = row.slice(row.indexOf("\t") + 1);
    const leaf = expected.get(relative);
    if (entry === null || seen.has(relative) || leaf === undefined || leaf.mode !== entry[1] || leaf.oid !== entry[2]) {
      rejectIndependentStaging(relative);
    }
    seen.add(relative);
  }
  if (seen.size !== expected.size) {
    const missing = [...expected.keys()].find((relative) => !seen.has(relative))!;
    rejectIndependentStaging(missing);
  }
}

async function readEvidenceFile(cwd: string, realRoot: string, leaf: TreeLeaf, filemode: boolean): Promise<{
  bytes: Buffer; workMode: number;
}> {
  const stat = await inspectRepositoryFile(cwd, leaf.path);
  if (stat === null) reject("SOURCE_MISSING", `Historical file is missing: ${leaf.path}`, { file: leaf.path });
  const real = await fs.promises.realpath(stat.absolute);
  if (!samePath(real, path.resolve(realRoot, leaf.path)) ||
    filemode && Boolean(stat.mode & 0o100) !== (leaf.mode === "100755")) {
    reject("REVERT_PRECHECK_FAILED", `Historical file has a different path or mode: ${leaf.path}`, { file: leaf.path });
  }
  const bytes = await fs.promises.readFile(stat.absolute);
  if (gitBlobId(bytes, leaf.oid) !== leaf.oid) {
    reject("REVERT_PRECHECK_FAILED", `Historical file bytes differ from the original Git blob: ${leaf.path}`, { file: leaf.path });
  }
  return { bytes, workMode: stat.mode };
}

function invalidLedger(file: string, reason: string): never {
  return reject("SOURCE_INVALID", `${reason}: ${file}`, { file });
}

function readLedgerJson(file: string, bytes: Buffer): unknown {
  const decoded = decodeRecord({ format: "json", bytes });
  if (!decoded.ok) return invalidLedger(file, "Historical ledger contains invalid UTF-8 JSON");
  return decoded.data.value;
}

function digest(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function ledgerIds(value: unknown, file: string): string[] {
  if (!Array.isArray(value) || value.some((id, index) => typeof id !== "string" ||
    !/^[A-Za-z0-9_-]{8,128}$/u.test(id) || index > 0 && (value[index - 1] as string) >= id)) {
    return invalidLedger(file, "Historical ledger ID list is invalid");
  }
  return value as string[];
}

async function validateEvidenceLedger(cwd: string, realRoot: string, version: string, directory: string,
  kind: (typeof EVIDENCE_KINDS)[number], tree: Map<string, TreeLeaf>, filemode: boolean): Promise<EvidenceFile[]> {
  if (tree.size === 0) return [];
  const base = `${directory}/${kind}`;
  const indexPath = `${base}/index.json`;
  const indexLeaf = tree.get(indexPath);
  if (indexLeaf === undefined) return invalidLedger(indexPath, "Historical ledger files have no index");
  const { bytes, workMode } = await readEvidenceFile(cwd, realRoot, indexLeaf, filemode);
  const index = readLedgerJson(indexPath, bytes);
  if (!exact(index, ["schema", "version", "kind", "records", "invalidations", "activeIds"]) ||
    !(index.schema === "ait-evidence-index/1" || index.schema === "ait-evidence-index/2" && kind === "acceptance") ||
    index.version !== version || index.kind !== kind || !Array.isArray(index.records) || !Array.isArray(index.invalidations)) {
    return invalidLedger(indexPath, "Historical ledger index has invalid identity or shape");
  }
  const entries: EvidenceFile[] = [{ ...indexLeaf, size: bytes.length, workMode }];
  const recordIds = new Set<string>();
  const invalidationIds = new Set<string>();
  const inactive = new Set<string>();
  const indexedInvalidations = index.schema === "ait-evidence-index/2";
  let previousRecord: string | undefined;
  for (const section of ["records", "invalidations"] as const) {
    const isRecord = section === "records";
    const ids = isRecord ? recordIds : invalidationIds;
    for (const reference of index[section] as unknown[]) {
      const required = !isRecord && indexedInvalidations ? ["id", "sha256", "recordIds"] : ["id", "sha256"];
      if (!exact(reference, required, isRecord && indexedInvalidations ? ["round"] : []) ||
        typeof reference.id !== "string" || !/^[A-Za-z0-9_-]{8,128}$/u.test(reference.id) ||
        typeof reference.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(reference.sha256) ||
        ids.has(reference.id) || isRecord && previousRecord !== undefined && previousRecord >= reference.id) {
        return invalidLedger(indexPath, "Historical ledger index has an invalid or duplicate entry");
      }
      ids.add(reference.id);
      if (isRecord) previousRecord = reference.id;
      const relative = `${base}/${section}/${digest(reference.id)}.json`;
      const leaf = tree.get(relative);
      if (leaf === undefined) return invalidLedger(relative, "Historical ledger entry is indexed but missing");
      const file = await readEvidenceFile(cwd, realRoot, leaf, filemode);
      if (digest(file.bytes) !== reference.sha256) {
        return invalidLedger(relative, "Historical ledger entry differs from its index hash");
      }
      const envelope = readLedgerJson(relative, file.bytes);
      const field = isRecord ? "record" : "event";
      if (!exact(envelope, ["schema", field]) ||
        envelope.schema !== (isRecord ? "ait-evidence-record/1" : "ait-evidence-invalidation/1")) {
        return invalidLedger(relative, "Historical ledger entry has an invalid envelope");
      }
      const body = envelope[field];
      if (!record(body) || body.id !== reference.id || body.version !== version || body.kind !== kind) {
        return invalidLedger(relative, "Historical ledger entry belongs to a different source");
      }
      if (!isRecord) {
        const affected = ledgerIds(body.recordIds, relative);
        if (affected.length === 0 || affected.some((id) => !recordIds.has(id)) ||
          indexedInvalidations && !sameStrings(affected, ledgerIds(reference.recordIds, indexPath))) {
          return invalidLedger(relative, "Historical invalidation refers to an unknown or mismatched record");
        }
        for (const id of affected) inactive.add(id);
      }
      entries.push({ ...leaf, size: file.bytes.length, workMode: file.workMode });
    }
  }
  if (!sameStrings(ledgerIds(index.activeIds, indexPath), [...recordIds].filter((id) => !inactive.has(id)))) {
    return invalidLedger(indexPath, "Historical ledger active IDs do not match its invalidations");
  }
  if (entries.length !== tree.size) return invalidLedger(indexPath, "Historical ledger contains unindexed files");
  return entries;
}

function sameStrings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

// Ledger files are verified UTF-8 JSON. Decode batches through the existing Git
// runner, then rehash raw payload bytes to detect missing or damaged objects.
async function visitEvidenceBlobs(cwd: string, files: EvidenceFile[], visit?: (file: EvidenceFile, bytes: Buffer) => Promise<void>): Promise<void> {
  const readBatch = async (batch: EvidenceFile[]): Promise<void> => {
    const result = git(cwd, ["cat-file", "--batch"], {
      input: `${batch.map(({ oid }) => oid).join("\n")}\n`, localObjects: true,
    });
    const output = Buffer.from(result.stdout, "utf8");
    let offset = 0;
    for (const file of batch) {
      const header = `${file.oid} blob ${file.size}\n`;
      const start = offset + header.length;
      const end = start + file.size;
      const bytes = output.subarray(start, end);
      if (output.subarray(offset, start).toString("ascii") !== header || output[end] !== 10 ||
        gitBlobId(bytes, file.oid) !== file.oid) {
        reject("SOURCE_INVALID", `Historical Git blob is missing or unreadable: ${file.path}`, { file: file.path });
      }
      if (visit !== undefined) await visit(file, bytes);
      offset = end + 1;
    }
    if (offset !== output.length) reject("GIT_FAILED", "Historical Git blob output contains unexpected data");
  };
  let batch: EvidenceFile[] = [];
  let size = 0;
  for (const file of files) {
    if (batch.length > 0 && size + file.size + 128 > EVIDENCE_BLOB_BATCH_BYTES) {
      await readBatch(batch);
      batch = [];
      size = 0;
    }
    batch.push(file);
    size += file.size + 128;
  }
  if (batch.length > 0) await readBatch(batch);
}

async function inspectEvidenceDirectory(cwd: string, realRoot: string, relative: string, directories: Set<string>,
  files: Set<string>, seen: Set<string>, removalOrder: EvidenceRemoval["directories"], emptyOnly = false): Promise<void> {
  const absolute = path.resolve(cwd, relative);
  const stat = await pathInfo(absolute);
  if (stat === null || !stat.isDirectory() || stat.isSymbolicLink() ||
    !samePath(await fs.promises.realpath(absolute), path.resolve(realRoot, relative))) {
    reject("REVERT_PRECHECK_FAILED", `Historical evidence has a missing, linked, or invalid directory: ${relative}`, { file: relative });
  }
  const directory = await fs.promises.opendir(absolute);
  for await (const child of directory) {
    const file = `${relative}/${child.name}`;
    const trackedDirectory = directories.has(file);
    // Git omits empty section directories from an indexed ledger.
    const optionalDirectory = !trackedDirectory && (child.name === "records" || child.name === "invalidations") &&
      files.has(`${relative}/index.json`);
    if (!emptyOnly && (trackedDirectory || optionalDirectory) && child.isDirectory() && !child.isSymbolicLink()) {
      seen.add(file);
      await inspectEvidenceDirectory(cwd, realRoot, file, directories, files, seen, removalOrder, optionalDirectory);
    } else if (!emptyOnly && files.has(file) && child.isFile() && !child.isSymbolicLink()) {
      seen.add(file);
    } else {
      reject("REVERT_PRECHECK_FAILED", `Historical evidence contains an unexpected path: ${file}`, { file });
    }
  }
  removalOrder.push({ path: relative, mode: stat.mode & 0o777 });
}

async function prepareEvidenceRemoval(repository: Repository, version: string): Promise<EvidenceRemoval> {
  const { cwd } = repository;
  const { directory, reference, metadata } = evidencePaths(version);
  const head = repository.state.head;
  if (head === null) reject("SOURCE_MISSING", "Document repository has no merged history");
  const tag = `refs/tags/${version}`;
  const original = git(cwd, ["rev-parse", "--verify", "--quiet", tag], { localObjects: true, accepted: [0, 1] });
  if (original.status !== 0) reject("SOURCE_MISSING", `Historical version tag is missing: ${tag}`);
  const commit = objectId(original.stdout.trim(), tag);
  const commitObject = git(cwd, ["cat-file", "--batch"], { input: `${commit}\n`, localObjects: true }).stdout;
  if (!commitObject.startsWith(`${commit} commit `)) {
    reject("SOURCE_INVALID", `Historical version tag does not identify a readable direct commit: ${tag}`);
  }
  if (git(cwd, ["merge-base", "--is-ancestor", commit, head], { localObjects: true, accepted: [0, 1] }).status !== 0) {
    reject("SOURCE_INVALID", `Historical version is outside the merged document history: ${tag}`);
  }

  const paths = [directory, reference, metadata];
  const before = evidenceTree(cwd, commit, paths);
  const current = head === commit ? before : evidenceTree(cwd, head, paths);
  const tree = before.get(directory);
  if (tree?.type !== "tree" || tree.mode !== "040000" || current.get(directory)?.oid !== tree.oid ||
    current.get(directory)?.type !== "tree") {
    reject("SOURCE_INVALID", `Historical evidence has no matching original and current directory tree: ${directory}`, { file: directory });
  }
  const oldMetadata = before.get(metadata);
  const headMetadata = current.get(metadata);
  if (oldMetadata?.type !== "blob" || !regularEntry(oldMetadata as TreeLeaf) || headMetadata?.type !== "blob" ||
    oldMetadata.oid !== headMetadata.oid || oldMetadata.mode !== headMetadata.mode) {
    reject("SOURCE_INVALID", `Historical version metadata differs from its original binding: ${metadata}`, { file: metadata });
  }
  const trackedMetadata: TreeLeaf = { ...oldMetadata, type: "blob" };
  const parents = new Map<string, boolean>();
  await inspectParentDirectories(cwd, metadata, parents);
  await inspectParentDirectories(cwd, `${directory}/index.json`, parents);
  if (before.has(reference) || current.has(reference) || await pathInfo(path.resolve(cwd, reference)) !== null) {
    reject("REVERT_PRECHECK_FAILED", `Historical evidence reference already exists: ${reference}`, { file: reference });
  }
  const realRoot = await fs.promises.realpath(cwd);
  const filemode = git(cwd, ["config", "--bool", "--get", "core.filemode"], { accepted: [0, 1] }).stdout.trim() !== "false";
  const stored = await readEvidenceFile(cwd, realRoot, trackedMetadata, filemode);
  const versionRecord = VersionMetaSchema.safeParse(take(decodeRecord({ format: "yaml", bytes: stored.bytes })).value);
  if (!versionRecord.success || versionRecord.data.version !== version ||
    versionRecord.data.phase !== "merged" || versionRecord.data.merged_at === null ||
    versionRecord.data.revert_anchor?.docs_ref !== version ||
    (versionRecord.data.docs_commit !== null && versionRecord.data.docs_commit !== commit) ||
    versionRecord.data.revert_anchor.code_result !== versionRecord.data.code_result ||
    versionRecord.data.code_result !== null && !OBJECT_ID_PATTERN.test(versionRecord.data.code_result)) {
    reject("SOURCE_INVALID", `Historical metadata does not bind the selected merged version: ${metadata}`, { file: metadata });
  }
  const allowedDirectories = new Set<string>();
  const ledgers = new Map(EVIDENCE_KINDS.map((kind) => [kind, new Map<string, TreeLeaf>()]));
  for (const kind of EVIDENCE_KINDS) {
    const base = `${directory}/${kind}`;
    allowedDirectories.add(base).add(`${base}/records`).add(`${base}/invalidations`);
  }
  const expected = new Map<string, TreeLeaf>([[metadata, trackedMetadata]]);
  const trackedDirectories = new Set<string>();
  for (const [relative, entry] of evidenceTree(cwd, commit, [directory], true)) {
    const isTree = entry.type === "tree" && entry.mode === "040000";
    // Recursive path listings include the selected directory and its ancestor trees.
    if (isTree && (relative === ".meta" || relative === ".meta/evidence" || relative === directory)) continue;
    if (isTree && allowedDirectories.has(relative)) {
      trackedDirectories.add(relative);
      continue;
    }
    const match = /^(review|generation|acceptance)\/(?:index\.json|(?:records|invalidations)\/[0-9a-f]{64}\.json)$/u
      .exec(relative.slice(directory.length + 1));
    if (!relative.startsWith(`${directory}/`) || match === null || entry.type !== "blob" || !regularEntry(entry as TreeLeaf)) {
      reject("SOURCE_INVALID", `Historical evidence tree contains an unsupported path: ${relative}`, { file: relative });
    }
    const leaf: TreeLeaf = { ...entry, type: "blob" };
    ledgers.get(match[1] as (typeof EVIDENCE_KINDS)[number])!.set(relative, leaf);
    expected.set(relative, leaf);
  }
  if (expected.size === 1) reject("SOURCE_MISSING", `Historical evidence tree has no ledger files: ${directory}`, { file: directory });
  checkEvidenceIndex(cwd, paths, expected);
  const directories: EvidenceRemoval["directories"] = [];
  const files = new Set([...expected.keys()].filter((file) => file !== metadata));
  const seen = new Set<string>();
  await inspectEvidenceDirectory(cwd, realRoot, directory, trackedDirectories, files, seen, directories);
  for (const relative of [...files, ...trackedDirectories]) {
    if (!seen.has(relative)) reject("SOURCE_MISSING", `Historical evidence path is missing: ${relative}`, { file: relative });
  }
  const verified: EvidenceFile[] = [];
  for (const [kind, ledger] of ledgers) {
    for (const file of await validateEvidenceLedger(cwd, realRoot, version, directory, kind, ledger, filemode)) verified.push(file);
  }
  await visitEvidenceBlobs(cwd, [{ ...trackedMetadata, size: stored.bytes.length, workMode: stored.workMode }, ...verified]);
  const bytes = Buffer.from(JSON.stringify({ schema: "ait-evidence-ref/1", version, commit, tree: tree.oid }) + "\n", "utf8");
  return { directory, reference, metadata: trackedMetadata, bytes, files: verified, directories,
    filesRemoved: 0, directoriesRemoved: 0, referenceCreated: false };
}

async function moveEvidence(cwd: string, removal: EvidenceRemoval): Promise<void> {
  for (const file of removal.files) {
    await fs.promises.unlink(path.resolve(cwd, file.path));
    removal.filesRemoved++;
  }
  for (const directory of removal.directories) {
    await fs.promises.rmdir(path.resolve(cwd, directory.path));
    removal.directoriesRemoved++;
  }
  const reference = await fs.promises.open(path.resolve(cwd, removal.reference), "wx");
  removal.referenceCreated = true;
  try { await reference.writeFile(removal.bytes); }
  finally { await reference.close(); }
}

async function undoEvidence(cwd: string, removal: EvidenceRemoval): Promise<Protocol.Issue[]> {
  const issues: Protocol.Issue[] = [];
  if (removal.referenceCreated) {
    try { await fs.promises.unlink(path.resolve(cwd, removal.reference)); }
    catch (error) { issues.push(...issuesOf(error, removal.reference)); }
  }
  const removedDirectories = removal.directories.slice(0, removal.directoriesRemoved).reverse();
  for (const directory of removedDirectories) {
    try { await fs.promises.mkdir(path.resolve(cwd, directory.path), { mode: 0o700 }); }
    catch (error) { issues.push(...issuesOf(error, directory.path)); }
  }
  try {
    await visitEvidenceBlobs(cwd, removal.files.slice(0, removal.filesRemoved), async (file, bytes) => {
      try {
        const absolute = path.resolve(cwd, file.path);
        await fs.promises.writeFile(absolute, bytes, { mode: file.workMode, flag: "wx" });
        await fs.promises.chmod(absolute, file.workMode);
      } catch (error) { issues.push(...issuesOf(error, file.path)); }
    });
  } catch (error) { issues.push(...issuesOf(error, removal.directory)); }
  for (const directory of removedDirectories.reverse()) {
    try { await fs.promises.chmod(path.resolve(cwd, directory.path), directory.mode); }
    catch (error) { issues.push(...issuesOf(error, directory.path)); }
  }
  return issues;
}

function verifyEvidenceCommit(cwd: string, commit: string, removal: EvidenceRemoval): void {
  const paths = [removal.directory, removal.reference, removal.metadata.path];
  const committed = evidenceTree(cwd, commit, paths);
  const reference = committed.get(removal.reference);
  const metadata = committed.get(removal.metadata.path);
  if (committed.has(removal.directory) || reference?.type !== "blob" || reference.mode !== "100644" ||
    gitBlobId(removal.bytes, reference.oid) !== reference.oid || metadata?.type !== "blob" ||
    metadata.mode !== removal.metadata.mode || metadata.oid !== removal.metadata.oid) {
    reject("SOURCE_INVALID", `Document candidate did not preserve the verified historical binding: ${removal.reference}`,
      { file: removal.reference });
  }
}

/** Merge boundary: commit D, then obtain its tag from the metadata inside D. */
export async function commitSpecificationCheckpoint(input: CommitSpecificationCheckpointInput):
  Protocol.AsyncResult<Binding & { retainedEvidence?: { version: Protocol.VersionId; reason: string }[] }> {
  const removals: EvidenceRemoval[] = [];
  let docsCwd: string | undefined;
  try {
    if (!exact(input, ["project", "docsPaths", "binding", "message", "version", "metadataPath"], ["historicalEvidence"])) {
      reject("USAGE_ERROR", "commitSpecificationCheckpoint input is invalid");
    }
    const project = canonicalProject(input.project);
    docsCwd = path.dirname(project.docsRoot);
    const docsPaths = canonicalPaths(docsCwd, input.docsPaths, "docsPaths");
    const metadataPath = canonicalPaths(docsCwd, [input.metadataPath], "metadataPath")[0]!;
    if (!within(project.metaRoot, path.resolve(docsCwd, metadataPath)) || !docsPaths.includes(metadataPath)) {
      reject("INVALID_PATH", "metadataPath must be inside .meta and included in docsPaths", { field: "metadataPath" });
    }
    if (typeof input.version !== "string" || !VERSION_PATTERN.test(input.version) ||
      !exact(input.binding, ["hostCommit"]) || input.binding.hostCommit !== null &&
      (typeof input.binding.hostCommit !== "string" || !OBJECT_ID_PATTERN.test(input.binding.hostCommit))) {
      reject("USAGE_ERROR", "version or code binding is invalid");
    }
    const historical = canonicalHistoricalEvidence(input, docsPaths);
    if (historical.length > 0 && !samePath(project.metaRoot, path.join(docsCwd, ".meta"))) {
      reject("INVALID_PATH", "Historical evidence requires the document repository .meta directory", { field: "project.metaRoot" });
    }
    const message = canonicalMessage(input.message);
    const docs = await repository("docs", docsCwd);
    if (docs === null) reject("PROJECT_NOT_READY", "Document Git repository is unavailable", { file: docsCwd });
    if (docs.state.branch === null) reject("REVERT_PRECHECK_FAILED", "Document merge requires a branch");
    const tag = git(docsCwd, ["show-ref", "--verify", "--quiet", `refs/tags/${input.version}`], { accepted: [0, 1] });
    if (tag.status === 0) reject("REVERT_PRECHECK_FAILED", `Document tag already exists: ${input.version}`);
    await workingMetadata(docsCwd, metadataPath, input.version, input.binding.hostCommit);
    const retainedEvidence: { version: Protocol.VersionId; reason: string }[] = [];
    for (const version of historical) {
      try { removals.push(await prepareEvidenceRemoval(docs, version)); }
      catch (error) { retainedEvidence.push({ version, reason: failureOf(error).error }); }
    }
    const paths = [...docsPaths];
    for (const removal of removals) {
      await moveEvidence(docsCwd, removal);
      for (const file of removal.files) paths.push(file.path);
      paths.push(removal.reference);
    }
    const candidate = await prepareCommit(docs, paths, message, removals.length > 0);
    if (candidate.commit === null) reject("SOURCE_INVALID", "Document merge did not produce a commit");
    for (const removal of removals) verifyEvidenceCommit(docsCwd, candidate.commit, removal);
    const metadata = committedMetadata(docsCwd, candidate.commit, metadataPath, input.version, input.binding.hostCommit,
      false, removals.length > 0);
    const docsAnchor = metadata.revert_anchor!.docs_ref;
    await applyCommit(docs, candidate, docsAnchor);
    return success({ version: input.version, docsCommit: candidate.commit, hostCommit: metadata.code_result, docsAnchor,
      ...(retainedEvidence.length > 0 ? { retainedEvidence } : {}) });
  } catch (error) {
    let changed = false;
    const issues: Protocol.Issue[] = [];
    if (docsCwd !== undefined) {
      for (const removal of removals.reverse()) {
        if (removal.filesRemoved === 0 && removal.directoriesRemoved === 0 && !removal.referenceCreated) continue;
        changed = true;
        issues.push(...await undoEvidence(docsCwd, removal));
      }
    }
    return changed ? failedAfter(error, issues, true) : failureOf(error);
  }
}

function targetFiles(cwd: string, commit: string, paths: string[]): TreeLeaf[] {
  if (paths.length === 0) return [];
  const entries = readTree(cwd, commit, paths);
  const selected = new Set(paths);
  for (const entry of entries) {
    const relative = entry.path;
    if (!regularEntry(entry)) reject("REVERT_PRECHECK_FAILED", "Repository restore requires regular file targets", { file: relative });
    if (!selected.has(relative)) reject("REVERT_PRECHECK_FAILED", `Selected directory would change an unselected path: ${relative}`, { file: relative });
  }
  return entries;
}

async function pathInfo(absolute: string): Promise<fs.Stats | null> {
  try { return await fs.promises.lstat(absolute); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function inspectParentDirectories(cwd: string, relative: string,
  inspected: Map<string, boolean>): Promise<string[]> {
  const missing: string[] = [];
  let directory = cwd;
  for (const part of relative.split("/").slice(0, -1)) {
    directory = path.join(directory, part);
    const key = relativeIdentity(directory);
    let present = inspected.get(key);
    if (present === undefined) {
      try {
        const stat = await pathInfo(directory);
        present = stat !== null;
        if (stat !== null) {
          if (!stat.isDirectory() || stat.isSymbolicLink()) {
            reject("REVERT_PRECHECK_FAILED", "Repository path has a non-directory or link ancestor: " + relative, { file: relative });
          }
          if (await pathInfo(path.join(directory, ".git")) !== null) {
            reject("REVERT_PRECHECK_FAILED", "Selected path enters a nested repository: " + relative, { file: relative });
          }
        }
        inspected.set(key, present);
      } catch (error) {
        if (error instanceof RepositoryError) throw error;
        reject("READ_FAILED", "Unable to inspect repository path: " + messageOf(error), { file: relative });
      }
    }
    if (!present) missing.push(directory);
  }
  return missing;
}

function checkRestoreStaging(repository: Repository, paths: string[], entries: TreeLeaf[],
  originals: Map<string, FileBefore>): void {
  const index = readSelectedIndex(repository, paths);
  const target = new Map(entries.map((entry) => [relativeIdentity(entry.path), entry]));
  const staged = new Set(repository.state.staged.map(relativeIdentity));
  const modified = new Set(repository.state.modified.map(relativeIdentity));
  const separate = paths.filter((relative) => {
    const key = relativeIdentity(relative);
    const indexed = index.get(key);
    if (sameEntry(indexed, target.get(key))) return false;
    const present = originals.get(relative)?.state === "loaded";
    // A staged deletion can also have a local replacement, even when that file is ignored.
    if (indexed === undefined) return present;
    // Git status compares the worktree with the index using the path's attributes and mode rules.
    return staged.has(key) && (!present || modified.has(key));
  });
  if (separate.length === 0) return;
  const head = new Map(readTree(repository.cwd, repository.state.head, separate)
    .map((entry) => [relativeIdentity(entry.path), entry]));
  for (const relative of separate) {
    const key = relativeIdentity(relative);
    if (!sameEntry(index.get(key), head.get(key))) rejectIndependentStaging(relative);
  }
}

async function prepareRestore(repository: Repository, commit: string, paths: string[], commitVerified = false): Promise<RestoreSide> {
  if (!commitVerified) {
    const resolved = objectId(gitLine(repository.cwd, ["rev-parse", "--verify", `${commit}^{commit}`]), "restore target");
    if (resolved !== commit) reject("SOURCE_INVALID", "Restore target is not a canonical commit");
  }
  const changed = repository.state.head === null
    ? nulPaths(git(repository.cwd, ["ls-tree", "-r", "--name-only", "-z", commit]).stdout)
    : nulPaths(git(repository.cwd, ["diff", "--name-only", "--no-renames", "-z", repository.state.head, commit]).stdout);
  const selected = new Set(paths.map((relative) => identity(repository.cwd, relative)));
  if (changed.some((relative) => !selected.has(identity(repository.cwd, relative)))) {
    reject("REVERT_PRECHECK_FAILED", "Restore paths do not cover the tracked changes to the selected commit", { file: repository.cwd });
  }
  checkOutsidePaths(repository, paths);
  const entries = targetFiles(repository.cwd, commit, paths);
  const originals = new Map<string, FileBefore>();
  const directories = new Set<string>();
  const parents = new Map<string, boolean>();
  for (const relative of paths) {
    for (const directory of await inspectParentDirectories(repository.cwd, relative, parents)) directories.add(directory);
    originals.set(relative, await fileBefore(repository.cwd, relative));
  }
  checkRestoreStaging(repository, paths, entries, originals);
  return { repository, commit, paths, targetFiles: entries.map((entry) => entry.path).sort(), originals,
    missingDirectories: [...directories].sort((left, right) => right.length - left.length),
    entries, refAttempted: false };
}

async function applyRestore(side: RestoreSide): Promise<void> {
  const { repository, paths } = side;
  installSelectedIndex(repository, paths, side.entries);
  const present = new Set(side.targetFiles);
  for (const relative of [...paths].sort((left, right) => right.length - left.length)) {
    if (!present.has(relative)) await fs.promises.rm(path.resolve(repository.cwd, relative), { force: true });
  }
  if (side.targetFiles.length > 0) {
    git(repository.cwd, ["checkout-index", "--force", "-z", "--stdin"], {
      input: `${side.targetFiles.join("\0")}\0`,
    });
  }
  side.refAttempted = true;
  updateRefs(repository, side.commit);
}

async function undoRestore(side: RestoreSide): Promise<Protocol.Issue[]> {
  const issues: Protocol.Issue[] = [];
  if (side.refAttempted) {
    try { restoreRefs(side.repository, side.commit); }
    catch (error) { issues.push(...issuesOf(error, side.repository.cwd)); }
  }
  for (const relative of [...side.paths].sort((left, right) => right.length - left.length)) {
    const before = side.originals.get(relative)!;
    const absolute = path.resolve(side.repository.cwd, relative);
    try {
      if (before.state === "absent") await fs.promises.rm(absolute, { force: true });
      else {
        atomicWriteBytes(absolute, before.bytes);
        await fs.promises.chmod(absolute, before.mode);
      }
    } catch (error) { issues.push(...issuesOf(error, relative)); }
  }
  try { await installIndex(side.repository, side.repository.index); }
  catch (error) { issues.push(...issuesOf(error, side.repository.indexPath)); }
  for (const directory of side.missingDirectories) {
    try { await fs.promises.rmdir(directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") issues.push(...issuesOf(error, directory));
    }
  }
  return issues;
}

/** Explicit revert only. All participants are checked before either side moves. */
export async function restoreRepositories(input: RestoreRepositoriesInput): Protocol.AsyncResult<RestoreResult> {
  const attempted: RestoreSide[] = [];
  try {
    if (!exact(input, ["project", "target", "scope", "paths"]) ||
      input.scope !== "both" && input.scope !== "docs" && input.scope !== "host") {
      reject("USAGE_ERROR", "restoreRepositories requires project, target, scope, and paths");
    }
    const project = canonicalProject(input.project);
    const target = canonicalBinding(input.target);
    const paths = splitPaths(project, input.paths);
    if (input.scope === "docs" && paths.host.length > 0 || input.scope === "host" && paths.docs.length > 0) {
      reject("INVALID_PATH", "Restore paths do not match the selected repository scope");
    }
    if (target.hostCommit === null && (input.scope === "host" || paths.host.length > 0)) {
      reject("REVERT_PRECHECK_FAILED", "This historical target has no host binding; host files must remain outside the restore");
    }
    const docsCwd = path.dirname(project.docsRoot);
    const metadataPath = path.relative(docsCwd, path.join(project.metaRoot, "versions", `${target.version}.yaml`)).replace(/\\/gu, "/");
    const docs = await repository("docs", docsCwd);
    if (docs === null) reject("PROJECT_NOT_READY", "Document Git repository is unavailable", { file: docsCwd });
    const targetMetadata = committedMetadata(docsCwd, target.docsCommit, metadataPath, target.version, target.hostCommit, true);
    await verifyRestoreAnchor(docsCwd, metadataPath, target, targetMetadata);
    const sides: RestoreSide[] = [];
    if (input.scope !== "host") {
      if (!paths.docs.includes(metadataPath)) reject("REVERT_PRECHECK_FAILED", "Document restore paths must include version metadata", { file: metadataPath });
      sides.push(await prepareRestore(docs, target.docsCommit, paths.docs, true));
    }
    if (input.scope !== "docs" && target.hostCommit !== null) {
      const host = await repository("host", project.cwd);
      if (host === null) reject("REVERT_PRECHECK_FAILED", "The recorded host binding requires an available host repository");
      const legacy = targetMetadata.lifecycle === undefined;
      if (legacy) verifyHistoricalHostBinding(project.cwd, targetMetadata, target.hostCommit);
      sides.push(await prepareRestore(host, target.hostCommit, paths.host, legacy));
    }
    const restored: RepositoryName[] = [];
    for (const side of sides) {
      attempted.push(side);
      await applyRestore(side);
      restored.push(side.repository.name);
      if (side.repository.name === "docs") {
        // Read the metadata after docs has reached D, before the host can move.
        const metadata = await workingMetadata(docsCwd, metadataPath, target.version, target.hostCommit, true);
        if ((metadata.lifecycle === undefined) !== (targetMetadata.lifecycle === undefined)) {
          reject("SOURCE_INVALID", "Restored metadata changed its historical format");
        }
        const savedCandidates = historicalHostCandidates(targetMetadata);
        const restoredCandidates = historicalHostCandidates(metadata);
        if (metadata.lifecycle === undefined && (savedCandidates.length !== restoredCandidates.length ||
          savedCandidates.some((candidate, index) => candidate !== restoredCandidates[index]))) {
          reject("SOURCE_INVALID", "Restored historical metadata changed its saved code binding order");
        }
        const codeCommit = metadata.lifecycle === undefined
          ? restoredCandidates.find((candidate) => candidate === target.hostCommit) ?? null
          : metadata.code_result;
        const host = sides.find((candidate) => candidate.repository.name === "host");
        if (host !== undefined && codeCommit !== host.commit) {
          reject("SOURCE_INVALID", "Restored document metadata does not bind the selected code commit");
        }
        if (host !== undefined && codeCommit !== null) host.commit = codeCommit;
      }
    }
    return success({ restored, binding: target, files: paths.paths });
  } catch (error) {
    if (attempted.length === 0) return failureOf(error);
    const issues: Protocol.Issue[] = [];
    for (const side of [...attempted].reverse()) issues.push(...await undoRestore(side));
    return failedAfter(error, issues, true);
  }
}
