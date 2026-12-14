/**
 * [TDD]-model_validator — 规格图合法性的单一权威：六不变式全量校验（供 version
 * confirm/merge 门禁消费）、写时局部门禁（永远非法的关联在落盘前拒绝）、PRD 内容
 * 契约校验与正文关系残留扫描。纯函数模块，零 IO（视图由调用方提供 CombinedView）。
 * 不判定业务内容质量（只查结构契约）；不存储关系（委托 specgraph 域）。
 */

import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseYaml } from "yaml";
import { fingerprint } from "../foundation/hash.js";
import { normalizePath } from "../foundation/io.js";
import type * as Protocol from "../protocol/types.js";
import {
  hashReport,
  hashSnapshot,
  SpecsSnapshotSchema,
  SpecsValidationInputSchema,
} from "../doc-model/schemas.js";
import type { IndexedView, Specs } from "../doc-model/schemas.js";
import {
  createChunkReader,
  parseSpecDocument,
  readChunk,
} from "../doc-model/chunk-parser.js";
import type {
  CombinedView,
  Edge,
  EdgeRel,
  SpecNode,
} from "../specgraph/graph-model.js";

export interface Violation {
  code: string;
  message: string;
  chunkId?: string;
  file?: string;
  enforcement?: "block" | "warn";
}

// ── chunk id 形态（doc-model 契约：[PRD]/[FSD]/[TDD] 前缀 + 可选 :<split名>，保留大写 :TEST）──

type Layer = "prd" | "fsd" | "tdd";

const TREE_RELS: ReadonlySet<string> = new Set([
  "derives",
  "decomposes",
  "details",
]);

function layerOf(chunkId: string): Layer | null {
  const tag = chunkId.slice(0, 5);
  if (tag === "[PRD]") return "prd";
  if (tag === "[FSD]") return "fsd";
  if (tag === "[TDD]") return "tdd";
  return null;
}

function isRootChunk(chunkId: string): boolean {
  return !chunkId.includes(":");
}

function isInternalSplit(chunkId: string): boolean {
  return chunkId.includes(":");
}

/** 验收 split（保留大写 `:TEST`）：自身不接收 derives 边。 */
function isAcceptanceSplit(chunkId: string): boolean {
  return chunkId.endsWith(":TEST");
}

function parentChunkId(chunkId: string): string {
  return chunkId.split(":")[0] as string;
}

/** chunk 所属文档（按 id 结构派生）：<layer>/<根id>.md。 */
function deriveFileOf(chunkId: string): string {
  const layer = layerOf(chunkId);
  const base = parentChunkId(chunkId);
  return layer === null ? `${base}.md` : `${layer}/${base}.md`;
}

function fileOf(view: CombinedView, chunkId: string): string {
  return view.nodes.get(chunkId)?.file ?? deriveFileOf(chunkId);
}

