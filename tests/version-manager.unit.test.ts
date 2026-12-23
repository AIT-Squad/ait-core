// [TDD]-version_manager:TEST — 版本生命周期、有效来源与最终确认。
import {
  afterAll,
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type ProjectRoot } from "../src/foundation/root.js";
import { commitWriteSet } from "../src/foundation/io.js";
import {
  loadModel,
  saveModel,
  decodeRecord,
  encodeRecord,
  dumpModel,
} from "../src/foundation/yaml.js";
import { writeLocalConfig } from "../src/foundation/config.js";
import {
  hashMutation,
  hashSnapshot,
  hashStorage,
  encodeIndexedGraph,
  materializeSpecStorage,
  VersionMetaSchema,
  type ArtifactOriginals,
  type Specs,
  type VersionMeta
} from "../src/doc-model/schemas.js";
import type * as Protocol from "../src/protocol/types.js";
import { IndexManager } from "../src/indexing/index-manager.js";
import {
  NewModelManager,
  applyLayerDecision,
  confirmLayer,
  reviewLayer,
  reopenLayer
} from "../src/new-model/model-manager.js";
import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import { prepareGeneration, completeGeneration } from "../src/versioning/generation.js";
import { planRevert, executeRevert } from "../src/versioning/recovery.js";
import {
  VersionManager,
  commitVersion,
  openVersion,
  readMigrationPreflight,
  readPublicationRefs,
  readPublicationSnapshot,
  readVersionHeader,
  readVersionHistory,
  readVersionSnapshot,
  confirmVersion,
  readFinalConfirmation,
  finalConfirmationToken,
  readLayerOrigin as readLayerLifecycleState,
  readLayerConfirmations,
  readLayerLifecycleState as readHistoricalLayerLifecycleState,
  readLayerWorkingState,
  readLayerRound,
  readLayerSemanticObservation,
  readLayerSource,
  listLayerSourcePaths,
  prepareVersionProgress,
  prepareFinalConfirmation,
  versionMetadataLayout,
  type FinalConfirmationRecord
} from "../src/versioning/version-manager.js";
import { versionMerge, mergeVersion } from "../src/versioning/merge-engine.js";
import * as E4Acceptance from "../src/evidence/acceptance.js";
import { listRecordPaths, readAcceptanceRound, type Record as EvidenceRecord } from "../src/evidence/registry.js";
import { dispatch } from "../src/cli/dispatcher.js";
import { SpecGraphStore } from "../src/specgraph/graph-model.js";
import { readMutationSnapshot, readSpecSnapshot } from "../src/specgraph/snapshot.js";
import { initializeProject } from "../src/init/init-manager.js";
import { writeRepositories } from "../src/init/repository-config.js";
import * as E3Project from "../src/init/repository-history.js";
import { prepareDelivery, type DeliveryPointer } from "../src/orchestration/context-delivery.js";
import { registerGenerationReceipt } from "../src/orchestration/generation-receipts.js";
import { readGenerationRecords, readVersionArtifacts, type Delivery } from "../src/orchestration/generation-receipts.js";
import { readArtifactOriginalBytes } from "../src/orchestration/generation-restore.js";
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
  copyOrdinaryProjectFiles,
  ordinaryProjectRoot,
  sessionTestProgram,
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

const ioFail = vi.hoisted(() => ({ failAfter: -1, calls: 0, failBindings: false }));

vi.mock("../src/foundation/io.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/foundation/io.js")>();
  return { ...original, atomicWriteText: (target: string, content: string): void => {
    if (ioFail.failBindings && /docs_commit: null/.test(content) && /phase: merged/.test(content) && /docs_ref: v[0-9]+\.[0-9]+/.test(content))
      throw new Error("注入故障：绑定元数据落盘失败");
    if (ioFail.failAfter >= 0 && ioFail.calls++ >= ioFail.failAfter)
      throw new Error("注入故障：本次有限文件写入失败");
    original.atomicWriteText(target, content);
  } };
});

const V = "v0.4";

const T = 30_000;

const fixtureWorkspaces: LifecycleWorkspace[] = [];

function isOutsideDirectory(directory: string, target: string): boolean {
  const relative = path.relative(directory, target);
  return path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep);
}

afterEach(() => {
  ioFail.failAfter = -1; ioFail.calls = 0; ioFail.failBindings = false;
  for (const workspace of fixtureWorkspaces.splice(0)) {
    try { workspace.cleanup(); }
    catch (error) { console.warn("临时项目清理失败：" + workspace.base, error); }
  }
});

function gitTry(cwd: string, args: string[]): string | null {
  const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (res.error !== undefined || res.status !== 0) {
    return null;
  }
  return typeof res.stdout === "string" ? res.stdout.trim() : "";
}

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

const E2_VERSION = "v1.0";

const e2MutableOs = createRequire(import.meta.url)("node:os") as typeof os;

interface E2ProjectFixture { base: string; project: Protocol.ProjectContext; baseline: Specs.MutationSnapshot; }

function e2Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    const issues = result.details?.issues.map((issue) => issue.message).join(" | ") ?? "";
    throw new Error(`${label}: ${result.code}: ${result.error}${issues === "" ? "" : ` | ${issues}`}`);
  }
  return result.data;
}

function e2Sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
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

function e2ReadMeta(project: Protocol.ProjectContext, version = E2_VERSION): VersionMeta {
  return loadModel(
    path.join(project.metaRoot, "versions", `${version}.yaml`),
    VersionMetaSchema,
  );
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

const e3TEST_ROOT = "[TDD]-generation_test";

const e3TEST_TEST = "[TDD]-generation_test:TEST";

const e3IMPL_FILE = "tdd/[TDD]-generation_impl.md";

const e3IMPL_ROOT = "[TDD]-generation_impl";

const e3IMPL_TEST = "[TDD]-generation_impl:TEST";

const e3TEST_ARTIFACT = "tests/generated.test.ts";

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

function e3TestTddBirth(): Specs.ChangeSet {
  const graph = e3EmptyGraph();
  graph.nodes.set.push(
    e3Node(e3TEST_ROOT, e3TEST_FILE, "tdd", null, "root"),
    e3Node(e3TEST_TEST, e3TEST_FILE, "tdd", e3TEST_ROOT, "test"),
  );
  graph.add.push({ src: e3FSD_TEST, dst: e3TEST_ROOT, rel: "details" });
  graph.artifactBindings.set.push({ tdd: e3TEST_FILE, owner: e3TEST_ROOT, target: e3TEST_ARTIFACT });
  graph.testCoverage.set.push(
    {
      test: e3TEST_TEST,
      kind: "unit",
      subjects: [e3TEST_ROOT],
      testTdds: [e3TEST_FILE],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{ id: "quality_generation_test", testTdd: e3TEST_FILE, scenario: null }],
    },
    {
      test: e3FSD_TEST,
      kind: "module",
      subjects: [e3FSD_RESP],
      testTdds: [e3TEST_FILE],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{ id: "module_generation", testTdd: e3TEST_FILE, scenario: e3TEST_TEST }],
    },
  );
  return {
    decisions: [
      e3Add(e3TEST_ROOT, e3TEST_FILE, e3TddChunk(e3TEST_ROOT, "Generation test artifact", e3TEST_ARTIFACT), null, "建立独立测试制品"),
      e3Add(e3TEST_TEST, e3TEST_FILE, e3TddChunk(e3TEST_TEST, "Generation test quality", e3TEST_ARTIFACT, true), e3TEST_ROOT, "建立测试质量判据"),
    ],
    graph,
  };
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

async function e3ReviewTestDesignAfterCoverageBirth(project: Protocol.ProjectContext): Promise<void> {
  await e3ReviewApply({ project, layer: "tdd",
    scope: { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST },
    changes: { decisions: [], graph: e3EmptyGraph() },
  });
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

async function e3MigrationAtTdd(base: string) {
  const { root, project } = await e2LegacyMigrationFixture(base, { artifact: true });
  const original = fs.readFileSync(path.join(root.cwd, "src/demo.ts"));
  const preflight = e3Data(await readMigrationPreflight({ project }), "E3 migration preflight");
  await e3OpenHistoricalMigration(project, preflight.baselineFingerprint);
  const snapshot = async () => e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "E3 migration snapshot");
  await e3ReviewApply({ project, layer: "prd", scope: { kind: "prd", file: e3PRD_FILE }, changes: e3MigrationChanges({ snapshot: (await snapshot()).semantic, layer: "prd", changes: e3PrdChanges() }) });
  e3Data(await confirmLayer({ project, layer: "prd" }), "E3 migration PRD confirm");
  await e3ReviewApply({ project, layer: "fsd", scope: { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT }, changes: e3MigrationChanges({ snapshot: (await snapshot()).semantic, layer: "fsd", changes: e3FsdChanges() }) });
  const fsd = await snapshot();
  const reviews = e3Data(await readInterfaceReviewRecords({ project, version: e3VERSION }), "E3 migration D19 records");
  const context = e3Data(buildInterfaceReviewContext({ snapshot: fsd.semantic, existing: reviews.records }), "E3 migration D19 context");
  e3Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(context) }), "E3 migration FSD confirm");
  return { root, project, original, preflight, snapshot };
}

async function e3MigrationArtifactDesign(base: string, action: "reuse" | "regenerate", extraContent = "",
  observeConfirmation?: (original: string, confirm: () => ReturnType<typeof confirmLayer>) => ReturnType<typeof confirmLayer>) {
  const fixture = await e3MigrationAtTdd(base);
  const { project, snapshot } = fixture;
  await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST }, changes: e3TestTddBirth() });
  // The real replacement target is born before disposition of the historical source.
  const implementation = e3ImplementationTddBirth();
  for (const decision of implementation.decisions) if (decision.action === "add") {
    decision.content = decision.content.replaceAll(e3IMPL_ARTIFACT, "src/demo.ts");
    if (decision.id === e3IMPL_ROOT && extraContent !== "") decision.content += "\n" + extraContent + "\n";
  }
  implementation.graph.artifactBindings.set[0]!.target = "src/demo.ts";
  await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, changes: implementation });
  const pending = await snapshot();
  const source = pending.semantic.migration!.sourceChunks.find((chunk) => chunk.layer === "tdd" && chunk.containingChunk === null)!;
  const replacement = e3MigrationChanges({ snapshot: pending.semantic, layer: "tdd",
    changes: { decisions: [], graph: e3EmptyGraph() }, artifacts: action });
  expect(replacement.migration?.chunks).toEqual([{ source_id: source.id, before_hash: source.source.sha256,
    action: "replace", target_ids: [e3IMPL_ROOT], reason: expect.any(String) }]);
  const versionDocuments = path.join(fixture.root.root, "versions", e3VERSION);
  const beforeDisposition = treeDigest(versionDocuments);
  await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, changes: replacement });
  const disposed = await snapshot();
  expect(disposed.history?.batches.at(-1)?.changes).toMatchObject({
    decisions: [], graph: e3EmptyGraph(), migration: replacement.migration,
  });
  expectSameDigest(beforeDisposition, treeDigest(versionDocuments));
  expect(disposed.semantic.migration?.dispositions.chunks).toEqual(expect.arrayContaining(replacement.migration!.chunks));
  expect(disposed.semantic.migration?.sourceChunks.find((entry) => entry.id === source.id)).toEqual(source);
  expect(disposed.semantic.documents.find((entry) => entry.file === e3IMPL_FILE))
    .toEqual(pending.semantic.documents.find((entry) => entry.file === e3IMPL_FILE));
  await e3ReviewTestDesignAfterCoverageBirth(project);
  const beforeConfirmation = await snapshot();
  const confirm = () => confirmLayer({ project, layer: "tdd" });
  const confirmed = e3Data(await (observeConfirmation === undefined ? confirm() : observeConfirmation(source.content, confirm)),
    "E3 replacement TDD confirm");
  expect(confirmed.phase).toBe("tdd-confirm");
  return { ...fixture, source, beforeConfirmation, confirmed };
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

interface E4Fixture extends E3Fixture { root: ProjectRoot; }

type E4Behavior = "normal" | "controlled" | "skip" | "mutate" | "timeout" | "signal";

const e4IMPL_ARTIFACT = "src/e4_engine.cjs";

const e4TEST_ARTIFACT = "tests/e4_engine.test.cjs";

const e4Implementation = "exports.value = 42;\nexports.sum = (a, b) => { if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('numbers required'); return a + b; };\n";

const e4TestProgram = String.raw`'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const implementation = {};
new Function('exports', 'module', fs.readFileSync(path.join(process.cwd(), process.argv[2]), 'utf8'))(
  implementation, { exports: implementation });
const runId = process.argv[3];
const behavior = process.argv[4] || 'normal';
assert.equal(implementation.value, 42);
assert.equal(implementation.sum(2, 3), 5);
assert.throws(() => implementation.sum('2', 3), TypeError);
if (runId === 'module_generation') assert.deepEqual([implementation.sum(1, 2), implementation.sum(-3, 3)], [3, 0]);
else if (runId === 'unit_generation_impl') assert.equal(implementation.sum(10, -10), 0);
else assert.equal(typeof implementation.sum, 'function');
fs.appendFileSync(path.join(process.cwd(), 'run-events.jsonl'),
  JSON.stringify({ runId, pid: process.pid, nonce: randomUUID(), cwd: process.cwd() }) + '\n');
if (behavior === 'controlled' && fs.existsSync(path.join(process.cwd(), 'fail-' + runId))) process.exitCode = 7;
if (behavior === 'mutate') fs.appendFileSync(path.join(process.cwd(), process.argv[2]), '// mutated by real acceptance\n');
if (behavior === 'timeout') setInterval(() => undefined, 1000);
if (behavior === 'signal') process.kill(process.pid, 'SIGTERM');
if (behavior === 'skip') process.stdout.write('TAP version 13\nok 1 - actual scenario # SKIP requested\n1..1\n');
else process.stdout.write('run=' + runId + ' independent assertions completed\n');
`;

const e4Preparation = "fixture-ready";
const e4GraphExecution: Readonly<Record<string, Specs.TestRunExecution>> = {
  unit_generation_impl: { select: "file", prepare: [e4Preparation] },
  module_generation: { select: { group: "module" }, prepare: [e4Preparation] },
  quality_generation_test: { select: { group: "quality" }, after: [{ test: e3FSD_TEST, run: "module_generation" }] },
};
function e4GraphCheck(input: string, assertion: string): string {
  return [
    `const implementation = require(path.join(cwd, ${JSON.stringify(input)}));`,
    "assert.equal(implementation.value, 42);",
    "assert.equal(implementation.sum(2, 3), 5);",
    "assert.throws(() => implementation.sum('2', 3), TypeError);",
    assertion,
  ].join("\n");
}

const e4ModuleTestProgram = sessionTestProgram({
  module_generation: e4GraphCheck(e4IMPL_ARTIFACT,
    "assert.deepEqual([implementation.sum(1, 2), implementation.sum(-3, 3)], [3, 0]);"),
  quality_generation_test: e4GraphCheck(e4IMPL_ARTIFACT, "assert.equal(typeof implementation.sum, 'function');"),
}, { module_generation: "module", quality_generation_test: "quality" })
  // Keep the existing controlled failure code in the real per-run report.
  .replace("status: 'failed', exitCode: 23,", "status: 'failed', exitCode: 7,");

