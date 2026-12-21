import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual, TextDecoder } from "node:util";

import { isLegalChunkId, parseSpecDocument } from "../doc-model/chunk-parser.js";
import {
  BaselineIndexSchema,
  SpecGraphSchema,
  SpecEvolutionVersionPhaseSchema,
  SpecsArtifactBindingSchema,
  SpecsChangeHistorySchema,
  SpecsEdgeSchema,
  SpecsNodeFactSchema,
  SpecsRetiringSliceSchema,
  SpecsSpecContinuationSchema,
  SpecsSnapshotSchema,
  SpecsTestCoverageSchema,
  VersionIndexSchema,
  VersionMetaSchema,
  decodeIndexedGraphDelta,
  decodeIndexedIndexDelta,
  decodeMigrationStorage,
  readMigrationSourceReferences,
  encodeIndexedGraph,
  encodeIndexedGraphDelta,
  encodeIndexedHistory,
  encodeIndexedIndex,
  encodeIndexedIndexDelta,
  finalizeCapturedMutation,
  hashIndexedRevisions,
  hashMutation,
  hashSnapshot,
  hashStorage,
  validateCapturedSemanticStorage,
  decodeRetiringRecord,
} from "../doc-model/schemas.js";
import type {
  BaselineIndex,
  GenerationReadSelection,
  Index,
  IndexedBusiness,
  IndexedDeltaBase,
  IndexedPhysical,
  IndexedProjection,
  IndexedRetirementBinding,
  IndexedView,
  IndexedViewInput,
  Scope,
  SelectedGenerationView,
  Spec as LegacySpec,
  SpecGraph,
  VersionIndex,
  VersionMeta,
  Specs,
  RetirementSource,
  MigrationSourceReference,
  MigrationPrdSource,
} from "../doc-model/schemas.js";
import { readConfiguration } from "../foundation/config.js";
import type * as Configuration from "../foundation/config-types.js";
import { readBytes } from "../foundation/io.js";
import { fingerprint } from "../foundation/hash.js";
import type { FileState, JsonValue } from "../foundation/types.js";
import { decodeRecord } from "../foundation/yaml.js";
import type * as Protocol from "../protocol/types.js";
import { queryRelations } from "./model.js";

type StableFileState = Exclude<FileState, { state: "unreadable" }>;
type LoadedFileState = Extract<StableFileState, { state: "loaded" }>;
type PlainRecord = Record<string, unknown>;
type RuntimeSchema<T> = {
  safeParse(value: unknown):
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
};

interface DirectoryObservation {
  exists: boolean;
  files: Protocol.ProjectPath[];
}

interface Capture {
  readonly project: Protocol.ProjectContext;
  readonly files: Map<Protocol.ProjectPath, StableFileState>;
  readonly directories: Map<Protocol.ProjectPath, DirectoryObservation>;
  readonly generation?: GenerationCapture;
  workingDelta?: WorkingDeltaReads;
}

interface GenerationCapture {
  versions: Map<Protocol.VersionId, Protocol.AsyncResult<VersionIdentity>>;
  sourceIndexes: Map<Protocol.VersionId, Protocol.AsyncResult<Index | null>>;
  sourceDocuments: Map<Protocol.VersionId, Index["documents"]>;
  missingSectionFiles: Set<Protocol.ProjectPath>;
  pendingDocuments: Map<Protocol.ProjectPath, Protocol.AsyncResult<StableFileState>>;
  documents: Map<Protocol.ProjectPath, StableFileState>;
  baselineIndex?: Protocol.AsyncResult<Index | null>;
  sections: Map<string, Protocol.AsyncResult<string | null>>;
}

interface CapturedDocument {
  projectPath: Protocol.ProjectPath;
  file: Protocol.SpecFile;
  state: LoadedFileState;
}

interface CapturedAuxiliary {
  projectPath: Protocol.ProjectPath;
  file: Protocol.SpecFile;
  state: LoadedFileState;
}

interface CapturedDocumentRoot {
  documents: CapturedDocument[];
  auxiliaries: CapturedAuxiliary[];
  filePaths: Protocol.ProjectPath[];
}

interface ParsedCapturedDocument extends CapturedDocument {
  parsed: Specs.ParsedSpecDocument;
}

interface LegacyViewNode {
  chunkId: Protocol.ChunkId;
  file: string;
  type: string;
  summary: string | null;
}

interface LegacyCombinedView {
  nodes: Map<Protocol.ChunkId, LegacyViewNode>;
  edges: Specs.Edge[];
}

type GraphEnvelope = IndexedView["graph"];

interface RetiringEnvelope {
  slices: Specs.RetiringSlice[];
  bindings?: IndexedRetirementBinding[];
  continuation?: Specs.SpecContinuation;
}

interface NewViewSource {
  version: Protocol.VersionRef;
  versionMeta: VersionMeta | null;
  versionIdentity: VersionIdentity | null;
  graphOnly: boolean;
  profileState: Specs.ProfileState;
  migration: NonNullable<Specs.Snapshot["migration"]> | null;
  migrationSourceReferences?: MigrationSourceReference[];
  migrationReferenceChunks?: MigrationPrdSource[];
  migrationOriginals: readonly CapturedMigrationOriginal[];
  migrationPrdBindings?: MigrationPrdBinding[];
  profileFile: StableFileState;
  migrationFile: StableFileState | null;
  legacySourceEntries: Specs.StorageEntry[];
  includeMutation: boolean;
  scope?: Scope;
  generation?: GenerationReadMode;
  deferScope?: true;
}

interface ProfileEnvelope {
  schema: "ait-project-profile/1";
  profile: "spec-evolution/1";
  basedOnVersion: Protocol.VersionId | null;
}

export interface GraphInput {
  target: Protocol.ChunkId;
  direction?: "in" | "out" | "both";
  rels?: Protocol.Relation[];
  version?: Protocol.VersionId;
}

export interface GraphResult {
  found: boolean;
  edges: Specs.Edge[];
  revision: Protocol.Sha256;
}

export type { GenerationReadSelection, SelectedGenerationView } from "../doc-model/schemas.js";

interface GenerationReadRequest {
  selection: GenerationReadSelection;
  expected: Specs.MutationRevision | undefined;
}

type GenerationReadMode = "scope" | "metadata" | "selected" | "final-confirmation";

interface GenerationSnapshotRead extends IndexedSnapshotRead {
  migration: boolean;
  readSelection(request: GenerationReadRequest): Protocol.AsyncResult<SelectedGenerationView>;
}

interface GenerationSourceReads {
  first: Protocol.AsyncResult<GenerationSnapshotRead>;
  byMode: Map<GenerationReadMode, Protocol.AsyncResult<GenerationSnapshotRead>>;
}
interface WorkingDeltaReads {
  files: Map<Protocol.ProjectPath, Protocol.AsyncResult<StableFileState>>;
  sources: GenerationCapture;
  core?: Protocol.AsyncResult<CapturedDeltaCore>;
}

interface GenerationSourceReadScope {
  views: Map<string, GenerationSourceReads> | undefined;
  workingDeltas: Map<string, WorkingDeltaReads>;
  mergedGraphIndexes: Map<string, Protocol.AsyncResult<StableFileState>>;
}

const generationSourceReads = new AsyncLocalStorage<GenerationSourceReadScope>();

/** Share captures across nested reads in one operation. Finish reading before writing. */
export async function withGenerationSourceReads<T>(read: () => Promise<T>): Promise<T> {
  if (generationSourceReads.getStore()?.views !== undefined) return read();
  const scope: GenerationSourceReadScope = { views: new Map(), workingDeltas: new Map(), mergedGraphIndexes: new Map() };
  try {
    return await generationSourceReads.run(scope, read);
  } finally {
    scope.views?.clear();
    scope.workingDeltas.clear();
    scope.mergedGraphIndexes.clear();
    scope.views = undefined;
  }
}

interface VersionHistoryReadScope {
  sources: Map<string, Protocol.AsyncResult<CapturedHistory>> | undefined;
}

const versionHistoryReads = new AsyncLocalStorage<VersionHistoryReadScope>();

/** Share current history across nested reads in one operation. Finish reading before writing. */
export async function withVersionHistoryReads<T>(read: () => Promise<T>): Promise<T> {
  if (versionHistoryReads.getStore()?.sources !== undefined) return read();
  const sources = new Map<string, Protocol.AsyncResult<CapturedHistory>>();
  const scope: VersionHistoryReadScope = { sources };
  try {
    return await versionHistoryReads.run(scope, read);
  } finally {
    scope.sources = undefined;
    sources.clear();
  }
}

interface IndexedSnapshotRead {
  view: IndexedView;
  readScope(scope: Scope): Protocol.AsyncResult<IndexedView>;
}

type SnapshotRead = Specs.Snapshot | Specs.MutationSnapshot | IndexedView | GenerationSnapshotRead | IndexedSnapshotRead;

const PROFILE_PATH = "project-docs/.meta/profile.json";
const DIRECT_GRAPH_SCHEMA = "ait-specgraph/2";
const ZERO_SHA256 = "0".repeat(64);
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_PATTERN = /^v\d+\.\d+$/;
const CANONICAL_VERSION_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const RELATIONS: readonly Protocol.Relation[] = [
  "derives",
  "decomposes",
  "details",
  "depends_on",
];

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure<T>(
  code: Protocol.ErrorCode,
  error: string,
  options: {
    file?: string;
    field?: string;
    chunk?: Protocol.ChunkId;
    retryable?: boolean;
    issueCode?: string;
    issues?: Protocol.Issue[];
  } = {},
): Protocol.Result<T> {
  const issues: Protocol.Issue[] = options.issues ?? [{
    code: options.issueCode ?? code,
    message: error,
    severity: "block",
    ...(options.file === undefined ? {} : { file: options.file }),
    ...(options.field === undefined ? {} : { field: options.field }),
    ...(options.chunk === undefined ? {} : { chunk: options.chunk }),
  }];
  return {
    ok: false,
    code,
    error,
    details: {
      issues,
      retryable: options.retryable ?? false,
      effect: "none",
    },
  };
}

function fromThrown<T>(
  error: unknown,
  fallback: Protocol.ErrorCode,
  label: string,
): Protocol.Result<T> {
  const code =
    error !== null && typeof error === "object" && "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : fallback;
  const supported = new Set<string>([
    "USAGE_ERROR",
    "INVALID_PATH",
    "STALE_INPUT",
    "VERSION_NOT_FOUND",
    "ACTIVE_VERSION_CONFLICT",
    "PROJECT_NOT_READY",
    "GRAPH_UNREADABLE",
    "CONFIG_UNREADABLE",
    "READ_FAILED",
    "SOURCE_INVALID",
    "SOURCE_MISSING",
    "SPEC_INVALID",
    "MIGRATION_REQUIRED",
    "MIGRATION_STALE",
    "MIGRATION_INCOMPLETE",
  ]);
  const mapped = supported.has(code) ? code as Protocol.ErrorCode : fallback;
  const reason = error instanceof Error ? error.message : String(error);
  return failure(mapped, `${label}: ${reason}`);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareFields(left: readonly string[], right: readonly string[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const compared = compareText(left[index] ?? "", right[index] ?? "");
    if (compared !== 0) return compared;
  }
  return 0;
}

function plainRecord(value: unknown): PlainRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as PlainRecord
    : null;
}

function plainArray(value: unknown): unknown[] | null {
  return Array.isArray(value) ? Array.from(value) : null;
}

function hasExactKeys(value: PlainRecord, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function schemaResult<T>(
  schema: RuntimeSchema<T>,
  value: unknown,
  label: string,
  code: Protocol.ErrorCode = "SOURCE_INVALID",
): Protocol.Result<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return success(parsed.data);
  const first = parsed.error.issues[0];
  const field = [label, ...(first?.path ?? [])].map(String).join(".");
  return failure(
    code,
    `${label} is invalid${first === undefined ? "" : `: ${first.message}`}`,
    { field },
  );
}

function pathIdentity(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function sameVersion(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind &&
    (left.kind === "baseline" || left.id === (right as { kind: "version"; id: string }).id);
}

function canonicalProject(input: unknown): Protocol.Result<Protocol.ProjectContext> {
  const record = plainRecord(input);
  if (record === null || !hasExactKeys(record, ["cwd", "docsRoot", "metaRoot"])) {
    return failure("USAGE_ERROR", "project must contain only cwd, docsRoot, and metaRoot", {
      field: "project",
    });
  }
  for (const field of ["cwd", "docsRoot", "metaRoot"] as const) {
    const value = record[field];
    if (typeof value !== "string" || value.length === 0 || value.includes("\0") || !path.isAbsolute(value)) {
      return failure("USAGE_ERROR", `project.${field} must be a non-empty absolute path`, {
        field: `project.${field}`,
      });
    }
  }
  const project: Protocol.ProjectContext = {
    cwd: path.resolve(record.cwd as string),
    docsRoot: path.resolve(record.docsRoot as string),
    metaRoot: path.resolve(record.metaRoot as string),
  };
  const expectedDocs = path.join(project.cwd, "project-docs", "docs");
  const expectedMeta = path.join(project.cwd, "project-docs", ".meta");
  if (pathIdentity(project.docsRoot) !== pathIdentity(expectedDocs)) {
    return failure("INVALID_PATH", "project.docsRoot is not the fixed project-docs/docs path", {
      field: "project.docsRoot",
    });
  }
  if (pathIdentity(project.metaRoot) !== pathIdentity(expectedMeta)) {
    return failure("INVALID_PATH", "project.metaRoot is not the fixed project-docs/.meta path", {
      field: "project.metaRoot",
    });
  }
  return success(project);
}

function canonicalVersion(input: unknown): Protocol.Result<Protocol.VersionRef> {
  const record = plainRecord(input);
  if (record === null) {
    return failure("USAGE_ERROR", "version must be a VersionRef", { field: "version" });
  }
  if (record.kind === "baseline" && hasExactKeys(record, ["kind"])) {
    return success({ kind: "baseline" });
  }
  if (
    record.kind === "version" && hasExactKeys(record, ["kind", "id"]) &&
    typeof record.id === "string" && VERSION_PATTERN.test(record.id)
  ) {
    return success({ kind: "version", id: record.id });
  }
  return failure("USAGE_ERROR", "version must be baseline or a canonical v<major>.<minor> reference", {
    field: "version",
  });
}

function isCanonicalProjectPath(value: string): boolean {
  return value.length > 0 && !value.includes("\0") && !value.includes("\\") &&
    !value.startsWith("/") && !/^[a-z]:/i.test(value) &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function isCanonicalSpecFile(value: string): boolean {
  if (!isCanonicalProjectPath(value) || !value.endsWith(".md")) return false;
  const parts = value.split("/");
  return parts.length >= 2 && ["prd", "fsd", "tdd"].includes(parts[0] ?? "") &&
    parts[parts.length - 1] !== ".md";
}

function versionHistoryPath(version: Protocol.VersionId): Protocol.ProjectPath {
  return `project-docs/.meta/spec-history/${version}.json`;
}

function layoutFor(version: Protocol.VersionRef, migration: boolean): Specs.LayoutView {
  if (version.kind === "baseline") {
    return {
      version,
      documentsRoot: "project-docs/docs",
      graphPath: "project-docs/.meta/specgraph.yaml",
      indexPath: "project-docs/.meta/chunks-index.yaml",
      historyPath: null,
      migrationPath: null,
      retiringPath: "project-docs/.meta/spec-retiring/baseline.json",
    };
  }
  return {
    version,
    documentsRoot: `project-docs/versions/${version.id}`,
    graphPath: `project-docs/.meta/specgraph-${version.id}.yaml`,
    indexPath: `project-docs/.meta/chunks-index-${version.id}.yaml`,
    historyPath: versionHistoryPath(version.id),
    migrationPath: migration ? `project-docs/.meta/spec-migration/${version.id}.json` : null,
    retiringPath: `project-docs/.meta/spec-retiring/${version.id}.json`,
  };
}

function projectPath(root: Protocol.ProjectPath, file: Protocol.SpecFile): Protocol.ProjectPath {
  return `${root}/${file}`;
}

function absoluteProjectPath(project: Protocol.ProjectContext, relative: Protocol.ProjectPath): string {
  return path.join(project.cwd, ...relative.split("/"));
}

function newGenerationCapture(): GenerationCapture {
  return {
    versions: new Map(), sourceIndexes: new Map(), sourceDocuments: new Map(),
    pendingDocuments: new Map(), documents: new Map(), sections: new Map(), missingSectionFiles: new Set(),
  };
}

function newCapture(project: Protocol.ProjectContext, shareGenerationReads = false): Capture {
  return {
    project,
    files: new Map(),
    directories: new Map(),
    ...(shareGenerationReads ? { generation: newGenerationCapture() } : {}),
  };
}

async function requireProjectSkeleton(
  project: Protocol.ProjectContext,
): Protocol.AsyncResult<null> {
  for (const [label, directory] of [
    ["project.docsRoot", project.docsRoot],
    ["project.metaRoot", project.metaRoot],
  ] as const) {
    try {
      const state = await fs.promises.lstat(directory);
      if (!state.isDirectory() || state.isSymbolicLink()) {
        return failure("PROJECT_NOT_READY", `${label} must be a real directory`, { field: label });
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return failure("PROJECT_NOT_READY", `${label} is missing`, { field: label });
      }
      return failure(
        "READ_FAILED",
        `Unable to inspect ${label}: ${error instanceof Error ? error.message : String(error)}`,
        { field: label },
      );
    }
  }
  return success(null);
}

function cloneState(state: StableFileState): StableFileState {
  return state.state === "absent"
    ? { state: "absent" }
    : { state: "loaded", sha256: state.sha256, bytes: new Uint8Array(state.bytes) };
}

async function readStableFile(
  project: Protocol.ProjectContext,
  file: Protocol.ProjectPath,
): Protocol.AsyncResult<StableFileState> {
  if (!isCanonicalProjectPath(file)) {
    return failure("INVALID_PATH", `path is not canonical: ${file}`, { file });
  }
  const read = await readBytes({ scope: { root: project.cwd }, path: file });
  if (!read.ok) return read;
  if (read.data.state === "unreadable") {
    return failure("READ_FAILED", read.data.issue.message, { file });
  }
  return success(cloneState(read.data));
}

async function observeFile(
  capture: Capture,
  file: Protocol.ProjectPath,
): Protocol.AsyncResult<StableFileState> {
  const existing = capture.files.get(file);
  if (existing !== undefined) return success(existing);
  const read = await readStableFile(capture.project, file);
  if (!read.ok) return read;
  capture.files.set(file, read.data);
  return success(read.data);
}

async function enumerateDirectory(
  project: Protocol.ProjectContext,
  root: Protocol.ProjectPath,
  currentStateDisplay = false,
): Protocol.AsyncResult<DirectoryObservation> {
  if (!isCanonicalProjectPath(root)) {
    return failure("INVALID_PATH", `directory path is not canonical: ${root}`, { file: root });
  }
  const display = currentStateDisplay ? `${root}/state.md` : null;
  const checkDisplay = async (): Protocol.AsyncResult<null> => {
    if (display === null) return success(null);
    if (!/^project-docs\/versions\/v\d+\.\d+$/.test(root)) return failure("INVALID_PATH", "Current display root is not a fixed version source root", { file: root });
    const parts = display.split("/");
    for (let length = 1; length <= parts.length; length += 1) {
      const relative = parts.slice(0, length).join("/"), target = absoluteProjectPath(project, relative);
      try {
        const state = await fs.promises.lstat(target);
        if (state.isSymbolicLink() || (length === parts.length ? !state.isFile() : !state.isDirectory()))
          return failure("SOURCE_INVALID", "Current state display path must be absent or a real regular file with real directory ancestors", { file: relative });
        const real = path.resolve(await fs.promises.realpath(target)), expected = path.resolve(target);
        if ((process.platform === "win32" ? real.toLowerCase() !== expected.toLowerCase() : real !== expected))
          return failure("INVALID_PATH", "Current state display path resolves outside its fixed location", { file: relative });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return success(null);
        return failure("READ_FAILED", `Unable to inspect current state display: ${error instanceof Error ? error.message : String(error)}`, { file: relative });
      }
    }
    return success(null);
  };
  const safeDisplay = await checkDisplay(); if (!safeDisplay.ok) return safeDisplay;
  const absolute = absoluteProjectPath(project, root);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(absolute);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return success({ exists: false, files: [] });
    }
    return failure("READ_FAILED", `Unable to inspect ${root}: ${error instanceof Error ? error.message : String(error)}`, {
      file: root,
    });
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return failure("SOURCE_INVALID", `${root} must be a real directory`, { file: root });
  }

  const files: Protocol.ProjectPath[] = [];
  const walk = async (directory: string): Promise<Protocol.Failure | null> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch (error) {
      return failure<never>(
        "READ_FAILED",
        `Unable to enumerate ${root}: ${error instanceof Error ? error.message : String(error)}`,
        { file: root },
      ) as Protocol.Failure;
    }
    entries.sort((left, right) => compareText(left.name, right.name));
    for (const entry of entries) {
      const absoluteEntry = path.join(directory, entry.name);
      const relative = path.relative(project.cwd, absoluteEntry).replace(/\\/g, "/");
      if (display !== null && process.platform === "win32" && relative.toLowerCase() === display.toLowerCase() && relative !== display)
        return failure<never>("SOURCE_INVALID", "Current state display uses a noncanonical Windows path alias", { file: relative }) as Protocol.Failure;
      if (entry.isSymbolicLink()) {
        return failure<never>("SOURCE_INVALID", `symbolic links are not valid specification sources: ${absoluteEntry}`, {
          file: root,
        }) as Protocol.Failure;
      }
      if (relative === display) {
        if (!entry.isFile())
          return failure<never>("SOURCE_INVALID", "Current state display is not a real regular file", { file: relative }) as Protocol.Failure;
        continue;
      }
      if (entry.isDirectory()) {
        const nested = await walk(absoluteEntry);
        if (nested !== null) return nested;
        continue;
      }
      if (!entry.isFile()) {
        return failure<never>("SOURCE_INVALID", `unsupported directory entry in ${root}: ${absoluteEntry}`, {
          file: root,
        }) as Protocol.Failure;
      }
      if (!isCanonicalProjectPath(relative)) {
        return failure<never>("INVALID_PATH", `enumerated path is not canonical: ${relative}`, {
          file: relative,
        }) as Protocol.Failure;
      }
      files.push(relative);
    }
    return null;
  };
  const problem = await walk(absolute);
  if (problem !== null) return problem;
  files.sort(compareText);
  return success({ exists: true, files });
}

async function observeDocumentRoot(
  capture: Capture,
  root: Protocol.ProjectPath,
  version: Protocol.VersionRef,
  required: boolean,
  currentStateDisplay = false,
): Protocol.AsyncResult<CapturedDocumentRoot> {
  const existing = capture.directories.get(root);
  let observation = existing;
  if (observation === undefined) {
    const enumerated = await enumerateDirectory(capture.project, root, currentStateDisplay);
    if (!enumerated.ok) return enumerated;
    observation = enumerated.data;
    capture.directories.set(root, observation);
  }
  if (!observation.exists) {
    return required
      ? failure("SOURCE_MISSING", `document root is missing: ${root}`, { file: root })
      : success({ documents: [], auxiliaries: [], filePaths: [] });
  }
  const documents: CapturedDocument[] = [];
  const auxiliaries: CapturedAuxiliary[] = [];
  for (const pathValue of observation.files) {
    if (!pathValue.startsWith(`${root}/`)) {
      return failure("INVALID_PATH", `document path escapes its root: ${pathValue}`, { file: pathValue });
    }
    const file = pathValue.slice(root.length + 1);
    const state = capture.workingDelta !== undefined && isCanonicalSpecFile(file)
      ? await observeIndexedDocument(capture, pathValue)
      : await observeFile(capture, pathValue);
    if (!state.ok) return state;
    capture.files.set(pathValue, state.data);
    if (state.data.state !== "loaded") {
      return failure("SOURCE_MISSING", `document source is missing: ${pathValue}`, {
        file: pathValue,
      });
    }
    if (!isCanonicalSpecFile(file)) {
      auxiliaries.push({ projectPath: pathValue, file, state: state.data });
      continue;
    }
    const content = decodeUtf8(state.data, pathValue);
    if (!content.ok) return content;
    const parsed = parseSpecDocument({ file, version, content: content.data });
    if (!parsed.ok) return parsed;
    if (parsed.data.chunks.length === 0) {
      auxiliaries.push({ projectPath: pathValue, file, state: state.data });
      continue;
    }
    documents.push({ projectPath: pathValue, file, state: state.data });
  }
  return success({
    documents,
    auxiliaries,
    filePaths: [...observation.files],
  });
}

function decodeUtf8(state: LoadedFileState, file: string): Protocol.Result<string> {
  try {
    return success(new TextDecoder("utf-8", { fatal: true }).decode(state.bytes));
  } catch {
    return failure("SOURCE_INVALID", `${file} is not valid UTF-8`, { file });
  }
}

function decodeRecordState(
  state: LoadedFileState,
  format: "json" | "yaml",
  file: string,
): Protocol.Result<JsonValue> {
  const decoded = decodeRecord({ format, bytes: state.bytes });
  if (!decoded.ok) {
    return failure("SOURCE_INVALID", `${file} is not valid ${format.toUpperCase()} data`, { file });
  }
  return success(decoded.data.value);
}

function requireJsonFileTerminator(state: LoadedFileState, file: string): Protocol.Result<null> {
  const text = decodeUtf8(state, file);
  if (!text.ok) return text;
  if (!text.data.endsWith("\n") || text.data.endsWith("\n\n")) {
    return failure("SOURCE_INVALID", `${file} must use the canonical JSON file terminator`, { file });
  }
  return success(null);
}

function decodeJsonEnvelope(
  state: LoadedFileState,
  file: string,
): Protocol.Result<PlainRecord> {
  const terminated = requireJsonFileTerminator(state, file);
  if (!terminated.ok) return terminated;
  const decoded = decodeRecordState(state, "json", file);
  if (!decoded.ok) return decoded;
  const record = plainRecord(decoded.data);
  return record === null
    ? failure("SOURCE_INVALID", `${file} must contain a JSON object`, { file })
    : success(record);
}

function rawEntry(
  file: Protocol.ProjectPath,
  key: Specs.StorageKey,
  state: StableFileState,
): Specs.StorageEntry {
  return state.state === "absent"
    ? { path: file, key, state: "absent" }
    : {
        path: file,
        key,
        state: "loaded",
        sha256: state.sha256,
        bytes: new Uint8Array(state.bytes),
      };
}

function parseCapturedDocuments(
  documents: readonly CapturedDocument[],
  version: Protocol.VersionRef,
): Protocol.Result<ParsedCapturedDocument[]> {
  const parsed: ParsedCapturedDocument[] = [];
  for (const document of documents) {
    const content = decodeUtf8(document.state, document.projectPath);
    if (!content.ok) return content;
    const result = parseSpecDocument({ file: document.file, version, content: content.data });
    if (!result.ok) return result;
    if (result.data.document.sha256 !== document.state.sha256) {
      return failure("SOURCE_INVALID", `document hash disagrees with exact bytes: ${document.projectPath}`, {
        file: document.projectPath,
      });
    }
    parsed.push({ ...document, parsed: result.data });
  }
  return success(parsed);
}

function sortEdges(edges: readonly Specs.Edge[]): Specs.Edge[] {
  return [...edges].sort((left, right) =>
    compareFields([left.rel, left.src, left.dst], [right.rel, right.src, right.dst]));
}

function sortArtifacts(bindings: readonly Specs.ArtifactBinding[]): Specs.ArtifactBinding[] {
  return [...bindings].sort((left, right) =>
    compareFields([left.tdd ?? "", left.owner], [right.tdd ?? "", right.owner]));
}

function canonicalCoverage(records: readonly Specs.TestCoverage[]): Specs.TestCoverage[] {
  return records.map((record) => ({
    ...record,
    subjects: [...record.subjects].sort(compareText),
    testTdds: [...record.testTdds].sort(compareText),
    childTests: [...record.childTests].sort(compareText),
    unitTargets: [...record.unitTargets].sort(compareText),
    requiredRuns: [...record.requiredRuns].sort((left, right) => compareText(left.id, right.id)),
  })).sort((left, right) => compareText(left.test, right.test));
}

function canonicalExports(
  exportsValue: readonly Specs.Snapshot["interfaceExports"][number][],
): Specs.Snapshot["interfaceExports"] {
  return [...exportsValue].sort((left, right) =>
    compareFields([left.boundary, left.symbol], [right.boundary, right.symbol]));
}

function canonicalUses(
  uses: readonly Specs.Snapshot["dependencyUses"][number][],
): Specs.Snapshot["dependencyUses"] {
  return uses.map((use) => ({ ...use, symbols: [...use.symbols].sort(compareText) }))
    .sort((left, right) => compareFields(
      [left.consumer, left.provider, left.boundaryConsumer, left.boundaryProvider],
      [right.consumer, right.provider, right.boundaryConsumer, right.boundaryProvider],
    ));
}

function canonicalRetiring(slices: readonly Specs.RetiringSlice[]): Specs.RetiringSlice[] {
  return slices.map((slice) => ({
    ...slice,
    roots: [...slice.roots].sort(compareText),
    chunks: [...slice.chunks].sort((left, right) => compareText(left.id, right.id)),
    documents: [...slice.documents].sort((left, right) => compareText(left.file, right.file)),
    edges: sortEdges(slice.edges),
    artifacts: sortArtifacts(slice.artifacts),
    testCoverage: canonicalCoverage(slice.testCoverage),
    interfaceExports: canonicalExports(slice.interfaceExports),
    dependencyUses: canonicalUses(slice.dependencyUses),
    obligations: [...slice.obligations].sort((left, right) =>
      compareFields([left.owner, left.target], [right.owner, right.target])),
  })).sort((left, right) => compareText(left.id, right.id));
}