/** TDD 节点上随视图携带的 target_file 声明（未携带视为缺失）。 */
function targetFileOf(node: SpecNode | undefined): string | undefined {
  const value = node?.target_file;
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

/** 枚举已知节点的邻接边；两端均不存在的边须由视图提供方诊断。 */
function allEdges(view: CombinedView): Edge[] {
  const seen = new Set<string>();
  const out: Edge[] = [];
  for (const id of view.nodes.keys()) {
    for (const e of [...view.edgesFrom(id), ...view.edgesTo(id)]) {
      const key = `${e.src}	${e.rel}	${e.dst}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(e);
      }
    }
  }
  return out;
}

/** 只有真实端点、真实结构父与合法类型的树关系可以承载追溯。 */
function isLegalTreeEdge(view: CombinedView, edge: Edge): boolean {
  const { src, dst, rel } = edge;
  if ([src, dst].some((id) =>
    !view.hasNode(id) || (isInternalSplit(id) && !view.hasNode(parentChunkId(id)))
  )) return false;
  if (rel === "derives") {
    return layerOf(src) === "prd" && layerOf(dst) === "fsd" &&
      isRootChunk(src) === isRootChunk(dst) && !isAcceptanceSplit(dst);
  }
  if (rel === "decomposes") {
    return layerOf(src) === "fsd" && isInternalSplit(src) &&
      layerOf(dst) === "fsd" && isRootChunk(dst);
  }
  return rel === "details" && layerOf(src) === "fsd" &&
    isInternalSplit(src) && layerOf(dst) === "tdd";
}

/** TDD 沿 details→decomposes→derives（含 id 结构父通道）上溯是否可达 PRD。 */
function tracesToPrd(view: CombinedView, tddId: string): boolean {
  const seen = new Set<string>();
  const stack: string[] = [tddId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur) || !view.hasNode(cur)) {
      continue;
    }
    seen.add(cur);
    if (layerOf(cur) === "prd" && isRootChunk(cur)) {
      return true;
    }
    for (const e of view.edgesTo(cur)) {
      if (isLegalTreeEdge(view, e)) {
        stack.push(e.src);
      }
    }
    if (isInternalSplit(cur) && view.hasNode(parentChunkId(cur))) {
      stack.push(parentChunkId(cur));
    }
  }
  return false;
}

/** Kahn 拓扑剥叶，返回参与成环的残余节点（字典序）。与 specgraph 同语义，本文件自含避免反向依赖。 */
function kahnResidual(edges: ReadonlyArray<readonly [string, string]>): string[] {
  const nodes = new Set<string>();
  const indegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const [src, dst] of edges) {
    nodes.add(src);
    nodes.add(dst);
    indegree.set(dst, (indegree.get(dst) ?? 0) + 1);
    if (!indegree.has(src)) {
      indegree.set(src, 0);
    }
    const list = outgoing.get(src);
    if (list) {
      list.push(dst);
    } else {
      outgoing.set(src, [dst]);
    }
  }
  const queue: string[] = [];
  for (const n of nodes) {
    if ((indegree.get(n) ?? 0) === 0) {
      queue.push(n);
    }
  }
  const removed = new Set<string>();
  while (queue.length > 0) {
    const n = queue.pop()!;
    if (removed.has(n)) {
      continue;
    }
    removed.add(n);
    for (const m of outgoing.get(n) ?? []) {
      const d = (indegree.get(m) ?? 0) - 1;
      indegree.set(m, d);
      if (d === 0) {
        queue.push(m);
      }
    }
  }
  return [...nodes].filter((n) => !removed.has(n)).sort();
}

// ── 六不变式全量校验 ──

/**
 * ①每 PRD 根 derives 恰 1（PRD_FSD_LINK_NOT_UNIQUE）②每 TDD details 父恰 1
 * （TDD_MULTI_PARENT）且必有 target_file（TDD_TARGET_FILE_REQUIRED）③target_file
 * 归一化后唯一（DUPLICATE_TARGET_FILE）④全部边端点存在（MISSING_ENDPOINT）⑤除
 * PRD 根外无孤儿（ORPHAN_CHUNK）⑥每 TDD 沿 details→decomposes→derives
 * 可达 PRD（TRACE_BROKEN）；树关系+id 结构通道 Kahn 判环（SPEC_CYCLE，depends_on
 * 环不判）。六条逐条独立判定、违例聚合返回；空视图零违例（合法）。
 */
export function validateInvariants(view: CombinedView): Violation[] {
  const violations: Violation[] = [];
  const chunkIds = [...view.nodes.keys()].filter((id) => layerOf(id) !== null);
  const edges = allEdges(view);

  // ④ 全部边端点存在
  for (const e of edges) {
    for (const endpoint of [e.src, e.dst]) {
      if (!view.hasNode(endpoint)) {
        violations.push({
          code: "MISSING_ENDPOINT",
          message: `边端点不存在：${endpoint}（${e.src} -[${e.rel}]-> ${e.dst}）`,
          chunkId: endpoint,
          file: deriveFileOf(endpoint),
        });
      }
    }
  }

  // ① 每 PRD 根 derives 恰 1（PRD 需求 split 的 M:N derives 不受此约束）
  for (const id of chunkIds) {
    if (layerOf(id) !== "prd" || !isRootChunk(id)) {
      continue;
    }
    const targets = [
      ...new Set(view.edgesFrom(id, "derives")
        .filter((e) => view.hasNode(e.dst) && layerOf(e.dst) === "fsd" && isRootChunk(e.dst))
        .map((e) => e.dst)),
    ].sort();
    if (targets.length !== 1) {
      violations.push({
        code: "PRD_FSD_LINK_NOT_UNIQUE",
        message: `PRD 根 ${id} 的 derives 关联应为恰 1 个 FSD，实际 ${targets.length}：${targets.join(", ") || "（无）"}`,
        chunkId: id,
        file: fileOf(view, id),
      });
    }
  }

  // ② 每 TDD details 父恰 1 且必有 target_file
  for (const id of chunkIds) {
    if (layerOf(id) !== "tdd") {
      continue;
    }
    const parents = [
      ...new Set(view.edgesTo(id, "details")
        .filter((e) => isLegalTreeEdge(view, e))
        .map((e) => e.src)),
    ].sort();
    if (parents.length !== 1) {
      violations.push({
        code: "TDD_MULTI_PARENT",
        message: `TDD ${id} 的 details 父应为恰 1 个，实际 ${parents.length}：${parents.join(", ") || "（无）"}`,
        chunkId: id,
        file: fileOf(view, id),
      });
    }
    if (targetFileOf(view.nodes.get(id)) === undefined) {
      violations.push({
        code: "TDD_TARGET_FILE_REQUIRED",
        message: `TDD ${id} 未声明 target_file`,
        chunkId: id,
        file: fileOf(view, id),
      });
    }
  }

  // ③ target_file 归一化后唯一
  violations.push(...validateTargetFileUniqueness(view));

  // id 结构通道：根 → 内部 split
  const structuralChildren = new Map<string, string[]>();
  for (const id of chunkIds) {
    if (isInternalSplit(id)) {
      const parent = parentChunkId(id);
      if (!view.hasNode(parent)) continue;
      const list = structuralChildren.get(parent);
      if (list) {
        list.push(id);
      } else {
        structuralChildren.set(parent, [id]);
      }
    }
  }

  // ⑤ 仅 PRD 根豁免；其余须自真实 PRD 根沿合法树关系+结构通道可达
  const reachable = new Set<string>();
  const queue: string[] = [];
  for (const id of chunkIds) {
    if (layerOf(id) === "prd" && isRootChunk(id)) {
      reachable.add(id);
      queue.push(id);
    }
  }
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const next: string[] = [...(structuralChildren.get(cur) ?? [])];
    for (const e of view.edgesFrom(cur)) {
      if (isLegalTreeEdge(view, e)) {
        next.push(e.dst);
      }
    }
    for (const n of next) {
      if (reachable.has(n) || !view.hasNode(n) || layerOf(n) === null) {
        continue;
      }
      reachable.add(n);
      queue.push(n);
    }
  }
  for (const id of [...chunkIds].sort()) {
    if (reachable.has(id)) {
      continue;
    }
    violations.push({
      code: "ORPHAN_CHUNK",
      message: `孤儿 chunk（自任一 PRD 沿树关系不可达）：${id}`,
      chunkId: id,
      file: fileOf(view, id),
    });
  }

  // ⑥ 每 TDD 沿 details→decomposes→derives 可达 PRD
  for (const id of chunkIds) {
    if (layerOf(id) !== "tdd") {
      continue;
    }
    if (!tracesToPrd(view, id)) {
      violations.push({
        code: "TRACE_BROKEN",
        message: `TDD 沿 details→decomposes→derives 不可达 PRD：${id}`,
        chunkId: id,
        file: fileOf(view, id),
      });
    }
  }

  // 树关系+id 结构通道 Kahn 判环（depends_on 环不判，设计如此）
  const treeEdges: Array<readonly [string, string]> = [];
  for (const e of edges) {
    if (TREE_RELS.has(e.rel) && view.hasNode(e.src) && view.hasNode(e.dst)) {
      treeEdges.push([e.src, e.dst]);
    }
  }
  for (const [root, splits] of structuralChildren) {
    for (const split of splits) {
      treeEdges.push([root, split]);
    }
  }
  const residual = kahnResidual(treeEdges);
  if (residual.length > 0) {
    violations.push({
      code: "SPEC_CYCLE",
      message: `树关系+id 结构通道成环：${residual.join(", ")}`,
    });
  }

  // 写时与全图共用类型、唯一父与整份 FSD 的子类型规则。
  for (const edge of edges) {
    if (TREE_RELS.has(edge.rel) || edge.rel === "depends_on") {
      violations.push(...checkEdgeWrite(view, edge.src, edge.dst, edge.rel as EdgeRel));
    }
  }
  return violations.filter((violation, index) => violations.findIndex((other) =>
    other.code === violation.code && other.chunkId === violation.chunkId &&
    other.file === violation.file
  ) === index);
}

// ── 写时局部门禁 ──

/** FSD 根唯一上游、整份 FSD 的所有 split 不混合子 FSD 与 TDD。 */
function checkFsdStructure(
  view: CombinedView,
  src: string,
  dst: string,
  rel: EdgeRel,
): Violation[] {
  const violations: Violation[] = [];
  const candidate: Edge = { src, dst, rel, metadata: {} };
  if (layerOf(dst) === "fsd" && isRootChunk(dst) &&
    (rel === "derives" || rel === "decomposes")) {
    const parents = [...new Set([...view.edgesTo(dst), candidate]
      .filter((edge) => isLegalTreeEdge(view, edge))
      .map((edge) => edge.src))].sort();
    if (parents.length > 1) {
      violations.push({
        code: "FSD_MULTI_PARENT",
        message: `FSD 根 ${dst} 须有唯一上游，实际：${parents.join(", ")}`,
        chunkId: dst,
        file: fileOf(view, dst),
      });
    }
  }
  if (layerOf(src) === "fsd" && isInternalSplit(src) &&
    (rel === "decomposes" || rel === "details")) {
    const root = parentChunkId(src);
    const children = [...allEdges(view), candidate].filter((edge) =>
      parentChunkId(edge.src) === root && isInternalSplit(edge.src) &&
      isLegalTreeEdge(view, edge));
    if (children.some((edge) => edge.rel === "decomposes") &&
      children.some((edge) => edge.rel === "details")) {
      violations.push({
        code: "FSD_MIXED_CHILDREN",
        message: `FSD 文档 ${root} 的 split 不得同时分解子 FSD 与细化 TDD（含 :TEST）`,
        chunkId: root,
        file: fileOf(view, root),
      });
    }
  }
  return violations;
}

/**
 * 写时局部门禁（落盘前拒绝永远非法的关联）：幽灵端点（MISSING_ENDPOINT）；按 rel
 * 校验端点类型——derives: PRD→FSD（:TEST 与 FSD 根不是需求级 derives 合法目标，
 * DERIVES_ILLEGAL_TARGET；PRD 根→FSD 根的 1:1 派生除外）、decomposes: FSD split→FSD
 * 根、details: FSD split→TDD、depends_on: 同父兄弟 split；基数——TDD 第二父
 * （TDD_MULTI_PARENT）、PRD 第二 FSD（PRD_FSD_LINK_NOT_UNIQUE）。全局完备性
 * （孤儿/断链/成环）归 validateInvariants，建设中的图合法地暂违，不在此判。
 */
export function checkEdgeWrite(
  view: CombinedView,
  src: string,
  dst: string,
  rel: EdgeRel,
): Violation[] {
  const violations: Violation[] = [];
  if (!view.hasNode(src)) {
    violations.push({
      code: "MISSING_ENDPOINT",
      message: `边源端点不存在：${src}`,
      chunkId: src,
      file: deriveFileOf(src),
    });
  }
  if (!view.hasNode(dst)) {
    violations.push({
      code: "MISSING_ENDPOINT",
      message: `边目标端点不存在：${dst}`,
      chunkId: dst,
      file: deriveFileOf(dst),
    });
  }
  for (const endpoint of [src, dst]) {
    const root = parentChunkId(endpoint);
    if (isInternalSplit(endpoint) && !view.hasNode(root)) {
      violations.push({
        code: "MISSING_ENDPOINT",
        message: `split 的所属根不存在：${root}（${endpoint}）`,
        chunkId: root,
        file: deriveFileOf(root),
      });
    }
  }
  if (violations.length > 0) {
    return violations;
  }

  const srcLayer = layerOf(src);
  const dstLayer = layerOf(dst);

  if (rel === "derives") {
    if (srcLayer !== "prd" || dstLayer !== "fsd") {
      violations.push({
        code: "INVALID_DERIVES",
        message: `derives 端点类型非法（应为 PRD→FSD）：${src} -[derives]-> ${dst}`,
        chunkId: src,
        file: fileOf(view, src),
      });
      return violations;
    }
    if (isAcceptanceSplit(dst) || isRootChunk(src) !== isRootChunk(dst)) {
      violations.push({
        code: "DERIVES_ILLEGAL_TARGET",
        message: `derives 非法目标：${dst}（PRD 根仅派生 FSD 根；PRD 需求仅映射非 :TEST 的 FSD split）`,
        chunkId: dst,
        file: fileOf(view, dst),
      });
    }
    if (isRootChunk(src) && isRootChunk(dst)) {
      const others = view
        .edgesFrom(src, "derives")
        .map((e) => e.dst)
        .filter((d) => d !== dst && view.hasNode(d) && layerOf(d) === "fsd" && isRootChunk(d))
        .sort();
      if (others.length > 0) {
        violations.push({
          code: "PRD_FSD_LINK_NOT_UNIQUE",
          message: `PRD ${src} 已 derives ${others.join(", ")}，拒绝第二 FSD：${dst}`,
          chunkId: src,
          file: fileOf(view, src),
        });
      }
    }
    violations.push(...checkFsdStructure(view, src, dst, rel));
    return violations;
  }

  if (rel === "decomposes") {
    if (srcLayer !== "fsd" || dstLayer !== "fsd") {
      violations.push({
        code: "INVALID_DECOMPOSES_TYPES",
        message: `decomposes 端点类型非法（应为 FSD split→FSD 根）：${src} -[decomposes]-> ${dst}`,
        chunkId: src,
        file: fileOf(view, src),
      });
    } else if (!isInternalSplit(src) || !isRootChunk(dst)) {
      violations.push({
        code: "INVALID_FSD_DECOMPOSES",
        message: `decomposes 应连接父 FSD split 与子 FSD 根：${src} -[decomposes]-> ${dst}`,
        chunkId: src,
        file: fileOf(view, src),
      });
    }
    if (violations.length === 0) {
      violations.push(...checkFsdStructure(view, src, dst, rel));
    }
    return violations;
  }

  if (rel === "details") {
    if (srcLayer !== "fsd" || !isInternalSplit(src) || dstLayer !== "tdd") {
      violations.push({
        code: "INVALID_DETAILS",
        message: `details 端点类型非法（应为 FSD split→TDD）：${src} -[details]-> ${dst}`,
        chunkId: src,
        file: fileOf(view, src),
      });
      return violations;
    }
    const others = view
      .edgesTo(dst, "details")
      .filter((e) => isLegalTreeEdge(view, e))
      .map((e) => e.src)
      .filter((s) => s !== src)
      .sort();
    if (others.length > 0) {
      violations.push({
        code: "TDD_MULTI_PARENT",
        message: `TDD ${dst} 已有 details 父 ${others.join(", ")}，拒绝第二父：${src}`,
        chunkId: dst,
        file: fileOf(view, dst),
      });
    }
    violations.push(...checkFsdStructure(view, src, dst, rel));
    const target = targetFileOf(view.nodes.get(dst));
    if (target !== undefined) {
      const targetViolations = validateTargetFileUniqueness(view);
      const invalid = targetViolations.filter((violation) =>
        violation.code === "INVALID_TARGET_FILE" && violation.chunkId === dst);
      if (invalid.length > 0) {
        violations.push(...invalid);
      } else {
        const normalized = normalizeTargetFile(target);
        violations.push(...targetViolations.filter((violation) =>
          violation.code === "DUPLICATE_TARGET_FILE" && violation.file === normalized));
      }
    }
    return violations;
  }

  // depends_on：同父兄弟 split
  if (srcLayer !== "fsd" || dstLayer !== "fsd") {
    violations.push({
      code: "INVALID_DEPENDS_ON_TYPES",
      message: `depends_on 端点类型非法（应为 FSD split 之间）：${src} -[depends_on]-> ${dst}`,
      chunkId: src,
      file: fileOf(view, src),
    });
  } else if (!isInternalSplit(src) || !isInternalSplit(dst)) {
    violations.push({
      code: "DEPENDS_ON_ROOT_CHUNK",
      message: `depends_on 端点须为 FSD split，不得指向根 chunk：${src} -[depends_on]-> ${dst}`,
      chunkId: src,
      file: fileOf(view, src),
    });
  } else if (src === dst) {
    violations.push({
      code: "DEPENDS_ON_SELF",
      message: `depends_on 不得引用自身：${src}`,
      chunkId: src,
      file: fileOf(view, src),
    });
  } else if (parentChunkId(src) !== parentChunkId(dst)) {
    violations.push({
      code: "DEPENDS_ON_CROSS_LEVEL",
      message: `depends_on 须连接同父兄弟 split：${src} -[depends_on]-> ${dst}`,
      chunkId: src,
      file: fileOf(view, src),
    });
  }
  return violations;
}

// ── target_file 归一化与唯一性 ──

/** 词法归一化项目相对路径；不访问文件系统或解析 symlink。 */
export function normalizeTargetFile(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const path = value.replace(/\\/g, "/");
  const normalized = posix.normalize(path);
  if (path.includes("\0") || path.startsWith("/") || /^[a-z]:/i.test(path) ||
    /^[a-z]:/i.test(normalized) || normalized === "." ||
    normalized === ".." || normalized.startsWith("../")) {
    throw Object.assign(new Error(`target_file 必须是项目内文件的相对路径：${value}`), {
      code: "INVALID_TARGET_FILE",
    });
  }
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** ③ 制品恰 1 TDD 持有：target_file 归一化后撞车即 DUPLICATE_TARGET_FILE。 */
export function validateTargetFileUniqueness(view: CombinedView): Violation[] {
  const violations: Violation[] = [];
  const byTarget = new Map<string, string[]>();
  for (const [id, node] of view.nodes) {
    if (layerOf(id) !== "tdd") {
      continue;
    }
    const target = targetFileOf(node);
    if (target === undefined) {
      continue; // 缺失归 TDD_TARGET_FILE_REQUIRED，不在此重复报告
    }
    let normalized: string;
    try {
      normalized = normalizeTargetFile(target);
    } catch (error) {
      violations.push({
        code: "INVALID_TARGET_FILE",
        message: error instanceof Error ? error.message : String(error),
        chunkId: id,
        file: target,
      });
      continue;
    }
    const owners = byTarget.get(normalized);
    if (owners) {
      owners.push(id);
    } else {
      byTarget.set(normalized, [id]);
    }
  }
  for (const [target, owners] of [...byTarget.entries()].sort()) {
    const unique = [...new Set(owners)].sort();
    if (unique.length > 1) {
      violations.push({
        code: "DUPLICATE_TARGET_FILE",
        message: `target_file 归一化后撞车：${target} 由多个 TDD 持有：${unique.join(", ")}`,
        chunkId: unique[0] as string,
        file: target,
      });
    }
  }
  return violations;
}

// ── 内容契约与正文关系残留 ──

const USER_STORY_RE = /^[ \t]*\*\*用户故事[:：]\*\*/m;
const ACCEPTANCE_HEADING_RE = /^(#{2,6})[ \t]*验收标准[ \t]*\r?$/m;
const ACCEPTANCE_ITEM_RE = /^\s*\d+[a-z]?\.\s+\S/m;

/**
 * PRD 需求 chunk（`[PRD]-<root>:<slug>` 内部 split）必须含 `**用户故事:**` 行与带
 * 编号条目的验收标准小节（空壳小节不视为满足契约），缺则
 * PRD_REQUIREMENT_CONTRACT_VIOLATION。PRD 根 chunk 不受本契约约束（根承载
 * 概述/范围/目标，不写验收标准）。
 */
export function scanPrdRequirementContract(
  chunkId: string,
  content: string,
): Violation[] {
  if (!chunkId.startsWith("[PRD]-") || !isInternalSplit(chunkId)) {
    return [];
  }
  const missing: string[] = [];
  if (!USER_STORY_RE.test(content)) {
    missing.push("用户故事");
  }
  const heading = ACCEPTANCE_HEADING_RE.exec(content);
  if (heading === null) {
    missing.push("验收标准");
  } else {
    const remainder = content.slice(heading.index + heading[0].length);
    const nextSection = new RegExp("^#{1," + heading[1]!.length + "}[ \t]+\\S", "m");
    const section = remainder.split(nextSection, 1)[0] ?? "";
    if (!ACCEPTANCE_ITEM_RE.test(section)) {
      missing.push("验收标准条目");
    }
  }
  if (missing.length === 0) {
    return [];
  }
  return [
    {
      code: "PRD_REQUIREMENT_CONTRACT_VIOLATION",
      message: `PRD 需求 chunk ${chunkId} 缺：${missing.join("、")}（须含 **用户故事:** 行与带编号条目的验收标准小节）`,
      chunkId,
    },
  ];
}

const REL_COMMENT_RE = /<!--\s*@(ref|extract)\b[\s\S]*?-->/g;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const REL_DECL_KEY_RE = /^(?:depends_on|derives)\s*:/m;
const ALL_REL_DECL_KEY_RE = /^(?:derives|decomposes|details|depends_on)\s*:/m;
const TARGET_DECLARATION_RE = /^ {0,3}(?:target_file|"target_file"|'target_file')\s*:/m;
const TARGET_DECLARATION_RE_WITH_VALUE = /^ {0,3}(?:target_file|"target_file"|'target_file')[ \t]*:[^\r\n]*/gm;

/** 同长反引号才闭合；未闭合 span 不遮蔽正文，也不跨过段落或围栏边界。 */
function maskInlineCodeSpans(content: string): string {
  const tokens = /\\[\\`]|<!--[\s\S]*?-->|`+/g;
  const closers = /`+|\n[ \t]*\n/g;
  const parts: string[] = [];
  let copiedThrough = 0;
  for (let token = tokens.exec(content); token !== null; token = tokens.exec(content)) {
    if (token[0][0] !== "`") continue;
    closers.lastIndex = tokens.lastIndex;
    let closing = closers.exec(content);
    while (closing !== null && closing[0][0] === "`" &&
      closing[0].length !== token[0].length) {
      closing = closers.exec(content);
    }
    if (closing === null || closing[0][0] !== "`") continue;
    parts.push(content.slice(copiedThrough, token.index), " ");
    copiedThrough = closers.lastIndex;
    tokens.lastIndex = copiedThrough;
  }
  parts.push(content.slice(copiedThrough));
  return parts.join("");
}

/** 普通 YAML 的嵌套同名字段不是关系声明；语法坏的声明仍交由调用方拒绝。 */
function isRelationDeclaration(content: string, allRelations: boolean): boolean {
  try {
    const value: unknown = parseYaml(content, { logLevel: "silent" });
    const keys = allRelations
      ? ["derives", "decomposes", "details", "depends_on"]
      : ["derives", "depends_on"];
    return value !== null && typeof value === "object" && !Array.isArray(value) &&
      keys.some((key) => Object.hasOwn(value, key));
  } catch {
    return (allRelations ? ALL_REL_DECL_KEY_RE : REL_DECL_KEY_RE).test(content);
  }
}

/**
 * 正文关系残留扫描：内容含 `@ref`/`@extract` 注释，或（非 fsd 层的）```yaml
 * depends_on:/derives: 声明块 → MARKDOWN_CONTAINS_RELATION（拒于落盘之前；关系
 * 只经四出生地建边，FSD 层声明块由创建方解析建边后剥离，正文零关系声明）。
 */
function scanContentRelationsWithPolicy(
  content: string,
  kind: "prd" | "fsd" | "tdd",
  allowFsdDeclarations: boolean,
  allRelations: boolean,
): Violation[] {
  const violations: Violation[] = [];
  const prose: string[] = [];
  const yamlBlocks: string[] = [];
  let fence: { marker: string; length: number; yaml: boolean; lines: string[] } | null = null;
  for (const line of content.split(/\r?\n/)) {
    const match = FENCE_RE.exec(line);
    if (fence !== null) {
      if (match !== null && match[1]![0] === fence.marker &&
        match[1]!.length >= fence.length && match[2]!.trim() === "") {
        if (fence.yaml) yamlBlocks.push(fence.lines.join("\n"));
        fence = null;
      } else if (fence.yaml) {
        fence.lines.push(line);
      }
      continue;
    }
    if (match !== null && (match[1]![0] !== "`" || !match[2]!.includes("`"))) {
      fence = {
        marker: match[1]![0]!,
        length: match[1]!.length,
        yaml: /^yaml(?:[ \t].*)?$/i.test(match[2]!.trim()),
        lines: [],
      };
      prose.push("");
      continue;
    }
    prose.push(line);
  }
  if (fence?.yaml) yamlBlocks.push(fence.lines.join("\n"));
  const comments = [...maskInlineCodeSpans(prose.join("\n")).matchAll(REL_COMMENT_RE)];
  const hasRef = comments.some((match) => match[1] === "ref");
  const hasExtract = comments.some((match) => match[1] === "extract");
  if (hasRef) {
    violations.push({
      code: "MARKDOWN_CONTAINS_RELATION",
      message: "正文不得含 @ref 注释（关系只存于 SpecGraph，正文零关系声明）",
    });
  }
  if (hasExtract) {
    violations.push({
      code: "MARKDOWN_CONTAINS_RELATION",
      message: "正文不得含 @extract 注释（关系只存于 SpecGraph，正文零关系声明）",
    });
  }
  if (!allowFsdDeclarations) {
    for (const block of yamlBlocks) {
      if (isRelationDeclaration(block, allRelations)) {
        const names = allRelations
          ? "derives/decomposes/details/depends_on"
          : "depends_on/derives";
        violations.push({
          code: "MARKDOWN_CONTAINS_RELATION",
          message: kind === "fsd"
            ? `已存储 FSD 正文不得残留 ${names} 声明块`
            : `非 FSD 层（${kind}）正文不得含 ${names} 声明块`,
        });
        break;
      }
    }
  }
  return violations;
}

export function scanContentRelations(
  content: string,
  kind: "prd" | "fsd" | "tdd",
): Violation[] {
  return scanContentRelationsWithPolicy(content, kind, kind === "fsd", false);
}

// ── spec-evolution/1 纯语义校验 ──

const SHA256_RE = /^[0-9a-f]{64}$/;
const SIMPLE_NAME_RE = /^[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$/;
const STAGE_RANK: Readonly<Record<Specs.ValidationInput["stage"], number>> = {
  prd: 0,
  fsd: 1,
  tdd: 2,
  codegen: 3,
  final: 4,
};

interface IssueInput {
  code: string;
  message: string;
  severity?: Protocol.Issue["severity"] | undefined;
  file?: string | undefined;
  chunk?: Protocol.ChunkId | undefined;
  field?: string | undefined;
  line?: number | undefined;
}

interface SpecIndexes {
  chunks: Map<Protocol.ChunkId, Specs.NodeFact>;
  documents: Map<Protocol.SpecFile, Specs.DocumentSnapshot>;
  documentFiles: ReadonlySet<Protocol.SpecFile>;
  chunksByFile: Map<Protocol.SpecFile, Specs.NodeFact[]>;
  rootsByFile: Map<Protocol.SpecFile, Specs.NodeFact>;
  outgoing: Map<Protocol.ChunkId, Specs.Edge[]>;
  incoming: Map<Protocol.ChunkId, Specs.Edge[]>;
  structuralOutgoing: Map<Protocol.ChunkId, Set<Protocol.ChunkId>>;
  structuralIncoming: Map<Protocol.ChunkId, Set<Protocol.ChunkId>>;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function makeIssue(input: IssueInput): Protocol.Issue {
  const result: Protocol.Issue = {
    code: input.code,
    message: input.message,
    severity: input.severity ?? "block",
  };
  if (input.file !== undefined) result.file = input.file;
  if (input.chunk !== undefined) result.chunk = input.chunk;
  if (input.field !== undefined) result.field = input.field;
  if (input.line !== undefined) result.line = input.line;
  return result;
}

function sortAndDedupeIssues(issues: Protocol.Issue[]): Protocol.Issue[] {
  const sorted = [...issues].sort((left, right) =>
    compareText(left.severity, right.severity) ||
    compareText(left.code, right.code) ||
    compareText(left.file ?? "", right.file ?? "") ||
    compareText(left.chunk ?? "", right.chunk ?? "") ||
    compareText(left.field ?? "", right.field ?? "") ||
    (left.line ?? -1) - (right.line ?? -1) ||
    compareText(left.message, right.message)
  );
  const seen = new Set<string>();
  return sorted.filter((issue) => {
    const key = JSON.stringify([
      issue.severity,
      issue.code,
      issue.file ?? null,
      issue.chunk ?? null,
      issue.field ?? null,
      issue.line ?? null,
      issue.message,
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function specFailure(
  code: Protocol.ErrorCode,
  error: string,
  issues: Protocol.Issue[] = [],
): Protocol.Failure {
  if (issues.length === 0) return { ok: false, code, error };
  return {
    ok: false,
    code,
    error,
    details: {
      issues: sortAndDedupeIssues(issues),
      retryable: false,
      effect: "none",
    },
  };
}

function zodFailureIssues(
  prefix: string,
  error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> },
): Protocol.Issue[] {
  return error.issues.map((item) => makeIssue({
    code: "SPEC_INVALID",
    message: item.message,
    field: [prefix, ...item.path.map(String)].join("."),
  }));
}

function readSpecInput(input: {
  snapshot: Specs.Snapshot;
  validation: Specs.ValidationInput;
}): Protocol.Result<{ snapshot: Specs.Snapshot; validation: Specs.ValidationInput }> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return specFailure("SPEC_INVALID", "validateSpec input must be an object.");
  }
  const keys = Object.keys(input);
  if (keys.length !== 2 || keys.some((key) => key !== "snapshot" && key !== "validation")) {
    return specFailure(
      "SPEC_INVALID",
      "validateSpec input requires only snapshot and validation.",
    );
  }
  const snapshot = SpecsSnapshotSchema.safeParse(input.snapshot);
  const validation = SpecsValidationInputSchema.safeParse(input.validation);
  if (!snapshot.success || !validation.success) {
    const issues: Protocol.Issue[] = [];
    if (!snapshot.success) issues.push(...zodFailureIssues("snapshot", snapshot.error));
    if (!validation.success) issues.push(...zodFailureIssues("validation", validation.error));
    return specFailure("SPEC_INVALID", "validateSpec input failed strict schema validation.", issues);
  }
  return {
    ok: true,
    data: {
      snapshot: snapshot.data,
      validation: validation.data,
    },
  };
}

function sameVersionRef(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind &&
    (left.kind === "baseline" || (right.kind === "version" && left.id === right.id));
}

function addMapValue<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

function addMapSet<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  const values = map.get(key);
  if (values) values.add(value);
  else map.set(key, new Set([value]));
}

function edgeKey(edge: Pick<Specs.Edge, "rel" | "src" | "dst">): string {
  return `${edge.rel}\u0000${edge.src}\u0000${edge.dst}`;
}

function setEquals<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

function duplicateValues(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    else seen.add(value);
  }
  return [...duplicates].sort(compareText);
}

function stageCloses(
  validation: Specs.ValidationInput,
  ownerRequired: boolean,
  closeAt: Specs.ValidationInput["stage"],
): Protocol.Issue["severity"] {
  const current = STAGE_RANK[validation.stage];
  const threshold = STAGE_RANK[closeAt];
  if (validation.stage === "final" || !validation.pendingAllowed || current > threshold ||
    (current === threshold && ownerRequired)) {
    return "block";
  }
  return "warning";
}

function layerPrefix(layer: Protocol.Layer): "PRD" | "FSD" | "TDD" {
  return layer === "prd" ? "PRD" : layer === "fsd" ? "FSD" : "TDD";
}

function fileLayer(file: string): Protocol.Layer | null {
  if (file.startsWith("prd/")) return "prd";
  if (file.startsWith("fsd/")) return "fsd";
  if (file.startsWith("tdd/")) return "tdd";
  return null;
}

function expectedSpecFile(root: Specs.NodeFact): Protocol.SpecFile {
  return `${root.layer}/${root.id}.md`;
}

function rootName(id: string, layer: Protocol.Layer): string | null {
  const prefix = `[${layerPrefix(layer)}]-`;
  return id.startsWith(prefix) ? id.slice(prefix.length) : null;
}

function splitName(id: string): string | null {
  const colon = id.indexOf(":");
  return colon < 0 ? null : id.slice(colon + 1);
}

function validRootName(name: string): boolean {
  const parts = name.split("-");
  return parts.length > 0 && parts.every((part) => SIMPLE_NAME_RE.test(part));
}

function validSplitName(name: string): boolean {
  return name === "TEST" || SIMPLE_NAME_RE.test(name);
}

function containsSymbol(content: string, symbol: string): boolean {
  if (symbol.length === 0) return false;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(symbol)) {
    const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^A-Za-z0-9_$])${escaped}([^A-Za-z0-9_$]|$)`).test(content);
  }
  return content.includes(symbol);
}

function hasTestAssertions(content: string, direct: boolean): boolean {
  const testContent = direct ? content.replace(TARGET_DECLARATION_RE_WITH_VALUE, "") : content;
  const body = testContent
    .replace(/<!--\s*@id:[\s\S]*?-->/g, "")
    .replace(/^#{1,6}\s+.*$/gm, "")
    .trim();
  if (body.length === 0) return false;
  return /^(?:\s*(?:[-*+] |\d+[.)]\s+)\S)/m.test(body) ||
    /\b(?:given|when|then|shall|must|should|expect|assert|pass|fail)\b|验收|验证|断言|通过|失败/i.test(body);
}

function uniquePairs(
  pairs: ReadonlyArray<readonly [string, string]>,
): Array<readonly [string, string]> {
  const seen = new Set<string>();
  const result: Array<readonly [string, string]> = [];
  for (const [src, dst] of pairs) {
    const key = `${src}\u0000${dst}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push([src, dst]);
  }
  return result;
}

function collectReachable(
  starts: Iterable<string>,
  outgoing: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const reached = new Set<string>();
  const queue = [...starts];
  while (queue.length > 0) {
    const current = queue.pop()!;
    if (reached.has(current)) continue;
    reached.add(current);
    for (const next of outgoing.get(current) ?? []) {
      if (!reached.has(next)) queue.push(next);
    }
  }
  return reached;
}

function isDescendant(
  descendant: string,
  ancestor: string,
  outgoing: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (descendant === ancestor) return true;
  return collectReachable([ancestor], outgoing).has(descendant);
}

function sameSource(left: Protocol.Source, right: Protocol.Source): boolean {
  return left.file === right.file && left.chunk === right.chunk &&
    sameVersionRef(left.version, right.version) && left.sha256 === right.sha256;
}

function sameChunkRanges(
  left: readonly Specs.ChunkRange[],
  right: readonly Specs.ChunkRange[],
): boolean {
  return left.length === right.length && left.every((range, index) => {
    const other = right[index];
    return other !== undefined && range.id === other.id &&
      range.startByte === other.startByte && range.endByte === other.endByte &&
      range.sha256 === other.sha256;
  });
}

function appendFailureAsIssues(
  failure: Protocol.Failure,
  issues: Protocol.Issue[],
  fallback: IssueInput,
): void {
  if (failure.details?.issues.length) {
    issues.push(...failure.details.issues);
    return;
  }
  issues.push(makeIssue({
    ...fallback,
    code: failure.code,
    message: `${fallback.message}: ${failure.error}`,
  }));
}

type ValidationGraph = Omit<Specs.Snapshot, "chunks"> & { chunks: readonly Specs.NodeFact[] };

function buildSpecIndexes(
  snapshot: Pick<ValidationGraph, "graphSchema" | "chunks" | "documents" | "edges">,
  issues: Protocol.Issue[],
  documentFiles?: ReadonlySet<Protocol.SpecFile>,
): SpecIndexes {
  const chunks = new Map<Protocol.ChunkId, Specs.NodeFact>();
  const documents = new Map<Protocol.SpecFile, Specs.DocumentSnapshot>();
  const chunksByFile = new Map<Protocol.SpecFile, Specs.NodeFact[]>();
  const rootsByFile = new Map<Protocol.SpecFile, Specs.NodeFact>();
  const outgoing = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const incoming = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const structuralOutgoing = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  const structuralIncoming = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();

  const direct = snapshot.graphSchema === "ait-specgraph/2";

  for (const chunk of snapshot.chunks) {
    if (chunks.has(chunk.id)) {
      issues.push(makeIssue({
        code: "DUPLICATE_CHUNK",
        message: `Duplicate active chunk id: ${chunk.id}`,
        file: chunk.file,
        chunk: chunk.id,
      }));
      continue;
    }
    chunks.set(chunk.id, chunk);
    addMapValue(chunksByFile, chunk.file, chunk);
  }
  for (const document of snapshot.documents) {
    if (documents.has(document.file)) {
      issues.push(makeIssue({
        code: "DUPLICATE_DOCUMENT",
        message: `Duplicate active specification document: ${document.file}`,
        file: document.file,
      }));
      continue;
    }
    documents.set(document.file, document);
  }

  for (const [file, fileChunks] of chunksByFile) {
    const roots = fileChunks.filter((chunk) => chunk.containingChunk === null && (!direct || chunk.role === "root"));
    if (roots.length !== 1) {
      issues.push(makeIssue({
        code: "FILE_ROOT_INVALID",
        message: `Specification file ${file} must have exactly one graph root; found ${roots.length}.`,
        file,
      }));
    } else {
      rootsByFile.set(file, roots[0]!);
    }
    for (const chunk of fileChunks) {
      if ((chunk.role === "root") !== (chunk.containingChunk === null)) {
        issues.push(makeIssue({
          code: "CONTAINMENT_INVALID",
          message: `Chunk ${chunk.id} role and containingChunk disagree.`,
          file,
          chunk: chunk.id,
          field: "role",
        }));
      }
      if (direct && chunk.containingChunk !== null &&
        (chunk.role === "test" ? chunk.layer === "prd" || chunk.id !== `${chunk.containingChunk}:TEST`
          : isAcceptanceSplit(chunk.id))) {
        issues.push(makeIssue({
          code: "CONTAINMENT_INVALID",
          message: `Only the reserved TEST member of an FSD or TDD root may have the test role: ${chunk.id}.`,
          file,
          chunk: chunk.id,
          field: "role",
        }));
      }
      if (chunk.containingChunk === null) continue;
      const parent = chunks.get(chunk.containingChunk);
      if (parent === undefined) {
        issues.push(makeIssue({
          code: "CONTAINMENT_INVALID",
          message: `Chunk ${chunk.id} has missing containing chunk ${chunk.containingChunk}.`,
          file,
          chunk: chunk.id,
          field: "containingChunk",
        }));
        continue;
      }
      if (parent.file !== chunk.file || parent.layer !== chunk.layer) {
        issues.push(makeIssue({
          code: "CONTAINMENT_INVALID",
          message: `Chunk ${chunk.id} containment must stay in one specification file and layer.`,
          file,
          chunk: chunk.id,
          field: "containingChunk",
        }));
        continue;
      }
      if (roots.length === 1 && chunk.containingChunk !== roots[0]!.id) {
        issues.push(makeIssue({
          code: "CONTAINMENT_INVALID",
          message: `Non-root chunk ${chunk.id} must explicitly belong to file root ${roots[0]!.id}.`,
          file,
          chunk: chunk.id,
          field: "containingChunk",
        }));
      }
      if (direct && parent !== rootsByFile.get(file)) continue;
      addMapSet(structuralOutgoing, parent.id, chunk.id);
      addMapSet(structuralIncoming, chunk.id, parent.id);
    }
  }

  const activeFiles = documentFiles ?? new Set(documents.keys());
  if (direct) for (const file of activeFiles) {
    if (!chunksByFile.has(file)) {
      issues.push(makeIssue({
        code: "FILE_ROOT_INVALID",
        message: `Specification file ${file} has no real graph root.`,
        file,
      }));
    }
  }

  const seenEdges = new Set<string>();
  for (const edge of snapshot.edges) {
    const key = edgeKey(edge);
    if (seenEdges.has(key)) {
      issues.push(makeIssue({
        code: "DUPLICATE_EDGE",
        message: `Duplicate graph edge: ${edge.src} -[${edge.rel}]-> ${edge.dst}.`,
        chunk: edge.src,
      }));
      continue;
    }
    seenEdges.add(key);
    addMapValue(outgoing, edge.src, edge);
    addMapValue(incoming, edge.dst, edge);
  }

  return {
    chunks,
    documents,
    documentFiles: activeFiles,
    chunksByFile,
    rootsByFile,
    outgoing,
    incoming,
    structuralOutgoing,
    structuralIncoming,
  };
}

function validateDocumentProjection(
  snapshot: Specs.Snapshot,
  indexes: SpecIndexes,
  issues: Protocol.Issue[],
): void {
  const fullChunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk]));
  for (const [file, document] of indexes.documents) {
    if (!sameVersionRef(document.version, snapshot.version)) {
      issues.push(makeIssue({
        code: "SOURCE_INVALID",
        message: `Document ${file} version does not match the snapshot version.`,
        file,
        field: "version",
      }));
    }
    const parsed = parseSpecDocument({
      file: document.file,
      version: document.version,
      content: document.content,
    });
    if (!parsed.ok) {
      appendFailureAsIssues(parsed, issues, {
        code: "SOURCE_INVALID",
        message: `Document ${file} cannot be parsed as its recorded source`,
        file,
      });
      continue;
    }
    const actual = parsed.data.document;
    if (actual.sha256 !== document.sha256 || actual.headerEndByte !== document.headerEndByte ||
      !sameChunkRanges(actual.chunks, document.chunks)) {
      issues.push(makeIssue({
        code: "SOURCE_INVALID",
        message: `Document ${file} metadata does not match its exact UTF-8 content.`,
        file,
      }));
    }
    const projected = new Map(parsed.data.chunks.map((chunk) => [chunk.id, chunk]));
    if (projected.size !== parsed.data.chunks.length) {
      issues.push(makeIssue({
        code: "DUPLICATE_CHUNK",
        message: `Document ${file} contains duplicate chunk identities.`,
        file,
      }));
    }
    const recorded = indexes.chunksByFile.get(file) ?? [];
    for (const node of recorded) {
      const chunk = fullChunks.get(node.id)!;
      const actualChunk = projected.get(chunk.id);
      if (actualChunk === undefined) {
        issues.push(makeIssue({
          code: "SOURCE_INVALID",
          message: `Graph chunk ${chunk.id} is not present in document ${file}.`,
          file,
          chunk: chunk.id,
        }));
        continue;
      }
      if (actualChunk.title !== chunk.title || actualChunk.content !== chunk.content ||
        actualChunk.summary !== chunk.summary || actualChunk.startLine !== chunk.startLine ||
        !sameSource(actualChunk.source, chunk.source)) {
        issues.push(makeIssue({
          code: "SOURCE_INVALID",
          message: `Chunk ${chunk.id} graph projection differs from the exact parsed document range.`,
          file,
          chunk: chunk.id,
        }));
      }
      projected.delete(chunk.id);
    }
    for (const extra of projected.values()) {
      issues.push(makeIssue({
        code: "SOURCE_INVALID",
        message: `Parsed chunk ${extra.id} is missing from the active graph snapshot.`,
        file,
        chunk: extra.id,
      }));
    }
  }

  for (const [file, fileChunks] of indexes.chunksByFile) {
    if (!indexes.documents.has(file)) {
      for (const chunk of fileChunks) {
        issues.push(makeIssue({
          code: "SOURCE_INVALID",
          message: `Chunk ${chunk.id} references missing document ${file}.`,
          file,
          chunk: chunk.id,
        }));
      }
    }
  }

  for (const chunk of snapshot.chunks) {
    if (chunk.source.file !== chunk.file || chunk.source.chunk !== chunk.id ||
      !sameVersionRef(chunk.source.version, snapshot.version) || !SHA256_RE.test(chunk.source.sha256)) {
      issues.push(makeIssue({
        code: "SOURCE_INVALID",
        message: `Chunk ${chunk.id} has an invalid source binding.`,
        file: chunk.file,
        chunk: chunk.id,
        field: "source",
      }));
    }
    const fromFile = fileLayer(chunk.file);
    if (fromFile !== chunk.layer) {
      issues.push(makeIssue({
        code: "FILE_ROOT_INVALID",
        message: `Chunk ${chunk.id} layer ${chunk.layer} does not match file ${chunk.file}.`,
        file: chunk.file,
        chunk: chunk.id,
        field: "layer",
      }));
    }
  }
}