const e4UnitTestProgram = sessionTestProgram({
  unit_generation_impl: e4GraphCheck(e4IMPL_ARTIFACT, "assert.equal(implementation.sum(10, -10), 0);"),
});

function e4GraphRunner() {
  return {
    protocol: "ait-test-runner/1" as const,
    file: ["node", "{file}", "{runId}"],
    group: ["node", "{file}", "{runId}", "{group}"],
    list: ["node", "{file}", "--list-groups"],
    session: ["node", "{file}", "--session"],
    prepare: { [e4Preparation]: ["node", "-e", "process.exit(0)"] },
    timeoutMs: 10_000,
  };
}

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

function e4ExpectContinuousHistory(project: Protocol.ProjectContext, snapshot: Specs.MutationSnapshot,
  label: string, before?: Specs.MutationSnapshot): void {
  const batches = snapshot.history?.batches;
  expect(batches?.length, label + " has actual persisted history").toBeGreaterThan(0);
  expect(batches?.at(-1)?.candidateSemanticRevision, label + " history tail").toBe(snapshot.semantic.revision);
  if (snapshot.semantic.version.kind !== "version") throw new Error("History observation requires the actual working version");
  expect(e2ReadMeta(project, snapshot.semantic.version.id).lifecycle?.mutationRevision,
    label + " lifecycle source").toBe(snapshot.revision);
  if (before !== undefined) {
    const prefix = before.history?.batches ?? [];
    expect(batches?.slice(0, prefix.length), label + " preserves original batches").toEqual(prefix);
    expect(batches?.length, label + " appends one real owner batch").toBe(prefix.length + 1);
    expect(batches?.at(-1)?.baseRevision, label + " original before mutation").toBe(before.revision);
  }
}

async function e4OpenFixture(base: string, hostGit = true): Promise<E4Fixture> {
  const fixture = await e2InitializeHistoricalGraphOne(base);
  expect(isOutsideDirectory(e4OriginalRoot, fixture.base)).toBe(true);
  const root: ProjectRoot = { cwd: fixture.base, root: path.join(fixture.base, "project-docs"),
    docs: fixture.project.docsRoot, meta: fixture.project.metaRoot };
  const startBytes = Buffer.from("module.exports = { value: 'version-start' };\r\n");
  writeFile(base, e4IMPL_ARTIFACT, startBytes);
  fs.appendFileSync(path.join(root.root, ".gitignore"),
    ".meta/acceptance/**/plan.local.json\n.meta/acceptance/**/executions/\n");
  gitCommitAll(root.root, "E4 historical /1 empty baseline");
  if (hostGit) {
    fs.writeFileSync(path.join(fixture.base, ".gitignore"), "project-docs/\nrun-events.jsonl\nrun-finishes.jsonl\nfail-*\n");
    initRepo(fixture.base); gitCommitAll(fixture.base, "E4 version-start host bytes");
  }
  e4Data(await openVersion({ project: fixture.project, version: e3VERSION, title: "E4 actual lifecycle" }), "open");
  return { ...fixture, root, startBytes };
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

async function e4ReviewTestDesign(project: Protocol.ProjectContext): Promise<void> {
  await e4ReviewApply(project, "tdd", { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST },
    { decisions: [], graph: e3EmptyGraph() });
}

async function e4Design(fixture: E4Fixture): Promise<void> {
  const { project } = fixture;
  const baseFile = path.join(project.metaRoot, "spec-lifecycle", e3VERSION + ".base.json");
  expect(fs.existsSync(baseFile)).toBe(false);
  const start = e4Data(await readLayerLifecycleState({ project, version: e3VERSION }), "complete fixed version start");
  const unchangedBase = async (): Promise<void> => {
    expect(fs.existsSync(baseFile)).toBe(false);
    const source = e4Data(await readLayerLifecycleState({ project, version: e3VERSION }), "unchanged fixed version start");
    expect(source.state.base).toEqual(start.state.base);
  };
  await e4ReviewApply(project, "prd", { kind: "prd", file: e3PRD_FILE }, e3PrdChanges());
  e4Data(await confirmLayer({ project, layer: "prd" }), "PRD confirm");
  await unchangedBase();
  await e4ReviewApply(project, "fsd", { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT }, e3FsdChanges());
  const fsd = e4Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "FSD source");
  const reviews = e4Data(await readInterfaceReviewRecords({ project, version: e3VERSION }), "review source");
  const context = e4Data(buildInterfaceReviewContext({ snapshot: fsd.semantic, existing: reviews.records }), "review context");
  e4Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(context) }), "FSD confirm with real review");
  await unchangedBase();
  const testBirth = e3TestTddBirth();
  for (const decision of testBirth.decisions) if (decision.action === "add") {
    decision.content = decision.content.replaceAll(e3TEST_ARTIFACT, e4TEST_ARTIFACT);
  }
  testBirth.graph.artifactBindings.set[0]!.target = e4TEST_ARTIFACT;
  await e4ReviewApply(project, "tdd", { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST }, testBirth);
  const implBirth = e3ImplementationTddBirth();
  for (const decision of implBirth.decisions) if (decision.action === "add") {
    decision.content = decision.content.replaceAll(e3IMPL_ARTIFACT, e4IMPL_ARTIFACT);
  }
  implBirth.graph.artifactBindings.set[0]!.target = e4IMPL_ARTIFACT;
  await e4ReviewApply(project, "tdd", { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, implBirth);
  await e4ReviewTestDesign(project);
  e4Data(await confirmLayer({ project, layer: "tdd" }), "TDD confirm");
  await unchangedBase();
}

async function e4Prepare(project: Protocol.ProjectContext, tdd = e3IMPL_FILE) {
  const result = e4Data(await prepareGeneration({ project, tdd }), "generation delivery");
  if (result.mode !== "prepare" || result.delivery.output !== "memory") throw new Error("E4 generation did not deliver its full memory bundle");
  expect(e2Sha256(result.delivery.content)).toBe(result.delivery.sha256);
  expect(Buffer.byteLength(result.delivery.content)).toBe(result.delivery.bytes);
  return result.delivery;
}

async function e4WriteReceipt(project: Protocol.ProjectContext, delivery: Pick<Delivery, "record" | "token">, content: string) {
  const target = path.join(project.cwd, delivery.record.target);
  fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content);
  const result = e4Data(await completeGeneration({ project, generationToken: delivery.token,
    changedFiles: [delivery.record.target] }), "real generated bytes receipt");
  if (result.mode !== "result") throw new Error("E4 receipt returned a delivery");
  expect(result.receipt).toMatchObject({ artifactAction: "write", artifactSha256: e2Sha256(content), active: true });
  return result.receipt;
}

async function e4Generate(fixture: E4Fixture, implementationTarget = e4IMPL_ARTIFACT,
  observeMigrationHistory = false): Promise<void> {
  let prior = observeMigrationHistory ? e4Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: e3VERSION } }), "migration before real generation receipts") : undefined;
  const implementation = await e4Prepare(fixture.project);
  expect(implementation.record.target).toBe(implementationTarget);
  await e4WriteReceipt(fixture.project, implementation, e4Implementation);
  if (prior !== undefined) {
    const after = e4Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: e3VERSION } }), "migration after implementation receipt");
    e4ExpectContinuousHistory(fixture.project, after, "migration implementation receipt", prior);
    prior = after;
  }
  const test = await e4Prepare(fixture.project, e3TEST_FILE);
  await e4WriteReceipt(fixture.project, test, e4TestProgram);
  if (prior !== undefined) {
    const after = e4Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: e3VERSION } }), "migration after test receipt");
    e4ExpectContinuousHistory(fixture.project, after, "migration test receipt", prior);
  }
  const records = e4Data(await readGenerationRecords({ project: fixture.project,
    version: { kind: "version", id: e3VERSION } }), "current generation");
  expect(records.check.passed, JSON.stringify(records.check.issues)).toBe(true);
  expect(records.receipts.filter((entry) => entry.active)).toHaveLength(2);
}

async function e4Configure(fixture: E4Fixture, behaviors: Record<string, E4Behavior> = {},
  implementationTarget = e4IMPL_ARTIFACT, version = e3VERSION): Promise<E4Acceptance.Plan> {
  const shown = e4Data(await E4Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "read required run identities");
  const snapshot = e4Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: version } }), "plan snapshot");
  const configuredRuns: E4Acceptance.TestRun[] = shown.scope.targets.flatMap((target) =>
    target.requiredRuns.map((run) => {
      const testTdd = run.testTdd;
      const file = target.targetFile ?? (testTdd === undefined ? undefined :
        snapshot.semantic.artifacts.find((entry) => entry.tdd === testTdd)?.target);
      if (file === undefined) throw new Error("Required run lost its actual test artifact: " + run.id);
      return { id: run.id, target: target.id, scenario: run.scenario, after: [],
        ...(testTdd === undefined ? { targetFile: file } : { testTdd }),
        command: { executable: process.execPath,
          args: [path.join(fixture.base, file),
            implementationTarget, run.id, behaviors[run.id] ?? "normal"],
          cwd: fixture.base, timeoutMs: behaviors[run.id] === "timeout" ? 100 : 10_000 } };
    }));
  const plan = e4Data(E4Acceptance.planAcceptance({
    version, snapshot: snapshot.semantic, affected: [],
    generation: e4Data(await readGenerationRecords({ project: fixture.project,
      version: { kind: "version", id: version } }), "plan generation"),
    existing: e4Data(await E4Acceptance.readAcceptanceRecords({ project: fixture.project, version }),
      "existing actual results").evidence, configuredRuns,
    sources: e4Data(await E4Acceptance.readAcceptanceSources({ project: fixture.project,
      version, configuredRuns }), "actual run sources"),
  }), "pure acceptance plan");
  const configured = e4Data(await E4Acceptance.configureAcceptance({
    project: fixture.project, command: "E4 independent required scenarios", plan,
  }), "configure actual plan");
  expect(configured.check.passed, JSON.stringify(configured.check.issues)).toBe(true);
  if (configured.plan === null) throw new Error("Actual acceptance plan was not saved");
  return configured.plan;
}

async function e4Run(fixture: E4Fixture, plan: E4Acceptance.Plan): Promise<E4Acceptance.Outcome> {
  const outcome = e4Data(await E4Acceptance.executeAcceptance({ project: fixture.project, plan,
    purpose: "acceptance.run" }), "independent actual runs");
  expect(outcome.ran).toBe(true);
  expect(outcome.evidence.map((entry) => entry.runId).sort()).toEqual(plan.runs.map((entry) => entry.id).sort());
  expect(new Set(outcome.evidence.map((entry) => entry.id)).size).toBe(plan.runs.length);
  expect(outcome.evidence.every((entry) => entry.logRef === null)).toBe(true);
  return outcome;
}

function e4ExpectFullPass(plan: E4Acceptance.Plan, outcome: E4Acceptance.Outcome,
  earlier: readonly E4Acceptance.Evidence[] = []): void {
  expect(outcome).toMatchObject({ ran: true, passed: true, exitCode: 0 });
  expect(outcome.evidence.map((entry) => entry.runId).sort()).toEqual(plan.runs.map((entry) => entry.id).sort());
  expect(new Set(outcome.evidence.map((entry) => entry.id)).size).toBe(plan.runs.length);
  const earlierIds = new Set(earlier.map((entry) => entry.id));
  for (const evidence of outcome.evidence) {
    const run = plan.runs.find((entry) => entry.id === evidence.runId)!;
    const fingerprint = plan.runFingerprints.find((entry) => entry.runId === run.id)!.fingerprint;
    expect(evidence).toMatchObject({ target: run.target, sourceFingerprint: fingerprint,
      status: "passed", exitCode: 0, signal: null, logRef: null, reason: null });
    expect(earlierIds.has(evidence.id)).toBe(false);
    expect(evidence.startedAt).not.toBeNull();
    expect(evidence.finishedAt).not.toBeNull();
    expect(Date.parse(evidence.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(evidence.startedAt!));
  }
}

type E4ProcessEvent = { runId: string; pid: number; nonce: string; cwd: string; testFile?: string };

function e4ReadEvents(fixture: E4Fixture): E4ProcessEvent[] {
  const file = path.join(fixture.base, "run-events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as E4ProcessEvent);
}

function e4ExpectProcesses(fixture: E4Fixture, earlier: E4ProcessEvent[], plan: E4Acceptance.Plan,
  expectedRunIds: readonly string[] = plan.runs.map((entry) => entry.id)): void {
  const events = e4ReadEvents(fixture);
  expect(events.slice(0, earlier.length)).toEqual(earlier);
  const started = events.slice(earlier.length);
  expect(started.map((entry) => entry.runId).sort()).toEqual([...expectedRunIds].sort());
  expect(started.every((entry) => entry.pid !== process.pid && entry.cwd === fixture.base)).toBe(true);
  expect(new Set(events.map((entry) => entry.nonce)).size).toBe(events.length);
  const positions = new Map(started.map(({ runId }, index) => [runId, index]));
  for (const { requiredRuns, targetFile } of plan.targets) {
    if (requiredRuns.length < 2 || requiredRuns.some(({ execution }) => execution === undefined)) continue;
    const runIds = new Set(requiredRuns.map(({ id }) => id));
    const members = started.filter(({ runId }) => runIds.has(runId));
    if (members.length === 0) continue;
    expect(members.map(({ testFile }) => testFile)).toEqual(members.map(() => targetFile));
    expect(new Set(members.map(({ pid }) => pid)).size).toBe(1);
    for (const { runId } of members) {
      const prerequisites = plan.after.find(({ run }) => run === runId)?.prerequisites ?? [];
      for (const prerequisite of prerequisites) {
        const before = positions.get(prerequisite);
        if (before !== undefined) expect(before, prerequisite + " before " + runId).toBeLessThan(positions.get(runId)!);
      }
    }
  }
}

function e4RepositoryState(root: ProjectRoot) {
  return { host: gitTry(root.cwd, ["rev-parse", "HEAD"]), docs: git(root.root, ["rev-parse", "HEAD"]),
    hostIndex: fs.existsSync(path.join(root.cwd, ".git", "index")) ? fs.readFileSync(path.join(root.cwd, ".git", "index")) : null,
    docsIndex: fs.readFileSync(path.join(root.root, ".git", "index")),
    hostFiles: treeDigest(root.cwd, [".git", "project-docs"]), docsFiles: treeDigest(root.root, [".git"]) };
}

function e4ExpectRepositoryState(root: ProjectRoot, expected: ReturnType<typeof e4RepositoryState>): void {
  const actual = e4RepositoryState(root);
  expect(actual.host).toBe(expected.host); expect(actual.docs).toBe(expected.docs);
  expect(actual.hostIndex).toEqual(expected.hostIndex); expect(actual.docsIndex).toEqual(expected.docsIndex);
  expectSameDigest(expected.hostFiles, actual.hostFiles); expectSameDigest(expected.docsFiles, actual.docsFiles);
}

async function e4ReviewUnchangedLayer(fixture: E4Fixture, version: string, layer: Protocol.Layer,
  reviewer: typeof e3ReviewSubmission = e3ReviewSubmission): Promise<void> {
  const snapshot = e4Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: version } }), "second round " + layer + " source");
  for (const document of snapshot.semantic.documents.filter((entry) =>
    entry.file.startsWith(layer + "/")).sort((a, b) => a.file.localeCompare(b.file))) {
    const scope: Parameters<typeof reviewLayer>[0]["scope"] = layer === "prd"
      ? { kind: "prd", file: document.file } : layer === "fsd"
        ? { kind: "fsd", file: document.file, parent: e3PRD_ROOT }
        : { kind: "tdd", file: document.file, parent: document.file === e3TEST_FILE ? e3FSD_TEST : e3FSD_RESP };
    await e4ReviewApply(fixture.project, layer, scope, {
      decisions: [], graph: e3EmptyGraph(),
    });
  }
  if (layer === "fsd") {
    const current = e4Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: version } }), "second FSD review snapshot");
    const records = e4Data(await readInterfaceReviewRecords({ project: fixture.project, version }), "second review records");
    const context = e4Data(buildInterfaceReviewContext({ snapshot: current.semantic, existing: records.records }), "second actual review context");
    e4Data(await confirmLayer({ project: fixture.project, layer, review: reviewer(context) }), "second FSD confirm");
  } else {
    const before = layer === "tdd" ? e4Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: version } }), "normal reuse before real TDD confirm") : null;
    const historyPath = path.join(fixture.project.metaRoot, "spec-history", version + ".json");
    const historyBytes = before !== null && fs.existsSync(historyPath) ? fs.readFileSync(historyPath) : null;
    e4Data(await confirmLayer({ project: fixture.project, layer }), "second " + layer + " confirm");
    if (before !== null) {
      const after = e4Data(await readMutationSnapshot({ project: fixture.project,
        version: { kind: "version", id: version } }), "normal reuse after real TDD confirm");
      expect(after.semantic).toEqual(before.semantic);
      expect(after.history).toEqual(before.history);
      if (historyBytes === null) expect(fs.existsSync(historyPath)).toBe(false);
      else expect(fs.readFileSync(historyPath)).toEqual(historyBytes);
      if (before.semantic.migration === undefined) expect(after.semantic.migration).toBeUndefined();
      else expect(after.semantic.migration).toEqual(before.semantic.migration);
    }
  }
}

