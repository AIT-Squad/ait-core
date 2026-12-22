import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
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
import { ChangeRecordSchema, hashMutation, hashSnapshot, hashStorage, encodeIndexedGraph, materializeSpecStorage, VersionMetaSchema, decodeMigrationStorage, type Specs, type VersionMeta } from "../src/doc-model/schemas.js";
import type * as Protocol from "../src/protocol/types.js";
import { IndexManager } from "../src/indexing/index-manager.js";
import { NewModelManager, applyLayerDecision, confirmLayer, reviewLayer, reopenLayer } from "../src/new-model/model-manager.js";
import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import { prepareGeneration, completeGeneration, registerGenerationReceiptForDelivery, verifyConfirmedTdd } from "../src/versioning/generation.js";
import { planRevert, executeRevert } from "../src/versioning/recovery.js";
import { readArtifactOriginalBytes } from "../src/orchestration/generation-restore.js";
import { VersionManager, openVersion, readMigrationPreflight, readVersionSnapshot, confirmVersion, readFinalConfirmation, readLayerOrigin as readLayerLifecycleState, readLayerWorkingState, readLayerSource, listLayerSourcePaths, versionMetadataLayout } from "../src/versioning/version-manager.js";
import { versionMerge, mergeVersion } from "../src/versioning/merge-engine.js";
import * as E4Acceptance from "../src/evidence/acceptance.js";
import { dispatch } from "../src/cli/dispatcher.js";
import { SpecGraphStore } from "../src/specgraph/graph-model.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import * as Transactions from "../src/transactions/mutations.js";
import { initializeProject } from "../src/init/init-manager.js";
import { writeRepositories } from "../src/init/repository-config.js";
import { prepareDelivery, type DeliveryPointer } from "../src/orchestration/context-delivery.js";
import { registerGenerationReceipt } from "../src/orchestration/generation-receipts.js";
import { readGenerationRecords, readGenerationTokenBinding, readVersionArtifacts, resolveGenerationToken, type Delivery } from "../src/orchestration/generation-receipts.js";

import {
  createLifecycleWorkspace,
  emptyGraph as e3EmptyGraph,
  git,
  gitBuffer,
  initializeRepository as initRepo,
  isolatedGitEnvironment,
  node as e3Node,
  readTrace,
  sessionTestProgram,
  writeFile,
  type LifecycleWorkspace,
} from "./fixtures/lifecycle.js";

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
  return { ...original, default: original, spawnSync: spawnSyncPatched };
});

const ioFail = vi.hoisted(() => ({ failAfter: -1, calls: 0, failBindings: false }));
const generationIo = vi.hoisted(() => ({
  sections: undefined as { file: string; text: string; startByte: number; endByte: number }[] | undefined,
}));

vi.mock("../src/foundation/io.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/foundation/io.js")>();
  return {
    ...original,
    async readBytes(input: Parameters<typeof original.readBytes>[0]) {
      const sections = generationIo.sections;
      const result = await original.readBytes(input);
      if (sections !== undefined && input.range !== undefined && input.path.endsWith(".md") &&
          result.ok && result.data.state === "loaded") {
        sections.push({ file: input.path, text: Buffer.from(result.data.bytes).toString("utf8"), ...input.range });
      }
      return result;
    },
    atomicWriteText(target: string, content: string): void {
      if (ioFail.failBindings && /docs_commit: null/.test(content) && /phase: merged/.test(content) && /docs_ref: v[0-9]+\.[0-9]+/.test(content))
        throw new Error("注入故障：绑定元数据落盘失败");
      if (ioFail.failAfter >= 0 && ioFail.calls++ >= ioFail.failAfter)
        throw new Error("注入故障：本次有限文件写入失败");
      original.atomicWriteText(target, content);
    },
  };
});

const V = "v0.4";

const tmpDirs: string[] = [];
const fixtureWorkspaces: LifecycleWorkspace[] = [];

function makeGenerationWorkspace(): LifecycleWorkspace {
  const workspace = createLifecycleWorkspace({ prefix: "ait-generation-coordinator-", initializeGit: false });
  fixtureWorkspaces.push(workspace);
  return workspace;
}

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
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); }
    catch (error) { console.warn("临时项目清理失败：" + dir, error); }
  }
});

function gitTry(cwd: string, args: string[]): string | null {
  const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (res.error !== undefined || res.status !== 0) {
    return null;
  }
  return typeof res.stdout === "string" ? res.stdout.trim() : "";
}

function gitCommitAll(dir: string, message: string): void {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", message]);
}

interface Env {
  base: string;
  root: ProjectRoot;
}

function makeEnv(base: string, opts?: { docsGit?: boolean; hostGit?: boolean }): Env {
  const docsGit = opts?.docsGit !== false;
  const hostGit = opts?.hostGit !== false;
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
  if (docsGit) {
    fs.writeFileSync(
      path.join(pd, ".gitignore"),
      ".meta/snapshots/\n.ait/\nconfig.local.yaml\n",
    );
    initRepo(pd);
    gitCommitAll(pd, "initial baseline");
  }
  if (hostGit) {
    fs.writeFileSync(path.join(base, ".gitignore"), "project-docs/\n");
    initRepo(base);
    gitCommitAll(base, "initial host");
  }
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

function fileDigests(dir: string, names: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of names) {
    const abs = path.join(dir, name);
    out.set(
      name,
      createHash("sha256").update(fs.readFileSync(abs)).digest("hex"),
    );
  }
  return out;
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
  const pointer = prepareDelivery(root, { tddRoot: "[TDD]-demo", version: V, output: "file" });
  tmpDirs.push(path.dirname(pointer.bundle_path));
  const bytes = fs.readFileSync(pointer.bundle_path);
  expect(bytes.length).toBe(pointer.bytes);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(pointer.sha256);
  return pointer;
}

function writeDemoArtifact(root: ProjectRoot, content = "export const value = 1;\n"): string {
  writeFile(root.cwd, "src/demo.ts", content);
  return path.join(root.cwd, "src", "demo.ts");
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

function metaHistoryDigests(meta: string): Map<string, string> {
  const out = new Map<string, string>();
  const record = (rel: string): void => {
    const abs = path.join(meta, rel);
    if (!fs.existsSync(abs)) return;
    out.set(
      rel,
      createHash("sha256").update(fs.readFileSync(abs)).digest("hex"),
    );
  };
  const listDir = (rel: string): void => {
    const dir = path.join(meta, rel);
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith(".yaml")) record(path.join(rel, name));
    }
  };
  listDir("versions");
  listDir("changes");
  for (const name of fs.readdirSync(meta)) {
    if (
      (name.startsWith("chunks-index-v") || name.startsWith("specgraph-v")) &&
      name.endsWith(".yaml")
    ) {
      record(name);
    }
  }
  return out;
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

async function observeGeneration<T>(project: Protocol.ProjectContext, call: () => Promise<T>,
  sourcePaths: readonly string[] = []) {
  const sourceText = new Map(sourcePaths.map((file) => [fs.readFileSync(path.join(project.cwd, file), "utf8"), file]));
  const decode = sourceText.size === 0 ? undefined : vi.spyOn(JSON, "parse");
  const apply = sourceText.size === 0 ? undefined : vi.spyOn(Transactions, "applyFileSets");
  const requireBuiltin = createRequire(import.meta.url);
  const nativeFs = requireBuiltin("node:fs") as typeof fs;
  const nativeCrypto = requireBuiltin("node:crypto") as typeof import("node:crypto");
  const syncRead = vi.spyOn(nativeFs, "readFileSync");
  const asyncRead = vi.spyOn(nativeFs.promises, "readFile");
  const open = vi.spyOn(nativeFs.promises, "open");
  const deliveryId = vi.spyOn(nativeCrypto, "randomUUID");
  const sections: NonNullable<typeof generationIo.sections> = [];
  generationIo.sections = sections;
  syncBuiltinESMExports();
  try {
    const result = await call();
    const projectReads = (calls: ReadonlyArray<readonly [unknown, ...unknown[]]>) => calls.flatMap(([file]) => {
      if (typeof file !== "string" || isOutsideDirectory(project.cwd, file)) return [];
      return [path.relative(project.cwd, file).split(path.sep).join("/")];
    });
    const whole = projectReads([...syncRead.mock.calls, ...asyncRead.mock.calls]);
    const reads = [...whole, ...projectReads(open.mock.calls)];
    // The writer checks raw before-bytes for its own write set after the source-read phase.
    const writeStart = apply?.mock.invocationCallOrder[0] ?? Infinity;
    const planningReads = [syncRead, asyncRead].flatMap((spy) => spy.mock.calls.flatMap((args, index) => {
      const [file] = projectReads([args]);
      const order = spy.mock.invocationCallOrder[index]!;
      return file !== undefined && sourcePaths.includes(file) && order < writeStart ? [{ file, order }] : [];
    })).sort((left, right) => left.order - right.order).map(({ file }) => file);
    const decodedSources = decode?.mock.calls.flatMap(([text]) => {
      const file = sourceText.get(text);
      return file === undefined ? [] : [file];
    }) ?? [];
    const writeSets = apply?.mock.calls.flatMap(([{ fileSets }]) => fileSets) ?? [];
    return { result, reads, whole, sections, deliveryIds: deliveryId.mock.calls.length, planningReads, decodedSources, writeSets };
  } finally {
    generationIo.sections = undefined;
    apply?.mockRestore();
    decode?.mockRestore();
    deliveryId.mockRestore();
    open.mockRestore();
    asyncRead.mockRestore();
    syncRead.mockRestore();
    syncBuiltinESMExports();
  }
}

function readSpecFiles(reads: readonly string[]): string[] {
  return reads.flatMap((file) => {
    const match = /(?:^|\/)((?:prd|fsd|tdd)\/[^/]+\.md)$/.exec(file);
    return match === null ? [] : [match[1]!];
  });
}

async function expectGenerationGate(project: Protocol.ProjectContext, code: string,
  call: () => Promise<Protocol.Result<unknown>>): Promise<void> {
  const ledger = path.join(project.metaRoot, "generation");
  const before = treeDigest(ledger);
  const observed = await observeGeneration(project, call);
  expect(observed.result).toMatchObject({ ok: false, code });
  expect(observed.result).not.toHaveProperty("data");
  expect(readSpecFiles(observed.reads)).toEqual([]);
  expect(observed.reads.filter((file) => /^(?:src|tests)\//.test(file))).toEqual([]);
  expect(observed.deliveryIds).toBe(0);
  expectSameDigest(before, treeDigest(ledger));
}

function e2LoadedStorage(snapshot: Specs.MutationSnapshot): Map<string, Buffer> {
  return new Map(snapshot.storage.entries.flatMap((entry) =>
    entry.state === "loaded"
      ? [[entry.path, Buffer.from(entry.bytes)] as const]
      : []));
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

function useGenerationEnvironment(workspace: LifecycleWorkspace): () => void {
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
  return () => {
    Object.defineProperty(e2MutableOs, "homedir", { value: originalHome });
    syncBuiltinESMExports();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

async function withGenerationWorkspace<T>(work: (base: string) => Promise<T>): Promise<T> {
  const workspace = makeGenerationWorkspace();
  const restoreEnvironment = useGenerationEnvironment(workspace);
  try {
    return await work(workspace.project.cwd);
  } finally {
    restoreEnvironment();
  }
}

interface E3Fixture {
  base: string; project: Protocol.ProjectContext; baseline: Specs.MutationSnapshot; startBytes: Buffer;
}

async function e3ReviewTestDesignAfterCoverageBirth(project: Protocol.ProjectContext): Promise<void> {
  await e3ReviewApply({ project, layer: "tdd",
    scope: { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST },
    changes: { decisions: [], graph: e3EmptyGraph() },
  });
}

async function e3Prepare(project: Protocol.ProjectContext, tdd = e3IMPL_FILE, output: "memory" | "file" = "memory") {
  const result = e3Data(await prepareGeneration({ project, tdd, output }), "E3 prepare generation");
  if (result.mode !== "prepare") throw new Error("E3 prepare returned a receipt");
  const bytes = result.delivery.output === "memory"
    ? Buffer.from(result.delivery.content, "utf8") : fs.readFileSync(result.delivery.path);
  expect(bytes.length).toBe(result.delivery.bytes);
  expect(e3Sha256(bytes)).toBe(result.delivery.sha256);
  if (result.delivery.output === "file") {
    expect(path.isAbsolute(result.delivery.path)).toBe(true);
    expect(isOutsideDirectory(project.cwd, result.delivery.path)).toBe(true);
  }
  return result.delivery;
}

async function e3WriteAndComplete(project: Protocol.ProjectContext, delivery: Awaited<ReturnType<typeof e3Prepare>>, text: string) {
  const absolute = path.join(project.cwd, delivery.record.target);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, text, "utf8");
  const result = e3Data(await completeGeneration({
    project, generationToken: delivery.token, changedFiles: [delivery.record.target],
  }), "E3 complete generation");
  if (result.mode !== "result") throw new Error("E3 result returned a delivery");
  expect(result.receipt).toMatchObject({ artifactAction: "write", target: delivery.record.target, artifactSha256: e3Sha256(text), active: true });
  return result.receipt;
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

async function e3MigrationArtifactDesign(base: string, action: "reuse" | "regenerate", extraContent = "") {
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
  await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, changes: replacement });
  const disposed = await snapshot();
  expect(disposed.semantic.migration?.dispositions.chunks).toEqual(expect.arrayContaining(replacement.migration!.chunks));
  expect(disposed.semantic.migration?.sourceChunks.find((entry) => entry.id === source.id)).toEqual(source);
  expect(disposed.semantic.documents.find((entry) => entry.file === e3IMPL_FILE))
    .toEqual(pending.semantic.documents.find((entry) => entry.file === e3IMPL_FILE));
  await e3ReviewTestDesignAfterCoverageBirth(project);
  const beforeConfirmation = await snapshot();
  const confirmed = e3Data(await confirmLayer({ project, layer: "tdd" }), "E3 replacement TDD confirm");
  expect(confirmed.phase).toBe("tdd-confirm");
  return { ...fixture, source, beforeConfirmation, confirmed };
}

describe("unit_generation_coordinator | E3 replacement identity", () => {
  it("births the different-ID target before discussing source replacement and real zero-Receipt reuse", { timeout: 240_000 }, async () => {
    await withGenerationWorkspace(async (base) => {
      const fixture = await e3MigrationArtifactDesign(base, "reuse");
      expect(fixture.source.id).not.toBe(e3IMPL_ROOT);
      const records = e3Data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: e3VERSION } }), "E3 different identity reuse records");
      expect(records.reuses).toEqual([expect.objectContaining({ tdd: e3IMPL_FILE, target: "src/demo.ts", active: true, artifactSha256: e3Sha256(fixture.original) })]);
      expect(records.receipts).toEqual([]);
      expect(records.deliveries).toEqual([]);
      const current = (await fixture.snapshot()).semantic.migration!;
      expect(current.artifactStates.filter((entry) => entry.sourcePath === "src/demo.ts")).toEqual([expect.objectContaining({ sourcePath: "src/demo.ts", targetTddRoot: e3IMPL_ROOT, action: "reuse", status: "verified" })]);
      const optional = current.artifacts.filter((entry) => entry.owner === null);
      expect(optional.map((entry) => entry.path)).toContain(".gitignore");
      for (const candidate of optional) {
        expect(current.dispositions.artifacts.some((entry) => entry.source_path === candidate.path)).toBe(false);
        expect(e3Sha256(fs.readFileSync(path.join(fixture.root.cwd, candidate.path)))).toBe(candidate.sha256);
        expect(e3Data(await readVersionSnapshot({ project: fixture.project }), "unselected optional migration source").migration?.pendingArtifacts).not.toContain(candidate.path);
      }
      expect(fs.readFileSync(path.join(fixture.root.cwd, "src/demo.ts"))).toEqual(fixture.original);
    });
  });
});