function validateStoredContentRelations(
  profile: Specs.Snapshot["profile"],
  chunks: Iterable<Specs.Chunk>,
  issues: Protocol.Issue[],
): void {
  if (profile !== "spec-evolution/1") return;
  for (const chunk of chunks) {
    for (const violation of scanContentRelationsWithPolicy(chunk.content, chunk.layer, false, true)) {
      issues.push(makeIssue({
        code: violation.code,
        message: violation.message,
        file: chunk.file,
        chunk: chunk.id,
      }));
    }
  }
}

function validateNewProfileNames(
  indexes: SpecIndexes,
  issues: Protocol.Issue[],
  severity: Protocol.Issue["severity"],
): void {
  for (const [file, root] of indexes.rootsByFile) {
    if (root.role !== "root") continue;
    const name = rootName(root.id, root.layer);
    if (name === null || !validRootName(name)) {
      issues.push(makeIssue({
        code: "NAMING_INVALID",
        message: `Root chunk ${root.id} must use [${layerPrefix(root.layer)}]- and underscore words; hyphens only separate hierarchy names.`,
        severity,
        file,
        chunk: root.id,
      }));
    }
    const expected = expectedSpecFile(root);
    if (file !== expected) {
      issues.push(makeIssue({
        code: "NAMING_INVALID",
        message: `Specification file ${file} must be named ${expected} from its real root chunk.`,
        severity,
        file,
        chunk: root.id,
      }));
    }
    for (const chunk of indexes.chunksByFile.get(file) ?? []) {
      if (chunk.id === root.id) continue;
      const prefix = `${root.id}:`;
      const namePart = chunk.id.startsWith(prefix) ? chunk.id.slice(prefix.length) : "";
      if (namePart.length === 0 || namePart.includes(":") || !validSplitName(namePart)) {
        issues.push(makeIssue({
          code: "NAMING_INVALID",
          message: `Chunk ${chunk.id} must be a direct named member of file root ${root.id}.`,
          severity,
          file,
          chunk: chunk.id,
        }));
      }
    }
  }

  for (const root of indexes.rootsByFile.values()) {
    if (root.layer !== "fsd") continue;
    const incoming = (indexes.incoming.get(root.id) ?? []).filter((edge) => edge.rel === "decomposes");
    if (incoming.length !== 1) continue;
    const parentResponsibility = indexes.chunks.get(incoming[0]!.src);
    if (parentResponsibility === undefined) continue;
    const parentRoot = indexes.rootsByFile.get(parentResponsibility.file);
    const childName = splitName(parentResponsibility.id);
    const parentName = parentRoot ? rootName(parentRoot.id, "fsd") : null;
    if (parentName === null || childName === null) continue;
    const expected = `[FSD]-${parentName}-${childName}`;
    if (root.id !== expected) {
      issues.push(makeIssue({
        code: "NAMING_INVALID",
        message: `Child FSD root ${root.id} must extend its actual parent responsibility chain as ${expected}.`,
        severity,
        file: root.file,
        chunk: root.id,
      }));
    }
  }
}

interface EdgeValidationFacts {
  direct: boolean;
  prdRoots: Specs.NodeFact[];
  rootFsdFile: Protocol.SpecFile | null;
  detailSourceFiles: Map<Protocol.SpecFile, Set<Protocol.SpecFile>>;
  testArtifactFiles: Set<Protocol.SpecFile>;
  dependencyEdges: Set<string>;
}