async function e4Confirm(fixture: E4Fixture, _label = "confirm", version = e3VERSION) {
  return e4Data(await confirmVersion({ project: fixture.project, version, accepted: true }), "final confirm");
}

async function e4ExpectFreshBaselineRound(project: Protocol.ProjectContext, version: string,
  expected: Specs.MutationSnapshot): Promise<void> {
  const current = e4Data(await readMutationSnapshot({ project, version: { kind: "version", id: version } }), "fresh complete round");
  expect(current.history).toBeNull();
  expect(current.semantic.version).toEqual({ kind: "version", id: version });
  expect(e2ReadMeta(project, version)).toMatchObject({ projection: "indexed/1", storage_format: "delta/1" });
  expect(fs.existsSync(path.join(project.metaRoot, "chunks-index-" + version + ".yaml"))).toBe(false);
  expect(fs.existsSync(path.join(project.metaRoot, "specgraph-" + version + ".yaml"))).toBe(false);
  const workspace = path.join(path.dirname(project.docsRoot), "versions", version);
  expect([...treeDigest(workspace).keys()].filter((file) => file !== "state.md" && file.endsWith(".md"))).toEqual([]);
  expect(e4Data(await readVersionArtifacts({ project, version }), "opening has no artifact originals").entries).toEqual([]);
  const effective = e4Data(await readMutationSnapshot({ project, version: { kind: "version", id: version },
    scope: { files: [], ids: [] } }), "inherited index without text");
  expect(effective.documents).toEqual([]);
  expect(effective.index.documents).toEqual(expected.semantic.documents.map(({ file, sha256 }) => ({ file, sha256 })));
  expect(effective.graph.edges).toEqual(expected.semantic.edges);
  const documentFacts = (snapshot: Specs.Snapshot) => snapshot.documents.map(({ version: _version, ...document }) => document);
  const chunkFacts = (snapshot: Specs.Snapshot) => snapshot.chunks.map(({ source, ...chunk }) => ({ ...chunk,
    source: { file: source.file, chunk: source.chunk, sha256: source.sha256 } }));
  expect(documentFacts(current.semantic)).toEqual(documentFacts(expected.semantic));
  expect(chunkFacts(current.semantic)).toEqual(chunkFacts(expected.semantic));
  for (const field of ["edges", "artifacts", "testCoverage", "interfaceExports", "dependencyUses"] as const)
    expect(current.semantic[field]).toEqual(expected.semantic[field]);
  expect(current.semantic.retiring).toEqual([]);
  expect(current.semantic.continuation).toBeUndefined();
  expect(current.semantic.migration).toBeUndefined();
  const capture = e4Data(await readLayerWorkingState({ project, version }), "fresh current facts");
  if (capture === null) throw new Error("New round unexpectedly used the historical inline lifecycle");
  expect(capture.state).toMatchObject({ schema: "ait-layer-current/1", version,
    epochs: { prd: 0, fsd: 0, tdd: 0 }, originalRequest: null,
    semanticRevision: current.semantic.revision, historyLength: 0, historyHead: null, pending: [], acceptedFiles: [] });
  const base = e4Data(await readLayerLifecycleState({ project, version }), "fresh fixed source");
  expect(base.state.base).toEqual({ semantic: current.semantic, revision: current.revision });
  expect(base.before).toEqual(Buffer.from(capture.before));
  const inheritedDocuments = current.storage.entries.flatMap((entry) =>
    entry.key.role === "document" && entry.state === "loaded" ? [{ file: entry.key.file,
      sha256: entry.sha256, bytes: Buffer.from(entry.bytes) }] : []);
  expect(inheritedDocuments.sort((left, right) => (left.file ?? "").localeCompare(right.file ?? "")))
    .toEqual(expected.semantic.documents.map(({ file, sha256, content }) => ({
      file, sha256, bytes: Buffer.from(content, "utf8"),
    })).sort((left, right) => left.file.localeCompare(right.file)));
  expect(capture.state.base.revision).toBe(current.revision);
  expect(capture.state.base.path).toBe("project-docs/.meta/versions/" + version + ".yaml");
  expect(capture.state.base.sha256).toBe(current.semantic.revision);
  expect(current.storage.entries.filter(entry => entry.key.role === "document" &&
    entry.key.version?.kind === "version" && entry.key.version.id === version)).toEqual([]);
  expect(fs.existsSync(path.join(project.metaRoot, "spec-lifecycle", version + ".base.json"))).toBe(false);
}

async function e4ExpectArtifactOriginal(
  project: Protocol.ProjectContext,
  originals: ArtifactOriginals,
  expected: Pick<ArtifactOriginals["entries"][number], "target" | "owner" | "tdd" | "ownerFile"> & {
    bytes: Buffer; mode: number; commit: string | null;
  },
): Promise<void> {
  const { target, owner, tdd, ownerFile, bytes, mode, commit } = expected;
  const entries = originals.entries.filter((entry) => entry.target === target);
  expect(entries, target).toHaveLength(1);
  const [original] = entries;
  if (original === undefined || original.state === "absent" || commit === null) {
    throw new Error("Expected the saved original and its opening code commit for " + target);
  }
  expect(original).toMatchObject({ owner, sha256: e3Sha256(bytes), mode });
  expect(original.tdd).toBe(tdd);
  expect(original.ownerFile ?? original.tdd).toBe(ownerFile ?? tdd);
  expect(e2ReadMeta(project, originals.version).code_base).toBe(commit);

  const tree = e3GitBytes(project.cwd, ["ls-tree", "--full-tree", "-z", commit, "--", target]);
  const match = /^(100644|100755) blob ([0-9a-f]+)\t([^\0]+)\0$/u.exec(tree.toString("utf8"));
  const [, fileMode, blob, treePath] = match ?? [];
  if (blob === undefined) throw new Error("Expected one ordinary Git tree entry for " + target);
  const executable = (mode & 0o100) !== 0;
  expect(treePath).toBe(target);
  expect(fileMode).toBe(executable ? "100755" : "100644");
  expect(e3GitBytes(project.cwd, ["cat-file", "blob", blob])).toEqual(bytes);

  const bytesFile = "originals/" + e3Sha256(target) + ".bin";
  const storedBytesPath = path.join(project.metaRoot, "generation", originals.version, bytesFile);
  if (original.state === "git") {
    expect(original).toMatchObject({ commit, blob, executable, representation: "raw" });
    expect(fs.existsSync(storedBytesPath)).toBe(false);
  } else {
    expect(original.bytesFile).toBe(bytesFile);
    expect(fs.readFileSync(storedBytesPath)).toEqual(bytes);
  }
  const restored = e4Data(await readArtifactOriginalBytes(project, originals.version, original), "resolve original bytes for " + target);
  expect(Buffer.from(restored)).toEqual(bytes);
}

type E4NormalGenerationRead = Pick<Extract<Awaited<ReturnType<typeof readGenerationRecords>>, { ok: true }>["data"],
  "reuses" | "receipts" | "deliveries" | "check">;

async function e4ReadNormalGeneration(project: Protocol.ProjectContext, version: string): Promise<E4NormalGenerationRead> {
  const result = e4Data(await readGenerationRecords({ project, version: { kind: "version", id: version } }), "normal generation");
  return { reuses: result.reuses, receipts: result.receipts, deliveries: result.deliveries, check: result.check };
}

async function e4FsdReview(fixture: E4Fixture, version: string): Promise<InterfaceReviewSubmission> {
  const snapshot = e4Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: version } }), "single-root actual FSD review source");
  const reviews = e4Data(await readInterfaceReviewRecords({ project: fixture.project, version }), "single-root actual D19 records");
  const context = e4Data(buildInterfaceReviewContext({ snapshot: snapshot.semantic, existing: reviews.records }),
    "single-root actual D19 context");
  return e3ReviewSubmission(context);
}

describe("unit_version_manager | v030_storage_reuse", () => {
  it("confirms complete migration reuse with larger ordinary design/history bytes and rejects unequal or falsely fingerprinted storage", { timeout: 240_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const extraContent = "v030 ordinary content Ω：完整保留本轮文件设计及历史原字节。\n".repeat(1024);
      async function observeSeparateBodies<T>(legacyBody: string, work: () => Promise<T>): Promise<T> {
        expect(legacyBody.length).toBeGreaterThan(0);
        const encodedLegacyBody = JSON.stringify(legacyBody);
        let joinedCurrentAndLegacy = false;
        const join = Array.prototype.join;
        const observed = vi.spyOn(Array.prototype, "join").mockImplementation(function (this: unknown[], separator?: string) {
          const joined = join.call(this, separator);
          if (joined.includes("v030 ordinary content") &&
              (joined.includes(legacyBody) || joined.includes(encodedLegacyBody))) joinedCurrentAndLegacy = true;
          return joined;
        });
        try {
          const result = await work();
          expect(joinedCurrentAndLegacy).toBe(false);
          return result;
        } finally {
          observed.mockRestore();
        }
      }
      const fixture = await e3MigrationArtifactDesign(base, "reuse", extraContent, observeSeparateBodies);
      const { project, beforeConfirmation: before } = fixture;
      const working = await fixture.snapshot();
      const artifact = path.join(project.cwd, "src/demo.ts");
      const artifactMode = fs.statSync(artifact).mode & 0o7777;
      const historyEntry = working.storage.entries.find((entry) => entry.key.role === "history");
      if (historyEntry?.state !== "loaded") throw new Error("Actual reuse confirmation has no complete stored history");
      const historyIndex = working.storage.entries.indexOf(historyEntry);
      const historyBytes = Buffer.from(historyEntry.bytes);
      const marker = Buffer.from("v030 ordinary content", "utf8");
      const markerOffset = historyBytes.indexOf(marker);
      expect(markerOffset).toBeGreaterThanOrEqual(0);
      expect(historyBytes.byteLength).toBeGreaterThan(Buffer.byteLength(extraContent));
      expect(e3Sha256(historyBytes)).toBe(historyEntry.sha256);
      const document = working.semantic.documents.find((entry) => entry.file === e3IMPL_FILE)!;
      expect(document.content).toContain(extraContent);
      const storedDocument = working.storage.entries.find((entry) => entry.key.role === "document"
        && entry.key.file === document.file && entry.key.version?.kind === "version"
        && entry.key.version.id === e3VERSION);
      if (storedDocument?.state !== "loaded") throw new Error("Actual reuse lost its complete implementation document bytes");
      expect(Buffer.from(storedDocument.bytes)).toEqual(Buffer.from(document.content, "utf8"));
      expect(storedDocument.sha256).toBe(document.sha256);
      expect(working.semantic.documents).toEqual(before.semantic.documents);
      expect(working.semantic.retiring).toEqual(before.semantic.retiring);
      expect(working.semantic.migration?.sourceChunks.find(({ id }) => id === fixture.source.id)).toEqual(fixture.source);
      expect(fixture.source.content).not.toContain("v030 ordinary content");
      expect(working.history?.batches.slice(0, -1)).toEqual(before.history?.batches);
      expect(working.history?.batches).toHaveLength(before.history!.batches.length + 1);
      expect(working.semantic.migration?.artifactStates).toEqual(expect.arrayContaining([
        expect.objectContaining({ sourcePath: "src/demo.ts", action: "reuse", status: "verified",
          currentSha256: e3Sha256(fixture.original), evidenceId: expect.any(String) }),
      ]));
      const records = e3Data(await readGenerationRecords({ project,
        version: { kind: "version", id: e3VERSION } }), "v030 actual reuse records");
      expect(records.reuses).toEqual([expect.objectContaining({ tdd: e3IMPL_FILE,
        target: "src/demo.ts", active: true, artifactSha256: e3Sha256(fixture.original) })]);
      expect(records.receipts).toEqual([]);
      expect(records.deliveries).toEqual([]);
      expect(fixture.confirmed.phase).toBe("tdd-confirm");
      expect(e3Data(await readVersionSnapshot({ project }), "v030 actual confirmed phase").phase).toBe("tdd-confirm");
      expect(fs.readFileSync(artifact)).toEqual(fixture.original);
      const newImplementation = path.join(fixture.root.root, "versions", e3VERSION, e3IMPL_FILE);
      expect(fs.readFileSync(newImplementation)).toEqual(Buffer.from(document.content, "utf8"));
      expect(working.semantic.migration?.sourceDocuments.some(({ file }) => file === e3IMPL_FILE)).toBe(false);

      // These proposals reuse the before/after pair produced by real confirm.
      // The stored phase is already confirmed: a storage rejection must happen
      // before the later phase guard, rather than passing with a stale proposal.
      const propose = (candidate: Specs.MutationSnapshot) => prepareVersionProgress({ project,
        version: e3VERSION, before, working: candidate, layer: "tdd",
        expectedPhase: "tdd-creating", nextPhase: "tdd-confirm", commit: "pending" });
      const unchanged = treeDigest(fixture.root.root, [".git"]);
      const validStorage = e4Failure(await observeSeparateBodies(fixture.source.content, () => propose(working)), "PHASE_NOT_OPEN");
      expect(validStorage.error).toBe("version phase changed or is merged");
      const loadedHistory = (candidate: Specs.MutationSnapshot) => {
        const entry = candidate.storage.entries[historyIndex];
        if (entry?.state !== "loaded") throw new Error("Negative storage input lost its selected history bytes");
        return entry;
      };
      expect(working.semantic.projection).toBe("indexed/1");
      expect(working.storage.projection).toBe("indexed/1");
      const byteMismatch = structuredClone(working);
      loadedHistory(byteMismatch).bytes[markerOffset] = marker[0]! ^ 1;
      expect(loadedHistory(byteMismatch).bytes.byteLength).toBe(historyBytes.byteLength);
      const invalidBytes = e4Failure(await propose(byteMismatch), "SOURCE_INVALID");
      expect(invalidBytes.error).toBe("Captured storage bytes do not match their digest");
      expect(invalidBytes.details).toMatchObject({ effect: "none", issues: [
        { code: "SOURCE_INVALID", severity: "block", file: historyEntry.path },
      ] });
      const falseFingerprint = structuredClone(working);
      falseFingerprint.storage.fingerprint = e3Sha256("unverified storage fingerprint");
      const invalidFingerprint = e4Failure(await propose(falseFingerprint), "SOURCE_INVALID");
      expect(invalidFingerprint.error).toBe("mutation storage fingerprint does not match storage content");
      expect(invalidFingerprint.details).toMatchObject({ effect: "none", issues: [
        { code: "SOURCE_INVALID", severity: "block", field: "mutation.storage.fingerprint" },
      ] });

      const storageChanges: ({ name: string; change: (candidate: Specs.MutationSnapshot) => void } & (
        { missingPath: Protocol.ProjectPath } | { fingerprint: "same" | "different" }
      ))[] = [
        { name: "same-length content", fingerprint: "different", change: (candidate) => {
          const entry = loadedHistory(candidate);
          entry.bytes[markerOffset] = marker[0]! ^ 1;
          entry.sha256 = e3Sha256(entry.bytes);
          expect(entry.bytes.byteLength).toBe(historyBytes.byteLength);
        } },
        { name: "content length", fingerprint: "different", change: (candidate) => {
          const entry = loadedHistory(candidate);
          entry.bytes = new Uint8Array(Buffer.concat([Buffer.from(entry.bytes), Buffer.from("\n")]));
          entry.sha256 = e3Sha256(entry.bytes);
          expect(entry.bytes.byteLength).toBe(historyBytes.byteLength + 1);
        } },
        { name: "storage path", missingPath: historyEntry.path,
          change: (candidate) => { loadedHistory(candidate).path += ".other"; } },
        { name: "storage role", fingerprint: "same",
          change: (candidate) => { loadedHistory(candidate).key.role = "auxiliary"; } },
        { name: "existence", fingerprint: "different", change: (candidate) => {
          const entry = loadedHistory(candidate);
          candidate.storage.entries[historyIndex] = { path: entry.path, key: entry.key, state: "absent" };
        } },
        { name: "file set", missingPath: historyEntry.path,
          change: (candidate) => { candidate.storage.entries.splice(historyIndex, 1); } },
        { name: "layout", missingPath: historyEntry.path + ".other", change: (candidate) => {
          if (candidate.storage.layout.view.historyPath === null) throw new Error("Actual migration has no history layout path");
          candidate.storage.layout.view.historyPath += ".other";
        } },
        { name: "complete roots", fingerprint: "same", change: (candidate) => {
          const root = candidate.storage.completeRoots[0]!;
          const position = root.filePaths.indexOf(storedDocument.path);
          expect(position).toBeGreaterThanOrEqual(0);
          root.filePaths.splice(position, 1);
          expect(root.filePaths).not.toContain(storedDocument.path);
        } },
      ];
      for (const scenario of storageChanges) {
        const candidate = structuredClone(working);
        scenario.change(candidate);
        const { fingerprint: _fingerprint, ...storage } = candidate.storage;
        const hashed = hashStorage(storage);
        if ("missingPath" in scenario) {
          const details = { effect: "none", issues: [
            { code: "SOURCE_MISSING", severity: "block", file: scenario.missingPath },
          ] };
          const missing = e4Failure(hashed, "SOURCE_MISSING");
          expect(missing.error, scenario.name).toBe("Metadata has no captured physical state");
          expect(missing.details, scenario.name).toMatchObject(details);
          const refused = e4Failure(await propose(candidate), "SOURCE_INVALID");
          expect(refused.error, scenario.name).toBe(missing.error);
          expect(refused.details, scenario.name).toMatchObject(details);
          continue;
        }
        candidate.storage.fingerprint = e3Data(hashed, "v030 hash candidate storage for " + scenario.name);
        const { revision: _revision, ...mutation } = candidate;
        candidate.revision = e3Data(hashMutation(mutation), "v030 hash candidate mutation for " + scenario.name);
        if (scenario.fingerprint === "same") {
          expect(candidate.storage.fingerprint, scenario.name).toBe(working.storage.fingerprint);
          expect(candidate.revision, scenario.name).toBe(working.revision);
        } else {
          expect(candidate.storage.fingerprint, scenario.name).not.toBe(working.storage.fingerprint);
          expect(candidate.revision, scenario.name).not.toBe(working.revision);
        }
        const refused = e4Failure(await propose(candidate), "MUTATION_CONFLICT");
        expect(refused.error, scenario.name).toBe("reuse bookkeeping changed unrelated specification storage");
        expect(refused.details?.effect, scenario.name).toBe("none");
      }
      expectSameDigest(unchanged, treeDigest(fixture.root.root, [".git"]));
      expect(await fixture.snapshot()).toEqual(working);
      expect(fs.readFileSync(path.join(project.cwd, historyEntry.path))).toEqual(historyBytes);
      expect(fs.readFileSync(artifact)).toEqual(fixture.original);
      expect(fs.statSync(artifact).mode & 0o7777).toBe(artifactMode);
      expect(e3Data(await readGenerationRecords({ project,
        version: { kind: "version", id: e3VERSION } }), "v030 unchanged real reuse records")).toEqual(records);
      const reopened = e3Data(await reopenLayer({ project, layer: "tdd" }), "v030 real reuse layer reopen");
      expect(reopened.phase).toBe("tdd-creating");
      expect(reopened.restoredFiles).toEqual([]);
      expect((await fixture.snapshot()).semantic.documents).toEqual(working.semantic.documents);
      expect(fs.readFileSync(artifact)).toEqual(fixture.original);
    });
  });
});

