// [TDD]-specgraph_tests — 图存储、纯模型、组合读取与查询的模块验收。
// 同时覆盖 legacy-v019、历史 ait-specgraph/1 和现行 ait-specgraph/2。
//
// v0.5 形态约束（与 Python 版 specgraph.py 一致）：
// - `specs` 是**数组**（按 uri 排序），节点身份是 uri，索引靠 `.find()`/位置而非字符串键；
// - 边为 `{src,dst,rel,weight,metadata}`，来源在 `metadata.source`（无顶层 `source`）；
// - 关系**不从命名或文档结构推断**：sync 只重建节点、保留显式边，一切边只由 addEdge 出生；
// - 视图专属字段 heading/summary/target_file 由 combinedView 随取随算，不落入图文件。
//
// 可写用例使用独立临时 project-docs（docs/{prd,fsd,tdd} + .meta）；
// 固定项目与显式历史图的查询读取原件。内联文档用行数组 join，避免 ``` 围栏自嵌套。

import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash, Hash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";

import { createSourceResolver, resolveSources } from "../src/context/sources.js";

import { commitWriteSet } from "../src/foundation/io.js";
import * as capturedIo from "../src/foundation/io.js";
import { resolveProjectRoot, type ProjectRoot } from "../src/foundation/root.js";
import type * as Foundation from "../src/foundation/types.js";
import { dumpModel } from "../src/foundation/yaml.js";
import * as capturedYaml from "../src/foundation/yaml.js";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import * as documentParser from "../src/doc-model/chunk-parser.js";
import {
  VersionMetaSchema,
  encodeIndexedGraph,
  hashChangeBatch,
  hashEvidence,
  hashHistory,
  hashMutation,
  hashSnapshot,
  hashStorage,
  materializeSpecStorage,
  type GenerationReadSelection,
  type IndexedProposal,
  type IndexedView,
  type SelectedGenerationView,
  type Spec,
  type SpecGraph,
  type Specs,
} from "../src/doc-model/schemas.js";
import * as capturedCodec from "../src/doc-model/schemas.js";
import { applyLayerDecision, reviewLayer } from "../src/new-model/model-manager.js";
import { validateInvariants, validateSpec } from "../src/new-model/validator.js";
import type * as Protocol from "../src/protocol/types.js";
import {
  IndexManager,
  rebuildBaseline as rebuildStoredBaseline,
} from "../src/indexing/index-manager.js";
import {
  SpecGraphStore,
  SpecGraphError,
  combinedView,
  emptySpecState,
  readStoredGraph,
  syncSpecgraph,
  type EdgeRel,
  type SpecGraphErrorCode,
  type ViewEdge,
} from "../src/specgraph/graph-model.js";
import type { Direction } from "../src/api/types.js";
import {
  queryDeps,
  analyzeImpact,
} from "../src/specgraph/queries.js";
import {
  projectHistoricalSpecChange,
  proposeConfirmedPromotion,
  proposeSpecChange,
  proposeSpecRestore,
  queryRelations,
  readTestScope,
  resolveArtifact,
} from "../src/specgraph/model.js";
import {
  querySpecRelations,
  readActiveVersionIdentity,
  readMutationSnapshot,
  readSpecSnapshot,
  readVersionIdentity,
} from "../src/specgraph/snapshot.js";
import { searchSpecContent } from "../src/search/keyword-search.js";
import { summarizeSpecs } from "../src/search/baseline-summary.js";
import { openVersion, prepareLayerChange } from "../src/versioning/version-manager.js";
import { copyOrdinaryProjectFiles, ordinaryProjectRoot } from "./fixtures/lifecycle.js";

let tmpDirs: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-specgraph-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // 清理失败仅告警不 fail（Windows 文件锁容忍）。
      console.warn(`afterEach 清理失败（忽略）: ${dir}`, err);
    }
  }
  tmpDirs = [];
});

/** 搭建合法 project-docs 骨架（docs/{prd,fsd,tdd} + .meta），返回 ProjectRoot。 */
function makeRoot(): ProjectRoot {
  const base = mkTmp();
  const pd = path.join(base, "project-docs");
  const docs = path.join(pd, "docs");
  const meta = path.join(pd, ".meta");
  for (const d of [
    docs,
    meta,
    path.join(docs, "prd"),
    path.join(docs, "fsd"),
    path.join(docs, "tdd"),
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return { cwd: base, root: pd, docs, meta };
}

/** 写一组 docs 文件：key 为相对 docs 的路径，value 为行数组。 */
function writeDocs(root: ProjectRoot, files: Record<string, string[]>): void {
  for (const [rel, lines] of Object.entries(files)) {
    fs.writeFileSync(path.join(root.docs, rel), lines.join("\n"), "utf-8");
  }
}

/** 重建基线索引（节点来源；sync 只从索引生成节点）。 */
function reindexBaseline(root: ProjectRoot): void {
  new IndexManager(root).rebuildBaseline();
}

/**
 * 标准三层 docs 树：PRD 根→FSD 根、split→子 FSD 根、split→TDD，
 * 且结构通道（根→内部 split）由 id 前缀天然成立。
 */
const ALPHA_TREE: Record<string, string[]> = {
  "prd/[PRD]-alpha.md": [
    "<!-- @id:[PRD]-alpha -->",
    "## alpha PRD 根",
    "alpha 根内容。",
  ],
  "fsd/[FSD]-alpha.md": [
    "<!-- @id:[FSD]-alpha -->",
    "## alpha FSD 根",
    "alpha FSD 内容。",
    "<!-- @id:[FSD]-alpha:beta -->",
    "## beta split",
    "beta split 内容。",
  ],
  "fsd/[FSD]-alpha-beta.md": [
    "<!-- @id:[FSD]-alpha-beta -->",
    "## alpha-beta FSD 根",
    "alpha-beta 内容。",
    "<!-- @id:[FSD]-alpha-beta:gamma -->",
    "## gamma split",
    "gamma split 内容。",
  ],
  "tdd/[TDD]-gamma.md": [
    "<!-- @id:[TDD]-gamma -->",
    "## gamma TDD",
    "gamma TDD 内容。",
  ],
};

/** alpha 树的全部 chunk id（节点集合的期望值）。 */
const ALPHA_IDS: string[] = [
  "[PRD]-alpha",
  "[FSD]-alpha",
  "[FSD]-alpha:beta",
  "[FSD]-alpha-beta",
  "[FSD]-alpha-beta:gamma",
  "[TDD]-gamma",
];

/** 无关子树（impact 不得触及）。 */
const OMEGA_TREE: Record<string, string[]> = {
  "prd/[PRD]-omega.md": [
    "<!-- @id:[PRD]-omega -->",
    "## omega PRD 根",
    "omega 根内容。",
  ],
  "fsd/[FSD]-omega.md": [
    "<!-- @id:[FSD]-omega -->",
    "## omega FSD 根",
    "omega FSD 内容。",
  ],
};

/** 孤立 TDD 节点对（无树边，用于手工构环）。 */
const ISOLATED_TDD_PAIR: Record<string, string[]> = {
  "tdd/[TDD]-m.md": ["<!-- @id:[TDD]-m -->", "## m TDD", "m 内容。"],
  "tdd/[TDD]-n.md": ["<!-- @id:[TDD]-n -->", "## n TDD", "n 内容。"],
};

/** baseline 节点 uri。 */
function bu(layer: string, chunkId: string): string {
  return `spec:${layer}:baseline:${chunkId}`;
}

function graphPathOf(root: ProjectRoot, version?: string): string {
  const name = version === undefined ? "specgraph.yaml" : `specgraph-${version}.yaml`;
  return path.join(root.meta, name);
}

function writeYaml(file: string, text: string): void {
  fs.writeFileSync(file, text, "utf-8");
}

function readBytes(root: ProjectRoot, version?: string): Buffer {
  return fs.readFileSync(graphPathOf(root, version));
}

/** 图规格的最小合法形态（specs 为数组、边带 weight + metadata）。 */
interface GraphFixtureSpec {
  uri: string;
  title: string;
  type: string;
  version: string;
  chunk_id: string;
  file: string;
  metadata: Record<string, unknown>;
}

interface GraphFixtureEdge {
  src: string;
  dst: string;
  rel: string;
  weight: number;
  metadata: Record<string, unknown>;
}

/** 以 Python 当前形态拼图文件文本（YAML 超集）。 */
function graphText(specs: GraphFixtureSpec[], edges: GraphFixtureEdge[]): string {
  const lines = ["version: 1", "updated: null", "specs:"];
  for (const s of specs) {
    lines.push(`  - uri: ${JSON.stringify(s.uri)}`);
    lines.push(`    title: ${JSON.stringify(s.title)}`);
    lines.push(`    type: ${s.type}`);
    lines.push(`    version: ${s.version}`);
    lines.push(`    chunk_id: ${JSON.stringify(s.chunk_id)}`);
    lines.push(`    file: ${JSON.stringify(s.file)}`);
    lines.push("    metadata:");
    for (const [k, v] of Object.entries(s.metadata)) {
      lines.push(`      ${k}: ${JSON.stringify(v)}`);
    }
  }
  if (edges.length === 0) {
    lines.push("edges: []");
  } else {
    lines.push("edges:");
    for (const e of edges) {
      lines.push(`  - src: ${JSON.stringify(e.src)}`);
      lines.push(`    dst: ${JSON.stringify(e.dst)}`);
      lines.push(`    rel: ${e.rel}`);
      lines.push(`    weight: ${e.weight}`);
      lines.push("    metadata:");
      for (const [k, v] of Object.entries(e.metadata)) {
        lines.push(`      ${k}: ${JSON.stringify(v)}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

function node(
  chunkId: string,
  version: string,
  file: string,
  title: string,
  type: string,
): GraphFixtureSpec {
  return {
    uri: `spec:${type}:${version}:${chunkId}`,
    title,
    type,
    version,
    chunk_id: chunkId,
    file,
    metadata: version === "baseline" ? { source: "baseline" } : { source: "version" },
  };
}

/** 图上全部边三元组（用于断言"某类边不存在"）。 */
function triplesOf(edges: Array<{ src: string; dst: string; rel: string }>): string[] {
  return edges.map((e) => `${e.src}\t${e.rel}\t${e.dst}`).sort();
}

function expectSpecGraphError(fn: () => void, code: SpecGraphErrorCode): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SpecGraphError);
    expect((err as SpecGraphError).code).toBe(code);
    return;
  }
  expect.unreachable(`应抛出 SpecGraphError(${code})`);
}

/** 图文件里的节点（specs 是数组，只能按位置/`.find()` 取，不能用字符串键）。 */
function nodeById(
  graph: { specs: ReadonlyArray<Spec> },
  chunkId: string,
): Spec | undefined {
  return graph.specs.find((s) => s.chunk_id === chunkId);
}

/** 为图测试写入真实版本索引及可枚举的版本记录。 */
function writeGraphVersionIndex(
  root: ProjectRoot,
  version: string,
  specs: GraphFixtureSpec[],
  status: "developing" | "committed" | "merged" = "developing",
): void {
  writeYaml(path.join(root.meta, `chunks-index-${version}.yaml`), JSON.stringify({
    version: 1, scope: "version", version_name: version, status,
    chunks: specs.map((spec) => ({
      id: spec.chunk_id, file: spec.file, heading: spec.title, level: 2,
      action: "modify", state: status === "developing" ? "working" : "committed",
      commit_id: status === "developing" ? null : "c11",
    })),
  }));
  const versions = path.join(root.meta, "versions");
  fs.mkdirSync(versions, { recursive: true });
  writeYaml(path.join(versions, `${version}.yaml`), [
    `version: ${version}`, "created_at: '2026-01-01T00:00:00.000Z'",
  ].join("\n"));
}

/** 固定旧 mtime，确保同一毫秒内的意外重写也能被检测。 */
function snapshotFiles(files: string[]): Map<string, { bytes: Buffer; mtime: number }> {
  const oldTime = new Date("2000-01-01T00:00:00.000Z");
  return new Map(files.map((file) => {
    fs.utimesSync(file, oldTime, oldTime);
    return [file, { bytes: fs.readFileSync(file), mtime: fs.statSync(file).mtimeMs }];
  }));
}

function expectFilesUnchanged(before: Map<string, { bytes: Buffer; mtime: number }>): void {
  for (const [file, snapshot] of before) {
    expect(fs.readFileSync(file).equals(snapshot.bytes), file).toBe(true);
    expect(fs.statSync(file).mtimeMs, file).toBe(snapshot.mtime);
  }
}

/** 读取原件的字节和 mtime。读用例不能为标记时间而改写原件。 */
function rememberCorpusFile(before: Map<string, { sha256: string; mtime: number }>, file: string): void {
  if (!before.has(file)) before.set(file, { sha256: parentSha256(fs.readFileSync(file)), mtime: fs.statSync(file).mtimeMs });
}

function expectCorpusFilesUnchanged(before: Map<string, { sha256: string; mtime: number }>): void {
  for (const [file, original] of before) {
    expect(parentSha256(fs.readFileSync(file)), file).toBe(original.sha256);
    expect(fs.statSync(file).mtimeMs, file).toBe(original.mtime);
  }
}

// ---------------------------------------------------------------------------
// :TEST 第 1 条 — sync
// ---------------------------------------------------------------------------

describe("legacy-v019 compatibility | preserved graph-model and query protections", () => {
describe("sync", () => {
  it("只建节点不推断边：节点与基线索引一致、edges 为空", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);

    const store = new SpecGraphStore(root);
    const graph = store.sync();

    // 节点：身份为 uri，内容取自基线索引条目
    expect(graph.specs.map((s) => s.uri).sort()).toEqual(
      [
        bu("prd", "[PRD]-alpha"),
        bu("fsd", "[FSD]-alpha"),
        bu("fsd", "[FSD]-alpha:beta"),
        bu("fsd", "[FSD]-alpha-beta"),
        bu("fsd", "[FSD]-alpha-beta:gamma"),
        bu("tdd", "[TDD]-gamma"),
      ].sort(),
    );
    const alpha = nodeById(graph, "[FSD]-alpha");
    expect(alpha).toMatchObject({
      uri: bu("fsd", "[FSD]-alpha"),
      title: "alpha FSD 根",
      type: "fsd",
      version: "baseline",
      chunk_id: "[FSD]-alpha",
      file: "fsd/[FSD]-alpha",
    });
    expect((alpha as { metadata: Record<string, unknown> }).metadata["source"]).toBe(
      "baseline",
    );

    // 关系不从文档结构推断：无显式边时边集为空
    expect(graph.edges).toEqual([]);

    // 原子写回后可读回
    const loaded = store.load();
    expect(loaded.specs.map((s) => s.chunk_id).sort()).toEqual([...ALPHA_IDS].sort());
    expect(loaded.edges).toEqual([]);
    expect(loaded.specs.every((s) => s.version === "baseline")).toBe(true);
  });

  it("显式来源边跨 sync 存活（baseline 图与版本图各自保留）", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();

    store.addEdge("baseline", "[PRD]-alpha", "[TDD]-gamma", "depends_on", "manual");
    store.addEdge("v2", "[PRD]-alpha", "[TDD]-gamma", "depends_on", "manual");

    // 再次重建：不生成任何树边，显式边须存活且不重复
    const graph = store.sync();
    expect(graph.edges).toHaveLength(1);
    expect(graph.edges[0]).toMatchObject({
      src: bu("prd", "[PRD]-alpha"),
      dst: bu("tdd", "[TDD]-gamma"),
      rel: "depends_on",
      weight: 1,
      metadata: { source: "manual" },
    });
    expect(triplesOf(graph.edges)).toEqual(triplesOf(graph.edges));
    expect(nodeById(graph, "[FSD]-alpha")).toBeDefined();

    const vgraph = store.load("v2");
    expect(vgraph.edges).toHaveLength(1);
    expect(vgraph.edges[0]).toMatchObject({
      src: "spec:prd:v2:[PRD]-alpha",
      dst: "spec:tdd:v2:[TDD]-gamma",
      rel: "depends_on",
      metadata: { source: "manual" },
    });

    // 第三次 sync 幂等：显式边不因重建翻倍，且树边仍不出现
    const again = store.sync();
    expect(again.edges).toHaveLength(1);
    expect(store.load("v2").edges).toHaveLength(1);
  });

  it("非显式来源边不保留：手写 metadata.source=baseline 的边被丢弃", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);

    const a = bu("prd", "[PRD]-alpha");
    const b = bu("tdd", "[TDD]-gamma");
    writeYaml(
      graphPathOf(root),
      graphText(
        [
          node("[PRD]-alpha", "baseline", "prd/[PRD]-alpha", "alpha PRD 根", "prd"),
          node("[TDD]-gamma", "baseline", "tdd/[TDD]-gamma", "gamma TDD", "tdd"),
        ],
        [
          // 非显式来源（EXPLICIT_SOURCES = manual / new-model-cli / fsd-declaration）
          { src: a, dst: b, rel: "depends_on", weight: 1.0, metadata: { source: "baseline" } },
          { src: a, dst: b, rel: "derives", weight: 1.0, metadata: { source: "unknown-source" } },
          // 无 metadata.source 的边同样不属显式来源
          { src: a, dst: b, rel: "details", weight: 1.0, metadata: {} },
        ],
      ),
    );

    const graph = new SpecGraphStore(root).sync();
    expect(graph.edges).toEqual([]);
    // 节点仍以索引为准（手写文件里的节点不参与）
    expect(graph.specs.map((s) => s.chunk_id).sort()).toEqual([...ALPHA_IDS].sort());
    expect(graph.specs.every((s) => s.metadata["source"] === "baseline")).toBe(true);
  });

  it("显式来源边在 sync 期只按 source 存活：悬空端点由写侧校验负责、在视图中丢弃", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);

    const a = bu("prd", "[PRD]-alpha");
    const ghost = bu("tdd", "[TDD]-ghost");
    writeYaml(
      graphPathOf(root),
      graphText(
        [
          node("[PRD]-alpha", "baseline", "prd/[PRD]-alpha", "alpha PRD 根", "prd"),
          node("[TDD]-ghost", "baseline", "tdd/[TDD]-ghost", "幽灵 TDD", "tdd"),
        ],
        [
          { src: a, dst: ghost, rel: "depends_on", weight: 1.0, metadata: { source: "manual" } },
        ],
      ),
    );

    // sync 只按 metadata.source 判定存活，不判端点是否悬空
    const graph = new SpecGraphStore(root).sync();
    expect(graph.edges).toHaveLength(1);
    expect(graph.edges[0]).toMatchObject({ src: a, dst: ghost, rel: "depends_on" });

    // 悬空端点在组合视图层被丢弃（写侧校验负责），且不报错
    const view = combinedView(root);
    expect(view.hasNode("[TDD]-ghost")).toBe(false);
    expect(view.edgesFrom("[PRD]-alpha")).toEqual([]);
    expect(view.edgesTo("[TDD]-ghost")).toEqual([]);
  });

  it("语义内容不变时不写盘（updated 与文件 mtime 不滚动）", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);

    const first = store.sync();
    const file = graphPathOf(root);
    const updated = first.updated;
    const mtime = fs.statSync(file).mtimeMs;
    expect(updated).not.toBeNull();

    const second = store.sync();
    expect(second.updated).toBe(updated);
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
  });
});

// ---------------------------------------------------------------------------
// v0.11 — 版本专用同步只更新当前未合入版本
// ---------------------------------------------------------------------------

describe("syncVersion", () => {
  it("仅更新指定版本，保留显式边和 marker；带生命周期残留的基线及其它版本逐字不变", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();
    store.addEdge("v11", "[PRD]-alpha", "[FSD]-alpha", "derives", "new-model-cli");
    store.addEdge("v11", "[FSD]-alpha:beta", "[TDD]-gamma", "depends_on", "fsd-declaration");
    store.addEdge("v11", "[FSD]-alpha", "[TDD]-gamma", "details", "manual");
    const current = store.load("v11");
    nodeById(current, "[FSD]-alpha")!.metadata["fsd_declaration_overrides"] = {};
    nodeById(current, "[FSD]-alpha:beta")!.metadata["fsd_declaration_overrides"] = { depends_on: true };
    store.save("v11", current);
    writeGraphVersionIndex(root, "v11", current.specs.map((spec) => ({
      ...spec, title: `${spec.title} 已提交`,
    })), "committed");

    const baseline = store.load();
    for (const spec of baseline.specs) {
      Object.assign(spec.metadata, {
        state: "committed", action: "modify", commit_id: "old-commit",
        fsd_declaration_overrides: {}, custom: { keep: spec.chunk_id },
      });
    }
    store.save("baseline", baseline);
    for (const version of ["v10", "v12"] as const) {
      const spec = node("[TDD]-gamma", version, "tdd/[TDD]-gamma", "原图标题", "tdd");
      writeYaml(graphPathOf(root, version), graphText([spec], []));
      writeGraphVersionIndex(root, version, [{ ...spec, title: "索引新标题" }],
        version === "v10" ? "merged" : "developing");
    }
    const files = fs.readdirSync(root.meta).sort();
    const protectedFiles = snapshotFiles([
      ...files.filter((file) => file !== "versions" && file !== "specgraph-v11.yaml")
        .map((file) => path.join(root.meta, file)),
      ...["v10", "v11", "v12"].map((version) => path.join(root.meta, "versions", `${version}.yaml`)),
      ...Object.keys(ALPHA_TREE).map((file) => path.join(root.docs, file)),
    ]);
    const currentBytes = readBytes(root, "v11");

    const synced = store.syncVersion("v11");

    expect(readBytes(root, "v11").equals(currentBytes)).toBe(false);
    expect(synced.specs.map((spec) => spec.chunk_id).sort())
      .toEqual(current.specs.map((spec) => spec.chunk_id).sort());
    expect(synced.edges).toEqual(current.edges);
    for (const spec of synced.specs) {
      expect(spec.title).toBe(`${nodeById(current, spec.chunk_id)!.title} 已提交`);
      expect(spec.metadata).toMatchObject({
        source: "version", state: "committed", action: "modify", commit_id: "c11",
      });
    }
    expect(nodeById(synced, "[FSD]-alpha")?.metadata)
      .toHaveProperty("fsd_declaration_overrides", {});
    expect(nodeById(synced, "[FSD]-alpha:beta")?.metadata)
      .toHaveProperty("fsd_declaration_overrides", { depends_on: true });
    expectFilesUnchanged(protectedFiles);
    expect(fs.readdirSync(root.meta).sort()).toEqual(files);
    const noChange = snapshotFiles([graphPathOf(root, "v11")]);
    store.syncVersion("v11");
    expectFilesUnchanged(noChange);
    expectFilesUnchanged(protectedFiles);
  });

  it("从真实索引首次建图，不读取损坏的基线或其它版本", () => {
    const root = makeRoot();
    const spec = node("[FSD]-alpha", "v11", "fsd/[FSD]-alpha", "alpha FSD 根", "fsd");
    writeGraphVersionIndex(root, "v11", [spec]);
    const unrelated = [graphPathOf(root), graphPathOf(root, "v10"),
      path.join(root.meta, "chunks-index.yaml"), path.join(root.meta, "chunks-index-v10.yaml")];
    for (const file of unrelated) writeYaml(file, "broken: [");
    const before = snapshotFiles([...unrelated, path.join(root.meta, "chunks-index-v11.yaml")]);
    const store = new SpecGraphStore(root);

    const graph = store.syncVersion("v11");

    expect(graph.specs).toHaveLength(1);
    expect(graph.specs[0]).toMatchObject({ ...spec, metadata: { source: "version", state: "working" } });
    expect(graph.edges).toEqual([]);
    expect(store.load("v11")).toEqual(graph);
    expectFilesUnchanged(before);
  });

  it("已 merged 版本返回原图，索引内容不同也不改图、updated 或 mtime", () => {
    const root = makeRoot();
    const spec = node("[TDD]-gamma", "v10", "tdd/[TDD]-gamma", "历史标题", "tdd");
    spec.metadata = { source: "version", state: "committed", action: "modify", commit_id: "c10" };
    writeYaml(graphPathOf(root, "v10"), graphText([spec], []));
    writeGraphVersionIndex(root, "v10", [{ ...spec, title: "不可覆盖历史图的索引标题" }], "merged");
    const store = new SpecGraphStore(root);
    const graph = store.load("v10");
    const before = snapshotFiles([graphPathOf(root, "v10"), path.join(root.meta, "chunks-index-v10.yaml")]);

    expect(store.syncVersion("v10")).toEqual(graph);
    expectFilesUnchanged(before);
    expect(fs.existsSync(graphPathOf(root))).toBe(false);
  });

  it.each([
    { label: "索引缺失", text: null, code: "VERSION_NOT_FOUND" },
    { label: "索引 YAML 损坏", text: "chunks: [", code: "INDEX_UNREADABLE" },
    { label: "索引 schema 非法", text: "version_name: v11\nchunks: invalid", code: "INDEX_UNREADABLE" },
  ])("$label 时真实报错，已有图不被空索引覆盖", ({ text, code }) => {
    const root = makeRoot();
    const spec = node("[FSD]-alpha", "v11", "fsd/[FSD]-alpha", "alpha", "fsd");
    writeYaml(graphPathOf(root, "v11"), graphText([spec], []));
    const indexPath = path.join(root.meta, "chunks-index-v11.yaml");
    if (text !== null) writeYaml(indexPath, text);
    const files = fs.readdirSync(root.meta).sort();
    const before = snapshotFiles(files.map((file) => path.join(root.meta, file)));

    expect(() => new SpecGraphStore(root).syncVersion("v11")).toThrowError(expect.objectContaining({
      code, message: expect.stringContaining(text === null ? "v11" : indexPath),
    }));
    expectFilesUnchanged(before);
    expect(fs.readdirSync(root.meta).sort()).toEqual(files);
  });

  it.each([
    { status: "developing", text: "specs: [" },
    { status: "developing", text: "specs: []\nedges: []\nbogus: true" },
    { status: "merged", text: "specs: [" },
  ] as const)("$status 的损坏版本图报 GRAPH_UNREADABLE 且零写入：$text", ({ status, text }) => {
    const root = makeRoot();
    writeGraphVersionIndex(root, "v11", [], status);
    const file = graphPathOf(root, "v11");
    writeYaml(file, text);
    const before = snapshotFiles([file, path.join(root.meta, "chunks-index-v11.yaml")]);

    expect(() => new SpecGraphStore(root).syncVersion("v11")).toThrowError(expect.objectContaining({
      code: "GRAPH_UNREADABLE", message: expect.stringContaining(file),
    }));
    expectFilesUnchanged(before);
    expect(fs.existsSync(graphPathOf(root))).toBe(false);
  });
});

describe("combinedView", () => {
  it("版本覆盖同 id baseline 节点，其余 baseline 节点仍在", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    new SpecGraphStore(root).sync();

    writeYaml(
      graphPathOf(root, "v1"),
      graphText(
        [
          node("[FSD]-alpha:beta", "v1", "fsd/[FSD]-alpha", "版本侧 beta 标题", "fsd"),
          node("[TDD]-gamma", "v1", "tdd/[TDD]-gamma", "gamma TDD", "tdd"),
        ],
        [],
      ),
    );

    const view = combinedView(root, "v1");
    expect(view.hasNode("[FSD]-alpha:beta")).toBe(true);
    const beta = view.nodes.get("[FSD]-alpha:beta");
    expect(beta).toMatchObject({
      chunk_id: "[FSD]-alpha:beta",
      title: "版本侧 beta 标题",
      heading: "版本侧 beta 标题",
      version: "v1",
      type: "fsd",
      file: "fsd/[FSD]-alpha",
    });
    // baseline 其余节点仍在（未覆盖的保持 baseline 身份）
    expect(view.hasNode("[PRD]-alpha")).toBe(true);
    expect(view.nodes.get("[FSD]-alpha")?.heading).toBe("alpha FSD 根");
    expect(view.nodes.get("[FSD]-alpha")?.version).toBe("baseline");
    expect(view.nodes.get("[TDD]-gamma")?.version).toBe("v1");
  });

  it("边端点坍缩到 chunk_id 并去重（同 src/dst/rel 只留一条，先到者保留）", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();

    // 版本侧与 baseline 同 chunk 三元组各一条（src/dst 为不同 uri）
    store.addEdge("baseline", "[FSD]-alpha", "[FSD]-alpha:beta", "decomposes", "manual");
    store.addEdge("v1", "[FSD]-alpha", "[FSD]-alpha:beta", "decomposes", "manual");

    const view = combinedView(root, "v1");
    const edges = view.edgesFrom("[FSD]-alpha", "decomposes");
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      src: "[FSD]-alpha",
      dst: "[FSD]-alpha:beta",
      rel: "decomposes",
      metadata: { source: "manual" },
    });
    // 端点已坍缩：视图里不存在 uri 形态的端点
    for (const e of [...view.edgesFrom("[FSD]-alpha"), ...view.edgesTo("[FSD]-alpha")]) {
      expect(e.src.startsWith("spec:")).toBe(false);
      expect(e.dst.startsWith("spec:")).toBe(false);
    }
  });

  it("depends_on 按 owned-scope 覆盖：owned 根 split 的 baseline depends_on 被版本侧取代", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();

    // baseline 显式 depends_on：owned 根 split 上的那条 + 跨文件对
    store.addEdge("baseline", "[FSD]-alpha:beta", "[TDD]-gamma", "depends_on", "manual");
    store.addEdge("baseline", "[PRD]-alpha", "[TDD]-gamma", "depends_on", "fsd-declaration");
    store.sync();

    // 版本图出现 [FSD]-alpha 这个 owned 根（其 split 的 baseline depends_on 应被版本侧取代），
    // 并在其 split 上给出自己的 depends_on
    store.addEdge("v1", "[FSD]-alpha", "[FSD]-alpha:beta", "decomposes", "new-model-cli");
    store.addEdge("v1", "[FSD]-alpha:beta", "[PRD]-alpha", "depends_on", "new-model-cli");

    const view = combinedView(root, "v1");
    // owned-scope 内被取代：baseline 的 [FSD]-alpha:beta -[depends_on]-> [TDD]-gamma 消失
    const beta = view.edgesFrom("[FSD]-alpha:beta", "depends_on");
    expect(beta).toHaveLength(1);
    expect(beta[0]).toMatchObject({
      src: "[FSD]-alpha:beta",
      dst: "[PRD]-alpha",
      metadata: { source: "new-model-cli" },
    });
    expect(view.edgesTo("[TDD]-gamma", "depends_on").map((e) => e.src)).toEqual([
      "[PRD]-alpha",
    ]);
    // 版本侧其它关系存活
    expect(view.edgesFrom("[FSD]-alpha", "decomposes")).toHaveLength(1);
    // 跨文件对（src 不是 owned 根）原样保留
    const cross = view.edgesFrom("[PRD]-alpha", "depends_on");
    expect(cross).toHaveLength(1);
    expect(cross[0]).toMatchObject({
      dst: "[TDD]-gamma",
      metadata: { source: "fsd-declaration" },
    });
  });

  it("rename 式 modify：baseline 端点重定向到替换后的 id", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();

    // baseline 侧边指向被改名的 [FSD]-alpha-beta
    store.addEdge("baseline", "[PRD]-alpha", "[FSD]-alpha-beta", "derives", "manual");
    store.sync();

    // 版本侧：改名后出现新 id（entry.id 为新 id，overrides 指向被替换的旧 id）
    writeYaml(
      graphPathOf(root, "v3"),
      graphText(
        [
          node(
            "[FSD]-alpha-beta-renamed",
            "v3",
            "fsd/[FSD]-alpha-beta",
            "alpha-beta FSD 根（改名）",
            "fsd",
          ),
        ],
        [],
      ),
    );
    writeYaml(
      path.join(root.meta, "chunks-index-v3.yaml"),
      [
        "version: 1",
        "scope: version",
        "version_name: v3",
        "status: developing",
        "chunks:",
        '  - id: "[FSD]-alpha-beta-renamed"',
        '    file: "fsd/[FSD]-alpha-beta"',
        '    heading: "alpha-beta FSD 根（改名）"',
        "    level: 2",
        "    action: modify",
        "    state: working",
        '    overrides: "[FSD]-alpha-beta"',
      ].join("\n") + "\n",
    );

    const view = combinedView(root, "v3");
    // 被改名替换的 baseline 身份被移出视图
    expect(view.hasNode("[FSD]-alpha-beta")).toBe(false);
    expect(view.hasNode("[FSD]-alpha-beta-renamed")).toBe(true);
    expect(view.nodes.get("[FSD]-alpha-beta-renamed")?.heading).toBe(
      "alpha-beta FSD 根（改名）",
    );
    // baseline 边的端点重定向到替换后的 id
    const edges = view.edgesFrom("[PRD]-alpha", "derives");
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      src: "[PRD]-alpha",
      dst: "[FSD]-alpha-beta-renamed",
      rel: "derives",
    });
  });

  it("悬空边在视图中丢弃（不报错）", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    new SpecGraphStore(root).sync();

    // 版本图里没有对应节点的端点（悬空：端点在 baseline∪version 节点集中均不存在）
    const ghost = "spec:tdd:v4:[TDD]-ghost";
    writeYaml(
      graphPathOf(root, "v4"),
      graphText(
        [],
        [
          { src: bu("prd", "[PRD]-alpha"), dst: ghost, rel: "derives", weight: 1.0, metadata: { source: "version" } },
          { src: ghost, dst: bu("tdd", "[TDD]-gamma"), rel: "depends_on", weight: 1.0, metadata: { source: "version" } },
          // 非 spec: 形态的端点无法解析为 chunk_id，同样丢弃
          { src: "urn:not-a-spec", dst: bu("tdd", "[TDD]-gamma"), rel: "derives", weight: 1.0, metadata: { source: "version" } },
        ],
      ),
    );

    const view = combinedView(root, "v4");
    // baseline 视图正常；幽灵端点未被抬升为视图节点
    expect(view.hasNode("[PRD]-alpha")).toBe(true);
    expect(view.hasNode("[TDD]-gamma")).toBe(true);
    expect(view.hasNode("[TDD]-ghost")).toBe(false);
    // 悬空端点的边全部不可见（任一端不在视图节点中即丢弃，不报错）
    expect(view.edgesFrom("[PRD]-alpha")).toEqual([]);
    expect(view.edgesTo("[TDD]-gamma")).toEqual([]);
    expect(view.edgesFrom("[TDD]-ghost")).toEqual([]);
    expect(analyzeImpact(view, "[PRD]-alpha").impacted).toEqual([]);
  });

  it("TDD 视图节点携带 target_file（从文档 yaml 声明取得），非 TDD 节点不携带", () => {
    const root = makeRoot();
    writeDocs(root, {
      ...ALPHA_TREE,
      "tdd/[TDD]-gamma.md": [
        "<!-- @id:[TDD]-gamma -->",
        "## gamma TDD",
        "",
        "```yaml",
        "target_file: src/gamma.ts",
        "```",
        "",
        "gamma 正文。",
      ],
    });
    reindexBaseline(root);
    new SpecGraphStore(root).sync();

    const view = combinedView(root);
    expect(view.nodes.get("[TDD]-gamma")?.target_file).toBe("src/gamma.ts");
    expect(view.nodes.get("[FSD]-alpha")?.target_file).toBeUndefined();
    // target_file 只是视图字段，不落图文件
    const raw = fs.readFileSync(graphPathOf(root), "utf-8");
    expect(raw).not.toContain("target_file");
    expect(raw).not.toContain("gamma.ts");
  });
});

