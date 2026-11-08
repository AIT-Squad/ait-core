/**
 * [TDD]-graph_model — SpecGraph 权威存储、从索引重建节点并保留显式边、
 * baseline∪version 组合视图（chunk_id 身份空间坍缩）、合入时版本图并入基线图。
 *
 * 图文件形态与 Python `specgraph.py` 一致：specs 为按 uri 排序的数组，
 * 节点 {uri,title,type,version,chunk_id,file,metadata}，边 {src,dst,rel,weight,metadata}，
 * 边端点为 uri。关系不从命名或文档结构推断：sync 只重建节点、保留显式边
 * （metadata.source ∈ {manual, new-model-cli, fsd-declaration}）；一切新边只经 addEdge 出生。
 * 组合视图是派生物随取随算，不持久化；视图节点的 heading/summary/target_file 在构建
 * 视图时从索引与文档取得，不写入图文件。已合入版本的版本图只读。
 * 本文件不做关系合法性判定（归 new_model 域）。
 */

import * as fs from "node:fs";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { ZodError } from "zod";
import { parse as parseYaml } from "yaml";
import type { ProjectRoot } from "../foundation/root.js";
import { loadYaml, saveModel, dumpModel, YamlIoError } from "../foundation/yaml.js";
import { ensureWithin, readBytes, withVerifiedOperation } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import type * as Protocol from "../protocol/types.js";
import { readConfiguration } from "../foundation/config.js";
import { parseFile, type ParsedFile } from "../doc-model/chunk-parser.js";
import { IndexManager } from "../indexing/index-manager.js";
import { executeMutation, prepareMutation } from "../transactions/mutations.js";
import { readMutationSnapshot, readSpecSnapshot } from "./snapshot.js";
import {
  BaselineIndexSchema,
  SpecGraphSchema,
  SpecsStoredGraphSchema,
  VersionIndexSchema,
  VersionMetaSchema,
  hashMutation,
  hashSnapshot,
  hashStorage,
  materializeSpecStorage,
  type SpecGraph,
  type Spec,
  type Edge as GraphEdge,
  type Specs,
} from "../doc-model/schemas.js";

// ─────────────────────────────────────────────────────────────
// 类型
// ─────────────────────────────────────────────────────────────

export type SpecType = "prd" | "fsd" | "tdd" | "other";

/** 四类关系（new_model 域建边原语使用）。 */
export type EdgeRel = "derives" | "decomposes" | "details" | "depends_on";

/** 组合视图节点：身份为 chunk_id；version/file/uri 取自胜出一侧。 */
export interface ViewNode {
  chunk_id: string;
  type: SpecType;
  version: string;
  file: string;
  title: string;
  uri: string;
  heading: string;
  summary: string | null;
  target_file?: string;
}

/** 组合视图边：端点已坍缩到 chunk_id。 */
export interface ViewEdge {
  src: string;
  dst: string;
  rel: string;
  metadata: Record<string, unknown>;
}

/** 兼容别名：视图消费方（validator/queries 等）沿用的名字。 */
export type SpecNode = ViewNode;
export type Edge = ViewEdge;

export type SpecGraphErrorCode =
  | "MISSING_ENDPOINT"
  | "DUPLICATE_EDGE"
  | "GRAPH_UNREADABLE";

export class SpecGraphError extends Error {
  readonly code: SpecGraphErrorCode;

  constructor(code: SpecGraphErrorCode, message: string) {
    super(message);
    this.name = "SpecGraphError";
    this.code = code;
  }
}

const BASELINE = "baseline";
const DECLARATION_OVERRIDES = "fsd_declaration_overrides";

/**
 * 显式来源集合：这些 metadata.source 的边跨 sync 存活（与 Python `_preserve_explicit_edges`
 * 白名单一致）。fsd-declaration 边由 new_model 域的 FSD create 流程建立，sync 只保留重建。
 */
const EXPLICIT_SOURCES: ReadonlySet<string> = new Set([
  "manual",
  "new-model-cli",
  "fsd-declaration",
]);

// ─────────────────────────────────────────────────────────────
// 导出工具函数（与 Python specgraph.py 一致）
// ─────────────────────────────────────────────────────────────

/** 节点类型：file 首段（prd/fsd/tdd）优先，否则按 id 前缀，否则 other。 */
export function specType(chunkId: string, file?: string): SpecType {
  if (file) {
    const first = (file.split("/", 1)[0] ?? "").toLowerCase();
    if (first === "prd" || first === "fsd" || first === "tdd") {
      return first;
    }
  }
  if (chunkId.startsWith("[PRD]-")) return "prd";
  if (chunkId.startsWith("[FSD]-")) return "fsd";
  if (chunkId.startsWith("[TDD]-")) return "tdd";
  return "other";
}

/** 节点 uri：spec:<type>:<version>:<chunk_id>。 */
export function makeUri(chunkId: string, version: string, file?: string): string {
  return `spec:${specType(chunkId, file)}:${version}:${chunkId}`;
}