describe("unit_generation_coordinator | E3 retiring old artifact", () => {
  it("coordinator delete consumes the complete retired old TDD source, verifies real absence and never invents an active old owner", { timeout: 240_000 }, async () => {
    await withGenerationWorkspace(async (base) => {
      const { root, project } = await e2LegacyMigrationFixture(base, { artifact: true });
      const original = fs.readFileSync(path.join(root.cwd, "src/demo.ts"));
      const preflight = e3Data(await readMigrationPreflight({ project }), "E3 retirement preflight");
      await e3OpenHistoricalMigration(project, preflight.baselineFingerprint);
      const snapshot = async () => e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "E3 retirement snapshot");
      await e3ReviewApply({ project, layer: "prd", scope: { kind: "prd", file: e3PRD_FILE }, changes: e3MigrationChanges({ snapshot: (await snapshot()).semantic, layer: "prd", changes: e3PrdChanges() }) });
      e3Data(await confirmLayer({ project, layer: "prd" }), "E3 retirement PRD confirm");
      await e3ReviewApply({ project, layer: "fsd", scope: { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT }, changes: e3MigrationChanges({ snapshot: (await snapshot()).semantic, layer: "fsd", changes: e3FsdChanges() }) });
      const fsd = await snapshot();
      const records = e3Data(await readInterfaceReviewRecords({ project, version: e3VERSION }), "E3 retirement review records");
      const context = e3Data(buildInterfaceReviewContext({ snapshot: fsd.semantic, existing: records.records }), "E3 retirement review context");
      e3Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(context) }), "E3 retirement FSD confirm");
      const before = await snapshot();
      const optionalBytes = new Map(before.semantic.migration!.artifacts.filter((entry) => entry.owner === null)
        .map((entry) => [entry.path, fs.readFileSync(path.join(root.cwd, entry.path))]));
      const retirement = e3MigrationChanges({ snapshot: before.semantic, layer: "tdd", changes: e3TestTddBirth(), artifacts: "retire" });
      await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST }, changes: retirement });
      await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, changes: e3ImplementationTddBirth() });
      await e3ReviewTestDesignAfterCoverageBirth(project);
      e3Data(await confirmLayer({ project, layer: "tdd" }), "E3 retirement TDD confirm");
      const retired = before.semantic.migration!.sourceChunks.find((chunk) => chunk.layer === "tdd" && chunk.containingChunk === null)!;
      const confirmed = await snapshot();
      expect(confirmed.semantic.chunks.some((chunk) => chunk.id === retired.id)).toBe(false);
      const deliveryResult = await prepareGeneration({ project, tdd: retired.file, artifactAction: "delete" });
      const prepared = e3Data(deliveryResult, "E3 coordinator retirement delivery");
      if (prepared.mode !== "prepare") throw new Error("E3 delete expected delivery");
      expect(prepared.delivery.record).toMatchObject({ artifactAction: "delete", target: "src/demo.ts", beforeArtifactSha256: e3Sha256(original) });
      fs.rmSync(path.join(root.cwd, "src/demo.ts"));
      const result = e3Data(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: ["src/demo.ts"], artifactAction: "delete" }), "E3 coordinator real delete receipt");
      if (result.mode !== "result") throw new Error("E3 delete expected receipt");
      expect(result.receipt).toMatchObject({ artifactAction: "delete", artifactState: "absent", beforeArtifactSha256: e3Sha256(original), target: "src/demo.ts" });
      expect(fs.existsSync(path.join(root.cwd, "src/demo.ts"))).toBe(false);
      const specsBeforeRestore = await snapshot();
      expect(specsBeforeRestore.semantic.migration?.artifactStates.filter((entry) => entry.sourcePath === "src/demo.ts"))
        .toEqual([expect.objectContaining({ sourcePath: "src/demo.ts", action: "retire", status: "verified", currentSha256: null })]);
      const originalSources = confirmed.semantic.migration;
      const migrationStorage = specsBeforeRestore.storage.entries.find(({ key }) => key.role === "migration");
      if (originalSources === undefined || migrationStorage?.state !== "loaded") {
        throw new Error("The receipt must keep the original legacy migration source");
      }
      const storedMigration = e3Data(decodeMigrationStorage(JSON.parse(Buffer.from(migrationStorage.bytes).toString("utf8"))),
        "decode legacy migration without supplying external originals");
      expect(storedMigration.sourceDocuments).toEqual(originalSources.sourceDocuments);
      expect(storedMigration.sourceChunks).toEqual(originalSources.sourceChunks);
      const restore = e3Data(await planRevert({ project, target: { kind: "artifacts", version: e3VERSION, tdds: [retired.file] } }), "E3 source-only retired artifacts preview");
      e3Data(await executeRevert({ project, target: restore.target, expectedFingerprint: restore.fingerprint, confirm: true }), "E3 restore retired artifact before state");
      expect(fs.readFileSync(path.join(root.cwd, "src/demo.ts"))).toEqual(original);
      const restored = await snapshot();
      expect(restored.semantic.documents).toEqual(specsBeforeRestore.semantic.documents);
      expect(restored.semantic.edges).toEqual(specsBeforeRestore.semantic.edges);
      expect(restored.semantic.migration?.baselineFingerprint).toBe(preflight.baselineFingerprint);
      expect(restored.semantic.migration?.expectedArtifacts).toEqual(expect.arrayContaining([{ path: "src/demo.ts", sha256: e3Sha256(original) }]));
      expect(restored.semantic.migration?.artifactStates.filter((entry) => entry.sourcePath === "src/demo.ts")).toEqual([expect.objectContaining({ sourcePath: "src/demo.ts", action: "retire", status: "pending", currentSha256: e3Sha256(original), evidenceId: null })]);
      for (const [file, bytes] of optionalBytes) {
        expect(fs.readFileSync(path.join(root.cwd, file))).toEqual(bytes);
        expect(restored.semantic.migration?.dispositions.artifacts.some((entry) => entry.source_path === file)).toBe(false);
      }
      expect(await resolveGenerationToken({ project, generationToken: prepared.delivery.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      const fresh = e3Data(await prepareGeneration({ project, tdd: retired.file, artifactAction: "delete" }), "E3 retire again after artifact restore");
      expect(fresh.mode).toBe("prepare");
      if (fresh.mode === "prepare") expect(fresh.delivery.token).not.toBe(prepared.delivery.token);
    });
  });
});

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
fs.appendFileSync(path.join(process.cwd(), 'e4-process-events.jsonl'),
  JSON.stringify({ runId, pid: process.pid, nonce: randomUUID(), cwd: process.cwd() }) + '\n');
if (behavior === 'controlled' && fs.existsSync(path.join(process.cwd(), 'fail-' + runId))) process.exitCode = 7;
if (behavior === 'mutate') fs.appendFileSync(path.join(process.cwd(), process.argv[2]), '// mutated by real acceptance\n');
if (behavior === 'timeout') setInterval(() => undefined, 1000);
if (behavior === 'signal') process.kill(process.pid, 'SIGTERM');
if (behavior === 'skip') process.stdout.write('TAP version 13\nok 1 - actual scenario # SKIP requested\n1..1\n');
else process.stdout.write('run=' + runId + ' independent assertions completed\n');
`;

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
  writeFile(fixture.base, e4IMPL_ARTIFACT, startBytes);
  fs.appendFileSync(path.join(root.root, ".gitignore"),
    ".meta/acceptance/**/plan.local.json\n.meta/acceptance/**/executions/\n");
  gitCommitAll(root.root, "E4 historical /1 empty baseline");
  if (hostGit) {
    fs.writeFileSync(path.join(fixture.base, ".gitignore"), "project-docs/\ne4-process-events.jsonl\nfail-*\n");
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

async function e4WriteReceipt(project: Protocol.ProjectContext, delivery: Pick<Delivery, "record" | "token">,
  content: string, beforeReceipt?: () => Promise<void>) {
  writeFile(project.cwd, delivery.record.target, content);
  await beforeReceipt?.();
  const result = e4Data(await completeGeneration({ project, generationToken: delivery.token,
    changedFiles: [delivery.record.target] }), "real generated bytes receipt");
  if (result.mode !== "result") throw new Error("E4 receipt returned a delivery");
  expect(result.receipt).toMatchObject({ artifactAction: "write", artifactSha256: e2Sha256(content), active: true });
  return result.receipt;
}

async function e4Generate(fixture: E4Fixture, implementationTarget = e4IMPL_ARTIFACT,
  observeMigrationHistory = false) {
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
  return implementation;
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

type E4ProcessEvent = { runId: string; pid: number; nonce: string; cwd: string };

function e4ReadEvents(fixture: E4Fixture): E4ProcessEvent[] {
  const file = path.join(fixture.base, "e4-process-events.jsonl");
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

async function e4SiblingConfirmFsd(fixture: E4Fixture, version: string): Promise<void> {
  const snapshot = e4Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: version } }), "single-root actual FSD review source");
  const reviews = e4Data(await readInterfaceReviewRecords({ project: fixture.project, version }), "single-root actual D19 records");
  const context = e4Data(buildInterfaceReviewContext({ snapshot: snapshot.semantic, existing: reviews.records }),
    "single-root actual D19 context");
  expect(e4Data(await confirmLayer({ project: fixture.project, layer: "fsd", review: e3ReviewSubmission(context) }),
    "single-root actual FSD confirmation").phase).toBe("fsd-confirm");
}

describe("unit_generation_coordinator | E4 unchanged first completion", () => {
  let restoreEnvironment: (() => void) | undefined;
  let fixture: E4Fixture;
  beforeEach(async () => {
    const workspace = makeGenerationWorkspace();
    restoreEnvironment = useGenerationEnvironment(workspace);
    fixture = await e4OpenFixture(workspace.project.cwd);
    await e4Design(fixture);
  }, 300_000);
  afterEach(() => {
    restoreEnvironment?.();
    restoreEnvironment = undefined;
  });
  it("records and verifies the first write receipt for the loaded target's original bytes",
    { timeout: 180_000 }, async () => {
      const { project } = fixture;
      const version = { kind: "version", id: e3VERSION } as const;
      const target = path.join(fixture.base, e4IMPL_ARTIFACT);
      expect(fs.readFileSync(target)).toEqual(fixture.startBytes);
      // This uncommitted LF line follows the tracked CRLF line, so the original needs its own bytes.
      const bytes = Buffer.concat([fixture.startBytes, Buffer.from("// uncommitted original\n")]);
      fs.writeFileSync(target, bytes);
      const mode = fs.statSync(target).mode & 0o7777;
      const sha256 = e3Sha256(bytes);
      const delivery = await e4Prepare(project);
      expect(delivery.record).toMatchObject({ target: e4IMPL_ARTIFACT, beforeArtifactSha256: sha256 });
      expect(delivery.content).toContain(bytes.toString("utf8"));
      expect(fs.readFileSync(target)).toEqual(bytes);
      const originals = e4Data(await readVersionArtifacts({ project, version: version.id }),
        "unchanged first completion saved original");
      const [original] = originals.entries;
      expect(originals.entries).toEqual([expect.objectContaining({ target: e4IMPL_ARTIFACT,
        owner: e3IMPL_ROOT, tdd: e3IMPL_FILE, state: "loaded", sha256, mode })]);
      if (original?.state !== "loaded") throw new Error("The write preparation must save the loaded original");
      const originalFile = path.join(project.metaRoot, "generation", version.id, original.bytesFile);
      expect(fs.readFileSync(originalFile)).toEqual(bytes);
      const recordsBefore = e4Data(await readGenerationRecords({ project, version }),
        "unchanged first completion actual before records");
      expect(recordsBefore.receipts).toEqual([]);
      expect(recordsBefore.deliveries.filter((entry) => entry.active && entry.target === e4IMPL_ARTIFACT))
        .toEqual([delivery.record]);

      const unavailableOriginal = originalFile + ".unavailable";
      fs.renameSync(originalFile, unavailableOriginal);
      try {
        const beforeRefusal = treeDigest(fixture.root.root, [".git"]);
        const refused = e4Failure(await prepareGeneration({ project, tdd: e3IMPL_FILE }), "SOURCE_MISSING");
        expect(refused.details).toMatchObject({ effect: "none",
          issues: [expect.objectContaining({ code: "SOURCE_MISSING", file: delivery.record.beforeRestoreRef })] });
        expectSameDigest(beforeRefusal, treeDigest(fixture.root.root, [".git"]));
      } finally {
        fs.renameSync(unavailableOriginal, originalFile);
      }
      expect(e4Data(await readGenerationRecords({ project, version }),
        "a missing original leaves the first delivery active")).toEqual(recordsBefore);

      fs.writeFileSync(target, bytes);
      const completed = e4Data(await completeGeneration({ project, generationToken: delivery.token,
        changedFiles: [e4IMPL_ARTIFACT] }), "unchanged first completion actual write result");
      if (completed.mode !== "result") throw new Error("The first write must return a receipt");
      const { receipt } = completed;
      expect(receipt).toMatchObject({ deliveryId: delivery.record.id, version, tdd: e3IMPL_FILE,
        target: e4IMPL_ARTIFACT, artifactAction: "write", artifactSha256: sha256, active: true });
      expect(fs.readFileSync(target)).toEqual(bytes);
      expect(fs.statSync(target).mode & 0o7777).toBe(mode);

      const recordsAfter = e4Data(await readGenerationRecords({ project, version }),
        "unchanged first completion verified records");
      expect(recordsAfter.check).toMatchObject({ passed: true, issues: [] });
      expect(recordsAfter.receipts).toEqual([receipt]);
      expect(recordsAfter.deliveries).toEqual(recordsBefore.deliveries);
      expect(recordsAfter.ledger.activeIds).toContain(receipt.id);
      expect(e4Data(await readVersionArtifacts({ project, version: version.id }),
        "unchanged first completion retains its saved original")).toEqual(originals);
      expect(fs.readFileSync(originalFile)).toEqual(bytes);
    });
});

const e48UnitArtifact = "tests/e4_engine.unit.test.cjs";
const e48UnitGroup = "unit_generation_impl";
const e48GroupListLog = "e48-group-list.log";
const e48Runner = {
  protocol: "ait-test-runner/1" as const,
  file: ["node", "{file}", e4IMPL_ARTIFACT, "{runId}"],
  group: ["node", "{file}", e4IMPL_ARTIFACT, "{runId}", "{group}"],
  list: ["node", "{file}", "--list-groups"],
  session: ["node", "{file}", "--session"],
};

const e48ModuleChecks = String.raw`
const implementation = require(path.join(cwd, ${JSON.stringify(e4IMPL_ARTIFACT)}));
assert.equal(implementation.sum(2, 3), 5);
assert.throws(() => implementation.sum('2', 3), TypeError);
`;

const e48ModuleProgram = sessionTestProgram({
  module_generation: e48ModuleChecks + "assert.deepEqual([implementation.sum(1, 2), implementation.sum(-3, 3)], [3, 0]);",
  quality_generation_test: e48ModuleChecks + "assert.equal(typeof implementation.sum, 'function');",
});

const e48Owners = [
  { owner: e3IMPL_ROOT, ownerFile: e3IMPL_FILE, target: e4IMPL_ARTIFACT },
  { owner: e3IMPL_TEST, ownerFile: e3IMPL_FILE, target: e48UnitArtifact },
  { owner: e3FSD_TEST, ownerFile: e3FSD_FILE, target: e4TEST_ARTIFACT },
] as const;

const e48FsdScope = { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT } as const;

const e48TddScope = { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP } as const;

const e48PrdScope = { kind: "prd", file: e3PRD_FILE } as const;

const e48ParentClause = "The engine must return 5 when sum receives 2 and 3.";
const e48ModuleSignature = "export function sum(a: number, b: number): number;";

const e48ChildClause = (result: number) => `This file implements sum(2, 3) as ${result}.`;

function e48ModuleCoverage(unitTargets: string[]): Specs.TestCoverage {
  return { test: e3FSD_TEST, kind: "module", subjects: [e3FSD_RESP], testTdds: [], childTests: [], unitTargets,
    requiredRuns: [
      { id: "module_generation", scenario: e3FSD_RESP, execution: { select: "file" } },
      { id: "quality_generation_test", scenario: null, execution: { select: "file" } },
    ] };
}

function e48FsdBirth(): Specs.ChangeSet {
  const changes = e3FsdChanges();
  changes.graph.add = [{ src: e3PRD_ROOT, dst: e3FSD_ROOT, rel: "derives" }];
  changes.graph.artifactBindings.set = [{ owner: e3FSD_TEST, target: e4TEST_ARTIFACT }];
  changes.graph.testCoverage.set = [e48ModuleCoverage([])];
  for (const decision of changes.decisions) {
    if (decision.action !== "add") continue;
    if (decision.id === e3FSD_ROOT) {
      decision.content = decision.content.replace("export function generationRoot(input: string): Promise<string>;", e48ModuleSignature);
    }
    if (decision.id === e3FSD_RESP) {
      decision.content = decision.content.replace("### 对外接口", `${e48ParentClause}\n\n### 对外接口`);
    }
    if (decision.id === e3FSD_TEST) {
      decision.content = decision.content.replace("### 对外接口",
        `\`\`\`yaml\ntarget_file: ${e4TEST_ARTIFACT}\n\`\`\`\n\n### 对外接口`);
    }
  }
  return changes;
}

function e48TddBirth(sum: number): Specs.ChangeSet {
  const changes = e3ImplementationTddBirth();
  changes.graph.artifactBindings.set = [{ owner: e3IMPL_ROOT, target: e4IMPL_ARTIFACT },
    { owner: e3IMPL_TEST, target: e48UnitArtifact }];
  changes.graph.testCoverage.set = [
    { test: e3IMPL_TEST, kind: "unit", subjects: [e3IMPL_ROOT], testTdds: [], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "unit_generation_impl", scenario: null, execution: { select: { group: e48UnitGroup } } }] },
    e48ModuleCoverage([e3IMPL_TEST]),
  ];
  for (const decision of changes.decisions) {
    if (decision.action !== "add") continue;
    if (decision.id === e3IMPL_TEST) decision.content = decision.content.replace(e3IMPL_ARTIFACT, e48UnitArtifact);
    if (decision.id === e3IMPL_ROOT) {
      decision.content = decision.content.replace(e3IMPL_ARTIFACT, e4IMPL_ARTIFACT) + "\n\n" + e48ChildClause(sum) + "\n";
    }
  }
  return changes;
}

async function e48Snapshot(project: Protocol.ProjectContext, version: Protocol.VersionRef) {
  return e4Data(await readMutationSnapshot({ project, version }), "read the actual selected version graph").semantic;
}

async function e48CloseFsdCoverage(project: Protocol.ProjectContext, version: string): Promise<void> {
  expect(e4Data(await reopenLayer({ project, layer: "fsd" }), "review coverage after its actual unit design").phase).toBe("fsd-creating");
  await e4ReviewApply(project, "fsd", e48FsdScope, { decisions: [], graph: e3EmptyGraph() });
  await e48ConfirmFsdCoverage(project, version);
}

async function e48ConfirmFsdCoverage(project: Protocol.ProjectContext, version: string): Promise<void> {
  const current = await e48Snapshot(project, { kind: "version", id: version });
  const records = e4Data(await readInterfaceReviewRecords({ project, version }), "direct graph interface reviews");
  const review = e4Data(buildInterfaceReviewContext({ snapshot: current, existing: records.records }), "direct FSD contract");
  expect(e4Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(review) }),
    "confirm unchanged FSD clauses and current test coverage").phase).toBe("fsd-confirm");
}