function canonicalMigration(
  migration: NonNullable<Specs.Snapshot["migration"]>,
): NonNullable<Specs.Snapshot["migration"]> {
  return {
    ...migration,
    sourceChunks: [...migration.sourceChunks].sort((left, right) => compareText(left.id, right.id)),
    sourceEdges: sortEdges(migration.sourceEdges),
    sourceDocuments: [...migration.sourceDocuments].sort((left, right) => compareText(left.file, right.file)),
    sourceTestCoverage: canonicalCoverage(migration.sourceTestCoverage),
    sourceInterfaceExports: canonicalExports(migration.sourceInterfaceExports),
    sourceDependencyUses: canonicalUses(migration.sourceDependencyUses),
    artifacts: [...migration.artifacts].sort((left, right) => compareText(left.path, right.path)),
    auxiliaryFiles: [...migration.auxiliaryFiles].sort((left, right) => compareText(left.path, right.path)),
    dispositions: {
      ...migration.dispositions,
      chunks: [...migration.dispositions.chunks].map((item) => ({
        ...item,
        target_ids: [...item.target_ids].sort(compareText),
      })).sort((left, right) => compareText(left.source_id, right.source_id)),
      artifacts: [...migration.dispositions.artifacts].sort((left, right) =>
        compareText(left.source_path, right.source_path)),
      auxiliary_files: [...migration.dispositions.auxiliary_files].sort((left, right) =>
        compareText(left.path, right.path)),
    },
    expectedArtifacts: [...migration.expectedArtifacts].sort((left, right) => compareText(left.path, right.path)),
    authorizedEffects: migration.authorizedEffects.map((effect) => ({
      ...effect,
      paths: [...effect.paths].sort(compareText),
    })),
    artifactStates: [...migration.artifactStates].sort((left, right) =>
      compareText(left.sourcePath, right.sourcePath)),
  };
}

function finalizeSnapshot(
  value: Omit<Specs.Snapshot, "revision">,
): Protocol.Result<Specs.Snapshot> {
  const canonical: Omit<Specs.Snapshot, "revision"> = {
    ...value,
    chunks: [...value.chunks].sort((left, right) => compareText(left.id, right.id)),
    documents: [...value.documents].sort((left, right) => compareText(left.file, right.file)),
    edges: sortEdges(value.edges),
    artifacts: sortArtifacts(value.artifacts),
    testCoverage: canonicalCoverage(value.testCoverage),
    ...(value.migration === undefined ? {} : { migration: canonicalMigration(value.migration) }),
    interfaceExports: canonicalExports(value.interfaceExports),
    dependencyUses: canonicalUses(value.dependencyUses),
    retiring: canonicalRetiring(value.retiring),
    ...(value.continuation === undefined ? {} : { continuation: {
      protocol: "spec-continuation/1" as const,
      origins: [...value.continuation.origins].sort((left, right) => compareText(left.id, right.id)),
      resolutions: [...value.continuation.resolutions].sort((left, right) => compareText(left.originId, right.originId)),
    } }),
  };
  const revision = hashSnapshot(canonical);
  if (!revision.ok) return revision;
  return schemaResult(
    SpecsSnapshotSchema,
    { ...canonical, revision: revision.data },
    "snapshot",
  );
}

function finalizeStorage(
  value: Omit<Specs.StorageSnapshot, "fingerprint">,
): Protocol.Result<Specs.StorageSnapshot> {
  const canonical: Omit<Specs.StorageSnapshot, "fingerprint"> = {
    ...value,
    completeRoots: value.completeRoots.map((root) => ({
      ...root,
      filePaths: [...root.filePaths].sort(compareText),
    })).sort((left, right) => compareFields(
      [left.version.kind, left.version.kind === "version" ? left.version.id : "", left.root],
      [right.version.kind, right.version.kind === "version" ? right.version.id : "", right.root],
    )),
    entries: [...value.entries].sort((left, right) => compareText(left.path, right.path)),
  };
  const fingerprint = hashStorage(canonical);
  return fingerprint.ok ? success({ ...canonical, fingerprint: fingerprint.data }) : fingerprint;
}

function finalizeMutation(
  value: Omit<Specs.MutationSnapshot, "revision">,
): Protocol.Result<Specs.MutationSnapshot> {
  const revision = hashMutation(value);
  return revision.ok ? success({ ...value, revision: revision.data }) : revision;
}

function parseYamlSchema<T>(
  state: StableFileState,
  file: string,
  schema: RuntimeSchema<T>,
  missingCode: Protocol.ErrorCode,
): Protocol.Result<T> {
  if (state.state === "absent") {
    return failure(missingCode, `source is missing: ${file}`, { file });
  }
  const decoded = decodeRecordState(state, "yaml", file);
  return decoded.ok ? schemaResult(schema, decoded.data, file) : decoded;
}

function parseVersionMeta(
  state: StableFileState,
  file: string,
  expectedVersion: Protocol.VersionId,
): Protocol.Result<VersionMeta> {
  const parsed = parseYamlSchema(state, file, VersionMetaSchema, "VERSION_NOT_FOUND");
  if (!parsed.ok) return parsed;
  if (parsed.data.storage_format !== undefined && parsed.data.projection !== "indexed/1") {
    return failure("SOURCE_INVALID", "Delta storage requires the indexed revision projection", { file, field: "storage_format" });
  }
  if (parsed.data.version !== expectedVersion) {
    return failure(
      "SOURCE_INVALID",
      `version metadata identity mismatch: expected ${expectedVersion}, recorded ${parsed.data.version}`,
      { file, field: "version" },
    );
  }
  return parsed;
}

interface VersionIdentity {
  version: Protocol.VersionId;
  phase: VersionMeta["phase"];
  merged: boolean;
  basedOn: Protocol.VersionId | null;
  projection?: IndexedProjection | undefined;
  storageFormat?: VersionMeta["storage_format"];
}

function versionIdentity(meta: Pick<VersionMeta, "version" | "phase" | "merged_at" | "dependencies" | "projection" | "storage_format">): VersionIdentity {
  return {
    version: meta.version,
    phase: meta.phase,
    merged: meta.merged_at !== null || meta.phase === "merged",
    basedOn: meta.dependencies.based_on,
    projection: meta.projection,
    storageFormat: meta.storage_format,
  };
}

const versionIdentitySchema = VersionMetaSchema.innerType().pick({
  version: true,
  phase: true,
  merged_at: true,
  dependencies: true,
  projection: true,
  storage_format: true,
});

