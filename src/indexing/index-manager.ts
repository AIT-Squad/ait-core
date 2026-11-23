/**
 * [TDD]-index_manager — chunks-index 的全生命周期管理（重建/查询/读写/版本枚举/统计重算）。
 *
 * 边界（硬约束）：
 * - 不校验索引内容的业务合法性（孤儿/幽灵归 new_model 域）；
 * - legacy IndexManager 不读 specgraph；具名新入口只消费 snapshot 已核验的权威图；
 * - Markdown 边界委托 doc_model 域的纯 parser，本文件只负责读取原字节；
 * - 不做非原子写（落盘经 foundation 的 saveModel 或有限 commitWriteSet）。
 *
 * baseline 与 per-version 索引分文件：
 *   `.meta/chunks-index.yaml` 与 `.meta/chunks-index-<version>.yaml`。
 * save 时 stats 从 chunks 全量重算（调用方不得手工维护）；
 * 版本号比较按数值 (major, minor)，禁止字典序；索引不存内容哈希；
 * 已合入版本（status=merged）的版本索引只读，saveVersionIndex 对其拒绝。
 * 本模块 import 零副作用；一切 IO 只发生在方法调用内。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual, TextDecoder } from "node:util";
import {
  commitWriteSet,
  ensureWithin,
  stripMdExt,
  toPosixRel,
} from "../foundation/io.js";
import type { ProjectRoot } from "../foundation/root.js";
import type * as Foundation from "../foundation/types.js";
import { decodeRecord, dumpModel, loadModel, loadYaml, saveModel } from "../foundation/yaml.js";
import {
  ChunkParseError,
  parseSpecDocument,
  parseText,
  type Chunk,
} from "../doc-model/chunk-parser.js";
import {
  BaselineIndexSchema,
  SpecsBaselineIndexSchema,
  SpecsChangeHistorySchema,
  VersionIndexSchema,
  VersionMetaSchema,
  encodeIndexedHistory,
  encodeIndexedIndex,
  type BaselineChunkEntry,
  type BaselineIndex,
  type Index,
  type Specs,
  type VersionChunkEntry,
  type VersionIndex,
  type VersionIndexStats,
  type VersionMeta,
} from "../doc-model/schemas.js";
import type * as Protocol from "../protocol/types.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";

// ---------------------------------------------------------------------------
// 类型（索引数据模型以 doc-model/schemas 为单一权威，此处仅 re-export）
// ---------------------------------------------------------------------------

export type {
  BaselineChunkEntry,
  BaselineIndex,
  VersionChunkEntry,
  VersionIndex,
  VersionIndexStats,
};

/** 版本索引统计（{total_chunks, by_action, by_state, tasks_summary}）的兼容别名。 */
export type IndexStats = VersionIndexStats;

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

export type IndexErrorCode = "INDEX_UNREADABLE" | "INDEX_READONLY";

/**
 * 索引错误：
 * - INDEX_UNREADABLE：索引文件损坏（YAML 语法/schema 校验失败等），fail closed，拒绝读取；
 * - INDEX_READONLY：试图写已合入版本（status=merged）的版本索引，零写入。
 */
export class IndexError extends Error {
  readonly code: IndexErrorCode;

  constructor(code: IndexErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "IndexError";
    this.code = code;
  }
}

/** 版本索引文件不存在。 */
export class VersionIndexError extends Error {
  readonly code = "VERSION_NOT_FOUND" as const;

  constructor(version: string, file?: string) {
    super(`版本索引不存在: ${version}${file === undefined ? "" : `: ${file}`}`);
    this.name = "VersionIndexError";
  }
}

// ---------------------------------------------------------------------------
// 内部辅助（不导出）
// ---------------------------------------------------------------------------

/** save 时从 chunks 全量重算 stats（4 键；tasks_summary 保留 {}）。 */
function computeStats(chunks: readonly VersionChunkEntry[]): VersionIndexStats {
  const byAction: Record<string, number> = {};
  const byState: Record<string, number> = {};
  for (const chunk of chunks) {
    byAction[chunk.action] = (byAction[chunk.action] ?? 0) + 1;
    byState[chunk.state] = (byState[chunk.state] ?? 0) + 1;
  }
  return {
    total_chunks: chunks.length,
    by_action: byAction,
    by_state: byState,
    tasks_summary: {},
  };
}