function validateEdgesAndReachability(
  snapshot: ValidationGraph,
  indexes: SpecIndexes,
  issues: Protocol.Issue[],
  stage: Specs.ValidationInput["stage"],
): EdgeValidationFacts {
  const direct = snapshot.graphSchema === "ait-specgraph/2";
  const derivesTargetFiles = new Set<Protocol.SpecFile>();
  const detailSourceFiles = new Map<Protocol.SpecFile, Set<Protocol.SpecFile>>();
  const testArtifactFiles = new Set<Protocol.SpecFile>();
  const implementationFiles = new Set<Protocol.SpecFile>();
  const dependencyEdges = new Set<string>();
  const dependencyPairs: Array<readonly [string, string]> = [];

  for (const edge of snapshot.edges) {
    const src = indexes.chunks.get(edge.src);
    const dst = indexes.chunks.get(edge.dst);
    if (src === undefined || dst === undefined) {
      if (src === undefined) {
        issues.push(makeIssue({
          code: "MISSING_ENDPOINT",
          message: `Graph edge source does not exist: ${edge.src}.`,
          chunk: edge.src,
        }));
      }
      if (dst === undefined) {
        issues.push(makeIssue({
          code: "MISSING_ENDPOINT",
          message: `Graph edge target does not exist: ${edge.dst}.`,
          chunk: edge.dst,
        }));
      }
      continue;
    }

    if (direct && (src.role === "test" || dst.role === "test")) {
      const test = src.role === "test" ? src : dst;
      issues.push(makeIssue({
        code: edge.rel === "depends_on" ? "DEPENDENCY_INVALID" : "STRUCTURE_INVALID",
        message: `TEST cannot be a business edge endpoint: ${edge.src} -[${edge.rel}]-> ${edge.dst}.`,
        file: test.file,
        chunk: test.id,
      }));
      continue;
    }

    let structuralTarget: Specs.NodeFact | undefined;
    if (edge.rel === "derives") {
      if (src.layer !== "prd" || dst.layer !== "fsd" || src.role === "test" || dst.role === "test" ||
        (direct && (src !== indexes.rootsByFile.get(src.file) || dst !== indexes.rootsByFile.get(dst.file)))) {
        issues.push(makeIssue({
          code: "STRUCTURE_INVALID",
          message: direct
            ? `derives must connect the PRD root to the top-level FSD root: ${edge.src} -> ${edge.dst}.`
            : `derives must connect a real PRD chunk to a non-TEST FSD chunk: ${edge.src} -> ${edge.dst}.`,
          file: src.file,
          chunk: src.id,
        }));
        continue;
      }
      derivesTargetFiles.add(dst.file);
      structuralTarget = indexes.rootsByFile.get(dst.file);
    } else if (edge.rel === "decomposes") {
      if (src.layer !== "fsd" || src.role !== "responsibility" ||
        dst.layer !== "fsd" || dst.role !== "root" || src.file === dst.file ||
        (direct && (src.containingChunk !== indexes.rootsByFile.get(src.file)?.id ||
          dst !== indexes.rootsByFile.get(dst.file)))) {
        issues.push(makeIssue({
          code: "STRUCTURE_INVALID",
          message: `decomposes must connect an FSD responsibility to a different child FSD root: ${edge.src} -> ${edge.dst}.`,
          file: src.file,
          chunk: src.id,
        }));
        continue;
      }
      structuralTarget = dst;
    } else if (edge.rel === "details") {
      if (src.layer !== "fsd" || (src.role !== "responsibility" && src.role !== "test") ||
        dst.layer !== "tdd" || (direct && (src.containingChunk !== indexes.rootsByFile.get(src.file)?.id ||
          dst !== indexes.rootsByFile.get(dst.file)))) {
        issues.push(makeIssue({
          code: "STRUCTURE_INVALID",
          message: direct
            ? `details must connect a leaf FSD responsibility to an ordinary TDD root: ${edge.src} -> ${edge.dst}.`
            : `details must connect an FSD responsibility or TEST to a real TDD chunk: ${edge.src} -> ${edge.dst}.`,
          file: src.file,
          chunk: src.id,
        }));
        continue;
      }
      addMapSet(detailSourceFiles, dst.file, src.file);
      if (src.role === "test") testArtifactFiles.add(dst.file);
      else implementationFiles.add(dst.file);
      structuralTarget = indexes.rootsByFile.get(dst.file);
    } else {
      if (src.layer !== "fsd" || dst.layer !== "fsd" ||
        src.role !== "responsibility" || dst.role !== "responsibility" ||
        src.id === dst.id || src.file !== dst.file ||
        src.containingChunk !== dst.containingChunk ||
        (direct && (src.containingChunk === null || src.containingChunk !== indexes.rootsByFile.get(src.file)?.id))) {
        issues.push(makeIssue({
          code: "DEPENDENCY_INVALID",
          message: `depends_on must connect distinct sibling responsibilities in one FSD file: ${edge.src} -> ${edge.dst}.`,
          file: src.file,
          chunk: src.id,
        }));
        continue;
      }
      dependencyEdges.add(`${src.id}\u0000${dst.id}`);
      dependencyPairs.push([src.id, dst.id]);
    }

    if (structuralTarget !== undefined) {
      addMapSet(indexes.structuralOutgoing, src.id, structuralTarget.id);
      addMapSet(indexes.structuralIncoming, structuralTarget.id, src.id);
    }
  }

  const prdRoots = [...indexes.rootsByFile.values()].filter((root) => root.layer === "prd");
  const prdDocuments = [...indexes.documentFiles].filter((file) => fileLayer(file) === "prd");
  const requiresPrd = direct
    ? indexes.documentFiles.size > 0 || stage === "fsd" || stage === "tdd" || stage === "final"
    : snapshot.profile === "spec-evolution/1";
  if ((snapshot.chunks.length > 0 || requiresPrd) &&
    (prdRoots.length !== 1 || prdDocuments.length !== 1)) {
    issues.push(makeIssue({
      code: "PRD_NOT_UNIQUE",
      message: `The active snapshot must contain exactly one PRD file and root; found ${prdDocuments.length} files and ${prdRoots.length} roots.`,
    }));
  }
  if (derivesTargetFiles.size > 1) {
    issues.push(makeIssue({
      code: "ROOT_FSD_NOT_UNIQUE",
      message: `All active PRD derives edges must target one root FSD file; found ${[...derivesTargetFiles].sort(compareText).join(", ")}.`,
    }));
  }
  const rootFsdFile = derivesTargetFiles.size === 1 ? [...derivesTargetFiles][0]! : null;

  for (const root of indexes.rootsByFile.values()) {
    if (direct && root.layer === "tdd") {
      const parentCount = indexes.structuralIncoming.get(root.id)?.size ?? 0;
      if (parentCount > 1) {
        issues.push(makeIssue({
          code: "STRUCTURE_INVALID",
          message: `Ordinary TDD root ${root.id} must have one direct details source; found ${parentCount}.`,
          file: root.file,
          chunk: root.id,
        }));
      }
    }
    if (root.layer !== "fsd") continue;
    const parentCount = direct
      ? (indexes.structuralIncoming.get(root.id)?.size ?? 0) - (root.file === rootFsdFile ? 1 : 0)
      : (indexes.incoming.get(root.id) ?? []).filter((edge) => edge.rel === "decomposes" && indexes.chunks.has(edge.src)).length;
    if (root.file === rootFsdFile) {
      if (parentCount > 0) {
        issues.push(makeIssue({
          code: "STRUCTURE_INVALID",
          message: `Root FSD file ${root.file} cannot also be a decomposed child module.`,
          file: root.file,
          chunk: root.id,
        }));
      }
    } else if (parentCount !== 1) {
      issues.push(makeIssue({
        code: "STRUCTURE_INVALID",
        message: `Child FSD root ${root.id} must have exactly one decomposes parent; found ${parentCount}.`,
        file: root.file,
        chunk: root.id,
      }));
    }
  }

  for (const [tddFile, sources] of detailSourceFiles) {
    if (sources.size > 1) {
      issues.push(makeIssue({
        code: "STRUCTURE_INVALID",
        message: `TDD file ${tddFile} receives details from multiple FSD files: ${[...sources].sort(compareText).join(", ")}.`,
        file: tddFile,
      }));
    }
  }

  for (const file of implementationFiles) testArtifactFiles.delete(file);

  const structuralPairs: Array<readonly [string, string]> = [];
  for (const [src, destinations] of indexes.structuralOutgoing) {
    for (const dst of destinations) structuralPairs.push([src, dst]);
  }
  const structuralCycle = kahnResidual(uniquePairs(structuralPairs));
  if (structuralCycle.length > 0) {
    issues.push(makeIssue({
      code: "SPEC_CYCLE",
      message: `Specification containment/structure graph contains a cycle: ${structuralCycle.join(", ")}.`,
      chunk: direct ? structuralCycle[0] : undefined,
      file: direct ? indexes.chunks.get(structuralCycle[0]!)?.file : undefined,
    }));
  }
  const dependencyCycle = kahnResidual(uniquePairs(dependencyPairs));
  if (dependencyCycle.length > 0) {
    issues.push(makeIssue({
      code: "DEPENDENCY_CYCLE",
      message: `FSD sibling dependency graph contains a cycle: ${dependencyCycle.join(", ")}.`,
      chunk: direct ? dependencyCycle[0] : undefined,
      file: direct ? indexes.chunks.get(dependencyCycle[0]!)?.file : undefined,
    }));
  }

  const reachable = collectReachable(prdRoots.map((root) => root.id), indexes.structuralOutgoing);
  for (const chunk of indexes.chunks.values()) {
    if (reachable.has(chunk.id)) continue;
    issues.push(makeIssue({
      code: "ORPHAN_CHUNK",
      message: `Active chunk ${chunk.id} is not structurally traceable to the PRD root.`,
      file: chunk.file,
      chunk: chunk.id,
    }));
  }

  return {
    direct,
    prdRoots,
    rootFsdFile,
    detailSourceFiles,
    testArtifactFiles,
    dependencyEdges,
  };
}

interface ArtifactFacts {
  byTdd: Map<Protocol.SpecFile, Specs.ArtifactBinding[]>;
  byOwner: Map<Protocol.ChunkId, Specs.ArtifactBinding[]>;
  normalizedTargetByTdd: Map<Protocol.SpecFile, Protocol.ProjectPath>;
  normalizedTargetByOwner: Map<Protocol.ChunkId, string>;
}

function isDirectArtifactOwner(chunk: Specs.NodeFact, root: Specs.NodeFact | undefined): boolean {
  if (root === undefined || chunk.layer !== root.layer) return false;
  if (chunk.id === root.id) return chunk.layer === "tdd" && chunk.role === "root";
  return chunk.layer !== "prd" && chunk.role === "test" && chunk.containingChunk === root.id &&
    chunk.id === `${root.id}:TEST`;
}

function validateDirectArtifactBindings(
  snapshot: ValidationGraph,
  indexes: SpecIndexes,
  issues: Protocol.Issue[],
): ArtifactFacts {
  const byOwner = new Map<Protocol.ChunkId, Specs.ArtifactBinding[]>();
  const normalizedTargetByOwner = new Map<Protocol.ChunkId, string>();
  const ownersByTarget = new Map<string, Protocol.ChunkId>();
  const scope = { root: snapshot.project.cwd };
  for (const binding of snapshot.artifacts) {
    const owner = indexes.chunks.get(binding.owner);
    const root = owner === undefined ? undefined : indexes.rootsByFile.get(owner.file);
    if (binding.tdd !== undefined || owner === undefined || !isDirectArtifactOwner(owner, root) ||
      !indexes.documentFiles.has(owner.file)) {
      issues.push(makeIssue({
        code: "ARTIFACT_BINDING_INVALID",
        message: `Artifact owner ${binding.owner} must be a real ordinary TDD root or an FSD or TDD TEST.`,
        file: owner?.file,
        chunk: binding.owner,
        field: "owner",
      }));
      continue;
    }
    if (byOwner.has(owner.id)) {
      issues.push(makeIssue({
        code: "TARGET_NOT_UNIQUE",
        message: `Artifact owner ${owner.id} must bind exactly one file.`,
        file: owner.file,
        chunk: owner.id,
      }));
    }
    addMapValue(byOwner, owner.id, binding);
    const normalized = normalizePath({ scope, path: binding.target });
    if (!normalized.ok || normalized.data.relative !== binding.target) {
      issues.push(makeIssue({
        code: "ARTIFACT_BINDING_INVALID",
        message: `Artifact target ${binding.target} must be a canonical project-relative file path.`,
        file: binding.target,
        chunk: owner.id,
        field: "target",
      }));
      continue;
    }
    const identity = normalized.data.identity;
    const previous = ownersByTarget.get(identity);
    if (previous !== undefined && previous !== owner.id) {
      issues.push(makeIssue({
        code: "TARGET_NOT_UNIQUE",
        message: `Artifact target ${binding.target} is owned by both ${previous} and ${owner.id}.`,
        file: binding.target,
        chunk: owner.id,
      }));
    }
    ownersByTarget.set(identity, owner.id);
    normalizedTargetByOwner.set(owner.id, identity);
  }
  return { byTdd: new Map(), byOwner, normalizedTargetByTdd: new Map(), normalizedTargetByOwner };
}

function validateArtifactBindings(
  snapshot: ValidationGraph,
  indexes: SpecIndexes,
  issues: Protocol.Issue[],
): ArtifactFacts {
  if (snapshot.graphSchema === "ait-specgraph/2") return validateDirectArtifactBindings(snapshot, indexes, issues);

  const byTdd = new Map<Protocol.SpecFile, Specs.ArtifactBinding[]>();
  const byOwner = new Map<Protocol.ChunkId, Specs.ArtifactBinding[]>();
  const byTarget = new Map<string, Specs.ArtifactBinding[]>();
  const normalizedTargetByTdd = new Map<Protocol.SpecFile, Protocol.ProjectPath>();
  const seen = new Set<string>();

  for (const binding of snapshot.artifacts) {
    const identity = `${binding.tdd}\u0000${binding.owner}\u0000${binding.target}`;
    if (seen.has(identity)) {
      issues.push(makeIssue({
        code: "ARTIFACT_BINDING_INVALID",
        message: `Duplicate artifact binding for ${binding.tdd}, ${binding.owner}, ${binding.target}.`,
        file: binding.tdd,
        chunk: binding.owner,
      }));
      continue;
    }
    seen.add(identity);
    if (binding.tdd === undefined) {
      issues.push(makeIssue({
        code: "ARTIFACT_BINDING_INVALID",
        message: `Original graph artifact binding for ${binding.owner} requires its TDD file.`,
        chunk: binding.owner,
        field: "tdd",
      }));
      continue;
    }
    addMapValue(byTdd, binding.tdd, binding);
    addMapValue(byOwner, binding.owner, binding);

    const owner = indexes.chunks.get(binding.owner);
    if (owner === undefined || owner.layer !== "tdd" || owner.role !== "root" ||
      owner.file !== binding.tdd || indexes.rootsByFile.get(binding.tdd)?.id !== owner.id) {
      issues.push(makeIssue({
        code: "ARTIFACT_BINDING_INVALID",
        message: `Artifact binding owner ${binding.owner} must be the real root of TDD file ${binding.tdd}.`,
        file: binding.tdd,
        chunk: binding.owner,
      }));
    }
    if (fileLayer(binding.tdd) !== "tdd" || !binding.tdd.endsWith(".md") ||
      !indexes.documentFiles.has(binding.tdd)) {
      issues.push(makeIssue({
        code: "ARTIFACT_BINDING_INVALID",
        message: `Artifact binding tdd must be an existing canonical TDD SpecFile: ${binding.tdd}.`,
        file: binding.tdd,
        chunk: binding.owner,
        field: "tdd",
      }));
    }
    let normalized: string;
    try {
      normalized = normalizeTargetFile(binding.target);
    } catch (error) {
      issues.push(makeIssue({
        code: "ARTIFACT_BINDING_INVALID",
        message: error instanceof Error ? error.message : String(error),
        file: binding.target,
        chunk: binding.owner,
        field: "target",
      }));
      continue;
    }
    addMapValue(byTarget, normalized, binding);
    const prior = normalizedTargetByTdd.get(binding.tdd);
    if (prior === undefined) normalizedTargetByTdd.set(binding.tdd, normalized);
    else if (prior !== normalized) {
      issues.push(makeIssue({
        code: "TARGET_NOT_UNIQUE",
        message: `TDD file ${binding.tdd} maps to more than one artifact target.`,
        file: binding.tdd,
        chunk: binding.owner,
      }));
    }
  }

  for (const [tdd, bindings] of byTdd) {
    if (bindings.length > 1) {
      issues.push(makeIssue({
        code: "TARGET_NOT_UNIQUE",
        message: `TDD file ${tdd} has ${bindings.length} artifact bindings; exactly one is required.`,
        file: tdd,
      }));
    }
  }
  for (const [owner, bindings] of byOwner) {
    if (bindings.length > 1) {
      issues.push(makeIssue({
        code: "TARGET_NOT_UNIQUE",
        message: `TDD root ${owner} has ${bindings.length} artifact bindings; exactly one is required.`,
        chunk: owner,
      }));
    }
  }
  for (const [target, bindings] of byTarget) {
    const owners = new Set(bindings.flatMap((binding) => binding.tdd === undefined ? [] : [binding.tdd]));
    if (owners.size > 1) {
      issues.push(makeIssue({
        code: "TARGET_NOT_UNIQUE",
        message: `Artifact target ${target} is owned by multiple TDD files: ${[...owners].sort(compareText).join(", ")}.`,
        file: target,
      }));
    }
  }
  return { byTdd, byOwner, normalizedTargetByTdd, normalizedTargetByOwner: new Map() };
}