/** 从 TDD chunk 内容提取 ```yaml target_file 声明（供视图节点携带，validator 消费）。 */
export function extractTargetFile(content: string): string | undefined {
  const m = /```yaml\s*\ntarget_file:\s*([^ \t\r\n]+)/.exec(content);
  return m?.[1];
}

// ─────────────────────────────────────────────────────────────
// 内部辅助（不导出）
// ─────────────────────────────────────────────────────────────

function emptyGraph(): SpecGraph {
  return { version: 1, updated: null, specs: [], edges: [] };
}

function isEnoent(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

/** uri 解析为 chunk_id（spec:<type>:<version>:<chunk_id>，chunk_id 可含 ":"）；非法返回 null。 */
function parseUri(uri: string): { version: string; chunkId: string } | null {
  const parts = uri.split(":");
  if (parts.length < 4 || parts[0] !== "spec") return null;
  return { version: parts[2] as string, chunkId: parts.slice(3).join(":") };
}

/** 稳定序列化（对象键排序，数组保序），用于语义等同比较。 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 同 src/dst/rel 合并（更新 weight、合并 metadata），否则追加。 */
function mergeEdge(edges: GraphEdge[], edge: GraphEdge): void {
  const existing = edges.find(
    (e) => e.src === edge.src && e.dst === edge.dst && e.rel === edge.rel,
  );
  if (existing !== undefined) {
    existing.weight = edge.weight;
    existing.metadata = { ...existing.metadata, ...edge.metadata };
    return;
  }
  edges.push({ ...edge, metadata: { ...edge.metadata } });
}

/** 读图：不存在返回空图；YAML 或 schema 失败抛 GRAPH_UNREADABLE（含路径与首个 issue 字段路径）。 */
function readGraph(file: string): SpecGraph {
  if (!fs.existsSync(file)) {
    return emptyGraph();
  }
  let raw: unknown;
  try {
    raw = loadYaml(file);
  } catch (err) {
    if (isEnoent(err)) return emptyGraph();
    if (err instanceof YamlIoError) {
      throw new SpecGraphError("GRAPH_UNREADABLE", `图文件不可读（${file}）：${err.message}`);
    }
    throw err;
  }
  return validateGraph(file, raw ?? {});
}

/** 读写共用 schema 归一与校验，失败时保留文件及字段定位。 */
function validateGraph(file: string, value: unknown): SpecGraph {
  try {
    return SpecGraphSchema.parse(value);
  } catch (err) {
    if (err instanceof ZodError) {
      const first = err.issues[0];
      const issuePath = first && first.path.length > 0 ? first.path.join(".") : "(root)";
      throw new SpecGraphError(
        "GRAPH_UNREADABLE",
        `图文件 schema 校验失败（${file}）于 ${issuePath}：${first?.message ?? err.message}`,
      );
    }
    throw err;
  }
}

/**
 * 写图：specs 按 uri 排序；磁盘现有文件的 specs 与 edges 语义等同于待写内容时不写盘
 * （updated 不滚动）；否则置 updated 为当前 ISO 时间后原子写。返回落盘形态的图。
 */
function writeGraph(file: string, graph: SpecGraph): SpecGraph {
  const normalized = validateGraph(file, graph);
  const specs = [...normalized.specs].sort((a, b) => compareStr(a.uri, b.uri));
  const edges = normalized.edges;
  if (fs.existsSync(file)) {
    let existing: SpecGraph | null = null;
    try {
      existing = readGraph(file);
    } catch {
      existing = null; // 现有文件损坏：视为不同，覆盖写
    }
    if (
      existing !== null &&
      canonical(existing.specs) === canonical(specs) &&
      canonical(existing.edges) === canonical(edges)
    ) {
      return { version: existing.version, updated: existing.updated, specs, edges };
    }
  }
  const out: SpecGraph = {
    version: normalized.version,
    updated: new Date().toISOString(),
    specs,
    edges,
  };
  saveModel(file, out);
  return out;
}

/** 旧图中 metadata.source 属显式来源集合的边并入新图（同 src/dst/rel 合并）。 */
function preserveExplicitEdges(prev: SpecGraph, cur: SpecGraph): void {
  for (const edge of prev.edges) {
    const source = edge.metadata["source"];
    if (typeof source !== "string" || !EXPLICIT_SOURCES.has(source)) continue;
    mergeEdge(cur.edges, edge);
  }
}

/** sync 保留同 chunk 的声明键标记；索引显式携带新值时优先使用索引值。 */
function preserveDeclarationOverrides(prev: SpecGraph, cur: SpecGraph): void {
  const previous = new Map(prev.specs.map((spec) => [spec.chunk_id, spec]));
  for (const spec of cur.specs) {
    if (Object.hasOwn(spec.metadata, DECLARATION_OVERRIDES)) continue;
    const old = previous.get(spec.chunk_id);
    if (old !== undefined && Object.hasOwn(old.metadata, DECLARATION_OVERRIDES)) {
      spec.metadata[DECLARATION_OVERRIDES] = old.metadata[DECLARATION_OVERRIDES];
    }
  }
}

/** 基线元数据不携带版本生命周期字段；其余自定义字段保留。 */
function baselineMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const baseline: Record<string, unknown> = { ...metadata, source: BASELINE };
  delete baseline["state"];
  delete baseline["action"];
  delete baseline["commit_id"];
  delete baseline[DECLARATION_OVERRIDES];
  return baseline;
}

/** 版本图中出现的 FSD 根（旧格式 owned-scope）。 */
function ownedRootsOf(vgraph: SpecGraph): Set<string> {
  const roots = new Set<string>();
  for (const spec of vgraph.specs) {
    if (spec.type === "fsd" && !spec.chunk_id.includes(":")) {
      roots.add(spec.chunk_id);
    }
  }
  return roots;
}

/** baseline 侧 depends_on 边是否落在 owned-scope 内（src 为被版本接管的 FSD 根的 split）。 */
function isOwnedScopeDependsOn(srcChunk: string, rel: string, ownedRoots: ReadonlySet<string>): boolean {
  if (rel !== "depends_on" || !srcChunk.includes(":")) return false;
  return ownedRoots.has(srcChunk.split(":", 1)[0] as string);
}

/** 新格式按文件启用键级所有权；无标记的文件沿用旧 ownedRoots 语义。 */
function baselineEdgeOverrides(
  baseline: SpecGraph,
  vgraph: SpecGraph,
): (edge: GraphEdge, src: string, dst: string) => boolean {
  const ownedRoots = ownedRootsOf(vgraph);
  const nodes = new Map([...baseline.specs, ...vgraph.specs].map((spec) => [spec.chunk_id, spec]));
  const versionNodes = new Map(vgraph.specs.map((spec) => [spec.chunk_id, spec]));
  const markedFiles = new Set(
    vgraph.specs
      .filter((spec) => spec.type === "fsd" && Object.hasOwn(spec.metadata, DECLARATION_OVERRIDES))
      .map((spec) => spec.file),
  );
  return (edge, src, dst) => {
    const ownerId = edge.rel === "derives" ? dst : src;
    const owner = nodes.get(ownerId);
    if (owner?.type === "fsd" && markedFiles.has(owner.file)) {
      if (
        edge.metadata["source"] !== "fsd-declaration" ||
        !ownerId.includes(":") ||
        (edge.rel !== "derives" && edge.rel !== "depends_on")
      ) return false;
      const marker = versionNodes.get(ownerId)?.metadata[DECLARATION_OVERRIDES];
      return marker !== null && typeof marker === "object" &&
        (marker as Record<string, unknown>)[edge.rel] === true;
    }
    return isOwnedScopeDependsOn(src, edge.rel, ownedRoots);
  };
}

interface VersionIndexLike {
  status: string;
  chunks: ReadonlyArray<{
    id: string;
    file: string | null;
    heading: string | null;
    action: string;
    state: string;
    commit_id: string | null;
    overrides: string | null;
    summary: string | null;
    metadata: Record<string, unknown>;
  }>;
}

/** 加载版本索引；索引文件不存在时按空的开发中索引处理（与 Python 一致）。 */
function loadVersionIndexOrEmpty(indexes: IndexManager, version: string): VersionIndexLike {
  try {
    return indexes.loadVersionIndex(version) as VersionIndexLike;
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === "VERSION_NOT_FOUND") {
      return { status: "developing", chunks: [] };
    }
    throw err;
  }
}

/** 边端点 uri → chunk_id：先查已知节点，兜底解析 uri；非法 uri 返回 null。 */
function chunkOfUri(uri: string, known: ReadonlyMap<string, string>): string | null {
  const hit = known.get(uri);
  if (hit !== undefined) return hit;
  return parseUri(uri)?.chunkId ?? null;
}

function uriToChunkMap(...graphs: SpecGraph[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const g of graphs) {
    for (const spec of g.specs) map.set(spec.uri, spec.chunk_id);
  }
  return map;
}



// ─────────────────────────────────────────────────────────────
// SpecGraphStore
// ─────────────────────────────────────────────────────────────

export class SpecGraphStore {
  private readonly root: ProjectRoot;

  constructor(root: ProjectRoot) {
    this.root = root;
  }

  /** 图文件路径：baseline → .meta/specgraph.yaml；版本 → .meta/specgraph-<version>.yaml。 */
  private graphPath(version: string): string {
    const name = version === BASELINE ? "specgraph.yaml" : `specgraph-${version}.yaml`;
    return ensureWithin(this.root.root, path.join(this.root.meta, name));
  }

  /** 加载图：文件不存在返回空图；损坏抛 GRAPH_UNREADABLE。 */
  load(version: string = BASELINE): SpecGraph {
    return readGraph(this.graphPath(version));
  }

  /** 候选图经校验后原子保存；语义不变时不写盘。 */
  save(version: string, graph: SpecGraph): void {
    writeGraph(this.graphPath(version), graph);
  }

  /**
   * 从索引重建节点并保留显式边与版本声明键标记。
   * baseline 图 + 每个未合入版本的版本图。
   * 不生成任何树边、不读文档内容推断关系；已合入版本不读不写。返回 baseline 图。
   */
  sync(): SpecGraph {
    const indexes = new IndexManager(this.root);

    // baseline
    const basePath = this.graphPath(BASELINE);
    const prevBase = readGraph(basePath);
    const base = emptyGraph();
    const baselineIndex = indexes.loadBaseline();
    for (const entry of baselineIndex.chunks) {
      base.specs.push({
        uri: makeUri(entry.id, BASELINE, entry.file),
        title: entry.heading,
        type: specType(entry.id, entry.file),
        version: BASELINE,
        chunk_id: entry.id,
        file: entry.file,
        metadata: baselineMetadata(entry.metadata),
      });
    }

    // 只保留显式来源的边（manual/new-model-cli/fsd-declaration）。
    // sync 绝不从文档内容推断/建立 fsd-declaration 边——它们由 new_model 域的
    // FSD create 流程建立与对账（Python 同构：sync 只保留，不创建）。
    preserveExplicitEdges(prevBase, base);

    const written = writeGraph(basePath, base);

    // 版本
    for (const version of indexes.listVersions()) {
      const vindex = loadVersionIndexOrEmpty(indexes, version);
      if (vindex.status === "merged") continue; // 已合入：不读不写
      this.syncVersionGraph(version, vindex);
    }

    return written;
  }

  /** 仅从真实版本索引同步指定版本图；已合入版本返回原图，不写基线或其它版本。 */
  syncVersion(version: string): SpecGraph {
    const vindex = new IndexManager(this.root).loadVersionIndex(version);
    if (vindex.status === "merged") return this.load(version);
    return this.syncVersionGraph(version, vindex);
  }

  /** 全图同步与版本专用同步共用节点重建、声明标记和显式边保留逻辑。 */
  private syncVersionGraph(version: string, vindex: VersionIndexLike): SpecGraph {
    const vPath = this.graphPath(version);
    const prev = readGraph(vPath);
    const vg = emptyGraph();
    for (const entry of vindex.chunks) {
      const file = entry.file ?? "";
      vg.specs.push({
        uri: makeUri(entry.id, version, file),
        title: entry.heading ?? "",
        type: specType(entry.id, file),
        version,
        chunk_id: entry.id,
        file,
        metadata: {
          source: "version",
          state: entry.state,
          action: entry.action,
          commit_id: entry.commit_id,
          ...entry.metadata,
        },
      });
    }
    preserveDeclarationOverrides(prev, vg);
    preserveExplicitEdges(prev, vg);
    return writeGraph(vPath, vg);
  }

  /**
   * 底层建边原语（仅供 new_model 域）：写版本图。端点（chunk_id）须在 baseline∪version
   * 节点中存在（MISSING_ENDPOINT，零写入）；同 src/dst/rel 已存在报 DUPLICATE_EDGE（零写入）；
   * 端点在版本图缺节点时从 baseline 节点物化为版本节点；边写为
   * {src:uri, dst:uri, rel, weight:1.0, metadata:{source}}。
   */
  addEdge(version: string, src: string, dst: string, rel: EdgeRel, source: string): void {
    const file = this.graphPath(version);
    const baseline = this.load();
    const vgraph = version === BASELINE ? baseline : readGraph(file);

    const findNode = (graph: SpecGraph, chunkId: string): Spec | undefined =>
      graph.specs.find((s) => s.chunk_id === chunkId);

    for (const endpoint of [src, dst]) {
      if (findNode(vgraph, endpoint) === undefined && findNode(baseline, endpoint) === undefined) {
        throw new SpecGraphError(
          "MISSING_ENDPOINT",
          `addEdge 幽灵端点：${endpoint}（${src} -[${rel}]-> ${dst}）不在 baseline∪${version} 中`,
        );
      }
    }

    const known = uriToChunkMap(vgraph);
    const duplicate = vgraph.edges.some(
      (e) => e.rel === rel && chunkOfUri(e.src, known) === src && chunkOfUri(e.dst, known) === dst,
    );
    if (duplicate) {
      throw new SpecGraphError(
        "DUPLICATE_EDGE",
        `addEdge 重复边：${src} -[${rel}]-> ${dst} 已存在于 ${version}`,
      );
    }

    const uriOf = (chunkId: string): string => {
      const existing = findNode(vgraph, chunkId);
      if (existing !== undefined) return existing.uri;
      // 版本图缺节点：从 baseline 节点物化为版本节点
      const baseNode = findNode(baseline, chunkId) as Spec;
      const materialized: Spec = {
        ...baseNode,
        uri: makeUri(chunkId, version, baseNode.file),
        version,
        metadata: { ...baseNode.metadata, source: "version" },
      };
      vgraph.specs.push(materialized);
      return materialized.uri;
    };
    const srcUri = uriOf(src);
    const dstUri = uriOf(dst);

    vgraph.edges.push({ src: srcUri, dst: dstUri, rel, weight: 1.0, metadata: { source } });
    writeGraph(file, vgraph);
  }

  /**
   * 合入：版本图节点 uri 版本段改写为 baseline、metadata.source=baseline，替换同 chunk 的
   * baseline 节点；版本图边端点按同一映射改写后并入基线图（同 src/dst/rel 合并）；
   * 按声明键所有权删除被取代的基线边，旧格式沿用 owned-scope；端点悬空的边丢弃。
   * 只写基线图；版本图文件保留不改。
   */
  mergeIntoBaseline(version: string): void {
    const baseline = this.load();
    const vgraph = readGraph(this.graphPath(version));

    const promoted = new Map<string, Spec>(); // chunk_id → 提升后节点
    for (const spec of vgraph.specs) {
      promoted.set(spec.chunk_id, {
        ...spec,
        uri: makeUri(spec.chunk_id, BASELINE, spec.file),
        version: BASELINE,
        metadata: baselineMetadata(spec.metadata),
      });
    }
    const nodes = new Map<string, Spec>();
    for (const spec of baseline.specs) {
      if (!promoted.has(spec.chunk_id)) {
        nodes.set(spec.chunk_id, { ...spec, metadata: baselineMetadata(spec.metadata) });
      }
    }
    for (const [chunkId, spec] of promoted) nodes.set(chunkId, spec);

    const baseKnown = uriToChunkMap(baseline);
    const verKnown = uriToChunkMap(vgraph);
    const isOverridden = baselineEdgeOverrides(baseline, vgraph);
    const edges: GraphEdge[] = [];
    const take = (e: GraphEdge, known: ReadonlyMap<string, string>, fromBaseline: boolean): void => {
      const s = chunkOfUri(e.src, known);
      const d = chunkOfUri(e.dst, known);
      if (s === null || d === null) return;
      const sNode = nodes.get(s);
      const dNode = nodes.get(d);
      if (sNode === undefined || dNode === undefined) return; // 悬空丢弃
      if (fromBaseline && isOverridden(e, s, d)) return; // 被版本侧明确取代
      mergeEdge(edges, { ...e, src: sNode.uri, dst: dNode.uri });
    };
    for (const e of baseline.edges) take(e, baseKnown, true);
    for (const e of vgraph.edges) take(e, verKnown, false);

    writeGraph(this.graphPath(BASELINE), {
      version: baseline.version,
      updated: baseline.updated,
      specs: [...nodes.values()],
      edges,
    });
  }
}

// ─────────────────────────────────────────────────────────────
// 组合视图
// ─────────────────────────────────────────────────────────────

export class CombinedView {
  readonly nodes: ReadonlyMap<string, ViewNode>;
  private readonly edges: readonly ViewEdge[];
  private readonly outIndex = new Map<string, ViewEdge[]>();
  private readonly inIndex = new Map<string, ViewEdge[]>();

  constructor(nodes: ReadonlyMap<string, ViewNode>, edges: readonly ViewEdge[]) {
    this.nodes = nodes;
    this.edges = edges;
    for (const e of edges) {
      const out = this.outIndex.get(e.src);
      if (out) out.push(e);
      else this.outIndex.set(e.src, [e]);
      const inc = this.inIndex.get(e.dst);
      if (inc) inc.push(e);
      else this.inIndex.set(e.dst, [e]);
    }
  }

  hasNode(id: string): boolean {
    return this.nodes.has(id);
  }

  edgesFrom(id: string, rel?: string): ViewEdge[] {
    return (this.outIndex.get(id) ?? []).filter((e) => rel === undefined || e.rel === rel);
  }

  edgesTo(id: string, rel?: string): ViewEdge[] {
    return (this.inIndex.get(id) ?? []).filter((e) => rel === undefined || e.rel === rel);
  }
}

/**
 * baseline∪version 组合视图（随取随算，不持久化）：节点按 chunk_id 坍缩、版本侧覆盖 baseline；
 * rename 式 modify 把 baseline 端点重定向到替换后的 id；边端点映射到 chunk_id，悬空丢弃；
 * 新格式按声明键所有权覆盖基线声明边，旧格式沿用 owned-scope；
 * 同 (src,dst,rel) 去重（先到者保留）。版本图不存在时退化为 baseline 视图。
 */
export function combinedView(root: ProjectRoot, version?: string): CombinedView {
  const store = new SpecGraphStore(root);
  const indexes = new IndexManager(root);
  const baseline = store.load();

  let vgraph: SpecGraph | null = null;
  let vindex: VersionIndexLike | null = null;
  if (version !== undefined && version !== BASELINE) {
    const vPath = ensureWithin(root.root, path.join(root.meta, `specgraph-${version}.yaml`));
    if (fs.existsSync(vPath)) {
      vgraph = store.load(version);
      vindex = loadVersionIndexOrEmpty(indexes, version);
    }
  }

  // rename 式 modify：overrides(旧 id) → 新 id
  const overrides = new Map<string, string>();
  if (vgraph !== null && vindex !== null) {
    const versionIds = new Set(vgraph.specs.map((s) => s.chunk_id));
    for (const entry of vindex.chunks) {
      if (
        entry.action === "modify" &&
        entry.overrides &&
        entry.overrides !== entry.id &&
        versionIds.has(entry.id)
      ) {
        overrides.set(entry.overrides, entry.id);
      }
    }
  }

  // 摘要来源：基线索引与版本索引（版本侧同 id 多条记录时取最后写入者）
  const baseSummary = new Map<string, string | null>();
  for (const entry of indexes.loadBaseline().chunks) {
    baseSummary.set(entry.id, entry.summary ?? null);
  }
  const verSummary = new Map<string, string | null>();
  for (const entry of vindex?.chunks ?? []) {
    verSummary.set(entry.id, entry.summary ?? null);
  }

  const docReader = makeDocReader(root, vgraph !== null ? version : undefined);

  const nodes = new Map<string, ViewNode>();
  const place = (spec: Spec, versionSide: boolean): void => {
    const summary = versionSide
      ? (verSummary.get(spec.chunk_id) ?? baseSummary.get(spec.chunk_id) ?? null)
      : (baseSummary.get(spec.chunk_id) ?? null);
    const node: ViewNode = {
      chunk_id: spec.chunk_id,
      type: normalizeType(spec.type, spec.chunk_id, spec.file),
      version: spec.version,
      file: spec.file,
      title: spec.title,
      uri: spec.uri,
      heading: spec.title,
      summary,
    };
    if (node.type === "tdd") {
      const tf = docReader(spec.chunk_id, spec.file);
      if (tf !== undefined) node.target_file = tf;
    }
    nodes.set(spec.chunk_id, node);
  };
  for (const spec of baseline.specs) {
    if (overrides.has(spec.chunk_id)) continue; // 被 rename 替换的 baseline 身份
    place(spec, false);
  }
  for (const spec of vgraph?.specs ?? []) {
    place(spec, true);
  }

  // 边：端点坍缩到 chunk_id（rename 重定向），悬空丢弃，owned-scope 覆盖，先到者去重
  const known = uriToChunkMap(baseline, ...(vgraph !== null ? [vgraph] : []));
  const endpoint = (uri: string): string | null => {
    const chunkId = chunkOfUri(uri, known);
    if (chunkId === null) return null;
    return overrides.get(chunkId) ?? chunkId;
  };
  const isOverridden = vgraph !== null ? baselineEdgeOverrides(baseline, vgraph) : null;
  const edges: ViewEdge[] = [];
  const seen = new Set<string>();
  const collect = (graph: SpecGraph, fromBaseline: boolean): void => {
    for (const e of graph.edges) {
      const src = endpoint(e.src);
      const dst = endpoint(e.dst);
      if (src === null || dst === null) continue;
      if (!nodes.has(src) || !nodes.has(dst)) continue; // 悬空：写侧校验负责
      if (fromBaseline && isOverridden?.(e, src, dst)) continue;
      const key = `${src}\t${dst}\t${e.rel}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ src, dst, rel: e.rel, metadata: { ...e.metadata } });
    }
  };
  collect(baseline, vgraph !== null);
  if (vgraph !== null) collect(vgraph, false);

  return new CombinedView(nodes, edges);
}