async function e48WriteModelArtifact(project: Protocol.ProjectContext, version: string, design: string, program: string) {
  const selection = { project, version, owner: e3IMPL_ROOT, contentMode: "model" } as const;
  const observed = await observeGeneration(project, () => prepareGeneration({ ...selection, output: "memory" }));
  const memoryResult = e4Data(observed.result, "prepare the selected implementation as a memory model");
  if (memoryResult.mode !== "prepare" || memoryResult.delivery.output !== "memory") {
    throw new Error("Expected the model carrier in memory");
  }
  const memory = memoryResult.delivery;
  expect(memory.content.mode).toBe("model-input");
  const ownerSource = memory.content.sources.find(({ id, view, roles }) =>
    id === `${e3IMPL_ROOT} (${e3IMPL_FILE}, document)` && view === "current" && roles.includes("target"));
  if (ownerSource === undefined) throw new Error("Expected the full selected TDD source in the model");
  const modelText = Buffer.from(memory.content.text, "utf8");
  expect(Buffer.concat(ownerSource.ranges.map(([start, end]) => modelText.subarray(start, end))))
    .toEqual(Buffer.from(design, "utf8"));
  expect(readSpecFiles(observed.whole)).toContain(e3IMPL_FILE);
  expect(readSpecFiles(observed.whole)).not.toContain(e3FSD_FILE);
  expect(observed.sections.some(({ file, text }) => file.endsWith(e3FSD_FILE) && text.includes(e48ParentClause)))
    .toBe(true);
  const identity = { version: { kind: "version", id: version }, owner: e3IMPL_ROOT, ownerFile: e3IMPL_FILE,
    tdd: e3IMPL_FILE, target: e4IMPL_ARTIFACT, artifactAction: "write" };
  expect(e4Data(await readGenerationTokenBinding({ project, generationToken: memory.token }), "read the memory model token binding"))
    .toMatchObject({ ...identity, deliveryId: memory.record.id, contextSha256: memory.sha256 });

  const fileResult = e4Data(await prepareGeneration({ ...selection, output: "file" }), "prepare the same implementation as a model file");
  if (fileResult.mode !== "prepare" || fileResult.delivery.output !== "file") {
    throw new Error("Expected the model carrier on disk");
  }
  const file = fileResult.delivery;
  try {
    const carrier = fs.readFileSync(file.path);
    expect(carrier).toEqual(Buffer.from(JSON.stringify(memory.content), "utf8"));
    expect(file).toMatchObject({ bytes: carrier.length, sha256: e2Sha256(carrier), record: identity });
    expect(memory).toMatchObject({ bytes: file.bytes, sha256: file.sha256 });
    expect(file.token).not.toBe(memory.token);
    const receipt = await e4WriteReceipt(project, file, program);
    const recorded = e4Data(await registerGenerationReceiptForDelivery({ project, generationToken: file.token }),
      "read the receipt bound to the actual model file");
    expect(recorded).toMatchObject({ artifact: { owner: e3IMPL_ROOT, ownerKind: "tdd-root", target: e4IMPL_ARTIFACT },
      graphSchema: "ait-specgraph/2", contextSha256: file.sha256, repeated: true, receipt });
    return { receipt, token: file.token, deliveryId: file.record.id };
  } finally {
    fs.rmSync(file.path, { force: true });
    fs.rmdirSync(path.dirname(file.path));
  }
}