describe("unit_version_manager | current lifecycle and ordinary state", () => {
  ;

  ;

  ;

  it("selects the real active version and rejects open conflicts without decoding a merged plan payload, while fully validating selected metadata", { timeout: 180_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const { root } = makeEnv(base);
      const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
      writeRepositories(root.cwd, { hostUrl: ".", docsUrl: "project-docs", hostBranch: "main", docsBranch: "main" });
      gitCommitAll(root.root, "version identity fixture repositories");
      const historical = "v0.1", marker = "ordinary historical plan body Ω: version: v9.9 phase: empty\n";
      const content = PRD_DOC + "\n\n" + marker.repeat(1024);
      const legacy = new VersionManager(root), model = new NewModelManager(root);
      legacy.versionCreate(historical);
      await model.createDocument("prd", "[PRD]-demo", { content, skipContext: true });
      model.confirmLayer("prd");
      await model.createDocument("fsd", "[FSD]-demo", { content: FSD_DOC, parent: "[PRD]-demo", skipContext: true });
      legacy.versionCommit(historical);
      await legacy.versionConfirm(historical);
      await versionMerge(root, historical);
      const historicalFile = metaPathOf(root, historical), historicalBytes = fs.readFileSync(historicalFile);
      expect(readMeta(root, historical).confirmed_plan?.operations.find((entry) => entry.chunk_id === "[PRD]-demo")?.new_content
        ?.match(/ordinary historical plan body/g)).toHaveLength(1024);
      expect(historicalBytes.toString("utf8")).toContain("ordinary historical plan body");
      const VersionOwner = await import("../src/versioning/version-manager.js");
      const Yaml = await import("../src/foundation/yaml.js");
      const decode = vi.spyOn(Yaml, "decodeRecord");
      try {
        expect(await VersionOwner.readVersionHeader({ project })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
        expect(decode.mock.calls.filter(([input]) => Buffer.from(input.bytes).includes(Buffer.from("ordinary historical plan body")))).toEqual([]);
      } finally { decode.mockRestore(); }
      const preflight = e3Data(await readMigrationPreflight({ project }), "large real merged plan migration source");
      e3Data(await openVersion({ project, version: e3VERSION, migration: {
        protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint,
      } }), "open the real current round over historical plan bytes");
      const currentFile = metaPathOf(root, e3VERSION), currentBytes = fs.readFileSync(currentFile);
      const currentMetadata = e2ReadMeta(project), before = treeDigest(root.cwd);
      const selectedDecode = vi.spyOn(Yaml, "decodeRecord");
      const assertHistoricalProjectionOnly = () => {
        expect(selectedDecode.mock.calls.filter(([input]) => Buffer.from(input.bytes).includes(Buffer.from("ordinary historical plan body")))).toEqual([]);
      };
      try {
        expect(e3Data(await VersionOwner.readVersionHeader({ project }), "default real active header"))
          .toMatchObject({ version: e3VERSION, phase: "empty", basedOn: historical, merged: false });
        expect(selectedDecode.mock.calls.some(([input]) => Buffer.from(input.bytes).equals(currentBytes))).toBe(true);
        assertHistoricalProjectionOnly();
        selectedDecode.mockClear();
        expect(await openVersion({ project, version: "v2.0" })).toMatchObject({ ok: false, code: "ACTIVE_VERSION_EXISTS" });
        expect(selectedDecode.mock.calls.every(([input]) => !Buffer.from(input.bytes).equals(currentBytes))).toBe(true);
        assertHistoricalProjectionOnly();
        expectSameDigest(before, treeDigest(root.cwd));

        // Explicit negative corruption affects a nonidentity field. Selecting this
        // version must still decode and reject its complete formal metadata.
        saveModel(currentFile, { ...currentMetadata, changes: 42 });
        const invalidSelected = fs.readFileSync(currentFile), corrupt = treeDigest(root.cwd);
        selectedDecode.mockClear();
        expect(await VersionOwner.readVersionHeader({ project })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
        expect(await readVersionSnapshot({ project })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
        expect(selectedDecode.mock.calls.some(([input]) => Buffer.from(input.bytes).equals(invalidSelected))).toBe(true);
        assertHistoricalProjectionOnly();
        expectSameDigest(corrupt, treeDigest(root.cwd));
        fs.writeFileSync(currentFile, currentBytes);
        expect(await readVersionSnapshot({ project, version: "v9.9" })).toMatchObject({ ok: false, code: "VERSION_NOT_FOUND" });

        // These labelled negative fixtures never establish successful progress.
        const duplicate = metaPathOf(root, "v9.9");
        try {
          saveModel(duplicate, { ...currentMetadata, version: "v9.9" });
          expect(await VersionOwner.readVersionHeader({ project })).toMatchObject({ ok: false, code: "ACTIVE_VERSION_CONFLICT" });
          expect(await openVersion({ project, version: "v2.0" })).toMatchObject({ ok: false, code: "ACTIVE_VERSION_CONFLICT" });
        } finally { fs.rmSync(duplicate, { force: true }); }
        try {
          fs.appendFileSync(historicalFile, "\nversion: v9.9\n");
          const damagedIdentity = treeDigest(root.cwd);
          expect(await VersionOwner.readVersionHeader({ project })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
          expectSameDigest(damagedIdentity, treeDigest(root.cwd));
        } finally { fs.writeFileSync(historicalFile, historicalBytes); }
        assertHistoricalProjectionOnly();
      } finally { selectedDecode.mockRestore(); fs.writeFileSync(currentFile, currentBytes); }
      expectSameDigest(before, treeDigest(root.cwd));
      expect(fs.readFileSync(historicalFile)).toEqual(historicalBytes);
    });
  });

  ;

  it("opens one empty round, preserves the complete request, commits real changes and rejects stale discussion tokens", { timeout: T }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e3OpenFixture(base, { git: false });
      const { project } = fixture;
      const baseFile = path.join(project.metaRoot, "spec-lifecycle", e3VERSION + ".base.json");
      expect(fs.existsSync(baseFile)).toBe(false);
      const initial = e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "empty original round");
      const initialFacts = e3Data(await readLayerWorkingState({ project, version: e3VERSION }), "small initial current state");
      if (initialFacts === null) throw new Error("New open returned old inline storage");
      expect(initialFacts.state).toMatchObject({ schema: "ait-layer-current/1", version: e3VERSION,
        originalRequest: null, historyLength: 0, historyHead: null, pending: [], acceptedFiles: [] });
      expect(initialFacts.state.base).toEqual({ path: "project-docs/.meta/versions/" + e3VERSION + ".yaml",
        revision: initial.revision, sha256: initial.semantic.revision });
      expect(initial.history).toBeNull();
      expect(await openVersion({ project, version: e3VERSION })).toMatchObject({ ok: false, code: "MUTATION_CONFLICT" });
      expect(await openVersion({ project, version: "v1.1" })).toMatchObject({ ok: false, code: "ACTIVE_VERSION_EXISTS" });
      expect(await reviewLayer({ project, layer: "tdd", request: e3REQUEST,
        scope: { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP } })).toMatchObject({ ok: false });
      const request = await e3ReviewApply({ project, layer: "prd",
        scope: { kind: "prd", file: e3PRD_FILE }, changes: e3PrdChanges() });
      const actual = e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "actual PRD");
      const batch = actual.history?.batches.at(-1);
      if (batch === undefined) throw new Error("Real PRD apply has no ordinary change batch");
      const committed = e3Data(await commitVersion({ project, version: e3VERSION }), "standalone commit");
      expect(committed).toEqual({ committed: [e3PRD_ROOT, e3PRD_REQ], changes: [batch.id] });
      const current = e3Data(await readVersionSnapshot({ project }), "current state");
      expect(current.phase).toBe("prd-creating");
      expect(current.chunkStates.every((entry) => entry.state === "committed")).toBe(true);
      const { executeOperation } = await import("../src/api/operations.js");
      expect(await executeOperation(project.cwd, "session.get", {})).toMatchObject({
        active_version: current.version, phase: current.phase, baseline_empty: true,
        layers: { prd: { working: 0, staged: 0, committed: current.chunkStates.length },
          fsd: { working: 0, staged: 0, committed: 0 }, tdd: { working: 0, staged: 0, committed: 0 } },
      });
      expect(await executeOperation(project.cwd, "version.status", { version: current.version })).toMatchObject({
        version: current.version, phase: current.phase, graph_schema: "ait-specgraph/1",
        working: [], staged: [], committed: current.chunkStates.map(({ id }) => id),
      });
      expect(await commitVersion({ project, version: e3VERSION })).toMatchObject({ ok: false, code: "COMMIT_EMPTY" });
      expect(await applyLayerDecision(request)).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE" });
      const facts = e3Data(await readLayerWorkingState({ project, version: e3VERSION }), "accepted current facts");
      if (facts === null) throw new Error("Real apply replaced current storage with inline history");
      expect(facts.state.schema).toBe("ait-layer-current/1");
      expect(facts.state.originalRequest?.text).toBe(e3REQUEST);
      expect(facts.state.historyLength).toBe(actual.history!.batches.length);
      expect(facts.state.historyHead).toBe(batch.id);
      expect(facts.state.semanticRevision).toBe(actual.semantic.revision);
      expect(facts.state.base).toEqual(initialFacts.state.base);
      expect(fs.existsSync(baseFile)).toBe(false);
      const beforeObservation = treeDigest(fixture.base);
      const version = { kind: "version", id: e3VERSION } as const;
      const semantic = e3Data(await readSpecSnapshot({ project, version }), "read the actual design without mutation state");
      const observationInput = { project, version: version.id, snapshot: semantic };
      const observation = e3Data(await readLayerSemanticObservation(observationInput), "bind the current design to its real history");
      expect(observation.semantic).toBe(semantic);
      expect(observation.history).toEqual(actual.history);
      expect(await readLayerSemanticObservation({ ...observationInput, snapshot: initial.semantic }))
        .toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      expect(await readLayerSemanticObservation({ ...observationInput,
        snapshot: { ...semantic, version: { kind: "version", id: "v1.1" } } }))
        .toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      expectSameDigest(beforeObservation, treeDigest(fixture.base));
      const lifecycle = e3Data(await readLayerLifecycleState({ project, version: e3VERSION }), "complete original in-memory lifecycle").state;
      expect(lifecycle.schema).toBe("ait-layer-lifecycle/2");
      expect(lifecycle.originalRequest?.text).toBe(e3REQUEST);
      expect(lifecycle.base).toEqual({ semantic: initial.semantic, revision: initial.revision });
      const metadataLifecycle = e2ReadMeta(project).lifecycle;
      expect(metadataLifecycle?.protocol).toBe("spec-lifecycle/2");
      if (metadataLifecycle?.protocol !== "spec-lifecycle/2") throw new Error("New version has no spec-lifecycle/2 projection");
      expect(lifecycle.base.revision).toBe(metadataLifecycle.baseRevision);
      expect(facts.state.acceptedFiles).toEqual([expect.objectContaining({ file: e3PRD_FILE, layer: "prd", batchId: batch.id })]);
      const accepted = facts.state.acceptedFiles[0]!;
      const source = e3Data(await readLayerSource({ project, version: e3VERSION, source: accepted.source }), "complete accepted source");
      expect(source.revision).toBe(accepted.source.revision);
      expect(source.documents).toEqual(actual.semantic.documents);
      expect(source.chunks).toEqual(actual.semantic.chunks);
      const sourcePaths = e3Data(await listLayerSourcePaths({ project, version: e3VERSION }), "exact owned original sources");
      expect(sourcePaths).toEqual(expect.arrayContaining([accepted.source.path,
        "project-docs/.meta/spec-lifecycle/" + e3VERSION + ".json"]));
      expect(sourcePaths.some((file) => file.includes("/sources/") || file.includes("/documents/"))).toBe(false);
      expect(accepted.source.path).toContain("/changes/");
      expect(current.pending).toEqual(expect.arrayContaining(facts.state.pending));
      expect(e3Data(await readVersionHistory({ project }), "history").versions.map((entry) => entry.version)).toEqual([e3VERSION]);
    });
  });

  ;

  it("distinguishes missing target, corrupt metadata and conflicting active versions without silently changing state", { timeout: T }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e3OpenFixture(base, { git: false }), project = fixture.project;
      expect(await readVersionSnapshot({ project, version: "v9.9" })).toMatchObject({ ok: false, code: "VERSION_NOT_FOUND" });
      const metadata = path.join(project.metaRoot, "versions", e3VERSION + ".yaml"), bytes = fs.readFileSync(metadata);
      fs.writeFileSync(metadata, "version: [\n");
      expect(await readVersionSnapshot({ project, version: e3VERSION })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      expect(fs.readFileSync(metadata, "utf8")).toBe("version: [\n");
      fs.writeFileSync(metadata, bytes);
      const other = path.join(project.metaRoot, "versions", "v9.9.yaml");
      saveModel(other, { ...e2ReadMeta(project), version: "v9.9" });
      expect(await readVersionSnapshot({ project })).toMatchObject({ ok: false, code: "ACTIVE_VERSION_CONFLICT" });
      expect(fs.readFileSync(metadata)).toEqual(bytes);
    });
  });

  ;

  ;

  ;
  it("reads ordinary version identity and session state directly from the shared project", async () => {
    const cwd = ordinaryProjectRoot();
    const docsDirectory = path.join(cwd, "project-docs");
    const root = { cwd, root: docsDirectory, docs: path.join(docsDirectory, "docs"), meta: path.join(docsDirectory, ".meta") };
    const project = { cwd, docsRoot: root.docs, metaRoot: root.meta };
    const version = "v0.1";
    const metadata = readMeta(root, version);
    const history = e4Data(await readVersionHistory({ project }), "ordinary version history");
    expect(history.versions).toEqual([expect.objectContaining({ version, title: "Greeting program", basedOn: null,
      phase: "merged", revision: metadata.lifecycle?.mutationRevision,
      binding: { docsCommit: null, hostCommit: null, docsAnchor: version, codeBase: null }, pending: [],
      confirmationToken: null, interfaceReview: null, chunkStates: [] })]);
    expect(e4Data(await readVersionSnapshot({ project, version }), "ordinary named historical state")).toEqual(history.versions[0]);
    expect(e4Data(await readVersionSnapshot({ project, projection: "session" }), "current session after merge"))
      .toMatchObject({ version: null, phase: null, baselineEmpty: false, pendingOrigins: [] });
  });
  it("reads publication tags only from final confirmation filenames committed to docs HEAD", { timeout: T }, async () => {
    await withVersionWorkspace(async (base) => {
      const version = "v0.1";
      const docs = path.join(base, "project-docs");
      const project = { cwd: base, docsRoot: path.join(docs, "docs"), metaRoot: path.join(docs, ".meta") };
      const registration = ".meta/spec-confirmations/" + version + ".json";
      copyOrdinaryProjectFiles(base, ["project-docs/.meta/versions/" + version + ".yaml"]);
      expect(e2ReadMeta(project, version)).toMatchObject({ phase: "merged", code_result: null });
      initRepo(docs);
      const legacyHead = gitCommitAll(docs, "Legacy merged metadata without a code binding");
      git(docs, ["tag", "ait/" + version, legacyHead]);
      git(docs, ["tag", "v0.2", legacyHead]);

      const unregistered = e4Data(await readPublicationRefs({ project }), "legacy metadata with no registration");
      expect(unregistered).toEqual({ docsTags: [], revision: expect.stringMatching(/^[0-9a-f]{64}$/) });
      // The blob deliberately has no confirmation payload. This query uses its filename.
      writeFile(docs, registration, "{}\n");
      git(docs, ["add", "--", registration]);
      expect(e4Data(await readPublicationRefs({ project }), "registration staged outside HEAD")).toEqual(unregistered);

      const registeredHead = gitCommitAll(docs, "Register the version for publication");
      expect(await readPublicationRefs({ project })).toMatchObject({ ok: false, code: "SOURCE_MISSING",
        error: expect.stringContaining("refs/tags/" + version), details: { effect: "none" } });
      git(docs, ["tag", version, registeredHead]);
      const registered = e4Data(await readPublicationRefs({ project }), "committed registration and short tag");
      expect(registered).toEqual({ docsTags: [version], revision: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(registered.revision).not.toBe(unregistered.revision);

      async function readWithGitTrace(label: string) {
        const trace = path.join(base, label + ".jsonl");
        const previousTrace = process.env.GIT_TRACE2_EVENT;
        process.env.GIT_TRACE2_EVENT = trace.replaceAll("\\", "/");
        const result = await readPublicationSnapshot({ project }).finally(() => {
          if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
          else process.env.GIT_TRACE2_EVENT = previousTrace;
        });
        const snapshot = e4Data(result, label);
        const events = fs.readFileSync(trace, "utf8").trimEnd().split(/\r?\n/u).map(line =>
          JSON.parse(line) as { event: string; name?: string });
        return { snapshot, commands: events.filter(event => event.event === "cmd_name").map(event => event.name) };
      }

      const single = await readWithGitTrace("single-registration");
      expect(single.snapshot.refs).toEqual(registered);
      expect(single.snapshot.tagCommits).toEqual(new Map([[version, registeredHead]]));
      expect(single.commands.filter(command => command === "for-each-ref")).toEqual(["for-each-ref"]);

      const shortRef = "refs/tags/" + version;
      git(docs, ["tag", "--force", "--annotate", "--message", "Annotated publication tag", version, registeredHead]);
      expect(await readPublicationRefs({ project })).toMatchObject({
        ok: false, code: "SOURCE_INVALID", error: expect.stringContaining(shortRef),
        details: { effect: "none", issues: [expect.objectContaining({ file: shortRef })] },
      });
      git(docs, ["tag", "--force", version, legacyHead]);
      const corrected = e4Data(await readPublicationSnapshot({ project }), "corrected direct tag at the same HEAD");
      expect(corrected.refs).toEqual(registered);
      expect(corrected.tagCommits).toEqual(new Map([[version, legacyHead]]));

      const additionalTags = Array.from({ length: 40 }, (_, index) => "v0." + (42 - index));
      for (const tag of additionalTags) writeFile(docs, ".meta/spec-confirmations/" + tag + ".json", "{}\n");
      const batchHead = gitCommitAll(docs, "Register 40 additional versions for publication");
      const directTargets = additionalTags.map((tag, index) => [tag, index % 2 === 0 ? batchHead : legacyHead] as const);
      e3GitBytes(docs, ["update-ref", "--stdin"], directTargets.map(([tag, commit]) =>
        "create refs/tags/" + tag + " " + commit + "\n").join(""));

      const bulk = await readWithGitTrace("41-registrations");
      const expectedTags = [version, ...additionalTags].sort();
      expect(bulk.snapshot.refs).toEqual({ docsTags: expectedTags, revision: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(bulk.snapshot.refs.revision).not.toBe(registered.revision);
      expect(bulk.snapshot.tagCommits).toEqual(new Map<string, string>([[version, legacyHead], ...directTargets]));
      expect(bulk.commands).toEqual(single.commands);
      expect(e4Data(await readPublicationRefs({ project }), "independent publication reference query")).toEqual(bulk.snapshot.refs);
    });
  });
  it("reads historical version state and its review context from the shared ordinary project", async () => {
    await withVersionWorkspace(async (base) => {
      copyOrdinaryProjectFiles(base, [
        "src/main.mjs",
        "project-docs/.meta/chunks-index-v0.1.yaml",
        "project-docs/.meta/config.yaml",
        "project-docs/.meta/profile.json",
        "project-docs/.meta/spec-retiring/v0.1.json",
        "project-docs/.meta/specgraph-v0.1.yaml",
        "project-docs/.meta/versions/v0.1.yaml",
        "project-docs/versions/v0.1/fsd/[FSD]-greeting.md",
        "project-docs/versions/v0.1/prd/[PRD]-greeting.md",
        "project-docs/versions/v0.1/tdd/[TDD]-greeting.md",
      ]);
      const project = { cwd: base, docsRoot: path.join(base, "project-docs", "docs"),
        metaRoot: path.join(base, "project-docs", ".meta") };
      const root = { cwd: base, root: path.dirname(project.docsRoot), docs: project.docsRoot, meta: project.metaRoot };
      const version = "v0.1";
      writeFile(base, ".gitignore", "project-docs/\n");
      initRepo(base);
      const hostCommit = gitCommitAll(base, "ordinary project host baseline");
      initRepo(root.root);
      const metadataFile = metaPathOf(root, version);
      const metadata = readMeta(root, version);
      saveModel(metadataFile, { ...metadata, code_result: hostCommit,
        revert_anchor: { docs_ref: version, code_result: hostCommit } });
      fs.mkdirSync(project.docsRoot, { recursive: true });
      const docsCommit = gitCommitAll(root.root, "ordinary project document baseline");
      git(root.root, ["tag", version]);
      expect(e3ReadMergedBinding(root, version)).toEqual({ version, docsCommit, hostCommit, docsAnchor: version });
      const before = managedSnapshot(root);
      const history = e4Data(await readVersionHistory({ project }), "merged version history");
      expect(history.versions).toEqual([expect.objectContaining({ version, title: "Greeting program", basedOn: null,
        phase: "merged", revision: metadata.lifecycle?.mutationRevision,
        binding: { docsCommit: null, hostCommit, docsAnchor: version, codeBase: null }, pending: [],
        confirmationToken: null, interfaceReview: null, chunkStates: [] })]);
      expect(e4Data(await readVersionSnapshot({ project, version }), "named historical state")).toEqual(history.versions[0]);
      const { interfaceReview, interfaceReviewContext, ...full } = e4Data(
        await readVersionSnapshot({ project, version, includeReviewContext: true }), "historical state with review context");
      expect({ ...full, interfaceReview: null }).toEqual(history.versions[0]);
      expect(interfaceReviewContext).toMatchObject({ protocol: "interface-review/1", version,
        request_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(interfaceReview).toMatchObject({ protocol: "interface-review/1",
        request_fingerprint: interfaceReviewContext?.request_fingerprint });
      expectManagedUnchanged(root, before);
    });
  });
});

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

async function e4ObserveTestSelection<T>(project: Protocol.ProjectContext, commands: ReadonlyMap<string, string>,
  action: () => Promise<T>, firstRun?: string, evidenceScope?: {
    required: readonly string[]; excluded: readonly string[];
  }, expectedSessionStarts?: number): Promise<T> {
  const markdownBeforeTest: string[] = [];
  const openedEvidence = new Set<string>();
  let launched: string | undefined;
  let sessionStarts = 0;
  const observeFile = (file: unknown): void => {
    const filename = file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString("utf8") : file;
    if (typeof filename !== "string") return;
    const projectFile = path.relative(project.cwd, filename).split(path.sep).join("/");
    if (evidenceScope !== undefined && projectFile.startsWith("project-docs/.meta/evidence/")) openedEvidence.add(projectFile);
    if (launched !== undefined) return;
    const relative = path.relative(path.dirname(project.docsRoot), filename).split(path.sep).join("/");
    if (/^(?:(?:docs|versions\/v\d+\.\d+)\/(?:prd|fsd|tdd)\/|\.meta\/spec-lifecycle\/v\d+\.\d+\/documents\/).+\.md$/iu.test(relative)) {
      markdownBeforeTest.push(relative);
    }
  };
  const { readFileSync, openSync } = e4MutableFs;
  const { readFile, open } = e4MutableFs.promises;
  const syncReads = vi.spyOn(e4MutableFs, "readFileSync").mockImplementation((...args) => {
    observeFile(args[0]);
    return readFileSync(...args);
  });
  const syncOpens = vi.spyOn(e4MutableFs, "openSync").mockImplementation((...args) => {
    observeFile(args[0]);
    return openSync(...args);
  });
  const reads = vi.spyOn(e4MutableFs.promises, "readFile").mockImplementation((...args) => {
    observeFile(args[0]);
    return readFile(...args);
  });
  const opens = vi.spyOn(e4MutableFs.promises, "open").mockImplementation((...args) => {
    observeFile(args[0]);
    return open(...args);
  });
  syncBuiltinESMExports();
  acceptanceProcess.started = (args, cwd) => {
    if (cwd !== project.cwd) return;
    for (const arg of args) {
      const unquoted = arg.startsWith('"') && arg.endsWith('"') ? arg.slice(1, -1) : arg;
      if (unquoted === "--session") sessionStarts++;
      launched ??= commands.get(unquoted);
    }
  };
  try {
    const result = await action();
    expect(launched, "first actual TEST process").toBe(firstRun);
    if (expectedSessionStarts !== undefined) expect(sessionStarts, "shared TEST tool starts").toBe(expectedSessionStarts);
    expect(markdownBeforeTest, "specification Markdown opened before that process started").toEqual([]);
    if (evidenceScope !== undefined) {
      expect([...openedEvidence], "required acceptance record reads").toEqual(expect.arrayContaining([...evidenceScope.required]));
      expect(evidenceScope.excluded.filter(file => openedEvidence.has(file)), "unrelated TEST records opened").toEqual([]);
    }
    return result;
  } finally {
    acceptanceProcess.started = undefined;
    opens.mockRestore();
    reads.mockRestore();
    syncOpens.mockRestore();
    syncReads.mockRestore();
    syncBuiltinESMExports();
  }
}

type E4AcceptancePointer = { recordId: string; payloadHash: string };
type E4PrerequisitePointer = E4AcceptancePointer & { runId: string };

function e4RecordPointer(record: EvidenceRecord): E4AcceptancePointer {
  expect(record.payloadHash).toBe(e3Sha256(record.payload));
  return { recordId: record.id, payloadHash: record.payloadHash };
}

function e4RoundBinding(plan: E4Acceptance.Plan, records: readonly EvidenceRecord[]): EvidenceRecord {
  const bindings = records.filter(record => JSON.parse(Buffer.from(record.payload).toString("utf8")).schema === "ait-acceptance-round/1");
  expect(bindings).toHaveLength(1);
  const binding = bindings[0]!;
  const artifacts = plan.sources.artifacts;
  const codeFingerprint = e3Sha256(JSON.stringify([...artifacts].sort((a, b) => a.path.localeCompare(b.path))
    .map(({ path, sha256 }) => ({ path, sha256 }))));
  expect(JSON.parse(Buffer.from(binding.payload).toString("utf8"))).toEqual({
    schema: "ait-acceptance-round/1", roundId: binding.id, purpose: "version.confirm", codeFingerprint,
    planId: plan.id, planFingerprint: plan.fingerprint, sourceRevision: plan.sourceRevision,
    configurationFingerprint: plan.sources.configurationFingerprint, artifacts,
  });
  expect(binding.version).toBe(plan.version);
  expect(binding.manifest.sources.map(({ id, sha256 }) => ({ id, sha256 }))).toEqual(expect.arrayContaining([
    { id: "acceptance-round-binding", sha256: binding.payloadHash },
    { id: "acceptance-round:version.confirm:" + binding.id, sha256: codeFingerprint },
  ]));
  expect(binding.manifest.sources).toHaveLength(2);
  return binding;
}

function e4RoundPreparation(records: readonly EvidenceRecord[], binding: EvidenceRecord): EvidenceRecord {
  const preparations = records.filter(({ payload }) => JSON.parse(Buffer.from(payload).toString("utf8")).schema === "ait-acceptance-preparation/1");
  expect(preparations).toHaveLength(1);
  const preparation = preparations[0]!;
  expect(JSON.parse(Buffer.from(preparation.payload).toString("utf8"))).toMatchObject({
    name: e4Preparation, roundBinding: e4RecordPointer(binding), status: "passed", exitCode: 0, signal: null, reason: null,
    startedAt: expect.any(String), finishedAt: preparation.recordedAt,
  });
  return preparation;
}

function e4ExpectDirectExecutions(plan: E4Acceptance.Plan, records: readonly EvidenceRecord[], binding: EvidenceRecord,
  evidence: readonly E4Acceptance.Evidence[], prepared?: EvidenceRecord): void {
  const byId = new Map(records.map(record => [record.id, record]));
  const byRun = new Map(evidence.map(item => [item.runId, item]));
  for (const item of evidence) {
    const stored = byId.get(item.id);
    const run = plan.runs.find(({ id }) => id === item.runId);
    const row = plan.after.find(({ run }) => run === item.runId);
    if (stored === undefined || run === undefined || row === undefined) throw new Error("Missing current TEST record " + item.runId);
    const prerequisites = row.prerequisites.map((runId): E4PrerequisitePointer => {
      const result = byRun.get(runId);
      const prior = result === undefined ? undefined : byId.get(result.id);
      if (prior === undefined) throw new Error("Missing actual prerequisite " + runId);
      return { runId, ...e4RecordPointer(prior) };
    });
    const preparationNames = plan.targets.find(({ id }) => id === item.target)?.requiredRuns
      .find(({ id }) => id === item.runId)?.execution?.prepare ?? [];
    const preparations = prepared === undefined || item.startedAt === null ? [] :
      preparationNames.map(name => ({ name, ...e4RecordPointer(prepared) }));
    if (prepared !== undefined && preparations.length > 0) {
      const { finishedAt } = JSON.parse(Buffer.from(prepared.payload).toString("utf8")) as { finishedAt: string };
      expect(Date.parse(item.startedAt!)).toBeGreaterThanOrEqual(Date.parse(finishedAt));
    }
    expect(stored.version).toBe(plan.version);
    e4RecordPointer(stored);
    expect(JSON.parse(Buffer.from(stored.payload).toString("utf8"))).toEqual({
      schema: "ait-acceptance-result/1", evidence: item, command: run.command,
      materialFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/), roundBinding: e4RecordPointer(binding), prerequisites,
      ...(preparations.length === 0 ? {} : { preparations }),
    });
    expect(stored.manifest.sources.map(({ id }) => id).sort()).toEqual([
      "acceptance-closure:" + item.runId, "acceptance-command:" + item.runId, "acceptance-configuration",
      "acceptance-material:" + item.runId, "acceptance-round:version.confirm:" + binding.id, "acceptance-run:" + item.runId,
      ...(prepared === undefined ? [] : ["acceptance-graph-runner"]),
    ].sort());
    if (item.status === "passed") for (const { runId } of prerequisites) {
      const prior = byRun.get(runId)!;
      expect(prior.status).toBe("passed");
      expect(Date.parse(item.startedAt!)).toBeGreaterThanOrEqual(Date.parse(prior.finishedAt!));
    }
  }
}

describe("unit_version_manager | actual TEST and final binding", () => {
  ;


  ;

  ;

  ;

  ;

  ;

  let preparationWorkspace: LifecycleWorkspace | undefined;
  let preparation: Promise<{ fixture: E4Fixture; snapshot: string }> | undefined;

  afterAll(() => preparationWorkspace?.cleanup());

  async function prepareFailureCases() {
    preparationWorkspace = createLifecycleWorkspace({ prefix: "ait-versioning-failures-", initializeGit: false });
    const fixture = await e4OpenFixture(preparationWorkspace.project.cwd);
    await e4Design(fixture);
    await e4Generate(fixture);
    const snapshot = path.join(preparationWorkspace.base, "prepared-project");
    fs.renameSync(fixture.base, snapshot);
    return { fixture, snapshot };
  }

  it.each(["skip", "failure", "timeout", "signal"] as const)("records actual %s and blocks final confirmation", { timeout: 240_000 }, async (kind) => {
    await withVersionWorkspace(async () => {
      const { fixture, snapshot } = await (preparation ??= prepareFailureCases());
      // Both Git repositories and the accepted sources are restored at their original bound paths.
      fs.mkdirSync(fixture.base);
      try {
        fs.cpSync(snapshot, fixture.base, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
        const plan = await e4Configure(fixture, { module_generation: kind === "failure" ? "controlled" : kind });
        if (kind === "failure") fs.writeFileSync(path.join(fixture.base, "fail-module_generation"), "fail\n");
        const head = git(fixture.base, ["rev-parse", "HEAD"]), outcome = await e4Run(fixture, plan);
        expect(outcome.passed).toBe(false);
        const item = outcome.evidence.find((entry) => entry.runId === "module_generation")!;
        expect(item.status).toBe(kind === "skip" ? "skipped" : "failed");
        if (kind === "failure") expect(item.exitCode).toBe(7);
        if (kind === "timeout") expect(item.signal).not.toBeNull();
        if (kind === "signal") {
          // Windows shell reports a killed child through its own nonzero exit.
          if (process.platform === "win32" && item.signal === null) {
            expect(item.exitCode).not.toBeNull();
            expect(item.exitCode).not.toBe(0);
          } else expect(item.signal).not.toBeNull();
        }
        const failure = e4Failure(await confirmVersion({ project: fixture.project, version: e3VERSION, accepted: true }));
        expect(["ACCEPTANCE_FAILED", "ACCEPTANCE_PLAN_STALE"]).toContain(failure.code);
        expect(git(fixture.base, ["rev-parse", "HEAD"])).toBe(head);
        expect(e2ReadMeta(fixture.project).code_result).toBeNull();
      } finally {
        fs.rmSync(fixture.base, { recursive: true, force: true });
      }
    });
  });

  ;
});

describe("unit_version_manager_continuity", () => {
  it("retries a failed TEST round, restores its actual parent, and continues through unchanged and converted baselines", { timeout: 600_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base), { project, root } = fixture;
      writeRepositories(root.cwd, { hostUrl: ".", docsUrl: "project-docs", hostBranch: "main", docsBranch: "main" });
      gitCommitAll(root.root, "record repositories for the merged source chain");
      const second = "v0.9", followup = "v1.1", restoredRound = "v2.3";
      const snapshot = async (version: Protocol.VersionRef) =>
        e4Data(await readMutationSnapshot({ project, version }), "current fixture specifications");
      const merge = async (confirmed: Awaited<ReturnType<typeof e4Confirm>>) => {
        const processes = e4ReadEvents(fixture);
        const result = e4Data(await mergeVersion({ project, version: confirmed.version, accepted: true,
          confirmationToken: confirmed.confirmationToken }), "merge actual confirmed version");
        expect(e4ReadEvents(fixture)).toEqual(processes);
        return result;
      };
      await e4Design(fixture);
      await e4Generate(fixture);
      const firstPlan = await e4Configure(fixture);
      const firstEvents = e4ReadEvents(fixture);
      const first = await e4Confirm(fixture);
      e4ExpectFullPass(firstPlan, first.acceptance);
      e4ExpectProcesses(fixture, firstEvents, firstPlan);
      const firstInstance = e4Data(await readLayerRound({ project, version: first.version }), "read the parent version instance").instanceId;
      const firstBinding = (await merge(first)).binding;
      const firstBaseline = await snapshot({ kind: "baseline" });
      const firstTddConfirmations = e4Data(await readLayerConfirmations({
        project, version: e3VERSION, layer: "tdd", projection: "identities",
      }), "original merged TDD confirmation identities");
      expect(firstTddConfirmations).toHaveLength(1);
      const firstMetadata = fs.readFileSync(metaPathOf(root, e3VERSION));
      const firstLedgerDirectory = ".meta/evidence/" + e3VERSION;
      const firstLedgerPath = path.join(root.root, firstLedgerDirectory);
      const firstLedger = treeDigest(firstLedgerPath);
      expect(firstLedger.size).toBeGreaterThan(0);
      const originalArtifacts = new Map([e4IMPL_ARTIFACT, e4TEST_ARTIFACT].map((target) =>
        [target, fs.readFileSync(path.join(project.cwd, target))]));
      const firstCode = originalArtifacts.get(e4IMPL_ARTIFACT)!;
      const firstCodeMode = fs.statSync(path.join(project.cwd, e4IMPL_ARTIFACT)).mode & 0o777;

      expect(e4Data(await openVersion({ project, version: second }), "open lower numbered second version"))
        .toMatchObject({ basedOn: e3VERSION, binding: { codeBase: firstBinding.hostCommit } });
      await e4ExpectFreshBaselineRound(project, second, firstBaseline);
      const secondVersion = { kind: "version", id: second } as const;
      const opened = (await snapshot(secondVersion)).semantic;
      const prd = opened.documents.find((entry) => entry.file === e3PRD_FILE)!;
      const requirement = opened.chunks.find((entry) => entry.id === e3PRD_REQ)!;
      const range = prd.chunks.find((entry) => entry.id === requirement.id)!;
      const note = "2. WHEN the implementation is revised THEN the full test plan still applies.";
      await e4ReviewApply(project, "prd", { kind: "prd", file: prd.file }, { graph: e3EmptyGraph(), decisions: [{
        id: requirement.id, action: "modify", before: { file: prd.file, documentSha256: prd.sha256, range },
        content: requirement.content + "\n" + note + "\n", reason: "Record the actual second-round requirement",
      }] });
      e4Data(await confirmLayer({ project, layer: "prd" }), "second PRD confirmed");
      for (const layer of ["fsd", "tdd"] as const) await e4ReviewUnchangedLayer(fixture, second, layer);
      const reused = await e4ReadNormalGeneration(project, second);
      expect(reused.reuses.filter((entry) => entry.active).map((entry) => entry.target).sort())
        .toEqual([e4IMPL_ARTIFACT, e4TEST_ARTIFACT].sort());
      expect(e4Data(await readVersionArtifacts({ project, version: second }), "unchanged artifacts need no backup").entries).toEqual([]);
      const revisedCode = e4Implementation + "exports.secondRevision = true;\n";
      await e4WriteReceipt(project, await e4Prepare(project), revisedCode);
      const secondOriginals = e4Data(await readVersionArtifacts({ project, version: second }), "the sole changed artifact keeps its original");
      expect(secondOriginals.entries).toHaveLength(1);
      await e4ExpectArtifactOriginal(project, secondOriginals, { target: e4IMPL_ARTIFACT, owner: e3IMPL_ROOT, tdd: e3IMPL_FILE,
        bytes: firstCode, mode: firstCodeMode, commit: firstBinding.hostCommit });
      const plan = await e4Configure(fixture, { unit_generation_impl: "controlled" }, e4IMPL_ARTIFACT, second);
      const independent = await e4Run(fixture, plan);
      e4ExpectFullPass(plan, independent, first.acceptance.evidence);
      const beforeConfirm = e4ReadEvents(fixture);
      const confirmed = await e4Confirm(fixture, "second actual complete confirmation", second);
      e4ExpectFullPass(plan, confirmed.acceptance, [...first.acceptance.evidence, ...independent.evidence]);
      e4ExpectProcesses(fixture, beforeConfirm, plan);
      const successfulRecord = e4Data(await readFinalConfirmation({ project, version: second }), "latest successful confirmation");
      if (successfulRecord === null) throw new Error("Expected the successful confirmation from this version instance");
      expect(successfulRecord.result).toEqual(confirmed);

      const failureFile = path.join(fixture.base, "fail-unit_generation_impl");
      fs.writeFileSync(failureFile, "fail a later confirmation\n");
      const beforeFailure = e4ReadEvents(fixture);
      e4Failure(await confirmVersion({ project, version: second, accepted: true }), "ACCEPTANCE_FAILED");
      e4ExpectProcesses(fixture, beforeFailure, plan, ["quality_generation_test", "unit_generation_impl"]);
      const history = e4Data(await E4Acceptance.readAcceptanceRecords({ project, version: second }), "actual failed final invocation");
      const earlierIds = new Set([...independent.evidence, ...confirmed.acceptance.evidence].map((entry) => entry.id));
      const failedAttempt = history.evidence.filter((entry) => !earlierIds.has(entry.id));
      expect(failedAttempt).toHaveLength(3);
      expect(failedAttempt).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: "quality_generation_test", target: e3TEST_TEST, status: "passed", exitCode: 0 }),
        expect.objectContaining({ runId: "unit_generation_impl", target: e3IMPL_TEST,
          status: "failed", exitCode: 7, logRef: null, startedAt: expect.any(String), finishedAt: expect.any(String) }),
        expect.objectContaining({ runId: "module_generation", target: e3FSD_TEST,
          status: "not-run", exitCode: null, startedAt: null, finishedAt: null }),
      ]));
      const retained = failedAttempt.find((entry) => entry.runId === "quality_generation_test")!;
      expect(e4Data(await readFinalConfirmation({ project, version: second }), "failed round has no effective confirmation")).toBeNull();
      expect(e4Data(await readVersionSnapshot({ project, version: second }), "failed round visible status"))
        .toMatchObject({ phase: "tdd-confirm", confirmationToken: null });
      const request = { project, version: second, accepted: true as const };
      const beforePreflight = e4ReadEvents(fixture);
      const prior = e4Data(await prepareFinalConfirmation(request), "preflight with the prior successful record still on disk");
      expect(prior).toMatchObject({ revoked: false, confirmedEvidenceIds: confirmed.acceptance.evidence.map(({ id }) => id) });

      // Give the same version a saved record with a different instance and its matching token.
      const confirmationPath = path.join(project.metaRoot, "spec-confirmations", second + ".json");
      const confirmationBytes = fs.readFileSync(confirmationPath);
      const foreignRequest = { ...successfulRecord.request, instanceId: firstInstance };
      expect(foreignRequest.instanceId).not.toBe(successfulRecord.request.instanceId);
      const foreignRecord: FinalConfirmationRecord = { ...successfulRecord, request: foreignRequest, result: {
        ...successfulRecord.result, confirmationToken: finalConfirmationToken(foreignRequest, successfulRecord.result.fingerprint),
      } };
      fs.writeFileSync(confirmationPath, JSON.stringify(foreignRecord));
      try {
        const foreign = e4Data(await prepareFinalConfirmation(request), "preflight with a record from another instance");
        expect(foreign).toMatchObject({ revoked: false, confirmedEvidenceIds: [] });
        expect(e4ReadEvents(fixture)).toEqual(beforePreflight);
      } finally {
        fs.writeFileSync(confirmationPath, confirmationBytes);
      }
      const failureState = e4RepositoryState(root);
      const failedProcesses = e4ReadEvents(fixture);
      e4Failure(await mergeVersion({ project, version: second, accepted: true,
        confirmationToken: confirmed.confirmationToken }), "CONFIRMATION_REQUIRED");
      e4ExpectRepositoryState(root, failureState);
      expect(e4ReadEvents(fixture)).toEqual(failedProcesses);
      fs.rmSync(failureFile);
      const beforeRetry = e4ReadEvents(fixture);
      const retried = await e4Confirm(fixture, "complete the same failed confirmation round", second);
      e4ExpectFullPass(plan, retried.acceptance, history.evidence.filter((entry) => entry.id !== retained.id));
      expect(retried.acceptance.evidence.find((entry) => entry.runId === retained.runId)).toEqual(retained);
      e4ExpectProcesses(fixture, beforeRetry, plan, ["unit_generation_impl", "module_generation"]);
      expect(retried.confirmationToken).not.toBe(confirmed.confirmationToken);
      const saved = e4Data(await E4Acceptance.readAcceptanceRecords({ project, version: second }), "retry execution ledger");
      const roundOf = (id: string) => {
        const record = saved.ledger.records.find((entry) => entry.id === id);
        if (record === undefined) throw new Error("Missing saved TEST record " + id);
        expect(record.version).toBe(second);
        const payload: unknown = JSON.parse(Buffer.from(record.payload).toString("utf8"));
        expect(payload).toEqual({
          schema: "ait-acceptance-result/1", evidence: expect.objectContaining({ id }),
          command: expect.any(Object), materialFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
          roundBinding: { recordId: expect.any(String), payloadHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
          prerequisites: expect.any(Array),
        });
        const sources = record.manifest.sources.filter((source) => source.id.startsWith("acceptance-round:"));
        expect(sources).toHaveLength(1);
        const source = sources[0]!;
        expect(source).toMatchObject({
          kind: "command", view: "current", projection: "record", state: "loaded",
          version: { kind: "version", id: second }, sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        const identity = /^acceptance-round:(acceptance\.run|version\.confirm):([^:]+)$/.exec(source.id);
        if (identity === null) throw new Error("Invalid TEST round source " + source.id);
        return { roundId: identity[2], purpose: identity[1], codeFingerprint: source.sha256 };
      };
      const round = roundOf(retained.id);
      expect(round).toEqual({ roundId: expect.any(String), purpose: "version.confirm", codeFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
      for (const entry of [...failedAttempt, ...retried.acceptance.evidence]) expect(roundOf(entry.id)).toEqual(round);
      expect(roundOf(confirmed.acceptance.evidence[0]!.id).roundId).not.toBe(round.roundId);
      expect(roundOf(independent.evidence[0]!.id).purpose).toBe("acceptance.run");
      expect(roundOf(independent.evidence[0]!.id).roundId).not.toBe(round.roundId);
      expect(e4Data(await readFinalConfirmation({ project, version: second }), "saved effective retry confirmation")?.result).toEqual(retried);
      const secondBinding = (await merge(retried)).binding;
      expect(secondBinding.hostCommit).not.toBe(firstBinding.hostCommit);
      const secondBaseline = await snapshot({ kind: "baseline" });
      expect(secondBaseline.semantic.chunks.find((entry) => entry.id === e3PRD_REQ)?.content).toContain(note);
      expect(fs.readFileSync(path.join(project.cwd, e4IMPL_ARTIFACT), "utf8")).toBe(revisedCode);
      expect(fs.readFileSync(metaPathOf(root, e3VERSION))).toEqual(firstMetadata);
      const ledgerRows = e3GitBytes(root.root, ["ls-tree", "-r", "-l", "-z", firstBinding.docsCommit, "--", firstLedgerDirectory])
        .toString("utf8").split("\0").filter(Boolean);
      expect(ledgerRows).toHaveLength(firstLedger.size);
      const ledgerPrefix = firstLedgerDirectory + "/";
      const ledgerEntries = ledgerRows.map(row => {
        const match = /^(?:100644|100755) blob ([0-9a-f]+) +(\d+)\t([^\0]+)$/u.exec(row);
        if (!match?.[3]?.startsWith(ledgerPrefix)) throw new Error("Expected a regular committed evidence file: " + row);
        return { oid: match[1]!, size: Number(match[2]), file: path.normalize(match[3].slice(ledgerPrefix.length)) };
      });
      const ledgerBlobs = e3GitBytes(root.root, ["cat-file", "--batch"], ledgerEntries.map(({ oid }) => oid).join("\n") + "\n");
      let offset = 0;
      const committedLedger = new Map(ledgerEntries.map(({ oid, size, file }) => {
        const header = Buffer.from(oid + " blob " + size + "\n");
        const start = offset + header.length;
        const end = start + size;
        expect(ledgerBlobs.subarray(offset, start), file).toEqual(header);
        expect(ledgerBlobs[end], file).toBe(0x0a);
        offset = end + 1;
        return [file, e3Sha256(ledgerBlobs.subarray(start, end))] as const;
      }));
      expect(offset).toBe(ledgerBlobs.length);
      expectSameDigest(firstLedger, committedLedger);
      expect(e3GitBytes(root.root, ["ls-tree", "-r", "-z", secondBinding.docsCommit, "--", firstLedgerDirectory])).toHaveLength(0);
      expect(treeDigest(firstLedgerPath).size).toBe(0);

      expect(e4Data(await openVersion({ project, version: followup }), "open from latest effective merge"))
        .toMatchObject({ basedOn: second, binding: { codeBase: secondBinding.hostCommit } });
      await e4ExpectFreshBaselineRound(project, followup, secondBaseline);
      e4Data(await executeRevert({ project, target: { kind: "discard", version: followup }, confirm: true }), "discard the unused follow-up");
      const selection = { kind: "merged" as const, version: e3VERSION };
      const preview = e4Data(await planRevert({ project, target: selection }), "preview restore of the higher numbered original");
      expect(preview.binding).toEqual(firstBinding);
      e4Data(await executeRevert({ project, target: selection, confirm: true, expectedFingerprint: preview.fingerprint }), "restore first actual D and C");
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(firstBinding.docsCommit);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(firstBinding.hostCommit);
      expectSameDigest(firstLedger, treeDigest(firstLedgerPath));
      expect(fs.readFileSync(path.join(project.cwd, e4IMPL_ARTIFACT))).toEqual(firstCode);
      expect(await snapshot({ kind: "baseline" })).toEqual(firstBaseline);
      expect(e4Data(await readLayerConfirmations({
        project, version: e3VERSION, layer: "tdd", projection: "identities",
      }), "restored original TDD confirmation identities")).toEqual(firstTddConfirmations);
      expect(e4Data(await openVersion({ project, version: restoredRound }), "open from restored baseline"))
        .toMatchObject({ basedOn: e3VERSION, binding: { codeBase: firstBinding.hostCommit } });
      await e4ExpectFreshBaselineRound(project, restoredRound, firstBaseline);
      e4Failure(await prepareGeneration({ project, tdd: e3IMPL_FILE }), "TDD_NOT_CONFIRMED");
      for (const layer of ["prd", "fsd", "tdd"] as const) await e4ReviewUnchangedLayer(fixture, restoredRound, layer);
      const restoredDesign = await snapshot({ kind: "version", id: restoredRound });
      expect(restoredDesign.semantic.graphSchema).toBeUndefined();
      expect(restoredDesign.history).toBeNull();
      const workingDocuments = (directory: string) => [...treeDigest(directory).keys()]
        .map((file) => file.split(path.sep).join("/"))
        .filter((file) => /^(prd|fsd|tdd)\//.test(file)).sort();
      expect(workingDocuments(path.join(root.root, "versions", restoredRound))).toEqual([]);
      expect(restoredDesign.semantic.documents.map(({ file, sha256 }) => ({ file, sha256 })))
        .toEqual(firstBaseline.semantic.documents.map(({ file, sha256 }) => ({ file, sha256 })));
      const inherited = await e4ReadNormalGeneration(project, restoredRound);
      expect(inherited.check.passed).toBe(true);
      expect(inherited.receipts).toEqual([]);
      expect(inherited.deliveries).toEqual([]);
      const reuses = inherited.reuses.filter(({ active }) => active);
      expect(reuses.map(({ target }) => target).sort()).toEqual([...originalArtifacts.keys()].sort());
      for (const reuse of reuses) {
        expect(reuse.source).toMatchObject({ version: e3VERSION, tdd: reuse.tdd, target: reuse.target,
          artifactFingerprint: e3Sha256(originalArtifacts.get(reuse.target)!) });
      }
      const restoredScope = { project, version: restoredRound };
      expect(e4Data(await readVersionArtifacts(restoredScope), "no original byte writes for inherited files").entries).toEqual([]);
      const restoredPlan = await e4Configure(fixture, {}, e4IMPL_ARTIFACT, restoredRound);
      const restoredEvents = e4ReadEvents(fixture);
      const prepared = e4Data(await prepareFinalConfirmation({ ...restoredScope, accepted: true }),
        "calculate final confirmation inputs for the inherited artifacts");
      expect(prepared.revoked).toBe(false);
      expect(prepared.facts).toMatchObject({ artifactPaths: [...originalArtifacts.keys()].sort(),
        source: { acceptancePlanFingerprint: restoredPlan.fingerprint, materialFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) } });
      expect(e4Data(await readFinalConfirmation(restoredScope), "no final confirmation before real TEST")).toBeNull();
      expect(e4ReadEvents(fixture)).toEqual(restoredEvents);
      const { executeOperation } = await import("../src/api/operations.js");
      expect(await executeOperation(project.cwd, "version.status", { version: e3VERSION })).toMatchObject({
        version: e3VERSION, phase: "merged", graph_schema: "ait-specgraph/1",
      });
      e4Data(await executeRevert({ project, target: { kind: "discard", version: restoredRound }, confirm: true }),
        "discard the inherited working version before opening the independent conversion");
      expect(e3ReadMergedBinding(root, e3VERSION)).toEqual(firstBinding);
      for (const [target, bytes] of originalArtifacts) expect(fs.readFileSync(path.join(project.cwd, target))).toEqual(bytes);

      {
        const conversion = { kind: "version", id: "v2.1" } as const;
        const preflight = e4Data(await readMigrationPreflight({ project }), "the actual merged /1 source");
        expect(preflight).toMatchObject({ sourceProfile: "spec-evolution/1", sourceGraphSchema: "ait-specgraph/1",
          targetGraphSchema: "ait-specgraph/2", docsCommit: firstBinding.docsCommit, hostCommit: firstBinding.hostCommit });
        expect(e4Data(await openVersion({ project, version: conversion.id, migration: {
          protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint,
        } }), "open the explicit conversion")).toMatchObject({ basedOn: e3VERSION, phase: "empty",
          binding: { codeBase: firstBinding.hostCommit } });
        const conversionSnapshot = async () => e4Data(await readMutationSnapshot({ project, version: conversion }), "conversion snapshot");
        const opened = await conversionSnapshot();
        expect(opened.semantic).toMatchObject({ graphSchema: "ait-specgraph/2", documents: [], migration: {
          sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2",
        } });
        const conversionDirectory = path.join(root.root, "versions", conversion.id);
        expect(workingDocuments(conversionDirectory)).toEqual([]);
        const historicalFile = path.join(root.root, "versions", e3VERSION, e3PRD_FILE);
        const historicalBytes = fs.readFileSync(historicalFile);
        const originalDocument = opened.semantic.migration?.sourceDocuments.find(({ file }) => file === e3PRD_FILE);
        if (originalDocument === undefined) throw new Error("The migration must read the real parent PRD");
        expect(Buffer.from(originalDocument.content, "utf8")).toEqual(historicalBytes);
        expect(originalDocument.sha256).toBe(e3Sha256(historicalBytes));
        const originalChunks = opened.semantic.migration!.sourceChunks.filter(({ file }) => file === e3PRD_FILE);
        const byId = new Map(originalChunks.map((chunk) => [chunk.id, chunk]));
        const retained = e3PrdChanges();
        retained.decisions = originalDocument.chunks.map(({ id }, index) => e3Add(id, e3PRD_FILE, byId.get(id)!.content,
          originalDocument.chunks[index - 1]?.id ?? null, "确认迁移保留原路径和原正文"));
        retained.migration = { protocol: "spec-migration/1", chunks: originalDocument.chunks.map(({ id, sha256 }) => ({
          source_id: id, before_hash: sha256, action: "replace", target_ids: [id], reason: "由同路径的原设计承接",
        })), artifacts: [], auxiliary_files: [] };
        const prdScope = { kind: "prd", file: e3PRD_FILE } as const;
        await e4ReviewApply(project, "prd", prdScope, retained);
        const reused = await conversionSnapshot();
        expect(reused.semantic.documents.find(({ file }) => file === e3PRD_FILE))
          .toMatchObject({ content: originalDocument.content, sha256: originalDocument.sha256, chunks: originalDocument.chunks });
        expect(workingDocuments(conversionDirectory)).toEqual([]);
        const sources = e4Data(await listLayerSourcePaths({ project, version: conversion.id }), "conversion-owned sources");
        expect(sources.some((file) => file.endsWith("/" + e3PRD_FILE))).toBe(false);
        expect(fs.readFileSync(historicalFile)).toEqual(historicalBytes);

        const requirement = reused.semantic.chunks.find(({ id }) => id === e3PRD_REQ);
        const document = reused.semantic.documents.find(({ file }) => file === e3PRD_FILE);
        const range = document?.chunks.find(({ id }) => id === e3PRD_REQ);
        if (requirement === undefined || document === undefined || range === undefined) {
          throw new Error("Same-path migration must make the original requirement and its range readable");
        }
        const replacement = requirement.content.trimEnd() +
          "\n2. WHEN 显式迁移修改一段正文 THEN 系统 SHALL 仅保存本版实际变化的文件。\n";
        await e4ReviewApply(project, "prd", prdScope, { decisions: [{ id: requirement.id, action: "modify",
          before: { file: document.file, documentSha256: document.sha256, range },
          content: replacement, reason: "落实一个真实需求变化" }], graph: e3EmptyGraph() });
        const changed = await conversionSnapshot();
        expect(changed.history?.batches.at(-1)?.changes).toMatchObject({
          decisions: [{ id: requirement.id, action: "modify", content: replacement }], graph: e3EmptyGraph(),
        });
        const changedDocument = changed.semantic.documents.find(({ file }) => file === e3PRD_FILE);
        if (changedDocument === undefined) throw new Error("The edited PRD must be readable");
        expect(changedDocument.sha256).not.toBe(originalDocument.sha256);
        expect(changed.semantic.chunks.find(({ id }) => id === e3PRD_ROOT)?.content).toBe(byId.get(e3PRD_ROOT)?.content);
        expect(changed.semantic.migration?.sourceDocuments.find(({ file }) => file === e3PRD_FILE)).toEqual(originalDocument);
        expect(workingDocuments(conversionDirectory)).toEqual([e3PRD_FILE]);
        expect(fs.readFileSync(path.join(conversionDirectory, e3PRD_FILE))).toEqual(Buffer.from(changedDocument.content, "utf8"));
        expect(fs.readFileSync(historicalFile)).toEqual(historicalBytes);
        expect(await executeOperation(project.cwd, "version.status", { version: conversion.id })).toMatchObject({
          version: conversion.id, phase: "prd-creating", graph_schema: "ait-specgraph/2",
        });

        const migration = opened.semantic.migration!;
        const oldBinding = firstBaseline.semantic.artifacts.find(({ target }) => target === e4TEST_ARTIFACT);
        expect(oldBinding).toEqual({ owner: e3TEST_ROOT, tdd: e3TEST_FILE, target: e4TEST_ARTIFACT });
        const oldSource = migration.sourceChunks.find(({ id }) => id === e3TEST_ROOT)!.source;
        const oldDocument = migration.sourceDocuments.find(({ file }) => file === e3TEST_FILE)!;
        const oldBytes = originalArtifacts.get(e4TEST_ARTIFACT)!;
        const fsdScope = { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT } as const;
        const tddScope = { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP } as const;
        const moduleTarget = "tests/e4_engine.module.test.cjs";
        const unitTarget = "tests/e4_engine.unit.test.cjs";
        const dispositions = (layer: "fsd" | "tdd"): E3MigrationChange => ({
          protocol: "spec-migration/1",
          chunks: migration.sourceChunks.filter((chunk) => chunk.layer === layer).map(({ id, file, source }) => ({
            source_id: id, before_hash: source.sha256, action: "replace",
            target_ids: file === e3TEST_FILE ? [e3FSD_TEST, e3IMPL_TEST] : [id],
            reason: "承接原设计及测试职责，适用新图的直接文件属主。",
          })),
          artifacts: [], auxiliary_files: [],
        });
        const tdd = dispositions("tdd");
        tdd.artifacts = [
          { source_path: e4IMPL_ARTIFACT, before_sha256: e3Sha256(originalArtifacts.get(e4IMPL_ARTIFACT)!),
            action: "regenerate", target_owner_chunk: e3IMPL_ROOT, reason: "由普通 TDD 在原路径重新生成制品。" },
          { source_path: e4TEST_ARTIFACT, before_sha256: e3Sha256(oldBytes),
            action: "retire", target_owner_chunk: null, reason: "旧测试 TDD 的文件由两份独立 TEST 制品承接后退役。" },
        ];
        e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the converted PRD");
        await e4DirectTestDesign(project, conversion, e4IMPL_ARTIFACT, unitTarget,
          { moduleTarget, execution: e4GraphExecution, migration: { fsd: dispositions("fsd"), tdd } });
        e4Data(await reopenLayer({ project, layer: "fsd" }), "review the converted FSD after adding unit coverage");
        await e4ReviewApply(project, "fsd", fsdScope, { decisions: [], graph: e3EmptyGraph() });
        e4Data(await confirmLayer({ project, layer: "fsd", review: await e4FsdReview(fixture, conversion.id) }),
          "confirm the converted module coverage");
        await e4ReviewApply(project, "tdd", tddScope, { decisions: [], graph: e3EmptyGraph() });
        e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the direct TEST designs and the old artifact retirement");
        const planFile = (version: string) => path.join(project.metaRoot, "acceptance", version, "plan.local.json");
        const configured = await e4ObserveTestSelection(project, new Map(), () => executeOperation(project.cwd, "acceptance.set", {
          runner: e4GraphRunner(),
        }));
        expect(configured).toMatchObject({ layered: { evidence: [], complete: false } });
        expect(fs.existsSync(planFile(conversion.id))).toBe(false);

        for (const { owner, content } of [
          { owner: e3IMPL_ROOT, content: e4Implementation + "// converted /2 implementation\n" },
          { owner: e3IMPL_TEST, content: e4UnitTestProgram },
          { owner: e3FSD_TEST, content: e4ModuleTestProgram },
        ]) {
          const generated = e4Data(await prepareGeneration({ project, version: conversion.id, owner }), "prepare converted artifact " + owner);
          if (generated.mode !== "prepare") throw new Error("Expected a live write delivery for " + owner);
          await e4WriteReceipt(project, generated.delivery, content);
        }
        const retiredFile = path.join(project.cwd, e4TEST_ARTIFACT);
        const retiredMode = fs.statSync(retiredFile).mode & 0o777;
        const retirement = e4Data(await prepareGeneration({ project, tdd: e3TEST_FILE, artifactAction: "delete" }), "prepare the actual old TEST file for deletion");
        if (retirement.mode !== "prepare") throw new Error("Expected a live delete delivery for the old TDD");
        expect(retirement.delivery.record).toMatchObject({ tdd: e3TEST_FILE, target: e4TEST_ARTIFACT,
          version: conversion, artifactAction: "delete", beforeArtifactSha256: e3Sha256(oldBytes) });
        const originals = e4Data(await readVersionArtifacts({ project, version: conversion.id }), "record the exact retired original");
        expect(fs.readFileSync(retiredFile)).toEqual(oldBytes);
        fs.rmSync(retiredFile);
        expect(fs.existsSync(retiredFile)).toBe(false);
        await e4ExpectArtifactOriginal(project, originals, { target: e4TEST_ARTIFACT, owner: e3TEST_ROOT, tdd: e3TEST_FILE,
          bytes: oldBytes, mode: retiredMode, commit: firstBinding.hostCommit });
        const conversionRequest = { project, version: conversion.id, accepted: true as const };
        const earlier = e4ReadEvents(fixture);
        const refused = await e4ObserveTestSelection(project, new Map(), () => confirmVersion(conversionRequest));
        expect(refused).toMatchObject({ ok: false, code: "MIGRATION_INCOMPLETE", details: { effect: "none" } });
        expect(e4ReadEvents(fixture)).toEqual(earlier);
        expect(e4Data(await readFinalConfirmation({ project, version: conversion.id }), "retirement without receipt leaves no final confirmation")).toBeNull();

        const deleted = e4Data(await completeGeneration({ project, generationToken: retirement.delivery.token,
          changedFiles: [e4TEST_ARTIFACT], artifactAction: "delete" }), "record the real absent delete receipt");
        if (deleted.mode !== "result") throw new Error("Expected the actual retirement receipt");
        expect(deleted.receipt).toMatchObject({ deliveryId: retirement.delivery.record.id, tdd: e3TEST_FILE, target: e4TEST_ARTIFACT,
          version: conversion, artifactAction: "delete", artifactState: "absent", beforeArtifactSha256: e3Sha256(oldBytes), active: true });
        const indexed = e4Data(await readMutationSnapshot({ project, version: conversion, selection: { files: [], chunks: [] } }),
          "read explicit retirement metadata without specification bodies").view;
        expect(indexed.business.retiring).toEqual([]);
        expect(indexed.business.retirementBindings).toEqual(expect.arrayContaining([expect.objectContaining({
          obligations: expect.arrayContaining([expect.objectContaining({ owner: e3TEST_ROOT, target: e4TEST_ARTIFACT })]),
          obligationSources: expect.arrayContaining([oldSource]),
          documents: expect.arrayContaining([{ file: e3TEST_FILE, version: oldSource.version, sha256: oldDocument.sha256 }]),
        })]));
        const runs = ["unit_generation_impl", "module_generation", "quality_generation_test"];
        const commands = new Map(runs.map(id => [id, id]));
        const convertedConfirmation = e4Data(await e4ObserveTestSelection(project, commands, () => confirmVersion(conversionRequest),
          "unit_generation_impl", undefined, 1), "confirm conversion with actual TEST runs and a real delete receipt");
        expect(convertedConfirmation.acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0 });
        const converted = e4Data(await readFinalConfirmation({ project, version: conversion.id }), "saved indexed retirement confirmation");
        const conversionPlan = converted?.request.source.acceptancePlan;
        if (converted === null || conversionPlan === undefined) throw new Error("Missing effective converted confirmation or its graph plan");
        e4ExpectProcesses(fixture, earlier, conversionPlan, runs);
        expect(converted.request.artifactPaths).toEqual([e4IMPL_ARTIFACT, e4TEST_ARTIFACT, moduleTarget, unitTarget].sort());
        expect(fs.existsSync(retiredFile)).toBe(false);

        const convertedEvents = e4ReadEvents(fixture);
        const convertedMerge = e4Data(await mergeVersion({ ...conversionRequest, confirmationToken: convertedConfirmation.confirmationToken }),
          "promote the confirmed direct TEST graph");
        expect(e4ReadEvents(fixture)).toEqual(convertedEvents);
        expect(convertedMerge.binding.hostCommit).toBe(convertedConfirmation.binding.hostCommit);
        const directBaseline = e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "converted /2 baseline");
        expect(directBaseline.semantic).toMatchObject({ graphSchema: "ait-specgraph/2", retiring: [] });
        expect(e3ReadMergedBinding(root, conversion.id)).toEqual(convertedMerge.binding);
        expect(git(root.root, ["rev-parse", "HEAD"])).toBe(convertedMerge.binding.docsCommit);
        expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(convertedMerge.binding.hostCommit);

        const successor = "v2.2";
        expect(e4Data(await openVersion({ project, version: successor }), "normal zero-difference /2 successor")).toMatchObject({
          basedOn: conversion.id, phase: "empty", binding: { codeBase: convertedMerge.binding.hostCommit },
        });
        await e4ExpectFreshBaselineRound(project, successor, directBaseline);
        for (const layer of ["prd", "fsd", "tdd"] as const) await e4ReviewUnchangedLayer(fixture, successor, layer);
        const successorScope = { project, version: successor };
        e4Data(await reopenLayer({ project, layer: "tdd" }), "reopen the successor's confirmed retained TDD");
        const retainedState = e4Data(await readLayerWorkingState(successorScope), "previously accepted retention")?.state;
        if (retainedState === undefined) throw new Error("Expected the inherited TDD acceptance in the working lifecycle");
        expect(retainedState.acceptedFiles.find(({ file }) => file === e3IMPL_FILE)).toMatchObject({
          batchId: null, retainedEpoch: retainedState.epochs.tdd - 1,
        });
        const retainedDesign = await snapshot({ kind: "version", id: successor });
        const retainedProposal = e4Data(await prepareVersionProgress({ ...successorScope, before: retainedDesign,
          working: retainedDesign, layer: "tdd", expectedPhase: "tdd-creating", nextPhase: "tdd-confirm", commit: "pending" }),
        "propose reconfirmation of the already accepted TDD");
        const lifecycleWrite = retainedProposal.writes.changes.find(({ path }) =>
          path === "project-docs/.meta/spec-lifecycle/" + successor + ".json");
        if (lifecycleWrite?.action !== "write") throw new Error("Expected the proposed lifecycle write");
        const written = JSON.parse(Buffer.from(lifecycleWrite.bytes).toString("utf8")) as { acceptedFiles: unknown };
        expect(retainedProposal.confirmedRetentions).toEqual([e3IMPL_FILE]);
        expect(written.acceptedFiles).toEqual(retainedState.acceptedFiles.map(entry => entry.file === e3IMPL_FILE
          ? { ...entry, retainedEpoch: retainedState.epochs.tdd } : entry));
        e4Data(await confirmLayer({ project, layer: "tdd" }), "apply the retained TDD reconfirmation");
        expect(e4Data(await readLayerWorkingState(successorScope), "persisted retained TDD reconfirmation")?.state.acceptedFiles)
          .toEqual(written.acceptedFiles);
        expect(fs.existsSync(planFile(successor))).toBe(false);
        const earlierVersions = [e3VERSION, conversion.id];
        const formerRecords = (await Promise.all(earlierVersions.map(async version =>
          e4Data(await listRecordPaths({ project, version, kind: "acceptance" }), "earlier accepted TEST paths"))))
          .flat().filter(file => file.includes("/records/"));
        expect(formerRecords.length).toBeGreaterThan(0);
        const successorConfirmation = await e4ObserveTestSelection(project, commands, () =>
          executeOperation(project.cwd, "version.confirm", { version: successor }), "unit_generation_impl", {
          required: [], excluded: formerRecords,
        }, 1);
        const successorPlan = e4Data(await E4Acceptance.readAcceptanceConfiguration({ project }), "new /2 successor plan").plan;
        const successorRecord = e4Data(await readFinalConfirmation(successorScope), "effective successor confirmation");
        if (successorPlan === null || successorRecord === null) throw new Error("Missing /2 successor plan or confirmation");
        e4ExpectFullPass(successorPlan, successorRecord.result.acceptance, convertedConfirmation.acceptance.evidence);
        e4ExpectProcesses(fixture, convertedEvents, successorPlan);
        expect(successorConfirmation).toMatchObject({ version: successor, code_result: convertedMerge.binding.hostCommit,
          acceptance: { ran: true, passed: true, exitCode: 0, layered: { complete: true, uncovered_runs: [] } } });
        const successorRound = e4Data(await readAcceptanceRound({ ...successorScope, purpose: "version.confirm" }), "successor round");
        const successorBinding = e4RoundBinding(successorPlan, successorRound.records);
        expect(successorRecord.request.source.acceptancePlan?.fingerprint).toBe(successorPlan.fingerprint);
        e4ExpectDirectExecutions(successorPlan, successorRound.records, successorBinding, successorRecord.result.acceptance.evidence,
          e4RoundPreparation(successorRound.records, successorBinding));
        expect(successorRecord.request.artifactPaths).toEqual([e4IMPL_ARTIFACT, moduleTarget, unitTarget].sort());
        const successorEvents = e4ReadEvents(fixture);
        const successorMerge = await executeOperation(project.cwd, "version.merge", { version: successor });
        expect(successorMerge).toMatchObject({ version: successor, merged_chunks: [] });
        expect(e4ReadEvents(fixture)).toEqual(successorEvents);
        expect(e3ReadMergedBinding(root, successor).hostCommit).toBe(convertedMerge.binding.hostCommit);
        expect(fs.existsSync(planFile(successor))).toBe(false);
      }
    });
  });
});