// ---------------------------------------------------------------------------
// v0.10 — Node FSD 声明键所有权（旧 Python owned-scope 用例保留在上方）
// ---------------------------------------------------------------------------

describe("FSD 声明键所有权", () => {
  const version = "v10";
  const owner = "[FSD]-alpha:beta";
  const oldDerives = `[PRD]-alpha:old\tderives\t${owner}\tfsd-declaration`;
  const oldDependency = `${owner}\tdepends_on\t[TDD]-gamma\tfsd-declaration`;

  function fixture(marker?: Record<string, true>) {
    const root = makeRoot();
    writeDocs(root, {
      ...ALPHA_TREE,
      ...OMEGA_TREE,
      ...ISOLATED_TDD_PAIR,
      "prd/[PRD]-alpha.md": [
        "<!-- @id:[PRD]-alpha -->", "## alpha PRD 根",
        "<!-- @id:[PRD]-alpha:old -->", "## old 需求",
        "<!-- @id:[PRD]-alpha:new -->", "## new 需求",
      ],
      "fsd/[FSD]-alpha.md": [
        "<!-- @id:[FSD]-alpha -->", "## alpha FSD 根",
        `<!-- @id:${owner} -->`, "## beta split",
        "<!-- @id:[FSD]-alpha:sibling -->", "## sibling split",
      ],
    });
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();
    for (const dst of [owner, "[FSD]-alpha:sibling", "[FSD]-alpha-beta:gamma"]) {
      store.addEdge("baseline", "[PRD]-alpha:old", dst, "derives", "fsd-declaration");
    }
    store.addEdge("baseline", owner, "[TDD]-gamma", "depends_on", "fsd-declaration");
    // 同文件与跨文件的入边不归 dst 的 depends_on marker 所有。
    for (const src of ["[FSD]-alpha:sibling", "[FSD]-alpha-beta:gamma"]) {
      store.addEdge("baseline", src, owner, "depends_on", "fsd-declaration");
    }
    store.addEdge("baseline", "[PRD]-alpha", owner, "derives", "new-model-cli");
    store.addEdge("baseline", "[PRD]-omega", owner, "derives", "manual");
    store.addEdge("baseline", owner, "[FSD]-alpha-beta:gamma", "depends_on", "new-model-cli");
    store.addEdge("baseline", owner, "[TDD]-m", "depends_on", "manual");
    store.addEdge("baseline", "[PRD]-alpha", "[FSD]-alpha", "derives", "new-model-cli");

    const rootNode = node("[FSD]-alpha", version, "fsd/[FSD]-alpha", "alpha FSD 根", "fsd");
    rootNode.metadata["fsd_declaration_overrides"] = {};
    const splitNode = node(owner, version, "fsd/[FSD]-alpha", "beta split", "fsd");
    if (marker !== undefined) splitNode.metadata["fsd_declaration_overrides"] = marker;
    const graph = store.load(version);
    graph.specs = [rootNode, splitNode];
    store.save(version, graph);
    return { root, store };
  }

  function edgeRecords(root: ProjectRoot, selectedVersion?: string): string[] {
    const view = combinedView(root, selectedVersion);
    return [...view.nodes.keys()].flatMap((id) => view.edgesFrom(id))
      .map((edge) => `${edge.src}\t${edge.rel}\t${edge.dst}\t${edge.metadata["source"]}`)
      .sort();
  }

  function writeVersionIndex(root: ProjectRoot, store: SpecGraphStore): IndexManager {
    const versions = path.join(root.meta, "versions");
    fs.mkdirSync(versions, { recursive: true });
    writeYaml(path.join(versions, `${version}.yaml`), [
      `version: ${version}`, "created_at: '2026-01-01T00:00:00.000Z'",
    ].join("\n"));
    writeYaml(path.join(root.meta, `chunks-index-${version}.yaml`), JSON.stringify({
      version: 1, scope: "version", version_name: version, status: "developing",
      chunks: store.load(version).specs.map((spec) => ({
        id: spec.chunk_id, file: spec.file, heading: spec.title, level: 2,
        action: "modify", state: "working",
      })),
    }));
    return new IndexManager(root);
  }

  it.each([
    { label: "root={} 保留全部未声明键", rel: null, replace: false },
    { label: "depends_on 覆盖", rel: "depends_on", replace: true },
    { label: "depends_on 清空", rel: "depends_on", replace: false },
    { label: "derives 覆盖", rel: "derives", replace: true },
    { label: "derives 清空", rel: "derives", replace: false },
  ] as const)("$label：省略键、其它 split 与命令边保留，sync→merge 一致", ({ rel, replace }) => {
    const marker = rel === null ? undefined : { [rel]: true as const };
    const { root, store } = fixture(marker);
    let expected = edgeRecords(root);
    if (rel !== null) {
      const removed = rel === "derives" ? oldDerives : oldDependency;
      expected = expected.filter((edge) => edge !== removed);
      if (replace) {
        const src = rel === "derives" ? "[PRD]-alpha:new" : owner;
        const dst = rel === "derives" ? owner : "[TDD]-n";
        store.addEdge(version, src, dst, rel, "fsd-declaration");
        expected.push(`${src}\t${rel}\t${dst}\tfsd-declaration`);
      }
    }
    expected.sort();
    expect(edgeRecords(root, version)).toEqual(expected);

    // 版本索引不带 marker；sync 必须保留图上同 chunk 的键及空对象。
    writeVersionIndex(root, store);
    store.sync();
    const synced = store.load(version);
    expect(nodeById(synced, "[FSD]-alpha")?.metadata)
      .toHaveProperty("fsd_declaration_overrides", {});
    expect(nodeById(synced, owner)?.metadata["fsd_declaration_overrides"]).toEqual(marker);
    expect(edgeRecords(root, version)).toEqual(expected);
    const versionBytes = readBytes(root, version);

    store.mergeIntoBaseline(version);
    expect(edgeRecords(root)).toEqual(expected);
    for (const spec of store.load().specs) {
      expect(spec.version).toBe("baseline");
      expect(spec.metadata).not.toHaveProperty("fsd_declaration_overrides");
    }
    expect(readBytes(root, version).equals(versionBytes)).toBe(true);
  });

  it.each([{}, { derives: true }] as Array<Record<string, true>>)(
    "sync 优先使用索引的新 marker %j（包括空对象），不合并旧删除意图",
    (indexMarker) => {
      const { root, store } = fixture({ derives: true, depends_on: true });
      const indexes = writeVersionIndex(root, store);
      const index = indexes.loadVersionIndex(version);
      const entry = index.chunks.find((chunk) => chunk.id === owner)!;
      entry.metadata["fsd_declaration_overrides"] = indexMarker;
      indexes.saveVersionIndex(index);
      const expected = edgeRecords(root).filter(
        (edge) => indexMarker["derives"] !== true || edge !== oldDerives,
      );

      store.sync();
      expect(nodeById(store.load(version), owner)?.metadata["fsd_declaration_overrides"])
        .toEqual(indexMarker);
      expect(nodeById(store.load(version), "[FSD]-alpha")?.metadata)
        .toHaveProperty("fsd_declaration_overrides", {});
      expect(edgeRecords(root, version)).toEqual(expected);
    },
  );
});

// ---------------------------------------------------------------------------
// mergeIntoBaseline — FSD:graph_model 契约
// ---------------------------------------------------------------------------

describe("mergeIntoBaseline", () => {
  it("合并当次清除所有基线节点的四个版本字段，保留自定义 metadata；后续全图 sync 不再改写", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();
    store.addEdge("baseline", "[PRD]-alpha", "[FSD]-alpha", "derives", "new-model-cli");
    store.addEdge("v11", "[FSD]-alpha", "[FSD]-alpha:beta", "decomposes", "new-model-cli");
    const baseline = store.load();
    const version = store.load("v11");
    for (const [graph, origin] of [[baseline, "retained"], [version, "promoted"]] as const) {
      for (const spec of graph.specs) {
        Object.assign(spec.metadata, {
          state: "committed", action: "modify", commit_id: `${origin}-commit`,
          fsd_declaration_overrides: {}, custom: { origin, owner: spec.chunk_id }, note: "保留",
        });
      }
    }
    store.save("baseline", baseline);
    store.save("v11", version);
    writeGraphVersionIndex(root, "v11", version.specs, "committed");
    const historical = node("[TDD]-gamma", "v10", "tdd/[TDD]-gamma", "历史图", "tdd");
    historical.metadata = { source: "version", state: "committed", action: "modify", commit_id: "c10" };
    writeYaml(graphPathOf(root, "v10"), graphText([historical], []));
    writeGraphVersionIndex(root, "v10", [historical], "merged");

    // 模拟调用方已提升的基线索引，故意留下生命周期字段；图模块不得改写索引。
    const indexes = new IndexManager(root);
    const baselineIndex = indexes.loadBaseline();
    for (const entry of baselineIndex.chunks) {
      entry.metadata = { ...(nodeById(version, entry.id) ?? nodeById(baseline, entry.id))!.metadata };
    }
    const indexFile = path.join(root.meta, "chunks-index.yaml");
    writeYaml(indexFile, JSON.stringify(baselineIndex));
    const before = snapshotFiles([
      indexFile, graphPathOf(root, "v11"), graphPathOf(root, "v10"),
      path.join(root.meta, "chunks-index-v11.yaml"), path.join(root.meta, "chunks-index-v10.yaml"),
    ]);

    store.mergeIntoBaseline("v11");

    // 必须在任何 sync 之前检查落盘结果，不能让下一次重建替 merge 清理。
    const merged = store.load();
    expect(merged.specs.map((spec) => spec.chunk_id).sort()).toEqual([...ALPHA_IDS].sort());
    for (const spec of merged.specs) {
      const original = nodeById(version, spec.chunk_id) ?? nodeById(baseline, spec.chunk_id)!;
      expect(spec.version).toBe("baseline");
      expect(spec.uri).toBe(bu(spec.type, spec.chunk_id));
      expect(spec.metadata).toEqual({ source: "baseline", custom: original.metadata["custom"], note: "保留" });
      for (const field of ["state", "action", "commit_id", "fsd_declaration_overrides"]) {
        expect(spec.metadata).not.toHaveProperty(field);
      }
    }
    expect(merged.edges).toHaveLength(2);
    expectFilesUnchanged(before);
    expect(nodeById(store.load("v11"), "[FSD]-alpha")?.metadata).toMatchObject({
      state: "committed", action: "modify", commit_id: "promoted-commit", fsd_declaration_overrides: {},
    });

    // 版本生命周期由调用方完成；全图 sync 必须跳过已合入图，并过滤索引中的旧字段。
    const versionIndex = indexes.loadVersionIndex("v11");
    versionIndex.status = "merged";
    indexes.saveVersionIndex(versionIndex);
    const stable = snapshotFiles([
      graphPathOf(root), indexFile, graphPathOf(root, "v11"), graphPathOf(root, "v10"),
      path.join(root.meta, "chunks-index-v11.yaml"), path.join(root.meta, "chunks-index-v10.yaml"),
    ]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      store.sync();
      expectFilesUnchanged(stable);
    }
  });

  it("版本节点改写为 baseline、边并入、被取代的 depends_on 删除、版本图文件不变", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();

    // baseline 侧两条：owned 根 split 的 depends_on（合入时被版本侧取代）+ 一条普通边
    store.addEdge("baseline", "[FSD]-alpha:beta", "[TDD]-gamma", "depends_on", "manual");
    store.addEdge("baseline", "[PRD]-alpha", "[TDD]-gamma", "depends_on", "fsd-declaration");
    store.sync();

    // 版本侧：owned 根 [FSD]-alpha 入图（使其 split 的 baseline depends_on 被取代）+ 自己的边
    store.addEdge("v5", "[FSD]-alpha", "[FSD]-alpha:beta", "decomposes", "new-model-cli");
    store.addEdge("v5", "[TDD]-gamma", "[PRD]-alpha", "depends_on", "new-model-cli");
    const vpath = graphPathOf(root, "v5");
    const vbytes = fs.readFileSync(vpath);

    store.mergeIntoBaseline("v5");

    const merged = store.load();
    const gamma = nodeById(merged, "[TDD]-gamma");
    expect(gamma).toMatchObject({
      uri: bu("tdd", "[TDD]-gamma"),
      version: "baseline",
      file: "tdd/[TDD]-gamma",
    });
    expect((gamma as { metadata: Record<string, unknown> }).metadata["source"]).toBe(
      "baseline",
    );
    expect(merged.specs.every((s) => s.uri.startsWith("spec:"))).toBe(true);
    expect(merged.specs.every((s) => !s.uri.includes(":v5:"))).toBe(true);

    // 无"版本身份"节点残留
    expect(merged.specs.map((s) => s.chunk_id).sort()).toEqual([...ALPHA_IDS].sort());

    // 版本侧边并入（端点改写为 baseline uri）
    const triples = triplesOf(merged.edges);
    expect(triples).toContain(
      `${bu("tdd", "[TDD]-gamma")}\tdepends_on\t${bu("prd", "[PRD]-alpha")}`,
    );
    expect(triples).toContain(
      `${bu("fsd", "[FSD]-alpha")}\tdecomposes\t${bu("fsd", "[FSD]-alpha:beta")}`,
    );
    // owned-scope 内被取代的 baseline depends_on 删除
    expect(triples).not.toContain(
      `${bu("fsd", "[FSD]-alpha:beta")}\tdepends_on\t${bu("tdd", "[TDD]-gamma")}`,
    );
    // 其它 baseline 边原样保留
    expect(triples).toContain(
      `${bu("prd", "[PRD]-alpha")}\tdepends_on\t${bu("tdd", "[TDD]-gamma")}`,
    );
    expect(merged.edges).toHaveLength(3);

    // 版本图文件保留不改
    expect(fs.readFileSync(vpath).equals(vbytes)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// addEdge — FSD:graph_model 契约
// ---------------------------------------------------------------------------

describe("addEdge", () => {
  it("幽灵端点拒绝 MISSING_ENDPOINT 且零写入", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();

    expectSpecGraphError(
      () => store.addEdge("v1", "[PRD]-ghost", "[TDD]-gamma", "depends_on", "manual"),
      "MISSING_ENDPOINT",
    );
    expectSpecGraphError(
      () => store.addEdge("v1", "[PRD]-alpha", "[TDD]-ghost", "depends_on", "manual"),
      "MISSING_ENDPOINT",
    );
    // 零写入：版本图文件不存在
    expect(fs.existsSync(graphPathOf(root, "v1"))).toBe(false);
  });

  it("重复边拒绝 DUPLICATE_EDGE 且零写入（同端点同关系）", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();

    store.addEdge("v1", "[PRD]-alpha", "[TDD]-gamma", "depends_on", "manual");
    const bytes = readBytes(root, "v1");

    expectSpecGraphError(
      () => store.addEdge("v1", "[PRD]-alpha", "[TDD]-gamma", "depends_on", "new-model-cli"),
      "DUPLICATE_EDGE",
    );
    // 零写入：字节未变，且仍只有首次那条边
    expect(readBytes(root, "v1").equals(bytes)).toBe(true);
    const vgraph = store.load("v1");
    expect(
      vgraph.edges.filter(
        (e) =>
          e.src === "spec:prd:v1:[PRD]-alpha" &&
          e.dst === "spec:tdd:v1:[TDD]-gamma" &&
          e.rel === "depends_on",
      ),
    ).toHaveLength(1);
    expect(vgraph.edges[0]?.metadata["source"]).toBe("manual");
  });

  it("持久化形态含 weight=1 与 metadata.source，端点自 baseline 物化进版本图", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();

    store.addEdge("v1", "[PRD]-alpha", "[TDD]-gamma", "depends_on", "new-model-cli");

    const vgraph = new SpecGraphStore(root).load("v1");
    expect(vgraph.edges).toHaveLength(1);
    expect(vgraph.edges[0]).toMatchObject({
      src: "spec:prd:v1:[PRD]-alpha",
      dst: "spec:tdd:v1:[TDD]-gamma",
      rel: "depends_on",
      weight: 1.0,
      metadata: { source: "new-model-cli" },
    });
    // 端点自 baseline 物化进版本图，uri 版本段为 v1；版本图只含被物化的端点
    const alpha = nodeById(vgraph, "[PRD]-alpha");
    const gamma = nodeById(vgraph, "[TDD]-gamma");
    expect(alpha).toMatchObject({ uri: "spec:prd:v1:[PRD]-alpha", version: "v1" });
    expect(gamma).toMatchObject({ uri: "spec:tdd:v1:[TDD]-gamma", version: "v1" });
    expect(vgraph.specs.map((s) => s.chunk_id).sort()).toEqual(
      ["[PRD]-alpha", "[TDD]-gamma"].sort(),
    );

    // 磁盘形态：weight 与 metadata.source 落在文件里
    const raw = fs.readFileSync(graphPathOf(root, "v1"), "utf-8");
    expect(raw).toContain("weight: 1");
    expect(raw).toContain("source: new-model-cli");
  });
});

// ---------------------------------------------------------------------------
// v0.10 — save 候选图的真实持久化入口
// ---------------------------------------------------------------------------

describe("save", () => {
  it("保存候选图并稳定排序；重复保存相同语义不改 updated、字节和 mtime", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();
    store.addEdge("v10", "[PRD]-alpha", "[FSD]-alpha:beta", "derives", "fsd-declaration");
    const candidate = store.load("v10");
    candidate.specs.reverse();
    candidate.updated = "2000-01-01T00:00:00.000Z";
    nodeById(candidate, "[FSD]-alpha:beta")!.metadata["fsd_declaration_overrides"] = { derives: true };

    store.save("v10", candidate);
    const saved = new SpecGraphStore(root).load("v10");
    expect(saved.specs.map((spec) => spec.uri)).toEqual(candidate.specs.map((spec) => spec.uri).sort());
    expect(saved.updated).not.toBeNull();
    expect(saved.updated).not.toBe(candidate.updated);
    expect(nodeById(saved, "[FSD]-alpha:beta")?.metadata)
      .toHaveProperty("fsd_declaration_overrides", { derives: true });
    const file = graphPathOf(root, "v10");
    // 固定旧 mtime，让错误的重复写盘即使发生于同一毫秒也可被检出。
    const oldTime = new Date("2000-01-01T00:00:00.000Z");
    fs.utimesSync(file, oldTime, oldTime);
    const bytes = readBytes(root, "v10");
    const mtime = fs.statSync(file).mtimeMs;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      new SpecGraphStore(root).save("v10", {
        ...saved,
        updated: "2001-01-01T00:00:00.000Z",
        specs: [...saved.specs].reverse(),
      });
      expect(store.load("v10").updated).toBe(saved.updated);
      expect(readBytes(root, "v10").equals(bytes)).toBe(true);
      expect(fs.statSync(file).mtimeMs).toBe(mtime);
    }
  });

  it.each(["未知字段", "非法 chunk_id", "非法 weight"])(
    "%s 在 save 前被 schema 拒绝：既有文件不变、新路径无残留",
    (invalidCase) => {
      const root = makeRoot();
      writeDocs(root, ALPHA_TREE);
      reindexBaseline(root);
      const store = new SpecGraphStore(root);
      store.sync();
      store.addEdge("v10", "[PRD]-alpha", "[FSD]-alpha:beta", "derives", "fsd-declaration");
      const graph = store.load("v10");
      const invalid = invalidCase === "未知字段"
        ? { ...graph, unexpected: true }
        : invalidCase === "非法 chunk_id"
          ? { ...graph, specs: [{ ...graph.specs[0], chunk_id: 42 }] }
          : { ...graph, edges: [{ ...graph.edges[0], weight: "invalid" }] };
      const bytes = readBytes(root, "v10");
      const baselineBytes = readBytes(root);
      const files = fs.readdirSync(root.meta).sort();

      for (const version of ["v10", "v-new"]) {
        expectSpecGraphError(
          () => store.save(version, invalid as unknown as SpecGraph),
          "GRAPH_UNREADABLE",
        );
      }
      expect(readBytes(root, "v10").equals(bytes)).toBe(true);
      expect(readBytes(root).equals(baselineBytes)).toBe(true);
      expect(fs.existsSync(graphPathOf(root, "v-new"))).toBe(false);
      expect(fs.readdirSync(root.meta).sort()).toEqual(files);
    },
  );
});

// ---------------------------------------------------------------------------
// :TEST 第 3~4 条 — queries
// ---------------------------------------------------------------------------

describe("queries", () => {
  it("三向单跳（in/out/both）分别返回邻接边，默认 both", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();
    // 单跳只取已存在的边：显式建一条 split→子 FSD 的 decomposes
    store.addEdge("baseline", "[FSD]-alpha:beta", "[FSD]-alpha-beta", "decomposes", "manual");

    const view = combinedView(root);
    const target = "[FSD]-alpha:beta";

    const outgoing = queryDeps(view, target, "out");
    expect(outgoing.found).toBe(true);
    expect(outgoing.target).toBe(target);
    expect(outgoing.direction).toBe("out");
    expect(outgoing.edges).toHaveLength(1);
    expect(outgoing.edges[0]).toMatchObject({
      src: target,
      dst: "[FSD]-alpha-beta",
      rel: "decomposes",
    });

    // in：id 结构通道不在单跳里（只沿已存边），显式建反向边
    store.addEdge("baseline", "[FSD]-alpha", target, "decomposes", "manual");
    const view2 = combinedView(root);

    const incoming = queryDeps(view2, target, "in");
    expect(incoming.found).toBe(true);
    expect(incoming.direction).toBe("in");
    expect(incoming.edges).toHaveLength(1);
    expect(incoming.edges[0]).toMatchObject({
      src: "[FSD]-alpha",
      dst: target,
      rel: "decomposes",
    });

    const both = queryDeps(view2, target, "both");
    expect(both.found).toBe(true);
    expect(both.direction).toBe("both");
    expect(both.edges).toHaveLength(2);

    // 默认 direction 为 both
    const dflt = queryDeps(view2, target);
    expect(dflt).toEqual(both);
  });

  const relations: EdgeRel[] = ["derives", "decomposes", "details", "depends_on"];
  const directions: Direction[] = ["in", "out", "both"];

  /** 直接读取存量边；查询不承担新模型关系合法性校验或关系迁移。 */
  function relationFixture() {
    const root = makeRoot();
    const docs = { ...ALPHA_TREE, ...ISOLATED_TDD_PAIR };
    writeDocs(root, docs);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    const graph = store.sync();
    const target = "[FSD]-alpha:beta";
    const incoming: ViewEdge[] = relations.map((rel) => ({
      src: "[PRD]-alpha", dst: target, rel, metadata: { source: "manual", note: `入边 ${rel}` },
    }));
    const outgoing: ViewEdge[] = relations.map((rel) => ({
      src: target, dst: "[TDD]-gamma", rel, metadata: { source: "manual", note: `出边 ${rel}` },
    }));
    const legacyIncoming: ViewEdge = {
      src: "[TDD]-m", dst: target, rel: "implements", metadata: { source: "manual", historical: true },
    };
    const legacyOutgoing: ViewEdge = {
      src: target, dst: "[TDD]-n", rel: "implements", metadata: { source: "manual", historical: true },
    };
    const edges: ViewEdge[] = [
      ...incoming, ...outgoing, legacyIncoming, legacyOutgoing,
      // 第二跳与不相邻边不得出现在任何关系过滤结果中。
      { src: "[TDD]-gamma", dst: "[TDD]-m", rel: "details", metadata: { source: "manual" } },
      { src: "[TDD]-m", dst: "[TDD]-n", rel: "depends_on", metadata: { source: "manual" } },
    ];
    store.save("baseline", {
      ...graph,
      edges: edges.map((edge) => ({
        ...edge,
        src: nodeById(graph, edge.src)!.uri,
        dst: nodeById(graph, edge.dst)!.uri,
        weight: 1,
      })),
    });
    const files = fs.readdirSync(root.meta).sort();
    const before = snapshotFiles([
      ...files.map((file) => path.join(root.meta, file)),
      ...Object.keys(docs).map((file) => path.join(root.docs, file)),
    ]);
    return {
      root, target, incoming, outgoing, legacyIncoming, legacyOutgoing,
      view: combinedView(root),
      expectUnchanged() {
        expectFilesUnchanged(before);
        expect(fs.readdirSync(root.meta).sort()).toEqual(files);
      },
    };
  }

  it.each(relations)("单关系 %s 与 in/out/both 相交，关系选择不改变默认 both", (rel) => {
    const fixture = relationFixture();
    const { view, target, incoming, outgoing } = fixture;
    const expectedIncoming = incoming.filter((edge) => edge.rel === rel);
    const expectedOutgoing = outgoing.filter((edge) => edge.rel === rel);
    const both = queryDeps(view, target, undefined, [rel]);
    expect(both).toEqual({
      found: true, target, direction: "both",
      edges: expect.arrayContaining([...expectedIncoming, ...expectedOutgoing]),
    });
    expect(both.edges).toHaveLength(2);
    expect(queryDeps(view, target, "both", [rel])).toEqual(both);
    expect(queryDeps(view, target, "in", [rel])).toEqual({
      found: true, target, direction: "in", edges: expectedIncoming,
    });
    expect(queryDeps(view, target, "out", [rel])).toEqual({
      found: true, target, direction: "out", edges: expectedOutgoing,
    });
    fixture.expectUnchanged();
  });

  it.each(directions)("多关系并集再与 %s 相交，不递归、不同关系同端点不合并", (direction) => {
    const fixture = relationFixture();
    const { view, target, incoming, outgoing } = fixture;
    const selected: EdgeRel[] = ["details", "depends_on"];
    const expected = [
      ...(direction === "out" ? [] : incoming),
      ...(direction === "in" ? [] : outgoing),
    ].filter((edge) => selected.includes(edge.rel as EdgeRel));
    const result = queryDeps(view, target, direction, selected);
    expect(result).toEqual({ found: true, target, direction, edges: expect.arrayContaining(expected) });
    expect(result.edges).toHaveLength(expected.length);
    expect(triplesOf(result.edges)).toEqual(triplesOf(expected));
    // 重复关系既不增加边，也不改变查询顺序或调用方参数。
    const repeated: EdgeRel[] = ["details", "depends_on", "details", "depends_on"];
    const original = [...repeated];
    expect(queryDeps(view, target, direction, repeated)).toEqual(result);
    expect(repeated).toEqual(original);
    fixture.expectUnchanged();
  });

  it.each(directions)("%s 的缺省关系保留历史边，全选四关系排除历史边，空数组只清空结果", (direction) => {
    const fixture = relationFixture();
    const { view, target, incoming, outgoing, legacyIncoming, legacyOutgoing } = fixture;
    const selected = [
      ...(direction === "out" ? [] : incoming),
      ...(direction === "in" ? [] : outgoing),
    ];
    const all = [
      ...selected,
      ...(direction === "out" ? [] : [legacyIncoming]),
      ...(direction === "in" ? [] : [legacyOutgoing]),
    ];
    const unfiltered = queryDeps(view, target, direction);
    expect(unfiltered).toEqual({ found: true, target, direction, edges: expect.arrayContaining(all) });
    expect(unfiltered.edges).toHaveLength(all.length);
    expect(queryDeps(view, target, direction, undefined)).toEqual(unfiltered);
    const filtered = queryDeps(view, target, direction, relations);
    expect(filtered.edges).toHaveLength(selected.length);
    expect(triplesOf(filtered.edges)).toEqual(triplesOf(selected));
    expect(queryDeps(view, target, direction, [])).toEqual({ found: true, target, direction, edges: [] });
    // 空过滤不修改视图；随后不过滤仍取得同一组边及原 metadata。
    expect(queryDeps(view, target, direction)).toEqual(unfiltered);
    fixture.expectUnchanged();
  });

  it("自环经 both 的出入两路只返回一次，重复 rels 不增殖", () => {
    const root = makeRoot();
    writeDocs(root, ISOLATED_TDD_PAIR);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();
    const target = "[TDD]-m";
    store.addEdge("baseline", target, target, "depends_on", "manual");
    const before = snapshotFiles([graphPathOf(root), path.join(root.meta, "chunks-index.yaml")]);
    const view = combinedView(root);
    for (const direction of directions) {
      const expected = {
        found: true, target, direction,
        edges: [{ src: target, dst: target, rel: "depends_on", metadata: { source: "manual" } }],
      };
      expect(queryDeps(view, target, direction)).toEqual(expected);
      expect(queryDeps(view, target, direction, ["depends_on", "depends_on"])).toEqual(expected);
    }
    expectFilesUnchanged(before);
  });

  it.each(["from", "to", "IN", "", null, 42])("非法方向 %j 明确拒绝 USAGE_ERROR，已有或未知目标均零写入", (direction) => {
    const fixture = relationFixture();
    for (const target of [fixture.target, "[TDD]-nope"]) {
      expect(() => queryDeps(fixture.view, target, direction as Direction)).toThrowError(
        expect.objectContaining({ code: "USAGE_ERROR", message: expect.stringContaining("direction") }),
      );
    }
    fixture.expectUnchanged();
  });

  it.each([
    { label: "历史关系只能读、不能作为筛选值", rels: ["implements"] },
    { label: "未知关系不能被忽略", rels: ["details", "unknown"] },
    { label: "CLI 拼写不是领域关系名", rels: ["depends-on"] },
    { label: "关系须为字符串", rels: [42] },
    { label: "关系项不能为 null", rels: [null] },
    { label: "关系项不能缺失", rels: new Array(1) },
    { label: "关系须为数组", rels: "details" },
    { label: "null 不等于缺省", rels: null },
    { label: "对象不是关系数组", rels: { details: true } },
  ])("$label：USAGE_ERROR 且零写入", ({ rels }) => {
    const fixture = relationFixture();
    for (const target of [fixture.target, "[TDD]-nope"]) {
      expect(() => queryDeps(fixture.view, target, "both", rels as EdgeRel[])).toThrowError(
        expect.objectContaining({ code: "USAGE_ERROR", message: expect.stringContaining("rels") }),
      );
    }
    fixture.expectUnchanged();
  });

  it.each(directions)("%s 查询未知或孤立目标时保留 found 区别及方向，不推导结构边", (direction) => {
    const fixture = relationFixture();
    const { view } = fixture;
    for (const rels of [undefined, [], ["details"]] as Array<EdgeRel[] | undefined>) {
      expect(queryDeps(view, "[TDD]-nope", direction, rels)).toEqual({
        found: false, target: "[TDD]-nope", direction, edges: [],
      });
      // 根存在带冒号的子 split，但无存储边；邻接查询不生成结构边。
      expect(queryDeps(view, "[FSD]-alpha", direction, rels)).toEqual({
        found: true, target: "[FSD]-alpha", direction, edges: [],
      });
    }
    fixture.expectUnchanged();
  });

  it("不存在目标返回 found=false（不抛错）", () => {
    const root = makeRoot();
    writeDocs(root, ALPHA_TREE);
    reindexBaseline(root);
    new SpecGraphStore(root).sync();
    const view = combinedView(root);

    const res = queryDeps(view, "[TDD]-nope");
    expect(res.found).toBe(false);
    expect(res.target).toBe("[TDD]-nope");
    expect(res.edges).toEqual([]);

    const impact = analyzeImpact(view, "[TDD]-nope");
    expect(impact).toEqual({ found: false, impacted: [], count: 0 });
  });

  it("impact 沿五类通道传播且不含无关节点", () => {
    const root = makeRoot();
    writeDocs(root, {
      ...ALPHA_TREE,
      ...OMEGA_TREE,
      "tdd/[TDD]-solo.md": [
        "<!-- @id:[TDD]-solo -->",
        "## solo TDD",
        "solo 内容。",
      ],
    });
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();

    // 五类通道的边一律显式建：
    // 正向 derives / decomposes / details、id 结构子、反向 depends_on
    store.addEdge("baseline", "[PRD]-alpha", "[FSD]-alpha", "derives", "manual");
    store.addEdge("baseline", "[FSD]-alpha", "[FSD]-alpha-beta", "decomposes", "manual");
    store.addEdge("baseline", "[FSD]-alpha-beta", "[TDD]-gamma", "details", "manual");
    store.addEdge("baseline", "[TDD]-solo", "[FSD]-alpha", "depends_on", "manual");
    store.sync();

    const view = combinedView(root);
    const res = analyzeImpact(view, "[PRD]-alpha");
    expect(res.found).toBe(true);
    // derives + decomposes + details + id 结构子([FSD]-alpha:beta / [FSD]-alpha-beta:gamma)
    // + 反向 depends_on（solo 依赖 [FSD]-alpha）
    expect(res.impacted).toEqual(
      [
        "[FSD]-alpha",
        "[FSD]-alpha-beta",
        "[FSD]-alpha-beta:gamma",
        "[FSD]-alpha:beta",
        "[TDD]-gamma",
        "[TDD]-solo",
      ].sort(),
    );
    expect(res.count).toBe(res.impacted.length);
    // 不含自身与无关子树
    expect(res.impacted).not.toContain("[PRD]-alpha");
    expect(res.impacted).not.toContain("[PRD]-omega");
    expect(res.impacted).not.toContain("[FSD]-omega");
  });

  it("历史结构环报告涉及的节点，影响查询仍能完成", () => {
    const root = makeRoot();
    writeDocs(root, ISOLATED_TDD_PAIR);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();
    // 手工构环：m → n → m（树关系 decomposes）
    store.addEdge("vc", "[TDD]-m", "[TDD]-n", "decomposes", "manual");
    store.addEdge("vc", "[TDD]-n", "[TDD]-m", "decomposes", "manual");
    const saved = parentTreeSnapshot(root.root);

    const view = combinedView(root, "vc");
    const cycle = validateInvariants(view).find(({ code }) => code === "SPEC_CYCLE");
    expect(cycle?.message).toContain("[TDD]-m");
    expect(cycle?.message).toContain("[TDD]-n");
    expect(analyzeImpact(view, "[TDD]-m")).toEqual({ found: true, impacted: ["[TDD]-n"], count: 1 });
    expect(parentTreeSnapshot(root.root)).toEqual(saved);
  });

  it("历史 depends_on 环仍可完成依赖影响查询", () => {
    const root = makeRoot();
    writeDocs(root, ISOLATED_TDD_PAIR);
    reindexBaseline(root);
    const store = new SpecGraphStore(root);
    store.sync();
    store.addEdge("vd", "[TDD]-m", "[TDD]-n", "depends_on", "manual");
    store.addEdge("vd", "[TDD]-n", "[TDD]-m", "depends_on", "manual");
    const saved = parentTreeSnapshot(root.root);

    const view = combinedView(root, "vd");
    expect(validateInvariants(view).map(({ code }) => code)).not.toContain("SPEC_CYCLE");
    expect(analyzeImpact(view, "[TDD]-m")).toEqual({ found: true, impacted: ["[TDD]-n"], count: 1 });
    expect(parentTreeSnapshot(root.root)).toEqual(saved);
  });
});

