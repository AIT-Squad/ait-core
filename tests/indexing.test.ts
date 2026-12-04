// [FSD]-ait_core-specgraph-store:TEST — indexing/spec snapshot/graph store 的独立验收。
// 既有 describe 保留 legacy-v019 IndexManager 保护目标；文件末尾的稳定命名分组
// 独立验证 spec-evolution/1 reader、纯模型、有限文件写入和模块组合场景。
// 常规查询直接读取固定项目，显式历史查询直接读取原始语料。
// 写入和故障用例使用独立工作区；重建副本只携带基线输入与受保护历史。

import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { parse as parseYaml } from "yaml";

import { resolveProjectRoot } from "../src/foundation/root.js";
import { commitWriteSet, toPosixRel } from "../src/foundation/io.js";
import type * as Foundation from "../src/foundation/types.js";
import { dumpModel } from "../src/foundation/yaml.js";
import { parseSpecDocument, parseText, readChunk } from "../src/doc-model/chunk-parser.js";
import { VersionMetaSchema, decodeIndexedIndexDelta, encodeIndexedGraph, hashMutation, hashSnapshot, hashStorage, materializeSpecStorage, type Index, type Specs } from "../src/doc-model/schemas.js";
import type * as Protocol from "../src/protocol/types.js";
import {
  IndexManager,
  IndexError,
  VersionIndexError,
  rebuildBaseline as rebuildStoredBaseline,
  type VersionChunkEntry,
  type VersionIndex,
} from "../src/indexing/index-manager.js";
import {
  emptySpecState,
  readStoredGraph,
  syncSpecgraph,
} from "../src/specgraph/graph-model.js";
import {
  querySpecRelations,
  readMutationSnapshot,
  readSpecSnapshot,
} from "../src/specgraph/snapshot.js";
import { proposeSpecChange } from "../src/specgraph/model.js";
import { applyLayerDecision, confirmLayer, reviewLayer } from "../src/new-model/model-manager.js";
import { validateSpec } from "../src/new-model/validator.js";
import { openVersion } from "../src/versioning/version-manager.js";
import { searchSpecContent } from "../src/search/keyword-search.js";
import { summarizeSpecs } from "../src/search/baseline-summary.js";
import { ordinaryProjectRoot } from "./fixtures/lifecycle.js";

let tmpDirs: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-indexing-"));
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

/** 在 base 下搭建 project-docs 骨架（docs/{prd,fsd,tdd} + .meta/versions），返回 IndexManager 与骨架路径。 */
function setup(base: string): {
  im: IndexManager;
  docsRoot: string;
  metaRoot: string;
} {
  const root = path.join(base, "project-docs");
  const docsRoot = path.join(root, "docs");
  const metaRoot = path.join(root, ".meta");
  for (const layer of ["prd", "fsd", "tdd"]) {
    fs.mkdirSync(path.join(docsRoot, layer), { recursive: true });
  }
  fs.mkdirSync(path.join(metaRoot, "versions"), { recursive: true });
  const im = new IndexManager(resolveProjectRoot(base));
  return { im, docsRoot, metaRoot };
}

// ---------------------------------------------------------------------------
// fixture：三份文档，覆盖 prd/fsd/tdd 三层，共 4 个 chunk；均无 @summary 注释
// ---------------------------------------------------------------------------

const ALPHA_MD = `# Alpha 文档

<!-- @id:[PRD]-alpha -->
## Alpha 需求
alpha 正文第一行，非空且不是任何摘要。

<!-- @id:[PRD]-beta -->
## Beta 需求
beta 正文。
`;

const GAMMA_MD = `# Gamma 文档

<!-- @id:[FSD]-gamma -->
## Gamma 分解
gamma 正文。
`;

const DELTA_MD = `# Delta 文档

<!-- @id:[TDD]-delta -->
## Delta 设计
delta 正文。
`;

/** 写入含若干 chunk 的 prd/fsd/tdd 文件。 */
function writeDocs(docsRoot: string): void {
  fs.writeFileSync(path.join(docsRoot, "prd", "alpha.md"), ALPHA_MD, "utf8");
  fs.writeFileSync(path.join(docsRoot, "fsd", "gamma.md"), GAMMA_MD, "utf8");
  fs.writeFileSync(path.join(docsRoot, "tdd", "delta.md"), DELTA_MD, "utf8");
}

/** 取某 chunk 的正文区间（用于人工在文档里插 @summary 注释）。 */
const BETA_BLOCK = `<!-- @id:[PRD]-beta -->
## Beta 需求
beta 正文。`;

/** 把 alpha.md 里 beta chunk 的正文替换为给定块，返回写回的完整文本。 */
function alphaWithBetaBlock(block: string): string {
  return ALPHA_MD.replace(BETA_BLOCK, block);
}

/** 读基线索引文件为裸对象（用于人工注入既有摘要）。 */
function readBaselineModel(metaRoot: string): {
  chunks: { id: string; summary: string | null }[];
} {
  const text = fs.readFileSync(path.join(metaRoot, "chunks-index.yaml"), "utf8");
  return parseYaml(text) as { chunks: { id: string; summary: string | null }[] };
}

/** 把基线索引里某 id 的摘要改写为给定值（含 null），写回磁盘。 */
function patchBaselineSummary(
  metaRoot: string,
  chunkId: string,
  summary: string | null,
): void {
  const p = path.join(metaRoot, "chunks-index.yaml");
  const model = readBaselineModel(metaRoot);
  const entry = model.chunks.find((c) => c.id === chunkId);
  if (entry === undefined) {
    throw new Error(`基线索引缺少 chunk: ${chunkId}`);
  }
  entry.summary = summary;
  fs.writeFileSync(p, JSON.stringify(model, null, 2), "utf8");
}

/** 构造版本记录（默认字段齐备，可覆写任意字段）。 */
function versionEntry(
  overrides: Partial<VersionChunkEntry> & { id: string },
): VersionChunkEntry {
  return {
    file: "prd/alpha",
    heading: "Alpha 需求",
    level: 2,
    action: "modify",
    state: "working",
    commit_id: null,
    overrides: null,
    amends: null,
    insert_after: null,
    base_hash: null,
    source_req: null,
    discussion_usage: null,
    summary: null,
    metadata: {},
    ...overrides,
  };
}

/** 构造版本索引；stats 故意填错以验证 save 时自动重算。 */
function makeVersionIndex(): VersionIndex {
  return {
    version: 1,
    scope: "version",
    version_name: "v9.9",
    based_on_hash: null,
    status: "developing",
    chunks: [
      // 同 id 三条：working、staged、committed——当前条目应取 committed 中 commit_id 最大者
      versionEntry({
        id: "[PRD]-alpha",
        action: "add",
        state: "working",
        heading: "Alpha 需求 v1",
        summary: "首次写入",
      }),
      versionEntry({
        id: "[PRD]-alpha",
        state: "staged",
        heading: "Alpha 需求 v2",
        summary: "二次写入",
      }),
      versionEntry({
        id: "[PRD]-alpha",
        state: "committed",
        commit_id: "c2",
        heading: "Alpha 需求 v3",
        summary: "三次写入",
      }),
      versionEntry({
        id: "[PRD]-alpha",
        state: "committed",
        commit_id: "c10",
        heading: "Alpha 需求 v4",
        summary: "四次写入",
      }),
      versionEntry({
        id: "[FSD]-gamma",
        file: "fsd/gamma",
        heading: "Gamma 分解",
        state: "committed",
        commit_id: "c1",
        summary: "gamma 修改",
      }),
      versionEntry({
        id: "[TDD]-delta",
        file: null,
        heading: null,
        level: null,
        action: "delete",
        state: "working",
      }),
    ],
    commits: [],
    stats: {
      total_chunks: 99,
      by_action: { add: 99, modify: 99 },
      by_state: { working: 99, staged: 99, committed: 99 },
      tasks_summary: {},
    },
  };
}

// ---------------------------------------------------------------------------