function normalizeType(type: string, chunkId: string, file: string): SpecType {
  return type === "prd" || type === "fsd" || type === "tdd" || type === "other"
    ? type
    : specType(chunkId, file);
}

/**
 * TDD target_file 读取器：读该 chunk 所在文档（版本工作区 versions/<v>/ 优先、否则 docs/），
 * 经 chunk-parser 定位 chunk 后 extractTargetFile。任何读取/解析失败 → undefined（不报错）。
 */
function makeDocReader(
  root: ProjectRoot,
  version: string | undefined,
): (chunkId: string, file: string) => string | undefined {
  const cache = new Map<string, ParsedFile | null>();
  const parse = (abs: string, baseDir: string): ParsedFile | null => {
    if (cache.has(abs)) return cache.get(abs) ?? null;
    let parsed: ParsedFile | null = null;
    try {
      if (fs.existsSync(abs)) parsed = parseFile(abs, baseDir);
    } catch {
      parsed = null;
    }
    cache.set(abs, parsed);
    return parsed;
  };
  return (chunkId, file) => {
    if (!file) return undefined;
    const candidates: Array<[string, string]> = [];
    if (version !== undefined) {
      const vdir = path.join(root.root, "versions", version);
      candidates.push([path.join(vdir, `${file}.md`), vdir]);
    }
    candidates.push([path.join(root.docs, `${file}.md`), root.docs]);
    for (const [abs, baseDir] of candidates) {
      const chunk = parse(abs, baseDir)?.chunks.find((c) => c.id === chunkId);
      if (chunk !== undefined) return extractTargetFile(chunk.content);
    }
    return undefined;
  };
}