// ---------------------------------------------------------------------------
// 边界
// ---------------------------------------------------------------------------

describe("边界", () => {
  it("空图合法（图文件不存在 → 空图，查询全空）", () => {
    const root = makeRoot(); // 无 docs 文件、无图文件
    const store = new SpecGraphStore(root);

    const baselineGraph = store.load();
    expect(baselineGraph.specs).toEqual([]);
    expect(baselineGraph.edges).toEqual([]);

    const versionGraph = store.load("v-absent");
    expect(versionGraph.specs).toEqual([]);
    expect(versionGraph.edges).toEqual([]);

    const view = combinedView(root);
    expect(view.nodes.size).toBe(0);
    expect(view.hasNode("[PRD]-alpha")).toBe(false);
    expect(view.edgesFrom("[PRD]-alpha")).toEqual([]);
    expect(queryDeps(view, "[PRD]-alpha").found).toBe(false);
    expect(analyzeImpact(view, "[PRD]-alpha")).toEqual({
      found: false,
      impacted: [],
      count: 0,
    });

    // 空图合法：sync 写出的也是空图
    const synced = store.sync();
    expect(synced.specs).toEqual([]);
    expect(synced.edges).toEqual([]);
  });

  it("损坏图 GRAPH_UNREADABLE（含路径，fail closed）", () => {
    const root = makeRoot();
    const file = graphPathOf(root);
    const store = new SpecGraphStore(root);

    // YAML 语法损坏
    writeYaml(file, "[1, 2");
    try {
      store.load();
      expect.unreachable("应抛出 SpecGraphError(GRAPH_UNREADABLE)");
    } catch (err) {
      expect(err).toBeInstanceOf(SpecGraphError);
      expect((err as SpecGraphError).code).toBe("GRAPH_UNREADABLE");
      expect((err as Error).message).toContain(file);
    }

    // schema 校验失败同样 GRAPH_UNREADABLE（Python 历史形态：specs 曾是对象映射，
    // 当前形态要求数组，读时不再宽容该形态）
    writeYaml(
      file,
      [
        "version: 1",
        "updated: null",
        "specs:",
        '  "spec:prd:baseline:[PRD]-alpha":',
        "    chunk_id: '[PRD]-alpha'",
        "edges: []",
      ].join("\n"),
    );
    expectSpecGraphError(() => store.load(), "GRAPH_UNREADABLE");

    // 节点缺必填 chunk_id 同样拒绝
    writeYaml(
      file,
      [
        "version: 1",
        "updated: null",
        "specs:",
        "  - uri: spec:prd:baseline:[PRD]-alpha",
        "    title: alpha",
        "edges: []",
      ].join("\n"),
    );
    expectSpecGraphError(() => store.load(), "GRAPH_UNREADABLE");

    // 未知字段被 strict schema 拒绝
    writeYaml(file, ["version: 1", "updated: null", "specs: []", "edges: []", "bogus: 1"].join("\n"));
    expectSpecGraphError(() => store.load(), "GRAPH_UNREADABLE");

    // 版本图损坏同样 fail closed
    writeYaml(graphPathOf(root, "v9"), "specs: [");
    expectSpecGraphError(() => store.load("v9"), "GRAPH_UNREADABLE");
  });
});

// ---------------------------------------------------------------------------
// :TEST 第 5 条 — 显式选择的 legacy-v019 历史语料
// ---------------------------------------------------------------------------

/** 历史专项只消费调用方明确指定的原始 project-docs 或 .meta 目录。 */
function configuredCorpusProjectDocs(): string[] {
  const configured = (process.env["AIT_CORPUS_DIRS"] ?? "").split(";")
    .map((item) => item.trim()).filter(Boolean);
  return [...new Set(configured.map((item) => {
    const absolute = path.resolve(item);
    return path.basename(absolute) === ".meta" ? path.dirname(absolute) : absolute;
  }))];
}

function legacyCorpusRoot(src: string): ProjectRoot {
  const docs = path.join(src, "docs");
  const meta = path.join(src, ".meta");
  expect(fs.statSync(docs).isDirectory(), docs).toBe(true);
  expect(fs.statSync(meta).isDirectory(), meta).toBe(true);
  return { cwd: path.dirname(src), root: src, docs, meta };
}

function legacyGraphInputs(root: ProjectRoot, versions: string[]): string[] {
  return [
    path.join(root.meta, "chunks-index.yaml"), graphPathOf(root),
    ...versions.flatMap((version) => [
      path.join(root.meta, "versions", version + ".yaml"),
      path.join(root.meta, "chunks-index-" + version + ".yaml"),
      graphPathOf(root, version),
    ]),
  ];
}

/** 同步只消费图、索引和版本身份；历史图单独保留以验证不被重写。 */
function copyLegacyGraphInputs(source: ProjectRoot, versions: string[]): ProjectRoot {
  const root = makeRoot();
  for (const file of legacyGraphInputs(source, versions)) {
    const destination = path.join(root.root, path.relative(source.root, file));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(file, destination);
  }
  return root;
}