describe("rebuildBaseline", () => {
  it("全部 chunk 入索引且 id/file/heading/level/summary/metadata 字段齐备、无 hash（:TEST 第 1 条）", () => {
    const { im, docsRoot, metaRoot } = setup(mkTmp());
    writeDocs(path.join(path.dirname(metaRoot), "docs"));

    const index = im.rebuildBaseline();

    // 四个 chunk 全部入索引，按 id 排序
    expect(index.chunks.map((r) => r.id)).toEqual([
      "[FSD]-gamma",
      "[PRD]-alpha",
      "[PRD]-beta",
      "[TDD]-delta",
    ]);

    const alpha = index.chunks.find((r) => r.id === "[PRD]-alpha");
    expect(alpha).toBeDefined();
    // 字段齐备且取值正确
    expect(Object.keys(alpha ?? {}).sort()).toEqual([
      "file",
      "heading",
      "id",
      "level",
      "metadata",
      "summary",
    ]);
    expect(alpha?.file).toBe("prd/alpha");
    expect(alpha?.heading).toBe("Alpha 需求");
    expect(alpha?.level).toBe(2);
    expect(alpha?.metadata).toEqual({});
    // 索引不存内容哈希
    expect(alpha).not.toHaveProperty("hash");

    // file 字段为去 .md 的 posix 相对路径（经 toPosixRel 归一断言）
    const gamma = index.chunks.find((r) => r.id === "[FSD]-gamma");
    expect(toPosixRel(docsRoot, path.resolve(docsRoot, gamma?.file ?? ""))).toBe("fsd/gamma");
    const delta = index.chunks.find((r) => r.id === "[TDD]-delta");
    expect(delta?.level).toBe(2);
    expect(delta?.heading).toBe("Delta 设计");

    // baseline 索引不含统计字段（统计只属版本索引）
    expect(index).not.toHaveProperty("stats");

    // 索引已原子落盘
    expect(fs.existsSync(path.join(metaRoot, "chunks-index.yaml"))).toBe(true);
  });

  it("重复重建结果一致（幂等）", () => {
    const { im, docsRoot } = setup(mkTmp());
    writeDocs(docsRoot);

    const first = im.rebuildBaseline();
    const second = im.rebuildBaseline();

    expect(second.chunks).toEqual(first.chunks);
    expect(second.version).toEqual(first.version);
    expect(second.scope).toEqual(first.scope);
    // updated 字段是有效的 ISO 时间戳
    expect(second.updated).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("docs/ 下三层目录外的 markdown 不参与基线（只扫 prd/fsd/tdd）", () => {
    const { im, docsRoot } = setup(mkTmp());
    writeDocs(docsRoot);
    fs.writeFileSync(
      path.join(docsRoot, "loose.md"),
      "<!-- @id:[PRD]-loose -->\n## Loose\n正文。\n",
      "utf8",
    );

    const index = im.rebuildBaseline();
    expect(index.chunks.map((r) => r.id)).not.toContain("[PRD]-loose");
  });
});

describe("摘要沿用", () => {
  it("无 @summary 而旧索引该 id 有摘要 → 沿用旧值（既不清空也不派生首行）", () => {
    const { im, docsRoot, metaRoot } = setup(mkTmp());
    writeDocs(docsRoot);
    im.rebuildBaseline();
    // 解析所得摘要为 null（文档无 @summary 注释），先手工把该 id 的摘要改为人工值
    expect(readBaselineModel(metaRoot).chunks.find((c) => c.id === "[PRD]-alpha")?.summary).toBeNull();
    patchBaselineSummary(metaRoot, "[PRD]-alpha", "人工摘要");

    const rebuilt = im.rebuildBaseline();

    // 沿用而非清空，也未被首行/标题覆盖
    expect(rebuilt.chunks.find((r) => r.id === "[PRD]-alpha")?.summary).toBe("人工摘要");
    expect(readBaselineModel(metaRoot).chunks.find((c) => c.id === "[PRD]-alpha")?.summary).toBe(
      "人工摘要",
    );
  });

  it("文档 chunk 带 @summary → 用解析值覆盖旧值", () => {
    const { im, docsRoot, metaRoot } = setup(mkTmp());
    writeDocs(docsRoot);
    im.rebuildBaseline();
    patchBaselineSummary(metaRoot, "[PRD]-beta", "旧摘要");

    // 给 beta chunk 加 @summary 元注释后重建
    fs.writeFileSync(
      path.join(docsRoot, "prd", "alpha.md"),
      alphaWithBetaBlock(
        `<!-- @id:[PRD]-beta -->
<!-- @summary: 新摘要 -->
## Beta 需求
beta 正文。`,
      ),
      "utf8",
    );

    const rebuilt = im.rebuildBaseline();

    expect(rebuilt.chunks.find((r) => r.id === "[PRD]-beta")?.summary).toBe("新摘要");
    // 未受影响的 chunk 摘要仍沿用
    expect(rebuilt.chunks.find((r) => r.id === "[PRD]-alpha")?.summary).toBeNull();
  });

  it("旧索引该 id 摘要为 null → 重建后仍为 null（绝不派生首行）", () => {
    const { im, docsRoot, metaRoot } = setup(mkTmp());
    writeDocs(docsRoot);
    im.rebuildBaseline();
    // 该 chunk 无 @summary 注释、正文首行非空——若实现派生首行，此处必非 null
    patchBaselineSummary(metaRoot, "[PRD]-alpha", null);

    const rebuilt = im.rebuildBaseline();

    const alpha = rebuilt.chunks.find((r) => r.id === "[PRD]-alpha");
    expect(alpha?.summary).toBeNull();
    expect(alpha?.summary).not.toBe("## Alpha 需求");
    expect(alpha?.summary).not.toBe("Alpha 需求");
  });

  it("旧索引不存在（首次重建）→ 无 @summary 的 chunk 摘要为 null", () => {
    const { im, docsRoot, metaRoot } = setup(mkTmp());
    writeDocs(docsRoot);
    expect(fs.existsSync(path.join(metaRoot, "chunks-index.yaml"))).toBe(false);

    const index = im.rebuildBaseline();

    for (const entry of index.chunks) {
      expect(entry.summary).toBeNull();
    }
  });
});

describe("saveVersionIndex+stats", () => {
  it("save 时 stats 的 total_chunks/by_action/by_state 自动重算并与实际 chunks 一致（:TEST 第 2 条）", () => {
    const { im } = setup(mkTmp());
    const index = makeVersionIndex();

    im.saveVersionIndex(index);

    const loaded = im.loadVersionIndex("v9.9");

    // 传入的错误 stats 被覆盖重算
    expect(loaded.stats).toEqual({
      total_chunks: 6,
      by_state: { working: 2, staged: 1, committed: 3 },
      by_action: { add: 1, modify: 4, delete: 1 },
      tasks_summary: {},
    });
    // stats 三键与实际 chunks 一致
    expect(loaded.stats.total_chunks).toBe(loaded.chunks.length);
    expect(loaded.stats.by_state["working"] ?? 0).toBe(
      loaded.chunks.filter((r) => r.state === "working").length,
    );
    expect(loaded.stats.by_state["staged"] ?? 0).toBe(
      loaded.chunks.filter((r) => r.state === "staged").length,
    );
    expect(loaded.stats.by_state["committed"] ?? 0).toBe(
      loaded.chunks.filter((r) => r.state === "committed").length,
    );
    expect(loaded.stats.by_action["add"] ?? 0).toBe(
      loaded.chunks.filter((r) => r.action === "add").length,
    );
    expect(loaded.stats.by_action["modify"] ?? 0).toBe(
      loaded.chunks.filter((r) => r.action === "modify").length,
    );
    expect(loaded.stats.by_action["delete"] ?? 0).toBe(
      loaded.chunks.filter((r) => r.action === "delete").length,
    );
    // chunks 内容原样保留
    expect(loaded.chunks).toEqual(index.chunks);
  });

  it("写已合入版本（status=merged）的索引 → INDEX_READONLY 且文件字节不变", () => {
    const { im, metaRoot } = setup(mkTmp());
    // 手工写入 merged 版本索引
    const mergedPath = path.join(metaRoot, "chunks-index-v1.0.yaml");
    const mergedYaml = [
      "version: 1",
      "scope: version",
      "version_name: v1.0",
      "based_on_hash: null",
      "status: merged",
      "chunks:",
      "- id: '[PRD]-alpha'",
      "  file: prd/alpha",
      "  heading: Alpha 需求",
      "  level: 2",
      "  action: modify",
      "  state: committed",
      "  commit_id: c1",
      "  overrides: null",
      "  amends: null",
      "  insert_after: null",
      "  base_hash: null",
      "  source_req: null",
      "  discussion_usage: null",
      "  summary: null",
      "  metadata: {}",
      "commits: []",
      "stats:",
      "  total_chunks: 1",
      "  by_action:",
      "    modify: 1",
      "  by_state:",
      "    committed: 1",
      "  tasks_summary: {}",
      "",
    ].join("\n");
    fs.writeFileSync(mergedPath, mergedYaml, "utf8");
    const before = fs.readFileSync(mergedPath);

    const attempt: VersionIndex = {
      ...makeVersionIndex(),
      version_name: "v1.0",
      status: "merged",
    };
    let caught: unknown = null;
    try {
      im.saveVersionIndex(attempt);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(IndexError);
    expect((caught as IndexError).code).toBe("INDEX_READONLY");
    // 零写入：文件字节完全未变
    expect(fs.readFileSync(mergedPath).equals(before)).toBe(true);
    expect(fs.readFileSync(mergedPath, "utf8")).toBe(mergedYaml);
  });

  it("开放版本（developing）可写；二次 save 仍重算 stats（不被上一轮 stats 污染）", () => {
    const { im } = setup(mkTmp());
    const first = makeVersionIndex();
    im.saveVersionIndex(first);

    const second: VersionIndex = {
      ...makeVersionIndex(),
      chunks: [versionEntry({ id: "[PRD]-alpha", state: "staged" })],
    };
    im.saveVersionIndex(second);

    const loaded = im.loadVersionIndex("v9.9");
    expect(loaded.stats).toEqual({
      total_chunks: 1,
      by_action: { modify: 1 },
      by_state: { staged: 1 },
      tasks_summary: {},
    });
  });
});

describe("query", () => {
  it("查询存在的 chunk 返回条目；不存在返回 null（:TEST 第 3 条）", () => {
    const { im, metaRoot } = setup(mkTmp());
    writeDocs(path.join(path.dirname(metaRoot), "docs"));
    im.rebuildBaseline();

    const hit = im.queryBaseline("[TDD]-delta");
    expect(hit).not.toBeNull();
    expect(hit?.id).toBe("[TDD]-delta");
    expect(hit?.file).toBe("tdd/delta");
    expect(hit?.heading).toBe("Delta 设计");

    expect(im.queryBaseline("[PRD]-ghost")).toBeNull();
  });

  it("queryVersion 存在返回条目；不存在返回 null", () => {
    const { im } = setup(mkTmp());
    im.saveVersionIndex(makeVersionIndex());

    const hit = im.queryVersion("v9.9", "[FSD]-gamma");
    expect(hit).not.toBeNull();
    expect(hit?.id).toBe("[FSD]-gamma");

    expect(im.queryVersion("v9.9", "[TDD]-ghost")).toBeNull();
  });

  it("同 chunk 多条版本记录：allVersionRecords 按序返回，queryVersion 取最新（:TEST 第 3 条）", () => {
    const { im } = setup(mkTmp());
    im.saveVersionIndex(makeVersionIndex());

    const all = im.allVersionRecords("v9.9", "[PRD]-alpha");
    expect(all).toHaveLength(4);
    // 按写入序
    expect(all.map((r) => r.heading)).toEqual([
      "Alpha 需求 v1",
      "Alpha 需求 v2",
      "Alpha 需求 v3",
      "Alpha 需求 v4",
    ]);
    expect(all.map((r) => r.state)).toEqual([
      "working",
      "staged",
      "committed",
      "committed",
    ]);

    // 当前条目：committed 中 commit_id 数值最大者（c10 > c2，非字典序），
    // 优先于 staged 与 working
    const current = im.queryVersion("v9.9", "[PRD]-alpha");
    expect(current?.heading).toBe("Alpha 需求 v4");
    expect(current?.commit_id).toBe("c10");
    expect(current?.state).toBe("committed");

    // 无同名记录返回空数组
    expect(im.allVersionRecords("v9.9", "[PRD]-beta")).toEqual([]);
  });

  it("同 id 多条但无 committed：staged 优先于 working", () => {
    const { im } = setup(mkTmp());
    im.saveVersionIndex({
      ...makeVersionIndex(),
      chunks: [
        versionEntry({ id: "[PRD]-alpha", state: "working", heading: "working 条" }),
        versionEntry({ id: "[PRD]-alpha", state: "staged", heading: "staged 条" }),
      ],
    });

    expect(im.queryVersion("v9.9", "[PRD]-alpha")?.heading).toBe("staged 条");
  });
});

describe("listVersions", () => {
  it("按数值 (major, minor) 排序：v2.10 在 v2.9 之后，非字典序（:TEST 第 4 条）", () => {
    const { im, metaRoot } = setup(mkTmp());
    const versionsDir = path.join(metaRoot, "versions");
    for (const v of ["v2.10", "v1.0", "v2.9", "v10.1"]) {
      fs.writeFileSync(path.join(versionsDir, `${v}.yaml`), "version: x\n");
    }
    // 非 v*.yaml 文件不参与枚举
    fs.writeFileSync(path.join(versionsDir, "notes.txt"), "x");
    fs.writeFileSync(path.join(versionsDir, "other.yaml"), "x");

    expect(im.listVersions()).toEqual(["v1.0", "v2.9", "v2.10", "v10.1"]);
  });

  it("空目录与目录缺失均返回空数组", () => {
    const { im, metaRoot } = setup(mkTmp());
    expect(im.listVersions()).toEqual([]);

    fs.rmSync(path.join(metaRoot, "versions"), { recursive: true });
    expect(im.listVersions()).toEqual([]);
  });
});

describe("错误边界", () => {
  it("baseline 索引文件缺失 → 返回空索引（chunks: []），查询返回 null", () => {
    const { im } = setup(mkTmp());
    const index = im.loadBaseline();
    expect(index.chunks).toEqual([]);
    expect(index.scope).toBe("global");
    // 空索引上查询返回 null
    expect(im.queryBaseline("[PRD]-alpha")).toBeNull();
  });

  it("版本索引文件缺失 → VersionIndexError(VERSION_NOT_FOUND)", () => {
    const { im } = setup(mkTmp());
    try {
      im.loadVersionIndex("v0.0");
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(VersionIndexError);
      expect((err as VersionIndexError).code).toBe("VERSION_NOT_FOUND");
    }
    // 查询与列举缺失版本同样抛 VERSION_NOT_FOUND（而非返回 null）
    expect(() => im.queryVersion("v0.0", "[PRD]-alpha")).toThrowError(
      VersionIndexError,
    );
    expect(() => im.allVersionRecords("v0.0", "[PRD]-alpha")).toThrowError(
      VersionIndexError,
    );
  });

  it("索引文件损坏 → IndexError(INDEX_UNREADABLE)，fail closed", () => {
    const { im, metaRoot } = setup(mkTmp());

    // baseline：非法 YAML
    const baselinePath = path.join(metaRoot, "chunks-index.yaml");
    fs.writeFileSync(baselinePath, "ok: 1\nbad: [unclosed\n", "utf8");
    try {
      im.loadBaseline();
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(IndexError);
      expect((err as IndexError).code).toBe("INDEX_UNREADABLE");
    }
    fs.rmSync(baselinePath);

    // 版本索引：合法 YAML 但 schema 不符（fail closed，不放行）
    const versionPath = path.join(metaRoot, "chunks-index-v1.0.yaml");
    fs.writeFileSync(versionPath, "version: v1.0\nrecords: not-a-list\n", "utf8");
    try {
      im.loadVersionIndex("v1.0");
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(IndexError);
      expect((err as IndexError).code).toBe("INDEX_UNREADABLE");
    }

    // 损坏的 merged 版本索引：save 拒绝读取而非照写，零写入
    const mergedPath = path.join(metaRoot, "chunks-index-v2.0.yaml");
    fs.writeFileSync(mergedPath, "status: [unclosed\n", "utf8");
    const before = fs.readFileSync(mergedPath);
    expect(() =>
      im.saveVersionIndex({ ...makeVersionIndex(), version_name: "v2.0" }),
    ).toThrowError(IndexError);
    expect(fs.readFileSync(mergedPath).equals(before)).toBe(true);
  });

  it("baseline 索引损坏时重建 fail closed（不静默丢历史摘要）", () => {
    const { im, docsRoot, metaRoot } = setup(mkTmp());
    writeDocs(docsRoot);
    fs.writeFileSync(path.join(metaRoot, "chunks-index.yaml"), "bad: [unclosed\n", "utf8");

    let caught: unknown = null;
    try {
      im.rebuildBaseline();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(IndexError);
    expect((caught as IndexError).code).toBe("INDEX_UNREADABLE");
  });
});

// ---------------------------------------------------------------------------
// 固定项目及显式指定的真实历史语料
// ---------------------------------------------------------------------------

const CORPUS_BASELINE_INDEX = ".meta/chunks-index.yaml";
const CORPUS_LAYERS = ["prd", "fsd", "tdd"] as const;

function ordinaryCorpusProjectDocs(): string {
  return path.join(ordinaryProjectRoot(), "project-docs");
}

function configuredCorpusProjectDocs(): string[] {
  const entries = (process.env["AIT_CORPUS_DIRS"] ?? "").split(";").map((item) => item.trim()).filter(Boolean);
  return [...new Set(entries.map((item) => {
    const absolute = path.resolve(item);
    return path.basename(absolute) === ".meta" ? path.dirname(absolute) : absolute;
  }))];
}

function corpusFileList(directory: string, prefix: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith(".yaml"))
    .map(({ name }) => name);
}

function corpusVersions(src: string, index: IndexManager): string[] {
  const meta = path.join(src, ".meta");
  const versions = corpusFileList(path.join(meta, "versions"), "v").map((name) => name.slice(0, -5));
  const indexes = corpusFileList(meta, "chunks-index-v").map((name) => name.slice("chunks-index-".length, -5));
  expect(versions.length, src).toBeGreaterThan(0);
  expect(indexes.sort(), src).toEqual([...versions].sort());
  for (const version of versions) expect(version, src).toMatch(/^v\d+\.\d+$/);
  const numbers = (version: string) => {
    const [major, minor] = version.slice(1).split(".").map(Number);
    return [major!, minor!] as const;
  };
  versions.sort((left, right) => {
    const [leftMajor, leftMinor] = numbers(left);
    const [rightMajor, rightMinor] = numbers(right);
    return leftMajor - rightMajor || leftMinor - rightMinor;
  });
  expect(index.listVersions(), src).toEqual(versions);
  return versions;
}

/** Keep the baseline sources and the exact history covered by the immutability assertions. */
function copyRebuildCorpus(
  src: string,
  base: string,
  documents: ReadonlyMap<string, string>,
  history: ReadonlyMap<string, string>,
): string {
  const dst = path.join(base, "project-docs");
  const files = [CORPUS_BASELINE_INDEX, ...history.keys()];
  for (const file of documents.keys()) files.push("docs/" + file);
  for (const file of ["specgraph.yaml", "profile.json", "spec-retiring/baseline.json", "config.yaml", "config.local.yaml"]) {
    const relative = ".meta/" + file;
    if (fs.existsSync(path.join(src, relative))) files.push(relative);
  }
  for (const file of files) {
    const target = path.join(dst, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(src, file), target);
  }
  return dst;
}

/** 递归收集 .md 文件（用于核对 chunk 数）。 */
function listMd(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listMd(file));
    else if (entry.isFile() && entry.name.endsWith(".md")) out.push(file);
  }
  return out;
}

/** 独占一行的 @id 定界行数，代码围栏与正文内联提及不计。 */
function countIdDirectives(text: string): number {
  const wholeLineId = /^\s*<!--\s*@id:[^\s>]+?\s*-->\s*$/;
  const fence = /^\s*\x60\x60\x60/;
  let inFence = false;
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    if (fence.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && wholeLineId.test(line)) count += 1;
  }
  return count;
}

function corpusSource(src: string) {
  const cwd = path.dirname(src);
  const docsRoot = path.join(src, "docs");
  const metaRoot = path.join(src, ".meta");
  const project = { cwd, docsRoot, metaRoot };
  return { project, reader: new IndexManager({ cwd, root: src, docs: docsRoot, meta: metaRoot }) };
}

function indexedCorpusVersion(src: string, version: string, stored: unknown, readOriginal: (file: string) => Buffer) {
  const meta = parseYaml(readOriginal(".meta/versions/" + version + ".yaml").toString("utf8")) as {
    projection?: string;
    dependencies?: { based_on?: string | null };
    lifecycle?: { committedBatchIds: string[]; invalidatedBatchIds: string[] };
  };
  expect(meta.lifecycle, version).toBeDefined();
  const historyFile = ".meta/spec-history/" + version + ".json";
  const history = fs.existsSync(path.join(src, historyFile))
    ? (JSON.parse(readOriginal(historyFile).toString("utf8")) as { history: Specs.ChangeHistory }).history.batches
    : [];
  const historyIds = new Set(history.map(({ id }) => id));
  for (const id of [...(meta.lifecycle?.committedBatchIds ?? []), ...(meta.lifecycle?.invalidatedBatchIds ?? [])]) {
    expect(historyIds.has(id), version + " " + id).toBe(true);
  }
  const actions = history.flatMap(({ changes }) => changes.decisions.filter(({ action }) => action !== "keep")
    .map(({ id, action }) => ({ id, action })));
  return { stored, basedOn: meta.dependencies?.based_on ?? null, indexed: meta.projection === "indexed/1", actions };
}

function corpusEffectiveIndex(
  versions: ReadonlyMap<string, ReturnType<typeof indexedCorpusVersion>>,
  selected: string,
): Index {
  const row = versions.get(selected);
  if (row === undefined) throw new Error("Missing corpus index: " + selected);
  const raw = row.stored as Index;
  if (Array.isArray(raw.documents) && Array.isArray(raw.chunks)) return { documents: raw.documents, chunks: raw.chunks };
  const parent = row.basedOn === null ? { documents: [], chunks: [] } : corpusEffectiveIndex(versions, row.basedOn);
  return e1Data(decodeIndexedIndexDelta(row.stored, parent), "read the original index delta " + selected);
}

function baselineCorpusFiles(src: string): string[] {
  return CORPUS_LAYERS.flatMap((layer) => listMd(path.join(src, "docs", layer)));
}

const baselineFields = ({ id, file, heading, level, summary }: Pick<Specs.BaselineRecord, "id" | "file" | "heading" | "level" | "summary">) =>
  ({ id, file, heading, level, summary });

const CORPUS_OMITTED_TREES = [".ait", "node_modules", ".meta/evidence", ".meta/generation"];