async function e48WriteArtifacts(project: Protocol.ProjectContext, version: string,
  beforeModuleReceipt: (delivery: Pick<Delivery, "record" | "token">) => Promise<void>) {
  const design = await e48Snapshot(project, { kind: "version", id: version });
  const responsibilityRange = design.documents.find(({ file }) => file === e3FSD_FILE)?.chunks.find(({ id }) => id === e3FSD_RESP);
  if (responsibilityRange === undefined) throw new Error("Expected the indexed range of the actual parent responsibility");
  const implementation = design.documents.find(({ file }) => file === e3IMPL_FILE);
  if (implementation === undefined) throw new Error("Expected the indexed implementation TDD");
  const completed = [];
  for (const identity of e48Owners) {
    const read = await observeGeneration(project, () => prepareGeneration({
      project, owner: identity.owner, output: "memory",
      ...(identity.owner === e3IMPL_ROOT ? {} : { version }),
    }));
    const result = e4Data(read.result, "prepare by the actual artifact owner " + identity.owner);
    const specFiles = readSpecFiles(read.reads);
    const allowed = new Set<string>([e3PRD_FILE, e3FSD_FILE, e3IMPL_FILE]);
    expect(specFiles).toContain(identity.ownerFile);
    expect(specFiles.filter((file) => !allowed.has(file))).toEqual([]);
    const artifacts = new Set<string>([identity.target]);
    if (identity.owner === e3IMPL_TEST) artifacts.add(e4IMPL_ARTIFACT);
    expect(read.reads.filter((file) => /^(?:src|tests)\//.test(file) && !artifacts.has(file))).toEqual([]);
    expect(read.deliveryIds).toBeGreaterThan(0);
    const navigationRoot = `<!-- @id:${e3FSD_ROOT} -->`;
    if (identity.owner !== e3FSD_TEST) {
      expect(readSpecFiles(read.whole)).toContain(e3IMPL_FILE);
      expect(readSpecFiles(read.whole)).not.toContain(e3FSD_FILE);
      expect(read.sections.some(({ text }) => text.includes(navigationRoot))).toBe(false);
      const fsdSections = read.sections.filter(({ file }) => file.endsWith(e3FSD_FILE));
      expect(fsdSections.some(({ text }) => text.includes(e48ParentClause))).toBe(true);
      expect(fsdSections.every(({ startByte, endByte }) =>
        startByte >= responsibilityRange.startByte && endByte <= responsibilityRange.endByte)).toBe(true);
    }
    if (result.mode !== "prepare" || result.delivery.output !== "memory") throw new Error("Expected a full memory delivery for " + identity.owner);
    const { delivery } = result;
    expect(delivery.record).toMatchObject({ ...identity, version: { kind: "version", id: version }, artifactAction: "write" });
    expect(delivery.content).toContain(`<!-- @id:${identity.owner} -->`);
    if (identity.owner !== e3FSD_TEST) {
      expect(delivery.content).toContain(e48ChildClause(5));
      expect(delivery.content).not.toContain(navigationRoot);
    }
    if (identity.owner === e3IMPL_TEST) {
      expect(read.whole).toContain(e4IMPL_ARTIFACT);
      expect(delivery.content).toContain(`<!-- @id:${e3IMPL_ROOT} -->`);
      expect(delivery.content).toContain("## Current tested artifact");
      expect(delivery.content).toContain(`"tested_file": "${e4IMPL_ARTIFACT}"`);
      expect(delivery.content).toContain(e4Implementation);
      expect(delivery.content).toContain(`"target_file": "${e48UnitArtifact}"`);
    }
    if (identity.owner === e3FSD_TEST) {
      expect(delivery.content).toContain(`<!-- @id:${e3FSD_ROOT} -->`);
      expect(delivery.content).toContain(e48ModuleSignature);
      expect(delivery.content).not.toContain(e48ParentClause);
      expect(delivery.content).not.toContain(e48ChildClause(5));
      expect(readSpecFiles(read.reads)).not.toContain(e3IMPL_FILE);
    }
    if (identity.owner !== e3IMPL_ROOT) expect(delivery.record.tdd).toBeUndefined();
    const unitProgram = e4TestProgram
      .replace("const runId = process.argv[3];", "const runId = process.argv[3];\nassert.equal(runId, 'unit_generation_impl');")
      .replace("const implementation = {};", String.raw`
const group = ${JSON.stringify(e48UnitGroup)};
if (process.argv[2] === '--list-groups') {
  const file = path.relative(process.cwd(), __filename).split(path.sep).join('/');
  fs.appendFileSync(${JSON.stringify(e48GroupListLog)}, JSON.stringify(file) + '\n');
  process.stdout.write(JSON.stringify({ groups: [{ id: group, cases: ['checks sum and rejects invalid input'] }] }));
  process.exit(0);
}
assert.match(group, new RegExp(process.argv[4], 'u'));
const implementation = {};`);
    const program = identity.owner === e3IMPL_ROOT ? e4Implementation + "// /2 managed implementation\n"
      : identity.owner === e3FSD_TEST ? e48ModuleProgram : unitProgram;
    const { receipt, token, deliveryId } = identity.owner === e3IMPL_ROOT
      ? await e48WriteModelArtifact(project, version, implementation.content, program)
      : {
        receipt: await e4WriteReceipt(project, delivery, program,
          identity.owner === e3FSD_TEST ? () => beforeModuleReceipt(delivery) : undefined),
        token: delivery.token,
        deliveryId: delivery.record.id,
      };
    expect(receipt).toMatchObject({ ...identity, deliveryId, artifactAction: "write", active: true });
    if (identity.owner === e3FSD_TEST) {
      const docsRepository = path.dirname(project.docsRoot);
      const beforeRepeat = treeDigest(docsRepository, [".git"]);
      const repeated = e4Data(await registerGenerationReceiptForDelivery({ project, generationToken: delivery.token }),
        "repeat registration for the confirmed module TEST");
      expect(repeated).toMatchObject({ artifact: { ...identity, ownerKind: "fsd-test" }, graphSchema: "ait-specgraph/2",
        contextSha256: delivery.record.contextSha256, repeated: true });
      expect(repeated.receipt).toEqual(receipt);
      expectSameDigest(beforeRepeat, treeDigest(docsRepository, [".git"]));
    }
    completed.push({ ...identity, receipt, token, bytes: Buffer.from(program) });
  }
  const records = e4Data(await readGenerationRecords({ project, version: { kind: "version", id: version } }), "verify all three direct owners");
  expect(records.check).toMatchObject({ passed: true, issues: [] });
  expect(records.receipts.filter(({ active }) => active)).toHaveLength(e48Owners.length);
  expect(records.receipts.filter(({ active }) => active)).toEqual(expect.arrayContaining(completed.map(({ receipt }) => receipt)));
  return { files: completed, records };
}

describe("unit_generation_coordinator | unit_version_manager | v034_reuse_regeneration", () => {
  it("regenerates one verified reused artifact under its confirmed design and reruns every required real TEST process", { timeout: 300_000 }, async () => {
    await withGenerationWorkspace(async (base) => {
      const fixture = await e3MigrationArtifactDesign(base, "reuse");
      const { project, root, original } = fixture;
      const target = "src/demo.ts", absolute = path.join(project.cwd, target);
      const version = { kind: "version" as const, id: e3VERSION };
      const records = async () => e3Data(await readGenerationRecords({ project, version }), "v034 current generation");
      const acceptance = async () => e3Data(await E4Acceptance.readAcceptanceRecords({ project, version: e3VERSION }), "v034 actual TEST records");
      const reused = await records();
      const reuse = reused.reuses.find((entry) => entry.target === target && entry.active);
      if (reuse === undefined) throw new Error("v034 requires the real confirmed migration reuse");
      expect(reused.receipts).toEqual([]);
      expect(reused.deliveries).toEqual([]);
      expect(reuse).toMatchObject({ tdd: e3IMPL_FILE, beforeSha256: e3Sha256(original), artifactSha256: e3Sha256(original) });
      expect(fs.readFileSync(absolute)).toEqual(original);
      expect(e3Data(await readVersionSnapshot({ project }), "v034 confirmed original design").phase).toBe("tdd-confirm");

      // Each required run executes this genuinely generated ESM test artifact.
      // Its quality branch reads only itself; unit/module branches load demo independently.
      const program = String.raw`import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
const runId = process.argv[2];
const self = fs.readFileSync(path.join(process.cwd(), process.argv[1]), 'utf8');
let businessExports = [];
if (runId === 'quality_generation_test') {
  assert.equal(typeof checkImplementation, 'function');
  for (const scenario of ['quality_generation_test', 'unit_generation_impl', 'module_generation', 'USAGE_ERROR', 'READ_FAILED'])
    assert.ok(self.includes(scenario), 'test artifact must retain ' + scenario);
} else {
  assert.ok(['unit_generation_impl', 'module_generation'].includes(runId));
  const implementation = await import('data:text/javascript;base64,' + fs.readFileSync('src/demo.ts').toString('base64'));
  businessExports = Object.keys(implementation).sort();
  await checkImplementation(implementation);
  if (runId === 'unit_generation_impl') assert.equal(implementation.value, 1);
  else assert.deepEqual([implementation.value, String(implementation.value)], [1, '1']);
}
async function checkImplementation(implementation) {
  assert.equal(implementation.value, 1);
  // The legacy implementation exports value. The same confirmed FSD also
  // declares generateValue; when repaired, its actual callable contract is checked.
  if (Object.hasOwn(implementation, 'generateValue')) {
    assert.equal(await implementation.generateValue('input'), 'ok');
    assert.equal(await implementation.generateValue('ordinary'), 'ordinary');
    await assert.rejects(implementation.generateValue(42), { code: 'USAGE_ERROR' });
    await assert.rejects(implementation.generateValue('state-boundary'), { code: 'PHASE_NOT_OPEN' });
    await assert.rejects(implementation.generateValue('failure-recovery'), { code: 'READ_FAILED' });
  }
}
fs.appendFileSync('v034-process-events.jsonl', JSON.stringify({ runId, pid: process.pid,
  nonce: randomUUID(), cwd: process.cwd(), businessExports }) + '\n');
console.log('v034 independent assertions completed run=' + runId);
`;
      const testDelivery = await e3Prepare(project, e3TEST_FILE);
      const testReceipt = await e3WriteAndComplete(project, testDelivery, program);
      const testBytes = fs.readFileSync(path.join(project.cwd, e3TEST_ARTIFACT));
      const eventFile = path.join(project.cwd, "v034-process-events.jsonl");
      const events = () => fs.readFileSync(eventFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as {
        runId: string; pid: number; nonce: string; cwd: string; businessExports: string[];
      });
      const command = "v034 independent quality unit and module assertions";
      const refreshPlan = async (savedRuns?: E4Acceptance.TestRun[]) => {
        const current = await fixture.snapshot();
        const shown = e3Data(await E4Acceptance.readAcceptanceConfiguration({ project }), "v034 required run scope");
        const configuredRuns: E4Acceptance.TestRun[] = savedRuns ?? shown.scope.targets.flatMap((subject) => subject.requiredRuns.map((run) => ({
          id: run.id, target: subject.id, testTdd: run.testTdd, scenario: run.scenario, after: [],
          command: { executable: process.execPath, cwd: project.cwd, timeoutMs: 10_000,
            args: ["--input-type=module", "-e",
              "const fs = await import('node:fs'); await import('data:text/javascript;base64,' + fs.readFileSync(process.argv[1]).toString('base64'));",
              e3TEST_ARTIFACT, run.id] },
        })));
        const plan = e3Data(E4Acceptance.planAcceptance({ version: e3VERSION, snapshot: current.semantic, affected: [],
          generation: await records(), existing: (await acceptance()).evidence, configuredRuns,
          sources: e3Data(await E4Acceptance.readAcceptanceSources({ project, version: e3VERSION, configuredRuns }), "v034 real command and file sources"),
        }), "v034 plan from actual sources");
        const configured = e3Data(await E4Acceptance.configureAcceptance({ project, command, plan }), "v034 configure original required runs");
        expect(configured.check.passed, JSON.stringify(configured.check.issues)).toBe(true);
        if (configured.plan === null) throw new Error("v034 has no saved acceptance plan");
        return configured.plan;
      };
      const firstPlan = await refreshPlan();
      const runIds = ["quality_generation_test", "unit_generation_impl", "module_generation"].sort();
      expect(firstPlan.runs.map((run) => run.id).sort()).toEqual(runIds);
      const firstRun = e3Data(await E4Acceptance.executeAcceptance({ project, plan: firstPlan, purpose: "acceptance.run" }), "v034 first three independent processes");
      expect(firstRun).toMatchObject({ ran: true, passed: true, exitCode: 0, changedFiles: [], issues: [] });
      expect(firstRun.evidence).toHaveLength(3);
      const firstResults = await acceptance();
      expect(firstResults.check.passed, JSON.stringify(firstResults.check.issues)).toBe(true);
      expect(firstResults.evidence.map(({ runId }) => runId).sort()).toEqual(runIds);
      const artifacts = [
        { path: target, sha256: e3Sha256(fs.readFileSync(absolute)) },
        { path: e3TEST_ARTIFACT, sha256: e3Sha256(testBytes) },
      ];
      const roundIds = new Set<string>();
      for (const result of firstResults.evidence) {
        expect(result).toMatchObject({ status: "passed", exitCode: 0, signal: null, logRef: null });
        expect(result.startedAt).not.toBeNull(); expect(result.finishedAt).not.toBeNull();
        const stored = firstResults.ledger.records.find((entry) => entry.id === result.id);
        if (stored === undefined) throw new Error("v034 actual execution is absent from its ledger");
        expect(stored.payloadHash).toBe(e3Sha256(stored.payload));
        const payload = JSON.parse(Buffer.from(stored.payload).toString("utf8")) as {
          schema: string; evidence: E4Acceptance.Evidence; command: E4Acceptance.Command; logSha256?: string;
          materialFingerprint: string; roundBinding: { recordId: string; payloadHash: string };
        };
        expect(payload.schema).toBe("ait-acceptance-result/1");
        expect(payload.evidence).toEqual(result);
        expect(payload.command).toEqual(firstPlan.runs.find((run) => run.id === result.runId)!.command);
        expect(payload.logSha256).toBeUndefined();
        const fingerprint = firstPlan.runFingerprints.find((run) => run.runId === result.runId)!.fingerprint;
        expect(result.sourceFingerprint).toBe(fingerprint);
        expect(stored.manifest.sources).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: "command", id: "acceptance-run:" + result.runId, sha256: fingerprint }),
          expect.objectContaining({ kind: "command", id: "acceptance-material:" + result.runId, sha256: payload.materialFingerprint }),
        ]));
        const round = firstResults.ledger.records.find(({ id }) => id === payload.roundBinding.recordId);
        if (round === undefined) throw new Error("v034 execution has no shared round in its ledger");
        roundIds.add(round.id);
        expect(payload.roundBinding.payloadHash).toBe(round.payloadHash);
        expect(round.payloadHash).toBe(e3Sha256(round.payload));
        expect(JSON.parse(Buffer.from(round.payload).toString("utf8"))).toEqual({
          schema: "ait-acceptance-round/1", roundId: round.id, purpose: "acceptance.run",
          planId: firstPlan.id, planFingerprint: firstPlan.fingerprint, sourceRevision: firstPlan.sourceRevision,
          configurationFingerprint: firstPlan.sources.configurationFingerprint,
          codeFingerprint: e3Sha256(JSON.stringify(artifacts)), artifacts,
        });
      }
      expect(roundIds.size).toBe(1);
      const firstEvents = events();
      expect(firstEvents.map((entry) => entry.runId).sort()).toEqual(runIds);
      expect(new Set(firstEvents.map((entry) => entry.nonce)).size).toBe(3);
      expect(firstEvents.every((entry) => entry.pid !== process.pid && entry.cwd === project.cwd)).toBe(true);
      expect(firstEvents.filter((entry) => entry.runId !== "quality_generation_test").map((entry) => entry.businessExports))
        .toEqual([["value"], ["value"]]);
      const quality = firstResults.evidence.find((entry) => entry.runId === "quality_generation_test")!;

      const before = await fixture.snapshot();
      const historyFile = path.join(project.metaRoot, "spec-history", e3VERSION + ".json");
      const historyBytes = fs.readFileSync(historyFile);
      const beforeGeneration = await records();
      const versionState = e3Data(await readVersionSnapshot({ project }), "v034 confirmed chunk states before re-delivery");
      const lifecycle = e3Data(await readLayerWorkingState({ project, version: e3VERSION }), "v034 confirmed lifecycle facts");
      if (lifecycle === null) throw new Error("v034 real migration lost its current lifecycle");
      const metadata = e2ReadMeta(project), originals = e3Data(await readVersionArtifacts({ project, version: e3VERSION }), "v034 original artifact index");
      expect(originals.entries.some((entry) => entry.target === target)).toBe(false);
      const originalMode = fs.statSync(absolute).mode & 0o7777;
      const sourcePaths = e3Data(await listLayerSourcePaths({ project, version: e3VERSION }), "v034 preserved design sources");
      const sourceBytes = new Map(sourcePaths.filter((file) => !file.endsWith("/" + e3VERSION + ".json"))
        .map((file) => [file, fs.readFileSync(path.join(project.cwd, file))]));
      const designBodies = treeDigest(path.join(root.root, "versions", e3VERSION));
      const legacy = readMeta(root, V);
      const legacyHistory = fileDigests(root.meta, ["versions/" + V + ".yaml", "chunks-index-" + V + ".yaml", "specgraph-" + V + ".yaml",
        ...legacy.changes.map((id) => "changes/" + id + ".yaml")]);
      const legacyBodies = treeDigest(path.join(root.root, "versions", V));
      const baseline = e2LoadedStorage(e3Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "v034 original baseline"));
      const optional = new Map(before.semantic.migration!.artifacts.filter((entry) => entry.path !== target)
        .map((entry) => [entry.path, fs.readFileSync(path.join(project.cwd, entry.path))]));

      // A later call must reject real target bytes that no longer match the reuse.
      const rejectedState = treeDigest(root.root, [".git"]);
      fs.writeFileSync(absolute, "export const value = 9;\n");
      const changedSource = e4Failure(await prepareGeneration({ project, tdd: e3IMPL_FILE, artifactAction: "write" }), "MIGRATION_STALE");
      expect(changedSource.error).toBe("selected migration artifact changed before delivery");
      expectSameDigest(rejectedState, treeDigest(root.root, [".git"]));
      fs.writeFileSync(absolute, original);
      expect(await records()).toEqual(beforeGeneration);

      const firstDelivery = await e3Prepare(project, e3IMPL_FILE, "memory");
      expect(firstDelivery).toMatchObject({ output: "memory", record: { tdd: e3IMPL_FILE, target,
        artifactAction: "write", beforeArtifactSha256: reuse.artifactSha256, active: true } });
      expect(fs.readFileSync(absolute)).toEqual(original);
      const capturedOriginals = e3Data(await readVersionArtifacts({ project, version: e3VERSION }), "v034 first write preparation captures its original");
      expect(capturedOriginals.entries).toHaveLength(originals.entries.length + 1);
      expect({ ...capturedOriginals, entries: capturedOriginals.entries.filter((entry) => entry.target !== target) }).toEqual(originals);
      const capturedOriginal = capturedOriginals.entries.find((entry) => entry.target === target);
      const commit = metadata.code_base;
      if (commit === null) throw new Error("v034 requires the work version's bound host commit");
      const blob = git(project.cwd, ["rev-parse", `${commit}:${target}`]);
      expect(capturedOriginal).toEqual({ target, owner: e3IMPL_ROOT, tdd: e3IMPL_FILE,
        state: "git", commit, blob, executable: false, representation: "raw",
        sha256: e3Sha256(original), mode: originalMode });
      if (capturedOriginal?.state !== "git") throw new Error("v034 requires the original's Git reference");
      const originalDirectory = path.join(project.metaRoot, "generation", e3VERSION);
      const originalRef = `project-docs/.meta/generation/${e3VERSION}/originals.json`;
      const expectOriginalBytes = async () => {
        expect(Buffer.from(e3Data(await readArtifactOriginalBytes(project, e3VERSION, capturedOriginal),
          "v034 read the bound original bytes"))).toEqual(original);
        expect([...treeDigest(path.join(originalDirectory, "originals")).keys()]).toEqual([]);
      };
      expect(firstDelivery.record.beforeRestoreRef).toBe(originalRef);
      await expectOriginalBytes();
      const pending = await records();
      expect(pending.reuses.find((entry) => entry.id === reuse.id)).toEqual({ ...reuse, active: false });
      expect(pending.receipts.some((entry) => entry.active && entry.target === target)).toBe(false);
      expect(pending.ledger.activeIds).not.toContain(reuse.id);
      const pendingPlan = e3Data(await E4Acceptance.readAcceptanceConfiguration({ project }), "v034 configured plan is a saved plan, not a new generation audit");
      expect(pendingPlan.check.passed).toBe(true);
      const pendingConfirmation = e4Failure(await confirmVersion({ project, version: e3VERSION, accepted: true }));
      expect(["GENERATION_INVALID", "MIGRATION_INCOMPLETE"]).toContain(pendingConfirmation.code);

      const delivery = await e3Prepare(project, e3IMPL_FILE, "file");
      if (delivery.output !== "file") throw new Error("v034 second preparation did not deliver its complete file bundle");
      tmpDirs.push(path.dirname(delivery.path));
      expect(delivery.token).not.toBe(firstDelivery.token);
      expect(delivery.record.id).not.toBe(firstDelivery.record.id);
      expect(delivery.record.beforeArtifactSha256).toBe(reuse.artifactSha256);
      expect(fs.readFileSync(absolute)).toEqual(original);
      expect(e3Data(await readVersionArtifacts({ project, version: e3VERSION }), "v034 repeated preparation retains the first original")).toEqual(capturedOriginals);
      expect(delivery.record.beforeRestoreRef).toBe(originalRef);
      await expectOriginalBytes();
      const activeDelivery = await records();
      expect(activeDelivery.deliveries.filter((entry) => entry.active && entry.target === target)).toEqual([delivery.record]);
      expect(activeDelivery.deliveries.find((entry) => entry.id === firstDelivery.record.id)?.active).toBe(false);
      const unchanged = treeDigest(root.root, [".git"]);
      e4Failure(await completeGeneration({ project, generationToken: firstDelivery.token, changedFiles: [target] }), "STALE_INPUT");
      expect(await resolveGenerationToken({ project, generationToken: firstDelivery.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      expectSameDigest(unchanged, treeDigest(root.root, [".git"]));
      expect(await records()).toEqual(activeDelivery);
      expect(fs.readFileSync(absolute)).toEqual(original);
      fs.writeFileSync(absolute, original);
      const sameBytesResult = e3Data(await completeGeneration({ project, generationToken: delivery.token,
        changedFiles: [target] }), "v034 current delivery writes the original bytes");
      if (sameBytesResult.mode !== "result") throw new Error("v034 same-byte write did not return a receipt");
      const sameBytesReceipt = sameBytesResult.receipt;
      expect(sameBytesReceipt).toMatchObject({ deliveryId: delivery.record.id, version, tdd: e3IMPL_FILE, target,
        artifactAction: "write", artifactSha256: e3Sha256(original), active: true });
      expect(fs.readFileSync(absolute)).toEqual(original);
      expect(fs.statSync(absolute).mode & 0o7777).toBe(originalMode);
      const sameBytesRecords = await records();
      expect(sameBytesRecords.check).toMatchObject({ passed: true, issues: [] });
      expect(sameBytesRecords.receipts.filter((entry) => entry.target === target)).toEqual([sameBytesReceipt]);
      expect(sameBytesRecords.ledger.activeIds).toContain(sameBytesReceipt.id);
      const sameBytesEvidence = sameBytesRecords.ledger.records.find((entry) => entry.id === sameBytesReceipt.id);
      expect(sameBytesEvidence).toBeDefined();

      // Repair the FSD's existing callable contract while preserving its legacy value export.
      const repaired = "export const value = 1;\n" +
        "export async function generateValue(input = '') {\n" +
        "  if (typeof input !== 'string') throw Object.assign(new TypeError('string required'), { code: 'USAGE_ERROR' });\n" +
        "  if (input === 'state-boundary') throw Object.assign(new Error('closed'), { code: 'PHASE_NOT_OPEN' });\n" +
        "  if (input === 'failure-recovery') throw Object.assign(new Error('read failed'), { code: 'READ_FAILED' });\n" +
        "  return input === 'input' ? 'ok' : input;\n};\n";
      const revisedDelivery = await e3Prepare(project, e3IMPL_FILE);
      expect(revisedDelivery.token).not.toBe(delivery.token);
      expect(revisedDelivery.record.id).not.toBe(delivery.record.id);
      expect(revisedDelivery.record.beforeArtifactSha256).toBe(e3Sha256(original));
      expect(await resolveGenerationToken({ project, generationToken: delivery.token }))
        .toMatchObject({ ok: false, code: "STALE_INPUT" });
      const receipt = await e3WriteAndComplete(project, revisedDelivery, repaired);
      expect(receipt).toMatchObject({ deliveryId: revisedDelivery.record.id, version, tdd: e3IMPL_FILE, target,
        artifactAction: "write", artifactSha256: e3Sha256(repaired), active: true });
      const repairedBytes = fs.readFileSync(absolute);
      expect(repairedBytes).toEqual(Buffer.from(repaired, "utf8"));
      expect(repairedBytes).not.toEqual(original);
      expect(fs.statSync(absolute).mode & 0o7777).toBe(originalMode);
      const generated = await records();
      expect(generated.check.passed, JSON.stringify(generated.check.issues)).toBe(true);
      expect(generated.deliveries.filter((entry) => entry.active && entry.target === target)).toEqual([revisedDelivery.record]);
      expect(generated.receipts.filter((entry) => entry.active && entry.target === target)).toEqual([receipt]);
      expect(generated.receipts.find((entry) => entry.id === sameBytesReceipt.id)).toEqual({ ...sameBytesReceipt, active: false });
      expect(generated.reuses.find((entry) => entry.id === reuse.id)).toEqual({ ...reuse, active: false });
      expect(generated.receipts.find((entry) => entry.id === testReceipt.id)).toEqual(testReceipt);
      expect(generated.deliveries.find((entry) => entry.id === testDelivery.record.id)).toEqual(testDelivery.record);
      const historical = e3Data(await readGenerationRecords({ project, version, mode: "historical" }), "v034 historical original reuse");
      expect(historical.reuses.find((entry) => entry.id === reuse.id)).toEqual({ ...reuse, active: false });
      expect(historical.ledger.records.find((entry) => entry.id === reuse.id)).toEqual(beforeGeneration.ledger.records.find((entry) => entry.id === reuse.id));
      expect(historical.receipts.find((entry) => entry.id === sameBytesReceipt.id)).toEqual({ ...sameBytesReceipt, active: false });
      expect(historical.receipts.find((entry) => entry.id === receipt.id)).toEqual(receipt);
      expect(historical.ledger.records.find((entry) => entry.id === sameBytesReceipt.id)).toEqual(sameBytesEvidence);
      expect(historical.check.passed, JSON.stringify(historical.check.issues)).toBe(true);
      expect(e3Data(await readVersionArtifacts({ project, version: e3VERSION }), "v034 receipt retains the first write original")).toEqual(capturedOriginals);
      expect(revisedDelivery.record.beforeRestoreRef).toBe(originalRef);
      await expectOriginalBytes();

      const after = await fixture.snapshot();
      for (const field of ["documents", "chunks", "edges", "artifacts", "testCoverage", "interfaceExports", "dependencyUses", "retiring", "continuation"] as const)
        expect(after.semantic[field], "v034 preserved " + field).toEqual(before.semantic[field]);
      expect(after.history).toEqual(before.history);
      expect(fs.readFileSync(historyFile)).toEqual(historyBytes);
      expect(e2ReadMeta(project).lifecycle?.mutationRevision).toBe(after.revision);
      const oldMigration = before.semantic.migration!, migration = after.semantic.migration!;
      const { artifactStates: _oldStates, expectedArtifacts: _oldExpected, dispositions: _oldDispositions, ...oldSources } = oldMigration;
      const { artifactStates: _states, expectedArtifacts: _expected, dispositions: _dispositions, ...sources } = migration;
      expect(sources).toEqual(oldSources);
      expect(migration.dispositions.chunks).toEqual(oldMigration.dispositions.chunks);
      expect(migration.dispositions.auxiliary_files).toEqual(oldMigration.dispositions.auxiliary_files);
      expect(migration.dispositions.artifacts).toEqual([expect.objectContaining({ source_path: target,
        before_sha256: reuse.beforeSha256, target_tdd_root: e3IMPL_ROOT, action: "regenerate" })]);
      expect(migration.artifactStates.filter((entry) => entry.sourcePath === target)).toEqual([expect.objectContaining({
        sourcePath: target, beforeSha256: reuse.beforeSha256, targetTddRoot: e3IMPL_ROOT,
        action: "regenerate", status: "verified", currentSha256: receipt.artifactAction === "write" ? receipt.artifactSha256 : null,
        evidenceId: receipt.id,
      })]);
      expect(migration.expectedArtifacts.find((entry) => entry.path === target)?.sha256).toBe(e3Sha256(repaired));
      const current = e3Data(await readLayerWorkingState({ project, version: e3VERSION }), "v034 preserved confirmed lifecycle");
      if (current === null) throw new Error("v034 receipt lost the actual lifecycle");
      for (const field of ["instanceId", "epochs", "base", "originalRequest", "acceptedFiles", "pending"] as const)
        expect(current.state[field]).toEqual(lifecycle.state[field]);
      const currentMetadata = e2ReadMeta(project);
      expect(currentMetadata.phase).toBe(metadata.phase);
      expect(currentMetadata.lifecycle?.committedBatchIds).toEqual(metadata.lifecycle?.committedBatchIds);
      expect(currentMetadata.lifecycle?.invalidatedBatchIds).toEqual(metadata.lifecycle?.invalidatedBatchIds);
      const afterState = e3Data(await readVersionSnapshot({ project }), "v034 design stays confirmed");
      expect(afterState.phase).toBe("tdd-confirm");
      expect(afterState.chunkStates).toEqual(versionState.chunkStates);
      expectSameDigest(designBodies, treeDigest(path.join(root.root, "versions", e3VERSION)));
      expectSameDigest(legacyBodies, treeDigest(path.join(root.root, "versions", V)));
      expectSameDigest(legacyHistory, fileDigests(root.meta, [...legacyHistory.keys()]));
      expect(e2LoadedStorage(e3Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "v034 immutable baseline"))).toEqual(baseline);
      for (const [file, bytes] of sourceBytes) expect(fs.readFileSync(path.join(project.cwd, file))).toEqual(bytes);
      for (const [file, bytes] of optional) expect(fs.readFileSync(path.join(project.cwd, file))).toEqual(bytes);
      expect(fs.readFileSync(path.join(project.cwd, e3TEST_ARTIFACT))).toEqual(testBytes);

      const invalidated = await acceptance();
      expect(invalidated.check.passed).toBe(false);
      expect(invalidated.evidence.find((entry) => entry.id === quality.id)).toEqual(quality);
      expect(invalidated.ledger.activeIds).toContain(quality.id);
      for (const previous of firstResults.evidence.filter((entry) => entry.runId !== "quality_generation_test")) {
        expect(invalidated.evidence.find((entry) => entry.id === previous.id)).toMatchObject({ status: "stale", logRef: previous.logRef });
        expect(invalidated.ledger.activeIds).not.toContain(previous.id);
      }
      const refreshed = await refreshPlan(firstPlan.runs);
      expect(refreshed.runs).toEqual(firstPlan.runs);
      expect(refreshed.runFingerprints.find((run) => run.runId === quality.runId))
        .toEqual(firstPlan.runFingerprints.find((run) => run.runId === quality.runId));
      const rerun = e3Data(await E4Acceptance.executeAcceptance({ project, plan: refreshed, purpose: "version.confirm" }), "v034 full required rerun");
      e4ExpectFullPass(refreshed, rerun, firstResults.evidence);
      const final = await acceptance();
      expect(final.check.passed, JSON.stringify(final.check.issues)).toBe(true);
      for (const saved of firstResults.ledger.records) expect(final.ledger.records.find((entry) => entry.id === saved.id)).toEqual(saved);
      const finalEvents = events();
      const latest = finalEvents.slice(firstEvents.length);
      expect(finalEvents.slice(0, firstEvents.length)).toEqual(firstEvents);
      expect(latest.map((entry) => entry.runId).sort()).toEqual(runIds);
      expect(latest.filter((entry) => entry.runId !== quality.runId).every((entry) => entry.businessExports.includes("generateValue"))).toBe(true);
      expect(latest.every((entry) => entry.pid !== process.pid && entry.cwd === project.cwd)).toBe(true);
      expect(new Set(finalEvents.map((entry) => entry.nonce)).size).toBe(6);
      expect(finalEvents).toHaveLength(6);
    });
  });
});

