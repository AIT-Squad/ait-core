// [TDD]-indexing_tests — indexing/spec snapshot/graph store 的独立验收。
// 既有 describe 保留 legacy-v019 IndexManager 保护目标；文件末尾的稳定命名分组
// 独立验证 spec-evolution/1 reader、纯模型、有限文件写入和模块组合场景。
// 约束：每个用例在 os.tmpdir() 下自建 project-docs 骨架（docs/{prd,fsd,tdd} + .meta/versions），
// 用例间零共享状态；路径断言经 toPosixRel 归一。
// 真实语料用例只读原目录——先整体拷贝到临时目录再操作；语料不存在时 skip 并打印原因。

import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { serialize, deserialize } from "node:v8";
import { parse as parseYaml } from "yaml";

import { resolveProjectRoot } from "../src/foundation/root.js";
import { commitWriteSet, toPosixRel } from "../src/foundation/io.js";
import type * as Foundation from "../src/foundation/types.js";
import { dumpModel } from "../src/foundation/yaml.js";
import { parseSpecDocument, readChunk } from "../src/doc-model/chunk-parser.js";
import {
  VersionMetaSchema,
  SpecsMutationSnapshotSchema,
  encodeIndexedGraph,
  hashMutation,
  hashSnapshot,
  hashStorage,
  materializeSpecStorage,
  type Specs,
} from "../src/doc-model/schemas.js";
import type * as Protocol from "../src/protocol/types.js";
import {
  IndexManager,
  IndexError,
  VersionIndexError,
  readEffectiveIndex,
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
// 真实语料（:TEST 第 5 条）——AIT-project 的 project-docs 副本与 ait-core 自身
// ---------------------------------------------------------------------------

const REPO_PROJECT_DOCS = path.resolve(import.meta.dirname, "..", "project-docs");

/** AIT_CORPUS_DIRS（";" 分隔）→ 存在的 project-docs 目录列表；缺省为 ait-core 自身。 */
function corpusProjectDocs(): { configured: string[]; existing: string[] } {
  const raw = process.env["AIT_CORPUS_DIRS"];
  const configured =
    raw !== undefined && raw.trim() !== ""
      ? raw
          .split(";")
          .map((item) => item.trim())
          .filter((item) => item !== "")
      : [REPO_PROJECT_DOCS];
  // 容忍两种给法：project-docs 目录本身，或它的 .meta 目录
  return {
    configured,
    existing: configured
      .map((item) =>
        path.basename(item) === ".meta" ? path.dirname(item) : item,
      )
      .filter(
        (dir) =>
          fs.existsSync(path.join(dir, "docs")) &&
          fs.existsSync(path.join(dir, ".meta")),
      ),
  };
}

/** 整体拷贝 project-docs 到临时目录（跳过 .git，避免无谓的体积与文件锁）。 */
function copyProjectDocs(src: string, base: string): string {
  const dst = path.join(base, "project-docs");
  fs.cpSync(src, dst, {
    recursive: true,
    filter: (p) => !p.split(path.sep).includes(".git"),
  });
  return dst;
}

/** 递归收集 .md 文件（用于核对 chunk 数）。 */
function listMd(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listMd(p));
    else if (entry.isFile() && entry.name.endsWith(".md")) out.push(p);
  }
  return out;
}

/** 版本索引文件的字节指纹（重建后应逐文件不变）。 */
function versionIndexDigests(metaRoot: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of fs.readdirSync(metaRoot)) {
    if (!name.startsWith("chunks-index-v") || !name.endsWith(".yaml")) continue;
    const bytes = fs.readFileSync(path.join(metaRoot, name));
    out.set(name, createHash("sha256").update(bytes).digest("hex"));
  }
  return out;
}

/** 文件中 chunks 列表长度（与 loadVersionIndex 结果的 chunk 数核对）。 */
function rawChunkCount(p: string): number {
  const model = parseYaml(fs.readFileSync(p, "utf8")) as { chunks?: unknown[] };
  return Array.isArray(model.chunks) ? model.chunks.length : 0;
}