type InterfaceExport = Specs.Snapshot["interfaceExports"][number];

function projectExportSymbol(symbol: string): string {
  if (/[ \t]/.test(symbol)) {
    return symbol.trim().replace(/^(?:\$[ \t]+)?ait(?:\.cmd|\.exe)?[ \t]+/iu, "").replace(/[ \t]+/g, " ");
  }
  return symbol.replace(/<[^>]+>$/, "");
}

function validateInterfaces(
  snapshot: ValidationGraph,
  indexes: SpecIndexes,
  facts: EdgeValidationFacts,
  issues: Protocol.Issue[],
  severity: Protocol.Issue["severity"],
  readInterface: (id: Protocol.ChunkId) => Protocol.Result<Specs.InterfaceText> | undefined,
): void {
  const byChunk = new Map<Protocol.ChunkId, Specs.InterfaceText>();
  const exportsByBoundary = new Map<Protocol.ChunkId, Map<string, InterfaceExport>>();
  const projectExportsBySymbol = new Map<string, InterfaceExport[]>();
  const prdRoot = facts.prdRoots.length === 1 ? facts.prdRoots[0] : undefined;
  const fsdRoot = facts.rootFsdFile === null ? undefined : indexes.rootsByFile.get(facts.rootFsdFile);
  const topFsd = fsdRoot?.layer === "fsd" && fsdRoot.role === "root" && prdRoot?.role === "root" &&
    indexes.structuralIncoming.get(fsdRoot.id)?.has(prdRoot.id) &&
    outgoingEdges(indexes, prdRoot.id, "derives").some((edge) => edge.dst === fsdRoot.id)
    ? fsdRoot : undefined;

  for (const chunk of indexes.chunks.values()) {
    if (chunk.layer !== "fsd") continue;
    const result = readInterface(chunk.id);
    if (result === undefined) continue;
    if (!result.ok) {
      appendFailureAsIssues(result, issues, {
        code: "INTERFACE_MISSING",
        message: `FSD chunk ${chunk.id} has no uniquely readable public-interface section`,
        severity,
        file: chunk.file,
        chunk: chunk.id,
      });
      continue;
    }
    byChunk.set(chunk.id, result.data);
    if (result.data.state === "missing") {
      issues.push(makeIssue({
        code: "INTERFACE_MISSING",
        message: `FSD chunk ${chunk.id} must contain exactly one real ### 对外接口 section.`,
        severity,
        file: chunk.file,
        chunk: chunk.id,
      }));
    }
  }

  for (const edge of snapshot.edges) {
    if (edge.rel !== "depends_on") continue;
    const provider = byChunk.get(edge.dst);
    if (provider !== undefined && (provider.state !== "present" || provider.content.trim().length === 0)) {
      issues.push(makeIssue({
        code: "INTERFACE_MISSING",
        message: `Dependency provider ${edge.dst} must expose a non-empty public interface.`,
        severity,
        file: indexes.chunks.get(edge.dst)?.file,
        chunk: edge.dst,
      }));
    }
  }

  const seen = new Set<string>();
  for (const exported of snapshot.interfaceExports) {
    const exportSeverity = exported.projectPublic === true ? "block" : severity;
    const key = `${exported.boundary}\u0000${exported.symbol}`;
    if (seen.has(key)) {
      issues.push(makeIssue({
        code: "INTERFACE_INVALID",
        message: `Duplicate interface export ${exported.boundary}:${exported.symbol}.`,
        severity: exportSeverity,
        chunk: exported.boundary,
      }));
      continue;
    }
    seen.add(key);
    const boundary = indexes.chunks.get(exported.boundary);
    const definition = indexes.chunks.get(exported.definition);
    const implementation = indexes.chunks.get(exported.implementation);
    if (boundary === undefined || boundary.layer !== "fsd" || exported.symbol.trim().length === 0 ||
      definition === undefined || implementation === undefined ||
      !isDescendant(exported.definition, exported.boundary, indexes.structuralOutgoing) ||
      !isDescendant(exported.implementation, exported.boundary, indexes.structuralOutgoing) ||
      !SHA256_RE.test(exported.contractSha256)) {
      issues.push(makeIssue({
        code: "INTERFACE_INVALID",
        message: `Interface export ${exported.boundary}:${exported.symbol} has invalid ownership, endpoints, or contract hash.`,
        severity: exportSeverity,
        file: boundary?.file,
        chunk: exported.boundary,
      }));
      continue;
    }
    if (exported.projectPublic === true) {
      if (topFsd === undefined || boundary.role !== "responsibility" ||
        boundary.file !== topFsd.file || boundary.containingChunk !== topFsd.id) {
        issues.push(makeIssue({
          code: "INTERFACE_INVALID",
          message: `Project export ${exported.symbol} at ${boundary.id} requires an ordinary responsibility in the unique top-level FSD.`,
          file: boundary.file,
          chunk: boundary.id,
          field: "projectPublic",
        }));
        continue;
      }
      const testEndpoint = [definition, implementation].find((node) =>
        node.role === "test" || facts.testArtifactFiles.has(node.file));
      if (testEndpoint !== undefined) {
        issues.push(makeIssue({
          code: "INTERFACE_INVALID",
          message: `Project export ${exported.symbol} at ${boundary.id} cannot use TEST endpoint ${testEndpoint.id}.`,
          file: boundary.file,
          chunk: boundary.id,
          field: "projectPublic",
        }));
        continue;
      }
      addMapValue(projectExportsBySymbol, projectExportSymbol(exported.symbol), exported);
    }
    const text = byChunk.get(exported.boundary);
    if (text !== undefined && (text.state !== "present" || !containsSymbol(text.content, exported.symbol))) {
      issues.push(makeIssue({
        code: "INTERFACE_INVALID",
        message: `Exported symbol ${exported.symbol} is not present in ${exported.boundary}'s real public interface.`,
        severity: exportSeverity,
        file: boundary.file,
        chunk: boundary.id,
      }));
    } else if (text !== undefined) {
      const contract = fingerprint({ bytes: Buffer.from(text.content, "utf8"), mode: "raw" });
      if (!contract.ok || contract.data.sha256 !== exported.contractSha256) {
        issues.push(makeIssue({
          code: "INTERFACE_INVALID",
          message: `Interface export ${exported.boundary}:${exported.symbol} contract hash does not match the real interface projection.`,
          severity: exportSeverity,
          file: boundary.file,
          chunk: boundary.id,
          field: "contractSha256",
        }));
      }
    }
    let symbols = exportsByBoundary.get(exported.boundary);
    if (symbols === undefined) {
      symbols = new Map();
      exportsByBoundary.set(exported.boundary, symbols);
    }
    symbols.set(exported.symbol, exported);
  }

  for (const exports of projectExportsBySymbol.values()) {
    if (exports.length < 2) continue;
    exports.sort((left, right) => compareText(left.boundary, right.boundary) || compareText(left.symbol, right.symbol));
    const first = exports[0]!;
    const hasSameProvider = (item: InterfaceExport): boolean =>
      item.definition === first.definition && item.implementation === first.implementation;
    const other = exports.find((item) => !hasSameProvider(item));
    if (other === undefined) continue;
    for (const exported of exports) {
      const conflict = hasSameProvider(exported) ? other : first;
      issues.push(makeIssue({
        code: "INTERFACE_INVALID",
        message: `Project export ${exported.symbol} at ${exported.boundary} conflicts with provider ${conflict.definition} at ${conflict.boundary} (implementation ${conflict.implementation}).`,
        file: indexes.chunks.get(exported.boundary)?.file,
        chunk: exported.boundary,
        field: "symbol",
      }));
    }
  }

  const seenUses = new Set<string>();
  for (const use of snapshot.dependencyUses) {
    const symbols = [...use.symbols];
    const duplicateSymbols = duplicateValues(symbols);
    const identity = `${use.consumer}\u0000${use.provider}\u0000${use.boundaryConsumer}\u0000${use.boundaryProvider}\u0000${[...symbols].sort(compareText).join("\u0000")}`;
    if (seenUses.has(identity)) {
      issues.push(makeIssue({
        code: "DEPENDENCY_INVALID",
        message: `Duplicate dependency use from ${use.consumer} to ${use.provider}.`,
        severity,
        chunk: use.consumer,
      }));
      continue;
    }
    seenUses.add(identity);
    const consumer = indexes.chunks.get(use.consumer);
    const provider = indexes.chunks.get(use.provider);
    const boundaryConsumer = indexes.chunks.get(use.boundaryConsumer);
    const boundaryProvider = indexes.chunks.get(use.boundaryProvider);
    const boundaryEdge = `${use.boundaryConsumer}\u0000${use.boundaryProvider}`;
    if (consumer === undefined || provider === undefined || boundaryConsumer === undefined ||
      boundaryProvider === undefined || boundaryConsumer.layer !== "fsd" ||
      boundaryProvider.layer !== "fsd" || boundaryConsumer.role !== "responsibility" ||
      boundaryProvider.role !== "responsibility" || boundaryConsumer.file !== boundaryProvider.file ||
      !facts.dependencyEdges.has(boundaryEdge) ||
      !isDescendant(use.consumer, use.boundaryConsumer, indexes.structuralOutgoing) ||
      !isDescendant(use.provider, use.boundaryProvider, indexes.structuralOutgoing) ||
      symbols.length === 0 || duplicateSymbols.length > 0) {
      issues.push(makeIssue({
        code: "DEPENDENCY_INVALID",
        message: `Dependency use ${use.consumer} -> ${use.provider} is not owned by a valid sibling boundary dependency.`,
        severity,
        file: boundaryConsumer?.file,
        chunk: use.consumer,
      }));
      continue;
    }
    const providerInterface = byChunk.get(use.boundaryProvider);
    const exported = exportsByBoundary.get(use.boundaryProvider);
    for (const symbol of symbols) {
      if (providerInterface === undefined) continue;
      const inText = providerInterface.state === "present" && containsSymbol(providerInterface.content, symbol);
      if (!inText && !exported?.has(symbol)) {
        issues.push(makeIssue({
          code: "DEPENDENCY_INVALID",
          message: `Dependency symbol ${symbol} is not exposed by provider boundary ${use.boundaryProvider}.`,
          severity,
          file: boundaryProvider.file,
          chunk: use.consumer,
          field: "symbols",
        }));
      }
    }
  }

}

interface RequiredExitResolution {
  accepted: boolean;
  reason?: string;
}

interface ContinuationFacts {
  pending: Specs.ContinuationOrigin[];
  selected: Map<string, Specs.ContinuationResolution>;
  sourceByChunk: Map<Protocol.ChunkId, { origin: Specs.ContinuationOrigin; slice: Specs.RetiringSlice }[]>;
  archivedFilesByChunk: Map<Protocol.ChunkId, { root: Protocol.ChunkId; slice: Specs.RetiringSlice }[]>;
  validSlices: Set<string>;
  sourceIdsByOrigin: Map<string, Set<Protocol.ChunkId>>;
  activeTargetIdentities: Set<string>;
}

/** Current and original source are separate semantic domains. Never merge a
 * slice's old edges, TEST subjects, or same-named roots into current indexes. */
function validateContinuation(
  snapshot: ValidationGraph,
  validation: Specs.ValidationInput,
  current: SpecIndexes,
  issues: Protocol.Issue[],
): ContinuationFacts {
  const facts: ContinuationFacts = {
    pending: [], selected: new Map(), sourceByChunk: new Map(), archivedFilesByChunk: new Map(), validSlices: new Set(),
    sourceIdsByOrigin: new Map(), activeTargetIdentities: new Set(),
  };
  const continuation = snapshot.continuation;
  if (continuation === undefined) return facts;
  if (snapshot.profile !== "spec-evolution/1" || snapshot.version.kind !== "version" || snapshot.migration !== undefined) {
    issues.push(makeIssue({ code: "SOURCE_INVALID", message: "Current continuation requires an ordinary spec-evolution working version.", field: "snapshot.continuation" }));
    return facts;
  }
  const selected = new Map(continuation.resolutions.map((resolution) => [resolution.originId, resolution]));
  const slices = new Map(snapshot.retiring.map((slice) => [slice.id, slice]));
  const required = new Set(validation.required);
  const neededSlices = new Set(continuation.origins.map((origin) => origin.sourceSliceId));
  // A consumed FSD origin (or modified old identity) remains an archived source
  // for this batch's required decisions. Context-only sibling chunks qualify
  // only when their actual complete file root was an original exit seed.
  for (const slice of snapshot.retiring) {
    const seededFiles = new Map<Protocol.SpecFile, Protocol.ChunkId>();
    for (const root of slice.roots) {
      const source = slice.chunks.find((chunk) => chunk.id === root && chunk.role === "root" && chunk.containingChunk === null);
      if (source !== undefined && (source.layer === "fsd" || source.layer === "tdd")) seededFiles.set(source.file, source.id);
    }
    for (const chunk of slice.chunks) {
      const root = seededFiles.get(chunk.file);
      if (root === undefined) continue;
      addMapValue(facts.archivedFilesByChunk, chunk.id, { root, slice });
      if (required.has(chunk.id)) neededSlices.add(slice.id);
    }
  }
  const sourceIndexes = new Map<string, SpecIndexes>();
  for (const sliceId of neededSlices) {
    const slice = slices.get(sliceId);
    if (slice === undefined) continue; // The schema reports the exact bad join.
    const versions = slice.documents.map((document) => document.version);
    const sourceVersion = versions[0];
    const sourceIssues: Protocol.Issue[] = [];
    if (sourceVersion === undefined || versions.some((version) => !sameVersionRef(version, sourceVersion))) {
      issues.push(makeIssue({ code: "SOURCE_INVALID", message: `Continuation source slice ${slice.id} mixes or omits its real original version.`, field: "snapshot.retiring" }));
      continue;
    }
    const source: Specs.Snapshot = {
      profile: "spec-evolution/1", project: snapshot.project, version: sourceVersion,
      // This is a source-domain validation view. sourceRevision is provenance;
      // this bounded archive is never presented as the original full snapshot.
      revision: slice.sourceRevision, chunks: slice.chunks, documents: slice.documents,
      edges: slice.edges, artifacts: slice.artifacts, testCoverage: slice.testCoverage,
      interfaceExports: slice.interfaceExports, dependencyUses: slice.dependencyUses, retiring: [],
    };
    const indexes = buildSpecIndexes(source, sourceIssues);
    validateDocumentProjection(source, indexes, sourceIssues);
    validateStoredContentRelations(source.profile, source.chunks, sourceIssues);
    validateNewProfileNames(indexes, sourceIssues, "block");
    const edges = validateEdgesAndReachability(source, indexes, sourceIssues, "prd");
    const artifacts = validateArtifactBindings(source, indexes, sourceIssues);
    validateInterfaces(source, indexes, edges, sourceIssues, "block", (id) =>
      readChunk({ snapshot: source, chunk: id, projection: "public-interface" }));
    // The original file may have been legitimately awaiting lower construction.
    // Only that construction completeness is pending; raw sources, real graph,
    // existing TEST records and API contracts must remain strictly valid.
    const sourceValidation: Specs.ValidationInput = { ...validation, stage: "prd", required: [], pendingAllowed: true };
    validateDownwardStructure(indexes, edges, sourceValidation, new Set(), sourceIssues, true, "block");
    validateTestCoverage(source, indexes, edges, artifacts, sourceValidation, new Set(), sourceIssues, true, "block",
      new Map(source.chunks.map((chunk) => [chunk.id, chunk])));
    const blockers = sourceIssues.filter((issue) => issue.severity === "block");
    for (const issue of blockers) issues.push({ ...issue,
      message: `Original continuation source ${slice.id}: ${issue.message}`,
      field: issue.field === undefined ? "snapshot.retiring" : `snapshot.retiring.${issue.field}`,
    });
    if (blockers.length === 0) { facts.validSlices.add(slice.id); sourceIndexes.set(slice.id, indexes); }
  }
  const targetOwners = new Map<string, string>();
  const reserve = (target: string, owner: string, chunk: Protocol.ChunkId): void => {
    let identity: string;
    try { identity = normalizeTargetFile(target); }
    catch (error) {
      issues.push(makeIssue({ code: "ARTIFACT_BINDING_INVALID", message: error instanceof Error ? error.message : String(error), file: target, chunk }));
      return;
    }
    const previous = targetOwners.get(identity);
    if (previous !== undefined) issues.push(makeIssue({ code: "TARGET_NOT_UNIQUE", message: `Artifact target ${target} is owned by both ${previous} and ${owner}.`, file: target, chunk }));
    else targetOwners.set(identity, owner);
  };
  for (const binding of snapshot.artifacts) {
    reserve(binding.target, `current ${binding.owner}`, binding.owner);
    try { facts.activeTargetIdentities.add(normalizeTargetFile(binding.target)); } catch { /* Already reported by artifact validation. */ }
  }
  const seenObligations = new Set<string>();
  for (const slice of snapshot.retiring) for (const obligation of slice.obligations) {
    let identity: string;
    try { identity = normalizeTargetFile(obligation.target); } catch { continue; }
    if (seenObligations.has(identity)) continue;
    seenObligations.add(identity); reserve(obligation.target, `retirement ${obligation.owner}`, obligation.owner);
  }
  const originFiles = new Set<string>();
  const triggerSlices = new Map<string, string>();
  for (const origin of continuation.origins) {
    const slice = slices.get(origin.sourceSliceId);
    const indexes = sourceIndexes.get(origin.sourceSliceId);
    if (slice === undefined || indexes === undefined) continue;
    const source = indexes.chunks.get(origin.root);
    const document = indexes.documents.get(origin.file);
    const fileChunks = indexes.chunksByFile.get(origin.file) ?? [];
    let valid = true;
    const reject = (message: string): void => {
      valid = false;
      issues.push(makeIssue({ code: "SOURCE_INVALID", message: `Origin ${origin.id}: ${message}`, file: origin.file, chunk: origin.root, field: "snapshot.continuation" }));
    };
    if (!sameVersionRef(origin.sourceVersion, snapshot.version) || slice.sourceRevision !== origin.sourceRevision
      || source?.role !== "root" || source.layer !== origin.layer || source.file !== origin.file
      || document?.sha256 !== origin.documentSha256 || !sameVersionRef(document.version, origin.sourceVersion)
      || !slice.roots.includes(origin.root) || slice.obligations.length !== 0) reject("does not select its exact original quarantine file/root/version.");
    if (originFiles.has(origin.file)) reject("another current origin already selects this complete file.");
    originFiles.add(origin.file);
    if (current.documentFiles.has(origin.file) || fileChunks.some((chunk) => current.chunks.has(chunk.id))) reject("its original file or identities are also present in the current domain.");
    const triggerKey = `${origin.trigger.baseRevision}\u0000${origin.trigger.changesSha256}\u0000${origin.trigger.layer}`;
    const previousSlice = triggerSlices.get(triggerKey);
    if (previousSlice !== undefined && previousSlice !== slice.id) reject("one trigger batch must reference one shared immutable slice.");
    else triggerSlices.set(triggerKey, slice.id);
    if (origin.layer === "tdd") {
      const bindings = slice.artifacts.filter((binding) => binding.owner === origin.root && binding.tdd === origin.file);
      if (bindings.length !== 1) reject("has no unique original artifact owner/target.");
      else reserve(bindings[0]!.target, `origin ${origin.id}`, origin.root);
    }
    if (!valid) continue;
    const resolution = selected.get(origin.id);
    if (resolution === undefined) facts.pending.push(origin);
    else facts.selected.set(origin.id, resolution);
    facts.sourceIdsByOrigin.set(origin.id, new Set(fileChunks.map((chunk) => chunk.id)));
    for (const chunk of fileChunks) addMapValue(facts.sourceByChunk, chunk.id, { origin, slice });
  }
  return facts;
}

