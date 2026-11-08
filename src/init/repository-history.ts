/**
 * [TDD]-repository_history - durable repository checkpoints and finite plans.
 *
 * This module owns project-level repository coordination only. Repository
 * snapshots, codecs, mutation planning, Git effects, journals, compensation,
 * and recovery records remain owned by Transactions.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  normalizePath,
  readBytes,
  validateOperation,
  withVerifiedOperation,
} from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { inspectRepository } from "../git/credentials.js";
import { runGitSync } from "../git/runner.js";
import type { RepositoryState } from "../git/types.js";
import type * as Protocol from "../protocol/types.js";
import * as Transactions from "../transactions/mutations.js";

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const VERSION_PATTERN = /^v\d+\.\d+$/u;
const STEP_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/u;
const CHECKPOINT_ID_PATTERN = /^cp-[0-9a-f]{64}$/u;
const CHECKPOINT_SCHEMA = "ait-project-checkpoint/1" as const;

type JsonValue = Foundation.JsonValue;
type RepositoryName = "host" | "docs";

export interface Binding {
  docsCommit: string | null;
  hostCommit: string | null;
  docsAnchor: string | null;
}

export interface CheckpointRepository {
  name: RepositoryName;
  cwd: Protocol.AbsolutePath;
  beforeFingerprint: Protocol.Sha256;
  branchRef: string | null;
  head: string | null;
  restoreRef: Protocol.AbsolutePath;
  snapshotSha256: Protocol.Sha256;
}

export interface Checkpoint {
  id: string;
  project: Protocol.ProjectContext;
  fingerprint: Protocol.Sha256;
  host: RepositoryState;
  docs: RepositoryState;
  paths: Protocol.ProjectPath[];
  restoreRef: Protocol.AbsolutePath;
  createdAt: Protocol.Timestamp;
  repositories: CheckpointRepository[];
}

export interface RestoreResult {
  restored: RepositoryName[];
  binding: Binding;
  recoveryId: string;
  fingerprint: Protocol.Sha256;
}

export interface VersionRepositoryLayout {
  version: Protocol.VersionId;
  metadataPath: Protocol.ProjectPath;
}

export interface MergedRepositoryTarget extends VersionRepositoryLayout {
  binding: {
    docsCommit: string;
    hostCommit: string;
    docsAnchor: string;
  };
}

export type PreparedRepositoryRequest =
  | {
      kind: "bind-artifact";
      paths: Protocol.ProjectPath[];
      message: string;
    }
  | {
      kind: "commit-specification";
      docsPaths: Protocol.ProjectPath[];
      binding: Pick<Binding, "hostCommit">;
      message: string;
      layout: VersionRepositoryLayout;
    }
  | {
      kind: "restore-repositories";
      target: MergedRepositoryTarget;
      scope: "both" | "docs" | "host";
      paths: Protocol.ProjectPath[];
    };

export interface PreparedRepositoryOperation {
  request: PreparedRepositoryRequest;
  recipe: Transactions.MutationRecipe;
  fingerprint: Protocol.Sha256;
}

export interface PlanRepositoryOperationInput {
  project: Protocol.ProjectContext;
  checkpoint: Checkpoint;
  requestFingerprint: Protocol.Sha256;
  sourceRevision: Protocol.Sha256;
  version: Protocol.VersionRef;
  bindingWrites: Foundation.WriteSet[];
  request: PreparedRepositoryRequest;
}

export interface RepositoryPlanInput {
  project: Protocol.ProjectContext;
  action: "commit" | "restore" | "commit-specification" | "restore-version";
  repositories: Transactions.RepositoryChange[];
  bindingWrites: Foundation.WriteSet[];
}

export interface RepositoryProposal {
  repositories: Transactions.RepositoryChange[];
  bindingWrites: Foundation.WriteSet[];
  issues: Protocol.Issue[];
}

/** Namespace-compatible aliases retained for existing internal consumers. */
export type Input = RepositoryPlanInput;
export type Proposal = RepositoryProposal;

interface StoredCheckpointRepository {
  name: RepositoryName;
  cwd: Protocol.AbsolutePath;
  beforeFingerprint: Protocol.Sha256;
  branchRef: string | null;
  head: string | null;
  snapshotFile: Protocol.ProjectPath;
  snapshotSha256: Protocol.Sha256;
}

interface StoredCheckpoint {
  schema: typeof CHECKPOINT_SCHEMA;
  id: string;
  project: Protocol.ProjectContext;
  createdAt: Protocol.Timestamp;
  paths: Protocol.ProjectPath[];
  host: RepositoryState;
  docs: RepositoryState;
  repositories: StoredCheckpointRepository[];
  fingerprint: Protocol.Sha256;
}

interface LoadedCheckpoint {
  checkpoint: Checkpoint;
  snapshots: Map<RepositoryName, Transactions.RepositorySnapshot>;
  stored: StoredCheckpoint;
}