describe("module_specgraph_store_indexing_tests | 固定项目与显式历史语料", () => {
  it("queries the fixed graph and TEST bindings without reading specification bodies", async () => {
    const { project } = corpusSource(ordinaryCorpusProjectDocs());
    const target = "[FSD]-greeting";
    const relation = { src: "[PRD]-greeting", dst: target, rel: "derives" };
    const { value, markdown } = await e1ObserveIndexedRead(project, async () => ({
      graph: e1Data(await readStoredGraph({ project }), "export the fixed graph").graph,
      incoming: e1Data(await querySpecRelations({ project, target, direction: "in", rels: ["derives"] }), "query the incoming edge"),
      outgoing: e1Data(await querySpecRelations({ project, target, direction: "out", rels: ["derives"] }), "filter out the incoming edge"),
    }));
    expect(markdown).toEqual([]);
    expect(value.incoming).toMatchObject({ found: true, edges: [relation] });
    expect(value.outgoing).toEqual({ found: true, edges: [], revision: value.incoming.revision });
    expect(value.graph.specs.find(({ chunk_id }) => chunk_id === "[FSD]-greeting:TEST")?.metadata.artifact_binding)
      .toEqual({ owner: "[FSD]-greeting:TEST", target: "tests/cli.test.mjs" });
  });

  const corpora = [
    { label: "fixed ordinary project", src: ordinaryCorpusProjectDocs() },
    ...configuredCorpusProjectDocs().map((src) => ({ label: src, src })),
  ];
  for (const { label, src } of corpora) {
    it("reads every version index from the original corpus: " + label, { timeout: 60_000 }, async () => {
      const { project, reader } = corpusSource(src);
      const versions = corpusVersions(src, reader);
      const originals = new Map<string, string>();
      const readOriginal = (file: string): Buffer => {
        const bytes = fs.readFileSync(path.join(src, file));
        originals.set(file, e1Sha256(bytes));
        return bytes;
      };
      const rawBase = readOriginal(CORPUS_BASELINE_INDEX).toString("utf8");
      const indexedVersions = new Map<string, ReturnType<typeof indexedCorpusVersion>>();
      if (rawBase.startsWith("{")) {
        const { documents, chunks } = JSON.parse(rawBase) as Index;
        const version = { kind: "baseline" } as const;
        const file = documents.find((row) => row.file.startsWith("prd/"))?.file;
        if (file === undefined) throw new Error("The corpus baseline has no indexed PRD: " + src);
        const original = readOriginal("docs/" + file);
        await e1ObserveSpecBytes(project, async (takeAccesses) => {
          const index = e1Data(await readMutationSnapshot({ project, version, scope: { files: [], ids: [] } }),
            "read the original indexed baseline");
          expect(index.index).toEqual({ documents, chunks });
          expect(takeAccesses()).toEqual([]);
          const scoped = e1Data(await readMutationSnapshot({ project, version, scope: { files: [file], ids: [] } }),
            "load the selected original PRD");
          expect(scoped.revision).toBe(index.revision);
          expect(scoped.documents.map(({ file, content }) => [file, content])).toEqual([[file, original.toString("utf8")]]);
          e1ExpectWholeSpecRead(takeAccesses(), "project-docs/docs/" + file, original);
        });
      } else {
        const baseline = reader.loadBaseline();
        expect(baseline.chunks.length).toBeGreaterThan(0);
        expect(reader.queryBaseline(baseline.chunks[0]!.id)).toEqual(baseline.chunks[0]);
        expect(reader.queryBaseline("[PRD]-missing-indexing-corpus-chunk")).toBeNull();
      }

      const actionRows = (rows: Pick<VersionChunkEntry, "id" | "action">[]) =>
        rows.map(({ id, action }) => ({ id, action }));
      for (const id of versions) {
        const file = ".meta/chunks-index-" + id + ".yaml";
        const bytes = readOriginal(file).toString("utf8");
        const loaded = reader.loadVersionIndex(id);
        if (!bytes.startsWith("{")) {
          const original = parseYaml(bytes) as { chunks: VersionChunkEntry[] };
          expect(Array.isArray(original.chunks), file).toBe(true);
          expect(actionRows(loaded.chunks), file).toEqual(actionRows(original.chunks));
          continue;
        }
        const stored = JSON.parse(bytes) as { schema: unknown };
        expect(stored.schema, file).toBe("ait-spec-index/1");
        const indexed = indexedCorpusVersion(src, id, stored, readOriginal);
        indexedVersions.set(id, indexed);
        expect(actionRows(loaded.chunks), file).toEqual(indexed.actions);
      }

      if (indexedVersions.size > 0) {
        const indexedIds = [...indexedVersions].filter(([, record]) => record.indexed).map(([id]) => id);
        expect(indexedIds.length, src).toBeGreaterThan(0);
        for (const id of new Set([indexedIds[0]!, indexedIds.at(-1)!])) {
          const read = await e1ObserveIndexedRead(project, () => readMutationSnapshot({
            project, version: { kind: "version", id }, scope: { files: [], ids: [] },
          }));
          expect(read.markdown, id).toEqual([]);
          expect(e1Data(read.value, "read the bound index for " + id).index).toEqual(corpusEffectiveIndex(indexedVersions, id));
        }
      }
      for (const [file, digest] of originals) {
        expect(e1FileDigest(path.join(src, file)), file).toBe(digest);
      }
    });

    it("rebuilds the complete baseline in a bounded corpus copy: " + label, { timeout: 60_000 }, async () => {
      const { project, reader } = corpusSource(src);
      const rawBase = fs.readFileSync(path.join(src, CORPUS_BASELINE_INDEX));
      const text = rawBase.toString("utf8");
      const indexed = text.startsWith("{");
      const originalDocs = new Map<string, string>();
      const files = baselineCorpusFiles(src);
      expect(files.length, src).toBeGreaterThan(0);
      const history = e1LegacyHistoryDigests(src);
      for (const id of corpusVersions(src, reader)) {
        expect(history.has(".meta/versions/" + id + ".yaml"), id).toBe(true);
        expect(history.has(".meta/chunks-index-" + id + ".yaml"), id).toBe(true);
      }
      const originalIndex = indexed ? (JSON.parse(text) as Index) : undefined;
      const legacy = indexed ? undefined : reader.loadBaseline();
      const expectedLevels = new Map<string, number>();
      let count = 0;
      for (const file of files) {
        const relative = toPosixRel(project.docsRoot, file);
        const bytes = fs.readFileSync(file);
        originalDocs.set(relative, e1Sha256(bytes));
        const content = bytes.toString("utf8");
        count += countIdDirectives(content);
        if (originalIndex !== undefined) {
          for (const chunk of parseText(content, relative).chunks) {
            expectedLevels.set(chunk.id, chunk.level || 1);
          }
        }
      }
      const before = (originalIndex === undefined ? legacy!.chunks.map(baselineFields) : originalIndex.chunks.map((row) => ({
        id: row.id, file: row.file.slice(0, -3), heading: row.title, level: expectedLevels.get(row.id), summary: row.summary,
      }))).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
      expect(before, src).toHaveLength(count);
      expect(before.length, src).toBeGreaterThan(0);
      for (const row of before) expect(originalDocs.has(row.file + ".md"), row.file).toBe(true);
      for (const row of originalIndex?.documents ?? []) expect(originalDocs.get(row.file), row.file).toBe(row.sha256);

      const root = copyRebuildCorpus(src, mkTmp(), originalDocs, history);
      const copy = corpusSource(root);
      expect(e1LegacyHistoryDigests(root)).toEqual(history);
      expect(e1TreeDigests(copy.project.docsRoot)).toEqual(originalDocs);
      expect(fs.readFileSync(path.join(root, CORPUS_BASELINE_INDEX))).toEqual(rawBase);
      for (const excluded of CORPUS_OMITTED_TREES) expect(fs.existsSync(path.join(root, excluded)), excluded).toBe(false);
      const rebuilt = indexed
        ? e1Data(await rebuildStoredBaseline({ project: copy.project }), "rebuild the indexed corpus baseline").index
        : copy.reader.rebuildBaseline();
      expect(rebuilt.chunks.map(baselineFields)).toEqual(before);
      if (indexed) {
        expect(fs.readFileSync(path.join(root, CORPUS_BASELINE_INDEX))).toEqual(rawBase);
      } else {
        expect(copy.reader.loadBaseline().chunks.map(baselineFields)).toEqual(before);
        expect(copy.reader.queryBaseline(before[0]!.id)).toEqual(rebuilt.chunks[0]);
        expect(copy.reader.queryBaseline("[PRD]-missing-indexing-corpus-chunk")).toBeNull();
      }
      expect(e1LegacyHistoryDigests(root)).toEqual(history);
      expect(e1TreeDigests(copy.project.docsRoot)).toEqual(originalDocs);
      for (const [file, digest] of originalDocs) {
        expect(e1FileDigest(path.join(project.docsRoot, file)), file).toBe(digest);
      }
      expect(fs.readFileSync(path.join(src, CORPUS_BASELINE_INDEX))).toEqual(rawBase);
      expect(e1LegacyHistoryDigests(src)).toEqual(history);
    });
  }

  it("retains the complete rebuild inputs with large unrelated trees present", () => {
    const { im, docsRoot, metaRoot } = setup(mkTmp());
    writeDocs(docsRoot);
    im.rebuildBaseline();
    im.saveVersionIndex(makeVersionIndex());
    fs.writeFileSync(path.join(metaRoot, "versions", "v9.9.yaml"), "version: v9.9\n");
    fs.writeFileSync(path.join(metaRoot, "specgraph-v9.9.yaml"), "version: 1\nspecs: []\nedges: []\n");
    const src = path.dirname(docsRoot);
    const archived = path.join(src, "versions", "v9.9", "prd");
    fs.mkdirSync(archived, { recursive: true });
    fs.writeFileSync(path.join(archived, "alpha.md"), ALPHA_MD.replaceAll("\n", "\r\n"));
    for (const excluded of CORPUS_OMITTED_TREES) {
      const directory = path.join(src, excluded, "nested");
      fs.mkdirSync(directory, { recursive: true });
      for (let i = 0; i < 64; i += 1) fs.writeFileSync(path.join(directory, i + ".txt"), "x".repeat(4096));
      expect(fs.readdirSync(directory)).toHaveLength(64);
    }
    const history = e1LegacyHistoryDigests(src);
    expect(history.size).toBe(4);
    const documents = e1TreeDigests(docsRoot);
    const bounded = copyRebuildCorpus(src, mkTmp(), documents, history);
    expect(e1TreeDigests(bounded)).toEqual(new Map([
      ...[...documents].map(([file, digest]) => ["docs/" + file, digest] as const),
      [CORPUS_BASELINE_INDEX, e1FileDigest(path.join(src, CORPUS_BASELINE_INDEX))],
      ...history,
    ]));
    for (const excluded of CORPUS_OMITTED_TREES) expect(fs.existsSync(path.join(bounded, excluded)), excluded).toBe(false);

    const indexFile = path.join(src, ".meta/chunks-index-v9.9.yaml");
    const indexBytes = fs.readFileSync(indexFile);
    fs.unlinkSync(indexFile);
    expect(() => corpusVersions(src, im)).toThrow();
    expect(() => copyRebuildCorpus(src, mkTmp(), documents, history)).toThrow("chunks-index-v9.9.yaml");
    fs.writeFileSync(indexFile, indexBytes);
    fs.unlinkSync(path.join(src, "docs", "prd", "alpha.md"));
    expect(() => copyRebuildCorpus(src, mkTmp(), documents, history)).toThrow("alpha.md");
  });
});

// ---------------------------------------------------------------------------
// spec-evolution/1：真实 reader + index maintenance + graph store + finite writes
//
// 下方分组使用新 profile 的
// 显式图事实、纯 proposal 和有限文件写入。新成功基线不读取 Markdown 中的
// target_file/关系声明，也不直接改写受管元数据。
// ---------------------------------------------------------------------------

const E1_VERSION = "v0.21";
const E1_PROFILE_PATH = "project-docs/.meta/profile.json";
const E1_BASELINE_NOTE_PATH = "project-docs/docs/notes.txt";
const E1_VERSION_NOTE_PATH = `project-docs/versions/${E1_VERSION}/notes.txt`;
const E1_VERSION_UNCHUNKED_PATH = `project-docs/versions/${E1_VERSION}/tdd/notes.md`;
const e1MutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;

interface E1ProjectFixture {
  base: string;
  project: Protocol.ProjectContext;
}

function e1ProjectFixture(): E1ProjectFixture {
  const base = mkTmp();
  const docsRoot = path.join(base, "project-docs", "docs");
  const metaRoot = path.join(base, "project-docs", ".meta");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(path.join(metaRoot, "versions"), { recursive: true });
  return {
    base,
    project: { cwd: base, docsRoot, metaRoot },
  };
}

function e1Sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

function e1Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    const issues = result.details?.issues.map((issue) => issue.message).join(" | ") ?? "";
    throw new Error(`${label}: ${result.code}: ${result.error}${issues === "" ? "" : ` | ${issues}`}`);
  }
  return result.data;
}

function e1Clone<T>(value: T): T {
  return structuredClone(value);
}

function e1ProjectFile(project: Protocol.ProjectContext, projectPath: string): string {
  return path.join(project.cwd, ...projectPath.split("/"));
}

function e1WriteSet(
  project: Protocol.ProjectContext,
  changes: Foundation.Write[],
): Foundation.WriteSet {
  return { scope: { root: project.cwd }, changes };
}

async function e1CommitWriteSets(input: {
  project: Protocol.ProjectContext;
  writeSets: Foundation.WriteSet[];
  label: string;
}): Promise<Foundation.CommitResult> {
  for (const set of input.writeSets) {
    expect(set.scope.root, input.label).toBe(input.project.cwd);
  }
  const writes = e1WriteSet(input.project, input.writeSets.flatMap((set) => set.changes));
  expect(writes.changes.length, input.label).toBeGreaterThan(0);
  return e1Data(await commitWriteSet({ writeSet: writes }), input.label);
}

interface E1ChunkFact {
  id: Protocol.ChunkId;
  layer: Protocol.Layer;
  containingChunk: Protocol.ChunkId | null;
  role: Specs.Chunk["role"];
}

function e1Document(
  file: Protocol.SpecFile,
  version: Protocol.VersionRef,
  content: string,
  facts: readonly E1ChunkFact[],
): { document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } {
  const parsed = e1Data(parseSpecDocument({ file, version, content }), `parse ${file}`);
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  expect(parsed.chunks.map((chunk) => chunk.id)).toEqual(facts.map((fact) => fact.id));
  return {
    document: parsed.document,
    chunks: parsed.chunks.map((chunk) => {
      const fact = byId.get(chunk.id);
      if (fact === undefined) throw new Error(`missing graph fact for ${chunk.id}`);
      return {
        ...chunk,
        file,
        layer: fact.layer,
        containingChunk: fact.containingChunk,
        role: fact.role,
      };
    }),
  };
}