/** 文档里 ```yaml 声明的 target_file（与视图节点应对应）。 */
function declaredTargetFile(content: string): string | undefined {
  return /```yaml\s*\ntarget_file:\s*([^ \t\r\n]+)/.exec(content)?.[1];
}

/** 图文件里 specs / edges 列表的原始长度（fail closed：形态不符返回 -1）。 */
function rawListLength(file: string, key: "specs" | "edges"): number {
  if (!fs.existsSync(file)) return -1;
  const model = parseYaml(fs.readFileSync(file, "utf-8")) as Record<string, unknown> | null;
  const list = model?.[key];
  return Array.isArray(list) ? list.length : -1;
}

const historicalCorpora = configuredCorpusProjectDocs();
if (historicalCorpora.length > 0) describe("显式 legacy-v019 历史图语料", () => {
  for (const src of historicalCorpora) {
    const label = src;

    it(`加载 ${label} 的基线图与全部版本图，边数与文件一致`, () => {
      const graphRoot = legacyCorpusRoot(src);
      const store = new SpecGraphStore(graphRoot);
      const indexes = new IndexManager(graphRoot);
      const versions = indexes.listVersions();
      const originals = new Map<string, { sha256: string; mtime: number }>();
      for (const file of legacyGraphInputs(graphRoot, versions)) rememberCorpusFile(originals, file);

      // 基线图：节点与基线索引逐 id 一致；边数等于文件 edges 长度
      const baseline = store.load();
      const expected = new Set(indexes.loadBaseline().chunks.map((c) => c.id));
      expect(baseline.specs.length).toBe(expected.size);
      expect(new Set(baseline.specs.map((s) => s.chunk_id))).toEqual(expected);
      expect(baseline.specs.length).toBe(rawListLength(graphPathOf(graphRoot), "specs"));
      expect(baseline.edges.length).toBe(rawListLength(graphPathOf(graphRoot), "edges"));
      expect(baseline.edges.length).toBeGreaterThan(0);

      // 每个版本图加载成功，边数等于文件中 edges 长度、节点数等于版本索引条目数
      for (const v of versions) {
        const graph = store.load(v);
        expect(graph.specs.length).toBe(indexes.loadVersionIndex(v).chunks.length);
        expect(graph.specs.length).toBe(rawListLength(graphPathOf(graphRoot, v), "specs"));
        expect(graph.edges.length).toBe(rawListLength(graphPathOf(graphRoot, v), "edges"));
        expect(graph.specs.every((s) => s.version === v)).toBe(true);
      }
      expect(versions.length).toBeGreaterThan(0);
      expectCorpusFilesUnchanged(originals);
    });

    it(`在 ${label} 的最新版本上建组合视图：deps/impact/export 全成功，TDD target_file 与文档声明一致`, () => {
      const graphRoot = legacyCorpusRoot(src);
      const indexes = new IndexManager(graphRoot);
      const store = new SpecGraphStore(graphRoot);
      const versions = indexes.listVersions();
      expect(versions.length).toBeGreaterThan(0);
      const latest = versions[versions.length - 1]!;
      const originals = new Map<string, { sha256: string; mtime: number }>();
      for (const file of legacyGraphInputs(graphRoot, [latest])) rememberCorpusFile(originals, file);
      const view = combinedView(graphRoot, latest);

      // baseline∪version 坍缩：视图节点数不小于最新版本图节点数
      expect(view.nodes.size).toBeGreaterThanOrEqual(store.load(latest).specs.length);

      // TDD 视图节点的 target_file 与文档 yaml 声明一致
      let tddChecked = 0;
      for (const node of view.nodes.values()) {
        if (node.type !== "tdd") continue;
        expect(node.target_file).toBeDefined();
        expect(node.summary).toBeDefined();
        const doc = path.join(graphRoot.docs, `${node.file}.md`);
        const vdoc = path.join(graphRoot.root, "versions", node.version, `${node.file}.md`);
        const source = fs.existsSync(vdoc) ? vdoc : doc;
        rememberCorpusFile(originals, source);
        const content = fs.readFileSync(source, "utf8");
        const marker = `<!-- @id:${node.chunk_id} -->`;
        const start = content.indexOf(marker);
        expect(start).toBeGreaterThanOrEqual(0);
        const next = content.indexOf("<!-- @id:", start + marker.length);
        const body = content.slice(start, next === -1 ? undefined : next);
        expect(node.target_file).toBe(declaredTargetFile(body));
        tddChecked += 1;
      }
      expect(tddChecked).toBeGreaterThan(0);

      // deps / impact 对若干 chunk 成功（不抛错；found 与视图节点齐平）
      const ids = [...view.nodes.keys()];
      for (const dir of ["in", "out", "both"] as const) {
        for (const id of ids.slice(0, 10)) {
          const res = queryDeps(view, id, dir);
          expect(res.found).toBe(true);
          expect(res.direction).toBe(dir);
          expect(res.edges.every((e) => e.src === id || e.dst === id)).toBe(true);
          if (dir === "in") expect(res.edges.every((e) => e.dst === id)).toBe(true);
          if (dir === "out") expect(res.edges.every((e) => e.src === id)).toBe(true);
        }
      }
      for (const id of ids.slice(0, 10)) {
        const res = analyzeImpact(view, id);
        expect(res.found).toBe(true);
        expect(res.count).toBe(res.impacted.length);
        expect(res.impacted).not.toContain(id);
      }
      expectCorpusFilesUnchanged(originals);
    });

    it(`对 ${label} 副本执行 sync 后，已合入版本的图文件字节不变`, () => {
      const source = legacyCorpusRoot(src);
      const versions = new IndexManager(source).listVersions();
      const originals = new Map<string, { sha256: string; mtime: number }>();
      for (const file of legacyGraphInputs(source, versions)) rememberCorpusFile(originals, file);
      const graphRoot = copyLegacyGraphInputs(source, versions);
      const indexes = new IndexManager(graphRoot);
      const store = new SpecGraphStore(graphRoot);

      // 已合入版本：其版本图属只读，sync 不读不写
      const merged = indexes
        .listVersions()
        .filter((v) => indexes.loadVersionIndex(v).status === "merged");
      expect(merged.length).toBeGreaterThan(0);
      const before = new Map<string, Buffer>(
        merged.map((v) => [v, fs.readFileSync(graphPathOf(graphRoot, v))]),
      );
      const baselineTriples = triplesOf(store.load().edges);
      const baselineBytes = fs.readFileSync(graphPathOf(graphRoot));

      store.sync();

      for (const v of merged) {
        expect(fs.readFileSync(graphPathOf(graphRoot, v)).equals(before.get(v) as Buffer)).toBe(
          true,
        );
      }
      // 基线图重建后显式边三元组不变（真实语料边全部带 metadata.source）
      const rebuilt = store.load();
      expect(rebuilt.edges.length).toBeGreaterThan(0);
      expect(triplesOf(rebuilt.edges)).toEqual(baselineTriples);
      // 重建是语义幂等的：再 sync 一次基线图字节不变
      store.sync();
      expect(fs.readFileSync(graphPathOf(graphRoot)).equals(baselineBytes)).toBe(true);
      expectCorpusFilesUnchanged(originals);
    });
  }
});

});

// ---------------------------------------------------------------------------
// 日常图验收：固定小项目直接读取，只有同步用例需要独立的可写输入。
// ---------------------------------------------------------------------------

const ORDINARY_GRAPH_BASELINE_MEMBERS = [
  "project-docs/.meta/profile.json",
  "project-docs/.meta/config.yaml",
  "project-docs/.meta/spec-retiring/baseline.json",
  "project-docs/.meta/chunks-index.yaml",
  "project-docs/.meta/specgraph.yaml",
  "project-docs/docs/prd/[PRD]-greeting.md",
  "project-docs/docs/fsd/[FSD]-greeting.md",
  "project-docs/docs/tdd/[TDD]-greeting.md",
];
const ORDINARY_GRAPH_HISTORY_MEMBERS = [
  "project-docs/.meta/versions/v0.1.yaml",
  "project-docs/.meta/chunks-index-v0.1.yaml",
  "project-docs/.meta/specgraph-v0.1.yaml",
];

function rememberOrdinaryGraphMembers(members: readonly string[]): Map<string, { sha256: string; mtime: number }> {
  const before = new Map<string, { sha256: string; mtime: number }>();
  for (const member of members) rememberCorpusFile(before, path.join(ordinaryProjectRoot(), member));
  return before;
}

describe("module_specgraph_specgraph_tests | fixed ordinary graph project", () => {
  it("reads the fixed baseline and saved version graph and queries their actual relations and owners in place", async () => {
    const root = resolveProjectRoot(ordinaryProjectRoot());
    const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
    const versions = new IndexManager(root).listVersions();
    expect(versions).toEqual(["v0.1"]);
    const originals = rememberOrdinaryGraphMembers([
      ...ORDINARY_GRAPH_BASELINE_MEMBERS, ...ORDINARY_GRAPH_HISTORY_MEMBERS,
      "project-docs/.meta/spec-retiring/v0.1.json",
      "project-docs/versions/v0.1/prd/[PRD]-greeting.md",
      "project-docs/versions/v0.1/fsd/[FSD]-greeting.md",
      "project-docs/versions/v0.1/tdd/[TDD]-greeting.md",
    ]);
    const refs: Protocol.VersionRef[] = [{ kind: "baseline" }, ...versions.map((id) => ({ kind: "version" as const, id }))];
    for (const version of refs) {
      const id = version.kind === "version" ? version.id : undefined;
      const selection = id === undefined ? {} : { version: id };
      const raw = JSON.parse(fs.readFileSync(graphPathOf(root, id), "utf8")) as {
        schema: string; nodes: Specs.NodeFact[]; edges: Specs.Edge[]; artifacts: Specs.ArtifactBinding[];
      };
      const index = JSON.parse(fs.readFileSync(path.join(root.meta,
        id === undefined ? "chunks-index.yaml" : `chunks-index-${id}.yaml`), "utf8")) as IndexedView["index"];
      const graph = parentData(await readStoredGraph({ project, ...selection }), "export original fixed graph").graph;
      const snapshot = parentData(await readSpecSnapshot({ project, version }), "read original fixed snapshot");
      expect(raw.schema).toBe("ait-specgraph/2");
      expect(graph.specs.map(({ chunk_id }) => chunk_id).sort()).toEqual(raw.nodes.map(({ id }) => id).sort());
      expect(graph.specs.map(({ chunk_id }) => chunk_id).sort()).toEqual(index.chunks.map(({ id }) => id).sort());
      expect(graph.specs.every((spec) => spec.version === (id ?? "baseline"))).toBe(true);
      expect(graph.edges.length).toBe(raw.edges.length);
      expect(graph.edges.length).toBeGreaterThan(0);
      const byUri = new Map(graph.specs.map(({ uri, chunk_id }) => [uri, chunk_id]));
      expect(triplesOf(graph.edges.map(({ src, dst, rel }) => ({ src: byUri.get(src)!, dst: byUri.get(dst)!, rel }))))
        .toEqual(triplesOf(raw.edges));
      expect(triplesOf(snapshot.edges)).toEqual(triplesOf(raw.edges));
      expect(snapshot.artifacts).toEqual(raw.artifacts);
      for (const { owner, target } of raw.artifacts) {
        const chunk = snapshot.chunks.find(({ id }) => id === owner);
        expect(chunk?.summary).toBeDefined();
        expect(chunk?.content).toContain(`target_file: ${JSON.stringify(target)}`);
        expect(parentData(resolveArtifact({ snapshot, owner }), "resolve source's actual artifact owner"))
          .toMatchObject({ owner, ownerFile: chunk?.file, target });
        expect(nodeById(graph, owner)?.metadata["artifact_binding"]).toEqual({ owner, target });
      }
      for (const { id: target } of raw.nodes) {
        for (const direction of ["in", "out", "both"] as const) {
          const expected = raw.edges.filter(({ src, dst }) =>
            (direction !== "in" && src === target) || (direction !== "out" && dst === target));
          const result = parentData(await querySpecRelations({ project, ...selection, target, direction }), "query fixed graph");
          expect(result.found).toBe(true);
          expect(triplesOf(result.edges)).toEqual(triplesOf(expected));
        }
      }
      expect(parentData(await readStoredGraph({ project, ...selection }), "repeat original graph export").graph).toEqual(graph);
    }
    expectCorpusFilesUnchanged(originals);
  });

  it("syncs from a bounded fixed-project workspace and keeps the merged graph and baseline edges unchanged", async () => {
    const members = [...ORDINARY_GRAPH_BASELINE_MEMBERS, ...ORDINARY_GRAPH_HISTORY_MEMBERS];
    const originals = rememberOrdinaryGraphMembers(members);
    const cwd = mkTmp();
    copyOrdinaryProjectFiles(cwd, members);
    const root = resolveProjectRoot(cwd);
    const project = { cwd, docsRoot: root.docs, metaRoot: root.meta };
    const merged = graphPathOf(root, "v0.1");
    const before = parentTreeSnapshot(root.root);
    const historicalBytes = fs.readFileSync(merged);
    const baselineBytes = readBytes(root);
    const baseline = parentData(await readStoredGraph({ project }), "read baseline graph before maintenance").graph;
    expect(baseline.edges.length).toBeGreaterThan(0);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const synced = parentData(await syncSpecgraph({ project }), "sync only the prepared fixed graph inputs").graph;
      expect(triplesOf(synced.edges)).toEqual(triplesOf(baseline.edges));
      expect(readBytes(root)).toEqual(baselineBytes);
      expect(fs.readFileSync(merged)).toEqual(historicalBytes);
      expect(parentTreeSnapshot(root.root)).toEqual(before);
    }
    expectCorpusFilesUnchanged(originals);
  });
});

// ---------------------------------------------------------------------------
// ait-specgraph/1 — historical parent SpecGraph model + store acceptance
//
// This fixture deliberately starts from emptySpecState, creates an isolated
// working view through the production materializer and commitWriteSet,
// then lets proposeSpecChange create every document, node, edge,
// artifact binding, and TEST scope. Markdown contains no relationship or
// target-file declarations: those facts exist only in the authoritative graph.
// ---------------------------------------------------------------------------

const PARENT_VERSION = "v0.21";
const PARENT_PROFILE_PATH = "project-docs/.meta/profile.json";
const PARENT_NOTE_PATH = `project-docs/versions/${PARENT_VERSION}/fixture-note.txt`;
const PARENT_ZERO_SHA256 = "0".repeat(64);

interface ParentProjectFixture {
  project: Protocol.ProjectContext;
}

interface ParentChunkDefinition {
  id: Protocol.ChunkId;
  file: Protocol.SpecFile;
  layer: Protocol.Layer;
  containingChunk: Protocol.ChunkId | null;
  role: Specs.Chunk["role"];
  after: Protocol.ChunkId | null;
  content: string;
}

interface ParentIntegratedFixture extends ParentProjectFixture {
  version: Protocol.VersionRef;
  empty: { snapshot: Specs.Snapshot; writes: Foundation.WriteSet };
  baseline: Specs.MutationSnapshot;
  workingBefore: Specs.MutationSnapshot;
  workingAfter: Specs.MutationSnapshot;
  semanticAfter: Specs.Snapshot;
  proposal: Specs.Proposal;
  definitions: ParentChunkDefinition[];
  expectedDocuments: Map<Protocol.SpecFile, string>;
  commits: ParentCommitResult[];
}

function parentProject(): ParentProjectFixture {
  const cwd = mkTmp();
  const docsRoot = path.join(cwd, "project-docs", "docs");
  const metaRoot = path.join(cwd, "project-docs", ".meta");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });
  return { project: { cwd, docsRoot, metaRoot } };
}

function parentSha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

function parentData<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    const issues = result.details?.issues.map((issue) => issue.message).join(" | ") ?? "";
    throw new Error(
      `${label}: ${result.code}: ${result.error}${issues === "" ? "" : ` | ${issues}`}`,
    );
  }
  return result.data;
}

function parentProjectFile(
  project: Protocol.ProjectContext,
  projectPath: Protocol.ProjectPath,
): string {
  return path.join(project.cwd, ...projectPath.split("/"));
}

function parentTreeSnapshot(root: string): Map<string, { sha256: string; mtimeMs: number }> {
  const result = new Map<string, { sha256: string; mtimeMs: number }>();
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(absolute);
      } else if (entry.isFile()) {
        const relative = path.relative(root, absolute).replace(/\\/g, "/");
        result.set(relative, {
          sha256: parentSha256(fs.readFileSync(absolute)),
          mtimeMs: fs.statSync(absolute).mtimeMs,
        });
      }
    }
  };
  if (fs.existsSync(root)) visit(root);
  return result;
}

type ParentCommitResult = Extract<Awaited<ReturnType<typeof commitWriteSet>>, { ok: true }>["data"];

async function parentCommitWrites(input: {
  project: Protocol.ProjectContext;
  writeSets: readonly Foundation.WriteSet[];
  label: string;
}): Promise<ParentCommitResult> {
  for (const writeSet of input.writeSets) {
    expect(writeSet.scope.root, input.label).toBe(input.project.cwd);
  }
  const writeSet: Foundation.WriteSet = {
    scope: { root: input.project.cwd },
    changes: input.writeSets.flatMap((set) => set.changes),
  };
  expect(new Set(writeSet.changes.map((change) => change.path)).size, input.label)
    .toBe(writeSet.changes.length);
  return parentData(await commitWriteSet({ writeSet }), input.label);
}

async function parentCommitProposal(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  file: Protocol.SpecFile;
  before: Specs.MutationSnapshot;
  proposal: Pick<Specs.Proposal, "after" | "writes">;
  label: string;
}): Promise<ParentCommitResult> {
  if (input.version.kind !== "version") throw new Error("A real working version is required");
  const record = parentData(await prepareLayerChange({
    project: input.project, version: input.version.id, file: input.file,
    before: input.before, after: input.proposal.after, accepted: null,
  }), input.label + " actual change record");
  expect(record.source).toBeNull();
  return parentCommitWrites({ project: input.project,
    writeSets: [input.proposal.writes, record.writes], label: input.label });
}

function parentLayout(version: Protocol.VersionRef): Specs.LayoutView {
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
    migrationPath: null,
    retiringPath: `project-docs/.meta/spec-retiring/${version.id}.json`,
  };
}

function parentEmptyWorkingPrestate(
  baseline: Specs.MutationSnapshot,
  version: Protocol.VersionRef,
): Specs.MutationSnapshot {
  const layout = parentLayout(version);
  const semanticWithoutRevision: Omit<Specs.Snapshot, "revision"> = {
    profile: "spec-evolution/1",
    project: structuredClone(baseline.semantic.project),
    version: structuredClone(version),
    chunks: [],
    edges: [],
    documents: [],
    artifacts: [],
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  };
  const semantic: Specs.Snapshot = {
    ...semanticWithoutRevision,
    revision: parentData(hashSnapshot(semanticWithoutRevision), "hash empty working semantic"),
  };
  const profile = baseline.storage.entries.find((entry) => entry.path === PARENT_PROFILE_PATH);
  if (profile === undefined || profile.state !== "loaded") {
    throw new Error("initialized baseline did not expose the persisted profile bytes");
  }
  const absent = (
    projectPath: Protocol.ProjectPath,
    role: Specs.StorageRole,
  ): Specs.StorageEntry => ({
    path: projectPath,
    key: { role, version: structuredClone(version), file: null },
    state: "absent",
  });
  const storageWithoutFingerprint: Omit<Specs.StorageSnapshot, "fingerprint"> = {
    protocol: "spec-storage/1",
    project: structuredClone(baseline.semantic.project),
    layout: { view: layout, profilePath: PARENT_PROFILE_PATH },
    completeRoots: [{
      version: structuredClone(version),
      role: "document",
      root: layout.documentsRoot,
      filePaths: [],
    }],
    entries: [
      absent(layout.graphPath, "graph"),
      absent(layout.indexPath, "index"),
      ...(layout.historyPath === null ? [] : [absent(layout.historyPath, "history")]),
      absent(layout.retiringPath, "retiring"),
      structuredClone(profile),
    ],
  };
  const storage: Specs.StorageSnapshot = {
    ...storageWithoutFingerprint,
    fingerprint: parentData(hashStorage(storageWithoutFingerprint), "hash empty working storage"),
  };
  const mutationWithoutRevision: Omit<Specs.MutationSnapshot, "revision"> = {
    semantic,
    storage,
    policy: structuredClone(baseline.policy),
    profileState: structuredClone(baseline.profileState),
    history: null,
  };
  return {
    ...mutationWithoutRevision,
    revision: parentData(hashMutation(mutationWithoutRevision), "hash empty working mutation"),
  };
}

function historicalParentEmptyState(project: Protocol.ProjectContext) {
  const { snapshot, writes } = parentData(emptySpecState({ project }), "initialize fixture layout");
  const { graphSchema: _schema, revision: _revision, ...semantic } = snapshot;
  const bytes = parentData(encodeIndexedGraph({
    nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
  }), "encode the historical ait-specgraph/1 envelope");
  const graphPath = parentLayout({ kind: "baseline" }).graphPath;
  expect(writes.changes.filter((write) => write.path === graphPath)).toHaveLength(1);
  return {
    snapshot: { ...semantic, revision: parentData(hashSnapshot(semantic), "hash the historical empty snapshot") },
    writes: {
      ...writes,
      changes: writes.changes.map((write) => write.path === graphPath && write.action === "write"
        ? { ...write, bytes } : write),
    },
  };
}

function parentVersionMetaBytes(): Uint8Array {
  const model = VersionMetaSchema.parse({
    version: PARENT_VERSION,
    created_at: "2026-11-07T00:00:00.000Z",
    merged_at: null,
    owner: "specgraph-parent-test",
    changes: [],
    dependencies: { based_on: null, conflicts_with: [], merge_after: [] },
    snapshot: null,
    phase: "tdd-creating",
    title: "specgraph parent acceptance fixture",
    prd_locked: false,
    impl_locked: false,
    docs_commit: null,
    code_base: null,
    code_result: null,
    generation: null,
  });
  return new Uint8Array(Buffer.from(dumpModel(model), "utf8"));
}

function parentDefinitions(): ParentChunkDefinition[] {
  return [
    {
      id: "[PRD]-parent",
      file: "prd/[PRD]-parent.md",
      layer: "prd",
      containingChunk: null,
      role: "root",
      after: null,
      content: [
        "<!-- @id:[PRD]-parent -->",
        "<!-- @summary: 父级规格模型与存储闭环 -->",
        "# Parent specification",
        "**用户故事:** 维护者需要从空项目建立可追溯的完整规格图。",
        "1. 验收：文档、图、制品属主、TEST 和只读查询在同一 revision 上一致。",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-parent",
      file: "fsd/[FSD]-parent.md",
      layer: "fsd",
      containingChunk: null,
      role: "root",
      after: null,
      content: [
        "<!-- @id:[FSD]-parent -->",
        "## Parent module",
        "父模块组合规格模型、存储、有限写入和查询能力。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-parent:engine",
      file: "fsd/[FSD]-parent.md",
      layer: "fsd",
      containingChunk: "[FSD]-parent",
      role: "responsibility",
      after: "[FSD]-parent",
      content: [
        "<!-- @id:[FSD]-parent:engine -->",
        "## Parent engine",
        "以显式图增量建立唯一文件属主并提供可重读的规格事实。",
        "### 对外接口",
        "export interface ParentEngine { read(): string }",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-parent:TEST",
      file: "fsd/[FSD]-parent.md",
      layer: "fsd",
      containingChunk: "[FSD]-parent",
      role: "test",
      after: "[FSD]-parent:engine",
      content: [
        "<!-- @id:[FSD]-parent:TEST -->",
        "## Parent TEST",
        "父模块独立验收必须保留完整 TEST 正文与真实失败。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
    {
      id: "[TDD]-parent_engine",
      file: "tdd/[TDD]-parent_engine.md",
      layer: "tdd",
      containingChunk: null,
      role: "root",
      after: null,
      content: [
        "<!-- @id:[TDD]-parent_engine -->",
        "## Parent engine file design",
        "实现文件必须消费同一不可变快照并保持未改正文。",
        "",
      ].join("\n"),
    },
    {
      id: "[TDD]-parent_engine:TEST",
      file: "tdd/[TDD]-parent_engine.md",
      layer: "tdd",
      containingChunk: "[TDD]-parent_engine",
      role: "test",
      after: "[TDD]-parent_engine",
      content: [
        "<!-- @id:[TDD]-parent_engine:TEST -->",
        "## Parent engine TEST",
        "验证成功、损坏输入、陈旧 revision 与零隐式关系。",
        "",
      ].join("\n"),
    },
    {
      id: "[TDD]-specgraph_tests",
      file: "tdd/[TDD]-specgraph_tests.md",
      layer: "tdd",
      containingChunk: null,
      role: "root",
      after: null,
      content: [
        "<!-- @id:[TDD]-specgraph_tests -->",
        "## SpecGraph parent test artifact",
        "测试文件由独立测试 TDD 唯一拥有，正文不声明目标路径或关系实例。",
        "",
      ].join("\n"),
    },
    {
      id: "[TDD]-specgraph_tests:TEST",
      file: "tdd/[TDD]-specgraph_tests.md",
      layer: "tdd",
      containingChunk: "[TDD]-specgraph_tests",
      role: "test",
      after: "[TDD]-specgraph_tests",
      content: [
        "<!-- @id:[TDD]-specgraph_tests:TEST -->",
        "## SpecGraph tests TEST",
        "1. 验证测试制品独立收集、执行和清理；禁止运行子测试脚本代替。",
        "",
      ].join("\n"),
    },
  ];
}

function parentExpectedDocuments(
  definitions: readonly ParentChunkDefinition[],
): Map<Protocol.SpecFile, string> {
  const result = new Map<Protocol.SpecFile, string>();
  for (const definition of definitions) {
    result.set(definition.file, `${result.get(definition.file) ?? ""}${definition.content}`);
  }
  return result;
}

function parentChangeSet(definitions: readonly ParentChunkDefinition[]): Specs.ChangeSet {
  return {
    decisions: definitions.map((definition) => ({
      id: definition.id,
      action: "add" as const,
      content: definition.content,
      placement: { file: definition.file, after: definition.after },
      reason: `establish ${definition.id} from the complete parent design`,
    })),
    graph: {
      nodes: {
        set: definitions.map((definition) => ({
          id: definition.id,
          file: definition.file,
          layer: definition.layer,
          containingChunk: definition.containingChunk,
          role: definition.role,
        })),
        remove: [],
      },
      add: [
        { src: "[PRD]-parent", dst: "[FSD]-parent", rel: "derives" },
        { src: "[FSD]-parent:engine", dst: "[TDD]-parent_engine", rel: "details" },
        { src: "[FSD]-parent:TEST", dst: "[TDD]-specgraph_tests", rel: "details" },
      ],
      remove: [],
      artifactBindings: {
        set: [
          {
            tdd: "tdd/[TDD]-parent_engine.md",
            owner: "[TDD]-parent_engine",
            target: "src/parent-engine.ts",
          },
          {
            tdd: "tdd/[TDD]-specgraph_tests.md",
            owner: "[TDD]-specgraph_tests",
            target: "tests/specgraph.test.ts",
          },
        ],
        removeOwners: [],
      },
      testCoverage: {
        set: [
          {
            test: "[FSD]-parent:TEST",
            kind: "module",
            subjects: ["[FSD]-parent:engine"],
            testTdds: ["tdd/[TDD]-specgraph_tests.md"],
            childTests: [],
            unitTargets: ["[TDD]-parent_engine:TEST"],
            requiredRuns: [{
              id: "module_specgraph_specgraph_tests",
              testTdd: "tdd/[TDD]-specgraph_tests.md",
              scenario: "[TDD]-specgraph_tests:TEST",
            }],
          },
          {
            test: "[TDD]-parent_engine:TEST",
            kind: "unit",
            subjects: ["[TDD]-parent_engine"],
            testTdds: ["tdd/[TDD]-specgraph_tests.md"],
            childTests: [],
            unitTargets: [],
            requiredRuns: [{
              id: "unit_parent_engine",
              testTdd: "tdd/[TDD]-specgraph_tests.md",
              scenario: null,
            }],
          },
          {
            test: "[TDD]-specgraph_tests:TEST",
            kind: "unit",
            subjects: ["[TDD]-specgraph_tests"],
            testTdds: ["tdd/[TDD]-specgraph_tests.md"],
            childTests: [],
            unitTargets: [],
            requiredRuns: [{
              id: "quality_specgraph_tests",
              testTdd: "tdd/[TDD]-specgraph_tests.md",
              scenario: null,
            }],
          },
        ],
        removeTests: [],
      },
      interfaceExports: { set: [], remove: [] },
      dependencyUses: { set: [], remove: [] },
    },
  };
}

async function parentIntegratedFixture(design?: {
  definitions: ParentChunkDefinition[];
  changes: Specs.ChangeSet;
}): Promise<ParentIntegratedFixture> {
  const fixture = parentProject();
  const version: Protocol.VersionRef = { kind: "version", id: PARENT_VERSION };
  const commits: ParentCommitResult[] = [];
  const empty = historicalParentEmptyState(fixture.project);
  commits.push(await parentCommitWrites({
    project: fixture.project,
    writeSets: [empty.writes],
    label: "initialize empty baseline",
  }));
  const baseline = parentData(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "baseline" },
  }), "read initialized baseline");

  expect(baseline.semantic.graphSchema).toBeUndefined();
  const workingPrestate = parentEmptyWorkingPrestate(baseline, version);
  const materializedWorking = parentData(materializeSpecStorage({
    before: workingPrestate,
    after: workingPrestate.semantic,
    history: null,
    profileState: workingPrestate.profileState,
  }), "materialize empty working view");
  const fixtureWrites: Foundation.WriteSet = {
    scope: { root: fixture.project.cwd },
    changes: [
      {
        path: `project-docs/.meta/versions/${PARENT_VERSION}.yaml`,
        before: { state: "absent" },
        action: "write",
        bytes: parentVersionMetaBytes(),
      },
      {
        path: PARENT_NOTE_PATH,
        before: { state: "absent" },
        action: "write",
        bytes: new Uint8Array(Buffer.from("parent fixture auxiliary bytes\r\n", "utf8")),
      },
    ],
  };
  commits.push(await parentCommitWrites({
    project: fixture.project,
    writeSets: [materializedWorking.writes, fixtureWrites],
    label: "prepare empty working view",
  }));

  const workingBefore = parentData(await readMutationSnapshot({
    project: fixture.project,
    version,
  }), "read empty working view");
  const definitions = design?.definitions ?? parentDefinitions();
  const expectedDocuments = parentExpectedDocuments(definitions);
  for (const [file, content] of expectedDocuments) {
    const parsed = parentData(
      parseSpecDocument({ file, version, content }),
      `parse expected ${file}`,
    );
    expect(parsed.document.content).toBe(content);
  }
  const changes = design?.changes ?? parentChangeSet(definitions);
  const proposal = parentData(proposeSpecChange({
    before: workingBefore,
    changes,
    validation: {
      stage: "final",
      required: definitions.map((definition) => definition.id),
      pendingAllowed: false,
      policy: structuredClone(workingBefore.policy),
    },
  }), "propose complete parent specification");
  if (!proposal.report.passed) {
    throw new Error(
      `parent proposal blocked: ${proposal.report.issues.map((issue) =>
        `${issue.code}:${issue.message}`).join(" | ")}`,
    );
  }
  commits.push(await parentCommitProposal({
    project: fixture.project, version, file: definitions[0]!.file,
    before: workingBefore, proposal, label: "commit complete parent specification",
  }));
  const workingAfter = parentData(await readMutationSnapshot({
    project: fixture.project,
    version,
    expectedMutationRevision: proposal.after.revision,
  }), "reload committed parent mutation");
  const semanticAfter = parentData(await readSpecSnapshot({
    project: fixture.project,
    version,
    expectedSemanticRevision: proposal.after.semantic.revision,
  }), "reload committed parent semantic snapshot");
  return {
    ...fixture,
    version,
    empty,
    baseline,
    workingBefore,
    workingAfter,
    semanticAfter,
    proposal,
    definitions,
    expectedDocuments,
    commits,
  };
}

describe("quality_specgraph_tests", () => {
  it("keeps ordinary empty-state input and complete proposed bytes deterministic", () => {
    const fixture = parentProject(), project = Object.freeze({ ...fixture.project });
    const input = Object.freeze({ project }), original = JSON.stringify(input);
    const before = parentTreeSnapshot(fixture.project.cwd);
    const first = parentData(emptySpecState(input), "ordinary empty-state request");
    const second = parentData(emptySpecState({ project: { ...project } }), "equivalent ordinary request");
    expect(first).toEqual(second);
    expect(first.snapshot).toMatchObject({
      graphSchema: "ait-specgraph/2", chunks: [], documents: [], edges: [], artifacts: [], testCoverage: [],
    });
    expect(first.writes.changes).toHaveLength(4);
    expect(first.writes.changes.every((change) => change.action === "write" && change.before.state === "absent")).toBe(true);
    expect(first.writes.changes.map((change) => [change.path, change.action === "write" ? Buffer.from(change.bytes).toString("hex") : null]))
      .toEqual(second.writes.changes.map((change) => [change.path, change.action === "write" ? Buffer.from(change.bytes).toString("hex") : null]));
    expect(JSON.stringify(input)).toBe(original);
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
  });

  it("|", async () => {
    // Independent quality scenario 1: deterministic fixture, finite writes, and no-op maintenance.
    {
    const fixture = parentProject();
    const first = parentData(emptySpecState({ project: fixture.project }), "first empty state");
    const second = parentData(emptySpecState({ project: fixture.project }), "second empty state");
    expect(first).toEqual(second);
    expect(first.writes.scope.root).toBe(fixture.project.cwd);
    expect(first.writes.changes).toHaveLength(4);
    expect(new Set(first.writes.changes.map((change) => change.path)).size).toBe(4);
    expect(first.writes.changes.every((change) =>
      change.before.state === "absent" && change.action === "write")).toBe(true);

    const committed = await parentCommitWrites({
      project: fixture.project,
      writeSets: [first.writes],
      label: "quality empty initialization",
    });
    expect(committed.changed.sort()).toEqual(first.writes.changes.map((change) => change.path).sort());
    expect(committed.afterFingerprint).toMatch(/^[a-f0-9]{64}$/);
    const baseline = parentData(await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "baseline" },
    }), "read quality baseline");
    expect(baseline.semantic).toEqual(first.snapshot);

    const noOp = parentData(materializeSpecStorage({
      before: baseline,
      after: baseline.semantic,
      history: baseline.history,
      profileState: baseline.profileState,
    }), "no-op materialization");
    expect(noOp.writes.changes).toEqual([]);
    expect(noOp.storage.fingerprint).toBe(baseline.storage.fingerprint);

    const projectDocs = path.join(fixture.project.cwd, "project-docs");
    const beforeMaintenance = parentTreeSnapshot(projectDocs);
    const rebuilt = parentData(await rebuildStoredBaseline({
      project: fixture.project,
    }), "rebuild empty baseline");
    expect(rebuilt.index.chunks).toEqual([]);
    expect(parentTreeSnapshot(projectDocs)).toEqual(beforeMaintenance);

    const stale = await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "baseline" },
      expectedMutationRevision: "f".repeat(64),
    });
    expect(stale).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(parentTreeSnapshot(projectDocs)).toEqual(beforeMaintenance);
    }

    // Independent quality scenario 2: valid miss versus corrupt/stale read-only failures.
    {
    const fixture = await parentIntegratedFixture();
    const projectDocs = path.join(fixture.project.cwd, "project-docs");
    const beforeReads = parentTreeSnapshot(projectDocs);

    expect(parentData(queryRelations({
      snapshot: fixture.semanticAfter,
      target: "[TDD]-does_not_exist",
    }), "pure unknown relation query")).toEqual({ found: false, edges: [] });
    expect(parentData(await querySpecRelations({
      project: fixture.project,
      target: "[TDD]-does_not_exist",
      version: PARENT_VERSION,
    }), "stored unknown relation query")).toMatchObject({ found: false, edges: [] });

    const corruptSnapshot = structuredClone(fixture.semanticAfter);
    corruptSnapshot.revision = PARENT_ZERO_SHA256;
    for (const result of [
      queryRelations({ snapshot: corruptSnapshot, target: "[FSD]-parent" }),
      searchSpecContent({ snapshot: corruptSnapshot, query: "Parent" }),
      summarizeSpecs({ snapshot: corruptSnapshot }),
    ]) {
      expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    }
    const staleSemantic = await readSpecSnapshot({
      project: fixture.project,
      version: fixture.version,
      expectedSemanticRevision: "f".repeat(64),
    });
    const staleMutation = await readMutationSnapshot({
      project: fixture.project,
      version: fixture.version,
      expectedMutationRevision: "e".repeat(64),
    });
    expect(staleSemantic).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(staleMutation).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(parentTreeSnapshot(projectDocs)).toEqual(beforeReads);

    const graphPath = parentProjectFile(
      fixture.project,
      `project-docs/.meta/specgraph-${PARENT_VERSION}.yaml`,
    );
    fs.writeFileSync(graphPath, "{malformed graph", "utf8");
    const damaged = parentTreeSnapshot(projectDocs);
    const malformedSemantic = await readSpecSnapshot({
      project: fixture.project,
      version: fixture.version,
    });
    const malformedMutation = await readMutationSnapshot({
      project: fixture.project,
      version: fixture.version,
    });
    const malformedQuery = await querySpecRelations({
      project: fixture.project,
      target: "[FSD]-parent",
      version: PARENT_VERSION,
    });
    expect(malformedSemantic).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(malformedMutation).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(malformedQuery).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(parentTreeSnapshot(projectDocs)).toEqual(damaged);
    }
  });
});

describe("module_specgraph_specgraph_tests | captured semantic reads", () => {
  it("returns the same complete semantic view and mutation identity through the shared validation-only codec without materializing semantic reads", async () => {
    const fixture = await parentIntegratedFixture();
    const projectBefore = parentTreeSnapshot(fixture.project.cwd);
    const { fingerprint: _fingerprint, ...storage } = fixture.workingAfter.storage;
    const input = { semantic: fixture.workingAfter.semantic, storage, policy: fixture.workingAfter.policy,
      profileState: fixture.workingAfter.profileState, history: fixture.workingAfter.history };
    const originalInput = structuredClone(input);
    const validation = parentData(capturedCodec.validateCapturedSemanticStorage(input), "validate actual captured current storage");
    const complete = parentData(capturedCodec.finalizeCapturedMutation(input), "materialize the same captured current facts");
    expect(validation).toEqual({ revision: fixture.workingAfter.revision, storageIsMaterialized: true, hasChanges: false });
    expect(complete.snapshot).toEqual(fixture.workingAfter);
    expect(complete.materialization.writes.changes).toEqual([]);
    expect(complete.materialization.storage.fingerprint).toBe(fixture.workingAfter.storage.fingerprint);
    expect(input).toEqual(originalInput);
    const validateOnly = vi.spyOn(capturedCodec, "validateCapturedSemanticStorage");
    const materialize = vi.spyOn(capturedCodec, "finalizeCapturedMutation");
    try {
      for (const version of [{ kind: "baseline" } as const, fixture.version]) {
        validateOnly.mockClear(); materialize.mockClear();
        const expected = version.kind === "baseline" ? fixture.baseline : fixture.workingAfter;
        const semantic = parentData(await readSpecSnapshot({ project: fixture.project, version,
          expectedSemanticRevision: expected.semantic.revision }), "read complete semantic-only view");
        expect(semantic).toEqual(expected.semantic);
        expect(validateOnly).toHaveBeenCalledTimes(1);
        expect(materialize).not.toHaveBeenCalled();
        expect(validateOnly.mock.results[0]?.value).toEqual({ ok: true,
          data: { revision: expected.revision, storageIsMaterialized: true, hasChanges: false } });
        validateOnly.mockClear(); materialize.mockClear();
        const mutation = parentData(await readMutationSnapshot({ project: fixture.project, version,
          expectedMutationRevision: expected.revision }), "read complete mutation view");
        expect(mutation).toEqual(expected);
        expect(mutation.semantic).toEqual(semantic);
        expect(materialize).toHaveBeenCalledTimes(1);
        expect(validateOnly).not.toHaveBeenCalled();
      }
      expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(projectBefore);
    } finally { validateOnly.mockRestore(); materialize.mockRestore(); }
  });

  const faults = [
    "index document hash", "index chunk range", "index title", "index unknown field", "index array order",
    "graph unknown field", "graph relation enum", "graph array order",
    "history batch hash", "history required order", "history terminator",
    "raw document drift", "raw document UTF8", "missing document",
  ] as const;
  it.each(faults)("preserves the same real %s failure and source location in semantic, mutation and stored query reads", async (fault) => {
    const fixture = await parentIntegratedFixture(), layout = parentLayout(fixture.version);
    const indexPath = parentProjectFile(fixture.project, layout.indexPath);
    const graphPath = parentProjectFile(fixture.project, layout.graphPath);
    const historyPath = parentProjectFile(fixture.project, layout.historyPath!);
    const documentPath = parentProjectFile(fixture.project, `${layout.documentsRoot}/tdd/[TDD]-parent_engine.md`);
    let location: string, code: Protocol.ErrorCode = "SOURCE_INVALID";
    if (fault.startsWith("index")) {
      const index = JSON.parse(fs.readFileSync(indexPath, "utf8")) as {
        documents: { file: string; sha256: string }[];
        chunks: { id: string; title: string; range: Specs.ChunkRange }[];
        unexpected?: boolean;
      };
      if (fault === "index document hash") index.documents[0]!.sha256 = PARENT_ZERO_SHA256;
      else if (fault === "index chunk range") index.chunks[0]!.range.sha256 = PARENT_ZERO_SHA256;
      else if (fault === "index title") index.chunks[0]!.title += " stale source title";
      else if (fault === "index unknown field") index.unexpected = true;
      else index.chunks.reverse();
      fs.writeFileSync(indexPath, JSON.stringify(index) + "\n", "utf8");
      location = "before.storage.index";
    } else if (fault.startsWith("graph")) {
      const graph = JSON.parse(fs.readFileSync(graphPath, "utf8")) as {
        nodes: Specs.NodeFact[]; edges: { src: string; dst: string; rel: string }[]; unexpected?: boolean;
      };
      if (fault === "graph unknown field") graph.unexpected = true;
      else if (fault === "graph relation enum") graph.edges[0]!.rel = "implements";
      else graph.nodes.reverse();
      fs.writeFileSync(graphPath, JSON.stringify(graph) + "\n", "utf8");
      location = fault === "graph array order" ? "before.storage.graph" : `specgraph-${PARENT_VERSION}.yaml`;
    } else if (fault.startsWith("history")) {
      const history = JSON.parse(fs.readFileSync(historyPath, "utf8")) as { history: Specs.ChangeHistory };
      if (fault === "history batch hash") history.history.batches[0]!.id = `chg-${PARENT_ZERO_SHA256}`;
      else if (fault === "history required order") history.history.batches[0]!.validation.required.reverse();
      fs.writeFileSync(historyPath, JSON.stringify(history) + (fault === "history terminator" ? "\n\n" : "\n"), "utf8");
      location = "history";
    } else {
      if (fault === "raw document drift") fs.appendFileSync(documentPath, "\n原始规格字节已变化，索引仍绑定旧来源。\n", "utf8");
      else if (fault === "raw document UTF8") fs.writeFileSync(documentPath, Buffer.from([0xff, 0x80, 0x61]));
      else { fs.unlinkSync(documentPath); code = "SOURCE_MISSING"; }
      location = fault === "raw document drift" ? "before.storage.index" : "[TDD]-parent_engine.md";
    }
    const damaged = parentTreeSnapshot(fixture.project.cwd);
    const semantic = await readSpecSnapshot({ project: fixture.project, version: fixture.version });
    const mutation = await readMutationSnapshot({ project: fixture.project, version: fixture.version });
    const query = await querySpecRelations({ project: fixture.project, version: PARENT_VERSION, target: "[FSD]-parent" });
    expect(semantic, fault).toEqual(mutation);
    expect(query, fault).toEqual(semantic);
    expect(semantic, fault).toMatchObject({ ok: false, code, details: { effect: "none" } });
    if (semantic.ok) throw new Error(`Damaged captured source was accepted: ${fault}`);
    const diagnostic = [semantic.error, ...(semantic.details?.issues.map((issue) =>
      [issue.code, issue.file, issue.chunk, issue.field, issue.message].join(" ")) ?? [])].join("\n");
    expect(diagnostic, fault).toContain(location);
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(damaged);
  });

  it("preserves missing-root error priority for an actual empty stored view without accepting malformed earlier graph data", async () => {
    const fixture = parentProject(), version: Protocol.VersionRef = { kind: "version", id: PARENT_VERSION };
    const empty = historicalParentEmptyState(fixture.project);
    await parentCommitWrites({ project: fixture.project, writeSets: [empty.writes], label: "commit baseline for missing-root case" });
    const baseline = parentData(await readMutationSnapshot({ project: fixture.project, version: { kind: "baseline" } }), "read empty real baseline");
    const prestate = parentEmptyWorkingPrestate(baseline, version);
    const prepared = parentData(materializeSpecStorage({ before: prestate, after: prestate.semantic,
      history: null, profileState: prestate.profileState }), "prepare real empty working storage");
    await parentCommitWrites({ project: fixture.project, writeSets: [prepared.writes, { scope: { root: fixture.project.cwd }, changes: [{
      path: `project-docs/.meta/versions/${PARENT_VERSION}.yaml`, before: { state: "absent" }, action: "write", bytes: parentVersionMetaBytes(),
    }, { path: PARENT_NOTE_PATH, before: { state: "absent" }, action: "write", bytes: new Uint8Array(Buffer.from("source root exists\n")) }] }],
    label: "commit actual empty view and metadata" });
    const actual = parentData(await readMutationSnapshot({ project: fixture.project, version }), "read actual empty current source");
    expect(actual.semantic.chunks).toEqual([]); expect(actual.history).toBeNull();
    const layout = parentLayout(version), root = parentProjectFile(fixture.project, layout.documentsRoot);
    expect(path.dirname(root)).toBe(path.join(fixture.project.cwd, "project-docs", "versions"));
    fs.rmSync(root, { recursive: true });
    const expectMissingRoot = async () => {
      const before = parentTreeSnapshot(fixture.project.cwd);
      const semantic = await readSpecSnapshot({ project: fixture.project, version });
      const mutation = await readMutationSnapshot({ project: fixture.project, version });
      expect(semantic).toEqual(mutation);
      expect(semantic).toMatchObject({ ok: false, code: "SOURCE_MISSING", error: `document root is missing: ${layout.documentsRoot}`,
        details: { effect: "none", issues: [expect.objectContaining({ file: layout.documentsRoot })] } });
      expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
      expect(fs.existsSync(root)).toBe(false);
    };
    await expectMissingRoot();
    // This index damage belongs to the original materialization failure path;
    // the missing-root diagnostic retains its established precedence.
    fs.writeFileSync(parentProjectFile(fixture.project, layout.indexPath), "{\"damaged\":true}\n", "utf8");
    await expectMissingRoot();
    const graphPath = parentProjectFile(fixture.project, layout.graphPath);
    fs.writeFileSync(graphPath, "{malformed graph", "utf8");
    const damaged = parentTreeSnapshot(fixture.project.cwd);
    const semantic = await readSpecSnapshot({ project: fixture.project, version });
    const mutation = await readMutationSnapshot({ project: fixture.project, version });
    expect(semantic).toEqual(mutation);
    expect(semantic).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
    if (semantic.ok) throw new Error("Malformed earlier graph must remain a real source failure");
    expect(semantic.error).toContain(layout.graphPath);
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(damaged);
    expect(fs.existsSync(root)).toBe(false);
  });
});

describe("module_specgraph_specgraph_tests", () => {
  it("|", async () => {
    const fixture = await parentIntegratedFixture();
    expect(fixture.commits).toHaveLength(3);
    expect(fixture.commits.every((commit) =>
      commit.changed.length > 0 && /^[a-f0-9]{64}$/.test(commit.afterFingerprint))).toBe(true);
    expect(fixture.proposal.report.passed).toBe(true);
    expect(fixture.proposal.history.batches).toHaveLength(1);
    expect(fixture.proposal.touched).toEqual(
      fixture.definitions.map((definition) => definition.id).sort(),
    );
    expect(fixture.workingAfter.revision).toBe(fixture.proposal.after.revision);
    expect(fixture.workingAfter.storage.fingerprint)
      .toBe(fixture.proposal.after.storage.fingerprint);
    expect(fixture.workingAfter.history?.batches.map((batch) => batch.id))
      .toEqual(fixture.proposal.after.history?.batches.map((batch) => batch.id));
    expect(fixture.semanticAfter).toEqual(fixture.proposal.after.semantic);

    for (const [file, expected] of fixture.expectedDocuments) {
      const document = fixture.semanticAfter.documents.find((candidate) => candidate.file === file);
      expect(document?.content, file).toBe(expected);
      expect(document?.sha256, file).toBe(parentSha256(expected));
      expect(expected).not.toContain("target_file:");
      expect(expected).not.toContain("depends_on");
      expect(expected).not.toContain("details:");
    }
    const moduleTest = fixture.semanticAfter.chunks.find(
      (chunk) => chunk.id === "[FSD]-parent:TEST",
    );
    const artifactTest = fixture.semanticAfter.chunks.find(
      (chunk) => chunk.id === "[TDD]-specgraph_tests:TEST",
    );
    expect(moduleTest?.content).toBe(
      fixture.definitions.find((definition) => definition.id === "[FSD]-parent:TEST")?.content,
    );
    expect(artifactTest?.content).toBe(
      fixture.definitions.find((definition) =>
        definition.id === "[TDD]-specgraph_tests:TEST")?.content,
    );
    expect(fs.readFileSync(parentProjectFile(fixture.project, PARENT_NOTE_PATH))).toEqual(
      Buffer.from("parent fixture auxiliary bytes\r\n", "utf8"),
    );

    const implementationArtifact = parentData(resolveArtifact({
      snapshot: fixture.semanticAfter,
      tdd: "tdd/[TDD]-parent_engine.md",
    }), "resolve implementation artifact");
    const testArtifact = parentData(resolveArtifact({
      snapshot: fixture.semanticAfter,
      tdd: "tdd/[TDD]-specgraph_tests.md",
    }), "resolve test artifact");
    expect(implementationArtifact).toMatchObject({
      fsd: "fsd/[FSD]-parent.md",
      owner: "[TDD]-parent_engine",
      target: "src/parent-engine.ts",
    });
    expect(testArtifact).toMatchObject({
      fsd: "fsd/[FSD]-parent.md",
      owner: "[TDD]-specgraph_tests",
      target: "tests/specgraph.test.ts",
    });
    const moduleScope = parentData(readTestScope({
      snapshot: fixture.semanticAfter,
      target: "[FSD]-parent",
    }), "read module TEST scope");
    const qualityScope = parentData(readTestScope({
      snapshot: fixture.semanticAfter,
      target: "tdd/[TDD]-specgraph_tests.md",
    }), "read test artifact scope");
    expect(moduleScope.pending).toEqual([]);
    expect(moduleScope.targets).toEqual([expect.objectContaining({
      id: "[FSD]-parent:TEST",
      kind: "module",
      subjectChunks: ["[FSD]-parent:engine"],
      requiredRuns: [expect.objectContaining({ id: "module_specgraph_specgraph_tests" })],
    })]);
    expect(qualityScope.targets).toEqual([expect.objectContaining({
      id: "[TDD]-specgraph_tests:TEST",
      kind: "unit",
      subjectChunks: ["[TDD]-specgraph_tests"],
      requiredRuns: [expect.objectContaining({ id: "quality_specgraph_tests" })],
    })]);

    const projectDocs = path.join(fixture.project.cwd, "project-docs");
    const beforeQueries = parentTreeSnapshot(projectDocs);
    expect(parentData(queryRelations({
      snapshot: fixture.semanticAfter,
      target: "[FSD]-parent:engine",
      direction: "out",
      rels: ["details"],
    }), "pure details query")).toEqual({
      found: true,
      edges: [{ src: "[FSD]-parent:engine", dst: "[TDD]-parent_engine", rel: "details" }],
    });
    expect(parentData(queryRelations({
      snapshot: fixture.semanticAfter,
      target: "[FSD]-parent:engine",
      rels: [],
    }), "pure empty relation filter")).toEqual({ found: true, edges: [] });

    const explicit = parentData(await querySpecRelations({
      project: fixture.project,
      target: "[FSD]-parent:engine",
      direction: "out",
      rels: ["details"],
      version: PARENT_VERSION,
    }), "stored explicit relation query");
    const selected = parentData(await querySpecRelations({
      project: fixture.project,
      target: "[FSD]-parent:engine",
      direction: "out",
      rels: ["details"],
    }), "stored active relation query");
    expect(explicit).toMatchObject({
      found: true,
      edges: [{ src: "[FSD]-parent:engine", dst: "[TDD]-parent_engine", rel: "details" }],
      revision: fixture.semanticAfter.revision,
    });
    expect(selected).toEqual(explicit);

    const search = parentData(searchSpecContent({
      snapshot: fixture.semanticAfter,
      query: "父模块独立验收",
    }), "search complete parent TEST");
    expect(search.hits).toEqual([expect.objectContaining({
      source: expect.objectContaining({ chunk: "[FSD]-parent:TEST" }),
      text: "父模块独立验收必须保留完整 TEST 正文与真实失败。",
    })]);
    const summary = parentData(summarizeSpecs({
      snapshot: fixture.semanticAfter,
    }), "summarize parent snapshot");
    expect(summary).toMatchObject({
      revision: fixture.semanticAfter.revision,
      counts: { prd: 1, fsd: 3, tdd: 4 },
    });
    expect(summary.items).toHaveLength(8);
    expect(summary.items.find((item) => item.id === "[PRD]-parent")?.summary)
      .toBe("父级规格模型与存储闭环");

    const stored = parentData(await readStoredGraph({
      project: fixture.project,
      version: PARENT_VERSION,
    }), "read authoritative stored graph");
    expect(stored.graph.specs).toHaveLength(8);
    expect(stored.graph.edges).toHaveLength(3);
    expect(stored.graph.specs.find((spec) => spec.chunk_id === "[TDD]-specgraph_tests")?.metadata)
      .toMatchObject({
        artifact_binding: {
          tdd: "tdd/[TDD]-specgraph_tests.md",
          owner: "[TDD]-specgraph_tests",
          target: "tests/specgraph.test.ts",
        },
      });
    expect(stored.graph.specs.find((spec) =>
      spec.chunk_id === "[TDD]-specgraph_tests:TEST")?.metadata)
      .toHaveProperty("test_coverage");

    const noOp = parentData(materializeSpecStorage({
      before: fixture.workingAfter,
      after: fixture.workingAfter.semantic,
      history: fixture.workingAfter.history,
      profileState: fixture.workingAfter.profileState,
    }), "materialize committed parent no-op");
    expect(noOp.writes.changes).toEqual([]);
    expect(noOp.storage.fingerprint).toBe(fixture.workingAfter.storage.fingerprint);
    expect(parentTreeSnapshot(projectDocs)).toEqual(beforeQueries);

    const synced = parentData(await syncSpecgraph({
      project: fixture.project,
    }), "no-op authoritative graph maintenance");
    expect(synced.graph.specs).toEqual([]);
    expect(synced.graph.edges).toEqual([]);
    expect(parentTreeSnapshot(projectDocs)).toEqual(beforeQueries);
    const restarted = parentData(await readMutationSnapshot({
      project: structuredClone(fixture.project),
      version: structuredClone(fixture.version),
      expectedMutationRevision: fixture.workingAfter.revision,
    }), "restart parent mutation read");
    expect(restarted).toEqual(fixture.workingAfter);
  });
});

function parentEmptyChanges(): Specs.ChangeSet {
  return {
    decisions: [],
    graph: {
      nodes: { set: [], remove: [] }, add: [], remove: [],
      artifactBindings: { set: [], removeOwners: [] },
      testCoverage: { set: [], removeTests: [] },
      interfaceExports: { set: [], remove: [] },
      dependencyUses: { set: [], remove: [] },
    },
  };
}

function parentSource(snapshot: Specs.Snapshot, id: Protocol.ChunkId): Specs.ChunkSourceRef {
  const chunk = snapshot.chunks.find((item) => item.id === id);
  const document = snapshot.documents.find((item) => item.file === chunk?.file);
  const range = document?.chunks.find((item) => item.id === id);
  if (document === undefined || range === undefined) throw new Error(`Missing real source for ${id}`);
  return { file: document.file, documentSha256: document.sha256, range: { ...range } };
}

function parentModify(
  snapshot: Specs.Snapshot,
  id: Protocol.ChunkId,
  oldText: string,
  newText: string,
): Extract<Specs.Decision, { action: "modify" }> {
  const chunk = snapshot.chunks.find((item) => item.id === id);
  if (chunk === undefined || !chunk.content.includes(oldText)) {
    throw new Error(`Missing fixture text for ${id}: ${oldText}`);
  }
  return {
    id,
    action: "modify",
    before: parentSource(snapshot, id),
    content: chunk.content.replace(oldText, newText),
    reason: `Update ${id} in the current design`,
  };
}

function parentHistoricalProjection(
  before: Specs.MutationSnapshot,
  changes: Specs.ChangeSet,
  validation: Specs.ValidationInput,
): Protocol.Result<Pick<Specs.Proposal, "after" | "report">> {
  // Synthetic archived fingerprints identify the original context. The history
  // reader verifies this batch's decision bytes before projecting them again.
  const record: Omit<Specs.ChangeBatch, "id"> = {
    baseRevision: before.revision,
    changes,
    validation,
    candidateSemanticRevision: "a".repeat(64),
    reportFingerprint: "b".repeat(64),
  };
  const batch = { ...record, id: `chg-${parentData(hashChangeBatch(record), "hash archived change")}` };
  return projectHistoricalSpecChange({ before, changes, batchIndex: 0,
    history: { protocol: "spec-change/1", basedOnRevision: before.revision, batches: [batch] } });
}

function parentRequirement(id: Protocol.ChunkId, after: Protocol.ChunkId): ParentChunkDefinition {
  return {
    id,
    file: "prd/[PRD]-parent.md",
    layer: "prd",
    containingChunk: "[PRD]-parent",
    role: "responsibility",
    after,
    content: [
      `<!-- @id:${id} -->`,
      `## ${id}`,
      "**用户故事:** 维护者希望保留这一项需求的真实设计来源。",
      "### 验收标准",
      "1. 保留需求、模块和制品之间的真实关联。",
      "",
    ].join("\n"),
  };
}

function parentValidation(
  before: Specs.MutationSnapshot,
  required: Protocol.ChunkId[],
  stage: Specs.ValidationInput["stage"] = "final",
  pendingAllowed = false,
): Specs.ValidationInput {
  return { stage, required, pendingAllowed, policy: structuredClone(before.policy) };
}