interface RepositoryObservation {
  project: Protocol.ProjectContext;
  paths: Protocol.ProjectPath[];
  hostPaths: Protocol.ProjectPath[];
  docsPaths: Protocol.ProjectPath[];
  host: RepositoryState;
  docs: RepositoryState;
  hostSnapshot: Transactions.RepositorySnapshot | null;
  docsSnapshot: Transactions.RepositorySnapshot;
  sourceRevision: Protocol.Sha256;
}

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure(
  code: Protocol.ErrorCode,
  error: string,
  options: {
    field?: string;
    file?: string;
    issues?: Protocol.Issue[];
    retryable?: boolean;
    effect?: "none" | "rolled-back" | "partial";
    recoveryId?: string | null;
  } = {},
): Protocol.Failure {
  const issue: Protocol.Issue = {
    code,
    message: error,
    severity: "block",
    ...(options.field === undefined ? {} : { field: options.field }),
    ...(options.file === undefined ? {} : { file: options.file }),
  };
  return {
    ok: false,
    code,
    error,
    details: {
      issues: options.issues ?? [issue],
      retryable: options.retryable ?? false,
      effect: options.effect ?? "none",
      recoveryId: options.recoveryId ?? null,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  return Object.values(Object.getOwnPropertyDescriptors(value)).every(
    (descriptor) =>
      descriptor.enumerable === true &&
      Object.prototype.hasOwnProperty.call(descriptor, "value"),
  );
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    isPlainRecord(value) &&
    Object.keys(value).length === keys.length &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function compareUtf16(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalJson(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  return `{${Object.keys(value)
    .sort(compareUtf16)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] as JsonValue)}`)
    .join(",")}}`;
}

function canonicalBytes(value: JsonValue): Uint8Array {
  return new Uint8Array(Buffer.from(`${canonicalJson(value)}\n`, "utf8"));
}

function sha256(bytes: Uint8Array | string): Protocol.Sha256 {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = path.normalize(path.resolve(left));
  const normalizedRight = path.normalize(path.resolve(right));
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function pathIdentity(value: string): string {
  const normalized = path.normalize(path.resolve(value));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function nearestExistingRealDirectory(
  value: string,
): Protocol.AsyncResult<Protocol.AbsolutePath> {
  let candidate = path.resolve(value);
  while (true) {
    try {
      const entry = await fs.promises.lstat(candidate);
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        return failure(
          "INVALID_PATH",
          `checkpoint scope ancestor is not a real directory: ${candidate}`,
          { file: candidate },
        );
      }
      return success(path.normalize(candidate));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return failure(
          "READ_FAILED",
          `Unable to inspect checkpoint scope: ${errorMessage(error)}`,
          { file: candidate },
        );
      }
      const parent = path.dirname(candidate);
      if (parent === candidate) {
        return failure("READ_FAILED", "Unable to locate a checkpoint scope ancestor", {
          file: value,
        });
      }
      candidate = parent;
    }
  }
}

function canonicalProject(value: unknown): Protocol.Result<Protocol.ProjectContext> {
  if (!hasExactKeys(value, ["cwd", "docsRoot", "metaRoot"])) {
    return failure("USAGE_ERROR", "project must contain cwd, docsRoot, and metaRoot", {
      field: "project",
    });
  }
  for (const key of ["cwd", "docsRoot", "metaRoot"] as const) {
    if (
      typeof value[key] !== "string" ||
      value[key].length === 0 ||
      value[key].includes("\0") ||
      !path.isAbsolute(value[key])
    ) {
      return failure("INVALID_PATH", `project.${key} must be an absolute path`, {
        field: `project.${key}`,
      });
    }
  }
  const project = {
    cwd: path.normalize(value.cwd as string),
    docsRoot: path.normalize(value.docsRoot as string),
    metaRoot: path.normalize(value.metaRoot as string),
  };
  const docsRepository = path.dirname(project.docsRoot);
  if (!samePath(docsRepository, path.dirname(project.metaRoot))) {
    return failure(
      "PROJECT_NOT_READY",
      "docsRoot and metaRoot must belong to the same project-docs repository",
      { field: "project" },
    );
  }
  const relativeDocs = path.relative(project.cwd, docsRepository);
  if (
    relativeDocs === "" ||
    path.isAbsolute(relativeDocs) ||
    relativeDocs === ".." ||
    relativeDocs.startsWith(`..${path.sep}`)
  ) {
    return failure("INVALID_PATH", "project-docs repository must be inside project.cwd", {
      field: "project.docsRoot",
    });
  }
  return success(project);
}

function canonicalVersion(value: unknown): Protocol.Result<Protocol.VersionRef> {
  if (hasExactKeys(value, ["kind"]) && value.kind === "baseline") {
    return success({ kind: "baseline" });
  }
  if (
    hasExactKeys(value, ["kind", "id"]) &&
    value.kind === "version" &&
    typeof value.id === "string" &&
    VERSION_PATTERN.test(value.id)
  ) {
    return success({ kind: "version", id: value.id });
  }
  return failure("USAGE_ERROR", "version must be baseline or a canonical version reference", {
    field: "version",
  });
}

function cloneRepositoryState(value: RepositoryState): RepositoryState {
  return value.available
    ? {
        available: true,
        directory: value.directory,
        head: value.head,
        branch: value.branch,
        upstream: value.upstream,
        staged: [...value.staged],
        modified: [...value.modified],
        untracked: [...value.untracked],
      }
    : { available: false, directory: value.directory };
}

function repositoryStateJson(value: RepositoryState): JsonValue {
  return value.available
    ? {
        available: true,
        directory: value.directory,
        head: value.head,
        branch: value.branch,
        upstream: value.upstream,
        staged: [...value.staged],
        modified: [...value.modified],
        untracked: [...value.untracked],
      }
    : { available: false, directory: value.directory };
}

function canonicalRepositoryState(
  value: RepositoryState,
): Protocol.Result<RepositoryState> {
  if (!value.available) {
    return path.isAbsolute(value.directory)
      ? success({ available: false, directory: path.normalize(value.directory) })
      : failure("SOURCE_INVALID", "repository directory is not absolute");
  }
  const lists: (keyof Pick<RepositoryState & { available: true }, "staged" | "modified" | "untracked">)[] = [
    "staged",
    "modified",
    "untracked",
  ];
  const copied = cloneRepositoryState(value);
  if (!copied.available || !path.isAbsolute(copied.directory)) {
    return failure("SOURCE_INVALID", "repository state is invalid");
  }
  for (const key of lists) {
    const values = copied[key];
    if (!Array.isArray(values) || values.some((item) => typeof item !== "string")) {
      return failure("SOURCE_INVALID", `repository ${key} paths are invalid`);
    }
    const sorted = [...new Set(values)].sort(compareUtf16);
    copied[key] = sorted;
  }
  return success(copied);
}

function normalizeProjectPaths(
  project: Protocol.ProjectContext,
  values: unknown,
  field: string,
): Protocol.Result<{
  paths: Protocol.ProjectPath[];
  hostPaths: Protocol.ProjectPath[];
  docsPaths: Protocol.ProjectPath[];
}> {
  if (!Array.isArray(values)) {
    return failure("USAGE_ERROR", `${field} must be a dense array`, { field });
  }
  const docsRepository = path.dirname(project.docsRoot);
  const paths: string[] = [];
  const hostPaths: string[] = [];
  const docsPaths: string[] = [];
  const identities = new Set<string>();
  for (let index = 0; index < values.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(values, index)) {
      return failure("USAGE_ERROR", `${field} must not be sparse`, { field });
    }
    const candidate = values[index];
    if (
      typeof candidate !== "string" ||
      candidate.length === 0 ||
      candidate.includes("\0") ||
      /[*?]/u.test(candidate)
    ) {
      return failure("INVALID_PATH", `${field}[${index}] must be a concrete path`, {
        field: `${field}[${index}]`,
      });
    }
    const normalized = normalizePath({ scope: { root: project.cwd }, path: candidate });
    if (!normalized.ok) return normalized;
    if (normalized.data.relative === "") {
      return failure("INVALID_PATH", `${field}[${index}] may not identify the project root`);
    }
    if (identities.has(normalized.data.identity)) {
      return failure("INVALID_PATH", `${field} contains a duplicate path`, {
        field: `${field}[${index}]`,
      });
    }
    identities.add(normalized.data.identity);
    paths.push(normalized.data.relative);
    const docsRelative = path.relative(docsRepository, normalized.data.absolute);
    if (
      docsRelative !== "" &&
      !path.isAbsolute(docsRelative) &&
      docsRelative !== ".." &&
      !docsRelative.startsWith(`..${path.sep}`)
    ) {
      docsPaths.push(docsRelative.replace(/\\/gu, "/"));
    } else {
      hostPaths.push(normalized.data.relative);
    }
  }
  paths.sort(compareUtf16);
  hostPaths.sort(compareUtf16);
  docsPaths.sort(compareUtf16);
  return success({ paths, hostPaths, docsPaths });
}

function observationProjection(value: RepositoryObservation): JsonValue {
  return {
    project: {
      cwd: value.project.cwd,
      docsRoot: value.project.docsRoot,
      metaRoot: value.project.metaRoot,
    },
    paths: [...value.paths],
    host: repositoryStateJson(value.host),
    docs: repositoryStateJson(value.docs),
    hostFingerprint: value.hostSnapshot?.fingerprint ?? null,
    docsFingerprint: value.docsSnapshot.fingerprint,
  };
}

async function observeRepositories(input: {
  project: Protocol.ProjectContext;
  paths: Protocol.ProjectPath[];
}): Protocol.AsyncResult<RepositoryObservation> {
  const project = canonicalProject(input.project);
  if (!project.ok) return project;
  const paths = normalizeProjectPaths(project.data, input.paths, "paths");
  if (!paths.ok) return paths;
  const docsCwd = path.dirname(project.data.docsRoot);
  const hostState = await inspectRepository({ cwd: project.data.cwd });
  if (!hostState.ok) return hostState;
  const docsState = await inspectRepository({ cwd: docsCwd });
  if (!docsState.ok) return docsState;
  if (!docsState.data.available) {
    return failure("PROJECT_NOT_READY", "project-docs must be a Git repository", {
      file: docsCwd,
    });
  }
  const canonicalHost = canonicalRepositoryState(hostState.data);
  if (!canonicalHost.ok) return canonicalHost;
  const canonicalDocs = canonicalRepositoryState(docsState.data);
  if (!canonicalDocs.ok || !canonicalDocs.data.available) {
    return canonicalDocs.ok
      ? failure("PROJECT_NOT_READY", "project-docs repository is unavailable")
      : canonicalDocs;
  }

  let hostSnapshot: Transactions.RepositorySnapshot | null = null;
  if (canonicalHost.data.available) {
    const captured = await Transactions.captureRepositoryState({
      project: project.data,
      cwd: project.data.cwd,
      paths: paths.data.hostPaths,
    });
    if (!captured.ok) return captured;
    hostSnapshot = captured.data;
  }
  const docsSnapshot = await Transactions.captureRepositoryState({
    project: project.data,
    cwd: docsCwd,
    paths: paths.data.docsPaths,
  });
  if (!docsSnapshot.ok) return docsSnapshot;

  const draft: RepositoryObservation = {
    project: project.data,
    paths: paths.data.paths,
    hostPaths: paths.data.hostPaths,
    docsPaths: paths.data.docsPaths,
    host: canonicalHost.data,
    docs: canonicalDocs.data,
    hostSnapshot,
    docsSnapshot: docsSnapshot.data,
    sourceRevision: "",
  };
  draft.sourceRevision = sha256(canonicalBytes(observationProjection(draft)));
  return success(draft);
}

function parseRepositoryState(value: unknown): Protocol.Result<RepositoryState> {
  if (!isPlainRecord(value) || typeof value.available !== "boolean") {
    return failure("SOURCE_INVALID", "checkpoint repository state is invalid");
  }
  if (value.available === false) {
    if (
      !hasExactKeys(value, ["available", "directory"]) ||
      typeof value.directory !== "string" ||
      !path.isAbsolute(value.directory)
    ) {
      return failure("SOURCE_INVALID", "unavailable repository state is invalid");
    }
    return success({ available: false, directory: path.normalize(value.directory) });
  }
  if (
    !hasExactKeys(value, [
      "available",
      "directory",
      "head",
      "branch",
      "upstream",
      "staged",
      "modified",
      "untracked",
    ]) ||
    typeof value.directory !== "string" ||
    !path.isAbsolute(value.directory) ||
    (value.head !== null &&
      (typeof value.head !== "string" || !OBJECT_ID_PATTERN.test(value.head))) ||
    (value.branch !== null && typeof value.branch !== "string") ||
    (value.upstream !== null && typeof value.upstream !== "string")
  ) {
    return failure("SOURCE_INVALID", "available repository state is invalid");
  }
  const lists: Record<string, string[]> = {};
  for (const key of ["staged", "modified", "untracked"] as const) {
    const raw = value[key];
    if (
      !Array.isArray(raw) ||
      raw.some(
        (item, index) =>
          !Object.prototype.hasOwnProperty.call(raw, index) ||
          typeof item !== "string",
      )
    ) {
      return failure("SOURCE_INVALID", `repository ${key} paths are invalid`);
    }
    const sorted = [...new Set(raw as string[])].sort(compareUtf16);
    if (sorted.length !== raw.length || sorted.some((item, index) => item !== raw[index])) {
      return failure("SOURCE_INVALID", `repository ${key} paths are not canonical`);
    }
    lists[key] = sorted;
  }
  return success({
    available: true,
    directory: path.normalize(value.directory),
    head: value.head as string | null,
    branch: value.branch as string | null,
    upstream: value.upstream as string | null,
    staged: lists.staged as string[],
    modified: lists.modified as string[],
    untracked: lists.untracked as string[],
  });
}

function storedRepositoryJson(value: StoredCheckpointRepository): JsonValue {
  return {
    name: value.name,
    cwd: value.cwd,
    beforeFingerprint: value.beforeFingerprint,
    branchRef: value.branchRef,
    head: value.head,
    snapshotFile: value.snapshotFile,
    snapshotSha256: value.snapshotSha256,
  };
}

function storedCheckpointProjection(value: Omit<StoredCheckpoint, "fingerprint">): JsonValue {
  return {
    schema: value.schema,
    id: value.id,
    project: {
      cwd: value.project.cwd,
      docsRoot: value.project.docsRoot,
      metaRoot: value.project.metaRoot,
    },
    createdAt: value.createdAt,
    paths: [...value.paths],
    host: repositoryStateJson(value.host),
    docs: repositoryStateJson(value.docs),
    repositories: value.repositories.map(storedRepositoryJson),
  };
}

function storedCheckpointJson(value: StoredCheckpoint): JsonValue {
  return {
    ...(storedCheckpointProjection(value) as { [key: string]: JsonValue }),
    fingerprint: value.fingerprint,
  };
}

function checkpointProjection(value: Checkpoint): JsonValue {
  return {
    id: value.id,
    project: {
      cwd: value.project.cwd,
      docsRoot: value.project.docsRoot,
      metaRoot: value.project.metaRoot,
    },
    fingerprint: value.fingerprint,
    host: repositoryStateJson(value.host),
    docs: repositoryStateJson(value.docs),
    paths: [...value.paths],
    restoreRef: value.restoreRef,
    createdAt: value.createdAt,
    repositories: value.repositories.map((repository) => ({
      name: repository.name,
      cwd: repository.cwd,
      beforeFingerprint: repository.beforeFingerprint,
      branchRef: repository.branchRef,
      head: repository.head,
      restoreRef: repository.restoreRef,
      snapshotSha256: repository.snapshotSha256,
    })),
  };
}

function sameProject(
  left: Protocol.ProjectContext,
  right: Protocol.ProjectContext,
): boolean {
  return (
    samePath(left.cwd, right.cwd) &&
    samePath(left.docsRoot, right.docsRoot) &&
    samePath(left.metaRoot, right.metaRoot)
  );
}

async function readScopedBytes(input: {
  root: Protocol.AbsolutePath;
  path: Protocol.ProjectPath;
  missingCode?: Protocol.ErrorCode;
}): Protocol.AsyncResult<Uint8Array> {
  const state = await readBytes({ scope: { root: input.root }, path: input.path });
  if (!state.ok) return state;
  if (state.data.state === "absent") {
    return failure(
      input.missingCode ?? "SOURCE_MISSING",
      `checkpoint file is missing: ${input.path}`,
      { file: input.path },
    );
  }
  if (state.data.state === "unreadable") {
    return failure("READ_FAILED", state.data.issue.message, {
      issues: [state.data.issue],
      file: input.path,
    });
  }
  return success(new Uint8Array(state.data.bytes));
}

function decodeCanonicalJson(bytes: Uint8Array, file: string): Protocol.Result<unknown> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    return failure("SOURCE_INVALID", `checkpoint file is not UTF-8: ${errorMessage(error)}`, {
      file,
    });
  }
  if (!text.endsWith("\n") || text.endsWith("\n\n")) {
    return failure("SOURCE_INVALID", "checkpoint JSON must end with one LF", { file });
  }
  try {
    return success(JSON.parse(text.slice(0, -1)) as unknown);
  } catch (error) {
    return failure("SOURCE_INVALID", `checkpoint JSON is invalid: ${errorMessage(error)}`, {
      file,
    });
  }
}

function parseStoredCheckpoint(value: unknown): Protocol.Result<StoredCheckpoint> {
  if (
    !hasExactKeys(value, [
      "schema",
      "id",
      "project",
      "createdAt",
      "paths",
      "host",
      "docs",
      "repositories",
      "fingerprint",
    ]) ||
    value.schema !== CHECKPOINT_SCHEMA ||
    typeof value.id !== "string" ||
    !CHECKPOINT_ID_PATTERN.test(value.id) ||
    typeof value.createdAt !== "string" ||
    Number.isNaN(Date.parse(value.createdAt)) ||
    typeof value.fingerprint !== "string" ||
    !SHA256_PATTERN.test(value.fingerprint)
  ) {
    return failure("SOURCE_INVALID", "checkpoint manifest header is invalid");
  }
  const project = canonicalProject(value.project);
  if (!project.ok) return failure("SOURCE_INVALID", project.error);
  const paths = normalizeProjectPaths(project.data, value.paths, "checkpoint.paths");
  if (!paths.ok) return failure("SOURCE_INVALID", paths.error);
  const rawPaths = value.paths as unknown[];
  if (
    !Array.isArray(value.paths) ||
    paths.data.paths.some((item, index) => item !== rawPaths[index])
  ) {
    return failure("SOURCE_INVALID", "checkpoint paths are not canonical");
  }
  const host = parseRepositoryState(value.host);
  if (!host.ok) return host;
  const docs = parseRepositoryState(value.docs);
  if (!docs.ok || !docs.data.available) {
    return docs.ok
      ? failure("SOURCE_INVALID", "checkpoint docs repository is unavailable")
      : docs;
  }
  if (!Array.isArray(value.repositories)) {
    return failure("SOURCE_INVALID", "checkpoint repositories are invalid");
  }
  const repositories: StoredCheckpointRepository[] = [];
  const names = new Set<RepositoryName>();
  for (let index = 0; index < value.repositories.length; index += 1) {
    const item = value.repositories[index];
    if (
      !hasExactKeys(item, [
        "name",
        "cwd",
        "beforeFingerprint",
        "branchRef",
        "head",
        "snapshotFile",
        "snapshotSha256",
      ]) ||
      (item.name !== "host" && item.name !== "docs") ||
      names.has(item.name) ||
      typeof item.cwd !== "string" ||
      !path.isAbsolute(item.cwd) ||
      typeof item.beforeFingerprint !== "string" ||
      !SHA256_PATTERN.test(item.beforeFingerprint) ||
      (item.branchRef !== null && typeof item.branchRef !== "string") ||
      (item.head !== null &&
        (typeof item.head !== "string" || !OBJECT_ID_PATTERN.test(item.head))) ||
      typeof item.snapshotFile !== "string" ||
      item.snapshotFile.length === 0 ||
      path.isAbsolute(item.snapshotFile) ||
      /[*?]/u.test(item.snapshotFile) ||
      typeof item.snapshotSha256 !== "string" ||
      !SHA256_PATTERN.test(item.snapshotSha256)
    ) {
      return failure("SOURCE_INVALID", `checkpoint repositories[${index}] is invalid`);
    }
    names.add(item.name);
    repositories.push({
      name: item.name,
      cwd: path.normalize(item.cwd),
      beforeFingerprint: item.beforeFingerprint,
      branchRef: item.branchRef as string | null,
      head: item.head as string | null,
      snapshotFile: item.snapshotFile,
      snapshotSha256: item.snapshotSha256,
    });
  }
  if (!names.has("docs") || (host.data.available !== names.has("host"))) {
    return failure("SOURCE_INVALID", "checkpoint repository list does not match states");
  }
  repositories.sort((left, right) =>
    left.name === right.name ? 0 : left.name === "host" ? -1 : 1,
  );
  const draft = {
    schema: CHECKPOINT_SCHEMA,
    id: value.id,
    project: project.data,
    createdAt: value.createdAt,
    paths: paths.data.paths,
    host: host.data,
    docs: docs.data,
    repositories,
  };
  const fingerprint = sha256(canonicalBytes(storedCheckpointProjection(draft)));
  if (fingerprint !== value.fingerprint) {
    return failure("SOURCE_INVALID", "checkpoint fingerprint is invalid");
  }
  return success({ ...draft, fingerprint });
}

async function loadCheckpoint(input: {
  project: Protocol.ProjectContext;
  restoreRef: Protocol.AbsolutePath;
  expected?: Checkpoint;
}): Protocol.AsyncResult<LoadedCheckpoint> {
  const project = canonicalProject(input.project);
  if (!project.ok) return project;
  if (typeof input.restoreRef !== "string" || !path.isAbsolute(input.restoreRef)) {
    return failure("INVALID_PATH", "checkpoint restoreRef must be absolute", {
      field: "checkpoint.restoreRef",
    });
  }
  const roots = await Transactions.resolveRepositoryStorageRoots({ project: project.data });
  if (!roots.ok) return roots;
  const manifestPath = normalizePath({
    scope: { root: roots.data.checkpointRoot },
    path: path.relative(roots.data.checkpointRoot, input.restoreRef),
  });
  if (!manifestPath.ok || !samePath(manifestPath.data.absolute, input.restoreRef)) {
    return failure("INVALID_PATH", "checkpoint restoreRef is outside checkpointRoot", {
      field: "checkpoint.restoreRef",
    });
  }
  const manifestBytes = await readScopedBytes({
    root: roots.data.checkpointRoot,
    path: manifestPath.data.relative,
  });
  if (!manifestBytes.ok) return manifestBytes;
  const decoded = decodeCanonicalJson(manifestBytes.data, manifestPath.data.relative);
  if (!decoded.ok) return decoded;
  const stored = parseStoredCheckpoint(decoded.data);
  if (!stored.ok) return stored;
  if (!sameProject(stored.data.project, project.data)) {
    return failure("SOURCE_INVALID", "checkpoint belongs to another project");
  }
  const expectedManifest = canonicalBytes(storedCheckpointJson(stored.data));
  if (!Buffer.from(expectedManifest).equals(Buffer.from(manifestBytes.data))) {
    return failure("SOURCE_INVALID", "checkpoint manifest is not canonical", {
      file: manifestPath.data.relative,
    });
  }
  const expectedPrefix = `records/${stored.data.id}/`;
  if (!manifestPath.data.relative.startsWith(expectedPrefix)) {
    return failure("SOURCE_INVALID", "checkpoint path does not match its identity");
  }
  const snapshots = new Map<RepositoryName, Transactions.RepositorySnapshot>();
  const repositories: CheckpointRepository[] = [];
  for (const repository of stored.data.repositories) {
    if (!repository.snapshotFile.startsWith(expectedPrefix)) {
      return failure("SOURCE_INVALID", "checkpoint snapshot path does not match identity");
    }
    const bytes = await readScopedBytes({
      root: roots.data.checkpointRoot,
      path: repository.snapshotFile,
    });
    if (!bytes.ok) return bytes;
    const snapshot = Transactions.decodeRepositorySnapshotBytes({
      bytes: bytes.data,
      expectedSha256: repository.snapshotSha256,
    });
    if (!snapshot.ok) return snapshot;
    if (
      !sameProject(snapshot.data.project, project.data) ||
      !samePath(snapshot.data.cwd, repository.cwd) ||
      snapshot.data.fingerprint !== repository.beforeFingerprint ||
      snapshot.data.branchRef !== repository.branchRef ||
      snapshot.data.head !== repository.head
    ) {
      return failure("SOURCE_INVALID", `checkpoint ${repository.name} snapshot is inconsistent`);
    }
    snapshots.set(repository.name, snapshot.data);
    repositories.push({
      name: repository.name,
      cwd: repository.cwd,
      beforeFingerprint: repository.beforeFingerprint,
      branchRef: repository.branchRef,
      head: repository.head,
      restoreRef: path.join(roots.data.checkpointRoot, ...repository.snapshotFile.split("/")),
      snapshotSha256: repository.snapshotSha256,
    });
  }
  const checkpoint: Checkpoint = {
    id: stored.data.id,
    project: stored.data.project,
    fingerprint: stored.data.fingerprint,
    host: cloneRepositoryState(stored.data.host),
    docs: cloneRepositoryState(stored.data.docs),
    paths: [...stored.data.paths],
    restoreRef: manifestPath.data.absolute,
    createdAt: stored.data.createdAt,
    repositories,
  };
  if (
    input.expected !== undefined &&
    canonicalJson(checkpointProjection(input.expected)) !==
      canonicalJson(checkpointProjection(checkpoint))
  ) {
    return failure("STALE_INPUT", "checkpoint input differs from its durable manifest");
  }
  return success({ checkpoint, snapshots, stored: stored.data });
}

function outcomeFailure(
  outcome: Transactions.Outcome,
  operation: string,
): Protocol.Failure {
  if (outcome.status === "partial") {
    return failure("RECOVERY_PENDING", `${operation} is incomplete`, {
      issues: outcome.issues,
      effect: "partial",
      recoveryId: outcome.recoveryId,
      retryable: true,
    });
  }
  return failure("GIT_FAILED", `${operation} failed and was rolled back`, {
    issues: outcome.issues,
    effect: "rolled-back",
    recoveryId: outcome.recoveryId,
    retryable: true,
  });
}

/** Capture and durably persist byte-complete finite repository before states. */
export async function captureRepositoryState(input: {
  project: Protocol.ProjectContext;
  paths: Protocol.ProjectPath[];
}): Protocol.AsyncResult<Checkpoint> {
  if (!isPlainRecord(input) || !hasOnlyKeys(input, ["project", "paths"])) {
    return failure("USAGE_ERROR", "captureRepositoryState input is invalid");
  }
  const observed = await observeRepositories({
    project: input.project,
    paths: input.paths,
  });
  if (!observed.ok) return observed;
  const roots = await Transactions.resolveRepositoryStorageRoots({
    project: observed.data.project,
  });
  if (!roots.ok) return roots;
  const storageScopeResult = await nearestExistingRealDirectory(
    roots.data.checkpointRoot,
  );
  if (!storageScopeResult.ok) return storageScopeResult;
  const storageScope = storageScopeResult.data;
  const storageContainer = path.dirname(path.dirname(roots.data.checkpointRoot));
  if (
    !samePath(
      storageContainer,
      path.dirname(path.dirname(roots.data.recoveryRoot)),
    )
  ) {
    return failure(
      "SOURCE_INVALID",
      "checkpoint and recovery roots must use one fixed storage parent",
    );
  }

  const encoded: { name: RepositoryName; value: Transactions.RepositorySnapshotBytes; snapshot: Transactions.RepositorySnapshot }[] = [];
  if (observed.data.hostSnapshot !== null) {
    const host = Transactions.encodeRepositorySnapshotBytes({
      snapshot: observed.data.hostSnapshot,
    });
    if (!host.ok) return host;
    encoded.push({ name: "host", value: host.data, snapshot: observed.data.hostSnapshot });
  }
  const docs = Transactions.encodeRepositorySnapshotBytes({
    snapshot: observed.data.docsSnapshot,
  });
  if (!docs.ok) return docs;
  encoded.push({ name: "docs", value: docs.data, snapshot: observed.data.docsSnapshot });

  const createdAt = new Date().toISOString();
  const id = `cp-${sha256(`${observed.data.sourceRevision}\n${createdAt}\n${crypto.randomUUID()}`)}`;
  const recordPrefix = `records/${id}`;
  const repositories: StoredCheckpointRepository[] = encoded.map((item) => ({
    name: item.name,
    cwd: item.snapshot.cwd,
    beforeFingerprint: item.snapshot.fingerprint,
    branchRef: item.snapshot.branchRef,
    head: item.snapshot.head,
    snapshotFile: `${recordPrefix}/${item.name}.snapshot.json`,
    snapshotSha256: item.value.sha256,
  }));
  const storedDraft = {
    schema: CHECKPOINT_SCHEMA,
    id,
    project: observed.data.project,
    createdAt,
    paths: observed.data.paths,
    host: observed.data.host,
    docs: observed.data.docs,
    repositories,
  };
  const stored: StoredCheckpoint = {
    ...storedDraft,
    fingerprint: sha256(canonicalBytes(storedCheckpointProjection(storedDraft))),
  };
  const manifestFile = `${recordPrefix}/checkpoint.json`;
  const manifestBytes = canonicalBytes(storedCheckpointJson(stored));
  const payloads = [
    ...encoded.map((item) => ({
      checkpointPath: `${recordPrefix}/${item.name}.snapshot.json`,
      bytes: new Uint8Array(item.value.bytes),
    })),
    { checkpointPath: manifestFile, bytes: manifestBytes },
  ].map((payload) => ({
    path: path
      .relative(
        storageScope,
        path.join(
          roots.data.checkpointRoot,
          ...payload.checkpointPath.split("/"),
        ),
      )
      .replace(/\\/gu, "/"),
    bytes: payload.bytes,
  }));
  const changes: Foundation.Write[] = [];
  for (const payload of payloads) {
    const before = await readBytes({
      scope: { root: storageScope },
      path: payload.path,
    });
    if (!before.ok) return before;
    if (before.data.state === "unreadable") {
      return failure("READ_FAILED", before.data.issue.message, {
        issues: [before.data.issue],
        file: payload.path,
      });
    }
    if (before.data.state === "loaded") {
      return failure("MUTATION_CONFLICT", `checkpoint target already exists: ${payload.path}`, {
        file: payload.path,
      });
    }
    changes.push({
      path: payload.path,
      before: { state: "absent" },
      action: "write",
      bytes: payload.bytes,
      afterMode: 0o600,
    });
  }
  const writeSet: Foundation.WriteSet = {
    scope: {
      root: storageScope,
      directoryMode: 0o700,
    },
    changes,
  };
  const mutationId = `project-checkpoint-${id.slice(3, 51)}`;
  const recipe: Transactions.MutationRecipe = {
    project: observed.data.project,
    requestFingerprint: stored.fingerprint,
    intent: {
      version: { kind: "baseline" },
      purpose: "project.checkpoint",
      sourceRevision: observed.data.sourceRevision,
    },
    fileSets: [writeSet],
    recoveryRoot: roots.data.recoveryRoot,
  };
  const plan = await Transactions.prepareMutation({ ...recipe, mutationId });
  if (!plan.ok) return plan;
  if ((plan.data.input.repositories?.length ?? 0) !== 0) {
    return failure("INTERNAL_ERROR", "checkpoint plan unexpectedly contains repository effects");
  }
  const preparedRecipe = Transactions.encodeMutationRecipeBytes({
    recipe: recipeFromPlan(plan.data),
  });
  if (!preparedRecipe.ok) return preparedRecipe;
  const preparedPlanFingerprint = plan.data.fingerprint;
  const revalidatePreparedIdentity = async (
    approval: Readonly<Foundation.OperationApproval>,
  ): Protocol.AsyncResult<{ revision: Protocol.Sha256 }> => {
    if (
      approval.expectedRevision !== observed.data.sourceRevision ||
      approval.purpose !== recipe.intent.purpose ||
      approval.version.kind !== recipe.intent.version.kind ||
      (approval.version.kind === "version" &&
        recipe.intent.version.kind === "version" &&
        approval.version.id !== recipe.intent.version.id) ||
      plan.data.fingerprint !== preparedPlanFingerprint
    ) {
      return failure("STALE_INPUT", "checkpoint operation identity changed after preparation");
    }
    const currentRecipe = Transactions.encodeMutationRecipeBytes({
      recipe: recipeFromPlan(plan.data),
    });
    if (!currentRecipe.ok) return currentRecipe;
    if (
      currentRecipe.data.sha256 !== preparedRecipe.data.sha256 ||
      !Buffer.from(currentRecipe.data.bytes).equals(
        Buffer.from(preparedRecipe.data.bytes),
      )
    ) {
      return failure("MUTATION_CONFLICT", "checkpoint Plan differs from its prepared recipe");
    }
    return success({ revision: observed.data.sourceRevision });
  };
  const execution = await withVerifiedOperation({
    authorize: async () =>
      success({
        project: observed.data.project,
        version: { kind: "baseline" },
        purpose: "project.checkpoint",
        expectedRevision: observed.data.sourceRevision,
        grants: plan.data.executionUses.map((use) => use.grant),
      }),
    revalidate: revalidatePreparedIdentity,
    execute: async (operation) => {
      const beforeWrite = await observeRepositories({
        project: observed.data.project,
        paths: observed.data.paths,
      });
      if (!beforeWrite.ok) return beforeWrite;
      if (beforeWrite.data.sourceRevision !== observed.data.sourceRevision) {
        return failure(
          "STALE_INPUT",
          "repository state changed before checkpoint persistence",
        );
      }
      const outcome = await Transactions.executeMutation({
        operation,
        plan: plan.data,
      });
      if (!outcome.ok || outcome.data.status !== "completed") return outcome;
      const afterWrite = await observeRepositories({
        project: observed.data.project,
        paths: observed.data.paths,
      });
      if (!afterWrite.ok) return afterWrite;
      if (afterWrite.data.sourceRevision !== observed.data.sourceRevision) {
        return failure(
          "STALE_INPUT",
          "repository state changed while checkpoint persistence completed",
          {
            effect: "partial",
            recoveryId: outcome.data.recoveryId,
            retryable: true,
          },
        );
      }
      return outcome;
    },
  });
  if (!execution.ok) return execution;
  if (execution.data.status !== "completed") {
    return outcomeFailure(execution.data, "repository checkpoint persistence");
  }
  const restoreRef = path.join(
    roots.data.checkpointRoot,
    ...manifestFile.split("/"),
  );
  const expected: Checkpoint = {
    id,
    project: observed.data.project,
    fingerprint: stored.fingerprint,
    host: observed.data.host,
    docs: observed.data.docs,
    paths: observed.data.paths,
    restoreRef,
    createdAt,
    repositories: repositories.map((repository) => ({
      name: repository.name,
      cwd: repository.cwd,
      beforeFingerprint: repository.beforeFingerprint,
      branchRef: repository.branchRef,
      head: repository.head,
      restoreRef: path.join(
        roots.data.checkpointRoot,
        ...repository.snapshotFile.split("/"),
      ),
      snapshotSha256: repository.snapshotSha256,
    })),
  };
  const loaded = await loadCheckpoint({
    project: observed.data.project,
    restoreRef,
    expected,
  });
  return loaded.ok ? success(loaded.data.checkpoint) : loaded;
}

function canonicalBefore(value: unknown, field: string): Protocol.Result<Foundation.Before> {
  if (hasExactKeys(value, ["state"]) && value.state === "absent") {
    return success({ state: "absent" });
  }
  if (
    hasExactKeys(value, ["state", "sha256"]) &&
    value.state === "loaded" &&
    typeof value.sha256 === "string" &&
    SHA256_PATTERN.test(value.sha256)
  ) {
    return success({ state: "loaded", sha256: value.sha256 });
  }
  return failure("USAGE_ERROR", `${field} is not an explicit Before state`, { field });
}

function isPermissionMode(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0o777;
}

function cloneWriteSet(
  value: unknown,
  field: string,
): Protocol.Result<Foundation.WriteSet> {
  if (!hasExactKeys(value, ["scope", "changes"])) {
    return failure("USAGE_ERROR", `${field} must contain scope and changes`, { field });
  }
  const hasDirectoryMode =
    isPlainRecord(value.scope) &&
    Object.prototype.hasOwnProperty.call(value.scope, "directoryMode");
  if (
    !isPlainRecord(value.scope) ||
    !hasOnlyKeys(value.scope, [
      "root",
      "allowRoot",
      ...(hasDirectoryMode ? ["directoryMode"] : []),
    ]) ||
    typeof value.scope.root !== "string" ||
    !path.isAbsolute(value.scope.root) ||
    (value.scope.allowRoot !== undefined &&
      typeof value.scope.allowRoot !== "boolean") ||
    (hasDirectoryMode && !isPermissionMode(value.scope.directoryMode)) ||
    !Array.isArray(value.changes)
  ) {
    return failure("USAGE_ERROR", `${field}.scope or changes are invalid`, { field });
  }
  const scope: Foundation.PathScope = {
    root: path.normalize(value.scope.root),
    ...(value.scope.allowRoot === undefined
      ? {}
      : { allowRoot: value.scope.allowRoot }),
    ...(hasDirectoryMode
      ? { directoryMode: value.scope.directoryMode as number }
      : {}),
  };
  const changes: Foundation.Write[] = [];
  const identities = new Set<string>();
  for (let index = 0; index < value.changes.length; index += 1) {
    const raw = value.changes[index];
    const changeField = `${field}.changes[${index}]`;
    if (!isPlainRecord(raw) || typeof raw.action !== "string") {
      return failure("USAGE_ERROR", `${changeField} is invalid`, { field: changeField });
    }
    const hasAfterMode = Object.prototype.hasOwnProperty.call(raw, "afterMode");
    const write = raw.action === "write";
    if (
      (!write && raw.action !== "delete") ||
      !hasExactKeys(
        raw,
        write
          ? hasAfterMode
            ? ["path", "before", "action", "bytes", "afterMode"]
            : ["path", "before", "action", "bytes"]
          : ["path", "before", "action"],
      ) ||
      typeof raw.path !== "string" ||
      /[*?]/u.test(raw.path)
    ) {
      return failure("USAGE_ERROR", `${changeField} has invalid fields`, {
        field: changeField,
      });
    }
    const normalized = normalizePath({ scope, path: raw.path });
    if (!normalized.ok) return normalized;
    if (normalized.data.relative === "" || identities.has(normalized.data.identity)) {
      return failure("INVALID_PATH", `${changeField}.path is duplicated or identifies root`, {
        field: `${changeField}.path`,
      });
    }
    identities.add(normalized.data.identity);
    const before = canonicalBefore(raw.before, `${changeField}.before`);
    if (!before.ok) return before;
    if (!write) {
      changes.push({
        path: normalized.data.relative,
        before: before.data,
        action: "delete",
      });
      continue;
    }
    if (!(raw.bytes instanceof Uint8Array)) {
      return failure("USAGE_ERROR", `${changeField}.bytes must be Uint8Array`, {
        field: `${changeField}.bytes`,
      });
    }
    if (hasAfterMode && !isPermissionMode(raw.afterMode)) {
      return failure("USAGE_ERROR", `${changeField}.afterMode is invalid`, {
        field: `${changeField}.afterMode`,
      });
    }
    changes.push({
      path: normalized.data.relative,
      before: before.data,
      action: "write",
      bytes: new Uint8Array(raw.bytes),
      ...(hasAfterMode ? { afterMode: raw.afterMode as number } : {}),
    });
  }
  return success({ scope, changes });
}

function cloneWriteSets(
  values: unknown,
  field = "bindingWrites",
): Protocol.Result<Foundation.WriteSet[]> {
  if (!Array.isArray(values)) {
    return failure("USAGE_ERROR", `${field} must be an array`, { field });
  }
  const output: Foundation.WriteSet[] = [];
  for (let index = 0; index < values.length; index += 1) {
    const writeSet = cloneWriteSet(values[index], `${field}[${index}]`);
    if (!writeSet.ok) return writeSet;
    output.push(writeSet.data);
  }
  return success(output);
}

function normalizeRepositoryPaths(
  root: Protocol.AbsolutePath,
  values: unknown,
  field: string,
): Protocol.Result<Protocol.ProjectPath[]> {
  if (!Array.isArray(values)) {
    return failure("USAGE_ERROR", `${field} must be an array`, { field });
  }
  const output: string[] = [];
  const identities = new Set<string>();
  for (let index = 0; index < values.length; index += 1) {
    const candidate = values[index];
    if (
      !Object.prototype.hasOwnProperty.call(values, index) ||
      typeof candidate !== "string" ||
      candidate.length === 0 ||
      /[*?]/u.test(candidate)
    ) {
      return failure("INVALID_PATH", `${field}[${index}] must be a concrete path`, {
        field: `${field}[${index}]`,
      });
    }
    const normalized = normalizePath({ scope: { root }, path: candidate });
    if (!normalized.ok) return normalized;
    if (normalized.data.relative === "" || identities.has(normalized.data.identity)) {
      return failure("INVALID_PATH", `${field}[${index}] is duplicated or identifies root`, {
        field: `${field}[${index}]`,
      });
    }
    identities.add(normalized.data.identity);
    output.push(normalized.data.relative);
  }
  output.sort(compareUtf16);
  return success(output);
}

function cloneRepositoryChange(
  project: Protocol.ProjectContext,
  value: unknown,
  field: string,
): Protocol.Result<Transactions.RepositoryChange> {
  if (!isPlainRecord(value) || typeof value.action !== "string") {
    return failure("USAGE_ERROR", `${field} is invalid`, { field });
  }
  const action = value.action;
  const keys =
    action === "commit"
      ? ["id", "cwd", "beforeFingerprint", "paths", "action", "message"]
      : action === "commit-specification"
        ? ["id", "cwd", "beforeFingerprint", "paths", "action", "message", "specification"]
        : action === "restore"
          ? ["id", "cwd", "beforeFingerprint", "paths", "action", "targetCommit"]
          : action === "restore-bound-code"
            ? ["id", "cwd", "beforeFingerprint", "paths", "action", "bindingSource"]
            : [];
  if (
    keys.length === 0 ||
    !hasExactKeys(value, keys) ||
    typeof value.id !== "string" ||
    !STEP_ID_PATTERN.test(value.id) ||
    typeof value.cwd !== "string" ||
    !path.isAbsolute(value.cwd) ||
    typeof value.beforeFingerprint !== "string" ||
    !SHA256_PATTERN.test(value.beforeFingerprint)
  ) {
    return failure("USAGE_ERROR", `${field} header is invalid`, { field });
  }
  const docsCwd = path.dirname(project.docsRoot);
  const cwd = path.normalize(value.cwd);
  if (!samePath(cwd, project.cwd) && !samePath(cwd, docsCwd)) {
    return failure("INVALID_PATH", `${field}.cwd is not a project repository`, {
      field: `${field}.cwd`,
    });
  }
  const paths = normalizeRepositoryPaths(cwd, value.paths, `${field}.paths`);
  if (!paths.ok) return paths;
  const common = {
    id: value.id,
    cwd,
    beforeFingerprint: value.beforeFingerprint,
    paths: paths.data,
  };
  if (action === "commit") {
    if (typeof value.message !== "string" || value.message.trim().length === 0) {
      return failure("USAGE_ERROR", `${field}.message must be non-empty`);
    }
    return success({ ...common, action: "commit", message: value.message });
  }
  if (action === "restore") {
    if (typeof value.targetCommit !== "string" || !OBJECT_ID_PATTERN.test(value.targetCommit)) {
      return failure("USAGE_ERROR", `${field}.targetCommit is invalid`);
    }
    return success({ ...common, action: "restore", targetCommit: value.targetCommit });
  }
  if (action === "commit-specification") {
    if (
      typeof value.message !== "string" ||
      value.message.trim().length === 0 ||
      !hasExactKeys(value.specification, [
        "version",
        "metadataPath",
        "expectedCodeCommit",
        "branchRef",
        "expectedHead",
      ]) ||
      typeof value.specification.version !== "string" ||
      !VERSION_PATTERN.test(value.specification.version) ||
      typeof value.specification.metadataPath !== "string" ||
      typeof value.specification.branchRef !== "string" ||
      !value.specification.branchRef.startsWith("refs/heads/") ||
      (value.specification.expectedHead !== null &&
        (typeof value.specification.expectedHead !== "string" ||
          !OBJECT_ID_PATTERN.test(value.specification.expectedHead))) ||
      (value.specification.expectedCodeCommit !== null &&
        (typeof value.specification.expectedCodeCommit !== "string" ||
          !OBJECT_ID_PATTERN.test(value.specification.expectedCodeCommit)))
    ) {
      return failure("USAGE_ERROR", `${field}.specification is invalid`);
    }
    const metadata = normalizeRepositoryPaths(
      cwd,
      [value.specification.metadataPath],
      `${field}.specification.metadataPath`,
    );
    if (!metadata.ok || !paths.data.includes(metadata.data[0] as string)) {
      return failure("INVALID_PATH", `${field}.metadataPath must be included in paths`);
    }
    return success({
      ...common,
      action: "commit-specification",
      message: value.message,
      specification: {
        version: value.specification.version,
        metadataPath: metadata.data[0] as string,
        expectedCodeCommit: value.specification.expectedCodeCommit as string | null,
        branchRef: value.specification.branchRef,
        expectedHead: value.specification.expectedHead as string | null,
      },
    });
  }
  if (
    !hasExactKeys(value.bindingSource, [
      "afterStep",
      "docsDirectory",
      "version",
      "metadataPath",
      "docsCommit",
      "expectedCodeCommit",
    ]) ||
    typeof value.bindingSource.afterStep !== "string" ||
    !STEP_ID_PATTERN.test(value.bindingSource.afterStep) ||
    typeof value.bindingSource.docsDirectory !== "string" ||
    !samePath(value.bindingSource.docsDirectory, docsCwd) ||
    typeof value.bindingSource.version !== "string" ||
    !VERSION_PATTERN.test(value.bindingSource.version) ||
    typeof value.bindingSource.metadataPath !== "string" ||
    typeof value.bindingSource.docsCommit !== "string" ||
    !OBJECT_ID_PATTERN.test(value.bindingSource.docsCommit) ||
    typeof value.bindingSource.expectedCodeCommit !== "string" ||
    !OBJECT_ID_PATTERN.test(value.bindingSource.expectedCodeCommit)
  ) {
    return failure("USAGE_ERROR", `${field}.bindingSource is invalid`);
  }
  const metadata = normalizeRepositoryPaths(
    docsCwd,
    [value.bindingSource.metadataPath],
    `${field}.bindingSource.metadataPath`,
  );
  if (!metadata.ok) return metadata;
  return success({
    ...common,
    action: "restore-bound-code",
    bindingSource: {
      afterStep: value.bindingSource.afterStep,
      docsDirectory: docsCwd,
      version: value.bindingSource.version,
      metadataPath: metadata.data[0] as string,
      docsCommit: value.bindingSource.docsCommit,
      expectedCodeCommit: value.bindingSource.expectedCodeCommit,
    },
  });
}

function gitCommitExists(cwd: string, commit: string): Protocol.Result<null> {
  const result = runGitSync(cwd, ["cat-file", "-e", `${commit}^{commit}`], {
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  return result.status === 0
    ? success(null)
    : failure("REVERT_PRECHECK_FAILED", `Git commit is unavailable: ${commit}`, {
        file: cwd,
      });
}

function tagMustBeAbsent(cwd: string, version: string): Protocol.Result<null> {
  const result = runGitSync(
    cwd,
    ["show-ref", "--verify", "--quiet", `refs/tags/${version}`],
    { env: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
  );
  if (result.status === 1) return success(null);
  if (result.status === 0) {
    return failure("REVERT_PRECHECK_FAILED", `Git tag already exists: ${version}`, {
      file: cwd,
    });
  }
  return failure("GIT_FAILED", `Unable to inspect Git tag ${version}`, { file: cwd });
}

function tagMustResolveTo(
  cwd: string,
  tag: string,
  commit: string,
): Protocol.Result<null> {
  if (!VERSION_PATTERN.test(tag)) {
    return failure("SOURCE_INVALID", `docsAnchor is not a short version tag: ${tag}`);
  }
  const result = runGitSync(cwd, ["rev-parse", `refs/tags/${tag}^{commit}`], {
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.status !== 0) {
    return failure("REVERT_PRECHECK_FAILED", `Git tag is unavailable: ${tag}`, {
      file: cwd,
    });
  }
  return result.stdout.trim() === commit
    ? success(null)
    : failure("SOURCE_INVALID", `Git tag ${tag} does not identify ${commit}`, {
        file: cwd,
      });
}

function repositoryCoverage(
  project: Protocol.ProjectContext,
  repositories: readonly Transactions.RepositoryChange[],
  bindingWrites: readonly Foundation.WriteSet[],
): Protocol.Result<null> {
  const docsCwd = path.dirname(project.docsRoot);
  const pathSets = new Map<string, Set<string>>();
  for (const repository of repositories) {
    pathSets.set(
      pathIdentity(repository.cwd),
      new Set(
        repository.paths.map((relative) =>
          pathIdentity(path.resolve(repository.cwd, relative)),
        ),
      ),
    );
  }
  for (const writeSet of bindingWrites) {
    for (const change of writeSet.changes) {
      const normalized = normalizePath({ scope: writeSet.scope, path: change.path });
      if (!normalized.ok) return normalized;
      const docsRelative = path.relative(docsCwd, normalized.data.absolute);
      const hostRelative = path.relative(project.cwd, normalized.data.absolute);
      const repository =
        docsRelative !== "" &&
        !path.isAbsolute(docsRelative) &&
        docsRelative !== ".." &&
        !docsRelative.startsWith(`..${path.sep}`)
          ? docsCwd
          : hostRelative !== "" &&
              !path.isAbsolute(hostRelative) &&
              hostRelative !== ".." &&
              !hostRelative.startsWith(`..${path.sep}`)
            ? project.cwd
            : null;
      if (repository === null) continue;
      const covered = pathSets.get(pathIdentity(repository));
      if (covered !== undefined && !covered.has(pathIdentity(normalized.data.absolute))) {
        return failure(
          "REVERT_PRECHECK_FAILED",
          `Repository paths do not cover binding write ${change.path}`,
          { file: change.path },
        );
      }
    }
  }
  return success(null);
}

/** Validate one finite repository proposal without executing Git or file effects. */
export async function proposeRepositoryChange(
  input: RepositoryPlanInput,
): Protocol.AsyncResult<RepositoryProposal> {
  if (
    !isPlainRecord(input) ||
    !hasExactKeys(input, ["project", "action", "repositories", "bindingWrites"])
  ) {
    return failure("USAGE_ERROR", "repository proposal input is invalid");
  }
  const project = canonicalProject(input.project);
  if (!project.ok) return project;
  if (
    input.action !== "commit" &&
    input.action !== "restore" &&
    input.action !== "commit-specification" &&
    input.action !== "restore-version"
  ) {
    return failure("USAGE_ERROR", "repository proposal action is invalid", {
      field: "action",
    });
  }
  if (!Array.isArray(input.repositories)) {
    return failure("USAGE_ERROR", "repositories must be an array");
  }
  const repositories: Transactions.RepositoryChange[] = [];
  const ids = new Set<string>();
  const roots = new Set<string>();
  for (let index = 0; index < input.repositories.length; index += 1) {
    const change = cloneRepositoryChange(
      project.data,
      input.repositories[index],
      `repositories[${index}]`,
    );
    if (!change.ok) return change;
    if (ids.has(change.data.id) || roots.has(pathIdentity(change.data.cwd))) {
      return failure("USAGE_ERROR", "repository steps must have unique ids and roots");
    }
    ids.add(change.data.id);
    roots.add(pathIdentity(change.data.cwd));
    repositories.push(change.data);
  }
  const writes = cloneWriteSets(input.bindingWrites);
  if (!writes.ok) return writes;

  const docsCwd = path.dirname(project.data.docsRoot);
  if (
    (input.action === "commit" &&
      (repositories.length > 1 ||
        repositories.some(
          (change) => change.action !== "commit" || !samePath(change.cwd, project.data.cwd),
        ))) ||
    (input.action === "commit-specification" &&
      (repositories.length !== 1 ||
        repositories[0]?.action !== "commit-specification" ||
        !samePath(repositories[0].cwd, docsCwd))) ||
    (input.action === "restore" &&
      (repositories.length === 0 ||
        repositories.some((change) => change.action !== "restore"))) ||
    (input.action === "restore-version" &&
      (repositories.length !== 2 ||
        repositories[0]?.action !== "restore" ||
        !samePath(repositories[0].cwd, docsCwd) ||
        repositories[1]?.action !== "restore-bound-code" ||
        !samePath(repositories[1].cwd, project.data.cwd) ||
        repositories[1].bindingSource.afterStep !== repositories[0].id))
  ) {
    return failure("REVERT_PRECHECK_FAILED", "repository steps do not match the action");
  }

  for (const change of repositories) {
    const captured = await Transactions.captureRepositoryState({
      project: project.data,
      cwd: change.cwd,
      paths: change.paths,
    });
    if (!captured.ok) return captured;
    if (captured.data.fingerprint !== change.beforeFingerprint) {
      return failure("STALE_INPUT", `Repository before state changed: ${change.cwd}`, {
        file: change.cwd,
      });
    }
    if (change.action === "restore") {
      const target = gitCommitExists(change.cwd, change.targetCommit);
      if (!target.ok) return target;
    } else if (change.action === "restore-bound-code") {
      const target = gitCommitExists(change.cwd, change.bindingSource.expectedCodeCommit);
      if (!target.ok) return target;
    } else if (change.action === "commit-specification") {
      const tag = tagMustBeAbsent(change.cwd, change.specification.version);
      if (!tag.ok) return tag;
    }
  }
  const coverage = repositoryCoverage(project.data, repositories, writes.data);
  if (!coverage.ok) return coverage;
  return success({
    repositories,
    bindingWrites: writes.data,
    issues: [],
  });
}

function canonicalLayout(
  value: unknown,
  docsCwd: string,
  field: string,
): Protocol.Result<VersionRepositoryLayout> {
  if (
    !hasExactKeys(value, ["version", "metadataPath"]) ||
    typeof value.version !== "string" ||
    !VERSION_PATTERN.test(value.version) ||
    typeof value.metadataPath !== "string"
  ) {
    return failure("USAGE_ERROR", `${field} is invalid`, { field });
  }
  const metadata = normalizeRepositoryPaths(
    docsCwd,
    [value.metadataPath],
    `${field}.metadataPath`,
  );
  return metadata.ok
    ? success({ version: value.version, metadataPath: metadata.data[0] as string })
    : metadata;
}

function canonicalTarget(
  value: unknown,
  docsCwd: string,
  field: string,
): Protocol.Result<MergedRepositoryTarget> {
  if (!hasExactKeys(value, ["version", "metadataPath", "binding"])) {
    return failure("USAGE_ERROR", `${field} is invalid`, { field });
  }
  const layout = canonicalLayout(
    { version: value.version, metadataPath: value.metadataPath },
    docsCwd,
    field,
  );
  if (!layout.ok) return layout;
  if (
    !hasExactKeys(value.binding, ["docsCommit", "hostCommit", "docsAnchor"]) ||
    typeof value.binding.docsCommit !== "string" ||
    !OBJECT_ID_PATTERN.test(value.binding.docsCommit) ||
    typeof value.binding.hostCommit !== "string" ||
    !OBJECT_ID_PATTERN.test(value.binding.hostCommit) ||
    typeof value.binding.docsAnchor !== "string" ||
    value.binding.docsAnchor !== layout.data.version
  ) {
    return failure("USAGE_ERROR", `${field}.binding is invalid`, {
      field: `${field}.binding`,
    });
  }
  return success({
    ...layout.data,
    binding: {
      docsCommit: value.binding.docsCommit,
      hostCommit: value.binding.hostCommit,
      docsAnchor: value.binding.docsAnchor,
    },
  });
}

function canonicalRequest(
  project: Protocol.ProjectContext,
  value: unknown,
): Protocol.Result<PreparedRepositoryRequest> {
  if (!isPlainRecord(value) || typeof value.kind !== "string") {
    return failure("USAGE_ERROR", "repository request is invalid", { field: "request" });
  }
  const docsCwd = path.dirname(project.docsRoot);
  if (value.kind === "bind-artifact") {
    if (
      !hasExactKeys(value, ["kind", "paths", "message"]) ||
      typeof value.message !== "string" ||
      value.message.trim().length === 0
    ) {
      return failure("USAGE_ERROR", "bind-artifact request is invalid");
    }
    const paths = normalizeProjectPaths(project, value.paths, "request.paths");
    if (!paths.ok) return paths;
    if (paths.data.docsPaths.length > 0) {
      return failure("INVALID_PATH", "bind-artifact paths must belong to the host repository");
    }
    return success({
      kind: "bind-artifact",
      paths: paths.data.hostPaths,
      message: value.message,
    });
  }
  if (value.kind === "commit-specification") {
    if (
      !hasExactKeys(value, ["kind", "docsPaths", "binding", "message", "layout"]) ||
      typeof value.message !== "string" ||
      value.message.trim().length === 0 ||
      !hasExactKeys(value.binding, ["hostCommit"]) ||
      (value.binding.hostCommit !== null &&
        (typeof value.binding.hostCommit !== "string" ||
          !OBJECT_ID_PATTERN.test(value.binding.hostCommit)))
    ) {
      return failure("USAGE_ERROR", "commit-specification request is invalid");
    }
    const docsPaths = normalizeRepositoryPaths(
      docsCwd,
      value.docsPaths,
      "request.docsPaths",
    );
    if (!docsPaths.ok) return docsPaths;
    const layout = canonicalLayout(value.layout, docsCwd, "request.layout");
    if (!layout.ok) return layout;
    if (!docsPaths.data.includes(layout.data.metadataPath)) {
      return failure("INVALID_PATH", "request.layout.metadataPath must be in docsPaths");
    }
    return success({
      kind: "commit-specification",
      docsPaths: docsPaths.data,
      binding: { hostCommit: value.binding.hostCommit as string | null },
      message: value.message,
      layout: layout.data,
    });
  }
  if (value.kind === "restore-repositories") {
    if (
      !hasExactKeys(value, ["kind", "target", "scope", "paths"]) ||
      (value.scope !== "both" && value.scope !== "docs" && value.scope !== "host")
    ) {
      return failure("USAGE_ERROR", "restore-repositories request is invalid");
    }
    const target = canonicalTarget(value.target, docsCwd, "request.target");
    if (!target.ok) return target;
    const paths = normalizeProjectPaths(project, value.paths, "request.paths");
    if (!paths.ok) return paths;
    if (
      (value.scope === "docs" && paths.data.hostPaths.length > 0) ||
      (value.scope === "host" && paths.data.docsPaths.length > 0)
    ) {
      return failure("INVALID_PATH", "restore paths do not match the requested scope");
    }
    if (
      (value.scope === "both" || value.scope === "docs") &&
      !paths.data.docsPaths.includes(target.data.metadataPath)
    ) {
      return failure("REVERT_PRECHECK_FAILED", "docs restore paths must include metadataPath");
    }
    return success({
      kind: "restore-repositories",
      target: target.data,
      scope: value.scope,
      paths: paths.data.paths,
    });
  }
  return failure("USAGE_ERROR", "repository request kind is invalid", {
    field: "request.kind",
  });
}

function requestJson(value: PreparedRepositoryRequest): JsonValue {
  if (value.kind === "bind-artifact") {
    return { kind: value.kind, paths: [...value.paths], message: value.message };
  }
  if (value.kind === "commit-specification") {
    return {
      kind: value.kind,
      docsPaths: [...value.docsPaths],
      binding: { hostCommit: value.binding.hostCommit },
      message: value.message,
      layout: {
        version: value.layout.version,
        metadataPath: value.layout.metadataPath,
      },
    };
  }
  return {
    kind: value.kind,
    target: {
      version: value.target.version,
      metadataPath: value.target.metadataPath,
      binding: { ...value.target.binding },
    },
    scope: value.scope,
    paths: [...value.paths],
  };
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function repositoryStepId(input: JsonValue): string {
  return `repo-${sha256(canonicalBytes(input)).slice(0, 48)}`;
}

function checkpointRepository(
  checkpoint: LoadedCheckpoint,
  name: RepositoryName,
): Protocol.Result<{
  record: CheckpointRepository;
  snapshot: Transactions.RepositorySnapshot;
}> {
  const record = checkpoint.checkpoint.repositories.find((item) => item.name === name);
  const snapshot = checkpoint.snapshots.get(name);
  if (record === undefined || snapshot === undefined) {
    return failure("REVERT_PRECHECK_FAILED", `${name} repository checkpoint is unavailable`);
  }
  return success({ record, snapshot });
}

function planAction(request: PreparedRepositoryRequest): RepositoryPlanInput["action"] {
  if (request.kind === "bind-artifact") return "commit";
  if (request.kind === "commit-specification") return "commit-specification";
  return request.scope === "both" ? "restore-version" : "restore";
}

/** Build a pure request + MutationRecipe package without assigning a mutation id. */
export async function planRepositoryOperation(
  input: PlanRepositoryOperationInput,
): Protocol.AsyncResult<PreparedRepositoryOperation> {
  if (
    !isPlainRecord(input) ||
    !hasExactKeys(input, [
      "project",
      "checkpoint",
      "requestFingerprint",
      "sourceRevision",
      "version",
      "bindingWrites",
      "request",
    ])
  ) {
    return failure("USAGE_ERROR", "planRepositoryOperation input is invalid");
  }
  const project = canonicalProject(input.project);
  if (!project.ok) return project;
  if (
    typeof input.requestFingerprint !== "string" ||
    !SHA256_PATTERN.test(input.requestFingerprint) ||
    typeof input.sourceRevision !== "string" ||
    !SHA256_PATTERN.test(input.sourceRevision)
  ) {
    return failure("USAGE_ERROR", "requestFingerprint and sourceRevision must be SHA-256");
  }
  const version = canonicalVersion(input.version);
  if (!version.ok) return version;
  if (!isPlainRecord(input.checkpoint) || typeof input.checkpoint.restoreRef !== "string") {
    return failure("USAGE_ERROR", "checkpoint is invalid");
  }
  const loaded = await loadCheckpoint({
    project: project.data,
    restoreRef: input.checkpoint.restoreRef,
    expected: input.checkpoint,
  });
  if (!loaded.ok) return loaded;
  const request = canonicalRequest(project.data, input.request);
  if (!request.ok) return request;
  const writes = cloneWriteSets(input.bindingWrites);
  if (!writes.ok) return writes;
  const docsCwd = path.dirname(project.data.docsRoot);
  const repositories: Transactions.RepositoryChange[] = [];

  if (request.data.kind === "bind-artifact") {
    if (loaded.data.checkpoint.host.available) {
      const host = checkpointRepository(loaded.data, "host");
      if (!host.ok) return host;
      if (!sameStringArray(host.data.snapshot.paths, request.data.paths)) {
        return failure("REVERT_PRECHECK_FAILED", "host checkpoint paths differ from request");
      }
      repositories.push({
        id: repositoryStepId({
          kind: request.data.kind,
          cwd: project.data.cwd,
          paths: request.data.paths,
          requestFingerprint: input.requestFingerprint,
        }),
        cwd: project.data.cwd,
        beforeFingerprint: host.data.record.beforeFingerprint,
        paths: [...request.data.paths],
        action: "commit",
        message: request.data.message,
      });
    }
  } else if (request.data.kind === "commit-specification") {
    const docs = checkpointRepository(loaded.data, "docs");
    if (!docs.ok) return docs;
    if (!sameStringArray(docs.data.snapshot.paths, request.data.docsPaths)) {
      return failure("REVERT_PRECHECK_FAILED", "docs checkpoint paths differ from request");
    }
    if (docs.data.record.branchRef === null) {
      return failure("REVERT_PRECHECK_FAILED", "docs repository must be on a branch");
    }
    repositories.push({
      id: repositoryStepId({
        kind: request.data.kind,
        cwd: docsCwd,
        paths: request.data.docsPaths,
        requestFingerprint: input.requestFingerprint,
      }),
      cwd: docsCwd,
      beforeFingerprint: docs.data.record.beforeFingerprint,
      paths: [...request.data.docsPaths],
      action: "commit-specification",
      message: request.data.message,
      specification: {
        version: request.data.layout.version,
        metadataPath: request.data.layout.metadataPath,
        expectedCodeCommit: request.data.binding.hostCommit,
        branchRef: docs.data.record.branchRef,
        expectedHead: docs.data.record.head,
      },
    });
  } else {
    const split = normalizeProjectPaths(project.data, request.data.paths, "request.paths");
    if (!split.ok) return split;
    const docsTag = tagMustResolveTo(
      docsCwd,
      request.data.target.binding.docsAnchor,
      request.data.target.binding.docsCommit,
    );
    if (!docsTag.ok) return docsTag;
    let docsStep: Extract<Transactions.RepositoryChange, { action: "restore" }> | null = null;
    if (request.data.scope === "both" || request.data.scope === "docs") {
      const docs = checkpointRepository(loaded.data, "docs");
      if (!docs.ok) return docs;
      if (!sameStringArray(docs.data.snapshot.paths, split.data.docsPaths)) {
        return failure("REVERT_PRECHECK_FAILED", "docs checkpoint paths differ from restore request");
      }
      docsStep = {
        id: repositoryStepId({
          kind: "restore-docs",
          cwd: docsCwd,
          paths: split.data.docsPaths,
          target: request.data.target.binding.docsCommit,
          requestFingerprint: input.requestFingerprint,
        }),
        cwd: docsCwd,
        beforeFingerprint: docs.data.record.beforeFingerprint,
        paths: split.data.docsPaths,
        action: "restore",
        targetCommit: request.data.target.binding.docsCommit,
      };
      repositories.push(docsStep);
    }
    if (request.data.scope === "both" || request.data.scope === "host") {
      const host = checkpointRepository(loaded.data, "host");
      if (!host.ok) return host;
      if (!sameStringArray(host.data.snapshot.paths, split.data.hostPaths)) {
        return failure("REVERT_PRECHECK_FAILED", "host checkpoint paths differ from restore request");
      }
      if (request.data.scope === "both") {
        if (docsStep === null) {
          return failure("INTERNAL_ERROR", "both restore is missing the docs step");
        }
        repositories.push({
          id: repositoryStepId({
            kind: "restore-bound-host",
            cwd: project.data.cwd,
            paths: split.data.hostPaths,
            target: request.data.target.binding.hostCommit,
            requestFingerprint: input.requestFingerprint,
          }),
          cwd: project.data.cwd,
          beforeFingerprint: host.data.record.beforeFingerprint,
          paths: split.data.hostPaths,
          action: "restore-bound-code",
          bindingSource: {
            afterStep: docsStep.id,
            docsDirectory: docsCwd,
            version: request.data.target.version,
            metadataPath: request.data.target.metadataPath,
            docsCommit: request.data.target.binding.docsCommit,
            expectedCodeCommit: request.data.target.binding.hostCommit,
          },
        });
      } else {
        repositories.push({
          id: repositoryStepId({
            kind: "restore-host",
            cwd: project.data.cwd,
            paths: split.data.hostPaths,
            target: request.data.target.binding.hostCommit,
            requestFingerprint: input.requestFingerprint,
          }),
          cwd: project.data.cwd,
          beforeFingerprint: host.data.record.beforeFingerprint,
          paths: split.data.hostPaths,
          action: "restore",
          targetCommit: request.data.target.binding.hostCommit,
        });
      }
    }
  }

  const proposal = await proposeRepositoryChange({
    project: project.data,
    action: planAction(request.data),
    repositories,
    bindingWrites: writes.data,
  });
  if (!proposal.ok) return proposal;
  const roots = await Transactions.resolveRepositoryStorageRoots({ project: project.data });
  if (!roots.ok) return roots;
  const purpose: Transactions.MutationPurpose =
    request.data.kind === "bind-artifact"
      ? "version.confirm"
      : request.data.kind === "commit-specification"
        ? "version.merge"
        : "version.revert";
  const recipe: Transactions.MutationRecipe = {
    project: project.data,
    requestFingerprint: input.requestFingerprint,
    intent: {
      version: version.data,
      purpose,
      sourceRevision: input.sourceRevision,
    },
    fileSets: proposal.data.bindingWrites,
    ...(proposal.data.repositories.length === 0
      ? {}
      : { repositories: proposal.data.repositories }),
    recoveryRoot: roots.data.recoveryRoot,
  };
  const encoded = Transactions.encodeMutationRecipeBytes({ recipe });
  if (!encoded.ok) return encoded;
  const fingerprint = sha256(
    canonicalBytes({
      protocol: "ait-prepared-repository-operation/1",
      request: requestJson(request.data),
      recipeSha256: encoded.data.sha256,
    }),
  );
  return success({
    request: request.data,
    recipe,
    fingerprint,
  });
}

function recipeFromPlan(plan: Transactions.Plan): Transactions.MutationRecipe {
  return {
    project: plan.input.project,
    requestFingerprint: plan.input.requestFingerprint,
    intent: plan.input.intent,
    fileSets: plan.input.fileSets,
    ...(plan.input.repositories === undefined
      ? {}
      : { repositories: plan.input.repositories }),
    ...(plan.input.recoveryRoot === undefined
      ? {}
      : { recoveryRoot: plan.input.recoveryRoot }),
  };
}

function preparedFingerprint(input: {
  request: PreparedRepositoryRequest;
  recipeSha256: Protocol.Sha256;
}): Protocol.Sha256 {
  return sha256(
    canonicalBytes({
      protocol: "ait-prepared-repository-operation/1",
      request: requestJson(input.request),
      recipeSha256: input.recipeSha256,
    }),
  );
}

function canonicalPrepared(
  project: Protocol.ProjectContext,
  value: unknown,
): Protocol.Result<PreparedRepositoryOperation> {
  if (
    !hasExactKeys(value, ["request", "recipe", "fingerprint"]) ||
    typeof value.fingerprint !== "string" ||
    !SHA256_PATTERN.test(value.fingerprint)
  ) {
    return failure("USAGE_ERROR", "prepared repository operation is invalid", {
      field: "prepared",
    });
  }
  const request = canonicalRequest(project, value.request);
  if (!request.ok) return request;
  const encoded = Transactions.encodeMutationRecipeBytes({
    recipe: value.recipe as Transactions.MutationRecipe,
  });
  if (!encoded.ok) return encoded;
  const recipe = Transactions.decodeMutationRecipeBytes({
    bytes: encoded.data.bytes,
    expectedSha256: encoded.data.sha256,
  });
  if (!recipe.ok) return recipe;
  if (!sameProject(recipe.data.project, project)) {
    return failure("USAGE_ERROR", "prepared recipe belongs to another project");
  }
  const fingerprint = preparedFingerprint({
    request: request.data,
    recipeSha256: encoded.data.sha256,
  });
  if (fingerprint !== value.fingerprint) {
    return failure("SOURCE_INVALID", "prepared repository fingerprint is invalid");
  }
  return success({
    request: request.data,
    recipe: recipe.data,
    fingerprint,
  });
}

function planMatchesPrepared(
  plan: Transactions.Plan,
  prepared: PreparedRepositoryOperation,
): Protocol.Result<null> {
  if (!isPlainRecord(plan) || !isPlainRecord(plan.input)) {
    return failure("USAGE_ERROR", "Transactions Plan is invalid", { field: "plan" });
  }
  const preparedBytes = Transactions.encodeMutationRecipeBytes({
    recipe: prepared.recipe,
  });
  if (!preparedBytes.ok) return preparedBytes;
  const planBytes = Transactions.encodeMutationRecipeBytes({
    recipe: recipeFromPlan(plan),
  });
  if (!planBytes.ok) return planBytes;
  if (
    preparedBytes.data.sha256 !== planBytes.data.sha256 ||
    !Buffer.from(preparedBytes.data.bytes).equals(Buffer.from(planBytes.data.bytes))
  ) {
    return failure("MUTATION_CONFLICT", "Transactions Plan differs from prepared recipe");
  }
  return success(null);
}

function checkpointMatchesRecipe(
  checkpoint: LoadedCheckpoint,
  recipe: Transactions.MutationRecipe,
): Protocol.Result<null> {
  for (const repository of recipe.repositories ?? []) {
    const expected = checkpoint.checkpoint.repositories.find((candidate) =>
      samePath(candidate.cwd, repository.cwd),
    );
    if (
      expected === undefined ||
      expected.beforeFingerprint !== repository.beforeFingerprint
    ) {
      return failure(
        "MUTATION_CONFLICT",
        `prepared repository step is not bound to checkpoint: ${repository.id}`,
      );
    }
  }
  return success(null);
}

async function validateExecutorContext(input: {
  operation: Protocol.VerifiedOperation;
  project: Protocol.ProjectContext;
  prepared: PreparedRepositoryOperation;
  plan: Transactions.Plan;
  checkpoint: Checkpoint;
  kind: PreparedRepositoryRequest["kind"];
}): Protocol.AsyncResult<{
  project: Protocol.ProjectContext;
  prepared: PreparedRepositoryOperation;
  checkpoint: LoadedCheckpoint;
}> {
  const project = canonicalProject(input.project);
  if (!project.ok) return project;
  const prepared = canonicalPrepared(project.data, input.prepared);
  if (!prepared.ok) return prepared;
  if (prepared.data.request.kind !== input.kind) {
    return failure("USAGE_ERROR", `prepared request must be ${input.kind}`);
  }
  const plan = planMatchesPrepared(input.plan, prepared.data);
  if (!plan.ok) return plan;
  if (!Array.isArray(input.plan.executionUses) || input.plan.executionUses.length === 0) {
    return failure("SOURCE_INVALID", "Transactions Plan has no execution uses");
  }
  for (const use of input.plan.executionUses) {
    const validated = await validateOperation({
      operation: input.operation,
      use,
    });
    if (!validated.ok) return validated;
  }
  if (
    !isPlainRecord(input.checkpoint) ||
    typeof input.checkpoint.restoreRef !== "string"
  ) {
    return failure("USAGE_ERROR", "checkpoint is invalid");
  }
  const checkpoint = await loadCheckpoint({
    project: project.data,
    restoreRef: input.checkpoint.restoreRef,
    expected: input.checkpoint,
  });
  if (!checkpoint.ok) return checkpoint;
  const bound = checkpointMatchesRecipe(checkpoint.data, prepared.data.recipe);
  if (!bound.ok) return bound;
  return success({
    project: project.data,
    prepared: prepared.data,
    checkpoint: checkpoint.data,
  });
}

function validateRecovery(value: unknown): Protocol.Result<"resume" | "compensate" | undefined> {
  if (value === undefined || value === "resume" || value === "compensate") {
    return success(value);
  }
  return failure("USAGE_ERROR", "recovery must be resume or compensate", {
    field: "recovery",
  });
}

async function executePlan(input: {
  operation: Protocol.VerifiedOperation;
  plan: Transactions.Plan;
  recovery?: "resume" | "compensate";
  operationName: string;
}): Protocol.AsyncResult<Transactions.Outcome> {
  const outcome = await Transactions.executeMutation({
    operation: input.operation,
    plan: input.plan,
    ...(input.recovery === undefined ? {} : { recovery: input.recovery }),
  });
  if (!outcome.ok) return outcome;
  return outcome.data.status === "completed"
    ? outcome
    : outcomeFailure(outcome.data, input.operationName);
}

function outcomeRepository(
  outcome: Transactions.Outcome,
  change: Transactions.RepositoryChange,
): Protocol.Result<Transactions.Outcome["repositories"][number]> {
  const result = outcome.repositories.find((candidate) => candidate.stepId === change.id);
  return result === undefined
    ? failure("SOURCE_INVALID", `Repository outcome is missing: ${change.id}`)
    : success(result);
}

function changedPathsFor(
  outcome: Transactions.Outcome,
  cwd: string,
  allowed: readonly Protocol.ProjectPath[],
): Protocol.ProjectPath[] {
  const allowedIdentities = new Map(
    allowed.map((relative) => [
      pathIdentity(path.resolve(cwd, relative)),
      relative,
    ]),
  );
  const changed = new Set<string>();
  for (const absolute of outcome.changed) {
    const relative = allowedIdentities.get(pathIdentity(absolute));
    if (relative !== undefined) changed.add(relative);
  }
  return [...changed].sort(compareUtf16);
}

async function verifyRepositoryHead(input: {
  project: Protocol.ProjectContext;
  cwd: Protocol.AbsolutePath;
  paths: Protocol.ProjectPath[];
  expectedCommit: string;
  recoveryId: string | null;
}): Protocol.AsyncResult<Transactions.RepositorySnapshot> {
  const captured = await Transactions.captureRepositoryState({
    project: input.project,
    cwd: input.cwd,
    paths: input.paths,
  });
  if (!captured.ok) return captured;
  return captured.data.head === input.expectedCommit
    ? captured
    : failure("RECOVERY_PENDING", `Repository HEAD does not match ${input.expectedCommit}`, {
        file: input.cwd,
        effect: "partial",
        recoveryId: input.recoveryId,
      });
}

function postExecutionFailure(
  outcome: Transactions.Outcome,
  error: string,
): Protocol.Failure {
  return failure("RECOVERY_PENDING", error, {
    effect: "partial",
    recoveryId: outcome.recoveryId,
    retryable: true,
  });
}

/** Execute the prepared finite host commit and project its actual result. */
export async function bindArtifactCommit(input: {
  operation: Protocol.VerifiedOperation;
  prepared: PreparedRepositoryOperation;
  plan: Transactions.Plan;
  checkpoint: Checkpoint;
  paths: Protocol.ProjectPath[];
  message: string;
  recovery?: "resume" | "compensate";
}): Protocol.AsyncResult<{
  commit: string | null;
  files: Protocol.ProjectPath[];
  created: boolean;
}> {
  if (
    !isPlainRecord(input) ||
    !hasOnlyKeys(input, [
      "operation",
      "prepared",
      "plan",
      "checkpoint",
      "paths",
      "message",
      "recovery",
    ])
  ) {
    return failure("USAGE_ERROR", "bindArtifactCommit input is invalid");
  }
  const context = await validateExecutorContext({
    operation: input.operation,
    project: input.operation?.project,
    prepared: input.prepared,
    plan: input.plan,
    checkpoint: input.checkpoint,
    kind: "bind-artifact",
  });
  if (!context.ok) return context;
  const request = context.data.prepared.request;
  if (request.kind !== "bind-artifact") {
    return failure("INTERNAL_ERROR", "bind request narrowing failed");
  }
  const paths = normalizeProjectPaths(context.data.project, input.paths, "paths");
  if (!paths.ok) return paths;
  if (
    paths.data.docsPaths.length > 0 ||
    !sameStringArray(paths.data.hostPaths, request.paths) ||
    input.message !== request.message
  ) {
    return failure("MUTATION_CONFLICT", "bind-artifact arguments differ from prepared request");
  }
  const recovery = validateRecovery(input.recovery);
  if (!recovery.ok) return recovery;
  const outcome = await executePlan({
    operation: input.operation,
    plan: input.plan,
    ...(recovery.data === undefined ? {} : { recovery: recovery.data }),
    operationName: "artifact repository commit",
  });
  if (!outcome.ok) return outcome;
  if (!context.data.checkpoint.checkpoint.host.available) {
    if ((context.data.prepared.recipe.repositories?.length ?? 0) !== 0) {
      return failure("SOURCE_INVALID", "non-Git host plan contains repository effects");
    }
    return success({ commit: null, files: [], created: false });
  }
  const change = context.data.prepared.recipe.repositories?.find(
    (candidate) => candidate.action === "commit" && samePath(candidate.cwd, context.data.project.cwd),
  );
  if (change === undefined) {
    return failure("SOURCE_INVALID", "host commit step is missing");
  }
  const repository = outcomeRepository(outcome.data, change);
  if (!repository.ok || repository.data.commit === null) {
    return postExecutionFailure(
      outcome.data,
      repository.ok ? "host commit result is missing" : repository.error,
    );
  }
  const verified = await verifyRepositoryHead({
    project: context.data.project,
    cwd: context.data.project.cwd,
    paths: request.paths,
    expectedCommit: repository.data.commit,
    recoveryId: outcome.data.recoveryId,
  });
  if (!verified.ok) return verified;
  const beforeHead = context.data.checkpoint.checkpoint.repositories.find(
    (candidate) => candidate.name === "host",
  )?.head;
  const created = repository.data.commit !== beforeHead;
  return success({
    commit: repository.data.commit,
    files: created
      ? changedPathsFor(outcome.data, context.data.project.cwd, request.paths)
      : [],
    created,
  });
}

/** Commit D and let Transactions read the short tag from metadata inside D. */
export async function commitSpecificationCheckpoint(input: {
  operation: Protocol.VerifiedOperation;
  prepared: PreparedRepositoryOperation;
  plan: Transactions.Plan;
  checkpoint: Checkpoint;
  docsPaths: Protocol.ProjectPath[];
  binding: Pick<Binding, "hostCommit">;
  message: string;
  recovery?: "resume" | "compensate";
}): Protocol.AsyncResult<Binding> {
  if (
    !isPlainRecord(input) ||
    !hasOnlyKeys(input, [
      "operation",
      "prepared",
      "plan",
      "checkpoint",
      "docsPaths",
      "binding",
      "message",
      "recovery",
    ])
  ) {
    return failure("USAGE_ERROR", "commitSpecificationCheckpoint input is invalid");
  }
  const context = await validateExecutorContext({
    operation: input.operation,
    project: input.operation?.project,
    prepared: input.prepared,
    plan: input.plan,
    checkpoint: input.checkpoint,
    kind: "commit-specification",
  });
  if (!context.ok) return context;
  const request = context.data.prepared.request;
  if (request.kind !== "commit-specification") {
    return failure("INTERNAL_ERROR", "specification request narrowing failed");
  }
  const docsCwd = path.dirname(context.data.project.docsRoot);
  const docsPaths = normalizeRepositoryPaths(docsCwd, input.docsPaths, "docsPaths");
  if (!docsPaths.ok) return docsPaths;
  if (
    !sameStringArray(docsPaths.data, request.docsPaths) ||
    !hasExactKeys(input.binding, ["hostCommit"]) ||
    input.binding.hostCommit !== request.binding.hostCommit ||
    input.message !== request.message
  ) {
    return failure(
      "MUTATION_CONFLICT",
      "commit-specification arguments differ from prepared request",
    );
  }
  const recovery = validateRecovery(input.recovery);
  if (!recovery.ok) return recovery;
  const outcome = await executePlan({
    operation: input.operation,
    plan: input.plan,
    ...(recovery.data === undefined ? {} : { recovery: recovery.data }),
    operationName: "specification repository commit",
  });
  if (!outcome.ok) return outcome;
  const change = context.data.prepared.recipe.repositories?.find(
    (candidate) =>
      candidate.action === "commit-specification" && samePath(candidate.cwd, docsCwd),
  );
  if (change === undefined) {
    return failure("SOURCE_INVALID", "specification commit step is missing");
  }
  const repository = outcomeRepository(outcome.data, change);
  if (!repository.ok || repository.data.commit === null) {
    return postExecutionFailure(
      outcome.data,
      repository.ok ? "specification commit result is missing" : repository.error,
    );
  }
  if (
    repository.data.tag !== request.layout.version ||
    repository.data.codeCommit !== request.binding.hostCommit
  ) {
    return postExecutionFailure(
      outcome.data,
      "specification result does not match committed metadata",
    );
  }
  const verified = await verifyRepositoryHead({
    project: context.data.project,
    cwd: docsCwd,
    paths: request.docsPaths,
    expectedCommit: repository.data.commit,
    recoveryId: outcome.data.recoveryId,
  });
  if (!verified.ok) return verified;
  const tag = tagMustResolveTo(docsCwd, request.layout.version, repository.data.commit);
  if (!tag.ok) {
    return failure("RECOVERY_PENDING", tag.error, {
      ...(tag.details?.issues === undefined
        ? {}
        : { issues: tag.details.issues }),
      effect: "partial",
      recoveryId: outcome.data.recoveryId,
    });
  }
  return success({
    docsCommit: repository.data.commit,
    hostCommit: request.binding.hostCommit,
    docsAnchor: request.layout.version,
  });
}

/** Restore the approved local repositories using the one supplied Plan. */
export async function restoreRepositories(input: {
  operation: Protocol.VerifiedOperation;
  prepared: PreparedRepositoryOperation;
  plan: Transactions.Plan;
  before: Checkpoint;
  target: Binding;
  scope: "both" | "docs" | "host";
  paths: Protocol.ProjectPath[];
  recovery?: "resume" | "compensate";
}): Protocol.AsyncResult<RestoreResult> {
  if (
    !isPlainRecord(input) ||
    !hasOnlyKeys(input, [
      "operation",
      "prepared",
      "plan",
      "before",
      "target",
      "scope",
      "paths",
      "recovery",
    ])
  ) {
    return failure("USAGE_ERROR", "restoreRepositories input is invalid");
  }
  const context = await validateExecutorContext({
    operation: input.operation,
    project: input.operation?.project,
    prepared: input.prepared,
    plan: input.plan,
    checkpoint: input.before,
    kind: "restore-repositories",
  });
  if (!context.ok) return context;
  const request = context.data.prepared.request;
  if (request.kind !== "restore-repositories") {
    return failure("INTERNAL_ERROR", "restore request narrowing failed");
  }
  const paths = normalizeProjectPaths(context.data.project, input.paths, "paths");
  if (!paths.ok) return paths;
  if (
    input.scope !== request.scope ||
    !sameStringArray(paths.data.paths, request.paths) ||
    !hasExactKeys(input.target, ["docsCommit", "hostCommit", "docsAnchor"]) ||
    input.target.docsCommit !== request.target.binding.docsCommit ||
    input.target.hostCommit !== request.target.binding.hostCommit ||
    input.target.docsAnchor !== request.target.binding.docsAnchor
  ) {
    return failure("MUTATION_CONFLICT", "restore arguments differ from prepared request");
  }
  const recovery = validateRecovery(input.recovery);
  if (!recovery.ok) return recovery;
  const outcome = await executePlan({
    operation: input.operation,
    plan: input.plan,
    ...(recovery.data === undefined ? {} : { recovery: recovery.data }),
    operationName: "repository restore",
  });
  if (!outcome.ok) return outcome;
  const docsCwd = path.dirname(context.data.project.docsRoot);
  const restored: RepositoryName[] = [];
  const fingerprints: { name: RepositoryName; fingerprint: Protocol.Sha256 }[] = [];
  if (request.scope === "both" || request.scope === "docs") {
    const docs = await verifyRepositoryHead({
      project: context.data.project,
      cwd: docsCwd,
      paths: paths.data.docsPaths,
      expectedCommit: request.target.binding.docsCommit,
      recoveryId: outcome.data.recoveryId,
    });
    if (!docs.ok) return docs;
    const result = outcome.data.repositories.find(
      (candidate) => samePath(candidate.cwd, docsCwd) && candidate.restored,
    );
    if (result === undefined || result.commit !== request.target.binding.docsCommit) {
      return postExecutionFailure(
        outcome.data,
        "docs restore result is missing or inconsistent",
      );
    }
    restored.push("docs");
    fingerprints.push({ name: "docs", fingerprint: docs.data.fingerprint });
  }
  if (request.scope === "both" || request.scope === "host") {
    const host = await verifyRepositoryHead({
      project: context.data.project,
      cwd: context.data.project.cwd,
      paths: paths.data.hostPaths,
      expectedCommit: request.target.binding.hostCommit,
      recoveryId: outcome.data.recoveryId,
    });
    if (!host.ok) return host;
    const result = outcome.data.repositories.find(
      (candidate) => samePath(candidate.cwd, context.data.project.cwd) && candidate.restored,
    );
    if (result === undefined || result.commit !== request.target.binding.hostCommit) {
      return postExecutionFailure(
        outcome.data,
        "host restore result is missing or inconsistent",
      );
    }
    restored.push("host");
    fingerprints.push({ name: "host", fingerprint: host.data.fingerprint });
  }
  if (request.scope === "both" && !sameStringArray(restored, ["docs", "host"])) {
    return failure("RECOVERY_PENDING", "both repositories were not restored", {
      effect: "partial",
      recoveryId: outcome.data.recoveryId,
    });
  }
  if (outcome.data.recoveryId === null) {
    return failure("SOURCE_INVALID", "repository restore has no durable recovery identity");
  }
  const actualBinding: Binding = {
    docsCommit:
      request.scope === "both" || request.scope === "docs"
        ? request.target.binding.docsCommit
        : context.data.checkpoint.checkpoint.docs.available
          ? context.data.checkpoint.checkpoint.docs.head
          : null,
    hostCommit:
      request.scope === "both" || request.scope === "host"
        ? request.target.binding.hostCommit
        : context.data.checkpoint.checkpoint.host.available
          ? context.data.checkpoint.checkpoint.host.head
          : null,
    docsAnchor:
      request.scope === "both" || request.scope === "docs"
        ? request.target.binding.docsAnchor
        : null,
  };
  const fingerprint = sha256(
    canonicalBytes({
      restored,
      binding: {
        docsCommit: actualBinding.docsCommit,
        hostCommit: actualBinding.hostCommit,
        docsAnchor: actualBinding.docsAnchor,
      },
      repositories: fingerprints,
    }),
  );
  return success({
    restored,
    binding: actualBinding,
    recoveryId: outcome.data.recoveryId,
    fingerprint,
  });
}
