/** [TDD]-version_manager — version business state and explicit repository boundaries. */
import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual, TextDecoder } from "node:util";
import { parseDocument } from "yaml";
import { z } from "zod";
import type { ProjectRoot } from "../foundation/root.js";
import { ensureWithin, PathOutsideProjectError, readBytes, toPosixRel } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { decodeRecord, dumpModel, loadModel, saveModel } from "../foundation/yaml.js";
import { loadAcceptanceCommand, readConfiguration } from "../foundation/config.js";
import { normalize } from "../foundation/hash.js";
import { reportProgress, type ProgressStage } from "../foundation/progress.js";
import { parseFile, parseText, parseSpecDocument, type Chunk, type ParsedFile } from "../doc-model/chunk-parser.js";
import {
  BaselineIndexSchema, ChangeRecordSchema, VersionIndexSchema, VersionMetaSchema, SpecEvolutionVersionMetaSchema,
  encodeIndexedIndex, encodeRetiringRecord, projectIndexedDeltaBase, type Graph, type Index, type IndexedDeltaBase, type IndexedProposal, type IndexedView,
  SpecsMutationSnapshotSchema, SpecsSnapshotSchema, SpecsDocumentSnapshotSchema, SpecsChunkRangeSchema, SpecsChangeHistorySchema, SpecsConfirmationSchema,
  SpecsSelectedRetirementSourceSchema, SpecsSpecContinuationSchema, SpecsTestCoverageSchema, LayerLifecycleStateSchema,
  parseDecodedCheckpointSnapshot, hashDecodedMutationSnapshot,
  hashChangeBatch, hashEvidence, hashHistory, hashIndexedRevisions, hashMutation, hashSnapshot, hashStorage, materializeSpecStorage,
  type Action, type ChangeRecord, type ChangeType, type GenerationVerification,
  type ReconciliationOperation, type ReconciliationPlan, type RetirementSource, type Specs,
  type LayerLifecycleState, type VersionLifecycleProjection,
  type VersionChunkEntry, type VersionIndex, type VersionMeta, type VersionPhase,
} from "../doc-model/schemas.js";
import { IndexManager, IndexError, VersionIndexError, type VersionIndexStats } from "../indexing/index-manager.js";
import { CombinedView, SpecGraphStore, combinedView, extractTargetFile, makeUri, specType, type ViewNode } from "../specgraph/graph-model.js";
import { scanContentRelations, scanPrdRequirementContract, validateInvariants, validateSpec } from "../new-model/validator.js";
import { evaluateGovernance, governancePolicyFingerprint, type GovernanceFinding } from "../new-model/governance.js";
import { generationFingerprint, readGenerationRecords, readIndexedAcceptanceGeneration, readInheritedRetirements, verifyGenerationReceipts,
  type Records as GenerationRecords } from "../orchestration/generation-receipts.js";
import { buildInterfaceReviewContext, evaluateInterfaceReview, readInterfaceReviewFacts, readInterfaceReviewRecords,
  type InterfaceReviewContext, type InterfaceReviewStatus } from "../evidence/interface-review.js";
import { GRAPH_RUNNER_SOURCE, parsedPlan, readStoredPlan } from "../evidence/acceptance-planning.js";
import * as Acceptance from "../evidence/acceptance.js";
import { readIndexedAcceptanceFacts, verifyAcceptancePreparations,
  type IndexedAcceptanceFacts, type RoundIdentity } from "../evidence/acceptance-results.js";
import * as Registry from "../evidence/registry.js";
import * as RepositoryHistory from "../init/repository-history.js";
import { readMigrationArtifactSelection } from "../specgraph/model.js";
import { queryImpact, sameConsumedContracts } from "../specgraph/queries.js";
import { readActiveVersionIdentity, readMutationSnapshot, readSpecSnapshot, type ActiveVersionIdentity } from "../specgraph/snapshot.js";
import { createCodegenReadSession } from "../new-model/codegen.js";
import { applyFileSets } from "../transactions/mutations.js";
import type * as Protocol from "../protocol/types.js";
import type { PendingOriginView } from "../api/types.js";
import { readRepositories } from "../init/repository-config.js";
import { runGitSync } from "../git/runner.js";
import type { GitResult } from "../git/types.js";
import type { PublicationRefs } from "./publish.js";

export type { PublicationRefs } from "./publish.js";

/** 版本索引统计（{total_chunks, by_action, by_state, tasks_summary}）的兼容别名。 */
export type ChunkStateSummary = VersionIndexStats;

/** 冲突策略取值（ReconciliationPlanSchema 的 conflict_policy 枚举）。 */
export type ConflictPolicy = ReconciliationPlan["conflict_policy"];

export interface AcceptanceOutcome {
  ran: boolean;
  passed: boolean;
  exitCode: number | null;
}

export interface ConfirmResult {
  version: string;
  passed: true;
  plan_fingerprint: string;
  planned_operations: number;
  conflict_policy: string;
  acceptance: AcceptanceOutcome;
  generation_receipts: GenerationVerification;
  warnings: GovernanceFinding[];
  code_result: string | null;
}

export interface RevertResult {
  version: string;
  reverted: true;
  mode: "unmerged" | "merged";
  docs_anchor: string | null;
  host_anchor: string | null;
  removed_versions: string[];
}

/** backfill-tags 的跳过原因（四类，互斥且穷尽）。 */
export type BackfillSkipReason =
  | "no_anchor"
  | "tag_present"
  | "no_docs_commit"
  | "tag_failed";

export interface BackfillSkip {
  version: string;
  reason: BackfillSkipReason;
}

export interface BackfillRevertTagsResult {
  backfilled: string[];
  skipped: BackfillSkip[];
  git: "committed" | "unavailable";
}

export interface VersionBinding { docsCommit: string | null; hostCommit: string | null; docsAnchor: string | null; }
export interface FinalConfirmation { version: Protocol.VersionId; confirmed: true; confirmationToken: string;
  fingerprint: Protocol.Sha256; binding: VersionBinding; acceptance: Acceptance.Outcome; }
type FinalConfirmationObservation = Specs.Snapshot |
  (Pick<Specs.Snapshot, "version" | "artifacts"> & { graphSchema: "ait-specgraph/2"; graphRunner: boolean });
export interface ConfirmedVersionResult extends FinalConfirmation {
  observed: { artifactCount: number; snapshot: FinalConfirmationObservation; acceptance: Acceptance.AcceptanceView;
    generationEnforcement: Specs.ValidationPolicy["configuredPolicy"]["generationReceipts"] };
}
export interface FinalConfirmationSource { materialFingerprint: Protocol.Sha256; mutationRevision: Specs.MutationRevision;
  baselineRevision: Specs.MutationRevision; policyFingerprint: Protocol.Sha256; historyFingerprint: Protocol.Sha256;
  generationFingerprint: Protocol.Sha256; reviewFingerprint: Protocol.Sha256; acceptancePlanFingerprint: Protocol.Sha256;
  acceptanceRecordsFingerprint: Protocol.Sha256; artifactFingerprint: Protocol.Sha256;
  acceptancePlan?: Acceptance.Plan | undefined; }
export interface FinalConfirmationRecord { schema: "ait-final-confirmation/2" | "ait-final-confirmation/1"; state: "confirmed";
  request: { version: Protocol.VersionId; instanceId: string; recordedAt: Protocol.Timestamp;
    source: FinalConfirmationSource; artifactPaths: Protocol.ProjectPath[] };
  result: FinalConfirmation; confirmation: Specs.Confirmation; }
export interface FinalVersionEvaluation { snapshot: Specs.MutationSnapshot; baseline: Specs.MutationSnapshot;
  validation: Specs.ValidationInput; evidence: Specs.VerifiedEvidenceSnapshot; confirmation: Specs.Confirmation;
  acceptance: Acceptance.Outcome; fingerprint: Protocol.Sha256; artifactPaths: Protocol.ProjectPath[]; }
export interface VersionState {
  version: Protocol.VersionId;
  title: string | null;
  basedOn: Protocol.VersionId | null;
  phase: Protocol.Phase;
  revision: Protocol.Sha256;
  createdAt: Protocol.Timestamp;
  mergedAt: Protocol.Timestamp | null;
  binding: VersionBinding & { codeBase: string | null };
  pending: Protocol.Issue[];
  confirmationToken: string | null;
  migration?: {
    protocol: "spec-migration/1";
    baselineFingerprint: Protocol.Sha256;
    pendingSourceIds: Protocol.ChunkId[];
    pendingArtifacts: Protocol.ProjectPath[];
    pendingAuxiliaryFiles: Protocol.SpecFile[];
    observation: NonNullable<Specs.Snapshot["migration"]>["observation"];
    artifactStates: NonNullable<Specs.Snapshot["migration"]>["artifactStates"];
  };
  interfaceReview: InterfaceReviewStatus | null;
  interfaceReviewContext?: InterfaceReviewContext;
  chunkStates: {
    id: Protocol.ChunkId;
    layer: Protocol.Layer;
    state: "working" | "staged" | "committed";
    action: "add" | "modify" | "delete" | "keep";
  }[];
}

/** Package-internal current business facts, separate from complete state assembly. */
export interface SessionFacts {
  version: Protocol.VersionId | null;
  phase: Protocol.Phase | null;
  counts: Record<Protocol.Layer, { working: number; staged: number; committed: number }>;
  baselineEmpty: boolean;
  pendingOrigins: PendingOriginView[];
}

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

interface LayerConfirmationRecord {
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
type IndexedVersionProgressInput = Omit<PrepareVersionProgressInput, "before" | "working" | "commit"> & {
  before: IndexedView; working: IndexedView; commit: "none";
};
type VersionProgressDispatch = Omit<PrepareVersionProgressInput, "before" | "working"> & {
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


export interface FinalAcceptanceSources { version: Protocol.VersionId; instanceId: string; hostCommit?: string | null;
  snapshot: Specs.MutationSnapshot; acceptance: Acceptance.Outcome; acceptancePlan?: Acceptance.Plan; }
type Lifecycle = NonNullable<VersionMeta["lifecycle"]>;
interface VersionMetaState { path: Protocol.ProjectPath; bytes: Uint8Array; sha256: Protocol.Sha256; meta: VersionMeta; }
interface MigrationArtifactCandidates { hostCommit: string;
  entries: { path: Protocol.ProjectPath; sha256: Protocol.Sha256; mode: number; byteLength: number }[];
  fingerprint: Protocol.Sha256; }
interface MigrationPreflightDetail { result: MigrationPreflight; baseline: Specs.MutationSnapshot;
  artifacts: NonNullable<Specs.Snapshot["migration"]>["artifacts"];
  auxiliaryFiles: NonNullable<Specs.Snapshot["migration"]>["auxiliaryFiles"];
  artifactCandidates: MigrationArtifactCandidates; }
interface PreparedWorkingVersion { snapshot: Specs.MutationSnapshot; writes: Foundation.WriteSet;
  baseline: Specs.MutationSnapshot; migrationPreflight: MigrationPreflightDetail; }
const VERSION_ID_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const GIT_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PROFILE_PATH = "project-docs/.meta/profile.json";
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

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 仅用于尚未执行任何副作用的旧版只读预检；已有结构化异常保持原样。 */
function runLegacyPurePreflight<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error !== null && typeof error === "object" &&
        "details" in error && error.details !== undefined) throw error;
    const original = error instanceof Error ? error : Object.assign(new Error(
      error !== null && typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message : String(error)), error !== null && typeof error === "object" &&
        "code" in error && typeof error.code === "string" ? { code: error.code } : {});
    throw Object.assign(original, { details: { effect: "none",
      retryable: false, issues: [] } satisfies NonNullable<Protocol.Failure["details"]> });
  }
}

const legacyCommitPreflightFailures = new WeakSet<Error>();
const legacyConfirmSettledAcceptanceOutcomes = new WeakSet<AcceptanceOutcome>();
const legacyConfirmAcceptanceRejections = new WeakSet<Error>();

/** 包内直属旧版 confirm 适配器专用；只识别真实验收终态产生的原错误。 */
export function isLegacyConfirmAcceptanceRejection(error: unknown): error is Error {
  return error instanceof Error && legacyConfirmAcceptanceRejections.has(error);
}

/** 包内直属适配器专用；嵌套 commit 的调用方可能已写入，不能在这里声明 none。 */
export function isLegacyCommitPreflightFailure(error: unknown): error is Error {
  return error instanceof Error && legacyCommitPreflightFailures.has(error);
}

function runLegacyCommitPreflight<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof Error && !("details" in error && error.details !== undefined)) {
      legacyCommitPreflightFailures.add(error);
    }
    throw error;
  }
}

/** 同步领域阶段由 API worker 执行；进度只观察结果，原异常保持原样。 */
function runStage<T>(stage: ProgressStage, work: () => T): T {
  reportProgress(stage, "started");
  try {
    const result = work();
    reportProgress(stage, "completed");
    return result;
  } catch (error) {
    reportProgress(stage, "failed");
    throw error;
  }
}

/** 读文件原始文本；不存在返回 null（缺失是合法态，不抛）。 */
function readTextOrNull(p: string): string | null {
  try {
    return fs.readFileSync(p, "utf-8");
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

/**
 * 用 schema 归一一个字面量（补齐 opt() 默认值并校验）——版本元数据/索引/变更记录的
 * 唯一构造通道，保证落盘形态与 schema 默认值一致。
 */
function parseWithDefaults<S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  return schema.parse(value) as z.infer<S>;
}

/** action → 变更记录 type（大写）。 */
function changeTypeOf(action: Action): ChangeType {
  return action.toUpperCase() as ChangeType;
}

/**
 * 版本是否已合入：硬约束按 `merged_at` 判定（已合入版本只按 merged_at 判定，
 * 不要求其它字段齐全）；phase=merged 一并视为已合入。
 */
function isMerged(meta: VersionMeta): boolean {
  return meta.merged_at !== null || meta.phase === "merged";
}

// ---------------------------------------------------------------------------
// 版本工作区 / 基线文件读取（不导出）
// ---------------------------------------------------------------------------

/** 版本工作区某文件绝对路径：`.md` 存盘，索引中 file 不含扩展名。 */
function workspaceFile(root: ProjectRoot, version: string, file: string): string {
  const name = file.endsWith(".md") ? file : `${file}.md`;
  return ensureWithin(root.root, path.join(root.root, "versions", version, name));
}

/** 基线文档某文件绝对路径（file 为 docs/ 下的 posix 相对路径，不含扩展名）。 */
function baselineFile(root: ProjectRoot, file: string): string {
  const name = file.endsWith(".md") ? file : `${file}.md`;
  return ensureWithin(root.docs, path.join(root.docs, name));
}

/**
 * 读取某文件内指定 chunk 的正文，三种根因严格区分（不得归并）：
 *
 * - 文件不存在 → null（调用方按 MERGE_SOURCE_MISSING）；
 * - 文件存在但其中无该 chunk → null（同上）；
 * - 文件存在但解析失败（如重复 chunk id）→ **ChunkParseError 原样上抛**，其自带
 *   `code=CHUNK_PARSE_ERROR`、`file`（相对 baseDir 的 posix 路径）与 `line` 行号，
 *   调用方不得把它吞成 null 再报成"源缺失"。
 *
 * 文件只读一次并以文本解析：避免先探存在、再按路径重读之间文件消失造成根因错判。
 */
function chunkContent(absPath: string, chunkId: string, baseDir: string): string | null {
  const text = readTextOrNull(absPath);
  if (text === null) return null;
  const parsed = parseText(text, toPosixRel(baseDir, absPath));
  return parsed.chunks.find((c) => c.id === chunkId)?.content ?? null;
}

// ---------------------------------------------------------------------------
// buildReconciliation / inputFingerprint（confirm 与 merge 共用，导出）
// ---------------------------------------------------------------------------

/** 同 id 多条版本记录取最新：committed 中 commit_id 数值最大者，否则写入序最后者。 */
function commitOrdinal(commitId: string | null): number {
  if (commitId === null) return -1;
  const m = /(\d+)(?!.*\d)/.exec(commitId);
  return m === null ? -1 : Number(m[1]);
}

/** committed 条目按 id 分组，同 id 取最新（commit_id 数值最大）；返回 id 首次出现序的数组。 */
function latestCommitted(entries: readonly VersionChunkEntry[]): VersionChunkEntry[] {
  const picked = new Map<string, VersionChunkEntry>();
  const order: string[] = [];
  for (const entry of entries) {
    if (entry.state !== "committed") continue;
    const prev = picked.get(entry.id);
    if (prev === undefined) {
      order.push(entry.id);
      picked.set(entry.id, entry);
      continue;
    }
    if (commitOrdinal(entry.commit_id) >= commitOrdinal(prev.commit_id)) {
      picked.set(entry.id, entry);
    }
  }
  return order.map((id) => picked.get(id) as VersionChunkEntry);
}

/** 解析基线文件为指纹用的 {file, header, chunks:[{id,content}]}；文件缺失按空文件。 */
function baselineFingerprintFile(
  root: ProjectRoot,
  file: string,
): { file: string; header: string; chunks: { id: string; content: string }[] } {
  const abs = baselineFile(root, file);
  const text = readTextOrNull(abs);
  if (text === null) {
    return { file, header: "", chunks: [] };
  }
  const parsed = parseFile(abs, root.docs);
  return {
    file,
    header: parsed.fileHeader,
    chunks: parsed.chunks.map((c) => ({ id: c.id, content: c.content })),
  };
}

/** 图文件文本；缺失返回空串（缺失是合法判定输入态）。 */
function graphText(p: string): string {
  return readTextOrNull(p) ?? "";
}

/** 基线 chunk id → 基线条目（file 等）。 */
function baselineById(root: ProjectRoot): Map<string, { file: string }> {
  const map = new Map<string, { file: string }>();
  for (const entry of new IndexManager(root).loadBaseline().chunks) {
    map.set(entry.id, { file: entry.file });
  }
  return map;
}

function loadVersionIndexOrThrow(root: ProjectRoot, id: string): VersionIndex {
  return new IndexManager(root).loadVersionIndex(id);
}

/**
 * override 冲突前置校验（与 Python `_assert_no_override_conflicts` 同规则）：
 *
 * - modify 改名：`id !== overrides` 且 `id` 已存在于基线——合并会产生重复 `@id`
 *   → MODIFY_RENAME_COLLISION；
 * - 两条记录（modify/delete）有效目标 `overrides ?? id` 相同且持有者不同——后者会
 *   静默覆盖前者 → DUPLICATE_OVERRIDES_TARGET。
 *
 * 只读判定，失败零落盘；add 记录不参与（其 target_id 合并时归一为 null）。
 */
function assertNoOverrideConflicts(
  records: readonly VersionChunkEntry[],
  baseline: ReadonlyMap<string, { file: string }>,
): void {
  const owners = new Map<string, string>();
  for (const record of records) {
    if (record.action !== "modify" && record.action !== "delete") continue;
    const overrides =
      typeof record.overrides === "string" && record.overrides !== "" ? record.overrides : null;
    const target = overrides ?? record.id;
    if (
      record.action === "modify" &&
      overrides !== null &&
      record.id !== overrides &&
      baseline.has(record.id)
    ) {
      throw new VersionManagerError(
        "MODIFY_RENAME_COLLISION",
        `modify 改名撞已存在 baseline id: '${record.id}'(overrides '${overrides}') —— 合并会产生重复 @id`,
      );
    }
    const owner = owners.get(target);
    if (owner !== undefined && owner !== record.id) {
      throw new VersionManagerError(
        "DUPLICATE_OVERRIDES_TARGET",
        `两条记录撞同一 override 目标 '${target}': '${owner}' 与 '${record.id}' —— 后者会静默覆盖前者`,
      );
    }
    owners.set(target, record.id);
  }
}


/** 只读核对实际文档、索引与原始图；不借 sync 或组合视图过滤修复输入。 */
export function assertSpecIntegrity(root: ProjectRoot, version: string): void {
  const indexes = new IndexManager(root);
  const baseline = new Map(indexes.loadBaseline().chunks.map((entry) => [entry.id, entry]));
  const index = indexes.loadVersionIndex(version);
  const meta = loadModel(
    ensureWithin(root.root, path.join(root.meta, "versions", version + ".yaml")),
    VersionMetaSchema,
  );
  function mismatch(message: string): never {
    throw new VersionManagerError("SPEC_CONTENT_MISMATCH", message);
  }
  if (index.version_name !== version || meta.version !== version) {
    mismatch("版本元数据或索引的版本名不一致：" + version);
  }
  assertNoOverrideConflicts(latestCommitted(index.chunks), baseline);

  // 与索引查询一致：committed > staged > working；committed 按提交编号取最新。
  const records = new Map<string, VersionChunkEntry>();
  for (const state of ["working", "staged"] as const) {
    for (const entry of index.chunks) if (entry.state === state) records.set(entry.id, entry);
  }
  for (const entry of latestCommitted(index.chunks)) records.set(entry.id, entry);
  const renamed = new Map<string, string>();
  const deleted = new Set<string>();
  type Source = { file: string; heading: string | null; level: number | null; versionSide: boolean };
  const effective = new Map<string, Source>();
  for (const entry of baseline.values()) effective.set(entry.id, { ...entry, versionSide: false });
  for (const entry of records.values()) {
    const target = entry.overrides || entry.id;
    if (entry.action === "delete") {
      deleted.add(target);
      deleted.add(entry.id);
      effective.delete(target);
      effective.delete(entry.id);
    } else {
      if (entry.action === "modify" && target !== entry.id) {
        renamed.set(target, entry.id);
        effective.delete(target);
      }
      const file = entry.file ?? baseline.get(target)?.file;
      if (!file) mismatch("版本索引缺少 chunk 来源文件：" + entry.id);
      effective.set(entry.id, {
        file, heading: entry.heading, level: entry.level, versionSide: true,
      });
    }
  }

  const fileKey = (file: string): string => file.replace(/\\/g, "/").replace(/\.md$/, "");
  type Actual = { chunk: Chunk; parsed: ParsedFile; file: string };
  const scan = (baseDir: string, versionSide: boolean): Map<string, Actual> => {
    const actual = new Map<string, Actual>();
    const pending = ["prd", "fsd", "tdd"].map((kind) => path.join(baseDir, kind));
    while (pending.length > 0) {
      const dir = pending.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (error) {
        if (isEnoent(error)) continue;
        throw error;
      }
      for (const entry of entries) {
        const abs = ensureWithin(baseDir, path.join(dir, entry.name));
        if (entry.isDirectory()) {
          pending.push(abs);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const parsed = parseFile(abs, baseDir);
        const file = fileKey(parsed.file);
        for (const chunk of parsed.chunks) {
          const inherited = versionSide && !records.has(chunk.id);
          const declared = versionSide
            ? records.get(chunk.id) ?? baseline.get(chunk.id) : baseline.get(chunk.id);
          const declaredFile = declared?.file ??
            (versionSide ? baseline.get(records.get(chunk.id)?.overrides || chunk.id)?.file : undefined);
          if (declared === undefined || declaredFile === undefined ||
            fileKey(declaredFile) !== file || actual.has(chunk.id)) {
            mismatch("文档 chunk 与索引归属不一致：" + abs + "#" + chunk.id);
          }
          if (inherited) {
            const original = actualBase.get(chunk.id);
            if (original === undefined || original.file !== file ||
              normalize(original.chunk.content) !== normalize(chunk.content)) {
              mismatch("版本文档中未登记的 baseline chunk 已被修改：" + abs + "#" + chunk.id);
            }
          }
          actual.set(chunk.id, { chunk, parsed, file });
        }
      }
    }
    return actual;
  };
  const actualBase = scan(root.docs, false);
  const actualVersion = scan(ensureWithin(root.root, path.join(root.root, "versions", version)), true);

  const store = new SpecGraphStore(root);
  const graphs = [store.load(), store.load(version)];
  const specs = new Map(graphs.flatMap((graph) => graph.specs).map((spec) => [spec.uri, spec]));
  const endpointSpec = (uri: string) => {
    const exact = specs.get(uri);
    if (exact !== undefined) return exact;
    // sync 可移除从 baseline 物化的版本节点，但已保存的边仍引用其版本 URI。
    const parts = /^spec:([^:]+):([^:]+):(.+)$/.exec(uri);
    if (parts === null || (parts[2] !== "baseline" && parts[2] !== version)) return undefined;
    return [...specs.values()].find((spec) => spec.chunk_id === parts[3] &&
      makeUri(spec.chunk_id, parts[2]!, spec.file) === uri);
  };
  const endpointViolations: string[] = [];
  for (const graph of graphs) {
    for (const edge of graph.edges) {
      for (const uri of [edge.src, edge.dst]) {
        const spec = endpointSpec(uri);
        const id = spec?.chunk_id;
        if (id !== undefined && deleted.has(id)) continue;
        if (id === undefined || !effective.has(renamed.get(id) ?? id)) {
          endpointViolations.push("MISSING_ENDPOINT: 原始图边端点不存在：" + uri +
            "（" + edge.src + " -[" + edge.rel + "]-> " + edge.dst + "）");
        }
      }
    }
  }
  if (endpointViolations.length > 0) {
    throw new VersionManagerError("INVARIANT_VIOLATION", endpointViolations.join("\n"));
  }
  for (const [side, graph] of graphs.entries()) {
    for (const spec of graph.specs) {
      const declared = side === 0 ? baseline.get(spec.chunk_id) :
        records.get(spec.chunk_id) ?? baseline.get(spec.chunk_id);
      if (declared === undefined || spec.uri !== makeUri(spec.chunk_id, spec.version, spec.file)) {
        mismatch("原始图节点与索引或 URI 身份不一致：" + spec.uri);
      }
      if (deleted.has(spec.chunk_id)) continue;
      if (declared.file === null || fileKey(spec.file) !== fileKey(declared.file) ||
        spec.type !== specType(spec.chunk_id, declared.file) || spec.title !== declared.heading) {
        mismatch("原始图节点与索引归属不一致：" + spec.uri);
      }
    }
  }

  // 组合视图只负责既有的覆盖和边选择；节点正文从上面严格限定的来源取得。
  const view = combinedView(root, version);
  const nodes = new Map<string, ViewNode>();
  const checkedHeaders = new Set<ParsedFile>();
  const changes = new Map<string, ChangeRecord>();
  for (const changeId of meta.changes) {
    const change = loadModel(
      ensureWithin(root.root, path.join(root.meta, "changes", changeId + ".yaml")),
      ChangeRecordSchema,
    );
    if (change.version !== version) mismatch("变更记录不属于当前版本：" + changeId);
    changes.set(change.target, change);
  }
  for (const [id, source] of effective) {
    const actual = (source.versionSide ? actualVersion : actualBase).get(id);
    if (actual === undefined) {
      if (source.versionSide) {
        throw new VersionManagerError("MERGE_SOURCE_MISSING", "版本工作区缺少 chunk：" + source.file + "#" + id);
      }
      mismatch("基线文档缺少索引声明的 chunk：" + source.file + "#" + id);
    }
    const node = view.nodes.get(id);
    const { chunk, parsed, file } = actual;
    if (fileKey(source.file) !== file || source.heading !== chunk.heading || source.level !== chunk.level ||
      node === undefined || fileKey(node.file) !== file || node.heading !== chunk.heading) {
      mismatch("真实 chunk、索引与图不一致：" + source.file + "#" + id);
    }
    const kind = specType(id, source.file);
    if (kind === "prd" || kind === "fsd" || kind === "tdd") {
      const content = (checkedHeaders.has(parsed) ? "" : parsed.fileHeader + "\n") + chunk.content;
      checkedHeaders.add(parsed);
      // FSD 声明只在 create 时允许；持久化正文中的声明也必须已经剥离。
      const contentViolations = [
        ...scanContentRelations(content, kind === "fsd" ? "prd" : kind),
        ...scanPrdRequirementContract(id, chunk.content),
      ];
      if (contentViolations.length > 0) {
        const first = contentViolations[0]!;
        throw new VersionManagerError(first.code as VersionManagerErrorCode,
          source.file + "#" + id + ": " + contentViolations.map((item) =>
            kind === "fsd" ? item.message.replace("非 FSD 层（prd）正文", "已持久化 FSD 正文") : item.message,
          ).join("\n"));
      }
    }
    const target = kind === "tdd" ? extractTargetFile(chunk.content) : undefined;
    if (node.target_file !== target) mismatch("TDD target_file 与有效来源不一致：" + id);
    const change = source.versionSide && records.get(id)?.state === "committed"
      ? changes.get(source.file + "#" + id) : undefined;
    if (change !== undefined && (change.new_content === null ||
      normalize(change.new_content) !== normalize(chunk.content))) {
      mismatch("已提交 chunk 的正文与变更记录不一致：" + source.file + "#" + id);
    }
    nodes.set(id, { ...node });
  }
  const edges = [...nodes.keys()].flatMap((id) => view.edgesFrom(id))
    .filter((edge) => nodes.has(edge.src) && nodes.has(edge.dst));
  const violations = validateInvariants(new CombinedView(nodes, edges));
  if (violations.length > 0) {
    throw new VersionManagerError("INVARIANT_VIOLATION",
      "规格六不变式违例：\n" + violations.map((item) => item.code + ": " + item.message).join("\n"));
  }
}

/** 共享治理报告：block 在任何提交前拒绝，warn 只作为结果返回。 */
function checkGovernance(root: ProjectRoot, version: string): GovernanceFinding[] {
  const report = evaluateGovernance(root, version);
  if (report.violations.length > 0) {
    throw new VersionManagerError("INVARIANT_VIOLATION",
      "治理门禁失败：\n" + report.violations.map((finding) =>
        finding.code + ": " + [finding.chunkId, finding.file, finding.targetFile]
          .filter((value) => value !== undefined).join(" / ") + " — " + finding.message,
      ).join("\n"));
  }
  return report.warnings;
}

/** report 只返回诊断，block 的任一 finding 都拒绝确认。 */
function checkGenerationReceipts(root: ProjectRoot, version: string): GenerationVerification {
  const result = verifyGenerationReceipts(root, version);
  if (result.enforcement === "block" && result.findings.length > 0) {
    throw new VersionManagerError("GENERATION_RECEIPTS_FAILED",
      "生成回执核验失败：\n" + result.findings.map((finding) => finding.code + ": " + finding.message).join("\n"));
  }
  return result;
}

/**
 * reconciliation plan：版本索引 committed 条目（同 id 取最新）逐条生成操作。
 *
 * - 目标文件：`overrides ?? id` 在基线中的条目 file 优先，否则条目自身 file；
 *   两者皆无 → MERGE_TARGET_MISSING；
 * - add/modify 的 new_content 取版本工作区该 chunk 内容（缺失 → MERGE_SOURCE_MISSING）；
 *   版本工作区文件存在但解析失败（如重复 chunk id）→ CHUNK_PARSE_ERROR 带文件与行号，
 *   原样上抛、不转译为 MERGE_SOURCE_MISSING；
 * - modify 且目标不在基线 → 归一为 add、target_id=null；
 * - 按版本索引顺序保留（不做排序）。
 */
export function buildReconciliation(
  root: ProjectRoot,
  id: string,
  conflictPolicy: ConflictPolicy = "use-version",
): { plan: ReconciliationPlan } {
  const index = loadVersionIndexOrThrow(root, id);
  const baseline = baselineById(root);
  const records = latestCommitted(index.chunks);
  assertNoOverrideConflicts(records, baseline);
  const operations: ReconciliationOperation[] = [];

  for (const entry of records) {
    const targetId = typeof entry.overrides === "string" && entry.overrides !== "" ? entry.overrides : entry.id;

    const baseFile = baseline.get(targetId)?.file;
    const file = baseFile ?? entry.file ?? null;
    if (file === null || file === "") {
      throw new VersionManagerError(
        "MERGE_TARGET_MISSING",
        `chunk ${entry.id} 无目标文件（基线无 ${targetId} 条目且索引条目 file 缺失）`,
      );
    }

    let action: Action = entry.action;
    let newContent: string | null = null;
    if (action !== "delete") {
      newContent = chunkContent(
        workspaceFile(root, id, file),
        entry.id,
        path.join(root.root, "versions", id),
      );
      if (newContent === null) {
        throw new VersionManagerError(
          "MERGE_SOURCE_MISSING",
          `chunk ${entry.id} 在版本工作区取不到内容（${file}）`,
        );
      }
    }

    const targetInBaseline = baseline.has(targetId);
    let normalizedTargetId: string | null = targetId;
    if (action === "modify" && !targetInBaseline) {
      // 基线不存在目标：归一为新增（target_id 置 null），不论记录 action
      action = "add";
      normalizedTargetId = null;
    }

    operations.push({
      file,
      chunk_id: entry.id,
      action,
      target_id: normalizedTargetId,
      insert_after: entry.insert_after ?? null,
      base_hash: entry.base_hash ?? null,
      new_content: newContent,
    });
  }

  return {
    plan: { operations, input_fingerprint: "", conflict_policy: conflictPolicy },
  };
}

/**
 * 判定输入指纹：对
 * `{baseline:[涉及的基线文件按文件名排序，每个 {file, header, chunks:[{id,content}]}],
 *   operations:[归一前操作], conflict_policy, specgraph:{baseline, version}, generation, governance_policy}`
 * 做键排序的紧凑 JSON，取 sha256 小写 hex。
 */
export function inputFingerprint(
  root: ProjectRoot,
  id: string,
  operations: ReconciliationOperation[],
  conflictPolicy: ConflictPolicy,
): string {
  const baseline = baselineById(root);

  // 涉及的基线文件：全部操作的目标文件 + 基线中存在的 target_id 所属文件
  const files = new Set<string>();
  for (const op of operations) {
    files.add(op.file);
    const target = op.target_id ?? op.chunk_id;
    const baseEntry = baseline.get(target);
    if (baseEntry !== undefined) {
      files.add(baseEntry.file);
    }
  }
  const payload = {
    baseline: [...files]
      .sort(compareStr)
      .map((file) => baselineFingerprintFile(root, file)),
    operations,
    conflict_policy: conflictPolicy,
    specgraph: {
      baseline: graphText(ensureWithin(root.root, path.join(root.meta, "specgraph.yaml"))),
      version: graphText(ensureWithin(root.root, path.join(root.meta, `specgraph-${id}.yaml`))),
    },
    generation: generationFingerprint(root, id),
    governance_policy: governancePolicyFingerprint(root),
  };
  return sha256Hex(canonicalJson(payload));
}

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 键排序的紧凑 JSON（对象键字典序，数组保序，无空白）。 */
function canonicalJson(value: unknown): string {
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

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

function sha256Bytes(bytes: Uint8Array): Protocol.Sha256 {
  return createHash("sha256").update(bytes).digest("hex");
}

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

function caughtFailure<T>(error: unknown, label: string): Protocol.Result<T> {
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

function pathIdentity(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function sameProjectContext(
  left: Protocol.ProjectContext,
  right: Protocol.ProjectContext,
): boolean {
  return pathIdentity(left.cwd) === pathIdentity(right.cwd) &&
    pathIdentity(left.docsRoot) === pathIdentity(right.docsRoot) &&
    pathIdentity(left.metaRoot) === pathIdentity(right.metaRoot);
}

function sameVersionRef(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind &&
    (left.kind === "baseline" ||
      (right.kind === "version" && left.id === right.id));
}

function validateProjectContext(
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

function validateVersionId(version: unknown): Protocol.Result<Protocol.VersionId> {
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

function projectPathToAbsolute(
  project: Protocol.ProjectContext,
  projectPath: Protocol.ProjectPath,
): string {
  return path.resolve(project.cwd, ...projectPath.split("/"));
}

function metaProjectPath(version: Protocol.VersionId): Protocol.ProjectPath {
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

function encodeCanonicalJson(value: unknown): Uint8Array {
  return new Uint8Array(Buffer.from(`${canonicalJson(value)}\n`, "utf8"));
}

function exactJson(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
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


function lifecyclePath(version: string): string { return "project-docs/.meta/spec-lifecycle/" + version + ".json"; }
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

function layerConfirmationId(state: Pick<LayerWorkingState, "version" | "instanceId">,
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
function changesLayerDesign(batch: Specs.ChangeBatch): boolean {
  const changes = batch.changes, graph = changes.graph;
  return changes.decisions.length > 0 || graph.nodes.set.length > 0 || graph.nodes.remove.length > 0 ||
    graph.add.length > 0 || graph.remove.length > 0 || graph.artifactBindings.set.length > 0 || graph.artifactBindings.removeOwners.length > 0 ||
    graph.testCoverage.set.length > 0 || graph.testCoverage.removeTests.length > 0 ||
    graph.interfaceExports.set.length > 0 || graph.interfaceExports.remove.length > 0 ||
    graph.dependencyUses.set.length > 0 || graph.dependencyUses.remove.length > 0 || changes.continuation !== undefined ||
    changes.testInputCorrection !== undefined || (changes.migration?.chunks.length ?? 0) > 0 || (changes.migration?.auxiliary_files.length ?? 0) > 0;
}

async function readLayerCurrentHistory(project: Protocol.ProjectContext, version: string): Protocol.AsyncResult<Specs.ChangeHistory | null> {
  const records = layerSourceReadScope.getStore()?.reads?.history;
  const result = await readLayerHistorySource(project, version, records);
  return records === undefined ? result : structuredClone(result);
}

function readLayerHistorySource(project: Protocol.ProjectContext, version: string,
  records = layerSourceReadScope.getStore()?.reads?.history): Protocol.AsyncResult<Specs.ChangeHistory | null> {
  const file = "project-docs/.meta/spec-history/" + version + ".json";
  return readLayerSourceOnce(records, project, version, file, () => loadLayerCurrentHistory(project, file));
}

async function loadLayerCurrentHistory(project: Protocol.ProjectContext, file: Protocol.ProjectPath): Protocol.AsyncResult<Specs.ChangeHistory | null> {
  const read = await readBytes({ scope: { root: project.cwd }, path: file }); if (!read.ok) return read;
  if (read.data.state === "unreadable") return failure("READ_FAILED", read.data.issue.message, { file, issues: [read.data.issue] });
  if (read.data.state === "absent") return success(null);
  const decoded = decodeRecord({ format: "json", bytes: read.data.bytes }); if (!decoded.ok) return decoded;
  if (!exactJson(decoded.data.value, ["schema", "history"]) || decoded.data.value.schema !== "ait-spec-history/1")
    return failure("SOURCE_INVALID", "layer current history envelope is invalid", { file });
  const parsed = SpecsChangeHistorySchema.safeParse(decoded.data.value.history);
  if (!parsed.success) return failure("SOURCE_INVALID", "layer current history is invalid", { file });
  return success(parsed.data);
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

function checkLayerWorkingHistory(state: LayerWorkingState, history: Specs.ChangeHistory | null): Protocol.Result<null> {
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
  if (layerSourceReadScope.getStore()?.reads !== undefined) return read();
  const scope: { reads: LayerSourceReads | undefined } = {
    reads: { activeVersion: new Map(), metadata: new Map(), history: new Map(), lifecycle: new Map(), changes: new Map() },
  };
  try {
    return await layerSourceReadScope.run(scope, read);
  } finally {
    scope.reads = undefined;
  }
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

async function readLayerActiveVersion(project: Protocol.ProjectContext): Protocol.AsyncResult<ActiveVersionIdentity> {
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

type LayerStateRecord = { kind: "inline"; state: LayerLifecycleState; before: Uint8Array } |
  { kind: "current"; capture: LayerWorkingCapture; history: Specs.ChangeHistory | null };
async function readLayerStateRecord(project: Protocol.ProjectContext, version: string, history?: Specs.ChangeHistory | null,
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
function sourceRows(snapshot: Pick<Specs.Snapshot, typeof sourceGroups[number]>): Record<string, ChangeRows> {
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

function containsLayerSource(snapshot: Specs.Snapshot, selection: Specs.Snapshot): boolean {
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

function ordinaryLayerSourceBatch(batch: Specs.ChangeBatch): boolean {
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

async function readSourceChange(project: Protocol.ProjectContext, version: string, batchId: string,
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

async function readChangedLayerSource(input: ChangedLayerSourceInput): Protocol.AsyncResult<Specs.Snapshot> {
  return withLayerSourceReads(() => restoreChangedLayerSource(input));
}

async function restoreChangedLayerSource(input: ChangedLayerSourceInput): Protocol.AsyncResult<Specs.Snapshot> {
  const { project, version, source, observed, knownChange, designFile, acceptedBatches } = input;
  const id = path.posix.basename(source.path, ".yaml");
  const selected = knownChange === undefined ? await readSourceChange(project, version, id, acceptedBatches) : success(knownChange);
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
    const change = await readSourceChange(project, version, batch.id, acceptedBatches); if (!change.ok) return change;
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
      const state = await readLayerStateRecord(project.data, version.data, observed?.history);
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
async function readLayerRoundFacts(project: Protocol.ProjectContext, version: Protocol.VersionId):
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
function currentMetadata(meta: VersionMeta): VersionMeta {
  const { recovery_journal: _historical, ...current } = meta;
  const checked = SpecEvolutionVersionMetaSchema.parse(current);
  return checked as VersionMeta;
}
function batchTouchedIds(batch: Specs.ChangeBatch): Protocol.ChunkId[] {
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

function touchedIds(batches: readonly Specs.ChangeBatch[]): Protocol.ChunkId[] {
  const output: Protocol.ChunkId[] = [];
  const seen = new Set<string>();
  for (const batch of batches) {
    for (const id of batchTouchedIds(batch)) {
      if (!seen.has(id)) {
        seen.add(id);
        output.push(id);
      }
    }
  }
  return output;
}

function layerOfBatch(batch: Specs.ChangeBatch): Protocol.Layer | "codegen" | "final" {
  return batch.validation.stage;
}

function phaseForLayer(layer: Protocol.Layer, confirmed: boolean): Protocol.Phase {
  return `${layer}-${confirmed ? "confirm" : "creating"}` as Protocol.Phase;
}

function phaseRank(phase: Protocol.Phase): number {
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

function batchStageRank(stage: Protocol.Layer | "codegen" | "final"): number {
  switch (stage) {
    case "prd": return 0;
    case "fsd": return 1;
    case "tdd": return 2;
    case "codegen": return 3;
    case "final": return 4;
  }
}

function layerRank(layer: Protocol.Layer): number {
  return batchStageRank(layer);
}

function actionOfDecision(decision: Specs.Decision): "add" | "modify" | "delete" | "keep" {
  return decision.action;
}

function batchLocksOpenLayer(batch: Specs.ChangeBatch, index: number, layer: Protocol.Layer, confirmedThrough: number): boolean {
  const stage = layerOfBatch(batch);
  return batchStageRank(stage) < layerRank(layer) || (stage === layer && index >= confirmedThrough);
}

function projectChunkStates(
  lifecycle: Lifecycle,
  history: Specs.ChangeHistory | null,
  projection: VersionMeta["projection"],
  ordinary?: { phase: Protocol.Phase; confirmations: readonly LayerConfirmationRecord[] },
): VersionState["chunkStates"] {
  const committed = new Set(lifecycle.committedBatchIds);
  const invalidated = new Set(lifecycle.invalidatedBatchIds);
  const phase = ordinary?.phase;
  const confirmationEnds = new Map(ordinary?.confirmations.map(({ layer, afterIndex }) => [layer, afterIndex]));
  const latest = new Map<Protocol.ChunkId, VersionState["chunkStates"][number]>();
  for (const [index, batch] of (history?.batches ?? []).entries()) {
    const effective = committed.has(batch.id) && !invalidated.has(batch.id);
    for (const decision of batch.changes.decisions) {
      const { id } = decision;
      const layer = id.startsWith("[PRD]-") ? "prd" : id.startsWith("[FSD]-") ? "fsd" : "tdd";
      const locked = phase === undefined || phaseRank(phase) >= phaseRank(phaseForLayer(layer, true)) ||
        phase === phaseForLayer(layer, false) && batchLocksOpenLayer(batch, index, layer, confirmationEnds.get(layer) ?? 0);
      const state = effective && locked ? "committed" : "working";
      const prior = latest.get(id);
      if (projection === "indexed/1" && layer === "tdd" && decision.action === "keep" &&
          invalidated.has(batch.id) && prior?.state === "committed" && (prior.action === "add" || prior.action === "modify")) continue;
      const actualAction = prior?.action ?? "keep";
      const action = projection === "indexed/1" && decision.action === "keep" && actualAction !== "delete"
        ? actualAction : actionOfDecision(decision);
      latest.set(id, { id, layer, state, action });
    }
  }
  return [...latest.values()];
}

function validateWorkingContinuation(
  before: Specs.MutationSnapshot,
  working: Specs.MutationSnapshot,
): Protocol.Result<null> {
  if (
    canonicalJson(before.policy) !== canonicalJson(working.policy) ||
    canonicalJson(before.profileState) !== canonicalJson(working.profileState)
  ) {
    return failure("MUTATION_CONFLICT", "working changes policy or profile state outside the Specs proposal", {
      field: "working",
    });
  }
  const beforeBatches = before.history?.batches ?? [];
  const workingBatches = working.history?.batches ?? [];
  if (workingBatches.length < beforeBatches.length) {
    return failure("MUTATION_CONFLICT", "working removes immutable change history", {
      field: "working.history",
    });
  }
  for (let index = 0; index < beforeBatches.length; index += 1) {
    if (canonicalJson(beforeBatches[index]) !== canonicalJson(workingBatches[index])) {
      return failure("MUTATION_CONFLICT", "working rewrites immutable change history", {
        field: `working.history.batches.${index}`,
      });
    }
  }
  const appended = workingBatches.slice(beforeBatches.length);
  if (appended.length > 0) {
    if (appended[0]?.baseRevision !== before.revision) {
      return failure("MUTATION_CONFLICT", "working history is not based on the current mutation revision", {
        field: "working.history.batches.baseRevision",
      });
    }
    if (appended[appended.length - 1]?.candidateSemanticRevision !== working.semantic.revision) {
      return failure("MUTATION_CONFLICT", "working history does not bind the candidate semantic revision", {
        field: "working.history.batches.candidateSemanticRevision",
      });
    }
  } else if (working.revision !== before.revision) {
    return failure("MUTATION_CONFLICT", "working revision changed without an immutable history batch", {
      field: "working.revision",
    });
  }
  return success(null);
}

function checkedMutationSnapshot(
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

function migrationPending(snapshot: Specs.Snapshot): Protocol.Result<{
  sourceIds: Protocol.ChunkId[];
  artifacts: Protocol.ProjectPath[];
  auxiliary: Protocol.SpecFile[];
}> {
  const migration = snapshot.migration;
  if (migration === undefined) return success({ sourceIds: [], artifacts: [], auxiliary: [] });
  const selection = readMigrationArtifactSelection({ snapshot }); if (!selection.ok) return selection;
  const required = new Set(selection.data.requiredPaths);
  const chunks = new Set(migration.dispositions.chunks.map((item) => item.source_id));
  const artifacts = new Set(migration.dispositions.artifacts.map((item) => item.source_path));
  const artifactStates = new Map(
    migration.artifactStates.map((item) => [item.sourcePath, item] as const),
  );
  const auxiliary = new Set(migration.dispositions.auxiliary_files.map((item) => item.path));
  return success({
    sourceIds: migration.sourceChunks.map((chunk) => chunk.id).filter((id) => !chunks.has(id)),
    artifacts: migration.artifacts
      .filter((item) => required.has(item.path))
      .map((item) => item.path)
      .filter((item) => !artifacts.has(item) || artifactStates.get(item)?.status !== "verified"),
    auxiliary: migration.auxiliaryFiles.map((item) => item.path).filter((item) => !auxiliary.has(item)),
  });
}

function phaseCompatibility(meta: VersionMeta, phase: Protocol.Phase): VersionMeta {
  return {
    ...meta,
    phase: phase as VersionPhase,
    prd_locked: phaseRank(phase) >= phaseRank("prd-confirm"),
    impl_locked: phaseRank(phase) >= phaseRank("fsd-confirm"),
  };
}

async function readVersionMetaState(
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

/** Read only version identity/phase metadata; no graph, pending, review or Git work. */
export async function readVersionHeader(input: { project: Protocol.ProjectContext; version?: Protocol.VersionId }):
Protocol.AsyncResult<VersionHeader> {
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input) || !Object.hasOwn(input, "project") ||
        Object.keys(input).some((key) => key !== "project" && key !== "version"))
      return failure("USAGE_ERROR", "version header has unknown or missing fields");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    let selected: VersionMetaState | undefined;
    if (input.version !== undefined) {
      const version = validateVersionId(input.version); if (!version.ok) return version;
      const metadata = await readVersionMetaState(project.data, version.data); if (!metadata.ok) return metadata;
      selected = metadata.data;
    } else {
      const active = await readLayerActiveVersion(project.data); if (!active.ok) return active;
      const metadata = await readVersionMetaState(project.data, active.data.version); if (!metadata.ok) return metadata;
      selected = metadata.data;
    }
    if (selected === undefined) return failure("INTERNAL_ERROR", "selected version metadata vanished");
    const meta = selected.meta;
    return success({ version: meta.version, phase: meta.phase as Protocol.Phase, basedOn: meta.dependencies.based_on,
      revision: meta.lifecycle?.mutationRevision ?? null, merged: isMerged(meta) });
  } catch (error) { return caughtFailure(error, "cannot read version header"); }
}

function writeSetSourceRevision(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  mutationRevision: Specs.MutationRevision;
  meta: VersionMetaState;
  profile: string;
}): Protocol.Sha256 {
  return sha256Hex(canonicalJson({
    protocol: "ait-version-progress-source/1",
    project: {
      cwd: pathIdentity(input.project.cwd),
      docsRoot: pathIdentity(input.project.docsRoot),
      metaRoot: pathIdentity(input.project.metaRoot),
    },
    version: input.version,
    mutationRevision: input.mutationRevision,
    metadata: { path: input.meta.path, sha256: input.meta.sha256 },
    phase: input.meta.meta.phase,
    lifecycle: input.meta.meta.lifecycle ?? null,
    profile: input.profile,
  }));
}

function versionProjectionRevision(meta: VersionMeta): Protocol.Sha256 {
  return sha256Hex(canonicalJson({
    protocol: "ait-version-progress/1",
    version: meta.version,
    title: meta.title,
    basedOn: meta.dependencies.based_on,
    ...(meta.storage_format === undefined ? {} : { storageFormat: meta.storage_format }),
    phase: meta.phase,
    lifecycle: meta.lifecycle ?? null,
    createdAt: meta.created_at,
    mergedAt: meta.merged_at,
  }));
}

function writeForBytes(
  projectPath: Protocol.ProjectPath,
  before: Foundation.Before,
  bytes: Uint8Array,
): Extract<Foundation.Write, { action: "write" }> {
  return { path: projectPath, before, action: "write", bytes: new Uint8Array(bytes) };
}

function metaWrite(
  project: Protocol.ProjectContext,
  before: VersionMetaState,
  after: VersionMeta,
): Foundation.WriteSet {
  return {
    scope: { root: project.cwd },
    changes: [writeForBytes(
      before.path,
      { state: "loaded", sha256: before.sha256 },
      new Uint8Array(Buffer.from(dumpModel(currentMetadata(after)), "utf8")),
    )],
  };
}

function stageMatchesLayer(
  batch: Specs.ChangeBatch,
  layer: Protocol.Layer,
): boolean {
  return layerOfBatch(batch) === layer;
}

function validateLifecycleAgainstHistory(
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

export function effectiveVersionBatches(input: { meta: VersionMeta; history: Specs.ChangeHistory | null }):
Protocol.Result<Specs.ChangeBatch[]> {
  const { lifecycle } = input.meta;
  if (lifecycle?.protocol !== "spec-lifecycle/2") return failure("CONFIRMATION_REQUIRED", "Current version has no accepted batch identity");
  const checked = validateLifecycleAgainstHistory(lifecycle, input.history);
  if (!checked.ok) return checked;
  const committed = new Set(lifecycle.committedBatchIds);
  const invalidated = new Set(lifecycle.invalidatedBatchIds);
  return success((input.history?.batches ?? []).filter(batch => committed.has(batch.id) && !invalidated.has(batch.id)));
}

function lockedTouchedIds(
  lifecycle: Lifecycle,
  history: Specs.ChangeHistory | null,
  snapshot: Pick<Specs.Snapshot, "retiring" | "migration"> & { chunks: readonly Specs.NodeFact[] },
  layer: Protocol.Layer,
  confirmations?: readonly LayerConfirmationRecord[],
): Set<Protocol.ChunkId> {
  const committed = new Set(lifecycle.committedBatchIds);
  const invalidated = new Set(lifecycle.invalidatedBatchIds);
  const currentLayers = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk.layer]));
  const historicalLayers = new Map<Protocol.ChunkId, Set<Protocol.Layer>>();
  const remember = (node: { id: Protocol.ChunkId; layer: Protocol.Layer }): void => {
    if (currentLayers.has(node.id)) return;
    const layers = historicalLayers.get(node.id) ?? new Set<Protocol.Layer>();
    layers.add(node.layer);
    historicalLayers.set(node.id, layers);
  };
  snapshot.migration?.sourceChunks.forEach(remember);
  snapshot.retiring.forEach((slice) => slice.chunks.forEach(remember));
  for (const batch of history?.batches ?? []) batch.changes.graph.nodes.set.forEach(remember);
  const actualLayer = (id: Protocol.ChunkId): Protocol.Layer | undefined => {
    const current = currentLayers.get(id);
    if (current !== undefined) return current;
    const historical = historicalLayers.get(id);
    return historical?.size === 1 ? historical.values().next().value : undefined;
  };
  const locked = new Set<Protocol.ChunkId>();
  const priorConfirmation = confirmations?.slice().reverse().find(record => record.layer === layer);
  for (const [index, batch] of (history?.batches ?? []).entries()) {
    if (!committed.has(batch.id) || invalidated.has(batch.id)) continue;
    // A reopened layer can edit previously confirmed chunks. Its standalone
    // commits made after the last layer confirmation still lock their writes.
    if (confirmations !== undefined && !batchLocksOpenLayer(batch, index, layer, priorConfirmation?.afterIndex ?? 0)) continue;
    const managed = new Set<Protocol.ChunkId>(batch.changes.decisions.map((decision) => decision.id));
    batch.changes.graph.nodes.set.forEach((node) => managed.add(node.id));
    batch.changes.graph.nodes.remove.forEach((id) => managed.add(id));
    batch.changes.graph.artifactBindings.set.forEach((binding) => managed.add(binding.owner));
    batch.changes.graph.artifactBindings.removeOwners.forEach((id) => managed.add(id));
    batch.changes.graph.testCoverage.set.forEach((coverage) => managed.add(coverage.test));
    batch.changes.graph.testCoverage.removeTests.forEach((id) => managed.add(id));
    batch.changes.graph.interfaceExports.set.forEach((record) => managed.add(record.boundary));
    batch.changes.graph.interfaceExports.remove.forEach((record) => managed.add(record.boundary));
    batch.changes.graph.dependencyUses.set.forEach((record) => managed.add(record.consumer));
    batch.changes.graph.dependencyUses.remove.forEach((record) => managed.add(record.consumer));
    for (const id of batchTouchedIds(batch)) {
      const ownerLayer = actualLayer(id);
      // Upper-layer confirmation records downstream references as impact,
      // without freezing the downstream body's next review. Same-layer
      // standalone commits retain every touched lock, and actual managed
      // owners, upstream nodes, and uncertain historical identities stay locked.
      const downstreamReference = batchStageRank(layerOfBatch(batch)) < layerRank(layer) &&
        ownerLayer !== undefined && layerRank(ownerLayer) >= layerRank(layer) && !managed.has(id);
      if (!downstreamReference) locked.add(id);
    }
  }
  return locked;
}

function sameCoverageField(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function sameCoverageMembers(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length || new Set(left).size !== left.length ||
      new Set(right).size !== right.length) return false;
  const expected = new Set(left);
  return right.every((value) => expected.has(value));
}

function sameCoverageRuns(
  left: readonly Specs.TestCoverage["requiredRuns"][number][],
  right: readonly Specs.TestCoverage["requiredRuns"][number][],
): boolean {
  if (left.length !== right.length) return false;
  const expected = new Set(left.map((run) => canonicalJson(run)));
  return expected.size === left.length && right.every((run) => expected.has(canonicalJson(run)));
}

/** Compare only the canonical set fields of a complete TEST coverage record. */
function sameCoverageRecord(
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
interface TestInputCorrectionEffect {
  correction: NonNullable<Specs.ChangeSet["testInputCorrection"]>;
  file: Protocol.SpecFile;
  ids: Protocol.ChunkId[];
  details: Specs.Edge;
  moduleCoverage: Specs.TestCoverage;
}

function testInputCorrectionEffect(batch: Specs.ChangeBatch): TestInputCorrectionEffect | undefined {
  const { testInputCorrection: correction, decisions, graph, migration, continuation } = batch.changes;
  if (correction === undefined || batch.validation.stage !== "tdd" || !ordinaryLayerSourceBatch(batch) ||
      migration !== undefined || continuation !== undefined) return undefined;
  const first = decisions[0];
  if (first?.action !== "delete") return undefined;
  const file = first.before.file;
  const ids = decisions.map(({ id }) => id);
  const [details] = graph.remove, [moduleCoverage] = graph.testCoverage.set;
  if (!file.startsWith("tdd/") || decisions.some((decision) => decision.action !== "delete" ||
      decision.before.file !== file || decision.before.documentSha256 !== first.before.documentSha256 || decision.reason !== correction.reason) ||
      !ids.includes(correction.owner) || !ids.includes(correction.testOwner) ||
      details?.rel !== "details" || details.dst !== correction.owner || moduleCoverage?.kind !== "module" ||
      !sameCoverageMembers(graph.nodes.remove, ids) ||
      !sameCoverageMembers(graph.artifactBindings.removeOwners, [correction.owner, correction.testOwner])) return undefined;
  const expected: Specs.GraphDelta = { ...emptyProgressGraph(), nodes: { set: [], remove: graph.nodes.remove }, remove: [details],
    artifactBindings: { set: [], removeOwners: graph.artifactBindings.removeOwners },
    testCoverage: { set: [moduleCoverage], removeTests: [correction.testOwner] } };
  return sameCoverageField(graph, expected) ? { correction, file, ids, details, moduleCoverage } : undefined;
}

function preservesCorrectionModuleCoverage(
  effect: TestInputCorrectionEffect,
  prior: Specs.TestCoverage | undefined,
  next: Specs.TestCoverage,
): boolean {
  const { correction, moduleCoverage } = effect;
  return prior?.kind === "module" && prior.unitTargets.filter((id) => id === correction.testOwner).length === 1 &&
    sameCoverageRecord(moduleCoverage, next) && sameCoverageRecord(next, {
      ...prior, unitTargets: prior.unitTargets.filter((id) => id !== correction.testOwner),
    });
}

function lockedCoverageBirthAllowed(input: {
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

function lockedWriteConflict(
  batches: readonly Specs.ChangeBatch[],
  locked: ReadonlySet<Protocol.ChunkId>,
  before: { graphSchema?: Specs.Snapshot["graphSchema"]; chunks: readonly Specs.NodeFact[]; testCoverage: Specs.TestCoverage[] },
  working: { testCoverage: Specs.TestCoverage[] },
  existingAttachments: ReadonlySet<string> = new Set(),
  originCoverage: ReadonlyMap<string, Specs.TestCoverage> = new Map(),
): Protocol.ChunkId | undefined {
  const existing = new Set(before.chunks.map((chunk) => chunk.id));
  const currentNodes = new Map<Protocol.ChunkId, Specs.NodeFact>(before.chunks.map((chunk) => [
    chunk.id,
    {
      id: chunk.id,
      file: chunk.file,
      layer: chunk.layer,
      containingChunk: chunk.containingChunk,
      role: chunk.role,
    },
  ]));
  const coverage = new Map(before.testCoverage.map((entry) => [entry.test, entry] as const));
  const changedLockedCoverage = new Set<Protocol.ChunkId>();
  for (const batch of batches) {
    const direct: Protocol.ChunkId[] = [];
    const add = (id: Protocol.ChunkId): void => { direct.push(id); };
    const newNodes = new Map<Protocol.ChunkId, Specs.NodeFact>();
    for (const node of batch.changes.graph.nodes.set) {
      if (!existing.has(node.id)) newNodes.set(node.id, node);
    }
    batch.changes.decisions.forEach((decision) => add(decision.id));
    batch.changes.graph.nodes.set.forEach((node) => add(node.id));
    batch.changes.graph.nodes.remove.forEach(add);
    batch.changes.graph.artifactBindings.set.forEach((binding) => add(binding.owner));
    batch.changes.graph.artifactBindings.removeOwners.forEach(add);
    const candidateCorrection = before.graphSchema === "ait-specgraph/2" ? testInputCorrectionEffect(batch) : undefined;
    const parent = candidateCorrection === undefined ? undefined : currentNodes.get(candidateCorrection.details.src);
    const moduleTest = candidateCorrection === undefined ? undefined : currentNodes.get(candidateCorrection.moduleCoverage.test);
    const correction = candidateCorrection !== undefined && parent?.layer === "fsd" && parent.role === "responsibility" &&
      moduleTest?.layer === "fsd" && moduleTest.role === "test" && moduleTest.file === parent.file &&
      moduleTest.containingChunk === parent.containingChunk &&
      candidateCorrection.ids.every((id) => currentNodes.get(id)?.file === candidateCorrection.file) &&
      preservesCorrectionModuleCoverage(candidateCorrection, coverage.get(moduleTest.id), candidateCorrection.moduleCoverage)
      ? candidateCorrection : undefined;
    for (const nextCoverage of batch.changes.graph.testCoverage.set) {
      const original = originCoverage.get(batch.id);
      const originRefinement = original !== undefined && sameCoverageField(original, nextCoverage);
      const correctionReduction = correction !== undefined && nextCoverage === correction.moduleCoverage;
      if (locked.has(nextCoverage.test) || correctionReduction) {
        if (!originRefinement && !correctionReduction && !lockedCoverageBirthAllowed({
          batch,
          coverage: nextCoverage,
          previous: coverage.get(nextCoverage.test),
          graphSchema: before.graphSchema,
          locked,
          existing,
          currentNodes,
          newNodes,
        })) return nextCoverage.test;
        changedLockedCoverage.add(nextCoverage.test);
      }
      // This one independently verified origin append has already matched the
      // actual canonical candidate by member/run sets. Keep that exact owner
      // record for the final check instead of rejecting legal caller ordering.
      coverage.set(nextCoverage.test, originRefinement
        ? working.testCoverage.find((record) => record.test === nextCoverage.test) ?? nextCoverage
        : nextCoverage);
    }
    batch.changes.graph.testCoverage.removeTests.forEach(add);
    batch.changes.graph.interfaceExports.set.forEach((record) => add(record.boundary));
    batch.changes.graph.interfaceExports.remove.forEach((record) => add(record.boundary));
    batch.changes.graph.dependencyUses.set.forEach((record) => add(record.consumer));
    batch.changes.graph.dependencyUses.remove.forEach((record) => add(record.consumer));
    for (const edge of batch.changes.graph.remove) {
      if (locked.has(edge.src) && edge !== correction?.details) return edge.src;
      if (locked.has(edge.dst)) return edge.dst;
    }
    for (const edge of batch.changes.graph.add) {
      const lockedSource = locked.has(edge.src);
      const lockedTarget = locked.has(edge.dst);
      if (!lockedSource && !lockedTarget) continue;
      const structuralBirth =
        (edge.rel === "derives" || edge.rel === "decomposes" || edge.rel === "details") &&
        lockedSource && !lockedTarget && existing.has(edge.src) && newNodes.has(edge.dst);
      if (!structuralBirth && !existingAttachments.has(attachmentKey(edge))) return lockedSource ? edge.src : edge.dst;
    }
    const directConflict = direct.find((id) => locked.has(id));
    if (directConflict !== undefined) return directConflict;
    for (const removed of batch.changes.graph.testCoverage.removeTests) {
      coverage.delete(removed);
    }
    for (const removed of batch.changes.graph.nodes.remove) {
      existing.delete(removed);
      currentNodes.delete(removed);
    }
    for (const node of batch.changes.graph.nodes.set) {
      existing.add(node.id);
      currentNodes.set(node.id, node);
    }
  }
  const workingCoverage = new Map(working.testCoverage.map((entry) => [entry.test, entry] as const));
  return [...changedLockedCoverage].find((id) =>
    !sameCoverageRecord(coverage.get(id), workingCoverage.get(id)));
}

function attachmentKey(edge: Specs.Edge): string {
  return `${edge.rel}\0${edge.src}\0${edge.dst}`;
}

function sameChunkBefore(snapshot: Specs.Snapshot, decision: Exclude<Specs.Decision, { action: "add" }>): boolean {
  const chunk = snapshot.chunks.find((item) => item.id === decision.id);
  const document = snapshot.documents.find((item) => item.file === decision.before.file);
  const range = document?.chunks.find((item) => item.id === decision.id);
  return chunk !== undefined && document !== undefined && range !== undefined &&
    chunk.file === document.file && document.sha256 === decision.before.documentSha256 &&
    canonicalJson(range) === canonicalJson(decision.before.range) && chunk.source.sha256 === range.sha256;
}

function upperFileProjection(snapshot: Specs.Snapshot, file: Protocol.SpecFile): unknown {
  const chunks = snapshot.chunks.filter((item) => item.file === file).sort((a, b) => compareStr(a.id, b.id));
  const ids = new Set(chunks.map((item) => item.id));
  return {
    document: snapshot.documents.find((item) => item.file === file) ?? null,
    chunks,
    edges: snapshot.edges.filter((edge) => ids.has(edge.src) && ids.has(edge.dst))
      .sort((a, b) => compareStr(attachmentKey(a), attachmentKey(b))),
    interfaceExports: snapshot.interfaceExports.filter((item) => ids.has(item.boundary))
      .sort((a, b) => compareStr(`${a.boundary}\0${a.symbol}`, `${b.boundary}\0${b.symbol}`)),
    dependencyUses: snapshot.dependencyUses.filter((item) => ids.has(item.consumer))
      .sort((a, b) => compareStr(`${a.consumer}\0${a.provider}`, `${b.consumer}\0${b.provider}`)),
  };
}

function indexedUpperFileProjection(view: IndexedView, file: Protocol.SpecFile): unknown {
  const project = (left: string, right: string) => compareStr(left, right);
  const chunks = view.index.chunks.filter(chunk => chunk.file === file).sort((a, b) => project(a.id, b.id));
  const ids = new Set(chunks.map(chunk => chunk.id));
  return { chunks, document: view.index.documents.find(doc => doc.file === file) ?? null,
    nodes: view.graph.nodes.filter(node => ids.has(node.id)).sort((a, b) => project(a.id, b.id)),
    edges: view.graph.edges.filter(edge => ids.has(edge.src) && ids.has(edge.dst))
      .sort((a, b) => project(attachmentKey(a), attachmentKey(b))),
    interfaceExports: view.graph.interfaceExports.filter(item => ids.has(item.boundary)),
    dependencyUses: view.graph.dependencyUses.filter(item => ids.has(item.consumer)),
  };
}

async function confirmedExistingAttachments(input: {
  request: PrepareVersionProgressInput | IndexedVersionProgressInput; meta: VersionMeta;
  batches: readonly Specs.ChangeBatch[]; locked: ReadonlySet<Protocol.ChunkId>; retainedUpper: ReadonlySet<Protocol.SpecFile>;
}): Protocol.AsyncResult<ReadonlySet<string>> {
  const allowed = new Set<string>();
  const request = input.request, batch = input.batches[0];
  const upper: Protocol.Layer | undefined = request.layer === "fsd" ? "prd" : request.layer === "tdd" ? "fsd" : undefined;
  if (upper === undefined || request.commit !== "none" || input.batches.length !== 1 || batch === undefined ||
      batch.validation.stage !== request.layer || batch.changes.continuation !== undefined || batch.changes.migration !== undefined) return success(allowed);
  const before = request.before, working = request.working;
  const prior = "semantic" in before ? { ...before.semantic, nodes: before.semantic.chunks } : before.graph;
  const next = "semantic" in working ? { ...working.semantic, nodes: working.semantic.chunks } : working.graph;
  const nodes = new Map(prior.nodes.map(chunk => [chunk.id, chunk]));
  const scopedIndex = "index" in before ? new Map(before.index.chunks.map(chunk => [chunk.id, chunk])) : null;
  const scopedDocuments = "index" in before ? new Map(before.index.documents.map(doc => [doc.file, doc.sha256])) : null;
  const decisions = new Map(batch.changes.decisions.map((decision) => [decision.id, decision]));
  if (decisions.size !== batch.changes.decisions.length) return success(allowed);
  const files = new Set<string>();
  for (const decision of batch.changes.decisions) {
    if (decision.action === "add") {
      files.add(decision.placement.file);
      continue;
    }
    const node = nodes.get(decision.id);
    if (node === undefined || node.layer !== request.layer || !("semantic" in before ? sameChunkBefore(before.semantic, decision) :
        scopedDocuments?.get(decision.before.file) === decision.before.documentSha256 &&
        scopedIndex?.get(decision.id)?.file === decision.before.file &&
        canonicalJson(scopedIndex?.get(decision.id)?.range) === canonicalJson(decision.before.range))) return success(allowed);
    files.add(decision.before.file);
    if (decision.action === "modify" && decision.placement !== undefined) files.add(decision.placement.file);
  }
  const candidates = batch.changes.graph.add.filter((edge) => {
    const source = nodes.get(edge.src), target = nodes.get(edge.dst);
    return input.locked.has(edge.src) && !input.locked.has(edge.dst) && source?.layer === upper &&
      target?.layer === request.layer &&
      ((upper === "prd" && edge.rel === "derives") || (upper === "fsd" && edge.rel === "details"));
  });
  if (candidates.length === 0) return success(allowed);
  for (const edge of candidates) files.add(nodes.get(edge.dst)!.file);
  if (files.size !== 1) return success(allowed);
  const file = [...files][0]!;
  const oldChunks = prior.nodes.filter((chunk) => chunk.file === file);
  if (oldChunks.length === 0 || oldChunks.some((chunk) => chunk.layer !== request.layer)) return success(allowed);
  for (const node of batch.changes.graph.nodes.set) if (node.file !== file || node.layer !== request.layer) return success(allowed);
  for (const id of batch.changes.graph.nodes.remove) if (nodes.get(id)?.file !== file) return success(allowed);
  const lifecycle = input.meta.lifecycle;
  if (lifecycle === undefined) return success(allowed);
  const confirmedBatch = confirmBatches(lifecycle, request.before.history, upper).length > 0;
  for (const edge of candidates) {
    const upperFile = nodes.get(edge.src)!.file;
    if (!confirmedBatch && !input.retainedUpper.has(upperFile)) continue;
    const identity = (source: Specs.MutationSnapshot | IndexedView) => "semantic" in source
      ? upperFileProjection(source.semantic, upperFile) : indexedUpperFileProjection(source, upperFile);
    if (canonicalJson(identity(before)) !== canonicalJson(identity(working))) continue;
    const ids = new Set(prior.nodes.filter((chunk) => chunk.file === upperFile).map((chunk) => chunk.id));
    const coverage = (snapshot: { testCoverage: Specs.TestCoverage[] }) => snapshot.testCoverage.filter((item) => ids.has(item.test)).sort((a,b) => compareStr(a.test,b.test));
    if (canonicalJson(coverage(prior)) === canonicalJson(coverage(next))) allowed.add(attachmentKey(edge));
  }
  return success(allowed);
}
async function confirmedOriginCoverage(input: {
  request: PrepareVersionProgressInput; meta: VersionMeta;
  batches: readonly Specs.ChangeBatch[]; locked: ReadonlySet<Protocol.ChunkId>; retainedUpper: ReadonlySet<Protocol.SpecFile>;
}): Protocol.AsyncResult<ReadonlyMap<string, Specs.TestCoverage>> {
  const allowed = new Map<string, Specs.TestCoverage>();
  const request = input.request, batch = input.batches[0];
  if (request.layer !== "tdd" || request.commit !== "none" || input.batches.length !== 1 || batch === undefined ||
      batch.validation.stage !== "tdd" || batch.changes.migration !== undefined || request.before.semantic.migration !== undefined ||
      request.working.semantic.migration !== undefined) return success(allowed);
  const changes = batch.changes, selection = changes.continuation;
  if (selection === undefined || !["retain", "modify"].includes(selection.action)) return success(allowed);
  const before = request.before.semantic, working = request.working.semantic;
  const origins = before.continuation?.origins.filter((origin) => origin.id === selection.originId) ?? [];
  const origin = origins[0];
  if (origins.length !== 1 || origin === undefined || origin.layer !== "tdd" ||
      before.chunks.some((chunk) => chunk.file === origin.file) || before.documents.some((document) => document.file === origin.file)) return success(allowed);
  const slices = before.retiring.filter((slice) => slice.id === origin.sourceSliceId), slice = slices[0];
  if (slices.length !== 1 || slice === undefined || slice.sourceRevision !== origin.sourceRevision) return success(allowed);
  const documents = slice.documents.filter((document) => document.file === origin.file), document = documents[0];
  const chunks = slice.chunks.filter((chunk) => chunk.file === origin.file);
  const roots = chunks.filter((chunk) => chunk.role === "root" && chunk.containingChunk === null), root = roots[0];
  const tests = chunks.filter((chunk) => chunk.role === "test" && chunk.containingChunk === origin.root), test = tests[0];
  const sourceIds = new Set(chunks.map((chunk) => chunk.id));
  const bindings = slice.artifacts.filter((binding) => binding.tdd === origin.file && binding.owner === origin.root), binding = bindings[0];
  if (documents.length !== 1 || document === undefined || document.sha256 !== origin.documentSha256 ||
      sha256Bytes(Buffer.from(document.content, "utf8")) !== document.sha256 || !sameVersionRef(document.version, origin.sourceVersion) ||
      roots.length !== 1 || root?.id !== origin.root || tests.length !== 1 || test === undefined ||
      bindings.length !== 1 || binding === undefined || sourceIds.size !== chunks.length ||
      document.chunks.length !== chunks.length || chunks.some((chunk) => chunk.layer !== "tdd" || input.locked.has(chunk.id) ||
        before.chunks.some((current) => current.id === chunk.id)) || changes.decisions.length !== chunks.length) return success(allowed);
  const decisions = new Map(changes.decisions.map((decision) => [decision.id, decision]));
  if (decisions.size !== chunks.length) return success(allowed);
  for (const chunk of chunks) {
    const decision = decisions.get(chunk.id), ranges = document.chunks.filter((range) => range.id === chunk.id), range = ranges[0];
    if (decision === undefined || decision.action === "add" || decision.action === "delete" ||
        selection.action === "retain" && decision.action !== "keep" ||
        decision.action === "modify" && decision.placement !== undefined ||
        ranges.length !== 1 || range === undefined || decision.before.file !== origin.file ||
        decision.before.documentSha256 !== document.sha256 || !sameCoverageField(decision.before.range, range) ||
        chunk.source.sha256 !== range.sha256 || sha256Bytes(Buffer.from(chunk.content, "utf8")) !== range.sha256) return success(allowed);
    const current = working.chunks.find((item) => item.id === chunk.id);
    if (current === undefined || current.content !== (decision.action === "keep" ? chunk.content :
      (decision as Extract<Specs.Decision, { action: "modify" }>).content)) return success(allowed);
  }
  const graph = changes.graph;
  const facts = chunks.map((chunk): Specs.NodeFact => ({ id: chunk.id, file: chunk.file, layer: chunk.layer,
    containingChunk: chunk.containingChunk, role: chunk.role })).sort((a, b) => compareStr(a.id, b.id));
  if (!sameCoverageField([...graph.nodes.set].sort((a, b) => compareStr(a.id, b.id)), facts) ||
      graph.nodes.remove.length !== 0 || graph.add.length !== 1 || graph.remove.length !== 0 ||
      graph.artifactBindings.set.length !== 1 || !sameCoverageField(graph.artifactBindings.set[0], binding) ||
      graph.artifactBindings.removeOwners.length !== 0 || graph.testCoverage.set.length !== 2 ||
      graph.testCoverage.removeTests.length !== 0 || graph.interfaceExports.set.length !== 0 || graph.interfaceExports.remove.length !== 0 ||
      graph.dependencyUses.set.length !== 0 || graph.dependencyUses.remove.length !== 0) return success(allowed);
  const edge = graph.add[0], parent = before.chunks.find((chunk) => chunk.id === edge?.src);
  const sourceParents = slice.edges.filter((item) => item.rel === "details" && item.dst === origin.root);
  if (edge?.rel !== "details" || edge.dst !== origin.root || parent?.layer !== "fsd" || parent.role !== "test" ||
      !input.locked.has(parent.id) || sourceParents.length !== 1 || sourceParents[0]!.src === parent.id ||
      before.chunks.filter((chunk) => chunk.file === parent.file && chunk.layer === "fsd" && chunk.role === "test").length !== 1) return success(allowed);
  const oldRecords = before.testCoverage.filter((coverage) => coverage.test === parent.id), previous = oldRecords[0];
  const modules = graph.testCoverage.set.filter((coverage) => coverage.test === parent.id), module = modules[0];
  const units = graph.testCoverage.set.filter((coverage) => coverage.test === test.id), unit = units[0];
  if (oldRecords.length !== 1 || previous?.kind !== "module" || modules.length !== 1 || module?.kind !== "module" ||
      units.length !== 1 || unit?.kind !== "unit" || previous.testTdds.includes(origin.file) ||
      !sameCoverageMembers(module.subjects, previous.subjects) || !sameCoverageMembers(module.childTests, previous.childTests) ||
      !sameCoverageMembers(module.unitTargets, previous.unitTargets) ||
      !sameCoverageMembers(module.testTdds, [...previous.testTdds, origin.file]) ||
      !sameCoverageMembers(unit.subjects, [origin.root]) || unit.childTests.length !== 0 || unit.unitTargets.length !== 0 ||
      unit.requiredRuns.length === 0) return success(allowed);
  const oldRuns = new Set(previous.requiredRuns.map((run) => canonicalJson(run)));
  const newRuns = module.requiredRuns.filter((run) => !oldRuns.has(canonicalJson(run)));
  const addedRuns = [...unit.requiredRuns, ...newRuns];
  const occupied = new Set(before.testCoverage.flatMap((coverage) => coverage.requiredRuns.map((run) => run.id)));
  if (newRuns.length === 0 || previous.requiredRuns.some((run) => !module.requiredRuns.some((item) => sameCoverageField(item, run))) ||
      newRuns.some((run) => run.testTdd !== origin.file || run.scenario !== test.id) ||
      new Set(module.requiredRuns.map((run) => run.id)).size !== module.requiredRuns.length ||
      new Set(addedRuns.map((run) => run.id)).size !== addedRuns.length || addedRuns.some((run) => occupied.has(run.id))) return success(allowed);
  const byId = <T extends { id: string }>(items: readonly T[]): T[] => [...items].sort((a, b) => compareStr(a.id, b.id));
  const byFile = <T extends { file: string }>(items: readonly T[]): T[] => [...items].sort((a, b) => compareStr(a.file, b.file));
  const sameCoverage = (left: Specs.TestCoverage | undefined, right: Specs.TestCoverage): boolean => left !== undefined &&
    left.test === right.test && left.kind === right.kind && sameCoverageMembers(left.subjects, right.subjects) &&
    sameCoverageMembers(left.testTdds, right.testTdds) && sameCoverageMembers(left.childTests, right.childTests) &&
    sameCoverageMembers(left.unitTargets, right.unitTargets) && sameCoverageRuns(left.requiredRuns, right.requiredRuns);
  const edgeKey = (item: Specs.Edge): string => canonicalJson(item);
  const edges = (items: readonly Specs.Edge[]): Specs.Edge[] => [...items].sort((a, b) => compareStr(edgeKey(a), edgeKey(b)));
  const afterDocument = working.documents.filter((item) => item.file === origin.file);
  const afterFacts = working.chunks.filter((chunk) => sourceIds.has(chunk.id)).map((chunk): Specs.NodeFact => ({ id: chunk.id,
    file: chunk.file, layer: chunk.layer, containingChunk: chunk.containingChunk, role: chunk.role }));
  if (afterDocument.length !== 1 || !sameCoverageField(afterDocument[0]!.chunks.map((range) => range.id), document.chunks.map((range) => range.id)) ||
      !sameCoverageField(byId(afterFacts), facts) ||
      !sameCoverageField(byId(working.chunks.filter((chunk) => !sourceIds.has(chunk.id))), byId(before.chunks)) ||
      !sameCoverageField(byFile(working.documents.filter((item) => item.file !== origin.file)), byFile(before.documents)) ||
      !sameCoverageField(edges(working.edges), edges([...before.edges, edge])) ||
      !sameCoverageField(working.artifacts.filter((item) => item.owner !== origin.root), before.artifacts) ||
      !sameCoverageField(working.artifacts.filter((item) => item.owner === origin.root), [binding]) ||
      !sameCoverageField(working.testCoverage.filter((coverage) => coverage.test !== parent.id && coverage.test !== test.id),
        before.testCoverage.filter((coverage) => coverage.test !== parent.id)) ||
      !sameCoverage(working.testCoverage.find((coverage) => coverage.test === parent.id), module) ||
      !sameCoverage(working.testCoverage.find((coverage) => coverage.test === test.id), unit) ||
      !sameCoverageField(working.interfaceExports, before.interfaceExports) || !sameCoverageField(working.dependencyUses, before.dependencyUses) ||
      !sameCoverageField(working.retiring, before.retiring) ||
      !sameCoverageField(working.continuation?.origins ?? [], before.continuation!.origins.filter((item) => item.id !== origin.id)) ||
      !sameCoverageField(working.continuation?.resolutions ?? [], before.continuation!.resolutions.filter((item) => item.originId !== origin.id))) return success(allowed);
  // The existing Specs unit-coverage contract owns legal test TDD mappings and
  // scenario semantics. Recheck its actual report instead of fixing them to a
  // particular test fixture while authorizing this upper-module append.
  const report = validateSpec({ snapshot: working, validation: batch.validation });
  if (!report.ok) return report;
  if (!report.data.passed || report.data.fingerprint !== batch.reportFingerprint) return success(allowed);
  const lifecycle = input.meta.lifecycle;
  if (lifecycle !== undefined && (confirmBatches(lifecycle, request.before.history, "fsd").length > 0 || input.retainedUpper.has(parent.file)) &&
      sameCoverageField(upperFileProjection(before, parent.file), upperFileProjection(working, parent.file))) allowed.set(batch.id, module);
  return success(allowed);
}
function currentContinuation(snapshot: Pick<Specs.Snapshot, "continuation">): {
  pending: Specs.ContinuationOrigin[];
  selected: { source: Specs.SelectedRetirementSource; file: Protocol.SpecFile }[];
} {
  const origins = new Map(snapshot.continuation?.origins.map((origin) => [origin.id, origin]) ?? []);
  const resolved = new Set<string>();
  const selected = (snapshot.continuation?.resolutions ?? []).map((resolution) => {
    const origin = origins.get(resolution.originId)!;
    resolved.add(origin.id);
    return { file: origin.file, source: SpecsSelectedRetirementSourceSchema.parse({
      originId: origin.id, decisionSha256: resolution.decisionSha256,
      bindingSha256: resolution.retirement.bindingSha256,
      sourceSliceId: origin.sourceSliceId, sourceVersion: origin.sourceVersion,
      sourceRevision: origin.sourceRevision, documentSha256: origin.documentSha256,
      tddRoot: resolution.retirement.tddRoot, target: resolution.retirement.target,
    }) };
  });
  return { pending: [...origins.values()].filter((origin) => !resolved.has(origin.id)), selected };
}

function continuationPhaseGate(snapshot: Pick<Specs.Snapshot, "continuation">, layer: Protocol.Layer | "final"): Protocol.Result<null> {
  const pending = currentContinuation(snapshot).pending.filter((origin) => layer === "final" || layer === "tdd" || layer === "fsd" && origin.layer === "fsd");
  return pending.length === 0 ? success(null) : failure("IMPACT_UNRESOLVED", `${layer} confirmation has unresolved original specification files`, {
    issues: pending.map((origin) => ({ code: "SPEC_PENDING", severity: "block", file: origin.file, chunk: origin.root,
      field: "continuation.origins", message: `Original ${origin.layer} file ${origin.file} requires an explicit continuation decision (${origin.id}).` })),
  });
}

function confirmBatches(
  lifecycle: Lifecycle,
  history: Specs.ChangeHistory | null,
  layer: Protocol.Layer,
): Specs.ChangeBatch[] {
  const committed = new Set(lifecycle.committedBatchIds);
  const invalidated = new Set(lifecycle.invalidatedBatchIds);
  return (history?.batches ?? []).filter((batch) =>
    stageMatchesLayer(batch, layer) && committed.has(batch.id) && !invalidated.has(batch.id));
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

function retainedLayerFiles(state: LayerWorkingState, snapshot: Specs.Snapshot, layer: Protocol.Layer,
  newlyAccepted: ReadonlySet<string> = new Set(), includeOldSelections = false, checkFsdTargets = false): LayerAcceptedFile[] {
  if (state.originalRequest === null) return [];
  const liveFiles = new Set(snapshot.chunks.filter(chunk => chunk.layer === layer).map(chunk => chunk.file));
  const documents = new Set(snapshot.documents.map(document => document.file));
  const invalidated = new Set((state.confirmations ?? []).filter(record => record.invalidated).map(record => record.id));
  return state.acceptedFiles.filter(entry => entry.layer === layer &&
    (checkFsdTargets || !entry.confirmationIds?.some(id => invalidated.has(id))) &&
    (entry.retainedEpoch === state.epochs[layer] || entry.batchId !== null && newlyAccepted.has(entry.batchId) ||
      includeOldSelections && entry.batchId === null) &&
    liveFiles.has(entry.file) && documents.has(entry.file) &&
    (layer === "fsd" && includeOldSelections || entry.designFingerprint === layerFileDesignFingerprint(snapshot, entry.file)));
}

function sameAcceptedIdentity(saved: Specs.NodeFact | undefined, live: Specs.NodeFact | undefined): boolean {
  return live !== undefined && saved?.file === live.file && saved.layer === live.layer && saved.role === live.role &&
    saved.containingChunk === live.containingChunk;
}

function sameAcceptedChunk(id: Protocol.ChunkId, source: Specs.Snapshot, current: Specs.Snapshot): boolean {
  const saved = source.chunks.find(chunk => chunk.id === id);
  const live = current.chunks.find(chunk => chunk.id === id);
  return sameAcceptedIdentity(saved, live) && saved?.source.sha256 === live?.source.sha256;
}

/** Locate the owners that can supply the accepted design's consumed contracts. */
function consumedContractOrigins(snapshot: Specs.Snapshot, owners: ReadonlySet<Protocol.ChunkId>): ReadonlySet<Protocol.ChunkId> {
  const dependsOn = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  for (const { rel, src, dst } of snapshot.edges) if (rel === "depends_on") {
    const providers = dependsOn.get(src) ?? new Set<Protocol.ChunkId>();
    providers.add(dst);
    dependsOn.set(src, providers);
  }
  const uses = new Map<Protocol.ChunkId, Specs.Snapshot["dependencyUses"]>();
  for (const use of snapshot.dependencyUses) {
    if (!dependsOn.get(use.boundaryConsumer)?.has(use.boundaryProvider)) continue;
    const entries = uses.get(use.consumer) ?? [];
    entries.push(use);
    uses.set(use.consumer, entries);
  }
  const publications = new Map<Protocol.ChunkId, Specs.Snapshot["interfaceExports"]>();
  for (const row of snapshot.interfaceExports) {
    const entries = publications.get(row.boundary) ?? [];
    entries.push(row);
    publications.set(row.boundary, entries);
  }
  const selected = new Set(owners);
  for (const id of selected) {
    for (const provider of dependsOn.get(id) ?? []) selected.add(provider);
    for (const { provider, boundaryProvider } of uses.get(id) ?? []) {
      selected.add(provider);
      selected.add(boundaryProvider);
      for (const { definition, implementation } of publications.get(boundaryProvider) ?? []) {
        // A consumed signature may refer to declarations owned by another
        // responsibility at this publication boundary.
        selected.add(definition);
        selected.add(implementation);
      }
    }
  }
  return selected;
}

function sameTddInputs(entry: LayerAcceptedFile, source: Specs.Snapshot, current: Specs.Snapshot): boolean {
  const members = current.chunks.filter(chunk => chunk.file === entry.file);
  const root = members.find(chunk => chunk.role === "root");
  const details = current.edges.find(edge => edge.rel === "details" && edge.dst === root?.id);
  if (details === undefined) return false;
  // The file fingerprint binds the details edge. Verify the real parent
  // responsibilities without comparing unrelated text from their files.
  const nodes = new Map(current.chunks.map(chunk => [chunk.id, chunk]));
  const parents = new Map(current.edges.filter(edge => edge.rel === "decomposes").map(edge => [edge.dst, edge.src]));
  const owners = new Set<Protocol.ChunkId>();
  const parentsSeen = new Set<Protocol.ChunkId>();
  let next: Protocol.ChunkId | undefined = details.src;
  while (next !== undefined) {
    const parent = nodes.get(next);
    if (parent?.layer !== "fsd" || parent.role !== "responsibility" || parent.containingChunk === null ||
        parentsSeen.has(next) || !sameAcceptedChunk(next, source, current)) return false;
    parentsSeen.add(next);
    owners.add(next);
    owners.add(parent.containingChunk);
    next = parents.get(parent.containingChunk);
  }
  if (source.graphSchema !== current.graphSchema) return false;
  const targets = new Map<Protocol.ChunkId, { owners: Set<Protocol.ChunkId>; origins?: ReadonlySet<Protocol.ChunkId> }>();
  const memberIds = new Set(members.map(({ id }) => id));
  for (const { source: id, target } of entry.confirmationSources ?? []) {
    if (target === undefined || !memberIds.has(target)) return false;
    let selection = targets.get(target);
    if (selection === undefined) {
      const relevant = new Set([...owners, target]);
      for (const member of members) if (member.containingChunk === target && member.role === "responsibility") {
        relevant.add(member.id);
      }
      if (!sameConsumedContracts(source, current, relevant)) return false;
      selection = { owners: relevant };
      targets.set(target, selection);
    }
    if (sameAcceptedChunk(id, source, current)) continue;
    const old = source.chunks.find(chunk => chunk.id === id);
    if (selection.owners.has(id) || old?.layer !== "fsd" || !sameAcceptedIdentity(old, nodes.get(id))) return false;
    selection.origins ??= consumedContractOrigins(source, selection.owners);
    if (!selection.origins.has(id)) return false;
  }
  // Historical decisions without exact target identities still require the
  // whole ordinary file's source when they are eligible for this check.
  return targets.size > 0 || sameConsumedContracts(source, current, new Set([...owners, ...memberIds]));
}

function sameFsdParentSources(entry: LayerAcceptedFile, source: Specs.Snapshot, current: Specs.Snapshot): boolean {
  if (source.graphSchema !== current.graphSchema) return false;
  const targets = new Set(current.chunks.filter(({ file }) => file === entry.file).map(({ id }) => id));
  const parentEdges = ({ edges }: Specs.Snapshot) => edges.filter(({ src, dst, rel }) =>
    (rel === "decomposes" || rel === "derives") && targets.has(dst) && !targets.has(src));
  const parents = parentEdges(current);
  if (parents.length === 0 || canonicalJson(parents) !== canonicalJson(parentEdges(source))) return false;
  const parentIds = new Set(parents.map(({ src }) => src));
  const roots = new Set(parents.filter(({ rel }) => rel === "derives").map(({ src }) => src));
  const requirements = new Set(current.chunks.filter(({ id, layer }) => layer === "prd" && roots.has(id)).map(({ file }) => file));
  for (const { id, file } of current.chunks) if (requirements.has(file)) parentIds.add(id);
  const saved = new Map(source.chunks.filter(({ id }) => parentIds.has(id)).map(chunk => [chunk.id, chunk]));
  const observed = current.chunks.filter(({ id }) => parentIds.has(id));
  if (observed.length !== parentIds.size || !observed.every(({ id, file, source }) => {
    const prior = saved.get(id);
    return prior?.file === file && prior.source.sha256 === source.sha256;
  })) return false;
  if (current.graphSchema === "ait-specgraph/2" && current.migration === undefined) {
    return sameConsumedContracts(source, current, new Set([...targets, ...parentIds]));
  }
  const consumes = (id: Protocol.ChunkId) => targets.has(id) || parentIds.has(id);
  const dependencies = (snapshot: Specs.Snapshot) => ({
    edges: snapshot.edges.filter(({ rel, src }) => rel === "depends_on" && consumes(src)),
    uses: snapshot.dependencyUses.filter(({ consumer }) => consumes(consumer)),
  });
  const accepted = dependencies(source), active = dependencies(current);
  if (canonicalJson(accepted) !== canonicalJson(active)) return false;
  const symbols = new Set(accepted.uses.flatMap(({ boundaryProvider, symbols }) =>
    symbols.map(symbol => canonicalJson([boundaryProvider, symbol]))));
  const provided = (snapshot: Specs.Snapshot) => snapshot.interfaceExports.filter(({ boundary, symbol }) =>
    symbols.has(canonicalJson([boundary, symbol])));
  return canonicalJson(provided(source)) === canonicalJson(provided(current));
}

/** null covers the whole file; otherwise only these exact targets have current proof. */
function fsdAcceptedTargets(input: { state: LayerWorkingState; entry: LayerAcceptedFile; source: Specs.Snapshot;
  current: Specs.Snapshot; batches: readonly Specs.ChangeBatch[]; effective: ReadonlySet<string> }): ReadonlySet<Protocol.ChunkId> | null {
  const { state, entry, source, current, batches, effective } = input;
  const bindings = entry.confirmationSources;
  const ordinary = current.graphSchema === "ait-specgraph/2" && current.migration === undefined;
  if (bindings === undefined || bindings.some(({ target }) => target === undefined)) {
    const unchanged = ordinary && bindings === undefined ? sameFsdParentSources(entry, source, current) : containsLayerSource(current, source);
    return unchanged ? null : new Set();
  }
  const freshRetention = entry.batchId === null && entry.retainedEpoch === state.epochs.fsd && entry.source.selection?.file === entry.file;
  const unchangedParents = freshRetention || sameFsdParentSources(entry, source, current);
  if (bindings.length === 0) return unchangedParents ? null : new Set();

  const byId = new Map(batches.map((batch, position) => [batch.id, { batch, position }]));
  const confirmations = new Map((state.confirmations ?? []).map((record, position) => [record.id, { record, position }]));
  const nodes = new Map(current.chunks.map(chunk => [chunk.id, chunk]));
  const accepted = new Map(state.acceptedFiles.map(record => [record.file, record]));
  const root = current.chunks.find(({ file, role }) => file === entry.file && role === "root");
  const parentId = current.edges.find(({ rel, dst }) => rel === "decomposes" && dst === root?.id)?.src;
  const parent = parentId === undefined ? undefined : nodes.get(parentId);
  const parentFile = parent === undefined ? undefined : accepted.get(parent.file);
  const savedChunks = new Map(source.chunks.map(chunk => [chunk.id, chunk]));
  const stillObserved = (chunk: Specs.Chunk | undefined): boolean => {
    if (chunk === undefined) return false;
    const saved = savedChunks.get(chunk.id);
    return saved?.file === chunk.file && saved.source.sha256 === chunk.source.sha256;
  };
  const owns = (batch: Specs.ChangeBatch, id: Protocol.ChunkId): boolean =>
    batch.changes.decisions.some(decision => decision.id === id && decision.action !== "keep") ||
    layerGraphChanges(batch.changes.graph).some(change => change.owner === id) ||
    batch.validation.stage === "prd" && [...batch.changes.graph.add, ...batch.changes.graph.remove].some(edge => edge.rel === "derives" && edge.src === id);

  // A target may have accepted a new confirmation for the same requirement and parent.
  const latest = new Map<string, { target: Protocol.ChunkId; confirmation: number; parent: number; valid: boolean }>();
  for (const fact of bindings) {
    const { confirmationId, source: upstream, target, parentBatchId } = fact;
    if (target === undefined) continue;
    const design = nodes.get(target);
    const confirmed = confirmations.get(confirmationId);
    if (design?.file !== entry.file || design.layer !== "fsd" || confirmed?.record.layer !== "prd") return new Set();
    let prdBatch: Specs.ChangeBatch | undefined;
    for (let index = confirmed.record.changes.length - 1; index >= 0; index--) {
      const change = confirmed.record.changes[index]!;
      const batch = byId.get(change.id)?.batch;
      if (batch !== undefined && owns(batch, upstream)) {
        prdBatch = batch;
        break;
      }
    }
    const parentBatch = parentBatchId === undefined ? undefined : byId.get(parentBatchId);
    const parentEligible = parentBatchId === undefined || effective.has(parentBatchId) ||
      parentFile?.batchId === null && parentFile.retainedEpoch === state.epochs.fsd && parentFile.source.selection?.file === parentFile.file;
    const validParent = parentBatchId === undefined
      ? !ordinary || unchangedParents || (parentId === undefined || sameAcceptedChunk(parentId, source, current)) &&
        sameConsumedContracts(source, current, new Set(parentId === undefined ? [target] : [parentId, target]))
      : (parent?.layer === "fsd" && parent.role === "responsibility" &&
      parentBatch?.batch.validation.stage === "fsd" && owns(parentBatch.batch, parent.id) &&
      parentFile?.confirmationSources?.some(origin => origin.confirmationId === confirmationId &&
        origin.source === upstream && origin.target === parent.id) === true && (ordinary ?
        root !== undefined && [parent.id, target, upstream].every(id => sameAcceptedChunk(id, source, current)) &&
          source.edges.some(edge => edge.rel === "decomposes" && edge.src === parent.id && edge.dst === root.id) &&
          sameConsumedContracts(source, current, new Set([parent.id, target])) &&
          !batches.slice(parentBatch.position + 1).some(batch => batch.validation.stage === "fsd" && owns(batch, parent.id))
        : parentEligible && (freshRetention || stillObserved(parent))));
    const key = canonicalJson([target, upstream]);
    const order = { target, confirmation: confirmed.position, parent: parentBatch?.position ?? -1,
      valid: !confirmed.record.invalidated && prdBatch !== undefined && effective.has(prdBatch.id) && validParent &&
        (freshRetention || stillObserved(nodes.get(upstream))) };
    const prior = latest.get(key);
    if (prior === undefined || order.confirmation > prior.confirmation ||
        order.confirmation === prior.confirmation && order.parent > prior.parent) latest.set(key, order);
  }
  const invalid = new Set([...latest.values()].filter(({ valid }) => !valid).map(({ target }) => target));
  if (unchangedParents && invalid.size === 0) return null;
  const targets = unchangedParents
    ? current.chunks.filter(({ file }) => file === entry.file).map(({ id }) => id)
    : [...latest.values()].map(({ target }) => target);
  return new Set(targets.filter(target => !invalid.has(target)));
}

/** Compare a reopened FSD with its originally accepted coverage. TDD births
 * may have legitimately completed that coverage after the FSD was accepted. */
async function compareReopenedFsdSource(input: { project: Protocol.ProjectContext; version: Protocol.VersionId;
  state: LayerWorkingState; entry: LayerAcceptedFile; source: Specs.Snapshot; current: Specs.Snapshot;
  batches: readonly Specs.ChangeBatch[]; acceptedBatches: readonly Specs.ChangeBatch[]; effective: ReadonlySet<string> }):
Protocol.AsyncResult<ReadonlySet<Protocol.ChunkId> | null> {
  const { project, version, entry, source, current, batches, acceptedBatches } = input;
  const matches = (candidate: Specs.Snapshot): boolean =>
    entry.designFingerprint === layerFileDesignFingerprint(candidate, entry.file);
  if (matches(current)) return success(fsdAcceptedTargets(input));
  const acceptedCoverage = new Map(source.testCoverage.map(row => [row.test, row]));
  const comparableCoverage = new Map(current.testCoverage.map(row => [row.test, row]));
  const affected = new Set(current.chunks.filter(chunk => chunk.layer === "fsd" && chunk.role === "test" &&
    (chunk.file === entry.file || acceptedCoverage.has(chunk.id)) &&
    !sameCoverageRecord(comparableCoverage.get(chunk.id), acceptedCoverage.get(chunk.id))).map(chunk => chunk.id));
  if (affected.size === 0) return success(new Set());

  const anchor = path.posix.basename(entry.source.path, ".yaml");
  const position = batches.findIndex(batch => batch.id === anchor);
  const nodes = new Map(current.chunks.map(chunk => [chunk.id, chunk]));
  for (let index = batches.length - 1; index > position && affected.size > 0; index--) {
    const batch = batches[index]!;
    const edits = batch.changes.graph.testCoverage.set.filter(row => affected.has(row.test));
    if (batch.changes.graph.testCoverage.removeTests.some(test => affected.has(test)) ||
        edits.length > 0 && !stageMatchesLayer(batch, "tdd")) return success(new Set());
    if (edits.length === 0) continue;
    const change = await readSourceChange(project, version, batch.id, acceptedBatches); if (!change.ok) return change;
    if (change.data.record.base_hash !== batch.baseRevision || change.data.after.afterRevision !== batch.candidateSemanticRevision) {
      return failure("SOURCE_INVALID", "Coverage change differs from its accepted history", { file: change.data.record.target });
    }
    const born = new Set(batch.changes.decisions.filter(item => item.action === "add").map(item => item.id));
    const currentNodes = new Map([...nodes].filter(([id]) => !born.has(id)));
    const newNodes = new Map(batch.changes.graph.nodes.set.filter(node => born.has(node.id)).map(node => [node.id, node]));
    const existing = new Set(currentNodes.keys());
    for (const edit of edits) {
      const { test } = edit;
      const before = change.data.before.rows.testCoverage?.[test], after = change.data.after.rows.testCoverage?.[test];
      const old = SpecsTestCoverageSchema.nullable().safeParse(before);
      const next = SpecsTestCoverageSchema.safeParse(after);
      if (!old.success || !next.success) {
        return failure("SOURCE_INVALID", "Accepted TDD coverage has invalid saved before or after values", { chunk: test });
      }
      const prior = old.data ?? undefined;
      const correction = current.graphSchema === "ait-specgraph/2" ? testInputCorrectionEffect(batch) : undefined;
      const reduction = correction !== undefined && correction.file === change.data.record.target &&
        preservesCorrectionModuleCoverage(correction, prior, next.data);
      const birth = !reduction && lockedCoverageBirthAllowed({ batch, coverage: next.data, previous: prior,
        graphSchema: current.graphSchema, locked: affected, existing, currentNodes, newNodes }) &&
        [...newNodes.values()].some(node => node.role === "root" && node.file === change.data.record.target);
      if ((prior !== undefined && prior.test !== test) || !sameCoverageRecord(next.data, edit) ||
          !sameCoverageRecord(next.data, comparableCoverage.get(test)) || sameCoverageRecord(prior, next.data) ||
          (!reduction && !birth)) {
        return success(new Set());
      }
      if (prior === undefined) comparableCoverage.delete(test);
      else comparableCoverage.set(test, prior);
      if (sameCoverageRecord(prior, acceptedCoverage.get(test))) affected.delete(test);
    }
  }
  if (affected.size > 0) return success(new Set());
  const compared = { ...current, testCoverage: [...comparableCoverage.values()].sort((left, right) => compareStr(left.test, right.test)) };
  return success(matches(compared) ? fsdAcceptedTargets({ ...input, current: compared }) : new Set());
}

function pendingForLayer(state: LayerWorkingState, snapshot: Specs.Snapshot, layer: Protocol.Layer): Protocol.Issue[] {
  const layers = new Map<string, Protocol.Layer>();
  for (const chunk of [...(snapshot.migration?.sourceChunks ?? []), ...snapshot.retiring.flatMap(slice => slice.chunks), ...snapshot.chunks]) {
    layers.set(chunk.id, chunk.layer);
    layers.set(chunk.file, chunk.layer);
  }
  return state.pending.filter(issue => {
    if (issue.code !== "IMPACT_PENDING") return false;
    const affected = (issue.file === undefined ? undefined : layers.get(issue.file)) ??
      (issue.chunk === undefined ? undefined : layers.get(issue.chunk));
    return affected === undefined || layerRank(affected) <= layerRank(layer);
  });
}

function retainedConfirmationParent(input: Pick<PrepareVersionProgressInput, "layer" | "commit" | "expectedPhase" | "nextPhase">): Protocol.Layer | undefined {
  if (input.commit !== "pending" || input.nextPhase !== phaseForLayer(input.layer, true)) return undefined;
  if (input.layer === "fsd" && input.expectedPhase === "prd-confirm") return "prd";
  if (input.layer === "tdd" && input.expectedPhase === "fsd-confirm") return "fsd";
  return undefined;
}

function hasRetainedConfirmation(state: LayerWorkingState, layer: Protocol.Layer, parent: Protocol.Layer): boolean {
  const records = state.confirmations ?? [];
  const layers = records.map(record => record.layer);
  const previous = layers.lastIndexOf(layer), upper = layers.lastIndexOf(parent);
  // A later confirmation can have the same semantic revision after an empty analysis.
  return previous >= 0 && upper > previous && layers.indexOf(parent) < previous &&
    !records[previous]!.invalidated && !records[upper]!.invalidated &&
    state.acceptedFiles.some(entry => entry.layer === layer);
}

function transitionAllowed(input: Pick<PrepareVersionProgressInput, "layer" | "commit" | "expectedPhase" | "nextPhase">): boolean {
  const creating = phaseForLayer(input.layer, false);
  const confirmed = phaseForLayer(input.layer, true);
  if (input.commit === "none") {
    const pre: Record<Protocol.Layer, Protocol.Phase> = {
      prd: "empty",
      fsd: "prd-confirm",
      tdd: "fsd-confirm",
    };
    return input.nextPhase === creating &&
      (input.expectedPhase === creating || input.expectedPhase === pre[input.layer]);
  }
  if (input.commit === "pending") {
    return (input.expectedPhase === creating && (input.nextPhase === creating || input.nextPhase === confirmed)) ||
      retainedConfirmationParent(input) !== undefined;
  }
  return input.nextPhase === creating &&
    input.expectedPhase !== "merged" &&
    phaseRank(input.expectedPhase) >= phaseRank(creating);
}

function emptyProgressGraph(): Specs.ChangeSet["graph"] {
  return {
    nodes: { set: [], remove: [] }, add: [], remove: [],
    artifactBindings: { set: [], removeOwners: [] },
    testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] },
    dependencyUses: { set: [], remove: [] },
  };
}

/** Compare validated design values with canonical JSON equality. */
function sameCanonicalJsonValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || left === undefined) return right === null || right === undefined;
  if (right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => sameCanonicalJsonValue(value, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  return keys.length === Object.keys(rightRecord).length &&
    keys.every((key) => Object.hasOwn(rightRecord, key) && sameCanonicalJsonValue(leftRecord[key], rightRecord[key]));
}

/** TDD confirmation may settle byte-identical reuse without changing design. */
function validateReuseProgress(input: PrepareVersionProgressInput): Protocol.Result<null> {
  const confirming = input.commit === "pending" && input.layer === "tdd" && input.nextPhase === "tdd-confirm";
  const reopening = input.commit === "reopen";
  if (!confirming && !reopening) return failure("MUTATION_CONFLICT", "layer confirmation changed its working design");
  const before = input.before, working = input.working;
  const old = before.semantic.migration, next = working.semantic.migration;
  if (old === undefined || next === undefined) return failure("MUTATION_CONFLICT", "reuse bookkeeping requires migration state");
  const design = (snapshot: Specs.Snapshot): unknown => {
    const { revision: _revision, migration, ...body } = snapshot;
    if (migration === undefined) return body;
    const { artifactStates: _states, authorizedEffects: _effects, observation, ...source } = migration;
    const { revision: _observation, ...bindings } = observation;
    return { ...body, migration: { ...source, observation: bindings } };
  };
  const beforeDesign = design(before.semantic);
  const workingDesign = design(working.semantic);
  // Compare source bodies directly, preserving canonical equality for null, undefined and signed zero.
  if (!isDeepStrictEqual(beforeDesign, workingDesign) && !sameCanonicalJsonValue(beforeDesign, workingDesign))
    return failure("MUTATION_CONFLICT", "reuse bookkeeping changed specification, graph, ownership, TEST design or source bindings");
  const effect = next.authorizedEffects.at(-1);
  if (next.authorizedEffects.length !== old.authorizedEffects.length + 1 || effect === undefined ||
      canonicalJson(next.authorizedEffects.slice(0, -1)) !== canonicalJson(old.authorizedEffects) ||
      old.authorizedEffects.some((entry) => entry.mutationId === effect.mutationId) ||
      effect.kind !== (confirming ? "reuse" : "specification") ||
      effect.before !== old.observation.revision || effect.after !== next.observation.revision ||
      effect.paths.length === 0 || new Set(effect.paths).size !== effect.paths.length)
    return failure("MUTATION_CONFLICT", "reuse bookkeeping has another ordinary migration effect");
  const selected = new Set(effect.paths);
  const oldStates = new Map(old.artifactStates.map((state) => [state.sourcePath, state]));
  const newStates = new Map(next.artifactStates.map((state) => [state.sourcePath, state]));
  if (oldStates.size !== old.artifactStates.length || newStates.size !== next.artifactStates.length ||
      oldStates.size !== newStates.size || [...selected].some((file) => !oldStates.has(file)))
    return failure("MUTATION_CONFLICT", "reuse bookkeeping changed the artifact source set");
  for (const [file, state] of oldStates) {
    const after = newStates.get(file);
    if (after === undefined) return failure("MUTATION_CONFLICT", "reuse bookkeeping removed an artifact source", { file });
    if (!selected.has(file)) {
      if (canonicalJson(state) !== canonicalJson(after)) return failure("MUTATION_CONFLICT", "reuse bookkeeping changed an unselected artifact", { file });
      continue;
    }
    const source = old.artifacts.filter((entry) => entry.path === file);
    const dispositions = old.dispositions.artifacts.filter((entry) => entry.source_path === file && entry.action === "reuse");
    const disposition = dispositions[0];
    const owner = state.targetOwnerChunk ?? state.targetTddRoot;
    const binding = before.semantic.artifacts.filter((entry) => entry.target === file && entry.owner === owner);
    if (source.length !== 1 || dispositions.length !== 1 || binding.length !== 1 ||
        (disposition?.target_owner_chunk ?? disposition?.target_tdd_root) !== owner || state.action !== "reuse" ||
        state.beforeSha256 !== source[0]!.sha256 || state.currentSha256 !== source[0]!.sha256 ||
        old.expectedArtifacts.filter((entry) => entry.path === file && entry.sha256 === state.currentSha256).length !== 1)
      return failure("MIGRATION_STALE", "reuse bookkeeping lacks its byte-identical selected source and unique owner", { file });
    const expected = confirming ? { ...state, status: "verified", evidenceId: after.evidenceId }
      : { ...state, status: "pending", evidenceId: null };
    if (canonicalJson(after) !== canonicalJson(expected) || confirming && (state.status === "stale" || after.evidenceId === null) ||
        reopening && (source[0]!.owner !== null || state.status !== "verified" || state.evidenceId === null))
      return failure("MUTATION_CONFLICT", "reuse bookkeeping has an invalid verification transition", { file });
  }
  const previous = before.history?.batches ?? [], batches = working.history?.batches ?? [], batch = batches.at(-1);
  const migration: NonNullable<Specs.ChangeSet["migration"]> = {
    protocol: "spec-migration/1", chunks: [], auxiliary_files: [],
    artifacts: old.dispositions.artifacts.filter((entry) => selected.has(entry.source_path))
      .sort((left, right) => compareStr(left.source_path, right.source_path)),
  };
  const changes: Specs.ChangeSet = { decisions: [], graph: emptyProgressGraph(), ...(confirming ? { migration } : {}) };
  if (batch === undefined || batches.length !== previous.length + 1 ||
      batch.baseRevision !== before.revision || batch.candidateSemanticRevision !== working.semantic.revision ||
      batch.validation.stage !== (confirming ? "tdd" : "codegen") || batch.validation.pendingAllowed !== reopening ||
      canonicalJson(batch.validation.policy) !== canonicalJson(before.policy) || canonicalJson(batch.changes) !== canonicalJson(changes))
    return failure("MUTATION_CONFLICT", "reuse bookkeeping is not one limited ordinary change batch");
  const { id, ...batchBody } = batch;
  const hash = hashChangeBatch(batchBody); if (!hash.ok) return hash;
  if (id !== "chg-" + hash.data) return failure("SOURCE_INVALID", "reuse change ID does not match its business contents");
  const materialized = materializeSpecStorage({ before, after: working.semantic, history: working.history, profileState: before.profileState });
  if (!materialized.ok) return materialized;
  const expectedStorage = materialized.data.storage;
  // The indexed fingerprint binds physical metadata. A complete reuse proposal
  // also has to match the materialized storage keys and root membership.
  const completeStorageStructure = (storage: Specs.StorageSnapshot): unknown => ({
    protocol: storage.protocol,
    projection: storage.projection,
    deltaBase: storage.deltaBase,
    project: storage.project,
    layout: storage.layout,
    completeRoots: storage.completeRoots.map(root => canonicalJson({ ...root, filePaths: [...root.filePaths].sort(compareStr) }))
      .sort(compareStr),
    entries: storage.entries.map(({ path, key, state, ...content }) => ({ path, key, state,
      ...("bytes" in content ? { sha256: content.sha256, length: content.bytes.byteLength } : {}),
    })).sort((left, right) => compareStr(left.path, right.path)),
  });
  if (expectedStorage.fingerprint !== working.storage.fingerprint || working.storage.projection === "indexed/1" &&
      canonicalJson(completeStorageStructure(expectedStorage)) !== canonicalJson(completeStorageStructure(working.storage))) {
    return failure("MUTATION_CONFLICT", "reuse bookkeeping changed unrelated specification storage");
  }
  return success(null);
}

/** Derive the real current layer and downstream scope from existing graph facts. */
function reopenedLayerChunks(snapshot: Specs.Snapshot, layer: Protocol.Layer,
  phase: Protocol.Phase, ordinary: boolean): Protocol.Result<string[]> {
  if (ordinary) {
    return success(snapshot.chunks.filter(chunk => chunk.layer === layer || layerRank(chunk.layer) > layerRank(layer) &&
      phaseRank(phase) >= phaseRank(phaseForLayer(chunk.layer, false))).map(chunk => chunk.id).sort(compareStr));
  }
  const selected = snapshot.chunks.filter((chunk) => chunk.layer === layer);
  const decisions: Specs.Decision[] = [];
  for (const chunk of selected) {
    const document = snapshot.documents.find((entry) => entry.file === chunk.file);
    const range = document?.chunks.find((entry) => entry.id === chunk.id);
    if (document === undefined || range === undefined) return failure("SOURCE_INVALID", "reopened chunk has no complete current document source", { chunk: chunk.id });
    decisions.push({ action: "modify", id: chunk.id, content: chunk.content,
      reason: "Reopen this layer while preserving its current design and identifying the actual downstream scope.",
      before: { file: chunk.file, documentSha256: document.sha256, range } });
  }
  const impact = queryImpact({ before: snapshot, after: snapshot, changes: { decisions, graph: emptyProgressGraph() } });
  if (!impact.ok) return impact;
  const chunks = [...snapshot.chunks, ...(snapshot.migration?.sourceChunks ?? []), ...snapshot.retiring.flatMap((slice) => slice.chunks)];
  const layers = new Map(chunks.map((chunk) => [chunk.id, chunk.layer]));
  const next = new Map<string, Set<string>>();
  const add = (from: string, to: string): void => {
    if (!layers.has(to) || layerRank(layers.get(to)!) < layerRank(layer)) return;
    const targets = next.get(from) ?? new Set<string>(); targets.add(to); next.set(from, targets);
  };
  for (const chunk of chunks) if (chunk.containingChunk !== null) add(chunk.containingChunk, chunk.id);
  for (const edge of [...snapshot.edges, ...(snapshot.migration?.sourceEdges ?? []), ...snapshot.retiring.flatMap((slice) => slice.edges)])
    if (["derives", "decomposes", "details"].includes(edge.rel)) add(edge.src, edge.dst);
  for (const coverage of [...snapshot.testCoverage, ...(snapshot.migration?.sourceTestCoverage ?? []), ...snapshot.retiring.flatMap((slice) => slice.testCoverage)])
    for (const subject of [...coverage.subjects, ...coverage.unitTargets, ...coverage.childTests]) add(subject, coverage.test);
  const affected = new Set(chunks.filter((chunk) => chunk.layer === layer).map((chunk) => chunk.id));
  for (const item of impact.data.affected) if (layers.has(item.chunk) && layerRank(layers.get(item.chunk)!) >= layerRank(layer)) affected.add(item.chunk);
  const queue = [...affected];
  for (let index = 0; index < queue.length; index++) for (const id of next.get(queue[index]!) ?? []) {
    if (!affected.has(id)) { affected.add(id); queue.push(id); }
  }
  return success([...affected].sort(compareStr));
}

function retainedLayerBatches(history: readonly Specs.ChangeBatch[], layer: Protocol.Layer): Set<string> {
  const latest = new Map<string, string>();
  const latestActual = new Map<string, string>();
  for (const batch of history) {
    if (!stageMatchesLayer(batch, layer)) continue;
    for (const id of batchTouchedIds(batch)) latest.set(id, batch.id);
    for (const decision of batch.changes.decisions) {
      if (decision.action !== "keep") latestActual.set(decision.id, batch.id);
    }
  }
  return new Set([...latest.values(), ...latestActual.values()]);
}

type LayerGraphChange = { group: typeof sourceGroups[number]; key: string; owner: Protocol.ChunkId };

function sameLayerGraphRow(group: LayerGraphChange["group"], left: unknown, right: unknown): boolean {
  // Chunk metadata also carries byte and line offsets, which are not graph facts.
  const node = (value: unknown) => {
    if (value == null || typeof value !== "object") return value;
    const { id, file, layer, role, containingChunk } = value as Partial<Specs.NodeFact>;
    return [id, file, layer, role, containingChunk].map(field => field ?? null);
  };
  return group === "chunks" ? canonicalJson(node(left)) === canonicalJson(node(right)) : canonicalJson(left) === canonicalJson(right);
}

function layerGraphChanges(graph: Specs.GraphDelta): LayerGraphChange[] {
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

async function reconfirmedIndexedBatches(input: { project: Protocol.ProjectContext; version: Protocol.VersionId;
  snapshot: Specs.Snapshot; layer: Protocol.Layer; batches: readonly Specs.ChangeBatch[]; acceptedBatches: readonly Specs.ChangeBatch[];
  invalidated: ReadonlySet<string>; effective: ReadonlySet<string>; sources: ReadonlyMap<Protocol.SpecFile, Specs.Snapshot>;
  fsdTargets: ReadonlyMap<Protocol.SpecFile, ReadonlySet<Protocol.ChunkId> | null>;
  reopenedTddBase?: Index | null; recheckFsd?: boolean }):
Protocol.AsyncResult<{ restored: ReadonlySet<string>; requiredTddBatches: ReadonlySet<string> }> {
  const { project, version, snapshot, layer, batches, acceptedBatches, invalidated, effective, sources, fsdTargets, reopenedTddBase, recheckFsd } = input;
  const verifyTddReopen = reopenedTddBase !== undefined;
  const accepts = (file: Protocol.SpecFile, chunk: Protocol.ChunkId): boolean =>
    layer !== "fsd" ? sources.has(file) : fsdTargets.get(file) === null || fsdTargets.get(file)?.has(chunk) === true;
  const chunks = new Map(snapshot.chunks.map(chunk => [chunk.id, chunk]));
  const body = new Map<Protocol.ChunkId, { batch: Specs.ChangeBatch; decision: Specs.Decision }>();
  const graph = new Map<string, LayerGraphChange & { batch: Specs.ChangeBatch }>();
  // Delta versions already carry their opening index. Earlier indexed versions
  // bind each original chunk through the first recorded decision's prior range.
  type OriginalChunk = { file: Protocol.SpecFile; sha256: Protocol.Sha256 };
  const opening = new Map<Protocol.ChunkId, OriginalChunk | null>(reopenedTddBase?.chunks.map(({ id, file, range }) =>
    [id, { file, sha256: range.sha256 }] as const));
  const openingDocuments = new Map(reopenedTddBase?.documents.map(({ file, sha256 }) => [file, sha256]));
  const placed = new Set<Protocol.ChunkId>();
  for (const batch of batches) {
    for (const decision of batch.changes.decisions) {
      if (decision.action === "keep") continue;
      body.set(decision.id, { batch, decision });
      if (reopenedTddBase === null && !opening.has(decision.id)) {
        opening.set(decision.id, decision.action === "add" ? null :
          { file: decision.before.file, sha256: decision.before.range.sha256 });
        if (decision.action !== "add" && !openingDocuments.has(decision.before.file)) {
          openingDocuments.set(decision.before.file, decision.before.documentSha256);
        }
      }
      if (verifyTddReopen && (decision.action === "add" || decision.action === "modify" && decision.placement !== undefined)) {
        placed.add(decision.id);
      }
    }
    for (const change of layerGraphChanges(batch.changes.graph)) {
      graph.set(canonicalJson([change.group, change.key]), { ...change, batch });
    }
  }
  const candidates = new Map<string, { batch: Specs.ChangeBatch; body: Set<Protocol.ChunkId>;
    required: Set<Protocol.ChunkId>; graph: LayerGraphChange[] }>();
  const candidate = (batch: Specs.ChangeBatch) => {
    const current = candidates.get(batch.id) ?? { batch, body: new Set<Protocol.ChunkId>(),
      required: new Set<Protocol.ChunkId>(), graph: [] };
    candidates.set(batch.id, current);
    return current;
  };
  const documents = new Map(snapshot.documents.map(document => [document.file, document]));
  const acceptedChunks = new Map([...sources].map(([file, source]) => [file,
    new Map(source.chunks.filter(chunk => chunk.file === file).map(chunk => [chunk.id, chunk]))]));
  const requiredTdd = new Map<Protocol.ChunkId, Protocol.SpecFile>();
  const coveredTdd = new Set<Protocol.ChunkId>();
  for (const [id, { batch, decision }] of body) {
    const chunk = chunks.get(id);
    const reopened = invalidated.has(batch.id);
    const recheckFsdBody = recheckFsd === true && effective.has(batch.id);
    if ((!reopened && !verifyTddReopen && !recheckFsdBody) || !stageMatchesLayer(batch, layer) ||
        (decision.action !== "add" && decision.action !== "modify")) continue;
    if (chunk === undefined) {
      if (verifyTddReopen) requiredTdd.set(id, decision.placement?.file ??
        (decision.action === "modify" ? decision.before.file : decision.placement.file));
      continue;
    }
    const document = documents.get(chunk.file);
    const position = document?.chunks.findIndex(range => range.id === id) ?? -1;
    const after = decision.placement?.after;
    const predecessor = typeof after === "string" ? document?.chunks.findIndex(range => range.id === after) ?? -1 : -1;
    const matches = chunk.content === decision.content && chunk.file === (decision.placement?.file ??
      (decision.action === "modify" ? decision.before.file : chunk.file)) && position >= 0 &&
      (typeof after !== "string" || predecessor >= 0 && predecessor < position);
    const original = opening.get(id);
    const required = verifyTddReopen && chunk.layer === "tdd" &&
      (original?.file !== chunk.file || original?.sha256 !== chunk.source.sha256 ||
        placed.has(id) && openingDocuments.get(chunk.file) !== document?.sha256);
    // Verify required chunks even when another member makes this batch eligible.
    if (required) {
      requiredTdd.set(id, chunk.file);
      if (!matches) continue;
      candidate(batch).required.add(id);
    }
    if (!matches || !required && !reopened && !recheckFsdBody) continue;
    const captured = acceptedChunks.get(chunk.file)?.get(id);
    if (accepts(chunk.file, id) && captured?.content === chunk.content && captured.source.sha256 === chunk.source.sha256)
      candidate(batch).body.add(id);
    else if (layer === "fsd") return failure("IMPACT_UNRESOLVED", "FSD change still requires a valid accepted design source", {
      file: chunk.file, chunk: id, field: "confirmationSources",
    });
  }
  for (const change of graph.values()) {
    const owner = chunks.get(change.owner);
    if (owner !== undefined && (layer === "fsd" || sources.has(owner.file)) &&
        (invalidated.has(change.batch.id) || recheckFsd && effective.has(change.batch.id)) && stageMatchesLayer(change.batch, layer)) {
      candidate(change.batch).graph.push(change);
    }
  }
  const restored = new Set<string>();
  if (verifyTddReopen && snapshot.graphSchema === "ait-specgraph/2") {
    for (const batch of batches) {
      if (!invalidated.has(batch.id) || batch.changes.testInputCorrection === undefined) continue;
      const effect = testInputCorrectionEffect(batch);
      if (effect === undefined) return failure("SOURCE_INVALID", "Recorded test input correction has invalid scope");
      if (documents.has(effect.file) || effect.ids.some((id) => chunks.has(id)) ||
          snapshot.artifacts.some(({ owner }) => effect.ids.includes(owner))) continue;
      const parent = chunks.get(effect.details.src);
      const moduleTest = chunks.get(effect.moduleCoverage.test);
      const moduleCoverage = snapshot.testCoverage.find(({ test }) => test === effect.moduleCoverage.test);
      if (parent?.layer !== "fsd" || parent.role !== "responsibility" || moduleTest?.role !== "test" ||
          moduleTest.file !== parent.file || moduleCoverage?.kind !== "module" ||
          moduleCoverage.unitTargets.includes(effect.correction.testOwner)) {
        return failure("IMPACT_UNRESOLVED", "Reopened test input correction has no effective parent coverage", {
          file: effect.file, chunk: effect.correction.owner,
        });
      }
      const saved = await readSourceChange(project, version, batch.id, acceptedBatches);
      if (!saved.ok) return saved;
      const { record, before, after } = saved.data;
      const { owner, inputFile, testOwner, testFile } = effect.correction;
      const previous = SpecsTestCoverageSchema.safeParse(before.rows.testCoverage?.[effect.moduleCoverage.test]);
      const current = SpecsTestCoverageSchema.safeParse(after.rows.testCoverage?.[effect.moduleCoverage.test]);
      if (record.target !== effect.file || record.base_hash !== batch.baseRevision ||
          after.afterRevision !== batch.candidateSemanticRevision || after.rows.documents?.[effect.file] !== null ||
          effect.ids.some((id) => after.rows.chunks?.[id] !== null) ||
          !sameCoverageField(before.rows.artifacts?.[owner], { owner, target: inputFile }) ||
          !sameCoverageField(before.rows.artifacts?.[testOwner], { owner: testOwner, target: testFile }) ||
          after.rows.artifacts?.[owner] !== null || after.rows.artifacts?.[testOwner] !== null ||
          !previous.success || !current.success || !preservesCorrectionModuleCoverage(effect, previous.data, current.data)) {
        return failure("SOURCE_INVALID", "The saved test input correction differs from its accepted design", { file: effect.file, chunk: owner });
      }
      restored.add(batch.id);
    }
  }
  const actual = sourceRows({ ...snapshot, documents: [] });
  const accepted = new Map([...sources].map(([file, source]) => [file, sourceRows({ ...source, documents: [] })]));
  for (const { batch, body: currentBody, required, graph: currentGraph } of candidates.values()) {
    const change = await readSourceChange(project, version, batch.id, acceptedBatches); if (!change.ok) return change;
    if (change.data.record.base_hash !== batch.baseRevision || change.data.after.afterRevision !== batch.candidateSemanticRevision) {
      return failure("SOURCE_INVALID", "Layer change differs from its accepted history", { file: change.data.record.target });
    }
    const matchesSavedBody = (id: Protocol.ChunkId): boolean => {
      const current = chunks.get(id);
      const stored = change.data.after.rows.chunks?.[id] as Partial<Specs.Chunk> | null | undefined;
      return current !== undefined && stored?.file === current.file && stored?.source?.sha256 === current.source.sha256;
    };
    const acceptedBody = [...currentBody].filter(matchesSavedBody);
    for (const id of required) {
      const saved = change.data.after.rows.chunks?.[id] as Partial<Specs.Chunk> | null | undefined;
      if (!matchesSavedBody(id) || saved?.id !== id || saved.source?.chunk !== id || saved.source?.file !== saved.file) {
        return failure("SOURCE_INVALID", "Saved TDD change does not match its registered file and current chunk", {
          file: chunks.get(id)!.file, chunk: id,
        });
      }
      if (currentBody.has(id)) coveredTdd.add(id);
    }
    if (layer === "fsd" && acceptedBody.length !== currentBody.size) {
      const id = [...currentBody].find(chunk => !acceptedBody.includes(chunk))!;
      return failure("SOURCE_INVALID", "Saved FSD change does not match the accepted chunk", { file: chunks.get(id)!.file, chunk: id });
    }
    let hasCurrentGraph = false;
    for (const { group, key, owner } of currentGraph) {
      const prior = change.data.before.rows[group] ?? {}, next = change.data.after.rows[group] ?? {};
      const originalKeys = group === "dependencyUses" ? Object.keys(next).filter(row => {
        const [consumer, provider] = JSON.parse(row) as string[];
        return canonicalJson([consumer, provider]) === key;
      }) : [key];
      const ownerFile = chunks.get(owner)!.file;
      const saved = accepted.get(ownerFile)?.[group];
      for (const row of originalKeys) {
        const same = layer === "fsd" ? (left: unknown, right: unknown) => sameLayerGraphRow(group, left, right)
          : (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
        if (!Object.hasOwn(next, row) || !Object.hasOwn(prior, row) || same(prior[row], next[row]) ||
            !same(next[row], actual[group]?.[row] ?? null)) continue;
        if (accepts(ownerFile, owner) && same(next[row], saved?.[row] ?? null)) {
          hasCurrentGraph = true;
        } else if (layer === "fsd") {
          return failure("IMPACT_UNRESOLVED", "FSD graph change still requires a valid accepted design source", {
            file: ownerFile, chunk: owner, field: "confirmationSources",
          });
        }
      }
    }
    if (invalidated.has(batch.id) && (acceptedBody.length > 0 || hasCurrentGraph)) restored.add(batch.id);
  }
  // Batches are immutable. A later decision must stay effective when a restored
  // batch also contains earlier decisions for the same chunks.
  for (const batch of [...batches].reverse()) {
    if (!restored.has(batch.id)) continue;
    const obsoleteBody = batch.changes.decisions.find(decision => {
      if (decision.action === "keep") return false;
      const latest = body.get(decision.id)?.batch.id;
      return latest === batch.id ? decision.action !== "delete" && !chunks.has(decision.id) :
        latest === undefined || !effective.has(latest) && !restored.has(latest);
    });
    if (obsoleteBody !== undefined) {
      if (layer === "fsd") {
        const file = chunks.get(obsoleteBody.id)?.file ??
          (obsoleteBody.action === "add" ? obsoleteBody.placement.file : obsoleteBody.before.file);
        return failure("IMPACT_UNRESOLVED", "FSD change still needs a later effective decision", {
          file, chunk: obsoleteBody.id, field: "confirmationSources",
        });
      }
      restored.delete(batch.id);
    }
  }
  const missing = [...requiredTdd.entries()].filter(([id]) => {
    const batchId = body.get(id)!.batch.id;
    return !coveredTdd.has(id) || !effective.has(batchId) && !restored.has(batchId);
  }).sort(([leftId, leftFile], [rightId, rightFile]) => compareStr(leftFile, rightFile) || compareStr(leftId, rightId));
  if (missing.length > 0) {
    return failure("IMPACT_UNRESOLVED", "TDD confirmation has changes without current accepted design sources", {
      issues: missing.map(([chunk, file]) => ({ code: "IMPACT_UNRESOLVED", severity: "block", file, chunk,
        field: "confirmationSources", message: `TDD change ${chunk} in ${file} requires a valid accepted design source.` })),
    });
  }
  return success({ restored, requiredTddBatches: new Set([...requiredTdd.keys()].map(id => body.get(id)!.batch.id)) });
}

async function prepareIndexedVersionProgress(input: IndexedVersionProgressInput, project: Protocol.ProjectContext,
  version: Protocol.VersionId): Protocol.AsyncResult<VersionProgressProposal> {
  const { before, working, layer } = input;
  if (input.commit !== "none") return failure("USAGE_ERROR", "Indexed progress requires an ordinary layer apply");
  for (const view of [before, working]) {
    if (!sameProjectContext(view.project, project) || !sameVersionRef(view.version, { kind: "version", id: version }))
      return failure("MUTATION_CONFLICT", "Indexed progress belongs to another project or version");
    const revisions = hashIndexedRevisions(view);
    if (!revisions.ok) return revisions;
    if (Object.entries(revisions.data).some(([field, value]) => view[field as keyof typeof revisions.data] !== value))
      return failure("SOURCE_INVALID", "Indexed progress revisions differ from their source");
  }
  if (working.policy.profile !== "spec-evolution/1" || !working.policy.strictCore ||
      canonicalJson(before.policy) !== canonicalJson(working.policy) || canonicalJson(before.profileState) !== canonicalJson(working.profileState))
    return failure("MUTATION_CONFLICT", "Indexed progress changes its governing policy or specification profile");
  const prior = before.history?.batches ?? [], after = working.history?.batches ?? [];
  const appended = after.slice(prior.length);
  if (after.length < prior.length || prior.some((batch, index) => after[index]?.id !== batch.id) || appended.length > 1 ||
      (appended.length === 0 ? working.mutationRevision !== before.mutationRevision :
        appended[0]!.baseRevision !== before.mutationRevision || appended[0]!.candidateSemanticRevision !== working.revision ||
        appended[0]!.validation.stage !== layer || appended[0]!.changes.continuation !== undefined)) {
    return failure("MUTATION_CONFLICT", "Indexed progress does not continue the accepted version history");
  }
  const metadata = await readVersionMetaState(project, version);
  if (!metadata.ok) return metadata;
  const { meta } = metadata.data;
  const lifecycle = meta.lifecycle;
  if (isMerged(meta) || meta.phase !== input.expectedPhase) return failure("PHASE_NOT_OPEN", "version phase changed or is merged");
  if (lifecycle?.protocol !== "spec-lifecycle/2" || meta.projection !== "indexed/1")
    return failure("SOURCE_INVALID", "Indexed progress requires the recorded version projection");
  if (lifecycle.mutationRevision !== before.mutationRevision) return failure("STALE_INPUT", "lifecycle revision is stale");
  const checked = validateLifecycleAgainstHistory(lifecycle, before.history); if (!checked.ok) return checked;
  if (appended.length > 0) {
    const retainedUpper = new Set<Protocol.SpecFile>();
    const active = { chunks: before.graph.nodes, ...before.business };
    const ordinary = before.graph.graphSchema === "ait-specgraph/2" && before.business.migration === undefined;
    let state: LayerWorkingState | undefined;
    if (layer !== "prd" || ordinary) {
      const captured = await readLayerStateRecord(project, version, before.history);
      if (!captured.ok) return captured;
      if (captured.data.kind !== "current" || captured.data.capture.state.base.revision !== lifecycle.baseRevision)
        return failure("SOURCE_INVALID", "Indexed progress has no current layer source");
      state = captured.data.capture.state;
      const liveFiles = new Set(before.index.documents.map(document => document.file));
      for (const entry of state.acceptedFiles) {
        if (entry.retainedEpoch === state.epochs[entry.layer] && layerRank(entry.layer) < layerRank(layer) &&
            phaseRank(input.expectedPhase) >= phaseRank(phaseForLayer(entry.layer, true)) && liveFiles.has(entry.file)) retainedUpper.add(entry.file);
      }
    }
    const locked = lockedTouchedIds(lifecycle, before.history, active, layer, ordinary ? state?.confirmations ?? [] : undefined);
    for (const chunk of before.graph.nodes) if (retainedUpper.has(chunk.file)) locked.add(chunk.id);
    const allowed = await confirmedExistingAttachments({ request: input, meta, batches: appended, locked, retainedUpper });
    if (!allowed.ok) return allowed;
    const conflict = lockedWriteConflict(appended, locked, {
      graphSchema: before.graph.graphSchema, chunks: before.graph.nodes, testCoverage: before.graph.testCoverage,
    }, working.graph, allowed.data);
    if (conflict !== undefined) return failure("PHASE_NOT_OPEN", "chunk is locked; reopen before changing it", { chunk: conflict });
  }
  const next = phaseCompatibility({ ...meta, lifecycle: { ...lifecycle, mutationRevision: working.mutationRevision } }, input.nextPhase);
  return success({ sourceRevision: writeSetSourceRevision({ project, version, mutationRevision: before.mutationRevision,
      meta: metadata.data, profile: working.policy.profile }), versionRevision: versionProjectionRevision(next), version, layer,
    commit: input.commit, phase: input.nextPhase, committed: [], reopened: [], changes: [], invalidatedChanges: [],
    writes: metaWrite(project, metadata.data, next) });
}

async function planLayerConfirmationRecord(project: Protocol.ProjectContext, state: LayerWorkingState,
  layer: Protocol.Layer, snapshot: Specs.MutationSnapshot, committedIds: readonly string[],
  restoredBatches: ReadonlySet<string> | null, acceptedBatches: readonly Specs.ChangeBatch[]):
Protocol.AsyncResult<LayerConfirmationRecord> {
  const records = state.confirmations ?? [];
  const previous = [...records].reverse().find(record => record.layer === layer);
  const batches = snapshot.history?.batches ?? [];
  const committed = new Set(committedIds);
  const boundary = previous?.afterIndex ?? 0;
  const earlierChanges = new Map<string, Protocol.Sha256>();
  const activeChanges = new Set<string>();
  if (restoredBatches !== null && boundary > 0) {
    for (const record of records) {
      if (record.layer !== layer) continue;
      for (const change of record.changes) {
        if (record.invalidated) earlierChanges.set(change.id, change.sha256);
        else activeChanges.add(change.id);
      }
    }
  }
  const changes: LayerConfirmationRecord["changes"] = [];
  let beforeIndex = previous?.afterIndex;
  let beforeRevision = previous?.afterRevision;
  let afterIndex = previous?.afterIndex;
  let afterRevision = previous?.afterRevision;
  for (let index = restoredBatches === null ? boundary : 0; index < batches.length; index++) {
    const batch = batches[index]!;
    const priorHash = index < boundary ? earlierChanges.get(batch.id) : undefined;
    if (index < boundary && (activeChanges.has(batch.id) || priorHash === undefined && !restoredBatches?.has(batch.id))) continue;
    if (!committed.has(batch.id) || !stageMatchesLayer(batch, layer) || !ordinaryLayerSourceBatch(batch) || !changesLayerDesign(batch)) continue;
    const source = await readSourceChange(project, state.version, batch.id, acceptedBatches); if (!source.ok) return source;
    if (source.data.record.base_hash !== batch.baseRevision || source.data.after.afterRevision !== batch.candidateSemanticRevision) {
      return failure("SOURCE_INVALID", "Layer confirmation change differs from its accepted batch", { file: source.data.record.target });
    }
    if (Object.keys(source.data.after.rows).length === 0) continue;
    if (index >= boundary) {
      beforeIndex ??= index;
      beforeRevision ??= source.data.before.beforeRevision;
      afterIndex = index + 1;
      afterRevision = source.data.after.afterRevision;
    }
    const sha256 = sha256Bytes(source.data.bytes);
    if (priorHash !== undefined && sha256 !== priorHash)
      return failure("SOURCE_INVALID", `Carried ${layer.toUpperCase()} change differs from its historical confirmation`, { file: source.data.record.target });
    changes.push({ id: batch.id, sha256 });
  }
  const body = { layer, beforeIndex: beforeIndex ?? state.historyLength, afterIndex: afterIndex ?? state.historyLength,
    beforeRevision: beforeRevision ?? state.semanticRevision, afterRevision: afterRevision ?? state.semanticRevision, changes };
  return success({ id: layerConfirmationId(state, records.length, body), ...body });
}

export function prepareVersionProgress(input: IndexedVersionProgressInput): Protocol.AsyncResult<VersionProgressProposal>;
export function prepareVersionProgress(input: PrepareVersionProgressInput): Protocol.AsyncResult<VersionProgressProposal>;
export async function prepareVersionProgress(input: VersionProgressDispatch): Protocol.AsyncResult<VersionProgressProposal> {
  return withLayerSourceReads(() => planVersionProgress(input));
}

async function planVersionProgress(input: VersionProgressDispatch): Protocol.AsyncResult<VersionProgressProposal> {
  try {
    if (!exactJson(input, ["project", "version", "before", "working", "layer", "expectedPhase", "nextPhase", "commit"]))
      return failure("USAGE_ERROR", "version progress has unknown or missing fields");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    if (!["prd", "fsd", "tdd"].includes(input.layer) || !["none", "pending", "reopen"].includes(input.commit) || !transitionAllowed(input))
      return failure("PHASE_NOT_OPEN", "version progress transition is not allowed");
    if (input.before === null || typeof input.before !== "object" || input.working === null || typeof input.working !== "object")
      return failure("USAGE_ERROR", "Version progress requires both captured sources");
    if (!("semantic" in input.before)) {
      if ("semantic" in input.working || input.commit !== "none") return failure("USAGE_ERROR", "Version progress mixes projections");
      return await prepareIndexedVersionProgress({ ...input, before: input.before, working: input.working, commit: input.commit }, project.data, version.data);
    }
    if (!("semantic" in input.working)) return failure("USAGE_ERROR", "Version progress mixes projections");
    const full: PrepareVersionProgressInput = { ...input, before: input.before, working: input.working };
    const before = checkedMutationSnapshot(full.before, "before"); if (!before.ok) return before;
    const working = checkedMutationSnapshot(input.working, "working"); if (!working.ok) return working;
    if (![before.data, working.data].every((snapshot) => sameProjectContext(snapshot.semantic.project, project.data) &&
        sameProjectContext(snapshot.storage.project, project.data) && sameVersionRef(snapshot.semantic.version, {kind:"version",id:version.data})))
      return failure("MUTATION_CONFLICT", "version progress snapshot belongs to another project or version");
    const continuity = validateWorkingContinuation(before.data, working.data); if (!continuity.ok) return continuity;
    if (input.commit !== "none" && working.data.revision !== before.data.revision) {
      const reuse = validateReuseProgress({ ...full, before: before.data, working: working.data }); if (!reuse.ok) return reuse;
    }
    const metadata = await readVersionMetaState(project.data, version.data); if (!metadata.ok) return metadata;
    const meta = metadata.data.meta, lifecycle = meta.lifecycle;
    if (isMerged(meta) || meta.phase !== input.expectedPhase) return failure("PHASE_NOT_OPEN", "version phase changed or is merged");
    if (lifecycle?.protocol !== "spec-lifecycle/2" || working.data.semantic.profile !== "spec-evolution/1")
      return failure("MIGRATION_REQUIRED", "version progress requires current business lifecycle state");
    if (lifecycle.mutationRevision !== before.data.revision) return failure("STALE_INPUT", "lifecycle revision is stale");
    const checked = validateLifecycleAgainstHistory(lifecycle, before.data.history); if (!checked.ok) return checked;
    const acceptedBatches = before.data.history?.batches ?? [];
    const batches = working.data.history?.batches ?? [], committedSet = new Set(lifecycle.committedBatchIds), invalidatedSet = new Set(lifecycle.invalidatedBatchIds);
    let committedIds = [...committedSet], invalidatedIds = [...invalidatedSet];
    let committed: string[] = [], reopened: string[] = [], changes: string[] = [], invalidatedChanges: string[] = [];
    let restoredBatches: ReadonlySet<string> | null = meta.projection === "indexed/1" && input.layer === "fsd" ? new Set() : null;
    const ordinary = meta.projection === "indexed/1" && before.data.semantic.graphSchema === "ait-specgraph/2" &&
      before.data.semantic.migration === undefined;
    const retainedParent = retainedConfirmationParent(input);
    if (retainedParent !== undefined && !ordinary) {
      return failure("PHASE_NOT_OPEN", "Layer confirmation requires its open creating phase");
    }
    const confirmedRetentions = new Set<Protocol.SpecFile>();
    const confirmingLayer = input.commit === "pending" && input.nextPhase === phaseForLayer(input.layer, true);
    const updatingLayerState = confirmingLayer || input.commit === "reopen";
    let layerCapture: LayerWorkingCapture | null = null;
    if (updatingLayerState) {
      const captured = await readLayerStateRecord(project.data, version.data, before.data.history); if (!captured.ok) return captured;
      if (captured.data.kind !== "current" || captured.data.capture.state.base.revision !== lifecycle.baseRevision) {
        return failure("SOURCE_INVALID", "Layer transition has no current working source", { file: lifecyclePath(version.data) });
      }
      layerCapture = captured.data.capture;
      if (retainedParent !== undefined && !hasRetainedConfirmation(layerCapture.state, input.layer, retainedParent)) {
        return failure("PHASE_NOT_OPEN", "Layer confirmation requires its open creating phase or an effective prior acceptance");
      }
    }
    if (input.commit === "none") {
      const previous = new Set((before.data.history?.batches ?? []).map((batch) => batch.id));
      const appended = batches.filter((batch) => !previous.has(batch.id));
      const retainedUpper = new Set<Protocol.SpecFile>();
      let state: LayerWorkingState | undefined;
      if (appended.length > 0 && meta.projection === "indexed/1" && (input.layer !== "prd" || ordinary)) {
        const captured = await readLayerStateRecord(project.data, version.data, before.data.history);
        if (!captured.ok) return captured;
        if (captured.data.kind === "current") {
          state = captured.data.capture.state;
          for (const layer of ["prd", "fsd"] as const) {
            if (layerRank(layer) >= layerRank(input.layer) || phaseRank(input.expectedPhase) < phaseRank(phaseForLayer(layer, true))) continue;
            for (const entry of retainedLayerFiles(state, before.data.semantic, layer)) retainedUpper.add(entry.file);
          }
        }
      }
      const locked = lockedTouchedIds(lifecycle, before.data.history, before.data.semantic, input.layer,
        ordinary ? state?.confirmations ?? [] : undefined);
      for (const chunk of before.data.semantic.chunks) if (retainedUpper.has(chunk.file)) locked.add(chunk.id);
      const allowed = await confirmedExistingAttachments({ request: full, meta, batches: appended, locked, retainedUpper }); if (!allowed.ok) return allowed;
      const coverage = await confirmedOriginCoverage({ request: full, meta, batches: appended, locked, retainedUpper }); if (!coverage.ok) return coverage;
      const conflict = lockedWriteConflict(appended, locked, before.data.semantic, working.data.semantic, allowed.data, coverage.data);
      if (conflict !== undefined) return failure("PHASE_NOT_OPEN", "chunk is locked; reopen before changing it", {chunk:conflict});
    } else if (input.commit === "pending") {
      let eligible = batches.filter((batch) => stageMatchesLayer(batch,input.layer) && !committedSet.has(batch.id) && !invalidatedSet.has(batch.id));
      const confirming = confirmingLayer;
      if (confirming) {
        const closed = continuationPhaseGate(working.data.semantic,input.layer); if (!closed.ok) return closed;
        const report = validateSpec({snapshot:working.data.semantic,validation:{stage:input.layer,pendingAllowed:input.layer!=="tdd",policy:working.data.policy,
          required:[...new Set([...working.data.semantic.chunks.filter((chunk)=>chunk.layer===input.layer).map((chunk)=>chunk.id),
            ...(input.layer==="tdd"?currentContinuation(working.data.semantic).selected.map((item)=>item.source.tddRoot):[])])].sort(compareStr)}});
        if (!report.ok) return report;
        if (!report.data.passed) return failure("SPEC_INVALID", "layer obligations are incomplete", {issues:report.data.issues});
      }
      const retainedFiles: LayerAcceptedFile[] = [];
      let requiredTddBatches: ReadonlySet<string> = new Set();
      if (confirming) {
        const retained = retainedLayerBatches(batches, input.layer);
        const eligibleIds = new Set(eligible.map(batch => batch.id));
        let reconfirmedBatches: ReadonlySet<string> = retained;
        if (meta.projection === "indexed/1") {
          const state = layerCapture!.state;
          const byId = new Map(working.data.semantic.chunks.map(chunk => [chunk.id, chunk]));
          for (const entry of state.acceptedFiles) {
            if (entry.layer !== input.layer) continue;
            const bad = entry.confirmationSources?.find(({ target }) => target !== undefined && byId.get(target)?.file !== entry.file);
            if (bad?.target !== undefined) {
              return failure("SOURCE_INVALID", "Accepted target does not identify a chunk in its recorded design file", {
                file: entry.file, chunk: bad.target, field: "confirmationSources",
              });
            }
          }
          if (state.originalRequest === null) return failure("SOURCE_MISSING", "Layer confirmation requires the original PRD request");
          const pending = pendingForLayer(state, working.data.semantic, input.layer);
          if (pending.length > 0) return failure("IMPACT_UNRESOLVED", "Layer confirmation has unresolved impacts", { issues: pending });
          const candidateBatches = new Set(eligibleIds);
          if (input.layer === "fsd") for (const id of committedSet) candidateBatches.add(id);
          let hasReopenedBatches = false;
          for (const batch of batches) {
            if (stageMatchesLayer(batch, input.layer) && invalidatedSet.has(batch.id)) {
              candidateBatches.add(batch.id);
              hasReopenedBatches = true;
            }
          }
          const previousConfirmation = state.confirmations?.slice().reverse().find(record => record.layer === input.layer);
          const reconfirming = ordinary && previousConfirmation !== undefined;
          const verifyTddReopen = input.layer === "tdd" && (hasReopenedBatches || reconfirming) && working.data.semantic.migration === undefined;
          if (verifyTddReopen) for (const id of committedSet) candidateBatches.add(id);
          const sources = new Map<Protocol.SpecFile, Specs.Snapshot>();
          const fsdTargets = new Map<Protocol.SpecFile, ReadonlySet<Protocol.ChunkId> | null>();
          const verifyFsdReopen = input.layer === "fsd" && (hasReopenedBatches || reconfirming);
          const effective = new Set([...committedSet, ...eligibleIds].filter(id => !invalidatedSet.has(id)));
          const candidates = retainedLayerFiles(state, working.data.semantic, input.layer, candidateBatches, true, verifyFsdReopen);
          for (const entry of candidates) {
            const carried = entry.batchId === null && entry.retainedEpoch !== state.epochs[input.layer];
            const reconfirmed = entry.batchId !== null && invalidatedSet.has(entry.batchId);
            if (!verifyFsdReopen && entry.designFingerprint !== layerFileDesignFingerprint(working.data.semantic, entry.file)) continue;
            if (verifyFsdReopen || ordinary && verifyTddReopen || entry.source.selection !== undefined || carried ||
                hasReopenedBatches && entry.batchId !== null) {
              const sourceInput = { project: project.data, version: version.data, source: entry.source };
              let source: Protocol.Result<Specs.Snapshot>;
              if (ordinary && entry.batchId !== null && entry.source.path.startsWith("project-docs/.meta/changes/")) {
                const saved = await readSourceChange(project.data, version.data, entry.batchId, acceptedBatches);
                if (!saved.ok) return saved;
                if (path.posix.basename(entry.source.path, ".yaml") !== entry.batchId || saved.data.record.target !== entry.file) {
                  return failure("SOURCE_INVALID", "Accepted source does not belong to its registered file and batch", { file: entry.file });
                }
                source = await readChangedLayerSource({ ...sourceInput, observed: before.data, knownChange: saved.data, acceptedBatches });
              } else {
                source = await readLayerSource(sourceInput, before.data);
              }
              if (!source.ok) return source;
              if (layerFileDesignFingerprint(source.data, entry.file) !== entry.designFingerprint)
                return failure("SOURCE_INVALID", "Retained source differs from its accepted file design", { file: entry.file });
              let coversFile = true;
              if (verifyFsdReopen) {
                const compared = await compareReopenedFsdSource({ project: project.data, version: version.data,
                  state, entry, source: source.data, current: working.data.semantic, batches, acceptedBatches, effective });
                if (!compared.ok) return compared;
                if (compared.data?.size === 0) continue;
                fsdTargets.set(entry.file, compared.data);
                coversFile = compared.data === null;
              } else if (ordinary && input.layer === "tdd" && verifyTddReopen) {
                const priorBatch = entry.batchId !== null && previousConfirmation !== undefined &&
                  batches.slice(0, previousConfirmation.afterIndex).some(batch => batch.id === entry.batchId);
                if ((carried || reconfirmed || priorBatch) && !sameTddInputs(entry, source.data, working.data.semantic)) continue;
              } else if ((carried && entry.source.selection !== undefined || reconfirmed) &&
                  !containsLayerSource(working.data.semantic, source.data)) continue;
              sources.set(entry.file, source.data);
              if (ordinary && carried && coversFile && previousConfirmation !== undefined &&
                  !entry.confirmationSources?.some(({ target }) => target === undefined) &&
                  !entry.confirmationIds?.some(id => state.confirmations?.some(record => record.id === id && record.invalidated))) {
                confirmedRetentions.add(entry.file);
              }
              // Per-target proof can still be used for the affected batches.
              if (!coversFile && carried && ordinary) continue;
            }
            retainedFiles.push(entry);
          }
          if (verifyTddReopen || verifyFsdReopen || hasReopenedBatches && (sources.size > 0 || input.layer === "fsd")) {
            const restored = await reconfirmedIndexedBatches({ project: project.data, version: version.data,
              snapshot: working.data.semantic, layer: input.layer, batches, acceptedBatches, invalidated: invalidatedSet,
              effective, sources, fsdTargets,
              ...(ordinary && verifyFsdReopen ? { recheckFsd: true } : {}),
              ...(verifyTddReopen ? { reopenedTddBase: working.data.storage.deltaBase?.index ?? null } : {}) });
            if (!restored.ok) return restored;
            reconfirmedBatches = restored.data.restored;
            if (ordinary) requiredTddBatches = restored.data.requiredTddBatches;
            if (input.layer === "fsd" || verifyTddReopen) restoredBatches = restored.data.restored;
          } else reconfirmedBatches = new Set();
        }
        eligible = batches.filter(batch => eligibleIds.has(batch.id) || reconfirmedBatches.has(batch.id) && invalidatedSet.has(batch.id));
        for (const batch of eligible) invalidatedSet.delete(batch.id);
        invalidatedIds = invalidatedIds.filter(id => invalidatedSet.has(id));
      }
      if (eligible.length === 0 && (!confirming || retainedFiles.length === 0 &&
          confirmBatches(lifecycle, working.data.history, input.layer).length === 0)) {
        return failure("COMMIT_EMPTY", confirming ? "layer has no eligible changes or accepted retained files" : "no eligible layer changes");
      }
      const newlyCommitted = new Set(eligible.map(batch => batch.id));
      committedIds = batches.filter(({ id }) => (committedSet.has(id) || newlyCommitted.has(id)) && !invalidatedSet.has(id))
        .map(({ id }) => id);
      changes = committedIds.filter(id => newlyCommitted.has(id) || requiredTddBatches.has(id));
      committed = confirming ? [...new Set(working.data.semantic.chunks.filter(chunk => chunk.layer === input.layer)
        .map(chunk => chunk.id))].sort(compareStr) : touchedIds(eligible);
    } else {
      const scope = reopenedLayerChunks(before.data.semantic, input.layer, input.expectedPhase, ordinary); if (!scope.ok) return scope;
      reopened = scope.data;
      const affected = new Set(reopened);
      const invalidated=(before.data.history?.batches??[]).filter((batch)=>
        batchStageRank(layerOfBatch(batch))>=layerRank(input.layer) && !invalidatedSet.has(batch.id) &&
        (batch.validation.stage === "final" || !ordinary && batchTouchedIds(batch).some((id) => affected.has(id))));
      invalidatedChanges=invalidated.map((batch)=>batch.id);
      invalidatedChanges.forEach((id)=>invalidatedSet.add(id));
      invalidatedIds=(working.data.history?.batches??[]).map((batch)=>batch.id).filter((id)=>invalidatedSet.has(id));
      committedIds=committedIds.filter((id)=>!invalidatedSet.has(id));
    }
    const nextLifecycle: VersionLifecycleProjection={protocol:"spec-lifecycle/2",mutationRevision:working.data.revision,
      committedBatchIds:committedIds,invalidatedBatchIds:invalidatedIds,baseRevision:lifecycle.baseRevision};
    const nextMeta = phaseCompatibility({ ...meta, lifecycle: nextLifecycle,
      ...(ordinary && input.commit === "reopen" ? { confirmed_plan: null, code_result: null, revert_anchor: null } : {}),
    }, input.nextPhase);
    const writes = metaWrite(project.data, metadata.data, nextMeta);
    const confirmedRetentionFiles: Protocol.SpecFile[] = [];
    if (layerCapture !== null) {
      const { state } = layerCapture;
      let next: LayerWorkingState = state;
      if ((!ordinary && input.commit === "reopen") || working.data.revision !== before.data.revision) {
        const tail = batches.at(-1);
        next = { ...state, historyLength: batches.length, historyHead: tail?.id ?? null,
          semanticRevision: tail?.candidateSemanticRevision ?? state.semanticRevision };
      }
      if (confirmingLayer) {
        const confirmation = await planLayerConfirmationRecord(project.data, state, input.layer, working.data, committedIds,
          restoredBatches, acceptedBatches);
        if (!confirmation.ok) return confirmation;
        next = { ...next, confirmations: [...(state.confirmations ?? []), confirmation.data],
          acceptedFiles: next.acceptedFiles.map(entry => {
            if (entry.batchId !== null || !confirmedRetentions.has(entry.file)) return entry;
            if (input.layer === "tdd") confirmedRetentionFiles.push(entry.file);
            return { ...entry, retainedEpoch: state.epochs[input.layer] };
          }),
        };
      } else {
        const affected = new Set(reopened);
        const semantic = before.data.semantic;
        const known = [...semantic.chunks, ...(semantic.migration?.sourceChunks ?? []), ...semantic.retiring.flatMap(slice => slice.chunks)];
        const layers = new Set(known.filter(chunk => affected.has(chunk.id)).map(chunk => chunk.layer));
        const epochs = { ...state.epochs };
        for (const layer of ["prd", "fsd", "tdd"] as const) {
          if (layer === input.layer || layerRank(layer) > layerRank(input.layer) && layers.has(layer)) epochs[layer]++;
        }
        const confirmations = ordinary ? state.confirmations : state.confirmations?.map(record =>
          layerRank(record.layer) > layerRank(input.layer) && layers.has(record.layer) ? { ...record, invalidated: true as const } : record);
        next = { ...next, epochs, ...(confirmations === undefined ? {} : { confirmations }) };
      }
      const stateWrite = planLayerWorkingState({ project: project.data, capture: layerCapture, state: next });
      if (!stateWrite.ok) return stateWrite;
      const history = checkLayerWorkingHistory(next, working.data.history); if (!history.ok) return history;
      writes.changes.push(...stateWrite.data.changes);
    }
    return success({sourceRevision:writeSetSourceRevision({project:project.data,version:version.data,mutationRevision:before.data.revision,meta:metadata.data,profile:working.data.semantic.profile}),
      versionRevision:versionProjectionRevision(nextMeta),version:version.data,layer:input.layer,commit:input.commit,phase:input.nextPhase,
      committed,reopened,changes,invalidatedChanges,
      ...(confirmedRetentionFiles.length === 0 ? {} : { confirmedRetentions: confirmedRetentionFiles }), writes});
  } catch(error) {return caughtFailure(error,"prepareVersionProgress failed");}
}
function versionLayout(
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

function rehashSnapshot(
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

function migrationSemantic(input: {
  baseline: Specs.MutationSnapshot;
  version: Protocol.VersionRef;
  fingerprint: Protocol.Sha256;
  hostCommit: string;
  docsCommit: string;
  configurationRevision: Protocol.Sha256;
  artifacts: NonNullable<Specs.Snapshot["migration"]>["artifacts"];
  auxiliaryFiles: NonNullable<Specs.Snapshot["migration"]>["auxiliaryFiles"];
}): Protocol.Result<Specs.Snapshot> {
  const empty = rehashSnapshot({
    profile: "spec-evolution/1",
    project: input.baseline.semantic.project,
    version: input.version,
    projection: "indexed/1",
    graphSchema: "ait-specgraph/2",
    chunks: [],
    edges: [],
    documents: [],
    artifacts: [],
    testCoverage: [],
    migration: {
      protocol: "spec-migration/1",
      sourceProfile: input.baseline.semantic.profile,
      ...(input.baseline.semantic.profile === "spec-evolution/1" ? { sourceGraphSchema: "ait-specgraph/1" as const } : {}),
      targetGraphSchema: "ait-specgraph/2",
      baselineFingerprint: input.fingerprint,
      sourceChunks: input.baseline.semantic.chunks,
      sourceEdges: input.baseline.semantic.edges,
      sourceDocuments: input.baseline.semantic.documents,
      sourceTestCoverage: input.baseline.semantic.testCoverage,
      sourceInterfaceExports: input.baseline.semantic.interfaceExports,
      sourceDependencyUses: input.baseline.semantic.dependencyUses,
      artifacts: input.artifacts,
      auxiliaryFiles: input.auxiliaryFiles,
      dispositions: {
        protocol: "spec-migration/1",
        chunks: [],
        artifacts: [],
        auxiliary_files: [],
      },
      observation: {
        revision: input.fingerprint,
        hostCommit: input.hostCommit,
        docsCommit: input.docsCommit,
        specRevision: input.baseline.semantic.revision,
        configRevision: input.configurationRevision,
      },
      expectedArtifacts: input.artifacts.map((artifact) => ({
        path: artifact.path,
        sha256: artifact.sha256,
      })),
      authorizedEffects: [],
      artifactStates: input.artifacts.map((artifact) => ({
        sourcePath: artifact.path,
        targetOwnerChunk: null,
        action: "regenerate" as const,
        status: "pending" as const,
        beforeSha256: artifact.sha256,
        currentSha256: artifact.sha256,
        evidenceId: null,
      })),
    },
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  });
  return empty;
}

async function readArtifactSources(
  project: Protocol.ProjectContext,
  baseline: Specs.Snapshot,
): Protocol.AsyncResult<{
  artifacts: NonNullable<Specs.Snapshot["migration"]>["artifacts"];
  auxiliaryFiles: NonNullable<Specs.Snapshot["migration"]>["auxiliaryFiles"];
}> {
  const artifacts: NonNullable<Specs.Snapshot["migration"]>["artifacts"] = [];
  // Legacy target declarations are YAML strings. Use the existing TDD owner
  // reader for that historical projection, rather than treating the legacy
  // graph's whitespace-delimited target cache as a canonical file path.
  let legacy: ReturnType<typeof createCodegenReadSession> | null = null;
  if (baseline.profile === "legacy-v019" && baseline.artifacts.length > 0) {
    const states = await listVersionMetaStates(project);
    if (!states.ok) return states;
    const merged = [...states.data].reverse().find((state) => isMerged(state.meta));
    if (merged === undefined) {
      return failure("PROJECT_NOT_READY", "Owned legacy migration artifacts require an already merged baseline version");
    }
    // An explicit real merged version selects the existing baseline reader.
    // null would auto-select a partially written current creation index.
    legacy = createCodegenReadSession({
      cwd: project.cwd, root: path.dirname(project.docsRoot),
      docs: project.docsRoot, meta: project.metaRoot,
    }, merged.meta.version);
    if (legacy.version !== null) {
      return failure("MIGRATION_STALE", "Legacy migration source no longer selects the merged baseline");
    }
    const anchor = await readVersionMetaState(project, merged.meta.version);
    if (!anchor.ok) return anchor;
    if (anchor.data.sha256 !== merged.sha256 || !isMerged(anchor.data.meta)) {
      return failure("MIGRATION_STALE", "Legacy migration merged source metadata changed during selection", { file: merged.path });
    }
  }
  const ownedPaths = new Set<string>();
  for (const binding of baseline.artifacts) {
    const preparedTarget = legacy === null ? binding.target : legacy.prepare(binding.owner).targetFile;
    // The legacy session returns a platform-normalized file identity. Keep
    // the original declaration's spelling when it identifies that same file;
    // a whitespace-truncated legacy graph cache still uses the YAML reader.
    const target = pathIdentity(projectPathToAbsolute(project, preparedTarget)) ===
      pathIdentity(projectPathToAbsolute(project, binding.target)) ? binding.target : preparedTarget;
    const identity = pathIdentity(projectPathToAbsolute(project, target));
    if (ownedPaths.has(identity)) return failure("SOURCE_INVALID", "Legacy artifact path has multiple actual owners", { file: target });
    ownedPaths.add(identity);
    const state = await readBytes({ scope: { root: project.cwd }, path: target });
    if (!state.ok) return state;
    if (state.data.state === "unreadable") {
      return failure("READ_FAILED", state.data.issue.message, {
        file: target,
        issues: [state.data.issue],
      });
    }
    if (state.data.state === "absent") {
      return failure("SOURCE_MISSING", `migration artifact source is missing: ${target}`, {
        file: target,
      });
    }
    artifacts.push({ path: target, sha256: state.data.sha256, owner: binding.owner });
  }
  const knownDocuments = new Set(baseline.documents.map((document) => document.file));
  const auxiliaryFiles: NonNullable<Specs.Snapshot["migration"]>["auxiliaryFiles"] = [];
  const docsRoot = path.join(project.cwd, "project-docs", "docs");
  const visit = async (directory: string): Promise<Protocol.Result<null>> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return success(null);
      return failure("READ_FAILED", `cannot enumerate migration source: ${errorMessage(error)}`, {
        file: directory,
      });
    }
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        return failure("INVALID_PATH", `migration source contains symlink: ${absolute}`, { file: absolute });
      }
      if (entry.isDirectory()) {
        const nested = await visit(absolute);
        if (!nested.ok) return nested;
        continue;
      }
      if (!entry.isFile()) continue;
      const relative = path.relative(docsRoot, absolute).replace(/\\/g, "/");
      if (relative.endsWith(".md") && knownDocuments.has(relative)) continue;
      const projectPath = `project-docs/docs/${relative}`;
      const bytes = await fs.promises.readFile(absolute);
      auxiliaryFiles.push({ path: projectPath, sha256: sha256Bytes(bytes) });
    }
    return success(null);
  };
  const scanned = await visit(docsRoot);
  if (!scanned.ok) return scanned;
  artifacts.sort((left, right) => compareStr(left.path, right.path));
  auxiliaryFiles.sort((left, right) => compareStr(left.path, right.path));
  return success({ artifacts, auxiliaryFiles });
}

function lifecycleDomainHash(domain: string, value: unknown): string {
  return createHash("sha256").update(domain,"utf8").update(Buffer.from([0])).update(canonicalJson(value),"utf8").digest("hex");
}
function repositoryObservation(cwd:string): Protocol.Result<{available:boolean;head:string|null;branchRef:string|null}> {
  const root=runGitSync(cwd,["rev-parse","--show-toplevel"]);
  if(root.error!==undefined)return failure("GIT_FAILED",root.error.message,{file:cwd});
  if(root.status!==0)return /not a git repository/i.test(root.stderr)?success({available:false,head:null,branchRef:null}):failure("GIT_FAILED",root.stderr,{file:cwd});
  if(pathIdentity(root.stdout.trim())!==pathIdentity(cwd))return failure("PROJECT_NOT_READY","project directory belongs to another repository",{file:cwd});
  const head=runGitSync(cwd,["rev-parse","--verify","-q","HEAD"]);
  if(head.error!==undefined||head.status!==0&&head.status!==1)return failure("GIT_FAILED","cannot read version repository HEAD",{file:cwd});
  const commit=head.status===0?head.stdout.trim():null;
  if(commit!==null&&!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit))return failure("SOURCE_INVALID","repository HEAD is invalid",{file:cwd});
  const branch=runGitSync(cwd,["symbolic-ref","-q","HEAD"]);
  if(branch.error!==undefined||branch.status!==0&&branch.status!==1)return failure("GIT_FAILED","cannot read version repository branch",{file:cwd});
  return success({available:true,head:commit,branchRef:branch.status===0?branch.stdout.trim():null});
}
function gitObservation(cwd:string): Protocol.Result<{head:string;branchRef:string|null}> {
  const state=repositoryObservation(cwd);if(!state.ok)return state;
  return state.data.available&&state.data.head!==null?success({head:state.data.head,branchRef:state.data.branchRef}):failure("PROJECT_NOT_READY","version repository has no current commit",{file:cwd});
}
async function migrationCandidates(project:Protocol.ProjectContext,hostCommit:string):Protocol.AsyncResult<MigrationArtifactCandidates>{
  const tracked=runGitSync(project.cwd,["ls-files","--stage","-z"]);
  if(tracked.error!==undefined||tracked.status!==0)return failure("GIT_FAILED","cannot read migration tracked source paths");
  const entries:MigrationArtifactCandidates["entries"]=[],seen=new Set<string>();
  for(const row of tracked.stdout.split("\0").filter(Boolean)){
    const match=/^(100644|100755) ([0-9a-f]+) 0\t(.+)$/.exec(row);
    if(match===null)return failure("SOURCE_INVALID","migration source is not a regular stage-0 file");
    const target=match[3]!;
    if(target==="project-docs"||target.startsWith("project-docs/")||target===".ait"||target.startsWith(".ait/"))continue;
    const parts=target.split("/");
    if(target.includes("\\")||target.includes("\0")||path.posix.isAbsolute(target)||parts.some((part)=>part===""||part==="."||part===".."||part===".git"))
      return failure("INVALID_PATH","migration tracked path is invalid",{file:target});
    const identity=pathIdentity(projectPathToAbsolute(project,target));if(seen.has(identity))return failure("SOURCE_INVALID","migration paths alias",{file:target});seen.add(identity);
    const state=await readBytes({scope:{root:project.cwd},path:target});if(!state.ok)return state;
    if(state.data.state==="unreadable")return failure("READ_FAILED",state.data.issue.message,{issues:[state.data.issue]});
    if(state.data.state==="absent")return failure("SOURCE_MISSING","tracked migration file is absent",{file:target});
    const stat=await fs.promises.lstat(projectPathToAbsolute(project,target));
    if(!stat.isFile()||stat.isSymbolicLink())return failure("INVALID_PATH","migration source is not a regular file",{file:target});
    entries.push({path:target,sha256:state.data.sha256,mode:stat.mode&0o7777,byteLength:state.data.bytes.byteLength});
  }
  entries.sort((a,b)=>compareStr(a.path,b.path));
  return success({hostCommit,entries,fingerprint:lifecycleDomainHash("ait-migration-source-directory/2",{hostCommit,entries})});
}
async function collectMigrationPreflight(
  project: Protocol.ProjectContext,
  options: { checkActivity?: boolean } = {},
): Protocol.AsyncResult<MigrationPreflightDetail> {
  let hasMergedVersion: boolean | undefined;
  if (options.checkActivity !== false) {
    const states = await listVersionMetaStates(project);
    if (!states.ok) return states;
    hasMergedVersion = states.data.some(({ meta }) => isMerged(meta));
    const active = activeVersionsFromMeta(states.data.map(({ meta }) => ({ version: meta.version, meta })));
    if (active.length > 0) {
      const code = active.length === 1 ? "ACTIVE_VERSION_EXISTS" : "ACTIVE_VERSION_CONFLICT";
      return failure(code, "migration requires no active version: " + active.join(", "));
    }
    if (states.data.length > 0 && !hasMergedVersion) {
      return failure("PROJECT_NOT_READY", "migration requires a merged baseline");
    }
  }
  const baseline=await readMutationSnapshot({project,version:{kind:"baseline"}});if(!baseline.ok)return baseline;
  const { profile: sourceProfile, graphSchema } = baseline.data.semantic;
  if (graphSchema === "ait-specgraph/2") return failure("MIGRATION_UNSUPPORTED", "The current baseline already uses direct TEST ownership");
  if (sourceProfile === "spec-evolution/1" && hasMergedVersion === false) {
    return failure("MIGRATION_UNSUPPORTED", "Graph conversion requires an already merged original Node graph");
  }
  const configuration=await readConfiguration({project,profile:sourceProfile});if(!configuration.ok)return configuration;
  const sources=await readArtifactSources(project,baseline.data.semantic);if(!sources.ok)return sources;
  const host=gitObservation(project.cwd);if(!host.ok)return host;
  const docs=gitObservation(path.dirname(project.docsRoot));if(!docs.ok)return docs;
  for(const [name,cwd]of[["host",project.cwd],["docs",path.dirname(project.docsRoot)]]as const){
    const status=runGitSync(cwd,["status","--porcelain=v1","--untracked-files=all"]);
    if(status.error!==undefined||status.status!==0)return failure("GIT_FAILED","cannot read "+name+" migration worktree");
    if (status.stdout !== "") {
      return failure("PROJECT_NOT_READY", "migration requires a clean " + name + " repository");
    }
  }
  const candidates=await migrationCandidates(project,host.data.head);if(!candidates.ok)return candidates;
  const artifacts=new Map(sources.data.artifacts.map((entry)=>[pathIdentity(projectPathToAbsolute(project,entry.path)),entry]));
  if(artifacts.size!==sources.data.artifacts.length)return failure("SOURCE_INVALID","migration artifacts have duplicate owners");
  for(const candidate of candidates.data.entries){const identity=pathIdentity(projectPathToAbsolute(project,candidate.path)),owned=artifacts.get(identity);
    if(owned!==undefined&&owned.sha256!==candidate.sha256)return failure("MIGRATION_STALE","migration artifact differs from its selected baseline",{file:candidate.path});
    artifacts.set(identity,owned===undefined?{path:candidate.path,sha256:candidate.sha256,owner:null}:{...owned,path:candidate.path});}
  const all=[...artifacts.values()].sort((a,b)=>compareStr(a.path,b.path));
  try{readRepositories(project.cwd);}catch(error){return caughtFailure(error,"migration repository configuration is unavailable");}
  return success({result:{protocol:"spec-migration/1",sourceProfile,targetProfile:"spec-evolution/1",eligible:true,
    ...(sourceProfile === "spec-evolution/1" ? { sourceGraphSchema: "ait-specgraph/1" as const } : {}),
    targetGraphSchema: "ait-specgraph/2",
    baselineFingerprint:baseline.data.revision,baselineRevision:baseline.data.revision,configurationRevision:configuration.data.fingerprint,
    hostCommit:host.data.head,docsCommit:docs.data.head},baseline:baseline.data,
    artifacts:all,auxiliaryFiles:sources.data.auxiliaryFiles,artifactCandidates:candidates.data});
}
export async function readMigrationPreflight(input:{project:Protocol.ProjectContext}):Protocol.AsyncResult<MigrationPreflight>{
  try{if(!exactJson(input,["project"]))return failure("USAGE_ERROR","migration preflight requires only project");
    const project=validateProjectContext(input.project);if(!project.ok)return project;
    const result=await collectMigrationPreflight(project.data);return result.ok?success(result.data.result):result;
  }catch(error){return caughtFailure(error,"readMigrationPreflight failed");}
}
async function historicalVersionBinding(project:Protocol.ProjectContext,meta:VersionMeta):Protocol.AsyncResult<VersionBinding>{
  const docsCwd=path.dirname(project.docsRoot),ref=meta.revert_anchor?.docs_ref;
  if(!isMerged(meta)||ref===undefined||ref==="")return failure("SOURCE_MISSING","historical version has no document anchor");
  const tag = ref.startsWith("refs/tags/") ? ref : "refs/tags/" + ref;
  const target=runGitSync(docsCwd,["rev-parse","--verify",tag+"^{commit}"]);
  if(target.error!==undefined||target.status!==0)return failure("SOURCE_MISSING","historical document anchor cannot be resolved");
  const commit=target.stdout.trim();const saved=committedVersionMetadata(docsCwd,commit,meta.version);if(!saved.ok)return saved;
  if(canonicalJson(saved.data.meta)!==canonicalJson(meta))return failure("SOURCE_INVALID","historical metadata differs from its saved document commit");
  return success({docsCommit:commit,hostCommit:meta.code_result,docsAnchor:ref});
}

function validationPolicy(configuration: Awaited<ReturnType<typeof readConfiguration>> & { ok: true }): Specs.ValidationPolicy {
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
async function materializeOpeningMutation(baseline: OpeningStorageSources, semantic: Specs.Snapshot, operation: "open" | "read", delta = false):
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

/** Use the effective baseline index without loading inherited specification bodies. */
async function prepareDeltaOpening(project: Protocol.ProjectContext, version: Protocol.VersionId,
  baseline: IndexedView): Protocol.AsyncResult<{ view: IndexedView; writes: Foundation.WriteSet }> {
  const ref: Protocol.VersionRef = { kind: "version", id: version };
  const layout = versionLayout(ref, false);
  if (baseline.business.continuation !== undefined) {
    return failure("SOURCE_INVALID", "Baseline has a working continuation selection", { file: layout.retiringPath });
  }
  const profile = baseline.physical.find(({ path }) => path === PROFILE_PATH);
  if (profile?.before.state !== "loaded") return failure("SOURCE_MISSING", "Opening project profile is absent", { file: PROFILE_PATH });
  const physical: IndexedView["physical"] = [profile];
  const paths = [layout.graphPath, layout.indexPath, layout.historyPath!, layout.retiringPath];
  for (const file of paths) {
    const current = await readBytes({ scope: { root: project.cwd }, path: file });
    if (!current.ok) return current;
    if (current.data.state === "unreadable") return failure("READ_FAILED", current.data.issue.message, { file, issues: [current.data.issue] });
    if (current.data.state !== "absent") return failure("MUTATION_CONFLICT", "Version storage path is already occupied", { file });
    physical.push({ path: file, before: { state: "absent" } });
  }
  const retiring = encodeRetiringRecord({ schema: "ait-spec-retiring/1", slices: [] });
  if (!retiring.ok) return retiring;
  const changes = [writeForBytes(layout.retiringPath, { state: "absent" }, retiring.data)];
  const deltaBase = { index: baseline.index, graph: baseline.graph };
  const candidate = { project, version: ref, ...deltaBase, deltaBase, projection: "indexed/1" as const,
    documents: [], origins: [], scope: { ids: [], files: [] }, business: { retiring: [] }, history: null,
    policy: baseline.policy, profileState: baseline.profileState,
    physical: physical.map((entry): IndexedView["physical"][number] => entry.path === layout.retiringPath
      ? { path: entry.path, before: { state: "loaded", sha256: sha256Bytes(retiring.data) } } : entry) };
  const revisions = hashIndexedRevisions(candidate);
  return revisions.ok ? success({ view: { ...candidate, ...revisions.data }, writes: { scope: { root: project.cwd }, changes } }) : revisions;
}

async function prepareMigrationWorkingVersion(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  migration: { protocol: "spec-migration/1"; baselineFingerprint: Protocol.Sha256 };
}): Protocol.AsyncResult<PreparedWorkingVersion> {
  const versionRef: Protocol.VersionRef = { kind: "version", id: input.version };
  if (
    input.migration.protocol !== "spec-migration/1" ||
    !SHA256_PATTERN.test(input.migration.baselineFingerprint)
  ) {
    return failure("USAGE_ERROR", "migration must carry a valid spec-migration/1 baseline fingerprint", {
      field: "migration",
    });
  }
  const preflight = await collectMigrationPreflight(input.project, { checkActivity: false });
  if (!preflight.ok) return preflight;
  if (preflight.data.result.baselineFingerprint !== input.migration.baselineFingerprint) {
    return failure("MIGRATION_STALE", "migration baselineFingerprint does not match the current immutable source", {
      field: "migration.baselineFingerprint",
    });
  }
  const migrationBaseline = preflight.data.baseline;
  const targetConfiguration = await readConfiguration({ project: input.project, profile: "spec-evolution/1" });
  if (!targetConfiguration.ok) return targetConfiguration;
  const semantic = migrationSemantic({
    baseline: migrationBaseline,
    version: versionRef,
    fingerprint: preflight.data.result.baselineFingerprint,
    hostCommit: preflight.data.result.hostCommit,
    docsCommit: preflight.data.result.docsCommit,
    configurationRevision: preflight.data.result.configurationRevision,
    artifacts: preflight.data.artifacts,
    auxiliaryFiles: preflight.data.auxiliaryFiles,
  });
  if (!semantic.ok) return semantic;
  const opening = await materializeOpeningMutation({ ...migrationBaseline, policy: validationPolicy(targetConfiguration) }, semantic.data, "open");
  return opening.ok ? success({ ...opening.data, baseline: migrationBaseline, migrationPreflight: preflight.data }) : opening;
}

function activeVersionsFromMeta(
  records: readonly { version: string; meta: VersionMeta }[],
): string[] {
  return records
    .filter(({ meta }) => !isMerged(meta))
    .map(({ version }) => version)
    .sort(compareVersionIds);
}

function compareVersionIds(left: string, right: string): number {
  const a = /^v(\d+)\.(\d+)$/.exec(left);
  const b = /^v(\d+)\.(\d+)$/.exec(right);
  if (a !== null && b !== null) {
    const major = Number(a[1]) - Number(b[1]);
    if (major !== 0) return major;
    return Number(a[2]) - Number(b[2]);
  }
  return compareStr(left, right);
}

async function listVersionMetaIds(
  project: Protocol.ProjectContext,
): Protocol.AsyncResult<Protocol.VersionId[]> {
  const directory = path.join(project.metaRoot, "versions");
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isEnoent(error)) return success([]);
    return failure("READ_FAILED", `cannot enumerate version metadata: ${errorMessage(error)}`, {
      file: directory,
    });
  }
  return success(entries.filter(entry => entry.isFile() && entry.name.endsWith(".yaml"))
    .map(entry => entry.name.slice(0, -".yaml".length)).filter(version => VERSION_ID_PATTERN.test(version))
    .sort(compareVersionIds));
}

async function listVersionMetaStates(
  project: Protocol.ProjectContext,
): Protocol.AsyncResult<VersionMetaState[]> {
  const versions = await listVersionMetaIds(project); if (!versions.ok) return versions;
  const states: VersionMetaState[] = [];
  for (const version of versions.data) {
    const state = await readVersionMetaState(project, version);
    if (!state.ok) return state;
    states.push(state.data);
  }
  states.sort((left, right) => compareVersionIds(left.meta.version, right.meta.version));
  return success(states);
}

function legacyVersionState(
  root: ProjectRoot,
  meta: VersionMeta,
): VersionState {
  const index = (() => {
    try {
      return new IndexManager(root).loadVersionIndex(meta.version);
    } catch (error) {
      if (error instanceof VersionIndexError) {
        return parseWithDefaults(VersionIndexSchema, {
          version_name: meta.version,
          status: "developing",
          chunks: [],
          commits: [],
        });
      }
      if (error instanceof IndexError) throw error;
      throw error;
    }
  })();
  return {
    version: meta.version,
    title: meta.title,
    basedOn: meta.dependencies.based_on,
    phase: meta.phase as Protocol.Phase,
    revision: versionProjectionRevision(meta),
    createdAt: meta.created_at,
    mergedAt: meta.merged_at,
    binding: {
      docsCommit: meta.docs_commit,
      hostCommit: meta.code_result,
      docsAnchor: meta.revert_anchor?.docs_ref ?? null,
      codeBase: meta.code_base,
    },
    pending: [],
    confirmationToken: meta.confirmed_plan?.input_fingerprint ?? null,
    interfaceReview: null,
    chunkStates: index.chunks.map((entry) => ({
      id: entry.id,
      layer: entry.id.startsWith("[PRD]-") ? "prd" : entry.id.startsWith("[FSD]-") ? "fsd" : "tdd",
      state: entry.state,
      action: entry.action,
    })),
  };
}

/** Resolve the graph format from the actual version or inherited graph file. */
async function readStatusGraphFormat(project: Protocol.ProjectContext, meta: VersionMeta): Protocol.AsyncResult<boolean> {
  const seen = new Set<Protocol.VersionId>();
  let selected = meta;
  while (!seen.has(selected.version)) {
    seen.add(selected.version);
    const file = versionLayout({ kind: "version", id: selected.version }, false).graphPath;
    const read = await readBytes({ scope: { root: project.cwd }, path: file });
    if (!read.ok) return read;
    if (read.data.state === "unreadable") return failure("READ_FAILED", read.data.issue.message, { file });
    if (read.data.state === "loaded") {
      const decoded = decodeRecord({ format: "json", bytes: read.data.bytes });
      if (!decoded.ok) return failure("SOURCE_INVALID", decoded.error, { file });
      const value = decoded.data.value;
      if (value === null || typeof value !== "object" || !("schema" in value) ||
          (value.schema !== "ait-specgraph/1" && value.schema !== "ait-specgraph/2")) {
        return failure("SOURCE_INVALID", "Version graph has an unsupported format", { file });
      }
      return success(value.schema === "ait-specgraph/2");
    }
    const parent = selected.dependencies.based_on;
    if (selected.storage_format !== "delta/1" || parent === null) {
      return failure("SOURCE_MISSING", "Version graph format source is missing", { file });
    }
    const version = validateVersionId(parent);
    if (!version.ok) return failure("SOURCE_INVALID", "Version graph parent identity is invalid", { file });
    const bound = await readVersionMetaState(project, version.data);
    if (!bound.ok) return bound.code === "VERSION_NOT_FOUND"
      ? failure("SOURCE_MISSING", "The bound specification parent version is missing", { file: metaProjectPath(version.data) }) : bound;
    if (!isMerged(bound.data.meta)) return failure("SOURCE_INVALID", "Version graph parent was not merged", { file: bound.data.path });
    selected = bound.data.meta;
  }
  return failure("SOURCE_INVALID", "Version graph ancestry contains a cycle", { file: metaProjectPath(selected.version) });
}

async function lightweightNewVersionState(
  project: Protocol.ProjectContext,
  meta: VersionMeta,
): Protocol.AsyncResult<VersionState> {
  const lifecycle = meta.lifecycle;
  if (lifecycle === undefined) {
    return failure("SOURCE_MISSING", `version lifecycle is missing: ${meta.version}`);
  }
  const history = await readLayerCurrentHistory(project, meta.version);
  if (!history.ok) return history;
  const checked = validateLifecycleAgainstHistory(lifecycle, history.data);
  if (!checked.ok) return checked;
  if (isMerged(meta) && lifecycle.protocol === "spec-lifecycle/2" &&
      (meta.docs_commit !== null || meta.revert_anchor?.docs_ref !== meta.version ||
        meta.revert_anchor.code_result !== meta.code_result ||
        meta.code_result !== null && !GIT_COMMIT_PATTERN.test(meta.code_result))) {
    return failure("SOURCE_INVALID", "Merged version metadata has an inconsistent document or code binding", {
      file: metaProjectPath(meta.version),
    });
  }
  const phase = meta.phase as Protocol.Phase;
  let ordinary: Parameters<typeof projectChunkStates>[3];
  if (!isMerged(meta) && phaseRank(phase) < phaseRank("tdd-confirm") && meta.projection === "indexed/1" &&
      lifecycle.protocol === "spec-lifecycle/2" && lifecycle.committedBatchIds.length > 0) {
    const committed = new Set(lifecycle.committedBatchIds), invalidated = new Set(lifecycle.invalidatedBatchIds);
    const affected = history.data?.batches.some(batch => {
      const stage = batch.validation.stage;
      return (stage === "prd" || stage === "fsd" || stage === "tdd") &&
        phaseRank(phase) < phaseRank(phaseForLayer(stage, true)) && committed.has(batch.id) && !invalidated.has(batch.id) &&
        batch.changes.decisions.length > 0;
    });
    if (affected) {
      const record = await readLayerStateRecord(project, meta.version, history.data, undefined, "stored");
      if (!record.ok) return record;
      if (record.data.kind === "current") {
        const { state } = record.data.capture;
        if (state.base.revision !== lifecycle.baseRevision) {
          return failure("SOURCE_INVALID", "Layer current base does not match the version lifecycle", { field: "base.revision" });
        }
        if (state.base.configurationRevision === undefined && state.confirmations?.some(({ layer }) =>
          phaseRank(phase) < phaseRank(phaseForLayer(layer, true)))) {
          const direct = await readStatusGraphFormat(project, meta);
          if (!direct.ok) return direct;
          if (direct.data) ordinary = { phase, confirmations: state.confirmations };
        }
      }
    }
  }
  const binding = { docsCommit: meta.docs_commit, hostCommit: meta.code_result, docsAnchor: meta.revert_anchor?.docs_ref ?? null };
  return success({
    version: meta.version,
    title: meta.title,
    basedOn: meta.dependencies.based_on,
    phase: meta.phase as Protocol.Phase,
    revision: lifecycle.mutationRevision,
    createdAt: meta.created_at,
    mergedAt: meta.merged_at,
    binding: { ...binding, codeBase: meta.code_base },
    pending: [],
    confirmationToken: null,
    interfaceReview: null,
    chunkStates: projectChunkStates(lifecycle, history.data, meta.projection, ordinary),
  });
}

async function mergedVersionState(project: Protocol.ProjectContext, meta: VersionMeta, includeReviewContext: boolean): Protocol.AsyncResult<VersionState> {
  const projected=await lightweightNewVersionState(project,meta); if(!projected.ok||!includeReviewContext)return projected;
  const snapshot=await readMutationSnapshot({project,version:{kind:"version",id:meta.version}});if(!snapshot.ok)return snapshot;
  const records=await readInterfaceReviewRecords({project,version:meta.version,snapshot:snapshot.data.semantic});if(!records.ok)return records;
  const context=buildInterfaceReviewContext({snapshot:snapshot.data.semantic,existing:records.data.records});if(!context.ok)return context;
  const reviewed=evaluateInterfaceReview({context:context.data,existing:records.data.records});if(!reviewed.ok)return reviewed;
  return success({...projected.data,interfaceReview:reviewed.data.status,interfaceReviewContext:context.data});
}
async function newVersionState(input: {
  project: Protocol.ProjectContext;
  meta: VersionMeta;
  includeReviewContext: boolean;
  snapshot?: Specs.MutationSnapshot;
  frozenStart?: true;
}): Protocol.AsyncResult<VersionState> {
  const lifecycle = input.meta.lifecycle;
  if (lifecycle === undefined) {
    return failure("SOURCE_MISSING", `spec-evolution metadata has no lifecycle: ${input.meta.version}`, {
      field: "lifecycle",
    });
  }
  const snapshotResult = input.snapshot === undefined
    ? await readMutationSnapshot({
        project: input.project,
        version: { kind: "version", id: input.meta.version },
      })
    : checkedMutationSnapshot(input.snapshot, "version-start");
  if (!snapshotResult.ok) return snapshotResult;
  if (input.frozenStart === true) {
    if (
      input.snapshot === undefined || input.meta.phase !== "empty" || isMerged(input.meta) ||
      snapshotResult.data.history !== null ||
      snapshotResult.data.semantic.continuation !== undefined ||
      (lifecycle.protocol !== "spec-lifecycle/2" || lifecycle.baseRevision !== snapshotResult.data.revision) ||
      lifecycle.committedBatchIds.length !== 0 || lifecycle.invalidatedBatchIds.length !== 0 ||
      !sameProjectContext(snapshotResult.data.semantic.project, input.project) ||
      !sameVersionRef(snapshotResult.data.semantic.version, { kind: "version", id: input.meta.version })
    ) {
      return failure("SOURCE_INVALID", "frozen version.open result is not its complete empty start snapshot");
    }
  } else if (input.snapshot !== undefined) {
    return failure("SOURCE_INVALID", "current version state must read its actual mutation snapshot");
  }
  if (snapshotResult.data.revision !== lifecycle.mutationRevision) {
    return failure("STALE_INPUT", `version lifecycle revision is stale: ${input.meta.version}`, {
      field: "lifecycle.mutationRevision",
      retryable: true,
    });
  }
  const historyCheck = validateLifecycleAgainstHistory(lifecycle, snapshotResult.data.history);
  if (!historyCheck.ok) return historyCheck;
  const layerRecord = input.frozenStart === true ? success<LayerStateRecord | null>(null)
    : await readLayerStateRecord(input.project, input.meta.version, snapshotResult.data.history);
  if (!layerRecord.ok) return layerRecord;
  const working = layerRecord.data?.kind === "current" ? layerRecord.data.capture.state : null;
  if (working !== null && (lifecycle.protocol !== "spec-lifecycle/2" || working.base.revision !== lifecycle.baseRevision))
    return failure("SOURCE_INVALID", "layer current base does not match the version lifecycle", { field: "base.revision" });
  const migration = snapshotResult.data.semantic.migration;
  const ordinary = working !== null && input.meta.projection === "indexed/1" &&
    snapshotResult.data.semantic.graphSchema === "ait-specgraph/2" && migration === undefined
    ? { phase: input.meta.phase as Protocol.Phase, confirmations: working.confirmations ?? [] } : undefined;
  const chunkStates = projectChunkStates(lifecycle, snapshotResult.data.history, input.meta.projection, ordinary);
  const pendingMigration = migrationPending(snapshotResult.data.semantic);
  if (!pendingMigration.ok) return pendingMigration;
  const migrationSelection = readMigrationArtifactSelection({ snapshot: snapshotResult.data.semantic });
  if (!migrationSelection.ok) return migrationSelection;
  const requiredMigrationArtifacts = new Set(migrationSelection.data.requiredPaths);
  const latestBatch = snapshotResult.data.history?.batches.at(-1);
  let specificationPending: Protocol.Issue[] = working === null ? [] : working.pending;
  if (working === null && latestBatch !== undefined) {
    const report = validateSpec({
      snapshot: snapshotResult.data.semantic,
      validation: latestBatch.validation,
    });
    if (!report.ok) return report;
    specificationPending = report.data.issues.filter((issue) => issue.code === "SPEC_PENDING");
  }
  const pending: Protocol.Issue[] = [
    ...specificationPending,
    ...currentContinuation(snapshotResult.data.semantic).pending.map((origin): Protocol.Issue => ({
      code: "SPEC_PENDING", severity: "warning", chunk: origin.root, file: origin.file,
      field: "continuation.origins",
      message: `Original ${origin.layer} file ${origin.file} requires an explicit continuation decision (${origin.id}).`,
    })),
    ...pendingMigration.data.sourceIds.map((chunk): Protocol.Issue => ({
      code: "MIGRATION_SOURCE_PENDING",
      message: `migration source ${chunk} has no current disposition`,
      severity: "block",
      chunk,
    })),
    ...pendingMigration.data.artifacts.map((file): Protocol.Issue => ({
      code: "MIGRATION_ARTIFACT_PENDING",
      message: `migration artifact ${file} has no current disposition`,
      severity: "block",
      file,
    })),
    ...pendingMigration.data.auxiliary.map((file): Protocol.Issue => ({
      code: "MIGRATION_AUXILIARY_PENDING",
      message: `migration auxiliary ${file} has no current disposition`,
      severity: "block",
      file,
    })),
  ];
  if (input.frozenStart !== true && working === null) {
    // A complete VersionState includes current pending obligations. This
    // business reader also validates the version's required lifecycle source;
    // it reads metadata directly and does not recurse through VersionState.
    const { readPendingLayerImpacts } = await import("../new-model/model-manager.js");
    const impacts = await readPendingLayerImpacts({
      project: input.project,
      version: input.meta.version,
    });
    if (!impacts.ok) return impacts;
    for (const issue of impacts.data) pending.push(issue);
  }
  const uniquePending = new Map(pending.map((issue) => [canonicalJson(issue), issue]));
  const currentPending = [...uniquePending.entries()]
    .sort(([left], [right]) => compareStr(left, right))
    .map(([, issue]) => issue);
  let interfaceReview: InterfaceReviewStatus | null = null;
  let interfaceReviewContext: InterfaceReviewContext | undefined;
  if (snapshotResult.data.semantic.chunks.some((chunk) => chunk.layer === "fsd")) {
    const records = input.frozenStart === true
      ? { ok: true as const, data: { records: [] } }
      : await readInterfaceReviewRecords({
          project: input.project,
          version: input.meta.version,
          snapshot: snapshotResult.data.semantic,
        });
    if (!records.ok) return records;
    const context = buildInterfaceReviewContext({
      snapshot: snapshotResult.data.semantic,
      existing: records.data.records,
    });
    if (!context.ok) {
      return failure("SOURCE_INVALID", context.error, {
        issues: context.details?.issues ?? [{
          code: context.code,
          message: context.error,
          severity: "block",
        }],
      });
    }
    const evaluated = evaluateInterfaceReview({
      context: context.data,
      existing: records.data.records,
    });
    if (!evaluated.ok) {
      return failure("SOURCE_INVALID", evaluated.error, {
        issues: evaluated.details?.issues ?? [{
          code: evaluated.code,
          message: evaluated.error,
          severity: "block",
        }],
      });
    }
    interfaceReview = evaluated.data.status;
    if (input.includeReviewContext) interfaceReviewContext = context.data;
  }
  const projected: VersionState = {
    version: input.meta.version,
    title: input.meta.title,
    basedOn: input.meta.dependencies.based_on,
    phase: input.meta.phase as Protocol.Phase,
    revision: snapshotResult.data.revision,
    createdAt: input.meta.created_at,
    mergedAt: input.meta.merged_at,
    binding: {
      docsCommit: input.meta.docs_commit,
      hostCommit: input.meta.code_result,
      docsAnchor: input.meta.revert_anchor?.docs_ref ?? null,
      codeBase: input.meta.code_base,
    },
    pending: currentPending,
    confirmationToken: null,
    ...(migration === undefined ? {} : {
      migration: {
        protocol: "spec-migration/1" as const,
        baselineFingerprint: migration.baselineFingerprint,
        pendingSourceIds: pendingMigration.data.sourceIds,
        pendingArtifacts: pendingMigration.data.artifacts,
        pendingAuxiliaryFiles: pendingMigration.data.auxiliary,
        observation: migration.observation,
        artifactStates: migration.artifactStates.filter((entry) => requiredMigrationArtifacts.has(entry.sourcePath)),
      },
    }),
    interfaceReview,
    ...(interfaceReviewContext === undefined ? {} : { interfaceReviewContext }),
    chunkStates,
  };
  return input.frozenStart === true ? success(projected) :
    projectFinalVersionState(input.project, input.meta, projected);
}

const sessionIndexSchema = z.object({
  documents: z.array(z.object({ file: z.string(), sha256: z.string() }).strict()),
  chunks: z.array(z.object({ id: z.string(), file: z.string(), title: z.string(), summary: z.string().nullable(),
    startLine: z.number(), range: SpecsChunkRangeSchema }).strict()),
}).strict();

async function readSessionBaselineEmpty(project: Protocol.ProjectContext): Protocol.AsyncResult<boolean> {
  const file = versionLayout({ kind: "baseline" }, false).indexPath;
  const read = await readBytes({ scope: { root: project.cwd }, path: file });
  if (!read.ok) return read;
  if (read.data.state === "absent") return success(true);
  if (read.data.state === "unreadable") return failure("READ_FAILED", read.data.issue.message, { file, issues: [read.data.issue] });
  const decoded = decodeRecord({ format: "yaml", bytes: read.data.bytes });
  if (!decoded.ok) return failure("SOURCE_INVALID", decoded.error, { file });
  const value = decoded.data.value;
  if (value !== null && typeof value === "object" && "schema" in value && value.schema === "ait-spec-index/1") {
    const { schema: _schema, projection, documents, chunks, ...unknownFields } = value;
    if (Object.keys(unknownFields).length !== 0 || (projection !== undefined && projection !== "indexed/1") ||
        !Array.isArray(documents) || !Array.isArray(chunks)) {
      return failure("SOURCE_INVALID", "Baseline index envelope is invalid", { file });
    }
    const index = sessionIndexSchema.safeParse({ documents, chunks });
    if (!index.success) return failure("SOURCE_INVALID", "Baseline index rows are invalid", { file });
    const encoded = encodeIndexedIndex(index.data, projection);
    if (!encoded.ok) return failure("SOURCE_INVALID", encoded.error, { file });
    if (projection !== undefined && !Buffer.from(encoded.data).equals(Buffer.from(read.data.bytes)))
      return failure("SOURCE_INVALID", "Baseline index is not in its recorded projection's canonical format", { file });
    return success(index.data.chunks.length === 0);
  }
  const index = BaselineIndexSchema.safeParse(value);
  return index.success ? success(index.data.chunks.length === 0) : failure("SOURCE_INVALID", "Baseline index is invalid", { file });
}

function projectSessionOrigins(sources: Pick<Specs.Snapshot, "continuation" | "retiring">): Protocol.Result<PendingOriginView[]> {
  const resolved = new Set(sources.continuation?.resolutions.map(({ originId }) => originId));
  const slices = new Map(sources.retiring.map(slice => [slice.id, slice]));
  const pending: PendingOriginView[] = [];
  for (const origin of sources.continuation?.origins ?? []) {
    if (resolved.has(origin.id)) continue;
    const slice = slices.get(origin.sourceSliceId);
    const document = slice?.documents.find(entry => entry.file === origin.file);
    const owner = slice?.chunks.find(chunk => chunk.id === origin.root && chunk.role === "root");
    const bindings = slice?.artifacts.filter(entry => entry.owner === origin.root && (entry.tdd ?? owner?.file) === origin.file) ?? [];
    if (slice === undefined || document === undefined || document.sha256 !== origin.documentSha256 ||
        bindings.length !== (origin.layer === "tdd" ? 1 : 0)) {
      return failure("SOURCE_INVALID", "Pending origin does not bind to its original document and artifact facts", { file: origin.file, chunk: origin.root });
    }
    const binding = bindings[0];
    pending.push({ id: origin.id, status: "pending-origin", version: { ...origin.sourceVersion }, source_revision: origin.sourceRevision,
      slice_id: origin.sourceSliceId, root_id: origin.root, file: origin.file, layer: origin.layer, document_sha256: origin.documentSha256,
      isolation: { kind: origin.isolation.kind, provider_roots: [...origin.isolation.providerRoots] },
      chunks: document.chunks.map(range => ({ id: range.id, file: origin.file, document_sha256: document.sha256, range: { ...range } })),
      artifact: binding === undefined ? null : { tdd_root: binding.owner, target_file: binding.target },
      caused_by: { base_revision: origin.trigger.baseRevision, changes_sha256: origin.trigger.changesSha256, layer: origin.trigger.layer } });
  }
  return success(pending.sort((left, right) => compareStr(left.id, right.id)));
}

async function readSessionOrigins(project: Protocol.ProjectContext, meta: VersionMeta): Protocol.AsyncResult<PendingOriginView[]> {
  const version = { kind: "version" as const, id: meta.version };
  const file = versionLayout(version, false).retiringPath;
  const raw = await readBytes({ scope: { root: project.cwd }, path: file });
  if (!raw.ok) return raw;
  if (raw.data.state === "absent") return success([]);
  if (raw.data.state === "unreadable") return failure("READ_FAILED", raw.data.issue.message, { file, issues: [raw.data.issue] });
  const decoded = decodeRecord({ format: "json", bytes: raw.data.bytes });
  if (!decoded.ok) return failure("SOURCE_INVALID", decoded.error, { file });
  const value = decoded.data.value;
  if (value === null || typeof value !== "object" || !("schema" in value) ||
      !["ait-spec-retiring/1", "ait-spec-retiring/2", "ait-retirement-decisions/1"].includes(String(value.schema))) {
    return failure("SOURCE_INVALID", "Pending origin storage has an invalid envelope", { file });
  }
  if (!("continuation" in value)) return success([]);
  const continuation = SpecsSpecContinuationSchema.safeParse(value.continuation);
  if (!continuation.success) return failure("SOURCE_INVALID", "Pending origin decisions are invalid", { file });
  const resolved = new Set(continuation.data.resolutions.map(item => item.originId));
  if (continuation.data.origins.every(origin => resolved.has(origin.id))) return success([]);
  if (meta.projection === "indexed/1") {
    const indexed = await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } });
    return indexed.ok ? projectSessionOrigins(indexed.data.business) : indexed;
  }
  const semantic = await readSpecSnapshot({ project, version });
  return semantic.ok ? projectSessionOrigins(semantic.data) : semantic;
}

async function readSessionFacts(project: Protocol.ProjectContext): Protocol.AsyncResult<SessionFacts> {
  const active = await readLayerActiveVersion(project);
  if (!active.ok && active.code !== "NO_ACTIVE_VERSION") return active;
  const baseline = await readSessionBaselineEmpty(project);
  if (!baseline.ok) return baseline;
  const counts: SessionFacts["counts"] = {
    prd: { working: 0, staged: 0, committed: 0 },
    fsd: { working: 0, staged: 0, committed: 0 },
    tdd: { working: 0, staged: 0, committed: 0 },
  };
  if (!active.ok) return success({ version: null, phase: null, counts, baselineEmpty: baseline.data, pendingOrigins: [] });
  const selected = await readVersionMetaState(project, active.data.version);
  if (!selected.ok) return selected;
  const meta = selected.data.meta;
  const state = meta.lifecycle === undefined ? success(legacyVersionState({ cwd: project.cwd, root: path.dirname(project.docsRoot),
    docs: project.docsRoot, meta: project.metaRoot }, meta)) : await lightweightNewVersionState(project, meta);
  if (!state.ok) return state;
  for (const chunk of state.data.chunkStates) counts[chunk.layer][chunk.state]++;
  const pending = meta.lifecycle === undefined ? success<PendingOriginView[]>([]) : await readSessionOrigins(project, meta);
  if (!pending.ok) return pending;
  return success({ version: meta.version, phase: state.data.phase, counts, baselineEmpty: baseline.data, pendingOrigins: pending.data });
}

interface DetailedVersionSnapshotInput {
  project: Protocol.ProjectContext;
  version?: Protocol.VersionId;
  includeReviewContext?: boolean;
}
interface SessionSnapshotInput { project: Protocol.ProjectContext; projection: "session"; }

export function readVersionSnapshot(input: SessionSnapshotInput): Protocol.AsyncResult<SessionFacts>;
export function readVersionSnapshot(input: DetailedVersionSnapshotInput): Protocol.AsyncResult<VersionState>;
export async function readVersionSnapshot(input: DetailedVersionSnapshotInput | SessionSnapshotInput):
Protocol.AsyncResult<VersionState | SessionFacts> {
  try {
    if (input !== null && typeof input === "object" && "projection" in input) {
      if (!exactJson(input, ["project", "projection"]) || input.projection !== "session")
        return failure("USAGE_ERROR", "session snapshot requires project and projection=session");
      const project = validateProjectContext(input.project);
      return project.ok ? await readSessionFacts(project.data) : project;
    }
    if(input===null||typeof input!=="object"||Array.isArray(input)||Object.keys(input).some((key)=>!["project","version","includeReviewContext"].includes(key))||!("project"in input))
      return failure("USAGE_ERROR","version snapshot has unknown or missing fields");
    const project = validateProjectContext(input.project);
    if (!project.ok) return project;
    if (input.includeReviewContext !== undefined && typeof input.includeReviewContext !== "boolean") {
      return failure("USAGE_ERROR", "includeReviewContext must be boolean", {
        field: "includeReviewContext",
      });
    }
    let selected: VersionMetaState | undefined;
    if (input.version !== undefined) {
      const version = validateVersionId(input.version);
      if (!version.ok) return version;
      const state = await readVersionMetaState(project.data, version.data);
      if (!state.ok) return state;
      selected = state.data;
    } else {
      const active = await readLayerActiveVersion(project.data); if (!active.ok) return active;
      const state = await readVersionMetaState(project.data, active.data.version); if (!state.ok) return state;
      selected = state.data;
    }
    if (selected === undefined) return failure("INTERNAL_ERROR", "selected version metadata vanished");
    if (selected.meta.lifecycle === undefined) {
      const root: ProjectRoot = {
        cwd: project.data.cwd,
        root: path.dirname(project.data.docsRoot),
        docs: project.data.docsRoot,
        meta: project.data.metaRoot,
      };
      return success(legacyVersionState(root, selected.meta));
    }
    if (isMerged(selected.meta)) {
      return mergedVersionState(project.data, selected.meta, input.includeReviewContext === true);
    }
    return newVersionState({
      project: project.data,
      meta: selected.meta,
      includeReviewContext: input.includeReviewContext === true,
    });
  } catch (error) {
    return caughtFailure(error, "readVersionSnapshot failed");
  }
}

export async function readVersionHistory(input: {
  project: Protocol.ProjectContext;
}): Protocol.AsyncResult<{ versions: VersionState[] }> {
  try {
    if(!exactJson(input,["project"]))return failure("USAGE_ERROR","version history requires only project");
    const project = validateProjectContext(input?.project);
    if (!project.ok) return project;
    const states = await listVersionMetaStates(project.data);
    if (!states.ok) return states;
    const versions: VersionState[] = [];
    const root: ProjectRoot = {
      cwd: project.data.cwd,
      root: path.dirname(project.data.docsRoot),
      docs: project.data.docsRoot,
      meta: project.data.metaRoot,
    };
    for (const state of states.data) {
      if (state.meta.lifecycle === undefined) {
        versions.push(legacyVersionState(root, state.meta));
        continue;
      }
      if (isMerged(state.meta)) {
        const projected = await lightweightNewVersionState(project.data, state.meta);
        if (!projected.ok) return projected;
        versions.push(projected.data);
        continue;
      }
      const projected = await newVersionState({
        project: project.data,
        meta: state.meta,
        includeReviewContext: false,
      });
      if (!projected.ok) return projected;
      versions.push(projected.data);
    }
    return success({ versions });
  } catch (error) {
    return caughtFailure(error, "readVersionHistory failed");
  }
}

function committedVersionMetadata(cwd: string, commit: string, version: string): Protocol.Result<{
  meta: VersionMeta; bytes: Uint8Array; metadataPath: string;
}> {
  const layout = versionMetadataLayout({ version }); if (!layout.ok) return layout;
  const tree = runGitSync(cwd, ["ls-tree", "-z", commit, "--", layout.data.docsPath]);
  if (tree.error !== undefined) return failure("GIT_FAILED", "cannot inspect committed metadata type");
  const member = tree.stdout.split("\0").filter(Boolean);
  if (tree.status !== 0 || member.length === 0) return failure("SOURCE_MISSING", "registered commit has no metadata object", { file: layout.data.docsPath });
  if (member.length !== 1 || !/^(?:100644|100755) blob (?:[0-9a-f]{40}|[0-9a-f]{64})\t/.test(member[0]!) ||
      member[0]!.slice(member[0]!.indexOf("\t") + 1) !== layout.data.docsPath) {
    return failure("SOURCE_INVALID", "committed metadata is not an ordinary fixed-path file", { file: layout.data.docsPath });
  }
  const result = runGitSync(cwd, ["cat-file", "blob", commit + ":" + layout.data.docsPath], {
    env: { GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.error !== undefined) return failure("GIT_FAILED", "cannot read committed version metadata: " + errorMessage(result.error));
  if (result.status !== 0) return failure("SOURCE_MISSING", "registered commit has no version metadata", { file: layout.data.docsPath });
  const bytes = new Uint8Array(Buffer.from(result.stdout, "utf8"));
  const oid = member[0]!.slice(member[0]!.indexOf(" blob ") + 6, member[0]!.indexOf("\t"));
  const exactBlob = createHash(oid.length === 40 ? "sha1" : "sha256")
    .update(Buffer.from(`blob ${bytes.byteLength}\0`, "utf8")).update(bytes).digest("hex");
  // A valid UTF-8 result must round-trip to the exact committed blob. Lossy
  // decoding or any changed NUL/newline/bytes cannot masquerade as raw history.
  if (exactBlob !== oid) return failure("SOURCE_INVALID", "committed metadata bytes do not match their exact Git blob", { file: layout.data.docsPath });
  const decoded = decodeRecord({ format: "yaml", bytes }); if (!decoded.ok) return decoded;
  const parsed = VersionMetaSchema.safeParse(decoded.data.value);
  if (!parsed.success || parsed.data.version !== version) return failure("SOURCE_INVALID", "committed metadata version does not match its fixed path", { file: layout.data.docsPath });
  if (parsed.data.lifecycle?.protocol === "spec-lifecycle/2" && !SpecEvolutionVersionMetaSchema.safeParse(decoded.data.value).success) {
    return failure("SOURCE_INVALID", "committed spec-evolution metadata is invalid", { file: layout.data.docsPath });
  }
  return success({ meta: parsed.data, bytes, metadataPath: layout.data.docsPath });
}

/** Read the registrations in docs HEAD and their direct local tag targets. */
export async function readPublicationSnapshot(input: { project: Protocol.ProjectContext }):
Protocol.AsyncResult<{ refs: PublicationRefs; tagCommits: ReadonlyMap<string, string> }> {
  try {
    if (!plainBusinessData(input) || !exactJson(input, ["project"])) return failure("USAGE_ERROR", "publication references require only project");
    const project = finalSourceMust(validateProjectContext(input.project));
    const cwd = path.dirname(project.docsRoot);
    const { head } = finalSourceMust(gitObservation(cwd));
    const directory = FINAL_ROOT.slice("project-docs/".length);
    const tree = runGitSync(cwd, ["ls-tree", "-r", "-z", head, "--", directory]);
    if (tree.error !== undefined || tree.status !== 0) return failure("GIT_FAILED", "cannot enumerate publication registrations from docs HEAD");

    const prefix = directory + "/";
    const registered = new Set<string>();
    for (const entry of tree.stdout.split("\0")) {
      const match = /^(?:100644|100755) blob [0-9a-f]+\t(.+)$/s.exec(entry);
      const file = match?.[1];
      if (file === undefined || !file.startsWith(prefix) || !file.endsWith(".json")) continue;
      const name = file.slice(prefix.length, -".json".length);
      if (VERSION_ID_PATTERN.test(name)) registered.add(name);
    }
    const docsTags = [...registered].sort(compareStr);
    const refs = { revision: lifecycleDomainHash("ait-publication-refs/1", { head, docsTags }), docsTags };
    const tagCommits = new Map<string, string>();
    if (docsTags.length === 0) return success({ refs, tagCommits });

    const tagPrefix = "refs/tags/";
    const registeredRefs = docsTags.map(name => tagPrefix + name);
    const tags = runGitSync(cwd, ["for-each-ref", "--stdin", "--format=%(refname)%00%(objecttype)%00%(objectname)%00%(symref)"], {
      input: registeredRefs.join("\n") + "\n",
    });
    if (tags.error !== undefined || tags.status !== 0) {
      return failure("GIT_FAILED", "cannot inspect registered publication tags", { file: cwd });
    }
    const targets = new Map<string, string[]>();
    for (const line of tags.stdout.split(/\r?\n/)) {
      const [ref = "", ...object] = line.split("\0");
      if (ref.startsWith(tagPrefix) && registered.has(ref.slice(tagPrefix.length))) targets.set(ref, object);
    }
    for (const name of docsTags) {
      const tag = tagPrefix + name;
      const object = targets.get(tag);
      if (object === undefined) return failure("SOURCE_MISSING", "registered publication tag is missing: " + tag, { file: tag });
      const [type, commit, symref] = object;
      if (object.length !== 3 || type !== "commit" || commit === undefined || !GIT_COMMIT_PATTERN.test(commit) || symref !== "") {
        return failure("SOURCE_INVALID", "registered publication tag does not point directly to a commit: " + tag, { file: tag });
      }
      tagCommits.set(name, commit);
    }
    return success({ refs, tagCommits });
  } catch (error) { return finalSourceError(error, "cannot read publication references"); }
}

/** Read the document tags registered by final confirmation filenames in docs HEAD. */
export async function readPublicationRefs(input: { project: Protocol.ProjectContext }): Protocol.AsyncResult<PublicationRefs> {
  const snapshot = await readPublicationSnapshot(input);
  return snapshot.ok ? success(snapshot.data.refs) : snapshot;
}

export async function backfillTags(input: { project: Protocol.ProjectContext }): Protocol.AsyncResult<BackfillRevertTagsResult> {
  try {
    if (!plainBusinessData(input) || !exactJson(input, ["project"])) return failure("USAGE_ERROR", "tag backfill requires only project");
    const project = finalSourceMust(validateProjectContext(input.project));
    const cwd = path.dirname(project.docsRoot);
    if (!finalSourceMust(repositoryObservation(cwd)).available) return success({ backfilled: [], skipped: [], git: "unavailable" });
    const states = finalSourceMust(await listVersionMetaStates(project));
    const backfilled: string[] = []; const skipped: BackfillSkip[] = [];
    for (const { meta } of states) {
      if (!isMerged(meta)) continue;
      const anchor = meta.revert_anchor?.docs_ref ?? "";
      if (anchor === "") { skipped.push({ version: meta.version, reason: "no_anchor" }); continue; }
      const name = anchor.replace(/^refs\/tags\//, "");
      if (!new RegExp("^(?:ait/)?" + meta.version.replace(".", "\\.") + "$").test(name)) return failure("SOURCE_INVALID", "historical tag name does not match its version");
      const present = runGitSync(cwd, ["show-ref", "--verify", "--quiet", "refs/tags/" + name]);
      if (present.error !== undefined || present.status !== 0 && present.status !== 1) return failure("GIT_FAILED", "cannot inspect historical tag");
      if (present.status === 0) {
        if (meta.lifecycle !== undefined) { const checked = await historicalVersionBinding(project, meta); if (!checked.ok) return checked; }
        skipped.push({ version: meta.version, reason: "tag_present" }); continue;
      }
      // A short v1 name is not evidence for a missing D. No HEAD fallback.
      if (meta.docs_commit === null || meta.docs_commit === "") { skipped.push({ version: meta.version, reason: "no_docs_commit" }); continue; }
      if (meta.lifecycle !== undefined) { skipped.push({ version: meta.version, reason: "tag_failed" }); continue; }
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(meta.docs_commit)) return failure("SOURCE_INVALID", "historical docs commit is not a full saved commit");
      const proof = committedVersionMetadata(cwd, meta.docs_commit, meta.version);
      if (!proof.ok) return proof;
      const created = runGitSync(cwd, ["tag", name, meta.docs_commit]);
      const resolved = created.error !== undefined || created.status !== 0 ? null : runGitSync(cwd, ["rev-parse", "refs/tags/" + name + "^{commit}"]);
      if (resolved !== null && resolved.error === undefined && resolved.status === 0 && resolved.stdout.trim() === meta.docs_commit) backfilled.push(meta.version);
      else skipped.push({ version: meta.version, reason: "tag_failed" });
    }
    return success({ backfilled, skipped, git: "committed" });
  } catch (error) { return finalSourceError(error, "cannot backfill historical tags"); }
}


/** Read the path list from the parent tag, independently of the working confirmation file. */
function committedFinalRecord(cwd: string, docsCommit: string, version: string): Protocol.Result<FinalConfirmationRecord | null> {
  const file = finalPath(version).slice("project-docs/".length);
  const tree = runGitSync(cwd, ["--literal-pathspecs", "ls-tree", "-z", docsCommit, "--", file]);
  if (tree.error !== undefined || tree.status !== 0) return failure("GIT_FAILED", "Cannot inspect the committed confirmation", { file });
  if (tree.stdout === "") return success(null);
  const entry = /^(?:100644|100755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t([^\0]+)\0$/.exec(tree.stdout);
  if (entry === null || entry[2] !== file) return failure("SOURCE_INVALID", "The committed confirmation is not an ordinary file", { file });
  const oid = entry[1]!;
  const blob = runGitSync(cwd, ["cat-file", "blob", oid]);
  if (blob.error !== undefined || blob.status !== 0) return failure("GIT_FAILED", "Cannot read the committed confirmation", { file });
  const bytes = Buffer.from(blob.stdout, "utf8");
  const exact = createHash(oid.length === 40 ? "sha1" : "sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  if (exact !== oid) return failure("SOURCE_INVALID", "The committed confirmation differs from its exact Git blob", { file });
  return parseFinalRecord(bytes, version, file);
}

function checkOpeningHost(project: Protocol.ProjectContext, version: string, parentCommit: string,
  artifactPaths: readonly Protocol.ProjectPath[]): Protocol.Result<null> {
  const observed = repositoryObservation(project.cwd);
  if (!observed.ok) return observed;
  const { head } = observed.data;
  if (head === null) return failure("SOURCE_MISSING", "The host repository has no HEAD for the bound parent " + version, { file: project.cwd });
  if (head === parentCommit) return success(null);
  const ancestry = runGitSync(project.cwd, ["merge-base", "--is-ancestor", parentCommit, head]);
  if (ancestry.error !== undefined || ancestry.status !== 0 && ancestry.status !== 1) {
    return failure("GIT_FAILED", "Cannot compare host HEAD with the bound parent commit " + parentCommit, { file: project.cwd });
  }
  if (ancestry.status === 1) {
    return failure("SOURCE_INVALID", "Host HEAD does not contain the code commit bound to " + version + ": " + parentCommit, { file: project.cwd });
  }
  if (artifactPaths.length === 0) return success(null);
  // Compare tree entries in one invocation, with no pathspec size limit or working-tree dependence.
  const changed = runGitSync(project.cwd, ["diff-tree", "-r", "--no-commit-id", "--name-only", "-z", "--no-renames",
    "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", parentCommit, head]);
  if (changed.error !== undefined || changed.status !== 0) {
    return failure("GIT_FAILED", "Cannot compare the committed host artifacts for " + version, { file: project.cwd });
  }
  const artifacts = new Set(artifactPaths);
  const artifact = changed.stdout.split("\0").find(file => artifacts.has(file));
  return artifact === undefined ? success(null)
    : failure("SOURCE_INVALID", "A managed artifact differs from its bound parent commit " + parentCommit, { file: artifact });
}

/** Resolve the live document baseline at the version operation boundary. */
async function openingBaseline(project: Protocol.ProjectContext, version: string,
  emptyBaseline: boolean, versions: readonly string[], managedArtifacts?: Graph["artifacts"], observedHead?: string):
Protocol.AsyncResult<{ version: string; hostCommit: string | null } | null> {
  const cwd = path.dirname(project.docsRoot);
  const observed = observedHead === undefined ? repositoryObservation(cwd) : success({ head: observedHead });
  if (!observed.ok) return observed;
  const head = observed.data.head;
  if (head === null) {
    return versions.length === 0 && emptyBaseline
      ? success(null) : failure("SOURCE_MISSING", "The populated baseline has no document repository commit");
  }
  const refs = runGitSync(cwd, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(*objectname)", "refs/tags"]);
  if (refs.error !== undefined || refs.status !== 0) return failure("GIT_FAILED", "Cannot read managed document version tags");
  const tags = new Map<string, string>();
  const known = new Set(versions);
  for (const line of refs.stdout.split(/\r?\n/).filter(Boolean)) {
    const [ref, object, peeled] = line.split("\0");
    const match = /^refs\/tags\/(?:ait\/)?(v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))$/.exec(ref ?? "");
    const id = match?.[1];
    if (id === undefined) continue;
    if (id === version) return failure("MUTATION_CONFLICT", "Version already has a document tag: " + version);
    if (!known.has(id)) continue;
    const commit = peeled || object;
    if (commit === undefined || !GIT_COMMIT_PATTERN.test(commit))
      return failure("SOURCE_INVALID", "Document version tag has an invalid object identity: " + id);
    tags.set(ref!, commit);
  }
  if (versions.length === 0 && emptyBaseline) return success(null);

  // Walk actual history, including versions that changed only their own metadata.
  const lineage = runGitSync(cwd, ["log", "--first-parent", "--format=%H", "--name-status", "--diff-filter=AM",
    "--no-renames", head, "--", ".meta/versions"]);
  if (lineage.error !== undefined || lineage.status !== 0) return failure("GIT_FAILED", "Cannot read the document baseline's version history");
  let commit: string | undefined;
  const checked = new Set<string>();
  for (const line of lineage.stdout.split(/\r?\n/).filter(Boolean)) {
    if (GIT_COMMIT_PATTERN.test(line)) { commit = line; continue; }
    const id = /^[AM]\t\.meta\/versions\/(v[0-9]+\.[0-9]+)\.yaml$/.exec(line)?.[1];
    if (id === undefined || commit === undefined || !known.has(id) || checked.has(id)) continue;
    checked.add(id);
    const saved = committedVersionMetadata(cwd, commit, id); if (!saved.ok) return saved;
    const meta = saved.data.meta;
    if (!isMerged(meta)) continue;
    const anchor = meta.revert_anchor?.docs_ref;
    const legacy = meta.lifecycle === undefined;
    const anchorTag = anchor === undefined ? undefined : anchor.startsWith("refs/tags/") ? anchor : "refs/tags/" + anchor;
    const registeredTag = anchorTag === undefined ? undefined : tags.get(anchorTag);
    const tag = registeredTag ?? (legacy ? tags.get("refs/tags/ait/" + id) : undefined);
    const legacyCommit = anchor !== undefined && GIT_COMMIT_PATTERN.test(anchor) ? anchor : meta.docs_commit;
    const boundDocs = tag ?? (legacy ? legacyCommit : null);
    if (boundDocs === null || !GIT_COMMIT_PATTERN.test(boundDocs))
      return failure("SOURCE_MISSING", "The live baseline has no resolvable document binding: " + id);
    if (!legacy && (anchor !== id || meta.revert_anchor?.code_result !== meta.code_result || boundDocs !== commit))
      return failure("SOURCE_INVALID", "The live baseline's document binding differs from its producing commit: " + id);
    if (boundDocs !== commit) {
      const bound = committedVersionMetadata(cwd, boundDocs, id); if (!bound.ok) return bound;
      if (!isMerged(bound.data.meta) || bound.data.meta.code_result !== meta.code_result)
        return failure("SOURCE_INVALID", "The saved document commit has a different version binding: " + id);
    }
    const current = await readVersionMetaState(project, id); if (!current.ok) return current;
    if (!isMerged(current.data.meta) || current.data.meta.revert_anchor?.docs_ref !== anchor || current.data.meta.code_result !== meta.code_result)
      return failure("SOURCE_INVALID", "The live baseline metadata differs from its committed binding: " + id);
    const layout = versionLayout({ kind: "baseline" }, false);
    const paths = [layout.documentsRoot, layout.indexPath, layout.graphPath, layout.retiringPath, PROFILE_PATH]
      .map(file => file.slice("project-docs/".length));
    const baselineDiff = runGitSync(cwd, ["diff", "--quiet", boundDocs, "--", ...paths], { env: { GIT_OPTIONAL_LOCKS: "0" } });
    if (baselineDiff.error !== undefined || baselineDiff.status !== 0 && baselineDiff.status !== 1)
      return failure("GIT_FAILED", "Cannot compare the working baseline with its document commit");
    if (baselineDiff.status !== 0) return failure("SOURCE_INVALID", "Working baseline differs from its producing version: " + id);
    const hostCommit = legacy ? meta.revert_anchor?.code_result ?? meta.code_result ?? meta.code_base : meta.code_result;
    if (hostCommit !== null) {
      if (!GIT_COMMIT_PATTERN.test(hostCommit)) return failure("SOURCE_INVALID", "Invalid baseline code binding: " + id);
      const host = runGitSync(project.cwd, ["cat-file", "-e", hostCommit + "^{commit}"]);
      if (host.error !== undefined) return failure("GIT_FAILED", "Cannot inspect the baseline code commit: " + id);
      if (host.status !== 0) return failure("SOURCE_MISSING", "Baseline code commit is unavailable: " + id);
      if (managedArtifacts !== undefined && !legacy) {
        const final = committedFinalRecord(cwd, boundDocs, id);
        if (!final.ok) return final;
        if (final.data !== null && final.data.schema === FINAL_SCHEMA) {
          if (final.data.result.binding.hostCommit !== hostCommit || final.data.result.binding.docsAnchor !== anchor) {
            return failure("SOURCE_INVALID", "The committed confirmation differs from the baseline binding", { file: finalPath(id) });
          }
          // The final confirmation also covers completed retirements. The verified
          // baseline graph contains the paths still managed after promotion.
          const hostState = checkOpeningHost(project, id, hostCommit, managedArtifacts.map(({ target }) => target));
          if (!hostState.ok) return hostState;
        }
      }
    }
    return success({ version: id, hostCommit });
  }
  return failure("SOURCE_MISSING", "No merged version produced the current document baseline");
}

export async function openVersion(input:{project:Protocol.ProjectContext;version:Protocol.VersionId;title?:string;
  migration?:{protocol:"spec-migration/1";baselineFingerprint:Protocol.Sha256}}):Protocol.AsyncResult<VersionState>{
  try{
    if (input === null || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).some(key => !["project", "version", "title", "migration"].includes(key)) ||
        !Object.hasOwn(input, "project") || !Object.hasOwn(input, "version")) {
      return failure("USAGE_ERROR", "openVersion has unknown or missing fields");
    }
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    if (input.title !== undefined && (typeof input.title !== "string" || input.title.includes("\0"))) {
      return failure("USAGE_ERROR", "title is invalid");
    }
    if (input.migration !== undefined && (!exactJson(input.migration, ["protocol", "baselineFingerprint"]) ||
        input.migration.protocol !== "spec-migration/1" || typeof input.migration.baselineFingerprint !== "string" ||
        !SHA256_PATTERN.test(input.migration.baselineFingerprint))) {
      return failure("USAGE_ERROR", "migration request is invalid");
    }
    const versions=await listVersionMetaIds(project.data);if(!versions.ok)return versions;
    if(versions.data.includes(version.data))return failure("MUTATION_CONFLICT","version already exists");
    const active=await readActiveVersionIdentity({project:project.data});
    if(active.ok)return failure("ACTIVE_VERSION_EXISTS","active version exists: "+active.data.version);
    if(active.code!=="NO_ACTIVE_VERSION")return active;
    const migrated = input.migration === undefined ? undefined : await prepareMigrationWorkingVersion({
      project: project.data, version: version.data, migration: input.migration,
    });
    if (migrated !== undefined && !migrated.ok) return migrated;
    const migration = migrated?.data.migrationPreflight;
    const baseline = migrated === undefined ? await readMutationSnapshot({ project: project.data, version: { kind: "baseline" },
      scope: { ids: [], files: [] } }) : undefined;
    if (baseline !== undefined && !baseline.ok) return baseline;
    const emptyBaseline = baseline === undefined
      ? migrated!.data.baseline.semantic.documents.length === 0
      : baseline.data.index.documents.length === 0;
    const baselineGraph = baseline?.data.graph;
    const parent = await openingBaseline(project.data, version.data, emptyBaseline, versions.data,
      baselineGraph?.graphSchema === "ait-specgraph/2" ? baselineGraph.artifacts : undefined, migration?.result.docsCommit);
    if (!parent.ok) return parent;
    if (migration?.result.sourceGraphSchema === "ait-specgraph/1") {
      if (parent.data === null) return failure("MIGRATION_UNSUPPORTED", "Graph conversion requires the actual merged Node baseline version");
      if (parent.data.hostCommit !== migration.result.hostCommit) {
        return failure("MIGRATION_STALE", "Graph conversion requires the code commit bound to the merged Node baseline");
      }
    }
    const host = migration !== undefined ? success({ head: migration.result.hostCommit }) :
      parent.data !== null ? success({ head: parent.data.hostCommit }) : repositoryObservation(project.data.cwd);
    if (!host.ok) return host;
    const prepared = baseline === undefined ? undefined : await prepareDeltaOpening(project.data, version.data, baseline.data);
    if (prepared !== undefined && !prepared.ok) return prepared;
    const revision = prepared === undefined ? migrated!.data.snapshot.revision : prepared.data.view.mutationRevision;
    const semanticRevision = prepared === undefined ? migrated!.data.snapshot.semantic.revision : prepared.data.view.revision;
    const createdAt = new Date().toISOString(), instanceId = randomUUID();
    const source: LayerWorkingState = { schema: "ait-layer-current/1", version: version.data, instanceId,
      epochs: { prd: 0, fsd: 0, tdd: 0 }, originalRequest: null,
      base: { path: metaProjectPath(version.data), sha256: semanticRevision, revision,
        ...(migration === undefined ? {} : { configurationRevision: migration.result.configurationRevision }) },
      semanticRevision, historyLength: 0, historyHead: null, pending: [], acceptedFiles: [] };
    const meta = parseWithDefaults(VersionMetaSchema, { version: version.data, created_at: createdAt,
      title: input.title ?? null, dependencies: { based_on: parent.data?.version ?? null }, phase: "empty", code_base: host.data.head,
      projection: "indexed/1", ...(prepared === undefined ? {} : { storage_format: "delta/1" }),
      lifecycle: { protocol: "spec-lifecycle/2", mutationRevision: revision, baseRevision: revision,
        committedBatchIds: [], invalidatedBatchIds: [] } });
    const additions:Foundation.Write[]=[];
    const add=async(relative:string,bytes:Uint8Array):Protocol.AsyncResult<null>=>{
      const state=await readBytes({scope:{root:project.data.cwd},path:relative});if(!state.ok)return state;
      if(state.data.state==="unreadable")return failure("READ_FAILED",state.data.issue.message,{issues:[state.data.issue]});
      if(state.data.state!=="absent")return failure("MUTATION_CONFLICT","version business path is already occupied",{file:relative});
      additions.push(writeForBytes(relative,{state:"absent"},bytes));return success(null);
    };
    const initial = prepared === undefined
      ? await newVersionState({ project: project.data, meta, includeReviewContext: false, snapshot: migrated!.data.snapshot, frozenStart: true })
      : success<VersionState>({ version: meta.version, phase: "empty", title: meta.title, basedOn: meta.dependencies.based_on,
        revision, createdAt, mergedAt: null, binding: { docsCommit: null, hostCommit: null, docsAnchor: null, codeBase: host.data.head },
        pending: [], confirmationToken: null, interfaceReview: null, chunkStates: [] });
    if (!initial.ok) return initial;
    for(const [relative,bytes]of[[metaProjectPath(version.data),Buffer.from(dumpModel(currentMetadata(meta)),"utf8")],
      [lifecyclePath(version.data),encodeCanonicalJson(source)]]as const){const added=await add(relative,bytes);if(!added.ok)return added;}
    if(migration!==undefined){const catalog=migration.artifactCandidates;
      const added=await add("project-docs/.meta/generation/"+version.data+"/migration-sources.json",encodeCanonicalJson({schema:"ait-migration-artifact-sources/2",version:version.data,instanceId,...catalog}));if(!added.ok)return added;}
    const writes = prepared === undefined ? migrated!.data.writes : prepared.data.writes;
    const written=await applyFileSets({fileSets:[writes,{scope:{root:project.data.cwd},changes:additions}]});
    return written.ok?initial:written;
  }catch(error){return caughtFailure(error,"openVersion failed");}
}
export async function commitVersion(input:{project:Protocol.ProjectContext;version:Protocol.VersionId}):Protocol.AsyncResult<{committed:Protocol.ChunkId[];changes:string[]}>{
  try{if(!exactJson(input,["project","version"]))return failure("USAGE_ERROR","commitVersion requires project and version");
    const project=validateProjectContext(input.project);if(!project.ok)return project;const version=validateVersionId(input.version);if(!version.ok)return version;
    const metadata=await readVersionMetaState(project.data,version.data);if(!metadata.ok)return metadata;
    const phase=metadata.data.meta.phase as Protocol.Phase;
    const layer=(["prd","fsd","tdd"]as const).find((item)=>phase===phaseForLayer(item,false));
    if(layer===undefined)return failure("PHASE_NOT_OPEN","standalone commit is not open in this phase");
    const snapshot=await readMutationSnapshot({project:project.data,version:{kind:"version",id:version.data}});if(!snapshot.ok)return snapshot;
    const proposal=await prepareVersionProgress({project:project.data,version:version.data,before:snapshot.data,working:snapshot.data,layer,expectedPhase:phase,nextPhase:phase,commit:"pending"});if(!proposal.ok)return proposal;
    const written=await applyFileSets({fileSets:[proposal.data.writes]});return written.ok?success({committed:proposal.data.committed,changes:proposal.data.changes}):written;
  }catch(error){return caughtFailure(error,"commitVersion failed");}
}

const FINAL_ROOT = "project-docs/.meta/spec-confirmations";
const FINAL_SCHEMA = "ait-final-confirmation/2" as const;
const FINAL_ID = /^[A-Za-z0-9_-]{8,128}$/;
const finalHashSchema = z.string().regex(SHA256_PATTERN);
const finalIdSchema = z.string().regex(FINAL_ID);
const finalPathSchema = z.string().min(1).refine((value) =>
  !value.includes("\0") && !value.includes("\\") && !path.posix.isAbsolute(value) &&
  value.split("/").every((part) => part !== "" && part !== "." && part !== ".."));
const finalIssueSchema = z.object({
  code: z.string().min(1), message: z.string().min(1), severity: z.enum(["block", "warning"]),
  file: z.string().optional(), field: z.string().optional(), chunk: z.string().optional(),
  line: z.number().int().positive().optional(),
}).strict().transform((value): Protocol.Issue => ({
  code: value.code, message: value.message, severity: value.severity,
  ...(value.file === undefined ? {} : { file: value.file }),
  ...(value.field === undefined ? {} : { field: value.field }),
  ...(value.chunk === undefined ? {} : { chunk: value.chunk }),
  ...(value.line === undefined ? {} : { line: value.line }),
}));
const finalAcceptanceEvidenceSchema = z.object({
  id: finalIdSchema, planId: z.string().min(1), runId: z.string().min(1),
  target: z.string().min(1),
  status: z.enum(["passed", "failed", "not-run", "skipped", "stale"]),
  sourceFingerprint: finalHashSchema,
  startedAt: z.string().datetime().nullable(), finishedAt: z.string().datetime().nullable(),
  exitCode: z.number().int().nullable(), signal: z.string().nullable(),
  logRef: z.string().nullable(), reason: z.string().nullable(),
}).strict();
const finalStoredAcceptanceEvidenceSchema = finalAcceptanceEvidenceSchema.extend({
  attempt: z.number().int().positive().safe().optional(),
}).transform(({ attempt: _historicalAttempt, ...evidence }) => evidence);
const finalAcceptancePointerSchema = z.object({
  version: z.string().regex(VERSION_ID_PATTERN), recordId: finalIdSchema, payloadHash: finalHashSchema,
}).strict();
const finalAcceptanceReferenceSchema = z.object({
  schema: z.literal("acceptance-reference/1"), source: finalAcceptancePointerSchema,
  original: finalAcceptancePointerSchema, runId: z.string().min(1), target: z.string().min(1),
  sourceFingerprint: finalHashSchema, materialFingerprint: finalHashSchema, logSha256: finalHashSchema,
}).strict();
const finalRoundBindingSchema = z.object({
  schema: z.literal("ait-acceptance-round/1"), roundId: finalIdSchema, purpose: z.literal("version.confirm"),
  codeFingerprint: finalHashSchema, planId: z.string().min(1), planFingerprint: finalHashSchema,
  sourceRevision: finalHashSchema, configurationFingerprint: finalHashSchema,
  artifacts: z.array(z.object({ path: finalPathSchema, sha256: finalHashSchema }).strict()),
}).strict();
const finalRoundPointerSchema = z.object({ recordId: finalIdSchema, payloadHash: finalHashSchema }).strict();
const finalDirectSourcesSchema = z.object({ roundBinding: finalRoundPointerSchema,
  prerequisites: z.array(finalRoundPointerSchema.extend({ runId: z.string().min(1) })) }).strict();
const finalOutcomeSchema = z.object({
  ran: z.boolean(), passed: z.boolean(), exitCode: z.number().int().nullable(),
  evidence: z.array(finalAcceptanceEvidenceSchema), changedFiles: z.array(finalPathSchema),
  issues: z.array(finalIssueSchema),
}).strict();
const finalBindingSchema = z.object({
  docsCommit: z.string().nullable(), hostCommit: z.string().nullable(),
  docsAnchor: z.string().nullable(),
}).strict();
const finalAcceptancePlanSchema = z.unknown().transform((value, context): Acceptance.Plan => {
  const plan = parsedPlan(value);
  if (plan.ok) return plan.data;
  context.addIssue({ code: z.ZodIssueCode.custom, message: plan.error });
  return z.NEVER;
});
const finalSourceSchema = z.object({
  materialFingerprint: finalHashSchema, mutationRevision: finalHashSchema,
  baselineRevision: finalHashSchema, policyFingerprint: finalHashSchema,
  historyFingerprint: finalHashSchema, generationFingerprint: finalHashSchema,
  reviewFingerprint: finalHashSchema, acceptancePlanFingerprint: finalHashSchema,
  acceptanceRecordsFingerprint: finalHashSchema, artifactFingerprint: finalHashSchema,
  acceptancePlan: finalAcceptancePlanSchema.optional(),
}).strict();
const finalResultSchema = z.object({
  version: z.string().regex(VERSION_ID_PATTERN), confirmed: z.literal(true),
  confirmationToken: z.string().min(1), fingerprint: finalHashSchema,
  binding: finalBindingSchema, acceptance: finalOutcomeSchema,
}).strict();
const historicalFinalResultSchema = finalResultSchema.extend({
  acceptance: finalOutcomeSchema.extend({
    evidence: z.array(finalStoredAcceptanceEvidenceSchema),
  }),
});
function plainBusinessData(value: unknown, ancestors = new Set<object>()): boolean {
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

function finalPath(version:Protocol.VersionId):string{return FINAL_ROOT+"/"+version+".json";}
function finalDigest(domain:string,value:unknown):string{return sha256Hex(canonicalJson({protocol:"ait-final-"+domain+"/2",value}));}
class FinalSourceAbort extends Error{constructor(readonly reason:Protocol.Failure){super(reason.error);}}
function finalSourceMust<T>(value:Protocol.Result<T>):T{if(!value.ok)throw new FinalSourceAbort(value);return value.data;}
function finalSourceError(error:unknown,label:string):Protocol.Failure{if(error instanceof FinalSourceAbort)return error.reason;const result=caughtFailure(error,label);return result.ok?failure("INTERNAL_ERROR",label):result;}
const finalRecordSchema=z.object({schema:z.literal(FINAL_SCHEMA),state:z.literal("confirmed"),request:z.object({
  version:z.string().regex(VERSION_ID_PATTERN),instanceId:z.string().min(1),recordedAt:z.string().datetime(),source:finalSourceSchema,artifactPaths:z.array(finalPathSchema)
}).strict(),result:finalResultSchema,confirmation:SpecsConfirmationSchema}).strict();
export function finalConfirmationToken(request:FinalConfirmationRecord["request"],fingerprint:string):string{
  return "confirm-se1."+finalDigest("token",{version:request.version,instanceId:request.instanceId,fingerprint});
}
/** Decode old completed business results without consulting their execution records. */
function historicalFinalRecord(value:unknown,version:string):Protocol.Result<FinalConfirmationRecord>{
  if(value===null||typeof value!=="object"||Array.isArray(value))return failure("SOURCE_INVALID","historical confirmation is invalid");
  const record=value as Record<string,unknown>,request=record.request;
  if(record.schema!=="ait-final-confirmation/1"||record.state!=="confirmed"||request===null||typeof request!=="object"||Array.isArray(request))
    return failure("SOURCE_INVALID","historical confirmation is not a completed result");
  const source=request as Record<string,unknown>;
  const result=historicalFinalResultSchema.safeParse(record.result),confirmation=SpecsConfirmationSchema.safeParse(record.confirmation),facts=finalSourceSchema.safeParse(source.source);
  if(!result.success||!confirmation.success||!facts.success||source.version!==version||result.data.version!==version||
      typeof source.creationMutationId!=="string"||typeof source.recordedAt!=="string"||!z.string().datetime().safeParse(source.recordedAt).success||
      !Array.isArray(source.artifactPaths)||!source.artifactPaths.every((entry)=>finalPathSchema.safeParse(entry).success)||
      result.data.fingerprint!==facts.data.materialFingerprint||!result.data.acceptance.passed)
    return failure("SOURCE_INVALID","historical confirmation business fields are invalid");
  return success({schema:"ait-final-confirmation/1",state:"confirmed",request:{version,instanceId:source.creationMutationId,recordedAt:source.recordedAt,
    source:facts.data,artifactPaths:source.artifactPaths as string[]},result:result.data,confirmation:confirmation.data});
}
async function readFinalRecord(project:Protocol.ProjectContext,version:string):Protocol.AsyncResult<{record:FinalConfirmationRecord|null;before:Foundation.Before}>{
  const file=finalPath(version),raw=await readBytes({scope:{root:project.cwd},path:file});if(!raw.ok)return raw;
  if(raw.data.state==="absent")return success({record:null,before:{state:"absent"}});
  if(raw.data.state==="unreadable")return failure("READ_FAILED",raw.data.issue.message,{file,issues:[raw.data.issue]});
  const record = parseFinalRecord(raw.data.bytes, version, file);
  return record.ok ? success({ record: record.data, before: { state: "loaded", sha256: raw.data.sha256 } }) : record;
}

function parseFinalRecord(bytes: Uint8Array, version: string, file: string): Protocol.Result<FinalConfirmationRecord> {
  const decoded=decodeRecord({format:"json",bytes});if(!decoded.ok)return decoded;
  const parsed=finalRecordSchema.safeParse(decoded.data.value);
  if(!parsed.success){
    const historical=historicalFinalRecord(decoded.data.value,version);
    if(historical.ok)return historical;
    const issue=parsed.error.issues[0];
    return failure("SOURCE_INVALID","final confirmation record is invalid",{file,...(issue===undefined?{}:{field:issue.path.map(String).join(".")})});
  }
  const record=parsed.data;
  if(!matchesFinalAcceptancePlan(record) || record.request.version!==version||record.result.version!==version||record.result.fingerprint!==record.request.source.materialFingerprint||
      record.result.confirmationToken!==finalConfirmationToken(record.request,record.result.fingerprint)||record.result.binding.docsAnchor!==version||
      !record.result.acceptance.passed||record.result.acceptance.exitCode!==(record.result.acceptance.ran?0:null)||record.result.acceptance.evidence.length===0||
      new Set(record.request.artifactPaths).size!==record.request.artifactPaths.length||
      record.request.artifactPaths.some((entry,index)=>index>0&&compareStr(record.request.artifactPaths[index-1]!,entry)>=0))
    return failure("SOURCE_INVALID","final confirmation has inconsistent business fields",{file});
  return success(record);
}
/** The saved graph plan is part of the version confirmation and has its own canonical identity. */
function matchesFinalAcceptancePlan(record: FinalConfirmationRecord): boolean {
  const { version, source } = record.request;
  const plan = source.acceptancePlan;
  if (plan === undefined) return true;
  if (record.schema !== FINAL_SCHEMA || plan.version !== version || plan.sourceRevision !== record.confirmation.semanticRevision ||
      plan.sources.configurationFingerprint !== source.policyFingerprint || plan.fingerprint !== source.acceptancePlanFingerprint ||
      plan.reusableEvidenceIds.length !== 0 || plan.runs.length !== record.result.acceptance.evidence.length ||
      plan.issues.some(issue => issue.severity === "block")) return false;
  const { materialFingerprint, mutationRevision: _mutationRevision, historyFingerprint, ...facts } = source;
  return materialFingerprint === finalDigest("material", { version, instanceId: record.request.instanceId,
    semantic: { projection: "indexed/1", revision: plan.sourceRevision }, history: historyFingerprint, ...facts });
}

interface FinalGateFacts {
  meta: VersionMetaState;
  instanceId: string;
  validation: Specs.ValidationInput;
  acceptanceRecords: Acceptance.Records;
  plan: Acceptance.Plan | null;
  outcome: Acceptance.Outcome;
  source: FinalConfirmationSource;
  artifactPaths: string[];
  checks: Specs.EvidenceCheck[];
  validationReport: Protocol.CheckReport;
}

interface FinalFacts extends FinalGateFacts {
  snapshot: Specs.MutationSnapshot;
  baseline: Specs.MutationSnapshot | null;
  acceptanceFacts: Acceptance.CurrentAcceptanceFacts | null;
}

function finalCheck(input: Omit<Specs.EvidenceCheck, "checkFingerprint">): Specs.EvidenceCheck {
  return { ...input, checkFingerprint: finalDigest("evidence-check", input) };
}

function uniqueFinalChecks(checks: Specs.EvidenceCheck[]): Specs.EvidenceCheck[] {
  const values = new Map<string, Specs.EvidenceCheck>();
  for (const check of checks) {
    const key = check.kind + ":" + check.id;
    const previous = values.get(key);
    if (previous === undefined) values.set(key, check);
    else {
      const { checkFingerprint: _fingerprint, ...content } = previous;
      values.set(key, finalCheck({
        ...content,
        subjects: [...new Set([...previous.subjects, ...check.subjects])].sort(compareStr),
        targets: [...new Set([...previous.targets, ...check.targets])].sort(compareStr),
      }));
    }
  }
  return [...values.values()].sort((a, b) => compareStr(a.kind + ":" + a.id, b.kind + ":" + b.id));
}

function hasSelectedRetirementSource(record: object, expected: Specs.SelectedRetirementSource): boolean {
  if (!("retirementSource" in record)) return false;
  const parsed = SpecsSelectedRetirementSourceSchema.safeParse(record.retirementSource);
  return parsed.success && canonicalJson(parsed.data) === canonicalJson(expected);
}

function checkedGenerationManifest(record: Registry.Record<Registry.EvidenceVersion>): Protocol.Result<null> {
  const rebound = Registry.bindSources({ policyVersion: record.manifest.policyVersion, sources: record.manifest.sources });
  return rebound.ok && canonicalJson(rebound.data) === canonicalJson(record.manifest) && sha256Bytes(record.payload) === record.payloadHash
    ? success(null) : failure("SOURCE_INVALID", "generation record payload or complete source manifest is invalid");
}

function tddReopenInvalidations(ledger: Registry.LedgerSnapshot<Registry.EvidenceVersion>, id: string): Registry.Invalidation<Registry.EvidenceVersion>[] {
  return ledger.invalidations.filter(event => event.recordIds.includes(id));
}

function onlyTddReopenInvalidations(ledger: Registry.LedgerSnapshot<Registry.EvidenceVersion>, id: string): boolean {
  const events = tddReopenInvalidations(ledger, id);
  return events.length > 0 && events.every(event => event.reason === "Layer tdd was reopened.");
}

type CurrentGenerationEntry = GenerationRecords["deliveries"][number] | GenerationRecords["receipts"][number] | GenerationRecords["reuses"][number];

/** Current eligibility comes only from this invocation's generation reader. */
function checkedFinalGenerationRecord(generation: GenerationRecords, snapshot: Pick<Specs.Snapshot, "version" | "migration">,
  kind: "delivery" | "receipt" | "reuse", entry: CurrentGenerationEntry): Protocol.Result<Registry.Record<Registry.EvidenceVersion>> {
  const matches = generation.ledger.records.filter(record => record.id === entry.id), stored = matches[0];
  if (!entry.active || matches.length !== 1 || stored === undefined || stored.kind !== "generation" ||
      snapshot.version.kind !== "version" || stored.version !== snapshot.version.id ||
      !generation.ledger.activeIds.includes(entry.id) &&
        (snapshot.migration === undefined || !onlyTddReopenInvalidations(generation.ledger, entry.id))) {
    return failure("SOURCE_INVALID", "generation evidence is not a unique current result in its real ledger");
  }
  const manifest = checkedGenerationManifest(stored); if (!manifest.ok) return manifest;
  // The provider already decoded physically active historical formats. Only
  // the migration eligibility exception needs this extra exact payload join.
  if (generation.ledger.activeIds.includes(entry.id)) return success(stored);
  const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stored.payload)) as Record<string, unknown>;
  const persisted = payload[kind], { active: _active, ...result } = entry;
  if (payload.protocol !== "generation/1" || payload.type !== kind || persisted === null || typeof persisted !== "object" ||
      Object.entries(result).some(([key, value]) => canonicalJson((persisted as Record<string, unknown>)[key]) !== canonicalJson(value))) {
    return failure("SOURCE_INVALID", "current generation result differs from its actual stored payload");
  }
  return success(stored);
}

function sameFinalStoredRecord(left: Registry.Record<Registry.EvidenceVersion>, right: Registry.Record<Registry.EvidenceVersion>): boolean {
  const { payload: leftPayload, ...leftFields } = left, { payload: rightPayload, ...rightFields } = right;
  return canonicalJson(leftFields) === canonicalJson(rightFields) && Buffer.from(leftPayload).equals(Buffer.from(rightPayload));
}

function generationOwnsArtifact(record: { target: Protocol.ProjectPath; tdd?: Protocol.SpecFile | undefined;
  owner?: Protocol.ChunkId | undefined; ownerFile?: Protocol.SpecFile | undefined }, binding: Specs.ArtifactBinding,
  ownerFile: Protocol.SpecFile | undefined): boolean {
  if (record.target !== binding.target) return false;
  return binding.tdd === undefined
    ? ownerFile !== undefined && record.owner === binding.owner && record.ownerFile === ownerFile
    : record.tdd === binding.tdd;
}

interface FinalAcceptanceRecord {
  original: Registry.Record<Protocol.VersionId>;
  reference: Registry.Record<Protocol.VersionId> | null;
}

/** Administrative projections preserve every immutable actual execution fact. */
function sameFinalExecution(left: Acceptance.Evidence, right: Acceptance.Evidence): boolean {
  const { sourceFingerprint: _leftSource, reason: _leftReason, ...leftExecution } = left;
  const { sourceFingerprint: _rightSource, reason: _rightReason, ...rightExecution } = right;
  return canonicalJson(leftExecution) === canonicalJson(rightExecution);
}

function checkedFinalAcceptanceRecord(records: Acceptance.Records, version: string, item: Acceptance.Evidence):
Protocol.Result<FinalAcceptanceRecord> {
  const ledger = records.ledger, inherited = records.inherited?.filter(entry => entry.evidence.id === item.id) ?? [];
  if (ledger.version !== version || ledger.kind !== "acceptance" || inherited.length > 1)
    return failure("SOURCE_INVALID", "acceptance evidence belongs to another ledger or repeats its inherited identity");
  const carried = inherited[0], matches = ledger.records.filter(record => record.id === (carried?.reference.id ?? item.id));
  const physical = matches[0];
  if (matches.length !== 1 || physical === undefined || physical.kind !== "acceptance" || physical.schema !== "acceptance/1" || physical.version !== version ||
      carried !== undefined && (!sameFinalStoredRecord(physical, carried.reference) ||
        canonicalJson(carried.evidence) !== canonicalJson(item)))
    return failure("SOURCE_INVALID", "acceptance evidence is not a unique result or reference in its real ledger");
  const physicalManifest = checkedGenerationManifest(physical); if (!physicalManifest.ok) return physicalManifest;
  const original = carried?.original ?? physical;
  if (original.kind !== "acceptance" || original.schema !== "acceptance/1" || original.id !== item.id)
    return failure("SOURCE_INVALID", "acceptance projection differs from its original execution identity");
  const manifest = checkedGenerationManifest(original); if (!manifest.ok) return manifest;
  const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(original.payload)) as Record<string, unknown>;
  const evidence = finalStoredAcceptanceEvidenceSchema.safeParse(payload.evidence);
  if (payload.schema !== "ait-acceptance-result/1" || !evidence.success || evidence.data.id !== original.id ||
      !sameFinalExecution(evidence.data, item) ||
      (evidence.data.logRef === null ? payload.logSha256 !== undefined && payload.logSha256 !== null :
        typeof payload.logSha256 !== "string" || !SHA256_PATTERN.test(payload.logSha256)))
    return failure("SOURCE_INVALID", "acceptance evidence differs from its actual stored result");
  if (carried === undefined) {
    if (canonicalJson(evidence.data) !== canonicalJson(item) &&
        (ledger.activeIds.includes(item.id) || !onlyTddReopenInvalidations(ledger, item.id)))
      return failure("SOURCE_INVALID", "acceptance result has no eligible source projection");
    return success({ original, reference: null });
  }
  const reference = finalAcceptanceReferenceSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(physical.payload)));
  if (!reference.success || reference.data.original.version !== original.version || reference.data.original.recordId !== original.id ||
      reference.data.original.payloadHash !== original.payloadHash || reference.data.runId !== item.runId ||
      reference.data.target !== item.target || reference.data.sourceFingerprint !== item.sourceFingerprint ||
      payload.materialFingerprint !== undefined && payload.materialFingerprint !== reference.data.materialFingerprint ||
      reference.data.logSha256 !== payload.logSha256 || item.status !== "passed" || evidence.data.status !== "passed" ||
      !physical.manifest.sources.some(source => source.kind === "command" && source.id === "acceptance-run:" + item.runId &&
        source.state === "loaded" && source.sha256 === reference.data.sourceFingerprint) ||
      !physical.manifest.sources.some(source => source.kind === "command" && source.id === "acceptance-material:" + item.runId &&
        source.state === "loaded" && source.sha256 === reference.data.materialFingerprint))
    return failure("SOURCE_INVALID", "acceptance reference does not bind its current projection and original execution");
  return success({ original, reference: physical });
}

/** Carry only the exact original result already qualified by Acceptance. */
function qualifiedFinalAcceptance(facts: FinalFacts | IndexedFinalFacts, records: Acceptance.Records, item: Acceptance.Evidence,
  stored: FinalAcceptanceRecord): boolean {
  if (stored.reference !== null) return records.ledger.activeIds.includes(stored.reference.id);
  const current = facts.acceptanceFacts;
  const migration = "view" in facts ? facts.view.business.migration : facts.snapshot.semantic.migration;
  if (migration === undefined || current === null ||
      !current.currentPlan?.reusableEvidenceIds.includes(item.id) ||
      !onlyTddReopenInvalidations(records.ledger, item.id)) return false;
  const originals = current.records.evidence.filter(entry => entry.id === item.id);
  const originalRecords = current.records.ledger.records.filter(record => record.id === item.id);
  return originals.length === 1 && canonicalJson(originals[0]) === canonicalJson(item) && originalRecords.length === 1 &&
    sameFinalStoredRecord(originalRecords[0]!, stored.original) && canonicalJson(tddReopenInvalidations(current.records.ledger, item.id)) ===
      canonicalJson(tddReopenInvalidations(records.ledger, item.id));
}

function finalAcceptanceRecordIdentity(record: Registry.Record<Protocol.VersionId>): unknown {
  return { id: record.id, kind: record.kind, schema: record.schema, version: record.version,
    recordedAt: record.recordedAt, payloadHash: record.payloadHash, manifest: record.manifest };
}

function finalAcceptanceRecordFingerprint(stored: FinalAcceptanceRecord): Protocol.Sha256 {
  return stored.reference === null ? stored.original.payloadHash : finalDigest("acceptance-reference", {
    reference: finalAcceptanceRecordIdentity(stored.reference), original: finalAcceptanceRecordIdentity(stored.original),
  });
}

function finalAcceptanceRecordsFingerprint(evidence: Acceptance.Evidence[], records: Acceptance.Records): string {
  const ledger = records.ledger;
  return finalDigest("acceptance", evidence.map(entry => {
    const inherited = records.inherited?.find(item => item.evidence.id === entry.id);
    if (inherited !== undefined) return { evidence: entry,
      original: finalAcceptanceRecordIdentity(inherited.original), reference: finalAcceptanceRecordIdentity(inherited.reference) };
    const stored = ledger.records.find(record => record.id === entry.id);
    return { evidence: entry, record: stored === undefined ? null : { payloadHash: stored.payloadHash, manifest: stored.manifest.fingerprint },
      ...(stored === undefined || ledger.activeIds.includes(entry.id) ? {} : { qualification: {
        record: { id: stored.id, kind: stored.kind, schema: stored.schema, version: stored.version,
          recordedAt: stored.recordedAt, payloadHash: stored.payloadHash, manifest: stored.manifest },
        invalidations: tddReopenInvalidations(ledger, entry.id),
      } }) };
  }));
}

function finalIndexedView(current: Specs.MutationSnapshot, historyFingerprint: Specs.HistoryFingerprint): Protocol.Result<IndexedView> {
  const snapshot = current.semantic;
  const index: Index = { documents: snapshot.documents.map(({ file, sha256 }) => ({ file, sha256 })), chunks: [] };
  const ranges = new Map(snapshot.documents.flatMap(document => document.chunks.map(range => [range.id, range] as const)));
  const nodes: IndexedView["graph"]["nodes"] = [];
  for (const { id, file, title, summary, startLine, layer, role, containingChunk } of snapshot.chunks) {
    const range = ranges.get(id);
    if (range === undefined) return failure("SOURCE_MISSING", "Final indexed chunk has no recorded document range", { file, chunk: id });
    index.chunks.push({ id, file, title, summary, startLine, range });
    nodes.push({ id, file, layer, role, containingChunk });
  }
  const { graphSchema, edges, artifacts, testCoverage, interfaceExports, dependencyUses, retiring, continuation, migration } = snapshot;
  const { deltaBase } = current.storage;
  const physical: IndexedView["physical"] = current.storage.entries.filter(entry => entry.key.role !== "document")
    .map(entry => ({ path: entry.path, before: entry.state === "loaded" ? { state: "loaded", sha256: entry.sha256 } : { state: "absent" } }));
  return success({
    project: snapshot.project, version: snapshot.version, projection: "indexed/1", index,
    ...(deltaBase === undefined ? {} : { deltaBase }),
    graph: { ...(graphSchema === undefined ? {} : { graphSchema }), nodes, edges, artifacts, testCoverage, interfaceExports, dependencyUses },
    documents: [], scope: { ids: [], files: [] }, physical, origins: [],
    business: { retiring, ...(continuation === undefined ? {} : { continuation }), ...(migration === undefined ? {} : { migration }) },
    revision: snapshot.revision, mutationRevision: current.revision, storageFingerprint: current.storage.fingerprint,
    historyFingerprint, history: current.history, profileState: current.profileState, policy: current.policy,
  });
}

async function finalReviewChecks(project: Protocol.ProjectContext, version: Protocol.VersionId,
  snapshot: Specs.Snapshot | IndexedView): Protocol.AsyncResult<Specs.EvidenceCheck[]> {
  if ("index" in snapshot) {
    const reviewed = await readInterfaceReviewFacts({ project, version, snapshot });
    if (!reviewed.ok) return reviewed;
    const { status, records } = reviewed.data;
    if (status.state !== "valid") return failure("INTERFACE_REVIEW_REQUIRED", "final interface review is not valid", { issues: status.issues });
    const targets = new Map(records.map(record => [record.target_chunk, record]));
    const required = new Set(status.required_targets);
    if (targets.size !== records.length || required.size !== status.required_targets.length ||
        targets.size !== required.size || status.valid_targets.length !== required.size ||
        new Set(status.valid_targets).size !== required.size ||
        status.valid_targets.some(target => !required.has(target)) || records.some(record => !required.has(record.target_chunk))) {
      return failure("SOURCE_INVALID", "Saved interface review does not identify every required current result exactly once");
    }
    return success(status.required_targets.map(target => {
      const record = targets.get(target)!;
      return finalCheck({ id: "review-" + finalDigest("review", record), kind: "review",
        subjects: [record.target_chunk], targets: [], runId: null, status: "valid",
        recordFingerprint: record.record_fingerprint, sourceFingerprint: record.source_fingerprint });
    }));
  }
  const review = await readInterfaceReviewRecords({ project, version, snapshot });
  if (!review.ok) return review;
  const context = buildInterfaceReviewContext({ snapshot, existing: review.data.records });
  if (!context.ok) return context;
  const reviewed = evaluateInterfaceReview({ context: context.data, existing: review.data.records });
  if (!reviewed.ok) return reviewed;
  if (reviewed.data.status.state !== "valid") return failure("INTERFACE_REVIEW_REQUIRED", "final interface review is not valid", { issues: reviewed.data.status.issues });
  const checks: Specs.EvidenceCheck[] = [];
  for (const target of context.data.targets) {
    const record = review.data.records.find(entry => entry.target_chunk === target.target_chunk && entry.source_fingerprint === target.source_fingerprint);
    if (record === undefined) return failure("INTERFACE_REVIEW_REQUIRED", "required review record is missing");
    checks.push(finalCheck({ id: "review-" + finalDigest("review", record), kind: "review",
      subjects: [target.target_chunk], targets: [], runId: null, status: "valid",
      recordFingerprint: record.record_fingerprint, sourceFingerprint: target.source_fingerprint }));
  }
  return success(checks);
}

function substantiveSnapshot(snapshot: Specs.Snapshot): unknown {
  if (snapshot.projection === "indexed/1") return { projection: snapshot.projection, revision: snapshot.revision };
  const { project: _project, version: _version, revision: _revision, migration, ...body } = snapshot;
  if (migration === undefined) return body;
  const { observation: _observation, authorizedEffects: _effects, ...material } = migration;
  return { ...body, migration: material };
}

type IndexedFinalRetirement = {
  sliceId: string;
  binding: Specs.ArtifactBinding & { tdd: Protocol.SpecFile };
  evidenceId: string;
  beforeSha256: Protocol.Sha256;
};

function finalTestInputCorrections(meta: VersionMeta, history: Specs.ChangeHistory | null):
Protocol.Result<TestInputCorrectionEffect[]> {
  if (!history?.batches.some(({ changes }) => changes.testInputCorrection !== undefined)) return success([]);
  const effective = effectiveVersionBatches({ meta, history });
  if (!effective.ok) return effective;
  const corrections: TestInputCorrectionEffect[] = [];
  for (const batch of effective.data) {
    if (batch.changes.testInputCorrection === undefined) continue;
    const effect = testInputCorrectionEffect(batch);
    if (effect === undefined) return failure("SOURCE_INVALID", "Recorded test input correction has invalid scope");
    corrections.push(effect);
  }
  return success(corrections);
}

function checkFinalTestInputCorrection(input: {
  effect: TestInputCorrectionEffect;
  generation: GenerationRecords;
  design: Pick<Specs.Snapshot, "version" | "migration">;
  hashes: ReadonlyMap<Protocol.ProjectPath, Protocol.Sha256 | null>;
}): Protocol.Result<Specs.EvidenceCheck> {
  const { effect, generation, design, hashes } = input;
  const { owner, inputFile, inputSha256, testOwner, testFile, testSha256 } = effect.correction;
  if (hashes.get(inputFile) !== inputSha256) {
    return failure("GENERATION_INVALID", "Retained test input is missing or differs from its recorded bytes", { file: inputFile, chunk: owner });
  }
  const targetsOldTest = (entry: Pick<GenerationRecords["deliveries"][number], "active" | "artifactAction" | "version" | "owner" | "ownerFile" | "target">) =>
    entry.active && entry.artifactAction === "delete" && sameVersionRef(entry.version, design.version) &&
    entry.owner === testOwner && entry.ownerFile === effect.file && entry.target === testFile;
  const deliveries = generation.deliveries.filter((entry) => targetsOldTest(entry) && entry.beforeArtifactSha256 === testSha256);
  const [delivery] = deliveries;
  const receipts = generation.receipts.filter((entry) => entry.artifactAction === "delete" && targetsOldTest(entry) &&
    entry.artifactState === "absent" && entry.beforeArtifactSha256 === testSha256 && entry.deliveryId === delivery?.id);
  const [receipt] = receipts;
  if (deliveries.length !== 1 || delivery === undefined || receipts.length !== 1 || receipt === undefined || hashes.get(testFile) !== null) {
    return failure("GENERATION_INVALID", "The corrected outer TEST has no current source-bound delete receipt", { file: testFile, chunk: testOwner });
  }
  const storedDelivery = checkedFinalGenerationRecord(generation, design, "delivery", delivery);
  if (!storedDelivery.ok) return storedDelivery;
  const stored = checkedFinalGenerationRecord(generation, design, "receipt", receipt);
  if (!stored.ok) return stored;
  if (!sameCoverageField(storedDelivery.data.manifest, stored.data.manifest)) {
    return failure("SOURCE_INVALID", "The correction delete receipt differs from its actual delivery sources", { file: testFile, chunk: testOwner });
  }
  return success(finalCheck({ id: receipt.id, kind: "retirement", subjects: [testOwner], targets: [testFile],
    runId: null, status: "valid", recordFingerprint: stored.data.payloadHash, sourceFingerprint: stored.data.manifest.fingerprint }));
}

type FinalArtifactFact = { path: Protocol.ProjectPath; sha256: Protocol.Sha256 | null };

function finalArtifactFingerprint(artifacts: readonly FinalArtifactFact[], corrections: readonly Specs.EvidenceCheck[]): Protocol.Sha256 {
  return corrections.length === 0 ? finalDigest("artifacts", artifacts) :
    finalDigest("artifacts", { artifacts, corrections: uniqueFinalChecks([...corrections]) });
}

async function collectFinalArtifactFacts(input: {
  project: Protocol.ProjectContext;
  design: Pick<Specs.Snapshot, "version" | "migration" | "retiring" | "artifacts"> &
    { chunks: readonly Pick<Specs.NodeFact, "id" | "file">[] };
  selectedRetirements: ReturnType<typeof currentContinuation>["selected"];
  testInputCorrections: readonly TestInputCorrectionEffect[];
  indexedRetirements?: readonly IndexedFinalRetirement[];
  generation: GenerationRecords;
  review: Specs.EvidenceCheck[];
  plan: Acceptance.Plan | null;
  readInheritedRetirements: () => ReturnType<typeof readInheritedRetirements>;
}): Protocol.AsyncResult<{ artifactPaths: Protocol.ProjectPath[]; artifactFingerprint: Protocol.Sha256; checks: Specs.EvidenceCheck[] }> {
  const checks = [...input.review];
  const correctionChecks: Specs.EvidenceCheck[] = [];
  const indexedRetirements = input.indexedRetirements ?? [];
  const artifactPaths = [...new Set([
    ...input.design.artifacts.map((binding) => binding.target),
    ...input.design.retiring.flatMap((slice) => slice.obligations.map((obligation) => obligation.target)),
    ...indexedRetirements.map(({ binding }) => binding.target),
    ...input.selectedRetirements.map((item) => item.source.target),
    ...input.testInputCorrections.flatMap(({ correction }) => [correction.inputFile, correction.testFile]),
  ])].sort(compareStr);
  const artifacts: FinalArtifactFact[] = [];
  const observedArtifacts = new Map(input.plan?.sources.artifacts.map(entry => [entry.path, entry.sha256]) ?? []);
  for (const file of artifactPaths) {
    const observed = observedArtifacts.get(file);
    if (observed !== undefined) { artifacts.push({ path: file, sha256: observed }); continue; }
    const state = await readBytes({ scope: { root: input.project.cwd }, path: file });
    if (!state.ok) return state;
    if (state.data.state === "unreadable") return failure("READ_FAILED", state.data.issue.message, { issues: [state.data.issue] });
    artifacts.push({ path: file, sha256: state.data.state === "absent" ? null : state.data.sha256 });
  }
  const ownerFiles = new Map(input.design.chunks.map(({ id, file }) => [id, file]));
  const artifactHashes = new Map(artifacts.map(({ path, sha256 }) => [path, sha256]));
  if (input.testInputCorrections.length > 0) {
    const liveMembers = new Set(input.design.chunks.map(({ id }) => id));
    const managedPaths = new Set(input.design.artifacts.map(({ target }) => pathIdentity(projectPathToAbsolute(input.project, target))));
    for (const effect of input.testInputCorrections) {
      const { owner, inputFile, testFile } = effect.correction;
      if (effect.ids.some((id) => liveMembers.has(id)) || [inputFile, testFile].some((file) =>
        managedPaths.has(pathIdentity(projectPathToAbsolute(input.project, file))))) {
        return failure("SOURCE_INVALID", "An effective test input correction still has a current affected binding", { file: effect.file, chunk: owner });
      }
      const checked = checkFinalTestInputCorrection({ effect, generation: input.generation, design: input.design, hashes: artifactHashes });
      if (!checked.ok) return checked;
      correctionChecks.push(checked.data);
    }
    checks.push(...correctionChecks);
  }
  for (const binding of input.design.artifacts) {
    const ownerFile = ownerFiles.get(binding.owner);
    const artifactHash = artifactHashes.get(binding.target);
    const receipt = input.generation.receipts.find((entry) => entry.active && entry.artifactAction === "write" &&
      generationOwnsArtifact(entry, binding, ownerFile) && entry.artifactSha256 === artifactHash);
    const reuse = input.generation.reuses.find((entry) => entry.active &&
      generationOwnsArtifact(entry, binding, ownerFile) && entry.artifactSha256 === artifactHash);
    const selected = receipt ?? reuse;
    if (selected === undefined) return failure("GENERATION_INVALID", "artifact has no current source-bound receipt or reuse: " + binding.target, {
      file: binding.target, chunk: binding.owner,
    });
    const stored = checkedFinalGenerationRecord(input.generation, input.design, receipt === undefined ? "reuse" : "receipt", selected);
    if (!stored.ok) return stored;
    checks.push(finalCheck({ id: selected.id, kind: receipt === undefined ? "reuse" : "generation",
      subjects: [binding.owner], targets: [binding.target], runId: null, status: "valid",
      recordFingerprint: stored.data.payloadHash, sourceFingerprint: stored.data.manifest.fingerprint }));
  }
  const inheritedRetirements = await input.readInheritedRetirements();
  if (!inheritedRetirements.ok) return inheritedRetirements;
  for (const slice of input.design.retiring) for (const obligation of slice.obligations) {
    const binding = slice.artifacts.find((entry) => entry.owner === obligation.owner && entry.target === obligation.target);
    const ownerFile = slice.chunks.find(({ id }) => id === obligation.owner)?.file;
    const inherited = inheritedRetirements.data.find((entry) => entry.sliceId === slice.id &&
      entry.owner === obligation.owner && entry.tdd === (binding?.tdd ?? ownerFile) && entry.target === obligation.target);
    if (inherited !== undefined) {
      // A completed inherited delete keeps its real historical evidence; it
      // does not become a new delivery or an entry in this version's ledger.
      checks.push(finalCheck({ id: inherited.receipt.id, kind: "retirement", subjects: [obligation.owner],
        targets: [obligation.target], runId: null, status: "valid",
        recordFingerprint: inherited.receiptRecord.payloadHash,
        sourceFingerprint: inherited.receiptRecord.manifest.fingerprint }));
      continue;
    }
    const receipt = binding === undefined ? undefined : input.generation.receipts.find((entry) =>
      entry.active && entry.artifactAction === "delete" && generationOwnsArtifact(entry, binding, ownerFile) &&
      (obligation.evidenceId === null || entry.id === obligation.evidenceId));
    if (receipt === undefined || artifactHashes.get(obligation.target) !== null) {
      return failure("GENERATION_INVALID", "retirement has no actual delete receipt: " + obligation.target);
    }
    const stored = checkedFinalGenerationRecord(input.generation, input.design, "receipt", receipt);
    if (!stored.ok) return stored;
    checks.push(finalCheck({ id: receipt.id, kind: "retirement", subjects: [obligation.owner],
      targets: [obligation.target], runId: null, status: "valid",
      recordFingerprint: stored.data.payloadHash, sourceFingerprint: stored.data.manifest.fingerprint }));
  }
  for (const { sliceId, binding, evidenceId, beforeSha256 } of indexedRetirements) {
    const { target, owner, tdd } = binding;
    const matchesDelete = (entry: GenerationRecords["receipts"][number]): boolean =>
      entry.active && entry.artifactAction === "delete" && entry.id === evidenceId &&
      entry.tdd === tdd && (entry.owner === undefined
        ? entry.ownerFile === undefined : entry.owner === owner && entry.ownerFile === tdd) &&
      entry.target === target && entry.beforeArtifactSha256 === beforeSha256;
    const receipts = input.generation.receipts.filter(matchesDelete);
    const inherited = inheritedRetirements.data.filter((entry) => entry.sliceId === sliceId &&
      entry.owner === owner && entry.tdd === tdd && entry.target === target && matchesDelete(entry.receipt));
    if (receipts.length + inherited.length !== 1 || artifactHashes.get(target) !== null) {
      return failure("GENERATION_INVALID", "retirement has no actual delete receipt: " + target, { file: target, chunk: owner });
    }
    const historical = inherited[0];
    const stored = historical === undefined
      ? checkedFinalGenerationRecord(input.generation, input.design, "receipt", receipts[0]!)
      : success(historical.receiptRecord);
    if (!stored.ok) return stored;
    checks.push(finalCheck({ id: evidenceId, kind: "retirement", subjects: [owner],
      targets: [target], runId: null, status: "valid",
      recordFingerprint: stored.data.payloadHash, sourceFingerprint: stored.data.manifest.fingerprint }));
  }
  for (const selected of input.selectedRetirements) {
    // Generation's current reader is the authority for its exact original
    // prepare/receipt transactions and Sources manifest. This owner joins its
    // real returned records; it does not decode a second private payload codec.
    const deliveries = input.generation.deliveries.filter((entry) => entry.active && entry.artifactAction === "delete" &&
      sameVersionRef(entry.version, input.design.version) && entry.tdd === selected.file &&
      entry.target === selected.source.target && hasSelectedRetirementSource(entry, selected.source));
    const delivery = deliveries[0];
    if (deliveries.length !== 1 || delivery === undefined) return failure("GENERATION_INVALID", "selected retirement has no unique original source-bound delivery: " + selected.source.originId, {
      file: selected.source.target, chunk: selected.source.tddRoot,
    });
    const receipts = input.generation.receipts.filter((entry) => entry.active && entry.artifactAction === "delete" &&
      entry.deliveryId === delivery.id && sameVersionRef(entry.version, input.design.version) &&
      entry.tdd === selected.file && entry.target === selected.source.target && hasSelectedRetirementSource(entry, selected.source));
    const receipt = receipts[0];
    if (receipts.length !== 1 || receipt === undefined ||
        artifactHashes.get(selected.source.target) !== null) return failure("GENERATION_INVALID", "selected retirement has no unique active actual absent receipt: " + selected.source.originId, {
      file: selected.source.target, chunk: selected.source.tddRoot,
    });
    const storedDelivery = checkedFinalGenerationRecord(input.generation, input.design, "delivery", delivery);
    if (!storedDelivery.ok) return storedDelivery;
    const stored = checkedFinalGenerationRecord(input.generation, input.design, "receipt", receipt);
    if (!stored.ok) return stored;
    if (canonicalJson(storedDelivery.data.manifest) !== canonicalJson(stored.data.manifest))
      return failure("SOURCE_INVALID", "selected retirement receipt differs from its actual delivery sources");
    checks.push(finalCheck({ id: receipt.id, kind: "retirement", subjects: [selected.source.tddRoot],
      targets: [selected.source.target], runId: null, status: "valid",
      recordFingerprint: stored.data.payloadHash, sourceFingerprint: stored.data.manifest.fingerprint }));
  }
  return success({ artifactPaths, artifactFingerprint: finalArtifactFingerprint(artifacts, correctionChecks), checks });
}

async function readFinalVersionGate(project: Protocol.ProjectContext, version: Protocol.VersionId):
Protocol.AsyncResult<VersionMetaState & { meta: VersionMeta & { lifecycle: Lifecycle } }> {
  const active = await readActiveVersionIdentity({ project });
  if (!active.ok) return active.code === "NO_ACTIVE_VERSION"
    ? failure("PHASE_NOT_OPEN", "final confirmation requires this version to be the unique active version") : active;
  if (active.data.version !== version) return failure("PHASE_NOT_OPEN",
    "final confirmation requires this version to be the unique active version");
  const meta = await readVersionMetaState(project, version);
  if (!meta.ok) return meta;
  if (meta.data.meta.lifecycle === undefined) return failure("MIGRATION_REQUIRED",
    "final confirmation requires a spec-evolution lifecycle");
  if (isMerged(meta.data.meta)) return failure("PHASE_NOT_OPEN", "merged confirmation is immutable");
  if (!["tdd-confirm", "version-confirmed"]
    .includes(meta.data.meta.phase)) return failure("PHASE_NOT_OPEN", "final confirmation requires TDD confirmation");
  return success({ ...meta.data, meta: { ...meta.data.meta, lifecycle: meta.data.meta.lifecycle } });
}

function checkFinalTestOwners(graph: Pick<Graph, "artifacts" | "testCoverage">, plan: Acceptance.Plan): Protocol.Result<null> {
  const artifactByOwner = new Map(graph.artifacts.map(binding => [binding.owner, binding.target]));
  const required = new Map(graph.testCoverage.flatMap(coverage => coverage.requiredRuns.map(run =>
    [run.id, { owner: coverage.test, scenario: run.scenario }] as const)));
  const supplied = new Set<string>();
  for (const run of plan.runs) {
    const expected = required.get(run.id);
    const target = expected === undefined ? undefined : artifactByOwner.get(expected.owner);
    if (expected === undefined || supplied.has(run.id) || run.target !== expected.owner || run.scenario !== expected.scenario ||
        target === undefined || !("targetFile" in run) || run.targetFile !== target || run.testTdd !== undefined) {
      return failure("ACCEPTANCE_PLAN_INVALID", "Configured run does not match its direct TEST owner and bound file", { chunk: run.target });
    }
    supplied.add(run.id);
  }
  if (supplied.size !== required.size) return failure("ACCEPTANCE_PLAN_INVALID", "Configured plan omits a required direct TEST run");
  return success(null);
}

async function collectFinalFacts(input: {
  project: Protocol.ProjectContext; version: string;
  configured: boolean;
  includeBaseline?: true;
  acceptancePurpose?: "version.confirm";
}, observedMeta?: Awaited<ReturnType<typeof readFinalVersionGate>> & { ok: true }): Protocol.AsyncResult<FinalFacts> {
  const meta = observedMeta ?? await readFinalVersionGate(input.project, input.version);
  if (!meta.ok) return meta;
  const snapshot = await readMutationSnapshot({ project: input.project, version: { kind: "version", id: input.version } });
  if (!snapshot.ok) return snapshot;
  const lifecycle = meta.data.meta.lifecycle;
  if (snapshot.data.semantic.profile !== "spec-evolution/1") return failure("MIGRATION_REQUIRED", "final snapshot is not spec-evolution/1");
  const continuity = continuationPhaseGate(snapshot.data.semantic, "final");
  if (!continuity.ok) return continuity;
  const selectedRetirements = currentContinuation(snapshot.data.semantic).selected;
  if(lifecycle.protocol!=="spec-lifecycle/2")return failure("MIGRATION_REQUIRED","final confirmation requires current lifecycle state");
  if(lifecycle.mutationRevision!==snapshot.data.revision)return failure("STALE_INPUT","final lifecycle source changed");
  const history = validateLifecycleAgainstHistory(lifecycle, snapshot.data.history);
  if (!history.ok) return history;
  const creation = await readLayerStateRecord(input.project, input.version, snapshot.data.history);
  if (!creation.ok) return creation;
  const state = creation.data.kind === "current" ? creation.data.capture.state : creation.data.state;
  if (state.base.revision !== lifecycle.baseRevision) return failure("SOURCE_INVALID", "version base differs from its lifecycle metadata");
  for (const layer of ["prd", "fsd", "tdd"] as const) {
    const confirmations = "confirmations" in state ? state.confirmations?.filter(record => record.layer === layer) : undefined;
    if (confirmations !== undefined && confirmations.length > 0 && confirmations.at(-1)!.invalidated) {
      return failure("CONFIRMATION_REQUIRED", "A layer's most recent confirmation was invalidated", { field: layer });
    }
    if (confirmBatches(lifecycle, snapshot.data.history, layer).length > 0) continue;
    const retained = meta.data.meta.projection === "indexed/1" && "pending" in state
      ? retainedLayerFiles(state, snapshot.data.semantic, layer) : [];
    if (retained.length === 0) return failure("CONFIRMATION_REQUIRED", "A layer has no effective confirmed design", { field: layer });
    for (const entry of retained) {
      if (entry.source.selection === undefined) continue;
      const source = await readChangedLayerSource({ project: input.project, version: input.version, source: entry.source,
        observed: snapshot.data, acceptedBatches: snapshot.data.history?.batches ?? [] });
      if (!source.ok) return source;
      if (layerFileDesignFingerprint(source.data, entry.file) !== entry.designFingerprint)
        return failure("SOURCE_INVALID", "Retained source differs from its accepted file design", { file: entry.file });
    }
  }
  let pending: Protocol.Issue[];
  if ("pending" in state) {
    pending = state.pending.filter(issue => issue.code === "IMPACT_PENDING");
  } else {
    const { readPendingLayerImpacts } = await import("../new-model/model-manager.js");
    const historical = await readPendingLayerImpacts({ project: input.project, version: input.version });
    if (!historical.ok) return historical;
    pending = historical.data;
  }
  if (pending.length > 0) return failure("IMPACT_UNRESOLVED", "final confirmation has unresolved layer impacts", { issues: pending });
  const migration = migrationPending(snapshot.data.semantic);
  if (!migration.ok) return migration;
  if (migration.data.sourceIds.length + migration.data.artifacts.length + migration.data.auxiliary.length > 0) {
    return failure("MIGRATION_INCOMPLETE", "final confirmation has unresolved migration obligations");
  }
  const migrationState = snapshot.data.semantic.migration;
  const baselineVersion = { kind: "baseline" } as const;
  let baseline: Specs.MutationSnapshot | null = null;
  let baselineRevision: Specs.MutationRevision;
  if (snapshot.data.semantic.projection === "indexed/1" && migrationState === undefined && input.includeBaseline !== true) {
    const head = await readMutationSnapshot({ project: input.project, version: baselineVersion, scope: { ids: [], files: [] } });
    if (!head.ok) return head;
    if (head.data.business.continuation !== undefined)
      return failure("SOURCE_INVALID", "baseline contains a working continuation selection", { field: "baseline.semantic.continuation" });
    baselineRevision = head.data.mutationRevision;
  } else {
    const complete = await readMutationSnapshot({ project: input.project, version: baselineVersion });
    if (!complete.ok) return complete;
    baseline = complete.data;
    if (baseline.semantic.continuation !== undefined)
      return failure("SOURCE_INVALID", "baseline contains a working continuation selection", { field: "baseline.semantic.continuation" });
    if (migrationState !== undefined && migrationState.observation.specRevision !== baseline.semantic.revision)
      return failure("MIGRATION_STALE", "migration baseline specification changed");
    baselineRevision = baseline.revision;
  }
  const validation: Specs.ValidationInput = {
    stage: "final", pendingAllowed: false, policy: snapshot.data.policy,
    required: [...new Set([
      ...snapshot.data.semantic.chunks.map((chunk) => chunk.id),
      ...(snapshot.data.semantic.migration?.sourceChunks.map((chunk) => chunk.id) ?? []),
      ...snapshot.data.semantic.retiring.flatMap((slice) => slice.obligations.map((obligation) => obligation.owner)),
      ...selectedRetirements.map((item) => item.source.tddRoot),
    ])].sort(compareStr),
  };
  const historyFingerprint = hashHistory(snapshot.data.history);
  if (!historyFingerprint.ok) return historyFingerprint;
  const indexed = snapshot.data.semantic.projection === "indexed/1"
    ? finalIndexedView(snapshot.data, historyFingerprint.data) : success<IndexedView | null>(null);
  if (!indexed.ok) return indexed;
  // The current lifecycle checks above bind accepted file design to this revision.
  // The final stage still enforces complete graph, retirement, migration and TEST obligations.
  const report = indexed.data === null ? validateSpec({ snapshot: snapshot.data.semantic, validation })
    : validateSpec({ view: indexed.data, validation });
  if (!report.ok) return report;
  if (!report.data.passed) return failure("SPEC_INVALID", "final specification does not pass", { issues: report.data.issues });
  const review = await finalReviewChecks(input.project, input.version, indexed.data ?? snapshot.data.semantic);
  if (!review.ok) return review;
  // Acceptance owns current per-run validity; consume its normal business view.
  let currentAcceptance: Acceptance.CurrentAcceptanceFacts | null = null;
  if (input.configured) {
    const current = await Acceptance.readCurrentAcceptanceFacts({ project: input.project, version: input.version,
      observed: { snapshot: snapshot.data.semantic } }, input.acceptancePurpose);
    if (!current.ok) return current;
    const actual = current.data.snapshot, expected = snapshot.data.semantic;
    if (current.data.version !== input.version || !sameProjectContext(actual.project, expected.project) ||
        !sameVersionRef(actual.version, expected.version) || actual.profile !== expected.profile ||
        actual.revision !== expected.revision) {
      return failure("STALE_INPUT", "final acceptance composition differs from the current specification snapshot");
    }
    currentAcceptance = current.data;
  }
  const generation = currentAcceptance === null
    ? await readGenerationRecords({ project: input.project,
      version: { kind: "version", id: input.version }, mode: "current", observed: { snapshot: snapshot.data.semantic } })
    : success(currentAcceptance.generation);
  if (!generation.ok) return generation;
  if (!generation.data.check.passed) return failure("GENERATION_INVALID", "final generation evidence is invalid", {
    issues: generation.data.check.issues,
  });
  const testInputCorrections = finalTestInputCorrections(meta.data.meta, snapshot.data.history);
  if (!testInputCorrections.ok) return testInputCorrections;
  const artifactFacts = await collectFinalArtifactFacts({ project: input.project, design: snapshot.data.semantic,
    selectedRetirements, testInputCorrections: testInputCorrections.data, generation: generation.data,
    review: review.data, plan: currentAcceptance?.currentPlan ?? null,
    readInheritedRetirements: () => readInheritedRetirements({ project: input.project, snapshot: snapshot.data.semantic }) });
  if (!artifactFacts.ok) return artifactFacts;
  const { artifactPaths, artifactFingerprint, checks } = artifactFacts.data;
  const records = currentAcceptance === null
    ? await Acceptance.readAcceptanceRecords({ project: input.project, version: input.version })
    : success(currentAcceptance.records);
  if (!records.ok) return records;
  let plan: Acceptance.Plan | null = null;
  if (input.configured) {
    const configuration = currentAcceptance === null
      ? await Acceptance.readAcceptanceConfiguration({ project: input.project })
      : success(currentAcceptance.configuration);
    if (!configuration.ok) return configuration;
    if (configuration.data.plan === null || !configuration.data.check.passed ||
        currentAcceptance !== null && currentAcceptance.currentPlan === null) {
      return failure("ACCEPTANCE_PLAN_REQUIRED", "a current complete acceptance configuration is required", {
        issues: configuration.data.check.issues,
      });
    }
    let planned: Protocol.Result<Acceptance.Plan>;
    if (currentAcceptance === null) {
      const sources = await Acceptance.readAcceptanceSources({ project: input.project, version: input.version,
        configuredRuns: configuration.data.plan.runs });
      if (!sources.ok) return sources;
      planned = Acceptance.planAcceptance({ version: input.version, snapshot: snapshot.data.semantic,
        affected: [], generation: generation.data, existing: records.data.evidence,
        configuredRuns: configuration.data.plan.runs, sources: sources.data });
    } else {
      // The owner has freshly rebuilt and closed all sources for this plan.
      // configured:false deliberately leaves the existing final facts plan null.
      planned = success(currentAcceptance.currentPlan!);
    }
    if (!planned.ok) return planned;
    if (planned.data.runs.length === 0 || planned.data.issues.some((entry) => entry.severity === "block") ||
        planned.data.fingerprint !== configuration.data.plan.fingerprint) return failure("ACCEPTANCE_PLAN_INVALID",
      "acceptance plan is empty, blocked, or stale", { issues: planned.data.issues });
    plan = planned.data;
    if (snapshot.data.semantic.graphSchema === "ait-specgraph/2") {
      const owners = checkFinalTestOwners(snapshot.data.semantic, plan);
      if (!owners.ok) return owners;
    }
  }
  const latest = new Map<string, Acceptance.Evidence>();
  for (const record of records.data.evidence) {
    // Acceptance returns ordinary records in recordedAt/ID order. A later
    // failed result for the same run must replace its previous success.
    latest.set(record.runId, record);
  }
  const requiredRuns = new Set(snapshot.data.semantic.testCoverage.flatMap((entry) => entry.requiredRuns.map((run) => run.id)));
  const evidence = [...latest.values()].filter((entry) => requiredRuns.has(entry.runId)).sort((a, b) => compareStr(a.runId, b.runId));
  const passed = requiredRuns.size > 0 && evidence.length === requiredRuns.size && records.data.check.passed &&
    evidence.every((entry) => entry.status === "passed" && entry.exitCode === 0 && entry.signal === null &&
      entry.startedAt !== null && entry.finishedAt !== null);
  const outcome: Acceptance.Outcome = {
    ran: false,
    passed, exitCode: passed ? 0 : evidence.find((entry) => entry.exitCode !== 0)?.exitCode ?? null,
    evidence, changedFiles: [], issues: records.data.check.issues,
  };
  const sourceFields = {
    baselineRevision, policyFingerprint: snapshot.data.policy.fingerprint,
    generationFingerprint: finalDigest("generation", uniqueFinalChecks(checks.filter((entry) => entry.kind !== "review"))),
    reviewFingerprint: finalDigest("review", checks.filter((entry) => entry.kind === "review")),
    acceptancePlanFingerprint: plan?.fingerprint ?? records.data.check.fingerprint,
    acceptanceRecordsFingerprint: finalAcceptanceRecordsFingerprint(evidence, records.data),
    artifactFingerprint,
  };
  const fingerprint = finalDigest("material", {
    version: input.version, instanceId: state.instanceId,
    semantic: substantiveSnapshot(snapshot.data.semantic),
    history: indexed.data === null ? snapshot.data.history : historyFingerprint.data,
    ...sourceFields,
  });
  return success({ meta: meta.data, instanceId: state.instanceId, snapshot: snapshot.data, baseline,
    validation, acceptanceRecords: records.data, plan, outcome,
    source: { ...sourceFields, materialFingerprint: fingerprint,
      mutationRevision: snapshot.data.revision, historyFingerprint: historyFingerprint.data },
    artifactPaths, checks, acceptanceFacts: currentAcceptance, validationReport: report.data });
}

function confirmFinalEvidence(facts: FinalFacts | IndexedFinalFacts): Protocol.Result<{
  evidence: Specs.VerifiedEvidenceSnapshot; confirmation: Specs.Confirmation;
}> {
  if (facts.plan === null || !facts.outcome.passed || facts.outcome.evidence.length === 0) {
    return failure("ACCEPTANCE_FAILED", "every required run needs a current successful actual attempt", {
      issues: facts.outcome.issues,
    });
  }
  const verified = Acceptance.verifyAcceptance({ plan: facts.plan, evidence: facts.acceptanceRecords.evidence,
    currentFingerprint: facts.plan.fingerprint });
  if (!verified.ok) return verified;
  if (!verified.data.passed) return failure("ACCEPTANCE_FAILED", "final acceptance verification failed", { issues: verified.data.issues });
  const checks = [...facts.checks];
  for (const item of facts.outcome.evidence) {
    const stored = checkedFinalAcceptanceRecord(facts.acceptanceRecords, facts.meta.meta.version, item);
    if (!stored.ok) return stored;
    if (!facts.acceptanceRecords.ledger.activeIds.includes(stored.data.reference?.id ?? item.id) &&
        !qualifiedFinalAcceptance(facts, facts.acceptanceRecords, item, stored.data))
      return failure("SOURCE_INVALID", "acceptance evidence has no current source-bound qualification in its real ledger");
    checks.push(finalCheck({ id: item.id, kind: "acceptance", subjects: [item.target], targets: [],
      runId: item.runId, status: "valid", recordFingerprint: finalAcceptanceRecordFingerprint(stored.data),
      sourceFingerprint: item.sourceFingerprint }));
  }
  const semanticRevision = "view" in facts ? facts.view.revision : facts.snapshot.semantic.revision;
  const storageFingerprint = "view" in facts ? facts.view.storageFingerprint : facts.snapshot.storage.fingerprint;
  const policyFingerprint = "view" in facts ? facts.view.policy.fingerprint : facts.snapshot.policy.fingerprint;
  const evidenceInput: Omit<Specs.VerifiedEvidenceSnapshot, "fingerprint"> = {
    protocol: "spec-evidence/1", semanticRevision, policyFingerprint, checks: uniqueFinalChecks(checks),
  };
  const evidenceHash = hashEvidence(evidenceInput);
  if (!evidenceHash.ok) return evidenceHash;
  const confirmation: Specs.Confirmation = {
    semanticRevision, storageFingerprint, policyFingerprint, historyFingerprint: facts.source.historyFingerprint,
    evidenceFingerprint: evidenceHash.data, reportFingerprint: facts.validationReport.fingerprint,
  };
  return success({ evidence: { ...evidenceInput, fingerprint: evidenceHash.data }, confirmation });
}

function evaluationFromFacts(facts: FinalFacts): Protocol.Result<Omit<FinalVersionEvaluation, "baseline">> {
  const checked = confirmFinalEvidence(facts);
  if (!checked.ok) return checked;
  return success({ snapshot: facts.snapshot, validation: facts.validation, ...checked.data,
    acceptance: facts.outcome, fingerprint: facts.source.materialFingerprint, artifactPaths: facts.artifactPaths });
}

export async function evaluateFinalVersion(input: {
  project: Protocol.ProjectContext; version: Protocol.VersionId;
}): Protocol.AsyncResult<FinalVersionEvaluation> {
  try {
    if (!exactJson(input, ["project", "version"])) return failure("USAGE_ERROR", "evaluateFinalVersion input is invalid");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const facts = await collectFinalFacts({ project: project.data, version: version.data, configured: true, includeBaseline: true });
    if (!facts.ok) return facts;
    const baseline = facts.data.baseline;
    if (baseline === null) return failure("INTERNAL_ERROR", "Explicit final evaluation requires the complete baseline view");
    const evaluation = evaluationFromFacts(facts.data);
    return evaluation.ok ? success({ ...evaluation.data, baseline }) : evaluation;
  } catch (error) { return caughtFailure(error, "evaluateFinalVersion failed"); }
}

function acceptancePayload(record: Registry.Record<Protocol.VersionId>): Record<string, unknown> {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(record.payload)) as Record<string, unknown>;
}

function hasHistoricalAcceptanceCarrier(payload: Record<string, unknown>, evidence: Acceptance.Evidence): boolean {
  const stored = payload.evidence;
  return evidence.logRef !== null || Object.hasOwn(payload, "logSha256") ||
    stored !== null && typeof stored === "object" && Object.hasOwn(stored, "attempt");
}

interface FinalRoundExecution {
  item: Acceptance.Evidence;
  record: Registry.Record<Protocol.VersionId>;
  payload: Record<string, unknown>;
}

function hasGraphRunnerSource(manifest: Registry.Manifest): boolean {
  return manifest.sources.some(source => source.kind === "policy" && source.id === GRAPH_RUNNER_SOURCE &&
    source.state === "loaded" && source.sha256 === sha256Hex("ait-test-runner/1"));
}

function finalRunSource(record: Registry.Record<Protocol.VersionId>, kind: Registry.SourceEntry["kind"], id: string):
Protocol.Sha256 | null {
  const source = record.manifest.sources.find(entry => entry.kind === kind && entry.id === id &&
    entry.view === "current" && entry.projection === "record" && entry.state === "loaded" &&
    entry.version?.kind === "version" && entry.version.id === record.version);
  return source?.sha256 ?? null;
}

/** Match the compact binding and direct prerequisite references to the actual selected results. */
function checkFinalDirectRound(plan: Acceptance.Plan, ledger: Registry.LedgerSnapshot<Protocol.VersionId>,
  round: RoundIdentity,
  executions: ReadonlyMap<string, FinalRoundExecution>): Protocol.Result<null> {
  const bindingRecord = ledger.records.find(record => record.id === round.roundId);
  if (bindingRecord === undefined || !ledger.activeIds.includes(bindingRecord.id) || bindingRecord.version !== plan.version ||
      bindingRecord.kind !== "acceptance" || bindingRecord.schema !== "acceptance/1")
    return failure("SOURCE_INVALID", "Final TEST round has no active shared binding");
  const manifest = checkedGenerationManifest(bindingRecord);
  if (!manifest.ok) return manifest;
  const parsed = finalRoundBindingSchema.safeParse(acceptancePayload(bindingRecord));
  const binding = parsed.success ? parsed.data : null;
  const boundRound = Acceptance.roundIdentityForRecord(bindingRecord);
  if (!boundRound.ok) return boundRound;
  const artifacts = [...plan.sources.artifacts].sort((a, b) => a.path.localeCompare(b.path));
  if (binding === null || binding.roundId !== round.roundId || binding.codeFingerprint !== round.codeFingerprint ||
      canonicalJson(boundRound.data) !== canonicalJson(round) || binding.planId !== "ap-" + binding.planFingerprint ||
      round.codeFingerprint !== sha256Hex(canonicalJson(artifacts)) || canonicalJson(binding.artifacts) !== canonicalJson(artifacts) ||
      bindingRecord.manifest.policyVersion !== "spec-evolution/1" || bindingRecord.manifest.sources.length !== 2 ||
      finalRunSource(bindingRecord, "configuration", "acceptance-round-binding") !== bindingRecord.payloadHash ||
      binding.planId === plan.id && (binding.sourceRevision !== plan.sourceRevision ||
        binding.configurationFingerprint !== plan.sources.configurationFingerprint))
    return failure("SOURCE_INVALID", "Final TEST round binding differs from the confirmed plan or artifacts");

  const prerequisites = new Map(plan.after.map(entry => [entry.run, entry.prerequisites]));
  const runs = new Map(plan.runs.map(run => [run.id, run]));
  const fingerprints = new Map(plan.runFingerprints.map(entry => [entry.runId, entry.fingerprint]));
  for (const { item, record, payload } of executions.values()) {
    const direct = finalDirectSourcesSchema.safeParse({ roundBinding: payload.roundBinding, prerequisites: payload.prerequisites });
    const run = runs.get(item.runId);
    const required = prerequisites.get(item.runId);
    const configuration = finalRunSource(record, "configuration", "acceptance-configuration");
    if (!direct.success || run === undefined || required === undefined || item.target !== run.target ||
        item.sourceFingerprint !== fingerprints.get(item.runId) || item.startedAt === null ||
        record.recordedAt !== item.finishedAt || Registry.compareEvidenceTime(bindingRecord.recordedAt, item.startedAt) > 0 ||
        canonicalJson(payload.command) !== canonicalJson(run.command) ||
        typeof payload.materialFingerprint !== "string" || !SHA256_PATTERN.test(payload.materialFingerprint) ||
        finalRunSource(record, "command", "acceptance-run:" + item.runId) !== item.sourceFingerprint ||
        finalRunSource(record, "command", "acceptance-command:" + item.runId) !== sha256Hex(canonicalJson(run.command)) ||
        finalRunSource(record, "command", "acceptance-material:" + item.runId) !== payload.materialFingerprint ||
        configuration === null || item.planId === plan.id && configuration !== plan.sources.configurationFingerprint ||
        item.planId === binding.planId && configuration !== binding.configurationFingerprint ||
        direct.data.roundBinding.recordId !== bindingRecord.id || direct.data.roundBinding.payloadHash !== bindingRecord.payloadHash ||
        canonicalJson(direct.data.prerequisites.map(entry => entry.runId).sort(compareStr)) !== canonicalJson([...required].sort(compareStr)))
      return failure("SOURCE_INVALID", "Final TEST result differs from its plan or direct sources", { chunk: item.target });
    for (const reference of direct.data.prerequisites) {
      const prior = executions.get(reference.runId);
      if (prior === undefined || prior.record.id !== reference.recordId || prior.record.payloadHash !== reference.payloadHash ||
          prior.item.status !== "passed" || prior.item.finishedAt === null ||
          Registry.compareEvidenceTime(prior.item.finishedAt, item.startedAt) > 0)
        return failure("SOURCE_INVALID", "Final TEST prerequisite differs from its actual passing result", { chunk: item.target });
    }
  }
  return success(null);
}

function withInvocationAcceptance(facts: PreparedFinalFacts, outcome: Acceptance.Outcome,
  ledger: Registry.LedgerSnapshot<Protocol.VersionId>): Protocol.Result<PreparedFinalFacts> {
  const parsed = finalOutcomeSchema.safeParse(outcome);
  const plan = facts.plan;
  if (!parsed.success || plan === null || plan.runs.length === 0 || !outcome.passed ||
      outcome.exitCode !== (outcome.ran ? 0 : null) ||
      outcome.issues.some(issue => issue.severity === "block") || outcome.evidence.length !== plan.runs.length ||
      new Set(outcome.evidence.map(item => item.id)).size !== outcome.evidence.length ||
      new Set(outcome.evidence.map(item => item.runId)).size !== outcome.evidence.length) {
    return failure("ACCEPTANCE_FAILED", "This confirmation requires one actual successful execution from the current round for every planned run", { issues: outcome.issues });
  }
  const runs = new Map(plan.runs.map(run => [run.id, run]));
  const fingerprints = new Map(plan.runFingerprints.map(entry => [entry.runId, entry.fingerprint]));
  const previouslyRecorded = new Map(facts.acceptanceRecords.ledger.records.map(record => [record.id, record]));
  const directSources = "view" in facts
    ? new Map(facts.acceptanceFacts.runSources.map(source => [source.runId, source])) : null;
  let observedRound: RoundIdentity | null = null;
  let ran = false;
  const active = new Set(ledger.activeIds);
  const executions = new Map<string, FinalRoundExecution>();
  const records: Acceptance.Records = { ledger, evidence: outcome.evidence, check: facts.acceptanceRecords.check };
  for (const item of outcome.evidence) {
    const run = runs.get(item.runId);
    const previous = previouslyRecorded.get(item.id);
    if (run === undefined || item.target !== run.target || previous === undefined && item.planId !== plan.id ||
        item.sourceFingerprint !== fingerprints.get(item.runId) || item.status !== "passed" ||
        item.startedAt === null || item.finishedAt === null || Registry.compareEvidenceTime(item.startedAt, item.finishedAt) > 0 ||
        item.exitCode !== 0 || item.signal !== null || item.reason !== null || item.logRef !== null || !active.has(item.id)) {
      return failure("ACCEPTANCE_FAILED", "A required TEST has no current successful execution in this confirmation", { chunk: item.target });
    }
    const stored = checkedFinalAcceptanceRecord(records, facts.meta.meta.version, item);
    if (!stored.ok) return stored;
    const result = stored.data.original;
    const payload = acceptancePayload(result);
    const round = Acceptance.roundIdentityForRecord(result, payload);
    if (!round.ok) return round;
    if (round.data?.purpose !== "version.confirm" || observedRound !== null && canonicalJson(round.data) !== canonicalJson(observedRound) ||
        previous !== undefined && !sameFinalStoredRecord(previous, result)) {
      return failure("ACCEPTANCE_FAILED", "A required TEST did not pass in this version confirmation round", { chunk: item.target });
    }
    observedRound = round.data;
    if (previous === undefined) ran = true;
    const expected = directSources?.get(item.runId);
    const roundSourceId = "acceptance-round:version.confirm:" + observedRound.roundId;
    const isRunConfiguration = (source: Registry.SourceEntry): boolean =>
      source.kind === "configuration" && source.id === "acceptance-configuration";
    if (stored.data.reference !== null || directSources !== null && (expected === undefined ||
        payload.materialFingerprint !== expected.materialFingerprint || result.manifest.policyVersion !== expected.manifest.policyVersion ||
        canonicalJson(result.manifest.sources.filter(source => !isRunConfiguration(source) &&
          !(source.kind === "command" && source.id === roundSourceId))) !==
        canonicalJson(expected.manifest.sources.filter(source => !isRunConfiguration(source)))))
      return failure("SOURCE_INVALID", "This TEST result differs from its saved execution and plan sources", { chunk: item.target });
    executions.set(item.runId, { item, record: result, payload });
  }
  if (observedRound === null || ran !== outcome.ran)
    return failure("SOURCE_INVALID", "Acceptance execution summary differs from the recorded results");
  const direct = checkFinalDirectRound(plan, ledger, observedRound, executions);
  if (!direct.ok) return direct;
  if (facts.source.acceptancePlan !== undefined && "view" in facts) {
    const prepared = verifyAcceptancePreparations(plan, ledger, outcome.evidence, facts.acceptanceFacts.preparations);
    if (!prepared.ok) return prepared;
  }
  const latest = finalAcceptanceIsLatest(ledger, observedRound, outcome.evidence);
  if (!latest.ok) return latest;
  if (!latest.data) return failure("ACCEPTANCE_FAILED", "A newer TEST result supersedes this confirmation outcome");
  const source = invocationFinalSource(facts, facts.source.baselineRevision, finalAcceptanceRecordsFingerprint(outcome.evidence, records));
  return success({ ...facts, acceptanceRecords: records, outcome, source });
}

function invocationFinalSource(facts: PreparedFinalFacts, baselineRevision: Specs.MutationRevision,
  acceptanceRecordsFingerprint: Protocol.Sha256): FinalConfirmationSource {
  const { materialFingerprint: _material, mutationRevision, historyFingerprint, ...previous } = facts.source;
  const sourceFields = { ...previous, baselineRevision, acceptanceRecordsFingerprint };
  const semantic = "view" in facts ? { projection: facts.view.projection, revision: facts.view.revision }
    : substantiveSnapshot(facts.snapshot.semantic);
  const history = "view" in facts || facts.snapshot.semantic.projection === "indexed/1"
    ? historyFingerprint : facts.snapshot.history;
  const materialFingerprint = finalDigest("material", { version: facts.meta.meta.version,
    instanceId: facts.instanceId, semantic, history, ...sourceFields });
  return { ...sourceFields, mutationRevision, historyFingerprint, materialFingerprint };
}

function finalAcceptanceIsLatest(ledger: Registry.LedgerSnapshot<Protocol.VersionId>, round: RoundIdentity | null,
  evidence: readonly Acceptance.Evidence[]): Protocol.Result<boolean> {
  const identity = round === null ? null : canonicalJson(round);
  const latest = new Map<string, string>();
  let latestRound: string | undefined;
  const ordered = [...ledger.records].sort((a, b) =>
    Registry.compareEvidenceTime(a.recordedAt, b.recordedAt) || compareStr(a.id, b.id));
  for (const record of ordered) {
    const payload = acceptancePayload(record);
    if (payload.schema !== "ait-acceptance-result/1") continue;
    const row = finalStoredAcceptanceEvidenceSchema.safeParse(payload.evidence);
    if (!row.success) return failure("SOURCE_INVALID", "An acceptance result has invalid run identity");
    const sourceRound = Acceptance.roundIdentityForRecord(record, payload);
    if (!sourceRound.ok) return sourceRound;
    if (identity === null) latest.set(row.data.runId, record.id);
    if (sourceRound.data?.purpose !== "version.confirm") continue;
    latestRound = canonicalJson(sourceRound.data);
    if (latestRound === identity) latest.set(row.data.runId, record.id);
  }
  return success((identity === null || latestRound === identity) && evidence.every(item => latest.get(item.runId) === item.id));
}

export async function readFinalConfirmation(input:{project:Protocol.ProjectContext;version:Protocol.VersionId}):Protocol.AsyncResult<FinalConfirmationRecord|null>{
  try{if(!exactJson(input,["project","version"]))return failure("USAGE_ERROR","readFinalConfirmation requires project and version");
    const project=validateProjectContext(input.project);if(!project.ok)return project;const version=validateVersionId(input.version);if(!version.ok)return version;
    const saved=await readFinalRecord(project.data,version.data);if(!saved.ok)return saved;if(saved.data.record===null)return success(null);
    const record=saved.data.record;
    const metadata=await readVersionMetaState(project.data,version.data);if(!metadata.ok)return metadata;
    if(metadata.data.meta.phase!=="version-confirmed")return success(null);
    const round=await readLayerRoundFacts(project.data,version.data);if(!round.ok)return round;
    if(record.schema!==FINAL_SCHEMA||record.request.instanceId!==round.data.instanceId||
        metadata.data.meta.lifecycle?.mutationRevision!==record.request.source.mutationRevision||
        metadata.data.meta.code_result!==record.result.binding.hostCommit||metadata.data.meta.revert_anchor?.docs_ref!==version.data||
        metadata.data.meta.revert_anchor?.code_result!==record.result.binding.hostCommit)
      return failure("CONFIRMATION_STALE","confirmation does not belong to the current version state");
    const configuration = await readConfiguration({ project: project.data, profile: "spec-evolution/1" });
    if (!configuration.ok) return configuration;
    if (configuration.data.fingerprint !== record.request.source.policyFingerprint) {
      return failure("CONFIRMATION_STALE", "The configuration for the confirmed version changed");
    }
    const stored = await Registry.readAcceptanceRound({ project: project.data, version: version.data, purpose: "version.confirm" });
    if (!stored.ok) return stored;
    const ledger = stored.data;
    const acceptance = record.result.acceptance;
    const records: Acceptance.Records = { ledger, evidence: acceptance.evidence,
      check: { passed: true, issues: [], fingerprint: record.request.source.acceptancePlanFingerprint } };
    if (!acceptance.passed || acceptance.exitCode !== (acceptance.ran ? 0 : null) || acceptance.evidence.length === 0 ||
        acceptance.issues.some(issue => issue.severity === "block") ||
        new Set(acceptance.evidence.map(item => item.id)).size !== acceptance.evidence.length ||
        new Set(acceptance.evidence.map(item => item.runId)).size !== acceptance.evidence.length) {
      return failure("CONFIRMATION_STALE", "The saved confirmation does not contain one execution per required TEST");
    }
    const active = new Set(ledger.activeIds);
    let confirmedRound: RoundIdentity | null | undefined;
    let compact = false;
    const executions = new Map<string, FinalRoundExecution>();
    for (const item of acceptance.evidence) {
      if (item.status !== "passed" || item.startedAt === null || item.finishedAt === null || Registry.compareEvidenceTime(item.startedAt, item.finishedAt) > 0 ||
          item.exitCode !== 0 || item.signal !== null || item.reason !== null || !active.has(item.id)) {
        return failure("CONFIRMATION_STALE", "A confirmed TEST no longer has its current successful execution result");
      }
      const bound = checkedFinalAcceptanceRecord(records, version.data, item);
      if (!bound.ok) return bound;
      if (bound.data.reference !== null) return failure("CONFIRMATION_STALE", "A confirmed TEST has a historical reference");
      const payload = acceptancePayload(bound.data.original);
      const sourceRound = Acceptance.roundIdentityForRecord(bound.data.original, payload);
      if (!sourceRound.ok) return sourceRound;
      if (sourceRound.data === null
        ? metadata.data.meta.projection === "indexed/1" || !hasHistoricalAcceptanceCarrier(payload, item)
        : sourceRound.data.purpose !== "version.confirm" || item.logRef !== null)
        return failure("CONFIRMATION_STALE", "A confirmed TEST does not belong to the confirmation round");
      if (confirmedRound !== undefined && canonicalJson(confirmedRound) !== canonicalJson(sourceRound.data))
        return failure("CONFIRMATION_STALE", "The saved TEST results span different confirmation rounds");
      confirmedRound = sourceRound.data;
      compact ||= Object.hasOwn(payload, "roundBinding") || Object.hasOwn(payload, "prerequisites");
      executions.set(item.runId, { item, record: bound.data.original, payload });
    }
    if (finalAcceptanceRecordsFingerprint(acceptance.evidence, records) !== record.request.source.acceptanceRecordsFingerprint)
      return failure("CONFIRMATION_STALE", "Confirmed TEST records changed");
    const latest = finalAcceptanceIsLatest(ledger, confirmedRound ?? null, acceptance.evidence);
    if (!latest.ok) return latest;
    if (!latest.data) return failure("CONFIRMATION_STALE", "A recorded TEST result changed after confirmation");
    let plan: Acceptance.Plan | null = null;
    const graphPlan = record.request.source.acceptancePlan;
    if (graphPlan !== undefined) {
      if (!compact || configuration.data.testRunner === undefined || confirmedRound == null ||
          [...executions.values()].some(({ record }) => !hasGraphRunnerSource(record.manifest)))
        return failure("CONFIRMATION_STALE", "The confirmed graph plan no longer has its execution binding");
      const verified = Acceptance.verifyAcceptance({ plan: graphPlan, evidence: acceptance.evidence,
        currentFingerprint: record.request.source.acceptancePlanFingerprint });
      if (!verified.ok) return verified;
      if (!verified.data.passed) return failure("CONFIRMATION_STALE", "The confirmed graph plan has an incomplete TEST round", {
        issues: verified.data.issues,
      });
      const direct = checkFinalDirectRound(graphPlan, ledger, confirmedRound, executions);
      if (!direct.ok) return direct;
      const prepared = verifyAcceptancePreparations(graphPlan, ledger, acceptance.evidence);
      if (!prepared.ok) return prepared;
      plan = graphPlan;
    } else if (compact) {
      if ([...executions.values()].some(({ record }) => hasGraphRunnerSource(record.manifest)))
        return failure("CONFIRMATION_STALE", "The confirmed graph plan is missing from its version record");
      const registered = await readStoredPlan(project.data, version.data);
      if (!registered.ok) return registered;
      plan = registered.data.value?.plan ?? null;
      if (plan === null || confirmedRound == null || plan.fingerprint !== record.request.source.acceptancePlanFingerprint ||
          plan.sources.configurationFingerprint !== configuration.data.fingerprint || plan.runs.length !== executions.size ||
          plan.issues.some(issue => issue.severity === "block"))
        return failure("CONFIRMATION_STALE", "The registered plan for the confirmed TEST round changed");
      // Direct TEST registration binds the current graph revision. Legacy registration can
      // retain an earlier revision with the same plan fingerprint after a TDD reopen.
      // The saved confirmation carries the semantic revision used for this execution.
      const directPlan = plan.targets.some(({ requiredRuns }) => requiredRuns.some(({ testTdd }) => testTdd === undefined));
      const executedPlan = directPlan ? plan : { ...plan, sourceRevision: record.confirmation.semanticRevision };
      const direct = checkFinalDirectRound(executedPlan, ledger, confirmedRound, executions);
      if (!direct.ok) return direct;
    }
    const artifacts: { path: Protocol.ProjectPath; sha256: string | null }[] = [];
    for (const file of record.request.artifactPaths) {
      const raw = await readBytes({ scope: { root: project.data.cwd }, path: file });
      if (!raw.ok) return raw;
      if (raw.data.state === "unreadable") return failure("READ_FAILED", raw.data.issue.message, { file, issues: [raw.data.issue] });
      artifacts.push({ path: file, sha256: raw.data.state === "absent" ? null : raw.data.sha256 });
    }
    const artifactHashes = new Map(artifacts.map(({ path, sha256 }) => [path, sha256]));
    if (plan?.sources.artifacts.some(({ path, sha256 }) => artifactHashes.get(path) !== sha256))
      return failure("CONFIRMATION_STALE", "Confirmed artifact bytes changed");
    const expectedArtifacts = record.request.source.artifactFingerprint;
    if (finalArtifactFingerprint(artifacts, []) === expectedArtifacts) return success(record);
    if (metadata.data.meta.projection === "indexed/1") {
      const history = await readLayerCurrentHistory(project.data, version.data);
      if (!history.ok) return history;
      const corrections = finalTestInputCorrections(metadata.data.meta, history.data);
      if (!corrections.ok) return corrections;
      if (corrections.data.length > 0) {
        const view = await readMutationSnapshot({ project: project.data, version: { kind: "version", id: version.data },
          scope: { files: [], ids: [] } });
        if (!view.ok) return view;
        if (view.data.mutationRevision !== record.request.source.mutationRevision ||
            view.data.historyFingerprint !== record.request.source.historyFingerprint) {
          return failure("CONFIRMATION_STALE", "Confirmed test input correction history changed");
        }
        const generation = await readIndexedAcceptanceGeneration(view.data);
        if (!generation.ok) return generation;
        const checks: Specs.EvidenceCheck[] = [];
        for (const effect of corrections.data) {
          const checked = checkFinalTestInputCorrection({ effect, generation: generation.data,
            design: { version: view.data.version }, hashes: artifactHashes });
          if (!checked.ok) return checked.code === "GENERATION_INVALID"
            ? failure("CONFIRMATION_STALE", checked.error, { ...(checked.details === undefined ? {} : { issues: checked.details.issues }) })
            : checked;
          checks.push(checked.data);
        }
        if (finalArtifactFingerprint(artifacts, checks) === expectedArtifacts) return success(record);
      }
    }
    return failure("CONFIRMATION_STALE", "Confirmed artifact bytes or test input correction evidence changed");
  }catch(error){return caughtFailure(error,"readFinalConfirmation failed");}
}
async function readHistoricalFinalEvidence(project: Protocol.ProjectContext, version: Protocol.VersionId, requireCommitted: boolean):
Protocol.AsyncResult<{ record: FinalConfirmationRecord; docsCommit: string | null }> {
  const metadata = await readVersionMetaState(project, version);
  if (!metadata.ok) return metadata;
  const { meta } = metadata.data;
  if (!isMerged(meta)) return failure("PHASE_NOT_OPEN", "historical evidence requires a merged version");
  const saved = await readFinalRecord(project, version);
  if (!saved.ok) return saved;
  const { record } = saved.data;
  const file = finalPath(version);
  if (record === null) return failure("SOURCE_MISSING", "historical confirmation record is missing", { file });
  const { hostCommit, docsAnchor } = record.result.binding;
  if (meta.code_result !== hostCommit || meta.revert_anchor?.docs_ref !== docsAnchor) {
    return failure("SOURCE_INVALID", "historical confirmation binding differs from metadata", { file });
  }
  if (record.schema !== FINAL_SCHEMA && !requireCommitted) return success({ record, docsCommit: null });
  if (meta.revert_anchor?.code_result !== hostCommit || (hostCommit !== null && !GIT_COMMIT_PATTERN.test(hostCommit))) {
    return failure("SOURCE_INVALID", "historical confirmation has an invalid or inconsistent host commit", { file });
  }
  const cwd = path.dirname(project.docsRoot);
  if (!requireCommitted) {
    // A copied history can be queried without its own document Git repository.
    try {
      await fs.promises.lstat(path.join(cwd, ".git"));
    } catch (error) {
      if (isEnoent(error)) return success({ record, docsCommit: null });
      return failure("READ_FAILED", "Cannot inspect the historical document repository: " + errorMessage(error), {
        file: "project-docs/.git",
      });
    }
  }
  let docsCommit: string | null;
  if (record.schema !== FINAL_SCHEMA && docsAnchor !== null && GIT_COMMIT_PATTERN.test(docsAnchor)) {
    const bound = committedVersionMetadata(cwd, docsAnchor, version);
    if (!bound.ok) return bound;
    if (canonicalJson(bound.data.meta) !== canonicalJson(meta)) {
      return failure("SOURCE_INVALID", "historical metadata differs from its saved document commit", { file: metadata.data.path });
    }
    docsCommit = docsAnchor;
  } else {
    const binding = await historicalVersionBinding(project, meta);
    if (!binding.ok) return binding;
    docsCommit = binding.data.docsCommit;
  }
  if (docsCommit === null || !GIT_COMMIT_PATTERN.test(docsCommit)) {
    return failure("SOURCE_INVALID", "historical confirmation has no exact document commit", { file });
  }
  const committed = committedFinalRecord(cwd, docsCommit, version);
  if (!committed.ok) return committed;
  if (committed.data === null) return failure("SOURCE_MISSING", "historical confirmation is missing from its document commit", { file });
  if (canonicalJson(committed.data) !== canonicalJson(record)) {
    return failure("SOURCE_INVALID", "historical confirmation differs from its saved document commit", { file });
  }
  return success({ record: committed.data, docsCommit });
}

/** Read the merged version's authenticated generation scope without loading specification bodies. */
export async function readMergedGenerationEvidence(input: { project: Protocol.ProjectContext; version: Protocol.VersionId }):
Protocol.AsyncResult<{ hostCommit: string | null; docsCommit: string | null; artifactPaths: readonly Protocol.ProjectPath[] }> {
  try {
    if (!exactJson(input, ["project", "version"])) return failure("USAGE_ERROR", "merged generation evidence requires project and version");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const final = await readHistoricalFinalEvidence(project.data, version.data, true);
    if (!final.ok) return final;
    const { record, docsCommit } = final.data;
    return success({ hostCommit: record.result.binding.hostCommit, docsCommit, artifactPaths: record.request.artifactPaths });
  } catch (error) { return caughtFailure(error, "readMergedGenerationEvidence failed"); }
}

export async function readFinalAcceptanceSources(input: { project: Protocol.ProjectContext; version: Protocol.VersionId }):
Protocol.AsyncResult<FinalAcceptanceSources> {
  try {
    if (!exactJson(input, ["project", "version"])) return failure("USAGE_ERROR", "historical acceptance requires project and version");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const final = await readHistoricalFinalEvidence(project.data, version.data, false);
    if (!final.ok) return final;
    const { record } = final.data;
    const snapshot = await readMutationSnapshot({ project: project.data, version: { kind: "version", id: version.data } });
    if (!snapshot.ok) return snapshot;
    const design = snapshot.data.semantic;
    if (design.revision !== record.confirmation.semanticRevision)
      return failure("SOURCE_INVALID", "historical specification differs from its normal confirmation");
    const { acceptancePlan } = record.request.source;
    const { acceptance } = record.result;
    if (acceptancePlan !== undefined) {
      if (design.graphSchema !== "ait-specgraph/2")
        return failure("SOURCE_INVALID", "historical graph plan belongs to a different specification format");
      const owners = checkFinalTestOwners(design, acceptancePlan);
      if (!owners.ok) return owners;
      const verified = Acceptance.verifyAcceptance({ plan: acceptancePlan, evidence: acceptance.evidence,
        currentFingerprint: record.request.source.acceptancePlanFingerprint });
      if (!verified.ok) return verified;
      if (!verified.data.passed)
        return failure("SOURCE_INVALID", "historical graph plan differs from its final acceptance results", { issues: verified.data.issues });
    }
    return success({ version: version.data, instanceId: record.request.instanceId, hostCommit: record.result.binding.hostCommit,
      snapshot: snapshot.data, acceptance, ...(acceptancePlan === undefined ? {} : { acceptancePlan }) });
  } catch (error) { return caughtFailure(error, "readFinalAcceptanceSources failed"); }
}
async function projectFinalVersionState(project:Protocol.ProjectContext,meta:VersionMeta,state:VersionState):Protocol.AsyncResult<VersionState>{
  if(meta.phase!=="version-confirmed")return success(state);
  const saved=await readFinalRecord(project,meta.version);if(!saved.ok)return saved;
  if(saved.data.record===null)return failure("SOURCE_MISSING","confirmed phase has no ordinary confirmation record");
  const record=saved.data.record;
  if(meta.lifecycle?.mutationRevision!==record.request.source.mutationRevision||meta.code_result!==record.result.binding.hostCommit||meta.revert_anchor?.docs_ref!==record.result.binding.docsAnchor)
    return success({...state,confirmationToken:null,pending:[...state.pending,{code:"CONFIRMATION_STALE",severity:"block",message:"Version content changed; confirm the current result again."}]});
  return success({...state,confirmationToken:record.result.confirmationToken,binding:{...record.result.binding,codeBase:meta.code_base}});
}
export type ConfirmVersionInput = { project: Protocol.ProjectContext; version: Protocol.VersionId; accepted: true };

interface IndexedFinalFacts extends FinalGateFacts {
  view: IndexedView;
  readCompleteMigrationBaseline: boolean;
  plan: Acceptance.Plan;
  acceptanceFacts: IndexedAcceptanceFacts;
}

type PreparedFinalFacts = IndexedFinalFacts |
  (FinalFacts & { plan: Acceptance.Plan; acceptanceFacts: Acceptance.CurrentAcceptanceFacts });

async function readPreparedFinalFacts(project: Protocol.ProjectContext, version: Protocol.VersionId,
  metadata: Extract<Awaited<ReturnType<typeof readFinalVersionGate>>, { ok: true }>):
Protocol.AsyncResult<PreparedFinalFacts> {
  const versionRef = { kind: "version", id: version } as const;
  if (metadata.data.meta.projection === "indexed/1") {
    const observed = await readMutationSnapshot({ project, version: versionRef,
      selection: { files: [], chunks: [] }, finalConfirmation: true });
    if (!observed.ok) return observed;
    if (observed.data.view.graph.graphSchema === "ait-specgraph/2")
      return collectIndexedFinalFacts(observed.data.view, metadata.data);
  }
  const complete = await collectFinalFacts({ project, version, configured: true, acceptancePurpose: "version.confirm" }, metadata);
  if (!complete.ok) return complete;
  const { plan, acceptanceFacts } = complete.data;
  return plan === null || acceptanceFacts === null
    ? failure("ACCEPTANCE_PLAN_REQUIRED", "Configured TEST acceptance plan is missing")
    : success({ ...complete.data, plan, acceptanceFacts });
}

/** An old baseline index can be read as graph metadata even when its revision used full text. */
async function hasIndexedFinalBaseline(view: IndexedView): Protocol.AsyncResult<boolean> {
  const file = versionLayout({ kind: "baseline" }, false).indexPath;
  const raw = await readBytes({ scope: { root: view.project.cwd }, path: file });
  if (!raw.ok) return raw;
  if (raw.data.state === "unreadable") return failure("READ_FAILED", raw.data.issue.message, { file, issues: [raw.data.issue] });
  if (raw.data.state !== "loaded") return failure("SOURCE_MISSING", "Migration baseline index is missing", { file });
  const decoded = decodeRecord({ format: "yaml", bytes: raw.data.bytes });
  if (!decoded.ok) return decoded;
  const value = decoded.data.value;
  return success(value !== null && typeof value === "object" && "projection" in value && value.projection === "indexed/1");
}

/** Check the approved disposition inventory against original indexed IDs and actual current bindings. */
function indexedFinalMigration(view: IndexedView, baseline?: IndexedView): Protocol.Result<{
  materializedSources: Protocol.ChunkId[]; retirements: IndexedFinalRetirement[];
}> {
  const { migration, retiring, retirementBindings } = view.business;
  const retirements: IndexedFinalRetirement[] = [];
  if (migration === undefined) return success({ materializedSources: [], retirements });
  const materialized = new Map(migration.sourceChunks.map(({ id, source }) => [id, source.sha256]));
  const sources = new Map(materialized);
  const referenceFiles = new Map(view.migrationSourceReferences?.map(({ file, sha256 }) => [file, sha256]));
  const baselineFiles = new Map(baseline?.index.documents.map(({ file, sha256 }) => [file, sha256]));
  for (const [file, sha256] of referenceFiles) {
    if (baselineFiles.get(file) !== sha256) return failure("MIGRATION_STALE", "migration baseline specification changed", { file });
  }
  for (const row of baseline?.index.chunks ?? []) if (referenceFiles.has(row.file)) sources.set(row.id, row.range.sha256);
  const dispositions = new Map(migration.dispositions.chunks.map(row => [row.source_id, row]));
  const artifactDispositions = new Map(migration.dispositions.artifacts.map(row => [row.source_path, row]));
  const states = new Map(migration.artifactStates.map(row => [row.sourcePath, row]));
  const expected = new Map(migration.expectedArtifacts.map(row => [row.path, row.sha256]));
  const activePaths = new Set(view.graph.artifacts.map(({ target }) => pathIdentity(projectPathToAbsolute(view.project, target))));
  const retiredPaths = new Set(retiring.flatMap(slice => slice.obligations.map(({ target }) =>
    pathIdentity(projectPathToAbsolute(view.project, target)))));
  const auxiliary = new Set(migration.dispositions.auxiliary_files.map(({ path }) => path));
  const owned = new Set<Protocol.ChunkId>();
  const originalNodes = new Map([...migration.sourceChunks, ...(baseline?.graph.nodes ?? [])].map(node => [node.id, node]));
  const originalArtifacts = new Map(migration.artifacts.map((artifact) => [artifact.path, artifact]));
  const originalBindings = new Map(baseline?.graph.artifacts.map((binding) => [binding.target, binding]));
  for (const slice of retirementBindings ?? []) for (const obligation of slice.obligations) {
    const { owner, target, evidenceId } = obligation;
    const source = slice.obligationSources?.find((item) => item.chunk === owner);
    const document = slice.documents.find(({ file }) => file === source?.file);
    const node = originalNodes.get(owner);
    const binding = originalBindings.get(target);
    const artifact = originalArtifacts.get(target);
    const disposition = artifactDispositions.get(target);
    const state = states.get(target);
    const identity = pathIdentity(projectPathToAbsolute(view.project, target));
    if (source === undefined || document === undefined || document.sha256 !== baselineFiles.get(source.file) ||
        !sameVersionRef(source.version, document.version) || sources.get(owner) !== source.sha256 ||
        node?.file !== source.file || node.layer !== "tdd" || node.role !== "root" || node.containingChunk !== null ||
        artifact?.owner !== owner || binding?.owner !== owner || binding.tdd !== source.file ||
        disposition?.action !== "retire" || disposition.target_owner_chunk !== null || disposition.before_sha256 !== artifact.sha256 ||
        retiredPaths.has(identity)) {
      return failure("SOURCE_INVALID", "Indexed retirement does not match its approved old TDD and artifact", { file: target, chunk: owner });
    }
    if (state?.status !== "verified" || state.action !== "retire" || state.targetOwnerChunk !== null ||
        state.currentSha256 !== null || expected.get(target) !== null || state.evidenceId === null ||
        evidenceId !== null && evidenceId !== state.evidenceId) {
      return failure("MIGRATION_INCOMPLETE", "final confirmation has unresolved migration obligations", { file: target, chunk: owner });
    }
    retiredPaths.add(identity);
    retirements.push({ sliceId: slice.id, binding: { owner, target, tdd: source.file },
      evidenceId: state.evidenceId, beforeSha256: artifact.sha256 });
  }
  for (const artifact of migration.artifacts) {
    const { path: file, owner, sha256 } = artifact;
    const disposition = artifactDispositions.get(file);
    const state = states.get(file);
    if (state?.beforeSha256 !== sha256 || !expected.has(file) ||
        (disposition !== undefined && disposition.before_sha256 !== sha256)) {
      return failure("SOURCE_INVALID", "Migration artifact state or disposition differs from its immutable source identity", { file });
    }
    if (owner !== null) {
      const node = originalNodes.get(owner);
      if (!sources.has(owner) || owned.has(owner) || node?.layer !== "tdd" || node.role !== "root" || node.containingChunk !== null)
        return failure("SOURCE_INVALID", "Migration artifact lacks its unique real old source", { file, chunk: owner });
      owned.add(owner);
    }
    const target = pathIdentity(projectPathToAbsolute(view.project, file));
    if (owner !== null || disposition !== undefined || activePaths.has(target)) {
      if (disposition === undefined || state.status !== "verified")
        return failure("MIGRATION_INCOMPLETE", "final confirmation has unresolved migration obligations");
    } else if (state.action !== "regenerate" || state.status !== "pending" || state.targetOwnerChunk != null ||
        state.targetTddRoot != null || state.evidenceId !== null || state.currentSha256 !== sha256 ||
        expected.get(file) !== sha256 || retiredPaths.has(target) || migration.authorizedEffects.some(effect =>
          (effect.kind === "receipt" || effect.kind === "reuse") && effect.paths.some(item =>
            pathIdentity(projectPathToAbsolute(view.project, item)) === target))) {
      return failure("SOURCE_INVALID", "Optional migration candidate differs from its initial protected state", { file });
    }
  }
  if ([...sources.keys()].some(id => !dispositions.has(id)) || migration.auxiliaryFiles.some(({ path }) => !auxiliary.has(path)))
    return failure("MIGRATION_INCOMPLETE", "final confirmation has unresolved migration obligations");
  const activeIds = new Set(view.graph.nodes.map(({ id }) => id));

  for (const [id, disposition] of dispositions) {
    if (sources.get(id) !== disposition.before_hash || (disposition.action !== "retire" &&
        (disposition.target_ids.length === 0 || disposition.target_ids.some(target => !activeIds.has(target))))) {
      return failure("SPEC_INVALID", "final specification does not pass", { chunk: id, field: "migration.dispositions.chunks" });
    }
    // The ordinary graph validator resolves inline source chunks itself. A
    // referenced source is checked here through the actual original index.
    if (!materialized.has(id) && disposition.action === "retain" && !activeIds.has(id))
      return failure("SPEC_INVALID", "final specification does not pass", { chunk: id, field: "migration.dispositions.chunks" });
  }
  return success({ materializedSources: [...materialized.keys()], retirements });
}

async function collectIndexedFinalFacts(view: IndexedView, meta: VersionMetaState & { meta: VersionMeta & { lifecycle: Lifecycle } }):
Protocol.AsyncResult<IndexedFinalFacts> {
  const { project, graph, business, history, policy, historyFingerprint } = view;
  const version = meta.meta.version;
  const lifecycle = meta.meta.lifecycle;
  if (view.profileState.view !== "spec-evolution/1") return failure("MIGRATION_REQUIRED", "final snapshot is not spec-evolution/1");
  const continuity = continuationPhaseGate(business, "final");
  if (!continuity.ok) return continuity;
  const selectedRetirements = currentContinuation(business).selected;
  if (lifecycle.protocol !== "spec-lifecycle/2") return failure("MIGRATION_REQUIRED", "final confirmation requires current lifecycle state");
  if (lifecycle.mutationRevision !== view.mutationRevision) return failure("STALE_INPUT", "final lifecycle source changed");
  const checkedHistory = validateLifecycleAgainstHistory(lifecycle, history);
  if (!checkedHistory.ok) return checkedHistory;
  const creation = await readLayerStateRecord(project, version, history, view);
  if (!creation.ok) return creation;
  if (creation.data.kind !== "current") return failure("SOURCE_INVALID", "Final indexed confirmation requires current layer state");
  const { state } = creation.data.capture;
  if (state.base.revision !== lifecycle.baseRevision) return failure("SOURCE_INVALID", "version base differs from its lifecycle metadata");
  const { checkIndexedFinalLayerConfirmations } = await import("../new-model/layer-confirmation.js");
  const confirmed = await checkIndexedFinalLayerConfirmations(view, state, meta.meta);
  if (!confirmed.ok) return confirmed;
  const pending = state.pending.filter(issue => issue.code === "IMPACT_PENDING");
  if (pending.length > 0) return failure("IMPACT_UNRESOLVED", "final confirmation has unresolved layer impacts", { issues: pending });

  const migration = business.migration;
  const baselineVersion = { kind: "baseline" } as const;
  const legacyBaseline = migration !== undefined && view.profileState.persisted === "legacy-v019";
  const baseline = legacyBaseline ? null : await readMutationSnapshot({ project, version: baselineVersion,
    selection: { files: [], chunks: [] } });
  if (baseline !== null && !baseline.ok) return baseline;
  const baselineView = baseline?.data.view;
  const requiredMigration = indexedFinalMigration(view, baselineView);
  if (!requiredMigration.ok) return requiredMigration;
  if (baselineView?.business.continuation !== undefined)
    return failure("SOURCE_INVALID", "baseline contains a working continuation selection", { field: "baseline.semantic.continuation" });
  let readCompleteMigrationBaseline = legacyBaseline;
  if (migration !== undefined && baselineView !== undefined) {
    const indexedBaseline = await hasIndexedFinalBaseline(baselineView);
    if (!indexedBaseline.ok) return indexedBaseline;
    readCompleteMigrationBaseline = !indexedBaseline.data;
    if (indexedBaseline.data && migration.observation.specRevision !== baselineView.revision)
      return failure("MIGRATION_STALE", "migration baseline specification changed");
  }

  // The indexed migration gate already checked compact retirement owners against
  // the original index. The specification validator resolves materialized sources.
  const validation: Specs.ValidationInput = { stage: "final", pendingAllowed: false, policy,
    required: [...new Set([...graph.nodes.map(({ id }) => id), ...requiredMigration.data.materializedSources,
      ...business.retiring.flatMap(slice => slice.obligations.map(({ owner }) => owner)),
      ...selectedRetirements.map(({ source }) => source.tddRoot)])].sort(compareStr) };
  const report = validateSpec({ view, validation });
  if (!report.ok) return report;
  if (!report.data.passed) return failure("SPEC_INVALID", "final specification does not pass", { issues: report.data.issues });
  const review = await finalReviewChecks(project, version, view);
  if (!review.ok) return review;
  const observed = await readIndexedAcceptanceFacts(view, "version.confirm");
  if (!observed.ok) return observed;
  const acceptanceFacts = observed.data;
  const { configuration, generation, records, currentPlan: plan } = acceptanceFacts;
  if (!generation.check.passed) return failure("GENERATION_INVALID", "final generation evidence is invalid", { issues: generation.check.issues });
  const testInputCorrections = finalTestInputCorrections(meta.meta, history);
  if (!testInputCorrections.ok) return testInputCorrections;
  const artifactFacts = await collectFinalArtifactFacts({ project, design: { ...business, ...graph, version: view.version, chunks: graph.nodes },
    selectedRetirements, testInputCorrections: testInputCorrections.data,
    indexedRetirements: requiredMigration.data.retirements, generation, review: review.data, plan,
    readInheritedRetirements: async () => success(generation.inheritedRetirements ?? []) });
  if (!artifactFacts.ok) return artifactFacts;
  const graphPlan = acceptanceFacts.runSources.length > 0 &&
    acceptanceFacts.runSources.every(({ manifest }) => hasGraphRunnerSource(manifest));
  if ((!graphPlan && configuration.command === null) || configuration.plan === null || !configuration.check.passed || plan === null)
    return failure("ACCEPTANCE_PLAN_REQUIRED", "a current complete acceptance configuration is required", { issues: configuration.check.issues });
  if (plan.runs.length === 0 || plan.issues.some(issue => issue.severity === "block") || plan.fingerprint !== configuration.plan.fingerprint)
    return failure("ACCEPTANCE_PLAN_INVALID", "acceptance plan is empty, blocked, or stale", { issues: plan.issues });
  const owners = checkFinalTestOwners(graph, plan);
  if (!owners.ok) return owners;

  const { artifactPaths, artifactFingerprint, checks } = artifactFacts.data;
  // The invocation replaces these result fields with the actual completed round.
  const outcome: Acceptance.Outcome = { ran: false, passed: false, exitCode: null, evidence: [], changedFiles: [], issues: records.check.issues };
  const sourceFields = {
    baselineRevision: baseline?.data.view.mutationRevision ?? migration!.baselineFingerprint,
    policyFingerprint: policy.fingerprint,
    generationFingerprint: finalDigest("generation", uniqueFinalChecks(checks.filter(entry => entry.kind !== "review"))),
    reviewFingerprint: finalDigest("review", checks.filter(entry => entry.kind === "review")),
    acceptancePlanFingerprint: plan.fingerprint,
    acceptanceRecordsFingerprint: finalAcceptanceRecordsFingerprint(outcome.evidence, records),
    artifactFingerprint,
    ...(graphPlan ? { acceptancePlan: { ...plan, reusableEvidenceIds: [] } } : {}),
  };
  const materialFingerprint = finalDigest("material", { version, instanceId: state.instanceId,
    semantic: { projection: view.projection, revision: view.revision }, history: historyFingerprint, ...sourceFields });
  return success({ meta, instanceId: state.instanceId, view, readCompleteMigrationBaseline, validation, acceptanceRecords: records, plan, outcome,
    source: { ...sourceFields, materialFingerprint, mutationRevision: view.mutationRevision, historyFingerprint },
    artifactPaths, checks, acceptanceFacts, validationReport: report.data });
}

/** Read the gate and, on an explicit recheck, clear the old confirmed phase before TEST can run. */
export async function prepareFinalConfirmation(input: ConfirmVersionInput & { includeObservation?: true }):
Protocol.AsyncResult<{ project: Protocol.ProjectContext; version: Protocol.VersionId; facts: PreparedFinalFacts;
  revoked: boolean; confirmedEvidenceIds: readonly string[] }> {
  try {
    const fields = input?.includeObservation === true ? ["project", "version", "accepted", "includeObservation"] : ["project", "version", "accepted"];
    if (!plainBusinessData(input) || !exactJson(input, fields) || input.accepted !== true) {
      return failure("USAGE_ERROR", "confirmVersion requires accepted=true and only its declared fields");
    }
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const metadata = await readFinalVersionGate(project.data, version.data);
    if (!metadata.ok) return metadata;
    const initial = await readPreparedFinalFacts(project.data, version.data, metadata);
    if (!initial.ok) return initial;
    const previous = await readFinalRecord(project.data, version.data); if (!previous.ok) return previous;
    const record = previous.data.record;
    const confirmedEvidenceIds = record?.schema === FINAL_SCHEMA && record.request.instanceId === initial.data.instanceId
      ? record.result.acceptance.evidence.map(({ id }) => id) : [];
    const revoked = metadata.data.meta.phase === "version-confirmed";
    if (revoked) {
      const reopened = phaseCompatibility({ ...metadata.data.meta, confirmed_plan: null, code_result: null, revert_anchor: null }, "tdd-confirm");
      const reset = await applyFileSets({ fileSets: [metaWrite(project.data, metadata.data, reopened)] });
      if (!reset.ok) return reset;
    }
    return success({ project: project.data, version: version.data, facts: initial.data, revoked, confirmedEvidenceIds });
  } catch (error) { return finalSourceError(error, "prepareFinalConfirmation failed"); }
}

/** Bind the invocation's actual results to the design facts that passed the gate. */
export async function evaluateFinalInvocation(input: {
  project: Protocol.ProjectContext; version: Protocol.VersionId; facts: PreparedFinalFacts; outcome: Acceptance.Outcome;
  ledger: Registry.AcceptanceRoundSnapshot;
}): Protocol.AsyncResult<{ source: FinalConfirmationSource; fingerprint: Protocol.Sha256; confirmation: Specs.Confirmation;
  snapshot: FinalConfirmationObservation; generationEnforcement: ConfirmedVersionResult["observed"]["generationEnforcement"] }> {
  try {
    const { ledger } = input;
    if (!sameProjectContext(ledger.project, input.project) || ledger.version !== input.version || ledger.kind !== "acceptance" ||
        ledger.roundWindow !== undefined && ledger.roundWindow.purpose !== "version.confirm")
      return failure("SOURCE_INVALID", "Committed TEST round belongs to another project, version or purpose");
    const invocation = withInvocationAcceptance(input.facts, input.outcome, ledger);
    if (!invocation.ok) return invocation;
    const facts = invocation.data;
    const evaluated = confirmFinalEvidence(facts);
    if (!evaluated.ok) return evaluated;
    let source = facts.source;
    const observedSnapshot: FinalConfirmationObservation = "view" in facts
      ? { graphSchema: "ait-specgraph/2", version: facts.view.version, artifacts: facts.view.graph.artifacts,
          graphRunner: facts.source.acceptancePlan !== undefined }
      : facts.snapshot.semantic;
    const policy = "view" in facts ? facts.view.policy : facts.snapshot.policy;
    if ("view" in facts && facts.readCompleteMigrationBaseline && facts.view.business.migration !== undefined) {
      const captured = await readMutationSnapshot({ project: input.project, version: facts.view.version,
        expectedMutationRevision: facts.view.mutationRevision });
      if (!captured.ok) return captured;
      const migration = migrationPending(captured.data.semantic);
      if (!migration.ok) return migration;
      if (migration.data.sourceIds.length + migration.data.artifacts.length + migration.data.auxiliary.length > 0)
        return failure("MIGRATION_INCOMPLETE", "final confirmation has unresolved migration obligations");
      const baseline = await readMutationSnapshot({ project: input.project, version: { kind: "baseline" } });
      if (!baseline.ok) return baseline;
      if (baseline.data.semantic.revision !== facts.view.business.migration.observation.specRevision) {
        return failure("MIGRATION_STALE", "migration baseline specification changed");
      }
      // The opening mutation includes the then-current configuration. The
      // final confirmation binds the baseline as used by the current plan.
      source = invocationFinalSource(facts, baseline.data.revision, facts.source.acceptanceRecordsFingerprint);
    }
    return success({ source, fingerprint: source.materialFingerprint,
      confirmation: evaluated.data.confirmation, snapshot: observedSnapshot,
      generationEnforcement: policy.configuredPolicy.generationReceipts });
  } catch (error) { return finalSourceError(error, "evaluateFinalInvocation failed"); }
}

/** Save the successful confirmation and its version binding as one finite write set. */
export async function saveFinalConfirmation(input: { project: Protocol.ProjectContext; record: FinalConfirmationRecord }):
Protocol.AsyncResult<null> {
  try {
    if (!plainBusinessData(input) || !exactJson(input, ["project", "record"])) {
      return failure("USAGE_ERROR", "saveFinalConfirmation requires project and record");
    }
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const parsed = finalRecordSchema.safeParse(input.record);
    if (!parsed.success) return failure("USAGE_ERROR", "saveFinalConfirmation requires a current completed confirmation record");
    const record = parsed.data;
    const { request, result } = record;
    const version = request.version;
    const hostCommit = result.binding.hostCommit;
    const { acceptance } = result;
    if (!matchesFinalAcceptancePlan(record) || result.version !== version || result.binding.docsCommit !== null || result.binding.docsAnchor !== version ||
        hostCommit !== null && !GIT_COMMIT_PATTERN.test(hostCommit) || result.fingerprint !== request.source.materialFingerprint ||
        result.confirmationToken !== finalConfirmationToken(request, result.fingerprint) ||
        record.confirmation.policyFingerprint !== request.source.policyFingerprint ||
        record.confirmation.historyFingerprint !== request.source.historyFingerprint ||
        !acceptance.passed || acceptance.exitCode !== (acceptance.ran ? 0 : null) || acceptance.evidence.length === 0 ||
        acceptance.issues.some(issue => issue.severity === "block") ||
        new Set(acceptance.evidence.map(item => item.id)).size !== acceptance.evidence.length ||
        new Set(acceptance.evidence.map(item => item.runId)).size !== acceptance.evidence.length ||
        request.artifactPaths.some((entry, index) => index > 0 && compareStr(request.artifactPaths[index - 1]!, entry) >= 0)) {
      return failure("USAGE_ERROR", "saveFinalConfirmation has inconsistent confirmation fields");
    }
    const active = await readActiveVersionIdentity({ project: project.data });
    if (!active.ok && active.code !== "NO_ACTIVE_VERSION") return active;
    if (!active.ok || active.data.version !== version) {
      return failure("PHASE_NOT_OPEN", "final confirmation requires this version to be the unique active version");
    }
    const metadata = await readVersionMetaState(project.data, version); if (!metadata.ok) return metadata;
    const lifecycle = metadata.data.meta.lifecycle;
    if (lifecycle === undefined) return failure("MIGRATION_REQUIRED", "final confirmation requires a spec-evolution lifecycle");
    if (metadata.data.meta.phase !== "tdd-confirm") return failure("PHASE_NOT_OPEN", "final confirmation requires TDD confirmation");
    const round = await readLayerRoundFacts(project.data, version); if (!round.ok) return round;
    if (round.data.instanceId !== request.instanceId || lifecycle.mutationRevision !== request.source.mutationRevision) {
      return failure("CONFIRMATION_STALE", "confirmation does not belong to the current version state");
    }
    const previous = await readFinalRecord(project.data, version); if (!previous.ok) return previous;
    const meta = phaseCompatibility({ ...metadata.data.meta, docs_commit: null, code_result: hostCommit,
      confirmed_plan: null, revert_anchor: { docs_ref: version, code_result: hostCommit } }, "version-confirmed");
    const written = await applyFileSets({ fileSets: [metaWrite(project.data, metadata.data, meta), { scope: { root: project.data.cwd },
      changes: [writeForBytes(finalPath(version), previous.data.before, encodeCanonicalJson(record))] }] });
    return written.ok ? success(null) : written;
  } catch (error) { return finalSourceError(error, "saveFinalConfirmation failed"); }
}

export function confirmVersion(input: ConfirmVersionInput & { includeObservation: true }):
Protocol.AsyncResult<ConfirmedVersionResult>;
export function confirmVersion(input: ConfirmVersionInput & { includeObservation?: never }):
Protocol.AsyncResult<FinalConfirmation>;
export async function confirmVersion(input: ConfirmVersionInput & { includeObservation?: true }):
Protocol.AsyncResult<FinalConfirmation | ConfirmedVersionResult> {
  const { confirmVersion: coordinate } = await import("../new-model/layer-confirmation.js");
  return input?.includeObservation === true ? coordinate(input as ConfirmVersionInput & { includeObservation: true })
    : coordinate(input as ConfirmVersionInput);
}

export class VersionManager {
  private readonly root: ProjectRoot;
  private readonly index: IndexManager;

  constructor(root: ProjectRoot) {
    this.root = root;
    this.index = new IndexManager(root);
  }

  // -------------------------------------------------------------------------
  // 公开接口
  // -------------------------------------------------------------------------

  /**
   * 创建版本：唯一开放版本（ACTIVE_VERSION_EXISTS）；版本元数据或工作区已存在
   * →USAGE_ERROR；based_on 取数值序最后一个已合入版本；写版本元数据与空版本
   * 索引（version_name、status: developing），建工作区目录。
   */
  versionCreate(id: string): {
    version: string;
    created_at: string;
    based_on: string | null;
  } {
    const { meta, basedOn } = runLegacyPurePreflight(() => runStage("validate", () => {
      const active = this.activeVersion();
      if (active !== null) {
        throw new VersionManagerError(
          "ACTIVE_VERSION_EXISTS",
          `已存在开放版本 ${active}，拒绝再创建 ${id}（一次一个开放版本）`,
        );
      }
      if (fs.existsSync(this.metaPath(id)) || fs.existsSync(this.workspaceDir(id))) {
        throw new VersionManagerError(
          "USAGE_ERROR",
          `版本 ${id} 已存在（版本元数据或工作区已在磁盘上）`,
        );
      }

      let basedOn: string | null = null;
      for (const v of this.index.listVersions()) {
        if (isMerged(this.loadMeta(v))) {
          basedOn = v; // 数值序最后一个已合入版本
        }
      }

      const meta = parseWithDefaults(VersionMetaSchema, {
        version: id,
        created_at: new Date().toISOString(),
        dependencies: { based_on: basedOn },
      });
      return { meta, basedOn };
    }));
    runStage("persist", () => fs.mkdirSync(this.workspaceDir(id), { recursive: true }));
    this.saveMeta(id, meta);

    const index = parseWithDefaults(VersionIndexSchema, {
      version_name: id,
      status: "developing",
      chunks: [],
      commits: [],
    });
    this.saveVersionIndex(index);

    return { version: id, created_at: meta.created_at, based_on: basedOn };
  }

  /**
   * 提交：版本索引中 state∈{working,staged} 的条目逐个生成变更记录并置
   * state=committed、commit_id=c<commits.length+1>；重新保存索引后调用
   * specgraph syncVersion(id)，只同步当前版本图。无可提交条目报 COMMIT_EMPTY。
   */
  versionCommit(id: string, message = "version commit"): {
    committed: string[];
    changes: string[];
  } {
    const { meta, index, targets } = runLegacyCommitPreflight(() => runStage("validate", () => {
      const meta = this.loadMeta(id); // 版本不存在 → VERSION_NOT_FOUND
      const index = this.loadVersionIndex(id);

      const targets = index.chunks.filter(
        (c) => c.state === "working" || c.state === "staged",
      );
      if (targets.length === 0) {
        throw new VersionManagerError(
          "COMMIT_EMPTY",
          `版本 ${id} 无 state∈{working,staged} 的条目可提交`,
        );
      }
      return { meta, index, targets };
    }));

    const commitId = `c${index.commits.length + 1}`;
    const at = new Date().toISOString();
    const committed: string[] = [];
    const changes: string[] = [];

    for (const entry of targets) {
      let changeId: string;
      const record = this.buildChangeRecord(id, entry, message, at);
      changeId = this.nextChangeId();
      const parsed = parseWithDefaults(ChangeRecordSchema, { ...record, id: changeId });
      this.saveChangeRecord(changeId, parsed);

      entry.state = "committed";
      entry.commit_id = commitId;
      committed.push(entry.id);
      changes.push(changeId);
      meta.changes.push(changeId);
    }

    index.commits.push({
      id: commitId,
      timestamp: at,
      message,
      chunks: committed,
      req_id: null,
    });
    this.saveVersionIndex(index);
    this.saveMeta(id, meta);
    runStage("persist", () => new SpecGraphStore(this.root).syncVersion(id));

    return { committed, changes };
  }

  /** 状态查询：按版本索引条目 state 分组返回 id 列表与 by_action 计数。 */
  versionStatus(id: string): {
    version: string;
    phase: VersionPhase;
    working: string[];
    staged: string[];
    committed: string[];
    by_action: Record<string, number>;
  } {
    const meta = this.loadMeta(id);
    const index = this.loadVersionIndex(id);
    const working: string[] = [];
    const staged: string[] = [];
    const committed: string[] = [];
    const byAction: Record<string, number> = {};
    for (const entry of index.chunks) {
      byAction[entry.action] = (byAction[entry.action] ?? 0) + 1;
      if (entry.state === "working") working.push(entry.id);
      else if (entry.state === "staged") staged.push(entry.id);
      else if (entry.state === "committed") committed.push(entry.id);
    }
    return {
      version: id,
      phase: meta.phase,
      working,
      staged,
      committed,
      by_action: byAction,
    };
  }

  /**
   * confirm 门禁：已合入→拒绝；真实规格/原始图/override 校验 → 治理与回执核验
   * → 制品验收（未配置真空通过；exit≠0 ACCEPTANCE_FAILED；配置损坏拒绝）
   * → 验收后重新核验 → buildReconciliation + inputFingerprint → 版本元数据
   * `confirmed_plan` → commitHostIfDirty 绑定 code_result
   * → 保存版本元数据（唯一持久化；docs 零落盘）。
   */
  async versionConfirm(id: string): Promise<ConfirmResult> {
    let meta = runLegacyPurePreflight(() => runStage("validate", () => {
      const current = this.loadMeta(id);
      if (isMerged(current)) {
        throw new VersionManagerError(
          "USAGE_ERROR",
          `版本 ${id} 已合入，confirm 只对未合入版本开放（已合入版本元数据只读）`,
        );
      }

      // ① 真实文档、索引、原始图与 override 门禁（只读，违例零落盘）。
      assertSpecIntegrity(this.root, id);

      // ② 验收前先检查治理与回执，block 时不执行验收命令。
      checkGovernance(this.root, id);
      checkGenerationReceipts(this.root, id);
      return current;
    }));

    // ③ 制品验收（配置损坏由 foundation 抛 CONFIG_UNREADABLE，拒而不放）
    const acceptance = this.runAcceptance();
    if (!acceptance.passed) {
      const rejection = new VersionManagerError(
        "ACCEPTANCE_FAILED",
        `制品验收命令 exit=${acceptance.exitCode ?? "?"}（期望 0）`,
      );
      if (legacyConfirmSettledAcceptanceOutcomes.has(acceptance) &&
          !("details" in rejection && rejection.details !== undefined)) {
        legacyConfirmAcceptanceRejections.add(rejection);
      }
      throw rejection;
    }

    // ④ 验收可能改写制品或规格；最终状态必须重新核验，不能保存验收前快照。
    const conflictPolicy: ConflictPolicy = "use-version";
    const { warnings, generationReceipts, plan, fingerprint } = runStage("validate", () => {
      assertSpecIntegrity(this.root, id);
      const warnings = checkGovernance(this.root, id);
      const generationReceipts = checkGenerationReceipts(this.root, id);
      meta = this.loadMeta(id);

      // 最终 reconciliation plan 与判定输入指纹
      const { plan } = buildReconciliation(this.root, id, conflictPolicy);
      const fingerprint = inputFingerprint(this.root, id, plan.operations, conflictPolicy);
      return { warnings, generationReceipts, plan, fingerprint };
    });

    // ⑤ 制品绑定（非 git 仓 null 不报错）
    meta.code_result = this.commitHostIfDirty(id);

    // ⑥ 唯一持久化：本版本元数据
    meta.confirmed_plan = {
      operations: plan.operations,
      input_fingerprint: fingerprint,
      conflict_policy: conflictPolicy,
    };
    this.saveMeta(id, meta);

    return {
      version: id,
      passed: true,
      plan_fingerprint: fingerprint,
      planned_operations: plan.operations.length,
      conflict_policy: conflictPolicy,
      acceptance,
      generation_receipts: generationReceipts,
      warnings,
      code_result: meta.code_result ?? null,
    };
  }

  /**
   * 回滚：未合入→物理清空工作区/版本索引/版本图/版本元数据/本版本产生的变更记录；
   * merged→只读预检（docs 始终参与，宿主仅在历史有非空绑定时参与；
   * 仓或锚点不可用 REVERT_PRECHECK_FAILED 零写入）→ 参与仓 reset
   * （任一失败恢复操作前 HEAD）→ 清理后续版本 → 校验 clean 且锚点达成。
   */
  async versionRevert(
    id: string,
    opts: { confirm: boolean },
  ): Promise<RevertResult> {
    const meta = runStage("validate", () => {
      if (opts.confirm !== true) {
        throw new VersionManagerError(
          "USAGE_ERROR",
          `revert 需显式 confirm：versionRevert(${id}, { confirm: true })`,
        );
      }
      return this.loadMeta(id);
    });

    if (!isMerged(meta)) {
      this.purgeVersionArtifacts(id, { removeChangeRecords: true });
      return {
        version: id,
        reverted: true,
        mode: "unmerged",
        docs_anchor: null,
        host_anchor: null,
        removed_versions: [],
      };
    }

    // ── 只读预检（零写入）───────────────────────────────────────────────
    const { docsCwd, hostCwd, docsAnchor, hostAnchor, docsCurrent, hostCurrent, laterVersions } =
      runStage("validate", () => {
        const docsCwd = this.root.root;
        const hostCwd = this.root.cwd;
        if (!this.isGitRepo(docsCwd)) {
          throw new VersionManagerError(
            "REVERT_PRECHECK_FAILED",
            `docs 仓不可访问（非 git 仓）：${docsCwd}，预检失败零写入`,
          );
        }
        const hasHostBinding = [
          meta.revert_anchor?.code_result, meta.code_result, meta.code_base,
        ].some((ref) => typeof ref === "string" && ref.trim() !== "");
        const hostRepo = hasHostBinding && this.isGitRepo(hostCwd);

        const docsAnchor = this.resolveAnchor(meta, { cwd: docsCwd, side: "docs", version: id });
        const hostAnchor = hostRepo
          ? this.resolveAnchor(meta, { cwd: hostCwd, side: "host", version: id })
          : null;
        if (docsAnchor === null) {
          throw new VersionManagerError(
            "REVERT_PRECHECK_FAILED",
            `版本 ${id} 的 docs 锚点不可解析（revert_anchor.docs_ref → refs/tags/ait/${id} → docs_commit ` +
              `依次 cat-file -e 均失败），预检失败零写入`,
          );
        }
        if (hasHostBinding && !hostRepo) {
          throw new VersionManagerError(
            "REVERT_PRECHECK_FAILED",
            `版本 ${id} 已绑定宿主锚点但宿主仓不可访问（非 git 仓）：${hostCwd}，预检失败零写入`,
          );
        }
        if (hasHostBinding && hostAnchor === null) {
          throw new VersionManagerError(
            "REVERT_PRECHECK_FAILED",
            `版本 ${id} 已绑定宿主锚点但不可解析（revert_anchor.code_result → code_result → code_base ` +
              `依次 cat-file -e 均失败），预检失败零写入`,
          );
        }

        const docsCurrent = this.git(docsCwd, ["rev-parse", "HEAD"]);
        const hostCurrent = hostRepo ? this.gitTry(hostCwd, ["rev-parse", "HEAD"]) : null;
        const versions = this.index.listVersions();
        const laterVersions = versions.slice(versions.indexOf(id) + 1);
        return { docsCwd, hostCwd, docsAnchor, hostAnchor, docsCurrent, hostCurrent, laterVersions };
      });

    // ── 双仓 reset（任一失败恢复操作前 HEAD）────────────────────────────
    let docsReset = false;
    let hostReset = false;
    try {
      if (docsAnchor !== null) {
        this.git(docsCwd, ["reset", "--hard", docsAnchor]);
        docsReset = true;
      }
      if (hostAnchor !== null) {
        this.git(hostCwd, ["reset", "--hard", hostAnchor]);
        hostReset = true;
      }
    } catch (err) {
      if (docsReset) {
        try {
          this.git(docsCwd, ["reset", "--hard", docsCurrent]);
        } catch {
          // 补偿失败不掩盖原始错误
        }
      }
      if (hostReset && hostCurrent !== null) {
        try {
          this.git(hostCwd, ["reset", "--hard", hostCurrent]);
        } catch {
          // 补偿失败不掩盖原始错误
        }
      }
      throw new VersionManagerError(
        "REVERT_FAILED",
        `双仓 reset 失败，已尝试恢复操作前 HEAD：${errorMessage(err)}`,
        { cause: err },
      );
    }

    // ── 清理后续版本与本版本制品 ─────────────────────────────────────────
    // 只清后续版本（Python `to_clean = later_versions ∪ active`，不含被回滚版本本身）：
    // 被回滚版本的制品由 reset --hard 回到锚点时恢复为企业已提交状态，删了反而使工作树变脏。
    for (const v of laterVersions) {
      this.purgeVersionArtifacts(v, { removeChangeRecords: true });
    }

    // ── 只校验实际参与 reset 的仓库；无历史绑定的宿主允许保持 dirty ────────
    runStage("validate", () => {
      this.assertRepoState(docsCwd, docsAnchor, "docs");
      if (hostAnchor !== null) {
        this.assertRepoState(hostCwd, hostAnchor, "host");
      }
    });

    return {
      version: id,
      reverted: true,
      mode: "merged",
      docs_anchor: docsAnchor,
      host_anchor: hostAnchor,
      removed_versions: laterVersions,
    };
  }

  /**
   * backfill-tags：为历史已合入版本补建缺失的 docs 锚点标签。
   *
   * 幂等、只读判定 + 只创建缺失标签，不改写任何版本元数据：
   * - 非 git 宿主 → `{backfilled:[], skipped:[], git:"unavailable"}`，不报错；
   * - 遍历全部已合入版本（元数据 + 索引全量扫描，不限于最末一个）：
   *   无 anchor 或 `anchor.docs_ref` 为空 → skipped(no_anchor)；
   *   `git cat-file -e <docs_ref>^{commit}` 成功 → skipped(tag_present)（重复执行为全 skipped）；
   *   无 docs_commit → skipped(no_docs_commit)；
   *   否则以 docs_commit 重建 `docs_ref` 标签：成功记入 backfilled，失败 skipped(tag_failed)。
   */
  backfillRevertTags(): BackfillRevertTagsResult {
    const docsCwd = this.root.root;
    if (!this.isGitRepo(docsCwd)) {
      return { backfilled: [], skipped: [], git: "unavailable" };
    }

    const backfilled: string[] = [];
    const skipped: BackfillSkip[] = [];
    for (const version of this.index.listVersions()) {
      const meta = this.loadMeta(version);
      if (!isMerged(meta)) continue;

      const anchor = meta.revert_anchor;
      const docsRef = anchor === null ? "" : anchor.docs_ref;
      if (docsRef === "") {
        skipped.push({ version, reason: "no_anchor" });
        continue;
      }
      if (this.gitTry(docsCwd, ["cat-file", "-e", `${docsRef}^{commit}`]) !== null) {
        skipped.push({ version, reason: "tag_present" });
        continue;
      }
      if (meta.docs_commit === null || meta.docs_commit === "") {
        skipped.push({ version, reason: "no_docs_commit" });
        continue;
      }
      // 已存在的同名 tag 不移动（git tag 非 -f）；创建后验证指向目标提交
      const name = docsRef.replace(/^refs\/tags\//, "");
      const created = this.gitTry(docsCwd, ["tag", name, meta.docs_commit]);
      const resolved =
        created === null ? null : this.gitTry(docsCwd, ["rev-parse", `${docsRef}^{commit}`]);
      if (created !== null && resolved === meta.docs_commit) {
        backfilled.push(version);
      } else {
        skipped.push({ version, reason: "tag_failed" });
      }
    }
    return { backfilled, skipped, git: "committed" };
  }

  // -------------------------------------------------------------------------
  // 内部辅助：版本枚举与存取（不导出）
  // -------------------------------------------------------------------------

  /** 活动版本：无 merged_at 且 phase≠merged 的版本（数值序首个）；无则 null。 */
  private activeVersion(): string | null {
    for (const version of this.index.listVersions()) {
      if (!isMerged(this.loadMeta(version))) {
        return version;
      }
    }
    return null;
  }

  private loadMeta(version: string): VersionMeta {
    const p = this.metaPath(version);
    try {
      return loadModel(p, VersionMetaSchema);
    } catch (err) {
      if (isEnoent(err)) {
        throw new VersionManagerError(
          "VERSION_NOT_FOUND",
          `版本元数据不存在：${version}（${p}）`,
          { cause: err },
        );
      }
      throw err;
    }
  }

  private saveMeta(version: string, meta: VersionMeta): void {
    const { recovery_journal: _historical, ...business } = meta;
    runStage("persist", () => saveModel(this.metaPath(version), business));
  }

  /** 版本索引：文件不存在按空索引起步（save 时 stats 自动重算）。 */
  private loadVersionIndex(version: string): VersionIndex {
    try {
      return this.index.loadVersionIndex(version);
    } catch (err) {
      if (err instanceof VersionIndexError) {
        return parseWithDefaults(VersionIndexSchema, {
          version_name: version,
          status: "developing",
          chunks: [],
          commits: [],
        });
      }
      throw err;
    }
  }

  private saveVersionIndex(index: VersionIndex): void {
    runStage("persist", () => this.index.saveVersionIndex(index));
  }

  /**
   * 下一个变更记录编号：扫描 `.meta/changes/chg-*.yaml`，取文件名中可解析的
   * 最大数值 +1（至少三位补零）；不可解析的文件名跳过，绝不覆盖既有记录。
   */
  private nextChangeId(): string {
    const used = new Set<number>();
    for (const name of this.listChangeFiles()) {
      const m = /^chg-(\d+)\.yaml$/.exec(name);
      if (m === null) continue;
      used.add(Number(m[1]));
    }
    let max = 0;
    for (const n of used) {
      if (n > max) max = n;
    }
    return `chg-${String(max + 1).padStart(3, "0")}`;
  }

  /** 枚举 `.meta/changes/` 下的 chg-*.yaml 文件名；目录不存在返回空。 */
  private listChangeFiles(): string[] {
    try {
      return fs
        .readdirSync(this.changesDir())
        .filter((n) => n.startsWith("chg-") && n.endsWith(".yaml"));
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
  }

  /** 变更记录文件名列表（版本元数据 `changes` 字段形态，如 `chg-001`）。 */
  private changeIdsOfMeta(version: string): string[] {
    const meta = this.loadMeta(version);
    return [...meta.changes];
  }

  /**
   * 组装一条变更记录（不含 id；id 由 nextChangeId 分配后写入）：
   * type 为 action 大写；target=`<file>#<chunk_id>`（file 缺失时取 overrides 的
   * 基线条目 file，否则 `unknown`）；base_hash/discussion_usage 取自条目；
   * new_content 为版本工作区该 chunk 内容；base_content 为基线中 `overrides`
   * 目标的内容（仅 modify/delete 且有 overrides）。
   */
  private buildChangeRecord(
    version: string,
    entry: VersionChunkEntry,
    message: string,
    at: string,
  ): Omit<ChangeRecord, "id"> {
    const overrideTarget =
      typeof entry.overrides === "string" && entry.overrides !== "" ? entry.overrides : null;
    const baseEntryFile =
      overrideTarget === null ? undefined : baselineById(this.root).get(overrideTarget)?.file;
    const file = entry.file ?? baseEntryFile ?? "unknown";

    let newContent: string | null = null;
    if (entry.action !== "delete") {
      newContent = chunkContent(
        workspaceFile(this.root, version, file),
        entry.id,
        path.join(this.root.root, "versions", version),
      );
    }

    let baseContent: string | null = null;
    if ((entry.action === "modify" || entry.action === "delete") && overrideTarget !== null) {
      const fileForBase = baseEntryFile ?? file;
      if (fileForBase !== "unknown") {
        baseContent = chunkContent(baselineFile(this.root, fileForBase), overrideTarget, this.root.docs);
      }
    }

    return {
      version,
      type: changeTypeOf(entry.action),
      target: `${file}#${entry.id}`,
      author: "system",
      date: at,
      message,
      base_hash: entry.base_hash ?? null,
      discussion_usage: entry.discussion_usage ?? null,
      base_content: baseContent,
      new_content: newContent,
    };
  }

  private saveChangeRecord(changeId: string, record: ChangeRecord): void {
    runStage("persist", () => {
      fs.mkdirSync(this.changesDir(), { recursive: true });
      saveModel(this.changeRecordPath(changeId), record);
    });
  }

  // -------------------------------------------------------------------------
  // 内部辅助：confirm（不导出）
  // -------------------------------------------------------------------------

  /**
   * 制品验收：未配置（null）跳过=真空通过；配置损坏 CONFIG_UNREADABLE 由
   * foundation 抛出直接上抛（拒而不放）；exit≠0 由调用方报 ACCEPTANCE_FAILED。
   */
  private runAcceptance(): AcceptanceOutcome {
    const command = runLegacyPurePreflight(() => loadAcceptanceCommand(this.root.meta));
    if (command === null) {
      return { ran: false, passed: true, exitCode: null };
    }
    reportProgress("acceptance", "started");
    try {
      const res = spawnSync(command, {
        cwd: this.root.cwd,
        shell: true,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf-8",
      });
      if (res.error !== undefined) {
        throw new VersionManagerError(
          "ACCEPTANCE_FAILED",
          `制品验收命令无法执行：${errorMessage(res.error)}`,
          { cause: res.error },
        );
      }
      const exitCode = res.status ?? 1;
      reportProgress("acceptance", exitCode === 0 ? "completed" : "failed");
      const outcome: AcceptanceOutcome = { ran: true, passed: exitCode === 0, exitCode };
      if (res.error === undefined && Number.isInteger(res.status) && res.status !== null &&
          res.status > 0 && res.signal === null) {
        legacyConfirmSettledAcceptanceOutcomes.add(outcome);
      }
      return outcome;
    } catch (error) {
      reportProgress("acceptance", "failed");
      throw error;
    }
  }

  /**
   * 宿主制品绑定：非 git 仓 → null（不报错）；脏 → add -A + commit 后绑定新 HEAD；
   * clean → 绑定 HEAD（无 HEAD 的空仓 → null）。
   */
  private commitHostIfDirty(version: string): string | null {
    const cwd = this.root.cwd;
    if (!this.isGitRepo(cwd)) {
      return null;
    }
    const status = this.git(cwd, ["status", "--porcelain"]);
    if (status !== "") {
      this.git(cwd, ["add", "-A"]);
      this.git(cwd, ["commit", "-m", `ait: confirm ${version} 制品绑定`]);
    }
    return this.gitTry(cwd, ["rev-parse", "HEAD"]);
  }

  // -------------------------------------------------------------------------
  // 内部辅助：revert（不导出）
  // -------------------------------------------------------------------------

  /**
   * 锚点解析（按 meta 与仓侧）：docs 侧 `revert_anchor.docs_ref` → `refs/tags/ait/<v>`
   * → `docs_commit`；host 侧 `revert_anchor.code_result` → `code_result` → `code_base`。
   * 每个候选先 `git cat-file -e <ref>^{commit}` 验证，再 rev-parse 为 commit SHA；
   * 全部失败返回 null（只读，零写入）。
   */
  private resolveAnchor(
    meta: VersionMeta,
    opts: { cwd: string; side: "docs" | "host"; version: string },
  ): string | null {
    const { cwd, side, version } = opts;
    const candidates: string[] = [];
    const anchor = meta.revert_anchor;
    if (side === "docs") {
      if (anchor !== null) candidates.push(anchor.docs_ref);
      candidates.push(`refs/tags/ait/${version}`);
      if (meta.docs_commit !== null) candidates.push(meta.docs_commit);
    } else {
      if (anchor !== null && anchor.code_result !== null) candidates.push(anchor.code_result);
      if (meta.code_result !== null) candidates.push(meta.code_result);
      if (meta.code_base !== null) candidates.push(meta.code_base);
    }

    for (const ref of candidates) {
      if (ref.trim() === "") continue;
      if (this.gitTry(cwd, ["cat-file", "-e", `${ref}^{commit}`]) === null) continue;
      const sha = this.gitTry(cwd, ["rev-parse", `${ref}^{commit}`]);
      if (sha !== null && sha !== "") {
        return sha;
      }
    }
    return null;
  }

  /** reset 后校验：锚点达成（HEAD == 目标 SHA，目标为 null 时跳过）且工作区 clean。 */
  private assertRepoState(cwd: string, anchor: string | null, label: string): void {
    if (anchor !== null) {
      const head = this.git(cwd, ["rev-parse", "HEAD"]);
      if (head !== anchor) {
        throw new VersionManagerError(
          "REVERT_FAILED",
          `${label} 仓锚点未达成：HEAD=${head}，期望 ${anchor}`,
        );
      }
    }
    const status = this.git(cwd, ["status", "--porcelain"]);
    if (status !== "") {
      throw new VersionManagerError(
        "REVERT_FAILED",
        `${label} 仓 reset 后非 clean：${status.split("\n")[0] ?? status}`,
      );
    }
  }

  /**
   * 物理清空某版本的全部制品：工作区、版本索引、版本图、版本元数据；该版本元数据
   * `changes` 列出的变更记录文件是否同清由调用方决定（只删本版本产生的记录，
   * 不触碰历史版本）：
   * - 未合入版本回滚（`removeChangeRecords: true`）——变更记录随版本一同消失，
   *   与 Python 未合入路径一致；
   * - 已合入版本回滚（`removeChangeRecords: false`）——变更记录是 docs 仓历史提交
   *   的一部分，删文件只会让工作树相对锚点变脏（Python 此路径同样不删记录，
   *   只清版本制品后 `git clean -fd versions/`）。
   */
  private purgeVersionArtifacts(
    version: string,
    opts: { removeChangeRecords: boolean },
  ): void {
    // 必读先于删除：变更记录清单取自版本元数据 `changes`，必须在删除元数据之前取到，
    // 否则读失败被吞成空清单，本版本产生的变更记录永远清不掉。
    let changeIds: string[] = [];
    if (opts.removeChangeRecords) {
      try {
        changeIds = this.changeIdsOfMeta(version);
      } catch {
        changeIds = []; // 元数据缺失：仅清其余制品
      }
    }

    runStage("persist", () => {
      fs.rmSync(this.workspaceDir(version), { recursive: true, force: true });
      for (const p of [
        this.versionIndexPath(version),
        this.versionGraphPath(version),
        this.metaPath(version),
      ]) {
        fs.rmSync(p, { force: true });
      }
      for (const changeId of changeIds) {
        fs.rmSync(this.changeRecordPath(changeId), { force: true });
      }
    });
  }

  // -------------------------------------------------------------------------
  // 内部辅助：git 子进程封装（不导出）——失败不吞
  // -------------------------------------------------------------------------

  /**
   * git 子进程封装：非零退出/启动失败抛 GIT_FAILED（失败不吞）；stdout 去尾空白。
   * stdin 取 ignore（绝不 pipe：本实现与 git 命令均不读 stdin）。
   */
  private git(cwd: string, args: string[]): string {
    const res = this.spawnGit(cwd, args);
    if (res.error !== undefined || res.status !== 0) {
      const detail =
        typeof res.stderr === "string" && res.stderr.trim() !== ""
          ? res.stderr.trim()
          : res.error?.message ?? "non-zero exit";
      throw new VersionManagerError(
        "GIT_FAILED",
        `git ${args.join(" ")} 失败（cwd=${cwd}，exit=${res.status ?? "?"}）：${detail}`,
        { cause: res.error },
      );
    }
    return typeof res.stdout === "string" ? res.stdout.trim() : "";
  }

  /** 探测型 git：成功返回 stdout（去尾空白，可为空串），失败返回 null。 */
  private gitTry(cwd: string, args: string[]): string | null {
    const res = this.spawnGit(cwd, args);
    if (res.error !== undefined || res.status !== 0) {
      return null;
    }
    return typeof res.stdout === "string" ? res.stdout.trim() : "";
  }

  /** 统一 Git runner 封装；启动异常不抛，经 GitResult.error 呈现。 */
  private spawnGit(
    cwd: string,
    args: string[],
  ): GitResult {
    reportProgress("git", "started");
    try {
      const result = runGitSync(cwd, args);
      reportProgress("git", result.error === undefined && result.status === 0 ? "completed" : "failed");
      return result;
    } catch (error) {
      reportProgress("git", "failed");
      throw error;
    }
  }

  private isGitRepo(cwd: string): boolean {
    return this.gitTry(cwd, ["rev-parse", "--git-dir"]) !== null;
  }

  // -------------------------------------------------------------------------
  // 内部辅助：路径（不导出）
  // -------------------------------------------------------------------------

  private metaPath(version: string): string {
    return ensureWithin(
      this.root.root,
      path.join(this.root.meta, "versions", `${version}.yaml`),
    );
  }

  private versionIndexPath(version: string): string {
    return ensureWithin(
      this.root.root,
      path.join(this.root.meta, `chunks-index-${version}.yaml`),
    );
  }

  private versionGraphPath(version: string): string {
    return ensureWithin(
      this.root.root,
      path.join(this.root.meta, `specgraph-${version}.yaml`),
    );
  }

  private changeRecordPath(changeId: string): string {
    return ensureWithin(this.root.root, path.join(this.changesDir(), `${changeId}.yaml`));
  }

  private changesDir(): string {
    return ensureWithin(this.root.root, path.join(this.root.meta, "changes"));
  }

  private workspaceDir(version: string): string {
    return ensureWithin(
      this.root.root,
      path.join(this.root.root, "versions", version),
    );
  }
}
