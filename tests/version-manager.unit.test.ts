// [TDD]-version_manager:TEST — 版本生命周期、有效来源与最终确认。
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { AsyncResource } from "node:async_hooks";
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
  ChangeRecordSchema,
  SpecsChangeHistorySchema,
  VersionMetaSchema,
  type ArtifactOriginals,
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
  readVersionChangeSource,
  readVersionHeader,
  readVersionHistory,
  readVersionSnapshot,
  confirmVersion,
  readFinalConfirmation,
  finalConfirmationToken,
  readMergedGenerationEvidence,
  saveFinalConfirmation,
  readLayerOrigin as readLayerLifecycleState,
  readLayerConfirmations,
  readLayerChangeIdentity,
  readLayerLifecycleState as readHistoricalLayerLifecycleState,
  readLayerWorkingState,
  readLayerRound,
  withLayerSourceReads,
  planLayerWorkingState,
  readLayerSemanticObservation,
  prepareLayerSource,
  readLayerSource,
  listLayerSourcePaths,
  prepareVersionProgress,
  prepareFinalConfirmation,
  effectiveVersionBatches,
  versionMetadataLayout,
  type FinalConfirmationRecord,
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

interface E4LayerChangeSide {
  rows: { documents?: Record<Protocol.SpecFile, unknown> };
}

function e4ReadLayerChange(project: Protocol.ProjectContext, batchId: string) {
  const file = "project-docs/.meta/changes/" + batchId + ".yaml";
  const absolute = path.join(project.cwd, file);
  const bytes = fs.readFileSync(absolute);
  const record = ChangeRecordSchema.parse(e4Data(decodeRecord({ format: "yaml", bytes }), "read change " + batchId).value);
  if (record.base_content === null || record.new_content === null) {
    throw new Error("Expected both sides of the accepted change " + batchId);
  }
  return { file, absolute, bytes, record, before: JSON.parse(record.base_content) as E4LayerChangeSide,
    after: JSON.parse(record.new_content) as E4LayerChangeSide };
}

