import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type ProjectRoot } from "../src/foundation/root.js";
import { commitWriteSet } from "../src/foundation/io.js";
import { loadModel, saveModel, decodeRecord, encodeRecord, dumpModel } from "../src/foundation/yaml.js";
import { writeLocalConfig } from "../src/foundation/config.js";
import {
  hashMutation,
  hashSnapshot,
  hashStorage,
  encodeIndexedGraph,
  materializeSpecStorage,
  VersionMetaSchema,
  type LayerLifecycleState,
  type Specs,
  type VersionMeta,
} from "../src/doc-model/schemas.js";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import type * as Protocol from "../src/protocol/types.js";
import { IndexManager } from "../src/indexing/index-manager.js";
import {
  NewModelManager,
  applyLayerDecision,
  confirmLayer,
  reviewLayer,
  reopenLayer,
  readLayerLifecycleView,
} from "../src/new-model/model-manager.js";
import {
  buildInterfaceReviewContext,
  readInterfaceReviewRecords,
  type InterfaceReviewSubmission,
} from "../src/evidence/interface-review.js";
import {
  VersionManager,
  openVersion,
  readMigrationPreflight,
  readVersionHistory,
  readVersionSnapshot,
  readLayerOrigin as readLayerLifecycleState,
  readLayerConfirmations,
  readLayerLifecycleState as readHistoricalLayerLifecycleState,
  readLayerWorkingState,
  withLayerSourceReads,
  planLayerWorkingState,
  prepareLayerSource,
  readLayerSource,
  listLayerSourcePaths,
  prepareVersionProgress,
  versionMetadataLayout,
} from "../src/versioning/version-manager.js";
import { versionMerge } from "../src/versioning/merge-engine.js";
import { dispatch } from "../src/cli/dispatcher.js";
import { SpecGraphStore } from "../src/specgraph/graph-model.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { initializeProject } from "../src/init/init-manager.js";
import { writeRepositories } from "../src/init/repository-config.js";
import * as E3Project from "../src/init/repository-history.js";
import { prepareDelivery, type DeliveryPointer } from "../src/orchestration/context-delivery.js";
import { registerGenerationReceipt } from "../src/orchestration/generation-receipts.js";
import {
  commitAll as gitCommitAll,
  createLifecycleWorkspace,
  emptyGraph as e3EmptyGraph,
  git,
  gitBuffer as e3GitBytes,
  initializeRepository as initRepo,
  isolatedGitEnvironment,
  node as e3Node,
  writeFile,
  type LifecycleWorkspace,
} from "./fixtures/lifecycle.js";

const acceptanceProcess = vi.hoisted(() => ({
  started: undefined as ((args: readonly string[], cwd: string | URL | undefined) => void) | undefined,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("node:child_process")>();
  type Options = Record<string, unknown> | undefined;
  /** 语料只由本层发现；验收子进程仍运行内置回归，但不能再次枚举真实项目。 */
  const fixStdin = (opts: Options): Record<string, unknown> => {
    const env = { ...(opts?.["env"] as NodeJS.ProcessEnv | undefined ?? process.env) };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "AIT_CORPUS_DIRS") delete env[key];
    }
    const isolated = { ...opts, env };
    const stdio = opts?.["stdio"];
    if (stdio === undefined || stdio === "pipe") {
      return { ...isolated, stdio: ["ignore", "pipe", "pipe"] };
    }
    if (Array.isArray(stdio)) {
      const next = [...stdio];
      if (next[0] === "pipe") {
        next[0] = "ignore";
      }
      return { ...isolated, stdio: next };
    }
    return isolated;
  };
  const spawnSyncPatched = ((
    command: string,
    argsOrOptions?: readonly string[] | Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => {
    if (argsOrOptions === undefined) {
      return original.spawnSync(command, [], fixStdin(options));
    }
    if (Array.isArray(argsOrOptions)) {
      return original.spawnSync(command, argsOrOptions, fixStdin(options));
    }
    // spawnSync(command, options) 形态（readonly 数组在 isArray 反分支不窄化，显式断言）
    return original.spawnSync(
      command,
      [],
      fixStdin(argsOrOptions as Record<string, unknown>),
    );
  }) as typeof original.spawnSync;
  const spawn = ((...args: Parameters<typeof original.spawn>) => {
    const child = original.spawn(...args);
    const observe = acceptanceProcess.started;
    const argv = args[1];
    if (observe !== undefined && Array.isArray(argv)) {
      child.once("spawn", () => observe(argv, args[2]?.cwd));
    }
    return child;
  }) as typeof original.spawn;
  return { ...original, default: original, spawn, spawnSync: spawnSyncPatched };
});

const V = "v0.4";

const T = 30_000;

const fixtureWorkspaces: LifecycleWorkspace[] = [];

afterEach(() => {
  for (const workspace of fixtureWorkspaces.splice(0)) {
    try { workspace.cleanup(); }
    catch (error) { console.warn("临时项目清理失败：" + workspace.base, error); }
  }
});

interface Env {
  base: string;
  root: ProjectRoot;
}

function makeEnv(base: string): Env {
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
  fs.writeFileSync(path.join(pd, ".gitignore"), ".meta/snapshots/\n.ait/\nconfig.local.yaml\n");
  initRepo(pd);
  gitCommitAll(pd, "initial baseline");
  fs.writeFileSync(path.join(base, ".gitignore"), "project-docs/\n");
  initRepo(base);
  gitCommitAll(base, "initial host");
  return { base, root: { cwd: base, root: pd, docs, meta } };
}

const PRD_DOC = [
  "<!-- @id:[PRD]-demo -->",
  "## demo 产品 PRD",
  "",
  "### 概述",
  "demo 概述文本。",
  "",
  "### 范围",
  "管理 demo 的规格与制品版本。",
  "",
  "### 目标与度量",
  "合法版本能够完成确认与合入。",
  "",
  "### 反向要求",
  "- 不修改其它项目的历史。",
].join("\n");

const FSD_DOC = [
  "<!-- @id:[FSD]-demo -->",
  "## demo 功能分解根",
  "",
  "### 功能描述",
  "demo 域描述。",
  "",
  "### 反向要求",
  "- 不管理其它功能域。",
  "",
  "### 分解视图",
  "- implementation：demo 制品的实现。",
].join("\n");

const FSD_LEAF_DOC = [
  "<!-- @id:[FSD]-demo:implementation -->",
  "## demo 实现能力",
  "",
  "### 功能描述",
  "提供 demo 制品。",
  "",
  "### 能力契约",
  "导出 value，调用者能够读取当前版本的值。",
  "",
  "### 反向要求",
  "- 不修改其它制品。",
].join("\n");

const TDD_DOC = [
  "<!-- @id:[TDD]-demo -->",
  "## demo TDD",
  "",
  "```yaml",
  "target_file: src/demo.ts",
  "```",
  "",
  "### 技术栈",
  "TypeScript。",
  "",
  "### 实现约束",
  "仅修改 src/demo.ts，保持 ESM 导出。",
  "",
  "### 文件职责",
  "提供 demo 的 value 导出。",
  "",
  "### 代码结构",
  "export const value = 1;",
  "",
  "### 实现逻辑",
  "将当前版本的值作为常量导出。",
  "",
  "### 错误处理与边界条件",
  "无外部输入。",
  "",
  "### 单测要求",
  "确认导出值与当前版本一致。",
].join("\n");

async function buildContent(root: ProjectRoot): Promise<void> {
  const mgr = new NewModelManager(root);
  await mgr.createDocument("prd", "[PRD]-demo", {
    content: PRD_DOC,
    skipContext: true,
  });
  mgr.confirmLayer("prd");
  await mgr.createDocument("fsd", "[FSD]-demo", {
    content: FSD_DOC,
    parent: "[PRD]-demo",
    skipContext: true,
  });
}

async function advanceToCommit(root: ProjectRoot): Promise<VersionManager> {
  const vm = new VersionManager(root);
  vm.versionCreate(V);
  await buildContent(root);
  vm.versionCommit(V);
  return vm;
}

async function advanceToConfirm(root: ProjectRoot): Promise<{
  vm: VersionManager;
  confirm: Awaited<ReturnType<VersionManager["versionConfirm"]>>;
}> {
  const vm = await advanceToCommit(root);
  const confirm = await vm.versionConfirm(V);
  return { vm, confirm };
}

async function advanceToMerged(root: ProjectRoot): Promise<{
  vm: VersionManager;
  confirm: Awaited<ReturnType<VersionManager["versionConfirm"]>>;
  merge: Awaited<ReturnType<typeof versionMerge>>;
}> {
  const { vm, confirm } = await advanceToConfirm(root);
  const merge = await versionMerge(root, V);
  return { vm, confirm, merge };
}

function treeDigest(dir: string, omitAtRoot: readonly string[] = []): Map<string, string> {
  const out = new Map<string, string>();
  if (!fs.existsSync(dir)) {
    return out;
  }
  const walk = (cur: string): void => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (cur === dir && omitAtRoot.includes(entry.name)) continue;
      const abs = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        out.set(
          path.relative(dir, abs),
          createHash("sha256").update(fs.readFileSync(abs)).digest("hex"),
        );
      }
    }
  };
  walk(dir);
  return out;
}

function expectSameDigest(
  before: Map<string, string>,
  after: Map<string, string>,
): void {
  expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
  for (const [rel, hash] of before) {
    expect(after.get(rel)).toBe(hash);
  }
}