function e1Snapshot(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  projection?: Specs.Snapshot["projection"],
): Specs.Snapshot {
  const prdContent = [
    "# 产品文件头  ",
    "保留 CRLF、Unicode 与头尾原字节。",
    "",
    "<!-- @id:[PRD]-widget -->",
    "<!-- @summary: Widget 的显式摘要 -->",
    "# Widget product",
    "用户故事：开发者持续演进一份完整产品规格。",
    "1. 验收：实现、测试与模块关系均可追溯。",
    "",
  ].join("\r\n");
  const fsdContent = [
    "<!-- @id:[FSD]-widget -->",
    "## Widget module",
    "根模块定义单一实现责任和独立模块 TEST。",
    "### 对外接口",
    "",
    "<!-- @id:[FSD]-widget:engine -->",
    "## Widget engine",
    "叶职责细化到唯一实现 TDD。",
    "### 对外接口",
    "export interface WidgetEngine { run(input: string): string }",
    "",
    "<!-- @id:[FSD]-widget:TEST -->",
    "## Widget TEST",
    "验证模块正常、损坏输入与重启读取场景。",
    "### 对外接口",
    "",
  ].join("\n");
  const tddContent = [
    "TDD 文件头不会由 chunks 重拼。",
    "",
    "<!-- @id:[TDD]-widget -->",
    "## Widget implementation",
    "实现保持初始行为。",
    "",
    "<!-- @id:[TDD]-widget:TEST -->",
    "## Widget implementation TEST",
    "验证实现文件的成功、失败与重试边界。",
    "",
  ].join("\n");
  const testsContent = [
    "<!-- @id:[TDD]-widget_tests -->",
    "## Widget tests",
    "测试制品完整文件设计；关系与 target 只来自 SpecGraph。",
    "",
    "<!-- @id:[TDD]-widget_tests:TEST -->",
    "## Widget tests TEST",
    "验证测试制品可独立收集、执行与清理。",
    "",
  ].join("\n");

  const prd = e1Document("prd/[PRD]-widget.md", version, prdContent, [{
    id: "[PRD]-widget",
    layer: "prd",
    containingChunk: null,
    role: "root",
  }]);
  const fsdDoc = e1Document("fsd/[FSD]-widget.md", version, fsdContent, [
    { id: "[FSD]-widget", layer: "fsd", containingChunk: null, role: "root" },
    {
      id: "[FSD]-widget:engine",
      layer: "fsd",
      containingChunk: "[FSD]-widget",
      role: "responsibility",
    },
    {
      id: "[FSD]-widget:TEST",
      layer: "fsd",
      containingChunk: "[FSD]-widget",
      role: "test",
    },
  ]);
  const implementation = e1Document("tdd/[TDD]-widget.md", version, tddContent, [
    { id: "[TDD]-widget", layer: "tdd", containingChunk: null, role: "root" },
    {
      id: "[TDD]-widget:TEST",
      layer: "tdd",
      containingChunk: "[TDD]-widget",
      role: "test",
    },
  ]);
  const tests = e1Document("tdd/[TDD]-widget_tests.md", version, testsContent, [
    { id: "[TDD]-widget_tests", layer: "tdd", containingChunk: null, role: "root" },
    {
      id: "[TDD]-widget_tests:TEST",
      layer: "tdd",
      containingChunk: "[TDD]-widget_tests",
      role: "test",
    },
  ]);

  const chunks = [
    ...prd.chunks,
    ...fsdDoc.chunks,
    ...implementation.chunks,
    ...tests.chunks,
  ];
  const documents = [
    prd.document,
    fsdDoc.document,
    implementation.document,
    tests.document,
  ];
  const withoutRevision: Omit<Specs.Snapshot, "revision"> = {
    profile: "spec-evolution/1",
    project: e1Clone(project),
    version: e1Clone(version),
    ...(projection === undefined ? {} : { projection }),
    chunks,
    documents,
    edges: [
      { src: "[PRD]-widget", dst: "[FSD]-widget", rel: "derives" },
      { src: "[FSD]-widget:engine", dst: "[TDD]-widget", rel: "details" },
      { src: "[FSD]-widget:TEST", dst: "[TDD]-widget_tests", rel: "details" },
    ],
    artifacts: [
      { tdd: "tdd/[TDD]-widget.md", owner: "[TDD]-widget", target: "src/widget.ts" },
      {
        tdd: "tdd/[TDD]-widget_tests.md",
        owner: "[TDD]-widget_tests",
        target: "tests/widget.test.ts",
      },
    ],
    testCoverage: [
      {
        test: "[FSD]-widget:TEST",
        kind: "module",
        subjects: ["[FSD]-widget:engine"],
        testTdds: ["tdd/[TDD]-widget_tests.md"],
        childTests: [],
        unitTargets: ["[TDD]-widget:TEST"],
        requiredRuns: [{
          id: "module_widget",
          testTdd: "tdd/[TDD]-widget_tests.md",
          scenario: "[TDD]-widget_tests:TEST",
        }],
      },
      {
        test: "[TDD]-widget:TEST",
        kind: "unit",
        subjects: ["[TDD]-widget"],
        testTdds: ["tdd/[TDD]-widget_tests.md"],
        childTests: [],
        unitTargets: [],
        requiredRuns: [{
          id: "unit_widget",
          testTdd: "tdd/[TDD]-widget_tests.md",
          scenario: null,
        }],
      },
      {
        test: "[TDD]-widget_tests:TEST",
        kind: "unit",
        subjects: ["[TDD]-widget_tests"],
        testTdds: ["tdd/[TDD]-widget_tests.md"],
        childTests: [],
        unitTargets: [],
        requiredRuns: [{
          id: "quality_widget_tests",
          testTdd: "tdd/[TDD]-widget_tests.md",
          scenario: null,
        }],
      },
    ],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  };
  return {
    ...withoutRevision,
    revision: e1Data(hashSnapshot(withoutRevision), "hash complete snapshot"),
  };
}

// Old graph fixtures retain the /1 envelope even though new projects initialize /2.
function e1OriginalGraphWrites(project: Protocol.ProjectContext): Foundation.WriteSet {
  const { writes } = e1Data(emptySpecState({ project }), "prepare project layout");
  const graphPath = e1Layout({ kind: "baseline" }).graphPath;
  const bytes = e1Data(encodeIndexedGraph({
    nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
  }), "encode the original /1 graph envelope");
  return { ...writes, changes: writes.changes.map((change) =>
    change.path === graphPath && change.action === "write" ? { ...change, bytes } : change) };
}

const DIRECT_EXECUTE = "[FSD]-widget-engine:execute";
const DIRECT_REPORT = "[FSD]-widget-engine:report";
const DIRECT_EXECUTE_SYMBOL = "execute";
const DIRECT_INTERFACES: Readonly<Record<string, string>> = {
  "[FSD]-widget:engine": 'export function runWidget(input: string): { ok: true; report: string } | { ok: false; code: "EMPTY_INPUT" };',
  [DIRECT_EXECUTE]: 'export function execute(input: string): { ok: true; value: string } | { ok: false; code: "EMPTY_INPUT" };',
  [DIRECT_REPORT]: 'export function formatReport(input: string): { ok: true; report: string } | { ok: false; code: "EMPTY_INPUT" };',
};

const DIRECT_EXECUTE_USE: Specs.Snapshot["dependencyUses"][number] = {
  consumer: DIRECT_REPORT,
  provider: DIRECT_EXECUTE,
  boundaryConsumer: DIRECT_REPORT,
  boundaryProvider: DIRECT_EXECUTE,
  symbols: [DIRECT_EXECUTE_SYMBOL],
};

const DIRECT_GRAPH_EDGES: Specs.Edge[] = [
  { src: "[PRD]-widget", dst: "[FSD]-widget", rel: "derives" },
  { src: "[FSD]-widget:engine", dst: "[FSD]-widget-engine", rel: "decomposes" },
  { src: DIRECT_REPORT, dst: DIRECT_EXECUTE, rel: "depends_on" },
  { src: "[FSD]-widget-engine:execute", dst: "[TDD]-widget", rel: "details" },
  { src: "[FSD]-widget-engine:report", dst: "[TDD]-report", rel: "details" },
];

const DIRECT_GRAPH_BINDINGS: Specs.ArtifactBinding[] = [
  { owner: "[FSD]-widget:TEST", target: "tests/widget.test.ts" },
  { owner: "[FSD]-widget-engine:TEST", target: "tests/engine.test.ts" },
  { owner: "[TDD]-widget", target: "src/widget.ts" },
  { owner: "[TDD]-widget:TEST", target: "tests/widget.unit.test.ts" },
  { owner: "[TDD]-report", target: "src/report.ts" },
  { owner: "[TDD]-report:TEST", target: "tests/report.unit.test.ts" },
];

function e1DirectSnapshot(project: Protocol.ProjectContext, version: Protocol.VersionRef): Specs.Snapshot {
  const original = e1Snapshot(project, version, "indexed/1");
  const prdFile = "prd/[PRD]-widget.md";
  const coverage: Specs.TestCoverage[] = [
    { test: "[FSD]-widget:TEST", kind: "module", subjects: ["[FSD]-widget:engine"],
      testTdds: [], childTests: ["[FSD]-widget-engine:TEST"], unitTargets: [],
      requiredRuns: [{ id: "module_widget", scenario: null }] },
    { test: "[FSD]-widget-engine:TEST", kind: "module",
      subjects: ["[FSD]-widget-engine:execute", "[FSD]-widget-engine:report"], testTdds: [],
      childTests: [], unitTargets: ["[TDD]-report:TEST", "[TDD]-widget:TEST"],
      requiredRuns: [{ id: "module_engine", scenario: null }] },
    { test: "[TDD]-widget:TEST", kind: "unit", subjects: ["[TDD]-widget"], testTdds: [],
      childTests: [], unitTargets: [], requiredRuns: [{ id: "unit_widget", scenario: null }] },
    { test: "[TDD]-report:TEST", kind: "unit", subjects: ["[TDD]-report"], testTdds: [],
      childTests: [], unitTargets: [], requiredRuns: [{ id: "unit_report", scenario: null }] },
  ];
  const designs = [
    { root: "[FSD]-widget", layer: "fsd", responsibilities: ["engine"], acceptance: [
      'WHEN a user submits "Alpha", THEN the widget SHALL return { ok: true, report: "Widget: ALPHA" }.',
      'WHEN a user submits an empty string, THEN the widget SHALL return { ok: false, code: "EMPTY_INPUT" }.',
    ] },
    { root: "[FSD]-widget-engine", layer: "fsd", responsibilities: ["execute", "report"], acceptance: [
      'WHEN the engine formats "Alpha", THEN it SHALL consume the execute result and emit the report "Widget: ALPHA".',
      'WHEN execution rejects an empty string, THEN the engine SHALL return EMPTY_INPUT and emit zero report lines.',
    ] },
    { root: "[TDD]-widget", layer: "tdd", responsibilities: ["input"], acceptance: [
      'WHEN execute receives "Alpha", THEN it SHALL return { ok: true, value: "ALPHA" }.',
      'WHEN execute receives an empty string, THEN it SHALL return { ok: false, code: "EMPTY_INPUT" }.',
    ] },
    { root: "[TDD]-report", layer: "tdd", responsibilities: [], acceptance: [
      'WHEN execute returns a value of "ALPHA", THEN formatReport SHALL return { ok: true, report: "Widget: ALPHA" }.',
      'WHEN execute returns EMPTY_INPUT, THEN formatReport SHALL return that error without a report field.',
    ] },
  ] as const;
  const designDocuments = designs.map(({ root, layer, responsibilities, acceptance }) => {
    const facts: E1ChunkFact[] = [{ id: root, layer, containingChunk: null, role: "root" },
      ...responsibilities.map((name) => ({ id: `${root}:${name}`, layer, containingChunk: root,
        role: "responsibility" as const })),
      { id: `${root}:TEST`, layer, containingChunk: root, role: "test" }];
    const content = facts.map(({ id, role }) => {
      const target = DIRECT_GRAPH_BINDINGS.find(({ owner }) => owner === id)?.target;
      const lines = [`<!-- @id:${id} -->`, `## ${id}`, ""];
      if (role === "test") {
        lines.push("### 验收标准", "", ...acceptance.map((criterion, index) => `${index + 1}. ${criterion}`), "");
      } else if (role === "root" && layer === "fsd") {
        lines.push(`规格正文 ${id} 保留原始边界。`, "");
      } else {
        lines.push(id === DIRECT_REPORT ? "Call execute, format its value, and pass through EMPTY_INPUT."
          : "Describe the widget behavior.", "");
      }
      if (target !== undefined) lines.push("```yaml", `target_file: ${target}`, "```", "");
      if (layer === "fsd") {
        lines.push("### 对外接口", "");
        const definition = DIRECT_INTERFACES[id];
        if (definition !== undefined) lines.push(definition, "");
      }
      return lines.join("\n");
    }).join("\n");
    const originalContent = layer === "fsd"
      ? `# ${root} 原文件头\n\n${content}\n<!-- 原文件尾 -->\n`.replaceAll("\n", "\r\n")
      : content;
    return e1Document(`${layer}/${root}.md`, version, originalContent, facts);
  });
  const { revision: _originalRevision, ...body } = original;
  const semantic: Omit<Specs.Snapshot, "revision"> = {
    ...body, graphSchema: "ait-specgraph/2",
    documents: [original.documents.find(({ file }) => file === prdFile)!, ...designDocuments.map(({ document }) => document)],
    chunks: [original.chunks.find(({ id }) => id === "[PRD]-widget")!, ...designDocuments.flatMap(({ chunks }) => chunks)],
    edges: DIRECT_GRAPH_EDGES, artifacts: DIRECT_GRAPH_BINDINGS, testCoverage: coverage,
    dependencyUses: [DIRECT_EXECUTE_USE],
  };
  const projectionSource = { ...semantic, revision: e1Data(hashSnapshot(semantic), "hash interface projection source") };
  const contract = e1Data(readChunk({ snapshot: projectionSource, chunk: DIRECT_EXECUTE, projection: "public-interface" }),
    "read the execute contract from its specification");
  if (contract.state !== "present") throw new Error(`execute interface is ${contract.state}`);
  const withExports: Omit<Specs.Snapshot, "revision"> = { ...semantic, interfaceExports: [{
    boundary: DIRECT_EXECUTE, definition: DIRECT_EXECUTE, implementation: "[TDD]-widget",
    symbol: DIRECT_EXECUTE_SYMBOL, contractSha256: e1Sha256(contract.content),
  }] };
  return { ...withExports, revision: e1Data(hashSnapshot(withExports), "hash the /2 archive fixture") };
}