describe("unit_generation_coordinator | unit_version_manager | module_versioning_versioning_tests | v036_inherited_retirement", () => {
  it("keeps A's real migration deletion through the B and C baselines, rejects damaged historical evidence and refuses a new ordinary retirement", { timeout: 600_000 }, async () => {
    await withGenerationWorkspace(async (base) => {
      const Generation = await import("../src/orchestration/generation-receipts.js");
      const Api = await import("../src/api/operations.js");
      const migration = await e3MigrationAtTdd(base);
      const { root, project, original, snapshot } = migration;
      const baseline = e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "v036 actual legacy baseline");
      const fixture: E4Fixture = { root, project, base: root.cwd, baseline, startBytes: original };
      // The existing E4 TEST writes process observations outside the two managed artifacts.
      fs.appendFileSync(path.join(root.cwd, ".git", "info", "exclude"), "\n/e4-process-events.jsonl\n");
      const target = "src/demo.ts";
      const before = await snapshot();
      const retired = before.semantic.migration!.sourceChunks.find((chunk) => chunk.layer === "tdd" && chunk.containingChunk === null)!;
      const optional = new Map(before.semantic.migration!.artifacts.filter((entry) => entry.owner === null)
        .map((entry) => [entry.path, fs.readFileSync(path.join(root.cwd, entry.path))]));
      const legacyFiles = new Map(metaHistoryDigests(root.meta));
      const legacyChanges = new Set(e2ReadMeta(project, V).changes.map((id) => path.join("changes", id + ".yaml")));
      for (const file of [...legacyFiles.keys()]) if (!legacyChanges.has(file) &&
        ![path.join("versions", V + ".yaml"), "chunks-index-" + V + ".yaml", "specgraph-" + V + ".yaml"].includes(file)) legacyFiles.delete(file);

      const testBirth = e3TestTddBirth();
      for (const decision of testBirth.decisions) if (decision.action === "add") {
        decision.content = decision.content.replaceAll(e3TEST_ARTIFACT, e4TEST_ARTIFACT);
      }
      testBirth.graph.artifactBindings.set[0]!.target = e4TEST_ARTIFACT;
      const retirement = e3MigrationChanges({ snapshot: before.semantic, layer: "tdd", changes: testBirth, artifacts: "retire" });
      await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST }, changes: retirement });
      await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, changes: e3ImplementationTddBirth() });
      await e3ReviewTestDesignAfterCoverageBirth(project);
      e4Data(await confirmLayer({ project, layer: "tdd" }), "v036 A actual confirmed retirement design");
      await e4Generate(fixture, e3IMPL_ARTIFACT);

      const deletion = e4Data(await prepareGeneration({ project, version: e3VERSION, owner: retired.id,
        artifactAction: "delete", output: "memory" }), "v036 A real delete delivery");
      if (deletion.mode !== "prepare" || deletion.delivery.output !== "memory") {
        throw new Error("v036 retirement did not prepare its real delete delivery");
      }
      expect(deletion.delivery.record).toMatchObject({ version: { kind: "version", id: e3VERSION },
        tdd: retired.file, target, artifactAction: "delete", beforeArtifactSha256: e3Sha256(original) });
      expect(deletion.delivery.record).not.toHaveProperty("owner");
      expect(deletion.delivery.record).not.toHaveProperty("ownerFile");
      const retiredDocument = before.semantic.migration!.sourceDocuments.find(({ file }) => file === retired.file);
      if (retiredDocument === undefined) throw new Error("Expected the approved old design document");
      expect(deletion.delivery.content).toContain(retiredDocument.content);
      expect(deletion.delivery.content).not.toContain(`<!-- @id:${e3IMPL_ROOT} -->`);
      fs.rmSync(path.join(root.cwd, target));
      const absentWithoutReceipt = await snapshot();
      expect(e4Data(await Generation.readInheritedRetirements({ project, snapshot: absentWithoutReceipt.semantic }),
        "v036 a current migration retirement is not inherited")).toEqual([]);
      const pendingDelete = e4Data(await Generation.verifyGeneration({ project,
        version: { kind: "version", id: e3VERSION }, snapshot: absentWithoutReceipt.semantic, changedFiles: [] }),
        "v036 actual absence does not replace A's current receipt");
      expect(pendingDelete.passed).toBe(false);
      expect(pendingDelete.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "GENERATION_INVALID", file: target }),
      ]));
      expect(await confirmVersion({ project, version: e3VERSION, accepted: true }))
        .toMatchObject({ ok: false, code: "MIGRATION_INCOMPLETE" });
      const completed = e4Data(await completeGeneration({ project, generationToken: deletion.delivery.token,
        changedFiles: [target], artifactAction: "delete" }), "v036 A actual absent receipt");
      if (completed.mode !== "result" || completed.receipt.artifactAction !== "delete") throw new Error("v036 A did not record its actual deletion");
      const receipt = completed.receipt;
      expect(receipt).toMatchObject({ version: { kind: "version", id: e3VERSION }, tdd: retired.file,
        target, artifactAction: "delete", artifactState: "absent", beforeArtifactSha256: e3Sha256(original), active: true });
      const aSnapshot = await snapshot();
      const slice = aSnapshot.semantic.retiring.find((entry) => entry.obligations.some((obligation) =>
        obligation.owner === retired.id && obligation.target === target));
      if (slice === undefined) throw new Error("v036 A lost its real immutable retirement slice");
      expect(slice.artifacts).toEqual(expect.arrayContaining([{ tdd: retired.file, owner: retired.id, target }]));
      expect(slice.documents).toEqual(expect.arrayContaining(before.semantic.migration!.sourceDocuments.filter((entry) => entry.file === retired.file)));
      const aRecords = e4Data(await readGenerationRecords({ project, version: { kind: "version", id: e3VERSION } }), "v036 A original generation records");
      expect(aRecords.receipts.filter((entry) => entry.active && entry.artifactAction === "delete")).toEqual([receipt]);
      const aPlan = await e4Configure(fixture, {}, e3IMPL_ARTIFACT);
      const aRun = await e4Run(fixture, aPlan);
      e4ExpectFullPass(aPlan, aRun);
      const aEvents = e4ReadEvents(fixture);
      const aConfirmed = await e4Confirm(fixture, "v036 A final confirmation");
      e4ExpectFullPass(aPlan, aConfirmed.acceptance, aRun.evidence);
      e4ExpectProcesses(fixture, aEvents, aPlan);
      const { binding: aBinding } = e4Data(await mergeVersion({ project, version: e3VERSION, accepted: true,
        confirmationToken: aConfirmed.confirmationToken }), "v036 A migration merge");
      await expectGenerationGate(project, "NO_ACTIVE_VERSION",
        () => prepareGeneration({ project, version: e3VERSION, tdd: e3IMPL_FILE }));
      await expectGenerationGate(project, "NO_ACTIVE_VERSION", () => registerGenerationReceiptForDelivery({
        project, generationToken: deletion.delivery.token, artifactAction: "delete",
      }));
      const promoted = e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "v036 A promoted baseline");
      expect(promoted.semantic.retiring).toEqual([]);
      expect(promoted.semantic.migration).toBeUndefined();
      expect(e4Data(await readVersionSnapshot({ project, version: V }), "v036 actual predecessor remains legacy").phase).toBe("merged");
      const ledgerDirectory = path.join(root.cwd, path.dirname(aRecords.ledger.index.path));
      const ledgerBytes = treeDigest(ledgerDirectory);
      const evidenceDirectory = path.dirname(ledgerDirectory);
      const evidencePath = path.relative(root.root, evidenceDirectory).split(path.sep).join("/");
      const evidenceDigests = treeDigest(evidenceDirectory);
      const evidenceBytes = new Map([...evidenceDigests.keys()].map((file) =>
        [file, fs.readFileSync(path.join(evidenceDirectory, file))]));
      const assertRemovedLedger = () => {
        expect(fs.existsSync(evidenceDirectory)).toBe(false);
        const tree = git(root.root, ["rev-parse", aBinding.docsCommit + ":" + evidencePath]);
        expect(JSON.parse(fs.readFileSync(evidenceDirectory + ".ref.json", "utf8"))).toEqual({
          schema: "ait-evidence-ref/1", version: e3VERSION, commit: aBinding.docsCommit, tree,
        });
        const entries = gitBuffer(root.root, ["ls-tree", "-r", "-l", "-z", tree]).toString("utf8").split("\0").filter(Boolean)
          .map((row) => {
            const entry = /^(?:100644|100755) blob ([0-9a-f]+) +(\d+)\t([^\0]+)$/u.exec(row);
            if (entry === null) throw new Error("Expected a regular committed evidence file: " + row);
            return { oid: entry[1]!, size: Number(entry[2]), file: path.normalize(entry[3]!) };
          });
        expect(entries.map(({ file }) => file).sort()).toEqual([...evidenceBytes.keys()].sort());
        const blobs = gitBuffer(root.root, ["cat-file", "--batch"], entries.map(({ oid }) => oid).join("\n") + "\n");
        let offset = 0;
        for (const { file, size, oid } of entries) {
          const header = Buffer.from(oid + " blob " + size + "\n");
          const start = offset + header.length;
          const end = start + size;
          expect(blobs.subarray(offset, start), file).toEqual(header);
          expect(blobs[end], file).toBe(0x0a);
          const bytes = blobs.subarray(start, end);
          expect(bytes, file).toEqual(evidenceBytes.get(file));
          expect(e3Sha256(bytes), file).toBe(evidenceDigests.get(file));
          offset = end + 1;
        }
        expect(offset).toBe(blobs.length);
      };
      const receiptFile = path.join(ledgerDirectory, "records", e3Sha256(receipt.id) + ".json");
      const receiptBytes = fs.readFileSync(receiptFile);
      const historicalFiles = metaHistoryDigests(root.meta);
      const aHistory = treeDigest(path.join(root.root, "versions", e3VERSION));
      const historyRead = await observeGeneration(project, () => readGenerationRecords({
        project, version: { kind: "version", id: e3VERSION }, mode: "historical",
      }));
      expect(e4Data(historyRead.result, "v036 merged ledger without an active version").receipts).toContainEqual(receipt);
      expect(readSpecFiles(historyRead.reads)).toEqual([]);
      expect(historyRead.deliveryIds).toBe(0);
      expectSameDigest(ledgerBytes, treeDigest(ledgerDirectory));

      const assertHistoricalDeletion = async (version: string) => {
        const current = e4Data(await readMutationSnapshot({ project, version: { kind: "version", id: version } }), "v036 " + version + " actual inherited source");
        expect(current.semantic.migration).toBeUndefined();
        expect(current.semantic.retiring).toEqual([]);
        expect(fs.existsSync(path.join(root.cwd, target))).toBe(false);
        const inherited = e4Data(await Generation.readInheritedRetirements({ project, snapshot: current.semantic }), "v036 " + version + " exact original completion");
        expect(inherited).toEqual([]);
        const records = e4Data(await readGenerationRecords({ project, version: { kind: "version", id: version } }), "v036 " + version + " current ledger stays current");
        expect(records.check.passed, JSON.stringify(records.check.issues)).toBe(true);
        expect(records.deliveries.filter((entry) => entry.artifactAction === "delete")).toEqual([]);
        expect(records.receipts.filter((entry) => entry.artifactAction === "delete")).toEqual([]);
        expect(records.ledger.records.some((entry) => entry.id === receipt.id || entry.id === deletion.delivery.record.id)).toBe(false);
        expect(records.reuses.filter((entry) => entry.active).map((entry) => entry.target).sort())
          .toEqual([e3IMPL_ARTIFACT, e4TEST_ARTIFACT].sort());
        const status = await Api.executeOperation(root.cwd, "generation.status", { version }) as import("../src/api/types.js").GenerationStatus;
        expect(status.retirements).toEqual([]);
        const selected = await Api.executeOperation(root.cwd, "generation.status", { version: e3VERSION, tddRootId: retired.id }) as import("../src/api/types.js").GenerationStatus;
        expect(selected.items).toEqual([]);
        expect(selected.retirements).toEqual([expect.objectContaining({ tdd_root: retired.id, target_file: target,
          status: "deleted", before_artifact_sha256: e3Sha256(original), findings: [] })]);
        expect(await Api.executeOperation(root.cwd, "generation.verifyReceipts", { version })).toMatchObject({ passed: true, findings: [] });
        expect(e4Data(await Generation.verifyGeneration({ project, version: { kind: "version", id: version },
          snapshot: current.semantic, changedFiles: [] }), "v036 " + version + " current verification joins historical completion").passed).toBe(true);
        const history = e4Data(await readGenerationRecords({ project, version: { kind: "version", id: e3VERSION }, mode: "historical" }), "v036 original A ledger is still readable");
        expect(history.ledger).toEqual(aRecords.ledger);
        expect(history.receipts.find((entry) => entry.id === receipt.id)).toEqual(receipt);
        if (version === "v1.1") expectSameDigest(evidenceDigests, treeDigest(evidenceDirectory));
        else assertRemovedLedger();
        expectSameDigest(aHistory, treeDigest(path.join(root.root, "versions", e3VERSION)));
        for (const [file, hash] of historicalFiles) expect(metaHistoryDigests(root.meta).get(file)).toBe(hash);
        for (const [file, bytes] of optional) expect(fs.readFileSync(path.join(root.cwd, file))).toEqual(bytes);
        return current;
      };

      let previous = aSnapshot;
      for (const [version, basedOn] of [["v1.1", e3VERSION], ["v1.2", "v1.1"]] as const) {
        expect(e4Data(await openVersion({ project, version }), "v036 real successor open"))
          .toMatchObject({ phase: "empty", basedOn });
        await e4ExpectFreshBaselineRound(project, version, previous);
        await expectGenerationGate(project, "PHASE_NOT_OPEN",
          () => prepareGeneration({ project, version: e3VERSION, tdd: e3IMPL_FILE }));
        for (const layer of ["prd", "fsd", "tdd"] as const) await e4ReviewUnchangedLayer(fixture, version, layer);
        const current = await assertHistoricalDeletion(version);

        if (version === "v1.1") {
          // Completed retirements create no successor obligation. Artifact reuse in B
          // still verifies its source against A's indexed generation ledger.
          const sourceReceipt = path.relative(project.cwd, receiptFile).split(path.sep).join("/");
          for (const damage of ["missing", "corrupt"] as const) {
            try {
              if (damage === "missing") fs.rmSync(receiptFile);
              else fs.writeFileSync(receiptFile, Buffer.concat([receiptBytes, Buffer.from("\ninvalid historical receipt\n")]));
              const damaged = treeDigest(root.root, [".git"]);
              const expected = { code: "SOURCE_INVALID", details: { effect: "none", issues: expect.arrayContaining([
                expect.objectContaining({ code: "SOURCE_INVALID", file: sourceReceipt }),
              ]) } };
              expect(fs.existsSync(path.join(root.cwd, target))).toBe(false);
              expect(e4Data(await Generation.readInheritedRetirements({ project, snapshot: current.semantic }),
                "current baseline does not inherit completed historical obligations")).toEqual([]);
              await expect(Api.executeOperation(root.cwd, "generation.status", { version: e3VERSION, tddRootId: retired.id }))
                .rejects.toMatchObject(expected);
              await expect(Api.executeOperation(root.cwd, "generation.verifyReceipts", { version }))
                .rejects.toMatchObject(expected);
              expect(e4Data(await readFinalConfirmation({ project, version }), "v036 damaged history cannot create a final confirmation")).toBeNull();
              expectSameDigest(damaged, treeDigest(root.root, [".git"]));
            } finally {
              fs.writeFileSync(receiptFile, receiptBytes);
            }
            expectSameDigest(ledgerBytes, treeDigest(ledgerDirectory));
            await assertHistoricalDeletion(version);
          }
        }

        const plan = await e4Configure(fixture, {}, e3IMPL_ARTIFACT, version);
        const prior = await e4Run(fixture, plan);
        e4ExpectFullPass(plan, prior);
        const events = e4ReadEvents(fixture);
        const confirmed = await e4Confirm(fixture, "v036 successor final confirmation", version);
        e4ExpectFullPass(plan, confirmed.acceptance, prior.evidence);
        e4ExpectProcesses(fixture, events, plan);
        expect(await assertHistoricalDeletion(version)).toEqual(current);
        e4Data(await mergeVersion({ project, version, accepted: true,
          confirmationToken: confirmed.confirmationToken }), "v036 successor merge without another deletion");
        expect(fs.existsSync(evidenceDirectory)).toBe(false);
        previous = current;
      }

      // A normal edit may not remove the last legal owner or manufacture a retirement.
      const version = "v1.3";
      expect(e4Data(await openVersion({ project, version }), "v036 next ordinary version").basedOn).toBe("v1.2");
      await e4ReviewUnchangedLayer(fixture, version, "prd");
      const readCurrent = async () => e4Data(await readMutationSnapshot({ project,
        version: { kind: "version", id: version } }), "v036 ordinary design");
      const current = await readCurrent();
      const document = current.semantic.documents.find((entry) => entry.file === e3FSD_FILE)!;
      const design = current.semantic.chunks.find((entry) => entry.id === e3FSD_RESP)!;
      const range = document.chunks.find((entry) => entry.id === design.id)!;
      const mapping = e3EmptyGraph();
      mapping.remove = current.semantic.edges.filter((edge) => edge.rel === "details" && edge.src === e3FSD_RESP && edge.dst === e3IMPL_ROOT);
      expect(mapping.remove).toEqual([{ src: e3FSD_RESP, dst: e3IMPL_ROOT, rel: "details" }]);
      const scope = { kind: "fsd" as const, file: e3FSD_FILE, parent: e3PRD_ROOT };
      const discussion = e4Data(await reviewLayer({ project, layer: "fsd", request: e3REQUEST, scope }), "v036 current FSD discussion");
      const beforeRejected = e4RepositoryState(root);
      const refused = e4Failure(await applyLayerDecision({ project, layer: "fsd", request: e3REQUEST,
        contextToken: discussion.contextToken, changes: { decisions: [{ id: design.id, action: "modify",
          before: { file: document.file, documentSha256: document.sha256, range }, content: design.content + "\nUpdated normal contract.\n",
          reason: "Candidate legal content must remain unchanged when the accompanying graph edit is rejected" }], graph: mapping } }));
      expect(["MUTATION_CONFLICT", "SPEC_INVALID"]).toContain(refused.code);
      expect(refused.details?.effect).toBe("none");
      e4ExpectRepositoryState(root, beforeRejected);
      const after = await readCurrent();
      expect(after).toEqual(current);
      expect(after.semantic.retiring).toEqual([]);
      expect(after.semantic.continuation).toBeUndefined();
      const currentRecords = e4Data(await readGenerationRecords({ project, version: { kind: "version", id: version } }), "v036 no new ordinary delete receipt");
      expect(currentRecords.receipts.some((entry) => entry.artifactAction === "delete")).toBe(false);
      assertRemovedLedger();
      for (const [file, hash] of legacyFiles) expect(metaHistoryDigests(root.meta).get(file)).toBe(hash);
    });
  });
});