/**
 * 重建基线时的摘要取值链（与 Python `build_baseline` 的
 * `chunk.summary or previous_summaries.get(id)` 保持一致）：
 * 解析所得摘要（`""` 按 falsy 处理，等价于 Python 的 `or`）→ 重建前同名 id 的旧摘要 → null。
 * 本域只做**沿用**，绝不从正文/标题派生摘要；`??` 而非 `||` 逐级兜底。
 */
function carriedSummary(
  parsed: string | null,
  previous: string | undefined,
): string | null {
  return (parsed === "" ? null : parsed) ?? previous ?? null;
}

/** 解析 "v<major>.<minor>" 为数值对；非法格式按 (0, 0) 处理（枚举源已限定 v*.yaml）。 */
function parseVersionPair(v: string): [number, number] {
  const m = /^v?(\d+)\.(\d+)$/.exec(v);
  return m === null ? [0, 0] : [Number(m[1]), Number(m[2])];
}

/** 版本号比较：数值 (major, minor) 依次比较，禁止字典序（v2.10 > v2.9）。 */
function compareVersions(a: string, b: string): number {
  const [aMajor, aMinor] = parseVersionPair(a);
  const [bMajor, bMinor] = parseVersionPair(b);
  return aMajor - bMajor || aMinor - bMinor;
}

/** commit_id 的数值序（如 "c12" → 12）；无数字返回 -1。 */
function commitOrdinal(commitId: string | null): number {
  if (commitId === null) return -1;
  const m = /(\d+)(?!.*\d)/.exec(commitId);
  return m === null ? -1 : Number(m[1]);
}

/**
 * 同 id 多条版本记录取最新：committed（commit_id 数值最大）> staged（写入序最后）
 * > working（写入序最后）；matches 非空。
 */
function latestRecord(matches: readonly VersionChunkEntry[]): VersionChunkEntry {
  let best: VersionChunkEntry | null = null;
  for (const c of matches) {
    if (c.state !== "committed") continue;
    if (best === null || commitOrdinal(c.commit_id) > commitOrdinal(best.commit_id)) {
      best = c;
    }
  }
  if (best !== null) return best;
  const staged = matches.filter((c) => c.state === "staged");
  if (staged.length > 0) return staged[staged.length - 1] as VersionChunkEntry;
  const working = matches.filter((c) => c.state === "working");
  if (working.length > 0) return working[working.length - 1] as VersionChunkEntry;
  return matches[matches.length - 1] as VersionChunkEntry;
}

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

/** 包装为 IndexError(INDEX_UNREADABLE)：消息含索引文件路径与（schema 错误时）字段路径。 */
function unreadable(p: string, err: unknown): IndexError {
  return new IndexError(
    "INDEX_UNREADABLE",
    `索引文件损坏，拒绝读取（fail closed）: ${p}: ${errorMessage(err)}`,
    { cause: err },
  );
}

/** 递归收集目录下全部 .md 文件绝对路径；目录不存在返回空。 */
function listMarkdownFiles(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const out: string[] = [];
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listMarkdownFiles(abs));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(abs);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// spec-evolution/1 显式维护入口
// ---------------------------------------------------------------------------

interface BaselineRebuildPlan {
  index: Specs.BaselineIndex;
  writes: Foundation.WriteSet;
}

function resultSuccess<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function resultFailure<T>(
  code: Protocol.ErrorCode,
  error: string,
  options: {
    file?: string;
    field?: string;
    line?: number;
    retryable?: boolean;
    effect?: "none" | "rolled-back" | "partial";
    issueCode?: string;
  } = {},
): Protocol.Result<T> {
  const issue: Protocol.Issue = {
    code: options.issueCode ?? code,
    message: error,
    severity: "block",
    ...(options.file === undefined ? {} : { file: options.file }),
    ...(options.field === undefined ? {} : { field: options.field }),
    ...(options.line === undefined ? {} : { line: options.line }),
  };
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [issue],
      retryable: options.retryable ?? false,
      effect: options.effect ?? "none",
    },
  };
}

function plainDataRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function beforeFor(entry: Specs.StorageEntry): Foundation.Before {
  return entry.state === "loaded"
    ? { state: "loaded", sha256: entry.sha256 }
    : { state: "absent" };
}

function decodeUtf8(
  entry: Extract<Specs.StorageEntry, { state: "loaded" }>,
): Protocol.Result<string> {
  try {
    return resultSuccess(new TextDecoder("utf-8", { fatal: true }).decode(entry.bytes));
  } catch {
    return resultFailure(
      "SOURCE_INVALID",
      `规格正文不是有效 UTF-8: ${entry.path}`,
      { file: entry.path },
    );
  }
}

function parseLegacyBaselineEntry(
  entry: Specs.StorageEntry,
): Protocol.Result<BaselineIndex> {
  if (entry.state === "absent") {
    return resultSuccess({ version: 1, scope: "global", updated: null, chunks: [] });
  }
  const decoded = decodeRecord({ format: "yaml", bytes: entry.bytes });
  if (!decoded.ok) {
    return resultFailure(
      "SOURCE_INVALID",
      `基线索引无法按 legacy-v019 解码: ${entry.path}`,
      { file: entry.path },
    );
  }
  const parsed = BaselineIndexSchema.safeParse(decoded.data.value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return resultFailure(
      "SOURCE_INVALID",
      `基线索引不符合 legacy-v019 schema: ${entry.path}: ${issue?.message ?? "unknown error"}`,
      {
        file: entry.path,
        ...(issue?.path.length ? { field: issue.path.join(".") } : {}),
      },
    );
  }
  return resultSuccess(parsed.data);
}

function asSpecsBaselineIndex(
  value: unknown,
  label: string,
): Protocol.Result<Specs.BaselineIndex> {
  const parsed = SpecsBaselineIndexSchema.safeParse(value);
  if (parsed.success) return resultSuccess(parsed.data);
  const issue = parsed.error.issues[0];
  return resultFailure(
    "SOURCE_INVALID",
    `${label} 不能投影为 BaselineIndex: ${issue?.message ?? "unknown error"}`,
    { field: issue?.path.length ? issue.path.join(".") : label },
  );
}

function baselineIndexEntry(
  snapshot: Specs.MutationSnapshot,
): Protocol.Result<Specs.StorageEntry> {
  const indexPath = snapshot.storage.layout.view.indexPath;
  const matches = snapshot.storage.entries.filter((entry) => entry.path === indexPath);
  if (matches.length !== 1 || matches[0]!.key.role !== "index") {
    return resultFailure(
      "SOURCE_MISSING",
      `完整写前态没有唯一基线索引条目: ${indexPath}`,
      { file: indexPath },
    );
  }
  return resultSuccess(matches[0]!);
}