function e4PreviousDocument(file: Protocol.SpecFile, content: string, source: ReturnType<typeof e4ReadLayerChange>) {
  return { file, previous: { batchId: source.record.id, recordSha256: e3Sha256(source.bytes), documentSha256: e3Sha256(content) } };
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

interface E4SiblingBoundary {
  name: string;
  root: string;
  file: string;
  parent: string;
  responsibilities: string[];
  test: string;
  testRoot: string;
  testFile: string;
  testArtifact: string;
  implementation: { root: string; file: string; unit: string; target: string; api: string; value: number } | null;
}

const e4SiblingPrdRoot = "[PRD]-e4_sibling";

const e4SiblingPrdFile = "prd/" + e4SiblingPrdRoot + ".md";

function e4SiblingBoundaries(): E4SiblingBoundary[] {
  const root = "[FSD]-e4_sibling";
  const branches = ["alpha", "beta"].map((name, index): E4SiblingBoundary => {
    const child = root + "-" + name;
    const implementation = "[TDD]-e4_sibling_" + name + "_impl";
    const testRoot = "[TDD]-e4_sibling_" + name + "_test";
    return { name, root: child, file: "fsd/" + child + ".md", parent: root + ":" + name,
      responsibilities: [child + ":engine"], test: child + ":TEST",
      testRoot, testFile: "tdd/" + testRoot + ".md", testArtifact: "tests/e4_sibling_" + name + ".test.cjs",
      implementation: { root: implementation, file: "tdd/" + implementation + ".md", unit: implementation + ":TEST",
        target: "src/e4_sibling_" + name + ".cjs", api: name, value: index === 0 ? 42 : 84 } };
  });
  const testRoot = "[TDD]-e4_sibling_root_test";
  return [{ name: "root", root, file: "fsd/" + root + ".md", parent: e4SiblingPrdRoot,
    responsibilities: branches.map((entry) => entry.parent), test: root + ":TEST",
    testRoot, testFile: "tdd/" + testRoot + ".md", testArtifact: "tests/e4_sibling_root.test.cjs",
    implementation: null }, ...branches];
}

function e4SiblingPrdBirth(): Specs.ChangeSet {
  const graph = e3EmptyGraph();
  const ids = [e4SiblingPrdRoot, e4SiblingPrdRoot + ":alpha", e4SiblingPrdRoot + ":beta"];
  for (const [index, id] of ids.entries()) graph.nodes.set.push(e3Node(id, e4SiblingPrdFile, "prd",
    index === 0 ? null : e4SiblingPrdRoot, index === 0 ? "root" : "responsibility"));
  return { graph, decisions: ids.map((id, index) => e3Add(id, e4SiblingPrdFile,
    index === 0
      ? "<!-- @id:" + id + " -->\n## Single-root sibling product\nKeep independent alpha and beta module contracts under one product root.\n"
      : "<!-- @id:" + id + " -->\n## " + (index === 1 ? "Alpha" : "Beta") + " requirement\n" +
        "**用户故事:** 作为维护者，我希望本模块独立校验字符串输入和数值运算，以便局部变更不误伤另一个模块。\n" +
        "#### 验收标准\n1. WHEN 本模块收到合法输入 THEN 系统 SHALL 返回 ok 并保留独立失败和恢复边界。\n",
    ids[index - 1] ?? null, "Create one PRD root and its two real module requirements")) };
}

function e4SiblingFsdBirth(boundary: E4SiblingBoundary, boundaries: E4SiblingBoundary[]): Specs.ChangeSet {
  const graph = e3EmptyGraph();
  graph.nodes.set.push(e3Node(boundary.root, boundary.file, "fsd", null, "root"),
    ...boundary.responsibilities.map((id) => e3Node(id, boundary.file, "fsd", boundary.root, "responsibility")),
    e3Node(boundary.test, boundary.file, "fsd", boundary.root, "test"));
  if (boundary.implementation === null) {
    graph.add.push({ src: e4SiblingPrdRoot, dst: boundary.root, rel: "derives" });
    for (const child of boundaries.filter((entry) => entry.implementation !== null)) graph.add.push({
      src: e4SiblingPrdRoot + ":" + child.name, dst: child.parent, rel: "derives",
    });
  } else graph.add.push({ src: boundary.parent, dst: boundary.root, rel: "decomposes" });
  const ids = [boundary.root, ...boundary.responsibilities, boundary.test];
  return { graph, decisions: ids.map((id, index) => e3Add(id, boundary.file,
    e3FsdChunk(id, boundary.name + (id === boundary.test ? " independent TEST" : " module contract"),
      id === boundary.test ? "verifySibling" + boundary.name
        : id === boundary.root ? "siblingBoundary" + boundary.name
        : boundary.implementation?.api ?? "sibling" + (index === 1 ? "Alpha" : "Beta"),
      id === boundary.test), ids[index - 1] ?? null, "Create a real single-root module boundary")) };
}

function e4SiblingFsdScope(boundary: E4SiblingBoundary): Parameters<typeof reviewLayer>[0]["scope"] {
  return boundary.implementation === null
    ? { kind: "fsd", file: boundary.file, parent: boundary.parent }
    : { kind: "decompose", file: boundary.file, parent: boundary.parent, childRoot: boundary.root };
}

async function e4FsdReview(fixture: E4Fixture, version: string): Promise<InterfaceReviewSubmission> {
  const snapshot = e4Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: version } }), "single-root actual FSD review source");
  const reviews = e4Data(await readInterfaceReviewRecords({ project: fixture.project, version }), "single-root actual D19 records");
  const context = e4Data(buildInterfaceReviewContext({ snapshot: snapshot.semantic, existing: reviews.records }),
    "single-root actual D19 context");
  return e3ReviewSubmission(context);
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
  it("binds two PRD confirmations to individual FSD targets and releases a consumer only after its provider is accepted", { timeout: 180_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base, false);
      const { project, root } = fixture;
      const version = { kind: "version", id: e3VERSION } as const;
      const boundaries = e4SiblingBoundaries();
      const module = boundaries[0]!, alpha = boundaries[1]!, beta = boundaries[2]!;
      const consumer = alpha.parent, provider = beta.parent;
      const consumerSource = e4SiblingPrdRoot + ":alpha", providerSource = e4SiblingPrdRoot + ":beta";
      const scopes = { prd: { kind: "prd", file: e4SiblingPrdFile } as const, fsd: e4SiblingFsdScope(module) };
      const snapshot = async () => e4Data(await readMutationSnapshot({ project, version }), "actual specification and history");
      const readTargets = async () => (e4Data(await readLayerLifecycleView({ project, version: version.id }),
        "current target-level pending state").targetStates ?? []).filter(({ file }) => file === module.file);
      const review = async () => e4Data(await reviewLayer({ project, layer: "fsd", scope: scopes.fsd, request: e3REQUEST }),
        "same-file discussion with independently selected targets");
      const apply = (contextToken: string, decisions: Specs.Decision[]) => applyLayerDecision({ project, layer: "fsd",
        request: e3REQUEST, contextToken, changes: { decisions, graph: e3EmptyGraph() } });
      const modify = (observed: Specs.MutationSnapshot, id: string, note: string): Extract<Specs.Decision, { action: "modify" }> => {
        const chunk = observed.semantic.chunks.find((entry) => entry.id === id)!;
        const document = observed.semantic.documents.find(({ file }) => file === chunk.file)!;
        return { id, action: "modify", before: { file: document.file, documentSha256: document.sha256,
          range: document.chunks.find((range) => range.id === id)! }, content: chunk.content + "\n" + note + "\n", reason: note };
      };
      await e4ReviewApply(project, "prd", scopes.prd, e4SiblingPrdBirth());
      e4Data(await confirmLayer({ project, layer: "prd" }), "establish the original requirements");
      const design = e4SiblingFsdBirth(module, boundaries);
      design.graph.add.push({ src: consumer, dst: provider, rel: "depends_on" });
      design.graph.interfaceExports.set.push({ boundary: provider, symbol: "siblingBeta", definition: provider, implementation: provider });
      design.graph.dependencyUses.set.push({ consumer, provider, symbols: ["siblingBeta"], boundaryConsumer: consumer, boundaryProvider: provider });
      await e4ReviewApply(project, "fsd", scopes.fsd, design);
      const original = await snapshot();
      const originalPrd = original.history!.batches.find(({ validation, changes }) => validation.stage === "prd" &&
        changes.decisions.some(({ id, action }) => id === e4SiblingPrdRoot && action === "add"))!;
      expect(originalPrd.changes.decisions.map(({ id, action }) => [id, action])).toEqual([
        [e4SiblingPrdRoot, "add"], [consumerSource, "add"], [providerSource, "add"],
      ]);
      const body = (state: Specs.MutationSnapshot, id: string) => state.semantic.chunks.find((entry) => entry.id === id)!.content;
      const confirmPrdChanges = async (notes: [string, string], draft: string) => {
        expect(e4Data(await reopenLayer({ project, layer: "prd" }), "reopen the actual upper layer").phase).toBe("prd-creating");
        const first = await snapshot();
        await e4ReviewApply(project, "prd", scopes.prd, { graph: e3EmptyGraph(),
          decisions: [modify(first, consumerSource, draft), modify(first, providerSource, notes[1])] });
        const draftState = await snapshot();
        await e4ReviewApply(project, "prd", scopes.prd, { graph: e3EmptyGraph(), decisions: [{
          ...modify(draftState, consumerSource, notes[0]),
          content: body(first, consumerSource) + "\n" + notes[0] + "\n",
        }] });
        const accepted = await snapshot();
        const previousIds = new Set(first.history!.batches.map(({ id }) => id));
        const drafts = accepted.history!.batches.filter(({ id }) => !previousIds.has(id));
        expect(drafts.map(({ validation, changes }) => [validation.stage, changes.decisions.map(({ id }) => id)]))
          .toEqual([["prd", [consumerSource, providerSource]], ["prd", [consumerSource]]]);
        expect(body(accepted, e4SiblingPrdRoot)).toBe(body(original, e4SiblingPrdRoot));
        const batches = drafts.map(({ id }) => id);
        // The initial birth still owns the unchanged PRD root. A reopened confirmation restores that batch
        // along with the new drafts, while its historical delta contains only the actual new changes.
        expect(e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the original root and both actual drafts").confirmedBatchIds)
          .toEqual([originalPrd.id, ...batches]);
        const observed = e4Data(await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }), "read graph and revision only");
        const graph = e4Data(await readLayerConfirmations({ project, version: version.id, layer: "prd", projection: "graph" }, observed),
          "read published confirmation graph").at(-1)!;
        expect(graph).toMatchObject({ batchIds: batches, beforeRevision: expect.any(String), afterRevision: accepted.semantic.revision,
          changedChunks: [consumerSource, providerSource] });
        expect(graph.before.chunks.find(({ id }) => id === consumerSource)).not.toHaveProperty("content");
        const [source] = e4Data(await readLayerConfirmations({ project, version: version.id, layer: "prd",
          sources: [{ confirmationId: graph.id, sourceIds: [consumerSource] }] }, observed), "read selected exact source text");
        expect(source!.before.chunks.map(({ id, content }) => [id, content])).toEqual([[consumerSource, body(first, consumerSource)]]);
        expect(source!.after.chunks.map(({ id, content }) => [id, content])).toEqual([[consumerSource, body(accepted, consumerSource)]]);
        expect(source!.after.chunks[0]!.content).toContain(notes[0]);
        expect(source!.after.chunks[0]!.content).not.toContain(draft);
        return { graph, source };
      };
      const first = await confirmPrdChanges(["Alpha A1 remains independently verified.", "Beta B1 supplies the shared contract."], "unconfirmed alpha draft");
      const blocked = await review();
      const expectedTargets = [expect.objectContaining({ id: consumer, state: "blocked", blocked_by: [provider],
        sources: expect.arrayContaining([expect.objectContaining({ source_id: consumerSource, confirmation_id: first.graph.id })]) }),
      expect.objectContaining({ id: provider, state: "ready", blocked_by: [],
        sources: expect.arrayContaining([expect.objectContaining({ source_id: providerSource, confirmation_id: first.graph.id })]) })];
      expect(blocked.input.targetStates).toEqual(expect.arrayContaining(expectedTargets));
      expect(await readTargets()).toEqual(blocked.input.targetStates);
      expect(blocked.input.requiredDecisions).toEqual([provider]);
      const before = await snapshot();
      const beforeRejected = managedSnapshot(root);
      const consumerDecision = modify(before, consumer, "Alpha handles the accepted provider contract.");
      const providerDecision = modify(before, provider, "Beta records how it handles the shared contract.");
      providerDecision.content = body(before, provider).replace("\n### 对外接口\n", "\n" + providerDecision.reason + "\n### 对外接口\n");
      for (const decisions of [[consumerDecision], [providerDecision, consumerDecision], [consumerDecision, providerDecision]]) {
        const refused = e4Failure(await apply(blocked.contextToken, decisions), "IMPACT_UNRESOLVED");
        expect(refused.error).toContain(provider);
        expect(refused.details?.effect).toBe("none");
        expectManagedUnchanged(root, beforeRejected);
      }
      e4Data(await apply(blocked.contextToken, [providerDecision]), "accept only the provider decision");
      const beforeStale = managedSnapshot(root);
      expect(await apply(blocked.contextToken, [])).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE" });
      expectManagedUnchanged(root, beforeStale);
      const ready = await review();
      expect(ready.input.requiredDecisions).toEqual([consumer]);
      expect(ready.input.targetStates?.map(({ id, state }) => [id, state])).toEqual([[consumer, "ready"]]);
      const accepted = e4Data(await readLayerWorkingState({ project, version: version.id }), "source pairs after provider acceptance")!;
      const file = accepted.state.acceptedFiles.find((entry) => entry.file === module.file)!;
      expect(file.confirmationSources?.filter(({ confirmationId }) => confirmationId === first.graph.id)).toEqual([
        { confirmationId: first.graph.id, source: providerSource, target: provider },
      ]);
      const beforeEmpty = await snapshot();
      expect(body(beforeEmpty, provider)).toContain(providerDecision.reason);
      expect(beforeEmpty.semantic.interfaceExports.filter(({ boundary }) => boundary === provider))
        .toEqual(before.semantic.interfaceExports.filter(({ boundary }) => boundary === provider));
      e4Data(await apply(ready.contextToken, []), "accept the now-ready consumer without a body change");
      const emptyApplied = await snapshot();
      expect(emptyApplied.history).toEqual(beforeEmpty.history);
      expect(emptyApplied.semantic).toEqual(beforeEmpty.semantic);
      const acceptedConsumer = e4Data(await readLayerWorkingState({ project, version: version.id }), "source pairs after empty consumer acceptance")!;
      expect(acceptedConsumer.state.acceptedFiles.find((entry) => entry.file === module.file)?.confirmationSources).toEqual(expect.arrayContaining([
        { confirmationId: first.graph.id, source: consumerSource, target: consumer },
        { confirmationId: first.graph.id, source: providerSource, target: provider },
      ]));
      expect(await readTargets()).toEqual([]);

      const second = await confirmPrdChanges(["Alpha A2 changes its own requirement again.", "Beta B2 rechecks the shared contract."], "second unconfirmed alpha draft");
      expect(second.graph.id).not.toBe(first.graph.id);
      expect(second.source!.before.chunks).toEqual(first.source!.after.chunks);
      const observed = e4Data(await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }), "current index for historical confirmation lookup");
      expect(e4Data(await readLayerConfirmations({ project, version: version.id, layer: "prd",
        sources: [{ confirmationId: first.graph.id, sourceIds: [consumerSource] }] }, observed), "first confirmation stays independently readable"))
        .toEqual([first.source]);
      const secondDiscussion = await review();
      expect(secondDiscussion.input.requiredDecisions).toEqual([provider]);
      const beforeSecondEmpty = await snapshot();
      e4Data(await apply(secondDiscussion.contextToken, []), "accept the second provider with an empty difference");
      const secondEmptyApplied = await snapshot();
      expect(secondEmptyApplied.history).toEqual(beforeSecondEmpty.history);
      expect(secondEmptyApplied.semantic).toEqual(beforeSecondEmpty.semantic);
      const secondConsumer = await review();
      expect(secondConsumer.input.requiredDecisions).toEqual([consumer]);
      expect(secondConsumer.input.targetStates?.find(({ id }) => id === consumer)?.sources).toEqual(expect.arrayContaining([
        expect.objectContaining({ source_id: consumerSource, confirmation_id: second.graph.id }),
      ]));
      e4Data(await apply(secondConsumer.contextToken, []), "accept the second consumer from its own new source");
      expect(await readTargets()).toEqual([]);
      expect(body(original, consumer)).toBe(body(secondEmptyApplied, consumer));
    });
  });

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

  it("reconfirms ordinary /2 batches against the clauses they consume and the real parent responsibilities", { timeout: 240_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const { context: project } = e4Data(await initializeProject({ cwd: base, name: "contract_source_reconfirmation",
        entrypoint: versioningEntrypoint() }), "initialize an ordinary contract project");
      const root = { cwd: base, root: path.dirname(project.docsRoot), docs: project.docsRoot, meta: project.metaRoot };
      const version = { kind: "version", id: e3VERSION } as const;
      const selection = { project, version: version.id };
      const boundaries = e4SiblingBoundaries();
      const [module, alpha, beta] = boundaries;
      if (module === undefined || alpha?.implementation == null || beta?.implementation == null) throw new Error("Missing sibling designs");
      const alphaImpl = alpha.implementation;
      const betaImpl = { ...beta.implementation, target: "src/e4_sibling_beta.ts" };
      const qualifiedKey = "e4_sibling_beta.Key";
      const provider = beta.parent, consumer = alpha.parent;
      const definition = beta.responsibilities[0], alphaResponsibility = alpha.responsibilities[0];
      if (definition === undefined || alphaResponsibility === undefined) throw new Error("Missing leaf responsibilities");
      const prdScope = { kind: "prd", file: e4SiblingPrdFile } as const;
      const fsdScope = e4SiblingFsdScope(module), alphaScope = e4SiblingFsdScope(alpha), betaScope = e4SiblingFsdScope(beta);
      const alphaTdd = { kind: "tdd", file: alphaImpl.file, parent: alphaResponsibility } as const;
      const betaTdd = { kind: "tdd", file: betaImpl.file, parent: definition } as const;
      const snapshot = async () => e4Data(await readMutationSnapshot({ project, version }), "current ordinary /2 design");
      const readAccepted = async (file: string) => {
        const capture = e4Data(await readLayerWorkingState(selection), "read actual accepted design");
        const entry = capture?.state.acceptedFiles.find((accepted) => accepted.file === file);
        if (entry === undefined) throw new Error("No accepted design for " + file);
        return entry;
      };
      const currentChunk = (view: Specs.MutationSnapshot, id: string) => {
        const chunk = view.semantic.chunks.find((entry) => entry.id === id);
        if (chunk === undefined) throw new Error("Missing actual chunk " + id);
        return chunk;
      };
      const replace = (view: Specs.MutationSnapshot, id: string, oldText: string, newText: string): Specs.Decision => {
        const chunk = currentChunk(view, id);
        const document = view.semantic.documents.find(({ file }) => file === chunk.file);
        const range = document?.chunks.find((entry) => entry.id === id);
        if (document === undefined || range === undefined || !chunk.content.includes(oldText)) {
          throw new Error("Missing indexed contract source " + id + " for " + oldText);
        }
        return { id, action: "modify", reason: "Revise an identified contract source",
          before: { file: document.file, documentSha256: document.sha256, range }, content: chunk.content.replace(oldText, newText) };
      };
      const accept = (layer: Protocol.Layer, scope: Parameters<typeof reviewLayer>[0]["scope"]) =>
        e4ReviewApply(project, layer, scope, { decisions: [], graph: e3EmptyGraph() });
      const confirmFsd = async () => {
        const { semantic } = await snapshot();
        const { records } = e4Data(await readInterfaceReviewRecords(selection), "actual interface review records");
        const context = e4Data(buildInterfaceReviewContext({ snapshot: semantic, existing: records }), "review actual contracts");
        const sources = [...context.sources].sort((left, right) =>
          Number(right.content.includes("export function")) - Number(left.content.includes("export function")));
        const review = e3ReviewSubmission({ ...context, sources });
        for (const item of review.items) {
          if (item.targetChunk !== definition) continue;
          for (const scenario of item.scenarios) if (scenario.api === "loadBeta" && scenario.kind !== "invalid_input") {
            scenario.inputJson = JSON.stringify({ key: "sample" });
          }
        }
        return confirmLayer({ project, layer: "fsd", review });
      };
      const originalUse = { consumer, provider, symbols: ["loadBeta"], boundaryConsumer: consumer, boundaryProvider: provider };
      const use = { ...originalUse, provider: definition };
      const clause = (symbol: string, declaration: string) => [
        "#### `" + symbol + "`", "| 项目 | 规约 |", "| --- | --- |", "| 完整声明 | `" + declaration + "` |", "",
      ].join("\n");
      const shared = "Shared constraint: all requests use the project key.";
      const coverage = (member: E4SiblingBoundary): Specs.TestCoverage => ({ test: member.test, kind: "module",
        subjects: member.responsibilities, testTdds: [], childTests: [], unitTargets: [],
        requiredRuns: [{ id: "module_sibling_" + member.name, scenario: null }] });
      const addFsd = async (member: E4SiblingBoundary, childTests?: string[]) => {
        const design = e4SiblingFsdBirth(member, boundaries);
        design.graph.add = design.graph.add.filter(({ rel, dst }) => rel !== "derives" || dst === module.root);
        if (member === module) {
          const exported = design.decisions.find(({ id }) => id === provider);
          if (exported?.action !== "add") throw new Error("Missing real publication boundary");
          exported.content += "\n" + shared + "\nThe loadBeta and resetBeta operations use the published BetaRequest contract.\n";
          design.graph.add.push({ src: consumer, dst: provider, rel: "depends_on" });
          exported.content += "\n" + clause("Key", "export type Key = string;");
          design.graph.dependencyUses.set.push(originalUse);
        }
        const target = "tests/sibling_" + member.name + ".test.ts";
        const test = design.decisions.find(({ id }) => id === member.test);
        if (test?.action !== "add") throw new Error("Missing module TEST " + member.test);
        test.content = e3TddChunk(member.test, "Sibling module TEST", target, true) +
          "### 对外接口\nexport function verifySibling" + member.name + "(input: string): Promise<string>;\n";
        if (member === beta) {
          const body = design.decisions.find(({ id }) => id === definition);
          if (body?.action !== "add") throw new Error("Missing real declaration owner");
          body.content += "\n" + [
            clause("loadBeta", "export function loadBeta(input: BetaRequest): Promise<string>;"),
            clause("resetBeta", "export function resetBeta(input: string): Promise<string>;"),
            clause("BetaRequest", "export type BetaRequest = { key: " + qualifiedKey + " };"),
          ].join("\n");
        }
        design.graph.artifactBindings.set = [{ owner: member.test, target }];
        design.graph.testCoverage.set = [coverage(member), ...(childTests === undefined ? [] : [{ ...coverage(module), childTests }])];
        await e4ReviewApply(project, "fsd", e4SiblingFsdScope(member), design);
      };
      const addTdd = async (scope: typeof alphaTdd, impl: typeof alphaImpl, moduleTest: string) => {
        const moduleCoverage = (await snapshot()).semantic.testCoverage.find(({ test }) => test === moduleTest);
        if (moduleCoverage?.kind !== "module") throw new Error("Missing a real module TEST for " + impl.root);
        const graph = e3EmptyGraph(), testTarget = "tests/sibling_" + impl.api + ".unit.test.ts";
        graph.nodes.set = [e3Node(impl.root, impl.file, "tdd", null, "root"), e3Node(impl.unit, impl.file, "tdd", impl.root, "test")];
        graph.add = [{ src: scope.parent, dst: impl.root, rel: "details" }];
        graph.artifactBindings.set = [{ owner: impl.root, target: impl.target }, { owner: impl.unit, target: testTarget }];
        graph.testCoverage.set = [{ test: impl.unit, kind: "unit", subjects: [impl.root], testTdds: [], childTests: [],
          unitTargets: [], requiredRuns: [{ id: "unit_sibling_" + impl.api, scenario: null }] }, { ...moduleCoverage, unitTargets: [impl.unit] }];
        await e4ReviewApply(project, "tdd", scope, { decisions: [
          e3Add(impl.root, impl.file, e3TddChunk(impl.root, impl.api + " implementation", impl.target), null, "Detail the actual leaf"),
          e3Add(impl.unit, impl.file, e3TddChunk(impl.unit, impl.api + " unit TEST", testTarget, true), impl.root, "Cover the implementation"),
        ], graph });
      };

      e4Data(await openVersion(selection), "open without a migration");
      await e4ReviewApply(project, "prd", prdScope, e4SiblingPrdBirth());
      e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the shared PRD");
      await addFsd(module);
      await addFsd(beta, [beta.test]);
      await addFsd(alpha, [alpha.test, beta.test]);
      e4Data(await confirmFsd(), "confirm the initial module hierarchy");
      e4Data(await reopenLayer({ project, layer: "prd" }), "open the PRD for the cross-module contract");
      const request = await snapshot();
      const criterion = "1. WHEN 本模块收到合法输入 THEN 系统 SHALL 返回 ok 并保留独立失败和恢复边界。";
      await e4ReviewApply(project, "prd", prdScope, { graph: e3EmptyGraph(), decisions: [
        replace(request, e4SiblingPrdRoot + ":beta", criterion, criterion + "\n2. WHEN Alpha 调用 Beta THEN 系统 SHALL 校验项目键。"),
      ] });
      e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the cross-module requirement");
      const links = e3EmptyGraph();
      links.interfaceExports.set = ["loadBeta", "resetBeta", "BetaRequest"].map(symbol =>
        ({ boundary: provider, symbol, definition, implementation: definition }));
      links.interfaceExports.set.push({ boundary: provider, symbol: "Key", definition: provider, implementation: definition });
      await e4ReviewApply(project, "fsd", fsdScope, { graph: links, decisions: [replace(await snapshot(), provider, shared,
        "Shared constraint: validate every request against the project key.")] });
      const beforeReattachment = await snapshot();
      const reattachment = e3EmptyGraph();
      reattachment.dependencyUses.remove.push({ consumer, provider, symbol: "loadBeta" });
      reattachment.dependencyUses.set.push(use);
      await e4ReviewApply(project, "fsd", fsdScope, { decisions: [], graph: reattachment });
      const reattached = await snapshot();
      expect(reattached.semantic.documents).toEqual(beforeReattachment.semantic.documents);
      const reattachmentBatch = reattached.history?.batches.at(-1);
      expect(reattachmentBatch?.changes).toMatchObject({ decisions: [], graph: { dependencyUses: reattachment.dependencyUses } });
      if (reattachmentBatch === undefined) throw new Error("Missing the accepted graph reattachment");
      const graphChange = e4ReadLayerChange(project, reattachmentBatch.id);
      expect(graphChange.before.rows.documents).toBeUndefined();
      expect(graphChange.after.rows.documents).toBeUndefined();
      const providerBatch = beforeReattachment.history?.batches.at(-1);
      if (providerBatch === undefined) throw new Error("Missing the provider's accepted document change");
      let previousModuleChange = e4ReadLayerChange(project, providerBatch.id);
      // Finish accepting the ready parent sources against the updated graph before discussing either child.
      await accept("fsd", fsdScope);
      expect((await snapshot()).history).toEqual(reattached.history);
      await e4ReviewApply(project, "fsd", betaScope, { graph: e3EmptyGraph(), decisions: [
        replace(await snapshot(), definition, "负责真实生成生命周期边界。", "负责真实生成生命周期边界并校验项目键。"),
      ] });
      await accept("fsd", betaScope);
      await accept("fsd", alphaScope);
      const registered = e4Data(await confirmFsd(), "confirm the registered cross-module contract");
      expect(registered.confirmedBatchIds).toContain(reattachmentBatch?.id);
      const fsdGraphInput = { ...selection, layer: "fsd", projection: "graph" } as const;
      const readIndex = async () => e4Data(await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }),
        "read the current version index without spec bodies");
      const readFsdGraphs = async () => e4Data(await readLayerConfirmations(fsdGraphInput, await readIndex(), true),
        "read the real FSD confirmation graphs for TDD");
      const registration = (await readFsdGraphs()).at(-1);
      if (registration === undefined) throw new Error("The real cross-module FSD confirmation is missing");
      expect(registration.batchIds).toContain(reattachmentBatch?.id);
      expect(registration.before.dependencyUses).toContainEqual(originalUse);
      expect(registration.after.dependencyUses).toContainEqual(use);
      expect(registration.after.dependencyUses).not.toContainEqual(originalUse);
      await addTdd(betaTdd, betaImpl, beta.test);
      await addTdd(alphaTdd, alphaImpl, alpha.test);
      const confirmTdd = () => confirmLayer({ project, layer: "tdd" });
      await accept("tdd", betaTdd);
      await accept("tdd", alphaTdd);
      e4Data(await confirmTdd(), "confirm both actual TDD batches");
      const betaDetails = { src: definition, dst: betaImpl.root, rel: "details" } as const;
      const betaBinding = { owner: betaImpl.root, target: betaImpl.target };
      const afterTddBirth = await readIndex();
      expect(afterTddBirth.graph.edges).toContainEqual(betaDetails);
      expect(afterTddBirth.graph.artifacts).toContainEqual(betaBinding);
      const historicalRegistration = (await readFsdGraphs()).find(({ id }) => id === registration.id);
      if (historicalRegistration === undefined) throw new Error("The original FSD confirmation must remain readable");
      for (const side of [historicalRegistration.before, historicalRegistration.after]) {
        expect(side.edges).not.toContainEqual(betaDetails);
        expect(side.artifacts).not.toContainEqual(betaBinding);
      }
      e4Data(await reopenLayer({ project, layer: "fsd" }), "refresh module TEST acceptance after TDD coverage is attached");
      await accept("fsd", fsdScope);
      await accept("fsd", betaScope);
      await accept("fsd", alphaScope);
      e4Data(await confirmFsd(), "confirm the accepted module TEST coverage");
      await accept("tdd", betaTdd);
      await accept("tdd", alphaTdd);
      e4Data(await confirmTdd(), "confirm the ordinary graph and its current module TEST analysis");
      const originalFsd = await readAccepted(alpha.file), originalTdd = await readAccepted(alphaImpl.file);
      const originalSources = e4Data(await readLayerSource({ ...selection, source: originalTdd.source }), "read the accepted contract source");
      expect(originalSources).toMatchObject({ graphSchema: "ait-specgraph/2" });
      expect(originalSources.dependencyUses).toContainEqual(use);
      expect(originalSources.chunks.find(({ id }) => id === definition)?.file).toBe(beta.file);
      const originalTddBatch = (await snapshot()).history?.batches.find(({ changes }) =>
        changes.decisions.some(({ id, action }) => id === alphaImpl.root && action === "add"));
      if (originalTddBatch === undefined) throw new Error("Missing original implementation batch");

      for (const { name, scope, owner, from, to, affectsConsumer, changedContract } of [
        { name: "independent clause", scope: betaScope, owner: definition, affectsConsumer: false, changedContract: true,
          from: "resetBeta(input: string)", to: "resetBeta(input: string, retry?: boolean)" },
        { name: "consumed clause", scope: betaScope, owner: definition, affectsConsumer: true, changedContract: true,
          from: "loadBeta(input: BetaRequest)", to: "loadBeta(input: BetaRequest, strict?: boolean)" },
        { name: "required type", scope: betaScope, owner: definition, affectsConsumer: true, changedContract: true,
          from: "BetaRequest = { key: " + qualifiedKey + " }",
          to: "BetaRequest = { key: " + qualifiedKey + "; trace?: boolean }" },
        { name: "shared constraint", scope: fsdScope, owner: provider, affectsConsumer: true, changedContract: true,
          from: "Shared constraint: validate every request against the project key.", to: "Shared constraint: all requests use the current project key." },
        { name: "parent responsibility", scope: fsdScope, owner: consumer, affectsConsumer: true, changedContract: false,
          from: "负责真实生成生命周期边界。", to: "负责真实生成生命周期边界并保持本职责的独立失败结果。" },
      ]) {
        if (scope === fsdScope) {
          e4Data(await reopenLayer({ project, layer: "prd" }), "open the governing PRD for " + name);
          const current = await snapshot();
          const id = e4SiblingPrdRoot + (owner === provider ? ":beta" : ":alpha");
          const requirement = currentChunk(current, id).content.trimEnd();
          await e4ReviewApply(project, "prd", prdScope, { graph: e3EmptyGraph(), decisions: [
            replace(current, id, requirement, requirement + "\n3. WHEN 本模块处理请求 THEN 系统 SHALL 按当前约定返回结果。"),
          ] });
          e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the governing requirement for " + name);
        } else {
          e4Data(await reopenLayer({ project, layer: "fsd" }), "reopen for " + name);
        }
        const before = await snapshot();
        await e4ReviewApply(project, "fsd", scope, { decisions: [replace(before, owner, from, to)], graph: e3EmptyGraph() });
        const after = await snapshot();
        const batch = after.history?.batches.at(-1);
        if (batch === undefined) throw new Error("The accepted edit has no real history batch");
        expect(batch.changes.decisions.map(({ id }) => id), name).toEqual([owner]);
        if (scope === fsdScope) {
          const original = before.semantic.documents.find(({ file }) => file === module.file)!;
          const changed = e4ReadLayerChange(project, batch.id);
          expect(previousModuleChange.after.rows.documents?.[module.file], name)
            .toEqual({ file: module.file, content: original.content });
          expect(changed.before.rows.documents?.[module.file], name)
            .toEqual(e4PreviousDocument(module.file, original.content, previousModuleChange));
          previousModuleChange = changed;
        }
        const pending = e4Data(await readLayerLifecycleView(selection), "inspect exact FSD impact for " + name);
        const contractField = "contractImpact:" + batch.id + ":" + owner;
        expect(pending.pending.some(({ chunk, field }) => chunk === consumer && field === contractField), name)
          .toBe(affectsConsumer && changedContract);

        if (scope === fsdScope) {
          await accept("fsd", fsdScope);
          const body = currentChunk(await snapshot(), definition).content.trimEnd();
          await e4ReviewApply(project, "fsd", betaScope, { graph: e3EmptyGraph(), decisions: [
            replace(await snapshot(), definition, body, body.replace("### 对外接口",
              "The provider observes the current project requirements for " + name + ".\n### 对外接口")),
          ] });
        }
        await accept("fsd", betaScope);
        if (affectsConsumer) {
          const unchanged = managedSnapshot(root);
          const refusal = e4Failure(await confirmFsd());
          expect(["SPEC_INVALID", "IMPACT_UNRESOLVED"]).toContain(refusal.code);
          expect(refusal.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
            expect.objectContaining({ file: scope === fsdScope ? alpha.file : module.file, severity: "block" }),
          ]) });
          expectManagedUnchanged(root, unchanged);
          if (changedContract) await accept("fsd", fsdScope);
          else {
            const child = await snapshot();
            const body = currentChunk(child, alphaResponsibility).content.trimEnd();
            await e4ReviewApply(project, "fsd", alphaScope, { graph: e3EmptyGraph(), decisions: [
              replace(child, alphaResponsibility, body, body.replace("### 对外接口",
                "Keep the parent responsibility’s newly defined independent failure result.\n### 对外接口")),
            ] });
          }
          await accept("fsd", alphaScope);
        }
        const confirmedDesign = await snapshot();
        const firstBatch = after.history?.batches.findIndex(({ id }) => id === batch.id);
        if (firstBatch === undefined || firstBatch < 0) throw new Error("Missing batch in actual FSD history");
        const intervalBatches = confirmedDesign.history?.batches.slice(firstBatch).map(({ id }) => id);
        e4Data(await confirmFsd(), "confirm accepted FSD sources after " + name);
        if (!affectsConsumer) expect(await readAccepted(alpha.file)).toMatchObject({
          source: originalFsd.source, confirmationSources: originalFsd.confirmationSources, designFingerprint: originalFsd.designFingerprint,
        });
        const indexed = await readIndex();
        const graph = await (async () => {
          const reads = vi.spyOn(e4MutableFs.promises, "readFile");
          const opens = vi.spyOn(e4MutableFs.promises, "open");
          try {
            const graphs = e4Data(await readLayerConfirmations(fsdGraphInput, indexed, true), "read the real FSD confirmation interval");
            const paths = [...reads.mock.calls, ...opens.mock.calls].flatMap(([input]) =>
              typeof input !== "string" ? [] : [path.relative(base, input).split(path.sep).join("/")]);
            expect(paths.filter(file => file.endsWith("/" + betaImpl.file) || file === betaBinding.target), name).toEqual([]);
            return graphs.at(-1);
          } finally {
            opens.mockRestore();
            reads.mockRestore();
          }
        })();
        if (graph === undefined) throw new Error("No effective FSD confirmation for " + name);
        expect(graph).toMatchObject({ batchIds: intervalBatches, changedChunks: expect.arrayContaining([owner]) });
        if (changedContract) {
          for (const [side, view] of [[graph.before, before], [graph.after, confirmedDesign]] as const) {
            for (const id of new Set([owner, definition, provider])) {
              const expected = currentChunk(view, id);
              expect(side.chunks.find((chunk) => chunk.id === id), name)
                .toMatchObject({ file: expected.file, content: expected.content, source: expected.source });
              expect(e3Sha256(expected.content)).toBe(expected.source.sha256);
            }
          }
          expect(indexed.index.chunks.find(({ id }) => id === owner)?.range.sha256).toBe(currentChunk(after, owner).source.sha256);
          if (name === "required type") {
            const fullGraph = e4Data(await readLayerConfirmations(fsdGraphInput, await snapshot(), true),
              "restore the same confirmed type declarations from full sources").at(-1);
            expect(fullGraph).toEqual(graph);
            for (const side of [graph.before, graph.after]) {
              expect(side.interfaceExports).toContainEqual(expect.objectContaining({
                boundary: provider, symbol: "Key", definition: provider, implementation: definition,
              }));
              expect(side.chunks.find(({ id }) => id === provider)?.content).toContain("export type Key = string;");
              expect(side.edges).toContainEqual(betaDetails);
              expect(side.artifacts.filter(({ owner }) => owner === betaImpl.root)).toEqual([betaBinding]);
              expect(side.chunks.find(({ id }) => id === betaImpl.root)).not.toHaveProperty("content");
            }
          }
        }

        await accept("tdd", betaTdd);
        const confirmationProposal = async () => {
          const current = await snapshot();
          return prepareVersionProgress({ ...selection, before: current, working: current, layer: "tdd",
            expectedPhase: "tdd-creating", nextPhase: "tdd-confirm", commit: "pending" });
        };
        if (affectsConsumer) {
          const unchanged = managedSnapshot(root);
          const refusal = e4Failure(await confirmationProposal(), "IMPACT_UNRESOLVED");
          const discussion = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: alphaTdd }),
            "inspect the consumer before its TDD is reaccepted");
          expect(discussion.input.targetStates, name).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: alphaImpl.root, file: alphaImpl.file }),
          ]));
          expect(refusal.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
            expect.objectContaining({ file: alphaImpl.file, chunk: alphaImpl.root }),
          ]) });
          expectManagedUnchanged(root, unchanged);
          await accept("tdd", alphaTdd);
        } else {
          expect(await readAccepted(alphaImpl.file)).toMatchObject({ source: originalTdd.source,
            confirmationSources: originalTdd.confirmationSources, designFingerprint: originalTdd.designFingerprint });
        }
        const progress = e4Data(await confirmationProposal(), "resolve actual TDD inputs after " + name);
        expect(progress).toMatchObject({ phase: "tdd-confirm", changes: expect.arrayContaining([originalTddBatch.id]) });
        expect((await snapshot()).history).toEqual(confirmedDesign.history);
        e4Data(await confirmTdd(), "apply the complete TDD confirmation after " + name);
        if (!affectsConsumer) {
          const retained = await readAccepted(alphaImpl.file);
          const beforeReopen = await snapshot();
          e4Data(await reopenLayer({ project, layer: "fsd" }), "reopen after the independent clause change");
          e4Data(await confirmFsd(), "reconfirm the same source without changing design");
          const [previous, repeated] = (await readFsdGraphs()).slice(-2);
          expect(previous?.id).toBe(graph.id);
          expect(repeated).toMatchObject({ batchIds: [], changedChunks: [], beforeRevision: graph.afterRevision,
            afterRevision: graph.afterRevision });
          const discussion = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: alphaTdd }),
            "discuss the consumer after the provider was reconfirmed");
          expect(discussion.input.upstreamChanges).toEqual([]);
          expect(await readAccepted(alphaImpl.file)).toEqual(retained);
          e4Data(await confirmTdd(), "reconfirm the still-eligible TDD without replaying accepted choices");
          expect((await snapshot()).history).toEqual(beforeReopen.history);
          expect((await snapshot()).semantic).toEqual(beforeReopen.semantic);
        }
      }
      const anchor = originalTdd.source.selection;
      if (anchor === undefined) throw new Error("Expected the original retained TDD selection");
      const current = e4Data(await readMutationSnapshot({ project, version, scope: { files: [], ids: [] } }),
        "current index for the original accepted contract");
      const historical = e4Data(await readVersionChangeSource({ ...selection, current, revision: anchor.sourceRevision,
        files: [beta.file, alphaImpl.file] }), "read the original contract at the accepted TDD source revision");
      for (const id of [definition, alphaImpl.root]) {
        const original = originalSources.chunks.find((chunk) => chunk.id === id);
        expect(original).toBeDefined();
        expect(historical.chunks.find((chunk) => chunk.id === id)).toEqual(original);
      }
    });
  });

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

  it("rejects obsolete actions and node removal atomically while preserving their historical wire form", { timeout: T }, async () => {
    await withVersionWorkspace(async (base) => {
      const { project } = await e3OpenFixture(base, { git: false });
      const scope = { kind: "prd" as const, file: e3PRD_FILE };
      await e3ReviewApply({ project, layer: "prd", scope, changes: e3PrdChanges() });
      const readCurrent = async () => e3Data(await readMutationSnapshot({ project,
        version: { kind: "version", id: e3VERSION } }), "ordinary decision fixture");
      const current = await readCurrent(), document = current.semantic.documents.find((entry) => entry.file === scope.file)!;
      const original = current.semantic.chunks.find((entry) => entry.id === e3PRD_REQ)!;
      const before = (id: string) => ({ file: document.file, documentSha256: document.sha256,
        range: document.chunks.find((entry) => entry.id === id)! });
      const actual: Specs.Decision = { id: original.id, action: "modify", before: before(original.id),
        content: original.content + "\nA real requirement clarification.\n", reason: "Clarify the actual requirement" };
      const oldActions: Specs.Decision[] = ["keep", "delete"].map((action) => ({ id: e3PRD_ROOT,
        action: action as "keep" | "delete", before: before(e3PRD_ROOT), reason: "Saved historical action" }));
      for (const action of oldActions) {
        const batch = current.history!.batches.at(-1)!;
        const persisted = JSON.stringify({ ...current.history, batches: [{ ...batch,
          changes: { decisions: [action], graph: e3EmptyGraph() } }] });
        const wire = e3Data(decodeRecord({ format: "json", bytes: Buffer.from(persisted) }), "old immutable action record");
        expect(SpecsChangeHistorySchema.parse(wire.value).batches[0]?.changes.decisions).toEqual([action]);
      }
      const remove = e3EmptyGraph();
      remove.nodes.remove.push(e3PRD_ROOT);
      const invalid: { changes: Specs.ChangeSet; expected: Protocol.Failure }[] = [
        ...oldActions.map((action) => ({ changes: { decisions: [actual, action], graph: e3EmptyGraph() },
          expected: { ok: false as const, code: "SPEC_INVALID" as const,
            error: "Current discussion decisions only accept add or modify: " + action.id } })),
        { changes: { decisions: [actual], graph: remove }, expected: { ok: false, code: "MUTATION_CONFLICT",
          error: "Current proposals cannot remove chunk " + e3PRD_ROOT + ".", details: { retryable: false,
            effect: "none", issues: [{ code: "MUTATION_CONFLICT", severity: "block", chunk: e3PRD_ROOT,
              field: "changes.graph.nodes.remove", message: "Current proposals cannot remove chunk " + e3PRD_ROOT + "." }] } } },
      ];
      const discussion = e3Data(await reviewLayer({ project, layer: "prd", scope, request: e3REQUEST }), "ordinary PRD review");
      const input = { project, layer: "prd" as const, request: e3REQUEST, contextToken: discussion.contextToken };
      const digest = treeDigest(base);
      for (const { changes, expected } of invalid) {
        expect(await applyLayerDecision({ ...input, changes })).toEqual(expected);
        expectSameDigest(digest, treeDigest(base));
        expect(await readCurrent()).toEqual(current);
      }
      const applied = e3Data(await applyLayerDecision({ ...input, changes: { decisions: [actual], graph: e3EmptyGraph() } }), "sparse ordinary change");
      expect(applied.changed).toEqual([original.id]);
      expect(applied.retained).toEqual([]);
      const changed = await readCurrent();
      expect(changed.history?.batches.at(-1)?.changes.decisions).toEqual([{
        ...actual, placement: { file: e3PRD_FILE, after: e3PRD_ROOT },
      }]);
      expect(changed.semantic.chunks.find((entry) => entry.id === e3PRD_ROOT))
        .toEqual(current.semantic.chunks.find((entry) => entry.id === e3PRD_ROOT));
    });
  });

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
  it("uses the /2 index for final gates, the first run, same-round retry, and merged host handoff", { timeout: 300_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const { context: project } = e4Data(await initializeProject({ cwd: base, name: "indexed_final_confirmation",
        entrypoint: versioningEntrypoint() }), "initialize the direct TEST project");
      const root = { cwd: base, root: path.dirname(project.docsRoot), docs: project.docsRoot, meta: project.metaRoot };
      fs.writeFileSync(path.join(base, ".gitignore"), "project-docs/\nrun-events.jsonl\nrun-finishes.jsonl\nfail-*\n");
      initRepo(base);
      gitCommitAll(base, "direct TEST host before generation");
      fs.appendFileSync(path.join(root.root, ".gitignore"), ".meta/acceptance/**/plan.local.json\n");
      writeRepositories(base, { hostUrl: ".", docsUrl: "project-docs", hostBranch: "main", docsBranch: "main" });
      gitCommitAll(root.root, "record direct TEST fixture repositories");
      const baseline = e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "real /2 baseline");
      const fixture: E4Fixture = { base, project, root, baseline, startBytes: Buffer.alloc(0) };
      const version = { kind: "version", id: e3VERSION } as const;
      const selection = { project, version: version.id };
      const request = { ...selection, accepted: true as const };
      const open = e4Data(await openVersion(selection), "open a normal /2 version");
      expect(open).toMatchObject({ basedOn: null, phase: "empty" });
      await e4ExpectFreshBaselineRound(project, version.id, baseline);
      const unitTarget = "tests/e4_engine.unit.test.cjs";
      const runs = [
        { id: "unit_generation_impl", testChunkId: e3IMPL_TEST, file: unitTarget },
        { id: "module_generation", testChunkId: e3FSD_TEST, file: e4TEST_ARTIFACT },
        { id: "quality_generation_test", testChunkId: e3FSD_TEST, file: e4TEST_ARTIFACT },
      ];
      const commands = new Map(runs.map(({ id }) => [id, id]));
      commands.set("--session", "module_generation");
      const planFile = path.join(project.metaRoot, "acceptance", version.id, "plan.local.json");
      const observe = <T>(action: () => Promise<T>, firstRun?: string,
        evidenceScope?: Parameters<typeof e4ObserveTestSelection>[4]) => e4ObserveTestSelection(project, commands, action, firstRun, evidenceScope, firstRun === undefined ? 0 : 1);
      const refused = async (code: Protocol.ErrorCode): Promise<Protocol.Failure> => {
        const before = managedSnapshot(root);
        const failure = e4Failure(await observe(() => confirmVersion(request)), code);
        expect(failure.details?.effect).toBe("none");
        expectManagedUnchanged(root, before);
        expect(e4ReadEvents(fixture)).toEqual([]);
        return failure;
      };

      await e4ReviewApply(project, "prd", { kind: "prd", file: e3PRD_FILE }, e3PrdChanges());
      e4Data(await confirmLayer({ project, layer: "prd" }), "confirm governing PRD");
      await e4DirectTestDesign(project, version, e4IMPL_ARTIFACT, unitTarget, { execution: e4GraphExecution });
      await refused("PHASE_NOT_OPEN");
      expect(e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm direct TEST design").phase).toBe("tdd-confirm");
      const confirmedState = e4Data(await readLayerWorkingState(selection), "saved confirmed layer state");
      if (confirmedState === null) throw new Error("Expected a real current layer record");
      const pending: Protocol.Issue = { code: "IMPACT_PENDING", severity: "warning", field: "impact", chunk: e3IMPL_ROOT,
        file: e3IMPL_FILE, message: "Affected specification " + e3IMPL_ROOT + " requires an explicit downstream decision." };
      // A negative fixture checks an unresolved impact in otherwise authentic confirmed storage.
      // Normal layer confirmation refuses to persist this combination.
      const pendingChange = e4Data(planLayerWorkingState({ project, capture: confirmedState,
        state: { ...confirmedState.state, pending: [...confirmedState.state.pending, pending] } }), "prepare pending-gate input");
      expect(pendingChange.changes).toHaveLength(1);
      const pendingFile = path.join(base, pendingChange.changes[0]!.path);
      e4Data(await commitWriteSet({ writeSet: pendingChange }), "store pending-gate input");
      try {
        expect((await refused("IMPACT_UNRESOLVED")).details?.issues).toContainEqual(pending);
      } finally {
        fs.writeFileSync(pendingFile, confirmedState.before);
      }
      const design = confirmedState.state.acceptedFiles.find(({ file }) => file === e3IMPL_FILE);
      if (design === undefined) throw new Error("The confirmed TDD did not retain its actual design source");
      const designPath = path.join(base, design.source.path);
      const designBytes = fs.readFileSync(designPath);
      expect(e3Sha256(designBytes)).toBe(design.source.sha256);
      fs.appendFileSync(designPath, "\n");
      try {
        await refused("SOURCE_INVALID");
      } finally {
        fs.writeFileSync(designPath, designBytes);
      }

      const { executeOperation } = await import("../src/api/operations.js");
      const requiredRuns = runs.map(({ id, testChunkId, file }) => ({ id, test_chunk: testChunkId, scenario_chunk: null,
        file, execution: e4GraphExecution[id] }));
      const configured = await observe(() => executeOperation(base, "acceptance.set", { runner: e4GraphRunner() }));
      expect(configured).toMatchObject({ command: null, layered: { required_runs: expect.arrayContaining(requiredRuns),
        evidence: [], complete: false } });
      expect(fs.existsSync(planFile)).toBe(false);

      for (const { owner, file, content } of [
        { owner: e3IMPL_ROOT, file: e4IMPL_ARTIFACT, content: e4Implementation },
        { owner: e3IMPL_TEST, file: unitTarget, content: e4UnitTestProgram },
        { owner: e3FSD_TEST, file: e4TEST_ARTIFACT, content: e4ModuleTestProgram },
      ]) {
        const result = e4Data(await prepareGeneration({ project, owner }), "prepare the directly owned artifact " + file);
        if (result.mode !== "prepare") throw new Error("Expected a genuine delivery for " + owner);
        expect(result.delivery.record).toMatchObject({ owner, target: file, version });
        if (owner === e3FSD_TEST) {
          writeFile(base, file, content);
          await refused("GENERATION_INVALID");
        }
        const receipt = await e4WriteReceipt(project, result.delivery, content);
        expect(receipt).toMatchObject({ owner, target: file, deliveryId: result.delivery.record.id, artifactSha256: e3Sha256(content) });
      }
      const implementation = path.join(base, e4IMPL_ARTIFACT);
      fs.appendFileSync(implementation, "// bytes outside their receipt\n");
      try {
        await refused("GENERATION_INVALID");
      } finally {
        fs.writeFileSync(implementation, e4Implementation);
      }
      expect(e4Data(await readFinalConfirmation(selection), "no early final record")).toBeNull();
      const plan = e4Data(await E4Acceptance.readAcceptanceConfiguration({ project }), "effective graph TEST plan").plan;
      if (plan === null) throw new Error("The graph plan is missing");
      expect(plan.runs.map(({ id, target, targetFile, testTdd }) => ({ id, target, targetFile, testTdd })))
        .toEqual(expect.arrayContaining([
          { id: "unit_generation_impl", target: e3IMPL_TEST, targetFile: unitTarget, testTdd: undefined },
          { id: "module_generation", target: e3FSD_TEST, targetFile: e4TEST_ARTIFACT, testTdd: undefined },
          { id: "quality_generation_test", target: e3FSD_TEST, targetFile: e4TEST_ARTIFACT, testTdd: undefined },
        ]));
      expect(plan.runs).toHaveLength(runs.length);
      expect(plan.after).toEqual(expect.arrayContaining([
        { run: "unit_generation_impl", prerequisites: [] },
        { run: "module_generation", prerequisites: ["unit_generation_impl"] },
        { run: "quality_generation_test", prerequisites: expect.arrayContaining(["module_generation", "unit_generation_impl"]) },
      ]));
      const indexed = e4Data(await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }), "active /2 index");
      const full = e4Data(await readMutationSnapshot({ project, version }), "active complete /2 view");
      expect(indexed).toMatchObject({ projection: "indexed/1", graph: { graphSchema: "ait-specgraph/2" }, documents: [],
        revision: full.semantic.revision, mutationRevision: full.revision, storageFingerprint: full.storage.fingerprint });
      expect(plan.sourceRevision).toBe(indexed.revision);

      const beforeIndependent = e4ReadEvents(fixture);
      const independent = await e4Run(fixture, plan);
      e4ExpectFullPass(plan, independent);
      e4ExpectProcesses(fixture, beforeIndependent, plan);
      const independentPaths = e4Data(await listRecordPaths({ ...selection, kind: "acceptance" }), "independent acceptance paths")
        .filter(file => file.includes("/records/"));
      expect(independentPaths).toHaveLength(plan.runs.length + 2);
      const beforeFinal = e4ReadEvents(fixture);
      const failureFlag = path.join(base, "fail-module_generation");
      fs.writeFileSync(failureFlag, "fail this actual module run\n");
      await observe(() => expect(executeOperation(base, "version.confirm", { version: version.id })).rejects.toMatchObject({
        code: "ACCEPTANCE_FAILED", details: { effect: "partial" },
      }), "unit_generation_impl", { required: [], excluded: independentPaths });
      const firstEvents = e4ReadEvents(fixture);
      e4ExpectProcesses(fixture, beforeFinal, plan, ["unit_generation_impl", "module_generation"]);
      const firstRecords = e4Data(await E4Acceptance.readAcceptanceRecords(selection), "actual aborted direct TEST round");
      const independentIds = new Set(independent.evidence.map(({ id }) => id));
      const failed = firstRecords.evidence.filter(({ id }) => !independentIds.has(id));
      expect(failed).toHaveLength(runs.length);
      const retained = failed.find(({ runId }) => runId === "unit_generation_impl");
      expect(retained).toMatchObject({ status: "passed", exitCode: 0, startedAt: expect.any(String), finishedAt: expect.any(String) });
      expect(failed).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: "module_generation", status: "failed", exitCode: 7, startedAt: expect.any(String), finishedAt: expect.any(String) }),
        expect.objectContaining({ runId: "quality_generation_test", status: "not-run", exitCode: null, startedAt: null, finishedAt: null,
          reason: expect.stringContaining("prerequisite") }),
      ]));
      const firstRound = e4Data(await readAcceptanceRound({ ...selection, purpose: "version.confirm" }), "actual failed confirmation round");
      expect(firstRound.records).toHaveLength(plan.runs.length + 2);
      const binding = e4RoundBinding(plan, firstRound.records);
      const firstPreparation = e4RoundPreparation(firstRound.records, binding);
      e4ExpectDirectExecutions(plan, firstRound.records, binding, failed, firstPreparation);
      const firstRoundPaths = e4Data(await listRecordPaths({ ...selection, kind: "acceptance" }), "first confirmation ledger paths")
        .filter(file => file.includes("/records/") && !independentPaths.includes(file));
      expect(firstRoundPaths).toHaveLength(plan.runs.length + 2);
      expect(e4Data(await readFinalConfirmation(selection), "failed round leaves no confirmation")).toBeNull();
      const unconfirmed = e4Data(await observe(() => prepareFinalConfirmation(request)),
        "read the preflight after a failed round with no formal confirmation");
      expect(unconfirmed).toMatchObject({ revoked: false, confirmedEvidenceIds: [] });
      expect(e4ReadEvents(fixture)).toEqual(firstEvents);
      expect(e2ReadMeta(project)).toMatchObject({ phase: "tdd-confirm", code_result: null });
      const hostBeforeRetry = git(base, ["rev-parse", "HEAD"]);
      fs.rmSync(failureFlag);

      const scope = { required: firstRoundPaths, excluded: independentPaths };
      const echoed = await observe(() => executeOperation(base, "version.confirm", { version: version.id }), "module_generation", scope);
      const saved = e4Data(await observe(() => readFinalConfirmation(selection), undefined, scope), "saved final /2 confirmation");
      if (saved === null) throw new Error("The completed TEST round did not save its result");
      e4ExpectFullPass(plan, saved.result.acceptance, [...independent.evidence, ...failed.filter(({ status }) => status !== "passed")]);
      e4ExpectProcesses(fixture, firstEvents, plan, ["module_generation", "quality_generation_test"]);
      expect(saved.result.acceptance.evidence.find(({ runId }) => runId === "unit_generation_impl")).toEqual(retained);
      const completedRound = e4Data(await readAcceptanceRound({ ...selection, purpose: "version.confirm" }), "completed confirmation round");
      expect(completedRound.records).toHaveLength(firstRound.records.length + 2);
      const completedBinding = e4RoundBinding(plan, completedRound.records);
      expect(completedBinding).toEqual(binding);
      for (const recorded of firstRound.records) expect(completedRound.records.find(({ id }) => id === recorded.id)).toEqual(recorded);
      expect(e4RoundPreparation(completedRound.records, completedBinding)).toEqual(firstPreparation);
      e4ExpectDirectExecutions(plan, completedRound.records, completedBinding, saved.result.acceptance.evidence, firstPreparation);

      // Vary the observed ordering of real attempts without changing the saved confirmation or the on-disk ledger.
      const moduleRun = "module_generation";
      const successfulModule = saved.result.acceptance.evidence.find(({ runId }) => runId === moduleRun);
      const selectedModule = completedRound.records.find(({ id }) => id === successfulModule?.id);
      const priorFailure = completedRound.records.find(({ id }) => id === failed.find(({ runId }) => runId === moduleRun)?.id);
      const standaloneModule = firstRecords.ledger.records.find(({ id }) => id === independent.evidence.find(({ runId }) => runId === moduleRun)?.id);
      if (selectedModule === undefined || priorFailure === undefined || standaloneModule === undefined) {
        throw new Error("Expected actual module attempts from both TEST purposes");
      }
      const time = selectedModule.recordedAt;
      const wholeSecond = time.slice(0, 19) + "Z";
      const equalTime = time.replace(/Z$/, "0Z");
      const laterFraction = time.replace(/Z$/, "1Z");
      const earlyId = "0-module-attempt";
      const lateId = "z-module-attempt";
      const standalonePayload = JSON.parse(Buffer.from(standaloneModule.payload).toString("utf8")) as {
        roundBinding?: { recordId: string };
      };
      const standaloneRoundId = standalonePayload.roundBinding?.recordId;
      if (standaloneRoundId === undefined) throw new Error("Expected the independent acceptance round binding");
      const standaloneRoundRecords = firstRecords.ledger.records.filter((record) => {
        const payload = JSON.parse(Buffer.from(record.payload).toString("utf8")) as {
          roundBinding?: { recordId: string };
        };
        return record.id === standaloneRoundId || payload.roundBinding?.recordId === standaloneRoundId;
      });
      expect(standaloneRoundRecords.map(({ id }) => id)).toEqual(expect.arrayContaining([standaloneModule.id]));
      const readRound = vi.spyOn(await import("../src/evidence/registry.js"), "readAcceptanceRound");
      try {
        for (const { name, source, id, recordedAt, stale } of [
          { name: "whole second", source: priorFailure, id: earlyId, recordedAt: wholeSecond, stale: false },
          { name: "later nonzero fraction", source: priorFailure, id: earlyId, recordedAt: laterFraction, stale: true },
          { name: "equal instant and earlier ID", source: priorFailure, id: earlyId, recordedAt: equalTime, stale: false },
          { name: "equal instant and later ID", source: priorFailure, id: lateId, recordedAt: equalTime, stale: true },
          { name: "later independent acceptance", source: standaloneModule, id: lateId, recordedAt: laterFraction, stale: false },
        ]) {
          const actual = JSON.parse(Buffer.from(source.payload).toString("utf8")) as { evidence: E4Acceptance.Evidence };
          const payload = Buffer.from(JSON.stringify({ ...actual, evidence: { ...actual.evidence, id,
            startedAt: recordedAt, finishedAt: recordedAt } }));
          const competingResult = { ...source, id, recordedAt, payload, payloadHash: e3Sha256(payload) };
          const additions = source.id === standaloneModule.id
            ? [...standaloneRoundRecords, competingResult]
            : [competingResult];
          readRound.mockResolvedValueOnce({ ok: true, data: { ...completedRound,
            records: [...completedRound.records, ...additions],
            activeIds: [...completedRound.activeIds, ...additions.map(({ id: recordId }) => recordId)] } });
          const result = await readFinalConfirmation(selection);
          if (stale) expect(result, name).toMatchObject({ ok: false, code: "CONFIRMATION_STALE",
            error: "A recorded TEST result changed after confirmation" });
          else expect(result, name).toEqual({ ok: true, data: saved });
        }
        expect(readRound).toHaveBeenCalledTimes(5);
      } finally {
        readRound.mockRestore();
      }
      const artifactPaths = [e4IMPL_ARTIFACT, e4TEST_ARTIFACT, unitTarget].sort();
      const { hostCommit } = saved.result.binding;
      expect(hostCommit).toBe(git(base, ["rev-parse", "HEAD"]));
      expect(hostCommit).not.toBe(hostBeforeRetry);
      expect(saved).toMatchObject({ schema: "ait-final-confirmation/2", state: "confirmed",
        request: { version: version.id, artifactPaths, instanceId: confirmedState.state.instanceId,
          source: { mutationRevision: indexed.mutationRevision, materialFingerprint: saved.result.fingerprint,
            acceptancePlanFingerprint: plan.fingerprint, acceptancePlan: { id: plan.id, after: plan.after, runs: plan.runs } } },
        confirmation: { semanticRevision: indexed.revision, storageFingerprint: indexed.storageFingerprint,
          historyFingerprint: indexed.historyFingerprint } });
      expect(e2ReadMeta(project)).toMatchObject({ phase: "version-confirmed", code_result: hostCommit,
        revert_anchor: { docs_ref: version.id, code_result: hostCommit } });
      expect(echoed).toMatchObject({ version: version.id, passed: true, plan_fingerprint: saved.result.fingerprint,
        planned_operations: artifactPaths.length, code_result: hostCommit, acceptance: { ran: true, passed: true, exitCode: 0,
          layered: { complete: true, plan_fingerprint: plan.fingerprint, uncovered_runs: [],
            required_runs: expect.arrayContaining(requiredRuns), evidence: expect.arrayContaining(
            saved.result.acceptance.evidence.map(({ id, runId, target, startedAt, finishedAt }) => expect.objectContaining({
              evidence_id: id, run_id: runId, test_chunk: target, status: "passed", started_at: startedAt, finished_at: finishedAt,
            }))) } } });
      const pathsAfterRetry = e4Data(await listRecordPaths({ ...selection, kind: "acceptance" }), "retained confirmation ledger paths")
        .filter(file => file.includes("/records/") && !independentPaths.includes(file));
      expect(pathsAfterRetry).toHaveLength(completedRound.records.length);
      const beforeRecheck = e4ReadEvents(fixture);
      const { observed, ...rechecked } = e4Data(await observe(() => confirmVersion({ ...request, includeObservation: true }),
        "unit_generation_impl", scope), "successful confirmation opens a fresh round");
      expect(observed.snapshot).toMatchObject({ graphSchema: "ait-specgraph/2", graphRunner: true });
      e4ExpectFullPass(plan, rechecked.acceptance, [...independent.evidence, ...firstRecords.evidence, ...saved.result.acceptance.evidence]);
      e4ExpectProcesses(fixture, beforeRecheck, plan);
      const latest = e4Data(await readAcceptanceRound({ ...selection, purpose: "version.confirm" }), "fresh confirmation ledger");
      const latestBinding = e4RoundBinding(plan, latest.records);
      expect(latestBinding.id).not.toBe(binding.id);
      expect(latest.records).toHaveLength(plan.runs.length + 2);
      const newPreparation = e4RoundPreparation(latest.records, latestBinding);
      expect(newPreparation.id).not.toBe(firstPreparation.id);
      e4ExpectDirectExecutions(plan, latest.records, latestBinding, rechecked.acceptance.evidence, newPreparation);
      const latestPaths = e4Data(await listRecordPaths({ ...selection, kind: "acceptance" }), "all confirmation ledger paths")
        .filter(file => file.includes("/records/") && !independentPaths.includes(file) && !pathsAfterRetry.includes(file));
      expect(latestPaths).toHaveLength(plan.runs.length + 2);
      expect(e4Data(await observe(() => readFinalConfirmation(selection), undefined, {
        required: latestPaths, excluded: [...independentPaths, ...pathsAfterRetry],
      }), "effective confirmation uses only its own round")?.result).toEqual(rechecked);
      const finishedEvents = e4ReadEvents(fixture);
      e4Failure(await mergeVersion({ ...request, confirmationToken: saved.result.confirmationToken }), "CONFIRMATION_STALE");
      const merged = await executeOperation(base, "version.merge", { version: version.id });
      expect(e4ReadEvents(fixture)).toEqual(finishedEvents);
      const bindingInCommit = e3ReadMergedBinding(root, version.id);
      expect(merged).toMatchObject({ version: version.id, commit: bindingInCommit.docsCommit, tag_created: true });
      expect(bindingInCommit.hostCommit).toBe(rechecked.binding.hostCommit);
      expect(rechecked.binding.hostCommit).toBe(hostCommit);
      for (const file of artifactPaths) {
        expect(e3GitBytes(base, ["show", hostCommit + ":" + file])).toEqual(fs.readFileSync(path.join(base, file)));
      }
      const savedFsd = confirmedState.state.confirmations?.find(({ layer }) => layer === "fsd");
      if (savedFsd === undefined) throw new Error("The original FSD confirmation was not recorded");
      const beforeHistory = managedSnapshot(root);
      await withLayerSourceReads(async () => {
        const input = { ...selection, layer: "fsd" as const };
        const identities = e4Data(await readLayerConfirmations({ ...input, projection: "identities" }),
          "read the merged version's original FSD confirmation");
        const graphs = e4Data(await readLayerConfirmations({ ...input, projection: "graph" }, undefined, true),
          "read the merged version's original FSD graph for TDD");
        expect(identities).toEqual([expect.objectContaining({ id: savedFsd.id,
          batchIds: savedFsd.changes.map(({ id }) => id), beforeRevision: savedFsd.beforeRevision,
          afterRevision: savedFsd.afterRevision })]);
        expect(graphs).toEqual(identities.map(identity => expect.objectContaining(identity)));
        const expectedSource = full.semantic.chunks.find(({ id }) => id === e3FSD_RESP)?.source;
        expect(expectedSource).toBeDefined();
        expect(graphs[0]?.after.chunks.find(({ id }) => id === e3FSD_RESP)?.source).toEqual(expectedSource);
      });
      expectManagedUnchanged(root, beforeHistory);
      const historical = e4Data(await E4Acceptance.readAcceptanceView({ ...selection, mode: "historical" }), "actual merged TEST history");
      expect(historical.evidence).toEqual(rechecked.acceptance.evidence);
      expect(historical.plan).toEqual({ ...plan, reusableEvidenceIds: [] });
      expect(fs.existsSync(planFile)).toBe(false);

      // Use the actual merged parent above for all handoff cases.
      const parentCommit = bindingInCommit.hostCommit;
      if (parentCommit === null) throw new Error("The merged /2 fixture has no host commit");
      const finalPath = path.join(project.metaRoot, "spec-confirmations", version.id + ".json");
      const committedFinal = e3GitBytes(root.root, ["show", bindingInCommit.docsCommit + ":.meta/spec-confirmations/" + version.id + ".json"]);
      const finalBytes = fs.readFileSync(finalPath);
      expect(finalBytes).toEqual(committedFinal);
      const evidence = e4Data(await observe(() => readMergedGenerationEvidence(selection)), "read merged generation evidence without Markdown");
      expect(evidence).toEqual({ hostCommit: parentCommit, docsCommit: bindingInCommit.docsCommit, artifactPaths });
      const record = JSON.parse(committedFinal.toString("utf8")) as FinalConfirmationRecord;
      fs.writeFileSync(finalPath, JSON.stringify({ ...record, request: { ...record.request, artifactPaths: artifactPaths.slice(1) } }));
      try {
        e4Failure(await observe(() => readMergedGenerationEvidence(selection)), "SOURCE_INVALID");
      } finally {
        fs.writeFileSync(finalPath, finalBytes);
      }

      const next = { project, version: "v1.1" };
      expect(git(base, ["rev-parse", "HEAD"])).toBe(parentCommit);
      expect(e4Data(await openVersion(next), "open on the exact bound parent commit"))
        .toMatchObject({ basedOn: version.id, phase: "empty", binding: { codeBase: parentCommit } });
      e4Data(await executeRevert({ project, target: { kind: "discard", version: next.version }, confirm: true }),
        "discard the exact-HEAD probe");
      const denied = async (file: string) => {
        const before = e4RepositoryState(root);
        const failure = e4Failure(await openVersion(next), "SOURCE_INVALID");
        expect(failure.details).toMatchObject({ effect: "none", issues: [expect.objectContaining({ file })] });
        expect(fs.existsSync(metaPathOf(root, next.version))).toBe(false);
        expect(fs.existsSync(path.join(root.root, "versions", next.version))).toBe(false);
        e4ExpectRepositoryState(root, before);
        return failure;
      };

      const parentTree = git(base, ["rev-parse", parentCommit + "^{tree}"]);
      const unrelated = git(base, ["commit-tree", parentTree, "-m", "Unrelated history with the same files"]);
      git(base, ["switch", "-c", "unrelated-history", unrelated]);
      expect((await denied(base)).error).toContain(parentCommit);

      git(base, ["switch", "-c", "managed-blob-change", parentCommit]);
      fs.appendFileSync(implementation, "// Different committed managed bytes\n");
      const changedBlob = gitCommitAll(base, "Change a managed blob after AIT merge");
      expect(git(base, ["rev-parse", changedBlob + "^"])).toBe(parentCommit);
      expect((await denied(e4IMPL_ARTIFACT)).error).toContain("managed artifact");

      git(base, ["switch", "-c", "managed-mode-change", parentCommit]);
      const originalEntry = git(base, ["ls-tree", parentCommit, "--", e4IMPL_ARTIFACT]);
      const mode = originalEntry.startsWith("100755 ") ? "-x" : "+x";
      git(base, ["update-index", "--chmod=" + mode, "--", e4IMPL_ARTIFACT]);
      git(base, ["commit", "-m", "Change only a managed executable bit"]);
      const modeEntry = git(base, ["ls-tree", "HEAD", "--", e4IMPL_ARTIFACT]);
      expect(modeEntry.slice(7)).toBe(originalEntry.slice(7));
      expect(modeEntry.slice(0, 6)).not.toBe(originalEntry.slice(0, 6));
      expect((await denied(e4IMPL_ARTIFACT)).error).toContain("managed artifact");

      git(base, ["switch", "-c", "unrelated-descendant", parentCommit]);
      const unrelatedFile = "unrelated notes.txt";
      writeFile(base, unrelatedFile, "Unrelated committed notes.\n");
      const descendant = gitCommitAll(base, "Add an unrelated tracked file");
      expect(git(base, ["rev-parse", descendant + "^"])).toBe(parentCommit);
      writeFile(base, unrelatedFile, "Unrelated staged notes.\n");
      git(base, ["add", "--", unrelatedFile]);
      writeFile(base, unrelatedFile, "Unrelated unstaged notes.\n");
      const staged = e3GitBytes(base, ["show", ":" + unrelatedFile]);
      expect(e4Data(await openVersion(next), "open on a descendant with only unrelated changes"))
        .toMatchObject({ basedOn: version.id, phase: "empty", binding: { codeBase: parentCommit } });
      expect(git(base, ["rev-parse", "HEAD"])).toBe(descendant);
      expect(e3GitBytes(base, ["show", ":" + unrelatedFile])).toEqual(staged);
      expect(fs.readFileSync(path.join(base, unrelatedFile), "utf8")).toBe("Unrelated unstaged notes.\n");
    });
  });


  it("retires the outer TEST of a misregistered input and preserves the parent's actual runs", { timeout: 300_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const { executeOperation } = await import("../src/api/operations.js");
      const { context: project } = e4Data(await initializeProject({ cwd: base, name: "confirmed_test_input_correction",
        entrypoint: versioningEntrypoint() }), "initialize the correction project");
      const root = { cwd: base, root: path.dirname(project.docsRoot), docs: project.docsRoot, meta: project.metaRoot };
      writeFile(base, ".gitignore", "project-docs/\nrun-events.jsonl\nrun-finishes.jsonl\n");
      initRepo(base);
      gitCommitAll(base, "host before the first generation");
      fs.appendFileSync(path.join(root.root, ".gitignore"), ".meta/acceptance/**/plan.local.json\n");
      writeRepositories(base, { hostUrl: ".", docsUrl: "project-docs", hostBranch: "main", docsBranch: "main" });
      gitCommitAll(root.root, "configure the correction fixture repositories");
      const baseline = e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "empty /2 baseline");
      const fixture: E4Fixture = { base, project, root, baseline, startBytes: Buffer.alloc(0) };
      const original = { kind: "version", id: e3VERSION } as const;
      const corrected = { kind: "version", id: "v1.1" } as const;
      const inputOwner = "[TDD]-generation_input_fixture";
      const testOwner = inputOwner + ":TEST";
      const oldTdd = "tdd/" + inputOwner + ".md";
      const inputFile = "tests/fixtures/e4_correction_input.cjs";
      const testFile = "tests/e4_correction_input.unit.test.cjs";
      const realUnitFile = "tests/e4_engine.unit.test.cjs";
      const removedRun = "unit_fixture_input";
      const inputBytes = Buffer.from(e4Implementation.replaceAll("\n", "\r\n") + "// retained fixture input Ω  \n");
      const inputSha256 = e3Sha256(inputBytes);
      const inputTestProgram = sessionTestProgram({
        [removedRun]: e4GraphCheck(inputFile, "assert.equal(typeof implementation.sum, 'function');"),
      });
      const testSha256 = e3Sha256(inputTestProgram);
      const indexed = async (version: Protocol.VersionRef) => e4Data(await readMutationSnapshot({ project,
        version, scope: { files: [], ids: [] } }), "read the effective /2 graph");

      e4Data(await openVersion({ project, version: original.id }), "open the original version");
      await e4ReviewApply(project, "prd", { kind: "prd", file: e3PRD_FILE }, e3PrdChanges());
      e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the original requirements");
      await e4DirectTestDesign(project, original, e4IMPL_ARTIFACT, realUnitFile, { execution: {
        unit_generation_impl: { select: "file" },
        module_generation: { select: { group: "module" } },
        quality_generation_test: { select: { group: "quality" } },
      } });
      const parentCoverage = (await indexed(original)).graph.testCoverage.find(({ test }) => test === e3FSD_TEST);
      if (parentCoverage?.kind !== "module") throw new Error("The fixture needs the real parent TEST coverage");
      const graph = e3EmptyGraph();
      graph.nodes.set.push(e3Node(inputOwner, oldTdd, "tdd", null, "root"), e3Node(testOwner, oldTdd, "tdd", inputOwner, "test"));
      graph.add.push({ src: e3FSD_RESP, dst: inputOwner, rel: "details" });
      graph.artifactBindings.set.push({ owner: inputOwner, target: inputFile }, { owner: testOwner, target: testFile });
      graph.testCoverage.set.push({ test: testOwner, kind: "unit", subjects: [inputOwner], testTdds: [], childTests: [],
        unitTargets: [], requiredRuns: [{ id: removedRun, scenario: null, execution: { select: "file" } }] },
      { ...parentCoverage, unitTargets: [...parentCoverage.unitTargets, testOwner] });
      await e4ReviewApply(project, "tdd", { kind: "tdd", file: oldTdd, parent: e3FSD_RESP }, { graph, decisions: [
        e3Add(inputOwner, oldTdd, e3TddChunk(inputOwner, "Fixture input declared as a deliverable", inputFile),
          null, "Record the initial registration of the fixture input"),
        e3Add(testOwner, oldTdd, e3TddChunk(testOwner, "Outer check of the fixture input", testFile, true),
          inputOwner, "Record the outer unit run added by the initial registration"),
      ] });
      e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the original design and both unit prerequisites");
      await executeOperation(base, "acceptance.set", { runner: e4GraphRunner() });
      for (const [owner, content] of [[e3IMPL_ROOT, e4Implementation], [e3IMPL_TEST, e4UnitTestProgram],
        [e3FSD_TEST, e4ModuleTestProgram], [inputOwner, inputBytes.toString("utf8")], [testOwner, inputTestProgram]] as const) {
        const result = e4Data(await prepareGeneration({ project, owner }), "prepare the original artifact " + owner);
        if (result.mode !== "prepare") throw new Error("Expected an original generation delivery for " + owner);
        await e4WriteReceipt(project, result.delivery, content);
      }
      const currentPlan = async (version: string) => {
        const { plan } = e4Data(await E4Acceptance.readAcceptanceConfiguration({ project }), "read the current graph TEST plan");
        if (plan === null) throw new Error("The graph TEST plan is missing");
        expect(plan.version).toBe(version);
        expect(fs.existsSync(path.join(project.metaRoot, "acceptance", version, "plan.local.json"))).toBe(false);
        return plan;
      };
      const originalPlan = await currentPlan(original.id);
      expect(originalPlan.after.find(({ run }) => run === "module_generation")?.prerequisites)
        .toEqual(expect.arrayContaining([removedRun, "unit_generation_impl"]));
      const originalEvents = e4ReadEvents(fixture);
      const originalFinal = await e4Confirm(fixture);
      e4ExpectFullPass(originalPlan, originalFinal.acceptance);
      e4ExpectProcesses(fixture, originalEvents, originalPlan);
      await executeOperation(base, "version.merge", { version: original.id });
      expect(e4Data(await openVersion({ project, version: corrected.id }), "open from the actual merged design").basedOn).toBe(original.id);
      await e4ReviewUnchangedLayer(fixture, corrected.id, "prd");
      await e4ReviewUnchangedLayer(fixture, corrected.id, "fsd");
      await e4ReviewApply(project, "tdd", { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP },
        { decisions: [], graph: e3EmptyGraph() });

      const before = await indexed(corrected);
      const selection = { project, version: corrected.id };
      const fsdConfirmations = () => readLayerConfirmations({ ...selection, layer: "fsd", projection: "identities" });
      const confirmedFsd = e4Data(await fsdConfirmations(), "original confirmed FSD in the successor");
      const scope = { id: inputOwner, file: oldTdd, parent: e3FSD_RESP };
      const protocol = "spec-evolution/1";
      const discussion = await executeOperation(base, "tdd.create", { ...scope, evolution: { protocol, kind: "analyze" } });
      if (!("context_token" in discussion) || typeof discussion.context_token !== "string") throw new Error("Expected a correction discussion token");
      expect(await executeOperation(base, "tdd.create", { ...scope, contextToken: discussion.context_token,
        evolution: { protocol, kind: "apply", decisions: [], graph: {
          nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] },
          interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] },
        }, testInputCorrection: { inputFile, testFile, reason: "Keep the fixture data and retire only its mistakenly registered outer TEST" } },
      })).toMatchObject({ mode: "written", evolution: { staged_deletions: [testOwner] } });
      e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the correction and retained implementation");
      const after = await indexed(corrected);
      expect(e4Data(await fsdConfirmations(), "FSD confirmation after the correction")).toEqual(confirmedFsd);
      expect(after.graph.testCoverage.find(({ test }) => test === e3FSD_TEST)).toEqual(parentCoverage);
      expect(after.index.documents.some(({ file }) => file === oldTdd)).toBe(false);
      const batch = after.history?.batches.find(({ changes }) => changes.testInputCorrection?.testOwner === testOwner);
      expect(batch?.changes.testInputCorrection).toMatchObject({ owner: inputOwner, inputFile, inputSha256, testOwner, testFile, testSha256 });
      const oldSource = e4Data(await readVersionChangeSource({ ...selection, current: after, revision: before.revision, files: [oldTdd] }),
        "query the original design and bindings from the accepted change");
      expect(oldSource.artifacts.filter(({ owner }) => owner === inputOwner || owner === testOwner)).toEqual(expect.arrayContaining([
        { owner: inputOwner, target: inputFile }, { owner: testOwner, target: testFile },
      ]));
      expect(oldSource.documents.map(({ file, sha256 }) => ({ file, sha256 }))).toEqual(before.index.documents.filter(({ file }) => file === oldTdd));

      const retiredPath = path.join(base, testFile);
      const retiredBytes = fs.readFileSync(retiredPath);
      const retiredMode = fs.statSync(retiredPath).mode & 0o777;
      const delivery = await executeOperation(base, "delivery.prepare", { ownerChunkId: testOwner, version: corrected.id,
        artifactAction: "delete", output: "memory" });
      expect(delivery).toMatchObject({ version: corrected.id, owner_chunk_id: testOwner, owner_file: oldTdd, owner_kind: "tdd-test",
        target_file: testFile, target_state: "loaded", artifact_action: "delete", before_artifact_sha256: testSha256 });
      if (!("generation_token" in delivery) || typeof delivery.generation_token !== "string") throw new Error("Expected a deletion delivery token");
      const retainedPath = path.join(base, inputFile);
      expect(fs.readFileSync(retainedPath)).toEqual(inputBytes);
      expect(e3Sha256(retiredBytes)).toBe(testSha256);
      expect(fs.readFileSync(retiredPath)).toEqual(retiredBytes);
      fs.rmSync(retiredPath);
      const beforeGates = e4ReadEvents(fixture);
      const denied = async () => {
        await expect(executeOperation(base, "version.confirm", { version: corrected.id }))
          .rejects.toMatchObject({ code: "GENERATION_INVALID", details: { effect: "none" } });
        expect(e4ReadEvents(fixture)).toEqual(beforeGates);
        expect(e4Data(await readFinalConfirmation(selection), "unmet correction gate saves no confirmation")).toBeNull();
      };
      await denied();
      expect(await executeOperation(base, "generation.registerReceipt", { generationToken: delivery.generation_token, artifactAction: "delete" }))
        .toMatchObject({ version: corrected.id, owner_chunk_id: testOwner, owner_file: oldTdd, target_file: testFile,
          artifact_action: "delete", artifact_state: "absent", before_artifact_sha256: testSha256 });
      const originals = e4Data(await readVersionArtifacts(selection), "only the deleted TEST has an original artifact entry");
      expect(originals.entries).toHaveLength(1);
      await e4ExpectArtifactOriginal(project, originals, { target: testFile, owner: testOwner, ownerFile: oldTdd,
        bytes: retiredBytes, mode: retiredMode, commit: originalFinal.binding.hostCommit });
      const plan = await currentPlan(corrected.id);
      expect(plan.runs.map(({ id }) => id).sort()).toEqual(originalPlan.runs.map(({ id }) => id).filter(id => id !== removedRun).sort());
      expect(plan.runs).toHaveLength(originalPlan.runs.length - 1);
      expect(plan.after.find(({ run }) => run === "module_generation")?.prerequisites).toEqual(["unit_generation_impl"]);
      fs.writeFileSync(retainedPath, Buffer.concat([inputBytes, Buffer.from("// drift after the receipt\n")]));
      try {
        await denied();
      } finally {
        fs.writeFileSync(retainedPath, inputBytes);
      }

      expect(await executeOperation(base, "version.confirm", { version: corrected.id })).toMatchObject({ version: corrected.id, passed: true,
        acceptance: { ran: true, passed: true, exitCode: 0 } });
      const saved = e4Data(await readFinalConfirmation(selection), "confirmed artifacts and actual revised TEST round");
      expect(saved?.request.artifactPaths).toEqual([e4IMPL_ARTIFACT, realUnitFile, e4TEST_ARTIFACT, inputFile, testFile].sort());
      if (saved === null) throw new Error("The real correction confirmation must be saved");
      e4ExpectFullPass(plan, saved.result.acceptance, originalFinal.acceptance.evidence);
      e4ExpectProcesses(fixture, beforeGates, plan);
      const beforeMerge = e4ReadEvents(fixture);
      expect(await executeOperation(base, "version.merge", { version: corrected.id })).toMatchObject({ version: corrected.id, tag_created: true });
      expect(e4ReadEvents(fixture)).toEqual(beforeMerge);
      expect(fs.readFileSync(retainedPath)).toEqual(inputBytes);
      expect(fs.existsSync(retiredPath)).toBe(false);
      const binding = e3ReadMergedBinding(root, corrected.id);
      expect(e3GitBytes(base, ["show", binding.hostCommit + ":" + inputFile])).toEqual(inputBytes);
      const promoted = await indexed({ kind: "baseline" });
      expect(promoted.graph.artifacts).toEqual(after.graph.artifacts);
      expect(promoted.graph.artifacts.some(({ target }) => target === inputFile || target === testFile)).toBe(false);
      const historical = e4Data(await readSpecSnapshot({ project, version: original }), "read the original merged version after correction");
      expect(historical.artifacts.filter(({ target }) => target === inputFile || target === testFile))
        .toEqual(oldSource.artifacts.filter(({ target }) => target === inputFile || target === testFile));
      expect(git(base, ["rev-parse", "HEAD"])).toBe(binding.hostCommit);
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(binding.docsCommit);

      const independentInput = Buffer.concat([inputBytes, Buffer.from("// independent fixture edit\n")]);
      const independentTest = "// An independent test at the formerly retired path.\n";
      let host = binding.hostCommit;
      for (const [file, content] of [[inputFile, independentInput], [testFile, independentTest]] as const) {
        writeFile(base, file, content);
        git(base, ["add", "--", file]);
        git(base, ["commit", "-m", "Independently update " + file, "--", file]);
        const head = git(base, ["rev-parse", "HEAD"]);
        expect(git(base, ["rev-parse", head + "^"])).toBe(host);
        expect(git(base, ["diff-tree", "--no-commit-id", "--name-only", "-r", head])).toBe(file);
        host = head;
      }
      const next = { project, version: "v1.2" };
      expect(e4Data(await openVersion(next), "open after independent edits to the detached paths")).toMatchObject({
        basedOn: corrected.id, phase: "empty", binding: { codeBase: binding.hostCommit },
      });
      const successor = await indexed({ kind: "version", id: next.version });
      expect(successor.history).toBeNull();
      expect(successor.graph.artifacts).toEqual(promoted.graph.artifacts);
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(binding.docsCommit);
      expect(git(base, ["rev-parse", "HEAD"])).toBe(host);
      expect(fs.readFileSync(retainedPath)).toEqual(independentInput);
      expect(fs.readFileSync(retiredPath, "utf8")).toBe(independentTest);
    });
  });

  it("confirms a reopened TDD from its accepted empty analysis and a new batch, then blocks a genuinely unconfirmed upstream change", { timeout: 240_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base), { project } = fixture;
      const version = { kind: "version", id: e3VERSION } as const;
      const snapshot = async () => e4Data(await readMutationSnapshot({ project, version }), "actual current specification");
      const modify = async (layer: "tdd" | "fsd", file: string, parent: string, id: string, note: string) => {
        const current = await snapshot();
        const document = current.semantic.documents.find((entry) => entry.file === file)!;
        const range = document.chunks.find((entry) => entry.id === id)!;
        const chunk = current.semantic.chunks.find((entry) => entry.id === id)!;
        await e4ReviewApply(project, layer, { kind: layer, file, parent }, {
          decisions: [{ id, action: "modify", before: { file, documentSha256: document.sha256, range },
            content: chunk.content + "\n" + note + "\n", reason: note }], graph: e3EmptyGraph(),
        });
        const batch = (await snapshot()).history!.batches.at(-1)!;
        expect(batch.changes.decisions.map((entry) => [entry.id, entry.action])).toEqual([[id, "modify"]]);
        return batch;
      };
      const confirmations = async (layer: Protocol.Layer) => e4Data(await readLayerConfirmations({
        project, version: e3VERSION, layer, projection: "identities",
      }), `${layer} confirmation identities`);
      const confirmedSources = async () => e4Data(await readLayerConfirmations({
        project, version: e3VERSION, layer: "tdd",
      }), "complete TDD confirmation sources");
      await e4Design(fixture);
      const initial = await snapshot();
      const Api = await import("../src/api/operations.js");
      const implScope = { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP } as const;
      const testScope = { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST } as const;
      const versionDirectory = path.join(fixture.root.root, "versions", e3VERSION);
      const changeDirectory = path.join(project.metaRoot, "changes");
      const readOwner = (state: Specs.MutationSnapshot, id: string) => state.semantic.chunks.find((entry) => entry.id === id)!;
      for (const [layer, chunk] of [["prd", e3PRD_REQ], ["fsd", e3FSD_RESP], ["tdd", e3IMPL_ROOT]] as const) {
        const records = await confirmations(layer);
        expect(records).toHaveLength(1);
        const batches = initial.history!.batches.filter((batch) => batch.validation.stage === layer);
        expect(records[0]).toMatchObject({ layer, batchIds: batches.map((batch) => batch.id),
          afterRevision: batches.at(-1)!.candidateSemanticRevision, changedChunks: expect.arrayContaining([chunk]) });
        expect(records[0]!.beforeRevision).not.toBe(records[0]!.afterRevision);
      }
      const initialFsd = initial.history!.batches.find(({ validation }) => validation.stage === "fsd")!;
      const initialTdd = (await confirmations("tdd"))[0]!;
      const firstDelivery = await e4Prepare(project);
      e4Data(await reopenLayer({ project, layer: "tdd" }), "reopen the TDD without a new source");
      expect(await confirmations("tdd")).toEqual([]);
      expect(e2ReadMeta(project).lifecycle?.invalidatedBatchIds).toEqual(expect.arrayContaining(initialTdd.batchIds));
      const retryDiscussion = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: implScope }),
        "discuss the retained TDD without a new FSD source");
      expect(retryDiscussion.input.targetStates?.some(({ id }) => id === e3IMPL_ROOT) ?? false).toBe(false);
      const previous = await snapshot();
      const { file, sha256, chunks } = previous.semantic.documents.find(({ file }) => file === e3IMPL_FILE)!;
      const beforeRejected = managedSnapshot(fixture.root);
      const unselected = e4Failure(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST,
        contextToken: retryDiscussion.contextToken, changes: { graph: e3EmptyGraph(), decisions: [{
          id: e3IMPL_ROOT, action: "modify", reason: "Attempt a change without a new upstream source",
          before: { file, documentSha256: sha256, range: chunks.find(({ id }) => id === e3IMPL_ROOT)! },
          content: readOwner(previous, e3IMPL_ROOT).content + "\nUnselected design draft.\n",
        }] } }), "SPEC_INVALID");
      expect(unselected.details).toMatchObject({ effect: "none", issues: [expect.objectContaining({ file, chunk: e3IMPL_ROOT })] });
      e4Failure(await prepareGeneration({ project, tdd: e3IMPL_FILE }), "TDD_NOT_CONFIRMED");
      expectManagedUnchanged(fixture.root, beforeRejected);
      const retainedFiles = treeDigest(versionDirectory);
      const retainedChanges = treeDigest(changeDirectory);
      for (const scope of [implScope, testScope]) {
        await e4ReviewApply(project, "tdd", scope, { decisions: [], graph: e3EmptyGraph() });
      }
      const reopened = e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the retained TDD decisions after a TDD-only reopen");
      expect(reopened.confirmedBatchIds).toEqual(initialTdd.batchIds);
      const tddIds = [e3IMPL_ROOT, e3IMPL_TEST, e3TEST_ROOT, e3TEST_TEST].sort();
      expect([...reopened.confirmedChunks].sort()).toEqual(tddIds);
      expect(await confirmations("tdd")).toEqual([initialTdd, expect.objectContaining({ layer: "tdd",
        batchIds: [], beforeRevision: initialTdd.afterRevision, afterRevision: initialTdd.afterRevision, changedChunks: [] })]);
      expectSameDigest(retainedFiles, treeDigest(versionDirectory));
      expectSameDigest(retainedChanges, treeDigest(changeDirectory));
      expect((await e4Prepare(project)).token).not.toBe(firstDelivery.token);

      const fsdScope = { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT } as const;
      const confirmNewPrdSource = async (note: string) => {
        const oldDesign = await snapshot();
        expect(e4Data(await reopenLayer({ project, layer: "prd" }), "reopen the original requirement").phase).toBe("prd-creating");
        const document = oldDesign.semantic.documents.find(({ file }) => file === e3PRD_FILE)!;
        await e4ReviewApply(project, "prd", { kind: "prd", file: e3PRD_FILE }, { graph: e3EmptyGraph(), decisions: [{
          id: e3PRD_REQ, action: "modify", reason: note,
          before: { file: e3PRD_FILE, documentSha256: document.sha256, range: document.chunks.find(({ id }) => id === e3PRD_REQ)! },
          content: readOwner(oldDesign, e3PRD_REQ).content + "\n" + note + "\n",
        }] });
        e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the new requirement source");
        return oldDesign;
      };
      const confirmNewFsdSource = async (note: string) => {
        const oldDesign = await confirmNewPrdSource(note);
        const fsd = e4Data(await reviewLayer({ project, layer: "fsd", request: e3REQUEST, scope: fsdScope }),
          "read the affected FSD responsibility");
        expect(fsd.input.targetStates).toEqual(expect.arrayContaining([expect.objectContaining({ id: e3FSD_RESP, state: "ready",
          sources: expect.arrayContaining([expect.objectContaining({ source_id: e3PRD_REQ })]) })]));
        const upstream = await modify("fsd", e3FSD_FILE, e3PRD_ROOT, e3FSD_RESP, note);
        expect(await Api.executeOperation(project.cwd, "version.status", { version: e3VERSION }))
          .toMatchObject({ phase: "fsd-creating", working: expect.arrayContaining([e3FSD_RESP]) });
        const unconfirmedFiles = managedSnapshot(fixture.root);
        expect(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: implScope }))
          .toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
        const denied = e4Failure(await prepareGeneration({ project, tdd: e3IMPL_FILE }), "TDD_NOT_CONFIRMED");
        expect(denied.details).toMatchObject({ effect: "none", issues: [expect.objectContaining({
          code: "TDD_NOT_CONFIRMED", severity: "block", message: expect.stringContaining("fsd-creating"),
        })] });
        expectManagedUnchanged(fixture.root, unconfirmedFiles);
        expect(e4Data(await confirmLayer({ project, layer: "fsd", review: await e4FsdReview(fixture, e3VERSION) }),
          "single-root actual FSD confirmation").phase).toBe("fsd-confirm");
        const [confirmed] = await confirmations("fsd");
        expect(confirmed).toMatchObject({ layer: "fsd", batchIds: [upstream.id],
          afterRevision: upstream.candidateSemanticRevision, changedChunks: [e3FSD_RESP] });
        const discussion = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: implScope }),
          "read the newly confirmed FSD source for the implementation");
        expect(discussion.input.upstreamChanges.filter(({ source }) => source === e3FSD_RESP)).toEqual([
          expect.objectContaining({ confirmationId: confirmed!.id, batchId: upstream.id, batchIds: [upstream.id],
            beforeRevision: confirmed!.beforeRevision, afterRevision: confirmed!.afterRevision,
            before: expect.objectContaining({ content: readOwner(oldDesign, e3FSD_RESP).content }),
            after: expect.objectContaining({ content: expect.stringContaining(note) }) }),
        ]);
        return confirmed!;
      };

      const implementationDetails = ["Preserve the first implementation detail.", "Preserve the second implementation detail."] as const;
      let latestImplementationBatch: string | undefined;
      for (const note of implementationDetails) {
        const upstream = await confirmNewFsdSource(note);
        const before = await snapshot();
        const change = await modify("tdd", e3IMPL_FILE, e3FSD_RESP, e3IMPL_ROOT, note);
        latestImplementationBatch = change.id;
        const updated = await snapshot();
        const workingAfterChange = e4Data(await readLayerWorkingState({ project, version: e3VERSION }), "accepted implementation change");
        expect(workingAfterChange?.state.acceptedFiles.find(({ file }) => file === e3IMPL_FILE)).toMatchObject({ batchId: change.id,
          confirmationSources: expect.arrayContaining([{ confirmationId: upstream.id, source: e3FSD_RESP, target: e3IMPL_ROOT }]) });

        const remaining = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: implScope }),
          "review the remaining implementation TEST obligation");
        expect(remaining.input.requiredDecisions).toEqual([e3IMPL_TEST]);
        expect(remaining.input.targetStates).toEqual([expect.objectContaining({ id: e3IMPL_TEST, state: "ready", blocked_by: [],
          sources: expect.arrayContaining([expect.objectContaining({ source_id: e3FSD_RESP,
            confirmation_id: upstream.id, batch_id: upstream.batchIds[0] })]) })]);
        e4Data(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST, contextToken: remaining.contextToken,
          changes: { decisions: [], graph: e3EmptyGraph() } }), "accept the implementation TEST without changing its design");

        const covered = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: testScope }),
          "review the test artifact against the newly accepted implementation");
        expect(covered.input.upstreamChanges.filter(({ source }) => source === e3IMPL_ROOT)).toEqual([expect.objectContaining({
          confirmationId: null, batchId: change.id, batchIds: [change.id], targetChunks: [e3TEST_ROOT],
          afterRevision: change.candidateSemanticRevision,
          before: expect.objectContaining({ content: readOwner(before, e3IMPL_ROOT).content }),
          after: expect.objectContaining({ content: readOwner(updated, e3IMPL_ROOT).content }),
        })]);
        e4Data(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST, contextToken: covered.contextToken,
          changes: { decisions: [], graph: e3EmptyGraph() } }), "accept the new covered implementation source");
        const afterEmptyAcceptance = await snapshot();
        expect(afterEmptyAcceptance.history).toEqual(updated.history);
        expect(afterEmptyAcceptance.semantic).toEqual(updated.semantic);

        const confirmation = e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the new implementation decision");
        expect(confirmation.confirmedBatchIds).toContain(change.id);
        expect([...confirmation.confirmedChunks].sort()).toEqual(tddIds);
        const [identity] = await confirmations("tdd");
        expect(identity).toMatchObject({ layer: "tdd", batchIds: [change.id],
          afterRevision: change.candidateSemanticRevision, changedChunks: [e3IMPL_ROOT] });
        const [source] = await confirmedSources();
        expect(source).toMatchObject(identity!);
        const after = await snapshot();
        expect(confirmation.revision).toBe(after.revision);
        expect(source!.before.chunks.find(({ id }) => id === e3IMPL_ROOT)?.content).toBe(readOwner(before, e3IMPL_ROOT).content);
        expect(source!.after.chunks.find(({ id }) => id === e3IMPL_ROOT)?.content).toBe(readOwner(after, e3IMPL_ROOT).content);
        const accepted = e4Data(await readLayerWorkingState({ project, version: e3VERSION }), "current accepted implementation source");
        expect(accepted?.state.acceptedFiles.find(({ file }) => file === e3IMPL_FILE)).toMatchObject({
          batchId: null, retainedEpoch: accepted?.state.epochs.tdd,
          source: { selection: { sourceRevision: change.candidateSemanticRevision } },
          confirmationSources: expect.arrayContaining([
            { confirmationId: upstream.id, source: e3FSD_RESP, target: e3IMPL_ROOT },
            { confirmationId: upstream.id, source: e3FSD_RESP, target: e3IMPL_TEST },
          ]),
        });
      }

      if (latestImplementationBatch === undefined) throw new Error("The implementation updates did not record a batch");
      const upstream = await confirmNewFsdSource("The independently tested implementation contract must account for this requirement.");
      const testDiscussion = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: testScope }),
        "review the module test affected by the newly confirmed contract");
      expect(testDiscussion.input.upstreamChanges).toEqual(expect.arrayContaining([expect.objectContaining({
        confirmationId: upstream.id, source: e3FSD_RESP, targetChunks: expect.arrayContaining([e3TEST_ROOT]),
      })]));
      const added = await modify("tdd", e3TEST_FILE, e3FSD_TEST, e3TEST_ROOT, "Record the new independent test design detail.");
      const workingAfterChange = e4Data(await readLayerWorkingState({ project, version: e3VERSION }), "accepted test design change");
      expect(workingAfterChange?.state.acceptedFiles.find(({ file }) => file === e3TEST_FILE)).toMatchObject({ batchId: added.id });
      const beforeEmpty = await snapshot();
      const beforeEmptyFiles = treeDigest(versionDirectory);
      const beforeEmptyChanges = treeDigest(changeDirectory);
      await e4ReviewApply(project, "tdd", implScope, { decisions: [], graph: e3EmptyGraph() });
      await e4ReviewTestDesign(project);
      const afterEmpty = await snapshot();
      expect(afterEmpty.history).toEqual(beforeEmpty.history);
      expect(afterEmpty.semantic).toEqual(beforeEmpty.semantic);
      expectSameDigest(beforeEmptyFiles, treeDigest(versionDirectory));
      expectSameDigest(beforeEmptyChanges, treeDigest(changeDirectory));
      const working = e4Data(await readLayerWorkingState({ project, version: e3VERSION }), "current real retained and new TDD sources");
      if (working === null) throw new Error("Reopened TDD has no current analysis sources");
      const accepted = working.state.acceptedFiles.find(({ file }) => file === e3IMPL_FILE)!;
      expect(accepted).toMatchObject({ batchId: null, retainedEpoch: working.state.epochs.tdd,
        confirmationSources: expect.arrayContaining([
          { confirmationId: upstream.id, source: e3FSD_RESP, target: e3IMPL_ROOT },
          { confirmationId: upstream.id, source: e3FSD_RESP, target: e3IMPL_TEST },
        ]) });
      const acceptedTest = working.state.acceptedFiles.find(({ file }) => file === e3TEST_FILE);
      expect(acceptedTest).toMatchObject({
        batchId: null, retainedEpoch: working.state.epochs.tdd,
        source: { selection: { sourceRevision: added.candidateSemanticRevision } },
        confirmationSources: expect.arrayContaining([{ confirmationId: upstream.id, source: e3FSD_RESP, target: e3TEST_ROOT }]),
      });
      const confirmed = e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm existing and new batches together");
      expect(confirmed.confirmedBatchIds).toEqual(expect.arrayContaining([latestImplementationBatch, added.id]));
      const [identity] = await confirmations("tdd");
      expect(identity).toMatchObject({ layer: "tdd", batchIds: [added.id],
        afterRevision: added.candidateSemanticRevision, changedChunks: [e3TEST_ROOT] });
      const [source] = await confirmedSources();
      expect(source).toMatchObject(identity!);
      expect(source!.after.chunks.find(({ id }) => id === e3TEST_ROOT)?.content)
        .toContain("Record the new independent test design detail.");
      expect([...confirmed.confirmedChunks].sort()).toEqual(tddIds);
      expect(await Api.executeOperation(project.cwd, "version.status", { version: e3VERSION }))
        .toMatchObject({ phase: "tdd-confirm", working: [], staged: [], committed: expect.arrayContaining(tddIds) });
      const batches = e2ReadMeta(project).lifecycle!;
      expect(batches.committedBatchIds).toEqual(expect.arrayContaining([latestImplementationBatch, added.id]));
      expect(batches.invalidatedBatchIds).not.toContain(latestImplementationBatch);
      const current = await snapshot();
      expect(confirmed.revision).toBe(current.revision);
      const retained = e4Data(await readLayerSource({ project, version: e3VERSION, source: accepted.source }), "real accepted implementation source");
      if (accepted.source.selection === undefined || acceptedTest?.source.selection === undefined) {
        throw new Error("Expected both TDDs to retain their real file selections");
      }
      const readInputs = { project, version: e3VERSION };
      const changePath = path.join(project.cwd, accepted.source.path);
      const layerFile = "project-docs/.meta/spec-lifecycle/" + e3VERSION + ".json";
      const layerPath = path.join(project.cwd, layerFile);
      const metadataPath = metaPathOf(fixture.root, e3VERSION);
      const historyPath = path.join(project.metaRoot, "spec-history", e3VERSION + ".json");
      const layerBytes = fs.readFileSync(layerPath);
      const changeBytes = fs.readFileSync(changePath);
      const originalTestBatch = initial.history!.batches.find(({ changes }) =>
        changes.decisions.some(({ id, action }) => id === e3TEST_ROOT && action === "add"));
      if (originalTestBatch === undefined) throw new Error("Missing the TEST document's first accepted batch");
      const originalTestChange = e4ReadLayerChange(project, originalTestBatch.id);
      const recordedTest = e4ReadLayerChange(project, added.id);
      const originalTestDocument = initial.semantic.documents.find(({ file }) => file === e3TEST_FILE)!;
      expect(recordedTest.before.rows.documents?.[e3TEST_FILE])
        .toEqual(e4PreviousDocument(e3TEST_FILE, originalTestDocument.content, originalTestChange));
      const metadataBytes = fs.readFileSync(metadataPath);
      const historyBytes = fs.readFileSync(historyPath);
      const beforeReads = managedSnapshot(fixture.root);
      expect(accepted.source.path).toBe(acceptedTest.source.path);
      expect(accepted.source.sha256).toBe(e3Sha256(changeBytes));
      expect(acceptedTest.source.sha256).toBe(accepted.source.sha256);
      expect([accepted.source.selection.file, acceptedTest.source.selection.file]).toEqual([e3IMPL_FILE, e3TEST_FILE]);

      const yaml = await import("../src/foundation/yaml.js");
      const reads = vi.spyOn(e4MutableFs.promises, "readFile");
      const decodes = vi.spyOn(yaml, "decodeRecord");
      const expectRead = (file: string, original: Buffer, count: number) => {
        expect(reads.mock.calls.filter(([name]) => typeof name === "string" && path.resolve(name) === file), file)
          .toHaveLength(count);
        expect(decodes.mock.calls.filter(([{ bytes }]) => original.equals(Buffer.from(bytes))), file)
          .toHaveLength(count);
      };
      const readImplementation = () => readLayerSource({ ...readInputs, source: accepted.source }, current, "current");
      const readTest = () => readLayerSource({ ...readInputs, source: acceptedTest.source }, current);
      const readObservedHistory = () => readLayerSemanticObservation({ ...readInputs, snapshot: current.semantic });
      const readVersionFacts = () => Promise.all([readVersionHeader(readInputs), readObservedHistory()]);
      const expectedVersionFacts = [
        { ok: true, data: { version: e3VERSION, phase: "tdd-confirm", basedOn: null, revision: current.revision, merged: false } },
        { ok: true, data: { semantic: current.semantic, history: current.history } },
      ];
      const expectVersionFactReads = (count: number) => {
        expectRead(metadataPath, metadataBytes, count);
        expectRead(historyPath, historyBytes, count);
      };
      try {
        const { scopedTest, readFactsAfterSuccess } = await withLayerSourceReads(async () => {
          const [workingResult, round, observation, confirmation] = await Promise.all([
            readLayerWorkingState(readInputs),
            readLayerRound({ ...readInputs, project: { ...project } }),
            readObservedHistory(),
            readLayerConfirmations({ ...readInputs, layer: "tdd", projection: "identities" }, current),
          ]);
          const capture = e4Data(workingResult, "read the lifecycle shared by both TDD sources");
          if (capture === null) throw new Error("Expected the current lifecycle for both selections");
          expect(capture.state.acceptedFiles).toEqual(working.state.acceptedFiles);
          capture.state.epochs.tdd++;
          capture.before[0] = 0;
          expect(e4Data(await readLayerWorkingState(readInputs), "a returned capture cannot change other reads"))
            .toMatchObject({ state: { epochs: working.state.epochs }, before: new Uint8Array(layerBytes) });
          expect(e4Data(round, "read the shared round")).toEqual({
            instanceId: working.state.instanceId, tddEpoch: working.state.epochs.tdd,
          });
          expect(e4Data(observation, "read the shared semantic observation")).toEqual({
            semantic: current.semantic, history: current.history,
          });
          expect(e4Data(confirmation, "read the confirmation of the shared change")[0]).toEqual(identity);
          const [implementationSource, testSource, nestedFacts] = await withLayerSourceReads(() => Promise.all([
            readImplementation(), readTest(), readVersionFacts(),
          ]));
          expect(nestedFacts).toEqual(expectedVersionFacts);
          expect(e4Data(implementationSource, "read the implementation selection")).toEqual(retained);
          const tests = e4Data(testSource, "read the independent TEST selection from the same change");
          expect(tests.revision).toBe(acceptedTest.source.revision);
          expect(tests.documents.find(({ file }) => file === e3TEST_FILE))
            .toEqual(current.semantic.documents.find(({ file }) => file === e3TEST_FILE));
          expect(tests.chunks.filter(({ file }) => file === e3TEST_FILE))
            .toEqual(current.semantic.chunks.filter(({ file }) => file === e3TEST_FILE));
          const selection = accepted.source.selection!;
          const wrongSelection = { ...accepted.source, selection: { ...selection, testChunks: [...selection.testChunks, "[TDD]-unknown:TEST"] } };
          expect(await readLayerSource({ ...readInputs, source: wrongSelection }, current)).toMatchObject({
            ok: false, code: "SOURCE_INVALID", details: { effect: "none", issues: [expect.objectContaining({ file: e3IMPL_FILE })] },
          });
          expect(e4Data(await readImplementation(), "a rejected selection does not invalidate a valid source")).toEqual(retained);
          return { scopedTest: tests, readFactsAfterSuccess: AsyncResource.bind(readVersionFacts) };
        });
        expectRead(layerPath, layerBytes, 1);
        expectRead(changePath, changeBytes, 1);
        expectRead(originalTestChange.absolute, originalTestChange.bytes, 1);
        expectVersionFactReads(1);

        const [independentImplementation, independentTest] = await Promise.all([
          withLayerSourceReads(readImplementation), withLayerSourceReads(readTest),
        ]);
        expect(e4Data(independentImplementation, "the independent current scope rereads the originals")).toEqual(retained);
        expect(e4Data(independentTest, "the independent historical scope rereads the originals")).toEqual(scopedTest);
        expectRead(layerPath, layerBytes, 3);
        expectRead(changePath, changeBytes, 3);
        expectRead(originalTestChange.absolute, originalTestChange.bytes, 3);
        expect(await readFactsAfterSuccess()).toEqual(expectedVersionFacts);
        expectRead(layerPath, layerBytes, 4);
        expectRead(changePath, changeBytes, 3);
        expectVersionFactReads(2);
        expectManagedUnchanged(fixture.root, beforeReads);

        reads.mockClear();
        decodes.mockClear();
        const storedLayer = JSON.parse(layerBytes.toString("utf8")) as typeof working.state;
        const badLayer = Buffer.from(JSON.stringify({ ...storedLayer, version: "v9.9" }) + "\n");
        fs.writeFileSync(layerPath, badLayer);
        await withLayerSourceReads(async () => {
          const failed = { ok: false, code: "SOURCE_INVALID", details: { effect: "none", issues: [expect.objectContaining({ file: layerFile })] } };
          expect(await readLayerRound(readInputs)).toMatchObject(failed);
          expect(await readImplementation()).toMatchObject(failed);
        });
        expectRead(layerPath, badLayer, 1);
        expectRead(changePath, changeBytes, 0);
        expect(fs.readFileSync(layerPath)).toEqual(badLayer);
        fs.writeFileSync(layerPath, layerBytes);

        reads.mockClear();
        decodes.mockClear();
        const changedBytes = Buffer.concat([changeBytes, Buffer.from("\n")]);
        fs.writeFileSync(changePath, changedBytes);
        const failure = new Error("stop the failed read scope");
        let readAfterFailure: typeof readImplementation | undefined;
        let readFactsAfterFailure: typeof readVersionFacts | undefined;
        await expect(withLayerSourceReads(async () => {
          const failed = { ok: false, code: "SOURCE_INVALID", details: { effect: "none",
            issues: [expect.objectContaining({ file: accepted.source.path })] } };
          expect(await readImplementation()).toMatchObject(failed);
          expect(await readTest()).toMatchObject(failed);
          readAfterFailure = AsyncResource.bind(readImplementation);
          await withLayerSourceReads(async () => {
            expect(await readVersionFacts()).toEqual(expectedVersionFacts);
            readFactsAfterFailure = AsyncResource.bind(readVersionFacts);
            throw failure;
          });
        })).rejects.toBe(failure);
        expectRead(layerPath, layerBytes, 1);
        expectRead(changePath, changedBytes, 1);
        expectVersionFactReads(1);
        expect(fs.readFileSync(changePath)).toEqual(changedBytes);
        fs.writeFileSync(changePath, changeBytes);

        reads.mockClear();
        decodes.mockClear();
        expect(e4Data(await readAfterFailure!(), "a callback from a failed scope reads the restored originals")).toEqual(retained);
        expectRead(layerPath, layerBytes, 1);
        expectRead(changePath, changeBytes, 1);
        expect(await readFactsAfterFailure!()).toEqual(expectedVersionFacts);
        expectRead(layerPath, layerBytes, 2);
        expectRead(changePath, changeBytes, 1);
        expectVersionFactReads(1);
      } finally {
        decodes.mockRestore();
        reads.mockRestore();
        fs.writeFileSync(layerPath, layerBytes);
        fs.writeFileSync(changePath, changeBytes);
      }
      expectManagedUnchanged(fixture.root, beforeReads);

      const rootChanges = current.history!.batches.filter(({ validation, changes }) => validation.stage === "tdd" &&
        changes.decisions.some(({ id, action }) => id === e3IMPL_ROOT && (action === "add" || action === "modify")));
      expect(rootChanges).toHaveLength(3);
      const [birth, firstEdit, secondEdit] = rootChanges.map(({ id }) => e4ReadLayerChange(project, id));
      if (birth === undefined || firstEdit === undefined || secondEdit === undefined) {
        throw new Error("Expected the birth and two actual edits of the implementation");
      }
      const rootAfterBirth = initial.semantic.documents.find(({ file }) => file === e3IMPL_FILE)!;
      expect(firstEdit.before.rows.documents?.[e3IMPL_FILE])
        .toEqual(e4PreviousDocument(e3IMPL_FILE, rootAfterBirth.content, birth));
      const readSecondEdit = () => readLayerChangeIdentity({ ...readInputs, batchId: secondEdit.record.id });
      const secondIdentity = e4Data(await readSecondEdit(), "read the bound second edit");
      fs.rmSync(birth.absolute);
      try {
        expect(await readLayerChangeIdentity({ ...readInputs, batchId: firstEdit.record.id }))
          .toMatchObject({ ok: false, code: "SOURCE_MISSING", details: { effect: "none", issues: [expect.objectContaining({ file: birth.file })] } });
        expect(e4Data(await readSecondEdit(), "resolve only the immediate predecessor's after bytes")).toEqual(secondIdentity);
      } finally {
        fs.writeFileSync(birth.absolute, birth.bytes);
      }
      expectManagedUnchanged(fixture.root, beforeReads);
      const implementation = readOwner(current, e3IMPL_ROOT);
      expect(retained.chunks.find(({ id }) => id === e3IMPL_ROOT)).toEqual(implementation);
      for (const note of implementationDetails) expect(implementation.content).toContain(note);
      expect((await e4Prepare(project)).record.target).toBe(e4IMPL_ARTIFACT);
      expect((await e4Prepare(project, e3TEST_FILE)).record.target).toBe(e4TEST_ARTIFACT);
      expectSameDigest(beforeEmptyFiles, treeDigest(versionDirectory));

      const fsdChanges = current.history!.batches.filter(({ validation, changes }) => validation.stage === "fsd" &&
        changes.decisions.some(({ id, action }) => id === e3FSD_RESP && action === "modify"));
      expect(fsdChanges).toHaveLength(implementationDetails.length + 1);
      const latestFsd = fsdChanges.at(-1)!;
      await confirmNewPrdSource("Reassess the retained FSD body against this newly confirmed requirement.");
      const unacceptedFsd = await snapshot();
      expect(readOwner(unacceptedFsd, e3FSD_RESP).content).toBe(readOwner(current, e3FSD_RESP).content);
      expect(e2ReadMeta(project).lifecycle?.invalidatedBatchIds).toContain(latestFsd.id);
      // Open FSD through the normal version transition while leaving its sole pending source untouched.
      const head = e4Data(await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }), "indexed FSD progress source");
      const opened = e4Data(await prepareVersionProgress({ project, version: version.id, before: head, working: head, layer: "fsd",
        expectedPhase: "prd-confirm", nextPhase: "fsd-creating", commit: "none" }), "open FSD without accepting its pending source");
      e4Data(await commitWriteSet({ writeSet: opened.writes }), "save the FSD phase transition");
      const beforeFsdRejection = managedSnapshot(fixture.root);
      const confirmFsd = async () => confirmLayer({ project, layer: "fsd", review: await e4FsdReview(fixture, e3VERSION) });
      const refusedFsd = e4Failure(await confirmFsd());
      expect(["SPEC_INVALID", "IMPACT_UNRESOLVED"]).toContain(refusedFsd.code);
      expect(refusedFsd.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
        expect.objectContaining({ file: e3FSD_FILE, chunk: e3FSD_RESP, severity: "block" }),
      ]) });
      expectManagedUnchanged(fixture.root, beforeFsdRejection);
      expect(await confirmations("fsd")).toEqual([]);

      const discussion = e4Data(await reviewLayer({ project, layer: "fsd", request: e3REQUEST, scope: fsdScope }),
        "discuss the current source of the retained responsibility");
      const currentPrd = (await confirmations("prd")).at(-1)!;
      expect(discussion.input.targetStates).toEqual(expect.arrayContaining([expect.objectContaining({ id: e3FSD_RESP,
        sources: expect.arrayContaining([expect.objectContaining({ source_id: e3PRD_REQ, confirmation_id: currentPrd.id })]),
      })]));
      e4Data(await applyLayerDecision({ project, layer: "fsd", request: e3REQUEST, contextToken: discussion.contextToken,
        changes: { decisions: [], graph: e3EmptyGraph() } }), "accept the new source without rewriting the retained FSD body");
      const settledFsd = await snapshot();
      expect(settledFsd.semantic).toEqual(unacceptedFsd.semantic);
      expect(settledFsd.history).toEqual(unacceptedFsd.history);
      const reconfirmedFsd = e4Data(await confirmFsd(), "reconfirm the retained FSD after accepting its current source");
      const effectiveFsdIds = [initialFsd.id, latestFsd.id];
      expect(reconfirmedFsd).toMatchObject({ phase: "fsd-confirm", confirmedBatchIds: effectiveFsdIds });

      const incremental = (await confirmations("fsd")).at(-1)!;
      expect(incremental).toMatchObject({ layer: "fsd", batchIds: [], changedChunks: [] });
      expect(incremental.beforeRevision).toBe(incremental.afterRevision);
      const persisted = e4Data(await readLayerWorkingState({ project, version: version.id }), "saved evidence for the FSD reconfirmation");
      const activeConfirmation = persisted?.state.confirmations?.filter(({ layer, invalidated }) => layer === "fsd" && !invalidated).at(-1);
      expect(activeConfirmation?.id).toBe(incremental.id);
      expect(activeConfirmation?.changes.map(({ id }) => id)).toEqual(effectiveFsdIds);

      const mergeBatches = e4Data(effectiveVersionBatches({ meta: e2ReadMeta(project), history: settledFsd.history }),
        "select the effective history consumed by merge");
      expect(mergeBatches.filter(({ validation }) => validation.stage === "fsd")).toEqual([initialFsd, latestFsd]);
    });
  });

  it("rejects every missing reopened TDD source and promotes the last accepted body for each chunk", { timeout: 300_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base), { project, root } = fixture;
      await e4Design(fixture);
      await e4Generate(fixture);
      await e4Configure(fixture);
      const parent = await e4Confirm(fixture);
      e4Data(await mergeVersion({ project, version: parent.version, accepted: true,
        confirmationToken: parent.confirmationToken }), "merge the original two-file TDD design");
      const baselineRef = { kind: "baseline" } as const;
      const version = { kind: "version", id: "v1.1" } as const;
      const selection = { project, version: version.id };
      const snapshot = async (ref: Protocol.VersionRef = version) =>
        e4Data(await readMutationSnapshot({ project, version: ref }), "two-file TDD source");
      const baseline = await snapshot(baselineRef);
      expect(e4Data(await openVersion(selection), "open the indexed successor").basedOn).toBe(parent.version);
      const prdScope = { kind: "prd", file: e3PRD_FILE } as const;
      const fsdScope = { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT } as const;
      const implScope = { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP } as const;
      const testScope = { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST } as const;
      const retain = (scope: typeof implScope | typeof testScope) =>
        e4ReviewApply(project, "tdd", scope, { decisions: [], graph: e3EmptyGraph() });
      const chunk = (source: Specs.MutationSnapshot, id: Protocol.ChunkId) =>
        source.semantic.chunks.find((entry) => entry.id === id)!;
      const edit = (source: Specs.MutationSnapshot, id: Protocol.ChunkId, note: string,
        originalContent = chunk(source, id).content): Specs.Decision => {
        const file = chunk(source, id).file;
        const document = source.semantic.documents.find((entry) => entry.file === file)!;
        return { id, action: "modify", reason: note, content: originalContent + "\n" + note + "\n",
          before: { file, documentSha256: document.sha256, range: document.chunks.find((entry) => entry.id === id)! } };
      };
      const accept = async (scope: typeof prdScope | typeof fsdScope | typeof implScope | typeof testScope,
        decisions: Specs.Decision[]): Promise<Specs.ChangeBatch> => {
        await e4ReviewApply(project, scope.kind, scope, { decisions, graph: e3EmptyGraph() });
        const batch = (await snapshot()).history!.batches.at(-1)!;
        expect(batch.changes.decisions.map(({ id, action }) => [id, action])).toEqual(decisions.map(({ id }) => [id, "modify"]));
        return batch;
      };
      const advanceUpstream = async (note: string) => {
        await accept(prdScope, [edit(await snapshot(), e3PRD_REQ, note)]);
        e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the revised requirement");
        await accept(fsdScope, [edit(await snapshot(), e3FSD_RESP, note)]);
        e4Data(await confirmLayer({ project, layer: "fsd", review: await e4FsdReview(fixture, version.id) }),
          "confirm the implementation's new upstream design");
      };
      const confirmTdd = () => confirmLayer({ project, layer: "tdd" });
      await advanceUpstream("Clarify the first governed version of the implementation contract.");
      const original = await snapshot();
      const oldDetail = "First implementation interpretation Ω.";
      const finalDetail = "Latest implementation interpretation 确认.";
      const shared = await accept(implScope, [edit(original, e3IMPL_ROOT, oldDetail),
        edit(original, e3IMPL_TEST, "Keep the reviewed unit criterion for both interpretations.")]);
      await retain(testScope);
      expect(e4Data(await confirmTdd(), "confirm both members of the first TDD batch").confirmedBatchIds).toContain(shared.id);

      e4Data(await reopenLayer({ project, layer: "prd" }), "open a second real upstream change");
      await advanceUpstream("Clarify the second governed version of the implementation contract.");
      const middle = await snapshot();
      const latest = await accept(implScope, [edit(middle, e3IMPL_ROOT, finalDetail, chunk(original, e3IMPL_ROOT).content)]);
      await retain(implScope);
      const other = await accept(testScope, [edit(await snapshot(), e3TEST_ROOT, "Keep the independently reviewed module test design.")]);
      await retain(testScope);
      e4Data(await confirmTdd(), "confirm the superseding root and the second TDD");

      expect(e4Data(await reopenLayer({ project, layer: "tdd" }), "reopen only the TDD layer").phase).toBe("tdd-creating");
      const reopened = await snapshot();
      expect(e2ReadMeta(project, version.id).lifecycle?.invalidatedBatchIds)
        .toEqual(expect.arrayContaining([shared.id, latest.id, other.id]));
      await retain(implScope);
      await retain(testScope);
      expect((await snapshot()).history).toEqual(reopened.history);
      expect((await snapshot()).semantic).toEqual(reopened.semantic);
      const workingState = async () => {
        const capture = e4Data(await readLayerWorkingState(selection), "read the current TDD acceptances");
        if (capture === null) throw new Error("Expected the working lifecycle and its real acceptance sources");
        return capture;
      };
      const retained = await workingState();
      for (const { file } of [implScope, testScope]) {
        expect(retained.state.acceptedFiles.find((entry) => entry.file === file)).toMatchObject({
          batchId: null, retainedEpoch: retained.state.epochs.tdd, source: { selection: { file } },
        });
      }
      const impl = [e3IMPL_ROOT, e3IMPL_TEST].sort().map((id) => ({ file: e3IMPL_FILE, chunk: id }));
      const test = [{ file: e3TEST_FILE, chunk: e3TEST_ROOT }];
      for (const { scopes, issues } of [
        { scopes: [implScope], issues: impl },
        { scopes: [testScope, implScope], issues: [...impl, ...test] },
      ]) {
        const capture = await workingState();
        const omitted = new Set<string>(scopes.map(({ file }) => file));
        expect(capture.state.acceptedFiles.filter(({ file }) => omitted.has(file)))
          .toHaveLength(scopes.length);
        // Remove only the selected current acceptances. Keep the applied bodies,
        // immutable history and all earlier confirmations as real fixture data.
        const writes = e4Data(planLayerWorkingState({ project, capture,
          state: { ...capture.state, acceptedFiles: capture.state.acceptedFiles.filter(({ file }) => !omitted.has(file)) } }),
          "isolate absent TDD acceptance sources");
        expect(writes.changes.map(({ path }) => path)).toEqual(["project-docs/.meta/spec-lifecycle/" + version.id + ".json"]);
        e4Data(await commitWriteSet({ writeSet: writes }), "apply the negative fixture once");
        expect((await snapshot()).semantic).toEqual(reopened.semantic);
        expect((await snapshot()).history).toEqual(reopened.history);
        const blocked = await workingState();
        const beforeRejection = managedSnapshot(root);
        const denied = e4Failure(await confirmTdd(), "IMPACT_UNRESOLVED");
        expect(denied.details?.effect).toBe("none");
        expect(denied.details?.issues.map(({ code, severity, field, file, chunk }) => ({ code, severity, field, file, chunk })))
          .toEqual(issues.map((issue) => ({ ...issue, code: "IMPACT_UNRESOLVED", severity: "block", field: "confirmationSources" })));
        expect(e4Data(await readVersionSnapshot(selection), "rejection keeps the TDD open").phase).toBe("tdd-creating");
        e4Failure(await prepareGeneration({ project, tdd: e3IMPL_FILE }), "TDD_NOT_CONFIRMED");
        expect(await workingState()).toEqual(blocked);
        expectManagedUnchanged(root, beforeRejection);
        for (const scope of scopes) await retain(scope);
      }

      const confirmed = e4Data(await confirmTdd(), "confirm once each changed chunk has a current design source");
      const current = await snapshot();
      const effective = e4Data(effectiveVersionBatches({ meta: e2ReadMeta(project, version.id), history: current.history }),
        "read the same effective batches used by promotion");
      expect(confirmed).toMatchObject({ phase: "tdd-confirm", confirmedBatchIds: [shared.id, latest.id, other.id] });
      expect(effective.filter(({ validation }) => validation.stage === "tdd")).toEqual([shared, latest, other]);
      expect(current.history).toEqual(reopened.history);

      const document = (snapshot: Specs.MutationSnapshot) => snapshot.semantic.documents.find(({ file }) => file === e3IMPL_FILE)!;
      const firstDocument = document(original), middleDocument = document(middle), lastDocument = document(current);
      expect(firstDocument.content).toBe(document(baseline).content);
      expect(new Set([firstDocument.sha256, middleDocument.sha256, lastDocument.sha256]).size).toBe(3);
      const firstChange = e4ReadLayerChange(project, shared.id);
      const lastChange = e4ReadLayerChange(project, latest.id);
      expect(firstChange.before.rows.documents?.[e3IMPL_FILE]).toEqual({ file: e3IMPL_FILE, content: firstDocument.content });
      expect(firstChange.after.rows.documents?.[e3IMPL_FILE]).toEqual({ file: e3IMPL_FILE, content: middleDocument.content });
      expect(lastChange.after.rows.documents?.[e3IMPL_FILE]).toEqual({ file: e3IMPL_FILE, content: lastDocument.content });
      const prior = e4PreviousDocument(e3IMPL_FILE, middleDocument.content, firstChange);
      expect(lastChange.before.rows.documents?.[e3IMPL_FILE]).toEqual(prior);
      expect(lastChange.record.base_content).not.toContain(oldDetail);
      const intervening = middle.history!.batches.slice(middle.history!.batches.findIndex(({ id }) => id === shared.id) + 1);
      expect(intervening.map(({ validation }) => validation.stage)).toEqual(expect.arrayContaining(["prd", "fsd"]));

      const readAt = (state: Specs.MutationSnapshot) => readVersionChangeSource({ ...selection, revision: state.semantic.revision,
        current: current.semantic, history: current.history, files: [e3IMPL_FILE] });
      for (const state of [original, middle, current]) {
        const restored = e4Data(await readAt(state), "reconstruct the exact accepted document");
        expect(restored.documents).toEqual([document(state)]);
        expect(restored.chunks.filter(({ file }) => file === e3IMPL_FILE))
          .toEqual(state.semantic.chunks.filter(({ file }) => file === e3IMPL_FILE));
      }

      const readLatest = () => readLayerChangeIdentity({ ...selection, batchId: latest.id });
      const savedIdentity = e4Data(await readLatest(), "read the compact record and its original storage identity");
      expect(savedIdentity.sha256).toBe(e3Sha256(lastChange.bytes));
      const parentSnapshot = await snapshot({ kind: "version", id: parent.version });
      const parentBatch = parentSnapshot.history?.batches.find(({ changes }) =>
        changes.decisions.some(({ id, action }) => id === e3IMPL_ROOT && action === "add"));
      if (parentBatch === undefined) throw new Error("Missing the real parent document change");
      const foreign = e4ReadLayerChange(project, parentBatch.id);
      const unrelated = e4ReadLayerChange(project, intervening.find(({ validation }) => validation.stage === "fsd")!.id);
      const replacePrevious = (row: unknown) => saveModel(lastChange.absolute, { ...lastChange.record,
        base_content: JSON.stringify({ ...lastChange.before, rows: { ...lastChange.before.rows,
          documents: { ...lastChange.before.rows.documents, [e3IMPL_FILE]: row },
        } }) });
      const assertInvalid = (result: Protocol.Result<unknown>, label: string, file = lastChange.file) => {
        expect(result, label).toMatchObject({ ok: false, code: "SOURCE_INVALID",
          details: { effect: "none", issues: [expect.objectContaining({ file })] } });
      };
      const beforeHistoryReads = managedSnapshot(root);
      try {
        for (const [label, row] of [
          ["wrong file", { ...prior, file: e3TEST_FILE }],
          ["different file's actual change", e4PreviousDocument(e3IMPL_FILE, middleDocument.content, unrelated)],
          ["a genuine parent-version change", e4PreviousDocument(e3IMPL_FILE, firstDocument.content, foreign)],
          ["self reference", e4PreviousDocument(e3IMPL_FILE, lastDocument.content, lastChange)],
          ["wrong previous document digest", { ...prior, previous: { ...prior.previous, documentSha256: lastDocument.sha256 } }],
        ] as const) {
          replacePrevious(row);
          const invalidBytes = fs.readFileSync(lastChange.absolute);
          assertInvalid(await readLatest(), label);
          expect(fs.readFileSync(lastChange.absolute)).toEqual(invalidBytes);
        }

        replacePrevious({ file: e3IMPL_FILE, content: middleDocument.content });
        const historicalInline = fs.readFileSync(lastChange.absolute);
        expect(e4Data(await readAt(middle), "restore an older inline before row").documents).toEqual([middleDocument]);
        expect(fs.readFileSync(lastChange.absolute)).toEqual(historicalInline);
        fs.writeFileSync(lastChange.absolute, lastChange.bytes);

        fs.rmSync(firstChange.absolute);
        expect(await readLatest()).toMatchObject({ ok: false, code: "SOURCE_MISSING",
          details: { effect: "none", issues: [expect.objectContaining({ file: firstChange.file })] } });
        expect(fs.existsSync(firstChange.absolute)).toBe(false);
        saveModel(firstChange.absolute, { ...firstChange.record, version: parent.version });
        assertInvalid(await readLatest(), "a record with the wrong version at the right path", firstChange.file);
        const damaged = Buffer.concat([firstChange.bytes, Buffer.from("\n")]);
        fs.writeFileSync(firstChange.absolute, damaged);
        assertInvalid(await readLatest(), "changed predecessor envelope bytes");
        expect(fs.readFileSync(firstChange.absolute)).toEqual(damaged);
      } finally {
        fs.writeFileSync(firstChange.absolute, firstChange.bytes);
        fs.writeFileSync(lastChange.absolute, lastChange.bytes);
      }
      expect(e4Data(await readLatest(), "restored original records remain effective")).toEqual(savedIdentity);
      expectManagedUnchanged(root, beforeHistoryReads);
      const changed = [e3IMPL_ROOT, e3IMPL_TEST, e3TEST_ROOT];
      const { executeOperation } = await import("../src/api/operations.js");
      expect(await executeOperation(project.cwd, "version.status", { version: version.id })).toMatchObject({
        phase: "tdd-confirm", working: [], staged: [], committed: expect.arrayContaining(changed),
      });
      for (const { scope, target, content } of [
        { scope: implScope, target: e4IMPL_ARTIFACT, content: e4Implementation },
        { scope: testScope, target: e4TEST_ARTIFACT, content: e4TestProgram },
      ]) {
        const delivery = await e4Prepare(project, scope.file);
        expect(delivery.record).toMatchObject({ version, target });
        await e4WriteReceipt(project, delivery, content + "// Materialized from the reconfirmed design.\n");
      }
      const plan = await e4Configure(fixture, {}, e4IMPL_ARTIFACT, version.id);
      const beforeFinal = e4ReadEvents(fixture);
      const final = await e4Confirm(fixture, "confirm the reconciled design with actual TEST runs", version.id);
      e4ExpectFullPass(plan, final.acceptance, parent.acceptance.evidence);
      e4ExpectProcesses(fixture, beforeFinal, plan);
      const afterFinal = e4ReadEvents(fixture);
      const merged = e4Data(await mergeVersion({ ...selection, accepted: true, confirmationToken: final.confirmationToken }),
        "promote the actual effective TDD batch set");
      expect(merged.mergedChunks.filter((id) => id.startsWith("[TDD]-"))).toEqual([...changed].sort());
      expect(e4ReadEvents(fixture)).toEqual(afterFinal);
      const promoted = await snapshot(baselineRef);
      for (const id of changed) {
        expect(chunk(promoted, id).content).toBe(chunk(current, id).content);
        expect(chunk(promoted, id).source.sha256).toBe(chunk(current, id).source.sha256);
        expect(chunk(promoted, id).content).not.toBe(chunk(baseline, id).content);
      }
      expect(chunk(promoted, e3IMPL_ROOT).content).toContain(finalDetail);
      expect(chunk(promoted, e3IMPL_ROOT).content).not.toContain(oldDetail);
      expect(Buffer.from(chunk(promoted, e3TEST_TEST).content, "utf8"))
        .toEqual(Buffer.from(chunk(baseline, e3TEST_TEST).content, "utf8"));
      expect(chunk(promoted, e3TEST_TEST).source.sha256).toBe(chunk(baseline, e3TEST_TEST).source.sha256);
    });
  });

  it("preserves unrelated staged and working content while committing only approved artifacts and specifications", { timeout: 300_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base);
      const user = path.join(fixture.base, "user.txt"); fs.writeFileSync(user, "original\n");
      git(fixture.base, ["add", "--", "user.txt"]); git(fixture.base, ["commit", "-m", "user original"]);
      await e4Design(fixture); await e4Generate(fixture);
      const plan = await e4Configure(fixture); expect((await e4Run(fixture, plan)).passed).toBe(true);
      fs.writeFileSync(user, "staged\n"); git(fixture.base, ["add", "--", "user.txt"]); fs.writeFileSync(user, "working\n");
      const staged = e3GitBytes(fixture.base, ["show", ":user.txt"]), confirmed = await e4Confirm(fixture);
      expect(e3GitBytes(fixture.base, ["show", ":user.txt"])).toEqual(staged);
      expect(fs.readFileSync(user, "utf8")).toBe("working\n");
      expect(e3GitBytes(fixture.base, ["show", confirmed.binding.hostCommit! + ":user.txt"]).toString()).toBe("original\n");
      expect(git(fixture.base, ["diff-tree", "--no-commit-id", "--name-only", "-r", confirmed.binding.hostCommit!]).split("\n").sort())
        .toEqual([e4IMPL_ARTIFACT, e4TEST_ARTIFACT].sort());
      const userDocs = path.join(fixture.root.root, "user-doc.txt"); fs.writeFileSync(userDocs, "docs staged\n");
      git(fixture.root.root, ["add", "--", "user-doc.txt"]); fs.writeFileSync(userDocs, "docs working\n");
      const docsStage = e3GitBytes(fixture.root.root, ["show", ":user-doc.txt"]);
      const merged = e4Data(await mergeVersion({ project: fixture.project, version: e3VERSION, accepted: true,
        confirmationToken: confirmed.confirmationToken }), "selected merge");
      expect(e3GitBytes(fixture.root.root, ["show", ":user-doc.txt"])).toEqual(docsStage);
      expect(fs.readFileSync(userDocs, "utf8")).toBe("docs working\n");
      expect(e3GitBytes(fixture.root.root, ["ls-tree", "-r", "--name-only", merged.binding.docsCommit!]).toString()).not.toContain("user-doc.txt");
    });
  });

  it("missing receipt, missing configuration and refused user acceptance cannot become a final confirmation", { timeout: 240_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base); await e4Design(fixture);
      const request = { project: fixture.project, version: e3VERSION, accepted: true as const };
      const before = e4RepositoryState(fixture.root), missing = e4Failure(await confirmVersion(request));
      expect(["GENERATION_INVALID", "ACCEPTANCE_PLAN_REQUIRED"]).toContain(missing.code);
      e4ExpectRepositoryState(fixture.root, before);
      await e4Generate(fixture);
      e4Failure(await confirmVersion(request), "ACCEPTANCE_PLAN_REQUIRED");
      e4Failure(await confirmVersion({ ...request, accepted: false } as unknown as Parameters<typeof confirmVersion>[0]), "USAGE_ERROR");
      expect(e2ReadMeta(fixture.project).code_result).toBeNull();
    });
  });

  it.each(["skip", "failure", "timeout", "signal"] as const)("records actual %s and blocks final confirmation", { timeout: 240_000 }, async (kind) => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base); await e4Design(fixture); await e4Generate(fixture);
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
    });
  });

  it("new failed parent evidence supersedes prior success and explicit TDD reopen requires confirmation again", { timeout: 300_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base); await e4Design(fixture); await e4Generate(fixture);
      const plan = await e4Configure(fixture, { module_generation: "controlled" });
      const { project, root } = fixture;
      const selection = { project, version: e3VERSION };
      const beforeFirstRun = e4ReadEvents(fixture);
      const originalPass = await e4Run(fixture, plan);
      e4ExpectFullPass(plan, originalPass);
      e4ExpectProcesses(fixture, beforeFirstRun, plan);

      fs.writeFileSync(path.join(fixture.base, "fail-module_generation"), "new actual failure\n");
      const beforeIndependentFailure = e4ReadEvents(fixture);
      const independentFailure = await e4Run(fixture, plan);
      expect(independentFailure.passed).toBe(false);
      expect(independentFailure.evidence.find(({ runId }) => runId === "module_generation"))
        .toMatchObject({ status: "failed", exitCode: 7 });
      e4ExpectProcesses(fixture, beforeIndependentFailure, plan);

      const beforeConfirmFailure = e4ReadEvents(fixture);
      e4Failure(await confirmVersion({ ...selection, accepted: true }), "ACCEPTANCE_FAILED");
      e4ExpectProcesses(fixture, beforeConfirmFailure, plan);
      const failedConfirmation = e4Data(await E4Acceptance.readAcceptanceRecords(selection), "failed final round records");
      const independentIds = new Set([...originalPass.evidence, ...independentFailure.evidence].map(({ id }) => id));
      const failedRound = failedConfirmation.evidence.filter(({ id }) => !independentIds.has(id));
      expect(failedRound).toHaveLength(plan.runs.length);
      expect(failedRound.find(({ runId }) => runId === "module_generation")).toMatchObject({ status: "failed", exitCode: 7 });
      const passedRuns = failedRound.filter(({ status }) => status === "passed");
      expect(passedRuns.map(({ runId }) => runId).sort()).toEqual(["quality_generation_test", "unit_generation_impl"]);

      fs.rmSync(path.join(fixture.base, "fail-module_generation"));
      const beforeIndependentRetry = e4ReadEvents(fixture);
      const standalone = await e4Run(fixture, plan);
      e4ExpectFullPass(plan, standalone, [...originalPass.evidence, ...failedRound, ...independentFailure.evidence.filter(({ status }) => status !== "passed")]);
      e4ExpectProcesses(fixture, beforeIndependentRetry, plan, ["module_generation"]);
      for (const previous of independentFailure.evidence.filter(({ status }) => status === "passed")) {
        expect(standalone.evidence.find(({ runId }) => runId === previous.runId)).toEqual(previous);
      }
      const finalPath = path.join(project.metaRoot, "spec-confirmations", e3VERSION + ".json");
      expect(e4Data(await readFinalConfirmation(selection), "no saved final confirmation after standalone TEST")).toBeNull();
      expect(fs.existsSync(finalPath)).toBe(false);
      const { executeOperation } = await import("../src/api/operations.js");
      expect(await executeOperation(project.cwd, "version.inspect", { version: e3VERSION })).toMatchObject({
        phase: "tdd-confirm", confirmation: { state: "missing", plan_fingerprint: null, current_fingerprint: null, planned_operations: 0 },
      });

      const started = e4ReadEvents(fixture);
      const confirmed = await e4Confirm(fixture);
      const saved = e4Data(await readFinalConfirmation(selection), "effective record from the real final TEST round");
      if (saved === null) throw new Error("Successful confirmation must save an effective record");
      const savedBytes = fs.readFileSync(finalPath);
      expect(JSON.parse(savedBytes.toString("utf8"))).toEqual(saved);
      const metadata = e2ReadMeta(project);
      expect(metadata).toMatchObject({ phase: "version-confirmed", docs_commit: null, code_result: confirmed.binding.hostCommit,
        revert_anchor: { docs_ref: e3VERSION, code_result: confirmed.binding.hostCommit } });
      expect(saved).toMatchObject({ schema: "ait-final-confirmation/2", state: "confirmed", result: confirmed,
        request: { version: e3VERSION, artifactPaths: [e4IMPL_ARTIFACT, e4TEST_ARTIFACT].sort(),
          source: { materialFingerprint: confirmed.fingerprint, mutationRevision: metadata.lifecycle!.mutationRevision } } });
      expect(saved.request.instanceId).toBe(e4Data(await readLayerWorkingState(selection), "current version instance")?.state.instanceId);
      e4ExpectFullPass(plan, confirmed.acceptance, [...originalPass.evidence, ...independentFailure.evidence,
        ...standalone.evidence, ...failedRound.filter(({ status }) => status !== "passed")]);
      e4ExpectProcesses(fixture, started, plan, ["module_generation"]);
      for (const previous of passedRuns) {
        expect(confirmed.acceptance.evidence.find(({ runId }) => runId === previous.runId)).toEqual(previous);
      }
      const completed = e4ReadEvents(fixture);
      expect(await executeOperation(project.cwd, "version.inspect", { version: e3VERSION })).toMatchObject({
        phase: "tdd-confirm", confirmation: { state: "valid", plan_fingerprint: confirmed.fingerprint,
          current_fingerprint: confirmed.fingerprint, planned_operations: saved.request.artifactPaths.length },
        bindings: { code_result: confirmed.binding.hostCommit, docs_ref: e3VERSION },
      });

      const savedState = e4RepositoryState(root);
      const incomplete = { ...saved, result: { ...saved.result, acceptance: { ...saved.result.acceptance, evidence: [] } } };
      e4Failure(await saveFinalConfirmation({ project, record: incomplete }), "USAGE_ERROR");
      e4Failure(await saveFinalConfirmation({ project, record: saved }), "PHASE_NOT_OPEN");
      e4ExpectRepositoryState(root, savedState);

      const artifact = path.join(project.cwd, e4IMPL_ARTIFACT);
      const exactBytes = fs.readFileSync(artifact);
      try {
        fs.appendFileSync(artifact, "\n// a real change after confirmation\n");
        e4Failure(await readFinalConfirmation(selection), "CONFIRMATION_STALE");
        expect(await executeOperation(project.cwd, "version.inspect", { version: e3VERSION })).toMatchObject({
          confirmation: { state: "stale" },
        });
        expect(fs.readFileSync(finalPath)).toEqual(savedBytes);
        fs.writeFileSync(artifact, exactBytes);
        fs.writeFileSync(finalPath, JSON.stringify({ ...saved, state: "incomplete" }));
        e4Failure(await readFinalConfirmation(selection), "SOURCE_INVALID");
      } finally {
        fs.writeFileSync(artifact, exactBytes);
        fs.writeFileSync(finalPath, savedBytes);
      }
      expect(e4Data(await readFinalConfirmation(selection), "restored original confirmation")).toEqual(saved);
      expect(e4ReadEvents(fixture)).toEqual(completed);
      e4Data(await reopenLayer({ project: fixture.project, layer: "tdd" }), "explicit design reopen invalidates confirmation");
      expect(e4Data(await readFinalConfirmation(selection), "no effective final confirmation after reopening")).toBeNull();
      const before = e4RepositoryState(fixture.root);
      e4Failure(await mergeVersion({ project: fixture.project, version: e3VERSION, accepted: true,
        confirmationToken: confirmed.confirmationToken }), "CONFIRMATION_REQUIRED");
      e4ExpectRepositoryState(fixture.root, before);
    });
  });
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
