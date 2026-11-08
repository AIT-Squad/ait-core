/**
 * [TDD]-version_manager — 版本生命周期：创建/提交/状态/confirm/回滚与 phase 机。
 *
 * 边界（硬约束）：
 * - 一次一个开放版本：activeVersion 非空再 create → ACTIVE_VERSION_EXISTS；
 * - confirm 纯校验：docs 零落盘，`.meta` 只写**本版本元数据**（confirmed_plan、
 *   code_result、recovery_journal=null）；已合入版本的元数据只读；
 * - 真实文档/索引/原始图一致性只读校验，六不变式与正文契约委托 new_model validator；
 * - 治理与回执在验收前后核验，确认指纹包含策略、交付、回执与实际制品状态；
 * - 制品验收：exit≠0 → ACCEPTANCE_FAILED；未配置跳过=真空通过；配置损坏
 *   CONFIG_UNREADABLE 拒而不放（foundation ConfigUnreadableError 直接上抛）；
 * - merge 的执行归 merge_engine（本文件只产出计划与指纹）；
 * - 不判定文档合法性、不解析文档内容（只按 doc_model 解析器取 chunk 正文）；
 * - 取正文的三类根因不得归并：文件缺失 / 文件内无该 chunk → MERGE_SOURCE_MISSING；
 *   文件存在但解析失败（如重复 chunk id）→ CHUNK_PARSE_ERROR 带文件与行列，原样上抛；
 * - 宿主 git 操作经子进程，失败不吞；宿主非 git 仓 code_result=null，其余语义不变；
 * - merged 版本 revert：只读预检零写入 → 写补偿基准（recovery_journal）→ 参与仓
 *   reset（任一失败恢复操作前 HEAD）→ 清理后续版本 → 校验参与仓 clean 且锚点达成；
 *   历史无宿主绑定时只切换 docs，宿主 HEAD、暂存与工作内容保持原样。
 *
 * 持久化布局（与 Python 版 ait 当前形态一致，doc-model schema 为权威）：
 * - 版本元数据：`.meta/versions/<v>.yaml`（VersionMetaSchema，含 `version` 字段）；
 * - 变更记录：`.meta/changes/chg-NNN.yaml`（ChangeRecordSchema，一条一文件，全仓
 *   共享编号空间，编号按数值最大值+1、至少三位补零）；
 * - 版本索引：`.meta/chunks-index-<v>.yaml`；版本图：`.meta/specgraph-<v>.yaml`；
 * - 确认计划：**版本元数据的 `confirmed_plan` 字段**（ReconciliationPlanSchema），
 *   不写 `plan-<v>.yaml`、`changes-<v>.yaml` 这类 Python 不认识的独立文件。
 *
 * 本模块 import 零副作用；一切 IO 只发生在方法调用内。
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { parseDocument } from "yaml";
import { z } from "zod";
import type { ProjectRoot } from "../foundation/root.js";
import {
  ensureWithin,
  readBytes,
  toPosixRel,
  withVerifiedOperation,
} from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { decodeRecord, dumpModel, loadModel, saveModel } from "../foundation/yaml.js";
import { loadAcceptanceCommand, readConfiguration } from "../foundation/config.js";
import { normalize } from "../foundation/hash.js";
import { reportProgress, type ProgressStage } from "../foundation/progress.js";
import { parseFile, parseText, type Chunk, type ParsedFile } from "../doc-model/chunk-parser.js";
import {
  ChangeRecordSchema,
  RecoveryJournalSchema,
  VersionIndexSchema,
  VersionMetaSchema,
  SpecsMutationSnapshotSchema,
  SpecsChangeHistorySchema,
  hashMutation,
  hashSnapshot,
  hashStorage,
  materializeSpecStorage,
  type Action,
  type ChangeRecord,
  type ChangeType,
  type GenerationVerification,
  type ReconciliationOperation,
  type ReconciliationPlan,
  type RecoveryJournal,
  type Specs,
  type VersionLifecycleProjection,
  type VersionChunkEntry,
  type VersionIndex,
  type VersionMeta,
  type VersionPhase,
} from "../doc-model/schemas.js";
import {
  IndexManager,
  IndexError,
  VersionIndexError,
  type VersionIndexStats,
} from "../indexing/index-manager.js";
import {
  CombinedView, SpecGraphStore, combinedView, extractTargetFile, makeUri, specType,
  type ViewNode,
} from "../specgraph/graph-model.js";
import {
  scanContentRelations,
  scanPrdRequirementContract,
  validateInvariants,
  validateSpec,
} from "../new-model/validator.js";
import { evaluateGovernance, governancePolicyFingerprint, type GovernanceFinding } from "../new-model/governance.js";
import {
  generationFingerprint,
  planVersionArtifacts,
  readVersionArtifacts,
  verifyGenerationReceipts,
  type ArtifactCheckpoint,
  type PreparedVersionArtifacts,
  type VersionArtifactStart,
} from "../orchestration/generation-receipts.js";
import {
  buildInterfaceReviewContext,
  evaluateInterfaceReview,
  readInterfaceReviewRecords,
  type InterfaceReviewContext,
  type InterfaceReviewStatus,
} from "../evidence/interface-review.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";
import { createCodegenReadSession } from "../new-model/codegen.js";
import {
  captureRepositoryState,
  executeMutation,
  prepareMutation,
  readMutation,
  type MutationPurpose,
  type Plan as MutationPlan,
} from "../transactions/mutations.js";
import type * as Protocol from "../protocol/types.js";
import { readRepositories } from "../init/repository-config.js";
import { runGitSync } from "../git/runner.js";
import type { GitResult } from "../git/types.js";

// ---------------------------------------------------------------------------
// 公开类型
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// spec-evolution/1 生命周期契约（模块内服务，非 npm 根公开 API）
// ---------------------------------------------------------------------------

export interface VersionBinding {
  docsCommit: string | null;
  hostCommit: string | null;
  docsAnchor: string | null;
}

export interface VersionState {
  version: Protocol.VersionId;
  title: string | null;
  basedOn: Protocol.VersionId | null;
  phase: Protocol.Phase;
  revision: Protocol.Sha256;
  createdAt: Protocol.Timestamp;
  mergedAt: Protocol.Timestamp | null;
  binding: VersionBinding;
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

export interface VersionProgressProposal {
  sourceRevision: Protocol.Sha256;
  versionRevision: Protocol.Sha256;
  version: Protocol.VersionId;
  layer: Protocol.Layer;
  commit: "none" | "pending" | "reopen";
  phase: Protocol.Phase;
  committed: Protocol.ChunkId[];
  reopened: Protocol.ChunkId[];
  changes: string[];
  invalidatedChanges: string[];
  checkpoint: Specs.MutationRevision | null;
  writes: Foundation.WriteSet;
}

export interface PrepareVersionProgressInput {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  before: Specs.MutationSnapshot;
  working: Specs.MutationSnapshot;
  layer: Protocol.Layer;
  expectedPhase: Protocol.Phase;
  nextPhase: Protocol.Phase;
  commit: "none" | "pending" | "reopen";
  checkpointRevision?: Specs.MutationRevision;
}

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

type VersionCheckpointLayer = "start" | Protocol.Layer;

interface EncodedCheckpointStorageEntryAbsent {
  path: Protocol.ProjectPath;
  key: Specs.StorageKey;
  state: "absent";
}

interface EncodedCheckpointStorageEntryLoaded {
  path: Protocol.ProjectPath;
  key: Specs.StorageKey;
  state: "loaded";
  sha256: Protocol.Sha256;
  bytesBase64: string;
}

type EncodedCheckpointStorageEntry =
  | EncodedCheckpointStorageEntryAbsent
  | EncodedCheckpointStorageEntryLoaded;

interface EncodedVersionCheckpoint {
  schema: "ait-spec-checkpoint/1";
  version: Protocol.VersionId;
  layer: VersionCheckpointLayer;
  phase: Protocol.Phase;
  mutationRevision: Specs.MutationRevision;
  snapshot: {
    semantic: Omit<Specs.Snapshot, "project">;
    storage: Omit<Specs.StorageSnapshot, "project" | "entries"> & {
      entries: EncodedCheckpointStorageEntry[];
    };
    policy: Specs.ValidationPolicy;
    profileState: Specs.ProfileState;
    history: Specs.ChangeHistory | null;
    revision: Specs.MutationRevision;
  };
}

interface VersionMetaState {
  path: Protocol.ProjectPath;
  bytes: Uint8Array;
  sha256: Protocol.Sha256;
  meta: VersionMeta;
}

interface PreparedWorkingVersion {
  snapshot: Specs.MutationSnapshot;
  writes: Foundation.WriteSet;
  sourceRevision: Protocol.Sha256;
  migrationFingerprint: Protocol.Sha256 | null;
  migrationPreflight?: MigrationPreflightDetail;
}

interface MigrationPreflightDetail {
  result: MigrationPreflight;
  baseline: Specs.MutationSnapshot;
  artifacts: NonNullable<Specs.Snapshot["migration"]>["artifacts"];
  auxiliaryFiles: NonNullable<Specs.Snapshot["migration"]>["auxiliaryFiles"];
}

const VERSION_ID_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const CHECKPOINT_SCHEMA = "ait-spec-checkpoint/1" as const;
const PROFILE_PATH = "project-docs/.meta/profile.json";
const VERSION_META_ROOT = "project-docs/.meta/versions";
const CHECKPOINT_ROOT = "project-docs/.meta/spec-checkpoints";
const ZERO_SHA256 = "0".repeat(64);

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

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
    recoveryId?: string | null;
    issues?: Protocol.Issue[];
  } = {},
): Protocol.Result<T> {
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
      recoveryId: options.recoveryId ?? null,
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
    "SOURCE_MISSING", "SOURCE_INVALID", "STALE_INPUT", "RECOVERY_PENDING",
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
    project === null || typeof project !== "object" ||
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

/** Canonical metadata layout shared by lifecycle and repository recovery. */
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

function checkpointProjectPath(
  version: Protocol.VersionId,
  layer: VersionCheckpointLayer,
  revision: Specs.MutationRevision,
): Protocol.ProjectPath {
  return `${CHECKPOINT_ROOT}/${version}/${layer}/${revision}.json`;
}

function checkpointsOf(
  lifecycle: VersionLifecycleProjection,
): Partial<Record<Protocol.Layer, Specs.MutationRevision>> {
  return { ...lifecycle.checkpoints };
}

function copyLifecycle(
  lifecycle: VersionLifecycleProjection,
): VersionLifecycleProjection {
  return {
    protocol: "spec-lifecycle/1",
    mutationRevision: lifecycle.mutationRevision,
    committedBatchIds: [...lifecycle.committedBatchIds],
    invalidatedBatchIds: [...lifecycle.invalidatedBatchIds],
    startCheckpoint: lifecycle.startCheckpoint,
    checkpoints: checkpointsOf(lifecycle),
  };
}