// ─────────────────────────────────────────────────────────────
// spec-evolution/1 storage adapters and bounded maintenance
// ─────────────────────────────────────────────────────────────

type RuntimeSchema<T> = {
  safeParse(value: unknown):
    | { success: true; data: T }
    | {
        success: false;
        error: { issues: { path: PropertyKey[]; message: string }[] };
      };
};

type StableFileState = Exclude<Foundation.FileState, { state: "unreadable" }>;

interface LegacySyncPlan {
  graph: Specs.StoredGraph;
  writes: Foundation.WriteSet;
  sourceRevision: Protocol.Sha256;
  sources: { path: Protocol.ProjectPath; state: StableFileState }[];
  versions: Protocol.VersionId[];
}

interface NewSyncPlan {
  graph: Specs.StoredGraph;
  writes: Foundation.WriteSet;
  sourceRevision: Protocol.Sha256;
  before: Specs.MutationSnapshot[];
  inventorySources: { path: Protocol.ProjectPath; state: StableFileState }[];
  versions: Protocol.VersionId[];
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_ID_PATTERN = /^v\d+\.\d+$/;
const ZERO_SHA256 = "0".repeat(64);
const NEW_PROFILE_PATH = "project-docs/.meta/profile.json";
const NEW_GRAPH_SCHEMA = "ait-specgraph/1";

function resultSuccess<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function resultFailure<T>(
  code: Protocol.ErrorCode,
  error: string,
  options: {
    file?: string;
    field?: string;
    retryable?: boolean;
    effect?: "none" | "rolled-back" | "partial";
    recoveryId?: string | null;
    issueCode?: string;
  } = {},
): Protocol.Result<T> {
  const issue: Protocol.Issue = {
    code: options.issueCode ?? code,
    message: error,
    severity: "block",
    ...(options.file === undefined ? {} : { file: options.file }),
    ...(options.field === undefined ? {} : { field: options.field }),
  };
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [issue],
      retryable: options.retryable ?? false,
      effect: options.effect ?? "none",
      recoveryId: options.recoveryId ?? null,
    },
  };
}

function plainDataRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== "string") return null;
    const descriptor = descriptors[key];
    if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) {
      return null;
    }
  }
  const output: Record<string, unknown> = {};
  for (const [key, descriptor] of Object.entries(descriptors)) {
    output[key] = descriptor.value;
  }
  return output;
}