function planLegacyBaseline(
  before: Specs.MutationSnapshot,
): Protocol.Result<BaselineRebuildPlan> {
  const indexEntry = baselineIndexEntry(before);
  if (!indexEntry.ok) return indexEntry;
  const previous = parseLegacyBaselineEntry(indexEntry.data);
  if (!previous.ok) return previous;

  const roots = before.storage.completeRoots.filter(
    (root) => root.role === "document" && root.version.kind === "baseline",
  );
  if (roots.length !== 1 || roots[0]!.root !== "project-docs/docs") {
    return resultFailure(
      "SOURCE_MISSING",
      "基线重建需要 project-docs/docs 的完整文件枚举",
      { field: "before.storage.completeRoots" },
    );
  }
  const root = roots[0]!;
  const entries = new Map(before.storage.entries.map((entry) => [entry.path, entry]));
  const previousSummaries = new Map<string, string>();
  for (const record of previous.data.chunks) {
    if (record.summary !== null) previousSummaries.set(record.id, record.summary);
  }

  const chunks: BaselineChunkEntry[] = [];
  for (const filePath of [...root.filePaths].sort()) {
    const entry = entries.get(filePath);
    if (
      entry === undefined ||
      entry.state !== "loaded" ||
      entry.key.role !== "document" ||
      entry.key.version?.kind !== "baseline" ||
      entry.key.file === null
    ) {
      return resultFailure(
        "SOURCE_MISSING",
        `完整目录条目没有对应正文原字节: ${filePath}`,
        { file: filePath },
      );
    }
    const file = entry.key.file;
    const text = decodeUtf8(entry);
    if (!text.ok) return text;
    let parsed: ReturnType<typeof parseText>;
    try {
      parsed = parseText(text.data, file);
    } catch (error) {
      if (error instanceof ChunkParseError) {
        return resultFailure("SOURCE_INVALID", error.message, {
          file: error.file,
          line: error.line,
          issueCode: error.code,
        });
      }
      throw error;
    }
    for (const chunk of parsed.chunks) {
      chunks.push({
        id: chunk.id,
        file: stripMdExt(parsed.file),
        heading: chunk.heading,
        level: chunk.level,
        summary: carriedSummary(chunk.summary, previousSummaries.get(chunk.id)),
        metadata: {},
      });
    }
  }
  chunks.sort((left, right) =>
    left.id < right.id
      ? -1
      : left.id > right.id
        ? 1
        : left.file < right.file
          ? -1
          : left.file > right.file
            ? 1
            : 0
  );

  if (indexEntry.data.state === "loaded" && isDeepStrictEqual(chunks, previous.data.chunks)) {
    const compatible = asSpecsBaselineIndex(previous.data, "legacy 基线索引");
    if (!compatible.ok) return compatible;
    return resultSuccess({
      index: compatible.data,
      writes: { scope: { root: before.semantic.project.cwd }, changes: [] },
    });
  }

  const candidate = BaselineIndexSchema.safeParse({
    version: previous.data.version,
    scope: "global",
    updated: new Date().toISOString(),
    chunks,
  });
  if (!candidate.success) {
    const issue = candidate.error.issues[0];
    return resultFailure(
      "SOURCE_INVALID",
      `重建后的 legacy 基线索引无效: ${issue?.message ?? "unknown error"}`,
      { field: issue?.path.length ? issue.path.join(".") : "index" },
    );
  }
  const compatible = asSpecsBaselineIndex(candidate.data, "重建后的 legacy 基线索引");
  if (!compatible.ok) return compatible;
  return resultSuccess({
    index: compatible.data,
    writes: {
      scope: { root: before.semantic.project.cwd },
      changes: [{
        path: indexEntry.data.path,
        before: beforeFor(indexEntry.data),
        action: "write",
        bytes: new Uint8Array(Buffer.from(dumpModel(candidate.data), "utf8")),
      }],
    },
  });
}

/**
 * 新索引不再保存 Markdown heading level；具名 API 的兼容返回仍要求旧 BaselineIndex
 * 形状。能由既有 legacy parser 无歧义取得时沿用实际层级，否则使用最小合法层级；
 * 持久化的新索引始终由 schemas.ts 的 canonical codec 唯一生成，不使用此适配值。
 */
function compatibilityHeadingLevel(chunk: Pick<Specs.Chunk, "id" | "file" | "content" | "title">): number {
  try {
    const parsed = parseText(chunk.content, chunk.file).chunks.find(
      (candidate) => candidate.id === chunk.id && candidate.heading === chunk.title,
    );
    if (parsed !== undefined && parsed.level > 0) return parsed.level;
  } catch {
    // The lossless new parser accepts more Markdown fence forms than legacy parseText.
  }
  return 1;
}