function metaPathOf(root: ProjectRoot, version: string): string {
  return path.join(root.meta, "versions", `${version}.yaml`);
}

function readMeta(root: ProjectRoot, version: string): VersionMeta {
  return loadModel(metaPathOf(root, version), VersionMetaSchema);
}

async function dispatchIn(
  cwd: string,
  argv: string[],
): Promise<Record<string, unknown>> {
  const prev = process.cwd();
  process.chdir(cwd);
  try {
    return (await dispatch(argv)) as unknown as Record<string, unknown>;
  } finally {
    process.chdir(prev);
  }
}

async function dispatchOk(
  cwd: string,
  argv: string[],
): Promise<Record<string, unknown>> {
  const res = await dispatchIn(cwd, argv);
  if (res["ok"] !== true) {
    throw new Error(`dispatch ${argv.join(" ")} 失败：${JSON.stringify(res)}`);
  }
  return res["data"] as Record<string, unknown>;
}

function seedRequirement(id: string, title: string): string {
  return [
    `<!-- @id:${id} -->`,
    `## 需求：${title}`,
    "",
    "### 功能描述",
    `${title}的需求文本。`,
    "",
    "**用户故事:** 作为维护者，我希望调整该需求，以便治理。",
    "",
    "#### 验收标准",
    "",
    "1. WHEN 版本确认与合入完成 THEN 系统 SHALL 能够从基线查到该需求。",
  ].join("\n");
}

async function createWithContext(
  root: ProjectRoot,
  layer: "prd" | "fsd" | "tdd",
  id: string,
  content: string,
  options: string[] = [],
): Promise<void> {
  const args = [layer, "create", id, ...options];
  const context = await dispatchOk(root.cwd, args);
  expect(typeof context["context_token"]).toBe("string");
  const result = await dispatchOk(root.cwd, [
    ...args, "--content", content, "--context-token", context["context_token"] as string,
  ]);
  expect(result["mode"]).toBe("written");
}

async function buildGenerationVersion(root: ProjectRoot): Promise<VersionManager> {
  await dispatchOk(root.cwd, ["version", "create", V]);
  await createWithContext(root, "prd", "[PRD]-demo",
    PRD_DOC + "\n\n" + seedRequirement("[PRD]-demo:behavior", "demo 制品"));
  await dispatchOk(root.cwd, ["prd", "confirm"]);
  await createWithContext(root, "fsd", "[FSD]-demo", FSD_DOC + "\n\n" + FSD_LEAF_DOC, ["--parent", "[PRD]-demo"]);
  await dispatchOk(root.cwd, ["fsd", "confirm"]);
  await createWithContext(root, "tdd", "[TDD]-demo", TDD_DOC,
    ["--parent", "[FSD]-demo:implementation"]);
  await dispatchOk(root.cwd, ["tdd", "confirm"]);
  return new VersionManager(root);
}

function deliverGeneration(root: ProjectRoot): DeliveryPointer {
  const workspace = fixtureWorkspaces.find(({ project }) => project.cwd === root.cwd);
  if (workspace === undefined) throw new Error("The legacy delivery requires an owned test workspace");
  // Keep the file delivery outside the checkout and under its workspace's cleanup.
  const temporaryRoot = vi.spyOn(e2MutableOs, "tmpdir").mockReturnValue(workspace.base);
  syncBuiltinESMExports();
  let pointer: DeliveryPointer;
  try {
    pointer = prepareDelivery(root, { tddRoot: "[TDD]-demo", version: V, output: "file" });
  } finally {
    temporaryRoot.mockRestore();
    syncBuiltinESMExports();
  }
  const bytes = fs.readFileSync(pointer.bundle_path);
  expect(bytes.length).toBe(pointer.bytes);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(pointer.sha256);
  return pointer;
}

function writeDemoArtifact(root: ProjectRoot, content = "export const value = 1;\n"): string {
  const target = path.join(root.cwd, "src", "demo.ts");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function registerReceipt(root: ProjectRoot, delivery: DeliveryPointer): void {
  const receipt = registerGenerationReceipt(root, { generation_token: delivery.generation_token });
  expect(receipt.bundle_sha256).toBe(delivery.sha256);
  expect(receipt.artifact_sha256).toBe(createHash("sha256")
    .update(fs.readFileSync(path.join(root.cwd, delivery.target_file))).digest("hex"));
}

async function generatedVersion(root: ProjectRoot): Promise<{
  vm: VersionManager; delivery: DeliveryPointer;
}> {
  const vm = await buildGenerationVersion(root);
  writeLocalConfig(root.meta, { generation_receipts: { enforcement: "block" } });
  const delivery = deliverGeneration(root);
  writeDemoArtifact(root);
  registerReceipt(root, delivery);
  return { vm, delivery };
}

function managedSnapshot(root: ProjectRoot): Map<string, string>[] {
  return [root.docs, root.meta, path.join(root.root, "versions")].map((dir) => treeDigest(dir));
}

function expectManagedUnchanged(root: ProjectRoot, before: Map<string, string>[]): void {
  const after = managedSnapshot(root);
  before.forEach((digest, index) => expectSameDigest(digest, after[index]!));
}

const e2MutableOs = createRequire(import.meta.url)("node:os") as typeof os;

interface E2ProjectFixture { base: string; project: Protocol.ProjectContext; baseline: Specs.MutationSnapshot; }

function e2Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    const issues = result.details?.issues.map((issue) => issue.message).join(" | ") ?? "";
    throw new Error(`${label}: ${result.code}: ${result.error}${issues === "" ? "" : ` | ${issues}`}`);
  }
  return result.data;
}

function versioningEntrypoint(): Parameters<typeof initializeProject>[0]["entrypoint"] {
  const manifest = JSON.parse(fs.readFileSync(path.join(e4OriginalRoot, "package.json"), "utf8")) as { bin: { ait: string } };
  return { nodePath: process.execPath, binPath: path.resolve(e4OriginalRoot, manifest.bin.ait) };
}

async function e2InitializeHistoricalGraphOne(base: string): Promise<E2ProjectFixture> {
  const initialized = e2Data(await initializeProject({ cwd: base, entrypoint: versioningEntrypoint() }), "initialize the real project fixture");
  expect(initialized.specificationState).toBe("empty");
  const project = initialized.context;
  const version = { kind: "baseline" } as const;
  const empty = e2Data(await readMutationSnapshot({ project, version }), "read the real empty /2 baseline");
  expect(empty.semantic).toMatchObject({ graphSchema: "ait-specgraph/2", chunks: [], edges: [], documents: [],
    artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [] });
  const graphEntry = empty.storage.entries.find(({ key }) => key.role === "graph");
  if (graphEntry?.state !== "loaded") throw new Error("The real initialization must write an empty baseline graph");

  // Omit the graph format marker in the production encoder to represent the historical /1 graph.
  const graph = e2Data(encodeIndexedGraph({ nodes: [], edges: [], artifacts: [], testCoverage: [],
    interfaceExports: [], dependencyUses: [] }), "encode the original /1 empty graph");
  const mode = fs.statSync(path.join(project.cwd, graphEntry.path)).mode & 0o7777;
  const written = e2Data(await commitWriteSet({ writeSet: { scope: { root: project.cwd }, changes: [{
    path: graphEntry.path, before: { state: "loaded", sha256: graphEntry.sha256 }, action: "write", bytes: graph, afterMode: mode,
  }] } }), "select the historical /1 graph in the isolated fixture");
  expect(written.changed).toEqual([graphEntry.path]);

  const baseline = e2Data(await readMutationSnapshot({ project, version }), "read the historical /1 baseline");
  expect(baseline.semantic.profile).toBe("spec-evolution/1");
  expect(baseline.semantic.graphSchema).toBeUndefined();
  expect(baseline.storage.entries.filter(({ key }) => key.role === "profile" || key.role === "index"))
    .toEqual(empty.storage.entries.filter(({ key }) => key.role === "profile" || key.role === "index"));
  return { base, project, baseline };
}

async function e2LegacyMigrationFixture(base: string, options?: { artifact?: boolean; indexOnlySummary?: string }): Promise<{
  root: ProjectRoot;
  project: Protocol.ProjectContext;
}> {
  const { root } = makeEnv(base);
  writeRepositories(root.cwd, {
    hostUrl: ".",
    docsUrl: "project-docs",
    hostBranch: "main",
    docsBranch: "main",
  });
  gitCommitAll(root.root, "record repository identities");
  if (options?.artifact === true) {
    const { vm } = await generatedVersion(root);
    await vm.versionConfirm(V);
    await versionMerge(root, V);
  } else if (options?.indexOnlySummary !== undefined) {
    // Seed the labelled legacy source before any version binds the baseline.
    const indexes = new IndexManager(root);
    const prdFile = path.join(root.docs, "prd", "[PRD]-demo.md");
    fs.writeFileSync(prdFile, PRD_DOC + "\n");
    const index = indexes.rebuildBaseline();
    const entry = index.chunks.find((chunk) => chunk.id === "[PRD]-demo");
    if (entry === undefined) throw new Error("Legacy fixture lost its original PRD index record");
    entry.summary = options.indexOnlySummary;
    saveModel(path.join(root.meta, "chunks-index.yaml"), index);
    new SpecGraphStore(root).sync();
    gitCommitAll(root.root, "legacy source with an index-only summary before its producing merge");

    const manager = new VersionManager(root);
    manager.versionCreate(V);
    const model = new NewModelManager(root);
    await model.createDocument("prd", "[PRD]-demo", {
      content: PRD_DOC + "\n\nThis legacy round preserves the index-only summary.",
      action: "modify", skipContext: true,
    });
    model.confirmLayer("prd");
    await model.createDocument("fsd", "[FSD]-demo", { content: FSD_DOC, parent: "[PRD]-demo", skipContext: true });
    manager.versionCommit(V);
    await manager.versionConfirm(V);
    await versionMerge(root, V);
  } else {
    await advanceToMerged(root);
  }
  return {
    root,
    project: { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta },
  };
}

