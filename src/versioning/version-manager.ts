/** [TDD]-version_manager — version business state and explicit repository boundaries. */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { TextDecoder } from "node:util";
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
  ChangeRecordSchema, VersionIndexSchema, VersionMetaSchema, SpecEvolutionVersionMetaSchema,
  SpecsMutationSnapshotSchema, SpecsSnapshotSchema, SpecsDocumentSnapshotSchema, SpecsChangeHistorySchema, SpecsConfirmationSchema,
  SpecsSelectedRetirementSourceSchema, LayerLifecycleStateSchema,
  parseDecodedCheckpointSnapshot, hashDecodedMutationSnapshot,
  hashChangeBatch, hashEvidence, hashHistory, hashMutation, hashSnapshot, hashStorage, materializeSpecStorage,
  type Action, type ChangeRecord, type ChangeType, type GenerationVerification,
  type ReconciliationOperation, type ReconciliationPlan, type Specs,
  type LayerLifecycleState, type VersionLifecycleProjection,
  type VersionChunkEntry, type VersionIndex, type VersionMeta, type VersionPhase,
} from "../doc-model/schemas.js";
import { IndexManager, IndexError, VersionIndexError, type VersionIndexStats } from "../indexing/index-manager.js";
import { CombinedView, SpecGraphStore, combinedView, extractTargetFile, makeUri, specType, type ViewNode } from "../specgraph/graph-model.js";
import { scanContentRelations, scanPrdRequirementContract, validateInvariants, validateSpec } from "../new-model/validator.js";
import { evaluateGovernance, governancePolicyFingerprint, type GovernanceFinding } from "../new-model/governance.js";
import { generationFingerprint, readGenerationRecords, readInheritedRetirements, verifyGenerationReceipts,
  type Records as GenerationRecords } from "../orchestration/generation-receipts.js";
import { buildInterfaceReviewContext, evaluateInterfaceReview, readInterfaceReviewRecords,
  type InterfaceReviewContext, type InterfaceReviewStatus } from "../evidence/interface-review.js";
import * as Acceptance from "../evidence/acceptance.js";
import * as Registry from "../evidence/registry.js";
import * as RepositoryHistory from "../init/repository-history.js";
import { readMigrationArtifactSelection } from "../specgraph/model.js";
import { queryImpact } from "../specgraph/queries.js";
import { readActiveVersionIdentity, readMutationSnapshot, readSpecSnapshot } from "../specgraph/snapshot.js";
import { createCodegenReadSession } from "../new-model/codegen.js";
import { applyFileSets } from "../transactions/mutations.js";
import type * as Protocol from "../protocol/types.js";
import { readRepositories } from "../init/repository-config.js";
import { runGitSync } from "../git/runner.js";
import type { GitResult } from "../git/types.js";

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
export interface FinalConfirmationSource { materialFingerprint: Protocol.Sha256; mutationRevision: Specs.MutationRevision;
  baselineRevision: Specs.MutationRevision; policyFingerprint: Protocol.Sha256; historyFingerprint: Protocol.Sha256;
  generationFingerprint: Protocol.Sha256; reviewFingerprint: Protocol.Sha256; acceptancePlanFingerprint: Protocol.Sha256;
  acceptanceRecordsFingerprint: Protocol.Sha256; artifactFingerprint: Protocol.Sha256; }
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
}
export interface LayerAcceptedFile {
  file: Protocol.SpecFile;
  layer: Protocol.Layer;
  batchId: string;
  designFingerprint: Protocol.Sha256;
  source: LayerSourceRef;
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
}
export interface LayerWorkingCapture { state: LayerWorkingState; before: Uint8Array; }


export interface VersionProgressProposal { sourceRevision: Protocol.Sha256; versionRevision: Protocol.Sha256;
  version: Protocol.VersionId; layer: Protocol.Layer; commit: "none" | "pending" | "reopen"; phase: Protocol.Phase;
  committed: Protocol.ChunkId[]; reopened: Protocol.ChunkId[]; changes: string[]; invalidatedChanges: string[];
  writes: Foundation.WriteSet; }
export interface PrepareVersionProgressInput { project: Protocol.ProjectContext; version: Protocol.VersionId;
  before: Specs.MutationSnapshot; working: Specs.MutationSnapshot; layer: Protocol.Layer;
  expectedPhase: Protocol.Phase; nextPhase: Protocol.Phase; commit: "none" | "pending" | "reopen"; }
export interface MigrationInspection { protocol: "spec-migration/1"; sourceProfile: "legacy-v019";
  targetProfile: "spec-evolution/1"; baselineFingerprint: Protocol.Sha256; eligible: boolean;
  blockers: { code: string; message: string }[]; }
export interface MigrationPreflight {
  protocol: "spec-migration/1";
  sourceProfile: "legacy-v019";
  targetProfile: "spec-evolution/1";
  eligible: true;
  baselineFingerprint: Protocol.Sha256;
  baselineRevision: Specs.MutationRevision;
  configurationRevision: Protocol.Sha256;
  hostCommit: string;
  docsCommit: string;
}


export interface FinalAcceptanceSources { version: Protocol.VersionId; instanceId: string;
  snapshot: Specs.MutationSnapshot; acceptance: Acceptance.Outcome; }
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
  sourceRevision: Protocol.Sha256; migrationFingerprint: Protocol.Sha256 | null;
  baseline: Specs.MutationSnapshot; migrationPreflight?: MigrationPreflightDetail; }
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

const layerSourceRefSchema = z.object({
  path: z.string().min(1), sha256: z.string().regex(SHA256_PATTERN), revision: z.string().regex(SHA256_PATTERN),
  configurationRevision: z.string().regex(SHA256_PATTERN).optional(),
}).strict().transform(({ configurationRevision, ...source }): LayerSourceRef => ({ ...source,
  ...(configurationRevision === undefined ? {} : { configurationRevision }) }));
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
    file: z.string().min(1), layer: z.enum(["prd", "fsd", "tdd"]), batchId: z.string().min(1),
    designFingerprint: z.string().regex(SHA256_PATTERN), source: layerSourceRefSchema,
  }).strict()),
}).strict();