/** Recognize the block layout we write; other historical YAML keeps its strict reader. */
function projectVersionIdentity(text: string, file: string): Protocol.Result<string | null> {
  const projection: string[] = [];
  const rootKeys = new Set<string>();
  const dependencyKeys = new Set<string>();
  const identityKeys = new Set(["version", "phase", "merged_at", "projection", "storage_format"]);
  let rootKey = "";
  let dependencyKey = "";
  let dependenciesBlock = false;
  let payloadBlockIndent: number | null = null;
  let payloadQuote: "'" | '"' | null = null;
  const quotedEnd = (value: string, quote: "'" | '"', start: number): boolean => {
    for (let index = start; index < value.length; index += 1) {
      if (quote === '"' && value[index] === "\\") { index += 1; continue; }
      if (value[index] !== quote) continue;
      if (quote === "'" && value[index + 1] === "'") { index += 1; continue; }
      return true;
    }
    return false;
  };
  const observePayloadScalar = (value: string, indent: number): void => {
    if (/^[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:[ \t]+#.*)?$/.test(value)) payloadBlockIndent = indent;
    if ((value.startsWith('"') || value.startsWith("'")) &&
        !quotedEnd(value, value[0] as "'" | '"', 1)) payloadQuote = value[0] as "'" | '"';
  };
  const scalarLayout = (value: string): boolean => {
    if (value.startsWith('"')) return /^"(?:[^"\\]|\\.)*"(?:[ \t]+#.*)?$/.test(value);
    if (value.startsWith("'")) return /^'(?:[^']|'')*'(?:[ \t]+#.*)?$/.test(value);
    if (/^[\[{]/.test(value)) return /^(?:\[\]|\{\})(?:[ \t]+#.*)?$/.test(value);
    if (/^[&*!?%@`]/.test(value)) return false;
    if (/^[|>]/.test(value)) return /^[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:[ \t]+#.*)?$/.test(value);
    return true;
  };
  const observePayloadLine = (line: string, indent: number): boolean => {
    const payload = /^(?:-[ \t]+)?(?:(?:[A-Za-z0-9_./-]+|'(?:[^']|'')*'|"(?:[^"\\]|\\.)*"):(?:[ \t]+|$))?(.*)$/.exec(line.trimStart());
    if (payload === null) return false;
    const value = payload[1]!.trim();
    if (/^[\[{&*!?%@`]/.test(value) && !scalarLayout(value)) return false;
    observePayloadScalar(value, indent);
    return true;
  };
  let offset = 0;
  while (offset < text.length) {
    const next = text.indexOf("\n", offset);
    let line = text.slice(offset, next === -1 ? text.length : next);
    offset = next === -1 ? text.length : next + 1;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.includes("\r")) return success(null);
    if (payloadQuote !== null) {
      if (quotedEnd(line, payloadQuote, 0)) payloadQuote = null;
      continue;
    }
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue;
    const indent = /^ */.exec(line)![0].length;
    if (payloadBlockIndent !== null) {
      if (indent > payloadBlockIndent) continue;
      payloadBlockIndent = null;
    }
    if (/^[ \t]/.test(line)) {
      // Identity values written by AIT are single-line scalars. A continuation
      // may change their meaning, so it belongs to the full historical reader.
      if (rootKey === "" || identityKeys.has(rootKey) || !line.startsWith(" ")) return success(null);
      if (rootKey !== "dependencies") {
        // Track only scalar boundaries, never the objects in skipped payloads.
        // Quoted continuations and literal bodies may contain identity words.
        if (!observePayloadLine(line, indent)) return success(null);
        continue;
      }
      if (!dependenciesBlock) return success(null);
      if (line.startsWith("   ")) {
        if (dependencyKey === "" || dependencyKey === "based_on" || !observePayloadLine(line, indent)) return success(null);
        continue;
      }
      const member = /^  ([A-Za-z_][A-Za-z0-9_]*):(?:[ \t]+(.*))?$/.exec(line);
      if (member === null) return success(null);
      dependencyKey = member[1]!;
      if (dependencyKeys.has(dependencyKey)) return failure("SOURCE_INVALID",
        `version metadata has duplicate dependencies.${dependencyKey}`, { file, field: `dependencies.${dependencyKey}` });
      dependencyKeys.add(dependencyKey);
      const value = (member[2] ?? "").trim();
      if (!scalarLayout(value)) return success(null);
      if (dependencyKey === "based_on") {
        if (/^[|>]/.test(value)) return success(null);
        projection.push(line);
      }
      continue;
    }
    const member = /^([A-Za-z_][A-Za-z0-9_]*):(?:[ \t]+(.*))?$/.exec(line);
    if (member === null) return success(null);
    rootKey = member[1]!;
    dependencyKey = "";
    dependenciesBlock = false;
    if (rootKeys.has(rootKey)) return failure("SOURCE_INVALID",
      `version metadata has duplicate ${rootKey}`, { file, field: rootKey });
    rootKeys.add(rootKey);
    const value = (member[2] ?? "").trim();
    if (!scalarLayout(value) && (identityKeys.has(rootKey) || rootKey === "dependencies" ||
        !value.startsWith('"') && !value.startsWith("'"))) return success(null);
    if (rootKey === "dependencies") {
      if (/^(?:#.*)?$/.test(value)) dependenciesBlock = true;
      else if (!/^(?:null|~|\{\})(?:[ \t]+#.*)?$/i.test(value)) return success(null);
      projection.push(line);
    } else if (identityKeys.has(rootKey)) {
      if (/^[|>]/.test(value)) return success(null);
      projection.push(line);
    } else {
      observePayloadScalar(value, 0);
    }
  }
  if (payloadQuote !== null) return success(null);
  return success(projection.join("\n") + "\n");
}

function parseVersionIdentity(
  state: StableFileState,
  file: string,
  expectedVersion: Protocol.VersionId,
): Protocol.Result<VersionIdentity> {
  if (state.state === "absent") return failure("VERSION_NOT_FOUND", `source is missing: ${file}`, { file });
  const text = decodeUtf8(state, file);
  if (!text.ok) return text;
  const projection = projectVersionIdentity(text.data, file);
  if (!projection.ok) return projection;
  if (projection.data === null) {
    const full = parseVersionMeta(state, file, expectedVersion);
    return full.ok ? success(versionIdentity(full.data)) : full;
  }
  const decoded = decodeRecord({ format: "yaml", bytes: Buffer.from(projection.data, "utf8") });
  if (!decoded.ok) return failure("SOURCE_INVALID", `${file} has invalid version identity YAML`, { file });
  const parsed = schemaResult(versionIdentitySchema, decoded.data.value, file);
  if (!parsed.ok) return parsed;
  if (parsed.data.version !== expectedVersion) return failure("SOURCE_INVALID",
    `version metadata identity mismatch: expected ${expectedVersion}, recorded ${parsed.data.version}`,
    { file, field: "version" });
  if (parsed.data.storage_format !== undefined && parsed.data.projection !== "indexed/1") {
    return failure("SOURCE_INVALID", "Delta storage requires the indexed revision projection", { file, field: "storage_format" });
  }
  return success(versionIdentity(parsed.data));
}

/** Keep only identity and the actual raw digest after each version file is read. */
async function readVersionIdentitySource(
  project: Protocol.ProjectContext,
  version: Protocol.VersionId,
): Protocol.AsyncResult<{ identity: VersionIdentity; sha256: Protocol.Sha256 }> {
  const file = versionMetaPath(version);
  const state = await readStableFile(project, file);
  if (!state.ok) return state;
  const identity = parseVersionIdentity(state.data, file, version);
  if (!identity.ok) return identity;
  if (state.data.state !== "loaded") return failure("VERSION_NOT_FOUND", `source is missing: ${file}`, { file });
  return success({ identity: identity.data, sha256: state.data.sha256 });
}

function parseProfile(state: LoadedFileState): Protocol.Result<ProfileEnvelope> {
  const decoded = decodeJsonEnvelope(state, PROFILE_PATH);
  if (!decoded.ok) return decoded;
  if (!hasExactKeys(decoded.data, ["schema", "profile", "basedOnVersion"])) {
    return failure("SOURCE_INVALID", `${PROFILE_PATH} has unknown or missing fields`, {
      file: PROFILE_PATH,
    });
  }
  const basedOnVersion = decoded.data.basedOnVersion;
  if (
    decoded.data.schema !== "ait-project-profile/1" ||
    decoded.data.profile !== "spec-evolution/1" ||
    (basedOnVersion !== null &&
      (typeof basedOnVersion !== "string" || !VERSION_PATTERN.test(basedOnVersion)))
  ) {
    return failure("SOURCE_INVALID", `${PROFILE_PATH} is not a valid project profile`, {
      file: PROFILE_PATH,
    });
  }
  return success({
    schema: "ait-project-profile/1",
    profile: "spec-evolution/1",
    basedOnVersion: basedOnVersion as Protocol.VersionId | null,
  });
}

function arrayField(record: PlainRecord, key: string, file: string): Protocol.Result<unknown[]> {
  const value = record[key];
  return Array.isArray(value)
    ? success(value)
    : failure("SOURCE_INVALID", `${file}.${key} must be an array`, { file, field: key });
}

function validateGraphPayload(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  value: GraphEnvelope,
  file: string,
): Protocol.Result<GraphEnvelope> {
  const shell = schemaResult(SpecsSnapshotSchema, {
    profile: "spec-evolution/1",
    project,
    version,
    revision: ZERO_SHA256,
    chunks: [],
    edges: value.edges,
    documents: [],
    artifacts: value.artifacts,
    testCoverage: value.testCoverage,
    interfaceExports: value.interfaceExports,
    dependencyUses: value.dependencyUses,
    retiring: [],
  }, `${file}.payload`);
  if (!shell.ok) return shell;
  return success({
    ...value,
    edges: shell.data.edges,
    artifacts: shell.data.artifacts,
    testCoverage: shell.data.testCoverage,
    interfaceExports: shell.data.interfaceExports,
    dependencyUses: shell.data.dependencyUses,
  });
}

function parseGraphEnvelope(
  state: StableFileState,
  file: string,
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
): Protocol.Result<GraphEnvelope> {
  if (state.state === "absent") {
    return success({
      nodes: [],
      edges: [],
      artifacts: [],
      testCoverage: [],
      interfaceExports: [],
      dependencyUses: [],
    });
  }
  const decoded = decodeJsonEnvelope(state, file);
  if (!decoded.ok) return decoded;
  const keys = [
    "schema",
    "nodes",
    "edges",
    "artifacts",
    "testCoverage",
    "interfaceExports",
    "dependencyUses",
  ];
  const { schema } = decoded.data;
  if (!hasExactKeys(decoded.data, keys) || (schema !== "ait-specgraph/1" && schema !== DIRECT_GRAPH_SCHEMA)) {
    return failure("SOURCE_INVALID", `${file} is not a supported specgraph envelope`, { file });
  }
  if (schema === DIRECT_GRAPH_SCHEMA) {
    const graph = {
      graphSchema: schema,
      nodes: decoded.data.nodes,
      edges: decoded.data.edges,
      artifacts: decoded.data.artifacts,
      testCoverage: decoded.data.testCoverage,
      interfaceExports: decoded.data.interfaceExports,
      dependencyUses: decoded.data.dependencyUses,
    } as GraphEnvelope;
    const checked = requireIndexedBytes(state, file, encodeIndexedGraph(graph));
    if (!checked.ok) return checked;
    const facts = verifyDirectFileMembership(graph, file);
    return facts.ok ? success(graph) : facts;
  }
  const nodesRaw = arrayField(decoded.data, "nodes", file);
  if (!nodesRaw.ok) return nodesRaw;
  const edgesRaw = arrayField(decoded.data, "edges", file);
  if (!edgesRaw.ok) return edgesRaw;
  const artifactsRaw = arrayField(decoded.data, "artifacts", file);
  if (!artifactsRaw.ok) return artifactsRaw;
  const coverageRaw = arrayField(decoded.data, "testCoverage", file);
  if (!coverageRaw.ok) return coverageRaw;
  const exportsRaw = arrayField(decoded.data, "interfaceExports", file);
  if (!exportsRaw.ok) return exportsRaw;
  const usesRaw = arrayField(decoded.data, "dependencyUses", file);
  if (!usesRaw.ok) return usesRaw;

  const nodes: Specs.NodeFact[] = [];
  for (let index = 0; index < nodesRaw.data.length; index += 1) {
    const node = schemaResult(SpecsNodeFactSchema, nodesRaw.data[index], `${file}.nodes[${index}]`);
    if (!node.ok) return node;
    nodes.push(node.data);
  }
  const edges: Specs.Edge[] = [];
  for (let index = 0; index < edgesRaw.data.length; index += 1) {
    const edge = schemaResult(SpecsEdgeSchema, edgesRaw.data[index], `${file}.edges[${index}]`);
    if (!edge.ok) return edge;
    edges.push(edge.data);
  }
  const artifacts: Specs.ArtifactBinding[] = [];
  for (let index = 0; index < artifactsRaw.data.length; index += 1) {
    const artifact = schemaResult(
      SpecsArtifactBindingSchema,
      artifactsRaw.data[index],
      `${file}.artifacts[${index}]`,
    );
    if (!artifact.ok) return artifact;
    artifacts.push(artifact.data);
  }
  const testCoverage: Specs.TestCoverage[] = [];
  for (let index = 0; index < coverageRaw.data.length; index += 1) {
    const coverage = schemaResult(
      SpecsTestCoverageSchema,
      coverageRaw.data[index],
      `${file}.testCoverage[${index}]`,
    );
    if (!coverage.ok) return coverage;
    testCoverage.push(coverage.data);
  }
  return validateGraphPayload(project, version, {
    nodes,
    edges,
    artifacts,
    testCoverage,
    interfaceExports: exportsRaw.data as Specs.Snapshot["interfaceExports"],
    dependencyUses: usesRaw.data as Specs.Snapshot["dependencyUses"],
  }, file);
}

async function parseRetiringEnvelope(
  state: StableFileState,
  file: string,
  capture: Capture,
  active: {
    version: Protocol.VersionRef;
    basedOn: Protocol.VersionId | null;
    migration: Specs.Snapshot["migration"];
    indexed?: true;
    bindSettledDecisions?(value: PlainRecord): Protocol.AsyncResult<IndexedRetirementBinding[] | null>;
    readMigrationSource?(files: ReadonlySet<Protocol.SpecFile>): Protocol.AsyncResult<MigrationStorageState>;
    readChangeSource(revision: Specs.SemanticRevision, files: Protocol.SpecFile[]): Protocol.AsyncResult<RetirementSource>;
  },
): Protocol.AsyncResult<RetiringEnvelope> {
  if (state.state === "absent") return success({ slices: [] });
  const decoded = decodeJsonEnvelope(state, file);
  if (!decoded.ok) return decoded;
  if (active.indexed && !Buffer.from(state.bytes).equals(Buffer.from(historyProjectionJson(decoded.data) + "\n", "utf8"))) {
    return failure("SOURCE_INVALID", "Retirement metadata is not encoded with the canonical storage codec", { file });
  }
  if (decoded.data.schema === "ait-retirement-decisions/1") {
    if (!Array.isArray(decoded.data.slices)) return failure("SOURCE_INVALID", "Retirement decisions lack their member list", { file });
    if (active.bindSettledDecisions !== undefined) {
      const bound = await active.bindSettledDecisions(decoded.data);
      if (!bound.ok) return bound;
      if (bound.data !== null) return success({ slices: [], bindings: bound.data });
    }
    const sources = new Map<string, RetirementSource>();
    const required = new Map<Specs.SemanticRevision, Set<Protocol.SpecFile>>();
    for (const raw of decoded.data.slices) {
      const row = plainRecord(raw);
      if (typeof row?.sourceRevision !== "string" || !SHA256_PATTERN.test(row.sourceRevision) ||
          !Array.isArray(row.files) || row.files.some((file) => typeof file !== "string" || !isCanonicalSpecFile(file))) {
        return failure("SOURCE_INVALID", "Invalid retirement source revision or file selection", { file });
      }
      const files = required.get(row.sourceRevision) ?? new Set<Protocol.SpecFile>();
      for (const selected of row.files as Protocol.SpecFile[]) files.add(selected);
      required.set(row.sourceRevision, files);
    }
    const fromMigration = (migration: NonNullable<Specs.Snapshot["migration"]>): RetirementSource => {
      const chunks = new Map(migration.sourceChunks.map(chunk => [chunk.id, chunk]));
      return { chunks: migration.sourceChunks, documents: migration.sourceDocuments, edges: migration.sourceEdges,
        artifacts: migration.artifacts.filter(artifact => artifact.owner !== null && chunks.has(artifact.owner)).map(artifact =>
          ({ owner: artifact.owner!, target: artifact.path, tdd: chunks.get(artifact.owner!)!.file })),
        testCoverage: migration.sourceTestCoverage, interfaceExports: migration.sourceInterfaceExports, dependencyUses: migration.sourceDependencyUses };
    };
    if (active.migration !== undefined) {
      const revision = active.migration.observation.specRevision;
      const files = required.get(revision);
      if (files !== undefined) {
        const migration = active.readMigrationSource === undefined
          ? success(active.migration)
          : await active.readMigrationSource(files);
        if (!migration.ok) return migration;
        sources.set(revision, fromMigration(migration.data));
      }
    }
    if (active.version.kind === "version") {
      let previous = active.basedOn;
      const visited = new Set<string>([active.version.id]);
      while (previous !== null && [...required.keys()].some((revision) => !sources.has(revision))) {
        if (visited.has(previous)) return failure("SOURCE_INVALID", "Retirement version inheritance contains a cycle", { file });
        visited.add(previous);
        const migrationFile = migrationProbePath(previous), raw = await observeFile(capture, migrationFile); if (!raw.ok) return raw;
        const sourceVersion = { kind: "version", id: previous } as const;
        const migration = await parseMigrationEnvelope(capture, sourceVersion, raw.data, migrationFile, undefined, new Set());
        if (!migration.ok) return migration;
        if (migration.data !== null) {
          const original = validateMigrationState(capture.project, { kind: "version", id: previous }, migration.data.migration, migrationFile);
          if (!original.ok) return original;
          const revision = original.data.observation.specRevision;
          const files = required.get(revision);
          if (files !== undefined && !sources.has(revision)) {
            const selected = migration.data.references !== undefined
              ? await parseMigrationEnvelope(capture, sourceVersion, raw.data, migrationFile, undefined, files)
              : migration;
            if (!selected.ok) return selected;
            if (selected.data !== null) sources.set(revision, fromMigration(selected.data.migration));
          }
        }
        const identity = await observeVersionIdentity(capture, previous);
        if (!identity.ok) return identity;
        previous = identity.data.basedOn;
      }
      for (const [revision, files] of required) if (!sources.has(revision)) {
        const source = await active.readChangeSource(revision, [...files]);
        if (!source.ok) return source;
        sources.set(revision, source.data);
      }
    }
    const result = decodeRetiringRecord(decoded.data, new Map(), sources);
    return result.ok ? success({ slices: result.data.slices,
      ...(result.data.continuation === undefined ? {} : { continuation: result.data.continuation }) }) : result;
  }
  if (decoded.data.schema === "ait-spec-retiring/2") {
    const originals = new Map<string, string>();
    if (Array.isArray(decoded.data.documents)) for (const entry of decoded.data.documents) {
      const original = entry?.document?.body?.path;
      if (original === undefined) continue;
      if (typeof original !== "string" || !isCanonicalProjectPath(original) ||
          !/^project-docs\/(?:versions\/v\d+\.\d+\/|\.meta\/spec-lifecycle\/v\d+\.\d+\/documents\/)/.test(original))
        return failure("SOURCE_INVALID", "retiring original file reference is invalid", { file });
      if (originals.has(original)) continue;
      const raw = await observeFile(capture, original); if (!raw.ok) return raw;
      if (raw.data.state !== "loaded") return failure("SOURCE_MISSING", "retiring original file is missing", { file: original });
      const content = decodeUtf8(raw.data, original); if (!content.ok) return content;
      originals.set(original, content.data);
    }
    const result = decodeRetiringRecord(decoded.data, originals);
    return result.ok ? success({ slices: result.data.slices,
      ...(result.data.continuation === undefined ? {} : { continuation: result.data.continuation }) }) : result;
  }
  if (
    !hasExactKeys(decoded.data, Object.hasOwn(decoded.data, "continuation")
      ? ["schema", "slices", "continuation"] : ["schema", "slices"]) ||
    decoded.data.schema !== "ait-spec-retiring/1" ||
    !Array.isArray(decoded.data.slices)
  ) {
    return failure("SOURCE_INVALID", `${file} is not an ait-spec-retiring/1 envelope`, { file });
  }
  const slices: Specs.RetiringSlice[] = [];
  for (let index = 0; index < decoded.data.slices.length; index += 1) {
    const slice = schemaResult(
      SpecsRetiringSliceSchema,
      decoded.data.slices[index],
      `${file}.slices[${index}]`,
    );
    if (!slice.ok) return slice;
    slices.push(slice.data);
  }
  if (!Object.hasOwn(decoded.data, "continuation")) return success({ slices });
  const continuation = schemaResult(SpecsSpecContinuationSchema, decoded.data.continuation, `${file}.continuation`);
  return continuation.ok ? success({ slices, continuation: continuation.data }) : continuation;
}

function isHistoryEnvelope(record: PlainRecord | null): record is PlainRecord {
  return record !== null && hasExactKeys(record, ["schema", "history"]) && record.schema === "ait-spec-history/1";
}

function parseHistoryEnvelope(
  state: StableFileState,
  file: string,
): Protocol.Result<Specs.ChangeHistory | null> {
  if (state.state === "absent") return success(null);
  const decoded = decodeJsonEnvelope(state, file);
  if (!decoded.ok) return decoded;
  if (!isHistoryEnvelope(decoded.data)) {
    return failure("SOURCE_INVALID", `${file} is not an ait-spec-history/1 envelope`, { file });
  }
  return schemaResult(SpecsChangeHistorySchema, decoded.data.history, `${file}.history`);
}

// Persisted history is read through the sole schema/storage codec. Its declared
// graph sets have already been canonically ordered by that codec; decision
// order remains data. Encode only this strict JSON projection for the raw
// origin/decision fingerprints, without creating another graph/hash owner.
function historyProjectionJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(historyProjectionJson).join(",")}]`;
  return `{${Object.keys(value).sort(compareText).map((key) =>
    `${JSON.stringify(key)}:${historyProjectionJson((value as PlainRecord)[key])}`).join(",")}}`;
}

function historyProjectionDigest(value: unknown): Protocol.Result<Protocol.Sha256> {
  const hashed = fingerprint({ bytes: new Uint8Array(Buffer.from(historyProjectionJson(value), "utf8")), mode: "raw" });
  return hashed.ok ? success(hashed.data.sha256) : hashed;
}

function verifyOriginSourceGraph(
  origin: Specs.ContinuationOrigin,
  slice: Specs.RetiringSlice,
  file: string,
): Protocol.Result<Set<Protocol.ChunkId>> {
  const chunks = new Map(slice.chunks.map((chunk) => [chunk.id, chunk]));
  const parsedSourceIds = new Set<Protocol.ChunkId>();
  for (const document of slice.documents) {
    const parsed = parseSpecDocument({ file: document.file, version: document.version, content: document.content });
    if (!parsed.ok) return parsed;
    if (historyProjectionJson(parsed.data.document) !== historyProjectionJson(document)) {
      return failure("SOURCE_INVALID", `Origin ${origin.id} archived document ranges do not match their actual raw source`, { file, field: "retiring.documents" });
    }
    for (const actual of parsed.data.chunks) {
      const chunk = chunks.get(actual.id);
      if (parsedSourceIds.has(actual.id) || chunk === undefined || chunk.file !== document.file
        || chunk.content !== actual.content || chunk.source.sha256 !== actual.source.sha256
        || chunk.title !== actual.title || chunk.startLine !== actual.startLine || chunk.summary !== actual.summary) {
        return failure("SOURCE_INVALID", `Origin ${origin.id} archived chunk ${actual.id} does not match its actual raw source`, { file, chunk: actual.id });
      }
      parsedSourceIds.add(actual.id);
    }
  }
  if (parsedSourceIds.size !== chunks.size) return failure("SOURCE_MISSING", `Origin ${origin.id} archived graph contains chunks without actual raw source`, { file, chunk: origin.root });
  const roots = new Map<Protocol.SpecFile, Specs.Chunk>();
  for (const chunk of slice.chunks) if (chunk.role === "root") {
    if (roots.has(chunk.file)) return failure("SOURCE_INVALID", `Origin source ${slice.id} has ambiguous file root ${chunk.file}`, { file, chunk: chunk.id });
    roots.set(chunk.file, chunk);
  }
  const prd = [...roots.values()].filter((chunk) => chunk.layer === "prd");
  if (prd.length !== 1) return failure("SOURCE_INVALID", `Origin ${origin.id} has no unique original PRD root`, { file, chunk: origin.root });
  const outgoing = new Map<string, Set<string>>();
  const dependencyOutgoing = new Map<string, Set<string>>();
  const dependencyIndegree = new Map(slice.chunks.map((chunk) => [chunk.id, 0]));
  const indegree = new Map(slice.chunks.map((chunk) => [chunk.id, 0]));
  const add = (src: string, dst: string): Protocol.Result<null> => {
    if (!chunks.has(src) || !chunks.has(dst)) return failure("SOURCE_MISSING", `Origin source structural edge has missing endpoint ${src} -> ${dst}`, { file, chunk: !chunks.has(src) ? src : dst });
    const targets = outgoing.get(src) ?? new Set<string>();
    if (!targets.has(dst)) { targets.add(dst); indegree.set(dst, indegree.get(dst)! + 1); }
    outgoing.set(src, targets);
    return success(null);
  };
  for (const chunk of slice.chunks) {
    if (!sameVersion(chunk.source.version, origin.sourceVersion)) return failure("SOURCE_INVALID", `Origin ${origin.id} mixes original source versions`, { file, chunk: chunk.id });
    if (chunk.containingChunk === null) continue;
    const parent = chunks.get(chunk.containingChunk);
    if (parent === undefined || parent.file !== chunk.file || parent.layer !== chunk.layer || parent.role !== "root") {
      return failure("SOURCE_INVALID", `Origin ${origin.id} has an invalid original containing root`, { file, chunk: chunk.id });
    }
    const checked = add(parent.id, chunk.id); if (!checked.ok) return checked;
  }
  for (const edge of slice.edges) {
    const src = chunks.get(edge.src), dst = chunks.get(edge.dst);
    if (src === undefined || dst === undefined) return failure("SOURCE_MISSING", `Origin ${origin.id} source graph has a missing edge endpoint`, { file, chunk: src === undefined ? edge.src : edge.dst });
    if ((edge.rel === "derives" && (src.layer !== "prd" || src.role === "test" || dst.layer !== "fsd" || dst.role === "test"))
      || (edge.rel === "decomposes" && (src.layer !== "fsd" || src.role !== "responsibility" || dst.layer !== "fsd" || dst.role !== "root" || src.file === dst.file))
      || (edge.rel === "details" && (src.layer !== "fsd" || !["responsibility", "test"].includes(src.role) || dst.layer !== "tdd"))) {
      return failure("SOURCE_INVALID", `Origin ${origin.id} has an invalid original ${edge.rel} relationship`, { file, chunk: src.id });
    }
    if (edge.rel === "depends_on") {
      if (src.layer !== "fsd" || dst.layer !== "fsd" || src.role !== "responsibility" || dst.role !== "responsibility"
        || src.id === dst.id || src.file !== dst.file || src.containingChunk !== dst.containingChunk) {
        return failure("SOURCE_INVALID", `Origin ${origin.id} has an invalid original sibling dependency`, { file, chunk: src.id });
      }
      const dependencies = dependencyOutgoing.get(src.id) ?? new Set<string>();
      if (!dependencies.has(dst.id)) { dependencies.add(dst.id); dependencyIndegree.set(dst.id, dependencyIndegree.get(dst.id)! + 1); }
      dependencyOutgoing.set(src.id, dependencies);
      continue;
    }
    const target = edge.rel === "details" || edge.rel === "derives" ? roots.get(dst.file) : dst;
    if (target === undefined) return failure("SOURCE_INVALID", `Origin ${origin.id} source endpoint has no owning file root`, { file, chunk: dst.id });
    const checked = add(src.id, target.id); if (!checked.ok) return checked;
  }
  const queue = [...indegree].filter(([, count]) => count === 0).map(([id]) => id);
  let visited = 0;
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    visited += 1;
    for (const dst of outgoing.get(queue[cursor]!) ?? []) {
      const degree = indegree.get(dst)! - 1; indegree.set(dst, degree); if (degree === 0) queue.push(dst);
    }
  }
  if (visited !== chunks.size) return failure("SOURCE_INVALID", `Origin ${origin.id} original structural graph contains a cycle`, { file, chunk: origin.root });
  const dependencyQueue = [...dependencyIndegree].filter(([, count]) => count === 0).map(([id]) => id);
  for (let cursor = 0; cursor < dependencyQueue.length; cursor += 1) for (const dst of dependencyOutgoing.get(dependencyQueue[cursor]!) ?? []) {
    const degree = dependencyIndegree.get(dst)! - 1; dependencyIndegree.set(dst, degree); if (degree === 0) dependencyQueue.push(dst);
  }
  if (dependencyQueue.length !== chunks.size) return failure("SOURCE_INVALID", `Origin ${origin.id} original dependency graph contains a cycle`, { file, chunk: origin.root });
  const reachable = new Set([prd[0]!.id]);
  const pending = [prd[0]!.id];
  for (let cursor = 0; cursor < pending.length; cursor += 1) for (const dst of outgoing.get(pending[cursor]!) ?? []) {
    if (!reachable.has(dst)) { reachable.add(dst); pending.push(dst); }
  }
  if (!reachable.has(origin.root)) return failure("SOURCE_INVALID", `Origin ${origin.id} is not traceable to its original PRD source`, { file, chunk: origin.root });
  return success(reachable);
}

function verifyContinuationHistory(
  snapshot: Pick<Specs.Snapshot, "artifacts" | "continuation" | "migration" | "retiring" | "version"> & {
    documents: readonly Pick<Specs.DocumentSnapshot, "file">[];
    chunks: readonly Pick<Specs.Chunk, "id">[];
  },
  history: Specs.ChangeHistory | null,
  file: string,
): Protocol.Result<null> {
  const continuation = snapshot.continuation;
  if (continuation === undefined || continuation.origins.length === 0) return success(null);
  if (snapshot.version.kind !== "version" || snapshot.migration !== undefined || history === null) {
    return failure("SOURCE_INVALID", "Current continuation requires its ordinary working version and actual change history", { file, field: "continuation" });
  }
  const triggers = new Map<string, number[]>();
  const resolutions = new Map<string, number[]>();
  const decisionsByOrigin = new Map<string, { index: number; batch: Specs.ChangeBatch }[]>();
  const originById = new Map(continuation.origins.map((origin) => [origin.id, origin]));
  const selectedById = new Map(continuation.resolutions.map((resolution) => [resolution.originId, resolution]));
  // Each stored batch is inspected once. No recursive prefix replay, previous
  // version scan, transaction lookup, or future completion assertion is needed.
  for (let index = 0; index < history.batches.length; index += 1) {
    const batch = history.batches[index]!;
    const digest = historyProjectionDigest(batch.changes); if (!digest.ok) return digest;
    const key = `${batch.baseRevision}\u0000${batch.validation.stage}\u0000${digest.data}`;
    const matches = triggers.get(key) ?? []; matches.push(index); triggers.set(key, matches);
    const selection = batch.changes.continuation;
    if (selection === undefined || !originById.has(selection.originId)) continue;
    const originDecisions = decisionsByOrigin.get(selection.originId) ?? [];
    originDecisions.push({ index, batch }); decisionsByOrigin.set(selection.originId, originDecisions);
    const decision = historyProjectionDigest({ domain: "ait-origin-resolution/1", originId: selection.originId,
      action: selection.action, targetRoots: [], decisions: batch.changes.decisions, graph: batch.changes.graph });
    if (!decision.ok) return decision;
    const identity = `${selection.originId}\u0000${decision.data}`;
    const choices = resolutions.get(identity) ?? []; choices.push(index); resolutions.set(identity, choices);
  }
  const targets = new Map<string, string>();
  const reserve = (target: string, owner: string): Protocol.Result<null> => {
    const key = process.platform === "win32" ? target.toLowerCase() : target;
    const previous = targets.get(key);
    if (previous !== undefined) return failure("TARGET_NOT_UNIQUE", `Current artifact target ${target} is owned by both ${previous} and ${owner}`, { file, field: "continuation" });
    targets.set(key, owner); return success(null);
  };
  for (const binding of snapshot.artifacts) { const checked = reserve(binding.target, `current:${binding.owner}`); if (!checked.ok) return checked; }
  const actualObligations = new Set<string>();
  for (const slice of snapshot.retiring) for (const obligation of slice.obligations) {
    const key = process.platform === "win32" ? obligation.target.toLowerCase() : obligation.target;
    if (actualObligations.has(key)) continue;
    actualObligations.add(key);
    const checked = reserve(obligation.target, `retirement:${obligation.owner}`); if (!checked.ok) return checked;
  }
  const verifiedSlices = new Map<string, Set<Protocol.ChunkId>>();
  const triggerSlices = new Map<string, string>();
  for (const origin of continuation.origins) {
    if (!sameVersion(origin.sourceVersion, snapshot.version)) return failure("SOURCE_INVALID", `Origin ${origin.id} belongs to a different working version`, { file, chunk: origin.root });
    const key = `${origin.trigger.baseRevision}\u0000${origin.trigger.layer}\u0000${origin.trigger.changesSha256}`;
    const matches = triggers.get(key) ?? [];
    if (matches.length !== 1) return failure("SOURCE_INVALID", `Origin ${origin.id} has no unique matching trigger in current history`, { file, chunk: origin.root, field: "history.batches" });
    const previousSlice = triggerSlices.get(key);
    if (previousSlice !== undefined && previousSlice !== origin.sourceSliceId) {
      return failure("SOURCE_INVALID", `Origins from one source batch do not share one immutable quarantine slice`, { file, chunk: origin.root, field: "continuation.origins" });
    }
    triggerSlices.set(key, origin.sourceSliceId);
    if (matches[0]! > 0 && history.batches[matches[0]! - 1]!.candidateSemanticRevision !== origin.sourceRevision) {
      return failure("SOURCE_INVALID", `Origin ${origin.id} original semantic revision does not match its actual preceding history state`, { file, chunk: origin.root, field: "history.batches" });
    }
    const slice = snapshot.retiring.find((item) => item.id === origin.sourceSliceId);
    if (slice === undefined) return failure("SOURCE_MISSING", "Continuation has no original retirement slice", { file, chunk: origin.root });
    if (!slice.roots.includes(origin.root)) return failure("SOURCE_INVALID", `Origin ${origin.id} selects an archived context file rather than an original quarantine root`, { file, chunk: origin.root });
    let reachable = verifiedSlices.get(slice.id);
    if (reachable === undefined) {
      const sourceGraph = verifyOriginSourceGraph(origin, slice, file); if (!sourceGraph.ok) return sourceGraph;
      reachable = sourceGraph.data; verifiedSlices.set(slice.id, reachable);
    }
    if (!reachable.has(origin.root)) return failure("SOURCE_INVALID", `Origin ${origin.id} is not traceable to its original PRD source`, { file, chunk: origin.root });
    const sourceChunks = slice.chunks.filter((chunk) => chunk.file === origin.file);
    const document = slice.documents.find((item) => item.file === origin.file);
    if (document === undefined) return failure("SOURCE_MISSING", "Continuation has no original document", { file: origin.file, chunk: origin.root });
    const selected = selectedById.get(origin.id);
    for (const { index, batch } of decisionsByOrigin.get(origin.id) ?? []) {
      if (index <= matches[0]!) return failure("SOURCE_INVALID", `Origin ${origin.id} was selected before its actual source trigger`, { file, chunk: origin.root, field: "history.batches" });
      const selection = batch.changes.continuation;
      if (selection === undefined) continue;
      const byId = new Map<Protocol.ChunkId, Specs.Decision[]>();
      for (const decision of batch.changes.decisions) {
        const values = byId.get(decision.id) ?? []; values.push(decision); byId.set(decision.id, values);
      }
      if (batch.changes.decisions.some((decision) => !sourceChunks.some((source) => source.id === decision.id)
        && (selection.action !== "modify" || decision.action !== "add"))) {
        return failure("SOURCE_INVALID", `Origin ${origin.id} history decision includes unrelated source identities`, { file, chunk: origin.root, field: "history.batches.changes.decisions" });
      }
      if (selection.action === "delete" && [
        batch.changes.graph.nodes.set, batch.changes.graph.nodes.remove, batch.changes.graph.add, batch.changes.graph.remove,
        batch.changes.graph.artifactBindings.set, batch.changes.graph.artifactBindings.removeOwners,
        batch.changes.graph.testCoverage.set, batch.changes.graph.testCoverage.removeTests,
        batch.changes.graph.interfaceExports.set, batch.changes.graph.interfaceExports.remove,
        batch.changes.graph.dependencyUses.set, batch.changes.graph.dependencyUses.remove,
      ].some((values) => values.length > 0)) {
        return failure("SOURCE_INVALID", `Origin ${origin.id} source-only delete history mutates current graph facts`, { file, chunk: origin.root, field: "history.batches.changes.graph" });
      }
      for (const source of sourceChunks) {
        const decisions = byId.get(source.id) ?? [];
        const decision = decisions[0];
        const range = document.chunks.find((item) => item.id === source.id)!;
        if (decisions.length !== 1 || decision === undefined || decision.action === "add"
          || decision.before.file !== origin.file || decision.before.documentSha256 !== origin.documentSha256
          || historyProjectionJson(decision.before.range) !== historyProjectionJson(range)
          || (selection.action === "retain" && decision.action !== "keep")
          || (selection.action === "delete" && decision.action !== "delete")) {
          return failure("SOURCE_INVALID", `Origin ${origin.id} history decision is not bound to the complete original file`, { file, chunk: source.id, field: "history.batches.changes.decisions" });
        }
      }
    }
    if (selected !== undefined) {
      const choices = resolutions.get(`${origin.id}\u0000${selected.decisionSha256}`) ?? [];
      if (choices.length !== 1 || choices[0]! <= matches[0]!
        || history.batches[choices[0]!]!.changes.continuation?.action !== "delete") {
        return failure("SOURCE_INVALID", `Selected retirement ${origin.id} has no exact later source-bound delete decision`, { file, chunk: origin.root, field: "history.batches" });
      }
    }
    if (snapshot.documents.some((item) => item.file === origin.file)
      || sourceChunks.some((chunk) => snapshot.chunks.some((item) => item.id === chunk.id))) {
      return failure("SOURCE_INVALID", `Origin ${origin.id} source is also present in current documents/chunks`, { file, chunk: origin.root });
    }
    if (origin.layer === "tdd") {
      const root = sourceChunks.find((chunk) => chunk.id === origin.root && chunk.role === "root");
      const bindings = slice.artifacts.filter((binding) => binding.owner === origin.root &&
        (binding.tdd === undefined ? root?.file === origin.file : binding.tdd === origin.file));
      if (bindings.length !== 1) return failure("SOURCE_INVALID", `Origin ${origin.id} has no unique original artifact binding`, { file, chunk: origin.root });
      const checked = reserve(bindings[0]!.target, `origin:${origin.id}`); if (!checked.ok) return checked;
    }
  }
  return success(null);
}

type MigrationStorageState = NonNullable<Specs.Snapshot["migration"]>;

interface CapturedMigrationOriginal {
  document: Specs.DocumentSnapshot;
  originPath: Protocol.ProjectPath;
  originVersion: Protocol.VersionRef;
  state: LoadedFileState;
}

interface MigrationPrdBinding {
  source: MigrationPrdSource;
  version: VersionIdentity;
  index: Index;
}

type ParsedMigrationEnvelope = {
  prdBindings?: MigrationPrdBinding[];
  migration: MigrationStorageState;
  references?: MigrationSourceReference[];
  referenceChunks?: MigrationPrdSource[];
  originals?: CapturedMigrationOriginal[];
};

function readSourceOnce<K, T>(
  sources: Map<K, Protocol.AsyncResult<T>> | undefined,
  key: K,
  read: () => Protocol.AsyncResult<T>,
): Protocol.AsyncResult<T> {
  const previous = sources?.get(key);
  if (previous !== undefined) return previous;
  const pending = read();
  sources?.set(key, pending);
  return pending;
}

function observeVersionIdentity(capture: Capture, version: Protocol.VersionId): Protocol.AsyncResult<VersionIdentity> {
  const sources = capture.workingDelta?.sources ?? capture.generation;
  return readSourceOnce(sources?.versions, version, async () => {
    const file = versionMetaPath(version);
    const state = await observeFile(capture, file);
    return state.ok ? parseVersionIdentity(state.data, file, version) : state;
  });
}

function readIndexedParentIdentity(capture: Capture, version: Protocol.VersionId): Protocol.AsyncResult<VersionIdentity> {
  const sources = capture.workingDelta?.sources ?? capture.generation;
  return readSourceOnce(sources?.versions, version, async () => {
    const source = await readVersionIdentitySource(capture.project, version);
    return source.ok ? success(source.data.identity) : source;
  });
}

/** Verify the effective source index without loading graph or specification bodies. */
function readMigrationSourceIndex(capture: Capture, source: VersionIdentity): Protocol.AsyncResult<Index | null> {
  return readSourceOnce(capture.generation?.sourceIndexes, source.version,
    () => readMigrationSourceIndexFromChain(capture, source));
}

async function readMigrationSourceIndexFromChain(capture: Capture, source: VersionIdentity): Protocol.AsyncResult<Index | null> {
  const chain = [source];
  const seen = new Set([source.version]);
  let current = source;
  while (current.storageFormat === "delta/1" && current.basedOn !== null) {
    const parent = current.basedOn;
    if (!VERSION_PATTERN.test(parent) || seen.has(parent)) {
      return failure("SOURCE_INVALID", "Migration source index ancestry is invalid or cyclic", { file: versionMetaPath(current.version) });
    }
    const loaded = await observeVersionIdentity(capture, parent);
    if (!loaded.ok) {
      return loaded.code === "VERSION_NOT_FOUND"
        ? failure("SOURCE_MISSING", "Migration source index parent is missing", { file: versionMetaPath(parent) })
        : loaded;
    }
    if (!loaded.data.merged) return failure("SOURCE_INVALID", "Migration source index parent was not merged", { file: versionMetaPath(parent) });
    seen.add(parent);
    chain.push(loaded.data);
    current = loaded.data;
  }
  let index: Index = { documents: [], chunks: [] };
  for (const entry of chain.reverse()) {
    const { indexPath } = layoutFor({ kind: "version", id: entry.version }, false);
    const state = await observeFile(capture, indexPath);
    if (!state.ok) return state;
    if (entry.storageFormat === "delta/1") {
      const applied = readDeltaFile(state.data, indexPath, index, decodeIndexedIndexDelta, encodeIndexedIndexDelta);
      if (!applied.ok) return applied;
      index = applied.data;
    } else {
      if (state.data.state === "absent") return success(null);
      // Historical indexes without raw document hashes cannot prove a reference.
      const envelope = decodeJsonEnvelope(state.data, indexPath);
      if (!envelope.ok || envelope.data.schema !== "ait-spec-index/1") {
        const legacy = parseLegacyVersionIndex(state.data, indexPath);
        return legacy.ok ? success(null) : failure("SOURCE_INVALID", "Migration source index is not readable", { file: indexPath });
      }
      const complete = readIndexEnvelope(state.data, indexPath);
      if (!complete.ok) return complete;
      index = complete.data.index;
    }
  }
  return success(index);
}

/** Bind referenced PRD identities to the original merged index. */
async function bindMigrationPrdSources(
  capture: Capture,
  selection: VersionIdentity,
  references: readonly MigrationSourceReference[],
  sources: readonly MigrationPrdSource[],
): Protocol.AsyncResult<MigrationPrdBinding[]> {
  const pending = new Map(references.map((reference) => [reference.file, reference] as const));
  const bindings: MigrationPrdBinding[] = [];
  const visited = new Set([selection.version]);
  let previous = selection.basedOn;
  while (previous !== null && pending.size > 0) {
    const file = versionMetaPath(previous);
    if (!VERSION_PATTERN.test(previous) || visited.has(previous)) {
      return failure("SOURCE_INVALID", "Migration PRD source ancestry is invalid or cyclic", { file });
    }
    visited.add(previous);
    const observed = await observeVersionIdentity(capture, previous);
    if (!observed.ok) return observed.code === "VERSION_NOT_FOUND"
      ? failure("SOURCE_MISSING", "Migration PRD source parent version is missing", { file }) : observed;
    const version = observed.data;
    if (!version.merged) return failure("SOURCE_INVALID", "Migration PRD source parent was not merged", { file });
    const matching = [...pending.values()].filter((reference) => reference.version.kind === "baseline"
      ? version.version === selection.basedOn : reference.version.id === version.version);
    if (matching.length > 0) {
      const indexed = await readMigrationSourceIndex(capture, version);
      if (!indexed.ok) return indexed;
      const documents = new Map(indexed.data?.documents.map(({ file, sha256 }) => [file, sha256]));
      for (const reference of matching) {
        const { file, sha256 } = reference;
        if (indexed.data === null || !documents.has(file)) return failure("SOURCE_MISSING", "Migration PRD document is missing from its original index", { file });
        if (documents.get(file) !== sha256) return failure("SOURCE_INVALID", "Migration PRD document does not match its original index", { file });
        const chunks = indexed.data.chunks.filter((row) => row.file === file);
        const rows = new Map(chunks.map((row) => [row.id, row]));
        const ids = new Set<Protocol.ChunkId>();
        const index: Index = { documents: [{ file, sha256 }], chunks };
        for (const source of sources.filter((chunk) => chunk.file === file)) {
          const row = rows.get(source.id);
          if (row === undefined || ids.has(source.id) || Object.hasOwn(source, "content") || source.layer !== "prd" ||
              source.source.chunk !== source.id || source.source.file !== file || !sameVersion(source.source.version, reference.version) ||
              row.range.sha256 !== source.source.sha256 || row.startLine !== source.startLine) {
            return failure("SOURCE_INVALID", "Migration PRD chunk does not match its original index", { file, chunk: source.id });
          }
          ids.add(source.id);
          bindings.push({ source, version, index });
        }
        if (ids.size !== rows.size || ids.size === 0) {
          return failure("SOURCE_INVALID", "Migration PRD chunk identities do not cover the original index", { file });
        }
        pending.delete(file);
      }
    }
    previous = version.basedOn;
  }
  for (const file of pending.keys()) {
    return failure("SOURCE_MISSING", "Migration PRD document has no original index in its merged parent chain", { file });
  }
  return success(bindings);
}

async function resolveMigrationOriginalDocuments(
  capture: Capture,
  selection: VersionIdentity,
  references: readonly MigrationSourceReference[],
  optional: boolean,
): Protocol.AsyncResult<CapturedMigrationOriginal[]> {
  const wanted = new Map<Protocol.SpecFile, MigrationSourceReference>();
  for (const reference of references) {
    if (!isCanonicalSpecFile(reference.file) || !SHA256_PATTERN.test(reference.sha256) || wanted.has(reference.file)) {
      return failure("SOURCE_INVALID", "Migration original has an invalid or duplicate identity", { file: reference.file });
    }
    wanted.set(reference.file, reference);
  }
  const found = new Map<Protocol.SpecFile, CapturedMigrationOriginal>();
  const seen = new Set([selection.version]);
  const mismatchedBytes = new Set<Protocol.SpecFile>();
  const bound = new Map<Protocol.SpecFile, Index["chunks"]>();
  let previous = selection.basedOn;
  while (previous !== null && wanted.size > 0) {
    if (!VERSION_PATTERN.test(previous) || seen.has(previous)) {
      return failure("SOURCE_INVALID", "Migration original ancestry is invalid or cyclic", { file: versionMetaPath(selection.version) });
    }
    seen.add(previous);
    const observed = await observeVersionIdentity(capture, previous);
    if (!observed.ok) {
      if (observed.code !== "VERSION_NOT_FOUND") return observed;
      if (optional) break;
      return failure("SOURCE_MISSING", "Migration original parent version is missing", { file: versionMetaPath(previous) });
    }
    const identity = observed.data;
    if (!identity.merged) {
      return failure("SOURCE_INVALID", "Migration original parent was not merged", { file: versionMetaPath(previous) });
    }
    const first = previous === selection.basedOn;
    const bind = [...wanted.values()].filter(({ version }) => version.kind === "baseline" ? first : version.id === identity.version);
    if (bind.length > 0) {
      const source = await readMigrationSourceIndex(capture, identity);
      if (!source.ok && (!optional || source.code !== "SOURCE_MISSING")) return source;
      const index = source.ok ? source.data : null;
      const indexedFiles = new Map(index?.documents.map(({ file, sha256 }) => [file, sha256]));
      const bindingFiles = new Set(bind.map(({ file }) => file));
      for (const row of index?.chunks ?? []) {
        if (!bindingFiles.has(row.file)) continue;
        const rows = bound.get(row.file) ?? [];
        rows.push(row);
        bound.set(row.file, rows);
      }
      for (const reference of bind) {
        if (indexedFiles.get(reference.file) !== reference.sha256 || !bound.has(reference.file)) {
          if (!optional) return failure(indexedFiles.has(reference.file) ? "SOURCE_INVALID" : "SOURCE_MISSING",
            "Migration reference does not match the original version index", { file: reference.file, field: "migration.sourceDocuments" });
          wanted.delete(reference.file);
          bound.delete(reference.file);
        }
      }
    }
    const layout = layoutFor({ kind: "version", id: identity.version }, false);
    for (const [file, reference] of wanted) {
      const rows = bound.get(file);
      if (rows === undefined) continue;
      const location = projectPath(layout.documentsRoot, file);
      const raw = await observeFile(capture, location);
      if (!raw.ok) return raw;
      if (raw.data.state === "absent") continue;
      if (raw.data.sha256 !== reference.sha256) {
        mismatchedBytes.add(file);
        continue;
      }
      const text = decodeUtf8(raw.data, location);
      if (!text.ok) return text;
      const parsed = parseSpecDocument({ file, version: reference.version, content: text.data });
      if (!parsed.ok) return parsed;
      const { document, chunks } = parsed.data;
      const ranges = new Map(rows.map((row) => [row.id, row]));
      if (document.sha256 !== reference.sha256 || ranges.size !== chunks.length) {
        return failure("SOURCE_INVALID", "Migration original document does not match its index", { file: location });
      }
      for (const [position, chunk] of chunks.entries()) {
        const row = ranges.get(chunk.id);
        const range = document.chunks[position]!;
        if (row === undefined || row.range.startByte !== range.startByte || row.range.endByte !== range.endByte ||
            row.range.sha256 !== range.sha256 || row.startLine !== chunk.startLine) {
          return failure("SOURCE_INVALID", "Migration original chunk does not match its indexed bytes", { file: location, chunk: chunk.id });
        }
      }
      found.set(file, { document, originPath: location, originVersion: layout.version, state: raw.data });
      wanted.delete(file);
    }
    previous = identity.basedOn;
  }
  if (!optional && wanted.size > 0) {
    const [file] = wanted.keys();
    if (file !== undefined) return failure(mismatchedBytes.has(file) ? "SOURCE_INVALID" : "SOURCE_MISSING",
      "Migration reference has no original bytes in its merged parent chain", { file, field: "migration.sourceDocuments" });
  }
  return success(references.flatMap(({ file }) => {
    const original = found.get(file);
    return original === undefined ? [] : [original];
  }));
}

/** Obtain only historically verified originals for an indexed migration write. */
export async function readMigrationOriginalDocuments(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  migration: MigrationStorageState;
}): Protocol.AsyncResult<Specs.DocumentSnapshot[]> {
  try {
    const project = canonicalProject(input.project);
    if (!project.ok) return project;
    const version = canonicalVersion(input.version);
    if (!version.ok) return version;
    if (version.data.kind !== "version" || input.migration.sourceProfile !== "spec-evolution/1" ||
        input.migration.sourceGraphSchema !== "ait-specgraph/1" || input.migration.targetGraphSchema !== "ait-specgraph/2") {
      return success([]);
    }
    const capture = newCapture(project.data);
    const identity = await observeVersionIdentity(capture, version.data.id);
    if (!identity.ok) return identity;
    const originals = await resolveMigrationOriginalDocuments(capture, identity.data, input.migration.sourceDocuments, true);
    if (!originals.ok) return originals;
    const stored = new Map(input.migration.sourceDocuments.map((document) => [document.file, document]));
    return success(originals.data.flatMap(({ document }) =>
      isDeepStrictEqual(document, stored.get(document.file)) ? [document] : [],
    ));
  } catch (error) {
    return fromThrown(error, "INTERNAL_ERROR", "readMigrationOriginalDocuments failed");
  }
}

async function parseMigrationEnvelope(
  capture: Capture,
  version: Extract<Protocol.VersionRef, { kind: "version" }>,
  state: StableFileState,
  file: string,
  known?: VersionIdentity,
  selectedFiles?: ReadonlySet<Protocol.SpecFile>,
  includePrdBindings = false,
): Protocol.AsyncResult<ParsedMigrationEnvelope | null> {
  if (state.state === "absent") return success(null);
  const decoded = decodeJsonEnvelope(state, file);
  if (!decoded.ok) return decoded;
  const { schema, sourceEncoding } = decoded.data;
  if (schema !== "spec-migration/1" || !hasExactKeys(decoded.data, sourceEncoding === undefined
      ? ["schema", "state"] : ["schema", "state", "sourceEncoding"])) {
    return failure("SOURCE_INVALID", `${file} is not a spec-migration/1 envelope`, { file });
  }
  const body = plainRecord(decoded.data.state);
  if (body === null) {
    return failure("SOURCE_INVALID", "Migration envelope must contain an object state", { file, field: "state" });
  }
  if (sourceEncoding === undefined) {
    const migration = body as unknown as MigrationStorageState;
    if (selectedFiles !== undefined || migration.sourceProfile !== "spec-evolution/1" ||
        migration.sourceGraphSchema !== "ait-specgraph/1" || migration.targetGraphSchema !== DIRECT_GRAPH_SCHEMA) {
      return success({ migration });
    }
    const checked = validateMigrationState(capture.project, version, migration, file);
    if (!checked.ok) return checked;
    const identity = known === undefined ? await observeVersionIdentity(capture, version.id) : success(known);
    if (!identity.ok) return identity;
    const resolved = await resolveMigrationOriginalDocuments(capture, identity.data, checked.data.sourceDocuments, true);
    if (!resolved.ok) return resolved;
    const sourceDocuments = new Map(checked.data.sourceDocuments.map((document) => [document.file, document]));
    return success({ migration: checked.data, originals: resolved.data.filter(({ document }) =>
      isDeepStrictEqual(document, sourceDocuments.get(document.file)),
    ) });
  }
  const references = readMigrationSourceReferences(decoded.data);
  if (!references.ok) return failure(references.code, references.error, { file });
  if (new Set(references.data.map((reference) => reference.file)).size !== references.data.length) {
    return failure("SOURCE_INVALID", "Migration metadata contains duplicate original file identities", { file });
  }
  if (!Buffer.from(state.bytes).equals(Buffer.from(historyProjectionJson(decoded.data) + "\n", "utf8"))) {
    return failure("SOURCE_INVALID", "Migration metadata is not encoded with the canonical storage codec", { file });
  }
  const selected = selectedFiles === undefined
    ? references.data
    : references.data.filter(({ file }) => selectedFiles.has(file));
  let originals: CapturedMigrationOriginal[] = [];
  if (selected.length > 0) {
    const identity = known === undefined ? await observeVersionIdentity(capture, version.id) : success(known);
    if (!identity.ok) return identity;
    const resolved = await resolveMigrationOriginalDocuments(capture, identity.data, selected, false);
    if (!resolved.ok) return resolved;
    originals = resolved.data;
  }
  let envelope: unknown = decoded.data;
  if (selected.length !== references.data.length) {
    // Keep the original identities in references. The indexed business projection only
    // materializes historical Markdown explicitly required by this read.
    const requested = new Set(selected.map(({ file }) => file));
    const omitted = new Set(references.data.flatMap(({ file }) => requested.has(file) ? [] : [file]));
    const include = (entry: unknown) => {
      const sourceFile = plainRecord(entry)?.file;
      return typeof sourceFile !== "string" || !omitted.has(sourceFile);
    };
    envelope = {
      schema,
      ...(selected.length === 0 ? {} : { sourceEncoding }),
      state: {
        ...body,
        sourceDocuments: (body.sourceDocuments as unknown[]).filter(include),
        sourceChunks: (body.sourceChunks as unknown[]).filter(include),
      },
    };
  }
  const migration = decodeMigrationStorage(envelope, originals.map(({ document }) => document));
  if (!migration.ok) return migration;
  const prdReferences = includePrdBindings
    ? references.data.filter((reference) => reference.file.startsWith("prd/") && !selected.includes(reference)) : [];
  // The compact schema has already checked the metadata for referenced chunks.
  const referenceChunks = selectedFiles === undefined ? undefined : body.sourceChunks as MigrationPrdSource[];
  const parsed = { migration: migration.data, references: references.data, originals,
    ...(referenceChunks === undefined ? {} : { referenceChunks }) };
  if (prdReferences.length === 0) return success(parsed);
  const identity = known === undefined ? await observeVersionIdentity(capture, version.id) : success(known);
  if (!identity.ok) return identity;
  const bound = await bindMigrationPrdSources(capture, identity.data, prdReferences, body.sourceChunks as MigrationPrdSource[]);
  return bound.ok ? success({ ...parsed, prdBindings: bound.data }) : bound;
}

function validateMigrationState(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  migration: NonNullable<Specs.Snapshot["migration"]>,
  file: string,
): Protocol.Result<NonNullable<Specs.Snapshot["migration"]>> {
  const shell = schemaResult(SpecsSnapshotSchema, {
    profile: "spec-evolution/1",
    project,
    version,
    revision: ZERO_SHA256,
    ...(migration?.targetGraphSchema === undefined ? {} : { graphSchema: migration.targetGraphSchema }),
    chunks: [],
    edges: [],
    documents: [],
    artifacts: [],
    testCoverage: [],
    migration,
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  }, `${file}.state`);
  if (!shell.ok) return shell;
  if (shell.data.migration === undefined) {
    return failure("SOURCE_INVALID", `${file} did not produce migration state`, { file });
  }
  return success(shell.data.migration);
}

function policyFromConfiguration(
  configuration: Configuration.Snapshot,
): Specs.ValidationPolicy {
  return {
    profile: configuration.profile,
    configuredPolicy: {
      ...configuration.configuredPolicy,
      artifactScopes: configuration.configuredPolicy.artifactScopes.map((scope) => ({
        ...scope,
        exemptPaths: [...scope.exemptPaths],
        exemptTestSplits: [...scope.exemptTestSplits],
      })),
    },
    strictCore: configuration.strictCore,
    fingerprint: configuration.fingerprint,
  };
}

function isExplicitEmptySnapshot(snapshot: Specs.Snapshot): boolean {
  return isEmptyActiveView(snapshot) && snapshot.migration === undefined;
}

function isEmptyActiveView(snapshot: Specs.Snapshot): boolean {
  return snapshot.chunks.length === 0 && snapshot.edges.length === 0 &&
    snapshot.documents.length === 0 && snapshot.artifacts.length === 0 &&
    snapshot.testCoverage.length === 0 &&
    snapshot.interfaceExports.length === 0 && snapshot.dependencyUses.length === 0 &&
    snapshot.retiring.length === 0;
}

function isPreparedVersionMeta(
  meta: VersionMeta | null,
  revision: Specs.MutationRevision,
): boolean {
  const lifecycle = meta?.lifecycle;
  return meta?.phase === "empty" && lifecycle !== undefined &&
    lifecycle.mutationRevision === revision &&
    lifecycle.committedBatchIds.length === 0 && lifecycle.invalidatedBatchIds.length === 0 &&
    (lifecycle.protocol === "spec-lifecycle/2"
      ? lifecycle.baseRevision === revision
      : lifecycle.startCheckpoint === revision && Object.keys(lifecycle.checkpoints).length === 0);
}

/** An empty working root is valid only with its real opening source identity. */
function hasPreparedOpeningSources(input: NewViewSource): boolean {
  const persistedNodeView =
    input.profileState.persisted === "spec-evolution/1" &&
    input.profileState.view === "spec-evolution/1" &&
    input.profileState.transition === null &&
    input.profileFile.state === "loaded" &&
    input.legacySourceEntries.length === 0;
  if (persistedNodeView) {
    if (input.migration === null) return input.migrationFile?.state === "absent";
    // readNewView already checked the recorded target against the actual graph.
    return input.migrationFile?.state === "loaded" &&
      input.migration.sourceProfile === "spec-evolution/1" &&
      input.migration.sourceGraphSchema === "ait-specgraph/1" &&
      input.migration.targetGraphSchema === DIRECT_GRAPH_SCHEMA &&
      input.versionIdentity?.merged === false && input.versionIdentity.basedOn !== null;
  }
  const baselineLayout = layoutFor({ kind: "baseline" }, false);
  const legacySourceByPath = new Map(
    input.legacySourceEntries.map((entry) => [entry.path, entry] as const),
  );
  const capturedLegacyGraph = legacySourceByPath.get(baselineLayout.graphPath);
  const capturedLegacyIndex = legacySourceByPath.get(baselineLayout.indexPath);
  return input.profileState.persisted === "legacy-v019" &&
    input.profileState.view === "spec-evolution/1" &&
    input.profileState.transition?.from === "legacy-v019" &&
    input.profileState.transition.to === "spec-evolution/1" &&
    input.migration !== null &&
    input.profileState.transition.migrationRevision === input.migration.baselineFingerprint &&
    input.profileFile.state === "absent" &&
    input.migrationFile?.state === "loaded" &&
    input.legacySourceEntries.length === 2 &&
    capturedLegacyGraph?.key.role === "graph" &&
    capturedLegacyGraph.key.version?.kind === "baseline" &&
    capturedLegacyGraph.key.file === null &&
    capturedLegacyIndex?.key.role === "index" &&
    capturedLegacyIndex.key.version?.kind === "baseline" &&
    capturedLegacyIndex.key.file === null;
}

function legacySourceFingerprint(
  project: Protocol.ProjectContext,
  layout: Specs.LayoutView,
  entries: Specs.StorageEntry[],
): Protocol.Result<Protocol.Sha256> {
  return hashStorage({
    protocol: "spec-storage/1",
    project,
    layout: { view: layout, profilePath: PROFILE_PATH },
    completeRoots: [],
    entries: entries.filter((entry) => entry.key.role === "graph" || entry.key.role === "index"),
  });
}

function chunkLayer(file: Protocol.SpecFile): Protocol.Layer | null {
  const first = file.split("/", 1)[0];
  return first === "prd" || first === "fsd" || first === "tdd" ? first : null;
}

function chunksFromNewGraph(
  documents: readonly ParsedCapturedDocument[],
  nodes: readonly Specs.NodeFact[],
): Protocol.Result<Specs.Chunk[]> {
  const parsedById = new Map<Protocol.ChunkId, { file: Protocol.SpecFile; chunk: Specs.ParsedSpecChunk }>();
  for (const document of documents) {
    for (const chunk of document.parsed.chunks) {
      if (parsedById.has(chunk.id)) {
        return failure("SPEC_INVALID", `chunk id is repeated across documents: ${chunk.id}`, {
          file: document.file,
          chunk: chunk.id,
        });
      }
      parsedById.set(chunk.id, { file: document.file, chunk });
    }
  }

  const nodeById = new Map<Protocol.ChunkId, Specs.NodeFact>();
  for (const node of nodes) {
    if (nodeById.has(node.id)) {
      return failure("SPEC_INVALID", `graph contains duplicate node ${node.id}`, {
        file: node.file,
        chunk: node.id,
      });
    }
    nodeById.set(node.id, node);
  }
  for (const [id, parsed] of parsedById) {
    const node = nodeById.get(id);
    if (node === undefined) {
      return failure("SOURCE_INVALID", `document chunk ${id} is missing from graph.nodes`, {
        file: parsed.file,
        chunk: id,
      });
    }
    if (node.file !== parsed.file) {
      return failure("SOURCE_INVALID", `graph node ${id} points to ${node.file}, not ${parsed.file}`, {
        file: parsed.file,
        chunk: id,
        field: "graph.nodes.file",
      });
    }
  }

  const chunks: Specs.Chunk[] = [];
  for (const node of nodes) {
    const parsed = parsedById.get(node.id);
    if (parsed === undefined) {
      return failure("SOURCE_MISSING", `graph node ${node.id} has no document chunk`, {
        file: node.file,
        chunk: node.id,
      });
    }
    const layer = chunkLayer(node.file);
    if (layer === null || layer !== node.layer) {
      return failure("SOURCE_INVALID", `graph node ${node.id} layer does not match ${node.file}`, {
        file: node.file,
        chunk: node.id,
        field: "graph.nodes.layer",
      });
    }
    chunks.push({
      id: parsed.chunk.id,
      file: node.file,
      layer: node.layer,
      title: parsed.chunk.title,
      content: parsed.chunk.content,
      source: parsed.chunk.source,
      summary: parsed.chunk.summary,
      startLine: parsed.chunk.startLine,
      containingChunk: node.containingChunk,
      role: node.role,
    });
  }
  return success(chunks);
}

interface CapturedIndex {
  index: Index;
  projection?: IndexedProjection;
}

function readIndexEnvelope(state: StableFileState, file: string): Protocol.Result<CapturedIndex> {
  if (state.state === "absent") return success({ index: { documents: [], chunks: [] } });
  const decoded = decodeJsonEnvelope(state, file);
  if (!decoded.ok) return decoded;
  const { schema, projection, documents, chunks } = decoded.data;
  const keys = projection === undefined ? ["schema", "documents", "chunks"] : ["schema", "documents", "chunks", "projection"];
  if (!hasExactKeys(decoded.data, keys) || schema !== "ait-spec-index/1" ||
      (projection !== undefined && projection !== "indexed/1") || !Array.isArray(documents) || !Array.isArray(chunks)) {
    return failure("SOURCE_INVALID", `${file} is not an ait-spec-index/1 envelope`, { file });
  }
  // The index codec validates every field before the stored rows are used as paths or ranges.
  const index = { documents, chunks } as Index;
  const encoded = encodeIndexedIndex(index, projection);
  if (!encoded.ok) {
    const field = encoded.details?.issues[0]?.field;
    const location = /^index\.(documents|chunks)\.(\d+)/.exec(field ?? "");
    const row = location === null ? null : plainRecord((location[1] === "documents" ? documents : chunks)[Number(location[2])]);
    return failure("SOURCE_INVALID", encoded.error, {
      file: typeof row?.file === "string" ? row.file : file,
      ...(typeof row?.id === "string" ? { chunk: row.id } : {}),
      ...(field === undefined ? {} : { field }),
    });
  }
  const canonical = requireIndexedBytes(state, file, encoded);
  if (!canonical.ok) return canonical;
  return success({ index, ...(projection === undefined ? {} : { projection }) });
}

function requireIndexedBytes(
  state: StableFileState,
  file: Protocol.ProjectPath,
  encoded: Protocol.Result<Uint8Array>,
): Protocol.Result<null> {
  if (!encoded.ok) {
    const field = encoded.details?.issues[0]?.field;
    return failure("SOURCE_INVALID", encoded.error, { file, ...(field === undefined ? {} : { field }) });
  }
  return state.state === "absent" || Buffer.from(state.bytes).equals(encoded.data)
    ? success(null)
    : failure("SOURCE_INVALID", `${file} is not encoded with the canonical storage codec`, { file });
}

interface CapturedHistory {
  state: StableFileState;
  history: Specs.ChangeHistory | null;
}

function versionHistorySourceKey(project: Protocol.ProjectContext, version: Protocol.VersionId, file: Protocol.ProjectPath): string {
  const { cwd, docsRoot, metaRoot } = project;
  return JSON.stringify([pathIdentity(cwd), pathIdentity(docsRoot), pathIdentity(metaRoot), version, file]);
}

async function loadVersionHistorySource(
  project: Protocol.ProjectContext,
  file: Protocol.ProjectPath,
): Protocol.AsyncResult<CapturedHistory> {
  const read = await readBytes({ scope: { root: project.cwd }, path: file });
  if (!read.ok) return read;
  const state = read.data;
  if (state.state === "unreadable") {
    return failure("READ_FAILED", state.issue.message, { issues: [state.issue] });
  }
  if (state.state === "absent") return success({ state, history: null });
  const decoded = decodeRecord({ format: "json", bytes: state.bytes });
  if (!decoded.ok) return decoded;
  const record = plainRecord(decoded.data.value);
  if (!isHistoryEnvelope(record)) return failure("SOURCE_INVALID", "layer current history envelope is invalid", { file });
  const parsed = SpecsChangeHistorySchema.safeParse(record.history);
  if (!parsed.success) return failure("SOURCE_INVALID", "layer current history is invalid", { file });
  return success({ state, history: parsed.data });
}

/** Read the fixed version history using the lifecycle reader's diagnostics. */
export async function readVersionHistorySource(
  project: Protocol.ProjectContext,
  version: Protocol.VersionId,
): Protocol.AsyncResult<Specs.ChangeHistory | null> {
  const resolved = canonicalProject(project);
  if (!resolved.ok) return resolved;
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
    return failure("USAGE_ERROR", "version must be a canonical v<major>.<minor> version", { field: "version" });
  }
  const file = versionHistoryPath(version);
  const sources = versionHistoryReads.getStore()?.sources;
  if (sources === undefined) {
    const loaded = await loadVersionHistorySource(resolved.data, file);
    return loaded.ok ? success(loaded.data.history) : loaded;
  }
  const key = versionHistorySourceKey(resolved.data, version, file);
  const loaded = await readSourceOnce(sources, key, () => loadVersionHistorySource(resolved.data, file));
  return structuredClone(loaded.ok ? success(loaded.data.history) : loaded);
}

async function readSnapshotHistory(
  file: Protocol.ProjectPath,
  read: (file: Protocol.ProjectPath) => Protocol.AsyncResult<StableFileState>,
): Protocol.AsyncResult<CapturedHistory> {
  const state = await read(file);
  if (!state.ok) return state;
  const history = parseHistoryEnvelope(state.data, file);
  return history.ok ? success({ state: state.data, history: history.data }) : history;
}

async function readCurrentSnapshotHistory(
  capture: Capture,
  version: Protocol.VersionId,
  file: Protocol.ProjectPath,
): Protocol.AsyncResult<CapturedHistory> {
  const scope = versionHistoryReads.getStore();
  const pending = scope?.sources?.get(versionHistorySourceKey(capture.project, version, file));
  if (pending !== undefined && !capture.files.has(file)) {
    const shared = await pending;
    if (scope?.sources !== undefined && shared.ok && shared.data.state.state === "loaded" && shared.data.history !== null) {
      const terminated = requireJsonFileTerminator(shared.data.state, file);
      if (!terminated.ok) return terminated;
      const state = cloneState(shared.data.state);
      capture.files.set(file, state);
      return success({ state, history: structuredClone(shared.data.history) });
    }
  }
  // Missing or invalid layer history keeps the snapshot reader's own diagnostics.
  return readSnapshotHistory(file, (historyFile) => observeFile(capture, historyFile));
}

interface CapturedDeltaCore extends IndexedDeltaBase {
  deltaBase: IndexedDeltaBase;
  documentOwners: ReadonlyMap<Protocol.SpecFile, Protocol.VersionId>;
  history: CapturedHistory;
}

async function readIndexedHistory(
  capture: Capture,
  layout: Specs.LayoutView,
  readAncestor?: (file: Protocol.ProjectPath) => Protocol.AsyncResult<StableFileState>,
): Protocol.AsyncResult<CapturedHistory> {
  if (layout.version.kind === "baseline" || layout.historyPath === null) {
    return success({ state: { state: "absent" }, history: null });
  }
  const captured = readAncestor === undefined
    ? await readCurrentSnapshotHistory(capture, layout.version.id, layout.historyPath)
    : await readSnapshotHistory(layout.historyPath, readAncestor);
  if (!captured.ok) return captured;
  const { state, history } = captured.data;
  if (history !== null) {
    const canonical = requireIndexedBytes(state, layout.historyPath, encodeIndexedHistory(history));
    if (!canonical.ok) return canonical;
  }
  return captured;
}

function verifyDirectFileMembership(graph: GraphEnvelope, graphPath: Protocol.ProjectPath): Protocol.Result<null> {
  if (graph.graphSchema !== DIRECT_GRAPH_SCHEMA) return success(null);
  const roots = new Map<Protocol.SpecFile, Specs.NodeFact>();
  for (const node of graph.nodes) {
    const location = { file: node.file, chunk: node.id };
    if (!isCanonicalSpecFile(node.file) || chunkLayer(node.file) !== node.layer) {
      return failure("SOURCE_INVALID", "Graph node does not match its specification file and layer", location);
    }
    if (node.role !== "root") continue;
    if (node.containingChunk !== null || roots.has(node.file)) {
      return failure("SOURCE_INVALID", "Specification file requires one real root node", location);
    }
    roots.set(node.file, node);
  }
  for (const node of graph.nodes) {
    if (node.role === "root") continue;
    const root = roots.get(node.file);
    if (root === undefined || node.containingChunk !== root.id ||
        (node.role === "test") !== (node.id === root.id + ":TEST") ||
        (node.role === "test" && node.layer === "prd")) {
      return failure("SOURCE_INVALID", "Graph node does not belong to the real root of its specification file", {
        file: node.file, chunk: node.id, field: "graph.nodes.containingChunk",
      });
    }
  }
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const edge of graph.edges) {
    const invalid = [edge.src, edge.dst].find((id) => {
      const node = nodes.get(id);
      return node === undefined || node.role === "test";
    });
    if (invalid !== undefined) {
      return failure("SPEC_INVALID", "Business edges must connect present non-TEST nodes", {
        file: nodes.get(invalid)?.file ?? graphPath, chunk: invalid, field: "graph.edges",
      });
    }
  }
  return success(null);
}

function verifyIndexGraphBinding(index: Index, graph: GraphEnvelope): Protocol.Result<null> {
  const indexedNodes = new Map(index.chunks.map(({ id, file }) => [id, file]));
  for (const node of graph.nodes) {
    if (indexedNodes.get(node.id) !== node.file || chunkLayer(node.file) !== node.layer) {
      return failure("SOURCE_INVALID", "Graph node does not match the specification index", { file: node.file, chunk: node.id });
    }
    indexedNodes.delete(node.id);
  }
  for (const [chunk, file] of indexedNodes) {
    return failure("SOURCE_INVALID", "Indexed chunk lacks its graph node", { file, chunk });
  }
  return success(null);
}

function readDeltaFile<T>(
  state: StableFileState,
  file: Protocol.ProjectPath,
  parent: T,
  decode: (value: unknown, parent: T) => Protocol.Result<T>,
  encode: (parent: T, effective: T) => Protocol.Result<Uint8Array>,
): Protocol.Result<T> {
  if (state.state === "absent") return success(parent);
  const envelope = decodeJsonEnvelope(state, file);
  if (!envelope.ok) return envelope;
  const effective = decode(envelope.data, parent);
  if (!effective.ok) {
    const issue = effective.details?.issues[0];
    return failure("SOURCE_INVALID", effective.error, { file,
      ...(issue?.field === undefined ? {} : { field: issue.field }),
      ...(issue?.chunk === undefined ? {} : { chunk: issue.chunk }) });
  }
  const canonical = requireIndexedBytes(state, file, encode(parent, effective.data));
  return canonical.ok ? effective : canonical;
}

function verifyDeclaredDelta(
  layout: Specs.LayoutView,
  core: { graph: StableFileState; index: StableFileState },
  history: Specs.ChangeHistory | null,
): Protocol.Result<null> {
  for (const batch of history?.batches ?? []) {
    if (core.index.state === "absent") {
      const { decisions, testInputCorrection } = batch.changes;
      // Ordinary historical deletes can be source-only. A correction exits the effective TDD index.
      const changedChunk = testInputCorrection?.owner ??
        decisions.find(({ action }) => action === "add" || action === "modify")?.id;
      if (changedChunk !== undefined) return failure("SOURCE_MISSING", "Recorded specification index delta is missing", {
        file: layout.indexPath, chunk: changedChunk,
      });
    }
    if (core.graph.state === "absent") {
      const graph = batch.changes.graph;
      if ([graph.nodes.set, graph.nodes.remove, graph.add, graph.remove,
        graph.artifactBindings.set, graph.artifactBindings.removeOwners,
        graph.testCoverage.set, graph.testCoverage.removeTests,
        graph.interfaceExports.set, graph.interfaceExports.remove,
        graph.dependencyUses.set, graph.dependencyUses.remove].some((rows) => rows.length !== 0)) {
        return failure("SOURCE_MISSING", "Recorded specification graph delta is missing", { file: layout.graphPath });
      }
    }
  }
  return success(null);
}

function verifyDeltaHistoryRevision(
  history: Specs.ChangeHistory | null,
  revision: Specs.SemanticRevision,
  file: Protocol.ProjectPath,
): Protocol.Result<null> {
  if (history === null) return success(null);
  if (history.batches[0]?.baseRevision !== history.basedOnRevision ||
      history.batches.at(-1)?.candidateSemanticRevision !== revision) {
    return failure("SOURCE_INVALID", "The current delta does not match its actual accepted history", { file, field: "history.batches" });
  }
  return success(null);
}

/** Resolve the empty opening using the version’s own immutable source binding. */
async function readParentlessGraph(
  capture: Capture,
  version: Protocol.VersionId,
  emptyGraph: GraphEnvelope,
  openingRequired: boolean,
): Protocol.AsyncResult<GraphEnvelope> {
  const file = `project-docs/.meta/spec-lifecycle/${version}.json`;
  const stored = await observeFile(capture, file);
  if (!stored.ok) return stored;
  if (stored.data.state === "absent") {
    return openingRequired
      ? failure("SOURCE_MISSING", "The parentless version's original lifecycle source is missing", { file })
      : success(emptyGraph);
  }
  const decoded = decodeJsonEnvelope(stored.data, file);
  if (!decoded.ok) return decoded;
  if (decoded.data.schema === "ait-layer-lifecycle/2") return success(emptyGraph);
  const base = plainRecord(decoded.data.base);
  if (decoded.data.schema !== "ait-layer-current/1" || decoded.data.version !== version ||
      base?.path !== versionMetaPath(version) || typeof base.sha256 !== "string" || !SHA256_PATTERN.test(base.sha256)) {
    return failure("SOURCE_INVALID", "The parentless opening has no valid original semantic binding", { file, field: "base" });
  }
  // Resolve against the version's captured opening, since today's baseline
  // may already contain this version or use a different format after promotion.
  const opening: Omit<Specs.Snapshot, "revision"> = {
    profile: "spec-evolution/1",
    project: capture.project,
    version: { kind: "version", id: version },
    projection: "indexed/1",
    chunks: [], documents: [], edges: [], artifacts: [], testCoverage: [],
    interfaceExports: [], dependencyUses: [], retiring: [],
  };
  const original = hashSnapshot(opening);
  if (!original.ok) return original;
  if (base.sha256 === original.data) return success(emptyGraph);
  const direct = hashSnapshot({ ...opening, graphSchema: DIRECT_GRAPH_SCHEMA });
  if (!direct.ok) return direct;
  if (base.sha256 === direct.data) return success({ ...emptyGraph, graphSchema: DIRECT_GRAPH_SCHEMA });
  return failure("SOURCE_INVALID", "The parentless opening does not match an empty graph of its original format", {
    file, field: "base.sha256",
  });
}

/** Compose the fixed parent chain using metadata only, from the original full source forward. */
async function readIndexedDeltaCore(
  capture: Capture,
  selected: VersionIdentity,
  selectedLayout: Specs.LayoutView,
  selectedCore: { graph: StableFileState; index: StableFileState },
  selectedMigration: Specs.Snapshot["migration"],
  readMergedGraphIndex?: (file: Protocol.ProjectPath) => Protocol.AsyncResult<StableFileState>,
): Protocol.AsyncResult<CapturedDeltaCore> {
  const chain = [selected];
  const visited = new Set<Protocol.VersionId>([selected.version]);
  let identity = selected;
  while (identity.storageFormat === "delta/1" && identity.basedOn !== null) {
    const parent = identity.basedOn;
    if (!VERSION_PATTERN.test(parent) || visited.has(parent)) {
      return failure("SOURCE_INVALID", "Specification index inheritance contains an invalid or cyclic parent", {
        file: versionMetaPath(identity.version), field: "dependencies.based_on",
      });
    }
    const source = await readIndexedParentIdentity(capture, parent);
    if (!source.ok) {
      return source.code === "VERSION_NOT_FOUND"
        ? failure("SOURCE_MISSING", "The bound specification parent version is missing", { file: versionMetaPath(parent) })
        : source;
    }
    if (!source.data.merged) return failure("SOURCE_INVALID", "The bound specification parent was not merged", {
      file: versionMetaPath(parent), field: "phase",
    });
    visited.add(parent);
    identity = source.data;
    chain.push(identity);
  }

  let effective: IndexedDeltaBase = {
    index: { documents: [], chunks: [] },
    graph: { nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [] },
  };
  const documentOwners = new Map<Protocol.SpecFile, Protocol.VersionId>();
  const sources = capture.workingDelta?.sources ?? capture.generation;
  const readAncestor = (file: Protocol.ProjectPath) => {
    const observed = capture.generation === undefined ? undefined : capture.files.get(file);
    return observed === undefined ? readStableFile(capture.project, file) : Promise.resolve(success(observed));
  };
  const readAncestorGraphIndex = readMergedGraphIndex ?? readAncestor;
  for (let cursor = chain.length - 1; cursor >= 0; cursor -= 1) {
    const versionIdentity = chain[cursor]!;
    const version: Protocol.VersionRef = { kind: "version", id: versionIdentity.version };
    const current = cursor === 0;
    const layout = current ? selectedLayout : layoutFor(version, false);
    const graphState = current ? success(selectedCore.graph) : await readAncestorGraphIndex(layout.graphPath);
    if (!graphState.ok) return graphState;
    const indexState = current ? success(selectedCore.index) : await readAncestorGraphIndex(layout.indexPath);
    if (!indexState.ok) return indexState;
    if (versionIdentity.storageFormat !== "delta/1") {
      if (graphState.data.state === "absent" || indexState.data.state === "absent") {
        const file = graphState.data.state === "absent" ? layout.graphPath : layout.indexPath;
        return failure("SOURCE_MISSING", "The bound complete parent specification metadata is missing", { file });
      }
      const graph = parseGraphEnvelope(graphState.data, layout.graphPath, capture.project, version);
      if (!graph.ok) return graph;
      const index = readIndexEnvelope(indexState.data, layout.indexPath);
      if (!index.ok) return index;
      if (index.data.projection !== undefined) {
        return failure("SOURCE_INVALID", "Working projection must be recorded in version metadata", { file: layout.indexPath });
      }
      if (graph.data.graphSchema === undefined) {
        const canonical = requireIndexedBytes(graphState.data, layout.graphPath, encodeIndexedGraph(graph.data));
        if (!canonical.ok) return canonical;
      }
      const binding = verifyIndexGraphBinding(index.data.index, graph.data);
      if (!binding.ok) return binding;
      effective = { index: index.data.index, graph: graph.data };
      sources?.sourceDocuments.set(versionIdentity.version, effective.index.documents);
      continue;
    }

    if (versionIdentity.basedOn === null) {
      const openingRequired = versionIdentity.phase !== "empty" ||
        graphState.data.state === "loaded" || indexState.data.state === "loaded";
      const opening = await readParentlessGraph(capture, versionIdentity.version, effective.graph, openingRequired);
      if (!opening.ok) return opening;
      effective = { ...effective, graph: opening.data };
    }
    let history: CapturedHistory | undefined;
    if (current || graphState.data.state === "absent" || indexState.data.state === "absent") {
      const captured = await readIndexedHistory(capture, layout, current ? undefined : readAncestor);
      if (!captured.ok) return captured;
      history = captured.data;
      const declared = verifyDeclaredDelta(layout, { graph: graphState.data, index: indexState.data }, history.history);
      if (!declared.ok) return declared;
    }
    const base = effective;
    const graph = readDeltaFile(graphState.data, layout.graphPath, base.graph, decodeIndexedGraphDelta, encodeIndexedGraphDelta);
    if (!graph.ok) return graph;
    const facts = verifyDirectFileMembership(graph.data, layout.graphPath);
    if (!facts.ok) return facts;
    if (graph.data.graphSchema !== base.graph.graphSchema) {
      const file = migrationProbePath(versionIdentity.version);
      let migration = selectedMigration;
      if (!current) {
        const recorded = await readAncestor(file);
        if (!recorded.ok) return recorded;
        const parsed = await parseMigrationEnvelope(capture, { kind: "version", id: versionIdentity.version }, recorded.data, file,
          versionIdentity, new Set());
        if (!parsed.ok) return parsed;
        if (parsed.data === null) return failure("SOURCE_MISSING", "The original graph migration source is missing", { file });
        const checked = validateMigrationState(capture.project, version, parsed.data.migration, file);
        if (!checked.ok) return checked;
        migration = checked.data;
      }
      if (migration === undefined) return failure("SOURCE_MISSING", "Graph format changed without its original migration source", { file });
      if (migration.sourceGraphSchema !== "ait-specgraph/1" || migration.targetGraphSchema !== graph.data.graphSchema) {
        return failure("SOURCE_INVALID", "Migration does not bind the actual parent and effective graph formats", { file });
      }
    }
    const index = readDeltaFile(indexState.data, layout.indexPath, base.index, decodeIndexedIndexDelta, encodeIndexedIndexDelta);
    if (!index.ok) return index;
    const binding = verifyIndexGraphBinding(index.data, graph.data);
    if (!binding.ok) return binding;
    const inherited = new Map(base.index.documents.map(({ file, sha256 }) => [file, sha256]));
    for (const { file, sha256 } of index.data.documents) {
      if (inherited.get(file) !== sha256) documentOwners.set(file, versionIdentity.version);
      inherited.delete(file);
    }
    for (const file of inherited.keys()) documentOwners.delete(file);
    effective = { index: index.data, graph: graph.data };
    sources?.sourceDocuments.set(versionIdentity.version, effective.index.documents);
    if (current && history !== undefined) return success({ ...effective, deltaBase: base, documentOwners, history });
  }
  return failure("SOURCE_INVALID", "Selected version has no specification delta identity", { file: versionMetaPath(selected.version) });
}

interface IndexedSelection {
  documents: ParsedCapturedDocument[];
  origins: Map<Protocol.ProjectPath, Protocol.VersionRef>;
  physical: IndexedPhysical[];
}

async function observeIndexedDocument(
  capture: Capture,
  file: Protocol.ProjectPath,
): Protocol.AsyncResult<StableFileState> {
  const sources = capture.workingDelta?.sources ?? capture.generation;
  if (sources === undefined) return observeFile(capture, file);
  const previous = sources.documents.get(file) ?? capture.files.get(file);
  if (previous !== undefined) return success(previous);
  if (capture.generation !== undefined && sources.missingSectionFiles.has(file)) return success({ state: "absent" });
  const pending = sources.pendingDocuments.get(file);
  if (pending !== undefined) return pending;
  const read = readStableFile(capture.project, file);
  sources.pendingDocuments.set(file, read);
  try {
    const result = await read;
    if (result.ok) sources.documents.set(file, result.data);
    return result;
  } finally {
    sources.pendingDocuments.delete(file);
  }
}

/** Locate the exact indexed bytes, examining only the selected files along the source chain. */
async function readIndexedDocuments(
  capture: Capture,
  layout: Specs.LayoutView,
  basedOn: Protocol.VersionId | null,
  index: Index,
  scope: Scope,
  full: boolean,
  documentOwners?: ReadonlyMap<Protocol.SpecFile, Protocol.VersionId>,
  preferBoundOrigin = false,
): Protocol.AsyncResult<IndexedSelection> {
  if (scope.ids.length === 0 && scope.files.length === 0) {
    return success({ documents: [], origins: new Map(), physical: [] });
  }
  const indexedDocuments = new Map(index.documents.map((document) => [document.file, document.sha256]));
  const indexedChunks = new Map(index.chunks.map((chunk) => [chunk.id, chunk]));
  const selected = new Map<Protocol.SpecFile, Protocol.ChunkId | undefined>();
  for (const file of scope.files) selected.set(file, undefined);
  for (const id of scope.ids) {
    const row = indexedChunks.get(id);
    if (row === undefined) return failure("SOURCE_MISSING", "Selected chunk is missing from the index", { chunk: id });
    if (selected.get(row.file) === undefined) selected.set(row.file, id);
  }
  const ranges = new Map<Protocol.SpecFile, Index["chunks"]>();
  for (const row of index.chunks) {
    if (!selected.has(row.file)) continue;
    const rows = ranges.get(row.file);
    if (rows === undefined) ranges.set(row.file, [row]);
    else rows.push(row);
  }
  const physical = new Map<Protocol.ProjectPath, IndexedPhysical["before"]>();
  const origins = new Map<Protocol.ProjectPath, Protocol.VersionRef>();
  const documents: ParsedCapturedDocument[] = [];
  const pending = new Set([...selected.keys()].sort(compareText));
  const auditMismatches = new Set<Protocol.SpecFile>();

  const take = async (version: Protocol.VersionRef, own: boolean, boundOnly = false): Protocol.AsyncResult<null> => {
    const root = layoutFor(version, false).documentsRoot;
    for (const file of pending) {
      const owner = documentOwners?.get(file);
      const bound = owner !== undefined && version.kind === "version" && owner === version.id;
      if ((boundOnly || (own && preferBoundOrigin && documentOwners !== undefined)) && !bound) continue;
      const target = projectPath(root, file);
      const rows = ranges.get(file) ?? [];
      const chunk = selected.get(file) ?? rows[0]?.id;
      const location = { file, ...(chunk === undefined ? {} : { chunk }) };
      if (!isCanonicalSpecFile(file)) return failure("SOURCE_INVALID", "Indexed document path is invalid", location);
      const read = await observeIndexedDocument(capture, target);
      if (!read.ok) return failure(read.code, read.error, location);
      const state = read.data;
      if (own) physical.set(target, physicalBefore(state));
      const expected = indexedDocuments.get(file);
      if (expected === undefined) {
        if (state.state !== "absent") return failure("SOURCE_INVALID", "Selected target has existing bytes outside the index", location);
        pending.delete(file);
        continue;
      }
      if (state.state === "absent") {
        if (bound) return failure("SOURCE_MISSING", `Indexed version document source is missing: ${target}`, location);
        continue;
      }
      if (state.sha256 !== expected) {
        if (own || bound) return failure("SOURCE_INVALID", `Selected document bytes do not match the index: ${target}`, location);
        auditMismatches.add(file);
        continue;
      }
      if (owner !== undefined && !bound && !own) continue;

      const text = decodeUtf8(state, file);
      if (!text.ok) return failure(text.code, text.error, location);
      rows.sort((left, right) => left.range.startByte - right.range.startByte);
      const parsedInput = { file, version: layout.version, content: text.data };
      const parsed = full ? parseSpecDocument(parsedInput) : parseSpecDocument({
        ...parsedInput,
        selection: {
          before: {
            ...parsedInput,
            sha256: state.sha256,
            headerEndByte: rows[0]?.range.startByte ?? state.bytes.byteLength,
            chunks: rows.map((row) => row.range),
          },
          // The stored document SHA binds these ranges. Selection locates sources only.
          changedIds: [],
          expectedIds: rows.map((row) => row.id),
        },
      });
      if (!parsed.ok) return parsed;
      if (parsed.data.document.sha256 !== state.sha256 || parsed.data.chunks.length !== rows.length || rows.length === 0) {
        return failure("SOURCE_INVALID", "Selected document has different bytes or chunks than its index", location);
      }
      for (const [position, actual] of parsed.data.chunks.entries()) {
        const row = rows[position]!;
        const range = parsed.data.document.chunks[position]!;
        if (actual.id !== row.id || actual.title !== row.title || actual.summary !== row.summary || actual.startLine !== row.startLine ||
            range.startByte !== row.range.startByte || range.endByte !== row.range.endByte || range.sha256 !== row.range.sha256) {
          return failure("SOURCE_INVALID", "Selected chunk facts do not match the index", { file, chunk: row.id });
        }
      }
      origins.set(target, version);
      physical.set(target, physicalBefore(state));
      documents.push({ projectPath: target, file, state, parsed: parsed.data });
      pending.delete(file);
    }
    return success(null);
  };

  const own = await take(layout.version, true);
  if (!own.ok) return own;
  const boundVersions = new Set<Protocol.VersionId>();
  for (const file of pending) {
    const owner = documentOwners?.get(file);
    if (owner !== undefined) boundVersions.add(owner);
  }
  for (const id of boundVersions) {
    const bound = await take({ kind: "version", id }, false, true);
    if (!bound.ok) return bound;
  }
  if (layout.version.kind === "version" && pending.size > 0) {
    if (!preferBoundOrigin) {
      const baseline = await take({ kind: "baseline" }, false);
      if (!baseline.ok) return baseline;
    }
    let previous = basedOn;
    const visited = new Set([layout.version.id]);
    while (previous !== null && pending.size > 0) {
      if (!VERSION_PATTERN.test(previous) || visited.has(previous)) {
        return failure("SOURCE_INVALID", "Version inheritance contains an invalid or cyclic parent", { file: layout.indexPath });
      }
      visited.add(previous);
      const original = preferBoundOrigin ? await readIndexedParentIdentity(capture, previous) : undefined;
      if (original !== undefined) {
        if (!original.ok) return original.code === "VERSION_NOT_FOUND"
          ? failure("SOURCE_MISSING", "Bound document parent version is missing", { file: versionMetaPath(previous) })
          : original;
        if (!original.data.merged) {
          return failure("SOURCE_INVALID", "Bound document parent version was not merged", { file: versionMetaPath(previous) });
        }
      }
      const found = await take({ kind: "version", id: previous }, false);
      if (!found.ok) return found;
      if (pending.size === 0) break;
      const meta = original ?? await readIndexedParentIdentity(capture, previous);
      if (!meta.ok) return meta;
      previous = meta.data.basedOn;
    }
    if (preferBoundOrigin && pending.size > 0) {
      const baseline = await take({ kind: "baseline" }, false);
      if (!baseline.ok) return baseline;
    }
  }
  for (const file of pending) {
    const chunk = selected.get(file) ?? ranges.get(file)?.[0]?.id;
    const location = { file, ...(chunk === undefined ? {} : { chunk }) };
    if (auditMismatches.has(file)) {
      return failure("SOURCE_INVALID", "Selected specification has no original file matching its index", location);
    }
    return failure("SOURCE_MISSING", "Inherited specification has no matching original version file", location);
  }
  return success({ documents: documents.sort((a, b) => compareText(a.file, b.file)), origins,
    physical: [...physical].map(([path, before]) => ({ path, before })) });
}

type SelectedSection = SelectedGenerationView["sections"][number];

async function readSectionAt(
  capture: Capture,
  requestedVersion: Protocol.VersionRef,
  originVersion: Protocol.VersionRef,
  row: Index["chunks"][number],
): Protocol.AsyncResult<SelectedSection | null> {
  const { file, id, range } = row;
  const originPath = projectPath(layoutFor(originVersion, false).documentsRoot, file);
  const generation = capture.workingDelta?.sources ?? capture.generation;
  const { startByte, endByte, sha256 } = range;
  const read = async () => {
    const observed = generation === undefined ? undefined : generation.documents.get(originPath) ?? capture.files.get(originPath);
    const pending = observed === undefined ? generation?.pendingDocuments.get(originPath) : undefined;
    if (pending === undefined) return readVerifiedSection(capture.project, originPath, row, observed);
    const whole = await pending;
    return readVerifiedSection(capture.project, originPath, row, whole.ok ? whole.data : undefined);
  };
  if (generation?.missingSectionFiles.has(originPath)) return success(null);
  const content = generation === undefined ? await read() : await readSourceOnce(
    generation.sections, JSON.stringify([originPath, startByte, endByte, sha256, id]), read);
  if (!content.ok) return capture.generation === undefined ? content : structuredClone(content);
  if (content.data === null) {
    generation?.missingSectionFiles.add(originPath);
    return success(null);
  }
  return success({
    source: { file, chunk: id, version: { ...requestedVersion }, sha256 },
    originVersion: { ...originVersion },
    originPath,
    range: { ...range },
    content: content.data,
  });
}

async function readVerifiedSection(
  project: Protocol.ProjectContext,
  originPath: Protocol.ProjectPath,
  row: Index["chunks"][number],
  observed?: StableFileState,
): Protocol.AsyncResult<string | null> {
  const { file, id, range } = row;
  const location = { file, chunk: id };
  const { startByte, endByte } = range;
  let bytes: Uint8Array;
  let sha256: Protocol.Sha256;
  if (observed === undefined) {
    const read = await readBytes({ scope: { root: project.cwd }, path: originPath, range: { startByte, endByte } });
    if (!read.ok) return failure(read.code, read.error, location);
    if (read.data.state === "absent") return success(null);
    if (read.data.state === "unreadable") {
      // A truncated source invalidates its indexed range. Other I/O errors keep the reader's diagnostic.
      const stat = await fs.promises.lstat(absoluteProjectPath(project, originPath)).catch(() => null);
      if (stat?.isFile() && stat.size < endByte) {
        return failure("SOURCE_INVALID", "Selected chunk extends beyond its original file: " + originPath, location);
      }
      return failure("READ_FAILED", read.data.issue.message, location);
    }
    ({ bytes, sha256 } = read.data);
  } else {
    if (observed.state === "absent") return success(null);
    if (endByte > observed.bytes.byteLength) {
      return failure("SOURCE_INVALID", "Selected chunk extends beyond its original file: " + originPath, location);
    }
    bytes = observed.bytes.subarray(startByte, endByte);
    const hash = fingerprint({ bytes, mode: "raw" });
    if (!hash.ok) return hash;
    sha256 = hash.data.sha256;
  }
  if (bytes.byteLength !== endByte - startByte || sha256 !== range.sha256) {
    return failure("SOURCE_INVALID", "Selected chunk bytes do not match the index: " + originPath, location);
  }
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return failure("SOURCE_INVALID", "Selected chunk is not valid UTF-8: " + originPath, location);
  }
  const firstLine = content.split(/\r\n|\r|\n/, 1)[0] ?? "";
  const marker = /^\s*<!--\s*@id:([^\s>]+?)\s*-->\s*$/.exec(firstLine);
  if (marker?.[1] !== id) {
    return failure("SOURCE_INVALID", "Selected section has a different Markdown chunk identity: " + originPath, location);
  }
  return success(content);
}

function readBaselineSectionIndex(capture: Capture, layout: Specs.LayoutView): Protocol.AsyncResult<Index | null> {
  const read = async (): Protocol.AsyncResult<Index | null> => {
    const state = await observeFile(capture, layout.indexPath);
    if (!state.ok) return state;
    if (state.data.state === "absent") return success(null);
    const envelope = decodeJsonEnvelope(state.data, layout.indexPath);
    if (envelope.ok && envelope.data.schema === "ait-spec-index/1") {
      const indexed = readIndexEnvelope(state.data, layout.indexPath);
      return indexed.ok ? success(indexed.data.index) : indexed;
    }
    // A legacy index is valid but cannot bind an exact section.
    const legacy = parseLegacyBaselineIndex(state.data, layout.indexPath);
    return legacy.ok ? success(null) : legacy;
  };
  return capture.generation === undefined ? read() : (capture.generation.baselineIndex ??= read());
}

async function readIndexedSections(
  capture: Capture,
  layout: Specs.LayoutView,
  basedOn: Protocol.VersionId | null,
  index: Index,
  selection: GenerationReadSelection,
  documentOwners?: ReadonlyMap<Protocol.SpecFile, Protocol.VersionId>,
  includeBaseline = true,
): Protocol.AsyncResult<SelectedSection[]> {
  const chunks = new Map(index.chunks.map((row) => [row.id, row]));
  const fullFiles = new Set(selection.files);
  const pending = new Map<Protocol.SpecFile, Index["chunks"]>();
  for (const id of selection.chunks) {
    const row = chunks.get(id);
    if (row === undefined) return failure("SOURCE_MISSING", "Selected chunk is missing from the index", { chunk: id });
    if (fullFiles.has(row.file)) continue;
    const rows = pending.get(row.file);
    if (rows === undefined) pending.set(row.file, [row]);
    else rows.push(row);
  }
  const sections: SelectedSection[] = [];
  if (pending.size === 0) return success(sections);
  const digest = new Map(index.documents.map(({ file, sha256 }) => [file, sha256]));

  const take = async (
    origin: Protocol.VersionRef,
    candidateFiles: Iterable<Protocol.SpecFile>,
    required: boolean,
  ): Protocol.AsyncResult<null> => {
    for (const file of candidateFiles) {
      const rows = pending.get(file);
      if (rows === undefined) continue;
      const first = await readSectionAt(capture, layout.version, origin, rows[0]!);
      if (!first.ok) return first;
      if (first.data === null) {
        if (required) return failure("SOURCE_MISSING", "Selected version's original specification file is missing: " +
          projectPath(layoutFor(origin, false).documentsRoot, file), { file, chunk: rows[0]!.id });
        continue;
      }
      sections.push(first.data);
      for (const row of rows.slice(1)) {
        const section = await readSectionAt(capture, layout.version, origin, row);
        if (!section.ok) return section;
        if (section.data === null) return failure("SOURCE_MISSING", "Selected original specification file is missing: " +
          first.data.originPath, { file, chunk: row.id });
        sections.push(section.data);
      }
      pending.delete(file);
    }
    return success(null);
  };

  if (layout.version.kind === "baseline") {
    const taken = await take(layout.version, pending.keys(), true);
    return taken.ok ? success(sections) : taken;
  }

  // The effective delta binds changed documents to the version that first supplied those bytes.
  const bound = new Map<Protocol.VersionId, Protocol.SpecFile[]>();
  const unbound: Protocol.SpecFile[] = [];
  for (const file of pending.keys()) {
    const owner = documentOwners?.get(file);
    if (owner === undefined) unbound.push(file);
    else {
      const files = bound.get(owner);
      if (files === undefined) bound.set(owner, [file]);
      else files.push(file);
    }
  }
  for (const [id, files] of bound) {
    const taken = await take({ kind: "version", id }, files, true);
    if (!taken.ok) return taken;
  }
  if (documentOwners === undefined && pending.size > 0) {
    const own = await take(layout.version, unbound, false);
    if (!own.ok) return own;
  }
  const matchingFiles = (candidate: Index["documents"]): Protocol.SpecFile[] => candidate
    .filter(({ file, sha256 }) => pending.has(file) && digest.get(file) === sha256)
    .map(({ file }) => file);
  const visited = new Set([layout.version.id]);
  let parent = basedOn;
  while (parent !== null && pending.size > 0) {
    if (!VERSION_PATTERN.test(parent) || visited.has(parent)) {
      return failure("SOURCE_INVALID", "Source section inheritance contains an invalid or cyclic parent", { file: layout.indexPath });
    }
    visited.add(parent);
    const identity = await observeVersionIdentity(capture, parent);
    if (!identity.ok) return identity.code === "VERSION_NOT_FOUND"
      ? failure("SOURCE_MISSING", "Bound section parent version is missing", { file: versionMetaPath(parent) })
      : identity;
    if (!identity.data.merged) return failure("SOURCE_INVALID", "Bound section parent version was not merged", { file: versionMetaPath(parent) });
    let documents = (capture.workingDelta?.sources ?? capture.generation)?.sourceDocuments.get(parent);
    if (documents === undefined) {
      const indexed = await readMigrationSourceIndex(capture, identity.data);
      if (!indexed.ok) return indexed;
      documents = indexed.data?.documents;
    }
    if (documents !== undefined) {
      const taken = await take({ kind: "version", id: parent }, matchingFiles(documents), false);
      if (!taken.ok) return taken;
    }
    parent = identity.data.basedOn;
  }
  if (includeBaseline && pending.size > 0) {
    const baseline = layoutFor({ kind: "baseline" }, false);
    const indexed = await readBaselineSectionIndex(capture, baseline);
    if (!indexed.ok) return indexed;
    if (indexed.data !== null) {
      const taken = await take(baseline.version, matchingFiles(indexed.data.documents), false);
      if (!taken.ok) return taken;
    }
  }
  for (const [file, rows] of pending) {
    return failure("SOURCE_MISSING", "Selected chunk has no bound original specification file", { file, chunk: rows[0]!.id });
  }
  return success(sections);
}

async function readMigrationPrdSections(
  capture: Capture,
  bindings: readonly MigrationPrdBinding[],
  requested: readonly Protocol.ChunkId[],
): Protocol.AsyncResult<SelectedSection[]> {
  const byId = new Map(bindings.map((binding) => [binding.source.id, binding]));
  const byIndex = new Map<Index, { version: VersionIdentity; chunks: Protocol.ChunkId[] }>();
  for (const id of requested) {
    const binding = byId.get(id);
    if (binding === undefined) return failure("SOURCE_MISSING", "Requested migration PRD chunk has no original index binding", { chunk: id });
    const existing = byIndex.get(binding.index);
    if (existing === undefined) byIndex.set(binding.index, { version: binding.version, chunks: [id] });
    else existing.chunks.push(id);
  }
  const sections: SelectedSection[] = [];
  for (const [index, { version, chunks }] of byIndex) {
    const layout = layoutFor({ kind: "version", id: version.version }, false);
    const selected = await readIndexedSections(capture, layout, version.basedOn, index, { files: [], chunks }, undefined, false);
    if (!selected.ok) return selected;
    for (const section of selected.data) {
      sections.push({ ...section, source: byId.get(section.source.chunk)!.source.source });
    }
  }
  return success(sections);
}

function physicalBefore(state: StableFileState | Specs.StorageEntry): IndexedPhysical["before"] {
  return state.state === "loaded" ? { state: "loaded", sha256: state.sha256 } : { state: "absent" };
}

/** Recover the formal baseline's indexed facts from the version that merged them. */
async function readMergedRetirementSource(capture: Capture, id: Protocol.VersionId): Protocol.AsyncResult<IndexedDeltaBase | null> {
  const observed = await observeVersionIdentity(capture, id);
  if (!observed.ok) return observed.code === "VERSION_NOT_FOUND"
    ? failure("SOURCE_MISSING", "Migration original parent version is missing", { file: versionMetaPath(id) })
    : observed;
  const parent = observed.data;
  if (!parent.merged) return failure("SOURCE_INVALID", "Migration original parent was not merged", { file: versionMetaPath(id) });
  if (parent.projection !== "indexed/1") return success(null);
  const version = { kind: "version", id } as const;
  const layout = layoutFor(version, false);
  const graph = await observeFile(capture, layout.graphPath);
  if (!graph.ok) return graph;
  const index = await observeFile(capture, layout.indexPath);
  if (!index.ok) return index;
  if (parent.storageFormat === "delta/1") {
    const delta = await readIndexedDeltaCore(capture, parent, layout, { graph: graph.data, index: index.data }, undefined);
    return delta.ok ? success({ index: delta.data.index, graph: delta.data.graph }) : delta;
  }
  if (graph.data.state === "absent" || index.data.state === "absent") {
    return failure("SOURCE_MISSING", "Original merged specification metadata is missing", {
      file: graph.data.state === "absent" ? layout.graphPath : layout.indexPath,
    });
  }
  const mergedGraph = parseGraphEnvelope(graph.data, layout.graphPath, capture.project, version);
  if (!mergedGraph.ok) return mergedGraph;
  const canonical = requireIndexedBytes(graph.data, layout.graphPath, encodeIndexedGraph(mergedGraph.data));
  if (!canonical.ok) return canonical;
  const mergedIndex = readIndexEnvelope(index.data, layout.indexPath);
  if (!mergedIndex.ok) return mergedIndex;
  return success({ index: mergedIndex.data.index, graph: mergedGraph.data });
}

async function bindSettledMigrationDecisions(
  capture: Capture,
  current: IndexedViewInput,
  parent: Protocol.VersionId,
  references: readonly MigrationSourceReference[],
  referenceChunks: readonly MigrationPrdSource[],
  allowSettledObligations: boolean,
  allowPendingObligations: boolean,
  value: PlainRecord,
  file: Protocol.ProjectPath,
): Protocol.AsyncResult<IndexedRetirementBinding[] | null> {
  const migration = current.business.migration;
  const slices = plainArray(value.slices);
  if (migration?.sourceGraphSchema !== "ait-specgraph/1" || migration.targetGraphSchema !== DIRECT_GRAPH_SCHEMA ||
      slices === null || slices.length === 0 || Object.hasOwn(value, "continuation")) return success(null);
  const revision = migration.observation.specRevision;
  const rows: PlainRecord[] = [];
  for (const slice of slices) {
    const row = plainRecord(slice);
    if (row === null || row.sourceRevision !== revision || !Array.isArray(row.obligations) ||
        (!allowSettledObligations && row.obligations.length !== 0)) {
      return success(null);
    }
    rows.push(row);
  }
  if (!hasExactKeys(value, ["schema", "slices"])) return failure("SOURCE_INVALID", "Invalid retirement decisions", { file });

  const byFile = new Map(references.map((reference) => [reference.file, reference]));
  const inlineFiles = new Set(migration.sourceDocuments.map(({ file }) => file));
  const bindings: IndexedRetirementBinding[] = [];
  const ids = new Set<string>();
  const selectedRoots = new Set<Protocol.ChunkId>();
  const selectedDocuments = new Map<Protocol.SpecFile, MigrationSourceReference>();
  for (const row of rows) {
    const { id, roots, reason, files } = row;
    if (!hasExactKeys(row, ["id", "sourceRevision", "roots", "reason", "obligations", "files"]) ||
        typeof id !== "string" || ids.has(id) || typeof reason !== "string" || reason.length === 0 ||
        !Array.isArray(roots) || roots.length === 0 || roots.some((root) => typeof root !== "string" || !isLegalChunkId(root)) ||
        new Set(roots).size !== roots.length || !Array.isArray(files) || files.length === 0 ||
        files.some((file) => typeof file !== "string" || !isCanonicalSpecFile(file)) || new Set(files).size !== files.length) {
      return failure("SOURCE_INVALID", "Invalid retirement decision identity or source selection", { file });
    }
    for (const root of roots) {
      if (selectedRoots.has(root)) return failure("SOURCE_INVALID", "Retirement repeats an original root", { file, chunk: root });
      selectedRoots.add(root);
    }
    const digest = fingerprint({ bytes: Buffer.from(`${revision}\u0000${[...roots].sort(compareText).join("\u0000")}`, "utf8"), mode: "raw" });
    if (!digest.ok) return digest;
    if (id !== `ret-${digest.data.sha256}`) return failure("SOURCE_INVALID", "Retirement identity does not match its source revision and roots", { file });
    const documents: MigrationSourceReference[] = [];
    for (const selected of files) {
      const reference = byFile.get(selected);
      if (reference === undefined) {
        if (inlineFiles.has(selected)) return success(null);
        return failure("SOURCE_INVALID", "Retirement source file is missing from its migration", { file: selected });
      }
      if (reference.version.kind !== "baseline") return failure("SOURCE_INVALID", "Retirement migration reference has the wrong version", { file: selected });
      documents.push(reference);
      selectedDocuments.set(selected, reference);
    }
    const obligations: Specs.RetiringSlice["obligations"] = [];
    for (const entry of row.obligations as unknown[]) {
      const obligation = plainRecord(entry);
      if (obligation === null || !hasExactKeys(obligation, ["owner", "target", "evidenceId"]) ||
          typeof obligation.owner !== "string" || !isLegalChunkId(obligation.owner) ||
          typeof obligation.target !== "string" || !isCanonicalProjectPath(obligation.target) ||
          !(obligation.evidenceId === null || (typeof obligation.evidenceId === "string" && obligation.evidenceId.length > 0))) {
        return failure("SOURCE_INVALID", "Invalid retirement obligation identity", { file });
      }
      const { owner, target, evidenceId } = obligation;
      obligations.push({ owner, target, evidenceId });
    }
    ids.add(id);
    bindings.push({ id, sourceRevision: revision, roots, reason, obligations, documents });
  }

  const original = await readMergedRetirementSource(capture, parent);
  if (!original.ok) return original;
  // Historical full-text projections cannot prove the baseline revision from metadata.
  if (original.data === null) return success(null);
  if (original.data.graph.graphSchema !== undefined) return failure("SOURCE_INVALID", "Retirement migration does not match its original graph format", { file });
  const retirementDispositions = new Map(migration.dispositions.artifacts.filter(({ action }) => action === "retire")
    .map((entry) => [entry.source_path, entry]));
  const hasObligations = bindings.some(({ obligations }) => obligations.length !== 0);
  if (!hasObligations && original.data.graph.artifacts.some(({ owner, target }) =>
    selectedRoots.has(owner) && retirementDispositions.has(target))) return success(null);
  const exitingRoots = new Set(migration.dispositions.chunks.filter(({ action }) => action !== "retain").map(({ source_id }) => source_id));
  const indexedDocuments = new Map(original.data.index.documents.map(({ file, sha256 }) => [file, sha256]));
  const indexedChunks = new Map<Protocol.ChunkId, Index["chunks"][number]>();
  const chunkIdsByFile = new Map<Protocol.SpecFile, Protocol.ChunkId[]>();
  for (const row of original.data.index.chunks) {
    indexedChunks.set(row.id, row);
    if (!selectedDocuments.has(row.file)) continue;
    const ids = chunkIdsByFile.get(row.file);
    if (ids === undefined) chunkIdsByFile.set(row.file, [row.id]);
    else ids.push(row.id);
  }
  const nodes = new Map(original.data.graph.nodes.map((node) => [node.id, node]));
  for (const { file, sha256 } of selectedDocuments.values()) {
    if (!chunkIdsByFile.has(file) || indexedDocuments.get(file) !== sha256) {
      return failure(indexedDocuments.has(file) ? "SOURCE_INVALID" : "SOURCE_MISSING",
        "Migration reference does not match the original version index", { file, field: "migration.sourceDocuments" });
    }
  }
  const seenChunks = new Set<Protocol.ChunkId>();
  for (const chunk of referenceChunks) {
    const document = selectedDocuments.get(chunk.file);
    if (document === undefined) continue;
    const row = indexedChunks.get(chunk.id);
    const node = nodes.get(chunk.id);
    if (row === undefined || node === undefined || row.file !== chunk.file || node.file !== chunk.file ||
        seenChunks.has(chunk.id) || Object.hasOwn(chunk, "content") || chunk.source.chunk !== chunk.id ||
        chunk.source.file !== chunk.file || !sameVersion(chunk.source.version, document.version) ||
        chunk.source.sha256 !== row.range.sha256 || chunk.startLine !== row.startLine ||
        chunk.layer !== node.layer || chunk.role !== node.role || chunk.containingChunk !== node.containingChunk) {
      return failure("SOURCE_INVALID", "Migration chunk does not match its original index and graph", { file: chunk.file, chunk: chunk.id });
    }
    seenChunks.add(chunk.id);
  }
  for (const row of indexedChunks.values()) {
    if (selectedDocuments.has(row.file) && !seenChunks.has(row.id)) {
      return failure("SOURCE_INVALID", "Migration reference does not cover its original indexed chunks", { file: row.file, chunk: row.id });
    }
  }
  for (const binding of bindings) {
    const selected = new Set(binding.documents.map(({ file }) => file));
    for (const chunk of binding.roots) {
      const rootFile = indexedChunks.get(chunk)?.file;
      if (rootFile === undefined || !selected.has(rootFile) || !exitingRoots.has(chunk)) {
        return failure("SOURCE_INVALID", "Retirement root does not match its migration decision and original file selection", { file: rootFile ?? file, chunk });
      }
    }
    binding.chunkIds = binding.documents.flatMap(({ file }) => chunkIdsByFile.get(file)!).sort(compareText);
  }
  // Promotion binds the merged facts under the formal baseline identity.
  // Compare that revision before accepting the decision envelope's source revision.
  const currentRevisions = hashIndexedRevisions(current);
  if (!currentRevisions.ok) return currentRevisions;
  const baseline = hashSnapshot({
    ...currentRevisions.data,
    ...original.data,
    project: capture.project,
    version: { kind: "baseline" },
    projection: "indexed/1",
    documents: [], scope: { ids: [], files: [] }, physical: [], origins: [], history: null,
    profileState: current.profileState, policy: current.policy, business: { retiring: [] },
  });
  if (!baseline.ok) return baseline;
  if (baseline.data !== revision) {
    return failure("SOURCE_INVALID", "Retirement source revision differs from the original merged index and graph", { file });
  }

  if (!hasObligations) return success(bindings);
  const originalArtifacts = new Map(original.data.graph.artifacts.map((entry) => [entry.owner, entry]));
  const artifacts = new Map(migration.artifacts.map((entry) => [entry.path, entry]));
  const states = new Map(migration.artifactStates.map((entry) => [entry.sourcePath, entry]));
  const expectedArtifacts = new Map(migration.expectedArtifacts.map(({ path, sha256 }) => [path, sha256]));
  const identifyTarget = (target: Protocol.ProjectPath) => pathIdentity(absoluteProjectPath(capture.project, target));
  const activeTargets = new Set(current.graph.artifacts.map(({ target }) => identifyTarget(target)));
  const originalTargets = new Map<string, number>();
  for (const { target } of original.data.graph.artifacts) {
    const identity = identifyTarget(target);
    originalTargets.set(identity, (originalTargets.get(identity) ?? 0) + 1);
  }
  const retiredTargets = new Set<string>();
  for (const binding of bindings) {
    const required = new Map(binding.roots.flatMap((root) => {
      const artifact = originalArtifacts.get(root);
      return artifact === undefined || !retirementDispositions.has(artifact.target) ? [] : [[root, artifact] as const];
    }));
    const sources: Protocol.Source[] = [];
    for (const { owner, target, evidenceId } of binding.obligations) {
      const state = states.get(target);
      if (state === undefined) return success(null);
      const pending = allowPendingObligations && state.status === "pending" && state.evidenceId === null && evidenceId === null;
      if (!pending && (state.status !== "verified" || state.evidenceId === null || state.currentSha256 !== null ||
          expectedArtifacts.get(target) !== null)) return success(null);
      const old = required.get(owner);
      const node = nodes.get(owner);
      const row = indexedChunks.get(owner);
      const document = row === undefined ? undefined : selectedDocuments.get(row.file);
      const artifact = artifacts.get(target);
      const disposition = retirementDispositions.get(target);
      const identity = identifyTarget(target);
      if (old?.target !== target || row === undefined || document === undefined || old.tdd !== row.file ||
          node?.layer !== "tdd" || node.role !== "root" || node.containingChunk !== null ||
          artifact?.owner !== owner || disposition?.target_owner_chunk !== null || disposition.before_sha256 !== artifact.sha256 ||
          originalTargets.get(identity) !== 1 || activeTargets.has(identity) || retiredTargets.has(identity)) {
        return failure("SOURCE_INVALID", "Retirement obligation does not match its approved original TDD and artifact", { file: target, chunk: owner });
      }
      if (state.action !== "retire" || state.targetOwnerChunk !== null || state.beforeSha256 !== artifact.sha256 ||
          (evidenceId !== null && evidenceId !== state.evidenceId)) {
        return failure("SOURCE_INVALID", "Retirement completion differs from its approved artifact and receipt identity", { file: target, chunk: owner });
      }
      const observed = await observeFile(capture, target);
      if (!observed.ok) return observed;
      if (pending) {
        // A chosen deletion may still be in the worktree or already absent while its receipt is pending.
        if (state.currentSha256 !== artifact.sha256 || expectedArtifacts.get(target) !== artifact.sha256 ||
            (observed.data.state === "loaded" && observed.data.sha256 !== artifact.sha256)) return success(null);
      } else if (observed.data.state !== "absent") return success(null);
      // Final confirmation checks pending obligations and verifies completed receipt identities.
      sources.push({ file: row.file, chunk: owner, version: document.version, sha256: row.range.sha256 });
      required.delete(owner);
      retiredTargets.add(identity);
    }
    if (required.size !== 0) return success(null);
    if (sources.length !== 0) binding.obligationSources = sources;
  }
  return success(bindings);
}

function selectIndexedViewDocuments(view: IndexedView, scope: Scope, selected: IndexedSelection): IndexedView {
  const storage = new Map(view.physical.map(({ path, before }) => [path, before]));
  for (const { path, before } of selected.physical) storage.set(path, before);
  return {
    ...view,
    scope,
    documents: selected.documents.map(({ parsed }) => parsed.document),
    origins: selected.documents.map(({ file, projectPath }) => ({ file, path: projectPath })),
    physical: [...storage].map(([path, before]) => ({ path, before })).sort((a, b) => compareText(a.path, b.path)),
  };
}

async function readIndexedView(
  capture: Capture,
  input: NewViewSource,
  layout: Specs.LayoutView,
  scope: Scope,
  index: Index,
  graph: GraphEnvelope,
  core: { graph: StableFileState; index: StableFileState; retiring: StableFileState },
  delta: CapturedDeltaCore | undefined,
): Protocol.AsyncResult<IndexedView | GenerationSnapshotRead | IndexedSnapshotRead> {
  if (delta === undefined) {
    if (core.graph.state === "absent" && index.chunks.length > 0) {
      return failure("SOURCE_MISSING", "Required specification graph source is missing", { file: layout.graphPath });
    }
    if (core.index.state === "absent" && graph.nodes.length > 0) {
      return failure("SOURCE_MISSING", "Required specification index source is missing", { file: layout.indexPath });
    }
    if (graph.graphSchema === undefined) {
      const graphBytes = requireIndexedBytes(core.graph, layout.graphPath, encodeIndexedGraph(graph));
      if (!graphBytes.ok) return graphBytes;
    }
    const binding = verifyIndexGraphBinding(index, graph);
    if (!binding.ok) return binding;
  }

  const basedOn = input.versionIdentity?.basedOn ?? null;
  const selection = await readIndexedDocuments(capture, layout, basedOn, index, scope, false, delta?.documentOwners);
  if (!selection.ok) return selection;
  let history: Specs.ChangeHistory | null = null;
  const storage = new Map<Protocol.ProjectPath, IndexedPhysical["before"]>(
    selection.data.physical.map(({ path, before }) => [path, before]),
  );
  storage.set(layout.graphPath, physicalBefore(core.graph));
  storage.set(layout.indexPath, physicalBefore(core.index));
  storage.set(layout.retiringPath, physicalBefore(core.retiring));
  storage.set(PROFILE_PATH, physicalBefore(input.profileFile));
  for (const entry of input.legacySourceEntries) storage.set(entry.path, physicalBefore(entry));
  const captureMigrationOrigins = (originals: readonly CapturedMigrationOriginal[]) => originals.map(
    ({ document, originPath, originVersion, state }) => {
      storage.set(originPath, physicalBefore(state));
      return { file: document.file, version: document.version, sha256: state.sha256, originPath, originVersion };
    },
  );
  const migrationSourceOrigins = captureMigrationOrigins(input.migrationOriginals);

  if (layout.historyPath !== null) {
    const captured = delta === undefined
      ? await readIndexedHistory(capture, layout)
      : success(delta.history);
    if (!captured.ok) return captured;
    history = captured.data.history;
    storage.set(layout.historyPath, physicalBefore(captured.data.state));
  }
  if (layout.migrationPath !== null) {
    if (input.migrationFile === null) return failure("SOURCE_MISSING", "Migration storage was not captured", { file: layout.migrationPath });
    storage.set(layout.migrationPath, physicalBefore(input.migrationFile));
  }
  for (const auxiliary of input.migration?.auxiliaryFiles ?? []) {
    const state = await observeFile(capture, auxiliary.path);
    if (!state.ok) return state;
    if (state.data.state !== "loaded") return failure("SOURCE_MISSING", "Migration auxiliary source is missing", { file: auxiliary.path });
    if (state.data.sha256 !== auxiliary.sha256) return failure("MIGRATION_STALE", "Migration auxiliary source changed", { file: auxiliary.path });
    storage.set(auxiliary.path, physicalBefore(state.data));
  }

  const empty = index.documents.length === 0 && index.chunks.length === 0 &&
    graph.nodes.length === 0 && graph.edges.length === 0 && graph.artifacts.length === 0 &&
    graph.testCoverage.length === 0 && graph.interfaceExports.length === 0 &&
    graph.dependencyUses.length === 0 && history === null;
  for (const [file, state] of [[layout.indexPath, core.index], [layout.graphPath, core.graph],
    [layout.retiringPath, core.retiring]] as const) {
    if (state.state === "absent" && (!empty || input.migration !== null) &&
        (delta === undefined || file === layout.retiringPath)) {
      return failure("SOURCE_MISSING", "Required specification metadata is missing", { file });
    }
  }
  const configuration = await readConfiguration({ project: capture.project, profile: "spec-evolution/1" });
  if (!configuration.ok) return configuration;
  const policy = policyFromConfiguration(configuration.data);
  const business: IndexedBusiness = { retiring: [], ...(input.migration === null ? {} : { migration: input.migration }) };
  const original: IndexedViewInput = {
    project: capture.project,
    version: input.version,
    index,
    graph,
    scope,
    ...(delta === undefined ? {} : { deltaBase: delta.deltaBase }),
    documents: selection.data.documents.map((document) => document.parsed.document),
    origins: selection.data.documents.map(({ file, projectPath }) => ({ file, path: projectPath })),
    physical: [...storage].map(([path, before]) => ({ path, before })).sort((a, b) => compareText(a.path, b.path)),
    projection: "indexed/1",
    profileState: input.profileState,
    policy,
    history,
    business,
    ...(input.migrationSourceReferences === undefined ? {} : { migrationSourceReferences: input.migrationSourceReferences }),
    ...(migrationSourceOrigins.length === 0 ? {} : { migrationSourceOrigins }),
    ...(input.migrationPrdBindings === undefined ? {} : { migrationPrdSources: input.migrationPrdBindings.map(({ source }) => source) }),
  };
  const { migrationSourceReferences, migrationReferenceChunks } = input;
  const generation = input.generation !== undefined && input.generation !== "scope";
  const metadataOnly = input.graphOnly || input.generation === "metadata" || input.generation === "final-confirmation";
  const retiring = await parseRetiringEnvelope(core.retiring, layout.retiringPath, capture, {
    version: input.version,
    basedOn,
    migration: business.migration,
    indexed: true,
    ...(!generation && !input.graphOnly ? {} : {
      ...(basedOn === null || migrationSourceReferences === undefined || migrationReferenceChunks === undefined ? {} : {
        bindSettledDecisions: (value: PlainRecord) => bindSettledMigrationDecisions(
          capture, original, basedOn, migrationSourceReferences, migrationReferenceChunks, metadataOnly,
          input.generation === "final-confirmation", value, layout.retiringPath),
      }),
      async readMigrationSource(files: ReadonlySet<Protocol.SpecFile>) {
        if (input.version.kind !== "version" || layout.migrationPath === null || input.migrationFile === null) {
          return failure<MigrationStorageState>("SOURCE_MISSING", "Retirement source has no migration metadata", { file: layout.retiringPath });
        }
        const parsed = await parseMigrationEnvelope(capture, input.version, input.migrationFile,
          layout.migrationPath, input.versionIdentity ?? undefined, files);
        if (!parsed.ok) return parsed;
        if (parsed.data === null) {
          return failure<MigrationStorageState>("SOURCE_MISSING", "Retirement migration source is missing", { file: layout.migrationPath });
        }
        // The delete context verifies the restored slice against the same captured migration sources.
        business.migration = parsed.data.migration;
        const origins = captureMigrationOrigins(parsed.data.originals ?? []);
        if (origins.length > 0) {
          original.migrationSourceOrigins = origins;
          original.physical = [...storage].map(([path, before]) => ({ path, before })).sort((a, b) => compareText(a.path, b.path));
        }
        return success(parsed.data.migration);
      },
    }),
    async readChangeSource(revision, files) {
      if (input.version.kind !== "version") return failure("SOURCE_MISSING", "Retirement source has no working version", { file: layout.retiringPath });
      const active = hashIndexedRevisions(original);
      if (!active.ok) return active;
      const wanted = new Set(files);
      const sourceScope: Scope = { ids: [], files: index.documents.filter(({ file }) => wanted.has(file)).map(({ file }) => file) };
      const selected = await readIndexedDocuments(capture, layout, basedOn, index, sourceScope, true, delta?.documentOwners);
      if (!selected.ok) return selected;
      const chunks = chunksFromNewGraph(selected.data.documents, graph.nodes.filter((node) => wanted.has(node.file)));
      if (!chunks.ok) return chunks;
      const { nodes: _nodes, ...relations } = graph;
      const { readVersionChangeSource } = await import("../versioning/version-manager.js");
      return readVersionChangeSource({ project: capture.project, version: input.version.id, revision, history, files, current: {
        ...relations,
        ...business,
        project: capture.project,
        version: input.version,
        profile: "spec-evolution/1",
        projection: "indexed/1",
        documents: selected.data.documents.map((document) => document.parsed.document),
        chunks: chunks.data,
        revision: active.data.revision,
      } });
    },
  });
  if (!retiring.ok) return retiring;
  business.retiring = retiring.data.slices;
  if (retiring.data.bindings !== undefined) business.retirementBindings = retiring.data.bindings;
  if (retiring.data.continuation !== undefined) business.continuation = retiring.data.continuation;
  const continuation = verifyContinuationHistory({
    ...business,
    version: input.version,
    artifacts: graph.artifacts,
    documents: index.documents,
    chunks: index.chunks,
  }, history, layout.historyPath ?? layout.retiringPath);
  if (!continuation.ok) return continuation;
  const revisions = hashIndexedRevisions(original);
  if (!revisions.ok) return revisions;
  if (delta !== undefined && business.migration === undefined && layout.historyPath !== null) {
    const bound = verifyDeltaHistoryRevision(history, revisions.data.revision, layout.historyPath);
    if (!bound.ok) return bound;
  }
  if (delta === undefined && input.version.kind === "version" && index.documents.length === 0) {
    const prepared = empty && business.retiring.length === 0 && business.retirementBindings === undefined &&
      business.continuation === undefined && isPreparedVersionMeta(input.versionMeta, revisions.data.mutationRevision) && hasPreparedOpeningSources(input) &&
      layout.historyPath !== null && storage.get(layout.historyPath)?.state === "absent" &&
      core.graph.state === "loaded" && core.index.state === "loaded" && core.retiring.state === "loaded";
    if (!prepared || input.migration?.sourceGraphSchema === "ait-specgraph/1") {
      try {
        const root = await fs.promises.lstat(absoluteProjectPath(capture.project, layout.documentsRoot));
        if (!root.isDirectory() || root.isSymbolicLink()) {
          return failure("SOURCE_INVALID", "Working document root must be a real directory", { file: layout.documentsRoot });
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          if (!prepared || code === "ENOTDIR") return failure("SOURCE_MISSING", "Working document root is missing", { file: layout.documentsRoot });
        } else {
          return failure("READ_FAILED", error instanceof Error ? error.message : String(error), { file: layout.documentsRoot });
        }
      }
    }
  }
  const view: IndexedView = { ...original, ...revisions.data };
  const selectScope = async (selectedScope: Scope): Protocol.AsyncResult<IndexedView> => {
    if (selectedScope.ids.length === 0 && selectedScope.files.length === 0) return success(view);
    const selected = await readIndexedDocuments(capture, layout, basedOn, index, selectedScope, false, delta?.documentOwners);
    // The index binds selected source bytes. The revisions describe the same metadata in every scope.
    return selected.ok ? success(selectIndexedViewDocuments(view, selectedScope, selected.data)) : selected;
  };
  if (input.deferScope === true) return success({
    view,
    async readScope(requested: Scope) {
      try {
        const normalized = readScope(requested, "scope");
        return normalized.ok ? await selectScope(normalized.data) : normalized;
      } catch (error) {
        return fromThrown(error, "INTERNAL_ERROR", "Unable to read the selected indexed snapshot scope");
      }
    },
  });
  if (input.generation === undefined) return success(view);
  const indexedFiles = new Set(index.documents.map(({ file }) => file));
  return success({
    view,
    migration: input.migration !== null,
    readScope: selectScope,
    async readSelection({ selection: request, expected }: GenerationReadRequest): Protocol.AsyncResult<SelectedGenerationView> {
      if (expected !== undefined && expected !== view.mutationRevision) return staleMutationRevision();
      for (const file of request.files) {
        if (!indexedFiles.has(file)) return failure("SOURCE_MISSING", "Selected file is missing from the specification index", { file });
      }
      const documentScope: Scope = { ids: [], files: request.files };
      const selected = await readIndexedDocuments(capture, layout, basedOn, index, documentScope, true, delta?.documentOwners, true);
      if (!selected.ok) return selected;
      const sections = await readIndexedSections(capture, layout, basedOn, index, request, delta?.documentOwners);
      if (!sections.ok) return sections;
      const migrationPrdSections = await readMigrationPrdSections(capture, input.migrationPrdBindings ?? [], request.migrationPrdChunks ?? []);
      if (!migrationPrdSections.ok) return migrationPrdSections;
      return success({
        view: selectIndexedViewDocuments(view, documentScope, selected.data),
        sections: sections.data,
        ...(migrationPrdSections.data.length === 0 ? {} : { migrationPrdSections: migrationPrdSections.data }),
      });
    },
  });
}

function selectWorkingDeltaReads(capture: Capture, input: NewViewSource): WorkingDeltaReads | undefined {
  const scope = generationSourceReads.getStore();
  const identity = input.versionIdentity;
  if (scope?.views === undefined || input.graphOnly || input.deferScope === true ||
      (input.scope !== undefined && input.generation === undefined) || input.migration !== null ||
      input.profileState.transition !== null || identity?.storageFormat !== "delta/1" || identity.merged) return undefined;
  const metadata = capture.files.get(versionMetaPath(identity.version));
  if (metadata?.state !== "loaded" || input.profileFile.state !== "loaded") return undefined;
  const { cwd, docsRoot, metaRoot } = capture.project;
  // The raw version binding and profile pin the source for this read phase.
  // Each caller still checks its own expected revision against its validated view.
  const key = JSON.stringify([cwd, docsRoot, metaRoot, identity.version, metadata.sha256, input.profileFile.sha256,
    input.generation === "final-confirmation"]);
  let shared = scope.workingDeltas.get(key);
  if (shared === undefined) {
    shared = { files: new Map(), sources: capture.generation ?? newGenerationCapture() };
    scope.workingDeltas.set(key, shared);
  }
  return shared;
}

/** Share physical graph and index reads while each view validates its own source binding. */
function selectMergedGraphIndexReads(capture: Capture, input: NewViewSource) {
  const scope = generationSourceReads.getStore();
  if (scope?.views === undefined || capture.generation === undefined ||
      input.versionIdentity?.projection !== "indexed/1" || input.migration !== null ||
      input.profileState.transition !== null) return undefined;
  const { cwd, docsRoot, metaRoot } = capture.project;
  const binding = [cwd, docsRoot, metaRoot, input.profileState.sourceFingerprint,
    input.generation === "final-confirmation"];
  return (file: Protocol.ProjectPath): Protocol.AsyncResult<StableFileState> => {
    const key = JSON.stringify([...binding, file]);
    return readSourceOnce(scope.views === undefined ? undefined : scope.mergedGraphIndexes,
      key, () => {
        const observed = capture.files.get(file);
        return observed === undefined ? readStableFile(capture.project, file) : Promise.resolve(success(observed));
      });
  };
}

async function readNewView(
  capture: Capture,
  input: NewViewSource,
): Protocol.AsyncResult<SnapshotRead> {
  const migrationEnabled = input.migration !== null || input.profileState.transition !== null;
  const layout = layoutFor(input.version, migrationEnabled);
  const shared = selectWorkingDeltaReads(capture, input);
  if (shared !== undefined) capture.workingDelta = shared;
  const readMergedGraphIndex = selectMergedGraphIndexReads(capture, input);
  const readSelectedGraphIndex = input.versionIdentity?.merged === true ? readMergedGraphIndex : undefined;
  const observeMetadata = async (
    file: Protocol.ProjectPath,
    readMerged?: typeof readMergedGraphIndex,
  ): Protocol.AsyncResult<StableFileState> => {
    const observed = await (readMerged === undefined
      ? readSourceOnce(shared?.files, file, () => observeFile(capture, file))
      : readMerged(file));
    if (observed.ok) capture.files.set(file, observed.data);
    return observed;
  };
  const missingRootFailure = (): Protocol.Result<never> =>
    failure("SOURCE_MISSING", `document root is missing: ${layout.documentsRoot}`, {
      file: layout.documentsRoot,
    });
  const captureRoot = () => observeDocumentRoot(
    capture,
    layout.documentsRoot,
    input.version,
    input.version.kind === "baseline",
    input.version.kind === "version",
  );
  let capturedRoot = input.scope === undefined && !input.graphOnly ? await captureRoot() : null;
  if (capturedRoot !== null && !capturedRoot.ok) return capturedRoot;
  const graphState = await observeMetadata(layout.graphPath, readSelectedGraphIndex);
  if (!graphState.ok) return graphState;
  const indexState = await observeMetadata(layout.indexPath, readSelectedGraphIndex);
  if (!indexState.ok) return indexState;
  const retiringState = await observeMetadata(layout.retiringPath);
  if (!retiringState.ok) return retiringState;
  const core = { graph: graphState.data, index: indexState.data, retiring: retiringState.data };
  let delta: CapturedDeltaCore | undefined;
  const identity = input.versionIdentity;
  if (identity?.storageFormat === "delta/1") {
    const readCore = () => readIndexedDeltaCore(capture, identity, layout, core, input.migration ?? undefined, readMergedGraphIndex);
    const captured = await (shared === undefined ? readCore() : (shared.core ??= readCore()));
    if (!captured.ok) return captured;
    delta = captured.data;
  }
  const graph = delta === undefined
    ? parseGraphEnvelope(graphState.data, layout.graphPath, capture.project, input.version)
    : success(delta.graph);
  if (!graph.ok) return graph;
  if (input.migration?.targetGraphSchema !== undefined && graph.data.graphSchema !== input.migration.targetGraphSchema) {
    const file = layout.migrationPath ?? layout.graphPath;
    return graphState.data.state === "absent"
      ? failure("SOURCE_MISSING", "The selected migration graph source is missing", { file: layout.graphPath })
      : failure("SOURCE_INVALID", "Migration target format does not match the effective graph", { file });
  }
  let projection = input.versionIdentity?.projection;
  if (input.version.kind === "baseline" && indexState.data.state === "loaded") {
    const stored = decodeJsonEnvelope(indexState.data, layout.indexPath);
    if (!stored.ok) return stored;
    if (stored.data.projection !== undefined && stored.data.projection !== "indexed/1") {
      return failure("SOURCE_INVALID", "Baseline index uses an unknown revision projection", { file: layout.indexPath });
    }
    projection = stored.data.projection;
  }
  if (delta === undefined && indexState.data.state === "absent" && graph.data.nodes.length !== 0 &&
      graph.data.graphSchema === DIRECT_GRAPH_SCHEMA) {
    return failure("SOURCE_MISSING", "Required specification index source is missing", { file: layout.indexPath });
  }
  let indexed: CapturedIndex | undefined;
  if (projection === "indexed/1" || input.scope !== undefined) {
    if (input.version.kind === "version" && projection === undefined) {
      return failure("SOURCE_INVALID", "This working version uses the original full-text revision projection", { file: versionMetaPath(input.version.id) });
    }
    if (delta !== undefined) {
      indexed = { index: delta.index };
    } else {
      const decoded = readIndexEnvelope(indexState.data, layout.indexPath);
      if (!decoded.ok) return decoded;
      indexed = decoded.data;
      if (input.version.kind === "version" && indexed.projection !== undefined) {
        return failure("SOURCE_INVALID", "Working projection must be recorded in version metadata", { file: layout.indexPath });
      }
    }
    const scope = input.scope ?? (input.graphOnly ? { ids: [], files: [] } : undefined);
    if (scope !== undefined) return readIndexedView(capture, input, layout, scope, indexed.index, graph.data, core, delta);
  }
  if (capturedRoot === null) {
    capturedRoot = await captureRoot();
    if (!capturedRoot.ok) return capturedRoot;
  }
  const documentRootMissing = capture.directories.get(layout.documentsRoot)?.exists === false;
  const basedOn = input.versionIdentity?.basedOn ?? null;
  const effectiveDocuments = [...capturedRoot.data.documents];
  const inheritedVersions = new Map<string, Protocol.VersionRef>();
  let indexedDocuments: ParsedCapturedDocument[] | undefined;
  if (indexed !== undefined) {
    const files = new Set(indexed.index.documents.map((document) => document.file));
    for (const { file } of effectiveDocuments) {
      if (!files.has(file)) return failure("SOURCE_INVALID", "Complete source contains an unindexed specification file", { file });
    }
    const selected = await readIndexedDocuments(capture, layout, basedOn, indexed.index, { ids: [], files: [...files] }, true,
      delta?.documentOwners);
    if (!selected.ok) return selected;
    indexedDocuments = selected.data.documents;
    for (const [filePath, version] of selected.data.origins) {
      if (!sameVersion(version, input.version)) inheritedVersions.set(filePath, version);
    }
  } else if (input.version.kind === "version" && input.migration === null) {
    const index = indexState.data.state === "loaded" ? decodeJsonEnvelope(indexState.data, layout.indexPath) : null;
    if (index !== null && !index.ok) return index;
    const hashes = new Map<string, string>();
    if (index?.ok && Array.isArray(index.data.documents)) for (const document of index.data.documents) {
      const record = plainRecord(document);
      if (typeof record?.file === "string" && typeof record.sha256 === "string") hashes.set(record.file, record.sha256);
    }
    const inherited = new Set(graph.data.nodes.map(node => node.file));
    for (const document of effectiveDocuments) inherited.delete(document.file);
    const takeOriginals = async (version: Protocol.VersionRef): Protocol.AsyncResult<null> => {
      for (const file of [...inherited].sort(compareText)) {
        const sha256 = hashes.get(file);
        if (sha256 === undefined) return failure("SOURCE_MISSING", "Inherited specification is missing from the version index", { file });
        const projectPath = (version.kind === "baseline" ? "project-docs/docs/" : "project-docs/versions/" + version.id + "/") + file;
        const state = await observeFile(capture, projectPath); if (!state.ok) return state;
        if (state.data.state !== "loaded" || state.data.sha256 !== sha256) continue;
        effectiveDocuments.push({ projectPath, file, state: state.data });
        inheritedVersions.set(projectPath, version); inherited.delete(file);
      }
      return success(null);
    };
    const baseline = await takeOriginals({ kind: "baseline" }); if (!baseline.ok) return baseline;
    const visited = new Set<string>([input.version.id]);
    let previous = basedOn;
    while (inherited.size > 0 && previous !== null && previous !== undefined) {
      if (visited.has(previous)) return failure("SOURCE_INVALID", "Version inheritance contains a cycle", { file: layout.indexPath });
      visited.add(previous);
      const found = await takeOriginals({ kind: "version", id: previous }); if (!found.ok) return found;
      if (inherited.size === 0) break;
      const metadata = await readVersionIdentitySource(capture.project, previous); if (!metadata.ok) return metadata;
      previous = metadata.data.identity.basedOn;
    }
    if (inherited.size > 0) return failure("SOURCE_MISSING", "Inherited specification has no matching original version file", { file: [...inherited][0]! });
  }
  const documents = indexedDocuments === undefined ? parseCapturedDocuments(effectiveDocuments, input.version) : success(indexedDocuments);
  if (!documents.ok) return documents;
  if (graphState.data.state === "absent" && delta === undefined && documents.data.length !== 0) {
    return failure("SOURCE_MISSING", "Required specification graph source is missing", { file: layout.graphPath });
  }
  const chunks = chunksFromNewGraph(documents.data, graph.data.nodes);
  if (!chunks.ok) return chunks;

  const active = finalizeSnapshot({
    ...(graph.data.graphSchema === undefined ? {} : { graphSchema: graph.data.graphSchema }),
    profile: "spec-evolution/1",
    project: capture.project,
    version: input.version,
    ...(projection === undefined ? {} : { projection }),
    chunks: chunks.data,
    edges: graph.data.edges,
    documents: documents.data.map((document) => document.parsed.document),
    artifacts: graph.data.artifacts,
    testCoverage: graph.data.testCoverage,
    ...(input.migration === null ? {} : { migration: input.migration }),
    interfaceExports: graph.data.interfaceExports,
    dependencyUses: graph.data.dependencyUses,
    retiring: [],
  });
  if (!active.ok) return active;
  const retiring = await parseRetiringEnvelope(retiringState.data, layout.retiringPath, capture, {
    version: input.version,
    basedOn,
    migration: active.data.migration,
    async readChangeSource(revision) {
      if (input.version.kind !== "version") return failure("SOURCE_MISSING", "Retirement source has no working version", { file: layout.retiringPath });
      const { readVersionChangeSource } = await import("../versioning/version-manager.js");
      return readVersionChangeSource({ project: capture.project, version: input.version.id, revision, current: active.data,
        ...(delta === undefined ? {} : { history: delta.history.history }) });
    },
  });
  if (!retiring.ok) return retiring;
  const { revision: _activeRevision, ...activeBody } = active.data;
  const semantic = finalizeSnapshot({ ...activeBody, retiring: retiring.data.slices,
    ...(retiring.data.continuation === undefined ? {} : { continuation: retiring.data.continuation }),
  });
  if (!semantic.ok) return semantic;

  let history: Specs.ChangeHistory | null = null;
  let historyState: StableFileState | null = null;
  if (layout.version.kind === "version" && layout.historyPath !== null) {
    const capturedHistory = delta === undefined
      ? await readCurrentSnapshotHistory(capture, layout.version.id, layout.historyPath)
      : success(delta.history);
    if (!capturedHistory.ok) return capturedHistory;
    historyState = capturedHistory.data.state;
    history = capturedHistory.data.history;
  }
  const continuationHistory = verifyContinuationHistory(semantic.data, history, layout.historyPath ?? layout.retiringPath);
  if (!continuationHistory.ok) return continuationHistory;
  if (delta !== undefined && semantic.data.migration === undefined && layout.historyPath !== null) {
    const bound = verifyDeltaHistoryRevision(history, semantic.data.revision, layout.historyPath);
    if (!bound.ok) return bound;
  }

  const entries: Specs.StorageEntry[] = [
    ...documents.data.map((document) => rawEntry(
      document.projectPath,
      { role: "document", version: inheritedVersions.get(document.projectPath) ?? input.version, file: document.file },
      document.state,
    )),
    ...capturedRoot.data.auxiliaries.map((auxiliary) => rawEntry(
      auxiliary.projectPath,
      { role: "auxiliary", version: input.version, file: auxiliary.file },
      auxiliary.state,
    )),
    rawEntry(layout.graphPath, { role: "graph", version: input.version, file: null }, graphState.data),
    rawEntry(layout.indexPath, { role: "index", version: input.version, file: null }, indexState.data),
    rawEntry(layout.retiringPath, { role: "retiring", version: input.version, file: null }, retiringState.data),
    rawEntry(PROFILE_PATH, { role: "profile", version: null, file: null }, input.profileFile),
    ...input.legacySourceEntries,
  ];
  const capturedPaths = new Set(entries.map(({ path }) => path));
  for (const { document, originPath, originVersion, state } of input.migrationOriginals) {
    if (capturedPaths.has(originPath)) continue;
    entries.push(rawEntry(originPath, { role: "document", version: originVersion, file: document.file }, state));
    capturedPaths.add(originPath);
  }
  if (layout.historyPath !== null && historyState !== null) {
    entries.push(rawEntry(
      layout.historyPath,
      { role: "history", version: input.version, file: null },
      historyState,
    ));
  }
  if (layout.migrationPath !== null) {
    if (input.migrationFile === null) {
      return failure("SOURCE_MISSING", `migration layout has no captured entry: ${layout.migrationPath}`, {
        file: layout.migrationPath,
      });
    }
    entries.push(rawEntry(
      layout.migrationPath,
      { role: "migration", version: input.version, file: null },
      input.migrationFile,
    ));
  }

  for (const auxiliary of semantic.data.migration?.auxiliaryFiles ?? []) {
    if (!isCanonicalProjectPath(auxiliary.path)) {
      return failure("INVALID_PATH", `migration auxiliary path is not canonical: ${auxiliary.path}`, {
        file: auxiliary.path,
      });
    }
    const existing = entries.find((entry) => entry.path === auxiliary.path);
    if (existing !== undefined) {
      if (
        existing.key.role !== "auxiliary" || existing.state !== "loaded" ||
        existing.sha256 !== auxiliary.sha256
      ) {
        return failure("MIGRATION_STALE", `migration auxiliary source conflicts with captured storage: ${auxiliary.path}`, {
          file: auxiliary.path,
        });
      }
      continue;
    }
    const state = await observeFile(capture, auxiliary.path);
    if (!state.ok) return state;
    if (state.data.state !== "loaded") {
      return failure("SOURCE_MISSING", `migration auxiliary source is missing: ${auxiliary.path}`, {
        file: auxiliary.path,
      });
    }
    if (state.data.sha256 !== auxiliary.sha256) {
      return failure("MIGRATION_STALE", `migration auxiliary source changed: ${auxiliary.path}`, {
        file: auxiliary.path,
      });
    }
    entries.push(rawEntry(
      auxiliary.path,
      { role: "auxiliary", version: null, file: auxiliary.path },
      state.data,
    ));
  }

  const capturedStorage: Omit<Specs.StorageSnapshot, "fingerprint"> = {
    protocol: "spec-storage/1",
    project: capture.project,
    ...(projection === undefined ? {} : { projection }),
    ...(delta === undefined ? {} : { deltaBase: delta.deltaBase }),
    layout: { view: layout, profilePath: PROFILE_PATH },
    completeRoots: [{
      version: input.version,
      role: "document",
      root: layout.documentsRoot,
      filePaths: [...capturedRoot.data.filePaths].sort(compareText),
    }],
    entries: [...entries].sort((left, right) => compareText(left.path, right.path)),
  };
  const storageBeforeFailure = (reason: Protocol.Failure): Protocol.Failure => {
    const original = finalizeStorage(capturedStorage);
    return original.ok ? reason : original;
  };
  let policy: Specs.ValidationPolicy;
  try {
    const configuration = await readConfiguration({
      project: capture.project,
      profile: "spec-evolution/1",
    });
    if (!configuration.ok) return storageBeforeFailure(configuration);
    policy = policyFromConfiguration(configuration.data);
  } catch (error) {
    const original = finalizeStorage(capturedStorage);
    if (!original.ok) return original;
    throw error;
  }
  const capturedInput = {
    semantic: semantic.data,
    storage: capturedStorage,
    policy,
    profileState: input.profileState,
    history,
  };
  const finalized = input.includeMutation
    ? finalizeCapturedMutation(capturedInput)
    : validateCapturedSemanticStorage(capturedInput);
  if (!finalized.ok) {
    if (!documentRootMissing) return finalized;
    // Preserve the original error order: only materialization failures were
    // translated to a missing-root error, never storage or mutation damage.
    const originalStorage = finalizeStorage(capturedStorage);
    if (!originalStorage.ok) return originalStorage;
    const originalMutation = finalizeMutation({ semantic: semantic.data, storage: originalStorage.data,
      policy, profileState: input.profileState, history });
    return originalMutation.ok ? missingRootFailure() : originalMutation;
  }
  const consistency = "snapshot" in finalized.data
    ? {
        revision: finalized.data.snapshot.revision,
        hasChanges: finalized.data.materialization.writes.changes.length !== 0,
        storageIsMaterialized:
          finalized.data.materialization.writes.changes.length === 0 &&
          finalized.data.materialization.storage.fingerprint === finalized.data.snapshot.storage.fingerprint,
      }
    : finalized.data;
  const initializationPrestate = history === null && isExplicitEmptySnapshot(semantic.data);
  const storageIsMaterialized = consistency.storageIsMaterialized;
  if (
    (!initializationPrestate && consistency.hasChanges) ||
    (!consistency.hasChanges && !storageIsMaterialized)
  ) {
    return failure(
      "SOURCE_INVALID",
      "captured spec-evolution/1 storage is not a no-op materialization of its semantic snapshot",
      { field: "storage" },
    );
  }
  const versionMetaMatches = isPreparedVersionMeta(input.versionMeta, consistency.revision);
  const missingRootIsLogicalEmpty = documentRootMissing &&
    input.version.kind === "version" &&
    versionMetaMatches &&
    hasPreparedOpeningSources(input) &&
    graphState.data.state === "loaded" &&
    indexState.data.state === "loaded" &&
    retiringState.data.state === "loaded" &&
    historyState?.state === "absent" &&
    history === null &&
    isEmptyActiveView(semantic.data) &&
    storageIsMaterialized;
  if (delta === undefined && documentRootMissing && !missingRootIsLogicalEmpty && inheritedVersions.size === 0) {
    return missingRootFailure();
  }
  return success("snapshot" in finalized.data ? finalized.data.snapshot : semantic.data);
}

function emptyLegacyGraph(): SpecGraph {
  return { version: 1, updated: null, specs: [], edges: [] };
}

function emptyBaselineIndex(): BaselineIndex {
  return { version: 1, scope: "global", updated: null, chunks: [] };
}

function parseLegacyGraph(
  state: StableFileState,
  file: string,
): Protocol.Result<SpecGraph> {
  if (state.state === "absent") return success(emptyLegacyGraph());
  const decoded = decodeRecordState(state, "yaml", file);
  return decoded.ok
    ? schemaResult(SpecGraphSchema, decoded.data, file, "GRAPH_UNREADABLE")
    : failure("GRAPH_UNREADABLE", decoded.error, { file });
}

function parseLegacyBaselineIndex(
  state: StableFileState,
  file: string,
): Protocol.Result<BaselineIndex> {
  if (state.state === "absent") return success(emptyBaselineIndex());
  const decoded = decodeRecordState(state, "yaml", file);
  return decoded.ok
    ? schemaResult(BaselineIndexSchema, decoded.data, file)
    : decoded;
}

function parseLegacyVersionIndex(
  state: StableFileState,
  file: string,
): Protocol.Result<VersionIndex | null> {
  if (state.state === "absent") return success(null);
  const decoded = decodeRecordState(state, "yaml", file);
  return decoded.ok
    ? schemaResult(VersionIndexSchema, decoded.data, file)
    : decoded;
}

function parseLegacyUri(uri: string): { version: string; chunkId: string } | null {
  const parts = uri.split(":");
  return parts.length >= 4 && parts[0] === "spec"
    ? { version: parts[2] ?? "", chunkId: parts.slice(3).join(":") }
    : null;
}

function legacyChunkOfUri(
  uri: string,
  known: ReadonlyMap<string, Protocol.ChunkId>,
): Protocol.ChunkId | null {
  return known.get(uri) ?? parseLegacyUri(uri)?.chunkId ?? null;
}

function normalizeLegacyType(spec: LegacySpec): string {
  if (["prd", "fsd", "tdd", "other"].includes(spec.type)) return spec.type;
  const first = spec.file.replace(/\\/g, "/").split("/", 1)[0]?.toLowerCase();
  if (first === "prd" || first === "fsd" || first === "tdd") return first;
  if (spec.chunk_id.startsWith("[PRD]-")) return "prd";
  if (spec.chunk_id.startsWith("[FSD]-")) return "fsd";
  if (spec.chunk_id.startsWith("[TDD]-")) return "tdd";
  return "other";
}

function buildLegacyCombinedView(
  baseline: SpecGraph,
  versionGraph: SpecGraph | null,
  baselineIndex: BaselineIndex,
  versionIndex: VersionIndex | null,
): Protocol.Result<LegacyCombinedView> {
  const overrides = new Map<Protocol.ChunkId, Protocol.ChunkId>();
  if (versionGraph !== null && versionIndex !== null) {
    const versionIds = new Set(versionGraph.specs.map((spec) => spec.chunk_id));
    for (const entry of versionIndex.chunks) {
      if (
        entry.action === "modify" && entry.overrides !== null && entry.overrides !== entry.id &&
        versionIds.has(entry.id)
      ) {
        overrides.set(entry.overrides, entry.id);
      }
    }
  }

  const baselineSummary = new Map<Protocol.ChunkId, string | null>();
  for (const entry of baselineIndex.chunks) baselineSummary.set(entry.id, entry.summary ?? null);
  const versionSummary = new Map<Protocol.ChunkId, string | null>();
  for (const entry of versionIndex?.chunks ?? []) versionSummary.set(entry.id, entry.summary ?? null);

  const nodes = new Map<Protocol.ChunkId, LegacyViewNode>();
  const place = (spec: LegacySpec, versionSide: boolean): void => {
    nodes.set(spec.chunk_id, {
      chunkId: spec.chunk_id,
      file: spec.file,
      type: normalizeLegacyType(spec),
      summary: versionSide
        ? (versionSummary.get(spec.chunk_id) ?? baselineSummary.get(spec.chunk_id) ?? null)
        : (baselineSummary.get(spec.chunk_id) ?? null),
    });
  };
  for (const spec of baseline.specs) {
    if (!overrides.has(spec.chunk_id)) place(spec, false);
  }
  for (const spec of versionGraph?.specs ?? []) place(spec, true);

  const known = new Map<string, Protocol.ChunkId>();
  for (const graph of [baseline, ...(versionGraph === null ? [] : [versionGraph])]) {
    for (const spec of graph.specs) known.set(spec.uri, spec.chunk_id);
  }
  const endpoint = (uri: string): Protocol.ChunkId | null => {
    const chunk = legacyChunkOfUri(uri, known);
    return chunk === null ? null : (overrides.get(chunk) ?? chunk);
  };

  const ownedRoots = new Set(
    (versionGraph?.specs ?? [])
      .filter((spec) => normalizeLegacyType(spec) === "fsd" && !spec.chunk_id.includes(":"))
      .map((spec) => spec.chunk_id),
  );
  const allNodes = new Map<Protocol.ChunkId, LegacySpec>();
  for (const spec of [...baseline.specs, ...(versionGraph?.specs ?? [])]) {
    allNodes.set(spec.chunk_id, spec);
  }
  const versionNodes = new Map(
    (versionGraph?.specs ?? []).map((spec) => [spec.chunk_id, spec] as const),
  );
  const markedFiles = new Set(
    (versionGraph?.specs ?? [])
      .filter((spec) => normalizeLegacyType(spec) === "fsd" &&
        Object.hasOwn(spec.metadata, "fsd_declaration_overrides"))
      .map((spec) => spec.file),
  );
  const baselineEdgeOverridden = (
    edge: SpecGraph["edges"][number],
    src: Protocol.ChunkId,
    dst: Protocol.ChunkId,
  ): boolean => {
    const ownerId = edge.rel === "derives" ? dst : src;
    const owner = allNodes.get(ownerId);
    if (owner !== undefined && normalizeLegacyType(owner) === "fsd" && markedFiles.has(owner.file)) {
      if (
        edge.metadata["source"] !== "fsd-declaration" || !ownerId.includes(":") ||
        (edge.rel !== "derives" && edge.rel !== "depends_on")
      ) {
        return false;
      }
      const marker = versionNodes.get(ownerId)?.metadata["fsd_declaration_overrides"];
      return marker !== null && typeof marker === "object" &&
        (marker as Record<string, unknown>)[edge.rel] === true;
    }
    return edge.rel === "depends_on" && src.includes(":") &&
      ownedRoots.has(src.split(":", 1)[0] ?? "");
  };

  const edges: Specs.Edge[] = [];
  const seen = new Set<string>();
  const collect = (graph: SpecGraph, fromBaseline: boolean): Protocol.Failure | null => {
    for (const edge of graph.edges) {
      const src = endpoint(edge.src);
      const dst = endpoint(edge.dst);
      if (src === null || dst === null || !nodes.has(src) || !nodes.has(dst)) continue;
      if (fromBaseline && baselineEdgeOverridden(edge, src, dst)) continue;
      if (!(RELATIONS as readonly string[]).includes(edge.rel)) {
        return failure<never>("GRAPH_UNREADABLE", `legacy graph contains unsupported relation ${edge.rel}`) as Protocol.Failure;
      }
      const rel = edge.rel as Protocol.Relation;
      const key = `${src}\t${dst}\t${rel}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ src, dst, rel });
    }
    return null;
  };
  const baselineProblem = collect(baseline, versionGraph !== null);
  if (baselineProblem !== null) return baselineProblem;
  if (versionGraph !== null) {
    const versionProblem = collect(versionGraph, false);
    if (versionProblem !== null) return versionProblem;
  }
  return success({ nodes, edges: sortEdges(edges) });
}