function resolveContinuationRequired(
  facts: ContinuationFacts,
  id: Protocol.ChunkId,
): RequiredExitResolution {
  const origins = facts.sourceByChunk.get(id) ?? [];
  if (origins.length > 1) return { accepted: false, reason: `multiple current origins claim original file member ${id}` };
  if (origins.length === 1) return { accepted: true };
  const archived = (facts.archivedFilesByChunk.get(id) ?? []).filter((item) => {
    if (!facts.validSlices.has(item.slice.id)) return false;
    const root = item.slice.chunks.find((chunk) => chunk.id === item.root)!;
    if (root.layer === "fsd") return true;
    const bindings = item.slice.artifacts.filter((binding) => binding.owner === root.id && binding.tdd === root.file);
    // A consumed TDD origin must have reentered at its original target. A plain
    // archive reference cannot manufacture an approved deletion selection.
    return bindings.length === 1 && facts.activeTargetIdentities.has(normalizeTargetFile(bindings[0]!.target));
  });
  // Several immutable archives can legitimately retain this old identity. It
  // is an explicit exit source only if each candidate names the same real file
  // member; none of their context-only siblings can authorize it.
  if (archived.length > 0) return { accepted: true };
  return { accepted: false };
}

function validatePendingOrigins(
  facts: ContinuationFacts,
  validation: Specs.ValidationInput,
  issues: Protocol.Issue[],
): void {
  const required = new Set(validation.required);
  for (const origin of facts.pending) {
    const requiredOrigin = [...(facts.sourceIdsByOrigin.get(origin.id) ?? [])].some((id) => required.has(id));
    const severity = STAGE_RANK[validation.stage] < STAGE_RANK[origin.layer] ? "warning"
      : stageCloses(validation, requiredOrigin, origin.layer);
    issues.push(makeIssue({ code: "SPEC_PENDING", message: `Pending ${origin.layer.toUpperCase()} origin ${origin.id} requires an explicit complete-file retain, modify, or delete decision.`,
      severity, file: origin.file, chunk: origin.root, field: "snapshot.continuation" }));
  }
}

function resolveRetiringRequired(
  snapshot: ValidationGraph,
  id: Protocol.ChunkId,
): RequiredExitResolution {
  const slices = snapshot.retiring.filter((slice) => slice.roots.includes(id));
  if (slices.length === 0) return { accepted: false };
  if (slices.length !== 1) {
    return { accepted: false, reason: `multiple retiring slices claim exit seed ${id}` };
  }
  const slice = slices[0]!;
  const sources = slice.chunks.filter((chunk) => chunk.id === id);
  if (sources.length !== 1) {
    return { accepted: false, reason: `retiring exit seed ${id} has no unique old source chunk` };
  }
  const source = sources[0]!;
  const archivedRoot = slice.chunks.find((chunk) => chunk.file === source.file && chunk.containingChunk === null && chunk.role === "root");
  const directOwner = snapshot.graphSchema === "ait-specgraph/2" && isDirectArtifactOwner(source, archivedRoot);
  const matchesFileOwner = (binding: Specs.ArtifactBinding) => binding.tdd === undefined ? directOwner : binding.tdd === source.file;
  const bindings = slice.artifacts.filter((binding) => binding.owner === id);
  const obligations = slice.obligations.filter((obligation) => obligation.owner === id);
  for (const binding of bindings) {
    if (!matchesFileOwner(binding) || !obligations.some((item) => item.target === binding.target)) {
      return {
        accepted: false,
        reason: `retiring exit seed ${id} has an artifact binding without a matching old-file obligation`,
      };
    }
  }
  for (const obligation of obligations) {
    if (!bindings.some((binding) => matchesFileOwner(binding) && binding.target === obligation.target)) {
      return {
        accepted: false,
        reason: `retiring exit seed ${id} has an obligation without a matching old artifact binding`,
      };
    }
  }
  return { accepted: true };
}

function resolveMigrationRequired(
  snapshot: ValidationGraph,
  indexes: SpecIndexes,
  id: Protocol.ChunkId,
): RequiredExitResolution {
  const migration = snapshot.migration;
  if (migration === undefined) return { accepted: false };
  const dispositions = migration.dispositions.chunks.filter((candidate) =>
    candidate.source_id === id && (candidate.action === "replace" || candidate.action === "retire"));
  if (dispositions.length === 0) return { accepted: false };
  if (dispositions.length !== 1) {
    return { accepted: false, reason: `multiple migration dispositions claim source ${id}` };
  }
  const disposition = dispositions[0]!;
  const sources = migration.sourceChunks.filter((chunk) => chunk.id === id);
  if (sources.length !== 1) {
    return { accepted: false, reason: `migration disposition source ${id} has no unique old source chunk` };
  }
  if (disposition.before_hash !== sources[0]!.source.sha256) {
    return { accepted: false, reason: `migration disposition source ${id} has a stale before_hash` };
  }
  if (disposition.action === "retire") {
    if (disposition.target_ids.length !== 0) {
      return { accepted: false, reason: `retired migration source ${id} must not declare replacement targets` };
    }
  } else {
    const uniqueTargets = new Set(disposition.target_ids);
    if (uniqueTargets.size === 0 || uniqueTargets.size !== disposition.target_ids.length ||
      [...uniqueTargets].some((target) => !indexes.chunks.has(target))) {
      return { accepted: false, reason: `replacement source ${id} has no complete unique active target set` };
    }
  }

  const sourceArtifacts = migration.artifacts.filter((artifact) => artifact.owner === id);
  for (const artifact of sourceArtifacts) {
    const artifactDispositions = migration.dispositions.artifacts.filter((candidate) =>
      candidate.source_path === artifact.path);
    if (artifactDispositions.length !== 1 ||
      artifactDispositions[0]!.before_sha256 !== artifact.sha256) {
      return {
        accepted: false,
        reason: `migration source ${id} artifact ${artifact.path} has no unique hash-matched disposition`,
      };
    }
    const artifactDisposition = artifactDispositions[0]!;
    const direct = migration.targetGraphSchema === "ait-specgraph/2";
    const targetOwner = direct ? artifactDisposition.target_owner_chunk : artifactDisposition.target_tdd_root;
    if (artifactDisposition.action === "retire") {
      if (artifact.owner === null || targetOwner !== null) {
        return {
          accepted: false,
          reason: `retired migration artifact ${artifact.path} is not bound to the exiting owner ${id}`,
        };
      }
    } else {
      const target = targetOwner == null ? undefined : indexes.chunks.get(targetOwner);
      if (target === undefined || (direct && !isDirectArtifactOwner(target, indexes.rootsByFile.get(target.file)))) {
        return {
          accepted: false,
          reason: direct ? `migration artifact ${artifact.path} has no active target artifact owner`
            : `migration artifact ${artifact.path} has no active target TDD root`,
        };
      }
    }
  }
  return { accepted: true };
}

function buildRequiredScope(
  snapshot: ValidationGraph,
  validation: Specs.ValidationInput,
  indexes: SpecIndexes,
  issues: Protocol.Issue[],
  continuation?: ContinuationFacts,
): Set<Protocol.ChunkId> {
  const duplicates = duplicateValues(validation.required);
  for (const duplicate of duplicates) {
    issues.push(makeIssue({
      code: "REQUIRED_INVALID",
      message: `validation.required contains duplicate chunk ${duplicate}.`,
      chunk: duplicate,
      field: "validation.required",
    }));
  }
  const scope = new Set<Protocol.ChunkId>();
  for (const id of new Set(validation.required)) {
    const chunk = indexes.chunks.get(id);
    if (chunk === undefined) {
      if (snapshot.profile === "spec-evolution/1") {
        const origin = continuation === undefined ? { accepted: false } : resolveContinuationRequired(continuation, id);
        if (origin.accepted) continue;
        const retiring = resolveRetiringRequired(snapshot, id);
        if (retiring.accepted) continue;
        const migration = resolveMigrationRequired(snapshot, indexes, id);
        if (migration.accepted) continue;
        const reason = origin.reason ?? retiring.reason ?? migration.reason;
        if (reason !== undefined) {
          issues.push(makeIssue({
            code: "REQUIRED_INVALID",
            message: `validation.required cannot resolve explicit exit ${id}: ${reason}.`,
            chunk: id,
            field: "validation.required",
          }));
          continue;
        }
      }
      issues.push(makeIssue({
        code: "REQUIRED_INVALID",
        message: `validation.required references neither an active chunk nor an explicitly retired source identity: ${id}.`,
        chunk: id,
        field: "validation.required",
      }));
      continue;
    }
    for (const sibling of indexes.chunksByFile.get(chunk.file) ?? []) scope.add(sibling.id);
    for (const descendant of collectReachable([id], indexes.structuralOutgoing)) scope.add(descendant);
  }
  return scope;
}

function addPending(
  issues: Protocol.Issue[],
  validation: Specs.ValidationInput,
  requiredScope: ReadonlySet<Protocol.ChunkId>,
  strictNewProfile: boolean,
  input: Omit<IssueInput, "code" | "severity"> & {
    owner: Protocol.ChunkId;
    closeAt: Specs.ValidationInput["stage"];
  },
): void {
  const severity = strictNewProfile
    ? stageCloses(validation, requiredScope.has(input.owner), input.closeAt)
    : "warning";
  issues.push(makeIssue({
    code: "SPEC_PENDING",
    message: input.message,
    severity,
    file: input.file,
    chunk: input.chunk ?? input.owner,
    field: input.field,
    line: input.line,
  }));
}

function outgoingEdges(
  indexes: SpecIndexes,
  id: Protocol.ChunkId,
  rel: Protocol.Relation,
): Specs.Edge[] {
  return (indexes.outgoing.get(id) ?? []).filter((edge) => edge.rel === rel);
}

function targetTestChunk(
  indexes: SpecIndexes,
  file: Protocol.SpecFile,
): Specs.NodeFact | undefined {
  return (indexes.chunksByFile.get(file) ?? []).find((chunk) => chunk.role === "test");
}

function validateDownwardStructure(
  indexes: SpecIndexes,
  facts: EdgeValidationFacts,
  validation: Specs.ValidationInput,
  requiredScope: ReadonlySet<Protocol.ChunkId>,
  issues: Protocol.Issue[],
  strictNewProfile: boolean,
  newRuleSeverity: Protocol.Issue["severity"],
): void {
  if (facts.prdRoots.length === 1 && facts.rootFsdFile === null) {
    addPending(issues, validation, requiredScope, strictNewProfile, {
      owner: facts.prdRoots[0]!.id,
      closeAt: "fsd",
      message: `PRD ${facts.prdRoots[0]!.id} has no real root FSD design yet.`,
      file: facts.prdRoots[0]!.file,
    });
  }

  for (const [file, fileChunks] of indexes.chunksByFile) {
    const root = indexes.rootsByFile.get(file);
    if (root?.layer !== "fsd") continue;
    const responsibilities = fileChunks.filter((chunk) => chunk.role === "responsibility");
    if (facts.direct) {
      for (const responsibility of responsibilities) {
        const hasDecompositions = outgoingEdges(indexes, responsibility.id, "decomposes").length > 0;
        const hasDetails = outgoingEdges(indexes, responsibility.id, "details").length > 0;
        if (hasDecompositions && hasDetails) {
          issues.push(makeIssue({
            code: "FSD_CHILD_MODE_INVALID",
            message: `FSD responsibility ${responsibility.id} cannot both decompose child FSDs and detail TDDs.`,
            severity: newRuleSeverity,
            file,
            chunk: responsibility.id,
          }));
        } else if (!hasDecompositions && !hasDetails) {
          addPending(issues, validation, requiredScope, strictNewProfile, {
            owner: responsibility.id,
            closeAt: "tdd",
            message: `FSD responsibility ${responsibility.id} has no child-module decomposition or detailed TDD yet.`,
            file,
          });
        }
      }
      continue;
    }
    const tests = fileChunks.filter((chunk) => chunk.role === "test");
    const decompositions = responsibilities.flatMap((chunk) => outgoingEdges(indexes, chunk.id, "decomposes"));
    const details = responsibilities.flatMap((chunk) => outgoingEdges(indexes, chunk.id, "details"));
    if (decompositions.length > 0 && details.length > 0) {
      issues.push(makeIssue({
        code: "FSD_CHILD_MODE_INVALID",
        message: `FSD file ${file} mixes ordinary decomposes and details modes.`,
        severity: newRuleSeverity,
        file,
        chunk: root.id,
      }));
    }
    const nonLeaf = decompositions.length > 0;
    for (const responsibility of responsibilities) {
      const ownDecompositions = outgoingEdges(indexes, responsibility.id, "decomposes");
      const ownDetails = outgoingEdges(indexes, responsibility.id, "details");
      if (nonLeaf && ownDecompositions.length === 0) {
        addPending(issues, validation, requiredScope, strictNewProfile, {
          owner: responsibility.id,
          closeAt: "fsd",
          message: `Non-leaf FSD responsibility ${responsibility.id} has no child-module decomposition.`,
          file,
        });
      }
      if (!nonLeaf && ownDetails.length === 0) {
        addPending(issues, validation, requiredScope, strictNewProfile, {
          owner: responsibility.id,
          closeAt: "tdd",
          message: `Leaf FSD responsibility ${responsibility.id} has no detailed TDD yet.`,
          file,
        });
      }
      if (nonLeaf && ownDetails.length > 0) {
        issues.push(makeIssue({
          code: "FSD_CHILD_MODE_INVALID",
          message: `Non-leaf responsibility ${responsibility.id} cannot directly detail a TDD.`,
          severity: newRuleSeverity,
          file,
          chunk: responsibility.id,
        }));
      }
    }
    for (const test of tests) {
      const testDetails = outgoingEdges(indexes, test.id, "details");
      if (testDetails.length === 0) {
        addPending(issues, validation, requiredScope, strictNewProfile, {
          owner: test.id,
          closeAt: "tdd",
          message: `FSD TEST ${test.id} has no independent test TDD yet.`,
          file,
        });
      }
      for (const edge of testDetails) {
        const target = indexes.chunks.get(edge.dst);
        if (target !== undefined && !facts.testArtifactFiles.has(target.file)) {
          issues.push(makeIssue({
            code: "TEST_COVERAGE_INVALID",
            message: `FSD TEST ${test.id} must detail an actual graph-owned test artifact.`,
            severity: newRuleSeverity,
            file,
            chunk: test.id,
          }));
        }
      }
    }
  }
}