function parentExpectBlocked(
  result: Protocol.Result<Specs.Proposal>,
  subject: string,
  reason: RegExp,
): void {
  let issues: Protocol.Issue[];
  if (result.ok) {
    expect(result.data.report.passed).toBe(false);
    expect(result.data.writes.changes).toEqual([]);
    issues = result.data.report.issues;
  } else {
    expect(result.code).not.toBe("USAGE_ERROR");
    expect(result.details?.effect).toBe("none");
    issues = result.details?.issues ?? [];
  }
  const blocked = issues.filter((issue) => issue.severity === "block");
  expect(blocked.length).toBeGreaterThan(0);
  const facts = blocked.map((issue) =>
    [issue.code, issue.message, issue.file, issue.chunk, issue.field].join(" ")).join("\n");
  expect(facts).toContain(subject);
  expect(facts).toMatch(reason);
}

/** One recursive module with two leaf responsibilities and an independent TEST artifact. */
function parentRecursiveChanges(withThirdSibling = false): { definitions: ParentChunkDefinition[]; changes: Specs.ChangeSet } {
  const childFile = "fsd/[FSD]-parent-engine.md";
  const childTestFile = "tdd/[TDD]-parent_child_tests.md";
  const providerFile = "tdd/[TDD]-parent_provider.md";
  const definition = (
    input: Omit<ParentChunkDefinition, "content">,
    publicInterface?: string,
  ): ParentChunkDefinition => ({
    ...input,
    content: [
      `<!-- @id:${input.id} -->`, `## ${input.id}`,
      "完整职责与验收正文；文件属主和关联只在图中声明。",
      ...(input.layer === "fsd"
        ? ["### 对外接口", ...(publicInterface === undefined ? [] : [publicInterface]), ""]
        : [""]),
    ].join("\n"),
  });
  const definitions = [
    ...parentDefinitions(),
    definition({ id: "[FSD]-parent-engine", file: childFile, layer: "fsd", containingChunk: null,
      role: "root", after: null }),
    definition({ id: "[FSD]-parent-engine:leaf", file: childFile, layer: "fsd",
      containingChunk: "[FSD]-parent-engine", role: "responsibility", after: "[FSD]-parent-engine" },
    withThirdSibling ? "export interface ParentLeaf { read(): string }" : undefined),
    definition({ id: "[FSD]-parent-engine:provider", file: childFile, layer: "fsd",
      containingChunk: "[FSD]-parent-engine", role: "responsibility", after: "[FSD]-parent-engine:leaf" },
    "export interface ParentProvider { read(): string }"),
    ...(withThirdSibling ? [definition({ id: INDEXED_PARENT_ALTERNATE, file: childFile, layer: "fsd",
      containingChunk: "[FSD]-parent-engine", role: "responsibility", after: "[FSD]-parent-engine:provider" },
    "export interface ParentAlternate { read(): string }")] : []),
    definition({ id: "[FSD]-parent-engine:TEST", file: childFile, layer: "fsd",
      containingChunk: "[FSD]-parent-engine", role: "test",
      after: withThirdSibling ? INDEXED_PARENT_ALTERNATE : "[FSD]-parent-engine:provider" }),
    definition({ id: "[TDD]-parent_provider", file: providerFile, layer: "tdd", containingChunk: null,
      role: "root", after: null }),
    definition({ id: "[TDD]-parent_provider:TEST", file: providerFile, layer: "tdd",
      containingChunk: "[TDD]-parent_provider", role: "test", after: "[TDD]-parent_provider" }),
    definition({ id: "[TDD]-parent_child_tests", file: childTestFile, layer: "tdd", containingChunk: null,
      role: "root", after: null }),
    definition({ id: "[TDD]-parent_child_tests:TEST", file: childTestFile, layer: "tdd",
      containingChunk: "[TDD]-parent_child_tests", role: "test", after: "[TDD]-parent_child_tests" }),
  ];
  const changes = parentChangeSet(definitions);
  changes.graph.add = [
    { src: "[PRD]-parent", dst: "[FSD]-parent", rel: "derives" },
    { src: "[FSD]-parent:engine", dst: "[FSD]-parent-engine", rel: "decomposes" },
    { src: "[FSD]-parent:TEST", dst: "[TDD]-specgraph_tests", rel: "details" },
    { src: "[FSD]-parent-engine:leaf", dst: "[TDD]-parent_engine", rel: "details" },
    { src: "[FSD]-parent-engine:provider", dst: "[TDD]-parent_provider", rel: "details" },
    { src: "[FSD]-parent-engine:TEST", dst: "[TDD]-parent_child_tests", rel: "details" },
    { src: "[FSD]-parent-engine:leaf", dst: "[FSD]-parent-engine:provider", rel: "depends_on" },
  ];
  changes.graph.artifactBindings.set.push(
    { tdd: providerFile, owner: "[TDD]-parent_provider", target: "src/parent-provider.ts" },
    { tdd: childTestFile, owner: "[TDD]-parent_child_tests", target: "tests/parent-child.test.ts" },
  );
  const rootTest = changes.graph.testCoverage.set.find((item) => item.test === "[FSD]-parent:TEST")!;
  rootTest.childTests = ["[FSD]-parent-engine:TEST"];
  rootTest.unitTargets = [];
  const engineUnit = changes.graph.testCoverage.set.find((item) => item.test === "[TDD]-parent_engine:TEST")!;
  engineUnit.testTdds = [childTestFile];
  engineUnit.requiredRuns = [{ id: "unit_parent_engine", testTdd: childTestFile, scenario: null }];
  changes.graph.testCoverage.set.push(
    { test: "[FSD]-parent-engine:TEST", kind: "module",
      subjects: ["[FSD]-parent-engine:leaf", "[FSD]-parent-engine:provider"], testTdds: [childTestFile],
      childTests: [], unitTargets: ["[TDD]-parent_engine:TEST", "[TDD]-parent_provider:TEST"],
      requiredRuns: [{ id: "module_parent_child", testTdd: childTestFile, scenario: "[TDD]-parent_child_tests:TEST" }] },
    { test: "[TDD]-parent_provider:TEST", kind: "unit", subjects: ["[TDD]-parent_provider"],
      testTdds: [childTestFile], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "unit_parent_provider", testTdd: childTestFile, scenario: null }] },
    { test: "[TDD]-parent_child_tests:TEST", kind: "unit", subjects: ["[TDD]-parent_child_tests"],
      testTdds: [childTestFile], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "quality_parent_child", testTdd: childTestFile, scenario: null }] },
  );
  changes.graph.dependencyUses.set = [{
    consumer: "[TDD]-parent_engine", provider: "[TDD]-parent_provider", symbols: ["ParentProvider"],
    boundaryConsumer: "[FSD]-parent-engine:leaf", boundaryProvider: "[FSD]-parent-engine:provider",
  }];
  if (withThirdSibling) {
    changes.graph.add.push({ src: INDEXED_PARENT_ALTERNATE, dst: "[TDD]-parent_provider", rel: "details" });
    changes.graph.testCoverage.set.find(({ test }) => test === "[FSD]-parent-engine:TEST")!.subjects.push(INDEXED_PARENT_ALTERNATE);
  }
  return { definitions, changes };
}

describe("module_specgraph_specgraph_tests | pure graph business gates", () => {
  it("keeps all four real relations, same-parent dependency, recursive module mode and the TEST details exception", async () => {
    const fixture = await parentIntegratedFixture();
    const { definitions, changes } = parentRecursiveChanges();
    const before = parentTreeSnapshot(fixture.project.cwd);
    const proposal = parentData(proposeSpecChange({ before: fixture.workingBefore, changes,
      validation: parentValidation(fixture.workingBefore, definitions.map((item) => item.id)) }), "recursive proposal");
    expect(proposal.report.issues.filter((issue) => issue.severity === "block")).toEqual([]);
    expect(proposal.report.passed).toBe(true);
    expect(triplesOf(proposal.after.semantic.edges)).toEqual(triplesOf(changes.graph.add));
    expect(new Set(proposal.after.semantic.edges.map((edge) => edge.rel)))
      .toEqual(new Set(["derives", "decomposes", "details", "depends_on"]));
    expect(parentData(queryRelations({ snapshot: proposal.after.semantic, target: "[FSD]-parent-engine:leaf",
      direction: "out", rels: ["depends_on"] }), "same-parent dependency")).toEqual({ found: true,
      edges: [{ src: "[FSD]-parent-engine:leaf", dst: "[FSD]-parent-engine:provider", rel: "depends_on" }] });
    expect(parentData(resolveArtifact({ snapshot: proposal.after.semantic, tdd: "tdd/[TDD]-parent_engine.md" }),
      "recursive implementation owner")).toMatchObject({ fsd: "fsd/[FSD]-parent-engine.md",
      owner: "[TDD]-parent_engine", target: "src/parent-engine.ts" });
    const scope = parentData(readTestScope({ snapshot: proposal.after.semantic, target: "[FSD]-parent" }), "recursive TEST scope");
    expect(scope.pending).toEqual([]);
    expect(scope.targets).toEqual([expect.objectContaining({ id: "[FSD]-parent:TEST",
      childTests: ["[FSD]-parent-engine:TEST"], unitTargets: [] })]);
    for (const [file, content] of parentExpectedDocuments(definitions)) {
      expect(proposal.after.semantic.documents.find((document) => document.file === file)?.content).toBe(content);
    }
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
  });

  it("blocks a duplicate artifact owner and a TDD without its real details parent before producing writes", async () => {
    const fixture = await parentIntegratedFixture();
    const before = parentTreeSnapshot(fixture.project.cwd);
    const duplicate = parentChangeSet(fixture.definitions);
    duplicate.graph.artifactBindings.set[1]!.target = "src/parent-engine.ts";
    parentExpectBlocked(proposeSpecChange({ before: fixture.workingBefore, changes: duplicate,
      validation: parentValidation(fixture.workingBefore, fixture.definitions.map((item) => item.id)) }),
    "src/parent-engine.ts", /DUPLICATE_TARGET_FILE|TARGET_NOT_UNIQUE|唯一|重复/i);
    const orphan = parentChangeSet(fixture.definitions);
    orphan.graph.add = orphan.graph.add.filter((edge) => edge.dst !== "[TDD]-parent_engine");
    parentExpectBlocked(proposeSpecChange({ before: fixture.workingBefore, changes: orphan,
      validation: parentValidation(fixture.workingBefore, fixture.definitions.map((item) => item.id)) }),
    "[TDD]-parent_engine", /ORPHAN|孤|追溯|reachable|parent|details|入边/i);
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
  });

  it("rejects ordinary recursive/details mixing, a second FSD owner and dependency across parent boundaries", async () => {
    const fixture = await parentIntegratedFixture();
    const before = parentTreeSnapshot(fixture.project.cwd);
    const mixed = parentRecursiveChanges();
    mixed.changes.graph.add = mixed.changes.graph.add.filter((edge) => edge.src !== "[FSD]-parent-engine:leaf" || edge.rel !== "details");
    mixed.changes.graph.add.push({ src: "[FSD]-parent:engine", dst: "[TDD]-parent_engine", rel: "details" });
    parentExpectBlocked(proposeSpecChange({ before: fixture.workingBefore, changes: mixed.changes,
      validation: parentValidation(fixture.workingBefore, mixed.definitions.map((item) => item.id)) }),
    "[FSD]-parent", /MIX|混|decomposes|details/i);
    const twoParents = parentRecursiveChanges();
    twoParents.changes.graph.add.push({ src: "[FSD]-parent:TEST", dst: "[TDD]-parent_engine", rel: "details" });
    parentExpectBlocked(proposeSpecChange({ before: fixture.workingBefore, changes: twoParents.changes,
      validation: parentValidation(fixture.workingBefore, twoParents.definitions.map((item) => item.id)) }),
    "[TDD]-parent_engine", /PARENT|父|details|来源/i);
    const crossParent = parentRecursiveChanges();
    crossParent.changes.graph.add.push({ src: "[FSD]-parent-engine:leaf", dst: "[FSD]-parent:engine", rel: "depends_on" });
    parentExpectBlocked(proposeSpecChange({ before: fixture.workingBefore, changes: crossParent.changes,
      validation: parentValidation(fixture.workingBefore, crossParent.definitions.map((item) => item.id)) }),
    "[FSD]-parent-engine:leaf", /DEPEND|depends_on|同父|sibling|parent|依赖/i);
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
  });

  it("saves successive sparse edits from the latest work and preserves unlisted chunks on an empty submission", async () => {
    const fixture = await parentIntegratedFixture();
    const file = "tdd/[TDD]-parent_engine.md";
    const root = "[TDD]-parent_engine";
    const test = "[TDD]-parent_engine:TEST";
    const original = fixture.expectedDocuments.get(file)!;
    const afterFirst = original.replace("同一不可变快照", "同一当前规格快照");
    const afterSecond = afterFirst.replace("零隐式关系", "显式关系保持不变");
    let current = fixture.workingAfter;
    for (const [id, oldText, newText, expected] of [
      [root, "同一不可变快照", "同一当前规格快照", afterFirst],
      [test, "零隐式关系", "显式关系保持不变", afterSecond],
    ] as const) {
      const changes = parentEmptyChanges();
      changes.decisions = [parentModify(current.semantic, id, oldText, newText)];
      const input = { before: current, changes, validation: parentValidation(current, [id], "tdd") };
      const savedBefore = parentTreeSnapshot(fixture.project.cwd);
      const proposal = parentData(proposeSpecChange(input), `sparse proposal for ${id}`);
      expect(proposal.report.passed).toBe(true);
      expect(proposal.touched).toEqual([id]);
      expect(proposal.history.batches.at(-1)?.changes.decisions).toEqual(changes.decisions);
      expect(proposal.after.semantic.edges).toEqual(fixture.semanticAfter.edges);
      expect(proposal.after.semantic.artifacts).toEqual(fixture.semanticAfter.artifacts);
      expect(proposal.after.semantic.testCoverage).toEqual(fixture.semanticAfter.testCoverage);
      expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(savedBefore);
      await parentCommitProposal({ project: fixture.project, version: fixture.version, file,
        before: current, proposal, label: `save sparse proposal for ${id}` });
      current = parentData(await readMutationSnapshot({ project: fixture.project, version: fixture.version,
        expectedMutationRevision: proposal.after.revision }), `reload ${id}`);
      expect(current.semantic.documents.find((document) => document.file === file)?.content).toBe(expected);
      expect(current.semantic.chunks.filter((chunk) => chunk.file !== file))
        .toEqual(fixture.semanticAfter.chunks.filter((chunk) => chunk.file !== file));
    }
    const savedBefore = parentTreeSnapshot(fixture.project.cwd);
    const empty = parentData(proposeSpecChange({ before: current, changes: parentEmptyChanges(),
      validation: parentValidation(current, [root, test], "tdd") }), "accept empty design difference");
    expect(empty.report.passed).toBe(true);
    expect(empty.touched).toEqual([]);
    expect(empty.after.semantic).toEqual(current.semantic);
    expect(empty.writes.changes.every((write) => write.path === current.storage.layout.view.historyPath)).toBe(true);
    expect(empty.history.batches.slice(1).flatMap((batch) =>
      batch.changes.decisions.map((decision) => [decision.id, decision.action])))
      .toEqual([[root, "modify"], [test, "modify"]]);
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(savedBefore);
  });

  it("saves graph-only changes while a shared child module and its TEST and artifact remain traceable", async () => {
    const design = parentRecursiveChanges();
    const requirement = parentRequirement("[PRD]-parent:shared", "[PRD]-parent");
    design.definitions.push(requirement);
    const requirementChange = parentChangeSet([requirement]);
    const secondary: Specs.Edge = { src: requirement.id, dst: "[FSD]-parent:engine", rel: "derives" };
    design.changes.decisions.push(...requirementChange.decisions);
    design.changes.graph.nodes.set.push(...requirementChange.graph.nodes.set);
    design.changes.graph.add.push(secondary);
    const fixture = await parentIntegratedFixture(design);
    const primary: Specs.Edge = { src: "[PRD]-parent", dst: "[FSD]-parent", rel: "derives" };
    const replaced: Specs.Edge = { ...secondary, dst: "[FSD]-parent" };
    const child: Specs.Edge = { src: "[FSD]-parent:engine", dst: "[FSD]-parent-engine", rel: "decomposes" };
    const details: Specs.Edge = { src: "[FSD]-parent-engine:leaf", dst: "[TDD]-parent_engine", rel: "details" };
    expect(fixture.semanticAfter.edges).toEqual(expect.arrayContaining([primary, secondary, child, details]));
    let current = fixture.workingAfter;
    for (const [removed, added, remaining] of [
      [primary, [], secondary],
      [secondary, [replaced], replaced],
    ] as const) {
      const changes = parentEmptyChanges();
      changes.graph.remove = [removed];
      changes.graph.add = [...added];
      const proposal = parentData(proposeSpecChange({ before: current, changes,
        validation: parentValidation(current, [requirement.id]) }), "legal graph-only proposal");
      expect(proposal.report.passed).toBe(true);
      expect(proposal.history.batches.at(-1)?.changes).toEqual(changes);
      expect(proposal.writes.changes.map((write) => write.path).sort()).toEqual([
        current.storage.layout.view.graphPath, current.storage.layout.view.historyPath!,
      ].sort());
      const expectedEdges = current.semantic.edges.filter((edge) =>
        !(edge.src === removed.src && edge.dst === removed.dst && edge.rel === removed.rel)).concat(added);
      await parentCommitProposal({ project: fixture.project, version: fixture.version, file: requirement.file,
        before: current, proposal, label: "save graph-only change" });
      current = parentData(await readMutationSnapshot({ project: fixture.project, version: fixture.version,
        expectedMutationRevision: proposal.after.revision }), "reload graphs with a shared child module");
      expect(current.semantic.chunks).toEqual(fixture.semanticAfter.chunks);
      expect(current.semantic.documents).toEqual(fixture.semanticAfter.documents);
      expect(current.semantic.artifacts).toEqual(fixture.semanticAfter.artifacts);
      expect(current.semantic.testCoverage).toEqual(fixture.semanticAfter.testCoverage);
      expect(current.semantic.continuation).toEqual(fixture.semanticAfter.continuation);
      expect(current.semantic.retiring).toEqual(fixture.semanticAfter.retiring);
      expect(triplesOf(current.semantic.edges)).toEqual(triplesOf(expectedEdges));
      for (const edge of [remaining, child, details]) {
        const result = parentData(await querySpecRelations({ project: fixture.project, version: PARENT_VERSION,
          target: edge.src, direction: "out", rels: [edge.rel] }), "query the surviving trace");
        expect(result.edges).toEqual([edge]);
      }
      expect(parentData(resolveArtifact({ snapshot: current.semantic, tdd: "tdd/[TDD]-parent_engine.md" }),
        "shared implementation owner")).toMatchObject({ owner: "[TDD]-parent_engine", target: "src/parent-engine.ts" });
    }
    const dropFinal = parentEmptyChanges();
    dropFinal.decisions = [parentModify(current.semantic, requirement.id, "保留", "更新")];
    dropFinal.graph.remove = [replaced];
    const saved = parentTreeSnapshot(fixture.project.cwd);
    parentExpectBlocked(proposeSpecChange({ before: current, changes: dropFinal,
      validation: parentValidation(current, [requirement.id], "prd", true) }), "[FSD]-parent", /ORPHAN_CHUNK/);
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(saved);
    expect(parentData(await readMutationSnapshot({ project: fixture.project, version: fixture.version }),
      "rejected final parent removal preserves the saved design")).toEqual(current);
  });

  it.each([
    ["explicit delete", "[TDD]-specgraph_tests", /changes\.decisions\.action/],
    ["explicit keep", "[TDD]-specgraph_tests", /changes\.decisions\.action/],
    ["node removal", "[TDD]-specgraph_tests", /changes\.graph\.nodes\.remove/],
    ["replacement ID", "[TDD]-parent_engine", /exactly one matching raw chunk/],
    ["last details parent", "[TDD]-parent_engine", /ORPHAN_CHUNK/],
    ["artifact owner removal", "[TDD]-parent_engine", /changes\.graph\.artifactBindings/],
    ["TEST coverage removal", "[FSD]-parent:TEST", /changes\.graph\.testCoverage/],
  ] as const)("rejects a batch containing %s and preserves the saved specification", async (fault, subject, issue) => {
    const fixture = await parentIntegratedFixture();
    const current = fixture.workingAfter;
    const changes = parentEmptyChanges();
    changes.decisions = [parentModify(current.semantic, "[TDD]-parent_engine", "同一不可变快照", "同一当前规格快照")];
    if (fault === "explicit delete" || fault === "explicit keep") {
      changes.decisions.push({ id: subject, action: fault === "explicit delete" ? "delete" : "keep",
        before: parentSource(current.semantic, subject), reason: "submit a historical action as current" });
    } else if (fault === "node removal") {
      changes.graph.nodes.remove = [subject];
    } else if (fault === "replacement ID") {
      const sibling = parentModify(current.semantic, "[TDD]-parent_engine:TEST", "零隐式关系", "更新显式关系");
      changes.decisions.unshift(sibling);
      changes.decisions[1] = parentModify(current.semantic, subject, "@id:[TDD]-parent_engine", "@id:[TDD]-replacement");
    } else if (fault === "last details parent") {
      changes.decisions = [parentModify(current.semantic, "[FSD]-parent:engine", "以显式图增量", "以明确的图增量")];
      changes.graph.remove = [{ src: "[FSD]-parent:engine", dst: subject, rel: "details" }];
    } else if (fault === "artifact owner removal") {
      changes.graph.artifactBindings.removeOwners = [subject];
    } else {
      changes.graph.testCoverage.removeTests = [subject];
    }
    const saved = parentTreeSnapshot(fixture.project.cwd);
    const stage = fault === "last details parent" ? "fsd" : "tdd";
    parentExpectBlocked(proposeSpecChange({ before: current, changes,
      validation: parentValidation(current, [changes.decisions[0]!.id], stage, true) }), subject, issue);
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(saved);
    expect(parentData(await readMutationSnapshot({ project: fixture.project, version: fixture.version }),
      "reload after rejected current proposal")).toEqual(current);
  });

  it("interprets add, modify, keep and delete in one historical batch without changing the current source", async () => {
    const modified = parentRequirement("[PRD]-parent:modified", "[PRD]-parent");
    const deleted = parentRequirement("[PRD]-parent:deleted", modified.id);
    const added = parentRequirement("[PRD]-parent:added", modified.id);
    const definitions = [...parentDefinitions(), modified, deleted];
    const fixture = await parentIntegratedFixture({ definitions, changes: parentChangeSet(definitions) });
    const changes = parentEmptyChanges();
    const insert = parentChangeSet([added]);
    const modify = parentModify(fixture.semanticAfter, modified.id, "保留", "更新");
    changes.decisions = [
      insert.decisions[0]!, modify,
      { id: "[PRD]-parent", action: "keep", before: parentSource(fixture.semanticAfter, "[PRD]-parent"),
        reason: "retain the root's original requirements" },
      { id: deleted.id, action: "delete", before: parentSource(fixture.semanticAfter, deleted.id),
        reason: "record the historical removal" },
    ];
    changes.graph.nodes = { set: insert.graph.nodes.set, remove: [deleted.id] };
    const saved = parentTreeSnapshot(fixture.project.cwd);
    const projection = parentData(parentHistoricalProjection(fixture.workingAfter, changes,
      parentValidation(fixture.workingAfter, [modified.id, added.id], "prd", true)), "project original four-action history");
    expect(projection.report.passed).toBe(true);
    const oldRoot = fixture.definitions.find((definition) => definition.id === "[PRD]-parent")!;
    const document = projection.after.semantic.documents.find((item) => item.file === modified.file);
    expect(document?.content).toBe(oldRoot.content + modify.content + added.content);
    expect(document?.chunks.map((range) => range.id)).toEqual([oldRoot.id, modified.id, added.id]);
    expect(projection.after.history?.batches.at(-1)?.changes.decisions).toEqual(changes.decisions);
    expect(projection.after.semantic.retiring.find((slice) => slice.roots.includes(deleted.id))?.chunks
      .find((item) => item.id === deleted.id)?.content).toBe(deleted.content);
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(saved);
  });

  it("keeps a proposal pure, restores exact selected source bytes and refuses a stale restore revision", async () => {
    const fixture = await parentIntegratedFixture();
    const checkpoint = fixture.workingAfter;
    const id = "[TDD]-parent_engine";
    const original = checkpoint.semantic.chunks.find((chunk) => chunk.id === id)!;
    const changes = parentEmptyChanges();
    const updatedContent = original.content.replace("同一不可变快照", "同一当前规格快照");
    expect(updatedContent).not.toBe(original.content);
    changes.decisions = [{ id, action: "modify", before: parentSource(checkpoint.semantic, id),
      content: updatedContent, reason: "update the implementation design" }];
    const before = parentTreeSnapshot(fixture.project.cwd);
    const edited = parentData(proposeSpecChange({ before: checkpoint, changes,
      validation: parentValidation(checkpoint, [id], "tdd") }), "pure TDD update");
    expect(edited.report.passed).toBe(true);
    expect(edited.after.semantic.chunks.find((chunk) => chunk.id === "[TDD]-parent_engine:TEST"))
      .toEqual(checkpoint.semantic.chunks.find((chunk) => chunk.id === "[TDD]-parent_engine:TEST"));
    const restoreChanges = parentEmptyChanges();
    restoreChanges.decisions = [{ id, action: "modify", before: parentSource(edited.after.semantic, id),
      content: original.content, reason: "restore the selected original design bytes" }];
    const plan: Specs.RestorePlan = { currentRevision: edited.after.revision, checkpointRevision: checkpoint.revision,
      scope: { chunks: [id] }, reason: "return this responsibility to its checkpoint", changes: restoreChanges };
    const restored = parentData(proposeSpecRestore({ current: edited.after, checkpoint, plan,
      validation: parentValidation(edited.after, [id], "tdd") }), "pure scoped restore");
    expect(restored.report.passed).toBe(true);
    const { revision: restoredRevision, retiring: restoredSources, ...restoredDesign } = restored.after.semantic;
    const { revision: checkpointRevision, retiring: checkpointSources, ...checkpointDesign } = checkpoint.semantic;
    expect(restoredDesign).toEqual(checkpointDesign);
    expect(parentSource(restored.after.semantic, id)).toEqual(parentSource(checkpoint.semantic, id));
    expect(restoredRevision).not.toBe(checkpointRevision);
    expect(parentData(hashSnapshot({ ...restoredDesign, retiring: restoredSources }), "hash restored semantic"))
      .toBe(restoredRevision);
    for (const source of [...edited.after.semantic.retiring, ...checkpointSources]) {
      expect(restoredSources.find((item) => item.id === source.id)).toEqual(source);
    }
    const changedSources = restoredSources.filter((source) =>
      source.sourceRevision === edited.after.semantic.revision && source.roots.includes(id));
    expect(changedSources).toHaveLength(1);
    const changedSource = changedSources[0]!;
    expect(changedSource.obligations).toEqual([]);
    expect(changedSource.chunks.find((chunk) => chunk.id === id))
      .toEqual(edited.after.semantic.chunks.find((chunk) => chunk.id === id));
    expect(changedSource.documents.find((document) => document.file === original.file))
      .toEqual(edited.after.semantic.documents.find((document) => document.file === original.file));
    expect(restored.history.batches).toHaveLength(3);
    expect(restored.history.batches.slice(0, -1)).toEqual(edited.history.batches);
    expect(restored.history.batches[2]).toMatchObject({
      baseRevision: edited.after.revision, candidateSemanticRevision: restoredRevision, changes: restoreChanges,
    });
    expect(restored.history.batches[2]?.changes.decisions).toEqual(restoreChanges.decisions);
    expect(proposeSpecRestore({ current: edited.after, checkpoint,
      plan: { ...plan, currentRevision: PARENT_ZERO_SHA256 },
      validation: parentValidation(edited.after, [id], "tdd") }))
      .toMatchObject({ ok: false, code: "REVERT_PRECHECK_FAILED", details: { effect: "none" } });
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
    await parentCommitProposal({ project: fixture.project, version: fixture.version, file: original.file,
      before: checkpoint, proposal: edited, label: "commit designed TDD change" });
    expect(await readMutationSnapshot({ project: fixture.project, version: fixture.version,
      expectedMutationRevision: checkpoint.revision })).toMatchObject({ ok: false, code: "STALE_INPUT" });
    const afterEdit = parentTreeSnapshot(fixture.project.cwd);
    expect(await readSpecSnapshot({ project: fixture.project, version: fixture.version,
      expectedSemanticRevision: checkpoint.semantic.revision })).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(parentData(await readSpecSnapshot({ project: fixture.project, version: fixture.version,
      expectedSemanticRevision: edited.after.semantic.revision }), "read latest accepted semantic source")).toEqual(edited.after.semantic);
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(afterEdit);
    await parentCommitProposal({ project: fixture.project, version: fixture.version, file: original.file,
      before: edited.after, proposal: restored, label: "commit selected restore" });
    expect(parentData(await readMutationSnapshot({ project: fixture.project, version: fixture.version,
      expectedMutationRevision: restored.after.revision }), "read restored combination")).toEqual(restored.after);
    const afterRestore = parentTreeSnapshot(fixture.project.cwd);
    expect(parentData(await readSpecSnapshot({ project: fixture.project, version: fixture.version,
      expectedSemanticRevision: restored.after.semantic.revision }), "read the same restored semantic bytes")).toEqual(restored.after.semantic);
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(afterRestore);
  });

  it("keeps current and archived sources distinct and complete when projecting a historical parent relation change", async () => {
    const fixture = await parentIntegratedFixture();
    const changes = parentEmptyChanges();
    changes.decisions = [{ id: "[FSD]-parent:engine", action: "keep",
      before: parentSource(fixture.semanticAfter, "[FSD]-parent:engine"),
      reason: "review the parent contract while its old child awaits a new decision" }];
    changes.graph.remove = [{ src: "[FSD]-parent:engine", dst: "[TDD]-parent_engine", rel: "details" }];
    const before = parentTreeSnapshot(fixture.project.cwd);
    const proposal = parentData(parentHistoricalProjection(fixture.workingAfter, changes,
      parentValidation(fixture.workingAfter, ["[FSD]-parent:engine"], "fsd", true)), "project the archived child source");
    expect(proposal.report.passed).toBe(true);
    const origins = proposal.after.semantic.continuation?.origins ?? [];
    expect(origins).toHaveLength(1);
    const origin = origins[0]!;
    expect(origin).toMatchObject({ root: "[TDD]-parent_engine", file: "tdd/[TDD]-parent_engine.md",
      sourceVersion: fixture.version, sourceRevision: fixture.semanticAfter.revision, isolation: { kind: "structural" } });
    const slice = proposal.after.semantic.retiring.find((item) => item.id === origin.sourceSliceId)!;
    expect(slice.sourceRevision).toBe(fixture.semanticAfter.revision);
    expect(slice.obligations).toEqual([]);
    expect(new Set(slice.documents.map((item) => item.file)).size).toBe(slice.documents.length);
    expect(new Set(slice.chunks.map((item) => item.id)).size).toBe(slice.chunks.length);
    for (const document of slice.documents) {
      expect(document).toEqual(fixture.semanticAfter.documents.find((item) => item.file === document.file));
    }
    expect(slice.documents.find((item) => item.file === origin.file)?.sha256).toBe(origin.documentSha256);
    expect(triplesOf(slice.edges)).toContain("[FSD]-parent:engine\tdetails\t[TDD]-parent_engine");
    expect(slice.chunks.find((item) => item.id === "[FSD]-parent:engine"))
      .toEqual(fixture.semanticAfter.chunks.find((item) => item.id === "[FSD]-parent:engine"));
    expect(parentData(queryRelations({ snapshot: proposal.after.semantic, target: "[TDD]-parent_engine" }),
      "current query excludes an archived-only identity")).toEqual({ found: false, edges: [] });
    expect(proposal.after.semantic.chunks.find((item) => item.id === "[FSD]-parent:engine"))
      .toEqual(fixture.semanticAfter.chunks.find((item) => item.id === "[FSD]-parent:engine"));
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
    const materialized = parentData(materializeSpecStorage({ before: fixture.workingAfter,
      after: proposal.after.semantic, history: proposal.after.history, profileState: proposal.after.profileState }),
    "materialize the historical source fixture");
    await parentCommitProposal({ project: fixture.project, version: fixture.version,
      file: fixture.semanticAfter.chunks.find((chunk) => chunk.id === "[FSD]-parent:engine")!.file,
      before: fixture.workingAfter, proposal: { after: proposal.after, writes: materialized.writes },
      label: "store the historical source fixture" });
    expect(parentData(await readMutationSnapshot({ project: fixture.project, version: fixture.version,
      expectedMutationRevision: proposal.after.revision }), "read complete source combination")).toEqual(proposal.after);
    const storedSource = parentTreeSnapshot(fixture.project.cwd);
    const semantic = parentData(await readSpecSnapshot({ project: fixture.project, version: fixture.version,
      expectedSemanticRevision: proposal.after.semantic.revision }), "read the same complete current and archived semantic sources");
    expect(semantic).toEqual(proposal.after.semantic);
    expect(semantic.continuation?.origins).toEqual(origins);
    expect(semantic.retiring.find((item) => item.id === origin.sourceSliceId)).toEqual(slice);
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(storedSource);
  });
});

