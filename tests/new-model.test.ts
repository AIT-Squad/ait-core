// [TDD]-new_model_tests — new_model 域三个制品（model-manager/validator/codegen）的集成验收。
// 覆盖 [FSD]-ait-core-new_model:TEST 全部验收条款及 v0.10/v0.12 生产路径回归。
// 约束：每个用例在 os.tmpdir() 下自建 project-docs 骨架与版本工作区（init 语义由
// 测试手工搭骨架替代），用例间零共享状态；全流程用例按 phase 机顺序推进；
// 内联文档文本一律用行数组 join，避免 ``` 围栏与 @id 注释自嵌套。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import fsDefault from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

import { executeOperation } from "../src/api/operations.js";
import type { Decision, EvolutionDiscussionResult, GraphChanges, LayerConfirmResult } from "../src/api/types.js";

import type { ProjectRoot } from "../src/foundation/root.js";
import * as atomicIo from "../src/foundation/io.js";
import { loadModel, loadYaml, saveModel } from "../src/foundation/yaml.js";
import {
  ChangeRecordSchema,
  SpecGraphSchema,
  VersionIndexSchema,
  VersionMetaSchema,
  encodeIndexedGraph,
  hashChangeBatch,
  hashSnapshot,
  type IndexedView,
  type Specs,
} from "../src/doc-model/schemas.js";
import { IndexManager } from "../src/indexing/index-manager.js";
import {
  CombinedView,
  SpecGraphStore,
  combinedView,
  emptySpecState,
  type Edge,
  type EdgeRel,
  type SpecNode,
} from "../src/specgraph/graph-model.js";
import {
  NewModelManager,
  applyLayerDecision,
  confirmLayer,
  proposeEvidenceInvalidations,
  readLayerLifecycleView,
  readLayerCommandContext,
  readPendingLayerImpacts,
  reopenLayer,
  reviewLayer,
  type Applied,
  type ApplyLayerDecisionInput,
  type CreateResult,
  type DecomposeResult,
  type Discussion,
  type EvidenceInvalidationPlan,
  type LayerConfirmation,
  type SpecScope,
} from "../src/new-model/model-manager.js";
import {
  checkEdgeWrite,
  normalizeTargetFile,
  scanContentRelations,
  scanPrdRequirementContract,
  validateInvariants,
  validateSpec,
  validateTargetFileUniqueness,
  type Violation,
} from "../src/new-model/validator.js";
import {
  buildDiscussionInput,
  codegenPrepare,
  CodegenError,
  createCodegenReadSession,
} from "../src/new-model/codegen.js";
import { parseFile, readChunk } from "../src/doc-model/chunk-parser.js";
import { prepareDelivery } from "../src/orchestration/context-delivery.js";
import { planArtifactReuses, registerGenerationReceipt, resolveRetiringBeforeSnapshot } from "../src/orchestration/generation-receipts.js";
import type * as Foundation from "../src/foundation/types.js";
import type * as Protocol from "../src/protocol/types.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { queryImpact } from "../src/specgraph/queries.js";
import * as specProposals from "../src/specgraph/model.js";
import * as specQueries from "../src/specgraph/queries.js";
import * as discussionSources from "../src/context/sources.js";
import * as interfaceReviews from "../src/evidence/interface-review.js";
import {
  VersionManager,
  openVersion,
  readMigrationPreflight,
  readVersionSnapshot,
  readLayerSource,
  readLayerWorkingState,
  type LayerWorkingState,
} from "../src/versioning/version-manager.js";
import { versionMerge } from "../src/versioning/merge-engine.js";
import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";
import { writeRepositories } from "../src/init/repository-config.js";
import {
  buildInterfaceReviewContext,
  evaluateInterfaceReview,
  readInterfaceReviewRecords,
  type InterfaceReviewCheck,
  type InterfaceReviewContext,
  type InterfaceReviewItem,
  type InterfaceReviewSubmission,
  type ReviewAnchor,
  type ReviewScenario,
} from "../src/evidence/interface-review.js";
import {
  bindSources,
  proposeRecord,
  readRecords,
  type Record as EvidenceRecord,
} from "../src/evidence/registry.js";

// ---------------------------------------------------------------------------
// 临时项目骨架
// ---------------------------------------------------------------------------

const VERSION = "v0.3";

let tmpDirs: string[] = [];
let e4BirthFixtureActive = false;
let e4BirthFixtureTimedOut = false;

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-new-model-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async (context) => {
  if (e4BirthFixtureActive && context.task.result?.errors?.some((error) => /timed out|timeout of/i.test(error.message))) {
    e4BirthFixtureTimedOut = true;
  }
  if (e4BirthFixtureTimedOut) return;
  vi.restoreAllMocks();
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

/** 搭建空 project-docs 骨架（docs/{prd,fsd,tdd} + .meta/versions），返回 ProjectRoot。 */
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
    path.join(meta, "versions"),
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return { cwd: base, root: pd, docs, meta };
}

/** 空基线 + 活动版本 v0.3（phase=empty），返回 manager。 */
function makeProject(): { root: ProjectRoot; mgr: NewModelManager } {
  const root = makeRoot();
  activateVersion(root);
  return { root, mgr: new NewModelManager(root) };
}

/** 手工活化版本（替代 init/create version 语义）。 */
function activateVersion(root: ProjectRoot): void {
  saveModel(path.join(root.meta, "versions", `${VERSION}.yaml`), {
    version: VERSION,
    created_at: new Date().toISOString(),
    merged_at: null,
    owner: null,
    changes: [],
    dependencies: {
      based_on: null,
      conflicts_with: [],
      merge_after: [],
    },
    snapshot: null,
    phase: "empty",
    title: null,
    prd_locked: false,
    impl_locked: false,
    docs_commit: null,
    code_base: null,
    code_result: null,
    confirmed_plan: null,
    revert_anchor: null,
    recovery_journal: null,
    historical_anchor_repairs: [],
  });
}

/** 写 baseline docs 文件：key 为相对 docs 的路径，value 为行数组。 */
function writeDocs(root: ProjectRoot, files: Record<string, string[]>): void {
  for (const [rel, lines] of Object.entries(files)) {
    const abs = path.join(root.docs, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `${lines.join("\n")}\n`, "utf-8");
  }
}

/** baseline 图与索引重建（空 docs 亦合法）。 */
function syncBaseline(root: ProjectRoot): void {
  new IndexManager(root).rebuildBaseline();
  new SpecGraphStore(root).sync();
}

/** 版本工作区某层文件清单（目录不存在视为空——零落盘断言用）。 */
function versionFiles(root: ProjectRoot, layer: string): string[] {
  const dir = path.join(root.root, "versions", VERSION, layer);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort();
}

/** 讨论背景结果的令牌提取（模式窄化）。 */
function tokenOf(res: CreateResult | DecomposeResult): string {
  if (res.mode !== "discussion-context") {
    throw new Error(`期望 discussion-context，实际 ${res.mode}`);
  }
  return res.context_token;
}

/** 异步错误码断言。 */
async function expectErrCode(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toMatchObject({ code });
}

/** 同步错误码断言。 */
function expectThrowCode(fn: () => unknown, code: string): unknown {
  try {
    fn();
  } catch (err) {
    expect((err as { code?: unknown }).code).toBe(code);
    return err;
  }
  throw new Error(`期望抛出 code=${code}，实际未抛出`);
}

/** 组合视图边存在断言。 */
function hasEdge(
  view: CombinedView,
  src: string,
  dst: string,
  rel: EdgeRel,
): boolean {
  return view.edgesFrom(src, rel).some((e) => e.dst === dst);
}

// ---------------------------------------------------------------------------
// 内联文档文本（行数组 join，避免围栏/@id 自嵌套）
// ---------------------------------------------------------------------------

const PRD_DOC = [
  "<!-- @id:[PRD]-demo -->",
  "## demo 产品 PRD",
  "",
  "### 概述",
  "demo 概述文本。",
].join("\n");

const FSD_ROOT_DOC = [
  "<!-- @id:[FSD]-demo -->",
  "## demo 域功能分解根",
  "",
  "### 功能描述",
  "demo 域描述。",
].join("\n");

function tddDoc(id: string, targetFile: string): string {
  return [
    `<!-- @id:${id} -->`,
    `## ${id} TDD`,
    "",
    "```yaml",
    `target_file: ${targetFile}`,
    "```",
    "",
    "### 技术栈",
    "TypeScript。",
  ].join("\n");
}


/** 对受管目录的存在性和原始文件字节快照，覆盖新文件与新目录回滚。 */
function treeSnapshot(root: ProjectRoot): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name);
      const rel = path.relative(root.root, file).split(path.sep).join("/");
      if (entry.isDirectory()) {
        result[rel + "/"] = "directory";
        visit(file);
      } else {
        result[rel] = fs.readFileSync(file).toString("base64");
      }
    }
  };
  visit(root.root);
  return result;
}

function versionFile(root: ProjectRoot, file: string): string {
  return path.join(root.root, "versions", VERSION, file);
}

function fsdFixture(
  id = "[FSD]-alpha",
  declarations: Record<string, string[]> = {},
  splits = ["splitA", "splitB", "TEST"],
): string {
  return ["<!-- @id:" + id + " -->", "## 功能根", "根契约。", ...splits.flatMap((split) => [
    "", "<!-- @id:" + id + ":" + split + " -->", "## " + split,
    ...(declarations[split] === undefined ? [] : ["```yaml", ...declarations[split]!, "```"]),
    split + " 功能正文。",
  ])].join("\n");
}

const PRD_REQUIREMENTS = [PRD_DOC, ...["req1", "req2"].map((id) => [
  "", "<!-- @id:[PRD]-demo:" + id + " -->", "## " + id,
  "**用户故事:** 作为开发者，我希望能力符合契约，以便可靠集成。",
  "#### 验收标准", "1. WHEN 调用能力 THEN 系统 SHALL 返回约定结果。",
].join("\n"))].join("\n");

async function advanceToPrdConfirm(mgr: NewModelManager): Promise<void> {
  await mgr.createDocument("prd", "[PRD]-demo", { content: PRD_REQUIREMENTS, skipContext: true });
  mgr.confirmLayer("prd");
}

function baselineEdges(root: ProjectRoot, edges: Array<[string, string, EdgeRel]>): void {
  const graph = new SpecGraphStore(root).load();
  const uri = (id: string): string => {
    const node = graph.specs.find((item) => item.chunk_id === id);
    if (node === undefined) throw new Error("测试夹具缺少节点 " + id);
    return node.uri;
  };
  for (const [src, dst, rel] of edges) {
    graph.edges.push({ src: uri(src), dst: uri(dst), rel, weight: 1,
      metadata: { source: rel === "depends_on" || (rel === "derives" && src.includes(":"))
        ? "fsd-declaration" : "new-model-cli" } });
  }
  saveModel(path.join(root.meta, "specgraph.yaml"), graph);
}
/** 推进到 fsd-confirm（prd/fsd 各一篇写入并 confirm）。 */
async function advanceToFsdConfirm(mgr: NewModelManager): Promise<void> {
  await mgr.createDocument("prd", "[PRD]-demo", {
    content: PRD_DOC,
    skipContext: true,
  });
  mgr.confirmLayer("prd");
  await mgr.createDocument("fsd", "[FSD]-demo", {
    content: `${FSD_ROOT_DOC}

<!-- @id:[FSD]-demo:svc -->
## svc split
服务能力。`,
    parent: "[PRD]-demo",
    skipContext: true,
  });
  mgr.confirmLayer("fsd");
}

// ---------------------------------------------------------------------------
// 全流程（:TEST 第 1 条）
// ---------------------------------------------------------------------------

describe("全流程", () => {
  let root: ProjectRoot;
  let mgr: NewModelManager;

  beforeEach(() => {
    ({ root, mgr } = makeProject());
  });

  it("背景+令牌→写入→confirm→下层 create 的相位链；四出生地建边；正文零关系残留", async () => {
    // 1. prd create 无内容 → 讨论背景 + 令牌（零写入）
    const prdCtx = await mgr.createDocument("prd", "[PRD]-demo", {});
    expect(prdCtx.mode).toBe("discussion-context");
    if (prdCtx.mode !== "discussion-context") throw new Error("unreachable");
    expect(prdCtx.context_token).toMatch(/^ctx-v1\.[0-9a-f]{64}$/);
    expect(prdCtx.background).toContain("[PRD]-demo");
    expect(versionFiles(root, "prd")).toEqual([]);

    // 2. 带内容 + 令牌写入 → 版本工作区落盘，phase 推进 prd-creating
    const prdWritten = await mgr.createDocument("prd", "[PRD]-demo", {
      content: PRD_DOC,
      contextToken: prdCtx.context_token,
    });
    expect(prdWritten.mode).toBe("written");
    if (prdWritten.mode !== "written") throw new Error("unreachable");
    expect(prdWritten.phase).toBe("prd-creating");
    expect(versionFiles(root, "prd")).toEqual(["[PRD]-demo.md"]);

    // 3. 下层未 confirm 上层时拒绝：phase=prd-creating 时 fsd create → PRD_NOT_CONFIRMED 零落盘
    await expectErrCode(
      mgr.createDocument("fsd", "[FSD]-alpha", {
        content: fsdFixture("[FSD]-alpha"),
        skipContext: true,
      }),
      "PRD_NOT_CONFIRMED",
    );
    expect(versionFiles(root, "fsd")).toEqual([]);

    // 4. prd confirm → prd-confirm
    expect(mgr.confirmLayer("prd")).toMatchObject({
      version: VERSION,
      phase: "prd-confirm",
    });

    // 5. fsd create --parent（带 depends_on 声明块）：derives 随 --parent 出生、
    //    depends_on 随声明块出生、声明块剥离（正文零关系残留）
    const fsdCtx = await mgr.createDocument("fsd", "[FSD]-alpha", {
      parent: "[PRD]-demo",
    });
    const fsdContent = [
      "<!-- @id:[FSD]-alpha -->",
      "## alpha 域功能分解根",
      "",
      "### 功能描述",
      "alpha 域描述。",
      "",
      "<!-- @id:[FSD]-alpha:svc -->",
      "## svc split",
      "",
      "```yaml",
      "depends_on: [lib]",
      "```",
      "",
      "### 功能描述",
      "svc 功能描述。",
      "",
      "<!-- @id:[FSD]-alpha:lib -->",
      "## lib split",
      "",
      "### 功能描述",
      "lib 功能描述。",
    ].join("\n");
    const fsdWritten = await mgr.createDocument("fsd", "[FSD]-alpha", {
      content: fsdContent,
      parent: "[PRD]-demo",
      contextToken: tokenOf(fsdCtx),
    });
    expect(fsdWritten.mode).toBe("written");
    if (fsdWritten.mode !== "written") throw new Error("unreachable");
    expect(fsdWritten.phase).toBe("fsd-creating");
    expect(
      hasEdge(
        combinedView(root, VERSION),
        "[PRD]-demo",
        "[FSD]-alpha",
        "derives",
      ),
    ).toBe(true);
    expect(
      hasEdge(
        combinedView(root, VERSION),
        "[FSD]-alpha:svc",
        "[FSD]-alpha:lib",
        "depends_on",
      ),
    ).toBe(true);
    const fsdText = fs.readFileSync(
      path.join(root.root, "versions", VERSION, "fsd", "[FSD]-alpha.md"),
      "utf-8",
    );
    expect(fsdText).not.toContain("depends_on");
    expect(fsdText).toContain("@id:[FSD]-alpha:svc");

    // 6. decompose：FSD split → 子 FSD 根，decomposes 边随拆分出生
    const decompCtx = await mgr.decompose("[FSD]-alpha:svc", "[FSD]-alpha-svc", {});
    const childDoc = [
      "<!-- @id:[FSD]-alpha-svc -->",
      "## alpha-svc FSD 根",
      "",
      "### 功能描述",
      "子域描述。",
      "",
      "<!-- @id:[FSD]-alpha-svc:impl -->",
      "## impl split",
      "实现子域能力。",
    ].join("\n");
    const decompWritten = await mgr.decompose("[FSD]-alpha:svc", "[FSD]-alpha-svc", {
      content: childDoc,
      contextToken: tokenOf(decompCtx),
    });
    expect(decompWritten.mode).toBe("written");
    if (decompWritten.mode !== "written") throw new Error("unreachable");
    expect(decompWritten.rel).toBe("decomposes");
    expect(
      hasEdge(
        combinedView(root, VERSION),
        "[FSD]-alpha:svc",
        "[FSD]-alpha-svc",
        "decomposes",
      ),
    ).toBe(true);

    // 7. tdd create 需 fsd-confirm：当前 phase=fsd-creating → FSD_NOT_CONFIRMED 零落盘
    await expectErrCode(
      mgr.createDocument("tdd", "[TDD]-svc", {
        content: tddDoc("[TDD]-svc", "src/svc.ts"),
        parent: "[FSD]-alpha-svc:impl",
        skipContext: true,
      }),
      "FSD_NOT_CONFIRMED",
    );
    expect(versionFiles(root, "tdd")).toEqual([]);

    // 8. fsd confirm → tdd create --parent：details 边随创建出生
    expect(mgr.confirmLayer("fsd")).toMatchObject({
      version: VERSION,
      phase: "fsd-confirm",
    });
    const tddCtx = await mgr.createDocument("tdd", "[TDD]-svc", {
      parent: "[FSD]-alpha-svc:impl",
    });
    const tddWritten = await mgr.createDocument("tdd", "[TDD]-svc", {
      content: tddDoc("[TDD]-svc", "src/svc.ts"),
      parent: "[FSD]-alpha-svc:impl",
      contextToken: tokenOf(tddCtx),
    });
    expect(tddWritten.mode).toBe("written");
    if (tddWritten.mode !== "written") throw new Error("unreachable");
    expect(tddWritten.phase).toBe("tdd-creating");
    expect(
      hasEdge(
        combinedView(root, VERSION),
        "[FSD]-alpha-svc:impl",
        "[TDD]-svc",
        "details",
      ),
    ).toBe(true);
    expect(versionFiles(root, "tdd")).toEqual(["[TDD]-svc.md"]);

    // 9. tdd confirm → tdd-confirm；版本工作区三层齐备
    expect(mgr.confirmLayer("tdd")).toMatchObject({
      version: VERSION,
      phase: "tdd-confirm",
    });
    expect(versionFiles(root, "fsd")).toEqual([
      "[FSD]-alpha-svc.md",
      "[FSD]-alpha.md",
    ]);

    // 10. 四种关系边随创建原子出生且正文零关系残留（全部版本工作区文档过残留扫描）
    const view = combinedView(root, VERSION);
    expect(hasEdge(view, "[PRD]-demo", "[FSD]-alpha", "derives")).toBe(true);
    expect(
      hasEdge(view, "[FSD]-alpha:svc", "[FSD]-alpha-svc", "decomposes"),
    ).toBe(true);
    expect(hasEdge(view, "[FSD]-alpha-svc:impl", "[TDD]-svc", "details")).toBe(true);
    expect(
      hasEdge(view, "[FSD]-alpha:svc", "[FSD]-alpha:lib", "depends_on"),
    ).toBe(true);
    for (const layer of ["prd", "fsd", "tdd"] as const) {
      for (const name of versionFiles(root, layer)) {
        const text = fs.readFileSync(
          path.join(root.root, "versions", VERSION, layer, name),
          "utf-8",
        );
        expect(scanContentRelations(text, layer)).toEqual([]);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// FSD yaml 声明（v0.6 新增）
// ---------------------------------------------------------------------------

describe("FSD yaml 声明", () => {
  let root: ProjectRoot;
  let mgr: NewModelManager;

  beforeEach(() => {
    ({ root, mgr } = makeProject());
  });

  it("基础建边与剥离：围栏外 yaml 块建 fsd-declaration 边并从版本工作区剥离", async () => {
    // 准备：prd 已 confirm，含需求 split 作为 derives 目标
    const prdWithReq = [
      "<!-- @id:[PRD]-demo -->",
      "## demo 产品 PRD",
      "",
      "### 概述",
      "demo 概述文本。",
      "",
      "<!-- @id:[PRD]-demo:req1 -->",
      "## req1 需求",
      "",
      "**用户故事:** 作为用户，我希望功能可用。",
      "",
      "### 验收标准",
      "1. 功能按契约工作。",
    ].join("\n");
    await mgr.createDocument("prd", "[PRD]-demo", {
      content: prdWithReq,
      skipContext: true,
    });
    mgr.confirmLayer("prd");

    // FSD 内容：根 + splitA（含 derives + depends_on 声明）+ splitB（无声明）
    const fsdContent = [
      "<!-- @id:[FSD]-alpha -->",
      "## alpha 域功能分解根",
      "",
      "### 功能描述",
      "alpha 域描述。",
      "",
      "<!-- @id:[FSD]-alpha:splitA -->",
      "## splitA split",
      "",
      "```yaml",
      "derives: [\"[PRD]-demo:req1\"]",
      "depends_on: [splitB]",
      "```",
      "",
      "### 功能描述",
      "splitA 功能描述。",
      "",
      "<!-- @id:[FSD]-alpha:splitB -->",
      "## splitB split",
      "",
      "### 功能描述",
      "splitB 功能描述。",
    ].join("\n");

    await mgr.createDocument("fsd", "[FSD]-alpha", {
      content: fsdContent,
      parent: "[PRD]-demo",
      skipContext: true,
    });

    const view = combinedView(root, VERSION);

    // 断言 derives 边：req1 ─derives──▶ splitA（PRD chunk 为 src，与 --parent 根边同向）
    const derivesEdge = view
      .edgesTo("[FSD]-alpha:splitA", "derives")
      .find((e) => e.src === "[PRD]-demo:req1");
    expect(derivesEdge).toBeDefined();
    expect(derivesEdge?.metadata?.source).toBe("fsd-declaration");

    // 断言 depends_on 边：splitA → splitB（短名解析为 [FSD]-alpha:splitB）
    const dependsEdge = view
      .edgesFrom("[FSD]-alpha:splitA", "depends_on")
      .find((e) => e.dst === "[FSD]-alpha:splitB");
    expect(dependsEdge).toBeDefined();
    expect(dependsEdge?.metadata?.source).toBe("fsd-declaration");

    // 断言版本工作区文件不含 yaml 声明块（已剥离）
    const fsdText = fs.readFileSync(
      path.join(root.root, "versions", VERSION, "fsd", "[FSD]-alpha.md"),
      "utf-8",
    );
    expect(fsdText).not.toContain("derives:");
    expect(fsdText).not.toContain("depends_on:");
    expect(fsdText).toContain("@id:[FSD]-alpha:splitA");
    expect(fsdText).toContain("splitA 功能描述");
  });

  it("owned-scope reconcile：未涉及 split 的 fsd-declaration 边保留", async () => {
    // 准备：prd 已 confirm，含两个需求 split
    const prdContent = [
      "<!-- @id:[PRD]-demo -->",
      "## demo 产品 PRD",
      "",
      "### 概述",
      "demo 概述文本。",
      "",
      "<!-- @id:[PRD]-demo:req1 -->",
      "## req1 需求",
      "",
      "**用户故事:** 作为用户，我希望 req1 可用。",
      "",
      "### 验收标准",
      "1. req1 按契约工作。",
      "",
      "<!-- @id:[PRD]-demo:req2 -->",
      "## req2 需求",
      "",
      "**用户故事:** 作为用户，我希望 req2 可用。",
      "",
      "### 验收标准",
      "1. req2 按契约工作。",
    ].join("\n");
    await mgr.createDocument("prd", "[PRD]-demo", {
      content: prdContent,
      skipContext: true,
    });
    mgr.confirmLayer("prd");

    // 第一次写入：splitA 声明 derives req1
    const fsdV1 = [
      "<!-- @id:[FSD]-alpha -->",
      "## alpha 域功能分解根",
      "",
      "### 功能描述",
      "alpha 域描述。",
      "",
      "<!-- @id:[FSD]-alpha:splitA -->",
      "## splitA split",
      "",
      "```yaml",
      "derives: [\"[PRD]-demo:req1\"]",
      "```",
      "",
      "### 功能描述",
      "splitA 功能描述。",
      "",
      "<!-- @id:[FSD]-alpha:splitB -->",
      "## splitB split",
      "",
      "### 功能描述",
      "splitB 功能描述。",
    ].join("\n");

    await mgr.createDocument("fsd", "[FSD]-alpha", {
      content: fsdV1,
      parent: "[PRD]-demo",
      skipContext: true,
    });

    let view = combinedView(root, VERSION);
    expect(
      hasEdge(view, "[PRD]-demo:req1", "[FSD]-alpha:splitA", "derives"),
    ).toBe(true);

    // 第二次写入：splitB 声明 derives req2（未涉及 splitA）
    const fsdV2 = [
      "<!-- @id:[FSD]-alpha -->",
      "## alpha 域功能分解根",
      "",
      "### 功能描述",
      "alpha 域描述。",
      "",
      "<!-- @id:[FSD]-alpha:splitB -->",
      "## splitB split",
      "",
      "```yaml",
      "derives: [\"[PRD]-demo:req2\"]",
      "```",
      "",
      "### 功能描述",
      "splitB 功能描述。",
    ].join("\n");

    await mgr.createDocument("fsd", "[FSD]-alpha", {
      content: fsdV2,
      action: "modify",
      skipContext: true,
    });

    view = combinedView(root, VERSION);
    // 断言 splitA→req1 边仍存在（reconcile 保留）
    expect(
      hasEdge(view, "[PRD]-demo:req1", "[FSD]-alpha:splitA", "derives"),
    ).toBe(true);
    // 断言 splitB→req2 边新增
    expect(
      hasEdge(view, "[PRD]-demo:req2", "[FSD]-alpha:splitB", "derives"),
    ).toBe(true);
  });

  it("derives 非 PRD 拒绝：yaml 含 derives 目标不是 [PRD]- 开头 → DERIVES_NOT_PRD 零落盘", async () => {
    await mgr.createDocument("prd", "[PRD]-demo", {
      content: PRD_DOC,
      skipContext: true,
    });
    mgr.confirmLayer("prd");

    const badFsd = [
      "<!-- @id:[FSD]-alpha -->",
      "## alpha 域功能分解根",
      "",
      "### 功能描述",
      "alpha 域描述。",
      "",
      "<!-- @id:[FSD]-alpha:split1 -->",
      "## split1 split",
      "",
      "```yaml",
      "derives: [\"[FSD]-other\"]",
      "```",
      "",
      "### 功能描述",
      "split1 功能描述。",
    ].join("\n");

    await expectErrCode(
      mgr.createDocument("fsd", "[FSD]-alpha", {
        content: badFsd,
        parent: "[PRD]-demo",
        skipContext: true,
      }),
      "DERIVES_NOT_PRD",
    );
    expect(versionFiles(root, "fsd")).toEqual([]);
  });

  it("端点不存在：yaml 含不存在的 PRD id → MISSING_ENDPOINT，整树字节不变", async () => {
    await mgr.createDocument("prd", "[PRD]-demo", {
      content: PRD_DOC,
      skipContext: true,
    });
    mgr.confirmLayer("prd");

    const fsdContent = [
      "<!-- @id:[FSD]-alpha -->",
      "## alpha 域功能分解根",
      "",
      "### 功能描述",
      "alpha 域描述。",
      "",
      "<!-- @id:[FSD]-alpha:split1 -->",
      "## split1 split",
      "",
      "```yaml",
      "derives: [\"[PRD]-ghost:req999\"]",
      "```",
      "",
      "### 功能描述",
      "split1 功能描述。",
    ].join("\n");

    const before = treeSnapshot(root);
    await expectErrCode(mgr.createDocument("fsd", "[FSD]-alpha", {
      content: fsdContent,
      parent: "[PRD]-demo",
      skipContext: true,
    }), "MISSING_ENDPOINT");
    expect(treeSnapshot(root)).toEqual(before);

    // 断言图中无幽灵边（以 [FSD]-alpha:split1 为 dst 的 derives 边应为空）
    const view = combinedView(root, VERSION);
    const derivesEdges = view.edgesTo("[FSD]-alpha:split1", "derives");
    expect(
      derivesEdges.filter((e) => e.metadata?.source === "fsd-declaration"),
    ).toEqual([]);
  });

  it("短名解析：同次提交的新 sibling 可解析为 ${parentRoot}:${shortName}", async () => {
    await mgr.createDocument("prd", "[PRD]-demo", {
      content: PRD_DOC,
      skipContext: true,
    });
    mgr.confirmLayer("prd");

    const fsdContent = [
      "<!-- @id:[FSD]-alpha -->",
      "## alpha 域功能分解根",
      "",
      "### 功能描述",
      "alpha 域描述。",
      "",
      "<!-- @id:[FSD]-alpha:splitA -->",
      "## splitA split",
      "",
      "```yaml",
      "depends_on: [splitB]",
      "```",
      "",
      "### 功能描述",
      "splitA 功能描述。",
      "",
      "<!-- @id:[FSD]-alpha:splitB -->",
      "## splitB split",
      "",
      "### 功能描述",
      "splitB 功能描述。",
    ].join("\n");

    await mgr.createDocument("fsd", "[FSD]-alpha", {
      content: fsdContent,
      parent: "[PRD]-demo",
      skipContext: true,
    });

    const view = combinedView(root, VERSION);
    // 短名 "splitB" 解析为 "[FSD]-alpha:splitB"
    expect(
      hasEdge(view, "[FSD]-alpha:splitA", "[FSD]-alpha:splitB", "depends_on"),
    ).toBe(true);

    expect(view.edgesFrom("[FSD]-alpha:splitA", "depends_on").map((e) => e.dst))
      .toEqual(["[FSD]-alpha:splitB"]);
  });

  it("围栏内 yaml 保留：split 含围栏内的 yaml 代码块 → 不剥离、不建边", async () => {
    await mgr.createDocument("prd", "[PRD]-demo", {
      content: PRD_DOC,
      skipContext: true,
    });
    mgr.confirmLayer("prd");

    const fsdContent = [
      "<!-- @id:[FSD]-alpha -->",
      "## alpha 域功能分解根",
      "",
      "### 功能描述",
      "alpha 域描述。",
      "",
      "<!-- @id:[FSD]-alpha:split1 -->",
      "## split1 split",
      "",
      "### 功能描述",
      "split1 功能描述。",
      "",
      "### 示例代码",
      "",
      "````ts",
      "const config = `",
      "```yaml",
      "depends_on: [fake]",
      "```",
      "`;",
      "````",
    ].join("\n");

    await mgr.createDocument("fsd", "[FSD]-alpha", {
      content: fsdContent,
      parent: "[PRD]-demo",
      skipContext: true,
    });

    const view = combinedView(root, VERSION);
    // 围栏内的 yaml 不建边
    const deps = view.edgesFrom("[FSD]-alpha:split1", "depends_on");
    expect(
      deps.filter((e) => e.metadata?.source === "fsd-declaration"),
    ).toEqual([]);

    // 断言版本工作区文件保留围栏内 yaml
    const fsdText = fs.readFileSync(
      path.join(root.root, "versions", VERSION, "fsd", "[FSD]-alpha.md"),
      "utf-8",
    );
    expect(fsdText).toContain("```yaml");
    expect(fsdText).toContain("depends_on: [fake]");
  });

  it("关系 yaml 损坏：FSD_DECLARATION_INVALID，先出现的合法声明也不落盘", async () => {
    const prdContent = [
      "<!-- @id:[PRD]-demo -->",
      "## demo 产品 PRD",
      "",
      "### 概述",
      "demo 概述文本。",
      "",
      "<!-- @id:[PRD]-demo:req1 -->",
      "## req1 需求",
      "",
      "**用户故事:** 作为用户，我希望功能可用。",
      "",
      "### 验收标准",
      "1. 功能按契约工作。",
    ].join("\n");
    await mgr.createDocument("prd", "[PRD]-demo", {
      content: prdContent,
      skipContext: true,
    });
    mgr.confirmLayer("prd");

    const fsdContent = [
      "<!-- @id:[FSD]-alpha -->",
      "## alpha 域功能分解根",
      "",
      "### 功能描述",
      "alpha 域描述。",
      "",
      "<!-- @id:[FSD]-alpha:splitA -->",
      "## splitA split",
      "",
      "```yaml",
      "derives: [\"[PRD]-demo:req1\"]",
      "```",
      "",
      "### 功能描述",
      "splitA 功能描述。",
      "",
      "<!-- @id:[FSD]-alpha:splitB -->",
      "## splitB split",
      "",
      "```yaml",
      "derives: [unclosed bracket",
      "```",
      "",
      "### 功能描述",
      "splitB 功能描述。",
    ].join("\n");

    const before = treeSnapshot(root);
    await expect(mgr.createDocument("fsd", "[FSD]-alpha", {
      content: fsdContent, parent: "[PRD]-demo", skipContext: true,
    })).rejects.toMatchObject({
      code: "FSD_DECLARATION_INVALID",
      message: expect.stringMatching(/fsd\/\[FSD\]-alpha\.md:\d+:\d+.*chunk=\[FSD\]-alpha:splitB/),
    });
    expect(treeSnapshot(root)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// 令牌（:TEST 第 2 条）
// ---------------------------------------------------------------------------

describe("令牌", () => {
  let root: ProjectRoot;
  let mgr: NewModelManager;

  beforeEach(() => {
    ({ root, mgr } = makeProject());
  });

  it("令牌缺失/格式非法 → CONTEXT_TOKEN_INVALID 零落盘", async () => {
    await expectErrCode(
      mgr.createDocument("prd", "[PRD]-demo", { content: PRD_DOC }),
      "CONTEXT_TOKEN_INVALID",
    );
    await expectErrCode(
      mgr.createDocument("prd", "[PRD]-demo", {
        content: PRD_DOC,
        contextToken: "not-a-token",
      }),
      "CONTEXT_TOKEN_INVALID",
    );
    expect(versionFiles(root, "prd")).toEqual([]);
  });

  it("意图不符 → CONTEXT_TOKEN_STALE 零落盘", async () => {
    const otherDoc = [
      "<!-- @id:[PRD]-other -->",
      "## other 产品 PRD",
      "",
      "### 概述",
      "other 概述。",
    ].join("\n");
    const token = tokenOf(await mgr.createDocument("prd", "[PRD]-demo", {}));
    await expectErrCode(
      mgr.createDocument("prd", "[PRD]-other", {
        content: otherDoc,
        contextToken: token,
      }),
      "CONTEXT_TOKEN_STALE",
    );
    expect(versionFiles(root, "prd")).toEqual([]);
  });

  it("背景已变 → CONTEXT_TOKEN_STALE 零落盘", async () => {
    await mgr.createDocument("prd", "[PRD]-demo", {
      content: PRD_DOC,
      skipContext: true,
    });
    mgr.confirmLayer("prd");
    // fsd 层为空时取 s1 令牌（discovery 背景）
    const s1Token = tokenOf(await mgr.createDocument("fsd", "[FSD]-s1", {}));
    // 写入另一个 FSD 改变本层背景（survey 含 s2）
    const s2Doc = [
      "<!-- @id:[FSD]-s2 -->",
      "## s2 域功能分解根",
      "",
      "### 功能描述",
      "s2 描述。",
    ].join("\n");
    await mgr.createDocument("fsd", "[FSD]-s2", {
      content: s2Doc,
      parent: "[PRD]-demo",
      skipContext: true,
    });
    const s1Doc = [
      "<!-- @id:[FSD]-s1 -->",
      "## s1 域功能分解根",
      "",
      "### 功能描述",
      "s1 描述。",
    ].join("\n");
    await expectErrCode(
      mgr.createDocument("fsd", "[FSD]-s1", {
        content: s1Doc,
        contextToken: s1Token,
      }),
      "CONTEXT_TOKEN_STALE",
    );
    expect(versionFiles(root, "fsd")).toEqual(["[FSD]-s2.md"]);
  });

  it("--skip-context 与令牌互斥（USAGE_ERROR）；skip-context 单独使用留审计痕迹", async () => {
    const token = tokenOf(await mgr.createDocument("prd", "[PRD]-demo", {}));
    await expectErrCode(
      mgr.createDocument("prd", "[PRD]-demo", {
        content: PRD_DOC,
        contextToken: token,
        skipContext: true,
      }),
      "USAGE_ERROR",
    );
    expect(versionFiles(root, "prd")).toEqual([]);

    const written = await mgr.createDocument("prd", "[PRD]-demo", {
      content: PRD_DOC,
      skipContext: true,
    });
    expect(written.mode).toBe("written");
    if (written.mode !== "written") throw new Error("unreachable");
    expect(written.audit?.skip_context).toBe(true);
    expect(typeof written.audit?.at).toBe("string");
    expect(versionFiles(root, "prd")).toEqual(["[PRD]-demo.md"]);
  });
});

// ---------------------------------------------------------------------------
// 内容闸与写时门禁（:TEST 第 3 条）——逐条构造违例输入，断言零落盘
// ---------------------------------------------------------------------------

describe("内容闸与写时门禁", () => {
  let root: ProjectRoot;
  let mgr: NewModelManager;

  beforeEach(() => {
    ({ root, mgr } = makeProject());
  });

  it("正文含 @ref 注释 → MARKDOWN_CONTAINS_RELATION 零落盘", async () => {
    const bad = [
      "<!-- @id:[PRD]-demo -->",
      "## demo 产品 PRD",
      "",
      "### 概述",
      "demo 概述文本。",
      "",
      "<!-- @ref:[FSD]-demo -->",
    ].join("\n");
    await expectErrCode(
      mgr.createDocument("prd", "[PRD]-demo", {
        content: bad,
        skipContext: true,
      }),
      "MARKDOWN_CONTAINS_RELATION",
    );
    expect(versionFiles(root, "prd")).toEqual([]);
  });

  it("非 FSD 层正文含 depends_on 声明块 → MARKDOWN_CONTAINS_RELATION 零落盘", async () => {
    const bad = [
      "<!-- @id:[PRD]-demo -->",
      "## demo 产品 PRD",
      "",
      "```yaml",
      "depends_on: [foundation]",
      "```",
      "",
      "### 概述",
      "demo 概述文本。",
    ].join("\n");
    await expectErrCode(
      mgr.createDocument("prd", "[PRD]-demo", {
        content: bad,
        skipContext: true,
      }),
      "MARKDOWN_CONTAINS_RELATION",
    );
    expect(versionFiles(root, "prd")).toEqual([]);
  });

  it("PRD 需求 chunk 缺用户故事 → PRD_REQUIREMENT_CONTRACT_VIOLATION 零落盘", async () => {
    const bad = [
      "<!-- @id:[PRD]-demo -->",
      "## demo 产品 PRD",
      "",
      "### 概述",
      "demo 概述文本。",
      "",
      "<!-- @id:[PRD]-demo:req1 -->",
      "## req1 需求",
      "",
      "只有描述，没有用户故事与验收标准。",
    ].join("\n");
    await expectErrCode(
      mgr.createDocument("prd", "[PRD]-demo", {
        content: bad,
        skipContext: true,
      }),
      "PRD_REQUIREMENT_CONTRACT_VIOLATION",
    );
    expect(versionFiles(root, "prd")).toEqual([]);
  });

  it("TDD 缺 target_file → TDD_TARGET_FILE_REQUIRED 零落盘", async () => {
    await advanceToFsdConfirm(mgr);
    const bad = [
      "<!-- @id:[TDD]-svc -->",
      "## svc TDD",
      "",
      "### 技术栈",
      "TypeScript。",
    ].join("\n");
    await expectErrCode(
      mgr.createDocument("tdd", "[TDD]-svc", {
        content: bad,
        parent: "[FSD]-demo:svc",
        skipContext: true,
      }),
      "TDD_TARGET_FILE_REQUIRED",
    );
    expect(versionFiles(root, "tdd")).toEqual([]);
  });

  it("action=add 命中 baseline 已有 chunk → DUPLICATE_BASELINE_CHUNK 零落盘", async () => {
    writeDocs(root, {
      "prd/[PRD]-base.md": [
        "<!-- @id:[PRD]-base -->",
        "## base 产品 PRD",
        "",
        "### 概述",
        "base 概述。",
      ],
    });
    syncBaseline(root);
    const newDoc = [
      "<!-- @id:[PRD]-base -->",
      "## base 产品 PRD",
      "",
      "### 概述",
      "改写后的 base 概述。",
    ].join("\n");
    await expectErrCode(
      mgr.createDocument("prd", "[PRD]-base", {
        content: newDoc,
        action: "add",
        skipContext: true,
      }),
      "DUPLICATE_BASELINE_CHUNK",
    );
    expect(versionFiles(root, "prd")).toEqual([]);
  });

  it("TDD target_file 归一化后命中 baseline 已有制品 → DUPLICATE_TARGET_FILE 零落盘", async () => {
    setupCodegenBaseline(root);
    await createVersionTdd(root, "add", false);
    const before = treeSnapshot(root);
    await expectErrCode(mgr.createDocument("tdd", "[TDD]-impl2", {
      content: tddDoc("[TDD]-impl2", "./src//impl.ts"), parent: "[FSD]-demo:impl", skipContext: true,
    }), "DUPLICATE_TARGET_FILE");
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("split create 省略 --file 落父根文档（不派生含冒号文件名）", async () => {
    setupCodegenBaseline(root);
    await mgr.createDocument("prd", "[PRD]-demo", {
      content: PRD_REQUIREMENTS, action: "modify", skipContext: true,
    });
    mgr.confirmLayer("prd");
    const before = parseFile(path.join(root.docs, "fsd", "[FSD]-demo.md"), root.root);
    const splitDoc = ["<!-- @id:[FSD]-demo:news -->", "## news split", "新增能力。"].join("\n");
    const written = await mgr.createDocument("fsd", "[FSD]-demo:news", { content: splitDoc, skipContext: true });
    expect(written).toMatchObject({ mode: "written", file: "fsd/[FSD]-demo.md" });
    expect(versionFiles(root, "fsd")).toEqual(["[FSD]-demo.md"]);
    const after = parseFile(versionFile(root, "fsd/[FSD]-demo.md"), root.root);
    expect(after.chunks.map((chunk) => chunk.id)).toEqual([...before.chunks.map((chunk) => chunk.id), "[FSD]-demo:news"]);
    for (const chunk of before.chunks) {
      expect(after.chunks.find((item) => item.id === chunk.id)?.content).toBe(chunk.content);
    }
  });

  it("--file 含冒号 → INVALID_FILE_NAME 零落盘", async () => {
    await expectErrCode(
      mgr.createDocument("prd", "[PRD]-demo", {
        content: PRD_DOC,
        file: "a:b.md",
        skipContext: true,
      }),
      "INVALID_FILE_NAME",
    );
    expect(versionFiles(root, "prd")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 文件合成（FSD 能力契约：按 chunk id 覆盖合成）
// ---------------------------------------------------------------------------

/** 既有 FSD 基线：根 chunk + 3 个 split（共 4 chunk）。 */
const FSD_MULTI_DOC = [
  "<!-- @id:[FSD]-multi -->",
  "## multi 域功能分解根",
  "",
  "### 功能描述",
  "multi 域描述。",
  "",
  "<!-- @id:[FSD]-multi:svc -->",
  "## svc split",
  "",
  "### 功能描述",
  "svc 功能描述。",
  "",
  "<!-- @id:[FSD]-multi:lib -->",
  "## lib split",
  "",
  "### 功能描述",
  "lib 功能描述。",
  "",
  "<!-- @id:[FSD]-multi:store -->",
  "## store split",
  "",
  "### 功能描述",
  "store 功能描述。",
].join("\n");

/** 仅根 chunk 的提交形态。 */
const FSD_MULTI_ROOT_ONLY = [
  "<!-- @id:[FSD]-multi -->",
  "## multi 域功能分解根",
  "",
  "### 功能描述",
  "multi 域描述。",
].join("\n");

const FSD_MULTI_FILE = "[FSD]-multi.md";

/** 双版本激活：活动版本为首个非 merged 版本，故写新版本前先把既有未合并版本置 merged。 */
const COMPOSE_V1 = "v0.3";
const COMPOSE_V2 = "v0.4";

function activateComposeVersion(root: ProjectRoot, version: string): void {
  const metaDir = path.join(root.meta, "versions");
  for (const existing of new IndexManager(root).listVersions()) {
    if (existing === version) continue;
    const p = path.join(metaDir, `${existing}.yaml`);
    const meta = loadModel(p, VersionMetaSchema);
    if (meta.phase === "merged") continue;
    meta.phase = "merged";
    meta.merged_at = new Date().toISOString();
    saveModel(p, meta);
  }
  saveModel(path.join(metaDir, `${version}.yaml`), {
    version,
    created_at: new Date().toISOString(),
    merged_at: null,
    owner: null,
    changes: [],
    dependencies: { based_on: null, conflicts_with: [], merge_after: [] },
    snapshot: null,
    phase: "empty",
    title: null,
    prd_locked: false,
    impl_locked: false,
    docs_commit: null,
    code_base: null,
    code_result: null,
    confirmed_plan: null,
    revert_anchor: null,
    recovery_journal: null,
    historical_anchor_repairs: [],
  });
}

/**
 * 在独立版本里对既有 4-chunk FSD 执行一次 create 提交，返回版本工作区文件路径。
 * 基线取自 docs（版本工作区初始为空），故源文本即含 4 个 chunk 的既有 FSD。
 */
async function composeInto(
  root: ProjectRoot,
  mgr: NewModelManager,
  version: string,
  content: string,
): Promise<string> {
  activateComposeVersion(root, version);
  await mgr.createDocument("prd", "[PRD]-demo", {
    content: PRD_REQUIREMENTS,
    action: "modify",
    skipContext: true,
  });
  mgr.confirmLayer("prd");
  await mgr.createDocument("fsd", "[FSD]-multi", {
    content,
    parent: "[PRD]-demo",
    action: "modify",
    file: FSD_MULTI_FILE,
    skipContext: true,
  });
  const written = path.join(
    root.root,
    "versions",
    version,
    "fsd",
    FSD_MULTI_FILE,
  );
  expect(fs.existsSync(written)).toBe(true);
  return written;
}

describe("文件合成", () => {
  let root: ProjectRoot;
  let mgr: NewModelManager;

  /** 空版本工作区 + 含 4 个 chunk 的既有 FSD 基线。 */
  beforeEach(() => {
    root = makeRoot();
    writeDocs(root, { "prd/[PRD]-demo.md": PRD_REQUIREMENTS.split("\n"), "fsd/[FSD]-multi.md": FSD_MULTI_DOC.split("\n") });
    syncBaseline(root);
    baselineEdges(root, [["[PRD]-demo", "[FSD]-multi", "derives"]]);
    mgr = new NewModelManager(root);
    // 基线索引已含 4 个 chunk：create 的默认 action 会推出 modify（不命中 add 门禁）
    expect(new IndexManager(root).queryBaseline("[FSD]-multi:svc")).not.toBeNull();
  });

  it("完整文档与仅根 chunk 提交字节等价；chunk 数均 4；parseFile 不抛重复 id", async () => {
    // 独立版本 A：仅根 chunk
    const fileA = await composeInto(root, mgr, COMPOSE_V1, FSD_MULTI_ROOT_ONLY);
    const textA = fs.readFileSync(fileA, "utf-8");

    // 独立版本 B：根 + 全部既有 split 的完整文档提交
    const fileB = await composeInto(root, mgr, COMPOSE_V2, FSD_MULTI_DOC);
    const textB = fs.readFileSync(fileB, "utf-8");

    // 两种提交形态落盘字节等价
    expect(textB).toBe(textA);
    expect(Buffer.compare(fs.readFileSync(fileA), fs.readFileSync(fileB))).toBe(0);

    // chunk 数均为 4，且 id 集合与既有基线一致
    expect(() => parseFile(fileA, root.root)).not.toThrow();
    expect(() => parseFile(fileB, root.root)).not.toThrow();
    const parsedA = parseFile(fileA, root.root);
    const parsedB = parseFile(fileB, root.root);
    expect(parsedA.chunks).toHaveLength(4);
    expect(parsedB.chunks).toHaveLength(4);
    const expectedIds = [
      "[FSD]-multi",
      "[FSD]-multi:svc",
      "[FSD]-multi:lib",
      "[FSD]-multi:store",
    ];
    expect(parsedA.chunks.map((c) => c.id)).toEqual(expectedIds);
    expect(parsedB.chunks.map((c) => c.id)).toEqual(expectedIds);
    // 无重复 chunk id（parseFile 本身对重复 id 抛 CHUNK_PARSE_ERROR）
    expect(new Set(parsedA.chunks.map((c) => c.id)).size).toBe(4);
    expect(new Set(parsedB.chunks.map((c) => c.id)).size).toBe(4);
  });

  it("仅根 chunk 提交：既有 split 原样保留、split 正文不变", async () => {
    const fileA = await composeInto(root, mgr, COMPOSE_V1, FSD_MULTI_ROOT_ONLY);
    const parsedA = parseFile(fileA, root.root);
    const baseline = parseFile(
      path.join(root.docs, "fsd", FSD_MULTI_FILE),
      root.root,
    );

    // 仅根 chunk 提交后，既有 3 个 split 仍在且正文逐字不变
    for (const id of [
      "[FSD]-multi:svc",
      "[FSD]-multi:lib",
      "[FSD]-multi:store",
    ]) {
      const after = parsedA.chunks.find((c) => c.id === id);
      const before = baseline.chunks.find((c) => c.id === id);
      expect(after).toBeDefined();
      expect(after?.content).toBe(before?.content);
      expect(after?.heading).toBe(before?.heading);
    }
    // 根 chunk 正文与提交形态一致
    const rootChunk = parsedA.chunks.find((c) => c.id === "[FSD]-multi");
    expect(rootChunk?.content).toBe(FSD_MULTI_ROOT_ONLY);
  });
});

// ---------------------------------------------------------------------------
// validator（:TEST 第 4 条）
// ---------------------------------------------------------------------------

/** 内存节点构造（target_file 经运行期附加，模拟视图携带的 TDD 声明）。 */
function nodeOf(id: string, targetFile?: string): SpecNode {
  const layer = id.startsWith("[PRD]-")
    ? "prd"
    : id.startsWith("[FSD]-")
      ? "fsd"
      : "tdd";
  const base = id.split(":")[0] as string;
  const node: Record<string, unknown> = {
    chunk_id: id,
    type: layer,
    version: "baseline",
    uri: `spec:${layer}:baseline:${id}`,
    title: id,
    file: `${layer}/${base}.md`,
    heading: id,
    summary: null,
  };
  if (targetFile !== undefined) {
    node["target_file"] = targetFile;
  }
  return node as unknown as SpecNode;
}

/** 内存组合视图构造：ids 项为 id 或 [id, target_file]；edges 项为 [src, dst, rel]。 */
function makeView(
  ids: Array<string | [string, string]>,
  edges: Array<[string, string, EdgeRel]>,
): CombinedView {
  const nodes = new Map<string, SpecNode>();
  for (const item of ids) {
    if (Array.isArray(item)) {
      nodes.set(item[0], nodeOf(item[0], item[1]));
    } else {
      nodes.set(item, nodeOf(item));
    }
  }
  const edgeObjs: Edge[] = edges.map(([src, dst, rel]) => ({
    src,
    dst,
    rel,
    metadata: {},
  }));
  return new CombinedView(nodes, edgeObjs);
}

function codesOf(violations: Violation[]): string[] {
  return violations.map((v) => v.code);
}

/** 合法图：PRD 根→FSD 根（derives）、根→split（结构通道）、split→TDD（details）。 */
const LEGAL_IDS: Array<string | [string, string]> = [
  "[PRD]-p",
  "[FSD]-p",
  "[FSD]-p:svc",
  ["[TDD]-svc", "src/svc.ts"],
];
const LEGAL_EDGES: Array<[string, string, EdgeRel]> = [
  ["[PRD]-p", "[FSD]-p", "derives"],
  ["[FSD]-p:svc", "[TDD]-svc", "details"],
];

describe("validator", () => {
  it("合法图零违例；空视图零违例", () => {
    expect(validateInvariants(makeView(LEGAL_IDS, LEGAL_EDGES))).toEqual([]);
    expect(validateInvariants(makeView([], []))).toEqual([]);
  });

  it("PRD 第二 FSD → PRD_FSD_LINK_NOT_UNIQUE", () => {
    const view = makeView(
      [...LEGAL_IDS, "[FSD]-q"],
      [...LEGAL_EDGES, ["[PRD]-p", "[FSD]-q", "derives"]],
    );
    expect(codesOf(validateInvariants(view))).toContain(
      "PRD_FSD_LINK_NOT_UNIQUE",
    );
  });

  it("TDD 第二父 → TDD_MULTI_PARENT", () => {
    const view = makeView(
      [...LEGAL_IDS, "[FSD]-p:svc2"],
      [...LEGAL_EDGES, ["[FSD]-p:svc2", "[TDD]-svc", "details"]],
    );
    expect(codesOf(validateInvariants(view))).toContain("TDD_MULTI_PARENT");
  });

  it("制品撞车（归一化后）→ DUPLICATE_TARGET_FILE", () => {
    const view = makeView(
      [...LEGAL_IDS, ["[TDD]-dup", "./src//svc.ts"]],
      [...LEGAL_EDGES, ["[FSD]-p:svc", "[TDD]-dup", "details"]],
    );
    expect(codesOf(validateInvariants(view))).toContain(
      "DUPLICATE_TARGET_FILE",
    );
  });

  it("幽灵端点 → MISSING_ENDPOINT", () => {
    const view = makeView(LEGAL_IDS, [
      ...LEGAL_EDGES,
      ["[FSD]-p", "[FSD]-ghost", "decomposes"],
    ]);
    expect(codesOf(validateInvariants(view))).toContain("MISSING_ENDPOINT");
  });

  it("孤立 FSD 根没有 TDD 仍是孤儿，真实 PRD 根无需上游", () => {
    const view = makeView([...LEGAL_IDS, "[FSD]-x", "[FSD]-x:stray"], LEGAL_EDGES);
    const codes = codesOf(validateInvariants(view));
    expect(codes).toContain("ORPHAN_CHUNK");
    const orphan = validateInvariants(view).find(
      (v) => v.code === "ORPHAN_CHUNK",
    );
    expect(orphan?.chunkId).toBe("[FSD]-x");
    expect(validateInvariants(makeView(["[PRD]-only"], []))
      .filter((v) => v.code === "ORPHAN_CHUNK")).toEqual([]);
  });

  it("断链（TDD 上溯不可达 PRD）→ TRACE_BROKEN", () => {
    const view = makeView(
      [...LEGAL_IDS, "[FSD]-q", "[FSD]-q:svc", ["[TDD]-qsvc", "src/q.ts"]],
      [...LEGAL_EDGES, ["[FSD]-q:svc", "[TDD]-qsvc", "details"]],
    );
    expect(codesOf(validateInvariants(view))).toContain("TRACE_BROKEN");
  });

  it("树关系成环 → SPEC_CYCLE；depends_on 环不判", () => {
    const cycled = makeView(LEGAL_IDS, [
      ...LEGAL_EDGES,
      ["[FSD]-p:svc", "[FSD]-p", "decomposes"],
    ]);
    expect(codesOf(validateInvariants(cycled))).toContain("SPEC_CYCLE");

    const depCycled = makeView(
      [...LEGAL_IDS, "[FSD]-p:lib"],
      [
        ...LEGAL_EDGES,
        ["[FSD]-p:svc", "[FSD]-p:lib", "depends_on"],
        ["[FSD]-p:lib", "[FSD]-p:svc", "depends_on"],
      ],
    );
    expect(validateInvariants(depCycled)).toEqual([]);
  });

  it("checkEdgeWrite：合法边零违例；幽灵端点；类型/基数/根-split 规则", () => {
    const view = makeView(
      [
        ...LEGAL_IDS,
        "[PRD]-p:r1",
        "[FSD]-p:lib",
        "[FSD]-p:TEST",
        "[FSD]-q",
        "[FSD]-q:zap",
        ["[TDD]-new", "src/new.ts"],
      ],
      LEGAL_EDGES,
    );
    // 合法 depends_on（同父兄弟 split）
    expect(
      checkEdgeWrite(view, "[FSD]-p:svc", "[FSD]-p:lib", "depends_on"),
    ).toEqual([]);
    // 合法 details（FSD split → 无父 TDD）
    expect(
      checkEdgeWrite(view, "[FSD]-p:lib", "[TDD]-new", "details"),
    ).toEqual([]);
    // 幽灵端点
    expect(
      codesOf(checkEdgeWrite(view, "[FSD]-ghost", "[FSD]-p", "derives")),
    ).toContain("MISSING_ENDPOINT");
    // derives 类型非法
    expect(
      codesOf(checkEdgeWrite(view, "[FSD]-p", "[PRD]-p", "derives")),
    ).toContain("INVALID_DERIVES");
    // derives 非法目标：PRD split → FSD 根；任意 PRD → :TEST
    expect(
      codesOf(checkEdgeWrite(view, "[PRD]-p:r1", "[FSD]-p", "derives")),
    ).toContain("DERIVES_ILLEGAL_TARGET");
    expect(
      codesOf(checkEdgeWrite(view, "[PRD]-p", "[FSD]-p:TEST", "derives")),
    ).toContain("DERIVES_ILLEGAL_TARGET");
    // PRD 第二 FSD（已有 derives [PRD]-p→[FSD]-p）
    expect(
      codesOf(checkEdgeWrite(view, "[PRD]-p", "[FSD]-q", "derives")),
    ).toContain("PRD_FSD_LINK_NOT_UNIQUE");
    // details 类型非法
    expect(
      codesOf(checkEdgeWrite(view, "[PRD]-p", "[TDD]-new", "details")),
    ).toContain("INVALID_DETAILS");
    // TDD 第二父（[TDD]-svc 已有 details 父 [FSD]-p:svc）
    expect(
      codesOf(checkEdgeWrite(view, "[FSD]-p:lib", "[TDD]-svc", "details")),
    ).toContain("TDD_MULTI_PARENT");
    // decomposes 类型/形态非法
    expect(
      codesOf(checkEdgeWrite(view, "[TDD]-svc", "[FSD]-p", "decomposes")),
    ).toContain("INVALID_DECOMPOSES_TYPES");
    expect(
      codesOf(checkEdgeWrite(view, "[FSD]-p", "[FSD]-q", "decomposes")),
    ).toContain("INVALID_FSD_DECOMPOSES");
    // depends_on：端点须为同父 FSD split
    expect(
      codesOf(checkEdgeWrite(view, "[PRD]-p", "[FSD]-p:svc", "depends_on")),
    ).toContain("INVALID_DEPENDS_ON_TYPES");
    expect(
      codesOf(checkEdgeWrite(view, "[FSD]-p:svc", "[FSD]-p", "depends_on")),
    ).toContain("DEPENDS_ON_ROOT_CHUNK");
    expect(
      codesOf(checkEdgeWrite(view, "[FSD]-p:svc", "[FSD]-q:zap", "depends_on")),
    ).toContain("DEPENDS_ON_CROSS_LEVEL");
  });

  it("PRD 需求契约三态（合规/缺用户故事/空壳小节）与根豁免", () => {
    const ok = [
      "**用户故事:** 作为用户，我希望系统工作。",
      "",
      "### 验收标准",
      "1. 条目一成立。",
    ].join("\n");
    expect(scanPrdRequirementContract("[PRD]-p:req", ok)).toEqual([]);

    const noStory = ["### 验收标准", "1. 条目一成立。"].join("\n");
    expect(
      codesOf(scanPrdRequirementContract("[PRD]-p:req", noStory)),
    ).toContain("PRD_REQUIREMENT_CONTRACT_VIOLATION");

    const emptySection = [
      "**用户故事:** 作为用户，我希望系统工作。",
      "",
      "### 验收标准",
      "（待补充）",
    ].join("\n");
    expect(
      codesOf(scanPrdRequirementContract("[PRD]-p:req", emptySection)),
    ).toContain("PRD_REQUIREMENT_CONTRACT_VIOLATION");

    // PRD 根 chunk 不受需求契约约束
    expect(scanPrdRequirementContract("[PRD]-p", "任意概述文本。")).toEqual([]);
  });

  it("正文关系残留两类（@ref/@extract 注释、非 FSD 层声明块）；FSD 层声明块豁免", () => {
    const withRef = ["正文。", "<!-- @ref:[FSD]-x -->"].join("\n");
    expect(codesOf(scanContentRelations(withRef, "prd"))).toContain(
      "MARKDOWN_CONTAINS_RELATION",
    );
    const withExtract = ["正文。", "<!-- @extract:src/a.ts -->"].join("\n");
    expect(codesOf(scanContentRelations(withExtract, "tdd"))).toContain(
      "MARKDOWN_CONTAINS_RELATION",
    );
    const withDecl = ["```yaml", "depends_on: [x]", "```"].join("\n");
    expect(codesOf(scanContentRelations(withDecl, "tdd"))).toContain(
      "MARKDOWN_CONTAINS_RELATION",
    );
    expect(scanContentRelations(withDecl, "fsd")).toEqual([]);
    expect(scanContentRelations("干净正文。", "prd")).toEqual([]);
  });

  it("normalizeTargetFile 归一化与 validateTargetFileUniqueness", () => {
    expect(normalizeTargetFile("./src//a.ts")).toBe("src/a.ts");
    expect(normalizeTargetFile("src\\x\\y.ts")).toBe("src/x/y.ts");
    expect(normalizeTargetFile("src/a.ts")).toBe("src/a.ts");

    const dup = makeView(
      [
        ["[TDD]-a", "src/x.ts"],
        ["[TDD]-b", "./src//x.ts"],
      ],
      [],
    );
    expect(codesOf(validateTargetFileUniqueness(dup))).toContain(
      "DUPLICATE_TARGET_FILE",
    );
    const ok = makeView(
      [
        ["[TDD]-a", "src/x.ts"],
        ["[TDD]-b", "src/y.ts"],
      ],
      [],
    );
    expect(validateTargetFileUniqueness(ok)).toEqual([]);
  });
});

describe("v0.10 行内 code span 关系扫描", () => {
  const examples = [
    ["单反引号与中文", "说明 `<!-- @ref:[FSD]-demo -->` 和 `<!-- @extract:src/a.ts -->` 是语法示例。"],
    ["双反引号内含不同长度反引号", "说明 ``单个 `、三个 ``` 与 <!-- @ref:[FSD]-demo --> / <!-- @extract:src/a.ts -->``。"],
    ["三反引号内含单双反引号", "说明 ```单个 `、两个 `` 与 <!-- @ref:[FSD]-demo --> / <!-- @extract:src/a.ts -->```。"],
    ["跨行 span", ["说明 ``中文示例", "<!-- @ref:[FSD]-demo -->", "单个 ` 不闭合 span。", "<!-- @extract:src/a.ts -->", "结束``。"].join("\n")],
    ["CRLF 跨行 span", ["说明 `中文示例", "<!-- @ref:[FSD]-demo -->", "<!-- @extract:src/a.ts -->", "结束`。"].join("\r\n")],
  ];
  const relations = [
    ["未闭合 span", "说明 `未闭合 <!-- @ref:[FSD]-demo -->"],
    ["不同长度不能闭合", "说明 ``未闭合 ` <!-- @extract:src/a.ts -->"],
    ["未闭合 span 的后续行", "说明 `未闭合\n<!-- @ref:[FSD]-demo -->"],
    ["同一行 span 前真实注释", "<!-- @ref:[FSD]-demo --> 说明 `<!-- @extract:src/a.ts -->`。"],
    ["同一行 span 后真实注释", "说明 `<!-- @ref:[FSD]-demo -->`。 <!-- @extract:src/a.ts -->"],
    ["已闭合 span 后续行真实注释", "说明 ``<!-- @extract:src/a.ts -->``。\n<!-- @ref:[FSD]-demo -->"],
  ];
  const cases = (["prd", "fsd", "tdd"] as const).flatMap((layer) => [
    ...examples.map(([label, content]) => ({ layer, label, content: content!, rejected: false })),
    ...relations.map(([label, content]) => ({ layer, label, content: content!, rejected: true })),
  ]);
  it.each(cases)("$layer：$label", ({ layer, content, rejected }) => {
    expect(codesOf(scanContentRelations(content, layer)))
      .toEqual(rejected ? ["MARKDOWN_CONTAINS_RELATION"] : []);
  });

  it.each(["prd", "fsd", "tdd"] as const)("%s 注释语法说明通过真实 create/confirm，span 外注释拒绝且零落盘", async (layer) => {
    const { root, mgr } = makeProject();
    if (layer === "fsd") await advanceToPrdConfirm(mgr);
    if (layer === "tdd") await advanceToFsdConfirm(mgr);
    const id = layer === "prd" ? "[PRD]-demo" : layer === "fsd" ? "[FSD]-alpha" : "[TDD]-chunk_parser";
    const parent = layer === "fsd" ? { parent: "[PRD]-demo" } : layer === "tdd" ? { parent: "[FSD]-demo:svc" } : {};
    const document = layer === "prd" ? PRD_REQUIREMENTS : layer === "fsd" ? fsdFixture()
      : tddDoc(id, "src/doc-model/chunk-parser.ts");
    const notes = examples.map(([, content]) => content!.replace(/\r\n/g, "\n"));
    const content = [document, "### 注释语法说明", ...notes].join("\n\n");
    const invalidLine = relations.find(([label]) => label === "同一行 span 后真实注释")![1]!;
    const contextToken = tokenOf(await mgr.createDocument(layer, id, parent));
    const beforeCreate = treeSnapshot(root);
    await expectErrCode(mgr.createDocument(layer, id, {
      ...parent, content: content + "\n" + invalidLine, contextToken,
    }), "MARKDOWN_CONTAINS_RELATION");
    expect(treeSnapshot(root)).toEqual(beforeCreate);

    expect((await mgr.createDocument(layer, id, { ...parent, content, contextToken })).mode).toBe("written");
    const file = versionFile(root, layer + "/" + id + ".md");
    const stored = fs.readFileSync(file, "utf8");
    for (const note of notes) expect(stored).toContain(note);
    expect(scanContentRelations(stored, layer)).toEqual([]);

    // 仅破坏临时测试副本，验证 confirm 重新执行同一内容门禁。
    fs.writeFileSync(file, stored + "\n" + invalidLine, "utf8");
    const beforeConfirm = treeSnapshot(root);
    expectThrowCode(() => mgr.confirmLayer(layer), "MARKDOWN_CONTAINS_RELATION");
    expect(treeSnapshot(root)).toEqual(beforeConfirm);
    fs.writeFileSync(file, stored, "utf8");
    expect(mgr.confirmLayer(layer)).toMatchObject({
      phase: layer + "-confirm", confirmed: expect.arrayContaining([id]),
    });
    expect(fs.readFileSync(file, "utf8")).toBe(stored);
    expect(new IndexManager(root).queryVersion(VERSION, id)?.state).toBe("committed");
  });
});

// ---------------------------------------------------------------------------
// codegenPrepare（:TEST 第 5 条）
// ---------------------------------------------------------------------------

/** baseline 文档树：PRD 根+需求 split；FSD 根+impl/helper/:TEST split；五个 TDD。 */
const CODEGEN_DOCS: Record<string, string[]> = {
  "prd/[PRD]-demo.md": [
    "<!-- @id:[PRD]-demo -->",
    "## demo 产品 PRD",
    "",
    "### 概述",
    "demo 概述文本。",
    "",
    "<!-- @id:[PRD]-demo:req1 -->",
    "## req1 需求",
    "",
    "**用户故事:** 作为用户，我希望 impl 能力可用。",
    "",
    "### 验收标准",
    "1. impl 能力按契约工作。",
  ],
  "fsd/[FSD]-demo.md": [
    "<!-- @id:[FSD]-demo -->",
    "## demo 域功能分解根",
    "",
    "### 功能描述",
    "demo 域描述。",
    "",
    "<!-- @id:[FSD]-demo:impl -->",
    "## impl split",
    "",
    "### 功能描述",
    "impl 能力。",
    "",
    "<!-- @id:[FSD]-demo:helper -->",
    "## helper split",
    "",
    "### 能力契约",
    "- 提供 helper 接口。",
    "",
    "<!-- @id:[FSD]-demo:TEST -->",
    "## TEST 验收",
    "",
    "### 功能描述",
    "demo 域集成验收。",
  ],
  "tdd/[TDD]-impl.md": tddDoc("[TDD]-impl", "src/impl.ts").split("\n"),
  "tdd/[TDD]-helper.md": tddDoc("[TDD]-helper", "src/helper.ts").split("\n"),
  "tdd/[TDD]-acceptance.md": tddDoc(
    "[TDD]-acceptance",
    "tests/acceptance.test.ts",
  ).split("\n"),
  "tdd/[TDD]-dircase.md": tddDoc("[TDD]-dircase", "src/dir-target").split("\n"),
};

function setupCodegenBaseline(root: ProjectRoot): void {
  writeDocs(root, CODEGEN_DOCS);
  syncBaseline(root);
  baselineEdges(root, [
    ["[PRD]-demo", "[FSD]-demo", "derives"],
    ["[PRD]-demo:req1", "[FSD]-demo:impl", "derives"],
    ["[FSD]-demo:impl", "[FSD]-demo:helper", "depends_on"],
    ["[FSD]-demo:impl", "[TDD]-impl", "details"],
    ["[FSD]-demo:helper", "[TDD]-helper", "details"],
    ["[FSD]-demo:helper", "[TDD]-dircase", "details"],
    ["[FSD]-demo:TEST", "[TDD]-acceptance", "details"],
  ]);
}

async function createVersionTdd(root: ProjectRoot, action: "add" | "modify", confirmed = true) {
  activateVersion(root);
  const mgr = new NewModelManager(root);
  await mgr.createDocument("prd", "[PRD]-demo", {
    content: PRD_REQUIREMENTS, action: "modify", skipContext: true,
  });
  mgr.confirmLayer("prd");
  await mgr.createDocument("fsd", "[FSD]-demo", {
    content: CODEGEN_DOCS["fsd/[FSD]-demo.md"]!.join("\n"),
    parent: "[PRD]-demo", action: "modify", skipContext: true,
  });
  mgr.confirmLayer("fsd");
  const id = action === "add" ? "[TDD]-new" : "[TDD]-impl";
  const target = action === "add" ? "src/new.ts" : "src/updated.ts";
  const content = tddDoc(id, '"' + target + '"') + "\n版本侧修改。";
  await mgr.createDocument("tdd", id, {
    content, action, parent: "[FSD]-demo:impl", skipContext: true,
  });
  if (confirmed) mgr.confirmLayer("tdd");
  return { mgr, id, target, content, file: versionFile(root, "tdd/" + id + ".md") };
}

describe("codegenPrepare", () => {
  let root: ProjectRoot;

  beforeEach(() => {
    root = makeRoot();
    setupCodegenBaseline(root);
  });

  it("普通实现 TDD：上溯全链+依赖契约+selection_reason 齐备，排序稳定，target_file absent", () => {
    const bundle = codegenPrepare(root, null, "[TDD]-impl");
    expect(bundle.tddRoot).toBe("[TDD]-impl");
    expect(bundle.targetFile).toBe("src/impl.ts");
    // 新建场景：target_file 不存在 → absent（正常交付，不带内容）
    expect(bundle.targetState).toBe("absent");
    expect(bundle.targetContent).toBeUndefined();

    // 上溯链：目标 TDD（实现规格）→ details 父（直接开发依据）→ decomposes 父（所属域约束）
    // → derives 上游 PRD 需求 split 与 PRD 根（产品意图），自近及远
    expect(bundle.upstream.map((i) => i.id)).toEqual([
      "[TDD]-impl",
      "[FSD]-demo:impl",
      "[FSD]-demo",
      "[PRD]-demo:req1",
      "[PRD]-demo",
    ]);
    const roles = new Map(bundle.upstream.map((i) => [i.id, i.role]));
    expect(roles.get("[TDD]-impl")).toBe("实现规格");
    expect(roles.get("[FSD]-demo:impl")).toBe("直接开发依据");
    expect(roles.get("[FSD]-demo")).toBe("所属域约束");
    expect(roles.get("[PRD]-demo:req1")).toBe("产品意图");
    expect(roles.get("[PRD]-demo")).toBe("产品意图");
    for (const item of bundle.upstream) {
      expect(item.selectionReason.length).toBeGreaterThan(0);
      expect(item.content.length).toBeGreaterThan(0);
    }

    // 路径 split 的 depends_on 对端收为依赖契约（不广播无关子树）
    expect(bundle.dependencies.map((d) => d.id)).toEqual([
      "[FSD]-demo:helper",
    ]);
    expect(bundle.dependencies[0]?.role).toBe("依赖的对外接口");
    expect(bundle.dependencies[0]?.selectionReason).toContain("depends_on");

    // 排序稳定：重复调用逐项一致
    const again = codegenPrepare(root, null, "[TDD]-impl");
    expect(again.upstream.map((i) => i.id)).toEqual(
      bundle.upstream.map((i) => i.id),
    );
    expect(again.dependencies.map((d) => d.id)).toEqual(
      bundle.dependencies.map((d) => d.id),
    );
  });

  it("target_file 三态互不混同：loaded 带内容；unreadable 不混同 absent", () => {
    fs.mkdirSync(path.join(root.cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(root.cwd, "src", "impl.ts"), "export const x = 1;\n");
    const loaded = codegenPrepare(root, null, "[TDD]-impl");
    expect(loaded.targetState).toBe("loaded");
    expect(loaded.targetContent).toBe("export const x = 1;\n");

    // 存在但读失败（target_file 指向目录）→ unreadable，不带内容、不混同 absent
    fs.mkdirSync(path.join(root.cwd, "src", "dir-target"));
    const unreadable = codegenPrepare(root, null, "[TDD]-dircase");
    expect(unreadable.targetState).toBe("unreadable");
    expect(unreadable.targetContent).toBeUndefined();
  });

  it("TDD 不存在 → TDD_NOT_FOUND；TDD 缺 target_file → TARGET_FILE_MISSING", () => {
    writeDocs(root, { "tdd/[TDD]-notarget.md": ["<!-- @id:[TDD]-notarget -->", "## 无制品声明"] });
    syncBaseline(root);
    expectThrowCode(
      () => codegenPrepare(root, null, "[TDD]-missing"),
      "TDD_NOT_FOUND",
    );
    expectThrowCode(
      () => codegenPrepare(root, null, "[TDD]-notarget"),
      "TARGET_FILE_MISSING",
    );
    expect(
      () => codegenPrepare(root, null, "[TDD]-notarget"),
    ).toThrowError(CodegenError);
  });

  it(":TEST TDD：同父功能 sibling 及其实现 TDD 与承接的 PRD 需求 split 一并收集", () => {
    const bundle = codegenPrepare(root, null, "[TDD]-acceptance");
    // 自身上溯链齐备
    expect(bundle.upstream[0]?.id).toBe("[TDD]-acceptance");
    expect(bundle.upstream.map((i) => i.id)).toContain("[FSD]-demo:TEST");

    // 同父功能 sibling（:impl/:helper）及其实现 TDD 收为相关实现参考
    const refs = bundle.upstream
      .filter((i) => i.role === "相关实现参考")
      .map((i) => i.id);
    expect(refs).toEqual(
      expect.arrayContaining([
        "[FSD]-demo:impl",
        "[FSD]-demo:helper",
        "[TDD]-impl",
        "[TDD]-helper",
      ]),
    );

    // sibling 承接的 PRD 需求 split 收为产品意图
    const intents = bundle.upstream
      .filter((i) => i.role === "产品意图")
      .map((i) => i.id);
    expect(intents).toContain("[PRD]-demo:req1");
    for (const item of bundle.upstream) {
      expect(item.selectionReason.length).toBeGreaterThan(0);
    }
  });

  it("baseline 回退与版本侧优先：自动/显式活动版本读取真实 .md，merged 指向 baseline", async () => {
    const base = codegenPrepare(root, null, "[TDD]-impl");
    expect(base.version).toBeNull();
    expect(base.sourceFile).toBe(path.join(root.docs, "tdd", "[TDD]-impl.md"));
    const active = await createVersionTdd(root, "modify");
    const versioned = codegenPrepare(root, null, active.id);
    expect(versioned).toMatchObject({ version: VERSION, sourceFile: active.file, targetFile: active.target });
    expect(versioned.upstream[0]?.content).toContain("版本侧修改");
    expect(codegenPrepare(root, VERSION, active.id)).toEqual(versioned);
    expect(versioned.upstream.map((item) => item.id)).toEqual(base.upstream.map((item) => item.id));
    expect(versioned.dependencies).toEqual(base.dependencies);
    const metaFile = path.join(root.meta, "versions", VERSION + ".yaml");
    const meta = loadModel(metaFile, VersionMetaSchema);
    saveModel(metaFile, { ...meta, phase: "merged", merged_at: new Date().toISOString() });
    expect(codegenPrepare(root, VERSION, active.id)).toEqual(base);
    expect(codegenPrepare(root, null, active.id)).toEqual(base);
    expectThrowCode(() => codegenPrepare(root, "v404.0", active.id), "VERSION_NOT_FOUND");
  });

});

describe("B0 codegen 请求内读会话", () => {
  let root: ProjectRoot;

  beforeEach(() => {
    root = makeRoot();
    setupCodegenBaseline(root);
  });

  it("同一 session 与旧入口输出完全一致，并保留 Unicode、CRLF、来源与首现顺序", () => {
    const prdFile = path.join(root.docs, "prd", "[PRD]-demo.md");
    const fsdFile = path.join(root.docs, "fsd", "[FSD]-demo.md");
    const tddFile = path.join(root.docs, "tdd", "[TDD]-impl.md");
    const prdText = fs.readFileSync(prdFile, "utf8").replace(/\r?\n/g, "\r\n")
      .replace("demo 概述文本。\r\n", "demo 概述文本。\r\n产品意图：你好，世界 🌏。  \r\n");
    const fsdText = fs.readFileSync(fsdFile, "utf8").replace(/\r?\n/g, "\r\n")
      .replace("impl 能力。\r\n", "impl 能力。\r\n能力契约：保留 CRLF。  \r\n");
    const tddText = fs.readFileSync(tddFile, "utf8").replace(/\r?\n/g, "\r\n") + "\r\n实现规格：完整 Unicode 文本。  \r\n";
    fs.writeFileSync(prdFile, prdText, "utf8");
    fs.writeFileSync(fsdFile, fsdText, "utf8");
    fs.writeFileSync(tddFile, tddText, "utf8");

    const legacy = codegenPrepare(root, null, "[TDD]-impl");
    const session = createCodegenReadSession(root, null);
    const first = session.prepare("[TDD]-impl");
    const second = session.prepare("[TDD]-impl");

    expect(first).toEqual(legacy);
    expect(second).toEqual(first);
    expect(first.sourceFile).toBe(tddFile);
    expect(session.sourceFile("[TDD]-impl", "tdd/[TDD]-impl")).toBe(fs.realpathSync(tddFile));
    expect(first.upstream.map((item) => item.id)).toEqual([
      "[TDD]-impl",
      "[FSD]-demo:impl",
      "[FSD]-demo",
      "[PRD]-demo:req1",
      "[PRD]-demo",
    ]);
    expect(first.dependencies.map((item) => item.id)).toEqual(["[FSD]-demo:helper"]);
    expect(first.upstream.find((item) => item.id === "[TDD]-impl")?.content).toBe(tddText);
    expect(first.upstream.find((item) => item.id === "[FSD]-demo:impl")?.content).toContain("能力契约：保留 CRLF。  \r\n");
    expect(first.upstream.find((item) => item.id === "[PRD]-demo")?.content).toContain("产品意图：你好，世界 🌏。  \r\n");
    expect(first.upstream.find((item) => item.id === "[PRD]-demo:req1")?.selectionReason)
      .toBe("[FSD]-demo:impl 的 derives 对端");
  });

  it("共享来源在 session 内只读一次；多个 prepare 复用缓存但每次刷新各自 target_file", () => {
    fs.mkdirSync(path.join(root.cwd, "src"), { recursive: true });
    const implTarget = path.join(root.cwd, "src", "impl.ts");
    const helperTarget = path.join(root.cwd, "src", "helper.ts");
    fs.writeFileSync(implTarget, "export const impl = 1;\n", "utf8");
    fs.writeFileSync(helperTarget, "export const helper = 1;\n", "utf8");

    const watched = new Set([
      path.resolve(path.join(root.docs, "prd", "[PRD]-demo.md")),
      path.resolve(path.join(root.docs, "fsd", "[FSD]-demo.md")),
      path.resolve(path.join(root.docs, "tdd", "[TDD]-impl.md")),
      path.resolve(path.join(root.docs, "tdd", "[TDD]-helper.md")),
      path.resolve(implTarget),
      path.resolve(helperTarget),
    ]);
    const session = createCodegenReadSession(root, null);
    const reads = new Map<string, number>();
    const originalReadFileSync = fsDefault.readFileSync;
    fsDefault.readFileSync = ((file: fs.PathOrFileDescriptor, options?: unknown) => {
      const resolved = typeof file === "string" || file instanceof URL
        ? path.resolve(file instanceof URL ? file.pathname : file)
        : null;
      if (resolved !== null && watched.has(resolved)) {
        reads.set(resolved, (reads.get(resolved) ?? 0) + 1);
      }
      return originalReadFileSync(file, options as never);
    }) as typeof fsDefault.readFileSync;
    syncBuiltinESMExports();
    try {
      const implFirst = session.prepare("[TDD]-impl");
      fs.writeFileSync(implTarget, "export const impl = 2;\n", "utf8");
      const implSecond = session.prepare("[TDD]-impl");
      const helper = session.prepare("[TDD]-helper");

      expect(implFirst.targetContent).toBe("export const impl = 1;\n");
      expect(implSecond.targetContent).toBe("export const impl = 2;\n");
      expect(helper.targetContent).toBe("export const helper = 1;\n");
      expect(reads.get(path.resolve(path.join(root.docs, "prd", "[PRD]-demo.md")))).toBe(1);
      expect(reads.get(path.resolve(path.join(root.docs, "fsd", "[FSD]-demo.md")))).toBe(1);
      expect(reads.get(path.resolve(path.join(root.docs, "tdd", "[TDD]-impl.md")))).toBe(1);
      expect(reads.get(path.resolve(path.join(root.docs, "tdd", "[TDD]-helper.md")))).toBe(1);
      expect(reads.get(path.resolve(implTarget))).toBe(2);
      expect(reads.get(path.resolve(helperTarget))).toBe(1);
    } finally {
      fsDefault.readFileSync = originalReadFileSync;
      syncBuiltinESMExports();
    }
  });

  it("同一 session 固定规格快照；新 session 看见来源变化与损坏，目标内容不跨 prepare 缓存", () => {
    fs.mkdirSync(path.join(root.cwd, "src"), { recursive: true });
    const target = path.join(root.cwd, "src", "impl.ts");
    const source = path.join(root.docs, "tdd", "[TDD]-impl.md");
    fs.writeFileSync(target, "export const generated = 1;\n", "utf8");

    const oldSource = fs.readFileSync(source, "utf8");
    const session = createCodegenReadSession(root, null);
    const first = session.prepare("[TDD]-impl");
    const changedSource = oldSource + "\n新请求必须看见此规格变化。\n";
    fs.writeFileSync(source, changedSource, "utf8");
    fs.writeFileSync(target, "export const generated = 2;\n", "utf8");

    const sameSession = session.prepare("[TDD]-impl");
    const newSession = createCodegenReadSession(root, null).prepare("[TDD]-impl");
    expect(first.upstream[0]?.content).toBe(oldSource);
    expect(sameSession.upstream[0]?.content).toBe(oldSource);
    expect(sameSession.targetContent).toBe("export const generated = 2;\n");
    expect(newSession.upstream[0]?.content).toBe(changedSource);
    expect(newSession.targetContent).toBe("export const generated = 2;\n");

    fs.writeFileSync(source, changedSource + changedSource, "utf8");
    expect(session.prepare("[TDD]-impl").upstream[0]?.content).toBe(oldSource);
    expectThrowCode(
      () => createCodegenReadSession(root, null).prepare("[TDD]-impl"),
      "CHUNK_PARSE_ERROR",
    );
  });

  it("版本多记录仍由 IndexManager 选最新 committed，而非最后写入记录", async () => {
    const active = await createVersionTdd(root, "modify");
    const indexFile = path.join(root.meta, "chunks-index-" + VERSION + ".yaml");
    const index = loadModel(indexFile, VersionIndexSchema);
    const current = index.chunks.find((entry) => entry.id === active.id);
    if (current === undefined) throw new Error("测试夹具缺少活动 TDD 版本记录");

    const oldFile = "tdd/[TDD]-impl-old";
    const latestFile = "tdd/[TDD]-impl-latest";
    const oldTarget = active.target;
    const latestTarget = active.target;
    fs.writeFileSync(versionFile(root, oldFile + ".md"), tddDoc(active.id, oldTarget) + "\n旧 committed。\n", "utf8");
    fs.writeFileSync(versionFile(root, latestFile + ".md"), tddDoc(active.id, latestTarget) + "\n最新 committed。\n", "utf8");
    index.chunks.push(
      { ...current, file: oldFile, state: "committed", commit_id: "c2" },
      { ...current, file: latestFile, state: "committed", commit_id: "c12" },
      { ...current, file: active.file.slice(0, -3), state: "working", commit_id: null },
    );
    saveModel(indexFile, index);

    const session = createCodegenReadSession(root, VERSION);
    const bundle = session.prepare(active.id);
    expect(bundle.sourceFile).toBe(versionFile(root, latestFile + ".md"));
    expect(bundle.targetFile).toBe(latestTarget);
    expect(bundle.upstream[0]?.content).toContain("最新 committed。");
    expect(session.sourceFile(active.id, latestFile))
      .toBe(fs.realpathSync(versionFile(root, latestFile + ".md")));
  });

  it("session 保留循环与来源错误，不因缓存改写诊断", () => {
    const graphFile = path.join(root.meta, "specgraph.yaml");
    const graph = loadModel(graphFile, SpecGraphSchema);
    const uri = (id: string): string => {
      const node = graph.specs.find((item) => item.chunk_id === id);
      if (node === undefined) throw new Error("测试夹具缺少图节点 " + id);
      return node.uri;
    };
    graph.edges = graph.edges.filter((edge) => !(
      edge.src === uri("[PRD]-demo") && edge.dst === uri("[FSD]-demo") && edge.rel === "derives"
    ));
    graph.edges.push({
      src: uri("[FSD]-demo:impl"),
      dst: uri("[FSD]-demo"),
      rel: "decomposes",
      weight: 1,
      metadata: { source: "test-cycle" },
    });
    saveModel(graphFile, graph);
    expectThrowCode(
      () => createCodegenReadSession(root, null).prepare("[TDD]-impl"),
      "SPEC_CYCLE",
    );

    const missingRoot = makeRoot();
    setupCodegenBaseline(missingRoot);
    fs.unlinkSync(path.join(missingRoot.docs, "tdd", "[TDD]-impl.md"));
    expectThrowCode(
      () => createCodegenReadSession(missingRoot, null).prepare("[TDD]-impl"),
      "CODEGEN_SOURCE_MISSING",
    );
  });
});


describe("v0.10 FSD 声明生产路径", () => {
  it.each([
    ["未知 sibling", "depends_on: [ghost]", "MISSING_ENDPOINT"],
    ["自依赖", "depends_on: [splitA]", "FSD_DECLARATION_INVALID"],
    ["跨文件短名", 'depends_on: ["[FSD]-other:splitB"]', "FSD_DECLARATION_INVALID"],
    ["含冒号短名", 'depends_on: ["bad:name"]', "FSD_DECLARATION_INVALID"],
    ["非法短名", 'depends_on: ["bad name"]', "FSD_DECLARATION_INVALID"],
    ["非数组", "depends_on: splitB", "FSD_DECLARATION_INVALID"],
    ["非字符串项", "depends_on: [123]", "FSD_DECLARATION_INVALID"],
    ["derives 非数组", 'derives: "[PRD]-demo:req1"', "FSD_DECLARATION_INVALID"],
    ["derives 非字符串", "derives: [null]", "FSD_DECLARATION_INVALID"],
    ["损坏 PRD id", 'derives: ["[PRD]-bad id:req"]', "FSD_DECLARATION_INVALID"],
    ["缺失 PRD", 'derives: ["[PRD]-ghost:req"]', "MISSING_ENDPOINT"],
    ["损坏关系 YAML", 'derives: ["[PRD]-demo:req1"', "FSD_DECLARATION_INVALID"],
  ])("%s 在 create/decompose 的真实入口均零落盘", async (_name, declaration, code) => {
    const { root, mgr } = makeProject();
    await advanceToPrdConfirm(mgr);
    const content = fsdFixture("[FSD]-alpha", { splitA: [declaration!] });
    const beforeCreate = treeSnapshot(root);
    await expectErrCode(mgr.createDocument("fsd", "[FSD]-alpha", {
      content, parent: "[PRD]-demo", skipContext: true,
    }), code!);
    expect(treeSnapshot(root)).toEqual(beforeCreate);
    await mgr.createDocument("fsd", "[FSD]-alpha", {
      content: fsdFixture(), parent: "[PRD]-demo", skipContext: true,
    });
    const beforeDecompose = treeSnapshot(root);
    await expectErrCode(mgr.decompose("[FSD]-alpha:splitA", "[FSD]-child", {
      content: fsdFixture("[FSD]-child", { splitA: [declaration!] }), skipContext: true,
    }), code!);
    expect(treeSnapshot(root)).toEqual(beforeDecompose);
  });

  it.each(["derives", "depends_on"] as const)("省略键保留旧边，%s: [] 只清除该类边", async (cleared) => {
    const { root, mgr } = makeProject();
    await advanceToPrdConfirm(mgr);
    await mgr.createDocument("fsd", "[FSD]-alpha", {
      parent: "[PRD]-demo", skipContext: true,
      content: fsdFixture("[FSD]-alpha", {
        splitA: ['derives: ["[PRD]-demo:req1"]', "depends_on: [splitB]"],
        splitB: ['derives: ["[PRD]-demo:req2"]', "depends_on: [splitA]"],
      }),
    });
    const siblingBefore = new IndexManager(root).queryVersion(VERSION, "[FSD]-alpha:splitB");
    const file = versionFile(root, "fsd/[FSD]-alpha.md");
    const siblingContent = parseFile(file, root.root).chunks.find((chunk) => chunk.id === "[FSD]-alpha:splitB")?.content;
    await mgr.createDocument("fsd", "[FSD]-alpha", {
      content: fsdFixture("[FSD]-alpha", {}, ["splitA"]) + "\n更新正文。",
      action: "modify", skipContext: true,
    });
    let view = combinedView(root, VERSION);
    expect(hasEdge(view, "[PRD]-demo:req1", "[FSD]-alpha:splitA", "derives")).toBe(true);
    expect(hasEdge(view, "[FSD]-alpha:splitA", "[FSD]-alpha:splitB", "depends_on")).toBe(true);
    await mgr.createDocument("fsd", "[FSD]-alpha", {
      content: fsdFixture("[FSD]-alpha", { splitA: [cleared + ": []"] }, ["splitA"]),
      action: "modify", skipContext: true,
    });
    view = combinedView(root, VERSION);
    expect(hasEdge(view, "[PRD]-demo:req1", "[FSD]-alpha:splitA", "derives")).toBe(cleared !== "derives");
    expect(hasEdge(view, "[FSD]-alpha:splitA", "[FSD]-alpha:splitB", "depends_on")).toBe(cleared !== "depends_on");
    expect(hasEdge(view, "[PRD]-demo:req2", "[FSD]-alpha:splitB", "derives")).toBe(true);
    expect(hasEdge(view, "[FSD]-alpha:splitB", "[FSD]-alpha:splitA", "depends_on")).toBe(true);
    expect(hasEdge(view, "[PRD]-demo", "[FSD]-alpha", "derives")).toBe(true);
    expect(new IndexManager(root).queryVersion(VERSION, "[FSD]-alpha:splitB")).toEqual(siblingBefore);
    expect(parseFile(file, root.root).chunks.find((chunk) => chunk.id === "[FSD]-alpha:splitB")?.content).toBe(siblingContent);
    expect(fs.readFileSync(file, "utf8")).not.toMatch(/^(derives|depends_on):/m);
  });

  it("混合普通键保留；普通 YAML 与外层围栏内的关系示例逐字保留", async () => {
    const { root, mgr } = makeProject();
    await advanceToPrdConfirm(mgr);
    const ordinary = ["\u0060\u0060\u0060yaml", "mode: exact", "nested:", "  depends_on: example-data", "\u0060\u0060\u0060"].join("\n");
    const example = ["\u0060\u0060\u0060\u0060markdown", "\u0060\u0060\u0060yaml", "depends_on: [ghost]", "\u0060\u0060\u0060", "<!-- @ref:[FSD]-ghost -->", "\u0060\u0060\u0060\u0060"].join("\n");
    const content = fsdFixture("[FSD]-alpha", { splitA: [
      'derives: ["[PRD]-demo:req1"]', "depends_on: [splitB]", "mode: strict", "limit: 3",
    ] }) + "\n" + ordinary + "\n" + example;
    await mgr.createDocument("fsd", "[FSD]-alpha", { content, parent: "[PRD]-demo", skipContext: true });
    const stored = fs.readFileSync(versionFile(root, "fsd/[FSD]-alpha.md"), "utf8");
    expect(stored).toContain(ordinary);
    expect(stored).toContain(example);
    expect(stored).toContain("mode: strict");
    expect(stored).toContain("limit: 3");
    expect(stored).not.toContain('derives: ["[PRD]-demo:req1"]');
    expect(stored).not.toContain("depends_on: [splitB]");
    expect(scanContentRelations(stored, "fsd")).toEqual([]);
    expect(() => mgr.confirmLayer("fsd")).not.toThrow();
  });
});

describe("v0.10 持久化故障回滚", () => {
  const cases = (["create-new", "create-modify", "decompose-new", "decompose-modify"] as const)
    .flatMap((operation) => (["graph", "index", "meta"] as const).map((stage) => ({ operation, stage })));
  it.each(cases)("$operation 在 $stage 落盘失败恢复全部原始字节与存在性", async ({ operation, stage }) => {
    const { root, mgr } = makeProject();
    await advanceToPrdConfirm(mgr);
    if (operation !== "create-new") {
      await mgr.createDocument("fsd", "[FSD]-alpha", {
        content: fsdFixture(), parent: "[PRD]-demo", skipContext: true,
      });
    }
    if (operation === "decompose-modify") {
      await mgr.decompose("[FSD]-alpha:splitA", "[FSD]-child", {
        content: fsdFixture("[FSD]-child"), skipContext: true,
      });
    }
    const before = treeSnapshot(root);
    const target = path.join(root.meta, stage === "graph" ? "specgraph-" + VERSION + ".yaml"
      : stage === "index" ? "chunks-index-" + VERSION + ".yaml" : "versions/" + VERSION + ".yaml");
    const originalWrite = atomicIo.atomicWriteText;
    let injected = false;
    const spy = vi.spyOn(atomicIo, "atomicWriteText").mockImplementation((file, content) => {
      if (!injected && path.resolve(file) === path.resolve(target)) {
        injected = true;
        throw new Error("injected " + stage + " write failure");
      }
      originalWrite(file, content);
    });
    const modified = operation.endsWith("modify");
    try {
      const request = operation.startsWith("decompose")
        ? mgr.decompose("[FSD]-alpha:splitA", "[FSD]-child", {
          content: fsdFixture("[FSD]-child", { splitA: ["depends_on: [splitB]"] }) + "\n新正文。",
          action: modified ? "modify" : "add", skipContext: true,
        })
        : mgr.createDocument("fsd", "[FSD]-alpha", {
          content: fsdFixture("[FSD]-alpha", { splitA: ["depends_on: [splitB]"] }) + "\n新正文。",
          parent: "[PRD]-demo", action: modified ? "modify" : "add", skipContext: true,
        });
      await expect(request).rejects.toThrow("injected " + stage + " write failure");
    } finally {
      spy.mockRestore();
    }
    expect(injected).toBe(true);
    expect(treeSnapshot(root)).toEqual(before);
  });
});


describe("v0.10 validator 与真实入口", () => {
  it("真实创建的孤立 FSD 根无 TDD 也报孤儿；缺结构父的 TEST 不豁免", async () => {
    const { root, mgr } = makeProject();
    await advanceToPrdConfirm(mgr);
    await mgr.createDocument("fsd", "[FSD]-orphan", { content: fsdFixture("[FSD]-orphan"), skipContext: true });
    const violations = validateInvariants(combinedView(root, VERSION));
    expect(violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "ORPHAN_CHUNK", chunkId: "[FSD]-orphan" }),
    ]));
    expect(violations.filter((item) => item.code === "ORPHAN_CHUNK").map((item) => item.chunkId)).not.toContain("[PRD]-demo");
    expect(validateInvariants(makeView(["[FSD]-missing:TEST"], []))).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "ORPHAN_CHUNK", chunkId: "[FSD]-missing:TEST" }),
    ]));
  });

  it("需求可映射多个功能 split；第二个根 FSD 在写入前拒绝", async () => {
    const { root, mgr } = makeProject();
    await advanceToPrdConfirm(mgr);
    await mgr.createDocument("fsd", "[FSD]-alpha", {
      parent: "[PRD]-demo", skipContext: true,
      content: fsdFixture("[FSD]-alpha", {
        splitA: ['derives: ["[PRD]-demo:req1", "[PRD]-demo:req2"]'],
        splitB: ['derives: ["[PRD]-demo:req1"]'],
      }),
    });
    expect(validateInvariants(combinedView(root, VERSION))).toEqual([]);
    const before = treeSnapshot(root);
    await expectErrCode(mgr.createDocument("fsd", "[FSD]-second", {
      content: fsdFixture("[FSD]-second"), parent: "[PRD]-demo", skipContext: true,
    }), "PRD_FSD_LINK_NOT_UNIQUE");
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("decompose 缺失父端点与同根 TEST 混合子树均拒绝；叶子域 TEST 成功", async () => {
    const { root, mgr } = makeProject();
    await advanceToPrdConfirm(mgr);
    await mgr.createDocument("fsd", "[FSD]-alpha", {
      parent: "[PRD]-demo", content: fsdFixture(), skipContext: true,
    });
    const beforeMissing = treeSnapshot(root);
    await expectErrCode(mgr.decompose("[FSD]-alpha:ghost", "[FSD]-leaf", {
      content: fsdFixture("[FSD]-leaf"), skipContext: true,
    }), "MISSING_ENDPOINT");
    expect(treeSnapshot(root)).toEqual(beforeMissing);
    await mgr.decompose("[FSD]-alpha:splitA", "[FSD]-leaf", {
      content: fsdFixture("[FSD]-leaf"), skipContext: true,
    });
    mgr.confirmLayer("fsd");
    const nodes = new Map(combinedView(root, VERSION).nodes);
    nodes.set("[TDD]-root_test", nodeOf("[TDD]-root_test", "tests/root.test.ts"));
    const view = combinedView(root, VERSION);
    const edges = [...view.nodes.keys()].flatMap((id) => view.edgesFrom(id));
    const candidate = new CombinedView(nodes, edges);
    expect(codesOf(checkEdgeWrite(candidate, "[FSD]-alpha:TEST", "[TDD]-root_test", "details")))
      .toContain("FSD_MIXED_CHILDREN");
    const mixed = new CombinedView(nodes, [...edges, {
      src: "[FSD]-alpha:TEST", dst: "[TDD]-root_test", rel: "details", metadata: {},
    }]);
    expect(codesOf(validateInvariants(mixed))).toContain("FSD_MIXED_CHILDREN");
    const before = treeSnapshot(root);
    await expectErrCode(mgr.createDocument("tdd", "[TDD]-root_test", {
      content: tddDoc("[TDD]-root_test", "tests/root.test.ts"), parent: "[FSD]-alpha:TEST", skipContext: true,
    }), "FSD_MIXED_CHILDREN");
    expect(treeSnapshot(root)).toEqual(before);
    await mgr.createDocument("tdd", "[TDD]-leaf_test", {
      content: tddDoc("[TDD]-leaf_test", "tests/leaf.test.ts"), parent: "[FSD]-leaf:TEST", skipContext: true,
    });
    expect(hasEdge(combinedView(root, VERSION), "[FSD]-leaf:TEST", "[TDD]-leaf_test", "details")).toBe(true);
    expect(validateInvariants(combinedView(root, VERSION))).toEqual([]);
  });

  it.each(["src/a/../svc.ts", "./src//svc.ts", "src\\svc.ts", "SRC/SVC.TS"])(
    "target_file 别名 %s 与纯校验一致", async (target) => {
      const { root, mgr } = makeProject();
      await advanceToFsdConfirm(mgr);
      await mgr.createDocument("tdd", "[TDD]-owner", {
        content: tddDoc("[TDD]-owner", "src/svc.ts"), parent: "[FSD]-demo:svc", skipContext: true,
      });
      const pure = validateTargetFileUniqueness(makeView([
        ["[TDD]-owner", "src/svc.ts"], ["[TDD]-alias", target],
      ], []));
      const before = treeSnapshot(root);
      const request = mgr.createDocument("tdd", "[TDD]-alias", {
        content: tddDoc("[TDD]-alias", target), parent: "[FSD]-demo:svc", skipContext: true,
      });
      if (target === "SRC/SVC.TS" && process.platform !== "win32") {
        expect(pure).toEqual([]);
        expect((await request).mode).toBe("written");
      } else {
        expect(codesOf(pure)).toContain("DUPLICATE_TARGET_FILE");
        await expectErrCode(request, "DUPLICATE_TARGET_FILE");
        expect(treeSnapshot(root)).toEqual(before);
      }
    },
  );

  it("路径规范化使用显式平台语义：Windows 折叠大小写，POSIX 保留", () => {
    expect(normalizeTargetFile("SRC/a/../SVC.ts", "win32")).toBe("src/svc.ts");
    expect(normalizeTargetFile("SRC/a/../SVC.ts", "linux")).toBe("SRC/SVC.ts");
    expect(normalizeTargetFile("SRC/SVC.ts", "linux")).not.toBe(normalizeTargetFile("src/svc.ts", "linux"));
  });

  it.each(["../escape.ts", "src/../../escape.ts", "/outside.ts", "C:/outside.ts", "C:outside.ts", "\\\\server\\share\\x.ts"])(
    "项目外 target_file %s 在纯校验和真实入口拒绝", async (target) => {
      expectThrowCode(() => normalizeTargetFile(target), "INVALID_TARGET_FILE");
      expect(codesOf(validateTargetFileUniqueness(makeView([["[TDD]-escape", target]], []))))
        .toContain("INVALID_TARGET_FILE");
      const { root, mgr } = makeProject();
      await advanceToFsdConfirm(mgr);
      const before = treeSnapshot(root);
      await expectErrCode(mgr.createDocument("tdd", "[TDD]-escape", {
        content: tddDoc("[TDD]-escape", target), parent: "[FSD]-demo:svc", skipContext: true,
      }), "INVALID_TARGET_FILE");
      expect(treeSnapshot(root)).toEqual(before);
    },
  );

  it.each([
    ["缺用户故事", "#### 验收标准\n1. WHEN 调用 THEN 系统 SHALL 返回结果。"],
    ["缺验收小节", "**用户故事:** 作为开发者，我希望能力可用，以便集成。"],
    ["空壳验收小节", "**用户故事:** 作为开发者，我希望能力可用，以便集成。\n#### 验收标准\n待补充。"],
  ])("PRD %s：纯函数、create 与 confirm 均拒绝且无额外落盘", async (_name, invalid) => {
    expect(codesOf(scanPrdRequirementContract("[PRD]-demo:req1", invalid!)))
      .toContain("PRD_REQUIREMENT_CONTRACT_VIOLATION");
    const { root, mgr } = makeProject();
    const content = PRD_DOC + "\n\n<!-- @id:[PRD]-demo:req1 -->\n## req1\n" + invalid;
    const before = treeSnapshot(root);
    await expectErrCode(mgr.createDocument("prd", "[PRD]-demo", { content, skipContext: true }), "PRD_REQUIREMENT_CONTRACT_VIOLATION");
    expect(treeSnapshot(root)).toEqual(before);
    await mgr.createDocument("prd", "[PRD]-demo", { content: PRD_REQUIREMENTS, skipContext: true });
    fs.writeFileSync(versionFile(root, "prd/[PRD]-demo.md"), content);
    const beforeConfirm = treeSnapshot(root);
    expectThrowCode(() => mgr.confirmLayer("prd"), "PRD_REQUIREMENT_CONTRACT_VIOLATION");
    expect(treeSnapshot(root)).toEqual(beforeConfirm);
  });

  it("已冻结 chunk 重写报 CHUNK_LOCKED，受管目录字节不变", async () => {
    const { root, mgr } = makeProject();
    await advanceToPrdConfirm(mgr);
    const before = treeSnapshot(root);
    await expectErrCode(mgr.createDocument("prd", "[PRD]-demo", {
      content: PRD_REQUIREMENTS, action: "modify", skipContext: true,
    }), "CHUNK_LOCKED");
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("PRD 层返工后可重新修改原 chunk", async () => {
    const { mgr } = makeProject();
    await advanceToPrdConfirm(mgr);
    mgr.revertLayer("prd");
    expect((await mgr.createDocument("prd", "[PRD]-demo", {
      content: PRD_REQUIREMENTS + "\n新增说明。", action: "modify", skipContext: true,
    })).mode).toBe("written");
  });
});


describe("v0.10 codegen 权威来源", () => {
  it.each([["LF", "\n"], ["CRLF", "\r\n"]])("baseline 正文逐字保留 %s 与末尾空白", (_label, newline) => {
    const root = makeRoot();
    setupCodegenBaseline(root);
    const file = path.join(root.docs, "tdd", "[TDD]-impl.md");
    const source = [...tddDoc("[TDD]-impl", "src/impl.ts").split("\n"), "尾部保留空格。  ", "", ""].join(newline!);
    fs.writeFileSync(file, source, "utf8");
    const before = treeSnapshot(root);
    const bundle = codegenPrepare(root, null, "[TDD]-impl");
    expect(bundle).toMatchObject({ version: null, sourceFile: file });
    expect(bundle.upstream[0]?.content).toBe(fs.readFileSync(file, "utf8"));
    expect(treeSnapshot(root)).toEqual(before);
  });

  it.each(["add", "modify"] as const)("%s TDD 自动/显式活动版本均读取 .md，未确认零副作用", async (action) => {
    const root = makeRoot();
    setupCodegenBaseline(root);
    const active = await createVersionTdd(root, action, false);
    const before = treeSnapshot(root);
    expectThrowCode(() => codegenPrepare(root, null, active.id), "TDD_NOT_CONFIRMED");
    expectThrowCode(() => codegenPrepare(root, VERSION, active.id), "TDD_NOT_CONFIRMED");
    expect(treeSnapshot(root)).toEqual(before);
    active.mgr.confirmLayer("tdd");
    const confirmed = treeSnapshot(root);
    const bundle = codegenPrepare(root, null, active.id);
    expect(bundle).toMatchObject({ version: VERSION, sourceFile: active.file, targetFile: active.target });
    expect(bundle.upstream[0]?.content).toBe(fs.readFileSync(active.file, "utf8"));
    expect(bundle.sourceFile.endsWith(".md.md")).toBe(false);
    expect(codegenPrepare(root, VERSION, active.id)).toEqual(bundle);
    expect(treeSnapshot(root)).toEqual(confirmed);
  });

  const brokenCases = (["add", "modify"] as const).flatMap((action) => [
    { action, damage: "file", code: "CODEGEN_SOURCE_MISSING" },
    { action, damage: "chunk", code: "CODEGEN_CHUNK_MISSING" },
    { action, damage: "parse", code: "CHUNK_PARSE_ERROR" },
  ]);
  it.each(brokenCases)("$action TDD $damage 缺失/损坏报 $code，不回落旧 baseline", async ({ action, damage, code }) => {
    const root = makeRoot();
    setupCodegenBaseline(root);
    const active = await createVersionTdd(root, action);
    if (damage === "file") fs.unlinkSync(active.file);
    else if (damage === "chunk") fs.writeFileSync(active.file, tddDoc("[TDD]-other", "src/other.ts"));
    else fs.writeFileSync(active.file, active.content + "\n" + active.content);
    const before = treeSnapshot(root);
    for (const selected of [null, VERSION]) {
      const error = expectThrowCode(() => codegenPrepare(root, selected, active.id), code);
      if (damage === "parse") {
        expect(error).toMatchObject({ file: "versions/" + VERSION + "/tdd/" + active.id + ".md", line: expect.any(Number) });
        expect((error as { line: number }).line).toBeGreaterThan(1);
      } else {
        expect(error).toMatchObject({ message: expect.stringContaining(active.file) });
      }
    }
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("TEST 的版本 sibling 缺失时也失败；baseline 的旧实现规格不替代它", async () => {
    const root = makeRoot();
    setupCodegenBaseline(root);
    const active = await createVersionTdd(root, "modify");
    fs.unlinkSync(active.file);
    const before = treeSnapshot(root);
    expectThrowCode(() => codegenPrepare(root, null, "[TDD]-acceptance"), "CODEGEN_SOURCE_MISSING");
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("递归 FSD 上溯到 PRD，TEST 收集真实 sibling 与实现 TDD，不广播依赖子树", async () => {
    const { root, mgr } = makeProject();
    await advanceToPrdConfirm(mgr);
    await mgr.createDocument("fsd", "[FSD]-alpha", {
      content: fsdFixture("[FSD]-alpha", { splitA: ["depends_on: [splitB]"] }),
      parent: "[PRD]-demo", skipContext: true,
    });
    await mgr.decompose("[FSD]-alpha:splitA", "[FSD]-middle", {
      content: fsdFixture("[FSD]-middle"), skipContext: true,
    });
    await mgr.decompose("[FSD]-middle:splitA", "[FSD]-leaf", {
      content: fsdFixture("[FSD]-leaf", { splitA: ['derives: ["[PRD]-demo:req1"]', "depends_on: [splitB]"] }),
      skipContext: true,
    });
    await mgr.decompose("[FSD]-alpha:splitB", "[FSD]-unrelated", {
      content: fsdFixture("[FSD]-unrelated"), skipContext: true,
    });
    mgr.confirmLayer("fsd");
    for (const [id, parent, target] of [
      ["[TDD]-leaf", "[FSD]-leaf:splitA", "src/leaf.ts"],
      ["[TDD]-helper", "[FSD]-leaf:splitB", "src/helper.ts"],
      ["[TDD]-tests", "[FSD]-leaf:TEST", "tests/leaf.test.ts"],
      ["[TDD]-unrelated", "[FSD]-unrelated:splitA", "src/unrelated.ts"],
    ]) {
      await mgr.createDocument("tdd", id!, { content: tddDoc(id!, target!), parent: parent!, skipContext: true });
    }
    mgr.confirmLayer("tdd");
    const ordinary = codegenPrepare(root, null, "[TDD]-leaf");
    expect(ordinary.upstream.map((item) => item.id)).toEqual([
      "[TDD]-leaf", "[FSD]-leaf:splitA", "[FSD]-leaf", "[FSD]-middle:splitA",
      "[FSD]-middle", "[FSD]-alpha:splitA", "[FSD]-alpha", "[PRD]-demo:req1", "[PRD]-demo",
    ]);
    expect(ordinary.dependencies.map((item) => item.id)).toEqual(["[FSD]-alpha:splitB", "[FSD]-leaf:splitB"]);
    expect([...ordinary.upstream, ...ordinary.dependencies].map((item) => item.id)).not.toContain("[FSD]-unrelated");
    expect([...ordinary.upstream, ...ordinary.dependencies].map((item) => item.id)).not.toContain("[TDD]-unrelated");
    expect(ordinary.upstream.slice(0,3).map(({ role, selectionReason }) => ({ role, selectionReason }))).toEqual([
      { role: "实现规格", selectionReason: "目标 TDD" },
      { role: "直接开发依据", selectionReason: "[TDD]-leaf 的 details 父" },
      { role: "所属域约束", selectionReason: "[FSD]-leaf:splitA 的 结构 父" },
    ]);
    const acceptance = codegenPrepare(root, null, "[TDD]-tests");
    expect(acceptance.upstream.filter((item) => item.role === "相关实现参考").map((item) => item.id))
      .toEqual(["[FSD]-leaf:splitA", "[FSD]-leaf:splitB", "[TDD]-leaf", "[TDD]-helper"]);
    expect(acceptance.upstream.find((item) => item.id === "[FSD]-leaf:splitA")).toMatchObject({
      role: "相关实现参考", selectionReason: ":TEST split [FSD]-leaf:TEST 的同父功能 sibling",
    });
    expect(acceptance.upstream.find((item) => item.id === "[TDD]-leaf")).toMatchObject({
      role: "相关实现参考", selectionReason: "功能 sibling [FSD]-leaf:splitA 的实现 TDD",
    });
    expect(acceptance.upstream.find((item) => item.id === "[PRD]-demo:req1")).toMatchObject({
      role: "产品意图", selectionReason: "[FSD]-leaf:splitA 的 derives 对端",
    });
    expect(codegenPrepare(root, VERSION, "[TDD]-leaf")).toEqual(ordinary);
    expect(codegenPrepare(root, VERSION, "[TDD]-tests")).toEqual(acceptance);
  });

  it("TDD 返工清空生成凭证和确认计划，重新确认后旧 token 仍失效", async () => {
    const root = makeRoot();
    setupCodegenBaseline(root);
    const active = await createVersionTdd(root, "modify");
    fs.mkdirSync(path.join(root.cwd, "src"));
    fs.writeFileSync(path.join(root.cwd, active.target), "export const generated = true;\n");
    const delivery = prepareDelivery(root, { tddRoot: active.id, output: "file" });
    tmpDirs.push(path.dirname(delivery.bundle_path));
    expect(() => registerGenerationReceipt(root, { generation_token: delivery.generation_token })).not.toThrow();
    const metaFile = path.join(root.meta, "versions", VERSION + ".yaml");
    const meta = loadModel(metaFile, VersionMetaSchema);
    expect(meta.generation?.deliveries).toHaveLength(1);
    saveModel(metaFile, { ...meta, confirmed_plan: { operations: [], input_fingerprint: "a".repeat(64), conflict_policy: "abort" } });
    active.mgr.revertLayer("tdd");
    expect(loadModel(metaFile, VersionMetaSchema)).toMatchObject({ generation: null, confirmed_plan: null, phase: "tdd-creating" });
    await active.mgr.createDocument("tdd", active.id, {
      content: active.content + "\n返工后的实现约束。", action: "modify", skipContext: true,
    });
    active.mgr.confirmLayer("tdd");
    const before = treeSnapshot(root);
    expectThrowCode(() => registerGenerationReceipt(root, { generation_token: delivery.generation_token }), "GENERATION_TOKEN_STALE");
    expect(treeSnapshot(root)).toEqual(before);
  });
});


describe("持久化形态", () => {
  it.each(["prd", "fsd", "tdd"] as const)("%s 层 receipt、schema、冻结变更记录及返工复位", async (layer) => {
    const { root, mgr } = makeProject();
    if (layer !== "prd") await advanceToPrdConfirm(mgr);
    if (layer === "tdd") {
      await mgr.createDocument("fsd", "[FSD]-alpha", {
        content: fsdFixture("[FSD]-alpha", { splitA: ['derives: ["[PRD]-demo:req1"]', "depends_on: [splitB]"] }),
        parent: "[PRD]-demo", skipContext: true,
      });
      mgr.confirmLayer("fsd");
    }
    const id = layer === "prd" ? "[PRD]-demo" : layer === "fsd" ? "[FSD]-alpha" : "[TDD]-impl";
    const parent = layer === "fsd" ? { parent: "[PRD]-demo" } : layer === "tdd" ? { parent: "[FSD]-alpha:splitA" } : {};
    const content = layer === "prd" ? PRD_REQUIREMENTS : layer === "fsd"
      ? fsdFixture("[FSD]-alpha", { splitA: ['derives: ["[PRD]-demo:req1"]', "depends_on: [splitB]"] })
      : tddDoc(id, "src/impl.ts");
    const beforeDiscussion = treeSnapshot(root);
    const token = tokenOf(await mgr.createDocument(layer, id, parent));
    expect(treeSnapshot(root)).toEqual(beforeDiscussion);
    await mgr.createDocument(layer, id, { ...parent, content, contextToken: token });
    const indexFile = path.join(root.meta, "chunks-index-" + VERSION + ".yaml");
    const graphFile = path.join(root.meta, "specgraph-" + VERSION + ".yaml");
    const metaFile = path.join(root.meta, "versions", VERSION + ".yaml");
    const readShape = () => {
      const rawIndex = loadYaml(indexFile) as { chunks: Record<string, unknown>[] };
      const index = VersionIndexSchema.parse(rawIndex);
      const rawGraph = loadYaml(graphFile) as { specs: unknown[]; edges: Record<string, unknown>[] };
      const graph = SpecGraphSchema.parse(rawGraph);
      expect(Array.isArray(rawGraph.specs)).toBe(true);
      for (const entry of rawIndex.chunks) {
        expect(entry).toHaveProperty("level");
        expect(entry).toHaveProperty("metadata");
        expect(entry).toHaveProperty("base_hash", null);
        expect(entry).not.toHaveProperty("hash");
        expect(entry).not.toHaveProperty("content_hash");
      }
      for (const edge of rawGraph.edges) {
        expect(edge).toHaveProperty("weight", 1);
        expect(["new-model-cli", "fsd-declaration"]).toContain((edge.metadata as { source: string }).source);
      }
      expect(graph.specs.every((spec) => !spec.file.endsWith(".md"))).toBe(true);
      return index;
    };
    const indexBefore = readShape();
    const entries = indexBefore.chunks.filter((entry) => entry.id.startsWith("[" + layer.toUpperCase() + "]-"));
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry).toMatchObject({
        state: "working", commit_id: null, base_hash: null,
        discussion_usage: { mode: "receipt", receipt_digest: "sha256:" + token.slice("ctx-v1.".length) },
      });
    }
    const changesBefore = loadModel(metaFile, VersionMetaSchema).changes;
    const confirmed = mgr.confirmLayer(layer);
    expect(confirmed.confirmed.sort()).toEqual(entries.map((entry) => entry.id).sort());
    const indexAfter = readShape();
    const commitIds = new Set(indexAfter.chunks.filter((entry) => confirmed.confirmed.includes(entry.id)).map((entry) => {
      expect(entry.state).toBe("committed");
      expect(entry.commit_id).toMatch(/^c\d+$/);
      return entry.commit_id;
    }));
    expect(commitIds.size).toBe(1);
    expect(indexAfter.commits.at(-1)?.chunks.sort()).toEqual(confirmed.confirmed.sort());
    const meta = loadModel(metaFile, VersionMetaSchema);
    const addedChanges = meta.changes.slice(changesBefore.length);
    expect(addedChanges).toHaveLength(entries.length);
    expect(meta.changes.slice(0, changesBefore.length)).toEqual(changesBefore);
    expect(fs.readdirSync(path.join(root.meta, "changes")).sort()).toEqual(meta.changes.map((change) => change + ".yaml").sort());
    for (const change of addedChanges) {
      expect(change).toMatch(/^chg-\d+$/);
      const record = loadModel(path.join(root.meta, "changes", change + ".yaml"), ChangeRecordSchema);
      expect(record).toMatchObject({ id: change, version: VERSION, discussion_usage: entries[0]!.discussion_usage });
      expect(record.new_content).toContain("<!-- @id:");
    }
    expect(mgr.revertLayer(layer)).toMatchObject({ phase: layer + "-creating", reverted: expect.arrayContaining(entries.map((entry) => entry.id)) });
    const reverted = readShape();
    for (const entry of reverted.chunks.filter((item) => confirmed.confirmed.includes(item.id))) {
      expect(entry).toMatchObject({ state: "working", commit_id: null });
    }
  });

  it("skip-context 的最小审计痕迹写入版本索引", async () => {
    const { root, mgr } = makeProject();
    await mgr.createDocument("prd", "[PRD]-demo", { content: PRD_REQUIREMENTS, skipContext: true });
    const index = loadModel(path.join(root.meta, "chunks-index-" + VERSION + ".yaml"), VersionIndexSchema);
    expect(index.chunks.length).toBe(3);
    for (const entry of index.chunks) expect(entry.discussion_usage).toEqual({ mode: "skipped", receipt_digest: null });
  });
});

// ---------------------------------------------------------------------------
// v0.12 正式写入：真实 manager 入口的文档位置、提交完整性与讨论意图
// ---------------------------------------------------------------------------

type WriteLayer = "prd" | "fsd" | "tdd";
type WriteOperation = WriteLayer | "decompose";
type WriteOptions = Parameters<NewModelManager["createDocument"]>[2];
const WRITE_OPERATIONS = ["prd", "fsd", "tdd", "decompose"] as const;

/** 经实际上层 create/confirm 到达写入相位，供四种入口复用同一断言矩阵。 */
async function formalWriteFixture(operation: WriteOperation) {
  const { root, mgr } = makeProject();
  const layer: WriteLayer = operation === "decompose" ? "fsd" : operation;
  if (operation === "fsd" || operation === "decompose") await advanceToPrdConfirm(mgr);
  if (operation === "tdd") await advanceToFsdConfirm(mgr);
  if (operation === "decompose") {
    await mgr.createDocument("fsd", "[FSD]-alpha", {
      content: fsdFixture(), parent: "[PRD]-demo", skipContext: true,
    });
  }
  const id = operation === "prd" ? "[PRD]-demo" : operation === "fsd" ? "[FSD]-alpha"
    : operation === "tdd" ? "[TDD]-impl" : "[FSD]-child";
  const parent = operation === "fsd" ? "[PRD]-demo" : operation === "tdd" ? "[FSD]-demo:svc"
    : operation === "decompose" ? "[FSD]-alpha:splitA" : undefined;
  const content = layer === "prd" ? PRD_REQUIREMENTS : layer === "fsd" ? fsdFixture(id)
    : tddDoc(id, "src/impl.ts");
  const request = (options: WriteOptions) => operation === "decompose"
    ? mgr.decompose(parent!, id, options)
    : mgr.createDocument(layer, id, { ...(parent === undefined ? {} : { parent }), ...options });
  return { root, mgr, layer, id, parent, content, request };
}

describe("v0.12 显式文档路径", () => {
  const forms = [
    { label: "name", input: "document", relative: "document.md" },
    { label: "kind/name", input: "{kind}/document", relative: "document.md" },
    { label: "name.md", input: "document.md", relative: "document.md" },
    { label: "kind/name.md", input: "{kind}/document.md", relative: "document.md" },
    { label: "安全子目录", input: "design/details/document", relative: "design/details/document.md" },
    { label: "带层目录的子目录", input: "{kind}/design/details/document.md", relative: "design/details/document.md" },
    { label: "Unicode 与空格", input: "设计 目录/文档 名称", relative: "设计 目录/文档 名称.md" },
    { label: "带层目录的 Unicode 与空格", input: "{kind}/设计 目录/文档 名称.md", relative: "设计 目录/文档 名称.md" },
  ];
  const cases = WRITE_OPERATIONS.flatMap((operation) => forms.map((form) => ({ operation, ...form })));

  it.each(cases)("$operation 的 $label 正确落盘、等价 file 复用令牌并可确认读取", async ({ operation, input, relative }) => {
    const fixture = await formalWriteFixture(operation);
    const { root, mgr, layer, id, content, request } = fixture;
    const file = input.replace("{kind}", layer);
    const canonicalFile = layer + "/" + relative;
    const beforeDiscussion = treeSnapshot(root);
    const context = await request({ file });
    const canonicalContext = await request({ file: canonicalFile });
    expect(tokenOf(context)).toBe(tokenOf(canonicalContext));
    expect(await request({ file })).toEqual(context);
    expect(treeSnapshot(root)).toEqual(beforeDiscussion);

    const result = await request({ file, content, contextToken: tokenOf(canonicalContext) });
    expect(result).toMatchObject({ mode: "written", file: canonicalFile, phase: layer + "-creating" });
    const physicalFile = versionFile(root, canonicalFile);
    expect(fs.existsSync(physicalFile)).toBe(true);
    const parsed = parseFile(physicalFile, root.root);
    expect(parsed.chunks.map((chunk) => chunk.id)).toContain(id);
    expect(new IndexManager(root).queryVersion(VERSION, id)).toMatchObject({
      file: canonicalFile.slice(0, -3), state: "working",
    });
    expect(combinedView(root, VERSION).nodes.get(id)?.file).toBe(canonicalFile.slice(0, -3));
    const physicalDocuments = Object.keys(treeSnapshot(root))
      .filter((name) => name.startsWith("versions/" + VERSION + "/") && !name.endsWith("/"));
    expect(physicalDocuments).toContain("versions/" + VERSION + "/" + canonicalFile);
    expect(physicalDocuments.every((name) => name.endsWith(".md"))).toBe(true);
    expect(physicalDocuments.some((name) => name.startsWith("versions/" + VERSION + "/" + layer + "/" + layer + "/"))).toBe(false);
    expect(fs.existsSync(versionFile(root, canonicalFile.slice(0, -3)))).toBe(false);
    expect(fs.existsSync(physicalFile + ".md")).toBe(false);

    const stored = fs.readFileSync(physicalFile, "utf8");
    expect(mgr.confirmLayer(layer)).toMatchObject({
      phase: layer + "-confirm", confirmed: expect.arrayContaining([id]),
    });
    expect(fs.readFileSync(physicalFile, "utf8")).toBe(stored);
    expect(new IndexManager(root).queryVersion(VERSION, id)?.state).toBe("committed");
    if (layer === "tdd") {
      const bundle = codegenPrepare(root, VERSION, id);
      expect(bundle).toMatchObject({ version: VERSION, sourceFile: physicalFile, targetFile: "src/impl.ts" });
      expect(bundle.upstream[0]?.content).toBe(stored);
    }
  });

  const invalidForms = [
    { label: "空串", file: "" },
    { label: "仅空白", file: " \t " },
    { label: "绝对路径", file: "/absolute.md" },
    { label: "Windows 根路径", file: "\\absolute.md" },
    { label: "驱动器绝对路径", file: "C:/absolute.md" },
    { label: "驱动器相对路径", file: "C:relative.md" },
    { label: "冒号", file: "bad:name.md" },
    { label: "UNC", file: "\\\\server\\share\\document.md" },
    { label: "正斜杠 UNC", file: "//server/share/document.md" },
    { label: "NUL", file: "bad\0name.md" },
    { label: "当前目录名", file: "." },
    { label: "父目录名", file: ".." },
    { label: "起始点段", file: "./document.md" },
    { label: "内部点段", file: "sub/./document.md" },
    { label: "内部父目录段", file: "sub/../document.md" },
    { label: "起始父目录段", file: "../document.md" },
    { label: "跨 kind", file: "{other}/document.md" },
    { label: "空路径段", file: "sub//document.md" },
    { label: "层后的空段", file: "{kind}//document.md" },
    { label: "末尾空段", file: "sub/" },
  ];
  const invalidCases = WRITE_OPERATIONS.flatMap((operation) => invalidForms.map((form) => ({ operation, ...form })));

  it.each(invalidCases)("$operation 的 $label 在讨论和写入均 INVALID_FILE_NAME 且整树不变", async ({ operation, file }) => {
    const { root, layer, content, request } = await formalWriteFixture(operation);
    const invalidFile = file.replace("{kind}", layer).replace("{other}", layer === "prd" ? "fsd" : "prd");
    const before = treeSnapshot(root);
    await expectErrCode(request({ file: invalidFile }), "INVALID_FILE_NAME");
    expect(treeSnapshot(root)).toEqual(before);
    await expectErrCode(request({ file: invalidFile, content, skipContext: true }), "INVALID_FILE_NAME");
    expect(treeSnapshot(root)).toEqual(before);
  });
});

type MissingChunkOperation = WriteOperation | "split";

/** baseline 与版本均可含目标，提交必须自行携带目标，不能由合成阶段补足。 */
async function missingChunkFixture(operation: MissingChunkOperation, baseline: boolean) {
  const { root, mgr } = makeProject();
  if (baseline) {
    writeDocs(root, {
      "prd/[PRD]-demo.md": PRD_REQUIREMENTS.split("\n"),
      "fsd/[FSD]-alpha.md": fsdFixture().split("\n"),
      "fsd/[FSD]-child.md": fsdFixture("[FSD]-child").split("\n"),
      "tdd/[TDD]-impl.md": tddDoc("[TDD]-impl", "src/impl.ts").split("\n"),
    });
    syncBaseline(root);
    baselineEdges(root, [
      ["[PRD]-demo", "[FSD]-alpha", "derives"],
      ["[FSD]-alpha:splitA", "[FSD]-child", "decomposes"],
      ["[FSD]-child:splitA", "[TDD]-impl", "details"],
    ]);
  }
  if (operation !== "prd") await advanceToPrdConfirm(mgr);
  if (operation === "split" || operation === "decompose" || operation === "tdd") {
    await mgr.createDocument("fsd", "[FSD]-alpha", {
      content: fsdFixture(), parent: "[PRD]-demo", skipContext: true,
    });
  }
  if (operation === "tdd") {
    await mgr.decompose("[FSD]-alpha:splitA", "[FSD]-child", {
      content: fsdFixture("[FSD]-child"), action: baseline ? "modify" : "add", skipContext: true,
    });
    mgr.confirmLayer("fsd");
  }
  const layer: WriteLayer = operation === "prd" || operation === "tdd" ? operation : "fsd";
  const id = operation === "prd" ? "[PRD]-demo" : operation === "fsd" ? "[FSD]-alpha"
    : operation === "tdd" ? "[TDD]-impl" : operation === "split" ? "[FSD]-alpha:splitA" : "[FSD]-child";
  const parent = operation === "fsd" ? { parent: "[PRD]-demo" }
    : operation === "tdd" ? { parent: "[FSD]-child:splitA" } : {};
  const request = (options: WriteOptions) => operation === "decompose"
    ? mgr.decompose("[FSD]-alpha:splitA", id, options)
    : mgr.createDocument(layer, id, { ...parent, ...options });
  const otherContent = operation === "prd" ? PRD_DOC.replaceAll("[PRD]-demo", "[PRD]-other")
    : operation === "tdd" ? tddDoc("[TDD]-other", "src/other.ts")
      : operation === "split" ? fsdFixture("[FSD]-alpha", {}, ["splitB"])
        : fsdFixture("[FSD]-other");
  return { root, id, request, otherContent };
}

describe("v0.12 提交必须包含请求 chunk", () => {
  const operations: MissingChunkOperation[] = ["prd", "fsd", "tdd", "split", "decompose"];
  const cases = operations.flatMap((operation) => [false, true].flatMap((baseline) =>
    ["空正文", "仅空白", "仅其它合法 chunk"].map((body) => ({ operation, baseline, body }))));

  it.each(cases)("$operation baseline=$baseline：$body 报 ROOT_CHUNK_REQUIRED，undefined 仍只取背景", async ({ operation, baseline, body }) => {
    const { root, id, request, otherContent } = await missingChunkFixture(operation, baseline);
    if (baseline) expect(new IndexManager(root).queryBaseline(id)).not.toBeNull();
    const before = treeSnapshot(root);
    const context = await request({});
    expect(context.mode).toBe("discussion-context");
    expect(await request({})).toEqual(context);
    expect(treeSnapshot(root)).toEqual(before);
    const content = body === "空正文" ? "" : body === "仅空白" ? " \n\t\n" : otherContent;
    await expectErrCode(request({ content, contextToken: tokenOf(context) }), "ROOT_CHUNK_REQUIRED");
    expect(treeSnapshot(root)).toEqual(before);
    await expectErrCode(request({ content, skipContext: true }), "ROOT_CHUNK_REQUIRED");
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("split 提交只需包含请求 split，省略根仍能写入并保留其它 chunk", async () => {
    const { root, mgr } = await formalWriteFixture("decompose");
    const id = "[FSD]-alpha:splitA";
    const file = versionFile(root, "fsd/[FSD]-alpha.md");
    const before = parseFile(file, root.root);
    const content = ["<!-- @id:" + id + " -->", "## 更新 splitA", "只提交请求 split 的新正文。"].join("\n");
    const contextToken = tokenOf(await mgr.createDocument("fsd", id, { action: "modify" }));
    expect((await mgr.createDocument("fsd", id, { action: "modify", content, contextToken })).mode).toBe("written");
    const after = parseFile(file, root.root);
    expect(after.chunks.map((chunk) => chunk.id)).toEqual(before.chunks.map((chunk) => chunk.id));
    expect(after.chunks.find((chunk) => chunk.id === id)?.content).toBe(content);
    for (const chunk of before.chunks.filter((item) => item.id !== id)) {
      expect(after.chunks.find((item) => item.id === chunk.id)?.content).toBe(chunk.content);
    }
    expect(mgr.confirmLayer("fsd").phase).toBe("fsd-confirm");
  });
});

/** 根改名的合法基线：两个既有子 FSD 分别由同根的两个 split 拆分。 */
async function decomposeOverrideFixture() {
  const { root, mgr } = makeProject();
  writeDocs(root, {
    "prd/[PRD]-demo.md": PRD_REQUIREMENTS.split("\n"),
    "fsd/[FSD]-alpha.md": fsdFixture().split("\n"),
    "fsd/[FSD]-old_child.md": fsdFixture("[FSD]-old_child", {}, []).split("\n"),
    "fsd/[FSD]-other_child.md": fsdFixture("[FSD]-other_child", {}, []).split("\n"),
  });
  syncBaseline(root);
  baselineEdges(root, [
    ["[PRD]-demo", "[FSD]-alpha", "derives"],
    ["[FSD]-alpha:splitA", "[FSD]-old_child", "decomposes"],
    ["[FSD]-alpha:splitB", "[FSD]-other_child", "decomposes"],
  ]);
  await advanceToPrdConfirm(mgr);
  await mgr.createDocument("fsd", "[FSD]-alpha", {
    content: fsdFixture(), parent: "[PRD]-demo", action: "modify", skipContext: true,
  });
  return { root, mgr };
}

describe("v0.12 完整讨论意图", () => {
  it.each(WRITE_OPERATIONS)("%s 的 A 文件令牌不能写入 B 文件，整树不变", async (operation) => {
    const { root, content, request } = await formalWriteFixture(operation);
    const contextToken = tokenOf(await request({ file: "first.md" }));
    const before = treeSnapshot(root);
    await expectErrCode(request({ file: "second.md", content, contextToken }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(root)).toEqual(before);
    expect(tokenOf(await request({ file: "second.md" }))).not.toBe(contextToken);
  });

  it.each(WRITE_OPERATIONS)("%s 改变有效 action 时旧令牌失效", async (operation) => {
    const { root, content, request } = await formalWriteFixture(operation);
    const contextToken = tokenOf(await request({ action: "add" }));
    const before = treeSnapshot(root);
    await expectErrCode(request({ action: "modify", content, contextToken }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(root)).toEqual(before);
  });

  it.each([false, true])("默认 action 与基线推导的有效值一致且令牌确定（baseline=%s）", async (baseline) => {
    const { root, mgr } = makeProject();
    if (baseline) {
      writeDocs(root, { "prd/[PRD]-demo.md": PRD_REQUIREMENTS.split("\n") });
      syncBaseline(root);
    }
    const before = treeSnapshot(root);
    const implicit = await mgr.createDocument("prd", "[PRD]-demo", {});
    const explicit = await mgr.createDocument("prd", "[PRD]-demo", { action: baseline ? "modify" : "add" });
    expect(tokenOf(implicit)).toBe(tokenOf(explicit));
    expect(await mgr.createDocument("prd", "[PRD]-demo", {})).toEqual(implicit);
    expect(treeSnapshot(root)).toEqual(before);
    expect((await mgr.createDocument("prd", "[PRD]-demo", {
      content: PRD_REQUIREMENTS, action: baseline ? "modify" : "add", contextToken: tokenOf(implicit),
    })).mode).toBe("written");
  });

  it("create 改变 overrides 拒绝，即使两份被替换根均真实存在", async () => {
    const { root, mgr } = makeProject();
    writeDocs(root, {
      "prd/[PRD]-old.md": PRD_DOC.replaceAll("[PRD]-demo", "[PRD]-old").split("\n"),
      "prd/[PRD]-other.md": PRD_DOC.replaceAll("[PRD]-demo", "[PRD]-other").split("\n"),
    });
    syncBaseline(root);
    const contextToken = tokenOf(await mgr.createDocument("prd", "[PRD]-demo", {
      action: "modify", overrides: "[PRD]-old",
    }));
    const before = treeSnapshot(root);
    await expectErrCode(mgr.createDocument("prd", "[PRD]-demo", {
      action: "modify", overrides: "[PRD]-other", content: PRD_DOC, contextToken,
    }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("decompose 改变 overrides 拒绝且整树不变", async () => {
    const { root, mgr } = await decomposeOverrideFixture();
    const contextToken = tokenOf(await mgr.decompose("[FSD]-alpha:splitA", "[FSD]-child", {
      action: "modify", file: "design/child.md", overrides: "[FSD]-old_child",
    }));
    const before = treeSnapshot(root);
    await expectErrCode(mgr.decompose("[FSD]-alpha:splitA", "[FSD]-child", {
      action: "modify", file: "design/child.md", overrides: "[FSD]-other_child",
      content: fsdFixture("[FSD]-child"), contextToken,
    }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(root)).toEqual(before);
  });

  it.each(["create-to-decompose", "decompose-to-create"] as const)("%s 只改变 operation 也必须重取令牌", async (direction) => {
    const { root, mgr, id, parent, content } = await formalWriteFixture("decompose");
    const options = { parent: parent!, file: "child.md", action: "add" as const };
    const create = (extra: WriteOptions) => mgr.createDocument("fsd", id, { ...options, ...extra });
    const decompose = (extra: WriteOptions) => mgr.decompose(parent!, id, { ...options, ...extra });
    const [discuss, write] = direction === "create-to-decompose" ? [create, decompose] : [decompose, create];
    const contextToken = tokenOf(await discuss!({}));
    const before = treeSnapshot(root);
    await expectErrCode(write!({ content, contextToken }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("改变 parent 或请求 id 拒绝，正文始终包含实际请求 id", async () => {
    const { root, mgr } = makeProject();
    await mgr.createDocument("prd", "[PRD]-demo", { content: PRD_REQUIREMENTS, skipContext: true });
    await mgr.createDocument("prd", "[PRD]-other", {
      content: PRD_DOC.replaceAll("[PRD]-demo", "[PRD]-other"), skipContext: true,
    });
    mgr.confirmLayer("prd");
    const contextToken = tokenOf(await mgr.createDocument("fsd", "[FSD]-alpha", { parent: "[PRD]-demo" }));
    const before = treeSnapshot(root);
    await expectErrCode(mgr.createDocument("fsd", "[FSD]-alpha", {
      parent: "[PRD]-other", content: fsdFixture(), contextToken,
    }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(root)).toEqual(before);
    await expectErrCode(mgr.createDocument("fsd", "[FSD]-other", {
      parent: "[PRD]-demo", content: fsdFixture("[FSD]-other"), contextToken,
    }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("同意图的既有目标正文变化使背景令牌失效", async () => {
    const { root, mgr } = makeProject();
    await mgr.createDocument("prd", "[PRD]-demo", { content: PRD_DOC, skipContext: true });
    const contextToken = tokenOf(await mgr.createDocument("prd", "[PRD]-demo", { action: "modify" }));
    await mgr.createDocument("prd", "[PRD]-demo", {
      action: "modify", content: PRD_DOC + "\n背景已经更新。", skipContext: true,
    });
    const before = treeSnapshot(root);
    await expectErrCode(mgr.createDocument("prd", "[PRD]-demo", {
      action: "modify", content: PRD_DOC + "\n继续修改。", contextToken,
    }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("decompose 自定义 file/overrides/action 的同意图讨论与写入成功，并可冻结读取", async () => {
    const { root, mgr } = await decomposeOverrideFixture();
    const options = { action: "modify" as const, overrides: "[FSD]-old_child", file: "fsd/设计 目录/新 子域" };
    const before = treeSnapshot(root);
    const context = await mgr.decompose("[FSD]-alpha:splitA", "[FSD]-child", options);
    const equivalent = await mgr.decompose("[FSD]-alpha:splitA", "[FSD]-child", {
      ...options, file: "设计 目录/新 子域.md",
    });
    expect(tokenOf(equivalent)).toBe(tokenOf(context));
    expect(treeSnapshot(root)).toEqual(before);
    const result = await mgr.decompose("[FSD]-alpha:splitA", "[FSD]-child", {
      ...options, file: "设计 目录/新 子域.md", content: fsdFixture("[FSD]-child"), contextToken: tokenOf(context),
    });
    expect(result).toMatchObject({
      mode: "written", file: "fsd/设计 目录/新 子域.md",
      src: "[FSD]-alpha:splitA", dst: "[FSD]-child", rel: "decomposes",
    });
    expect(new IndexManager(root).queryVersion(VERSION, "[FSD]-child")).toMatchObject({
      file: "fsd/设计 目录/新 子域", overrides: "[FSD]-old_child", action: "modify",
      discussion_usage: { mode: "receipt", receipt_digest: "sha256:" + tokenOf(context).slice("ctx-v1.".length) },
    });
    expect(hasEdge(combinedView(root, VERSION), "[FSD]-alpha:splitA", "[FSD]-child", "decomposes")).toBe(true);
    expect(mgr.confirmLayer("fsd")).toMatchObject({ phase: "fsd-confirm", confirmed: expect.arrayContaining(["[FSD]-child"]) });
    expect(parseFile(versionFile(root, "fsd/设计 目录/新 子域.md"), root.root).chunks.map((chunk) => chunk.id))
      .toEqual(["[FSD]-child", "[FSD]-child:splitA", "[FSD]-child:splitB", "[FSD]-child:TEST"]);
  });
});

// ---------------------------------------------------------------------------
// spec-evolution/1 E2：真实版本入口、完整决定、层确认与返工
//
// fixture 的初始受管状态
// 由生产 empty codec、有限写集和 openVersion 建立。旧图用例以历史空图封装为起点；
// 所有版本的规格正文、图变化和承接记录均由实际生命周期入口产生。
// ---------------------------------------------------------------------------

const E2_VERSION = "v1.0";
const E2_PRD_FILE = "prd/[PRD]-e2.md";
const E2_PRD_ROOT = "[PRD]-e2";
const E2_PRD_REQUIREMENT = "[PRD]-e2:workflow";
const E2_FSD_FILE = "fsd/[FSD]-e2.md";
const E2_FSD_ROOT = "[FSD]-e2";
const E2_FSD_RESPONSIBILITY = "[FSD]-e2:orchestrator";
const E2_FSD_TEST = "[FSD]-e2:TEST";
const E2_CHILD_FSD_FILE = "fsd/[FSD]-e2-orchestrator.md";
const E2_CHILD_FSD_ROOT = "[FSD]-e2-orchestrator";
const E2_CHILD_RESPONSIBILITY = "[FSD]-e2-orchestrator:engine";
const E2_CHILD_TEST = "[FSD]-e2-orchestrator:TEST";
const E2_TDD_FILE = "tdd/[TDD]-e2_engine.md";
const E2_TDD_ROOT = "[TDD]-e2_engine";
const E2_TDD_TEST = "[TDD]-e2_engine:TEST";
const E2_ARTIFACT = "src/e2-engine.ts";
const E2_REQUEST = "把完整规格生命周期推进到递归模块和文件设计，并保留完整业务来源。";
const E2_LEGACY_VERSION = "v0.4";
const E2_LEGACY_PRD_ROOT = "[PRD]-legacy_e2";
const E2_LEGACY_REQ_A = "[PRD]-legacy_e2:first";
const E2_LEGACY_REQ_B = "[PRD]-legacy_e2:second";
const E2_LEGACY_FSD_ROOT = "[FSD]-legacy_e2";
const E2_LEGACY_FSD_A = "[FSD]-legacy_e2:first_module";
const E2_LEGACY_FSD_B = "[FSD]-legacy_e2:second_module";
const E2_MIGRATION_SECONDARY = "[FSD]-e2:secondary";
const E2_MIGRATION_ARTIFACT = "migration-source.bin";
const E2_MIGRATION_ARTIFACT_BYTES = Buffer.from([0xff, 0x80, 0, 13, 10, 0xe9, 0x9b, 0xaa]);
const E2_CRITERIA = [
  "D19.01",
  "D19.02",
  "D19.03",
  "D19.04",
  "D19.05",
  "D19.06",
  "D19.07",
  "D19.08",
  "D19.09",
  "D19.10",
  "D19.11",
  "D19.12",
] as const;

let e2Sequence = 0;

interface E2Fixture {
  root: ProjectRoot;
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  request: string;
}

interface E2MigrationFixture extends E2Fixture {
  legacyBaseline: Specs.MutationSnapshot;
  openedMigration: Specs.MutationSnapshot;
}

interface E2ReviewApply {
  discussion: Discussion;
  applied: Applied;
  input: ApplyLayerDecisionInput;
}

function e2Git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`git ${args.join(" ")} 失败: ${String(result.stderr || result.error)}`);
  }
  return typeof result.stdout === "string" ? result.stdout.trim() : "";
}

function e2InitRepository(directory: string): void {
  e2Git(directory, ["init"]);
  e2Git(directory, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  e2Git(directory, ["config", "user.name", "ait-e2-tests"]);
  e2Git(directory, ["config", "user.email", "ait-e2-tests@localhost"]);
}

function e2CommitAll(directory: string, message: string): void {
  e2Git(directory, ["add", "-A"]);
  e2Git(directory, ["commit", "-m", message]);
}

type E2Ledger = LayerWorkingState;

function e2Sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

function e2Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    const issues = result.details?.issues
      .map((issue) => `${issue.code}:${issue.message}`)
      .join(" | ") ?? "";
    throw new Error(`${label}: ${result.code}: ${result.error}${issues === "" ? "" : ` | ${issues}`}`);
  }
  return result.data;
}

function e2Failure<T>(result: Protocol.Result<T>, code: Protocol.ErrorCode): Protocol.Failure {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error(`期望失败 ${code}，实际成功`);
  expect(result.code).toBe(code);
  return result;
}

function e2ChangeId(prefix: string): string {
  return `${prefix}-${String(++e2Sequence).padStart(6, "0")}`;
}

async function e2ExecuteWriteSets(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  sourceRevision: Protocol.Sha256;
  writeSets: Foundation.WriteSet[];
  label: string;
}): Promise<void> {
  const changes = input.writeSets.flatMap((set) => {
    expect(path.resolve(set.scope.root)).toBe(path.resolve(input.project.cwd));
    return set.changes;
  });
  expect(changes.length, `${input.label} must produce real finite writes`).toBeGreaterThan(0);
  e2Data(await atomicIo.commitWriteSet({ writeSet: { scope: { root: input.project.cwd }, changes } }), input.label);
}

async function e2InitializeGraph(project: Protocol.ProjectContext, graph: "ait-specgraph/1" | "ait-specgraph/2"): Promise<Specs.MutationSnapshot> {
  const empty = e2Data(emptySpecState({ project }), "emptySpecState");
  const writes = empty.writes;
  if (graph === "ait-specgraph/1") {
    // Install a historical empty envelope before opening a version. The lifecycle will inherit and update it.
    const graphWrite = writes.changes.find((change) => change.path === "project-docs/.meta/specgraph.yaml");
    if (graphWrite?.action !== "write") throw new Error("Missing empty baseline graph write");
    graphWrite.bytes = e2Data(encodeIndexedGraph({
      nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
    }), "encode the canonical empty legacy graph");
  }
  await e2ExecuteWriteSets({ project, version: { kind: "baseline" },
    sourceRevision: empty.snapshot.revision, writeSets: [writes], label: "initialize spec-evolution empty baseline" });
  const baseline = e2Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "read initialized baseline");
  expect(baseline.semantic.graphSchema).toBe(graph === "ait-specgraph/1" ? undefined : graph);
  return baseline;
}

async function e2OpenFixture(input: {
  version?: Protocol.VersionId;
  request?: string;
  git?: boolean;
  graph?: "ait-specgraph/2";
} = {}): Promise<E2Fixture> {
  const base = mkTmp();
  const projectDocs = path.join(base, "project-docs");
  const docsRoot = path.join(projectDocs, "docs");
  const metaRoot = path.join(projectDocs, ".meta");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });
  const project: Protocol.ProjectContext = { cwd: base, docsRoot, metaRoot };
  const baseline = await e2InitializeGraph(project, input.graph ?? "ait-specgraph/1");
  expect(baseline.semantic).toMatchObject({
    profile: "spec-evolution/1",
    version: { kind: "baseline" },
    chunks: [],
    documents: [],
  });
  if (input.git === true) {
    fs.writeFileSync(path.join(base, ".gitignore"), "project-docs/\n", "utf8");
    e2InitRepository(projectDocs);
    e2CommitAll(projectDocs, "initialize complete E2 specification baseline");
    e2InitRepository(base);
    e2CommitAll(base, "initialize E2 host inventory");
  }
  const version = input.version ?? E2_VERSION;
  const opened = e2Data(await openVersion({
    project,
    version,
    title: "E2 layer lifecycle fixture",
  }), "openVersion");
  expect(opened).toMatchObject({ version, phase: "empty" });
  return {
    root: { cwd: base, root: projectDocs, docs: docsRoot, meta: metaRoot },
    project,
    version,
    request: input.request ?? E2_REQUEST,
  };
}

function e2LegacyPrdContent(): string {
  return [
    `<!-- @id:${E2_LEGACY_PRD_ROOT} -->`,
    "## Legacy E2 产品需求",
    "",
    "### 概述",
    "旧 writer 下两个近亲需求将在新模型中显式归并。",
    "",
    `<!-- @id:${E2_LEGACY_REQ_A} -->`,
    "## 第一项旧需求",
    "",
    "**用户故事:** 作为维护者，我希望第一项旧流程可追溯，以便迁移时不丢来源。",
    "",
    "#### 验收标准",
    "1. WHEN 迁移第一项旧需求 THEN 系统 SHALL 保留完整旧来源。",
    "",
    `<!-- @id:${E2_LEGACY_REQ_B} -->`,
    "## 第二项旧需求",
    "",
    "**用户故事:** 作为维护者，我希望第二项旧流程可追溯，以便迁移时不丢来源。",
    "",
    "#### 验收标准",
    "1. WHEN 迁移第二项旧需求 THEN 系统 SHALL 保留完整旧来源。",
  ].join("\n");
}

function e2LegacyFsdContent(dependencyCycle: boolean): string {
  return [
    `<!-- @id:${E2_LEGACY_FSD_ROOT} -->`,
    "## Legacy E2 功能根",
    "旧模型根模块。",
    "",
    `<!-- @id:${E2_LEGACY_FSD_A} -->`,
    "## 第一旧模块",
    "```yaml",
    `derives: [\"${E2_LEGACY_REQ_A}\"]`,
    ...(dependencyCycle ? ["depends_on: [second_module]"] : []),
    "```",
    "第一项旧模块职责。",
    "",
    `<!-- @id:${E2_LEGACY_FSD_B} -->`,
    "## 第二旧模块",
    "```yaml",
    `derives: [\"${E2_LEGACY_REQ_B}\"]`,
    ...(dependencyCycle ? ["depends_on: [first_module]"] : []),
    "```",
    "第二项旧模块职责。",
  ].join("\n");
}

async function e2LegacyMigrationFixture(input: {
  artifacts?: ReadonlyArray<{ root: string; parent: string; target: string; content: string }>;
  unowned?: Readonly<Record<string, string>>;
  dependencyCycle?: boolean;
} = {}): Promise<E2MigrationFixture> {
  const base = mkTmp();
  const projectDocs = path.join(base, "project-docs");
  const docsRoot = path.join(projectDocs, "docs");
  const metaRoot = path.join(projectDocs, ".meta");
  for (const directory of [
    docsRoot,
    metaRoot,
    path.join(docsRoot, "prd"),
    path.join(docsRoot, "fsd"),
    path.join(docsRoot, "tdd"),
    path.join(metaRoot, "versions"),
  ]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.writeFileSync(
    path.join(projectDocs, ".gitignore"),
    ".meta/snapshots/\n.ait/\nconfig.local.yaml\n",
    "utf8",
  );
  e2InitRepository(projectDocs);
  e2CommitAll(projectDocs, "initial legacy docs baseline");
  fs.writeFileSync(path.join(base, ".gitignore"), "project-docs/\n", "utf8");
  fs.writeFileSync(path.join(base, E2_MIGRATION_ARTIFACT), E2_MIGRATION_ARTIFACT_BYTES);
  for (const artifact of input.artifacts ?? []) {
    const target = path.join(base, artifact.target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, artifact.content, "utf8");
  }
  for (const [target, content] of Object.entries(input.unowned ?? {})) {
    fs.mkdirSync(path.dirname(path.join(base, target)), { recursive: true });
    fs.writeFileSync(path.join(base, target), content, "utf8");
  }
  e2InitRepository(base);
  e2CommitAll(base, "initial legacy host baseline");

  const root: ProjectRoot = { cwd: base, root: projectDocs, docs: docsRoot, meta: metaRoot };
  const manager = new NewModelManager(root);
  const versions = new VersionManager(root);
  versions.versionCreate(E2_LEGACY_VERSION);
  await manager.createDocument("prd", E2_LEGACY_PRD_ROOT, {
    content: e2LegacyPrdContent(),
    skipContext: true,
  });
  manager.confirmLayer("prd");
  await manager.createDocument("fsd", E2_LEGACY_FSD_ROOT, {
    content: e2LegacyFsdContent(input.dependencyCycle ?? false),
    parent: E2_LEGACY_PRD_ROOT,
    skipContext: true,
  });
  if ((input.artifacts?.length ?? 0) > 0) {
    manager.confirmLayer("fsd");
    for (const artifact of input.artifacts!) {
      await manager.createDocument("tdd", artifact.root, {
        content: tddDoc(artifact.root, artifact.target), parent: artifact.parent, skipContext: true,
      });
    }
    manager.confirmLayer("tdd");
  } else {
    versions.versionCommit(E2_LEGACY_VERSION);
  }
  await versions.versionConfirm(E2_LEGACY_VERSION);
  await versionMerge(root, E2_LEGACY_VERSION);
  writeRepositories(base, {
    hostUrl: base,
    docsUrl: projectDocs,
    hostBranch: "main",
    docsBranch: "main",
  });
  e2CommitAll(projectDocs, "record migration repository identities");

  const project: Protocol.ProjectContext = { cwd: base, docsRoot, metaRoot };
  const legacyBaseline = e2Data(await readMutationSnapshot({
    project,
    version: { kind: "baseline" },
  }), "read real legacy baseline before migration open");
  const preflight = e2Data(await readMigrationPreflight({ project }), "read real legacy migration preflight");
  const opened = e2Data(await openVersion({
    project,
    version: E2_VERSION,
    title: "E2 legacy migration",
    migration: {
      protocol: "spec-migration/1",
      baselineFingerprint: preflight.baselineFingerprint,
    },
  }), "open real legacy migration version");
  expect(opened).toMatchObject({
    version: E2_VERSION,
    phase: "empty",
    migration: { baselineFingerprint: preflight.baselineFingerprint },
  });
  const openedMigration = e2Data(await readMutationSnapshot({
    project,
    version: { kind: "version", id: E2_VERSION },
  }), "read opened real migration snapshot");
  return {
    root,
    project,
    version: E2_VERSION,
    request: E2_REQUEST,
    legacyBaseline,
    openedMigration,
  };
}

function e2EmptyGraphDelta(): Specs.GraphDelta {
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

function e2Node(
  id: Protocol.ChunkId,
  file: Protocol.SpecFile,
  layer: Protocol.Layer,
  containingChunk: Protocol.ChunkId | null,
  role: Specs.NodeFact["role"],
): Specs.NodeFact {
  return { id, file, layer, containingChunk, role };
}

function e2AddDecision(
  id: Protocol.ChunkId,
  file: Protocol.SpecFile,
  content: string,
  after: Protocol.ChunkId | null,
  reason: string,
): Extract<Specs.Decision, { action: "add" }> {
  return {
    id,
    action: "add",
    content,
    placement: { file, after },
    reason,
  };
}

function e2PrdRootContent(note = "初始产品边界"): string {
  return `${[
    `<!-- @id:${E2_PRD_ROOT} -->`,
    "## E2 产品需求",
    "",
    "### 产品边界",
    note,
  ].join("\n")}\n`;
}

function e2PrdRequirementContent(note = "第一版完整需求"): string {
  return `${[
    `<!-- @id:${E2_PRD_REQUIREMENT} -->`,
    "## 完整生命周期需求",
    "",
    "**用户故事:** 作为规格维护者，我希望逐层审阅、确认和返工，以便每次决定都有完整来源。",
    "",
    "#### 验收标准",
    `1. WHEN 执行完整分层流程 THEN 系统 SHALL 保留 ${note}、来源、决定和正常变更历史。`,
  ].join("\n")}\n`;
}

function e2FsdChunk(
  id: Protocol.ChunkId,
  title: string,
  responsibility: string,
  publicInterface = "",
): string {
  return `${[
    `<!-- @id:${id} -->`,
    `## ${title}`,
    responsibility,
    "### 对外接口",
    publicInterface,
  ].join("\n")}\n`;
}

function e2TddChunk(
  id: Protocol.ChunkId,
  title: string,
  body: string,
): string {
  return `${[
    `<!-- @id:${id} -->`,
    `## ${title}`,
    body,
  ].join("\n")}\n`;
}

function e2PrdChanges(note = "第一版完整需求"): Specs.ChangeSet {
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(
    e2Node(E2_PRD_ROOT, E2_PRD_FILE, "prd", null, "root"),
    e2Node(E2_PRD_REQUIREMENT, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"),
  );
  return {
    decisions: [
      e2AddDecision(E2_PRD_ROOT, E2_PRD_FILE, e2PrdRootContent(), null, "建立唯一现行 PRD 根"),
      e2AddDecision(
        E2_PRD_REQUIREMENT,
        E2_PRD_FILE,
        e2PrdRequirementContent(note),
        E2_PRD_ROOT,
        "建立可验收的完整生命周期需求",
      ),
    ],
    graph,
  };
}

function e2RootFsdChanges(): Specs.ChangeSet {
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(
    e2Node(E2_FSD_ROOT, E2_FSD_FILE, "fsd", null, "root"),
    e2Node(E2_FSD_RESPONSIBILITY, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"),
    e2Node(E2_FSD_TEST, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "test"),
  );
  graph.add.push(
    { src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" },
    { src: E2_PRD_REQUIREMENT, dst: E2_FSD_RESPONSIBILITY, rel: "derives" },
  );
  return {
    decisions: [
      e2AddDecision(
        E2_FSD_ROOT,
        E2_FSD_FILE,
        e2FsdChunk(E2_FSD_ROOT, "E2 根模块", "组织递归模块与测试边界。"),
        null,
        "建立唯一根 FSD 文件",
      ),
      e2AddDecision(
        E2_FSD_RESPONSIBILITY,
        E2_FSD_FILE,
        e2FsdChunk(
          E2_FSD_RESPONSIBILITY,
          "orchestrator 责任",
          "负责把完整决定推进到递归子模块。",
          "export function orchestrate(request: string): Promise<string>;",
        ),
        E2_FSD_ROOT,
        "承接完整生命周期需求",
      ),
      e2AddDecision(
        E2_FSD_TEST,
        E2_FSD_FILE,
        e2FsdChunk(E2_FSD_TEST, "TEST 根模块验收", "验证递归模块协作与失败边界。"),
        E2_FSD_RESPONSIBILITY,
        "建立根模块真实 TEST",
      ),
    ],
    graph,
  };
}

function e2ChildFsdChanges(): Specs.ChangeSet {
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(
    e2Node(E2_CHILD_FSD_ROOT, E2_CHILD_FSD_FILE, "fsd", null, "root"),
    e2Node(
      E2_CHILD_RESPONSIBILITY,
      E2_CHILD_FSD_FILE,
      "fsd",
      E2_CHILD_FSD_ROOT,
      "responsibility",
    ),
    e2Node(E2_CHILD_TEST, E2_CHILD_FSD_FILE, "fsd", E2_CHILD_FSD_ROOT, "test"),
  );
  graph.add.push({
    src: E2_FSD_RESPONSIBILITY,
    dst: E2_CHILD_FSD_ROOT,
    rel: "decomposes",
  });
  return {
    decisions: [
      e2AddDecision(
        E2_CHILD_FSD_ROOT,
        E2_CHILD_FSD_FILE,
        e2FsdChunk(E2_CHILD_FSD_ROOT, "orchestrator 子模块", "细化真实层协调职责。"),
        null,
        "递归分解 orchestrator 模块",
      ),
      e2AddDecision(
        E2_CHILD_RESPONSIBILITY,
        E2_CHILD_FSD_FILE,
        e2FsdChunk(
          E2_CHILD_RESPONSIBILITY,
          "engine 责任",
          "执行完整决定、确认和返工。",
          "export function runLayer(input: { request: string }): Promise<{ revision: string }>;",
        ),
        E2_CHILD_FSD_ROOT,
        "形成叶模块文件级设计入口",
      ),
      e2AddDecision(
        E2_CHILD_TEST,
        E2_CHILD_FSD_FILE,
        e2FsdChunk(E2_CHILD_TEST, "TEST 子模块验收", "验证 engine 的成功、拒绝和恢复。"),
        E2_CHILD_RESPONSIBILITY,
        "建立子模块真实 TEST",
      ),
    ],
    graph,
  };
}

function e2TddChanges(): Specs.ChangeSet {
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(
    e2Node(E2_TDD_ROOT, E2_TDD_FILE, "tdd", null, "root"),
    e2Node(E2_TDD_TEST, E2_TDD_FILE, "tdd", E2_TDD_ROOT, "test"),
  );
  graph.add.push({ src: E2_CHILD_RESPONSIBILITY, dst: E2_TDD_ROOT, rel: "details" });
  graph.artifactBindings.set.push({
    tdd: E2_TDD_FILE,
    owner: E2_TDD_ROOT,
    target: E2_ARTIFACT,
  });
  return {
    decisions: [
      e2AddDecision(
        E2_TDD_ROOT,
        E2_TDD_FILE,
        e2TddChunk(E2_TDD_ROOT, "engine 文件设计", "定义唯一目标、有限写入边界和错误语义。"),
        null,
        "细化叶模块为唯一文件设计",
      ),
      e2AddDecision(
        E2_TDD_TEST,
        E2_TDD_FILE,
        e2TddChunk(E2_TDD_TEST, "engine 文件单元 TEST", "验证成功、陈旧输入、越权和恢复。"),
        E2_TDD_ROOT,
        "建立文件级单元判据",
      ),
    ],
    graph,
  };
}

async function e2ReviewAndApply(input: {
  fixture: E2Fixture;
  layer: Protocol.Layer;
  scope: SpecScope;
  changes: Specs.ChangeSet | ((discussion: Discussion) => Specs.ChangeSet);
  request?: string;
  includeChunks?: Protocol.ChunkId[];
  includeArtifactPaths?: Protocol.ProjectPath[];
}): Promise<E2ReviewApply> {
  const request = input.request ?? input.fixture.request;
  const discussion = e2Data(await reviewLayer({
    project: input.fixture.project,
    layer: input.layer,
    request,
    scope: input.scope,
    ...(input.includeChunks === undefined ? {} : { includeChunks: input.includeChunks }),
    ...(input.includeArtifactPaths === undefined ? {} : { includeArtifactPaths: input.includeArtifactPaths }),
  }), `${input.layer} reviewLayer`);
  const applyInput: ApplyLayerDecisionInput = {
    project: input.fixture.project,
    layer: input.layer,
    request,
    contextToken: discussion.contextToken,
    changes: typeof input.changes === "function" ? input.changes(discussion) : input.changes,
    ...(input.includeChunks === undefined ? {} : { includeChunks: input.includeChunks }),
    ...(input.includeArtifactPaths === undefined ? {} : { includeArtifactPaths: input.includeArtifactPaths }),
  };
  const applied = e2Data(await applyLayerDecision(applyInput), `${input.layer} applyLayerDecision`);
  return { discussion, applied, input: applyInput };
}

async function e2CreatePrd(
  fixture: E2Fixture,
  note = "第一版完整需求",
  request = fixture.request,
): Promise<E2ReviewApply> {
  return e2ReviewAndApply({
    fixture,
    layer: "prd",
    scope: { kind: "prd", file: E2_PRD_FILE },
    changes: e2PrdChanges(note),
    request,
  });
}

async function e2CreatePrdAndConfirm(fixture: E2Fixture): Promise<{
  prd: E2ReviewApply;
  confirmation: LayerConfirmation;
}> {
  const prd = await e2CreatePrd(fixture);
  const confirmation = e2Data(await confirmLayer({
    project: fixture.project,
    layer: "prd",
  }), "confirm PRD");
  expect(confirmation.phase).toBe("prd-confirm");
  return { prd, confirmation };
}

async function e2CreateFsdHierarchy(fixture: E2Fixture): Promise<{
  root: E2ReviewApply;
  child: E2ReviewApply;
}> {
  const root = await e2ReviewAndApply({
    fixture,
    layer: "fsd",
    scope: { kind: "fsd", file: E2_FSD_FILE, parent: E2_PRD_ROOT },
    changes: e2RootFsdChanges(),
  });
  const child = await e2ReviewAndApply({
    fixture,
    layer: "fsd",
    scope: {
      kind: "decompose",
      parent: E2_FSD_RESPONSIBILITY,
      childRoot: E2_CHILD_FSD_ROOT,
      file: E2_CHILD_FSD_FILE,
    },
    changes: e2ChildFsdChanges(),
  });
  return { root, child };
}

async function e2FsdReadyFixture(): Promise<{
  fixture: E2Fixture;
  prd: E2ReviewApply;
  fsd: Awaited<ReturnType<typeof e2CreateFsdHierarchy>>;
}> {
  const fixture = await e2OpenFixture();
  const { prd } = await e2CreatePrdAndConfirm(fixture);
  const fsd = await e2CreateFsdHierarchy(fixture);
  return { fixture, prd, fsd };
}

async function e2ReviewContext(fixture: E2Fixture): Promise<{
  snapshot: Specs.MutationSnapshot;
  context: InterfaceReviewContext;
}> {
  const snapshot = e2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "version", id: fixture.version },
  }), "read review snapshot");
  const records = e2Data(await readInterfaceReviewRecords({
    project: fixture.project,
    version: fixture.version,
  }), "read interface review records");
  const context = e2Data(buildInterfaceReviewContext({
    snapshot: snapshot.semantic,
    existing: records.records,
  }), "build interface review context");
  return { snapshot, context };
}

function e2Anchor(
  context: InterfaceReviewContext,
  target: Protocol.ChunkId,
  api: string,
): ReviewAnchor {
  const source = context.sources.find((candidate) =>
    candidate.chunk_id === target && candidate.content.includes(api));
  if (source === undefined) throw new Error(`缺少 ${target}.${api} 的完整接口来源`);
  const lines = source.content.split("\n");
  const line = lines.findIndex((item) => item.includes(api));
  if (line < 0) throw new Error(`缺少 ${target}.${api} 的接口定位行`);
  return { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
}

function e2ReviewApi(target: Protocol.ChunkId): "orchestrate" | "runLayer" {
  if (target === E2_FSD_RESPONSIBILITY) return "orchestrate";
  if (target === E2_CHILD_RESPONSIBILITY) return "runLayer";
  throw new Error(`E2 fixture 没有声明 ${target} 的可调用接口`);
}

function e2ReviewScenario(input: {
  target: Protocol.ChunkId;
  kind: ReviewScenario["kind"];
  index: number;
  anchor: ReviewAnchor;
}): ReviewScenario {
  const api = e2ReviewApi(input.target);
  const rejected = (code: Protocol.ErrorCode): string => JSON.stringify({
    settled: "rejected",
    error: { code },
  });
  let inputJson: string;
  let expectedResultJson: string;
  let continuation: string;
  if (api === "orchestrate") {
    inputJson = input.kind === "invalid_input"
      ? JSON.stringify(42)
      : JSON.stringify(E2_REQUEST);
    expectedResultJson = input.kind === "success" || input.kind === "compatibility"
      ? JSON.stringify("orchestration-accepted")
      : rejected(input.kind === "failure_recovery" ? "WRITE_FAILED"
        : input.kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR");
    continuation = input.kind === "success" || input.kind === "compatibility"
      ? "调用方 await Promise<string> 并将返回字符串作为编排结果。"
      : "调用方捕获 Promise rejection，按稳定错误码停止并查询当前阶段。";
  } else {
    inputJson = input.kind === "invalid_input"
      ? JSON.stringify({ request: 42 })
      : JSON.stringify({ request: E2_REQUEST });
    expectedResultJson = input.kind === "success" || input.kind === "compatibility"
      ? JSON.stringify({ revision: "a".repeat(64) })
      : rejected(input.kind === "failure_recovery" ? "WRITE_FAILED"
        : input.kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR");
    continuation = input.kind === "success" || input.kind === "compatibility"
      ? "调用方 await Promise<{revision:string}> 并用返回的 mutation revision 读取同一版本状态。"
      : "调用方捕获 Promise rejection；恢复类错误查询实际业务状态后重新讨论，输入或阶段错误不得写入。";
  }
  return {
    id: `${input.kind}_${input.index + 1}`,
    kind: input.kind,
    api,
    inputJson,
    expectedResultJson,
    continuation,
    basis: [{ ...input.anchor }],
  };
}

function e2ReviewSubmission(
  context: InterfaceReviewContext,
  mutationId = e2ChangeId("e2-review"),
): InterfaceReviewSubmission {
  return {
    protocol: "interface-review/1",
    mutationId,
    requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "new-model-e2-tests" },
    items: context.targets.map((target): InterfaceReviewItem => {
      const api = e2ReviewApi(target.target_chunk);
      const anchor = e2Anchor(context, target.target_chunk, api);
      const checks: InterfaceReviewCheck[] = E2_CRITERIA.map((criterion) => ({
        criterion,
        verdict: criterion === "D19.10" ? "not_applicable" : "supported",
        rationale: criterion === "D19.10"
          ? "该层协调接口按项目串行，无回调、事件、取消或可重入并发面。"
          : `${criterion} 的输入、结果、失败、顺序和失败边界均位于本次完整接口来源。`,
        anchors: [{ ...anchor }],
      }));
      const scenarios = target.required_scenario_kinds.map((kind, index) =>
        e2ReviewScenario({ target: target.target_chunk, kind, index, anchor }));
      return {
        targetChunk: target.target_chunk,
        sourceFingerprint: target.source_fingerprint,
        checks,
        scenarios,
      };
    }),
  };
}

function e2SourceRef(
  snapshot: Specs.Snapshot,
  id: Protocol.ChunkId,
): Specs.ChunkSourceRef {
  const chunk = snapshot.chunks.find((candidate) => candidate.id === id);
  const document = chunk === undefined
    ? undefined
    : snapshot.documents.find((candidate) => candidate.file === chunk.file);
  const range = document?.chunks.find((candidate) => candidate.id === id);
  if (chunk === undefined || document === undefined || range === undefined) {
    throw new Error(`无法为 ${id} 绑定真实当前来源`);
  }
  return {
    file: chunk.file,
    documentSha256: document.sha256,
    range: { ...range },
  };
}

function e2MigrationHashEvidence(
  chunks: readonly Specs.Chunk[],
  documents: readonly Specs.DocumentSnapshot[],
): Array<{
  id: Protocol.ChunkId;
  file: Protocol.SpecFile;
  sourceVersion: Protocol.VersionRef;
  documentVersion: Protocol.VersionRef | null;
  sourceSha256: Protocol.Sha256;
  chunkContentSha256: Protocol.Sha256;
  rangeSha256: Protocol.Sha256 | null;
  rangeBytesSha256: Protocol.Sha256 | null;
  rangeEqualsChunkContent: boolean;
}> {
  return chunks.map((chunk) => {
    const document = documents.find((candidate) => candidate.file === chunk.file);
    const range = document?.chunks.find((candidate) => candidate.id === chunk.id);
    const rangeBytes = document === undefined || range === undefined
      ? null
      : Buffer.from(document.content, "utf8").subarray(range.startByte, range.endByte);
    const chunkBytes = Buffer.from(chunk.content, "utf8");
    return {
      id: chunk.id,
      file: chunk.file,
      sourceVersion: structuredClone(chunk.source.version),
      documentVersion: document === undefined ? null : structuredClone(document.version),
      sourceSha256: chunk.source.sha256,
      chunkContentSha256: e2Sha256(chunkBytes),
      rangeSha256: range?.sha256 ?? null,
      rangeBytesSha256: rangeBytes === null ? null : e2Sha256(rangeBytes),
      rangeEqualsChunkContent: rangeBytes !== null && rangeBytes.equals(chunkBytes),
    };
  });
}

function e2MigrationDisposition(
  discussion: Discussion,
  sourceId: Protocol.ChunkId,
  targetIds: Protocol.ChunkId[],
): NonNullable<Specs.ChangeSet["migration"]>["chunks"][number] {
  const migration = discussion.input.migration;
  const source = migration?.sourceChunks.find((chunk) => chunk.id === sourceId);
  const document = migration?.sourceDocuments.find((entry) => entry.file === source?.file);
  const range = document?.chunks.find((entry) => entry.id === sourceId);
  if (source === undefined || document === undefined || range === undefined) {
    throw new Error(`Discussion omitted the immutable migration source ${sourceId}`);
  }
  const origin = discussion.input.items.find((item) => item.view === "before" && item.continuation === undefined &&
    (item.projection === "full" && item.source.chunk === sourceId && item.source.sha256 === source.source.sha256 ||
      item.projection === "document" && item.source.file === document.file && item.source.sha256 === document.sha256 &&
        item.coveredChunks.some((covered) => covered.chunk === sourceId && covered.sha256 === source.source.sha256)));
  if (origin === undefined) throw new Error(`Discussion did not provide the exact original source ${sourceId}`);
  expect(range.sha256).toBe(source.source.sha256);
  expect(origin.source.version).toEqual(source.source.version);
  expect(origin.content).toBe(origin.projection === "document" ? document.content : source.content);
  return {
    source_id: sourceId,
    before_hash: range.sha256,
    action: "replace",
    target_ids: [...targetIds],
    reason: `以显式新模型目标累计替换 ${sourceId}`,
  };
}

function e2MigrationPrdChanges(discussion: Discussion): Specs.ChangeSet {
  const active = e2PrdChanges("归并两项旧需求后的完整现行需求");
  return {
    ...active,
    migration: {
      protocol: "spec-migration/1",
      chunks: [
        e2MigrationDisposition(discussion, E2_LEGACY_PRD_ROOT, [E2_PRD_ROOT]),
        e2MigrationDisposition(discussion, E2_LEGACY_REQ_A, [E2_PRD_REQUIREMENT]),
        e2MigrationDisposition(discussion, E2_LEGACY_REQ_B, [E2_PRD_REQUIREMENT]),
      ],
      artifacts: [],
      auxiliary_files: [],
    },
  };
}

function e2MigrationFsdActiveChanges(): Specs.ChangeSet {
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(
    e2Node(E2_FSD_ROOT, E2_FSD_FILE, "fsd", null, "root"),
    e2Node(E2_FSD_RESPONSIBILITY, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"),
    e2Node(E2_MIGRATION_SECONDARY, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"),
    e2Node(E2_FSD_TEST, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "test"),
  );
  graph.add.push({ src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" });
  graph.artifactBindings.set.push({ owner: E2_FSD_TEST, target: "tests/e2-migration-module.test.ts" });
  graph.testCoverage.set.push({ test: E2_FSD_TEST, kind: "module", subjects: [E2_FSD_RESPONSIBILITY, E2_MIGRATION_SECONDARY],
    childTests: [], unitTargets: [], testTdds: [], requiredRuns: [{ id: "e2_migration_module", scenario: null }] });
  return {
    decisions: [
      e2AddDecision(
        E2_FSD_ROOT,
        E2_FSD_FILE,
        e2FsdChunk(E2_FSD_ROOT, "E2 migration 根模块", "组织归并后的两个模块责任。"),
        null,
        "建立迁移后的唯一根 FSD",
      ),
      e2AddDecision(
        E2_FSD_RESPONSIBILITY,
        E2_FSD_FILE,
        e2FsdChunk(
          E2_FSD_RESPONSIBILITY,
          "orchestrator 责任",
          "承接旧第一模块并协调完整流程。",
          "export function orchestrate(request: string): Promise<string>;",
        ),
        E2_FSD_ROOT,
        "承接主要旧模块职责",
      ),
      e2AddDecision(
        E2_MIGRATION_SECONDARY,
        E2_FSD_FILE,
        e2FsdChunk(E2_MIGRATION_SECONDARY, "secondary 责任", "承接旧第二模块并保持独立边界。"),
        E2_FSD_RESPONSIBILITY,
        "承接第二项旧模块职责",
      ),
      e2AddDecision(
        E2_FSD_TEST,
        E2_FSD_FILE,
        e2FsdChunk(E2_FSD_TEST, "TEST migration 模块验收", "验证归并、来源与缺处置拒绝。"),
        E2_MIGRATION_SECONDARY,
        "建立迁移后模块 TEST",
      ),
    ],
    graph,
  };
}

function e2MigrationFsdInitialChanges(discussion: Discussion): Specs.ChangeSet {
  return {
    ...e2MigrationFsdActiveChanges(),
    migration: {
      protocol: "spec-migration/1",
      chunks: [
        e2MigrationDisposition(discussion, E2_LEGACY_FSD_ROOT, [E2_FSD_ROOT]),
        e2MigrationDisposition(discussion, E2_LEGACY_FSD_A, [E2_FSD_RESPONSIBILITY]),
      ],
      artifacts: [],
      auxiliary_files: [],
    },
  };
}

function e2MigrationFsdCompletionChanges(discussion: Discussion): Specs.ChangeSet {
  return {
    decisions: [],
    graph: e2EmptyGraphDelta(),
    migration: {
      protocol: "spec-migration/1",
      chunks: [
        e2MigrationDisposition(discussion, E2_LEGACY_FSD_ROOT, [E2_FSD_ROOT]),
        e2MigrationDisposition(discussion, E2_LEGACY_FSD_A, [E2_FSD_RESPONSIBILITY, E2_MIGRATION_SECONDARY]),
        e2MigrationDisposition(discussion, E2_LEGACY_FSD_B, [E2_MIGRATION_SECONDARY]),
      ],
      artifacts: [],
      auxiliary_files: [],
    },
  };
}

function e2SparseDecisions(input: {
  discussion: Discussion;
  snapshot: Specs.Snapshot;
  modifications?: Readonly<Record<string, string>>;
}): Specs.Decision[] {
  return Object.entries(input.modifications ?? {}).map(([id, content]) => {
    if (!input.discussion.input.requiredDecisions.includes(id)) {
      throw new Error(`Missing current discussion source for ${id}`);
    }
    return { id, action: "modify", before: e2SourceRef(input.snapshot, id), content, reason: `Apply actual change to ${id}` };
  });
}

function e2HistoricalChange(before: Specs.MutationSnapshot, changes: Specs.ChangeSet,
  layer: Protocol.Layer): ReturnType<typeof specProposals.projectHistoricalSpecChange> {
  const previous = before.history?.batches ?? [];
  const prior = previous.at(-1);
  if (prior === undefined) throw new Error("The historical fixture needs the genuine preceding change record");
  const archived: Omit<Specs.ChangeBatch, "id"> = {
    baseRevision: before.revision, changes,
    validation: { stage: layer, policy: before.policy, pendingAllowed: true, required: [] },
    candidateSemanticRevision: prior.candidateSemanticRevision,
    reportFingerprint: prior.reportFingerprint,
  };
  const digest = hashChangeBatch(archived);
  if (!digest.ok) return digest;
  const id = `chg-${digest.data}`;
  const history: Specs.ChangeHistory = {
    protocol: "spec-change/1", basedOnRevision: before.history!.basedOnRevision,
    batches: [...previous, { ...archived, id }],
  };
  return specProposals.projectHistoricalSpecChange({ before, history, batchIndex: previous.length, changes });
}

function e2ReadLedger(fixture: E2Fixture): E2Ledger {
  const file = path.join(
    fixture.project.metaRoot,
    "spec-lifecycle",
    `${fixture.version}.json`,
  );
  return JSON.parse(fs.readFileSync(file, "utf8")) as E2Ledger;
}

async function e2ReadBase(fixture: E2Fixture): Promise<Specs.Snapshot> {
  const state = e2ReadLedger(fixture);
  return e2Data(await readLayerSource({ project: fixture.project, version: fixture.version, source: state.base }),
    "read complete immutable opening source");
}

async function e2ExpectFsdUnchanged(fixture: E2Fixture, before: Specs.Snapshot): Promise<void> {
  const after = e2Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: fixture.version } }), "read current FSD facts").semantic;
  expect(after.documents.filter((document) => document.file.startsWith("fsd/")))
    .toEqual(before.documents.filter((document) => document.file.startsWith("fsd/")));
  expect(after.chunks.filter((chunk) => chunk.layer === "fsd"))
    .toEqual(before.chunks.filter((chunk) => chunk.layer === "fsd"));
  expect(after.edges.filter((edge) => edge.rel !== "details"))
    .toEqual(before.edges.filter((edge) => edge.rel !== "details"));
}

function e2ProjectPath(
  fixture: E2Fixture,
  projectPath: Protocol.ProjectPath,
): string {
  return path.resolve(fixture.project.cwd, ...projectPath.split("/"));
}

function e2ItemCovers(
  item: Discussion["input"]["items"][number],
  id: Protocol.ChunkId,
): boolean {
  return item.source.chunk === id || item.coveredChunks.some((source) => source.chunk === id);
}

function e2PrdModifyChanges(
  discussion: Discussion,
  snapshot: Specs.Snapshot,
  note: string,
): Specs.ChangeSet {
  return {
    decisions: e2SparseDecisions({
      discussion,
      snapshot,
      modifications: {
        [E2_PRD_REQUIREMENT]: e2PrdRequirementContent(note),
      },
    }),
    graph: e2EmptyGraphDelta(),
  };
}

async function e2ConfirmFsd(
  fixture: E2Fixture,
): Promise<{
  context: InterfaceReviewContext;
  submission: InterfaceReviewSubmission;
  confirmation: LayerConfirmation;
}> {
  const { context } = await e2ReviewContext(fixture);
  const submission = e2ReviewSubmission(context);
  const confirmation = e2Data(await confirmLayer({
    project: fixture.project,
    layer: "fsd",
    review: submission,
  }), "confirm FSD with D19 review");
  expect(confirmation).toMatchObject({
    version: fixture.version,
    layer: "fsd",
    phase: "fsd-confirm",
    interfaceReview: { state: "valid" },
  });
  return { context, submission, confirmation };
}

function e2FsdTestOnlyTddChanges(): Specs.ChangeSet {
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(
    e2Node(E2_TDD_ROOT, E2_TDD_FILE, "tdd", null, "root"),
    e2Node(E2_TDD_TEST, E2_TDD_FILE, "tdd", E2_TDD_ROOT, "test"),
  );
  graph.add.push({ src: E2_CHILD_TEST, dst: E2_TDD_ROOT, rel: "details" });
  graph.artifactBindings.set.push({
    tdd: E2_TDD_FILE,
    owner: E2_TDD_ROOT,
    target: "tests/e2-module.test.ts",
  });
  graph.testCoverage.set.push({
    test: E2_TDD_TEST,
    kind: "unit",
    subjects: [E2_TDD_ROOT],
    testTdds: [E2_TDD_FILE],
    childTests: [],
    unitTargets: [],
    requiredRuns: [{
      id: "quality_e2_module_test",
      testTdd: E2_TDD_FILE,
      scenario: null,
    }],
  });
  return {
    decisions: [
      e2AddDecision(
        E2_TDD_ROOT,
        E2_TDD_FILE,
        e2TddChunk(E2_TDD_ROOT, "E2 module test file", "定义模块测试制品完整设计。"),
        null,
        "只建立 TEST 承接，用于确认门禁反例",
      ),
      e2AddDecision(
        E2_TDD_TEST,
        E2_TDD_FILE,
        e2TddChunk(E2_TDD_TEST, "E2 module test quality", "验证测试文件可独立执行与清理。"),
        E2_TDD_ROOT,
        "建立测试制品自身质量判据",
      ),
    ],
    graph,
  };
}

async function e3AppendEvidenceRecord(input: {
  fixture: E2Fixture;
  snapshot: Specs.MutationSnapshot;
  kind: "generation" | "acceptance";
  id: string;
  affected: Protocol.ChunkId;
}): Promise<EvidenceRecord> {
  const chunk = input.snapshot.semantic.chunks.find((candidate) =>
    candidate.id === input.affected);
  if (chunk === undefined) throw new Error(`缺少 E3 evidence source ${input.affected}`);
  const manifest = e2Data(bindSources({
    policyVersion: "e3-shared-helper/1",
    sources: [{
      kind: "chunk",
      view: "current",
      projection: "content",
      version: { kind: "version", id: input.fixture.version },
      id: chunk.id,
      state: "loaded",
      sha256: chunk.source.sha256,
    }],
  }), `bind ${input.kind} evidence source`);
  const payload = new Uint8Array(Buffer.from(JSON.stringify({
    schema: `${input.kind}-helper-test/1`,
    subject: input.affected,
  }), "utf8"));
  const record: EvidenceRecord = {
    id: input.id,
    kind: input.kind,
    schema: `${input.kind}/1`,
    version: input.fixture.version,
    recordedAt: "2026-11-07T00:00:00.000Z",
    payload,
    payloadHash: e2Sha256(payload),
    manifest,
  };
  const before = e2Data(await readRecords({
    project: input.fixture.project,
    version: input.fixture.version,
    kind: input.kind,
  }), `read ${input.kind} ledger before append`);
  const writes = e2Data(proposeRecord({
    project: input.fixture.project,
    record,
    existing: before,
  }), `propose ${input.kind} record`);
  await e2ExecuteWriteSets({
    project: input.fixture.project,
    version: { kind: "version", id: input.fixture.version },
    sourceRevision: input.snapshot.revision,
    writeSets: [writes],
    label: `append ${input.kind} evidence`,
  });
  return record;
}

function e3InvalidationIndexPaths(plan: EvidenceInvalidationPlan): string[] {
  return plan.writes.flatMap((writeSet) => writeSet.changes)
    .map((change) => change.path)
    .filter((file) => file.endsWith("/index.json"));
}

describe("e3_model_manager_shared_helpers", () => {
  it("validates kinds/snapshots at the exported boundary and preserves explicit empty semantics", { timeout: 30_000 }, async () => {
    const fixture = await e2OpenFixture();
    const snapshot = e2Data(await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "version", id: fixture.version },
    }), "read E3 helper snapshot");
    const base = {
      project: fixture.project,
      version: fixture.version,
      mutationId: e2ChangeId("e3-invalidation"),
      ids: [E2_PRD_ROOT],
      snapshots: [snapshot.semantic],
      graphChanged: true,
      reason: "E3 exported helper input contract",
    };
    expect(await proposeEvidenceInvalidations({ ...base, kinds: [] })).toEqual({
      ok: true,
      data: { writes: [], recordIds: [], deliveryIds: [] },
    });

    const invokeUnknown = proposeEvidenceInvalidations as unknown as (
      input: unknown,
    ) => Promise<Protocol.Result<EvidenceInvalidationPlan>>;
    const sparseKinds = new Array(1);
    const sparseSnapshots = new Array(1);
    for (const [label, input, field] of [
      ["unknown kind", { ...base, kinds: ["unknown"] }, "input.kinds"],
      ["sparse kinds", { ...base, kinds: sparseKinds }, "input.kinds"],
      ["empty snapshots", { ...base, snapshots: [], kinds: [] }, "input.snapshots"],
      ["sparse snapshots", { ...base, snapshots: sparseSnapshots }, "input.snapshots"],
    ] as const) {
      const failure = e2Failure(await invokeUnknown(input), "USAGE_ERROR");
      expect(failure.details?.issues, label).toEqual(expect.arrayContaining([
        expect.objectContaining({ field }),
      ]));
    }

  });

  it("defaults to all evidence kinds and lets the Generation owner exclude its index without duplicate writes", { timeout: 30_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    const reviewed = await e2ConfirmFsd(fixture);
    const snapshot = e2Data(await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "version", id: fixture.version },
    }), "read E3 evidence snapshot");
    const generation = await e3AppendEvidenceRecord({
      fixture,
      snapshot,
      kind: "generation",
      id: "e3-generation-record",
      affected: E2_FSD_RESPONSIBILITY,
    });
    const acceptance = await e3AppendEvidenceRecord({
      fixture,
      snapshot,
      kind: "acceptance",
      id: "e3-acceptance-record",
      affected: E2_FSD_RESPONSIBILITY,
    });
    const reviewLedger = e2Data(await readRecords({
      project: fixture.project,
      version: fixture.version,
      kind: "review",
    }), "read E3 review ledger");
    expect(reviewLedger.activeIds).toHaveLength(1);
    const reviewId = reviewLedger.activeIds[0]!;
    const forceReviewIds = reviewed.context.targets.map((target) => target.target_chunk);
    const common = {
      project: fixture.project,
      version: fixture.version,
      mutationId: e2ChangeId("e3-invalidation"),
      ids: [E2_FSD_RESPONSIBILITY],
      snapshots: [snapshot.semantic],
      graphChanged: false,
      forceReviewIds,
      reason: "E3 evidence owner selection",
    };

    const allKinds = e2Data(await proposeEvidenceInvalidations({
      ...common,
    }), "propose all evidence invalidations");
    expect(e3InvalidationIndexPaths(allKinds)).toEqual([
      `project-docs/.meta/evidence/${fixture.version}/review/index.json`,
      `project-docs/.meta/evidence/${fixture.version}/generation/index.json`,
      `project-docs/.meta/evidence/${fixture.version}/acceptance/index.json`,
    ]);
    expect(allKinds.recordIds).toEqual(
      [reviewId, generation.id, acceptance.id].sort(),
    );
    expect(allKinds.deliveryIds).toEqual([generation.id]);

    const ownerSplit = e2Data(await proposeEvidenceInvalidations({
      ...common,
      kinds: ["acceptance", "review", "acceptance"],
    }), "propose review/acceptance invalidations");
    expect(e3InvalidationIndexPaths(ownerSplit)).toEqual([
      `project-docs/.meta/evidence/${fixture.version}/review/index.json`,
      `project-docs/.meta/evidence/${fixture.version}/acceptance/index.json`,
    ]);
    expect(ownerSplit.recordIds).toEqual([reviewId, acceptance.id].sort());
    expect(ownerSplit.deliveryIds).toEqual([]);
    expect(e3InvalidationIndexPaths(ownerSplit).filter((file) =>
      file.includes("/generation/"))).toEqual([]);
  });
});

describe("quality_new_model_tests", () => {
  it("reads complete request, semantic revision, epochs and pending without writing a source inventory", { timeout: 30_000 }, async () => {
    const fixture = await e2OpenFixture();
    const initialBytes = treeSnapshot(fixture.root);
    const empty = e2Data(await readLayerLifecycleView({ project: fixture.project, version: fixture.version }), "empty lifecycle view");
    expect(empty).toMatchObject({ version: fixture.version, originalRequest: null, epochs: { prd: 0, fsd: 0, tdd: 0 }, pending: [] });
    expect(treeSnapshot(fixture.root)).toEqual(initialBytes);
    const created = await e2CreatePrd(fixture);
    const beforeRead = treeSnapshot(fixture.root);
    const current = e2Data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: fixture.version } }), "current lifecycle facts");
    const view = e2Data(await readLayerLifecycleView({ project: fixture.project, version: fixture.version }), "ordinary lifecycle view");
    expect(view).toMatchObject({ version: fixture.version, originalRequest: fixture.request, revision: current.semantic.revision });
    const impacts = e2Data(await readPendingLayerImpacts({ project: fixture.project, version: fixture.version }), "ordinary pending");
    expect(view.pending).toEqual(impacts);
    expect(view.pending).toEqual(e2ReadLedger(fixture).pending.filter((issue) => issue.code === "IMPACT_PENDING"));
    expect(view.epochs.prd).toBe(empty.epochs.prd + 1);
    expect(e2ReadLedger(fixture).base.path).toBe(`project-docs/.meta/versions/${fixture.version}.yaml`);
    expect(Object.keys(beforeRead).filter((file) => file.startsWith(".meta/spec-lifecycle/") && !file.endsWith("/")))
      .toEqual([`.meta/spec-lifecycle/${fixture.version}.json`]);
    expect(current.history?.batches).toHaveLength(1);
    expect(current.history?.batches[0]?.id).toMatch(/^chg-/);
    expect(created.applied.changed).toEqual(expect.arrayContaining([E2_PRD_ROOT, E2_PRD_REQUIREMENT]));
    expect((await e2ReadBase(fixture)).chunks).toEqual([]);
    expect(treeSnapshot(fixture.root)).toEqual(beforeRead);
  });

  it("rejects ordinary invalid artifact selections before reading project sources", async () => {
    const cwd = path.join(os.tmpdir(), "ait-selector-boundary-no-project");
    const project = { cwd, docsRoot: path.join(cwd, "project-docs/docs"), metaRoot: path.join(cwd, "project-docs/.meta") };
    const invoke = reviewLayer as unknown as (input: unknown) => ReturnType<typeof reviewLayer>;
    for (const includeArtifactPaths of [null, {}, "config.json", [42], [""], [" "], ["a", "b"], ["a", "a"],
      ["/outside"], ["C:/outside"], ["a/../b"], ["a\\b"], ["a//b"], ["a/"]]) {
      e2Failure(await invoke({ project, layer: "tdd", request: E2_REQUEST,
        scope: { kind: "tdd", file: E2_TDD_FILE, parent: E2_CHILD_RESPONSIBILITY }, includeArtifactPaths }), "USAGE_ERROR");
    }
  });

  function pureValidationFixture(): {
    root: ProjectRoot;
    input: { snapshot: Specs.Snapshot; validation: Specs.ValidationInput };
  } {
    const root = makeRoot();
    const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
    fs.writeFileSync(path.join(root.docs, "pure-validator-sentinel.bin"), Buffer.from([0, 255, 10, 13, 128]));
    const snapshot = e2Data(emptySpecState({ project }), "pure validator empty semantic snapshot").snapshot;
    const validation: Specs.ValidationInput = {
      stage: "prd", required: [], pendingAllowed: true,
      policy: {
        profile: "spec-evolution/1", strictCore: true, fingerprint: "0".repeat(64),
        configuredPolicy: { generationReceipts: "report", targetFileExistence: "warn", derivesResidue: "warn", artifactScopes: [] },
      },
    };
    return { root, input: { snapshot, validation } };
  }

  it("keeps ordinary pure-validator input and report fingerprints deterministic", () => {
    const { root, input } = pureValidationFixture(), before = treeSnapshot(root);
    const ordinary = Object.freeze(input), original = JSON.stringify(ordinary);
    const first = e2Data(validateSpec(ordinary), "ordinary pure validator request");
    const second = e2Data(validateSpec(structuredClone(input)), "equivalent pure validator request");
    expect(input.snapshot.graphSchema).toBe("ait-specgraph/2");
    expect(first).toMatchObject({ passed: true, issues: [] });
    expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(second).toEqual(first);
    const finalInput = { ...input, validation: { ...input.validation, stage: "final" as const } };
    const final = e2Data(validateSpec(finalInput), "empty graph at the final validation gate");
    expect(final).toMatchObject({ passed: false, issues: expect.arrayContaining([
      expect.objectContaining({ code: "SPEC_INVALID", severity: "block",
        message: "An empty initialized snapshot cannot be presented as a completed final specification." }),
    ]) });
    expect(final.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(final.fingerprint).not.toBe(first.fingerprint);
    expect(e2Data(validateSpec(structuredClone(finalInput)), "equivalent empty final validation request")).toEqual(final);
    expect(JSON.stringify(ordinary)).toBe(original);
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("isolates the new lifecycle fixture and initializes it only through production codecs and finite writes", { timeout: 30_000 }, async () => {
    const sourceFile = path.resolve("tests/new-model.test.ts");
    const sourceBefore = e2Sha256(fs.readFileSync(sourceFile));
    const fixture = await e2OpenFixture();
    const relative = path.relative(os.tmpdir(), fixture.project.cwd);
    expect(relative).not.toMatch(/^\.\.(?:[\\/]|$)/);
    expect(path.resolve(fixture.project.cwd)).not.toBe(path.resolve(process.cwd()));

    const baseline = e2Data(await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "baseline" },
    }), "quality read baseline");
    expect(baseline).toMatchObject({
      semantic: {
        profile: "spec-evolution/1",
        chunks: [],
        documents: [],
      },
      profileState: {
        persisted: "spec-evolution/1",
        view: "spec-evolution/1",
      },
    });
    expect(e2Data(await readVersionSnapshot({
      project: fixture.project,
      version: fixture.version,
    }), "quality read opened version")).toMatchObject({
      version: fixture.version,
      phase: "empty",
    });
    expect(e2Sha256(fs.readFileSync(sourceFile))).toBe(sourceBefore);
  });

  it("keeps the legacy protection definitions and forbids skipped new-model E2 cases", () => {
    const source = fs.readFileSync(path.resolve("tests/new-model.test.ts"), "utf8");
    const marker = source.indexOf("// spec-evolution/1 E2：真实版本入口");
    expect(marker).toBeGreaterThan(0);
    const legacy = source.slice(0, marker);
    const added = source.slice(marker);
    for (const title of [
      "背景+令牌→写入→confirm→下层 create 的相位链；四出生地建边；正文零关系残留",
      "TDD 返工清空生成凭证和确认计划，重新确认后旧 token 仍失效",
      "decompose 自定义 file/overrides/action 的同意图讨论与写入成功，并可冻结读取",
    ]) {
      expect(legacy).toContain(title);
    }
    expect(added).toContain('describe("quality_new_model_tests"');
    expect(added).toContain('describe("unit_model_manager"');
    expect(added).not.toMatch(/\b(?:describe|it|test)\.(?:skip|only|todo)\b/);
  });
});

describe("unit_model_manager", () => {
  it("delivers the complete PRD with free text, records only actual sparse changes and preserves four-action history", { timeout: 30_000 }, async () => {
    const request = "出账后，我想一次带走本轮所有结算记录。\n如果导出失败，请保留上一次能下载的清单。";
    const fixture = await e2OpenFixture({ request });
    const sibling = `${E2_PRD_ROOT}:sibling`, added = `${E2_PRD_ROOT}:additional`;
    const scope = { kind: "prd" as const, file: E2_PRD_FILE };
    const initial = e2PrdChanges("批量导出结算清单");
    const siblingOriginal = e2PrdRequirementContent("计费联系人接收通知").replaceAll(E2_PRD_REQUIREMENT, sibling);
    initial.graph.nodes.set.push(e2Node(sibling, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
    initial.decisions.push(e2AddDecision(sibling, E2_PRD_FILE, siblingOriginal, E2_PRD_REQUIREMENT, "建立兄弟需求"));
    await e2ReviewAndApply({ fixture, layer: "prd", scope, changes: initial });
    const before = await v028Current(fixture);
    const review = async () => e2Data(await reviewLayer({ project: fixture.project, layer: "prd", request: fixture.request, scope }), "review current PRD");
    const apply = (discussion: Discussion, changes: Specs.ChangeSet) => applyLayerDecision({ project: fixture.project,
      layer: "prd", request: fixture.request, contextToken: discussion.contextToken, changes });
    const prdPath = e2ProjectPath(fixture, `project-docs/versions/${fixture.version}/${E2_PRD_FILE}`);
    const originalPrd = fs.readFileSync(prdPath, "utf8");
    const first = await review();
    const currentPrd = first.input.items.filter((entry) => entry.view === "current" && entry.projection === "document");
    expect(first.input).toMatchObject({ complete: true, request });
    expect(currentPrd.map((entry) => entry.content)).toEqual([originalPrd]);
    expect(currentPrd[0]?.content).toContain(e2PrdRootContent());
    expect(currentPrd[0]?.content).toContain(e2PrdRequirementContent("批量导出结算清单"));
    expect(currentPrd[0]?.content).toContain(siblingOriginal);
    expect(first.input.requiredDecisions).toEqual([E2_PRD_ROOT, E2_PRD_REQUIREMENT, sibling].sort());
    // The host selects the billing export requirement from the complete discussion.
    const target = E2_PRD_REQUIREMENT;
    const replacement = e2PrdRequirementContent("批量导出本轮结算清单，失败保留上次结果");
    const [modify] = e2SparseDecisions({ discussion: first, snapshot: before.semantic, modifications: { [target]: replacement } });
    if (modify?.action !== "modify") throw new Error("Missing first PRD modification");
    const keep: Specs.Decision = { id: E2_PRD_ROOT, action: "keep", before: e2SourceRef(before.semantic, E2_PRD_ROOT), reason: "旧格式保留" };
    const remove: Specs.Decision = { id: sibling, action: "delete", before: e2SourceRef(before.semantic, sibling), reason: "旧格式删除" };
    const add = e2AddDecision(added, E2_PRD_FILE,
      e2PrdRequirementContent("新增独立能力：核对账期审计记录").replaceAll(E2_PRD_REQUIREMENT, added), E2_PRD_REQUIREMENT,
      "对照现行结算清单和计费通知后，账期审计记录承担独立的追溯目标");
    const addGraph = e2EmptyGraphDelta(); addGraph.nodes.set.push(e2Node(added, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
    const mixedGraph = structuredClone(addGraph); mixedGraph.nodes.remove.push(sibling);
    const historicalChanges = { graph: mixedGraph, decisions: [modify, add, keep, remove] };
    const removalGraph = e2EmptyGraphDelta(); removalGraph.nodes.remove.push(sibling);
    const fake = { ...modify, content: before.semantic.chunks.find((chunk) => chunk.id === E2_PRD_REQUIREMENT)!.content };
    const stable = treeSnapshot(fixture.root), pending = await c21Impacts(fixture);
    const invalid: [Specs.ChangeSet, Protocol.ErrorCode][] = [
      [historicalChanges, "SPEC_INVALID"],
      [{ graph: e2EmptyGraphDelta(), decisions: [modify, keep] }, "SPEC_INVALID"],
      [{ graph: e2EmptyGraphDelta(), decisions: [modify, remove] }, "SPEC_INVALID"],
      [{ graph: e2EmptyGraphDelta(), decisions: [fake] }, "MUTATION_CONFLICT"],
      [{ graph: removalGraph, decisions: [modify] }, "MUTATION_CONFLICT"],
      [{ graph: mixedGraph, decisions: [modify, add] }, "MUTATION_CONFLICT"],
    ];
    for (const [changes, code] of invalid) {
      const refused = e2Failure(await apply(first, changes), code);
      expect(refused.details?.effect ?? "none").toBe("none");
      expect(treeSnapshot(fixture.root)).toEqual(stable);
      expect(await c21Impacts(fixture)).toEqual(pending);
    }
    const historical = e2Data(e2HistoricalChange(before, historicalChanges, "prd"), "read the archived four-action format");
    expect(historical.report.passed).toBe(true);
    expect(historical.after.semantic.chunks.map((chunk) => chunk.id).sort()).toEqual([E2_PRD_ROOT, E2_PRD_REQUIREMENT, added].sort());
    expect(historical.after.semantic.chunks.find((chunk) => chunk.id === E2_PRD_ROOT)?.content)
      .toBe(before.semantic.chunks.find((chunk) => chunk.id === E2_PRD_ROOT)?.content);
    expect(historical.after.history?.batches.at(-1)?.changes.decisions.map((decision) => decision.action).sort())
      .toEqual(["add", "delete", "keep", "modify"]);
    expect(treeSnapshot(fixture.root)).toEqual(stable);

    expect(e2Data(await apply(first, { graph: e2EmptyGraphDelta(), decisions: [modify] }), "first sparse edit"))
      .toMatchObject({ changed: [target], retained: [] });
    const middle = await v028Current(fixture), second = await review();
    e25ExpectDiscussionSource(second, "current", middle.semantic, target);
    expect(middle.history?.batches.at(-1)?.changes).toEqual({
      graph: e2EmptyGraphDelta(), decisions: [{ ...modify, placement: { file: E2_PRD_FILE, after: E2_PRD_ROOT } }],
    });
    expect(middle.semantic.chunks.find((chunk) => chunk.id === sibling)?.content).toBe(siblingOriginal);
    const originalSibling = before.semantic.documents.find((entry) => entry.file === E2_PRD_FILE)?.chunks.find((range) => range.id === sibling);
    const shiftedSibling = middle.semantic.documents.find((entry) => entry.file === E2_PRD_FILE)?.chunks.find((range) => range.id === sibling);
    const byteDelta = Buffer.byteLength(replacement) - Buffer.byteLength(e2PrdRequirementContent("批量导出结算清单"));
    expect(originalSibling).toBeDefined();
    expect(shiftedSibling).toMatchObject({ startByte: originalSibling!.startByte + byteDelta, endByte: originalSibling!.endByte + byteDelta,
      sha256: originalSibling!.sha256 });
    const siblingBody = e2PrdRequirementContent("第二项实际修改").replaceAll(E2_PRD_REQUIREMENT, sibling);
    const applied = e2Data(await apply(second, { graph: addGraph, decisions: [
      ...e2SparseDecisions({ discussion: second, snapshot: middle.semantic, modifications: { [sibling]: siblingBody } }), add,
    ] }), "second sparse edit and addition");
    expect(applied.changed.sort()).toEqual([sibling, added].sort());
    expect(applied.retained).toEqual([]);
    const addedState = await v028Current(fixture);
    expect(addedState.semantic.chunks.find((chunk) => chunk.id === target)?.content).toBe(replacement);
    expect(addedState.semantic.chunks.find((chunk) => chunk.id === sibling)?.content).toBe(siblingBody);
    expect(addedState.semantic.chunks.find((chunk) => chunk.id === added)?.content).toBe(add.content);
    const additionBatch = addedState.history?.batches.at(-1)?.changes;
    expect(additionBatch?.decisions.map(({ id, action }) => ({ id, action })).sort((left, right) => left.id.localeCompare(right.id)))
      .toEqual([{ id: added, action: "add" }, { id: sibling, action: "modify" }]);
    expect(additionBatch?.graph).toEqual(addGraph);

    const third = await review();
    const latestBody = e2PrdRequirementContent("批量导出本轮结算，失败保留上次结果和错误明细");
    const decisions = e2SparseDecisions({ discussion: third, snapshot: addedState.semantic, modifications: { [target]: latestBody } });
    expect(e2Data(await apply(third, { graph: e2EmptyGraphDelta(), decisions }), "edit the same PRD chunk against its latest source"))
      .toMatchObject({ changed: [target], retained: [] });
    const after = await v028Current(fixture);
    expect(after.semantic.chunks.find((chunk) => chunk.id === target)).toMatchObject({ file: E2_PRD_FILE, content: latestBody });
    expect(after.semantic.chunks.find((chunk) => chunk.id === E2_PRD_ROOT)?.content).toBe(e2PrdRootContent());
    expect(after.semantic.chunks.find((chunk) => chunk.id === sibling)?.content).toBe(siblingBody);
    expect(after.semantic.chunks.find((chunk) => chunk.id === added)?.content).toBe(add.content);
    expect(after.semantic.edges).toEqual(before.semantic.edges);
    expect(after.history?.batches.slice(0, before.history!.batches.length)).toEqual(before.history!.batches);
    expect(after.history?.batches.at(-1)?.changes).toEqual({ graph: e2EmptyGraphDelta(),
      decisions: [{ ...decisions[0], placement: { file: E2_PRD_FILE, after: E2_PRD_ROOT } }],
    });
    expect(e2Data(await apply(await review(), { graph: e2EmptyGraphDelta(), decisions: [] }), "empty PRD difference"))
      .toMatchObject({ changed: [], retained: [] });
    const unchanged = await v028Current(fixture);
    expect(unchanged.semantic.documents).toEqual(after.semantic.documents);
    expect(unchanged.semantic.chunks).toEqual(after.semantic.chunks);
    expect(unchanged.history?.batches).toEqual(after.history?.batches);
    const finalBytes = treeSnapshot(fixture.root);
    e2Failure(await apply(first, { graph: e2EmptyGraphDelta(), decisions: [modify] }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(fixture.root)).toEqual(finalBytes);
  });

  it("rejects missing, duplicate, stale, cross-file, cross-project, request, and appended-source decision misuse without writes", { timeout: 30_000 }, async () => {
    const fixture = await e2OpenFixture();
    await e2CreatePrd(fixture);
    const discussion = e2Data(await reviewLayer({
      project: fixture.project,
      layer: "prd",
      request: fixture.request,
      scope: { kind: "prd", file: E2_PRD_FILE },
      includeChunks: [E2_PRD_ROOT],
    }), "review current PRD for binding failures");
    const current = e2Data(await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "version", id: fixture.version },
    }), "read current PRD for decisions");
    const complete = e2SparseDecisions({
      discussion,
      snapshot: current.semantic,
      modifications: {
        [E2_PRD_REQUIREMENT]: e2PrdRequirementContent("第二版决定"),
      },
    });
    const base: ApplyLayerDecisionInput = {
      project: fixture.project,
      layer: "prd",
      request: fixture.request,

      contextToken: discussion.contextToken,
      changes: { decisions: complete, graph: e2EmptyGraphDelta() },
      includeChunks: [E2_PRD_ROOT],
    };

    let before = treeSnapshot(fixture.root);
    const invoke = applyLayerDecision as (input: unknown) => ReturnType<typeof applyLayerDecision>;
    for (const invalid of [
      { ...base, request: undefined },
      { ...base, request: 1 },
      { ...base, unknownField: true },
      { ...base, layer: "spec" },
      { ...base, changes: { ...base.changes, decisions: [{ ...complete[0], reason: 1 }] } },
    ]) {
      expect(e2Failure(await invoke(invalid), "USAGE_ERROR").details?.effect ?? "none").toBe("none");
      expect(treeSnapshot(fixture.root)).toEqual(before);
    }
    const missingDecisionGraph = e2EmptyGraphDelta();
    missingDecisionGraph.nodes.set.push(e2Node(`${E2_PRD_ROOT}:missing_body`, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
    e2Failure(await applyLayerDecision({ ...base, changes: { decisions: complete, graph: missingDecisionGraph } }), "SPEC_INVALID");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    e2Failure(await applyLayerDecision({
      ...base,

      changes: { decisions: [complete[0]!, complete[0]!], graph: e2EmptyGraphDelta() },
    }), "MUTATION_CONFLICT");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    const { includeChunks: _boundIncludeChunks, ...withoutIncludeChunks } = base;
    e2Failure(await applyLayerDecision({
      ...withoutIncludeChunks,

    }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    e2Failure(await applyLayerDecision({
      ...base,

      request: "未经 PRD reopen 的另一个用户请求",
    }), "STALE_INPUT");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    const foreignId = "[PRD]-foreign";
    const foreignFile = "prd/[PRD]-foreign.md";
    const foreign = e2AddDecision(
      foreignId,
      foreignFile,
      e2PrdRootContent("越权文件"),
      null,
      "不得跨文件写入",
    );
    e2Failure(await applyLayerDecision({
      ...base,

      changes: {
        decisions: [foreign],
        graph: {
          ...e2EmptyGraphDelta(),
          nodes: { set: [e2Node(foreignId, foreignFile, "prd", null, "root")], remove: [] },
        },
      },
    }), "SPEC_INVALID");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    const accepted = e2Data(await applyLayerDecision(base), "apply valid source-bound modification");
    expect(accepted.changed).toContain(E2_PRD_REQUIREMENT);
    before = treeSnapshot(fixture.root);
    e2Failure(await applyLayerDecision({
      ...base,

    }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    const other = await e2OpenFixture({ version: fixture.version });
    const otherBefore = treeSnapshot(other.root);
    e2Failure(await applyLayerDecision({
      ...base,
      project: other.project,

    }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(other.root)).toEqual(otherBefore);
  });

  it("reopens current PRD content, preserves its complete request and reconfirms unchanged design without another keep", { timeout: 30_000 }, async () => {
    const fixture = await e2OpenFixture();
    const first = await e2CreatePrdAndConfirm(fixture);
    const original = e2ReadLedger(fixture);
    const originalPending = await c21Impacts(fixture);
    const document = e2ProjectPath(fixture, `project-docs/versions/${fixture.version}/${E2_PRD_FILE}`);
    const beforeBytes = fs.readFileSync(document);
    const reopened = e2Data(await reopenLayer({ project: fixture.project, layer: "prd" }), "reopen complete PRD");
    expect(reopened).toMatchObject({ layer: "prd", phase: "prd-creating", restoredFiles: [] });
    expect(fs.readFileSync(document)).toEqual(beforeBytes);
    const after = e2ReadLedger(fixture);
    expect(after.base).toEqual(original.base);
    expect(after.instanceId).toBe(original.instanceId);
    expect(after.originalRequest).toEqual(original.originalRequest);
    expect(after.epochs.prd).toBe(original.epochs.prd + 1);
    expect(reopened.invalidated.chunks).toEqual(expect.arrayContaining([E2_PRD_ROOT, E2_PRD_REQUIREMENT]));
    expect(await c21Impacts(fixture)).toEqual(originalPending);
    const unchanged = treeSnapshot(fixture.root);
    e2Failure(await reviewLayer({ project: fixture.project, layer: "prd", request: "另一轮的用户诉求",
      scope: { kind: "prd", file: E2_PRD_FILE } }), "STALE_INPUT");
    e2Failure(await applyLayerDecision(first.prd.input), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(fixture.root)).toEqual(unchanged);
    const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "prd", request: fixture.request,
      scope: { kind: "prd", file: E2_PRD_FILE } }), "review complete current PRD after reopen");
    const current = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "read reopened complete PRD");
    expect(current.semantic.chunks.find((chunk) => chunk.id === E2_PRD_REQUIREMENT)?.content).toBe(e2PrdRequirementContent());
    expect(discussion.input.items.some((item) => item.view === "before" && e2ItemCovers(item, E2_PRD_REQUIREMENT)
      && item.content.includes(e2PrdRequirementContent()))).toBe(true);
    expect(discussion.input.items.some((item) => item.view === "current" && e2ItemCovers(item, E2_PRD_REQUIREMENT)
      && item.content.includes(e2PrdRequirementContent()))).toBe(true);
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "reconfirm unchanged PRD").phase).toBe("prd-confirm");
    expect(fs.readFileSync(document)).toEqual(beforeBytes);
    expect(e2ReadLedger(fixture).epochs).toEqual(after.epochs);
    expect(e2ReadLedger(fixture).originalRequest?.text).toBe(fixture.request);
    expect(await c21Impacts(fixture)).toEqual(originalPending);
  });

  it("rejects missing, blocked, and stale FSD reviews before persisting a valid D19 submission", { timeout: 30_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    const before = treeSnapshot(fixture.root);
    e2Failure(await confirmLayer({
      project: fixture.project,
      layer: "fsd",
    }), "INTERFACE_REVIEW_REQUIRED");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    const { context } = await e2ReviewContext(fixture);
    const blocked = e2ReviewSubmission(context, e2ChangeId("e2-blocked-review"));
    blocked.items[0]!.checks[0] = {
      ...blocked.items[0]!.checks[0]!,
      verdict: "blocked",
      rationale: "调用方仍无法处理恢复分支。",
    };
    e2Failure(await confirmLayer({
      project: fixture.project,
      layer: "fsd",
      review: blocked,
    }), "INTERFACE_REVIEW_BLOCKED");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    const stale = e2ReviewSubmission(context, e2ChangeId("e2-stale-review"));
    stale.requestFingerprint = "0".repeat(64);
    e2Failure(await confirmLayer({
      project: fixture.project,
      layer: "fsd",
      review: stale,
    }), "INTERFACE_REVIEW_STALE");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    const valid = e2ReviewSubmission(context, e2ChangeId("e2-valid-review"));
    const confirmed = e2Data(await confirmLayer({
      project: fixture.project,
      layer: "fsd",
      review: valid,
    }), "persist valid D19 review");
    expect(confirmed).toMatchObject({
      phase: "fsd-confirm",
      interfaceReview: { state: "valid" },
    });
    expect(e2Data(await readInterfaceReviewRecords({
      project: fixture.project,
      version: fixture.version,
    }), "read persisted D19 review").records.length).toBe(context.targets.length);
    await confirmChangedRequirement(fixture, "调整叶模块结果的补充要求");
    await c21DecideFile({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE, append: {
      [E2_FSD_RESPONSIBILITY]: "叶模块结果可以补充变更状态。",
    } });
    await c21DecideFile({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE });
    const renewed = await e2ReviewContext(fixture);
    const originalLedger = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "original accepted review payload");
    const changedDiscussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_CHILD_SCOPE }), "discuss complete child interface change");
    const beforeChange = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "complete source before actual interface change");
    const originalChild = beforeChange.semantic.chunks.find((chunk) => chunk.id === E2_CHILD_RESPONSIBILITY)!;
    const changedInterface = originalChild.content.replace("Promise<{ revision: string }>", "Promise<{ revision: string; changed?: boolean }>");
    expect(changedInterface).not.toBe(originalChild.content);
    e2Data(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
      contextToken: changedDiscussion.contextToken, changes: { graph: e2EmptyGraphDelta(),
        decisions: e2SparseDecisions({ discussion: changedDiscussion, snapshot: beforeChange.semantic,
          modifications: { [E2_CHILD_RESPONSIBILITY]: changedInterface } }) } }), "apply real changed interface with complete decisions");
    const acceptedParent = await c21DecideFile({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE });
    const acceptedChild = await c21DecideFile({ fixture, layer: "fsd", scope: C21_CHILD_SCOPE });
    expect(acceptedParent.applied).toMatchObject({ changed: [], retained: [] });
    expect(acceptedChild.applied).toMatchObject({ changed: [], retained: [] });
    const current = await e2ReviewContext(fixture);
    expect(current.context.targets.find((target) => target.target_chunk === E2_CHILD_RESPONSIBILITY)?.source_fingerprint)
      .not.toBe(renewed.context.targets.find((target) => target.target_chunk === E2_CHILD_RESPONSIBILITY)?.source_fingerprint);
    expect(current.context.targets.find((target) => target.target_chunk === E2_FSD_RESPONSIBILITY)?.source_fingerprint)
      .toBe(renewed.context.targets.find((target) => target.target_chunk === E2_FSD_RESPONSIBILITY)?.source_fingerprint);
    const qualified = e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version,
      snapshot: current.snapshot.semantic }), "qualify only genuinely unchanged review sources");
    expect(qualified.records.map((record) => record.target_chunk)).toEqual([]);
    const changedBytes = treeSnapshot(fixture.root);
    e2Failure(await confirmLayer({ project: fixture.project, layer: "fsd" }), "INTERFACE_REVIEW_REQUIRED");
    expect(treeSnapshot(fixture.root)).toEqual(changedBytes);
    e2Failure(await confirmLayer({ project: fixture.project, layer: "fsd", review: valid }), "INTERFACE_REVIEW_STALE");
    expect(treeSnapshot(fixture.root)).toEqual(changedBytes);
    const changedBlocked = e2ReviewSubmission(current.context, e2ChangeId("e2-changed-blocked-review"));
    const blockedChild = changedBlocked.items.find((item) => item.targetChunk === E2_CHILD_RESPONSIBILITY)!;
    blockedChild.checks[0] = { ...blockedChild.checks[0]!, verdict: "blocked", rationale: "新返回字段的消费处理尚未完成。" };
    e2Failure(await confirmLayer({ project: fixture.project, layer: "fsd", review: changedBlocked }), "INTERFACE_REVIEW_BLOCKED");
    expect(treeSnapshot(fixture.root)).toEqual(changedBytes);
    const fresh = e2ReviewSubmission(current.context, e2ChangeId("e2-changed-valid-review"));
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "fsd", review: fresh }), "confirm changed interface with a complete fresh review").interfaceReview?.state).toBe("valid");
    const changedLedger = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "persist only the changed accepted review item");
    expect(changedLedger.records).toHaveLength(originalLedger.records.length + 1);
    for (const record of originalLedger.records) expect(changedLedger.records.find((entry) => entry.id === record.id)).toEqual(record);
    const newRecord = changedLedger.records.find((record) => record.id === fresh.mutationId)!;
    const payload = JSON.parse(Buffer.from(newRecord.payload).toString("utf8")) as InterfaceReviewSubmission;
    expect(payload.items).toEqual(fresh.items);
    expect(changedLedger.activeIds).toEqual([fresh.mutationId]);
    const finalReviews = e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "normal confirmed read combines retained and newly reviewed sources");
    expect(finalReviews.records.map((record) => record.target_chunk).sort())
      .toEqual([E2_FSD_RESPONSIBILITY, E2_CHILD_RESPONSIBILITY].sort());
    expect(finalReviews.records.find((record) => record.target_chunk === E2_FSD_RESPONSIBILITY)?.source_fingerprint)
      .toBe(renewed.context.targets.find((target) => target.target_chunk === E2_FSD_RESPONSIBILITY)?.source_fingerprint);
  });

  it("migrates immutable legacy PRD/FSD sources through complete dispositions, rejects the missing FSD source, and updates one source cumulatively", { timeout: 120_000 }, async () => {
    const fixture = await e2LegacyMigrationFixture({ dependencyCycle: true });
    const legacyCycle: Specs.Edge[] = [
      { src: E2_LEGACY_FSD_A, dst: E2_LEGACY_FSD_B, rel: "depends_on" },
      { src: E2_LEGACY_FSD_B, dst: E2_LEGACY_FSD_A, rel: "depends_on" },
    ];
    expect(fixture.legacyBaseline.semantic.edges).toEqual(expect.arrayContaining(legacyCycle));
    const opened = fixture.openedMigration;
    const migration = opened.semantic.migration;
    if (migration === undefined) throw new Error("真实 migration open 未提供旧 source");
    expect(migration.sourceEdges).toEqual(expect.arrayContaining(legacyCycle));
    const legacyHashEvidence = e2MigrationHashEvidence(
      fixture.legacyBaseline.semantic.chunks,
      fixture.legacyBaseline.semantic.documents,
    );
    const openedHashEvidence = e2MigrationHashEvidence(
      migration.sourceChunks,
      migration.sourceDocuments,
    );
    const consistent = (row: ReturnType<typeof e2MigrationHashEvidence>[number]): boolean =>
      row.sourceSha256 === row.chunkContentSha256 &&
      row.sourceSha256 === row.rangeSha256 &&
      row.sourceSha256 === row.rangeBytesSha256 &&
      row.rangeEqualsChunkContent;
    const legacyMismatches = legacyHashEvidence.filter((row) => !consistent(row));
    const openedMismatches = openedHashEvidence.filter((row) => !consistent(row));
    expect(legacyMismatches, "legacy snapshot must preserve exact source bytes and ranges").toEqual([]);
    expect(openedMismatches, "migration open must preserve exact source bytes and ranges").toEqual([]);
    expect(opened.semantic.chunks).toEqual([]);
    expect(migration.sourceChunks.map((chunk) => chunk.id)).toEqual(expect.arrayContaining([
      E2_LEGACY_PRD_ROOT,
      E2_LEGACY_REQ_A,
      E2_LEGACY_REQ_B,
      E2_LEGACY_FSD_ROOT,
      E2_LEGACY_FSD_A,
      E2_LEGACY_FSD_B,
    ]));

    const prdSources = [E2_LEGACY_PRD_ROOT, E2_LEGACY_REQ_A, E2_LEGACY_REQ_B];
    const prdDiscussion = e2Data(await reviewLayer({
      project: fixture.project,
      layer: "prd",
      request: fixture.request,
      scope: { kind: "prd", file: E2_PRD_FILE },
      includeChunks: prdSources,
    }), "review legacy PRD sources");
    expect(prdDiscussion.input.items.filter((item) => item.view === "current" && item.source.file === E2_PRD_FILE)).toEqual([]);
    for (const sourceId of prdSources) {
      expect(prdDiscussion.input.items.some((item) =>
        item.view === "before" && e2ItemCovers(item, sourceId))).toBe(true);
    }
    const prdApplied = e2Data(await applyLayerDecision({
      project: fixture.project,
      layer: "prd",
      request: fixture.request,

      contextToken: prdDiscussion.contextToken,
      changes: e2MigrationPrdChanges(prdDiscussion),
      includeChunks: prdSources,
    }), "apply complete legacy PRD dispositions");
    expect(prdApplied.changed).toEqual(expect.arrayContaining([
      E2_PRD_ROOT,
      E2_PRD_REQUIREMENT,
      ...prdSources,
    ]));
    expect(e2Data(await confirmLayer({
      project: fixture.project,
      layer: "prd",
    }), "confirm migrated PRD").phase).toBe("prd-confirm");

    const afterPrd = e2Data(await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "version", id: fixture.version },
    }), "read migrated PRD snapshot");
    expect(afterPrd.semantic.chunks.some((chunk) => prdSources.includes(chunk.id))).toBe(false);
    expect(afterPrd.semantic.migration?.sourceChunks.map((chunk) => chunk.id))
      .toEqual(expect.arrayContaining(prdSources));
    expect(afterPrd.semantic.migration?.dispositions.chunks.filter((item) =>
      prdSources.includes(item.source_id))).toEqual(expect.arrayContaining([
        expect.objectContaining({
          source_id: E2_LEGACY_REQ_A,
          action: "replace",
          target_ids: [E2_PRD_REQUIREMENT],
        }),
        expect.objectContaining({
          source_id: E2_LEGACY_REQ_B,
          action: "replace",
          target_ids: [E2_PRD_REQUIREMENT],
        }),
      ]));

    const initialFsdSources = [E2_LEGACY_FSD_ROOT, E2_LEGACY_FSD_A];
    const pendingLegacyFsds = await c21Impacts(fixture);
    const undisposedFsds = [...initialFsdSources, E2_LEGACY_FSD_B];
    const readUndisposedFsds = async () => {
      const state = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "read outstanding FSD source dispositions");
      return state.migration?.pendingSourceIds.filter((id) => undisposedFsds.includes(id)).sort();
    };
    expect(await readUndisposedFsds()).toEqual([...undisposedFsds].sort());
    expect(afterPrd.semantic.migration?.sourceEdges).toEqual(expect.arrayContaining([
      { src: E2_LEGACY_REQ_A, dst: E2_LEGACY_FSD_A, rel: "derives" },
      { src: E2_LEGACY_REQ_B, dst: E2_LEGACY_FSD_B, rel: "derives" },
    ]));
    const fsdDiscussion = e2Data(await reviewLayer({
      project: fixture.project,
      layer: "fsd",
      request: fixture.request,
      scope: { kind: "fsd", file: E2_FSD_FILE, parent: E2_PRD_ROOT },
      includeChunks: initialFsdSources,
    }), "review selected legacy FSD sources");
    const initialChanges = e2MigrationFsdInitialChanges(fsdDiscussion);
    const unselected = structuredClone(initialChanges);
    const unselectedSource = migration.sourceChunks.find((chunk) => chunk.id === E2_LEGACY_FSD_B)!;
    unselected.migration!.chunks.push({ source_id: E2_LEGACY_FSD_B, before_hash: unselectedSource.source.sha256,
      action: "replace", target_ids: [E2_MIGRATION_SECONDARY], reason: "尝试处置没有选择的原设计" });
    const unchangedFsd = treeSnapshot(fixture.root);
    const cyclic = structuredClone(initialChanges);
    const secondary = cyclic.decisions.find(({ id }) => id === E2_MIGRATION_SECONDARY);
    if (secondary?.action !== "add") throw new Error("The secondary responsibility must be a new FSD chunk");
    secondary.content = e2FsdChunk(E2_MIGRATION_SECONDARY, "secondary 责任", "提供独立输入查询。",
      "export function querySecondary(input: string): Promise<string>;");
    const dependencies = [
      { consumer: E2_FSD_RESPONSIBILITY, provider: E2_MIGRATION_SECONDARY, symbol: "querySecondary" },
      { consumer: E2_MIGRATION_SECONDARY, provider: E2_FSD_RESPONSIBILITY, symbol: "orchestrate" },
    ];
    for (const { consumer, provider, symbol } of dependencies) {
      cyclic.graph.add.push({ src: consumer, dst: provider, rel: "depends_on" });
      cyclic.graph.interfaceExports.set.push({ boundary: provider, definition: provider, implementation: provider, symbol });
      cyclic.graph.dependencyUses.set.push({ consumer, provider, boundaryConsumer: consumer, boundaryProvider: provider, symbols: [symbol] });
    }
    const rejectedCycle = e2Failure(await applyLayerDecision({ project: fixture.project, layer: "fsd",
      request: fixture.request, contextToken: fsdDiscussion.contextToken, changes: cyclic,
      includeChunks: initialFsdSources,
    }), "SPEC_INVALID");
    const cycleIssue = rejectedCycle.details?.issues.find(({ code }) => code === "DEPENDENCY_CYCLE");
    expect(rejectedCycle.details?.effect).toBe("none");
    expect(cycleIssue?.severity).toBe("block");
    expect(cycleIssue?.message).toContain(E2_FSD_RESPONSIBILITY);
    expect(cycleIssue?.message).toContain(E2_MIGRATION_SECONDARY);
    expect(treeSnapshot(fixture.root)).toEqual(unchangedFsd);
    const unselectedResult = e2Failure(await applyLayerDecision({ project: fixture.project, layer: "fsd",
      request: fixture.request, contextToken: fsdDiscussion.contextToken,
      changes: unselected, includeChunks: initialFsdSources }), "SOURCE_MISSING");
    expect(unselectedResult.details?.effect ?? "none").toBe("none");
    expect(treeSnapshot(fixture.root)).toEqual(unchangedFsd);
    expect(await c21Impacts(fixture)).toEqual(pendingLegacyFsds);
    const firstFsd = e2Data(await applyLayerDecision({
      project: fixture.project,
      layer: "fsd",
      request: fixture.request,

      contextToken: fsdDiscussion.contextToken,
      changes: initialChanges,
      includeChunks: initialFsdSources,
    }), "apply incomplete legacy FSD dispositions");
    expect(firstFsd.changed).toEqual(expect.arrayContaining([
      E2_FSD_ROOT,
      E2_FSD_RESPONSIBILITY,
      E2_MIGRATION_SECONDARY,
      E2_FSD_TEST,
      ...initialFsdSources,
    ]));
    const afterInitialDisposition = await c21Impacts(fixture);
    expect(afterInitialDisposition.filter((issue) => initialFsdSources.includes(issue.chunk!))).toEqual([]);
    expect(await readUndisposedFsds()).toEqual([E2_LEGACY_FSD_B]);
    const beforeIncompleteConfirm = treeSnapshot(fixture.root);
    const incomplete = e2Failure(await confirmLayer({
      project: fixture.project,
      layer: "fsd",
    }), "SPEC_INVALID");
    expect(incomplete.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "REQUIRED_INVALID",
        chunk: E2_LEGACY_FSD_B,
      }),
    ]));
    expect(treeSnapshot(fixture.root)).toEqual(beforeIncompleteConfirm);

    const completeFsdSources = [E2_LEGACY_FSD_ROOT, E2_LEGACY_FSD_A, E2_LEGACY_FSD_B];
    const completionDiscussion = e2Data(await reviewLayer({
      project: fixture.project,
      layer: "fsd",
      request: fixture.request,
      scope: { kind: "fsd", file: E2_FSD_FILE, parent: E2_PRD_ROOT },
      includeChunks: completeFsdSources,
    }), "review all remaining legacy FSD sources");
    const completionChanges = e2MigrationFsdCompletionChanges(completionDiscussion);
    e2Data(await applyLayerDecision({
      project: fixture.project,
      layer: "fsd",
      request: fixture.request,

      contextToken: completionDiscussion.contextToken,
      changes: completionChanges,
      includeChunks: completeFsdSources,
    }), "complete and cumulatively update legacy FSD dispositions");

    const completedFsd = e2Data(await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "version", id: fixture.version },
    }), "read completed FSD migration");
    expect(completedFsd.semantic.migration?.sourceEdges).toEqual(migration.sourceEdges);
    expect(completedFsd.semantic.chunks.some((chunk) =>
      completeFsdSources.includes(chunk.id))).toBe(false);
    expect(completedFsd.semantic.edges.every((edge) =>
      !completeFsdSources.includes(edge.src) && !completeFsdSources.includes(edge.dst))).toBe(true);
    expect(completedFsd.semantic.migration?.sourceChunks.map((chunk) => chunk.id))
      .toEqual(expect.arrayContaining(completeFsdSources));
    expect(completedFsd.semantic.migration?.dispositions.chunks).toContainEqual(expect.objectContaining({
      source_id: E2_LEGACY_FSD_A,
      action: "replace",
      target_ids: [E2_FSD_RESPONSIBILITY, E2_MIGRATION_SECONDARY],
    }));
    expect((await c21Impacts(fixture)).filter((issue) => completeFsdSources.includes(issue.chunk!))).toEqual([]);
    expect((await e25Working(fixture)).pending.filter((issue) => issue.code === "IMPACT_PENDING" &&
      completeFsdSources.includes(issue.chunk!))).toEqual([]);
    const fsdABatches = completedFsd.history?.batches
      .flatMap((batch) => batch.changes.migration?.chunks ?? [])
      .filter((item) => item.source_id === E2_LEGACY_FSD_A) ?? [];
    expect(fsdABatches).toEqual([
      expect.objectContaining({ target_ids: [E2_FSD_RESPONSIBILITY] }),
      expect.objectContaining({ target_ids: [E2_FSD_RESPONSIBILITY, E2_MIGRATION_SECONDARY] }),
    ]);

    const review = await e2ReviewContext(fixture);
    const confirmed = e2Data(await confirmLayer({
      project: fixture.project,
      layer: "fsd",
      review: e2ReviewSubmission(review.context, e2ChangeId("e2-migration-fsd-review")),
    }), "confirm fully disposed migration FSD");
    expect(confirmed.phase).toBe("fsd-confirm");
    const state = e2Data(await readVersionSnapshot({
      project: fixture.project,
      version: fixture.version,
    }), "read migrated FSD state");
    expect(state.migration?.pendingSourceIds.filter((id) =>
      [...prdSources, ...completeFsdSources].includes(id))).toEqual([]);
    const beforeArtifactDiscussion = treeSnapshot(fixture.root);
    const selected = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request,
      scope: { kind: "tdd", file: "tdd/[TDD]-e2_migration_source.md", parent: E2_FSD_RESPONSIBILITY },
      includeArtifactPaths: [E2_MIGRATION_ARTIFACT] }), "first TDD discussion includes selected binary baseline source");
    expect(selected.input.artifactSources).toHaveLength(1);
    const artifactSource = selected.input.artifactSources![0]!;
    expect(artifactSource).toMatchObject({ path: E2_MIGRATION_ARTIFACT, encoding: "base64",
      byteLength: E2_MIGRATION_ARTIFACT_BYTES.length, sha256: e2Sha256(E2_MIGRATION_ARTIFACT_BYTES) });
    expect(artifactSource.hostCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(artifactSource.originFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(artifactSource.content, artifactSource.encoding)).toEqual(E2_MIGRATION_ARTIFACT_BYTES);
    expect(fs.readFileSync(path.join(fixture.project.cwd, E2_MIGRATION_ARTIFACT))).toEqual(E2_MIGRATION_ARTIFACT_BYTES);
    expect(treeSnapshot(fixture.root)).toEqual(beforeArtifactDiscussion);
    const targetRoot = "[TDD]-e2_migration_source", targetTest = `${targetRoot}:TEST`, targetFile = `tdd/${targetRoot}.md`;
    const graph = e2EmptyGraphDelta();
    graph.nodes.set.push(e2Node(targetRoot, targetFile, "tdd", null, "root"),
      e2Node(targetTest, targetFile, "tdd", targetRoot, "test"));
    graph.add.push({ src: E2_FSD_RESPONSIBILITY, dst: targetRoot, rel: "details" });
    graph.artifactBindings.set.push({ owner: targetRoot, target: E2_MIGRATION_ARTIFACT },
      { owner: targetTest, target: "tests/e2-migration-source.test.ts" });
    const moduleCoverage = completedFsd.semantic.testCoverage.find(({ test }) => test === E2_FSD_TEST);
    if (moduleCoverage === undefined) throw new Error("Missing the migrated module's direct TEST coverage");
    graph.testCoverage.set.push({ test: targetTest, kind: "unit", subjects: [targetRoot], childTests: [], unitTargets: [],
      testTdds: [], requiredRuns: [{ id: "e2_migration_source_unit", scenario: null }] },
      { ...moduleCoverage, unitTargets: [targetTest] });
    const selectedInput: ApplyLayerDecisionInput = { project: fixture.project, layer: "tdd", request: fixture.request,
      contextToken: selected.contextToken, includeArtifactPaths: [E2_MIGRATION_ARTIFACT], changes: {
        graph, decisions: [
          e2AddDecision(targetRoot, targetFile, e2TddChunk(targetRoot, "原无属主文件设计", "保留所选完整二进制来源，明确重新生成唯一目标。"), null, "根据首次交付的原文件设计"),
          e2AddDecision(targetTest, targetFile, e2TddChunk(targetTest, "原文件验证", "验证源字节、唯一属主和重新生成结果。"), targetRoot, "保留真实文件TEST"),
        ], migration: { protocol: "spec-migration/1", chunks: [], auxiliary_files: [], artifacts: [{
          source_path: E2_MIGRATION_ARTIFACT, before_sha256: artifactSource.sha256, action: "regenerate", target_owner_chunk: targetRoot,
          reason: "完整来源已交付并在当前TDD的唯一目标内明确重新生成",
        }] },
      } };
    const withoutDisposition = structuredClone(selectedInput); withoutDisposition.changes.migration!.artifacts = [];
    const rejected = e2Failure(await applyLayerDecision(withoutDisposition), "MIGRATION_INCOMPLETE");
    expect(rejected.details?.effect).toBe("none");
    expect(treeSnapshot(fixture.root)).toEqual(beforeArtifactDiscussion);
    e2Data(await applyLayerDecision(selectedInput), "accept selected unowned artifact through complete current source decision");
    const currentLayer = await e25Working(fixture), acceptedSource = currentLayer.acceptedFiles.find((entry) => entry.file === targetFile)!;
    expect(acceptedSource).toMatchObject({ layer: "tdd", batchId: expect.stringMatching(/^chg-/), designFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const acceptedSnapshot = e2Data(await readLayerSource({ project: fixture.project, version: fixture.version,
      source: acceptedSource.source }), "read selected artifact accepted proof");
    expect(acceptedSnapshot.migration?.artifacts).toContainEqual({ path: E2_MIGRATION_ARTIFACT, sha256: artifactSource.sha256, owner: null });
    expect(acceptedSnapshot.migration?.dispositions.artifacts).toEqual(selectedInput.changes.migration!.artifacts);
    expect(acceptedSnapshot.artifacts).toContainEqual({ owner: targetRoot, target: E2_MIGRATION_ARTIFACT });
    const sourceFile = e2ProjectPath(fixture, acceptedSource.source.path), sourceBytes = fs.readFileSync(sourceFile);
    fs.writeFileSync(sourceFile, "{\"damaged\":true}\n", "utf8");
    const faulted = treeSnapshot(fixture.root);
    try {
      e2Failure(await confirmLayer({ project: fixture.project, layer: "tdd" }), "SOURCE_INVALID");
      expect(treeSnapshot(fixture.root)).toEqual(faulted);
    } finally { fs.writeFileSync(sourceFile, sourceBytes); }
    // A valid source proof does not discharge the other leaf's file design.
    const beforeIncompleteTdd = treeSnapshot(fixture.root);
    const incompleteTdd = e2Failure(await confirmLayer({ project: fixture.project, layer: "tdd" }), "SPEC_INVALID");
    expect(incompleteTdd.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "SPEC_PENDING" })]));
    expect(treeSnapshot(fixture.root)).toEqual(beforeIncompleteTdd);
    expect(fs.readFileSync(path.join(fixture.project.cwd, E2_MIGRATION_ARTIFACT))).toEqual(E2_MIGRATION_ARTIFACT_BYTES);
    expect(pendingLegacyFsds.map((issue) => issue.chunk)).toEqual(expect.arrayContaining([E2_LEGACY_FSD_A, E2_LEGACY_FSD_B]));
    for (const id of [E2_LEGACY_FSD_A, E2_LEGACY_FSD_B]) {
      expect(pendingLegacyFsds.filter((issue) => issue.chunk === id)).toHaveLength(1);
    }
    expect(afterInitialDisposition.map((issue) => issue.chunk)).toContain(E2_LEGACY_FSD_B);
  });

  it("blocks TDD confirmation when the current layer leaves a leaf responsibility and module TEST obligations unresolved", { timeout: 30_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    await e2ConfirmFsd(fixture);
    const tdd = await e2ReviewAndApply({
      fixture,
      layer: "tdd",
      scope: { kind: "tdd", file: E2_TDD_FILE, parent: E2_CHILD_TEST },
      changes: e2FsdTestOnlyTddChanges(),
    });
    expect(tdd.applied.changed).toEqual(expect.arrayContaining([E2_TDD_ROOT, E2_TDD_TEST]));
    const stored = await e25Working(fixture);
    const structural = stored.pending.filter((issue) => issue.code === "SPEC_PENDING");
    expect(structural).toEqual(expect.arrayContaining([
      expect.objectContaining({ chunk: E2_CHILD_RESPONSIBILITY, severity: "warning" }),
    ]));
    const version = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "stored structural obligations before TDD confirmation");
    expect(version.pending).toEqual(expect.arrayContaining(stored.pending));
    const lifecycle = e2Data(await readLayerLifecycleView({ project: fixture.project, version: fixture.version }), "explicit decisions before TDD confirmation");
    expect(lifecycle.pending).toEqual(await c21Impacts(fixture));
    const before = treeSnapshot(fixture.root);
    const failed = e2Failure(await confirmLayer({
      project: fixture.project,
      layer: "tdd",
    }), "SPEC_INVALID");
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "SPEC_PENDING", severity: "block" }),
    ]));
    expect(treeSnapshot(fixture.root)).toEqual(before);
    expect(await e25Working(fixture)).toEqual(stored);
  });

  it("projects ordinary unresolved impact in VersionState instead of dropping it after apply", { timeout: 30_000 }, async () => {
    const fixture = await e2OpenFixture();
    const prd = await e2CreatePrd(fixture);
    expect(prd.applied.pending.length).toBeGreaterThan(0);
    const state = e2Data(await readVersionSnapshot({
      project: fixture.project,
      version: fixture.version,
    }), "read ordinary pending projection");
    expect(state.pending).toEqual(expect.arrayContaining(
      prd.applied.pending.map((issue) => expect.objectContaining({
        code: issue.code,
        chunk: issue.chunk,
      })),
    ));
  });
});

const V048_PRD_SCOPE = { id: E2_PRD_ROOT, file: E2_PRD_FILE };
const V048_FSD_SCOPE = { id: E2_FSD_ROOT, file: E2_FSD_FILE, parent: E2_PRD_ROOT };
const V048_CHILD_SCOPE = { childRootId: E2_CHILD_FSD_ROOT, file: E2_CHILD_FSD_FILE, parentSplit: E2_FSD_RESPONSIBILITY };
const V048_TDD_SCOPE = { id: E2_TDD_ROOT, file: E2_TDD_FILE, parent: E2_CHILD_RESPONSIBILITY };
const V048_PARENT_CLAUSE = "必须保留第一次实际回执，重试失败也保留原来源。";
const V048_CHILD_DEVIATION = "重试失败只保留本次尝试，丢弃第一次回执。";
const V048_ROOT_TEST_FILE = "tests/e2-root-module.test.ts";
const V048_LEAF_TEST_FILE = "tests/e2-leaf-module.test.ts";
const V048_UNIT_TEST_FILE = "tests/e2-engine.test.ts";
const V050_AUDIT_REQUIREMENT = `${E2_PRD_ROOT}:audit`;
const V050_AUDIT_PARENT = `${E2_FSD_ROOT}:audit`;
const V050_AUDIT_ROOT = "[FSD]-e2-audit";
const V050_AUDIT_FILE = `fsd/${V050_AUDIT_ROOT}.md`;
const V050_AUDIT_SCOPE = { childRootId: V050_AUDIT_ROOT, file: V050_AUDIT_FILE, parentSplit: V050_AUDIT_PARENT };

type V048Create = "prd.create" | "fsd.create" | "fsd.decompose" | "tdd.create";

function v048Graph(): GraphChanges {
  return { nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
    tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } };
}

function v048TestBinding(test: string, kind: "unit" | "module", subject: string, run: string): GraphChanges["tests"]["set"][number] {
  return { test_chunk: test, kind, subjects: [subject], child_tests: [], unit_targets: [], test_tdd_roots: [],
    runs: [{ id: run, scenario_chunk: null }] };
}

async function v048Analyze(fixture: E2Fixture, command: V048Create, scope: object): Promise<EvolutionDiscussionResult> {
  const result = await executeOperation(fixture.project.cwd, command, { ...scope, evolution: {
    protocol: "spec-evolution/1", kind: "analyze", ...(command === "prd.create" ? { userRequest: fixture.request } : {}),
  } }) as EvolutionDiscussionResult;
  expect(result.mode).toBe("discussion-context");
  expect(result.evolution.original_request).toBe(fixture.request);
  return result;
}

function v048Apply(fixture: E2Fixture, command: V048Create, scope: object,
  discussion: EvolutionDiscussionResult, decisions: Decision[], graph = v048Graph()) {
  return executeOperation(fixture.project.cwd, command, { ...scope, contextToken: discussion.context_token,
    evolution: { protocol: "spec-evolution/1", kind: "apply", decisions, graph,
      ...(command === "prd.create" ? { userRequest: fixture.request } : {}) } });
}

function v048Modify(discussion: EvolutionDiscussionResult, id: string, content: string): Decision {
  const source = discussion.evolution.required_decisions.find((entry) => entry.id === id);
  if (source === undefined) throw new Error(`Missing actual create source for ${id}`);
  return { id, action: "modify", before_hash: source.before_hash, content, reason: "承接实际讨论来源并修订现有设计" };
}

function v048BirthDecisions(changes: Specs.ChangeSet): Decision[] {
  return changes.decisions.map((entry): Decision => {
    if (entry.action !== "add") throw new Error("A new graph birth requires explicit additions");
    return { ...entry, placement: { file: entry.placement.file, after_chunk: entry.placement.after } };
  });
}

async function v048CreateFsdFixture(auditModule = false): Promise<E2Fixture> {
  const fixture = await e2OpenFixture({ graph: "ait-specgraph/2" });
  const prd = e2PrdChanges();
  prd.graph.nodes.set.push(e2Node(V050_AUDIT_REQUIREMENT, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
  prd.decisions.push(e2AddDecision(V050_AUDIT_REQUIREMENT, E2_PRD_FILE,
    e2PrdRequirementContent("独立的审计边界").replaceAll(E2_PRD_REQUIREMENT, V050_AUDIT_REQUIREMENT),
    E2_PRD_REQUIREMENT, "建立独立的现有需求"));
  const applyBirth = async (command: V048Create, scope: { file: string }, changes: Specs.ChangeSet,
    graph: GraphChanges) => {
    graph.nodes.set = changes.graph.nodes.set.map(({ containingChunk, ...node }) => ({ ...node, containing_chunk: containingChunk }));
    const decisions = v048BirthDecisions(changes);
    const discussion = await v048Analyze(fixture, command, scope);
    expect(await v048Apply(fixture, command, scope, discussion, decisions, graph)).toMatchObject({
      mode: "written", file: scope.file, evolution: { decisions: decisions.map(({ id, action }) => ({ id, action })) },
    });
  };
  await applyBirth("prd.create", V048_PRD_SCOPE, prd, v048Graph());
  expect(await executeOperation(fixture.project.cwd, "prd.confirm", {})).toMatchObject({ phase: "prd-confirm" });

  const rootTest = v048TestBinding(E2_FSD_TEST, "module", E2_FSD_RESPONSIBILITY, "v048_root_module");
  const root = e2RootFsdChanges();
  const rootResponsibility = root.decisions.find(({ id }) => id === E2_FSD_RESPONSIBILITY);
  if (rootResponsibility?.action !== "add") throw new Error("Missing real parent clause");
  rootResponsibility.content = e2FsdChunk(E2_FSD_RESPONSIBILITY, "批次协调", V048_PARENT_CLAUSE);
  if (auditModule) {
    root.graph.nodes.set.push(e2Node(V050_AUDIT_PARENT, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"));
    root.decisions.push(e2AddDecision(V050_AUDIT_PARENT, E2_FSD_FILE,
      e2FsdChunk(V050_AUDIT_PARENT, "审计职责", "记录每个批次的审计事件。"), E2_FSD_TEST, "建立独立审计模块的父职责"));
    rootTest.subjects.push(V050_AUDIT_PARENT);
  }

  const rootGraph = v048Graph();
  rootGraph.add = [{ src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" }];
  rootGraph.artifacts.set = [{ owner_chunk: E2_FSD_TEST, target_file: V048_ROOT_TEST_FILE }];
  rootGraph.tests.set = [rootTest];
  await applyBirth("fsd.create", V048_FSD_SCOPE, root, rootGraph);

  const child = e2ChildFsdChanges();
  const childResponsibility = child.decisions.find(({ id }) => id === E2_CHILD_RESPONSIBILITY);
  if (childResponsibility?.action !== "add") throw new Error("Missing initial child design");
  childResponsibility.content = e2FsdChunk(E2_CHILD_RESPONSIBILITY, "回执保留", V048_CHILD_DEVIATION);
  const childGraph = v048Graph();
  childGraph.add = child.graph.add;
  childGraph.artifacts.set = [{ owner_chunk: E2_CHILD_TEST, target_file: V048_LEAF_TEST_FILE }];
  childGraph.tests.set = [v048TestBinding(E2_CHILD_TEST, "module", E2_CHILD_RESPONSIBILITY, "v048_leaf_module"),
    { ...rootTest, child_tests: [E2_CHILD_TEST] }];
  await applyBirth("fsd.decompose", V048_CHILD_SCOPE, child, childGraph);
  if (auditModule) {
    const auditResponsibility = `${V050_AUDIT_ROOT}:engine`;
    const auditTest = `${V050_AUDIT_ROOT}:TEST`;
    const graph = e2EmptyGraphDelta();
    graph.nodes.set = [e2Node(V050_AUDIT_ROOT, V050_AUDIT_FILE, "fsd", null, "root"),
      e2Node(auditResponsibility, V050_AUDIT_FILE, "fsd", V050_AUDIT_ROOT, "responsibility"),
      e2Node(auditTest, V050_AUDIT_FILE, "fsd", V050_AUDIT_ROOT, "test")];
    const decisions = [
      e2AddDecision(V050_AUDIT_ROOT, V050_AUDIT_FILE, e2FsdChunk(V050_AUDIT_ROOT, "审计模块", "细化独立审计职责。"),
        null, "分解真实审计职责"),
      e2AddDecision(auditResponsibility, V050_AUDIT_FILE, e2FsdChunk(auditResponsibility, "记录审计", "每批次记录一个审计事件。"),
        V050_AUDIT_ROOT, "建立独立审计设计"),
      e2AddDecision(auditTest, V050_AUDIT_FILE, e2FsdChunk(auditTest, "审计验收", "验证批次的审计记录。"),
        auditResponsibility, "建立审计模块验收"),
    ];
    const auditGraph = v048Graph();
    auditGraph.add = [{ src: V050_AUDIT_PARENT, dst: V050_AUDIT_ROOT, rel: "decomposes" }];
    auditGraph.artifacts.set = [{ owner_chunk: auditTest, target_file: "tests/e2-audit-module.test.ts" }];
    auditGraph.tests.set = [v048TestBinding(auditTest, "module", auditResponsibility, "v050_audit_module"),
      { ...rootTest, child_tests: [E2_CHILD_TEST, auditTest] }];
    await applyBirth("fsd.decompose", V050_AUDIT_SCOPE, { graph, decisions }, auditGraph);
  }
  expect(await executeOperation(fixture.project.cwd, "fsd.confirm", {})).toMatchObject({ phase: "fsd-confirm" });
  return fixture;
}

describe("unit_model_manager | module TEST discussion and child correction", () => {
  it("retains module acceptance sources and prerequisites after a child TEST-only edit", { timeout: 90_000 }, async () => {
    const fixture = await v048CreateFsdFixture();
    const { cwd } = fixture.project;
    const tdd = e2TddChanges();
    const graph = v048Graph();
    graph.nodes.set = tdd.graph.nodes.set.map(({ containingChunk, ...node }) => ({ ...node, containing_chunk: containingChunk }));
    graph.add = tdd.graph.add;
    graph.artifacts.set = [{ owner_chunk: E2_TDD_ROOT, target_file: E2_ARTIFACT },
      { owner_chunk: E2_TDD_TEST, target_file: V048_UNIT_TEST_FILE }];
    graph.tests.set = [v048TestBinding(E2_TDD_TEST, "unit", E2_TDD_ROOT, "v050_engine_unit"),
      { ...v048TestBinding(E2_CHILD_TEST, "module", E2_CHILD_RESPONSIBILITY, "v048_leaf_module"), unit_targets: [E2_TDD_TEST] }];
    const birth = await v048Analyze(fixture, "tdd.create", V048_TDD_SCOPE);
    expect(await v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, birth, v048BirthDecisions(tdd), graph))
      .toMatchObject({ mode: "written", file: E2_TDD_FILE, chunks: expect.arrayContaining([E2_TDD_ROOT, E2_TDD_TEST]) });

    const rootScript = "export const moduleAcceptance = '组合验收';\r\n";
    const childScript = "export const childAcceptance = '子模块验收';\r\n";
    const unitScript = "export const engineUnit = '文件单元验收';\r\n";
    fs.mkdirSync(path.join(cwd, "tests"));
    for (const [file, content] of [[V048_ROOT_TEST_FILE, rootScript], [V048_LEAF_TEST_FILE, childScript], [V048_UNIT_TEST_FILE, unitScript]] as const) {
      fs.writeFileSync(path.join(cwd, file), content, "utf8");
    }
    const unit = await v048Analyze(fixture, "tdd.create", V048_TDD_SCOPE);
    const before = (await v028Current(fixture)).semantic;
    const documentSource = (file: Protocol.SpecFile, id: Protocol.ChunkId) => expect.objectContaining({
      file, view: "current", projection: "document", content: before.documents.find((document) => document.file === file)!.content,
      covered_chunks: expect.arrayContaining([expect.objectContaining({ id })]),
    });
    expect(unit.evolution.sources).toContainEqual(documentSource(E2_TDD_FILE, E2_TDD_ROOT));
    expect(unit.evolution.sources).toContainEqual(expect.objectContaining({ id: E2_CHILD_RESPONSIBILITY, file: E2_CHILD_FSD_FILE,
      view: "current", content: e2FsdChunk(E2_CHILD_RESPONSIBILITY, "回执保留", V048_CHILD_DEVIATION) }));
    expect(unit.background).toContain(`${V048_UNIT_TEST_FILE}\n\n${unitScript}`);

    expect(await executeOperation(cwd, "fsd.revert", {})).toMatchObject({ phase: "fsd-creating" });
    const parent = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    const child = await v048Analyze(fixture, "fsd.decompose", V048_CHILD_SCOPE);
    expect(parent.evolution.sources).toContainEqual(documentSource(E2_FSD_FILE, E2_FSD_TEST));
    expect(parent.background).toContain(`${V048_ROOT_TEST_FILE}\n\n${rootScript}`);
    expect(child.evolution.sources).toContainEqual(documentSource(E2_CHILD_FSD_FILE, E2_CHILD_TEST));
    expect(child.background).toContain(`${V048_LEAF_TEST_FILE}\n\n${childScript}`);
    expect(child.evolution.sources.some(({ id, covered_chunks }) =>
      id === E2_TDD_TEST || covered_chunks.some(({ id: covered }) => covered === E2_TDD_TEST))).toBe(false);
    expect(child.background).not.toContain(unitScript);
    expect(parent.evolution.bindings.tests).toContainEqual(expect.objectContaining({ test_chunk: E2_FSD_TEST, child_tests: [E2_CHILD_TEST] }));
    expect(child.evolution.bindings.tests).toContainEqual(expect.objectContaining({ test_chunk: E2_CHILD_TEST, unit_targets: [E2_TDD_TEST] }));

    const oldChildTest = before.chunks.find(({ id }) => id === E2_CHILD_TEST)!;
    const testEdit = "子模块独立检查三次失败后清理临时内存。";
    const edited = oldChildTest.content + `\n${testEdit}\n`;
    expect(await v048Apply(fixture, "fsd.decompose", V048_CHILD_SCOPE, child, [v048Modify(child, oldChildTest.id, edited)]))
      .toMatchObject({ mode: "written", file: E2_CHILD_FSD_FILE, evolution: { decisions: [{ id: E2_CHILD_TEST, action: "modify" }] } });
    const after = (await v028Current(fixture)).semantic;
    expect(after.chunks.find(({ id }) => id === E2_CHILD_TEST)?.content).toBe(edited);
    expect(after.testCoverage).toEqual(before.testCoverage);

    const parentAfter = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    expect(parentAfter.evolution.sources).toEqual(parent.evolution.sources);
    expect(parentAfter.background).toBe(parent.background);
    expect(parentAfter.evolution.sources.some(({ id, covered_chunks }) =>
      id === E2_CHILD_TEST || covered_chunks.some(({ id: covered }) => covered === E2_CHILD_TEST))).toBe(false);
    for (const childOnly of [childScript, unitScript, testEdit]) expect(parentAfter.background).not.toContain(childOnly);
    expect(parentAfter.evolution.pending.filter(({ file }) => file === E2_FSD_FILE)).toEqual([]);
    expect((await c21Impacts(fixture)).filter(({ file }) => file === E2_FSD_FILE)).toEqual([]);
  });

  it("corrects an existing child from its confirmed parent while a sibling module has a real pending change", { timeout: 90_000 }, async () => {
    const fixture = await v048CreateFsdFixture(true);
    const { cwd } = fixture.project;
    const opening = await v028Current(fixture);
    const before = opening.semantic;
    const openingPrd = opening.history!.batches.find(({ validation }) => validation.stage === "prd")!;
    const initialConfirmation = e2ReadLedger(fixture).confirmations!.find(({ layer }) => layer === "prd")!;
    const originalAudit = before.chunks.find(({ id }) => id === V050_AUDIT_REQUIREMENT)!;
    const parent = before.chunks.find(({ id }) => id === E2_FSD_RESPONSIBILITY)!;
    const auditParent = before.chunks.find(({ id }) => id === V050_AUDIT_PARENT)!;
    const original = before.chunks.find(({ id }) => id === E2_CHILD_RESPONSIBILITY)!;
    expect(original.content).toContain(V048_CHILD_DEVIATION);
    const corrected = original.content.replace(V048_CHILD_DEVIATION, V048_PARENT_CLAUSE);

    await executeOperation(cwd, "prd.revert", {});
    const openPrd = treeSnapshot(fixture.root);
    await expect(v048Analyze(fixture, "fsd.decompose", V048_CHILD_SCOPE)).rejects.toMatchObject({ code: "PHASE_NOT_OPEN" });
    expect(treeSnapshot(fixture.root)).toEqual(openPrd);
    const prd = await v048Analyze(fixture, "prd.create", V048_PRD_SCOPE);
    const changedRequirement = e2PrdRequirementContent("审计必须记录原始批次标识").replaceAll(E2_PRD_REQUIREMENT, V050_AUDIT_REQUIREMENT);
    expect(await v048Apply(fixture, "prd.create", V048_PRD_SCOPE, prd, [v048Modify(prd, V050_AUDIT_REQUIREMENT, changedRequirement)]))
      .toMatchObject({ file: E2_PRD_FILE, chunks: [V050_AUDIT_REQUIREMENT] });
    const auditPrdBatch = (await v028Current(fixture)).history!.batches.at(-1)!;
    const confirmed = await executeOperation(cwd, "prd.confirm", {}) as LayerConfirmResult;
    expect(confirmed).toMatchObject({ phase: "prd-confirm", confirmed_batches: expect.arrayContaining([auditPrdBatch.id]) });
    const auditConfirmation = e2ReadLedger(fixture).confirmations!.filter(({ layer }) => layer === "prd").at(-1)!;
    expect(auditConfirmation.id).not.toBe(initialConfirmation.id);
    expect(auditConfirmation.changes.map(({ id }) => id)).toEqual([auditPrdBatch.id]);
    const top = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    const prdChanges = top.evolution.upstream_changes!;
    const initialPrdChunks = before.chunks.filter(({ layer }) => layer === "prd");
    expect(prdChanges).toHaveLength(initialPrdChunks.length + 1);
    const openingChanges = prdChanges.filter(({ batch_id }) => batch_id === openingPrd.id);
    expect(openingChanges).toHaveLength(initialPrdChunks.length);
    expect(openingChanges).toEqual(expect.arrayContaining(initialPrdChunks.map(({ id, content }) => expect.objectContaining({
      source_id: id, before: null, after: content, source_revision: initialConfirmation.beforeRevision,
      revision: initialConfirmation.afterRevision, target_ids: [],
    }))));
    expect(prdChanges.filter(({ batch_id }) => batch_id === auditPrdBatch.id)).toEqual([
      expect.objectContaining({ source_id: V050_AUDIT_REQUIREMENT, before: originalAudit.content, after: changedRequirement,
        source_revision: auditConfirmation.beforeRevision, revision: auditConfirmation.afterRevision, target_ids: [E2_FSD_ROOT] }),
    ]);
    const topTargets = top.evolution.pending.filter(({ file }) => file === E2_FSD_FILE).flatMap(({ targets }) => targets ?? []);
    expect(topTargets).toEqual([{
      id: E2_FSD_ROOT, state: "ready", blocked_by: [], sources: [
        { source_id: V050_AUDIT_REQUIREMENT, batch_id: auditPrdBatch.id, confirmation_id: auditConfirmation.id },
      ],
    }]);
    const auditParentAfter = e2FsdChunk(auditParent.id, "审计职责", "记录每个批次的审计事件及原始批次标识。");
    expect(await v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, top, [v048Modify(top, auditParent.id, auditParentAfter)]))
      .toMatchObject({ file: E2_FSD_FILE, chunks: [auditParent.id] });
    const auditFsdBatch = (await v028Current(fixture)).history!.batches.at(-1)!;

    const audit = await v048Analyze(fixture, "fsd.decompose", V050_AUDIT_SCOPE);
    expect(audit.evolution.pending).toContainEqual(expect.objectContaining({ file: V050_AUDIT_FILE,
      causes: expect.arrayContaining([V050_AUDIT_ROOT]) }));
    expect(audit.evolution.upstream_changes!.filter(({ batch_id }) => batch_id === auditPrdBatch.id)).toEqual([
      expect.objectContaining({ source_id: V050_AUDIT_REQUIREMENT, before: originalAudit.content, after: changedRequirement,
        source_revision: auditConfirmation.beforeRevision, revision: auditConfirmation.afterRevision, target_ids: [V050_AUDIT_ROOT] }),
    ]);
    expect(audit.evolution.upstream_changes!.filter(({ batch_id }) => batch_id === auditFsdBatch.id)).toEqual([
      expect.objectContaining({ source_id: auditParent.id, before: auditParent.content,
        after: auditParentAfter, target_ids: [V050_AUDIT_ROOT] }),
    ]);
    const settledParent = (await v028Current(fixture)).semantic;
    const image = treeSnapshot(fixture.root);
    await expect(v048Analyze(fixture, "fsd.decompose", { ...V048_CHILD_SCOPE, parentSplit: V050_AUDIT_PARENT }))
      .rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
    expect(treeSnapshot(fixture.root)).toEqual(image);

    const child = await v048Analyze(fixture, "fsd.decompose", V048_CHILD_SCOPE);
    expect(child.evolution.upstream_changes).toEqual([]);
    expect(child.evolution.relations).toContainEqual({ src: parent.id, dst: E2_CHILD_FSD_ROOT, rel: "decomposes" });
    expect(child.evolution.sources).toContainEqual(expect.objectContaining({ id: parent.id, file: parent.file,
      view: "current", hash: parent.source.sha256, content: parent.content }));
    expect(child.evolution.pending.some(({ file, causes }) => file === E2_CHILD_FSD_FILE || causes.includes(parent.id))).toBe(false);
    expect(child.evolution.required_decisions, "the unaffected confirmed parent permits correction of its own child")
      .toContainEqual({ id: original.id, before_hash: original.source.sha256 });
    expect(await v048Apply(fixture, "fsd.decompose", V048_CHILD_SCOPE, child, [v048Modify(child, original.id, corrected)]))
      .toMatchObject({ mode: "written", file: E2_CHILD_FSD_FILE, src: parent.id, dst: E2_CHILD_FSD_ROOT, rel: "decomposes",
        evolution: { decisions: [{ id: original.id, action: "modify" }] } });
    const after = (await v028Current(fixture)).semantic;
    expect(after.chunks.find(({ id }) => id === original.id)?.content).toBe(corrected);
    expect(after.documents.filter(({ file }) => file !== E2_CHILD_FSD_FILE))
      .toEqual(settledParent.documents.filter(({ file }) => file !== E2_CHILD_FSD_FILE));
    expect(after.edges).toEqual(settledParent.edges);
    expect(after.testCoverage).toEqual(settledParent.testCoverage);
    expect((await v048Analyze(fixture, "fsd.decompose", V050_AUDIT_SCOPE)).evolution.pending)
      .toContainEqual(expect.objectContaining({ file: V050_AUDIT_FILE, causes: expect.arrayContaining([V050_AUDIT_ROOT]) }));

    await executeOperation(cwd, "prd.revert", {});
    const prdForParent = await v048Analyze(fixture, "prd.create", V048_PRD_SCOPE);
    const changedWorkflow = e2PrdRequirementContent("重试结束后在第一份回执附上重试结果");
    expect(await v048Apply(fixture, "prd.create", V048_PRD_SCOPE, prdForParent, [v048Modify(prdForParent, E2_PRD_REQUIREMENT, changedWorkflow)]))
      .toMatchObject({ file: E2_PRD_FILE, chunks: [E2_PRD_REQUIREMENT] });
    expect(await executeOperation(cwd, "prd.confirm", {})).toMatchObject({ phase: "prd-confirm" });
    const pendingParent = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    expect(pendingParent.evolution.upstream_changes).toContainEqual(expect.objectContaining({
      source_id: E2_PRD_REQUIREMENT, after: changedWorkflow, target_ids: [E2_FSD_ROOT],
    }));
    expect(pendingParent.evolution.required_decisions).toContainEqual({ id: parent.id, before_hash: parent.source.sha256 });
    const stillPending = await v048Analyze(fixture, "fsd.decompose", V048_CHILD_SCOPE);
    expect(stillPending.evolution.required_decisions.some(({ id }) => id === original.id)).toBe(false);
    const acceptedChild = after.chunks.find(({ id }) => id === original.id)!;
    const pendingImage = treeSnapshot(fixture.root);
    await expect(v048Apply(fixture, "fsd.decompose", V048_CHILD_SCOPE, stillPending, [{
      id: original.id, action: "modify", before_hash: acceptedChild.source.sha256,
      content: corrected + "\n在第一份回执附上重试结果。\n", reason: "父模块尚未处置新需求时申请子设计修订",
    }])).rejects.toMatchObject({ code: "SPEC_INVALID", details: { effect: "none" } });
    expect(treeSnapshot(fixture.root)).toEqual(pendingImage);
  });
});

describe("module_versioning_new_model_tests", () => {
  it("creates a direct TEST graph and uses the full PRD for a confirmed change below its unchanged root", { timeout: 90_000 }, async () => {
    const fixture = await v048CreateFsdFixture();
    const { cwd } = fixture.project;
    const discussion = await v048Analyze(fixture, "tdd.create", V048_TDD_SCOPE);
    expect(discussion.evolution.scope).toEqual({ root_id: E2_TDD_ROOT, file: E2_TDD_FILE, layer: "tdd" });
    expect(discussion.evolution.sources).toContainEqual(expect.objectContaining({ id: E2_CHILD_RESPONSIBILITY,
      file: E2_CHILD_FSD_FILE, view: "current", content: e2FsdChunk(E2_CHILD_RESPONSIBILITY, "回执保留", V048_CHILD_DEVIATION) }));
    const graph = v048Graph();
    graph.nodes.set = [
      { id: E2_TDD_ROOT, file: E2_TDD_FILE, layer: "tdd", role: "root", containing_chunk: null },
      { id: E2_TDD_TEST, file: E2_TDD_FILE, layer: "tdd", role: "test", containing_chunk: E2_TDD_ROOT },
    ];
    graph.add = [{ src: E2_CHILD_RESPONSIBILITY, dst: E2_TDD_ROOT, rel: "details" }];
    graph.artifacts.set = [{ owner_chunk: E2_TDD_ROOT, target_file: E2_ARTIFACT },
      { owner_chunk: E2_TDD_TEST, target_file: V048_UNIT_TEST_FILE }];
    graph.tests.set = [v048TestBinding(E2_TDD_TEST, "unit", E2_TDD_ROOT, "v048_engine_unit"),
      { ...v048TestBinding(E2_CHILD_TEST, "module", E2_CHILD_RESPONSIBILITY, "v048_leaf_module"), unit_targets: [E2_TDD_TEST] }];
    const decisions: Decision[] = [
      { id: E2_TDD_ROOT, action: "add", placement: { file: E2_TDD_FILE, after_chunk: null },
        content: e2TddChunk(E2_TDD_ROOT, "文件级实现设计", "保存每次尝试的状态及其实际回执。"), reason: "细化唯一叶职责" },
      { id: E2_TDD_TEST, action: "add", placement: { file: E2_TDD_FILE, after_chunk: E2_TDD_ROOT },
        content: e2TddChunk(E2_TDD_TEST, "TEST 单元验收", "分别检查成功、重试和失败退出时的回执。"), reason: "建立独立的文件单元判据" },
    ];
    const extraEdge = structuredClone(graph);
    extraEdge.add.push({ src: E2_CHILD_TEST, dst: E2_TDD_ROOT, rel: "details" });
    const unopened = treeSnapshot(fixture.root);
    await expect(v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, discussion, decisions, extraEdge))
      .rejects.toMatchObject({ code: "SPEC_INVALID", details: { effect: "none" } });
    expect(treeSnapshot(fixture.root)).toEqual(unopened);
    expect(await v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, discussion, decisions, graph)).toMatchObject({
      mode: "written", file: E2_TDD_FILE, chunks: expect.arrayContaining([E2_TDD_ROOT, E2_TDD_TEST]),
      evolution: { decisions: decisions.map(({ id, action }) => ({ id, action })) },
    });
    const born = (await v028Current(fixture)).semantic;
    expect(born.graphSchema).toBe("ait-specgraph/2");
    expect(born.edges).toHaveLength(3);
    expect(born.edges).toEqual(expect.arrayContaining([
      { src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" },
      { src: E2_FSD_RESPONSIBILITY, dst: E2_CHILD_FSD_ROOT, rel: "decomposes" },
      { src: E2_CHILD_RESPONSIBILITY, dst: E2_TDD_ROOT, rel: "details" },
    ]));
    expect(born.artifacts).toHaveLength(4);
    expect(born.artifacts).toEqual(expect.arrayContaining([
      { owner: E2_FSD_TEST, target: V048_ROOT_TEST_FILE }, { owner: E2_CHILD_TEST, target: V048_LEAF_TEST_FILE },
      { owner: E2_TDD_ROOT, target: E2_ARTIFACT }, { owner: E2_TDD_TEST, target: V048_UNIT_TEST_FILE },
    ]));
    expect(born.documents.filter(({ file }) => file.startsWith("tdd/")).map(({ file }) => file)).toEqual([E2_TDD_FILE]);
    const leafTests = e2Data(specProposals.readTestScope({ snapshot: born, target: E2_CHILD_TEST }), "read direct leaf coverage");
    expect(leafTests.targets).toEqual([expect.objectContaining({ id: E2_CHILD_TEST, targetFile: V048_LEAF_TEST_FILE,
      unitTargets: [E2_TDD_TEST], requiredRuns: [{ id: "v048_leaf_module", scenario: null }] })]);
    const units = e2Data(specProposals.readTestScope({ snapshot: born, target: E2_TDD_TEST }), "read direct unit coverage");
    expect(units.targets).toEqual([expect.objectContaining({ id: E2_TDD_TEST, targetFile: V048_UNIT_TEST_FILE,
      subjectChunks: [E2_TDD_ROOT], requiredRuns: [{ id: "v048_engine_unit", scenario: null }] })]);

    await executeOperation(cwd, "prd.revert", {});
    const a0 = e2PrdRequirementContent();
    const a1 = e2PrdRequirementContent("失败后的原始回执以及校验后的导出结果");
    const prd = await v048Analyze(fixture, "prd.create", V048_PRD_SCOPE);
    expect(await v048Apply(fixture, "prd.create", V048_PRD_SCOPE, prd, [v048Modify(prd, E2_PRD_REQUIREMENT, a1)]))
      .toMatchObject({ file: E2_PRD_FILE, chunks: [E2_PRD_REQUIREMENT] });
    const confirmed = await executeOperation(cwd, "prd.confirm", {}) as LayerConfirmResult;
    expect(confirmed.phase).toBe("prd-confirm");
    const prdState = await v028Current(fixture);
    const requirementBatch = prdState.history?.batches.at(-1)?.id;
    expect(requirementBatch).toBeDefined();
    expect(confirmed.confirmed_batches).toContain(requirementBatch);
    const updatedPrd = prdState.semantic;
    expect(updatedPrd.chunks.find(({ id }) => id === E2_PRD_ROOT)?.content).toBe(e2PrdRootContent());
    expect(updatedPrd.chunks.find(({ id }) => id === E2_PRD_REQUIREMENT)?.content).toBe(a1);
    const beforeFsd = treeSnapshot(fixture.root);
    const top = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    expect(top.evolution.scope).toEqual({ root_id: E2_FSD_ROOT, file: E2_FSD_FILE, layer: "fsd" });
    const fullPrd = fs.readFileSync(path.join(fixture.root.root, "versions", fixture.version, E2_PRD_FILE), "utf8");
    const prdDocuments = top.evolution.sources.filter(({ view, file, projection }) =>
      view === "current" && file === E2_PRD_FILE && projection === "document");
    expect(prdDocuments.map(({ content }) => content)).toEqual([fullPrd]);
    expect(prdDocuments[0]?.covered_chunks.map(({ id }) => id).sort())
      .toEqual([E2_PRD_ROOT, E2_PRD_REQUIREMENT, `${E2_PRD_ROOT}:audit`].sort());
    const reasons = ["before", "current"].map((view) => JSON.stringify({
      from: E2_PRD_ROOT, origin: E2_PRD_REQUIREMENT, relation: "derives", to: E2_FSD_ROOT, view,
    }));
    expect(top.evolution.upstream_changes?.filter(({ batch_id }) => batch_id === requirementBatch))
      .toEqual([expect.objectContaining({ source_id: E2_PRD_REQUIREMENT, before: a0, after: a1,
        target_ids: [E2_FSD_ROOT], reasons })]);
    const topResponsibility = born.chunks.find(({ id }) => id === E2_FSD_RESPONSIBILITY)!;
    expect(top.evolution.required_decisions).toContainEqual({ id: topResponsibility.id, before_hash: topResponsibility.source.sha256 });
    const childBeforeParent = await v048Analyze(fixture, "fsd.decompose", V048_CHILD_SCOPE);
    const childDesign = born.chunks.find(({ id }) => id === E2_CHILD_RESPONSIBILITY)!;
    await expect(v048Apply(fixture, "fsd.decompose", V048_CHILD_SCOPE, childBeforeParent, [{
      id: childDesign.id, action: "modify", before_hash: childDesign.source.sha256,
      content: childDesign.content.replace(V048_CHILD_DEVIATION, "直接扩展导出职责，不先确认父模块条款。"),
      reason: "核对有实际上层变动时的受理顺序",
    }])).rejects.toMatchObject({ code: "SPEC_INVALID", details: { effect: "none" } });
    expect(treeSnapshot(fixture.root)).toEqual(beforeFsd);
    const topBody = e2FsdChunk(E2_FSD_RESPONSIBILITY, "批次协调", `${V048_PARENT_CLAUSE} 校验通过后才导出结果。`);
    expect(await v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, top, [v048Modify(top, E2_FSD_RESPONSIBILITY, topBody)]))
      .toMatchObject({ file: E2_FSD_FILE, chunks: [E2_FSD_RESPONSIBILITY],
        evolution: { decisions: [{ id: E2_FSD_RESPONSIBILITY, action: "modify" }] } });
    const latest = (await v028Current(fixture)).semantic;
    expect(latest.chunks.find(({ id }) => id === E2_FSD_RESPONSIBILITY)?.content).toBe(topBody);
    expect(latest.documents.filter(({ file }) => file !== E2_FSD_FILE)).toEqual(updatedPrd.documents.filter(({ file }) => file !== E2_FSD_FILE));
    expect(latest.edges).toEqual(born.edges);
    expect(latest.artifacts).toEqual(born.artifacts);
    expect(latest.testCoverage).toEqual(born.testCoverage);
  });

  it("corrects the existing child after an empty PRD confirmation using only its actual owning parent", { timeout: 60_000 }, async () => {
    const fixture = await v048CreateFsdFixture();
    const { cwd } = fixture.project;
    await executeOperation(cwd, "prd.revert", {});
    const prd = await v048Analyze(fixture, "prd.create", V048_PRD_SCOPE);
    expect(await v048Apply(fixture, "prd.create", V048_PRD_SCOPE, prd, [])).toMatchObject({ file: E2_PRD_FILE, chunks: [] });
    expect(await executeOperation(cwd, "prd.confirm", {})).toMatchObject({ phase: "prd-confirm" });
    const top = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    expect(await v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, top, [])).toMatchObject({ file: E2_FSD_FILE, chunks: [] });
    const before = (await v028Current(fixture)).semantic;
    const image = treeSnapshot(fixture.root);
    await expect(v048Analyze(fixture, "fsd.decompose", { ...V048_CHILD_SCOPE, parentSplit: E2_FSD_TEST }))
      .rejects.toMatchObject({ code: "DEPENDENCY_INVALID", details: { effect: "none" } });
    const child = await v048Analyze(fixture, "fsd.decompose", V048_CHILD_SCOPE);
    expect(child.evolution.scope).toEqual({ root_id: E2_CHILD_FSD_ROOT, file: E2_CHILD_FSD_FILE, layer: "fsd" });
    const parent = before.chunks.find(({ id }) => id === E2_FSD_RESPONSIBILITY)!;
    expect(child.evolution.sources).toContainEqual(expect.objectContaining({
      id: parent.id, file: E2_FSD_FILE, view: "current", hash: parent.source.sha256, content: parent.content,
    }));
    expect(parent.content).toContain(V048_PARENT_CLAUSE);
    expect((child.evolution.upstream_changes ?? []).some(({ source_id }) => source_id === parent.id)).toBe(false);
    expect(child.evolution.required_decisions.some(({ id }) => id === parent.id)).toBe(false);
    const original = before.chunks.find(({ id }) => id === E2_CHILD_RESPONSIBILITY)!;
    expect(original.content).toContain(V048_CHILD_DEVIATION);
    const corrected = original.content.replace(V048_CHILD_DEVIATION, V048_PARENT_CLAUSE);
    const correction = v048Modify(child, original.id, corrected);
    await expect(v048Apply(fixture, "fsd.decompose", V048_CHILD_SCOPE, child, [correction, {
      id: parent.id, action: "modify", before_hash: parent.source.sha256,
      content: parent.content.replace(V048_PARENT_CLAUSE, "重试时不保留第一次实际回执。"), reason: "尝试用子设计的令牌回写父契约",
    }])).rejects.toMatchObject({ code: "SPEC_INVALID", message: expect.stringContaining(parent.id) });
    expect(treeSnapshot(fixture.root)).toEqual(image);
    expect(await v048Apply(fixture, "fsd.decompose", V048_CHILD_SCOPE, child, [correction])).toMatchObject({
      mode: "written", file: E2_CHILD_FSD_FILE, src: parent.id, dst: E2_CHILD_FSD_ROOT, rel: "decomposes",
      evolution: { decisions: [{ id: original.id, action: "modify" }] },
    });
    const after = (await v028Current(fixture)).semantic;
    expect(after.chunks.find(({ id }) => id === original.id)).toMatchObject({ file: E2_CHILD_FSD_FILE, content: corrected });
    expect(after.documents.filter(({ file }) => file !== E2_CHILD_FSD_FILE)).toEqual(before.documents.filter(({ file }) => file !== E2_CHILD_FSD_FILE));
    expect(after.edges).toEqual(before.edges);
    expect(after.artifacts).toEqual(before.artifacts);
    expect(after.testCoverage).toEqual(before.testCoverage);
  });

  it("selects confirmed FSD responsibilities before reading and accepts only the ready targets through public create", { timeout: 90_000 }, async () => {
    const fixture = await e2OpenFixture();
    const { root, project } = fixture;
    const a = E2_FSD_RESPONSIBILITY, b = E2_FSD_ROOT + ":provider", c = E2_FSD_ROOT + ":standalone";
    const shared = E2_PRD_REQUIREMENT, extra = E2_PRD_ROOT + ":audit";
    const extraBody = (note: string) => e2PrdRequirementContent(note).replaceAll(shared, extra);
    const prdScope = { kind: "prd", file: E2_PRD_FILE } as const;
    const publicScope = { id: E2_FSD_ROOT, file: E2_FSD_FILE, parent: E2_PRD_ROOT };
    const empty = (): GraphChanges => ({ nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
      tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } });
    const analyzeInput = { ...publicScope, evolution: { protocol: "spec-evolution/1", kind: "analyze" } };
    const analyze = async () => {
      const discussion = await executeOperation(project.cwd, "fsd.create", analyzeInput) as EvolutionDiscussionResult;
      expect(discussion).toMatchObject({ mode: "discussion-context", evolution: { original_request: fixture.request,
        scope: { root_id: E2_FSD_ROOT, file: E2_FSD_FILE, layer: "fsd" } } });
      return discussion;
    };
    const apply = (discussion: EvolutionDiscussionResult, decisions: Decision[], graph = empty()) =>
      executeOperation(project.cwd, "fsd.create", { ...publicScope, contextToken: discussion.context_token,
        evolution: { protocol: "spec-evolution/1", kind: "apply", decisions, graph } });
    const targetStates = (discussion: EvolutionDiscussionResult) => discussion.evolution.pending
      .filter(({ file }) => file === E2_FSD_FILE).flatMap(({ targets }) => targets ?? []).sort((left, right) => left.id.localeCompare(right.id));
    const dependency = (consumer: string, provider: string) => ({ src: consumer, dst: provider, rel: "depends_on" as const });
    const use = (consumer: string, provider: string, symbol: string) => ({ consumer_chunk: consumer, provider_chunk: provider,
      boundary_consumer: consumer, boundary_provider: provider, symbols: [symbol] });
    const upstream = async (body: string, audit?: string) => {
      const current = await v028Current(fixture);
      const delta = e2EmptyGraphDelta();
      if (audit !== undefined) delta.add.push({ src: extra, dst: a, rel: "derives" });
      return e2ReviewAndApply({ fixture, layer: "prd", scope: prdScope, changes: (discussion) => ({
        graph: delta, decisions: e2SparseDecisions({ discussion, snapshot: current.semantic, modifications: {
          [shared]: body, ...(audit === undefined ? {} : { [extra]: audit }),
        } }),
      }) });
    };
    const confirmPrd = async () => {
      const batch = (await v028Current(fixture)).history!.batches.at(-1)!.id;
      const result = await executeOperation(project.cwd, "prd.confirm", {}) as LayerConfirmResult;
      expect(result.phase).toBe("prd-confirm");
      expect(result.confirmed_batches).toContain(batch);
      return batch;
    };
    const prd = e2PrdChanges();
    const extra0 = extraBody("记录原始独立审计边界"), extra1 = extraBody("按第一轮审计约束核对消费者");
    prd.graph.nodes.set.push(e2Node(extra, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
    prd.decisions.push(e2AddDecision(extra, E2_PRD_FILE, extra0, shared, "提供同一职责的第二条来源"));
    await e2ReviewAndApply({ fixture, layer: "prd", scope: prdScope, changes: prd });
    await confirmPrd();

    const design = e2RootFsdChanges(), graph = empty();
    for (const id of [b, c]) design.graph.nodes.set.push(e2Node(id, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"));
    design.decisions.push(e2AddDecision(b, E2_FSD_FILE, e2FsdChunk(b, "提供方", "提供共享请求的接口。",
      "export function serve(input: string): Promise<string>;"), E2_FSD_TEST, "建立同父提供方"),
    e2AddDecision(c, E2_FSD_FILE, e2FsdChunk(c, "独立职责", "验证独立输入。",
      "export function audit(input: string): Promise<string>;"), b, "建立独立职责"));
    graph.nodes.set = design.graph.nodes.set.map(({ containingChunk, ...node }) => ({ ...node, containing_chunk: containingChunk }));
    graph.add = [...design.graph.add, { src: shared, dst: b, rel: "derives" }, dependency(a, b)];
    graph.interfaces.set = ([[a, "orchestrate"], [b, "serve"], [c, "audit"]] as const).map(([id, symbol]) => ({
      boundary_chunk: id, definition_chunk: id, implementation_chunk: id, symbol,
    }));
    graph.uses.set = [use(a, b, "serve")];
    const birth = design.decisions.map((decision): Decision => {
      if (decision.action !== "add") throw new Error("The root FSD fixture must begin with additions");
      return { ...decision, placement: { file: E2_FSD_FILE, after_chunk: decision.placement.after } };
    });
    const openingDiscussion = await analyze(), openingTree = treeSnapshot(root);
    const cycle = structuredClone(graph);
    cycle.add.push(dependency(b, a));
    cycle.uses.set.push(use(b, a, "orchestrate"));
    await expect(apply(openingDiscussion, birth, cycle)).rejects.toMatchObject({ code: "SPEC_INVALID", details: { effect: "none",
      issues: expect.arrayContaining([expect.objectContaining({ code: "DEPENDENCY_CYCLE", severity: "block",
        message: expect.stringContaining(a) })]) } });
    expect(treeSnapshot(root)).toEqual(openingTree);
    expect(await apply(openingDiscussion, birth, graph)).toMatchObject({ mode: "written", file: E2_FSD_FILE,
      chunks: expect.arrayContaining([a, b, c]), evolution: { decisions: birth.map(({ id, action }) => ({ id, action })) } });
    const initialDiscussion = await analyze();
    expect(targetStates(initialDiscussion)).toEqual([]);
    const opened = await v028Current(fixture);
    expect(opened.semantic.edges).toContainEqual(dependency(a, b));
    const original = opened.semantic.chunks.find(({ id }) => id === a)!;
    const standalone = opened.semantic.chunks.find(({ id }) => id === c)!;

    await executeOperation(project.cwd, "prd.revert", {});
    const shared0 = e2PrdRequirementContent(), shared1 = e2PrdRequirementContent("首轮已确认的共享响应");
    await upstream(shared1, extra1);
    const draftTree = treeSnapshot(root), phaseReads = vi.spyOn(fsDefault.promises, "readFile");
    try {
      await expect(analyze()).rejects.toMatchObject({ code: "PHASE_NOT_OPEN" });
      await expect(apply(initialDiscussion, [])).rejects.toMatchObject({ code: "PHASE_NOT_OPEN" });
      expect(phaseReads.mock.calls.filter(([file]) => String(file).endsWith(".md"))).toEqual([]);
    } finally { phaseReads.mockRestore(); }
    expect(treeSnapshot(root)).toEqual(draftTree);
    const firstBatch = await confirmPrd();
    const designPath = e2ProjectPath(fixture, "project-docs/versions/" + fixture.version + "/" + E2_FSD_FILE);
    const selected = vi.spyOn(discussionSources, "selectDiscussionSourceFiles");
    const reads = vi.spyOn(fsDefault.promises, "readFile");
    const first = await (async () => {
      try {
        const result = await analyze();
        const selectionCall = selected.mock.calls.findIndex(([input]) => input.scope.kind === "fsd" && input.scope.file === E2_FSD_FILE);
        const bodyRead = reads.mock.calls.findIndex(([file]) => typeof file === "string" && path.resolve(file) === designPath);
        expect(selectionCall).toBeGreaterThanOrEqual(0);
        expect([...(selected.mock.calls[selectionCall]![0].targetChunks)].sort()).toEqual([b, E2_FSD_TEST].sort());
        expect(bodyRead).toBeGreaterThanOrEqual(0);
        expect(selected.mock.invocationCallOrder[selectionCall]).toBeLessThan(reads.mock.invocationCallOrder[bodyRead]!);
        return result;
      } finally { selected.mockRestore(); reads.mockRestore(); }
    })();
    const targets = targetStates(first), firstA = targets.find(({ id }) => id === a)!, firstB = targets.find(({ id }) => id === b)!;
    expect(targets.map(({ id }) => id)).toEqual([a, b]);
    expect(firstA).toMatchObject({ state: "blocked", blocked_by: [b] });
    expect(firstB).toMatchObject({ state: "ready", blocked_by: [] });
    expect(firstA.sources.map(({ source_id }) => source_id).sort()).toEqual([shared, extra].sort());
    expect(firstB.sources).toEqual(firstA.sources.filter(({ source_id }) => source_id === shared));
    expect(firstA.sources.every(({ batch_id, confirmation_id }) => batch_id === firstBatch && confirmation_id !== null)).toBe(true);
    expect(first.evolution.required_decisions.map(({ id }) => id)).toEqual([b]);
    const checkSource = (discussion: EvolutionDiscussionResult, source: string, batch: string, before: string, after: string, ids: string[]) =>
      expect(discussion.evolution.upstream_changes?.filter(({ source_id }) => source_id === source)).toEqual([
        expect.objectContaining({ batch_id: batch, before, after, target_ids: ids }),
      ]);
    checkSource(first, shared, firstBatch, shared0, shared1, [a, b]);
    checkSource(first, extra, firstBatch, extra0, extra1, [a]);
    const changedBody = original.content.replace("\n### 对外接口\n", "\n明确首轮消费约束。\n### 对外接口\n");
    expect(changedBody).not.toBe(original.content);
    const applyA = { id: a, action: "modify" as const, before_hash: original.source.sha256, content: changedBody, reason: "承接消费者的确认来源" };
    const provider = opened.semantic.chunks.find(({ id }) => id === b)!;
    const providerBody = provider.content.replace("\n### 对外接口\n", "\n明确提供方的内部处理约束。\n### 对外接口\n");
    expect(providerBody).not.toBe(provider.content);
    const applyB = { id: b, action: "modify" as const, before_hash: provider.source.sha256,
      content: providerBody, reason: "承接提供方的确认来源" };
    const interfaceChanges = (decisions: readonly Decision[]): GraphChanges => {
      const changes = empty();
      changes.interfaces.set = graph.interfaces.set.filter(({ boundary_chunk }) => decisions.some(({ id }) => id === boundary_chunk));
      return changes;
    };
    const blockedTree = treeSnapshot(root);
    const blockedMessage = `Target ${a} is waiting for provider ${b}`;
    for (const decisions of [[applyA], [applyB, applyA]]) {
      await expect(apply(first, decisions, interfaceChanges(decisions))).rejects.toMatchObject({
        code: "SPEC_INVALID", message: blockedMessage, details: { effect: "none", retryable: false,
          issues: [{ code: "IMPACT_UNRESOLVED", severity: "block", message: blockedMessage, chunk: a, file: E2_FSD_FILE }] },
      });
      expect(treeSnapshot(root)).toEqual(blockedTree);
    }
    const fsdBytes = fs.readFileSync(designPath);
    expect(await apply(first, [])).toMatchObject({ mode: "written", file: E2_FSD_FILE, chunks: [], evolution: { decisions: [] } });
    expect(fs.readFileSync(designPath)).toEqual(fsdBytes);
    const afterProvider = treeSnapshot(root);
    await expect(apply(first, [applyA])).rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
    expect(treeSnapshot(root)).toEqual(afterProvider);
    const available = await analyze();
    expect(targetStates(available)).toEqual([{ ...firstA, state: "ready", blocked_by: [] }]);
    expect(available.evolution.required_decisions).toEqual([{ id: a, before_hash: applyA.before_hash }]);
    checkSource(available, shared, firstBatch, shared0, shared1, [a]);
    checkSource(available, extra, firstBatch, extra0, extra1, [a]);
    expect(available.evolution.upstream_changes?.map(({ source_id }) => source_id).sort()).toEqual([extra, shared].sort());
    expect(await apply(available, [applyA], interfaceChanges([applyA]))).toMatchObject({ mode: "written", file: E2_FSD_FILE,
      chunks: [a], evolution: { decisions: [{ id: a, action: "modify" }] } });
    expect(targetStates(await analyze())).toEqual([]);

    await executeOperation(project.cwd, "prd.revert", {});
    const shared2 = e2PrdRequirementContent("第二轮确认的回退边界");
    await upstream(shared2);
    const nextBatch = await confirmPrd();
    expect(nextBatch).not.toBe(firstBatch);
    const next = await analyze();
    const nextSource = { source_id: shared, batch_id: nextBatch, confirmation_id: expect.any(String) };
    const nextTargets = targetStates(next);
    const [nextA, nextB] = nextTargets;
    expect(nextTargets).toEqual([
      { id: a, state: "blocked", blocked_by: [b], sources: [nextSource] },
      { id: b, state: "ready", blocked_by: [], sources: [nextSource] },
    ]);
    expect(nextA!.sources).toEqual(nextB!.sources);
    expect(nextA!.sources[0]!.confirmation_id).not.toBe(firstB.sources[0]!.confirmation_id);
    checkSource(next, shared, nextBatch, shared1, shared2, [a, b]);
    expect(next.evolution.upstream_changes?.map(({ source_id }) => source_id)).toEqual([shared]);
    expect(next.evolution.required_decisions).toEqual([{ id: b, before_hash: applyB.before_hash }]);
    expect(await apply(next, [applyB], interfaceChanges([applyB]))).toMatchObject({ mode: "written", file: E2_FSD_FILE, chunks: [b],
      evolution: { decisions: [{ id: b, action: "modify" }] } });
    const remap = empty();
    remap.remove = [dependency(a, b)]; remap.add = [dependency(a, c)];
    remap.uses.remove = [{ consumer_chunk: a, provider_chunk: b, symbol: "serve" }];
    remap.uses.set = [use(a, c, "audit")];
    const remapDiscussion = await analyze();
    expect(targetStates(remapDiscussion)).toEqual([{ ...nextA, state: "ready", blocked_by: [] }]);
    expect(remapDiscussion.evolution.required_decisions.map(({ id }) => id)).toEqual([a]);
    checkSource(remapDiscussion, shared, nextBatch, shared1, shared2, [a]);
    expect(remapDiscussion.evolution.upstream_changes?.map(({ source_id }) => source_id)).toEqual([shared]);
    const beforeRemap = await v028Current(fixture);
    expect(await apply(remapDiscussion, [], remap)).toMatchObject({ mode: "written", file: E2_FSD_FILE, evolution: { decisions: [] } });
    const afterRemap = await v028Current(fixture);
    expect(afterRemap.semantic.edges.filter(({ rel }) => rel === "depends_on")).toEqual([dependency(a, c)]);
    expect(afterRemap.semantic.dependencyUses).toEqual([{ consumer: a, provider: c, boundaryConsumer: a, boundaryProvider: c, symbols: ["audit"] }]);
    expect(afterRemap.semantic.documents).toEqual(beforeRemap.semantic.documents);
    expect(afterRemap.semantic.chunks.find(({ id }) => id === c)?.content).toBe(standalone.content);
    expect(afterRemap.semantic.chunks.find(({ id }) => id === b)?.content).toBe(providerBody);
    expect(afterRemap.semantic.chunks.find(({ id }) => id === a)?.content).toBe(changedBody);
    expect(targetStates(await analyze())).toEqual([]);
  });

  it("runs openVersion through complete PRD, recursive FSD, D19 review, and a real TDD apply", { timeout: 30_000 }, async () => {
    const fixture = await e2OpenFixture();
    const prdDiscussion = e2Data(await reviewLayer({
      project: fixture.project,
      layer: "prd",
      request: fixture.request,
      scope: { kind: "prd", file: E2_PRD_FILE },
    }), "initial PRD discussion");
    expect(prdDiscussion).toMatchObject({
      mode: "discussion",
      version: fixture.version,
      input: {
        complete: true,
        request: fixture.request,
        requiredDecisions: [],
      },
    });
    expect(prdDiscussion.contextToken).toMatch(/^ctx-se1\.[A-Za-z0-9_-]+\.[0-9a-f]{64}$/);
    expect(prdDiscussion.input.items.filter((item) => item.source.file === E2_PRD_FILE)).toEqual([]);

    const prdInput: ApplyLayerDecisionInput = {
      project: fixture.project,
      layer: "prd",
      request: fixture.request,

      contextToken: prdDiscussion.contextToken,
      changes: e2PrdChanges(),
    };
    const prd = e2Data(await applyLayerDecision(prdInput), "apply complete PRD");
    expect(prd).toMatchObject({
      mode: "applied",
      changed: expect.arrayContaining([E2_PRD_ROOT, E2_PRD_REQUIREMENT]),
    });
    expect(e2Data(await confirmLayer({
      project: fixture.project,
      layer: "prd",
    }), "confirm complete PRD")).toMatchObject({
      phase: "prd-confirm",
      confirmedChunks: expect.arrayContaining([E2_PRD_ROOT, E2_PRD_REQUIREMENT]),
    });

    const fsd = await e2CreateFsdHierarchy(fixture);
    expect(fsd.root.discussion.input.request).toBe(fixture.request);
    expect(fsd.child.discussion.input.request).toBe(fixture.request);
    expect(fsd.child.discussion.input.items.some((item) =>
      e2ItemCovers(item, E2_PRD_REQUIREMENT) && item.origins.includes(E2_PRD_REQUIREMENT)))
      .toBe(true);
    expect(fsd.child.applied.changed).toEqual(expect.arrayContaining([
      E2_CHILD_FSD_ROOT,
      E2_CHILD_RESPONSIBILITY,
      E2_CHILD_TEST,
    ]));

    const reviewed = await e2ReviewContext(fixture);
    expect(reviewed.context.targets.length).toBeGreaterThan(0);
    for (const target of reviewed.context.targets) {
      expect(target.criteria).toEqual(E2_CRITERIA);
      expect(target.required_scenario_kinds).toEqual(expect.arrayContaining([
        "success",
        "invalid_input",
      ]));
    }
    const submission = e2ReviewSubmission(reviewed.context);
    expect(submission.items.every((item) => item.checks.length === 12)).toBe(true);
    expect(e2Data(await confirmLayer({
      project: fixture.project,
      layer: "fsd",
      review: submission,
    }), "confirm recursive FSD")).toMatchObject({
      phase: "fsd-confirm",
      interfaceReview: { state: "valid" },
    });

    const tdd = await e2ReviewAndApply({
      fixture,
      layer: "tdd",
      scope: { kind: "tdd", file: E2_TDD_FILE, parent: E2_CHILD_RESPONSIBILITY },
      changes: e2TddChanges(),
    });
    expect(tdd.discussion.input).toMatchObject({
      complete: true,
      request: fixture.request,
    });
    const prdSource = tdd.discussion.input.items.find((item) => item.view === "current" && e2ItemCovers(item, E2_PRD_REQUIREMENT));
    expect(prdSource?.content).toContain(e2PrdRequirementContent());
    expect(prdSource?.origins).toContain(E2_PRD_REQUIREMENT);
    const childSource = tdd.discussion.input.items.find((item) => item.view === "current" && e2ItemCovers(item, E2_CHILD_RESPONSIBILITY));
    expect(childSource?.content).toContain("export function runLayer(input: { request: string }): Promise<{ revision: string }>;");
    expect(childSource?.origins).toContain(E2_PRD_REQUIREMENT);
    expect(tdd.applied.changed).toEqual(expect.arrayContaining([E2_TDD_ROOT, E2_TDD_TEST]));

    const snapshot = e2Data(await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "version", id: fixture.version },
    }), "read full flow TDD snapshot");
    expect(snapshot.semantic.edges).toEqual(expect.arrayContaining([
      { src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" },
      { src: E2_FSD_RESPONSIBILITY, dst: E2_CHILD_FSD_ROOT, rel: "decomposes" },
      { src: E2_CHILD_RESPONSIBILITY, dst: E2_TDD_ROOT, rel: "details" },
    ]));
    expect(snapshot.semantic.artifacts).toContainEqual({
      tdd: E2_TDD_FILE,
      owner: E2_TDD_ROOT,
      target: E2_ARTIFACT,
    });
    expect(e2Data(await readVersionSnapshot({
      project: fixture.project,
      version: fixture.version,
    }), "read TDD creating state").phase).toBe("tdd-creating");
  });

  it("passes each confirmed PRD change through the selected FSD and the separate implementation and module TEST files", { timeout: 300_000 }, async () => {
    await e4WithBirthFixture(2, async (fixture) => {
      const [root, leaf] = fixture.modules;
      if (root === undefined || leaf === undefined) throw new Error("Expected a root and a leaf FSD");
      const plans = await e4CompleteBirths(fixture);
      await e4AcceptUnchangedFiles(fixture, plans);
      e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm the starting file designs");

      const run = (command: string, input: object = {}) => executeOperation(fixture.project.cwd, command, input);
      const prd = { id: E2_PRD_ROOT, file: E2_PRD_FILE };
      const rootFsd = { id: root.root, file: root.file, parent: E2_PRD_ROOT };
      const childFsd = { childRootId: leaf.root, file: leaf.file, parentSplit: root.responsibility };
      const graph: GraphChanges = { nodes: { set: [], remove: [] }, add: [], remove: [],
        artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] },
        interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } };
      const analyze = async (command: string, scope: object) => {
        const result = await run(command, { ...scope, evolution: {
          protocol: "spec-evolution/1", kind: "analyze",
          ...(command === "prd.create" ? { userRequest: fixture.request } : {}),
        } }) as EvolutionDiscussionResult;
        expect(result.mode).toBe("discussion-context");
        expect(result.evolution.original_request).toBe(fixture.request);
        return result;
      };
      const apply = (command: string, scope: object, discussion: EvolutionDiscussionResult, decisions: Decision[]) =>
        run(command, { ...scope, contextToken: discussion.context_token,
          evolution: { protocol: "spec-evolution/1", kind: "apply", decisions, graph,
            ...(command === "prd.create" ? { userRequest: fixture.request } : {}) } });
      const decision = (discussion: EvolutionDiscussionResult, id: string, content: string): Decision => {
        const source = discussion.evolution.required_decisions.find((entry) => entry.id === id);
        if (source === undefined) throw new Error("Missing actual discussion source for " + id);
        return { id, action: "modify", before_hash: source.before_hash, content, reason: "承接本次已确认的设计依据" };
      };
      const assertWrite = async (command: string, scope: { file: string }, discussion: EvolutionDiscussionResult, decisions: Decision[]) => {
        const result = await apply(command, scope, discussion, decisions);
        expect(result).toMatchObject({ mode: "written", file: scope.file,
          evolution: { decisions: decisions.map(({ id, action }) => ({ id, action })) } });
        if (command === "fsd.decompose") {
          expect(result).toMatchObject({ src: root.responsibility, dst: leaf.root, rel: "decomposes" });
        } else {
          expect(result).toMatchObject({ chunks: expect.arrayContaining(decisions.map(({ id }) => id)) });
        }
        const written = e2ProjectPath(fixture, "project-docs/versions/" + fixture.version + "/" + scope.file);
        const current = await v028Current(fixture);
        expect(fs.readFileSync(written, "utf8")).toBe(current.semantic.documents.find(({ file }) => file === scope.file)?.content);
        for (const edit of decisions) {
          expect(current.semantic.chunks.find(({ id }) => id === edit.id)).toMatchObject({ file: scope.file, content: edit.content });
        }
        const batch = current.history?.batches.at(-1);
        if (batch === undefined) throw new Error("Missing accepted batch for " + scope.file);
        expect(batch.changes.decisions.map(({ id, action }) => ({ id, action })))
          .toEqual(decisions.map(({ id, action }) => ({ id, action })));
        return batch.id;
      };
      const append = async (discussion: EvolutionDiscussionResult, notes: Readonly<Record<string, string>>) => {
        const before = (await v028Current(fixture)).semantic;
        return Object.entries(notes).map(([id, note]) => {
          const chunk = before.chunks.find((entry) => entry.id === id);
          if (chunk === undefined) throw new Error("Missing current fixture chunk " + id);
          const content = chunk.layer === "fsd"
            ? chunk.content.replace("\n### 对外接口\n", "\n" + note + "\n### 对外接口\n")
            : chunk.content + "\n" + note + "\n";
          expect(content).not.toBe(chunk.content);
          return decision(discussion, id, content);
        });
      };
      const implementation = plans.at(-1)!;
      const moduleTest = plans[1]!;
      const initial = (await v028Current(fixture)).semantic;
      expect(initial.graphSchema).toBeUndefined();
      const initialChunk = (id: string) => {
        const chunk = initial.chunks.find((entry) => entry.id === id);
        if (chunk === undefined) throw new Error("Missing initial fixture chunk " + id);
        return chunk.content;
      };
      expect(initial.edges.filter(({ rel, dst }) => rel === "derives" && [root.root, root.responsibility].includes(dst)))
        .toEqual(expect.arrayContaining([
          { src: E2_PRD_ROOT, dst: root.root, rel: "derives" },
          { src: E2_PRD_REQUIREMENT, dst: root.responsibility, rel: "derives" },
        ]));
      expect(initial.chunks.find(({ id }) => id === root.responsibility)?.containingChunk).toBe(root.root);
      expect(initial.edges).toContainEqual({ src: root.responsibility, dst: leaf.root, rel: "decomposes" });
      expect(initial.chunks.find(({ id }) => id === leaf.responsibility)?.containingChunk).toBe(leaf.root);
      expect(initial.edges).toEqual(expect.arrayContaining([
        { src: leaf.responsibility, dst: implementation.root, rel: "details" },
        { src: leaf.test, dst: moduleTest.root, rel: "details" },
      ]));
      expect(initial.chunks.find(({ id }) => id === implementation.test)?.containingChunk).toBe(implementation.root);
      expect(initial.chunks.find(({ id }) => id === moduleTest.test)?.containingChunk).toBe(moduleTest.root);
      const a0 = initialChunk(E2_PRD_REQUIREMENT);
      expect(a0).toBe(e2PrdRequirementContent());
      const a1 = e2PrdRequirementContent("A1 已确认的批量导出判据");
      const a2 = e2PrdRequirementContent("A2 已确认的失败恢复判据");
      const editPrd = async (content: string, rootContent?: string) => {
        const discussion = await analyze("prd.create", prd);
        const edits = [decision(discussion, E2_PRD_REQUIREMENT, content)];
        if (rootContent !== undefined) edits.push(decision(discussion, E2_PRD_ROOT, rootContent));
        return assertWrite("prd.create", prd, discussion, edits);
      };
      const recordedConfirmation = async (layer: "prd" | "fsd", batch: string) => {
        const state = await e25Working(fixture);
        const confirmations = state.confirmations?.filter((record) => record.layer === layer && !record.invalidated &&
          record.changes.some(({ id }) => id === batch));
        if (confirmations?.length !== 1) throw new Error(`Expected one active ${layer} confirmation for ${batch}`);
        return confirmations[0]!;
      };
      const confirm = async (layer: "prd" | "fsd", batch: string, input: object = {}) => {
        const result = await run(layer + ".confirm", input) as LayerConfirmResult;
        expect(result.phase).toBe(layer + "-confirm");
        expect(result.confirmed_batches).toContain(batch);
        return { result, record: await recordedConfirmation(layer, batch) };
      };
      const expectReady = (discussion: EvolutionDiscussionResult, ids: readonly string[]) => {
        const targets = discussion.evolution.pending.filter(({ file }) => file === discussion.evolution.scope.file)
          .flatMap(({ targets: entries }) => entries ?? []);
        expect(discussion.evolution.required_decisions.map(({ id }) => id).sort()).toEqual([...ids].sort());
        expect(targets.map(({ id }) => id).sort()).toEqual([...ids].sort());
        expect(targets.map(({ state, blocked_by }) => ({ state, blocked_by })))
          .toEqual(ids.map(() => ({ state: "ready", blocked_by: [] })));
      };
      const confirmedChanges = (discussion: EvolutionDiscussionResult, source: string, targets: string[], changes: {
        record: Awaited<ReturnType<typeof recordedConfirmation>>;
        batch: string;
        before: string | null;
        after: string;
      }[], parentBatch?: string) => {
        expect(discussion.evolution.upstream_changes?.filter(({ source_id }) => source_id === source)).toEqual(
          changes.map(({ record, batch, before, after }) => ({
            source_id: source, batch_id: batch, source_revision: record.beforeRevision, revision: record.afterRevision,
            before, after, target_ids: targets, reasons: expect.arrayContaining([expect.any(String)]),
          })),
        );
        const facts = discussion.evolution.pending.filter(({ file }) => file === discussion.evolution.scope.file)
          .flatMap(({ targets: entries }) => entries ?? []);
        for (const target of targets) {
          const actual = facts.find(({ id }) => id === target);
          expect(actual).toMatchObject({ state: "ready", blocked_by: [] });
          expect(actual?.sources.filter(({ source_id }) => source_id === source)
            .sort((left, right) => left.confirmation_id!.localeCompare(right.confirmation_id!)))
            .toEqual(changes.map(({ record, batch }) => ({ source_id: source, confirmation_id: record.id,
              batch_id: parentBatch ?? batch })).sort((left, right) => left.confirmation_id.localeCompare(right.confirmation_id)));
        }
      };

      const birthBatches = (await e25Working(fixture)).confirmations?.filter(({ layer, invalidated }) => layer === "prd" && !invalidated)
        .flatMap(({ changes }) => changes);
      expect(birthBatches).toHaveLength(1);
      const birthBatch = birthBatches![0]!.id;
      const birth = { record: await recordedConfirmation("prd", birthBatch), batch: birthBatch, before: null, after: a0 };
      await run("prd.revert");
      const firstBatch = await editPrd(a1);
      await expect(run("fsd.create", { ...rootFsd, evolution: { protocol: "spec-evolution/1", kind: "analyze" } }))
        .rejects.toMatchObject({ code: "PHASE_NOT_OPEN" });
      const { record: firstRecord } = await confirm("prd", firstBatch);
      const first = { record: firstRecord, batch: firstBatch, before: a0, after: a1 };
      const firstRoot = await analyze("fsd.create", rootFsd);
      expect(firstRoot.evolution.scope).toEqual({ root_id: root.root, file: root.file, layer: "fsd" });
      expectReady(firstRoot, [root.responsibility]);
      confirmedChanges(firstRoot, E2_PRD_REQUIREMENT, [root.responsibility], [first]);
      expect(firstRoot.evolution.upstream_changes?.map(({ source_id }) => source_id)).toEqual([E2_PRD_REQUIREMENT]);
      const firstParentEdits = await append(firstRoot, { [root.responsibility]: "A1 模块导出责任。" });
      const firstParentBatch = await assertWrite("fsd.create", rootFsd, firstRoot, firstParentEdits);
      const firstChild = await analyze("fsd.decompose", childFsd);
      expect(firstChild.evolution.scope).toEqual({ root_id: leaf.root, file: leaf.file, layer: "fsd" });
      const childTargets = [leaf.root, leaf.responsibility];
      expectReady(firstChild, childTargets);
      confirmedChanges(firstChild, E2_PRD_REQUIREMENT, childTargets, [birth, first], firstParentBatch);
      expect(firstChild.evolution.upstream_changes?.filter(({ source_id }) => source_id !== E2_PRD_REQUIREMENT)).toEqual([
        expect.objectContaining({ source_id: root.responsibility, batch_id: firstParentBatch, target_ids: childTargets,
          before: initialChunk(root.responsibility), after: firstParentEdits[0]!.content,
          reasons: expect.arrayContaining([expect.any(String)]) }),
      ]);
      await assertWrite("fsd.decompose", childFsd, firstChild, await append(firstChild, { [leaf.responsibility]: "A1 叶模块处理。" }));
      const afterFirstChild = await analyze("fsd.decompose", childFsd);
      expectReady(afterFirstChild, [leaf.root]);
      confirmedChanges(afterFirstChild, E2_PRD_REQUIREMENT, [leaf.root], [birth, first], firstParentBatch);

      await run("prd.revert");
      const unconfirmed = e2PrdRequirementContent("仅存在于 PRD 工作态的草稿");
      const draftBatch = await editPrd(unconfirmed);
      const rootBefore = initialChunk(E2_PRD_ROOT);
      expect(rootBefore).toBe(e2PrdRootContent());
      const rootAfter = e2PrdRootContent("明确跨模块保留导出失败依据");
      const secondBatch = await editPrd(a2, rootAfter);
      const { record: secondRecord, result: secondConfirmation } = await confirm("prd", secondBatch);
      expect(secondConfirmation.confirmed_batches).toContain(draftBatch);
      expect(secondRecord.id).not.toBe(firstRecord.id);
      const second = { record: secondRecord, batch: secondBatch, before: a1, after: a2 };
      const secondRoot = await analyze("fsd.create", rootFsd);
      confirmedChanges(secondRoot, E2_PRD_REQUIREMENT, [root.responsibility], [second]);
      const secondRootChange = { ...second, before: rootBefore, after: rootAfter };
      expectReady(secondRoot, [root.root, root.responsibility]);
      confirmedChanges(secondRoot, E2_PRD_ROOT, [root.root, root.responsibility], [secondRootChange]);
      expect(secondRoot.evolution.upstream_changes?.map(({ source_id }) => source_id).sort())
        .toEqual([E2_PRD_ROOT, E2_PRD_REQUIREMENT].sort());
      const protectedBefore = treeSnapshot(fixture.root);
      await expect(apply("fsd.create", rootFsd, firstRoot, [])).rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE" });
      expect(treeSnapshot(fixture.root)).toEqual(protectedBefore);
      const secondParentEdits = await append(secondRoot, {
        [root.root]: "A2 模块明确跨模块导出失败边界。", [root.responsibility]: "A2 模块恢复责任。",
      });
      const acceptedParent = secondParentEdits.find(({ id }) => id === root.responsibility)!;
      const secondParentBatch = await assertWrite("fsd.create", rootFsd, secondRoot, secondParentEdits);
      const secondChild = await analyze("fsd.decompose", childFsd);
      confirmedChanges(secondChild, E2_PRD_REQUIREMENT, childTargets, [birth, first, second], secondParentBatch);
      confirmedChanges(secondChild, E2_PRD_ROOT, childTargets, [secondRootChange], secondParentBatch);
      expectReady(secondChild, childTargets);
      expect(secondChild.evolution.upstream_changes?.filter(({ source_id }) => ![E2_PRD_ROOT, E2_PRD_REQUIREMENT].includes(source_id))).toEqual([
        expect.objectContaining({ source_id: root.responsibility, batch_id: secondParentBatch, target_ids: childTargets,
          before: firstParentEdits[0]!.content, after: acceptedParent.content,
          reasons: expect.arrayContaining([expect.any(String)]) }),
      ]);
      const leafEdits = await append(secondChild, {
        [leaf.root]: "A2 叶模块失败边界。", [leaf.responsibility]: "A2 叶模块恢复路径。",
      });
      const leafBatch = await assertWrite("fsd.decompose", childFsd, secondChild, leafEdits);
      const review = await e2ReviewContext(fixture);
      expect(review.context.targets.map(({ target_chunk }) => target_chunk).sort())
        .toEqual([root.responsibility, leaf.responsibility].sort());
      const fsd = await confirm("fsd", leafBatch, { review: e4BirthReview(review.context) });
      expect(fsd.result.interface_review?.state).toBe("valid");
      expect(fsd.result.confirmed_batches).toContain(secondParentBatch);

      const implementationScope = { id: implementation.root, file: implementation.file, parent: leaf.responsibility };
      const implementationDiscussion = await analyze("tdd.create", implementationScope);
      expect(implementationDiscussion.evolution.scope).toEqual({ root_id: implementation.root, file: implementation.file, layer: "tdd" });
      const acceptedFsd = leafEdits.find(({ id }) => id === leaf.responsibility);
      if (acceptedFsd === undefined) throw new Error("Missing applied leaf FSD responsibility");
      const implementationTargets = [implementation.root, implementation.test];
      const fsdSources = [
        { source: root.responsibility, record: fsd.record, batch: secondParentBatch,
          before: initialChunk(root.responsibility), after: acceptedParent.content },
        { source: leaf.responsibility, record: fsd.record, batch: leafBatch,
          before: initialChunk(leaf.responsibility), after: acceptedFsd.content },
      ];
      expectReady(implementationDiscussion, implementationTargets);
      for (const { source, ...change } of fsdSources) {
        confirmedChanges(implementationDiscussion, source, implementationTargets, [change]);
      }
      expect(implementationDiscussion.evolution.upstream_changes?.map(({ source_id }) => source_id).sort())
        .toEqual(fsdSources.map(({ source }) => source).sort());
      expect(implementationDiscussion.evolution.bindings.artifacts).toContainEqual({
        tdd_root: implementation.root, target_file: implementation.target,
      });
      const implementationEdits = await append(implementationDiscussion, { [implementation.root]: "A2 实现的文件级恢复约束。" });
      const beforeImplementation = (await v028Current(fixture)).semantic.revision;
      const implementationBatch = await assertWrite("tdd.create", implementationScope, implementationDiscussion, implementationEdits);
      const afterImplementation = await v028Current(fixture);
      const remainingImplementation = await analyze("tdd.create", implementationScope);
      expectReady(remainingImplementation, [implementation.test]);
      for (const { source, ...change } of fsdSources) {
        confirmedChanges(remainingImplementation, source, [implementation.test], [change]);
      }
      expect(remainingImplementation.evolution.upstream_changes?.map(({ source_id }) => source_id).sort())
        .toEqual(fsdSources.map(({ source }) => source).sort());
      expect(await apply("tdd.create", implementationScope, remainingImplementation, [])).toMatchObject({
        mode: "written", file: implementation.file, chunks: [], evolution: { decisions: [] },
      });
      const acceptedImplementation = await v028Current(fixture);
      expect(acceptedImplementation.semantic).toEqual(afterImplementation.semantic);
      expect(acceptedImplementation.history).toEqual(afterImplementation.history);
      const artifactTargets = async (snapshot: Specs.Snapshot, mutationId: string) =>
        e2Data(await planArtifactReuses({ snapshot, mutationId, recordedAt: "2026-11-24T00:00:00.000Z" }), mutationId).targets;
      const plannedBeforeTestEdit = await artifactTargets(acceptedImplementation.semantic, "birth-before-module-test-edit");
      const implementationPlan = plannedBeforeTestEdit?.find(({ target }) => target === implementation.target);
      expect(implementationPlan).toMatchObject({
        tdd: implementation.file, owner: implementation.root, target: implementation.target, state: "generate",
        analysisSource: expect.objectContaining({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) }),
      });
      expect(plannedBeforeTestEdit?.find(({ target }) => target === moduleTest.target)).toMatchObject({
        tdd: moduleTest.file, owner: moduleTest.root, target: moduleTest.target, state: "blocked",
        issue: { code: "GENERATION_INVALID", file: moduleTest.file },
      });

      const moduleTestScope = { id: moduleTest.root, file: moduleTest.file, parent: leaf.test };
      const moduleDiscussion = await analyze("tdd.create", moduleTestScope);
      expect(moduleDiscussion.evolution.scope).toEqual({ root_id: moduleTest.root, file: moduleTest.file, layer: "tdd" });
      expect(moduleDiscussion.evolution.sources).toContainEqual(expect.objectContaining({
        id: leaf.test, file: leaf.file, view: "current", content: initialChunk(leaf.test),
      }));
      const moduleTargets = [moduleTest.root, moduleTest.test];
      expectReady(moduleDiscussion, moduleTargets);
      for (const { source, ...change } of fsdSources) {
        confirmedChanges(moduleDiscussion, source, moduleTargets, [change]);
      }
      expect(moduleDiscussion.evolution.upstream_changes?.map(({ source_id }) => source_id).sort())
        .toEqual([...fsdSources.map(({ source }) => source), implementation.root].sort());
      expect(moduleDiscussion.evolution.upstream_changes?.filter(({ batch_id }) => batch_id === implementationBatch))
        .toEqual([{
          source_id: implementation.root, batch_id: implementationBatch, target_ids: [moduleTest.root],
          source_revision: beforeImplementation, revision: afterImplementation.semantic.revision,
          before: initialChunk(implementation.root), after: implementationEdits[0]!.content,
          reasons: ["The test design covers this changed TDD source."],
        }]);
      const modulePending = moduleDiscussion.evolution.pending.filter(({ file }) => file === moduleTest.file)
        .flatMap(({ targets }) => targets ?? []);
      expect(modulePending.flatMap(({ id, sources }) => sources.filter(({ confirmation_id }) => confirmation_id === null)
        .map((source) => ({ target: id, ...source })))).toEqual([{
        target: moduleTest.root, source_id: implementation.root, confirmation_id: null, batch_id: implementationBatch,
      }]);
      expect(moduleDiscussion.evolution.bindings.artifacts).toContainEqual({
        tdd_root: moduleTest.root, target_file: moduleTest.target,
      });
      const moduleEdits = await append(moduleDiscussion, { [moduleTest.root]: "A2 独立模块测试判据。" });
      const moduleBodies = moduleDiscussion.evolution.sources.filter(({ file, view, projection }) =>
        file === moduleTest.file && view === "current" && projection === "document");
      const testSources = moduleBodies.flatMap(({ covered_chunks }) => covered_chunks).filter(({ id }) => id === moduleTest.test);
      expect(testSources).toHaveLength(1);
      moduleEdits.push({ id: moduleTest.test, action: "modify", before_hash: testSources[0]!.hash,
        content: initialChunk(moduleTest.test) + "\nA2 模块独立验收恢复行为。\n", reason: "承接实现的恢复行为并核对模块 TEST" });
      await assertWrite("tdd.create", moduleTestScope, moduleDiscussion, moduleEdits);
      const current = await v028Current(fixture);
      expect(current.semantic.graphSchema).toBeUndefined();
      expect(current.semantic.artifacts.filter(({ tdd }) =>
        typeof tdd === "string" && tdd.length > 0 && [implementation.file, moduleTest.file].includes(tdd)))
        .toEqual(expect.arrayContaining([implementation, moduleTest].map((plan) => ({
          owner: plan.root, tdd: plan.file, target: plan.target,
        }))));
      expect(current.semantic.testCoverage).toContainEqual({
        test: leaf.test, kind: "module", subjects: [leaf.responsibility], childTests: [], unitTargets: [implementation.test],
        testTdds: [moduleTest.file], requiredRuns: [{ id: "birth_module_1_1_0", testTdd: moduleTest.file, scenario: moduleTest.test }],
      });
      expect(current.semantic.testCoverage).toContainEqual({
        test: implementation.test, kind: "unit", subjects: [implementation.root], childTests: [], unitTargets: [],
        testTdds: [moduleTest.file], requiredRuns: [{ id: "birth_unit_engine", testTdd: moduleTest.file, scenario: null }],
      });
      expect((await c21Impacts(fixture)).filter((issue) => issue.file?.startsWith("fsd/"))).toEqual([]);
      await e4AcceptUnchangedFiles(fixture, plans.filter(({ file }) => file !== implementation.file && file !== moduleTest.file));
      expect(await c21Impacts(fixture)).toEqual([]);
      const plannedAfterTestEdit = await artifactTargets(current.semantic, "birth-after-module-test-edit");
      expect(plannedAfterTestEdit?.find(({ target }) => target === implementation.target)).toEqual(implementationPlan);
      expect(plannedAfterTestEdit?.find(({ target }) => target === moduleTest.target)).toMatchObject({
        tdd: moduleTest.file, owner: moduleTest.root, target: moduleTest.target, state: "generate",
      });
      expect(await run("tdd.confirm")).toMatchObject({ phase: "tdd-confirm" });
    });
  });
});

// C21 repairs use actual layer operations and fault only their temporary stores.
async function c21DecideFile(input: {
  fixture: E2Fixture;
  layer: Protocol.Layer;
  scope: SpecScope;
  append?: Readonly<Record<string, string>>;
  includeArtifactPaths?: Protocol.ProjectPath[];
}): Promise<E2ReviewApply> {
  const { fixture } = input;
  const discussion = e2Data(await reviewLayer({
    project: fixture.project, layer: input.layer, request: fixture.request, scope: input.scope,
    ...(input.includeArtifactPaths === undefined ? {} : { includeArtifactPaths: input.includeArtifactPaths }),
  }), "C21 review existing file");
  const snapshot = e2Data(await readMutationSnapshot({
    project: fixture.project, version: { kind: "version", id: fixture.version },
  }), "C21 current decision sources");
  const modifications: Record<string, string> = {};
  for (const [id, suffix] of Object.entries(input.append ?? {})) {
    const chunk = snapshot.semantic.chunks.find((candidate) => candidate.id === id);
    if (chunk === undefined) throw new Error(`C21 modification has no real source: ${id}`);
    modifications[id] = `${chunk.content}\n${suffix}\n`;
  }
  const applyInput: ApplyLayerDecisionInput = {
    project: fixture.project, layer: input.layer, request: fixture.request,
    contextToken: discussion.contextToken,
    ...(input.includeArtifactPaths === undefined ? {} : { includeArtifactPaths: input.includeArtifactPaths }),
    changes: { decisions: e2SparseDecisions({ discussion, snapshot: snapshot.semantic, modifications }),
      graph: e2EmptyGraphDelta() },
  };
  return { discussion, input: applyInput,
    applied: e2Data(await applyLayerDecision(applyInput), "C21 complete current file decision") };
}

async function confirmChangedRequirement(fixture: E2Fixture, note: string, graph = e2EmptyGraphDelta()): Promise<void> {
  e2Data(await reopenLayer({ project: fixture.project, layer: "prd" }), "reopen the requirement before a new design decision");
  const current = await v028Current(fixture);
  await e2ReviewAndApply({ fixture, layer: "prd", scope: { kind: "prd", file: E2_PRD_FILE }, changes: (discussion) => ({
    ...e2PrdModifyChanges(discussion, current.semantic, note), graph,
  }) });
  expect(e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm the new requirement source").phase)
    .toBe("prd-confirm");
}

const C21_CHILD_IDS = [E2_CHILD_FSD_ROOT, E2_CHILD_RESPONSIBILITY, E2_CHILD_TEST].sort();
const C21_ROOT_SCOPE: SpecScope = { kind: "fsd", file: E2_FSD_FILE, parent: E2_PRD_ROOT };
const C21_CHILD_SCOPE: SpecScope = { kind: "decompose", file: E2_CHILD_FSD_FILE,
  parent: E2_FSD_RESPONSIBILITY, childRoot: E2_CHILD_FSD_ROOT };

async function c21Impacts(fixture: E2Fixture): Promise<Protocol.Issue[]> {
  return e2Data(await readPendingLayerImpacts({ project: fixture.project, version: fixture.version }),
    "C21 read canonical unresolved impacts");
}

async function e25Working(fixture: E2Fixture): Promise<LayerWorkingState> {
  const capture = e2Data(await readLayerWorkingState({ project: fixture.project, version: fixture.version }),
    "read persisted current layer facts");
  if (capture === null) throw new Error("A normally opened version must use current layer storage");
  expect(capture.state).toEqual(e2ReadLedger(fixture));
  return capture.state;
}

function e25ExpectDiscussionSource(discussion: Discussion, view: "before" | "current", snapshot: Specs.Snapshot,
  id: Protocol.ChunkId): void {
  const chunk = snapshot.chunks.find((entry) => entry.id === id);
  const document = snapshot.documents.find((entry) => entry.file === chunk?.file);
  if (chunk === undefined || document === undefined) throw new Error(`Missing actual expected source ${id}`);
  const items = discussion.input.items.filter((item) => item.view === view && e2ItemCovers(item, id));
  expect(items.length, `${view} must include the complete source for ${id}`).toBeGreaterThan(0);
  expect(items.some((item) => item.projection === "document" ? item.content === document.content
    : item.projection === "full" && item.content === chunk.content), `${view} source bytes for ${id}`).toBe(true);
}

describe("unit_model_manager | current pending and accepted sources", () => {
  it("delivers two unconsumed confirmations of the same requirement in confirmed order", { timeout: 60_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    const before = e2PrdRequirementContent();
    const intermediate = e2PrdRequirementContent("已确认的第一次修改");
    const latest = e2PrdRequirementContent("已确认的第二次修改");
    for (const content of [intermediate, latest]) {
      e2Data(await reopenLayer({ project: fixture.project, layer: "prd" }), "reopen the current PRD");
      const current = await v028Current(fixture);
      await e2ReviewAndApply({ fixture, layer: "prd", scope: { kind: "prd", file: E2_PRD_FILE }, changes: (discussion) => ({
        decisions: e2SparseDecisions({ discussion, snapshot: current.semantic, modifications: { [E2_PRD_REQUIREMENT]: content } }),
        graph: e2EmptyGraphDelta(),
      }) });
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm the selected requirement").phase).toBe("prd-confirm");
    }
    const bytes = treeSnapshot(fixture.root);
    const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_ROOT_SCOPE }), "review both confirmed changes before accepting the FSD file");
    const records = discussion.input.upstreamChanges.filter(({ source }) => source === E2_PRD_REQUIREMENT);
    expect(records.map((change) => ({ before: change.before?.content, after: change.after?.content, targets: change.targetChunks }))).toEqual([
      { before, after: intermediate, targets: [E2_FSD_RESPONSIBILITY] },
      { before: intermediate, after: latest, targets: [E2_FSD_RESPONSIBILITY] },
    ]);
    expect(new Set(records.map(({ confirmationId }) => confirmationId)).size).toBe(2);
    expect(records.every(({ confirmationId }) => confirmationId !== null)).toBe(true);
    expect(treeSnapshot(fixture.root)).toEqual(bytes);
    const accepted = e2Data(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
      contextToken: discussion.contextToken, changes: { decisions: [], graph: e2EmptyGraphDelta() } }), "accept both sources for the existing FSD design");
    expect(accepted.changed).toEqual([]);
    const again = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_ROOT_SCOPE }), "reread the FSD discussion after accepting both confirmations");
    expect(again.input.upstreamChanges.filter(({ source }) => source === E2_PRD_REQUIREMENT)).toEqual([]);
  });

  it("applies a bounded PRD edit, preserves shared module sources and settles only the module that accepts the impact", { timeout: 120_000 }, async () => {
    const fixture = await e2OpenFixture(), shared = `${E2_PRD_ROOT}:shared`;
    const prd = e2PrdChanges();
    prd.graph.nodes.set.push(e2Node(shared, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
    prd.decisions.push(e2AddDecision(shared, E2_PRD_FILE,
      e2PrdRequirementContent("共享模块仍承接的第二项真实需求").replaceAll(E2_PRD_REQUIREMENT, shared), E2_PRD_REQUIREMENT, "建立独立共享来源"));
    const scope = { kind: "prd" as const, file: E2_PRD_FILE };
    await e2ReviewAndApply({ fixture, layer: "prd", scope, changes: prd });
    e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm both PRD sources");
    const removedEdge: Specs.Edge = { src: E2_PRD_REQUIREMENT, dst: E2_FSD_RESPONSIBILITY, rel: "derives" };
    const retainedEdge: Specs.Edge = { src: shared, dst: E2_FSD_RESPONSIBILITY, rel: "derives" };
    const root = e2RootFsdChanges(); root.graph.add.push(retainedEdge);
    await e2ReviewAndApply({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE, changes: root });
    await e2ReviewAndApply({ fixture, layer: "fsd", scope: C21_CHILD_SCOPE, changes: e2ChildFsdChanges() });
    const initial = await v028Current(fixture);
    e2Data(await reopenLayer({ project: fixture.project, layer: "prd" }), "reopen PRD for a real shared relationship change");
    const review = async () => e2Data(await reviewLayer({ project: fixture.project, layer: "prd",
      request: fixture.request, scope }), "discuss both current PRD sources");
    const apply = (discussion: Discussion, changes: Specs.ChangeSet) => applyLayerDecision({ project: fixture.project, layer: "prd",
      request: fixture.request, contextToken: discussion.contextToken, changes });
    const first = await review();
    const narrowed = e2PrdRequirementContent("缩小导出范围并保留既有共享模块");
    const modification = e2SparseDecisions({ discussion: first, snapshot: initial.semantic,
      modifications: { [E2_PRD_REQUIREMENT]: narrowed } });
    const versionPath = (file: string) => e2ProjectPath(fixture, `project-docs/versions/${fixture.version}/${file}`);
    const prdPath = versionPath(E2_PRD_FILE);
    const untouched = new Map([E2_FSD_FILE, E2_CHILD_FSD_FILE].map((file) => [versionPath(file), fs.readFileSync(versionPath(file))]));
    const reads = vi.spyOn(fsDefault.promises, "readFile");
    try {
      expect(e2Data(await apply(first, { graph: e2EmptyGraphDelta(), decisions: modification }), "apply the single shared PRD change"))
        .toMatchObject({ changed: [E2_PRD_REQUIREMENT], retained: [] });
      const managed = new Set([prdPath, ...untouched.keys()]);
      const observed = reads.mock.calls.flatMap(([file]) => typeof file === "string" && managed.has(file) ? [file] : []);
      expect(new Set(observed)).toEqual(new Set([prdPath]));
    } finally {
      reads.mockRestore();
    }
    for (const [file, bytes] of untouched) expect(fs.readFileSync(file)).toEqual(bytes);
    const original = await v028Current(fixture);
    expect(original.semantic.chunks.find((chunk) => chunk.id === E2_PRD_REQUIREMENT)?.content).toBe(narrowed);
    expect(original.semantic.chunks.find((chunk) => chunk.id === shared)?.content)
      .toBe(initial.semantic.chunks.find((chunk) => chunk.id === shared)?.content);
    expect(original.semantic.edges).toEqual(initial.semantic.edges);
    expect((await c21Impacts(fixture)).filter((issue) => issue.file === E2_FSD_FILE || issue.file === E2_CHILD_FSD_FILE)).toEqual([]);
    const discussion = await review();
    const rejectGraph = e2EmptyGraphDelta();
    rejectGraph.nodes.remove.push(E2_PRD_REQUIREMENT);
    rejectGraph.remove.push(removedEdge);
    const stable = treeSnapshot(fixture.root);
    e2Failure(await apply(discussion, { graph: rejectGraph, decisions: [{ id: E2_PRD_REQUIREMENT, action: "delete",
      before: e2SourceRef(original.semantic, E2_PRD_REQUIREMENT), reason: "拒绝移除现行共享来源" }] }), "SPEC_INVALID");
    expect(treeSnapshot(fixture.root)).toEqual(stable);

    const graph = e2EmptyGraphDelta(); graph.remove.push(removedEdge);
    expect(e2Data(await apply(discussion, { graph, decisions: [] }), "remove one relation with a surviving owner").retained).toEqual([]);
    const after = await v028Current(fixture);
    expect(after.semantic.documents).toEqual(original.semantic.documents);
    expect(after.semantic.edges).toContainEqual(retainedEdge);
    expect(after.semantic.edges).toEqual(original.semantic.edges.filter((edge) =>
      edge.src !== removedEdge.src || edge.dst !== removedEdge.dst || edge.rel !== removedEdge.rel));
    expect(after.semantic.continuation?.origins ?? []).toEqual([]);
    expect(after.history?.batches.at(-1)?.changes).toEqual({ graph, decisions: [] });
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm relation-only PRD change").phase)
      .toBe("prd-confirm");
    const child = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_CHILD_SCOPE }), "read last accepted and current shared sources");
    expect(child.input.request).toBe(fixture.request);
    e25ExpectDiscussionSource(child, "before", initial.semantic, E2_PRD_REQUIREMENT);
    e25ExpectDiscussionSource(child, "current", after.semantic, shared);
    expect(child.input.beforeRelations).toContainEqual(removedEdge);
    expect(child.input.relations).toContainEqual(retainedEdge);
    expect(child.input.relations).not.toContainEqual(removedEdge);
    const beforeRootAcceptance = await e25Working(fixture);
    const confirmation = beforeRootAcceptance.confirmations?.find(({ layer, afterRevision, invalidated }) =>
      layer === "prd" && afterRevision === after.semantic.revision && !invalidated);
    if (confirmation === undefined) throw new Error("The relation-only decision has no active PRD confirmation");
    const confirmationId = confirmation.id;
    const rootDiscussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_ROOT_SCOPE }), "select the responsibility affected by the confirmed relation change");
    const removalSource = { confirmation_id: confirmationId, source_id: E2_PRD_REQUIREMENT };
    expect(rootDiscussion.input.targetStates).toContainEqual(expect.objectContaining({
      id: E2_FSD_RESPONSIBILITY, state: "ready",
      sources: expect.arrayContaining([expect.objectContaining(removalSource)]),
    }));
    expect((child.input.targetStates ?? []).flatMap(({ sources }) => sources))
      .not.toContainEqual(expect.objectContaining(removalSource));
    expect(child.input.upstreamChanges).not.toContainEqual(expect.objectContaining({ confirmationId, source: E2_PRD_REQUIREMENT }));
    const acceptedRoot = await c21DecideFile({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE });
    expect(acceptedRoot.applied).toMatchObject({ changed: [], retained: [] });
    const afterRootAcceptance = await e25Working(fixture);
    expect(afterRootAcceptance.acceptedFiles.filter(({ file }) => file !== E2_FSD_FILE))
      .toEqual(beforeRootAcceptance.acceptedFiles.filter(({ file }) => file !== E2_FSD_FILE));
    const childDiscussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_CHILD_SCOPE }), "read the child's source after accepting the parent responsibility");
    expect(childDiscussion.input.targetStates).toContainEqual(expect.objectContaining({ file: E2_CHILD_FSD_FILE,
      id: E2_CHILD_FSD_ROOT, state: "ready", sources: expect.arrayContaining([expect.objectContaining(removalSource)]) }));
    expect(childDiscussion.input.upstreamChanges).toContainEqual(expect.objectContaining({ confirmationId,
      source: E2_PRD_REQUIREMENT, beforeRelations: expect.arrayContaining([removedEdge]),
      targetChunks: expect.arrayContaining([E2_CHILD_FSD_ROOT]) }));
    const childPending = await c21Impacts(fixture);
    const acceptedChild = await c21DecideFile({ fixture, layer: "fsd", scope: C21_CHILD_SCOPE });
    expect(acceptedChild.applied).toMatchObject({ changed: [], retained: [] });
    expect(await c21Impacts(fixture)).toEqual(childPending.filter((issue) => issue.file !== E2_CHILD_FSD_FILE));
    const afterChildAcceptance = await e25Working(fixture);
    expect(afterChildAcceptance.acceptedFiles.filter(({ file }) => file !== E2_CHILD_FSD_FILE))
      .toEqual(afterRootAcceptance.acceptedFiles.filter(({ file }) => file !== E2_CHILD_FSD_FILE));
    expect(afterChildAcceptance.acceptedFiles.find(({ file }) => file === E2_CHILD_FSD_FILE)?.confirmationSources)
      .toContainEqual(expect.objectContaining({ confirmationId, source: E2_PRD_REQUIREMENT, target: E2_CHILD_FSD_ROOT }));
    const inherited = await v028Current(fixture);
    expect(inherited.semantic.documents).toEqual(after.semantic.documents);
    expect(inherited.semantic.edges).toEqual(after.semantic.edges);
    expect(inherited.history?.batches).toEqual(after.history?.batches);
  });

  it("keeps a same-ID migrated PRD source immutable while later current decisions consume its accepted design", { timeout: 120_000 }, async () => {
    const fixture = await e2LegacyMigrationFixture();
    const file = `prd/${E2_LEGACY_PRD_ROOT}.md`, requirement = `${E2_LEGACY_PRD_ROOT}:workflow`;
    const sourceIds = [E2_LEGACY_PRD_ROOT, E2_LEGACY_REQ_A, E2_LEGACY_REQ_B];
    const original = structuredClone(fixture.openedMigration.semantic.migration!);
    const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "prd", request: fixture.request,
      scope: { kind: "prd", file }, includeChunks: sourceIds }), "complete same-ID original PRD discussion");
    const graph = e2EmptyGraphDelta();
    graph.nodes.set.push(e2Node(E2_LEGACY_PRD_ROOT, file, "prd", null, "root"),
      e2Node(requirement, file, "prd", E2_LEGACY_PRD_ROOT, "responsibility"));
    const changes: Specs.ChangeSet = { graph, decisions: [
      e2AddDecision(E2_LEGACY_PRD_ROOT, file,
        e2PrdRootContent("保留原根身份并形成完整当前设计").replaceAll(E2_PRD_ROOT, E2_LEGACY_PRD_ROOT),
        null, "先建立实际不存在的同ID当前根，旧迁移来源仍须独立处置"),
      e2AddDecision(requirement, file, e2PrdRequirementContent("同ID迁移承接两项旧需求").replaceAll(E2_PRD_REQUIREMENT, requirement),
        E2_LEGACY_PRD_ROOT, "明确归并两项旧需求"),
    ], migration: { protocol: "spec-migration/1", artifacts: [], auxiliary_files: [], chunks: [
      e2MigrationDisposition(discussion, E2_LEGACY_REQ_A, [requirement]),
      e2MigrationDisposition(discussion, E2_LEGACY_REQ_B, [requirement]),
    ] } };
    expect(discussion.input.items.filter((item) => item.view === "current" && item.source.file === file)).toEqual([]);
    for (const id of sourceIds) expect(discussion.input.items.some((item) =>
      item.view === "before" && e2ItemCovers(item, id))).toBe(true);
    e2Data(await applyLayerDecision({ project: fixture.project, layer: "prd", request: fixture.request,
      contextToken: discussion.contextToken, includeChunks: sourceIds, changes }), "real same-ID active PRD birth");
    const born = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "same-ID active birth leaves immutable root source pending");
    expect(born.semantic.migration?.sourceChunks).toEqual(original.sourceChunks);
    expect(born.semantic.migration?.sourceDocuments).toEqual(original.sourceDocuments);
    expect(born.semantic.chunks.filter((chunk) => chunk.id === E2_LEGACY_PRD_ROOT)).toHaveLength(1);
    expect(born.history!.batches.at(-1)!.changes.decisions.find((decision) => decision.id === E2_LEGACY_PRD_ROOT)?.action).toBe("add");
    expect(born.semantic.migration?.dispositions.chunks.some((entry) => entry.source_id === E2_LEGACY_PRD_ROOT)).toBe(false);
    const birthState = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }),
      "migration source completeness after real same-ID birth");
    expect(birthState.migration?.pendingSourceIds).toContain(E2_LEGACY_PRD_ROOT);
    for (const id of [E2_LEGACY_REQ_A, E2_LEGACY_REQ_B]) expect(birthState.migration?.pendingSourceIds).not.toContain(id);

    const replacement = e2Data(await reviewLayer({ project: fixture.project, layer: "prd", request: fixture.request,
      scope: { kind: "prd", file }, includeChunks: [E2_LEGACY_PRD_ROOT] }), "discuss exact old root after its active replacement exists");
    expect(replacement.input.requiredDecisions).toEqual([E2_LEGACY_PRD_ROOT, requirement].sort());
    e25ExpectDiscussionSource(replacement, "current", born.semantic, E2_LEGACY_PRD_ROOT);
    const originalDocument = original.sourceDocuments.find((document) => document.file === file)!;
    expect(replacement.input.items.some((item) => item.view === "before" && item.projection === "document"
      && e2ItemCovers(item, E2_LEGACY_PRD_ROOT) && item.content === originalDocument.content)).toBe(true);
    const settled = e2Data(await applyLayerDecision({ project: fixture.project, layer: "prd", request: fixture.request,
      contextToken: replacement.contextToken, includeChunks: [E2_LEGACY_PRD_ROOT], changes: {
        graph: e2EmptyGraphDelta(), decisions: [], migration: { protocol: "spec-migration/1", artifacts: [], auxiliary_files: [], chunks: [
          e2MigrationDisposition(replacement, E2_LEGACY_PRD_ROOT, [E2_LEGACY_PRD_ROOT]),
        ] },
      } }), "settle the exact immutable source for the same-ID current root");
    expect(settled.retained).toEqual([]);
    const first = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "same-ID current and immutable original views");
    expect(first.semantic.documents).toEqual(born.semantic.documents);
    expect(first.semantic.migration?.dispositions.chunks).toEqual(expect.arrayContaining(sourceIds.map((id) =>
      expect.objectContaining({ source_id: id, action: "replace", target_ids: [id === E2_LEGACY_PRD_ROOT ? E2_LEGACY_PRD_ROOT : requirement] }))));
    expect(e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }),
      "same-ID migration root explicitly settled").migration?.pendingSourceIds).not.toContain(E2_LEGACY_PRD_ROOT);
    expect(first.semantic.migration?.sourceChunks).toEqual(original.sourceChunks);
    expect(first.semantic.migration?.sourceDocuments).toEqual(original.sourceDocuments);
    expect(first.semantic.chunks.filter((chunk) => chunk.id === E2_LEGACY_PRD_ROOT)).toHaveLength(1);
    expect(first.semantic.chunks.find((chunk) => chunk.id === E2_LEGACY_PRD_ROOT)?.content)
      .not.toBe(original.sourceChunks.find((chunk) => chunk.id === E2_LEGACY_PRD_ROOT)?.content);
    const next = e2Data(await reviewLayer({ project: fixture.project, layer: "prd", request: fixture.request,
      scope: { kind: "prd", file } }), "ordinary iteration after same-ID migration");
    e25ExpectDiscussionSource(next, "before", first.semantic, E2_LEGACY_PRD_ROOT);
    const legacyFsdIds = [E2_LEGACY_FSD_ROOT, E2_LEGACY_FSD_A, E2_LEGACY_FSD_B].sort();
    const pendingFsds = async () => e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }),
      "read unrelated old FSD disposition obligations").migration?.pendingSourceIds.filter((id) => legacyFsdIds.includes(id)).sort();
    expect(await pendingFsds()).toEqual(legacyFsdIds);
    const unrelatedPending = (await c21Impacts(fixture)).filter((issue) => legacyFsdIds.includes(issue.chunk!));
    e2Data(await applyLayerDecision({ project: fixture.project, layer: "prd", request: fixture.request, contextToken: next.contextToken,
      changes: { graph: e2EmptyGraphDelta(), decisions: e2SparseDecisions({ discussion: next, snapshot: first.semantic,
        modifications: { [requirement]: e2PrdRequirementContent("下一轮完整需求").replaceAll(E2_PRD_REQUIREMENT, requirement) } }) } }),
    "ordinary complete current same-ID iteration");
    const after = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "read same-ID iteration result");
    expect(after.semantic.migration?.sourceChunks).toEqual(original.sourceChunks);
    expect(after.semantic.migration?.sourceDocuments).toEqual(original.sourceDocuments);
    expect(after.semantic.chunks.find((chunk) => chunk.id === requirement)?.content).toContain("下一轮完整需求");
    expect(await pendingFsds()).toEqual(legacyFsdIds);
    expect(await c21Impacts(fixture)).toEqual(expect.arrayContaining(unrelatedPending));
    expect((await e25Working(fixture)).acceptedFiles.find((entry) => entry.file === file)?.batchId).toBe(after.history!.batches.at(-1)!.id);
    expect(unrelatedPending.map((issue) => issue.chunk)).toEqual(expect.arrayContaining([E2_LEGACY_FSD_A, E2_LEGACY_FSD_B]));
  });

  it("keeps delayed before across two upper edits, advances it only after a complete target decision and never replays historical proposals", { timeout: 120_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    const baseline = await e2ReadBase(fixture);
    expect(baseline.chunks).toEqual([]);
    const initial = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "accepted original recursive source");
    const opened = await e25Working(fixture);
    const childSource = opened.acceptedFiles.find((entry) => entry.file === E2_CHILD_FSD_FILE)!;
    expect(childSource).toBeDefined();
    const fixedBase = opened.base;
    const propose = vi.spyOn(specProposals, "proposeSpecChange");
    const impact = vi.spyOn(specQueries, "queryImpact");
    const expectReadFacts = async (priorChildImpacts: readonly Protocol.Issue[]) => {
      propose.mockClear(); impact.mockClear();
      const state = await e25Working(fixture);
      const pending = await c21Impacts(fixture);
      expect(pending.filter(({ file }) => file === E2_CHILD_FSD_FILE).map(({ chunk }) => chunk).sort())
        .toEqual([E2_CHILD_FSD_ROOT, E2_CHILD_RESPONSIBILITY].sort());
      const persisted = state.pending.filter(({ code, file }) => code === "IMPACT_PENDING" && file === E2_CHILD_FSD_FILE);
      expect(persisted.map(({ chunk }) => chunk).sort()).toEqual(priorChildImpacts.map(({ chunk }) => chunk).sort());
      const lifecycle = e2Data(await readLayerLifecycleView({ project: fixture.project, version: fixture.version }), "reread current lifecycle");
      expect(lifecycle.pending).toEqual(pending);
      const confirmation = state.confirmations?.filter(({ layer, invalidated }) => layer === "prd" && !invalidated).at(-1);
      if (confirmation === undefined) throw new Error("The parent design has no active PRD source");
      expect(lifecycle.targetStates).toContainEqual(expect.objectContaining({ file: E2_CHILD_FSD_FILE, id: E2_CHILD_FSD_ROOT,
        state: "ready", sources: expect.arrayContaining([expect.objectContaining({ source_id: E2_PRD_REQUIREMENT,
          confirmation_id: confirmation.id, reasons: expect.arrayContaining([expect.objectContaining({
            from: E2_FSD_RESPONSIBILITY, to: E2_CHILD_FSD_ROOT, relation: "decomposes",
          })]) })]) }));
      const identity = ({ code, file, chunk }: Protocol.Issue) => ({ code, file, chunk });
      expect(pending.map(identity)).toEqual(expect.arrayContaining(state.pending
        .filter(({ code }) => code === "IMPACT_PENDING").map(identity)));
      expect(state.pending.some((issue) => issue.code === "SPEC_PENDING")).toBe(true);
      const version = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "reread current version obligations");
      expect(version.pending).toEqual(expect.arrayContaining(state.pending));
      const command = e2Data(await readLayerCommandContext({ project: fixture.project }), "ordinary same-command values");
      expect(command.working?.state).toEqual(state);
      expect(command.current.semantic.revision).toBe(lifecycle.revision);
      expect(propose).not.toHaveBeenCalled(); expect(impact).not.toHaveBeenCalled();
      return state;
    };
    const modifyParent = async (note: string) => {
      await confirmChangedRequirement(fixture, note);
      const priorChildImpacts = (await c21Impacts(fixture)).filter(({ file }) => file === E2_CHILD_FSD_FILE);
      propose.mockClear(); impact.mockClear();
      const applied = await c21DecideFile({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE,
        append: { [E2_FSD_RESPONSIBILITY]: note } });
      expect(propose).toHaveBeenCalledTimes(1);
      expect(impact).not.toHaveBeenCalled();
      expect(propose.mock.calls[0]![0].changes).toEqual(applied.input.changes);
      const snapshot = e2Data(await readMutationSnapshot({ project: fixture.project,
        version: { kind: "version", id: fixture.version } }), "current exact upper design");
      return { snapshot, priorChildImpacts };
    };
    try {
      const first = await modifyParent("第一轮上游变化 A，子模块尚未承接。");
      expect((await expectReadFacts(first.priorChildImpacts)).acceptedFiles.find((entry) => entry.file === E2_CHILD_FSD_FILE)).toEqual(childSource);
      const { snapshot: second, priorChildImpacts } = await modifyParent("第二轮上游变化 B，必须保留原 before。");
      expect(priorChildImpacts.map(({ chunk }) => chunk).sort()).toEqual([E2_CHILD_FSD_ROOT, E2_CHILD_RESPONSIBILITY].sort());
      expect((await expectReadFacts(priorChildImpacts)).acceptedFiles.find((entry) => entry.file === E2_CHILD_FSD_FILE)).toEqual(childSource);
      const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
        scope: C21_CHILD_SCOPE }), "delayed complete child discussion after two changes");
      e25ExpectDiscussionSource(discussion, "before", initial.semantic, E2_FSD_RESPONSIBILITY);
      e25ExpectDiscussionSource(discussion, "current", second.semantic, E2_FSD_RESPONSIBILITY);
      propose.mockClear(); impact.mockClear();
      e2Data(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
        contextToken: discussion.contextToken, changes: { graph: e2EmptyGraphDelta(), decisions: [] } }), "accept latest upper design with an empty body difference");
      expect(propose).toHaveBeenCalledTimes(1);
      expect(impact).not.toHaveBeenCalled();
      expect((await v028Current(fixture)).history?.batches).toEqual(second.history?.batches);
      expect((await c21Impacts(fixture)).filter((issue) => C21_CHILD_IDS.includes(issue.chunk!))).toEqual([]);
      const consumed = await e25Working(fixture), accepted = consumed.acceptedFiles.find((entry) => entry.file === E2_CHILD_FSD_FILE)!;
      expect(accepted.source).not.toEqual(childSource.source);
      const source = e2Data(await readLayerSource({ project: fixture.project, version: fixture.version,
        source: accepted.source }), "read exact latest consumed source");
      const { revision, ...body } = source;
      expect(e2Data(hashSnapshot(body), "hash accepted related closure")).toBe(revision);
      expect(source.documents.find((entry) => entry.file === E2_FSD_FILE)).toEqual(second.semantic.documents.find((entry) => entry.file === E2_FSD_FILE));
      expect(source.edges.every((edge) => source.chunks.some((chunk) => chunk.id === edge.src) &&
        source.chunks.some((chunk) => chunk.id === edge.dst))).toBe(true);
      expect(source.chunks.filter((chunk) => chunk.layer === "prd").map((chunk) => chunk.file)).toEqual([E2_PRD_FILE, E2_PRD_FILE]);
      const { snapshot: third, priorChildImpacts: priorToThird } = await modifyParent("第三轮上游变化 C，before 应推进到已承接 B。");
      await expectReadFacts(priorToThird);
      const next = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
        scope: C21_CHILD_SCOPE }), "review next update after consumption");
      e25ExpectDiscussionSource(next, "before", second.semantic, E2_FSD_RESPONSIBILITY);
      e25ExpectDiscussionSource(next, "current", third.semantic, E2_FSD_RESPONSIBILITY);
      e25ExpectDiscussionSource(next, "before", source, E2_CHILD_RESPONSIBILITY);
      expect(next.input.beforeRelations).toEqual(expect.arrayContaining(source.edges));
      expect(e2ReadLedger(fixture).base).toEqual(opened.base);
      expect((await e25Working(fixture)).base).toEqual(fixedBase);
    } finally { propose.mockRestore(); impact.mockRestore(); }
  });

  it("replaces resolved structural warnings with the actual current proposal report instead of preserving obsolete SPEC_PENDING", { timeout: 60_000 }, async () => {
    const fixture = await e2OpenFixture();
    await e2CreatePrdAndConfirm(fixture);
    const initial = await e25Working(fixture);
    const noRoot = initial.pending.filter((issue) => issue.code === "SPEC_PENDING" && issue.message.includes("no real root FSD design"));
    expect(noRoot.length).toBeGreaterThan(0);
    const applied = await e2ReviewAndApply({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE, changes: e2RootFsdChanges() });
    const current = await e25Working(fixture);
    const expected = applied.applied.pending.filter((issue) => issue.code === "SPEC_PENDING");
    const structural = current.pending.filter((issue) => issue.code === "SPEC_PENDING");
    expect(structural).toHaveLength(expected.length);
    expect(structural).toEqual(expect.arrayContaining(expected));
    for (const old of noRoot) expect(current.pending).not.toContainEqual(old);
    expect(expected.length).toBeGreaterThan(0);
    const state = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "real structural pending after root design");
    expect(state.pending).toEqual(expect.arrayContaining(expected));
    for (const old of noRoot) expect(state.pending).not.toContainEqual(old);
  });

  it.each(["missing", "damaged"] as const)("rejects a %s accepted source without falling back to opening base or rewriting current facts", { timeout: 60_000 }, async (fault) => {
    const { fixture } = await e2FsdReadyFixture();
    const state = await e25Working(fixture), accepted = state.acceptedFiles.find((entry) => entry.file === E2_CHILD_FSD_FILE)!;
    const file = e2ProjectPath(fixture, accepted.source.path), bytes = fs.readFileSync(file);
    if (fault === "missing") fs.unlinkSync(file); else fs.writeFileSync(file, "{\"damaged\":true}\n", "utf8");
    const failedState = treeSnapshot(fixture.root);
    try {
      e2Failure(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request, scope: C21_CHILD_SCOPE }),
        fault === "missing" ? "SOURCE_MISSING" : "SOURCE_INVALID");
      expect(treeSnapshot(fixture.root)).toEqual(failedState);
      expect(await e25Working(fixture)).toEqual(state);
    } finally { fs.writeFileSync(file, bytes); }
    const restored = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_CHILD_SCOPE }), "exact source restored after explicit test fault");
    expect(restored.input.complete).toBe(true);
  });
});

describe("c21_model_manager", () => {
  it("allows a genuine first PRD then rejects only-lost layer ledger in helper, review, apply and state without writes", { timeout: 30_000 }, async () => {
    const fixture = await e2OpenFixture();
    const ledgerPath = path.join(fixture.project.metaRoot, "spec-lifecycle", `${fixture.version}.json`);
    const start = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "C21 genuine first state");
    expect(start.history).toBeNull();
    expect(e2ReadLedger(fixture)).toMatchObject({ schema: "ait-layer-current/1", originalRequest: null });
    expect((await e2ReadBase(fixture)).chunks).toEqual([]);
    const firstBytes = treeSnapshot(fixture.root);
    expect(await c21Impacts(fixture)).toEqual([]);
    const firstDiscussion = e2Data(await reviewLayer({ project: fixture.project, layer: "prd",
      request: fixture.request, scope: { kind: "prd", file: E2_PRD_FILE } }), "C21 first PRD review");
    expect(treeSnapshot(fixture.root)).toEqual(firstBytes);
    const first = e2Data(await applyLayerDecision({ project: fixture.project, layer: "prd",
      request: fixture.request,
      contextToken: firstDiscussion.contextToken, changes: e2PrdChanges() }), "C21 first genuine PRD apply");
    const intact = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "C21 established history");
    expect(intact.history?.batches).toHaveLength(1);
    expect(intact.revision).toBe(first.revision);
    const intactLedger = fs.readFileSync(ledgerPath);
    expect(e2ReadLedger(fixture).originalRequest?.text).toBe(fixture.request);
    const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "prd",
      request: fixture.request, scope: { kind: "prd", file: E2_PRD_FILE } }), "C21 token before ledger loss");
    const changes = e2PrdModifyChanges(discussion, intact.semantic, "明确的后续决定");
    const metaPath = path.join(fixture.project.metaRoot, "versions", `${fixture.version}.yaml`);
    const metaBytes = fs.readFileSync(metaPath);
    expect(loadModel(metaPath, VersionMetaSchema).lifecycle?.mutationRevision).toBe(intact.revision);
    fs.unlinkSync(ledgerPath);
    const lost = treeSnapshot(fixture.root);
    const failures: Protocol.Result<unknown>[] = [
      await readPendingLayerImpacts({ project: fixture.project, version: fixture.version }),
      await reviewLayer({ project: fixture.project, layer: "prd", request: "未经 reopen 的不同诉求",
        scope: { kind: "prd", file: E2_PRD_FILE } }),
      await applyLayerDecision({ project: fixture.project, layer: "prd", request: fixture.request,
        contextToken: discussion.contextToken, changes }),
      await readVersionSnapshot({ project: fixture.project, version: fixture.version }),
    ];
    for (const result of failures) {
      const failure = e2Failure(result, "SOURCE_MISSING");
      expect(failure.details).toMatchObject({ effect: "none" });
      expect(failure.details?.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ file: `project-docs/.meta/spec-lifecycle/${fixture.version}.json` }),
      ]));
    }
    expect(treeSnapshot(fixture.root)).toEqual(lost);
    expect(fs.readFileSync(metaPath)).toEqual(metaBytes);
    expect(fs.existsSync(ledgerPath)).toBe(false);
    expect(e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "C21 history remains intact").history).toEqual(intact.history);
    // Restore exact fault-injected bytes; this is not fabricated passing state.
    fs.writeFileSync(ledgerPath, intactLedger);
    expect(e2ReadLedger(fixture).originalRequest?.text).toBe(fixture.request);
    expect(e2Data(await applyLayerDecision({ project: fixture.project, layer: "prd", request: fixture.request,
      contextToken: discussion.contextToken, changes }),
    "C21 continue from restored exact ledger").changed).toContain(E2_PRD_REQUIREMENT);
  });

  it.each(["invalid-json", "cross-version", "unreadable"] as const)(
    "propagates a real %s layer ledger failure without interpreting it as empty history",
    { timeout: 30_000 }, async (damage) => {
      const fixture = await e2OpenFixture();
      await e2CreatePrd(fixture);
      const ledgerPath = path.join(fixture.project.metaRoot, "spec-lifecycle", `${fixture.version}.json`);
      if (damage === "invalid-json") fs.writeFileSync(ledgerPath, "{\"schema\":", "utf8");
      else if (damage === "cross-version") {
        const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
        ledger.version = "v99.0";
        fs.writeFileSync(ledgerPath, JSON.stringify(ledger), "utf8");
      } else {
        fs.unlinkSync(ledgerPath);
        fs.mkdirSync(ledgerPath);
      }
      const before = damage === "unreadable" ? null : treeSnapshot(fixture.root);
      const code = damage === "unreadable" ? "READ_FAILED" : "SOURCE_INVALID";
      e2Failure(await readPendingLayerImpacts({ project: fixture.project, version: fixture.version }), code);
      e2Failure(await reviewLayer({ project: fixture.project, layer: "prd", request: fixture.request,
        scope: { kind: "prd", file: E2_PRD_FILE } }), code);
      e2Failure(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), code);
      if (before !== null) expect(treeSnapshot(fixture.root)).toEqual(before);
      else expect(fs.statSync(ledgerPath).isDirectory()).toBe(true);
    },
  );

  it("uses real batch chronology so an earlier empty child analysis and review leave the newer parent impact pending", { timeout: 30_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    await c21DecideFile({ fixture, layer: "fsd", scope: C21_CHILD_SCOPE });
    const parent = await c21DecideFile({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE,
      append: { [E2_FSD_RESPONSIBILITY]: "新的子模块责任约束。" } });
    expect(parent.applied.changed).toEqual([E2_FSD_RESPONSIBILITY]);
    const pending = await c21Impacts(fixture);
    expect(pending.filter((issue) => issue.file === E2_CHILD_FSD_FILE)).toEqual([
      expect.objectContaining({ code: "IMPACT_PENDING", chunk: E2_CHILD_FSD_ROOT }),
    ]);
    const reviewed = await e2ReviewContext(fixture);
    const submission = e2ReviewSubmission(reviewed.context);
    expect(e2Data(evaluateInterfaceReview({ context: reviewed.context, existing: [], submission }),
      "C21 actual D19 validation").status.state).toBe("valid");
    const beforeConfirm = treeSnapshot(fixture.root);
    const refused = e2Failure(await confirmLayer({ project: fixture.project, layer: "fsd", review: submission }), "SPEC_INVALID");
    expect(refused.details?.issues.filter((issue) => issue.code === "IMPACT_PENDING").map((issue) => issue.chunk).sort())
      .toEqual([E2_CHILD_FSD_ROOT]);
    expect(treeSnapshot(fixture.root)).toEqual(beforeConfirm);
    const state = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "C21 current state pending");
    expect(state.pending.filter((issue) => issue.code === "IMPACT_PENDING").map((issue) => issue.chunk).sort())
      .toEqual(pending.map((issue) => issue.chunk).sort());
    await c21DecideFile({ fixture, layer: "fsd", scope: C21_CHILD_SCOPE });
    expect((await c21Impacts(fixture)).filter((issue) => C21_CHILD_IDS.includes(issue.chunk!))).toEqual([]);
    await c21DecideFile({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE,
      append: { [E2_FSD_RESPONSIBILITY]: "又一次改变子模块前提。" } });
    expect((await c21Impacts(fixture)).filter((issue) => C21_CHILD_IDS.includes(issue.chunk!)).map((issue) => issue.chunk).sort())
      .toEqual([E2_CHILD_FSD_ROOT]);
    const history = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "C21 real history order").history!;
    const changed = history.batches.flatMap((batch) => batch.changes.decisions).filter((decision) =>
      decision.id === E2_FSD_RESPONSIBILITY).map((decision) => decision.action);
    expect(changed).toEqual(["add", "modify", "modify"]);
    expect(history.batches.flatMap((batch) => batch.changes.decisions).some((decision) => decision.action === "keep")).toBe(false);
  });

  it("keeps current FSD bytes and real pending on default reopen, invalidates review and reconfirms without another keep", { timeout: 30_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_ROOT_SCOPE }), "FSD discussion before confirmation and reopen");
    const source = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "complete FSD before confirmation and reopen");
    const reviewed = await e2ConfirmFsd(fixture);
    const originalPending = await c21Impacts(fixture), originalEpochs = { ...e2ReadLedger(fixture).epochs };
    const reviewBefore = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "active review before FSD reopen");
    const originalReviews = e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "original decoded review before FSD reopen");
    expect(reviewBefore.activeIds.length).toBeGreaterThan(0);
    const childPath = e2ProjectPath(fixture, `project-docs/versions/${fixture.version}/${E2_CHILD_FSD_FILE}`);
    const childBytes = fs.readFileSync(childPath);
    const reopened = e2Data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "reopen current FSD");
    expect(reopened.restoredFiles).toEqual([]);
    expect(reopened.invalidated.chunks).toEqual(expect.arrayContaining(C21_CHILD_IDS));
    expect(fs.readFileSync(childPath)).toEqual(childBytes);
    expect(e2ReadLedger(fixture).epochs.fsd).toBe(originalEpochs.fsd + 1);
    expect(e2ReadLedger(fixture).epochs.prd).toBe(originalEpochs.prd);
    expect(await c21Impacts(fixture)).toEqual(originalPending);
    const reviewAfter = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "review invalidated by FSD reopen");
    expect(reviewAfter.activeIds.filter((id) => reviewBefore.activeIds.includes(id))).toEqual([]);
    expect(reviewAfter.records).toEqual(reviewBefore.records);
    expect(reviewAfter.invalidations.length).toBeGreaterThan(reviewBefore.invalidations.length);
    expect(e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "ordinary read immediately after FSD reopen").records).toEqual([]);
    const beforeStaleInput = treeSnapshot(fixture.root);
    e2Failure(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
      contextToken: discussion.contextToken, changes: { graph: e2EmptyGraphDelta(),
        decisions: e2SparseDecisions({ discussion, snapshot: source.semantic }) } }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(fixture.root)).toEqual(beforeStaleInput);
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "fsd" }), "normally reconfirm unchanged FSD without another review")).toMatchObject({
      phase: "fsd-confirm", interfaceReview: { state: "valid" },
    });
    expect(e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "physical invalidation history after ordinary reconfirmation")).toEqual(reviewAfter);
    expect(e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "qualified original review after ordinary reconfirmation")).toEqual(originalReviews);
    expect(e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "unchanged FSD remains reviewed in the normal state read").interfaceReview?.state).toBe("valid");
    e2Data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "reopen unchanged FSD for an equivalent submitted review");
    const repeatedReopen = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "physical review ledger before equivalent resubmission");
    const equivalent = { ...reviewed.submission, mutationId: e2ChangeId("e2-equivalent-review") };
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "fsd", review: equivalent }), "reconfirm equivalent review without another payload").interfaceReview?.state).toBe("valid");
    expect(e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "equivalent submission preserves original payload and invalidations")).toEqual(repeatedReopen);
    expect(e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "equivalent resubmission still projects the original review")).toEqual(originalReviews);
    expect(fs.readFileSync(childPath)).toEqual(childBytes);
    expect(await c21Impacts(fixture)).toEqual(originalPending);
    await e2ExpectFsdUnchanged(fixture, source.semantic);
  });
});

// The birth regressions build every accepted state through the real layer owner.
interface E4BirthModule {
  key: string; root: string; file: string; responsibility: string; test: string;
}
interface E4BirthFixture extends E2Fixture {
  base: string; home: string; modules: E4BirthModule[]; acceptedFsd: Specs.MutationSnapshot; acceptedEpochs: Record<Protocol.Layer, number>;
}
interface E4BirthPlan {
  root: string; test: string; file: string; target: string;
  scope: Extract<SpecScope, { kind: "tdd" }>; changes: Specs.ChangeSet;
}

function e4BirthImage(fixture: E4BirthFixture) {
  return {
    project: treeSnapshot({ ...fixture.root, root: fixture.project.cwd }),
    home: treeSnapshot({ ...fixture.root, root: fixture.home }),
  };
}

function e4BirthReview(context: InterfaceReviewContext): InterfaceReviewSubmission {
  return {
    protocol: "interface-review/1",
    mutationId: e2ChangeId("e4-birth-review"),
    requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "recursive-birth-regression" },
    items: context.targets.map((target) => {
      const source = context.sources.find((entry) => entry.chunk_id === target.target_chunk);
      const api = source === undefined ? undefined : /export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];
      const line = source?.content.split("\n").findIndex((text) => text.includes("export function"));
      if (source === undefined || api === undefined || line === undefined || line < 0) throw new Error("Missing actual birth interface anchor");
      const anchor = { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
      return {
        targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
        checks: E2_CRITERIA.map((criterion) => ({ criterion, verdict: "supported" as const,
          rationale: "实际接口明确字符串输入、异步字符串结果、拒绝及顺序恢复边界。", anchors: [anchor] })),
        scenarios: target.required_scenario_kinds.map((kind, index) => ({
          id: `${kind}_${index}`, kind, api,
          inputJson: JSON.stringify(kind === "invalid_input" ? 42 : "request"),
          expectedResultJson: JSON.stringify(kind === "success" || kind === "compatibility" ? "accepted" : {
            settled: "rejected", error: { code: kind === "failure_recovery" ? "WRITE_FAILED"
              : kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR" },
          }),
          continuation: "await 完整结果；失败时按稳定错误停止或显式恢复同一请求。", basis: [anchor],
        })),
      };
    }),
  };
}

async function e4WithBirthFixture(depth: number, work: (fixture: E4BirthFixture) => Promise<void>): Promise<void> {
  if (e4BirthFixtureActive || e4BirthFixtureTimedOut) throw new Error("An earlier birth fixture is still active");
  e4BirthFixtureActive = true;
  const temp = fs.realpathSync(os.tmpdir());
  const base = fs.mkdtempSync(path.join(temp, "ait-new-model-birth-"));
  const home = path.join(base, "home"), cwd = path.join(base, "project 空格");
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  const template = path.join(home, "git-template"); fs.mkdirSync(template);
  const overrides: Record<string, string> = {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_TEMPLATE_DIR: template,
    GIT_AUTHOR_NAME: "birth fixture", GIT_AUTHOR_EMAIL: "birth@localhost",
    GIT_COMMITTER_NAME: "birth fixture", GIT_COMMITTER_EMAIL: "birth@localhost",
  };
  const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS",
    "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"];
  const previous = new Map([...Object.keys(overrides), ...cleared].map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides); for (const key of cleared) delete process.env[key];
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof import("node:os");
  const homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home); syncBuiltinESMExports();
  let completed = false;
  try {
    const docsRoot = path.join(cwd, "project-docs", "docs"), metaRoot = path.join(cwd, "project-docs", ".meta");
    fs.mkdirSync(docsRoot, { recursive: true }); fs.mkdirSync(metaRoot, { recursive: true });
    const project = { cwd, docsRoot, metaRoot };
    const root = { cwd, root: path.dirname(docsRoot), docs: docsRoot, meta: metaRoot };
    await e2InitializeGraph(project, "ait-specgraph/1");
    fs.writeFileSync(path.join(cwd, ".gitignore"), "project-docs/\n");
    fs.writeFileSync(path.join(cwd, "unrelated.bin"), Buffer.from([0, 255, 7, 13, 10]));
    e2InitRepository(root.root); e2CommitAll(root.root, "birth specification baseline");
    e2InitRepository(cwd); e2CommitAll(cwd, "birth host baseline");
    e2Data(await openVersion({ project, version: E2_VERSION, title: "recursive birth" }), "birth real openVersion");
    const fixture: E2Fixture = { root, project, version: E2_VERSION, request: E2_REQUEST };
    await e2CreatePrdAndConfirm(fixture);
    const modules: E4BirthModule[] = [];
    for (let index = 0; index < depth; index += 1) {
      const key = `level_${index}`;
      const id = index === 0 ? "[FSD]-birth_level_0" : modules[index - 1]!.responsibility.replace(":", "-");
      modules.push({ key, root: id, file: `fsd/${id}.md`, responsibility: `${id}:${index + 1 === depth ? "engine" : "child"}`, test: `${id}:TEST` });
    }
    for (const [index, module] of modules.entries()) {
      const graph = e2EmptyGraphDelta();
      graph.nodes.set.push(e2Node(module.root, module.file, "fsd", null, "root"),
        e2Node(module.responsibility, module.file, "fsd", module.root, "responsibility"),
        e2Node(module.test, module.file, "fsd", module.root, "test"));
      if (index === 0) graph.add.push({ src: E2_PRD_ROOT, dst: module.root, rel: "derives" },
        { src: E2_PRD_REQUIREMENT, dst: module.responsibility, rel: "derives" });
      else graph.add.push({ src: modules[index - 1]!.responsibility, dst: module.root, rel: "decomposes" });
      await e2ReviewAndApply({ fixture, layer: "fsd",
        scope: index === 0 ? { kind: "fsd", file: module.file, parent: E2_PRD_ROOT }
          : { kind: "decompose", file: module.file, childRoot: module.root, parent: modules[index - 1]!.responsibility },
        changes: { graph, decisions: [
          e2AddDecision(module.root, module.file, e2FsdChunk(module.root, "递归模块", "保留完整模块边界。"), null, "建立真实模块根"),
          e2AddDecision(module.responsibility, module.file, e2FsdChunk(module.responsibility, "职责", "字符串请求返回异步字符串；非法输入拒绝，恢复保持原请求。",
            `export function birth${index}(input: string): Promise<string>;`), module.root, "建立真实递归职责"),
          e2AddDecision(module.test, module.file, e2FsdChunk(module.test, "TEST", "验证本模块、子模块和文件的成功、失败及恢复。"), module.responsibility, "建立独立模块TEST"),
        ] },
      });
    }
    const review = await e2ReviewContext(fixture);
    expect(e2Data(await confirmLayer({ project, layer: "fsd", review: e4BirthReview(review.context) }), "birth real FSD confirm").phase).toBe("fsd-confirm");
    const acceptedFsd = e2Data(await readMutationSnapshot({ project, version: { kind: "version", id: fixture.version } }), "read confirmed FSD view");
    await work({ ...fixture, base, home, modules, acceptedFsd, acceptedEpochs: { ...e2ReadLedger(fixture).epochs } });
    completed = true;
  } catch (error) {
    console.error(JSON.stringify({ recursiveBirthFixture: base, retained: true, error: String(error) }));
    throw error;
  } finally {
    if (!e4BirthFixtureTimedOut) {
      homeSpy.mockRestore(); syncBuiltinESMExports();
      for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      e4BirthFixtureActive = false;
      if (completed) {
        const resolved = fs.realpathSync(base);
        if (path.dirname(resolved) !== temp || !path.basename(resolved).startsWith("ait-new-model-birth-")) throw new Error("Unsafe birth fixture cleanup");
        fs.rmSync(resolved, { recursive: true, force: true });
      }
    }
  }
}

async function e4BirthSnapshot(fixture: E4BirthFixture): Promise<Specs.MutationSnapshot> {
  return e2Data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: fixture.version } }), "birth current actual snapshot");
}

async function e4TestBirthPlan(fixture: E4BirthFixture, index: number, serial = 1): Promise<E4BirthPlan> {
  const module = fixture.modules[index]!, root = `[TDD]-birth_${module.key}_tests_${serial}`;
  const file = `tdd/${root}.md`, test = `${root}:TEST`, target = `tests/birth-${module.key}-${serial}.test.ts`;
  const current = await e4BirthSnapshot(fixture);
  const prior = current.semantic.testCoverage.find((entry) => entry.test === module.test);
  const coverage: Specs.TestCoverage = { test: module.test, kind: "module",
    subjects: prior?.subjects ?? [module.responsibility], testTdds: [...(prior?.testTdds ?? []), file],
    childTests: prior?.childTests ?? (fixture.modules[index + 1] === undefined ? [] : [fixture.modules[index + 1]!.test]),
    unitTargets: prior?.unitTargets ?? [], requiredRuns: [...(prior?.requiredRuns ?? []),
      ...Array.from({ length: index === 0 && serial === 1 ? 2 : 1 }, (_, run) => ({
        id: `birth_module_${index}_${serial}_${run}`, testTdd: file, scenario: test,
      }))],
  };
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(e2Node(root, file, "tdd", null, "root"), e2Node(test, file, "tdd", root, "test"));
  graph.add.push({ src: module.test, dst: root, rel: "details" });
  graph.artifactBindings.set.push({ tdd: file, owner: root, target });
  graph.testCoverage.set.push(coverage, { test, kind: "unit", subjects: [root], testTdds: [file], childTests: [], unitTargets: [],
    requiredRuns: [{ id: `birth_quality_${index}_${serial}`, testTdd: file, scenario: null }] });
  return { root, test, file, target, scope: { kind: "tdd", file, parent: module.test }, changes: { graph, decisions: [
    e2AddDecision(root, file, e2TddChunk(root, "独立模块测试设计", `target_file: ${target}\n实际组合成功、失败与恢复。`), null, "细化已确认模块TEST"),
    e2AddDecision(test, file, e2TddChunk(test, "测试文件质量", "独立运行且验证完整非空收集与清理。"), root, "建立真实测试质量判据"),
  ] } };
}

async function e4ImplementationBirthPlan(fixture: E4BirthFixture): Promise<E4BirthPlan> {
  const module = fixture.modules.at(-1)!, root = "[TDD]-birth_engine", test = `${root}:TEST`, file = `tdd/${root}.md`, target = "src/birth-engine.ts";
  const current = await e4BirthSnapshot(fixture);
  const prior = current.semantic.testCoverage.find((entry) => entry.test === module.test);
  if (prior === undefined) throw new Error("Module test design must precede implementation birth");
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(e2Node(root, file, "tdd", null, "root"), e2Node(test, file, "tdd", root, "test"));
  graph.add.push({ src: module.responsibility, dst: root, rel: "details" });
  graph.artifactBindings.set.push({ tdd: file, owner: root, target });
  graph.testCoverage.set.push({ ...prior, unitTargets: [...prior.unitTargets, test] },
    { test, kind: "unit", subjects: [root], testTdds: [...prior.testTdds], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "birth_unit_engine", testTdd: prior.testTdds[0]!, scenario: null }] });
  return { root, test, file, target, scope: { kind: "tdd", file, parent: module.responsibility }, changes: { graph, decisions: [
    e2AddDecision(root, file, e2TddChunk(root, "实现设计", `target_file: ${target}\n实现与稳定失败恢复。`), null, "细化叶模块唯一制品"),
    e2AddDecision(test, file, e2TddChunk(test, "实现单元TEST", "由真实独立测试文件覆盖成功、失败与恢复。"), root, "新增真实unitTarget"),
  ] } };
}

async function e4ApplyBirth(fixture: E2Fixture, plan: E4BirthPlan): Promise<E2ReviewApply> {
  return e2ReviewAndApply({ fixture, layer: "tdd", scope: plan.scope, changes: plan.changes });
}

function expectAcceptedTddBatch(fixture: E2Fixture, file: Protocol.SpecFile,
  before: Specs.MutationSnapshot, after: Specs.MutationSnapshot, applied: Applied): Specs.ChangeBatch {
  const prior = before.history!.batches, batches = after.history!.batches;
  expect(batches).toHaveLength(prior.length + 1);
  expect(batches.slice(0, -1)).toEqual(prior);
  const batch = batches.at(-1)!;
  const { id, ...record } = batch;
  expect(id).toBe(`chg-${e2Data(hashChangeBatch(record), "hash the accepted TDD change batch")}`);
  expect(batch.baseRevision).toBe(before.revision);
  expect(batch.candidateSemanticRevision).toBe(after.semantic.revision);
  expect(batch.validation.stage).toBe("tdd");
  expect(applied.revision).toBe(after.revision);
  const ledger = e2ReadLedger(fixture);
  expect(ledger.historyHead).toBe(id);
  expect(ledger.acceptedFiles.filter((entry) => entry.file === file)).toEqual([
    expect.objectContaining({ file, layer: "tdd", batchId: id }),
  ]);
  return batch;
}

function canonicalBirthCoverage(coverage: Specs.TestCoverage): Specs.TestCoverage {
  return { ...coverage, subjects: [...coverage.subjects].sort(), childTests: [...coverage.childTests].sort(),
    unitTargets: [...coverage.unitTargets].sort(), testTdds: [...coverage.testTdds].sort(),
    requiredRuns: [...coverage.requiredRuns].sort((a, b) => a.id.localeCompare(b.id)) };
}

function expectAcceptedTddBirth(fixture: E2Fixture, plan: E4BirthPlan,
  before: Specs.MutationSnapshot, after: Specs.MutationSnapshot, applied: Applied): Specs.ChangeSet {
  const batch = expectAcceptedTddBatch(fixture, plan.file, before, after, applied);
  const expectedDecisions = plan.changes.decisions.map((decision) => {
    if (decision.action !== "add") throw new Error("A TDD birth must add new chunks");
    const marker = `<!-- @id:${plan.root} -->\n`;
    const target = ["", "```yaml", `target_file: ${JSON.stringify(plan.target)}`, "```", "", ""].join("\n");
    const content = decision.id === plan.root
      ? decision.content.replace(marker, marker + target)
      : decision.content;
    return { ...decision, content };
  });
  const document = after.semantic.documents.find((entry) => entry.file === plan.file)!;
  const ids = expectedDecisions.map((decision) => decision.id);
  expect(document.chunks.map((range) => range.id)).toEqual(ids);
  expect(batch.changes.decisions).toHaveLength(ids.length);
  expect(applied.changed).toEqual(expect.arrayContaining(ids));
  for (const [index, decision] of expectedDecisions.entries()) {
    const chunk = after.semantic.chunks.find((entry) => entry.id === decision.id)!;
    const sha256 = e2Sha256(decision.content);
    expect(chunk).toMatchObject({ file: plan.file, content: decision.content, source: { sha256 } });
    expect(document.chunks[index]).toMatchObject({ id: decision.id, sha256 });
    expect(batch.changes.decisions.find((entry) => entry.id === decision.id)).toEqual({
      ...decision, placement: { file: plan.file, after: ids[index - 1] ?? null },
    });
  }
  const fullText = expectedDecisions.map((decision) => decision.content).join("");
  const fullBytes = Buffer.from(fullText, "utf8"), sha256 = e2Sha256(fullBytes);
  expect(document).toMatchObject({ content: fullText, sha256 });
  const stored = after.storage.entries.find((entry) => entry.key.role === "document" && entry.key.file === plan.file);
  expect(stored).toMatchObject({ state: "loaded", sha256 });
  if (stored?.state !== "loaded") throw new Error("The accepted TDD must have stored bytes");
  expect(Buffer.from(stored.bytes)).toEqual(fullBytes);

  const edgeKey = (edge: Specs.Edge) => JSON.stringify(edge);
  const oldEdges = new Set(before.semantic.edges.map(edgeKey));
  expect(after.semantic.edges.filter((edge) => !oldEdges.has(edgeKey(edge))).map(edgeKey).sort())
    .toEqual(plan.changes.graph.add.map(edgeKey).sort());
  expect(after.semantic.edges).toEqual(expect.arrayContaining(before.semantic.edges));
  expect(after.semantic.edges.filter((edge) => edge.rel === "details" && ids.includes(edge.dst)))
    .toHaveLength(plan.changes.graph.add.length);
  expect(after.semantic.artifacts.filter((entry) => entry.tdd === plan.file))
    .toEqual([{ owner: plan.root, tdd: plan.file, target: plan.target }]);
  for (const expected of plan.changes.graph.testCoverage.set) {
    const actual = after.semantic.testCoverage.find((entry) => entry.test === expected.test)!;
    expect(canonicalBirthCoverage(actual)).toEqual(canonicalBirthCoverage(expected));
    expect(new Set(actual.unitTargets).size).toBe(actual.unitTargets.length);
  }
  return batch.changes;
}

async function e4CompleteBirths(fixture: E4BirthFixture): Promise<E4BirthPlan[]> {
  const plans: E4BirthPlan[] = [];
  for (let index = 0; index < fixture.modules.length; index += 1) {
    const plan = await e4TestBirthPlan(fixture, index); await e4ApplyBirth(fixture, plan); plans.push(plan);
  }
  const implementation = await e4ImplementationBirthPlan(fixture);
  await e4ApplyBirth(fixture, implementation); plans.push(implementation);
  return plans;
}

async function e4AcceptUnchangedFiles(fixture: E4BirthFixture, plans: E4BirthPlan[]): Promise<void> {
  for (const plan of plans) {
    const accepted = await c21DecideFile({ fixture, layer: "tdd", scope: plan.scope });
    expect(accepted.input.changes).toEqual({ graph: e2EmptyGraphDelta(), decisions: [] });
    expect(accepted.applied).toMatchObject({ changed: [], retained: [] });
  }
}

async function e4RejectBirth(fixture: E4BirthFixture, plan: E4BirthPlan, label: string): Promise<void> {
  const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request, scope: plan.scope }), "birth negative discussion");
  const before = e4BirthImage(fixture);
  const failure = e2Failure(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
    contextToken: discussion.contextToken, changes: plan.changes }), "SPEC_INVALID");
  if (failure.details !== undefined) expect(failure.details.effect, label).toBe("none");
  expect(e4BirthImage(fixture), label).toEqual(before);
}

describe("unit_model_manager | recursive TDD birth", () => {
  it("confirms three real FSD levels once, appends multiple test designs and runs, then reaches TDD confirmation without reopening FSD", { timeout: 300_000 }, async () => {
    await e4WithBirthFixture(3, async (fixture) => {
      const repositories = [fixture.project.cwd, fixture.root.root].map((cwd) => ({
        cwd, head: e2Git(cwd, ["rev-parse", "HEAD"]), index: fs.readFileSync(path.join(cwd, ".git", "index")),
      }));
      const unrelated = fs.readFileSync(path.join(fixture.project.cwd, "unrelated.bin"));
      const fsdIds = new Set(fixture.acceptedFsd.semantic.chunks.filter((chunk) => chunk.layer === "fsd").map((chunk) => chunk.id));
      const first = await e4TestBirthPlan(fixture, 0);
      const applied = await e4ApplyBirth(fixture, first);
      const afterFirst = await e4BirthSnapshot(fixture);
      expectAcceptedTddBirth(fixture, first, fixture.acceptedFsd, afterFirst, applied.applied);
      expect(applied.applied.pending.filter((issue) => issue.code === "IMPACT_PENDING")).toEqual([]);
      const second = await e4TestBirthPlan(fixture, 0, 2);
      await e4ApplyBirth(fixture, second);
      const plans = [first, second];
      for (const index of [1, 2]) {
        const plan = await e4TestBirthPlan(fixture, index); await e4ApplyBirth(fixture, plan); plans.push(plan);
      }
      const implementation = await e4ImplementationBirthPlan(fixture);
      await e4ApplyBirth(fixture, implementation); plans.push(implementation);
      const current = await e4BirthSnapshot(fixture);
      const rootCoverage = current.semantic.testCoverage.find((entry) => entry.test === fixture.modules[0]!.test)!;
      expect(rootCoverage.testTdds).toEqual([first.file, second.file]);
      expect(rootCoverage.requiredRuns.map((run) => run.id)).toEqual([
        "birth_module_0_1_0", "birth_module_0_1_1", "birth_module_0_2_0",
      ]);
      expect(current.semantic.testCoverage.find((entry) => entry.test === fixture.modules[2]!.test)?.unitTargets).toEqual([implementation.test]);
      const pending = await c21Impacts(fixture);
      expect(pending.filter((issue) => fsdIds.has(issue.chunk!))).toEqual([]);
      expect(pending).toContainEqual(expect.objectContaining({
        file: plans.at(-2)!.file, chunk: plans.at(-2)!.root, message: expect.stringContaining(implementation.root),
      }));
      expect(current.semantic.documents.filter((document) => document.file.startsWith("fsd/")))
        .toEqual(fixture.acceptedFsd.semantic.documents.filter((document) => document.file.startsWith("fsd/")));
      expect(current.semantic.edges.filter((edge) => edge.rel !== "details")).toEqual(fixture.acceptedFsd.semantic.edges);
      await e4AcceptUnchangedFiles(fixture, plans);
      expect(await c21Impacts(fixture)).toEqual([]);
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "single-direction actual TDD confirm").phase).toBe("tdd-confirm");
      const ledger = e2ReadLedger(fixture);
      expect(ledger.epochs).toMatchObject({ prd: fixture.acceptedEpochs.prd, fsd: fixture.acceptedEpochs.fsd });
      for (const repository of repositories) {
        expect(e2Git(repository.cwd, ["rev-parse", "HEAD"])).toBe(repository.head);
        expect(fs.readFileSync(path.join(repository.cwd, ".git", "index"))).toEqual(repository.index);
      }
      expect(fs.readFileSync(path.join(fixture.project.cwd, "unrelated.bin"))).toEqual(unrelated);
      for (const plan of plans) expect(fs.existsSync(path.join(fixture.project.cwd, plan.target))).toBe(false);
    });
  });

  it("rejects initial coverage with expanded subjects or missing and foreign child TESTs before a valid recursive test birth", { timeout: 180_000 }, async () => {
    await e4WithBirthFixture(2, async (fixture) => {
      const valid = await e4TestBirthPlan(fixture, 0);
      for (const fault of ["expanded subjects", "missing child TEST", "foreign child TEST"] as const) {
        const plan = structuredClone(valid);
        const coverage = plan.changes.graph.testCoverage.set.find((entry) => entry.kind === "module")!;
        if (fault === "expanded subjects") coverage.subjects.push(fixture.modules[1]!.responsibility);
        else if (fault === "missing child TEST") coverage.childTests = [];
        else coverage.childTests = [fixture.modules[0]!.test];
        await e4RejectBirth(fixture, plan, fault);
      }
      const accepted = await e4ApplyBirth(fixture, valid);
      expect(accepted.applied.changed).toEqual(expect.arrayContaining([valid.root, valid.test]));
      expect(accepted.applied.pending.filter((issue) => issue.code === "IMPACT_PENDING" && issue.chunk?.startsWith("[FSD]-"))).toEqual([]);
    });
  });

  it("preserves old module coverage, unit targets and every original run when another real test TDD is born", { timeout: 180_000 }, async () => {
    await e4WithBirthFixture(1, async (fixture) => {
      const plans = await e4CompleteBirths(fixture);
      const valid = await e4TestBirthPlan(fixture, 0, 2);
      for (const fault of ["remove run", "replace run", "remove subject", "remove unit target", "replace unit target", "foreign owner", "remove coverage"] as const) {
        const plan = structuredClone(valid);
        const coverage = plan.changes.graph.testCoverage.set.find((entry) => entry.kind === "module")!;
        if (fault === "remove run") coverage.requiredRuns.shift();
        else if (fault === "replace run") coverage.requiredRuns[0] = { ...coverage.requiredRuns[0]!, id: "replacement_original_run" };
        else if (fault === "remove subject") coverage.subjects = [];
        else if (fault === "remove unit target") coverage.unitTargets = [];
        else if (fault === "replace unit target") coverage.unitTargets = [plans[0]!.test];
        else if (fault === "foreign owner") coverage.test = plans[0]!.test;
        else plan.changes.graph.testCoverage.removeTests.push(fixture.modules[0]!.test);
        await e4RejectBirth(fixture, plan, fault);
      }
      await e4ApplyBirth(fixture, valid);
      const current = await e4BirthSnapshot(fixture);
      const coverage = current.semantic.testCoverage.find((entry) => entry.test === fixture.modules[0]!.test)!;
      expect(coverage.unitTargets).toEqual([plans[1]!.test]);
      expect(coverage.requiredRuns.map((run) => run.id)).toEqual([
        "birth_module_0_1_0", "birth_module_0_1_1", "birth_module_0_2_0",
      ]);
    });
  });

  it("rejects existing FSD or TDD body edits, deletion, structural rewiring and dependency changes mixed into a new file scope", { timeout: 180_000 }, async () => {
    await e4WithBirthFixture(1, async (fixture) => {
      const plans = await e4CompleteBirths(fixture);
      const current = await e4BirthSnapshot(fixture);
      const valid = await e4TestBirthPlan(fixture, 0, 2);
      for (const fault of ["FSD body", "TDD body", "TDD delete", "old details", "depends_on", "existing node"] as const) {
        const plan = structuredClone(valid);
        const id = fault === "FSD body" || fault === "existing node" ? fixture.modules[0]!.responsibility : plans[0]!.root;
        const chunk = current.semantic.chunks.find((entry) => entry.id === id)!;
        if (fault === "FSD body" || fault === "TDD body") plan.changes.decisions.push({
          id, action: "modify", before: e2SourceRef(current.semantic, id), content: chunk.content + "\n既有设计发生真实变化。\n", reason: "不能借新文件出生修改其它设计",
        });
        else if (fault === "TDD delete") {
          plan.changes.decisions.push({ id, action: "delete", before: e2SourceRef(current.semantic, id), reason: "不能借新出生删除原设计" });
          plan.changes.graph.nodes.remove.push(id);
        } else if (fault === "old details") plan.changes.graph.remove.push({ src: fixture.modules[0]!.test, dst: plans[0]!.root, rel: "details" });
        else if (fault === "depends_on") plan.changes.graph.add.push({ src: fixture.modules[0]!.responsibility, dst: fixture.modules[0]!.test, rel: "depends_on" });
        else plan.changes.graph.nodes.set.push(e2Node(id, chunk.file, "fsd", chunk.containingChunk, chunk.role));
        await e4RejectBirth(fixture, plan, fault);
      }
      expect((await e4BirthSnapshot(fixture)).semantic).toEqual(current.semantic);
      expect((await e4ApplyBirth(fixture, valid)).applied.changed).toContain(valid.root);
    });
  });

  it("keeps an existing TEST coverage edit and a new root test birth within the confirmed FSD boundary", { timeout: 180_000 }, async () => {
    await e4WithBirthFixture(2, async (fixture) => {
      const plans = await e4CompleteBirths(fixture);
      const current = await e4BirthSnapshot(fixture), leafTest = plans[1]!;
      const unit = current.semantic.testCoverage.find((entry) => entry.test === leafTest.test)!;
      const coverage = { ...unit, subjects: [...unit.subjects, fixture.modules[1]!.test].sort() };
      const graph = e2EmptyGraphDelta();
      graph.testCoverage.set.push(coverage);
      const changed = await e2ReviewAndApply({ fixture, layer: "tdd", scope: leafTest.scope, changes: { graph, decisions: [] } });
      const afterChange = await e4BirthSnapshot(fixture);
      expect(afterChange.semantic.testCoverage.find((entry) => entry.test === leafTest.test)).toEqual(coverage);
      expect(afterChange.semantic.documents).toEqual(current.semantic.documents);
      expect(changed.applied.pending.filter((issue) => issue.code === "IMPACT_PENDING")).toEqual([]);
      const next = await e4TestBirthPlan(fixture, 0, 2);
      const born = await e4ApplyBirth(fixture, next);
      const afterBirth = await e4BirthSnapshot(fixture);
      expectAcceptedTddBirth(fixture, next, afterChange, afterBirth, born.applied);
      expect(afterBirth.semantic.testCoverage.find((entry) => entry.test === leafTest.test)).toEqual(coverage);
      await e4AcceptUnchangedFiles(fixture, [...plans, next]);
      expect(await c21Impacts(fixture)).toEqual([]);
      await e2ExpectFsdUnchanged(fixture, fixture.acceptedFsd.semantic);
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm coverage and new test design").phase).toBe("tdd-confirm");
    });
  });
});

interface E4RevisionReady {
  fixture: E4BirthFixture;
  plans: E4BirthPlan[];
}

async function e4RevisionStep<T>(label: string, work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  console.info(JSON.stringify({ tddRevisionStep: label, state: "started" }));
  try { return await work(); }
  finally { console.info(JSON.stringify({ tddRevisionStep: label, elapsedMs: Date.now() - started })); }
}

async function e4PrepareRevisionHarness(): Promise<{
  run(work: (ready: E4RevisionReady) => Promise<void>): Promise<void>;
  settle(): Promise<void>;
}> {
  let publish!: () => void, fail!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => { publish = resolve; fail = reject; });
  let dispatch!: (work: (value: E4RevisionReady) => Promise<void>) => void;
  const action = new Promise<(value: E4RevisionReady) => Promise<void>>((resolve) => { dispatch = resolve; });
  let started = false;
  // The actual fixture scope owns HOME and cleanup until the dispatched test
  // settles. No successful state is copied or rewritten between hooks.
  const pending = e4WithBirthFixture(2, async (fixture) => {
    const plans: E4BirthPlan[] = [];
    for (let index = 0; index < fixture.modules.length; index += 1) {
      const plan = await e4TestBirthPlan(fixture, index);
      await e4RevisionStep(`birth module ${index}`, () => e4ApplyBirth(fixture, plan));
      plans.push(plan);
    }
    const implementation = v029MultipleDetails(await e4ImplementationBirthPlan(fixture), 3);
    await e4RevisionStep("birth implementation", () => e4ApplyBirth(fixture, implementation));
    plans.push(implementation);
    await e4RevisionStep("fresh initial decisions", () => e4AcceptUnchangedFiles(fixture, plans));
    expect(await c21Impacts(fixture)).toEqual([]);
    expect(fixture.acceptedFsd.semantic.chunks.some((chunk) => chunk.layer === "tdd")).toBe(false);
    publish();
    const work = await action;
    await work({ fixture, plans });
  }).then(() => ({ ok: true as const }), (error: unknown) => {
    fail(error);
    return { ok: false as const, error };
  });
  await ready;
  const finish = async () => {
    const result = await pending;
    if (!result.ok) throw result.error;
  };
  return {
    async run(work) {
      if (started) throw new Error("TDD revision fixture work was dispatched twice");
      started = true; dispatch(work); await finish();
    },
    async settle() {
      if (!started) { started = true; dispatch(async () => undefined); }
      await finish();
    },
  };
}

async function e4RevisionInput(
  ready: E4RevisionReady,
  append: Readonly<Record<string, string>>,
): Promise<{ before: Specs.MutationSnapshot; input: ApplyLayerDecisionInput }> {
  const plan = ready.plans.at(-1)!;
  const discussion = e2Data(await reviewLayer({ project: ready.fixture.project, layer: "tdd",
    request: ready.fixture.request, scope: plan.scope }), "review existing TDD revision");
  const before = await e4BirthSnapshot(ready.fixture);
  const modifications: Record<string, string> = {};
  for (const [id, text] of Object.entries(append)) {
    const chunk = before.semantic.chunks.find((entry) => entry.id === id);
    if (chunk === undefined) throw new Error(`Missing actual TDD revision source ${id}`);
    modifications[id] = `${chunk.content}\n${text}\n`;
  }
  return { before, input: { project: ready.fixture.project, layer: "tdd", request: ready.fixture.request,
    contextToken: discussion.contextToken,
    changes: { graph: e2EmptyGraphDelta(), decisions: e2SparseDecisions({ discussion,
      snapshot: before.semantic, modifications }) } } };
}

function e4ExpectRevisionStructure(before: Specs.Snapshot, after: Specs.Snapshot, file: string): void {
  expect(after.edges).toEqual(before.edges);
  expect(after.artifacts).toEqual(before.artifacts);
  expect(after.testCoverage).toEqual(before.testCoverage);
  expect(after.interfaceExports).toEqual(before.interfaceExports);
  expect(after.dependencyUses).toEqual(before.dependencyUses);
  expect(after.retiring).toEqual(before.retiring);
  expect(after.migration).toEqual(before.migration);
  expect(after.documents.filter((entry) => entry.file !== file)).toEqual(before.documents.filter((entry) => entry.file !== file));
  expect(after.chunks.map(({ id, file: chunkFile, layer, containingChunk, role }) => ({ id, file: chunkFile, layer, containingChunk, role })))
    .toEqual(before.chunks.map(({ id, file: chunkFile, layer, containingChunk, role }) => ({ id, file: chunkFile, layer, containingChunk, role })));
}

async function confirmChangedBirthDesign(fixture: E4BirthFixture, moduleIndex: number, note: string): Promise<void> {
  await confirmChangedRequirement(fixture, note);
  const scopes = fixture.modules.map((module, index): SpecScope => index === 0
    ? { kind: "fsd", file: module.file, parent: E2_PRD_ROOT }
    : { kind: "decompose", file: module.file, childRoot: module.root, parent: fixture.modules[index - 1]!.responsibility });
  for (const [index, scope] of scopes.entries()) {
    const module = fixture.modules[index]!;
    const before = await v028Current(fixture);
    await e2ReviewAndApply({ fixture, layer: "fsd", scope, changes: (discussion) => {
      const targets = discussion.input.requiredDecisions;
      if (index <= moduleIndex) expect(targets).toContain(module.responsibility);
      const body = before.semantic.chunks.find(({ id }) => id === module.responsibility)!.content;
      const modifications = index <= moduleIndex ? {
        [module.responsibility]: body.replace("\n### 对外接口\n", "\n" + note + "\n### 对外接口\n"),
      } : {};
      return { graph: e2EmptyGraphDelta(), decisions: e2SparseDecisions({ discussion, snapshot: before.semantic, modifications }) };
    } });
  }
  const beforeClosure = await v028Current(fixture);
  for (const scope of scopes) {
    const settled = await c21DecideFile({ fixture, layer: "fsd", scope });
    expect(settled.applied).toMatchObject({ changed: [], retained: [] });
    expect((await c21Impacts(fixture)).filter(({ file }) => file === scope.file)).toEqual([]);
  }
  const afterClosure = await v028Current(fixture);
  expect(afterClosure.semantic.documents).toEqual(beforeClosure.semantic.documents);
  expect(afterClosure.semantic.edges).toEqual(beforeClosure.semantic.edges);
  expect(afterClosure.history?.batches).toEqual(beforeClosure.history?.batches);
  const reviewed = await e2ReviewContext(fixture);
  expect(e2Data(await confirmLayer({ project: fixture.project, layer: "fsd", review: e4BirthReview(reviewed.context) }),
    "confirm changed FSD design sources").phase).toBe("fsd-confirm");
}

async function e4ExpectAppliedRevision(ready: E4RevisionReady, proposed: Awaited<ReturnType<typeof e4RevisionInput>>, applied: Applied) {
  const { fixture, plans } = ready;
  const after = await e4BirthSnapshot(fixture), implementation = plans.at(-1)!, moduleTest = plans[1]!;
  const decisions = proposed.input.changes.decisions;
  expect(applied.pending.filter((issue) => issue.code === "IMPACT_PENDING")).toEqual([]);
  expect([...applied.changed].sort()).toEqual(decisions.map(({ id }) => id).sort());
  for (const decision of decisions) {
    if (decision.action !== "modify") throw new Error("Expected a real TDD modification");
    expect(after.semantic.chunks.find(({ id }) => id === decision.id))
      .toMatchObject({ file: implementation.file, content: decision.content });
  }
  e4ExpectRevisionStructure(proposed.before.semantic, after.semantic, implementation.file);
  const batch = expectAcceptedTddBatch(fixture, implementation.file, proposed.before, after, applied);
  const documentPath = e2ProjectPath(fixture, `project-docs/versions/${fixture.version}/${implementation.file}`);
  const documentBytes = fs.readFileSync(documentPath);

  const pending = await c21Impacts(fixture);
  const coveredPending = pending.filter(({ field }) => field?.startsWith("testCoverage:"));
  expect(coveredPending.length).toBeGreaterThan(0);
  expect(coveredPending.every(({ file, chunk }) => file === moduleTest.file && chunk === moduleTest.root)).toBe(true);
  const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request,
    scope: moduleTest.scope }), "discuss the newly changed designs covered by the module test");
  const batchId = batch.id;
  const sources = discussion.input.upstreamChanges.filter(({ batchId: sourceBatch }) => sourceBatch === batchId);
  expect(sources.map(({ source }) => source).sort()).toEqual(decisions.map(({ id }) => id).sort());
  for (const decision of decisions) {
    if (decision.action !== "modify") throw new Error("Expected the accepted TDD modification");
    const before = proposed.before.semantic.chunks.find(({ id }) => id === decision.id)!;
    expect(sources.find(({ source }) => source === decision.id)).toMatchObject({
      batchId, confirmationId: null, targetChunks: [moduleTest.root],
      before: { content: before.content }, after: { content: decision.content },
    });
  }
  const accepted = e2Data(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
    contextToken: discussion.contextToken, changes: { graph: e2EmptyGraphDelta(), decisions: [] } }),
  "accept only the covered test design sources with an empty difference");
  expect(accepted.changed).toEqual([]);
  expect((await c21Impacts(fixture)).filter(({ field }) => field?.startsWith("testCoverage:"))).toEqual([]);
  await e4AcceptUnchangedFiles(fixture, plans);
  expect(await c21Impacts(fixture)).toEqual([]);
  const settled = await e4BirthSnapshot(fixture);
  expect(settled.semantic.documents).toEqual(after.semantic.documents);
  expect(settled.semantic.edges).toEqual(after.semantic.edges);
  expect(settled.history).toEqual(after.history);
  expect(fs.readFileSync(documentPath)).toEqual(documentBytes);
  const retained = e2ReadLedger(fixture).acceptedFiles.find(({ file }) => file === implementation.file);
  if (retained === undefined) throw new Error("Empty acceptance lost the current implementation source");
  expect(retained).toMatchObject({ layer: "tdd", batchId: null });
  const retainedSource = e2Data(await readLayerSource({ project: fixture.project, version: fixture.version,
    source: retained.source }), "read the implementation retained by empty acceptance");
  expect(retainedSource.documents.find(({ file }) => file === implementation.file))
    .toEqual(after.semantic.documents.find(({ file }) => file === implementation.file));
  return { after, batch };
}

describe("unit_model_manager | existing TDD body revision", () => {
  let harness: Awaited<ReturnType<typeof e4PrepareRevisionHarness>>;
  beforeEach(async () => { harness = await e4RevisionStep("prepare real confirmed FSD and completed TDD births", e4PrepareRevisionHarness); }, 300_000);
  afterEach(async () => { if (harness !== undefined) await harness.settle(); }, 30_000);

  it("modifies the existing root, responsibility and unit TEST in one file without creating FSD work", { timeout: 180_000 }, async () => {
    await harness.run(async (ready) => {
      const { fixture, plans } = ready, implementation = plans.at(-1)!;
      await confirmChangedBirthDesign(fixture, fixture.modules.length - 1, "核对实现的根、职责与文件级 TEST。");
      const epochsBefore = { ...e2ReadLedger(fixture).epochs };
      const responsibility = implementation.root + ":module";
      const proposed = await e4RevisionInput(ready, {
        [implementation.root]: "实际实现设计的新边界；完整原设计继续保留。",
        [responsibility]: "修订同一文件的普通实现职责。",
        [implementation.test]: "单元TEST增加相同接口的错误恢复判据。",
      });
      const applied = e2Data(await e4RevisionStep("apply root, responsibility and TEST bodies", () => applyLayerDecision(proposed.input)), "apply body revision");
      const { batch } = await e4ExpectAppliedRevision(ready, proposed, applied);
      expect(batch.changes.decisions.map(({ id, action }) => ({ id, action }))).toEqual(expect.arrayContaining(
        [implementation.root, responsibility, implementation.test].map((id) => ({ id, action: "modify" }))));
      expect(e2Data(await e4RevisionStep("confirm revised TDD layer", () => confirmLayer({ project: fixture.project, layer: "tdd" })), "confirm revised TDD").phase).toBe("tdd-confirm");
      const ledger = e2ReadLedger(fixture);
      expect(ledger.epochs).toMatchObject({ prd: epochsBefore.prd, fsd: epochsBefore.fsd });
      await e2ExpectFsdUnchanged(fixture, proposed.before.semantic);
    });
  });

  it("reopens only TDD after a receipt and changes its unit TEST while the FSD review stays valid", { timeout: 180_000 }, async () => {
    await harness.run(async (ready) => {
      const { fixture } = ready, implementation = ready.plans.at(-1)!;
      e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "initial TDD confirm before reopening");
      const prepared = e2Data(await prepareGeneration({ project: fixture.project, tdd: implementation.file, output: "memory" }), "real implementation delivery");
      if (prepared.mode !== "prepare") throw new Error("Expected actual generation delivery");
      const artifact = path.join(fixture.project.cwd, implementation.target);
      fs.mkdirSync(path.dirname(artifact), { recursive: true });
      fs.writeFileSync(artifact, "export const bodyRevision = 1;\n");
      const receipt = e2Data(await completeGeneration({ project: fixture.project,
        generationToken: prepared.delivery.token, changedFiles: [implementation.target] }), "real generated implementation receipt");
      expect(receipt.mode).toBe("result");
      const evidenceBefore = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "generation" }), "actual generation evidence before reopen");
      expect(evidenceBefore.activeIds.length).toBeGreaterThan(0);
      const reviewBefore = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "actual active FSD review before TDD reopen");
      const reviewContextBefore = (await e2ReviewContext(fixture)).context;
      expect(reviewBefore.activeIds).toHaveLength(1);
      const expectOriginalReview = async () => {
        const actual = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "original FSD review after TDD-only work");
        expect(actual.activeIds).toEqual(reviewBefore.activeIds);
        expect(actual.records).toEqual(reviewBefore.records);
        expect(actual.invalidations).toEqual(reviewBefore.invalidations);
        const context = (await e2ReviewContext(fixture)).context;
        expect(context.request_fingerprint).toBe(reviewContextBefore.request_fingerprint);
        expect(context.targets.map(({ target_chunk, source_fingerprint }) => ({ target_chunk, source_fingerprint })))
          .toEqual(reviewContextBefore.targets.map(({ target_chunk, source_fingerprint }) => ({ target_chunk, source_fingerprint })));
      };
      const epochsBefore = { ...e2ReadLedger(fixture).epochs };
      const reopened = e2Data(await reopenLayer({ project: fixture.project, layer: "tdd" }), "ordinary TDD reopen");
      expect(reopened).toMatchObject({ phase: "tdd-creating", restoredFiles: [] });
      await expectOriginalReview();
      const noSource = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request,
        scope: implementation.scope }), "review an unchanged implementation after reopening");
      expect(noSource.input.requiredDecisions).toEqual([]);
      const beforeRefusal = await e4BirthSnapshot(fixture);
      const test = beforeRefusal.semantic.chunks.find(({ id }) => id === implementation.test)!;
      const rejectedState = treeSnapshot(fixture.root);
      e2Failure(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
        contextToken: noSource.contextToken, changes: { graph: e2EmptyGraphDelta(), decisions: [{
          id: test.id, action: "modify", before: e2SourceRef(beforeRefusal.semantic, test.id),
          content: test.content + "\n未确认来源不能修改单元 TEST。\n", reason: "核对原来源门禁",
        }] } }), "SPEC_INVALID");
      expect(treeSnapshot(fixture.root)).toEqual(rejectedState);
      await expectOriginalReview();
      await confirmChangedBirthDesign(fixture, fixture.modules.length - 1, "补充文件级单元 TEST 的真实上层要求。");
      const reviewedSource = await v028ReviewLedger(fixture), reviewedContext = (await e2ReviewContext(fixture)).context;
      const proposed = await e4RevisionInput(ready, { [implementation.test]: "新增真实单元错误边界，保留原根设计与所有结构。" });
      expect(proposed.input.changes.decisions.map(({ id, action }) => ({ id, action })))
        .toEqual([{ id: implementation.test, action: "modify" }]);
      const applied = e2Data(await applyLayerDecision(proposed.input), "apply existing unit TEST alone");
      await e4ExpectAppliedRevision(ready, proposed, applied);
      const evidenceAfter = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "generation" }), "generation evidence after TDD body change");
      expect(evidenceAfter.activeIds.filter((id) => evidenceBefore.activeIds.includes(id))).toEqual([]);
      for (const original of evidenceBefore.records) expect(evidenceAfter.records.find((entry) => entry.id === original.id)).toEqual(original);
      await v028ExpectValidReview(fixture, reviewedSource, reviewedContext);
      expect(fs.readFileSync(artifact, "utf8")).toBe("export const bodyRevision = 1;\n");
      expect(await c21Impacts(fixture)).toEqual([]);
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "reconfirm revised unit TEST").phase).toBe("tdd-confirm");
      await v028ExpectValidReview(fixture, reviewedSource, reviewedContext);
      expect(e2ReadLedger(fixture).epochs.tdd).toBeGreaterThan(epochsBefore.tdd);
      await e2ExpectFsdUnchanged(fixture, proposed.before.semantic);
    });
  });

  it("records a root-only modification and preserves the same file’s TEST", { timeout: 120_000 }, async () => {
    await harness.run(async (ready) => {
      const implementation = ready.plans.at(-1)!;
      await confirmChangedBirthDesign(ready.fixture, ready.fixture.modules.length - 1, "提供只改实现根的有效来源。");
      const proposed = await e4RevisionInput(ready, { [implementation.root]: "只有根正文发生实际变化。" });
      expect(proposed.input.changes.decisions.map(({ id, action }) => ({ id, action })))
        .toEqual([{ id: implementation.root, action: "modify" }]);
      const applied = e2Data(await applyLayerDecision(proposed.input), "modify only the root with its TEST covered by discussion");
      expect(applied.retained).toEqual([]);
      const { after } = await e4ExpectAppliedRevision(ready, proposed, applied);
      expect(after.semantic.chunks.find((chunk) => chunk.id === implementation.test)?.content)
        .toBe(proposed.before.semantic.chunks.find((chunk) => chunk.id === implementation.test)?.content);
      expect(await c21Impacts(ready.fixture)).toEqual([]);
    });
  });

  it.each(["prd", "fsd"] as const)("still invalidates the actual accepted FSD review when %s is explicitly reopened", { timeout: 90_000 }, async (layer) => {
    await harness.run(async (ready) => {
      const { fixture } = ready;
      const before = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "active FSD review before upper reopen");
      const originalReviews = e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "original decoded FSD review before upper reopen");
      const sources = (await e2ReviewContext(fixture)).context;
      const stale = await e4RevisionInput(ready, {});
      expect(before.activeIds).toHaveLength(1);
      const reopened = e2Data(await reopenLayer({ project: fixture.project, layer }), "actual explicit upper-layer reopen");
      expect(reopened.phase).toBe(`${layer}-creating`);
      const after = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "FSD review invalidated by explicit upper reopen");
      expect(after.activeIds.filter((id) => before.activeIds.includes(id))).toEqual([]);
      expect(after.records).toEqual(before.records);
      expect(after.invalidations.length).toBeGreaterThan(before.invalidations.length);
      expect(reopened.invalidated.chunks).toEqual(expect.arrayContaining(fixture.modules.map((module) => module.responsibility)));
      const current = (await e2ReviewContext(fixture)).context;
      expect(current.request_fingerprint).toBe(sources.request_fingerprint);
      expect(current.targets.map((target) => target.source_fingerprint)).toEqual(sources.targets.map((target) => target.source_fingerprint));
      expect(e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "no active review after upper reopen").records).toEqual([]);
      expect(e2ReadLedger(fixture).epochs[layer]).toBe(fixture.acceptedEpochs[layer] + 1);
      if (layer === "prd") {
        expect(e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "normally reconfirm unchanged PRD").phase).toBe("prd-confirm");
      }
      for (const module of fixture.modules) {
        const parent = module === fixture.modules[0] ? E2_PRD_ROOT
          : fixture.acceptedFsd.semantic.edges.find((edge) => edge.rel === "decomposes" && edge.dst === module.root)!.src;
        await c21DecideFile({ fixture, layer: "fsd", scope: module === fixture.modules[0]
          ? { kind: "fsd", file: module.file, parent }
          : { kind: "decompose", file: module.file, parent, childRoot: module.root } });
      }
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "fsd" }), "normally reconfirm identical FSD sources after upper reopen"))
        .toMatchObject({ phase: "fsd-confirm", interfaceReview: { state: "valid" } });
      expect(e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "physical invalidation history remains after successful confirmation"))
        .toEqual(after);
      expect(e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "ordinary confirmed read qualifies unchanged original review"))
        .toEqual(originalReviews);
      const confirmedBytes = treeSnapshot(fixture.root);
      e2Failure(await applyLayerDecision(stale.input), "CONTEXT_TOKEN_STALE");
      expect(treeSnapshot(fixture.root)).toEqual(confirmedBytes);
      await e2ExpectFsdUnchanged(fixture, stale.before.semantic);
    });
  });

  it("enforces file ownership for mixed body and graph decisions", { timeout: 180_000 }, async () => {
    await harness.run(async (ready) => {
      const { fixture, plans } = ready, implementation = plans.at(-1)!;
      await confirmChangedBirthDesign(fixture, fixture.modules.length - 1, "核对混合提案的真实上层依据。");
      for (const kind of ["cross-file", "upper-body", "add", "delete", "node", "artifact", "coverage", "runs", "depends-on", "interface", "dependency-use"] as const) {
        console.info(JSON.stringify({ tddRevisionNegative: kind, state: "started" }));
        const proposed = await e4RevisionInput(ready, { [implementation.root]: `真实正文变化及禁止的 ${kind} 混合输入。` });
        const changes = structuredClone(proposed.input.changes), graph = changes.graph;
        const current = proposed.before.semantic;
        if (kind === "cross-file" || kind === "upper-body") {
          const id = kind === "cross-file" ? plans[0]!.root : fixture.modules[0]!.responsibility;
          const chunk = current.chunks.find((entry) => entry.id === id)!;
          changes.decisions.push({ id, action: "modify", before: e2SourceRef(current, id), content: `${chunk.content}\n跨范围正文。\n`, reason: "不得以既有TDD正文例外修改其它文件" });
        } else if (kind === "add") {
          const id = `${implementation.root}:new_internal`;
          changes.decisions.push(e2AddDecision(id, implementation.file, e2TddChunk(id, "新增内部设计", "此处不是根和TEST既有正文演进。"), implementation.root, "明确新增必须走普通影响判定"));
          graph.nodes.set.push(e2Node(id, implementation.file, "tdd", implementation.root, "responsibility"));
        } else if (kind === "delete") {
          changes.decisions.push({ id: implementation.test, action: "delete", before: e2SourceRef(current, implementation.test),
            reason: "删除原单元TEST不能冒充正文演进" });
          graph.nodes.remove.push(implementation.test);
          graph.testCoverage.removeTests.push(implementation.test);
        } else if (kind === "node") {
          const chunk = current.chunks.find((entry) => entry.id === implementation.root)!;
          graph.nodes.set.push(e2Node(chunk.id, chunk.file, chunk.layer, chunk.containingChunk, chunk.role));
        } else if (kind === "artifact") {
          graph.artifactBindings.set.push({ tdd: implementation.file, owner: implementation.root, target: "src/redirected-body-revision.ts" });
        } else if (kind === "coverage" || kind === "runs") {
          const coverage = structuredClone(current.testCoverage.find((entry) => entry.test === implementation.test)!);
          if (kind === "coverage") coverage.subjects.push(fixture.modules.at(-1)!.test);
          else coverage.requiredRuns[0] = { ...coverage.requiredRuns[0]!, id: "replacement_body_revision_run" };
          graph.testCoverage.set.push(coverage);
        } else if (kind === "depends-on") {
          graph.add.push({ src: fixture.modules.at(-1)!.responsibility, dst: fixture.modules.at(-1)!.test, rel: "depends_on" });
        } else if (kind === "interface") {
          graph.interfaceExports.set.push({ boundary: fixture.modules[0]!.responsibility, symbol: "bodyRevisionContract",
            definition: implementation.root, implementation: implementation.root });
        } else graph.dependencyUses.set.push({ consumer: implementation.root, provider: plans[0]!.root,
          symbols: ["foreignDependency"], boundaryConsumer: fixture.modules.at(-1)!.responsibility,
          boundaryProvider: fixture.modules[0]!.responsibility });
        const before = e4BirthImage(fixture);
        const result = await applyLayerDecision({ ...proposed.input, changes });
        console.info(JSON.stringify({ tddRevisionNegative: kind, ok: result.ok, ...(result.ok ? {} : { code: result.code, error: result.error }) }));
        if (kind === "cross-file" || kind === "upper-body") {
          const rejected = e2Failure(result, "SPEC_INVALID");
          expect(rejected.details?.effect ?? "none", kind).toBe("none");
          expect(e4BirthImage(fixture), kind).toEqual(before);
          continue;
        }
        if (!result.ok) {
          if (kind === "node") {
            expect(result.code).toBe("MUTATION_CONFLICT");
            expect(result.error).toBe(`Unchanged node fact ${implementation.root} must not be recreated.`);
          } else if (kind === "artifact") {
            expect(result.code).toBe("MUTATION_CONFLICT");
            expect(result.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ field: "changes.graph.artifactBindings" })]));
          } else expect(["SPEC_INVALID", "DEPENDENCY_INVALID", "INTERFACE_MISSING", "PHASE_NOT_OPEN", "IMPACT_UNRESOLVED", "MUTATION_CONFLICT"]).toContain(result.code);
          expect(result.details?.effect ?? "none", kind).toBe("none");
          expect(e4BirthImage(fixture), kind).toEqual(before);
        } else {
          expect(result.data.pending.filter((issue) => issue.code === "IMPACT_PENDING"), kind).toEqual([]);
          const accepted = await e4BirthSnapshot(fixture);
          expect(accepted.semantic.chunks.find(({ id }) => id === implementation.root)?.content).toBe(changes.decisions[0]?.action === "modify" ? changes.decisions[0].content : undefined);
          await e2ExpectFsdUnchanged(fixture, current);
          await e4AcceptUnchangedFiles(fixture, plans);
          expect(await c21Impacts(fixture), kind).toEqual([]);
          await confirmChangedBirthDesign(fixture, fixture.modules.length - 1, "继续核对混合提案：" + kind);
        }
      }
    });
  });

  it("records a TEST coverage revision and restoration without adding an FSD obligation", { timeout: 180_000 }, async () => {
    await harness.run(async (ready) => {
      const { fixture, plans } = ready, leafTest = plans[1]!, implementation = plans.at(-1)!;
      const addedImplementation = await e6AdditionalImplementation({ ...fixture, modules: [fixture.modules[1]!] }, 4);
      await e4ApplyBirth(fixture, addedImplementation);
      plans.splice(plans.length - 1, 0, addedImplementation);
      const initial = await e4BirthSnapshot(fixture);
      const originalCoverage = structuredClone(initial.semantic.testCoverage.find((entry) => entry.test === leafTest.test)!);
      const alteredCoverage = { ...originalCoverage, subjects: [...originalCoverage.subjects, fixture.modules[1]!.test] };
      const applyCoverage = async (coverage: Specs.TestCoverage, label: string) => {
        const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request, scope: leafTest.scope }), label);
        expect(discussion.input.requiredDecisions).toEqual([leafTest.root]);
        const graph = e2EmptyGraphDelta(); graph.testCoverage.set.push(coverage);
        return e2Data(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
          contextToken: discussion.contextToken, changes: { graph, decisions: [] } }), label);
      };
      await applyCoverage(alteredCoverage, "actual earlier coverage design change");
      const changed = await e4BirthSnapshot(fixture);
      expect(changed.semantic.documents).toEqual(initial.semantic.documents);
      expect(changed.semantic.edges).toEqual(initial.semantic.edges);
      expect(changed.semantic.testCoverage.find((entry) => entry.test === leafTest.test)).toEqual({
        ...alteredCoverage, subjects: [...alteredCoverage.subjects].sort(),
      });
      expect(await c21Impacts(fixture)).toEqual([]);
      const restorationSource = await e6AdditionalImplementation({ ...fixture, modules: [fixture.modules[1]!] }, 5);
      await e4ApplyBirth(fixture, restorationSource);
      plans.splice(plans.length - 1, 0, restorationSource);
      const beforeRestoration = await e4BirthSnapshot(fixture);
      await applyCoverage(originalCoverage, "real explicit coverage restoration");
      const restored = await e4BirthSnapshot(fixture);
      expect(restored.semantic.edges).toEqual(beforeRestoration.semantic.edges);
      expect(restored.semantic.artifacts).toEqual(beforeRestoration.semantic.artifacts);
      expect(restored.semantic.testCoverage.find(({ test }) => test === leafTest.test)).toEqual(originalCoverage);
      expect(restored.semantic.testCoverage.filter(({ test }) => test !== leafTest.test))
        .toEqual(beforeRestoration.semantic.testCoverage.filter(({ test }) => test !== leafTest.test));
      expect(restored.history!.batches.length).toBe(initial.history!.batches.length + 3);
      await confirmChangedBirthDesign(fixture, 1, "为覆盖恢复后的实现修订建立有效设计来源。");
      const proposed = await e4RevisionInput(ready, { [implementation.root]: "覆盖恢复后的完整根设计。" });
      const result = e2Data(await applyLayerDecision(proposed.input), "body revision after a recorded coverage restoration");
      await e4ExpectAppliedRevision(ready, proposed, result);
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm TDD after coverage restoration").phase).toBe("tdd-confirm");
    });
  });

});

// Origin continuation uses complete ordinary source/history and the current layer.
async function e6Trace<T>(_fixture: E4BirthFixture, _label: string, _input: unknown, work: () => Promise<T>): Promise<T> {
  return work();
}

async function e6Birth(fixture: E4BirthFixture, plan: E4BirthPlan): ReturnType<typeof e4ApplyBirth> {
  return e6Trace(fixture, "birth", plan, () => e4ApplyBirth(fixture, plan));
}

async function e6Confirm(fixture: E4BirthFixture, input: Parameters<typeof confirmLayer>[0]): ReturnType<typeof confirmLayer> {
  return e6Trace(fixture, `confirm ${input.layer}`, input, () => confirmLayer(input));
}

async function e6Reopen(fixture: E4BirthFixture, input: Parameters<typeof reopenLayer>[0]): ReturnType<typeof reopenLayer> {
  return e6Trace(fixture, `reopen ${input.layer}`, input, () => reopenLayer(input));
}

function e6ProtectedImage(fixture: E4BirthFixture) {
  return e4BirthImage(fixture);
}

function e6Origin(snapshot: Specs.Snapshot, file: string) {
  const origins = snapshot.continuation?.origins.filter((origin) => origin.file === file) ?? [];
  expect(origins).toHaveLength(1);
  const origin = origins[0]!, slice = snapshot.retiring.find((entry) => entry.id === origin.sourceSliceId);
  const document = slice?.documents.find((entry) => entry.file === file);
  if (slice === undefined || document === undefined) throw new Error("Actual origin lost its complete original document");
  const chunks = slice.chunks.filter((entry) => entry.file === file);
  expect(document.sha256).toBe(origin.documentSha256); expect(e2Sha256(document.content)).toBe(origin.documentSha256);
  expect(slice.sourceRevision).toBe(origin.sourceRevision); expect(document.version).toEqual(origin.sourceVersion);
  expect(snapshot.chunks.some((chunk) => chunks.some((original) => original.id === chunk.id))).toBe(false);
  return { origin, slice, document, chunks };
}

function e6OriginDecision(before: Specs.Snapshot, plan: E4BirthPlan, action: "retain" | "modify" | "delete",
  graph = e2EmptyGraphDelta()): Specs.ChangeSet {
  const source = e6Origin(before, plan.file);
  return { graph, continuation: { originId: source.origin.id, action },
    decisions: source.document.chunks.map((range): Specs.Decision => {
      const original = source.chunks.find((chunk) => chunk.id === range.id)!;
      const common = { id: range.id, before: { file: plan.file, documentSha256: source.document.sha256, range },
        reason: "按保存的旧来源读取原决定" };
      if (action === "delete") return { ...common, action: "delete" };
      if (action === "retain") return { ...common, action: "keep" };
      return { ...common, action: "modify", content: `${original.content}\n原有身份下的历史细化。\n` };
    }) };
}

function e6ArchivedSnapshot(before: Specs.MutationSnapshot, changes: Specs.ChangeSet, layer: Protocol.Layer): Specs.MutationSnapshot {
  const projection = e2Data(e2HistoricalChange(before, changes, layer), "read exact archived design transition");
  expect(projection.report.passed, JSON.stringify(projection.report.issues)).toBe(true);
  return projection.after;
}

async function e6AcceptUnchangedTdds(fixture: E4BirthFixture): Promise<void> {
  const current = await e4BirthSnapshot(fixture);
  const files = current.semantic.documents.filter((document) => document.file.startsWith("tdd/")).map((document) => document.file).sort().reverse();
  for (const file of files) {
    const snapshot = await e4BirthSnapshot(fixture), root = snapshot.semantic.chunks.find((chunk) => chunk.file === file && chunk.role === "root")!;
    const parents = snapshot.semantic.edges.filter((edge) => edge.rel === "details" && edge.dst === root.id);
    expect(parents).toHaveLength(1);
    await c21DecideFile({ fixture, layer: "tdd", scope: { kind: "tdd", file, parent: parents[0]!.src } });
  }
  const pending = await c21Impacts(fixture), after = await e4BirthSnapshot(fixture);
  const sameFileTests = new Map<string, string>();
  for (const issue of pending.filter((entry) => entry.code === "IMPACT_PENDING" && entry.chunk !== undefined)) {
    const chunk = after.semantic.chunks.find((entry) => entry.id === issue.chunk);
    if (chunk?.layer !== "tdd" || chunk.role !== "test") continue;
    sameFileTests.set(chunk.file, chunk.id);
  }
  const beforeDocuments = after.semantic.documents, beforeGraph = after.semantic.edges;
  for (const [file] of [...sameFileTests].sort(([a], [b]) => a.localeCompare(b))) {
    const now = await e4BirthSnapshot(fixture), root = now.semantic.chunks.find((chunk) => chunk.file === file && chunk.role === "root")!;
    const parent = now.semantic.edges.find((edge) => edge.rel === "details" && edge.dst === root.id)!.src;
    const kept = await c21DecideFile({ fixture, layer: "tdd", scope: { kind: "tdd", file, parent } });
    expect(kept.input.changes.decisions).toEqual([]);
  }
  const closed = await e4BirthSnapshot(fixture); expect(closed.semantic.documents).toEqual(beforeDocuments); expect(closed.semantic.edges).toEqual(beforeGraph);
}

async function e6ArchivedFsdIsolation(fixture: E4BirthFixture, detached: E4BirthPlan[]) {
  await confirmChangedBirthDesign(fixture, fixture.modules.length - 1, "核对所有待分离文件的真实上层设计依据。");
  const initial = await e4BirthSnapshot(fixture);
  for (const plan of detached) {
    const edge = initial.semantic.edges.find((item) => item.rel === "details" && item.dst === plan.root);
    if (edge === undefined) throw new Error("Missing real structural owner for rejection");
    const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request,
      scope: plan.scope }), "discuss the TDD whose only details edge is selected");
    const graph = e2EmptyGraphDelta(); graph.remove.push(edge);
    const candidate = e4BirthImage(fixture), pending = await c21Impacts(fixture);
    const root = initial.semantic.chunks.find((chunk) => chunk.id === plan.root)!;
    const validEdit = e2SparseDecisions({ discussion, snapshot: initial.semantic,
      modifications: { [plan.root]: `${root.content}\n保留该文件并明确原有设计边界。\n` } });
    for (const decisions of [[], validEdit]) {
      const failure = e2Failure(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
        contextToken: discussion.contextToken, changes: { graph, decisions } }), "SPEC_INVALID");
      expect(failure.details?.effect ?? "none").toBe("none");
      expect(failure.details?.issues).toContainEqual(expect.objectContaining({ file: plan.file, field: "changes.graph" }));
      expect(e4BirthImage(fixture)).toEqual(candidate);
      expect(await c21Impacts(fixture)).toEqual(pending);
    }
  }
  e2Data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "open the FSD to observe its actual source before reading history");
  const before = await e4BirthSnapshot(fixture);
  const graph = e2EmptyGraphDelta();
  for (const plan of detached) {
    const parent = before.semantic.edges.find((edge) => edge.rel === "details" && edge.dst === plan.root)?.src;
    if (parent === undefined) throw new Error("Retiring fixture lost its real original parent");
    graph.remove.push({ src: parent, dst: plan.root, rel: "details" });
  }
  const bytes = e4BirthImage(fixture);
  const snapshot = e6ArchivedSnapshot(before, { graph, decisions: [] }, "fsd");
  for (const plan of detached) {
    const source = e6Origin(snapshot.semantic, plan.file);
    expect(source.document.content).toBe(before.semantic.documents.find((document) => document.file === plan.file)?.content);
    expect(source.slice.edges).toEqual(expect.arrayContaining(graph.remove.filter((edge) => edge.dst === plan.root)));
  }
  expect(e4BirthImage(fixture)).toEqual(bytes);
  return { before, snapshot };
}

function e6ArchivedReentry(before: Specs.MutationSnapshot, plan: E4BirthPlan, parent: E4BirthModule,
  action: "retain" | "modify", restoreOriginalCoverage = false): Specs.ChangeSet {
  const source = e6Origin(before.semantic, plan.file), graph = e2EmptyGraphDelta();
  graph.nodes.set.push(...source.chunks.map(({ id, file, layer, containingChunk, role }) => e2Node(id, file, layer, containingChunk, role)));
  graph.add.push({ src: parent.test, dst: plan.root, rel: "details" });
  const binding = source.slice.artifacts.find((entry) => entry.tdd === plan.file && entry.owner === plan.root);
  if (binding === undefined) throw new Error("Missing original owner binding");
  graph.artifactBindings.set.push(binding);
  if (!restoreOriginalCoverage) {
    const unit = source.slice.testCoverage.find((entry) => entry.test === plan.test)!;
    const module = before.semantic.testCoverage.find((entry) => entry.test === parent.test)!;
    graph.testCoverage.set.push(unit, { ...structuredClone(module), testTdds: [...module.testTdds, plan.file].sort(),
      requiredRuns: [...module.requiredRuns, { id: "archived_parent_run", testTdd: plan.file, scenario: plan.test }] });
  }
  return e6OriginDecision(before.semantic, plan, action, graph);
}

async function e6AdditionalImplementation(fixture: E4BirthFixture, serial: number): Promise<E4BirthPlan> {
  const current = await e4BirthSnapshot(fixture), module = fixture.modules.at(-1)!;
  const root = `[TDD]-origin_engine_${serial}`, test = `${root}:TEST`, file = `tdd/${root}.md`, target = `src/origin-engine-${serial}.ts`;
  const moduleCoverage = current.semantic.testCoverage.find((entry) => entry.test === module.test)!;
  const graph = e2EmptyGraphDelta(); graph.nodes.set.push(e2Node(root, file, "tdd", null, "root"), e2Node(test, file, "tdd", root, "test"));
  graph.add.push({ src: module.responsibility, dst: root, rel: "details" }); graph.artifactBindings.set.push({ owner: root, tdd: file, target });
  graph.testCoverage.set.push({ ...structuredClone(moduleCoverage), unitTargets: [...moduleCoverage.unitTargets, test] },
    { test, kind: "unit", subjects: [root], testTdds: [moduleCoverage.testTdds[0]!], childTests: [], unitTargets: [],
      requiredRuns: [{ id: `origin_implementation_${serial}`, testTdd: moduleCoverage.testTdds[0]!, scenario: null }] });
  return { root, test, file, target, scope: { kind: "tdd", file, parent: module.responsibility }, changes: { graph, decisions: [
    e2AddDecision(root, file, e2TddChunk(root, "独立实现原来源", `target_file: ${target}\n稳定输入和错误恢复。`), null, "真实实现出生"),
    e2AddDecision(test, file, e2TddChunk(test, "独立实现TEST", [
      "1. 输入本实现的真实根、TEST、唯一制品绑定和已确认FSD职责，执行完整TDD讨论与提交，断言details归属唯一且模块unit_targets记录本TEST。",
      "2. 输入本文件完整pending-origin和已确认的替代职责，仅提交自己的unit覆盖后重入，断言原根、规格文件与制品目标保持，父模块自动恢复本unitTarget且不新增上层设计待办。",
      "3. 输入完整旧文件逐块delete决定，执行真实来源处置，断言原职责已退出current仍可沿原来源讨论、形成唯一退役义务，且FSD正文和原操作历史保持。",
    ].join("\n")), root, "真实unitTarget"),
  ] } };
}

describe("unit_model_manager | archived origin refinement", () => {
  it("preserves complete archived source bytes and restores same-parent TEST ownership in the historical view", { timeout: 180_000 }, async () => {
    await e4WithBirthFixture(1, async (fixture) => {
      const module = fixture.modules[0]!;
      const main = await e4TestBirthPlan(fixture, 0); await e6Birth(fixture, main);
      const detached = await e4TestBirthPlan(fixture, 0, 2); await e6Birth(fixture, detached);
      const implementation = await e6AdditionalImplementation(fixture, 1); await e6Birth(fixture, implementation);
      await e6AcceptUnchangedTdds(fixture);
      const { before, snapshot } = await e6ArchivedFsdIsolation(fixture, [detached, implementation]);
      const image = e4BirthImage(fixture);
      const source = e6Origin(snapshot.semantic, detached.file);
      const matching = e2Data(buildDiscussionInput({ request: fixture.request, before: snapshot.semantic, current: snapshot.semantic,
        scope: { kind: "tdd", file: detached.file, parent: module.test, originId: source.origin.id } }), "read archived discussion source");
      expect(matching.pendingOrigins).toContainEqual(source.origin);
      expect(matching.items.some((entry) => entry.view === "before" && entry.content === source.document.content)).toBe(true);
      const restored = e6ArchivedSnapshot(snapshot, e6ArchivedReentry(snapshot, detached, module, "retain", true), "tdd");
      const coverageBefore = before.semantic.testCoverage.find((entry) => entry.test === module.test)!;
      const coverageAfter = restored.semantic.testCoverage.find((entry) => entry.test === module.test)!;
      expect(coverageAfter.testTdds).toEqual(coverageBefore.testTdds);
      expect(coverageAfter.requiredRuns).toEqual(coverageBefore.requiredRuns);
      expect(restored.semantic.documents.find((entry) => entry.file === detached.file)?.content).toBe(source.document.content);

      const deleting = e6Origin(restored.semantic, implementation.file);
      const retired = e6ArchivedSnapshot(restored, e6OriginDecision(restored.semantic, implementation, "delete"), "tdd");
      expect(retired.semantic.continuation?.resolutions).toEqual(expect.arrayContaining([
        expect.objectContaining({ originId: deleting.origin.id, action: "delete" }),
      ]));
      const old = e2Data(resolveRetiringBeforeSnapshot({ snapshot: retired.semantic, tdd: implementation.file,
        target: implementation.target }), "read actual archived deletion basis");
      expect(old.documents.find((entry) => entry.file === implementation.file)?.content).toBe(deleting.document.content);
      expect(old.artifacts).toContainEqual({ owner: implementation.root, tdd: implementation.file, target: implementation.target });
      expect(retired.semantic.documents.filter((entry) => entry.file.startsWith("fsd/")))
        .toEqual(before.semantic.documents.filter((entry) => entry.file.startsWith("fsd/")));
      expect(e4BirthImage(fixture)).toEqual(image);
    });
  });

  it("reads a historical cross-parent TEST reentry with its exact target, source and appended run", { timeout: 180_000 }, async () => {
    await e4WithBirthFixture(2, async (fixture) => {
      const plans = await e4CompleteBirths(fixture);
      const root = fixture.modules[0]!, leaf = fixture.modules[1]!, detached = plans[1]!;
      const surviving = await e4TestBirthPlan(fixture, 1, 2);
      await e6Birth(fixture, surviving);
      await e6AcceptUnchangedTdds(fixture);
      const engine = plans.at(-1)!;
      const before = await e4BirthSnapshot(fixture);
      const engineCoverage = before.semantic.testCoverage.find((entry) => entry.test === engine.test)!;
      expect(engineCoverage.testTdds).toEqual([detached.file]);
      expect(engineCoverage.requiredRuns).toEqual([{ id: "birth_unit_engine", testTdd: detached.file, scenario: null }]);
      const detachedOwner = before.semantic.edges.find((entry) => entry.rel === "details" && entry.dst === detached.root)!;
      const truncated = e2EmptyGraphDelta(); truncated.remove.push(detachedOwner);
      const intact = e4BirthImage(fixture);
      const lostBinding = e2Failure(e2HistoricalChange(before, { graph: truncated, decisions: [] }, "fsd"), "DEPENDENCY_INVALID");
      expect(lostBinding.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ chunk: engine.test })]));
      expect(e4BirthImage(fixture)).toEqual(intact);

      const binding = { ...engineCoverage, testTdds: [surviving.file],
        requiredRuns: [{ id: "birth_unit_engine", testTdd: surviving.file, scenario: null }] };
      const graph = e2EmptyGraphDelta(); graph.testCoverage.set.push(binding);
      await confirmChangedBirthDesign(fixture, 1, "选择保留测试文件以承接已确认的实现验证。");
      await e2ReviewAndApply({ fixture, layer: "tdd", scope: engine.scope, changes: { graph, decisions: [] } });
      const rebound = await e4BirthSnapshot(fixture);
      expect(rebound.semantic.testCoverage.find((entry) => entry.test === engine.test)).toEqual(binding);
      expect(rebound.semantic.artifacts).toContainEqual({ owner: surviving.root, tdd: surviving.file, target: surviving.target });
      expect(rebound.semantic.edges).toContainEqual({ src: leaf.test, dst: surviving.root, rel: "details" });
      const { snapshot } = await e6ArchivedFsdIsolation(fixture, [detached]);
      expect(snapshot.semantic.testCoverage.find((entry) => entry.test === engine.test)).toEqual(binding);
      const image = e4BirthImage(fixture), source = e6Origin(snapshot.semantic, detached.file);
      const valid = e6ArchivedReentry(snapshot, detached, root, "modify");
      for (const fault of ["missing-continuation", "wrong-origin", "source-hash", "source-range", "partial-source",
        "old-id-add", "wrong-target"] as const) {
        const change = structuredClone(valid);
        if (fault === "missing-continuation") delete change.continuation;
        else if (fault === "wrong-origin") change.continuation!.originId = `po-${"0".repeat(64)}`;
        else if (fault === "partial-source") change.decisions.pop();
        else if (fault === "old-id-add") change.decisions[0] = e2AddDecision(detached.root, detached.file,
          source.chunks.find((chunk) => chunk.id === detached.root)!.content, null, "不把原身份伪装成新块");
        else if (fault === "wrong-target") change.graph.artifactBindings.set[0]!.target = "tests/foreign-target.test.ts";
        else {
          const old = change.decisions[0]!;
          if (old.action === "add") throw new Error("Archived modification must bind a real before source");
          if (fault === "source-hash") old.before.documentSha256 = "0".repeat(64);
          else old.before.range.sha256 = "0".repeat(64);
        }
        const rejected = e2HistoricalChange(snapshot, change, "tdd");
        expect(rejected.ok && rejected.data.report.passed, fault).toBe(false);
        expect(e4BirthImage(fixture), fault).toEqual(image);
      }
      const repeatedSource = structuredClone(valid);
      repeatedSource.decisions.push(structuredClone(repeatedSource.decisions.find((decision) => decision.id === detached.root)!));
      const duplicateDecision = e2Failure(e2HistoricalChange(snapshot, repeatedSource, "tdd"), "SOURCE_INVALID");
      expect(duplicateDecision.error).toContain(`duplicate id ${detached.root}`);
      expect(e4BirthImage(fixture)).toEqual(image);

      const repeatedRun = structuredClone(valid);
      const coverage = repeatedRun.graph.testCoverage.set.find((entry) => entry.test === root.test)!;
      coverage.requiredRuns.at(-1)!.id = coverage.requiredRuns[0]!.id;
      const duplicateRun = e2HistoricalChange(snapshot, repeatedRun, "tdd");
      expect(duplicateRun.ok && duplicateRun.data.report.passed).toBe(false);
      expect(e4BirthImage(fixture)).toEqual(image);

      expect(valid.decisions.map((decision) => decision.id).sort()).toEqual([detached.root, detached.test].sort());
      const restored = e6ArchivedSnapshot(snapshot, valid, "tdd");
      expect(restored.semantic.continuation?.origins.some((entry) => entry.id === source.origin.id)).toBe(false);
      expect(restored.semantic.edges).toContainEqual({ src: root.test, dst: detached.root, rel: "details" });
      expect(restored.semantic.edges).not.toContainEqual({ src: leaf.test, dst: detached.root, rel: "details" });
      expect(restored.semantic.artifacts).toContainEqual({ owner: detached.root, tdd: detached.file, target: detached.target });
      const rootCoverage = snapshot.semantic.testCoverage.find((entry) => entry.test === root.test)!;
      const restoredCoverage = restored.semantic.testCoverage.find((entry) => entry.test === root.test)!;
      expect(restoredCoverage.testTdds).toEqual([...rootCoverage.testTdds, detached.file].sort());
      expect(restoredCoverage.requiredRuns).toHaveLength(rootCoverage.requiredRuns.length + 1);
      expect(restoredCoverage.requiredRuns).toEqual(expect.arrayContaining([
        ...rootCoverage.requiredRuns,
        { id: "archived_parent_run", testTdd: detached.file, scenario: detached.test },
      ]));
      expect(restored.semantic.testCoverage.find((entry) => entry.test === engine.test)).toEqual(binding);
      expect(restored.semantic.testCoverage.find((entry) => entry.test === leaf.test))
        .toEqual(snapshot.semantic.testCoverage.find((entry) => entry.test === leaf.test));
      expect(e4BirthImage(fixture)).toEqual(image);
    });
  });
});

async function e7TestBirthPlan(fixture: E4BirthFixture, index: number): Promise<E4BirthPlan> {
  const plan = await e4TestBirthPlan(fixture, index);
  const current = await e4BirthSnapshot(fixture), module = fixture.modules[index]!;
  const coverage = plan.changes.graph.testCoverage.set.find((entry) => entry.test === module.test)!;
  if (!current.semantic.testCoverage.some((entry) => entry.test === module.test)) {
    const subjects = current.semantic.chunks.filter((chunk) =>
      chunk.layer === "fsd" && chunk.file === module.file && chunk.role === "responsibility").map((chunk) => chunk.id);
    const childTests = new Set<string>(), unitTargets = new Set<string>();
    for (const edge of current.semantic.edges) {
      if (!subjects.includes(edge.src) || (edge.rel !== "decomposes" && edge.rel !== "details")) continue;
      const root = current.semantic.chunks.find((chunk) => chunk.id === edge.dst);
      const layer = edge.rel === "decomposes" ? "fsd" : "tdd";
      if (root === undefined || root.layer !== layer || root.role !== "root") throw new Error("E7 actual module edge has no real root");
      const tests = current.semantic.chunks.filter((chunk) => chunk.layer === layer &&
        chunk.file === root.file && chunk.role === "test" && chunk.containingChunk === root.id);
      if (tests.length !== 1) throw new Error("E7 actual child has no unique own TEST");
      (layer === "fsd" ? childTests : unitTargets).add(tests[0]!.id);
    }
    coverage.subjects = subjects;
    coverage.childTests = [...childTests];
    coverage.unitTargets = [...unitTargets];
  }
  // This regression submits canonical ordering; equivalent unsorted caller
  // coverage remains a separate contract boundary, not an invalid-user claim.
  for (const entry of plan.changes.graph.testCoverage.set) {
    for (const field of ["subjects", "childTests", "unitTargets", "testTdds"] as const) entry[field].sort();
    entry.requiredRuns.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  }
  return plan;
}

async function e7WithSiblingFixture(work: (fixture: E4BirthFixture) => Promise<void>,
  options: { emptyInterfaces?: boolean; secondaryRequirement?: Protocol.ChunkId } = {}): Promise<void> {
  if (e4BirthFixtureActive || e4BirthFixtureTimedOut) throw new Error("An earlier birth fixture is still active");
  e4BirthFixtureActive = true;
  const temp = fs.realpathSync(os.tmpdir());
  const base = fs.mkdtempSync(path.join(temp, "ait-new-model-birth-"));
  const home = path.join(base, "home"), cwd = path.join(base, "project 空格");
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  const template = path.join(home, "git-template"); fs.mkdirSync(template);
  const overrides: Record<string, string> = {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_TEMPLATE_DIR: template,
    GIT_AUTHOR_NAME: "birth fixture", GIT_AUTHOR_EMAIL: "birth@localhost",
    GIT_COMMITTER_NAME: "birth fixture", GIT_COMMITTER_EMAIL: "birth@localhost",
  };
  const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS",
    "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"];
  const previous = new Map([...Object.keys(overrides), ...cleared].map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides); for (const key of cleared) delete process.env[key];
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof import("node:os");
  const homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home); syncBuiltinESMExports();
  let completed = false;
  try {
    const docsRoot = path.join(cwd, "project-docs", "docs"), metaRoot = path.join(cwd, "project-docs", ".meta");
    fs.mkdirSync(docsRoot, { recursive: true }); fs.mkdirSync(metaRoot, { recursive: true });
    const project = { cwd, docsRoot, metaRoot };
    const root = { cwd, root: path.dirname(docsRoot), docs: docsRoot, meta: metaRoot };
    await e2InitializeGraph(project, "ait-specgraph/1");
    fs.writeFileSync(path.join(cwd, ".gitignore"), "project-docs/\n");
    fs.writeFileSync(path.join(cwd, "unrelated.bin"), Buffer.from([0, 255, 7, 13, 10]));
    e2InitRepository(root.root); e2CommitAll(root.root, "birth specification baseline");
    e2InitRepository(cwd); e2CommitAll(cwd, "birth host baseline");
    e2Data(await openVersion({ project, version: E2_VERSION, title: "recursive birth" }), "birth real openVersion");
    const fixture: E2Fixture = { root, project, version: E2_VERSION, request: E2_REQUEST };
    const { secondaryRequirement } = options;
    if (secondaryRequirement === undefined) await e2CreatePrdAndConfirm(fixture);
    else {
      const prd = e2PrdChanges();
      prd.graph.nodes.set.push(e2Node(secondaryRequirement, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
      prd.decisions.push(e2AddDecision(secondaryRequirement, E2_PRD_FILE,
        e2PrdRequirementContent("独立验收模块职责和输入边界。").replaceAll(E2_PRD_REQUIREMENT, secondaryRequirement),
        E2_PRD_REQUIREMENT, "确立独立可追溯的结构来源"));
      await e2ReviewAndApply({ fixture, layer: "prd", scope: { kind: "prd", file: E2_PRD_FILE }, changes: prd });
      expect(e2Data(await confirmLayer({ project, layer: "prd" }), "confirm both sibling fixture requirements").phase).toBe("prd-confirm");
    }
    const rootModule: E4BirthModule = { key: "level_0", root: "[FSD]-birth_level_0", file: "fsd/[FSD]-birth_level_0.md",
      responsibility: "[FSD]-birth_level_0:child", test: "[FSD]-birth_level_0:TEST" };
    const alpha: E4BirthModule = { key: "level_1", root: "[FSD]-birth_level_0-child", file: "fsd/[FSD]-birth_level_0-child.md",
      responsibility: "[FSD]-birth_level_0-child:engine", test: "[FSD]-birth_level_0-child:TEST" };
    const beta: E4BirthModule = { key: "retained_beta", root: "[FSD]-birth_level_0-beta", file: "fsd/[FSD]-birth_level_0-beta.md",
      responsibility: "[FSD]-birth_level_0-beta:engine", test: "[FSD]-birth_level_0-beta:TEST" };
    const boundary = "[FSD]-birth_level_0:beta", modules = [rootModule, alpha, beta];
    // The root is planned with both sibling responsibilities before it has
    // any decomposition. Each child is then born through its real own scope.
    for (const [index, module] of [rootModule, alpha, beta].entries()) {
      const graph = e2EmptyGraphDelta();
      graph.nodes.set.push(e2Node(module.root, module.file, "fsd", null, "root"),
        e2Node(module.responsibility, module.file, "fsd", module.root, "responsibility"),
        e2Node(module.test, module.file, "fsd", module.root, "test"));
      const parent = index === 0 ? E2_PRD_ROOT : index === 1 ? rootModule.responsibility : boundary;
      if (index === 0) {
        graph.nodes.set.push(e2Node(boundary, module.file, "fsd", module.root, "responsibility"));
        graph.add.push({ src: E2_PRD_ROOT, dst: module.root, rel: "derives" },
          { src: E2_PRD_REQUIREMENT, dst: module.responsibility, rel: "derives" });
        if (secondaryRequirement !== undefined) graph.add.push({ src: secondaryRequirement, dst: module.responsibility, rel: "derives" });
      } else graph.add.push({ src: parent, dst: module.root, rel: "decomposes" });
      await e2ReviewAndApply({ fixture, layer: "fsd",
        scope: index === 0 ? { kind: "fsd", file: module.file, parent }
          : { kind: "decompose", file: module.file, childRoot: module.root, parent },
        changes: { graph, decisions: [
          e2AddDecision(module.root, module.file, e2FsdChunk(module.root, "真实模块", "保留完整模块和独立TEST边界。"), null, "建立实际模块根"),
          e2AddDecision(module.responsibility, module.file, e2FsdChunk(module.responsibility, "模块职责", "字符串请求返回异步字符串，非法输入拒绝并保持原请求恢复边界。",
            options.emptyInterfaces === true ? "" : `export function retainedSibling${index}(input: string): Promise<string>;`), module.root, "建立真实模块职责"),
          ...(index === 0 ? [e2AddDecision(boundary, module.file, e2FsdChunk(boundary, "Beta模块边界", "真实独立同级子模块，将通过完整来源决定是否退出。",
            options.emptyInterfaces === true ? "" : "export function retainedBetaBoundary(input: string): Promise<string>;"), module.responsibility, "从首次完整规划声明第二个子模块")] : []),
          e2AddDecision(module.test, module.file, e2FsdChunk(module.test, "TEST", "独立验收模块整体成功、拒绝和恢复。"), index === 0 ? boundary : module.responsibility, "建立真实模块TEST"),
        ] },
      });
    }
    for (const [module, parent] of [[beta, boundary], [alpha, rootModule.responsibility], [rootModule, E2_PRD_ROOT]] as const) {
      await c21DecideFile({ fixture, layer: "fsd", scope: module === rootModule ? { kind: "fsd", file: module.file, parent }
        : { kind: "decompose", file: module.file, childRoot: module.root, parent } });
    }
    const review = await e2ReviewContext(fixture);
    const confirmed = await confirmLayer({ project, layer: "fsd",
      ...(review.context.targets.length === 0 ? {} : { review: e4BirthReview(review.context) }),
    });
    expect(e2Data(confirmed, "birth real FSD confirm").phase).toBe("fsd-confirm");
    const acceptedFsd = e2Data(await readMutationSnapshot({ project, version: { kind: "version", id: fixture.version } }), "read confirmed FSD view");
    await work({ ...fixture, base, home, modules, acceptedFsd, acceptedEpochs: { ...e2ReadLedger(fixture).epochs } });
    completed = true;
  } catch (error) {
    console.error(JSON.stringify({ recursiveBirthFixture: base, retained: true, error: String(error) }));
    throw error;
  } finally {
    if (!e4BirthFixtureTimedOut) {
      homeSpy.mockRestore(); syncBuiltinESMExports();
      for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      e4BirthFixtureActive = false;
      if (completed) {
        const resolved = fs.realpathSync(base);
        if (path.dirname(resolved) !== temp || !path.basename(resolved).startsWith("ait-new-model-birth-")) throw new Error("Unsafe birth fixture cleanup");
        fs.rmSync(resolved, { recursive: true, force: true });
      }
    }
  }
}

describe("unit_model_manager | archived module sources", () => {
  it("blocks removing a live module boundary and reads the original module after a historical deletion", { timeout: 300_000 }, async () => {
    await e7WithSiblingFixture(async (fixture) => {
      const root = fixture.modules[0]!, alpha = fixture.modules[1]!, beta = fixture.modules[2]!;
      const boundary = `${root.root}:beta`, deletedIds = [boundary, beta.root, beta.responsibility, beta.test];
      const acceptedAlpha = (await e25Working(fixture)).acceptedFiles.find((entry) => entry.file === alpha.file)!;
      const alphaSource = e2Data(await readLayerSource({ project: fixture.project, version: fixture.version,
        source: acceptedAlpha.source }), "read related alpha design without the unrelated beta subtree");
      expect(alphaSource.documents.map((entry) => entry.file)).toEqual(expect.arrayContaining([E2_PRD_FILE, root.file, alpha.file]));
      expect(alphaSource.documents.map((entry) => entry.file)).not.toContain(beta.file);
      e2Data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "reopen the normal FSD workflow");
      const before = await e4BirthSnapshot(fixture);
      const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
        scope: { kind: "fsd", file: root.file, parent: E2_PRD_ROOT } }), "read current decomposed module identities");
      const historicalGraph = e2EmptyGraphDelta();
      historicalGraph.nodes.remove.push(boundary);
      const edge: Specs.Edge = { src: boundary, dst: beta.root, rel: "decomposes" };
      historicalGraph.remove.push(edge);
      const changes: Specs.ChangeSet = { graph: historicalGraph, decisions: [{ id: boundary, action: "delete",
        before: e2SourceRef(before.semantic, boundary), reason: "旧格式删除完整模块边界" }] };
      const graphOnly = e2EmptyGraphDelta(); graphOnly.remove.push(edge);
      const stable = e4BirthImage(fixture), pending = await c21Impacts(fixture);
      for (const invalid of [changes, { graph: graphOnly, decisions: [] }]) {
        const result = await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
          contextToken: discussion.contextToken, changes: invalid });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.details?.effect ?? "none").toBe("none");
        expect(e4BirthImage(fixture)).toEqual(stable);
        expect(await c21Impacts(fixture)).toEqual(pending);
      }
      const isolated = e6ArchivedSnapshot(before, changes, "fsd");
      const original = e6Origin(isolated.semantic, beta.file);
      expect(original.slice.edges).toContainEqual(edge);
      expect(original.document.content).toBe(before.semantic.documents.find((entry) => entry.file === beta.file)?.content);
      const archivedChanges: Specs.ChangeSet = { graph: e2EmptyGraphDelta(), continuation: { originId: original.origin.id, action: "delete" },
        decisions: original.document.chunks.map((range) => ({ id: range.id, action: "delete",
          before: { file: beta.file, documentSha256: original.document.sha256, range }, reason: "旧版处置原模块完整来源" })) };
      const settled = e6ArchivedSnapshot(isolated, archivedChanges, "fsd");
      expect(settled.semantic.chunks.filter((chunk) => deletedIds.includes(chunk.id))).toEqual([]);
      expect(settled.semantic.continuation?.origins.filter((origin) => origin.layer === "fsd")).toEqual([]);
      const reread = e6ArchivedSnapshot(settled, { graph: e2EmptyGraphDelta(), decisions: [] }, "fsd");
      expect(reread.semantic.documents).toEqual(settled.semantic.documents);
      expect(reread.semantic.continuation).toEqual(settled.semantic.continuation);
      expect(reread.history?.batches.slice(0, settled.history!.batches.length)).toEqual(settled.history!.batches);
      expect(e4BirthImage(fixture)).toEqual(stable);
    });
  });
});

describe("unit_model_manager | E5 empty interface review writer", () => {
  it("confirms and rereads an empty-interface FSD without empty evidence and requires a fresh review after a real interface appears", { timeout: 300_000 }, async () => {
    await e7WithSiblingFixture(async (fixture) => {
      const root = fixture.modules[0]!;
      const accepted = await e2ReviewContext(fixture);
      expect(accepted.context.targets).toEqual([]);
      expect(e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "E8 actual empty-interface review reader").records).toEqual([]);
      expect(e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "E8 actual confirmed empty-interface state"))
        .toMatchObject({ phase: "fsd-confirm", interfaceReview: { state: "valid" } });
      const born = await e7TestBirthPlan(fixture, 0);
      await e6Birth(fixture, born);
      const bornCurrent = await e4BirthSnapshot(fixture);
      expect(bornCurrent.semantic.chunks.some((chunk) => chunk.id === born.root)).toBe(true);
      expect(e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "E8 empty review stays readable after actual TDD birth").records).toEqual([]);

      await confirmChangedRequirement(fixture, "新增可独立审阅的非空接口要求");
      await c21DecideFile({ fixture, layer: "fsd", scope: { kind: "fsd", file: root.file, parent: E2_PRD_ROOT },
        append: {
          [root.responsibility]: "export function newE8Interface(input: string): Promise<string>;",
        } });
      for (const module of fixture.modules.slice(1)) {
        const current = await e4BirthSnapshot(fixture);
        const parent = current.semantic.edges.find((edge) => edge.rel === "decomposes" && edge.dst === module.root)!.src;
        await c21DecideFile({ fixture, layer: "fsd", scope: { kind: "decompose", file: module.file, childRoot: module.root, parent } });
      }
      await c21DecideFile({ fixture, layer: "fsd", scope: { kind: "fsd", file: root.file, parent: E2_PRD_ROOT } });
      const review = await e2ReviewContext(fixture);
      expect(review.context.targets.map((target) => target.target_chunk)).toContain(root.responsibility);
      const protectedBefore = e6ProtectedImage(fixture);
      const absent = e2Failure(await e6Confirm(fixture, { project: fixture.project, layer: "fsd" }), "INTERFACE_REVIEW_REQUIRED");
      expect(absent.details?.effect).toBe("none");
      expect(e6ProtectedImage(fixture)).toEqual(protectedBefore);
      const empty = e2Failure(await e6Confirm(fixture, { project: fixture.project, layer: "fsd", review: {
        protocol: "interface-review/1", mutationId: e2ChangeId("e8-empty-review"), requestFingerprint: review.context.request_fingerprint,
        reviewer: { kind: "model", identity: "e8-empty-review-negative" }, items: [],
      } }), "INTERFACE_REVIEW_REQUIRED");
      expect(empty.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "INTERFACE_REVIEW_TARGET_MISSING", chunk: root.responsibility })]));
      expect(e6ProtectedImage(fixture)).toEqual(protectedBefore);
      const confirmed = e2Data(await e6Confirm(fixture, { project: fixture.project, layer: "fsd", review: e4BirthReview(review.context) }), "E8 actual new interface has complete fresh review");
      expect(confirmed.interfaceReview?.state).toBe("valid");
      const records = e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "E8 actual nonempty fresh review remains readable");
      expect(records.records).toHaveLength(review.context.targets.length);
    }, { emptyInterfaces: true });
  });
});

describe("unit_model_manager | first TEST birth and coverage order", () => {
  it("confirms real TEST births with permuted coverage sets without reopening the accepted FSD", { timeout: 600_000 }, async () => {
    await e7WithSiblingFixture(async (fixture) => {
      const root = fixture.modules[0]!, alpha = fixture.modules[1]!, beta = fixture.modules[2]!;
      const accepted = await e4BirthSnapshot(fixture);
      expect(accepted.semantic.chunks.some((chunk) => chunk.layer === "tdd")).toBe(false);
      expect((await c21Impacts(fixture)).filter((issue) => issue.chunk?.startsWith("[FSD]"))).toEqual([]);
      const oldHistory = structuredClone((await e4BirthSnapshot(fixture)).history!.batches);
      const acceptedEpochs = { ...e2ReadLedger(fixture).epochs };
      const acceptedFsdDocuments = accepted.semantic.documents.filter((document) => document.file.startsWith("fsd/"));
      const acceptedFsdChunks = accepted.semantic.chunks.filter((chunk) => chunk.layer === "fsd");
      const acceptedFsdEdges = accepted.semantic.edges.filter((edge) => !edge.dst.startsWith("[TDD]-"));
      const expectNoNewUpper = async (applied: E2ReviewApply) => {
        expect(applied.applied.pending.filter((issue) => issue.code === "IMPACT_PENDING" && issue.chunk?.startsWith("[FSD]"))).toEqual([]);
        expect((await c21Impacts(fixture)).filter((issue) => issue.code === "IMPACT_PENDING" && issue.chunk?.startsWith("[FSD]"))).toEqual([]);
        const current = await e4BirthSnapshot(fixture);
        expect(current.semantic.documents.filter((document) => document.file.startsWith("fsd/"))).toEqual(acceptedFsdDocuments);
        expect(current.semantic.chunks.filter((chunk) => chunk.layer === "fsd")).toEqual(acceptedFsdChunks);
        expect(current.semantic.edges.filter((edge) => !edge.dst.startsWith("[TDD]-"))).toEqual(acceptedFsdEdges);
      };
      const first = await e7TestBirthPlan(fixture, 0), firstCoverage = first.changes.graph.testCoverage.set.find((coverage) => coverage.kind === "module")!;
      expect(firstCoverage.requiredRuns).toHaveLength(2);
      firstCoverage.requiredRuns.reverse();
      const firstApplied = await e6Birth(fixture, first);
      await expectNoNewUpper(firstApplied);
      const firstState = await e4BirthSnapshot(fixture), firstCoverageStored = firstState.semantic.testCoverage.find((coverage) => coverage.test === root.test)!;
      expect(firstCoverageStored.requiredRuns.map((run) => run.id)).toEqual(firstCoverage.requiredRuns.map((run) => run.id).sort());
      expectAcceptedTddBirth(fixture, first, accepted, firstState, firstApplied.applied);
      expect(firstCoverageStored).toMatchObject({
        subjects: [root.responsibility, root.root + ":beta"].sort(), childTests: [alpha.test, beta.test].sort(),
      });
      const second = await e4TestBirthPlan(fixture, 0, 2), secondCoverage = second.changes.graph.testCoverage.set.find((coverage) => coverage.kind === "module")!;
      expect(secondCoverage.testTdds).toHaveLength(2); expect(secondCoverage.requiredRuns).toHaveLength(3);
      secondCoverage.testTdds.reverse(); secondCoverage.requiredRuns.reverse();
      await expectNoNewUpper(await e6Birth(fixture, second));
      const alphaTest = await e7TestBirthPlan(fixture, 1); await expectNoNewUpper(await e6Birth(fixture, alphaTest));
      const betaTest = await e7TestBirthPlan(fixture, 2); await expectNoNewUpper(await e6Birth(fixture, betaTest));
      const implementation = await e4ImplementationBirthPlan({ ...fixture, modules: [alpha] });
      await expectNoNewUpper(await e6Birth(fixture, implementation));
      const betaImplementation = await e6AdditionalImplementation({ ...fixture, modules: [beta] }, 3);
      await expectNoNewUpper(await e6Birth(fixture, betaImplementation));
      const pending = await c21Impacts(fixture);
      expect([...new Set(pending.map(({ file }) => file))].sort()).toEqual([alphaTest.file, betaTest.file].sort());
      await e4AcceptUnchangedFiles(fixture, [first, second, alphaTest, betaTest, implementation, betaImplementation]);
      expect(await c21Impacts(fixture)).toEqual([]);
      expect(e2Data(await e6Confirm(fixture, { project: fixture.project, layer: "tdd" }), "E9 real complete TDD confirmation without upper reopen").phase).toBe("tdd-confirm");
      expect((await e4BirthSnapshot(fixture)).history!.batches.slice(0, oldHistory.length)).toEqual(oldHistory);
      expect(e2ReadLedger(fixture).epochs.fsd).toBe(acceptedEpochs.fsd);
      const final = await e4BirthSnapshot(fixture);
      expect(final.semantic.documents.filter((document) => document.file.startsWith("fsd/"))).toEqual(acceptedFsdDocuments);
      expect(final.semantic.continuation?.origins ?? []).toEqual([]);
    });
  });
});

// v0.28 uses the existing lifecycle and evidence owners for every accepted fixture.
async function v028Current(fixture: E2Fixture): Promise<Specs.MutationSnapshot> {
  return e2Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: fixture.version } }), "v028 complete current facts");
}

async function v028ReviewLedger(fixture: E2Fixture) {
  return e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }),
    "v028 actual review ledger");
}

async function v028ExpectValidReview(fixture: E2Fixture, expected: Awaited<ReturnType<typeof v028ReviewLedger>>,
  original: InterfaceReviewContext): Promise<void> {
  const ledger = await v028ReviewLedger(fixture);
  expect(ledger).toEqual(expected);
  const existing = e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }),
    "v028 decode original source-bound review").records;
  expect(e2Data(evaluateInterfaceReview({ context: original, existing }), "v028 evaluate retained review").status.state)
    .toBe("valid");
}

describe("unit_model_manager | v028_finite_apply", () => {
  it("resolves complete analysis once and applies one indexed TDD proposal while preserving reviewed FSD and source guards", { timeout: 120_000 }, async () => {
    await e4WithBirthFixture(1, async (fixture) => {
      const module = fixture.modules[0]!;
      const moduleTest = await e4TestBirthPlan(fixture, 0);
      await e4ApplyBirth(fixture, moduleTest);
      const implementation = await e4ImplementationBirthPlan(fixture);
      let reviewed = await e2ReviewContext(fixture), ledger = await v028ReviewLedger(fixture);
      let fsd = fixture.acceptedFsd;
      const sources = vi.spyOn(discussionSources, "selectDiscussionSourceFiles");
      const proposals = vi.spyOn(specProposals, "proposeSpecChange");
      const contexts = vi.spyOn(interfaceReviews, "buildInterfaceReviewContext");
      try {
        const scope = implementation.scope;
        const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd",
          request: fixture.request, scope }), "v028 analyze real implementation TDD");
        expect(sources.mock.calls.filter(([input]) => input.scope.file === scope.file)).toHaveLength(1);
        expect(sources.mock.calls.find(([input]) => input.scope.file === scope.file)?.[0]).toMatchObject({ scope });
        expect(discussion.input.complete).toBe(true);
        expect(discussion.input.request).toBe(fixture.request);
        e25ExpectDiscussionSource(discussion, "current", fsd.semantic, E2_PRD_REQUIREMENT);
        e25ExpectDiscussionSource(discussion, "current", fsd.semantic, module.responsibility);
        const beforeBirth = treeSnapshot(fixture.root);
        const missingTest = structuredClone(implementation.changes);
        missingTest.decisions = missingTest.decisions.filter((decision) => decision.id !== implementation.test);
        sources.mockClear();
        const omitted = e2Failure(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
          contextToken: discussion.contextToken, changes: missingTest }), "SPEC_INVALID");
        expect(omitted.details?.effect ?? "none").toBe("none");
        expect(sources).not.toHaveBeenCalled();
        expect(contexts).not.toHaveBeenCalled();
        expect(treeSnapshot(fixture.root)).toEqual(beforeBirth);
        proposals.mockClear();
        const born = e2Data(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
          contextToken: discussion.contextToken, changes: implementation.changes }), "apply actual complete TDD birth");
        expect(proposals).toHaveBeenCalledTimes(1);
        const implementationPath = "project-docs/versions/" + fixture.version + "/" + implementation.file;
        expect(proposals.mock.calls[0]![0].before).toMatchObject({ projection: "indexed/1",
          physical: expect.arrayContaining([{ path: implementationPath, before: { state: "absent" } }]),
        });
        expect(contexts).not.toHaveBeenCalled();
        expect(born.changed).toEqual(expect.arrayContaining([implementation.root, implementation.test]));
        await e4AcceptUnchangedFiles(fixture, [moduleTest, implementation]);
        expect(await c21Impacts(fixture)).toEqual([]);
        const afterBirth = await v028Current(fixture);
        expect(afterBirth.semantic.edges).toContainEqual({ src: module.responsibility, dst: implementation.root, rel: "details" });
        expect(afterBirth.semantic.artifacts).toContainEqual({ owner: implementation.root, tdd: implementation.file, target: implementation.target });
        expect(afterBirth.semantic.chunks.find((chunk) => chunk.id === implementation.root)?.content)
          .toContain("实现与稳定失败恢复。");
        expect(afterBirth.semantic.testCoverage.find((entry) => entry.test === module.test)).toMatchObject({
          testTdds: [moduleTest.file], unitTargets: [implementation.test],
        });
        expect(afterBirth.semantic.testCoverage.find((entry) => entry.test === implementation.test)).toMatchObject({
          kind: "unit", subjects: [implementation.root], testTdds: [moduleTest.file],
          requiredRuns: [{ id: "birth_unit_engine", testTdd: moduleTest.file, scenario: null }],
        });
        expect(afterBirth.semantic.testCoverage.find((entry) => entry.test === moduleTest.test)).toMatchObject({
          kind: "unit", subjects: [moduleTest.root], testTdds: [moduleTest.file],
        });
        await e2ExpectFsdUnchanged(fixture, fsd.semantic);
        await v028ExpectValidReview(fixture, ledger, reviewed.context);

        await confirmChangedBirthDesign(fixture, 0, "给现有实现提供新的确认依据。");
        const before = await v028Current(fixture);
        fsd = before;
        reviewed = await e2ReviewContext(fixture);
        ledger = await v028ReviewLedger(fixture);
        sources.mockClear(); contexts.mockClear();
        const next = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request, scope }),
          "v028 analyze existing complete TDD");
        expect(sources.mock.calls.filter(([input]) => input.scope.file === scope.file)).toHaveLength(1);
        e25ExpectDiscussionSource(next, "current", before.semantic, implementation.root);
        e25ExpectDiscussionSource(next, "current", before.semantic, implementation.test);
        expect(next.input.requiredDecisions).toContain(implementation.root);
        const oldRoot = before.semantic.chunks.find((chunk) => chunk.id === implementation.root)!;
        const changes: Specs.ChangeSet = { graph: e2EmptyGraphDelta(),
          decisions: e2SparseDecisions({ discussion: next, snapshot: before.semantic,
            modifications: { [implementation.root]: `${oldRoot.content}\n保留全部原设计并细化错误分支。\n` } }) };
        const input: ApplyLayerDecisionInput = { project: fixture.project, layer: "tdd", request: fixture.request,
          contextToken: next.contextToken, changes };
        const original = treeSnapshot(fixture.root);
        sources.mockClear();
        proposals.mockClear();
        const wrongSource = structuredClone(input);
        const decision = wrongSource.changes.decisions[0]!;
        if (decision.action === "add") throw new Error("Existing TDD must have a real before source");
        decision.before.documentSha256 = "0".repeat(64);
        for (const [label, rejected, code] of [
          ["wrong complete document source", wrongSource, "STALE_INPUT"],
          ["wrong signed token", { ...input, contextToken: `${input.contextToken.slice(0, -1)}${input.contextToken.endsWith("a") ? "b" : "a"}` }, "CONTEXT_TOKEN_INVALID"],
          ["previous accepted token", { ...input, contextToken: discussion.contextToken }, "CONTEXT_TOKEN_STALE"],
        ] as const) {
          proposals.mockClear();
          const failure = e2Failure(await applyLayerDecision(rejected), code);
          expect(failure.details?.effect ?? "none", label).toBe("none");
          expect(proposals, label).not.toHaveBeenCalled();
          expect(sources, label).not.toHaveBeenCalled();
          expect(contexts, label).not.toHaveBeenCalled();
          expect(treeSnapshot(fixture.root), label).toEqual(original);
        }
        sources.mockClear();
        proposals.mockClear();
        const applied = e2Data(await applyLayerDecision(input), "apply the indexed source-bound TDD modification");
        expect(sources).not.toHaveBeenCalled();
        expect(proposals).toHaveBeenCalledTimes(1);
        const beforeDocument = before.semantic.documents.find((entry) => entry.file === implementation.file)!;
        expect(beforeDocument.chunks.map((range) => range.id)).toEqual([implementation.root, implementation.test]);
        expect(proposals.mock.calls[0]![0]).toMatchObject({
          before: { projection: "indexed/1", mutationRevision: before.revision,
            scope: { files: [implementation.file] }, documents: [beforeDocument] },
          changes,
          validation: { stage: "tdd", required: next.input.requiredDecisions },
        });
        // Vitest exposes only the last overload in mock.calls. The spy records both branches.
        const proposalBefore = proposals.mock.calls[0]![0].before as IndexedView | Specs.MutationSnapshot;
        if (!("projection" in proposalBefore) || proposalBefore.projection !== "indexed/1") {
          throw new Error("Expected indexed TDD proposal input");
        }
        expect(proposalBefore.origins).toEqual([{ file: implementation.file, path: implementationPath }]);
        expect(proposalBefore.physical).toContainEqual({ path: implementationPath, before: { state: "loaded",
          sha256: e2Sha256(Buffer.from(original[implementationPath.slice("project-docs/".length)]!, "base64")) } });
        expect(proposalBefore.physical.map(({ path: file }) => file)).not.toContain(
          "project-docs/versions/" + fixture.version + "/" + moduleTest.file);
        for (const name of ["specgraph", "chunks-index"]) {
          const file = ".meta/" + name + "-" + fixture.version + ".yaml";
          const bytes = original[file];
          const before = bytes === undefined ? { state: "absent" } : {
            state: "loaded", sha256: e2Sha256(Buffer.from(bytes, "base64")),
          };
          expect(proposalBefore.physical).toContainEqual({ path: "project-docs/" + file, before });
        }
        expect(contexts).not.toHaveBeenCalled();
        expect(applied.changed).toContain(implementation.root);
        expect(applied.retained).toEqual([]);
        const after = await v028Current(fixture);
        expect(after.semantic.chunks.find((chunk) => chunk.id === implementation.root)?.content)
          .toBe(`${oldRoot.content}\n保留全部原设计并细化错误分支。\n`);
        expect(after.semantic.chunks.find((chunk) => chunk.id === implementation.test)?.content)
          .toBe(before.semantic.chunks.find((chunk) => chunk.id === implementation.test)?.content);
        expect(after.semantic.edges).toEqual(before.semantic.edges);
        expect(after.semantic.artifacts).toEqual(before.semantic.artifacts);
        const afterDocument = after.semantic.documents.find((entry) => entry.file === implementation.file)!;
        expect(afterDocument.chunks.map((range) => range.id)).toEqual(beforeDocument.chunks.map((range) => range.id));
        const batch = expectAcceptedTddBatch(fixture, implementation.file, before, after, applied);
        expect(batch.changes.decisions).toEqual([
          { ...changes.decisions[0], placement: { file: implementation.file, after: null } },
        ]);
        await e2ExpectFsdUnchanged(fixture, fsd.semantic);
        await v028ExpectValidReview(fixture, ledger, reviewed.context);
        expect(contexts).not.toHaveBeenCalled();
      } finally { sources.mockRestore(); proposals.mockRestore(); contexts.mockRestore(); }
      const actual = await e2ReviewContext(fixture);
      expect(actual.context.targets).toEqual(reviewed.context.targets);
      expect(actual.context.request_fingerprint).toBe(reviewed.context.request_fingerprint);
      const reopened = e2Data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "v028 actual force-scope FSD reopen");
      expect(reopened.invalidated.evidenceIds).toEqual(expect.arrayContaining(ledger.activeIds));
      const invalidated = await v028ReviewLedger(fixture);
      expect(invalidated.activeIds).toEqual([]);
      expect(invalidated.records).toEqual(ledger.records);
    });
  });

  it("keeps valid review through real details and TEST binding changes and rejects replacing the original artifact binding", { timeout: 120_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    const reviewed = await e2ConfirmFsd(fixture), original = await v028ReviewLedger(fixture), fsd = await v028Current(fixture);
    const contexts = vi.spyOn(interfaceReviews, "buildInterfaceReviewContext");
    try {
      const scope: SpecScope = { kind: "tdd", file: E2_TDD_FILE, parent: E2_CHILD_TEST };
      const changes = e2FsdTestOnlyTddChanges();
      const moduleCoverage: Specs.TestCoverage = {
        test: E2_CHILD_TEST,
        kind: "module",
        subjects: [E2_CHILD_RESPONSIBILITY],
        testTdds: [E2_TDD_FILE],
        childTests: [],
        unitTargets: [],
        requiredRuns: [{ id: "module_e2_child_test", testTdd: E2_TDD_FILE, scenario: E2_TDD_TEST }],
      };
      changes.graph.testCoverage.set.push(moduleCoverage);
      const born = await e2ReviewAndApply({ fixture, layer: "tdd", scope, changes });
      expect(born.applied.changed).toEqual(expect.arrayContaining([E2_TDD_ROOT, E2_TDD_TEST]));
      let current = await v028Current(fixture);
      expect(current.semantic.edges).toContainEqual({ src: E2_CHILD_TEST, dst: E2_TDD_ROOT, rel: "details" });
      expect(current.semantic.artifacts).toContainEqual({ owner: E2_TDD_ROOT, tdd: E2_TDD_FILE, target: "tests/e2-module.test.ts" });
      expect(current.semantic.testCoverage.find((entry) => entry.test === E2_CHILD_TEST)).toEqual(moduleCoverage);
      expect(contexts).not.toHaveBeenCalled();
      await v028ExpectValidReview(fixture, original, reviewed.context);
      const coverage = current.semantic.testCoverage.find((entry) => entry.test === E2_TDD_TEST)!;
      expect(coverage.requiredRuns.map((run) => run.id)).toEqual(["quality_e2_module_test"]);
      const target = "tests/e2-module.test.ts", testPath = e2ProjectPath(fixture, target);
      const testContent = "// 完整现行测试依据。\nexport const currentTest = true;\n";
      fs.mkdirSync(path.dirname(testPath), { recursive: true });
      fs.writeFileSync(testPath, testContent, "utf8");
      const revise = () => reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request, scope });
      const apply = (discussion: Discussion, graph: Specs.GraphDelta) => applyLayerDecision({ project: fixture.project,
        layer: "tdd", request: fixture.request, contextToken: discussion.contextToken, changes: { graph, decisions: [] } });
      const providerTest = "[TDD]-e2_covered_implementation:TEST";
      const covered = await v029MigrationFilePlan(fixture, { root: "[TDD]-e2_covered_implementation",
        target: "src/e2-covered-implementation.ts", parent: E2_CHILD_RESPONSIBILITY, details: 2, moduleTest: E2_CHILD_TEST });
      await e4ApplyBirth(fixture, covered);
      const execution = e2Data(await revise(), "discuss actual execution binding change");
      expect(execution.input.upstreamChanges).toContainEqual(expect.objectContaining({ source: providerTest, targetChunks: [E2_TDD_ROOT] }));
      expect(execution.input.testArtifact).toEqual({ state: "loaded", target, content: testContent, sha256: e2Sha256(testContent) });
      const run = { id: "v028_quality_additional_run", testTdd: E2_TDD_FILE, scenario: E2_TDD_TEST };
      const graph = e2EmptyGraphDelta();
      graph.testCoverage.set.push({ ...structuredClone(coverage), requiredRuns: [...coverage.requiredRuns, run] });
      e2Data(await apply(execution, graph), "apply a legal graph-only TEST execution binding change");
      current = await v028Current(fixture);
      expect(current.semantic.testCoverage.find((entry) => entry.test === E2_TDD_TEST)?.requiredRuns)
        .toEqual([...coverage.requiredRuns, run]);
      expect(current.semantic.artifacts).toEqual(expect.arrayContaining([
        { owner: E2_TDD_ROOT, tdd: E2_TDD_FILE, target: "tests/e2-module.test.ts" },
      ]));
      const laterDesign = await v029MigrationFilePlan(fixture, { root: "[TDD]-e2_later_implementation",
        target: "src/e2-later-implementation.ts", parent: E2_CHILD_RESPONSIBILITY, details: 2, moduleTest: E2_CHILD_TEST });
      await e4ApplyBirth(fixture, laterDesign);
      const remapDiscussion = e2Data(await revise(), "discuss existing ownership with a new covered source");
      expect(remapDiscussion.input.requiredDecisions).toEqual([E2_TDD_ROOT]);
      expect(remapDiscussion.input.upstreamChanges).toContainEqual(expect.objectContaining({
        source: laterDesign.root, targetChunks: [E2_TDD_ROOT],
      }));
      const stable = treeSnapshot(fixture.root);
      const remap = e2EmptyGraphDelta();
      remap.artifactBindings.set.push({ owner: E2_TDD_ROOT, tdd: E2_TDD_FILE, target: "tests/e2-module-updated.test.ts" });
      const refused = e2Failure(await apply(remapDiscussion, remap), "MUTATION_CONFLICT");
      expect(refused.details?.effect ?? "none").toBe("none");
      expect(treeSnapshot(fixture.root)).toEqual(stable);
      await v028ExpectValidReview(fixture, original, reviewed.context);
      await e2ExpectFsdUnchanged(fixture, fsd.semantic);
      expect(contexts).not.toHaveBeenCalled();
    } finally { contexts.mockRestore(); }
    expect((await e2ReviewContext(fixture)).context.targets).toEqual(reviewed.context.targets);
  });
});

async function v028StoreReview(fixture: E2Fixture, snapshot: Specs.Snapshot, targets: Protocol.ChunkId[],
  emptyPayload = false): Promise<EvidenceRecord> {
  const context = e2Data(buildInterfaceReviewContext({ snapshot, existing: [], targetChunks: targets }),
    "v028 complete selected review sources");
  const submission = context.targets.every((target) => target.target_chunk === E2_FSD_RESPONSIBILITY ||
    target.target_chunk === E2_CHILD_RESPONSIBILITY) ? e2ReviewSubmission(context) : e4BirthReview(context);
  expect(e2Data(evaluateInterfaceReview({ context, existing: [], submission }), "v028 validate real D19 submission").status.state)
    .toBe("valid");
  submission.mutationId = e2ChangeId("v028-review");
  if (emptyPayload) submission.items = [];
  const payload = new Uint8Array(Buffer.from(`${JSON.stringify(submission)}\n`, "utf8"));
  const manifest = e2Data(bindSources({ policyVersion: "D19/1", sources: [
    ...context.sources.map((source) => ({ kind: "chunk" as const, view: "current" as const,
      projection: "content" as const, version: { kind: "version" as const, id: fixture.version },
      id: source.source_id, state: "loaded" as const, sha256: source.hash })),
    { kind: "graph", view: "current", projection: "record", version: { kind: "version", id: fixture.version },
      id: `interface-review:${fixture.version}`, state: "loaded", sha256: context.request_fingerprint },
  ] }), "v028 bind actual complete review sources");
  const record: EvidenceRecord = { id: submission.mutationId, kind: "review", schema: "review/1", version: fixture.version,
    recordedAt: "2026-11-14T00:00:00.000Z", payload, payloadHash: e2Sha256(payload), manifest };
  const ledger = await v028ReviewLedger(fixture);
  const writes = e2Data(proposeRecord({ project: fixture.project, record, existing: ledger }), "v028 source-bound registry proposal");
  await e2ExecuteWriteSets({ project: fixture.project, version: snapshot.version, sourceRevision: snapshot.revision,
    writeSets: [writes], label: emptyPayload ? "v028 register explicit corrupt-owner fixture" : "v028 persist independently reviewed target" });
  return record;
}

const V028_SECONDARY_REQUIREMENT = `${E2_PRD_ROOT}:review_attachment`;

async function v028WithDependencyReview(work: (input: {
  fixture: E4BirthFixture;
  before: Specs.MutationSnapshot;
  context: InterfaceReviewContext;
  records: { records: interfaceReviews.InterfaceReviewRecord[] };
  ledger: Awaited<ReturnType<typeof v028ReviewLedger>>;
  alternative: Protocol.ChunkId;
}) => Promise<void>, options: { secondaryRequirement?: Protocol.ChunkId } = {}): Promise<void> {
  await e7WithSiblingFixture(async (fixture) => {
    const root = fixture.modules[0]!, alpha = fixture.modules[1]!, beta = fixture.modules[2]!;
    const boundary = `${root.root}:beta`, alternative = `${beta.root}:alternative_input`;
    const direct = e2EmptyGraphDelta();
    direct.add.push({ src: E2_PRD_REQUIREMENT, dst: boundary, rel: "derives" });
    await confirmChangedRequirement(fixture, "为实际提供方和使用方补充共享类型需求。", direct);
    const rootScope = { kind: "fsd", file: root.file, parent: E2_PRD_ROOT } as const;
    await c21DecideFile({ fixture, layer: "fsd", scope: rootScope, append: {
      [root.responsibility]: "使用新的共享请求类型。", [boundary]: "公开实际请求类型。",
    } });
    let current = await v028Current(fixture);
    let discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: { kind: "decompose", file: beta.file, childRoot: beta.root, parent: boundary } }), "v028 discuss provider type definitions");
    let graph = e2EmptyGraphDelta();
    graph.nodes.set.push(e2Node(alternative, beta.file, "fsd", beta.root, "responsibility"));
    e2Data(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
      contextToken: discussion.contextToken, changes: { graph, decisions: [
        ...e2SparseDecisions({ discussion, snapshot: current.semantic, modifications: {
          [beta.responsibility]: `${current.semantic.chunks.find((chunk) => chunk.id === beta.responsibility)!.content}\nexport type V028Input = string;\n`,
        } }),
        e2AddDecision(alternative, beta.file, e2FsdChunk(alternative, "替代输入类型", "export type V028Alternative = string;"),
          beta.responsibility, "建立真实可选择的第二个提供方类型"),
      ] } }), "v028 apply actual provider definitions");
    await confirmChangedRequirement(fixture, "将确认的共享类型映射到模块边界和使用方。");
    current = await v028Current(fixture);
    discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: { kind: "fsd", file: root.file, parent: E2_PRD_ROOT } }), "v028 discuss exposed provider and concrete sibling use");
    graph = e2EmptyGraphDelta();
    graph.interfaceExports.set.push(
      { boundary, symbol: "V028Input", definition: beta.responsibility, implementation: beta.responsibility },
      { boundary, symbol: "V028Alternative", definition: alternative, implementation: alternative },
    );
    e2Data(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
      contextToken: discussion.contextToken, changes: { graph, decisions: e2SparseDecisions({ discussion,
        snapshot: current.semantic, modifications: {
          [boundary]: current.semantic.chunks.find((chunk) => chunk.id === boundary)!.content
            .replace("input: string", "input: V028Input | V028Alternative"),
        } }) } }), "v028 accept the provider's complete exported contract first");
    const provider = await c21DecideFile({ fixture, layer: "fsd", scope: {
      kind: "decompose", file: beta.file, childRoot: beta.root, parent: boundary,
    } });
    expect(provider.applied).toMatchObject({ changed: [], retained: [] });
    current = await v028Current(fixture);
    discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request, scope: rootScope }),
      "v028 discuss the consumer only after provider acceptance");
    expect(discussion.input.requiredDecisions).toContain(root.responsibility);
    graph = e2EmptyGraphDelta();
    graph.add.push({ src: root.responsibility, dst: boundary, rel: "depends_on" });
    graph.dependencyUses.set.push({ consumer: root.responsibility, provider: beta.responsibility,
      symbols: ["V028Input"], boundaryConsumer: root.responsibility, boundaryProvider: boundary });
    e2Data(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
      contextToken: discussion.contextToken, changes: { graph, decisions: [] } }), "v028 accept the consumer's dependency on the provider");
    current = await v028Current(fixture);
    discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: { kind: "decompose", file: alpha.file, childRoot: alpha.root, parent: root.responsibility } }), "v028 discuss concrete child consumer");
    graph = e2EmptyGraphDelta();
    graph.dependencyUses.set.push({ consumer: alpha.responsibility, provider: beta.responsibility,
      symbols: ["V028Input"], boundaryConsumer: root.responsibility, boundaryProvider: boundary });
    e2Data(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
      contextToken: discussion.contextToken, changes: { graph, decisions: e2SparseDecisions({ discussion,
        snapshot: current.semantic, modifications: {
          [alpha.responsibility]: current.semantic.chunks.find((chunk) => chunk.id === alpha.responsibility)!.content
            .replace("input: string", "input: V028Input"),
        } }) } }), "v028 apply child use of complete shared type");
    for (const module of [root, alpha, beta]) await c21DecideFile({ fixture, layer: "fsd",
      scope: module === root ? { kind: "fsd", file: module.file, parent: E2_PRD_ROOT }
        : { kind: "decompose", file: module.file, childRoot: module.root,
          parent: module === alpha ? root.responsibility : boundary } });
    const ready = await e2ReviewContext(fixture);
    e2Data(await confirmLayer({ project: fixture.project, layer: "fsd", review: e4BirthReview(ready.context) }),
      "v028 confirm real provider, type and consumer design");
    // Reopen through the owner before deriving mutable candidate proposals.
    // Independent source-bound records then describe this same complete design.
    e2Data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "v028 ordinary candidate design epoch");
    const before = await v028Current(fixture);
    const context = e2Data(buildInterfaceReviewContext({ snapshot: before.semantic, existing: [] }), "v028 full reference review");
    await v028StoreReview(fixture, before.semantic, context.targets.map((target) => target.target_chunk));
    for (const target of context.targets) await v028StoreReview(fixture, before.semantic, [target.target_chunk]);
    const records = e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }),
      "v028 independently bound target records");
    expect(e2Data(evaluateInterfaceReview({ context, existing: records.records }), "v028 complete source-bound review").status.state).toBe("valid");
    expect(context.sources.some((source) => source.content.includes("export type V028Input = string;"))).toBe(true);
    await work({ fixture, before, context, records, ledger: await v028ReviewLedger(fixture), alternative });
  }, options);
}

function v028Proposal(before: Specs.MutationSnapshot, changes: Specs.ChangeSet, stage: Protocol.Layer = "fsd"): Specs.Proposal {
  const proposal = e2Data(specProposals.proposeSpecChange({ before, changes, validation: {
    stage, required: [], pendingAllowed: true, policy: before.policy,
  } }), "v028 production candidate proposal");
  expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
  return proposal;
}

function v028Modify(before: Specs.Snapshot, id: Protocol.ChunkId, content: string): Specs.ChangeSet {
  return { graph: e2EmptyGraphDelta(), decisions: [{ id, action: "modify", before: e2SourceRef(before, id), content,
    reason: "真实来源发生已明确决定的变化，重新核对原审阅。" }] };
}

function v028StaleRecordIds(ledger: Awaited<ReturnType<typeof v028ReviewLedger>>, stale: Set<Protocol.ChunkId>): string[] {
  return ledger.records.filter((record) => ledger.activeIds.includes(record.id) &&
    (JSON.parse(Buffer.from(record.payload).toString("utf8")) as InterfaceReviewSubmission).items
      .some((item) => stale.has(item.targetChunk))).map((record) => record.id).sort();
}

describe("unit_model_manager | v028_review_invalidation", () => {
  it("matches full review fingerprints for PRD, FSD, provider, shared-type, export, structural, dependency and removed-target changes", { timeout: 300_000 }, async () => {
    await v028WithDependencyReview(async ({ fixture, before, context, records, ledger, alternative }) => {
      const root = fixture.modules[0]!, alpha = fixture.modules[1]!, beta = fixture.modules[2]!;
      const boundary = `${root.root}:beta`;
      const content = (id: string) => before.semantic.chunks.find((chunk) => chunk.id === id)!.content;
      const changedFsd = v028Modify(before.semantic, alpha.responsibility, `${content(alpha.responsibility)}\n相关 FSD 的返回约束变化。\n`);
      const provider = { graph: e2EmptyGraphDelta(), decisions: [] } as Specs.ChangeSet;
      const oldUse = before.semantic.dependencyUses.find((use) => use.consumer === alpha.responsibility)!;
      provider.graph.dependencyUses.remove.push({ consumer: oldUse.consumer, provider: oldUse.provider, symbol: "V028Input" });
      provider.graph.dependencyUses.set.push({ ...oldUse, provider: alternative, symbols: ["V028Alternative"] });
      const exported = v028Modify(before.semantic, beta.root,
        content(beta.root).replace("### 对外接口", "export type V028Input = string;\n### 对外接口"));
      exported.decisions.push({ id: beta.responsibility, action: "modify", before: e2SourceRef(before.semantic, beta.responsibility),
        content: content(beta.responsibility).replace("export type V028Input = string;\n", ""),
        reason: "将同一完整类型移交真实模块根，导出指向实际新定义。" });
      exported.graph.interfaceExports.set.push({ boundary, symbol: "V028Input", definition: beta.root, implementation: beta.root });
      const structural: Specs.ChangeSet = { graph: e2EmptyGraphDelta(), decisions: [] };
      const removedAttachment: Specs.Edge = { src: E2_PRD_REQUIREMENT, dst: root.responsibility, rel: "derives" };
      const addedAttachment: Specs.Edge = { src: V028_SECONDARY_REQUIREMENT, dst: boundary, rel: "derives" };
      expect(before.semantic.edges).toContainEqual(removedAttachment);
      expect(before.semantic.edges).not.toContainEqual(addedAttachment);
      expect(before.semantic.edges).toContainEqual({ ...addedAttachment, dst: root.responsibility });
      structural.graph.remove.push(removedAttachment);
      structural.graph.add.push(addedAttachment);
      const dependency = v028Modify(before.semantic, alpha.responsibility,
        content(alpha.responsibility).replace("input: V028Input", "input: string"));
      dependency.graph.remove.push({ src: root.responsibility, dst: boundary, rel: "depends_on" });
      dependency.graph.add.push({ src: boundary, dst: root.responsibility, rel: "depends_on" });
      for (const use of before.semantic.dependencyUses) for (const symbol of use.symbols)
        dependency.graph.dependencyUses.remove.push({ consumer: use.consumer, provider: use.provider, symbol });
      dependency.graph.dependencyUses.set.push({ consumer: boundary, provider: root.responsibility,
        symbols: ["retainedSibling0"], boundaryConsumer: boundary, boundaryProvider: root.responsibility });
      const deleted: Specs.ChangeSet = { graph: e2EmptyGraphDelta(), decisions: [{ id: alpha.responsibility, action: "delete",
        before: e2SourceRef(before.semantic, alpha.responsibility), reason: "明确删除已审阅目标，原记录必须失效。" }] };
      deleted.graph.nodes.remove.push(alpha.responsibility);
      deleted.graph.dependencyUses.remove.push({ consumer: oldUse.consumer, provider: oldUse.provider, symbol: "V028Input" });
      const cases: Array<{ name: string; changes: Specs.ChangeSet; stage?: Protocol.Layer; stale: string[] }> = [
        { name: "related FSD", changes: changedFsd, stale: [alpha.responsibility] },
        { name: "complete PRD root", stage: "prd", changes: v028Modify(before.semantic, E2_PRD_ROOT,
          e2PrdRootContent("审阅闭包实际消费的完整 PRD 根边界发生变化")), stale: context.targets.map((target) => target.target_chunk) },
        { name: "provider replacement", changes: provider, stale: [alpha.responsibility] },
        { name: "shared type", changes: v028Modify(before.semantic, beta.responsibility,
          content(beta.responsibility).replace("export type V028Input = string;", "export type V028Input = string | number;")), stale: [alpha.responsibility, beta.responsibility] },
        { name: "export ownership", changes: exported, stale: [root.responsibility, boundary] },
        { name: "structural attachment", changes: structural, stale: [root.responsibility, boundary] },
        { name: "dependency reattachment", changes: dependency, stale: [root.responsibility, boundary] },
        { name: "target deletion", changes: deleted, stale: [alpha.responsibility] },
      ];
      let selectedPlan: EvidenceInvalidationPlan | undefined;
      for (const scenario of cases) {
        const proposal = scenario.name === "target deletion" ? {
          after: e6ArchivedSnapshot(before, scenario.changes, "fsd"),
          touched: scenario.changes.decisions.map((decision) => decision.id),
        } : v028Proposal(before, scenario.changes, scenario.stage);
        const current = proposal.after.semantic;
        const full = e2Data(buildInterfaceReviewContext({ snapshot: current, existing: records.records }),
          `v028 full review reference for ${scenario.name}`);
        const fingerprints = new Map(full.targets.map((target) => [target.target_chunk, target.source_fingerprint]));
        const stale = new Set(context.targets.filter((target) => fingerprints.get(target.target_chunk) !== target.source_fingerprint)
          .map((target) => target.target_chunk));
        expect([...stale], scenario.name).toEqual(expect.arrayContaining(scenario.stale));
        const impact = e2Data(queryImpact({ before: before.semantic, after: current, changes: scenario.changes }),
          `v028 actual graph impact for ${scenario.name}`);
        const original = treeSnapshot(fixture.root), contexts = vi.spyOn(interfaceReviews, "buildInterfaceReviewContext");
        let plan: EvidenceInvalidationPlan | undefined;
        try {
          plan = e2Data(await proposeEvidenceInvalidations({ project: fixture.project, version: fixture.version,
            mutationId: e2ChangeId("v028-invalidation"), snapshots: [before.semantic, current],
            ids: [...new Set([...proposal.touched, ...impact.affected.map((entry) => entry.chunk)])],
            graphChanged: true, kinds: ["review"], reason: `v028 real ${scenario.name} invalidates its sources` }),
          `v028 selective invalidation for ${scenario.name}`);
          expect(plan.recordIds, scenario.name).toEqual(v028StaleRecordIds(ledger, stale));
          expect(contexts).toHaveBeenCalledTimes(1);
          const selected = contexts.mock.calls[0]![0].targetChunks;
          expect(selected).toBeDefined();
          expect(selected).toEqual(expect.arrayContaining([...stale].filter((id) => fingerprints.has(id))));
          if (scenario.name === "export ownership" || scenario.name === "structural attachment" || scenario.name === "dependency reattachment")
            expect(selected).toEqual(expect.arrayContaining([root.responsibility, boundary]));
          if (scenario.name === "target deletion") expect(selected).not.toContain(alpha.responsibility);
          expect(treeSnapshot(fixture.root), scenario.name).toEqual(original);
        } finally { contexts.mockRestore(); }
        if (scenario.name === "related FSD") {
          expect(stale.has(beta.responsibility)).toBe(false);
          if (plan === undefined) throw new Error("Related FSD produced no invalidation proposal");
          selectedPlan = plan;
        }
      }
      if (selectedPlan === undefined) throw new Error("No actual related-FSD invalidation proposal");
      await e2ExecuteWriteSets({ project: fixture.project, version: before.semantic.version, sourceRevision: before.revision,
        writeSets: selectedPlan.writes, label: "v028 persist actual record-level invalidation selection" });
      const after = await v028ReviewLedger(fixture);
      expect(after.records).toEqual(ledger.records);
      expect(after.activeIds).toEqual(ledger.activeIds.filter((id) => !selectedPlan!.recordIds.includes(id)));
      const remaining = e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }),
        "v028 unrelated module reviews remain readable");
      expect(remaining.records.map((record) => record.target_chunk)).toContain(beta.responsibility);
      expect(remaining.records.map((record) => record.target_chunk)).not.toContain(alpha.responsibility);
    }, { secondaryRequirement: V028_SECONDARY_REQUIREMENT });
  });

  it("retains full single-snapshot legacy evaluation and record-level force scopes", { timeout: 300_000 }, async () => {
    await v028WithDependencyReview(async ({ fixture, before, context, records, ledger }) => {
      const alpha = fixture.modules[1]!, beta = fixture.modules[2]!;
      const chunk = before.semantic.chunks.find((entry) => entry.id === alpha.responsibility)!;
      const changes = v028Modify(before.semantic, chunk.id, `${chunk.content}\n旧单快照调用必须重新核对完整来源。\n`);
      const current = v028Proposal(before, changes).after.semantic;
      const full = e2Data(buildInterfaceReviewContext({ snapshot: current, existing: records.records }), "v028 legacy full source reference");
      const fingerprints = new Map(full.targets.map((target) => [target.target_chunk, target.source_fingerprint]));
      const stale = new Set(context.targets.filter((target) => fingerprints.get(target.target_chunk) !== target.source_fingerprint)
        .map((target) => target.target_chunk));
      const contexts = vi.spyOn(interfaceReviews, "buildInterfaceReviewContext"), original = treeSnapshot(fixture.root);
      try {
        const legacy = e2Data(await proposeEvidenceInvalidations({ project: fixture.project, version: fixture.version,
          mutationId: e2ChangeId("v028-legacy"), ids: [alpha.responsibility], snapshots: [current], graphChanged: true,
          kinds: ["review"], reason: "v028 preserve legacy full evaluation" }), "v028 legacy single-snapshot call");
        expect(legacy.recordIds).toEqual(v028StaleRecordIds(ledger, stale));
        expect(contexts).toHaveBeenCalledTimes(1);
        expect(contexts.mock.calls[0]![0].targetChunks).toBeUndefined();
        contexts.mockClear();
        const forced = e2Data(await proposeEvidenceInvalidations({ project: fixture.project, version: fixture.version,
          mutationId: e2ChangeId("v028-force"), ids: [], snapshots: [before.semantic, before.semantic], graphChanged: false,
          forceReviewIds: [beta.responsibility], kinds: ["review"], reason: "v028 explicit unchanged-source reopening scope" }),
        "v028 force scope with unchanged complete sources");
        expect(forced.recordIds).toEqual(v028StaleRecordIds(ledger, new Set([beta.responsibility])));
        expect(contexts).not.toHaveBeenCalled();
        contexts.mockClear();
        const forcedLegacy = e2Data(await proposeEvidenceInvalidations({ project: fixture.project, version: fixture.version,
          mutationId: e2ChangeId("v028-force-legacy"), ids: [], snapshots: [before.semantic], graphChanged: false,
          forceReviewIds: [beta.responsibility], kinds: ["review"], reason: "v028 legacy force scope" }), "v028 legacy force scope");
        expect(forcedLegacy.recordIds).toEqual(forced.recordIds);
        expect(contexts).toHaveBeenCalledTimes(1);
        expect(contexts.mock.calls[0]![0].targetChunks).toBeUndefined();
        expect(treeSnapshot(fixture.root)).toEqual(original);
      } finally { contexts.mockRestore(); }
    });
  });

  it("lets the review owner reject corrupt payloads before both the unchanged-source fast path and legacy evaluation", { timeout: 120_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    await e2ConfirmFsd(fixture);
    const before = await v028Current(fixture);
    const corrupt = await v028StoreReview(fixture, before.semantic, [E2_CHILD_RESPONSIBILITY], true);
    expect((await v028ReviewLedger(fixture)).activeIds).toContain(corrupt.id);
    e2Failure(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "SOURCE_INVALID");
    const original = treeSnapshot(fixture.root), contexts = vi.spyOn(interfaceReviews, "buildInterfaceReviewContext");
    try {
      for (const snapshots of [[before.semantic, before.semantic], [before.semantic]]) {
        const failure = e2Failure(await proposeEvidenceInvalidations({ project: fixture.project, version: fixture.version,
          mutationId: e2ChangeId("v028-corrupt-review"), ids: [E2_TDD_ROOT], snapshots, graphChanged: true,
          kinds: ["review"], reason: "v028 decode every real active owner payload before selection" }), "SOURCE_INVALID");
        expect(failure.error).toContain("contains no review items");
        expect(contexts).not.toHaveBeenCalled();
        expect(treeSnapshot(fixture.root)).toEqual(original);
      }
    } finally { contexts.mockRestore(); }
  });
});

// v0.29 mirrors the reviewed F2 root/module/TEST shape with small real projects.
function v029MultipleDetails(plan: E4BirthPlan, count: number): E4BirthPlan {
  const result = structuredClone(plan), root = result.changes.decisions.find((entry) => entry.id === plan.root)!;
  const test = result.changes.decisions.find((entry) => entry.id === plan.test)!;
  const internals = Array.from({ length: count - 2 }, (_, index) => `${plan.root}:${index === 0 ? "module" : `detail_${index}`}`);
  result.changes.decisions = [root, ...internals.map((id, index) => e2AddDecision(id, plan.file,
    e2TddChunk(id, "文件内部设计", `保留完整文件的第 ${index + 1} 项职责、输入和失败判据。`),
    index === 0 ? plan.root : internals[index - 1]!, "细化同一制品内的真实设计chunk")), test];
  if (test.action !== "add") throw new Error("A v029 birth must contain a genuinely new TEST");
  test.placement.after = internals.at(-1) ?? plan.root;
  result.changes.graph.nodes.set = [e2Node(plan.root, plan.file, "tdd", null, "root"),
    ...internals.map((id) => e2Node(id, plan.file, "tdd", plan.root, "responsibility")),
    e2Node(plan.test, plan.file, "tdd", plan.root, "test")];
  result.changes.graph.add = [plan.root, ...internals, plan.test].map((dst) => ({ src: plan.scope.parent, dst, rel: "details" }));
  return result;
}

async function v029Birth(input: { fixture: E2Fixture; plan: E4BirthPlan; includeArtifactPaths?: string[];
}): Promise<Specs.MutationSnapshot> {
  const { fixture, plan } = input, before = await v028Current(fixture);
  const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request,
    scope: plan.scope, ...(input.includeArtifactPaths === undefined ? {} : { includeArtifactPaths: input.includeArtifactPaths }) }), "v029 complete real birth discussion");
  if (input.includeArtifactPaths !== undefined) {
    expect(discussion.input.artifactSources).toHaveLength(1);
    const source = discussion.input.artifactSources![0]!, bytes = fs.readFileSync(path.join(fixture.project.cwd, source.path));
    expect(source.path).toBe(input.includeArtifactPaths[0]);
    expect(source.sha256).toBe(e2Sha256(bytes));
    expect(source.byteLength).toBe(bytes.length);
    expect(Buffer.from(source.content, source.encoding)).toEqual(bytes);
    expect(source.originFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(source.hostCommit).toMatch(/^[0-9a-f]{40}$/);
  }
  const applied = e2Data(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
    contextToken: discussion.contextToken, changes: plan.changes,
    ...(input.includeArtifactPaths === undefined ? {} : { includeArtifactPaths: input.includeArtifactPaths }) }), "v029 actual multi-chunk birth");
  const after = await v028Current(fixture);
  expectAcceptedTddBirth(fixture, plan, before, after, applied);
  expect(after.semantic.documents.filter((entry) => entry.file !== plan.file))
    .toEqual(before.semantic.documents);
  await e2ExpectFsdUnchanged(fixture, before.semantic);
  const pending = await c21Impacts(fixture);
  expect(pending.filter((issue) => issue.chunk?.startsWith("[FSD]-"))).toEqual([]);
  expect(applied.pending.filter((issue) => issue.code === "IMPACT_PENDING" && issue.chunk?.startsWith("[FSD]-"))).toEqual([]);
  const oldImplementations = before.semantic.artifacts.filter((entry) => !entry.target.startsWith("tests/"))
    .flatMap((entry) => before.semantic.chunks.filter((chunk) => chunk.file === entry.tdd).map((chunk) => chunk.id));
  expect(applied.pending.filter((issue) => issue.code === "IMPACT_PENDING" && oldImplementations.includes(issue.chunk!))).toEqual([]);
  return after;
}

describe("unit_model_manager | v029_multi_chunk_details", () => {
  it.each([2, 3, 7])("preserves all %i real details, first parent/leaf TEST and later TEST append through TDD confirmation", { timeout: 300_000 }, async (count) => {
    await e4WithBirthFixture(2, async (fixture) => {
      expect(fixture.acceptedFsd.semantic.continuation).toBeUndefined();
      const first = v029MultipleDetails(await e4TestBirthPlan(fixture, 0), 3);
      await v029Birth({ fixture, plan: first });
      const leaf = v029MultipleDetails(await e4TestBirthPlan(fixture, 1), 3);
      await v029Birth({ fixture, plan: leaf });
      const implementation = v029MultipleDetails(await e4ImplementationBirthPlan(fixture), count);
      const withImplementation = await v029Birth({ fixture, plan: implementation });
      const module = fixture.modules[1]!, oldCoverage = withImplementation.semantic.testCoverage.find((entry) => entry.test === module.test)!;
      expect(oldCoverage.unitTargets).toEqual([implementation.test]);
      const appended = v029MultipleDetails(await e4TestBirthPlan(fixture, 1, 2), 3);
      const after = await v029Birth({ fixture, plan: appended });
      const coverage = after.semantic.testCoverage.find((entry) => entry.test === module.test)!;
      expect(coverage.subjects).toEqual(oldCoverage.subjects);
      expect(coverage.childTests).toEqual(oldCoverage.childTests);
      expect(coverage.unitTargets).toEqual(oldCoverage.unitTargets);
      expect(coverage.testTdds).toEqual([...oldCoverage.testTdds, appended.file].sort());
      expect(coverage.requiredRuns).toEqual(expect.arrayContaining(oldCoverage.requiredRuns));
      expect(coverage.requiredRuns).toHaveLength(oldCoverage.requiredRuns.length + 1);
      expect(after.semantic.testCoverage.find((entry) => entry.test === appended.test)?.requiredRuns[0]?.scenario).toBeNull();
      expect(coverage.requiredRuns.find((run) => run.testTdd === appended.file)?.scenario).toBe(appended.test);
      expect(await c21Impacts(fixture)).toContainEqual(expect.objectContaining({ file: leaf.file,
        message: expect.stringContaining(implementation.root) }));
      await e4AcceptUnchangedFiles(fixture, [first, leaf, implementation, appended]);
      expect(await c21Impacts(fixture)).toEqual([]);
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "v029 real complete multi-details confirmation").phase).toBe("tdd-confirm");
      const confirmed = await v028Current(fixture);
      expect(confirmed.semantic.documents).toEqual(after.semantic.documents);
      expect(confirmed.semantic.edges).toEqual(after.semantic.edges);
      expect(confirmed.semantic.testCoverage).toEqual(after.semantic.testCoverage);
      expect(e2ReadLedger(fixture).epochs).toMatchObject({ prd: fixture.acceptedEpochs.prd, fsd: fixture.acceptedEpochs.fsd });
      await e2ExpectFsdUnchanged(fixture, fixture.acceptedFsd.semantic);
    });
  });

  it("rejects foreign ownership and missing birth facts before accepting a seven-edge append", { timeout: 300_000 }, async () => {
    await e4WithBirthFixture(2, async (fixture) => {
      const plans = await e4CompleteBirths(fixture);
      const valid = v029MultipleDetails(await e4TestBirthPlan(fixture, 1, 2), 7);
      for (const fault of ["foreign FSD", "ghost endpoint", "missing root", "missing TEST", "missing artifact", "old run removed"] as const) {
        const plan = structuredClone(valid);
        if (fault === "foreign FSD") plan.changes.graph.add[1]!.src = fixture.modules[0]!.test;
        else if (fault === "ghost endpoint") plan.changes.graph.add[1]!.dst = `${plan.root}:absent`;
        else if (fault === "missing artifact") plan.changes.graph.artifactBindings.set = [];
        else if (fault === "old run removed") plan.changes.graph.testCoverage.set.find((entry) => entry.kind === "module")!.requiredRuns.shift();
        else {
          const id = fault === "missing root" ? plan.root : plan.test;
          plan.changes.decisions = plan.changes.decisions.filter((entry) => entry.id !== id);
          plan.changes.graph.nodes.set = plan.changes.graph.nodes.set.filter((entry) => entry.id !== id);
        }
        await e4RejectBirth(fixture, plan, fault);
      }
      const before = await v028Current(fixture), leaf = plans[1]!, graph = e2EmptyGraphDelta();
      const unit = before.semantic.testCoverage.find((entry) => entry.test === leaf.test)!;
      const coverage = { ...unit, subjects: [...unit.subjects, fixture.modules[1]!.test].sort() };
      graph.testCoverage.set.push(coverage);
      const changed = await e2ReviewAndApply({ fixture, layer: "tdd", scope: leaf.scope, changes: { graph, decisions: [] } });
      expect(changed.applied.pending.filter(({ code }) => code === "IMPACT_PENDING")).toEqual([]);
      const after = await v029Birth({ fixture, plan: valid });
      expect(after.semantic.testCoverage.find((entry) => entry.test === leaf.test)).toEqual(coverage);
      await e4AcceptUnchangedFiles(fixture, [...plans, valid]);
      expect(await c21Impacts(fixture)).toEqual([]);
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm the seven-edge append").phase).toBe("tdd-confirm");
    });
  });
});

async function v029MigrationFilePlan(fixture: E2Fixture, input: {
  root: string; target: string; parent: string; testFile?: boolean; details: number; moduleTest?: string;
}): Promise<E4BirthPlan> {
  const current = await v028Current(fixture), root = input.root, test = `${root}:TEST`, file = `tdd/${root}.md`;
  const graph = e2EmptyGraphDelta();
  const moduleTest = input.moduleTest ?? E2_FSD_TEST;
  const previous = current.semantic.testCoverage.find((entry) => entry.test === moduleTest);
  graph.artifactBindings.set.push({ owner: root, tdd: file, target: input.target });
  if (input.testFile === true) {
    graph.testCoverage.set.push({ test: E2_FSD_TEST, kind: "module", subjects: previous?.subjects ?? [E2_FSD_RESPONSIBILITY, E2_MIGRATION_SECONDARY],
      childTests: previous?.childTests ?? [], unitTargets: previous?.unitTargets ?? [],
      testTdds: [...(previous?.testTdds ?? []), file], requiredRuns: [...(previous?.requiredRuns ?? []),
        { id: `module_${root.slice(6)}`, testTdd: file, scenario: test }] });
    graph.testCoverage.set.push({ test, kind: "unit", subjects: [root], testTdds: [file], childTests: [], unitTargets: [],
      requiredRuns: [{ id: `quality_${root.slice(6)}`, testTdd: file, scenario: null }] });
  } else {
    if (previous === undefined) throw new Error("The real module TEST must precede its implementation fixture");
    graph.testCoverage.set.push({ ...structuredClone(previous), unitTargets: [...previous.unitTargets, test] },
      { test, kind: "unit", subjects: [root], testTdds: [previous.testTdds[0]!], childTests: [], unitTargets: [],
        requiredRuns: [{ id: `unit_${root.slice(6)}`, testTdd: previous.testTdds[0]!, scenario: null }] });
  }
  const plan: E4BirthPlan = { root, test, file, target: input.target,
    scope: { kind: "tdd", file, parent: input.parent }, changes: { graph, decisions: [
      e2AddDecision(root, file, e2TddChunk(root, "完整现行文件设计", `target_file: ${input.target}\n从真实旧文件、需求和模块契约形成完整现行设计。`), null, "先建立完整当前文件设计，旧来源独立处置"),
      e2AddDecision(test, file, e2TddChunk(test, "现行文件TEST", "保留全部旧行为，验证成功、非法输入、来源与失败边界。"), root, "建立当前唯一文件的真实单元判据"),
    ] } };
  return v029MultipleDetails(plan, input.details);
}

async function v048MigrationFilePlan(fixture: E2Fixture, root: string, parent: string, target: string,
  details: number, unitTarget = `tests/${root.slice(6)}.test.ts`): Promise<E4BirthPlan> {
  const { semantic } = await v028Current(fixture);
  const moduleTest = semantic.testCoverage.find(({ test }) => test === E2_FSD_TEST);
  if (moduleTest === undefined) throw new Error("Missing the already accepted module TEST for migrated file design");
  const file = `tdd/${root}.md`, test = `${root}:TEST`;
  const graph = e2EmptyGraphDelta();
  graph.artifactBindings.set.push({ owner: root, target }, { owner: test, target: unitTarget });
  graph.testCoverage.set.push({ ...moduleTest, unitTargets: [...moduleTest.unitTargets, test] }, {
    test, kind: "unit", subjects: [root], childTests: [], unitTargets: [], testTdds: [],
    requiredRuns: [{ id: `unit_${root.slice(6)}`, scenario: null }],
  });
  const plan = v029MultipleDetails({ root, test, file, target, scope: { kind: "tdd", file, parent }, changes: { graph, decisions: [
    e2AddDecision(root, file, e2TddChunk(root, "完整现行文件设计", "从真实旧文件和模块契约形成完整的现行设计。"), null, "承接普通制品"),
    e2AddDecision(test, file, e2TddChunk(test, "TEST 文件验证", "验证原有成功、拒绝及失败行为。"), root, "建立直接单测文件属主"),
  ] } }, details);
  plan.changes.graph.add = [{ src: parent, dst: root, rel: "details" }];
  return plan;
}

async function v048MigratedBirth(fixture: E2Fixture, plan: E4BirthPlan, includeArtifactPaths?: string[]): Promise<void> {
  const { applied, discussion } = await e2ReviewAndApply({ fixture, layer: "tdd", scope: plan.scope,
    changes: plan.changes, ...(includeArtifactPaths === undefined ? {} : { includeArtifactPaths }) });
  const ids = plan.changes.decisions.map(({ id }) => id);
  expect(applied.changed).toEqual(expect.arrayContaining(ids));
  if (includeArtifactPaths !== undefined) {
    const sources = discussion.input.artifactSources;
    expect(sources?.map(({ path }) => path)).toEqual(includeArtifactPaths);
    for (const source of sources ?? []) {
      const original = fs.readFileSync(path.join(fixture.project.cwd, source.path));
      expect(source.sha256).toBe(e2Sha256(original));
      expect(source.byteLength).toBe(original.length);
      expect(Buffer.from(source.content, source.encoding)).toEqual(original);
      expect(source.hostCommit).toMatch(/^[0-9a-f]{40}$/);
    }
  }
  const { semantic, history } = await v028Current(fixture);
  const document = semantic.documents.find(({ file }) => file === plan.file)!;
  expect(document.chunks.map(({ id }) => id)).toEqual(ids);
  expect(fs.readFileSync(path.join(fixture.root.root, "versions", fixture.version, plan.file), "utf8")).toBe(document.content);
  expect(semantic.edges.filter(({ dst }) => ids.includes(dst))).toEqual([{ src: plan.scope.parent, dst: plan.root, rel: "details" }]);
  expect(semantic.artifacts.filter(({ owner }) => ids.includes(owner))).toEqual(expect.arrayContaining(plan.changes.graph.artifactBindings.set));
  expect(history?.batches.at(-1)?.changes.decisions.map(({ id }) => id)).toEqual(ids);
}

async function v029MigrationReplace(fixture: E2Fixture, plan: E4BirthPlan, expectedRemaining: string[],
  testSource?: { id: string; path: string }): Promise<void> {
  const sourceId = testSource?.id ?? plan.root;
  const targetOwner = testSource === undefined ? plan.root : plan.test;
  const targetPath = testSource?.path ?? plan.target;
  const before = await v028Current(fixture), original = structuredClone(before.semantic.migration!);
  const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request,
    scope: plan.scope, includeChunks: [sourceId] }), "v029 exact immutable old TDD identity discussion");
  const source = original.sourceChunks.find((chunk) => chunk.id === sourceId)!;
  expect(source).toBeDefined();
  expect(discussion.input.items.some((item) => item.view === "before" && e2ItemCovers(item, sourceId) &&
    (item.projection === "document" ? item.content === original.sourceDocuments.find((document) => document.file === source.file)!.content : item.content === source.content))).toBe(true);
  e25ExpectDiscussionSource(discussion, "current", before.semantic, targetOwner);
  const artifact = original.artifacts.find((entry) => entry.path === targetPath)!;
  expect(artifact.owner).toBe(sourceId);
  const input: ApplyLayerDecisionInput = { project: fixture.project, layer: "tdd", request: fixture.request,
    contextToken: discussion.contextToken, includeChunks: [sourceId], changes: { graph: e2EmptyGraphDelta(),
      decisions: [],
      migration: { protocol: "spec-migration/1", chunks: [e2MigrationDisposition(discussion, sourceId, [targetOwner])],
        artifacts: [{ source_path: targetPath, before_sha256: artifact.sha256, action: "reuse", target_owner_chunk: targetOwner,
          reason: "复用真实已跟踪制品，按当前模块TEST独立验收，不重建当前设计" }], auxiliary_files: [] },
    } };
  const stable = treeSnapshot(fixture.root);
  const wrongHash = structuredClone(input);
  wrongHash.changes.migration!.chunks[0]!.before_hash = "0".repeat(64);
  e2Failure(await applyLayerDecision(wrongHash), "STALE_INPUT");
  expect(treeSnapshot(fixture.root)).toEqual(stable);
  const wrongTarget = structuredClone(input);
  wrongTarget.changes.migration!.chunks[0]!.target_ids = [`${plan.root}:missing`];
  e2Failure(await applyLayerDecision(wrongTarget), "MIGRATION_INCOMPLETE");
  expect(treeSnapshot(fixture.root)).toEqual(stable);
  const applied = e2Data(await applyLayerDecision(input), "v029 exact implementation or TEST source replacement");
  const after = await v028Current(fixture);
  expect(after.semantic.documents).toEqual(before.semantic.documents);
  expect(after.semantic.chunks).toEqual(before.semantic.chunks);
  expect(after.semantic.edges).toEqual(before.semantic.edges);
  expect(after.semantic.artifacts).toEqual(before.semantic.artifacts);
  expect(after.semantic.testCoverage).toEqual(before.semantic.testCoverage);
  expect(after.semantic.interfaceExports).toEqual(before.semantic.interfaceExports);
  expect(after.semantic.dependencyUses).toEqual(before.semantic.dependencyUses);
  expect(after.semantic.migration?.sourceChunks).toEqual(original.sourceChunks);
  expect(after.semantic.migration?.sourceDocuments).toEqual(original.sourceDocuments);
  expect(after.semantic.migration?.sourceEdges).toEqual(original.sourceEdges);
  expect(after.semantic.migration?.dispositions.chunks.filter((entry) => entry.source_id === sourceId))
    .toEqual([expect.objectContaining({ action: "replace", before_hash: source.source.sha256, target_ids: [targetOwner] })]);
  expect(after.semantic.migration?.dispositions.artifacts.filter((entry) => entry.source_path === targetPath))
    .toEqual(input.changes.migration!.artifacts);
  const state = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "v029 remaining explicit migration source obligations");
  expect(state.migration?.pendingSourceIds.sort()).toEqual([...expectedRemaining].sort());
  expect(applied.pending.filter((issue) => issue.code === "IMPACT_PENDING" && issue.chunk?.startsWith("[FSD]-"))).toEqual([]);
  const implementations = before.semantic.artifacts.filter((entry) => !entry.target.startsWith("tests/"))
    .flatMap(({ owner }) => before.semantic.chunks.filter((chunk) => chunk.id === owner || chunk.containingChunk === owner)
      .map(({ id }) => id));
  expect(applied.pending.filter((issue) => issue.code === "IMPACT_PENDING" && implementations.includes(issue.chunk!))).toEqual([]);
  const recorded = after.history?.batches.at(-1)?.changes;
  expect(recorded?.decisions).toEqual([]);
  expect(recorded?.migration?.chunks).toEqual(input.changes.migration!.chunks);
  expect(fs.readFileSync(path.join(fixture.project.cwd, targetPath))).toEqual(Buffer.from(
    targetPath.startsWith("tests/") ? "export const originalModuleTest = true;\n" : targetPath.includes("provider") ? "export const originalProvider = true;\n" : "export const originalEngine = true;\n"));
}

describe("unit_model_manager | v029_real_migration_shapes", () => {
  it("preserves shared dependencies, exact old implementation/TEST identities and two selected unowned configurations through real TDD confirmation", { timeout: 600_000 }, async () => {
    const engineRoot = "[TDD]-v029_engine", testRoot = "[TDD]-v029_module_tests", providerRoot = "[TDD]-v029_provider";
    const fixture = await e2LegacyMigrationFixture({ artifacts: [
      { root: engineRoot, parent: E2_LEGACY_FSD_A, target: "src/v029-engine.ts", content: "export const originalEngine = true;\n" },
      { root: testRoot, parent: E2_LEGACY_FSD_B, target: "tests/v029-module.test.ts", content: "export const originalModuleTest = true;\n" },
      { root: providerRoot, parent: E2_LEGACY_FSD_B, target: "src/v029-provider.ts", content: "export const originalProvider = true;\n" },
    ], unowned: { "tsconfig.json": '{"compilerOptions":{"strict":true}}\n', "vitest.config.ts": 'export default { test: { include: ["tests/**/*.test.ts"] } };\n' } });
    const original = structuredClone(fixture.openedMigration.semantic.migration!), allOldTdds = [engineRoot, testRoot, providerRoot];
    const sourceHashes = e2MigrationHashEvidence(original.sourceChunks, original.sourceDocuments);
    expect(allOldTdds.every((id) => original.sourceChunks.some((chunk) => chunk.id === id))).toBe(true);
    expect(original.artifacts.filter((entry) => ["tsconfig.json", "vitest.config.ts"].includes(entry.path)))
      .toEqual(["tsconfig.json", "vitest.config.ts"].map((file) => ({ path: file, owner: null,
        sha256: e2Sha256(fs.readFileSync(path.join(fixture.project.cwd, file))) })));
    const prdSources = [E2_LEGACY_PRD_ROOT, E2_LEGACY_REQ_A, E2_LEGACY_REQ_B];
    await e2ReviewAndApply({ fixture, layer: "prd", scope: { kind: "prd", file: E2_PRD_FILE },
      includeChunks: prdSources, changes: e2MigrationPrdChanges });
    e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "v029 actual migrated PRD confirmation");
    const fsdSources = [E2_LEGACY_FSD_ROOT, E2_LEGACY_FSD_A, E2_LEGACY_FSD_B];
    const fsd = e2MigrationFsdActiveChanges();
    const expectedModuleRuns = [{ id: "e2_migration_failure", scenario: null }, { id: "e2_migration_module", scenario: null }];
    fsd.graph.testCoverage.set[0]!.requiredRuns = expectedModuleRuns;
    const provider = fsd.decisions.find((decision) => decision.id === E2_MIGRATION_SECONDARY)!;
    if (provider.action !== "add") throw new Error("Migration fixture provider must be born through the real FSD owner");
    provider.content = e2FsdChunk(E2_MIGRATION_SECONDARY, "共享提供方", "提供字符串能力，非法输入拒绝，失败后停止并重新讨论。",
      "export function v029Provider(input: string): Promise<string>;");
    const consumer = fsd.decisions.find((decision) => decision.id === E2_FSD_RESPONSIBILITY)!;
    if (consumer.action !== "add") throw new Error("Migration fixture consumer must be born through the real FSD owner");
    consumer.content = e2FsdChunk(E2_FSD_RESPONSIBILITY, "orchestrator 责任",
      "承接旧第一模块，将字符串请求交给同级 v029Provider，await 完整字符串结果；输入非法或提供方拒绝时停止并重新讨论。",
      "export function orchestrate(request: string): Promise<string>;");
    fsd.graph.add.push({ src: E2_FSD_RESPONSIBILITY, dst: E2_MIGRATION_SECONDARY, rel: "depends_on" });
    fsd.graph.interfaceExports.set.push({ boundary: E2_MIGRATION_SECONDARY, symbol: "v029Provider",
      definition: E2_MIGRATION_SECONDARY, implementation: E2_MIGRATION_SECONDARY });
    fsd.graph.dependencyUses.set.push({ consumer: E2_FSD_RESPONSIBILITY, provider: E2_MIGRATION_SECONDARY,
      symbols: ["v029Provider"], boundaryConsumer: E2_FSD_RESPONSIBILITY, boundaryProvider: E2_MIGRATION_SECONDARY });
    await e2ReviewAndApply({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE, includeChunks: fsdSources,
      changes: (discussion) => {
        const migration = e2MigrationFsdInitialChanges(discussion).migration!;
        migration.chunks.push(e2MigrationDisposition(discussion, E2_LEGACY_FSD_B, [E2_MIGRATION_SECONDARY]));
        return { ...fsd, migration };
      } });
    const review = await e2ReviewContext(fixture);
    e2Data(await confirmLayer({ project: fixture.project, layer: "fsd", review: e4BirthReview(review.context) }), "v029 actual shared dependency FSD confirmation");
    const upper = await v028Current(fixture), epochs = { ...e2ReadLedger(fixture).epochs };
    expect(upper.semantic.edges).toContainEqual({ src: E2_FSD_RESPONSIBILITY, dst: E2_MIGRATION_SECONDARY, rel: "depends_on" });
    const providerInterface = e2Data(readChunk({ snapshot: upper.semantic, chunk: E2_MIGRATION_SECONDARY,
      projection: "public-interface" }), "v029 actual provider contract bytes");
    expect(providerInterface.state).toBe("present");
    if (providerInterface.state !== "present") throw new Error("The actual shared provider must expose its complete contract");
    expect(providerInterface.content).toContain("export function v029Provider(input: string): Promise<string>;");
    expect(upper.semantic.interfaceExports).toEqual(fsd.graph.interfaceExports.set.map((entry) => ({
      ...entry, contractSha256: e2Sha256(providerInterface.content),
    })));
    expect(upper.semantic.dependencyUses).toEqual(fsd.graph.dependencyUses.set);
    const oldTest = { id: testRoot, path: "tests/v029-module.test.ts" };
    const engine = await v048MigrationFilePlan(fixture, engineRoot, E2_FSD_RESPONSIBILITY, "src/v029-engine.ts", 7, oldTest.path);
    await v048MigratedBirth(fixture, engine);
    const providerPlan = await v048MigrationFilePlan(fixture, providerRoot, E2_MIGRATION_SECONDARY, "src/v029-provider.ts", 2);
    await v048MigratedBirth(fixture, providerPlan);
    const beforeReplacement = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "v029 same-ID births retain all old source obligations");
    expect(beforeReplacement.migration?.pendingSourceIds.sort()).toEqual([...allOldTdds].sort());
    const currentCoverage = (await v028Current(fixture)).semantic.testCoverage.find((entry) => entry.test === E2_FSD_TEST)!;
    expect(currentCoverage.unitTargets.sort()).toEqual([engine.test, providerPlan.test].sort());
    expect(currentCoverage.testTdds).toEqual([]);
    expect(currentCoverage.requiredRuns).toEqual(expectedModuleRuns);
    await v029MigrationReplace(fixture, engine, [engineRoot, providerRoot], oldTest);
    await v029MigrationReplace(fixture, engine, [providerRoot]);
    await v029MigrationReplace(fixture, providerPlan, []);

    const plans = [engine, providerPlan], selectedBytes = new Map(["tsconfig.json", "vitest.config.ts"].map((file) =>
      [file, fs.readFileSync(path.join(fixture.project.cwd, file))]));
    for (const [index, target] of ["tsconfig.json", "vitest.config.ts"].entries()) {
      const plan = await v048MigrationFilePlan(fixture, `[TDD]-v029_${index === 0 ? "typescript" : "vitest"}_config`,
        E2_FSD_RESPONSIBILITY, target, index === 0 ? 2 : 3);
      const source = (await v028Current(fixture)).semantic.migration!.artifacts.find((entry) => entry.path === target)!;
      plan.changes.migration = { protocol: "spec-migration/1", chunks: [], auxiliary_files: [], artifacts: [{ source_path: target,
        before_sha256: source.sha256, action: "reuse", target_owner_chunk: plan.root, reason: "根据首次完整文件来源显式纳管现有配置，保留原字节" }] };
      const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request,
        scope: plan.scope, includeArtifactPaths: [target] }), "v029 first unowned configuration source choice");
      expect(discussion.input.artifactSources?.map((entry) => entry.path)).toEqual([target]);
      const input: ApplyLayerDecisionInput = { project: fixture.project, layer: "tdd", request: fixture.request,
        contextToken: discussion.contextToken, includeArtifactPaths: [target], changes: plan.changes };
      const stable = treeSnapshot(fixture.root), missing = structuredClone(input);
      missing.changes.migration!.artifacts = [];
      e2Failure(await applyLayerDecision(missing), "MIGRATION_INCOMPLETE");
      expect(treeSnapshot(fixture.root)).toEqual(stable);
      const bad = structuredClone(input); bad.changes.migration!.artifacts[0]!.before_sha256 = "0".repeat(64);
      e2Failure(await applyLayerDecision(bad), "STALE_INPUT");
      expect(treeSnapshot(fixture.root)).toEqual(stable);
      await v048MigratedBirth(fixture, plan, [target]);
      expect(fs.readFileSync(path.join(fixture.project.cwd, target))).toEqual(selectedBytes.get(target));
      plans.push(plan);
    }
    const final = await v028Current(fixture), module = final.semantic.testCoverage.find((entry) => entry.test === E2_FSD_TEST)!;
    expect(module.subjects).toEqual(currentCoverage.subjects);
    expect(module.childTests).toEqual(currentCoverage.childTests);
    expect(module.unitTargets).toEqual(plans.map(({ test }) => test).sort());
    expect(module.requiredRuns).toEqual(currentCoverage.requiredRuns);
    expect(module.testTdds).toEqual([]);
    expect(final.semantic.artifacts).toContainEqual({ owner: engine.test, target: oldTest.path });
    expect(final.semantic.migration?.dispositions.artifacts).toContainEqual(expect.objectContaining({
      source_path: oldTest.path, target_owner_chunk: engine.test, action: "reuse",
    }));
    expect(e2MigrationHashEvidence(final.semantic.migration!.sourceChunks, final.semantic.migration!.sourceDocuments)).toEqual(sourceHashes);
    expect(final.semantic.migration?.sourceEdges).toEqual(original.sourceEdges);
    for (const plan of plans) await c21DecideFile({ fixture, layer: "tdd", scope: plan.scope,
      ...(selectedBytes.has(plan.target) ? { includeArtifactPaths: [plan.target] } : {}) });
    expect(await c21Impacts(fixture)).toEqual([]);
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "v029 real migration, reuse and unowned configuration TDD confirmation").phase).toBe("tdd-confirm");
    await e2ExpectFsdUnchanged(fixture, upper.semantic);
    expect(e2ReadLedger(fixture).epochs).toMatchObject({ prd: epochs.prd, fsd: epochs.fsd });
    const confirmed = await v028Current(fixture);
    expect(confirmed.semantic.documents).toEqual(final.semantic.documents);
    expect(confirmed.semantic.edges).toEqual(final.semantic.edges);
    expect(confirmed.semantic.testCoverage).toEqual(final.semantic.testCoverage);
    expect(confirmed.semantic.migration?.sourceChunks).toEqual(original.sourceChunks);
    expect(confirmed.semantic.migration?.sourceDocuments).toEqual(original.sourceDocuments);
    for (const [file, bytes] of selectedBytes) expect(fs.readFileSync(path.join(fixture.project.cwd, file))).toEqual(bytes);
  });
});