describe("unit_generation_coordinator | unit_version_manager | module_versioning_versioning_tests | v037_reviewed_artifact_reuse", () => {
  it("binds reviewed unchanged artifacts to the changed current requirement without copying historical TEST results", { timeout: 600_000 }, async () => {
    await withGenerationWorkspace(async (base) => {
      const Generation = await import("../src/orchestration/generation-receipts.js");
      const fixture = await e4OpenFixture(base);
      const { project, root } = fixture;
      const second = "v1.1";
      const version = { kind: "version" as const, id: second };
      const targets = [e4IMPL_ARTIFACT, e4TEST_ARTIFACT].sort();
      const snapshot = async (id = second) => e4Data(await readMutationSnapshot({
        project, version: { kind: "version", id },
      }), "v037 actual " + id + " snapshot");
      const currentFacts = async (id = second) => {
        const capture = e4Data(await readLayerWorkingState({ project, version: id }), "v037 accepted " + id + " facts");
        if (capture === null) throw new Error("v037 requires the real current layer source records");
        return capture;
      };
      const reviewCurrent = async (layer: Protocol.Layer, scope: Parameters<typeof reviewLayer>[0]["scope"],
        note?: string) => {
        const current = await snapshot();
        const document = current.semantic.documents.find((entry) => entry.file === scope.file);
        if (document === undefined) throw new Error("v037 lost the actual discussion document " + scope.file);
        const discussion = e4Data(await reviewLayer({ project, layer, scope, request: e3REQUEST }),
          "v037 full current " + layer + " discussion");
        const inputs = discussion.input.items.filter((item) => item.view === "current");
        for (const range of document.chunks) {
          const chunk = current.semantic.chunks.find((entry) => entry.id === range.id);
          if (chunk === undefined) throw new Error("v037 lost an actual full-file chunk " + range.id);
          expect(inputs.flatMap((item) => [item.source, ...item.coveredChunks]))
            .toEqual(expect.arrayContaining([chunk.source]));
          expect(inputs.some((item) => item.content.includes(chunk.content)), "v037 complete current " + chunk.id).toBe(true);
        }
        if (layer !== "prd") {
          const requirement = current.semantic.chunks.find((entry) => entry.id === e3PRD_REQ)!;
          expect(inputs.flatMap((item) => [item.source, ...item.coveredChunks]))
            .toEqual(expect.arrayContaining([requirement.source]));
          expect(inputs.some((item) => item.content.includes(requirement.content))).toBe(true);
        }
        const changes: Specs.ChangeSet = { graph: e3EmptyGraph(), decisions: [] };
        if (note !== undefined && (layer === "prd" || layer === "fsd")) {
          const id = layer === "prd" ? e3PRD_REQ : e3FSD_RESP;
          const range = document.chunks.find((entry) => entry.id === id)!;
          const chunk = current.semantic.chunks.find((entry) => entry.id === id)!;
          if (layer === "fsd") expect(discussion.input.targetStates).toEqual(expect.arrayContaining([
            expect.objectContaining({ id, file: scope.file, state: "ready" }),
          ]));
          const content = layer === "prd" ? chunk.content + "\n" + note + "\n"
            : chunk.content.replace("### 对外接口", `${note}\n\n### 对外接口`);
          changes.decisions.push({ id, action: "modify",
            before: { file: document.file, documentSha256: document.sha256, range }, content,
            reason: note });
        }
        e4Data(await applyLayerDecision({ project, layer, request: e3REQUEST,
          contextToken: discussion.contextToken, changes }), "v037 actual " + layer + " decision");
        return changes;
      };
      const plannedReuses = async (label: string) => {
        const current = await snapshot();
        const before = treeDigest(root.root, [".git"]);
        const plan = e4Data(await Generation.planArtifactReuses({ snapshot: current.semantic,
          mutationId: e3MutationId("v037-reuse-read"), recordedAt: new Date().toISOString() }), label);
        expectSameDigest(before, treeDigest(root.root, [".git"]));
        return plan;
      };

      await e4Design(fixture);
      const originalDelivery = await e4Generate(fixture);
      const aWrites = e4Data(await readGenerationRecords({ project,
        version: { kind: "version", id: e3VERSION } }), "v037 A actual original writes");
      expect(aWrites.receipts.filter((entry) => entry.active && entry.artifactAction === "write")).toHaveLength(2);
      const originalFacts = await currentFacts(e3VERSION);
      const artifacts = targets.map((target) => ({ target, bytes: fs.readFileSync(path.join(project.cwd, target)),
        mode: fs.statSync(path.join(project.cwd, target)).mode & 0o7777 }));
      const aDesign = await snapshot(e3VERSION);
      e4Data(await reopenLayer({ project, layer: "tdd" }), "v037 A one real TDD reopen");
      await expectGenerationGate(project, "TDD_NOT_CONFIRMED",
        () => prepareGeneration({ project, version: e3VERSION, owner: e3IMPL_ROOT }));
      await expectGenerationGate(project, "TDD_NOT_CONFIRMED",
        () => registerGenerationReceiptForDelivery({ project, generationToken: originalDelivery.token }));
      const reopenedFacts = await currentFacts(e3VERSION);
      expect(reopenedFacts.state.acceptedFiles).toEqual(originalFacts.state.acceptedFiles);
      expect(reopenedFacts.state.epochs.tdd).toBe(originalFacts.state.epochs.tdd + 1);
      expect((await snapshot(e3VERSION)).semantic).toEqual(aDesign.semantic);
      // Reconfirm the retained real decisions without replaying either TDD apply.
      e4Data(await confirmLayer({ project, layer: "tdd" }), "v037 A current-round reuse confirmation");
      expect((await currentFacts(e3VERSION)).state.acceptedFiles).toEqual(originalFacts.state.acceptedFiles);
      const aRecords = e4Data(await readGenerationRecords({ project,
        version: { kind: "version", id: e3VERSION } }), "v037 A reopened original results");
      expect(aRecords.check.passed, JSON.stringify(aRecords.check.issues)).toBe(true);
      expect(aRecords.reuses.filter((entry) => entry.active).map((entry) => entry.target).sort()).toEqual(targets);
      for (const reuse of aRecords.reuses.filter((entry) => entry.active)) {
        const receipt = aWrites.receipts.find((entry) => entry.target === reuse.target && entry.artifactAction === "write")!;
        const original = aWrites.ledger.records.find((entry) => entry.id === receipt.id)!;
        expect(reuse.source).toEqual({ version: e3VERSION, tdd: receipt.tdd, target: receipt.target,
          designFingerprint: original.manifest.fingerprint, artifactFingerprint: reuse.artifactSha256 });
        expect(aRecords.receipts.find((entry) => entry.id === receipt.id)).toEqual({ ...receipt, active: false });
      }
      const aPlan = await e4Configure(fixture);
      const aOutcome = await e4Run(fixture, aPlan);
      expect(aOutcome.passed, JSON.stringify(aOutcome.issues)).toBe(true);
      expect(aOutcome.evidence).toHaveLength(3);
      e4ExpectFullPass(aPlan, aOutcome);
      const aEvents = e4ReadEvents(fixture);
      const aConfirmation = await e4Confirm(fixture, "v037 real A confirmation");
      e4ExpectFullPass(aPlan, aConfirmation.acceptance, aOutcome.evidence);
      e4ExpectProcesses(fixture, aEvents, aPlan);
      const atAMerge = e4ReadEvents(fixture);
      e4Data(await mergeVersion({ project, version: e3VERSION, accepted: true,
        confirmationToken: aConfirmation.confirmationToken }), "v037 actual A merge");
      expect(e4ReadEvents(fixture)).toEqual(atAMerge);
      const aMetadata = fs.readFileSync(metaPathOf(root, e3VERSION));
      const aHistory = fs.readFileSync(path.join(project.metaRoot, "spec-history", e3VERSION + ".json"));
      const aDocuments = treeDigest(path.join(root.root, "versions", e3VERSION));
      const aLedger = treeDigest(path.join(project.metaRoot, "evidence", e3VERSION));
      const aRequirement = aDesign.semantic.chunks.find((entry) => entry.id === e3PRD_REQ)!;
      const assertHistory = async () => {
        expect(fs.readFileSync(metaPathOf(root, e3VERSION))).toEqual(aMetadata);
        expect(fs.readFileSync(path.join(project.metaRoot, "spec-history", e3VERSION + ".json"))).toEqual(aHistory);
        expectSameDigest(aDocuments, treeDigest(path.join(root.root, "versions", e3VERSION)));
        expectSameDigest(aLedger, treeDigest(path.join(project.metaRoot, "evidence", e3VERSION)));
        const historical = e4Data(await readGenerationRecords({ project,
          version: { kind: "version", id: e3VERSION }, mode: "historical" }), "v037 original A evidence remains readable");
        expect(historical.ledger).toEqual(aRecords.ledger);
        expect(historical.receipts).toEqual(aRecords.receipts);
        expect(historical.reuses).toEqual(aRecords.reuses);
        const tests = e4Data(await E4Acceptance.readAcceptanceView({ project, version: e3VERSION, mode: "historical" }), "v037 original A TEST history");
        expect(tests.evidence).toEqual(aConfirmation.acceptance.evidence);
      };
      const assertArtifacts = () => {
        for (const fact of artifacts) {
          expect(fs.readFileSync(path.join(project.cwd, fact.target))).toEqual(fact.bytes);
          expect(fs.statSync(path.join(project.cwd, fact.target)).mode & 0o7777).toBe(fact.mode);
        }
      };

      expect(e4Data(await openVersion({ project, version: second }), "v037 actual B open").basedOn).toBe(e3VERSION);
      await reviewCurrent("prd", { kind: "prd", file: e3PRD_FILE },
        "2. WHEN 已有设计仍满足本轮明确保留的生成需求 THEN 系统 SHALL 维持原有实现行为并重新核验本轮来源。");
      e4Data(await confirmLayer({ project, layer: "prd" }), "v037 B changed existing PRD confirm");
      const changedPrd = await snapshot();
      expect(changedPrd.semantic.chunks.filter((entry) => entry.layer === "prd").map((entry) => entry.id))
        .toEqual(aDesign.semantic.chunks.filter((entry) => entry.layer === "prd").map((entry) => entry.id));
      const requirement = changedPrd.semantic.chunks.find((entry) => entry.id === e3PRD_REQ)!;
      expect(requirement.source.sha256).not.toBe(aRequirement.source.sha256);
      expect((await plannedReuses("v037 no accepted B downstream decision")).records).toEqual([]);
      await reviewCurrent("fsd", { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT });
      await e4SiblingConfirmFsd(fixture, second);
      const beforeRetains = await snapshot();
      const historyPath = path.join(project.metaRoot, "spec-history", second + ".json");
      const historyBeforeRetains = fs.readFileSync(historyPath);
      const assertRetainedTdd = async (file: Protocol.SpecFile, owner: Protocol.ChunkId, parent: Protocol.ChunkId,
        observed: Specs.MutationSnapshot, facts: Awaited<ReturnType<typeof currentFacts>>) => {
        expect(observed.history).toEqual(beforeRetains.history);
        expect(fs.readFileSync(historyPath)).toEqual(historyBeforeRetains);
        const fact = facts.state.acceptedFiles.find((entry) => entry.file === file && entry.layer === "tdd");
        if (fact === undefined) throw new Error("v037 missing accepted TDD source " + file);
        expect(fact).toMatchObject({ batchId: null, retainedEpoch: facts.state.epochs.tdd,
          source: { selection: { file, files: expect.arrayContaining([file, e3PRD_FILE]) } } });
        expect(e2Sha256(fs.readFileSync(path.join(project.cwd, fact.source.path)))).toBe(fact.source.sha256);
        const source = e4Data(await readLayerSource({ project, version: second, source: fact.source }, observed, "current"),
          "v037 actual accepted TDD and current PRD source for " + file);
        expect(source.version).toEqual(version);
        expect(source.revision).toBe(fact.source.revision);
        expect(source.chunks.find((entry) => entry.id === e3PRD_REQ)).toEqual(requirement);
        expect(source.edges).toContainEqual({ src: parent, dst: owner, rel: "details" });
        const document = observed.semantic.documents.find((entry) => entry.file === file);
        const original = aDesign.semantic.documents.find((entry) => entry.file === file);
        if (document === undefined || original === undefined) throw new Error("v037 missing inherited TDD document " + file);
        expect(source.documents.find((entry) => entry.file === file)).toEqual(document);
        expect(document.content).toBe(original.content);
        expect(e2Sha256(document.content)).toBe(original.sha256);
        expect(document.sha256).toBe(original.sha256);
      };
      await reviewCurrent("tdd", { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST });
      const partialFacts = await currentFacts();
      await assertRetainedTdd(e3TEST_FILE, e3TEST_ROOT, e3FSD_TEST, await snapshot(), partialFacts);
      expect(partialFacts.state.acceptedFiles.some((entry) => entry.file === e3IMPL_FILE)).toBe(false);
      // The other file's completed review cannot replace this file's missing current decision.
      const incomplete = await plannedReuses("v037 missing current implementation review");
      expect(incomplete.records.some((entry) => entry.target === e4IMPL_ARTIFACT)).toBe(false);
      expect(incomplete.targets).toEqual(expect.arrayContaining([expect.objectContaining({
        tdd: e3IMPL_FILE, target: e4IMPL_ARTIFACT, owner: e3IMPL_ROOT, state: "blocked",
        issue: expect.objectContaining({ file: e3IMPL_FILE, chunk: e3IMPL_ROOT, message: expect.stringContaining(e4IMPL_ARTIFACT) }),
      })]));
      const beforeRejected = managedSnapshot(root);
      const rejected = e4Failure(await confirmLayer({ project, layer: "tdd" }));
      expect(["SPEC_INVALID", "IMPACT_UNRESOLVED"]).toContain(rejected.code);
      expect(rejected.details?.effect).toBe("none");
      expect(rejected.details?.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ file: e3IMPL_FILE, chunk: e3IMPL_ROOT, severity: "block" }),
      ]));
      expect(e4Data(await readVersionSnapshot({ project, version: second }), "v037 partial review keeps TDD open"))
        .toMatchObject({ phase: "tdd-creating", confirmationToken: null });
      await expectGenerationGate(project, "TDD_NOT_CONFIRMED",
        () => prepareGeneration({ project, version: second, tdd: e3IMPL_FILE }));
      expectManagedUnchanged(root, beforeRejected);
      await reviewCurrent("tdd", { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP });
      const kept = await snapshot();
      const accepted = await currentFacts();
      await assertRetainedTdd(e3IMPL_FILE, e3IMPL_ROOT, e3FSD_RESP, kept, accepted);
      expect(accepted.state.acceptedFiles.filter((entry) => entry.file === e3TEST_FILE))
        .toEqual(partialFacts.state.acceptedFiles.filter((entry) => entry.file === e3TEST_FILE));
      const implementationFile = path.join(project.cwd, e4IMPL_ARTIFACT);
      const implementationBytes = fs.readFileSync(implementationFile);
      try {
        fs.writeFileSync(implementationFile, e4Implementation.replace("exports.value = 42", "exports.value = 41"));
        expect((await plannedReuses("v037 actual changed target cannot reuse")).records
          .some((entry) => entry.target === e4IMPL_ARTIFACT)).toBe(false);
        expect(e4Data(await readGenerationRecords({ project, version }), "v037 no invented current receipt").receipts).toEqual([]);
      } finally {
        fs.writeFileSync(implementationFile, implementationBytes);
      }
      assertArtifacts();
      expect((await plannedReuses("v037 complete B keeps with exact original bytes")).records
        .map((entry) => entry.target).sort()).toEqual(targets);
      expect(e4Data(await confirmLayer({ project, layer: "tdd" }), "v037 real B reviewed reuse confirm").phase).toBe("tdd-confirm");
      const bSnapshot = await snapshot();
      expect(bSnapshot.semantic).toEqual(kept.semantic);
      expect(bSnapshot.history).toEqual(kept.history);
      expect(fs.readFileSync(historyPath)).toEqual(historyBeforeRetains);
      expect(bSnapshot.semantic.artifacts).toEqual(aDesign.semantic.artifacts);
      const bRecords = e4Data(await readGenerationRecords({ project, version }), "v037 B current-source reuse");
      expect(bRecords.check.passed, JSON.stringify(bRecords.check.issues)).toBe(true);
      expect(bRecords.receipts).toEqual([]);
      expect(bRecords.deliveries).toEqual([]);
      expect(bRecords.reuses.filter((entry) => entry.active).map((entry) => entry.target).sort()).toEqual(targets);
      for (const reuse of bRecords.reuses) {
        const original = aRecords.reuses.find((entry) => entry.active && entry.target === reuse.target)!;
        const evidence = bRecords.ledger.records.find((entry) => entry.id === reuse.id)!;
        expect(reuse).toMatchObject({ version: second, active: true, tdd: original.tdd, target: original.target,
          artifactSha256: original.artifactSha256, beforeSha256: original.artifactSha256,
          source: { version: e3VERSION, tdd: original.tdd, target: original.target,
            designFingerprint: original.designFingerprint, artifactFingerprint: original.artifactSha256 } });
        expect(reuse.id).not.toBe(original.id);
        expect(reuse.designFingerprint).toBe(evidence.manifest.fingerprint);
        expect(reuse.designFingerprint).not.toBe(original.designFingerprint);
        expect(evidence.manifest.sources).toEqual(expect.arrayContaining([expect.objectContaining({
          kind: "chunk", id: e3PRD_REQ, view: "current", version, sha256: requirement.source.sha256,
        })]));
      }
      expect(e4Data(await Generation.verifyGeneration({ project, version,
        snapshot: bSnapshot.semantic, changedFiles: [] }), "v037 real generation verification").passed).toBe(true);
      assertArtifacts();
      await assertHistory();
      const bUnrun = e4Data(await E4Acceptance.readAcceptanceRecords({ project, version: second }), "v037 B has no copied TEST result");
      expect(bUnrun.evidence).toEqual([]);
      expect(bUnrun.check.passed).toBe(false);
      expect(e4ReadEvents(fixture)).toEqual(atAMerge);
      const bPlan = await e4Configure(fixture, {}, e4IMPL_ARTIFACT, second);
      expect(bPlan.reusableEvidenceIds).toEqual([]);
      const bOutcome = e4Data(await E4Acceptance.executeAcceptance({ project, plan: bPlan, purpose: "version.confirm" }),
        "v037 B actual required TEST processes");
      expect(bOutcome).toMatchObject({ ran: true, passed: true, exitCode: 0 });
      expect(bOutcome.evidence).toHaveLength(aOutcome.evidence.length);
      // The changed requirement reaches the engine and its implementation;
      // test-file quality still covers only the unchanged test artifact itself.
      expect(bSnapshot.semantic.edges).toEqual(expect.arrayContaining([
        { src: e3PRD_REQ, dst: e3FSD_RESP, rel: "derives" },
        { src: e3FSD_RESP, dst: e3IMPL_ROOT, rel: "details" },
      ]));
      const implementationCoverage = bSnapshot.semantic.testCoverage.find((entry) => entry.test === e3IMPL_TEST)!;
      const moduleCoverage = bSnapshot.semantic.testCoverage.find((entry) => entry.test === e3FSD_TEST)!;
      const qualityCoverage = bSnapshot.semantic.testCoverage.find((entry) => entry.test === e3TEST_TEST)!;
      expect(implementationCoverage.subjects).toEqual([e3IMPL_ROOT]);
      expect(moduleCoverage.subjects).toEqual([e3FSD_RESP]);
      expect(moduleCoverage.unitTargets).toEqual([e3IMPL_TEST]);
      expect(qualityCoverage.subjects).toEqual([e3TEST_ROOT]);
      const rerunIds = [...implementationCoverage.requiredRuns, ...moduleCoverage.requiredRuns].map((entry) => entry.id);
      const retainedIds = qualityCoverage.requiredRuns.map((entry) => entry.id);
      expect(rerunIds).toEqual(["unit_generation_impl", "module_generation"]);
      expect(retainedIds).toEqual(["quality_generation_test"]);
      expect(bOutcome.evidence.map((entry) => entry.runId).sort()).toEqual([...rerunIds, ...retainedIds].sort());
      e4ExpectFullPass(bPlan, bOutcome, [...aOutcome.evidence, ...aConfirmation.acceptance.evidence]);
      e4ExpectProcesses(fixture, atAMerge, bPlan);
      for (const result of bOutcome.evidence.filter((entry) => rerunIds.includes(entry.runId))) {
        const original = aConfirmation.acceptance.evidence.find((entry) => entry.runId === result.runId)!;
        expect(result.sourceFingerprint).not.toBe(original.sourceFingerprint);
      }

      const acceptedBeforeChange = (await currentFacts()).state.acceptedFiles.filter((entry) => entry.layer === "tdd");
      e4Data(await reopenLayer({ project, layer: "prd" }), "v037 lawful upstream rework after accepted reviews");
      await reviewCurrent("prd", { kind: "prd", file: e3PRD_FILE },
        "3. WHEN 本轮需求来源再次变化 THEN 系统 SHALL 重新讨论受影响的详细设计，不能沿用前次保留决定。");
      e4Data(await confirmLayer({ project, layer: "prd" }), "v037 changed-again PRD confirmation");
      const parentClarification = "The engine must handle operands with opposite signs through the same public sum operation.";
      await reviewCurrent("fsd", { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT }, parentClarification);
      await e4SiblingConfirmFsd(fixture, second);
      const staleSource = await snapshot();
      expect(staleSource.semantic.chunks.find((entry) => entry.id === e3PRD_REQ)?.source.sha256)
        .not.toBe(requirement.source.sha256);
      const current = (await currentFacts()).state;
      expect(current.acceptedFiles.filter((entry) => entry.layer === "tdd")).toEqual(acceptedBeforeChange);
      expect(acceptedBeforeChange).toHaveLength(2);
      for (const entry of acceptedBeforeChange) {
        expect(entry.batchId).toBeNull();
        expect(entry.retainedEpoch).toBeLessThan(current.epochs.tdd);
      }
      const stalePlan = await plannedReuses("v037 old accepted review cannot authorize a changed current source");
      expect(stalePlan.records).toEqual([]);
      const outcomes = stalePlan.targets?.map(({ tdd, target, state }) => ({ tdd, target, state }));
      expect(outcomes).toHaveLength(2);
      expect(outcomes).toEqual(expect.arrayContaining([
        { tdd: e3IMPL_FILE, target: e4IMPL_ARTIFACT, state: "blocked" },
        { tdd: e3TEST_FILE, target: e4TEST_ARTIFACT, state: "blocked" },
      ]));
      const staleRecords = e4Data(await readGenerationRecords({ project, version }), "v037 old B reuse is historical after upstream rework");
      expect(staleRecords.reuses.filter((entry) => entry.active)).toEqual([]);
      for (const reuse of bRecords.reuses) expect(staleRecords.reuses.find((entry) => entry.id === reuse.id))
        .toEqual({ ...reuse, active: false });
      expect(staleRecords.receipts).toEqual([]);
      const refused = e4Data(await Generation.verifyGeneration({ project, version,
        snapshot: staleSource.semantic, changedFiles: [] }), "v037 changed-again source still needs current delivery or review");
      expect(refused.passed).toBe(false);
      expect(refused.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "GENERATION_INVALID" })]));
      assertArtifacts();
      await assertHistory();
      await expectGenerationGate(project, "TDD_NOT_CONFIRMED",
        () => prepareGeneration({ project, version: second, tdd: e3IMPL_FILE }));

      await reviewCurrent("tdd", { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST });
      const file = staleSource.semantic.documents.find(({ file }) => file === e3IMPL_FILE);
      const rootChunk = staleSource.semantic.chunks.find(({ id }) => id === e3IMPL_ROOT);
      const range = file?.chunks.find(({ id }) => id === e3IMPL_ROOT);
      if (file === undefined || rootChunk === undefined || range === undefined) {
        throw new Error("Expected the inherited implementation design and its indexed root");
      }
      const discussion = e4Data(await reviewLayer({ project, layer: "tdd", scope: e48TddScope, request: e3REQUEST }),
        "v037 discussion of the TDD selected by the confirmed parent change");
      expect(discussion.input.targetStates).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: e3IMPL_ROOT, file: e3IMPL_FILE, state: "ready",
          sources: expect.arrayContaining([expect.objectContaining({ source_id: e3FSD_RESP })]) }),
      ]));
      const priorParent = bSnapshot.semantic.chunks.find(({ id }) => id === e3FSD_RESP);
      const currentParent = staleSource.semantic.chunks.find(({ id }) => id === e3FSD_RESP);
      if (priorParent === undefined || currentParent === undefined) throw new Error("Expected the real old and new parent responsibility");
      expect(currentParent.content).toContain(parentClarification);
      expect(discussion.input.upstreamChanges).toEqual(expect.arrayContaining([
        expect.objectContaining({ source: e3FSD_RESP, confirmationId: expect.any(String),
          before: expect.objectContaining({ content: priorParent.content }), after: expect.objectContaining({ content: currentParent.content }),
          targetChunks: expect.arrayContaining([e3IMPL_ROOT]) }),
      ]));
      const clarification = "Apply normal addition to operands with opposite signs without a separate execution path.";
      const changes: Specs.ChangeSet = { graph: e3EmptyGraph(), decisions: [{ id: e3IMPL_ROOT, action: "modify",
        before: { file: file.file, documentSha256: file.sha256, range }, content: rootChunk.content + "\n" + clarification + "\n",
        reason: clarification }] };
      const applied = e4Data(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST,
        contextToken: discussion.contextToken, changes }), "v037 apply the selected TDD decision");
      expect(applied.changed).toEqual([e3IMPL_ROOT]);
      const updated = await snapshot();
      const implementationBatch = updated.history?.batches.at(-1);
      const updatedRoot = updated.semantic.chunks.find(({ id }) => id === e3IMPL_ROOT);
      if (implementationBatch === undefined || updatedRoot === undefined) {
        throw new Error("Expected the ordinary TDD change batch and its accepted root");
      }

      const unitReview = e4Data(await reviewLayer({ project, layer: "tdd", scope: e48TddScope, request: e3REQUEST }),
        "v037 review the unchanged same-file TEST against its confirmed parent");
      expect(unitReview.input.targetStates).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: e3IMPL_TEST, file: e3IMPL_FILE, state: "ready",
          sources: expect.arrayContaining([expect.objectContaining({ source_id: e3FSD_RESP })]) }),
      ]));
      const unchangedDesign: Specs.ChangeSet = { graph: e3EmptyGraph(), decisions: [] };
      const unitReviewResult = e4Data(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST,
        contextToken: unitReview.contextToken, changes: unchangedDesign }), "v037 accept the unchanged same-file TEST");
      expect(unitReviewResult.changed).toEqual([]);

      const moduleReview = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST,
        scope: { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST } }),
        "v037 review the unchanged historical test design against the actual implementation change");
      expect(moduleReview.input.upstreamChanges).toEqual(expect.arrayContaining([
        expect.objectContaining({ source: e3IMPL_ROOT, batchId: implementationBatch.id, confirmationId: null,
          before: expect.objectContaining({ content: rootChunk.content }),
          after: expect.objectContaining({ content: updatedRoot.content }), targetChunks: [e3TEST_ROOT] }),
      ]));
      const moduleReviewResult = e4Data(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST,
        contextToken: moduleReview.contextToken, changes: unchangedDesign }), "v037 accept the unchanged historical test design");
      expect(moduleReviewResult.changed).toEqual([]);

      expect(e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm one changed TDD block").phase).toBe("tdd-confirm");
      const finalDesign = await snapshot();
      expect(finalDesign.history).toEqual(updated.history);
      expect(e2ReadMeta(project, e3VERSION).storage_format).toBe("delta/1");
      const { graphPath, indexPath } = aDesign.storage.layout.view;
      const ledgerPath = bRecords.ledger.index.path;
      const ledgerDirectory = path.posix.dirname(ledgerPath);
      const recordPath = (id: string) => path.posix.join(ledgerDirectory, "records", e3Sha256(id) + ".json");
      const preparationOrder = [graphPath, indexPath, ledgerPath];
      const selected = await observeGeneration(project,
        () => prepareGeneration({ project, version: second, tdd: e3IMPL_FILE }), preparationOrder);
      expect(selected.planningReads).toEqual(preparationOrder);
      expect(selected.decodedSources).toEqual(preparationOrder);
      const implementation = e4Data(selected.result, "generate the current TDD with its unchanged sibling");
      if (implementation.mode !== "prepare" || implementation.delivery.output !== "memory") {
        throw new Error("Expected the complete current implementation design");
      }
      const finalFile = finalDesign.semantic.documents.find(({ file }) => file === e3IMPL_FILE);
      const unchangedTest = staleSource.semantic.chunks.find(({ id }) => id === e3IMPL_TEST);
      expect(finalFile).toBeDefined();
      expect(unchangedTest).toBeDefined();
      expect(implementation.delivery.record).toMatchObject({ version, tdd: e3IMPL_FILE, target: e4IMPL_ARTIFACT });
      expect(implementation.delivery.content).toContain(finalFile!.content);
      expect(implementation.delivery.content).toContain(clarification);
      expect(implementation.delivery.content).toContain(unchangedTest!.content);
      expect(readSpecFiles(selected.whole)).toContain(e3IMPL_FILE);
      expect(selected.whole).toContain(e4IMPL_ARTIFACT);
      expect(implementation.delivery.content).toContain(implementationBytes.toString("utf8"));
      expect(implementation.delivery.bytes).toBe(Buffer.byteLength(implementation.delivery.content));
      expect(implementation.delivery.sha256).toBe(e3Sha256(implementation.delivery.content));
      const originalRef = implementation.delivery.record.beforeRestoreRef;
      const originalsDirectory = path.posix.join(path.posix.dirname(originalRef), "originals") + "/";
      const preparationWrites = selected.writeSets.flatMap(({ scope, changes }) => {
        expect(scope.root).toBe(project.cwd);
        return changes.map(({ path: file }) => file);
      });
      const deliveryRecord = recordPath(implementation.delivery.record.id);
      expect(preparationWrites).toEqual(expect.arrayContaining([ledgerPath, deliveryRecord]));
      expect(preparationWrites.filter((file) => file !== ledgerPath && file !== deliveryRecord &&
        file !== originalRef && !file.startsWith(originalsDirectory) && !file.startsWith(ledgerDirectory + "/invalidations/")))
        .toEqual([]);
      expect(fs.readFileSync(implementationFile)).toEqual(implementationBytes);
      expect(finalDesign.semantic.graphSchema).toBeUndefined();

      const inherited = await observeGeneration(project, () => prepareGeneration({ project, owner: e3TEST_ROOT }));
      const testDesign = e4Data(inherited.result, "generate the legal inherited TDD in the real active version");
      if (testDesign.mode !== "prepare" || testDesign.delivery.output !== "memory") {
        throw new Error("Expected the complete inherited test design");
      }
      const originalTest = aDesign.semantic.documents.find(({ file }) => file === e3TEST_FILE);
      expect(originalTest).toBeDefined();
      expect(testDesign.delivery.record).toMatchObject({ version, tdd: e3TEST_FILE, target: e4TEST_ARTIFACT });
      expect(testDesign.delivery.content).toContain(originalTest!.content);
      expect(inherited.whole).toContain(`project-docs/versions/${e3VERSION}/${e3TEST_FILE}`);
      expect(implementation.delivery.token).not.toBe(testDesign.delivery.token);
      expect(implementation.delivery.token).not.toBe(originalDelivery.token);
      expect(await resolveGenerationToken({ project, generationToken: originalDelivery.token }))
        .toMatchObject({ ok: false, code: "STALE_INPUT" });

      const receiptInput = { project, generationToken: implementation.delivery.token };
      const receiptOrder = [ledgerPath, graphPath, indexPath];
      const signed = await observeGeneration(project, () => registerGenerationReceiptForDelivery(receiptInput), receiptOrder);
      const registered = e4Data(signed.result, "sign the current TDD delivery against the real artifact");
      expect(signed.planningReads).toEqual(receiptOrder);
      expect(signed.decodedSources).toEqual(receiptOrder);
      expect(signed.whole).toContain(e4IMPL_ARTIFACT);
      expect(registered).toMatchObject({ artifact: { owner: e3IMPL_ROOT, target: e4IMPL_ARTIFACT },
        contextSha256: implementation.delivery.sha256, repeated: false,
        receipt: { version, tdd: e3IMPL_FILE, target: e4IMPL_ARTIFACT, deliveryId: implementation.delivery.record.id,
          artifactSha256: e3Sha256(implementationBytes), artifactAction: "write", active: true } });
      expect(signed.writeSets).toEqual([expect.objectContaining({ scope: { root: project.cwd } })]);
      expect(signed.writeSets.flatMap(({ changes }) => changes.map(({ path: file, action }) => ({ file, action }))))
        .toEqual(expect.arrayContaining([{ file: ledgerPath, action: "write" },
          { file: recordPath(registered.receipt.id), action: "write" }]));
      expect(signed.writeSets[0]!.changes).toHaveLength(2);
      expect(fs.readFileSync(implementationFile)).toEqual(implementationBytes);

      const beforeRepeat = treeDigest(root.root, [".git"]);
      const repeated = await observeGeneration(project, () => registerGenerationReceiptForDelivery(receiptInput), receiptOrder);
      expect(e4Data(repeated.result, "repeat the signed delivery")).toEqual({ ...registered, repeated: true });
      expect(repeated.planningReads).toEqual(receiptOrder);
      expect(repeated.decodedSources).toEqual(receiptOrder);
      expect(repeated.whole).toContain(e4IMPL_ARTIFACT);
      expect(repeated.writeSets).toEqual([]);
      expectSameDigest(beforeRepeat, treeDigest(root.root, [".git"]));
      expect(fs.readFileSync(implementationFile)).toEqual(implementationBytes);
    });
  });
});