const e3VERSION = "v1.0";

const e3REQUEST = "完整维护生成设计、真实 TEST 与版本交付，保留正常失败和明确主动回退。";

const e3PRD_FILE = "prd/[PRD]-generation.md";

const e3PRD_ROOT = "[PRD]-generation";

const e3PRD_REQ = "[PRD]-generation:workflow";

const e3FSD_FILE = "fsd/[FSD]-generation.md";

const e3FSD_ROOT = "[FSD]-generation";

const e3FSD_RESP = "[FSD]-generation:engine";

const e3FSD_TEST = "[FSD]-generation:TEST";

const e3TEST_FILE = "tdd/[TDD]-generation_test.md";

const e3TEST_TEST = "[TDD]-generation_test:TEST";

const e3IMPL_FILE = "tdd/[TDD]-generation_impl.md";

const e3IMPL_ROOT = "[TDD]-generation_impl";

const e3IMPL_TEST = "[TDD]-generation_impl:TEST";

const e3IMPL_ARTIFACT = "src/generated.ts";

let e3Sequence = 0;

function e3Data<T>(result: Protocol.Result<T>, label: string): T { return e2Data(result, label); }

function e3Sha256(value: string | Uint8Array): string {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

function e3MutationId(prefix: string): string {
  e3Sequence += 1;
  return `${prefix}-${String(e3Sequence).padStart(6, "0")}`;
}

function e3Add(
  id: string,
  file: string,
  content: string,
  after: string | null,
  reason: string,
): Extract<Specs.Decision, { action: "add" }> {
  return { id, action: "add", content, placement: { file, after }, reason };
}

function e3PrdChanges(): Specs.ChangeSet {
  const graph = e3EmptyGraph();
  graph.nodes.set.push(
    e3Node(e3PRD_ROOT, e3PRD_FILE, "prd", null, "root"),
    e3Node(e3PRD_REQ, e3PRD_FILE, "prd", e3PRD_ROOT, "responsibility"),
  );
  return {
    decisions: [
      e3Add(e3PRD_ROOT, e3PRD_FILE, [
        `<!-- @id:${e3PRD_ROOT} -->`,
        "## Generation 产品需求",
        "",
        "维护真实生成协调的产品边界。",
        "",
      ].join("\n"), null, "建立 PRD 根"),
      e3Add(e3PRD_REQ, e3PRD_FILE, [
        `<!-- @id:${e3PRD_REQ} -->`,
        "## 生成协调需求",
        "",
        "**用户故事:** 作为维护者，我希望生成设计和测试覆盖可闭合，以便安全进入生成。",
        "",
        "#### 验收标准",
        "1. WHEN TDD 出生并确认 THEN 系统 SHALL 交付唯一制品的生成上下文。",
        "",
      ].join("\n"), e3PRD_ROOT, "建立可验收需求"),
    ],
    graph,
  };
}

function e3FsdChunk(id: string, title: string, api: string, test = false): string {
  return [
    `<!-- @id:${id} -->`,
    `## ${title}`,
    test
      ? "1. WHEN 生成生命周期执行 THEN 系统 SHALL 验证正常流程、跨调用令牌失效和明确失败。"
      : "负责真实生成生命周期边界。",
    "### 对外接口",
    `export function ${api}(input: string): Promise<string>;`,
    "",
  ].join("\n");
}

function e3FsdChanges(): Specs.ChangeSet {
  const graph = e3EmptyGraph();
  graph.nodes.set.push(
    e3Node(e3FSD_ROOT, e3FSD_FILE, "fsd", null, "root"),
    e3Node(e3FSD_RESP, e3FSD_FILE, "fsd", e3FSD_ROOT, "responsibility"),
    e3Node(e3FSD_TEST, e3FSD_FILE, "fsd", e3FSD_ROOT, "test"),
  );
  graph.add.push(
    { src: e3PRD_ROOT, dst: e3FSD_ROOT, rel: "derives" },
    { src: e3PRD_REQ, dst: e3FSD_RESP, rel: "derives" },
  );
  return {
    decisions: [
      e3Add(e3FSD_ROOT, e3FSD_FILE, e3FsdChunk(e3FSD_ROOT, "Generation 根模块", "generationRoot"), null, "建立 FSD 根"),
      e3Add(e3FSD_RESP, e3FSD_FILE, e3FsdChunk(e3FSD_RESP, "Generation engine", "generateValue"), e3FSD_ROOT, "建立叶责任"),
      e3Add(e3FSD_TEST, e3FSD_FILE, e3FsdChunk(e3FSD_TEST, "TEST 模块验收", "verifyGeneration", true), e3FSD_RESP, "建立模块 TEST"),
    ],
    graph,
  };
}

function e3TddChunk(id: string, title: string, target: string, test = false): string {
  return [
    `<!-- @id:${id} -->`,
    `## ${title}`,
    "```yaml",
    `target_file: ${target}`,
    "```",
    test ? "验证正常生成与真实失败。" : "实现唯一目标文件并保持 ESM 输出。",
    "",
  ].join("\n");
}

function e3ImplementationTddBirth(): Specs.ChangeSet {
  const graph = e3EmptyGraph();
  graph.nodes.set.push(
    e3Node(e3IMPL_ROOT, e3IMPL_FILE, "tdd", null, "root"),
    e3Node(e3IMPL_TEST, e3IMPL_FILE, "tdd", e3IMPL_ROOT, "test"),
  );
  graph.add.push({ src: e3FSD_RESP, dst: e3IMPL_ROOT, rel: "details" });
  graph.artifactBindings.set.push({ tdd: e3IMPL_FILE, owner: e3IMPL_ROOT, target: e3IMPL_ARTIFACT });
  graph.testCoverage.set.push(
    {
      test: e3IMPL_TEST,
      kind: "unit",
      subjects: [e3IMPL_ROOT],
      testTdds: [e3TEST_FILE],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{ id: "unit_generation_impl", testTdd: e3TEST_FILE, scenario: null }],
    },
    {
      test: e3FSD_TEST,
      kind: "module",
      subjects: [e3FSD_RESP],
      testTdds: [e3TEST_FILE],
      childTests: [],
      unitTargets: [e3IMPL_TEST],
      requiredRuns: [{ id: "module_generation", testTdd: e3TEST_FILE, scenario: e3TEST_TEST }],
    },
  );
  return {
    decisions: [
      e3Add(e3IMPL_ROOT, e3IMPL_FILE, e3TddChunk(e3IMPL_ROOT, "Generation implementation", e3IMPL_ARTIFACT), null, "建立实现 TDD"),
      e3Add(e3IMPL_TEST, e3IMPL_FILE, e3TddChunk(e3IMPL_TEST, "Generation implementation TEST", e3IMPL_ARTIFACT, true), e3IMPL_ROOT, "建立单元判据"),
    ],
    graph,
  };
}

async function e3ReviewApply(input: {
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  scope: Parameters<typeof reviewLayer>[0]["scope"];
  changes: Specs.ChangeSet;
}) {
  const includeChunks = input.changes.migration?.chunks.map((entry) => entry.source_id).sort();
  const discussion = e3Data(await reviewLayer({
    project: input.project,
    layer: input.layer,
    request: e3REQUEST,
    scope: input.scope,
    ...(includeChunks === undefined ? {} : { includeChunks }),
  }), `${input.layer} review`);
  if (includeChunks !== undefined) {
    const current = e3Data(await readMutationSnapshot({ project: input.project, version: { kind: "version", id: e3VERSION } }), "E3 discussion exact source observations");
    for (const id of includeChunks) {
      const active = current.semantic.chunks.find((chunk) => chunk.id === id);
      const historical = current.semantic.migration?.sourceChunks.find((chunk) => chunk.id === id);
      if (active === undefined || historical === undefined || active.source.sha256 === historical.source.sha256) continue;
      const sources = discussion.input.items.flatMap((item) => [item.source, ...item.coveredChunks]);
      expect(sources).toEqual(expect.arrayContaining([active.source, historical.source]));
      expect(discussion.input.items.some((item) => item.content.includes(active.content))).toBe(true);
      expect(discussion.input.items.some((item) => item.view === "before" && item.content.includes(historical.content))).toBe(true);
    }
  }
  const request = {
    project: input.project,
    layer: input.layer,
    request: e3REQUEST,
    contextToken: discussion.contextToken,
    changes: input.changes,
    ...(includeChunks === undefined ? {} : { includeChunks }),
  };
  e3Data(await applyLayerDecision(request), `${input.layer} apply`);
  return request;
}