function e1Layout(version: Protocol.VersionRef): Specs.LayoutView {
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

function e1RehashStorage(
  withoutFingerprint: Omit<Specs.StorageSnapshot, "fingerprint">,
): Specs.StorageSnapshot {
  return {
    ...withoutFingerprint,
    fingerprint: e1Data(hashStorage(withoutFingerprint), "hash storage fixture"),
  };
}

function e1RehashMutation(
  withoutRevision: Omit<Specs.MutationSnapshot, "revision">,
): Specs.MutationSnapshot {
  return {
    ...withoutRevision,
    revision: e1Data(hashMutation(withoutRevision), "hash mutation fixture"),
  };
}

function e1EmptyWorkingPrestate(
  baseline: Specs.MutationSnapshot,
  version: Protocol.VersionRef,
  graphSchema?: Specs.Snapshot["graphSchema"],
): Specs.MutationSnapshot {
  const layout = e1Layout(version);
  const semanticWithoutRevision: Omit<Specs.Snapshot, "revision"> = {
    ...(graphSchema === undefined ? {} : { graphSchema }),
    profile: "spec-evolution/1",
    project: e1Clone(baseline.semantic.project),
    version: e1Clone(version),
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
    revision: e1Data(hashSnapshot(semanticWithoutRevision), "hash empty working semantic"),
  };
  const profile = baseline.storage.entries.find((entry) => entry.key.role === "profile");
  if (profile === undefined || profile.state !== "loaded") {
    throw new Error("initialized baseline did not capture a loaded profile");
  }
  const absent = (
    projectPath: Protocol.ProjectPath,
    role: Specs.StorageRole,
  ): Specs.StorageEntry => ({
    path: projectPath,
    key: { role, version: e1Clone(version), file: null },
    state: "absent",
  });
  const storage = e1RehashStorage({
    protocol: "spec-storage/1",
    project: e1Clone(baseline.semantic.project),
    layout: { view: layout, profilePath: E1_PROFILE_PATH },
    completeRoots: [{
      version: e1Clone(version),
      role: "document",
      root: layout.documentsRoot,
      filePaths: [],
    }],
    entries: [
      absent(layout.graphPath, "graph"),
      absent(layout.indexPath, "index"),
      ...(layout.historyPath === null ? [] : [absent(layout.historyPath, "history")]),
      absent(layout.retiringPath, "retiring"),
      e1Clone(profile),
    ],
  });
  return e1RehashMutation({
    semantic,
    storage,
    policy: e1Clone(baseline.policy),
    profileState: e1Clone(baseline.profileState),
    history: null,
  });
}

function e1SourceRef(
  snapshot: Specs.Snapshot,
  id: Protocol.ChunkId,
): Specs.ChunkSourceRef {
  const chunk = snapshot.chunks.find((candidate) => candidate.id === id);
  const document = snapshot.documents.find((candidate) => candidate.file === chunk?.file);
  const range = document?.chunks.find((candidate) => candidate.id === id);
  if (chunk === undefined || document === undefined || range === undefined) {
    throw new Error(`source fixture missing ${id}`);
  }
  return {
    file: chunk.file,
    documentSha256: document.sha256,
    range: e1Clone(range),
  };
}

function e1EmptyGraphDelta(): Specs.GraphDelta {
  return {
    nodes: { set: [], remove: [] },
    add: [],
    remove: [],
    artifactBindings: { set: [], removeOwners: [] },
    testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] },
    dependencyUses: { set: [], remove: [] },
  };
}

const E1_CONFIG_BYTES = new Uint8Array(Buffer.from(
  [
    "# exact shared config bytes",
    "generation_receipts:",
    "  enforcement: block",
    "target_file_existence:",
    "  enforcement: block",
    "derives_residue:",
    "  enforcement: block",
    "",
  ].join("\r\n"),
  "utf8",
));
const E1_BASELINE_NOTE_BYTES = new Uint8Array(Buffer.from(
  "baseline auxiliary note\r\nnot a specification\r\n",
  "utf8",
));
const E1_VERSION_NOTE_BYTES = new Uint8Array([
  0x6e, 0x6f, 0x74, 0x65, 0x73, 0x0d, 0x0a, 0x00, 0xff, 0x0a,
]);
const E1_VERSION_UNCHUNKED_BYTES = new Uint8Array(Buffer.from(
  "# Unchunked design note\r\n\r\nNo @id directive; preserve every byte.  \r\n",
  "utf8",
));

function e1VersionMetaBytes(): Uint8Array {
  const model = VersionMetaSchema.parse({
    version: E1_VERSION,
    created_at: "2026-11-07T00:00:00.000Z",
    merged_at: null,
    owner: "indexing-test",
    changes: [],
    dependencies: { based_on: null, conflicts_with: [], merge_after: [] },
    snapshot: null,
    phase: "prd-creating",
    title: "spec-evolution integration fixture",
    prd_locked: false,
    impl_locked: false,
    docs_commit: null,
    code_base: null,
    code_result: null,
    confirmed_plan: null,
    revert_anchor: null,
    historical_anchor_repairs: [],
    generation: null,
  });
  return new Uint8Array(Buffer.from(dumpModel(model), "utf8"));
}

function e1StorageBytes(
  snapshot: Specs.MutationSnapshot,
): Map<Protocol.ProjectPath, Uint8Array> {
  return new Map(snapshot.storage.entries.flatMap((entry) =>
    entry.state === "loaded" ? [[entry.path, new Uint8Array(entry.bytes)] as const] : []));
}

interface E1IntegratedFixture extends E1ProjectFixture {
  initWrites: Foundation.WriteSet;
  baseline: Specs.MutationSnapshot;
  workingBefore: Specs.MutationSnapshot;
  workingAfter: Specs.MutationSnapshot;
  semanticAfter: Specs.Snapshot;
  proposal: Specs.Proposal;
  baselineBytesBeforeWorking: Map<Protocol.ProjectPath, Uint8Array>;
  commits: Foundation.CommitResult[];
}

async function e1CreateIntegratedFixture(): Promise<E1IntegratedFixture> {
  const fixture = e1ProjectFixture();
  const version: Protocol.VersionRef = { kind: "version", id: E1_VERSION };
  const commits: Foundation.CommitResult[] = [];

  const initWrites = e1OriginalGraphWrites(fixture.project);
  commits.push(await e1CommitWriteSets({
    project: fixture.project,
    writeSets: [initWrites],
    label: "empty baseline initialization",
  }));

  const emptyBaseline = e1Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "baseline" },
  }), "read initialized empty baseline");
  const baselineSemantic = e1Snapshot(fixture.project, { kind: "baseline" });
  const materializedBaseline = e1Data(materializeSpecStorage({
    before: emptyBaseline,
    after: baselineSemantic,
    history: null,
    profileState: emptyBaseline.profileState,
  }), "materialize baseline semantic state");
  const baselineFixtureWrites = e1WriteSet(fixture.project, [
    {
      path: "project-docs/.meta/config.yaml",
      before: { state: "absent" },
      action: "write",
      bytes: E1_CONFIG_BYTES,
    },
    {
      path: E1_BASELINE_NOTE_PATH,
      before: { state: "absent" },
      action: "write",
      bytes: E1_BASELINE_NOTE_BYTES,
    },
  ]);
  commits.push(await e1CommitWriteSets({
    project: fixture.project,
    writeSets: [materializedBaseline.writes, baselineFixtureWrites],
    label: "materialize complete baseline",
  }));

  const baseline = e1Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "baseline" },
  }), "reload complete baseline");
  const baselineBytesBeforeWorking = e1StorageBytes(baseline);

  const workingPrestate = e1EmptyWorkingPrestate(baseline, version);
  const workingSemantic = e1Snapshot(fixture.project, version);
  const materializedWorking = e1Data(materializeSpecStorage({
    before: workingPrestate,
    after: workingSemantic,
    history: null,
    profileState: workingPrestate.profileState,
  }), "materialize prepared working version");
  const workingFixtureWrites = e1WriteSet(fixture.project, [
    {
      path: `project-docs/.meta/versions/${E1_VERSION}.yaml`,
      before: { state: "absent" },
      action: "write",
      bytes: e1VersionMetaBytes(),
    },
    {
      path: E1_VERSION_NOTE_PATH,
      before: { state: "absent" },
      action: "write",
      bytes: E1_VERSION_NOTE_BYTES,
    },
    {
      path: E1_VERSION_UNCHUNKED_PATH,
      before: { state: "absent" },
      action: "write",
      bytes: E1_VERSION_UNCHUNKED_BYTES,
    },
  ]);
  commits.push(await e1CommitWriteSets({
    project: fixture.project,
    writeSets: [materializedWorking.writes, workingFixtureWrites],
    label: "prepare working version storage",
  }));

  const workingBefore = e1Data(await readMutationSnapshot({
    project: fixture.project,
    version,
  }), "read prepared working version");
  const modifiedRoot = [
    "<!-- @id:[TDD]-widget -->",
    "## Widget implementation",
    "实现已由当前 proposal 更新，并保留文件头和 sibling 原字节。",
    "",
  ].join("\n");
  const proposal = e1Data(proposeSpecChange({
    before: workingBefore,
    changes: {
      decisions: [{
        id: "[TDD]-widget",
        action: "modify",
        before: e1SourceRef(workingBefore.semantic, "[TDD]-widget"),
        content: modifiedRoot,
        reason: "exercise pure proposal plus finite storage writes",
      }],
      graph: e1EmptyGraphDelta(),
    },
    validation: {
      stage: "final",
      required: ["[TDD]-widget"],
      pendingAllowed: false,
      policy: e1Clone(workingBefore.policy),
    },
  }), "propose working specification change");
  if (!proposal.report.passed) {
    throw new Error(
      `proposal validation failed: ${proposal.report.issues.map((issue) => `${issue.code}:${issue.message}`).join(" | ")}`,
    );
  }
  commits.push(await e1CommitWriteSets({
    project: fixture.project,
    writeSets: [proposal.writes],
    label: "commit working specification proposal",
  }));

  const workingAfter = e1Data(await readMutationSnapshot({
    project: fixture.project,
    version,
  }), "reload committed working mutation");
  const semanticAfter = e1Data(await readSpecSnapshot({
    project: fixture.project,
    version,
  }), "reload committed working semantic snapshot");
  return {
    ...fixture,
    initWrites,
    baseline,
    workingBefore,
    workingAfter,
    semanticAfter,
    proposal,
    baselineBytesBeforeWorking,
    commits,
  };
}

function e1FileDigest(file: string): string {
  return e1Sha256(new Uint8Array(fs.readFileSync(file)));
}

function e1TreeDigests(root: string): Map<string, string> {
  const result = new Map<string, string>();
  if (!fs.existsSync(root)) return result;
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) {
        result.set(path.relative(root, absolute).replace(/\\/g, "/"), e1FileDigest(absolute));
      }
    }
  };
  walk(root);
  return result;
}

function e1LegacyHistoryDigests(projectDocsRoot: string): Map<string, string> {
  const result = new Map<string, string>();
  const addTree = (label: string, root: string): void => {
    for (const [relative, digest] of e1TreeDigests(root)) {
      result.set(`${label}/${relative}`, digest);
    }
  };
  addTree("versions", path.join(projectDocsRoot, "versions"));
  addTree(".meta/versions", path.join(projectDocsRoot, ".meta", "versions"));
  const metaRoot = path.join(projectDocsRoot, ".meta");
  for (const prefix of ["chunks-index-v", "specgraph-v"]) {
    for (const name of corpusFileList(metaRoot, prefix)) {
      result.set(`.meta/${name}`, e1FileDigest(path.join(metaRoot, name)));
    }
  }
  return result;
}

describe("quality_indexing_tests | 独立新 profile fixture 与有限写集", () => {
  it("fixture 由 lossless parser 与显式 SpecGraph 构成，validator 实际通过且正文无 legacy 映射声明", () => {
    const fixture = e1ProjectFixture();
    const snapshot = e1Snapshot(fixture.project, { kind: "version", id: E1_VERSION });
    const policy: Specs.ValidationPolicy = {
      profile: "spec-evolution/1",
      configuredPolicy: {
        generationReceipts: "block",
        targetFileExistence: "block",
        derivesResidue: "block",
        artifactScopes: [],
      },
      strictCore: true,
      fingerprint: e1Sha256("quality-indexing-policy"),
    };
    const report = e1Data(validateSpec({
      snapshot,
      validation: {
        stage: "final",
        required: snapshot.chunks.map((chunk) => chunk.id),
        pendingAllowed: false,
        policy,
      },
    }), "validate indexing fixture");

    expect(report.passed, report.issues.map((issue) => issue.message).join(" | ")).toBe(true);
    const prd = snapshot.documents.find((document) => document.file === "prd/[PRD]-widget.md");
    expect(prd?.content).toContain("# 产品文件头  \r\n");
    expect(prd?.content.endsWith("\r\n")).toBe(true);
    expect(snapshot.documents.every((document) => !document.content.includes("target_file:"))).toBe(true);
    expect(snapshot.documents.every((document) => !document.content.includes("depends_on:"))).toBe(true);
    expect(snapshot.artifacts).toEqual([
      { tdd: "tdd/[TDD]-widget.md", owner: "[TDD]-widget", target: "src/widget.ts" },
      {
        tdd: "tdd/[TDD]-widget_tests.md",
        owner: "[TDD]-widget_tests",
        target: "tests/widget.test.ts",
      },
    ]);
    expect(snapshot.edges).toContainEqual({
      src: "[FSD]-widget:engine",
      dst: "[TDD]-widget",
      rel: "details",
    });
  });
});