/** Validate the run DAG of the effective direct TEST graph without reading specification bodies. */
export function validateTestRunPrerequisites(graph: {
  graphSchema?: Specs.Snapshot["graphSchema"];
  chunks: readonly Specs.NodeFact[];
  testCoverage: readonly Specs.TestCoverage[];
}): Protocol.Issue | undefined {
  if (graph.graphSchema !== "ait-specgraph/2") return undefined;
  const nodes = new Map(graph.chunks.map((node) => [node.id, node]));
  const coverages = [...graph.testCoverage].sort((left, right) => compareText(left.test, right.test));
  const coverageByTest = new Map<Protocol.ChunkId, Specs.TestCoverage>();
  const runOwners = new Map<string, Specs.TestCoverage>();
  const issue = (test: Protocol.ChunkId, message: string, field = "requiredRuns.execution.after",
    code = "TEST_COVERAGE_INVALID"): Protocol.Issue => {
    const file = nodes.get(test)?.file;
    return { code, severity: "block", message, chunk: test, field, ...(file === undefined ? {} : { file }) };
  };

  for (const coverage of coverages) {
    const { test, kind, requiredRuns } = coverage;
    const owner = nodes.get(test);
    if (owner?.role !== "test" || owner.containingChunk === null || owner.layer !== (kind === "module" ? "fsd" : "tdd")) {
      return issue(test, `TEST ${test} run ${requiredRuns[0]?.id ?? "<missing>"} has no valid ${kind} TEST owner.`, "requiredRuns");
    }
    if (coverageByTest.has(test)) {
      return issue(test, `TEST ${test} has more than one coverage record.`, "requiredRuns");
    }
    coverageByTest.set(test, coverage);
    for (const { id } of requiredRuns) {
      const prior = runOwners.get(id);
      if (prior !== undefined) {
        return issue(test, `TEST ${test} run ${id} duplicates the run identity owned by ${prior.test}.`, "requiredRuns");
      }
      runOwners.set(id, coverage);
    }
  }

  const prerequisitesByRun = new Map<string, Set<string>>();
  for (const { test, kind, childTests, unitTargets, requiredRuns } of coverages) {
    const structural = new Set<string>();
    if (kind === "module") {
      for (const prerequisite of [...childTests, ...unitTargets]) {
        // Design can establish the TEST before its lower-layer runs exist.
        for (const { id } of coverageByTest.get(prerequisite)?.requiredRuns ?? []) structural.add(id);
      }
    }
    for (const { id, execution } of requiredRuns) {
      const explicit = new Set<string>();
      for (const reference of execution?.after ?? []) {
        const prerequisite = runOwners.get(reference.run);
        const target = `${reference.test}/${reference.run}`;
        const source = `TEST ${test} run ${id}`;
        if (prerequisite === undefined) return issue(test, `${source} references missing prerequisite ${target}.`);
        if (prerequisite.test !== reference.test) {
          return issue(test, `${source} references prerequisite ${target}, whose actual TEST owner is ${prerequisite.test}.`);
        }
        if (reference.run === id) return issue(test, `${source} cannot depend on itself.`);
        if (explicit.has(reference.run)) return issue(test, `${source} repeats prerequisite ${target}.`);
        explicit.add(reference.run);
      }
      prerequisitesByRun.set(id, new Set([...structural, ...explicit].sort(compareText)));
    }
  }

  const complete = new Set<string>();
  for (const root of [...prerequisitesByRun.keys()].sort(compareText)) {
    if (complete.has(root)) continue;
    const positions = new Map([[root, 0]]);
    const stack = [{ id: root, remaining: prerequisitesByRun.get(root)!.values() }];
    while (stack.length > 0) {
      const current = stack[stack.length - 1]!;
      const next = current.remaining.next();
      if (next.done === true) {
        complete.add(current.id);
        positions.delete(current.id);
        stack.pop();
        continue;
      }
      if (complete.has(next.value)) continue;
      const position = positions.get(next.value);
      if (position !== undefined) {
        const cycle = [...stack.slice(position).map(({ id }) => id), next.value]
          .map((id) => `${runOwners.get(id)!.test}/${id}`).join(" -> ");
        return issue(runOwners.get(next.value)!.test, `TEST run prerequisites contain a cycle: ${cycle}.`,
          "requiredRuns.execution.after", "DEPENDENCY_CYCLE");
      }
      positions.set(next.value, stack.length);
      stack.push({ id: next.value, remaining: prerequisitesByRun.get(next.value)!.values() });
    }
  }
  return undefined;
}

function validateTestCoverage(
  snapshot: ValidationGraph,
  indexes: SpecIndexes,
  edgeFacts: EdgeValidationFacts,
  artifactFacts: ArtifactFacts,
  validation: Specs.ValidationInput,
  requiredScope: ReadonlySet<Protocol.ChunkId>,
  issues: Protocol.Issue[],
  strictNewProfile: boolean,
  newRuleSeverity: Protocol.Issue["severity"],
  contentChunks: ReadonlyMap<Protocol.ChunkId, Specs.Chunk>,
): void {
  const direct = edgeFacts.direct;
  const configuredPolicy = validation.policy.configuredPolicy;
  const graphTestExecution = direct && "graphTestExecution" in configuredPolicy && configuredPolicy.graphTestExecution === true;
  const coverageByTest = new Map<Protocol.ChunkId, Specs.TestCoverage[]>();
  const legacyRunOwners = new Map<string, Protocol.ChunkId>();

  for (const [file, chunks] of indexes.chunksByFile) {
    const root = indexes.rootsByFile.get(file);
    if (root === undefined || (root.layer !== "fsd" && root.layer !== "tdd")) continue;
    const tests = chunks.filter((chunk) => chunk.role === "test");
    if (tests.length !== 1) {
      issues.push(makeIssue({
        code: "TEST_MISSING",
        message: `${root.layer.toUpperCase()} file ${file} must contain exactly one real TEST chunk; found ${tests.length}.`,
        severity: newRuleSeverity,
        file,
        chunk: root.id,
      }));
    }
    for (const test of tests) {
      const content = contentChunks.get(test.id)?.content;
      if (content !== undefined && !hasTestAssertions(content, direct)) {
        issues.push(makeIssue({
          code: "TEST_INVALID",
          message: `TEST chunk ${test.id} has no non-empty, verifiable acceptance content.`,
          severity: newRuleSeverity,
          file,
          chunk: test.id,
        }));
      }
    }
  }

  for (const coverage of snapshot.testCoverage) {
    addMapValue(coverageByTest, coverage.test, coverage);
    const test = indexes.chunks.get(coverage.test);
    const duplicateFields = [
      ["subjects", duplicateValues(coverage.subjects)],
      ["testTdds", duplicateValues(coverage.testTdds)],
      ["childTests", duplicateValues(coverage.childTests)],
      ["unitTargets", duplicateValues(coverage.unitTargets)],
      ["requiredRuns", direct ? [] : duplicateValues(coverage.requiredRuns.map((run) => run.id))],
    ] as const;
    for (const [field, duplicates] of duplicateFields) {
      if (duplicates.length > 0) {
        issues.push(makeIssue({
          code: "TEST_COVERAGE_INVALID",
          message: `Test coverage ${coverage.test} has duplicate ${field}: ${duplicates.join(", ")}.`,
          severity: newRuleSeverity,
          file: test?.file,
          chunk: coverage.test,
          field,
        }));
      }
    }
    if (test === undefined || test.role !== "test" ||
      (coverage.kind === "module" ? test.layer !== "fsd" : test.layer !== "tdd")) {
      issues.push(makeIssue({
        code: "TEST_COVERAGE_INVALID",
        message: `Coverage record ${coverage.test} must point to a real ${coverage.kind} TEST chunk.`,
        severity: newRuleSeverity,
        file: test?.file,
        chunk: coverage.test,
      }));
      continue;
    }
    for (const id of [...coverage.subjects, ...coverage.childTests, ...coverage.unitTargets]) {
      if (!indexes.chunks.has(id)) {
        issues.push(makeIssue({
          code: "TEST_COVERAGE_INVALID",
          message: `Coverage ${coverage.test} references missing chunk ${id}.`,
          severity: newRuleSeverity,
          file: test.file,
          chunk: coverage.test,
        }));
      }
    }
    if (direct && coverage.testTdds.length !== 0) {
      issues.push(makeIssue({
        code: "TEST_COVERAGE_INVALID",
        message: `Direct TEST ${test.id} obtains its test file from its own binding.`,
        file: test.file,
        chunk: test.id,
        field: "testTdds",
      }));
    }
    for (const tdd of coverage.testTdds) {
      if (fileLayer(tdd) !== "tdd" || !indexes.documentFiles.has(tdd)) {
        issues.push(makeIssue({
          code: "TEST_COVERAGE_INVALID",
          message: `Coverage ${coverage.test} references non-canonical or missing test TDD ${tdd}.`,
          severity: newRuleSeverity,
          file: test.file,
          chunk: coverage.test,
          field: "testTdds",
        }));
      }
    }
    if (direct && coverage.requiredRuns.length === 0) {
      addPending(issues, validation, requiredScope, strictNewProfile, {
        owner: test.id,
        closeAt: graphTestExecution ? test.layer : "tdd",
        message: `TEST ${test.id} has no graph-owned required run yet.`,
        file: test.file,
        field: "requiredRuns",
      });
    } else if (coverage.requiredRuns.length === 0) {
      issues.push(makeIssue({
        code: "TEST_COVERAGE_INVALID",
        message: `Coverage ${coverage.test} must declare at least one real required run.`,
        severity: newRuleSeverity,
        file: test.file,
        chunk: coverage.test,
        field: "requiredRuns",
      }));
    }
    for (const run of coverage.requiredRuns) {
      if (!direct) {
        const prior = legacyRunOwners.get(run.id);
        if (prior !== undefined && prior !== coverage.test) {
          issues.push(makeIssue({
            code: "TEST_COVERAGE_INVALID",
            message: `Required run id ${run.id} is reused by ${prior} and ${coverage.test}.`,
            severity: newRuleSeverity,
            file: test.file,
            chunk: coverage.test,
            field: "requiredRuns",
          }));
        } else {
          legacyRunOwners.set(run.id, coverage.test);
        }
        if (run.execution !== undefined) {
          issues.push(makeIssue({
            code: "TEST_COVERAGE_INVALID",
            message: `TEST ${test.id} run ${run.id} can define execution only in ait-specgraph/2.`,
            file: test.file,
            chunk: test.id,
            field: "requiredRuns.execution",
          }));
        }
      } else if (graphTestExecution && run.execution === undefined && STAGE_RANK[validation.stage] >= STAGE_RANK[test.layer]) {
        addPending(issues, validation, requiredScope, strictNewProfile, {
          owner: test.id,
          closeAt: test.layer,
          message: `TEST ${test.id} run ${run.id} has no graph execution entry.`,
          file: test.file,
          field: "requiredRuns.execution",
        });
      }
      const scenario = run.scenario === null ? undefined : indexes.chunks.get(run.scenario);
      const runInvalid = direct
        ? run.testTdd !== undefined || (run.scenario !== null && (coverage.kind !== "module" ||
          scenario === undefined || scenario.file !== test.file || scenario.role === "root"))
        : run.testTdd === undefined || !coverage.testTdds.includes(run.testTdd) ||
          (run.scenario !== null && scenario?.file !== run.testTdd);
      if (runInvalid) {
        issues.push(makeIssue({
          code: "TEST_COVERAGE_INVALID",
          message: direct
            ? `Required run ${run.id} must use ${test.id}'s own test file and a local module scenario when specified.`
            : `Required run ${run.id} is not bound to this coverage's real test TDD or scenario.`,
          severity: newRuleSeverity,
          file: test.file,
          chunk: coverage.test,
          field: "requiredRuns",
        }));
      }
    }

    if (coverage.kind === "module") {
      const fileChunks = indexes.chunksByFile.get(test.file) ?? [];
      const responsibilities = fileChunks.filter((chunk) => chunk.role === "responsibility");
      const expectedSubjects = new Set(responsibilities.map((chunk) => chunk.id));
      const childFiles = new Set<Protocol.SpecFile>();
      const unitFiles = new Set<Protocol.SpecFile>();
      const testTddFiles = new Set<Protocol.SpecFile>();
      for (const responsibility of responsibilities) {
        for (const edge of outgoingEdges(indexes, responsibility.id, "decomposes")) {
          const target = indexes.chunks.get(edge.dst);
          if (target) childFiles.add(target.file);
        }
        for (const edge of outgoingEdges(indexes, responsibility.id, "details")) {
          const target = indexes.chunks.get(edge.dst);
          if (target) unitFiles.add(target.file);
        }
      }
      for (const edge of outgoingEdges(indexes, test.id, "details")) {
        const target = indexes.chunks.get(edge.dst);
        if (target && edgeFacts.testArtifactFiles.has(target.file)) testTddFiles.add(target.file);
      }
      const expectedChildTests = new Set(
        [...childFiles].map((file) => targetTestChunk(indexes, file)?.id).filter((id): id is string => id !== undefined),
      );
      const expectedUnitTargets = new Set(
        [...unitFiles].map((file) => targetTestChunk(indexes, file)?.id).filter((id): id is string => id !== undefined),
      );
      if (![...expectedSubjects].every((id) => coverage.subjects.includes(id)) ||
        coverage.subjects.some((id) => (direct && indexes.chunks.get(id)?.role === "test") ||
          !isDescendant(id, indexes.rootsByFile.get(test.file)?.id ?? "", indexes.structuralOutgoing)) ||
        !setEquals(new Set(coverage.childTests), expectedChildTests) ||
        !setEquals(new Set(coverage.unitTargets), expectedUnitTargets) ||
        !setEquals(new Set(coverage.testTdds), testTddFiles)) {
        issues.push(makeIssue({
          code: "TEST_COVERAGE_INVALID",
          message: direct
            ? `Module TEST ${coverage.test} does not match its responsibilities, direct child TESTs, and unit targets.`
            : `Module TEST ${coverage.test} does not match its file responsibilities, direct child TESTs, unit targets, and test TDDs.`,
          severity: newRuleSeverity,
          file: test.file,
          chunk: coverage.test,
        }));
      }
    } else if (direct) {
      const root = indexes.rootsByFile.get(test.file);
      if (root === undefined || !setEquals(new Set(coverage.subjects), new Set([root.id])) ||
        coverage.childTests.length > 0 || coverage.unitTargets.length > 0) {
        issues.push(makeIssue({
          code: "TEST_COVERAGE_INVALID",
          message: `Unit TEST ${coverage.test} must cover the ordinary artifact of its own TDD root.`,
          file: test.file,
          chunk: test.id,
        }));
      }
    } else {
      const owners = artifactFacts.byTdd.get(test.file) ?? [];
      const ownerIds = new Set(owners.map((binding) => binding.owner));
      const detailSources = new Set(
        (indexes.chunksByFile.get(test.file) ?? []).flatMap((chunk) =>
          (indexes.incoming.get(chunk.id) ?? [])
            .filter((edge) => edge.rel === "details")
            .map((edge) => edge.src)),
      );
      const allowedSubjects = new Set([...ownerIds, ...detailSources]);
      const requiredOwnerPresent = [...ownerIds].every((owner) => coverage.subjects.includes(owner));
      const invalidSubject = coverage.subjects.some((subject) => !allowedSubjects.has(subject));
      const selfTesting = edgeFacts.testArtifactFiles.has(test.file);
      const validTestTdds = selfTesting
        ? setEquals(new Set(coverage.testTdds), new Set([test.file]))
        : coverage.testTdds.length > 0 && coverage.testTdds.every((file) => edgeFacts.testArtifactFiles.has(file));
      if (!requiredOwnerPresent || invalidSubject || coverage.childTests.length > 0 ||
        coverage.unitTargets.length > 0 || !validTestTdds) {
        issues.push(makeIssue({
          code: "TEST_COVERAGE_INVALID",
          message: `Unit TEST ${coverage.test} does not match its artifact owner and independent test TDD mapping.`,
          severity: newRuleSeverity,
          file: test.file,
          chunk: coverage.test,
        }));
      }
    }
  }

  for (const chunk of indexes.chunks.values()) {
    if (chunk.role !== "test" || (chunk.layer !== "fsd" && chunk.layer !== "tdd")) continue;
    if (direct && !artifactFacts.byOwner.has(chunk.id)) {
      addPending(issues, validation, requiredScope, strictNewProfile, {
        owner: chunk.id,
        closeAt: graphTestExecution ? chunk.layer : "tdd",
        message: `TEST ${chunk.id} has no unique test artifact binding yet.`,
        file: chunk.file,
      });
    }
    const records = coverageByTest.get(chunk.id) ?? [];
    if (records.length === 0) {
      addPending(issues, validation, requiredScope, strictNewProfile, {
        owner: chunk.id,
        closeAt: graphTestExecution ? chunk.layer : "tdd",
        message: `TEST chunk ${chunk.id} has no graph TestCoverage record.`,
        file: chunk.file,
      });
    } else if (records.length > 1) {
      issues.push(makeIssue({
        code: "TEST_COVERAGE_INVALID",
        message: `TEST chunk ${chunk.id} has ${records.length} coverage records; exactly one is allowed.`,
        severity: newRuleSeverity,
        file: chunk.file,
        chunk: chunk.id,
      }));
    }
  }
  const runGraphIssue = validateTestRunPrerequisites(snapshot);
  if (runGraphIssue !== undefined) issues.push(runGraphIssue);
}