function e3ReviewSubmission(
  context: ReturnType<typeof buildInterfaceReviewContext> extends Protocol.Result<infer T> ? T : never,
): InterfaceReviewSubmission {
  return {
    protocol: "interface-review/1",
    mutationId: e3MutationId("interface-review"),
    requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "tdd-coverage-birth-e2e" },
    items: context.targets.map((target) => {
      const source = context.sources.find((candidate) => candidate.chunk_id === target.target_chunk);
      if (source === undefined) throw new Error(`missing review source ${target.target_chunk}`);
      const lines = source.content.split("\n");
      const line = lines.findIndex((entry) => entry.includes("export function"));
      const api = /export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];
      if (line < 0 || api === undefined) throw new Error(`missing review api ${target.target_chunk}`);
      const anchor = { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
      return {
        targetChunk: target.target_chunk,
        sourceFingerprint: target.source_fingerprint,
        checks: target.criteria.map((criterion) => ({
          criterion,
          verdict: "supported" as const,
          rationale: `${criterion} 的输入、结果和失败边界由完整接口来源支持。`,
          anchors: [anchor],
        })),
        scenarios: target.required_scenario_kinds.map((kind, index) => ({
          id: `${kind}_${index + 1}`,
          kind,
          api,
          inputJson: JSON.stringify(kind === "invalid_input" ? 42 : "input"),
          expectedResultJson: JSON.stringify(kind === "success" || kind === "compatibility"
            ? "ok"
            : { settled: "rejected", error: { code: kind === "failure_recovery" ? "READ_FAILED" : kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR" } }),
          continuation: kind === "success" || kind === "compatibility"
            ? "调用方 await 结果并继续读取当前版本状态。"
            : "调用方按稳定错误码停止并重新读取当前阶段。",
          basis: [anchor],
        })),
      };
    }),
  };
}

async function withVersionWorkspace<T>(work: (base: string) => Promise<T>): Promise<T> {
  const workspace = createLifecycleWorkspace({ prefix: "ait-versioning-", initializeGit: false });
  fixtureWorkspaces.push(workspace);
  const env = isolatedGitEnvironment(workspace.home, { name: "ait-test", email: "test@localhost" });
  delete env.AIT_CORPUS_DIRS;
  const previous = new Map<string, string | undefined>();
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(env)])) {
    const value = env[key];
    if (process.env[key] === value) continue;
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const originalHome = e2MutableOs.homedir;
  Object.defineProperty(e2MutableOs, "homedir", { value: () => workspace.home });
  syncBuiltinESMExports();
  try {
    return await work(workspace.project.cwd);
  } finally {
    Object.defineProperty(e2MutableOs, "homedir", { value: originalHome });
    syncBuiltinESMExports();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

interface E3Fixture {
  base: string; project: Protocol.ProjectContext; baseline: Specs.MutationSnapshot; startBytes: Buffer;
}

async function e3OpenFixture(base: string, options: { git?: boolean } = {}): Promise<E3Fixture> {
  const fixture = await e2InitializeHistoricalGraphOne(base);
  const startBytes = Buffer.from("export const value = 'version-start';\r\n// 原字节  \r\n", "utf8");
  writeFile(base, e3IMPL_ARTIFACT, startBytes);
  if (options.git !== false) {
    fs.writeFileSync(path.join(fixture.base, ".gitignore"), "project-docs/\n");
    initRepo(fixture.base); gitCommitAll(fixture.base, "original host");
    gitCommitAll(path.dirname(fixture.project.docsRoot), "historical /1 empty baseline");
  } else {
    const docsGit = path.join(path.dirname(fixture.project.docsRoot), ".git");
    fs.renameSync(docsGit, path.join(path.dirname(base), "initialized-docs.git"));
  }
  expect(e3Data(await openVersion({ project: fixture.project, version: e3VERSION }), "open").phase).toBe("empty");
  return { ...fixture, startBytes };
}

async function e3OpenHistoricalMigration(project: Protocol.ProjectContext, baselineFingerprint: Protocol.Sha256): Promise<void> {
  const version = { kind: "version", id: e3VERSION } as const;
  e3Data(await openVersion({ project, version: version.id,
    migration: { protocol: "spec-migration/1", baselineFingerprint } }), "open genuine Python migration source");
  const current = e3Data(await readMutationSnapshot({ project, version }), "empty conversion prestate");
  const capture = e3Data(await readLayerWorkingState({ project, version: version.id }), "empty conversion lifecycle");
  const { graphSchema, migration, revision: _revision, ...emptyBody } = current.semantic;
  expect(graphSchema).toBe("ait-specgraph/2");
  expect(current.history).toBeNull();
  if (capture === null || migration === undefined || current.semantic.chunks.length !== 0) {
    throw new Error("The historical fixture requires a real empty migration opening");
  }
  expect(capture.state.acceptedFiles).toEqual([]);
  expect(capture.state.historyLength).toBe(0);
  const { sourceProfile, targetGraphSchema: _targetFormat, artifactStates, ...original } = migration;
  expect(sourceProfile).toBe("legacy-v019");
  const historicalBody = { ...emptyBody, migration: { ...original, artifactStates: artifactStates.map(
    ({ targetOwnerChunk: _owner, ...state }) => ({ ...state, targetTddRoot: null }),
  ) } };
  const historical = { ...historicalBody, revision: e3Data(hashSnapshot(historicalBody), "historical /1 semantic identity") };
  const workingRoles = new Set<Specs.StorageRole>(["graph", "index", "history", "migration", "retiring"]);
  const { fingerprint: _fingerprint, ...observedStorage } = current.storage;
  const emptyStorage = { ...observedStorage, entries: observedStorage.entries.map((entry): Specs.StorageEntry =>
    workingRoles.has(entry.key.role) && entry.key.version?.kind === "version"
      ? { path: entry.path, key: entry.key, state: "absent" } : entry) };
  const prestate = { semantic: { ...emptyBody, revision: e3Data(hashSnapshot(emptyBody), "empty /1 semantic identity") },
    storage: { ...emptyStorage, fingerprint: e3Data(hashStorage(emptyStorage), "empty /1 storage identity") },
    policy: current.policy, profileState: current.profileState, history: null };
  const before = { ...prestate, revision: e3Data(hashMutation(prestate), "empty /1 mutation identity") };
  const encoded = e3Data(materializeSpecStorage({ before, after: historical, history: null, profileState: current.profileState }),
    "encode the historical /1 opening");
  const revision = e3Data(hashMutation({ ...prestate, semantic: historical, storage: encoded.storage }), "historical opening revision");
  const changes = encoded.writes.changes.map((write) => {
    const actual = current.storage.entries.find((entry) => entry.path === write.path);
    return actual?.state === "loaded" ? { ...write, before: { state: "loaded" as const, sha256: actual.sha256 } } : write;
  });
  const metadataPath = e3Data(versionMetadataLayout({ version: version.id }), "historical metadata path").projectPath;
  const metadataBytes = fs.readFileSync(path.join(project.cwd, metadataPath));
  const metadata = e3Data(decodeRecord({ format: "yaml", bytes: metadataBytes }), "empty migration metadata").value as {
    lifecycle: { baseRevision: string; mutationRevision: string };
  };
  expect(metadata.lifecycle.baseRevision).toBe(current.revision);
  metadata.lifecycle.baseRevision = revision;
  metadata.lifecycle.mutationRevision = revision;
  const capturedState = e3Data(decodeRecord({ format: "json", bytes: capture.before }), "decode the actual opening state").value;
  if (capturedState === null || typeof capturedState !== "object" || Array.isArray(capturedState)) {
    throw new Error("The captured opening state must be a record");
  }
  const stateBase = capturedState["base"];
  if (stateBase === null || typeof stateBase !== "object" || Array.isArray(stateBase)) {
    throw new Error("The captured opening state must contain the original base reference");
  }
  const stateBytes = e3Data(encodeRecord({ format: "json", value: { ...capturedState,
    base: { ...stateBase, revision, sha256: historical.revision }, semanticRevision: historical.revision,
  } }), "encode the preserved opening state and historical graph identity").bytes;
  changes.push(
    { path: metadataPath, before: { state: "loaded", sha256: e3Sha256(metadataBytes) },
      action: "write", bytes: Buffer.from(dumpModel(metadata)) },
    { path: `project-docs/.meta/spec-lifecycle/${version.id}.json`, before: { state: "loaded", sha256: e3Sha256(capture.before) },
      action: "write", bytes: stateBytes },
  );
  e3Data(await commitWriteSet({ writeSet: { scope: { root: project.cwd }, changes } }), "materialize the isolated historical fixture");
  const observed = e3Data(await readMutationSnapshot({ project, version }), "read the historical /1 migration opening");
  expect(observed.revision).toBe(revision);
  expect(observed.semantic).toEqual(historical);
  expect(observed.semantic.graphSchema).toBeUndefined();
}

type E3MigrationChange = NonNullable<Specs.ChangeSet["migration"]>;

function e3MigrationChanges(input: {
  snapshot: Specs.Snapshot;
  layer: Protocol.Layer;
  changes: Specs.ChangeSet;
  artifacts?: "reuse" | "regenerate" | "retire";
}): Specs.ChangeSet {
  const migration = input.snapshot.migration;
  if (migration === undefined) throw new Error("E3 migration source is absent");
  const chunks: E3MigrationChange["chunks"] = migration.sourceChunks.filter((source) => source.layer === input.layer).map((source) => {
    const document = migration.sourceDocuments.find((candidate) => candidate.file === source.file);
    const range = document?.chunks.find((candidate) => candidate.id === source.id);
    if (range?.sha256 !== source.source.sha256) throw new Error("E3 lost an exact original source range " + source.id);
    const target = input.layer === "prd" ? (source.containingChunk === null ? e3PRD_ROOT : e3PRD_REQ)
      : input.layer === "fsd" ? (source.containingChunk === null ? e3FSD_ROOT : e3FSD_RESP) : e3IMPL_ROOT;
    const retire = input.layer === "tdd" && input.artifacts === "retire";
    return { source_id: source.id, before_hash: range.sha256, action: retire ? "retire" : "replace",
      target_ids: retire ? [] : [target], reason: retire ? "明确退役旧设计并保留原来源" : "逐源审阅后由同层完整目标承接" };
  });
  const action = input.artifacts;
  const artifacts: E3MigrationChange["artifacts"] = action === undefined ? [] : migration.artifacts
    .filter((entry) => entry.owner !== null)
    .map((entry) => ({ source_path: entry.path, before_sha256: entry.sha256, action,
      target_tdd_root: action === "retire" ? null : e3IMPL_ROOT,
      reason: action === "retire" ? "显式退出旧制品，后续以真实删除回执闭合"
        : action === "reuse" ? "保留已纳管原路径、原字节及相容的当前完整设计"
          : "新设计需要实际写入和真实回执" }));
  return { ...input.changes, migration: { protocol: "spec-migration/1", chunks, artifacts, auxiliary_files: [] } };
}

function e3ReadMergedBinding(root: ProjectRoot, version: string): E3Project.Binding {
  const metadata = readMeta(root, version);
  if (typeof metadata.code_result !== "string") throw new Error("Historical version has no host binding");
  const hostCommit = metadata.code_result;
  const docsCommit = git(root.root, ["rev-parse", "refs/tags/" + version + "^{commit}"]);
  const inside = e3Data(decodeRecord({ format: "yaml", bytes: e3GitBytes(root.root,
    ["show", docsCommit + ":.meta/versions/" + version + ".yaml"]) }), "merged binding inside D");
  expect(VersionMetaSchema.parse(inside.value)).toMatchObject({ phase: "merged", docs_commit: null,
    code_result: hostCommit, revert_anchor: { docs_ref: version, code_result: hostCommit } });
  return { version, docsCommit, hostCommit, docsAnchor: version };
}

const e4OriginalRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const e4TEST_ARTIFACT = "tests/e4_engine.test.cjs";

function e4Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error("E4 " + label + ": " + result.code + ": " + result.error + "\n" + JSON.stringify(result.details));
  return result.data;
}

function e4Failure<T>(result: Protocol.Result<T>, code?: Protocol.ErrorCode): Protocol.Failure {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("E4 expected a rejected operation");
  if (code !== undefined) expect(result.code).toBe(code);
  expect(result.details?.issues.length).toBeGreaterThan(0);
  return result;
}

async function e4ReviewApply(project: Protocol.ProjectContext, layer: Protocol.Layer,
  scope: Parameters<typeof reviewLayer>[0]["scope"], changes: Specs.ChangeSet): Promise<void> {
  const includeChunks = changes.migration?.chunks.map((entry) => entry.source_id).sort();
  const discussion = e4Data(await reviewLayer({ project, layer, request: e3REQUEST, scope,
    ...(includeChunks === undefined ? {} : { includeChunks }) }), layer + " discussion");
  e4Data(await applyLayerDecision({ project, layer, request: e3REQUEST,
    contextToken: discussion.contextToken, changes,
    ...(includeChunks === undefined ? {} : { includeChunks }) }),
    layer + " accepted decision");
}

function encodeHistoricalInlineLifecycle(state: LayerLifecycleState): Buffer {
  const { project: _semanticProject, ...semantic } = state.base.semantic;
  const { project: _storageProject, entries, ...storage } = state.base.storage;
  const wire = { ...state, base: { ...state.base, semantic, storage: { ...storage,
    entries: entries.map((entry) => entry.state === "absent" ? entry : {
      path: entry.path, key: entry.key, state: entry.state, sha256: entry.sha256,
      bytesBase64: Buffer.from(entry.bytes).toString("base64"),
    }),
  } } };
  const { bytes } = e3Data(encodeRecord({ format: "json", value: JSON.parse(JSON.stringify(wire)) }),
    "encode a valid historical inline lifecycle file");
  return Buffer.from(bytes);
}

async function e4DirectTestDesign(project: Protocol.ProjectContext, version: Extract<Protocol.VersionRef, { kind: "version" }>,
  implementationTarget: string, unitTarget: string, options: {
    moduleTarget?: string;
    execution?: Readonly<Record<string, Specs.TestRunExecution>>;
    migration?: Record<"fsd" | "tdd", E3MigrationChange>;
  } = {}): Promise<void> {
  const { moduleTarget = e4TEST_ARTIFACT, execution, migration } = options;
  const requiredRun = (id: string): Specs.TestCoverage["requiredRuns"][number] => ({ id, scenario: null,
    ...(execution?.[id] === undefined ? {} : { execution: execution[id] }) });
  const fsd = e3FsdChanges();
  const coverage: Specs.TestCoverage = { test: e3FSD_TEST, kind: "module", subjects: [e3FSD_RESP],
    testTdds: [], childTests: [], unitTargets: [], requiredRuns: [requiredRun("module_generation"), requiredRun("quality_generation_test")] };
  fsd.graph.add = [{ src: e3PRD_ROOT, dst: e3FSD_ROOT, rel: "derives" }];
  fsd.graph.artifactBindings.set = [{ owner: e3FSD_TEST, target: moduleTarget }];
  fsd.graph.testCoverage.set = [coverage];
  for (const decision of fsd.decisions) if (decision.action === "add" && decision.id === e3FSD_TEST) {
    decision.content = decision.content.replace("### 对外接口",
      "```yaml\ntarget_file: " + moduleTarget + "\n```\n\n### 对外接口");
  }
  if (migration !== undefined) fsd.migration = migration.fsd;
  await e4ReviewApply(project, "fsd", { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT }, fsd);
  const fsdSource = e4Data(await readMutationSnapshot({ project, version }), "actual direct FSD design");
  const review = e4Data(buildInterfaceReviewContext({ snapshot: fsdSource.semantic, existing: [] }), "review the FSD design");
  e4Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(review) }), "confirm the FSD");

  const tdd = e3ImplementationTddBirth();
  for (const decision of tdd.decisions) if (decision.action === "add" && decision.id === e3IMPL_ROOT) {
    decision.content = decision.content.replace(e3IMPL_ARTIFACT, implementationTarget);
  }
  tdd.graph.artifactBindings.set = [{ owner: e3IMPL_ROOT, target: implementationTarget }, { owner: e3IMPL_TEST, target: unitTarget }];
  tdd.graph.testCoverage.set = [
    { test: e3IMPL_TEST, kind: "unit", subjects: [e3IMPL_ROOT], testTdds: [], childTests: [], unitTargets: [],
      requiredRuns: [requiredRun("unit_generation_impl")] },
    { ...coverage, unitTargets: [e3IMPL_TEST] },
  ];
  for (const decision of tdd.decisions) if (decision.action === "add" && decision.id === e3IMPL_TEST) {
    decision.content = decision.content.replace(e3IMPL_ARTIFACT, unitTarget);
  }
  if (migration !== undefined) tdd.migration = migration.tdd;
  await e4ReviewApply(project, "tdd", { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, tdd);
}