function adaptNewBaselineIndex(
  snapshot: Specs.Snapshot,
): Protocol.Result<Specs.BaselineIndex> {
  const chunks: Specs.BaselineRecord[] = snapshot.chunks.map((chunk) => ({
    id: chunk.id,
    file: stripMdExt(chunk.file),
    heading: chunk.title,
    level: compatibilityHeadingLevel(chunk),
    summary: chunk.summary,
    metadata: {},
  }));
  chunks.sort((left, right) =>
    left.id < right.id
      ? -1
      : left.id > right.id
        ? 1
        : left.file < right.file
          ? -1
          : left.file > right.file
            ? 1
            : 0
  );
  return asSpecsBaselineIndex(
    { version: 1, scope: "global", updated: null, chunks },
    "spec-evolution/1 基线索引",
  );
}

function planNewBaseline(
  before: Specs.MutationSnapshot,
): Protocol.Result<BaselineRebuildPlan> {
  const entry = baselineIndexEntry(before);
  if (!entry.ok) return entry;
  const { documents, chunks, projection } = before.semantic;
  const ranges = new Map(documents.flatMap((document) => document.chunks.map((range) => [range.id, range] as const)));
  const rows: Index["chunks"] = [];
  for (const { id, file, title, summary, startLine } of chunks) {
    const range = ranges.get(id);
    if (range === undefined) return resultFailure("SOURCE_MISSING", "基线索引没有已核对的块范围: " + id, { file });
    rows.push({ id, file, title, summary, startLine, range });
  }
  const bytes = encodeIndexedIndex({ documents: documents.map(({ file, sha256 }) => ({ file, sha256 })), chunks: rows }, projection);
  if (!bytes.ok) return bytes;
  const index = adaptNewBaselineIndex(before.semantic);
  if (!index.ok) return index;
  const previous = entry.data;
  const changes: Foundation.Write[] = previous.state === "loaded" && Buffer.from(previous.bytes).equals(bytes.data) ? []
    : [{ path: previous.path, before: beforeFor(previous), action: "write", bytes: bytes.data }];
  return resultSuccess({ index: index.data, writes: { scope: { root: before.semantic.project.cwd }, changes } });
}

function planBaselineRebuild(
  before: Specs.MutationSnapshot,
): Protocol.Result<BaselineRebuildPlan> {
  if (before.semantic.version.kind !== "baseline") {
    return resultFailure("SOURCE_INVALID", "基线重建读取到了非 baseline 视图");
  }
  return before.semantic.profile === "spec-evolution/1"
    ? planNewBaseline(before)
    : planLegacyBaseline(before);
}

/**
 * 显式重建当前基线索引。snapshot 只提供本次读取事实；纯计算完成后，
 * 通过 foundation 提交唯一索引目标的有限写集。无变化时保持原索引字节。
 * legacy IndexManager 类继续提供原同步兼容接口，不改写已合入版本索引。
 */
export async function rebuildBaseline(input: {
  project: Protocol.ProjectContext;
}): Protocol.AsyncResult<{ index: Specs.BaselineIndex }> {
  try {
    const record = plainDataRecord(input);
    if (
      record === null ||
      !Object.hasOwn(record, "project") ||
      Object.keys(record).some((key) => key !== "project")
    ) {
      return resultFailure(
        "USAGE_ERROR",
        "rebuildBaseline input 只能包含必填 project",
        { field: "input" },
      );
    }
    const before = await readMutationSnapshot({
      project: record.project as Protocol.ProjectContext,
      version: { kind: "baseline" },
    });
    if (!before.ok) return before;
    const planned = planBaselineRebuild(before.data);
    if (!planned.ok) return planned;
    const committed = await commitWriteSet({ writeSet: planned.data.writes });
    if (!committed.ok) return committed;
    return resultSuccess({ index: planned.data.index });
  } catch (error) {
    if (error instanceof ChunkParseError) {
      return resultFailure("SOURCE_INVALID", error.message, {
        file: error.file,
        line: error.line,
        issueCode: error.code,
      });
    }
    return resultFailure(
      "INTERNAL_ERROR",
      `rebuildBaseline 发生未预期错误: ${errorMessage(error)}`,
    );
  }
}

/** Effective index of the selected current-format version, captured without opening its Markdown. */
export async function readEffectiveIndex(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  expectedMutationRevision?: Specs.MutationRevision;
}): Protocol.AsyncResult<{ index: Index; revision: Specs.SemanticRevision }> {
  const selected = await readMutationSnapshot({ ...input, scope: { files: [], ids: [] } });
  return selected.ok ? resultSuccess({ index: selected.data.index, revision: selected.data.revision }) : selected;
}