function validateCompleteness(
  snapshot: ValidationGraph,
  indexes: SpecIndexes,
  edgeFacts: EdgeValidationFacts,
  artifactFacts: ArtifactFacts,
  validation: Specs.ValidationInput,
  requiredScope: ReadonlySet<Protocol.ChunkId>,
  issues: Protocol.Issue[],
  strictNewProfile: boolean,
): void {
  for (const root of indexes.rootsByFile.values()) {
    if (root.layer !== "tdd") continue;
    const sources = edgeFacts.detailSourceFiles.get(root.file);
    if (sources === undefined || sources.size === 0) {
      addPending(issues, validation, requiredScope, strictNewProfile, {
        owner: root.id,
        closeAt: "tdd",
        message: `TDD file ${root.file} has no real details source from an FSD file.`,
        file: root.file,
      });
    }
    const bindings = edgeFacts.direct ? artifactFacts.byOwner.get(root.id) : artifactFacts.byTdd.get(root.file);
    if (bindings === undefined || bindings.length === 0) {
      addPending(issues, validation, requiredScope, strictNewProfile, {
        owner: root.id,
        closeAt: "tdd",
        message: `TDD file ${root.file} has no unique artifact binding.`,
        file: root.file,
      });
    }
  }

  const useBoundaries = new Set(snapshot.dependencyUses.map((use) =>
    `${use.boundaryConsumer}\u0000${use.boundaryProvider}`));
  for (const edge of snapshot.edges) {
    if (edge.rel !== "depends_on" || !indexes.chunks.has(edge.src) || !indexes.chunks.has(edge.dst)) continue;
    const key = `${edge.src}\u0000${edge.dst}`;
    if (!useBoundaries.has(key)) {
      addPending(issues, validation, requiredScope, strictNewProfile, {
        owner: edge.src,
        closeAt: "fsd",
        message: `Sibling dependency ${edge.src} -> ${edge.dst} has no concrete dependencyUses contract.`,
        file: indexes.chunks.get(edge.src)?.file,
      });
    }
  }
}

function validatePolicy(
  snapshot: ValidationGraph,
  validation: Specs.ValidationInput,
  issues: Protocol.Issue[],
): void {
  if (validation.policy.profile !== snapshot.profile) {
    issues.push(makeIssue({
      code: "POLICY_INVALID",
      message: `Validation policy profile ${validation.policy.profile} does not match snapshot profile ${snapshot.profile}.`,
      field: "validation.policy.profile",
    }));
  }
  if (!SHA256_RE.test(validation.policy.fingerprint)) {
    issues.push(makeIssue({
      code: "POLICY_INVALID",
      message: "Validation policy fingerprint must be a lowercase SHA-256 digest.",
      field: "validation.policy.fingerprint",
    }));
  }
  if ((snapshot.graphSchema === "ait-specgraph/2" || snapshot.profile === "spec-evolution/1") && !validation.policy.strictCore) {
    issues.push(makeIssue({
      code: "POLICY_INVALID",
      message: snapshot.graphSchema === "ait-specgraph/2" ? "ait-specgraph/2 requires strictCore=true."
        : "spec-evolution/1 requires strictCore=true; report/warn policy cannot disable core invariants.",
      field: "validation.policy.strictCore",
    }));
  }
}

function mergeFailureIssues(
  base: Protocol.Issue[],
  failure: Protocol.Failure,
): Protocol.Issue[] {
  const result = [...base];
  if (failure.details?.issues.length) result.push(...failure.details.issues);
  else result.push(makeIssue({ code: failure.code, message: failure.error }));
  return result;
}

function validateTargetDeclarations(
  snapshot: ValidationGraph,
  indexes: SpecIndexes,
  artifactFacts: ArtifactFacts,
  contentChunks: Iterable<Specs.Chunk>,
  issues: Protocol.Issue[],
): void {
  const direct = snapshot.graphSchema === "ait-specgraph/2";
  const scope = { root: snapshot.project.cwd };
  for (const chunk of contentChunks) {
    const root = indexes.rootsByFile.get(chunk.file);
    if (!direct && (chunk.layer !== "tdd" || root?.id !== chunk.id)) continue;
    const target = direct ? artifactFacts.normalizedTargetByOwner.get(chunk.id)
      : artifactFacts.normalizedTargetByTdd.get(chunk.file);
    let fence: { delimiter: string; yaml: boolean; lines: string[] } | undefined;
    let declared = false;
    const invalidDeclaration = () => issues.push(makeIssue({
      code: "ARTIFACT_BINDING_INVALID", message: direct
        ? "target_file must occur on its unique graph artifact owner and match that owner's target."
        : "target_file must agree with the file's unique graph-owned target.",
      file: chunk.file, chunk: chunk.id, field: "target_file",
    }));
    for (const line of chunk.content.split(/\r\n|\r|\n/)) {
      const marker = FENCE_RE.exec(line);
      if (fence === undefined) {
        if (marker !== null && (marker[1]![0] !== "`" || !marker[2]!.includes("`"))) {
          fence = { delimiter: marker[1]!, yaml: marker[2]!.trim().toLowerCase() === "yaml", lines: [] };
        }
        continue;
      }
      if (marker === null || marker[1]![0] !== fence.delimiter[0] ||
        marker[1]!.length < fence.delimiter.length || marker[2]!.trim() !== "") {
        if (fence.yaml) fence.lines.push(line);
        continue;
      }
      const yaml = fence.yaml ? fence.lines.join("\n") : null;
      fence = undefined;
      if (yaml === null) continue;
      const containsDeclaration = TARGET_DECLARATION_RE.test(yaml);
      if (!direct && !containsDeclaration) continue;
      try {
        const record: unknown = parseYaml(yaml, { logLevel: "silent" });
        const hasDeclaration = record !== null && typeof record === "object" && !Array.isArray(record) && "target_file" in record;
        if (direct && !hasDeclaration && !containsDeclaration) continue;
        const value = hasDeclaration ? record.target_file : undefined;
        if (!declared && typeof value === "string" && value.trim() !== "" && target !== undefined) {
          const normalized = direct ? normalizePath({ scope, path: value }) : undefined;
          const matches = direct ? normalized?.ok && normalized.data.identity === target
            : normalizeTargetFile(value) === target;
          if (matches) {
            declared = true;
            continue;
          }
        }
      } catch {
        if (!containsDeclaration) continue;
      }
      invalidDeclaration();
      declared = true;
    }
    if ((fence?.yaml && TARGET_DECLARATION_RE.test(fence.lines.join("\n"))) ||
      (direct && target !== undefined && !declared)) invalidDeclaration();
  }
}

type ReadInterface = (id: Protocol.ChunkId) => Protocol.Result<Specs.InterfaceText> | undefined;

function validateGraph(
  snapshot: ValidationGraph,
  validation: Specs.ValidationInput,
  indexes: SpecIndexes,
  contentChunks: ReadonlyMap<Protocol.ChunkId, Specs.Chunk>,
  readInterface: ReadInterface,
  issues: Protocol.Issue[],
): void {
  const direct = snapshot.graphSchema === "ait-specgraph/2";
  const strictNewProfile = direct || snapshot.profile === "spec-evolution/1";
  const newRuleSeverity: Protocol.Issue["severity"] = strictNewProfile ? "block" : "warning";
  validatePolicy(snapshot, validation, issues);
  if (validation.stage === "codegen" && validation.required.length === 0) {
    issues.push(makeIssue({
      code: "REQUIRED_INVALID",
      message: "codegen validation requires at least one real target chunk id.",
      field: "validation.required",
    }));
  }
  if ((direct || !strictNewProfile) && validation.stage === "final" && snapshot.chunks.length === 0) {
    issues.push(makeIssue({
      code: "SPEC_INVALID",
      message: "An empty initialized snapshot cannot be presented as a completed final specification.",
    }));
  }

  validateStoredContentRelations(snapshot.profile, contentChunks.values(), issues);
  validateNewProfileNames(indexes, issues, newRuleSeverity);
  const edgeFacts = validateEdgesAndReachability(snapshot, indexes, issues, validation.stage);
  const continuation = validateContinuation(snapshot, validation, indexes, issues);
  const requiredScope = buildRequiredScope(snapshot, validation, indexes, issues, continuation);
  validatePendingOrigins(continuation, validation, issues);
  const artifactFacts = validateArtifactBindings(snapshot, indexes, issues);
  if (strictNewProfile) validateTargetDeclarations(snapshot, indexes, artifactFacts, contentChunks.values(), issues);
  validateInterfaces(snapshot, indexes, edgeFacts, issues, newRuleSeverity, readInterface);
  validateDownwardStructure(indexes, edgeFacts, validation, requiredScope, issues, strictNewProfile, newRuleSeverity);
  validateTestCoverage(snapshot, indexes, edgeFacts, artifactFacts, validation, requiredScope, issues,
    strictNewProfile, newRuleSeverity, contentChunks);
  validateCompleteness(snapshot, indexes, edgeFacts, artifactFacts, validation, requiredScope, issues, strictNewProfile);
}

function finishReport(
  revision: Specs.SemanticRevision,
  candidate: Protocol.Result<Specs.SemanticRevision>,
  validation: Specs.ValidationInput,
  issues: Protocol.Issue[],
): Protocol.Result<Protocol.CheckReport> {
  if (!candidate.ok) {
    return specFailure(
      candidate.code,
      candidate.error,
      mergeFailureIssues(issues, candidate),
    );
  }
  if (revision !== candidate.data) {
    issues.push(makeIssue({
      code: "SNAPSHOT_REVISION_MISMATCH",
      message: `Snapshot revision ${revision} does not match candidate semantic revision ${candidate.data}.`,
      field: "snapshot.revision",
    }));
  }

  const stableIssues = sortAndDedupeIssues(issues);
  const normalizedValidation: Specs.ValidationInput = {
    ...validation,
    required: [...new Set(validation.required)].sort(compareText),
  };
  const reportHash = hashReport({
    candidateRevision: candidate.data,
    validation: normalizedValidation,
    issues: stableIssues,
  });
  if (!reportHash.ok) {
    return specFailure(
      reportHash.code,
      reportHash.error,
      mergeFailureIssues(stableIssues, reportHash),
    );
  }
  return {
    ok: true,
    data: {
      passed: !stableIssues.some((issue) => issue.severity === "block"),
      issues: stableIssues,
      fingerprint: reportHash.data,
    },
  };
}

function readIndexedContent(view: IndexedView): Protocol.Result<Map<Protocol.ChunkId, Specs.Chunk>> {
  const nodes = new Map(view.graph.nodes.map((node) => [node.id, node]));
  const entries = new Map(view.index.chunks.map((entry) => [entry.id, entry]));
  const content = new Map<Protocol.ChunkId, Specs.Chunk>();

  for (const document of view.documents) {
    // The managed source already carries accepted chunk digests. Verify the
    // selected document's original bytes and Markdown boundaries without
    // hashing those chunks again.
    const parsed = parseSpecDocument({
      file: document.file,
      version: document.version,
      content: document.content,
      selection: { before: document, changedIds: [], expectedIds: document.chunks.map((range) => range.id) },
    });
    if (!parsed.ok) return parsed;
    const actual = parsed.data.document;
    if (actual.sha256 !== document.sha256 || actual.headerEndByte !== document.headerEndByte ||
      !sameChunkRanges(actual.chunks, document.chunks)) {
      return specFailure("SOURCE_INVALID", `Document ${document.file} differs from its indexed source.`, [makeIssue({
        code: "SOURCE_INVALID", message: "Document bytes and recorded ranges do not match.", file: document.file,
      })]);
    }
    for (const chunk of parsed.data.chunks) {
      const entry = entries.get(chunk.id)!;
      if (chunk.title !== entry.title || chunk.summary !== entry.summary || chunk.startLine !== entry.startLine) {
        return specFailure("SOURCE_INVALID", `Indexed metadata does not match chunk ${chunk.id}.`, [makeIssue({
          code: "SOURCE_INVALID", message: "Title, summary or line does not match the selected source.",
          file: document.file, chunk: chunk.id, line: chunk.startLine,
        })]);
      }
      content.set(chunk.id, { ...nodes.get(chunk.id)!, ...chunk, file: document.file });
    }
  }
  return { ok: true, data: content };
}

/** Read the same real Markdown heading from a verified selected chunk. */
function readIndexedInterface(chunk: Specs.Chunk): Protocol.Result<Specs.InterfaceText> {
  let fence: string | undefined;
  let start: number | undefined;
  let end: number | undefined;
  let lineIndex = -1;
  for (const line of chunk.content.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)) {
    lineIndex += 1;
    const text = line[0].replace(/[\r\n]+$/, "");
    if (fence !== undefined) {
      const closing = /^ {0,3}(`+|~+)[ \t]*$/.exec(text)?.[1];
      if (closing !== undefined && closing[0] === fence[0] && closing.length >= fence.length) fence = undefined;
      continue;
    }
    const opening = FENCE_RE.exec(text);
    if (opening !== null && (opening[1]![0] !== "`" || !opening[2]!.includes("`"))) {
      fence = opening[1]!;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/.exec(text);
    if (heading === null) continue;
    if (start !== undefined && end === undefined && heading[1]!.length <= 3) end = line.index;
    if (heading[1] !== "###" || (heading[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim() !== "对外接口") continue;
    if (start !== undefined) {
      const message = `Chunk ${chunk.id} contains more than one public-interface heading.`;
      return specFailure("SPEC_INVALID", message, [makeIssue({
        code: "PUBLIC_INTERFACE_DUPLICATE", message, file: chunk.file, chunk: chunk.id,
        field: "public-interface", line: chunk.startLine + lineIndex,
      })]);
    }
    start = line.index + line[0].length;
  }
  if (start === undefined) return { ok: true, data: { state: "missing", source: chunk.source } };
  const content = chunk.content.slice(start, end);
  return { ok: true, data: content.trim() === ""
    ? { state: "empty", source: chunk.source, heading: "对外接口", content: "" }
    : { state: "present", source: chunk.source, heading: "对外接口", content } };
}

function validateIndexedSpec(input: {
  view: IndexedView;
  validation: Specs.ValidationInput;
}): Protocol.Result<Protocol.CheckReport> {
  if (Object.keys(input).length !== 2 || !Object.hasOwn(input, "validation")) {
    return specFailure("USAGE_ERROR", "validateSpec input requires only view and validation.");
  }
  const validation = SpecsValidationInputSchema.safeParse(input.validation);
  if (!validation.success) {
    return specFailure("USAGE_ERROR", "validateSpec validation input is invalid.",
      zodFailureIssues("validation", validation.error));
  }
  const view = input.view;
  // The shared schema verifies the indexed graph, source bindings and selected
  // document presence as part of computing this semantic projection.
  const candidate = hashSnapshot(view);
  if (!candidate.ok) return candidate;
  if (!isDeepStrictEqual(view.policy, validation.data.policy) ||
    view.profileState.view !== view.policy.profile) {
    return specFailure("STALE_INPUT", "Validation policy does not match the indexed view.", [makeIssue({
      code: "STALE_INPUT", message: "Use the policy captured with the current indexed view.", field: "validation.policy",
    })]);
  }
  // Every indexed file and graph node participates in structural validation,
  // including final-stage reports. Only selected documents need fresh parsing.
  const content = readIndexedContent(view);
  if (!content.ok) return content;
  const snapshot: ValidationGraph = {
    project: view.project,
    version: view.version,
    revision: view.revision,
    profile: view.policy.profile,
    ...(view.graph.graphSchema === undefined ? {} : { graphSchema: view.graph.graphSchema }),
    chunks: view.graph.nodes,
    documents: view.documents,
    edges: view.graph.edges,
    artifacts: view.graph.artifacts,
    testCoverage: view.graph.testCoverage,
    interfaceExports: view.graph.interfaceExports,
    dependencyUses: view.graph.dependencyUses,
    ...view.business,
  };
  const issues: Protocol.Issue[] = [];
  const indexes = buildSpecIndexes(snapshot, issues, new Set(view.index.documents.map(({ file }) => file)));
  validateGraph(snapshot, validation.data, indexes, content.data, (id) => {
    const chunk = content.data.get(id);
    return chunk === undefined ? undefined : readIndexedInterface(chunk);
  }, issues);
  return finishReport(view.revision, candidate, validation.data, issues);
}

/** Validate a complete inspection snapshot or the managed candidate and scope. */
export function validateSpec(input: {
  snapshot: Specs.Snapshot;
  validation: Specs.ValidationInput;
}): Protocol.Result<Protocol.CheckReport>;
export function validateSpec(input: {
  view: IndexedView;
  validation: Specs.ValidationInput;
}): Protocol.Result<Protocol.CheckReport>;
export function validateSpec(input: {
  snapshot: Specs.Snapshot;
  validation: Specs.ValidationInput;
} | {
  view: IndexedView;
  validation: Specs.ValidationInput;
}): Protocol.Result<Protocol.CheckReport> {
  if (input !== null && typeof input === "object" && "view" in input) {
    return Object.hasOwn(input, "view") ? validateIndexedSpec(input)
      : specFailure("USAGE_ERROR", "validateSpec input requires its own view property.");
  }
  const parsed = readSpecInput(input);
  if (!parsed.ok) return parsed;
  const { snapshot, validation } = parsed.data;
  const issues: Protocol.Issue[] = [];
  const indexes = buildSpecIndexes(snapshot, issues);
  validateDocumentProjection(snapshot, indexes, issues);
  const reader = createChunkReader({ snapshot });
  if (!reader.ok) return reader;
  validateGraph(snapshot, validation, indexes, new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk])),
    (id) => reader.data.read(id, "public-interface"), issues);
  const { revision, ...semantic } = snapshot;
  return finishReport(revision, hashSnapshot(semantic), validation, issues);
}