describe("module_specgraph_specgraph_tests | finite maintenance and current selection", () => {
  it("writes the actual legacy graph, leaves no-op reads intact and accepts a later legitimate source", async () => {
    const root = makeRoot();
    const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
    writeDocs(root, ALPHA_TREE);
    parentData(await rebuildStoredBaseline({ project }), "legacy index prerequisite");
    const source = snapshotFiles([path.join(root.meta, "chunks-index.yaml"),
      ...Object.keys(ALPHA_TREE).map((file) => path.join(root.docs, file))]);
    const first = parentData(await syncSpecgraph({ project }), "finite legacy graph sync");
    expect(first.graph.specs.map((item) => item.chunk_id).sort()).toEqual([...ALPHA_IDS].sort());
    expect(first.graph.edges).toEqual([]);
    expect(first.graph.updated).toBeNull();
    expectFilesUnchanged(source);
    const before = parentTreeSnapshot(root.cwd);
    expect(await syncSpecgraph({ project })).toEqual({ ok: true, data: first });
    expect(parentData(await readStoredGraph({ project }), "stored finite legacy graph")).toEqual(first);
    expect(parentTreeSnapshot(root.cwd)).toEqual(before);
    writeDocs(root, OMEGA_TREE);
    parentData(await rebuildStoredBaseline({ project }), "later real index input");
    const later = parentData(await syncSpecgraph({ project }), "later finite graph update");
    expect(later.graph.specs.map((item) => item.chunk_id).sort())
      .toEqual([...ALPHA_IDS, "[PRD]-omega", "[FSD]-omega"].sort());
    expect(later.graph.edges).toEqual([]);

    const legacyVersion = "v0.17";
    const legacySpecs = [
      node("[PRD]-alpha", legacyVersion, "prd/[PRD]-alpha", "原始 PRD", "prd"),
      node("[FSD]-alpha", legacyVersion, "fsd/[FSD]-alpha", "原始 FSD", "fsd"),
    ];
    legacySpecs[1]!.metadata["original"] = "历史节点元数据";
    const legacyEdges = [{ src: legacySpecs[0]!.uri, dst: legacySpecs[1]!.uri, rel: "derives",
      weight: 2, metadata: { source: "manual", original: "历史边元数据" } }];
    writeGraphVersionIndex(root, legacyVersion, legacySpecs, "merged");
    writeYaml(graphPathOf(root, legacyVersion), graphText(legacySpecs, legacyEdges));
    const historicalFiles = snapshotFiles([graphPathOf(root), graphPathOf(root, legacyVersion)]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(parentData(await readStoredGraph({ project, version: legacyVersion }), "export original complete legacy graph").graph)
        .toEqual({ version: 1, updated: null, specs: legacySpecs, edges: legacyEdges });
    }
    expectFilesUnchanged(historicalFiles);
  });

  it("reports ordinary bad input and keeps no-active selection separate from the baseline query", async () => {
    const fixture = parentProject();
    expect(emptySpecState(null as unknown as Parameters<typeof emptySpecState>[0]))
      .toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
    expect(emptySpecState({ project: fixture.project, unexpected: true } as Parameters<typeof emptySpecState>[0]))
      .toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
    const empty = parentData(emptySpecState({ project: fixture.project }), "empty baseline for selection");
    await parentCommitWrites({ project: fixture.project, writeSets: [empty.writes], label: "initialize no-active fixture" });
    const before = parentTreeSnapshot(fixture.project.cwd);
    expect(parentData(await readStoredGraph({ project: fixture.project }), "export the empty formal baseline").graph)
      .toEqual({ version: 1, updated: null, specs: [], edges: [] });
    expect(await readActiveVersionIdentity({ project: fixture.project }))
      .toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION", details: { effect: "none" } });
    expect(parentData(await querySpecRelations({ project: fixture.project, target: "[PRD]-absent" }),
      "default baseline query")).toMatchObject({ found: false, edges: [] });
    expect(await readActiveVersionIdentity({ project: fixture.project, version: PARENT_VERSION } as Parameters<typeof readActiveVersionIdentity>[0]))
      .toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
  });

  it("selects the unique real active version and observes valid metadata changes on a later call", async () => {
    const fixture = await parentIntegratedFixture();
    const before = parentTreeSnapshot(fixture.project.cwd);
    const first = parentData(await readActiveVersionIdentity({ project: fixture.project }), "real active version");
    expect(first.version).toBe(PARENT_VERSION);
    expect(first.sourceFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(await readActiveVersionIdentity({ project: fixture.project })).toEqual({ ok: true, data: first });
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
    const metadata = path.join(fixture.project.metaRoot, "versions", PARENT_VERSION + ".yaml");
    fs.appendFileSync(metadata, "\n# a valid subsequent metadata edit\n");
    const changed = parentTreeSnapshot(fixture.project.cwd);
    const second = parentData(await readActiveVersionIdentity({ project: fixture.project }), "fresh active version");
    expect(second.version).toBe(first.version);
    expect(second.sourceFingerprint).not.toBe(first.sourceFingerprint);
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(changed);
  });

  it("rejects damaged current metadata, competing active versions and actual bad configuration", async () => {
    const fixture = await parentIntegratedFixture();
    const metadata = path.join(fixture.project.metaRoot, "versions", PARENT_VERSION + ".yaml");
    const original = fs.readFileSync(metadata, "utf8");
    const model = parseYaml(original) as Record<string, unknown>;
    fs.writeFileSync(metadata, "broken: [", "utf8");
    const damaged = parentTreeSnapshot(fixture.project.cwd);
    expect(await readActiveVersionIdentity({ project: fixture.project }))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(damaged);
    fs.writeFileSync(metadata, dumpModel({ ...model, phase: "unknown-phase" }), "utf8");
    expect(await readActiveVersionIdentity({ project: fixture.project }))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
    fs.writeFileSync(metadata, original, "utf8");
    const second = path.join(fixture.project.metaRoot, "versions", "v0.23.yaml");
    fs.writeFileSync(second, dumpModel({ ...model, version: "v0.23" }), "utf8");
    const conflict = parentTreeSnapshot(fixture.project.cwd);
    expect(await readActiveVersionIdentity({ project: fixture.project }))
      .toMatchObject({ ok: false, code: "ACTIVE_VERSION_CONFLICT", details: { effect: "none" } });
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(conflict);
    fs.writeFileSync(second, dumpModel({ ...model, version: "v0.23", phase: "merged", merged_at: "2026-11-12T00:00:00.000Z" }), "utf8");
    expect(parentData(await readActiveVersionIdentity({ project: fixture.project }), "ignore a valid merged version").version)
      .toBe(PARENT_VERSION);
    fs.writeFileSync(metadata, dumpModel({ ...model, phase: "merged", merged_at: "2026-11-12T00:00:00.000Z" }), "utf8");
    expect(await readActiveVersionIdentity({ project: fixture.project }))
      .toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION", details: { effect: "none" } });
    fs.writeFileSync(metadata, original, "utf8");
    fs.writeFileSync(path.join(fixture.project.metaRoot, "config.local.yaml"), "acceptance_command: [negative\n", "utf8");
    const configured = parentTreeSnapshot(fixture.project.cwd);
    expect(await readMutationSnapshot({ project: fixture.project, version: fixture.version }))
      .toMatchObject({ ok: false, code: "CONFIG_UNREADABLE", details: { effect: "none" } });
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(configured);
  });
});

/** Explicit historical-reader/negative fixture; normal working state uses parentIntegratedFixture. */
function parentWriteIdentityReaderRecord(
  project: Protocol.ProjectContext,
  version: string,
  content: string | Uint8Array,
): string {
  const directory = path.join(project.metaRoot, "versions");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, version + ".yaml");
  fs.writeFileSync(file, content);
  return file;
}

describe("module_specgraph_specgraph_tests | necessary version identity reads", () => {
  it("reads real current identity and selects around canonical large history without parsing its generation or changes", async () => {
    const fixture = await parentIntegratedFixture();
    const currentPath = "project-docs/.meta/versions/" + PARENT_VERSION + ".yaml";
    const currentText = fs.readFileSync(parentProjectFile(fixture.project, currentPath), "utf8");
    const historicalVersion = "v0.20", historicalPath = "project-docs/.meta/versions/v0.20.yaml";
    // A schema-valid historical reader input, never a shortcut for creating normal working state.
    const historicalModel = VersionMetaSchema.parse({
      version: historicalVersion, created_at: "2026-11-01T00:00:00.000Z",
      phase: "merged", merged_at: "2026-11-02T00:00:00.000Z",
      dependencies: { based_on: "v0.19", conflicts_with: [], merge_after: [] },
      changes: Array.from({ length: 2048 }, (_, index) =>
        index === 0 ? "retained-history-block\nversion: v9.9\nphase: merged\ndependencies:\n  based_on: v9.8\n"
          : "retained-history-change-" + index + ": " + "historical body ".repeat(80)),
      generation: {
        epoch: "retained-history-generation",
        deliveries: Array.from({ length: 128 }, (_, index) => ({
          delivery_id: "historical-delivery-" + index,
          token_digest: parentSha256("historical-token-" + index),
          version: historicalVersion, version_created_at: "2026-11-01T00:00:00.000Z",
          tdd_root: "[TDD]-historical_" + index, target_file: "src/historical-" + index + ".ts",
          bundle_sha256: parentSha256("historical-bundle-" + index),
          spec_fingerprint: parentSha256("historical-source-" + index),
          before_artifact: { state: "absent", sha256: null }, receipt: null,
        })),
      },
    });
    expect(historicalModel.changes).toHaveLength(2048);
    expect(historicalModel.generation?.deliveries).toHaveLength(128);
    const historicalText = dumpModel(historicalModel);
    parentWriteIdentityReaderRecord(fixture.project, historicalVersion, historicalText);
    const before = parentTreeSnapshot(fixture.project.cwd);
    const read = vi.spyOn(capturedIo, "readBytes");
    const decode = vi.spyOn(capturedYaml, "decodeRecord");
    const completeMeta = vi.spyOn(VersionMetaSchema, "safeParse");
    const historicalIdentity = { version: historicalVersion, phase: "merged",
      merged_at: "2026-11-02T00:00:00.000Z", dependencies: { based_on: "v0.19" } };
    const currentIdentity = { version: PARENT_VERSION, phase: "tdd-creating",
      merged_at: null, dependencies: { based_on: null } };
    const identityProjections = (version: string) => decode.mock.results.flatMap((result, index) => {
      const [input] = decode.mock.calls[index]!;
      if (input.format !== "yaml" || result.type !== "return" || !result.value.ok) return [];
      const value = result.value.data.value;
      if (value === null || typeof value !== "object" || Array.isArray(value)
        || value.version !== version || !("phase" in value) || "schema" in value
        || Buffer.from(input.bytes).toString("utf8") === currentText) return [];
      return [value];
    });
    const expectHistoricalPayloadSkipped = () => {
      const decodedPayload = decode.mock.calls.some(([{ bytes }]) => {
        const input = Buffer.from(bytes);
        return input.includes("retained-history-") || input.includes("historical-delivery-");
      });
      expect(decodedPayload, "historical changes and generation must stay out of the decoder").toBe(false);
    };
    try {
      expect(await readVersionIdentity({ project: fixture.project, version: historicalVersion }))
        .toEqual({ ok: true, data: { version: historicalVersion, phase: "merged", merged: true, basedOn: "v0.19" } });
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith({ scope: { root: fixture.project.cwd }, path: historicalPath });
      expect(decode).toHaveBeenCalledTimes(1);
      expectHistoricalPayloadSkipped();
      expect(identityProjections(historicalVersion)).toEqual([historicalIdentity]);
      expect(completeMeta).not.toHaveBeenCalled();

      read.mockClear(); decode.mockClear(); completeMeta.mockClear();
      expect(await readVersionIdentity({ project: fixture.project, version: PARENT_VERSION }))
        .toEqual({ ok: true, data: { version: PARENT_VERSION, phase: "tdd-creating", merged: false, basedOn: null } });
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith({ scope: { root: fixture.project.cwd }, path: currentPath });
      expect(decode).toHaveBeenCalledTimes(1);
      expect(identityProjections(PARENT_VERSION)).toEqual([currentIdentity]);
      expect(completeMeta).not.toHaveBeenCalled();

      read.mockClear(); decode.mockClear(); completeMeta.mockClear();
      const selected = parentData(await readActiveVersionIdentity({ project: fixture.project }), "select around real large history");
      expect(selected.version).toBe(PARENT_VERSION);
      expect(selected.sourceFingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(read.mock.calls.map(([input]) => input.path)).toEqual([historicalPath, currentPath]);
      expect(decode).toHaveBeenCalledTimes(2);
      expectHistoricalPayloadSkipped();
      expect(identityProjections(historicalVersion)).toEqual([historicalIdentity]);
      expect(identityProjections(PARENT_VERSION)).toEqual([currentIdentity]);
      expect(completeMeta).not.toHaveBeenCalled();

      read.mockClear(); decode.mockClear(); completeMeta.mockClear();
      expect(parentData(await querySpecRelations({ project: fixture.project, target: "[FSD]-parent:engine",
        direction: "out", rels: ["details"] }), "default query uses the selected complete current view"))
        .toEqual({ found: true, edges: [{ src: "[FSD]-parent:engine", dst: "[TDD]-parent_engine", rel: "details" }],
          revision: fixture.semanticAfter.revision });
      const readPaths = read.mock.calls.map(([input]) => input.path);
      expect(readPaths.filter((file) => file === historicalPath)).toHaveLength(1);
      expect(readPaths.filter((file) => file === currentPath)).toHaveLength(2);
      expect(readPaths.filter((file) => file.startsWith(`project-docs/versions/${historicalVersion}/`)
        || file === `project-docs/.meta/spec-history/${historicalVersion}.json`)).toEqual([]);
      expectHistoricalPayloadSkipped();
      expect(identityProjections(historicalVersion), "active selection reads each historical identity once")
        .toEqual([historicalIdentity]);
      // The graph read observes the selected record again to route by storage format.
      expect(identityProjections(PARENT_VERSION), "active selection and graph storage routing")
        .toEqual([currentIdentity, currentIdentity]);
      const completeCurrentDecodes = decode.mock.calls.filter(([input]) => input.format === "yaml"
        && Buffer.from(input.bytes).toString("utf8") === currentText);
      expect(completeCurrentDecodes).toHaveLength(1);
      expect(completeMeta).toHaveBeenCalledTimes(1);
      expect(completeMeta).toHaveBeenCalledWith(expect.objectContaining({ version: PARENT_VERSION, phase: "tdd-creating" }));
      expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
    } finally { read.mockRestore(); decode.mockRestore(); completeMeta.mockRestore(); }
  });

  it.each(["canonical block", "legacy JSON flow", "legacy document markers"])(
    "preserves omitted-field defaults and full snapshot meaning for %s metadata",
    async (format) => {
      const fixture = parentProject();
      const minimal = { version: PARENT_VERSION, created_at: "2026-11-01T00:00:00.000Z" };
      const block = dumpModel(minimal);
      const text = format === "legacy JSON flow" ? JSON.stringify(minimal) + "\n"
        : format === "legacy document markers" ? "---\n" + block + "...\n" : block;
      parentWriteIdentityReaderRecord(fixture.project, PARENT_VERSION, text);
      const before = parentTreeSnapshot(fixture.project.cwd);
      const completeMeta = vi.spyOn(VersionMetaSchema, "safeParse");
      const decode = vi.spyOn(capturedYaml, "decodeRecord");
      try {
        expect(await readVersionIdentity({ project: fixture.project, version: PARENT_VERSION }))
          .toEqual({ ok: true, data: { version: PARENT_VERSION, phase: "empty", merged: false, basedOn: null } });
        expect(decode).toHaveBeenCalledTimes(1);
        expect(completeMeta).toHaveBeenCalledTimes(format === "canonical block" ? 0 : 1);
        if (format !== "canonical block") {
          expect(Buffer.from(decode.mock.calls[0]![0].bytes).toString("utf8")).toBe(text);
        }
        const version: Protocol.VersionRef = { kind: "version", id: PARENT_VERSION };
        const semantic = parentData(await readSpecSnapshot({ project: fixture.project, version }), "complete legacy semantic view");
        const mutation = parentData(await readMutationSnapshot({ project: fixture.project, version }), "complete legacy mutation view");
        expect(semantic).toMatchObject({ profile: "legacy-v019", version, chunks: [], documents: [], edges: [] });
        expect(mutation.semantic).toEqual(semantic);
        expect(parentData(await readActiveVersionIdentity({ project: fixture.project }), "defaulted real active identity").version)
          .toBe(PARENT_VERSION);
        expect(await querySpecRelations({ project: fixture.project, target: "[PRD]-absent" }))
          .toEqual({ ok: true, data: { found: false, edges: [], revision: semantic.revision } });
        expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
      } finally { completeMeta.mockRestore(); decode.mockRestore(); }
    },
  );

  it.each(["prd_locked", "impl_locked", "coding", "recovery-pending"])(
    "keeps historical %s active selection while the new identity API enforces Protocol.Phase",
    async (phase) => {
      const fixture = parentProject();
      parentWriteIdentityReaderRecord(fixture.project, PARENT_VERSION, dumpModel({
        version: PARENT_VERSION, created_at: "2026-11-01T00:00:00.000Z", phase,
      }));
      const before = parentTreeSnapshot(fixture.project.cwd);
      expect(await readVersionIdentity({ project: fixture.project, version: PARENT_VERSION }))
        .toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
      expect(parentData(await readActiveVersionIdentity({ project: fixture.project }), "legacy phase remains active").version)
        .toBe(PARENT_VERSION);
      const semantic = parentData(await readSpecSnapshot({ project: fixture.project,
        version: { kind: "version", id: PARENT_VERSION } }), "strict historical phase read");
      expect(semantic).toMatchObject({ profile: "legacy-v019", chunks: [], edges: [] });
      expect(await querySpecRelations({ project: fixture.project, target: "[PRD]-absent" }))
        .toEqual({ ok: true, data: { found: false, edges: [], revision: semantic.revision } });
      expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
    },
  );

  it.each([
    { phase: "merged", mergedAt: null },
    { phase: "tdd-creating", mergedAt: "2026-11-02T00:00:00.000Z" },
  ])("recognizes historical merged identity from phase=$phase or merged_at=$mergedAt", async ({ phase, mergedAt }) => {
    const fixture = parentProject();
    parentWriteIdentityReaderRecord(fixture.project, PARENT_VERSION, dumpModel({ version: PARENT_VERSION,
      created_at: "2026-11-01T00:00:00.000Z", phase, merged_at: mergedAt, dependencies: { based_on: "v0.20" } }));
    const before = parentTreeSnapshot(fixture.project.cwd);
    expect(await readVersionIdentity({ project: fixture.project, version: PARENT_VERSION }))
      .toEqual({ ok: true, data: { version: PARENT_VERSION, phase, merged: true, basedOn: "v0.20" } });
    expect(await readActiveVersionIdentity({ project: fixture.project }))
      .toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION", details: { effect: "none" } });
    const baseline = parentData(await readSpecSnapshot({ project: fixture.project, version: { kind: "baseline" } }), "real baseline fallback");
    expect(await querySpecRelations({ project: fixture.project, target: "[PRD]-absent" }))
      .toEqual({ ok: true, data: { found: false, edges: [], revision: baseline.revision } });
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
  });

  it("distinguishes absent metadata and competing active identities from an ordinary empty baseline", async () => {
    const fixture = parentProject(), version: Protocol.VersionRef = { kind: "version", id: PARENT_VERSION };
    const before = parentTreeSnapshot(fixture.project.cwd);
    for (const result of [await readVersionIdentity({ project: fixture.project, version: PARENT_VERSION }),
      await readSpecSnapshot({ project: fixture.project, version }), await readMutationSnapshot({ project: fixture.project, version })]) {
      expect(result).toMatchObject({ ok: false, code: "VERSION_NOT_FOUND", details: { effect: "none" } });
    }
    expect(await readActiveVersionIdentity({ project: fixture.project }))
      .toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION", details: { effect: "none" } });
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
    // Explicit negative competing-version records; no normal lifecycle is bypassed.
    for (const id of [PARENT_VERSION, "v0.22"]) parentWriteIdentityReaderRecord(fixture.project, id,
      dumpModel({ version: id, created_at: "2026-11-01T00:00:00.000Z", phase: "tdd-creating" }));
    const conflict = parentTreeSnapshot(fixture.project.cwd);
    for (const result of [await readActiveVersionIdentity({ project: fixture.project }),
      await querySpecRelations({ project: fixture.project, target: "[PRD]-absent" })]) {
      expect(result).toMatchObject({ ok: false, code: "ACTIVE_VERSION_CONFLICT", details: { effect: "none" } });
      if (result.ok) throw new Error("Competing active identities must not select one version");
      expect(result.error).toContain("v0.21, v0.22");
    }
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(conflict);
  });

  it("rejects malformed identity arguments before reading any metadata", async () => {
    const fixture = parentProject(), read = vi.spyOn(capturedIo, "readBytes");
    const before = parentTreeSnapshot(fixture.project.cwd);
    const inputs: unknown[] = [null, { project: fixture.project },
      { project: fixture.project, version: PARENT_VERSION, unexpected: true },
      ...["v00.21", "v0.021", "../v0.21", "baseline", { kind: "version", id: PARENT_VERSION }]
        .map((version) => ({ project: fixture.project, version }))];
    try {
      for (const input of inputs) expect(await readVersionIdentity(input as Parameters<typeof readVersionIdentity>[0]))
        .toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
      expect(read).not.toHaveBeenCalled();
      expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
    } finally { read.mockRestore(); }
  });

  it.each([
    { fault: "missing version", field: "version" },
    { fault: "mismatched version", field: "version" },
    { fault: "duplicate version", field: "version" },
    { fault: "duplicate phase", field: "phase" },
    { fault: "duplicate merged_at", field: "merged_at" },
    { fault: "duplicate based_on", field: "dependencies.based_on" },
    { fault: "invalid phase", field: "phase" },
    { fault: "invalid merged_at", field: "merged_at" },
    { fault: "invalid dependencies", field: "dependencies" },
    { fault: "invalid based_on", field: "dependencies.based_on" },
    { fault: "invalid UTF8", field: null },
  ])("preserves $fault as a real identity error in both active selectors and complete reads", async ({ fault, field }) => {
    const fixture = parentProject();
    const original = dumpModel(VersionMetaSchema.parse({ version: PARENT_VERSION,
      created_at: "2026-11-01T00:00:00.000Z", phase: "tdd-creating" }));
    let damaged: string | Uint8Array = original;
    if (fault === "missing version") damaged = original.replace(/^version:.*\n/m, "");
    else if (fault === "mismatched version") damaged = original.replace(/^version:.*$/m, "version: v0.22");
    else if (fault === "duplicate version") damaged += "version: v0.22\n";
    else if (fault === "duplicate phase") damaged += "phase: merged\n";
    else if (fault === "duplicate merged_at") damaged += "merged_at: null\n";
    else if (fault === "duplicate based_on") damaged = original.replace("  based_on: null", "  based_on: null\n  based_on: v0.20");
    else if (fault === "invalid phase") damaged = original.replace("phase: tdd-creating", "phase: unknown-phase");
    else if (fault === "invalid merged_at") damaged = original.replace("merged_at: null", "merged_at: 42");
    else if (fault === "invalid dependencies") damaged = original.replace(/dependencies:\n(?:  .*\n)*/m, "dependencies: []\n");
    else if (fault === "invalid based_on") damaged = original.replace("  based_on: null", "  based_on: 42");
    else damaged = new Uint8Array([0xff, 0x80, 0x61]);
    expect(damaged).not.toEqual(original);
    parentWriteIdentityReaderRecord(fixture.project, PARENT_VERSION, damaged);
    const before = parentTreeSnapshot(fixture.project.cwd);
    const version: Protocol.VersionRef = { kind: "version", id: PARENT_VERSION };
    const metadataPath = "project-docs/.meta/versions/" + PARENT_VERSION + ".yaml";
    for (const [readIndex, result] of [await readVersionIdentity({ project: fixture.project, version: PARENT_VERSION }),
      await readActiveVersionIdentity({ project: fixture.project }),
      await querySpecRelations({ project: fixture.project, target: "[PRD]-absent" }),
      await readSpecSnapshot({ project: fixture.project, version }), await readMutationSnapshot({ project: fixture.project, version })].entries()) {
      expect(result, fault).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
      if (result.ok) throw new Error("Damaged identity was accepted: " + fault);
      const issue = { code: "SOURCE_INVALID", severity: "block" };
      // Complete YAML reads reject duplicate keys before schema field validation;
      // identity projections also retain the exact duplicated or mismatched field.
      const location = field === null || (fault.startsWith("duplicate ") && readIndex >= 3)
        ? { file: metadataPath }
        : fault === "mismatched version" || fault.startsWith("duplicate ")
          ? { file: metadataPath, field }
          : { field: metadataPath + "." + field };
      expect(result.details?.issues, fault).toEqual(expect.arrayContaining([
        expect.objectContaining({ ...issue, ...location }),
      ]));
    }
    expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
  });

  it.each(["changes", "generation", "created_at", "unknown field"])(
    "keeps selected complete %s validation strict after necessary identity succeeds",
    async (fault) => {
      const fixture = await parentIntegratedFixture();
      const file = path.join(fixture.project.metaRoot, "versions", PARENT_VERSION + ".yaml");
      const model = parseYaml(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      // Explicit negative non-identity payload damage, after the normal fixture has been committed.
      if (fault === "changes") model.changes = [42];
      else if (fault === "generation") model.generation = { epoch: "damaged", deliveries: "not-an-array" };
      else if (fault === "created_at") model.created_at = 42;
      else model.unexpected = true;
      fs.writeFileSync(file, dumpModel(model), "utf8");
      const before = parentTreeSnapshot(fixture.project.cwd);
      expect(await readVersionIdentity({ project: fixture.project, version: PARENT_VERSION }))
        .toEqual({ ok: true, data: { version: PARENT_VERSION, phase: "tdd-creating", merged: false, basedOn: null } });
      expect(parentData(await readActiveVersionIdentity({ project: fixture.project }), "necessary identity before full validation").version)
        .toBe(PARENT_VERSION);
      const completeMeta = vi.spyOn(VersionMetaSchema, "safeParse");
      try {
        const semantic = await readSpecSnapshot({ project: fixture.project, version: fixture.version });
        const mutation = await readMutationSnapshot({ project: fixture.project, version: fixture.version });
        const query = await querySpecRelations({ project: fixture.project, target: "[FSD]-parent:engine" });
        expect(completeMeta).toHaveBeenCalledTimes(3);
        expect(completeMeta.mock.calls.map(([value]) => value), fault).toEqual([model, model, model]);
        expect(completeMeta.mock.results.every((result) => result.type === "return" && result.value.success === false), fault).toBe(true);
        expect(semantic, fault).toEqual(mutation);
        expect(query, fault).toEqual(semantic);
        expect(semantic, fault).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
        if (semantic.ok) throw new Error("Selected complete payload must remain strict: " + fault);
        expect(semantic.error).toContain("project-docs/.meta/versions/" + PARENT_VERSION + ".yaml");
        expect(parentTreeSnapshot(fixture.project.cwd)).toEqual(before);
      } finally { completeMeta.mockRestore(); }
    },
  );
});


const INDEXED_PARENT_BASELINE = { kind: "baseline" } as const;
const INDEXED_PARENT_VERSION = { kind: "version", id: "v0.2" } as const;
const INDEXED_PARENT_PRD = "prd/[PRD]-parent.md";
const INDEXED_PARENT_SHARED = "[PRD]-parent:shared";
const INDEXED_PARENT_NEIGHBOR = "[PRD]-parent:neighbor";
const INDEXED_PARENT_MODULE = "fsd/[FSD]-parent.md";
const INDEXED_PARENT_CHILD = "fsd/[FSD]-parent-engine.md";
const INDEXED_PARENT_TEST_TDD = "tdd/[TDD]-specgraph_tests.md";
const INDEXED_PARENT_IMPLEMENTATION_TDD = "tdd/[TDD]-parent_engine.md";
const INDEXED_PARENT_REQUEST = "调整共享需求，保留模块和制品的归属及原始验收。";
const INDEXED_PARENT_SCOPE = { ids: [INDEXED_PARENT_SHARED], files: [INDEXED_PARENT_PRD] };
const INDEXED_PARENT_CHILD_EDGE: Specs.Edge = {
  src: "[FSD]-parent:engine", dst: "[FSD]-parent-engine", rel: "decomposes",
};
const INDEXED_PARENT_DEPENDENCY: Specs.Edge = {
  src: "[FSD]-parent-engine:leaf", dst: "[FSD]-parent-engine:provider", rel: "depends_on",
};

const INDEXED_PARENT_ALTERNATE = "[FSD]-parent-engine:alternate";
const INDEXED_PARENT_SECOND_DEPENDENCY: Specs.Edge = {
  src: INDEXED_PARENT_DEPENDENCY.dst, dst: INDEXED_PARENT_ALTERNATE, rel: "depends_on",
};
const INDEXED_PARENT_CLOSING_DEPENDENCY: Specs.Edge = {
  src: INDEXED_PARENT_ALTERNATE, dst: INDEXED_PARENT_DEPENDENCY.src, rel: "depends_on",
};
const INDEXED_PARENT_INTERFACE_SYMBOLS = new Map([
  [INDEXED_PARENT_DEPENDENCY.src, "ParentLeaf"],
  [INDEXED_PARENT_DEPENDENCY.dst, "ParentProvider"],
  [INDEXED_PARENT_ALTERNATE, "ParentAlternate"],
]);

function indexedParentDependencyUse(edge: Specs.Edge): Specs.Snapshot["dependencyUses"][number] {
  const symbol = INDEXED_PARENT_INTERFACE_SYMBOLS.get(edge.dst);
  if (symbol === undefined) throw new Error(`Missing fixture interface for ${edge.dst}`);
  return { consumer: edge.src, provider: edge.dst, symbols: [symbol], boundaryConsumer: edge.src, boundaryProvider: edge.dst };
}

function indexedParentShared(text: string): string {
  return [
    `<!-- @id:${INDEXED_PARENT_SHARED} -->`,
    "## 共享需求",
    "**用户故事:** 作为维护者，我希望追踪共享需求，以便两个模块保留一致的来源。",
    "#### 验收标准",
    "1. 当按 ID 读取规格时，系统应返回对应的原始字节和结构归属。",
    "",
    text,
    "",
  ].join("\r\n");
}

function indexedParentHistory(
  source: Specs.Snapshot,
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
): Specs.Snapshot {
  const { revision: _revision, ...semantic } = source;
  const value = {
    ...semantic,
    project,
    version,
    documents: source.documents.map((document) => ({ ...document, version })),
    chunks: source.chunks.map((chunk) => ({ ...chunk, source: { ...chunk.source, version } })),
  };
  return { ...value, revision: parentData(hashSnapshot(value), "historical snapshot identity") };
}

async function withIndexedParent<T>(run: (fixture: {
  project: Protocol.ProjectContext;
  original: Specs.Snapshot;
  neighbor: string;
}) => Promise<T>, dependencies?: "inherited" | "empty"): Promise<T> {
  const design = parentRecursiveChanges(dependencies !== undefined);
  const root = design.definitions[0]!;
  root.content = root.content.replaceAll("\n", "\r\n");
  const shared = { ...parentRequirement(INDEXED_PARENT_SHARED, root.id), content: indexedParentShared("基线 α") };
  const neighbor = parentRequirement(INDEXED_PARENT_NEIGHBOR, INDEXED_PARENT_SHARED);
  neighbor.content = neighbor.content.replaceAll("\n", "\r\n");
  design.definitions.push(shared, neighbor);
  const added = parentChangeSet([shared, neighbor]);
  const rootDecision = design.changes.decisions[0];
  if (rootDecision?.action !== "add") throw new Error("Historical PRD root needs an add decision");
  rootDecision.content = root.content;
  design.changes.decisions.push(...added.decisions);
  design.changes.graph.nodes.set.push(...added.graph.nodes.set);
  design.changes.graph.add = design.changes.graph.add.filter((edge) => edge.rel !== "depends_on");
  design.changes.graph.add.push(
    { src: INDEXED_PARENT_SHARED, dst: "[FSD]-parent", rel: "derives" },
    { src: INDEXED_PARENT_SHARED, dst: "[FSD]-parent:engine", rel: "derives" },
  );
  design.changes.graph.dependencyUses.set = [];
  if (dependencies === "inherited") {
    const chain = [INDEXED_PARENT_DEPENDENCY, INDEXED_PARENT_SECOND_DEPENDENCY];
    design.changes.graph.add.push(...chain);
    design.changes.graph.dependencyUses.set = chain.map(indexedParentDependencyUse);
  }
  const readme = design.changes.graph.artifactBindings.set.find(({ owner }) => owner === "[TDD]-parent_provider")!;
  readme.target = "README.md";
  const legacy = await parentIntegratedFixture(design);

  // Import one historical baseline. All edits under test enter through the current lifecycle.
  const { project } = parentProject();
  const empty = historicalParentEmptyState(project);
  await parentCommitWrites({ project, writeSets: [empty.writes], label: "save baseline skeleton" });
  const emptyBaseline = parentData(await readMutationSnapshot({ project, version: INDEXED_PARENT_BASELINE }), "empty baseline state");
  // The original full-text projection has a fixed semantic identity for the empty baseline.
  expect(emptyBaseline.semantic.revision).toBe("0a1884aef4332bdc49d14988cab848b7ea74be798c34dec471d2f927624f61ac");
  const prior = { kind: "version", id: "v0.1" } as const;
  const original = indexedParentHistory(legacy.semanticAfter, project, INDEXED_PARENT_BASELINE);
  const baseline = parentData(materializeSpecStorage({
    before: emptyBaseline, after: original, history: null, profileState: emptyBaseline.profileState,
  }), "materialize historical baseline");
  const archivedBefore = parentEmptyWorkingPrestate(emptyBaseline, prior);
  const archived = parentData(materializeSpecStorage({
    before: archivedBefore, after: indexedParentHistory(legacy.semanticAfter, project, prior),
    history: null, profileState: archivedBefore.profileState,
  }), "materialize archived graph and index");
  const archiveLayout = parentLayout(prior);
  await parentCommitWrites({ project, label: "import archived facts and populated baseline", writeSets: [baseline.writes, {
    scope: { root: project.cwd },
    changes: [
      ...archived.writes.changes.filter(({ path: file }) => !file.startsWith(archiveLayout.documentsRoot + "/")),
      { path: "project-docs/.meta/versions/v0.1.yaml", before: { state: "absent" }, action: "write",
        bytes: Buffer.from([
          "version: v0.1", "created_at: 2026-01-01T00:00:00Z", "phase: merged",
          "revert_anchor:", "  docs_ref: refs/tags/ait/v0.1", "  code_result: null", "",
        ].join("\n"), "utf8") },
    ],
  }] });
  fs.mkdirSync(parentProjectFile(project, archiveLayout.documentsRoot), { recursive: true });
  return withParentGitIsolation(project, async (template) => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: path.dirname(project.docsRoot), stdio: "pipe" });
    git("init", "--quiet");
    git("config", "core.autocrlf", "false");
    git("config", "core.hooksPath", template);
    git("add", "--", ".");
    git("-c", "user.name=AIT Fixture", "-c", "user.email=ait@example.invalid", "commit", "--quiet", "-m", "historical shared specification");
    git("tag", "ait/v0.1");
    const priorState = parentData(await readSpecSnapshot({ project, version: INDEXED_PARENT_BASELINE }), "read historical baseline");
    expect(priorState.revision).toBe(original.revision);
    expect(priorState.projection).toBeUndefined();
    expect(parentData(await openVersion({ project, version: INDEXED_PARENT_VERSION.id }), "open inherited version"))
      .toMatchObject({ phase: "empty", basedOn: prior.id });
    return await run({ project, original, neighbor: neighbor.content });
  });
}