function readCurrentActionHistory(file: string, meta: VersionMeta): Specs.ChangeHistory | null {
  const lifecycle = meta.lifecycle!;
  const referenced = new Set([...lifecycle.committedBatchIds, ...lifecycle.invalidatedBatchIds]);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (isEnoent(error) && referenced.size === 0) return null;
    throw unreadable(file, error);
  }
  const record = decodeRecord({ format: "json", bytes });
  const value = record.ok ? plainDataRecord(record.data.value) : null;
  const parsed = SpecsChangeHistorySchema.safeParse(value?.history);
  if (value?.schema !== "ait-spec-history/1" || Object.keys(value).length !== 2 || !parsed.success) {
    throw unreadable(file, "版本动作历史不符合 ait-spec-history/1");
  }
  const canonical = encodeIndexedHistory(parsed.data);
  if (!canonical.ok || !bytes.equals(canonical.data)) {
    throw unreadable(file, canonical.ok ? "版本动作历史未按规范编码" : canonical.error);
  }
  const available = new Set(parsed.data.batches.map(({ id }) => id));
  for (const id of referenced) if (!available.has(id)) {
    throw unreadable(file, "版本元数据引用缺失的历史批次: " + id);
  }
  return parsed.data;
}

function changeChunkHeading(version: string, file: string, id: string, content: string):
  { heading: string; level: number; summary: string | null } {
  const parsed = parseSpecDocument({ file, version: { kind: "version", id: version }, content });
  if (!parsed.ok) throw new Error(parsed.error);
  const chunk = parsed.data.chunks.find((candidate) => candidate.id === id);
  if (chunk === undefined) throw new Error("历史动作正文不包含已登记的块: " + id);
  const level = compatibilityHeadingLevel({ ...chunk, file: chunk.source.file });
  return { heading: chunk.title, level, summary: chunk.summary };
}

function currentActionRows(meta: VersionMeta, history: Specs.ChangeHistory | null): VersionIndex {
  const committed = new Set(meta.lifecycle!.committedBatchIds);
  const stateById = new Map<string, VersionChunkEntry>();
  const chunks: VersionChunkEntry[] = [];
  for (const batch of history?.batches ?? []) {
    for (const decision of batch.changes.decisions) {
      if (decision.action === "keep") continue;
      const hasBody = decision.action === "add" || decision.action === "modify";
      const file = decision.action === "add" ? decision.placement.file
        : decision.action === "modify" ? decision.placement?.file ?? decision.before.file : decision.before.file;
      const body = hasBody ? changeChunkHeading(meta.version, file, decision.id, decision.content) : undefined;
      const previous = stateById.get(decision.id);
      const entry: VersionChunkEntry = { id: decision.id, file: hasBody ? stripMdExt(file) : null,
        heading: body?.heading ?? null, level: body?.level ?? null,
        summary: hasBody ? body?.summary ?? previous?.summary ?? null : null,
        action: decision.action, state: committed.has(batch.id) ? "committed" : "working",
        commit_id: committed.has(batch.id) ? batch.id : null, overrides: null, amends: null, insert_after: null,
        base_hash: decision.action === "add" ? null : decision.before.range.sha256, source_req: null,
        discussion_usage: null, metadata: { change_batch: batch.id } };
      chunks.push(entry);
      stateById.set(decision.id, entry);
    }
  }
  return { version: 1, scope: "version", version_name: meta.version, based_on_hash: null,
    status: meta.phase === "merged" || meta.merged_at !== null ? "merged" : "developing",
    chunks, commits: [], stats: computeStats(chunks) };
}

// ---------------------------------------------------------------------------
// IndexManager
// ---------------------------------------------------------------------------

const legacyIndexRebuildPreflightFailures = new WeakSet<Error>();