function copyProjectNeutralSnapshot(
  snapshot: Specs.MutationSnapshot,
): EncodedVersionCheckpoint["snapshot"] {
  const { project: _semanticProject, ...semantic } = snapshot.semantic;
  const { project: _storageProject, entries, ...storage } = snapshot.storage;
  return {
    semantic,
    storage: {
      ...storage,
      entries: entries.map((entry): EncodedCheckpointStorageEntry =>
        entry.state === "absent"
          ? { path: entry.path, key: entry.key, state: "absent" }
          : {
              path: entry.path,
              key: entry.key,
              state: "loaded",
              sha256: entry.sha256,
              bytesBase64: Buffer.from(entry.bytes).toString("base64"),
            }),
    },
    policy: snapshot.policy,
    profileState: snapshot.profileState,
    history: snapshot.history,
    revision: snapshot.revision,
  };
}

function encodeCanonicalJson(value: unknown): Uint8Array {
  return new Uint8Array(Buffer.from(`${canonicalJson(value)}\n`, "utf8"));
}

function checkpointBytes(input: {
  version: Protocol.VersionId;
  layer: VersionCheckpointLayer;
  phase: Protocol.Phase;
  snapshot: Specs.MutationSnapshot;
}): Uint8Array {
  const envelope: EncodedVersionCheckpoint = {
    schema: CHECKPOINT_SCHEMA,
    version: input.version,
    layer: input.layer,
    phase: input.phase,
    mutationRevision: input.snapshot.revision,
    snapshot: copyProjectNeutralSnapshot(input.snapshot),
  };
  return encodeCanonicalJson(envelope);
}

function exactJson(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort(compareStr);
  return keys.length === expected.length &&
    keys.every((key, index) => key === [...expected].sort(compareStr)[index]);
}

function decodeCheckpointEnvelope(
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
  envelope: EncodedVersionCheckpoint,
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
  const parsed = SpecsMutationSnapshotSchema.safeParse(rebound);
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
  const mutation = hashMutation((({ revision: _revision, ...rest }) => rest)(parsed.data));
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
    case "recovery-pending": return 10;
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

function migrationPending(snapshot: Specs.Snapshot): {
  sourceIds: Protocol.ChunkId[];
  artifacts: Protocol.ProjectPath[];
  auxiliary: Protocol.SpecFile[];
} {
  const migration = snapshot.migration;
  if (migration === undefined) return { sourceIds: [], artifacts: [], auxiliary: [] };
  const chunks = new Set(migration.dispositions.chunks.map((item) => item.source_id));
  const artifacts = new Set(migration.dispositions.artifacts.map((item) => item.source_path));
  const artifactStates = new Map(
    migration.artifactStates.map((item) => [item.sourcePath, item] as const),
  );
  const auxiliary = new Set(migration.dispositions.auxiliary_files.map((item) => item.path));
  return {
    sourceIds: migration.sourceChunks.map((chunk) => chunk.id).filter((id) => !chunks.has(id)),
    artifacts: migration.artifacts
      .map((item) => item.path)
      .filter((item) => !artifacts.has(item) || artifactStates.get(item)?.status !== "verified"),
    auxiliary: migration.auxiliaryFiles.map((item) => item.path).filter((item) => !auxiliary.has(item)),
  };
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

async function revalidateVersionProgressSource(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  expectedMutationRevision: Specs.MutationRevision;
  expectedSourceRevision: Protocol.Sha256;
}): Protocol.AsyncResult<{ revision: Protocol.Sha256 }> {
  const current = await readMutationSnapshot({
    project: input.project,
    version: { kind: "version", id: input.version },
  });
  if (!current.ok) return current;
  if (current.data.revision !== input.expectedMutationRevision) {
    return failure("STALE_INPUT", "version mutation snapshot changed", {
      retryable: true,
    });
  }
  // The finite write-set validator below accepts exactly the approved metadata
  // before or after bytes. Recomputing the composite source hash here would
  // reject the transaction's own already-applied metadata participant.
  return success({ revision: input.expectedSourceRevision });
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
): Foundation.Write {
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
      new Uint8Array(Buffer.from(dumpModel(after), "utf8")),
    )],
  };
}

async function rejectLinkedCheckpointTarget(
  project: Protocol.ProjectContext,
  projectPath: Protocol.ProjectPath,
): Protocol.AsyncResult<null> {
  const absolute = projectPathToAbsolute(project, projectPath);
  try {
    const state = await fs.promises.lstat(absolute);
    if (state.isSymbolicLink() || !state.isFile()) {
      return failure("INVALID_PATH", `checkpoint target is not a regular unlinked file: ${projectPath}`, {
        file: projectPath,
      });
    }
    return success(null);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return success(null);
    return failure("READ_FAILED", `cannot inspect checkpoint target: ${errorMessage(error)}`, {
      file: projectPath,
    });
  }
}

async function checkpointWrite(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  layer: VersionCheckpointLayer;
  phase: Protocol.Phase;
  snapshot: Specs.MutationSnapshot;
}): Protocol.AsyncResult<{ write: Foundation.Write | null; path: Protocol.ProjectPath }> {
  const projectPath = checkpointProjectPath(
    input.version,
    input.layer,
    input.snapshot.revision,
  );
  const linked = await rejectLinkedCheckpointTarget(input.project, projectPath);
  if (!linked.ok) return linked;
  const bytes = checkpointBytes(input);
  const state = await readBytes({ scope: { root: input.project.cwd }, path: projectPath });
  if (!state.ok) return state;
  if (state.data.state === "unreadable") {
    return failure("READ_FAILED", state.data.issue.message, {
      file: projectPath,
      issues: [state.data.issue],
    });
  }
  if (state.data.state === "loaded") {
    if (!Buffer.from(state.data.bytes).equals(Buffer.from(bytes))) {
      return failure("MUTATION_CONFLICT", `checkpoint path already contains different bytes: ${projectPath}`, {
        file: projectPath,
      });
    }
    return success({ write: null, path: projectPath });
  }
  return success({
    path: projectPath,
    write: writeForBytes(projectPath, { state: "absent" }, bytes),
  });
}

async function revalidateWriteSet(
  writeSet: Foundation.WriteSet,
  revision: Protocol.Sha256,
): Protocol.AsyncResult<{ revision: Protocol.Sha256 }> {
  for (const change of writeSet.changes) {
    const state = await readBytes({ scope: writeSet.scope, path: change.path });
    if (!state.ok) return state;
    if (state.data.state === "unreadable") {
      return failure("READ_FAILED", state.data.issue.message, {
        file: change.path,
        issues: [state.data.issue],
      });
    }
    const matchesBefore = change.before.state === "absent"
      ? state.data.state === "absent"
      : state.data.state === "loaded" && state.data.sha256 === change.before.sha256;
    const matchesAfter = change.action === "delete"
      ? state.data.state === "absent"
      : state.data.state === "loaded" &&
        state.data.sha256 === sha256Bytes(change.bytes) &&
        Buffer.from(state.data.bytes).equals(Buffer.from(change.bytes));
    if (!matchesBefore && !matchesAfter) {
      return failure("STALE_INPUT", `version target changed before execution: ${change.path}`, {
        file: change.path,
        retryable: true,
      });
    }
  }
  return success({ revision });
}

function writeSetFingerprint(writeSets: readonly Foundation.WriteSet[]): Protocol.Sha256 {
  return sha256Hex(canonicalJson(writeSets.map((writeSet) => ({
    root: path.resolve(writeSet.scope.root),
    allowRoot: writeSet.scope.allowRoot ?? false,
    ...(writeSet.scope.directoryMode === undefined
      ? {}
      : { directoryMode: writeSet.scope.directoryMode }),
    changes: writeSet.changes.map((change) => ({
      path: change.path,
      before: change.before,
      action: change.action,
      after: change.action === "write"
        ? {
            sha256: sha256Bytes(change.bytes),
            bytes: change.bytes.byteLength,
            ...(change.afterMode === undefined
              ? {}
              : { afterMode: change.afterMode }),
          }
        : null,
    })),
  }))));
}

async function executePreparedMutation<T>(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  purpose: MutationPurpose;
  sourceRevision: Protocol.Sha256;
  mutationId: string;
  writeSets: Foundation.WriteSet[];
  result: T;
  plan?: MutationPlan;
  resumeCommitPlan?: true;
  revalidate?: () => Protocol.AsyncResult<{ revision: Protocol.Sha256 }>;
  resultFromPlan?: (plan: MutationPlan) => Protocol.AsyncResult<T>;
}): Protocol.AsyncResult<T> {
  let prepared: MutationPlan;
  let recovery: "resume" | undefined;
  let result = input.result;
  const existing = await readMutation({
    project: input.project,
    mutationId: input.mutationId,
  });
  if (!existing.ok) return existing;
  if (existing.data !== null) {
    const stored = existing.data.plan;
    if (
      stored.input.mutationId !== input.mutationId ||
      stored.input.intent.purpose !== input.purpose ||
      stored.input.intent.sourceRevision !== input.sourceRevision ||
      !sameVersionRef(stored.input.intent.version, input.version)
    ) {
      return failure("MUTATION_CONFLICT", "stored mutation belongs to a different version request", {
        recoveryId: stored.storage.recoveryId,
      });
    }
    if (
      input.plan !== undefined &&
      (
        input.plan.fingerprint !== stored.fingerprint ||
        input.plan.storage.recoveryId !== stored.storage.recoveryId
      )
    ) {
      return failure("MUTATION_CONFLICT", "supplied mutation plan differs from the immutable record", {
        recoveryId: stored.storage.recoveryId,
      });
    }
    prepared = stored;
    if (input.resultFromPlan !== undefined) {
      const storedResult = await input.resultFromPlan(stored);
      if (!storedResult.ok) return storedResult;
      result = storedResult.data;
    }
    if (existing.data.state === "completed") return success(result);
    if (
      (existing.data.state === "partial" && input.resumeCommitPlan !== true) ||
      !existing.data.canResume
    ) {
      return failure("RECOVERY_PENDING", "stored mutation requires explicit recovery", {
        effect: "partial",
        recoveryId: stored.storage.recoveryId,
        retryable: existing.data.canResume,
      });
    }
    recovery = "resume";
  } else {
    if (input.plan !== undefined) {
      return failure("SOURCE_MISSING", "stored mutation plan is no longer available", {
        recoveryId: input.plan.storage.recoveryId,
      });
    }
    const requestedSets = input.writeSets.filter((set) => set.changes.length > 0);
    if (requestedSets.length === 0) return success(result);
    const requestFingerprint = writeSetFingerprint(requestedSets);
    const planned = await prepareMutation({
      project: input.project,
      mutationId: input.mutationId,
      requestFingerprint,
      intent: {
        version: input.version,
        purpose: input.purpose,
        sourceRevision: input.sourceRevision,
      },
      fileSets: requestedSets,
    });
    if (!planned.ok) return planned;
    prepared = planned.data;
  }
  const sets = prepared.input.fileSets.filter((set) => set.changes.length > 0);
  const approval: Foundation.OperationApproval = {
    project: input.project,
    version: input.version,
    purpose: input.purpose,
    expectedRevision: input.sourceRevision,
    grants: prepared.executionUses.map((use) => use.grant),
  };
  return withVerifiedOperation({
    authorize: async () => success(approval),
    revalidate: async () => {
      if (input.revalidate !== undefined) {
        const source = await input.revalidate();
        if (!source.ok) return source;
        if (source.data.revision !== input.sourceRevision) {
          return failure("STALE_INPUT", "version mutation source changed", {
            retryable: true,
          });
        }
      }
      for (const set of sets) {
        const checked = await revalidateWriteSet(set, input.sourceRevision);
        if (!checked.ok) return checked;
      }
      return success({ revision: input.sourceRevision });
    },
    execute: async (operation) => {
      const outcome = await executeMutation({
        operation,
        plan: prepared,
        ...(recovery === undefined ? {} : { recovery }),
      });
      if (!outcome.ok) return outcome;
      if (outcome.data.status === "completed") return success(result);
      return failure("WRITE_FAILED", `version mutation ended ${outcome.data.status}`, {
        effect: outcome.data.status === "rolled-back" ? "rolled-back" : "partial",
        recoveryId: outcome.data.recoveryId,
        retryable: outcome.data.status === "rolled-back",
        issues: outcome.data.issues,
      });
    },
  });
}

