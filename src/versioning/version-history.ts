import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual, TextDecoder } from "node:util";
import { parseDocument } from "yaml";
import { z } from "zod";
import { readConfiguration } from "../foundation/config.js";
import { ensureWithin, PathOutsideProjectError, readBytes } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { decodeRecord, dumpModel } from "../foundation/yaml.js";
import { parseSpecDocument } from "../doc-model/chunk-parser.js";
import {
  ChangeRecordSchema, LayerLifecycleStateSchema, SpecsDocumentSnapshotSchema, SpecsMutationSnapshotSchema,
  SpecsSnapshotSchema, SpecsTestCoverageSchema, VersionMetaSchema,
  encodeRetiringRecord, hashChangeBatch, hashDecodedMutationSnapshot, hashMutation, hashSnapshot, hashStorage,
  materializeSpecStorage, parseDecodedCheckpointSnapshot, projectIndexedDeltaBase,
  type ChangeRecord, type Graph, type IndexedDeltaBase, type IndexedProposal, type IndexedView,
  type LayerLifecycleState, type RetirementSource, type Specs, type VersionMeta,
} from "../doc-model/schemas.js";
import type * as Protocol from "../protocol/types.js";
import {
  readActiveVersionIdentity, readMutationSnapshot, readSpecSnapshot, readVersionHistorySource,
  withVersionHistoryReads, type ActiveVersionIdentity,
} from "../specgraph/snapshot.js";

export interface VersionHeader {
  version: Protocol.VersionId;
  phase: Protocol.Phase;
  basedOn: Protocol.VersionId | null;
  revision: Protocol.Sha256 | null;
  merged: boolean;
}
export interface LayerSourceRef {
  path: Protocol.ProjectPath;
  sha256: Protocol.Sha256;
  revision: Protocol.Sha256;
  configurationRevision?: Protocol.Sha256;
  selection?: RetainedLayerSelection;
}

interface RetainedLayerSelection {
  file: Protocol.SpecFile;
  revision: Protocol.Sha256;
  sourceRevision: Protocol.Sha256;
  files: Protocol.SpecFile[];
  testChunks: Protocol.ChunkId[];
  graphSchema?: Specs.Snapshot["graphSchema"];
  interfaceSymbols?: string[] | undefined;
  dependencyKeys?: string[] | undefined;
  interfaceBoundaries?: Protocol.ChunkId[] | undefined;
  dependencyConsumers?: string[] | undefined;
  migrationFiles?: Protocol.SpecFile[] | undefined;
  migration?: Record<string, unknown> | undefined;
}

export interface LayerAcceptedSource {
  confirmationId: Protocol.Sha256;
  source: Protocol.ChunkId;
  /** Absent only on historical file-level records that lack target identity. */
  target?: Protocol.ChunkId | undefined;
  parentBatchId?: string | undefined;
}

export interface LayerAcceptedFile {
  file: Protocol.SpecFile;
  layer: Protocol.Layer;
  batchId: string | null;
  designFingerprint: Protocol.Sha256;
  source: LayerSourceRef;
  retainedEpoch?: number | undefined;
  confirmationIds?: Protocol.Sha256[] | undefined;
  confirmationSources?: LayerAcceptedSource[] | undefined;
}

export interface LayerConfirmationRecord {
  id: Protocol.Sha256;
  layer: Protocol.Layer;
  beforeRevision: Specs.SemanticRevision;
  afterRevision: Specs.SemanticRevision;
  beforeIndex: number;
  afterIndex: number;
  changes: { id: string; sha256: Protocol.Sha256 }[];
  invalidated?: true | undefined;
}

export interface LayerConfirmationIdentity {
  id: Protocol.Sha256;
  layer: Protocol.Layer;
  batchIds: string[];
  beforeRevision: Specs.SemanticRevision;
  afterRevision: Specs.SemanticRevision;
  changedChunks: Protocol.ChunkId[];
}

export interface LayerConfirmedSource extends LayerConfirmationIdentity {
  before: RetirementSource;
  after: RetirementSource;
}

type LayerConfirmationGraph = Omit<RetirementSource, "documents" | "chunks"> & {
  chunks: (Omit<Specs.Chunk, "content"> & { content?: string })[];
};

export interface LayerConfirmedGraph extends LayerConfirmationIdentity {
  /** Original discussion sources authenticated again under the effective FSD confirmation. */
  reconfirmedBySource?: ReadonlyMap<Protocol.ChunkId, Protocol.Sha256>;
  before: LayerConfirmationGraph;
  after: LayerConfirmationGraph;
}

interface LayerConfirmationSourceSelection {
  confirmationId: Protocol.Sha256;
  sourceIds: Protocol.ChunkId[];
}

/** An already validated semantic snapshot with its ordinary version history, read without configuration. */
export interface LayerSemanticObservation {
  semantic: Specs.Snapshot;
  history: Specs.ChangeHistory | null;
}

type LayerSourceObservation = Specs.MutationSnapshot | IndexedView | LayerSemanticObservation;

function isLayerSemanticObservation(observed: LayerSourceObservation | undefined): observed is LayerSemanticObservation {
  return observed !== undefined && "semantic" in observed && !("revision" in observed);
}

export interface LayerWorkingState {
  schema: "ait-layer-current/1";
  version: Protocol.VersionId;
  instanceId: string;
  epochs: { prd: number; fsd: number; tdd: number };
  originalRequest: { text: string; fingerprint: Protocol.Sha256 } | null;
  base: LayerSourceRef;
  semanticRevision: Protocol.Sha256;
  historyLength: number;
  historyHead: string | null;
  pending: Protocol.Issue[];
  acceptedFiles: LayerAcceptedFile[];
  confirmations?: LayerConfirmationRecord[] | undefined;
}
const layerPendingProjection: unique symbol = Symbol("layerPendingProjection");
export interface LayerWorkingCapture {
  state: LayerWorkingState;
  before: Uint8Array;
  readonly [layerPendingProjection]?: Protocol.Sha256;
}


export interface VersionProgressProposal { sourceRevision: Protocol.Sha256; versionRevision: Protocol.Sha256;
  version: Protocol.VersionId; layer: Protocol.Layer; commit: "none" | "pending" | "reopen"; phase: Protocol.Phase;
  committed: Protocol.ChunkId[]; reopened: Protocol.ChunkId[]; changes: string[]; invalidatedChanges: string[];
  confirmedRetentions?: string[]; writes: Foundation.WriteSet; }
export interface PrepareVersionProgressInput { project: Protocol.ProjectContext; version: Protocol.VersionId;
  before: Specs.MutationSnapshot; working: Specs.MutationSnapshot; layer: Protocol.Layer;
  expectedPhase: Protocol.Phase; nextPhase: Protocol.Phase; commit: "none" | "pending" | "reopen"; }
export type IndexedVersionProgressInput = Omit<PrepareVersionProgressInput, "before" | "working" | "commit"> & {
  before: IndexedView; working: IndexedView; commit: "none";
};
export type VersionProgressDispatch = Omit<PrepareVersionProgressInput, "before" | "working"> & {
  before: Specs.MutationSnapshot | IndexedView;
  working: Specs.MutationSnapshot | IndexedView;
};
interface MigrationIdentity {
  protocol: "spec-migration/1";
  sourceProfile: Specs.Snapshot["profile"];
  sourceGraphSchema?: "ait-specgraph/1";
  targetProfile: "spec-evolution/1";
  targetGraphSchema: "ait-specgraph/2";
  baselineFingerprint: Protocol.Sha256;
}
export interface MigrationPreflight extends MigrationIdentity {
  eligible: true;
  baselineRevision: Specs.MutationRevision;
  configurationRevision: Protocol.Sha256;
  hostCommit: string;
  docsCommit: string;
}
export type Lifecycle = NonNullable<VersionMeta["lifecycle"]>;
export interface VersionMetaState { path: Protocol.ProjectPath; bytes: Uint8Array; sha256: Protocol.Sha256; meta: VersionMeta; }
export interface MigrationArtifactCandidates { hostCommit: string;
  entries: { path: Protocol.ProjectPath; sha256: Protocol.Sha256; mode: number; byteLength: number }[];
  fingerprint: Protocol.Sha256; }
export interface MigrationPreflightDetail { result: MigrationPreflight; baseline: Specs.MutationSnapshot;
  artifacts: NonNullable<Specs.Snapshot["migration"]>["artifacts"];
  auxiliaryFiles: NonNullable<Specs.Snapshot["migration"]>["auxiliaryFiles"];
  artifactCandidates: MigrationArtifactCandidates; }
export interface PreparedWorkingVersion { snapshot: Specs.MutationSnapshot; writes: Foundation.WriteSet;
  baseline: Specs.MutationSnapshot; migrationPreflight: MigrationPreflightDetail; }
export const VERSION_ID_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const GIT_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const PROFILE_PATH = "project-docs/.meta/profile.json";
const VERSION_META_ROOT = "project-docs/.meta/versions";
export type VersionManagerErrorCode =
  | "ACTIVE_VERSION_EXISTS"
  | "VERSION_NOT_FOUND"
  | "COMMIT_EMPTY"
  | "INVARIANT_VIOLATION"
  | "SPEC_CONTENT_MISMATCH"
  | "MARKDOWN_CONTAINS_RELATION"
  | "PRD_REQUIREMENT_CONTRACT_VIOLATION"
  | "GENERATION_RECEIPTS_FAILED"
  | "MODIFY_RENAME_COLLISION"
  | "DUPLICATE_OVERRIDES_TARGET"
  | "ACCEPTANCE_FAILED"
  | "MERGE_TARGET_MISSING"
  | "MERGE_SOURCE_MISSING"
  | "CHUNK_PARSE_ERROR"
  | "REVERT_PRECHECK_FAILED"
  | "REVERT_FAILED"
  | "GIT_FAILED"
  | "USAGE_ERROR";

export class VersionManagerError extends Error {
  readonly code: VersionManagerErrorCode;