/** 包内直属适配器专用；init/merge 的嵌套重建不能据此宣称整体 none。 */
export function isLegacyIndexRebuildPreflightFailure(error: unknown): error is Error {
  return error instanceof Error && legacyIndexRebuildPreflightFailures.has(error);
}

function legacyIndexRebuildPreflight<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof Error && !("details" in error && error.details !== undefined)) {
      legacyIndexRebuildPreflightFailures.add(error);
    }
    throw error;
  }
}

export class IndexManager {
  private readonly root: ProjectRoot;

  constructor(root: ProjectRoot) {
    this.root = root;
  }

  /**
   * 从 docs/ 全量重建基线索引并原子写 `.meta/chunks-index.yaml`。
   *
   * 摘要沿用顺序（硬约束）：先读**重建前**的 `.meta/chunks-index.yaml` 取 id→summary 映射，
   * 再逐 chunk 用 `carriedSummary` 兜底——既有摘要不得因重建而丢失或改写；
   * 本方法不调用任何首行/标题截断逻辑，`chunk.summary` 直接取自解析器。
   * 索引不存内容哈希。
   */
  rebuildBaseline(): BaselineIndex {
    const index = legacyIndexRebuildPreflight(() => {
    const previous = this.previousSummaries();
    const scanned = this.scanDocsChunks();
    const chunks: BaselineChunkEntry[] = scanned.map(({ file, chunk }) => ({
      id: chunk.id,
      file: stripMdExt(file),
      heading: chunk.heading,
      level: chunk.level,
      summary: carriedSummary(chunk.summary, previous.get(chunk.id)),
      metadata: {},
    }));
    chunks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const index: BaselineIndex = {
      version: 1,
      scope: "global",
      updated: new Date().toISOString(),
      chunks,
    };
    return index;
    });
    saveModel(this.indexPath(), index);
    return index;
  }

  /** 按 chunkId 精确匹配 baseline 记录；不存在返回 null。 */
  queryBaseline(chunkId: string): BaselineChunkEntry | null {
    return this.loadBaseline().chunks.find((r) => r.id === chunkId) ?? null;
  }

  /**
   * 按 chunkId 精确匹配版本记录；同 id 多条时取最新
   * （committed 中 commit_id 数值最大 > staged > working）；不存在返回 null。
   */
  queryVersion(version: string, chunkId: string): VersionChunkEntry | null {
    const matches = this.allVersionRecords(version, chunkId);
    if (matches.length === 0) return null;
    const last = matches[matches.length - 1]!;
    return typeof last.metadata.change_batch === "string" && /^chg-[0-9a-f]{64}$/.test(last.metadata.change_batch)
      ? last : latestRecord(matches);
  }

  /** 按写入序返回版本索引中全部同名记录。 */
  allVersionRecords(version: string, chunkId: string): VersionChunkEntry[] {
    return this.loadVersionIndex(version).chunks.filter((r) => r.id === chunkId);
  }

  /** 加载基线索引；文件不存在返回空索引（chunks: []），损坏抛 IndexError(INDEX_UNREADABLE)。 */
  loadBaseline(): BaselineIndex {
    const p = this.indexPath();
    try {
      return loadModel(p, BaselineIndexSchema);
    } catch (err) {
      if (isEnoent(err)) {
        return { version: 1, scope: "global", updated: null, chunks: [] };
      }
      throw unreadable(p, err);
    }
  }

  /** Load only this version's actions. Current-format inherited rows are effective index facts. */
  loadVersionIndex(version: string): VersionIndex {
    const p = this.indexPath(version);
    const meta = this.readCurrentMetadata(version);
    if (meta !== null) {
      const historyPath = ensureWithin(this.root.root, path.join(this.root.meta, "spec-history", version + ".json"));
      const history = readCurrentActionHistory(historyPath, meta);
      try {
        return currentActionRows(meta, history);
      } catch (error) {
        throw unreadable(historyPath, error);
      }
    }
    try {
      return loadModel(p, VersionIndexSchema);
    } catch (err) {
      if (isEnoent(err)) {
        throw new VersionIndexError(version, p);
      }
      throw unreadable(p, err);
    }
  }

