/** [TDD]-version_manager — version business state and explicit repository boundaries. */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { ProjectRoot } from "../foundation/root.js";
import { ensureWithin, readBytes, toPosixRel } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { decodeRecord, dumpModel, loadModel, saveModel } from "../foundation/yaml.js";
import { loadAcceptanceCommand, readConfiguration } from "../foundation/config.js";
import { normalize } from "../foundation/hash.js";
import { reportProgress } from "../foundation/progress.js";
import type { ProgressStage } from "../foundation/progress.js";
import { parseFile, parseText } from "../doc-model/chunk-parser.js";
import type { Chunk, ParsedFile } from "../doc-model/chunk-parser.js";
import {
  BaselineIndexSchema,
  ChangeRecordSchema,
  SpecsChunkRangeSchema,
  SpecsSpecContinuationSchema,
  VersionIndexSchema,
  VersionMetaSchema,
  encodeIndexedIndex,
  encodeRetiringRecord,
  hashIndexedRevisions,
} from "../doc-model/schemas.js";
import type {
  Action,
  ChangeRecord,
  ChangeType,
  GenerationVerification,
  Graph,
  IndexedView,
  ReconciliationOperation,
  ReconciliationPlan,
  Specs,
  VersionChunkEntry,
  VersionIndex,
  VersionMeta,
  VersionPhase,
} from "../doc-model/schemas.js";
import { IndexError, IndexManager, VersionIndexError } from "../indexing/index-manager.js";
import type { VersionIndexStats } from "../indexing/index-manager.js";
import {
  CombinedView,
  SpecGraphStore,
  combinedView,
  extractTargetFile,
  makeUri,
  specType,
} from "../specgraph/graph-model.js";
import type { ViewNode } from "../specgraph/graph-model.js";
import {
  scanContentRelations,
  scanPrdRequirementContract,
  validateInvariants,
  validateSpec,
} from "../new-model/validator.js";
import { evaluateGovernance, governancePolicyFingerprint } from "../new-model/governance.js";
import type { GovernanceFinding } from "../new-model/governance.js";
import { generationFingerprint, verifyGenerationReceipts } from "../orchestration/generation-receipts.js";
import {
  buildInterfaceReviewContext,
  evaluateInterfaceReview,
  readInterfaceReviewRecords,
} from "../evidence/interface-review.js";
import type { InterfaceReviewContext, InterfaceReviewStatus } from "../evidence/interface-review.js";
import { readMigrationArtifactSelection } from "../specgraph/model.js";
import { readActiveVersionIdentity, readMutationSnapshot, readSpecSnapshot } from "../specgraph/snapshot.js";
import { createCodegenReadSession } from "../new-model/codegen.js";
import { applyFileSets } from "../transactions/mutations.js";
import type * as Protocol from "../protocol/types.js";
import type { PendingOriginView } from "../api/types.js";
import { readRepositories } from "../init/repository-config.js";
import { runGitSync } from "../git/runner.js";
import type { GitResult } from "../git/types.js";
import type { PublicationRefs } from "./publish.js";
import {
  currentContinuation,
  currentMetadata,
  migrationPending,
  prepareVersionProgress,
  projectChunkStates,
  versionProjectionRevision,
} from "./version-progress.js";
import type { VersionState } from "./version-progress.js";
import {
  GIT_COMMIT_PATTERN,
  PROFILE_PATH,
  SHA256_PATTERN,
  VERSION_ID_PATTERN,
  VersionManagerError,
  canonicalJson,
  caughtFailure,
  checkedMutationSnapshot,
  compareStr,
  encodeCanonicalJson,
  errorMessage,
  exactJson,
  failure,
  isEnoent,
  isMerged,
  lifecycleDomainHash,
  lifecyclePath,
  materializeOpeningMutation,
  metaProjectPath,
  pathIdentity,
  phaseForLayer,
  phaseRank,
  plainBusinessData,
  projectPathToAbsolute,
  readLayerActiveVersion,
  readLayerCurrentHistory,
  readLayerStateRecord,
  readVersionMetaState,
  rehashSnapshot,
  sameProjectContext,
  sameVersionRef,
  sha256Bytes,
  sha256Hex,
  success,
  validateLifecycleAgainstHistory,
  validateProjectContext,
  validateVersionId,
  validationPolicy,
  versionLayout,
  writeForBytes,
} from "./version-history.js";
import type {
  LayerStateRecord,
  LayerWorkingState,
  MigrationArtifactCandidates,
  MigrationPreflight,
  MigrationPreflightDetail,
  PreparedWorkingVersion,
  VersionManagerErrorCode,
  VersionMetaState,
} from "./version-history.js";
import {
  FINAL_ROOT,
  FINAL_SCHEMA,
  committedFinalRecord,
  committedVersionMetadata,
  finalPath,
  finalSourceError,
  finalSourceMust,
  historicalVersionBinding,
  projectFinalVersionState,
} from "./version-final.js";

export type { PublicationRefs } from "./publish.js";
export { effectiveVersionBatches, prepareVersionProgress, readVersionHeader } from "./version-progress.js";
export type { VersionBinding, VersionState } from "./version-progress.js";
export {
  confirmVersion,
  evaluateFinalInvocation,
  evaluateFinalVersion,
  finalConfirmationToken,
  prepareFinalConfirmation,
  readFinalAcceptanceSources,
  readFinalConfirmation,
  readMergedGenerationEvidence,
  saveFinalConfirmation,
} from "./version-final.js";
export type {
  ConfirmVersionInput,
  ConfirmedVersionResult,
  FinalAcceptanceSources,
  FinalConfirmation,
  FinalConfirmationRecord,
  FinalConfirmationSource,
  FinalVersionEvaluation,
} from "./version-final.js";
export {
  VersionManagerError,
  layerFileDesignFingerprint,
  listLayerSourcePaths,
  planLayerWorkingState,
  prepareLayerChange,
  prepareLayerSource,
  prepareRetainedLayerSource,
  readLayerChangeIdentity,
  readLayerConfirmations,
  readLayerLifecycleState,
  readLayerOrigin,
  readLayerRound,
  readLayerSemanticObservation,
  readLayerSource,
  readLayerWorkingState,
  readVersionBase,
  readVersionChangeSource,
  versionMetadataLayout,
  withLayerSourceReads,
} from "./version-history.js";
export type {
  LayerAcceptedFile,
  LayerAcceptedSource,
  LayerConfirmationIdentity,
  LayerConfirmedGraph,
  LayerConfirmedSource,
  LayerSemanticObservation,
  LayerSourceRef,
  LayerWorkingCapture,
  LayerWorkingState,
  MigrationPreflight,
  PrepareVersionProgressInput,
  VersionHeader,
  VersionManagerErrorCode,
  VersionMetadataLayout,
  VersionProgressProposal,
} from "./version-history.js";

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

/** Package-internal current business facts, separate from complete state assembly. */
export interface SessionFacts {
  version: Protocol.VersionId | null;
  phase: Protocol.Phase | null;
  counts: Record<Protocol.Layer, { working: number; staged: number; committed: number }>;
  baselineEmpty: boolean;
  pendingOrigins: PendingOriginView[];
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