function isMutationPlan(value: unknown): value is MutationPlan {
  return value !== null && typeof value === "object" &&
    "input" in value && "fingerprint" in value && "executionUses" in value;
}

function deterministicMutationId(prefix: string, payload: unknown): string {
  return `${prefix}-${sha256Hex(canonicalJson(payload)).slice(0, 48)}`;
}

function stageMatchesLayer(
  batch: Specs.ChangeBatch,
  layer: Protocol.Layer,
): boolean {
  return layerOfBatch(batch) === layer;
}

function validateLifecycleAgainstHistory(
  lifecycle: VersionLifecycleProjection,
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
  lifecycle: VersionLifecycleProjection,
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
      if (locked.has(nextCoverage.test)) {
        if (!lockedCoverageBirthAllowed({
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
      coverage.set(nextCoverage.test, nextCoverage);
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
      if (!structuralBirth) return lockedSource ? edge.src : edge.dst;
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
    !sameCoverageField(coverage.get(id), workingCoverage.get(id)));
}

function confirmBatches(
  lifecycle: VersionLifecycleProjection,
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
    input.expectedPhase !== "merged" && input.expectedPhase !== "recovery-pending" &&
    phaseRank(input.expectedPhase) >= phaseRank(creating);
}

export async function prepareVersionProgress(
  input: PrepareVersionProgressInput,
): Protocol.AsyncResult<VersionProgressProposal> {
  try {
    const project = validateProjectContext(input?.project);
    if (!project.ok) return project;
    const version = validateVersionId(input?.version);
    if (!version.ok) return version;
    if (
      !["prd", "fsd", "tdd"].includes(input.layer) ||
      !["none", "pending", "reopen"].includes(input.commit) ||
      !transitionAllowed(input)
    ) {
      return failure("PHASE_NOT_OPEN", "version progress transition is not allowed", {
        field: "input",
      });
    }
    const beforeParsed = checkedMutationSnapshot(input.before, "before");
    if (!beforeParsed.ok) return beforeParsed;
    const workingParsed = checkedMutationSnapshot(input.working, "working");
    if (!workingParsed.ok) return workingParsed;
    if (
      !sameProjectContext(beforeParsed.data.semantic.project, project.data) ||
      !sameProjectContext(workingParsed.data.semantic.project, project.data) ||
      !sameProjectContext(beforeParsed.data.storage.project, project.data) ||
      !sameProjectContext(workingParsed.data.storage.project, project.data) ||
      !sameVersionRef(beforeParsed.data.semantic.version, { kind: "version", id: version.data }) ||
      !sameVersionRef(workingParsed.data.semantic.version, { kind: "version", id: version.data })
    ) {
      return failure("MUTATION_CONFLICT", "before/working belong to another project or version", {
        field: "working",
      });
    }
    const current = await readMutationSnapshot({
      project: project.data,
      version: { kind: "version", id: version.data },
    });
    if (!current.ok) return current;
    if (current.data.revision !== beforeParsed.data.revision) {
      return failure("STALE_INPUT", "before is not the current mutation snapshot", {
        field: "before.revision",
        retryable: true,
      });
    }
    const continuation = validateWorkingContinuation(beforeParsed.data, workingParsed.data);
    if (!continuation.ok) return continuation;
    if (
      input.commit !== "none" && input.checkpointRevision === undefined &&
      input.working.revision !== input.before.revision
    ) {
      return failure("MUTATION_CONFLICT", "confirm/reopen without content restore must use current working snapshot", {
        field: "working.revision",
      });
    }
    const metaState = await readVersionMetaState(project.data, version.data);
    if (!metaState.ok) return metaState;
    const meta = metaState.data.meta;
    if (meta.phase !== input.expectedPhase) {
      return failure("PHASE_NOT_OPEN", `current phase is ${meta.phase}, expected ${input.expectedPhase}`, {
        field: "expectedPhase",
      });
    }
    if (isMerged(meta)) {
      return failure("PHASE_NOT_OPEN", "merged version progress is immutable");
    }
    if (workingParsed.data.semantic.profile !== "spec-evolution/1") {
      return failure("MIGRATION_REQUIRED", "version progress requires a spec-evolution/1 working view", {
        field: "working.semantic.profile",
      });
    }
    const lifecycle = meta.lifecycle;
    if (lifecycle === undefined) {
      return failure("SOURCE_MISSING", "spec-evolution version metadata has no lifecycle projection", {
        file: metaState.data.path,
        field: "lifecycle",
      });
    }
    if (lifecycle.mutationRevision !== input.before.revision) {
      return failure("STALE_INPUT", "version lifecycle revision does not match the current mutation snapshot", {
        field: "lifecycle.mutationRevision",
        retryable: true,
      });
    }
    const lifecycleHistory = validateLifecycleAgainstHistory(lifecycle, input.before);
    if (!lifecycleHistory.ok) return lifecycleHistory;

    const history = workingParsed.data.history;
    const batches = history?.batches ?? [];
    const committedSet = new Set(lifecycle.committedBatchIds);
    const invalidatedSet = new Set(lifecycle.invalidatedBatchIds);
    let committedIds = [...lifecycle.committedBatchIds];
    let invalidatedIds = [...lifecycle.invalidatedBatchIds];
    let changes: string[] = [];
    let invalidatedChanges: string[] = [];
    let committed: Protocol.ChunkId[] = [];
    let reopened: Protocol.ChunkId[] = [];
    const checkpoints = checkpointsOf(lifecycle);

    if (input.commit === "none") {
      const beforeIds = new Set((input.before.history?.batches ?? []).map((item) => item.id));
      const appended = batches.filter((batch) => !beforeIds.has(batch.id));
      const locked = lockedTouchedIds(lifecycle, input.before.history, input.before.semantic, input.layer);
      const conflict = lockedWriteConflict(
        appended,
        locked,
        input.before.semantic,
        input.working.semantic,
      );
      if (conflict !== undefined) {
        return failure("PHASE_NOT_OPEN", `chunk ${conflict} is locked by standalone commit; reopen first`, {
          chunk: conflict,
        });
      }
    } else if (input.commit === "pending") {
      const eligible = batches.filter((batch) =>
        stageMatchesLayer(batch, input.layer) &&
        !committedSet.has(batch.id) && !invalidatedSet.has(batch.id));
      changes = eligible.map((batch) => batch.id);
      committedIds = batches
        .map((batch) => batch.id)
        .filter((id) => committedSet.has(id) || changes.includes(id))
        .filter((id) => !invalidatedSet.has(id));
      const isConfirm = input.nextPhase === phaseForLayer(input.layer, true);
      if (eligible.length === 0 && (!isConfirm || confirmBatches(lifecycle, history, input.layer).length === 0)) {
        return failure("COMMIT_EMPTY", `no eligible ${input.layer} change batch is available`);
      }
      committed = touchedIds(isConfirm
        ? batches.filter((batch) => stageMatchesLayer(batch, input.layer) &&
            committedIds.includes(batch.id) && !invalidatedSet.has(batch.id))
        : eligible);
      if (isConfirm) checkpoints[input.layer] = workingParsed.data.revision;
    } else {
      const invalidatedBatchSet = new Set(invalidatedIds);
      const newlyInvalidated = (input.before.history?.batches ?? []).filter((batch) =>
        batchStageRank(layerOfBatch(batch)) >= layerRank(input.layer) &&
        !invalidatedBatchSet.has(batch.id));
      invalidatedChanges = newlyInvalidated.map((batch) => batch.id);
      newlyInvalidated.forEach((batch) => invalidatedBatchSet.add(batch.id));
      invalidatedIds = (input.before.history?.batches ?? [])
        .map((batch) => batch.id)
        .filter((id) => invalidatedBatchSet.has(id));
      committedIds = lifecycle.committedBatchIds.filter((id) => !invalidatedBatchSet.has(id));
      reopened = touchedIds(newlyInvalidated);
      for (const layer of ["prd", "fsd", "tdd"] as const) {
        if (layerRank(layer) >= layerRank(input.layer)) delete checkpoints[layer];
      }
      if (input.checkpointRevision !== undefined) {
        const restoredBatch = (workingParsed.data.history?.batches ?? []).find((batch) =>
          !(input.before.history?.batches ?? []).some((prior) => prior.id === batch.id));
        if (restoredBatch !== undefined && !invalidatedBatchSet.has(restoredBatch.id)) {
          invalidatedIds.push(restoredBatch.id);
        }
      }
    }

    const nextLifecycle: VersionLifecycleProjection = {
      protocol: "spec-lifecycle/1",
      mutationRevision: workingParsed.data.revision,
      committedBatchIds: committedIds,
      invalidatedBatchIds: invalidatedIds,
      startCheckpoint: lifecycle.startCheckpoint,
      checkpoints,
    };
    const nextMeta = phaseCompatibility({ ...meta, lifecycle: nextLifecycle }, input.nextPhase);
    const metaSet = metaWrite(project.data, metaState.data, nextMeta);
    const writes: Foundation.Write[] = [...metaSet.changes];
    let checkpoint: Specs.MutationRevision | null = null;
    if (
      input.commit === "pending" &&
      input.nextPhase === phaseForLayer(input.layer, true)
    ) {
      const checkpointResult = await checkpointWrite({
        project: project.data,
        version: version.data,
        layer: input.layer,
        phase: input.nextPhase,
        snapshot: workingParsed.data,
      });
      if (!checkpointResult.ok) return checkpointResult;
      if (checkpointResult.data.write !== null) writes.push(checkpointResult.data.write);
      checkpoint = workingParsed.data.revision;
    }
    const sourceRevision = writeSetSourceRevision({
      project: project.data,
      version: version.data,
      mutationRevision: input.before.revision,
      meta: metaState.data,
      profile: workingParsed.data.semantic.profile,
    });
    return success({
      sourceRevision,
      versionRevision: versionProjectionRevision(nextMeta),
      version: version.data,
      layer: input.layer,
      commit: input.commit,
      phase: input.nextPhase,
      committed,
      reopened,
      changes,
      invalidatedChanges,
      checkpoint,
      writes: { scope: { root: project.data.cwd }, changes: writes },
    });
  } catch (error) {
    return caughtFailure(error, "prepareVersionProgress failed");
  }
}

export async function readVersionCheckpoint(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  layer: VersionCheckpointLayer;
  checkpoint?: Specs.MutationRevision;
}): Protocol.AsyncResult<Specs.MutationSnapshot> {
  try {
    const project = validateProjectContext(input?.project);
    if (!project.ok) return project;
    const version = validateVersionId(input?.version);
    if (!version.ok) return version;
    if (!["start", "prd", "fsd", "tdd"].includes(input.layer)) {
      return failure("USAGE_ERROR", "checkpoint layer must be start/prd/fsd/tdd", {
        field: "layer",
      });
    }
    const meta = await readVersionMetaState(project.data, version.data);
    if (!meta.ok) return meta;
    const lifecycle = meta.data.meta.lifecycle;
    if (lifecycle === undefined) {
      return failure("SOURCE_MISSING", "version lifecycle projection is missing", {
        file: meta.data.path,
        field: "lifecycle",
      });
    }
    const selected = input.checkpoint ??
      (input.layer === "start" ? lifecycle.startCheckpoint : lifecycle.checkpoints[input.layer]);
    if (selected === undefined) {
      return failure("SOURCE_MISSING", `checkpoint reference is missing for ${input.layer}`, {
        field: input.layer === "start" ? "lifecycle.startCheckpoint" : `lifecycle.checkpoints.${input.layer}`,
      });
    }
    if (!SHA256_PATTERN.test(selected)) {
      return failure("SOURCE_INVALID", "checkpoint identity is not a mutation revision", {
        field: "checkpoint",
      });
    }
    const projectPath = checkpointProjectPath(version.data, input.layer, selected);
    const linked = await rejectLinkedCheckpointTarget(project.data, projectPath);
    if (!linked.ok) return linked;
    const state = await readBytes({ scope: { root: project.data.cwd }, path: projectPath });
    if (!state.ok) return state;
    if (state.data.state === "absent") {
      return failure("SOURCE_MISSING", `checkpoint file is missing: ${projectPath}`, { file: projectPath });
    }
    if (state.data.state === "unreadable") {
      return failure("READ_FAILED", state.data.issue.message, {
        file: projectPath,
        issues: [state.data.issue],
      });
    }
    const envelope = decodeCheckpointEnvelope(state.data.bytes, projectPath);
    if (!envelope.ok) return envelope;
    if (
      envelope.data.version !== version.data || envelope.data.layer !== input.layer ||
      envelope.data.mutationRevision !== selected
    ) {
      return failure("SOURCE_INVALID", `checkpoint path and envelope identity disagree: ${projectPath}`, {
        file: projectPath,
      });
    }
    const expectedPhase: Protocol.Phase = input.layer === "start"
      ? "empty"
      : phaseForLayer(input.layer, true);
    if (envelope.data.phase !== expectedPhase) {
      return failure("SOURCE_INVALID", `checkpoint phase ${envelope.data.phase} is not ${expectedPhase}`, {
        file: projectPath,
        field: "phase",
      });
    }
    const snapshot = decodeCheckpointSnapshot(envelope.data, project.data, projectPath);
    if (!snapshot.ok) return snapshot;
    if (!sameVersionRef(snapshot.data.semantic.version, { kind: "version", id: version.data })) {
      return failure("SOURCE_INVALID", `checkpoint belongs to another version: ${projectPath}`, {
        file: projectPath,
      });
    }
    return snapshot;
  } catch (error) {
    return caughtFailure(error, "readVersionCheckpoint failed");
  }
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
    retiring: baseline.semantic.retiring,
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

function workingPrestateFromBaseline(
  baseline: Specs.MutationSnapshot,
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
  const legacy = baseline.profile === "legacy-v019"
    ? createCodegenReadSession({
        cwd: project.cwd, root: path.dirname(project.docsRoot),
        docs: project.docsRoot, meta: project.metaRoot,
      }, null)
    : null;
  for (const binding of baseline.artifacts) {
    const target = legacy === null ? binding.target : legacy.prepare(binding.owner).targetFile;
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

async function migrationOriginFingerprint(input: {
  project: Protocol.ProjectContext;
  baseline: Specs.MutationSnapshot;
  configurationRevision: Protocol.Sha256;
  artifacts: NonNullable<Specs.Snapshot["migration"]>["artifacts"];
  auxiliaryFiles: NonNullable<Specs.Snapshot["migration"]>["auxiliaryFiles"];
  hostCommit: string;
  docsCommit: string;
  repositoryIdentity: unknown;
}): Protocol.AsyncResult<Protocol.Sha256> {
  return success(sha256Hex(canonicalJson({
    protocol: "spec-migration-origin/1",
    baseline: {
      semanticRevision: input.baseline.semantic.revision,
      storageFingerprint: input.baseline.storage.fingerprint,
    },
    configurationRevision: input.configurationRevision,
    repositories: {
      hostCommit: input.hostCommit,
      docsCommit: input.docsCommit,
      identity: input.repositoryIdentity,
    },
    artifacts: input.artifacts,
    auxiliaryFiles: input.auxiliaryFiles,
  })));
}

async function collectMigrationPreflight(
  project: Protocol.ProjectContext,
  options: { checkActivity?: boolean; checkRecovery?: boolean } = {},
): Protocol.AsyncResult<MigrationPreflightDetail> {
  if (options.checkActivity !== false) {
    const states = await listVersionMetaStates(project);
    if (!states.ok) return states;
    const active = activeVersionsFromMeta(states.data.map((state) => ({
      version: state.meta.version,
      meta: state.meta,
    })));
    if (active.length > 0) {
      return failure(
        active.length === 1 ? "ACTIVE_VERSION_EXISTS" : "ACTIVE_VERSION_CONFLICT",
        `migration requires no active version: ${active.join(", ")}`,
      );
    }
    if (states.data.length > 0 && !states.data.some((state) => isMerged(state.meta))) {
      return failure("PROJECT_NOT_READY", "migration requires an already merged baseline version");
    }
  }
  const baseline = await readMutationSnapshot({
    project,
    version: { kind: "baseline" },
  });
  if (!baseline.ok) return baseline;
  if (baseline.data.semantic.profile !== "legacy-v019") {
    return failure("MIGRATION_UNSUPPORTED", "migration preflight requires a legacy-v019 baseline", {
      field: "baseline.profile",
    });
  }
  const configuration = await readConfiguration({ project, profile: "legacy-v019" });
  if (!configuration.ok) return configuration;
  const sources = await readArtifactSources(project, baseline.data.semantic);
  if (!sources.ok) return sources;
  const hostState = await captureRepositoryState({ project, cwd: project.cwd, paths: [] });
  if (!hostState.ok) return hostState;
  const docsCwd = path.dirname(project.docsRoot);
  const docsState = await captureRepositoryState({ project, cwd: docsCwd, paths: [] });
  if (!docsState.ok) return docsState;
  if (hostState.data.head === null || docsState.data.head === null) {
    return failure("PROJECT_NOT_READY", "migration repositories must both have a current commit");
  }
  let repositories;
  try {
    repositories = readRepositories(project.cwd).repositories;
  } catch (error) {
    return caughtFailure(error, "migration repository identity is unavailable");
  }
  const origin = await migrationOriginFingerprint({
    project,
    baseline: baseline.data,
    configurationRevision: configuration.data.fingerprint,
    artifacts: sources.data.artifacts,
    auxiliaryFiles: sources.data.auxiliaryFiles,
    hostCommit: hostState.data.head,
    docsCommit: docsState.data.head,
    repositoryIdentity: {
      configured: repositories,
      host: {
        branchRef: hostState.data.branchRef,
      },
      docs: {
        branchRef: docsState.data.branchRef,
      },
    },
  });
  if (!origin.ok) return origin;
  if (options.checkRecovery !== false) {
    const probe = await prepareMutation({
      project,
      mutationId: `migration-preflight-${origin.data.slice(0, 48)}`,
      requestFingerprint: origin.data,
      intent: {
        version: { kind: "baseline" },
        purpose: "version.create",
        sourceRevision: baseline.data.revision,
      },
      fileSets: [],
    });
    if (!probe.ok) return probe;
  }
  return success({
    result: {
      protocol: "spec-migration/1",
      sourceProfile: "legacy-v019",
      targetProfile: "spec-evolution/1",
      eligible: true,
      baselineFingerprint: origin.data,
      baselineRevision: baseline.data.revision,
      configurationRevision: configuration.data.fingerprint,
      hostCommit: hostState.data.head,
      docsCommit: docsState.data.head,
    },
    baseline: baseline.data,
    artifacts: sources.data.artifacts,
    auxiliaryFiles: sources.data.auxiliaryFiles,
  });
}

function gitObservation(cwd: string): Protocol.Result<{ head: string; branchRef: string | null }> {
  const head = runGitSync(cwd, ["rev-parse", "HEAD"]);
  if (head.error !== undefined || head.status !== 0 || typeof head.stdout !== "string") {
    return failure("GIT_FAILED", `cannot read repository HEAD: ${cwd}`, { file: cwd });
  }
  const branch = runGitSync(cwd, ["symbolic-ref", "-q", "HEAD"]);
  return success({
    head: head.stdout.trim(),
    branchRef:
      branch.error === undefined && branch.status === 0 && typeof branch.stdout === "string"
        ? branch.stdout.trim() || null
        : null,
  });
}

async function revalidateMigrationPreflight(
  project: Protocol.ProjectContext,
  captured: MigrationPreflightDetail,
): Protocol.AsyncResult<{ revision: Protocol.Sha256 }> {
  const baseline = await readMutationSnapshot({ project, version: { kind: "baseline" } });
  if (!baseline.ok) return baseline;
  if (baseline.data.revision !== captured.result.baselineRevision) {
    return failure("MIGRATION_STALE", "migration baseline changed", { retryable: true });
  }
  const configuration = await readConfiguration({ project, profile: "legacy-v019" });
  if (!configuration.ok) return configuration;
  if (configuration.data.fingerprint !== captured.result.configurationRevision) {
    return failure("MIGRATION_STALE", "migration configuration changed", { retryable: true });
  }
  for (const source of [...captured.artifacts, ...captured.auxiliaryFiles]) {
    const state = await readBytes({ scope: { root: project.cwd }, path: source.path });
    if (!state.ok) return state;
    if (state.data.state !== "loaded" || state.data.sha256 !== source.sha256) {
      return failure("MIGRATION_STALE", `migration source changed: ${source.path}`, {
        file: source.path,
        retryable: true,
      });
    }
  }
  const host = gitObservation(project.cwd);
  if (!host.ok) return host;
  const docs = gitObservation(path.dirname(project.docsRoot));
  if (!docs.ok) return docs;
  let configured;
  try {
    configured = readRepositories(project.cwd).repositories;
  } catch (error) {
    return caughtFailure(error, "migration repository identity changed");
  }
  const origin = await migrationOriginFingerprint({
    project,
    baseline: baseline.data,
    configurationRevision: configuration.data.fingerprint,
    artifacts: captured.artifacts,
    auxiliaryFiles: captured.auxiliaryFiles,
    hostCommit: host.data.head,
    docsCommit: docs.data.head,
    repositoryIdentity: {
      configured,
      host: { branchRef: host.data.branchRef },
      docs: { branchRef: docs.data.branchRef },
    },
  });
  if (!origin.ok) return origin;
  return origin.data === captured.result.baselineFingerprint
    ? success({ revision: origin.data })
    : failure("MIGRATION_STALE", "migration origin changed", { retryable: true });
}

/** Package-internal producer consumed by migration tests and the later governance adapter. */
export async function readMigrationPreflight(input: {
  project: Protocol.ProjectContext;
}): Protocol.AsyncResult<MigrationPreflight> {
  try {
    const project = validateProjectContext(input?.project);
    if (!project.ok) return project;
    const detail = await collectMigrationPreflight(project.data);
    return detail.ok ? success(detail.data.result) : detail;
  } catch (error) {
    return caughtFailure(error, "readMigrationPreflight failed");
  }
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
    const prestate = workingPrestateFromBaseline(baseline.data, versionRef, false);
    if (!prestate.ok) return prestate;
    const semantic = carryBaselineSemantic(baseline.data, versionRef);
    if (!semantic.ok) return semantic;
    const materialized = materializeSpecStorage({
      before: prestate.data,
      after: semantic.data,
      history: null,
      profileState: prestate.data.profileState,
    });
    if (!materialized.ok) return materialized;
    const mutation = rehashMutation({
      semantic: semantic.data,
      storage: materialized.data.storage,
      policy: prestate.data.policy,
      profileState: prestate.data.profileState,
      history: null,
    });
    return mutation.ok
      ? success({
          snapshot: mutation.data,
          writes: materialized.data.writes,
          sourceRevision: baseline.data.revision,
          migrationFingerprint: null,
        })
      : mutation;
  }
  if (
    input.migration.protocol !== "spec-migration/1" ||
    !SHA256_PATTERN.test(input.migration.baselineFingerprint)
  ) {
    return failure("USAGE_ERROR", "migration must carry a valid spec-migration/1 baseline fingerprint", {
      field: "migration",
    });
  }
  const preflight = await collectMigrationPreflight(input.project);
  if (!preflight.ok) return preflight;
  if (preflight.data.result.baselineFingerprint !== input.migration.baselineFingerprint) {
    return failure("MIGRATION_STALE", "migration baselineFingerprint does not match the current immutable source", {
      field: "migration.baselineFingerprint",
    });
  }
  const migrationBaseline = preflight.data.baseline;
  const prestate = workingPrestateFromBaseline(migrationBaseline, versionRef, true);
  if (!prestate.ok) return prestate;
  const legacyEntries = migrationBaseline.storage.entries
    .filter((entry) => entry.key.role === "graph" || entry.key.role === "index")
    .map((entry): Specs.StorageEntry => entry.state === "absent"
      ? { path: entry.path, key: entry.key, state: "absent" }
      : {
          path: entry.path,
          key: entry.key,
          state: "loaded",
          sha256: entry.sha256,
          bytes: new Uint8Array(entry.bytes),
        });
  const auxiliaryEntries: Specs.StorageEntry[] = [];
  for (const auxiliary of preflight.data.auxiliaryFiles) {
    const state = await readBytes({ scope: { root: input.project.cwd }, path: auxiliary.path });
    if (!state.ok) return state;
    if (state.data.state !== "loaded" || state.data.sha256 !== auxiliary.sha256) {
      return failure("MIGRATION_STALE", `migration auxiliary changed: ${auxiliary.path}`, {
        file: auxiliary.path,
      });
    }
    auxiliaryEntries.push({
      path: auxiliary.path,
      key: { role: "auxiliary", version: null, file: auxiliary.path },
      state: "loaded",
      sha256: state.data.sha256,
      bytes: new Uint8Array(state.data.bytes),
    });
  }
  const { fingerprint: _prestateFingerprint, ...prestateStorage } = prestate.data.storage;
  const migrationStorage = rehashStorage({
    ...prestateStorage,
    entries: [
      ...prestate.data.storage.entries,
      ...legacyEntries,
      ...auxiliaryEntries,
    ],
  });
  if (!migrationStorage.ok) return migrationStorage;
  const legacySourceFingerprint = hashStorage({
    protocol: "spec-storage/1",
    project: input.project,
    layout: { view: versionLayout(versionRef, true), profilePath: PROFILE_PATH },
    completeRoots: [],
    entries: migrationBaseline.storage.entries.filter((entry) =>
      entry.key.role === "graph" || entry.key.role === "index"),
  });
  if (!legacySourceFingerprint.ok) return legacySourceFingerprint;
  const targetConfiguration = await readConfiguration({
    project: input.project,
    profile: "spec-evolution/1",
  });
  if (!targetConfiguration.ok) return targetConfiguration;
  const targetPolicy: Specs.ValidationPolicy = {
    profile: "spec-evolution/1",
    configuredPolicy: {
      ...targetConfiguration.data.configuredPolicy,
      artifactScopes: targetConfiguration.data.configuredPolicy.artifactScopes.map((scope) => ({
        ...scope,
        exemptPaths: [...scope.exemptPaths],
        exemptTestSplits: [...scope.exemptTestSplits],
      })),
    },
    strictCore: true,
    fingerprint: targetConfiguration.data.fingerprint,
  };
  const profileState: Specs.ProfileState = {
    persisted: "legacy-v019",
    view: "spec-evolution/1",
    sourceFingerprint: legacySourceFingerprint.data,
    transition: {
      from: "legacy-v019",
      to: "spec-evolution/1",
      migrationRevision: preflight.data.result.baselineFingerprint,
    },
  };
  const before = rehashMutation({
    semantic: prestate.data.semantic,
    storage: migrationStorage.data,
    policy: targetPolicy,
    profileState,
    history: null,
  });
  if (!before.ok) return before;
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
  const materialized = materializeSpecStorage({
    before: before.data,
    after: semantic.data,
    history: null,
    profileState,
  });
  if (!materialized.ok) return materialized;
  const mutation = rehashMutation({
    semantic: semantic.data,
    storage: materialized.data.storage,
    policy: before.data.policy,
    profileState,
    history: null,
  });
  return mutation.ok
    ? success({
        snapshot: mutation.data,
        writes: materialized.data.writes,
          sourceRevision: preflight.data.result.baselineRevision,
          migrationFingerprint: preflight.data.result.baselineFingerprint,
          migrationPreflight: preflight.data,
      })
    : mutation;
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

async function listVersionMetaStates(
  project: Protocol.ProjectContext,
): Protocol.AsyncResult<VersionMetaState[]> {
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
  const states: VersionMetaState[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".yaml")) continue;
    const version = entry.name.slice(0, -".yaml".length);
    if (!VERSION_ID_PATTERN.test(version)) continue;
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
  return success({
    version: meta.version,
    title: meta.title,
    basedOn: meta.dependencies.based_on,
    phase: meta.phase as Protocol.Phase,
    revision: lifecycle.mutationRevision,
    createdAt: meta.created_at,
    mergedAt: meta.merged_at,
    binding: {
      docsCommit: meta.docs_commit,
      hostCommit: meta.code_result,
      docsAnchor: meta.revert_anchor?.docs_ref ?? null,
    },
    pending: [],
    confirmationToken: meta.confirmed_plan?.input_fingerprint ?? null,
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
      lifecycle.startCheckpoint !== snapshotResult.data.revision ||
      lifecycle.committedBatchIds.length !== 0 || lifecycle.invalidatedBatchIds.length !== 0 ||
      Object.keys(lifecycle.checkpoints).length !== 0 ||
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
  const latestBatch = snapshotResult.data.history?.batches.at(-1);
  let specificationPending: Protocol.Issue[] = [];
  if (latestBatch !== undefined) {
    const report = validateSpec({
      snapshot: snapshotResult.data.semantic,
      validation: latestBatch.validation,
    });
    if (!report.ok) return report;
    specificationPending = report.data.issues.filter((issue) => issue.code === "SPEC_PENDING");
  }
  const pending: Protocol.Issue[] = [
    ...specificationPending,
    ...pendingMigration.sourceIds.map((chunk): Protocol.Issue => ({
      code: "MIGRATION_SOURCE_PENDING",
      message: `migration source ${chunk} has no current disposition`,
      severity: "block",
      chunk,
    })),
    ...pendingMigration.artifacts.map((file): Protocol.Issue => ({
      code: "MIGRATION_ARTIFACT_PENDING",
      message: `migration artifact ${file} has no current disposition`,
      severity: "block",
      file,
    })),
    ...pendingMigration.auxiliary.map((file): Protocol.Issue => ({
      code: "MIGRATION_AUXILIARY_PENDING",
      message: `migration auxiliary ${file} has no current disposition`,
      severity: "block",
      file,
    })),
  ];
  if (input.frozenStart !== true) {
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
  return success({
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
    },
    pending: currentPending,
    confirmationToken: input.meta.confirmed_plan?.input_fingerprint ?? null,
    ...(migration === undefined ? {} : {
      migration: {
        protocol: "spec-migration/1" as const,
        baselineFingerprint: migration.baselineFingerprint,
        pendingSourceIds: pendingMigration.sourceIds,
        pendingArtifacts: pendingMigration.artifacts,
        pendingAuxiliaryFiles: pendingMigration.auxiliary,
        observation: migration.observation,
        artifactStates: migration.artifactStates,
      },
    }),
    interfaceReview,
    ...(interfaceReviewContext === undefined ? {} : { interfaceReviewContext }),
    chunkStates,
  });
}

export async function readVersionSnapshot(input: {
  project: Protocol.ProjectContext;
  version?: Protocol.VersionId;
  includeReviewContext?: boolean;
}): Protocol.AsyncResult<VersionState> {
  try {
    const project = validateProjectContext(input?.project);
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
      const states = await listVersionMetaStates(project.data);
      if (!states.ok) return states;
      const active = activeVersionsFromMeta(states.data.map((state) => ({
        version: state.meta.version,
        meta: state.meta,
      })));
      if (active.length === 0) return failure("NO_ACTIVE_VERSION", "there is no active version");
      if (active.length > 1) {
        return failure("ACTIVE_VERSION_CONFLICT", `multiple active versions: ${active.join(", ")}`);
      }
      selected = states.data.find((state) => state.meta.version === active[0]);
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

async function openResultFromPlan(
  project: Protocol.ProjectContext,
  version: Protocol.VersionId,
  plan: MutationPlan,
): Protocol.AsyncResult<VersionState> {
  const changes = plan.input.fileSets.flatMap((set) => set.changes);
  const metadata = changes.find((change) =>
    change.path === metaProjectPath(version) && change.action === "write");
  if (metadata === undefined || metadata.action !== "write") {
    return failure("SOURCE_INVALID", "stored version.open plan has no metadata participant");
  }
  const decoded = decodeRecord({ format: "yaml", bytes: metadata.bytes });
  if (!decoded.ok) return failure("SOURCE_INVALID", "stored version.open metadata is invalid");
  const parsed = VersionMetaSchema.safeParse(decoded.data.value);
  if (!parsed.success || parsed.data.version !== version || parsed.data.lifecycle === undefined) {
    return failure("SOURCE_INVALID", "stored version.open metadata identity is invalid");
  }
  const checkpointPath = checkpointProjectPath(
    version,
    "start",
    parsed.data.lifecycle.startCheckpoint,
  );
  const checkpoint = changes.find((change) =>
    change.path === checkpointPath && change.action === "write");
  if (checkpoint === undefined || checkpoint.action !== "write") {
    return failure("SOURCE_INVALID", "stored version.open plan has no start checkpoint participant");
  }
  const envelope = decodeCheckpointEnvelope(checkpoint.bytes, checkpointPath);
  if (!envelope.ok) return envelope;
  if (
    plan.input.intent.purpose !== "version.create" ||
    !sameProjectContext(plan.input.project, project) ||
    !sameVersionRef(plan.input.intent.version, { kind: "version", id: version }) ||
    metadata.before.state !== "absent" ||
    envelope.data.version !== version || envelope.data.layer !== "start" ||
    envelope.data.phase !== "empty" ||
    envelope.data.mutationRevision !== parsed.data.lifecycle.startCheckpoint
  ) {
    return failure("SOURCE_INVALID", "stored version.open plan does not identify its empty start checkpoint");
  }
  const snapshot = decodeCheckpointSnapshot(envelope.data, project, checkpointPath);
  if (!snapshot.ok) return snapshot;
  return newVersionState({
    project,
    meta: parsed.data,
    includeReviewContext: false,
    snapshot: snapshot.data,
    frozenStart: true,
  });
}

function validateVersionArtifactCheckpoint(input: {
  checkpoint: ArtifactCheckpoint;
  version: Protocol.VersionId;
  mutationRevision: Specs.MutationRevision;
  semanticRevision: Specs.SemanticRevision;
}): Protocol.Result<null> {
  if (
    input.checkpoint.version !== input.version ||
    input.checkpoint.checkpointId !== input.mutationRevision ||
    input.checkpoint.sourceRevision !== input.semanticRevision ||
    input.checkpoint.aliases.length !== 1 ||
    input.checkpoint.aliases[0] !== "version-start"
  ) {
    return failure(
      "SOURCE_INVALID",
      "version-start artifact checkpoint does not match the Specs start checkpoint",
      { field: "generation.checkpoint" },
    );
  }
  return success(null);
}

function validatePreparedVersionArtifacts(input: {
  prepared: PreparedVersionArtifacts;
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  mutationId: string;
  snapshot: Specs.MutationSnapshot;
}): Protocol.Result<null> {
  const prepared = input.prepared;
  if (
    prepared.schema !== "ait-prepared-version-artifacts/1" ||
    prepared.mutationId !== input.mutationId ||
    prepared.version !== input.version ||
    !sameProjectContext(prepared.project, input.project) ||
    prepared.sourceRevision !== input.snapshot.semantic.revision ||
    prepared.inventory.version !== input.version ||
    prepared.inventory.checkpointId !== input.snapshot.revision
  ) {
    return failure(
      "SOURCE_INVALID",
      "prepared version artifact capture is not bound to this version start",
      { field: "generation.versionArtifacts" },
    );
  }
  const checkpoint = validateVersionArtifactCheckpoint({
    checkpoint: prepared.checkpoint,
    version: input.version,
    mutationRevision: input.snapshot.revision,
    semanticRevision: input.snapshot.semantic.revision,
  });
  if (!checkpoint.ok) return checkpoint;
  const inventoryPaths = new Set(
    prepared.inventory.entries.map((entry) => entry.path),
  );
  const checkpointTargets = new Set(
    prepared.checkpoint.artifacts.map((entry) => entry.target),
  );
  for (const artifact of input.snapshot.semantic.migration?.artifacts ?? []) {
    if (
      !inventoryPaths.has(artifact.path) ||
      !checkpointTargets.has(artifact.path)
    ) {
      return failure(
        "SOURCE_MISSING",
        `migration source artifact was omitted from version-start capture: ${artifact.path}`,
        { file: artifact.path },
      );
    }
  }
  return success(null);
}

async function verifyOpenVersionArtifacts(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
}): Protocol.AsyncResult<null> {
  const start = await readVersionCheckpoint({
    project: input.project,
    version: input.version,
    layer: "start",
  });
  if (!start.ok) return start;
  const artifacts = await readVersionArtifacts({
    project: input.project,
    version: input.version,
    checkpoint: start.data.revision,
  });
  if (!artifacts.ok) return artifacts;
  return validateVersionArtifactCheckpoint({
    checkpoint: artifacts.data,
    version: input.version,
    mutationRevision: start.data.revision,
    semanticRevision: start.data.semantic.revision,
  });
}

async function revalidateOpenSource(input: {
  project: Protocol.ProjectContext;
  migration?: {
    protocol: "spec-migration/1";
    baselineFingerprint: Protocol.Sha256;
  };
}): Protocol.AsyncResult<{ revision: Protocol.Sha256 }> {
  if (input.migration !== undefined) {
    const current = await collectMigrationPreflight(input.project, {
      checkActivity: false,
      checkRecovery: false,
    });
    if (!current.ok) return current;
    return current.data.result.baselineFingerprint ===
      input.migration.baselineFingerprint
      ? success({ revision: current.data.result.baselineFingerprint })
      : failure("MIGRATION_STALE", "migration origin changed", {
          retryable: true,
        });
  }
  const current = await readMutationSnapshot({
    project: input.project,
    version: { kind: "baseline" },
  });
  return current.ok ? success({ revision: current.data.revision }) : current;
}

export async function openVersion(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  title?: string;
  migration?: {
    protocol: "spec-migration/1";
    baselineFingerprint: Protocol.Sha256;
  };
}): Protocol.AsyncResult<VersionState> {
  try {
    const project = validateProjectContext(input?.project);
    if (!project.ok) return project;
    const version = validateVersionId(input?.version);
    if (!version.ok) return version;
    if (input.title !== undefined && (typeof input.title !== "string" || input.title.includes("\0"))) {
      return failure("USAGE_ERROR", "title must be a string without NUL", { field: "title" });
    }
    if (
      input.migration !== undefined &&
      (
        input.migration.protocol !== "spec-migration/1" ||
        !SHA256_PATTERN.test(input.migration.baselineFingerprint)
      )
    ) {
      return failure("USAGE_ERROR", "migration must carry a valid spec-migration/1 baseline fingerprint", {
        field: "migration",
      });
    }
    let sourceRevision: Protocol.Sha256;
    if (input.migration !== undefined) {
      sourceRevision = input.migration.baselineFingerprint;
    } else {
      const baseline = await readMutationSnapshot({
        project: project.data,
        version: { kind: "baseline" },
      });
      if (!baseline.ok) return baseline;
      sourceRevision = baseline.data.revision;
    }
    const requestIdentity = {
      version: version.data,
      title: input.title ?? null,
      migration: input.migration ?? null,
      sourceRevision,
    };
    // Pending recovery takes precedence over selecting a creation chain or
    // treating absent metadata as permission to start another version.
    const readiness = await prepareMutation({
      project: project.data,
      mutationId: deterministicMutationId("version-open-readiness", { version: version.data, sourceRevision }),
      requestFingerprint: sha256Hex(canonicalJson({ version: version.data, sourceRevision })),
      intent: { version: { kind: "version", id: version.data }, purpose: "version.create", sourceRevision },
      fileSets: [],
    });
    if (!readiness.ok) return readiness;
    const states = await listVersionMetaStates(project.data);
    if (!states.ok) return states;
    const currentMeta = states.data.find((state) => state.meta.version === version.data);
    let start: VersionArtifactStart | null = null;
    if (currentMeta === undefined || currentMeta.meta.lifecycle !== undefined) {
      const protection = await readVersionArtifacts({
        project: project.data,
        version: version.data,
        checkpoint: "version-start",
      });
      if (!protection.ok) {
        // With the fixed version-start selector this owner code identifies
        // an empty creation chain; checkpoint mismatch applies only to an
        // explicit revision selector. Integrity and metadata errors propagate.
        if (currentMeta !== undefined || protection.code !== "REVERT_PRECHECK_FAILED") return protection;
      } else {
        start = protection.data;
        if (currentMeta === undefined && start.discardEvidenceId === null) {
          return failure("SOURCE_INVALID", "version metadata is missing without a completed discard", {
            file: metaProjectPath(version.data),
          });
        }
      }
    }
    const previousDiscardEvidenceId = currentMeta === undefined
      ? start?.discardEvidenceId ?? null
      : start?.previousDiscardEvidenceId ?? null;
    const requestedMutationId = deterministicMutationId("version-open", {
      ...requestIdentity,
      ...(previousDiscardEvidenceId === null ? {} : { discardEvidenceId: previousDiscardEvidenceId }),
    });
    const mutationId = currentMeta !== undefined && start !== null
      ? start.creationMutationId
      : requestedMutationId;
    const stored = await readMutation({
      project: project.data,
      mutationId,
    });
    if (!stored.ok) return stored;
    if (stored.data !== null) {
      if (currentMeta === undefined && stored.data.state === "completed") {
        return failure("SOURCE_INVALID", "completed version creation has lost its current metadata", {
          file: metaProjectPath(version.data),
          recoveryId: stored.data.plan.storage.recoveryId,
        });
      }
      if (mutationId !== requestedMutationId) {
        return failure("MUTATION_CONFLICT", "current version creation belongs to a different open request", {
          recoveryId: stored.data.plan.storage.recoveryId,
        });
      }
      const currentSource = await revalidateOpenSource({
        project: project.data,
        ...(input.migration === undefined ? {} : { migration: input.migration }),
      });
      if (!currentSource.ok) return currentSource;
      if (currentSource.data.revision !== sourceRevision) {
        return failure("STALE_INPUT", "version mutation source changed", {
          retryable: true,
        });
      }
      const reconstructed = await openResultFromPlan(
        project.data,
        version.data,
        stored.data.plan,
      );
      if (!reconstructed.ok) return reconstructed;
      const replayed = await executePreparedMutation({
        project: project.data,
        version: { kind: "version", id: version.data },
        purpose: "version.create",
        sourceRevision,
        mutationId,
        writeSets: stored.data.plan.input.fileSets,
        result: reconstructed.data,
        plan: stored.data.plan,
        resultFromPlan: (plan) => openResultFromPlan(project.data, version.data, plan),
        revalidate: () => revalidateOpenSource({
          project: project.data,
          ...(input.migration === undefined ? {} : { migration: input.migration }),
        }),
      });
      if (!replayed.ok) return replayed;
      const artifacts = await verifyOpenVersionArtifacts({
        project: project.data,
        version: version.data,
      });
      return artifacts.ok ? replayed : artifacts;
    }
    if (currentMeta !== undefined && start !== null) {
      return failure("SOURCE_INVALID", "current version creation has no original transaction record", {
        file: metaProjectPath(version.data),
      });
    }
    const active = activeVersionsFromMeta(states.data.map((state) => ({
      version: state.meta.version,
      meta: state.meta,
    })));
    if (active.length > 0) {
      return failure(
        active.length === 1 ? "ACTIVE_VERSION_EXISTS" : "ACTIVE_VERSION_CONFLICT",
        `active version already exists: ${active.join(", ")}`,
      );
    }
    if (states.data.some((state) => state.meta.version === version.data)) {
      return failure("MUTATION_CONFLICT", `version already exists: ${version.data}`, {
        field: "version",
      });
    }
    const prepared = await prepareWorkingVersion({
      project: project.data,
      version: version.data,
      ...(input.migration === undefined ? {} : { migration: input.migration }),
    });
    if (!prepared.ok) return prepared;
    const preparedSourceRevision =
      prepared.data.migrationFingerprint ?? prepared.data.sourceRevision;
    if (preparedSourceRevision !== sourceRevision) {
      return failure(
        input.migration === undefined ? "STALE_INPUT" : "MIGRATION_STALE",
        "version open source changed while the working snapshot was prepared",
        { retryable: true },
      );
    }
    const createdAt = new Date().toISOString();
    const versionArtifacts = await planVersionArtifacts({
      snapshot: prepared.data.snapshot.semantic,
      version: version.data,
      checkpointId: prepared.data.snapshot.revision,
      mutationId,
      recordedAt: createdAt,
    });
    if (!versionArtifacts.ok) return versionArtifacts;
    const versionArtifactsValidation = validatePreparedVersionArtifacts({
      prepared: versionArtifacts.data,
      project: project.data,
      version: version.data,
      mutationId,
      snapshot: prepared.data.snapshot,
    });
    if (!versionArtifactsValidation.ok) return versionArtifactsValidation;
    const basedOn = [...states.data]
      .reverse()
      .find((state) => isMerged(state.meta))?.meta.version ?? null;
    const lifecycle: VersionLifecycleProjection = {
      protocol: "spec-lifecycle/1",
      mutationRevision: prepared.data.snapshot.revision,
      committedBatchIds: [],
      invalidatedBatchIds: [],
      startCheckpoint: prepared.data.snapshot.revision,
      checkpoints: {},
    };
    const meta = parseWithDefaults(VersionMetaSchema, {
      version: version.data,
      created_at: createdAt,
      title: input.title ?? null,
      dependencies: { based_on: basedOn },
      phase: "empty",
      lifecycle,
    });
    const metaPath = metaProjectPath(version.data);
    const metaState = await readBytes({ scope: { root: project.data.cwd }, path: metaPath });
    if (!metaState.ok) return metaState;
    if (metaState.data.state !== "absent") {
      return failure("MUTATION_CONFLICT", `version metadata path is occupied: ${metaPath}`, {
        file: metaPath,
      });
    }
    const startCheckpoint = await checkpointWrite({
      project: project.data,
      version: version.data,
      layer: "start",
      phase: "empty",
      snapshot: prepared.data.snapshot,
    });
    if (!startCheckpoint.ok) return startCheckpoint;
    const metaAndStartCheckpointWriteSet: Foundation.WriteSet = {
      scope: { root: project.data.cwd },
      changes: [
        writeForBytes(
          metaPath,
          { state: "absent" },
          new Uint8Array(Buffer.from(dumpModel(meta), "utf8")),
        ),
        ...(startCheckpoint.data.write === null ? [] : [startCheckpoint.data.write]),
      ],
    };
    const initial = await newVersionState({
      project: project.data,
      meta,
      includeReviewContext: false,
      snapshot: prepared.data.snapshot,
      frozenStart: true,
    });
    if (!initial.ok) return initial;
    const opened = await executePreparedMutation({
      project: project.data,
      version: { kind: "version", id: version.data },
      purpose: "version.create",
      sourceRevision,
      mutationId,
      writeSets: [
        prepared.data.writes,
        metaAndStartCheckpointWriteSet,
        versionArtifacts.data.restoreWriteSet,
        versionArtifacts.data.evidenceWriteSet,
      ],
      result: initial.data,
      resultFromPlan: (plan) => openResultFromPlan(project.data, version.data, plan),
      revalidate: async () => {
        if (input.migration !== undefined) {
          const captured = prepared.data.migrationPreflight;
          return captured === undefined
            ? failure("INTERNAL_ERROR", "migration open lost its captured preflight")
            : revalidateMigrationPreflight(project.data, captured);
        }
        return revalidateOpenSource({ project: project.data });
      },
    });
    if (!opened.ok) return opened;
    const artifacts = await verifyOpenVersionArtifacts({
      project: project.data,
      version: version.data,
    });
    return artifacts.ok ? opened : artifacts;
  } catch (error) {
    return caughtFailure(error, "openVersion failed");
  }
}

interface StandaloneCommitResult {
  committed: Protocol.ChunkId[];
  changes: string[];
}

function standaloneCommitMutationId(input: {
  version: Protocol.VersionId;
  phase: Protocol.Phase;
  mutationRevision: Specs.MutationRevision;
  changes: string[];
  creationMutationId?: string;
}): string {
  return deterministicMutationId("version-commit", input);
}

/** Reconstruct only this owner's metadata delta from the immutable public Plan. */
function standaloneCommitFromPlan(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  current: VersionMetaState;
  working: Specs.MutationSnapshot;
  creation: VersionArtifactStart;
  plan: MutationPlan;
}): Protocol.Result<StandaloneCommitResult> {
  const { project, version, current, working, creation, plan } = input;
  const set = plan.input.fileSets[0];
  const change = set?.changes[0];
  const execution = plan.fileExecutions[0];
  const file = execution?.recovery.files[0];
  const metadataPath = metaProjectPath(version);
  if (
    !sameProjectContext(plan.input.project, project) ||
    !sameVersionRef(plan.input.intent.version, { kind: "version", id: version }) ||
    plan.input.intent.purpose !== "version.commit" ||
    (plan.input.repositories?.length ?? 0) !== 0 ||
    plan.input.fileSets.length !== 1 || set === undefined ||
    pathIdentity(set.scope.root) !== pathIdentity(project.cwd) ||
    set.changes.length !== 1 || change === undefined || change.action !== "write" ||
    change.path !== metadataPath || change.before.state !== "loaded" ||
    plan.fileExecutions.length !== 1 || execution === undefined || execution.setIndex !== 0 ||
    execution.recovery.files.length !== 1 || file === undefined ||
    file.path !== metadataPath || file.backupFile === null || file.before.state !== "loaded" ||
    file.before.sha256 !== change.before.sha256
  ) {
    return failure("SOURCE_INVALID", "stored standalone commit has a different finite metadata participant");
  }
  const payloads = plan.storage.payloads.filter((payload) => payload.path === file.backupFile);
  const payload = payloads[0];
  if (payloads.length !== 1 || payload === undefined) {
    return failure("SOURCE_MISSING", "stored standalone commit has no unique metadata before payload");
  }
  const beforeBytes = Buffer.from(payload.bytesBase64, "base64");
  if (
    beforeBytes.toString("base64") !== payload.bytesBase64 ||
    sha256Bytes(beforeBytes) !== payload.sha256 || payload.sha256 !== change.before.sha256
  ) {
    return failure("SOURCE_INVALID", "stored standalone commit metadata before bytes are invalid");
  }
  const beforeRecord = decodeRecord({ format: "yaml", bytes: beforeBytes });
  const afterRecord = decodeRecord({ format: "yaml", bytes: change.bytes });
  if (!beforeRecord.ok || !afterRecord.ok) {
    return failure("SOURCE_INVALID", "stored standalone commit metadata is invalid YAML");
  }
  const beforeParsed = VersionMetaSchema.safeParse(beforeRecord.data.value);
  const afterParsed = VersionMetaSchema.safeParse(afterRecord.data.value);
  if (!beforeParsed.success || !afterParsed.success) {
    return failure("SOURCE_INVALID", "stored standalone commit metadata does not match its schema");
  }
  const before = beforeParsed.data;
  const after = afterParsed.data;
  const lifecycle = before.lifecycle;
  const afterLifecycle = after.lifecycle;
  const layer = (["prd", "fsd", "tdd"] as const)
    .find((candidate) => before.phase === phaseForLayer(candidate, false));
  if (
    lifecycle === undefined || afterLifecycle === undefined || layer === undefined ||
    before.version !== version || after.version !== version || before.phase !== after.phase ||
    isMerged(before) || isMerged(after) ||
    before.created_at !== current.meta.created_at || after.created_at !== before.created_at ||
    creation.version !== version || creation.discardEvidenceId !== null ||
    creation.createdAt !== before.created_at || creation.checkpointId !== lifecycle.startCheckpoint ||
    current.meta.lifecycle?.startCheckpoint !== lifecycle.startCheckpoint ||
    lifecycle.mutationRevision !== working.revision || afterLifecycle.mutationRevision !== working.revision
  ) {
    return failure("SOURCE_INVALID", "stored standalone commit belongs to another version creation or source");
  }
  const history = validateLifecycleAgainstHistory(lifecycle, working);
  if (!history.ok) return history;
  const batches = working.history?.batches ?? [];
  const committedBefore = new Set(lifecycle.committedBatchIds);
  const invalidated = new Set(lifecycle.invalidatedBatchIds);
  const eligible = batches.filter((batch) => stageMatchesLayer(batch, layer) &&
    !committedBefore.has(batch.id) && !invalidated.has(batch.id));
  const changes = eligible.map((batch) => batch.id);
  const added = new Set(changes);
  const expected = phaseCompatibility({
    ...before,
    lifecycle: {
      ...copyLifecycle(lifecycle),
      committedBatchIds: batches.map((batch) => batch.id)
        .filter((id) => (committedBefore.has(id) || added.has(id)) && !invalidated.has(id)),
    },
  }, before.phase as Protocol.Phase);
  if (changes.length === 0 || canonicalJson(expected) !== canonicalJson(after)) {
    return failure("SOURCE_INVALID", "stored standalone commit is not the original pending-batch delta");
  }
  const sourceRevision = writeSetSourceRevision({
    project,
    version,
    mutationRevision: working.revision,
    meta: { path: metadataPath, bytes: beforeBytes, sha256: payload.sha256, meta: before },
    profile: working.semantic.profile,
  });
  const identity = {
    version,
    phase: before.phase as Protocol.Phase,
    mutationRevision: working.revision,
    changes,
  };
  if (
    working.semantic.profile !== "spec-evolution/1" ||
    sourceRevision !== plan.input.intent.sourceRevision ||
    writeSetFingerprint(plan.input.fileSets) !== plan.input.requestFingerprint ||
    (
      standaloneCommitMutationId({ ...identity, creationMutationId: creation.creationMutationId }) !==
        plan.input.mutationId &&
      standaloneCommitMutationId(identity) !== plan.input.mutationId
    )
  ) {
    return failure("MUTATION_CONFLICT", "stored standalone commit request identity does not match its real before state");
  }
  if (
    !Buffer.from(current.bytes).equals(beforeBytes) &&
    !Buffer.from(current.bytes).equals(Buffer.from(change.bytes))
  ) {
    return failure("STALE_INPUT", "standalone commit metadata has external changes", { file: metadataPath });
  }
  return success({ committed: touchedIds(eligible), changes });
}

async function resumePendingStandaloneCommit(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
}): Protocol.AsyncResult<StandaloneCommitResult | null> {
  const metadataPath = metaProjectPath(input.version);
  const observed = await readBytes({ scope: { root: input.project.cwd }, path: metadataPath });
  if (!observed.ok) return observed;
  if (observed.data.state === "unreadable") {
    return failure("READ_FAILED", observed.data.issue.message, { issues: [observed.data.issue] });
  }
  const observation = {
    version: input.version,
    metadata: observed.data.state === "absent"
      ? { state: "absent" }
      : { state: "loaded", sha256: observed.data.sha256 },
  };
  const sourceRevision = sha256Hex(canonicalJson(observation));
  // This is the transaction owner's read-only pending guard, never an executed Plan.
  const readiness = await prepareMutation({
    project: input.project,
    mutationId: deterministicMutationId("version-commit-readiness", observation),
    requestFingerprint: sourceRevision,
    intent: { version: { kind: "version", id: input.version }, purpose: "version.commit", sourceRevision },
    fileSets: [],
  });
  if (readiness.ok) return success(null);
  const recoveryId = readiness.details?.recoveryId;
  if (readiness.code !== "RECOVERY_PENDING" || recoveryId === null || recoveryId === undefined) {
    return readiness;
  }
  const pendingFailure = (reason: Protocol.Failure): Protocol.Result<never> =>
    failure("RECOVERY_PENDING", reason.error, {
      effect: reason.details?.effect === "rolled-back" ? "rolled-back" : "partial",
      recoveryId,
      retryable: reason.details?.retryable ?? false,
      ...(reason.details?.issues === undefined ? {} : { issues: reason.details.issues }),
    });
  const stored = await readMutation({ project: input.project, recoveryId });
  if (!stored.ok) return pendingFailure(stored);
  if (stored.data === null) return readiness;
  const plan = stored.data.plan;
  if (
    plan.input.intent.purpose !== "version.commit" ||
    !sameVersionRef(plan.input.intent.version, { kind: "version", id: input.version }) ||
    !sameProjectContext(plan.input.project, input.project)
  ) return readiness;
  const current = await readVersionMetaState(input.project, input.version);
  if (!current.ok) return pendingFailure(current);
  const working = await readMutationSnapshot({
    project: input.project,
    version: { kind: "version", id: input.version },
  });
  if (!working.ok) return pendingFailure(working);
  const creation = await readVersionArtifacts({
    project: input.project,
    version: input.version,
    checkpoint: "version-start",
  });
  if (!creation.ok) return pendingFailure(creation);
  const result = standaloneCommitFromPlan({ ...input, current: current.data, working: working.data, creation: creation.data, plan });
  if (!result.ok) return pendingFailure(result);
  if (!stored.data.canResume) return readiness;
  const resumed = await executePreparedMutation({
    project: input.project,
    version: { kind: "version", id: input.version },
    purpose: "version.commit",
    sourceRevision: plan.input.intent.sourceRevision,
    mutationId: plan.input.mutationId,
    writeSets: plan.input.fileSets,
    result: result.data,
    plan,
    resumeCommitPlan: true,
    revalidate: async () => {
      const source = await revalidateVersionProgressSource({
        ...input,
        expectedMutationRevision: working.data.revision,
        expectedSourceRevision: plan.input.intent.sourceRevision,
      });
      if (!source.ok) return source;
      const currentCreation = await readVersionArtifacts({ ...input, checkpoint: "version-start" });
      if (!currentCreation.ok) return currentCreation;
      return currentCreation.data.creationMutationId === creation.data.creationMutationId
        ? source
        : failure("MUTATION_CONFLICT", "standalone commit version creation changed before recovery");
    },
  });
  return resumed.ok ? resumed : pendingFailure(resumed);
}

export async function commitVersion(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
}): Protocol.AsyncResult<{ committed: Protocol.ChunkId[]; changes: string[] }> {
  try {
    const project = validateProjectContext(input?.project);
    if (!project.ok) return project;
    const version = validateVersionId(input?.version);
    if (!version.ok) return version;
    const recovered = await resumePendingStandaloneCommit({ project: project.data, version: version.data });
    if (!recovered.ok) return recovered;
    if (recovered.data !== null) return success(recovered.data);
    const meta = await readVersionMetaState(project.data, version.data);
    if (!meta.ok) return meta;
    if (meta.data.meta.lifecycle === undefined) {
      return failure("MIGRATION_REQUIRED", "new commitVersion requires a spec-evolution lifecycle projection");
    }
    const layer = meta.data.meta.phase.startsWith("prd-")
      ? "prd"
      : meta.data.meta.phase.startsWith("fsd-")
        ? "fsd"
        : meta.data.meta.phase.startsWith("tdd-")
          ? "tdd"
          : null;
    if (layer === null || meta.data.meta.phase !== phaseForLayer(layer, false)) {
      return failure("PHASE_NOT_OPEN", `standalone commit is not open in phase ${meta.data.meta.phase}`);
    }
    const working = await readMutationSnapshot({
      project: project.data,
      version: { kind: "version", id: version.data },
    });
    if (!working.ok) return working;
    const proposal = await prepareVersionProgress({
      project: project.data,
      version: version.data,
      before: working.data,
      working: working.data,
      layer,
      expectedPhase: meta.data.meta.phase as Protocol.Phase,
      nextPhase: meta.data.meta.phase as Protocol.Phase,
      commit: "pending",
    });
    if (!proposal.ok) return proposal;
    const result = { committed: proposal.data.committed, changes: proposal.data.changes };
    const creation = await readVersionArtifacts({
      project: project.data,
      version: version.data,
      checkpoint: "version-start",
    });
    if (!creation.ok) return creation;
    const mutationId = standaloneCommitMutationId({
      version: version.data,
      phase: proposal.data.phase,
      mutationRevision: working.data.revision,
      changes: proposal.data.changes,
      creationMutationId: creation.data.creationMutationId,
    });
    return executePreparedMutation({
      project: project.data,
      version: { kind: "version", id: version.data },
      purpose: "version.commit",
      sourceRevision: proposal.data.sourceRevision,
      mutationId,
      writeSets: [proposal.data.writes],
      result,
      revalidate: () => revalidateVersionProgressSource({
        project: project.data,
        version: version.data,
        expectedMutationRevision: working.data.revision,
        expectedSourceRevision: proposal.data.sourceRevision,
      }),
    });
  } catch (error) {
    return caughtFailure(error, "commitVersion failed");
  }
}

// ---------------------------------------------------------------------------
// VersionManager
// ---------------------------------------------------------------------------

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
    const { meta, basedOn } = runStage("validate", () => {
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
    });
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
    const { meta, index, targets } = runStage("validate", () => {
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
    });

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
   * `confirmed_plan`、`recovery_journal=null` → commitHostIfDirty 绑定 code_result
   * → 保存版本元数据（唯一持久化；docs 零落盘）。
   */
  async versionConfirm(id: string): Promise<ConfirmResult> {
    let meta = runStage("validate", () => {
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
    });

    // ③ 制品验收（配置损坏由 foundation 抛 CONFIG_UNREADABLE，拒而不放）
    const acceptance = this.runAcceptance();
    if (!acceptance.passed) {
      throw new VersionManagerError(
        "ACCEPTANCE_FAILED",
        `制品验收命令 exit=${acceptance.exitCode ?? "?"}（期望 0）`,
      );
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
    meta.recovery_journal = null;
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
   * 仓或锚点不可用 REVERT_PRECHECK_FAILED 零写入）→ 写 recovery_journal{phase:"prepared"}
   * → 参与仓 reset（任一失败恢复操作前 HEAD）→ 清理后续版本 → 校验 clean 且锚点达成。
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

    // ── 写补偿基准（recovery_journal，phase=prepared）────────────────────
    const journal: RecoveryJournal = {
      docs_head: docsCurrent,
      host_head: hostCurrent,
      docs_target: docsAnchor ?? docsCurrent,
      host_target: hostAnchor,
      later_versions: laterVersions,
      phase: "prepared",
      diagnostic: null,
    };
    meta.recovery_journal = parseWithDefaults(RecoveryJournalSchema, journal);
    this.saveMeta(id, meta);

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
    runStage("persist", () => saveModel(this.metaPath(version), meta));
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
    const command = loadAcceptanceCommand(this.root.meta);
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
      return { ran: true, passed: exitCode === 0, exitCode };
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