function normalizeLegacySpecFile(value: string): Protocol.Result<Protocol.SpecFile> {
  let normalized = value.replace(/\\/g, "/");
  if (normalized.startsWith("project-docs/docs/")) {
    normalized = normalized.slice("project-docs/docs/".length);
  }
  if (!normalized.endsWith(".md")) normalized = `${normalized}.md`;
  return isCanonicalSpecFile(normalized)
    ? success(normalized)
    : failure("SOURCE_INVALID", `legacy graph contains an invalid document file: ${value}`, {
        file: value,
      });
}

function legacyTargetFile(content: string): string | null {
  const match = /```yaml\s*\ntarget_file:\s*([^ \t\r\n]+)/.exec(content);
  if (match?.[1] === undefined) return null;
  return match[1].replace(/\\/g, "/");
}

function legacyRootId(
  file: Protocol.SpecFile,
  ids: readonly Protocol.ChunkId[],
): Protocol.Result<Protocol.ChunkId> {
  const expected = path.posix.basename(file, ".md");
  if (ids.includes(expected)) return success(expected);
  const roots = ids.filter((id) => !id.includes(":"));
  return roots.length === 1
    ? success(roots[0]!)
    : failure("SOURCE_INVALID", `legacy document ${file} has no unique root identity`, { file });
}

function assembleLegacySemantic(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  view: LegacyCombinedView,
  baselineDocuments: readonly CapturedDocument[],
  versionDocuments: readonly CapturedDocument[],
  baselineGraph: SpecGraph,
  preferVersionDocuments: boolean,
): Protocol.Result<Specs.Snapshot> {
  const baselineByFile = new Map(baselineDocuments.map((document) => [document.file, document]));
  const versionByFile = new Map(versionDocuments.map((document) => [document.file, document]));
  const baselineNodeFile = new Map(
    baselineGraph.specs.map((spec) => [spec.chunk_id, spec.file] as const),
  );

  const selected = new Map<Protocol.SpecFile, CapturedDocument>();
  const nodesByFile = new Map<Protocol.SpecFile, LegacyViewNode[]>();
  for (const node of view.nodes.values()) {
    const rawFile = node.file || baselineNodeFile.get(node.chunkId) || "";
    const normalized = normalizeLegacySpecFile(rawFile);
    if (!normalized.ok) return normalized;
    const file = normalized.data;
    const document = version.kind === "version" && preferVersionDocuments
      ? (versionByFile.get(file) ?? baselineByFile.get(file))
      : baselineByFile.get(file);
    if (document === undefined) {
      return failure("SOURCE_MISSING", `legacy graph node ${node.chunkId} has no readable document ${file}`, {
        file,
        chunk: node.chunkId,
      });
    }
    selected.set(file, document);
    const bucket = nodesByFile.get(file);
    if (bucket === undefined) nodesByFile.set(file, [node]);
    else bucket.push(node);
  }

  const parsed = parseCapturedDocuments([...selected.values()], version);
  if (!parsed.ok) return parsed;
  const parsedByFile = new Map(parsed.data.map((document) => [document.file, document]));
  const chunks: Specs.Chunk[] = [];
  const artifacts: Specs.ArtifactBinding[] = [];
  for (const [file, fileNodes] of nodesByFile) {
    const document = parsedByFile.get(file);
    if (document === undefined) {
      return failure("SOURCE_MISSING", `selected legacy document vanished: ${file}`, { file });
    }
    const activeIds = fileNodes.map((node) => node.chunkId);
    const root = legacyRootId(file, activeIds);
    if (!root.ok) return root;
    const parsedChunks = new Map(document.parsed.chunks.map((chunk) => [chunk.id, chunk] as const));
    for (const node of fileNodes) {
      const parsedChunk = parsedChunks.get(node.chunkId);
      if (parsedChunk === undefined) {
        return failure("SOURCE_MISSING", `legacy graph node ${node.chunkId} is missing from ${file}`, {
          file,
          chunk: node.chunkId,
        });
      }
      const layer = chunkLayer(file);
      if (layer === null || (node.type !== "other" && node.type !== layer)) {
        return failure("SOURCE_INVALID", `legacy graph node ${node.chunkId} type does not match ${file}`, {
          file,
          chunk: node.chunkId,
        });
      }
      const role: Specs.Chunk["role"] = node.chunkId === root.data
        ? "root"
        : node.chunkId.endsWith(":TEST") ? "test" : "responsibility";
      const chunk: Specs.Chunk = {
        id: parsedChunk.id,
        file,
        layer,
        title: parsedChunk.title,
        content: parsedChunk.content,
        source: parsedChunk.source,
        summary: parsedChunk.summary ?? node.summary,
        startLine: parsedChunk.startLine,
        containingChunk: role === "root" ? null : root.data,
        role,
      };
      chunks.push(chunk);
      if (layer === "tdd") {
        const target = legacyTargetFile(parsedChunk.content);
        if (target !== null) {
          if (!isCanonicalProjectPath(target)) {
            return failure("INVALID_PATH", `legacy target_file is not canonical: ${target}`, {
              file,
              chunk: node.chunkId,
            });
          }
          artifacts.push({ tdd: file, owner: node.chunkId, target });
        }
      }
    }
  }

  return finalizeSnapshot({
    profile: "legacy-v019",
    project,
    version,
    chunks,
    edges: view.edges,
    documents: parsed.data.map((document) => document.parsed.document),
    artifacts,
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  });
}

async function readLegacyView(
  capture: Capture,
  input: {
    version: Protocol.VersionRef;
    profileFile: StableFileState;
    includeMutation: boolean;
  },
): Protocol.AsyncResult<Specs.Snapshot | Specs.MutationSnapshot> {
  const baselineLayout = layoutFor({ kind: "baseline" }, false);
  const selectedLayout = layoutFor(input.version, false);
  const baselineDocuments = await observeDocumentRoot(
    capture,
    baselineLayout.documentsRoot,
    { kind: "baseline" },
    true,
  );
  if (!baselineDocuments.ok) return baselineDocuments;
  const versionDocuments = input.version.kind === "version"
    ? await observeDocumentRoot(
        capture,
        selectedLayout.documentsRoot,
        input.version,
        false,
      )
    : success<CapturedDocumentRoot>({ documents: [], auxiliaries: [], filePaths: [] });
  if (!versionDocuments.ok) return versionDocuments;

  const baselineGraphState = await observeFile(capture, baselineLayout.graphPath);
  if (!baselineGraphState.ok) return baselineGraphState;
  const baselineIndexState = await observeFile(capture, baselineLayout.indexPath);
  if (!baselineIndexState.ok) return baselineIndexState;
  const selectedGraphState = input.version.kind === "version"
    ? await observeFile(capture, selectedLayout.graphPath)
    : success(baselineGraphState.data);
  if (!selectedGraphState.ok) return selectedGraphState;
  const selectedIndexState = input.version.kind === "version"
    ? await observeFile(capture, selectedLayout.indexPath)
    : success(baselineIndexState.data);
  if (!selectedIndexState.ok) return selectedIndexState;

  const baselineGraph = parseLegacyGraph(baselineGraphState.data, baselineLayout.graphPath);
  if (!baselineGraph.ok) return baselineGraph;
  const baselineIndex = parseLegacyBaselineIndex(baselineIndexState.data, baselineLayout.indexPath);
  if (!baselineIndex.ok) return baselineIndex;
  let versionGraph: SpecGraph | null = null;
  let versionIndex: VersionIndex | null = null;
  if (input.version.kind === "version" && selectedGraphState.data.state === "loaded") {
    const parsedGraph = parseLegacyGraph(selectedGraphState.data, selectedLayout.graphPath);
    if (!parsedGraph.ok) return parsedGraph;
    versionGraph = parsedGraph.data;
    const parsedIndex = parseLegacyVersionIndex(selectedIndexState.data, selectedLayout.indexPath);
    if (!parsedIndex.ok) return parsedIndex;
    versionIndex = parsedIndex.data;
    if (versionIndex !== null && versionIndex.version_name !== input.version.id) {
      return failure("SOURCE_INVALID", `version index identity mismatch for ${input.version.id}`, {
        file: selectedLayout.indexPath,
        field: "version_name",
      });
    }
  }
  const view = buildLegacyCombinedView(
    baselineGraph.data,
    versionGraph,
    baselineIndex.data,
    versionIndex,
  );
  if (!view.ok) return view;
  const semantic = assembleLegacySemantic(
    capture.project,
    input.version,
    view.data,
    baselineDocuments.data.documents,
    versionDocuments.data.documents,
    baselineGraph.data,
    versionGraph !== null,
  );
  if (!semantic.ok) return semantic;
  if (!input.includeMutation) return semantic;

  const entries: Specs.StorageEntry[] = [
    ...baselineDocuments.data.documents.map((document) => rawEntry(
      document.projectPath,
      { role: "document", version: { kind: "baseline" }, file: document.file },
      document.state,
    )),
    ...baselineDocuments.data.auxiliaries.map((auxiliary) => rawEntry(
      auxiliary.projectPath,
      { role: "auxiliary", version: { kind: "baseline" }, file: auxiliary.file },
      auxiliary.state,
    )),
    rawEntry(
      baselineLayout.graphPath,
      { role: "graph", version: { kind: "baseline" }, file: null },
      baselineGraphState.data,
    ),
    rawEntry(
      baselineLayout.indexPath,
      { role: "index", version: { kind: "baseline" }, file: null },
      baselineIndexState.data,
    ),
    rawEntry(PROFILE_PATH, { role: "profile", version: null, file: null }, input.profileFile),
  ];
  const completeRoots: Specs.StorageSnapshot["completeRoots"] = [{
    version: { kind: "baseline" },
    role: "document",
    root: baselineLayout.documentsRoot,
    filePaths: baselineDocuments.data.filePaths,
  }];
  if (input.version.kind === "version") {
    entries.push(...versionDocuments.data.documents.map((document) => rawEntry(
      document.projectPath,
      { role: "document", version: input.version, file: document.file },
      document.state,
    )));
    entries.push(...versionDocuments.data.auxiliaries.map((auxiliary) => rawEntry(
      auxiliary.projectPath,
      { role: "auxiliary", version: input.version, file: auxiliary.file },
      auxiliary.state,
    )));
    entries.push(rawEntry(
      selectedLayout.graphPath,
      { role: "graph", version: input.version, file: null },
      selectedGraphState.data,
    ));
    entries.push(rawEntry(
      selectedLayout.indexPath,
      { role: "index", version: input.version, file: null },
      selectedIndexState.data,
    ));
    const observedVersionRoot = capture.directories.get(selectedLayout.documentsRoot);
    if (observedVersionRoot?.exists === true) {
      completeRoots.push({
        version: input.version,
        role: "document",
        root: selectedLayout.documentsRoot,
        filePaths: versionDocuments.data.filePaths,
      });
    }
    if (selectedLayout.historyPath !== null) {
      const historyState = await observeFile(capture, selectedLayout.historyPath);
      if (!historyState.ok) return historyState;
      if (historyState.data.state === "loaded") {
        return failure("SOURCE_INVALID", "legacy view cannot carry spec-evolution change history", {
          file: selectedLayout.historyPath,
        });
      }
      entries.push(rawEntry(
        selectedLayout.historyPath,
        { role: "history", version: input.version, file: null },
        historyState.data,
      ));
    }
  }
  const retiringState = await observeFile(capture, selectedLayout.retiringPath);
  if (!retiringState.ok) return retiringState;
  if (retiringState.data.state === "loaded") {
    return failure("SOURCE_INVALID", "legacy view cannot carry spec-evolution retiring storage", {
      file: selectedLayout.retiringPath,
    });
  }
  entries.push(rawEntry(
    selectedLayout.retiringPath,
    { role: "retiring", version: input.version, file: null },
    retiringState.data,
  ));

  const storage = finalizeStorage({
    protocol: "spec-storage/1",
    project: capture.project,
    layout: { view: selectedLayout, profilePath: PROFILE_PATH },
    completeRoots,
    entries,
  });
  if (!storage.ok) return storage;
  const sourceFingerprint = legacySourceFingerprint(capture.project, selectedLayout, entries);
  if (!sourceFingerprint.ok) return sourceFingerprint;
  const configuration = await readConfiguration({
    project: capture.project,
    profile: "legacy-v019",
  });
  if (!configuration.ok) return configuration;
  return finalizeMutation({
    semantic: semantic.data,
    storage: storage.data,
    policy: policyFromConfiguration(configuration.data),
    profileState: {
      persisted: "legacy-v019",
      view: "legacy-v019",
      sourceFingerprint: sourceFingerprint.data,
      transition: null,
    },
    history: null,
  });
}

function versionMetaPath(version: Protocol.VersionId): Protocol.ProjectPath {
  return `project-docs/.meta/versions/${version}.yaml`;
}

function migrationProbePath(version: Protocol.VersionId): Protocol.ProjectPath {
  return `project-docs/.meta/spec-migration/${version}.json`;
}

async function readSnapshot(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  includeMutation: boolean,
  scope?: Scope,
  graphOnly = false,
  generation?: GenerationReadMode,
  deferScope?: true,
  shareGenerationReads = false,
): Protocol.AsyncResult<SnapshotRead> {
  const skeleton = await requireProjectSkeleton(project);
  if (!skeleton.ok) return skeleton;
  const capture = newCapture(project, shareGenerationReads);
  let versionMeta: VersionMeta | null = null;
  let selectedIdentity: VersionIdentity | null = null;
  if (version.kind === "version") {
    const metaPath = versionMetaPath(version.id);
    const metaState = await observeFile(capture, metaPath);
    if (!metaState.ok) return metaState;
    if (scope !== undefined || graphOnly) {
      const identity = parseVersionIdentity(metaState.data, metaPath, version.id);
      if (!identity.ok) return identity;
      selectedIdentity = identity.data;
    }
    if (selectedIdentity?.storageFormat !== "delta/1") {
      const meta = parseVersionMeta(metaState.data, metaPath, version.id);
      if (!meta.ok) return meta;
      versionMeta = meta.data;
      selectedIdentity = versionIdentity(meta.data);
    }
  }

  const profileFile = await observeFile(capture, PROFILE_PATH);
  if (!profileFile.ok) return profileFile;
  let profile: ProfileEnvelope | null = null;
  if (profileFile.data.state === "loaded") {
    const parsedProfile = parseProfile(profileFile.data);
    if (!parsedProfile.ok) return parsedProfile;
    if (scope !== undefined && !Buffer.from(profileFile.data.bytes).equals(Buffer.from(historyProjectionJson(parsedProfile.data) + "\n", "utf8"))) {
      return failure("SOURCE_INVALID", "Profile metadata is not encoded with the canonical storage codec", { file: PROFILE_PATH });
    }
    profile = parsedProfile.data;
  }

  let migrationFile: StableFileState | null = null;
  let migration: MigrationStorageState | null = null;
  let migrationSourceReferences: MigrationSourceReference[] | undefined;
  let migrationReferenceChunks: MigrationPrdSource[] | undefined;
  let migrationOriginals: CapturedMigrationOriginal[] = [];
  let migrationPrdBindings: MigrationPrdBinding[] | undefined;
  if (version.kind === "version") {
    const probePath = migrationProbePath(version.id);
    const probed = await observeFile(capture, probePath);
    if (!probed.ok) return probed;
    migrationFile = probed.data;
    const parsedMigration = await parseMigrationEnvelope(capture, version, probed.data, probePath, selectedIdentity ?? undefined,
      (generation !== undefined && generation !== "scope") || graphOnly ? new Set() : undefined,
      generation !== undefined && generation !== "scope");
    if (!parsedMigration.ok) return parsedMigration;
    if (parsedMigration.data !== null) {
      const validatedMigration = validateMigrationState(project, version, parsedMigration.data.migration, probePath);
      if (!validatedMigration.ok) return validatedMigration;
      migration = validatedMigration.data;
      migrationSourceReferences = parsedMigration.data.references;
      migrationReferenceChunks = parsedMigration.data.referenceChunks;
      migrationOriginals = parsedMigration.data.originals ?? [];
      migrationPrdBindings = parsedMigration.data.prdBindings;
    }
  }

  const newView = profile !== null || migration !== null;
  if (!newView && selectedIdentity?.storageFormat === "delta/1") {
    return failure("SOURCE_MISSING", "Delta specification storage requires its persisted project profile", { file: PROFILE_PATH });
  }
  let result: Protocol.Result<SnapshotRead>;
  if (newView) {
    let profileState: Specs.ProfileState;
    const legacySourceEntries: Specs.StorageEntry[] = [];
    if (profile !== null) {
      if (profileFile.data.state !== "loaded") {
        return failure("SOURCE_INVALID", "loaded profile state was lost during decoding", {
          file: PROFILE_PATH,
        });
      }
      if (migration !== null && selectedIdentity?.merged === true && migration.sourceGraphSchema === undefined &&
          migration.sourceProfile !== "spec-evolution/1") {
        // The selected history retains its migration source profile. Capture
        // the actual current profile bytes without treating today's baseline
        // as the legacy source that this version already migrated.
        profileState = {
          persisted: "legacy-v019",
          view: "spec-evolution/1",
          sourceFingerprint: profileFile.data.sha256,
          transition: {
            from: "legacy-v019",
            to: "spec-evolution/1",
            migrationRevision: migration.baselineFingerprint,
          },
        };
      } else {
        profileState = {
          persisted: "spec-evolution/1",
          view: "spec-evolution/1",
          sourceFingerprint: profileFile.data.sha256,
          transition: null,
        };
      }
    } else {
      if (version.kind !== "version" || migration === null) {
        return failure("MIGRATION_REQUIRED", "a profile-less new view requires an explicit migration version");
      }
      if (migration.sourceGraphSchema !== undefined || migration.sourceProfile === "spec-evolution/1") {
        return failure("SOURCE_MISSING", "A Node graph conversion requires its persisted project profile", { file: PROFILE_PATH });
      }
      if (
        typeof migration.baselineFingerprint !== "string" ||
        !SHA256_PATTERN.test(migration.baselineFingerprint)
      ) {
        return failure("SOURCE_INVALID", "migration baselineFingerprint is invalid", {
          file: migrationProbePath(version.id),
          field: "state.baselineFingerprint",
        });
      }
      const baselineLayout = layoutFor({ kind: "baseline" }, false);
      const baselineGraph = await observeFile(capture, baselineLayout.graphPath);
      if (!baselineGraph.ok) return baselineGraph;
      const baselineIndex = await observeFile(capture, baselineLayout.indexPath);
      if (!baselineIndex.ok) return baselineIndex;
      const verifiedGraph = parseLegacyGraph(baselineGraph.data, baselineLayout.graphPath);
      if (!verifiedGraph.ok) return verifiedGraph;
      const verifiedIndex = parseLegacyBaselineIndex(baselineIndex.data, baselineLayout.indexPath);
      if (!verifiedIndex.ok) return verifiedIndex;
      legacySourceEntries.push(
        rawEntry(
          baselineLayout.graphPath,
          { role: "graph", version: { kind: "baseline" }, file: null },
          baselineGraph.data,
        ),
        rawEntry(
          baselineLayout.indexPath,
          { role: "index", version: { kind: "baseline" }, file: null },
          baselineIndex.data,
        ),
      );
      const sourceFingerprint = legacySourceFingerprint(
        project,
        layoutFor(version, true),
        legacySourceEntries,
      );
      if (!sourceFingerprint.ok) return sourceFingerprint;
      profileState = {
        persisted: "legacy-v019",
        view: "spec-evolution/1",
        sourceFingerprint: sourceFingerprint.data,
        transition: {
          from: "legacy-v019",
          to: "spec-evolution/1",
          migrationRevision: migration.baselineFingerprint,
        },
      };
    }
    // A standalone selection can reuse the verified parent sources within its own capture.
    const viewCapture = capture.generation === undefined && generation === "selected" &&
        selectedIdentity?.storageFormat === "delta/1" && migration === null
      ? { ...capture, generation: newGenerationCapture() }
      : capture;
    result = await readNewView(viewCapture, {
      version,
      versionMeta,
      versionIdentity: selectedIdentity,
      graphOnly,
      profileState,
      migration,
      profileFile: profileFile.data,
      migrationFile,
      legacySourceEntries,
      migrationOriginals,
      includeMutation,
      ...(migrationSourceReferences === undefined ? {} : { migrationSourceReferences }),
      ...(migrationReferenceChunks === undefined ? {} : { migrationReferenceChunks }),
      ...(migrationPrdBindings === undefined ? {} : { migrationPrdBindings }),
      ...(scope === undefined ? {} : { scope }),
      ...(generation === undefined ? {} : { generation }),
      ...(deferScope === undefined ? {} : { deferScope }),
    });
  } else {
    if (scope !== undefined) return failure("MIGRATION_REQUIRED", "Indexed reads require spec-evolution storage", { file: PROFILE_PATH });
    result = await readLegacyView(capture, {
      version,
      profileFile: profileFile.data,
      includeMutation,
    });
  }
  return result;
}

function readScope(value: unknown, field: "scope" | "selection"): Protocol.Result<Scope> {
  const idsField = field === "scope" ? "ids" : "chunks";
  const record = plainRecord(value);
  const fields = [idsField, "files"];
  if (field === "selection" && record !== null && Object.hasOwn(record, "migrationPrdChunks")) fields.push("migrationPrdChunks");
  if (record === null || !hasExactKeys(record, fields)) {
    return failure("USAGE_ERROR", field + " requires " + idsField + " and files arrays", { field });
  }
  const ids = plainArray(record[idsField]);
  const files = plainArray(record.files);
  if (ids === null || ids.some((id) => typeof id !== "string" || !isLegalChunkId(id))) {
    const path = field + "." + idsField;
    return failure("USAGE_ERROR", path + " must contain valid chunk IDs", { field: path });
  }
  if (files === null || files.some((file) => typeof file !== "string" || !isCanonicalSpecFile(file))) {
    const path = field + ".files";
    return failure("USAGE_ERROR", path + " must contain canonical specification paths", { field: path });
  }
  return success({ ids: [...new Set(ids as string[])].sort(compareText), files: [...new Set(files as string[])].sort(compareText) });
}

function readApiInput(
  input: unknown,
  expectedField: "expectedSemanticRevision" | "expectedMutationRevision",
): Protocol.Result<{
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  expected: Protocol.Sha256 | undefined;
  scope?: Scope;
  selection?: GenerationReadSelection;
  finalConfirmation?: true;
}> {
  const record = plainRecord(input);
  const allowed = ["project", "version", expectedField];
  if (expectedField === "expectedMutationRevision") allowed.push("scope", "selection", "finalConfirmation");
  if (
    record === null || !Object.hasOwn(record, "project") || !Object.hasOwn(record, "version") ||
    Object.keys(record).some((key) => !allowed.includes(key))
  ) {
    return failure("USAGE_ERROR", `input requires project and version with optional ${expectedField}`, {
      field: "input",
    });
  }
  const project = canonicalProject(record.project);
  if (!project.ok) return project;
  const version = canonicalVersion(record.version);
  if (!version.ok) return version;
  const expected = record[expectedField];
  if (expected !== undefined && (typeof expected !== "string" || !SHA256_PATTERN.test(expected))) {
    return failure("USAGE_ERROR", `${expectedField} must be a lowercase SHA-256 digest`, {
      field: expectedField,
    });
  }
  const base = { project: project.data, version: version.data, expected: expected as string | undefined };
  const finalConfirmation = Object.hasOwn(record, "finalConfirmation");
  if (finalConfirmation && (record.finalConfirmation !== true || version.data.kind !== "version" || !Object.hasOwn(record, "selection"))) {
    return failure("USAGE_ERROR", "finalConfirmation requires a working version and an empty selection", { field: "finalConfirmation" });
  }
  if (Object.hasOwn(record, "selection")) {
    if (Object.hasOwn(record, "scope")) {
      return failure("USAGE_ERROR", "scope and selection are mutually exclusive", { field: "input" });
    }
    const selection = readScope(record.selection, "selection");
    if (!selection.ok) return selection;
    const value = plainRecord(record.selection)!;
    const migrationPrdChunks = Object.hasOwn(value, "migrationPrdChunks") ? plainArray(value.migrationPrdChunks) : [];
    if (migrationPrdChunks === null || migrationPrdChunks.some((id) => typeof id !== "string" || !isLegalChunkId(id))) {
      return failure("USAGE_ERROR", "selection.migrationPrdChunks must contain valid chunk IDs", { field: "selection.migrationPrdChunks" });
    }
    if (finalConfirmation && (selection.data.files.length !== 0 || selection.data.ids.length !== 0 || migrationPrdChunks.length !== 0)) {
      return failure("USAGE_ERROR", "finalConfirmation requires a working version and an empty selection", { field: "finalConfirmation" });
    }
    return success({ ...base, ...(finalConfirmation ? { finalConfirmation: true as const } : {}), selection: {
      files: selection.data.files,
      chunks: selection.data.ids,
      ...(migrationPrdChunks.length === 0 ? {} : { migrationPrdChunks: [...new Set(migrationPrdChunks as string[])].sort(compareText) }),
    } });
  }
  if (!Object.hasOwn(record, "scope")) return success(base);
  const scope = readScope(record.scope, "scope");
  return scope.ok ? success({ ...base, scope: scope.data }) : scope;
}

interface SpecRoutingFact {
  version: Protocol.VersionRef;
  persistedProfile: "spec-evolution/1" | null;
  migration: { version: Protocol.VersionRef; baselineFingerprint: Protocol.Sha256 } | null;
  sourceFingerprint: Protocol.Sha256;
}

/** A bounded routing observation; it neither validates a legacy view nor grants an effect. */
async function readSpecRouting(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
): Protocol.AsyncResult<SpecRoutingFact> {
  const skeleton = await requireProjectSkeleton(project);
  if (!skeleton.ok) return skeleton;
  const capture = newCapture(project);
  const profileState = await observeFile(capture, PROFILE_PATH);
  if (!profileState.ok) return profileState;
  let persistedProfile: SpecRoutingFact["persistedProfile"] = null;
  if (profileState.data.state === "loaded") {
    const parsed = parseProfile(profileState.data);
    if (!parsed.ok) return parsed;
    persistedProfile = parsed.data.profile;
  }
  let migration: SpecRoutingFact["migration"] = null;
  if (version.kind === "version") {
    const file = migrationProbePath(version.id);
    const state = await observeFile(capture, file);
    if (!state.ok) return state;
    const parsed = await parseMigrationEnvelope(capture, version, state.data, file, undefined, new Set());
    if (!parsed.ok) return parsed;
    if (parsed.data !== null) {
      const validated = validateMigrationState(project, version, parsed.data.migration, file);
      if (!validated.ok) return validated;
      migration = { version: { ...version }, baselineFingerprint: validated.data.baselineFingerprint };
    }
  }
  if (persistedProfile === null && migration === null) {
    // These are fixed new-layout files, not directory-presence guesses. Legacy
    // graph/index/metadata bytes remain opaque unless their safe parsed record
    // explicitly names a new family; their own reader retains error ownership.
    const baseline = layoutFor({ kind: "baseline" }, false);
    const selected = layoutFor(version, false);
    const newOnly = [...new Set([
      baseline.retiringPath,
      ...(version.kind === "version" ? [selected.retiringPath, selected.historyPath!] : []),
    ])];
    for (const file of newOnly) {
      const state = await observeFile(capture, file);
      if (!state.ok) return state;
      if (state.data.state === "loaded") return failure("SOURCE_INVALID",
        `New specification source ${file} has no persisted profile or selected migration`, { file: PROFILE_PATH });
    }
    const families = new Map<string, string>([
      [baseline.graphPath, "ait-specgraph/1"], [baseline.indexPath, "ait-spec-index/1"],
      [selected.graphPath, "ait-specgraph/1"], [selected.indexPath, "ait-spec-index/1"],
    ]);
    for (const [file, family] of families) {
      const state = await observeFile(capture, file);
      if (!state.ok) return state;
      if (state.data.state === "absent") continue;
      const decoded = decodeRecord({ format: "yaml", bytes: state.data.bytes });
      const record = decoded.ok ? plainRecord(decoded.data.value) : null;
      if (typeof record?.schema === "string" && record.schema.startsWith(`${family.split("/")[0]}/`)) {
        return failure("SOURCE_INVALID",
          `New specification schema ${record.schema} has no persisted profile or selected migration`, { file: PROFILE_PATH });
      }
    }
    if (version.kind === "version") {
      const file = versionMetaPath(version.id);
      const state = await observeFile(capture, file);
      if (!state.ok) return state;
      if (state.data.state === "loaded") {
        const decoded = decodeRecord({ format: "yaml", bytes: state.data.bytes });
        const record = decoded.ok ? plainRecord(decoded.data.value) : null;
        if (record !== null && Object.hasOwn(record, "lifecycle")) return failure("SOURCE_INVALID",
          "New version lifecycle metadata has no persisted profile or selected migration", { file: PROFILE_PATH });
      }
    }
  }
  const source = [...capture.files].map(([file, state]) => ({ file, state: state.state,
    ...(state.state === "loaded" ? { sha256: state.sha256 } : {}) }))
    .sort((left, right) => left.file < right.file ? -1 : left.file > right.file ? 1 : 0);
  const hashed = fingerprint({ mode: "raw", bytes: new Uint8Array(Buffer.from(
    JSON.stringify({ schema: "ait-spec-routing-fact/1", version, source }), "utf8")) });
  return hashed.ok ? success({ version: { ...version }, persistedProfile, migration,
    sourceFingerprint: hashed.data.sha256 }) : hashed;
}

/** Observe only persisted profile/migration identity; full source validity stays with its owner. */
export async function readSpecRoutingFact(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
}): Protocol.AsyncResult<SpecRoutingFact> {
  try {
    const record = plainRecord(input);
    if (record === null || !hasExactKeys(record, ["project", "version"])) {
      return failure("USAGE_ERROR", "routing input requires only project and version", { field: "input" });
    }
    const project = canonicalProject(record.project);
    if (!project.ok) return project;
    // Routing also observes legacy version filenames. This does not widen the
    // canonical VersionRef accepted by any complete snapshot or new-model gate.
    const selected = plainRecord(record.version);
    let version: Protocol.VersionRef;
    if (selected?.kind === "baseline" && hasExactKeys(selected, ["kind"])) {
      version = { kind: "baseline" };
    } else if (selected?.kind === "version" && hasExactKeys(selected, ["kind", "id"]) &&
        typeof selected.id === "string" && selected.id.trim().length > 0 &&
        !/[\\/:\u0000-\u001f\u007f]/.test(selected.id) && selected.id !== "." && selected.id !== ".." &&
        !path.isAbsolute(selected.id)) {
      version = { kind: "version", id: selected.id };
    } else {
      return failure("USAGE_ERROR", "routing version must identify one safe version filename", { field: "version" });
    }
    return await readSpecRouting(project.data, version);
  } catch (error) {
    return fromThrown(error, "INTERNAL_ERROR", "readSpecRoutingFact failed");
  }
}

export async function readSpecSnapshot(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  expectedSemanticRevision?: Specs.SemanticRevision;
}): Protocol.AsyncResult<Specs.Snapshot> {
  try {
    const parsed = readApiInput(input, "expectedSemanticRevision");
    if (!parsed.ok) return parsed;
    const result = await readSnapshot(parsed.data.project, parsed.data.version, false);
    if (!result.ok) return result;
    const snapshot = result.data as Specs.Snapshot;
    if (parsed.data.expected !== undefined && parsed.data.expected !== snapshot.revision) {
      return failure("STALE_INPUT", "expectedSemanticRevision does not match the captured snapshot", {
        field: "expectedSemanticRevision",
        retryable: true,
      });
    }
    return success(snapshot);
  } catch (error) {
    return fromThrown(error, "INTERNAL_ERROR", "readSpecSnapshot failed");
  }
}

interface ReadMutationSnapshotInput {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  expectedMutationRevision?: Specs.MutationRevision;
}

/** Capture an indexed view once, then select its required documents within the same operation. */
export async function openIndexedMutationSnapshot(input: ReadMutationSnapshotInput): Protocol.AsyncResult<IndexedSnapshotRead> {
  try {
    const parsed = readApiInput(input, "expectedMutationRevision");
    if (!parsed.ok) return parsed;
    const { project, version, expected, scope, selection } = parsed.data;
    if (scope !== undefined || selection !== undefined) {
      return failure("USAGE_ERROR", "The initial indexed capture takes only project, version and an optional expectedMutationRevision", { field: "input" });
    }
    const captured = await readSnapshot(project, version, true, { ids: [], files: [] }, false, undefined, true);
    if (!captured.ok) return captured;
    if (!("readScope" in captured.data)) return failure("INTERNAL_ERROR", "Indexed capture returned an incompatible snapshot");
    if (expected !== undefined && expected !== captured.data.view.mutationRevision) {
      return failure("STALE_INPUT", "expectedMutationRevision does not match the captured mutation snapshot", {
        field: "expectedMutationRevision",
        retryable: true,
      });
    }
    return success(captured.data);
  } catch (error) {
    return fromThrown(error, "INTERNAL_ERROR", "openIndexedMutationSnapshot failed");
  }
}

function staleMutationRevision<T>(): Protocol.Result<T> {
  return failure("STALE_INPUT", "expectedMutationRevision does not match the captured mutation snapshot", {
    field: "expectedMutationRevision",
    retryable: true,
  });
}

async function captureGenerationSnapshot(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  mode: GenerationReadMode,
  shareReads: boolean,
): Protocol.AsyncResult<GenerationSnapshotRead> {
  const result = await readSnapshot(project, version, true, { ids: [], files: [] }, false, mode, undefined, shareReads);
  if (!result.ok) return result;
  return "readSelection" in result.data
    ? success(result.data)
    : failure("INTERNAL_ERROR", "Generation selection returned an incompatible snapshot");
}

async function readGenerationSnapshot(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  mode: GenerationReadMode,
): Protocol.AsyncResult<GenerationSnapshotRead> {
  const scope = generationSourceReads.getStore();
  const views = scope?.views;
  if (scope === undefined || views === undefined) return captureGenerationSnapshot(project, version, mode, false);
  const key = JSON.stringify([project.cwd, project.docsRoot, project.metaRoot, version, mode === "final-confirmation"]);
  let sources = views.get(key);
  if (sources === undefined) {
    const first = captureGenerationSnapshot(project, version, mode, true);
    sources = { first, byMode: new Map([[mode, first]]) };
    views.set(key, sources);
  }
  const existing = sources.byMode.get(mode);
  if (existing !== undefined) return existing;
  const first = await sources.first;
  if (scope.views === undefined) return captureGenerationSnapshot(project, version, mode, false);
  if (first.ok && !first.data.migration) return first;
  // A migration can materialize different historical sources for each read mode.
  return readSourceOnce(sources.byMode, mode,
    () => captureGenerationSnapshot(project, version, mode, true));
}

export function readMutationSnapshot(input: ReadMutationSnapshotInput & { selection: GenerationReadSelection; finalConfirmation?: true }): Protocol.AsyncResult<SelectedGenerationView>;
export function readMutationSnapshot(input: ReadMutationSnapshotInput & { scope: Scope }): Protocol.AsyncResult<IndexedView>;
export function readMutationSnapshot(input: ReadMutationSnapshotInput): Protocol.AsyncResult<Specs.MutationSnapshot>;
export async function readMutationSnapshot(
  input: ReadMutationSnapshotInput & { scope?: Scope; selection?: GenerationReadSelection; finalConfirmation?: true },
): Protocol.AsyncResult<Specs.MutationSnapshot | IndexedView | SelectedGenerationView> {
  try {
    const parsed = readApiInput(input, "expectedMutationRevision");
    if (!parsed.ok) return parsed;
    const { project, version, expected, selection, scope, finalConfirmation } = parsed.data;
    const scoped = generationSourceReads.getStore()?.views !== undefined;
    if (selection !== undefined) {
      const mode = finalConfirmation === true ? "final-confirmation"
        : selection.files.length === 0 && selection.chunks.length === 0 && (selection.migrationPrdChunks?.length ?? 0) === 0
          ? "metadata" : "selected";
      const captured = await readGenerationSnapshot(project, version, mode);
      const selected = captured.ok ? await captured.data.readSelection({ selection, expected }) : captured;
      return scoped ? structuredClone(selected) : selected;
    }
    if (scoped && scope !== undefined) {
      const captured = await readGenerationSnapshot(project, version, "scope");
      const empty = scope.ids.length === 0 && scope.files.length === 0;
      if (!captured.ok && empty) return structuredClone(captured);
      if (captured.ok && (empty || !captured.data.migration)) {
        if (expected !== undefined && expected !== captured.data.view.mutationRevision) return staleMutationRevision();
        return structuredClone(await captured.data.readScope(scope));
      }
    }
    const result = await readSnapshot(project, version, true, scope);
    if (!result.ok) return result;
    const snapshot = result.data as Specs.MutationSnapshot | IndexedView;
    const revision = "mutationRevision" in snapshot ? snapshot.mutationRevision : snapshot.revision;
    if (parsed.data.expected !== undefined && parsed.data.expected !== revision) {
      return staleMutationRevision();
    }
    return success(snapshot);
  } catch (error) {
    return fromThrown(error, "INTERNAL_ERROR", "readMutationSnapshot failed");
  }
}

async function selectActiveVersion(
  project: Protocol.ProjectContext,
): Protocol.AsyncResult<Protocol.VersionRef> {
  const skeleton = await requireProjectSkeleton(project);
  if (!skeleton.ok) return skeleton;
  const root = "project-docs/.meta/versions";
  const directory = await enumerateDirectory(project, root);
  if (!directory.ok) return directory;
  if (!directory.data.exists) {
    return success({ kind: "baseline" });
  }
  const active: Protocol.VersionId[] = [];
  for (const file of directory.data.files) {
    const parent = path.posix.dirname(file);
    const name = path.posix.basename(file);
    if (parent !== root || !/^v\d+\.\d+\.yaml$/.test(name)) continue;
    const version = name.slice(0, -".yaml".length);
    const meta = await readVersionIdentitySource(project, version);
    if (!meta.ok) return meta;
    if (!meta.data.identity.merged) active.push(version);
  }
  if (active.length > 1) {
    return failure("ACTIVE_VERSION_CONFLICT", `multiple active versions: ${active.sort(compareText).join(", ")}`);
  }
  return success(active[0] === undefined ? { kind: "baseline" } : { kind: "version", id: active[0] });
}

/** Package-internal state query; complete version validation stays with full reads. */
export async function readVersionIdentity(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
}): Protocol.AsyncResult<{
  version: Protocol.VersionId;
  phase: Protocol.Phase;
  merged: boolean;
  basedOn: Protocol.VersionId | null;
}> {
  try {
    const record = plainRecord(input);
    if (record === null || !hasExactKeys(record, ["project", "version"]))
      return failure("USAGE_ERROR", "version identity input requires only project and version", { field: "input" });
    const project = canonicalProject(record.project);
    if (!project.ok) return project;
    if (typeof record.version !== "string" || !CANONICAL_VERSION_PATTERN.test(record.version))
      return failure("USAGE_ERROR", "version must be a canonical v<major>.<minor> id", { field: "version" });
    const skeleton = await requireProjectSkeleton(project.data);
    if (!skeleton.ok) return skeleton;
    const source = await readVersionIdentitySource(project.data, record.version);
    if (!source.ok) return source;
    const phase = schemaResult(SpecEvolutionVersionPhaseSchema, source.data.identity.phase,
      `${versionMetaPath(record.version)}.phase`);
    const { version, merged, basedOn } = source.data.identity;
    return phase.ok ? success({ version, phase: phase.data, merged, basedOn }) : phase;
  } catch (error) {
    return fromThrown(error, "READ_FAILED", "readVersionIdentity failed");
  }
}

export interface ActiveVersionIdentity {
  version: Protocol.VersionId;
  sourceFingerprint: Protocol.Sha256;
}

/** Capture identity only; final confirmation remains with its full owner. */
async function observeActiveVersionIdentity(
  project: Protocol.ProjectContext,
): Protocol.AsyncResult<ActiveVersionIdentity> {
  const skeleton = await requireProjectSkeleton(project);
  if (!skeleton.ok) return skeleton;
  const root = "project-docs/.meta/versions";
  const directory = await enumerateDirectory(project, root);
  if (!directory.ok) return directory;
  const active: Protocol.VersionId[] = [];
  const source: { file: Protocol.ProjectPath; state: "loaded"; sha256: Protocol.Sha256 }[] = [];
  for (const file of directory.data.files) {
    const name = path.posix.basename(file);
    if (path.posix.dirname(file) !== root || !name.endsWith(".yaml") ||
        !CANONICAL_VERSION_PATTERN.test(name.slice(0, -".yaml".length))) continue;
    const version = name.slice(0, -".yaml".length);
    const meta = await readVersionIdentitySource(project, version);
    if (!meta.ok) return meta;
    source.push({ file, state: "loaded", sha256: meta.data.sha256 });
    if (!meta.data.identity.merged) active.push(version);
  }
  if (active.length > 1) return failure("ACTIVE_VERSION_CONFLICT",
    "multiple active versions: " + active.sort(compareText).join(", "));
  if (active.length === 0) return failure("NO_ACTIVE_VERSION", "there is no active version");
  const version = active[0]!;
  source.sort((left, right) => compareText(left.file, right.file));
  const hashed = historyProjectionDigest({ schema: "ait-active-version-identity/1",
    project: { cwd: pathIdentity(project.cwd), docsRoot: pathIdentity(project.docsRoot), metaRoot: pathIdentity(project.metaRoot) },
    directory: { root, exists: directory.data.exists, files: [...directory.data.files] }, source, version });
  return hashed.ok ? success({ version, sourceFingerprint: hashed.data }) : hashed;
}

/** Package-internal active metadata observation, never a confirmation token. */
export async function readActiveVersionIdentity(input: {
  project: Protocol.ProjectContext;
}): Protocol.AsyncResult<ActiveVersionIdentity> {
  try {
    const record = plainRecord(input);
    if (record === null || !hasExactKeys(record, ["project"]))
      return failure("USAGE_ERROR", "active identity input requires only project", { field: "input" });
    const project = canonicalProject(record.project);
    if (!project.ok) return project;
    return await observeActiveVersionIdentity(project.data);
  } catch (error) {
    return fromThrown(error, "INTERNAL_ERROR", "readActiveVersionIdentity failed");
  }
}

function parseQueryInput(input: unknown): Protocol.Result<{
  project: Protocol.ProjectContext;
  target: Protocol.ChunkId;
  direction: "in" | "out" | "both" | undefined;
  rels: Protocol.Relation[] | undefined;
  version: Protocol.VersionRef | undefined;
}> {
  const record = plainRecord(input);
  const allowed = ["project", "target", "direction", "rels", "version"];
  if (
    record === null || !Object.hasOwn(record, "project") || !Object.hasOwn(record, "target") ||
    Object.keys(record).some((key) => !allowed.includes(key))
  ) {
    return failure("USAGE_ERROR", "querySpecRelations input is invalid", { field: "input" });
  }
  const project = canonicalProject(record.project);
  if (!project.ok) return project;
  if (typeof record.target !== "string" || record.target.length === 0) {
    return failure("USAGE_ERROR", "target must be a non-empty chunk id", { field: "target" });
  }
  if (
    record.direction !== undefined && record.direction !== "in" &&
    record.direction !== "out" && record.direction !== "both"
  ) {
    return failure("USAGE_ERROR", "direction must be in, out, or both", { field: "direction" });
  }
  let rels: Protocol.Relation[] | undefined;
  if (record.rels !== undefined) {
    const values = plainArray(record.rels);
    if (values === null ||
      values.some((rel) => typeof rel !== "string" || !(RELATIONS as readonly string[]).includes(rel))) {
      return failure("USAGE_ERROR", "rels must contain only supported relation names", { field: "rels" });
    }
    rels = values as Protocol.Relation[];
  }
  let version: Protocol.VersionRef | undefined;
  if (record.version !== undefined) {
    if (record.version === "baseline") version = { kind: "baseline" };
    else if (typeof record.version === "string" && VERSION_PATTERN.test(record.version)) {
      version = { kind: "version", id: record.version };
    } else {
      return failure("USAGE_ERROR", "version must be baseline or a canonical v<major>.<minor> id", {
        field: "version",
      });
    }
  }
  return success({
    project: project.data,
    target: record.target,
    direction: record.direction as "in" | "out" | "both" | undefined,
    rels,
    version,
  });
}

export async function querySpecRelations(
  input: { project: Protocol.ProjectContext } & GraphInput,
): Protocol.AsyncResult<GraphResult> {
  try {
    const parsed = parseQueryInput(input);
    if (!parsed.ok) return parsed;
    let selected = parsed.data.version;
    if (selected === undefined) {
      const selectedResult = await selectActiveVersion(parsed.data.project);
      if (!selectedResult.ok) return selectedResult;
      selected = selectedResult.data;
    }
    const snapshot = await readSnapshot(parsed.data.project, selected, false, undefined, true);
    if (!snapshot.ok) return snapshot;
    if ("graph" in snapshot.data) {
      const { graph, revision } = snapshot.data;
      const { target, direction = "both", rels = RELATIONS } = parsed.data;
      const ids = new Set(graph.nodes.map(({ id }) => id));
      const invalid = graph.edges.find(({ src, dst }) => !ids.has(src) || !ids.has(dst));
      if (invalid !== undefined) return failure("SPEC_INVALID", "Selected graph has an edge with a missing endpoint", {
        file: layoutFor(selected, false).graphPath,
        chunk: !ids.has(invalid.src) ? invalid.src : invalid.dst,
      });
      const found = ids.has(target);
      const edges = found ? graph.edges.filter(({ src, dst, rel }) => rels.includes(rel) && (
        (direction !== "in" && src === target) || (direction !== "out" && dst === target)
      )) : [];
      return success({ found, edges: sortEdges(edges), revision });
    }
    if ("semantic" in snapshot.data || "readSelection" in snapshot.data || "readScope" in snapshot.data) {
      return failure("INTERNAL_ERROR", "Relation query returned a non-semantic snapshot");
    }
    const queried = queryRelations({
      snapshot: snapshot.data,
      target: parsed.data.target,
      ...(parsed.data.direction === undefined ? {} : { direction: parsed.data.direction }),
      ...(parsed.data.rels === undefined ? {} : { rels: parsed.data.rels }),
    });
    if (!queried.ok) return queried;
    return success({
      found: queried.data.found,
      edges: queried.data.edges,
      revision: snapshot.data.revision,
    });
  } catch (error) {
    return fromThrown(error, "INTERNAL_ERROR", "querySpecRelations failed");
  }
}