async function withParentGitIsolation<T>(
  project: Protocol.ProjectContext,
  run: (template: string) => Promise<T>,
): Promise<T> {
  const home = path.join(project.cwd, "git-home");
  const template = path.join(home, "template");
  fs.mkdirSync(template, { recursive: true });
  const environment = {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, "config"), GIT_CONFIG_COUNT: "0",
    GIT_TEMPLATE_DIR: template, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
    GIT_CONFIG: undefined, GIT_CONFIG_PARAMETERS: undefined, GIT_DIR: undefined, GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined, GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
    GIT_COMMON_DIR: undefined, GIT_NAMESPACE: undefined, GIT_AUTHOR_DATE: undefined, GIT_COMMITTER_DATE: undefined,
  };
  const previousEnvironment = Object.fromEntries(Object.keys(environment).map((name) => [name, process.env[name]]));
  try {
    for (const [name, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    return await run(template);
  } finally {
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function observeIndexedParent<T>(project: Protocol.ProjectContext, run: () => T | Promise<T>) {
  const read = vi.spyOn(fs.promises, "readFile");
  const parse = vi.spyOn(documentParser, "parseSpecDocument");
  const hash = vi.spyOn(Hash.prototype, "update");
  try {
    const value = await run();
    const reads = read.mock.calls.flatMap(([file]) => {
      if (typeof file !== "string" || !file.endsWith(".md")) return [];
      const relative = path.relative(project.cwd, file).replaceAll("\\", "/");
      return relative.startsWith("project-docs/") ? [relative] : [];
    });
    const parses = parse.mock.calls.map(([input]) => input.file);
    const digests = hash.mock.calls.map(([input]: [string | NodeJS.ArrayBufferView, ...unknown[]]) =>
      typeof input === "string" ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString("utf8"));
    return { value, reads, parses, digests };
  } finally {
    hash.mockRestore();
    parse.mockRestore();
    read.mockRestore();
  }
}

function indexedParentModification(view: IndexedView, content: string): Specs.ChangeSet {
  const row = view.index.chunks.find(({ id }) => id === INDEXED_PARENT_SHARED)!;
  const document = view.documents.find(({ file }) => file === INDEXED_PARENT_PRD)!;
  const changes = parentEmptyChanges();
  changes.decisions.push({ id: row.id, action: "modify", content, reason: INDEXED_PARENT_REQUEST,
    before: { file: row.file, documentSha256: document.sha256, range: row.range } });
  return changes;
}

function indexedParentValidation(view: IndexedView): Specs.ValidationInput {
  return { stage: "final", required: [], pendingAllowed: false, policy: view.policy };
}

function expectIndexedParentBlock(
  result: Protocol.Result<IndexedProposal>,
  expected: Partial<Protocol.Issue>,
): void {
  if (!result.ok) {
    expect(result.details?.effect).toBe("none");
    expect(result.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining(expected)]));
    return;
  }
  expect(result.data.report.passed).toBe(false);
  expect(result.data.report.issues).toEqual(expect.arrayContaining([expect.objectContaining(expected)]));
  expect(result.data.writes.changes).toEqual([]);
  expect(result.data.batch).toBeNull();
}

function expectIndexedParentDependencyCycle(result: Protocol.Result<IndexedProposal>): void {
  expectIndexedParentBlock(result, { code: "DEPENDENCY_CYCLE", severity: "block" });
  const issues = result.ok ? result.data.report.issues : result.details?.issues;
  const cycle = issues?.find(({ code }) => code === "DEPENDENCY_CYCLE");
  for (const endpoint of INDEXED_PARENT_INTERFACE_SYMBOLS.keys()) expect(cycle?.message).toContain(endpoint);
}

describe("module_specgraph_specgraph_tests | managed indexed structure and finite promotion", () => {
  it("rejects one inherited cycle-closing edge and exports a legal replacement from the effective version", { timeout: 60_000 }, async () => {
    await withIndexedParent(async ({ project, original }) => {
      const version = INDEXED_PARENT_VERSION.id;
      const parentVersion = "v0.1";
      const layout = parentLayout(INDEXED_PARENT_VERSION);
      const graphFile = parentProjectFile(project, layout.graphPath);
      const readGraph = async (selectedVersion?: string) => parentData(await readStoredGraph({ project,
        ...(selectedVersion === undefined ? {} : { version: selectedVersion }) }), "export effective SpecGraph").graph;
      const checkGraph = (graph: Specs.StoredGraph, versionLabel: string, edges: Specs.Edge[]) => {
        const byId = new Map(graph.specs.map((spec) => [spec.chunk_id, spec]));
        expect([...byId.keys()].sort()).toEqual(original.chunks.map(({ id }) => id).sort());
        expect(new Set(graph.specs.map(({ uri }) => uri)).size).toBe(original.chunks.length);
        for (const chunk of original.chunks) {
          expect(byId.get(chunk.id)).toMatchObject({ uri: `spec:${chunk.layer}:${versionLabel}:${chunk.id}`,
            title: chunk.title, type: chunk.layer, file: chunk.file, version: versionLabel, chunk_id: chunk.id,
            metadata: { source: "spec-evolution/1", containingChunk: chunk.containingChunk, role: chunk.role } });
        }
        expect(triplesOf(graph.edges)).toEqual(triplesOf(edges.map((edge) => ({
          src: byId.get(edge.src)!.uri, dst: byId.get(edge.dst)!.uri, rel: edge.rel,
        }))));
        expect(byId.get("[TDD]-parent_provider")?.metadata["artifact_binding"]).toEqual({
          tdd: "tdd/[TDD]-parent_provider.md", owner: "[TDD]-parent_provider", target: "README.md",
        });
        expect(byId.get("[FSD]-parent-engine:TEST")?.metadata["test_coverage"]).toEqual(
          original.testCoverage.find(({ test }) => test === "[FSD]-parent-engine:TEST"));
      };
      const inheritedDependencies = original.edges.filter(({ rel }) => rel === "depends_on");
      expect(triplesOf(inheritedDependencies)).toEqual(triplesOf([INDEXED_PARENT_DEPENDENCY, INDEXED_PARENT_SECOND_DEPENDENCY]));
      expect(fs.existsSync(graphFile)).toBe(false);
      const beforeRead = parentTreeSnapshot(project.cwd);
      const emptyExport = await observeIndexedParent(project, () => readGraph(version));
      checkGraph(emptyExport.value, version, original.edges);
      expect(emptyExport.reads).toEqual([]);
      expect(emptyExport.parses).toEqual([]);
      expect(await readGraph(version)).toEqual(emptyExport.value);
      const legacyParent = await readGraph(parentVersion);
      const baseline = await readGraph();
      checkGraph(legacyParent, parentVersion, original.edges);
      checkGraph(baseline, "baseline", original.edges);
      expect(fs.existsSync(graphFile)).toBe(false);
      expect(parentTreeSnapshot(project.cwd)).toEqual(beforeRead);

      const view = parentData(await readMutationSnapshot({ project, version: INDEXED_PARENT_VERSION,
        scope: { ids: [...INDEXED_PARENT_INTERFACE_SYMBOLS.keys()], files: [INDEXED_PARENT_CHILD] } }), "read inherited cycle endpoints");
      const originalView = structuredClone(view);
      const closing = parentEmptyChanges();
      closing.graph.add.push(INDEXED_PARENT_CLOSING_DEPENDENCY);
      closing.graph.dependencyUses.set.push(indexedParentDependencyUse(INDEXED_PARENT_CLOSING_DEPENDENCY));
      expectIndexedParentDependencyCycle(proposeSpecChange({ before: view, changes: closing, validation: indexedParentValidation(view) }));
      expect(view).toEqual(originalView);
      expect(await readGraph(version)).toEqual(emptyExport.value);
      expect(parentTreeSnapshot(project.cwd)).toEqual(beforeRead);

      const replacement: Specs.Edge = { src: INDEXED_PARENT_DEPENDENCY.src, dst: INDEXED_PARENT_ALTERNATE, rel: "depends_on" };
      const swap = parentEmptyChanges();
      swap.graph.add.push(replacement);
      swap.graph.remove.push(INDEXED_PARENT_DEPENDENCY);
      swap.graph.dependencyUses.set.push(indexedParentDependencyUse(replacement));
      swap.graph.dependencyUses.remove.push({ consumer: INDEXED_PARENT_DEPENDENCY.src, provider: INDEXED_PARENT_DEPENDENCY.dst,
        symbol: "ParentProvider" });
      const accepted = parentData(proposeSpecChange({ before: view, changes: swap, validation: indexedParentValidation(view) }),
        "authorize the same-parent edge replacement");
      expect(accepted.report.passed, JSON.stringify(accepted.report.issues)).toBe(true);
      expect(accepted.batch?.changes.decisions).toEqual([]);
      expect(accepted.writes.changes.map(({ path: file }) => file).sort()).toEqual([layout.graphPath, layout.historyPath!].sort());
      parentData(await commitWriteSet({ writeSet: accepted.writes }), "save the graph-only replacement");
      const effectiveEdges = original.edges.filter((edge) => edge.rel !== "depends_on" || edge.src !== INDEXED_PARENT_DEPENDENCY.src)
        .concat(replacement);
      const beforeExport = parentTreeSnapshot(project.cwd);
      const updated = await readGraph(version);
      checkGraph(updated, version, effectiveEdges);
      expect(updated.specs.find(({ chunk_id }) => chunk_id === replacement.src)?.metadata["dependency_uses"])
        .toEqual([indexedParentDependencyUse(replacement)]);
      expect(parentData(await querySpecRelations({ project, version, target: replacement.src, direction: "out", rels: ["depends_on"] }),
        "query the same effective replacement").edges).toEqual([replacement]);
      expect(await readGraph(parentVersion)).toEqual(legacyParent);
      expect(await readGraph()).toEqual(baseline);
      expect(await readGraph(version)).toEqual(updated);
      expect(parentTreeSnapshot(project.cwd)).toEqual(beforeExport);

      const validDelta = fs.readFileSync(graphFile);
      for (const fault of ["damaged delta", "missing declared delta"] as const) {
        if (fault === "damaged delta") fs.writeFileSync(graphFile, "edges: [", "utf8");
        else fs.unlinkSync(graphFile);
        const damaged = parentTreeSnapshot(project.cwd);
        expect(await readStoredGraph({ project, version })).toMatchObject({ ok: false,
          code: fault === "damaged delta" ? "GRAPH_UNREADABLE" : "SOURCE_MISSING",
          details: { effect: "none", issues: expect.arrayContaining([expect.objectContaining({ file: layout.graphPath })]) },
        });
        expect(await readGraph(parentVersion)).toEqual(legacyParent);
        expect(parentTreeSnapshot(project.cwd)).toEqual(damaged);
      }
      fs.writeFileSync(graphFile, validDelta);
      const parentGraphPath = parentLayout({ kind: "version", id: parentVersion }).graphPath;
      fs.unlinkSync(parentProjectFile(project, parentGraphPath));
      const missingParent = parentTreeSnapshot(project.cwd);
      expect(await readStoredGraph({ project, version })).toMatchObject({ ok: false, code: "SOURCE_MISSING",
        details: { effect: "none", issues: expect.arrayContaining([expect.objectContaining({ file: parentGraphPath })]) } });
      expect(await readGraph()).toEqual(baseline);
      expect(parentTreeSnapshot(project.cwd)).toEqual(missingParent);
    }, "inherited");
  });

  it("rejects all three otherwise legal same-parent edges when only their same-batch combination cycles", { timeout: 60_000 }, async () => {
    await withIndexedParent(async ({ project, original }) => {
      const scope = { ids: [...INDEXED_PARENT_INTERFACE_SYMBOLS.keys()], files: [INDEXED_PARENT_CHILD] };
      const read = () => readMutationSnapshot({ project, version: INDEXED_PARENT_VERSION, scope });
      const view = parentData(await read(), "read three real sibling interfaces before adding dependencies");
      expect(view.graph.edges.filter(({ rel }) => rel === "depends_on")).toEqual([]);
      const before = parentTreeSnapshot(project.cwd);
      const originalView = structuredClone(view);
      const version = INDEXED_PARENT_VERSION.id;
      const priorExport = parentData(await readStoredGraph({ project, version }), "export the inherited graph with no sibling edges").graph;
      expect(priorExport.specs.map(({ chunk_id }) => chunk_id).sort()).toEqual(original.chunks.map(({ id }) => id).sort());
      expect(priorExport.edges.filter(({ rel }) => rel === "depends_on")).toEqual([]);
      const additions = [INDEXED_PARENT_DEPENDENCY, INDEXED_PARENT_SECOND_DEPENDENCY, INDEXED_PARENT_CLOSING_DEPENDENCY];
      const propose = (edges: Specs.Edge[]) => {
        const changes = parentEmptyChanges();
        changes.graph.add = edges;
        changes.graph.dependencyUses.set = edges.map(indexedParentDependencyUse);
        return proposeSpecChange({ before: view, changes, validation: indexedParentValidation(view) });
      };
      for (const edge of additions) {
        const single = parentData(propose([edge]), `propose individual edge ${edge.src} -> ${edge.dst}`);
        expect(single.report.passed, JSON.stringify(single.report.issues)).toBe(true);
        expect(single.batch?.changes.graph.add).toEqual([edge]);
      }
      expectIndexedParentDependencyCycle(propose(additions));
      expect(view).toEqual(originalView);
      expect(parentData(await read(), "re-read valid graph after rejected batch")).toEqual(originalView);
      expect(parentData(await readStoredGraph({ project, version }), "re-export after rejected batch").graph).toEqual(priorExport);
      expect(parentTreeSnapshot(project.cwd)).toEqual(before);
    }, "empty");
  });
  it("keeps the latest accepted bytes for one inherited ID and retains two modules and their bound TESTs", { timeout: 60_000 }, async () => {
    await withIndexedParent(async ({ project, original, neighbor }) => {
      const baselineLayout = parentLayout(INDEXED_PARENT_BASELINE);
      const versionLayout = parentLayout(INDEXED_PARENT_VERSION);
      const baselinePath = `${baselineLayout.documentsRoot}/${INDEXED_PARENT_PRD}`;
      const workingPath = `${versionLayout.documentsRoot}/${INDEXED_PARENT_PRD}`;
      const baselineBytes = original.documents.find(({ file }) => file === INDEXED_PARENT_PRD)!.content;
      const rootBytes = original.chunks.find(({ id }) => id === "[PRD]-parent")!.content;
      const first = indexedParentShared("第一次增加汉字与 emoji 🧪\r\n继续保留公共验收。\r\n一次性补充");
      const second = indexedParentShared("末次修改 Ω\r\n保留共享来源。");
      const documentsOutsideScope = original.documents.filter(({ file }) => file !== INDEXED_PARENT_PRD);
      const chunksOutsideScope = original.chunks.filter(({ file }) => file !== INDEXED_PARENT_PRD);
      let previous = baselineBytes;

      for (const [index, content] of [first, second].entries()) {
        const discussion = parentData(await reviewLayer({ project, layer: "prd", request: INDEXED_PARENT_REQUEST,
          scope: { kind: "prd", file: INDEXED_PARENT_PRD } }), `discuss accepted edit ${index + 1}`);
        const before = parentData(await readMutationSnapshot({ project, version: INDEXED_PARENT_VERSION,
          scope: INDEXED_PARENT_SCOPE }), "read selected original bytes");
        const sourcePath = index === 0 ? baselinePath : workingPath;
        expect(before.origins).toContainEqual({ file: INDEXED_PARENT_PRD, path: sourcePath });
        expect(before.documents).toEqual([expect.objectContaining({ file: INDEXED_PARENT_PRD, content: previous })]);
        const physical = index === 0 ? { state: "absent" } : { state: "loaded", sha256: parentSha256(previous) };
        expect(before.physical).toContainEqual({ path: workingPath, before: physical });
        const changes = indexedParentModification(before, content);
        const proposed = parentData(proposeSpecChange({ before, changes, validation: indexedParentValidation(before) }), "inspect finite PRD writes");
        expect(proposed.report.passed, JSON.stringify(proposed.report.issues)).toBe(true);
        const expected = rootBytes + content + neighbor;
        expect(proposed.writes.changes.filter(({ path: file }) => file.endsWith(".md"))).toEqual([{
          path: workingPath, before: physical, action: "write", bytes: new Uint8Array(Buffer.from(expected, "utf8")),
        }]);
        const applied = await observeIndexedParent(project, () => applyLayerDecision({ project, layer: "prd",
          request: INDEXED_PARENT_REQUEST, contextToken: discussion.contextToken, changes }));
        expect(parentData(applied.value, `accept edit ${index + 1}`).changed).toEqual([INDEXED_PARENT_SHARED]);
        expect([...new Set(applied.reads)]).toEqual([sourcePath]);
        expect([...new Set(applied.parses)]).toEqual([INDEXED_PARENT_PRD]);
        expect(applied.digests).toEqual(expect.arrayContaining([content, expected]));
        for (const unchanged of [rootBytes, neighbor, ...documentsOutsideScope.map(({ content }) => content),
          ...chunksOutsideScope.map(({ content }) => content)]) {
          expect(applied.digests).not.toContain(unchanged);
        }
        expect(fs.readFileSync(parentProjectFile(project, workingPath))).toEqual(Buffer.from(expected, "utf8"));
        expect(fs.readFileSync(parentProjectFile(project, baselinePath))).toEqual(Buffer.from(baselineBytes, "utf8"));
        previous = expected;
      }

      const working = parentData(await readMutationSnapshot({ project, version: INDEXED_PARENT_VERSION,
        scope: INDEXED_PARENT_SCOPE }), "read latest limited mutation");
      const full = parentData(await readMutationSnapshot({ project, version: INDEXED_PARENT_VERSION }), "read complete current mutation");
      expect(working.revision).toBe(full.semantic.revision);
      expect(working.mutationRevision).toBe(full.revision);
      expect(working.storageFingerprint).toBe(full.storage.fingerprint);
      expect(working.historyFingerprint).toBe(parentData(hashHistory(full.history), "compare effective history identities"));
      const batches = full.history!.batches;
      expect(batches.flatMap(({ changes }) => changes.decisions.map(({ id, action }) => [id, action]))).toEqual([
        [INDEXED_PARENT_SHARED, "modify"], [INDEXED_PARENT_SHARED, "modify"],
      ]);
      const neighborStart = Buffer.byteLength(rootBytes) + Buffer.byteLength(second);
      expect(working.documents[0]?.chunks).toEqual([
        { id: "[PRD]-parent", startByte: 0, endByte: Buffer.byteLength(rootBytes), sha256: parentSha256(rootBytes) },
        { id: INDEXED_PARENT_SHARED, startByte: Buffer.byteLength(rootBytes), endByte: neighborStart, sha256: parentSha256(second) },
        { id: INDEXED_PARENT_NEIGHBOR, startByte: neighborStart, endByte: Buffer.byteLength(previous), sha256: parentSha256(neighbor) },
      ]);
      const neighborChunk = full.semantic.chunks.find(({ id }) => id === INDEXED_PARENT_NEIGHBOR);
      expect(neighborChunk).toMatchObject({ content: neighbor, startLine: (rootBytes + second).split("\r\n").length });
      expect(parentData(await querySpecRelations({ project, version: INDEXED_PARENT_VERSION.id,
        target: INDEXED_PARENT_SHARED, direction: "out", rels: ["derives"] }), "query shared PRD origins").edges).toEqual([
        { src: INDEXED_PARENT_SHARED, dst: "[FSD]-parent", rel: "derives" },
        { src: INDEXED_PARENT_SHARED, dst: "[FSD]-parent:engine", rel: "derives" },
      ]);
      expect(parentData(await querySpecRelations({ project, version: INDEXED_PARENT_VERSION.id,
        target: INDEXED_PARENT_CHILD_EDGE.dst, direction: "in", rels: ["decomposes"] }), "query real child ownership").edges)
        .toEqual([INDEXED_PARENT_CHILD_EDGE]);
      expect(parentData(resolveArtifact({ snapshot: full.semantic, tdd: INDEXED_PARENT_IMPLEMENTATION_TDD }), "actual implementation target"))
        .toMatchObject({ fsd: INDEXED_PARENT_CHILD, owner: "[TDD]-parent_engine", target: "src/parent-engine.ts" });
      expect(parentData(resolveArtifact({ snapshot: full.semantic, tdd: INDEXED_PARENT_TEST_TDD }), "parent TEST exception target"))
        .toMatchObject({ fsd: INDEXED_PARENT_MODULE, owner: "[TDD]-specgraph_tests", target: "tests/specgraph.test.ts" });
      expect(parentData(readTestScope({ snapshot: full.semantic, target: "[FSD]-parent" }), "managed parent TEST").targets)
        .toEqual([expect.objectContaining({ id: "[FSD]-parent:TEST", childTests: ["[FSD]-parent-engine:TEST"],
          testTdds: [INDEXED_PARENT_TEST_TDD], unitTargets: [], requiredRuns: [{ id: "module_specgraph_specgraph_tests",
            testTdd: INDEXED_PARENT_TEST_TDD, scenario: "[TDD]-specgraph_tests:TEST" }] })]);

      const promotionReport = parentData(validateSpec({ snapshot: full.semantic, validation: indexedParentValidation(working) }), "complete specification gate");
      expect(promotionReport.passed, JSON.stringify(promotionReport.issues)).toBe(true);
      const promoted = await observeIndexedParent(project, async () => {
        const baseline = parentData(await readMutationSnapshot({ project, version: INDEXED_PARENT_BASELINE,
          scope: INDEXED_PARENT_SCOPE }), "read only the original promotion source");
        const proposal = parentData(proposeConfirmedPromotion({ baseline, working, changes: batches, confirmed: {
          semanticRevision: working.revision, storageFingerprint: working.storageFingerprint,
          historyFingerprint: working.historyFingerprint, policyFingerprint: working.policy.fingerprint,
          reportFingerprint: promotionReport.fingerprint,
          evidenceFingerprint: parentData(hashEvidence({ protocol: "spec-evidence/1", semanticRevision: working.revision,
            policyFingerprint: working.policy.fingerprint, checks: [] }), "empty external evidence input for the pure promotion model"),
        } }), "model promotion of the actual accepted batches");
        expect(proposal.touched).toEqual([INDEXED_PARENT_SHARED]);
        const writes = proposal.writes.changes.map(({ path: file }) => file);
        expect(writes).toEqual(expect.arrayContaining([baselinePath, baselineLayout.indexPath]));
        expect(writes.filter((file) => ![baselinePath, baselineLayout.indexPath, baselineLayout.graphPath].includes(file))).toEqual([]);
        parentData(await commitWriteSet({ writeSet: proposal.writes }), "persist the finite baseline write set");
        return proposal;
      });
      expect([...new Set(promoted.reads)]).toEqual([baselinePath]);
      expect(promoted.parses.filter((file) => file !== INDEXED_PARENT_PRD)).toEqual([]);
      for (const unchanged of [rootBytes, neighbor, ...documentsOutsideScope.map(({ content }) => content),
        ...chunksOutsideScope.map(({ content }) => content)]) {
        expect(promoted.digests).not.toContain(unchanged);
      }
      const reloaded = parentData(await readSpecSnapshot({ project, version: INDEXED_PARENT_BASELINE }), "read promoted baseline");
      expect(reloaded).toMatchObject({ projection: "indexed/1", revision: promoted.value.after.revision });
      expect(reloaded.documents.find(({ file }) => file === INDEXED_PARENT_PRD)?.content).toBe(previous);
      expect(reloaded.documents.filter(({ file }) => file !== INDEXED_PARENT_PRD)).toEqual(documentsOutsideScope);
      expect(reloaded.edges).toEqual(original.edges);
      expect(reloaded.artifacts).toEqual(original.artifacts);
      expect(reloaded.testCoverage).toEqual(original.testCoverage);
    });
  });

  it("writes only graph data for a real sibling edge and rejects broken ownership before saving", { timeout: 60_000 }, async () => {
    await withIndexedParent(async ({ project, original }) => {
      const read = (ids: Protocol.ChunkId[] = [], files: Protocol.SpecFile[] = []) =>
        readMutationSnapshot({ project, version: INDEXED_PARENT_VERSION, scope: { ids, files } });
      const graph = parentData(await read(), "read a complete graph with no selected documents");
      expect(graph.documents).toEqual([]);
      const before = parentTreeSnapshot(project.cwd);
      const empty = parentData(proposeSpecChange({ before: graph, changes: parentEmptyChanges(),
        validation: indexedParentValidation(graph) }), "empty effective difference");
      expect(empty.report.passed, JSON.stringify(empty.report.issues)).toBe(true);
      expect(empty.writes.changes).toEqual([]);
      expect(empty.batch).toBeNull();
      expect(empty.after.mutationRevision).toBe(graph.mutationRevision);

      const proposalFor = (view: IndexedView, graph: Specs.GraphDelta) =>
        proposeSpecChange({ before: view, changes: { decisions: [], graph }, validation: indexedParentValidation(view) });
      const lastParent = parentEmptyChanges().graph;
      lastParent.remove.push(INDEXED_PARENT_CHILD_EDGE);
      expectIndexedParentBlock(proposalFor(graph, lastParent), {
        code: "SPEC_INVALID", severity: "block", file: INDEXED_PARENT_CHILD, chunk: INDEXED_PARENT_CHILD_EDGE.dst, field: "changes.graph",
      });
      const missingBinding = parentEmptyChanges().graph;
      missingBinding.artifactBindings.removeOwners.push("[TDD]-parent_engine");
      expectIndexedParentBlock(proposalFor(graph, missingBinding), {
        code: "MUTATION_CONFLICT", severity: "block", file: INDEXED_PARENT_IMPLEMENTATION_TDD, chunk: "[TDD]-parent_engine",
        field: "changes.graph.artifactBindings",
      });
      const wrongTest = parentEmptyChanges().graph;
      const coverage = graph.graph.testCoverage.find(({ test }) => test === "[FSD]-parent:TEST")!;
      wrongTest.testCoverage.set.push({ ...coverage, testTdds: ["tdd/[TDD]-parent_child_tests.md"] });
      expectIndexedParentBlock(proposalFor(graph, wrongTest), {
        code: "TEST_COVERAGE_INVALID", severity: "block", file: INDEXED_PARENT_MODULE, chunk: "[FSD]-parent:TEST",
      });
      const secondSource = parentEmptyChanges().graph;
      secondSource.add.push({ src: "[FSD]-parent:TEST", dst: "[TDD]-parent_engine", rel: "details" });
      expectIndexedParentBlock(proposalFor(graph, secondSource), {
        code: "STRUCTURE_INVALID", severity: "block", file: INDEXED_PARENT_IMPLEMENTATION_TDD,
      });
      const crossLayer = parentEmptyChanges().graph;
      crossLayer.add.push({ src: INDEXED_PARENT_SHARED, dst: "[TDD]-parent_engine", rel: "derives" });
      expectIndexedParentBlock(proposalFor(graph, crossLayer), {
        code: "STRUCTURE_INVALID", severity: "block", file: INDEXED_PARENT_PRD, chunk: INDEXED_PARENT_SHARED,
      });
      const implementation = parentData(await read([], [INDEXED_PARENT_IMPLEMENTATION_TDD]), "read affected artifact binding");
      const collision = parentEmptyChanges().graph;
      collision.artifactBindings.set.push({ tdd: INDEXED_PARENT_IMPLEMENTATION_TDD, owner: "[TDD]-parent_engine:TEST",
        target: "README.md" });
      expectIndexedParentBlock(proposalFor(implementation, collision), {
        code: "TARGET_NOT_UNIQUE", severity: "block", file: process.platform === "win32" ? "readme.md" : "README.md",
      });

      const child = parentData(await read([INDEXED_PARENT_DEPENDENCY.dst]), "read only the dependency provider's file");
      const unavailable = parentEmptyChanges().graph;
      unavailable.add.push({ src: INDEXED_PARENT_DEPENDENCY.dst, dst: INDEXED_PARENT_DEPENDENCY.src, rel: "depends_on" });
      expectIndexedParentBlock(proposalFor(child, unavailable), { code: "INTERFACE_MISSING",
        severity: "block", file: INDEXED_PARENT_CHILD, chunk: INDEXED_PARENT_DEPENDENCY.src });
      const unrelatedParent = parentEmptyChanges().graph;
      unrelatedParent.add.push({ src: "[FSD]-parent:engine", dst: INDEXED_PARENT_DEPENDENCY.dst, rel: "depends_on" });
      expectIndexedParentBlock(proposalFor(child, unrelatedParent), { code: "DEPENDENCY_INVALID",
        severity: "block", file: INDEXED_PARENT_MODULE, chunk: "[FSD]-parent:engine" });
      expect(parentTreeSnapshot(project.cwd)).toEqual(before);

      const graphChange = parentEmptyChanges().graph;
      graphChange.add.push(INDEXED_PARENT_DEPENDENCY);
      graphChange.dependencyUses.set.push({ consumer: "[TDD]-parent_engine", provider: "[TDD]-parent_provider",
        symbols: ["ParentProvider"], boundaryConsumer: INDEXED_PARENT_DEPENDENCY.src, boundaryProvider: INDEXED_PARENT_DEPENDENCY.dst });
      const accepted = parentData(proposalFor(child, graphChange), "authorize real sibling dependency with interface usage");
      expect(accepted.report.passed, JSON.stringify(accepted.report.issues)).toBe(true);
      expect(accepted.batch?.changes.decisions).toEqual([]);
      const layout = parentLayout(INDEXED_PARENT_VERSION);
      expect(accepted.writes.changes.map(({ path: file }) => file).sort()).toEqual([layout.graphPath, layout.historyPath!].sort());
      parentData(await commitWriteSet({ writeSet: accepted.writes }), "save finite graph-only proposal");
      const full = parentData(await readSpecSnapshot({ project, version: INDEXED_PARENT_VERSION }), "full graph-only readback");
      expect(full.documents.map(({ file, content, sha256 }) => ({ file, content, sha256 })))
        .toEqual(original.documents.map(({ file, content, sha256 }) => ({ file, content, sha256 })));
      expect(triplesOf(full.edges)).toEqual(triplesOf([...original.edges, INDEXED_PARENT_DEPENDENCY]));
      expect(full.artifacts).toEqual(original.artifacts);
      expect(full.testCoverage).toEqual(original.testCoverage);
      expect(parentData(await querySpecRelations({ project, version: INDEXED_PARENT_VERSION.id,
        target: INDEXED_PARENT_DEPENDENCY.src, direction: "out", rels: ["depends_on"] }), "query saved sibling dependency").edges)
        .toEqual([INDEXED_PARENT_DEPENDENCY]);
    });
  });

  it("projects README.md from the unique graph binding and rejects a conflicting declaration", { timeout: 60_000 }, async () => {
    await withIndexedParent(async ({ project }) => {
      const owner = "[TDD]-parent_provider";
      const file = "tdd/[TDD]-parent_provider.md";
      const before = parentData(await readMutationSnapshot({ project, version: INDEXED_PARENT_VERSION,
        scope: { ids: [owner], files: [file] } }), "read the actual README design and graph binding");
      const row = before.index.chunks.find(({ id }) => id === owner)!;
      const document = before.documents[0]!;
      const rootBytes = Buffer.from(document.content).subarray(row.range.startByte, row.range.endByte).toString("utf8");
      const adjacent = Buffer.from(document.content).subarray(row.range.endByte).toString("utf8");
      expect(rootBytes).not.toContain("target_file:");
      const newRoot = rootBytes.replace("完整职责与验收正文", "README 的职责与验收正文");
      const propose = (content: string) => {
        const changes = parentEmptyChanges();
        changes.decisions.push({ id: owner, action: "modify", content, reason: "Revise the README design",
          before: { file, documentSha256: document.sha256, range: row.range } });
        return proposeSpecChange({ before, changes, validation: indexedParentValidation(before) });
      };
      const insertTarget = (name: string) => newRoot.replace("\n",
        ["", "", "```yaml", `target_file: "${name}"`, "```", "", ""].join("\n"));
      const saved = parentTreeSnapshot(project.cwd);
      expectIndexedParentBlock(propose(insertTarget("wrong/README.md")), {
        code: "MUTATION_CONFLICT", file, chunk: owner, field: "target_file", severity: "block",
      });
      expect(parentTreeSnapshot(project.cwd)).toEqual(saved);
      const proposal = parentData(propose(newRoot), "project README from the real binding");
      expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
      const written = proposal.writes.changes.filter(({ path: name }) => name.endsWith(".md"));
      expect(written).toEqual([{ path: `${parentLayout(INDEXED_PARENT_VERSION).documentsRoot}/${file}`,
        action: "write", before: { state: "absent" }, bytes: new Uint8Array(Buffer.from(insertTarget("README.md") + adjacent)) }]);
      parentData(await commitWriteSet({ writeSet: proposal.writes }), "save selected README projection");
      const full = parentData(await readSpecSnapshot({ project, version: INDEXED_PARENT_VERSION }), "read the saved README projection");
      expect(full.documents.find((item) => item.file === file)?.content).toBe(insertTarget("README.md") + adjacent);
      expect(parentData(resolveArtifact({ snapshot: full, tdd: file }), "query the unique README owner"))
        .toMatchObject({ owner, tdd: file, fsd: INDEXED_PARENT_CHILD, target: "README.md" });
    });
  });

  it("locates a swallowed ID and detects independently damaged source only on explicit full read", { timeout: 60_000 }, async () => {
    await withIndexedParent(async ({ project }) => {
      const before = parentData(await readMutationSnapshot({ project, version: INDEXED_PARENT_VERSION,
        scope: INDEXED_PARENT_SCOPE }), "read selected shared source");
      const saved = parentTreeSnapshot(project.cwd);
      expectIndexedParentBlock(proposeSpecChange({ before,
        changes: indexedParentModification(before, indexedParentShared("未闭合围栏 🧪\r\n```ts\r\nconst bad = true;")),
        validation: indexedParentValidation(before) }), { severity: "block", file: INDEXED_PARENT_PRD, chunk: INDEXED_PARENT_NEIGHBOR });
      expect(parentTreeSnapshot(project.cwd)).toEqual(saved);

      // Fault injection in a different inherited file, with the recorded index left intact.
      const broken = `${parentLayout(INDEXED_PARENT_BASELINE).documentsRoot}/${INDEXED_PARENT_CHILD}`;
      const brokenAbsolute = parentProjectFile(project, broken);
      const originalBytes = fs.readFileSync(brokenAbsolute);
      fs.writeFileSync(brokenAbsolute, Buffer.concat([originalBytes, Buffer.from("损坏 β\r\n", "utf8")]));
      const damaged = parentTreeSnapshot(project.cwd);
      const selected = await observeIndexedParent(project, () => readMutationSnapshot({ project, version: INDEXED_PARENT_VERSION,
        scope: INDEXED_PARENT_SCOPE, expectedMutationRevision: before.mutationRevision }));
      expect(parentData(selected.value, "selected read with outside corruption").revision).toBe(before.revision);
      expect(selected.reads).not.toContain(broken);
      expect(selected.parses).not.toContain(INDEXED_PARENT_CHILD);
      const complete = await observeIndexedParent(project, () => readSpecSnapshot({ project, version: INDEXED_PARENT_VERSION }));
      expect(complete.reads).toContain(broken);
      expect(complete.value).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none",
        issues: expect.arrayContaining([expect.objectContaining({ file: INDEXED_PARENT_CHILD, chunk: INDEXED_PARENT_CHILD_EDGE.dst })]) } });
      expect(parentTreeSnapshot(project.cwd)).toEqual(damaged);
    });
  });
});