async function withE1InheritedIndex(run: (input: E1ProjectFixture & {
  parent: { kind: "version"; id: string };
  version: { kind: "version"; id: string };
  historical: { kind: "version"; id: string };
}) => Promise<void>, schema: "ait-specgraph/1" | "ait-specgraph/2" = "ait-specgraph/1"): Promise<void> {
  const fixture = e1ProjectFixture();
  const { project } = fixture;
  const baseline = { kind: "baseline" } as const;
  const direct = schema === "ait-specgraph/2";
  const historical = { kind: "version", id: "v0.20" } as const;
  const parent = { kind: "version", id: "v0.22" } as const;
  // Keep the original non-monotonic case. The /2 case advances from its two tagged imports.
  const version = { kind: "version", id: direct ? "v0.23" : E1_VERSION } as const;
  const projection = "indexed/1";
  const source = (selected: Protocol.VersionRef, directFormat: boolean) => directFormat
    ? e1DirectSnapshot(project, selected) : e1Snapshot(project, selected, projection);
  const parentSnapshot = source(parent, direct);
  const initialized = e1OriginalGraphWrites(project);
  await e1CommitWriteSets({ project, writeSets: [initialized], label: "initialize the original index fixture" });
  const initial = e1Data(await readMutationSnapshot({ project, version: baseline }), "read initialized index");

  const home = path.join(fixture.base, "git-home");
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
  const previous = Object.entries(environment).map(([key, value]) => ({ key, value, original: process.env[key] }));
  try {
    for (const { key, value } of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const docsCwd = path.dirname(project.docsRoot);
    const gitIn = (cwd: string, ...args: string[]) => {
      const result = spawnSync("git", args, { cwd, encoding: "utf8" });
      expect(result.status, result.error?.message ?? result.stderr).toBe(0);
      return result.stdout.trim();
    };
    const configure = (cwd: string) => {
      gitIn(cwd, "init", "--quiet");
      gitIn(cwd, "config", "core.autocrlf", "false");
      gitIn(cwd, "config", "core.hooksPath", template);
    };
    const commit = (cwd: string, message: string, ...flags: string[]) => {
      gitIn(cwd, "-c", "user.name=AIT Fixture", "-c", "user.email=ait@example.invalid",
        "commit", "--quiet", ...flags, "-m", message);
      return gitIn(cwd, "rev-parse", "HEAD");
    };
    configure(docsCwd);
    if (direct) configure(project.cwd);

    const importArchive = async (snapshot: Specs.Snapshot, mergedAt: string, basedOn: string | null,
      codeBase: string | null): Promise<string | null> => {
      if (snapshot.version.kind !== "version") throw new Error("archive must have a version");
      const id = snapshot.version.id;
      const directFormat = snapshot.graphSchema === "ait-specgraph/2";
      const live = e1Data(await readMutationSnapshot({ project, version: baseline }), `read the baseline before ${id}`);
      const populated = e1Data(materializeSpecStorage({ before: live, after: source(baseline, directFormat),
        history: null, profileState: live.profileState }), `prepare the committed baseline for ${id}`);
      const archive = e1EmptyWorkingPrestate(initial, snapshot.version, snapshot.graphSchema);
      const stored = e1Data(materializeSpecStorage({ before: archive, after: snapshot,
        history: null, profileState: archive.profileState }), `prepare the complete archive ${id}`);
      const codeResult = direct ? commit(project.cwd, `host fixture for ${id}`, "--allow-empty") : null;
      const tag = `ait/${id}`;
      const meta = VersionMetaSchema.parse({ version: id, projection, created_at: mergedAt, merged_at: mergedAt,
        phase: "merged", dependencies: { based_on: basedOn }, code_base: codeBase, code_result: codeResult,
        revert_anchor: { docs_ref: `refs/tags/${tag}`, code_result: codeResult } });
      const metadata = e1WriteSet(project, [{ path: `project-docs/.meta/versions/${id}.yaml`, before: { state: "absent" },
        action: "write", bytes: Buffer.from(dumpModel(meta), "utf8") }]);
      await e1CommitWriteSets({ project, writeSets: [populated.writes, stored.writes, metadata],
        label: `import the original index, graph and documents for ${id}` });
      gitIn(docsCwd, "add", "--", ".");
      const docsCommit = commit(docsCwd, `document fixture for ${id}`);
      gitIn(docsCwd, "tag", tag);
      expect(gitIn(docsCwd, "rev-parse", `refs/tags/${tag}^{commit}`)).toBe(docsCommit);
      expect(e1Data(await readSpecSnapshot({ project, version: snapshot.version }), `read committed archive ${id}`).revision)
        .toBe(snapshot.revision);
      return codeResult;
    };

    const historicalCode = direct
      ? await importArchive(source(historical, false), "2026-11-06T00:00:00Z", null, null) : null;
    const parentCode = await importArchive(parentSnapshot, "2026-11-07T00:00:00Z", direct ? historical.id : null, historicalCode);
    expect(e1Data(await openVersion({ project, version: version.id }), "open an ordinary indexed child"))
      .toMatchObject({ phase: "empty", basedOn: parent.id, binding: { codeBase: parentCode } });
    await run({ ...fixture, parent, version, historical: direct ? historical : parent });
  } finally {
    for (const { key, original } of previous) {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  }
}

async function e1ObserveIndexedRead<T>(project: Protocol.ProjectContext, run: () => Promise<T>) {
  const asyncRead = vi.spyOn(e1MutableFs.promises, "readFile");
  const syncRead = vi.spyOn(e1MutableFs, "readFileSync");
  const write = vi.spyOn(e1MutableFs.promises, "writeFile");
  const rename = vi.spyOn(e1MutableFs.promises, "rename");
  try {
    const value = await run();
    const markdown = [...asyncRead.mock.calls, ...syncRead.mock.calls].flatMap(([file]) => {
      if (typeof file !== "string" || !file.endsWith(".md")) return [];
      return [toPosixRel(project.cwd, file)];
    });
    expect(write).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    return { value, markdown: [...new Set(markdown)].sort() };
  } finally {
    asyncRead.mockRestore();
    syncRead.mockRestore();
    write.mockRestore();
    rename.mockRestore();
  }
}

type E1SpecAccess = {
  file: string;
  kind: "open" | "whole";
} | {
  file: string;
  kind: "range";
  startByte: number;
  endByte: number;
};

async function e1ObserveSpecBytes(
  project: Protocol.ProjectContext,
  run: (takeAccesses: () => E1SpecAccess[]) => Promise<void>,
): Promise<void> {
  const accesses: E1SpecAccess[] = [];
  const handleSpies: Array<{ mockRestore(): void }> = [];
  const remember = (request: unknown, kind: "open" | "whole") => {
    if (typeof request !== "string" || !request.endsWith(".md")) return undefined;
    const file = toPosixRel(project.cwd, request);
    accesses.push({ file, kind });
    return file;
  };
  const asyncReadFile = e1MutableFs.promises.readFile;
  const syncReadFile = e1MutableFs.readFileSync;
  const openFile = e1MutableFs.promises.open;
  const asyncRead = vi.spyOn(e1MutableFs.promises, "readFile").mockImplementation((...args) => {
    remember(args[0], "whole");
    return asyncReadFile(...args);
  });
  const syncRead = vi.spyOn(e1MutableFs, "readFileSync").mockImplementation((...args) => {
    remember(args[0], "whole");
    return syncReadFile(...args);
  });
  const open = vi.spyOn(e1MutableFs.promises, "open").mockImplementation(async (...args) => {
    const file = remember(args[0], "open");
    const handle = await openFile(...args);
    if (file === undefined) return handle;

    const read = handle.read.bind(handle);
    const readFile = handle.readFile.bind(handle);
    let position = 0;
    handleSpies.push(vi.spyOn(handle, "read").mockImplementation(async (...readArgs) => {
      const [bufferOrOptions, offsetOrOptions, , explicitPosition] = readArgs as readonly unknown[];
      const options = ArrayBuffer.isView(bufferOrOptions) ? offsetOrOptions : bufferOrOptions;
      const fromOptions = typeof options === "object" && options !== null && "position" in options
        ? options.position : undefined;
      const requestedPosition = explicitPosition ?? fromOptions;
      const startByte = requestedPosition == null ? position : Number(requestedPosition);
      const result = await Reflect.apply(read, handle, readArgs) as Awaited<ReturnType<typeof read>>;
      const endByte = startByte + result.bytesRead;
      accesses.push({ file, kind: "range", startByte, endByte });
      if (requestedPosition == null) position = endByte;
      return result;
    }));
    handleSpies.push(vi.spyOn(handle, "readFile").mockImplementation((...readArgs) => {
      accesses.push({ file, kind: "whole" });
      return readFile(...readArgs);
    }));
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await run(() => accesses.splice(0));
  } finally {
    for (const spy of handleSpies) spy.mockRestore();
    open.mockRestore();
    syncRead.mockRestore();
    asyncRead.mockRestore();
    syncBuiltinESMExports();
  }
}

function e1ExpectWholeSpecRead(accesses: E1SpecAccess[], file: string, bytes: Buffer): void {
  expect(accesses.every((access) => access.file === file)).toBe(true);
  expect(accesses.filter((access) => access.kind === "open").length).toBeLessThanOrEqual(1);
  const bodyReads = accesses.filter((access) => access.kind !== "open");
  expect(bodyReads).toHaveLength(1);
  expect(bodyReads[0]).toEqual(bodyReads[0]?.kind === "whole"
    ? { file, kind: "whole" }
    : { file, kind: "range", startByte: 0, endByte: bytes.length });
}

describe("unit_keyword_search | fixed project snapshot", () => {
  it("reads exact hit locations from a stored version and keeps the fixed project read-only", async () => {
    const src = ordinaryCorpusProjectDocs();
    const { project } = corpusSource(src);
    const before = e1TreeDigests(src);
    const version = { kind: "version", id: "v0.1" } as const;
    const file = "tdd/[TDD]-greeting.md";
    const original = fs.readFileSync(path.join(src, "versions", version.id, file), "utf8");
    const snapshot = e1Data(await readSpecSnapshot({ project, version }), "read fixed version search inputs");
    const source = e1Data(readChunk({ snapshot, chunk: "[TDD]-greeting", projection: "full" }), "read stored TDD bytes");
    const hitText = original.split(/\r?\n/)[8]!;
    expect(hitText).toContain("When run directly");
    expect(source.content).toContain(hitText);
    expect(source.source).toMatchObject({ file, version });
    expect(e1Data(searchSpecContent({ snapshot, query: "When\\s+run directly", regexp: true, layers: ["tdd"] }), "search stored text").hits)
      .toEqual([{ source: source.source, line: 9, text: hitText }]);
    expect(e1Data(searchSpecContent({ snapshot, query: "When run directly", layers: ["prd"] }), "search outside the source layer").hits).toEqual([]);
    expect(searchSpecContent({ snapshot, query: "[", regexp: true })).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(e1TreeDigests(src)).toEqual(before);
  });
});

describe("unit_baseline_summary | fixed project snapshot", () => {
  it("keeps baseline summary attached to the selected revision and its stored source", async () => {
    const src = ordinaryCorpusProjectDocs();
    const { project } = corpusSource(src);
    const before = e1TreeDigests(src);
    const version = { kind: "baseline" } as const;
    const scope = { ids: [], files: [] };
    const snapshot = e1Data(await readSpecSnapshot({ project, version }), "read fixed baseline summary source");
    const baseline = e1Data(await readMutationSnapshot({ project, version, scope }), "read the fixed baseline revision");
    const historical = e1Data(await readMutationSnapshot({ project, version: { kind: "version", id: "v0.1" }, scope }),
      "read the separately bound version revision");
    const summary = e1Data(summarizeSpecs({ snapshot, layers: ["prd"] }), "summarize the fixed baseline PRD");
    expect(snapshot.revision).toBe(baseline.revision);
    expect(snapshot.revision).not.toBe(historical.revision);
    expect(summary).toEqual({ revision: snapshot.revision, counts: { prd: 1, fsd: 0, tdd: 0 },
      items: [{ id: "[PRD]-greeting", title: "Greeting program", summary: null }] });
    expect(e1TreeDigests(src)).toEqual(before);
  });
});

describe("module_specgraph_store_indexing_tests | 空初始化到有限写入、重载与维护", () => {
  it("keeps direct TEST ownership and actual edges across the baseline, confirmed delta and original graph", { timeout: 60_000 }, async () => {
    await withE1InheritedIndex(async ({ project, parent, version, historical }) => {
      const baseline = { kind: "baseline" } as const;
      const prd = "[PRD]-widget";
      const top = "[FSD]-widget";
      const engine = "[FSD]-widget-engine";
      const engineFile = "fsd/[FSD]-widget-engine.md";
      const moduleTest = `${engine}:TEST`;
      const prdFile = "prd/[PRD]-widget.md";
      const oldTdd = "[TDD]-widget_tests";
      const oldTddFile = "tdd/[TDD]-widget_tests.md";
      const layout = e1Layout(version);
      const workspace = path.dirname(project.docsRoot);
      const archiveGraph = e1Data(await readStoredGraph({ project, version: historical.id }), "read the original /1 export").graph;
      expect(archiveGraph.specs.find(({ chunk_id }) => chunk_id === oldTdd)).toMatchObject({
        uri: `spec:tdd:${historical.id}:${oldTdd}`, file: oldTddFile,
        metadata: { role: "root", containingChunk: null,
          artifact_binding: { tdd: oldTddFile, owner: oldTdd, target: "tests/widget.test.ts" } },
      });
      expect(archiveGraph.specs.filter(({ file }) => file === "fsd/[FSD]-widget.md")
        .map(({ chunk_id, metadata }) => [chunk_id, metadata.role, metadata.containingChunk])).toEqual([
        [top, "root", null], [`${top}:TEST`, "test", top], [`${top}:engine`, "responsibility", top],
      ]);
      expect(archiveGraph.edges).toContainEqual(expect.objectContaining({
        src: `spec:fsd:${historical.id}:${top}:TEST`, dst: `spec:tdd:${historical.id}:${oldTdd}`, rel: "details",
      }));
      expect(archiveGraph.specs.find(({ chunk_id }) => chunk_id === `${oldTdd}:TEST`)).toMatchObject({
        file: oldTddFile, metadata: { role: "test", containingChunk: oldTdd,
          test_coverage: { testTdds: [oldTddFile],
            requiredRuns: [{ id: "quality_widget_tests", testTdd: oldTddFile, scenario: null }] } },
      });

      for (const file of [layout.indexPath, layout.graphPath, `${layout.documentsRoot}/${engineFile}`]) {
        expect(fs.existsSync(e1ProjectFile(project, file)), file).toBe(false);
      }
      const selected = e1Data(await readMutationSnapshot({ project, version, scope: { ids: [prd], files: [] } }),
        "read the inherited PRD before applying a change");
      const row = selected.index.chunks.find(({ id }) => id === prd)!;
      const document = selected.documents[0]!;
      const original = Buffer.from(document.content, "utf8").subarray(row.range.startByte, row.range.endByte).toString("utf8");
      const title = "Widget product with a clarified title";
      const content = original.replace("Widget product", title);
      const request = "明确产品标题，保留已受理的模块责任和覆盖。";
      const discussion = e1Data(await reviewLayer({ project, layer: "prd", request, scope: { kind: "prd", file: prdFile } }),
        "discuss the inherited /2 PRD");
      const applied = e1Data(await applyLayerDecision({ project, layer: "prd", request, contextToken: discussion.contextToken,
        changes: { decisions: [{ id: prd, action: "modify", reason: request,
          before: { file: prdFile, documentSha256: document.sha256, range: row.range }, content }],
          graph: e1EmptyGraphDelta() } }), "apply the /2 index delta");
      expect(applied.changed).toEqual([prd]);
      expect(e1Data(await confirmLayer({ project, layer: "prd" }), "confirm the /2 PRD delta")).toMatchObject({
        version: version.id, phase: "prd-confirm", confirmedChunks: [prd],
      });
      expect(fs.existsSync(e1ProjectFile(project, layout.indexPath))).toBe(true);
      expect(fs.existsSync(e1ProjectFile(project, layout.graphPath))).toBe(false);
      expect(fs.existsSync(e1ProjectFile(project, `${layout.documentsRoot}/${engineFile}`))).toBe(false);

      const before = e1TreeDigests(workspace);
      const parentGraph = e1Data(await readStoredGraph({ project, version: parent.id }), "read the actual /2 parent").graph;
      const reads = await e1ObserveIndexedRead(project, async () => ({
        baseline: e1Data(await readStoredGraph({ project }), "read /2 baseline graph").graph,
        working: e1Data(await readStoredGraph({ project, version: version.id }), "read confirmed /2 graph").graph,
        index: e1Data(await readMutationSnapshot({ project, version, scope: { files: [], ids: [] } }),
          "read the confirmed /2 index"),
        test: e1Data(await querySpecRelations({ project, version: version.id, target: moduleTest }),
          "query the TEST node independently of its coverage"),
      }));
      expect(reads.markdown).toEqual([]);
      expect(reads.value.index.index.chunks.find(({ id }) => id === prd)).toMatchObject({
        title, file: prdFile, range: { sha256: e1Sha256(content) },
      });
      expect(reads.value.test).toMatchObject({ found: true, edges: [] });
      for (const [label, graph, expectedTitle] of [
        ["baseline", reads.value.baseline, "Widget product"],
        [version.id, reads.value.working, title],
        [parent.id, parentGraph, "Widget product"],
      ] as const) {
        const uri = (id: string) => `spec:${id.slice(1, 4).toLowerCase()}:${label}:${id}`;
        const nodes = graph.specs.filter(({ file }) => file === engineFile);
        expect(nodes.map(({ chunk_id, metadata, version: sourceVersion, uri: nodeUri }) =>
          [chunk_id, metadata.role, metadata.containingChunk, sourceVersion, nodeUri])).toEqual([
          [engine, "root", null, label, uri(engine)],
          [moduleTest, "test", engine, label, uri(moduleTest)],
          [`${engine}:execute`, "responsibility", engine, label, uri(`${engine}:execute`)],
          [`${engine}:report`, "responsibility", engine, label, uri(`${engine}:report`)],
        ]);
        expect(graph.specs.find(({ chunk_id }) => chunk_id === prd)?.title).toBe(expectedTitle);
        expect(graph.specs.some(({ file }) => file === oldTddFile)).toBe(false);
        const bindings = graph.specs.filter(({ metadata }) => metadata.artifact_binding !== undefined)
          .map(({ chunk_id, metadata }) => ({ id: chunk_id, binding: metadata.artifact_binding }));
        expect(bindings).toHaveLength(DIRECT_GRAPH_BINDINGS.length);
        expect(bindings).toEqual(expect.arrayContaining(
          DIRECT_GRAPH_BINDINGS.map((binding) => ({ id: binding.owner, binding })),
        ));
        expect(nodes.find(({ chunk_id }) => chunk_id === moduleTest)?.metadata.test_coverage).toMatchObject({
          test: moduleTest, kind: "module", subjects: [`${engine}:execute`, `${engine}:report`], testTdds: [],
          childTests: [], unitTargets: ["[TDD]-report:TEST", "[TDD]-widget:TEST"],
          requiredRuns: [{ id: "module_engine", scenario: null }],
        });
        expect(nodes.find(({ chunk_id }) => chunk_id === DIRECT_EXECUTE)?.metadata.interface_exports).toEqual([{
          boundary: DIRECT_EXECUTE, definition: DIRECT_EXECUTE, implementation: "[TDD]-widget",
          symbol: DIRECT_EXECUTE_SYMBOL, contractSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        }]);
        expect(nodes.find(({ chunk_id }) => chunk_id === DIRECT_REPORT)?.metadata.dependency_uses).toEqual([DIRECT_EXECUTE_USE]);
        expect(graph.edges).toHaveLength(DIRECT_GRAPH_EDGES.length);
        expect(graph.edges.map(({ src, dst, rel }) => ({ src, dst, rel }))).toEqual(expect.arrayContaining(
          DIRECT_GRAPH_EDGES.map(({ src, dst, rel }) => ({ src: uri(src), dst: uri(dst), rel })),
        ));
      }
      const fileReads = await e1ObserveIndexedRead(project, () => readMutationSnapshot({ project, version: baseline,
        scope: { ids: [moduleTest], files: [engineFile] } }));
      expect(fileReads.markdown).toEqual([`project-docs/docs/${engineFile}`]);
      const view = e1Data(fileReads.value, "read the complete selected module specification");
      expect(view.documents.map(({ file }) => file)).toEqual([engineFile]);
      expect(view.documents[0]?.chunks.map(({ id }) => id)).toEqual([engine, `${engine}:execute`, `${engine}:report`, moduleTest]);
      expect(view.documents[0]?.content).toBe(fs.readFileSync(e1ProjectFile(project, `project-docs/docs/${engineFile}`), "utf8"));
      const topFile = `fsd/${top}.md`;
      const topTest = `${top}:TEST`;
      const topBoundary = `${top}:engine`;
      const baselineTopPath = `${e1Layout(baseline).documentsRoot}/${topFile}`;
      const parentTopPath = `${e1Layout(parent).documentsRoot}/${topFile}`;
      const historicalTestPath = `${e1Layout(historical).documentsRoot}/${oldTddFile}`;
      const workingPrdPath = `${layout.documentsRoot}/${prdFile}`;
      const workingPrd = e1ProjectFile(project, workingPrdPath);
      const topBytes = fs.readFileSync(e1ProjectFile(project, parentTopPath));
      const historicalTestBytes = fs.readFileSync(e1ProjectFile(project, historicalTestPath));
      const workingBytes = fs.readFileSync(workingPrd);
      expect(fs.existsSync(e1ProjectFile(project, `${layout.documentsRoot}/${topFile}`))).toBe(false);
      expect(fs.existsSync(e1ProjectFile(project, `${e1Layout(baseline).documentsRoot}/${oldTddFile}`))).toBe(false);
      const rootStartByte = topBytes.indexOf(`<!-- @id:${top} -->`);
      const startByte = topBytes.indexOf(`<!-- @id:${topBoundary} -->`);
      const endByte = topBytes.indexOf(`<!-- @id:${topTest} -->`);
      expect(rootStartByte).toBeGreaterThan(0);
      expect(startByte).toBeGreaterThan(rootStartByte);
      expect(endByte).toBeGreaterThan(startByte);
      const boundaryContent = topBytes.subarray(startByte, endByte).toString("utf8");
      expect(boundaryContent).toContain(`${DIRECT_INTERFACES[topBoundary]}\r\n`);

      await e1ObserveSpecBytes(project, async (takeAccesses) => {
        const current = e1Data(await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }),
          "read the version index and graph before selecting evidence");
        expect(current.documents).toEqual([]);
        expect(takeAccesses()).toEqual([]);
        expect(current.graph.testCoverage.find(({ test }) => test === topTest)).toMatchObject({
          childTests: [moduleTest], requiredRuns: [{ id: "module_widget", scenario: null }],
        });
        expect(current.graph.testCoverage.find(({ test }) => test === moduleTest)).toMatchObject({
          requiredRuns: [{ id: "module_engine", scenario: null }],
        });
        const readSelection = (files: Protocol.SpecFile[], chunks: Protocol.ChunkId[]) => readMutationSnapshot({
          project, version, expectedMutationRevision: current.mutationRevision, selection: { files, chunks },
        });
        const section = e1Data(await readSelection([], [topBoundary, topBoundary]), "read the named boundary only");
        const sectionAccesses = takeAccesses();
        const sectionPath = sectionAccesses.find(({ kind }) => kind === "open")?.file;
        expect([baselineTopPath, parentTopPath]).toContain(sectionPath);
        expect(sectionAccesses).toEqual([
          { file: sectionPath, kind: "open" }, { file: sectionPath, kind: "range", startByte, endByte },
        ]);
        expect(section.view).toMatchObject({ version, mutationRevision: current.mutationRevision, documents: [] });
        expect(section.sections).toEqual([{
          source: { file: topFile, chunk: topBoundary, version, sha256: e1Sha256(boundaryContent) },
          originVersion: sectionPath === parentTopPath ? parent : baseline,
          originPath: sectionPath,
          range: { id: topBoundary, startByte, endByte, sha256: e1Sha256(boundaryContent) },
          content: boundaryContent,
        }]);

        const whole = e1Data(await readSelection([topFile, topFile], [topBoundary, topTest]), "read the complete original once");
        e1ExpectWholeSpecRead(takeAccesses(), section.sections[0]!.originPath, topBytes);
        expect(whole.sections).toEqual([]);
        expect(whole.view.documents.map(({ file, content, chunks }) => ({ file, content, ids: chunks.map(({ id }) => id) })))
          .toEqual([{ file: topFile, content: topBytes.toString("utf8"), ids: [top, topBoundary, topTest] }]);

        const acceptance = e1Data(await readSelection([], [top, topTest, topBoundary]), "read only the parent's acceptance evidence");
        const acceptanceAccesses = takeAccesses();
        expect(acceptanceAccesses.every(({ file }) => file === sectionPath)).toBe(true);
        const acceptanceReads = acceptanceAccesses.filter(({ kind }) => kind !== "open");
        expect(acceptanceReads).toHaveLength(3);
        expect(acceptanceReads).toEqual(expect.arrayContaining([
          { file: sectionPath, kind: "range", startByte: rootStartByte, endByte: startByte },
          { file: sectionPath, kind: "range", startByte, endByte },
          { file: sectionPath, kind: "range", startByte: endByte, endByte: topBytes.length },
        ]));
        expect(acceptance.view.documents).toEqual([]);
        expect(acceptance.sections).toHaveLength(3);
        expect(acceptance.sections).toEqual(expect.arrayContaining([
          expect.objectContaining({ source: expect.objectContaining({ chunk: top }), content: expect.stringContaining(`规格正文 ${top}`) }),
          expect.objectContaining({ source: expect.objectContaining({ chunk: topTest }), content: expect.stringContaining("SHALL return { ok: true, report:") }),
          expect.objectContaining({ source: expect.objectContaining({ chunk: topBoundary }), content: boundaryContent }),
        ]));

        const originalTest = e1Data(await readMutationSnapshot({ project, version: historical,
          selection: { files: [oldTddFile], chunks: [`${oldTdd}:TEST`] } }), "read the explicitly selected /1 archive original");
        e1ExpectWholeSpecRead(takeAccesses(), historicalTestPath, historicalTestBytes);
        expect(originalTest.sections).toEqual([]);
        expect(originalTest.view.documents).toEqual([expect.objectContaining({
          file: oldTddFile, version: historical, content: historicalTestBytes.toString("utf8"),
          chunks: [expect.objectContaining({ id: oldTdd }), expect.objectContaining({ id: `${oldTdd}:TEST` })],
        })]);

        const archivedModule = e1Data(await readMutationSnapshot({ project, version: parent,
          selection: { files: [topFile], chunks: [] } }), "read the converted /2 module's archived original");
        e1ExpectWholeSpecRead(takeAccesses(), parentTopPath, topBytes);
        expect(archivedModule.view.version).toEqual(parent);
        expect(archivedModule.view.documents.map(({ file, content }) => ({ file, content })))
          .toEqual([{ file: topFile, content: topBytes.toString("utf8") }]);

        const edited = e1Data(await readSelection([], [prd]), "read the accepted working origin");
        const editedRow = current.index.chunks.find(({ id }) => id === prd)!;
        expect(takeAccesses()).toEqual([
          { file: workingPrdPath, kind: "open" },
          { file: workingPrdPath, kind: "range", startByte: editedRow.range.startByte, endByte: editedRow.range.endByte },
        ]);
        expect(edited.sections).toEqual([{
          source: { file: prdFile, chunk: prd, version, sha256: e1Sha256(content) },
          originVersion: version, originPath: workingPrdPath, range: editedRow.range, content,
        }]);
        try {
          for (const fault of ["invalid", "missing"] as const) {
            if (fault === "invalid") fs.writeFileSync(workingPrd, workingBytes.toString("utf8").replace(title, "!".repeat(title.length)));
            else fs.unlinkSync(workingPrd);
            expect(await readSelection([], [prd])).toMatchObject({
              ok: false, code: fault === "invalid" ? "SOURCE_INVALID" : "SOURCE_MISSING",
              details: { issues: expect.arrayContaining([expect.objectContaining({ file: prdFile, chunk: prd })]) },
            });
            const faultAccesses = takeAccesses();
            expect(faultAccesses.every(({ file }) => file === workingPrdPath)).toBe(true);
            if (fault === "invalid") expect(faultAccesses.map(({ kind }) => kind)).toContain("range");
          }
        } finally {
          fs.writeFileSync(workingPrd, workingBytes);
        }
      });
      expect(e1Data(await readStoredGraph({ project, version: historical.id }), "reread the original /1 export").graph)
        .toEqual(archiveGraph);
      expect(e1TreeDigests(workspace)).toEqual(before);
    }, "ait-specgraph/2");
  });

  it("reads inherited index rows and graph edges, then the exact accepted delta and its original parent", { timeout: 60_000 }, async () => {
    await withE1InheritedIndex(async ({ base, project, parent, version }) => {
      const id = "[PRD]-widget";
      const file = "prd/[PRD]-widget.md";
      const fsdFile = "fsd/[FSD]-widget.md";
      const unrelatedFile = "tdd/[TDD]-widget.md";
      const layout = e1Layout(version);
      const initialTitle = "Widget product";
      const editedTitle = "Widget product updated";
      const derive: Specs.Edge = { src: id, dst: "[FSD]-widget", rel: "derives" };
      const extraDerive: Specs.Edge = { src: id, dst: "[FSD]-widget:engine", rel: "derives" };
      const index = new IndexManager(resolveProjectRoot(base));
      const workspace = path.dirname(project.docsRoot);
      const readIndex = (selectedVersion = version) => readMutationSnapshot({ project, version: selectedVersion,
        scope: { files: [], ids: [] } });
      const readGraph = (id: string) => readStoredGraph({ project, version: id });
      const readDocument = (selectedVersion = version) => readMutationSnapshot({ project, version: selectedVersion,
        scope: { ids: [id], files: [] } });
      const readEdges = (id: string) => querySpecRelations({ project, version: id, target: derive.src, direction: "out", rels: ["derives"] });
      const expectDeltaAbsent = () => {
        for (const source of [
          layout.indexPath, layout.graphPath, `${layout.documentsRoot}/${file}`,
          `${layout.documentsRoot}/${fsdFile}`, `${layout.documentsRoot}/${unrelatedFile}`,
        ]) {
          expect(fs.existsSync(e1ProjectFile(project, source)), source).toBe(false);
        }
      };
      expectDeltaAbsent();
      const beforeRead = e1TreeDigests(workspace);
      const initial = await e1ObserveIndexedRead(project, async () => ({
        current: e1Data(await readIndex(), "read an inherited effective index"),
        original: e1Data(await readIndex(parent), "read the complete parent index"),
        graph: e1Data(await readGraph(version.id), "export inherited graph").graph,
        edges: e1Data(await readEdges(version.id), "read inherited PRD relations").edges,
        actions: index.loadVersionIndex(version.id),
      }));
      expect(initial.markdown).toEqual([]);
      expect(initial.value.current.index).toEqual(initial.value.original.index);
      expect(initial.value.current.index.chunks.find((row) => row.id === id)).toMatchObject({ file, title: initialTitle });
      expect(initial.value.current.index.documents.map(({ file }) => file)).toContain(unrelatedFile);
      expect(initial.value.graph.specs.map(({ chunk_id }) => chunk_id).sort())
        .toEqual(initial.value.current.index.chunks.map(({ id }) => id).sort());
      expect(initial.value.edges).toEqual([derive]);
      expect(initial.value.actions.chunks).toEqual([]);
      expect(initial.value.actions.stats.total_chunks).toBe(0);
      expect(index.queryVersion(version.id, id)).toBeNull();
      expectDeltaAbsent();
      expect(e1TreeDigests(workspace)).toEqual(beforeRead);

      const inheritedDocument = await e1ObserveIndexedRead(project, () => readDocument());
      const inheritedView = e1Data(inheritedDocument.value, "read a single inherited specification document");
      expect(inheritedDocument.markdown).toContain(`project-docs/docs/${file}`);
      expect(inheritedDocument.markdown.every((candidate) => candidate.endsWith(`/${file}`))).toBe(true);
      expect(inheritedView.documents.map(({ file }) => file)).toEqual([file]);
      const row = inheritedView.index.chunks.find((candidate) => candidate.id === id)!;
      const document = inheritedView.documents[0]!;
      const oldChunk = Buffer.from(document.content, "utf8").subarray(row.range.startByte, row.range.endByte).toString("utf8");
      expect(oldChunk).toContain(initialTitle);
      const content = oldChunk.replace(initialTitle, editedTitle);
      const scope = { kind: "prd" as const, file };
      const request = "更新一项确定的产品索引行并登记真实的追加设计关系。";
      const discussion = e1Data(await reviewLayer({ project, layer: "prd", request, scope }), "review inherited PRD");
      const graph = e1EmptyGraphDelta();
      graph.add.push(extraDerive);
      const applied = e1Data(await applyLayerDecision({ project, layer: "prd", request, contextToken: discussion.contextToken,
        changes: { decisions: [{ id, action: "modify", before: { file, documentSha256: document.sha256, range: row.range },
          content, reason: request }], graph } }), "accept the actual row and relation change");
      expect(applied.changed).toEqual([extraDerive.src, extraDerive.dst].sort());
      expect(fs.existsSync(e1ProjectFile(project, `${layout.documentsRoot}/${fsdFile}`))).toBe(false);
      expect(fs.existsSync(e1ProjectFile(project, `${layout.documentsRoot}/${unrelatedFile}`))).toBe(false);

      const beforeExport = e1TreeDigests(workspace);
      for (const source of [`docs/${fsdFile}`, `versions/${parent.id}/${fsdFile}`]) {
        expect(beforeRead.has(source), source).toBe(true);
        expect(beforeExport.get(source), source).toBe(beforeRead.get(source));
      }
      const changed = await e1ObserveIndexedRead(project, async () => ({
        current: e1Data(await readIndex(), "read the accepted index delta"),
        original: e1Data(await readIndex(parent), "read the independently bound original index"),
        currentGraph: e1Data(await readGraph(version.id), "export the accepted graph delta").graph,
        currentEdges: e1Data(await readEdges(version.id), "query the accepted relation").edges,
        originalEdges: e1Data(await readEdges(parent.id), "query the original relation").edges,
        actions: index.loadVersionIndex(version.id),
      }));
      expect(changed.markdown).toEqual([]);
      const originalGraph = e1Data(await readGraph(parent.id), "export the complete historical graph").graph;
      expect(changed.value.original.index).toEqual(initial.value.original.index);
      expect(changed.value.original.revision).toBe(initial.value.original.revision);
      expect(changed.value.current.revision).not.toBe(initial.value.current.revision);
      expect(changed.value.current.index.chunks.filter((row) => row.id !== id))
        .toEqual(initial.value.current.index.chunks.filter((row) => row.id !== id));
      expect(changed.value.current.index.chunks.find((row) => row.id === id)).toMatchObject({ title: editedTitle,
        range: { sha256: e1Sha256(content) } });
      expect(changed.value.current.index.documents.filter((row) => row.file !== file))
        .toEqual(initial.value.current.index.documents.filter((row) => row.file !== file));
      expect(changed.value.actions.stats).toMatchObject({ total_chunks: 1, by_action: { modify: 1 } });
      expect(changed.value.actions.chunks).toEqual([expect.objectContaining({ id, action: "modify", heading: editedTitle })]);
      expect(index.queryVersion(version.id, id)).toEqual(changed.value.actions.chunks[0]);
      expect(index.queryVersion(version.id, extraDerive.dst)).toBeNull();
      expect(changed.value.originalEdges).toEqual([derive]);
      expect(changed.value.currentEdges).toEqual([derive, extraDerive]);
      const extraStoredEdge = (label: string) => ({ src: `spec:prd:${label}:${id}`,
        dst: `spec:fsd:${label}:${extraDerive.dst}`, rel: extraDerive.rel });
      expect(changed.value.currentGraph.edges).toContainEqual(expect.objectContaining(extraStoredEdge(version.id)));
      expect(originalGraph.edges).not.toContainEqual(expect.objectContaining(extraStoredEdge(parent.id)));
      expect(originalGraph.specs.find(({ chunk_id }) => chunk_id === id)?.title).toBe(initialTitle);
      expect(changed.value.currentGraph.specs.find(({ chunk_id }) => chunk_id === id)?.title).toBe(editedTitle);
      expect(e1Data(await readGraph(version.id), "repeat the same export").graph).toEqual(changed.value.currentGraph);

      const currentDocument = await e1ObserveIndexedRead(project, () => readDocument());
      const originalDocument = await e1ObserveIndexedRead(project, () => readDocument(parent));
      const target = `${layout.documentsRoot}/${file}`;
      expect(currentDocument.markdown).toEqual([target]);
      expect(originalDocument.markdown).toEqual([`${e1Layout(parent).documentsRoot}/${file}`]);
      expect(e1Data(currentDocument.value, "read the current edited document").documents[0]?.content).toContain(editedTitle);
      expect(e1Data(originalDocument.value, "read the historical original document").documents[0]?.content).toBe(document.content);
      expect(e1TreeDigests(workspace)).toEqual(beforeExport);

      for (const [sourceFile, badCode, read] of [
        [layout.indexPath, "SOURCE_INVALID", readIndex],
        [layout.graphPath, "GRAPH_UNREADABLE", () => readGraph(version.id)],
      ] as const) {
        const absolute = e1ProjectFile(project, sourceFile);
        const bytes = fs.readFileSync(absolute);
        for (const fault of ["corrupt", "missing"] as const) {
          if (fault === "corrupt") fs.writeFileSync(absolute, "{broken: [", "utf8");
          else fs.unlinkSync(absolute);
          const damaged = e1TreeDigests(workspace);
          const observed = await e1ObserveIndexedRead(project, async () => await read());
          expect(observed.markdown).toEqual([]);
          expect(observed.value).toMatchObject({ ok: false, code: fault === "missing" ? "SOURCE_MISSING" : badCode,
            details: { effect: "none", issues: expect.arrayContaining([expect.objectContaining({ file: sourceFile })]) } });
          const original = e1Data(await readIndex(parent), "the original bound index remains readable");
          expect(original.index).toEqual(initial.value.original.index);
          expect(original.revision).toBe(initial.value.original.revision);
          expect(e1TreeDigests(workspace)).toEqual(damaged);
        }
        fs.writeFileSync(absolute, bytes);
      }
      fs.unlinkSync(e1ProjectFile(project, target));
      const missing = e1TreeDigests(workspace);
      expect(await readDocument()).toMatchObject({ ok: false, code: "SOURCE_MISSING", error: expect.stringContaining(target),
        details: { effect: "none", issues: expect.arrayContaining([expect.objectContaining({ file, chunk: id })]) } });
      const unaffectedExport = await e1ObserveIndexedRead(project, () => readGraph(version.id));
      expect(unaffectedExport.markdown).toEqual([]);
      expect(e1Data(unaffectedExport.value, "graph-only export does not require the missing body").graph).toEqual(changed.value.currentGraph);
      expect(e1TreeDigests(workspace)).toEqual(missing);

      const parentIndex = e1Layout(parent).indexPath;
      fs.unlinkSync(e1ProjectFile(project, parentIndex));
      const missingParent = e1TreeDigests(workspace);
      const parentFailure = await e1ObserveIndexedRead(project, () => readIndex());
      expect(parentFailure.markdown).toEqual([]);
      expect(parentFailure.value).toMatchObject({ ok: false, code: "SOURCE_MISSING",
        details: { effect: "none", issues: expect.arrayContaining([expect.objectContaining({ file: parentIndex })]) } });
      expect(e1TreeDigests(workspace)).toEqual(missingParent);
    });
  });
  it("真实 empty init → controlled materialization → pure proposal → finite writes → reload", async () => {
    const fixture = await e1CreateIntegratedFixture();
    const version: Protocol.VersionRef = { kind: "version", id: E1_VERSION };
    const profileWrite = fixture.initWrites.changes.find((change) =>
      change.path === E1_PROFILE_PATH);
    expect(profileWrite).toMatchObject({ before: { state: "absent" }, action: "write" });
    expect(fixture.commits).toHaveLength(4);
    expect(fixture.commits.every((commit) => commit.changed.length > 0)).toBe(true);
    expect(fixture.proposal.writes.changes.length).toBeGreaterThan(0);
    expect(fixture.proposal.writes.changes.map((change) => change.path)).toEqual(
      expect.arrayContaining([
        `project-docs/versions/${E1_VERSION}/tdd/[TDD]-widget.md`,
        `project-docs/.meta/chunks-index-${E1_VERSION}.yaml`,
        `project-docs/.meta/spec-history/${E1_VERSION}.json`,
      ]),
    );
    expect(fixture.proposal.writes.changes.some((change) =>
      change.path === E1_VERSION_NOTE_PATH)).toBe(false);

    for (const [projectPath, before] of fixture.baselineBytesBeforeWorking) {
      expect(
        fs.readFileSync(e1ProjectFile(fixture.project, projectPath)),
        `working writes changed baseline ${projectPath}`,
      ).toEqual(Buffer.from(before));
    }
    expect(fs.readFileSync(e1ProjectFile(fixture.project, E1_VERSION_NOTE_PATH)))
      .toEqual(Buffer.from(E1_VERSION_NOTE_BYTES));
    expect(fs.readFileSync(e1ProjectFile(fixture.project, E1_VERSION_UNCHUNKED_PATH)))
      .toEqual(Buffer.from(E1_VERSION_UNCHUNKED_BYTES));

    const restartedMutation = e1Data(await readMutationSnapshot({
      project: e1Clone(fixture.project),
      version: e1Clone(version),
      expectedMutationRevision: fixture.workingAfter.revision,
    }), "restart mutation read");
    const restartedSemantic = e1Data(await readSpecSnapshot({
      project: e1Clone(fixture.project),
      version: e1Clone(version),
      expectedSemanticRevision: fixture.semanticAfter.revision,
    }), "restart semantic read");
    expect(restartedMutation).toEqual(fixture.workingAfter);
    expect(restartedSemantic).toEqual(fixture.semanticAfter);
    expect(restartedMutation.history?.batches).toHaveLength(1);
    expect(restartedSemantic.chunks.find((chunk) => chunk.id === "[TDD]-widget")?.content)
      .toContain("当前 proposal 更新");

    const restartedBaseline = e1Data(await readSpecSnapshot({
      project: e1Clone(fixture.project),
      version: { kind: "baseline" },
      expectedSemanticRevision: fixture.baseline.semantic.revision,
    }), "restart untouched baseline semantic read");
    const queryBytesBefore = e1TreeDigests(path.join(fixture.project.cwd, "project-docs"));
    const changedSearch = e1Data(searchSpecContent({
      snapshot: restartedSemantic,
      query: "当前 proposal 更新",
    }), "search changed working snapshot");
    const changedChunk = restartedSemantic.chunks.find((chunk) => chunk.id === "[TDD]-widget");
    const changedDocument = restartedSemantic.documents.find((document) =>
      document.file === "tdd/[TDD]-widget.md");
    if (changedChunk === undefined || changedDocument === undefined) {
      throw new Error("reloaded working snapshot omitted the changed TDD source");
    }
    const changedLine = changedDocument.content
      .split(/\r?\n/)
      .findIndex((line) => line.includes("当前 proposal 更新")) + 1;
    expect(changedLine).toBe(5);
    expect(changedSearch.hits).toEqual([{
      source: changedChunk.source,
      line: changedLine,
      text: "实现已由当前 proposal 更新，并保留文件头和 sibling 原字节。",
    }]);
    expect(changedSearch.hits[0]?.source.version).toEqual({
      kind: "version",
      id: E1_VERSION,
    });
    expect(changedSearch.hits[0]?.source.sha256).toBe(e1Sha256(changedChunk.content));
    expect(e1Data(searchSpecContent({
      snapshot: restartedSemantic,
      query: "实现保持初始行为",
    }), "working snapshot excludes retired text").hits).toEqual([]);

    const baselineSearch = e1Data(searchSpecContent({
      snapshot: restartedBaseline,
      query: "实现保持初始行为",
    }), "search untouched baseline snapshot");
    const baselineChunk = restartedBaseline.chunks.find((chunk) => chunk.id === "[TDD]-widget");
    const baselineDocument = restartedBaseline.documents.find((document) =>
      document.file === "tdd/[TDD]-widget.md");
    if (baselineChunk === undefined || baselineDocument === undefined) {
      throw new Error("reloaded baseline omitted the original TDD source");
    }
    const baselineLine = baselineDocument.content
      .split(/\r?\n/)
      .findIndex((line) => line.includes("实现保持初始行为")) + 1;
    expect(baselineLine).toBe(5);
    expect(baselineSearch.hits).toEqual([{
      source: baselineChunk.source,
      line: baselineLine,
      text: "实现保持初始行为。",
    }]);
    expect(baselineSearch.hits[0]?.source.version).toEqual({ kind: "baseline" });

    const workingSummary = e1Data(summarizeSpecs({
      snapshot: restartedSemantic,
    }), "summarize changed working snapshot");
    const baselineSummary = e1Data(summarizeSpecs({
      snapshot: restartedBaseline,
    }), "summarize untouched baseline snapshot");
    expect(workingSummary).toMatchObject({
      revision: restartedSemantic.revision,
      counts: { prd: 1, fsd: 3, tdd: 4 },
    });
    expect(baselineSummary).toMatchObject({
      revision: restartedBaseline.revision,
      counts: { prd: 1, fsd: 3, tdd: 4 },
    });
    expect(workingSummary.items).toHaveLength(8);
    expect(workingSummary.items.find((item) => item.id === "[PRD]-widget")?.summary)
      .toBe("Widget 的显式摘要");
    expect(workingSummary.items.find((item) => item.id === "[TDD]-widget")?.summary)
      .toBeNull();
    expect(workingSummary.items.filter((item) => item.summary !== null)).toEqual([{
      id: "[PRD]-widget",
      title: "Widget product",
      summary: "Widget 的显式摘要",
    }]);
    expect(baselineSummary.items).toEqual(workingSummary.items);
    expect(e1TreeDigests(path.join(fixture.project.cwd, "project-docs")))
      .toEqual(queryBytesBefore);

    const explicit = e1Data(await querySpecRelations({
      project: fixture.project,
      target: "[FSD]-widget:engine",
      direction: "out",
      version: E1_VERSION,
    }), "explicit working relation query");
    const selected = e1Data(await querySpecRelations({
      project: fixture.project,
      target: "[FSD]-widget:engine",
      direction: "out",
    }), "active working relation query");
    const baselineQuery = e1Data(await querySpecRelations({
      project: fixture.project,
      target: "[FSD]-widget:engine",
      direction: "out",
      version: "baseline",
    }), "explicit baseline relation query");
    expect(explicit).toMatchObject({
      found: true,
      edges: [{ src: "[FSD]-widget:engine", dst: "[TDD]-widget", rel: "details" }],
    });
    expect(selected).toEqual(explicit);
    expect(baselineQuery.found).toBe(true);
    expect(baselineQuery.revision).not.toBe(explicit.revision);

    const baselineGraph = e1Data(await readStoredGraph({ project: fixture.project }), "baseline stored graph");
    const workingGraph = e1Data(await readStoredGraph({
      project: fixture.project,
      version: E1_VERSION,
    }), "working stored graph");
    expect(baselineGraph.graph.specs.length).toBeGreaterThan(0);
    const implementation = workingGraph.graph.specs.find((spec) =>
      spec.chunk_id === "[TDD]-widget");
    expect(implementation?.metadata["artifact_binding"]).toEqual({
      tdd: "tdd/[TDD]-widget.md",
      owner: "[TDD]-widget",
      target: "src/widget.ts",
    });
    expect(restartedSemantic.documents.every((document) =>
      !document.content.includes("target_file:"))).toBe(true);

    const managedPaths = [
      "project-docs/.meta/chunks-index.yaml",
      "project-docs/.meta/specgraph.yaml",
      `project-docs/.meta/chunks-index-${E1_VERSION}.yaml`,
      `project-docs/.meta/specgraph-${E1_VERSION}.yaml`,
      `project-docs/.meta/spec-history/${E1_VERSION}.json`,
      E1_BASELINE_NOTE_PATH,
      E1_VERSION_NOTE_PATH,
      E1_VERSION_UNCHUNKED_PATH,
    ];
    const beforeMaintenance = new Map(managedPaths.map((projectPath) => [
      projectPath,
      fs.readFileSync(e1ProjectFile(fixture.project, projectPath)),
    ]));
    e1Data(await rebuildStoredBaseline({ project: fixture.project }), "new-profile baseline maintenance");
    e1Data(await syncSpecgraph({ project: fixture.project }), "new-profile graph maintenance");
    for (const [projectPath, before] of beforeMaintenance) {
      expect(fs.readFileSync(e1ProjectFile(fixture.project, projectPath)), projectPath).toEqual(before);
    }
  });
});