  /**
   * 保存版本索引：磁盘上已存在且 status=merged 的索引拒绝写（INDEX_READONLY，零写入）；
   * 否则 computeStats 覆盖 index.stats 后原子写。
   */
  saveVersionIndex(index: VersionIndex): void {
    const p = this.indexPath(index.version_name);
    if (this.readCurrentMetadata(index.version_name) !== null) {
      throw new IndexError("INDEX_READONLY", "当前版本动作由已受理历史生成，索引由规格存储维护: " + p);
    }
    let onDisk: VersionIndex | null = null;
    try {
      onDisk = loadModel(p, VersionIndexSchema);
    } catch (err) {
      if (!isEnoent(err)) throw unreadable(p, err);
    }
    if (onDisk !== null && onDisk.status === "merged") {
      throw new IndexError(
        "INDEX_READONLY",
        `版本 ${index.version_name} 已合入，版本索引只读: ${p}`,
      );
    }
    index.stats = computeStats(index.chunks);
    saveModel(p, index);
  }

  /** 枚举 `.meta/versions/v*.yaml` 的版本号，按数值 (major, minor) 排序。 */
  listVersions(): string[] {
    const dir = path.join(this.root.meta, "versions");
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
    return names
      .filter((n) => n.startsWith("v") && n.endsWith(".yaml"))
      .map((n) => n.slice(0, n.length - ".yaml".length))
      .sort(compareVersions);
  }

  // -------------------------------------------------------------------------
  // 内部辅助（不导出）
  // -------------------------------------------------------------------------

  private readCurrentMetadata(version: string): VersionMeta | null {
    if (!/^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(version)) return null;
    const file = ensureWithin(this.root.root, path.join(this.root.meta, "versions", version + ".yaml"));
    try {
      const raw = plainDataRecord(loadYaml(file));
      if (raw === null || (raw.projection === undefined && raw.storage_format === undefined && raw.lifecycle === undefined)) return null;
      const meta = VersionMetaSchema.parse(raw);
      if (meta.version !== version) throw new Error("版本元数据与文件名不一致: " + version);
      if (meta.lifecycle === undefined) throw new Error("当前版本缺少生命周期身份: " + version);
      return meta;
    } catch (error) {
      if (isEnoent(error)) return null;
      throw unreadable(file, error);
    }
  }

  /** 索引文件绝对路径；version 缺省为 baseline，派生路径经越界守卫。 */
  private indexPath(version?: string): string {
    const name =
      version === undefined
        ? "chunks-index.yaml"
        : `chunks-index-${version}.yaml`;
    return ensureWithin(this.root.root, path.join(this.root.meta, name));
  }

  /**
   * 读**重建前**的基线索引，取「非 null 摘要」的 id→summary 映射。
   * 文件不存在返回空映射（合法，非错误）；文件损坏经 `loadBaseline` 抛
   * IndexError(INDEX_UNREADABLE)，fail closed 不静默降级为空映射——
   * 否则一次读损坏就会把全部历史摘要清空。
   */
  private previousSummaries(): Map<string, string> {
    const previous = new Map<string, string>();
    for (const entry of this.loadBaseline().chunks) {
      if (entry.summary !== null) {
        previous.set(entry.id, entry.summary);
      }
    }
    return previous;
  }

  /**
   * 遍历 docs/{prd,fsd,tdd}，由本模块读取原字节后交给纯 parseText，
   * 返回 (file, chunk) 对。
   * 解析错误（ChunkParseError，含文件与行号）直接上抛，不跳过。
   */
  private scanDocsChunks(): { file: string; chunk: Chunk }[] {
    const out: { file: string; chunk: Chunk }[] = [];
    for (const layer of ["prd", "fsd", "tdd"]) {
      const dir = path.join(this.root.docs, layer);
      for (const abs of listMarkdownFiles(dir)) {
        const file = toPosixRel(this.root.docs, abs);
        const parsed = parseText(fs.readFileSync(abs, "utf8"), file);
        for (const chunk of parsed.chunks) {
          out.push({ file: parsed.file, chunk });
        }
      }
    }
    return out;
  }
}