const DIRECT_PARENT_ROOT = "[FSD]-parent";
const DIRECT_PARENT_TEST = "[FSD]-parent:TEST";
const DIRECT_ENGINE_ROOT = "[TDD]-parent_engine";
const DIRECT_ENGINE_DESIGN = "[TDD]-parent_engine:design";
const DIRECT_ENGINE_TEST = "[TDD]-parent_engine:TEST";
const DIRECT_PRD_DETAIL = "[PRD]-parent:trace";
const DIRECT_PARENT_EDGES: Specs.Edge[] = [
  { src: "[PRD]-parent", dst: DIRECT_PARENT_ROOT, rel: "derives" },
  INDEXED_PARENT_CHILD_EDGE,
  { src: INDEXED_PARENT_DEPENDENCY.src, dst: DIRECT_ENGINE_ROOT, rel: "details" },
  { src: INDEXED_PARENT_DEPENDENCY.dst, dst: "[TDD]-parent_provider", rel: "details" },
  INDEXED_PARENT_DEPENDENCY,
];

function directParentDesign() {
  const { definitions: historical, changes: historicalChanges } = parentRecursiveChanges();
  const definitions = historical.filter(({ file }) => file !== INDEXED_PARENT_TEST_TDD &&
    file !== "tdd/[TDD]-parent_child_tests.md");
  const leaf = definitions.find(({ id }) => id === INDEXED_PARENT_DEPENDENCY.src)!;
  leaf.content += "export interface ParentLeaf { read(): string }\n";
  const unit = definitions.findIndex(({ id }) => id === DIRECT_ENGINE_TEST);
  definitions[unit]!.after = DIRECT_ENGINE_DESIGN;
  definitions.splice(unit, 0, {
    id: DIRECT_ENGINE_DESIGN, file: INDEXED_PARENT_IMPLEMENTATION_TDD, layer: "tdd",
    containingChunk: DIRECT_ENGINE_ROOT, role: "responsibility", after: DIRECT_ENGINE_ROOT,
    content: "<!-- @id:[TDD]-parent_engine:design -->\n## Internal design\nRead the captured graph without writes.\n",
  });
  definitions.push(parentRequirement(DIRECT_PRD_DETAIL, "[PRD]-parent"));
  const changes = parentChangeSet(definitions);
  changes.graph.add = structuredClone(DIRECT_PARENT_EDGES);
  changes.graph.artifactBindings.set = [
    { owner: DIRECT_ENGINE_ROOT, target: "src/parent-engine.ts" },
    { owner: "[TDD]-parent_provider", target: "src/parent-provider.ts" },
    { owner: DIRECT_PARENT_TEST, target: "tests/parent-module.test.ts" },
    { owner: "[FSD]-parent-engine:TEST", target: "tests/parent-child.test.ts" },
    { owner: DIRECT_ENGINE_TEST, target: "tests/parent-engine.test.ts" },
    { owner: "[TDD]-parent_provider:TEST", target: "tests/parent-provider.test.ts" },
  ];
  changes.graph.testCoverage.set = historicalChanges.graph.testCoverage.set
    .filter(({ test }) => test !== "[TDD]-specgraph_tests:TEST" && test !== "[TDD]-parent_child_tests:TEST")
    .map((coverage) => ({
      ...coverage,
      testTdds: [],
      requiredRuns: coverage.requiredRuns.map(({ id }) => ({
        id, scenario: coverage.kind === "module" ? coverage.test : null,
      })),
    }));
  changes.graph.dependencyUses.set = [indexedParentDependencyUse(INDEXED_PARENT_DEPENDENCY)];
  return { definitions, changes };
}

async function directParentProject(files: Protocol.SpecFile[] = []) {
  const { project } = parentProject();
  const empty = parentData(emptySpecState({ project }), "prepare a new direct TEST project");
  expect(empty.snapshot.graphSchema).toBe("ait-specgraph/2");
  await parentCommitWrites({ project, writeSets: [empty.writes], label: "initialize direct TEST baseline" });
  const version = { kind: "version", id: "v0.1" } as const;
  const opened = await withParentGitIsolation(project, () => openVersion({ project, version: version.id }));
  expect(parentData(opened, "open first direct TEST version")).toMatchObject({ phase: "empty", basedOn: null });
  const before = parentData(await readMutationSnapshot({ project, version, scope: { ids: [], files } }),
    "read the actual first working graph");
  expect(before.graph).toMatchObject({ graphSchema: "ait-specgraph/2", nodes: [], edges: [] });
  return { project, version, before };
}

function directParentProposal(before: IndexedView, changes: Specs.ChangeSet) {
  return proposeSpecChange({ before, changes, validation: indexedParentValidation(before) });
}

async function saveDirectParent(before: IndexedView, changes: Specs.ChangeSet): Promise<void> {
  const proposal = parentData(directParentProposal(before, changes), "propose the direct TEST specification");
  expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
  expect(proposal.batch).not.toBeNull();
  parentData(await commitWriteSet({ writeSet: proposal.writes }), "save the actual direct TEST graph and specifications");
}

describe("module_specgraph_specgraph_tests | direct TEST graph", () => {
  it("round-trips the three structural relations and a sibling dependency with separate TEST scope and file owners", async () => {
    const { definitions, changes } = directParentDesign();
    const { project, version, before } = await directParentProject([...new Set(definitions.map(({ file }) => file))]);
    await saveDirectParent(before, changes);
    const saved = parentTreeSnapshot(project.cwd);
    const snapshot = parentData(await readSpecSnapshot({ project, version }), "read the saved /2 specification");
    expect(snapshot.graphSchema).toBe("ait-specgraph/2");
    expect(triplesOf(snapshot.edges)).toEqual(triplesOf(DIRECT_PARENT_EDGES));

    const { graph } = parentData(await readStoredGraph({ project, version: version.id }), "export the saved /2 graph");
    const idsByUri = new Map(graph.specs.map(({ uri, chunk_id }) => [uri, chunk_id]));
    expect(triplesOf(graph.edges.map(({ src, dst, rel }) => ({ src: idsByUri.get(src)!, dst: idsByUri.get(dst)!, rel }))))
      .toEqual(triplesOf(DIRECT_PARENT_EDGES));
    for (const { id } of definitions) {
      const expected = DIRECT_PARENT_EDGES.filter(({ src, dst }) => src === id || dst === id);
      const result = parentData(await querySpecRelations({ project, version: version.id, target: id }), "query actual /2 relations");
      expect(result.found, id).toBe(true);
      expect(triplesOf(result.edges), id).toEqual(triplesOf(expected));
    }

    for (const { owner, kind, file, fsd, root, target } of [
      { owner: DIRECT_ENGINE_ROOT, kind: "tdd-root", file: INDEXED_PARENT_IMPLEMENTATION_TDD,
        fsd: INDEXED_PARENT_CHILD, root: null, target: "src/parent-engine.ts" },
      { owner: DIRECT_PARENT_TEST, kind: "fsd-test", file: INDEXED_PARENT_MODULE,
        fsd: INDEXED_PARENT_MODULE, root: DIRECT_PARENT_ROOT, target: "tests/parent-module.test.ts" },
      { owner: DIRECT_ENGINE_TEST, kind: "tdd-test", file: INDEXED_PARENT_IMPLEMENTATION_TDD,
        fsd: INDEXED_PARENT_CHILD, root: DIRECT_ENGINE_ROOT, target: "tests/parent-engine.test.ts" },
    ] as const) {
      const node = nodeById(graph, owner);
      expect(node?.metadata).toMatchObject({ containingChunk: root, artifact_binding: { owner, target } });
      expect(node?.metadata["artifact_binding"]).toEqual({ owner, target });
      expect(parentData(resolveArtifact({ snapshot, owner }), "resolve by the real owner"))
        .toMatchObject({ owner, ownerKind: kind, ownerFile: file, fsd, target });
      expect(snapshot.chunks.find(({ id }) => id === owner)?.content).toContain('target_file: "' + target + '"');
    }
    for (const [test, kind, subjects, targetFile] of [
      [DIRECT_PARENT_TEST, "module", ["[FSD]-parent:engine"], "tests/parent-module.test.ts"],
      [DIRECT_ENGINE_TEST, "unit", [DIRECT_ENGINE_ROOT], "tests/parent-engine.test.ts"],
    ] as const) {
      expect(nodeById(graph, test)?.metadata["test_coverage"]).toMatchObject({ test, kind, subjects, testTdds: [] });
      const scope = parentData(readTestScope({ snapshot, target: test }), "read TEST coverage separately from edges");
      expect(scope.pending).toEqual([]);
      expect(scope.targets).toEqual([expect.objectContaining({ id: test, kind, targetFile, subjectChunks: subjects })]);
    }
    expect(parentTreeSnapshot(project.cwd)).toEqual(saved);
  });

  it("keeps recursive run prerequisites separate from parent TEST design impact", async () => {
    const { definitions, changes } = directParentDesign();
    const publicContract = "export interface ParentSpecGraph { read(): string }";
    const revisedContract = "export interface ParentSpecGraph { read(): string; revision(): string }";
    const root = changes.decisions.find(({ id }) => id === DIRECT_PARENT_ROOT);
    if (root?.action !== "add") throw new Error("Missing parent module design");
    root.content += publicContract + "\n";

    const childTest = "[FSD]-parent-engine:TEST";
    const { project, version, before } = await directParentProject([...new Set(definitions.map(({ file }) => file))]);
    const readSnapshot = async () => parentData(await readSpecSnapshot({ project, version }), "read the saved TEST design");
    const readOwner = async (file: Protocol.SpecFile, id: Protocol.ChunkId) => parentData(await readMutationSnapshot({
      project, version, scope: { ids: [id], files: [file] },
    }), "capture the actual design to be edited");
    const scopeOf = (snapshot: Specs.Snapshot, target: Protocol.ChunkId) => {
      const scope = parentData(readTestScope({ snapshot, target }), `read run prerequisites for ${target}`);
      expect(scope.pending).toEqual([]);
      expect(scope.targets).toHaveLength(1);
      return scope.targets[0]!;
    };
    const parentSources = (current: Specs.Snapshot) => parentData(resolveSources({
      current, profile: "generation", target: INDEXED_PARENT_MODULE, owner: DIRECT_PARENT_TEST, prdChanges: [],
    }), "resolve the parent TEST's selectable source material");

    await saveDirectParent(before, changes);
    const original = await readSnapshot();
    const parentScope = scopeOf(original, DIRECT_PARENT_TEST);
    const childScope = scopeOf(original, childTest);
    expect(parentScope).toMatchObject({
      id: DIRECT_PARENT_TEST, targetFile: "tests/parent-module.test.ts", childTests: [childTest], unitTargets: [],
      requiredRuns: [{ id: "module_specgraph_specgraph_tests", scenario: DIRECT_PARENT_TEST }],
    });
    expect(childScope).toMatchObject({
      id: childTest, targetFile: "tests/parent-child.test.ts", childTests: [],
      unitTargets: [DIRECT_ENGINE_TEST, "[TDD]-parent_provider:TEST"],
      requiredRuns: [{ id: "module_parent_child", scenario: childTest }],
    });
    expect(childScope.unitTargets.flatMap((id) => scopeOf(original, id).requiredRuns)).toEqual([
      { id: "unit_parent_engine", scenario: null }, { id: "unit_parent_provider", scenario: null },
    ]);
    const originalSources = parentSources(original);
    expect(originalSources.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: expect.objectContaining({ chunk: DIRECT_PARENT_TEST }), roles: expect.arrayContaining(["target"]) }),
      expect.objectContaining({ source: expect.objectContaining({ chunk: DIRECT_PARENT_ROOT }), text: expect.stringContaining(publicContract) }),
    ]));
    const originalSourceIds = originalSources.items.flatMap(({ source, coveredChunks }) => [source, ...coveredChunks]);
    expect(originalSourceIds.some(({ chunk, file }) => chunk === childTest || file === INDEXED_PARENT_CHILD)).toBe(false);

    const childChanges = parentEmptyChanges();
    const revisedChildCriterion = "子模块验收增加本地读取失败时的诊断检查。";
    childChanges.decisions.push(parentModify(original, childTest,
      "完整职责与验收正文；文件属主和关联只在图中声明。", revisedChildCriterion));
    await saveDirectParent(await readOwner(INDEXED_PARENT_CHILD, childTest), childChanges);
    const childEdited = await readSnapshot();
    const afterChildWrite = parentTreeSnapshot(project.cwd);
    expect(childEdited.chunks.find(({ id }) => id === childTest)?.content).toContain(revisedChildCriterion);
    expect(childEdited.edges).toEqual(original.edges);
    expect(childEdited.artifacts).toEqual(original.artifacts);
    expect(scopeOf(childEdited, DIRECT_PARENT_TEST)).toEqual(parentScope);
    expect(scopeOf(childEdited, childTest)).toEqual(childScope);
    expect(scopeOf(childEdited, DIRECT_ENGINE_TEST)).toEqual(scopeOf(original, DIRECT_ENGINE_TEST));
    expect(scopeOf(childEdited, "[TDD]-parent_provider:TEST")).toEqual(scopeOf(original, "[TDD]-parent_provider:TEST"));
    const childImpact = parentData(analyzeImpact({ before: original, after: childEdited, changes: childChanges }), "query child TEST design impact");
    expect(childImpact.affected).toEqual([]);
    const afterChildSources = parentSources(childEdited);
    expect(afterChildSources.items).toEqual(originalSources.items);
    expect(afterChildSources.edges).toEqual(originalSources.edges);
    const childSources = parentData(resolveSources({ current: childEdited, profile: "generation",
      target: INDEXED_PARENT_CHILD, owner: childTest, prdChanges: [] }), "resolve the child TEST's own changed material");
    expect(childSources.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: expect.objectContaining({ chunk: childTest }), text: expect.stringContaining(revisedChildCriterion) }),
      expect.objectContaining({ source: expect.objectContaining({ chunk: INDEXED_PARENT_CHILD_EDGE.src }), projection: "public-interface",
        text: expect.stringContaining("export interface ParentEngine { read(): string }") }),
    ]));
    expect(parentTreeSnapshot(project.cwd)).toEqual(afterChildWrite);

    const parentChanges = parentEmptyChanges();
    parentChanges.decisions.push(parentModify(childEdited, DIRECT_PARENT_ROOT, publicContract, revisedContract));
    await saveDirectParent(await readOwner(INDEXED_PARENT_MODULE, DIRECT_PARENT_ROOT), parentChanges);
    const parentEdited = await readSnapshot();
    const afterParentWrite = parentTreeSnapshot(project.cwd);
    const publicImpact = parentData(analyzeImpact({ before: childEdited, after: parentEdited, changes: parentChanges }), "query parent public contract impact");
    const affectedParentTest = publicImpact.affected.find(({ chunk }) => chunk === DIRECT_PARENT_TEST);
    expect(affectedParentTest?.origins).toEqual(["[PRD]-parent"]);
    expect(affectedParentTest?.reasons.map((reason) => JSON.parse(reason))).toContainEqual(expect.objectContaining({
      view: "current", from: DIRECT_PARENT_ROOT, to: DIRECT_PARENT_TEST, kind: "test-owner",
    }));
    expect(parentData(resolveArtifact({ snapshot: parentEdited, owner: DIRECT_PARENT_TEST }), "resolve affected parent TEST file"))
      .toMatchObject({ owner: DIRECT_PARENT_TEST, ownerFile: INDEXED_PARENT_MODULE, target: parentScope.targetFile });
    expect(parentSources(parentEdited).items).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: expect.objectContaining({ chunk: DIRECT_PARENT_ROOT }), text: expect.stringContaining(revisedContract) }),
    ]));
    expect(parentData(await querySpecRelations({ project, version: version.id, target: INDEXED_PARENT_CHILD_EDGE.dst,
      direction: "in", rels: ["decomposes"] }), "query the child module's actual structural owner"))
      .toMatchObject({ found: true, edges: [expect.objectContaining(INDEXED_PARENT_CHILD_EDGE)] });
    expect(parentTreeSnapshot(project.cwd)).toEqual(afterParentWrite);
  });

  it("reads the tested design in full and only the selected byte ranges of ancestor specifications", async () => {
    const { definitions, changes } = directParentDesign();
    const { project, version, before } = await directParentProject([...new Set(definitions.map(({ file }) => file))]);
    await saveDirectParent(before, changes);
    const saved = parentTreeSnapshot(project.cwd);
    const request = { target: INDEXED_PARENT_IMPLEMENTATION_TDD, owner: DIRECT_ENGINE_TEST, prdChanges: [] };
    const versionPath = (file: Protocol.SpecFile) => `project-docs/versions/${version.id}/${file}`;
    const isSpecPath = (file: string) => /^project-docs\/(?:docs|versions\/[^/]+)\/(?:prd|fsd|tdd)\/.+\.md$/.test(file);
    const relativeSpec = (file: unknown) => typeof file === "string"
      ? path.relative(project.cwd, file).replaceAll("\\", "/") : "";
    const openFile = fs.promises.open.bind(fs.promises);
    const openedSpecs: { file: string; read: ReturnType<typeof instrumentRead> }[] = [];
    function instrumentRead(handle: Awaited<ReturnType<typeof fs.promises.open>>) {
      return vi.spyOn(handle, "read");
    }
    const opened = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await openFile(...args);
      const file = relativeSpec(args[0]);
      if (isSpecPath(file)) openedSpecs.push({ file, read: instrumentRead(handle) });
      return handle;
    });
    const wholeReads = vi.spyOn(fs.promises, "readFile");
    let view: IndexedView;
    let selection: GenerationReadSelection;
    let selected: SelectedGenerationView;
    let fullSpecs: string[];
    let actualRanges: { file: string; startByte: number; endByte: number }[];
    try {
      view = parentData(await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }), "read selection graph and index");
      selection = parentData(resolveSources({ mode: "generation-selection", view, ...request }), "select the unit TEST's actual sources");
      selected = parentData(await readMutationSnapshot({ project, version, selection }), "read the selected documents and byte ranges");
      fullSpecs = wholeReads.mock.calls.map(([file]) => relativeSpec(file)).filter(isSpecPath);
      actualRanges = await Promise.all(openedSpecs.map(async ({ file, read }) => {
        expect(read.mock.calls.length).toBeGreaterThan(0);
        const positions = read.mock.calls.map((args: readonly unknown[]) => {
          const position = args[3];
          if (typeof position !== "number") throw new Error(`Expected a positional read of ${file}`);
          return position;
        });
        const startByte = positions[0]!;
        let endByte = startByte;
        for (const [index, result] of read.mock.results.entries()) {
          if (result.type !== "return") throw new Error(`Range read failed for ${file}`);
          expect(positions[index]).toBe(endByte);
          endByte += (await result.value).bytesRead;
        }
        return { file, startByte, endByte };
      }));
    } finally {
      for (const { read } of openedSpecs) read.mockRestore();
      wholeReads.mockRestore();
      opened.mockRestore();
    }
    expect(selection.files).toEqual([INDEXED_PARENT_IMPLEMENTATION_TDD]);
    expect([...selection.chunks].sort()).toEqual([
      INDEXED_PARENT_CHILD_EDGE.src, INDEXED_PARENT_DEPENDENCY.src, INDEXED_PARENT_DEPENDENCY.dst,
    ].sort());
    expect(selection.chunks).not.toContain(DIRECT_PARENT_ROOT);
    expect(selection.chunks).not.toContain(INDEXED_PARENT_CHILD_EDGE.dst);
    expect(fullSpecs).toEqual([versionPath(INDEXED_PARENT_IMPLEMENTATION_TDD)]);
    const expectedRanges = selection.chunks.map((id) => {
      const indexed = view.index.chunks.find((chunk) => chunk.id === id);
      if (indexed === undefined) throw new Error(`Missing real index range for ${id}`);
      const { startByte, endByte } = indexed.range;
      return { file: versionPath(indexed.file), startByte, endByte };
    });
    expect(actualRanges).toHaveLength(expectedRanges.length);
    expect(actualRanges).toEqual(expect.arrayContaining(expectedRanges));
    const parentRootRange = view.index.chunks.find(({ id }) => id === DIRECT_PARENT_ROOT)!.range;
    const parentReads = actualRanges.filter(({ file }) => file === versionPath(INDEXED_PARENT_MODULE));
    expect(parentReads).toHaveLength(1);
    expect(parentReads[0]!.startByte).toBeGreaterThanOrEqual(parentRootRange.endByte);
    expect(selected.sections.map(({ source }) => source.chunk).sort()).toEqual([...selection.chunks].sort());
    for (const section of selected.sections) {
      const actual = fs.readFileSync(parentProjectFile(project, section.originPath));
      const bytes = actual.subarray(section.range.startByte, section.range.endByte);
      expect(section.originVersion).toEqual(version);
      expect(section.originPath).toBe(versionPath(section.source.file));
      expect(Buffer.from(section.content, "utf8")).toEqual(bytes);
      expect(section.source.sha256).toBe(parentSha256(bytes));
    }
    const resolver = parentData(createSourceResolver({ selected }), "assemble sources from the captured bytes");
    const bundle = parentData(resolver.resolve({ profile: "generation", ...request }), "assemble complete unit TEST material");
    expect(bundle.edges).toEqual(expect.arrayContaining([
      { view: "current", edge: INDEXED_PARENT_CHILD_EDGE },
      { view: "current", edge: { src: INDEXED_PARENT_DEPENDENCY.src, dst: DIRECT_ENGINE_ROOT, rel: "details" } },
      { view: "current", edge: INDEXED_PARENT_DEPENDENCY },
    ]));
    const document = bundle.items.find(({ projection, source }) => projection === "document" && source.file === request.target);
    expect(document?.text).toBe(fs.readFileSync(parentProjectFile(project, versionPath(request.target)), "utf8"));
    expect(document?.coveredChunks.map(({ chunk }) => chunk).sort()).toEqual([
      DIRECT_ENGINE_ROOT, DIRECT_ENGINE_DESIGN, DIRECT_ENGINE_TEST,
    ].sort());
    expect(bundle.items.find(({ source }) => source.chunk === INDEXED_PARENT_CHILD_EDGE.src)?.text)
      .toContain("export interface ParentEngine { read(): string }");
    expect(bundle.items.flatMap(({ source, coveredChunks }) => [source, ...coveredChunks]).map(({ chunk }) => chunk))
      .not.toContain(DIRECT_PARENT_ROOT);
    expect(parentTreeSnapshot(project.cwd)).toEqual(saved);
  });

  it("rejects extra structural edges, a cross-parent dependency and a duplicate target before writing", async () => {
    const { definitions, changes } = directParentDesign();
    const { project, version, before } = await directParentProject([...new Set(definitions.map(({ file }) => file))]);
    const saved = parentTreeSnapshot(project.cwd);
    const original = structuredClone(before);
    for (const { edge, file, code } of [
      { edge: { src: DIRECT_PRD_DETAIL, dst: DIRECT_PARENT_ROOT, rel: "derives" }, file: INDEXED_PARENT_MODULE, code: "SPEC_INVALID" },
      { edge: { src: INDEXED_PARENT_DEPENDENCY.src, dst: DIRECT_ENGINE_DESIGN, rel: "details" },
        file: INDEXED_PARENT_IMPLEMENTATION_TDD, code: "SPEC_INVALID" },
      { edge: { src: DIRECT_PARENT_TEST, dst: DIRECT_ENGINE_ROOT, rel: "details" },
        file: INDEXED_PARENT_IMPLEMENTATION_TDD, code: "SPEC_INVALID" },
      { edge: { src: INDEXED_PARENT_DEPENDENCY.src, dst: DIRECT_ENGINE_TEST, rel: "details" },
        file: INDEXED_PARENT_IMPLEMENTATION_TDD, code: "SPEC_INVALID" },
      { edge: { src: INDEXED_PARENT_DEPENDENCY.dst, dst: DIRECT_ENGINE_ROOT, rel: "details" },
        file: INDEXED_PARENT_IMPLEMENTATION_TDD, code: "SPEC_INVALID" },
      { edge: { src: "[FSD]-parent:engine", dst: INDEXED_PARENT_DEPENDENCY.dst, rel: "depends_on" },
        file: INDEXED_PARENT_CHILD, code: "DEPENDENCY_INVALID" },
    ] as const) {
      const invalid = structuredClone(changes);
      invalid.graph.add.push(edge);
      expectIndexedParentBlock(directParentProposal(before, invalid), {
        code, severity: "block", file, chunk: edge.dst, field: "changes.graph",
      });
      expect(parentTreeSnapshot(project.cwd)).toEqual(saved);
    }
    const collision = structuredClone(changes);
    collision.graph.artifactBindings.set.find(({ owner }) => owner === DIRECT_ENGINE_TEST)!.target = "src/parent-engine.ts";
    const duplicate = directParentProposal(before, collision);
    expectIndexedParentBlock(duplicate, { code: "TARGET_NOT_UNIQUE", severity: "block",
      file: INDEXED_PARENT_IMPLEMENTATION_TDD, field: "changes.graph.artifactBindings" });
    const issues = duplicate.ok ? duplicate.data.report.issues : duplicate.details?.issues;
    expect(issues?.find(({ code }) => code === "TARGET_NOT_UNIQUE")?.message).toContain("src/parent-engine.ts");
    expect(before).toEqual(original);
    expect(parentTreeSnapshot(project.cwd)).toEqual(saved);
    const result = parentData(await querySpecRelations({ project, version: version.id, target: DIRECT_ENGINE_ROOT }),
      "read the still-empty working graph after the rejected batches");
    expect(result).toMatchObject({ found: false, edges: [] });
    expect(parentTreeSnapshot(project.cwd)).toEqual(saved);
  });

  it("rejects structural and sibling dependency cycles and retains the effective valid graph", async () => {
    const { definitions, changes } = directParentDesign();
    const cycleRoots = ["[FSD]-cycle_a", "[FSD]-cycle_b"];
    const cycleFiles = cycleRoots.map((root) => "fsd/" + root + ".md");
    const files = [...new Set([...definitions.map(({ file }) => file), ...cycleFiles])];
    const { project, version, before } = await directParentProject(files);
    const emptyInput = structuredClone(before);
    const emptyFiles = parentTreeSnapshot(project.cwd);
    const cyclicModules = cycleRoots.flatMap((root, i): ParentChunkDefinition[] => {
      const file = cycleFiles[i]!;
      const member = root + ":next";
      return [
        { id: root, file, layer: "fsd", role: "root", containingChunk: null, after: null,
          content: ["<!-- @id:" + root + " -->", "## Cyclic module", "### 对外接口", ""].join("\n") },
        { id: member, file, layer: "fsd", role: "responsibility", containingChunk: root, after: root,
          content: ["<!-- @id:" + member + " -->", "## Recursion", "### 对外接口", ""].join("\n") },
      ];
    });
    const structure = structuredClone(changes);
    const additions = parentChangeSet(cyclicModules);
    structure.decisions.push(...additions.decisions);
    structure.graph.nodes.set.push(...additions.graph.nodes.set);
    structure.graph.add.push(
      { src: cycleRoots[0] + ":next", dst: cycleRoots[1]!, rel: "decomposes" },
      { src: cycleRoots[1] + ":next", dst: cycleRoots[0]!, rel: "decomposes" },
    );
    const proposedStructure = directParentProposal(before, structure);
    expectIndexedParentBlock(proposedStructure, { code: "SPEC_CYCLE", severity: "block" });
    const structureIssues = proposedStructure.ok ? proposedStructure.data.report.issues : proposedStructure.details?.issues;
    for (const id of cycleRoots) expect(structureIssues?.find(({ code }) => code === "SPEC_CYCLE")?.message).toContain(id);
    expect(before).toEqual(emptyInput);
    expect(parentTreeSnapshot(project.cwd)).toEqual(emptyFiles);

    await saveDirectParent(before, changes);
    const scope = { ids: [], files: [INDEXED_PARENT_CHILD] };
    const read = () => readMutationSnapshot({ project, version, scope });
    const current = parentData(await read(), "capture the valid direct graph");
    const original = structuredClone(current);
    const saved = parentTreeSnapshot(project.cwd);
    const closing: Specs.Edge = { src: INDEXED_PARENT_DEPENDENCY.dst, dst: INDEXED_PARENT_DEPENDENCY.src, rel: "depends_on" };
    const dependency = parentEmptyChanges();
    dependency.graph.add = [closing];
    dependency.graph.dependencyUses.set = [{ consumer: closing.src, provider: closing.dst, symbols: ["ParentLeaf"],
      boundaryConsumer: closing.src, boundaryProvider: closing.dst }];
    const proposedDependency = directParentProposal(current, dependency);
    expectIndexedParentBlock(proposedDependency, { code: "DEPENDENCY_CYCLE", severity: "block", file: INDEXED_PARENT_CHILD });
    const dependencyIssues = proposedDependency.ok ? proposedDependency.data.report.issues : proposedDependency.details?.issues;
    for (const id of [closing.src, closing.dst]) {
      expect(dependencyIssues?.find(({ code }) => code === "DEPENDENCY_CYCLE")?.message).toContain(id);
    }
    expect(current).toEqual(original);
    expect(parentData(await read(), "read after the dependency cycle rejection")).toEqual(original);
    expect(parentTreeSnapshot(project.cwd)).toEqual(saved);
  });
});