function pathIdentity(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function canonicalProjectContext(input: unknown): Protocol.Result<Protocol.ProjectContext> {
  const record = plainDataRecord(input);
  if (
    record === null ||
    !Object.hasOwn(record, "cwd") ||
    !Object.hasOwn(record, "docsRoot") ||
    !Object.hasOwn(record, "metaRoot") ||
    Object.keys(record).some((key) => !["cwd", "docsRoot", "metaRoot"].includes(key))
  ) {
    return resultFailure(
      "USAGE_ERROR",
      "project must contain only cwd, docsRoot, and metaRoot",
      { field: "project" },
    );
  }
  for (const field of ["cwd", "docsRoot", "metaRoot"] as const) {
    if (typeof record[field] !== "string" || !path.isAbsolute(record[field] as string)) {
      return resultFailure("INVALID_PATH", `project.${field} must be an absolute path`, {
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
    return resultFailure("INVALID_PATH", "project.docsRoot is not project-docs/docs", {
      field: "project.docsRoot",
    });
  }
  if (pathIdentity(project.metaRoot) !== pathIdentity(expectedMeta)) {
    return resultFailure("INVALID_PATH", "project.metaRoot is not project-docs/.meta", {
      field: "project.metaRoot",
    });
  }
  return resultSuccess(project);
}

function canonicalStoredInput(input: unknown): Protocol.Result<{
  project: Protocol.ProjectContext;
  version: Protocol.VersionId | undefined;
}> {
  const record = plainDataRecord(input);
  if (
    record === null ||
    !Object.hasOwn(record, "project") ||
    Object.keys(record).some((key) => !["project", "version"].includes(key))
  ) {
    return resultFailure("USAGE_ERROR", "input requires project and optional version", {
      field: "input",
    });
  }
  const project = canonicalProjectContext(record.project);
  if (!project.ok) return project;
  if (
    record.version !== undefined &&
    (typeof record.version !== "string" || !VERSION_ID_PATTERN.test(record.version))
  ) {
    return resultFailure("USAGE_ERROR", "version must be a canonical v<major>.<minor> id", {
      field: "version",
    });
  }
  return resultSuccess({
    project: project.data,
    version: record.version as Protocol.VersionId | undefined,
  });
}

function projectRootFromContext(project: Protocol.ProjectContext): ProjectRoot {
  return {
    cwd: project.cwd,
    root: path.join(project.cwd, "project-docs"),
    docs: project.docsRoot,
    meta: project.metaRoot,
  };
}

function graphProjectPath(version?: Protocol.VersionId): Protocol.ProjectPath {
  return version === undefined
    ? "project-docs/.meta/specgraph.yaml"
    : `project-docs/.meta/specgraph-${version}.yaml`;
}

function indexProjectPath(version?: Protocol.VersionId): Protocol.ProjectPath {
  return version === undefined
    ? "project-docs/.meta/chunks-index.yaml"
    : `project-docs/.meta/chunks-index-${version}.yaml`;
}

async function observeProjectFile(
  project: Protocol.ProjectContext,
  file: Protocol.ProjectPath,
): Protocol.AsyncResult<StableFileState> {
  const observed = await readBytes({ scope: { root: project.cwd }, path: file });
  if (!observed.ok) return observed;
  if (observed.data.state === "unreadable") {
    return resultFailure("READ_FAILED", observed.data.issue.message, {
      file,
      issueCode: observed.data.issue.code,
    });
  }
  return resultSuccess(observed.data);
}

function decodeUtf8(
  state: Extract<StableFileState, { state: "loaded" }>,
  file: string,
): Protocol.Result<string> {
  try {
    return resultSuccess(new TextDecoder("utf-8", { fatal: true }).decode(state.bytes));
  } catch {
    return resultFailure("SOURCE_INVALID", `${file} is not valid UTF-8`, { file });
  }
}

function schemaIssue<T>(schema: RuntimeSchema<T>, value: unknown): string {
  const parsed = schema.safeParse(value);
  if (parsed.success) return "";
  const issue = parsed.error.issues[0];
  const field = issue === undefined || issue.path.length === 0
    ? "(root)"
    : issue.path.map(String).join(".");
  return `${field}: ${issue?.message ?? "schema validation failed"}`;
}

function decodeYamlState<T>(
  state: StableFileState,
  file: string,
  schema: RuntimeSchema<T>,
  absent: () => T,
  code: Protocol.ErrorCode,
): Protocol.Result<T> {
  if (state.state === "absent") return resultSuccess(absent());
  const text = decodeUtf8(state, file);
  if (!text.ok) return text;
  let value: unknown;
  try {
    value = parseYaml(text.data);
  } catch (error) {
    return resultFailure(code, `${file} YAML is unreadable: ${String(error)}`, { file });
  }
  const parsed = schema.safeParse(value ?? {});
  return parsed.success
    ? resultSuccess(parsed.data)
    : resultFailure(code, `${file} schema is invalid at ${schemaIssue(schema, value ?? {})}`, {
        file,
      });
}

function graphVersionLabel(version: Protocol.VersionRef): string {
  return version.kind === "baseline" ? BASELINE : version.id;
}

function emptyStoredGraph(): Specs.StoredGraph {
  return { version: 1, updated: null, specs: [], edges: [] };
}

function snapshotStoredGraph(
  snapshot: Specs.Snapshot,
): Protocol.Result<Specs.StoredGraph> {
  const version = graphVersionLabel(snapshot.version);
  const artifacts = new Map<Protocol.ChunkId, Specs.ArtifactBinding>();
  for (const binding of snapshot.artifacts) artifacts.set(binding.owner, binding);
  const coverage = new Map<Protocol.ChunkId, Specs.TestCoverage>();
  for (const record of snapshot.testCoverage) coverage.set(record.test, record);
  const exportsByBoundary = new Map<Protocol.ChunkId, Specs.Snapshot["interfaceExports"]>();
  for (const record of snapshot.interfaceExports) {
    const records = exportsByBoundary.get(record.boundary);
    if (records === undefined) exportsByBoundary.set(record.boundary, [record]);
    else records.push(record);
  }
  const usesByConsumer = new Map<Protocol.ChunkId, Specs.Snapshot["dependencyUses"]>();
  for (const record of snapshot.dependencyUses) {
    const records = usesByConsumer.get(record.consumer);
    if (records === undefined) usesByConsumer.set(record.consumer, [record]);
    else records.push(record);
  }
  const specs: Specs.StoredGraph["specs"] = snapshot.chunks.map((chunk) => {
    const metadata: Record<string, Foundation.JsonValue> = {
      source: "spec-evolution/1",
      containingChunk: chunk.containingChunk,
      role: chunk.role,
    };
    const binding = artifacts.get(chunk.id);
    if (binding !== undefined) metadata["artifact_binding"] = {
      tdd: binding.tdd,
      owner: binding.owner,
      target: binding.target,
    };
    const test = coverage.get(chunk.id);
    if (test !== undefined) metadata["test_coverage"] = {
      test: test.test,
      kind: test.kind,
      subjects: [...test.subjects],
      testTdds: [...test.testTdds],
      childTests: [...test.childTests],
      unitTargets: [...test.unitTargets],
      requiredRuns: test.requiredRuns.map((run) => ({ ...run })),
    };
    const boundaryExports = exportsByBoundary.get(chunk.id);
    if (boundaryExports !== undefined) {
      metadata["interface_exports"] = boundaryExports.map((record) => ({ ...record }));
    }
    const dependencyUses = usesByConsumer.get(chunk.id);
    if (dependencyUses !== undefined) {
      metadata["dependency_uses"] = dependencyUses.map((record) => ({
        ...record,
        symbols: [...record.symbols],
      }));
    }
    return {
      uri: makeUri(chunk.id, version, chunk.file),
      title: chunk.title,
      type: chunk.layer,
      version,
      chunk_id: chunk.id,
      file: chunk.file,
      metadata,
    };
  }).sort((left, right) => compareStr(left.uri, right.uri));
  const uriById = new Map(specs.map((spec) => [spec.chunk_id, spec.uri]));
  const edges: Specs.StoredGraph["edges"] = [];
  for (const edge of snapshot.edges) {
    const src = uriById.get(edge.src);
    const dst = uriById.get(edge.dst);
    if (src === undefined || dst === undefined) {
      return resultFailure(
        "SOURCE_INVALID",
        `authoritative edge has a missing endpoint: ${edge.src} -[${edge.rel}]-> ${edge.dst}`,
        { field: "snapshot.edges" },
      );
    }
    edges.push({
      src,
      dst,
      rel: edge.rel,
      weight: 1,
      metadata: { source: "spec-evolution/1" },
    });
  }
  return resultSuccess({ version: 1, updated: null, specs, edges });
}

function caughtFailure<T>(error: unknown, operation: string): Protocol.Result<T> {
  if (error instanceof SpecGraphError) {
    return resultFailure(
      error.code === "GRAPH_UNREADABLE" ? "GRAPH_UNREADABLE" : "SOURCE_INVALID",
      error.message,
    );
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "INDEX_UNREADABLE" || code === "GRAPH_UNREADABLE") {
    return resultFailure("GRAPH_UNREADABLE", `${operation}: ${String((error as Error).message)}`);
  }
  if (code === "ENOENT") {
    return resultFailure("SOURCE_MISSING", `${operation}: ${String((error as Error).message)}`);
  }
  return resultFailure("READ_FAILED", `${operation}: ${String((error as Error)?.message ?? error)}`);
}

/**
 * Read one stored graph without composing baseline and version state. Legacy
 * YAML is returned verbatim as a StoredGraph model. A strict new-profile graph
 * is exposed through a lossless authoritative-fact projection; this adapter
 * never reads Markdown to invent relations or artifact ownership.
 */
export async function readStoredGraph(input: {
  project: Protocol.ProjectContext;
  version?: Protocol.VersionId;
}): Protocol.AsyncResult<{ graph: Specs.StoredGraph }> {
  try {
    const parsed = canonicalStoredInput(input);
    if (!parsed.ok) return parsed;
    const file = graphProjectPath(parsed.data.version);
    const state = await observeProjectFile(parsed.data.project, file);
    if (!state.ok) return state;
    if (state.data.state === "absent") {
      return resultSuccess({ graph: emptyStoredGraph() });
    }
    const text = decodeUtf8(state.data, file);
    if (!text.ok) return text;
    let value: unknown;
    try {
      value = parseYaml(text.data);
    } catch (error) {
      return resultFailure("GRAPH_UNREADABLE", `${file} YAML is unreadable: ${String(error)}`, {
        file,
      });
    }
    const legacy = SpecsStoredGraphSchema.safeParse(value ?? {});
    if (legacy.success) return resultSuccess({ graph: legacy.data });
    const record = plainDataRecord(value);
    if (record?.schema === NEW_GRAPH_SCHEMA) {
      const semantic = await readSpecSnapshot({
        project: parsed.data.project,
        version: parsed.data.version === undefined
          ? { kind: "baseline" }
          : { kind: "version", id: parsed.data.version },
      });
      if (!semantic.ok) return semantic;
      const projected = snapshotStoredGraph(semantic.data);
      return projected.ok ? resultSuccess({ graph: projected.data }) : projected;
    }
    return resultFailure(
      "GRAPH_UNREADABLE",
      `${file} is neither a supported StoredGraph nor an ${NEW_GRAPH_SCHEMA} graph`,
      { file },
    );
  } catch (error) {
    return caughtFailure(error, "readStoredGraph failed");
  }
}

function sourceDigest(
  labels: readonly string[],
  states: readonly { path: Protocol.ProjectPath; state: StableFileState }[],
): Protocol.Sha256 {
  const hash = createHash("sha256").update("ait-specgraph-sync-source/1\0", "utf8");
  for (const label of [...labels].sort(compareStr)) {
    hash.update(`label\0${label}\0`, "utf8");
  }
  for (const item of [...states].sort((left, right) => compareStr(left.path, right.path))) {
    hash.update(`path\0${item.path}\0${item.state.state}\0`, "utf8");
    if (item.state.state === "loaded") hash.update(item.state.sha256, "utf8");
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
}

function writeSetFingerprint(writeSet: Foundation.WriteSet): Protocol.Sha256 {
  const hash = createHash("sha256").update("ait-specgraph-sync-write/1\0", "utf8");
  hash.update(path.resolve(writeSet.scope.root), "utf8");
  for (const change of [...writeSet.changes].sort((left, right) => compareStr(left.path, right.path))) {
    hash.update(`\0${change.path}\0${change.before.state}\0`, "utf8");
    if (change.before.state === "loaded") hash.update(change.before.sha256, "utf8");
    hash.update(`\0${change.action}\0`, "utf8");
    if (change.action === "write") {
      hash.update(createHash("sha256").update(change.bytes).digest("hex"), "utf8");
    }
  }
  return hash.digest("hex");
}

function beforeOf(state: StableFileState): Foundation.Before {
  return state.state === "loaded"
    ? { state: "loaded", sha256: state.sha256 }
    : { state: "absent" };
}

function matchesBefore(state: StableFileState, before: Foundation.Before): boolean {
  return before.state === "absent"
    ? state.state === "absent"
    : state.state === "loaded" && state.sha256 === before.sha256;
}

function matchesPlannedAfter(state: StableFileState, change: Foundation.Write): boolean {
  if (change.action === "delete") return state.state === "absent";
  return state.state === "loaded" && state.sha256 === createHash("sha256")
    .update(change.bytes)
    .digest("hex");
}

async function revalidateSourceFiles(input: {
  project: Protocol.ProjectContext;
  sources: readonly { path: Protocol.ProjectPath; state: StableFileState }[];
  writes: Foundation.WriteSet;
  revision: Protocol.Sha256;
}): Protocol.AsyncResult<{ revision: Protocol.Sha256 }> {
  const changes = new Map(input.writes.changes.map((change) => [change.path, change]));
  for (const source of input.sources) {
    const current = await observeProjectFile(input.project, source.path);
    if (!current.ok) return current;
    const change = changes.get(source.path);
    if (change === undefined) {
      if (!matchesBefore(current.data, beforeOf(source.state))) {
        return resultFailure("STALE_INPUT", `source changed during specgraph maintenance: ${source.path}`, {
          file: source.path,
          retryable: true,
        });
      }
      continue;
    }
    if (!matchesBefore(source.state, change.before)) {
      return resultFailure(
        "SOURCE_INVALID",
        `planned before state does not match captured source: ${source.path}`,
        { file: source.path },
      );
    }
    if (
      !matchesBefore(current.data, change.before) &&
      !matchesPlannedAfter(current.data, change)
    ) {
      return resultFailure(
        "STALE_INPUT",
        `target is neither at its approved before nor planned after state: ${source.path}`,
        { file: source.path, retryable: true },
      );
    }
  }
  return resultSuccess({ revision: input.revision });
}

async function enumerateProjectDirectory(
  project: Protocol.ProjectContext,
  root: Protocol.ProjectPath,
): Protocol.AsyncResult<Protocol.ProjectPath[]> {
  const absoluteRoot = path.resolve(project.cwd, root);
  if (
    pathIdentity(absoluteRoot) !== pathIdentity(project.cwd) &&
    !pathIdentity(absoluteRoot).startsWith(`${pathIdentity(project.cwd)}${path.sep}`)
  ) {
    return resultFailure("INVALID_PATH", `directory escapes project: ${root}`, { file: root });
  }
  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(absoluteRoot);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return resultFailure("STALE_INPUT", `directory disappeared during maintenance: ${root}`, {
        file: root,
        retryable: true,
      });
    }
    return resultFailure("READ_FAILED", `cannot inspect ${root}: ${String((error as Error).message)}`, {
      file: root,
    });
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return resultFailure("SOURCE_INVALID", `${root} must be a real directory`, { file: root });
  }
  const files: Protocol.ProjectPath[] = [];
  const walk = async (directory: string): Promise<Protocol.Failure | null> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch (error) {
      return resultFailure<never>(
        "READ_FAILED",
        `cannot enumerate ${root}: ${String((error as Error).message)}`,
        { file: root },
      ) as Protocol.Failure;
    }
    entries.sort((left, right) => compareStr(left.name, right.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        return resultFailure<never>(
          "SOURCE_INVALID",
          `symbolic link is not a valid specification source: ${absolute}`,
          { file: root },
        ) as Protocol.Failure;
      }
      if (entry.isDirectory()) {
        const nested = await walk(absolute);
        if (nested !== null) return nested;
        continue;
      }
      if (!entry.isFile()) {
        return resultFailure<never>(
          "SOURCE_INVALID",
          `unsupported directory entry: ${absolute}`,
          { file: root },
        ) as Protocol.Failure;
      }
      files.push(path.relative(project.cwd, absolute).replace(/\\/g, "/"));
    }
    return null;
  };
  const problem = await walk(absoluteRoot);
  if (problem !== null) return problem;
  files.sort(compareStr);
  return resultSuccess(files);
}

async function revalidateNewSync(
  plan: NewSyncPlan,
): Protocol.AsyncResult<{ revision: Protocol.Sha256 }> {
  const sourcesByPath = new Map<Protocol.ProjectPath, StableFileState>();
  const addSource = (
    source: { path: Protocol.ProjectPath; state: StableFileState },
  ): Protocol.Result<null> => {
    const existing = sourcesByPath.get(source.path);
    if (existing !== undefined) {
      if (
        existing.state !== source.state.state ||
        (existing.state === "loaded" &&
          (source.state.state !== "loaded" || existing.sha256 !== source.state.sha256))
      ) {
        return resultFailure(
          "SOURCE_INVALID",
          `captured views disagree about source ${source.path}`,
          { file: source.path },
        );
      }
      return resultSuccess(null);
    }
    sourcesByPath.set(
      source.path,
      source.state.state === "absent"
        ? { state: "absent" }
        : {
            state: "loaded",
            sha256: source.state.sha256,
            bytes: new Uint8Array(source.state.bytes),
          },
    );
    return resultSuccess(null);
  };
  for (const before of plan.before) {
    for (const entry of before.storage.entries) {
      const added = addSource({
        path: entry.path,
        state: entry.state === "absent"
          ? { state: "absent" }
          : {
              state: "loaded",
              sha256: entry.sha256,
              bytes: new Uint8Array(entry.bytes),
            },
      });
      if (!added.ok) return added;
    }
  }
  for (const source of plan.inventorySources) {
    const added = addSource(source);
    if (!added.ok) return added;
  }
  const files = await revalidateSourceFiles({
    project: plan.before[0]!.semantic.project,
    sources: [...sourcesByPath].map(([pathValue, state]) => ({ path: pathValue, state })),
    writes: plan.writes,
    revision: plan.sourceRevision,
  });
  if (!files.ok) return files;
  const roots = new Map<string, Specs.StorageSnapshot["completeRoots"][number]>();
  for (const before of plan.before) {
    for (const completeRoot of before.storage.completeRoots) {
      const key = `${graphVersionLabel(completeRoot.version)}\0${completeRoot.root}`;
      const existing = roots.get(key);
      if (
        existing !== undefined &&
        canonical([...existing.filePaths].sort(compareStr)) !==
          canonical([...completeRoot.filePaths].sort(compareStr))
      ) {
        return resultFailure(
          "SOURCE_INVALID",
          `captured views disagree about document inventory ${completeRoot.root}`,
          { file: completeRoot.root },
        );
      }
      roots.set(key, completeRoot);
    }
  }
  for (const completeRoot of roots.values()) {
    const current = await enumerateProjectDirectory(
      plan.before[0]!.semantic.project,
      completeRoot.root,
    );
    if (!current.ok) return current;
    const expected = [...completeRoot.filePaths].sort(compareStr);
    if (
      current.data.length !== expected.length ||
      current.data.some((file, index) => file !== expected[index])
    ) {
      return resultFailure(
        "STALE_INPUT",
        `document inventory changed during specgraph maintenance: ${completeRoot.root}`,
        { file: completeRoot.root, retryable: true },
      );
    }
  }
  const configuration = await readConfiguration({
    project: plan.before[0]!.semantic.project,
    profile: "spec-evolution/1",
  });
  if (!configuration.ok) return configuration;
  if (plan.before.some((before) => configuration.data.fingerprint !== before.policy.fingerprint)) {
    return resultFailure(
      "STALE_INPUT",
      "configuration changed during specgraph maintenance",
      { retryable: true },
    );
  }
  let versions: string[];
  try {
    versions = new IndexManager(
      projectRootFromContext(plan.before[0]!.semantic.project),
    ).listVersions();
  } catch (error) {
    return caughtFailure(error, "cannot revalidate version inventory");
  }
  if (
    versions.length !== plan.versions.length ||
    versions.some((version, index) => version !== plan.versions[index])
  ) {
    return resultFailure("STALE_INPUT", "version inventory changed during specgraph maintenance", {
      retryable: true,
    });
  }
  return resultSuccess({ revision: plan.sourceRevision });
}

async function revalidateLegacySync(
  project: Protocol.ProjectContext,
  plan: LegacySyncPlan,
): Protocol.AsyncResult<{ revision: Protocol.Sha256 }> {
  const files = await revalidateSourceFiles({
    project,
    sources: plan.sources,
    writes: plan.writes,
    revision: plan.sourceRevision,
  });
  if (!files.ok) return files;
  let versions: string[];
  try {
    versions = new IndexManager(projectRootFromContext(project)).listVersions();
  } catch (error) {
    return caughtFailure(error, "cannot revalidate version inventory");
  }
  if (
    versions.length !== plan.versions.length ||
    versions.some((version, index) => version !== plan.versions[index])
  ) {
    return resultFailure("STALE_INPUT", "version inventory changed during specgraph maintenance", {
      retryable: true,
    });
  }
  return resultSuccess({ revision: plan.sourceRevision });
}

function normalizedGraphCandidate(file: string, value: SpecGraph): Protocol.Result<SpecGraph> {
  const parsed = SpecGraphSchema.safeParse(value);
  if (!parsed.success) {
    return resultFailure(
      "SOURCE_INVALID",
      `${file} candidate graph is invalid at ${schemaIssue(SpecGraphSchema, value)}`,
      { file },
    );
  }
  return resultSuccess({
    ...parsed.data,
    specs: [...parsed.data.specs].sort((left, right) => compareStr(left.uri, right.uri)),
    edges: parsed.data.edges.map((edge) => ({ ...edge, metadata: { ...edge.metadata } })),
  });
}

function addIndexSpec(
  graph: SpecGraph,
  spec: Spec,
  seen: Set<string>,
  file: string,
): Protocol.Result<null> {
  if (seen.has(spec.chunk_id)) {
    return resultFailure("SOURCE_INVALID", `${file} contains duplicate chunk ${spec.chunk_id}`, {
      file,
      field: "chunks",
    });
  }
  seen.add(spec.chunk_id);
  graph.specs.push(spec);
  return resultSuccess(null);
}

function preserveAuthoritativeEdges(
  previous: SpecGraph,
  current: SpecGraph,
  file: string,
  fallbackChunkIds: ReadonlySet<string>,
): Protocol.Result<null> {
  const currentByChunk = new Map<string, Spec>();
  for (const spec of current.specs) {
    if (currentByChunk.has(spec.chunk_id)) {
      return resultFailure("SOURCE_INVALID", `${file} candidate repeats ${spec.chunk_id}`, {
        file,
      });
    }
    currentByChunk.set(spec.chunk_id, spec);
  }
  const previousByUri = new Map(previous.specs.map((spec) => [spec.uri, spec]));
  const resolve = (uri: string): Protocol.Result<string> => {
    const parsed = parseUri(uri);
    if (parsed === null) {
      return resultFailure("SOURCE_INVALID", `${file} contains an invalid edge endpoint URI: ${uri}`, {
        file,
      });
    }
    const currentNode = currentByChunk.get(parsed.chunkId);
    if (currentNode !== undefined) return resultSuccess(currentNode.uri);
    const historical = previousByUri.get(uri);
    if (historical === undefined || !fallbackChunkIds.has(parsed.chunkId)) {
      return resultFailure(
        "SOURCE_INVALID",
        `${file} cannot preserve edge endpoint ${parsed.chunkId}; its authoritative node is absent`,
        { file },
      );
    }
    const copied: Spec = { ...historical, metadata: { ...historical.metadata } };
    current.specs.push(copied);
    currentByChunk.set(copied.chunk_id, copied);
    return resultSuccess(copied.uri);
  };
  for (const edge of previous.edges) {
    const source = edge.metadata["source"];
    if (typeof source !== "string" || !EXPLICIT_SOURCES.has(source)) {
      return resultFailure(
        "SOURCE_INVALID",
        `${file} edge ${edge.src} -[${edge.rel}]-> ${edge.dst} has no supported explicit source`,
        { file, field: "edges.metadata.source" },
      );
    }
    if (!["derives", "decomposes", "details", "depends_on"].includes(edge.rel)) {
      return resultFailure("SOURCE_INVALID", `${file} contains unsupported relation ${edge.rel}`, {
        file,
        field: "edges.rel",
      });
    }
    const src = resolve(edge.src);
    if (!src.ok) return src;
    const dst = resolve(edge.dst);
    if (!dst.ok) return dst;
    mergeEdge(current.edges, {
      ...edge,
      src: src.data,
      dst: dst.data,
      metadata: { ...edge.metadata },
    });
  }
  return resultSuccess(null);
}

function graphWrite(
  state: StableFileState,
  file: Protocol.ProjectPath,
  candidate: SpecGraph,
): Protocol.Result<{ graph: SpecGraph; write: Foundation.Write | null }> {
  const normalized = normalizedGraphCandidate(file, candidate);
  if (!normalized.ok) return normalized;
  let retainedUpdated: string | null = null;
  if (state.state === "loaded") {
    const previous = decodeYamlState(
      state,
      file,
      SpecGraphSchema,
      emptyGraph,
      "GRAPH_UNREADABLE",
    );
    if (!previous.ok) return previous;
    retainedUpdated = previous.data.updated;
    if (
      canonical(previous.data.specs) === canonical(normalized.data.specs) &&
      canonical(previous.data.edges) === canonical(normalized.data.edges)
    ) {
      return resultSuccess({
        graph: {
          version: previous.data.version,
          updated: previous.data.updated,
          specs: normalized.data.specs,
          edges: normalized.data.edges,
        },
        write: null,
      });
    }
  }
  const output: SpecGraph = {
    version: normalized.data.version,
    updated: retainedUpdated,
    specs: normalized.data.specs,
    edges: normalized.data.edges,
  };
  return resultSuccess({
    graph: output,
    write: {
      path: file,
      before: beforeOf(state),
      action: "write",
      bytes: new Uint8Array(Buffer.from(dumpModel(output), "utf8")),
    },
  });
}

async function planLegacySync(
  project: Protocol.ProjectContext,
): Protocol.AsyncResult<LegacySyncPlan> {
  try {
    const root = projectRootFromContext(project);
    const indexes = new IndexManager(root);
    const versions = indexes.listVersions();
    const observed: { path: Protocol.ProjectPath; state: StableFileState }[] = [];
    const observe = async (file: Protocol.ProjectPath): Protocol.AsyncResult<StableFileState> => {
      const state = await observeProjectFile(project, file);
      if (state.ok) observed.push({ path: file, state: state.data });
      return state;
    };

    const baseIndexPath = indexProjectPath();
    const baseGraphPath = graphProjectPath();
    const [baseIndexState, baseGraphState] = await Promise.all([
      observe(baseIndexPath),
      observe(baseGraphPath),
    ]);
    if (!baseIndexState.ok) return baseIndexState;
    if (!baseGraphState.ok) return baseGraphState;
    const baselineIndex = decodeYamlState(
      baseIndexState.data,
      baseIndexPath,
      BaselineIndexSchema,
      () => ({ version: 1, scope: "global" as const, updated: null, chunks: [] }),
      "SOURCE_INVALID",
    );
    if (!baselineIndex.ok) return baselineIndex;
    const previousBase = decodeYamlState(
      baseGraphState.data,
      baseGraphPath,
      SpecGraphSchema,
      emptyGraph,
      "GRAPH_UNREADABLE",
    );
    if (!previousBase.ok) return previousBase;

    const baseline = emptyGraph();
    const baseIds = new Set<string>();
    for (const entry of baselineIndex.data.chunks) {
      const added = addIndexSpec(
        baseline,
        {
          uri: makeUri(entry.id, BASELINE, entry.file),
          title: entry.heading,
          type: specType(entry.id, entry.file),
          version: BASELINE,
          chunk_id: entry.id,
          file: entry.file,
          metadata: baselineMetadata(entry.metadata),
        },
        baseIds,
        baseIndexPath,
      );
      if (!added.ok) return added;
    }
    const baseEdges = preserveAuthoritativeEdges(
      previousBase.data,
      baseline,
      baseGraphPath,
      new Set(),
    );
    if (!baseEdges.ok) return baseEdges;

    const baseOutput = graphWrite(baseGraphState.data, baseGraphPath, baseline);
    if (!baseOutput.ok) return baseOutput;
    const writes: Foundation.Write[] = [];
    if (baseOutput.data.write !== null) writes.push(baseOutput.data.write);
    const baselineChunkIds = new Set(baseOutput.data.graph.specs.map((spec) => spec.chunk_id));

    for (const version of versions) {
      const versionIndexPath = indexProjectPath(version);
      const versionIndexState = await observe(versionIndexPath);
      if (!versionIndexState.ok) return versionIndexState;
      const versionIndex = decodeYamlState(
        versionIndexState.data,
        versionIndexPath,
        VersionIndexSchema,
        () => ({
          version: 1,
          scope: "version" as const,
          version_name: version,
          based_on_hash: null,
          status: "developing" as const,
          chunks: [],
          commits: [],
          stats: { total_chunks: 0, by_action: {}, by_state: {}, tasks_summary: {} },
        }),
        "SOURCE_INVALID",
      );
      if (!versionIndex.ok) return versionIndex;
      if (versionIndex.data.status === "merged") continue;
      if (versionIndex.data.version_name !== version) {
        return resultFailure(
          "SOURCE_INVALID",
          `${versionIndexPath} identifies ${versionIndex.data.version_name}, not ${version}`,
          { file: versionIndexPath, field: "version_name" },
        );
      }

      const versionGraphPath = graphProjectPath(version);
      const versionGraphState = await observe(versionGraphPath);
      if (!versionGraphState.ok) return versionGraphState;
      const previous = decodeYamlState(
        versionGraphState.data,
        versionGraphPath,
        SpecGraphSchema,
        emptyGraph,
        "GRAPH_UNREADABLE",
      );
      if (!previous.ok) return previous;
      const graph = emptyGraph();
      const ids = new Set<string>();
      for (const entry of versionIndex.data.chunks) {
        const file = entry.file ?? "";
        const added = addIndexSpec(
          graph,
          {
            uri: makeUri(entry.id, version, file),
            title: entry.heading ?? "",
            type: specType(entry.id, file),
            version,
            chunk_id: entry.id,
            file,
            metadata: {
              source: "version",
              state: entry.state,
              action: entry.action,
              commit_id: entry.commit_id,
              ...entry.metadata,
            },
          },
          ids,
          versionIndexPath,
        );
        if (!added.ok) return added;
      }
      preserveDeclarationOverrides(previous.data, graph);
      const fallback = new Set([...baselineChunkIds, ...ids]);
      const edges = preserveAuthoritativeEdges(
        previous.data,
        graph,
        versionGraphPath,
        fallback,
      );
      if (!edges.ok) return edges;
      const output = graphWrite(versionGraphState.data, versionGraphPath, graph);
      if (!output.ok) return output;
      if (output.data.write !== null) writes.push(output.data.write);
    }

    return resultSuccess({
      graph: baseOutput.data.graph as Specs.StoredGraph,
      writes: { scope: { root: project.cwd }, changes: writes },
      sourceRevision: sourceDigest(versions, observed),
      sources: observed.map((source) => ({
        path: source.path,
        state: source.state.state === "absent"
          ? { state: "absent" }
          : {
              state: "loaded",
              sha256: source.state.sha256,
              bytes: new Uint8Array(source.state.bytes),
            },
      })),
      versions: [...versions],
    });
  } catch (error) {
    return caughtFailure(error, "syncSpecgraph legacy planning failed");
  }
}

async function detectProjectProfile(
  project: Protocol.ProjectContext,
): Protocol.AsyncResult<"legacy-v019" | "spec-evolution/1"> {
  const state = await observeProjectFile(project, NEW_PROFILE_PATH);
  if (!state.ok) return state;
  if (state.data.state === "absent") return resultSuccess("legacy-v019");
  const text = decodeUtf8(state.data, NEW_PROFILE_PATH);
  if (!text.ok) return text;
  let value: unknown;
  try {
    value = JSON.parse(text.data);
  } catch {
    return resultFailure("SOURCE_INVALID", `${NEW_PROFILE_PATH} is not valid JSON`, {
      file: NEW_PROFILE_PATH,
    });
  }
  const record = plainDataRecord(value);
  if (
    record === null ||
    record.schema !== "ait-project-profile/1" ||
    record.profile !== "spec-evolution/1"
  ) {
    return resultFailure("SOURCE_INVALID", `${NEW_PROFILE_PATH} has an unsupported profile`, {
      file: NEW_PROFILE_PATH,
    });
  }
  return resultSuccess("spec-evolution/1");
}

async function planNewSync(project: Protocol.ProjectContext): Protocol.AsyncResult<NewSyncPlan> {
  let versions: Protocol.VersionId[];
  try {
    versions = new IndexManager(projectRootFromContext(project)).listVersions();
  } catch (error) {
    return caughtFailure(error, "cannot enumerate versions for new-profile sync");
  }
  const inventorySources: { path: Protocol.ProjectPath; state: StableFileState }[] = [];
  const unmerged: Protocol.VersionId[] = [];
  for (const version of versions) {
    const file = `project-docs/.meta/versions/${version}.yaml`;
    const state = await observeProjectFile(project, file);
    if (!state.ok) return state;
    inventorySources.push({ path: file, state: state.data });
    if (state.data.state === "absent") {
      return resultFailure("SOURCE_MISSING", `version metadata is missing: ${file}`, { file });
    }
    const meta = decodeYamlState(
      state.data,
      file,
      VersionMetaSchema,
      () => {
        throw new Error(`version metadata disappeared: ${file}`);
      },
      "SOURCE_INVALID",
    );
    if (!meta.ok) return meta;
    if (meta.data.version !== version) {
      return resultFailure("SOURCE_INVALID", `${file} identifies ${meta.data.version}, not ${version}`, {
        file,
        field: "version",
      });
    }
    if (meta.data.merged_at === null && meta.data.phase !== "merged") unmerged.push(version);
  }

  const refs: Protocol.VersionRef[] = [
    { kind: "baseline" },
    ...unmerged.map((id): Protocol.VersionRef => ({ kind: "version", id })),
  ];
  const snapshots: Specs.MutationSnapshot[] = [];
  const changes = new Map<Protocol.ProjectPath, Foundation.Write>();
  for (const version of refs) {
    const before = await readMutationSnapshot({ project, version });
    if (!before.ok) return before;
    if (before.data.semantic.profile !== "spec-evolution/1") {
      return resultFailure("SOURCE_INVALID", "new-profile maintenance read returned a legacy view");
    }
    snapshots.push(before.data);
    const materialized = materializeSpecStorage({
      before: before.data,
      after: before.data.semantic,
      history: before.data.history,
      profileState: before.data.profileState,
    });
    if (!materialized.ok) return materialized;
    for (const change of materialized.data.writes.changes) {
      const existing = changes.get(change.path);
      if (existing !== undefined && canonical(existing) !== canonical(change)) {
        return resultFailure(
          "SOURCE_INVALID",
          `version maintenance produced conflicting writes for ${change.path}`,
          { file: change.path },
        );
      }
      changes.set(change.path, change);
    }
  }
  const baseline = snapshots[0];
  if (baseline === undefined) {
    return resultFailure("INTERNAL_ERROR", "baseline maintenance snapshot was not captured");
  }
  const projected = snapshotStoredGraph(baseline.semantic);
  if (!projected.ok) return projected;
  const revisionHash = createHash("sha256").update("ait-specgraph-new-sync/1\0", "utf8");
  for (const version of versions) revisionHash.update(`version\0${version}\0`, "utf8");
  for (const snapshot of snapshots) {
    revisionHash.update(
      `${graphVersionLabel(snapshot.semantic.version)}\0${snapshot.revision}\0`,
      "utf8",
    );
  }
  for (const source of inventorySources) {
    revisionHash.update(`${source.path}\0${source.state.state}\0`, "utf8");
    if (source.state.state === "loaded") revisionHash.update(source.state.sha256, "utf8");
  }
  return resultSuccess({
    graph: projected.data,
    writes: {
      scope: { root: project.cwd },
      changes: [...changes.values()].sort((left, right) => compareStr(left.path, right.path)),
    },
    sourceRevision: revisionHash.digest("hex"),
    before: snapshots,
    inventorySources,
    versions: [...versions],
  });
}

async function commitSyncWrites(input: {
  project: Protocol.ProjectContext;
  sourceRevision: Protocol.Sha256;
  writes: Foundation.WriteSet;
  revalidate: () => Protocol.AsyncResult<{ revision: Protocol.Sha256 }>;
}): Protocol.AsyncResult<null> {
  if (input.writes.changes.length === 0) return resultSuccess(null);
  if (!SHA256_PATTERN.test(input.sourceRevision)) {
    return resultFailure("SOURCE_INVALID", "sync source revision is not a SHA-256 digest");
  }
  const requestFingerprint = writeSetFingerprint(input.writes);
  const mutationId = `specgraph-sync-${createHash("sha256")
    .update(`${input.sourceRevision}\0${requestFingerprint}`, "utf8")
    .digest("hex")}`;
  const purpose = "spec.apply";
  const prepared = await prepareMutation({
    project: input.project,
    mutationId,
    requestFingerprint,
    intent: {
      version: { kind: "baseline" },
      purpose,
      sourceRevision: input.sourceRevision,
    },
    fileSets: [input.writes],
  });
  if (!prepared.ok) return prepared;
  const approval: Foundation.OperationApproval = {
    project: input.project,
    version: { kind: "baseline" },
    purpose,
    expectedRevision: input.sourceRevision,
    grants: prepared.data.executionUses.map((use) => use.grant),
  };
  const executed = await withVerifiedOperation<null>({
    authorize: async () => resultSuccess(approval),
    revalidate: async () => input.revalidate(),
    execute: async (operation) => {
      const outcome = await executeMutation({ operation, plan: prepared.data });
      if (!outcome.ok) return outcome;
      if (outcome.data.status === "completed") return resultSuccess(null);
      return resultFailure(
        "WRITE_FAILED",
        `specgraph maintenance ended ${outcome.data.status}`,
        {
          effect: outcome.data.status === "rolled-back" ? "rolled-back" : "partial",
          recoveryId: outcome.data.recoveryId,
          retryable: outcome.data.status === "rolled-back",
        },
      );
    },
  });
  return executed;
}

/**
 * Explicit graph maintenance. New storage is materialized only from a verified
 * semantic/mutation snapshot. Legacy storage is rebuilt from actual indexes,
 * preserving every supported explicit edge and rejecting unknown/dangling
 * authority. All writes execute as one finite, revalidated transaction.
 */
export async function syncSpecgraph(input: {
  project: Protocol.ProjectContext;
}): Protocol.AsyncResult<{ graph: Specs.StoredGraph }> {
  try {
    const record = plainDataRecord(input);
    if (
      record === null ||
      !Object.hasOwn(record, "project") ||
      Object.keys(record).some((key) => key !== "project")
    ) {
      return resultFailure("USAGE_ERROR", "syncSpecgraph input requires only project", {
        field: "input",
      });
    }
    const project = canonicalProjectContext(record.project);
    if (!project.ok) return project;
    const profile = await detectProjectProfile(project.data);
    if (!profile.ok) return profile;

    if (profile.data === "spec-evolution/1") {
      const planned = await planNewSync(project.data);
      if (!planned.ok) return planned;
      const committed = await commitSyncWrites({
        project: project.data,
        sourceRevision: planned.data.sourceRevision,
        writes: planned.data.writes,
        revalidate: async () => revalidateNewSync(planned.data),
      });
      if (!committed.ok) return committed;
      const semantic = await readSpecSnapshot({
        project: project.data,
        version: { kind: "baseline" },
      });
      if (!semantic.ok) return semantic;
      const projected = snapshotStoredGraph(semantic.data);
      return projected.ok ? resultSuccess({ graph: projected.data }) : projected;
    }

    const planned = await planLegacySync(project.data);
    if (!planned.ok) return planned;
    const committed = await commitSyncWrites({
      project: project.data,
      sourceRevision: planned.data.sourceRevision,
      writes: planned.data.writes,
      revalidate: async () => revalidateLegacySync(project.data, planned.data),
    });
    if (!committed.ok) return committed;
    const stored = await readStoredGraph({ project: project.data });
    return stored;
  } catch (error) {
    return caughtFailure(error, "syncSpecgraph failed");
  }
}

/** Pure empty semantic state plus the finite first materialization write set. */
export function emptySpecState(input: {
  project: Protocol.ProjectContext;
}): Protocol.Result<{ snapshot: Specs.Snapshot; writes: Foundation.WriteSet }> {
  const record = plainDataRecord(input);
  if (
    record === null ||
    !Object.hasOwn(record, "project") ||
    Object.keys(record).some((key) => key !== "project")
  ) {
    return resultFailure("USAGE_ERROR", "emptySpecState input requires only project", {
      field: "input",
    });
  }
  const project = canonicalProjectContext(record.project);
  if (!project.ok) return project;
  const version: Protocol.VersionRef = { kind: "baseline" };
  const semanticWithoutRevision: Omit<Specs.Snapshot, "revision"> = {
    profile: "spec-evolution/1",
    project: project.data,
    version,
    chunks: [],
    edges: [],
    documents: [],
    artifacts: [],
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  };
  const semanticRevision = hashSnapshot(semanticWithoutRevision);
  if (!semanticRevision.ok) return semanticRevision;
  const snapshot: Specs.Snapshot = {
    ...semanticWithoutRevision,
    revision: semanticRevision.data,
  };
  const layout: Specs.LayoutView = {
    version,
    documentsRoot: "project-docs/docs",
    graphPath: graphProjectPath(),
    indexPath: indexProjectPath(),
    historyPath: null,
    migrationPath: null,
    retiringPath: "project-docs/.meta/spec-retiring/baseline.json",
  };
  const storageWithoutFingerprint: Omit<Specs.StorageSnapshot, "fingerprint"> = {
    protocol: "spec-storage/1",
    project: project.data,
    layout: { view: layout, profilePath: NEW_PROFILE_PATH },
    completeRoots: [{
      version,
      role: "document",
      root: layout.documentsRoot,
      filePaths: [],
    }],
    entries: [
      {
        path: layout.graphPath,
        key: { role: "graph", version, file: null },
        state: "absent",
      },
      {
        path: layout.indexPath,
        key: { role: "index", version, file: null },
        state: "absent",
      },
      {
        path: layout.retiringPath,
        key: { role: "retiring", version, file: null },
        state: "absent",
      },
      {
        path: NEW_PROFILE_PATH,
        key: { role: "profile", version: null, file: null },
        state: "absent",
      },
    ],
  };
  const storageFingerprint = hashStorage(storageWithoutFingerprint);
  if (!storageFingerprint.ok) return storageFingerprint;
  const storage: Specs.StorageSnapshot = {
    ...storageWithoutFingerprint,
    fingerprint: storageFingerprint.data,
  };
  const beforeProfileState: Specs.ProfileState = {
    persisted: "legacy-v019",
    view: "spec-evolution/1",
    sourceFingerprint: ZERO_SHA256,
    transition: null,
  };
  const initializedProfileState: Specs.ProfileState = {
    persisted: "spec-evolution/1",
    view: "spec-evolution/1",
    sourceFingerprint: ZERO_SHA256,
    transition: null,
  };
  const mutationWithoutRevision: Omit<Specs.MutationSnapshot, "revision"> = {
    semantic: snapshot,
    storage,
    policy: {
      profile: "spec-evolution/1",
      configuredPolicy: {
        generationReceipts: "report",
        targetFileExistence: "warn",
        derivesResidue: "warn",
        artifactScopes: [],
      },
      strictCore: true,
      fingerprint: ZERO_SHA256,
    },
    profileState: beforeProfileState,
    history: null,
  };
  const mutationRevision = hashMutation(mutationWithoutRevision);
  if (!mutationRevision.ok) return mutationRevision;
  const materialized = materializeSpecStorage({
    before: { ...mutationWithoutRevision, revision: mutationRevision.data },
    after: snapshot,
    history: null,
    profileState: initializedProfileState,
  });
  if (!materialized.ok) return materialized;
  const profileWrite = materialized.data.writes.changes.find(
    (change) => change.path === NEW_PROFILE_PATH,
  );
  if (
    profileWrite === undefined ||
    profileWrite.action !== "write" ||
    profileWrite.before.state !== "absent"
  ) {
    return resultFailure(
      "INTERNAL_ERROR",
      "empty state materialization did not produce a create-only project profile write",
      { file: NEW_PROFILE_PATH },
    );
  }
  return resultSuccess({ snapshot, writes: materialized.data.writes });
}