  constructor(code: VersionManagerErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "VersionManagerError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// 内部辅助：小工具（不导出）
// ---------------------------------------------------------------------------

export function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 版本是否已合入：硬约束按 `merged_at` 判定（已合入版本只按 merged_at 判定，
 * 不要求其它字段齐全）；phase=merged 一并视为已合入。
 */
export function isMerged(meta: VersionMeta): boolean {
  return meta.merged_at !== null || meta.phase === "merged";
}

export function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 键排序的紧凑 JSON（对象键字典序，数组保序，无空白）。 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
      .join(",")}}`;
  }
  if (value === undefined) {
    return "null";
  }
  return JSON.stringify(value) ?? "null";
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

export function sha256Bytes(bytes: Uint8Array): Protocol.Sha256 {
  return createHash("sha256").update(bytes).digest("hex");
}

export function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

export function failure<T>(
  code: Protocol.ErrorCode,
  error: string,
  options: {
    file?: string;
    field?: string;
    chunk?: Protocol.ChunkId;
    line?: number;
    retryable?: boolean;
    effect?: "none" | "rolled-back" | "partial";
    issues?: Protocol.Issue[];
  } = {},
): Protocol.Failure {
  const issues = options.issues ?? [{
    code,
    message: error,
    severity: "block" as const,
    ...(options.file === undefined ? {} : { file: options.file }),
    ...(options.field === undefined ? {} : { field: options.field }),
    ...(options.chunk === undefined ? {} : { chunk: options.chunk }),
    ...(options.line === undefined ? {} : { line: options.line }),
  }];
  return {
    ok: false,
    code,
    error,
    details: {
      issues,
      retryable: options.retryable ?? false,
      effect: options.effect ?? "none",
    },
  };
}

export function caughtFailure<T>(error: unknown, label: string): Protocol.Result<T> {
  const code =
    error !== null && typeof error === "object" && "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "INTERNAL_ERROR";
  const supported = new Set<string>([
    "USAGE_ERROR", "INVALID_PATH", "READ_FAILED", "WRITE_FAILED",
    "SOURCE_MISSING", "SOURCE_INVALID", "STALE_INPUT",
    "PROJECT_NOT_READY", "NO_ACTIVE_VERSION", "ACTIVE_VERSION_EXISTS",
    "ACTIVE_VERSION_CONFLICT", "VERSION_NOT_FOUND", "PHASE_NOT_OPEN",
    "SPEC_INVALID", "MUTATION_CONFLICT", "COMMIT_EMPTY", "MIGRATION_REQUIRED",
    "MIGRATION_UNSUPPORTED", "MIGRATION_STALE", "MIGRATION_INCOMPLETE",
    "REPOSITORIES_NOT_FOUND", "REPOSITORIES_INVALID", "GIT_FAILED",
    "INTERFACE_MISSING", "INTERFACE_REVIEW_REQUIRED", "INTERFACE_REVIEW_INVALID",
    "INTERFACE_REVIEW_STALE", "INTERFACE_REVIEW_BLOCKED", "INTERNAL_ERROR",
  ]);
  const protocolCode = (
    code === "INDEX_UNREADABLE" ? "SOURCE_INVALID" :
      supported.has(code) ? code : "INTERNAL_ERROR"
  ) as Protocol.ErrorCode;
  return failure(protocolCode, `${label}: ${errorMessage(error)}`);
}

export function pathIdentity(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function sameProjectContext(
  left: Protocol.ProjectContext,
  right: Protocol.ProjectContext,
): boolean {
  return pathIdentity(left.cwd) === pathIdentity(right.cwd) &&
    pathIdentity(left.docsRoot) === pathIdentity(right.docsRoot) &&
    pathIdentity(left.metaRoot) === pathIdentity(right.metaRoot);
}

export function sameVersionRef(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind &&
    (left.kind === "baseline" ||
      (right.kind === "version" && left.id === right.id));
}

export function validateProjectContext(
  project: Protocol.ProjectContext,
): Protocol.Result<Protocol.ProjectContext> {
  if (
    project === null || typeof project !== "object" || Array.isArray(project) ||
    !exactJson(project, ["cwd", "docsRoot", "metaRoot"]) ||
    typeof project.cwd !== "string" || typeof project.docsRoot !== "string" ||
    typeof project.metaRoot !== "string" || !path.isAbsolute(project.cwd) ||
    !path.isAbsolute(project.docsRoot) || !path.isAbsolute(project.metaRoot) ||
    [project.cwd, project.docsRoot, project.metaRoot].some((value) => value.includes("\0"))
  ) {
    return failure("USAGE_ERROR", "project must contain absolute cwd/docsRoot/metaRoot paths", {
      field: "project",
    });
  }
  const canonical: Protocol.ProjectContext = {
    cwd: path.resolve(project.cwd),
    docsRoot: path.resolve(project.docsRoot),
    metaRoot: path.resolve(project.metaRoot),
  };
  if (
    pathIdentity(canonical.docsRoot) !==
      pathIdentity(path.join(canonical.cwd, "project-docs", "docs")) ||
    pathIdentity(canonical.metaRoot) !==
      pathIdentity(path.join(canonical.cwd, "project-docs", ".meta"))
  ) {
    return failure("INVALID_PATH", "project does not identify the fixed project-docs layout", {
      field: "project",
    });
  }
  return success(canonical);
}

export function validateVersionId(version: unknown): Protocol.Result<Protocol.VersionId> {
  return typeof version === "string" && VERSION_ID_PATTERN.test(version)
    ? success(version)
    : failure("USAGE_ERROR", "version must be a canonical v<major>.<minor> identity", {
        field: "version",
      });
}

export interface VersionMetadataLayout {
  version: Protocol.VersionId;
  projectPath: Protocol.ProjectPath;
  docsPath: Protocol.ProjectPath;
}

/** Canonical metadata layout shared by version business operations. */
export function versionMetadataLayout(input: {
  version: Protocol.VersionId;
}): Protocol.Result<VersionMetadataLayout> {
  if (
    input === null ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== 1 ||
    !("version" in input)
  ) {
    return failure("USAGE_ERROR", "versionMetadataLayout input is invalid", {
      field: "input",
    });
  }
  const version = validateVersionId(input.version);
  if (!version.ok) return version;
  return success({
    version: version.data,
    projectPath: `${VERSION_META_ROOT}/${version.data}.yaml`,
    docsPath: `.meta/versions/${version.data}.yaml`,
  });
}

export function projectPathToAbsolute(
  project: Protocol.ProjectContext,
  projectPath: Protocol.ProjectPath,
): string {
  return path.resolve(project.cwd, ...projectPath.split("/"));
}

export function metaProjectPath(version: Protocol.VersionId): Protocol.ProjectPath {
  const layout = versionMetadataLayout({ version });
  if (!layout.ok) {
    throw new VersionManagerError("USAGE_ERROR", layout.error);
  }
  return layout.data.projectPath;
}

type EncodedBaseEntry = { path: string; key: Specs.StorageKey; state: "absent" } |
  { path: string; key: Specs.StorageKey; state: "loaded"; sha256: string; bytesBase64: string };
interface EncodedBaseSnapshot { semantic: Omit<Specs.Snapshot, "project">;
  storage: Omit<Specs.StorageSnapshot, "project" | "entries"> & { entries: EncodedBaseEntry[] };
  policy: Specs.ValidationPolicy; profileState: Specs.ProfileState; history: Specs.ChangeHistory | null; revision: string; }
interface EncodedVersionCheckpoint { schema: "ait-spec-checkpoint/1"; version: string; layer: string;
  phase: Protocol.Phase; mutationRevision: string; snapshot: EncodedBaseSnapshot; }
const CHECKPOINT_SCHEMA = "ait-spec-checkpoint/1" as const;

export function encodeCanonicalJson(value: unknown): Uint8Array {
  return new Uint8Array(Buffer.from(`${canonicalJson(value)}\n`, "utf8"));
}

export function exactJson(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort(compareStr);
  return keys.length === expected.length &&
    keys.every((key, index) => key === [...expected].sort(compareStr)[index]);
}

function decodeHistoricalBaseEnvelope(
  bytes: Uint8Array,
  file: string,
): Protocol.Result<EncodedVersionCheckpoint> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return failure("SOURCE_INVALID", `checkpoint is not valid UTF-8: ${file}`, { file });
  }
  if (!text.endsWith("\n") || text.endsWith("\n\n")) {
    return failure("SOURCE_INVALID", `checkpoint must end with exactly one LF: ${file}`, { file });
  }
  let document;
  try {
    document = parseDocument(text, { uniqueKeys: true, strict: true });
  } catch (error) {
    return failure("SOURCE_INVALID", `checkpoint JSON has duplicate or invalid keys: ${file}: ${errorMessage(error)}`, {
      file,
    });
  }
  if (document.errors.length > 0) {
    return failure("SOURCE_INVALID", `checkpoint JSON is invalid: ${file}: ${document.errors[0]?.message ?? "parse error"}`, {
      file,
    });
  }
  let value: unknown;
  try {
    value = JSON.parse(text.slice(0, -1)) as unknown;
  } catch {
    return failure("SOURCE_INVALID", `checkpoint JSON is invalid: ${file}`, { file });
  }
  if (!exactJson(value, ["schema", "version", "layer", "phase", "mutationRevision", "snapshot"])) {
    return failure("SOURCE_INVALID", `checkpoint envelope has unknown or missing fields: ${file}`, { file });
  }
  const envelope = value as Record<string, unknown>;
  if (
    envelope.schema !== CHECKPOINT_SCHEMA ||
    typeof envelope.version !== "string" || !VERSION_ID_PATTERN.test(envelope.version) ||
    !["start", "prd", "fsd", "tdd"].includes(String(envelope.layer)) ||
    typeof envelope.mutationRevision !== "string" || !SHA256_PATTERN.test(envelope.mutationRevision) ||
    envelope.snapshot === null || typeof envelope.snapshot !== "object" || Array.isArray(envelope.snapshot)
  ) {
    return failure("SOURCE_INVALID", `checkpoint envelope identity is invalid: ${file}`, { file });
  }
  return success(value as unknown as EncodedVersionCheckpoint);
}

function decodeCheckpointSnapshot(
  envelope: Omit<EncodedVersionCheckpoint, "snapshot"> & { snapshot: unknown },
  project: Protocol.ProjectContext,
  file: string,
): Protocol.Result<Specs.MutationSnapshot> {
  const snapshot = envelope.snapshot;
  if (
    !exactJson(snapshot, ["semantic", "storage", "policy", "profileState", "history", "revision"]) ||
    snapshot.semantic === null || typeof snapshot.semantic !== "object" || Array.isArray(snapshot.semantic) ||
    snapshot.storage === null || typeof snapshot.storage !== "object" || Array.isArray(snapshot.storage)
  ) {
    return failure("SOURCE_INVALID", `checkpoint snapshot shape is invalid: ${file}`, { file });
  }
  if (Object.hasOwn(snapshot.semantic, "project") || Object.hasOwn(snapshot.storage, "project")) {
    return failure("SOURCE_INVALID", `checkpoint persists a machine-specific project context: ${file}`, { file });
  }
  const encodedEntries = (snapshot.storage as { entries?: unknown }).entries;
  if (!Array.isArray(encodedEntries)) {
    return failure("SOURCE_INVALID", `checkpoint storage entries are invalid: ${file}`, { file });
  }
  const entries: Specs.StorageEntry[] = [];
  for (let index = 0; index < encodedEntries.length; index += 1) {
    const entry = encodedEntries[index];
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return failure("SOURCE_INVALID", `checkpoint storage entry ${index} is invalid: ${file}`, { file });
    }
    const record = entry as Record<string, unknown>;
    if (record.state === "absent") {
      if (!exactJson(record, ["path", "key", "state"])) {
        return failure("SOURCE_INVALID", `checkpoint absent entry ${index} has invalid fields: ${file}`, { file });
      }
      entries.push(record as unknown as Specs.StorageEntry);
      continue;
    }
    if (
      record.state !== "loaded" ||
      !exactJson(record, ["path", "key", "state", "sha256", "bytesBase64"]) ||
      typeof record.sha256 !== "string" || !SHA256_PATTERN.test(record.sha256) ||
      typeof record.bytesBase64 !== "string"
    ) {
      return failure("SOURCE_INVALID", `checkpoint loaded entry ${index} has invalid fields: ${file}`, { file });
    }
    const decoded = Buffer.from(record.bytesBase64, "base64");
    if (decoded.toString("base64") !== record.bytesBase64 || sha256Bytes(decoded) !== record.sha256) {
      return failure("SOURCE_INVALID", `checkpoint loaded entry ${index} has non-canonical or mismatched bytes: ${file}`, {
        file,
      });
    }
    entries.push({
      path: record.path as string,
      key: record.key as Specs.StorageKey,
      state: "loaded",
      sha256: record.sha256,
      bytes: new Uint8Array(decoded),
    });
  }
  const rebound: unknown = {
    semantic: { ...(snapshot.semantic as object), project },
    storage: { ...(snapshot.storage as object), project, entries },
    policy: snapshot.policy,
    profileState: snapshot.profileState,
    history: snapshot.history,
    revision: snapshot.revision,
  };
  const parsed = parseDecodedCheckpointSnapshot(rebound);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return failure("SOURCE_INVALID", `checkpoint snapshot is invalid: ${first?.message ?? file}`, {
      file,
      ...(first === undefined ? {} : { field: first.path.map(String).join(".") }),
    });
  }
  const semantic = hashSnapshot((({ revision: _revision, ...rest }) => rest)(parsed.data.semantic));
  if (!semantic.ok || semantic.data !== parsed.data.semantic.revision) {
    return semantic.ok
      ? failure("SOURCE_INVALID", `checkpoint semantic revision is invalid: ${file}`, { file })
      : semantic;
  }
  const mutation = hashDecodedMutationSnapshot((({ revision: _revision, ...rest }) => rest)(parsed.data));
  if (
    !mutation.ok || mutation.data !== parsed.data.revision ||
    parsed.data.revision !== envelope.mutationRevision
  ) {
    return mutation.ok
      ? failure("SOURCE_INVALID", `checkpoint mutation revision is invalid: ${file}`, { file })
      : mutation;
  }
  return success(parsed.data);
}


export function lifecyclePath(version: string): string { return "project-docs/.meta/spec-lifecycle/" + version + ".json"; }
function layerBasePath(version: string): string { return "project-docs/.meta/spec-lifecycle/" + version + ".base.json"; }
function layerSourceRoot(version: string): string { return "project-docs/.meta/spec-lifecycle/" + version; }
function layerDocumentPath(version: string, sha256: string): string { return layerSourceRoot(version) + "/documents/" + sha256 + ".md"; }
function layerSourcePath(version: string, sha256: string): string { return layerSourceRoot(version) + "/sources/" + sha256 + ".json"; }

const selectedSpecFile = z.string().refine(file => /^(prd|fsd|tdd)\/.+\.md$/.test(file) &&
  !/[\\:\u0000-\u001f\u007f]/.test(file) && file.split("/").every(part => !["", ".", "..", ".git"].includes(part.toLowerCase())));
const selectedMembers = z.array(z.string().min(1)).refine(values => values.length === new Set(values).size);
const retainedLayerSelectionSchema = z.object({
  file: selectedSpecFile, revision: z.string().regex(SHA256_PATTERN), sourceRevision: z.string().regex(SHA256_PATTERN),
  files: z.array(selectedSpecFile).refine(values => values.length === new Set(values).size),
  testChunks: selectedMembers, graphSchema: z.literal("ait-specgraph/2").optional(),
  interfaceSymbols: selectedMembers.optional(), dependencyKeys: selectedMembers.optional(),
  interfaceBoundaries: selectedMembers.optional(), dependencyConsumers: selectedMembers.optional(),
  migrationFiles: z.array(selectedSpecFile).refine(values => values.length === new Set(values).size).optional(),
  migration: z.record(z.unknown()).optional(),
}).strict().superRefine((value, context) => {
  const exactRows = value.interfaceSymbols !== undefined && value.dependencyKeys !== undefined &&
    value.interfaceBoundaries === undefined && value.dependencyConsumers === undefined;
  const byOwner = value.interfaceBoundaries !== undefined && value.dependencyConsumers !== undefined &&
    value.interfaceSymbols === undefined && value.dependencyKeys === undefined;
  if (!value.files.includes(value.file) || !exactRows && !byOwner ||
      (value.migrationFiles === undefined) !== (value.migration === undefined))
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Retained source has an invalid file or graph selection" });
});
const layerSourceRefSchema = z.object({
  path: z.string().min(1), sha256: z.string().regex(SHA256_PATTERN), revision: z.string().regex(SHA256_PATTERN),
  configurationRevision: z.string().regex(SHA256_PATTERN).optional(), selection: retainedLayerSelectionSchema.optional(),
}).strict().transform(({ configurationRevision, selection, ...source }): LayerSourceRef => ({ ...source,
  ...(configurationRevision === undefined ? {} : { configurationRevision }), ...(selection === undefined ? {} : { selection }) }));
const confirmationDigest = z.string().regex(SHA256_PATTERN);
const layerConfirmationSchema = z.object({
  id: confirmationDigest,
  layer: z.enum(["prd", "fsd", "tdd"]),
  beforeRevision: confirmationDigest,
  afterRevision: confirmationDigest,
  beforeIndex: z.number().int().nonnegative().safe(),
  afterIndex: z.number().int().nonnegative().safe(),
  changes: z.array(z.object({ id: z.string().regex(/^chg-[0-9a-f]{64}$/), sha256: confirmationDigest }).strict()),
  invalidated: z.literal(true).optional(),
}).strict();

const layerWorkingStateSchema = z.object({
  schema: z.literal("ait-layer-current/1"), version: z.string().regex(VERSION_ID_PATTERN), instanceId: z.string().min(1),
  epochs: z.object({ prd: z.number().int().nonnegative().safe(), fsd: z.number().int().nonnegative().safe(), tdd: z.number().int().nonnegative().safe() }).strict(),
  originalRequest: z.object({ text: z.string(), fingerprint: z.string().regex(SHA256_PATTERN) }).strict().nullable(),
  base: layerSourceRefSchema, semanticRevision: z.string().regex(SHA256_PATTERN),
  historyLength: z.number().int().nonnegative().safe(), historyHead: z.string().min(1).nullable(),
  pending: z.array(z.object({
    code: z.string().min(1), message: z.string().min(1), severity: z.enum(["block", "warning"]),
    file: z.string().optional(), chunk: z.string().optional(), field: z.string().optional(), line: z.number().int().positive().safe().optional(),
  }).strict().transform((value): Protocol.Issue => ({
    code: value.code, message: value.message, severity: value.severity,
    ...(value.file === undefined ? {} : { file: value.file }), ...(value.chunk === undefined ? {} : { chunk: value.chunk }),
    ...(value.field === undefined ? {} : { field: value.field }), ...(value.line === undefined ? {} : { line: value.line }),
  }))),
  acceptedFiles: z.array(z.object({
    file: z.string().min(1), layer: z.enum(["prd", "fsd", "tdd"]), batchId: z.string().min(1).nullable(),
    designFingerprint: z.string().regex(SHA256_PATTERN), source: layerSourceRefSchema,
    retainedEpoch: z.number().int().nonnegative().safe().optional(),
    confirmationIds: z.array(confirmationDigest).refine(ids => new Set(ids).size === ids.length).optional(),
    confirmationSources: z.array(z.object({ confirmationId: confirmationDigest, source: z.string().min(1),
      target: z.string().min(1).optional(), parentBatchId: z.string().regex(/^chg-[0-9a-f]{64}$/).optional() }).strict()).optional(),
  }).strict()),
  confirmations: z.array(layerConfirmationSchema).optional(),
}).strict();

function checkedLayerSourceRef(value: unknown, version: string, role: "base" | "accepted"): Protocol.Result<LayerSourceRef> {
  const parsed = layerSourceRefSchema.safeParse(value);
  if (!parsed.success) return failure("SOURCE_INVALID", "layer source reference is invalid");
  const source = parsed.data;
  const expected = role === "base" ? layerBasePath(version) : layerSourcePath(version, source.sha256);
  const ordinary = /^project-docs\/\.meta\/changes\/chg-[0-9a-f]{64}\.yaml$/.test(source.path);
  const assigned = source.path === expected || role === "base" && source.path === metaProjectPath(version) || role === "accepted" && ordinary;
  if (!assigned || source.selection !== undefined && (role !== "accepted" || !ordinary ||
      source.configurationRevision !== undefined || source.revision !== source.selection.revision)) {
    return failure("SOURCE_INVALID", "layer source reference is outside its version-owned location or selected revision", { file: source.path });
  }
  return success(source);
}

export function layerConfirmationId(state: Pick<LayerWorkingState, "version" | "instanceId">,
  ordinal: number, body: Omit<LayerConfirmationRecord, "id" | "invalidated">): Protocol.Sha256 {
  return lifecycleDomainHash("ait-layer-confirmation/1", { version: state.version, instanceId: state.instanceId, ordinal, ...body });
}

function checkedLayerWorkingState(value: unknown, version: string): Protocol.Result<LayerWorkingState> {
  if (!plainBusinessData(value)) return failure("SOURCE_INVALID", "layer current state is not finite business data");
  const parsed = layerWorkingStateSchema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return failure("SOURCE_INVALID", "layer current state is invalid: " + (first?.message ?? version), {
      file: lifecyclePath(version), ...(first === undefined ? {} : { field: first.path.map(String).join(".") }),
    });
  }
  const state: LayerWorkingState = parsed.data;
  if (state.base.selection !== undefined || state.version !== version || ![layerBasePath(version), metaProjectPath(version)].includes(state.base.path) ||
      (state.historyLength === 0) !== (state.historyHead === null))
    return failure("SOURCE_INVALID", "layer current state has inconsistent version, base or history identity", { file: lifecyclePath(version) });
  const confirmations = new Map<Protocol.Sha256, LayerConfirmationRecord>();
  const lastByLayer = new Map<Protocol.Layer, LayerConfirmationRecord>();
  for (const [ordinal, confirmation] of (state.confirmations ?? []).entries()) {
    const { id, invalidated: _invalidated, ...body } = confirmation;
    const previous = lastByLayer.get(body.layer);
    if (id !== layerConfirmationId(state, ordinal, body) || body.beforeIndex > body.afterIndex ||
        body.afterIndex > state.historyLength || (previous !== undefined &&
          (previous.afterIndex !== body.beforeIndex || previous.afterRevision !== body.beforeRevision))) {
      return failure("SOURCE_INVALID", "Layer confirmation has an invalid historical boundary", { file: lifecyclePath(version), field: "confirmations" });
    }
    confirmations.set(id, confirmation);
    lastByLayer.set(body.layer, confirmation);
  }
  const seen = new Set<string>(), sources = new Map<string, LayerSourceRef>();
  for (const accepted of state.acceptedFiles) {
    for (const id of accepted.confirmationIds ?? []) {
      const source = confirmations.get(id);
      if (source === undefined || layerRank(source.layer) >= layerRank(accepted.layer)) {
        return failure("SOURCE_INVALID", "Accepted file refers to an unknown or non-upstream layer confirmation", { file: accepted.file, field: "confirmationIds" });
      }
    }
    if (accepted.confirmationSources !== undefined) {
      const paired = new Set<Protocol.Sha256>();
      const declared = new Set(accepted.confirmationIds ?? []);
      const pairs = new Set<string>();
      for (const { confirmationId, source, target, parentBatchId } of accepted.confirmationSources) {
        const confirmation = confirmations.get(confirmationId);
        const key = canonicalJson([confirmationId, parentBatchId ?? null, source, target ?? null]);
        if (confirmation === undefined || layerRank(confirmation.layer) + 1 !== layerRank(accepted.layer) ||
            !source.startsWith("[" + confirmation.layer.toUpperCase() + "]-") ||
            target !== undefined && !target.startsWith("[" + accepted.layer.toUpperCase() + "]-") ||
            parentBatchId !== undefined && (accepted.layer !== "fsd" || target === undefined) ||
            pairs.has(key) || !declared.has(confirmationId)) {
          return failure("SOURCE_INVALID", "Accepted file has an unknown, duplicate or unrelated confirmed source", {
            file: accepted.file, chunk: source, field: "confirmationSources",
          });
        }
        pairs.add(key);
        paired.add(confirmationId);
      }
      if (paired.size !== declared.size) {
        return failure("SOURCE_INVALID", "Accepted file confirmation IDs differ from its exact source references", {
          file: accepted.file, field: "confirmationSources",
        });
      }
    }
    const parts = accepted.file.split("/");
    const key = process.platform === "win32" ? accepted.file.toLowerCase() : accepted.file;
    if (!accepted.file.startsWith(accepted.layer + "/") || !accepted.file.endsWith(".md") ||
        accepted.file.includes("\\") || accepted.file.includes("\0") ||
        parts.some((part) => part === "" || part === "." || part === ".." || part === ".git") || seen.has(key))
      return failure("SOURCE_INVALID", "layer accepted file has an invalid or duplicate identity", { file: accepted.file });
    seen.add(key);
    if (accepted.retainedEpoch !== undefined && accepted.retainedEpoch > state.epochs[accepted.layer])
      return failure("SOURCE_INVALID", "Accepted file has a future layer epoch", { file: accepted.file });
    if (accepted.batchId === null) {
      if (accepted.retainedEpoch === undefined)
        return failure("SOURCE_INVALID", "Retained specification has no acceptance epoch", { file: accepted.file });
      if (accepted.source.selection === undefined) {
        if (canonicalJson(accepted.source) !== canonicalJson(state.base))
          return failure("SOURCE_INVALID", "Retained specification must bind its existing version origin", { file: accepted.file });
        continue;
      }
      if (accepted.source.selection.file !== accepted.file)
        return failure("SOURCE_INVALID", "Retained source belongs to a different accepted file", { file: accepted.file });
    } else if (accepted.source.selection !== undefined) {
      return failure("SOURCE_INVALID", "An actual accepted batch must use its own recorded selection", { file: accepted.file });
    }
    const source = checkedLayerSourceRef(accepted.source, version, "accepted"); if (!source.ok) return source;
    if (accepted.batchId === null) continue;
    const previous = sources.get(source.data.path);
    if (previous !== undefined && canonicalJson(previous) !== canonicalJson(source.data))
      return failure("SOURCE_INVALID", "accepted files disagree about the same source identity", { file: accepted.file });
    sources.set(source.data.path, source.data);
  }
  return success(state);
}

/** A batch with no design decisions may record generation, reuse or phase facts. */
export function changesLayerDesign(batch: Specs.ChangeBatch): boolean {
  const changes = batch.changes, graph = changes.graph;
  return changes.decisions.length > 0 || graph.nodes.set.length > 0 || graph.nodes.remove.length > 0 ||
    graph.add.length > 0 || graph.remove.length > 0 || graph.artifactBindings.set.length > 0 || graph.artifactBindings.removeOwners.length > 0 ||
    graph.testCoverage.set.length > 0 || graph.testCoverage.removeTests.length > 0 ||
    graph.interfaceExports.set.length > 0 || graph.interfaceExports.remove.length > 0 ||
    graph.dependencyUses.set.length > 0 || graph.dependencyUses.remove.length > 0 || changes.continuation !== undefined ||
    changes.testInputCorrection !== undefined || (changes.migration?.chunks.length ?? 0) > 0 || (changes.migration?.auxiliary_files.length ?? 0) > 0;
}

export async function readLayerCurrentHistory(project: Protocol.ProjectContext, version: string): Protocol.AsyncResult<Specs.ChangeHistory | null> {
  const records = layerSourceReadScope.getStore()?.reads?.history;
  const result = await readLayerHistorySource(project, version, records);
  return records === undefined ? result : structuredClone(result);
}

function readLayerHistorySource(project: Protocol.ProjectContext, version: string,
  records = layerSourceReadScope.getStore()?.reads?.history): Protocol.AsyncResult<Specs.ChangeHistory | null> {
  const file = "project-docs/.meta/spec-history/" + version + ".json";
  return readLayerSourceOnce(records, project, version, file, () => loadLayerCurrentHistory(project, version));
}

function loadLayerCurrentHistory(project: Protocol.ProjectContext, version: Protocol.VersionId): Protocol.AsyncResult<Specs.ChangeHistory | null> {
  return readVersionHistorySource(project, version);
}

function fsdDesignOwners(batch: Specs.ChangeBatch): string[] {
  return [...batch.changes.decisions.filter(decision => decision.action !== "keep").map(decision => decision.id),
    ...layerGraphChanges(batch.changes.graph).map(change => change.owner)];
}

/** A restored batch can also contain superseded members. Follow only its last effective FSD owner. */
function reconfirmedFsdSources(state: LayerWorkingState, batches: readonly Specs.ChangeBatch[]): Map<string, Map<string, string>> {
  const records = (state.confirmations ?? []).filter(record => record.layer === "fsd");
  const result = new Map<string, Map<string, string>>();
  if (!records.some(record => record.invalidated) || !records.some(record => !record.invalidated)) return result;
  const latest = new Map<string, string>();
  const positions = new Map<string, number>();
  for (const [index, batch] of batches.entries()) {
    if (batch.validation.stage !== "fsd" || !ordinaryLayerSourceBatch(batch)) continue;
    positions.set(batch.id, index);
    for (const source of fsdDesignOwners(batch)) latest.set(source, batch.id);
  }
  const owners = new Map<string, string[]>();
  for (const [source, batch] of latest) {
    const list = owners.get(batch) ?? [];
    list.push(source);
    owners.set(batch, list);
  }
  const restored = new Map<string, { id: string; digest: string }>();
  for (const record of records) if (!record.invalidated) for (const change of record.changes) {
    if ((positions.get(change.id) ?? Infinity) < record.beforeIndex) restored.set(change.id, { id: record.id, digest: change.sha256 });
  }
  for (const record of records) for (const change of record.changes) {
    const active = restored.get(change.id);
    if (active === undefined || change.sha256 !== active.digest || !record.invalidated && record.id !== active.id) continue;
    for (const source of owners.get(change.id) ?? []) {
      const entries = result.get(record.id) ?? new Map<string, string>();
      entries.set(source, active.id);
      result.set(record.id, entries);
    }
  }
  return result;
}

/** Preserve completed target decisions across an identical, authenticated FSD source. */
function rebindReconfirmedTddSources(state: LayerWorkingState, history: Specs.ChangeHistory | null): LayerWorkingState {
  const invalidated = new Set((state.confirmations ?? []).filter(record => record.layer === "fsd" && record.invalidated).map(record => record.id));
  if (!state.acceptedFiles.some(file => file.layer === "tdd" && file.confirmationIds?.some(id => invalidated.has(id)))) return state;
  const restored = reconfirmedFsdSources(state, history?.batches ?? []);
  let changed = false;
  const acceptedFiles = state.acceptedFiles.map(file => {
    if (file.layer !== "tdd" || file.confirmationSources === undefined) return file;
    let rebound = false;
    const facts = file.confirmationSources.map(fact => {
      const id = fact.target === undefined || fact.parentBatchId !== undefined ? undefined : restored.get(fact.confirmationId)?.get(fact.source);
      if (id === undefined || id === fact.confirmationId) return fact;
      rebound = true;
      return { ...fact, confirmationId: id };
    });
    if (!rebound) return file;
    changed = true;
    const confirmationSources = [...new Map(facts.map(fact => [canonicalJson(fact), fact])).values()];
    return { ...file, confirmationSources, confirmationIds: [...new Set(confirmationSources.map(fact => fact.confirmationId))].sort(compareStr) };
  });
  return changed ? { ...state, acceptedFiles } : state;
}

function acceptedConfirmationSources(state: LayerWorkingState): Map<Protocol.Sha256, { file: Protocol.SpecFile; source: Protocol.ChunkId }[]> {
  const byConfirmation = new Map<Protocol.Sha256, { file: Protocol.SpecFile; source: Protocol.ChunkId }[]>();
  const seen = new Set<string>();
  for (const { file, confirmationSources } of state.acceptedFiles) for (const { confirmationId, source } of confirmationSources ?? []) {
    const key = canonicalJson([file, confirmationId, source]);
    if (seen.has(key)) continue;
    seen.add(key);
    const members = byConfirmation.get(confirmationId) ?? [];
    members.push({ file, source });
    byConfirmation.set(confirmationId, members);
  }
  return byConfirmation;
}

export function checkLayerWorkingHistory(state: LayerWorkingState, history: Specs.ChangeHistory | null): Protocol.Result<null> {
  const batches = history?.batches ?? [], file = lifecyclePath(state.version);
  if (state.historyLength > batches.length || (state.historyLength > 0 && batches[state.historyLength - 1]?.id !== state.historyHead) ||
      (state.historyLength > 0 && batches[state.historyLength - 1]?.candidateSemanticRevision !== state.semanticRevision))
    return failure("SOURCE_INVALID", "layer current state does not match its accepted design history", { file, field: "historyHead" });
  const ids = new Map<string, number>();
  for (let index = 0; index < batches.length; index++) {
    const batch = batches[index]!, { id, ...body } = batch;
    const actual = hashChangeBatch(body); if (!actual.ok) return actual;
    if (ids.has(id) || id !== "chg-" + actual.data)
      return failure("SOURCE_INVALID", "layer current history has a duplicate or invalid batch identity", { file, field: "history" });
    ids.set(id, index);
    if (index >= state.historyLength && changesLayerDesign(batch))
      return failure("SOURCE_INVALID", "layer current state has an unregistered design change", { file, field: "historyLength" });
  }
  for (const accepted of state.acceptedFiles) for (const entry of accepted.confirmationSources ?? []) {
    if (entry.parentBatchId === undefined) continue;
    const parentIndex = ids.get(entry.parentBatchId);
    if (parentIndex === undefined || parentIndex >= state.historyLength) {
      return failure("SOURCE_MISSING", "Accepted target refers to a missing parent responsibility batch", { file: accepted.file });
    }
    const parent = batches[parentIndex]!;
    if (!ordinaryLayerSourceBatch(parent) || parent.validation.stage !== "fsd") {
      return failure("SOURCE_INVALID", "Accepted target refers to an unrelated parent responsibility batch", { file: accepted.file });
    }
  }
  const acceptedSources = acceptedConfirmationSources(state);
  const confirmedLayers = new Set<Protocol.Layer>();
  for (const confirmation of state.confirmations ?? []) {
    const references = acceptedSources.get(confirmation.id);
    const members = new Set<Protocol.ChunkId>();
    if (confirmation.changes.length === 0 && (confirmation.beforeIndex !== confirmation.afterIndex ||
        confirmation.beforeRevision !== confirmation.afterRevision)) {
      return failure("SOURCE_INVALID", "Empty layer confirmation cannot change its historical boundary", { file, field: "confirmations" });
    }
    const canCarryChanges = confirmedLayers.has(confirmation.layer) && (confirmation.layer === "fsd" ||
      confirmation.layer === "tdd" && state.base.configurationRevision === undefined);
    let previous = canCarryChanges ? -1 : confirmation.beforeIndex - 1;
    for (const change of confirmation.changes) {
      const index = ids.get(change.id);
      if (index === undefined) return failure("SOURCE_MISSING", "Confirmed change is missing from this version's ordinary history", { file, field: change.id });
      const batch = batches[index]!;
      if (index <= previous || index >= confirmation.afterIndex || !ordinaryLayerSourceBatch(batch) ||
          batch.validation.stage !== confirmation.layer || index < confirmation.beforeIndex && !changesLayerDesign(batch)) {
        return failure("SOURCE_INVALID", "Confirmed changes do not belong to their recorded layer boundary", { file, field: change.id });
      }
      if (references !== undefined) {
        const owned = index >= confirmation.beforeIndex ? batchTouchedIds(batch) : confirmation.layer === "fsd" ? fsdDesignOwners(batch) : [];
        for (const member of owned) members.add(member);
      }
      previous = index;
    }
    const missing = references?.find(({ source }) => !members.has(source));
    if (missing !== undefined) {
      return failure("SOURCE_INVALID", "Accepted source does not belong to the referenced layer confirmation", {
        file: missing.file, chunk: missing.source, field: "confirmationSources",
      });
    }
    if (confirmation.changes.length > 0) {
      const carriedOnly = previous < confirmation.beforeIndex;
      if (carriedOnly ? confirmation.beforeIndex !== confirmation.afterIndex || confirmation.beforeRevision !== confirmation.afterRevision
        : previous + 1 !== confirmation.afterIndex || batches[previous]!.candidateSemanticRevision !== confirmation.afterRevision) {
        return failure("SOURCE_INVALID", "Layer confirmation after-state differs from its final accepted change", { file, field: confirmation.id });
      }
    }
    confirmedLayers.add(confirmation.layer);
  }
  for (const accepted of state.acceptedFiles) {
    const retained = accepted.batchId === null && accepted.source.selection !== undefined;
    if (accepted.batchId === null && !retained) continue;
    const anchor = accepted.batchId ?? path.posix.basename(accepted.source.path, ".yaml");
    const index = ids.get(anchor);
    if (index === undefined || index >= state.historyLength || (retained
      ? !ordinaryLayerSourceBatch(batches[index]!) || accepted.source.selection?.sourceRevision !== batches[index]!.candidateSemanticRevision
      : batches[index]!.validation.stage !== accepted.layer))
      return failure("SOURCE_INVALID", "accepted file does not belong to its recorded design batch", { file: accepted.file, field: "batchId" });
  }
  return success(null);
}

function decodeInlineLayerLifecycle(value: unknown, project: Protocol.ProjectContext, version: string, file: string):
Protocol.Result<LayerLifecycleState> {
  if (!exactJson(value, ["schema", "version", "instanceId", "epochs", "originalRequest", "base"]) ||
      value.schema !== "ait-layer-lifecycle/2" || value.version !== version ||
      !exactJson(value.base, ["semantic", "storage", "policy", "profileState", "history", "revision"]))
    return failure("SOURCE_INVALID", "layer lifecycle has an invalid historical business shape", { file });
  const base = decodeCheckpointSnapshot({ schema: CHECKPOINT_SCHEMA, version, layer: "start", phase: "empty",
    mutationRevision: String(value.base.revision), snapshot: value.base as unknown as EncodedBaseSnapshot }, project, file);
  if (!base.ok) return base;
  const parsed = LayerLifecycleStateSchema.safeParse({ ...value, base: base.data });
  return parsed.success && sameVersionRef(base.data.semantic.version, { kind: "version", id: version })
    ? success(parsed.data) : failure("SOURCE_INVALID", "layer lifecycle base belongs to another version", { file });
}

function isGenericPendingImpact(issue: Protocol.Issue): issue is Protocol.Issue & { chunk: Protocol.ChunkId; file: Protocol.SpecFile } {
  return issue.code === "IMPACT_PENDING" && issue.severity === "warning" && issue.field === "impact" &&
    issue.line === undefined && issue.chunk !== undefined && issue.file !== undefined &&
    issue.message === `Affected specification ${issue.chunk} requires an explicit downstream decision.`;
}

function matchesSavedNode(value: unknown, node: Specs.NodeFact): boolean {
  return value !== null && typeof value === "object" &&
    Object.entries(node).every(([key, field]) => (value as Record<string, unknown>)[key] === field);
}

/** Prove the ordinary TDD addition and its one permissible change to confirmed coverage. */
async function provesDownwardTddAddition(project: Protocol.ProjectContext, state: LayerWorkingState, batch: Specs.ChangeBatch,
  beforeRevision: Specs.SemanticRevision, nodes: Map<Protocol.ChunkId, Specs.NodeFact>, coverage: Map<Protocol.ChunkId, Specs.TestCoverage>,
  confirmed: ReadonlySet<Protocol.ChunkId>, acceptedBatches: readonly Specs.ChangeBatch[]): Promise<boolean> {
  const sourcePath = `project-docs/.meta/changes/${batch.id}.yaml`;
  const accepted = state.acceptedFiles.find(entry => entry.layer === "tdd" && entry.source.path === sourcePath &&
    (entry.batchId === batch.id || entry.batchId === null && entry.source.selection?.sourceRevision === batch.candidateSemanticRevision));
  if (accepted === undefined || !ordinaryLayerSourceBatch(batch) || batch.validation.stage !== "tdd") return false;
  const { file, source } = accepted;
  const { decisions, graph, continuation } = batch.changes;
  const born = new Map(graph.nodes.set.map(node => [node.id, node]));
  const edge = graph.add[0], root = edge === undefined ? undefined : born.get(edge.dst);
  if (continuation !== undefined || born.size !== graph.nodes.set.length || decisions.length !== born.size ||
      decisions.some(decision => decision.action !== "add" || decision.placement.file !== file || !born.has(decision.id)) ||
      [...born.values()].some(node => node.layer !== "tdd" || node.file !== file || !matchesSavedNode(nodes.get(node.id), node)) ||
      graph.add.length !== 1 || edge?.rel !== "details" || root?.role !== "root" || root.containingChunk !== null ||
      !confirmed.has(edge.src) || nodes.get(edge.src)?.role !== "responsibility" ||
      graph.nodes.remove.length + graph.remove.length + graph.artifactBindings.removeOwners.length + graph.testCoverage.removeTests.length +
        graph.interfaceExports.set.length + graph.interfaceExports.remove.length + graph.dependencyUses.set.length + graph.dependencyUses.remove.length !== 0 ||
      graph.artifactBindings.set.some(binding => !born.has(binding.owner))) return false;
  const actual = await readSourceChange(project, state.version, batch.id, acceptedBatches);
  if (!actual.ok) return false;
  const { before, after, record, bytes } = actual.data;
  const selection = after.selection;
  if (record.target !== file || source.sha256 !== sha256Bytes(bytes) ||
      selection === undefined || selection === null || !Array.isArray(selection.files) || !selection.files.includes(file) ||
      (source.selection === undefined && source.revision !== selection.revision) ||
      record.base_hash !== batch.baseRevision || before.beforeRevision !== beforeRevision ||
      after.afterRevision !== batch.candidateSemanticRevision) return false;

  const edgeKey = canonicalJson([edge.rel, edge.src, edge.dst]);
  const expectedRows = {
    documents: [file], chunks: [...born.keys()], edges: [edgeKey],
    artifacts: graph.artifactBindings.set.map(binding => binding.owner), testCoverage: graph.testCoverage.set.map(row => row.test),
  };
  const groups = Object.entries(expectedRows).filter(([, keys]) => keys.length > 0);
  for (const { rows } of [before, after]) {
    if (!exactJson(rows, groups.map(([group]) => group)) || groups.some(([group, keys]) => !exactJson(rows[group], keys))) return false;
  }
  const document = after.rows.documents?.[file];
  if (before.rows.documents?.[file] !== null || !exactJson(document, ["file", "content"]) ||
      document.file !== file || typeof document.content !== "string" || before.rows.edges?.[edgeKey] !== null ||
      canonicalJson(after.rows.edges?.[edgeKey]) !== canonicalJson(edge) ||
      [...born.values()].some(node => before.rows.chunks?.[node.id] !== null || !matchesSavedNode(after.rows.chunks?.[node.id], node)) ||
      graph.artifactBindings.set.some(binding => before.rows.artifacts?.[binding.owner] !== null ||
        canonicalJson(after.rows.artifacts?.[binding.owner]) !== canonicalJson(binding))) return false;

  for (const id of born.keys()) nodes.delete(id);
  const existing = new Set(nodes.keys());
  for (const row of graph.testCoverage.set) {
    const prior = before.rows.testCoverage?.[row.test];
    const stored = SpecsTestCoverageSchema.safeParse(after.rows.testCoverage?.[row.test]);
    if (!stored.success || !sameCoverageRecord(row, coverage.get(row.test)) || !sameCoverageRecord(row, stored.data)) return false;
    if (born.has(row.test) && prior === null) {
      coverage.delete(row.test);
      continue;
    }
    const saved = SpecsTestCoverageSchema.safeParse(prior);
    if (!saved.success || saved.data.test !== row.test || sameCoverageRecord(saved.data, row) ||
        !lockedCoverageBirthAllowed({ batch, coverage: row, previous: saved.data, graphSchema: "ait-specgraph/2",
          locked: confirmed, existing, currentNodes: nodes, newNodes: born })) return false;
    coverage.set(row.test, saved.data);
  }
  return true;
}

/** Remove the old reverse-impact diagnostic only when its confirmed FSD target and TDD suffix are proved. */
async function projectLegacyFsdPending(project: Protocol.ProjectContext, state: LayerWorkingState,
  history: Specs.ChangeHistory | null, indexed?: IndexedView): Promise<LayerWorkingState> {
  if (state.base.configurationRevision === undefined || history === null) return state;
  const candidates = state.pending.filter(isGenericPendingImpact).filter(issue => issue.file.startsWith("fsd/"));
  const confirmation = [...(state.confirmations ?? [])].reverse().find(record => record.layer === "fsd");
  if (candidates.length === 0 || confirmation === undefined || confirmation.invalidated || confirmation.changes.length === 0 ||
      confirmation.afterIndex >= state.historyLength) return state;
  const active = await readLayerActiveVersion(project);
  if (!active.ok || active.data.version !== state.version) return state;
  const metadata = await readVersionMetaState(project, state.version);
  if (!metadata.ok) return state;
  const { meta } = metadata.data, lifecycle = meta.lifecycle;
  if (isMerged(meta) || meta.projection !== "indexed/1" || phaseRank(meta.phase as Protocol.Phase) < phaseRank("fsd-confirm") ||
      lifecycle?.protocol !== "spec-lifecycle/2" || lifecycle.baseRevision !== state.base.revision ||
      !validateLifecycleAgainstHistory(lifecycle, history).ok) return state;
  const committed = new Set(lifecycle.committedBatchIds), invalidated = new Set(lifecycle.invalidatedBatchIds);
  const effective = (id: string) => committed.has(id) && !invalidated.has(id);
  if (confirmation.changes.some(change => !effective(change.id))) return state;

  const batches = history.batches;
  const refs = new Map(confirmation.changes.map(change => [change.id, change.sha256]));
  const members = new Map<Protocol.ChunkId, { node: Specs.NodeFact; batch: Specs.ChangeBatch; sha256: string }>();
  for (const batch of batches.slice(confirmation.beforeIndex, confirmation.afterIndex)) {
    const sha256 = refs.get(batch.id);
    if (sha256 === undefined) continue;
    for (const id of batch.changes.graph.nodes.remove) members.delete(id);
    for (const node of batch.changes.graph.nodes.set) if (node.layer === "fsd") members.set(node.id, { node, batch, sha256 });
  }
  if (!candidates.some(issue => members.get(issue.chunk)?.node.file === issue.file)) return state;
  const observed = indexed === undefined
    ? await readMutationSnapshot({ project, version: { kind: "version", id: state.version }, scope: { ids: [], files: [] },
        expectedMutationRevision: lifecycle.mutationRevision })
    : success(indexed);
  if (!observed.ok) return state;
  const { graph, business } = observed.data, migration = business.migration;
  const currentBatches = observed.data.history?.batches;
  if (graph.graphSchema !== "ait-specgraph/2" || migration?.sourceProfile !== "spec-evolution/1" ||
      migration.sourceGraphSchema !== "ait-specgraph/1" || migration.targetGraphSchema !== "ait-specgraph/2" ||
      currentBatches === undefined || currentBatches.length !== batches.length ||
      batches.some((batch, index) => currentBatches[index]?.id !== batch.id)) return state;
  const current = new Map(graph.nodes.map(node => [node.id, node]));
  const nodes = new Map(current), coverage = new Map(graph.testCoverage.map(row => [row.test, row]));
  const confirmed = new Set([...members].filter(([id, { node }]) => matchesSavedNode(current.get(id), node)).map(([id]) => id));
  let proven = false;
  for (let index = batches.length - 1; index >= confirmation.afterIndex; index--) {
    const batch = batches[index]!;
    if (!changesLayerDesign(batch)) continue;
    if (invalidated.has(batch.id) || !(await provesDownwardTddAddition(project, state, batch, batches[index - 1]!.candidateSemanticRevision,
      nodes, coverage, confirmed, batches))) return state;
    proven = true;
  }
  if (!proven) return state;

  const dispositions = new Map(migration.dispositions.chunks.map(entry => [entry.source_id, entry]));
  const originals = new Map<Protocol.ChunkId, Pick<Specs.Chunk, "id" | "file" | "layer" | "source">>(
    migration.sourceChunks.map(chunk => [chunk.id, chunk]));
  const references = observed.data.migrationSourceReferences ?? [];
  if (references.length > 0) {
    const original = await readMutationSnapshot({ project, version: { kind: "baseline" }, selection: { chunks: [], files: [] } });
    if (!original.ok) return state;
    const documents = new Map(original.data.view.index.documents.map(document => [document.file, document.sha256]));
    const selected = new Map(references.map(reference => [reference.file, reference]));
    if (references.some(reference => reference.version.kind !== "baseline" || documents.get(reference.file) !== reference.sha256))
      return state;
    const layers = new Map(original.data.view.graph.nodes.map(node => [node.id, node.layer]));
    for (const { id, file, range } of original.data.view.index.chunks) {
      const reference = selected.get(file), layer = layers.get(id);
      if (reference === undefined || layer === undefined) continue;
      originals.set(id, { id, file, layer, source: { chunk: id, file, sha256: range.sha256, version: reference.version } });
    }
  }
  const unresolvedFiles = new Set([...originals.values()].filter(chunk => chunk.layer === "fsd" &&
    dispositions.get(chunk.id)?.before_hash !== chunk.source.sha256).map(chunk => chunk.file));
  const origins = business.continuation?.origins ?? [];
  const continuationSlices = new Set(origins.map(origin => origin.sourceSliceId));
  const retiring = business.retiring.filter(slice => {
    // The original bytes of a completed migration replacement are retained as a slice.
    if (slice.sourceRevision !== migration.observation.specRevision || continuationSlices.has(slice.id) ||
        slice.obligations.length > 0 || slice.roots.length === 0) return true;
    const saved = new Map(slice.chunks.map(chunk => [chunk.id, chunk]));
    return !slice.roots.every(id => {
      const original = originals.get(id), root = saved.get(id), disposition = dispositions.get(id);
      return original !== undefined && root !== undefined && root.file === original.file &&
        canonicalJson(root.source) === canonicalJson(original.source) &&
        disposition?.action === "replace" && disposition.before_hash === original.source.sha256 &&
        disposition.target_ids.length > 0 && disposition.target_ids.every(target => current.has(target));
    });
  }).flatMap(slice => slice.chunks);
  const relatedFiles = new Set([...origins.map(origin => origin.file), ...retiring.map(chunk => chunk.file)]);
  const retiringIds = new Set(retiring.map(chunk => chunk.id));
  for (const binding of business.retirementBindings ?? []) {
    // A compact binding already authenticates its original documents and members.
    const replaced = binding.obligations.length === 0 && binding.roots.every(id => {
      const original = originals.get(id), disposition = dispositions.get(id);
      return original !== undefined && disposition?.action === "replace" &&
        disposition.before_hash === original.source.sha256 && disposition.target_ids.length > 0 &&
        disposition.target_ids.every(target => current.has(target));
    });
    if (replaced) continue;
    for (const { file } of binding.documents) relatedFiles.add(file);
    for (const id of binding.chunkIds ?? binding.roots) retiringIds.add(id);
  }
  const selected = new Map<string, typeof candidates>();
  for (const issue of candidates) {
    const member = members.get(issue.chunk), original = originals.get(issue.chunk), disposition = dispositions.get(issue.chunk);
    if (!confirmed.has(issue.chunk) || member === undefined || member.node.file !== issue.file ||
        original === undefined || original.file !== issue.file || original.layer !== "fsd" ||
        unresolvedFiles.has(issue.file) || relatedFiles.has(issue.file) || retiringIds.has(issue.chunk) ||
        !disposition?.target_ids.includes(issue.chunk)) continue;
    const issues = selected.get(member.batch.id) ?? [];
    issues.push(issue);
    selected.set(member.batch.id, issues);
  }
  const obsolete = new Set<Protocol.Issue>();
  for (const [id, issues] of selected) {
    const actual = await readSourceChange(project, state.version, id, batches);
    const { batch, sha256 } = members.get(issues[0]!.chunk)!;
    if (!actual.ok || sha256Bytes(actual.data.bytes) !== sha256 || actual.data.record.base_hash !== batch.baseRevision ||
        actual.data.after.afterRevision !== batch.candidateSemanticRevision) continue;
    for (const issue of issues) {
      if (matchesSavedNode(actual.data.after.rows.chunks?.[issue.chunk], members.get(issue.chunk)!.node)) obsolete.add(issue);
    }
  }
  return obsolete.size === 0 ? state : { ...state, pending: state.pending.filter(issue => !obsolete.has(issue)) };
}

function fixedLayerProjectionState(state: LayerWorkingState) {
  return { ...state, pending: [], acceptedFiles: state.acceptedFiles.map(({ confirmationIds: _ids, confirmationSources: _sources, ...design }) => design) };
}

function layerPendingProjectionIdentity(project: Protocol.ProjectContext, before: Uint8Array, state: LayerWorkingState): Protocol.Sha256 {
  return lifecycleDomainHash("ait-layer-pending-projection/1", { project, before: sha256Bytes(before), state });
}

type LayerStateSource = Exclude<Foundation.FileState, { state: "loaded" }> |
  ({ state: "loaded"; bytes: Uint8Array } & (
    { kind: "inline"; value: LayerLifecycleState } | { kind: "current"; value: LayerWorkingState }));

interface LayerSourceReads {
  activeVersion: Map<string, Protocol.AsyncResult<ActiveVersionIdentity>>;
  metadata: Map<string, Protocol.AsyncResult<VersionMetaState>>;
  history: Map<string, Protocol.AsyncResult<Specs.ChangeHistory | null>>;
  lifecycle: Map<string, Protocol.AsyncResult<LayerStateSource>>;
  changes: Map<string, Protocol.AsyncResult<SavedLayerChange>>;
}

const layerSourceReadScope = new AsyncLocalStorage<{ reads: LayerSourceReads | undefined }>();

/** Share source reads through nested calls during one read-only phase. */
export async function withLayerSourceReads<T>(read: () => Promise<T>): Promise<T> {
  return withVersionHistoryReads(async () => {
    if (layerSourceReadScope.getStore()?.reads !== undefined) return read();
    const scope: { reads: LayerSourceReads | undefined } = {
      reads: { activeVersion: new Map(), metadata: new Map(), history: new Map(), lifecycle: new Map(), changes: new Map() },
    };
    try {
      return await layerSourceReadScope.run(scope, read);
    } finally {
      scope.reads = undefined;
    }
  });
}

function readLayerSourceOnce<T>(
  records: Map<string, Protocol.AsyncResult<T>> | undefined,
  project: Protocol.ProjectContext, version: Protocol.VersionId | null, file: Protocol.ProjectPath, read: () => Protocol.AsyncResult<T>,
): Protocol.AsyncResult<T> {
  if (records === undefined) return read();
  const key = JSON.stringify([pathIdentity(project.cwd), pathIdentity(project.docsRoot), pathIdentity(project.metaRoot), version, file]);
  const previous = records.get(key);
  if (previous !== undefined) return previous;
  const pending = read();
  records.set(key, pending);
  return pending;
}

export async function readLayerActiveVersion(project: Protocol.ProjectContext): Protocol.AsyncResult<ActiveVersionIdentity> {
  const records = layerSourceReadScope.getStore()?.reads?.activeVersion;
  const result = await readLayerSourceOnce(records, project, null, VERSION_META_ROOT, () => readActiveVersionIdentity({ project }));
  return records === undefined ? result : structuredClone(result);
}

async function loadLayerStateSource(project: Protocol.ProjectContext, version: string, file: string):
Protocol.AsyncResult<LayerStateSource> {
  const read = await readBytes({ scope: { root: project.cwd }, path: file }); if (!read.ok) return read;
  if (read.data.state !== "loaded") return success(read.data);
  const { bytes } = read.data;
  const decoded = decodeRecord({ format: "json", bytes }); if (!decoded.ok) return decoded;
  const { value } = decoded.data;
  if (value !== null && typeof value === "object" && "schema" in value && value.schema === "ait-layer-lifecycle/2") {
    const inline = decodeInlineLayerLifecycle(value, project, version, file);
    return inline.ok ? success({ state: "loaded", kind: "inline", value: inline.data, bytes }) : inline;
  }
  const current = checkedLayerWorkingState(value, version);
  return current.ok ? success({ state: "loaded", kind: "current", value: current.data, bytes }) : current;
}

export type LayerStateRecord = { kind: "inline"; state: LayerLifecycleState; before: Uint8Array } |
  { kind: "current"; capture: LayerWorkingCapture; history: Specs.ChangeHistory | null };
export async function readLayerStateRecord(project: Protocol.ProjectContext, version: string, history?: Specs.ChangeHistory | null,
  indexed?: IndexedView, projection: "current" | "stored" = "current"):
Protocol.AsyncResult<LayerStateRecord> {
  const file = lifecyclePath(version);
  const records = layerSourceReadScope.getStore()?.reads?.lifecycle;
  const read = await readLayerSourceOnce(records, project, version, file, () => loadLayerStateSource(project, version, file));
  if (!read.ok) return records === undefined ? read : structuredClone(read);
  if (read.data.state === "unreadable") return failure("READ_FAILED", read.data.issue.message, { file, issues: [{ ...read.data.issue }] });
  if (read.data.state === "absent") return failure("SOURCE_MISSING", "version has no current layer business state", { file });
  if (read.data.kind === "inline") {
    const state = records === undefined ? read.data.value : structuredClone(read.data.value);
    return success({ kind: "inline", state, before: new Uint8Array(read.data.bytes) });
  }
  const currentHistory = history === undefined ? await readLayerCurrentHistory(project, version) : success(history);
  if (!currentHistory.ok) return currentHistory;
  const valid = checkLayerWorkingHistory(read.data.value, currentHistory.data); if (!valid.ok) return valid;
  const state = records === undefined ? read.data.value : structuredClone(read.data.value);
  const before = new Uint8Array(read.data.bytes);
  // The status reader only needs recorded confirmation boundaries.
  if (projection === "stored") return success({ kind: "current", history: currentHistory.data, capture: { state, before } });
  const pending = await projectLegacyFsdPending(project, state, currentHistory.data, indexed);
  let projected = pending;
  const rebound = rebindReconfirmedTddSources(pending, currentHistory.data);
  if (rebound !== pending) {
    const meta = await readVersionMetaState(project, version); if (!meta.ok) return meta;
    if (!isMerged(meta.data.meta) && meta.data.meta.projection === "indexed/1") {
      const view = indexed === undefined ? await readMutationSnapshot({ project, version: { kind: "version", id: version }, scope: { ids: [], files: [] } }) : success(indexed);
      if (!view.ok) return view;
      if (view.data.graph.graphSchema === "ait-specgraph/2") projected = rebound;
    }
  }
  const capture: LayerWorkingCapture = { state: projected, before };
  if (projected !== state) {
    Object.defineProperty(capture, layerPendingProjection, { value: layerPendingProjectionIdentity(project, before, projected) });
  }
  return success<LayerStateRecord>({ kind: "current", history: currentHistory.data, capture });
}

function checkLayerSemanticObservation(project: Protocol.ProjectContext, version: Protocol.VersionId,
  snapshot: Specs.Snapshot, state: LayerWorkingState, lifecycle?: Lifecycle): Protocol.Result<null> {
  if (!sameProjectContext(snapshot.project, project) || !sameVersionRef(snapshot.version, { kind: "version", id: version }) ||
      snapshot.revision !== state.semanticRevision) {
    return failure("STALE_INPUT", "Layer confirmation observation differs from the current version");
  }
  if (lifecycle !== undefined && lifecycle.protocol === "spec-lifecycle/2" && state.base.revision !== lifecycle.baseRevision) {
    return failure("SOURCE_INVALID", "Observed layer source differs from its version base", { file: lifecyclePath(version) });
  }
  return success(null);
}

/** Bind an already validated read-only design to its real version history. */
export async function readLayerSemanticObservation(input: { project: Protocol.ProjectContext; version: Protocol.VersionId;
  snapshot: Specs.Snapshot }): Protocol.AsyncResult<LayerSemanticObservation> {
  try {
    if (!exactJson(input, ["project", "version", "snapshot"]) || typeof input.snapshot?.revision !== "string" ||
        !SHA256_PATTERN.test(input.snapshot.revision)) {
      return failure("USAGE_ERROR", "Layer observation requires a project, version and semantic snapshot");
    }
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const state = await readLayerStateRecord(project.data, version.data); if (!state.ok) return state;
    if (state.data.kind !== "current")
      return failure("SOURCE_MISSING", "Version has no ordinary layer history", { file: lifecyclePath(version.data) });
    const checked = checkLayerSemanticObservation(project.data, version.data, input.snapshot, state.data.capture.state);
    return checked.ok ? success({ semantic: input.snapshot, history: state.data.history }) : checked;
  } catch (error) { return caughtFailure(error, "cannot read layer semantic observation"); }
}

export async function readLayerWorkingState(input: { project: Protocol.ProjectContext; version: Protocol.VersionId }, observed?: IndexedView):
Protocol.AsyncResult<LayerWorkingCapture | null> {
  try {
    if (!exactJson(input, ["project", "version"])) return failure("USAGE_ERROR", "layer working state requires project and version");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    if (observed !== undefined && (!sameProjectContext(observed.project, project.data) ||
        !sameVersionRef(observed.version, { kind: "version", id: version.data }))) {
      return failure("SOURCE_INVALID", "Layer working observation belongs to another project or version");
    }
    const read = await readLayerStateRecord(project.data, version.data, observed?.history, observed);
    return read.ok ? success(read.data.kind === "current" ? read.data.capture : null) : read;
  } catch (error) { return caughtFailure(error, "cannot read layer working state"); }
}

export function planLayerWorkingState(input: { project: Protocol.ProjectContext; capture: LayerWorkingCapture; state: LayerWorkingState }):
Protocol.Result<Foundation.WriteSet> {
  try {
    if (!exactJson(input, ["project", "capture", "state"]) || !exactJson(input.capture, ["state", "before"]) || !(input.capture.before instanceof Uint8Array))
      return failure("USAGE_ERROR", "layer working state plan requires its current capture and next state");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.state?.version); if (!version.ok) return version;
    const current = checkedLayerWorkingState(input.capture.state, version.data); if (!current.ok) return current;
    const next = checkedLayerWorkingState(input.state, version.data); if (!next.ok) return next;
    const decoded = decodeRecord({ format: "json", bytes: input.capture.before }); if (!decoded.ok) return decoded;
    const saved = checkedLayerWorkingState(decoded.data.value, version.data); if (!saved.ok) return saved;
    const sameCapture = canonicalJson(saved.data) === canonicalJson(current.data) ||
      (input.capture[layerPendingProjection] !== undefined &&
        input.capture[layerPendingProjection] === layerPendingProjectionIdentity(project.data, input.capture.before, current.data) &&
        canonicalJson(fixedLayerProjectionState(current.data)) === canonicalJson(fixedLayerProjectionState(saved.data)));
    if (!sameCapture || next.data.instanceId !== current.data.instanceId ||
        canonicalJson(next.data.base) !== canonicalJson(current.data.base) || next.data.historyLength < current.data.historyLength ||
        (next.data.historyLength === current.data.historyLength && (next.data.historyHead !== current.data.historyHead || next.data.semanticRevision !== current.data.semanticRevision)) ||
        (current.data.originalRequest !== null && canonicalJson(current.data.originalRequest) !== canonicalJson(next.data.originalRequest)) ||
        (["prd", "fsd", "tdd"] as const).some((layer) => next.data.epochs[layer] < current.data.epochs[layer]))
      return failure("MUTATION_CONFLICT", "layer current plan changes its fixed version source or business continuity");
    const bytes = encodeCanonicalJson(next.data);
    return success({ scope: { root: project.data.cwd }, changes: Buffer.from(bytes).equals(Buffer.from(input.capture.before)) ? [] : [
      writeForBytes(lifecyclePath(version.data), { state: "loaded", sha256: sha256Bytes(input.capture.before) }, bytes),
    ] });
  } catch (error) { return caughtFailure(error, "cannot plan layer working state"); }
}

interface EncodedLayerBase { schema: "ait-layer-base/1"; version: string; instanceId: string; snapshot: EncodedBaseSnapshot; }
interface ReferencedLayerBase {
  schema: "ait-layer-base/2"; version: string; instanceId: string; source: LayerSourceRef;
  storage: Omit<Specs.StorageSnapshot, "project" | "entries"> & { entries: (
    { path: string; key: Specs.StorageKey; state: "absent" } |
    ({ path: string; key: Specs.StorageKey; state: "loaded"; sha256: string } &
      ({ sourcePath: string } | { semantic: "retiring" | "migration" }))
  )[] };
  policy: Specs.ValidationPolicy; profileState: Specs.ProfileState; history: Specs.ChangeHistory | null; revision: string;
}

function originalSemanticBytes(snapshot: Specs.Snapshot, role: "retiring" | "migration"): Uint8Array {
  return encodeCanonicalJson(role === "migration" ? { schema: "spec-migration/1", state: snapshot.migration } :
    { schema: "ait-spec-retiring/1", slices: snapshot.retiring,
      ...(snapshot.continuation === undefined ? {} : { continuation: snapshot.continuation }) });
}

function isLayerDocumentSource(file: unknown, sha256: string, specFile?: string | null): file is string {
  if (typeof file !== "string" || file.includes("\\") || file.split("/").some(part => part === ".." || part === "." || part === "")) return false;
  return /^project-docs\/\.meta\/spec-lifecycle\/v\d+\.\d+\/documents\//.test(file) && file.endsWith("/" + sha256 + ".md") ||
    specFile !== undefined && specFile !== null && /^project-docs\/versions\/v\d+\.\d+\//.test(file) && file.endsWith("/" + specFile);
}

async function readFixedLayerBase(project: Protocol.ProjectContext, version: string, source: LayerSourceRef):
Protocol.AsyncResult<{ snapshot: Specs.MutationSnapshot; instanceId: string }> {
  const reference = checkedLayerSourceRef(source, version, "base"); if (!reference.ok) return reference;
  const file = source.path, read = await readBytes({ scope: { root: project.cwd }, path: file }); if (!read.ok) return read;
  if (read.data.state === "unreadable") return failure("READ_FAILED", read.data.issue.message, { file, issues: [read.data.issue] });
  if (read.data.state === "absent") return failure("SOURCE_MISSING", "version fixed base is missing", { file });
  if (read.data.sha256 !== source.sha256) return failure("SOURCE_INVALID", "version fixed base bytes do not match their reference", { file });
  const decoded = decodeRecord({ format: "json", bytes: read.data.bytes }); if (!decoded.ok) return decoded;
  const value = decoded.data.value;
  if (value !== null && typeof value === "object" && "schema" in value && value.schema === "ait-layer-base/2") {
    if (!exactJson(value, ["schema", "version", "instanceId", "source", "storage", "policy", "profileState", "history", "revision"]) ||
        value.version !== version || typeof value.instanceId !== "string" || value.instanceId === "" ||
        value.storage === null || typeof value.storage !== "object" || !Array.isArray((value.storage as {entries?:unknown}).entries))
      return failure("SOURCE_INVALID", "referenced version base is invalid", { file });
    const base = value as unknown as ReferencedLayerBase;
    const semantic = await readStoredLayerSource(project, version, base.source, true); if (!semantic.ok) return semantic;
    const entries: Specs.StorageEntry[] = [];
    for (const entry of base.storage.entries) {
      if (entry.state === "absent") { entries.push(entry); continue; }
      if ("semantic" in entry) {
        if (!exactJson(entry, ["path", "key", "state", "sha256", "semantic"]) ||
            (entry.semantic !== "retiring" && entry.semantic !== "migration") || entry.key.role !== entry.semantic)
          return failure("SOURCE_INVALID", "version base semantic source is invalid", { file });
        const bytes = originalSemanticBytes(semantic.data.snapshot, entry.semantic);
        if (sha256Bytes(bytes) !== entry.sha256) return failure("SOURCE_INVALID", "version base original bytes differ", { file });
        entries.push({ path: entry.path, key: entry.key, state: "loaded", sha256: entry.sha256, bytes });
        continue;
      }
      if (entry.state !== "loaded" || !exactJson(entry, ["path", "key", "state", "sha256", "sourcePath"]) ||
          !isLayerDocumentSource(entry.sourcePath, entry.sha256, entry.key.role === "document" ? entry.key.file : undefined))
        return failure("SOURCE_INVALID", "version base storage reference is invalid", { file });
      const bytes = await readBytes({ scope: { root: project.cwd }, path: entry.sourcePath }); if (!bytes.ok) return bytes;
      if (bytes.data.state === "absent") return failure("SOURCE_MISSING", "version base source file is missing", { file: entry.sourcePath });
      if (bytes.data.state !== "loaded" || bytes.data.sha256 !== entry.sha256)
        return failure("SOURCE_INVALID", "version base source file is missing or changed", { file: entry.sourcePath });
      entries.push({ path: entry.path, key: entry.key, state: "loaded", sha256: entry.sha256, bytes: bytes.data.bytes });
    }
    const snapshot = checkedMutationSnapshot({ semantic: semantic.data.snapshot, storage: { ...base.storage, project, entries },
      policy: base.policy, profileState: base.profileState, history: base.history, revision: base.revision }, "base");
    if (!snapshot.ok) return snapshot;
    if (snapshot.data.revision !== source.revision) return failure("SOURCE_INVALID", "version base revision differs from its reference", { file });
    return success({ snapshot: snapshot.data, instanceId: base.instanceId });
  }
  if (!exactJson(value, ["schema", "version", "instanceId", "snapshot"]) || value.schema !== "ait-layer-base/1" ||
      value.version !== version || typeof value.instanceId !== "string" || value.instanceId === "")
    return failure("SOURCE_INVALID", "version fixed base envelope is invalid", { file });
  const snapshot = decodeCheckpointSnapshot({ schema: CHECKPOINT_SCHEMA, version, layer: "start", phase: "empty",
    mutationRevision: source.revision, snapshot: value.snapshot }, project, file);
  if (!snapshot.ok) return snapshot;
  return sameVersionRef(snapshot.data.semantic.version, { kind: "version", id: version })
    ? success({ snapshot: snapshot.data, instanceId: value.instanceId })
    : failure("SOURCE_INVALID", "version fixed base belongs to another version", { file });
}

interface LayerDocumentBody { path: Protocol.ProjectPath; sha256: Protocol.Sha256; byteLength: number; }
type StoredLayerDocument = Omit<Specs.DocumentSnapshot, "content"> & { body: LayerDocumentBody };
type StoredLayerChunk = Omit<Specs.Chunk, "content">;
type StoredLayerMigration = Omit<NonNullable<Specs.Snapshot["migration"]>, "sourceChunks" | "sourceDocuments"> & {
  sourceChunks: StoredLayerChunk[]; sourceDocuments: StoredLayerDocument[];
};
type StoredLayerRetiring = Omit<Specs.RetiringSlice, "chunks" | "documents"> & {
  chunks: StoredLayerChunk[]; documents: StoredLayerDocument[];
};
type StoredLayerSnapshot = Omit<Specs.Snapshot, "project" | "chunks" | "documents" | "migration" | "retiring"> & {
  chunks: StoredLayerChunk[]; documents: StoredLayerDocument[]; migration?: StoredLayerMigration; retiring: StoredLayerRetiring[];
};
interface StoredLayerSource { schema: "ait-layer-source/1"; version: string; snapshot: StoredLayerSnapshot; }

function checkedLayerSourceSnapshot(value: unknown, project: Protocol.ProjectContext, version: string,
  fixedHistoricalBase = false): Protocol.Result<Specs.Snapshot> {
  if (!plainBusinessData(value)) return failure("SOURCE_INVALID", "layer source is not finite business data");
  const parsed = SpecsSnapshotSchema.safeParse(value);
  if (!parsed.success) return failure("SOURCE_INVALID", "layer source snapshot is invalid: " + (parsed.error.issues[0]?.message ?? version));
  const snapshot = parsed.data;
  if (!sameProjectContext(snapshot.project, project) || !sameVersionRef(snapshot.version, { kind: "version", id: version }))
    return failure("SOURCE_INVALID", "layer source snapshot belongs to another project or version");
  const { revision, ...body } = snapshot, actual = hashSnapshot(body); if (!actual.ok) return actual;
  if (actual.data !== revision) return failure("SOURCE_INVALID", "layer source semantic revision does not match its complete contents");
  // The old fixed-base decoder preserved historical index-only summaries.
  // References change storage only; raw ranges/hashes and the complete mutation
  // snapshot are still checked by the fixed-base reader.
  if (fixedHistoricalBase) return success(snapshot);
  const groups = [{ role: "current", chunks: snapshot.chunks, documents: snapshot.documents },
    ...(snapshot.migration === undefined ? [] : [{ role: "migration", chunks: snapshot.migration.sourceChunks, documents: snapshot.migration.sourceDocuments }]),
    ...snapshot.retiring.map((slice) => ({ role: "retiring", chunks: slice.chunks, documents: slice.documents }))];
  for (const group of groups) {
    const chunks = new Map(group.chunks.map((chunk) => [chunk.id, chunk]));
    const found = new Set<string>();
    for (const document of group.documents) {
      const read = parseSpecDocument({ file: document.file, version: document.version, content: document.content }); if (!read.ok) return read;
      if (canonicalJson(read.data.document) !== canonicalJson(document))
        return failure("SOURCE_INVALID", "layer source document does not match its complete original ranges", { file: document.file });
      for (const actualChunk of read.data.chunks) {
        const chunk = chunks.get(actualChunk.id);
        // Immutable migration sources may preserve an old index-only summary.
        // An explicit raw summary, current source or retiring source stays exact.
        const summaryMatches = chunk?.summary === actualChunk.summary ||
          group.role === "migration" && actualChunk.summary === null;
        if (found.has(actualChunk.id) || chunk === undefined || chunk.file !== document.file || chunk.content !== actualChunk.content ||
            chunk.title !== actualChunk.title || !summaryMatches || chunk.startLine !== actualChunk.startLine ||
            canonicalJson(chunk.source) !== canonicalJson(actualChunk.source))
          return failure("SOURCE_INVALID", "layer source chunk does not match its complete original document", { file: document.file, chunk: actualChunk.id });
        found.add(actualChunk.id);
      }
    }
    if (found.size !== chunks.size) return failure("SOURCE_MISSING", "layer source has chunks without their complete original document");
  }
  return success(snapshot);
}

/** Compatibility lookup; new sources are registered with their actual change. */
export async function prepareLayerSource(input: { project: Protocol.ProjectContext; version: Protocol.VersionId; snapshot: Specs.Snapshot }):
Protocol.AsyncResult<{ source: LayerSourceRef; writes: Foundation.WriteSet }> {
  const checked = checkedLayerSourceSnapshot(input.snapshot, input.project, input.version); if (!checked.ok) return checked;
  const working = await readLayerWorkingState({ project: input.project, version: input.version }); if (!working.ok) return working;
  const source = working.data?.state.acceptedFiles.find(entry => entry.source.revision === checked.data.revision)?.source;
  if (source === undefined) return failure("SOURCE_INVALID", "A source requires its actual accepted specification change");
  return success({ source, writes: { scope: { root: input.project.cwd }, changes: [] } });
}

type ChangeRows = Record<string, unknown>;
type InlineChangeDocument = Pick<Specs.DocumentSnapshot, "file" | "content">;
const sourceBatchId = /^chg-[0-9a-f]{64}$/;
const previousDocumentSchema = z.object({
  file: selectedSpecFile,
  previous: z.object({
    batchId: z.string().regex(sourceBatchId),
    recordSha256: z.string().regex(SHA256_PATTERN),
    documentSha256: z.string().regex(SHA256_PATTERN),
  }).strict(),
}).strict();
type PreviousChangeDocument = z.infer<typeof previousDocumentSchema>;

interface SourceChange {
  beforeRevision: string; afterRevision: string;
  rows: Record<string, ChangeRows>;
  selection?: Omit<RetainedLayerSelection, "file" | "sourceRevision">;
}
const sourceGroups = ["documents", "chunks", "edges", "artifacts", "testCoverage", "interfaceExports", "dependencyUses"] as const;
function sourceRowKey(group: string, value: Record<string, unknown>): string {
  switch (group) {
    case "documents": return String(value.file);
    case "chunks": return String(value.id);
    case "edges": return canonicalJson([value.rel, value.src, value.dst]);
    case "artifacts": return String(value.owner);
    case "testCoverage": return String(value.test);
    case "interfaceExports": return canonicalJson([value.boundary, value.symbol]);
    case "dependencyUses": return canonicalJson([value.consumer, value.provider, value.boundaryConsumer, value.boundaryProvider]);
    default: throw new Error("Unknown specification change group: " + group);
  }
}
export function sourceRows(snapshot: Pick<Specs.Snapshot, typeof sourceGroups[number]>): Record<string, ChangeRows> {
  const groups: Record<string, ChangeRows> = {};
  for (const group of sourceGroups) {
    groups[group] = Object.fromEntries(snapshot[group].map(value => {
      const record = value as unknown as Record<string, unknown>;
      const stored = group === "documents" ? { file: record.file, content: record.content } :
        group === "chunks" ? (({ content: _content, ...metadata }) => metadata)(record) : record;
      return [sourceRowKey(group, record), stored];
    }));
  }
  return groups;
}
function sourceSelection(snapshot: Specs.Snapshot, graph: Pick<Specs.Snapshot, "interfaceExports" | "dependencyUses">):
NonNullable<SourceChange["selection"]> {
  const ids = new Set(snapshot.chunks.map(({ id }) => id));
  const interfaceBoundaries = new Set(snapshot.interfaceExports.map(({ boundary }) => boundary));
  const dependencyConsumers = new Set(snapshot.dependencyUses.map(({ consumer, boundaryConsumer }) => canonicalJson([consumer, boundaryConsumer])));
  const completeExports = graph.interfaceExports.filter(({ boundary, definition, implementation }) =>
    interfaceBoundaries.has(boundary) && ids.has(definition) && ids.has(implementation));
  const completeUses = graph.dependencyUses.filter(({ consumer, provider, boundaryConsumer, boundaryProvider }) =>
    dependencyConsumers.has(canonicalJson([consumer, boundaryConsumer])) &&
    [consumer, provider, boundaryConsumer, boundaryProvider].every(id => ids.has(id)));
  const selection: NonNullable<SourceChange["selection"]> = { revision: snapshot.revision,
    ...(snapshot.graphSchema === undefined ? {} : { graphSchema: snapshot.graphSchema }),
    files: snapshot.documents.map(document => document.file), testChunks: snapshot.testCoverage.map(test => test.test),
    ...(completeExports.length === snapshot.interfaceExports.length && completeUses.length === snapshot.dependencyUses.length
      ? { interfaceBoundaries: [...interfaceBoundaries], dependencyConsumers: [...dependencyConsumers] }
      : { interfaceSymbols: snapshot.interfaceExports.map(item => sourceRowKey("interfaceExports", item as unknown as Record<string, unknown>)),
          dependencyKeys: snapshot.dependencyUses.map(item => sourceRowKey("dependencyUses", item as unknown as Record<string, unknown>)) }),
  };
  if (snapshot.migration === undefined) return selection;
  const { sourceChunks, sourceDocuments, sourceEdges, sourceTestCoverage, sourceInterfaceExports, sourceDependencyUses,
    ...migration } = snapshot.migration;
  return { ...selection, migrationFiles: sourceDocuments.map(document => document.file), migration };
}

export function containsLayerSource(snapshot: Specs.Snapshot, selection: Specs.Snapshot): boolean {
  if (snapshot.graphSchema !== selection.graphSchema) return false;
  const files = new Set(selection.documents.map(document => document.file));
  const actual = sourceRows({ ...snapshot,
    documents: snapshot.documents.filter(document => files.has(document.file)),
    chunks: snapshot.chunks.filter(chunk => files.has(chunk.file)) });
  const selected = sourceRows(selection);
  return sourceGroups.every(group => Object.entries(selected[group]!).every(([key, row]) =>
    Object.hasOwn(actual[group]!, key) && canonicalJson(actual[group]![key]) === canonicalJson(row)));
}

function checkIndexedLayerSource(view: IndexedView, selected: Specs.Snapshot, file: Protocol.SpecFile): Protocol.Result<null> {
  if (selected.graphSchema !== view.graph.graphSchema) {
    return failure("SOURCE_INVALID", "Retained source has a different graph format from its version", { file });
  }
  const indexed = new Map(view.index.chunks.map(row => [row.id, row]));
  const documents = new Map(view.index.documents.map(row => [row.file, row.sha256]));
  const files = new Set(selected.documents.map(document => document.file));
  for (const document of selected.documents) if (documents.get(document.file) !== document.sha256) {
    return failure("SOURCE_INVALID", "Retained document does not match its current index", { file: document.file });
  }
  const { nodes, ...graph } = view.graph;
  const selectedRows = sourceRows(selected);
  const actual = indexedSourceRows(view, files);
  for (const group of sourceGroups) {
    if (group === "documents") continue;
    if (Object.entries(selectedRows[group]!).some(([key, row]) => !Object.hasOwn(actual[group]!, key) || canonicalJson(actual[group]![key]) !== canonicalJson(row)))
      return failure("SOURCE_INVALID", "Retained source changes a selected current graph fact", { file });
  }
  const ids = new Set(nodes.filter(node => node.file === file).map(node => node.id));
  const selectedIds = new Set(selected.chunks.filter(chunk => chunk.file === file && indexed.has(chunk.id)).map(chunk => chunk.id));
  const targetDesign = (owner: { artifacts: Specs.ArtifactBinding[]; edges: Specs.Edge[]; testCoverage: Specs.TestCoverage[] }) => ({
    artifacts: owner.artifacts.filter(binding => graph.graphSchema === "ait-specgraph/2" ? ids.has(binding.owner) : binding.tdd === file),
    details: owner.edges.filter(edge => edge.rel === "details" && ids.has(edge.dst)),
    tests: owner.testCoverage.filter(coverage => ids.has(coverage.test)),
  });
  if (selectedIds.size !== ids.size || [...ids].some(id => !selectedIds.has(id)) ||
      canonicalJson(targetDesign(graph)) !== canonicalJson(targetDesign(selected)))
    return failure("SOURCE_INVALID", "Retained source omits part of its current file design", { file });
  return success(null);
}

export function ordinaryLayerSourceBatch(batch: Specs.ChangeBatch): boolean {
  const { stage, pendingAllowed } = batch.validation;
  return (stage === "prd" || stage === "fsd" || stage === "tdd") && pendingAllowed;
}

/** Bind a retained decision to the ordinary history already present at discussion time. */
export async function prepareRetainedLayerSource(input: { project: Protocol.ProjectContext; version: Protocol.VersionId;
  file: Protocol.SpecFile; current: Specs.MutationSnapshot | IndexedView; accepted: Specs.Snapshot; base: LayerSourceRef;
}): Protocol.AsyncResult<{ source: LayerSourceRef }> {
  try {
    if (!exactJson(input, ["project", "version", "file", "current", "accepted", "base"]))
      return failure("USAGE_ERROR", "Retained source requires the observed version, accepted file and opening reference");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const current = "semantic" in input.current ? input.current.semantic : input.current;
    if (!selectedSpecFile.safeParse(input.file).success || current.projection !== "indexed/1" ||
        !sameProjectContext(current.project, project.data) || !sameVersionRef(current.version, { kind: "version", id: version.data }))
      return failure("SOURCE_INVALID", "Retained source observation belongs to another file, project or version", { file: input.file });
    const base = checkedLayerSourceRef(input.base, version.data, "base"); if (!base.ok) return base;
    const accepted = checkedLayerSourceSnapshot(input.accepted, project.data, version.data); if (!accepted.ok) return accepted;
    const snapshot = accepted.data;
    const captured = "index" in current ? checkIndexedLayerSource(current, snapshot, input.file) :
      (containsLayerSource(current, snapshot) && layerFileDesignFingerprint(snapshot, input.file) === layerFileDesignFingerprint(current, input.file)
        ? success(null) : failure("SOURCE_INVALID", "Retained source changes a selected current specification fact", { file: input.file }));
    if (!captured.ok) return captured;
    if (snapshot.projection !== undefined || !snapshot.chunks.some(chunk => chunk.file === input.file && chunk.role === "root"))
      return failure("SOURCE_INVALID", "Retained source omits or changes the actual target design", { file: input.file });
    const anchor = [...(input.current.history?.batches ?? [])].reverse().find(ordinaryLayerSourceBatch);
    if (anchor === undefined) {
      if (current.revision === base.data.sha256) return success({ source: base.data });
      const original = await readLayerSource({ project: project.data, version: version.data, source: base.data },
        "semantic" in input.current ? input.current : undefined);
      if (!original.ok) return original;
      if (!containsLayerSource(original.data, snapshot))
        return failure("SOURCE_INVALID", "Retained selection differs from its only available opening source", { file: input.file });
      return success({ source: base.data });
    }
    const change = await readSourceChange(project.data, version.data, anchor.id); if (!change.ok) return change;
    if (change.data.record.base_hash !== anchor.baseRevision || change.data.after.afterRevision !== anchor.candidateSemanticRevision)
      return failure("SOURCE_INVALID", "Retained source anchor differs from its ordinary history", { file: input.file });
    const selection: RetainedLayerSelection = { ...sourceSelection(snapshot, "graph" in current ? current.graph : current), file: input.file,
      sourceRevision: anchor.candidateSemanticRevision };
    if (!retainedLayerSelectionSchema.safeParse(selection).success)
      return failure("SOURCE_INVALID", "Retained source has an invalid range selection", { file: input.file });
    const source: LayerSourceRef = { path: "project-docs/.meta/changes/" + anchor.id + ".yaml", sha256: sha256Bytes(change.data.bytes),
      revision: snapshot.revision, selection };
    // Verify that the compact identity reconstructs precisely the source just accepted.
    if ("semantic" in input.current) {
      const reconstructed = await readChangedLayerSource({ project: project.data, version: version.data, source,
        observed: input.current, knownChange: change.data });
      if (!reconstructed.ok) return reconstructed;
    }
    return success({ source });
  } catch (error) { return caughtFailure(error, "cannot prepare retained layer source"); }
}

interface LayerChangeIdentity {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  file: Protocol.SpecFile;
  accepted: Specs.Snapshot | null;
}
type LayerChangeInput = LayerChangeIdentity & (
  { before: Specs.MutationSnapshot; after: Specs.MutationSnapshot; batch?: Specs.ChangeBatch; indexedSource?: never } |
  { before: IndexedView; after: IndexedView; batch: Specs.ChangeBatch;
    indexedSource?: { proposal: IndexedProposal; documents: readonly Specs.DocumentSnapshot[] } }
);

function checkCapturedIndexedLayerSource(after: IndexedView, accepted: Specs.Snapshot, file: Protocol.SpecFile,
  documents: readonly Specs.DocumentSnapshot[]): Protocol.Result<null> {
  if (!sameProjectContext(after.project, accepted.project) || !sameVersionRef(after.version, accepted.version) ||
      accepted.profile !== after.policy.profile || accepted.projection !== undefined || !SHA256_PATTERN.test(accepted.revision) ||
      accepted.retiring.length > 0 || accepted.continuation !== undefined) {
    return failure("SOURCE_INVALID", "Accepted source belongs to another indexed design", { file });
  }
  const graph = checkIndexedLayerSource(after, accepted, file); if (!graph.ok) return graph;
  const captures = new Map([...documents, ...after.documents].map(document => [document.file, document]));
  const chunks = new Map(accepted.chunks.map(chunk => [chunk.id, chunk]));
  const ranges = new Map(after.index.chunks.map(row => [row.id, row.range]));
  const checked = new Set<Protocol.ChunkId>();
  const files = new Set<Protocol.SpecFile>();
  for (const document of accepted.documents) {
    const captured = captures.get(document.file);
    if (captured === undefined || files.has(document.file) || !sameVersionRef(captured.version, after.version) ||
        !sameVersionRef(document.version, captured.version) || document.content !== captured.content ||
        document.sha256 !== captured.sha256 || document.headerEndByte !== captured.headerEndByte ||
        canonicalJson(document.chunks) !== canonicalJson(captured.chunks)) {
      return failure("SOURCE_INVALID", "Accepted document differs from its indexed capture", { file: document.file });
    }
    files.add(document.file);
    const bytes = Buffer.from(captured.content, "utf8");
    for (const range of captured.chunks) {
      const chunk = chunks.get(range.id);
      if (chunk === undefined || checked.has(range.id) || chunk.file !== document.file ||
          canonicalJson(range) !== canonicalJson(ranges.get(range.id) ?? null) ||
          chunk.content !== bytes.subarray(range.startByte, range.endByte).toString("utf8")) {
        return failure("SOURCE_INVALID", "Accepted chunk differs from its indexed range", { file: document.file, chunk: range.id });
      }
      checked.add(range.id);
    }
  }
  if (!files.has(file) || checked.size !== accepted.chunks.length) {
    return failure("SOURCE_MISSING", "Accepted source has chunks without their captured document", { file });
  }
  return success(null);
}

function indexedSourceRows(view: IndexedView, selectedFiles?: ReadonlySet<Protocol.SpecFile>,
  captured: readonly Specs.DocumentSnapshot[] = view.documents): Record<string, ChangeRows> {
  const { nodes, ...relations } = view.graph;
  const nodeById = new Map(nodes.map(node => [node.id, node]));
  const chunks = view.index.chunks.filter(({ file }) => selectedFiles === undefined || selectedFiles.has(file)).map(({ range, ...row }): Specs.Chunk => {
    const node = nodeById.get(row.id)!;
    return { ...row, layer: node.layer, role: node.role, containingChunk: node.containingChunk,
      source: { version: view.version, file: row.file, chunk: row.id, sha256: range.sha256 }, content: "" };
  });
  const documents = captured.filter(({ file }) => selectedFiles === undefined || selectedFiles.has(file));
  return sourceRows({ ...relations, chunks, documents });
}

/** Store the actual changed values and the accepted selection in ordinary change records. */
export async function prepareLayerChange(input: LayerChangeInput):
Protocol.AsyncResult<{ source: LayerSourceRef | null; writes: Foundation.WriteSet }> {
  const indexed = "mutationRevision" in input.before && "mutationRevision" in input.after;
  if (!indexed && (!("semantic" in input.before) || !("semantic" in input.after)))
    return failure("SOURCE_INVALID", "Layer change mixes version projections");
  const history = input.after.history;
  const batch = input.batch ?? history?.batches.at(-1);
  const identity = (view: Specs.MutationSnapshot | IndexedView): Pick<Specs.Snapshot, "project" | "version" | "revision"> =>
    "semantic" in view ? view.semantic : view;
  if (![input.before, input.after].map(identity).every(view => sameProjectContext(view.project, input.project) &&
      sameVersionRef(view.version, { kind: "version", id: input.version }))) {
    return failure("SOURCE_INVALID", "Layer change source belongs to another project or version");
  }
  const beforeRevision = "mutationRevision" in input.before ? input.before.mutationRevision : input.before.revision;
  const nextBatch = history?.batches.at(-1);
  if (batch === undefined || batch.baseRevision !== beforeRevision || batch.candidateSemanticRevision !== identity(input.after).revision ||
      nextBatch?.id !== batch.id ||
      canonicalJson(nextBatch) !== canonicalJson(batch) ||
      history?.batches.length !== (input.before.history?.batches.length ?? 0) + 1 ||
      !/^chg-[0-9a-f]{64}$/.test(batch.id)) {
    return failure("SOURCE_INVALID", "Actual specification change has no matching ordinary batch");
  }
  let indexedDocuments: { before: Map<Protocol.SpecFile, Protocol.Sha256>; after: Map<Protocol.SpecFile, Protocol.Sha256> } | null = null;
  if ("mutationRevision" in input.before && "mutationRevision" in input.after) {
    const oldFiles = new Map(input.before.index.documents.map(row => [row.file, row.sha256]));
    const newFiles = new Map(input.after.index.documents.map(row => [row.file, row.sha256]));
    indexedDocuments = { before: oldFiles, after: newFiles };
    const oldCapture = new Set(input.before.documents.map(row => row.file));
    const newCapture = new Set(input.after.documents.map(row => row.file));
    for (const file of new Set([...oldFiles.keys(), ...newFiles.keys()])) {
      if (oldFiles.get(file) === newFiles.get(file)) continue;
      if ((oldFiles.has(file) && !oldCapture.has(file)) || (newFiles.has(file) && !newCapture.has(file))) {
        return failure("SOURCE_MISSING", "Actual specification change did not capture its changed document", { file });
      }
    }
  }
  if (input.batch !== undefined) {
    const { id, ...body } = batch;
    const fingerprint = hashChangeBatch(body);
    if (!fingerprint.ok) return fingerprint;
    if (id !== `chg-${fingerprint.data}`) return failure("SOURCE_INVALID", "Actual design batch identity does not match its contents");
  }
  if (input.accepted !== null) {
    const observed = input.indexedSource;
    if (observed !== undefined && (!("mutationRevision" in input.after) ||
        !sameProjectContext(observed.proposal.after.project, input.project) ||
        !sameVersionRef(observed.proposal.after.version, input.after.version) ||
        observed.proposal.after.mutationRevision !== input.after.mutationRevision ||
        observed.proposal.after.revision !== input.after.revision ||
        observed.proposal.batch?.id !== batch.id || observed.proposal.before !== beforeRevision ||
        observed.proposal.report.passed !== true)) {
      return failure("SOURCE_INVALID", "Indexed source belongs to another accepted proposal", { file: input.file });
    }
    const checked = observed !== undefined && "mutationRevision" in input.after && input.after.business.migration === undefined &&
        input.accepted.migration === undefined
      ? checkCapturedIndexedLayerSource(input.after, input.accepted, input.file, observed.documents)
      : checkedLayerSourceSnapshot(input.accepted, input.project, input.version);
    if (!checked.ok) return checked;
  }
  const source = (view: Specs.MutationSnapshot | IndexedView) => "semantic" in view
    ? { rows: sourceRows(view.semantic), revision: view.semantic.revision }
    : { rows: indexedSourceRows(view), revision: view.revision };
  const before = source(input.before), after = source(input.after);
  const previous: SourceChange = { beforeRevision: before.revision, afterRevision: after.revision, rows: {} };
  const current: SourceChange = { ...previous, rows: {},
    ...(input.accepted === null ? {} : { selection: sourceSelection(input.accepted, "graph" in input.after ? input.after.graph : input.after.semantic) }) };
  for (const group of sourceGroups) {
    const left: ChangeRows = {}, right: ChangeRows = {};
    for (const key of new Set([...Object.keys(before.rows[group]!), ...Object.keys(after.rows[group]!)])) {
      if (group === "documents" && indexedDocuments !== null && indexedDocuments.before.get(key) === indexedDocuments.after.get(key)) continue;
      const oldValue = before.rows[group]![key] ?? null, newValue = after.rows[group]![key] ?? null;
      if (canonicalJson(oldValue) === canonicalJson(newValue)) continue;
      left[key] = oldValue; right[key] = newValue;
    }
    if (Object.keys(left).length > 0) { previous.rows[group] = left; current.rows[group] = right; }
  }
  const file = layerChangePath(batch.id);
  const existing = await readBytes({ scope: { root: input.project.cwd }, path: file }); if (!existing.ok) return existing;
  if (existing.data.state === "unreadable") return failure("READ_FAILED", existing.data.issue.message, { file });
  if (existing.data.state === "loaded") return failure("MUTATION_CONFLICT", "Specification change record already exists", { file });
  const batches = input.before.history?.batches ?? [];
  if (batches.length > 0 && previous.rows.documents !== undefined && ordinaryLayerSourceBatch(batch)) {
    const read = rawLayerChangeReader(input.project, input.version);
    // The prior accepted history is ordered and can interleave edits of other files.
    for (const [specFile, row] of Object.entries(previous.rows.documents)) {
      if (row === null || !batch.changes.decisions.some(decision => documentDecision(decision, specFile))) continue;
      const document = row as InlineChangeDocument;
      const prior = await latestChangedDocument(batches, batches.length, specFile, read);
      if (!prior.ok) return prior;
      const source = prior.data;
      if (source?.document == null || source.document.content !== document.content) continue;
      const reference: PreviousChangeDocument = { file: specFile, previous: {
        batchId: source.batchId, recordSha256: source.recordSha256, documentSha256: sha256Hex(document.content),
      } };
      previous.rows.documents[specFile] = reference;
    }
  }
  const record = ChangeRecordSchema.parse({ id: batch.id, version: input.version, type: "MODIFY", target: input.file,
    author: "system", date: new Date(), message: "Applied specification decisions and their actual changed values.",
    base_hash: beforeRevision, base_content: canonicalJson(previous), new_content: canonicalJson(current) });
  const bytes = Buffer.from(dumpModel(record), "utf8");
  return success({ source: input.accepted === null ? null : { path: file, sha256: sha256Bytes(bytes), revision: input.accepted.revision },
    writes: { scope: { root: input.project.cwd }, changes: [writeForBytes(file, { state: "absent" }, bytes)] } });
}

type SavedLayerChange = {
  before: SourceChange; after: SourceChange; bytes: Uint8Array; sha256: Protocol.Sha256; record: ChangeRecord;
  references: ReadonlyMap<Protocol.SpecFile, PreviousChangeDocument["previous"]>;
};

function layerChangePath(batchId: string): Protocol.ProjectPath {
  return "project-docs/.meta/changes/" + batchId + ".yaml";
}

function rawLayerChangeReader(project: Protocol.ProjectContext, version: string) {
  const local = new Map<string, Protocol.AsyncResult<SavedLayerChange>>();
  return async (batchId: string): Protocol.AsyncResult<SavedLayerChange> => {
    if (!sourceBatchId.test(batchId)) return failure("SOURCE_INVALID", "Specification change identity is invalid");
    const file = layerChangePath(batchId);
    const shared = layerSourceReadScope.getStore()?.reads?.changes;
    const read = await readLayerSourceOnce(shared ?? local, project, version, file, () => loadSourceChange(project, version, batchId, file));
    return read.ok || shared === undefined ? read : structuredClone(read);
  };
}

function documentDecision(decision: Specs.Decision, file: Protocol.SpecFile): boolean {
  if (decision.action === "keep") return false;
  if (decision.action === "add") return decision.placement.file === file;
  return decision.before.file === file || decision.action === "modify" && decision.placement?.file === file;
}

function inlineChangeDocument(value: unknown, file: Protocol.SpecFile): value is InlineChangeDocument {
  return exactJson(value, ["file", "content"]) && value.file === file && typeof value.content === "string";
}

/** Walk the accepted order by path. A null after row terminates the search after deletion. */
async function latestChangedDocument(batches: readonly Specs.ChangeBatch[], end: number, file: Protocol.SpecFile,
  read: ReturnType<typeof rawLayerChangeReader>): Protocol.AsyncResult<{
    batchId: string; recordSha256: Protocol.Sha256; document: InlineChangeDocument | null;
  } | null> {
  for (let index = end - 1; index >= 0; index--) {
    const batch = batches[index]!;
    if (!ordinaryLayerSourceBatch(batch)) continue;
    const decisions = batch.changes.decisions.filter(decision => documentDecision(decision, file));
    if (decisions.length === 0) continue;
    const prior = await read(batch.id); if (!prior.ok) return prior;
    const { record, after, before, sha256, references } = prior.data;
    const recordPath = layerChangePath(batch.id);
    const checked = checkSourceBatch(prior.data, batch, recordPath); if (!checked.ok) return checked;
    const beforeRow = before.rows.documents?.[file];
    const afterRow = after.rows.documents?.[file];
    if (beforeRow === undefined && afterRow === undefined) {
      const changed = decisions.some(decision => decision.action === "add" || decision.action === "delete" ||
        decision.action === "modify" && (sha256Hex(decision.content) !== decision.before.range.sha256 ||
          decision.placement !== undefined && decision.placement.file !== decision.before.file));
      if (!changed) continue;
      return failure("SOURCE_INVALID", "Accepted document change has no saved before or after row", { file: recordPath, field: file });
    }
    const removed = decisions.some(decision => decision.action === "delete" ||
      decision.action === "modify" && decision.before.file === file && decision.placement !== undefined && decision.placement.file !== file);
    if (afterRow !== null && !inlineChangeDocument(afterRow, file)) {
      return failure("SOURCE_INVALID", "Accepted document change has an invalid after row", { file: recordPath, field: file });
    }
    if (afterRow === null && (!removed || beforeRow === null) ||
        beforeRow !== null && !inlineChangeDocument(beforeRow, file) && !references.has(file)) {
      return failure("SOURCE_INVALID", "Accepted document change has mismatched before or after rows", { file: recordPath, field: file });
    }
    if (inlineChangeDocument(beforeRow, file) && beforeRow.content === afterRow?.content) continue;
    return success({ batchId: record.id, recordSha256: sha256, document: afterRow });
  }
  return success(null);
}

function checkSourceBatch(source: SavedLayerChange, batch: Specs.ChangeBatch, file: Protocol.ProjectPath): Protocol.Result<null> {
  if (source.record.base_hash !== batch.baseRevision || source.after.afterRevision !== batch.candidateSemanticRevision) {
    return failure("SOURCE_INVALID", "Specification change record differs from its accepted history batch", { file });
  }
  return success(null);
}

export async function readSourceChange(project: Protocol.ProjectContext, version: string, batchId: string,
  acceptedBatches?: readonly Specs.ChangeBatch[]): Protocol.AsyncResult<SavedLayerChange> {
  const read = rawLayerChangeReader(project, version);
  const source = await read(batchId); if (!source.ok) return source;
  const { references } = source.data;
  if (references.size === 0) return source;
  let batches = acceptedBatches;
  if (batches === undefined) {
    const history = await readLayerHistorySource(project, version); if (!history.ok) return history;
    batches = history.data?.batches ?? [];
  }
  const file = layerChangePath(batchId);
  const positions = new Map(batches.map((batch, index) => [batch.id, index]));
  const position = positions.get(batchId);
  if (position === undefined) return failure("SOURCE_MISSING", "Specification change is missing from its version history", { file });
  const batch = batches[position]!;
  if (positions.size !== batches.length || !ordinaryLayerSourceBatch(batch)) {
    return failure("SOURCE_INVALID", "Previous document requires a unique ordinary version history", { file });
  }
  const checked = checkSourceBatch(source.data, batch, file); if (!checked.ok) return checked;
  const resolved = { ...source.data.before.rows.documents };
  for (const [specFile, previous] of references) {
    const priorPosition = positions.get(previous.batchId);
    if (priorPosition === undefined || priorPosition >= position ||
        !batch.changes.decisions.some(decision => documentDecision(decision, specFile))) {
      return failure("SOURCE_INVALID", "Previous document does not identify an earlier batch of this version", { file, field: specFile });
    }
    const prior = await latestChangedDocument(batches, position, specFile, read); if (!prior.ok) return prior;
    const record = prior.data;
    const expected = batch.changes.decisions.flatMap(decision => decision.action !== "add" && decision.before.file === specFile
      ? [decision.before.documentSha256] : []);
    const after = source.data.after.rows.documents?.[specFile];
    if (record?.document == null || record.batchId !== previous.batchId || record.recordSha256 !== previous.recordSha256 ||
        sha256Hex(record.document.content) !== previous.documentSha256 || expected.some(sha256 => sha256 !== previous.documentSha256) ||
        inlineChangeDocument(after, specFile) && after.content === record.document.content) {
      return failure("SOURCE_INVALID", "Previous document differs from the latest accepted bytes at this path", { file, field: specFile });
    }
    resolved[specFile] = record.document;
  }
  const { before, ...original } = source.data;
  return success({ ...original, before: { ...before, rows: { ...before.rows, documents: resolved } } });
}

/** Read the saved layer change identity through the same invocation-scoped source reader. */
export async function readLayerChangeIdentity(input: {
  project: Protocol.ProjectContext; version: Protocol.VersionId; batchId: string;
}): Protocol.AsyncResult<{
  record: Pick<ChangeRecord, "id" | "version" | "target" | "base_hash">;
  sha256: Protocol.Sha256; afterRevision: string; selection: unknown;
}> {
  const read = await readSourceChange(input.project, input.version, input.batchId);
  if (!read.ok) return read;
  const { record: { id, version, target, base_hash }, bytes, after } = read.data;
  return success({ record: { id, version, target, base_hash }, sha256: sha256Bytes(bytes),
    afterRevision: after.afterRevision, selection: structuredClone(after.selection) });
}

async function loadSourceChange(project: Protocol.ProjectContext, version: string, batchId: string, file: string):
Protocol.AsyncResult<SavedLayerChange> {
  const raw = await readBytes({ scope: { root: project.cwd }, path: file }); if (!raw.ok) return raw;
  if (raw.data.state === "absent") return failure("SOURCE_MISSING", "Actual specification change record is missing", { file });
  if (raw.data.state === "unreadable") return failure("READ_FAILED", raw.data.issue.message, { file });
  const decoded = decodeRecord({ format: "yaml", bytes: raw.data.bytes }); if (!decoded.ok) return decoded;
  const record = ChangeRecordSchema.safeParse(decoded.data.value);
  if (!record.success || record.data.id !== batchId || record.data.version !== version ||
      record.data.base_content === null || record.data.new_content === null)
    return failure("SOURCE_INVALID", "Actual specification change record belongs to another source", { file });
  try {
    const before = JSON.parse(record.data.base_content) as SourceChange, after = JSON.parse(record.data.new_content) as SourceChange;
    if (!plainBusinessData(before) || !plainBusinessData(after) || before.rows === null || after.rows === null ||
        typeof before.rows !== "object" || typeof after.rows !== "object" ||
        before.beforeRevision !== after.beforeRevision || before.afterRevision !== after.afterRevision ||
        !SHA256_PATTERN.test(before.beforeRevision) || !SHA256_PATTERN.test(before.afterRevision))
      return failure("SOURCE_INVALID", "Actual specification change contents are invalid", { file });
    const references = readChangeDocumentReferences(before.rows.documents, after.rows.documents, file);
    if (!references.ok) return references;
    return success({ before, after, bytes: raw.data.bytes, sha256: raw.data.sha256, record: record.data, references: references.data });
  } catch { return failure("SOURCE_INVALID", "Actual specification change contents are invalid", { file }); }
}

/** Decode the new before-only reference; historical inline rows keep their original reader. */
function readChangeDocumentReferences(before: unknown, after: unknown, record: Protocol.ProjectPath):
Protocol.Result<ReadonlyMap<Protocol.SpecFile, PreviousChangeDocument["previous"]>> {
  const rows = (value: unknown): ChangeRows => value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as ChangeRows : {};
  const references = new Map<Protocol.SpecFile, PreviousChangeDocument["previous"]>();
  const containsReference = (value: unknown): boolean => value !== null && typeof value === "object" && Object.hasOwn(value, "previous");
  const afterRows = rows(after);
  for (const [file, value] of Object.entries(afterRows)) if (containsReference(value)) {
    return failure("SOURCE_INVALID", "An after document must contain its original bytes", { file: record, field: file });
  }
  for (const [file, value] of Object.entries(rows(before))) {
    if (!containsReference(value)) continue;
    const parsed = previousDocumentSchema.safeParse(value);
    const next = afterRows[file];
    if (!parsed.success || parsed.data.file !== file || next !== null && !inlineChangeDocument(next, file)) {
      return failure("SOURCE_INVALID", "Actual specification change has an invalid previous document reference", { file: record, field: file });
    }
    references.set(file, parsed.data.previous);
  }
  return success(references);
}

/** Reuse observed documents and open only current files needed to reconstruct the historical selection. */
async function readIndexedSourceDocuments(view: IndexedView, files: ReadonlySet<Protocol.SpecFile>):
Protocol.AsyncResult<Specs.DocumentSnapshot[]> {
  const known = new Map(view.documents.filter(({ file }) => files.has(file)).map((document) => [document.file, document] as const));
  const missing = view.index.documents.filter(({ file }) => files.has(file) && !known.has(file)).map(({ file }) => file);
  if (missing.length !== 0) {
    const selected = await readMutationSnapshot({ project: view.project, version: view.version,
      scope: { files: missing, ids: [] }, expectedMutationRevision: view.mutationRevision });
    if (!selected.ok) return selected;
    for (const document of selected.data.documents) known.set(document.file, document);
  }
  return success([...known.values()]);
}

type ChangedLayerSourceInput = {
  project: Protocol.ProjectContext; version: Protocol.VersionId; source: LayerSourceRef;
  observed?: LayerSourceObservation | undefined; knownChange?: SavedLayerChange; designFile?: Protocol.SpecFile | undefined;
  acceptedBatches?: readonly Specs.ChangeBatch[] | undefined;
};

export async function readChangedLayerSource(input: ChangedLayerSourceInput): Protocol.AsyncResult<Specs.Snapshot> {
  return withLayerSourceReads(() => restoreChangedLayerSource(input));
}

async function restoreChangedLayerSource(input: ChangedLayerSourceInput): Protocol.AsyncResult<Specs.Snapshot> {
  const { project, version, source, observed, knownChange, designFile, acceptedBatches } = input;
  const id = path.posix.basename(source.path, ".yaml");
  const observation = observed !== undefined && "semantic" in observed ? observed.semantic : observed;
  const observedBatches = observation !== undefined && sameProjectContext(observation.project, project) &&
    sameVersionRef(observation.version, { kind: "version", id: version }) ? observed?.history?.batches ?? [] : undefined;
  const sourceBatches = acceptedBatches ?? observedBatches;
  const selected = knownChange === undefined ? await readSourceChange(project, version, id, sourceBatches) : success(knownChange);
  if (!selected.ok) return selected;
  const compact = source.selection;
  const selection = compact ?? selected.data.after.selection;
  if (sha256Bytes(selected.data.bytes) !== source.sha256 || selection === undefined || selection.revision !== source.revision)
    return failure("SOURCE_INVALID", "Accepted decision reference differs from its actual change record", { file: source.path });
  const current = observed === undefined ? await readMutationSnapshot({ project, version: { kind: "version", id: version } }) : success(observed);
  if (!current.ok) return current;
  const semantic = "semantic" in current.data ? current.data.semantic : current.data;
  if (!sameProjectContext(semantic.project, project) || !sameVersionRef(semantic.version, { kind: "version", id: version }))
    return failure("SOURCE_INVALID", "Accepted source observation belongs to another version");
  const batches = current.data.history?.batches ?? [], index = batches.findIndex(batch => batch.id === id);
  if (index < 0) return failure("SOURCE_MISSING", "Accepted decision is missing from this version's ordinary history", { file: source.path });
  const indexed = "index" in current.data ? current.data : undefined;
  const bound = batches[index]!;
  if ((compact !== undefined || indexed !== undefined) && (!ordinaryLayerSourceBatch(bound) ||
      compact !== undefined && compact.sourceRevision !== bound.candidateSemanticRevision ||
      selected.data.record.base_hash !== bound.baseRevision || selected.data.after.afterRevision !== bound.candidateSemanticRevision)) {
    return failure("SOURCE_INVALID", "Retained source does not bind its ordinary change revision", { file: source.path });
  }
  const files = new Set(selection.files);
  if (designFile !== undefined && (indexed?.graph.graphSchema !== "ait-specgraph/2" ||
      selection.graphSchema !== "ait-specgraph/2" || !files.has(designFile) ||
      (compact === undefined ? selected.data.record.target !== designFile : compact.file !== designFile))) {
    return failure("SOURCE_INVALID", "Accepted source does not select the requested TDD design", { file: designFile });
  }
  const documentFiles = designFile === undefined ? files : new Set([designFile]);
  const documents = indexed === undefined ? success(semantic.documents.filter(({ file }) => documentFiles.has(file)))
    : await readIndexedSourceDocuments(indexed, documentFiles);
  if (!documents.ok) return documents;
  const rows = "semantic" in current.data ? sourceRows({ ...current.data.semantic, documents: documents.data })
    : indexedSourceRows(current.data, files, documents.data);
  for (let cursor = batches.length - 1; cursor > index; cursor--) {
    const batch = batches[cursor]!;
    if (!changesLayerDesign(batch)) continue;
    const graph = batch.changes.graph;
    if (batch.changes.decisions.every(decision => decision.action === "keep") &&
        graph.nodes.set.length + graph.nodes.remove.length + graph.add.length + graph.remove.length +
        graph.artifactBindings.set.length + graph.artifactBindings.removeOwners.length +
        graph.testCoverage.set.length + graph.testCoverage.removeTests.length + graph.interfaceExports.set.length +
        graph.interfaceExports.remove.length + graph.dependencyUses.set.length + graph.dependencyUses.remove.length === 0) continue;
    const change = await readSourceChange(project, version, batch.id, sourceBatches); if (!change.ok) return change;
    if ((compact !== undefined || indexed !== undefined) && (change.data.record.base_hash !== batch.baseRevision ||
        change.data.after.afterRevision !== batch.candidateSemanticRevision))
      return failure("SOURCE_INVALID", "Later change record differs from its accepted revision", { file: source.path });
    for (const [group, values] of Object.entries(change.data.before.rows)) {
      if (!Object.hasOwn(rows, group) || values === null || typeof values !== "object") return failure("SOURCE_INVALID", "Unknown change group", { file: source.path });
      for (const [key, value] of Object.entries(values)) {
        if (group === "documents" && !documentFiles.has(key)) continue;
        if (value === null) delete rows[group]![key]; else rows[group]![key] = value;
      }
    }
  }
  const pick = (keys: readonly string[], values: ChangeRows): unknown[] => keys.map(key => {
    if (!(key in values)) throw new Error("Accepted source member is missing: " + key);
    return values[key];
  });
  try {
    if (designFile !== undefined) {
      const versionRef = { kind: "version" as const, id: version };
      const design = materializeSourceRows(rows, versionRef, documentFiles);
      if (!design.ok) return design;
      if (design.data.documents.length !== 1 || !design.data.chunks.some(chunk => chunk.role === "root")) {
        return failure("SOURCE_MISSING", "Accepted source has lost the target TDD document or root", { file: designFile });
      }
      const selectedIds = new Set(confirmationGraph(rows, files).chunks.map(({ id }) => id));
      const designIds = new Set(design.data.chunks.map(({ id }) => id));
      const projection: Omit<Specs.Snapshot, "revision"> = {
        project, version: versionRef,
        profile: "semantic" in current.data ? current.data.semantic.profile : current.data.policy.profile,
        graphSchema: "ait-specgraph/2", documents: design.data.documents, chunks: design.data.chunks,
        // Keep the accepted parent identity without reading the parent file.
        edges: design.data.edges.filter(({ rel, src, dst }) => rel === "details" && selectedIds.has(src) && designIds.has(dst)),
        artifacts: design.data.artifacts.filter(({ owner }) => designIds.has(owner)),
        testCoverage: pick(selection.testChunks.filter(id => designIds.has(id)), rows.testCoverage!) as Specs.TestCoverage[],
        interfaceExports: [], dependencyUses: [], retiring: [],
      };
      // The registered selection identifies the source. This file projection has its own revision.
      const revision = hashSnapshot(projection);
      return revision.ok ? checkedLayerSourceSnapshot({ ...projection, revision: revision.data }, project, version) : revision;
    }
    const documents = (pick(selection.files, rows.documents!) as { file: string; content: string }[]).map(document => {
      const parsed = parseSpecDocument({ ...document, version: { kind: "version", id: version } });
      if (!parsed.ok) throw new Error(parsed.error); return parsed.data.document;
    });
    const chunks = (Object.values(rows.chunks!) as Omit<Specs.Chunk, "content">[]).filter(chunk => files.has(chunk.file)).map(chunk => {
      const document = documents.find(item => item.file === chunk.file), range = document?.chunks.find(item => item.id === chunk.id);
      if (document === undefined || range === undefined) throw new Error("Accepted chunk has no original file range");
      return { ...chunk, content: Buffer.from(document.content, "utf8").subarray(range.startByte, range.endByte).toString("utf8") };
    });
    let migration: Specs.Snapshot["migration"];
    if (selection.migration !== undefined) {
      const original = "semantic" in current.data ? current.data.semantic.migration : current.data.business.migration;
      if (original === undefined) throw new Error("Accepted migration source is missing");
      migration = { ...original, ...selection.migration } as NonNullable<Specs.Snapshot["migration"]>;
      const selectedFiles = new Set(selection.migrationFiles ?? []);
      migration.sourceDocuments = original.sourceDocuments.filter(document => selectedFiles.has(document.file));
      migration.sourceChunks = original.sourceChunks.filter(chunk => selectedFiles.has(chunk.file));
      const ids = new Set(migration.sourceChunks.map(chunk => chunk.id));
      migration.sourceEdges = original.sourceEdges.filter(edge => ids.has(edge.src) && ids.has(edge.dst));
      migration.sourceTestCoverage = original.sourceTestCoverage.filter(test => ids.has(test.test));
      migration.sourceInterfaceExports = original.sourceInterfaceExports.filter(item => [item.boundary, item.definition, item.implementation].every(id => ids.has(id)));
      migration.sourceDependencyUses = original.sourceDependencyUses.filter(item => [item.consumer, item.provider, item.boundaryConsumer, item.boundaryProvider].every(id => ids.has(id)));
    }
    const ids = new Set(chunks.map(chunk => chunk.id));
    const interfaceBoundaries = new Set(selection.interfaceBoundaries);
    const dependencyConsumers = new Set(selection.dependencyConsumers);
    const selectedExports = "interfaceSymbols" in selection && selection.interfaceSymbols !== undefined
      ? pick(selection.interfaceSymbols, rows.interfaceExports!)
      : (Object.values(rows.interfaceExports!) as Specs.Snapshot["interfaceExports"]).filter(item =>
        interfaceBoundaries.has(item.boundary) && ids.has(item.definition) && ids.has(item.implementation));
    const selectedUses = "dependencyKeys" in selection && selection.dependencyKeys !== undefined
      ? pick(selection.dependencyKeys, rows.dependencyUses!)
      : (Object.values(rows.dependencyUses!) as Specs.Snapshot["dependencyUses"]).filter(item =>
        dependencyConsumers.has(canonicalJson([item.consumer, item.boundaryConsumer])) &&
        [item.consumer, item.provider, item.boundaryConsumer, item.boundaryProvider].every(id => ids.has(id)));
    const value = { profile: "semantic" in current.data ? current.data.semantic.profile : current.data.policy.profile,
      ...(selection.graphSchema === undefined ? {} : { graphSchema: selection.graphSchema }),
      project, version: { kind: "version", id: version },
      revision: selection.revision, documents, chunks,
      edges: (Object.values(rows.edges!) as Specs.Edge[]).filter(edge => ids.has(edge.src) && ids.has(edge.dst)),
      artifacts: (Object.values(rows.artifacts!) as Specs.ArtifactBinding[]).filter(item => ids.has(item.owner)),
      testCoverage: pick(selection.testChunks, rows.testCoverage!),
      interfaceExports: selectedExports, dependencyUses: selectedUses,
      retiring: [], ...(migration === undefined ? {} : { migration }) };
    const result = checkedLayerSourceSnapshot(value, project, version);
    if (!result.ok) return result;
    if (compact !== undefined && !result.data.chunks.some(chunk => chunk.file === compact.file && chunk.role === "root"))
      return failure("SOURCE_INVALID", "Retained source has lost its accepted target root", { file: compact.file });
    return result;
  } catch (error) {
    return compact === undefined ? caughtFailure(error, "cannot compose accepted source from actual version changes") :
      failure("SOURCE_INVALID", "Retained source selection cannot be reconstructed from its ordinary change", { file: compact.file });
  }
}

type ReadVersionChangeSourceInput = {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  revision: Specs.SemanticRevision;
  current: Specs.Snapshot | IndexedView;
  history?: Specs.ChangeHistory | null;
  files?: Protocol.SpecFile[];
};

/** Resolve an exact past source from accepted change rows. */
export function readVersionChangeSource(input: ReadVersionChangeSourceInput & { projection: "graph" }):
Protocol.AsyncResult<LayerConfirmationGraph>;
export function readVersionChangeSource(input: ReadVersionChangeSourceInput & { projection?: never }):
Protocol.AsyncResult<RetirementSource>;
export async function readVersionChangeSource(input: ReadVersionChangeSourceInput & { projection?: "graph" }):
Protocol.AsyncResult<RetirementSource | LayerConfirmationGraph> {
  return withLayerSourceReads(() => restoreVersionChangeSource(input));
}

async function restoreVersionChangeSource(input: ReadVersionChangeSourceInput & { projection?: "graph" }):
Protocol.AsyncResult<RetirementSource | LayerConfirmationGraph> {
  const { current, project, version } = input;
  if (!sameProjectContext(current.project, project) || !sameVersionRef(current.version, { kind: "version", id: version })) {
    return failure("SOURCE_INVALID", "Change source observation belongs to another version");
  }
  const sharedRows = layerSourceReadScope.getStore()?.reads !== undefined;
  const graphOnly = input.projection === "graph";
  const wanted = input.files === undefined ? null : new Set(input.files);
  let rows: Record<string, ChangeRows>;
  if ("index" in current) {
    if (!graphOnly && wanted === null) return failure("USAGE_ERROR", "Indexed change source requires a finite file selection", { field: "files" });
    const documents = wanted === null || graphOnly ? success<Specs.DocumentSnapshot[]>([]) : await readIndexedSourceDocuments(current, wanted);
    if (!documents.ok) return documents;
    rows = indexedSourceRows(current, wanted ?? undefined, documents.data);
  } else {
    rows = sourceRows(graphOnly ? { ...current, documents: [] } : current);
  }
  const observedHistory = input.history !== undefined ? input.history : "index" in current ? current.history : undefined;
  const history = observedHistory === undefined ? await readLayerCurrentHistory(project, version) : success(observedHistory);
  if (!history.ok) return history;
  const batches = history.data?.batches ?? [];
  // Caller-supplied history selects the restore interval. References still need accepted order.
  const acceptedBatches = observedHistory === undefined ? batches : undefined;
  let found = current.revision === input.revision;
  for (let cursor = batches.length - 1; cursor >= 0 && !found; cursor--) {
    const batch = batches[cursor]!;
    if (!changesLayerDesign(batch)) continue;
    const change = await readSourceChange(project, version, batch.id, acceptedBatches); if (!change.ok) return change;
    if (change.data.record.base_hash !== batch.baseRevision || change.data.after.afterRevision !== batch.candidateSemanticRevision)
      return failure("SOURCE_INVALID", "Original change record differs from its accepted batch", { file: change.data.record.target });
    if (change.data.after.afterRevision === input.revision) { found = true; break; }
    for (const [group, values] of Object.entries(change.data.before.rows)) {
      if (!(group in rows)) return failure("SOURCE_INVALID", "Actual change has an unknown graph group");
      for (const [key, value] of Object.entries(values)) {
        if (group === "documents" && (graphOnly || wanted !== null && !wanted.has(key))) continue;
        if (value === null) delete rows[group]![key]; else rows[group]![key] = value;
      }
    }
    found = change.data.before.beforeRevision === input.revision;
  }
  if (!found) return failure("SOURCE_MISSING", "Original specification revision has no actual version change record");
  const result = graphOnly ? success(confirmationGraph(rows, wanted)) : materializeSourceRows(rows, current.version, wanted);
  return sharedRows && result.ok ? success(structuredClone(result.data)) : result;
}

function materializeSourceRows(rows: Record<string, ChangeRows>, version: Protocol.VersionRef,
  wanted: ReadonlySet<Protocol.SpecFile> | null): Protocol.Result<RetirementSource> {
  const documents: Specs.DocumentSnapshot[] = [];
  for (const value of Object.values(rows.documents!)) {
    const document = value as { file: string; content: string };
    if (wanted !== null && !wanted.has(document.file)) continue;
    const parsed = parseSpecDocument({ ...document, version }); if (!parsed.ok) return parsed;
    documents.push(parsed.data.document);
  }
  const captured = new Map(documents.map(document => [document.file, {
    bytes: Buffer.from(document.content, "utf8"), ranges: new Map(document.chunks.map(range => [range.id, range])),
  }]));
  const chunks: Specs.Chunk[] = [];
  for (const value of Object.values(rows.chunks!)) {
    const chunk = value as Omit<Specs.Chunk, "content">;
    if (wanted !== null && !wanted.has(chunk.file)) continue;
    const document = captured.get(chunk.file), range = document?.ranges.get(chunk.id);
    if (document === undefined || range === undefined) return failure("SOURCE_MISSING", "Original changed chunk lost its file", { chunk: chunk.id });
    const content = document.bytes.subarray(range.startByte, range.endByte);
    if (sha256Bytes(content) !== chunk.source.sha256) return failure("SOURCE_INVALID", "Original changed chunk bytes differ", { chunk: chunk.id });
    chunks.push({ ...chunk, content: content.toString("utf8") });
  }
  return success({ documents, chunks, edges: Object.values(rows.edges!) as Specs.Edge[],
    artifacts: Object.values(rows.artifacts!) as Specs.ArtifactBinding[], testCoverage: Object.values(rows.testCoverage!) as Specs.TestCoverage[],
    interfaceExports: Object.values(rows.interfaceExports!) as Specs.Snapshot["interfaceExports"],
    dependencyUses: Object.values(rows.dependencyUses!) as Specs.Snapshot["dependencyUses"] });
}

type LayerChangeRows = Record<typeof sourceGroups[number], ChangeRows>;

function emptyLayerChangeRows(): LayerChangeRows {
  return { documents: {}, chunks: {}, edges: {}, artifacts: {}, testCoverage: {}, interfaceExports: {}, dependencyUses: {} };
}

function accumulateLayerChange(target: { before: LayerChangeRows; after: LayerChangeRows }, change: SavedLayerChange): Protocol.Result<null> {
  for (const group of new Set([...Object.keys(change.before.rows), ...Object.keys(change.after.rows)])) {
    if (!sourceGroups.some(candidate => candidate === group)) {
      return failure("SOURCE_INVALID", "Confirmed change contains an unknown source group", { file: change.record.target });
    }
    const key = group as keyof LayerChangeRows;
    const before = change.before.rows[key], after = change.after.rows[key];
    if (before === undefined || before === null || typeof before !== "object" || Array.isArray(before) ||
        after === undefined || after === null || typeof after !== "object" || Array.isArray(after) ||
        Object.keys(before).length !== Object.keys(after).length || Object.keys(before).some(id => !Object.hasOwn(after, id))) {
      return failure("SOURCE_INVALID", "Confirmed change has mismatched source rows", { file: change.record.target });
    }
    for (const [id, value] of Object.entries(before)) {
      if (!Object.hasOwn(target.before[key], id)) target.before[key][id] = value;
      target.after[key][id] = after[id];
    }
  }
  return success(null);
}

function confirmedChangeIds(rows: { before: LayerChangeRows; after: LayerChangeRows }, batches: readonly Specs.ChangeBatch[]): Protocol.ChunkId[] {
  const ids = new Set<Protocol.ChunkId>();
  const changed = (group: keyof LayerChangeRows, key: string): boolean =>
    canonicalJson(rows.before[group][key]) !== canonicalJson(rows.after[group][key]);
  for (const batch of batches) {
    for (const { id } of batch.changes.decisions) {
      const before = rows.before.chunks[id] as Specs.Chunk | null | undefined;
      const after = rows.after.chunks[id] as Specs.Chunk | null | undefined;
      if (before?.source.sha256 !== after?.source.sha256 || before?.file !== after?.file) ids.add(id);
    }
    for (const fact of layerGraphChanges(batch.changes.graph)) {
      if (fact.group === "chunks") {
        const before = rows.before.chunks[fact.key] as Specs.Chunk | null | undefined;
        const after = rows.after.chunks[fact.key] as Specs.Chunk | null | undefined;
        if (before?.file !== after?.file || before?.role !== after?.role || before?.containingChunk !== after?.containingChunk ||
            before?.source.sha256 !== after?.source.sha256) ids.add(fact.owner);
      } else if (fact.group === "edges" && changed("edges", fact.key)) {
        const edge = (rows.after.edges[fact.key] ?? rows.before.edges[fact.key]) as Specs.Edge;
        ids.add(edge.src);
        ids.add(edge.dst);
      } else if (fact.group === "dependencyUses") {
        if (Object.keys(rows.after.dependencyUses).some(key => {
          const [consumer, provider] = JSON.parse(key) as string[];
          return canonicalJson([consumer, provider]) === fact.key && changed("dependencyUses", key);
        })) ids.add(fact.owner);
      } else if (changed(fact.group, fact.key)) {
        ids.add(fact.owner);
      }
    }
  }
  return [...ids].sort(compareStr);
}

function fileKeysForBatch(batch: Specs.ChangeBatch): Protocol.SpecFile[] {
  const files = new Set<Protocol.SpecFile>();
  for (const decision of batch.changes.decisions) {
    if (decision.action === "add") files.add(decision.placement.file);
    else {
      files.add(decision.before.file);
      if (decision.action === "modify" && decision.placement !== undefined) files.add(decision.placement.file);
    }
  }
  for (const node of batch.changes.graph.nodes.set) files.add(node.file);
  return [...files];
}

function confirmationRowSelected(group: keyof LayerChangeRows, key: string, row: unknown,
  files: ReadonlySet<Protocol.SpecFile>, ids: ReadonlySet<Protocol.ChunkId>): boolean {
  if (group === "documents") return files.has(key);
  if (group === "chunks" || group === "artifacts" || group === "testCoverage") return ids.has(key);
  if (row === null || row === undefined) return false;
  if (group === "edges") {
    const edge = row as Specs.Edge;
    return ids.has(edge.src) || ids.has(edge.dst);
  }
  if (group === "interfaceExports") return ids.has((row as Specs.Snapshot["interfaceExports"][number]).boundary);
  const use = row as Specs.Snapshot["dependencyUses"][number];
  return [use.consumer, use.provider, use.boundaryConsumer, use.boundaryProvider].some(id => ids.has(id));
}

function selectedConfirmationRows(snapshot: Specs.Snapshot | IndexedView,
  files: ReadonlySet<Protocol.SpecFile>, ids: ReadonlySet<Protocol.ChunkId>,
  documents: readonly Specs.DocumentSnapshot[]): LayerChangeRows {
  const rows = emptyLayerChangeRows();
  if ("index" in snapshot) {
    const nodes = new Map(snapshot.graph.nodes.filter(({ id }) => ids.has(id)).map(node => [node.id, node]));
    for (const { range, ...row } of snapshot.index.chunks) {
      if (!ids.has(row.id)) continue;
      const node = nodes.get(row.id)!;
      rows.chunks[row.id] = { ...row, layer: node.layer, role: node.role, containingChunk: node.containingChunk,
        source: { version: snapshot.version, file: row.file, chunk: row.id, sha256: range.sha256 } };
    }
  } else {
    rows.chunks = Object.fromEntries(snapshot.chunks.filter(({ id }) => ids.has(id)).map(({ content: _body, ...chunk }) => [chunk.id, chunk]));
  }
  for (const document of documents) if (files.has(document.file)) {
    rows.documents[document.file] = { file: document.file, content: document.content };
  }
  const graph = "index" in snapshot ? snapshot.graph : snapshot;
  for (const group of ["edges", "artifacts", "testCoverage", "interfaceExports", "dependencyUses"] as const) {
    for (const entry of graph[group]) {
      const key = group === "artifacts" || group === "testCoverage"
        ? sourceRowKey(group, entry as unknown as Record<string, unknown>) : "";
      if (confirmationRowSelected(group, key, entry, files, ids)) {
        rows[group][key || sourceRowKey(group, entry as unknown as Record<string, unknown>)] = entry;
      }
    }
  }
  return rows;
}

function rewindLayerConfirmationRows(rows: LayerChangeRows, change: SavedLayerChange,
  files: ReadonlySet<Protocol.SpecFile>, ids: ReadonlySet<Protocol.ChunkId>): void {
  for (const group of sourceGroups) {
    for (const [key, value] of Object.entries(change.before.rows[group] ?? {})) {
      if (!confirmationRowSelected(group, key, value ?? change.after.rows[group]?.[key], files, ids)) continue;
      if (value === null) delete rows[group][key];
      else rows[group][key] = value;
    }
  }
}

interface SelectedConfirmationRows {
  graph: LayerConfirmationGraph;
  documents: ChangeRows;
}

/** Read the current ranges only where a real changed-document row has no historical body. */
async function materializeConfirmationSelection(input: {
  project: Protocol.ProjectContext; version: Protocol.VersionRef; current: Specs.Snapshot | IndexedView;
  before: SelectedConfirmationRows; after: SelectedConfirmationRows;
}): Protocol.AsyncResult<{ before: RetirementSource; after: RetirementSource }> {
  const { project, version, current, before, after } = input;
  const needed = new Set<Protocol.ChunkId>();
  for (const side of [before, after]) for (const { id, file } of side.graph.chunks) {
    if (!Object.hasOwn(side.documents, file)) needed.add(id);
  }
  const bodies = new Map<Protocol.ChunkId, Specs.ChunkText>();
  if (needed.size > 0) {
    if ("index" in current) {
      const selected = await readMutationSnapshot({ project, version, selection: { files: [], chunks: [...needed] },
        expectedMutationRevision: current.mutationRevision });
      if (!selected.ok) return selected;
      for (const { source, content } of selected.data.sections) bodies.set(source.chunk, { source, content });
    } else {
      for (const chunk of current.chunks) if (needed.has(chunk.id)) bodies.set(chunk.id, chunk);
    }
  }
  const historical = new Map<object, Map<Protocol.ChunkId, Specs.ParsedSpecChunk>>();
  const materialize = ({ graph, documents }: SelectedConfirmationRows): Protocol.Result<RetirementSource> => {
    const chunks: Specs.Chunk[] = [];
    for (const chunk of graph.chunks) {
      const { file, id } = chunk;
      let body = bodies.get(id);
      if (Object.hasOwn(documents, file)) {
        const row = documents[file] as { file?: unknown; content?: unknown } | null;
        if (row === null || typeof row !== "object" || row.file !== file || typeof row.content !== "string") {
          return failure("SOURCE_INVALID", "Confirmed change has an invalid document source", { file, chunk: id });
        }
        let parsed = historical.get(row);
        if (parsed === undefined) {
          const document = parseSpecDocument({ file, version, content: row.content });
          if (!document.ok) return document;
          parsed = new Map(document.data.chunks.map((item) => [item.id, item]));
          historical.set(row, parsed);
        }
        body = parsed.get(id);
      }
      if (body === undefined) return failure("SOURCE_MISSING", "Confirmed change has no source for the selected chunk", { file, chunk: id });
      if (body.source.file !== file || body.source.sha256 !== chunk.source.sha256 || sha256Hex(body.content) !== chunk.source.sha256) {
        return failure("SOURCE_INVALID", "Confirmed change differs from the selected chunk bytes", { file, chunk: id });
      }
      chunks.push({ ...chunk, content: body.content });
    }
    return success({ ...graph, chunks, documents: [] });
  };
  const old = materialize(before); if (!old.ok) return old;
  const next = materialize(after); if (!next.ok) return next;
  return success({ before: old.data, after: next.data });
}

type ContractGraphRows = Pick<Graph, "edges" | "interfaceExports" | "dependencyUses">;

function addConfirmationMember<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  const members = map.get(key) ?? new Set<V>();
  members.add(value);
  map.set(key, members);
}

/** Select declarations and publication boundaries that may explain this interval's actual changes. */
function confirmationContractOwners(rows: { before: LayerChangeRows; after: LayerChangeRows },
  graph: ContractGraphRows): Set<Protocol.ChunkId> {
  const changed = new Set<Protocol.ChunkId>();
  for (const [id, value] of Object.entries(rows.before.chunks)) {
    const before = value as Specs.Chunk | null;
    const after = rows.after.chunks[id] as Specs.Chunk | null;
    if ((before?.layer === "fsd" || after?.layer === "fsd") && before?.source.sha256 !== after?.source.sha256) changed.add(id);
  }
  type Publication = ContractGraphRows["interfaceExports"][number];
  type Use = ContractGraphRows["dependencyUses"][number];
  const publications = new Map<string, Set<Publication>>();
  const addPublication = (id: Protocol.ChunkId, publication: Publication): void => {
    const entries = publications.get(id) ?? new Set<Publication>();
    entries.add(publication);
    publications.set(id, entries);
  };
  for (const publication of graph.interfaceExports) {
    addPublication(publication.boundary, publication);
    addPublication(publication.definition, publication);
    addPublication(publication.implementation, publication);
  }
  for (const [key, value] of Object.entries(rows.before.interfaceExports)) {
    const before = value as Publication | null;
    const after = rows.after.interfaceExports[key] as Publication | null;
    for (const publication of [before, after]) if (publication !== null) {
      addPublication(publication.boundary, publication);
      addPublication(publication.definition, publication);
      addPublication(publication.implementation, publication);
      if (!isDeepStrictEqual(before, after)) changed.add(publication.boundary);
    }
  }
  for (const [key, before] of Object.entries(rows.before.dependencyUses)) {
    const after = rows.after.dependencyUses[key];
    if (isDeepStrictEqual(before, after)) continue;
    for (const candidate of [before, after]) if (candidate != null) {
      const use = candidate as Use;
      changed.add(use.consumer);
      changed.add(use.provider);
      changed.add(use.boundaryProvider);
    }
  }
  if (changed.size === 0) return changed;

  const users = new Map<string, Set<Protocol.ChunkId>>();
  const addUser = (key: string, consumer: Protocol.ChunkId): void => {
    const owners = users.get(key) ?? new Set<Protocol.ChunkId>();
    owners.add(consumer);
    users.set(key, owners);
  };
  const currentUses = new Set(graph.dependencyUses);
  for (const value of [...Object.values(rows.before.dependencyUses), ...Object.values(rows.after.dependencyUses)]) {
    if (value !== null) currentUses.add(value as Use);
  }
  const usersByProvider = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  const usedProviders = new Set<Protocol.ChunkId>();
  const usesByConsumer = new Map<Protocol.ChunkId, Set<Use>>();
  for (const use of currentUses) {
    addConfirmationMember(usesByConsumer, use.consumer, use);
    addConfirmationMember(usesByConsumer, use.boundaryConsumer, use);
    usedProviders.add(use.provider);
    usedProviders.add(use.boundaryProvider);
    if (use.symbols.length > 0 && publications.has(use.consumer)) {
      const consumers = usersByProvider.get(use.provider) ?? new Set<Protocol.ChunkId>();
      consumers.add(use.consumer);
      usersByProvider.set(use.provider, consumers);
    }
    for (const symbol of use.symbols) {
      addUser(canonicalJson([use.provider, symbol]), use.consumer);
      addUser(canonicalJson([use.boundaryProvider, symbol]), use.consumer);
    }
  }
  for (const edge of graph.edges) if (edge.rel === "depends_on" || edge.rel === "decomposes") {
    usedProviders.add(edge.rel === "depends_on" ? edge.dst : edge.src);
  }
  for (const side of [rows.before, rows.after]) for (const value of Object.values(side.edges)) {
    const edge = value as Specs.Edge | null;
    if (edge?.rel === "depends_on") usedProviders.add(edge.dst);
    if (edge?.rel === "decomposes") usedProviders.add(edge.src);
  }
  const material = new Set<Protocol.ChunkId>();
  const includePublication = ({ boundary, definition, implementation }: Publication): void => {
    material.add(boundary);
    material.add(definition);
    material.add(implementation);
  };
  for (const id of changed) {
    if (usedProviders.has(id)) material.add(id);
    for (const consumer of usersByProvider.get(id) ?? []) changed.add(consumer);
    for (const publication of publications.get(id) ?? []) {
      includePublication(publication);
      const { boundary, definition, symbol } = publication;
      for (const key of [canonicalJson([boundary, symbol]), canonicalJson([definition, symbol])]) {
        for (const consumer of users.get(key) ?? []) if (publications.has(consumer)) changed.add(consumer);
      }
    }
  }
  // The references of affected declarations can require other providers.
  // Their declarations supply context without becoming independent origins.
  for (const id of material) {
    for (const publication of publications.get(id) ?? []) if (publication.boundary === id) {
      includePublication(publication);
    }
    for (const use of usesByConsumer.get(id) ?? []) {
      material.add(use.provider);
      material.add(use.boundaryProvider);
    }
  }
  return material;
}

function ordinaryTddRoot(node: Specs.NodeFact | undefined): boolean {
  return node?.layer === "tdd" && node.role === "root" && node.containingChunk === null;
}

/** Index slots that locate declarations, including later reattachments. */
function confirmationContractLocations(graph: ContractGraphRows, nodes: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>,
  batches: readonly Specs.ChangeBatch[]): Map<Protocol.ChunkId, Set<Protocol.ChunkId>> {
  const roots = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  const add = ({ rel, src, dst }: Specs.Edge): void => {
    if (rel === "details" && ordinaryTddRoot(nodes.get(dst))) addConfirmationMember(roots, src, dst);
  };
  for (const edge of graph.edges) add(edge);
  for (const { changes: { graph: delta } } of batches) {
    for (const edge of delta.add) add(edge);
    for (const edge of delta.remove) add(edge);
  }
  return roots;
}

/** Pass original, byte-checked declarations and shared clauses to the graph query. */
async function materializeConfirmationContracts(input: Parameters<typeof materializeConfirmationSelection>[0],
  owners: ReadonlySet<Protocol.ChunkId>): Protocol.AsyncResult<{ before: LayerConfirmationGraph; after: LayerConfirmationGraph }> {
  const { before, after } = input;
  const select = ({ graph, documents }: SelectedConfirmationRows): SelectedConfirmationRows => ({
    graph: { ...graph, chunks: graph.chunks.filter(({ id, layer }) => layer === "fsd" && owners.has(id)) }, documents,
  });
  const materialized = await materializeConfirmationSelection({ ...input, before: select(before), after: select(after) });
  if (!materialized.ok) return materialized;
  const withBodies = (graph: LayerConfirmationGraph, chunks: Specs.Chunk[]): LayerConfirmationGraph => {
    const bodies = new Map(chunks.map(chunk => [chunk.id, chunk]));
    return { ...graph, chunks: graph.chunks.map(chunk => bodies.get(chunk.id) ?? chunk) };
  };
  return success({ before: withBodies(before.graph, materialized.data.before.chunks),
    after: withBodies(after.graph, materialized.data.after.chunks) });
}

const confirmationSourceSelectionSchema = z.array(z.object({
  confirmationId: z.string().regex(SHA256_PATTERN),
  sourceIds: z.array(z.string().min(1)).min(1),
}).strict());

type ReadLayerConfirmationsInput = { project: Protocol.ProjectContext; version: Protocol.VersionId; layer: Protocol.Layer };
type ReadLayerConfirmationSourcesInput = ReadLayerConfirmationsInput & { projection?: never; sources?: LayerConfirmationSourceSelection[] };
type ReadLayerConfirmationProjection = "identities" | "graph";

function confirmationGraph(rows: Record<string, ChangeRows>, files: ReadonlySet<Protocol.SpecFile> | null = null): LayerConfirmationGraph {
  const chunks = Object.values(rows.chunks!) as LayerConfirmationGraph["chunks"];
  return { chunks: files === null ? chunks : chunks.filter(({ file }) => files.has(file)),
    edges: Object.values(rows.edges!) as LayerConfirmationGraph["edges"],
    artifacts: Object.values(rows.artifacts!) as LayerConfirmationGraph["artifacts"],
    testCoverage: Object.values(rows.testCoverage!) as LayerConfirmationGraph["testCoverage"],
    interfaceExports: Object.values(rows.interfaceExports!) as LayerConfirmationGraph["interfaceExports"],
    dependencyUses: Object.values(rows.dependencyUses!) as LayerConfirmationGraph["dependencyUses"] };
}

/** Read effective confirmation identities, graph rows, or selected source bodies. */
export function readLayerConfirmations(input: ReadLayerConfirmationsInput & { projection: "identities" },
  observed?: LayerSourceObservation): Protocol.AsyncResult<LayerConfirmationIdentity[]>;
export function readLayerConfirmations(input: ReadLayerConfirmationsInput & { projection: "graph" },
  observed?: LayerSourceObservation, recoverTddSources?: boolean): Protocol.AsyncResult<LayerConfirmedGraph[]>;
export function readLayerConfirmations(input: ReadLayerConfirmationSourcesInput,
  observed?: LayerSourceObservation, recoverTddSources?: boolean): Protocol.AsyncResult<LayerConfirmedSource[]>;
export async function readLayerConfirmations(input: ReadLayerConfirmationsInput & {
  projection?: ReadLayerConfirmationProjection; sources?: LayerConfirmationSourceSelection[];
}, observed?: LayerSourceObservation, recoverTddSources = false): Protocol.AsyncResult<LayerConfirmationIdentity[] | LayerConfirmedGraph[] | LayerConfirmedSource[]> {
  return withLayerSourceReads(() => loadLayerConfirmations(input, observed, recoverTddSources));
}

async function loadLayerConfirmations(input: ReadLayerConfirmationsInput & {
  projection?: ReadLayerConfirmationProjection; sources?: LayerConfirmationSourceSelection[];
}, observed: LayerSourceObservation | undefined, recoverTddSources: boolean):
Protocol.AsyncResult<LayerConfirmationIdentity[] | LayerConfirmedGraph[] | LayerConfirmedSource[]> {
  try {
    const sharedRows = layerSourceReadScope.getStore()?.reads !== undefined;
    const fields = ["project", "version", "layer", ...(input?.projection === undefined ? [] : ["projection"]),
      ...(input?.sources === undefined ? [] : ["sources"])];
    if (!exactJson(input, fields) || !["prd", "fsd", "tdd"].includes(input.layer) ||
        input.projection !== undefined && (input.projection !== "identities" && input.projection !== "graph" || input.sources !== undefined)) {
      return failure("USAGE_ERROR", "Layer confirmations require project, version and layer with an optional projection or source selection");
    }
    const wanted = new Map<string, Set<Protocol.ChunkId>>();
    if (input.sources !== undefined) {
      const parsed = confirmationSourceSelectionSchema.safeParse(input.sources);
      if (!parsed.success) return failure("USAGE_ERROR", "Confirmation source selection requires real confirmation and chunk identities", { field: "sources" });
      for (const { confirmationId, sourceIds } of parsed.data) {
        if (wanted.has(confirmationId) || new Set(sourceIds).size !== sourceIds.length) {
          return failure("USAGE_ERROR", "Confirmation source selection contains duplicate identities", { field: "sources" });
        }
        wanted.set(confirmationId, new Set(sourceIds));
      }
    }
    const unavailable = () => wanted.size === 0 ? success([]) : failure("SOURCE_MISSING", "Selected layer confirmation is unavailable", { field: "sources" });
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const metadata = await readVersionMetaState(project.data, version.data); if (!metadata.ok) return metadata;
    if (phaseRank(metadata.data.meta.phase as Protocol.Phase) < phaseRank(phaseForLayer(input.layer, true))) return unavailable();
    const versionRef = { kind: "version" as const, id: version.data };
    const semanticOnly = isLayerSemanticObservation(observed) ? observed : undefined;
    if (observed !== undefined && "revision" in observed) {
      const observation = "index" in observed ? observed : observed.semantic;
      const mutationRevision = "index" in observed ? observed.mutationRevision : observed.revision;
      if (!sameProjectContext(observation.project, project.data) || !sameVersionRef(observation.version, versionRef) ||
          mutationRevision !== metadata.data.meta.lifecycle?.mutationRevision) {
        return failure("STALE_INPUT", "Layer confirmation observation differs from the current version");
      }
    }
    const state = await readLayerStateRecord(project.data, version.data, observed?.history,
      observed !== undefined && "index" in observed ? observed : undefined);
    if (!state.ok) return state;
    if (state.data.kind !== "current") return unavailable();
    const working = state.data.capture.state;
    if (semanticOnly !== undefined) {
      const checked = checkLayerSemanticObservation(project.data, version.data, semanticOnly.semantic, working, metadata.data.meta.lifecycle);
      if (!checked.ok) return checked;
    }
    const batches = state.data.history?.batches ?? [];
    const restoredFsd = recoverTddSources && input.layer === "fsd"
      ? reconfirmedFsdSources(working, batches) : new Map<string, Map<string, string>>();
    const allRecords = (working.confirmations ?? []).filter(record => record.layer === input.layer &&
      (!record.invalidated || recoverTddSources && restoredFsd.has(record.id)));
    const records = input.sources === undefined ? allRecords : allRecords.filter(({ id }) => wanted.has(id));
    if ((input.sources !== undefined && records.length !== wanted.size) || records.length === 0) return unavailable();
    const acceptedSources = acceptedConfirmationSources(working);
    const byId = new Map(batches.map((batch, index) => [batch.id, { batch, index }]));
    const saved = new Map<string, SavedLayerChange>();
    const load = async (batch: Specs.ChangeBatch, expected?: string): Protocol.AsyncResult<SavedLayerChange> => {
      const cached = saved.get(batch.id);
      const read = cached === undefined ? await readSourceChange(project.data, version.data, batch.id, batches) : success(cached);
      if (!read.ok) return read;
      const { record, after, bytes } = read.data;
      if (record.base_hash !== batch.baseRevision || after.afterRevision !== batch.candidateSemanticRevision ||
          expected !== undefined && sha256Bytes(bytes) !== expected) {
        return failure("SOURCE_INVALID", "Layer confirmation differs from its actual accepted change", { file: record.target });
      }
      saved.set(batch.id, read.data);
      return read;
    };
    const selected: { record: LayerConfirmationRecord; identity: LayerConfirmationIdentity;
      files: Set<Protocol.SpecFile>; projectionIds: Protocol.ChunkId[]; structuralFiles: Protocol.SpecFile[];
      contractRows?: { before: LayerChangeRows; after: LayerChangeRows };
      contractOwners: Set<Protocol.ChunkId>; contractLocations: Set<Protocol.ChunkId> }[] = [];
    for (const record of records) {
      const rows = { before: emptyLayerChangeRows(), after: emptyLayerChangeRows() };
      const selectedBatches: Specs.ChangeBatch[] = [];
      const carriedOwners = new Set<string>();
      for (const change of record.changes) {
        const { batch, index } = byId.get(change.id)!;
        const read = await load(batch, change.sha256); if (!read.ok) return read;
        // A carried source can support an accepted target without being a new interval change.
        if (index < record.beforeIndex) {
          if (record.layer === "fsd") for (const source of fsdDesignOwners(batch)) carriedOwners.add(source);
          continue;
        }
        const combined = accumulateLayerChange(rows, read.data); if (!combined.ok) return combined;
        selectedBatches.push(batch);
      }
      const { id, layer, beforeRevision, afterRevision } = record;
      const actualChanges = confirmedChangeIds(rows, selectedBatches);
      const changed = new Set(actualChanges);
      const restored = restoredFsd.get(id);
      const missing = acceptedSources.get(id)?.find(({ source }) => !changed.has(source) && !carriedOwners.has(source));
      const changedChunks = record.invalidated ? actualChanges.filter(source => restored?.has(source)) : actualChanges;
      if (missing !== undefined) {
        return failure("SOURCE_INVALID", "Accepted source is absent from the referenced confirmation's actual changes", {
          file: missing.file, chunk: missing.source, field: "confirmationSources",
        });
      }
      const requested = wanted.get(record.id);
      const sourceIds = requested === undefined ? changedChunks : changedChunks.filter((id) => requested.has(id));
      if (requested !== undefined && sourceIds.length !== requested.size) {
        return failure("SOURCE_MISSING", "Selected chunk is not an effective source of this confirmation", {
          chunk: [...requested].find((id) => !sourceIds.includes(id))!, field: "sources",
        });
      }
      const files = new Set(requested === undefined && !record.invalidated ? Object.keys(rows.before.documents) : []);
      for (const chunk of sourceIds) for (const side of [rows.before, rows.after]) {
        const member = side.chunks[chunk] as Specs.Chunk | null | undefined;
        if (member !== undefined && member !== null) files.add(member.file);
      }
      // Replay the actual interval structurally while limiting source eligibility to the recovered owners.
      const recoverGraph = input.projection === "graph" && record.invalidated;
      const projectionIds = recoverGraph ? actualChanges : sourceIds;
      const structuralFiles = recoverGraph ? actualChanges.flatMap(chunk => {
        const before = rows.before.chunks[chunk] as Specs.Chunk | null | undefined;
        const after = rows.after.chunks[chunk] as Specs.Chunk | null | undefined;
        if (before?.file === after?.file) return [];
        return [before, after].flatMap(node => node?.role === "root" ? [node.file] : []);
      }) : [];
      selected.push({ record, files, projectionIds, structuralFiles, contractOwners: new Set(), contractLocations: new Set(),
        ...(input.projection === "graph" && recoverTddSources && layer === "fsd" &&
          working.base.configurationRevision === undefined ? { contractRows: rows } : {}),
        identity: { id, layer, beforeRevision, afterRevision, changedChunks, batchIds: selectedBatches.map(batch => batch.id) } });
    }
    if (input.projection === "identities") return success(selected.map(({ identity }) => identity));
    const affected = new Set(selected.flatMap(({ projectionIds }) => projectionIds));
    const indexed = observed === undefined && affected.size > 0
      ? await readMutationSnapshot({ project: project.data, version: versionRef, scope: { ids: [], files: [] } })
      : success(observed !== undefined && "index" in observed ? observed : null);
    if (!indexed.ok) return indexed;
    if (indexed.data !== null && indexed.data.mutationRevision !== metadata.data.meta.lifecycle?.mutationRevision) {
      return failure("STALE_INPUT", "Layer confirmation index differs from the current version");
    }
    const full = observed !== undefined && "semantic" in observed ? observed.semantic : undefined;
    const currentChunks = full?.chunks ?? indexed.data?.index.chunks ?? [];
    const currentGraph = full ?? indexed.data?.graph;
    if (currentGraph?.graphSchema === "ait-specgraph/2" && selected.some(entry => entry.contractRows !== undefined)) {
      const nodes = new Map<Protocol.ChunkId, Specs.NodeFact>();
      for (const batch of batches) for (const node of batch.changes.graph.nodes.set) nodes.set(node.id, node);
      for (const node of full?.chunks ?? indexed.data?.graph.nodes ?? []) nodes.set(node.id, node);
      const locations = confirmationContractLocations(currentGraph, nodes, batches);
      for (const entry of selected) if (entry.contractRows !== undefined) {
        const owners = confirmationContractOwners(entry.contractRows, currentGraph);
        entry.contractOwners = new Set([...owners].filter(id => nodes.get(id)?.layer === "fsd"));
        for (const id of owners) {
          if (ordinaryTddRoot(nodes.get(id))) entry.contractLocations.add(id);
          for (const root of locations.get(id) ?? []) entry.contractLocations.add(root);
        }
        for (const id of entry.contractOwners) affected.add(id);
      }
    }
    const structuralFiles = new Set(selected.flatMap(record => record.structuralFiles));
    const currentMembers = new Map<Protocol.SpecFile, Protocol.ChunkId[]>();
    for (const { id, file } of currentChunks) if (structuralFiles.has(file)) {
      const members = currentMembers.get(file) ?? [];
      members.push(id);
      currentMembers.set(file, members);
      affected.add(id);
    }
    const currentFile = new Map(currentChunks.filter(({ id }) => affected.has(id)).map(({ id, file }) => [id, file]));
    const indexByScope = new Map<string, number[]>();
    const historicalFiles = new Map<Protocol.ChunkId, Set<Protocol.SpecFile>>();
    const allFiles = new Set([...currentFile.values(), ...selected.flatMap(({ files }) => [...files])]);
    for (const batch of batches) for (const decision of batch.changes.decisions) {
      if (!affected.has(decision.id)) continue;
      const files = historicalFiles.get(decision.id) ?? new Set<Protocol.SpecFile>();
      if (decision.action === "add") files.add(decision.placement.file);
      else {
        files.add(decision.before.file);
        if (decision.action === "modify" && decision.placement !== undefined) files.add(decision.placement.file);
      }
      historicalFiles.set(decision.id, files);
      for (const file of files) allFiles.add(file);
    }
    const addPosition = (key: string, position: number): void => {
      const positions = indexByScope.get(key);
      if (positions === undefined) indexByScope.set(key, [position]);
      else positions.push(position);
    };
    for (const [position, batch] of batches.entries()) {
      if (!ordinaryLayerSourceBatch(batch) || !changesLayerDesign(batch)) continue;
      for (const id of batchTouchedIds(batch)) if (affected.has(id)) addPosition(id, position);
      for (const file of fileKeysForBatch(batch)) if (allFiles.has(file)) addPosition(file, position);
    }
    const locationIds = new Set(selected.flatMap(({ contractLocations }) => [...contractLocations]));
    const locationPositions = new Map<Protocol.ChunkId, Set<number>>();
    if (locationIds.size > 0) for (const [position, batch] of batches.entries()) {
      if (!ordinaryLayerSourceBatch(batch)) continue;
      for (const { group, owner } of layerGraphChanges(batch.changes.graph)) {
        if (group !== "testCoverage" && locationIds.has(owner)) addConfirmationMember(locationPositions, owner, position);
      }
    }
    const graphs: LayerConfirmedGraph[] = [];
    const sources: LayerConfirmedSource[] = [];
    const graphOnly = input.projection === "graph";
    const selectedBodies = input.sources !== undefined;
    for (const { record, identity, files, projectionIds, structuralFiles, contractOwners, contractLocations } of selected) {
      const contractFiles = new Set<Protocol.SpecFile>();
      const ids = new Set([...projectionIds, ...contractOwners, ...structuralFiles.flatMap(file => currentMembers.get(file) ?? [])]);
      for (const id of contractOwners) {
        const current = currentFile.get(id);
        if (current !== undefined) contractFiles.add(current);
        for (const historical of historicalFiles.get(id) ?? []) contractFiles.add(historical);
      }
      for (const id of ids) {
        const file = currentFile.get(id);
        if (file !== undefined) files.add(file);
        for (const historical of historicalFiles.get(id) ?? []) files.add(historical);
      }
      const current = full ?? indexed.data;
      if (ids.size === 0) {
        const empty = confirmationGraph(emptyLayerChangeRows());
        if (graphOnly) graphs.push({ ...identity, before: empty, after: empty });
        else sources.push({ ...identity, before: { ...empty, chunks: [], documents: [] }, after: { ...empty, chunks: [], documents: [] } });
        continue;
      }
      if (current === null) return failure("SOURCE_MISSING", "Layer confirmation has no current source index", { field: "sources" });
      const documents = graphOnly || selectedBodies ? success<Specs.DocumentSnapshot[]>([])
        : "index" in current ? await readIndexedSourceDocuments(current, files) : success(current.documents);
      if (!documents.ok) return documents;
      const rowIds = new Set([...ids, ...contractLocations]);
      const rows = selectedConfirmationRows(current, files, rowIds, documents.data);
      const positions = [...new Set([
        ...[...files, ...ids].flatMap(key => indexByScope.get(key) ?? []),
        ...[...contractLocations].flatMap(id => [...(locationPositions.get(id) ?? [])]),
      ])].filter(position => position >= record.beforeIndex).sort((left, right) => right - left);
      let afterGraph: LayerConfirmationGraph | undefined;
      let afterSource: RetirementSource | undefined;
      let afterSelection: SelectedConfirmationRows | undefined;
      for (const position of positions) {
        if (position < record.afterIndex && afterGraph === undefined && afterSource === undefined && afterSelection === undefined) {
          if (graphOnly && contractOwners.size === 0) afterGraph = confirmationGraph(rows);
          else if (graphOnly || selectedBodies) afterSelection = { graph: confirmationGraph(rows), documents: { ...rows.documents } };
          else {
            const view = materializeSourceRows(rows, versionRef, files); if (!view.ok) return view;
            afterSource = view.data;
          }
        }
        const read = await load(batches[position]!); if (!read.ok) return read;
        if (graphOnly && afterSelection !== undefined) {
          // The latest changed row below the boundary supplies the original after-body
          // where no later change in the file supplied it during the rewind.
          for (const [file, document] of Object.entries(read.data.after.rows.documents ?? {})) {
            if (contractFiles.has(file) && document !== null && !Object.hasOwn(afterSelection.documents, file))
              afterSelection.documents[file] = document;
          }
        }
        rewindLayerConfirmationRows(rows, read.data, graphOnly ? contractFiles : files, rowIds);
      }
      if (graphOnly) {
        const before = confirmationGraph(rows);
        const projected = afterSelection === undefined ? success({ before, after: afterGraph ?? before })
          : await materializeConfirmationContracts({ project: project.data, version: versionRef, current,
            before: { graph: before, documents: rows.documents }, after: afterSelection }, contractOwners);
        if (!projected.ok) return projected;
        graphs.push({ ...identity, ...projected.data,
          ...(record.invalidated ? { reconfirmedBySource: restoredFsd.get(record.id)! } : {}) });
      } else if (selectedBodies) {
        const before = { graph: confirmationGraph(rows), documents: rows.documents };
        const materialized = await materializeConfirmationSelection({ project: project.data, version: versionRef, current, before,
          after: afterSelection ?? before });
        if (!materialized.ok) return materialized;
        sources.push({ ...identity, ...materialized.data });
      } else {
        const before = materializeSourceRows(rows, versionRef, files); if (!before.ok) return before;
        sources.push({ ...identity, before: before.data, after: afterSource ?? before.data });
      }
    }
    const result = graphOnly ? graphs : sources;
    return success(sharedRows ? structuredClone(result) : result);
  } catch (error) { return caughtFailure(error, "cannot read layer confirmations"); }
}

type LayerManifestIdentity = Pick<LayerSourceRef, "path" | "sha256">;
async function readStoredLayerSource(project: Protocol.ProjectContext, version: string, source: LayerSourceRef | LayerManifestIdentity,
  fixedHistoricalBase = false):
Protocol.AsyncResult<{ snapshot: Specs.Snapshot; paths: string[] }> {
  if (source === null || typeof source !== "object" || Array.isArray(source))
    return failure("SOURCE_INVALID", "accepted layer source identity is invalid");
  if ("revision" in source) {
    const reference = checkedLayerSourceRef(source, version, "accepted"); if (!reference.ok) return reference;
  } else if (!exactJson(source, ["path", "sha256"]) || typeof source.sha256 !== "string" || !SHA256_PATTERN.test(source.sha256) ||
      source.path !== layerSourcePath(version, source.sha256)) {
    return failure("SOURCE_INVALID", "accepted manifest identity is outside its version-owned location");
  }
  const file = source.path, raw = await readBytes({ scope: { root: project.cwd }, path: file }); if (!raw.ok) return raw;
  if (raw.data.state === "unreadable") return failure("READ_FAILED", raw.data.issue.message, { file, issues: [raw.data.issue] });
  if (raw.data.state === "absent") return failure("SOURCE_MISSING", "accepted layer source is missing", { file });
  if (raw.data.sha256 !== source.sha256) return failure("SOURCE_INVALID", "accepted layer source bytes do not match their reference", { file });
  const decoded = decodeRecord({ format: "json", bytes: raw.data.bytes }); if (!decoded.ok) return decoded;
  const value = decoded.data.value;
  if (!exactJson(value, ["schema", "version", "snapshot"]) || value.schema !== "ait-layer-source/1" || value.version !== version ||
      value.snapshot === null || typeof value.snapshot !== "object" || Array.isArray(value.snapshot) || Object.hasOwn(value.snapshot, "project"))
    return failure("SOURCE_INVALID", "accepted layer source envelope is invalid", { file });
  const stored = value.snapshot as Record<string, unknown>, paths = new Set<string>([file]);
  const loadedDocuments = new Map<string, string>(), documentBytes = new Map<string, Uint8Array>();
  const restoreGroup = async (chunksValue: unknown, documentsValue: unknown): Protocol.AsyncResult<{ chunks: unknown[]; documents: Specs.DocumentSnapshot[] }> => {
    if (!Array.isArray(chunksValue) || !Array.isArray(documentsValue)) return failure("SOURCE_INVALID", "accepted source document group is invalid", { file });
    const documents: Specs.DocumentSnapshot[] = [];
    for (const encoded of documentsValue) {
      if (!exactJson(encoded, ["file", "version", "sha256", "headerEndByte", "chunks", "body"]) ||
          !exactJson(encoded.body, ["path", "sha256", "byteLength"]) || typeof encoded.sha256 !== "string" || !SHA256_PATTERN.test(encoded.sha256) ||
          !isLayerDocumentSource(encoded.body.path, encoded.sha256, String(encoded.file)) || encoded.body.sha256 !== encoded.sha256 ||
          typeof encoded.body.byteLength !== "number" || !Number.isSafeInteger(encoded.body.byteLength) || encoded.body.byteLength < 0)
        return failure("SOURCE_INVALID", "accepted source document reference is invalid", { file });
      const documentPath = encoded.body.path as string;
      let content = loadedDocuments.get(documentPath);
      if (content === undefined) {
        const read = await readBytes({ scope: { root: project.cwd }, path: documentPath }); if (!read.ok) return read;
        if (read.data.state === "unreadable") return failure("READ_FAILED", read.data.issue.message, { file: documentPath, issues: [read.data.issue] });
        if (read.data.state === "absent") return failure("SOURCE_MISSING", "accepted source original document is missing", { file: documentPath });
        if (read.data.sha256 !== encoded.sha256 || read.data.bytes.byteLength !== encoded.body.byteLength)
          return failure("SOURCE_INVALID", "accepted source original document bytes do not match their reference", { file: documentPath });
        try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.data.bytes); }
        catch { return failure("SOURCE_INVALID", "accepted source original document is not UTF-8", { file: documentPath }); }
        loadedDocuments.set(documentPath, content);
        documentBytes.set(documentPath, read.data.bytes);
      } else if (documentBytes.get(documentPath)?.byteLength !== encoded.body.byteLength) {
        return failure("SOURCE_INVALID", "accepted source document has inconsistent byte lengths", { file: documentPath });
      }
      if (documentPath === layerDocumentPath(version, encoded.sha256)) paths.add(documentPath);
      documentBytes.set(String(encoded.file) + ":" + encoded.sha256, documentBytes.get(documentPath)!);
      const { body: _body, ...document } = encoded;
      const parsed = SpecsDocumentSnapshotSchema.safeParse({ ...document, content });
      if (!parsed.success) return failure("SOURCE_INVALID", "accepted source original document metadata is invalid", { file: documentPath });
      documents.push(parsed.data);
    }
    const chunks: unknown[] = [];
    for (const encoded of chunksValue) {
      if (!exactJson(encoded, ["id", "file", "layer", "title", "source", "summary", "startLine", "containingChunk", "role"]))
        return failure("SOURCE_INVALID", "accepted source chunk record is invalid", { file });
      const document = documents.find((item) => item.file === encoded.file), range = document?.chunks?.find((item) => item.id === encoded.id);
      const original = document === undefined ? undefined : documentBytes.get(document.file + ":" + document.sha256);
      if (document === undefined || range === undefined || !Number.isSafeInteger(range.startByte) || !Number.isSafeInteger(range.endByte) ||
          original === undefined || range.startByte < 0 || range.endByte < range.startByte || range.endByte > original.byteLength)
        return failure("SOURCE_INVALID", "accepted source chunk has no exact original document range", { file });
      const bytes = original.subarray(range.startByte, range.endByte);
      if (sha256Bytes(bytes) !== range.sha256) return failure("SOURCE_INVALID", "accepted source chunk range has mismatched bytes", { file: document.file });
      let content: string;
      try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch { return failure("SOURCE_INVALID", "accepted source chunk range splits UTF-8", { file: document.file }); }
      chunks.push({ ...encoded, content });
    }
    return success({ chunks, documents });
  };
  const current = await restoreGroup(stored.chunks, stored.documents); if (!current.ok) return current;
  let migration: Record<string, unknown> | undefined;
  if (stored.migration !== undefined) {
    if (stored.migration === null || typeof stored.migration !== "object" || Array.isArray(stored.migration))
      return failure("SOURCE_INVALID", "accepted source migration is invalid", { file });
    const encoded = stored.migration as Record<string, unknown>, original = await restoreGroup(encoded.sourceChunks, encoded.sourceDocuments); if (!original.ok) return original;
    migration = { ...encoded, sourceChunks: original.data.chunks, sourceDocuments: original.data.documents };
  }
  if (!Array.isArray(stored.retiring)) return failure("SOURCE_INVALID", "accepted source original slices are invalid", { file });
  const retiring: unknown[] = [];
  for (const encoded of stored.retiring) {
    if (encoded === null || typeof encoded !== "object" || Array.isArray(encoded)) return failure("SOURCE_INVALID", "accepted source original slice is invalid", { file });
    const record = encoded as Record<string, unknown>, original = await restoreGroup(record.chunks, record.documents); if (!original.ok) return original;
    retiring.push({ ...record, chunks: original.data.chunks, documents: original.data.documents });
  }
  const snapshot = checkedLayerSourceSnapshot({ ...stored, project, chunks: current.data.chunks, documents: current.data.documents,
    ...(migration === undefined ? {} : { migration }), retiring }, project, version, fixedHistoricalBase);
  if (!snapshot.ok) return snapshot;
  if ("revision" in source && snapshot.data.revision !== source.revision)
    return failure("SOURCE_INVALID", "accepted layer source semantic revision differs from its reference", { file });
  return success({ snapshot: snapshot.data, paths: [...paths].sort(compareStr) });
}

export async function readLayerSource(input: { project: Protocol.ProjectContext; version: Protocol.VersionId; source: LayerSourceRef;
  designFile?: Protocol.SpecFile },
  observed?: LayerSourceObservation, use: "historical" | "current" = "historical"):
Protocol.AsyncResult<Specs.Snapshot> {
  return withLayerSourceReads(async () => {
    try {
      if (!exactJson(input, ["project", "version", "source", ...(input?.designFile === undefined ? [] : ["designFile"])]))
        return failure("USAGE_ERROR", "layer source read requires project, version and source");
      const project = validateProjectContext(input.project); if (!project.ok) return project;
      const version = validateVersionId(input.version); if (!version.ok) return version;
      const source = checkedLayerSourceRef(input.source, version.data,
        input.source?.path === metaProjectPath(version.data) || input.source?.path === layerBasePath(version.data) ? "base" : "accepted");
      if (!source.ok) return source;
      const designFile = input.designFile;
      if (designFile !== undefined && (!selectedSpecFile.safeParse(designFile).success || !designFile.startsWith("tdd/") ||
          observed === undefined || !("index" in observed) || !source.data.path.startsWith("project-docs/.meta/changes/"))) {
        return failure("USAGE_ERROR", "A file design selection requires an indexed TDD and its ordinary change source", { field: "designFile" });
      }
      const selectedFile = designFile ?? source.data.selection?.file;
      let acceptedBatches: readonly Specs.ChangeBatch[] | undefined;
      const semanticOnly = isLayerSemanticObservation(observed) ? observed : undefined;
      if (selectedFile !== undefined || semanticOnly !== undefined) {
        const state = await readLayerStateRecord(project.data, version.data, observed?.history,
        observed !== undefined && "index" in observed && sameProjectContext(observed.project, project.data) &&
          sameVersionRef(observed.version, { kind: "version", id: version.data }) ? observed : undefined);
        if (!state.ok) return state;
        const working = state.data.kind === "current" ? state.data.capture.state : null;
        if (semanticOnly !== undefined) {
          if (working === null) return failure("SOURCE_MISSING", "Version has no ordinary layer history", { file: lifecyclePath(version.data) });
          const checked = checkLayerSemanticObservation(project.data, version.data, semanticOnly.semantic, working);
          if (!checked.ok) return checked;
        }
        if (selectedFile !== undefined) {
          const registered = working?.acceptedFiles.find(entry => entry.file === selectedFile &&
            (source.data.selection === undefined ? entry.batchId !== null : entry.batchId === null) &&
            canonicalJson(entry.source) === canonicalJson(source.data));
          if (registered === undefined)
            return failure("SOURCE_INVALID", source.data.selection === undefined
              ? "Accepted source does not belong to the recorded accepted file"
              : "Retained source does not belong to the recorded accepted file", { file: selectedFile });
          if (registered.batchId === null && use === "current" && registered.retainedEpoch !== working?.epochs[registered.layer])
            return failure("STALE_INPUT", "Retained source belongs to a prior layer epoch", { file: registered.file });
        }
        const observation = observed !== undefined && "semantic" in observed ? observed.semantic : observed;
        if (state.data.kind === "current" && (observation === undefined ||
            sameProjectContext(observation.project, project.data) && sameVersionRef(observation.version, { kind: "version", id: version.data }))) {
          acceptedBatches = state.data.history?.batches ?? [];
        }
      }
      if (source.data.path === metaProjectPath(version.data)) {
        const state = await readLayerWorkingState({ project: project.data, version: version.data }); if (!state.ok) return state;
        if (state.data === null || canonicalJson(state.data.state.base) !== canonicalJson(input.source))
          return failure("SOURCE_INVALID", "Version origin differs from its current business record");
        return readVersionBase({ project: project.data, version: version.data });
      }
      if (input.source?.path === layerBasePath(version.data)) {
        const base = await readFixedLayerBase(project.data, version.data, input.source);
        return base.ok ? success(base.data.snapshot.semantic) : base;
      }
      if (source.data.path.startsWith("project-docs/.meta/changes/"))
        return readChangedLayerSource({ project: project.data, version: version.data, source: source.data, observed, designFile, acceptedBatches });
      const read = await readStoredLayerSource(project.data, version.data, input.source);
      return read.ok ? success(read.data.snapshot) : read;
    } catch (error) { return caughtFailure(error, "cannot read accepted layer source"); }
  });
}

export async function listLayerSourcePaths(input: { project: Protocol.ProjectContext; version: Protocol.VersionId }):
Protocol.AsyncResult<Protocol.ProjectPath[]> {
  return withLayerSourceReads(() => loadLayerSourcePaths(input));
}

async function loadLayerSourcePaths(input: { project: Protocol.ProjectContext; version: Protocol.VersionId }):
Protocol.AsyncResult<Protocol.ProjectPath[]> {
  try {
    if (!exactJson(input, ["project", "version"])) return failure("USAGE_ERROR", "layer source paths require project and version");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const state = await readLayerStateRecord(project.data, version.data); if (!state.ok) return state;
    const paths = new Set<string>([lifecyclePath(version.data)]);
    if (state.data.kind === "current") {
      if (state.data.capture.state.base.path === metaProjectPath(version.data)) {
        const acceptedByBatch = new Map<string, LayerAcceptedFile>();
        const retainedByPath = new Map<Protocol.ProjectPath, LayerSourceRef[]>();
        for (const accepted of state.data.capture.state.acceptedFiles) {
          if (accepted.batchId === null) {
            if (accepted.source.selection !== undefined) {
              const retained = retainedByPath.get(accepted.source.path) ?? [];
              retained.push(accepted.source);
              retainedByPath.set(accepted.source.path, retained);
            }
            continue;
          }
          if (acceptedByBatch.has(accepted.batchId))
            return failure("SOURCE_INVALID", "A file-level specification batch has more than one accepted source", { file: accepted.file });
          acceptedByBatch.set(accepted.batchId, accepted);
        }
        const batches = state.data.history?.batches ?? [];
        for (const batch of batches) {
          const accepted = acceptedByBatch.get(batch.id);
          const { stage, pendingAllowed } = batch.validation;
          // Ordinary apply always writes a file source, even when all change rows are empty.
          // Confirmation, restoration and evidence bookkeeping use other stage/validation pairs.
          const layerApply = (stage === "prd" || stage === "fsd" || stage === "tdd") && pendingAllowed;
          if (!layerApply && accepted === undefined && !changesLayerDesign(batch)) continue;
          const sourcePath = "project-docs/.meta/changes/" + batch.id + ".yaml";
          const source = await readSourceChange(project.data, version.data, batch.id, batches); if (!source.ok) return source;
          const change = source.data.record;
          const retained = retainedByPath.get(sourcePath) ?? [];
          if (retained.some(reference => reference.sha256 !== sha256Bytes(source.data.bytes)))
            return failure("SOURCE_INVALID", "Retained source differs from its ordinary change bytes", { file: sourcePath });
          if (change.base_hash !== batch.baseRevision || source.data.after.afterRevision !== batch.candidateSemanticRevision)
            return failure("SOURCE_INVALID", "Specification source differs from its actual history batch", { file: sourcePath });
          if (accepted !== undefined && (accepted.file !== change.target || accepted.source.path !== sourcePath ||
              accepted.source.sha256 !== sha256Bytes(source.data.bytes) || accepted.source.revision !== source.data.after.selection?.revision)) {
            return failure("SOURCE_INVALID", "Accepted file does not match its saved specification source", { file: sourcePath });
          }
          paths.add(sourcePath);
        }
        return success([...paths].sort(compareStr));
      }
      const current = state.data.capture.state, base = await readFixedLayerBase(project.data, version.data, current.base); if (!base.ok) return base;
      if (base.data.instanceId !== current.instanceId) return failure("SOURCE_INVALID", "current layer state and base have different instances");
      paths.add(current.base.path);
      let fixedSourcePath: string | undefined;
      const baseFile = await readBytes({ scope: { root: project.data.cwd }, path: current.base.path }); if (!baseFile.ok) return baseFile;
      if (baseFile.data.state === "loaded") {
        const decoded = decodeRecord({ format: "json", bytes: baseFile.data.bytes }); if (!decoded.ok) return decoded;
        const value = decoded.data.value as Partial<ReferencedLayerBase>;
        if (value.schema === "ait-layer-base/2") {
          fixedSourcePath = value.source!.path;
          paths.add(value.source!.path);
          for (const entry of value.storage!.entries) if (entry.state === "loaded" && "sourcePath" in entry &&
              entry.sourcePath === layerDocumentPath(version.data, entry.sha256)) paths.add(entry.sourcePath);
        }
      }
      const sources = new Map<string, LayerSourceRef | LayerManifestIdentity>(current.acceptedFiles.map((accepted) => [accepted.source.path, accepted.source]));
      const directory = layerSourceRoot(version.data) + "/sources";
      let entries: fs.Dirent[];
      try {
        const absolute = ensureWithin(project.data.cwd, projectPathToAbsolute(project.data, directory));
        const stat = await fs.promises.lstat(absolute);
        if (stat.isSymbolicLink() || !stat.isDirectory()) return failure("INVALID_PATH", "accepted source directory is not an ordinary version-owned directory", { file: directory });
        entries = await fs.promises.readdir(absolute, { withFileTypes: true });
      }
      catch (error) {
        if (error instanceof PathOutsideProjectError) return failure("INVALID_PATH", error.message, { file: directory });
        if (!isEnoent(error)) return failure("READ_FAILED", "cannot enumerate this version's accepted sources: " + errorMessage(error), { file: directory });
        entries = [];
      }
      // Only the immutable manifests produced by this version owner belong to
      // this provenance set; unrelated entries are outside merge/discard scope.
      for (const entry of entries) {
        const match = /^([0-9a-f]{64})\.json$/.exec(entry.name);
        if (match === null) continue;
        const file = directory + "/" + entry.name;
        if (!entry.isFile() || entry.isSymbolicLink())
          return failure("INVALID_PATH", "accepted source manifest is not an ordinary version-owned file", { file });
        if (!sources.has(file)) sources.set(file, { path: file, sha256: match[1]! });
      }
      for (const source of sources.values()) {
        if (source.path.startsWith("project-docs/.meta/changes/")) { paths.add(source.path); continue; }
        const read = await readStoredLayerSource(project.data, version.data, source, source.path === fixedSourcePath); if (!read.ok) return read;
        for (const file of read.data.paths) paths.add(file);
      }
    }
    return success([...paths].sort(compareStr));
  } catch (error) { return caughtFailure(error, "cannot list layer source paths"); }
}

async function readLayerBaseMutation(project: Protocol.ProjectContext, record: LayerStateRecord & { kind: "current" }):
Protocol.AsyncResult<Specs.MutationSnapshot> {
  const current = record.capture.state, reference = current.base;
  if (reference.path !== metaProjectPath(current.version)) {
    const base = await readFixedLayerBase(project, current.version, reference);
    if (!base.ok) return base;
    if (base.data.instanceId !== current.instanceId)
      return failure("SOURCE_INVALID", "layer current and fixed base belong to different version instances", { file: reference.path });
    return success(base.data.snapshot);
  }

  const origin = await readMetadataLayerBase(project, current);
  if (!origin.ok) return origin;
  if (current.historyLength === 0 && current.semanticRevision !== reference.sha256)
    return failure("SOURCE_INVALID", "initial layer state differs from its opening semantic revision", { file: lifecyclePath(current.version) });

  const { semantic, metadata } = origin.data;
  const migration = semantic.migration;
  const configuration = await readConfiguration({ project, profile: semantic.profile });
  if (!configuration.ok) return configuration;
  const policy = validationPolicy(configuration);
  if (migration !== undefined) {
    const catalog = await checkMigrationOpeningInstance(project, current, migration.observation.hostCommit);
    if (!catalog.ok) return catalog;
    if (metadata.code_base !== migration.observation.hostCommit)
      return failure("SOURCE_INVALID", "migration opening host differs from its version metadata", { file: reference.path });
  }
  let baseline: OpeningStorageSources;
  if (migration === undefined || migration.sourceProfile === "spec-evolution/1") {
    const rawProfile = await readBytes({ scope: { root: project.cwd }, path: PROFILE_PATH });
    if (!rawProfile.ok) return rawProfile;
    if (rawProfile.data.state === "unreadable")
      return failure("READ_FAILED", rawProfile.data.issue.message, { file: PROFILE_PATH, issues: [rawProfile.data.issue] });
    if (rawProfile.data.state === "absent")
      return failure("SOURCE_MISSING", "opening project profile is missing", { file: PROFILE_PATH });
    const { bytes, sha256 } = rawProfile.data;
    const documentsRoot = versionLayout({ kind: "baseline" }, false).documentsRoot;
    const entries: Specs.StorageEntry[] = [{ path: PROFILE_PATH, key: { role: "profile", version: null, file: null },
      state: "loaded", bytes, sha256 }];
    // At opening, unchanged documents were inherited in their baseline slots.
    // Their original bytes can now be supplied by the parent version's files.
    for (const document of semantic.documents) entries.push({
      path: documentsRoot + "/" + document.file,
      key: { role: "document", version: { kind: "baseline" }, file: document.file },
      state: "loaded", sha256: document.sha256, bytes: Buffer.from(document.content, "utf8"),
    });
    baseline = { semantic: { project }, storage: { entries }, policy,
      profileState: { persisted: semantic.profile, view: semantic.profile, sourceFingerprint: sha256, transition: null } };
  } else {
    const original = await readMutationSnapshot({ project, version: { kind: "baseline" } });
    if (!original.ok) return original;
    if (original.data.profileState.persisted !== "legacy-v019")
      return failure("SOURCE_MISSING", "original legacy graph and index bytes are unavailable", { file: reference.path });
    if (original.data.semantic.revision !== migration.observation.specRevision)
      return failure("SOURCE_INVALID", "legacy specification differs from the original migration source", { file: reference.path });
    baseline = { ...original.data, policy };
  }

  // The first ordinary batch preserves the policy along with its incoming
  // mutation revision, even if configuration has changed since then.
  const firstBatch = record.history?.batches[0];
  if (firstBatch?.baseRevision === reference.revision) baseline.policy = firstBatch.validation.policy;
  const opening = await materializeOpeningMutation(baseline, semantic, "read", metadata.storage_format === "delta/1");
  if (!opening.ok) return opening;
  return opening.data.snapshot.revision === reference.revision ? success(opening.data.snapshot) :
    failure("SOURCE_INVALID", "opening mutation does not match its recorded revision", { file: reference.path });
}

async function checkMigrationOpeningInstance(project: Protocol.ProjectContext, state: LayerWorkingState,
  hostCommit: string): Protocol.AsyncResult<null> {
  const file = "project-docs/.meta/generation/" + state.version + "/migration-sources.json";
  const read = await readBytes({ scope: { root: project.cwd }, path: file });
  if (!read.ok) return read;
  if (read.data.state === "unreadable")
    return failure("READ_FAILED", read.data.issue.message, { file, issues: [read.data.issue] });
  if (read.data.state === "absent") return failure("SOURCE_MISSING", "opening migration sources are missing", { file });
  const decoded = decodeRecord({ format: "json", bytes: read.data.bytes });
  if (!decoded.ok) return decoded;
  const value = decoded.data.value;
  if (!exactJson(value, ["schema", "version", "instanceId", "hostCommit", "entries", "fingerprint"]) ||
      value.schema !== "ait-migration-artifact-sources/2" || value.version !== state.version ||
      value.instanceId !== state.instanceId || value.hostCommit !== hostCommit || !Array.isArray(value.entries) ||
      value.fingerprint !== lifecycleDomainHash("ait-migration-source-directory/2", { hostCommit, entries: value.entries }))
    return failure("SOURCE_INVALID", "opening migration sources belong to a different version or instance", { file });
  return success(null);
}

export async function readLayerLifecycleState(input: { project: Protocol.ProjectContext; version: Protocol.VersionId }):
Protocol.AsyncResult<{ state: LayerLifecycleState; before: Buffer }> {
  try {
    if (!exactJson(input, ["project", "version"])) return failure("USAGE_ERROR", "layer lifecycle requires project and version");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const read = await readLayerStateRecord(project.data, version.data); if (!read.ok) return read;
    if (read.data.kind === "inline") return success({ state: read.data.state, before: Buffer.from(read.data.before) });
    const { state: current, before } = read.data.capture;
    const base = await readLayerBaseMutation(project.data, read.data); if (!base.ok) return base;
    return success({ state: { schema: "ait-layer-lifecycle/2", version: current.version, instanceId: current.instanceId,
      epochs: current.epochs, originalRequest: current.originalRequest, base: base.data }, before: Buffer.from(before) });
  } catch (error) { return caughtFailure(error, "cannot read layer lifecycle"); }
}

async function readMetadataLayerBase(project: Protocol.ProjectContext, state: LayerWorkingState):
Protocol.AsyncResult<{ metadata: VersionMeta; semantic: Specs.Snapshot }> {
  const { version, base: reference } = state;
  const stored = await readVersionMetaState(project, version);
  if (!stored.ok) return stored.code === "VERSION_NOT_FOUND" ?
    failure("SOURCE_MISSING", "opening version metadata is missing", { file: reference.path }) : stored;
  const metadata = stored.data.meta;
  if (metadata.lifecycle?.protocol !== "spec-lifecycle/2" || metadata.lifecycle.baseRevision !== reference.revision)
    return failure("SOURCE_INVALID", "Version origin differs from its metadata", { file: reference.path });
  const semantic = await readOpeningSemantic(project, version, reference, metadata);
  return semantic.ok ? success({ metadata, semantic: semantic.data }) : semantic;
}

async function readOpeningSemantic(project: Protocol.ProjectContext, version: Protocol.VersionId,
  reference: LayerSourceRef, metadata: VersionMeta): Protocol.AsyncResult<Specs.Snapshot> {
  const current = metadata.storage_format === "delta/1" ? undefined :
    await readSpecSnapshot({ project, version: { kind: "version", id: version } });
  if (current !== undefined && !current.ok) return current;
  const empty = { profile: current?.data.profile ?? "spec-evolution/1" as const, project,
    ...(current?.data.graphSchema === undefined ? {} : { graphSchema: current.data.graphSchema }),
    ...(metadata.projection === undefined ? {} : { projection: metadata.projection }),
    version: { kind: "version" as const, id: version },
    chunks: [], documents: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [], retiring: [] };
  if (current?.data.migration !== undefined) {
    const original = current.data.migration;
    const migration: NonNullable<Specs.Snapshot["migration"]> = { ...original,
      observation: { ...original.observation, revision: original.baselineFingerprint,
        configRevision: reference.configurationRevision ?? original.observation.configRevision },
      dispositions: { protocol: "spec-migration/1", chunks: [], artifacts: [], auxiliary_files: [] },
      expectedArtifacts: original.artifacts.map(artifact => ({ path: artifact.path, sha256: artifact.sha256 })), authorizedEffects: [],
      artifactStates: original.artifacts.map(artifact => ({ sourcePath: artifact.path,
        ...(original.targetGraphSchema === "ait-specgraph/2" ? { targetOwnerChunk: null } : { targetTddRoot: null }),
        action: "regenerate", status: "pending", beforeSha256: artifact.sha256, currentSha256: artifact.sha256, evidenceId: null })) };
    const base = rehashSnapshot({ ...empty, migration }); if (!base.ok) return base;
    return base.data.revision === reference.sha256 ? base : failure("SOURCE_INVALID", "Original migration source no longer matches its version");
  }
  if (reference.configurationRevision !== undefined)
    return failure("SOURCE_MISSING", "opening migration data is missing", { file: reference.path });
  const basedOn = metadata.dependencies.based_on;
  if (basedOn === null || basedOn === undefined) {
    const base = rehashSnapshot(empty); if (!base.ok) return base;
    if (base.data.revision === reference.sha256) return base;
    if (metadata.storage_format === "delta/1") {
      const direct = rehashSnapshot({ ...empty, graphSchema: "ait-specgraph/2" });
      if (!direct.ok) return direct;
      return direct.data.revision === reference.sha256 ? direct : failure("SOURCE_INVALID",
        "Parentless opening revision differs from both supported empty graph formats", { file: reference.path });
    }
    const original = await readSpecSnapshot({ project, version: { kind: "baseline" } }); if (!original.ok) return original;
    const { revision: _originalRevision, migration: _originalMigration, continuation: _originalContinuation,
      projection: _originalProjection, ...originalBody } = original.data;
    const versionRef = { kind: "version" as const, id: version };
    const inherited = rehashSnapshot({ ...originalBody, version: versionRef, ...(metadata.projection === undefined ? {} : { projection: metadata.projection }),
      documents: originalBody.documents.map(document => ({ ...document, version: versionRef })),
      chunks: originalBody.chunks.map(chunk => ({ ...chunk, source: { ...chunk.source, version: versionRef } })), retiring: [] });
    return inherited.ok && inherited.data.revision === reference.sha256 ? inherited : failure("SOURCE_MISSING", "Initial version has no matching original baseline");
  }
  if (!VERSION_ID_PATTERN.test(basedOn) || basedOn === version)
    return failure("SOURCE_INVALID", "opening parent version has an invalid identity", { file: reference.path, field: "dependencies.based_on" });
  const previous = await readSpecSnapshot({ project, version: { kind: "version", id: basedOn } });
  if (!previous.ok) return previous.code === "VERSION_NOT_FOUND" ?
    failure("SOURCE_MISSING", "opening parent version source is missing", { file: metaProjectPath(basedOn) }) : previous;
  const { revision: _revision, migration: _migration, continuation: _continuation, projection: _projection, ...body } = previous.data;
  const versionRef = { kind: "version" as const, id: version };
  const base = rehashSnapshot({ ...body, version: versionRef, ...(metadata.projection === undefined ? {} : { projection: metadata.projection }),
    documents: body.documents.map(document => ({ ...document, version: versionRef })),
    chunks: body.chunks.map(chunk => ({ ...chunk, source: { ...chunk.source, version: versionRef } })), retiring: [] });
  if (!base.ok) return base;
  if (base.data.revision === reference.sha256) return base;
  if (metadata.storage_format === "delta/1")
    return failure("SOURCE_INVALID", "Recorded opening differs from the actual parent specification", { file: reference.path });
  // Older completed versions carried prior retirement records into their
  // opening semantic view. Preserve that history without creating a new copy.
  const { revision: _baseRevision, ...baseBody } = base.data;
  const historical = rehashSnapshot({ ...baseBody, retiring: previous.data.retiring });
  return historical.ok && historical.data.revision === reference.sha256 ? historical :
    failure("SOURCE_INVALID", "Original version files and graph do not match the recorded baseline");
}

export async function readVersionBase(input: { project: Protocol.ProjectContext; version: Protocol.VersionId }):
Protocol.AsyncResult<Specs.Snapshot> {
  if (!exactJson(input, ["project", "version"])) return failure("USAGE_ERROR", "version base requires project and version");
  const project = validateProjectContext(input.project); if (!project.ok) return project;
  const version = validateVersionId(input.version); if (!version.ok) return version;
  const state = await readLayerStateRecord(project.data, version.data); if (!state.ok) return state;
  if (state.data.kind === "current" && state.data.capture.state.base.path === metaProjectPath(version.data)) {
    const origin = await readMetadataLayerBase(project.data, state.data.capture.state);
    return origin.ok ? success(origin.data.semantic) : origin;
  }
  const source = await readLayerLifecycleState(input);
  if (source.ok) return success(source.data.state.base.semantic);
  const metadata = await readVersionMetaState(input.project, input.version);
  if (!metadata.ok) return metadata;
  const lifecycle = metadata.data.meta.lifecycle;
  if (lifecycle?.protocol !== "spec-lifecycle/1" || !isMerged(metadata.data.meta)) return source;
  const file = "project-docs/.meta/spec-checkpoints/" + input.version + "/start/" + lifecycle.startCheckpoint + ".json";
  const raw = await readBytes({ scope: { root: input.project.cwd }, path: file }); if (!raw.ok) return raw;
  if (raw.data.state === "unreadable") return failure("READ_FAILED", raw.data.issue.message, { file, issues: [raw.data.issue] });
  if (raw.data.state === "absent") return failure("SOURCE_MISSING", "historical original specification source is missing", { file });
  const envelope = decodeHistoricalBaseEnvelope(raw.data.bytes, file); if (!envelope.ok) return envelope;
  if (envelope.data.version !== input.version || envelope.data.layer !== "start" ||
      envelope.data.mutationRevision !== lifecycle.startCheckpoint) return failure("SOURCE_INVALID", "historical base source identity is invalid", { file });
  const snapshot = decodeCheckpointSnapshot(envelope.data, input.project, file);
  return snapshot.ok ? success(snapshot.data.semantic) : snapshot;
}

/** Current round and its semantic origin, composed from ordinary version records. */
export async function readLayerOrigin(input: { project: Protocol.ProjectContext; version: Protocol.VersionId }):
Protocol.AsyncResult<{ state: Omit<LayerLifecycleState, "base"> & {
  base: Pick<Specs.MutationSnapshot, "semantic" | "revision"> }; before: Buffer }> {
  const working = await readLayerWorkingState(input); if (!working.ok) return working;
  if (working.data === null || working.data.state.base.path !== metaProjectPath(input.version)) return readLayerLifecycleState(input);
  const base = await readVersionBase(input); if (!base.ok) return base;
  const state = working.data.state;
  return success({ state: { schema: "ait-layer-lifecycle/2", version: state.version, instanceId: state.instanceId,
    epochs: state.epochs, originalRequest: state.originalRequest,
    base: { semantic: base.data, revision: state.base.revision } }, before: Buffer.from(working.data.before) });
}

/** Read the working round without loading its fixed specification baseline. */
export async function readLayerRoundFacts(project: Protocol.ProjectContext, version: Protocol.VersionId):
Protocol.AsyncResult<{ instanceId: string; tddEpoch: number; migration: boolean }> {
  const file = lifecyclePath(version);
  const records = layerSourceReadScope.getStore()?.reads?.lifecycle;
  const read = await readLayerSourceOnce(records, project, version, file, () => loadLayerStateSource(project, version, file));
  if (!read.ok) return records === undefined ? read : structuredClone(read);
  if (read.data.state === "absent") return failure("SOURCE_MISSING", "version working state is missing", { file });
  if (read.data.state === "unreadable") return failure("READ_FAILED", read.data.issue.message, { file });
  const state = read.data.value;
  const migration = "semantic" in state.base ? state.base.semantic.migration !== undefined : state.base.configurationRevision !== undefined;
  return success({ instanceId: state.instanceId, tddEpoch: state.epochs.tdd, migration });
}
export async function readLayerRound(input: { project: Protocol.ProjectContext; version: Protocol.VersionId }):
Protocol.AsyncResult<{ instanceId: string; tddEpoch: number }> {
  const project = validateProjectContext(input.project); if (!project.ok) return project;
  const version = validateVersionId(input.version); if (!version.ok) return version;
  const round = await readLayerRoundFacts(project.data, version.data); if (!round.ok) return round;
  return success({ instanceId: round.data.instanceId, tddEpoch: round.data.tddEpoch });
}
export function batchTouchedIds(batch: Specs.ChangeBatch): Protocol.ChunkId[] {
  const output: Protocol.ChunkId[] = [];
  const seen = new Set<string>();
  const add = (id: string | undefined): void => {
    if (id !== undefined && id !== "" && !seen.has(id)) {
      seen.add(id);
      output.push(id);
    }
  };
  batch.changes.decisions.forEach((decision) => add(decision.id));
  batch.changes.graph.nodes.set.forEach((node) => add(node.id));
  batch.changes.graph.nodes.remove.forEach(add);
  [...batch.changes.graph.add, ...batch.changes.graph.remove].forEach((edge) => {
    add(edge.src);
    add(edge.dst);
  });
  batch.changes.graph.artifactBindings.set.forEach((binding) => add(binding.owner));
  batch.changes.graph.artifactBindings.removeOwners.forEach(add);
  batch.changes.graph.testCoverage.set.forEach((coverage) => {
    add(coverage.test);
    coverage.subjects.forEach(add);
    coverage.childTests.forEach(add);
    coverage.unitTargets.forEach(add);
  });
  batch.changes.graph.testCoverage.removeTests.forEach(add);
  batch.changes.graph.interfaceExports.set.forEach((record) => {
    add(record.boundary);
    add(record.definition);
    add(record.implementation);
  });
  batch.changes.graph.interfaceExports.remove.forEach((record) => add(record.boundary));
  batch.changes.graph.dependencyUses.set.forEach((record) => {
    add(record.consumer);
    add(record.provider);
    add(record.boundaryConsumer);
    add(record.boundaryProvider);
  });
  batch.changes.graph.dependencyUses.remove.forEach((record) => {
    add(record.consumer);
    add(record.provider);
  });
  for (const disposition of batch.changes.migration?.chunks ?? []) {
    add(disposition.source_id);
    if ("target_ids" in disposition) disposition.target_ids.forEach(add);
  }
  for (const disposition of batch.changes.migration?.artifacts ?? []) {
    add(disposition.target_owner_chunk ?? disposition.target_tdd_root ?? undefined);
  }
  return output;
}

export function phaseForLayer(layer: Protocol.Layer, confirmed: boolean): Protocol.Phase {
  return `${layer}-${confirmed ? "confirm" : "creating"}` as Protocol.Phase;
}

export function phaseRank(phase: Protocol.Phase): number {
  switch (phase) {
    case "empty": return 0;
    case "prd-creating": return 1;
    case "prd-confirm": return 2;
    case "fsd-creating": return 3;
    case "fsd-confirm": return 4;
    case "tdd-creating": return 5;
    case "tdd-confirm": return 6;
    case "version-confirmed": return 8;
    case "merged": return 9;
  }
}

export function batchStageRank(stage: Protocol.Layer | "codegen" | "final"): number {
  switch (stage) {
    case "prd": return 0;
    case "fsd": return 1;
    case "tdd": return 2;
    case "codegen": return 3;
    case "final": return 4;
  }
}

export function layerRank(layer: Protocol.Layer): number {
  return batchStageRank(layer);
}

export function checkedMutationSnapshot(
  value: unknown,
  field: string,
): Protocol.Result<Specs.MutationSnapshot> {
  const parsed = SpecsMutationSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return failure("SOURCE_INVALID", `mutation snapshot is invalid: ${issue?.message ?? field}`, {
      field: issue === undefined ? field : `${field}.${issue.path.map(String).join(".")}`,
    });
  }
  const { revision, ...snapshot } = parsed.data;
  const actual = hashMutation(snapshot);
  if (!actual.ok) return failure("SOURCE_INVALID", actual.error, {
    field,
    ...(actual.details?.issues === undefined ? {} : { issues: actual.details.issues }),
  });
  if (actual.data !== revision) {
    return failure("SOURCE_INVALID", `${field} mutation revision does not match its complete contents`, {
      field: `${field}.revision`,
    });
  }
  return success(parsed.data);
}

export async function readVersionMetaState(
  project: Protocol.ProjectContext,
  version: Protocol.VersionId,
): Protocol.AsyncResult<VersionMetaState> {
  const projectPath = metaProjectPath(version);
  const records = layerSourceReadScope.getStore()?.reads?.metadata;
  const result = await readLayerSourceOnce(records, project, version, projectPath, () => loadVersionMetaState(project, version, projectPath));
  return records === undefined ? result : structuredClone(result);
}

async function loadVersionMetaState(
  project: Protocol.ProjectContext,
  version: Protocol.VersionId,
  projectPath: Protocol.ProjectPath,
): Protocol.AsyncResult<VersionMetaState> {
  const state = await readBytes({ scope: { root: project.cwd }, path: projectPath });
  if (!state.ok) return state;
  if (state.data.state === "absent") {
    return failure("VERSION_NOT_FOUND", `version metadata is missing: ${version}`, {
      file: projectPath,
    });
  }
  if (state.data.state === "unreadable") {
    return failure("READ_FAILED", state.data.issue.message, {
      file: projectPath,
      issues: [state.data.issue],
    });
  }
  const decoded = decodeRecord({ format: "yaml", bytes: state.data.bytes });
  if (!decoded.ok) {
    return failure("SOURCE_INVALID", `version metadata is invalid YAML: ${projectPath}`, {
      file: projectPath,
    });
  }
  const parsed = VersionMetaSchema.safeParse(decoded.data.value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return failure("SOURCE_INVALID", `version metadata is invalid: ${first?.message ?? version}`, {
      file: projectPath,
      ...(first === undefined ? {} : { field: first.path.map(String).join(".") }),
    });
  }
  if (parsed.data.version !== version) {
    return failure("SOURCE_INVALID", `version metadata identity mismatch: ${version}`, {
      file: projectPath,
      field: "version",
    });
  }
  return success({
    path: projectPath,
    bytes: new Uint8Array(state.data.bytes),
    sha256: state.data.sha256,
    meta: parsed.data,
  });
}

export function writeForBytes(
  projectPath: Protocol.ProjectPath,
  before: Foundation.Before,
  bytes: Uint8Array,
): Extract<Foundation.Write, { action: "write" }> {
  return { path: projectPath, before, action: "write", bytes: new Uint8Array(bytes) };
}

export function validateLifecycleAgainstHistory(
  lifecycle: Lifecycle,
  history: Specs.ChangeHistory | null,
): Protocol.Result<null> {
  const historyIds = new Set((history?.batches ?? []).map((batch) => batch.id));
  for (const [field, ids] of [
    ["committedBatchIds", lifecycle.committedBatchIds],
    ["invalidatedBatchIds", lifecycle.invalidatedBatchIds],
  ] as const) {
    for (const id of ids) {
      if (!historyIds.has(id)) {
        return failure("SOURCE_INVALID", `lifecycle ${field} references missing batch ${id}`, {
          field: `lifecycle.${field}`,
        });
      }
    }
  }
  return success(null);
}

export function sameCoverageField(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

export function sameCoverageMembers(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length || new Set(left).size !== left.length ||
      new Set(right).size !== right.length) return false;
  const expected = new Set(left);
  return right.every((value) => expected.has(value));
}

export function sameCoverageRuns(
  left: readonly Specs.TestCoverage["requiredRuns"][number][],
  right: readonly Specs.TestCoverage["requiredRuns"][number][],
): boolean {
  if (left.length !== right.length) return false;
  const expected = new Set(left.map((run) => canonicalJson(run)));
  return expected.size === left.length && right.every((run) => expected.has(canonicalJson(run)));
}

/** Compare only the canonical set fields of a complete TEST coverage record. */
export function sameCoverageRecord(
  left: Specs.TestCoverage | undefined,
  right: Specs.TestCoverage | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.test === right.test && left.kind === right.kind &&
    (["subjects", "testTdds", "childTests", "unitTargets"] as const)
      .every((field) => sameCoverageMembers(left[field], right[field])) &&
    new Set(left.requiredRuns.map((run) => run.id)).size === left.requiredRuns.length &&
    new Set(right.requiredRuns.map((run) => run.id)).size === right.requiredRuns.length &&
    sameCoverageRuns(left.requiredRuns, right.requiredRuns);
}

export function lockedCoverageBirthAllowed(input: {
  batch: Specs.ChangeBatch;
  coverage: Specs.TestCoverage;
  previous: Specs.TestCoverage | undefined;
  graphSchema?: Specs.Snapshot["graphSchema"];
  locked: ReadonlySet<Protocol.ChunkId>;
  existing: ReadonlySet<Protocol.ChunkId>;
  currentNodes: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>;
  newNodes: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>;
}): boolean {
  const { batch, coverage, previous, locked, existing, currentNodes, newNodes } = input;
  if (coverage.kind !== "module" || !locked.has(coverage.test) ||
      !existing.has(coverage.test)) return false;
  const decisions = new Map(batch.changes.decisions.map((decision) => [decision.id, decision] as const));
  const addedInFile = (id: Protocol.ChunkId, file: Protocol.SpecFile): boolean => {
    const decision = decisions.get(id);
    return decision?.action === "add" && decision.placement.file === file;
  };
  const roots = [...newNodes.values()].filter((node) =>
    node.layer === "tdd" && node.role === "root" && node.containingChunk === null &&
    addedInFile(node.id, node.file));
  if (roots.length !== 1) return false;
  const root = roots[0]!;
  if ([...currentNodes.values()].some((node) => node.file === root.file)) return false;
  const tests = [...newNodes.values()].filter((node) =>
    node.file === root.file && node.layer === "tdd" && node.role === "test" &&
    node.containingChunk === root.id && addedInFile(node.id, root.file));
  if (tests.length !== 1) return false;
  const test = tests[0]!;
  const parents = batch.changes.graph.add
    .filter((edge) => edge.rel === "details" && edge.dst === root.id)
    .map((edge) => currentNodes.get(edge.src))
    .filter((parent): parent is Specs.NodeFact =>
      parent !== undefined && parent.layer === "fsd" &&
      (parent.role === "responsibility" || input.graphSchema === undefined && parent.role === "test"));
  if (parents.length !== 1) return false;
  const parent = parents[0]!;
  const moduleTests = [...currentNodes.values()].filter((node) =>
    node.layer === "fsd" && node.file === parent.file && node.role === "test");
  if (moduleTests.length !== 1 || moduleTests[0]!.id !== coverage.test) return false;

  if (parent.role === "test") {
    if (parent.id !== coverage.test) return false;
    if (previous === undefined) {
      return sameCoverageMembers(coverage.testTdds, [root.file]) &&
        coverage.requiredRuns.length > 0 && coverage.requiredRuns.every((run) =>
          run.testTdd === root.file && run.scenario === test.id);
    }
    if (previous.kind !== "module" ||
        !sameCoverageMembers(coverage.subjects, previous.subjects) ||
        !sameCoverageMembers(coverage.childTests, previous.childTests) ||
        !sameCoverageMembers(coverage.unitTargets, previous.unitTargets) ||
        !sameCoverageMembers(
          coverage.testTdds,
          [...new Set([...previous.testTdds, root.file])],
        )) return false;
    const previousRuns = new Set(previous.requiredRuns.map((run) => canonicalJson(run)));
    const missingPreviousRun = previous.requiredRuns.some((run) =>
      !coverage.requiredRuns.some((candidate) => sameCoverageField(candidate, run)));
    const addedRuns = coverage.requiredRuns.filter((run) => !previousRuns.has(canonicalJson(run)));
    return !missingPreviousRun && addedRuns.length > 0 && addedRuns.every((run) =>
      run.testTdd === root.file && run.scenario === test.id);
  }

  if (previous === undefined || previous.kind !== "module" ||
      !sameCoverageMembers(coverage.subjects, previous.subjects) ||
      !sameCoverageMembers(coverage.testTdds, previous.testTdds) ||
      !sameCoverageMembers(coverage.childTests, previous.childTests) ||
      !sameCoverageRuns(coverage.requiredRuns, previous.requiredRuns)) return false;
  return sameCoverageMembers(
    coverage.unitTargets,
    [...new Set([...previous.unitTargets, test.id])],
  );
}

export function layerFileDesignFingerprint(snapshot: Specs.Snapshot, file: Protocol.SpecFile): Protocol.Sha256 {
  const chunks = snapshot.chunks.filter(chunk => chunk.file === file);
  const ids = new Set(chunks.map(chunk => chunk.id));
  const design = { ...(snapshot.graphSchema === undefined ? {} : { graphSchema: snapshot.graphSchema }),
    chunks, documents: snapshot.documents.filter(document => document.file === file),
    artifacts: snapshot.artifacts.filter(binding => snapshot.graphSchema === "ait-specgraph/2" ? ids.has(binding.owner) : binding.tdd === file),
    details: snapshot.edges.filter(edge => edge.rel === "details" && ids.has(edge.dst)),
    tests: snapshot.testCoverage.filter(coverage => ids.has(coverage.test)) };
  return sha256Hex(`ait-core:layer-file-design/1\0${canonicalJson(design)}`);
}

export type LayerGraphChange = { group: typeof sourceGroups[number]; key: string; owner: Protocol.ChunkId };

export function layerGraphChanges(graph: Specs.GraphDelta): LayerGraphChange[] {
  const changes: LayerGraphChange[] = [];
  const add = (group: LayerGraphChange["group"], key: string, owner: Protocol.ChunkId) => changes.push({ group, key, owner });
  for (const node of graph.nodes.set) add("chunks", node.id, node.id);
  for (const id of graph.nodes.remove) add("chunks", id, id);
  for (const edge of [...graph.add, ...graph.remove]) {
    add("edges", canonicalJson([edge.rel, edge.src, edge.dst]), edge.rel === "depends_on" ? edge.src : edge.dst);
  }
  for (const binding of graph.artifactBindings.set) add("artifacts", binding.owner, binding.owner);
  for (const owner of graph.artifactBindings.removeOwners) add("artifacts", owner, owner);
  for (const coverage of graph.testCoverage.set) add("testCoverage", coverage.test, coverage.test);
  for (const test of graph.testCoverage.removeTests) add("testCoverage", test, test);
  for (const entry of [...graph.interfaceExports.set, ...graph.interfaceExports.remove]) {
    add("interfaceExports", canonicalJson([entry.boundary, entry.symbol]), entry.boundary);
  }
  for (const entry of [...graph.dependencyUses.set, ...graph.dependencyUses.remove]) {
    add("dependencyUses", canonicalJson([entry.consumer, entry.provider]), entry.consumer);
  }
  return changes;
}
export function versionLayout(
  version: Protocol.VersionRef,
  migration: boolean,
): Specs.LayoutView {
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
    historyPath: `project-docs/.meta/spec-history/${version.id}.json`,
    migrationPath: migration ? `project-docs/.meta/spec-migration/${version.id}.json` : null,
    retiringPath: `project-docs/.meta/spec-retiring/${version.id}.json`,
  };
}

export function rehashSnapshot(
  snapshot: Omit<Specs.Snapshot, "revision">,
): Protocol.Result<Specs.Snapshot> {
  const revision = hashSnapshot(snapshot);
  return revision.ok ? success({ ...snapshot, revision: revision.data }) : revision;
}

function rehashStorage(
  storage: Omit<Specs.StorageSnapshot, "fingerprint">,
): Protocol.Result<Specs.StorageSnapshot> {
  const fingerprint = hashStorage(storage);
  return fingerprint.ok ? success({ ...storage, fingerprint: fingerprint.data }) : fingerprint;
}

function rehashMutation(
  snapshot: Omit<Specs.MutationSnapshot, "revision">,
): Protocol.Result<Specs.MutationSnapshot> {
  const revision = hashMutation(snapshot);
  return revision.ok ? success({ ...snapshot, revision: revision.data }) : revision;
}

function rawEntryForVersion(
  entry: Specs.StorageEntry,
  version: Protocol.VersionRef,
): Specs.StorageEntry {
  const key: Specs.StorageKey = {
    ...entry.key,
    version: entry.key.version === null ? null : version,
  };
  return entry.state === "absent"
    ? { path: entry.path, key, state: "absent" }
    : {
        path: entry.path,
        key,
        state: "loaded",
        sha256: entry.sha256,
        bytes: new Uint8Array(entry.bytes),
      };
}

type OpeningStorageSources = Pick<Specs.MutationSnapshot, "policy" | "profileState"> & {
  semantic: Pick<Specs.Snapshot, "project">;
  storage: Pick<Specs.StorageSnapshot, "entries">;
};

async function workingPrestateFromBaseline(
  baseline: OpeningStorageSources,
  version: Protocol.VersionRef,
  migration: Specs.Snapshot["migration"],
  projection: Specs.Snapshot["projection"],
  operation: "open" | "read",
  semantic?: Specs.Snapshot,
  deltaBase?: IndexedDeltaBase,
): Protocol.AsyncResult<Specs.MutationSnapshot> {
  const layout = versionLayout(version, migration !== undefined);
  const profileEntry = baseline.storage.entries.find((entry) => entry.key.role === "profile");
  if (profileEntry === undefined) {
    return failure("SOURCE_MISSING", "baseline storage has no profile entry", {
      file: PROFILE_PATH,
    });
  }
  const absent = (projectPath: Protocol.ProjectPath, role: Specs.StorageRole): Specs.StorageEntry => ({
    path: projectPath,
    key: { role, version, file: null },
    state: "absent",
  });
  const retiringEntry = absent(layout.retiringPath, "retiring");
  let retiring: Specs.StorageEntry = retiringEntry;
  if (deltaBase !== undefined) {
    const bytes = encodeRetiringRecord({ schema: "ait-spec-retiring/1", slices: [] });
    if (!bytes.ok) return bytes;
    retiring = { ...retiringEntry, state: "loaded", sha256: sha256Bytes(bytes.data), bytes: bytes.data };
  }
  const storage = rehashStorage({
    protocol: "spec-storage/1",
    ...(projection === undefined ? {} : { projection }),
    ...(deltaBase === undefined ? {} : { deltaBase }),
    project: baseline.semantic.project,
    layout: { view: layout, profilePath: PROFILE_PATH },
    completeRoots: [{
      version,
      role: "document",
      root: layout.documentsRoot,
      filePaths: [],
    }],
    entries: [
      absent(layout.graphPath, "graph"),
      absent(layout.indexPath, "index"),
      ...(layout.historyPath === null ? [] : [absent(layout.historyPath, "history")]),
      ...(layout.migrationPath === null ? [] : [absent(layout.migrationPath, "migration")]),
      retiring,
      rawEntryForVersion(profileEntry, { kind: "baseline" }),
      ...(migration === undefined ? baseline.storage.entries.filter(entry => entry.key.role === "document") : []),
    ],
  });
  if (!storage.ok) return storage;
  const empty = semantic === undefined ? rehashSnapshot({
    profile: "spec-evolution/1",
    project: baseline.semantic.project,
    version,
    ...(projection === undefined ? {} : { projection }),
    chunks: [],
    edges: [],
    documents: [],
    artifacts: [],
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  }) : success(semantic);
  if (!empty.ok) return empty;
  const prestate = {
    semantic: empty.data,
    storage: storage.data,
    policy: { ...baseline.policy, profile: "spec-evolution/1" as const, strictCore: true },
    history: null,
  };
  return migration === undefined ? rehashMutation({ ...prestate, profileState: baseline.profileState }) :
    migrationOpeningPrestate(prestate, baseline, migration, operation);
}

export function lifecycleDomainHash(domain: string, value: unknown): string {
  return createHash("sha256").update(domain,"utf8").update(Buffer.from([0])).update(canonicalJson(value),"utf8").digest("hex");
}

export function validationPolicy(configuration: Awaited<ReturnType<typeof readConfiguration>> & { ok: true }): Specs.ValidationPolicy {
  const { profile, configuredPolicy, strictCore, fingerprint } = configuration.data;
  return { profile, configuredPolicy, strictCore, fingerprint };
}

async function migrationOpeningPrestate(prestate: Pick<Specs.MutationSnapshot, "semantic" | "storage" | "policy">,
  baseline: OpeningStorageSources, migration: NonNullable<Specs.Snapshot["migration"]>,
  operation: "open" | "read"): Protocol.AsyncResult<Specs.MutationSnapshot> {
  const project = prestate.semantic.project;
  const legacyEntries = migration.sourceProfile === "spec-evolution/1" ? [] :
    baseline.storage.entries.filter(entry => entry.key.role === "graph" || entry.key.role === "index");
  const auxiliaryEntries: Specs.StorageEntry[] = [];
  for (const auxiliary of migration.auxiliaryFiles) {
    const state = await readBytes({ scope: { root: project.cwd }, path: auxiliary.path });
    if (!state.ok) return state;
    if (operation === "open" && (state.data.state !== "loaded" || state.data.sha256 !== auxiliary.sha256))
      return failure("MIGRATION_STALE", "migration auxiliary changed: " + auxiliary.path, { file: auxiliary.path });
    if (state.data.state === "unreadable")
      return failure("READ_FAILED", state.data.issue.message, { file: auxiliary.path, issues: [state.data.issue] });
    if (state.data.state === "absent")
      return failure("SOURCE_MISSING", "original migration auxiliary is missing", { file: auxiliary.path });
    if (state.data.sha256 !== auxiliary.sha256)
      return failure("SOURCE_INVALID", "original migration auxiliary does not match its saved hash", { file: auxiliary.path });
    auxiliaryEntries.push({ path: auxiliary.path, key: { role: "auxiliary", version: null, file: auxiliary.path },
      state: "loaded", sha256: state.data.sha256, bytes: state.data.bytes });
  }
  const { fingerprint: _fingerprint, ...previousStorage } = prestate.storage;
  const storage = rehashStorage({ ...previousStorage,
    entries: [...previousStorage.entries, ...legacyEntries, ...auxiliaryEntries] });
  if (!storage.ok) return storage;
  if (migration.sourceProfile === "spec-evolution/1") {
    return rehashMutation({ ...prestate, storage: storage.data, history: null, profileState: baseline.profileState });
  }
  const { projection: _projection, ...legacyStorage } = previousStorage;
  const legacySourceFingerprint = hashStorage({ ...legacyStorage, completeRoots: [], entries: legacyEntries });
  if (!legacySourceFingerprint.ok) return legacySourceFingerprint;
  return rehashMutation({ semantic: prestate.semantic, storage: storage.data, policy: prestate.policy, history: null,
    profileState: { persisted: "legacy-v019", view: "spec-evolution/1", sourceFingerprint: legacySourceFingerprint.data,
      transition: { from: "legacy-v019", to: "spec-evolution/1", migrationRevision: migration.baselineFingerprint } } });
}

/** Construct the opening view and its finite writes from the same initial facts. */
export async function materializeOpeningMutation(baseline: OpeningStorageSources, semantic: Specs.Snapshot, operation: "open" | "read", delta = false):
Protocol.AsyncResult<{ snapshot: Specs.MutationSnapshot; writes: Foundation.WriteSet }> {
  const base = delta ? projectIndexedDeltaBase(semantic) : success(undefined);
  if (!base.ok) return base;
  const before = await workingPrestateFromBaseline(baseline, semantic.version, semantic.migration, semantic.projection, operation,
    delta ? semantic : undefined, base.data);
  if (!before.ok) return before;
  if (delta) return success({ snapshot: before.data, writes: { scope: { root: semantic.project.cwd }, changes: [] } });
  const { policy, profileState } = before.data;
  const materialized = materializeSpecStorage({ before: before.data, after: semantic, history: null, profileState });
  if (!materialized.ok) return materialized;
  const snapshot = rehashMutation({ semantic, storage: materialized.data.storage, policy, profileState, history: null });
  return snapshot.ok ? success({ snapshot: snapshot.data, writes: materialized.data.writes }) : snapshot;
}
export function plainBusinessData(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || value === undefined || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || ancestors.has(value)) return false;
  if (value instanceof Uint8Array) return true;
  const array = Array.isArray(value);
  if (!array && Object.prototype.toString.call(value) !== "[object Object]") return false;
  ancestors.add(value);
  try {
    const keys = Object.keys(value);
    if (array) return keys.length === value.length && keys.every((key, index) =>
      key === String(index) && plainBusinessData(value[index], ancestors));
    return keys.every((key) => plainBusinessData((value as Record<string, unknown>)[key], ancestors));
  } finally { ancestors.delete(value); }
}