/** 独占一行的 `<!-- @id:... -->` 定界行数（代码围栏内不计），即 chunk-parser 的识别口径。 */
function countIdDirectives(text: string): number {
  const WHOLE_LINE_ID = /^\s*<!--\s*@id:[^\s>]+?\s*-->\s*$/;
  const FENCE = /^\s*```/;
  let inFence = false;
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    if (FENCE.test(line)) {
      // 围栏定界行本身按围栏内处理
      inFence = !inFence;
      continue;
    }
    if (!inFence && WHOLE_LINE_ID.test(line)) count += 1;
  }
  return count;
}

describe("真实语料", () => {
  const corpus = corpusProjectDocs();
  const skipped = corpus.existing.length === 0;
  if (skipped) {
    console.warn(
      `真实语料用例 skip：AIT_CORPUS_DIRS 未指向任何含 docs/ 与 .meta/ 的 project-docs 目录；` +
        `配置值 = ${JSON.stringify(corpus.configured)}`,
    );
  } else {
    console.info(
      `真实语料用例启用：${corpus.existing.map((d) => path.basename(path.dirname(d)) + "/" + path.basename(d)).join(", ")}`,
    );
  }

  for (const src of corpus.existing) {
    it(`加载 ${src} 的基线与全部版本索引，重建后查询结果逐字段不变`, () => {
      const base = mkTmp();
      const root = copyProjectDocs(src, base);
      const docsRoot = path.join(root, "docs");
      const metaRoot = path.join(root, ".meta");
      const im = new IndexManager(resolveProjectRoot(base));

      // 1) 基线加载成功，chunk 数与文档中的 @id 定界一致。
      //    计数口径与 chunk-parser 相同：独占一行的 `<!-- @id:... -->` 注释，
      //    代码围栏内不计、正文内联提及（如 `` `<!-- @id:xxx -->` ``）不计。
      const baseline = im.loadBaseline();
      let parsedChunkCount = 0;
      for (const layer of ["prd", "fsd", "tdd"]) {
        for (const file of listMd(path.join(docsRoot, layer))) {
          parsedChunkCount += countIdDirectives(fs.readFileSync(file, "utf8"));
        }
      }
      expect(baseline.chunks.length).toBe(parsedChunkCount);
      expect(baseline.chunks.length).toBeGreaterThan(0);

      // 2) 每个版本索引加载成功，chunk 数等于文件中 chunks 列表长度
      const versions = im.listVersions();
      for (const v of versions) {
        const loaded = im.loadVersionIndex(v);
        expect(loaded.chunks.length).toBe(
          rawChunkCount(path.join(metaRoot, `chunks-index-${v}.yaml`)),
        );
      }
      // 版本号数值序（真实语料含 v2.9/v2.10 这类跨越位数的版本）
      const pairs = versions.map((v) => v.slice(1).split(".").map(Number));
      for (let i = 1; i < pairs.length; i++) {
        const prev = pairs[i - 1] as number[];
        const cur = pairs[i] as number[];
        expect((prev[0] as number) * 1e6 + (prev[1] as number)).toBeLessThanOrEqual(
          (cur[0] as number) * 1e6 + (cur[1] as number),
        );
      }

      // 3) 记录重建前每个 id 的条目
      const before = baseline.chunks.map((r) => ({
        id: r.id,
        file: r.file,
        heading: r.heading,
        level: r.level,
        summary: r.summary,
      }));
      const versionDigestsBefore = versionIndexDigests(metaRoot);
      // legacy-v019 历史正文、版本元数据、版本索引与版本图必须保持原字节。
      const legacyHistoryBefore = e1LegacyHistoryDigests(root);

      // 4) 重建基线
      const rebuilt = im.rebuildBaseline();
      expect(rebuilt.chunks.length).toBe(before.length);

      // 5) 重建后逐 id 逐字段相等（真实语料绝大多数 chunk 无 @summary，
      //    摘要只可能来自沿用——派生首行会在此处立刻暴露）
      for (const entry of before) {
        const after = im.queryBaseline(entry.id);
        expect(after).not.toBeNull();
        expect({
          id: after?.id,
          file: after?.file,
          heading: after?.heading,
          level: after?.level,
          summary: after?.summary,
        }).toEqual(entry);
      }

      // 6) 全部 chunks-index-v*.yaml 字节未变（历史版本只读）
      expect(versionIndexDigests(metaRoot)).toEqual(versionDigestsBefore);
      expect(e1LegacyHistoryDigests(root)).toEqual(legacyHistoryBefore);
    });
  }
});

// ---------------------------------------------------------------------------
// spec-evolution/1：真实 reader + index maintenance + graph store + finite writes
//
// 上方 describe 均为 legacy-v019 兼容回归；下方分组只使用新 profile 的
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
    return e1Document(`${layer}/${root}.md`, version, content, facts);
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

function e1LoadedBytes(
  snapshot: Specs.MutationSnapshot,
  projectPath: Protocol.ProjectPath,
): Uint8Array {
  const entry = snapshot.storage.entries.find((candidate) => candidate.path === projectPath);
  if (entry === undefined || entry.state !== "loaded") {
    throw new Error(`loaded storage entry missing: ${projectPath}`);
  }
  return new Uint8Array(entry.bytes);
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

interface E1LegacyFixture extends E1ProjectFixture {
  prdPath: string;
  fsdPath: string;
  indexPath: string;
  graphPath: string;
}

function e1LegacyFixture(): E1LegacyFixture {
  const fixture = e1ProjectFixture();
  const prdDir = path.join(fixture.project.docsRoot, "prd");
  const fsdDir = path.join(fixture.project.docsRoot, "fsd");
  const tddDir = path.join(fixture.project.docsRoot, "tdd");
  fs.mkdirSync(prdDir, { recursive: true });
  fs.mkdirSync(fsdDir, { recursive: true });
  fs.mkdirSync(tddDir, { recursive: true });
  const prdPath = path.join(prdDir, "legacy.md");
  const fsdPath = path.join(fsdDir, "legacy.md");
  fs.writeFileSync(
    prdPath,
    [
      "# Legacy PRD header",
      "",
      "<!-- @id:[PRD]-legacy -->",
      "## Legacy requirement",
      "legacy requirement body",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    fsdPath,
    [
      "<!-- @id:[FSD]-legacy -->",
      "## Legacy module",
      "legacy module body",
      "",
    ].join("\n"),
    "utf8",
  );
  return {
    ...fixture,
    prdPath,
    fsdPath,
    indexPath: path.join(fixture.project.metaRoot, "chunks-index.yaml"),
    graphPath: path.join(fixture.project.metaRoot, "specgraph.yaml"),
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
  addTree("version-meta", path.join(projectDocsRoot, ".meta", "versions"));
  const metaRoot = path.join(projectDocsRoot, ".meta");
  if (fs.existsSync(metaRoot)) {
    for (const name of fs.readdirSync(metaRoot)) {
      if (
        (name.startsWith("chunks-index-v") || name.startsWith("specgraph-v")) &&
        name.endsWith(".yaml")
      ) {
        result.set(`meta/${name}`, e1FileDigest(path.join(metaRoot, name)));
      }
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

describe("unit_index_manager | legacy-v019 兼容读取与受控重建", () => {
  it("rejects an unknown rebuild input field before writing the index", async () => {
    const fixture = e1LegacyFixture();
    const sourceBytes = [fixture.prdPath, fixture.fsdPath].map((file) => fs.readFileSync(file));
    const input = { project: fixture.project, unexpected: true };
    await expect(rebuildStoredBaseline(input)).resolves.toMatchObject({
      ok: false,
      code: "USAGE_ERROR",
      details: { effect: "none" },
    });
    expect([fixture.prdPath, fixture.fsdPath].map((file) => fs.readFileSync(file))).toEqual(sourceBytes);
    expect(fs.existsSync(fixture.indexPath)).toBe(false);
  });

  it("keeps ordinary rebuild results and repeated index bytes compatible", async () => {
    const fixture = e1LegacyFixture(), project = Object.freeze({ ...fixture.project });
    const input = Object.freeze({ project }), original = JSON.stringify(input);
    const sourceBytes = [fixture.prdPath, fixture.fsdPath].map((file) => fs.readFileSync(file));
    const first = e1Data(await rebuildStoredBaseline(input), "ordinary real rebuild");
    expect(first.index.chunks.map((chunk) => chunk.id)).toEqual(["[FSD]-legacy", "[PRD]-legacy"]);
    const indexBytes = fs.readFileSync(fixture.indexPath), mtime = fs.statSync(fixture.indexPath).mtimeMs;
    expect(parseYaml(indexBytes.toString("utf8"))).toEqual(first.index);
    expect(await rebuildStoredBaseline({ project: { ...project } })).toEqual({ ok: true, data: first });
    expect(fs.readFileSync(fixture.indexPath)).toEqual(indexBytes);
    expect(fs.statSync(fixture.indexPath).mtimeMs).toBe(mtime);
    expect([fixture.prdPath, fixture.fsdPath].map((file) => fs.readFileSync(file))).toEqual(sourceBytes);
    expect(fs.existsSync(fixture.graphPath)).toBe(false);
    expect(JSON.stringify(input)).toBe(original);
  });

  it("实际非 no-op 重建只改派生索引，保留图字节；重复调用幂等，坏正文零写入", async () => {
    const fixture = e1LegacyFixture();
    const first = e1Data(await rebuildStoredBaseline({ project: fixture.project }), "first legacy rebuild");
    expect(first.index.chunks.map((chunk) => chunk.id)).toEqual([
      "[FSD]-legacy",
      "[PRD]-legacy",
    ]);
    expect(fs.existsSync(fixture.indexPath)).toBe(true);

    e1Data(await syncSpecgraph({ project: fixture.project }), "seed legacy graph");
    const graphBefore = fs.readFileSync(fixture.graphPath);
    const indexBeforeChange = fs.readFileSync(fixture.indexPath);
    fs.writeFileSync(
      fixture.prdPath,
      fs.readFileSync(fixture.prdPath, "utf8").replace(
        "<!-- @id:[PRD]-legacy -->",
        "<!-- @id:[PRD]-legacy -->\n<!-- @summary: explicit legacy summary -->",
      ),
      "utf8",
    );

    const changed = e1Data(await rebuildStoredBaseline({ project: fixture.project }), "changed legacy rebuild");
    expect(changed.index.chunks.find((chunk) => chunk.id === "[PRD]-legacy")?.summary)
      .toBe("explicit legacy summary");
    expect(fs.readFileSync(fixture.indexPath).equals(indexBeforeChange)).toBe(false);
    expect(fs.readFileSync(fixture.graphPath).equals(graphBefore)).toBe(true);

    const stableIndex = fs.readFileSync(fixture.indexPath);
    const repeated = e1Data(await rebuildStoredBaseline({ project: fixture.project }), "idempotent rebuild");
    expect(repeated.index.chunks).toEqual(changed.index.chunks);
    expect(fs.readFileSync(fixture.indexPath).equals(stableIndex)).toBe(true);
    expect(fs.readFileSync(fixture.graphPath).equals(graphBefore)).toBe(true);

    fs.appendFileSync(
      fixture.prdPath,
      "\n<!-- @id:[PRD]-legacy -->\n## Duplicate\ninvalid duplicate source\n",
      "utf8",
    );
    const rejected = await rebuildStoredBaseline({ project: fixture.project });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.code).toBe("SPEC_INVALID");
    expect(fs.readFileSync(fixture.indexPath).equals(stableIndex)).toBe(true);
    expect(fs.readFileSync(fixture.graphPath).equals(graphBefore)).toBe(true);
  });

  it("reports a real index write failure and preserves the source files", async () => {
    const fixture = e1LegacyFixture();
    const sourceBytes = [fixture.prdPath, fixture.fsdPath].map((file) => fs.readFileSync(file));
    const rename = e1MutableFs.promises.rename;
    const failure = vi.spyOn(e1MutableFs.promises, "rename").mockImplementation(async (source, target) => {
      if (path.resolve(String(target)) === path.resolve(fixture.indexPath)) {
        throw Object.assign(new Error("EACCES: indexing test write denied"), { code: "EACCES" });
      }
      return Reflect.apply(rename, e1MutableFs.promises, [source, target]);
    });
    let result: Awaited<ReturnType<typeof rebuildStoredBaseline>>;
    try {
      result = await rebuildStoredBaseline({ project: fixture.project });
    } finally {
      failure.mockRestore();
    }
    expect(result).toMatchObject({
      ok: false,
      code: "WRITE_FAILED",
      error: expect.stringContaining("EACCES: indexing test write denied"),
      details: {
        effect: "none",
        retryable: false,
        issues: [expect.objectContaining({
          code: "WRITE_FAILED",
          file: "project-docs/.meta/chunks-index.yaml",
        })],
      },
    });
    if (!result.ok) expect(result.details).not.toHaveProperty("recoveryId");
    expect([fixture.prdPath, fixture.fsdPath].map((file) => fs.readFileSync(file))).toEqual(sourceBytes);
    expect(fs.existsSync(fixture.indexPath)).toBe(false);
    expect(fs.existsSync(fixture.graphPath)).toBe(false);
    expect(fs.readdirSync(fixture.project.metaRoot).sort()).toEqual(["versions"]);
  });
});

describe("unit_graph_model | 空状态、权威边与真实 graph store", () => {
  it("emptySpecState 产生有限 create-only 写集并实际包含 profile.json", () => {
    const fixture = e1ProjectFixture();
    const first = e1Data(emptySpecState({ project: fixture.project }), "first empty state");
    const second = e1Data(emptySpecState({ project: fixture.project }), "second empty state");
    expect(first.snapshot).toEqual(second.snapshot);
    expect(first.snapshot.graphSchema).toBe("ait-specgraph/2");
    expect(first.writes.scope.root).toBe(fixture.project.cwd);
    expect(first.writes.changes.map((change) => change.path).sort()).toEqual([
      "project-docs/.meta/chunks-index.yaml",
      E1_PROFILE_PATH,
      "project-docs/.meta/spec-retiring/baseline.json",
      "project-docs/.meta/specgraph.yaml",
    ].sort());
    expect(first.writes.changes.every((change) =>
      change.before.state === "absent" && change.action === "write")).toBe(true);
    const profile = first.writes.changes.find((change) => change.path === E1_PROFILE_PATH);
    expect(profile?.action).toBe("write");
    if (profile?.action !== "write") throw new Error("profile write missing");
    expect(JSON.parse(Buffer.from(profile.bytes).toString("utf8"))).toEqual({
      basedOnVersion: null,
      profile: "spec-evolution/1",
      schema: "ait-project-profile/1",
    });
  });

  it("legacy sync 执行实际非 no-op 写入、保留显式边并幂等；ghost 权威端点拒绝且原字节不变", async () => {
    const fixture = e1LegacyFixture();
    e1Data(await rebuildStoredBaseline({ project: fixture.project }), "legacy index for graph sync");
    const absent = e1Data(await readStoredGraph({ project: fixture.project }), "read absent graph");
    expect(absent.graph).toEqual({ version: 1, updated: null, specs: [], edges: [] });

    const first = e1Data(await syncSpecgraph({ project: fixture.project }), "first graph sync");
    expect(first.graph.specs.map((spec) => spec.chunk_id).sort()).toEqual([
      "[FSD]-legacy",
      "[PRD]-legacy",
    ]);
    expect(fs.existsSync(fixture.graphPath)).toBe(true);

    const graph = parseYaml(fs.readFileSync(fixture.graphPath, "utf8")) as {
      version: number;
      updated: string | null;
      specs: Array<{
        uri: string;
        title: string;
        type: string;
        version: string;
        chunk_id: string;
        file: string;
        metadata: Record<string, unknown>;
      }>;
      edges: Array<{
        src: string;
        dst: string;
        rel: string;
        weight: number;
        metadata: Record<string, unknown>;
      }>;
    };
    const prd = graph.specs.find((spec) => spec.chunk_id === "[PRD]-legacy");
    const fsdNode = graph.specs.find((spec) => spec.chunk_id === "[FSD]-legacy");
    if (prd === undefined || fsdNode === undefined) throw new Error("legacy sync omitted endpoints");
    graph.edges.push({
      src: prd.uri,
      dst: fsdNode.uri,
      rel: "derives",
      weight: 1,
      metadata: { source: "manual", reason: "authoritative fixture edge" },
    });
    fs.writeFileSync(fixture.graphPath, dumpModel(graph), "utf8");

    const index = parseYaml(fs.readFileSync(fixture.indexPath, "utf8")) as {
      chunks: Array<{ id: string; heading: string }>;
    };
    const fsdIndex = index.chunks.find((chunk) => chunk.id === "[FSD]-legacy");
    if (fsdIndex === undefined) throw new Error("legacy index missing FSD");
    fsdIndex.heading = "Legacy module updated from authoritative index";
    fs.writeFileSync(fixture.indexPath, dumpModel(index), "utf8");
    const beforeNonNoop = fs.readFileSync(fixture.graphPath);

    const updated = e1Data(await syncSpecgraph({ project: fixture.project }), "non-noop graph sync");
    expect(fs.readFileSync(fixture.graphPath).equals(beforeNonNoop)).toBe(false);
    expect(updated.graph.edges).toContainEqual(expect.objectContaining({
      rel: "derives",
      metadata: expect.objectContaining({ source: "manual" }),
    }));
    expect(updated.graph.specs.find((spec) => spec.chunk_id === "[FSD]-legacy")?.title)
      .toBe("Legacy module updated from authoritative index");

    const stable = fs.readFileSync(fixture.graphPath);
    e1Data(await syncSpecgraph({ project: fixture.project }), "idempotent graph sync");
    expect(fs.readFileSync(fixture.graphPath).equals(stable)).toBe(true);

    const ghostGraph = parseYaml(fs.readFileSync(fixture.graphPath, "utf8")) as typeof graph;
    const ghostUri = "spec:fsd:baseline:[FSD]-ghost";
    ghostGraph.specs.push({
      uri: ghostUri,
      title: "Ghost",
      type: "fsd",
      version: "baseline",
      chunk_id: "[FSD]-ghost",
      file: "fsd/ghost",
      metadata: { source: "manual" },
    });
    ghostGraph.edges.push({
      src: prd.uri,
      dst: ghostUri,
      rel: "derives",
      weight: 1,
      metadata: { source: "manual" },
    });
    fs.writeFileSync(fixture.graphPath, dumpModel(ghostGraph), "utf8");
    const ghostBytes = fs.readFileSync(fixture.graphPath);
    const rejected = await syncSpecgraph({ project: fixture.project });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.code).toBe("SOURCE_INVALID");
    expect(fs.readFileSync(fixture.graphPath).equals(ghostBytes)).toBe(true);
  });
});

describe("unit_spec_snapshot | 全量目录、当前 history/config 与 fail-closed 查询", () => {
  it("reserves only the canonical current state display across stable reads while retaining every other source and frozen old capture", { timeout: 60_000 }, async () => {
    const fixture = await e1CreateIntegratedFixture(), version: Protocol.VersionRef = { kind: "version", id: E1_VERSION };
    const root = `project-docs/versions/${E1_VERSION}`, displayPath = `${root}/state.md`, display = e1ProjectFile(fixture.project, displayPath);
    const expected = fixture.workingAfter, history = e1LoadedBytes(expected, expected.storage.layout.view.historyPath!);
    const metadata = e1ProjectFile(fixture.project, `project-docs/.meta/versions/${E1_VERSION}.yaml`), metadataBytes = fs.readFileSync(metadata);
    const assertCurrent = async () => {
      const actual = e1Data(await readMutationSnapshot({ project: fixture.project, version, expectedMutationRevision: expected.revision }), "read current display-independent source");
      expect(actual).toEqual(expected);
      expect(actual.semantic.documents.some((document) => document.file === "state.md")).toBe(false);
      expect(actual.storage.entries.some((entry) => entry.path === displayPath)).toBe(false);
      expect(actual.storage.completeRoots.flatMap((item) => item.filePaths)).not.toContain(displayPath);
      expect(e1Data(await readSpecSnapshot({ project: fixture.project, version }), "display-independent semantic")).toEqual(expected.semantic);
      expect(e1LoadedBytes(actual, expected.storage.layout.view.historyPath!)).toEqual(history);
      expect(fs.readFileSync(metadata)).toEqual(metadataBytes);
    };
    await assertCurrent();
    for (const bytes of [Buffer.from("# current display\n<!-- @id:[PRD]-display_must_not_parse -->\n"), Buffer.from([0xff, 0x00, 0x81])]) {
      fs.writeFileSync(display, bytes); await assertCurrent(); expect(fs.readFileSync(display)).toEqual(bytes);
    }
    fs.unlinkSync(display); await assertCurrent();
    for (const relative of ["state.json", "prd/state.md", "notes-new.txt", ".ait-display.stage", ".ait-display.restore"] as const) {
      const file = e1ProjectFile(fixture.project, `${root}/${relative}`), bytes = Buffer.from(`foreign full source ${relative}\0雪`);
      fs.writeFileSync(file, bytes);
      const actual = e1Data(await readMutationSnapshot({ project: fixture.project, version }), `read full source ${relative}`);
      expect(actual.revision).not.toBe(expected.revision);
      expect(actual.storage.completeRoots.flatMap((item) => item.filePaths)).toContain(`${root}/${relative}`);
      expect(e1LoadedBytes(actual, `${root}/${relative}`)).toEqual(new Uint8Array(bytes));
      expect(await readMutationSnapshot({ project: fixture.project, version, expectedMutationRevision: expected.revision })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      expect(fs.readFileSync(file)).toEqual(bytes); fs.unlinkSync(file); await assertCurrent();
    }
    // Explicit old-contract frozen capture: root state.md was an auxiliary
    // member. Build only pure immutable data; do not rewrite a live lifecycle.
    const frozenBytes = new Uint8Array(Buffer.from("old frozen display bytes\r\n\0雪"));
    const { fingerprint: _currentStorageFingerprint, ...currentStorage } = e1Clone(expected.storage);
    const oldStorage = e1RehashStorage({ ...currentStorage,
      completeRoots: expected.storage.completeRoots.map((item) => ({ ...e1Clone(item), filePaths: [...item.filePaths, displayPath].sort() })),
      entries: [...e1Clone(expected.storage.entries), { path: displayPath, key: { role: "auxiliary", version, file: "state.md" },
        state: "loaded", sha256: e1Sha256(frozenBytes), bytes: frozenBytes } satisfies Specs.StorageEntry].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
    });
    const { revision: _currentMutationRevision, ...currentMutation } = e1Clone(expected);
    const frozen = SpecsMutationSnapshotSchema.parse(e1RehashMutation({ ...currentMutation, storage: oldStorage }));
    const encoded = serialize(frozen), encodedHash = e1Sha256(encoded);
    const decoded = SpecsMutationSnapshotSchema.parse(deserialize(encoded));
    expect(decoded).toEqual(frozen); expect(e1LoadedBytes(decoded, displayPath)).toEqual(frozenBytes);
    const { fingerprint: _storageFingerprint, ...storedContent } = decoded.storage;
    const { revision: _mutationRevision, ...mutationContent } = decoded;
    expect(e1Data(hashStorage(storedContent), "old storage original hash")).toBe(oldStorage.fingerprint);
    expect(e1Data(hashMutation(mutationContent), "old mutation original hash")).toBe(frozen.revision);
    expect(frozen.revision).not.toBe(expected.revision);
    fs.writeFileSync(display, Buffer.from(frozenBytes));
    expect(await readMutationSnapshot({ project: fixture.project, version, expectedMutationRevision: frozen.revision })).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(e1Sha256(encoded)).toBe(encodedHash); expect(SpecsMutationSnapshotSchema.parse(deserialize(encoded))).toEqual(frozen);
    expect(fs.readFileSync(metadata)).toEqual(metadataBytes); expect(e1LoadedBytes(expected, expected.storage.layout.view.historyPath!)).toEqual(history);
    fs.unlinkSync(display);
    // Baseline and legacy views keep the original auxiliary rule.
    const baselineDisplayPath = "project-docs/docs/state.md", baselineDisplay = e1ProjectFile(fixture.project, baselineDisplayPath);
    fs.writeFileSync(baselineDisplay, Buffer.from(frozenBytes));
    const baseline = e1Data(await readMutationSnapshot({ project: fixture.project, version: { kind: "baseline" } }), "baseline state remains full source");
    expect(baseline.revision).not.toBe(fixture.baseline.revision); expect(e1LoadedBytes(baseline, baselineDisplayPath)).toEqual(frozenBytes);
    fs.unlinkSync(baselineDisplay);
    const legacy = e1LegacyFixture(), legacyVersion = path.join(legacy.base, "project-docs", "versions", E1_VERSION);
    fs.mkdirSync(legacyVersion, { recursive: true });
    fs.writeFileSync(path.join(legacy.project.metaRoot, "versions", `${E1_VERSION}.yaml`), e1VersionMetaBytes());
    fs.writeFileSync(path.join(legacyVersion, "state.md"), Buffer.from(frozenBytes));
    const legacySnapshot = e1Data(await readMutationSnapshot({ project: legacy.project, version }), "legacy current display remains auxiliary");
    expect(legacySnapshot.semantic.profile).toBe("legacy-v019"); expect(e1LoadedBytes(legacySnapshot, displayPath)).toEqual(frozenBytes);
  });

  it("rejects display directories, links, unsafe ancestors and Windows aliases while preserving foreign paths", { timeout: 60_000 }, async () => {
    const fixture = await e1CreateIntegratedFixture(), version: Protocol.VersionRef = { kind: "version", id: E1_VERSION };
    const root = path.join(fixture.base, "project-docs", "versions", E1_VERSION), display = path.join(root, "state.md");
    const outside = mkTmp(), bytes = Buffer.from("foreign display target\0雪"); fs.writeFileSync(path.join(outside, "foreign.bin"), bytes);
    const originalTree = e1TreeDigests(fixture.base), outsideTree = e1TreeDigests(outside);
    fs.mkdirSync(display);
    expect(await readMutationSnapshot({ project: fixture.project, version })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(fs.lstatSync(display).isDirectory()).toBe(true); expect(fs.readdirSync(display)).toEqual([]); fs.rmdirSync(display);
    fs.symlinkSync(outside, display, process.platform === "win32" ? "junction" : "dir");
    expect(await readSpecSnapshot({ project: fixture.project, version })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(fs.lstatSync(display).isSymbolicLink()).toBe(true); expect(e1TreeDigests(outside)).toEqual(outsideTree); fs.unlinkSync(display);
    const moved = path.join(outside, "original-version-root"); fs.renameSync(root, moved);
    fs.symlinkSync(moved, root, process.platform === "win32" ? "junction" : "dir");
    expect(await readMutationSnapshot({ project: fixture.project, version })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(fs.lstatSync(root).isSymbolicLink()).toBe(true); fs.unlinkSync(root); fs.renameSync(moved, root);
    expect(e1TreeDigests(fixture.base)).toEqual(originalTree);
    if (process.platform === "win32") {
      const alias = path.join(root, "STATE.md"); fs.writeFileSync(alias, bytes);
      expect(await readMutationSnapshot({ project: fixture.project, version })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      expect(fs.readFileSync(alias)).toEqual(bytes); fs.renameSync(alias, path.join(root, "display-case-temporary"));
      fs.renameSync(path.join(root, "display-case-temporary"), display);
      expect(e1Data(await readMutationSnapshot({ project: fixture.project, version }), "canonical Windows display").revision).toBe(fixture.workingAfter.revision);
      fs.unlinkSync(display);
    } else {
      const fifo = spawnSync("mkfifo", [display], { encoding: "utf8" }); expect(fifo.status, fifo.stderr).toBe(0);
      expect(await readMutationSnapshot({ project: fixture.project, version })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      expect(fs.lstatSync(display).isFIFO()).toBe(true); fs.unlinkSync(display);
    }
    expect(e1TreeDigests(fixture.base)).toEqual(originalTree); expect(e1TreeDigests(outside)).toEqual(outsideTree);
  });

  it("保留 whole bytes 与辅助文件，proposal/materializer 不静默过滤；坏源、缺源不回退", async () => {
    const fixture = await e1CreateIntegratedFixture();
    const version: Protocol.VersionRef = { kind: "version", id: E1_VERSION };
    const versionRoot = `project-docs/versions/${E1_VERSION}`;
    const versionRootFact = fixture.workingAfter.storage.completeRoots.find((root) =>
      root.root === versionRoot && root.version.kind === "version" && root.version.id === E1_VERSION);
    expect(versionRootFact?.filePaths).toContain(E1_VERSION_NOTE_PATH);
    expect(versionRootFact?.filePaths).toContain(E1_VERSION_UNCHUNKED_PATH);
    const noteEntry = fixture.workingAfter.storage.entries.find((entry) =>
      entry.path === E1_VERSION_NOTE_PATH);
    expect(noteEntry).toMatchObject({
      path: E1_VERSION_NOTE_PATH,
      key: {
        role: "auxiliary",
        version: { kind: "version", id: E1_VERSION },
        file: "notes.txt",
      },
      state: "loaded",
      sha256: e1Sha256(E1_VERSION_NOTE_BYTES),
    });
    if (noteEntry?.state !== "loaded") throw new Error("working auxiliary note not loaded");
    expect(noteEntry.bytes).toEqual(E1_VERSION_NOTE_BYTES);
    expect(fs.readFileSync(e1ProjectFile(fixture.project, E1_VERSION_NOTE_PATH)))
      .toEqual(Buffer.from(E1_VERSION_NOTE_BYTES));
    expect(fixture.proposal.writes.changes.some((change) => change.path === E1_VERSION_NOTE_PATH))
      .toBe(false);
    expect(fixture.proposal.writes.changes.some((change) =>
      change.path === E1_VERSION_UNCHUNKED_PATH)).toBe(false);
    const proposalNote = fixture.proposal.after.storage.entries.find((entry) =>
      entry.path === E1_VERSION_NOTE_PATH);
    expect(proposalNote?.state).toBe("loaded");
    if (proposalNote?.state === "loaded") expect(proposalNote.bytes).toEqual(E1_VERSION_NOTE_BYTES);
    const unchunkedEntry = fixture.workingAfter.storage.entries.find((entry) =>
      entry.path === E1_VERSION_UNCHUNKED_PATH);
    expect(unchunkedEntry).toMatchObject({
      key: {
        role: "auxiliary",
        version: { kind: "version", id: E1_VERSION },
        file: "tdd/notes.md",
      },
      state: "loaded",
      sha256: e1Sha256(E1_VERSION_UNCHUNKED_BYTES),
    });
    if (unchunkedEntry?.state !== "loaded") throw new Error("unchunked Markdown auxiliary missing");
    expect(unchunkedEntry.bytes).toEqual(E1_VERSION_UNCHUNKED_BYTES);
    expect(fixture.semanticAfter.documents.some((document) => document.file === "tdd/notes.md"))
      .toBe(false);
    expect(fixture.semanticAfter.chunks.some((chunk) => chunk.file === "tdd/notes.md"))
      .toBe(false);

    const baselineNote = fixture.baseline.storage.entries.find((entry) =>
      entry.path === E1_BASELINE_NOTE_PATH);
    expect(baselineNote).toMatchObject({
      key: { role: "auxiliary", version: { kind: "baseline" }, file: "notes.txt" },
      state: "loaded",
    });
    const prd = fixture.semanticAfter.documents.find((document) =>
      document.file === "prd/[PRD]-widget.md");
    const prdDiskPath = e1ProjectFile(
      fixture.project,
      `${versionRoot}/prd/[PRD]-widget.md`,
    );
    expect(prd?.content).toBe(fs.readFileSync(prdDiskPath, "utf8"));
    expect(prd?.content).toContain("# 产品文件头  \r\n");
    expect(prd?.content.endsWith("\r\n")).toBe(true);
    expect(prd?.sha256).toBe(e1FileDigest(prdDiskPath));
    const prdChunk = fixture.semanticAfter.chunks.find((chunk) => chunk.id === "[PRD]-widget");
    expect(prdChunk?.content.startsWith("<!-- @id:[PRD]-widget -->\r\n")).toBe(true);
    expect(prdChunk?.summary).toBe("Widget 的显式摘要");

    expect(fixture.workingAfter.history).not.toBeNull();
    expect(fixture.workingAfter.history?.batches).toHaveLength(1);
    expect(fixture.workingAfter.policy.configuredPolicy).toMatchObject({
      generationReceipts: "block",
      targetFileExistence: "block",
      derivesResidue: "block",
    });
    expect(fixture.workingAfter.policy.fingerprint).toBe(fixture.workingBefore.policy.fingerprint);
    const historyPath = fixture.workingAfter.storage.layout.view.historyPath;
    if (historyPath === null) throw new Error("working history path missing");
    const historyEntry = fixture.workingAfter.storage.entries.find((entry) => entry.path === historyPath);
    if (historyEntry?.state !== "loaded") throw new Error("working history bytes missing");
    const historyEnvelope = JSON.parse(Buffer.from(historyEntry.bytes).toString("utf8")) as {
      schema: string;
      history: Specs.ChangeHistory;
    };
    expect(historyEnvelope.schema).toBe("ait-spec-history/1");
    expect(historyEnvelope.history).toEqual(fixture.workingAfter.history);

    const noOp = e1Data(materializeSpecStorage({
      before: fixture.workingAfter,
      after: fixture.workingAfter.semantic,
      history: fixture.workingAfter.history,
      profileState: fixture.workingAfter.profileState,
    }), "materialize reloaded working state");
    expect(noOp.writes.changes).toEqual([]);
    expect(noOp.storage.fingerprint).toBe(fixture.workingAfter.storage.fingerprint);
    const noOpNote = noOp.storage.entries.find((entry) => entry.path === E1_VERSION_NOTE_PATH);
    expect(noOpNote?.state).toBe("loaded");
    if (noOpNote?.state === "loaded") expect(noOpNote.bytes).toEqual(E1_VERSION_NOTE_BYTES);
    const noOpUnchunked = noOp.storage.entries.find((entry) =>
      entry.path === E1_VERSION_UNCHUNKED_PATH);
    expect(noOpUnchunked?.state).toBe("loaded");
    if (noOpUnchunked?.state === "loaded") {
      expect(noOpUnchunked.bytes).toEqual(E1_VERSION_UNCHUNKED_BYTES);
    }

    const validMiss = e1Data(await querySpecRelations({
      project: fixture.project,
      target: "[PRD]-does_not_exist",
      version: E1_VERSION,
    }), "valid unknown relation query");
    expect(validMiss).toMatchObject({ found: false, edges: [] });

    const historyDiskPath = e1ProjectFile(fixture.project, historyPath);
    const historyBytes = fs.readFileSync(historyDiskPath);
    fs.writeFileSync(historyDiskPath, "{not valid history", "utf8");
    const badHistory = await readSpecSnapshot({ project: fixture.project, version });
    expect(badHistory.ok).toBe(false);
    if (!badHistory.ok) expect(badHistory.code).toBe("SOURCE_INVALID");
    fs.writeFileSync(historyDiskPath, historyBytes);

    const configPath = e1ProjectFile(fixture.project, "project-docs/.meta/config.yaml");
    const configBytes = fs.readFileSync(configPath);
    fs.writeFileSync(configPath, "bad: [unclosed\n", "utf8");
    const badConfigQuery = await querySpecRelations({
      project: fixture.project,
      target: "[FSD]-widget:engine",
      version: E1_VERSION,
    });
    expect(badConfigQuery.ok).toBe(false);
    if (!badConfigQuery.ok) expect(badConfigQuery.code).toBe("CONFIG_UNREADABLE");
    fs.writeFileSync(configPath, configBytes);

    const workingTddPath = e1ProjectFile(
      fixture.project,
      `${versionRoot}/tdd/[TDD]-widget.md`,
    );
    const workingTddBytes = fs.readFileSync(workingTddPath);
    fs.rmSync(workingTddPath);
    const missingWorking = await readSpecSnapshot({ project: fixture.project, version });
    expect(missingWorking.ok).toBe(false);
    if (!missingWorking.ok) expect(missingWorking.code).toBe("SOURCE_MISSING");
    const baselineStillPresent = e1Data(await readSpecSnapshot({
      project: fixture.project,
      version: { kind: "baseline" },
    }), "baseline remains independently readable");
    expect(baselineStillPresent.chunks.some((chunk) => chunk.id === "[TDD]-widget")).toBe(true);
    const missingQuery = await querySpecRelations({
      project: fixture.project,
      target: "[TDD]-widget",
      version: E1_VERSION,
    });
    expect(missingQuery.ok).toBe(false);
    fs.writeFileSync(workingTddPath, workingTddBytes);

    fs.appendFileSync(
      workingTddPath,
      "\n<!-- @id:[TDD]-widget -->\n## Duplicate source\n",
      "utf8",
    );
    const malformed = await readSpecSnapshot({ project: fixture.project, version });
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.code).toBe("SPEC_INVALID");
    const malformedQuery = await querySpecRelations({
      project: fixture.project,
      target: "[TDD]-widget",
      version: E1_VERSION,
    });
    expect(malformedQuery.ok).toBe(false);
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
        index: e1Data(await readEffectiveIndex({ project, version }), "read the confirmed /2 index"),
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
      const readIndex = (selectedVersion = version) => readEffectiveIndex({ project, version: selectedVersion });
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
      expect(changed.value.original).toEqual(initial.value.original);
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
          expect(e1Data(await readIndex(parent), "the original bound index remains readable")).toEqual(initial.value.original);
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