function checkedLayerSourceRef(value: unknown, version: string, role: "base" | "accepted"): Protocol.Result<LayerSourceRef> {
  const parsed = layerSourceRefSchema.safeParse(value);
  if (!parsed.success) return failure("SOURCE_INVALID", "layer source reference is invalid");
  const source = parsed.data;
  const expected = role === "base" ? layerBasePath(version) : layerSourcePath(version, source.sha256);
  return source.path === expected || role === "base" && source.path === metaProjectPath(version) ||
    role === "accepted" && /^project-docs\/\.meta\/changes\/chg-[0-9a-f]{64}\.yaml$/.test(source.path)
    ? success(source) : failure("SOURCE_INVALID", "layer source reference is outside its version-owned location", { file: source.path });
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
  if (state.version !== version || ![layerBasePath(version), metaProjectPath(version)].includes(state.base.path) ||
      (state.historyLength === 0) !== (state.historyHead === null))
    return failure("SOURCE_INVALID", "layer current state has inconsistent version, base or history identity", { file: lifecyclePath(version) });
  const seen = new Set<string>(), sources = new Map<string, LayerSourceRef>();
  for (const accepted of state.acceptedFiles) {
    const parts = accepted.file.split("/");
    const key = process.platform === "win32" ? accepted.file.toLowerCase() : accepted.file;
    if (!accepted.file.startsWith(accepted.layer + "/") || !accepted.file.endsWith(".md") ||
        accepted.file.includes("\\") || accepted.file.includes("\0") ||
        parts.some((part) => part === "" || part === "." || part === ".." || part === ".git") || seen.has(key))
      return failure("SOURCE_INVALID", "layer accepted file has an invalid or duplicate identity", { file: accepted.file });
    seen.add(key);
    const source = checkedLayerSourceRef(accepted.source, version, "accepted"); if (!source.ok) return source;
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
    (changes.migration?.chunks.length ?? 0) > 0 || (changes.migration?.auxiliary_files.length ?? 0) > 0;
}

async function readLayerCurrentHistory(project: Protocol.ProjectContext, version: string): Protocol.AsyncResult<Specs.ChangeHistory | null> {
  const file = "project-docs/.meta/spec-history/" + version + ".json";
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
  for (const accepted of state.acceptedFiles) {
    const index = ids.get(accepted.batchId);
    if (index === undefined || index >= state.historyLength || batches[index]!.validation.stage !== accepted.layer)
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

type LayerStateRecord = { kind: "inline"; state: LayerLifecycleState; before: Uint8Array } |
  { kind: "current"; capture: LayerWorkingCapture; history: Specs.ChangeHistory | null };
async function readLayerStateRecord(project: Protocol.ProjectContext, version: string, history?: Specs.ChangeHistory | null):
Protocol.AsyncResult<LayerStateRecord> {
  const file = lifecyclePath(version), read = await readBytes({ scope: { root: project.cwd }, path: file }); if (!read.ok) return read;
  if (read.data.state === "unreadable") return failure("READ_FAILED", read.data.issue.message, { file, issues: [read.data.issue] });
  if (read.data.state === "absent") return failure("SOURCE_MISSING", "version has no current layer business state", { file });
  const decoded = decodeRecord({ format: "json", bytes: read.data.bytes }); if (!decoded.ok) return decoded;
  const value = decoded.data.value;
  if (value !== null && typeof value === "object" && "schema" in value && value.schema === "ait-layer-lifecycle/2") {
    const inline = decodeInlineLayerLifecycle(value, project, version, file);
    return inline.ok ? success<LayerStateRecord>({ kind: "inline", state: inline.data, before: new Uint8Array(read.data.bytes) }) : inline;
  }
  const state = checkedLayerWorkingState(value, version); if (!state.ok) return state;
  const currentHistory = history === undefined ? await readLayerCurrentHistory(project, version) : success(history);
  if (!currentHistory.ok) return currentHistory;
  const valid = checkLayerWorkingHistory(state.data, currentHistory.data); if (!valid.ok) return valid;
  return success<LayerStateRecord>({ kind: "current", history: currentHistory.data,
    capture: { state: state.data, before: new Uint8Array(read.data.bytes) } });
}

export async function readLayerWorkingState(input: { project: Protocol.ProjectContext; version: Protocol.VersionId }):
Protocol.AsyncResult<LayerWorkingCapture | null> {
  try {
    if (!exactJson(input, ["project", "version"])) return failure("USAGE_ERROR", "layer working state requires project and version");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const read = await readLayerStateRecord(project.data, version.data);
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
    if (canonicalJson(saved.data) !== canonicalJson(current.data) || next.data.instanceId !== current.data.instanceId ||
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
interface SourceChange {
  beforeRevision: string; afterRevision: string;
  rows: Record<string, ChangeRows>;
  selection?: { revision: string; files: string[]; testChunks: string[]; interfaceBoundaries: string[];
    dependencyConsumers: string[]; migrationFiles?: string[]; migration?: Record<string, unknown> };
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
function sourceRows(snapshot: Specs.Snapshot): Record<string, ChangeRows> {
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
function sourceSelection(snapshot: Specs.Snapshot): NonNullable<SourceChange["selection"]> {
  const selection: NonNullable<SourceChange["selection"]> = { revision: snapshot.revision,
    files: snapshot.documents.map(document => document.file), testChunks: snapshot.testCoverage.map(test => test.test),
    interfaceBoundaries: [...new Set(snapshot.interfaceExports.map(item => item.boundary))],
    dependencyConsumers: [...new Set(snapshot.dependencyUses.map(item => canonicalJson([item.consumer, item.boundaryConsumer])))] };
  if (snapshot.migration === undefined) return selection;
  const { sourceChunks, sourceDocuments, sourceEdges, sourceTestCoverage, sourceInterfaceExports, sourceDependencyUses,
    ...migration } = snapshot.migration;
  return { ...selection, migrationFiles: sourceDocuments.map(document => document.file), migration };
}

/** Store the actual changed values and the accepted selection in ordinary change records. */
export async function prepareLayerChange(input: {
  project: Protocol.ProjectContext; version: Protocol.VersionId; file: Protocol.SpecFile;
  before: Specs.MutationSnapshot; after: Specs.MutationSnapshot; accepted: Specs.Snapshot | null;
}): Protocol.AsyncResult<{ source: LayerSourceRef | null; writes: Foundation.WriteSet }> {
  const batch = input.after.history?.batches.at(-1);
  if (batch === undefined || batch.baseRevision !== input.before.revision ||
      input.after.history!.batches.length !== (input.before.history?.batches.length ?? 0) + 1 ||
      !/^chg-[0-9a-f]{64}$/.test(batch.id)) return failure("SOURCE_INVALID", "Actual specification change has no matching ordinary batch");
  if (input.accepted !== null) {
    const checked = checkedLayerSourceSnapshot(input.accepted, input.project, input.version); if (!checked.ok) return checked;
  }
  const before = sourceRows(input.before.semantic), after = sourceRows(input.after.semantic);
  const previous: SourceChange = { beforeRevision: input.before.semantic.revision, afterRevision: input.after.semantic.revision, rows: {} };
  const current: SourceChange = { ...previous, rows: {},
    ...(input.accepted === null ? {} : { selection: sourceSelection(input.accepted) }) };
  for (const group of sourceGroups) {
    const left: ChangeRows = {}, right: ChangeRows = {};
    for (const key of new Set([...Object.keys(before[group]!), ...Object.keys(after[group]!)])) {
      const oldValue = before[group]![key] ?? null, newValue = after[group]![key] ?? null;
      if (canonicalJson(oldValue) === canonicalJson(newValue)) continue;
      left[key] = oldValue; right[key] = newValue;
    }
    if (Object.keys(left).length > 0) { previous.rows[group] = left; current.rows[group] = right; }
  }
  const file = "project-docs/.meta/changes/" + batch.id + ".yaml";
  const existing = await readBytes({ scope: { root: input.project.cwd }, path: file }); if (!existing.ok) return existing;
  if (existing.data.state === "unreadable") return failure("READ_FAILED", existing.data.issue.message, { file });
  const record = ChangeRecordSchema.parse({ id: batch.id, version: input.version, type: "MODIFY", target: input.file,
    author: "system", date: new Date(), message: "Applied specification decisions and their actual changed values.",
    base_hash: input.before.revision, base_content: canonicalJson(previous), new_content: canonicalJson(current) });
  const bytes = Buffer.from(dumpModel(record), "utf8");
  if (existing.data.state === "loaded") return failure("MUTATION_CONFLICT", "Specification change record already exists", { file });
  return success({ source: input.accepted === null ? null : { path: file, sha256: sha256Bytes(bytes), revision: input.accepted.revision },
    writes: { scope: { root: input.project.cwd }, changes: [writeForBytes(file, { state: "absent" }, bytes)] } });
}

async function readSourceChange(project: Protocol.ProjectContext, version: string, batchId: string):
Protocol.AsyncResult<{ before: SourceChange; after: SourceChange; bytes: Uint8Array; record: ChangeRecord }> {
  if (!/^chg-[0-9a-f]{64}$/.test(batchId)) return failure("SOURCE_INVALID", "Specification change identity is invalid");
  const file = "project-docs/.meta/changes/" + batchId + ".yaml";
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
    return success({ before, after, bytes: raw.data.bytes, record: record.data });
  } catch { return failure("SOURCE_INVALID", "Actual specification change contents are invalid", { file }); }
}

async function readChangedLayerSource(project: Protocol.ProjectContext, version: string, source: LayerSourceRef,
  observed?: Specs.MutationSnapshot):
Protocol.AsyncResult<Specs.Snapshot> {
  const id = path.posix.basename(source.path, ".yaml");
  const selected = await readSourceChange(project, version, id); if (!selected.ok) return selected;
  const selection = selected.data.after.selection;
  if (sha256Bytes(selected.data.bytes) !== source.sha256 || selection === undefined || selection.revision !== source.revision)
    return failure("SOURCE_INVALID", "Accepted decision reference differs from its actual change record", { file: source.path });
  const current = observed === undefined ? await readMutationSnapshot({ project, version: { kind: "version", id: version } }) : success(observed);
  if (!current.ok) return current;
  if (!sameProjectContext(current.data.semantic.project, project) || !sameVersionRef(current.data.semantic.version, { kind: "version", id: version }))
    return failure("SOURCE_INVALID", "Accepted source observation belongs to another version");
  const batches = current.data.history?.batches ?? [], index = batches.findIndex(batch => batch.id === id);
  if (index < 0) return failure("SOURCE_MISSING", "Accepted decision is missing from this version's ordinary history", { file: source.path });
  const rows = sourceRows(current.data.semantic);
  for (let cursor = batches.length - 1; cursor > index; cursor--) {
    const batch = batches[cursor]!;
    if (!changesLayerDesign(batch)) continue;
    const graph = batch.changes.graph;
    if (batch.changes.decisions.every(decision => decision.action === "keep") &&
        graph.nodes.set.length + graph.nodes.remove.length + graph.add.length + graph.remove.length +
        graph.artifactBindings.set.length + graph.artifactBindings.removeOwners.length +
        graph.testCoverage.set.length + graph.testCoverage.removeTests.length + graph.interfaceExports.set.length +
        graph.interfaceExports.remove.length + graph.dependencyUses.set.length + graph.dependencyUses.remove.length === 0) continue;
    const change = await readSourceChange(project, version, batch.id); if (!change.ok) return change;
    for (const [group, values] of Object.entries(change.data.before.rows)) {
      if (!(group in rows) || values === null || typeof values !== "object") return failure("SOURCE_INVALID", "Unknown change group", { file: source.path });
      for (const [key, value] of Object.entries(values)) {
        if (value === null) delete rows[group]![key]; else rows[group]![key] = value;
      }
    }
  }
  const pick = (keys: readonly string[], values: ChangeRows): unknown[] => keys.map(key => {
    if (!(key in values)) throw new Error("Accepted source member is missing: " + key);
    return values[key];
  });
  try {
    const documents = (pick(selection.files, rows.documents!) as { file: string; content: string }[]).map(document => {
      const parsed = parseSpecDocument({ ...document, version: { kind: "version", id: version } });
      if (!parsed.ok) throw new Error(parsed.error); return parsed.data.document;
    });
    const files = new Set(selection.files);
    const chunks = (Object.values(rows.chunks!) as Omit<Specs.Chunk, "content">[]).filter(chunk => files.has(chunk.file)).map(chunk => {
      const document = documents.find(item => item.file === chunk.file), range = document?.chunks.find(item => item.id === chunk.id);
      if (document === undefined || range === undefined) throw new Error("Accepted chunk has no original file range");
      return { ...chunk, content: Buffer.from(document.content, "utf8").subarray(range.startByte, range.endByte).toString("utf8") };
    });
    let migration: Specs.Snapshot["migration"];
    if (selection.migration !== undefined) {
      const original = current.data.semantic.migration;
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
    const ids = new Set(chunks.map(chunk => chunk.id)), interfaces = new Set(selection.interfaceBoundaries), uses = new Set(selection.dependencyConsumers);
    const value = { profile: current.data.semantic.profile, project, version: { kind: "version", id: version },
      revision: selection.revision, documents, chunks,
      edges: (Object.values(rows.edges!) as Specs.Edge[]).filter(edge => ids.has(edge.src) && ids.has(edge.dst)),
      artifacts: (Object.values(rows.artifacts!) as Specs.ArtifactBinding[]).filter(item => ids.has(item.owner)),
      testCoverage: pick(selection.testChunks, rows.testCoverage!),
      interfaceExports: (Object.values(rows.interfaceExports!) as Specs.Snapshot["interfaceExports"]).filter(item => interfaces.has(item.boundary) && ids.has(item.definition) && ids.has(item.implementation)),
      dependencyUses: (Object.values(rows.dependencyUses!) as Specs.Snapshot["dependencyUses"]).filter(item => uses.has(canonicalJson([item.consumer, item.boundaryConsumer])) &&
        [item.consumer, item.provider, item.boundaryConsumer, item.boundaryProvider].every(id => ids.has(id))),
      retiring: [], ...(migration === undefined ? {} : { migration }) };
    return checkedLayerSourceSnapshot(value, project, version);
  } catch (error) { return caughtFailure(error, "cannot compose accepted source from actual version changes"); }
}

/** Resolve a past graph from actual changed rows, without running old commands. */
export async function readVersionChangeSource(input: { project: Protocol.ProjectContext; version: string;
  revision: string; current: Specs.Snapshot }): Protocol.AsyncResult<import("../doc-model/schemas.js").RetirementSource> {
  const rows = sourceRows(input.current);
  const history = await readLayerCurrentHistory(input.project, input.version); if (!history.ok) return history;
  let found = input.current.revision === input.revision;
  for (let cursor = (history.data?.batches.length ?? 0) - 1; cursor >= 0 && !found; cursor--) {
    const batch = history.data!.batches[cursor]!;
    if (!changesLayerDesign(batch)) continue;
    const change = await readSourceChange(input.project, input.version, batch.id); if (!change.ok) return change;
    if (change.data.after.afterRevision === input.revision) { found = true; break; }
    for (const [group, values] of Object.entries(change.data.before.rows)) {
      if (!(group in rows)) return failure("SOURCE_INVALID", "Actual change has an unknown graph group");
      for (const [key, value] of Object.entries(values)) {
        if (value === null) delete rows[group]![key]; else rows[group]![key] = value;
      }
    }
    found = change.data.before.beforeRevision === input.revision;
  }
  if (!found) return failure("SOURCE_MISSING", "Original specification revision has no actual version change record");
  const documents: Specs.DocumentSnapshot[] = [];
  for (const value of Object.values(rows.documents!)) {
    const document = value as { file: string; content: string };
    const parsed = parseSpecDocument({ ...document, version: input.current.version }); if (!parsed.ok) return parsed;
    documents.push(parsed.data.document);
  }
  const chunks: Specs.Chunk[] = [];
  for (const value of Object.values(rows.chunks!)) {
    const chunk = value as Omit<Specs.Chunk, "content">;
    const document = documents.find(item => item.file === chunk.file), range = document?.chunks.find(item => item.id === chunk.id);
    if (document === undefined || range === undefined) return failure("SOURCE_MISSING", "Original changed chunk lost its file", { chunk: chunk.id });
    const content = Buffer.from(document.content, "utf8").subarray(range.startByte, range.endByte);
    if (sha256Bytes(content) !== chunk.source.sha256) return failure("SOURCE_INVALID", "Original changed chunk bytes differ", { chunk: chunk.id });
    chunks.push({ ...chunk, content: content.toString("utf8") });
  }
  return success({ documents, chunks, edges: Object.values(rows.edges!) as Specs.Edge[],
    artifacts: Object.values(rows.artifacts!) as Specs.ArtifactBinding[], testCoverage: Object.values(rows.testCoverage!) as Specs.TestCoverage[],
    interfaceExports: Object.values(rows.interfaceExports!) as Specs.Snapshot["interfaceExports"],
    dependencyUses: Object.values(rows.dependencyUses!) as Specs.Snapshot["dependencyUses"] });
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

export async function readLayerSource(input: { project: Protocol.ProjectContext; version: Protocol.VersionId; source: LayerSourceRef },
  observed?: Specs.MutationSnapshot):
Protocol.AsyncResult<Specs.Snapshot> {
  try {
    if (!exactJson(input, ["project", "version", "source"])) return failure("USAGE_ERROR", "layer source read requires project, version and source");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    if (input.source?.path === metaProjectPath(version.data)) {
      const state = await readLayerWorkingState({ project: project.data, version: version.data }); if (!state.ok) return state;
      if (state.data === null || canonicalJson(state.data.state.base) !== canonicalJson(input.source))
        return failure("SOURCE_INVALID", "Version origin differs from its current business record");
      return readVersionBase({ project: project.data, version: version.data });
    }
    if (input.source?.path === layerBasePath(version.data)) {
      const base = await readFixedLayerBase(project.data, version.data, input.source);
      return base.ok ? success(base.data.snapshot.semantic) : base;
    }
    if (input.source.path.startsWith("project-docs/.meta/changes/")) return readChangedLayerSource(project.data, version.data, input.source, observed);
    const read = await readStoredLayerSource(project.data, version.data, input.source);
    return read.ok ? success(read.data.snapshot) : read;
  } catch (error) { return caughtFailure(error, "cannot read accepted layer source"); }
}

export async function listLayerSourcePaths(input: { project: Protocol.ProjectContext; version: Protocol.VersionId }):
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
        for (const accepted of state.data.capture.state.acceptedFiles) {
          if (acceptedByBatch.has(accepted.batchId))
            return failure("SOURCE_INVALID", "A file-level specification batch has more than one accepted source", { file: accepted.file });
          acceptedByBatch.set(accepted.batchId, accepted);
        }
        for (const batch of state.data.history?.batches ?? []) {
          const accepted = acceptedByBatch.get(batch.id);
          const { stage, pendingAllowed } = batch.validation;
          // Ordinary apply always writes a file source, even when all change rows are empty.
          // Confirmation, restoration and evidence bookkeeping use other stage/validation pairs.
          const layerApply = (stage === "prd" || stage === "fsd" || stage === "tdd") && pendingAllowed;
          if (!layerApply && accepted === undefined && !changesLayerDesign(batch)) continue;
          const sourcePath = "project-docs/.meta/changes/" + batch.id + ".yaml";
          const source = await readSourceChange(project.data, version.data, batch.id); if (!source.ok) return source;
          const change = source.data.record;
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
  let baseline: OpeningStorageSources;
  if (migration === undefined) {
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
    const catalog = await checkMigrationOpeningInstance(project, current, migration.observation.hostCommit);
    if (!catalog.ok) return catalog;
    if (metadata.code_base !== migration.observation.hostCommit)
      return failure("SOURCE_INVALID", "migration opening host differs from its version metadata", { file: reference.path });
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
  const opening = await materializeOpeningMutation(baseline, semantic, "read");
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
  const current = await readSpecSnapshot({ project, version: { kind: "version", id: version } }); if (!current.ok) return current;
  const empty = { profile: current.data.profile, project, version: { kind: "version" as const, id: version },
    chunks: [], documents: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [], retiring: [] };
  if (current.data.migration !== undefined) {
    const original = current.data.migration;
    const migration: NonNullable<Specs.Snapshot["migration"]> = { ...original,
      observation: { ...original.observation, revision: original.baselineFingerprint,
        configRevision: reference.configurationRevision ?? original.observation.configRevision },
      dispositions: { protocol: "spec-migration/1", chunks: [], artifacts: [], auxiliary_files: [] },
      expectedArtifacts: original.artifacts.map(artifact => ({ path: artifact.path, sha256: artifact.sha256 })), authorizedEffects: [],
      artifactStates: original.artifacts.map(artifact => ({ sourcePath: artifact.path, targetTddRoot: null,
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
    const original = await readSpecSnapshot({ project, version: { kind: "baseline" } }); if (!original.ok) return original;
    const { revision: _originalRevision, migration: _originalMigration, continuation: _originalContinuation, ...originalBody } = original.data;
    const versionRef = { kind: "version" as const, id: version };
    const inherited = rehashSnapshot({ ...originalBody, version: versionRef,
      documents: originalBody.documents.map(document => ({ ...document, version: versionRef })),
      chunks: originalBody.chunks.map(chunk => ({ ...chunk, source: { ...chunk.source, version: versionRef } })), retiring: [] });
    return inherited.ok && inherited.data.revision === reference.sha256 ? inherited : failure("SOURCE_MISSING", "Initial version has no matching original baseline");
  }
  if (!VERSION_ID_PATTERN.test(basedOn) || basedOn === version)
    return failure("SOURCE_INVALID", "opening parent version has an invalid identity", { file: reference.path, field: "dependencies.based_on" });
  const previous = await readSpecSnapshot({ project, version: { kind: "version", id: basedOn } });
  if (!previous.ok) return previous.code === "VERSION_NOT_FOUND" ?
    failure("SOURCE_MISSING", "opening parent version source is missing", { file: metaProjectPath(basedOn) }) : previous;
  const { revision: _revision, migration: _migration, continuation: _continuation, ...body } = previous.data;
  const versionRef = { kind: "version" as const, id: version };
  const base = rehashSnapshot({ ...body, version: versionRef,
    documents: body.documents.map(document => ({ ...document, version: versionRef })),
    chunks: body.chunks.map(chunk => ({ ...chunk, source: { ...chunk.source, version: versionRef } })), retiring: [] });
  if (!base.ok) return base;
  if (base.data.revision === reference.sha256) return base;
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
  const file = lifecyclePath(version), bytes = await readBytes({ scope: { root: project.cwd }, path: file }); if (!bytes.ok) return bytes;
  if (bytes.data.state === "absent") return failure("SOURCE_MISSING", "version working state is missing", { file });
  if (bytes.data.state === "unreadable") return failure("READ_FAILED", bytes.data.issue.message, { file });
  const decoded = decodeRecord({ format: "json", bytes: bytes.data.bytes }); if (!decoded.ok) return decoded;
  const value = decoded.data.value;
  const parsed = value !== null && typeof value === "object" && "schema" in value && value.schema === "ait-layer-lifecycle/2"
    ? decodeInlineLayerLifecycle(value, project, version, file)
    : checkedLayerWorkingState(value, version);
  if (!parsed.ok) return parsed;
  const state = parsed.data;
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
    if ("target_tdd_root" in disposition && disposition.target_tdd_root !== null) add(disposition.target_tdd_root);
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

function latestDecisions(
  history: Specs.ChangeHistory | null,
): Map<Protocol.ChunkId, { decision: Specs.Decision; batchId: string }> {
  const latest = new Map<Protocol.ChunkId, { decision: Specs.Decision; batchId: string }>();
  for (const batch of history?.batches ?? []) {
    for (const decision of batch.changes.decisions) {
      latest.set(decision.id, { decision, batchId: batch.id });
    }
  }
  return latest;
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
      const active = await readActiveVersionIdentity({ project: project.data }); if (!active.ok) return active;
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
  working: Specs.MutationSnapshot,
): Protocol.Result<null> {
  const historyIds = new Set((working.history?.batches ?? []).map((batch) => batch.id));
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

function lockedTouchedIds(
  lifecycle: Lifecycle,
  history: Specs.ChangeHistory | null,
  snapshot: Specs.Snapshot,
  layer: Protocol.Layer,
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
  for (const batch of history?.batches ?? []) {
    if (!committed.has(batch.id) || invalidated.has(batch.id)) continue;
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
function lockedCoverageBirthAllowed(input: {
  batch: Specs.ChangeBatch;
  coverage: Specs.TestCoverage;
  previous: Specs.TestCoverage | undefined;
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
      (parent.role === "responsibility" || parent.role === "test"));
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
  before: Specs.Snapshot,
  working: Specs.Snapshot,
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
    for (const nextCoverage of batch.changes.graph.testCoverage.set) {
      const original = originCoverage.get(batch.id);
      const originRefinement = original !== undefined && sameCoverageField(original, nextCoverage);
      if (locked.has(nextCoverage.test)) {
        if (!originRefinement && !lockedCoverageBirthAllowed({
          batch,
          coverage: nextCoverage,
          previous: coverage.get(nextCoverage.test),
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
      if (locked.has(edge.src)) return edge.src;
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

async function confirmedExistingAttachments(input: {
  request: PrepareVersionProgressInput; meta: VersionMeta;
  batches: readonly Specs.ChangeBatch[]; locked: ReadonlySet<Protocol.ChunkId>;
}): Protocol.AsyncResult<ReadonlySet<string>> {
  const allowed = new Set<string>();
  const request = input.request, batch = input.batches[0];
  const upper: Protocol.Layer | undefined = request.layer === "fsd" ? "prd" : request.layer === "tdd" ? "fsd" : undefined;
  if (upper === undefined || request.commit !== "none" || input.batches.length !== 1 || batch === undefined ||
      batch.validation.stage !== request.layer || batch.changes.continuation !== undefined || batch.changes.migration !== undefined) return success(allowed);
  const before = request.before.semantic, working = request.working.semantic;
  const nodes = new Map(before.chunks.map((chunk) => [chunk.id, chunk]));
  const decisions = new Map(batch.changes.decisions.map((decision) => [decision.id, decision]));
  if (decisions.size !== batch.changes.decisions.length) return success(allowed);
  const files = new Set<string>();
  for (const decision of batch.changes.decisions) {
    if (decision.action === "add") {
      files.add(decision.placement.file);
      continue;
    }
    const node = nodes.get(decision.id);
    if (node === undefined || node.layer !== request.layer || !sameChunkBefore(before, decision)) return success(allowed);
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
  const oldChunks = before.chunks.filter((chunk) => chunk.file === file);
  if (oldChunks.length === 0 || oldChunks.some((chunk) => chunk.layer !== request.layer)) return success(allowed);
  for (const node of batch.changes.graph.nodes.set) if (node.file !== file || node.layer !== request.layer) return success(allowed);
  for (const id of batch.changes.graph.nodes.remove) if (nodes.get(id)?.file !== file) return success(allowed);
  const lifecycle = input.meta.lifecycle;
  if (lifecycle === undefined || confirmBatches(lifecycle, request.before.history, upper).length === 0) return success(allowed);
  for (const edge of candidates) {
    const upperFile = nodes.get(edge.src)!.file;
    if (canonicalJson(upperFileProjection(before, upperFile)) !== canonicalJson(upperFileProjection(working, upperFile))) continue;
    const ids = new Set(before.chunks.filter((chunk) => chunk.file === upperFile).map((chunk) => chunk.id));
    const coverage = (snapshot: Specs.Snapshot) => snapshot.testCoverage.filter((item) => ids.has(item.test)).sort((a,b) => compareStr(a.test,b.test));
    if (canonicalJson(coverage(before)) === canonicalJson(coverage(working))) allowed.add(attachmentKey(edge));
  }
  return success(allowed);
}
async function confirmedOriginCoverage(input: {
  request: PrepareVersionProgressInput; meta: VersionMeta;
  batches: readonly Specs.ChangeBatch[]; locked: ReadonlySet<Protocol.ChunkId>;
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
  if (lifecycle !== undefined && confirmBatches(lifecycle, request.before.history, "fsd").length > 0 &&
      sameCoverageField(upperFileProjection(before, parent.file), upperFileProjection(working, parent.file))) allowed.set(batch.id, module);
  return success(allowed);
}
function currentContinuation(snapshot: Specs.Snapshot): {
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

function continuationPhaseGate(snapshot: Specs.Snapshot, layer: Protocol.Layer | "final"): Protocol.Result<null> {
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

function transitionAllowed(input: PrepareVersionProgressInput): boolean {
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
    return input.expectedPhase === creating &&
      (input.nextPhase === creating || input.nextPhase === confirmed);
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
  if (canonicalJson(design(before.semantic)) !== canonicalJson(design(working.semantic)))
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
    const disposition = old.dispositions.artifacts.filter((entry) => entry.source_path === file && entry.action === "reuse");
    const binding = before.semantic.artifacts.filter((entry) => entry.target === file && entry.owner === state.targetTddRoot);
    if (source.length !== 1 || disposition.length !== 1 || binding.length !== 1 ||
        disposition[0]!.target_tdd_root !== state.targetTddRoot || state.action !== "reuse" ||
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
  // Both fingerprints cover checked raw bytes and the complete storage structure.
  return materialized.data.storage.fingerprint === working.storage.fingerprint ? success(null)
    : failure("MUTATION_CONFLICT", "reuse bookkeeping changed unrelated specification storage");
}

/** Derive the real current layer and downstream scope from existing graph facts. */
function reopenedLayerChunks(snapshot: Specs.Snapshot, layer: Protocol.Layer): Protocol.Result<string[]> {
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
  for (const batch of history) if (stageMatchesLayer(batch, layer))
    for (const id of batchTouchedIds(batch)) latest.set(id, batch.id);
  return new Set(latest.values());
}

export async function prepareVersionProgress(input: PrepareVersionProgressInput): Protocol.AsyncResult<VersionProgressProposal> {
  try {
    if (!exactJson(input, ["project", "version", "before", "working", "layer", "expectedPhase", "nextPhase", "commit"]))
      return failure("USAGE_ERROR", "version progress has unknown or missing fields");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    if (!["prd", "fsd", "tdd"].includes(input.layer) || !["none", "pending", "reopen"].includes(input.commit) || !transitionAllowed(input))
      return failure("PHASE_NOT_OPEN", "version progress transition is not allowed");
    const before = checkedMutationSnapshot(input.before, "before"); if (!before.ok) return before;
    const working = checkedMutationSnapshot(input.working, "working"); if (!working.ok) return working;
    if (![before.data, working.data].every((snapshot) => sameProjectContext(snapshot.semantic.project, project.data) &&
        sameProjectContext(snapshot.storage.project, project.data) && sameVersionRef(snapshot.semantic.version, {kind:"version",id:version.data})))
      return failure("MUTATION_CONFLICT", "version progress snapshot belongs to another project or version");
    const continuity = validateWorkingContinuation(before.data, working.data); if (!continuity.ok) return continuity;
    if (input.commit !== "none" && working.data.revision !== before.data.revision) {
      const reuse = validateReuseProgress(input); if (!reuse.ok) return reuse;
    }
    const metadata = await readVersionMetaState(project.data, version.data); if (!metadata.ok) return metadata;
    const meta = metadata.data.meta, lifecycle = meta.lifecycle;
    if (isMerged(meta) || meta.phase !== input.expectedPhase) return failure("PHASE_NOT_OPEN", "version phase changed or is merged");
    if (lifecycle?.protocol !== "spec-lifecycle/2" || working.data.semantic.profile !== "spec-evolution/1")
      return failure("MIGRATION_REQUIRED", "version progress requires current business lifecycle state");
    if (lifecycle.mutationRevision !== before.data.revision) return failure("STALE_INPUT", "lifecycle revision is stale");
    const checked = validateLifecycleAgainstHistory(lifecycle, before.data); if (!checked.ok) return checked;
    const batches = working.data.history?.batches ?? [], committedSet = new Set(lifecycle.committedBatchIds), invalidatedSet = new Set(lifecycle.invalidatedBatchIds);
    let committedIds = [...committedSet], invalidatedIds = [...invalidatedSet];
    let committed: string[] = [], reopened: string[] = [], changes: string[] = [], invalidatedChanges: string[] = [];
    if (input.commit === "none") {
      const previous = new Set((before.data.history?.batches ?? []).map((batch) => batch.id));
      const appended = batches.filter((batch) => !previous.has(batch.id));
      const locked = lockedTouchedIds(lifecycle, before.data.history, before.data.semantic, input.layer);
      const allowed = await confirmedExistingAttachments({ request: input, meta, batches: appended, locked }); if (!allowed.ok) return allowed;
      const coverage = await confirmedOriginCoverage({ request: input, meta, batches: appended, locked }); if (!coverage.ok) return coverage;
      const conflict = lockedWriteConflict(appended, locked, before.data.semantic, working.data.semantic, allowed.data, coverage.data);
      if (conflict !== undefined) return failure("PHASE_NOT_OPEN", "chunk is locked; reopen before changing it", {chunk:conflict});
    } else if (input.commit === "pending") {
      let eligible = batches.filter((batch) => stageMatchesLayer(batch,input.layer) && !committedSet.has(batch.id) && !invalidatedSet.has(batch.id));
      const confirming = input.nextPhase === phaseForLayer(input.layer,true);
      if (confirming) {
        const closed = continuationPhaseGate(working.data.semantic,input.layer); if (!closed.ok) return closed;
        const report = validateSpec({snapshot:working.data.semantic,validation:{stage:input.layer,pendingAllowed:input.layer!=="tdd",policy:working.data.policy,
          required:[...new Set([...working.data.semantic.chunks.filter((chunk)=>chunk.layer===input.layer).map((chunk)=>chunk.id),
            ...(input.layer==="tdd"?currentContinuation(working.data.semantic).selected.map((item)=>item.source.tddRoot):[])])].sort(compareStr)}});
        if (!report.ok) return report;
        if (!report.data.passed) return failure("SPEC_INVALID", "layer obligations are incomplete", {issues:report.data.issues});
      }
      if (confirming && eligible.length === 0 && confirmBatches(lifecycle, working.data.history, input.layer).length === 0) {
        // A fresh confirmation may explicitly accept the current retained design
        // after reopen; its former ordinary batches are not permanently unusable.
        const retained = retainedLayerBatches(batches, input.layer);
        eligible = batches.filter((batch) => retained.has(batch.id) && invalidatedSet.has(batch.id));
        for (const batch of eligible) invalidatedSet.delete(batch.id);
        invalidatedIds = invalidatedIds.filter((id) => invalidatedSet.has(id));
      }
      if (eligible.length === 0 && (!confirming || confirmBatches(lifecycle,working.data.history,input.layer).length===0)) return failure("COMMIT_EMPTY", "no eligible layer changes");
      changes=eligible.map((batch)=>batch.id);
      committedIds=batches.map((batch)=>batch.id).filter((id)=>(committedSet.has(id)||changes.includes(id))&&!invalidatedSet.has(id));
      committed=touchedIds(confirming?batches.filter((batch)=>stageMatchesLayer(batch,input.layer)&&committedIds.includes(batch.id)):eligible);
      if (confirming) committed = [...new Set([...committed, ...working.data.semantic.chunks
        .filter((chunk) => chunk.layer === input.layer).map((chunk) => chunk.id)])].sort(compareStr);
    } else {
      const scope = reopenedLayerChunks(before.data.semantic, input.layer); if (!scope.ok) return scope;
      reopened = scope.data;
      const affected = new Set(reopened);
      const invalidated=(before.data.history?.batches??[]).filter((batch)=>
        batchStageRank(layerOfBatch(batch))>=layerRank(input.layer) && !invalidatedSet.has(batch.id) &&
        (batch.validation.stage === "final" || batchTouchedIds(batch).some((id) => affected.has(id))));
      invalidatedChanges=invalidated.map((batch)=>batch.id);
      invalidatedChanges.forEach((id)=>invalidatedSet.add(id));
      invalidatedIds=(working.data.history?.batches??[]).map((batch)=>batch.id).filter((id)=>invalidatedSet.has(id));
      committedIds=committedIds.filter((id)=>!invalidatedSet.has(id));
    }
    const nextLifecycle: VersionLifecycleProjection={protocol:"spec-lifecycle/2",mutationRevision:working.data.revision,
      committedBatchIds:committedIds,invalidatedBatchIds:invalidatedIds,baseRevision:lifecycle.baseRevision};
    const nextMeta=phaseCompatibility({...meta,lifecycle:nextLifecycle},input.nextPhase);
    return success({sourceRevision:writeSetSourceRevision({project:project.data,version:version.data,mutationRevision:before.data.revision,meta:metadata.data,profile:working.data.semantic.profile}),
      versionRevision:versionProjectionRevision(nextMeta),version:version.data,layer:input.layer,commit:input.commit,phase:input.nextPhase,
      committed,reopened,changes,invalidatedChanges,writes:metaWrite(project.data,metadata.data,nextMeta)});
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

function sourceForVersion(
  source: Protocol.Source,
  version: Protocol.VersionRef,
): Protocol.Source {
  return { ...source, version };
}

function carryBaselineSemantic(
  baseline: Specs.MutationSnapshot,
  version: Protocol.VersionRef,
): Protocol.Result<Specs.Snapshot> {
  if (baseline.semantic.continuation !== undefined) {
    return failure("SOURCE_INVALID", "a baseline cannot carry a working version's current continuation selection", {
      field: "baseline.semantic.continuation",
    });
  }
  const documents = baseline.semantic.documents.map((document) => ({
    ...document,
    version,
  }));
  const chunks = baseline.semantic.chunks.map((chunk) => ({
    ...chunk,
    source: sourceForVersion(chunk.source, version),
  }));
  return rehashSnapshot({
    profile: "spec-evolution/1",
    project: baseline.semantic.project,
    version,
    chunks,
    edges: baseline.semantic.edges,
    documents,
    artifacts: baseline.semantic.artifacts,
    testCoverage: baseline.semantic.testCoverage,
    interfaceExports: baseline.semantic.interfaceExports,
    dependencyUses: baseline.semantic.dependencyUses,
    retiring: [],
  });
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

function workingPrestateFromBaseline(
  baseline: OpeningStorageSources,
  version: Protocol.VersionRef,
  migration: boolean,
): Protocol.Result<Specs.MutationSnapshot> {
  const layout = versionLayout(version, migration);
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
  const storage = rehashStorage({
    protocol: "spec-storage/1",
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
      absent(layout.retiringPath, "retiring"),
      rawEntryForVersion(profileEntry, { kind: "baseline" }),
      ...(!migration ? baseline.storage.entries.filter(entry => entry.key.role === "document") : []),
    ],
  });
  if (!storage.ok) return storage;
  const empty = rehashSnapshot({
    profile: "spec-evolution/1",
    project: baseline.semantic.project,
    version,
    chunks: [],
    edges: [],
    documents: [],
    artifacts: [],
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  });
  if (!empty.ok) return empty;
  return rehashMutation({
    semantic: empty.data,
    storage: storage.data,
    policy: { ...baseline.policy, profile: "spec-evolution/1", strictCore: true },
    profileState: baseline.profileState,
    history: null,
  });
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
    chunks: [],
    edges: [],
    documents: [],
    artifacts: [],
    testCoverage: [],
    migration: {
      protocol: "spec-migration/1",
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
        targetTddRoot: null,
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
function hostRepositoryAvailable(project:Protocol.ProjectContext):Protocol.Result<boolean>{
  const state=repositoryObservation(project.cwd);return state.ok?success(state.data.available):state;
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
async function collectMigrationPreflight(project:Protocol.ProjectContext,options:{checkActivity?:boolean;blockers?:MigrationInspection["blockers"]}={}):Protocol.AsyncResult<MigrationPreflightDetail>{
  if(options.checkActivity!==false){
    const states=await listVersionMetaStates(project);if(!states.ok)return states;
    const active=activeVersionsFromMeta(states.data.map((state)=>({version:state.meta.version,meta:state.meta})));
    if(active.length>0){const code=active.length===1?"ACTIVE_VERSION_EXISTS":"ACTIVE_VERSION_CONFLICT";
      const message="migration requires no active version: "+active.join(", ");
      if(options.blockers===undefined)return failure(code,message);options.blockers.push({code,message});}
    if(states.data.length>0&&!states.data.some((state)=>isMerged(state.meta))){const message="migration requires a merged baseline";
      if(options.blockers===undefined)return failure("PROJECT_NOT_READY",message);options.blockers.push({code:"PROJECT_NOT_READY",message});}
  }
  const baseline=await readMutationSnapshot({project,version:{kind:"baseline"}});if(!baseline.ok)return baseline;
  if(baseline.data.semantic.profile!=="legacy-v019")return failure("MIGRATION_UNSUPPORTED","migration requires a legacy-v019 baseline");
  const configuration=await readConfiguration({project,profile:"legacy-v019"});if(!configuration.ok)return configuration;
  const sources=await readArtifactSources(project,baseline.data.semantic);if(!sources.ok)return sources;
  const host=gitObservation(project.cwd);if(!host.ok)return host;
  const docs=gitObservation(path.dirname(project.docsRoot));if(!docs.ok)return docs;
  for(const [name,cwd]of[["host",project.cwd],["docs",path.dirname(project.docsRoot)]]as const){
    const status=runGitSync(cwd,["status","--porcelain=v1","--untracked-files=all"]);
    if(status.error!==undefined||status.status!==0)return failure("GIT_FAILED","cannot read "+name+" migration worktree");
    if(status.stdout!==""){const message="migration requires a clean "+name+" repository";
      if(options.blockers===undefined)return failure("PROJECT_NOT_READY",message);options.blockers.push({code:"PROJECT_NOT_READY",message});}
  }
  const candidates=await migrationCandidates(project,host.data.head);if(!candidates.ok)return candidates;
  const artifacts=new Map(sources.data.artifacts.map((entry)=>[pathIdentity(projectPathToAbsolute(project,entry.path)),entry]));
  if(artifacts.size!==sources.data.artifacts.length)return failure("SOURCE_INVALID","migration artifacts have duplicate owners");
  for(const candidate of candidates.data.entries){const identity=pathIdentity(projectPathToAbsolute(project,candidate.path)),owned=artifacts.get(identity);
    if(owned!==undefined&&owned.sha256!==candidate.sha256)return failure("MIGRATION_STALE","migration artifact differs from its selected baseline",{file:candidate.path});
    artifacts.set(identity,owned===undefined?{path:candidate.path,sha256:candidate.sha256,owner:null}:{...owned,path:candidate.path});}
  const all=[...artifacts.values()].sort((a,b)=>compareStr(a.path,b.path));
  try{readRepositories(project.cwd);}catch(error){return caughtFailure(error,"migration repository configuration is unavailable");}
  return success({result:{protocol:"spec-migration/1",sourceProfile:"legacy-v019",targetProfile:"spec-evolution/1",eligible:true,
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
export async function inspectMigrationPreflight(input:{project:Protocol.ProjectContext}):Protocol.AsyncResult<MigrationInspection>{
  try{if(!exactJson(input,["project"]))return failure("USAGE_ERROR","migration inspection requires only project");
    const project=validateProjectContext(input.project);if(!project.ok)return project;
    const blockers:MigrationInspection["blockers"]=[];const result=await collectMigrationPreflight(project.data,{blockers});if(!result.ok)return result;
    return success({protocol:"spec-migration/1",sourceProfile:"legacy-v019",targetProfile:"spec-evolution/1",baselineFingerprint:result.data.result.baselineFingerprint,eligible:blockers.length===0,blockers});
  }catch(error){return caughtFailure(error,"inspectMigrationPreflight failed");}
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

async function migrationOpeningPrestate(prestate: Specs.MutationSnapshot, baseline: OpeningStorageSources,
  migration: NonNullable<Specs.Snapshot["migration"]>, operation: "open" | "read"): Protocol.AsyncResult<Specs.MutationSnapshot> {
  const project = prestate.semantic.project;
  const legacyEntries = baseline.storage.entries.filter(entry => entry.key.role === "graph" || entry.key.role === "index");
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
  const legacySourceFingerprint = hashStorage({ ...previousStorage, completeRoots: [], entries: legacyEntries });
  if (!legacySourceFingerprint.ok) return legacySourceFingerprint;
  return rehashMutation({ semantic: prestate.semantic, storage: storage.data, policy: prestate.policy, history: null,
    profileState: { persisted: "legacy-v019", view: "spec-evolution/1", sourceFingerprint: legacySourceFingerprint.data,
      transition: { from: "legacy-v019", to: "spec-evolution/1", migrationRevision: migration.baselineFingerprint } } });
}

/** Construct the opening view and its finite writes from the same initial facts. */
async function materializeOpeningMutation(baseline: OpeningStorageSources, semantic: Specs.Snapshot, operation: "open" | "read"):
Protocol.AsyncResult<{ snapshot: Specs.MutationSnapshot; writes: Foundation.WriteSet }> {
  const prestate = workingPrestateFromBaseline(baseline, semantic.version, semantic.migration !== undefined);
  if (!prestate.ok) return prestate;
  const before = semantic.migration === undefined ? prestate :
    await migrationOpeningPrestate(prestate.data, baseline, semantic.migration, operation);
  if (!before.ok) return before;
  const { policy, profileState } = before.data;
  const materialized = materializeSpecStorage({ before: before.data, after: semantic, history: null, profileState });
  if (!materialized.ok) return materialized;
  const snapshot = rehashMutation({ semantic, storage: materialized.data.storage, policy, profileState, history: null });
  return snapshot.ok ? success({ snapshot: snapshot.data, writes: materialized.data.writes }) : snapshot;
}

async function prepareWorkingVersion(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  migration?: { protocol: "spec-migration/1"; baselineFingerprint: Protocol.Sha256 };
}): Protocol.AsyncResult<PreparedWorkingVersion> {
  const baseline = await readMutationSnapshot({
    project: input.project,
    version: { kind: "baseline" },
  });
  if (!baseline.ok) return baseline;
  const versionRef: Protocol.VersionRef = { kind: "version", id: input.version };
  if (input.migration === undefined) {
    if (baseline.data.semantic.profile !== "spec-evolution/1") {
      return failure("MIGRATION_REQUIRED", "legacy baseline requires an explicit migration request", {
        field: "migration",
      });
    }
    const semantic = carryBaselineSemantic(baseline.data, versionRef);
    if (!semantic.ok) return semantic;
    const opening = await materializeOpeningMutation(baseline.data, semantic.data, "open");
    return opening.ok ? success({ ...opening.data, sourceRevision: baseline.data.revision,
      migrationFingerprint: null, baseline: baseline.data }) : opening;
  }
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
  return opening.ok ? success({ ...opening.data, sourceRevision: preflight.data.result.baselineRevision,
    migrationFingerprint: preflight.data.result.baselineFingerprint,
    baseline: migrationBaseline, migrationPreflight: preflight.data }) : opening;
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

async function lightweightNewVersionState(
  project: Protocol.ProjectContext,
  meta: VersionMeta,
): Protocol.AsyncResult<VersionState> {
  const lifecycle = meta.lifecycle;
  if (lifecycle === undefined) {
    return failure("SOURCE_MISSING", `version lifecycle is missing: ${meta.version}`);
  }
  const historyPath = `project-docs/.meta/spec-history/${meta.version}.json`;
  const state = await readBytes({ scope: { root: project.cwd }, path: historyPath });
  if (!state.ok) return state;
  let history: Specs.ChangeHistory | null = null;
  if (state.data.state === "unreadable") {
    return failure("READ_FAILED", state.data.issue.message, {
      file: historyPath,
      issues: [state.data.issue],
    });
  }
  if (state.data.state === "loaded") {
    const decoded = decodeRecord({ format: "json", bytes: state.data.bytes });
    if (!decoded.ok || decoded.data.value === null || typeof decoded.data.value !== "object") {
      return failure("SOURCE_INVALID", `version history is invalid: ${historyPath}`, { file: historyPath });
    }
    const envelope = decoded.data.value as Record<string, unknown>;
    if (envelope.schema !== "ait-spec-history/1") {
      return failure("SOURCE_INVALID", `version history has the wrong schema: ${historyPath}`, {
        file: historyPath,
      });
    }
    const parsed = SpecsChangeHistorySchema.safeParse(envelope.history);
    if (!parsed.success) {
      return failure("SOURCE_INVALID", `version history is invalid: ${parsed.error.issues[0]?.message ?? historyPath}`, {
        file: historyPath,
      });
    }
    history = parsed.data;
  }
  const historyIds = new Set((history?.batches ?? []).map((batch) => batch.id));
  for (const id of [...lifecycle.committedBatchIds, ...lifecycle.invalidatedBatchIds]) {
    if (!historyIds.has(id)) {
      return failure("SOURCE_INVALID", `version lifecycle references missing history batch ${id}`, {
        file: historyPath,
      });
    }
  }
  const committed = new Set(lifecycle.committedBatchIds);
  const invalidated = new Set(lifecycle.invalidatedBatchIds);
  const decisions = latestDecisions(history);
  if (isMerged(meta) && lifecycle.protocol === "spec-lifecycle/2" &&
      (meta.docs_commit !== null || meta.revert_anchor?.docs_ref !== meta.version ||
        meta.revert_anchor.code_result !== meta.code_result ||
        meta.code_result !== null && !GIT_COMMIT_PATTERN.test(meta.code_result))) {
    return failure("SOURCE_INVALID", "Merged version metadata has an inconsistent document or code binding", {
      file: metaProjectPath(meta.version),
    });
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
    chunkStates: [...decisions.entries()].map(([id, value]) => ({
      id,
      layer: id.startsWith("[PRD]-") ? "prd" : id.startsWith("[FSD]-") ? "fsd" : "tdd",
      state: committed.has(value.batchId) && !invalidated.has(value.batchId)
        ? "committed" as const
        : "working" as const,
      action: actionOfDecision(value.decision),
    })),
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
  const historyCheck = validateLifecycleAgainstHistory(lifecycle, snapshotResult.data);
  if (!historyCheck.ok) return historyCheck;
  const layerRecord = input.frozenStart === true ? success<LayerStateRecord | null>(null)
    : await readLayerStateRecord(input.project, input.meta.version, snapshotResult.data.history);
  if (!layerRecord.ok) return layerRecord;
  const working = layerRecord.data?.kind === "current" ? layerRecord.data.capture.state : null;
  if (working !== null && (lifecycle.protocol !== "spec-lifecycle/2" || working.base.revision !== lifecycle.baseRevision))
    return failure("SOURCE_INVALID", "layer current base does not match the version lifecycle", { field: "base.revision" });
  const committed = new Set(lifecycle.committedBatchIds);
  const invalidated = new Set(lifecycle.invalidatedBatchIds);
  const decisions = latestDecisions(snapshotResult.data.history);
  const chunkStates = [...decisions.entries()].map(([id, value]) => ({
    id,
    layer: snapshotResult.data.semantic.chunks.find((chunk) => chunk.id === id)?.layer ??
      snapshotResult.data.semantic.migration?.sourceChunks.find((chunk) => chunk.id === id)?.layer ??
      (id.startsWith("[PRD]-") ? "prd" : id.startsWith("[FSD]-") ? "fsd" : "tdd"),
    state: committed.has(value.batchId) && !invalidated.has(value.batchId)
      ? "committed" as const
      : "working" as const,
    action: actionOfDecision(value.decision),
  }));
  const migration = snapshotResult.data.semantic.migration;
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

export async function readVersionSnapshot(input: {
  project: Protocol.ProjectContext;
  version?: Protocol.VersionId;
  includeReviewContext?: boolean;
}): Protocol.AsyncResult<VersionState> {
  try {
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
      const active = await readActiveVersionIdentity({ project: project.data }); if (!active.ok) return active;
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

export interface PublicationRefs {
  revision: Protocol.Sha256;
  docsTags: string[];
  bindings: { version: Protocol.VersionId; docsCommit: string; docsTag: string | null;
    codeCommit: string | null; metadataPath: Protocol.ProjectPath; metadataSha256: Protocol.Sha256 }[];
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

/** Enumerate registered bindings from the exact Git objects that will be published. */
export async function readPublicationRefs(input: { project: Protocol.ProjectContext }): Protocol.AsyncResult<PublicationRefs> {
  try {
    if (!plainBusinessData(input) || !exactJson(input, ["project"])) return failure("USAGE_ERROR", "publication references require only project");
    const project = finalSourceMust(validateProjectContext(input.project));
    const cwd = path.dirname(project.docsRoot);
    const head = finalSourceMust(gitObservation(cwd)).head;
    const host = finalSourceMust(hostRepositoryAvailable(project));
    const tree = runGitSync(cwd, ["ls-tree", "-r", "-z", "--name-only", head, "--", ".meta/versions"]);
    if (tree.error !== undefined || tree.status !== 0) return failure("GIT_FAILED", "cannot enumerate publication metadata from docs HEAD");
    const versions: string[] = [];
    for (const file of tree.stdout.split("\0").filter(Boolean)) {
      const match = /^\.meta\/versions\/(v\d+\.\d+)\.yaml$/.exec(file);
      if (match === null) return failure("SOURCE_INVALID", "publication contains an invalid version metadata path", { file });
      versions.push(match[1]!);
    }
    versions.sort(compareVersionIds);
    const bindings: PublicationRefs["bindings"] = [];
    const docsTags = new Set<string>();
    const append = (version: string, commit: string, tag: string | null, expected?: VersionMeta): Protocol.Result<VersionMeta> => {
      const saved = committedVersionMetadata(cwd, commit, version); if (!saved.ok) return saved;
      const meta = saved.data.meta;
      const codeCommit = meta.code_result ?? (meta.lifecycle === undefined ? meta.code_base : null);
      if (meta.lifecycle !== undefined && (isMerged(meta) && meta.revert_anchor?.docs_ref !== version ||
          meta.revert_anchor !== null && (meta.revert_anchor.docs_ref !== version || meta.revert_anchor.code_result !== meta.code_result) || expected !== undefined &&
            (expected.revert_anchor?.docs_ref !== version || expected.code_result !== meta.code_result))) {
        return failure("SOURCE_INVALID", "publication metadata has an inconsistent short tag or code binding", { file: saved.data.metadataPath });
      }
      if (codeCommit === null) {
        if (host) return failure("SOURCE_INVALID", "publication metadata has no code binding for its Git host", { file: saved.data.metadataPath });
      } else {
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(codeCommit) || !host) return failure("SOURCE_INVALID", "publication code binding is invalid or its host is unavailable");
        const object = runGitSync(project.cwd, ["cat-file", "-e", codeCommit + "^{commit}"]);
        if (object.error !== undefined) return failure("GIT_FAILED", "cannot inspect publication code object");
        if (object.status !== 0) return failure("SOURCE_MISSING", "registered publication code object is unavailable");
      }
      if (expected !== undefined && (expected.code_result ?? expected.code_base) !== codeCommit) return failure("SOURCE_INVALID", "registered tag metadata has another code binding");
      bindings.push({ version, docsCommit: commit, docsTag: tag, codeCommit,
        metadataPath: saved.data.metadataPath, metadataSha256: sha256Bytes(saved.data.bytes) });
      return success(meta);
    };
    for (const version of versions) {
      const meta = finalSourceMust(append(version, head, null));
      if (!isMerged(meta)) continue;
      const anchor = meta.revert_anchor?.docs_ref;
      if (anchor !== undefined && anchor !== "") {
        const tag = anchor.startsWith("refs/tags/") ? anchor : "refs/tags/" + anchor;
        if (!new RegExp("^refs/tags/(?:ait/)?" + version.replace(".", "\\.") + "$").test(tag) ||
            meta.lifecycle !== undefined && tag !== "refs/tags/" + version) return failure("SOURCE_INVALID", "registered docs tag does not match its version");
        const resolved = runGitSync(cwd, ["rev-parse", "--verify", tag + "^{commit}"]);
        if (resolved.error !== undefined) return failure("GIT_FAILED", "cannot inspect registered publication tag");
        if (resolved.status !== 0) return failure("SOURCE_MISSING", "registered publication tag is missing: " + tag);
        const commit = resolved.stdout.trim();
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return failure("SOURCE_INVALID", "publication tag did not resolve to an exact commit");
        const name = tag.slice("refs/tags/".length);
        finalSourceMust(append(version, commit, name, meta));
        if (meta.lifecycle !== undefined) {
          const direct = runGitSync(cwd, ["rev-parse", "--verify", tag]);
          if (direct.error !== undefined) return failure("GIT_FAILED", "cannot inspect original short tag object");
          if (direct.status !== 0 || direct.stdout.trim() !== commit) return failure("SOURCE_INVALID", "version short tag is not the exact document commit");
          docsTags.add(name);
        }
      } else if (meta.docs_commit !== null) {
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(meta.docs_commit)) return failure("SOURCE_INVALID", "legacy docs commit is invalid");
        const legacy = finalSourceMust(committedVersionMetadata(cwd, meta.docs_commit, version));
        if ((legacy.meta.code_result ?? legacy.meta.code_base) !== (meta.code_result ?? meta.code_base)) {
          return failure("SOURCE_INVALID", "legacy registered docs commit has another code binding");
        }
      } else return failure("SOURCE_MISSING", "merged publication version has no registered docs anchor");
    }
    bindings.sort((a, b) => compareVersionIds(a.version, b.version) || compareStr(a.docsTag ?? "", b.docsTag ?? "") || compareStr(a.docsCommit, b.docsCommit));
    const tags = [...docsTags].sort(compareStr);
      return success({ revision: lifecycleDomainHash("ait-publication-refs/1", { head, docsTags: tags, bindings }), docsTags: tags, bindings });
  } catch (error) { return finalSourceError(error, "cannot read publication references"); }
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


/** Resolve the live document baseline at the version operation boundary. */
async function openingBaseline(project: Protocol.ProjectContext, version: string,
  baseline: Specs.MutationSnapshot, versions: readonly string[], observedHead?: string):
Protocol.AsyncResult<{ version: string; hostCommit: string | null } | null> {
  const cwd = path.dirname(project.docsRoot);
  const observed = observedHead === undefined ? repositoryObservation(cwd) : success({ head: observedHead });
  if (!observed.ok) return observed;
  const head = observed.data.head;
  const emptyBaseline = baseline.semantic.documents.length === 0 && baseline.semantic.chunks.length === 0;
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
    const layout = baseline.storage.layout;
    const paths = [layout.view.documentsRoot, layout.view.indexPath, layout.view.graphPath, layout.view.retiringPath, layout.profilePath]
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
    }
    return success({ version: id, hostCommit });
  }
  return failure("SOURCE_MISSING", "No merged version produced the current document baseline");
}

export async function openVersion(input:{project:Protocol.ProjectContext;version:Protocol.VersionId;title?:string;
  migration?:{protocol:"spec-migration/1";baselineFingerprint:Protocol.Sha256}}):Protocol.AsyncResult<VersionState>{
  try{
    if(input===null||typeof input!=="object"||Array.isArray(input)||Object.keys(input).some((key)=>!["project","version","title","migration"].includes(key))||
      !("project"in input)||!("version"in input))return failure("USAGE_ERROR","openVersion has unknown or missing fields");
    const project=validateProjectContext(input.project);if(!project.ok)return project;
    const version=validateVersionId(input.version);if(!version.ok)return version;
    if(input.title!==undefined&&(typeof input.title!=="string"||input.title.includes("\0")))return failure("USAGE_ERROR","title is invalid");
    if(input.migration!==undefined&&(!exactJson(input.migration,["protocol","baselineFingerprint"])||input.migration.protocol!=="spec-migration/1"||!SHA256_PATTERN.test(input.migration.baselineFingerprint)))
      return failure("USAGE_ERROR","migration request is invalid");
    const versions=await listVersionMetaIds(project.data);if(!versions.ok)return versions;
    if(versions.data.includes(version.data))return failure("MUTATION_CONFLICT","version already exists");
    const active=await readActiveVersionIdentity({project:project.data});
    if(active.ok)return failure("ACTIVE_VERSION_EXISTS","active version exists: "+active.data.version);
    if(active.code!=="NO_ACTIVE_VERSION")return active;
    const prepared=await prepareWorkingVersion({project:project.data,version:version.data,...(input.migration===undefined?{}:{migration:input.migration})});if(!prepared.ok)return prepared;
    const createdAt=new Date().toISOString(),instanceId=randomUUID();
    const source:LayerWorkingState={schema:"ait-layer-current/1",version:version.data,instanceId,epochs:{prd:0,fsd:0,tdd:0},originalRequest:null,
      base:{path:metaProjectPath(version.data),sha256:prepared.data.snapshot.semantic.revision,revision:prepared.data.snapshot.revision,
        ...(prepared.data.snapshot.semantic.migration===undefined?{}:{configurationRevision:prepared.data.snapshot.semantic.migration.observation.configRevision})},
      semanticRevision:prepared.data.snapshot.semantic.revision,historyLength:0,historyHead:null,pending:[],acceptedFiles:[]};
    const migration = prepared.data.migrationPreflight?.result;
    const parent = await openingBaseline(project.data, version.data, prepared.data.baseline, versions.data, migration?.docsCommit);
    if (!parent.ok) return parent;
    const host = migration !== undefined ? success({ head: migration.hostCommit }) :
      parent.data !== null ? success({ head: parent.data.hostCommit }) : repositoryObservation(project.data.cwd);
    if (!host.ok) return host;
    const meta=parseWithDefaults(VersionMetaSchema,{version:version.data,created_at:createdAt,title:input.title??null,dependencies:{based_on:parent.data?.version??null},phase:"empty",code_base:host.data.head,
      lifecycle:{protocol:"spec-lifecycle/2",mutationRevision:prepared.data.snapshot.revision,baseRevision:prepared.data.snapshot.revision,committedBatchIds:[],invalidatedBatchIds:[]}});
    const additions:Foundation.Write[]=[];
    const add=async(relative:string,bytes:Uint8Array):Protocol.AsyncResult<null>=>{
      const state=await readBytes({scope:{root:project.data.cwd},path:relative});if(!state.ok)return state;
      if(state.data.state==="unreadable")return failure("READ_FAILED",state.data.issue.message,{issues:[state.data.issue]});
      if(state.data.state!=="absent")return failure("MUTATION_CONFLICT","version business path is already occupied",{file:relative});
      additions.push(writeForBytes(relative,{state:"absent"},bytes));return success(null);
    };
    const initial=await newVersionState({project:project.data,meta,includeReviewContext:false,snapshot:prepared.data.snapshot,frozenStart:true});if(!initial.ok)return initial;
    for(const [relative,bytes]of[[metaProjectPath(version.data),Buffer.from(dumpModel(currentMetadata(meta)),"utf8")],
      [lifecyclePath(version.data),encodeCanonicalJson(source)]]as const){const added=await add(relative,bytes);if(!added.ok)return added;}
    if(prepared.data.migrationPreflight!==undefined){const catalog=prepared.data.migrationPreflight.artifactCandidates;
      const added=await add("project-docs/.meta/generation/"+version.data+"/migration-sources.json",encodeCanonicalJson({schema:"ait-migration-artifact-sources/2",version:version.data,instanceId,...catalog}));if(!added.ok)return added;}
    const written=await applyFileSets({fileSets:[prepared.data.writes,{scope:{root:project.data.cwd},changes:additions}]});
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
const finalOutcomeSchema = z.object({
  ran: z.boolean(), passed: z.boolean(), exitCode: z.number().int().nullable(),
  evidence: z.array(finalAcceptanceEvidenceSchema), changedFiles: z.array(finalPathSchema),
  issues: z.array(finalIssueSchema),
}).strict();
const finalBindingSchema = z.object({
  docsCommit: z.string().nullable(), hostCommit: z.string().nullable(),
  docsAnchor: z.string().nullable(),
}).strict();
const finalSourceSchema = z.object({
  materialFingerprint: finalHashSchema, mutationRevision: finalHashSchema,
  baselineRevision: finalHashSchema, policyFingerprint: finalHashSchema,
  historyFingerprint: finalHashSchema, generationFingerprint: finalHashSchema,
  reviewFingerprint: finalHashSchema, acceptancePlanFingerprint: finalHashSchema,
  acceptanceRecordsFingerprint: finalHashSchema, artifactFingerprint: finalHashSchema,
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
function finalToken(request:FinalConfirmationRecord["request"],fingerprint:string):string{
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
  const decoded=decodeRecord({format:"json",bytes:raw.data.bytes});if(!decoded.ok)return decoded;
  const parsed=finalRecordSchema.safeParse(decoded.data.value);
  if(!parsed.success){
    const historical=historicalFinalRecord(decoded.data.value,version);
    if(historical.ok)return success({record:historical.data,before:{state:"loaded",sha256:raw.data.sha256}});
    const issue=parsed.error.issues[0];
    return failure("SOURCE_INVALID","final confirmation record is invalid",{file,...(issue===undefined?{}:{field:issue.path.map(String).join(".")})});
  }
  const record=parsed.data;
  if(record.request.version!==version||record.result.version!==version||record.result.fingerprint!==record.request.source.materialFingerprint||
      record.result.confirmationToken!==finalToken(record.request,record.result.fingerprint)||record.result.binding.docsAnchor!==version||
      !record.result.acceptance.passed||record.result.acceptance.exitCode!==0||record.result.acceptance.evidence.length===0||
      new Set(record.request.artifactPaths).size!==record.request.artifactPaths.length||
      record.request.artifactPaths.some((entry,index)=>index>0&&compareStr(record.request.artifactPaths[index-1]!,entry)>=0))
    return failure("SOURCE_INVALID","final confirmation has inconsistent business fields",{file});
  return success({record,before:{state:"loaded",sha256:raw.data.sha256}});
}
interface FinalFacts {
  meta: VersionMetaState;
  creation: Omit<LayerLifecycleState, "base"> & { base: Pick<Specs.MutationSnapshot, "semantic" | "revision"> };
  snapshot: Specs.MutationSnapshot;
  baseline: Specs.MutationSnapshot;
  validation: Specs.ValidationInput;
  review: Awaited<ReturnType<typeof readInterfaceReviewRecords>> & { ok: true };
  reviewContext: InterfaceReviewContext;
  generation: GenerationRecords;
  acceptanceRecords: Acceptance.Records;
  plan: Acceptance.Plan | null;
  outcome: Acceptance.Outcome;
  source: FinalConfirmationSource;
  artifactPaths: string[];
  checks: Specs.EvidenceCheck[];
  acceptanceFacts: Acceptance.CurrentAcceptanceFacts | null;
  validationReport: Protocol.CheckReport;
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
function checkedFinalGenerationRecord(generation: GenerationRecords, snapshot: Specs.Snapshot,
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
function qualifiedFinalAcceptance(facts: FinalFacts, records: Acceptance.Records, item: Acceptance.Evidence,
  stored: FinalAcceptanceRecord): boolean {
  if (stored.reference !== null) return records.ledger.activeIds.includes(stored.reference.id);
  const current = facts.acceptanceFacts;
  if (facts.snapshot.semantic.migration === undefined || current === null ||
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

function substantiveSnapshot(snapshot: Specs.Snapshot): unknown {
  const { project: _project, version: _version, revision: _revision, migration, ...body } = snapshot;
  if (migration === undefined) return body;
  const { observation: _observation, authorizedEffects: _effects, ...material } = migration;
  return { ...body, migration: material };
}

async function collectFinalFacts(input: {
  project: Protocol.ProjectContext; version: string;
  configured: boolean;
}): Protocol.AsyncResult<FinalFacts> {
  const active = await readActiveVersionIdentity({ project: input.project });
  if (!active.ok) return active.code === "NO_ACTIVE_VERSION"
    ? failure("PHASE_NOT_OPEN", "final confirmation requires this version to be the unique active version") : active;
  if (active.data.version !== input.version) return failure("PHASE_NOT_OPEN",
    "final confirmation requires this version to be the unique active version");
  const meta = await readVersionMetaState(input.project, input.version);
  if (!meta.ok) return meta;
  if (meta.data.meta.lifecycle === undefined) return failure("MIGRATION_REQUIRED",
    "final confirmation requires a spec-evolution lifecycle");
  if (isMerged(meta.data.meta)) return failure("PHASE_NOT_OPEN", "merged confirmation is immutable");
  if (!["tdd-confirm", "version-confirmed"]
    .includes(meta.data.meta.phase)) return failure("PHASE_NOT_OPEN", "final confirmation requires TDD confirmation");
  const snapshot = await readMutationSnapshot({ project: input.project, version: { kind: "version", id: input.version } });
  if (!snapshot.ok) return snapshot;
  const lifecycle = meta.data.meta.lifecycle;
  if (snapshot.data.semantic.profile !== "spec-evolution/1") return failure("MIGRATION_REQUIRED", "final snapshot is not spec-evolution/1");
  const continuity = continuationPhaseGate(snapshot.data.semantic, "final");
  if (!continuity.ok) return continuity;
  const selectedRetirements = currentContinuation(snapshot.data.semantic).selected;
  if(lifecycle.protocol!=="spec-lifecycle/2")return failure("MIGRATION_REQUIRED","final confirmation requires current lifecycle state");
  if(lifecycle.mutationRevision!==snapshot.data.revision)return failure("STALE_INPUT","final lifecycle source changed");
  const history = validateLifecycleAgainstHistory(lifecycle, snapshot.data);
  if (!history.ok) return history;
  for(const layer of ["prd","fsd","tdd"]as const){
    if(confirmBatches(lifecycle,snapshot.data.history,layer).length===0)return failure("CONFIRMATION_REQUIRED","a layer has no live confirmed decision batch",{field:layer});
  }
  const creation=await readLayerOrigin({project:input.project,version:input.version});if(!creation.ok)return creation;
  if(creation.data.state.base.revision!==lifecycle.baseRevision)return failure("SOURCE_INVALID","version base differs from its lifecycle metadata");
  const { readPendingLayerImpacts } = await import("../new-model/model-manager.js");
  const pending = await readPendingLayerImpacts({ project: input.project, version: input.version });
  if (!pending.ok) return pending;
  if (pending.data.length > 0) return failure("IMPACT_UNRESOLVED", "final confirmation has unresolved layer impacts", {
    issues: pending.data,
  });
  const migration = migrationPending(snapshot.data.semantic);
  if (!migration.ok) return migration;
  if (migration.data.sourceIds.length + migration.data.artifacts.length + migration.data.auxiliary.length > 0) {
    return failure("MIGRATION_INCOMPLETE", "final confirmation has unresolved migration obligations");
  }
  const baseline = await readMutationSnapshot({ project: input.project, version: { kind: "baseline" } });
  if (!baseline.ok) return baseline;
  if (baseline.data.semantic.continuation !== undefined) return failure("SOURCE_INVALID", "baseline contains a working continuation selection", {
    field: "baseline.semantic.continuation",
  });
  const migrationState=snapshot.data.semantic.migration;
  if(migrationState!==undefined&&migrationState.observation.specRevision!==baseline.data.semantic.revision)
    return failure("MIGRATION_STALE","migration baseline specification changed");
  const validation: Specs.ValidationInput = {
    stage: "final", pendingAllowed: false, policy: snapshot.data.policy,
    required: [...new Set([
      ...snapshot.data.semantic.chunks.map((chunk) => chunk.id),
      ...(snapshot.data.semantic.migration?.sourceChunks.map((chunk) => chunk.id) ?? []),
      ...snapshot.data.semantic.retiring.flatMap((slice) => slice.obligations.map((obligation) => obligation.owner)),
      ...selectedRetirements.map((item) => item.source.tddRoot),
    ])].sort(compareStr),
  };
  const report = validateSpec({ snapshot: snapshot.data.semantic, validation });
  if (!report.ok) return report;
  if (!report.data.passed) return failure("SPEC_INVALID", "final specification does not pass", { issues: report.data.issues });
  const review = await readInterfaceReviewRecords({ project: input.project, version: input.version, snapshot: snapshot.data.semantic });
  if (!review.ok) return review;
  const context = buildInterfaceReviewContext({ snapshot: snapshot.data.semantic, existing: review.data.records });
  if (!context.ok) return context;
  const reviewed = evaluateInterfaceReview({ context: context.data, existing: review.data.records });
  if (!reviewed.ok) return reviewed;
  if (reviewed.data.status.state !== "valid") return failure("INTERFACE_REVIEW_REQUIRED",
    "final interface review is not valid", { issues: reviewed.data.status.issues });
  // Acceptance owns current per-run validity; consume its normal business view.
  let currentAcceptance: Acceptance.CurrentAcceptanceFacts | null = null;
  if (input.configured) {
    const current = await Acceptance.readCurrentAcceptanceFacts({ project: input.project, version: input.version,
      observed: { snapshot: snapshot.data.semantic } });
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
  const checks: Specs.EvidenceCheck[] = [];
  for (const target of context.data.targets) {
    const record = review.data.records.find((entry) => entry.target_chunk === target.target_chunk &&
      entry.source_fingerprint === target.source_fingerprint);
    if (record === undefined) return failure("INTERFACE_REVIEW_REQUIRED", "required review record is missing");
    checks.push(finalCheck({
      id: "review-" + finalDigest("review", record), kind: "review",
      subjects: [target.target_chunk], targets: [], runId: null, status: "valid",
      recordFingerprint: record.record_fingerprint, sourceFingerprint: target.source_fingerprint,
    }));
  }
  const artifactPaths = [...new Set([
    ...snapshot.data.semantic.artifacts.map((binding) => binding.target),
    ...snapshot.data.semantic.retiring.flatMap((slice) => slice.obligations.map((obligation) => obligation.target)),
    ...selectedRetirements.map((item) => item.source.target),
  ])].sort(compareStr);
  const artifacts: { path: string; sha256: string | null }[] = [];
  const observedArtifacts = new Map(currentAcceptance?.currentPlan?.sources.artifacts.map(entry => [entry.path, entry.sha256]) ?? []);
  for (const file of artifactPaths) {
    const observed = observedArtifacts.get(file);
    if (observed !== undefined) { artifacts.push({ path: file, sha256: observed }); continue; }
    const state = await readBytes({ scope: { root: input.project.cwd }, path: file });
    if (!state.ok) return state;
    if (state.data.state === "unreadable") return failure("READ_FAILED", state.data.issue.message, { issues: [state.data.issue] });
    artifacts.push({ path: file, sha256: state.data.state === "absent" ? null : state.data.sha256 });
  }
  for (const binding of snapshot.data.semantic.artifacts) {
    const actual = artifacts.find((entry) => entry.path === binding.target);
    const receipt = generation.data.receipts.find((entry) => entry.active && entry.artifactAction === "write" &&
      entry.target === binding.target && entry.tdd === binding.tdd && entry.artifactSha256 === actual?.sha256);
    const reuse = generation.data.reuses.find((entry) => entry.active && entry.target === binding.target &&
      entry.tdd === binding.tdd && entry.artifactSha256 === actual?.sha256);
    const selected = receipt ?? reuse;
    if (selected === undefined) return failure("GENERATION_INVALID", "artifact has no current source-bound receipt or reuse: " + binding.target);
    const stored = checkedFinalGenerationRecord(generation.data, snapshot.data.semantic, receipt === undefined ? "reuse" : "receipt", selected);
    if (!stored.ok) return stored;
    checks.push(finalCheck({ id: selected.id, kind: receipt === undefined ? "reuse" : "generation",
      subjects: [binding.owner], targets: [binding.target], runId: null, status: "valid",
      recordFingerprint: stored.data.payloadHash, sourceFingerprint: stored.data.manifest.fingerprint }));
  }
  const inheritedRetirements = await readInheritedRetirements({ project: input.project, snapshot: snapshot.data.semantic });
  if (!inheritedRetirements.ok) return inheritedRetirements;
  for (const slice of snapshot.data.semantic.retiring) for (const obligation of slice.obligations) {
    const binding = slice.artifacts.find((entry) => entry.owner === obligation.owner && entry.target === obligation.target);
    const inherited = inheritedRetirements.data.find((entry) => entry.sliceId === slice.id &&
      entry.owner === obligation.owner && entry.tdd === binding?.tdd && entry.target === obligation.target);
    if (inherited !== undefined) {
      // A completed inherited delete keeps its real historical evidence; it
      // does not become a new delivery or an entry in this version's ledger.
      checks.push(finalCheck({ id: inherited.receipt.id, kind: "retirement", subjects: [obligation.owner],
        targets: [obligation.target], runId: null, status: "valid",
        recordFingerprint: inherited.receiptRecord.payloadHash,
        sourceFingerprint: inherited.receiptRecord.manifest.fingerprint }));
      continue;
    }
    const receipt = generation.data.receipts.find((entry) => entry.active && entry.artifactAction === "delete" &&
      entry.target === obligation.target && entry.tdd === binding?.tdd &&
      (obligation.evidenceId === null || entry.id === obligation.evidenceId));
    if (receipt === undefined ||
        artifacts.find((entry) => entry.path === obligation.target)?.sha256 !== null) {
      return failure("GENERATION_INVALID", "retirement has no actual delete receipt: " + obligation.target);
    }
    const stored = checkedFinalGenerationRecord(generation.data, snapshot.data.semantic, "receipt", receipt);
    if (!stored.ok) return stored;
    checks.push(finalCheck({ id: receipt.id, kind: "retirement", subjects: [obligation.owner],
      targets: [obligation.target], runId: null, status: "valid",
      recordFingerprint: stored.data.payloadHash, sourceFingerprint: stored.data.manifest.fingerprint }));
  }
  for (const selected of selectedRetirements) {
    // Generation's current reader is the authority for its exact original
    // prepare/receipt transactions and Sources manifest. This owner joins its
    // real returned records; it does not decode a second private payload codec.
    const deliveries = generation.data.deliveries.filter((entry) => entry.active && entry.artifactAction === "delete" &&
      sameVersionRef(entry.version, snapshot.data.semantic.version) && entry.tdd === selected.file &&
      entry.target === selected.source.target && hasSelectedRetirementSource(entry, selected.source));
    const delivery = deliveries[0];
    if (deliveries.length !== 1 || delivery === undefined) return failure("GENERATION_INVALID", "selected retirement has no unique original source-bound delivery: " + selected.source.originId, {
      file: selected.source.target, chunk: selected.source.tddRoot,
    });
    const receipts = generation.data.receipts.filter((entry) => entry.active && entry.artifactAction === "delete" &&
      entry.deliveryId === delivery.id && sameVersionRef(entry.version, snapshot.data.semantic.version) &&
      entry.tdd === selected.file && entry.target === selected.source.target && hasSelectedRetirementSource(entry, selected.source));
    const receipt = receipts[0];
    if (receipts.length !== 1 || receipt === undefined ||
        artifacts.find((entry) => entry.path === selected.source.target)?.sha256 !== null) return failure("GENERATION_INVALID", "selected retirement has no unique active actual absent receipt: " + selected.source.originId, {
      file: selected.source.target, chunk: selected.source.tddRoot,
    });
    const storedDelivery = checkedFinalGenerationRecord(generation.data, snapshot.data.semantic, "delivery", delivery);
    if (!storedDelivery.ok) return storedDelivery;
    const stored = checkedFinalGenerationRecord(generation.data, snapshot.data.semantic, "receipt", receipt);
    if (!stored.ok) return stored;
    if (canonicalJson(storedDelivery.data.manifest) !== canonicalJson(stored.data.manifest))
      return failure("SOURCE_INVALID", "selected retirement receipt differs from its actual delivery sources");
    checks.push(finalCheck({ id: receipt.id, kind: "retirement", subjects: [selected.source.tddRoot],
      targets: [selected.source.target], runId: null, status: "valid",
      recordFingerprint: stored.data.payloadHash, sourceFingerprint: stored.data.manifest.fingerprint }));
  }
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
    if (configuration.data.command === null || configuration.data.plan === null || !configuration.data.check.passed ||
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
  const historyFingerprint = hashHistory(snapshot.data.history);
  if (!historyFingerprint.ok) return historyFingerprint;
  const sourceFields = {
    baselineRevision: baseline.data.revision, policyFingerprint: snapshot.data.policy.fingerprint,
    generationFingerprint: finalDigest("generation", uniqueFinalChecks(checks.filter((entry) => entry.kind !== "review"))),
    reviewFingerprint: finalDigest("review", checks.filter((entry) => entry.kind === "review")),
    acceptancePlanFingerprint: plan?.fingerprint ?? records.data.check.fingerprint,
    acceptanceRecordsFingerprint: finalAcceptanceRecordsFingerprint(evidence, records.data),
    artifactFingerprint: finalDigest("artifacts", artifacts),
  };
  const fingerprint = finalDigest("material", {
    version: input.version, instanceId: creation.data.state.instanceId,
    semantic: substantiveSnapshot(snapshot.data.semantic),
    history: snapshot.data.history,
    ...sourceFields,
  });
  return success({ meta: meta.data, creation: creation.data.state, snapshot: snapshot.data, baseline: baseline.data,
    validation, review, reviewContext: context.data, generation: generation.data,
    acceptanceRecords: records.data, plan, outcome,
    source: { ...sourceFields, materialFingerprint: fingerprint,
      mutationRevision: snapshot.data.revision, historyFingerprint: historyFingerprint.data },
    artifactPaths, checks, acceptanceFacts: currentAcceptance, validationReport: report.data });
}

function evaluationFromFacts(facts: FinalFacts): Protocol.Result<FinalVersionEvaluation> {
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
  const evidenceInput: Omit<Specs.VerifiedEvidenceSnapshot, "fingerprint"> = {
    protocol: "spec-evidence/1", semanticRevision: facts.snapshot.semantic.revision,
    policyFingerprint: facts.snapshot.policy.fingerprint, checks: uniqueFinalChecks(checks),
  };
  const evidenceHash = hashEvidence(evidenceInput);
  if (!evidenceHash.ok) return evidenceHash;
  const confirmation: Specs.Confirmation = {
    semanticRevision: facts.snapshot.semantic.revision,
    storageFingerprint: facts.snapshot.storage.fingerprint,
    policyFingerprint: facts.snapshot.policy.fingerprint, historyFingerprint: facts.source.historyFingerprint,
    evidenceFingerprint: evidenceHash.data, reportFingerprint: facts.validationReport.fingerprint,
  };
  const evidence: Specs.VerifiedEvidenceSnapshot = { ...evidenceInput, fingerprint: evidenceHash.data };
  return success({ snapshot: facts.snapshot, baseline: facts.baseline, validation: facts.validation,
    evidence, confirmation, acceptance: facts.outcome, fingerprint: facts.source.materialFingerprint,
    artifactPaths: facts.artifactPaths });
}

export async function evaluateFinalVersion(input: {
  project: Protocol.ProjectContext; version: Protocol.VersionId;
}): Protocol.AsyncResult<FinalVersionEvaluation> {
  try {
    if (!exactJson(input, ["project", "version"])) return failure("USAGE_ERROR", "evaluateFinalVersion input is invalid");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const facts = await collectFinalFacts({ project: project.data, version: version.data, configured: true });
    return facts.ok ? evaluationFromFacts(facts.data) : facts;
  } catch (error) { return caughtFailure(error, "evaluateFinalVersion failed"); }
}

function withInvocationAcceptance(facts: FinalFacts, outcome: Acceptance.Outcome,
  ledger: Registry.LedgerSnapshot<Protocol.VersionId>): Protocol.Result<FinalFacts> {
  const parsed = finalOutcomeSchema.safeParse(outcome);
  const plan = facts.plan;
  if (!parsed.success || plan === null || !outcome.ran || !outcome.passed || outcome.exitCode !== 0 ||
      outcome.issues.some(issue => issue.severity === "block") || outcome.evidence.length !== plan.runs.length ||
      new Set(outcome.evidence.map(item => item.id)).size !== outcome.evidence.length ||
      new Set(outcome.evidence.map(item => item.runId)).size !== outcome.evidence.length) {
    return failure("ACCEPTANCE_FAILED", "This confirmation requires one newly executed successful result for every planned run", { issues: outcome.issues });
  }
  const runs = new Map(plan.runs.map(run => [run.id, run]));
  const fingerprints = new Map(plan.runFingerprints.map(entry => [entry.runId, entry.fingerprint]));
  const previouslyRecorded = new Set(facts.acceptanceRecords.ledger.records.map(record => record.id));
  const active = new Set(ledger.activeIds);
  const records: Acceptance.Records = { ledger, evidence: outcome.evidence, check: facts.acceptanceRecords.check };
  for (const item of outcome.evidence) {
    const run = runs.get(item.runId);
    if (run === undefined || item.target !== run.target || item.planId !== plan.id ||
        item.sourceFingerprint !== fingerprints.get(item.runId) || item.status !== "passed" ||
        item.startedAt === null || item.finishedAt === null || item.startedAt > item.finishedAt ||
        item.exitCode !== 0 || item.signal !== null || item.reason !== null || item.logRef !== null ||
        previouslyRecorded.has(item.id) || !active.has(item.id)) {
      return failure("ACCEPTANCE_FAILED", "A required TEST has no new successful execution in this confirmation", { chunk: item.target });
    }
    const stored = checkedFinalAcceptanceRecord(records, facts.meta.meta.version, item);
    if (!stored.ok) return stored;
    const result = stored.data.original;
    const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(result.payload)) as Record<string, unknown>;
    const sourceMatches = (kind: Registry.SourceEntry["kind"], id: string, sha256: unknown): boolean =>
      result.manifest.sources.some(source => source.kind === kind && source.id === id &&
        source.view === "current" && source.projection === "record" && source.state === "loaded" &&
        source.version?.kind === "version" && source.version.id === plan.version && source.sha256 === sha256);
    if (stored.data.reference !== null ||
        result.recordedAt !== item.finishedAt || canonicalJson(payload.command) !== canonicalJson(run.command) ||
        typeof payload.materialFingerprint !== "string" || !SHA256_PATTERN.test(payload.materialFingerprint) ||
        !sourceMatches("command", "acceptance-run:" + item.runId, item.sourceFingerprint) ||
        !sourceMatches("command", "acceptance-command:" + item.runId, sha256Hex(canonicalJson(run.command))) ||
        !sourceMatches("command", "acceptance-material:" + item.runId, payload.materialFingerprint) ||
        !sourceMatches("configuration", "acceptance-configuration", plan.sources.configurationFingerprint)) {
      return failure("SOURCE_INVALID", "This TEST result differs from its saved execution and plan sources", { chunk: item.target });
    }
  }
  const { materialFingerprint: _material, mutationRevision, historyFingerprint, ...sourceFields } = facts.source;
  sourceFields.acceptanceRecordsFingerprint = finalAcceptanceRecordsFingerprint(outcome.evidence, records);
  const materialFingerprint = finalDigest("material", { version: facts.meta.meta.version,
    instanceId: facts.creation.instanceId, semantic: substantiveSnapshot(facts.snapshot.semantic),
    history: facts.snapshot.history, ...sourceFields });
  return success({ ...facts, acceptanceRecords: records, outcome,
    source: { ...sourceFields, mutationRevision, historyFingerprint, materialFingerprint } });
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
        metadata.data.meta.code_result!==record.result.binding.hostCommit||metadata.data.meta.revert_anchor?.docs_ref!==version.data)
      return failure("CONFIRMATION_STALE","confirmation does not belong to the current version state");
    const records=await Acceptance.readAcceptanceRecords({project:project.data,version:version.data});if(!records.ok)return records;
    const ledger=records.data.ledger;
    const acceptance=record.result.acceptance;
    if (!acceptance.ran || acceptance.issues.some(issue => issue.severity === "block") ||
        new Set(acceptance.evidence.map(item => item.id)).size !== acceptance.evidence.length ||
        new Set(acceptance.evidence.map(item => item.runId)).size !== acceptance.evidence.length) {
      return failure("CONFIRMATION_STALE", "The saved confirmation does not contain one execution per required TEST");
    }
    const active = new Set(ledger.activeIds);
    for (const item of acceptance.evidence) {
      const projected = records.data.evidence.filter(entry => entry.id === item.id);
      if (item.status !== "passed" || item.startedAt === null || item.finishedAt === null || item.startedAt > item.finishedAt ||
          item.exitCode !== 0 || item.signal !== null || item.reason !== null || item.logRef !== null ||
          projected.length !== 1 || canonicalJson(projected[0]) !== canonicalJson(item) || !active.has(item.id)) {
        return failure("CONFIRMATION_STALE", "A confirmed TEST no longer has its current successful execution result");
      }
      const stored = checkedFinalAcceptanceRecord(records.data, version.data, item); if (!stored.ok) return stored;
      if (stored.data.reference !== null) return failure("CONFIRMATION_STALE", "A confirmed TEST has a historical reference");
    }
    if (finalAcceptanceRecordsFingerprint(acceptance.evidence, records.data) !== record.request.source.acceptanceRecordsFingerprint)
      return failure("CONFIRMATION_STALE", "Confirmed TEST records changed");
    const latest = new Map(records.data.evidence.map(item => [item.runId, item.id]));
    if(record.result.acceptance.evidence.some(item=>latest.get(item.runId)!==item.id))
      return failure("CONFIRMATION_STALE","a recorded TEST result changed after confirmation");
    return success(record);
  }catch(error){return caughtFailure(error,"readFinalConfirmation failed");}
}
export async function readFinalAcceptanceSources(input:{project:Protocol.ProjectContext;version:Protocol.VersionId}):Protocol.AsyncResult<FinalAcceptanceSources>{
  try{if(!exactJson(input,["project","version"]))return failure("USAGE_ERROR","historical acceptance requires project and version");
    const project=validateProjectContext(input.project);if(!project.ok)return project;const version=validateVersionId(input.version);if(!version.ok)return version;
    const metadata=await readVersionMetaState(project.data,version.data);if(!metadata.ok)return metadata;
    if(!isMerged(metadata.data.meta))return failure("PHASE_NOT_OPEN","historical acceptance requires a merged version");
    const saved=await readFinalRecord(project.data,version.data);if(!saved.ok)return saved;
    if(saved.data.record===null)return failure("SOURCE_MISSING","historical confirmation record is missing");
    const record=saved.data.record;
    if(metadata.data.meta.code_result!==record.result.binding.hostCommit||metadata.data.meta.revert_anchor?.docs_ref!==record.result.binding.docsAnchor)
      return failure("SOURCE_INVALID","historical confirmation binding differs from metadata");
    const snapshot=await readMutationSnapshot({project:project.data,version:{kind:"version",id:version.data}});if(!snapshot.ok)return snapshot;
    if(snapshot.data.semantic.revision!==record.confirmation.semanticRevision)
      return failure("SOURCE_INVALID","historical specification differs from its normal confirmation");
    return success({version:version.data,instanceId:record.request.instanceId,snapshot:snapshot.data,acceptance:record.result.acceptance});
  }catch(error){return caughtFailure(error,"readFinalAcceptanceSources failed");}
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
export async function confirmVersion(input: { project: Protocol.ProjectContext; version: Protocol.VersionId; accepted: true }):
Protocol.AsyncResult<FinalConfirmation> {
  let createdCommit: string | null = null;
  let revoked = false;
  let executed = false;
  const failed = (result: Protocol.Failure): Protocol.Failure => {
    if (!revoked && !executed && createdCommit === null) return result;
    const issues = [...(result.details?.issues ?? [])];
    if (createdCommit !== null) issues.push({ code: "ARTIFACT_COMMIT_CREATED", severity: "warning",
      message: "Artifact commit " + createdCommit + " was created before confirmation failed." });
    return failure(result.code, result.error, { effect: "partial", retryable: result.details?.retryable ?? false, issues });
  };
  try {
    if (!plainBusinessData(input) || !exactJson(input, ["project", "version", "accepted"]) || input.accepted !== true)
      return failure("USAGE_ERROR", "confirmVersion requires accepted=true and only its declared fields");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const initial = await collectFinalFacts({ project: project.data, version: version.data, configured: true });
    if (!initial.ok) return initial;
    const facts = initial.data;
    if (facts.plan === null) return failure("ACCEPTANCE_PLAN_REQUIRED", "Configured TEST acceptance plan is missing");
    const previous = await readFinalRecord(project.data, version.data); if (!previous.ok) return previous;
    let metadata = facts.meta;
    if (metadata.meta.phase === "version-confirmed") {
      const reopened = phaseCompatibility({ ...metadata.meta, confirmed_plan: null, code_result: null, revert_anchor: null }, "tdd-confirm");
      const writes = metaWrite(project.data, metadata, reopened);
      const reset = await applyFileSets({ fileSets: [writes] }); if (!reset.ok) return reset;
      revoked = true;
      const write = writes.changes[0]!;
      if (write.action !== "write") return failed(failure("INTERNAL_ERROR", "Confirmation revocation did not write version metadata"));
      metadata = { ...metadata, meta: reopened, bytes: write.bytes, sha256: sha256Bytes(write.bytes) };
    }
    const actual = await Acceptance.executeAcceptance({ project: project.data, plan: facts.plan, purpose: "version.confirm",
      ...(facts.acceptanceFacts === null ? {} : { facts: facts.acceptanceFacts }) });
    if (!actual.ok) return failed(actual);
    executed = actual.data.evidence.length > 0;
    if (!actual.data.passed) return failed(failure("ACCEPTANCE_FAILED", "Required TEST runs did not pass", {
      issues: actual.data.issues, effect: actual.data.changedFiles.length > 0 ? "partial" : "none",
    }));
    const records = await Registry.readRecords({ project: project.data, version: version.data, kind: "acceptance" });
    if (!records.ok) return failed(records);
    const invocation = withInvocationAcceptance(facts, actual.data, records.data); if (!invocation.ok) return failed(invocation);
    const evaluation = evaluationFromFacts(invocation.data); if (!evaluation.ok) return failed(evaluation);
    const bound = await RepositoryHistory.bindArtifactCommit({ project: project.data, paths: facts.artifactPaths,
      message: "ait: confirm " + version.data + " artifacts" });
    if (!bound.ok) return failed(bound);
    if (bound.data.created) createdCommit = bound.data.commit;
    const request: FinalConfirmationRecord["request"] = { version: version.data, instanceId: facts.creation.instanceId,
      recordedAt: new Date().toISOString(), source: invocation.data.source, artifactPaths: facts.artifactPaths };
    const result: FinalConfirmation = { version: version.data, confirmed: true,
      confirmationToken: finalToken(request, evaluation.data.fingerprint), fingerprint: evaluation.data.fingerprint,
      binding: { docsCommit: null, hostCommit: bound.data.commit, docsAnchor: version.data }, acceptance: actual.data };
    const record: FinalConfirmationRecord = { schema: FINAL_SCHEMA, state: "confirmed", request, result,
      confirmation: evaluation.data.confirmation };
    const meta = phaseCompatibility({ ...metadata.meta, docs_commit: null, code_result: bound.data.commit,
      confirmed_plan: null, revert_anchor: { docs_ref: version.data, code_result: bound.data.commit } }, "version-confirmed");
    const written = await applyFileSets({ fileSets: [metaWrite(project.data, metadata, meta), { scope: { root: project.data.cwd },
      changes: [writeForBytes(finalPath(version.data), previous.data.before, encodeCanonicalJson(record))] }] });
    return written.ok ? success(result) : failed(written);
  } catch (error) {
    return failed(finalSourceError(error, "confirmVersion failed"));
  }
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