describe("unit_generation_coordinator | direct TEST owner lifecycle", () => {
  it("prepares and records three direct owners independently and rejects unreadable tested bytes", { timeout: 120_000 }, async () => {
    await withGenerationWorkspace(async (base) => {
      const { context: project } = e4Data(await initializeProject({ cwd: base, name: "direct_generation",
        entrypoint: versioningEntrypoint() }), "initialize a direct TEST project");
      const version = { kind: "version", id: e3VERSION } as const;
      await expectGenerationGate(project, "NO_ACTIVE_VERSION",
        () => prepareGeneration({ project, tdd: e3IMPL_FILE, output: "file" }));
      await expectGenerationGate(project, "NO_ACTIVE_VERSION",
        () => prepareGeneration({ project, version: version.id, owner: e3FSD_TEST }));
      await expectGenerationGate(project, "NO_ACTIVE_VERSION",
        () => prepareGeneration({ project, owner: e3IMPL_ROOT, contentMode: "model" }));
      e4Data(await openVersion({ project, version: version.id }), "open the direct TEST version");
      e4Data(await E4Acceptance.configureAcceptance({ project, runner: e48Runner }), "configure the direct TEST runner");
      await expectGenerationGate(project, "PHASE_NOT_OPEN",
        () => prepareGeneration({ project, version: "baseline", tdd: e3IMPL_FILE }));
      await expectGenerationGate(project, "VERSION_NOT_FOUND",
        () => prepareGeneration({ project, version: "v9.9", tdd: e3IMPL_FILE }));
      await e4ReviewApply(project, "prd", e48PrdScope, e3PrdChanges());
      e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the actual PRD");
      await e4ReviewApply(project, "fsd", e48FsdScope, e48FsdBirth());
      const fsd = await e48Snapshot(project, version);
      const review = e4Data(buildInterfaceReviewContext({ snapshot: fsd, existing: [] }), "review the real FSD contracts");
      e4Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(review) }), "confirm FSD");
      await e4ReviewApply(project, "tdd", e48TddScope, e48TddBirth(5));
      await e48CloseFsdCoverage(project, version.id);
      for (const { owner } of e48Owners) {
        await expectGenerationGate(project, "TDD_NOT_CONFIRMED",
          () => prepareGeneration({ project, version: version.id, owner }));
      }
      await expectGenerationGate(project, "TDD_NOT_CONFIRMED",
        () => prepareGeneration({ project, tdd: e3IMPL_FILE }));
      await e4ReviewApply(project, "tdd", e48TddScope, { decisions: [], graph: e3EmptyGraph() });
      expect(e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the actual TDD and its unit TEST").phase).toBe("tdd-confirm");

      const working = e4Data(await readLayerWorkingState({ project, version: version.id }), "confirmed retained TDD source");
      const retained = working?.state.acceptedFiles.find(({ layer, file }) => layer === "tdd" && file === e3IMPL_FILE);
      if (retained === undefined || retained.batchId !== null || retained.source.selection?.graphSchema !== "ait-specgraph/2") {
        throw new Error("Expected a compact retained TDD source from the real empty decision");
      }
      expect(retained.source.selection.files).toEqual(expect.arrayContaining([e3IMPL_FILE, e3FSD_FILE]));
      const acceptedPath = path.join(project.cwd, retained.source.path);
      const acceptedBytes = fs.readFileSync(acceptedPath);
      expect(e3Sha256(acceptedBytes)).toBe(retained.source.sha256);
      const generationPath = path.join(project.metaRoot, "generation");
      const beforeRefusals = treeDigest(generationPath);
      try {
        fs.rmSync(acceptedPath);
        expect(await prepareGeneration({ project, owner: e3IMPL_ROOT })).toMatchObject({ ok: false, code: "SOURCE_MISSING",
          details: { effect: "none", issues: expect.arrayContaining([expect.objectContaining({ file: retained.source.path })]) } });
        fs.writeFileSync(acceptedPath, acceptedBytes);
        fs.appendFileSync(acceptedPath, "\n# Change the bytes without changing the parsed source record.\n");
        expect(await prepareGeneration({ project, version: version.id, owner: e3IMPL_TEST })).toMatchObject({ ok: false, code: "SOURCE_INVALID",
          details: { effect: "none", issues: expect.arrayContaining([expect.objectContaining({ code: "SOURCE_INVALID", file: e3IMPL_FILE })]) } });
      } finally {
        fs.writeFileSync(acceptedPath, acceptedBytes);
      }
      expectSameDigest(beforeRefusals, treeDigest(generationPath));

      // A second active metadata record exercises the reader's ambiguity guard.
      const conflictingVersion = "v1.1";
      const conflictingFile = path.join(project.metaRoot, "versions", `${conflictingVersion}.yaml`);
      saveModel(conflictingFile, { ...e2ReadMeta(project, version.id), version: conflictingVersion });
      try {
        await expectGenerationGate(project, "ACTIVE_VERSION_CONFLICT",
          () => prepareGeneration({ project, tdd: e3IMPL_FILE }));
        await expectGenerationGate(project, "ACTIVE_VERSION_CONFLICT",
          () => prepareGeneration({ project, version: version.id, owner: e3IMPL_TEST }));
      } finally {
        fs.rmSync(conflictingFile);
      }

      const testedFile = path.join(project.cwd, e4IMPL_ARTIFACT);
      fs.mkdirSync(testedFile, { recursive: true });
      const historyBefore = e4Data(await readGenerationRecords({ project, version, mode: "historical" }), "history before blocked deliveries");
      expect(await prepareGeneration({ project, version: version.id, owner: e3IMPL_TEST }))
        .toMatchObject({ ok: false, code: "READ_FAILED" });
      const missingOwner = `${e3IMPL_ROOT}:unknown`;
      const filesBeforeMissingOwner = treeDigest(project.cwd);
      expect(await prepareGeneration({ project, version: version.id, owner: missingOwner })).toMatchObject({
        ok: false,
        code: "SOURCE_MISSING",
        details: {
          effect: "none",
          issues: expect.arrayContaining([expect.objectContaining({ code: "SOURCE_MISSING", chunk: missingOwner })]),
        },
      });
      expectSameDigest(filesBeforeMissingOwner, treeDigest(project.cwd));
      expect(e4Data(await readGenerationRecords({ project, version, mode: "historical" }), "history after blocked deliveries")).toEqual(historyBefore);
      fs.rmdirSync(testedFile);

      await expectGenerationGate(project, "USAGE_ERROR", () => prepareGeneration({
        project, version: version.id, owner: e3IMPL_ROOT, contentMode: "unknown" as never,
      }));
      const { files, records } = await e48WriteArtifacts(project, version.id, async (delivery) => {
        const state = e4Data(await readVersionSnapshot({ project, version: version.id }), "current confirmed version");
        const mutation = e4Data(await readMutationSnapshot({ project, version }), "current module TEST design");
        const working = e4Data(await readLayerWorkingState({ project, version: version.id }), "confirmed source references");
        const accepted = working?.state.acceptedFiles.find(({ file, layer }) => file === e3FSD_FILE && layer === "fsd");
        if (accepted === undefined || !accepted.source.path.startsWith("project-docs/.meta/changes/")) {
          throw new Error("The real module TEST must have an accepted FSD change source");
        }
        const source = accepted.source;
        const absoluteSource = path.join(project.cwd, source.path);
        const original = fs.readFileSync(absoluteSource);
        const sourceTarget = loadModel(absoluteSource, ChangeRecordSchema).target;
        expect(e3Sha256(original)).toBe(source.sha256);
        expect(await verifyConfirmedTdd(mutation, state, e3FSD_FILE)).toEqual({ ok: true, data: null });

        const target = path.join(project.cwd, delivery.record.target);
        const generated = fs.readFileSync(target);
        const docsRepository = path.dirname(project.docsRoot);
        try {
          fs.appendFileSync(absoluteSource, "\n# Alter the accepted change record bytes.\n");
          const beforeRefusals = treeDigest(docsRepository, [".git"]);
          const rejected = [
            await verifyConfirmedTdd(mutation, state, e3FSD_FILE),
            await prepareGeneration({ project, version: version.id, owner: e3FSD_TEST }),
            await completeGeneration({ project, generationToken: delivery.token, changedFiles: [delivery.record.target] }),
            await registerGenerationReceiptForDelivery({ project, generationToken: delivery.token }),
          ];
          for (const result of rejected) {
            const failure = e4Failure<unknown>(result, "SOURCE_INVALID");
            expect(failure.details?.effect).toBe("none");
            expect(failure.details?.issues.some(({ code, file }) => code === "SOURCE_INVALID" &&
              (file === source.path || file === sourceTarget))).toBe(true);
          }
          expectSameDigest(beforeRefusals, treeDigest(docsRepository, [".git"]));
          expect(fs.readFileSync(target)).toEqual(generated);
        } finally {
          fs.writeFileSync(absoluteSource, original);
        }
        expect(await verifyConfirmedTdd(mutation, state, e3FSD_FILE)).toEqual({ ok: true, data: null });
      });
      expect(files.map(({ owner, target }) => ({ owner, target }))).toEqual(e48Owners.map(({ owner, target }) => ({ owner, target })));
      expect(e4Data(await readVersionSnapshot({ project }), "generation leaves the version at its TDD confirmation").phase).toBe("tdd-confirm");
      const implementation = files.find(({ owner }) => owner === e3IMPL_ROOT);
      if (implementation === undefined) throw new Error("Expected a real implementation delivery and receipt");
      await expectGenerationGate(project, "GENERATION_INVALID", () => completeGeneration({
        project, generationToken: implementation.token, changedFiles: [e4IMPL_ARTIFACT, e48UnitArtifact],
      }));
      await expectGenerationGate(project, "GENERATION_INVALID", () => registerGenerationReceiptForDelivery({
        project, generationToken: implementation.token, artifactAction: "delete",
      }));
      const unit = files.find(({ owner }) => owner === e3IMPL_TEST);
      if (unit === undefined) throw new Error("Expected a real grouped unit TEST receipt");
      const listingLog = path.join(project.cwd, e48GroupListLog);
      const listedOnce = JSON.stringify(unit.target) + "\n";
      const unitReceipt = { project, generationToken: unit.token };
      const repeated = e4Data(await registerGenerationReceiptForDelivery(unitReceipt), "reuse the current grouped receipt");
      expect(repeated).toMatchObject({ receipt: unit.receipt, repeated: true });
      expect(fs.readFileSync(listingLog, "utf8")).toBe(listedOnce);

      const updatedRunner = { ...e48Runner, group: [...e48Runner.group.slice(0, -1), "{groupPattern}"] };
      e4Data(await E4Acceptance.configureAcceptance({ project, runner: updatedRunner }), "change the project group rule");
      const stale = e4Failure(await registerGenerationReceiptForDelivery(unitReceipt), "GENERATION_INVALID");
      expect(stale.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining({
        code: "GENERATION_SPEC_CHANGED", message: expect.stringContaining("TEST entrypoint evidence"),
      })]));
      expect(fs.readFileSync(listingLog, "utf8")).toBe(listedOnce);

      const originals = e4Data(await readVersionArtifacts({ project, version: version.id }), "first originals for the direct TEST owners");
      expect(originals.entries).toContainEqual({ target: unit.target, owner: unit.owner, ownerFile: unit.ownerFile, state: "absent" });
      const renewed = e4Data(await prepareGeneration({ project, owner: unit.owner, version: version.id }),
        "prepare the same unit TEST under the changed rule");
      if (renewed.mode !== "prepare") throw new Error("Expected a new managed unit TEST delivery");
      expect(renewed.delivery.token).not.toBe(unit.token);
      expect(renewed.delivery.record.beforeArtifactSha256).toBe(e3Sha256(unit.bytes));
      const signed = e4Data(await registerGenerationReceiptForDelivery({ project, generationToken: renewed.delivery.token }),
        "recheck the unchanged unit TEST with its new token");
      expect(signed).toMatchObject({ repeated: false, receipt: { owner: unit.owner, target: unit.target,
        deliveryId: renewed.delivery.record.id, artifactSha256: e3Sha256(unit.bytes), active: true } });
      expect(e4Data(await readVersionArtifacts({ project, version: version.id }),
        "re-delivery retains the first missing-target original")).toEqual(originals);
      expect(fs.readFileSync(listingLog, "utf8")).toBe(listedOnce.repeat(2));
      expect(fs.existsSync(path.join(project.cwd, "e4-process-events.jsonl"))).toBe(false);
      for (const { target, bytes } of files) expect(fs.readFileSync(path.join(project.cwd, target))).toEqual(bytes);
      const current = e4Data(await readGenerationRecords({ project, version }), "verify the renewed TEST proof");
      expect(current.check).toMatchObject({ passed: true, issues: [] });
      expect(current.receipts).toContainEqual({ ...unit.receipt, active: false });
      expect(current.receipts).toContainEqual(signed.receipt);
      for (const { receipt } of files.filter(({ owner }) => owner !== unit.owner)) expect(current.receipts).toContainEqual(receipt);
      const originalSources = records.ledger.records.find(({ id }) => id === unit.receipt.id)?.manifest.sources;
      const renewedSources = current.ledger.records.find(({ id }) => id === signed.receipt.id)?.manifest.sources;
      const sourceHash = (sources: typeof originalSources, id: string) => sources?.find((source) => source.id === id)?.sha256;
      const originalSelection = sourceHash(originalSources, "generation-test-entrypoints");
      const renewedSelection = sourceHash(renewedSources, "generation-test-entrypoints");
      expect(originalSelection).toMatch(/^[a-f0-9]{64}$/);
      expect(renewedSelection).toMatch(/^[a-f0-9]{64}$/);
      expect(renewedSelection).not.toBe(originalSelection);
      const originalCases = sourceHash(originalSources, "generation-test-cases");
      expect(originalCases).toMatch(/^[a-f0-9]{64}$/);
      expect(sourceHash(renewedSources, "generation-test-cases")).toBe(originalCases);

      const moduleEvents = path.join(project.cwd, "run-events.jsonl");
      expect(fs.existsSync(moduleEvents)).toBe(false);
      const { currentPlan } = e4Data(await E4Acceptance.readCurrentAcceptanceFacts({ project, version: version.id }, "acceptance.run"),
        "derive the actual TEST plan from the confirmed graph");
      if (currentPlan === null) throw new Error("Expected the current graph's TEST runs");
      expect(currentPlan.runs.map(({ id, target, targetFile }) => ({ id, target, targetFile })).sort((a, b) => a.id.localeCompare(b.id)))
        .toEqual([
          { id: "module_generation", target: e3FSD_TEST, targetFile: e4TEST_ARTIFACT },
          { id: "quality_generation_test", target: e3FSD_TEST, targetFile: e4TEST_ARTIFACT },
          { id: "unit_generation_impl", target: e3IMPL_TEST, targetFile: e48UnitArtifact },
        ]);
      const outcome = e4Data(await E4Acceptance.runAcceptance({ project, plan: currentPlan }), "execute the confirmed TEST runs");
      e4ExpectFullPass(currentPlan, outcome);
      const fromModule = readTrace<E4ProcessEvent & { testFile: string }>(moduleEvents);
      expect(fromModule.map(({ runId }) => runId).sort()).toEqual(["module_generation", "quality_generation_test"]);
      expect(fromModule.every(({ pid, cwd, testFile }) => pid !== process.pid && cwd === project.cwd && testFile === e4TEST_ARTIFACT)).toBe(true);
      expect(new Set(fromModule.map(({ pid }) => pid)).size).toBe(1);
      expect(new Set(fromModule.map(({ nonce }) => nonce)).size).toBe(2);
      expect(readTrace<E4ProcessEvent>(path.join(project.cwd, "e4-process-events.jsonl"))).toEqual([
        { runId: "unit_generation_impl", pid: expect.any(Number), nonce: expect.any(String), cwd: project.cwd },
      ]);

      await withGenerationWorkspace(async (otherBase) => {
        const { context: otherProject } = e4Data(await initializeProject({ cwd: otherBase, name: "other_generation",
          entrypoint: versioningEntrypoint() }), "initialize the other project");
        await expectGenerationGate(otherProject, "GENERATION_INVALID",
          () => resolveGenerationToken({ project: otherProject, generationToken: implementation.token }));
      });
      for (const layer of ["tdd", "fsd", "prd"] as const) {
        e4Data(await reopenLayer({ project, layer }), "reopen the confirmed " + layer);
        await expectGenerationGate(project, "TDD_NOT_CONFIRMED",
          () => prepareGeneration({ project, tdd: e3IMPL_FILE }));
        await expectGenerationGate(project, "TDD_NOT_CONFIRMED",
          () => registerGenerationReceiptForDelivery({ project, generationToken: implementation.token }));
      }
    });
  });

  it("admits the module TEST after FSD reconfirmation without a new batch and rejects its old token", { timeout: 120_000 }, async () => {
    await withGenerationWorkspace(async (base) => {
      const { context: project } = e4Data(await initializeProject({ cwd: base, name: "direct_generation_reopen",
        entrypoint: versioningEntrypoint() }), "initialize the module TEST reconfirmation project");
      const version = { kind: "version", id: e3VERSION } as const;
      const selection = { project, version: version.id, owner: e3FSD_TEST, output: "memory" } as const;
      const emptyDecision = { decisions: [], graph: e3EmptyGraph() };
      const snapshot = async () => e4Data(await readMutationSnapshot({ project, version }), "read the actual module TEST history");

      e4Data(await openVersion({ project, version: version.id }), "open the ordinary module TEST version");
      e4Data(await E4Acceptance.configureAcceptance({ project, runner: e48Runner }), "configure the direct TEST runner");
      await e4ReviewApply(project, "prd", e48PrdScope, e3PrdChanges());
      e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the actual PRD");
      await e4ReviewApply(project, "fsd", e48FsdScope, e48FsdBirth());
      await e4ReviewApply(project, "fsd", e48FsdScope, emptyDecision);
      await e48ConfirmFsdCoverage(project, version.id);
      await e4ReviewApply(project, "tdd", e48TddScope, e48TddBirth(5));
      expect(e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the actual TDD and added unit coverage").phase)
        .toBe("tdd-confirm");

      const initial = e4Data(await prepareGeneration(selection), "prepare the original module TEST delivery");
      if (initial.mode !== "prepare") throw new Error("Expected a real module TEST token before reopening");
      const oldReceipt = { project, generationToken: initial.delivery.token };
      const before = await snapshot();
      const accepted = e4Data(await readLayerWorkingState({ project, version: version.id }), "accepted module TEST source")
        ?.state.acceptedFiles.find(({ file, layer }) => layer === "fsd" && file === e3FSD_FILE);
      if (accepted === undefined) throw new Error("Expected the module TEST's retained FSD source");
      expect(accepted).toMatchObject({ batchId: null, source: { selection: { file: e3FSD_FILE } } });
      const anchor = before.history?.batches.findIndex(({ id, candidateSemanticRevision, validation }) =>
        validation.stage === "fsd" && accepted.source.path === "project-docs/.meta/changes/" + id + ".yaml" &&
        accepted.source.selection?.sourceRevision === candidateSemanticRevision) ?? -1;
      expect(anchor).toBeGreaterThanOrEqual(0);

      const reopened = e4Data(await reopenLayer({ project, layer: "fsd" }), "reopen the confirmed FSD");
      expect(reopened.phase).toBe("fsd-creating");
      await expectGenerationGate(project, "TDD_NOT_CONFIRMED", () => prepareGeneration(selection));
      await expectGenerationGate(project, "TDD_NOT_CONFIRMED", () => registerGenerationReceiptForDelivery(oldReceipt));
      await e48ConfirmFsdCoverage(project, version.id);
      await e4ReviewApply(project, "tdd", e48TddScope, emptyDecision);
      expect(e4Data(await confirmLayer({ project, layer: "tdd" }), "reconfirm the unchanged TDD").phase).toBe("tdd-confirm");

      const after = await snapshot();
      expect(after.history).toEqual(before.history);
      expect(after.semantic.testCoverage.find(({ test }) => test === e3FSD_TEST)).toEqual(e48ModuleCoverage([e3IMPL_TEST]));
      const current = e4Data(await readLayerWorkingState({ project, version: version.id }), "effective FSD reconfirmation");
      expect(current?.state.acceptedFiles.find(({ file, layer }) => layer === "fsd" && file === e3FSD_FILE)?.source)
        .toEqual(accepted.source);
      expect(current?.state.confirmations?.slice().reverse().find(({ layer, invalidated }) => layer === "fsd" && !invalidated)
        ?.afterIndex).toBe(anchor + 1);
      const state = e4Data(await readVersionSnapshot({ project, version: version.id }), "reconfirmed version state");
      expect(await verifyConfirmedTdd(after, state, e3FSD_FILE)).toEqual({ ok: true, data: null });
      await expectGenerationGate(project, "STALE_INPUT", () => registerGenerationReceiptForDelivery(oldReceipt));

      const renewed = e4Data(await prepareGeneration(selection), "prepare the module TEST after empty FSD reconfirmation");
      if (renewed.mode !== "prepare" || renewed.delivery.output !== "memory") throw new Error("Expected the complete module TEST bundle");
      const { delivery } = renewed;
      expect(delivery.token).not.toBe(oldReceipt.generationToken);
      expect(delivery.record).toMatchObject({ version, owner: e3FSD_TEST, ownerFile: e3FSD_FILE, target: e4TEST_ARTIFACT });
      const moduleTest = after.semantic.chunks.find(({ id }) => id === e3FSD_TEST);
      if (moduleTest === undefined) throw new Error("Expected the current module TEST clauses");
      expect(delivery.content).toContain(moduleTest.content);
      expect(delivery.content).toContain(e48ModuleSignature);
      expect(delivery.bytes).toBe(Buffer.byteLength(delivery.content));
      expect(delivery.sha256).toBe(e3Sha256(delivery.content));
      const receipt = await e4WriteReceipt(project, delivery, e48ModuleProgram);
      expect(receipt).toMatchObject({ version, owner: e3FSD_TEST, ownerFile: e3FSD_FILE,
        target: e4TEST_ARTIFACT, deliveryId: delivery.record.id });
    });
  });
});