const e4MutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;

describe("unit_version_history", () => {
  it("binds a /2 target-file projection to its own recorded TDD change", { timeout: 120_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const { context: project } = e4Data(await initializeProject({ cwd: base, name: "version_source_projection",
        entrypoint: versioningEntrypoint() }), "initialize for a direct TEST graph");
      const version = { kind: "version", id: e3VERSION } as const;
      e4Data(await openVersion({ project, version: version.id }), "open the /2 version");
      await e4ReviewApply(project, "prd", { kind: "prd", file: e3PRD_FILE }, e3PrdChanges());
      e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the governing PRD");

      const unitTarget = "tests/generated.unit.test.ts";
      await e4DirectTestDesign(project, version, e3IMPL_ARTIFACT, unitTarget);
      const state = e4Data(await readLayerWorkingState({ project, version: version.id }), "registered TDD change");
      const accepted = state?.state.acceptedFiles.find(({ file }) => file === e3IMPL_FILE);
      if (accepted?.batchId == null) throw new Error("Expected a TDD source registered by an actual change batch");
      const observation = e4Data(await readMutationSnapshot({ project, version, scope: { files: [], ids: [] } }),
        "read indexed source identities");
      const input = { project, version: version.id, source: accepted.source };
      await withLayerSourceReads(async () => {
        const complete = e4Data(await readLayerSource(input, observation), "read the whole registered source");
        const selected = e4Data(await readLayerSource({ ...input, designFile: e3IMPL_FILE }, observation), "read the registered TDD alone");
        expect(complete.documents.map(({ file }) => file)).toContain(e3FSD_FILE);
        expect(selected.documents).toEqual(complete.documents.filter(({ file }) => file === e3IMPL_FILE));
        expect(selected.chunks).toEqual(complete.chunks.filter(({ file }) => file === e3IMPL_FILE));
        expect(selected.edges).toEqual([{ src: e3FSD_RESP, dst: e3IMPL_ROOT, rel: "details" }]);
        expect(selected.artifacts).toHaveLength(2);
        expect(selected.artifacts).toEqual(complete.artifacts.filter(({ owner }) => owner === e3IMPL_ROOT || owner === e3IMPL_TEST));
        expect(selected.testCoverage).toEqual([expect.objectContaining({ test: e3IMPL_TEST, kind: "unit", subjects: [e3IMPL_ROOT] })]);
        expect(selected.testCoverage).toEqual(complete.testCoverage.filter(({ test }) => test === e3IMPL_TEST));
        expect(complete.revision).toBe(accepted.source.revision);
        expect(selected.revision).not.toBe(complete.revision);

        const before = treeDigest(base);
        for (const invalid of [
          { ...input, designFile: e3TEST_FILE },
          { ...input, designFile: e3IMPL_FILE, source: { ...input.source, sha256: "0".repeat(64) } },
        ]) {
          expect(await readLayerSource(invalid, observation)).toMatchObject({ ok: false, code: "SOURCE_INVALID",
            details: { effect: "none", issues: [expect.objectContaining({ file: invalid.designFile })] } });
        }
        expectSameDigest(before, treeDigest(base));
        expect(e4Data(await readLayerSource({ ...input, designFile: e3IMPL_FILE }, observation),
          "the valid file remains readable after rejected selections")).toEqual(selected);

        const fsdInput = { project, version: version.id, layer: "fsd" as const };
        const batch = observation.history?.batches.find(({ validation }) => validation.stage === "fsd");
        if (batch === undefined) throw new Error("Expected the actual FSD change in this version");
        const change = path.join(project.metaRoot, "changes", batch.id + ".yaml");
        const reads = vi.spyOn(e4MutableFs.promises, "readFile");
        const opens = vi.spyOn(e4MutableFs.promises, "open");
        try {
          const [graph] = e4Data(await readLayerConfirmations({ ...fsdInput, projection: "graph" }, observation, true),
            "read the confirmed FSD graph for TDD");
          if (graph === undefined) throw new Error("Expected the effective FSD confirmation");
          expect(graph.batchIds).toEqual([batch.id]);
          expect([...reads.mock.calls, ...opens.mock.calls].some(([file]) => typeof file === "string" && file.endsWith(".md")))
            .toBe(false);
          const [body] = e4Data(await readLayerConfirmations({ ...fsdInput,
            sources: [{ confirmationId: graph.id, sourceIds: [e3FSD_RESP] }],
          }, observation), "read the original confirmed responsibility");
          const [responsibility] = body?.after.chunks ?? [];
          if (body === undefined || responsibility === undefined) throw new Error("Expected the selected FSD responsibility");
          expect(body).toMatchObject({ id: graph.id, batchIds: graph.batchIds,
            beforeRevision: graph.beforeRevision, afterRevision: graph.afterRevision });
          const { content, ...source } = responsibility;
          expect(content).toContain("export function generateValue(input: string): Promise<string>;");
          expect(graph.after.chunks.find(({ id }) => id === e3FSD_RESP)).toEqual(source);
          expect(reads.mock.calls.filter(([file]) => file === change)).toHaveLength(1);
        } finally {
          opens.mockRestore();
          reads.mockRestore();
        }
      });

      const fullObservation = e4Data(await readMutationSnapshot({ project, version }), "read the complete current observation");
      const historyPath = path.join(project.metaRoot, "spec-history", version.id + ".json");
      const historyText = fs.readFileSync(historyPath, "utf8");
      const reads = vi.spyOn(e4MutableFs.promises, "readFile");
      const parses = vi.spyOn(JSON, "parse");
      const expectHistoryReads = (count: number) => {
        expect(reads.mock.calls.filter(([file]) => file === historyPath)).toHaveLength(count);
        expect(parses.mock.calls.filter(([text]) => text === historyText)).toHaveLength(count);
        reads.mockClear();
        parses.mockClear();
      };
      try {
        const observedSource = e4Data(await readLayerSource(input, fullObservation), "read the accepted source with its observation");
        expectHistoryReads(0);
        const independentSource = e4Data(await readLayerSource(input), "read the accepted source independently");
        expectHistoryReads(1);
        expect(independentSource).toEqual(observedSource);

        const fsdGraphInput = { project, version: version.id, layer: "fsd", projection: "graph" } as const;
        const observedGraph = e4Data(await readLayerConfirmations(fsdGraphInput, fullObservation, true),
          "read the confirmed FSD graph with its observation");
        expectHistoryReads(0);
        const independentGraph = e4Data(await readLayerConfirmations(fsdGraphInput, undefined, true),
          "read the confirmed FSD graph independently");
        expectHistoryReads(1);
        expect(independentGraph).toEqual(observedGraph);
      } finally {
        parses.mockRestore();
        reads.mockRestore();
      }

      const selection = { project, version: version.id };
      const root = { cwd: base, root: path.dirname(project.docsRoot), docs: project.docsRoot, meta: project.metaRoot };
      const implScope = { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP } as const;
      const reviewTdd = async () => e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: implScope }),
        "discuss the directly owned TDD");
      const confirmTdd = () => confirmLayer({ project, layer: "tdd" });
      const readCurrent = async () => e4Data(await readMutationSnapshot({ project, version }), "direct graph and history");
      const readConfirmations = async (layer: "fsd" | "tdd") => e4Data(await readLayerConfirmations({
        ...selection, layer, projection: "identities",
      }), "effective " + layer + " confirmations");
      const confirmFsd = async () => {
        const { semantic } = await readCurrent();
        const { records } = e4Data(await readInterfaceReviewRecords(selection), "current FSD review records");
        const review = e4Data(buildInterfaceReviewContext({ snapshot: semantic, existing: records }), "current FSD review context");
        return confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(review) });
      };
      const oldDiscussion = await reviewTdd();
      const beforeInitial = await readCurrent();
      const initialProposal = e4Data(await prepareVersionProgress({ ...selection, before: beforeInitial, working: beforeInitial,
        layer: "tdd", expectedPhase: "tdd-creating", nextPhase: "tdd-confirm", commit: "pending" }), "first TDD confirmation proposal");
      expect(initialProposal).not.toHaveProperty("confirmedRetentions");
      const initial = e4Data(await confirmTdd(), "confirm the original directly owned TDD");
      expect(initial).toMatchObject({ phase: "tdd-confirm", confirmedBatchIds: [accepted.batchId] });
      const original = await readCurrent();
      const expectChunkStates = async (phase: Protocol.Phase, openLayers: Protocol.Layer[]) => {
        const expected = original.semantic.chunks.map(({ id, layer }) => ({
          id, layer, action: "add", state: openLayers.includes(layer) ? "working" : "committed",
        } as const));
        const detail = e4Data(await readVersionSnapshot(selection), "detailed version state in " + phase);
        expect(detail.phase).toBe(phase);
        expect(detail.chunkStates).toHaveLength(expected.length);
        expect(detail.chunkStates).toEqual(expect.arrayContaining(expected));

        const counts = {
          prd: { working: 0, staged: 0, committed: 0 },
          fsd: { working: 0, staged: 0, committed: 0 },
          tdd: { working: 0, staged: 0, committed: 0 },
        };
        for (const { layer, state } of detail.chunkStates) counts[layer][state]++;
        const session = e4Data(await readVersionSnapshot({ project, projection: "session" }), "session counts in " + phase);
        expect(session).toMatchObject({ version: version.id, phase, counts });
      };
      await expectChunkStates("tdd-confirm", []);
      const originalFsd = await readConfirmations("fsd");
      const originalTdd = await readConfirmations("tdd");
      const originalState = e4Data(await readLayerWorkingState(selection), "original confirmed design sources")!.state;
      const documents = path.join(root.root, "versions", version.id);
      const changes = path.join(project.metaRoot, "changes");
      const originalDocuments = treeDigest(documents);
      const originalChanges = treeDigest(changes);
      const expectSameDesign = async () => {
        const current = await readCurrent();
        expect(current.semantic).toEqual(original.semantic);
        expect(current.history).toEqual(original.history);
        expectSameDigest(originalDocuments, treeDigest(documents));
        expectSameDigest(originalChanges, treeDigest(changes));
      };

      expect(e4Data(await reopenLayer({ project, layer: "tdd" }), "reopen only the TDD"))
        .toMatchObject({ phase: "tdd-creating", restoredFiles: [], invalidated: { chunks: [e3IMPL_ROOT, e3IMPL_TEST] } });
      await expectChunkStates("tdd-creating", ["tdd"]);
      const reopenedTdd = e4Data(await readLayerWorkingState(selection), "TDD reopened under a new generation")!;
      expect(reopenedTdd.state.epochs).toEqual({ ...originalState.epochs, tdd: originalState.epochs.tdd + 1 });
      expect(reopenedTdd.state.acceptedFiles).toEqual(originalState.acceptedFiles);
      const beforeStale = managedSnapshot(root);
      expect(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST, contextToken: oldDiscussion.contextToken,
        changes: { decisions: [], graph: e3EmptyGraph() } })).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE" });
      expectManagedUnchanged(root, beforeStale);
      const withoutTdd = e4Data(planLayerWorkingState({ project, capture: reopenedTdd,
        state: { ...reopenedTdd.state, acceptedFiles: reopenedTdd.state.acceptedFiles.filter(({ file }) => file !== e3IMPL_FILE) } }),
      "prepare a fixture with the TDD acceptance missing");
      e4Data(await commitWriteSet({ writeSet: withoutTdd }), "remove only the TDD acceptance for the negative case");
      try {
        const beforeMissing = managedSnapshot(root);
        const missing = e4Failure(await confirmTdd(), "IMPACT_UNRESOLVED");
        expect(missing.details).toMatchObject({ effect: "none", issues: [e3IMPL_ROOT, e3IMPL_TEST].map(chunk =>
          expect.objectContaining({ file: e3IMPL_FILE, chunk, severity: "block", field: "confirmationSources" })) });
        await expectChunkStates("tdd-creating", ["tdd"]);
        expectManagedUnchanged(root, beforeMissing);
      } finally {
        fs.writeFileSync(path.join(project.metaRoot, "spec-lifecycle", version.id + ".json"), reopenedTdd.before);
      }

      await expectSameDesign();
      expect(e4Data(await confirmTdd(), "reconfirm the identical TDD source without new decisions"))
        .toMatchObject({ phase: "tdd-confirm", confirmedBatchIds: [accepted.batchId] });
      expect(await readConfirmations("tdd")).toEqual([...originalTdd, expect.objectContaining({ batchIds: [], changedChunks: [] })]);
      await expectChunkStates("tdd-confirm", []);

      expect(e4Data(await reopenLayer({ project, layer: "fsd" }), "reopen the parent design"))
        .toMatchObject({ phase: "fsd-creating", restoredFiles: [], invalidated: { chunks: expect.arrayContaining([e3FSD_RESP, e3IMPL_ROOT]) } });
      await expectChunkStates("fsd-creating", ["fsd", "tdd"]);
      expect(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: implScope }))
        .toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
      expect(e4Data(await confirmFsd(), "reconfirm the same FSD responsibilities").phase).toBe("fsd-confirm");
      expect(await readConfirmations("fsd")).toEqual([...originalFsd, expect.objectContaining({ batchIds: [], changedChunks: [] })]);
      const discussion = await reviewTdd();
      expect(discussion.input.requiredDecisions).toEqual([e3IMPL_ROOT, e3IMPL_TEST]);
      expect(discussion.input.targetStates).toEqual([]);
      expect(discussion.input.upstreamChanges).toEqual([]);
      const lifecycle = e4Data(await readLayerLifecycleView(selection), "current TDD pending sources");
      expect(lifecycle.pending).toEqual([]);
      expect(lifecycle.targetStates ?? []).toEqual([]);
      const afterFsd = e4Data(await readLayerWorkingState(selection), "retained TDD acceptance after the FSD reconfirmation")!;
      expect(afterFsd.state.acceptedFiles.find(({ file }) => file === e3IMPL_FILE)).toEqual(accepted);
      await expectChunkStates("fsd-confirm", ["tdd"]);
      expect(e4Data(await confirmTdd(), "directly reconfirm the retained TDD after the FSD confirmation"))
        .toMatchObject({ phase: "tdd-confirm", confirmedBatchIds: [accepted.batchId] });
      await expectChunkStates("tdd-confirm", []);
      await expectSameDesign();

      e4Data(await reopenLayer({ project, layer: "prd" }), "reopen the governing requirement for a real change");
      await expectChunkStates("prd-creating", ["prd", "fsd", "tdd"]);
      const requirement = original.semantic.chunks.find(({ id }) => id === e3PRD_REQ)!;
      const prd = original.semantic.documents.find(({ file }) => file === e3PRD_FILE)!;
      const note = "2. WHEN the service rejects an input THEN it SHALL preserve the previous result.";
      await e4ReviewApply(project, "prd", { kind: "prd", file: e3PRD_FILE }, { graph: e3EmptyGraph(), decisions: [{
        id: requirement.id, action: "modify", reason: "Add a real requirement for rejected input",
        before: { file: prd.file, documentSha256: prd.sha256, range: prd.chunks.find(({ id }) => id === requirement.id)! },
        content: requirement.content.trimEnd() + "\n" + note + "\n",
      }] });
      const changed = await readCurrent();
      const prdBatch = changed.history?.batches.at(-1);
      expect(prdBatch?.changes.decisions.map(({ id, action }) => [id, action])).toEqual([[e3PRD_REQ, "modify"]]);
      expect(e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the new requirement source").confirmedBatchIds)
        .toContain(prdBatch?.id);
      const head = e4Data(await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }), "current indexed phase source");
      const progress = e4Data(await prepareVersionProgress({ ...selection, before: head, working: head, layer: "fsd",
        expectedPhase: "prd-confirm", nextPhase: "fsd-creating", commit: "none" }), "open FSD without a new decision");
      e4Data(await commitWriteSet({ writeSet: progress.writes }), "save the FSD phase transition");
      const beforeUnaccepted = managedSnapshot(root);
      const refused = e4Failure(await confirmFsd());
      expect(["SPEC_INVALID", "IMPACT_UNRESOLVED"]).toContain(refused.code);
      expect(refused.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
        expect.objectContaining({ file: e3FSD_FILE, severity: "block" }),
      ]) });
      expect(e4Data(await readVersionSnapshot(selection), "changed upstream keeps FSD open").phase).toBe("fsd-creating");
      expectManagedUnchanged(root, beforeUnaccepted);
    });
  });

  it("preserves a legacy index-only PRD summary through migration, accepted sources and the next discussion while rejecting real summary conflicts", { timeout: 120_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const originalId = "[PRD]-demo", capturedSummary = "原索引摘要 Ω：完整承接旧产品边界";
      const { root, project } = await e2LegacyMigrationFixture(base, { indexOnlySummary: capturedSummary });
      const indexFile = path.join(root.meta, "chunks-index.yaml");
      const indexBytes = fs.readFileSync(indexFile);
      const producingCommit = e3ReadMergedBinding(root, V).docsCommit;
      expect(e3GitBytes(root.root, ["show", producingCommit + ":.meta/chunks-index.yaml"])).toEqual(indexBytes);
      const legacy = e3Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "read genuine legacy index summary");
      const original = legacy.semantic.chunks.find((entry) => entry.id === originalId)!;
      const document = legacy.semantic.documents.find((entry) => entry.file === original.file)!;
      const documentPath = path.join(root.docs, original.file), rawBytes = fs.readFileSync(documentPath);
      const parsed = e3Data(parseSpecDocument({ file: document.file, version: document.version, content: document.content }), "parse original summary-free Markdown");
      expect(parsed.chunks.find((entry) => entry.id === originalId)?.summary).toBeNull();
      expect(original.summary).toBe(capturedSummary);
      expect(document.content).not.toContain("@summary");
      expect(Buffer.from(document.content, "utf8")).toEqual(rawBytes);
      const preflight = e3Data(await readMigrationPreflight({ project }), "index-summary migration preflight");
      await e3OpenHistoricalMigration(project, preflight.baselineFingerprint);
      const opened = e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "captured legacy summary after open");
      const expectOriginal = (snapshot: Specs.Snapshot) => {
        expect(snapshot.migration?.sourceChunks.find((entry) => entry.id === originalId)).toEqual(original);
        expect(snapshot.migration?.sourceDocuments.find((entry) => entry.file === document.file)).toEqual(document);
        expect(document.sha256).toBe(e3Sha256(rawBytes));
        for (const range of document.chunks) {
          const bytes = rawBytes.subarray(range.startByte, range.endByte);
          const source = snapshot.migration!.sourceChunks.find((entry) => entry.id === range.id)!;
          expect(Buffer.from(source.content, "utf8")).toEqual(bytes);
          expect(source.source.sha256).toBe(e3Sha256(bytes));
          expect(range.sha256).toBe(source.source.sha256);
        }
      };
      expectOriginal(opened.semantic);
      const applied = await e3ReviewApply({ project, layer: "prd", scope: { kind: "prd", file: e3PRD_FILE },
        changes: e3MigrationChanges({ snapshot: opened.semantic, layer: "prd", changes: e3PrdChanges() }) });
      expect(applied.includeChunks).toContain(originalId);
      const current = e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "accepted migration summary");
      expectOriginal(current.semantic);
      const capture = e3Data(await readLayerWorkingState({ project, version: e3VERSION }), "actual accepted summary source reference");
      if (capture === null) throw new Error("Summary migration did not persist current accepted facts");
      const accepted = capture.state.acceptedFiles.find((entry) => entry.file === e3PRD_FILE)!;
      expect(accepted.batchId).toBe(current.history!.batches.at(-1)!.id);
      const source = e3Data(await readLayerSource({ project, version: e3VERSION, source: accepted.source }), "read saved index-summary source");
      expectOriginal(source);
      expect(source.revision).toBe(accepted.source.revision);
      const stable = treeDigest(root.cwd);
      const savedAgain = e3Data(await prepareLayerSource({ project, version: e3VERSION, snapshot: source }), "prepare the same complete summary source");
      expect(savedAgain.source).toEqual(accepted.source);
      expect(savedAgain.writes.changes).toEqual([]);
      expect(e3Data(await readLayerSource({ project, version: e3VERSION, source: savedAgain.source }), "reread unchanged summary source")).toEqual(source);
      const next = e3Data(await reviewLayer({ project, layer: "prd", request: e3REQUEST,
        scope: { kind: "prd", file: e3PRD_FILE }, includeChunks: [originalId] }), "next discussion preserves accepted original metadata and bytes");
      expect(next.input.migration?.sourceChunks.find((entry) => entry.id === originalId)).toEqual(original);
      expect(next.input.items.some((item) => item.view === "before" && item.projection === "document"
        && item.source.file === document.file && item.content === document.content && item.source.sha256 === document.sha256)).toBe(true);

      for (const kind of ["explicit-raw-summary", "current-summary"] as const) {
        const damaged = structuredClone(source);
        const id = kind === "current-summary" ? damaged.chunks[0]!.id : originalId;
        if (kind === "current-summary") damaged.chunks[0]!.summary = capturedSummary;
        else {
          const explicit = e3Data(parseSpecDocument({ file: document.file, version: document.version,
            content: document.content.replace(`<!-- @id:${originalId} -->`, `<!-- @id:${originalId} -->\n<!-- @summary: Explicit raw summary -->`),
          }), "actual explicit raw-summary negative source");
          expect(explicit.chunks.find((entry) => entry.id === originalId)?.summary).toBe("Explicit raw summary");
          damaged.migration!.sourceDocuments = damaged.migration!.sourceDocuments.map((entry) => entry.file === document.file ? explicit.document : entry);
          damaged.migration!.sourceChunks = damaged.migration!.sourceChunks.map((entry) => {
            const actual = explicit.chunks.find((candidate) => candidate.id === entry.id);
            return entry.file !== document.file || actual === undefined ? entry : { ...entry, ...actual,
              summary: entry.id === originalId ? capturedSummary : actual.summary };
          });
        }
        const { revision: _revision, ...body } = damaged;
        damaged.revision = e3Data(hashSnapshot(body), "hash exact negative summary metadata");
        const refused = e4Failure(await prepareLayerSource({ project, version: e3VERSION, snapshot: damaged }), "SOURCE_INVALID");
        expect(refused.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ chunk: id })]));
        expect(refused.details?.effect).toBe("none");
        expectSameDigest(stable, treeDigest(root.cwd));
      }
      expect(fs.readFileSync(indexFile)).toEqual(indexBytes);
      expect(fs.readFileSync(documentPath)).toEqual(rawBytes);
      expect(e3Data(await readLayerSource({ project, version: e3VERSION, source: accepted.source }), "original accepted source survives rejected summary changes")).toEqual(source);
      expectSameDigest(stable, treeDigest(root.cwd));
    });
  });

  it("reads an explicit old inline lifecycle fixture without rewriting its bytes or requiring a new fixed-base file", { timeout: T }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e3OpenFixture(base, { git: false }), project = fixture.project;
      const origin = e3Data(await readLayerLifecycleState({ project, version: e3VERSION }), "actual empty prestate for historical fixture").state;
      const original = { ...origin, base: e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "historical full inline fixture") };
      // Historical wire data is a test input, not a production write capability.
      // Its hashes and original bytes come from the genuine opened version.
      const inlineBytes = encodeHistoricalInlineLifecycle(original);
      const file = path.join(project.metaRoot, "spec-lifecycle", e3VERSION + ".json");
      fs.writeFileSync(file, inlineBytes);
      expect(fs.existsSync(path.join(project.metaRoot, "spec-lifecycle", e3VERSION + ".base.json"))).toBe(false);
      const before = treeDigest(fixture.base);
      expect(e3Data(await readLayerWorkingState({ project, version: e3VERSION }), "inline current compatibility")).toBeNull();
      const read = e3Data(await readHistoricalLayerLifecycleState({ project, version: e3VERSION }), "inline complete original source");
      expect(read.state).toEqual(original);
      expect(read.before).toEqual(inlineBytes);
      expect(e3Data(await readVersionSnapshot({ project }), "inline ordinary read")).toMatchObject({ phase: "empty", pending: [] });
      expect(e3Data(await readVersionHistory({ project }), "inline historical view").versions).toHaveLength(1);
      expect(fs.readFileSync(file)).toEqual(inlineBytes);
      expectSameDigest(before, treeDigest(fixture.base));
    });
  });

  it("v039_inline_read_only rejects apply, confirm and reopen without replacing historical bytes", { timeout: T }, async () => {
    await withVersionWorkspace(async (projectBase) => {
      const fixture = await e3OpenFixture(projectBase, { git: false }), project = fixture.project;
      const base = e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "original version input");
      const file = path.join(project.metaRoot, "spec-lifecycle", e3VERSION + ".json");
      for (const operation of ["apply", "confirm", "reopen"] as const) {
        if (operation === "confirm") await e3ReviewApply({ project, layer: "prd",
          scope: { kind: "prd", file: e3PRD_FILE }, changes: e3PrdChanges() });
        if (operation === "reopen") e3Data(await confirmLayer({ project, layer: "prd" }), "current format confirmation");
        const currentBytes = fs.readFileSync(file);
        const working = e3Data(await readLayerWorkingState({ project, version: e3VERSION }), "current format round");
        if (working === null) throw new Error("Expected real current-format progress before historical fixture");
        const inlineBytes = encodeHistoricalInlineLifecycle({ schema: "ait-layer-lifecycle/2", version: e3VERSION,
          instanceId: working.state.instanceId, epochs: working.state.epochs,
          originalRequest: working.state.originalRequest, base });
        fs.writeFileSync(file, inlineBytes);
        const before = treeDigest(fixture.base);
        expect(e3Data(await readHistoricalLayerLifecycleState({ project, version: e3VERSION }), "historical source remains readable").state.base).toEqual(base);
        const result = operation === "apply" ? await (async () => {
          const discussion = e3Data(await reviewLayer({ project, layer: "prd", request: e3REQUEST,
            scope: { kind: "prd", file: e3PRD_FILE } }), "historical read-only discussion");
          return applyLayerDecision({ project, layer: "prd", request: e3REQUEST,
            contextToken: discussion.contextToken, changes: e3PrdChanges() });
        })() : operation === "confirm" ? await confirmLayer({ project, layer: "prd" }) : await reopenLayer({ project, layer: "prd" });
        expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID", error: "Historical inline lifecycle is read-only",
          details: { effect: "none", issues: [expect.objectContaining({ file: "project-docs/.meta/spec-lifecycle/" + e3VERSION + ".json" })] } });
        expect(fs.readFileSync(file)).toEqual(inlineBytes);
        expectSameDigest(before, treeDigest(fixture.base));
        fs.writeFileSync(file, currentBytes);
      }
      const reopened = e3Data(await reopenLayer({ project, layer: "prd" }), "current format still reopens");
      expect(reopened.phase).toBe("prd-creating");
      expect(fs.existsSync(path.join(project.metaRoot, "spec-lifecycle", e3VERSION + ".base.json"))).toBe(false);
      expect(e3Data(await listLayerSourcePaths({ project, version: e3VERSION }), "current original references")
        .some(source => source.includes("/sources/") || source.includes("/documents/"))).toBe(false);
    });
  });

  it("rejects missing or corrupt current, fixed base and accepted source documents without restoring or replaying them", { timeout: T }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e3OpenFixture(base, { git: false }), project = fixture.project;
      await e3ReviewApply({ project, layer: "prd", scope: { kind: "prd", file: e3PRD_FILE }, changes: e3PrdChanges() });
      const capture = e3Data(await readLayerWorkingState({ project, version: e3VERSION }), "real accepted state before negative source cases");
      if (capture === null) throw new Error("Negative source case requires actual current storage");
      const source = capture.state.acceptedFiles[0]!.source;
      const paths = e3Data(await listLayerSourcePaths({ project, version: e3VERSION }), "actual accepted source paths");
      const document = "project-docs/versions/" + e3VERSION + "/" + e3PRD_FILE;
      const cases = [
        { path: "project-docs/.meta/spec-lifecycle/" + e3VERSION + ".json", read: () => readLayerWorkingState({ project, version: e3VERSION }) },
        { path: capture.state.base.path, read: () => readLayerLifecycleState({ project, version: e3VERSION }) },
        { path: source.path, read: () => readLayerSource({ project, version: e3VERSION, source }) },
        { path: document, read: () => readLayerSource({ project, version: e3VERSION, source }) },
      ];
      for (const selected of cases) {
        const absolute = path.join(project.cwd, selected.path), bytes = fs.readFileSync(absolute);
        fs.rmSync(absolute);
        const missing = treeDigest(fixture.base);
        expect(await selected.read()).toMatchObject({ ok: false });
        expect(fs.existsSync(absolute)).toBe(false);
        expectSameDigest(missing, treeDigest(fixture.base));
        fs.writeFileSync(absolute, Buffer.concat([bytes, Buffer.from("\ninvalid source bytes\n")]));
        const corrupt = treeDigest(fixture.base);
        expect(await selected.read()).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
        expectSameDigest(corrupt, treeDigest(fixture.base));
        fs.writeFileSync(absolute, bytes);
      }
      const intact = e3Data(await readLayerSource({ project, version: e3VERSION, source }), "original source remains readable after restoring fixture bytes");
      expect(intact.revision).toBe(source.revision);
      expect(e3Data(await readLayerWorkingState({ project, version: e3VERSION }), "intact accepted state")).toEqual(capture);
    });
  });
});
