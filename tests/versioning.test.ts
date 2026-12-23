// [TDD]-versioning_tests v0.45 — 真实版本生命周期、当前业务事实、分层 TEST、双仓绑定与主动回退。
// legacy-v019 兼容回归与 spec-evolution/1 使用各自真实入口；不构造恢复 Plan 或检查点。
// 每个用例只在独立临时项目中建立业务状态；实际 TEST 由 AIT 验收入口运行。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyGraph, node as graphNode, readTrace, sessionTestProgram } from "./fixtures/lifecycle.js";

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
  const { createRequire } = await import("node:module");
  const native: typeof original = createRequire(import.meta.url)("node:child_process");
  return {
    ...original,
    default: original,
    spawnSync: spawnSyncPatched,
    // Read the native export at call time so the in-process TEST observer sees mocked imports too.
    get spawn() { return native.spawn; },
  };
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

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
  resolveProjectRoot,
  type ProjectRoot,
} from "../src/foundation/root.js";
import { commitWriteSet } from "../src/foundation/io.js";
import { loadModel, saveModel, decodeRecord, encodeRecord, dumpModel } from "../src/foundation/yaml.js";
import { loadConfig, readConfiguration, writeLocalConfig } from "../src/foundation/config.js";
import {
  ChangeRecordSchema,
  hashMutation,
  hashSnapshot,
  hashStorage,
  encodeIndexedGraph,
  decodeMigrationStorage,
  hashHistory,
  materializeIndexedSpecStorage,
  readMigrationSourceReferences,
  materializeSpecStorage,
  SpecGraphSchema,
  VersionMetaSchema,
  type ChangeRecord,
  type Specs,
  type VersionMeta,
} from "../src/doc-model/schemas.js";
import type * as Protocol from "../src/protocol/types.js";
import { IndexManager } from "../src/indexing/index-manager.js";
import { NewModelManager, applyLayerDecision, confirmLayer, reviewLayer, reopenLayer, readPendingLayerImpacts } from "../src/new-model/model-manager.js";
import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import { prepareGeneration, completeGeneration } from "../src/versioning/generation.js";
import { planRevert, executeRevert } from "../src/versioning/recovery.js";
import {
  VersionManager,
  openVersion,
  readMigrationPreflight,
  readVersionHistory,
  readVersionSnapshot,
  confirmVersion,
  readFinalConfirmation,
  evaluateFinalVersion,
  readLayerOrigin as readLayerLifecycleState,
  readLayerConfirmations,
  readLayerLifecycleState as readHistoricalLayerLifecycleState,
  readLayerWorkingState,
  readLayerSource,
  versionMetadataLayout,
} from "../src/versioning/version-manager.js";
import { versionMerge, mergeVersion } from "../src/versioning/merge-engine.js";
import * as E4Acceptance from "../src/evidence/acceptance.js";
import {
  acceptanceSet,
  acceptanceShow,
  push,
  runAcceptance,
} from "../src/versioning/publish.js";
import { dispatch } from "../src/cli/dispatcher.js";
import {
  SpecGraphStore,
  combinedView,
} from "../src/specgraph/graph-model.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { initializeProject } from "../src/init/init-manager.js";
import { writeRepositories } from "../src/init/repository-config.js";
import { prepareDelivery, type DeliveryPointer } from "../src/orchestration/context-delivery.js";
import { registerGenerationReceipt } from "../src/orchestration/generation-receipts.js";
import { readArtifactOriginalBytes } from "../src/orchestration/generation-restore.js";
import { readGenerationRecords, readVersionArtifacts, resolveGenerationToken, readMigrationArtifactSource, type Delivery } from "../src/orchestration/generation-receipts.js";
import fsForGovernance from "node:fs";
import fsDefault from "node:fs";
import pathForGovernance from "node:path";
import osForGovernance from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { stringify as stringifyYaml } from "yaml";
import { executeOperation } from "../src/api/operations.js";
import * as Acceptance from "../src/evidence/acceptance.js";
import { configureAcceptance, readAcceptanceView, verifyAcceptance } from "../src/evidence/acceptance.js";
import * as interfaceReviewFacts from "../src/evidence/interface-review.js";
import { type InterfaceReviewContext, type ReviewAnchor, type InterfaceReviewCheck, type InterfaceReviewItem, type ReviewScenario } from "../src/evidence/interface-review.js";
import * as Registry from "../src/evidence/registry.js";
import { readRecords } from "../src/evidence/registry.js";
import type * as Foundation from "../src/foundation/types.js";
import { type Write } from "../src/foundation/types.js";
import { evaluateLayerGovernance } from "../src/new-model/governance.js";
import * as discussionInput from "../src/new-model/codegen.js";
import { validateSpec } from "../src/new-model/validator.js";
import { emptySpecState } from "../src/specgraph/graph-model.js";
import * as specProposals from "../src/specgraph/model.js";
import { resolveArtifact } from "../src/specgraph/model.js";
import * as specQueries from "../src/specgraph/queries.js";
import { applyFileSets } from "../src/transactions/mutations.js";
import { type Applied, type ApplyLayerDecisionInput, type Discussion, type SpecScope, type LayerConfirmation } from "../src/new-model/model-manager.js";
import { planLayerWorkingState, type LayerWorkingState } from "../src/versioning/version-manager.js";
import { randomUUID } from "node:crypto";
import * as Generation from "../src/orchestration/generation-receipts.js";
import { planArtifactReuses } from "../src/orchestration/generation-receipts.js";
import { type VersionConfirmResult, type EvolutionInspection, type GenerationStatus, type MemoryDelivery, type PendingScope, type VersionInspection, type VersionStatus, type Decision, type EvolutionDiscussionResult, type GraphChanges, type LayerConfirmResult } from "../src/api/types.js";
import { pathToFileURL } from "node:url";
import { queryHistory, queryProjectState } from "../src/orchestration/session-context.js";
import { readSpecSnapshot } from "../src/specgraph/snapshot.js";
import * as atomicIo from "../src/foundation/io.js";
// ---------------------------------------------------------------------------
// 常量与临时目录
// ---------------------------------------------------------------------------

const V = "v0.4";
/** 全流程用例 git 子进程密集，给足超时。 */
const T = 30_000;
/** 真实语料接管用例（整树拷贝 + 全流程 + git），单独放长超时。 */
const T_CORPUS = 1_800_000;

let tmpDirs: string[] = [];
const ownedFixtureRoots = new Set<string>();
function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-versioning-"));
  tmpDirs.push(dir); ownedFixtureRoots.add(path.resolve(dir));
  return dir;
}
function isOutsideDirectory(directory: string, target: string): boolean {
  const relative = path.relative(directory, target);
  return path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep);
}
afterEach(() => {
  ioFail.failAfter = -1; ioFail.calls = 0; ioFail.failBindings = false;
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); }
    catch (error) { console.warn("临时项目清理失败：" + dir, error); }
  }
  tmpDirs = []; ownedFixtureRoots.clear();
});

// ---------------------------------------------------------------------------
// git 子进程辅助（白板入口不依赖全局身份配置：仓内本地身份）
// ---------------------------------------------------------------------------

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (res.error !== undefined || res.status !== 0) {
    const detail =
      typeof res.stderr === "string" && res.stderr.trim() !== ""
        ? res.stderr.trim()
        : String(res.error ?? `exit=${res.status ?? "?"}`);
    throw new Error(`git ${args.join(" ")} 失败（cwd=${cwd}）：${detail}`);
  }
  return typeof res.stdout === "string" ? res.stdout.trim() : "";
}

/** 探测型 git：成功返回 stdout（去尾空白），失败返回 null。 */
function gitTry(cwd: string, args: string[]): string | null {
  const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (res.error !== undefined || res.status !== 0) {
    return null;
  }
  return typeof res.stdout === "string" ? res.stdout.trim() : "";
}

/** bare 远端 git（--git-dir 前缀）。 */
function gitBare(bare: string, args: string[]): string | null {
  return gitTry(bare, [`--git-dir=${bare}`, ...args]);
}

/** git init（main 分支，兼容旧版 git 的 symbolic-ref 方式）+ 仓内本地身份。 */
function initRepo(dir: string, useTemplate = true): void {
  git(dir, useTemplate ? ["init"] : ["init", "--template="]);
  git(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(dir, ["config", "user.name", "ait"]);
  git(dir, ["config", "user.email", "ait@localhost"]);
}

function gitCommitAll(dir: string, message: string): void {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", message]);
}

// ---------------------------------------------------------------------------
// 环境搭建（真实双仓 + 最小合法规格树）
// ---------------------------------------------------------------------------

interface Env {
  base: string;
  root: ProjectRoot;
}

type FixtureEntry = { relative: string; kind: "directory" } |
  { relative: string; kind: "file"; bytes: Buffer; mode: number };
type FixtureTree = readonly FixtureEntry[];

/** Read a small local fixture once, including the empty directories Git does not track. */
function readFixtureTree(base: string): FixtureTree {
  const entries: FixtureEntry[] = [];
  function readDirectory(directory: string): void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(base, absolute);
      if (entry.isDirectory()) {
        entries.push({ relative, kind: "directory" });
        readDirectory(absolute);
      } else if (entry.isFile()) {
        entries.push({ relative, kind: "file", bytes: fs.readFileSync(absolute), mode: fs.statSync(absolute).mode & 0o777 });
      } else {
        throw new Error("Small fixture entry must be a directory or regular file: " + relative);
      }
    }
  }
  readDirectory(base);
  return entries;
}

function restoreFixtureTree(base: string, entries: FixtureTree): void {
  for (const entry of entries) {
    const target = path.join(base, entry.relative);
    if (entry.kind === "directory") fs.mkdirSync(target);
    else fs.writeFileSync(target, entry.bytes, { flag: "wx", mode: entry.mode });
  }
}

function fixtureEnv(base: string): Env {
  const root = path.join(base, "project-docs");
  return { base, root: { cwd: base, root, docs: path.join(root, "docs"), meta: path.join(root, ".meta") } };
}

type EnvGroup = "versioning" | "readview" | "governance" | "migration_reopen" | "new_model";
const initialRepositories = new Map<EnvGroup, { docs?: FixtureTree; host?: FixtureTree }>();

/** Each run group builds the tiny initial repos once. Each caller owns its index, objects and refs. */
function makeEnv(group: EnvGroup, opts?: { docsGit?: boolean; hostGit?: boolean }): Env {
  const env = fixtureEnv(mkTmp());
  const { base, root: { root: pd, docs, meta } } = env;
  for (const directory of [path.join(docs, "prd"), path.join(docs, "fsd"), path.join(docs, "tdd"), path.join(meta, "versions")]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  let repositories = initialRepositories.get(group);
  if (repositories === undefined) {
    repositories = {};
    initialRepositories.set(group, repositories);
  }
  if (opts?.docsGit !== false) {
    fs.writeFileSync(path.join(pd, ".gitignore"), ".meta/snapshots/\n.ait/\nconfig.local.yaml\n");
    repositories.docs = initialRepository(pd, "initial baseline", repositories.docs);
  }
  if (opts?.hostGit !== false) {
    fs.writeFileSync(path.join(base, ".gitignore"), "project-docs/\n");
    repositories.host = initialRepository(base, "initial host", repositories.host);
  }
  return env;
}

function initialRepository(directory: string, message: string, start?: FixtureTree): FixtureTree {
  const gitDirectory = path.join(directory, ".git");
  if (start !== undefined) {
    fs.mkdirSync(gitDirectory);
    restoreFixtureTree(gitDirectory, start);
    return start;
  }
  initRepo(directory, false);
  gitCommitAll(directory, message);
  return readFixtureTree(gitDirectory);
}

/** Capture only shared setup. Every mutation or gate under test runs in its own project. */
function committedFixture(group: EnvGroup, prepare: (root: ProjectRoot) => Promise<unknown>) {
  let committed: FixtureTree | undefined;
  let confirmed: FixtureTree | undefined;
  return async (gate: "confirm" | "merge" = "confirm"): Promise<ProjectRoot> => {
    const { root } = committed === undefined ? makeEnv(group) : fixtureEnv(mkTmp());
    if (committed === undefined) {
      await prepare(root);
      committed = readFixtureTree(root.cwd);
    } else {
      restoreFixtureTree(root.cwd, gate === "merge" ? confirmed ?? committed : committed);
    }
    if (gate === "merge" && confirmed === undefined) {
      await new VersionManager(root).versionConfirm(V);
      confirmed = readFixtureTree(root.cwd);
    }
    return root;
  };
}

// ---------------------------------------------------------------------------
// 最小合法规格树（PRD 根 →derives→ FSD 根）
// ---------------------------------------------------------------------------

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

/**
 * 主规格树 chunk id：PRD 根 + FSD 根，恰好两个。
 * 恰两个是本文件的硬前提——TDD 实现逻辑 §2 要求预置 chg-999/chg-1000 后
 * 「commit 两个 chunk 后断言新增 chg-1001、chg-1002」，故每次 versionCommit 只
 * 能产出两条变更记录。
 */
const CHUNK_IDS = ["[PRD]-demo", "[FSD]-demo"];

/** 含 TDD 的规格树（回归用例：合法树 confirm 通过）。 */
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

/**
 * 经 NewModelManager 真实相位流写入版本工作区（working 记录 + 关系边随创建出生）：
 * prd create → prd confirm（层冻结，同时产出 chg-001）→ fsd create（--parent 出生
 * derives 边，留下一条 working 条目）。
 *
 * 层冻结会顺带委托 versioning 域提交本层 working 条目（其自身语义，归 new_model
 * 域验收），故返回时 chg 编号已用掉一条；版本级 versionCommit 再产出一条——合计
 * **恰好两条**新记录，满足 TDD 实现逻辑 §2「commit 两个 chunk 后断言新增
 * chg-1001、chg-1002」。
 */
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

/** 含 TDD 的规格树：主树 + fsd confirm + tdd create（--parent 出生 details 边）。 */
async function buildContentWithTdd(root: ProjectRoot): Promise<void> {
  await buildContent(root);
  const mgr = new NewModelManager(root);
  await mgr.createDocument("fsd", "[FSD]-demo:implementation", {
    content: FSD_LEAF_DOC,
    skipContext: true,
  });
  mgr.confirmLayer("fsd");
  await mgr.createDocument("tdd", "[TDD]-demo", {
    content: TDD_DOC,
    parent: "[FSD]-demo:implementation",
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

// ---------------------------------------------------------------------------
// 字节级快照 / 持久化读取辅助
// ---------------------------------------------------------------------------

/** 目录全量字节摘要：相对路径 → 内容 sha256；目录不存在返回空表。 */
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

/** 两份字节摘要逐项相等（文件集合 + 逐文件字节）。 */
function expectSameDigest(
  before: Map<string, string>,
  after: Map<string, string>,
): void {
  expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
  for (const [rel, hash] of before) {
    expect(after.get(rel)).toBe(hash);
  }
}

/** 指定文件集合的字节摘要（子集核对：历史文件逐字节不变）。 */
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

/** 仅用于旧历史读取：显式保存旧 SHA 绑定与 ait/<v> 标签，不改变当前 merge 合同。 */
function seedLegacyMergedBinding(root: ProjectRoot, version: string, docsCommit: string): string {
  const metadata = readMeta(root, version);
  expect(metadata.phase).toBe("merged");
  saveModel(metaPathOf(root, version), { ...metadata, docs_commit: docsCommit,
    revert_anchor: { docs_ref: `refs/tags/ait/${version}`, code_result: metadata.code_result } });
  gitCommitAll(root.root, "historical SHA binding " + version);
  const anchor = git(root.root, ["rev-parse", "HEAD"]);
  git(root.root, ["tag", `ait/${version}`, anchor]);
  return anchor;
}

/** `.meta/changes/` 目录绝对路径（变更记录一条一文件）。 */
function changesDirOf(root: ProjectRoot): string {
  return path.join(root.meta, "changes");
}

/** `.meta/changes/` 下全部 chg 文件名（字典序，仅用于集合比对）。 */
function changeFileNames(root: ProjectRoot): string[] {
  const dir = changesDirOf(root);
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter((n) => n.startsWith("chg-"))
    .sort();
}

/** 单条变更记录（changeId 形如 `chg-NNN`）。 */
function readChange(root: ProjectRoot, changeId: string): ChangeRecord {
  return loadModel(
    path.join(changesDirOf(root), `${changeId}.yaml`),
    ChangeRecordSchema,
  );
}

/** 变更记录文件名 → 数值编号（非 chg-<数字>.yaml 的名字跳过）。 */
function changeNumber(name: string): number | null {
  const m = /^chg-(\d+)\.yaml$/.exec(name);
  return m === null ? null : Number(m[1]);
}

/** 变更记录编号的**数值**升序列表（跨位数不按字典序）。 */
function changeNumbers(root: ProjectRoot): number[] {
  return changeFileNames(root)
    .map(changeNumber)
    .filter((n): n is number => n !== null)
    .sort((a, b) => a - b);
}

/** 预置一条变更记录文件（模拟 Python 版 ait 已写下的历史记录）。 */
function seedChangeRecord(
  root: ProjectRoot,
  id: string,
  target: string,
  message: string,
): void {
  fs.mkdirSync(changesDirOf(root), { recursive: true });
  saveModel(
    path.join(changesDirOf(root), `${id}.yaml`),
    ChangeRecordSchema.parse({
      id,
      version: V,
      type: "ADD",
      target,
      author: "legacy",
      date: new Date(0).toISOString(),
      message,
      base_hash: null,
      discussion_usage: null,
      base_content: null,
      new_content: null,
    }),
  );
}

/** 同步错误码断言。 */
function expectThrowCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err) {
    expect((err as { code?: unknown }).code).toBe(code);
    return;
  }
  throw new Error(`期望抛出 code=${code}，实际未抛出`);
}

/** 异步错误码断言。 */
async function expectErrCode(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toMatchObject({ code });
}

/** 捕获异步异常（不断言），用于同时断言 code 与 message。 */
async function captureErr(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error("期望抛出异常，实际正常返回");
}

/** 进程内 dispatch（dispatcher 以 process.cwd() 解析项目根，调用期间临时 chdir）。 */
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

/** 断言 dispatch 成功并返回 data（失败即抛出完整信封，便于定位）。 */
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

// ---------------------------------------------------------------------------
// :TEST 1 — 生命周期全流程
// ---------------------------------------------------------------------------

describe("module_versioning_new_model_tests | 生命周期全流程", () => {
  it(
    "create→commit→confirm→merge 全流程；第二开放版本 ACTIVE_VERSION_EXISTS；confirm 指纹持久化且 docs/.meta 零额外落盘；merge 原子落盘",
    { timeout: T },
    async () => {
      const { root } = makeEnv("new_model");
      const vm = new VersionManager(root);

      // create：首个开放版本
      const created = vm.versionCreate(V);
      expect(created.version).toBe(V);
      expect(created.based_on).toBe(null);
      expect(readMeta(root, V).phase).toBe("empty");

      // 一次一个开放版本：第二个报 ACTIVE_VERSION_EXISTS
      expectThrowCode(() => vm.versionCreate("v0.5"), "ACTIVE_VERSION_EXISTS");

      // 规格树写入 + commit：chg 文件编号数值递增
      // （prd 层冻结顺带提交本层条目 → chg-001；版本级 commit 提交余下的 fsd 条目）
      await buildContent(root);
      const committed = vm.versionCommit(V);
      expect(committed.committed).toEqual(["[FSD]-demo"]);
      expect(committed.changes).toEqual(["chg-002"]);
      expect(changeNumbers(root)).toEqual([1, 2]);
      expect(readMeta(root, V).changes).toEqual(["chg-001", "chg-002"]);
      // 记录形态：type 大写、target 为 `<file>#<chunk_id>`、new_content 为 chunk 内容
      const firstChange = readChange(root, "chg-001");
      expect(firstChange.id).toBe("chg-001");
      expect(firstChange.version).toBe(V);
      expect(firstChange.type).toBe("ADD");
      expect(firstChange.target).toBe("prd/[PRD]-demo#[PRD]-demo");
      expect(firstChange.new_content).toContain("@id:[PRD]-demo");
      const secondChange = readChange(root, "chg-002");
      expect(secondChange.type).toBe("ADD");
      expect(secondChange.target).toBe("fsd/[FSD]-demo#[FSD]-demo");
      expect(secondChange.new_content).toContain("@id:[FSD]-demo");

      // confirm：纯门禁。操作前字节快照 docs 与 .meta
      const docsBefore = treeDigest(root.docs);
      const metaBefore = treeDigest(root.meta);
      const hostHead = git(root.cwd, ["rev-parse", "HEAD"]);
      const confirm = await vm.versionConfirm(V);
      expect(confirm.version).toBe(V);
      expect(confirm.passed).toBe(true);
      expect(confirm.planned_operations).toBe(CHUNK_IDS.length);
      expect(confirm.conflict_policy).toBe("use-version");
      // 验收未配置 → 真空通过
      expect(confirm.acceptance).toEqual({
        ran: false,
        passed: true,
        exitCode: null,
      });
      // 宿主 clean → 绑定 HEAD
      expect(confirm.code_result).toBe(hostHead);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(hostHead);

      // 零落盘：docs 字节零变化；.meta 唯一允许的写入是 versions/<v>.yaml
      // （confirmed_plan + code_result 绑定）——confirm 只写本版本元数据
      expectSameDigest(docsBefore, treeDigest(root.docs));
      const metaAfter = treeDigest(root.meta);
      const allowed = new Set([path.join("versions", `${V}.yaml`)]);
      for (const [rel, hash] of metaBefore) {
        if (!allowed.has(rel)) {
          expect(metaAfter.get(rel)).toBe(hash);
        }
      }
      for (const rel of metaAfter.keys()) {
        if (!allowed.has(rel)) {
          expect(metaBefore.has(rel)).toBe(true);
        }
      }
      // 不存在 Python 不认识的独立计划/变更日志文件
      expect(fs.existsSync(path.join(root.meta, `plan-${V}.yaml`))).toBe(false);
      expect(fs.existsSync(path.join(root.meta, `changes-${V}.yaml`))).toBe(
        false,
      );
      // 指纹持久化于版本元数据 confirmed_plan：64 位 hex、与返回值一致、
      // operations 与版本记录对应
      const plan = readMeta(root, V).confirmed_plan;
      expect(plan).not.toBe(null);
      expect(plan?.input_fingerprint).toBe(confirm.plan_fingerprint);
      expect(plan?.input_fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(plan?.conflict_policy).toBe(confirm.conflict_policy);
      expect(plan?.operations.length).toBe(CHUNK_IDS.length);

      // merge：唯一落盘点，原子落盘
      const docsHeadBeforeMerge = git(root.root, ["rev-parse", "HEAD"]);
      const merge = await versionMerge(root, V);
      expect(merge.version).toBe(V);
      // merged_chunks 按 plan 顺序（= 版本索引顺序）返回，非字典序
      expect(merge.merged_chunks).toEqual(CHUNK_IDS);
      expect(merge.commit).not.toBe(null);
      expect(merge.git).toBe("committed");
      expect(merge.tag_created).toBe(true);
      expect(merge.plan_fingerprint).toBe(confirm.plan_fingerprint);
      // baseline 提升 + tag 验证存在
      expect(
        git(root.root, ["rev-parse", "--verify", `refs/tags/${V}`]),
      ).toBe(merge.commit);
      const mergedMeta = readMeta(root, V);
      expect(mergedMeta.phase).toBe("merged");
      expect(mergedMeta.docs_commit).toBeNull();
      expect(mergedMeta.revert_anchor).toEqual({ docs_ref: V, code_result: confirm.code_result });
      expect(git(root.root, ["rev-list", "--count", `${docsHeadBeforeMerge}..${merge.commit}`])).toBe("1");
      const inside = decodeRecord({ format: "yaml", bytes: e3GitBytes(root.root, ["show", `${merge.commit}:.meta/versions/${V}.yaml`]) });
      expect(inside.ok).toBe(true);
      if (!inside.ok) throw new Error(inside.error);
      expect(VersionMetaSchema.parse(inside.data.value)).toMatchObject({ docs_commit: null,
        code_result: confirm.code_result, revert_anchor: { docs_ref: V } });
      const baselineIds = new IndexManager(root).loadBaseline().chunks.map(({ id }) => id).sort();
      expect(baselineIds).toEqual([...CHUNK_IDS].sort());
      expect(fs.readFileSync(path.join(root.docs, "prd", "[PRD]-demo.md"), "utf8")).toContain("@id:[PRD]-demo");
      expect(fs.readFileSync(path.join(root.docs, "fsd", "[FSD]-demo.md"), "utf8")).toContain("@id:[FSD]-demo");
      expect(mergedMeta.merged_at).not.toBeNull();
      // 版本工作区、版本索引、版本图保留（与 Python 一致，供历史查询）
      expect(fs.existsSync(path.join(root.root, "versions", V))).toBe(true);
      expect(new IndexManager(root).loadVersionIndex(V).status).toBe("merged");
      expect(
        loadModel(path.join(root.meta, `specgraph-${V}.yaml`), SpecGraphSchema)
          .specs.map((s) => s.chunk_id)
          .sort(),
      ).toEqual([...CHUNK_IDS].sort());
    },
  );

  it(
    "变更记录编号跨 999 不重发不覆盖：预置 chg-999/chg-1000，新增 chg-1001/chg-1002 且既有文件字节不变",
    { timeout: T },
    async () => {
      const { root } = makeEnv("new_model");
      const vm = new VersionManager(root);
      vm.versionCreate(V);

      // 预置 chg-999.yaml 与 chg-1000.yaml（Python 历史记录形态，跨位数边界）
      seedChangeRecord(
        root,
        "chg-999",
        "prd/[PRD]-legacy#[PRD]-legacy",
        "预置 999 号记录",
      );
      seedChangeRecord(
        root,
        "chg-1000",
        "prd/[PRD]-legacy2#[PRD]-legacy2",
        "预置 1000 号记录",
      );
      const seededBefore = fileDigests(changesDirOf(root), [
        "chg-999.yaml",
        "chg-1000.yaml",
      ]);

      // 本版本新增恰好两条记录：层冻结续号 chg-1001，版本级 commit 续号 chg-1002
      await buildContent(root);
      const committed = vm.versionCommit(V);
      expect(committed.changes).toEqual(["chg-1002"]);

      expect(changeFileNames(root)).toEqual([
        "chg-1000.yaml",
        "chg-1001.yaml",
        "chg-1002.yaml",
        "chg-999.yaml",
      ]);
      // 数值最大值+1：跨 999 不重发（1001/1002，非字典序 "1000" < "999" 陷阱）
      expect(changeNumbers(root)).toEqual([999, 1000, 1001, 1002]);
      const numbers = changeNumbers(root);
      expect(new Set(numbers).size).toBe(numbers.length);

      // 既有文件原样保留（字节级不覆盖）
      expectSameDigest(
        seededBefore,
        fileDigests(changesDirOf(root), ["chg-999.yaml", "chg-1000.yaml"]),
      );
      expect(readChange(root, "chg-999").message).toBe("预置 999 号记录");
      expect(readChange(root, "chg-1000").message).toBe("预置 1000 号记录");

      // 新记录形态：编号即文件名数值、type 大写、target 为 `<file>#<chunk_id>`
      const fresh = readChange(root, "chg-1001");
      expect(fresh.id).toBe("chg-1001");
      expect(fresh.version).toBe(V);
      expect(fresh.type).toBe("ADD");
      expect(fresh.target).toBe("prd/[PRD]-demo#[PRD]-demo");
      expect(fresh.new_content).toContain("@id:[PRD]-demo");
      expect(readMeta(root, V).changes).toEqual(["chg-1001", "chg-1002"]);
    },
  );
});

// ---------------------------------------------------------------------------
// :TEST 1/2 — confirm 门禁
// ---------------------------------------------------------------------------

describe("module_versioning_versioning_tests | confirm 门禁", () => {
  it(
    "六不变式违例 → INVARIANT_VIOLATION 拒绝且零落盘",
    { timeout: T },
    async () => {
      const { root } = makeEnv("versioning");
      const vm = await advanceToCommit(root);
      // 注入违例：删除版本图中 PRD 根 → FSD 根的 derives 边（PRD 根 derives 数 ≠ 1）
      const graphPath = path.join(root.meta, `specgraph-${V}.yaml`);
      const graph = loadModel(graphPath, SpecGraphSchema);
      graph.edges = graph.edges.filter(
        (e) => !(e.rel === "derives" && e.src.endsWith(":[PRD]-demo")),
      );
      saveModel(graphPath, graph);

      const docsBefore = treeDigest(root.docs);
      const metaBefore = treeDigest(root.meta);
      await expectErrCode(vm.versionConfirm(V), "INVARIANT_VIOLATION");
      // 零落盘：docs 与 .meta 字节不变、confirmed_plan 仍为 null、
      // 不存在 plan-<v>.yaml 这类独立计划文件
      expectSameDigest(docsBefore, treeDigest(root.docs));
      expectSameDigest(metaBefore, treeDigest(root.meta));
      expect(readMeta(root, V).confirmed_plan ?? null).toBe(null);
      expect(fs.existsSync(path.join(root.meta, `plan-${V}.yaml`))).toBe(false);
    },
  );

  it("旧确认拒绝失败或损坏的验收，再按未配置验收完成确认", { timeout: T }, async () => {
    const { root } = makeEnv("versioning");
    const vm = await advanceToCommit(root);
    const configuration = path.join(root.meta, "config.local.yaml");
    writeLocalConfig(root.meta, { acceptanceCommand: "exit 3" });
    for (const { code, contents } of [
      { code: "ACCEPTANCE_FAILED", contents: null },
      { code: "CONFIG_UNREADABLE", contents: "- not\n- an\n- object\n" },
    ]) {
      if (contents !== null) fs.writeFileSync(configuration, contents);
      const before = managedSnapshot(root);
      await expectErrCode(vm.versionConfirm(V), code);
      expectManagedUnchanged(root, before);
      expect(readMeta(root, V).confirmed_plan ?? null).toBe(null);
    }
    fs.unlinkSync(configuration);
    expect((await vm.versionConfirm(V)).acceptance).toEqual({ ran: false, passed: true, exitCode: null });
  });

  it(
    "宿主仓脏 → confirm 主动提交并绑定 code_result（新 HEAD）",
    { timeout: T },
    async () => {
      const { root } = makeEnv("versioning");
      const vm = await advanceToCommit(root);
      const headBefore = git(root.cwd, ["rev-parse", "HEAD"]);
      // 制造宿主脏状态（未提交改动）
      fs.mkdirSync(path.join(root.cwd, "src"), { recursive: true });
      fs.writeFileSync(path.join(root.cwd, "src", "svc.ts"), "export {};\n");
      expect(git(root.cwd, ["status", "--porcelain"])).not.toBe("");

      const confirm = await vm.versionConfirm(V);
      // 主动提交：宿主仓 clean、HEAD 前移、提交信息可辨
      expect(git(root.cwd, ["status", "--porcelain"])).toBe("");
      const headAfter = git(root.cwd, ["rev-parse", "HEAD"]);
      expect(headAfter).not.toBe(headBefore);
      expect(git(root.cwd, ["log", "-1", "--format=%s"])).toContain(
        `ait: confirm ${V}`,
      );
      // 绑定 code_result = 新 HEAD
      expect(confirm.code_result).toBe(headAfter);
      expect(readMeta(root, V).code_result).toBe(headAfter);
    },
  );

  it(
    "宿主非 git 仓 → code_result=null 跳过不报错，confirm 其余语义不变",
    { timeout: T },
    async () => {
      const { root } = makeEnv("versioning", { hostGit: false });
      const vm = await advanceToCommit(root);
      const confirm = await vm.versionConfirm(V);
      expect(confirm.passed).toBe(true);
      expect(confirm.code_result).toBe(null);
      expect(readMeta(root, V).code_result ?? null).toBe(null);
      // 其余语义不变：计划与指纹照常产出并持久化
      expect(readMeta(root, V).confirmed_plan?.input_fingerprint).toBe(
        confirm.plan_fingerprint,
      );
      expect(confirm.planned_operations).toBe(CHUNK_IDS.length);
    },
  );

  // 正式回归用例：规格树含 TDD（TDD 正文声明 target_file，视图节点携带该声明），
  // confirm 正常通过——锁死 TDD_TARGET_FILE_REQUIRED 的历史落差不再回归。
  it(
    "含 TDD 的合法规格树 confirm 通过（target_file 经视图节点携带）",
    { timeout: T },
    async () => {
      const { root } = makeEnv("versioning");
      const vm = new VersionManager(root);
      vm.versionCreate(V);
      await buildContentWithTdd(root);
      const committed = vm.versionCommit(V);
      expect(committed.committed).toContain("[TDD]-demo");
      // 合法树（TDD 正文已声明 target_file）confirm 通过
      const confirm = await vm.versionConfirm(V);
      expect(confirm.passed).toBe(true);
      expect(confirm.planned_operations).toBe(4);
    },
  );
});

// ---------------------------------------------------------------------------
// :TEST 1/3/4 — merge 原子性
// ---------------------------------------------------------------------------

describe("module_versioning_versioning_tests | merge 原子性", () => {
  it(
    "未 confirm → CONFIRMATION_REQUIRED；计划已过期 → CONFIRMATION_STALE，均在写入前拒绝",
    { timeout: T },
    async () => {
      const { root } = makeEnv("versioning");
      const vm = new VersionManager(root);
      vm.versionCreate(V);
      await buildContent(root);
      vm.versionCommit(V);

      // 未 confirm（无 confirmed_plan）→ CONFIRMATION_REQUIRED 零落盘
      const docsBefore = treeDigest(root.docs);
      const metaBefore = treeDigest(root.meta);
      const noPlan = await captureErr(versionMerge(root, V));
      expect((noPlan as { code?: unknown }).code).toBe("CONFIRMATION_REQUIRED");
      expectSameDigest(docsBefore, treeDigest(root.docs));
      expectSameDigest(metaBefore, treeDigest(root.meta));
      expect(
        gitTry(root.root, ["rev-parse", "--verify", `refs/tags/${V}`]),
      ).toBe(null);

      // confirm 后篡改判定输入（版本图字节）→ 指纹过期
      await vm.versionConfirm(V);
      fs.appendFileSync(
        path.join(root.meta, `specgraph-${V}.yaml`),
        "\n# tamper after confirm\n",
      );
      const docsBefore2 = treeDigest(root.docs);
      const metaBefore2 = treeDigest(root.meta);
      const stale = await captureErr(versionMerge(root, V));
      expect((stale as { code?: unknown }).code).toBe("CONFIRMATION_STALE");
      // 零落盘：docs/.meta 字节不变、无 tag 产生
      expectSameDigest(docsBefore2, treeDigest(root.docs));
      expectSameDigest(metaBefore2, treeDigest(root.meta));
      expect(
        gitTry(root.root, ["rev-parse", "--verify", `refs/tags/${V}`]),
      ).toBe(null);
    },
  );

  it(
    "执行阶段注入失败（已写入部分文件）→ docs 与 .meta 字节级回退到操作前，撤除故障后可重试成功",
    { timeout: T },
    async () => {
      const { root } = makeEnv("versioning");
      await advanceToConfirm(root);
      // 计划形态核对：计划只在版本元数据内，无独立 plan 文件
      expect(readMeta(root, V).confirmed_plan?.operations.length).toBe(
        CHUNK_IDS.length,
      );
      expect(fs.existsSync(path.join(root.meta, `plan-${V}.yaml`))).toBe(false);
      expect(fs.existsSync(path.join(root.meta, `changes-${V}.yaml`))).toBe(
        false,
      );

      // 操作前字节快照
      const docsBefore = treeDigest(root.docs);
      const metaBefore = treeDigest(root.meta);

      // 可控桩：applyPlan 逐文件原子写 docs，第 2 次落盘抛异常——此时首个文件
      // 已写入，正是「部分执行后回滚」的注入点（既覆盖回退语义，也覆盖重试语义）。
      ioFail.calls = 0;
      ioFail.failAfter = 1;
      const err = await captureErr(versionMerge(root, V));
      ioFail.failAfter = -1;
      ioFail.calls = 0;

      expect((err as { code?: unknown }).code).toBe("MERGE_ROLLBACK");
      expect((err as Error).message).toContain("applyPlan");
      expect(err).toMatchObject({ details: { effect: "rolled-back", retryable: true } });
      // 字节级回退：docs 与 .meta 与操作前逐字节一致（部分写入被清除）
      expectSameDigest(docsBefore, treeDigest(root.docs));
      expectSameDigest(metaBefore, treeDigest(root.meta));
      expect(readMeta(root, V).phase).not.toBe("merged");

      // 撤除故障 → 重试成功
      const retry = await versionMerge(root, V);
      expect(retry.plan_fingerprint).toBe(
        readMeta(root, V).confirmed_plan?.input_fingerprint,
      );
      expect(retry.tag_created).toBe(true);
      expect(
        git(root.root, ["rev-parse", "--verify", `refs/tags/${V}`]),
      ).toBe(retry.commit);
      expect(readMeta(root, V).phase).toBe("merged");
      expect(
        new IndexManager(root).loadBaseline().chunks.map((r) => r.id).sort(),
      ).toEqual([...CHUNK_IDS].sort());
    },
  );

  it(
    "短标签预占冲突使 merge 失败并恢复参与文件；移除冲突后可正常重试",
    { timeout: T },
    async () => {
      const { root } = makeEnv("versioning");
      await advanceToConfirm(root);
      const preHead = git(root.root, ["rev-parse", "HEAD"]);
      git(root.root, ["tag", V, preHead]);
      const before = managedSnapshot(root);
      const docsIndex = fs.readFileSync(path.join(root.root, ".git", "index"));
      const failed = await captureErr(versionMerge(root, V));
      expect(failed).toMatchObject({ code: "MERGE_ROLLBACK", details: { effect: "rolled-back" } });
      expect((failed as Error).message).toContain("Document tag already exists");
      expectManagedUnchanged(root, before);
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(preHead);
      expect(git(root.root, ["rev-parse", `refs/tags/${V}`])).toBe(preHead);
      expect(fs.readFileSync(path.join(root.root, ".git", "index"))).toEqual(docsIndex);
      expect(readMeta(root, V).phase).not.toBe("merged");
      git(root.root, ["tag", "-d", V]);
      const retried = await versionMerge(root, V);
      expect(retried.tag_created).toBe(true);
      expect(git(root.root, ["rev-parse", `refs/tags/${V}`])).toBe(retried.commit);
      expect(readMeta(root, V).phase).toBe("merged");
    },
  );
});

// ---------------------------------------------------------------------------
// :TEST 5 — revert 双态
// ---------------------------------------------------------------------------

describe("module_versioning_new_model_tests | revert 双态", () => {
  /** 历史字段形态必须写入文档锚点本身，不能只改当前工作区的元数据。 */
  function anchorHistoricalMeta(root: ProjectRoot, meta: unknown): string {
    saveModel(metaPathOf(root, V), meta);
    gitCommitAll(root.root, "historical binding shape");
    const anchor = git(root.root, ["rev-parse", "HEAD"]);
    git(root.root, ["tag", "-f", `ait/${V}`, anchor]);
    fs.writeFileSync(path.join(root.root, "later-docs.txt"), "later docs\n");
    gitCommitAll(root.root, "later docs");
    return anchor;
  }

  function hostSnapshot(root: ProjectRoot): {
    head: string | null; index: Buffer | null; files: Map<string, string>;
  } {
    const index = path.join(root.cwd, ".git", "index");
    return {
      head: gitTry(root.cwd, ["rev-parse", "HEAD"]),
      index: fs.existsSync(index) ? fs.readFileSync(index) : null,
      files: treeDigest(root.cwd, [".git", "project-docs"]),
    };
  }

  function expectHostUnchanged(root: ProjectRoot, before: ReturnType<typeof hostSnapshot>): void {
    const after = hostSnapshot(root);
    expect(after.head).toBe(before.head);
    expect(after.index).toEqual(before.index);
    expectSameDigest(before.files, after.files);
  }

  it.each(["missing", "null", "blank"] as const)(
    "历史宿主绑定为 %s：仅回滚 docs，宿主额外提交、暂存区、工作区与未跟踪字节不变",
    { timeout: T },
    async (shape) => {
      const { root } = makeEnv("new_model");
      const tracked = path.join(root.cwd, "host-tracked.txt");
      fs.writeFileSync(tracked, "original host\n");
      gitCommitAll(root.cwd, "original host content");
      const { vm } = await advanceToMerged(root);
      const meta = readMeta(root, V);
      const { code_base: _base, code_result: _result, revert_anchor: _anchor, ...legacy } = meta;
      const empty = shape === "blank" ? "   " : null;
      const historical = shape === "missing"
        ? { ...legacy, revert_anchor: { docs_ref: `refs/tags/ait/${V}` } }
        : { ...meta, code_base: empty, code_result: empty,
          revert_anchor: { docs_ref: `refs/tags/ait/${V}`, code_result: empty } };
      const docsAnchor = anchorHistoricalMeta(root, historical);

      fs.writeFileSync(tracked, "extra host commit\n");
      gitCommitAll(root.cwd, "extra host commit after historical docs");
      fs.writeFileSync(tracked, "staged host bytes\n");
      const added = path.join(root.cwd, "staged-new.bin");
      fs.writeFileSync(added, Buffer.from([0, 255, 1, 13, 10]));
      git(root.cwd, ["add", "--", "host-tracked.txt", "staged-new.bin"]);
      fs.writeFileSync(tracked, "unstaged host bytes\n");
      fs.writeFileSync(path.join(root.cwd, "untracked.bin"), Buffer.from([255, 0, 13, 10, 2]));
      expect(git(root.cwd, ["diff", "--cached", "--name-only"])).toContain("staged-new.bin");
      expect(git(root.cwd, ["diff", "--name-only"])).toContain("host-tracked.txt");
      const hostBefore = hostSnapshot(root);
      expect(hostBefore.head).not.toBe(meta.code_result);

      const reverted = await vm.versionRevert(V, { confirm: true });
      expect(reverted).toMatchObject({ mode: "merged", docs_anchor: docsAnchor, host_anchor: null });
      expectHostUnchanged(root, hostBefore);
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(docsAnchor);
      expect(git(root.root, ["status", "--porcelain"])).toBe("");
      expect(fs.existsSync(path.join(root.root, "later-docs.txt"))).toBe(false);
    },
  );

  it.each(["code_result", "code_base"] as const)(
    "历史宿主仅 %s 有效：跳过不可解析的优先候选，双仓达到各自锚点且 clean",
    { timeout: T },
    async (field) => {
      const { root } = makeEnv("new_model");
      const tracked = path.join(root.cwd, "host-tracked.txt");
      fs.writeFileSync(tracked, "historical host\n");
      gitCommitAll(root.cwd, "historical host content");
      const { vm, confirm } = await advanceToMerged(root);
      const hostAnchor = confirm.code_result as string;
      const bogus = "1".repeat(40);
      const meta = readMeta(root, V);
      meta.revert_anchor = { docs_ref: `refs/tags/ait/${V}`, code_result: bogus };
      meta.code_result = field === "code_result" ? hostAnchor : bogus;
      meta.code_base = field === "code_base" ? hostAnchor : null;
      const docsAnchor = anchorHistoricalMeta(root, meta);
      fs.writeFileSync(tracked, "later host\n");
      fs.writeFileSync(path.join(root.cwd, "later-host.txt"), "later host\n");
      gitCommitAll(root.cwd, "later host");

      const reverted = await vm.versionRevert(V, { confirm: true });
      expect(reverted).toMatchObject({ mode: "merged", docs_anchor: docsAnchor, host_anchor: hostAnchor });
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(docsAnchor);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(hostAnchor);
      expect(git(root.root, ["status", "--porcelain"])).toBe("");
      expect(git(root.cwd, ["status", "--porcelain"])).toBe("");
      // 检出内容按本仓 Git 换行配置解释；不是异常补偿的逐字节恢复断言。
      expect(fs.readFileSync(tracked, "utf8").replaceAll("\r\n", "\n")).toBe(
        git(root.cwd, ["show", `${hostAnchor}:host-tracked.txt`]) + "\n",
      );
      expect(fs.existsSync(path.join(root.cwd, "later-host.txt"))).toBe(false);
      expect(readMeta(root, V)[field]).toBe(hostAnchor);
    },
  );

  it("历史已声明宿主绑定但宿主 Git 缺失：预检拒绝且 docs/index/工作内容零写入", { timeout: T }, async () => {
    const { root } = makeEnv("new_model", { hostGit: false });
    const { vm } = await advanceToMerged(root);
    const meta = readMeta(root, V);
    meta.code_result = "1".repeat(40);
    anchorHistoricalMeta(root, meta);
    fs.writeFileSync(path.join(root.cwd, "untracked.bin"), Buffer.from([1, 0, 255]));
    const before = managedSnapshot(root);
    const hostBefore = hostSnapshot(root);
    const docsHead = git(root.root, ["rev-parse", "HEAD"]);
    const docsIndex = fs.readFileSync(path.join(root.root, ".git", "index"));

    await expectErrCode(vm.versionRevert(V, { confirm: true }), "REVERT_PRECHECK_FAILED");
    expectManagedUnchanged(root, before);
    expectHostUnchanged(root, hostBefore);
    expect(fs.existsSync(path.join(root.cwd, ".git"))).toBe(false);
    expect(git(root.root, ["rev-parse", "HEAD"])).toBe(docsHead);
    expect(fs.readFileSync(path.join(root.root, ".git", "index"))).toEqual(docsIndex);
  });

  it(
    "未合入版本：confirm:false 拒绝；confirm:true 物理清空工作区、索引/图/元数据与本版本 chg 文件，基线不动",
    { timeout: T },
    async () => {
      const { root } = makeEnv("new_model");
      const vm = await advanceToCommit(root);
      const changeIds = readMeta(root, V).changes;
      expect(changeIds.length).toBeGreaterThan(0);

      await expectErrCode(
        vm.versionRevert(V, { confirm: false }),
        "USAGE_ERROR",
      );

      const docsBefore = treeDigest(root.docs);
      const docsHeadBefore = git(root.root, ["rev-parse", "HEAD"]);
      const res = await vm.versionRevert(V, { confirm: true });
      expect(res).toMatchObject({
        version: V,
        reverted: true,
        mode: "unmerged",
        removed_versions: [],
      });
      // 物理清空：工作区目录 + 版本索引 / 版本图 / 版本元数据
      expect(fs.existsSync(path.join(root.root, "versions", V))).toBe(false);
      for (const name of [
        path.join("versions", `${V}.yaml`),
        `chunks-index-${V}.yaml`,
        `specgraph-${V}.yaml`,
      ]) {
        expect(fs.existsSync(path.join(root.meta, name))).toBe(false);
      }
      // 本版本产生的变更记录随之消失
      //
      // 规格落差登记（如实记录，不弱化断言）：FSD version_manager 的 versionRevert
      // 要求未合入回滚「物理清空版本工作区/索引/图/**本版本产生的变更记录**」，
      // 但 src/versioning/version-manager.ts 的 purgeVersionArtifacts 先删版本元数据
      // 再调 changeIdsOfMeta（读同一份元数据取 `changes` 列表），元数据已不在，
      // changeIds 回落为空数组，chg-*.yaml 因此全部留存 —— 本断言保持红。
      for (const changeId of changeIds) {
        expect(
          fs.existsSync(path.join(changesDirOf(root), `${changeId}.yaml`)),
        ).toBe(false);
      }
      // Python 不认识的独立文件本就不存在（revert 也不应"清理"它们）
      expect(fs.existsSync(path.join(root.meta, `plan-${V}.yaml`))).toBe(false);
      expect(fs.existsSync(path.join(root.meta, `changes-${V}.yaml`))).toBe(
        false,
      );
      // 基线不动：docs 字节与 docs 仓 HEAD 零变化
      expectSameDigest(docsBefore, treeDigest(root.docs));
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(docsHeadBefore);
    },
  );

  it(
    "旧格式 merged 历史：旧标签缺失时按保存的 docs_commit SHA 兜底",
    { timeout: T },
    async () => {
      const { root } = makeEnv("new_model");
      const { vm, merge } = await advanceToMerged(root);
      expect(merge.commit).not.toBeNull();
      const historicalAnchor = seedLegacyMergedBinding(root, V, merge.commit!);
      const docsCommit = readMeta(root, V).docs_commit as string;
      expect(typeof docsCommit).toBe("string");
      expect(historicalAnchor).not.toBe(docsCommit);
      git(root.root, ["tag", "-d", `ait/${V}`]);
      expect(
        gitTry(root.root, ["rev-parse", "--verify", `refs/tags/ait/${V}`]),
      ).toBe(null);
      // 构造偏离：docs 后续提交
      fs.writeFileSync(path.join(root.root, "later.txt"), "later\n");
      gitCommitAll(root.root, "later docs");

      const res = await vm.versionRevert(V, { confirm: true });
      // 旧标签失效后仍使用历史保存的真实 D，不猜当前 HEAD。
      expect(res.docs_anchor).toBe(docsCommit);
      expect(res.docs_anchor).not.toBe(historicalAnchor);
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(docsCommit);
      expect(git(root.root, ["status", "--porcelain"])).toBe("");
      expect(fs.existsSync(path.join(root.root, "later.txt"))).toBe(false);
    },
  );

  it(
    "merged 版本：按短标签和代码绑定回滚双仓，保留原版本记录",
    { timeout: T },
    async () => {
      const { root } = makeEnv("new_model");
      const { vm, confirm, merge } = await advanceToMerged(root);
      expect(git(root.root, ["rev-parse", `refs/tags/${V}`])).toBe(merge.commit);
      // 宿主侧无 refs/tags/ait/<v>，锚点解析走 revert_anchor.code_result → code_base；
      // confirm 已绑定 code_result，故宿主锚点可达
      expect(confirm.code_result).not.toBe(null);
      expect(readMeta(root, V).revert_anchor?.code_result).toBe(
        confirm.code_result,
      );
      // 双仓后续提交（保持 clean 以便 reset 后校验）
      fs.writeFileSync(path.join(root.root, "post-docs.txt"), "docs 后续\n");
      gitCommitAll(root.root, "post docs");
      fs.writeFileSync(path.join(root.cwd, "post-host.txt"), "host 后续\n");
      gitCommitAll(root.cwd, "post host");

      const res = await vm.versionRevert(V, { confirm: true });
      expect(res.mode).toBe("merged");
      expect(res.docs_anchor).toBe(merge.commit);
      expect(res.host_anchor).toBe(confirm.code_result);
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(merge.commit);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(confirm.code_result);
      expect(git(root.root, ["status", "--porcelain"])).toBe("");
      expect(git(root.cwd, ["status", "--porcelain"])).toBe("");
      // 双仓后续提交内容都被物理回退
      expect(fs.existsSync(path.join(root.root, "post-docs.txt"))).toBe(false);
      expect(fs.existsSync(path.join(root.cwd, "post-host.txt"))).toBe(false);
      expect(readMeta(root, V)).toMatchObject({ phase: "merged", docs_commit: null });
    },
  );

  it(
    "merged 版本：单仓 reset 失败（宿主 index.lock 占用）→ 双仓恢复操作前状态",
    { timeout: T },
    async () => {
      const { root } = makeEnv("new_model");
      const { vm, merge } = await advanceToMerged(root);
      // docs 后续提交（确保 docs reset 真实发生后才需要补偿）
      fs.writeFileSync(path.join(root.root, "later.txt"), "later\n");
      gitCommitAll(root.root, "later docs");
      const docsHeadBefore = git(root.root, ["rev-parse", "HEAD"]);
      const hostHeadBefore = git(root.cwd, ["rev-parse", "HEAD"]);
      // 宿主锚点须可解析，否则预检即拒、进不到 reset 阶段
      expect(readMeta(root, V).revert_anchor?.code_result).toBe(hostHeadBefore);
      expect(merge.commit).not.toBe(null);

      // 可控桩：占用宿主仓 index（.git/index.lock）使宿主 reset 必然失败
      const lock = path.join(root.cwd, ".git", "index.lock");
      fs.writeFileSync(lock, "");
      let err: unknown;
      try {
        err = await captureErr(vm.versionRevert(V, { confirm: true }));
      } finally {
        fs.rmSync(lock, { force: true });
      }
      expect((err as { code?: unknown }).code).toBe("REVERT_FAILED");
      // 补偿：docs 仓已恢复操作前 HEAD；宿主仓未动
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(docsHeadBefore);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(hostHeadBefore);
      // 版本身份未被回退（仍为 merged，可重试）
      expect(readMeta(root, V).phase).toBe("merged");
    },
  );

  it(
    "merged 版本：docs 锚点不可解析 → REVERT_PRECHECK_FAILED 零写入",
    { timeout: T },
    async () => {
      const { root } = makeEnv("new_model");
      const { vm } = await advanceToMerged(root);
      // 当前短标签失效，且不存在可解析的历史 SHA 兜底。
      git(root.root, ["tag", "-d", V]);
      const meta = readMeta(root, V);
      meta.docs_commit = "0".repeat(40);
      saveModel(metaPathOf(root, V), meta);
      // 宿主锚点仍可解析（code_result 未动）：docs 锚点失守即预检拒绝
      expect(readMeta(root, V).revert_anchor?.code_result).not.toBe(null);

      const docsBefore = treeDigest(root.docs);
      const metaBefore = treeDigest(root.meta);
      const managedBefore = managedSnapshot(root);
      const hostBefore = hostSnapshot(root);
      const docsIndexBefore = fs.readFileSync(path.join(root.root, ".git", "index"));
      const docsHeadBefore = git(root.root, ["rev-parse", "HEAD"]);
      const hostHeadBefore = git(root.cwd, ["rev-parse", "HEAD"]);

      const err = await captureErr(vm.versionRevert(V, { confirm: true }));
      expect((err as { code?: unknown }).code).toBe("REVERT_PRECHECK_FAILED");
      // 零写入：docs/.meta 字节、双仓 HEAD 与补偿基准零变化
      expectSameDigest(docsBefore, treeDigest(root.docs));
      expectSameDigest(metaBefore, treeDigest(root.meta));
      expectManagedUnchanged(root, managedBefore);
      expectHostUnchanged(root, hostBefore);
      expect(fs.readFileSync(path.join(root.root, ".git", "index"))).toEqual(docsIndexBefore);
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(docsHeadBefore);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(hostHeadBefore);
    },
  );

  it(
    "merged 版本：绑定但不可解析的宿主锚点 → REVERT_PRECHECK_FAILED 零写入",
    { timeout: T },
    async () => {
      const { root } = makeEnv("new_model");
      const { vm } = await advanceToMerged(root);
      // docs 锚点保持可解析（tag 在册）；把宿主锚点全改为不存在的 SHA
      const meta = readMeta(root, V);
      const bogus = "1".repeat(40);
      meta.code_base = bogus;
      meta.code_result = bogus;
      meta.revert_anchor = {
        docs_ref: `refs/tags/ait/${V}`,
        code_result: bogus,
      };
      saveModel(metaPathOf(root, V), meta);

      const metaBefore = treeDigest(root.meta);
      const before = managedSnapshot(root);
      const hostBefore = hostSnapshot(root);
      const docsIndex = fs.readFileSync(path.join(root.root, ".git", "index"));
      const docsHeadBefore = git(root.root, ["rev-parse", "HEAD"]);
      const hostHeadBefore = git(root.cwd, ["rev-parse", "HEAD"]);

      const err = await captureErr(vm.versionRevert(V, { confirm: true }));
      expect((err as { code?: unknown }).code).toBe("REVERT_PRECHECK_FAILED");
      expectSameDigest(metaBefore, treeDigest(root.meta));
      expectManagedUnchanged(root, before);
      expectHostUnchanged(root, hostBefore);
      expect(fs.readFileSync(path.join(root.root, ".git", "index"))).toEqual(docsIndex);
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(docsHeadBefore);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(hostHeadBefore);
    },
  );
});

// ---------------------------------------------------------------------------
// :TEST 6 — publish
// ---------------------------------------------------------------------------

describe("module_versioning_versioning_tests | publish", () => {
  /** 建 bare 远端 + 上游；返回 bare 路径（posix 形态）。 */
  function setupRemote(repoDir: string, name: string): string {
    const holder = mkTmp();
    const bare = path.join(holder, `${name}.git`);
    git(holder, ["init", "--bare", bare]);
    git(repoDir, ["remote", "add", "origin", bare.replace(/\\/g, "/")]);
    git(repoDir, ["push", "-u", "origin", "main"]);
    return bare;
  }

  it("验收三态：未配置真空通过 / exit=0 通过 / exit≠0 失败", () => {
    const { root } = makeEnv("versioning");
    // 未配置：真空通过，与损坏严格区分
    expect(acceptanceShow(root)).toBe(null);
    expect(runAcceptance(root)).toEqual({
      ran: false,
      passed: true,
      exitCode: null,
    });
    // 通过
    acceptanceSet(root, "exit 0");
    expect(acceptanceShow(root)).toBe("exit 0");
    expect(runAcceptance(root)).toEqual({
      ran: true,
      passed: true,
      exitCode: 0,
    });
    // 失败：exit≠0 → passed=false（错误码由调用方决定）
    acceptanceSet(root, "exit 7");
    expect(runAcceptance(root)).toEqual({
      ran: true,
      passed: false,
      exitCode: 7,
    });
  });

  it(
    "双仓预览保留远端，实际发布推进两仓和锚点标签，重复发布为空",
    { timeout: T },
    async () => {
      const { root } = makeEnv("versioning");
      const bareHost = setupRemote(root.cwd, "host-remote");
      const bareDocs = setupRemote(root.root, "docs-remote");
      // 双仓各有待推提交；docs 仓带版本锚点标签
      fs.writeFileSync(path.join(root.cwd, "feature.txt"), "host 待推\n");
      gitCommitAll(root.cwd, "host feature");
      fs.writeFileSync(path.join(root.root, "notes.txt"), "docs 待推\n");
      gitCommitAll(root.root, "docs notes");
      git(root.root, ["tag", `ait/${V}`]);
      const hostHead = git(root.cwd, ["rev-parse", "HEAD"]);
      const docsHead = git(root.root, ["rev-parse", "HEAD"]);

      const bareHostMain = gitBare(bareHost, ["rev-parse", "main"]);
      const bareDocsMain = gitBare(bareDocs, ["rev-parse", "main"]);
      const preview = await push(root, { dryRun: true });
      expect(preview.host).toMatchObject({ status: "nothing", detail: expect.stringContaining("dry-run") });
      expect(preview.host.detail).toContain("待推提交 1 个");
      expect(preview.docs).toMatchObject({ status: "nothing", detail: expect.stringContaining("dry-run") });
      expect(preview.docs.detail).toContain(`ait/${V}`);
      expect(gitBare(bareHost, ["rev-parse", "main"])).toBe(bareHostMain);
      expect(gitBare(bareDocs, ["rev-parse", "main"])).toBe(bareDocsMain);
      expect(gitBare(bareDocs, ["rev-parse", "--verify", `refs/tags/ait/${V}`])).toBeNull();

      const report = await push(root);
      expect(report.host.status).toBe("pushed");
      expect(report.host.detail).toContain("宿主仓");
      expect(report.docs.status).toBe("pushed");
      expect(report.docs.detail).toContain("文档仓");
      expect(report.docs.detail).toContain(`ait/${V}`);
      // 远端收敛：分支与锚点标签随行
      expect(gitBare(bareHost, ["rev-parse", "main"])).toBe(hostHead);
      expect(gitBare(bareDocs, ["rev-parse", "main"])).toBe(docsHead);
      expect(
        gitBare(bareDocs, ["rev-parse", "--verify", `refs/tags/ait/${V}`]),
      ).toBe(docsHead);
      // 幂等重跑：双双 nothing
      const again = await push(root);
      expect(again.host.status).toBe("nothing");
      expect(again.docs.status).toBe("nothing");
    },
  );

  it("区分无远端和已配置远端但没有上游", { timeout: T }, async () => {
    const { root } = makeEnv("versioning");
    const repositories = [root.cwd, root.root];
    for (const directory of repositories) {
      fs.writeFileSync(path.join(directory, "unpublished.txt"), "local commit\n");
      gitCommitAll(directory, "unpublished local commit");
    }
    const expectPushFailure = async (code: string) => {
      const report = await push(root);
      expect(report.host).toMatchObject({ status: "failed", detail: expect.stringContaining(code) });
      expect(report.docs).toMatchObject({ status: "failed", detail: expect.stringContaining("PUSH_PREREQUISITE_FAILED") });
    };
    await expectPushFailure("PUSH_NO_REMOTE");
    const holder = mkTmp();
    const bare = path.join(holder, "unconfigured.git");
    git(holder, ["init", "--bare", bare]);
    for (const directory of repositories) {
      git(directory, ["remote", "add", "origin", bare.replaceAll("\\", "/")]);
    }
    await expectPushFailure("PUSH_NO_UPSTREAM");
  });

  it(
    "宿主仓推送失败时跳过文档仓，文档远端分支保持原提交",
    { timeout: T },
    async () => {
      const { root } = makeEnv("versioning");
      const bareDocs = setupRemote(root.root, "docs-remote");
      const docsBefore = git(bareDocs, ["rev-parse", "refs/heads/main"]);
      fs.writeFileSync(path.join(root.root, "notes.txt"), "docs 待推\n");
      gitCommitAll(root.root, "docs notes");

      const report = await push(root);
      expect(report.host.status).toBe("failed");
      expect(report.host.detail).toContain("PUSH_NO_REMOTE");
      expect(report.docs.status).toBe("failed");
      expect(report.docs.detail).toContain("PUSH_PREREQUISITE_FAILED");
      expect(gitBare(bareDocs, ["rev-parse", "refs/heads/main"])).toBe(docsBefore);
    },
  );

  it(
    "宿主非 git 仓 → not_applicable 标明，只发文档仓",
    { timeout: T },
    async () => {
      const { root } = makeEnv("versioning", { hostGit: false });
      const bareDocs = setupRemote(root.root, "docs-remote");
      fs.writeFileSync(path.join(root.root, "notes.txt"), "docs 待推\n");
      gitCommitAll(root.root, "docs notes");
      const docsHead = git(root.root, ["rev-parse", "HEAD"]);

      const report = await push(root);
      expect(report.host.status).toBe("not_applicable");
      expect(report.host.detail).toContain("非 git 仓");
      expect(report.docs.status).toBe("pushed");
      expect(gitBare(bareDocs, ["rev-parse", "main"])).toBe(docsHead);
    },
  );
});

// ---------------------------------------------------------------------------
// :TEST 5/7 — backfill-tags（幂等补齐已合入版本的 docs 锚点标签）
// ---------------------------------------------------------------------------
//
// 显式旧格式夹具保留 SHA/backfill 兼容。当前 merge 的单 D/短标签在前组验证。
// 判定顺序（version_manager 实现逻辑 §7）：非 git 宿主 → 无 anchor →
// tag 已存在 → 无 docs_commit → 以 docs_commit 重建。故 no_docs_commit 用例
// 必须先删掉标签，否则会先命中 tag_present。

describe("module_versioning_version_readview_tests | backfill-tags", () => {
  it(
    "缺标签 → 以 docs_commit 补建 ait/<v>，记入 backfilled，不改写版本元数据",
    { timeout: T },
    async () => {
      const { root } = makeEnv("readview");
      const { vm, merge } = await advanceToMerged(root);
      const historicalAnchor = seedLegacyMergedBinding(root, V, merge.commit!);
      const docsCommit = readMeta(root, V).docs_commit as string;
      expect(typeof docsCommit).toBe("string");
      expect(docsCommit).not.toBe(historicalAnchor);

      // 抹掉标签 → 进入 backfill 的补建分支
      git(root.root, ["tag", "-d", `ait/${V}`]);
      expect(
        gitTry(root.root, ["rev-parse", "--verify", `refs/tags/ait/${V}`]),
      ).toBe(null);
      const metaBefore = treeDigest(root.meta);

      const res = vm.backfillRevertTags();
      expect(res.git).toBe("committed");
      expect(res.backfilled).toEqual([V]);
      expect(res.skipped).toEqual([]);
      // 旧标签按历史保存的 docs_commit 补建，不改历史记录。
      expect(
        git(root.root, ["rev-parse", "--verify", `refs/tags/ait/${V}`]),
      ).toBe(docsCommit);
      expect(vm.backfillRevertTags()).toEqual({
        git: "committed", backfilled: [], skipped: [{ version: V, reason: "tag_present" }],
      });
      expect(git(root.root, ["rev-parse", `refs/tags/ait/${V}`])).toBe(docsCommit);
      expectSameDigest(metaBefore, treeDigest(root.meta));
    },
  );

  it(
    "标签已存在 → skipped(tag_present)，既有标签不被移动",
    { timeout: T },
    async () => {
      const { root } = makeEnv("readview");
      const { vm, merge } = await advanceToMerged(root);
      const historicalAnchor = seedLegacyMergedBinding(root, V, merge.commit!);
      expect(
        git(root.root, ["rev-parse", `refs/tags/ait/${V}`]),
      ).toBe(historicalAnchor);

      const res = vm.backfillRevertTags();
      expect(res.git).toBe("committed");
      expect(res.backfilled).toEqual([]);
      expect(res.skipped).toEqual([{ version: V, reason: "tag_present" }]);
      // 标签原样保留（非 -f 重建，不指向 docs_commit）
      expect(git(root.root, ["rev-parse", `refs/tags/ait/${V}`])).toBe(
        historicalAnchor,
      );
    },
  );

  it("历史元数据先识别缺提交，再识别缺锚点", { timeout: T }, async () => {
    const { root } = makeEnv("readview");
    const { vm, merge } = await advanceToMerged(root);
    seedLegacyMergedBinding(root, V, merge.commit!);
    const tag = `ait/${V}`;
    git(root.root, ["tag", "-d", tag]);
    const meta = readMeta(root, V);
    expect(meta.revert_anchor?.docs_ref).toBe("refs/tags/" + tag);
    meta.docs_commit = null;
    saveModel(metaPathOf(root, V), meta);
    expect(vm.backfillRevertTags()).toEqual({
      git: "committed", backfilled: [], skipped: [{ version: V, reason: "no_docs_commit" }],
    });
    expect(gitTry(root.root, ["rev-parse", "--verify", "refs/tags/" + tag])).toBeNull();
    meta.revert_anchor = null;
    saveModel(metaPathOf(root, V), meta);
    expect(vm.backfillRevertTags()).toEqual({
      git: "committed", backfilled: [], skipped: [{ version: V, reason: "no_anchor" }],
    });
  });

  it(
    "非 git 宿主（docs 非仓）→ git=unavailable，不报错",
    { timeout: T },
    async () => {
      // docs 非 git 仓时，宿主仓也必须非 git：isGitRepo(root.root) 走
      // `git rev-parse --git-dir`，会向上级目录探测，父目录是宿主 git 仓时
      // project-docs 会被判为「仓内子目录」而非非 git 宿主。
      const { root } = makeEnv("readview", { docsGit: false, hostGit: false });
      const res = new VersionManager(root).backfillRevertTags();
      expect(res).toEqual({ backfilled: [], skipped: [], git: "unavailable" });
    },
  );

});

// ---------------------------------------------------------------------------
// 读取诊断（version workspace 取 chunk 正文的三类根因，不得混同）
// ---------------------------------------------------------------------------
//
// `chunkContent`（version-manager 内部）只读一次工作区文件再按文本解析，三种
// 根因的分界是**解析是否成功**，不是「有没有拿到正文」：
//   文件不存在                  → MERGE_SOURCE_MISSING
//   文件存在但其中无该 chunk    → MERGE_SOURCE_MISSING
//   文件存在但解析失败（重复 id）→ CHUNK_PARSE_ERROR（带 file 与 line）
// 第三条错在 parseText 里抛 ChunkParseError，调用方不得吞成 null 再报「源缺失」。
// 三者都发生在 buildReconciliation（confirm 第 ④ 步）之前对文档的读取上，
// 故均属零落盘拒绝：confirmed_plan 不写、docs 与 .meta 字节不变。

/** 版本工作区里某索引条目对应的文档绝对路径（`file` 不含扩展名）。 */
function workspaceDocPath(root: ProjectRoot, file: string): string {
  return path.join(root.root, "versions", V, `${file}.md`);
}

/**
 * 构造「同一文档内重复 chunk id」的正文：原文档的 header + 原样的 chunk 块，
 * 再追加一份目标 chunk 块。第二个 @id 注释因此落在可预测的行上，
 * 用于核对 CHUNK_PARSE_ERROR 携带的 `line`。
 */
function duplicateChunkText(original: string, chunkId: string): string {
  const marker = `<!-- @id:${chunkId} -->`;
  const at = original.indexOf(marker);
  expect(at).toBeGreaterThanOrEqual(0);
  const header = original.slice(0, at).replace(/\n+$/, "");
  const chunk = original.slice(at).replace(/\n+$/, "");
  const text = [header, "", chunk, "", chunk].join("\n");
  // 第二个 id 注释所在行（1 基）即解析报错行
  const secondAt = text.lastIndexOf(marker);
  const line = text.slice(0, secondAt).split("\n").length;
  return text.endsWith("\n") ? text : `${text}\n`;
}

/** 从文档中移除某个 chunk 块（其余内容原样保留，不引入重复 id）。 */
function dropChunkText(original: string, chunkId: string): string {
  const marker = `<!-- @id:${chunkId} -->`;
  const at = original.indexOf(marker);
  expect(at).toBeGreaterThanOrEqual(0);
  const rest = original.slice(at + marker.length);
  const next = rest.search(/^\s*<!--\s*@id:/m);
  const end = next === -1 ? original.length : at + marker.length + next;
  return original.slice(0, at) + original.slice(end);
}

describe("module_versioning_version_readview_tests | 读取诊断", () => {
  const openCommittedWorkspace = committedFixture("readview", advanceToCommit);

  it(
    "版本工作区文档重复 chunk id → CHUNK_PARSE_ERROR，带文件与行号，零落盘",
    { timeout: T },
    async () => {
      const root = await openCommittedWorkspace();
      const vm = new VersionManager(root);
      const entry = new IndexManager(root)
        .loadVersionIndex(V)
        .chunks.find((c) => c.id === "[PRD]-demo");
      expect(entry).toBeDefined();
      const doc = workspaceDocPath(root, entry?.file as string);
      expect(fs.existsSync(doc)).toBe(true);

      // 前置对照：同一文件在此之前可正常读出该 chunk（损坏点唯一）
      const original = fs.readFileSync(doc, "utf-8");
      expect(original).toContain("<!-- @id:[PRD]-demo -->");
      const broken = duplicateChunkText(original, "[PRD]-demo");
      expect(broken.split("<!-- @id:[PRD]-demo -->").length - 1).toBe(2);
      const firstMarkerAt = broken.indexOf("<!-- @id:[PRD]-demo -->");
      const expectedLine = broken
        .slice(0, broken.lastIndexOf("<!-- @id:[PRD]-demo -->"))
        .split("\n").length;
      const firstLine = broken.slice(0, firstMarkerAt).split("\n").length;
      expect(expectedLine).toBeGreaterThan(firstLine);

      fs.writeFileSync(doc, broken);

      const docsBefore = treeDigest(root.docs);
      const metaBefore = treeDigest(root.meta);
      const err = await captureErr(vm.versionConfirm(V));

      // 根因一：文档解析错误（不是源缺失）
      expect((err as { code?: unknown }).code).toBe("CHUNK_PARSE_ERROR");
      expect((err as { code?: unknown }).code).not.toBe("MERGE_SOURCE_MISSING");
      expect((err as { code?: unknown }).code).not.toBe("MERGE_TARGET_MISSING");
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).toBe("ChunkParseError");
      // 带文件（相对版本工作区根的 posix 路径）与行号：`line` 指向重复出现处，
      // 消息里另注明首个出现位置
      expect((err as { file?: unknown }).file).toBe(`${entry?.file}.md`);
      expect((err as { line?: unknown }).line).toBe(expectedLine);
      expect((err as Error).message).toContain("[PRD]-demo");
      expect((err as Error).message).toContain("重复 chunk id");
      expect((err as Error).message).toContain(`首个出现于第 ${firstLine} 行`);

      // 零落盘：docs/.meta 逐字节不变、confirmed_plan 未写
      expectSameDigest(docsBefore, treeDigest(root.docs));
      expectSameDigest(metaBefore, treeDigest(root.meta));
      expect(readMeta(root, V).confirmed_plan ?? null).toBe(null);

      // merge 入口同源读取同样拒绝（计划从未产出，进不到执行阶段）
      const mergeErr = await captureErr(versionMerge(root, V));
      expect((mergeErr as { code?: unknown }).code).toBe(
        "CONFIRMATION_REQUIRED",
      );
    },
  );

  it(
    "版本工作区文件缺失 / 文件内无该 chunk → MERGE_SOURCE_MISSING（不报解析错误）",
    { timeout: T },
    async () => {
      // 文件缺失
      {
        const root = await openCommittedWorkspace();
        const vm = new VersionManager(root);
        const entry = new IndexManager(root)
          .loadVersionIndex(V)
          .chunks.find((c) => c.id === "[PRD]-demo");
        const doc = workspaceDocPath(root, entry?.file as string);
        expect(fs.existsSync(doc)).toBe(true);
        fs.rmSync(doc);

        const docsBefore = treeDigest(root.docs);
        const metaBefore = treeDigest(root.meta);
        const err = await captureErr(vm.versionConfirm(V));
        expect((err as { code?: unknown }).code).toBe("MERGE_SOURCE_MISSING");
        expect((err as { code?: unknown }).code).not.toBe("CHUNK_PARSE_ERROR");
        expect((err as Error).message).toContain("[PRD]-demo");
        expectSameDigest(docsBefore, treeDigest(root.docs));
        expectSameDigest(metaBefore, treeDigest(root.meta));
        expect(readMeta(root, V).confirmed_plan ?? null).toBe(null);
      }
      // 文件存在但其中无该 chunk
      {
        const root = await openCommittedWorkspace();
        const vm = new VersionManager(root);
        const entry = new IndexManager(root)
          .loadVersionIndex(V)
          .chunks.find((c) => c.id === "[PRD]-demo");
        const doc = workspaceDocPath(root, entry?.file as string);
        const original = fs.readFileSync(doc, "utf-8");
        // 去掉该 chunk 块：文件仍可解析（无重复 id），只是不含目标 chunk
        fs.writeFileSync(doc, dropChunkText(original, "[PRD]-demo"));
        expect(fs.readFileSync(doc, "utf-8")).not.toContain(
          "<!-- @id:[PRD]-demo -->",
        );

        const before = managedSnapshot(root);
        const err = await captureErr(vm.versionConfirm(V));
        expect((err as { code?: unknown }).code).toBe("MERGE_SOURCE_MISSING");
        expect((err as { code?: unknown }).code).not.toBe("CHUNK_PARSE_ERROR");
        expect((err as { line?: unknown }).line).toBeUndefined();
        expectManagedUnchanged(root, before);
        expect(readMeta(root, V).confirmed_plan ?? null).toBe(null);
      }
      // 索引记录指向的工作区文件根本不存在（非本版本正常写路径产生的条目）
      {
        const root = await openCommittedWorkspace();
        const vm = new VersionManager(root);
        const im = new IndexManager(root);
        const index = im.loadVersionIndex(V);
        const entry = index.chunks.find((c) => c.id === "[PRD]-demo");
        expect(entry).toBeDefined();
        index.chunks.push({
          ...(entry as NonNullable<typeof entry>),
          id: "[PRD]-ghost",
          file: "prd/[PRD]-ghost",
          state: "committed",
        });
        im.saveVersionIndex(index);
        expect(
          fs.existsSync(workspaceDocPath(root, "prd/[PRD]-ghost")),
        ).toBe(false);

        const before = managedSnapshot(root);
        const err = await captureErr(vm.versionConfirm(V));
        expect((err as { code?: unknown }).code).toBe("MERGE_SOURCE_MISSING");
        expect((err as { code?: unknown }).code).not.toBe("CHUNK_PARSE_ERROR");
        expect((err as Error).message).toContain("[PRD]-ghost");
        expectManagedUnchanged(root, before);
        expect(readMeta(root, V).confirmed_plan ?? null).toBe(null);
      }
    },
  );

  it(
    "三类根因不混同：只有文档解析失败报 CHUNK_PARSE_ERROR，缺失一律 MERGE_SOURCE_MISSING，健康路径照常通过",
    { timeout: T },
    async () => {
      // 上面的独立工作区已逐项断言错误分类；这里只确认未注入故障的同一初态。
      const root = await openCommittedWorkspace();
      const confirm = await new VersionManager(root).versionConfirm(V);
      expect(confirm).toMatchObject({ passed: true, planned_operations: CHUNK_IDS.length });
    },
  );
});

// ---------------------------------------------------------------------------
// override 冲突门禁（改名的写时放行、confirm 拒绝、合并安全）
// ---------------------------------------------------------------------------
//
// 两条规则（与 Python `_assert_no_override_conflicts` 同规则）只在版本记录的
// `id`/`overrides`/`action` 上判定，与文档正文无关：
//   MODIFY_RENAME_COLLISION —— modify 且 id≠overrides 且 id 已存在于基线；
//   DUPLICATE_OVERRIDES_TARGET —— 两条 modify/delete 记录的有效目标
//   `overrides ?? id` 相同且持有者不同。
// 二者均属 confirm 门禁（buildReconciliation 与 versionConfirm 同源判定），
// **create 不拦截**：写时只记下 overrides，冲突要到 confirm 组合全局视图时才可见。

/** 冲突门禁用例的基线版本（先合入，作为 v0.4 的比对基准）。 */
const OVERRIDE_BASE = "v0.1";

const SEED_PRD_DEMO = PRD_DOC;
const SEED_FSD_DEMO = FSD_DOC;
const SEED_PRD_NEW = PRD_DOC.replaceAll("[PRD]-demo", "[PRD]-new").replaceAll("demo", "new");
const SEED_FSD_NEW = FSD_DOC.replaceAll("[FSD]-demo", "[FSD]-new").replaceAll("demo", "new");

/** 合法 PRD 需求夹具，供正文完整性回归使用。 */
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

/** 根改名种子树：[PRD]-demo→[FSD]-demo 与 [PRD]-new→[FSD]-new。 */
async function buildSeedContent(root: ProjectRoot): Promise<void> {
  const mgr = new NewModelManager(root);
  await mgr.createDocument("prd", "[PRD]-demo", {
    content: SEED_PRD_DEMO,
    skipContext: true,
  });
  await mgr.createDocument("prd", "[PRD]-new", {
    content: SEED_PRD_NEW,
    skipContext: true,
  });
  mgr.confirmLayer("prd");
  await mgr.createDocument("fsd", "[FSD]-demo", {
    content: SEED_FSD_DEMO,
    parent: "[PRD]-demo",
    skipContext: true,
  });
  await mgr.createDocument("fsd", "[FSD]-new", {
    content: SEED_FSD_NEW,
    parent: "[PRD]-new",
    skipContext: true,
  });
  mgr.confirmLayer("fsd");
}

/**
 * 合入种子基线版本：基线因此含 `[PRD]-demo`、`[PRD]-new`、
 * `[FSD]-demo`、`[FSD]-new`，以及两条 PRD 根 → FSD 根的 derives 边。
 *
 * 基线必须经真实 merge 落成——override 冲突判定读的是**基线索引**
 * （`.meta/chunks-index.yaml`），手写 docs 而不重建索引会让判定落空。
 */
async function seedOverrideBaseline(root: ProjectRoot): Promise<void> {
  const vm = new VersionManager(root);
  vm.versionCreate(OVERRIDE_BASE);
  await buildSeedContent(root);
  // 两层冻结已提交本层条目，此处无剩余 working 条目（COMMIT_EMPTY 是正确结果）
  const commitErr = await captureErr(
    Promise.resolve().then(() => vm.versionCommit(OVERRIDE_BASE)),
  );
  expect((commitErr as { code?: unknown }).code).toBe("COMMIT_EMPTY");
  await vm.versionConfirm(OVERRIDE_BASE);
  await versionMerge(root, OVERRIDE_BASE);
}

/** 基线索引中的 chunk id（判定输入，非持久化形态断言）。 */
function baselineIds(root: ProjectRoot): string[] {
  return new IndexManager(root)
    .loadBaseline()
    .chunks.map((r) => r.id)
    .sort();
}

/** `prd create` 的冲突用例公共参数：显式 modify + overrides，跳过讨论上下文。 */
function prdOverrideArgs(
  id: string,
  overrides: string,
  content: string,
): string[] {
  return [
    "prd",
    "create",
    id,
    "--action",
    "modify",
    "--overrides",
    overrides,
    "--content",
    content,
    "--skip-context",
  ];
}

describe("governance_current_impact_obligations | override 冲突门禁", () => {
  it(
    "基线含 [PRD]-new：prd create [PRD]-new --overrides [PRD]-demo 成功（create 不拦截），version confirm 拒绝 MODIFY_RENAME_COLLISION 且 docs/.meta 零落盘",
    { timeout: T },
    async () => {
      const { root } = makeEnv("governance");
      await seedOverrideBaseline(root);
      // 前置：基线确实含新 id 与改名源
      expect(baselineIds(root)).toEqual([
        "[FSD]-demo",
        "[FSD]-new",
        "[PRD]-demo",
        "[PRD]-new",
      ]);

      const vm = new VersionManager(root);
      vm.versionCreate(V);

      // create 不拦截：写时只记 overrides，不判全局冲突
      const written = await dispatchOk(
        root.cwd,
        prdOverrideArgs(
          "[PRD]-new",
          "[PRD]-demo",
          SEED_PRD_NEW,
        ),
      );
      expect(written["mode"]).toBe("written");
      expect(written["id"]).toBe("[PRD]-new");
      // 版本索引记下了改名意图（id 与 overrides 不同）
      const created = new IndexManager(root)
        .loadVersionIndex(V)
        .chunks.find((r) => r.id === "[PRD]-new");
      expect(created?.action).toBe("modify");
      expect(created?.overrides).toBe("[PRD]-demo");

      // 提交后进入 confirm 判定输入
      const committed = vm.versionCommit(V);
      expect(committed.committed).toEqual(["[PRD]-new"]);

      // confirm：override 冲突门禁以自身 code 拒绝（不泛化为 INVARIANT_VIOLATION）
      const docsBefore = treeDigest(root.docs);
      const metaBefore = treeDigest(root.meta);
      const headBefore = git(root.cwd, ["rev-parse", "HEAD"]);
      const err = await captureErr(vm.versionConfirm(V));
      expect((err as { code?: unknown }).code).toBe("MODIFY_RENAME_COLLISION");
      expect((err as Error).message).toContain("[PRD]-new");
      expect((err as Error).message).toContain("[PRD]-demo");

      // 零落盘：docs 与 .meta 逐字节不变（confirmed_plan 未写、code_result 未绑定）
      expectSameDigest(docsBefore, treeDigest(root.docs));
      expectSameDigest(metaBefore, treeDigest(root.meta));
      expect(readMeta(root, V).confirmed_plan ?? null).toBe(null);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(headBefore);
      // 不存在 Python 不认识的独立计划文件
      expect(fs.existsSync(path.join(root.meta, `plan-${V}.yaml`))).toBe(false);
    },
  );

  it(
    "两条 modify 记录以不同 id 指向同一 override 目标：version confirm 拒绝 DUPLICATE_OVERRIDES_TARGET 且零落盘",
    { timeout: T },
    async () => {
      const { root } = makeEnv("governance");
      await seedOverrideBaseline(root);

      const vm = new VersionManager(root);
      vm.versionCreate(V);
      // 两条记录同持 [PRD]-demo 为有效目标（overrides 相同、持有者不同）
      await dispatchOk(
        root.cwd,
        prdOverrideArgs(
          "[PRD]-renamed",
          "[PRD]-demo",
          PRD_DOC.replaceAll("[PRD]-demo", "[PRD]-renamed"),
        ),
      );
      await dispatchOk(
        root.cwd,
        prdOverrideArgs(
          "[PRD]-other",
          "[PRD]-demo",
          PRD_DOC.replaceAll("[PRD]-demo", "[PRD]-other"),
        ),
      );
      const committed = vm.versionCommit(V);
      expect(committed.committed).toEqual([
        "[PRD]-renamed",
        "[PRD]-other",
      ]);

      const docsBefore = treeDigest(root.docs);
      const metaBefore = treeDigest(root.meta);
      const err = await captureErr(vm.versionConfirm(V));
      expect((err as { code?: unknown }).code).toBe(
        "DUPLICATE_OVERRIDES_TARGET",
      );
      expect((err as Error).message).toContain("[PRD]-demo");
      // 零落盘
      expectSameDigest(docsBefore, treeDigest(root.docs));
      expectSameDigest(metaBefore, treeDigest(root.meta));
      expect(readMeta(root, V).confirmed_plan ?? null).toBe(null);
    },
  );

  it(
    "合法改名（基线不含新 id）：version confirm 通过，计划中该操作指向原名（不误报冲突）",
    { timeout: T },
    async () => {
      const { root } = makeEnv("governance");
      await seedOverrideBaseline(root);
      // 前置：新 id 不在基线，改名源在基线
      expect(baselineIds(root)).not.toContain("[PRD]-renamed");
      expect(baselineIds(root)).toContain("[PRD]-demo");

      const vm = new VersionManager(root);
      vm.versionCreate(V);
      await dispatchOk(
        root.cwd,
        prdOverrideArgs(
          "[PRD]-renamed",
          "[PRD]-demo",
          PRD_DOC.replaceAll("[PRD]-demo", "[PRD]-renamed"),
        ).concat(["--file", "[PRD]-demo.md"]),
      );
      const committed = vm.versionCommit(V);
      expect(committed.committed).toEqual(["[PRD]-renamed"]);

      const confirm = await vm.versionConfirm(V);
      expect(confirm.passed).toBe(true);
      expect(confirm.planned_operations).toBe(1);

      const plan = readMeta(root, V).confirmed_plan;
      expect(plan?.operations.length).toBe(1);
      const [op] = plan?.operations ?? [];
      // 基线不含新 id → 不误报冲突；改名不产生重复 @id
      expect(op?.chunk_id).toBe("[PRD]-renamed");
      // 根改名保留 modify；目标为基线中的原根。
      expect(op?.action).toBe("modify");
      expect(op?.target_id).toBe("[PRD]-demo");
      // 目标文件取基线条目的 file（改名落在同一文档里）
      expect(op?.file).toBe("prd/[PRD]-demo");
    },
  );
});


// ---------------------------------------------------------------------------
// v0.10 — 真实交付/回执、确认指纹、正文与原始图门禁
// ---------------------------------------------------------------------------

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

/** 每次经真实命令取得背景并逐层冻结，生成路径不使用 skip-context。 */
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

describe("module_versioning_versioning_tests | 生成回执门禁", () => {
  it.each([false, true])("缺回执（prepare=%s）：report 报告且允许确认，block 零落盘拒绝", { timeout: T }, async (prepared) => {
    const { root } = makeEnv("versioning");
    const vm = await buildGenerationVersion(root);
    if (prepared) deliverGeneration(root);
    writeDemoArtifact(root);
    const report = await vm.versionConfirm(V);
    expect(report.generation_receipts).toMatchObject({ enforcement: "report", passed: true });
    expect(report.generation_receipts.findings).toEqual([
      expect.objectContaining({ code: "GENERATION_RECEIPT_MISSING", tdd_root: "[TDD]-demo", target_file: "src/demo.ts" }),
    ]);
    const confirmedPlan = readMeta(root, V).confirmed_plan;
    writeLocalConfig(root.meta, { generation_receipts: { enforcement: "block" } });
    const before = managedSnapshot(root);
    const rejected = await dispatchIn(root.cwd, ["version", "confirm", V]);
    expect(rejected).toMatchObject({ ok: false, code: "GENERATION_RECEIPTS_FAILED" });
    expectManagedUnchanged(root, before);
    expect(readMeta(root, V).confirmed_plan).toEqual(confirmedPlan);
  });

  it("纯文档版本在 block 下通过；非 Git 宿主如实返回空绑定", { timeout: T }, async () => {
    const { root } = makeEnv("versioning", { hostGit: false });
    const vm = await advanceToCommit(root);
    writeLocalConfig(root.meta, { generation_receipts: { enforcement: "block" } });
    const confirmed = await vm.versionConfirm(V);
    expect(confirmed.generation_receipts).toEqual({ enforcement: "block", passed: true, findings: [] });
    expect(confirmed.code_result).toBeNull();
    const merged = await versionMerge(root, V);
    expect(merged.generation_receipts.findings).toEqual([]);
    expect(readMeta(root, V).code_result).toBeNull();
  });

  it("有效回执仍受验收失败约束；无 Git 也不伪造制品提交", { timeout: T }, async () => {
    const { root } = makeEnv("versioning", { hostGit: false });
    const { vm } = await generatedVersion(root);
    const confirmed = await vm.versionConfirm(V);
    expect(confirmed.generation_receipts.findings).toEqual([]);
    expect(confirmed.code_result).toBeNull();
    const repeated = await vm.versionConfirm(V);
    expect(repeated.plan_fingerprint).toBe(confirmed.plan_fingerprint);
    acceptanceSet(root, "exit 7");
    const before = managedSnapshot(root);
    await expectErrCode(vm.versionConfirm(V), "ACCEPTANCE_FAILED");
    expectManagedUnchanged(root, before);
  });

  it.each(["artifact", "same-bundle", "new-receipt", "policy"] as const)(
    "确认后 %s 改变使 merge 过期，重新交付登记确认后可合入", { timeout: T }, async (change) => {
      const { root } = makeEnv("versioning");
      const { vm } = await generatedVersion(root);
      // 目标已存在时再交付，以便后续验证字节完全相同的 bundle 也有新的交付身份。
      const stable = deliverGeneration(root);
      registerReceipt(root, stable);
      const confirmed = await vm.versionConfirm(V);
      if (change === "artifact") writeDemoArtifact(root, "export const value = 2;\n");
      if (change === "same-bundle" || change === "new-receipt") {
        const newer = deliverGeneration(root);
        expect(newer.sha256).toBe(stable.sha256);
        expect(newer.generation_token).not.toBe(stable.generation_token);
        if (change === "new-receipt") registerReceipt(root, newer);
      }
      if (change === "policy") {
        writeLocalConfig(root.meta, { generation_receipts: { enforcement: "report" } });
      }
      const before = managedSnapshot(root);
      await expectErrCode(versionMerge(root, V), "CONFIRMATION_STALE");
      expectManagedUnchanged(root, before);
      expect(readMeta(root, V).confirmed_plan?.input_fingerprint).toBe(confirmed.plan_fingerprint);

      const fresh = deliverGeneration(root);
      writeDemoArtifact(root, "export const value = 3;\n");
      registerReceipt(root, fresh);
      const reconfirmed = await vm.versionConfirm(V);
      expect(reconfirmed.plan_fingerprint).not.toBe(confirmed.plan_fingerprint);
      const merged = await versionMerge(root, V);
      expect(merged.generation_receipts.findings).toEqual([]);
      expect(readMeta(root, V).phase).toBe("merged");
      expectThrowCode(() => registerGenerationReceipt(root, { generation_token: fresh.generation_token }), "GENERATION_TOKEN_STALE");
    },
  );

  it.each(["block", "report"] as const)("验收命令改写目标后按最终字节核验回执（%s）", { timeout: T }, async (enforcement) => {
    const { root } = makeEnv("versioning");
    const { vm } = await generatedVersion(root);
    writeLocalConfig(root.meta, { generation_receipts: { enforcement } });
    writeLocalConfig(root.meta, { acceptanceCommand: 'node -e "require(\'node:fs\').appendFileSync(\'src/demo.ts\', \'// acceptance\\n\')"' });
    const before = managedSnapshot(root);
    if (enforcement === "block") {
      await expectErrCode(vm.versionConfirm(V), "GENERATION_RECEIPTS_FAILED");
      expectManagedUnchanged(root, before);
      expect(readMeta(root, V).confirmed_plan).toBeNull();
    } else {
      const confirmed = await vm.versionConfirm(V);
      expect(confirmed.generation_receipts.findings).toEqual([
        expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", target_file: "src/demo.ts" }),
      ]);
      // 没有新的输入变化即可执行已确认计划，证明指纹来自验收后的实际字节。
      const merged = await versionMerge(root, V);
      expect(merged.plan_fingerprint).toBe(confirmed.plan_fingerprint);
      expect(merged.generation_receipts.findings).toEqual(confirmed.generation_receipts.findings);
    }
    expect(fs.readFileSync(path.join(root.cwd, "src/demo.ts"), "utf8")).toContain("// acceptance");
  });

  it("绑定落盘前注入失败时完整恢复 generation，保留凭证并可重试", { timeout: T }, async () => {
    const { root } = makeEnv("versioning");
    const { vm, delivery } = await generatedVersion(root);
    await vm.versionConfirm(V);
    const generation = readMeta(root, V).generation;
    const before = managedSnapshot(root);
    ioFail.failBindings = true;
    let error: unknown;
    try {
      error = await captureErr(versionMerge(root, V));
    } finally {
      ioFail.failBindings = false;
    }
    expect(error).toMatchObject({ code: "MERGE_ROLLBACK" });
    expect((error as Error).message).toContain("绑定元数据落盘失败");
    expectManagedUnchanged(root, before);
    expect(readMeta(root, V).generation).toEqual(generation);
    registerReceipt(root, delivery);
    expect((await versionMerge(root, V)).generation_receipts.findings).toEqual([]);
  });

  it.each(["layer", "version"] as const)("%s 返工后旧 token/receipt 失效，重建后只接受新交付", { timeout: T }, async (scope) => {
    const { root } = makeEnv("versioning");
    const { vm, delivery } = await generatedVersion(root);
    await vm.versionConfirm(V);
    if (scope === "layer") {
      await dispatchOk(root.cwd, ["tdd", "revert"]);
      expect(readMeta(root, V).generation).toBeNull();
      await dispatchOk(root.cwd, ["tdd", "confirm"]);
    } else {
      await vm.versionRevert(V, { confirm: true });
      await buildGenerationVersion(root);
    }
    expect(readMeta(root, V).confirmed_plan).toBeNull();
    const before = managedSnapshot(root);
    expectThrowCode(() => registerGenerationReceipt(root, { generation_token: delivery.generation_token }), "GENERATION_TOKEN_STALE");
    expectManagedUnchanged(root, before);
    await expectErrCode(new VersionManager(root).versionConfirm(V), "GENERATION_RECEIPTS_FAILED");
    const fresh = deliverGeneration(root);
    expect(fresh.generation_token).not.toBe(delivery.generation_token);
    writeDemoArtifact(root);
    registerReceipt(root, fresh);
    expect((await new VersionManager(root).versionConfirm(V)).generation_receipts.findings).toEqual([]);
  });
});

const CONTENT_CORRUPTIONS = [
  { name: "target_file 与已提交正文不一致", file: "tdd/[TDD]-demo", code: "SPEC_CONTENT_MISMATCH", mutate: (text: string) => text.replace("src/demo.ts", "src/other.ts") },
  { name: "PRD 用户故事缺失", file: "prd/[PRD]-demo", code: "PRD_REQUIREMENT_CONTRACT_VIOLATION", mutate: (text: string) => text.replace("**用户故事:**", "需求说明：") },
  { name: "PRD 关系注释残留", file: "prd/[PRD]-demo", code: "MARKDOWN_CONTAINS_RELATION", mutate: (text: string) => text + "\n<!-- @ref:[PRD]-demo -->\n" },
  { name: "FSD 已持久化声明残留", file: "fsd/[FSD]-demo", code: "MARKDOWN_CONTAINS_RELATION", mutate: (text: string) => text + "\n" + ["```yaml", 'depends_on: ["[FSD]-ghost"]', "```"].join("\n") },
  { name: "声明 chunk 缺失", file: "tdd/[TDD]-demo", code: "MERGE_SOURCE_MISSING", mutate: (text: string) => dropChunkText(text, "[TDD]-demo") },
  { name: "文档重复 id 解析失败", file: "tdd/[TDD]-demo", code: "CHUNK_PARSE_ERROR", mutate: (text: string) => duplicateChunkText(text, "[TDD]-demo") },
  { name: "旁路添加未登记 chunk", file: "prd/[PRD]-demo", code: "SPEC_CONTENT_MISMATCH", mutate: (text: string) => text + "\n\n" + seedRequirement("[PRD]-demo:unmanaged", "未登记需求") },
];

describe("governance_current_impact_obligations | 实际正文门禁", () => {
  const openWorkspace = committedFixture("governance", buildGenerationVersion);

  for (const gate of ["confirm", "merge"] as const) {
    it.each(CONTENT_CORRUPTIONS)(gate + " 拒绝 $name 且受管目录零落盘", { timeout: T }, async ({ file, code, mutate }) => {
      const root = await openWorkspace(gate);
      const vm = new VersionManager(root);
      const doc = workspaceDocPath(root, file);
      fs.writeFileSync(doc, mutate(fs.readFileSync(doc, "utf8")));
      const before = managedSnapshot(root);
      const error = await captureErr(gate === "confirm" ? vm.versionConfirm(V) : versionMerge(root, V));
      expect(error).toMatchObject({ code });
      if (code === "CHUNK_PARSE_ERROR") {
        expect(error).toMatchObject({ file: file + ".md", line: expect.any(Number) });
      } else {
        expect((error as Error).message.replaceAll("\\", "/")).toContain(file);
      }
      expectManagedUnchanged(root, before);
    });
  }
});

async function versionOverBaseline(root: ProjectRoot): Promise<VersionManager> {
  await seedOverrideBaseline(root);
  const vm = new VersionManager(root);
  vm.versionCreate(V);
  await createWithContext(root, "prd", "[PRD]-demo", PRD_DOC.replace("demo 概述文本。", "demo 新版本概述。"), ["--action", "modify"]);
  await dispatchOk(root.cwd, ["prd", "confirm"]);
  return vm;
}

describe("governance_current_impact_obligations | 原始图端点门禁", () => {
  const openWorkspace = committedFixture("governance", versionOverBaseline);

  for (const gate of ["confirm", "merge"] as const) {
    for (const side of ["baseline", "version"] as const) {
      it.each([false, true])(gate + " 拒绝 " + side + " 原始图悬空边（双端缺失=%s）且零落盘", { timeout: T }, async (bothMissing) => {
        const root = await openWorkspace(gate);
        const vm = new VersionManager(root);
        const store = new SpecGraphStore(root);
        const graph = store.load(side === "baseline" ? undefined : V);
        const known = store.load(V).specs.find((spec) => spec.chunk_id === "[PRD]-demo");
        expect(known).toBeDefined();
        graph.edges.push({
          src: bothMissing ? "spec:prd:" + V + ":[PRD]-ghost" : known!.uri,
          dst: "spec:fsd:" + V + ":[FSD]-ghost",
          rel: "derives", weight: 1,
          metadata: { source: "new-model-cli" },
        });
        saveModel(path.join(root.meta, side === "baseline" ? "specgraph.yaml" : "specgraph-" + V + ".yaml"), graph);
        const before = managedSnapshot(root);
        const error = await captureErr(gate === "confirm" ? vm.versionConfirm(V) : versionMerge(root, V));
        expect(error).toMatchObject({ code: "INVARIANT_VIOLATION" });
        expect((error as Error).message).toContain("MISSING_ENDPOINT");
        expect((error as Error).message).toContain("[FSD]-ghost");
        expectManagedUnchanged(root, before);
      });
    }
  }

  it("合法跨 baseline/version URI 仍通过 confirm 与 merge", { timeout: T }, async () => {
    const root = await openWorkspace();
    const vm = new VersionManager(root);
    const store = new SpecGraphStore(root);
    const graph = store.load(V);
    const prd = graph.specs.find((spec) => spec.chunk_id === "[PRD]-demo")!;
    const fsd = store.load().specs.find((spec) => spec.chunk_id === "[FSD]-demo")!;
    graph.edges.push({ src: prd.uri, dst: fsd.uri, rel: "derives", weight: 1, metadata: { source: "new-model-cli" } });
    saveModel(path.join(root.meta, "specgraph-" + V + ".yaml"), graph);
    expect((await vm.versionConfirm(V)).passed).toBe(true);
    expect((await versionMerge(root, V)).merged_chunks).toContain("[PRD]-demo");
  });
});


// ---------------------------------------------------------------------------
// v0.11 — 连续迭代基线隔离与既有治理策略
// ---------------------------------------------------------------------------

function expectBaselineLifecycleClean(root: ProjectRoot): void {
  const baseline = new SpecGraphStore(root).load();
  expect(baseline.specs.length).toBeGreaterThan(0);
  for (const node of baseline.specs) {
    for (const field of ["state", "action", "commit_id", "fsd_declaration_overrides"]) {
      expect(node.metadata).not.toHaveProperty(field);
    }
  }
}

/** 只在第一轮 merge 后取一次预期；所有第二轮操作共用该字节基准。 */
async function exerciseSecondRoundIsolation(
  root: ProjectRoot,
  version: string,
  docs: { prdId: string; prd: string; fsdId: string; fsd: string; tddId: string; tdd: string },
): Promise<void> {
  expectBaselineLifecycleClean(root);
  const baselineDocs = treeDigest(root.docs);
  const baselineNames = ["chunks-index.yaml", "specgraph.yaml"];
  const baselineMeta = fileDigests(root.meta, baselineNames);
  const history = metaHistoryDigests(root.meta);
  const unchanged = (): void => {
    expectSameDigest(baselineDocs, treeDigest(root.docs));
    expectSameDigest(baselineMeta, fileDigests(root.meta, baselineNames));
    expectSameDigest(history, fileDigests(root.meta, [...history.keys()]));
  };
  const command = async (args: string[]): Promise<Record<string, unknown>> => {
    const result = await dispatchOk(root.cwd, args);
    unchanged();
    return result;
  };
  await command(["version", "create", version]);
  await createWithContext(root, "prd", docs.prdId, docs.prd + "\n\n第二轮概述。", ["--action", "modify"]);
  unchanged();
  await command(["prd", "confirm"]);
  await command(["prd", "revert"]);
  await createWithContext(root, "prd", docs.prdId, docs.prd + "\n\n第二轮返工后的概述。", ["--action", "modify"]);
  unchanged();
  await command(["prd", "confirm"]);
  await createWithContext(root, "fsd", docs.fsdId, docs.fsd + "\n\n第二轮能力说明。", ["--action", "modify"]);
  unchanged();
  await command(["fsd", "confirm"]);
  const tddOptions = ["--parent", docs.fsdId, "--action", "modify"];
  await createWithContext(root, "tdd", docs.tddId, docs.tdd + "\n\n第二轮实现说明。", tddOptions);
  unchanged();
  const committed = await command(["version", "commit", version]);
  expect(committed["committed"]).toContain(docs.tddId);
  await command(["tdd", "confirm"]);
  await command(["tdd", "revert"]);
  await createWithContext(root, "tdd", docs.tddId, docs.tdd + "\n\n第二轮返工后的实现说明。", tddOptions);
  unchanged();
  await command(["tdd", "confirm"]);
  const confirmed = await command(["version", "confirm", version]);
  expect(confirmed["passed"]).toBe(true);
  expect(confirmed["plan_fingerprint"]).toMatch(/^[0-9a-f]{64}$/);
  await command(["version", "revert", version, "--confirm"]);
  expect(fs.existsSync(path.join(root.root, "versions", version))).toBe(false);
  expectSameDigest(history, metaHistoryDigests(root.meta));
}

/** 第一轮真实合入带 TDD 的基线，再开启只修改 PRD 的纯文档版本。 */
async function documentVersionOverTddBaseline(root: ProjectRoot): Promise<VersionManager> {
  const vm = await buildGenerationVersion(root);
  writeDemoArtifact(root);
  await vm.versionConfirm(V);
  await versionMerge(root, V);
  await dispatchOk(root.cwd, ["version", "create", "v0.5"]);
  await createWithContext(root, "prd", "[PRD]-demo", PRD_DOC + "\n\n纯文档更新。", ["--action", "modify"]);
  await dispatchOk(root.cwd, ["prd", "confirm"]);
  expect(new IndexManager(root).loadVersionIndex("v0.5").chunks.map((chunk) => chunk.id)).toEqual(["[PRD]-demo"]);
  return vm;
}

describe("module_versioning_new_model_tests | 连续两轮基线字节隔离", () => {
  it("第一轮 merge 清理生命周期；第二轮逐层写入、confirm、返工、commit 与未合入 revert 均不改基线或历史", { timeout: T }, async () => {
    const { root } = makeEnv("new_model");
    const vm = await buildGenerationVersion(root);
    writeDemoArtifact(root);
    await vm.versionConfirm(V);
    const graphName = "specgraph-" + V + ".yaml";
    const versionGraph = fileDigests(root.meta, [graphName]);
    await versionMerge(root, V);
    expectSameDigest(versionGraph, fileDigests(root.meta, [graphName]));
    await exerciseSecondRoundIsolation(root, "v0.5", {
      prdId: "[PRD]-demo", prd: PRD_DOC,
      fsdId: "[FSD]-demo:implementation", fsd: FSD_LEAF_DOC,
      tddId: "[TDD]-demo", tdd: TDD_DOC,
    });
  });
});

describe("governance_current_impact_obligations | 既有治理策略的版本门禁", () => {
  it.each(["confirm", "merge"] as const)("纯文档版本 %s 仍阻断缺失的基线制品，零提交且受管目录零落盘", { timeout: T }, async (gate) => {
    const { root } = makeEnv("governance");
    const vm = await documentVersionOverTddBaseline(root);
    writeLocalConfig(root.meta, {
      target_file_existence: { enforcement: "block" },
      generation_receipts: { enforcement: "block" },
    });
    if (gate === "merge") {
      const confirmed = await vm.versionConfirm("v0.5");
      expect(confirmed.warnings).toEqual([]);
      expect(confirmed.generation_receipts).toEqual({ enforcement: "block", passed: true, findings: [] });
    }
    fs.rmSync(path.join(root.cwd, "src/demo.ts"));
    const before = managedSnapshot(root);
    const heads = [root.cwd, root.root].map((dir) => git(dir, ["rev-parse", "HEAD"]));
    const error = await captureErr(gate === "confirm" ? vm.versionConfirm("v0.5") : versionMerge(root, "v0.5"));
    expect(error).toMatchObject({ code: "INVARIANT_VIOLATION" });
    expect((error as Error).message).toContain("TDD_TARGET_FILE_MISSING");
    expect((error as Error).message).toContain("[TDD]-demo");
    expect((error as Error).message).toContain("src/demo.ts");
    expectManagedUnchanged(root, before);
    expect([root.cwd, root.root].map((dir) => git(dir, ["rev-parse", "HEAD"]))).toEqual(heads);
  });

  it("确认后删除本版制品仍报计划过期，并保留缺失制品的治理定位", { timeout: T }, async () => {
    const { root } = makeEnv("governance");
    const { vm } = await generatedVersion(root);
    writeLocalConfig(root.meta, { target_file_existence: { enforcement: "block" } });
    const confirmed = await vm.versionConfirm(V);
    fs.rmSync(path.join(root.cwd, "src/demo.ts"));
    const before = managedSnapshot(root);
    const heads = [root.cwd, root.root].map((dir) => git(dir, ["rev-parse", "HEAD"]));
    const error = await captureErr(versionMerge(root, V));
    expect(error).toMatchObject({ code: "CONFIRMATION_STALE" });
    expect((error as Error).message).toContain("TDD_TARGET_FILE_MISSING");
    expect((error as Error).message).toContain("[TDD]-demo");
    expect((error as Error).message).toContain("src/demo.ts");
    expectManagedUnchanged(root, before);
    expect(readMeta(root, V).confirmed_plan?.input_fingerprint).toBe(confirmed.plan_fingerprint);
    expect([root.cwd, root.root].map((dir) => git(dir, ["rev-parse", "HEAD"]))).toEqual(heads);
  });

  it("warn 在 confirm/merge 返回相同定位，纯文档回执豁免且未配 scope 的非 Git 宿主可用", { timeout: T }, async () => {
    const { root } = makeEnv("governance", { hostGit: false });
    const vm = await documentVersionOverTddBaseline(root);
    writeLocalConfig(root.meta, {
      target_file_existence: { enforcement: "warn" },
      generation_receipts: { enforcement: "block" },
    });
    fs.rmSync(path.join(root.cwd, "src/demo.ts"));
    const confirmed = await vm.versionConfirm("v0.5");
    expect(confirmed.warnings).toEqual([expect.objectContaining({
      code: "TDD_TARGET_FILE_MISSING", chunkId: "[TDD]-demo", file: "tdd/[TDD]-demo",
      targetFile: "src/demo.ts", enforcement: "warn",
    })]);
    expect(confirmed.generation_receipts).toEqual({ enforcement: "block", passed: true, findings: [] });
    expect(confirmed.code_result).toBeNull();
    const merged = await versionMerge(root, "v0.5");
    expect(merged.warnings).toEqual(confirmed.warnings);
    expect(merged.generation_receipts).toEqual(confirmed.generation_receipts);
    expect(readMeta(root, "v0.5").code_result).toBeNull();
    expect(fs.existsSync(path.join(root.cwd, ".git"))).toBe(false);
  });

  it("验收成功但删除基线制品时按最终事实阻断，不能提交宿主或保存确认计划", { timeout: T }, async () => {
    const { root } = makeEnv("governance");
    const vm = await documentVersionOverTddBaseline(root);
    writeLocalConfig(root.meta, { target_file_existence: { enforcement: "block" } });
    acceptanceSet(root, 'node -e "require(\'node:fs\').unlinkSync(\'src/demo.ts\')"');
    const before = managedSnapshot(root);
    const heads = [root.cwd, root.root].map((dir) => git(dir, ["rev-parse", "HEAD"]));
    const error = await captureErr(vm.versionConfirm("v0.5"));
    expect(error).toMatchObject({ code: "INVARIANT_VIOLATION" });
    expect((error as Error).message).toContain("TDD_TARGET_FILE_MISSING");
    expect(fs.existsSync(path.join(root.cwd, "src/demo.ts"))).toBe(false);
    expectManagedUnchanged(root, before);
    expect(readMeta(root, "v0.5").confirmed_plan).toBeNull();
    expect([root.cwd, root.root].map((dir) => git(dir, ["rev-parse", "HEAD"]))).toEqual(heads);
  });

  it.each([
    { target_file_existence: { enforcement: "report" } },
    { artifact_scopes: { tests: { parent_suffix: "TEST", enforcement: "block" } } },
    { derives_residue: { enforcement: "ignore" } },
  ])("坏治理配置拒绝且零落盘：%j", { timeout: T }, async (policy) => {
    const { root } = makeEnv("governance", { hostGit: false });
    const vm = await advanceToCommit(root);
    writeLocalConfig(root.meta, policy);
    const before = managedSnapshot(root);
    await expectErrCode(vm.versionConfirm(V), "CONFIG_UNREADABLE");
    expectManagedUnchanged(root, before);
  });

  it.each(["UNCOVERED_ARTIFACT", "TEST_SPLIT_UNCOVERED", "DERIVES_RESIDUE"] as const)(
    "旧治理 %s 在 block 拒绝，改为 warn 后可确认并合入", { timeout: T }, async (code) => {
      const { root } = makeEnv("governance");
      const vm = new VersionManager(root);
      vm.versionCreate(V);
      await createWithContext(root, "prd", "[PRD]-demo", PRD_DOC + "\n\n" + seedRequirement("[PRD]-demo:behavior", "demo 制品"));
      await dispatchOk(root.cwd, ["prd", "confirm"]);
      const leaf = code === "TEST_SPLIT_UNCOVERED"
        ? FSD_LEAF_DOC.replaceAll(":implementation", ":TEST")
        : FSD_LEAF_DOC + (code === "DERIVES_RESIDUE" ? "\n\n满足 [PRD]-demo:behavior。" : "");
      await createWithContext(root, "fsd", "[FSD]-demo", FSD_DOC + "\n\n" + leaf, ["--parent", "[PRD]-demo"]);
      await dispatchOk(root.cwd, ["fsd", "confirm"]);
      const configurePolicy = (enforcement: "block" | "warn") => writeLocalConfig(root.meta, code === "DERIVES_RESIDUE"
        ? { derives_residue: { enforcement } }
        : { artifact_scopes: { tests: { parent_suffix: ":TEST", enforcement } } });
      if (code === "UNCOVERED_ARTIFACT") {
        fs.mkdirSync(path.join(root.cwd, "tests"));
        fs.writeFileSync(path.join(root.cwd, "tests/unmanaged.test.ts"), "export {};\n");
        git(root.cwd, ["add", "--", "tests/unmanaged.test.ts"]);
      }
      configurePolicy("block");
      const before = managedSnapshot(root);
      const hostHead = git(root.cwd, ["rev-parse", "HEAD"]);
      const error = await captureErr(vm.versionConfirm(V));
      expect(error).toMatchObject({ code: "INVARIANT_VIOLATION" });
      expect((error as Error).message).toContain(code);
      expectManagedUnchanged(root, before);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(hostHead);

      configurePolicy("warn");
      const confirmed = await vm.versionConfirm(V);
      expect(confirmed.warnings).toEqual([expect.objectContaining({ code, enforcement: "warn" })]);
      expect((await versionMerge(root, V)).warnings).toEqual(confirmed.warnings);
    },
  );

  it.each(["existence", "scope", "path-exemption", "node-exemption", "derives"] as const)(
    "确认后 %s 策略变化使计划过期，重新确认后可合入", { timeout: T }, async (change) => {
      const { root } = makeEnv("governance");
      const vm = await advanceToCommit(root);
      const scopes = { tests: { parent_suffix: ":TEST", enforcement: "warn", exempt_paths: [] as string[], exempt_test_splits: [] as string[] } };
      writeLocalConfig(root.meta, {
        artifact_scopes: scopes, target_file_existence: { enforcement: "warn" }, derives_residue: { enforcement: "warn" },
      });
      const confirmed = await vm.versionConfirm(V);
      expect(confirmed.warnings).toEqual([]);
      expect((await vm.versionConfirm(V)).plan_fingerprint).toBe(confirmed.plan_fingerprint);
      if (change === "existence") writeLocalConfig(root.meta, { target_file_existence: { enforcement: "block" } });
      if (change === "derives") writeLocalConfig(root.meta, { derives_residue: { enforcement: "block" } });
      if (change === "scope") scopes.tests.enforcement = "block";
      if (change === "path-exemption") scopes.tests.exempt_paths.push("tests/future.test.ts");
      if (change === "node-exemption") scopes.tests.exempt_test_splits.push("[FSD]-demo:TEST");
      if (["scope", "path-exemption", "node-exemption"].includes(change)) writeLocalConfig(root.meta, { artifact_scopes: scopes });
      const before = managedSnapshot(root);
      const heads = [root.cwd, root.root].map((dir) => git(dir, ["rev-parse", "HEAD"]));
      await expectErrCode(versionMerge(root, V), "CONFIRMATION_STALE");
      expectManagedUnchanged(root, before);
      expect([root.cwd, root.root].map((dir) => git(dir, ["rev-parse", "HEAD"]))).toEqual(heads);
      expect(readMeta(root, V).confirmed_plan?.input_fingerprint).toBe(confirmed.plan_fingerprint);
      const refreshed = await vm.versionConfirm(V);
      expect(refreshed.plan_fingerprint).not.toBe(confirmed.plan_fingerprint);
      expect((await versionMerge(root, V)).warnings).toEqual([]);
    },
  );
});

// [TDD]-versioning_tests v0.5 — 接管 Python 版 ait 已管理仓库（:TEST 7/8）。

/** AIT_CORPUS_DIRS（";" 分隔的 .meta 目录或 project-docs 目录列表）。 */
function corpusProjectDocs(): { configured: string[]; existing: string[]; missing: string[] } {
  const raw = process.env["AIT_CORPUS_DIRS"];
  const configured =
    raw !== undefined && raw.trim() !== ""
      ? raw
          .split(";")
          .map((item) => item.trim())
          .filter((item) => item !== "")
      : [];
  const existing: string[] = [];
  const missing: string[] = [];
  for (const item of configured) {
    const normalized = path.resolve(item);
    const dir = path.basename(normalized) === ".meta" ? path.dirname(normalized) : normalized;
    if (fs.existsSync(path.join(dir, "docs")) && fs.existsSync(path.join(dir, ".meta"))) {
      if (!existing.includes(dir)) existing.push(dir);
    } else {
      missing.push(item);
    }
  }
  return { configured, existing, missing };
}

/** 先规范化并校验每个现存路径组件；链接/junction 不得借真实路径绕过词法边界。 */
function checkedCorpusPath(root: string, candidate: string, allowMissing = false): string {
  const normalizedRoot = path.resolve(root);
  const target = path.resolve(normalizedRoot, candidate);
  const relative = path.relative(normalizedRoot, target);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) {
    throw new Error(`语料路径越界：${candidate}（根目录 ${normalizedRoot}）`);
  }
  let current = path.parse(target).root;
  for (const component of target.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") return target;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`语料路径不能包含链接：${current}`);
  }
  return target;
}

/** 复制只写 mkTmp 创建的目录；不解引用链接，也不把嵌套工作区当成依赖复制。 */
function copyCorpusEntry(source: string, target: string, base: string, dependencies = false): void {
  if (!ownedFixtureRoots.has(path.resolve(base))) throw new Error(`副本不属于 mkTmp：${base}`);
  checkedCorpusPath(base, target, true);
  checkedCorpusPath(path.parse(source).root, source);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, {
    recursive: true, dereference: false, force: false, errorOnExist: true,
    filter: (entry) => {
      const stat = fs.lstatSync(entry);
      if (stat.isSymbolicLink()) throw new Error(`语料复制拒绝链接：${entry}`);
      if (dependencies && stat.isDirectory() && [".git", "project-docs"].includes(path.basename(entry))) {
        throw new Error(`语料依赖包含完整工作区，不能复制：${entry}`);
      }
      return true;
    },
  });
}

/** safe.directory 只作用于本条只读命令，绝不修改全局 Git 配置。 */
function sourceGit(source: string, args: string[]): string {
  return git(source, ["-c", `safe.directory=${source.replaceAll("\\", "/")}`, ...args]);
}

function assertPortableCorpusGit(repo: string): void {
  const gitDir = checkedCorpusPath(repo, ".git");
  if (!fs.statSync(gitDir).isDirectory()) {
    throw new Error(`语料 Git 必须是独立目录，不能引用源 worktree：${gitDir}`);
  }
  for (const name of ["commondir", "objects/info/alternates", "config.worktree"]) {
    if (fs.existsSync(path.join(gitDir, name))) throw new Error(`语料 Git 含外部工作区引用：${gitDir}/${name}`);
  }
  const config = sourceGit(repo, ["config", "--local", "--list"]);
  if (/^(?:core\.(?:worktree|hookspath)|include[^=]*\.path)=/im.test(config) || /^core\.fsmonitor=(?!false$)/im.test(config)) {
    throw new Error(`语料 Git 配置依赖外部路径，无法安全复制：${gitDir}/config`);
  }
  const hooks = path.join(gitDir, "hooks");
  if (fs.existsSync(hooks) && fs.readdirSync(hooks).some((name) => !name.endsWith(".sample"))) {
    throw new Error(`语料含自定义 Git hook，不能在隔离验收中执行源脚本：${hooks}`);
  }
  expect(path.resolve(sourceGit(repo, ["rev-parse", "--show-toplevel"]))).toBe(path.resolve(repo));
}

/** 保留 docs 全历史、宿主真实 index/config 与工程文件，声明但被忽略的制品另行复制。 */
function copyProjectDocsWithGit(src: string, base: string): string {
  const destination = path.resolve(base);
  if (!ownedFixtureRoots.has(destination)) throw new Error(`副本不属于 mkTmp：${base}`);
  checkedCorpusPath(destination, destination);
  if (fs.readdirSync(destination).length !== 0) throw new Error(`语料副本目标必须为空：${destination}`);
  const sourceDocs = checkedCorpusPath(path.parse(path.resolve(src)).root, path.resolve(src));
  if (path.basename(sourceDocs) !== "project-docs") throw new Error(`语料必须指向 project-docs：${sourceDocs}`);
  const sourceRoot = path.dirname(sourceDocs);
  assertPortableCorpusGit(sourceDocs);
  const hasHostGit = fs.existsSync(path.join(sourceRoot, ".git"));
  if (hasHostGit) assertPortableCorpusGit(sourceRoot);
  const tracked = hasHostGit ? sourceGit(sourceRoot, ["ls-files", "-z"]).split("\0").filter(Boolean) : [];
  const dst = path.join(destination, "project-docs");
  copyCorpusEntry(sourceDocs, dst, destination);
  const root = resolveProjectRoot(destination);
  const config = loadConfig(root.meta);
  const scopes = config["artifact_scopes"] as Record<string, unknown> | undefined;
  const acceptance = acceptanceShow(root);
  if (!hasHostGit && (acceptance !== null || (scopes !== undefined && Object.keys(scopes).length > 0))) {
    throw new Error(`语料验收环境无法还原真实跟踪清单：宿主 Git 缺失（${sourceRoot}）`);
  }
  if (acceptance?.replaceAll("\\", "/").toLowerCase().includes(sourceRoot.replaceAll("\\", "/").toLowerCase())) {
    throw new Error(`语料验收命令引用源项目绝对路径，拒绝在源路径执行：${acceptance}`);
  }

  const files = new Set(tracked);
  const views = [combinedView(root)];
  for (const version of new IndexManager(root).listVersions()) {
    const meta = readMeta(root, version);
    if (meta.merged_at === null && meta.phase !== "merged") views.push(combinedView(root, version));
  }
  for (const view of views) {
    for (const node of view.nodes.values()) {
      if (typeof node.target_file === "string") files.add(node.target_file);
    }
  }
  const copied = new Set<string>();
  for (const relative of files) {
    const source = checkedCorpusPath(sourceRoot, relative, true);
    const within = path.relative(sourceRoot, source);
    if ([".git", "project-docs", "node_modules"].includes(within.split(path.sep)[0]!)) {
      throw new Error(`语料宿主制品落入保留目录：${relative}`);
    }
    // 源仓中已删除的制品保持缺失；真正的存在性门禁仍由原治理配置判定。
    if (!fs.existsSync(source)) continue;
    if (!fs.statSync(source).isFile()) throw new Error(`语料跟踪项不是普通文件：${source}`);
    const key = process.platform === "win32" ? within.toLowerCase() : within;
    if (copied.has(key)) continue;
    copyCorpusEntry(source, path.join(destination, within), destination);
    copied.add(key);
  }
  if (hasHostGit) copyCorpusEntry(path.join(sourceRoot, ".git"), path.join(destination, ".git"), destination);

  const packageFile = path.join(destination, "package.json");
  const modules = checkedCorpusPath(sourceRoot, "node_modules", true);
  if (acceptance !== null && fs.existsSync(packageFile)) {
    const manifest = JSON.parse(fs.readFileSync(packageFile, "utf8")) as {
      dependencies?: Record<string, string>; devDependencies?: Record<string, string>;
    };
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
      const dependency = checkedCorpusPath(modules, name, true);
      if (!fs.existsSync(dependency)) {
        throw new Error(`语料验收依赖缺失：${name}（${dependency}）；无法在隔离副本执行原命令 ${acceptance}`);
      }
    }
  }
  if (fs.existsSync(modules)) copyCorpusEntry(modules, path.join(destination, "node_modules"), destination, true);
  expect(acceptanceShow(root)).toBe(acceptance);
  if (hasHostGit) expect(git(destination, ["ls-files", "-z"]).split("\0").filter(Boolean)).toEqual(tracked);
  return dst;
}

describe("module_versioning_migration_reopen_tests | 语料副本隔离", () => {
  it("保留两仓历史、工程跟踪与忽略制品，原验收在复制的依赖上运行且子进程不继承语料目录", { timeout: T }, async () => {
    const { root: source } = makeEnv("migration_reopen");
    fs.appendFileSync(path.join(source.cwd, ".gitignore"), "node_modules/\nsrc/demo.ts\nacceptance.json\n");
    fs.writeFileSync(path.join(source.cwd, "package.json"), JSON.stringify({
      name: "corpus-fixture", dependencies: { "fixture-dependency": "1.0.0" },
    }));
    const dependency = path.join(source.cwd, "node_modules", "fixture-dependency");
    fs.mkdirSync(dependency, { recursive: true });
    fs.writeFileSync(path.join(dependency, "package.json"), JSON.stringify({ name: "fixture-dependency", main: "index.cjs" }));
    fs.writeFileSync(path.join(dependency, "index.cjs"), "module.exports = 42;\n");
    fs.writeFileSync(path.join(source.cwd, "fixture-acceptance.cjs"), [
      "const fs = require('node:fs');",
      "if (require('fixture-dependency') !== 42) throw Error('dependency unavailable');",
      "if (!fs.readFileSync('src/demo.ts', 'utf8').includes('value')) throw Error('ignored artifact missing');",
      "if (process.env.AIT_CORPUS_DIRS) throw Error('recursive corpus discovery');",
      "fs.writeFileSync('acceptance.json', JSON.stringify({cwd: process.cwd(), corpus: process.env.AIT_CORPUS_DIRS ?? null}));",
    ].join("\n"));
    const vm = await buildGenerationVersion(source);
    writeDemoArtifact(source);
    await vm.versionConfirm(V);
    await versionMerge(source, V);
    acceptanceSet(source, "node fixture-acceptance.cjs");
    const sourceBefore = treeDigest(source.cwd);
    const tracked = git(source.cwd, ["ls-files", "-z"]);
    expect(tracked).toContain("fixture-acceptance.cjs");
    expect(tracked).not.toContain("src/demo.ts");
    const base = mkTmp();
    copyProjectDocsWithGit(source.root, base);
    const copied = resolveProjectRoot(base);
    expect(git(copied.cwd, ["rev-parse", "HEAD"])).toBe(git(source.cwd, ["rev-parse", "HEAD"]));
    expect(git(copied.root, ["show-ref", "--tags"])).toBe(git(source.root, ["show-ref", "--tags"]));
    expectSameDigest(treeDigest(path.join(source.root, ".git")), treeDigest(path.join(copied.root, ".git")));
    expectSameDigest(treeDigest(path.join(source.cwd, ".git")), treeDigest(path.join(copied.cwd, ".git")));
    expect(git(copied.cwd, ["ls-files", "-z"])).toBe(tracked);
    expect(fs.readFileSync(path.join(copied.cwd, "src/demo.ts"))).toEqual(fs.readFileSync(path.join(source.cwd, "src/demo.ts")));
    expect(acceptanceShow(copied)).toBe("node fixture-acceptance.cjs");
    const previous = process.env["AIT_CORPUS_DIRS"];
    process.env["AIT_CORPUS_DIRS"] = source.root;
    try {
      expect(runAcceptance(copied)).toEqual({ ran: true, passed: true, exitCode: 0 });
      expect(process.env["AIT_CORPUS_DIRS"]).toBe(source.root);
    } finally {
      if (previous === undefined) delete process.env["AIT_CORPUS_DIRS"];
      else process.env["AIT_CORPUS_DIRS"] = previous;
    }
    expect(JSON.parse(fs.readFileSync(path.join(base, "acceptance.json"), "utf8"))).toEqual({ cwd: base, corpus: null });
    fs.writeFileSync(path.join(base, "node_modules", "fixture-dependency", "index.cjs"), "module.exports = 0;\n");
    expectSameDigest(sourceBefore, treeDigest(source.cwd));
  });

  it("验收依赖缺失明确诊断，不执行源项目验收", { timeout: T }, () => {
    const { root: source } = makeEnv("migration_reopen");
    fs.writeFileSync(path.join(source.cwd, "package.json"), JSON.stringify({ dependencies: { "missing-corpus-dependency": "1.0.0" } }));
    gitCommitAll(source.cwd, "corpus manifest");
    acceptanceSet(source, "node must-run-only-in-copy.cjs");
    const before = treeDigest(source.cwd);
    expect(() => copyProjectDocsWithGit(source.root, mkTmp())).toThrow(/语料验收依赖缺失：missing-corpus-dependency/);
    expectSameDigest(before, treeDigest(source.cwd));
  });

  it("复制前拒绝越界、链接与非 mkTmp 目标", () => {
    const base = mkTmp();
    const outside = mkTmp();
    fs.writeFileSync(path.join(outside, "sentinel.txt"), "unchanged\n");
    const before = treeDigest(outside);
    expect(() => checkedCorpusPath(base, path.join("..", path.basename(outside), "sentinel.txt"))).toThrow(/越界/);
    const link = path.join(base, "linked");
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    expect(() => checkedCorpusPath(base, path.join(link, "sentinel.txt"))).toThrow(/链接/);
    expect(() => copyCorpusEntry(link, path.join(base, "copied"), base)).toThrow(/链接/);
    expect(() => copyProjectDocsWithGit(outside, path.join(base, "unowned"))).toThrow(/不属于 mkTmp/);
    expectSameDigest(before, treeDigest(outside));
  });
});

/**
 * `.meta` 历史持久化文件的字节摘要：`versions/*.yaml`、`changes/*.yaml`、
 * `chunks-index-v*.yaml`、`specgraph-v*.yaml`（:TEST 8 的历史只读核对面）。
 */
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

/** `.meta/changes/` 下现有最大变更记录编号（Python 语料已有上千条）。 */
function maxChangeNumber(meta: string): number {
  const dir = path.join(meta, "changes");
  if (!fs.existsSync(dir)) return 0;
  let max = 0;
  for (const name of fs.readdirSync(dir)) {
    const m = /^chg-(\d+)\.yaml$/.exec(name);
    if (m === null) continue;
    max = Math.max(max, Number(m[1]));
  }
  return max;
}

const TAKEOVER_VERSION = "v9.9";

/**
 * 接管探针内容按**语料自身的 PRD 根 id** 参数化：AIT-project 语料根为 `[PRD]-ait`，
 * ait-core 自身语料根为 `[PRD]-ait-core`——硬编码其一会让另一套语料失败。
 * 需求 split 名两套语料一致（`<根>:chunk_versioning` 均存在）。
 */
function takeoverDocs(rootId: string, fsdRootId: string): {
  requirementId: string;
  fsdSplitId: string;
  tddId: string;
  prdRequirement: string;
  prdRoot: string;
  fsdSplit: string;
  tdd: string;
} {
  const requirementId = `${rootId}:takeover_probe`;
  const fsdSplitId = `${fsdRootId}:takeover_probe`;
  const tddId = "[TDD]-takeover_probe";
  const derivesFrom = requirementId;
  return {
    requirementId,
    fsdSplitId,
    tddId,
    /** 新 PRD 需求 chunk：须含 用户故事 行与带编号条目的验收标准小节。 */
    prdRequirement: [
      `<!-- @id:${requirementId} -->`,
      "## 需求：接管验证探针",
      "",
      "### 功能描述",
      "在 Python 版 ait 管理过的仓库上验证 ait-core 接管路径。",
      "",
      "**用户故事:** 作为维护者，我希望在既有 project-docs 上继续开新版本，以便免迁移接管。",
      "",
      "#### 验收标准",
      "",
      "1. WHEN 新版本进入接管流程 THEN 系统 SHALL 支持创建、提交、确认与合入。",
      "2. WHEN 新版本合入完成 THEN 系统 SHALL 保持既有历史文件逐字节不变。",
    ].join("\n"),
    /** 既有 PRD 根 chunk 的 modify 内容（modify 根 chunk 与本层新增同批提交）。 */
    prdRoot: [
      `<!-- @id:${rootId} -->`,
      "## ait 产品 PRD",
      "",
      "### 概述",
      "接管验证在 PRD 根追加的概述行。",
      "",
      "### 范围",
      "接管验证追加的范围说明。",
      "",
      "### 目标与度量",
      "新版本全流程成功，历史文件哈希不变。",
      "",
      "### 反向要求",
      "- 不改写已合入版本。",
    ].join("\n"),
    /** 新 FSD split：derives 自已有 PRD 需求 split（声明块由创建方解析后剥离建边）。 */
    fsdSplit: [
      `<!-- @id:${fsdSplitId} -->`,
      "## takeover_probe 能力 split",
      "",
      "### 功能描述",
      "接管验证探针的域内分解。",
      "",
      "### 能力契约",
      "接收新版本操作，返回合入结果与历史文件一致性。",
      "",
      "### 反向要求",
      "- 不承载历史版本数据的改写。",
      "",
      "```yaml",
      `derives: ["${derivesFrom}"]`,
      "```",
      "",
      "### 分解视图",
      "- takeover_probe 叶：探针用例与逐字节核对面",
    ].join("\n"),
    /** 新 TDD：target_file 指向语料中未占用的路径。 */
    tdd: [
      `<!-- @id:${tddId} -->`,
      "## takeover_probe TDD",
      "",
      "```yaml",
      "target_file: src/takeover_probe.ts",
      "```",
      "",
      "### 技术栈",
      "TypeScript（ESM, strict），Node >= 22；vitest。",
      "",
      "### 实现约束",
      "只读语料历史，不写入历史版本产物。",
      "",
      "### 文件职责",
      "提供新版本接管探针。",
      "",
      "### 代码结构",
      "导出一个版本探针常量。",
      "",
      "### 实现逻辑",
      "返回固定探针值，验证 target_file 可追溯。",
      "",
      "### 错误处理与边界条件",
      "无外部输入。",
      "",
      "### 单测要求",
      "接管全流程成功且历史文件哈希不变。",
    ].join("\n"),
  };
}

// 此组验证历史读取与版本生命周期；完整安装、生成与回执闭环由 system-contracts 负责。
describe("接管 Python 仓库", () => {
  const corpus = corpusProjectDocs();
  if (corpus.configured.length === 0) {
    // 语料缺席时显式登记一条 skip 用例：describe 内零用例会让 vitest 把整个
    // suite 判为失败（No test found in suite），而规格要求「skip 并打印原因」。
    it.skip(
      `接管用例 skip：AIT_CORPUS_DIRS 未指向任何含 docs/ 与 .meta/ 的 project-docs 目录（配置值 = ${JSON.stringify(corpus.configured)}）`,
    );
    console.warn(
      `接管用例 skip：AIT_CORPUS_DIRS 未指向任何含 docs/ 与 .meta/ 的 project-docs 目录；` +
        `配置值 = ${JSON.stringify(corpus.configured)}`,
    );
  } else if (corpus.existing.length > 0) {
    console.info(`接管用例启用：${corpus.existing.join(", ")}`);
  }
  for (const missing of corpus.missing) {
    it(`已配置语料必须可用（${missing}）`, () => {
      throw new Error(`AIT_CORPUS_DIRS 已配置的语料不存在或缺少 docs/.meta，不能跳过：${missing}`);
    });
  }

  // ── :TEST 7 — 历史版本只读可用 ──
  for (const src of corpus.existing) {
    it(
      `历史版本只读可用：全部版本 versionStatus 成功且与元数据/版本索引一致（${src}）`,
      { timeout: T_CORPUS },
      () => {
        const base = mkTmp();
        copyProjectDocsWithGit(src, base);
        const root = resolveProjectRoot(base);
        const vm = new VersionManager(root);
        const im = new IndexManager(root);

        const versions = im.listVersions();
        expect(versions.length).toBeGreaterThan(0);
        for (const version of versions) {
          const status = vm.versionStatus(version);
          expect(status.version).toBe(version);
          // phase 与元数据一致、chunk 与版本索引一致
          expect(status.phase).toBe(readMeta(root, version).phase);
          const index = im.loadVersionIndex(version);
          const byState = (state: string): string[] =>
            index.chunks.filter((c) => c.state === state).map((c) => c.id);
          expect(status.working).toEqual(byState("working"));
          expect(status.staged).toEqual(byState("staged"));
          expect(status.committed).toEqual(byState("committed"));
        }

        // 只读命令零落盘：历史持久化文件逐字节不变
        const before = metaHistoryDigests(root.meta);
        expect(before.size).toBeGreaterThan(0);
        for (const version of versions) {
          vm.versionStatus(version);
        }
        expectSameDigest(before, metaHistoryDigests(root.meta));
      },
    );
  }

  // ── :TEST 8 — 副本上新版本全流程 ──
  for (const src of corpus.existing) {
    it(
      `副本上新版本全流程：version create→PRD/FSD/TDD 写入与冻结→confirm→merge，历史文件逐字节不变（${src}）`,
      { timeout: T_CORPUS },
      async () => {
        const base = mkTmp();
        copyProjectDocsWithGit(src, base);
        const root = resolveProjectRoot(base);

        // 只在副本撤销尚未合入的工作区，使真实历史基线可以继续新版本。
        // 已合入历史的快照在清理前记录；活动版本不属于只读历史。
        const im = new IndexManager(root);
        const mergedBefore = metaHistoryDigests(root.meta);
        for (const version of im.listVersions()) {
          const meta = readMeta(root, version);
          if (meta.merged_at === null && meta.phase !== "merged") {
            for (const rel of [path.join("versions", version + ".yaml"), "chunks-index-" + version + ".yaml", "specgraph-" + version + ".yaml", ...meta.changes.map((id) => path.join("changes", id + ".yaml"))]) {
              mergedBefore.delete(rel);
            }
            await new VersionManager(root).versionRevert(version, { confirm: true });
          }
        }
        const afterCleanup = metaHistoryDigests(root.meta);
        for (const [rel, hash] of mergedBefore) {
          expect(afterCleanup.get(rel)).toBe(hash);
        }

        // ① 步骤②基线：全部历史持久化文件字节哈希；版本清单与新记录编号起点
        const historyBefore = metaHistoryDigests(root.meta);
        expect(historyBefore.size).toBeGreaterThan(0);
        const versionsBefore = new IndexManager(root).listVersions();
        expect(versionsBefore.length).toBeGreaterThan(0);
        const maxChgBefore = maxChangeNumber(root.meta);
        expect(maxChgBefore).toBeGreaterThan(0);

        // 语料自身的 PRD 根 id（AIT-project=`[PRD]-ait`，ait-core=`[PRD]-ait-core`）
        const prdRootId = new IndexManager(root)
          .loadBaseline()
          .chunks.map((r) => r.id)
          .find((id) => id.startsWith("[PRD]-") && !id.includes(":"));
        expect(prdRootId).toBeDefined();
        const view = combinedView(root);
        const fsdRootId = [...view.nodes.keys()].find((id) =>
          id.startsWith("[FSD]-") && !id.includes(":") &&
          ![...view.nodes.keys()].some((child) => child.startsWith(id + ":") && view.edgesFrom(child, "decomposes").length > 0),
        );
        expect(fsdRootId).toBeDefined();
        const docs = takeoverDocs(prdRootId as string, fsdRootId as string);

        // ② 经 dispatcher 以真实命令走一个新版本；每步 ok
        const created = await dispatchOk(base, [
          "version",
          "create",
          TAKEOVER_VERSION,
        ]);
        expect(created["version"]).toBe(TAKEOVER_VERSION);
        expect(created["based_on"]).toBe(
          versionsBefore[versionsBefore.length - 1],
        );

        // PRD：取背景 → 带令牌写一个新需求 chunk；再 modify 根 chunk
        const prdBg = await dispatchOk(base, [
          "prd",
          "create",
          docs.requirementId,
        ]);
        expect(typeof prdBg["context_token"]).toBe("string");
        expect(typeof prdBg["background"]).toBe("string");
        const prdWritten = await dispatchOk(base, [
          "prd",
          "create",
          docs.requirementId,
          "--content",
          docs.prdRequirement,
          "--context-token",
          prdBg["context_token"] as string,
        ]);
        expect(prdWritten["mode"]).toBe("written");
        const prdRootWritten = await dispatchOk(base, [
          "prd",
          "create",
          prdRootId as string,
          "--action",
          "modify",
          "--content",
          docs.prdRoot,
          "--skip-context",
        ]);
        expect(prdRootWritten["mode"]).toBe("written");
        const prdConfirm = await dispatchOk(base, ["prd", "confirm"]);
        expect(prdConfirm["confirmed"]).toContain(docs.requirementId);

        // FSD：取背景 → 带令牌给某域 split 补 derives 与新 split
        const fsdBg = await dispatchOk(base, [
          "fsd",
          "create",
          docs.fsdSplitId,
        ]);
        expect(typeof fsdBg["context_token"]).toBe("string");
        const fsdWritten = await dispatchOk(base, [
          "fsd",
          "create",
          docs.fsdSplitId,
          "--content",
          docs.fsdSplit,
          "--context-token",
          fsdBg["context_token"] as string,
        ]);
        expect(fsdWritten["mode"]).toBe("written");
        // 声明块解析成边：derives 自已有 PRD 需求 split（source=fsd-declaration）
        const writtenEdges = fsdWritten["edges"] as { src: string; dst: string; rel: string; source: string }[];
        expect(writtenEdges.filter((edge) => edge.dst === docs.fsdSplitId)).toEqual([
          {
            src: docs.requirementId,
            dst: docs.fsdSplitId,
            rel: "derives",
            source: "fsd-declaration",
          },
        ]);
        const currentView = combinedView(root, TAKEOVER_VERSION);
        for (const id of view.nodes.keys()) {
          for (const edge of view.edgesFrom(id, "derives")) {
            if (!edge.dst.startsWith(fsdRootId + ":")) continue;
            expect(currentView.edgesFrom(id, "derives")).toEqual(expect.arrayContaining([
              expect.objectContaining({ src: edge.src, dst: edge.dst, rel: "derives" }),
            ]));
          }
        }
        const fsdConfirm = await dispatchOk(base, ["fsd", "confirm"]);
        expect(fsdConfirm["confirmed"]).toContain(docs.fsdSplitId);

        // 在副本中提供新制品，遵守语料的 target_file_existence 门禁。
        const probeTarget = path.join(base, "src", "takeover_probe.ts");
        expect(fs.existsSync(probeTarget)).toBe(false);
        fs.mkdirSync(path.dirname(probeTarget), { recursive: true });
        fs.writeFileSync(probeTarget, "export const takeoverProbe = true;\n");

        // TDD：新 TDD，target_file 指向未占用路径（令牌绑定父锚点）
        const tddBg = await dispatchOk(base, [
          "tdd",
          "create",
          docs.tddId,
          "--parent",
          docs.fsdSplitId,
        ]);
        expect(typeof tddBg["context_token"]).toBe("string");
        const tddWritten = await dispatchOk(base, [
          "tdd",
          "create",
          docs.tddId,
          "--parent",
          docs.fsdSplitId,
          "--content",
          docs.tdd,
          "--context-token",
          tddBg["context_token"] as string,
        ]);
        expect(tddWritten["mode"]).toBe("written");
        const tddConfirm = await dispatchOk(base, ["tdd", "confirm"]);
        expect(tddConfirm["confirmed"]).toContain(docs.tddId);

        // 层冻结顺带提交本层 working 条目（提交归 versioning 域），故此时
        // 已无可提交内容——COMMIT_EMPTY 是正确结果，不是失败。
        const commitRes = await dispatchIn(base, [
          "version",
          "commit",
          TAKEOVER_VERSION,
        ]);
        if (commitRes["ok"] !== true) {
          expect(commitRes["code"]).toBe("COMMIT_EMPTY");
        }
        // 提交项已由三层冻结落盘：prd 层冻结一次（split 与根 modify 同批）→ c1，
        // fsd → c2，tdd → c3；故此处无需再提交，且四条 chunk 全部 committed
        const versionIndex = new IndexManager(root).loadVersionIndex(
          TAKEOVER_VERSION,
        );
        expect(versionIndex.commits.map((c) => c.id)).toEqual([
          "c1",
          "c2",
          "c3",
        ]);
        expect(versionIndex.commits.map((c) => c.chunks)).toEqual([
          [docs.requirementId, prdRootId],
          [docs.fsdSplitId],
          [docs.tddId],
        ]);
        expect(versionIndex.chunks.map((c) => c.id)).toEqual([
          docs.requirementId,
          prdRootId,
          docs.fsdSplitId,
          docs.tddId,
        ]);
        expect(versionIndex.chunks.every((c) => c.state === "committed")).toBe(
          true,
        );

        const confirm = await dispatchOk(base, [
          "version",
          "confirm",
          TAKEOVER_VERSION,
        ]);
        expect(confirm["passed"]).toBe(true);
        expect(confirm["planned_operations"]).toBe(4);
        expect(confirm["plan_fingerprint"]).toMatch(/^[0-9a-f]{64}$/);

        const merge = await dispatchOk(base, [
          "version",
          "merge",
          TAKEOVER_VERSION,
        ]);
        expect(merge["commit"]).not.toBe(null);
        expect(merge["merged_chunks"]).toEqual([
          docs.requirementId,
          prdRootId,
          docs.fsdSplitId,
          docs.tddId,
        ]);

        // ③ 新变更记录编号接续语料既有最大编号（严格连续，不重发不覆盖）
        const fresh = changeNumbers(root).filter((n) => n > maxChgBefore);
        expect(fresh.length).toBe(4);
        for (let i = 0; i < fresh.length; i += 1) {
          expect(fresh[i]).toBe(maxChgBefore + 1 + i);
        }

        // ④ 新版本 status 为 merged；基线可查到新 chunk
        expect(
          new VersionManager(root).versionStatus(TAKEOVER_VERSION).phase,
        ).toBe("merged");
        const baselineIds = new IndexManager(root)
          .loadBaseline()
          .chunks.map((r) => r.id);
        expect(baselineIds).toContain(docs.requirementId);
        expect(baselineIds).toContain(docs.fsdSplitId);
        expect(baselineIds).toContain(docs.tddId);

        // ⑤ 步骤②记录的全部历史文件哈希不变（新版本的 chg/版本元数据/索引/图不在
        //    历史集合内，故逐项核对子集）
        const historyAfter = metaHistoryDigests(root.meta);
        for (const [rel, hash] of historyBefore) {
          expect(historyAfter.get(rel)).toBe(hash);
        }

        // ⑥ 对旧版本与新版本的只读命令都返回正确结果
        for (const version of versionsBefore) {
          const status = new VersionManager(root).versionStatus(version);
          expect(status.phase).toBe(readMeta(root, version).phase);
        }
        const depsOld = await dispatchOk(base, ["deps", "[TDD]-chunk_parser"]);
        expect(depsOld["found"]).toBe(true);
        const depsNew = await dispatchOk(base, [
          "deps",
          docs.tddId,
        ]);
        expect(depsNew["found"]).toBe(true);
        expect(depsNew["edges"]).toEqual([
          {
            src: docs.fsdSplitId,
            dst: docs.tddId,
            rel: "details",
            metadata: { source: "new-model-cli" },
          },
        ]);
        const impactOld = await dispatchOk(base, [
          "impact",
          prdRootId as string,
        ]);
        expect(impactOld["found"]).toBe(true);
        const impactNew = await dispatchOk(base, [
          "impact",
          docs.fsdSplitId,
        ]);
        expect(impactNew["found"]).toBe(true);
        expect(impactNew["impacted"]).toContain(docs.tddId);

        // 同一份百版本语料副本继续第二轮，快照先于所有第二轮操作。
        await exerciseSecondRoundIsolation(root, "v9.10", {
          prdId: prdRootId as string, prd: docs.prdRoot,
          fsdId: docs.fsdSplitId, fsd: docs.fsdSplit,
          tddId: docs.tddId, tdd: docs.tdd,
        });
        expect(new VersionManager(root).versionStatus(TAKEOVER_VERSION).phase).toBe("merged");
        const historyAfterSecondRound = metaHistoryDigests(root.meta);
        for (const [rel, hash] of historyBefore) {
          expect(historyAfterSecondRound.get(rel)).toBe(hash);
        }
      },
    );
  }
});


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

async function e2WithFixtureHome<T>(work: () => Promise<T>): Promise<T> {
  const original = e2MutableOs.homedir;
  const isolatedHome = mkTmp();
  Object.defineProperty(e2MutableOs, "homedir", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: () => isolatedHome,
  });
  syncBuiltinESMExports();
  try {
    return await work();
  } finally {
    Object.defineProperty(e2MutableOs, "homedir", {
      configurable: true,
      enumerable: true,
      writable: true,
      value: original,
    });
    syncBuiltinESMExports();
  }
}

async function observeVersionReads<T>(root: string, action: () => Promise<T>) {
  const reads = vi.spyOn(fsDefault.promises, "readFile");
  const opens = vi.spyOn(fsDefault.promises, "open");
  const syncReads = vi.spyOn(fsDefault, "readFileSync");
  const syncOpens = vi.spyOn(fsDefault, "openSync");
  syncBuiltinESMExports();
  try {
    const result = await action();
    const paths = [reads, opens, syncReads, syncOpens].flatMap((spy) => spy.mock.calls.flatMap(([file]) => {
      const absolute = file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString("utf8") : file;
      return typeof absolute === "string" ? [path.relative(root, path.resolve(root, absolute)).split(path.sep).join("/")] : [];
    }));
    return { result, paths };
  } finally {
    syncOpens.mockRestore(); syncReads.mockRestore(); opens.mockRestore(); reads.mockRestore();
    syncBuiltinESMExports();
  }
}

function versionSpecBodyReads(paths: readonly string[]): string[] {
  return paths.filter((file) => /^project-docs\/(?:(?:docs|versions\/v\d+\.\d+)\/(?:prd|fsd|tdd)\/|\.meta\/spec-lifecycle\/v\d+\.\d+\/documents\/).+\.md$/iu.test(file));
}

function acceptanceRecordPath(version: string, id: string): string {
  return "project-docs/.meta/evidence/" + version + "/acceptance/records/" + e2Sha256(id) + ".json";
}

function versioningEntrypoint(): Parameters<typeof initializeProject>[0]["entrypoint"] {
  const manifest = JSON.parse(fs.readFileSync(path.join(e4OriginalRoot, "package.json"), "utf8")) as { bin: { ait: string } };
  return { nodePath: process.execPath, binPath: path.resolve(e4OriginalRoot, manifest.bin.ait) };
}

async function e2InitializeDirectGraph(): Promise<E2ProjectFixture> {
  const base = mkTmp();
  const initialized = e2Data(await initializeProject({ cwd: base, entrypoint: versioningEntrypoint() }), "initialize the real project fixture");
  expect(initialized.specificationState).toBe("empty");
  const project = initialized.context;
  const version = { kind: "baseline" } as const;
  const empty = e2Data(await readMutationSnapshot({ project, version }), "read the real empty /2 baseline");
  expect(empty.semantic).toMatchObject({ graphSchema: "ait-specgraph/2", chunks: [], edges: [], documents: [],
    artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [] });
  return { base, project, baseline: empty };
}

async function e2InitializeHistoricalGraphOne(): Promise<E2ProjectFixture> {
  const { base, project, baseline: empty } = await e2InitializeDirectGraph();
  const version = { kind: "baseline" } as const;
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

async function e2LegacyMigrationFixture(options?: { artifact?: boolean; indexOnlySummary?: string }): Promise<{
  root: ProjectRoot;
  project: Protocol.ProjectContext;
}> {
  const { root } = makeEnv("versioning");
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
  const graph = emptyGraph();
  graph.nodes.set.push(
    graphNode(e3PRD_ROOT, e3PRD_FILE, "prd", null, "root"),
    graphNode(e3PRD_REQ, e3PRD_FILE, "prd", e3PRD_ROOT, "responsibility"),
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
  const graph = emptyGraph();
  graph.nodes.set.push(
    graphNode(e3FSD_ROOT, e3FSD_FILE, "fsd", null, "root"),
    graphNode(e3FSD_RESP, e3FSD_FILE, "fsd", e3FSD_ROOT, "responsibility"),
    graphNode(e3FSD_TEST, e3FSD_FILE, "fsd", e3FSD_ROOT, "test"),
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
  const graph = emptyGraph();
  graph.nodes.set.push(
    graphNode(e3TEST_ROOT, e3TEST_FILE, "tdd", null, "root"),
    graphNode(e3TEST_TEST, e3TEST_FILE, "tdd", e3TEST_ROOT, "test"),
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
  const graph = emptyGraph();
  graph.nodes.set.push(
    graphNode(e3IMPL_ROOT, e3IMPL_FILE, "tdd", null, "root"),
    graphNode(e3IMPL_TEST, e3IMPL_FILE, "tdd", e3IMPL_ROOT, "test"),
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


/** 临时双仓只使用本地身份；隔离全局配置，退出时还原进程环境。 */
async function e3WithEnvironment<T>(work: () => Promise<T>): Promise<T> {
  return e2WithFixtureHome(async () => {
    const home = e2MutableOs.homedir();
    const updates: NodeJS.ProcessEnv = {
      HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
      GIT_AUTHOR_NAME: "ait-test", GIT_AUTHOR_EMAIL: "test@localhost",
      GIT_COMMITTER_NAME: "ait-test", GIT_COMMITTER_EMAIL: "test@localhost",
    };
    const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "AIT_CORPUS_DIRS"];
    const prior = new Map([...Object.keys(updates), ...cleared].map((key) => [key, process.env[key]]));
    Object.assign(process.env, updates); for (const key of cleared) delete process.env[key];
    try { return await work(); }
    finally { for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    } }
  });
}
interface E3Fixture {
  base: string; project: Protocol.ProjectContext; baseline: Specs.MutationSnapshot; startBytes: Buffer;
}
async function e3OpenFixture(options: { git?: boolean } = {}): Promise<E3Fixture> {
  const fixture = await e2InitializeHistoricalGraphOne();
  const startBytes = Buffer.from("export const value = 'version-start';\r\n// 原字节  \r\n", "utf8");
  fs.mkdirSync(path.join(fixture.base, "src"), { recursive: true });
  fs.writeFileSync(path.join(fixture.base, e3IMPL_ARTIFACT), startBytes);
  if (options.git !== false) {
    fs.writeFileSync(path.join(fixture.base, ".gitignore"), "project-docs/\n");
    initRepo(fixture.base); gitCommitAll(fixture.base, "original host");
    gitCommitAll(path.dirname(fixture.project.docsRoot), "historical /1 empty baseline");
  } else {
    const docsGit = path.join(path.dirname(fixture.project.docsRoot), ".git");
    fs.renameSync(docsGit, path.join(mkTmp(), "initialized-docs.git"));
  }
  expect(e3Data(await openVersion({ project: fixture.project, version: e3VERSION }), "open").phase).toBe("empty");
  return { ...fixture, startBytes };
}

async function e3ConfirmDesign(fixture: E3Fixture, confirm = true, checkCoverage = false) {
  const { project } = fixture;
  const prdRequest = await e3ReviewApply({ project, layer: "prd", scope: { kind: "prd", file: e3PRD_FILE }, changes: e3PrdChanges() });
  expect(e3Data(await confirmLayer({ project, layer: "prd" }), "E3 confirm PRD").phase).toBe("prd-confirm");
  await e3ReviewApply({
    project, layer: "fsd", scope: { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT }, changes: e3FsdChanges(),
  });
  const fsd = e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "E3 FSD snapshot");
  const records = e3Data(await readInterfaceReviewRecords({ project, version: e3VERSION }), "E3 review records");
  const context = e3Data(buildInterfaceReviewContext({ snapshot: fsd.semantic, existing: records.records }), "E3 D19 context");
  expect(e3Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(context) }), "E3 confirm FSD").phase).toBe("fsd-confirm");
  // The real module coverage is born with its test TDD; implementation birth then closes unitTargets.
  const testScope = { kind: "tdd" as const, file: e3TEST_FILE, parent: e3FSD_TEST };
  if (checkCoverage) {
    const discussion = e3Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: testScope }), "E3 coverage discussion");
    const invalid = e3TestTddBirth();
    invalid.graph.testCoverage.set[1] = { ...invalid.graph.testCoverage.set[1]!, test: e3FSD_ROOT };
    const before = treeDigest(path.join(fixture.base, "project-docs"), [".git"]);
    const rejected = await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST, contextToken: discussion.contextToken, changes: invalid });
    expect(rejected).toMatchObject({ ok: false, code: "SPEC_INVALID" });
    if (!rejected.ok) expect(rejected.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ field: "changes.graph.testCoverage.set" })]));
    expectSameDigest(before, treeDigest(path.join(fixture.base, "project-docs"), [".git"]));
    e3Data(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST, contextToken: discussion.contextToken, changes: e3TestTddBirth() }), "E3 legal coverage birth after rejection");
  } else {
    await e3ReviewApply({ project, layer: "tdd", scope: testScope, changes: e3TestTddBirth() });
  }
  await e3ReviewApply({
    project, layer: "tdd", scope: { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, changes: e3ImplementationTddBirth(),
  });
  await e3ReviewTestDesignAfterCoverageBirth(project);
  if (confirm) expect(e3Data(await confirmLayer({ project, layer: "tdd" }), "E3 confirm TDD").phase).toBe("tdd-confirm");
  return prdRequest;
}

/** A prior add cannot discharge influence from the later shared coverage birth. */
async function e3ReviewTestDesignAfterCoverageBirth(project: Protocol.ProjectContext): Promise<void> {
  await e3ReviewApply({ project, layer: "tdd",
    scope: { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST },
    changes: { decisions: [], graph: emptyGraph() },
  });
}



// The older Python migration scenarios exercise the original /1 target format.
// Encode only its empty opening from the genuine migration source, before any design or evidence exists.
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

describe("quality_versioning_tests | E3 fixture gates", () => {
  it("real TDD birth rejects coverage from an ordinary FSD root without a partial document, then closes valid TEST coverage", { timeout: 120_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture({ git: false });
      await e3ConfirmDesign(fixture, true, true);
      const state = e3Data(await readVersionSnapshot({ project: fixture.project }), "E3 valid coverage phase");
      expect(state.phase).toBe("tdd-confirm");
      expect(state.confirmationToken).toBeNull();
    });
  });
});


function e3GitBytes(cwd: string, args: string[]): Buffer {
  const result = spawnSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  if (result.error !== undefined || result.status !== 0) throw new Error(`E3 git bytes failed ${args.join(" ")}: ${String(result.stderr)}`);
  return Buffer.from(result.stdout);
}


function committedEvidenceDigest(repository: string, commit: string, version: string): Map<string, string> {
  const directory = ".meta/evidence/" + version;
  const files = e3GitBytes(repository, ["ls-tree", "-r", "--name-only", "-z", commit, "--", directory])
    .toString("utf8").split("\0").filter(Boolean);
  if (files.length === 0) return new Map();
  const response = execFileSync("git", ["cat-file", "--batch"], { cwd: repository, windowsHide: true,
    input: files.map(file => commit + ":" + file).join("\n") + "\n", maxBuffer: 8 * 1024 * 1024 });
  const evidence = new Map<string, string>();
  let offset = 0;
  for (const file of files) {
    const headerEnd = response.indexOf(10, offset);
    const header = /^([0-9a-f]{40}|[0-9a-f]{64}) blob (\d+)$/u.exec(response.toString("ascii", offset, headerEnd));
    if (headerEnd < 0 || header === null) throw new Error("Missing committed evidence blob: " + file);
    const bodyEnd = headerEnd + 1 + Number(header[2]);
    if (response[bodyEnd] !== 10) throw new Error("Incomplete committed evidence blob: " + file);
    evidence.set(path.normalize(file.slice(directory.length + 1)), e3Sha256(response.subarray(headerEnd + 1, bodyEnd)));
    offset = bodyEnd + 1;
  }
  expect(offset).toBe(response.length);
  return evidence;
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
async function e4WithEnvironment<T>(work: () => Promise<T>): Promise<T> { return e3WithEnvironment(work); }
async function e4OpenFixture(hostGit = true, graph: "historical" | "direct" = "historical"): Promise<E4Fixture> {
  const fixture = await (graph === "direct" ? e2InitializeDirectGraph() : e2InitializeHistoricalGraphOne());
  expect(isOutsideDirectory(e4OriginalRoot, fixture.base)).toBe(true);
  const root: ProjectRoot = { cwd: fixture.base, root: path.join(fixture.base, "project-docs"),
    docs: fixture.project.docsRoot, meta: fixture.project.metaRoot };
  fs.mkdirSync(path.join(fixture.base, "src"), { recursive: true });
  const startBytes = Buffer.from("module.exports = { value: 'version-start' };\r\n");
  fs.writeFileSync(path.join(fixture.base, e4IMPL_ARTIFACT), startBytes);
  if (graph === "direct") {
    const module = path.join(fixture.base, e4TEST_ARTIFACT);
    fs.mkdirSync(path.dirname(module), { recursive: true });
    fs.writeFileSync(module, "// This existing module artifact must survive rollback.\r\n");
  }
  fs.appendFileSync(path.join(root.root, ".gitignore"),
    ".meta/acceptance/**/plan.local.json\n.meta/acceptance/**/executions/\n");
  gitCommitAll(root.root, graph === "direct" ? "E4 direct /2 empty baseline" : "E4 historical /1 empty baseline");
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
    { decisions: [], graph: emptyGraph() });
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
  expect(outcome.evidence.map(({ runId }) => runId).sort()).toEqual(plan.runs.map(({ id }) => id).sort());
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
      decisions: [], graph: emptyGraph(),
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

/** A new round must inherit every promoted business fact without inheriting its history or pending. */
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
/** 普通顺序场景复用同一临时环境；不创建执行日志、恢复状态或额外计时器。 */
function e4PreparedEnvironment() {
  let close: (() => void) | undefined;
  beforeEach(() => {
    const home = mkTmp(); const originalHome = e2MutableOs.homedir;
    const keys = ["HOME", "USERPROFILE", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM",
      "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
      "GIT_TERMINAL_PROMPT", "GIT_CONFIG_COUNT", "GIT_ASKPASS", "SSH_ASKPASS",
      "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "AIT_CORPUS_DIRS"];
    const prior = new Map(keys.map((key) => [key, process.env[key]]));
    Object.defineProperty(e2MutableOs, "homedir", { configurable: true, writable: true, value: () => home });
    syncBuiltinESMExports();
    Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
      GIT_AUTHOR_NAME: "ait-test", GIT_AUTHOR_EMAIL: "test@localhost",
      GIT_COMMITTER_NAME: "ait-test", GIT_COMMITTER_EMAIL: "test@localhost" });
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "AIT_CORPUS_DIRS"]) delete process.env[key];
    close = () => {
      Object.defineProperty(e2MutableOs, "homedir", { configurable: true, writable: true, value: originalHome });
      syncBuiltinESMExports(); for (const [key, value] of prior) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    };
  });
  afterEach(() => { close?.(); close = undefined; });
  return async function stage<T>(_label: string, work: () => Promise<T>): Promise<T> { return work(); };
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
  const graph = emptyGraph();
  const ids = [e4SiblingPrdRoot, e4SiblingPrdRoot + ":alpha", e4SiblingPrdRoot + ":beta"];
  for (const [index, id] of ids.entries()) graph.nodes.set.push(graphNode(id, e4SiblingPrdFile, "prd",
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
  const graph = emptyGraph();
  graph.nodes.set.push(graphNode(boundary.root, boundary.file, "fsd", null, "root"),
    ...boundary.responsibilities.map((id) => graphNode(id, boundary.file, "fsd", boundary.root, "responsibility")),
    graphNode(boundary.test, boundary.file, "fsd", boundary.root, "test"));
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
function e4SiblingModuleCoverage(boundary: E4SiblingBoundary, boundaries: E4SiblingBoundary[],
  unitTargets: string[]): Specs.TestCoverage {
  return { test: boundary.test, kind: "module", subjects: boundary.responsibilities,
    testTdds: [boundary.testFile],
    childTests: boundaries.filter((entry) => boundary.responsibilities.includes(entry.parent)).map((entry) => entry.test),
    unitTargets, requiredRuns: [{ id: "e4_sibling_module_" + boundary.name,
      testTdd: boundary.testFile, scenario: boundary.testRoot + ":TEST" }] };
}
function e4SiblingTestBirth(boundary: E4SiblingBoundary, boundaries: E4SiblingBoundary[]): Specs.ChangeSet {
  const graph = emptyGraph();
  graph.nodes.set.push(graphNode(boundary.testRoot, boundary.testFile, "tdd", null, "root"),
    graphNode(boundary.testRoot + ":TEST", boundary.testFile, "tdd", boundary.testRoot, "test"));
  graph.add.push({ src: boundary.test, dst: boundary.testRoot, rel: "details" });
  graph.artifactBindings.set.push({ tdd: boundary.testFile, owner: boundary.testRoot, target: boundary.testArtifact });
  graph.testCoverage.set.push({ test: boundary.testRoot + ":TEST", kind: "unit", subjects: [boundary.testRoot],
    testTdds: [boundary.testFile], childTests: [], unitTargets: [],
    requiredRuns: [{ id: "e4_sibling_quality_" + boundary.name, testTdd: boundary.testFile, scenario: null }] },
  e4SiblingModuleCoverage(boundary, boundaries, []));
  return { graph, decisions: [
    e3Add(boundary.testRoot, boundary.testFile, e3TddChunk(boundary.testRoot,
      boundary.name + " independent real process", boundary.testArtifact), null, "Create the actual module test artifact"),
    e3Add(boundary.testRoot + ":TEST", boundary.testFile, e3TddChunk(boundary.testRoot + ":TEST",
      boundary.name + " test quality", boundary.testArtifact, true), boundary.testRoot, "Create real test-file quality criteria"),
  ] };
}
function e4SiblingImplementationBirth(boundary: E4SiblingBoundary, boundaries: E4SiblingBoundary[]): Specs.ChangeSet {
  const implementation = boundary.implementation;
  if (implementation === null) throw new Error("The root module is decomposed, not an extra leaf implementation");
  const graph = emptyGraph();
  graph.nodes.set.push(graphNode(implementation.root, implementation.file, "tdd", null, "root"),
    graphNode(implementation.unit, implementation.file, "tdd", implementation.root, "test"));
  graph.add.push({ src: boundary.responsibilities[0]!, dst: implementation.root, rel: "details" });
  graph.artifactBindings.set.push({ tdd: implementation.file, owner: implementation.root, target: implementation.target });
  graph.testCoverage.set.push({ test: implementation.unit, kind: "unit", subjects: [implementation.root],
    testTdds: [boundary.testFile], childTests: [], unitTargets: [],
    requiredRuns: [{ id: "e4_sibling_unit_" + boundary.name, testTdd: boundary.testFile, scenario: null }] },
  e4SiblingModuleCoverage(boundary, boundaries, [implementation.unit]));
  return { graph, decisions: [
    e3Add(implementation.root, implementation.file, e3TddChunk(implementation.root,
      boundary.name + " unique implementation", implementation.target), null, "Create the actual leaf implementation design"),
    e3Add(implementation.unit, implementation.file, e3TddChunk(implementation.unit,
      boundary.name + " implementation unit criteria", implementation.target, true),
    implementation.root, "Create independently executed unit criteria"),
  ] };
}
function e4SiblingFsdScope(boundary: E4SiblingBoundary): Parameters<typeof reviewLayer>[0]["scope"] {
  return boundary.implementation === null
    ? { kind: "fsd", file: boundary.file, parent: boundary.parent }
    : { kind: "decompose", file: boundary.file, parent: boundary.parent, childRoot: boundary.root };
}
async function e4SiblingReviewCurrent(fixture: E4Fixture, version: string, layer: Protocol.Layer,
  scope: Parameters<typeof reviewLayer>[0]["scope"], append: ReadonlyMap<string, string> = new Map()): Promise<void> {
  const snapshot = e4Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: version } }), "sibling actual " + layer + " source");
  const document = snapshot.semantic.documents.find((entry) => entry.file === scope.file);
  if (document === undefined) throw new Error("Sibling review lost its real document " + scope.file);
  await e4ReviewApply(fixture.project, layer, scope, { graph: emptyGraph(),
    decisions: document.chunks.flatMap((range): Specs.Decision[] => {
      const note = append.get(range.id);
      if (note === undefined) return [];
      const chunk = snapshot.semantic.chunks.find((entry) => entry.id === range.id);
      if (chunk === undefined) throw new Error("Sibling modification lost its actual chunk " + range.id);
      return [{ id: range.id, action: "modify", before: { file: document.file, documentSha256: document.sha256, range },
        content: chunk.content + "\n" + note + "\n",
        reason: "Record the reviewed change to this module’s design" }];
    }) });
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
function e4SiblingImplementationProgram(boundary: E4SiblingBoundary): string {
  const implementation = boundary.implementation;
  if (implementation === null) throw new Error("A real leaf implementation is required");
  return "exports.value = " + implementation.value + ";\n" +
    "exports.sum = (a, b) => { if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('numbers required'); return a + b; };\n" +
    "exports." + implementation.api + " = async (input) => {\n" +
    "  if (typeof input !== 'string') throw Object.assign(new TypeError('string required'), { code: 'USAGE_ERROR' });\n" +
    "  if (input === 'state-boundary') throw Object.assign(new Error('closed'), { code: 'PHASE_NOT_OPEN' });\n" +
    "  if (input === 'failure-recovery') throw Object.assign(new Error('original request'), { code: 'READ_FAILED' });\n" +
    "  return 'ok';\n};\n";
}
function e4SiblingTestProgram(boundary: E4SiblingBoundary, boundaries: E4SiblingBoundary[], localRequirement?: string): string {
  const subjects = boundary.implementation === null
    ? boundaries.filter((entry) => entry.implementation !== null) : [boundary];
  const definitions = subjects.map((entry) => {
    if (entry.implementation === null) throw new Error("An independent module test requires a real implementation");
    return entry.implementation;
  });
  return "'use strict';\nconst assert = require('node:assert/strict');\nconst fs = require('node:fs');\n" +
    "const path = require('node:path');\nconst { randomUUID } = require('node:crypto');\n" +
    "const subjects = " + JSON.stringify(definitions) + ";\n" +
    "(async () => {\n  const values = [];\n  for (const subject of subjects) {\n" +
    "    const implementation = require(path.join(process.cwd(), subject.target));\n" +
    "    assert.equal(implementation.value, subject.value);\n    assert.equal(implementation.sum(2, 3), 5);\n" +
    "    assert.throws(() => implementation.sum('2', 3), TypeError);\n" +
    "    assert.equal(await implementation[subject.api]('input'), 'ok');\n" +
    "    await assert.rejects(implementation[subject.api](42), { code: 'USAGE_ERROR' });\n" +
    "    await assert.rejects(implementation[subject.api]('state-boundary'), { code: 'PHASE_NOT_OPEN' });\n" +
    "    await assert.rejects(implementation[subject.api]('failure-recovery'), { code: 'READ_FAILED' });\n" +
    "    values.push(implementation.value);\n  }\n" +
    (boundary.implementation === null ? "  assert.deepEqual(values, [42, 84]);\n  assert.equal(values[0] + values[1], 126);\n" : "") +
    (localRequirement === undefined ? "" :
      "  assert.equal(require(path.join(process.cwd(), subjects[0].target)).localRequirement, " + JSON.stringify(localRequirement) + ");\n") +
    "  const runId = process.argv[2];\n" +
    "  fs.appendFileSync(path.join(process.cwd(), 'e4-process-events.jsonl'), JSON.stringify({ runId, pid: process.pid, nonce: randomUUID(), cwd: process.cwd() }) + '\\n');\n" +
    "  process.stdout.write('run=' + runId + ' independent sibling assertions=passed\\n');\n" +
    "})().catch((error) => { console.error(error); process.exitCode = 1; });\n";
}
async function e4SiblingConfigure(fixture: E4Fixture, version = e3VERSION): Promise<E4Acceptance.Plan> {
  const snapshot = e4Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: version } }), "single-root acceptance actual source");
  const shown = e4Data(await E4Acceptance.readAcceptanceConfiguration({ project: fixture.project }),
    "single-root required quality/unit/module runs");
  const configuredRuns: E4Acceptance.TestRun[] = shown.scope.targets.flatMap((target) =>
    target.requiredRuns.map((run) => {
      const artifact = snapshot.semantic.artifacts.find((entry) => entry.tdd === run.testTdd);
      if (artifact === undefined) throw new Error("Single-root required run has no real test artifact " + run.id);
      return { id: run.id, target: target.id, testTdd: run.testTdd, scenario: run.scenario, after: [],
        command: { executable: process.execPath, args: [path.join(fixture.base, artifact.target), run.id],
          cwd: fixture.base, timeoutMs: 10_000 } };
    }));
  expect(configuredRuns).toHaveLength(8);
  const plan = e4Data(E4Acceptance.planAcceptance({ version, snapshot: snapshot.semantic, affected: [],
    generation: e4Data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: version } }),
      "single-root actual write and reuse evidence"),
    existing: e4Data(await E4Acceptance.readAcceptanceRecords({ project: fixture.project, version }),
      "single-root original acceptance results").evidence, configuredRuns,
    sources: e4Data(await E4Acceptance.readAcceptanceSources({ project: fixture.project, version, configuredRuns }),
      "single-root actual per-run sources") }), "single-root real-input acceptance plan");
  const configured = e4Data(await E4Acceptance.configureAcceptance({ project: fixture.project,
    command: "E4 single-root independent alpha beta and root scenarios", plan,
 }), "single-root actual configured plan");
  expect(configured.check.passed, JSON.stringify(configured.check.issues)).toBe(true);
  if (configured.plan === null) throw new Error("Single-root acceptance configuration lost its real plan");
  return configured.plan;
}
async function e4SiblingSourceProjection(snapshot: Specs.Snapshot, tdd: string) {
  const { resolveSources } = await import("../src/context/sources.js");
  const bundle = e4Data(resolveSources({ current: snapshot, profile: "generation", target: tdd }),
    "single-root actual bounded generation closure");
  const project = (source: Protocol.Source) => ({ file: source.file, chunk: source.chunk, sha256: source.sha256 });
  return { items: bundle.items.map((item) => ({ view: item.view, projection: item.projection,
    source: project(item.source), coveredChunks: item.coveredChunks.map(project), text: item.text,
    origins: item.origins, roles: item.roles })).sort((left, right) =>
    JSON.stringify(left).localeCompare(JSON.stringify(right))),
  edges: bundle.edges.map((entry) => ({ view: entry.view, edge: entry.edge }))
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))) };
}
describe("module_versioning_new_model_tests | E4 normal reuse unrelated sibling module", () => {
  const stage = e4PreparedEnvironment();
  const boundaries = e4SiblingBoundaries();
  const root = boundaries[0]!, alpha = boundaries[1]!, beta = boundaries[2]!;
  const second = "v1.1";
  const reusedTargets = [alpha.implementation!.target, alpha.testArtifact, root.testArtifact].sort();
  const revisedTargets = [beta.implementation!.target, beta.testArtifact].sort();
  let fixture: E4Fixture;
  let firstSnapshot: Specs.MutationSnapshot;
  let firstGeneration: Extract<Awaited<ReturnType<typeof readGenerationRecords>>, { ok: true }>["data"];
  let firstConfirmation: Awaited<ReturnType<typeof e4Confirm>>;
  let merged: Extract<Awaited<ReturnType<typeof mergeVersion>>, { ok: true }>["data"];
  let firstMetadata: Buffer;
  let firstHistory: ReturnType<typeof treeDigest>;
  let baseline: ReturnType<typeof e2LoadedStorage>;
  let artifacts: { target: string; bytes: Buffer; mode: number }[];
  let secondRecords: E4NormalGenerationRead;
  beforeEach(() => stage("sibling first real open and one PRD with two requirements", async () => {
    fixture = await e4OpenFixture();
    await e4ReviewApply(fixture.project, "prd", { kind: "prd", file: e4SiblingPrdFile }, e4SiblingPrdBirth());
    expect(e4Data(await confirmLayer({ project: fixture.project, layer: "prd" }),
      "single-root actual first PRD confirmation").phase).toBe("prd-confirm");
  }), 300_000);
  beforeEach(() => stage("sibling first unique root FSD and two real decompose children", async () => {
    for (const boundary of boundaries) await e4ReviewApply(fixture.project, "fsd",
      e4SiblingFsdScope(boundary), e4SiblingFsdBirth(boundary, boundaries));
    await e4SiblingConfirmFsd(fixture, e3VERSION);
  }), 300_000);
  beforeEach(() => stage("sibling first five complete TDD artifacts and exact recursive coverage", async () => {
    for (const boundary of boundaries) await e4ReviewApply(fixture.project, "tdd",
      { kind: "tdd", file: boundary.testFile, parent: boundary.test }, e4SiblingTestBirth(boundary, boundaries));
    for (const boundary of [alpha, beta]) await e4ReviewApply(fixture.project, "tdd",
      { kind: "tdd", file: boundary.implementation!.file, parent: boundary.responsibilities[0]! },
      e4SiblingImplementationBirth(boundary, boundaries));
    for (const boundary of boundaries) await e4SiblingReviewCurrent(fixture, e3VERSION, "tdd",
      { kind: "tdd", file: boundary.testFile, parent: boundary.test });
    expect(e4Data(await confirmLayer({ project: fixture.project, layer: "tdd" }),
      "single-root actual first TDD confirmation").phase).toBe("tdd-confirm");
    const snapshot = e4Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: e3VERSION } }), "single-root fully governed first snapshot");
    expect(snapshot.semantic.documents.filter((entry) => entry.file.startsWith("prd/"))).toHaveLength(1);
    expect(snapshot.semantic.edges.filter((entry) => entry.rel === "derives" && entry.src === e4SiblingPrdRoot))
      .toEqual([{ src: e4SiblingPrdRoot, dst: root.root, rel: "derives" }]);
    expect(snapshot.semantic.edges.filter((entry) => entry.rel === "decomposes")).toHaveLength(2);
    expect(snapshot.semantic.artifacts).toHaveLength(5);
    expect(snapshot.semantic.testCoverage.find((entry) => entry.test === root.test)?.childTests.slice().sort())
      .toEqual([alpha.test, beta.test].sort());
    expect(snapshot.semantic.migration).toBeUndefined();
  }), 300_000);
  beforeEach(() => stage("sibling first five actual prepare write and receipt transitions", async () => {
    for (const boundary of [alpha, beta]) {
      const delivery = await e4Prepare(fixture.project, boundary.implementation!.file);
      await e4WriteReceipt(fixture.project, delivery, e4SiblingImplementationProgram(boundary));
    }
    for (const boundary of boundaries) {
      const delivery = await e4Prepare(fixture.project, boundary.testFile);
      await e4WriteReceipt(fixture.project, delivery, e4SiblingTestProgram(boundary, boundaries));
    }
    firstGeneration = e4Data(await readGenerationRecords({ project: fixture.project,
      version: { kind: "version", id: e3VERSION } }), "single-root five genuine write receipts");
    expect(firstGeneration.check.passed, JSON.stringify(firstGeneration.check.issues)).toBe(true);
    expect(firstGeneration.receipts.filter((entry) => entry.active)).toHaveLength(5);
    expect(firstGeneration.reuses).toEqual([]);
    firstSnapshot = e4Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: e3VERSION } }), "single-root first unchanged complete source");
  }), 300_000);
  beforeEach(() => stage("sibling first final confirmation runs all eight independent TEST cases", async () => {
    const plan = await e4SiblingConfigure(fixture);
    const events = e4ReadEvents(fixture);
    firstConfirmation = await e4Confirm(fixture, "e4-sibling-first-confirm");
    e4ExpectFullPass(plan, firstConfirmation.acceptance);
    e4ExpectProcesses(fixture, events, plan);
  }), 600_000);
  beforeEach(() => stage("sibling first actual D and immutable five-artifact baseline", async () => {
    const events = e4ReadEvents(fixture);
    merged = e4Data(await mergeVersion({ project: fixture.project,
      version: e3VERSION, accepted: true, confirmationToken: firstConfirmation.confirmationToken }), "single-root actual first merge");
    expect(e4ReadEvents(fixture)).toEqual(events);
    expect(git(fixture.root.root, ["rev-parse", "refs/tags/" + e3VERSION])).toBe(merged.binding.docsCommit);
    firstMetadata = fs.readFileSync(metaPathOf(fixture.root, e3VERSION));
    firstHistory = treeDigest(path.join(fixture.project.metaRoot, "evidence", e3VERSION));
    expect(firstHistory.size).toBeGreaterThan(0);
    baseline = e2LoadedStorage(e4Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "baseline" } }), "single-root actual promoted baseline"));
    artifacts = firstSnapshot.semantic.artifacts.map((entry) => {
      const file = path.join(fixture.base, entry.target);
      return { target: entry.target, bytes: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o7777 };
    });
  }), 360_000);
  beforeEach(() => stage("sibling second normal creation changes only the real beta requirement", async () => {
    expect(e4Data(await openVersion({ project: fixture.project, version: second }),
      "single-root second actual open").basedOn).toBe(e3VERSION);
    await e4SiblingReviewCurrent(fixture, second, "prd", { kind: "prd", file: e4SiblingPrdFile },
      new Map([[e4SiblingPrdRoot + ":beta",
        "2. WHEN beta 的详细设计更新 THEN 系统 SHALL 要求 beta 重新生成并保留 alpha 的独立既有契约。"]]));
    expect(e4Data(await confirmLayer({ project: fixture.project, layer: "prd" }),
      "single-root second actual PRD confirmation").phase).toBe("prd-confirm");
  }), 300_000);
  beforeEach(() => stage("sibling second retains root and alpha while really modifying beta FSD", async () => {
    for (const boundary of boundaries) await e4SiblingReviewCurrent(fixture, second, "fsd",
      e4SiblingFsdScope(boundary), boundary === beta ? new Map([[beta.responsibilities[0]!,
        "Beta 实际增加局部实现约束；保持公共接口身份并在本模块详细设计及测试中重新落实。"]]) : new Map());
    // Review the affected file after the modification has introduced its new impact.
    // Review each affected TEST again against the actual modified source, leaf first.
    for (const boundary of [beta, root]) await e4SiblingReviewCurrent(fixture, second, "fsd",
      e4SiblingFsdScope(boundary));
    const pending = e4Data(await readPendingLayerImpacts({ project: fixture.project, version: second }),
      "single-root FSD downstream decisions use the actual modified source");
    expect(pending.filter((issue) => issue.file?.startsWith("fsd/"))).toEqual([]);
    await e4SiblingConfirmFsd(fixture, second);
  }), 300_000);
  beforeEach(() => stage("sibling second confirms complete actual TDD decisions and new normal evidence", async () => {
    const { project } = fixture;
    const version = { kind: "version", id: second } as const;
    const betaImplementation = beta.implementation!;
    const betaTestScope = { kind: "tdd", file: beta.testFile, parent: beta.test } as const;
    const implementationScope = { kind: "tdd", file: betaImplementation.file, parent: beta.responsibilities[0]! } as const;
    const note = "Beta 的实现须落实本次局部需求，必须重新生成制品。";
    // Accept the test design before a new implementation change enters its coverage.
    for (const boundary of boundaries) await e4SiblingReviewCurrent(fixture, second, "tdd",
      { kind: "tdd", file: boundary.testFile, parent: boundary.test },
      boundary === beta ? new Map([[boundary.testRoot, "Beta 测试制品须独立验证本次局部需求并重新生成。"],
        [boundary.testRoot + ":TEST", "核对 beta 新实现约束，旧测试字节不能冒称本次生成。"]]) : new Map());
    await e4SiblingReviewCurrent(fixture, second, "tdd",
      { kind: "tdd", file: alpha.implementation!.file, parent: alpha.responsibilities[0]! });
    await e4SiblingReviewCurrent(fixture, second, "tdd", implementationScope,
      new Map([[betaImplementation.root, note]]));
    const revised = e4Data(await readMutationSnapshot({ project, version }), "beta implementation after its only design change");
    const batch = revised.history?.batches.at(-1);
    if (batch === undefined) throw new Error("The beta design must have an accepted batch");
    expect(batch.changes.decisions.map(({ id, action }) => [id, action])).toEqual([[betaImplementation.root, "modify"]]);
    expect(revised.semantic.chunks.find(({ id }) => id === betaImplementation.unit)?.content)
      .toBe(firstSnapshot.semantic.chunks.find(({ id }) => id === betaImplementation.unit)?.content);
    await e4SiblingReviewCurrent(fixture, second, "tdd", implementationScope);
    await e4SiblingReviewCurrent(fixture, second, "tdd", { kind: "tdd", file: root.testFile, parent: root.test });

    const blocked = managedSnapshot(fixture.root);
    const rejected = e4Failure(await confirmLayer({ project, layer: "tdd" }), "SPEC_INVALID");
    expect(rejected.details?.effect).toBe("none");
    expect(rejected.details?.issues.filter(({ code }) => code === "IMPACT_PENDING")).toEqual([
      expect.objectContaining({ file: beta.testFile, chunk: beta.testRoot, severity: "block", field: "impact",
        message: `Affected specification ${beta.testRoot} requires analysis of its confirmed upstream source.` }),
      expect.objectContaining({ file: beta.testFile, chunk: beta.testRoot, severity: "block",
        field: "testCoverage:" + batch.id + ":" + betaImplementation.root,
        message: expect.stringContaining(beta.testArtifact) }),
    ]);
    expect(e4Data(await readVersionSnapshot({ project, version: second }), "unconsumed test design keeps TDD open"))
      .toMatchObject({ phase: "tdd-creating", confirmationToken: null });
    expect(await prepareGeneration({ project, tdd: beta.testFile })).toMatchObject({ ok: false, code: "TDD_NOT_CONFIRMED" });
    const unconfirmed = { kind: "artifacts" as const, version: second, tdds: [betaImplementation.file] };
    expect(await planRevert({ project, target: unconfirmed })).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
    expect(await executeRevert({ project, target: unconfirmed, confirm: true }))
      .toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
    expectManagedUnchanged(fixture.root, blocked);

    const discussion = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: betaTestScope }),
      "test design discussion after the covered implementation change");
    expect(discussion.input.upstreamChanges).toEqual([expect.objectContaining({
      source: betaImplementation.root, confirmationId: null, batchId: batch.id, batchIds: [batch.id],
      targetChunks: [beta.testRoot], afterRevision: batch.candidateSemanticRevision,
      before: expect.objectContaining({ content: firstSnapshot.semantic.chunks.find(({ id }) => id === betaImplementation.root)!.content }),
      after: expect.objectContaining({ content: revised.semantic.chunks.find(({ id }) => id === betaImplementation.root)!.content }),
    })]);
    e4Data(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST, contextToken: discussion.contextToken,
      changes: { decisions: [], graph: emptyGraph() } }), "consume only the newly covered implementation source");
    const ready = e4Data(await readPendingLayerImpacts({ project, version: second }), "test design ready after source acceptance");
    expect(ready).toEqual([]);
    const before = e4Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: second } }), "single-root second real pre-confirm snapshot");
    const historyFile = path.join(fixture.project.metaRoot, "spec-history", second + ".json");
    const history = fs.readFileSync(historyFile);
    expect(e4Data(await confirmLayer({ project: fixture.project, layer: "tdd" }),
      "single-root second actual TDD confirmation").phase).toBe("tdd-confirm");
    const after = e4Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: second } }), "single-root second real confirmed snapshot");
    expect(after.semantic).toEqual(before.semantic); expect(after.history).toEqual(before.history);
    expect(fs.readFileSync(historyFile)).toEqual(history);
    expect(after.semantic.migration).toBeUndefined();
    expect(after.semantic.revision).not.toBe(firstSnapshot.semantic.revision);
    expect(after.semantic.documents.find((entry) => entry.file === e4SiblingPrdFile)?.sha256)
      .not.toBe(firstSnapshot.semantic.documents.find((entry) => entry.file === e4SiblingPrdFile)?.sha256);
    expect(after.semantic.chunks.find((entry) => entry.id === e4SiblingPrdRoot + ":alpha")?.content)
      .toBe(firstSnapshot.semantic.chunks.find((entry) => entry.id === e4SiblingPrdRoot + ":alpha")?.content);
    for (const file of [alpha.implementation!.file, alpha.testFile]) {
      const original = await e4SiblingSourceProjection(firstSnapshot.semantic, file);
      const current = await e4SiblingSourceProjection(after.semantic, file);
      expect(current).toEqual(original);
      const ids = current.items.flatMap((entry) => [entry.source.chunk, ...entry.coveredChunks.map((source) => source.chunk)]);
      expect(ids).toContain(e4SiblingPrdRoot + ":alpha");
      expect(ids).not.toContain(e4SiblingPrdRoot + ":beta");
      expect(ids).not.toContain(beta.implementation!.root);
      expect(ids).not.toContain(beta.responsibilities[0]);
    }
    const rootDesign = after.semantic.documents.find(({ file }) => file === root.testFile);
    const originalRootDesign = firstSnapshot.semantic.documents.find(({ file }) => file === root.testFile);
    if (rootDesign === undefined || originalRootDesign === undefined) throw new Error("Missing the root TEST design");
    expect(rootDesign.content).toBe(originalRootDesign.content);
    expect(rootDesign.sha256).toBe(originalRootDesign.sha256);
    expect(after.semantic.edges.filter(({ rel, src }) => rel === "details" && src === root.test)).toEqual([
      { src: root.test, dst: root.testRoot, rel: "details" },
    ]);
    expect(after.semantic.testCoverage.find(({ test }) => test === root.test))
      .toEqual(e4SiblingModuleCoverage(root, boundaries, []));
    const records = e4Data(await readGenerationRecords({ project: fixture.project,
      version: { kind: "version", id: second } }), "normal reuse of alpha and the unchanged root TEST");
    expect(records.check.passed, JSON.stringify(records.check.issues)).toBe(true);
    expect(records.receipts).toEqual([]); expect(records.deliveries).toEqual([]);
    expect(records.reuses.map((entry) => entry.target).sort()).toEqual(reusedTargets);
    for (const reuse of records.reuses) {
      const receipt = firstGeneration.receipts.find((entry) => entry.target === reuse.target && entry.artifactAction === "write");
      const original = artifacts.find(({ target }) => target === reuse.target);
      if (receipt === undefined || receipt.artifactAction !== "write" || original === undefined) {
        throw new Error(`Missing the genuine parent write and bytes for ${reuse.target}`);
      }
      const originalEvidence = firstGeneration.ledger.records.find(({ id }) => id === receipt.id);
      if (originalEvidence === undefined) throw new Error(`Missing the genuine parent evidence for ${reuse.target}`);
      expect(reuse).toMatchObject({ version: second, active: true, target: receipt.target, tdd: receipt.tdd,
        artifactSha256: receipt.artifactSha256, beforeSha256: receipt.artifactSha256,
        source: { version: e3VERSION, tdd: receipt.tdd, target: receipt.target,
          designFingerprint: originalEvidence.manifest.fingerprint, artifactFingerprint: receipt.artifactSha256 } });
      expect(reuse.id).not.toBe(receipt.id);
      expect(records.ledger.activeIds).toContain(reuse.id);
      const file = path.join(fixture.base, reuse.target);
      expect(fs.readFileSync(file)).toEqual(original.bytes);
      expect(fs.statSync(file).mode & 0o7777).toBe(original.mode);
    }
    expect(e4Data(await readVersionArtifacts({ project, version: second }), "second-version artifact originals before generation").entries)
      .toEqual([]);
    secondRecords = { reuses: records.reuses, receipts: records.receipts, deliveries: records.deliveries, check: records.check };
  }), 300_000);
  it("preserves alpha normal reuse across genuine beta-only product module and detailed-design changes under one root", { timeout: 300_000 }, async () => {
    await stage("sibling retained alpha and actual second delivery", async () => {
      const before = e4RepositoryState(fixture.root);
      const fresh = await e4ReadNormalGeneration(fixture.project, second);
      expect(fresh).toEqual(secondRecords);
      expect(fresh.reuses.filter((entry) => entry.active).map(({ target }) => target).sort()).toEqual(reusedTargets);
      for (const fact of artifacts) {
        const file = path.join(fixture.base, fact.target);
        expect(fs.readFileSync(file)).toEqual(fact.bytes);
        expect(fs.statSync(file).mode & 0o7777).toBe(fact.mode);
      }
      expect(fs.readFileSync(metaPathOf(fixture.root, e3VERSION))).toEqual(firstMetadata);
      expectSameDigest(firstHistory, treeDigest(path.join(fixture.project.metaRoot, "evidence", e3VERSION)));
      expect(e2LoadedStorage(e4Data(await readMutationSnapshot({ project: fixture.project,
        version: { kind: "baseline" } }), "single-root immutable original baseline"))).toEqual(baseline);
      expect(git(fixture.root.root, ["rev-parse", "refs/tags/" + e3VERSION])).toBe(merged.binding.docsCommit);
      expect(git(fixture.base, ["rev-parse", "HEAD"])).toBe(merged.binding.hostCommit);
      e4ExpectRepositoryState(fixture.root, before);
      const betaImplementation = beta.implementation!;
      const revisedImplementation = e4SiblingImplementationProgram(beta) + "exports.localRequirement = 'beta-v2';\n";
      const target = { kind: "artifacts" as const, version: second, tdds: [betaImplementation.file] };
      const delivery = await e4Prepare(fixture.project, betaImplementation.file);
      expect(delivery.content).toContain("<!-- @id:" + betaImplementation.unit + " -->");
      const receipt = await e4WriteReceipt(fixture.project, delivery, revisedImplementation);
      expect(receipt).toMatchObject({ deliveryId: delivery.record.id, target: betaImplementation.target });
      const betaPath = path.join(fixture.base, betaImplementation.target);
      const original = artifacts.find((artifact) => artifact.target === betaImplementation.target)!;
      expect(fs.readFileSync(betaPath, "utf8")).toBe(revisedImplementation);
      const beforePreview = managedSnapshot(fixture.root);
      const preview = e4Data(await planRevert({ project: fixture.project, target }), "preview for a file with an inherited TEST chunk");
      expect(preview).toMatchObject({ target, preserveSpecs: true });
      expect(preview.files.filter((file) => !file.startsWith("project-docs/"))).toEqual([betaImplementation.target]);
      expectManagedUnchanged(fixture.root, beforePreview);
      const retainedDesign = treeDigest(path.join(fixture.root.root, "versions", second));
      expect(e4Data(await executeRevert({ project: fixture.project, target, confirm: true,
        expectedFingerprint: preview.fingerprint }), "restore the selected generated beta implementation"))
        .toMatchObject({ kind: "artifacts", phase: "tdd-confirm", restoredVersion: second, files: preview.files });
      expect(fs.readFileSync(betaPath)).toEqual(original.bytes);
      expect(fs.statSync(betaPath).mode & 0o7777).toBe(original.mode);
      expectSameDigest(retainedDesign, treeDigest(path.join(fixture.root.root, "versions", second)));
      for (const artifact of artifacts.filter(({ target }) => target !== betaImplementation.target)) {
        expect(fs.readFileSync(path.join(fixture.base, artifact.target))).toEqual(artifact.bytes);
      }
      expect(await resolveGenerationToken({ project: fixture.project, generationToken: delivery.token }))
        .toMatchObject({ ok: false, code: "STALE_INPUT" });
      await e4WriteReceipt(fixture.project, await e4Prepare(fixture.project, betaImplementation.file), revisedImplementation);
      const betaTestProgram = e4SiblingTestProgram(beta, boundaries, "beta-v2");
      await e4WriteReceipt(fixture.project, await e4Prepare(fixture.project, beta.testFile), betaTestProgram);
      const completed = await e4ReadNormalGeneration(fixture.project, second);
      expect(completed.check.passed, JSON.stringify(completed.check.issues)).toBe(true);
      expect(completed.reuses).toEqual(secondRecords.reuses);
      expect(completed.receipts.filter(({ active }) => active).map(({ target }) => target).sort()).toEqual(revisedTargets);
      expect(completed.deliveries.filter(({ active }) => active).map(({ target }) => target).sort()).toEqual(revisedTargets);
      expect(completed.receipts.some(({ target }) => target === root.testArtifact)).toBe(false);
      expect(completed.deliveries.some(({ target }) => target === root.testArtifact)).toBe(false);
      expect(e4Data(await readVersionArtifacts({ project: fixture.project, version: second }), "actual generated artifact originals")
        .entries.map(({ target }) => target).sort()).toEqual(revisedTargets);
      const rootOriginal = artifacts.find(({ target }) => target === root.testArtifact)!;
      const rootPath = path.join(fixture.base, root.testArtifact);
      expect(fs.readFileSync(rootPath)).toEqual(rootOriginal.bytes);
      expect(fs.statSync(rootPath).mode & 0o7777).toBe(rootOriginal.mode);

      const plan = await e4SiblingConfigure(fixture, second);
      const rootRun = plan.runs.find(({ id }) => id === "e4_sibling_module_root");
      expect(rootRun).toMatchObject({ target: root.test, testTdd: root.testFile,
        command: { executable: process.execPath, args: [rootPath, "e4_sibling_module_root"] } });
      const events = e4ReadEvents(fixture);
      const confirmed = await e4Confirm(fixture, "second requirement", second);
      e4ExpectFullPass(plan, confirmed.acceptance, firstConfirmation.acceptance.evidence);
      e4ExpectProcesses(fixture, events, plan);
      const beforeMerge = e4ReadEvents(fixture);
      const beforeDocs = treeDigest(fixture.root.docs);
      const editedSpecs = [e4SiblingPrdFile, beta.file, betaImplementation.file, beta.testFile];
      const permittedReads = new Set(editedSpecs.flatMap((file) => ["project-docs/docs/" + file,
        "project-docs/versions/" + second + "/" + file]));
      const { result: publicMerge, paths } = await observeVersionReads(fixture.base,
        () => executeOperation(fixture.base, "version.merge", { version: second }));
      const opened = versionSpecBodyReads(paths);
      expect(opened.filter((file) => !permittedReads.has(file))).toEqual([]);
      expect(opened).toEqual(expect.arrayContaining(editedSpecs.map((file) => "project-docs/versions/" + second + "/" + file)));
      const afterDocs = treeDigest(fixture.root.docs);
      expect([...afterDocs.keys()].sort()).toEqual([...beforeDocs.keys()].sort());
      expect([...afterDocs].filter(([file, sum]) => beforeDocs.get(file) !== sum)
        .map(([file]) => file.split(path.sep).join("/")).sort()).toEqual(editedSpecs.sort());
      expect(publicMerge).toMatchObject({ version: second, git: "committed", tag_created: true, commit: expect.any(String),
        merged_chunks: expect.arrayContaining([e4SiblingPrdRoot + ":beta", beta.responsibilities[0], betaImplementation.root, beta.testRoot]) });
      const docsCommit = (publicMerge as { commit: string }).commit;
      const state = e4Data(await readVersionSnapshot({ project: fixture.project, version: second }), "public merge binding");
      const secondCodeCommit = state.binding.hostCommit;
      expect(state).toMatchObject({ phase: "merged", binding: { hostCommit: confirmed.binding.hostCommit, docsAnchor: second } });
      expect(e4ReadEvents(fixture)).toEqual(beforeMerge);
      expect(secondCodeCommit).not.toBe(merged.binding.hostCommit);
      expect(git(fixture.base, ["rev-parse", "HEAD"])).toBe(secondCodeCommit);
      expect(git(fixture.root.root, ["rev-parse", "refs/tags/" + second])).toBe(docsCommit);
      expect(fs.readFileSync(rootPath)).toEqual(rootOriginal.bytes);
      expect(fs.statSync(rootPath).mode & 0o7777).toBe(rootOriginal.mode);
      expect(fs.readFileSync(betaPath, "utf8")).toBe(revisedImplementation);
      expect(fs.readFileSync(path.join(fixture.base, beta.testArtifact), "utf8")).toBe(betaTestProgram);
      expect(fs.readFileSync(metaPathOf(fixture.root, e3VERSION))).toEqual(firstMetadata);
      expectSameDigest(firstHistory, committedEvidenceDigest(fixture.root.root, merged.binding.docsCommit, e3VERSION));
      const firstEvidenceDirectory = path.join(fixture.project.metaRoot, "evidence", e3VERSION);
      expect(fs.existsSync(firstEvidenceDirectory)).toBe(false);
      const beforeHistory = e4RepositoryState(fixture.root);
      const historical = e4Data(await queryHistory({ project: fixture.project, version: e3VERSION }),
        "single-root original generation and TEST records after the successor merge");
      expect(historical.generation?.ledger.records).toEqual(firstGeneration.ledger.records);
      expect(historical.acceptance?.evidence).toEqual(firstConfirmation.acceptance.evidence);
      e4ExpectRepositoryState(fixture.root, beforeHistory);
      const promoted = e4Data(await readMutationSnapshot({ project: fixture.project,
        version: { kind: "baseline" } }), "latest second promoted baseline");
      const betaDesign = promoted.semantic.chunks.find((entry) => entry.id === beta.implementation!.root);
      expect(betaDesign?.content).toContain("Beta 的实现须落实本次局部需求");
      const mergedHistory = treeDigest(path.join(fixture.project.metaRoot, "spec-history"));
      const third = "v1.2";
      expect(e4Data(await openVersion({ project: fixture.project, version: third }), "third normal open"))
        .toMatchObject({ basedOn: second, phase: "empty", binding: { codeBase: secondCodeCommit } });
      await e4ExpectFreshBaselineRound(fixture.project, third, promoted);
      const thirdSource = e4Data(await readLayerLifecycleState({ project: fixture.project, version: third }), "latest baseline before next analysis");
      expect(thirdSource.state.base.semantic.chunks.find((entry) => entry.id === beta.implementation!.root)?.content).toBe(betaDesign?.content);
      expect(thirdSource.state.base.semantic.documents.find(({ file }) => file === beta.testFile)?.content)
        .toBe(promoted.semantic.documents.find(({ file }) => file === beta.testFile)?.content);
      expect(thirdSource.state.base.semantic.documents.find(({ file }) => file === root.testFile)?.content)
        .toBe(firstSnapshot.semantic.documents.find(({ file }) => file === root.testFile)?.content);
      expectSameDigest(mergedHistory, treeDigest(path.join(fixture.project.metaRoot, "spec-history")));
      expect(fs.readFileSync(metaPathOf(fixture.root, e3VERSION))).toEqual(firstMetadata);
      expect(fs.existsSync(firstEvidenceDirectory)).toBe(false);
    });
  });
});




async function e48Snapshot(project: Protocol.ProjectContext, version: Protocol.VersionRef) {
  return e4Data(await readMutationSnapshot({ project, version }), "read the actual selected version graph").semantic;
}

async function e4MigrationReady(): Promise<{ fixture: E4Fixture; plan: E4Acceptance.Plan; auxiliary: string;
  legacyHistory: Map<string, string>; origin: string }> {
  // This source is explicitly legacy product output. New successful migration
  // state below is established only by current lifecycle APIs and real receipts.
  const { root } = makeEnv("versioning");
  writeRepositories(root.cwd, { hostUrl: ".", docsUrl: "project-docs", hostBranch: "main", docsBranch: "main" });
  const auxiliary = "project-docs/docs/legacy-note.txt";
  fs.writeFileSync(path.join(root.cwd, auxiliary), "old unchunked note, explicitly archived later\n");
  gitCommitAll(root.root, "E4 legacy repository identity and auxiliary source");
  const legacy = await generatedVersion(root);
  await legacy.vm.versionConfirm(V); await versionMerge(root, V);
  const legacyHistory = metaHistoryDigests(root.meta);
  const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
  const baseline = e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "migration real legacy baseline");
  expect(fs.existsSync(path.join(root.cwd, e4TEST_ARTIFACT))).toBe(false);
  expect(baseline.semantic.artifacts.some((entry) => entry.target === e4TEST_ARTIFACT)).toBe(false);
  const preflight = e4Data(await readMigrationPreflight({ project }), "migration current preflight");
  await e3OpenHistoricalMigration(project, preflight.baselineFingerprint);
  const fixture: E4Fixture = { base: root.cwd, root, project, baseline,
    startBytes: fs.readFileSync(path.join(root.cwd, "src/demo.ts")) };
  const snapshot = async () => e4Data(await readMutationSnapshot({ project,
    version: { kind: "version", id: e3VERSION } }), "migration exact current");
  const initial = await snapshot();
  const prd = e3MigrationChanges({ snapshot: initial.semantic, layer: "prd", changes: e3PrdChanges() });
  const note = initial.semantic.migration?.auxiliaryFiles.find((entry) => entry.path === auxiliary);
  if (note === undefined || prd.migration === undefined) throw new Error("Actual migration inventory omitted the auxiliary source");
  prd.migration.auxiliary_files.push({ path: auxiliary, before_sha256: note.sha256, action: "archive",
    reason: "完整读取后明确退出当前无chunk便签，Git历史保持。" });
  await e4ReviewApply(project, "prd", { kind: "prd", file: e3PRD_FILE }, prd);
  e4Data(await confirmLayer({ project, layer: "prd" }), "migration PRD confirm");
  await e4ReviewApply(project, "fsd", { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT },
    e3MigrationChanges({ snapshot: (await snapshot()).semantic, layer: "fsd", changes: e3FsdChanges() }));
  const fsd = await snapshot();
  const reviews = e4Data(await readInterfaceReviewRecords({ project, version: e3VERSION }), "migration review records");
  const context = e4Data(buildInterfaceReviewContext({ snapshot: fsd.semantic, existing: reviews.records }), "migration real review context");
  e4Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(context) }), "migration FSD confirm");
  const test = e3TestTddBirth();
  for (const decision of test.decisions) if (decision.action === "add") {
    decision.content = decision.content.replaceAll(e3TEST_ARTIFACT, e4TEST_ARTIFACT);
  }
  test.graph.artifactBindings.set[0]!.target = e4TEST_ARTIFACT;
  await e4ReviewApply(project, "tdd", { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST }, test);
  const implementation = e3ImplementationTddBirth();
  for (const decision of implementation.decisions) if (decision.action === "add") {
    decision.content = decision.content.replaceAll(e3IMPL_ARTIFACT, "src/demo.ts");
  }
  implementation.graph.artifactBindings.set[0]!.target = "src/demo.ts";
  await e4ReviewApply(project, "tdd", { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, implementation);
  const current = await snapshot();
  expect(current.semantic.documents.some((entry) => entry.file === e3IMPL_FILE)).toBe(true);
  const replace = e3MigrationChanges({ snapshot: current.semantic, layer: "tdd",
    changes: { decisions: [], graph: emptyGraph() }, artifacts: "regenerate" });
  await e4ReviewApply(project, "tdd", { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, replace);
  await e4ReviewTestDesign(project);
  e4Data(await confirmLayer({ project, layer: "tdd" }), "migration TDD confirm");
  await e4Generate(fixture, "src/demo.ts");
  const plan = await e4Configure(fixture, {}, "src/demo.ts");
  const outcome = await e4Run(fixture, plan);
  expect(outcome.passed, JSON.stringify(outcome.issues)).toBe(true);
  return { fixture, plan, auxiliary, legacyHistory, origin: preflight.baselineFingerprint };
}


describe("module_versioning_versioning_tests | ordinary migration", () => {
  it.each([{ scenario: "migrated", label: "a migrated" }, { scenario: "ordinary", label: "an ordinary" }] as const)(
    "uses the final confirmed FSD source for $label module TEST after unrelated design and unit birth",
    { timeout: 420_000 }, async ({ scenario }) => {
    await e4WithEnvironment(async () => {
      const migrating = scenario === "migrated";
      const fixture = await e4OpenFixture(true, migrating ? "historical" : "direct");
      const { project, root } = fixture;
      const next = { kind: "version", id: migrating ? "v1.1" : e3VERSION } as const;
      if (migrating) {
        await dispatchOk(root.cwd, ["repos", "set", "--host-url", ".", "--docs-url", "project-docs",
          "--host-branch", "main", "--docs-branch", "main"]);
        git(root.root, ["add", "--", ".meta/repositories.yaml"]);
        git(root.root, ["commit", "-m", "Record the module source fixture repository identities"]);
        await e4Design(fixture);
        await e4Generate(fixture);
        const oldPlan = await e4Configure(fixture);
        const oldConfirmation = await e4Confirm(fixture);
        e4ExpectFullPass(oldPlan, oldConfirmation.acceptance);
        e4Data(await mergeVersion({ project, version: e3VERSION, accepted: true,
          confirmationToken: oldConfirmation.confirmationToken }), "merge the original /1 design");
        const preflight = e4Data(await readMigrationPreflight({ project }), "the real /1 baseline");
        expect(preflight).toMatchObject({ sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2" });
        e4Data(await openVersion({ project, version: next.id, migration: { protocol: "spec-migration/1",
          baselineFingerprint: preflight.baselineFingerprint } }), "open the actual conversion");
      }
      const opened = await e48Snapshot(project, next);
      expect(opened.graphSchema).toBe("ait-specgraph/2");
      const original = opened.migration;
      if (migrating) expect(original).toBeDefined();
      else expect(original).toBeUndefined();
      const [parent, alpha, beta] = e4SiblingBoundaries() as [E4SiblingBoundary, E4SiblingBoundary, E4SiblingBoundary];
      const branches = [parent, alpha, beta];
      const alphaImpl = alpha.implementation!;
      alpha.testArtifact = e4TEST_ARTIFACT;
      Object.assign(alphaImpl, { root: e3IMPL_ROOT, unit: e3IMPL_TEST, file: e3IMPL_FILE, target: e4IMPL_ARTIFACT });
      const unitTarget = (boundary: E4SiblingBoundary) => "tests/e4_sibling_" + boundary.name + ".unit.cjs";
      const migration = (targets: Readonly<Record<string, string[]>>): E3MigrationChange => ({
        protocol: "spec-migration/1", artifacts: [], auxiliary_files: [],
        chunks: original!.sourceChunks.flatMap(({ id, source }) => targets[id] === undefined ? [] : [{
          source_id: id, before_hash: source.sha256, action: "replace", target_ids: targets[id]!,
          reason: "Carry the original design into its actual direct TEST owners and sibling boundaries.",
        }]),
      });
      await e4ReviewApply(project, "prd", { kind: "prd", file: e4SiblingPrdFile }, { ...e4SiblingPrdBirth(),
        ...(migrating ? { migration: migration({ [e3PRD_ROOT]: [e4SiblingPrdRoot], [e3PRD_REQ]: [e4SiblingPrdRoot + ":alpha"] }) } : {}) });
      expect(e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the Alpha and Beta PRD").phase).toBe("prd-confirm");

      const directCoverage = (boundary: E4SiblingBoundary, visible: E4SiblingBoundary[], unitTargets: string[]) => {
        const coverage = e4SiblingModuleCoverage(boundary, visible, unitTargets);
        return { ...coverage, testTdds: [], requiredRuns: coverage.requiredRuns.map(({ id }) => ({ id, scenario: null })) };
      };
      const betaChange = "Only Beta adds an explicit diagnostics requirement.";
      const birthFsd = async (branch: E4SiblingBoundary, visible: E4SiblingBoundary[]) => {
        const changes = e4SiblingFsdBirth(branch, branches);
        changes.graph.add = changes.graph.add.filter(({ dst }) => dst === branch.root);
        changes.graph.artifactBindings.set = [{ owner: branch.test, target: branch.testArtifact }];
        changes.graph.testCoverage.set = [directCoverage(branch, visible, [])];
        if (branch !== parent) changes.graph.testCoverage.set.push(directCoverage(parent, visible, []));
        for (const decision of changes.decisions) {
          if (decision.action !== "add") continue;
          if (decision.id === branch.test) {
            decision.content = decision.content.replace("### 对外接口", "```yaml\ntarget_file: " + branch.testArtifact + "\n```\n\n### 对外接口");
          }
          if (!migrating && branch === beta && decision.id === beta.responsibilities[0]) {
            decision.content = decision.content.replace("### 对外接口", betaChange + "\n### 对外接口");
          }
        }
        if (migrating && branch === parent) changes.migration = migration({ [e3FSD_ROOT]: [parent.root] });
        if (migrating && branch === alpha) changes.migration = migration({ [e3FSD_RESP]: alpha.responsibilities, [e3FSD_TEST]: [alpha.test] });
        const scope = e4SiblingFsdScope(branch);
        if (!migrating && branch === beta) {
          const discussion = e4Data(await reviewLayer({ project, layer: "fsd", scope, request: e3REQUEST }),
            "discuss Beta's first design from its accepted parent responsibility");
          expect(discussion.input.upstreamChanges).toContainEqual(expect.objectContaining({
            source: beta.parent, before: null,
            after: expect.objectContaining({ source: expect.objectContaining({ chunk: beta.parent, file: parent.file }) }),
          }));
          const applied = e4Data(await applyLayerDecision({ project, layer: "fsd", request: e3REQUEST,
            contextToken: discussion.contextToken, changes }), "accept Beta's first design from the selected source");
          expect(applied.changed).toContain(beta.responsibilities[0]);
        } else {
          await e4ReviewApply(project, "fsd", scope, changes);
        }
      };
      await birthFsd(parent, [parent]);
      await birthFsd(alpha, [parent, alpha]);
      if (migrating) await birthFsd(beta, branches);
      const working = async () => {
        const capture = e4Data(await readLayerWorkingState({ project, version: next.id }), "read actual current layer state");
        if (capture === null) throw new Error("Missing the current layer state");
        return capture.state;
      };
      const alphaSource = async () => (await working()).acceptedFiles.find(({ file }) => file === alpha.file);
      const alphaChange = "Alpha must return READ_FAILED for the failure-recovery input.";
      if (!migrating) {
        await e4SiblingReviewCurrent(fixture, next.id, "fsd", e4SiblingFsdScope(alpha),
          new Map([[alpha.test, alphaChange]]));
        expect((await e48Snapshot(project, next)).chunks.find(({ id }) => id === alpha.test)?.content).toContain(alphaChange);
      }
      await e4SiblingReviewCurrent(fixture, next.id, "fsd", e4SiblingFsdScope(alpha));
      const earlyAlpha = await alphaSource();
      expect(earlyAlpha).toMatchObject({ layer: "fsd", batchId: null, retainedEpoch: (await working()).epochs.fsd,
        source: { selection: { file: alpha.file, graphSchema: "ait-specgraph/2" } } });
      if (earlyAlpha?.retainedEpoch === undefined) throw new Error("Missing Alpha's actual early FSD retention");
      if (migrating) {
        await e4SiblingReviewCurrent(fixture, next.id, "fsd", e4SiblingFsdScope(beta),
          new Map([[beta.responsibilities[0]!, betaChange]]));
      } else {
        expect((await e48Snapshot(project, next)).chunks.some(({ id }) => id === beta.root)).toBe(false);
        await birthFsd(beta, branches);
      }
      expect(await alphaSource()).toEqual(earlyAlpha);
      expect((await working()).epochs.fsd).toBeGreaterThan(earlyAlpha.retainedEpoch);
      expect((await e48Snapshot(project, next)).chunks.find(({ id }) => id === beta.responsibilities[0])?.content).toContain(betaChange);

      const prepareModule = () => prepareGeneration({ project, version: next.id, owner: alpha.test, output: "memory" });
      const modulePath = path.join(project.cwd, alpha.testArtifact);
      const moduleTreeKey = path.relative(project.cwd, modulePath);
      const initialTest = fs.readFileSync(modulePath);
      const initialMode = fs.statSync(modulePath).mode & 0o7777;
      const selection = { kind: "artifacts" as const, version: next.id, owners: [alpha.test] };
      const planRestore = () => planRevert({ project, target: selection });
      const executeRestore = (expectedFingerprint?: string) => executeRevert({ project, target: selection, confirm: true,
        ...(expectedFingerprint === undefined ? {} : { expectedFingerprint }) });
      const expectRefusal = async (codes: Protocol.ErrorCode[], operation: () => Protocol.AsyncResult<unknown> = prepareModule) => {
        const before = managedSnapshot(root);
        const artifact = fs.readFileSync(modulePath);
        const failure = await operation();
        if (failure.ok) throw new Error("Generation unexpectedly delivered an unqualified module TEST");
        expect(codes).toContain(failure.code);
        expect(failure.details?.effect).toBe("none");
        expectManagedUnchanged(root, before);
        expect(fs.readFileSync(modulePath)).toEqual(artifact);
      };
      expect(e4Data(await readLayerConfirmations({ project, version: next.id, layer: "fsd" }), "no effective FSD confirm yet")).toEqual([]);
      await expectRefusal(["TDD_NOT_CONFIRMED"]);
      await expectRefusal(["PHASE_NOT_OPEN"], planRestore);
      await expectRefusal(["PHASE_NOT_OPEN"], executeRestore);
      const pendingImpacts = async () => e4Data(await readPendingLayerImpacts({ project, version: next.id }),
        "read actual pending design impacts");
      const pendingFsd = await pendingImpacts();
      if (migrating) {
        expect(pendingFsd).toContainEqual(expect.objectContaining({
          code: "IMPACT_PENDING", file: parent.file, chunk: parent.test,
        }));
      }
      if (pendingFsd.some(({ file }) => file === beta.file)) {
        await e4SiblingReviewCurrent(fixture, next.id, "fsd", e4SiblingFsdScope(beta));
      }
      const parentDiscussion = e4Data(await reviewLayer({ project, layer: "fsd", request: e3REQUEST,
        scope: e4SiblingFsdScope(parent) }), "review the root module TEST against its current sources");
      expect(parentDiscussion.input.items.some(({ view, source, roles, coveredChunks }) => view === "current" &&
        roles.includes("target") && [source, ...coveredChunks].some(({ chunk, file }) =>
          chunk === parent.test && file === parent.file))).toBe(true);
      expect(parentDiscussion.input.bindings.tests).toContainEqual(expect.objectContaining({
        test: parent.test, childTests: expect.arrayContaining([alpha.test, beta.test]),
      }));
      const rootTestAcceptance = e4Data(await applyLayerDecision({ project, layer: "fsd", request: e3REQUEST,
        contextToken: parentDiscussion.contextToken, changes: { decisions: [], graph: emptyGraph() } }),
        "accept the current root module TEST with an empty design difference");
      expect(rootTestAcceptance.changed).toEqual([]);
      expect((await pendingImpacts()).filter(({ file }) => file?.startsWith("fsd/"))).toEqual([]);
      expect(await alphaSource()).toEqual(earlyAlpha);

      await e4SiblingConfirmFsd(fixture, next.id);
      const confirmed = e4Data(await readLayerConfirmations({ project, version: next.id, layer: "fsd" }),
        "read the final FSD confirmation").at(-1)!;
      const confirmedAlpha = confirmed.after.chunks.find(({ id }) => id === alpha.test);
      if (confirmedAlpha === undefined) throw new Error("The final FSD confirmation did not cover Alpha TEST");
      expect(confirmedAlpha.file).toBe(alpha.file);
      if (!migrating) expect(confirmedAlpha.content).toContain(alphaChange);
      expect(confirmed.after.chunks.find(({ id }) => id === beta.responsibilities[0])?.content).toContain(betaChange);
      expect(confirmed.after.testCoverage.find(({ test }) => test === alpha.test)?.unitTargets).toEqual([]);
      await expectRefusal(["TDD_NOT_CONFIRMED"]);

      const leafScope = (branch: E4SiblingBoundary) => ({
        kind: "tdd" as const, file: branch.implementation!.file, parent: branch.responsibilities[0]!,
      });
      for (const branch of [alpha, beta]) {
        const implementation = branch.implementation!;
        const changes = e4SiblingImplementationBirth(branch, branches);
        changes.graph.artifactBindings.set = [{ owner: implementation.root, target: implementation.target },
          { owner: implementation.unit, target: unitTarget(branch) }];
        const [unitCoverage] = changes.graph.testCoverage.set;
        changes.graph.testCoverage.set = [
          { ...unitCoverage!, testTdds: [], requiredRuns: unitCoverage!.requiredRuns.map(({ id }) => ({ id, scenario: null })) },
          directCoverage(branch, branches, [implementation.unit]),
        ];
        for (const decision of changes.decisions) {
          if (decision.action === "add" && decision.id === implementation.unit) {
            decision.content = decision.content.replace(implementation.target, unitTarget(branch));
          }
        }
        if (migrating && branch === alpha) {
          changes.migration = migration({ [e3IMPL_ROOT]: [implementation.root], [e3IMPL_TEST]: [implementation.unit],
            [e3TEST_ROOT]: [alpha.test, implementation.unit], [e3TEST_TEST]: [alpha.test, implementation.unit] });
          for (const [target, owner] of [[e4IMPL_ARTIFACT, implementation.root], [e4TEST_ARTIFACT, alpha.test]] as const) {
            const source = original!.artifacts.find(({ path }) => path === target)!;
            changes.migration.artifacts.push({ source_path: target, before_sha256: source.sha256,
              action: "regenerate", target_owner_chunk: owner, reason: "Keep the real original path under its unique direct owner." });
          }
        }
        await e4ReviewApply(project, "tdd", leafScope(branch), changes);
      }
      for (const branch of [alpha, beta]) {
        const scope = leafScope(branch);
        if ((await pendingImpacts()).some(({ file }) => file === scope.file)) {
          await e4SiblingReviewCurrent(fixture, next.id, "tdd", scope);
        }
      }
      expect(await pendingImpacts()).toEqual([]);
      await expectRefusal(["TDD_NOT_CONFIRMED"]);
      expect(e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the actual new file designs").phase).toBe("tdd-confirm");
      const birthSnapshot = e4Data(await readMutationSnapshot({ project, version: next }), "observe the actual confirmed TDD births");
      const afterBirth = birthSnapshot.semantic;
      expect(afterBirth.edges).toContainEqual({ src: alpha.responsibilities[0], dst: alphaImpl.root, rel: "details" });
      expect(afterBirth.testCoverage.find(({ test }) => test === alpha.test)?.unitTargets).toEqual([alphaImpl.unit]);
      expect(afterBirth.testCoverage.find(({ test }) => test === alphaImpl.unit)?.subjects).toEqual([alphaImpl.root]);
      const currentFsd = e4Data(await readLayerConfirmations({ project, version: next.id, layer: "fsd", projection: "identities" }),
        "FSD confirmation identity after child birth");
      expect(currentFsd.at(-1)).toMatchObject({ id: confirmed.id, afterRevision: confirmed.afterRevision });
      expect(await alphaSource()).toEqual(earlyAlpha);

      expect(earlyAlpha.source.path).toMatch(/^project-docs\/\.meta\/changes\/chg-[a-f0-9]{64}\.yaml$/);
      const savedAlpha = path.join(project.cwd, earlyAlpha.source.path);
      const pristine = fs.readFileSync(savedAlpha);
      expect(e3Sha256(pristine)).toBe(earlyAlpha.source.sha256);
      const expectBadSource = async (...operations: (() => Protocol.AsyncResult<unknown>)[]) => {
        try {
          fs.appendFileSync(savedAlpha, "\n# Change the retained FSD source bytes without changing its YAML value.\n");
          const invalidSource = await readLayerSource({ project, version: next.id, source: earlyAlpha.source }, birthSnapshot);
          expect(invalidSource).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { issues: expect.arrayContaining([
            expect.objectContaining({ code: "SOURCE_INVALID", file: earlyAlpha.source.path }),
          ]) } });
          for (const operation of operations.length === 0 ? [prepareModule] : operations) {
            await expectRefusal(["SOURCE_INVALID"], operation);
          }
        } finally {
          fs.writeFileSync(savedAlpha, pristine);
        }
      };
      await expectBadSource();
      const implementation = e4Data(await prepareGeneration({ project, version: next.id, owner: alphaImpl.root, output: "memory" }),
        "prepare the actual input artifact");
      if (implementation.mode !== "prepare") throw new Error("Missing implementation delivery");
      await e4WriteReceipt(project, implementation.delivery, e4SiblingImplementationProgram(alpha));
      const deliveryDesign = await e48Snapshot(project, next);
      const module = e4Data(await prepareModule(), "use the final confirmed Alpha FSD and actual TDD birth");
      if (module.mode !== "prepare" || module.delivery.output !== "memory" || typeof module.delivery.content !== "string") {
        throw new Error("Expected the direct module TEST delivery");
      }
      const { delivery } = module;
      expect(delivery.content).toContain(confirmedAlpha.content);
      expect(e3Sha256(Buffer.from(delivery.content))).toBe(delivery.sha256);
      expect(delivery.content).not.toContain(betaChange);
      expect(delivery.record).toMatchObject({ owner: alpha.test, ownerFile: alpha.file, target: alpha.testArtifact,
        version: next, sourceRevision: deliveryDesign.revision, contextSha256: delivery.sha256,
        artifactAction: "write", active: true });
      const generatedTest = e4SiblingTestProgram(alpha, branches);
      expect(Buffer.from(generatedTest)).not.toEqual(initialTest);
      try {
        fs.writeFileSync(modulePath, generatedTest);
        await expectBadSource(() => completeGeneration({
          project, generationToken: delivery.token, changedFiles: [alpha.testArtifact],
        }));
      } finally {
        fs.writeFileSync(modulePath, initialTest);
      }
      const receipt = await e4WriteReceipt(project, delivery, generatedTest);
      expect(receipt).toMatchObject({ deliveryId: delivery.record.id, owner: alpha.test, ownerFile: alpha.file,
        target: alpha.testArtifact, version: next, active: true });
      const records = e4Data(await readGenerationRecords({ project, version: next }), "read the actual same-owner receipt");
      expect(records.deliveries).toContainEqual(delivery.record);
      expect(records.ledger.records.find(({ id }) => id === delivery.record.id)?.manifest.sources).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: "chunk", id: confirmedAlpha.id, view: "current",
          version: next, sha256: confirmedAlpha.source.sha256 })]),
      );
      expect(records.receipts).toContainEqual(receipt);

      await expectBadSource(planRestore, executeRestore);
      const beforePreview = managedSnapshot(root);
      const hostBefore = treeDigest(project.cwd, [".git", "project-docs"]);
      expect(hostBefore.get(moduleTreeKey)).toBe(e3Sha256(Buffer.from(generatedTest)));
      const preview = e4Data(await planRestore(), "preview restoration of the retained Alpha FSD TEST only");
      expect(preview).toMatchObject({ target: selection, preserveSpecs: true, issues: [] });
      expect(preview.files.filter(file => !file.startsWith("project-docs/"))).toEqual([alpha.testArtifact]);
      expectSameDigest(hostBefore, treeDigest(project.cwd, [".git", "project-docs"]));
      expectManagedUnchanged(root, beforePreview);
      const restored = e4Data(await executeRestore(preview.fingerprint), "restore the selected Alpha FSD TEST original");
      expect(restored).toMatchObject({ kind: "artifacts", phase: "tdd-confirm", restoredVersion: next.id, remoteChanged: false });
      expect(restored.files.filter(file => !file.startsWith("project-docs/"))).toEqual([alpha.testArtifact]);
      expect(fs.readFileSync(modulePath)).toEqual(initialTest);
      expect(fs.statSync(modulePath).mode & 0o7777).toBe(initialMode);
      const expectedHost = new Map(hostBefore).set(moduleTreeKey, e3Sha256(initialTest));
      expectSameDigest(expectedHost, treeDigest(project.cwd, [".git", "project-docs"]));
      const afterRestore = await e48Snapshot(project, next);
      for (const field of ["documents", "edges", "artifacts", "testCoverage"] as const) {
        expect(afterRestore[field]).toEqual(deliveryDesign[field]);
      }
      const restoredRecords = e4Data(await readGenerationRecords({ project, version: next }), "read restored owner evidence");
      expect(restoredRecords.receipts.find(({ id }) => id === receipt.id)).toMatchObject({ active: false });
      expect(restoredRecords.receipts.find(({ owner }) => owner === alphaImpl.root)).toMatchObject({ active: true });
      expect(await alphaSource()).toEqual(earlyAlpha);

      const reopened = e4Data(await reopenLayer({ project, layer: "fsd" }), "reopen for a real change to Alpha TEST");
      expect(reopened.phase).toBe("fsd-creating");
      expect(reopened.invalidatedTests).toContain(alpha.test);
      const localChange = "Alpha TEST must also verify failure recovery on the next valid input.";
      await e4SiblingReviewCurrent(fixture, next.id, "fsd", e4SiblingFsdScope(alpha),
        new Map([[alpha.test, localChange]]));
      const editedAlpha = (await e48Snapshot(project, next)).chunks.find(({ id }) => id === alpha.test);
      expect(editedAlpha?.content).toContain(localChange);
      expect(editedAlpha?.source.sha256).not.toBe(confirmedAlpha.source.sha256);
      await expectRefusal(["TDD_NOT_CONFIRMED"]);
    });
  });


  it("regenerates selected legacy artifacts, archives the decided auxiliary file, confirms and merges without changing old history", { timeout: 300_000 }, async () => {
    await e4WithEnvironment(async () => {
      const { fixture, plan, auxiliary, legacyHistory, origin } = await e4MigrationReady();
      const project = fixture.project;
      const current = e4Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "migration current");
      expect(current.semantic.migration?.baselineFingerprint).toBe(origin);
      const migration = current.semantic.migration!;
      expect(migration.artifacts.some((entry) => entry.path === e4TEST_ARTIFACT)).toBe(false);
      expect(migration.dispositions.artifacts.some((entry) => entry.source_path === e4TEST_ARTIFACT)).toBe(false);
      expect(migration.artifactStates.some((entry) => entry.sourcePath === e4TEST_ARTIFACT)).toBe(false);
      const selectedSources = new Set(migration.dispositions.artifacts.map((entry) => entry.source_path));
      expect([...selectedSources]).toEqual(["src/demo.ts"]);
      expect(migration.artifactStates.filter((entry) => selectedSources.has(entry.sourcePath)))
        .toEqual([expect.objectContaining({ sourcePath: "src/demo.ts", action: "regenerate", status: "verified" })]);
      for (const optional of migration.artifacts.filter((entry) => entry.owner === null)) {
        expect(selectedSources.has(optional.path)).toBe(false);
        expect(current.semantic.artifacts.some((entry) => entry.target === optional.path)).toBe(false);
        expect(e3Sha256(fs.readFileSync(path.join(fixture.base, optional.path)))).toBe(optional.sha256);
      }
      expect(fs.existsSync(path.join(fixture.base, auxiliary))).toBe(true);
      const originalAcceptance = e4Data(await E4Acceptance.readAcceptanceRecords({ project, version: e3VERSION }), "migration original executed TEST payloads");
      const originalGeneration = e4Data(await readGenerationRecords({ project,
        version: { kind: "version", id: e3VERSION } }), "migration original generated payloads");
      const testReceipts = originalGeneration.receipts.filter((entry) => entry.target === e4TEST_ARTIFACT);
      expect(testReceipts).toHaveLength(1);
      const newTestReceipt = testReceipts[0]!;
      expect(newTestReceipt).toMatchObject({ version: { kind: "version", id: e3VERSION }, tdd: e3TEST_FILE,
        target: e4TEST_ARTIFACT, artifactAction: "write", artifactSha256: e3Sha256(e4TestProgram), active: true });
      const testDeliveries = originalGeneration.deliveries.filter((entry) => entry.target === e4TEST_ARTIFACT);
      expect(testDeliveries).toHaveLength(1);
      const newTestDelivery = testDeliveries[0]!;
      expect(newTestDelivery).toMatchObject({ id: newTestReceipt.deliveryId,
        version: { kind: "version", id: e3VERSION }, tdd: e3TEST_FILE, target: e4TEST_ARTIFACT,
        artifactAction: "write", beforeArtifactSha256: null, active: true });
      const originals = e4Data(await readVersionArtifacts({ project, version: e3VERSION }), "migration new TEST original was absent");
      expect(originals.entries.filter((entry) => entry.target === e4TEST_ARTIFACT)).toEqual([
        { target: e4TEST_ARTIFACT, owner: e3TEST_ROOT, tdd: e3TEST_FILE, state: "absent" },
      ]);
      const processEvents = e4ReadEvents(fixture);
      const firstConfirmation = await e4Confirm(fixture, "ordinary migration before rework");
      e4ExpectFullPass(plan, firstConfirmation.acceptance, originalAcceptance.evidence);
      e4ExpectProcesses(fixture, processEvents, plan);
      const beforeReopen = e4Data(await E4Acceptance.readAcceptanceRecords({ project, version: e3VERSION }), "migration saved results before reopen");
      e4Data(await reopenLayer({ project, layer: "tdd" }), "migration actual TDD-only reopen");
      expect(e4Data(await readFinalConfirmation({ project, version: e3VERSION }), "migration reopen expires its actual first final confirmation")).toBeNull();
      await e4ReviewUnchangedLayer(fixture, e3VERSION, "tdd");
      const qualified = e4Data(await E4Acceptance.readCurrentAcceptanceFacts({ project, version: e3VERSION }), "migration current source-qualified original TEST facts");
      expect(qualified.generation.check.passed, JSON.stringify(qualified.generation.check.issues)).toBe(true);
      expect(qualified.generation.receipts.filter((entry) => entry.target === e4TEST_ARTIFACT)).toEqual([newTestReceipt]);
      expect(qualified.generation.deliveries.filter((entry) => entry.target === e4TEST_ARTIFACT)).toEqual([newTestDelivery]);
      expect(qualified.snapshot.migration?.artifactStates.some((entry) => entry.sourcePath === e4TEST_ARTIFACT)).toBe(false);
      expect(qualified.records.ledger.records).toEqual(beforeReopen.ledger.records);
      for (const original of originalGeneration.ledger.records) {
        expect(qualified.generation.ledger.records.find((entry) => entry.id === original.id)).toEqual(original);
      }
      const beforeReconfirm = e4ReadEvents(fixture);
      const confirmed = await e4Confirm(fixture);
      e4ExpectFullPass(qualified.currentPlan ?? plan, confirmed.acceptance, beforeReopen.evidence);
      e4ExpectProcesses(fixture, beforeReconfirm, qualified.currentPlan ?? plan);
      const beforeMerge = e4ReadEvents(fixture);
      expect(e4Data(await readFinalConfirmation({ project, version: e3VERSION }), "migration qualified final consumer")?.result).toEqual(confirmed);
      const merged = e4Data(await mergeVersion({ project, version: e3VERSION, accepted: true,
        confirmationToken: confirmed.confirmationToken }), "migration merge");
      expect(merged.merged).toBe(true);
      expect(e4ReadEvents(fixture)).toEqual(beforeMerge);
      expect(fs.existsSync(path.join(fixture.base, auxiliary))).toBe(false);
      expect(e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "migrated baseline").semantic.profile).toBe("spec-evolution/1");
      expect(e4Data(await readVersionSnapshot({ project, version: e3VERSION }), "migration history"))
        .toMatchObject({ phase: "merged", confirmationToken: null,
          binding: { docsCommit: null, docsAnchor: e3VERSION, hostCommit: confirmed.binding.hostCommit } });
      for (const [file, hash] of legacyHistory) expect(metaHistoryDigests(fixture.root.meta).get(file)).toBe(hash);
      expect(e4Data(await openVersion({ project, version: "v1.1" }), "ordinary successor"))
        .toMatchObject({ phase: "empty", basedOn: e3VERSION });
    });
  });

  it("adopts selected tracked-unowned raw bytes, preserves the optional file through artifact revert, and continues with ordinary reuse", { timeout: 300_000 }, async () => {
    await e3WithEnvironment(async () => {
      const { root, project } = await e2LegacyMigrationFixture();
      const selected = "tsconfig.json", optional = "vitest.config.ts";
      const original = Buffer.from('{"compilerOptions":{"strict":true,"target":"ES2022"},"include":["src/**/*.ts"]}\r\n');
      const optionalBytes = Buffer.from('export default { test: { environment: "node" } };\r\n');
      const fileReview: typeof e3ReviewSubmission = (context) => ({
        protocol: "interface-review/1", mutationId: e3MutationId("configuration-review"),
        requestFingerprint: context.request_fingerprint, reviewer: { kind: "human", identity: "configuration-file-contract" },
        items: context.targets.map((target) => {
          const contract = context.sources.find((entry) => entry.chunk_id === target.target_chunk);
          if (contract === undefined) throw new Error("Configuration review lost its actual contract");
          const lines = contract.content.split("\n"), first = lines.findIndex((line) => line.includes("#### tsconfig.json"));
          if (first < 0) throw new Error("Configuration has no complete file contract");
          const anchor = { sourceId: contract.source_id, startLine: first + 1, endLine: lines.length };
          return { targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
            checks: target.criteria.map((criterion) => ({ criterion, verdict: "supported" as const,
              rationale: "完整文件契约给出JSON字段、原文模式、错误和正常纳管顺序，独立测试消费真实文件。", anchors: [anchor] })),
            scenarios: target.required_scenario_kinds.map((kind, index) => ({ id: "configuration_" + kind + "_" + index,
              kind, api: "tsconfig.json", inputJson: JSON.stringify(kind === "invalid_input" ? "{" : { path: selected }),
              expectedResultJson: JSON.stringify(kind === "success" || kind === "compatibility"
                ? JSON.parse(original.toString("utf8")) : { settled: "rejected", error: { code: kind === "invalid_input" ? "SyntaxError" : "ENOENT" } }),
              continuation: "读取完整实际文件并按真实错误停止；成功继续独立TEST及版本确认。", basis: [anchor] })) };
        }),
      });
      fs.writeFileSync(path.join(root.cwd, selected), original);
      fs.writeFileSync(path.join(root.cwd, optional), optionalBytes);
      gitCommitAll(root.cwd, "existing unowned build configuration");
      const preflight = e3Data(await readMigrationPreflight({ project }), "unowned preflight");
      await e3OpenHistoricalMigration(project, preflight.baselineFingerprint);
      const snapshot = async () => e3Data(await readMutationSnapshot({ project,
        version: { kind: "version", id: e3VERSION } }), "unowned current source");
      await e3ReviewApply({ project, layer: "prd", scope: { kind: "prd", file: e3PRD_FILE },
        changes: e3MigrationChanges({ snapshot: (await snapshot()).semantic, layer: "prd", changes: e3PrdChanges() }) });
      e3Data(await confirmLayer({ project, layer: "prd" }), "unowned PRD");
      const configurationFsd = e3FsdChanges();
      for (const decision of configurationFsd.decisions) if (decision.action === "add") {
        decision.content = "<!-- @id:" + decision.id + " -->\n## 配置文件模块\n### 模块职责\n" +
          (decision.id === e3FSD_TEST ? "独立执行配置质量、文件单元和模块验收，核对真实JSON与未选文件。\n" : "维护完整现行构建配置及其原字节来源。\n") + "### 对外接口\n";
        if (decision.id === e3FSD_RESP) decision.content += [
          "#### tsconfig.json", "| 项目 | 完整文件契约 |", "| --- | --- |",
          "| 入口 | Node>=22，以fs.readFileSync(projectRoot/tsconfig.json,'utf8')后JSON.parse消费，非函数或异步API。 |",
          "| 输入 | 必填同路径UTF8 JSON；compilerOptions.strict:boolean=true，target:string=ES2022，include:string[]恰为[src/**/*.ts]；字段无缺省。 |",
          "| 结果 | 取得对应完整JSON对象；原CRLF字节和文件模式保留，解析成功仍需真实TEST和版本门禁。 |",
          "| 错误 | 非法JSON由JSON.parse抛SyntaxError，文件不存在由fs.readFileSync抛ENOENT；不补造内容、不自动重试。 |",
          "| 顺序 | 首次读取原文件后形成唯一TDD并显式reuse；单元、模块、质量TEST各自执行，最终确认后再合入。 |",
          "| 边界 | 重复读取同字节得到同值，读取无写入、Git、网络或并发协议；返工保留正文，artifacts revert仅恢复所选文件。 |", "",
        ].join("\n");
      }
      await e3ReviewApply({ project, layer: "fsd", scope: { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT },
        changes: e3MigrationChanges({ snapshot: (await snapshot()).semantic, layer: "fsd", changes: configurationFsd }) });
      const fsd = await snapshot(), records = e3Data(await readInterfaceReviewRecords({ project, version: e3VERSION }), "unowned review records");
      const review = e3Data(buildInterfaceReviewContext({ snapshot: fsd.semantic, existing: records.records }), "unowned review context");
      e3Data(await confirmLayer({ project, layer: "fsd", review: fileReview(review) }), "unowned FSD");
      const testBirth = e3TestTddBirth();
      for (const decision of testBirth.decisions) if (decision.action === "add") decision.content = decision.content.replaceAll(e3TEST_ARTIFACT, e4TEST_ARTIFACT);
      testBirth.graph.artifactBindings.set[0]!.target = e4TEST_ARTIFACT;
      await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST }, changes: testBirth });
      const discussed = e3Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST,
        scope: { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, includeArtifactPaths: [selected] }), "selected full original");
      const source = e3Data(await readMigrationArtifactSource({ project, version: e3VERSION, path: selected }), "selected actual file");
      expect(source.path).toBe(selected); expect(source.originalBytesMatch).toBe(true);
      expect(Buffer.from(source.original.bytes)).toEqual(original);
      expect(source.original.sha256).toBe(e3Sha256(original));
      expect(source.hostCommit).toBe(git(root.cwd, ["rev-parse", "HEAD"]));
      expect(JSON.stringify(discussed)).toContain(original.toString("utf8").replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/"/g, '\\"'));
      const state = e3Data(await readVersionSnapshot({ project }), "optional work state");
      expect(state.migration?.pendingArtifacts).not.toContain(optional);
      expect(state.migration?.artifactStates.some((entry) => entry.sourcePath === optional)).toBe(false);
      const originals = e3Data(await readVersionArtifacts({ project, version: e3VERSION }), "unselected original bytes");
      expect(originals.entries.some((entry) => entry.target === optional)).toBe(false);
      expect(fs.readFileSync(path.join(root.cwd, selected))).toEqual(original);
      expect(fs.readFileSync(path.join(root.cwd, optional))).toEqual(optionalBytes);
      const originalMode = fs.statSync(path.join(root.cwd, selected)).mode & 0o777;
      const optionalMode = fs.statSync(path.join(root.cwd, optional)).mode & 0o777;
      const implementation = e3ImplementationTddBirth();
      for (const decision of implementation.decisions) if (decision.action === "add") {
        decision.content = decision.content.replaceAll(e3IMPL_ARTIFACT, selected)
          .replace("实现唯一目标文件并保持 ESM 输出。", "完整保留已读UTF8构建JSON与原CRLF和文件模式，不生成函数导出。") +
          "\n实际配置strict=true,target=ES2022,include=[src/**/*.ts]；独立TEST核对原文哈希、非法JSON、缺失文件和未选配置。\n";
      }
      implementation.graph.artifactBindings.set[0]!.target = selected;
      implementation.migration = { protocol: "spec-migration/1", chunks: [], auxiliary_files: [], artifacts: [{
        source_path: selected, before_sha256: e3Sha256(original), action: "reuse", target_tdd_root: e3IMPL_ROOT,
        reason: "完整原配置已参与新设计，保持原路径、原字节和模式，不伪造生成回执。",
      }] };
      e3Data(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST, contextToken: discussed.contextToken,
        changes: implementation, includeArtifactPaths: [selected] }), "original configuration adoption");
      await e3ReviewTestDesignAfterCoverageBirth(project);
      e3Data(await confirmLayer({ project, layer: "tdd" }), "source-bound first reuse");
      const fixture: E4Fixture = { base: root.cwd, root, project, baseline: (await snapshot()), startBytes: original };
      const program = (epoch: number) => [
        "'use strict'; const assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto');",
        "const raw=fs.readFileSync('tsconfig.json'),config=JSON.parse(raw.toString('utf8'));",
        "const hash=b=>crypto.createHash('sha256').update(b).digest('hex');",
        "assert.equal(hash(raw)," + JSON.stringify(e3Sha256(original)) + ");assert.equal(config.compilerOptions.strict,true);",
        "assert.equal(config.compilerOptions.target,'ES2022');assert.deepEqual(config.include,['src/**/*.ts']);",
        "assert.equal(hash(fs.readFileSync('vitest.config.ts'))," + JSON.stringify(e3Sha256(optionalBytes)) + ");",
        "const run=process.argv[2];if(run==='quality_generation_test')assert.throws(()=>JSON.parse('{'),SyntaxError);",
        "else if(run==='unit_generation_impl')assert.ok(raw.includes(13));",
        "else if(run==='module_generation')assert.throws(()=>fs.readFileSync('missing-config.json'),{code:'ENOENT'});",
        "else throw Error('unexpected run '+run);console.log('configuration independent assertions completed epoch=" + epoch + " '+run);", "",
      ].join("\n");
      await e4WriteReceipt(project, await e4Prepare(project, e3TEST_FILE), program(1));
      const firstRecords = e3Data(await readGenerationRecords({ project, version: { kind: "version", id: e3VERSION } }), "first adoption records");
      expect(firstRecords.reuses.filter((entry) => entry.active && entry.target === selected)).toHaveLength(1);
      expect(firstRecords.receipts.some((entry) => entry.target === selected)).toBe(false);
      const revertTarget = { kind: "artifacts" as const, version: e3VERSION, tdds: [e3IMPL_FILE] };
      const untouchedOriginals = e3Data(await readVersionArtifacts({ project, version: e3VERSION }), "untouched reuse has no saved original");
      expect(untouchedOriginals.entries.some((entry) => entry.target === selected)).toBe(false);
      const untouched = treeDigest(root.cwd);
      const noOriginal = e4Failure(await planRevert({ project, target: revertTarget }), "SOURCE_MISSING");
      expect(noOriginal.error).toBe("TDD has no artifact original in this round: " + e3IMPL_FILE);
      expectSameDigest(untouched, treeDigest(root.cwd));
      const attemptedWrite = await e4Prepare(project, e3IMPL_FILE);
      expect(attemptedWrite.record).toMatchObject({ target: selected, artifactAction: "write",
        beforeArtifactSha256: e3Sha256(original), active: true });
      const preparedOriginals = e3Data(await readVersionArtifacts({ project, version: e3VERSION }), "write preparation saves the selected original");
      const preparedOriginal = preparedOriginals.entries.find((entry) => entry.target === selected);
      if (preparedOriginal === undefined || preparedOriginal.state === "absent") throw new Error("The selected write must retain its original");
      expect(preparedOriginal).toMatchObject({
        owner: e3IMPL_ROOT, tdd: e3IMPL_FILE, sha256: e3Sha256(original), mode: originalMode,
      });
      expect(Buffer.from(e3Data(await readArtifactOriginalBytes(project, e3VERSION, preparedOriginal), "read the selected write original")))
        .toEqual(original);
      expect({ ...preparedOriginals, entries: preparedOriginals.entries.filter((entry) => entry.target !== selected) }).toEqual(untouchedOriginals);
      // This attempted write has no completion receipt; the user discards its actual changed bytes.
      const pendingBytes = Buffer.concat([original, Buffer.from(" \r\n")]);
      fs.writeFileSync(path.join(root.cwd, selected), pendingBytes);
      expect(fs.readFileSync(path.join(root.cwd, selected))).toEqual(pendingBytes);
      expect(pendingBytes).not.toEqual(original);
      const changedSource = e3Data(await readMigrationArtifactSource({ project, version: e3VERSION, path: selected }), "selected original after the actual write");
      expect(changedSource).toMatchObject({ path: selected, hostCommit: source.hostCommit,
        baselineFingerprint: preflight.baselineFingerprint, originFingerprint: source.originFingerprint, originalBytesMatch: false });
      expect(changedSource.original).toMatchObject({ state: "loaded", sha256: e3Sha256(original), mode: originalMode });
      expect(Buffer.from(changedSource.original.bytes)).toEqual(original);
      expect(changedSource.current).toMatchObject({ target: selected, state: "loaded", sha256: e3Sha256(pendingBytes), mode: originalMode });
      if (changedSource.current.state !== "loaded") throw new Error("Selected artifact current bytes were not loaded");
      expect(Buffer.from(changedSource.current.bytes)).toEqual(pendingBytes);
      const preview = e3Data(await planRevert({ project, target: revertTarget }), "adopted original revert");
      expect(preview.files).toContain(selected); expect(preview.files).not.toContain(optional);
      e3Data(await executeRevert({ project, target: revertTarget, expectedFingerprint: preview.fingerprint, confirm: true }), "adopted original restored");
      expect(await resolveGenerationToken({ project, generationToken: attemptedWrite.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      expect(fs.readFileSync(path.join(root.cwd, selected))).toEqual(original);
      expect(fs.statSync(path.join(root.cwd, selected)).mode & 0o777).toBe(originalMode);
      expect(fs.readFileSync(path.join(root.cwd, optional))).toEqual(optionalBytes);
      expect(fs.statSync(path.join(root.cwd, optional)).mode & 0o777).toBe(optionalMode);
      e3Data(await reopenLayer({ project, layer: "tdd" }), "fresh adoption analysis");
      const scope = { kind: "tdd" as const, file: e3IMPL_FILE, parent: e3FSD_RESP };
      const newDiscussion = e3Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope,
        includeArtifactPaths: [selected] }), "selected original reanalysis");
      e3Data(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST, contextToken: newDiscussion.contextToken,
        includeArtifactPaths: [selected], changes: { graph: emptyGraph(), migration: implementation.migration!,
          decisions: [] } }), "fresh review of the selected original and its unchanged design");
      await e3ReviewTestDesignAfterCoverageBirth(project);
      e3Data(await confirmLayer({ project, layer: "tdd" }), "fresh adoption reuse");
      await e4WriteReceipt(project, await e4Prepare(project, e3TEST_FILE), program(2));
      const configure = async (version: string) => {
        const current = e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: version } }), "configuration TEST source");
        const runs: E4Acceptance.TestRun[] = current.semantic.testCoverage.flatMap((coverage) => coverage.requiredRuns.map((run) => ({
          id: run.id, target: coverage.test, testTdd: run.testTdd, scenario: run.scenario, after: [],
          command: { executable: process.execPath, args: [path.join(root.cwd, e4TEST_ARTIFACT), run.id], cwd: root.cwd, timeoutMs: 10_000 },
        })));
        const plan = e3Data(E4Acceptance.planAcceptance({ version, snapshot: current.semantic, affected: [], configuredRuns: runs,
          generation: e3Data(await readGenerationRecords({ project, version: { kind: "version", id: version } }), "configuration evidence"),
          existing: e3Data(await E4Acceptance.readAcceptanceRecords({ project, version }), "configuration TEST records").evidence,
          sources: e3Data(await E4Acceptance.readAcceptanceSources({ project, version, configuredRuns: runs }), "configuration actual sources"),
        }), "configuration TEST plan");
        const configured = e3Data(await E4Acceptance.configureAcceptance({ project, command: "independent JSON quality unit module", plan }), "configuration acceptance");
        if (configured.plan === null) throw new Error("Configuration TEST plan missing");
        return configured.plan;
      };
      const plan = await configure(e3VERSION);
      const confirmed = await e4Confirm(fixture);
      e4ExpectFullPass(plan, confirmed.acceptance);
      e3Data(await mergeVersion({ project, version: e3VERSION, accepted: true, confirmationToken: confirmed.confirmationToken }), "adoption merge");
      const historyBytes = fs.readFileSync(metaPathOf(root, e3VERSION));
      e3Data(await openVersion({ project, version: "v1.1" }), "ordinary adoption successor");
      for (const layer of ["prd", "fsd", "tdd"] as const) await e4ReviewUnchangedLayer(fixture, "v1.1", layer, fileReview);
      const normal = e3Data(await readGenerationRecords({ project, version: { kind: "version", id: "v1.1" } }), "ordinary source reuse");
      expect(normal.receipts).toEqual([]); expect(normal.deliveries).toEqual([]);
      expect(normal.reuses.filter((entry) => entry.active)).toHaveLength(2);
      expect(normal.reuses.find((entry) => entry.target === selected)?.source?.version).toBe(e3VERSION);
      expect(fs.readFileSync(path.join(root.cwd, selected))).toEqual(original);
      expect(fs.readFileSync(metaPathOf(root, e3VERSION))).toEqual(historyBytes);
      expect(fs.readFileSync(path.join(root.cwd, selected))).toEqual(original);
      expect(fs.statSync(path.join(root.cwd, selected)).mode & 0o777).toBe(originalMode);
      expect(fs.readFileSync(path.join(root.cwd, optional))).toEqual(optionalBytes);
      expect(fs.statSync(path.join(root.cwd, optional)).mode & 0o777).toBe(optionalMode);
    });
  });
});



// Governance module cases
{
const fs = fsForGovernance;

const path = pathForGovernance;

const os = osForGovernance;

const readLayerLifecycleState = readHistoricalLayerLifecycleState;

const temporaryRoots = new Set<string>();

const inheritedGitPaths = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE",
  "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE",
];

type Snapshot = Record<string, string>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd, encoding: "utf8", windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function treeSnapshot(directory: string): Snapshot {
  const entries: Snapshot = {};
  const walk = (current: string): void => {
    for (const name of fs.readdirSync(current).sort()) {
      const file = path.join(current, name);
      const relative = path.relative(directory, file).replace(/\\/g, "/");
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) entries[relative] = `link:${fs.readlinkSync(file)}`;
      else if (stat.isDirectory()) {
        entries[`${relative}/`] = "directory";
        walk(file);
      } else entries[relative] = fs.readFileSync(file).toString("base64");
    }
  };
  walk(directory);
  return entries;
}

function chunk(id: string, body: string): string {
  return `<!-- @id:${id} -->\n## ${id}\n\n${body}\n`;
}

const GOVERNANCE_E2_VERSION = "v1.0";


const GOVERNANCE_E2_PRD = "[PRD]-governance_e2";

const GOVERNANCE_E2_REQUIREMENT = `${GOVERNANCE_E2_PRD}:inputs`;

const GOVERNANCE_E2_PRD_FILE = `prd/${GOVERNANCE_E2_PRD}.md`;

const GOVERNANCE_E2_FSD = "[FSD]-governance_e2";

const GOVERNANCE_E2_FSD_FILE = `fsd/${GOVERNANCE_E2_FSD}.md`;

const GOVERNANCE_E2_RESPONSIBILITY = `${GOVERNANCE_E2_FSD}:engine`;

const GOVERNANCE_E2_MODULE_TEST = `${GOVERNANCE_E2_FSD}:TEST`;

const GOVERNANCE_E2_IMPL = "[TDD]-governance_e2_impl";

const GOVERNANCE_E2_IMPL_TEST = `${GOVERNANCE_E2_IMPL}:TEST`;

const GOVERNANCE_E2_IMPL_FILE = `tdd/${GOVERNANCE_E2_IMPL}.md`;

const GOVERNANCE_E2_TESTS = "[TDD]-governance_e2_tests";

const GOVERNANCE_E2_TESTS_TEST = `${GOVERNANCE_E2_TESTS}:TEST`;

const GOVERNANCE_E2_TESTS_FILE = `tdd/${GOVERNANCE_E2_TESTS}.md`;

const GOVERNANCE_E2_IMPL_TARGET = "src/governance-e2.cjs";

const GOVERNANCE_E2_TEST_TARGET = "tests/governance-e2.test.cjs";

const GOVERNANCE_E2_CRITERIA = [
  "D19.01", "D19.02", "D19.03", "D19.04", "D19.05", "D19.06",
  "D19.07", "D19.08", "D19.09", "D19.10", "D19.11", "D19.12",
] as const;

interface GovernanceE2Fixture {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  configPath: string;
}

interface GovernanceE2ChunkInput {
  id: Protocol.ChunkId;
  layer: Protocol.Layer;
  role: Specs.Chunk["role"];
  containingChunk: Protocol.ChunkId | null;
  title: string;
  raw: string;
}

let governanceE2Sequence = 0;

function governanceE2Sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

function governanceE2Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    const issues = result.details?.issues.map((issue) => `${issue.code}:${issue.message}`).join(" | ") ?? "";
    throw new Error(`${label}: ${result.code}: ${result.error}${issues === "" ? "" : ` | ${issues}`}`);
  }
  return result.data;
}

function governanceE2Failure<T>(result: Protocol.Result<T>, code: Protocol.ErrorCode): Protocol.Failure {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error(`expected ${code}, received success`);
  expect(result.code).toBe(code);
  return result;
}

function governanceE2TemporaryRoot(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryRoots.add(directory);
  return directory;
}

async function governanceE2CommitWrites(input: {
  writeSets: Foundation.WriteSet[];
  label: string;
}): Promise<void> {
  const fileSets = input.writeSets.filter((set) => set.changes.length > 0);
  expect(fileSets.length, `${input.label} must contain a real write set`).toBeGreaterThan(0);
  const result = governanceE2Data(await applyFileSets({ fileSets }), input.label);
  expect(result.changed.length, `${input.label} must persist real fixture files`).toBeGreaterThan(0);
}

function seedHistoricalGovernanceGraph(project: Protocol.ProjectContext): void {
  // Seed the empty Node /1 envelope before opening or committing any version.
  const graph = governanceE2Data(encodeIndexedGraph({
    nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
  }), "encode the canonical historical governance graph");
  fs.writeFileSync(path.join(project.metaRoot, "specgraph.yaml"), graph);
}

function governanceE2Document(
  file: Protocol.SpecFile,
  version: Protocol.VersionRef,
  inputs: readonly GovernanceE2ChunkInput[],
): { document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } {
  let content = "";
  let line = 1;
  const chunks: Specs.Chunk[] = [];
  const ranges: Specs.ChunkRange[] = [];
  for (const input of inputs) {
    const raw = input.raw.endsWith("\n") ? input.raw : `${input.raw}\n`;
    const startByte = Buffer.byteLength(content, "utf8");
    const startLine = line;
    content += raw;
    line += raw.split("\n").length - 1;
    const endByte = Buffer.byteLength(content, "utf8");
    const sha256 = governanceE2Sha256(raw);
    ranges.push({ id: input.id, startByte, endByte, sha256 });
    chunks.push({
      id: input.id,
      file,
      layer: input.layer,
      title: input.title,
      content: raw,
      source: { file, chunk: input.id, version: structuredClone(version), sha256 },
      summary: null,
      startLine,
      containingChunk: input.containingChunk,
      role: input.role,
    });
  }
  return {
    document: {
      file,
      version: structuredClone(version),
      content,
      sha256: governanceE2Sha256(content),
      headerEndByte: 0,
      chunks: ranges,
    },
    chunks,
  };
}

function governanceE2FsdChunk(
  id: Protocol.ChunkId,
  title: string,
  body: string,
  publicInterface = "",
): string {
  return [
    `<!-- @id:${id} -->`,
    `## ${title}`,
    body,
    "### 对外接口",
    publicInterface,
    "",
  ].join("\n");
}

function governanceE2TddChunk(id: Protocol.ChunkId, title: string, body: string): string {
  return [`<!-- @id:${id} -->`, `## ${title}`, body, ""].join("\n");
}

function governanceE2Requirement(note: string): string {
  return chunk(GOVERNANCE_E2_REQUIREMENT,
    "**用户故事:** 作为维护者，我希望门禁能核对输入来源，以便调用者获得可处理的结论。\n\n" +
    `#### 验收标准\n1. WHEN 调用门禁 THEN 系统 SHALL ${note}。\n`);
}

function governanceE2Semantic(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  contract = "export function govern(input: string): Promise<{ accepted: boolean }>;",
): Specs.Snapshot {
  const prd = governanceE2Document(GOVERNANCE_E2_PRD_FILE, version, [{
    id: GOVERNANCE_E2_PRD,
    layer: "prd",
    role: "root",
    containingChunk: null,
    title: "Governance E2 product",
    raw: [
      `<!-- @id:${GOVERNANCE_E2_PRD} -->`,
      "## Governance E2 product",
      "治理门禁必须基于真实规格、接口审阅和制品事实。",
      "",
    ].join("\n"),
  }, {
    id: GOVERNANCE_E2_REQUIREMENT,
    layer: "prd",
    role: "responsibility",
    containingChunk: GOVERNANCE_E2_PRD,
    title: GOVERNANCE_E2_REQUIREMENT,
    raw: governanceE2Requirement("核对输入的完整来源"),
  }]);
  const fsd = governanceE2Document(GOVERNANCE_E2_FSD_FILE, version, [
    {
      id: GOVERNANCE_E2_FSD,
      layer: "fsd",
      role: "root",
      containingChunk: null,
      title: "Governance E2 module",
      raw: governanceE2FsdChunk(
        GOVERNANCE_E2_FSD,
        "Governance E2 module",
        "模块协调结构、审阅与文件事实。",
      ),
    },
    {
      id: GOVERNANCE_E2_RESPONSIBILITY,
      layer: "fsd",
      role: "responsibility",
      containingChunk: GOVERNANCE_E2_FSD,
      title: "engine responsibility",
      raw: governanceE2FsdChunk(
        GOVERNANCE_E2_RESPONSIBILITY,
        "engine responsibility",
        "读取完整来源并返回可处理的门禁结论。",
        contract,
      ),
    },
    {
      id: GOVERNANCE_E2_MODULE_TEST,
      layer: "fsd",
      role: "test",
      containingChunk: GOVERNANCE_E2_FSD,
      title: "TEST module acceptance",
      raw: governanceE2FsdChunk(
        GOVERNANCE_E2_MODULE_TEST,
        "TEST module acceptance",
        "验证结构、审阅、目标文件和陈旧输入的组合边界。",
      ),
    },
  ]);
  const implementation = governanceE2Document(GOVERNANCE_E2_IMPL_FILE, version, [
    {
      id: GOVERNANCE_E2_IMPL,
      layer: "tdd",
      role: "root",
      containingChunk: null,
      title: "governance implementation",
      raw: governanceE2TddChunk(
        GOVERNANCE_E2_IMPL,
        "governance implementation",
        "实现只读治理协调并区分缺失、不可读和陈旧来源。",
      ),
    },
    {
      id: GOVERNANCE_E2_IMPL_TEST,
      layer: "tdd",
      role: "test",
      containingChunk: GOVERNANCE_E2_IMPL,
      title: "governance implementation TEST",
      raw: governanceE2TddChunk(
        GOVERNANCE_E2_IMPL_TEST,
        "governance implementation TEST",
        "验证实际输入、错误分支与无写副作用。",
      ),
    },
  ]);
  const tests = governanceE2Document(GOVERNANCE_E2_TESTS_FILE, version, [
    {
      id: GOVERNANCE_E2_TESTS,
      layer: "tdd",
      role: "root",
      containingChunk: null,
      title: "governance module tests",
      raw: governanceE2TddChunk(
        GOVERNANCE_E2_TESTS,
        "governance module tests",
        "组合验证模块验收与实现文件单元判据。",
      ),
    },
    {
      id: GOVERNANCE_E2_TESTS_TEST,
      layer: "tdd",
      role: "test",
      containingChunk: GOVERNANCE_E2_TESTS,
      title: "governance module tests TEST",
      raw: governanceE2TddChunk(
        GOVERNANCE_E2_TESTS_TEST,
        "governance module tests TEST",
        "验证测试制品本身可以独立收集并准确报告失败。",
      ),
    },
  ]);
  const withoutRevision: Omit<Specs.Snapshot, "revision"> = {
    profile: "spec-evolution/1",
    project: structuredClone(project),
    version,
    chunks: [...prd.chunks, ...fsd.chunks, ...implementation.chunks, ...tests.chunks],
    edges: [
      { src: GOVERNANCE_E2_PRD, dst: GOVERNANCE_E2_FSD, rel: "derives" },
      { src: GOVERNANCE_E2_REQUIREMENT, dst: GOVERNANCE_E2_RESPONSIBILITY, rel: "derives" },
      { src: GOVERNANCE_E2_RESPONSIBILITY, dst: GOVERNANCE_E2_IMPL, rel: "details" },
      { src: GOVERNANCE_E2_MODULE_TEST, dst: GOVERNANCE_E2_TESTS, rel: "details" },
    ],
    documents: [prd.document, fsd.document, implementation.document, tests.document],
    artifacts: [
      { tdd: GOVERNANCE_E2_IMPL_FILE, owner: GOVERNANCE_E2_IMPL, target: GOVERNANCE_E2_IMPL_TARGET },
      { tdd: GOVERNANCE_E2_TESTS_FILE, owner: GOVERNANCE_E2_TESTS, target: GOVERNANCE_E2_TEST_TARGET },
    ],
    testCoverage: [
      {
        test: GOVERNANCE_E2_MODULE_TEST,
        kind: "module",
        subjects: [GOVERNANCE_E2_RESPONSIBILITY],
        testTdds: [GOVERNANCE_E2_TESTS_FILE],
        childTests: [],
        unitTargets: [GOVERNANCE_E2_IMPL_TEST],
        requiredRuns: [{
          id: "module_governance_e2",
          testTdd: GOVERNANCE_E2_TESTS_FILE,
          scenario: GOVERNANCE_E2_TESTS_TEST,
        }],
      },
      {
        test: GOVERNANCE_E2_IMPL_TEST,
        kind: "unit",
        subjects: [GOVERNANCE_E2_IMPL],
        testTdds: [GOVERNANCE_E2_TESTS_FILE],
        childTests: [],
        unitTargets: [],
        requiredRuns: [{ id: "unit_governance_e2", testTdd: GOVERNANCE_E2_TESTS_FILE, scenario: null }],
      },
      {
        test: GOVERNANCE_E2_TESTS_TEST,
        kind: "unit",
        subjects: [GOVERNANCE_E2_TESTS],
        testTdds: [GOVERNANCE_E2_TESTS_FILE],
        childTests: [],
        unitTargets: [],
        requiredRuns: [{ id: "quality_governance_e2", testTdd: GOVERNANCE_E2_TESTS_FILE, scenario: null }],
      },
    ],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  };
  return {
    ...withoutRevision,
    revision: governanceE2Data(hashSnapshot(withoutRevision), "hash governance E2 snapshot"),
  };
}

function governanceE2Required(snapshot: Specs.Snapshot, layer: Protocol.Layer): Protocol.ChunkId[] {
  return snapshot.chunks
    .filter((chunk) => chunk.layer === layer)
    .map((chunk) => chunk.id)
    .sort();
}

async function governanceE2CreateProject(): Promise<GovernanceE2Fixture> {
  const cwd = governanceE2TemporaryRoot("ait-governance-e2-");
  const projectDocs = path.join(cwd, "project-docs");
  const docsRoot = path.join(projectDocs, "docs");
  const metaRoot = path.join(projectDocs, ".meta");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });
  const project: Protocol.ProjectContext = { cwd, docsRoot, metaRoot };
  const configPath = path.join(metaRoot, "config.yaml");
  fs.writeFileSync(configPath, [
    "generation_receipts:",
    "  enforcement: report",
    "target_file_existence:",
    "  enforcement: warn",
    "derives_residue:",
    "  enforcement: warn",
    "artifact_scopes:",
    "  tests/:",
    "    parent_suffix: ':TEST'",
    "    enforcement: warn",
    "",
  ].join("\n"));
  const initial = governanceE2Data(emptySpecState({ project }), "empty governance E2 state");
  const fixture: GovernanceE2Fixture = {
    project,
    version: GOVERNANCE_E2_VERSION,
    configPath,
  };
  await governanceE2CommitWrites({
    writeSets: [initial.writes],
    label: "initialize governance E2 project",
  });
  seedHistoricalGovernanceGraph(project);
  return fixture;
}

async function governanceE2ApplyDesign(fixture: GovernanceE2Fixture, design: Specs.Snapshot,
  layer: Protocol.Layer, scope: SpecScope): Promise<void> {
  const graph = emptyGraph();
  const nodes = design.chunks.filter((entry) => entry.file === scope.file);
  const ids = new Set(nodes.map(({ id }) => id));
  graph.nodes.set = nodes.map(({ id, containingChunk, role }) => ({ id, file: scope.file, layer, containingChunk, role }));
  graph.add = design.edges.filter((edge) => ids.has(edge.dst));
  graph.artifactBindings.set = design.artifacts.filter((binding) => binding.tdd === scope.file);
  if (layer === "tdd") {
    // The test TDD introduces the module runs; the implementation TDD adds its unit TEST.
    graph.testCoverage.set = design.testCoverage
      .filter((coverage) => ids.has(coverage.test) || coverage.test === GOVERNANCE_E2_MODULE_TEST)
      .map((coverage) => scope.file === GOVERNANCE_E2_TESTS_FILE && coverage.kind === "module"
        ? { ...coverage, unitTargets: [] } : coverage);
  }
  await governanceFlowApply({ fixture, layer, scope, changes: {
    graph, decisions: nodes.map(({ id, content }, index) => governanceFlowAdd(id, scope.file, content, nodes[index - 1]?.id ?? null)),
  } });
}

async function governanceE2OpenFirst(fixture: GovernanceE2Fixture): Promise<Specs.Snapshot> {
  expect(governanceE2Data(await openVersion({ project: fixture.project, version: fixture.version }),
    "open the first empty governance version")).toMatchObject({ phase: "empty", basedOn: null });
  const design = governanceE2Semantic(fixture.project, { kind: "version", id: fixture.version });
  await governanceE2ApplyDesign(fixture, design, "prd", { kind: "prd", file: GOVERNANCE_E2_PRD_FILE });
  expect(governanceE2Data(await confirmLayer({ project: fixture.project, layer: "prd" }),
    "confirm the original governance PRD").phase).toBe("prd-confirm");
  await governanceE2ApplyDesign(fixture, design, "fsd", { kind: "fsd", file: GOVERNANCE_E2_FSD_FILE, parent: GOVERNANCE_E2_PRD });
  return design;
}

async function governanceE2ApplyTdd(fixture: GovernanceE2Fixture, design: Specs.Snapshot): Promise<void> {
  const tests = { kind: "tdd", file: GOVERNANCE_E2_TESTS_FILE, parent: GOVERNANCE_E2_MODULE_TEST } as const;
  await governanceE2ApplyDesign(fixture, design, "tdd", tests);
  await governanceE2ApplyDesign(fixture, design, "tdd",
    { kind: "tdd", file: GOVERNANCE_E2_IMPL_FILE, parent: GOVERNANCE_E2_RESPONSIBILITY });
  expect((await governanceFlowEdit({ fixture, layer: "tdd", scope: tests })).applied.changed).toEqual([]);
}

async function governanceE2ConfirmDesign(fixture: GovernanceE2Fixture): Promise<Specs.Snapshot> {
  const { project } = fixture;
  const design = await governanceE2OpenFirst(fixture);
  expect(governanceE2Data(await confirmLayer({ project, layer: "fsd",
    review: governanceE2Submission(await governanceE2ReviewContext(fixture)),
  }), "confirm the governance FSD").phase).toBe("fsd-confirm");
  await governanceE2ApplyTdd(fixture, design);
  expect(governanceE2Data(await confirmLayer({ project, layer: "tdd" }),
    "confirm the governance file designs").phase).toBe("tdd-confirm");
  return design;
}

async function governanceE2ReviewContext(fixture: GovernanceE2Fixture): Promise<InterfaceReviewContext> {
  const snapshot = governanceE2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "version", id: fixture.version },
  }), "read governance review snapshot");
  const records = governanceE2Data(await readInterfaceReviewRecords({
    project: fixture.project,
    version: fixture.version,
  }), "read governance review records");
  return governanceE2Data(buildInterfaceReviewContext({
    snapshot: snapshot.semantic,
    existing: records.records,
  }), "build governance review context");
}

function governanceE2Anchor(
  context: InterfaceReviewContext,
  target: Protocol.ChunkId,
): ReviewAnchor {
  const source = context.sources.find((candidate) =>
    candidate.chunk_id === target && candidate.content.trim().length > 0);
  if (source === undefined) throw new Error(`missing interface source for ${target}`);
  const lines = source.content.split("\n");
  const line = Math.max(0, lines.findIndex((value) => value.trim().length > 0));
  return { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
}

function governanceE2Submission(
  context: InterfaceReviewContext,
  blocked = false,
): InterfaceReviewSubmission {
  return {
    protocol: "interface-review/1",
    mutationId: `governance-review-${String(++governanceE2Sequence).padStart(6, "0")}`,
    requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "governance-e2-tests" },
    items: context.targets.map((target) => {
      const anchor = governanceE2Anchor(context, target.target_chunk);
      return {
        targetChunk: target.target_chunk,
        sourceFingerprint: target.source_fingerprint,
        checks: GOVERNANCE_E2_CRITERIA.map((criterion, index) => ({
          criterion,
          verdict: blocked && index === 0 ? "blocked" as const : "supported" as const,
          rationale: blocked && index === 0
            ? "The current source leaves the required entry and failure boundary unresolved."
            : `${criterion} is supported by the delivered interface input, result, failure, and ordering contract.`,
          anchors: [{ ...anchor }],
        })),
        scenarios: target.required_scenario_kinds.map((kind, index) => ({
          id: `${kind}_${index + 1}`,
          kind,
          api: "govern",
          inputJson: JSON.stringify({ input: kind }),
          expectedResultJson: JSON.stringify({ accepted: kind === "success", branch: kind }),
          continuation: `The caller handles the ${kind} branch without private state.`,
          basis: [{ ...anchor }],
        })),
      };
    }),
  };
}

function governanceE2TargetPath(
  fixture: GovernanceE2Fixture,
  target: Protocol.ProjectPath,
): string {
  return path.resolve(fixture.project.cwd, ...target.split("/"));
}

function governanceE2DocumentPath(
  snapshot: Specs.MutationSnapshot,
  file: Protocol.SpecFile,
): string {
  const entry = snapshot.storage.entries.find((candidate) =>
    candidate.key.role === "document" && candidate.key.file === file);
  if (entry === undefined) throw new Error(`missing storage entry for ${file}`);
  return path.resolve(snapshot.semantic.project.cwd, ...entry.path.split("/"));
}

const GOVERNANCE_FLOW_PRD = "[PRD]-governance_flow";

const GOVERNANCE_FLOW_REQUIREMENT = `${GOVERNANCE_FLOW_PRD}:workflow`;

const GOVERNANCE_FLOW_PRD_FILE = `prd/${GOVERNANCE_FLOW_PRD}.md`;

const GOVERNANCE_FLOW_FSD = "[FSD]-governance_flow";

const GOVERNANCE_FLOW_RESPONSIBILITY = `${GOVERNANCE_FLOW_FSD}:orchestrator`;

const GOVERNANCE_FLOW_TEST = `${GOVERNANCE_FLOW_FSD}:TEST`;

const GOVERNANCE_FLOW_FSD_FILE = `fsd/${GOVERNANCE_FLOW_FSD}.md`;

const GOVERNANCE_FLOW_CHILD = "[FSD]-governance_flow-orchestrator";

const GOVERNANCE_FLOW_CHILD_RESPONSIBILITY = `${GOVERNANCE_FLOW_CHILD}:engine`;

const GOVERNANCE_FLOW_CHILD_TEST = `${GOVERNANCE_FLOW_CHILD}:TEST`;

const GOVERNANCE_FLOW_CHILD_FILE = `fsd/${GOVERNANCE_FLOW_CHILD}.md`;

const GOVERNANCE_FLOW_REQUEST = "逐层处置真实影响，完整保留来源、明确决定和失败时的原始字节。";

const GOVERNANCE_MODULE_TARGET = "tests/governance-flow-module.cjs";

const GOVERNANCE_LEAF_TARGET = "tests/governance-flow-leaf-module.cjs";

const GOVERNANCE_UNIT_TARGET = "tests/governance-flow-engine.test.cjs";

type GovernanceGraphFormat = "ait-specgraph/1" | "ait-specgraph/2";

function governanceModuleCoverage(leaf: boolean, unitTargets: string[] = []): Specs.TestCoverage {
  return {
    test: leaf ? GOVERNANCE_FLOW_CHILD_TEST : GOVERNANCE_FLOW_TEST,
    kind: "module",
    subjects: [leaf ? GOVERNANCE_FLOW_CHILD_RESPONSIBILITY : GOVERNANCE_FLOW_RESPONSIBILITY],
    testTdds: [], childTests: [], unitTargets,
    requiredRuns: [{ id: leaf ? "governance_leaf" : "governance_module", scenario: null }],
  };
}

function governanceFlowAdd(
  id: string, file: string, content: string, after: string | null,
): Specs.Decision {
  return { id, action: "add", content, placement: { file, after }, reason: `建立真实规格 ${id}` };
}

function governanceFlowRequirement(note: string): string {
  return chunk(GOVERNANCE_FLOW_REQUIREMENT,
    "**用户故事:** 作为维护者，我希望所有受影响设计有明确处置，以便层确认不遗漏旧设计。\n\n" +
    `#### 验收标准\n1. WHEN 上游变化 THEN 系统 SHALL ${note}。\n`);
}

async function governanceFlowSnapshot(fixture: GovernanceE2Fixture): Promise<Specs.MutationSnapshot> {
  return governanceE2Data(await readMutationSnapshot({
    project: fixture.project, version: { kind: "version", id: fixture.version },
  }), "read real governance layer snapshot");
}

function governanceFlowInitializeRepositories(project: Protocol.ProjectContext): void {
  fs.writeFileSync(path.join(project.cwd, ".gitignore"), "project-docs/\n");
  for (const repository of [project.cwd, path.dirname(project.docsRoot)]) {
    git(repository, "init", "--quiet", "--initial-branch=main");
    git(repository, "add", "-A");
    git(repository, "commit", "--quiet", "-m", "empty governance fixture baseline");
  }
}

async function governanceFlowOpen(withRepositories = false, format: GovernanceGraphFormat = "ait-specgraph/1"): Promise<GovernanceE2Fixture> {
  const cwd = governanceE2TemporaryRoot("ait-governance-lifecycle-");
  const project = {
    cwd,
    docsRoot: path.join(cwd, "project-docs", "docs"),
    metaRoot: path.join(cwd, "project-docs", ".meta"),
  };
  fs.mkdirSync(project.docsRoot, { recursive: true });
  fs.mkdirSync(project.metaRoot, { recursive: true });
  const configPath = path.join(project.metaRoot, "config.yaml");
  fs.writeFileSync(configPath, stringifyYaml({
    generation_receipts: { enforcement: "report" },
    target_file_existence: { enforcement: "warn" },
    derives_residue: { enforcement: "warn" },
    artifact_scopes: {},
  }));
  const initial = governanceE2Data(emptySpecState({ project }), "initialize lifecycle baseline");
  const fixture: GovernanceE2Fixture = {
    project, version: GOVERNANCE_E2_VERSION, configPath,
  };
  await governanceE2CommitWrites({
    writeSets: [initial.writes],
    label: "initialize actual layer governance fixture",
  });
  if (format === "ait-specgraph/1") seedHistoricalGovernanceGraph(project);
  if (withRepositories) governanceFlowInitializeRepositories(project);
  expect(governanceE2Data(await openVersion({
    project, version: fixture.version, title: "C21 governance layer obligations",
  }), "open actual layer governance version").phase).toBe("empty");
  expect((await governanceFlowSnapshot(fixture)).semantic.graphSchema ?? "ait-specgraph/1").toBe(format);
  return fixture;
}

async function governanceFlowApply(input: {
  fixture: GovernanceE2Fixture;
  layer: Protocol.Layer;
  scope: SpecScope;
  changes: Specs.ChangeSet;
}): Promise<{ discussion: Discussion; applied: Applied; input: ApplyLayerDecisionInput }> {
  const discussion = governanceE2Data(await reviewLayer({
    project: input.fixture.project, layer: input.layer,
    request: GOVERNANCE_FLOW_REQUEST, scope: input.scope,
  }), "review real layer changes");
  const applyInput: ApplyLayerDecisionInput = {
    project: input.fixture.project, layer: input.layer, request: GOVERNANCE_FLOW_REQUEST,
    contextToken: discussion.contextToken,
    changes: input.changes,
  };
  const applied = governanceE2Data(await applyLayerDecision(applyInput), "apply real layer changes");
  return { discussion, applied, input: applyInput };
}

async function governanceFlowReady(withRepositories = false, format: GovernanceGraphFormat = "ait-specgraph/1"): Promise<GovernanceE2Fixture> {
  const fixture = await governanceFlowOpen(withRepositories, format);
  const prdGraph = emptyGraph();
  prdGraph.nodes.set = [
    graphNode(GOVERNANCE_FLOW_PRD, GOVERNANCE_FLOW_PRD_FILE, "prd", null, "root"),
    graphNode(GOVERNANCE_FLOW_REQUIREMENT, GOVERNANCE_FLOW_PRD_FILE, "prd", GOVERNANCE_FLOW_PRD, "responsibility"),
  ];
  await governanceFlowApply({
    fixture, layer: "prd", scope: { kind: "prd", file: GOVERNANCE_FLOW_PRD_FILE },
    changes: { graph: prdGraph, decisions: [
      governanceFlowAdd(GOVERNANCE_FLOW_PRD, GOVERNANCE_FLOW_PRD_FILE, chunk(GOVERNANCE_FLOW_PRD, "真实影响处置的产品边界。"), null),
      governanceFlowAdd(GOVERNANCE_FLOW_REQUIREMENT, GOVERNANCE_FLOW_PRD_FILE, governanceFlowRequirement("保留所有实际影响并逐层处置"), GOVERNANCE_FLOW_PRD),
    ] },
  });
  expect(governanceE2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm real PRD").phase)
    .toBe("prd-confirm");
  const rootGraph = emptyGraph();
  rootGraph.nodes.set = [
    graphNode(GOVERNANCE_FLOW_FSD, GOVERNANCE_FLOW_FSD_FILE, "fsd", null, "root"),
    graphNode(GOVERNANCE_FLOW_RESPONSIBILITY, GOVERNANCE_FLOW_FSD_FILE, "fsd", GOVERNANCE_FLOW_FSD, "responsibility"),
    graphNode(GOVERNANCE_FLOW_TEST, GOVERNANCE_FLOW_FSD_FILE, "fsd", GOVERNANCE_FLOW_FSD, "test"),
  ];
  rootGraph.add = [{ src: GOVERNANCE_FLOW_PRD, dst: GOVERNANCE_FLOW_FSD, rel: "derives" }];
  if (format === "ait-specgraph/1") {
    rootGraph.add.push({ src: GOVERNANCE_FLOW_REQUIREMENT, dst: GOVERNANCE_FLOW_RESPONSIBILITY, rel: "derives" });
  } else {
    rootGraph.artifactBindings.set = [{ owner: GOVERNANCE_FLOW_TEST, target: GOVERNANCE_MODULE_TARGET }];
    rootGraph.testCoverage.set = [governanceModuleCoverage(false)];
  }
  await governanceFlowApply({
    fixture, layer: "fsd", scope: { kind: "fsd", file: GOVERNANCE_FLOW_FSD_FILE, parent: GOVERNANCE_FLOW_PRD },
    changes: { graph: rootGraph, decisions: [
      governanceFlowAdd(GOVERNANCE_FLOW_FSD, GOVERNANCE_FLOW_FSD_FILE, governanceE2FsdChunk(GOVERNANCE_FLOW_FSD, "Root module", "组织完整层处置。"), null),
      governanceFlowAdd(GOVERNANCE_FLOW_RESPONSIBILITY, GOVERNANCE_FLOW_FSD_FILE, governanceE2FsdChunk(GOVERNANCE_FLOW_RESPONSIBILITY, "Orchestrator", "将明确决定交给递归子模块。", "export function govern(input: string): Promise<{ accepted: boolean }>;"), GOVERNANCE_FLOW_FSD),
      governanceFlowAdd(GOVERNANCE_FLOW_TEST, GOVERNANCE_FLOW_FSD_FILE, governanceE2FsdChunk(GOVERNANCE_FLOW_TEST, "TEST root", "验证子模块协作、失败与来源。"), GOVERNANCE_FLOW_RESPONSIBILITY),
    ] },
  });
  const childGraph = emptyGraph();
  childGraph.nodes.set = [
    graphNode(GOVERNANCE_FLOW_CHILD, GOVERNANCE_FLOW_CHILD_FILE, "fsd", null, "root"),
    graphNode(GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, GOVERNANCE_FLOW_CHILD_FILE, "fsd", GOVERNANCE_FLOW_CHILD, "responsibility"),
    graphNode(GOVERNANCE_FLOW_CHILD_TEST, GOVERNANCE_FLOW_CHILD_FILE, "fsd", GOVERNANCE_FLOW_CHILD, "test"),
  ];
  childGraph.add = [{ src: GOVERNANCE_FLOW_RESPONSIBILITY, dst: GOVERNANCE_FLOW_CHILD, rel: "decomposes" }];
  if (format === "ait-specgraph/2") {
    childGraph.artifactBindings.set = [{ owner: GOVERNANCE_FLOW_CHILD_TEST, target: GOVERNANCE_LEAF_TARGET }];
    childGraph.testCoverage.set = [governanceModuleCoverage(true), {
      ...governanceModuleCoverage(false), childTests: [GOVERNANCE_FLOW_CHILD_TEST],
    }];
  }
  await governanceFlowApply({
    fixture, layer: "fsd", scope: { kind: "decompose", parent: GOVERNANCE_FLOW_RESPONSIBILITY, childRoot: GOVERNANCE_FLOW_CHILD, file: GOVERNANCE_FLOW_CHILD_FILE },
    changes: { graph: childGraph, decisions: [
      governanceFlowAdd(GOVERNANCE_FLOW_CHILD, GOVERNANCE_FLOW_CHILD_FILE, governanceE2FsdChunk(GOVERNANCE_FLOW_CHILD, "Child module", "细化真实的层操作。"), null),
      governanceFlowAdd(GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, GOVERNANCE_FLOW_CHILD_FILE, governanceE2FsdChunk(GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, "Engine", "执行父责任和失败分支。", "export function govern(input: string): Promise<{ accepted: boolean }>;"), GOVERNANCE_FLOW_CHILD),
      governanceFlowAdd(GOVERNANCE_FLOW_CHILD_TEST, GOVERNANCE_FLOW_CHILD_FILE, governanceE2FsdChunk(GOVERNANCE_FLOW_CHILD_TEST, "TEST child", "验证实际执行、拒绝与恢复。"), GOVERNANCE_FLOW_CHILD_RESPONSIBILITY),
    ] },
  });
  return fixture;
}

function governanceFlowDecisionSource(snapshot: Specs.MutationSnapshot, id: Protocol.ChunkId): Specs.ChunkSourceRef {
  const actual = snapshot.semantic.chunks.find((candidate) => candidate.id === id);
  const document = snapshot.semantic.documents.find((candidate) => candidate.file === actual?.file);
  const range = document?.chunks.find((candidate) => candidate.id === id);
  if (document === undefined || range === undefined) throw new Error(`missing actual decision source ${id}`);
  return { file: document.file, documentSha256: document.sha256, range };
}

async function governanceFlowEdit(input: {
  fixture: GovernanceE2Fixture;
  layer: Protocol.Layer;
  scope: SpecScope;
  modifications?: Readonly<Record<string, string>>;
}): Promise<{ discussion: Discussion; applied: Applied; input: ApplyLayerDecisionInput }> {
  const discussion = governanceE2Data(await reviewLayer({
    project: input.fixture.project, layer: input.layer, request: GOVERNANCE_FLOW_REQUEST, scope: input.scope,
  }), "review existing real layer file");
  const current = await governanceFlowSnapshot(input.fixture);
  const decisions = Object.entries(input.modifications ?? {}).map(([id, content]): Specs.Decision => {
    expect(discussion.input.requiredDecisions).toContain(id);
    return { id, action: "modify", before: governanceFlowDecisionSource(current, id),
      content, reason: `明确修改当前来源 ${id}` };
  });
  const applyInput: ApplyLayerDecisionInput = {
    project: input.fixture.project, layer: input.layer, request: GOVERNANCE_FLOW_REQUEST,
    contextToken: discussion.contextToken,
    changes: { decisions, graph: emptyGraph() },
  };
  return { discussion, applied: governanceE2Data(await applyLayerDecision(applyInput), "apply existing real layer file"), input: applyInput };
}

async function governanceConfirmRequirement(
  fixture: GovernanceE2Fixture, file: Protocol.SpecFile, id: Protocol.ChunkId, content: string,
): Promise<void> {
  const { project } = fixture;
  expect(governanceE2Data(await reopenLayer({ project, layer: "prd" }), "reopen the real requirement").phase)
    .toBe("prd-creating");
  const revised = await governanceFlowEdit({ fixture, layer: "prd", scope: { kind: "prd", file },
    modifications: { [id]: content } });
  expect(revised.applied.changed).toEqual([id]);
  expect(governanceE2Data(await confirmLayer({ project, layer: "prd" }), "confirm the changed requirement").phase)
    .toBe("prd-confirm");
}

async function governanceE2EditEngine(fixture: GovernanceE2Fixture, requirement: string, body: string,
  signature = "export function govern(input: string): Promise<{ accepted: boolean }>;",
): Promise<void> {
  await governanceConfirmRequirement(fixture, GOVERNANCE_E2_PRD_FILE,
    GOVERNANCE_E2_REQUIREMENT, governanceE2Requirement(requirement));
  const revised = await governanceFlowEdit({ fixture, layer: "fsd",
    scope: { kind: "fsd", file: GOVERNANCE_E2_FSD_FILE, parent: GOVERNANCE_E2_PRD },
    modifications: { [GOVERNANCE_E2_RESPONSIBILITY]: governanceE2FsdChunk(
      GOVERNANCE_E2_RESPONSIBILITY, "engine responsibility", body, signature,
    ) },
  });
  expect(revised.applied.changed).toEqual([GOVERNANCE_E2_RESPONSIBILITY]);
}

async function governanceFlowEditParent(fixture: GovernanceE2Fixture, note = "拒绝空请求并保留原始失败原因") {
  await governanceConfirmRequirement(fixture, GOVERNANCE_FLOW_PRD_FILE,
    GOVERNANCE_FLOW_REQUIREMENT, governanceFlowRequirement(note));
  return governanceFlowEdit({
    fixture, layer: "fsd", scope: { kind: "fsd", file: GOVERNANCE_FLOW_FSD_FILE, parent: GOVERNANCE_FLOW_PRD },
    modifications: { [GOVERNANCE_FLOW_RESPONSIBILITY]: governanceE2FsdChunk(
      GOVERNANCE_FLOW_RESPONSIBILITY, "Orchestrator", note,
      "export function govern(input: string): Promise<{ accepted: boolean }>;",
    ) },
  });
}

async function governanceFlowGate(
  fixture: GovernanceE2Fixture,
  input: { stage?: Protocol.Layer; required?: string[]; pendingAllowed?: boolean; review?: InterfaceReviewSubmission } = {},
) {
  const current = await governanceFlowSnapshot(fixture);
  const stage = input.stage ?? "fsd";
  return evaluateLayerGovernance({
    project: fixture.project, version: fixture.version, stage,
    required: input.required ?? governanceE2Required(current.semantic, stage),
    pendingAllowed: input.pendingAllowed ?? true,
    ...(input.review === undefined ? {} : { review: input.review }),
  });
}

const GOVERNANCE_FLOW_ROOT_TDD = "[TDD]-governance_flow_root_tests";

const GOVERNANCE_FLOW_LEAF_TDD = "[TDD]-governance_flow_leaf_tests";

const GOVERNANCE_FLOW_IMPL_TDD = "[TDD]-governance_flow_engine";

const GOVERNANCE_FLOW_IMPL_TARGET = "src/governance-flow.cjs";

async function governanceFlowAddTdd(input: {
  fixture: GovernanceE2Fixture;
  root: string;
  parent: string;
  target: string;
  testCoverage: Specs.TestCoverage[];
  testContent: string;
}): Promise<void> {
  const { fixture, root, parent, target, testCoverage, testContent } = input;
  const file = `tdd/${root}.md`;
  const test = `${root}:TEST`;
  const graph = emptyGraph();
  graph.nodes.set = [graphNode(root, file, "tdd", null, "root"), graphNode(test, file, "tdd", root, "test")];
  graph.add = [{ src: parent, dst: root, rel: "details" }];
  graph.artifactBindings.set = [{ tdd: file, owner: root, target }];
  graph.testCoverage.set = testCoverage;
  const { applied } = await governanceFlowApply({
    fixture, layer: "tdd", scope: { kind: "tdd", file, parent },
    changes: { graph, decisions: [
      governanceFlowAdd(root, file, governanceE2TddChunk(root, "Governance flow artifact", "独立实现本文件的已确认职责。"), null),
      governanceFlowAdd(test, file, governanceE2TddChunk(test, "TEST artifact", testContent), root),
    ] },
  });
  expect(applied.changed).toEqual(expect.arrayContaining([root, test]));
}

async function governanceFlowGenerate(fixture: GovernanceE2Fixture, root: string, target: string, content: string): Promise<void> {
  const file = `tdd/${root}.md`;
  const prepared = governanceE2Data(await prepareGeneration({ project: fixture.project, tdd: file }), `deliver ${target}`);
  if (prepared.mode !== "prepare") throw new Error(`unexpected generation mode for ${target}`);
  expect(prepared.delivery.record).toMatchObject({ tdd: file, target, beforeArtifactSha256: null });
  const destination = governanceE2TargetPath(fixture, target);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, content);
  const result = governanceE2Data(await completeGeneration({ project: fixture.project,
    generationToken: prepared.delivery.token, changedFiles: [target] }), `record ${target}`);
  expect(result).toMatchObject({ mode: "result", receipt: {
    target, tdd: file, artifactAction: "write", artifactSha256: governanceE2Sha256(content),
  } });
}

function governanceChildImpacts(): Protocol.Issue[] {
  return [GOVERNANCE_FLOW_CHILD, GOVERNANCE_FLOW_CHILD_RESPONSIBILITY].map((id) => ({
    code: "IMPACT_PENDING", severity: "warning", file: GOVERNANCE_FLOW_CHILD_FILE, chunk: id, field: "impact",
    message: `Affected specification ${id} requires analysis of its confirmed upstream source.`,
  }));
}

function governanceChildSourceBlocks(awaited: readonly string[]): Protocol.Issue[] {
  return [GOVERNANCE_FLOW_CHILD, GOVERNANCE_FLOW_CHILD_RESPONSIBILITY].flatMap((target) =>
    [...awaited].sort().map((source): Protocol.Issue => ({
      code: "IMPACT_PENDING", severity: "block", file: GOVERNANCE_FLOW_CHILD_FILE, chunk: target, field: "confirmationSources",
      message: `Target ${target} still needs ${source} for source ${GOVERNANCE_FLOW_REQUIREMENT}.`,
    })),
  );
}

function governanceDirectImplementation(root: string, scope: Extract<SpecScope, { kind: "tdd" }>): Specs.ChangeSet {
  const unit = root + ":TEST";
  const graph = emptyGraph();
  graph.nodes.set = [
    graphNode(root, scope.file, "tdd", null, "root"),
    graphNode(unit, scope.file, "tdd", root, "test"),
  ];
  graph.add = [{ src: scope.parent, dst: root, rel: "details" }];
  graph.artifactBindings.set = [
    { owner: root, target: GOVERNANCE_FLOW_IMPL_TARGET }, { owner: unit, target: GOVERNANCE_UNIT_TARGET },
  ];
  graph.testCoverage.set = [{
    test: unit, kind: "unit", subjects: [root], testTdds: [], childTests: [], unitTargets: [],
    requiredRuns: [{ id: "governance_engine", scenario: null }],
  }, governanceModuleCoverage(true, [unit])];
  return { graph, decisions: [
    governanceFlowAdd(root, scope.file, governanceE2TddChunk(root, "Direct implementation", "将空白输入解析为拒绝结果。"), null),
    governanceFlowAdd(unit, scope.file, governanceE2TddChunk(unit, "Direct unit TEST", "用空字符串与有效输入验证 govern 的拒绝和成功结果。"), root),
  ] };
}

describe("governance_current_impact_obligations", () => {
beforeEach(() => {
  const home = governanceE2TemporaryRoot("ait-governance-home-");
  const globalConfig = path.join(home, "gitconfig");
  const template = path.join(home, "git-template");
  const hooks = path.join(home, "no-hooks");
  const hooksPath = hooks.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
  fs.mkdirSync(template);
  fs.mkdirSync(hooks);
  fs.writeFileSync(globalConfig, [
    "[user]",
    "  name = governance tests",
    "  email = governance@example.invalid",
    "[commit]",
    "  gpgsign = false",
    "[tag]",
    "  gpgsign = false",
    "[core]",
    "  autocrlf = false",
    `  hooksPath = "${hooksPath}"`,
    "",
  ].join("\n"));
  const environment = {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_SYSTEM: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_TEMPLATE_DIR: template,
    GIT_AUTHOR_NAME: "governance tests", GIT_AUTHOR_EMAIL: "governance@example.invalid",
    GIT_COMMITTER_NAME: "governance tests", GIT_COMMITTER_EMAIL: "governance@example.invalid",
  };
  for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
  for (const key of inheritedGitPaths) vi.stubEnv(key, undefined);
});

afterEach((context) => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of temporaryRoots) {
    const resolved = fs.realpathSync(directory);
    const relative = path.relative(fs.realpathSync(os.tmpdir()), resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative) || !path.basename(resolved).startsWith("ait-governance-")) {
      throw new Error(`refusing to remove a non-fixture directory: ${resolved}`);
    }
    if (context.task.result?.state === "fail") {
      console.error(JSON.stringify({ governanceFixture: resolved, retained: true }));
    } else {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
    temporaryRoots.delete(directory);
  }
});

  it("admits each direct file role only with its real graph, current design and confirmed upstream", { timeout: 90_000 }, async () => {
    const fixture = await governanceFlowReady(false, "ait-specgraph/2");
    const { project, version } = fixture;
    const versionRef = { kind: "version", id: version } as const;
    const root = GOVERNANCE_FLOW_IMPL_TDD;
    const unit = root + ":TEST";
    const scope = { kind: "tdd", file: "tdd/" + root + ".md", parent: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY } as const;
    const childScope = { kind: "decompose", file: GOVERNANCE_FLOW_CHILD_FILE,
      parent: GOVERNANCE_FLOW_RESPONSIBILITY, childRoot: GOVERNANCE_FLOW_CHILD } as const;
    const targets = [
      { owner: root, ownerFile: scope.file, ownerKind: "tdd-root", target: GOVERNANCE_FLOW_IMPL_TARGET },
      { owner: GOVERNANCE_FLOW_CHILD_TEST, ownerFile: GOVERNANCE_FLOW_CHILD_FILE, ownerKind: "fsd-test", target: GOVERNANCE_LEAF_TARGET },
      { owner: unit, ownerFile: scope.file, ownerKind: "tdd-test", target: GOVERNANCE_UNIT_TARGET },
    ] as const;
    const prepare = (owner: string) => prepareGeneration({ project, version, owner, contentMode: "inline" });
    const confirmFsd = async () => governanceE2Data(await confirmLayer({ project, layer: "fsd",
      review: governanceE2Submission(await governanceE2ReviewContext(fixture)),
    }), "confirm directly bound module TEST designs");
    const firstFsd = await confirmFsd();
    expect(firstFsd).toMatchObject({ phase: "fsd-confirm", interfaceReview: { state: "valid" } });
    const firstConfirmation = governanceE2Data(await readLayerConfirmations({ project, version, layer: "fsd", projection: "identities" }),
      "read the FSD confirmation that owns the initial leaf responsibility");
    expect(firstConfirmation).toHaveLength(1);
    expect(firstConfirmation[0]?.batchIds).toEqual(firstFsd.confirmedBatchIds);
    const beforeBirth = await governanceFlowSnapshot(fixture);

    const discussion = governanceE2Data(await reviewLayer({ project, layer: "tdd", request: GOVERNANCE_FLOW_REQUEST, scope }),
      "discuss the direct ordinary and unit owners under the actual leaf responsibility");
    const apply = (changes: Specs.ChangeSet) => applyLayerDecision({ project, layer: "tdd",
      request: GOVERNANCE_FLOW_REQUEST, contextToken: discussion.contextToken, changes });
    const proposed = governanceDirectImplementation(root, scope);
    const forgedParent = structuredClone(proposed);
    forgedParent.graph.add.push({ src: GOVERNANCE_FLOW_CHILD_TEST, dst: root, rel: "details" });
    const wrongCoverage = structuredClone(proposed);
    wrongCoverage.graph.testCoverage.set[0]!.subjects = [GOVERNANCE_FLOW_RESPONSIBILITY];
    const beforeReject = treeSnapshot(project.cwd);
    const parentFailure = governanceE2Failure(await apply(forgedParent), "SPEC_INVALID");
    expect(parentFailure.details).toMatchObject({ effect: "none", issues: [expect.objectContaining({
      file: scope.file, chunk: root, field: "changes.graph", severity: "block",
    })] });
    expect(parentFailure.error).toContain(GOVERNANCE_FLOW_CHILD_TEST);
    expect(treeSnapshot(project.cwd)).toEqual(beforeReject);
    const coverageFailure = governanceE2Failure(await apply(wrongCoverage), "SPEC_INVALID");
    expect(coverageFailure.details?.effect).toBe("none");
    expect(coverageFailure.details?.issues).toContainEqual(expect.objectContaining({
      code: "TEST_COVERAGE_INVALID", chunk: unit, file: scope.file, severity: "block",
    }));
    expect(treeSnapshot(project.cwd)).toEqual(beforeReject);
    const created = governanceE2Data(await apply(proposed), "apply the actual implementation and direct unit TEST");
    // The FSD responsibility is the details source, and the module TEST gains the new unit prerequisite.
    expect(created).toMatchObject({ changed: [GOVERNANCE_FLOW_CHILD_TEST, scope.parent, root, unit], retained: [] });
    const afterBirth = await governanceFlowSnapshot(fixture);
    const birth = afterBirth.history?.batches.at(-1);
    expect(birth?.validation.stage).toBe("tdd");
    expect(birth?.changes.decisions.map(({ id, action }) => [id, action])).toEqual([[root, "add"], [unit, "add"]]);
    expect(birth?.changes.graph.add).toEqual([{ src: scope.parent, dst: root, rel: "details" }]);
    expect(afterBirth.semantic.edges.filter(({ dst }) => dst === root || dst === unit))
      .toEqual([{ src: scope.parent, dst: root, rel: "details" }]);
    expect(beforeBirth.semantic.testCoverage.find(({ test }) => test === GOVERNANCE_FLOW_CHILD_TEST))
      .toMatchObject({ subjects: [scope.parent], unitTargets: [] });
    expect(afterBirth.semantic.testCoverage.find(({ test }) => test === GOVERNANCE_FLOW_CHILD_TEST))
      .toEqual({ ...governanceModuleCoverage(true), unitTargets: [unit] });
    expect(afterBirth.semantic.testCoverage.find(({ test }) => test === unit)).toMatchObject({
      kind: "unit", subjects: [root], testTdds: [], childTests: [], unitTargets: [],
    });
    const upperDocuments = (result: Specs.MutationSnapshot) => result.semantic.documents.filter(({ file }) => file.startsWith("fsd/"));
    expect(upperDocuments(afterBirth)).toEqual(upperDocuments(beforeBirth));
    expect(governanceE2Data(await readLayerWorkingState({ project, version }), "read the first accepted TDD source")
      ?.state.acceptedFiles.find(({ file }) => file === scope.file)?.confirmationSources)
      .toEqual([{ confirmationId: firstConfirmation[0]!.id, source: scope.parent, target: root }]);
    const parentNote = "由子模块拒绝纯空白输入并区分有效请求";
    const parent = await governanceFlowEditParent(fixture, parentNote);
    expect(parent.applied.changed).toEqual([GOVERNANCE_FLOW_RESPONSIBILITY]);
    const prdConfirmations = governanceE2Data(await readLayerConfirmations({ project, version, layer: "prd", projection: "identities" }),
      "read the confirmed requirement for the parent responsibility");
    const prdConfirmation = prdConfirmations.at(-1);
    const parentDesign = await governanceFlowSnapshot(fixture);
    const prdBatch = parentDesign.history?.batches.find(({ id, changes }) => prdConfirmation?.batchIds.includes(id) &&
      changes.decisions.some(({ id, action }) => id === GOVERNANCE_FLOW_REQUIREMENT && action === "modify"));
    const parentBatch = parentDesign.history?.batches.at(-1);
    if (prdConfirmation === undefined || prdBatch === undefined || parentBatch === undefined) {
      throw new Error("Missing the requirement confirmation or parent responsibility batch");
    }
    expect(parent.discussion.input.upstreamChanges).toContainEqual(expect.objectContaining({
      source: GOVERNANCE_FLOW_REQUIREMENT, confirmationId: prdConfirmation.id, batchId: prdBatch.id,
      targetChunks: expect.arrayContaining([GOVERNANCE_FLOW_FSD]),
      before: expect.objectContaining({ content: expect.stringContaining("保留所有实际影响并逐层处置") }),
      after: expect.objectContaining({ content: expect.stringContaining(parentNote) }),
    }));
    expect(governanceE2Data(await readLayerWorkingState({ project, version }), "read the accepted parent responsibility source")
      ?.state.acceptedFiles.find(({ file }) => file === GOVERNANCE_FLOW_FSD_FILE)?.confirmationSources)
      .toContainEqual({ confirmationId: prdConfirmation.id, source: GOVERNANCE_FLOW_REQUIREMENT, target: GOVERNANCE_FLOW_RESPONSIBILITY });

    const changed = await governanceFlowEdit({ fixture, layer: "fsd", scope: childScope,
      modifications: { [scope.parent]: governanceE2FsdChunk(scope.parent, "Engine", "拒绝纯空白输入并区分有效请求。",
        "export function govern(input: string): Promise<{ accepted: boolean }>;") },
    });
    expect(changed.discussion.input.upstreamChanges).toContainEqual(expect.objectContaining({
      source: GOVERNANCE_FLOW_RESPONSIBILITY, confirmationId: null, batchId: parentBatch.id,
      targetChunks: expect.arrayContaining([GOVERNANCE_FLOW_CHILD]),
      before: expect.objectContaining({ content: expect.stringContaining("将明确决定交给递归子模块。") }),
      after: expect.objectContaining({ content: expect.stringContaining(parentNote) }),
      afterRelations: expect.arrayContaining([{ src: GOVERNANCE_FLOW_RESPONSIBILITY, dst: GOVERNANCE_FLOW_CHILD, rel: "decomposes" }]),
    }));
    expect(changed.applied.changed).toEqual([scope.parent]);
    await governanceFlowEdit({ fixture, layer: "fsd", scope: childScope });
    const unconfirmedTree = treeSnapshot(project.cwd);
    await expect(executeOperation(project.cwd, "delivery.prepare", { version, ownerChunkId: GOVERNANCE_FLOW_CHILD_TEST }))
      .rejects.toMatchObject({ code: "TDD_NOT_CONFIRMED", details: { effect: "none" } });
    expect(treeSnapshot(project.cwd)).toEqual(unconfirmedTree);
    expect((await confirmFsd()).phase).toBe("fsd-confirm");
    const current = await governanceFlowSnapshot(fixture);
    const fsdConfirmations = governanceE2Data(await readLayerConfirmations({ project, version, layer: "fsd", projection: "identities" }),
      "read the actual amended FSD confirmation");
    const confirmed = fsdConfirmations.at(-1)!;
    const amendment = current.history?.batches.find(({ id, changes }) => confirmed.batchIds.includes(id) &&
      changes.decisions.some(({ id, action }) => id === scope.parent && action === "modify"));
    if (amendment === undefined) throw new Error("Missing the confirmed leaf responsibility change");
    const waitingTree = treeSnapshot(project.cwd);
    const next = governanceE2Data(await reviewLayer({ project, layer: "tdd", request: GOVERNANCE_FLOW_REQUEST, scope }),
      "read the actual confirmed FSD change that still needs TDD analysis");
    expect(next.input.upstreamChanges).toContainEqual(expect.objectContaining({
      source: scope.parent, confirmationId: confirmed.id, batchId: amendment.id,
      targetChunks: expect.arrayContaining([root]),
      before: expect.objectContaining({ content: expect.stringContaining("执行父责任和失败分支。") }),
      after: expect.objectContaining({ content: expect.stringContaining("拒绝纯空白输入并区分有效请求。") }),
      afterRelations: expect.arrayContaining(proposed.graph.add),
    }));
    expect(governanceE2Data(await readPendingLayerImpacts({ project, version }), "read reported unresolved upstream work"))
      .toContainEqual(expect.objectContaining({ code: "IMPACT_PENDING", file: scope.file, chunk: root }));
    expect(governanceE2Data(await readVersionSnapshot({ project, version }), "read FSD-confirmed stage").phase).toBe("fsd-confirm");
    for (const { owner } of targets) {
      const blocked = governanceE2Failure(await prepare(owner), "TDD_NOT_CONFIRMED");
      expect(blocked.details?.effect).toBe("none");
    }
    expect(treeSnapshot(project.cwd)).toEqual(waitingTree);
    const accepted = governanceE2Data(await applyLayerDecision({ project, layer: "tdd", request: GOVERNANCE_FLOW_REQUEST,
      contextToken: next.contextToken, changes: { graph: emptyGraph(), decisions: [] },
    }), "accept the amended source with no TDD design difference");
    expect(accepted).toMatchObject({ changed: [], retained: [] });
    const afterAnalysis = await governanceFlowSnapshot(fixture);
    expect(afterAnalysis.semantic).toEqual(current.semantic);
    expect(afterAnalysis.history).toEqual(current.history);
    expect(governanceE2Data(await readLayerWorkingState({ project, version }), "read accepted FSD change identity")
      ?.state.acceptedFiles.find(({ file }) => file === scope.file)?.confirmationSources)
      .toContainEqual({ confirmationId: confirmed.id, source: scope.parent, target: root });
    expect(governanceE2Data(await confirmLayer({ project, layer: "tdd" }), "confirm the analysed file designs").phase).toBe("tdd-confirm");

    const implementation = 'module.exports = async (input) => ({ accepted: input.trim().length > 0 });\n';
    for (const { owner, ownerFile, ownerKind, target } of targets) {
      expect(governanceE2Data(resolveArtifact({ snapshot: afterAnalysis.semantic, owner }), "resolve exact file role"))
        .toMatchObject({ owner, ownerFile, ownerKind, target, fsd: GOVERNANCE_FLOW_CHILD_FILE });
      const generated = governanceE2Data(await prepare(owner), "admit " + ownerKind + " with a confirmed file owner");
      if (generated.mode !== "prepare" || generated.delivery.output !== "memory") throw new Error("Missing delivery for " + owner);
      expect(generated.delivery.record).toMatchObject({ owner, ownerFile, target, version: versionRef, beforeArtifactSha256: null });
      const { content } = generated.delivery;
      expect(content).toContain('"target_file": "' + target + '"');
      if (ownerKind === "fsd-test") {
        expect(content).toContain("细化真实的层操作。");
        expect(content).toContain("验证实际执行、拒绝与恢复。");
        expect(content).toContain("export function govern(input: string): Promise<{ accepted: boolean }>;");
        expect(content).not.toMatch(/## Engine\r?\n拒绝纯空白输入并区分有效请求。/u);
        expect(content).not.toContain("用空字符串与有效输入验证 govern 的拒绝和成功结果。");
      } else {
        expect(content).toContain("拒绝纯空白输入并区分有效请求。");
        expect(content).toContain("将空白输入解析为拒绝结果。");
        expect(content).toContain("用空字符串与有效输入验证 govern 的拒绝和成功结果。");
      }
      if (ownerKind === "tdd-test") {
        expect(content).toContain('"tested_file": "' + GOVERNANCE_FLOW_IMPL_TARGET + '"');
        expect(content).toContain(implementation);
      } else {
        expect(content).not.toContain('"tested_file"');
      }
      if (ownerKind === "tdd-root") {
        const destination = governanceE2TargetPath(fixture, target);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, implementation);
        expect(governanceE2Data(await completeGeneration({ project, generationToken: generated.delivery.token, changedFiles: [target] }),
          "receipt the actual ordinary file")).toMatchObject({ mode: "result", receipt: { owner, target, artifactSha256: governanceE2Sha256(implementation) } });
      }
    }
  });

  it("runs the public lifecycle through independent unit, child and root TEST, then reads its merged history", { timeout: 120_000 }, async () => {
    const fixture = await governanceFlowReady(true);
    const { project, version } = fixture;
    const firstFsd = governanceE2Data(await confirmLayer({ project, layer: "fsd",
      review: governanceE2Submission(await governanceE2ReviewContext(fixture)),
    }), "confirm actual recursive FSD");
    expect(firstFsd).toMatchObject({ phase: "fsd-confirm", interfaceReview: { state: "valid" } });
    const fsdIdentity = { project, version, layer: "fsd", projection: "identities" } as const;
    const originalFsd = governanceE2Data(await readLayerConfirmations(fsdIdentity), "read the original FSD confirmation");
    expect(originalFsd).toHaveLength(1);
    expect(originalFsd[0]!.batchIds).toEqual(firstFsd.confirmedBatchIds);

    const impacts = governanceE2Data(await readPendingLayerImpacts({ project, version }), "read explicit lifecycle impacts");
    expect(impacts).not.toContainEqual(expect.objectContaining({ code: "SPEC_PENDING" }));
    const incomplete = governanceE2Data(await governanceFlowGate(fixture, { stage: "tdd", pendingAllowed: false }),
      "check unfinished TDD design without hiding structural obligations");
    expect(incomplete.passed).toBe(false);
    expect(incomplete.issues).toContainEqual(expect.objectContaining({
      code: "SPEC_PENDING", severity: "block", chunk: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY,
    }));
    const withoutTdd = treeSnapshot(project.cwd);
    const prematureFinal = governanceE2Failure(await evaluateFinalVersion({ project, version }), "PHASE_NOT_OPEN");
    expect(prematureFinal.error).toContain("requires TDD confirmation");
    expect(prematureFinal.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(withoutTdd);

    const rootFile = `tdd/${GOVERNANCE_FLOW_ROOT_TDD}.md`;
    const leafFile = `tdd/${GOVERNANCE_FLOW_LEAF_TDD}.md`;
    const rootTestTarget = "tests/governance-flow-root.cjs";
    const leafTestTarget = "tests/governance-flow-leaf.cjs";
    const implTest = `${GOVERNANCE_FLOW_IMPL_TDD}:TEST`;
    const leafCoverage: Specs.TestCoverage = {
      test: GOVERNANCE_FLOW_CHILD_TEST, kind: "module", subjects: [GOVERNANCE_FLOW_CHILD_RESPONSIBILITY],
      testTdds: [leafFile], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "flow_leaf", testTdd: leafFile, scenario: `${GOVERNANCE_FLOW_LEAF_TDD}:TEST` }],
    };
    await governanceFlowAddTdd({ fixture, root: GOVERNANCE_FLOW_ROOT_TDD, parent: GOVERNANCE_FLOW_TEST, target: rootTestTarget,
      testContent: [
        '1. flow_root：将并发输入 "root" 和 "" 交给 govern，断言按输入顺序返回 { accepted: true } 和 { accepted: false }。',
        '2. flow_root_quality：从根测试制品调用 govern(" root quality ")，断言返回 { accepted: true }。',
      ].join("\n"),
      testCoverage: [{ test: `${GOVERNANCE_FLOW_ROOT_TDD}:TEST`, kind: "unit", subjects: [GOVERNANCE_FLOW_ROOT_TDD],
        testTdds: [rootFile], childTests: [], unitTargets: [], requiredRuns: [{ id: "flow_root_quality", testTdd: rootFile, scenario: null }],
      }, { test: GOVERNANCE_FLOW_TEST, kind: "module", subjects: [GOVERNANCE_FLOW_RESPONSIBILITY],
        testTdds: [rootFile], childTests: [GOVERNANCE_FLOW_CHILD_TEST], unitTargets: [],
        requiredRuns: [{ id: "flow_root", testTdd: rootFile, scenario: `${GOVERNANCE_FLOW_ROOT_TDD}:TEST` }],
      }],
    });
    await governanceFlowAddTdd({ fixture, root: GOVERNANCE_FLOW_LEAF_TDD, parent: GOVERNANCE_FLOW_CHILD_TEST, target: leafTestTarget,
      testContent: [
        '1. flow_leaf：通过叶模块测试制品分别调用 govern(" module ") 和 govern(" ")，断言返回 { accepted: true } 和 { accepted: false }。',
        '2. flow_leaf_quality：从叶测试制品调用 govern("\\t")，断言拒绝仅含制表符的输入并返回 { accepted: false }。',
      ].join("\n"),
      testCoverage: [leafCoverage, { test: `${GOVERNANCE_FLOW_LEAF_TDD}:TEST`, kind: "unit", subjects: [GOVERNANCE_FLOW_LEAF_TDD],
        testTdds: [leafFile], childTests: [], unitTargets: [], requiredRuns: [{ id: "flow_leaf_quality", testTdd: leafFile, scenario: null }],
      }],
    });
    await governanceFlowAddTdd({ fixture, root: GOVERNANCE_FLOW_IMPL_TDD, parent: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY,
      target: GOVERNANCE_FLOW_IMPL_TARGET,
      testContent: 'flow_unit：直接调用实现文件导出的 govern("source") 和 govern("")，断言返回 { accepted: true } 和 { accepted: false }。',
      testCoverage: [{ test: implTest, kind: "unit", subjects: [GOVERNANCE_FLOW_IMPL_TDD],
        testTdds: [leafFile], childTests: [], unitTargets: [], requiredRuns: [{ id: "flow_unit", testTdd: leafFile, scenario: null }],
      }, { ...leafCoverage, unitTargets: [implTest] }],
    });
    for (const [file, parent] of [[leafFile, GOVERNANCE_FLOW_CHILD_TEST], [rootFile, GOVERNANCE_FLOW_TEST]] as const) {
      const current = await governanceFlowSnapshot(fixture);
      const includeChunks = current.semantic.chunks.filter((entry) => entry.file === file).map((entry) => entry.id);
      const scope = { kind: "tdd", file, parent } as const;
      const discussion = governanceE2Data(await reviewLayer({ project, layer: "tdd", scope,
        request: GOVERNANCE_FLOW_REQUEST, includeChunks }), `analyse inherited TEST facts for ${file}`);
      expect(governanceE2Data(await applyLayerDecision({ project, layer: "tdd", request: GOVERNANCE_FLOW_REQUEST,
        contextToken: discussion.contextToken, changes: { decisions: [], graph: emptyGraph() }, includeChunks,
      }), `close updated coverage for ${file}`)).toMatchObject({ changed: [], retained: [] });
    }
    const testScopes = [
      { kind: "tdd", file: leafFile, parent: GOVERNANCE_FLOW_CHILD_TEST, target: GOVERNANCE_FLOW_LEAF_TDD },
      { kind: "tdd", file: rootFile, parent: GOVERNANCE_FLOW_TEST, target: GOVERNANCE_FLOW_ROOT_TDD },
    ] as const;
    const testParents = new Set<string>(testScopes.map(({ parent }) => parent));
    const testSources = ({ semantic }: Specs.MutationSnapshot) => ({
      chunks: semantic.chunks.filter(({ id }) => testParents.has(id)),
      details: semantic.edges.filter(({ rel, src }) => rel === "details" && testParents.has(src)),
      coverage: semantic.testCoverage.filter(({ test }) => testParents.has(test)),
    });
    const beforeReopen = await governanceFlowSnapshot(fixture);
    const originalSelection = governanceE2Data(await readLayerWorkingState({ project, version }),
      "read the original TEST targets and their accepted FSD sources");
    if (originalSelection === null) throw new Error("Missing the current TEST analysis");
    for (const { file, parent, target } of testScopes) {
      const accepted = originalSelection.state.acceptedFiles.find((entry) => entry.file === file);
      expect(accepted?.confirmationSources?.filter(({ source }) => source === parent)).toContainEqual({
        confirmationId: originalFsd[0]!.id, source: parent, target,
      });
    }
    expect(governanceE2Data(await reopenLayer({ project, layer: "fsd" }), "reopen the actual FSD layer").phase)
      .toBe("fsd-creating");
    await governanceFlowEditParent(fixture, "拒绝只包含空白字符的请求");
    const childScope = { kind: "decompose", file: GOVERNANCE_FLOW_CHILD_FILE,
      parent: GOVERNANCE_FLOW_RESPONSIBILITY, childRoot: GOVERNANCE_FLOW_CHILD } as const;
    expect((await governanceFlowEdit({ fixture, layer: "fsd", scope: childScope,
      modifications: { [GOVERNANCE_FLOW_CHILD_RESPONSIBILITY]: governanceE2FsdChunk(
        GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, "Engine", "空白输入必须返回拒绝结果。",
        "export function govern(input: string): Promise<{ accepted: boolean }>;",
      ) },
    })).applied.changed).toEqual([GOVERNANCE_FLOW_CHILD_RESPONSIBILITY]);
    expect((await governanceFlowEdit({ fixture, layer: "fsd", scope: childScope })).applied.changed).toEqual([]);
    const beforeConfirmation = await governanceFlowSnapshot(fixture);
    expect(testSources(beforeConfirmation)).toEqual(testSources(beforeReopen));
    const tddTestGate = { project, version, stage: "tdd" as const,
      required: [GOVERNANCE_FLOW_LEAF_TDD, GOVERNANCE_FLOW_ROOT_TDD], pendingAllowed: true };
    const sourceIssues = ({ issues }: Protocol.CheckReport) => issues.filter(({ field }) => field === "confirmationSources");
    const waitingTree = treeSnapshot(project.cwd);
    const waiting = governanceE2Data(await evaluateLayerGovernance(tddTestGate), "check unavailable FSD sources before reconfirmation");
    expect(waiting.passed).toBe(false);
    expect(sourceIssues(waiting).filter(({ file }) => file === leafFile || file === rootFile)).toEqual(
      testScopes.map(({ file, parent, target }) => ({
        code: "IMPACT_PENDING", severity: "block", file, chunk: target, field: "confirmationSources",
        message: `Target ${target} still needs upstream confirmation ${originalFsd[0]!.id} for source ${parent}.`,
      })),
    );
    expect(treeSnapshot(project.cwd)).toEqual(waitingTree);

    const revisedFsd = governanceE2Data(await confirmLayer({ project, layer: "fsd",
      review: governanceE2Submission(await governanceE2ReviewContext(fixture)),
    }), "confirm actual revised FSD and recover its unchanged TEST sources");
    expect(revisedFsd).toMatchObject({ phase: "fsd-confirm", interfaceReview: { state: "valid" } });
    const newFsdBatches = beforeConfirmation.history!.batches.slice(beforeReopen.history!.batches.length)
      .filter(({ validation }) => validation.stage === "fsd");
    const revisedResponsibilities = [GOVERNANCE_FLOW_RESPONSIBILITY, GOVERNANCE_FLOW_CHILD_RESPONSIBILITY];
    expect(newFsdBatches.map(({ changes }) => changes.decisions.map(({ id }) => id)))
      .toEqual(revisedResponsibilities.map((id) => [id]));
    expect(revisedFsd.confirmedBatchIds).toEqual([...firstFsd.confirmedBatchIds, ...newFsdBatches.map(({ id }) => id)]);
    const reviewed = governanceE2Data(await readLayerConfirmations(fsdIdentity), "read the latest confirmed FSD identity");
    expect(reviewed.at(-1)?.id).not.toBe(originalFsd[0]!.id);
    expect(reviewed.at(-1)?.batchIds).toEqual(newFsdBatches.map(({ id }) => id));
    const confirmedTree = treeSnapshot(project.cwd);
    const restored = governanceE2Data(await evaluateLayerGovernance(tddTestGate), "recognize the re-confirmed unchanged TEST sources");
    expect(sourceIssues(restored).filter(({ file }) => file === leafFile || file === rootFile)).toEqual([]);
    expect(treeSnapshot(project.cwd)).toEqual(confirmedTree);
    for (const { file, parent, target } of testScopes) {
      const settled = await governanceFlowEdit({ fixture, layer: "tdd", scope: { kind: "tdd", file, parent } });
      expect(settled.discussion.input.requiredDecisions).toEqual([target, `${target}:TEST`]);
      expect(settled.discussion.input.upstreamChanges.map(({ source, confirmationId, batchId, targetChunks }) =>
        ({ source, confirmationId, batchId, targetChunks }))).toEqual(newFsdBatches.map(({ id }, index) => ({
        source: revisedResponsibilities[index], confirmationId: reviewed.at(-1)!.id, batchId: id,
        targetChunks: [target, `${target}:TEST`],
      })));
      expect(settled.applied).toMatchObject({ changed: [], retained: [] });
    }
    const settledTests = await governanceFlowSnapshot(fixture);
    expect(settledTests.history).toEqual(beforeConfirmation.history);
    expect(testSources(settledTests)).toEqual(testSources(beforeReopen));

    const implementationScope = { kind: "tdd", file: `tdd/${GOVERNANCE_FLOW_IMPL_TDD}.md`,
      parent: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY } as const;
    const beforeChange = await governanceFlowSnapshot(fixture);
    const implementation = beforeChange.semantic.chunks.find(({ id }) => id === implTest);
    if (implementation === undefined) throw new Error("Missing the implementation's accepted unit TEST design");
    const { applied } = await governanceFlowEdit({ fixture, layer: "tdd", scope: implementationScope,
      modifications: { [implTest]: `${implementation.content}\nflow_unit 同时调用 govern("\\t")，断言返回 { accepted: false }。\n` },
    });
    expect(applied.changed).toEqual([implementation.id]);
    const changed = await governanceFlowSnapshot(fixture);
    const batch = changed.history?.batches.at(-1);
    if (batch === undefined) throw new Error("Missing the actual implementation design batch");
    expect(batch.changes.decisions.map(({ id, action }) => [id, action])).toEqual([[implementation.id, "modify"]]);
    expect((await governanceFlowEdit({ fixture, layer: "tdd", scope: implementationScope })).applied.changed).toEqual([]);

    const gateInput = { project, version, stage: "tdd" as const, required: [GOVERNANCE_FLOW_ROOT_TDD], pendingAllowed: true };
    const beforeGate = treeSnapshot(project.cwd);
    const blockedTest = governanceE2Data(await evaluateLayerGovernance(gateInput), "check the unaddressed covered design change");
    expect(blockedTest.passed).toBe(false);
    expect(blockedTest.issues.filter(({ code }) => code === "IMPACT_PENDING")).toEqual([{
      code: "IMPACT_PENDING", severity: "block", file: leafFile, chunk: GOVERNANCE_FLOW_LEAF_TDD, field: "impact",
      message: `Affected specification ${GOVERNANCE_FLOW_LEAF_TDD} requires analysis of its confirmed upstream source.`,
    }, {
      code: "IMPACT_PENDING", severity: "block", file: leafFile, chunk: GOVERNANCE_FLOW_LEAF_TDD,
      field: `testCoverage:${batch.id}:${implementation.id}`,
      message: `Test design ${GOVERNANCE_FLOW_LEAF_TDD} (${leafTestTarget}) requires analysis of covered source ${implementation.id} from batch ${batch.id}.`,
    }]);
    expect(treeSnapshot(project.cwd)).toEqual(beforeGate);

    const reconsidered = await governanceFlowEdit({ fixture, layer: "tdd",
      scope: { kind: "tdd", file: leafFile, parent: GOVERNANCE_FLOW_CHILD_TEST },
    });
    expect(reconsidered.discussion.input.upstreamChanges).toEqual([expect.objectContaining({
      source: implTest, batchId: batch.id, confirmationId: null, targetChunks: [GOVERNANCE_FLOW_LEAF_TDD],
      before: expect.objectContaining({ content: implementation.content }),
      after: expect.objectContaining({ content: expect.stringContaining('flow_unit 同时调用 govern("\\t")') }),
    })]);
    expect(reconsidered.applied).toMatchObject({ changed: [], retained: [] });
    expect((await governanceFlowEdit({ fixture, layer: "tdd",
      scope: { kind: "tdd", file: rootFile, parent: GOVERNANCE_FLOW_TEST },
    })).applied.changed).toEqual([]);
    const beforeReadyGate = treeSnapshot(project.cwd);
    const ready = governanceE2Data(await evaluateLayerGovernance(gateInput), "check governance after the test design consumes the new source");
    expect(ready.passed, JSON.stringify(ready.issues)).toBe(true);
    expect(ready.issues.filter(({ code }) => code === "IMPACT_PENDING")).toEqual([]);
    expect(treeSnapshot(project.cwd)).toEqual(beforeReadyGate);

    expect(governanceE2Data(await confirmLayer({ project, layer: "tdd" }), "confirm real TDD designs").phase).toBe("tdd-confirm");

    await governanceFlowGenerate(fixture, GOVERNANCE_FLOW_IMPL_TDD, GOVERNANCE_FLOW_IMPL_TARGET,
      'module.exports = async (input) => ({ accepted: input.trim().length > 0 });\n');
    const programHeader = [
      'const assert = require("node:assert/strict");',
      'const govern = require("../src/governance-flow.cjs");',
      'const run = process.argv[2];',
      'async function main() {',
    ];
    const programFooter = ['}', 'main().catch((error) => { console.error(error); process.exitCode = 1; });', ''];
    await governanceFlowGenerate(fixture, GOVERNANCE_FLOW_LEAF_TDD, leafTestTarget, [...programHeader,
      '  if (run === "flow_unit") {',
      '    assert.deepEqual(await govern("source"), { accepted: true });',
      '    assert.deepEqual(await govern(""), { accepted: false });',
      '    assert.deepEqual(await govern("\\t"), { accepted: false });',
      '  } else if (run === "flow_leaf") {',
      '    assert.deepEqual(await govern(" module "), { accepted: true });',
      '    assert.deepEqual(await govern(" "), { accepted: false });',
      '  } else {',
      '    assert.equal(run, "flow_leaf_quality");',
      '    assert.deepEqual(await govern("\\t"), { accepted: false });',
      '  }',
      ...programFooter,
    ].join("\n"));
    await governanceFlowGenerate(fixture, GOVERNANCE_FLOW_ROOT_TDD, rootTestTarget, [...programHeader,
      '  if (run === "flow_root") {',
      '    const results = await Promise.all([govern("root"), govern("")]);',
      '    assert.deepEqual(results, [{ accepted: true }, { accepted: false }]);',
      '  } else {',
      '    assert.equal(run, "flow_root_quality");',
      '    assert.deepEqual(await govern(" root quality "), { accepted: true });',
      '  }',
      ...programFooter,
    ].join("\n"));
    const runs = [
      ["flow_root", GOVERNANCE_FLOW_TEST, rootTestTarget],
      ["flow_root_quality", `${GOVERNANCE_FLOW_ROOT_TDD}:TEST`, rootTestTarget],
      ["flow_leaf", GOVERNANCE_FLOW_CHILD_TEST, leafTestTarget],
      ["flow_leaf_quality", `${GOVERNANCE_FLOW_LEAF_TDD}:TEST`, leafTestTarget],
      ["flow_unit", implTest, leafTestTarget],
    ] as const;
    const configuredRuns = runs.map(([id, testChunkId, file]) => ({ id, testChunkId,
      command: `"${process.execPath}" "${file}" "${id}"`, after: [], timeoutMs: 10_000 }));
    const configured = governanceE2Data(await configureAcceptance({ project, command: configuredRuns[0]!.command,
      publicPlan: { protocol: "spec-evolution/1", version, runs: configuredRuns },
    }), "configure separate real TEST runs");
    expect(configured.check.passed, JSON.stringify(configured.check.issues)).toBe(true);
    const implementationPath = governanceE2TargetPath(fixture, GOVERNANCE_FLOW_IMPL_TARGET);
    const implementationBytes = fs.readFileSync(implementationPath);
    fs.appendFileSync(implementationPath, "\n// actual out-of-band receipt mismatch\n");
    const staleTree = treeSnapshot(project.cwd);
    const staleReceipt = governanceE2Failure(await evaluateFinalVersion({ project, version }), "GENERATION_INVALID");
    expect(staleReceipt.details?.issues).toContainEqual(expect.objectContaining({
      code: "GENERATION_ARTIFACT_CHANGED", file: GOVERNANCE_FLOW_IMPL_TARGET, severity: "block",
    }));
    expect(staleReceipt.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(staleTree);
    fs.writeFileSync(implementationPath, implementationBytes);

    const { acceptance, confirmationToken, binding } = governanceE2Data(await confirmVersion({ project, version, accepted: true }),
      "confirm actual version using all required TEST runs");
    expect(acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0 });
    const executed = acceptance.evidence.map(({ runId }) => runId);
    expect([...executed].sort()).toEqual(configuredRuns.map(({ id }) => id).sort());
    for (const { id, testChunkId } of configuredRuns) {
      expect(acceptance.evidence).toContainEqual(expect.objectContaining({ runId: id, target: testChunkId, status: "passed", exitCode: 0 }));
    }
    expect(executed.indexOf("flow_unit")).toBeLessThan(executed.indexOf("flow_leaf"));
    expect(executed.indexOf("flow_leaf")).toBeLessThan(executed.indexOf("flow_root"));
    if (configured.plan === null) throw new Error("Missing the actual configured TEST plan");
    expect(configured.plan.targets).toContainEqual(expect.objectContaining({
      id: GOVERNANCE_FLOW_TEST, testTdds: [rootFile], childTests: [GOVERNANCE_FLOW_CHILD_TEST],
      requiredRuns: [{ id: "flow_root", testTdd: rootFile, scenario: `${GOVERNANCE_FLOW_ROOT_TDD}:TEST` }],
    }));
    expect(configured.plan.targets).toContainEqual(expect.objectContaining({
      id: GOVERNANCE_FLOW_CHILD_TEST, testTdds: [leafFile], unitTargets: [implTest],
      requiredRuns: [{ id: "flow_leaf", testTdd: leafFile, scenario: `${GOVERNANCE_FLOW_LEAF_TDD}:TEST` }],
    }));
    const withoutParent = governanceE2Data(verifyAcceptance({
      plan: configured.plan, currentFingerprint: configured.plan.fingerprint,
      evidence: acceptance.evidence.filter(({ runId }) => runId !== "flow_root"),
    }), "check real unit and child results with the parent run absent");
    expect(withoutParent.issues.filter(({ severity }) => severity === "block")).toEqual([
      expect.objectContaining({ code: "ACCEPTANCE_NOT_RUN", field: "runs.flow_root", severity: "block" }),
    ]);
    expect(withoutParent.passed).toBe(false);
    const merged = governanceE2Data(await mergeVersion({ project, version, accepted: true, confirmationToken }), "merge actual confirmed version");
    expect(merged).toMatchObject({ merged: true, binding: { docsAnchor: version, hostCommit: binding.hostCommit } });
    expect(merged.binding.hostCommit).toMatch(/^[a-f0-9]{40,64}$/);
    expect(git(path.dirname(project.docsRoot), "rev-parse", version)).toBe(merged.binding.docsCommit);
    const query = { project, version };
    const ledger = path.join(project.metaRoot, "spec-lifecycle", version + ".json");
    const origin = governanceE2Data(await readLayerLifecycleState(query), "capture the actual opening source").state;
    const { project: _semanticProject, ...semantic } = origin.base.semantic;
    const { project: _storageProject, entries, ...storage } = origin.base.storage;
    // The legacy codec stores the genuine opening bytes inline.
    const inline = Buffer.from(JSON.stringify({ ...origin, base: { ...origin.base, semantic, storage: {
      ...storage, entries: entries.map((entry) => entry.state === "absent" ? entry : {
        path: entry.path, key: entry.key, state: entry.state, sha256: entry.sha256,
        bytesBase64: Buffer.from(entry.bytes).toString("base64"),
      }),
    } } }) + "\n");
    fs.writeFileSync(ledger, inline);
    const mergedTree = treeSnapshot(project.cwd);
    expect(await executeOperation(project.cwd, "version.list", {})).toMatchObject({
      versions: [{ version, phase: "merged", merged: true, based_on: null }],
    });
    expect(await executeOperation(project.cwd, "version.status", { version })).toMatchObject({
      version, phase: "merged", graph_schema: "ait-specgraph/1",
    });
    const historicOrigin = governanceE2Data(await readLayerLifecycleState(query), "read the actual inline opening history").state.base.semantic;
    expect(historicOrigin).toMatchObject({ profile: "spec-evolution/1", version: { kind: "version", id: version },
      documents: [], chunks: [], edges: [], artifacts: [] });
    const promoted = governanceE2Data(await readSpecSnapshot({ project, version: { kind: "baseline" } }), "read the current merged baseline");
    const archived = governanceE2Data(await readSpecSnapshot({ project, version: { kind: "version", id: version } }), "read declared history");
    for (const { file, content, sha256 } of promoted.documents) {
      expect(archived.documents.find((document) => document.file === file)).toMatchObject({ content, sha256 });
    }
    expect(promoted.documents.map(({ file }) => file)).toContain(GOVERNANCE_FLOW_FSD_FILE);
    expect(archived.edges).toEqual(promoted.edges);
    expect(fs.readFileSync(ledger)).toEqual(inline);
    const history = governanceE2Data(await readVersionHistory({ project }), "read merged version history");
    expect(history.versions).toMatchObject([{ version, phase: "merged", binding: { docsAnchor: version, hostCommit: binding.hostCommit } }]);
    const historical = governanceE2Data(await readAcceptanceView({ project, version, mode: "historical" }), "read stored TEST outcomes after merge");
    expect(historical.evidence).toHaveLength(configuredRuns.length);
    expect(historical.evidence).toEqual(expect.arrayContaining(acceptance.evidence));
    expect(treeSnapshot(project.cwd)).toEqual(mergedTree);
  });

  it("rejects legacy actions, cross-file decisions and an outdated discussion before writing an ordinary batch", { timeout: 90_000 }, async () => {
    const fixture = await governanceFlowReady();
    await governanceConfirmRequirement(fixture, GOVERNANCE_FLOW_PRD_FILE, GOVERNANCE_FLOW_REQUIREMENT,
      governanceFlowRequirement("输入验证拒绝无来源的请求"));
    const snapshot = await governanceFlowSnapshot(fixture);
    const scope = { kind: "fsd", file: GOVERNANCE_FLOW_FSD_FILE, parent: GOVERNANCE_FLOW_PRD } as const;
    const discussion = governanceE2Data(await reviewLayer({
      project: fixture.project, layer: "fsd", scope, request: GOVERNANCE_FLOW_REQUEST,
    }), "read full source before a mixed ordinary proposal");
    expect(discussion.input.requiredDecisions).toContain(GOVERNANCE_FLOW_RESPONSIBILITY);
    const modify: Specs.Decision = {
      id: GOVERNANCE_FLOW_RESPONSIBILITY, action: "modify",
      before: governanceFlowDecisionSource(snapshot, GOVERNANCE_FLOW_RESPONSIBILITY),
      content: governanceE2FsdChunk(GOVERNANCE_FLOW_RESPONSIBILITY, "Orchestrator",
        "维持现有入口并补充输入验证。", "export function govern(input: string): Promise<{ accepted: boolean }>;"),
      reason: "确有内容变化",
    };
    const request = { project: fixture.project, layer: "fsd", request: GOVERNANCE_FLOW_REQUEST,
      contextToken: discussion.contextToken } as const;
    const before = treeSnapshot(fixture.project.cwd);
    for (const action of ["keep", "delete"] as const) {
      const rejected = governanceE2Failure(await applyLayerDecision({ ...request, changes: {
        decisions: [modify, { id: GOVERNANCE_FLOW_TEST, action,
          before: governanceFlowDecisionSource(snapshot, GOVERNANCE_FLOW_TEST), reason: "旧格式动作" }],
        graph: emptyGraph(),
      } }), "SPEC_INVALID");
      expect(rejected).toEqual({
        ok: false, code: "SPEC_INVALID",
        error: `Current discussion decisions only accept add or modify: ${GOVERNANCE_FLOW_TEST}`,
      });
      expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
    }
    const child = snapshot.semantic.chunks.find(({ id }) => id === GOVERNANCE_FLOW_CHILD_RESPONSIBILITY);
    if (child === undefined) throw new Error("Missing the real child decision source");
    const crossFile: Specs.Decision = { id: child.id, action: "modify",
      before: governanceFlowDecisionSource(snapshot, child.id), content: child.content + "\nA real edit outside the discussed file.\n",
      reason: "A parent discussion cannot write the child file" };
    const apply = (decisions: Specs.Decision[]) => applyLayerDecision({ ...request, changes: { decisions, graph: emptyGraph() } });
    const outside = governanceE2Failure(await apply([modify, crossFile]), "SPEC_INVALID");
    expect(outside.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
      expect.objectContaining({ file: scope.file, chunk: child.id }),
    ]) });
    expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
    expect(await governanceFlowSnapshot(fixture)).toEqual(snapshot);

    expect(governanceE2Data(await apply([modify]), "accept the scoped modification"))
      .toMatchObject({ changed: [GOVERNANCE_FLOW_RESPONSIBILITY], retained: [] });
    const accepted = await governanceFlowSnapshot(fixture);
    const afterApply = treeSnapshot(fixture.project.cwd);
    const stale = governanceE2Failure(await apply([modify]), "CONTEXT_TOKEN_STALE");
    expect(stale.details?.effect).toBe("none");
    expect(treeSnapshot(fixture.project.cwd)).toEqual(afterApply);
    expect(await governanceFlowSnapshot(fixture)).toEqual(accepted);
  });

  it("checks real graph changes and selected bindings at apply before writing the batch", { timeout: 30_000 }, async () => {
    const fixture = await governanceFlowReady();
    const { project } = fixture;
    const request = GOVERNANCE_FLOW_REQUEST;
    await governanceFlowEditParent(fixture, "明确同一模块内的依赖及其提供方");
    const scope = { kind: "decompose", file: GOVERNANCE_FLOW_CHILD_FILE,
      parent: GOVERNANCE_FLOW_RESPONSIBILITY, childRoot: GOVERNANCE_FLOW_CHILD } as const;
    const discussion = governanceE2Data(await reviewLayer({ project, layer: "fsd", request, scope }),
      "review the existing child before modifying its graph");
    const apply = (graph: Specs.GraphDelta) => applyLayerDecision({
      project, layer: "fsd", request, contextToken: discussion.contextToken, changes: { decisions: [], graph },
    });
    const before = treeSnapshot(project.cwd);
    const removingIdentity = emptyGraph();
    removingIdentity.nodes.remove = [GOVERNANCE_FLOW_CHILD_RESPONSIBILITY];
    const removed = governanceE2Failure(await apply(removingIdentity), "MUTATION_CONFLICT");
    expect(removed.details?.issues).toContainEqual(expect.objectContaining({
      chunk: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, field: "changes.graph.nodes.remove", severity: "block",
    }));
    expect(removed.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(before);

    const removingParent = emptyGraph();
    removingParent.remove = [{ src: GOVERNANCE_FLOW_RESPONSIBILITY, dst: GOVERNANCE_FLOW_CHILD, rel: "decomposes" }];
    const orphan = governanceE2Failure(await apply(removingParent), "SPEC_INVALID");
    expect(orphan.details?.issues).toContainEqual(expect.objectContaining({
      code: "SPEC_INVALID", field: "changes.graph", file: GOVERNANCE_FLOW_CHILD_FILE,
      chunk: GOVERNANCE_FLOW_CHILD, severity: "block",
    }));
    expect(orphan.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(before);

    const emptyProvider = emptyGraph();
    emptyProvider.add = [{ src: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, dst: GOVERNANCE_FLOW_CHILD_TEST, rel: "depends_on" }];
    const invalidProvider = governanceE2Failure(await apply(emptyProvider), "SPEC_INVALID");
    expect(invalidProvider.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "DEPENDENCY_INVALID", file: GOVERNANCE_FLOW_CHILD_FILE,
        chunk: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, severity: "block" }),
      expect.objectContaining({ code: "INTERFACE_MISSING", file: GOVERNANCE_FLOW_CHILD_FILE,
        chunk: GOVERNANCE_FLOW_CHILD_TEST, severity: "block" }),
    ]));
    expect(invalidProvider.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(before);

    const crossModule = emptyGraph();
    crossModule.add = [{ src: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, dst: GOVERNANCE_FLOW_RESPONSIBILITY, rel: "depends_on" }];
    const invalidDependency = governanceE2Failure(await apply(crossModule), "SPEC_INVALID");
    expect(invalidDependency.details?.issues).toContainEqual(expect.objectContaining({
      code: "DEPENDENCY_INVALID", file: GOVERNANCE_FLOW_CHILD_FILE, chunk: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, severity: "block",
    }));
    expect(invalidDependency.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(before);

    const sibling = `${GOVERNANCE_FLOW_CHILD}:normalization`;
    const addSibling = emptyGraph();
    addSibling.nodes.set = [graphNode(sibling, GOVERNANCE_FLOW_CHILD_FILE, "fsd", GOVERNANCE_FLOW_CHILD, "responsibility")];
    const admitted = await governanceFlowApply({ fixture, layer: "fsd", scope, changes: { graph: addSibling, decisions: [
      governanceFlowAdd(sibling, GOVERNANCE_FLOW_CHILD_FILE, governanceE2FsdChunk(sibling, "Input normalization",
        "整理提交的输入并保持独立的接口。", "export function normalize(input: string): string;"), GOVERNANCE_FLOW_CHILD_TEST),
    ] } });
    expect(admitted.applied.changed).toContain(sibling);
    const siblingDependency = { src: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, dst: sibling, rel: "depends_on" } as const;
    const depends = emptyGraph();
    depends.add = [siblingDependency];
    const blockedDiscussion = governanceE2Data(await reviewLayer({ project, layer: "fsd", request, scope }),
      "discuss the unaddressed sibling provider");
    const beforeProvider = treeSnapshot(project.cwd);
    const waiting = governanceE2Failure(await applyLayerDecision({
      project, layer: "fsd", request, contextToken: blockedDiscussion.contextToken,
      changes: { decisions: [], graph: depends },
    }), "IMPACT_UNRESOLVED");
    expect(waiting.error).toBe(`Target ${siblingDependency.src} is waiting for provider ${sibling}`);
    expect(waiting.details?.issues).toContainEqual(expect.objectContaining({
      code: "IMPACT_UNRESOLVED", file: scope.file, chunk: siblingDependency.src, field: "changes.graph", severity: "block",
    }));
    expect(waiting.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(beforeProvider);
    const provider = await governanceFlowEdit({ fixture, layer: "fsd", scope, modifications: {
      [sibling]: governanceE2FsdChunk(sibling, "Input normalization", "整理提交的输入并保留输入顺序。",
        "export function normalize(input: string): string;"),
    } });
    expect(provider.applied.changed).toEqual([sibling]);
    const nextDiscussion = governanceE2Data(await reviewLayer({ project, layer: "fsd", request, scope }),
      "discuss the dependency after accepting the actual provider");
    expect(nextDiscussion.input.requiredDecisions).toEqual([GOVERNANCE_FLOW_CHILD, GOVERNANCE_FLOW_CHILD_RESPONSIBILITY]);
    const beforeDependency = await governanceFlowSnapshot(fixture);
    const beforeDependencyTree = treeSnapshot(project.cwd);
    const missingUse = governanceE2Failure(await applyLayerDecision({
      project, layer: "fsd", request, contextToken: nextDiscussion.contextToken,
      changes: { decisions: [], graph: depends },
    }), "SPEC_INVALID");
    expect(missingUse.details?.issues).toContainEqual(expect.objectContaining({
      code: "SPEC_PENDING", file: GOVERNANCE_FLOW_CHILD_FILE, chunk: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, severity: "block",
      message: `Sibling dependency ${siblingDependency.src} -> ${siblingDependency.dst} has no concrete dependencyUses contract.`,
    }));
    expect(missingUse.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(beforeDependencyTree);

    const siblingUse: Specs.Snapshot["dependencyUses"][number] = {
      consumer: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, provider: sibling,
      boundaryConsumer: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, boundaryProvider: sibling, symbols: ["normalize"],
    };
    depends.dependencyUses.set = [siblingUse];
    const unrelated = governanceE2DocumentPath(beforeDependency, GOVERNANCE_FLOW_FSD_FILE);
    const original = fs.readFileSync(unrelated);
    const reads = vi.spyOn(fs.promises, "readFile");
    const assemble = vi.spyOn(discussionInput, "prepareDiscussionInput");
    const rebuild = vi.spyOn(discussionInput, "buildDiscussionInput");
    try {
      governanceE2Data(await applyLayerDecision({ project, layer: "fsd", request, contextToken: nextDiscussion.contextToken,
        changes: { decisions: [], graph: depends },
      }), "admit a graph-only dependency with the actual sibling interface use");
      expect(assemble.mock.calls.length + rebuild.mock.calls.length).toBeLessThanOrEqual(1);
      // The accepted source may read its ancestor once, including for the source reference.
      // Rebuilding the full discussion would read the unchanged ancestor again.
      const ancestorReads = reads.mock.calls.filter(([file]) => typeof file === "string" && file === unrelated);
      expect(ancestorReads.length).toBeLessThanOrEqual(1);
    } finally {
      reads.mockRestore();
      assemble.mockRestore();
      rebuild.mockRestore();
    }
    const applied = await governanceFlowSnapshot(fixture);
    expect(applied.semantic.edges).toContainEqual(siblingDependency);
    expect(applied.semantic.dependencyUses).toContainEqual(siblingUse);
    expect(applied.history?.batches.at(-1)?.changes).toEqual({ decisions: [], graph: depends });
    expect(fs.readFileSync(unrelated)).toEqual(original);

    await governanceFlowEditParent(fixture, "规范提供方对原始输入的保留");
    const selectedSnapshot = await governanceFlowSnapshot(fixture);
    const selected = governanceE2DocumentPath(selectedSnapshot, GOVERNANCE_FLOW_CHILD_FILE);
    const selectedDiscussion = governanceE2Data(await reviewLayer({ project, layer: "fsd", request, scope }),
      "discuss a valid selected source before injecting the fault");
    expect(selectedDiscussion.input.requiredDecisions).toEqual([GOVERNANCE_FLOW_CHILD, sibling]);
    expect(selectedDiscussion.input.targetStates).toContainEqual(expect.objectContaining({
      id: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, state: "blocked", blocked_by: [sibling],
    }));
    const selectedChunk = selectedSnapshot.semantic.chunks.find(({ id }) => id === sibling);
    if (selectedChunk === undefined) throw new Error("Missing the accepted sibling source");
    const selectedDocument = selectedSnapshot.semantic.documents.find(({ file }) => file === GOVERNANCE_FLOW_CHILD_FILE);
    expect(selectedDocument?.chunks[0]?.id).toBe(GOVERNANCE_FLOW_CHILD);
    fs.appendFileSync(selected, Buffer.from([0xff]));
    const damagedTree = treeSnapshot(project.cwd);
    const damaged = governanceE2Failure(await applyLayerDecision({
      project, layer: "fsd", request, contextToken: selectedDiscussion.contextToken,
      changes: { graph: emptyGraph(), decisions: [{ id: sibling, action: "modify",
        before: governanceFlowDecisionSource(selectedSnapshot, sibling), content: `${selectedChunk.content}\n保留原始输入。\n`,
        reason: "核对本轮真正选择了提供方正文",
      }] },
    }), "SOURCE_INVALID");
    expect(damaged.error).toContain("Selected document bytes do not match the index");
    // This modify selects the whole discussion file. Its first indexed range locates the failed file read.
    expect(damaged.details?.issues).toContainEqual(expect.objectContaining({
      code: "SOURCE_INVALID", file: GOVERNANCE_FLOW_CHILD_FILE, chunk: GOVERNANCE_FLOW_CHILD, severity: "block",
    }));
    expect(damaged.details?.effect).toBe("none");
    const explicit = governanceE2Failure(await readMutationSnapshot({
      project, version: { kind: "version", id: fixture.version },
    }), "SOURCE_INVALID");
    const selectedPath = path.relative(project.cwd, selected).replace(/\\/g, "/");
    expect(explicit.details?.issues).toContainEqual(expect.objectContaining({
      code: "SOURCE_INVALID", file: selectedPath, severity: "block", message: `${selectedPath} is not valid UTF-8`,
    }));
    expect(explicit.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(damagedTree);
  });

  it("confirms carried and new TDD decisions together and requires the same upstream for generation", { timeout: 45_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    const { project, version } = fixture;
    governanceFlowInitializeRepositories(project);
    await governanceE2ConfirmDesign(fixture);
    const implementationScope = { kind: "tdd", file: GOVERNANCE_E2_IMPL_FILE, parent: GOVERNANCE_E2_RESPONSIBILITY } as const;
    const testsScope = { kind: "tdd", file: GOVERNANCE_E2_TESTS_FILE, parent: GOVERNANCE_E2_MODULE_TEST } as const;
    const source = await governanceFlowSnapshot(fixture);
    const preserved = source.semantic.chunks.find(({ id }) => id === GOVERNANCE_E2_IMPL);
    const tests = source.semantic.chunks.find(({ id }) => id === GOVERNANCE_E2_TESTS_TEST);
    const testDesign = source.semantic.chunks.find(({ id }) => id === GOVERNANCE_E2_TESTS);
    const unit = source.semantic.chunks.find(({ id }) => id === GOVERNANCE_E2_IMPL_TEST);
    if (preserved === undefined || tests === undefined || testDesign === undefined || unit === undefined) {
      throw new Error("Expected the two real TDD designs and the implementation unit TEST");
    }
    const initial = governanceE2Data(await prepareGeneration({ project, tdd: implementationScope.file }),
      "admit the originally confirmed implementation TDD");
    expect(initial).toMatchObject({ mode: "prepare", delivery: { record: { target: GOVERNANCE_E2_IMPL_TARGET } } });
    governanceE2Data(await reopenLayer({ project, layer: "tdd" }), "reopen the real TDD layer");
    const reopenedTree = treeSnapshot(project.cwd);
    governanceE2Failure(await prepareGeneration({ project, tdd: implementationScope.file }), "TDD_NOT_CONFIRMED");
    expect(treeSnapshot(project.cwd)).toEqual(reopenedTree);

    const note = "以独立空白输入核对本轮的拒绝结果。";
    await governanceE2EditEngine(fixture, "用可区分的门禁结果处理空白输入", "只包含空白字符的输入必须得到拒绝结论。");
    expect(governanceE2Data(await confirmLayer({ project, layer: "fsd",
      review: governanceE2Submission(await governanceE2ReviewContext(fixture)),
    }), "confirm the changed source for the existing implementation").phase).toBe("fsd-confirm");
    const treeBeforeTargetConflict = treeSnapshot(project.cwd);
    const wrongTarget = "tests/second-governance-owner.cjs";
    const targetDiscussion = governanceE2Data(await reviewLayer({ project, layer: "tdd",
      request: GOVERNANCE_FLOW_REQUEST, scope: implementationScope,
    }), "discuss the current unique implementation owner");
    expect(targetDiscussion.input.requiredDecisions).toContain(preserved.id);
    const conflictingTarget = governanceE2Failure(await applyLayerDecision({
      project, layer: "tdd", request: GOVERNANCE_FLOW_REQUEST, contextToken: targetDiscussion.contextToken,
      changes: { graph: emptyGraph(), decisions: [{ id: preserved.id, action: "modify",
        before: governanceFlowDecisionSource(source, preserved.id),
        content: preserved.content.replace(GOVERNANCE_E2_IMPL_TARGET, wrongTarget), reason: "conflicting target declaration",
      }] },
    }), "MUTATION_CONFLICT");
    expect(conflictingTarget.details?.issues).toContainEqual(expect.objectContaining({
      field: "target_file", file: implementationScope.file, chunk: preserved.id, severity: "block",
    }));
    expect(conflictingTarget.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(treeBeforeTargetConflict);

    const implementationTest = await governanceFlowEdit({ fixture, layer: "tdd", scope: implementationScope,
      modifications: { [unit.id]: `${unit.content}\n将仅包含制表符的输入交给 govern，断言返回 { accepted: false }。\n` },
    });
    expect(implementationTest.applied.changed).toEqual([unit.id]);
    const implementationBatch = (await governanceFlowSnapshot(fixture)).history?.batches.at(-1);
    if (implementationBatch === undefined) throw new Error("Missing the changed implementation TEST batch");

    const reviewLedgerBefore = governanceE2Data(await readRecords({ project, version, kind: "review" }),
      "read valid upper-layer review before TDD handling");
    const assemble = vi.spyOn(discussionInput, "prepareDiscussionInput");
    const rebuildReview = vi.spyOn(interfaceReviewFacts, "buildInterfaceReviewContext");
    const edited = await (async () => {
      try {
        const applied = await governanceFlowEdit({ fixture, layer: "tdd", scope: testsScope,
          modifications: {
            [testDesign.id]: `${testDesign.content}\n组合测试须覆盖实现文件对空白输入的结论。\n`,
            [tests.id]: `${tests.content}\n${note}\n`,
          },
        });
        expect(assemble.mock.calls.length).toBeLessThanOrEqual(1);
        expect(rebuildReview).not.toHaveBeenCalled();
        return applied;
      } finally {
        assemble.mockRestore();
        rebuildReview.mockRestore();
      }
    })();
    expect(governanceE2Data(await readRecords({ project, version, kind: "review" }),
      "preserve actual review when only TDD content changes")).toEqual(reviewLedgerBefore);
    expect(edited.applied.changed).toEqual([testDesign.id, tests.id]);
    expect(edited.discussion.input.upstreamChanges.filter(({ confirmationId }) => confirmationId === null)
      .map(({ source, batchId, targetChunks }) => ({ source, batchId, targetChunks }))).toEqual([
      { source: unit.id, batchId: implementationBatch.id, targetChunks: [testDesign.id] },
    ]);
    const editedSource = await governanceFlowSnapshot(fixture);
    const newBatch = editedSource.history?.batches.at(-1);
    expect(newBatch?.changes.decisions.map(({ id, action }) => [id, action])).toEqual([
      [testDesign.id, "modify"], [tests.id, "modify"],
    ]);
    const retained = await governanceFlowEdit({ fixture, layer: "tdd", scope: implementationScope });
    expect(retained.applied.changed).toEqual([]);
    const afterAnalysis = await governanceFlowSnapshot(fixture);
    expect(afterAnalysis.history).toEqual(editedSource.history);
    expect(afterAnalysis.semantic).toEqual(editedSource.semantic);
    const working = governanceE2Data(await readLayerWorkingState({ project, version }), "read actual accepted file sources");
    if (working === null) throw new Error("Missing current TDD working state");
    const oldFile = working.state.acceptedFiles.find(({ file }) => file === implementationScope.file);
    expect(oldFile).toMatchObject({ batchId: null, retainedEpoch: working.state.epochs.tdd });
    expect(working.state.acceptedFiles.find(({ file }) => file === testsScope.file)?.batchId).toBe(newBatch?.id);
    expect(afterAnalysis.semantic.chunks.find(({ id }) => id === preserved.id)?.content).toBe(preserved.content);
    expect(afterAnalysis.semantic.chunks.find(({ id }) => id === tests.id)?.content).toContain(note);

    const discussionOnConfirm = vi.spyOn(discussionInput, "buildDiscussionInput");
    const impactsOnConfirm = vi.spyOn(specQueries, "queryImpact");
    const confirmed = await (async () => {
      try {
        const result = governanceE2Data(await confirmLayer({ project, layer: "tdd" }), "confirm both effective TDD designs");
        expect(discussionOnConfirm).not.toHaveBeenCalled();
        expect(impactsOnConfirm).not.toHaveBeenCalled();
        return result;
      } finally {
        discussionOnConfirm.mockRestore();
        impactsOnConfirm.mockRestore();
      }
    })();
    const ids = [GOVERNANCE_E2_IMPL, GOVERNANCE_E2_IMPL_TEST, GOVERNANCE_E2_TESTS, GOVERNANCE_E2_TESTS_TEST];
    expect(confirmed.phase).toBe("tdd-confirm");
    expect([...confirmed.confirmedChunks].sort()).toEqual([...ids].sort());
    expect(await executeOperation(project.cwd, "version.status", { version })).toMatchObject({
      phase: "tdd-confirm", working: [], staged: [], committed: expect.arrayContaining(ids),
    });
    expect(governanceE2Data(await prepareGeneration({ project, tdd: implementationScope.file }),
      "admit the carried implementation TDD")).toMatchObject({
      mode: "prepare", delivery: { record: { target: GOVERNANCE_E2_IMPL_TARGET } },
    });
    expect(governanceE2Data(await prepareGeneration({ project, tdd: testsScope.file }),
      "admit the newly confirmed test TDD")).toMatchObject({
      mode: "prepare", delivery: { record: { target: GOVERNANCE_E2_TEST_TARGET } },
    });

    governanceE2Data(await reopenLayer({ project, layer: "fsd" }), "reopen required upstream FSD");
    await governanceE2EditEngine(fixture, "明确校验输入对应的版本",
      "本轮增加明确的上游输入规则。",
      "export function govern(input: string, revision: string): Promise<{ accepted: boolean }>;");
    expect(await executeOperation(project.cwd, "version.status", { version })).toMatchObject({
      phase: "fsd-creating", working: expect.arrayContaining([GOVERNANCE_E2_RESPONSIBILITY]),
    });
    const unconfirmedTree = treeSnapshot(project.cwd);
    const blocked = governanceE2Failure(await prepareGeneration({ project, tdd: implementationScope.file }), "TDD_NOT_CONFIRMED");
    expect(blocked.error).toContain("current phase is fsd-creating");
    expect(blocked.details).toMatchObject({ effect: "none", issues: [{ code: "TDD_NOT_CONFIRMED", severity: "block" }] });
    expect(blocked.details?.issues[0]).not.toHaveProperty("chunk");
    expect(treeSnapshot(project.cwd)).toEqual(unconfirmedTree);
  });

  it("C21-01 blocks the unresolved child module despite valid review, narrowed required and warn policies", { timeout: 90_000 }, async () => {
    const fixture = await governanceFlowReady();
    const beforeEdit = await governanceFlowSnapshot(fixture);
    const changed = await governanceFlowEditParent(fixture);
    expect(changed.applied.changed).toEqual([GOVERNANCE_FLOW_RESPONSIBILITY]);
    expect(changed.applied.pending.filter((issue) => issue.code === "IMPACT_PENDING")).toEqual([]);
    const pending = governanceE2Data(await readPendingLayerImpacts({ project: fixture.project, version: fixture.version }),
      "read cumulative child work from the accepted parent decision");
    expect(pending).toEqual(governanceChildImpacts());
    const current = await governanceFlowSnapshot(fixture);
    expect(current.semantic.chunks.filter((actual) => actual.file === GOVERNANCE_FLOW_CHILD_FILE))
      .toEqual(beforeEdit.semantic.chunks.filter((actual) => actual.file === GOVERNANCE_FLOW_CHILD_FILE));
    expect(governanceE2Data(validateSpec({ snapshot: current.semantic, validation: {
      stage: "fsd", required: [GOVERNANCE_FLOW_RESPONSIBILITY], pendingAllowed: true, policy: current.policy,
    } }), "validate structurally legal impacted hierarchy").passed).toBe(true);
    const review = governanceE2Submission(await governanceE2ReviewContext(fixture));
    const before = treeSnapshot(fixture.project.cwd);
    const first = governanceE2Data(await governanceFlowGate(fixture, { required: [GOVERNANCE_FLOW_RESPONSIBILITY], review }), "read blocked child impact gate");
    const second = governanceE2Data(await governanceFlowGate(fixture, { required: [], review }), "read gate with empty required");
    expect(first.passed).toBe(false);
    expect(second.passed).toBe(false);
    const impactFacts = (report: Protocol.CheckReport) => report.issues.filter((issue) => issue.code === "IMPACT_PENDING");
    const originalParent = beforeEdit.history?.batches.find(({ changes }) => changes.decisions.some(
      ({ id, action }) => id === GOVERNANCE_FLOW_RESPONSIBILITY && action === "add"));
    if (originalParent === undefined) throw new Error("Missing the parent FSD creation batch");
    expect(impactFacts(first)).toEqual(governanceChildSourceBlocks([
      `parent responsibility ${GOVERNANCE_FLOW_RESPONSIBILITY} in batch ${originalParent.id}`,
    ]));
    expect(impactFacts(second)).toEqual(impactFacts(first));
    expect(first.issues.filter(({ severity }) => severity === "block")).toEqual(impactFacts(first));
    expect(second.issues.filter(({ severity }) => severity === "block")).toEqual(impactFacts(first));
    expect(governanceE2Data(await governanceFlowGate(fixture, { required: [GOVERNANCE_FLOW_RESPONSIBILITY], review }), "repeat stable impact gate"))
      .toEqual(first);
    expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    const state = governanceE2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "project actual pending impacts");
    expect(state.phase).toBe("fsd-creating");
    expect(state.pending.filter((issue) => issue.code === "IMPACT_PENDING")).toEqual([]);
    expect(impactFacts(first).map(({ chunk, file }) => ({ chunk, file })))
      .toEqual(pending.map(({ chunk, file }) => ({ chunk, file })));
    const refused = governanceE2Failure(await confirmLayer({ project: fixture.project, layer: "fsd", review }), "SPEC_INVALID");
    expect(refused.details?.issues.filter((issue) => issue.code === "IMPACT_PENDING")).toEqual(impactFacts(first));
    expect(refused.details?.effect).toBe("none");
    expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
  });

  it.each(["empty analysis", "modify"] as const)("C21-01 resolves impacts after real child %s and reopens them on another parent edit", { timeout: 90_000 }, async (action) => {
    const fixture = await governanceFlowReady();
    const parent = await governanceFlowEditParent(fixture);
    const unrelated = await governanceFlowEdit({
      fixture, layer: "fsd", scope: { kind: "fsd", file: GOVERNANCE_FLOW_FSD_FILE, parent: GOVERNANCE_FLOW_PRD },
    });
    expect(unrelated.applied).toMatchObject({ changed: [], retained: [] });
    const pending = governanceE2Data(await readPendingLayerImpacts({ project: fixture.project, version: fixture.version }),
      "read child obligations after an empty parent analysis");
    expect(pending).toEqual(governanceChildImpacts());
    const beforeChild = await governanceFlowSnapshot(fixture);
    const childScope = { kind: "decompose", file: GOVERNANCE_FLOW_CHILD_FILE,
      parent: GOVERNANCE_FLOW_RESPONSIBILITY, childRoot: GOVERNANCE_FLOW_CHILD } as const;
    const child = await governanceFlowEdit({
      fixture, layer: "fsd", scope: childScope,
      ...(action === "empty analysis" ? {} : { modifications: {
        [GOVERNANCE_FLOW_CHILD_RESPONSIBILITY]: governanceE2FsdChunk(GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, "Engine", "承接父模块的新失败边界并验证空请求。", "export function govern(input: string): Promise<{ accepted: boolean }>;"),
      } }),
    });
    const changedIds: Protocol.ChunkId[] = action === "modify" ? [GOVERNANCE_FLOW_CHILD_RESPONSIBILITY] : [];
    expect(child.input.changes.decisions.map(({ id, action }) => ({ id, action })))
      .toEqual(changedIds.map((id) => ({ id, action: "modify" })));
    expect(child.applied).toMatchObject({ changed: changedIds, retained: [] });
    const confirmations = governanceE2Data(await readLayerConfirmations({ project: fixture.project,
      version: fixture.version, layer: "prd", projection: "identities" }), "read the confirmed PRD origin and amendment");
    expect(confirmations).toHaveLength(2);
    const [initial, amendment] = confirmations;
    expect(parent.discussion.input.upstreamChanges).toEqual([expect.objectContaining({
      source: GOVERNANCE_FLOW_REQUIREMENT, confirmationId: amendment!.id, batchId: amendment!.batchIds[0],
    })]);
    const parentBatch = beforeChild.history?.batches.at(-1);
    if (parentBatch === undefined) throw new Error("Missing the real parent FSD change batch");
    const targetChunks = [GOVERNANCE_FLOW_CHILD, GOVERNANCE_FLOW_CHILD_RESPONSIBILITY];
    expect(child.discussion.input.requiredDecisions).toEqual(targetChunks);
    expect(child.discussion.input.upstreamChanges.map(({ source, confirmationId, batchId, targetChunks }) =>
      ({ source, confirmationId, batchId, targetChunks }))).toEqual([
      { source: GOVERNANCE_FLOW_REQUIREMENT, confirmationId: initial!.id, batchId: initial!.batchIds[0], targetChunks },
      { source: GOVERNANCE_FLOW_REQUIREMENT, confirmationId: amendment!.id, batchId: amendment!.batchIds[0], targetChunks },
      { source: GOVERNANCE_FLOW_RESPONSIBILITY, confirmationId: null, batchId: parentBatch.id, targetChunks },
    ]);
    if (action === "modify") {
      expect(governanceE2Data(await readPendingLayerImpacts({ project: fixture.project, version: fixture.version }),
        "retain the independently selected root after changing the child responsibility")).toEqual([governanceChildImpacts()[0]]);
      const root = await governanceFlowEdit({ fixture, layer: "fsd", scope: childScope });
      expect(root.discussion.input.requiredDecisions).toEqual([GOVERNANCE_FLOW_CHILD]);
      expect(root.applied).toMatchObject({ changed: [], retained: [] });
    }
    expect(governanceE2Data(await readPendingLayerImpacts({ project: fixture.project, version: fixture.version }),
      "read cumulative obligations after accepting the actual child scope")).toEqual([]);
    const afterChild = await governanceFlowSnapshot(fixture);
    expect(afterChild.semantic.edges).toEqual(beforeChild.semantic.edges);
    const unchangedChunks = (snapshot: Specs.MutationSnapshot) => snapshot.semantic.chunks
      .filter((entry) => !changedIds.includes(entry.id))
      .map(({ id, content }) => ({ id, content }));
    expect(unchangedChunks(afterChild)).toEqual(unchangedChunks(beforeChild));
    const expectedDecisions = child.input.changes.decisions.map((decision) => {
      const document = beforeChild.semantic.documents.find(({ file }) => file === GOVERNANCE_FLOW_CHILD_FILE);
      const position = document?.chunks.findIndex(({ id }) => id === decision.id) ?? -1;
      if (document === undefined || position < 0) throw new Error("Missing the original child decision range");
      return { ...decision, placement: { file: document.file, after: document.chunks[position - 1]?.id ?? null } };
    });
    expect(afterChild.history?.batches.flatMap((batch) => batch.changes.decisions).slice(
      beforeChild.history?.batches.flatMap((batch) => batch.changes.decisions).length ?? 0,
    )).toEqual(expectedDecisions);
    const review = governanceE2Submission(await governanceE2ReviewContext(fixture));
    const before = treeSnapshot(fixture.project.cwd);
    const resolved = governanceE2Data(await governanceFlowGate(fixture, { review }), "read resolved real child impacts");
    expect(resolved.passed, JSON.stringify(resolved.issues)).toBe(true);
    expect(resolved.issues.filter((issue) => issue.code === "IMPACT_PENDING")).toEqual([]);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
    await governanceFlowEditParent(fixture, "新增明确重试限制，要求下游重新处置");
    const reopenedReview = governanceE2Submission(await governanceE2ReviewContext(fixture));
    const reopenedBefore = treeSnapshot(fixture.project.cwd);
    const reopened = governanceE2Data(await governanceFlowGate(fixture, { review: reopenedReview }), "read reopened parent impacts");
    expect(reopened.passed).toBe(false);
    const originalParent = beforeChild.history?.batches.find(({ changes }) => changes.decisions.some(
      ({ id, action }) => id === GOVERNANCE_FLOW_RESPONSIBILITY && action === "add"));
    if (originalParent === undefined) throw new Error("Missing the parent FSD creation batch");
    expect(reopened.issues.filter((issue) => issue.code === "IMPACT_PENDING")).toEqual(governanceChildSourceBlocks([
      `parent responsibility ${GOVERNANCE_FLOW_RESPONSIBILITY} in batch ${originalParent.id}`,
      `parent responsibility ${GOVERNANCE_FLOW_RESPONSIBILITY} in batch ${parentBatch.id}`,
      `upstream confirmation ${amendment!.id}`,
    ]));
    const reopenedPending = governanceE2Data(await readPendingLayerImpacts({ project: fixture.project, version: fixture.version }),
      "reread the two child targets after another parent decision");
    expect(reopenedPending).toEqual(governanceChildImpacts());
    expect(treeSnapshot(fixture.project.cwd)).toEqual(reopenedBefore);
  });

  it("C21-01 selects FSD work after PRD confirmation and enforces accepted obligations at each layer", { timeout: 90_000 }, async () => {
    const fixture = await governanceFlowReady();
    const { project, version } = fixture;
    const readImpacts = async () => governanceE2Data(await readPendingLayerImpacts({ project, version }), "read cumulative impacts");
    const impactsIn = (issues: readonly Protocol.Issue[]) => issues.filter(({ code }) => code === "IMPACT_PENDING");
    const initial = await governanceFlowSnapshot(fixture);
    const initialPrdBatch = initial.history?.batches.find(({ validation }) => validation.stage === "prd");
    if (initialPrdBatch === undefined) throw new Error("Missing the original PRD creation batch");
    const oldRequirement = governanceFlowRequirement("保留所有实际影响并逐层处置");
    const newRequirement = governanceFlowRequirement("按新方向重新处置所有已存在的下层设计");
    governanceE2Data(await reopenLayer({ project, layer: "prd" }), "reopen actual PRD");
    const draft = await governanceFlowEdit({
      fixture, layer: "prd", scope: { kind: "prd", file: GOVERNANCE_FLOW_PRD_FILE },
      modifications: { [GOVERNANCE_FLOW_REQUIREMENT]: newRequirement },
    });
    expect(draft.applied.changed).toEqual([GOVERNANCE_FLOW_REQUIREMENT]);
    expect(impactsIn(draft.applied.pending)).toEqual([]);
    const draftTree = treeSnapshot(project.cwd);
    expect(await readImpacts()).toEqual([]);
    const draftGate = governanceE2Data(await governanceFlowGate(fixture, { stage: "prd", required: [GOVERNANCE_FLOW_PRD] }),
      "check the open PRD without preassigning FSD work");
    expect(draftGate.passed, JSON.stringify(draftGate.issues)).toBe(true);
    expect(impactsIn(draftGate.issues)).toEqual([]);
    expect(treeSnapshot(project.cwd)).toEqual(draftTree);

    const draftBatch = (await governanceFlowSnapshot(fixture)).history?.batches.at(-1);
    if (draftBatch === undefined) throw new Error("Missing the accepted PRD modification batch");
    const prd = governanceE2Data(await confirmLayer({ project, layer: "prd" }), "confirm the changed PRD");
    expect(prd.phase).toBe("prd-confirm");
    expect(prd.confirmedBatchIds).toEqual([initialPrdBatch.id, draftBatch.id]);
    const waitingTree = treeSnapshot(project.cwd);
    expect(await readImpacts()).toEqual([expect.objectContaining({
      code: "IMPACT_PENDING", chunk: GOVERNANCE_FLOW_RESPONSIBILITY, file: GOVERNANCE_FLOW_FSD_FILE, severity: "warning",
    })]);
    const rootScope = { kind: "fsd", file: GOVERNANCE_FLOW_FSD_FILE, parent: GOVERNANCE_FLOW_PRD } as const;
    const rootDiscussion = governanceE2Data(await reviewLayer({ project, layer: "fsd", request: GOVERNANCE_FLOW_REQUEST, scope: rootScope }),
      "select the responsibility through its real derives edge");
    const confirmations = governanceE2Data(await readLayerConfirmations({ project, version, layer: "prd", projection: "identities" }),
      "read the actual PRD confirmation batches");
    expect(confirmations).toHaveLength(2);
    expect(confirmations[0]!.batchIds).toEqual([initialPrdBatch.id]);
    const latest = confirmations[1]!;
    expect(latest.batchIds).toEqual([draftBatch.id]);
    expect(rootDiscussion.input.upstreamChanges).toEqual([expect.objectContaining({
      source: GOVERNANCE_FLOW_REQUIREMENT, confirmationId: latest.id, batchId: latest.batchIds[0],
      batchIds: latest.batchIds, before: expect.objectContaining({ content: oldRequirement }),
      after: expect.objectContaining({ content: newRequirement }), targetChunks: [GOVERNANCE_FLOW_RESPONSIBILITY], relations: [{
        src: GOVERNANCE_FLOW_REQUIREMENT, dst: GOVERNANCE_FLOW_RESPONSIBILITY, rel: "derives",
      }],
    })]);
    const unopened = governanceE2Failure(await confirmLayer({ project, layer: "fsd" }), "PHASE_NOT_OPEN");
    expect(unopened.details?.effect ?? "none").toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(waitingTree);

    const current = await governanceFlowSnapshot(fixture);
    const edit = governanceE2Data(await applyLayerDecision({
      project, layer: "fsd", request: GOVERNANCE_FLOW_REQUEST, contextToken: rootDiscussion.contextToken,
      changes: { graph: emptyGraph(), decisions: [{
        id: GOVERNANCE_FLOW_RESPONSIBILITY, action: "modify",
        before: governanceFlowDecisionSource(current, GOVERNANCE_FLOW_RESPONSIBILITY),
        content: governanceE2FsdChunk(GOVERNANCE_FLOW_RESPONSIBILITY, "Orchestrator", "拒绝空请求并保留原始失败原因",
          "export function govern(input: string): Promise<{ accepted: boolean }>;"),
        reason: "承接本轮 PRD 确认并明确子模块的新失败边界",
      }] },
    }), "apply the root FSD discussion and establish the child obligation");
    expect(edit.changed).toEqual([GOVERNANCE_FLOW_RESPONSIBILITY]);
    expect(impactsIn(edit.pending)).toEqual([]);
    const pending = await readImpacts();
    expect(pending).toEqual(governanceChildImpacts());
    const projected = governanceE2Data(await readVersionSnapshot({ project, version }), "read state before persisting the new child obligations");
    expect(projected.phase).toBe("fsd-creating");
    expect(impactsIn(projected.pending)).toEqual([]);
    // An actual empty analysis of the parent persists the already visible child
    // work without consuming either child target or adding a history batch.
    const beforePropagation = await governanceFlowSnapshot(fixture);
    const observed = await governanceFlowEdit({ fixture, layer: "fsd", scope: rootScope });
    expect(observed.discussion.input.requiredDecisions).toEqual([]);
    expect(observed.applied).toMatchObject({ changed: [], retained: [] });
    expect(await governanceFlowSnapshot(fixture)).toEqual(beforePropagation);
    expect(await readImpacts()).toEqual(pending);
    const review = governanceE2Submission(await governanceE2ReviewContext(fixture));
    const before = treeSnapshot(project.cwd);
    const state = governanceE2Data(await readVersionSnapshot({ project, version }), "read the actual open FSD state");
    expect(state.phase).toBe("fsd-creating");
    expect(impactsIn(state.pending)).toEqual(pending);
    const allowed = governanceE2Data(await governanceFlowGate(fixture, { stage: "prd", required: [GOVERNANCE_FLOW_PRD] }),
      "read accepted FSD work as a future-layer warning from the PRD gate");
    expect(allowed.passed, JSON.stringify(allowed.issues)).toBe(true);
    expect(impactsIn(allowed.issues)).toEqual(pending);
    const blocked = pending.map((issue) => ({ ...issue, severity: "block" }));
    const disallowed = governanceE2Data(await governanceFlowGate(fixture, { stage: "prd", pendingAllowed: false }), "reject disallowed future work");
    expect(disallowed.passed).toBe(false);
    expect(impactsIn(disallowed.issues)).toEqual(blocked);
    for (const stage of ["fsd", "tdd"] as const) {
      const report = governanceE2Data(await governanceFlowGate(fixture, { stage, required: [], ...(stage === "fsd" ? { review } : {}) }),
        "read accepted work at its own and later layers");
      expect(report.passed).toBe(false);
      expect(impactsIn(report.issues)).toEqual(blocked);
    }
    const refused = governanceE2Failure(await confirmLayer({ project, layer: "fsd", review }), "SPEC_INVALID");
    expect(impactsIn(refused.details?.issues ?? [])).toEqual(blocked);
    expect(refused.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(before);
  });

  it("C21-01 settles same-file responsibilities by confirmed source and admits the provider before its consumer", { timeout: 90_000 }, async () => {
    const fixture = await governanceFlowOpen();
    const { project, version } = fixture;
    const prdScope = { kind: "prd", file: GOVERNANCE_FLOW_PRD_FILE } as const;
    const scope = { kind: "fsd", file: GOVERNANCE_FLOW_FSD_FILE, parent: GOVERNANCE_FLOW_PRD } as const;
    const consumer = { source: GOVERNANCE_FLOW_REQUIREMENT, target: GOVERNANCE_FLOW_RESPONSIBILITY, api: "govern" };
    const provider = { source: GOVERNANCE_FLOW_PRD + ":provider", target: GOVERNANCE_FLOW_FSD + ":provider", api: "normalize" };
    const independent = { source: GOVERNANCE_FLOW_PRD + ":independent", target: GOVERNANCE_FLOW_FSD + ":independent", api: "audit" };
    const responsibilities = [independent, consumer, provider];
    type Responsibility = typeof consumer;
    const order = (entries: readonly Responsibility[]) => [...entries].sort((a, b) => a.target.localeCompare(b.target));
    const formula = (entry: Responsibility, criterion: string) => chunk(entry.source,
      "**用户故事:** 作为维护者，我希望逐项受理上游要求，以便保留真实验收依据。\n\n" +
      "#### 验收标准\n1. WHEN 检查 " + entry.api + " THEN 系统 SHALL " + criterion + "。\n");
    const design = (entry: Responsibility, note: string) => governanceE2FsdChunk(entry.target, entry.api, note,
      "export function " + entry.api + "(input: string): Promise<string>;");
    const prdGraph = emptyGraph();
    prdGraph.nodes.set = [graphNode(GOVERNANCE_FLOW_PRD, prdScope.file, "prd", null, "root"),
      ...responsibilities.map(({ source }) => graphNode(source, prdScope.file, "prd", GOVERNANCE_FLOW_PRD, "responsibility"))];
    await governanceFlowApply({ fixture, layer: "prd", scope: prdScope, changes: { graph: prdGraph, decisions: [
      governanceFlowAdd(GOVERNANCE_FLOW_PRD, prdScope.file, chunk(GOVERNANCE_FLOW_PRD, "三项可独立核对的门禁职责。"), null),
      ...responsibilities.map((entry, index) => governanceFlowAdd(entry.source, prdScope.file, formula(entry, "返回可核对的结果"),
        responsibilities[index - 1]?.source ?? GOVERNANCE_FLOW_PRD)),
    ] } });
    governanceE2Data(await confirmLayer({ project, layer: "prd" }), "confirm the initial three requirements");

    const graph = emptyGraph();
    const derives = ({ source, target }: Responsibility): Specs.Edge => ({ src: source, dst: target, rel: "derives" });
    const dependency: Specs.Edge = { src: consumer.target, dst: provider.target, rel: "depends_on" };
    const use: Specs.Snapshot["dependencyUses"][number] = { consumer: consumer.target, provider: provider.target,
      boundaryConsumer: consumer.target, boundaryProvider: provider.target, symbols: [provider.api] };
    graph.nodes.set = [graphNode(GOVERNANCE_FLOW_FSD, scope.file, "fsd", null, "root"),
      ...responsibilities.map(({ target }) => graphNode(target, scope.file, "fsd", GOVERNANCE_FLOW_FSD, "responsibility")),
      graphNode(GOVERNANCE_FLOW_TEST, scope.file, "fsd", GOVERNANCE_FLOW_FSD, "test")];
    graph.add = [{ src: GOVERNANCE_FLOW_PRD, dst: GOVERNANCE_FLOW_FSD, rel: "derives" }, ...responsibilities.map(derives), dependency];
    graph.interfaceExports.set = [{ boundary: provider.target, symbol: provider.api, definition: provider.target, implementation: provider.target }];
    graph.dependencyUses.set = [use];
    await governanceFlowApply({ fixture, layer: "fsd", scope, changes: { graph, decisions: [
      governanceFlowAdd(GOVERNANCE_FLOW_FSD, scope.file, governanceE2FsdChunk(GOVERNANCE_FLOW_FSD, "同父门禁模块", "管理经确认的职责。"), null),
      ...responsibilities.map((entry, index) => governanceFlowAdd(entry.target, scope.file, design(entry, "保留独立的处置依据。"),
        responsibilities[index - 1]?.target ?? GOVERNANCE_FLOW_FSD)),
      governanceFlowAdd(GOVERNANCE_FLOW_TEST, scope.file, governanceE2FsdChunk(GOVERNANCE_FLOW_TEST, "TEST 同父职责",
        "输入当前独立确认，受理提供方后验证使用方就绪，并核对剩余职责继续阻断。"), provider.target),
    ] } });
    const initial = await governanceFlowSnapshot(fixture);
    expect(initial.semantic.edges).toContainEqual(dependency);
    expect(initial.semantic.dependencyUses).toContainEqual(use);
    const identity = { project, version, layer: "prd" } as const;
    const text = (snapshot: Specs.MutationSnapshot, id: string) => snapshot.semantic.chunks.find((entry) => entry.id === id)!.content;
    const confirmUpper = async (edits: [Responsibility, string][]) => {
      const before = await governanceFlowSnapshot(fixture);
      expect(governanceE2Data(await reopenLayer({ project, layer: "prd" }), "reopen the upper requirements").phase).toBe("prd-creating");
      await governanceFlowEdit({ fixture, layer: "prd", scope: prdScope,
        modifications: Object.fromEntries(edits.map(([entry, criterion]) => [entry.source, formula(entry, criterion)])) });
      const draft = await governanceFlowSnapshot(fixture);
      expect(governanceE2Data(await readPendingLayerImpacts({ project, version }), "read the unconfirmed draft impacts")).toEqual([]);
      const confirmation = governanceE2Data(await confirmLayer({ project, layer: "prd" }), "confirm actual new upper requirements");
      expect(confirmation.phase).toBe("prd-confirm");
      const batchId = draft.history!.batches.at(-1)!.id;
      expect(confirmation.confirmedBatchIds).toContain(batchId);
      const records = governanceE2Data(await readLayerConfirmations({ ...identity, projection: "identities" }), "read exact PRD confirmation identity");
      const latest = records.at(-1)!;
      expect(latest.batchIds).toEqual([batchId]);
      expect(latest.changedChunks).toEqual(edits.map(([{ source }]) => source).sort());
      return { id: latest.id, batchId, before, draft };
    };
    type Confirmation = Awaited<ReturnType<typeof confirmUpper>>;
    const apply = (discussion: Discussion, decisions: Specs.Decision[]) => applyLayerDecision({ project, layer: "fsd",
      request: GOVERNANCE_FLOW_REQUEST, contextToken: discussion.contextToken, changes: { decisions, graph: emptyGraph() } });
    const inspect = async (confirmation: Confirmation, ready: Responsibility[], blocked: Responsibility[] = []) => {
      const before = treeSnapshot(project.cwd);
      const discussion = governanceE2Data(await reviewLayer({ project, layer: "fsd", request: GOVERNANCE_FLOW_REQUEST, scope }),
        "discuss only the current confirmed FSD obligations");
      expect(discussion.input.requiredDecisions).toEqual(order(ready).map(({ target }) => target));
      const targets = order([...ready, ...blocked]).map((entry) => ({ id: entry.target, file: scope.file,
        state: blocked.includes(entry) ? "blocked" : "ready", blocked_by: blocked.includes(entry) ? [provider.target] : [],
        sources: [{ source_id: entry.source, confirmation_id: confirmation.id, batch_id: confirmation.batchId }] }));
      expect(discussion.input.targetStates?.map(({ sources, ...target }) => ({ ...target,
        sources: sources.map(({ source_id, confirmation_id, batch_id }) => ({ source_id, confirmation_id, batch_id })) })) ?? []).toEqual(targets);
      for (const entry of ready) {
        expect(discussion.input.upstreamChanges.filter(({ source }) => source === entry.source)).toEqual([expect.objectContaining({
          source: entry.source, confirmationId: confirmation.id, batchId: confirmation.batchId, targetChunks: [entry.target],
          before: expect.objectContaining({ content: text(confirmation.before, entry.source) }),
          after: expect.objectContaining({ content: text(confirmation.draft, entry.source) }),
          relations: expect.arrayContaining([derives(entry)]),
        })]);
      }
      const issues = governanceE2Data(await readPendingLayerImpacts({ project, version }), "read the remaining real impact warnings");
      expect(issues.map(({ chunk, file, severity }) => [chunk, file, severity])).toEqual(targets.map(({ id, file }) => [id, file, "warning"]));
      expect(treeSnapshot(project.cwd)).toEqual(before);
      return discussion;
    };
    const decision = (snapshot: Specs.MutationSnapshot, entry: Responsibility, note: string): Specs.Decision => ({
      id: entry.target, action: "modify", before: governanceFlowDecisionSource(snapshot, entry.target),
      content: design(entry, note), reason: note,
    });
    const accepted = async (confirmation: Confirmation, expected: Responsibility[]) => {
      const working = governanceE2Data(await readLayerWorkingState({ project, version }), "read the actual per-target acceptance record");
      const file = working?.state.acceptedFiles.find(({ file }) => file === scope.file);
      const pairs = file?.confirmationSources?.filter(({ confirmationId }) => confirmationId === confirmation.id)
        .sort((left, right) => (left.target ?? "").localeCompare(right.target ?? ""));
      expect(pairs).toEqual(order(expected).map(({ source, target }) => ({ confirmationId: confirmation.id, source, target })));
    };
    const reviewFsd = async () => {
      const submission = governanceE2Submission(await governanceE2ReviewContext(fixture));
      for (const item of submission.items) {
        const entry = responsibilities.find(({ target }) => target === item.targetChunk);
        if (entry === undefined) throw new Error("Unexpected review target " + item.targetChunk);
        for (const scenario of item.scenarios) scenario.api = entry.api;
      }
      return submission;
    };
    const gate = async (remaining: Responsibility[]) => {
      const before = treeSnapshot(project.cwd);
      const review = await reviewFsd();
      const report = governanceE2Data(await governanceFlowGate(fixture, { review }), "evaluate after the current per-target acceptances");
      const pending = report.issues.filter(({ code }) => code === "IMPACT_PENDING");
      expect(pending.map(({ chunk, file, severity }) => [chunk, file, severity]))
        .toEqual(order(remaining).map(({ target }) => [target, scope.file, "block"]));
      expect(report.passed, JSON.stringify(report.issues)).toBe(remaining.length === 0);
      expect(governanceE2Data(await readVersionSnapshot({ project, version }), "read open FSD phase").phase).toBe("fsd-creating");
      if (remaining.length > 0) {
        const error = governanceE2Failure(await confirmLayer({ project, layer: "fsd", review }), "SPEC_INVALID");
        expect(error.details?.issues.filter(({ code }) => code === "IMPACT_PENDING")).toEqual(pending);
        expect(error.details?.effect).toBe("none");
      }
      expect(treeSnapshot(project.cwd)).toEqual(before);
      return review;
    };
    const empty = async (discussion: Discussion) => {
      const before = await governanceFlowSnapshot(fixture);
      const metadata = ["project-docs/.meta/spec-lifecycle/" + version + ".json", "project-docs/.meta/versions/" + version + ".yaml"];
      const designFiles = () => Object.fromEntries(Object.entries(treeSnapshot(project.cwd)).filter(([file]) => !metadata.includes(file)));
      const unchanged = designFiles();
      expect(governanceE2Data(await apply(discussion, []), "accept the sole analysed target with an empty difference"))
        .toMatchObject({ changed: [], retained: [] });
      const after = await governanceFlowSnapshot(fixture);
      expect(after.history).toEqual(before.history);
      expect(after.semantic).toEqual(before.semantic);
      expect(designFiles()).toEqual(unchanged);
    };

    const first = await confirmUpper([[consumer, "核对首轮消费"], [provider, "发布首轮契约"], [independent, "独立核对首轮结果"]]);
    const firstDiscussion = await inspect(first, [provider, independent], [consumer]);
    await accepted(first, []);
    const before = await governanceFlowSnapshot(fixture);
    const waitingTree = treeSnapshot(project.cwd);
    governanceE2Failure(await confirmLayer({ project, layer: "fsd" }), "PHASE_NOT_OPEN");
    expect(treeSnapshot(project.cwd)).toEqual(waitingTree);
    const providerChange = decision(before, provider, "保存首轮提供方结论。");
    const consumerChange = decision(before, consumer, "消费已受理的提供方契约。");
    for (const decisions of [[consumerChange], [providerChange, consumerChange]]) {
      const refusal = governanceE2Failure(await apply(firstDiscussion, decisions), "IMPACT_UNRESOLVED");
      expect(refusal.error).toContain(consumer.target);
      expect(refusal.error).toContain(provider.target);
      expect(refusal.details?.effect).toBe("none");
      expect(treeSnapshot(project.cwd)).toEqual(waitingTree);
    }
    expect(governanceE2Data(await apply(firstDiscussion, [providerChange]), "accept only the provider’s actual edit").changed).toEqual([provider.target]);
    const afterProvider = await governanceFlowSnapshot(fixture);
    expect(text(afterProvider, provider.target)).toContain("保存首轮提供方结论。");
    expect(text(afterProvider, consumer.target)).toBe(text(initial, consumer.target));
    expect(text(afterProvider, independent.target)).toBe(text(initial, independent.target));
    expect(afterProvider.semantic.edges).toEqual(initial.semantic.edges);
    expect(afterProvider.semantic.dependencyUses).toEqual(initial.semantic.dependencyUses);
    await accepted(first, [provider]);
    await gate([consumer, independent]);
    const afterProviderDiscussion = await inspect(first, [consumer, independent]);
    expect(governanceE2Data(await apply(afterProviderDiscussion, [decision(afterProvider, consumer, "消费已受理的提供方契约。")]),
      "accept only the now-ready consumer").changed).toEqual([consumer.target]);
    await accepted(first, [provider, consumer]);
    await gate([independent]);
    await empty(await inspect(first, [independent]));
    await accepted(first, responsibilities);
    await gate([]);

    const second = await confirmUpper([[consumer, "核对第二轮消费"], [provider, "发布第二轮契约"]]);
    expect(second.id).not.toBe(first.id);
    expect(second.batchId).not.toBe(first.batchId);
    const beforeRead = treeSnapshot(project.cwd);
    const history = governanceE2Data(await readLayerConfirmations({ ...identity, sources: [first, second].map(({ id }) =>
      ({ confirmationId: id, sourceIds: [provider.source] })) }), "read both confirmations for the same provider source");
    expect(history.map(({ id, batchIds, before, after }) => ({ id, batchIds,
      before: before.chunks.map(({ id, content }) => [id, content]), after: after.chunks.map(({ id, content }) => [id, content]),
    }))).toEqual([first, second].map(({ id, batchId, before, draft }) => ({ id, batchIds: [batchId],
      before: [[provider.source, text(before, provider.source)]], after: [[provider.source, text(draft, provider.source)]],
    })));
    expect(history[1]?.before.chunks).toEqual(history[0]?.after.chunks);
    expect(treeSnapshot(project.cwd)).toEqual(beforeRead);
    await empty(await inspect(second, [provider], [consumer]));
    await accepted(first, responsibilities);
    await accepted(second, [provider]);
    await gate([consumer]);
    await empty(await inspect(second, [consumer]));
    await accepted(second, [consumer, provider]);
    const review = await gate([]);
    expect(governanceE2Data(await confirmLayer({ project, layer: "fsd", review }), "confirm only after all responsibilities are settled").phase)
      .toBe("fsd-confirm");
  });

  it("C21-02 reads the genuine pre-apply source without inventing change history", { timeout: 30_000 }, async () => {
    const fixture = await governanceFlowOpen();
    const before = treeSnapshot(fixture.project.cwd);
    const ledgerPath = path.join(fixture.project.metaRoot, "spec-lifecycle", `${fixture.version}.json`);
    const current = await governanceFlowSnapshot(fixture);
    expect(current.history).toBeNull();
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8")) as LayerWorkingState;
    expect(ledger).toMatchObject({
      schema: "ait-layer-current/1", version: fixture.version,
      originalRequest: null, epochs: { prd: 0, fsd: 0, tdd: 0 },
      semanticRevision: current.semantic.revision,
      historyLength: 0, historyHead: null, pending: [], acceptedFiles: [],
    });
    expect(ledger.base).toEqual({
      path: `project-docs/.meta/versions/${fixture.version}.yaml`,
      sha256: current.semantic.revision, revision: current.revision,
    });
    expect(fs.existsSync(governanceE2TargetPath(fixture, ledger.base.path))).toBe(true);
    expect(fs.existsSync(path.join(fixture.project.metaRoot, "spec-lifecycle", `${fixture.version}.base.json`))).toBe(false);
    expect(governanceE2Data(await readLayerSource({
      project: fixture.project, version: fixture.version, source: ledger.base,
    }), "read genuine fixed opening source")).toEqual(current.semantic);
    expect(governanceE2Data(await readPendingLayerImpacts({
      project: fixture.project, version: fixture.version,
    }), "read genuine first-apply impact obligations")).toEqual([]);
    const report = governanceE2Data(await governanceFlowGate(fixture, { stage: "prd", required: [] }), "read genuine first-apply governance");
    expect(report.passed).toBe(false);
    expect(report.issues).toContainEqual(expect.objectContaining({
      code: "PRD_NOT_UNIQUE", severity: "block",
    }));
    expect(report.issues.filter((issue) => issue.code === "IMPACT_PENDING")).toEqual([]);
    expect(report.issues.filter((issue) => issue.code === "SOURCE_MISSING")).toEqual([]);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(before);

    const draft = emptyGraph();
    draft.nodes.set = [graphNode(GOVERNANCE_FLOW_PRD, GOVERNANCE_FLOW_PRD_FILE, "prd", null, "root")];
    await governanceFlowApply({ fixture, layer: "prd", scope: { kind: "prd", file: GOVERNANCE_FLOW_PRD_FILE },
      changes: { graph: draft, decisions: [governanceFlowAdd(GOVERNANCE_FLOW_PRD, GOVERNANCE_FLOW_PRD_FILE,
        chunk(GOVERNANCE_FLOW_PRD, "逐层核对真实当前设计及其来源。"), null)] } });
    const applied = governanceE2Data(await readLayerWorkingState({ project: fixture.project, version: fixture.version }),
      "read the original request saved by the first actual apply");
    expect(applied?.state).toMatchObject({ base: ledger.base, historyLength: 1,
      originalRequest: { text: GOVERNANCE_FLOW_REQUEST, fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });
  });

  it.each([
    ["missing", "SOURCE_MISSING"], ["corrupt", "SOURCE_INVALID"], ["foreign version", "SOURCE_INVALID"],
  ] as const)("C21-02 propagates a %s real lifecycle ledger with zero repair writes", { timeout: 90_000 }, async (fault, code) => {
    const fixture = await governanceFlowReady();
    const { project, version } = fixture;
    const snapshot = await governanceFlowSnapshot(fixture);
    expect(snapshot.history?.batches.length).toBeGreaterThan(0);
    const ledgerFile = `project-docs/.meta/spec-lifecycle/${version}.json`;
    const ledgerPath = governanceE2TargetPath(fixture, ledgerFile);
    const original = fs.readFileSync(ledgerPath);
    const ledger = JSON.parse(original.toString("utf8"));
    expect(ledger.originalRequest.text).toBe(GOVERNANCE_FLOW_REQUEST);
    const request: Parameters<typeof evaluateLayerGovernance>[0] = { project, version, stage: "prd", required: [], pendingAllowed: true };
    const expectedError = {
      missing: "The parentless version's original lifecycle source is missing",
      corrupt: `${ledgerFile} is not valid UTF-8`,
      "foreign version": "The parentless opening has no valid original semantic binding",
    }[fault];
    if (fault === "missing") fs.unlinkSync(ledgerPath);
    else if (fault === "corrupt") fs.writeFileSync(ledgerPath, Buffer.concat([original, Buffer.from([0xff])]));
    else fs.writeFileSync(ledgerPath, `${JSON.stringify({ ...ledger, version: "v9.9" })}\n`);
    const before = treeSnapshot(project.cwd);
    const failure = governanceE2Failure(await evaluateLayerGovernance(request), code);
    expect(failure.error).toBe(expectedError);
    expect(failure.details).toMatchObject({ effect: "none", issues: [expect.objectContaining({
      code, file: ledgerFile, severity: "block",
      ...(fault === "foreign version" ? { field: "base" } : {}),
    })] });
    expect(treeSnapshot(project.cwd)).toEqual(before);
    // Restore the fixture explicitly only after proving the gate made zero repairs.
    fs.writeFileSync(ledgerPath, original);
    expect(await governanceFlowSnapshot(fixture)).toEqual(snapshot);
  });
});
}

// Migration reopen cases
{
const VERSION = "v1.0", LEGACY = "v0.4";

const REQUEST = "迁移完整旧设计，保留已核对的制品，退役空模块，并验证TDD返工后的真实结果连续性。";

const PRD = "[PRD]-reopen", REQUIREMENT = PRD + ":workflow", PRD_FILE = "prd/" + PRD + ".md";

const FSD = "[FSD]-reopen", RESPONSIBILITY = FSD + ":engine", MODULE_TEST = FSD + ":TEST", FSD_FILE = "fsd/" + FSD + ".md";

const OWNED = { root: "[TDD]-reopen_owned", file: "tdd/[TDD]-reopen_owned.md", target: "src/owned.cjs", run: "unit_reopen_owned" };

const UNOWNED = { root: "[TDD]-reopen_unowned", file: "tdd/[TDD]-reopen_unowned.md", target: "src/unowned.cjs", run: "unit_reopen_unowned" };

const TEST = { root: "[TDD]-reopen_test", file: "tdd/[TDD]-reopen_test.md", target: "tests/reopen.cjs", run: "quality_reopen_test" };

const SIBLING = { root: "[TDD]-reopen_sibling_test", file: "tdd/[TDD]-reopen_sibling_test.md", target: "tests/reopen_sibling.cjs",
  run: "quality_reopen_sibling", moduleRun: "module_reopen_sibling" };

const SIBLING_PRIVATE = "旁支测试私有正文：独立运行完整模块判据，不是原TEST的被测来源。";

const RETIRED = { root: "[TDD]-retired", file: "tdd/[TDD]-retired.md", target: "src/retired.cjs" };

const roots: string[] = [];

const ref = { kind: "version" as const, id: VERSION };

function data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error + " " + JSON.stringify(result.details?.issues ?? []));
  return result.data;
}

function sha(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }

function temporary(): string { const root = fs.mkdtempSync(path.join(os.tmpdir(), "ait-migration-reopen-")); roots.push(root); return root; }

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error !== undefined || result.status !== 0) throw new Error("fixture git: " + String(result.error ?? result.stderr));
}

function initRepository(cwd: string): void {
  git(cwd, ["init", "--template="]); git(cwd, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(cwd, ["config", "user.name", "ait-reopen-test"]); git(cwd, ["config", "user.email", "ait-reopen@localhost"]);
}

function commit(cwd: string, message: string): void { git(cwd, ["add", "-A"]); git(cwd, ["commit", "-m", message]); }

async function isolated<T>(work: () => Promise<T>): Promise<T> {
  const home = temporary(), mutableOs = createRequire(import.meta.url)("node:os") as typeof os;
  const previousHome = mutableOs.homedir;
  const updates = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
    GIT_AUTHOR_NAME: "ait-reopen-test", GIT_AUTHOR_EMAIL: "ait-reopen@localhost",
    GIT_COMMITTER_NAME: "ait-reopen-test", GIT_COMMITTER_EMAIL: "ait-reopen@localhost" };
  const clear = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR", "GIT_NAMESPACE", "AIT_CORPUS_DIRS"];
  const previous = new Map([...Object.keys(updates), ...clear].map(key => [key, process.env[key]]));
  mutableOs.homedir = () => home; syncBuiltinESMExports();
  Object.assign(process.env, updates); for (const key of clear) delete process.env[key];
  try { return await work(); }
  finally {
    mutableOs.homedir = previousHome; syncBuiltinESMExports();
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

function bytesUnder(root: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const walk = (directory: string): void => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute); else files.set(path.relative(root, absolute), fs.readFileSync(absolute));
    }
  };
  walk(root); return files;
}

function originalArtifactFiles(project: Protocol.ProjectContext): Map<string, Buffer> {
  const directory = path.join(project.metaRoot, "generation", VERSION);
  const files = new Map<string, Buffer>(["originals.json", "migration-sources.json"]
    .map(file => [file, fs.readFileSync(path.join(directory, file))]));
  for (const [file, bytes] of bytesUnder(path.join(directory, "originals"))) files.set(path.join("originals", file), bytes);
  return files;
}

function add(id: string, file: string, content: string, after: string | null): Specs.Decision {
  return { id, action: "add", content, placement: { file, after }, reason: "完整讨论后建立真实目标与判据。" };
}

const implementation = (revision = 1): string => `"use strict";\nexports.value = 1;\nexports.revision = ${revision};\nexports.generateValue = async input => {
  if (typeof input !== 'string') throw Object.assign(new Error('string required'), {code:'USAGE_ERROR'});
  if (input === 'state-boundary') throw Object.assign(new Error('closed'), {code:'PHASE_NOT_OPEN'});
  if (input === 'failure-recovery') throw Object.assign(new Error('read failed'), {code:'READ_FAILED'});
  return input === 'input' ? 'ok' : input;
};\n`;

const testProgram = String.raw`'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs');
const run = process.argv[2];
async function check(file) {
  const value = require('./../' + file);
  assert.equal(value.value, 1);
  assert.equal(await value.generateValue('input'), 'ok');
  assert.equal(await value.generateValue('ordinary'), 'ordinary');
  await assert.rejects(value.generateValue(42), {code:'USAGE_ERROR'});
  await assert.rejects(value.generateValue('state-boundary'), {code:'PHASE_NOT_OPEN'});
  await assert.rejects(value.generateValue('failure-recovery'), {code:'READ_FAILED'});
}
(async () => {
  fs.appendFileSync('.git/reopen-events.jsonl', JSON.stringify({run, pid:process.pid}) + '\n');
  if (fs.existsSync('.git/reopen-fail') && fs.readFileSync('.git/reopen-fail', 'utf8') === run)
    assert.fail('deliberate real TEST failure ' + run);
  if (run === 'quality_reopen_test') {
    const source = fs.readFileSync(__filename, 'utf8');
    for (const id of ['quality_reopen_test','unit_reopen_owned','unit_reopen_unowned','module_reopen']) assert.ok(source.includes(id));
    assert.equal(typeof check, 'function');
  } else if (run === 'unit_reopen_owned') await check('src/owned.cjs');
  else if (run === 'unit_reopen_unowned') await check('src/unowned.cjs');
  else {
    assert.equal(run, 'module_reopen'); await check('src/owned.cjs'); await check('src/unowned.cjs');
    assert.equal(fs.existsSync('src/retired.cjs'), false);
  }
  console.log('migration_tdd_reopen_continuity completed ' + run);
})().catch(error => {console.error(error); process.exitCode = 1;});
`;

const siblingTestProgram = String.raw`'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs');
const run = process.argv[2];
async function check(file) {
  const value = require('./../' + file);
  assert.equal(value.value, 1);
  assert.equal(await value.generateValue('input'), 'ok');
  assert.equal(await value.generateValue('ordinary'), 'ordinary');
  await assert.rejects(value.generateValue(42), {code:'USAGE_ERROR'});
  await assert.rejects(value.generateValue('state-boundary'), {code:'PHASE_NOT_OPEN'});
  await assert.rejects(value.generateValue('failure-recovery'), {code:'READ_FAILED'});
}
(async () => {
  fs.appendFileSync('.git/reopen-events.jsonl', JSON.stringify({run, pid:process.pid}) + '\n');
  if (run === 'quality_reopen_sibling') {
    const source = fs.readFileSync(__filename, 'utf8');
    assert.ok(source.includes('quality_reopen_sibling'));
    assert.ok(source.includes('module_reopen_sibling'));
    assert.equal(typeof check, 'function');
  } else {
    assert.equal(run, 'module_reopen_sibling');
    await check('src/owned.cjs'); await check('src/unowned.cjs');
    assert.equal(fs.existsSync('src/retired.cjs'), false);
  }
  console.log('migration_tdd_reopen_continuity completed ' + run);
})().catch(error => {console.error(error); process.exitCode = 1;});
`;

function prdChanges(): Specs.ChangeSet {
  const graph = emptyGraph(); graph.nodes.set.push(graphNode(PRD, PRD_FILE, "prd", null, "root"), graphNode(REQUIREMENT, PRD_FILE, "prd", PRD, "responsibility"));
  return { graph, decisions: [add(PRD, PRD_FILE, `<!-- @id:${PRD} -->\n## 重开连续性产品\n完整维护迁移与真实交付。\n`, null),
    add(REQUIREMENT, PRD_FILE, `<!-- @id:${REQUIREMENT} -->\n## 迁移结果连续性\n**用户故事:** 作为维护者，我希望未变成果持续有效，以便安全返工。\n#### 验收标准\n1. WHEN 迁移TDD返工 THEN 系统 SHALL 核验真实来源、制品及TEST。\n`, PRD)] };
}

function fsdChunk(id: string, api: string): string {
  const responsibility = id.endsWith(":TEST")
    ? "1. WHEN 模块验收执行 THEN 系统 SHALL 独立验证两个实现的正常返回和真实失败，并断言退役文件实际不存在。"
    : "负责真实文件生成及失败边界。";
  return `<!-- @id:${id} -->\n## ${id.endsWith(":TEST") ? "TEST 模块验收" : "迁移模块职责"}\n${responsibility}\n### 对外接口\nexport function ${api}(input: string): Promise<string>;\n`;
}

function fsdChanges(): Specs.ChangeSet {
  const graph = emptyGraph(); graph.nodes.set.push(graphNode(FSD, FSD_FILE, "fsd", null, "root"),
    graphNode(RESPONSIBILITY, FSD_FILE, "fsd", FSD, "responsibility"), graphNode(MODULE_TEST, FSD_FILE, "fsd", FSD, "test"));
  graph.add.push({ src: PRD, dst: FSD, rel: "derives" }, { src: REQUIREMENT, dst: RESPONSIBILITY, rel: "derives" });
  return { graph, decisions: [add(FSD, FSD_FILE, fsdChunk(FSD, "generationRoot"), null),
    add(RESPONSIBILITY, FSD_FILE, fsdChunk(RESPONSIBILITY, "generateValue"), FSD), add(MODULE_TEST, FSD_FILE, fsdChunk(MODULE_TEST, "verifyGeneration"), RESPONSIBILITY)] };
}

type Artifact = typeof OWNED;

function tddChanges(artifact: Artifact, existingUnits: string[]): Specs.ChangeSet {
  const graph = emptyGraph(), test = artifact.root + ":TEST";
  graph.nodes.set.push(graphNode(artifact.root, artifact.file, "tdd", null, "root"), graphNode(test, artifact.file, "tdd", artifact.root, "test"));
  graph.add.push({ src: artifact.root === TEST.root ? MODULE_TEST : RESPONSIBILITY, dst: artifact.root, rel: "details" });
  graph.artifactBindings.set.push({ tdd: artifact.file, owner: artifact.root, target: artifact.target });
  const units = artifact.root === TEST.root ? existingUnits : [...existingUnits, test];
  graph.testCoverage.set.push({ test, kind: "unit", subjects: [artifact.root], testTdds: [TEST.file], childTests: [], unitTargets: [],
    requiredRuns: [{ id: artifact.run, testTdd: TEST.file, scenario: null }] },
  { test: MODULE_TEST, kind: "module", subjects: [RESPONSIBILITY], testTdds: [TEST.file], childTests: [], unitTargets: units,
    requiredRuns: [{ id: "module_reopen", testTdd: TEST.file, scenario: TEST.root + ":TEST" }] });
  const content = (id: string) => {
    const assertions = id.endsWith(":TEST")
      ? artifact.root === TEST.root
        ? "1. WHEN 质量、文件和模块判据分别执行 THEN 系统 SHALL 验证必需run身份及独立断言，真实失败返回非零码并保留日志。"
        : "1. WHEN generateValue接受合法字符串 THEN 系统 SHALL 验证正常返回且value=1。\n2. WHEN 输入非法或触发失败边界 THEN 系统 SHALL 断言USAGE_ERROR、PHASE_NOT_OPEN和READ_FAILED。"
      : artifact.root === TEST.root ? "独立执行质量、文件和模块判据，保留实际退出结果。"
        : "实现generateValue的正常返回、USAGE_ERROR、PHASE_NOT_OPEN和READ_FAILED，保持value=1。";
    return `<!-- @id:${id} -->\n## ${id.endsWith(":TEST") ? "TEST 文件验证" : "完整文件设计"}\n\`\`\`yaml\ntarget_file: ${artifact.target}\n\`\`\`\n${assertions}\n`;
  };
  return { graph, decisions: [add(artifact.root, artifact.file, content(artifact.root), null), add(test, artifact.file, content(test), artifact.root)] };
}

function siblingTddChanges(current: Specs.Snapshot): Specs.ChangeSet {
  const graph = emptyGraph(), test = SIBLING.root + ":TEST";
  const coverage = current.testCoverage.find(item => item.test === MODULE_TEST);
  if (coverage === undefined) throw new Error("Missing real module coverage before sibling TEST birth");
  graph.nodes.set.push(graphNode(SIBLING.root, SIBLING.file, "tdd", null, "root"), graphNode(test, SIBLING.file, "tdd", SIBLING.root, "test"));
  graph.add.push({ src: MODULE_TEST, dst: SIBLING.root, rel: "details" });
  graph.artifactBindings.set.push({ tdd: SIBLING.file, owner: SIBLING.root, target: SIBLING.target });
  graph.testCoverage.set.push({ test, kind: "unit", subjects: [SIBLING.root], testTdds: [SIBLING.file], childTests: [], unitTargets: [],
    requiredRuns: [{ id: SIBLING.run, testTdd: SIBLING.file, scenario: null }] },
    { ...structuredClone(coverage), testTdds: [...coverage.testTdds, SIBLING.file], requiredRuns: [...coverage.requiredRuns,
      { id: SIBLING.moduleRun, testTdd: SIBLING.file, scenario: test }] });
  const content = (id: string) => `<!-- @id:${id} -->\n## ${id.endsWith(":TEST") ? "TEST 旁支文件验证" : "完整旁支测试文件设计"}\n` +
    `\`\`\`yaml\ntarget_file: ${SIBLING.target}\n\`\`\`\n${SIBLING_PRIVATE}\n` +
    "1. WHEN 旁支质量run执行 THEN 系统 SHALL 核对独立运行身份和实际文件中的模块判据。\n" +
    "2. WHEN 旁支模块run执行 THEN 系统 SHALL 独立验证两个实现的正常返回、USAGE_ERROR、PHASE_NOT_OPEN、READ_FAILED及真实退役结果。\n";
  return { graph, decisions: [add(SIBLING.root, SIBLING.file, content(SIBLING.root), null),
    add(test, SIBLING.file, content(test), SIBLING.root)] };
}

function reviewSubmission(context: ReturnType<typeof buildInterfaceReviewContext> extends Protocol.Result<infer T> ? T : never): InterfaceReviewSubmission {
  return { protocol: "interface-review/1", mutationId: "review-" + randomUUID(), requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "migration-reopen-fixture-review" }, items: context.targets.map(target => {
      const source = context.sources.find(item => item.chunk_id === target.target_chunk);
      if (source === undefined) throw new Error("Missing actual interface review source");
      const line = source.content.split("\n").findIndex(item => item.includes("export function"));
      const api = /export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];
      if (line < 0 || api === undefined) throw new Error("Missing actual API declaration");
      const anchor = { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
      return { targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
        checks: target.criteria.map(criterion => ({ criterion, verdict: "supported" as const, rationale: "完整接口和真实调用判据覆盖本项。", anchors: [anchor] })),
        scenarios: target.required_scenario_kinds.map((kind, index) => ({ id: kind + "_" + index, kind, api,
          inputJson: JSON.stringify(kind === "invalid_input" ? 42 : "input"),
          expectedResultJson: JSON.stringify(kind === "success" || kind === "compatibility" ? "ok" :
            { settled: "rejected", error: { code: kind === "failure_recovery" ? "READ_FAILED" : kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR" } }),
          continuation: "成功后继续当前版本；失败按稳定错误码停止并读状态。", basis: [anchor] })) };
    }) };
}

async function snapshot(project: Protocol.ProjectContext, version = VERSION): Promise<Specs.MutationSnapshot> {
  return data(await readMutationSnapshot({ project, version: { kind: "version", id: version } }), "current snapshot");
}

async function layerProposal(project: Protocol.ProjectContext, layer: Protocol.Layer, file: string, changes: Specs.ChangeSet,
  includeArtifactPaths?: string[], includeChunks?: string[]) {
  const scope: Parameters<typeof reviewLayer>[0]["scope"] = layer === "prd" ? { kind: "prd", file } :
    { kind: layer, file, parent: layer === "fsd" ? PRD : file === TEST.file || file === SIBLING.file ? MODULE_TEST : RESPONSIBILITY };
  const migrationChunks = changes.migration?.chunks.map(item => item.source_id);
  const selectedChunks = includeChunks === undefined && migrationChunks === undefined ? undefined :
    [...new Set([...(migrationChunks ?? []), ...(includeChunks ?? [])])].sort();
  const selection = { ...(selectedChunks === undefined ? {} : { includeChunks: selectedChunks }), ...(includeArtifactPaths === undefined ? {} : { includeArtifactPaths }) };
  const discussion = data(await reviewLayer({ project, layer, request: REQUEST, scope, ...selection }), layer + " discussion");
  for (const disposition of changes.migration?.chunks ?? []) {
    const migration = discussion.input.migration;
    const original = migration?.sourceChunks.find(chunk => chunk.id === disposition.source_id);
    const document = migration?.sourceDocuments.find(item => item.file === original?.file);
    if (original === undefined || document === undefined) throw new Error("Missing immutable source " + disposition.source_id);
    expect(document.chunks.find(range => range.id === original.id)?.sha256).toBe(disposition.before_hash);
    const supplied = discussion.input.items.find(item => item.view === "before" && item.continuation === undefined && (
      (item.projection === "full" && item.source.chunk === original.id && item.source.sha256 === disposition.before_hash) ||
      (item.projection === "document" && item.source.file === document.file && item.source.sha256 === document.sha256 &&
        item.coveredChunks.some(covered => covered.chunk === original.id && covered.sha256 === disposition.before_hash))
    ));
    if (supplied === undefined) throw new Error("Missing complete discussion source " + original.id);
    expect(supplied.source.version).toEqual(original.source.version);
    expect(supplied.content).toBe(supplied.projection === "document" ? document.content : original.content);
  }
  return { project, layer, request: REQUEST, changes, contextToken: discussion.contextToken, ...selection };
}

async function apply(project: Protocol.ProjectContext, layer: Protocol.Layer, file: string, changes: Specs.ChangeSet,
  includeArtifactPaths?: string[], includeChunks?: string[]) {
  const input = await layerProposal(project, layer, file, changes, includeArtifactPaths, includeChunks);
  data(await applyLayerDecision(input), layer + " decision");
  return input;
}

function noSpecEdits(): Specs.ChangeSet {
  return { graph: emptyGraph(), decisions: [] };
}

function sourceDisposition(current: Specs.Snapshot, layer: Protocol.Layer, changes: Specs.ChangeSet): Specs.ChangeSet {
  const migration = current.migration;
  if (migration === undefined) throw new Error("Expected an explicit migration with immutable source documents");
  const chunks: NonNullable<Specs.ChangeSet["migration"]>["chunks"] = [];
  for (const source of migration.sourceChunks.filter(chunk => chunk.layer === layer)) {
    const document = migration.sourceDocuments.find(item => item.file === source.file);
    const range = document?.chunks.find(item => item.id === source.id);
    if (range?.sha256 !== source.source.sha256) throw new Error("Missing original source range " + source.id);
    const retired = layer === "tdd" && source.id === RETIRED.root;
    const target = layer === "prd" ? (source.containingChunk === null ? PRD : REQUIREMENT) :
      layer === "fsd" ? (source.containingChunk === null ? FSD : RESPONSIBILITY) : OWNED.root;
    chunks.push({ source_id: source.id, before_hash: range.sha256,
      action: retired ? "retire" : "replace", target_ids: retired ? [] : [target],
      reason: retired ? "完整核对旧设计后退役，保留原来源。" : "完整核对旧设计后由本层现行正文承接。" });
  }
  return { ...changes, migration: { protocol: "spec-migration/1", chunks, artifacts: [], auxiliary_files: [] } };
}

interface Fixture { root: ProjectRoot; project: Protocol.ProjectContext; originals: Map<string, Buffer>; legacyBytes: Map<string, Buffer> }

type MigrationFixtureGroup = "module" | "quality";
let moduleRepositoryStart: FixtureTree | undefined;
let moduleLegacyDesign: FixtureTree | undefined;

function fixtureRepositories(group: MigrationFixtureGroup): { root: ProjectRoot; project: Protocol.ProjectContext } {
  const { root } = fixtureEnv(temporary());
  const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
  if (group === "module" && moduleRepositoryStart !== undefined) {
    restoreFixtureTree(root.cwd, moduleRepositoryStart);
    return { root, project };
  }
  const base = root.cwd, docs = root.root;
  for (const directory of [root.docs, path.join(root.docs, "prd"), path.join(root.docs, "fsd"), path.join(root.docs, "tdd"),
    path.join(root.meta, "versions"), path.join(base, "src"), path.join(base, "tests")]) fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(base, ".gitignore"), "project-docs/\n");
  fs.writeFileSync(path.join(docs, ".gitignore"), ".meta/snapshots/\n.ait/\nconfig.local.yaml\n.meta/acceptance/**/plan.local.json\n");
  initRepository(base); commit(base, "initial host"); initRepository(docs); commit(docs, "initial documentation");
  writeRepositories(base, { hostUrl: ".", docsUrl: "project-docs", hostBranch: "main", docsBranch: "main" }); commit(docs, "repository identities");
  if (group === "module") moduleRepositoryStart = readFixtureTree(base);
  return { root, project };
}

async function prepareLegacyDesign(root: ProjectRoot): Promise<void> {
  const vm = new VersionManager(root), model = new NewModelManager(root); vm.versionCreate(LEGACY);
  const create = async (layer: Protocol.Layer, id: string, content: string, parent?: string): Promise<void> => {
    const context = await model.createDocument(layer, id, parent === undefined ? {} : { parent });
    if (context.mode !== "discussion-context") throw new Error("Expected real legacy discussion");
    const result = await model.createDocument(layer, id, { content, contextToken: context.context_token, ...(parent === undefined ? {} : { parent }) });
    expect(result.mode).toBe("written");
  };
  await create("prd", PRD, `<!-- @id:${PRD} -->\n## 旧产品\n维护原有文件。\n` +
    `<!-- @id:${PRD}:behavior -->\n## 原文件需求\n**用户故事:** 作为维护者，我希望保留原文件，以便继续演进。\n#### 验收标准\n1. WHEN 旧版合入 THEN 系统 SHALL 保留value导出。\n`);
  model.confirmLayer("prd");
  await create("fsd", "[FSD]-legacy", "<!-- @id:[FSD]-legacy -->\n## 旧模块\n管理原有与将退役的空模块。\n" +
    "<!-- @id:[FSD]-legacy:owned -->\n## 旧实现\n提供generateValue与value。\n" +
    "<!-- @id:[FSD]-legacy:empty -->\n## 空模块\n明确退出的无业务模块。\n", PRD);
  model.confirmLayer("fsd");
  for (const [id, target, parent] of [["[TDD]-owned", OWNED.target, "[FSD]-legacy:owned"], [RETIRED.root, RETIRED.target, "[FSD]-legacy:empty"]]) {
    await create("tdd", id!, `<!-- @id:${id} -->\n## 原文件设计\n\`\`\`yaml\ntarget_file: ${target}\n\`\`\`\n提供原文件，保留真实生成来源。\n`, parent);
  }
  model.confirmLayer("tdd");
}

async function legacyFixture(group: MigrationFixtureGroup, withSibling: boolean): Promise<Fixture> {
  let root: ProjectRoot;
  if (group === "module" && moduleLegacyDesign !== undefined) {
    root = fixtureEnv(temporary()).root;
    restoreFixtureTree(root.cwd, moduleLegacyDesign);
  } else {
    ({ root } = fixtureRepositories(group));
    await prepareLegacyDesign(root);
    if (group === "module") moduleLegacyDesign = readFixtureTree(root.cwd);
  }
  // Legacy generation fingerprints contain absolute source paths. Prepare and
  // register them after the copy, then merge real history under this project's own path.
  const base = root.cwd, docs = root.root;
  const project = { cwd: base, docsRoot: root.docs, metaRoot: root.meta };
  const vm = new VersionManager(root);
  for (const [id, target, content] of [["[TDD]-owned", OWNED.target, implementation()], [RETIRED.root, RETIRED.target, "exports.obsolete = true;\r\n"]]) {
    const delivery = prepareDelivery(root, { tddRoot: id!, version: LEGACY, output: "file" }); roots.push(path.dirname(delivery.bundle_path));
    const bundle = fs.readFileSync(delivery.bundle_path); expect(sha(bundle)).toBe(delivery.sha256); expect(bundle.length).toBe(delivery.bytes);
    fs.writeFileSync(path.join(base, target!), content!);
    const receipt = Generation.registerGenerationReceipt(root, { generation_token: delivery.generation_token });
    expect(receipt.artifact_sha256).toBe(sha(content!));
  }
  await vm.versionConfirm(LEGACY); await versionMerge(root, LEGACY);
  // These two tracked files genuinely have no legacy TDD owner.
  fs.writeFileSync(path.join(base, UNOWNED.target), implementation()); fs.writeFileSync(path.join(base, TEST.target), testProgram);
  if (withSibling) fs.writeFileSync(path.join(base, SIBLING.target), siblingTestProgram);
  commit(base, "tracked original unowned implementation and TEST");
  const originals = new Map([OWNED.target, UNOWNED.target, TEST.target, RETIRED.target, ...(withSibling ? [SIBLING.target] : [])]
    .map(target => [target, fs.readFileSync(path.join(base, target))]));
  const legacyBytes = new Map([...bytesUnder(path.join(docs, "versions", LEGACY))].map(([file, bytes]) => [path.join(docs, "versions", LEGACY, file), bytes]));
  for (const file of [path.join(root.meta, "versions", LEGACY + ".yaml"), path.join(root.meta, "specgraph-" + LEGACY + ".yaml"), path.join(root.meta, "chunks-index-" + LEGACY + ".yaml")]) {
    if (fs.existsSync(file)) legacyBytes.set(file, fs.readFileSync(file));
  }
  return { root, project, originals, legacyBytes };
}

async function confirmFsd(project: Protocol.ProjectContext, version = VERSION): Promise<void> {
  const current = await snapshot(project, version), records = data(await readInterfaceReviewRecords({ project, version }), "interface records");
  const context = data(buildInterfaceReviewContext({ snapshot: current.semantic, existing: records.records }), "actual interface context");
  data(await confirmLayer({ project, layer: "fsd", review: reviewSubmission(context) }), "FSD confirm");
}

async function retainTdds(project: Protocol.ProjectContext, version = VERSION, withSibling = false): Promise<void> {
  for (const artifact of [OWNED, UNOWNED, TEST, ...(withSibling ? [SIBLING] : [])]) {
    const current = (await snapshot(project, version)).semantic;
    const unowned = current.migration?.artifacts.find(item => item.path === artifact.target && item.owner === null);
    let includeChunks: string[] | undefined;
    if (artifact.root === TEST.root || artifact.root === SIBLING.root) {
      const coveredFiles = new Set(current.testCoverage.filter(coverage => coverage.testTdds.includes(artifact.file))
        .flatMap(coverage => coverage.unitTargets.map(id => {
          const chunk = current.chunks.find(item => item.id === id && item.layer === "tdd");
          if (chunk === undefined) throw new Error("Missing real covered TDD " + id);
          return chunk.file;
        })));
      includeChunks = current.chunks.filter(chunk => coveredFiles.has(chunk.file)).map(chunk => chunk.id).sort();
    }
    await apply(project, "tdd", artifact.file, noSpecEdits(), unowned === undefined ? undefined : [artifact.target], includeChunks);
  }
}

async function openHistoricalMigration(project: Protocol.ProjectContext): Promise<void> {
  const preflight = data(await readMigrationPreflight({ project }), "real legacy preflight");
  expect(preflight).toMatchObject({ sourceProfile: "legacy-v019", targetGraphSchema: "ait-specgraph/2" });
  data(await openVersion({ project, version: VERSION, migration: { protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint } }), "migration open");
  const current = await snapshot(project), capture = data(await readLayerWorkingState({ project, version: VERSION }), "empty migration opening")!;
  const { graphSchema, migration, revision: _semanticRevision, ...emptyBody } = current.semantic;
  expect(graphSchema).toBe("ait-specgraph/2");
  expect(current.history).toBeNull();
  expect(capture.state).toMatchObject({ originalRequest: null, historyLength: 0, historyHead: null, acceptedFiles: [] });
  const { sourceProfile: _sourceProfile, targetGraphSchema: _targetFormat, artifactStates, ...original } = migration!;

  // Re-encode just the empty historical opening in /1 with the production
  // codecs. Real source documents, graph, artifact hashes and catalog remain
  // from preflight. Every subsequent decision, confirmation and receipt is live.
  const legacy = { ...emptyBody, migration: { ...original, artifactStates: artifactStates.map(
    ({ targetOwnerChunk: _targetOwner, ...state }) => ({ ...state, targetTddRoot: null }),
  ) } };
  const historical: Specs.Snapshot = { ...legacy, revision: data(hashSnapshot(legacy), "historical opening semantics") };
  const workingRoles = new Set<Specs.StorageRole>(["graph", "index", "history", "migration", "retiring"]);
  const { fingerprint: _fingerprint, ...observedStorage } = current.storage;
  const emptyStorage = { ...observedStorage, entries: observedStorage.entries.map((entry): Specs.StorageEntry =>
    workingRoles.has(entry.key.role) && entry.key.version?.kind === "version"
      ? { path: entry.path, key: entry.key, state: "absent" } : entry) };
  const storage = { ...emptyStorage, fingerprint: data(hashStorage(emptyStorage), "historical prestate storage") };
  const semantic = { ...emptyBody, revision: data(hashSnapshot(emptyBody), "historical prestate semantics") };
  const prestate = { semantic, storage, history: null, policy: current.policy, profileState: current.profileState };
  const before = { ...prestate, revision: data(hashMutation(prestate), "historical prestate revision") };
  const encoded = data(materializeSpecStorage({ before, after: historical, history: null, profileState: current.profileState }), "encode an empty historical /1 opening");
  const revision = data(hashMutation({ ...prestate, semantic: historical, storage: encoded.storage }), "historical opening revision");
  const changes: Write[] = encoded.writes.changes.map(write => {
    const actual = current.storage.entries.find(entry => entry.path === write.path);
    return actual?.state === "loaded" ? { ...write, before: { state: "loaded", sha256: actual.sha256 } } : write;
  });
  const metadataPath = data(versionMetadataLayout({ version: VERSION }), "historical metadata path").projectPath;
  const metadataBytes = fs.readFileSync(path.join(project.cwd, metadataPath));
  const metadata = data(decodeRecord({ format: "yaml", bytes: metadataBytes }), "opening metadata").value as {
    lifecycle: { baseRevision: string; mutationRevision: string };
  };
  expect(metadata.lifecycle.baseRevision).toBe(current.revision);
  metadata.lifecycle.baseRevision = revision;
  metadata.lifecycle.mutationRevision = revision;
  const state = { ...capture.state, semanticRevision: historical.revision,
    base: { ...capture.state.base, sha256: historical.revision, revision } };
  changes.push(
    { path: metadataPath, before: { state: "loaded", sha256: sha(metadataBytes) },
      action: "write", bytes: Buffer.from(dumpModel(metadata)) },
    { path: `project-docs/.meta/spec-lifecycle/${VERSION}.json`, before: { state: "loaded", sha256: sha(capture.before) },
      action: "write", bytes: Buffer.from(JSON.stringify(state) + "\n") },
  );
  data(await commitWriteSet({ writeSet: { scope: { root: project.cwd }, changes } }), "materialize isolated historical opening fixture");
  const observed = await snapshot(project);
  expect(observed.revision).toBe(revision);
  expect(observed.semantic).toEqual(historical);
  expect(observed.semantic.graphSchema).toBeUndefined();
  expect(data(await readLayerSource({ project, version: VERSION, source: state.base }, observed), "read actual historical opening basis"))
    .toEqual(historical);
}

async function migrationFixture(group: MigrationFixtureGroup, withSibling = false, { storeRetiredOriginal = false } = {}): Promise<Fixture> {
  const fixture = await legacyFixture(group, withSibling), { project } = fixture;
  await openHistoricalMigration(project);
  const catalogPath = path.join(project.metaRoot, "generation", VERSION, "migration-sources.json"), catalogBytes = fs.readFileSync(catalogPath);
  // The same-ID current root is a real addition in the new view. Its original
  // body and the cross-ID requirement still need separate source dispositions.
  await apply(project, "prd", PRD_FILE, prdChanges());
  const prdBeforeDisposition = await snapshot(project);
  const originalPrd = prdBeforeDisposition.semantic.migration?.sourceChunks.find(chunk => chunk.id === PRD);
  const activePrd = prdBeforeDisposition.semantic.chunks.find(chunk => chunk.id === PRD);
  expect(originalPrd?.content).toContain("旧产品");
  expect(activePrd?.content).toContain("重开连续性产品");
  const pendingPrd = data(await readVersionSnapshot({ project }), "pending immutable source after same-ID addition");
  expect(pendingPrd.migration?.pendingSourceIds).toEqual(expect.arrayContaining([PRD, PRD + ":behavior"]));
  const prdDispositions = sourceDisposition(prdBeforeDisposition.semantic, "prd", noSpecEdits());
  expect(prdDispositions.migration?.chunks.map(item => [item.source_id, item.action, item.target_ids]))
    .toEqual(expect.arrayContaining([[PRD, "replace", [PRD]], [PRD + ":behavior", "replace", [REQUIREMENT]]]));
  await apply(project, "prd", PRD_FILE, prdDispositions);
  const prdAfterDisposition = await snapshot(project);
  expect(prdAfterDisposition.semantic.documents).toEqual(prdBeforeDisposition.semantic.documents);
  expect(prdAfterDisposition.semantic.migration?.sourceDocuments).toEqual(prdBeforeDisposition.semantic.migration?.sourceDocuments);
  expect(prdAfterDisposition.history?.batches.at(-1)?.changes.decisions).toEqual([]);
  const settledPrd = data(await readVersionSnapshot({ project }), "settled same-ID and cross-ID PRD sources");
  expect(settledPrd.migration?.pendingSourceIds).not.toContain(PRD);
  expect(settledPrd.migration?.pendingSourceIds).not.toContain(PRD + ":behavior");
  data(await confirmLayer({ project, layer: "prd" }), "migration PRD confirm");
  await apply(project, "fsd", FSD_FILE, sourceDisposition((await snapshot(project)).semantic, "fsd", fsdChanges())); await confirmFsd(project);
  const selected = async (artifact: Artifact, units: string[], birth = tddChanges(artifact, units)) => {
    birth.migration = { protocol: "spec-migration/1", chunks: [], auxiliary_files: [], artifacts: [{ source_path: artifact.target,
      before_sha256: sha(fixture.originals.get(artifact.target)!), action: "reuse", target_tdd_root: artifact.root, reason: "完整原字节参与设计，保持路径、模式及唯一属主。" }] };
    const original = data(await Generation.readMigrationArtifactSource({ project, version: VERSION, path: artifact.target }), "unowned original source");
    expect(original.originalBytesMatch).toBe(true); expect(Buffer.from(original.original.bytes)).toEqual(fixture.originals.get(artifact.target));
    await apply(project, "tdd", artifact.file, birth, [artifact.target]);
  };
  await selected(TEST, []);
  await apply(project, "tdd", OWNED.file, tddChanges(OWNED, []));
  await selected(UNOWNED, [OWNED.root + ":TEST"]);
  const current = (await snapshot(project)).semantic;
  const dispositions = sourceDisposition(current, "tdd", noSpecEdits());
  dispositions.migration!.artifacts = current.migration!.artifacts.filter(item => item.owner !== null).map(item => ({
    source_path: item.path, before_sha256: item.sha256, action: item.path === RETIRED.target ? "retire" : "reuse",
    target_tdd_root: item.path === RETIRED.target ? null : OWNED.root, reason: item.path === RETIRED.target ? "空模块明确退役，随后实际删除。" : "原属主替换后保留同路径和原字节。" }));
  await apply(project, "tdd", OWNED.file, dispositions);
  if (withSibling) await selected(SIBLING, [], siblingTddChanges((await snapshot(project)).semantic));
  // Initial TDD births add the module's real unitTargets. Complete the resulting
  // FSD TEST analysis through its ordinary lifecycle before testing TDD-only reopen.
  expect(data(await readVersionSnapshot({ project }), "initial coverage impact").pending)
    .toEqual(expect.arrayContaining([expect.objectContaining({ code: "IMPACT_PENDING", chunk: MODULE_TEST })]));
  data(await reopenLayer({ project, layer: "fsd" }), "reopen initial module TEST coverage analysis");
  await apply(project, "fsd", FSD_FILE, noSpecEdits());
  await confirmFsd(project); await retainTdds(project, VERSION, withSibling);
  data(await confirmLayer({ project, layer: "tdd" }), "real migration TDD confirm");
  expect(data(await Generation.readVersionArtifacts({ project, version: VERSION }), "reuse needs no new original copies").entries).toEqual([]);
  expect(fs.existsSync(path.join(project.metaRoot, "generation", VERSION, "originals.json"))).toBe(false);
  expect(fs.readFileSync(catalogPath)).toEqual(catalogBytes);
  if (storeRetiredOriginal) {
    // The missing-copy regression needs a genuine stored original for this one file.
    const attributes = path.join(project.cwd, ".git", "info", "attributes");
    fs.mkdirSync(path.dirname(attributes), { recursive: true });
    fs.appendFileSync(attributes, "\n/" + RETIRED.target + " ident\n");
  }
  const delivery = data(await prepareGeneration({ project, tdd: RETIRED.file, artifactAction: "delete" }), "real delete delivery");
  if (delivery.mode !== "prepare") throw new Error("Expected deletion delivery");
  const selectedOriginals = data(await Generation.readVersionArtifacts({ project, version: VERSION }), "only actual deletion saves its original");
  expect(selectedOriginals.entries.map(item => item.target)).toEqual([RETIRED.target]);
  const retiredOriginal = selectedOriginals.entries[0]!;
  if (retiredOriginal.state === "absent") throw new Error("Deletion must retain its real original bytes");
  expect(retiredOriginal.sha256).toBe(sha(fixture.originals.get(RETIRED.target)!));
  fs.rmSync(path.join(project.cwd, RETIRED.target));
  expect(Buffer.from(data(await readArtifactOriginalBytes(project, VERSION, retiredOriginal), "read the original of the deleted artifact")))
    .toEqual(fixture.originals.get(RETIRED.target));
  const withoutReceipt = data(await Generation.verifyGeneration({ project, version: ref, snapshot: (await snapshot(project)).semantic, changedFiles: [] }), "delete without receipt");
  expect(withoutReceipt.passed).toBe(false);
  const deleted = data(await completeGeneration({ project, generationToken: delivery.delivery.token, changedFiles: [RETIRED.target], artifactAction: "delete" }), "actual delete receipt");
  if (deleted.mode !== "result") throw new Error("Expected deletion receipt");
  expect(deleted.receipt).toMatchObject({ artifactAction: "delete", artifactState: "absent", target: RETIRED.target, active: true });
  const generation = data(await Generation.readGenerationRecords({ project, version: ref }), "genuine completion records");
  expect(generation.reuses.filter(item => item.active).map(item => item.target).sort())
    .toEqual([OWNED.target, UNOWNED.target, TEST.target, ...(withSibling ? [SIBLING.target] : [])].sort());
  expect(generation.receipts.filter(item => item.artifactAction === "write")).toEqual([]);
  expect(generation.check.passed, JSON.stringify(generation.check.issues)).toBe(true);
  expect(fs.readFileSync(catalogPath)).toEqual(catalogBytes);
  return fixture;
}

async function configure(project: Protocol.ProjectContext, afterQuality = false, version = VERSION, changedCommandRun?: string): Promise<Acceptance.Plan> {
  const current = await snapshot(project, version), configuration = data(await Acceptance.readAcceptanceConfiguration({ project }), "required TEST scope");
  const runs: Acceptance.TestRun[] = configuration.scope.targets.flatMap(target => target.requiredRuns.map(run => {
    const testTdd = run.testTdd;
    const targetFile = testTdd === undefined ? target.targetFile : current.semantic.artifacts.find(artifact => artifact.tdd === testTdd)?.target;
    if (targetFile === undefined) throw new Error("Missing real TEST file for " + run.id);
    return { id: run.id, target: target.id, ...(testTdd === undefined ? { targetFile } : { testTdd }), scenario: run.scenario,
      after: afterQuality && run.id !== TEST.run ? [TEST.run] : [], command: { executable: process.execPath,
        args: [...(run.id === changedCommandRun ? ["--no-warnings"] : []), path.join(project.cwd, targetFile), run.id],
        cwd: project.cwd, timeoutMs: 10_000 } };
  }));
  const plan = data(Acceptance.planAcceptance({ version, snapshot: current.semantic, affected: [], configuredRuns: runs,
    generation: data(await Generation.readGenerationRecords({ project, version: { kind: "version", id: version } }), "plan generation"),
    existing: data(await Acceptance.readAcceptanceRecords({ project, version }), "plan original TEST records").evidence,
    sources: data(await Acceptance.readAcceptanceSources({ project, version, configuredRuns: runs }), "actual TEST sources") }), "real acceptance plan");
  const saved = data(await Acceptance.configureAcceptance({ project, command: "migration_tdd_reopen_continuity actual independent TEST", plan }), "save acceptance plan");
  expect(saved.check.passed, JSON.stringify(saved.check.issues)).toBe(true);
  if (saved.plan === null) throw new Error("Missing saved plan"); return saved.plan;
}

async function run(project: Protocol.ProjectContext, plan: Acceptance.Plan): Promise<Acceptance.Outcome> {
  return data(await Acceptance.executeAcceptance({ project, plan, purpose: "acceptance.run" }), "actual TEST execution");
}

type RunEvent = { run: string; pid: number };

function executionEvents(project: Protocol.ProjectContext): RunEvent[] {
  const file = path.join(project.cwd, ".git/reopen-events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line) as RunEvent);
}

function readPayload(record: Registry.Record<Registry.EvidenceVersion>): {
  schema: string; evidence: Acceptance.Evidence; command: Acceptance.Command; materialFingerprint: string; logSha256?: string;
  roundBinding?: { recordId: string; payloadHash: string };
  prerequisites?: { runId: string; recordId: string; payloadHash: string }[];
} {
  return JSON.parse(Buffer.from(record.payload).toString("utf8"));
}

async function expectRealExecution(project: Protocol.ProjectContext, plan: Acceptance.Plan, outcome: Acceptance.Outcome,
  firstEvent: number, previous: readonly Acceptance.Evidence[] = [],
  purpose: "acceptance.run" | "version.confirm" = "acceptance.run"): Promise<void> {
  expect(outcome).toMatchObject({ ran: true, passed: true, exitCode: 0, changedFiles: [] });
  const expected = plan.targets.flatMap(target => target.requiredRuns.map(run => [run.id, target.id]));
  expect(outcome.evidence.map(item => [item.runId, item.target]).sort()).toEqual(expected.sort());
  expect(new Set(outcome.evidence.map(item => item.id)).size).toBe(expected.length);
  expect(outcome.evidence.some(item => previous.some(old => old.id === item.id))).toBe(false);
  const plannedRunIds = plan.runs.map(run => run.id);
  expect(outcome.evidence.map(item => item.runId)).toEqual(plannedRunIds);
  const events = executionEvents(project).slice(firstEvent);
  const actualRunIds = events.map(event => event.run);
  if (purpose === "acceptance.run") {
    expect(actualRunIds).toEqual(plannedRunIds);
  } else {
    expect([...actualRunIds].sort()).toEqual([...plannedRunIds].sort());
    const evidenceByRun = new Map(outcome.evidence.map(item => [item.runId, item]));
    for (const { run, prerequisites } of plan.after) {
      const startedAt = Date.parse(evidenceByRun.get(run)!.startedAt!);
      for (const prerequisite of prerequisites) {
        expect(actualRunIds.indexOf(prerequisite), prerequisite + " process event before " + run)
          .toBeLessThan(actualRunIds.indexOf(run));
        expect(Date.parse(evidenceByRun.get(prerequisite)!.finishedAt!), prerequisite + " finished before " + run + " started")
          .toBeLessThanOrEqual(startedAt);
      }
    }
  }
  expect(events.every(event => Number.isInteger(event.pid) && event.pid > 0 && event.pid !== process.pid)).toBe(true);
  const ledger = data(await Registry.readRecords({ project, version: plan.version, kind: "acceptance" }), "actual execution ledger");
  for (const evidence of outcome.evidence) {
    const command = plan.runs.find(run => run.id === evidence.runId)!.command;
    const source = plan.runFingerprints.find(run => run.runId === evidence.runId)!;
    expect(evidence).toMatchObject({ status: "passed", exitCode: 0, signal: null, reason: null, logRef: null,
      planId: plan.id, sourceFingerprint: source.fingerprint, startedAt: expect.any(String), finishedAt: expect.any(String) });
    expect(Date.parse(evidence.startedAt!)).toBeLessThanOrEqual(Date.parse(evidence.finishedAt!));
    const record = ledger.records.find(item => item.id === evidence.id)!;
    expect(record.version).toBe(plan.version);
    expect(record.payloadHash).toBe(sha(record.payload));
    const payload = readPayload(record);
    expect(payload).toEqual({ schema: "ait-acceptance-result/1", evidence, command,
      materialFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      roundBinding: { recordId: expect.any(String), payloadHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
      prerequisites: expect.any(Array) });
  }
}

async function expectPublicConfirmation(project: Protocol.ProjectContext, plan: Acceptance.Plan,
  previous: readonly Acceptance.Evidence[]): Promise<Acceptance.Outcome> {
  const firstEvent = executionEvents(project).length;
  const publicResult = await executeOperation(project.cwd, "version.confirm", { version: plan.version }) as VersionConfirmResult;
  expect(publicResult).toMatchObject({ passed: true, acceptance: { ran: true, passed: true, exitCode: 0,
    layered: { complete: true, uncovered_targets: [], uncovered_runs: [] } } });
  const confirmed = data(await readFinalConfirmation({ project, version: plan.version }), "current final confirmation");
  expect(confirmed).not.toBeNull();
  expect(data(await readVersionSnapshot({ project, version: plan.version }), "current version phase").phase).toBe("version-confirmed");
  const outcome = confirmed!.result.acceptance;
  expect(publicResult.acceptance.layered!.required_runs.map(run => [run.id, run.test_chunk]).sort())
    .toEqual(plan.runs.map(run => [run.id, run.target]).sort());
  expect(publicResult.acceptance.layered!.evidence).toEqual(outcome.evidence.map(item => ({
    evidence_id: item.id, plan_id: item.planId, test_chunk: item.target, run_id: item.runId,
    status: item.status, source_fingerprint: item.sourceFingerprint, exit_code: item.exitCode, signal: item.signal,
    reason: item.reason, started_at: item.startedAt, finished_at: item.finishedAt, log_ref: item.logRef,
  })));
  await expectRealExecution(project, plan, outcome, firstEvent, previous, "version.confirm");
  return outcome;
}

async function appendArchivedExecution(project: Protocol.ProjectContext, execution: Acceptance.Evidence): Promise<Acceptance.Evidence> {
  const existing = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "genuine execution for historical log fixture");
  const original = existing.records.find(item => item.id === execution.id)!;
  const logRef = path.join(project.metaRoot, "acceptance", VERSION, "logs", execution.runId + ".log");
  const evidence = { ...execution, id: "archived-" + randomUUID(), logRef };
  // Only the historical storage form changes. Keep the real command, source
  // manifest, timestamps and exit result, with the old console file unavailable.
  const { schema, command, materialFingerprint } = readPayload(original);
  const payload = Buffer.from(JSON.stringify({ schema, evidence, command, materialFingerprint,
    logSha256: sha("Archived console output is unavailable in this fixture.\n") }), "utf8");
  const manifest = data(Registry.bindSources({ policyVersion: original.manifest.policyVersion,
    sources: original.manifest.sources.filter(({ id }) => !id.startsWith("acceptance-round:")),
  }), "bind the original run sources for a legacy execution");
  expect(fs.existsSync(logRef)).toBe(false);
  const writes = data(Registry.proposeTransition({ project, existing,
    append: [{ ...original, id: evidence.id, payload, payloadHash: sha(payload), manifest }], invalidations: [] }), "historical log record");
  data(await commitWriteSet({ writeSet: writes }), "archive an actual result with unavailable console output");
  return evidence;
}

async function appendInvalidation(project: Protocol.ProjectContext, kind: "generation" | "acceptance", reason: string): Promise<void> {
  const ledger = data(await Registry.readRecords({ project, version: VERSION, kind }), "original raw ledger");
  // Explicit historical compatibility fixture: preserve original payloads, IDs,
  // manifests and logs, and append the precise administrative event via Registry.
  const writes = data(Registry.proposeInvalidation({ project, records: ledger, ids: ledger.records.map(item => item.id),
    reason, invalidationId: "reopen-fixture-" + randomUUID() }), "legacy invalidation proposal");
  data(await commitWriteSet({ writeSet: writes }), "legacy invalidation event");
}

async function compatibleReopen(project: Protocol.ProjectContext): Promise<void> {
  data(await reopenLayer({ project, layer: "tdd" }), "real TDD reopen");
  await appendInvalidation(project, "generation", "Layer tdd was reopened.");
  await appendInvalidation(project, "acceptance", "Layer tdd was reopened.");
}

async function currentFacts(project: Protocol.ProjectContext) { return data(await Acceptance.readCurrentAcceptanceFacts({ project, version: VERSION }), "current source-qualified facts"); }

function expectOriginalRecords(before: Registry.LedgerSnapshot<Registry.EvidenceVersion>, after: Registry.LedgerSnapshot<Registry.EvidenceVersion>): void {
  for (const record of before.records) expect(after.records.find(item => item.id === record.id)).toEqual(record);
}

const CONVERTED = "v1.1";

const DIRECT_UNIT = { owner: OWNED.root + ":TEST", target: "tests/reopen_unit.cjs" };

const CONVERSION_MODULE_RUN = "module_reopen";

const conversionProgram = (kind: "mixed" | "module" | "unit"): string => {
  const moduleCases = String.raw`
    case 'module_reopen':
      assert.equal(value.value, 1);
      assert.equal(await value.generateValue('input'), 'ok');
      assert.equal(await value.generateValue('ordinary'), 'ordinary');
      break;
    case 'quality_reopen_test':
      assert.equal(typeof value.generateValue, 'function');
      break;`;
  const unitCase = String.raw`
    case 'unit_reopen_owned':
      await assert.rejects(value.generateValue(42), {code:'USAGE_ERROR'});
      await assert.rejects(value.generateValue('state-boundary'), {code:'PHASE_NOT_OPEN'});
      await assert.rejects(value.generateValue('failure-recovery'), {code:'READ_FAILED'});
      break;`;
  return String.raw`'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs');
const value = require('../src/owned.cjs'), run = process.argv[2];
(async () => {
  switch (run) {${kind === "unit" ? "" : moduleCases}${kind === "module" ? "" : unitCase}
    default: assert.fail('unexpected TEST run ' + run);
  }
  fs.appendFileSync('.git/reopen-events.jsonl', JSON.stringify({run, pid:process.pid}) + '\n');
})().catch(error => {console.error(error); process.exitCode = 1;});
`;
};

function conversionModuleCoverage(unitTargets: string[]): Specs.TestCoverage {
  return { test: MODULE_TEST, kind: "module", subjects: [RESPONSIBILITY], testTdds: [], childTests: [], unitTargets,
    requiredRuns: [{ id: CONVERSION_MODULE_RUN, scenario: null }, { id: TEST.run, scenario: null }] };
}

function conversionFsdChanges(direct: boolean): Specs.ChangeSet {
  const changes = fsdChanges();
  changes.decisions[2] = add(MODULE_TEST, FSD_FILE,
    `<!-- @id:${MODULE_TEST} -->\n## TEST 模块验收\n` +
    (direct ? `\`\`\`yaml\ntarget_file: ${TEST.target}\n\`\`\`\n` : "") +
    "1. WHEN 模块 TEST 验收执行 THEN 系统 SHALL 验证 value=1、input 返回 ok、普通字符串原样返回，并核对导出函数。\n" +
    "### 对外接口\nexport function verifyGeneration(input: string): Promise<string>;\n", RESPONSIBILITY);
  if (direct) {
    changes.graph.add = [{ src: PRD, dst: FSD, rel: "derives" }];
    changes.graph.artifactBindings.set = [{ owner: MODULE_TEST, target: TEST.target }];
    changes.graph.testCoverage.set = [conversionModuleCoverage([])];
  }
  return changes;
}

function conversionTddChanges(): Specs.ChangeSet {
  const changes = tddChanges(OWNED, []);
  changes.decisions[1] = add(DIRECT_UNIT.owner, OWNED.file,
    `<!-- @id:${DIRECT_UNIT.owner} -->\n## TEST 独立单测\n\`\`\`yaml\ntarget_file: ${DIRECT_UNIT.target}\n\`\`\`\n` +
    "1. WHEN 输入为非字符串 THEN 单测 SHALL 断言 USAGE_ERROR。\n" +
    "2. WHEN 触发状态或读取失败 THEN 单测 SHALL 分别断言 PHASE_NOT_OPEN 与 READ_FAILED。\n", OWNED.root);
  changes.graph.artifactBindings.set = [{ owner: OWNED.root, target: OWNED.target }, DIRECT_UNIT];
  changes.graph.testCoverage.set = [{ test: DIRECT_UNIT.owner, kind: "unit", subjects: [OWNED.root], testTdds: [], childTests: [],
    unitTargets: [], requiredRuns: [{ id: OWNED.run, scenario: null }] }, conversionModuleCoverage([DIRECT_UNIT.owner])];
  return changes;
}

async function writeGeneration(project: Protocol.ProjectContext, selector: { tdd: string } | { owner: string }, target: string, source: string,
  inspectContext?: (content: string) => void) {
  const prepared = data(await prepareGeneration({ project, ...selector }), "prepare generation for " + target);
  if (prepared.mode !== "prepare") throw new Error("Expected generation delivery for " + target);
  if (inspectContext !== undefined) {
    if (prepared.delivery.output !== "memory" || typeof prepared.delivery.content !== "string") throw new Error("Expected inline generation context");
    inspectContext(prepared.delivery.content);
  }
  fs.writeFileSync(path.join(project.cwd, target), source);
  const completed = data(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: [target] }), "register " + target);
  if (completed.mode !== "result") throw new Error("Expected generation receipt for " + target);
  expect(completed.receipt).toMatchObject({ target, artifactSha256: sha(source), artifactAction: "write", active: true });
  return completed.receipt;
}

async function mergedGraphOneFixture() {
  const { root, project } = fixtureRepositories("module");
  // Use the real empty storage layout and serialize the original /1 graph.
  // The baseline design, files and TEST evidence are all created through AIT below.
  const { writes } = data(emptySpecState({ project }), "prepare empty historical Node storage");
  const graphPath = "project-docs/.meta/specgraph.yaml";
  const originalGraph = data(encodeIndexedGraph({ nodes: [], edges: [], artifacts: [], testCoverage: [],
    interfaceExports: [], dependencyUses: [] }), "encode the original /1 graph");
  const historicalWrites = { ...writes, changes: writes.changes.map(change =>
    change.path === graphPath && change.action === "write" ? { ...change, bytes: originalGraph } : change) };
  data(await commitWriteSet({ writeSet: historicalWrites }), "materialize canonical historical Node storage");
  commit(root.root, "historical empty Node repository");
  data(await openVersion({ project, version: VERSION }), "ordinary historical Node version");
  expect((await snapshot(project)).semantic.graphSchema).toBeUndefined();
  await apply(project, "prd", PRD_FILE, prdChanges());
  data(await confirmLayer({ project, layer: "prd" }), "historical PRD confirm");
  await apply(project, "fsd", FSD_FILE, conversionFsdChanges(false));
  await confirmFsd(project);
  await apply(project, "tdd", TEST.file, tddChanges(TEST, []));
  await apply(project, "tdd", OWNED.file, tddChanges(OWNED, []));
  data(await reopenLayer({ project, layer: "fsd" }), "review historical module coverage after TDD birth");
  await apply(project, "fsd", FSD_FILE, noSpecEdits());
  await confirmFsd(project);
  await apply(project, "tdd", TEST.file, noSpecEdits(), undefined, [OWNED.root, DIRECT_UNIT.owner]);
  await apply(project, "tdd", OWNED.file, noSpecEdits());
  data(await confirmLayer({ project, layer: "tdd" }), "historical TDD confirm");
  await writeGeneration(project, { tdd: OWNED.file }, OWNED.target, implementation());
  await writeGeneration(project, { tdd: TEST.file }, TEST.target, conversionProgram("mixed"));
  const acceptance = await expectPublicConfirmation(project, await configure(project), []);
  const confirmation = data(await readFinalConfirmation({ project, version: VERSION }), "historical final confirmation")!;
  const merged = data(await mergeVersion({ project, version: VERSION, accepted: true,
    confirmationToken: confirmation.result.confirmationToken }), "merge actual /1 version");
  return { root, project, acceptance, merged };
}

function conversionDispositions(current: Specs.Snapshot, layer: Protocol.Layer): NonNullable<Specs.ChangeSet["migration"]> {
  const migration = current.migration!;
  return { protocol: "spec-migration/1", chunks: migration.sourceChunks.filter(source => source.layer === layer).map(source => ({
    source_id: source.id, before_hash: source.source.sha256, action: "replace" as const,
    target_ids: source.file === TEST.file ? [MODULE_TEST, DIRECT_UNIT.owner] : [source.id],
    reason: "依据真实旧文件、原边和原覆盖承接本层设计。",
  })), artifacts: [], auxiliary_files: [] };
}

function cleanupMigrationReopenFixtures(): void {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
}

describe("module_versioning_migration_reopen_tests", () => {
  afterEach(cleanupMigrationReopenFixtures);

  it("converts the actual merged /1 graph and separates the old shared TEST into two direct owners across reopen", { timeout: 300_000 }, async () => isolated(async () => {
    const { root, project, acceptance: previous, merged: previousMerge } = await mergedGraphOneFixture();
    const baselineRef = { kind: "baseline" as const };
    const oldBaseline = data(await readMutationSnapshot({ project, version: baselineRef }), "actual merged graph before conversion").semantic;
    const formerVersion = (await snapshot(project)).semantic;
    expect(oldBaseline.graphSchema).toBeUndefined();
    expect(formerVersion.graphSchema).toBeUndefined();
    const oldTestLink = { src: MODULE_TEST, dst: TEST.root, rel: "details" };
    const oldRequirementLink = { src: REQUIREMENT, dst: RESPONSIBILITY, rel: "derives" };
    expect(oldBaseline.edges).toEqual(expect.arrayContaining([oldTestLink, oldRequirementLink]));
    for (const id of [MODULE_TEST, DIRECT_UNIT.owner]) {
      expect(oldBaseline.testCoverage.find(row => row.test === id)?.testTdds).toEqual([TEST.file]);
    }
    expect(previous.evidence.map(row => row.runId).sort()).toEqual([CONVERSION_MODULE_RUN, OWNED.run, TEST.run].sort());
    const oldCode = fs.readFileSync(path.join(project.cwd, OWNED.target));
    const oldTestPath = path.join(project.cwd, TEST.target);
    const oldTest = fs.readFileSync(oldTestPath);
    const oldTestMode = fs.statSync(oldTestPath).mode & 0o777;
    expect(oldTest.toString("utf8")).toContain("assert.equal(await value.generateValue('input'), 'ok')");
    expect(oldTest.toString("utf8")).toContain("assert.rejects(value.generateValue(42), {code:'USAGE_ERROR'})");
    const graphPath = path.join(project.metaRoot, "specgraph.yaml");
    const metadataPath = path.join(root.meta, "versions", VERSION + ".yaml");
    const oldGraph = fs.readFileSync(graphPath);
    const oldMetadata = fs.readFileSync(metadataPath);
    expect(data(await openVersion({ project, version: CONVERTED }), "ordinary /1 successor"))
      .toMatchObject({ basedOn: VERSION, phase: "empty" });
    const inherited = (await snapshot(project, CONVERTED)).semantic;
    expect(inherited.graphSchema).toBeUndefined();
    expect(inherited.migration).toBeUndefined();
    expect(inherited.artifacts).toEqual(oldBaseline.artifacts);
    expect(inherited.testCoverage).toEqual(oldBaseline.testCoverage);
    data(await executeRevert({ project, target: { kind: "discard", version: CONVERTED }, confirm: true }),
      "discard the ordinary successor before explicitly converting the same baseline");
    expect(fs.readFileSync(graphPath)).toEqual(oldGraph);
    const preflight = data(await readMigrationPreflight({ project }), "actual merged Node conversion preflight");
    expect(preflight).toMatchObject({ sourceProfile: "spec-evolution/1", sourceGraphSchema: "ait-specgraph/1",
      targetGraphSchema: "ait-specgraph/2", eligible: true, docsCommit: previousMerge.binding.docsCommit,
      hostCommit: previousMerge.binding.hostCommit });
    const opened = data(await openVersion({ project, version: CONVERTED,
      migration: { protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint } }), "explicit conversion");
    expect(opened).toMatchObject({ basedOn: VERSION, phase: "empty", migration: {
      pendingArtifacts: [OWNED.target, TEST.target], baselineFingerprint: preflight.baselineFingerprint,
    } });
    const empty = (await snapshot(project, CONVERTED)).semantic;
    const original = empty.migration!;
    expect(empty).toMatchObject({ graphSchema: "ait-specgraph/2", chunks: [], edges: [], artifacts: [], testCoverage: [] });
    expect(original).toMatchObject({ sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2",
      sourceEdges: oldBaseline.edges, sourceDocuments: oldBaseline.documents, sourceTestCoverage: oldBaseline.testCoverage, dispositions: { protocol: "spec-migration/1", chunks: [], artifacts: [], auxiliary_files: [] } });
    expect(original.artifacts).toEqual(expect.arrayContaining([
      { path: OWNED.target, owner: OWNED.root, sha256: sha(oldCode) }, { path: TEST.target, owner: TEST.root, sha256: sha(oldTest) },
    ]));
    expect(original.artifactStates).toEqual(expect.arrayContaining(original.artifacts.map(source => ({
      sourcePath: source.path, targetOwnerChunk: null, action: "regenerate", status: "pending",
      beforeSha256: source.sha256, currentSha256: source.sha256, evidenceId: null,
    }))));
    expect(fs.readFileSync(path.join(project.metaRoot, "specgraph.yaml"))).toEqual(oldGraph);
    expect(fs.readFileSync(path.join(project.cwd, TEST.target))).toEqual(oldTest);

    const originalRoot = original.sourceChunks.find(chunk => chunk.id === PRD)!;
    const originalRequirement = original.sourceChunks.find(chunk => chunk.id === REQUIREMENT)!;
    const addition = PRD + ":delivery";
    const prd = prdChanges();
    prd.graph.nodes.set.push(graphNode(addition, PRD_FILE, "prd", PRD, "responsibility"));
    prd.decisions = [
      add(PRD, PRD_FILE, originalRoot.content, null),
      add(REQUIREMENT, PRD_FILE, originalRequirement.content.trimEnd() +
        "\n2. WHEN 确认转换时读取旧文件 THEN 系统 SHALL 核验原文件的完整字节。\n", PRD),
      add(addition, PRD_FILE, `<!-- @id:${addition} -->\n## 生成输入的来源\n` +
        "**用户故事:** 作为生成宿主，我希望取得上下文的真实来源，以便核对生成输入。\n#### 验收标准\n" +
        "1. WHEN 交付生成输入 THEN 系统 SHALL 提供真实来源版本与摘要。\n", REQUIREMENT),
    ];
    await apply(project, "prd", PRD_FILE, prd);
    const pendingPrd = data(await readVersionSnapshot({ project, version: CONVERTED }), "PRD still requires explicit old-source dispositions");
    expect(pendingPrd.migration?.pendingSourceIds).toEqual(expect.arrayContaining([PRD, REQUIREMENT]));
    await apply(project, "prd", PRD_FILE, { ...noSpecEdits(), migration: conversionDispositions(empty, "prd") });
    data(await confirmLayer({ project, layer: "prd" }), "conversion PRD confirm");

    const firstPrd = (await snapshot(project, CONVERTED)).semantic;
    const firstRequirement = firstPrd.chunks.find(chunk => chunk.id === REQUIREMENT)!;
    const firstDocument = firstPrd.documents.find(document => document.file === PRD_FILE)!;
    const firstRange = firstDocument.chunks.find(range => range.id === REQUIREMENT)!;
    expect(firstPrd.chunks.find(chunk => chunk.id === PRD)?.content).toBe(originalRoot.content);
    data(await reopenLayer({ project, layer: "prd" }), "revise the confirmed migration requirement");
    await apply(project, "prd", PRD_FILE, { ...noSpecEdits(), decisions: [{
      id: REQUIREMENT, action: "modify", before: { file: PRD_FILE, documentSha256: firstDocument.sha256, range: firstRange },
      content: firstRequirement.content.trimEnd() + "\n3. WHEN 转换后重开测试 THEN 系统 SHALL 保留真实来源身份。\n",
      reason: "补充转换后重开时的来源连续性要求。",
    }] });
    data(await confirmLayer({ project, layer: "prd" }), "confirm the second real migration requirement change");
    const confirmedPrd = (await snapshot(project, CONVERTED)).semantic;
    const confirmedDocument = confirmedPrd.documents.find(document => document.file === PRD_FILE)!;
    const topDiscussion = data(await reviewLayer({ project, layer: "fsd", request: REQUEST,
      scope: { kind: "fsd", file: FSD_FILE, parent: PRD } }), "top FSD reads the entire confirmed PRD");
    expect(topDiscussion.input.items).toContainEqual(expect.objectContaining({
      view: "current", projection: "document", content: confirmedDocument.content,
      source: { file: PRD_FILE, chunk: PRD, version: confirmedDocument.version, sha256: confirmedDocument.sha256 },
      coveredChunks: expect.arrayContaining(confirmedPrd.chunks.filter(chunk => chunk.file === PRD_FILE).map(chunk => chunk.source)),
    }));

    type PrdSource = { view: "before" | "current"; source: Protocol.Source; content: string };
    const pair = (view: PrdSource["view"], chunk: Specs.Chunk): PrdSource => ({ view, source: chunk.source, content: chunk.content });
    const expectedPrdDelta = [
      pair("before", originalRequirement), pair("current", firstRequirement), pair("before", firstRequirement),
      pair("current", confirmedPrd.chunks.find(chunk => chunk.id === REQUIREMENT)!),
      pair("current", confirmedPrd.chunks.find(chunk => chunk.id === addition)!),
    ];
    const expectPrdDelta = (items: readonly PrdSource[]) => {
      const prdItems = items.filter(item => item.source.file === PRD_FILE).map(({ view, source, content }) => ({ view, source, content }));
      expect(prdItems).toHaveLength(expectedPrdDelta.length);
      expect(prdItems).toEqual(expect.arrayContaining(expectedPrdDelta));
    };
    await apply(project, "fsd", FSD_FILE, { ...conversionFsdChanges(true), migration: conversionDispositions(empty, "fsd") });
    await confirmFsd(project, CONVERTED);

    const ordinary = { source_path: OWNED.target, before_sha256: sha(oldCode), action: "reuse" as const,
      target_owner_chunk: OWNED.root, reason: "保持普通实现的原路径和原字节。" };
    const mixed = { source_path: TEST.target, before_sha256: sha(oldTest), action: "regenerate" as const,
      target_owner_chunk: MODULE_TEST, reason: "原混合测试文件的模块断言由模块 TEST 单独接管。" };
    const tdd = conversionTddChanges();
    const migration = { ...conversionDispositions(empty, "tdd"), artifacts: [ordinary, mixed] };
    const beforeDecisions = await snapshot(project, CONVERTED);
    const beforeTdd = data(await readLayerWorkingState({ project, version: CONVERTED }), "confirmed FSD lifecycle")!;
    const confirmedFsd = beforeTdd.state.confirmations!.find(record => record.layer === "fsd" && !record.invalidated)!;
    const missingDesign = data(await readVersionSnapshot({ project, version: CONVERTED }), "conversion before its first TDD");
    expect(missingDesign.phase).toBe("fsd-confirm");
    const structuralPending = missingDesign.pending.find(issue =>
      issue.code === "SPEC_PENDING" && issue.file === FSD_FILE && issue.chunk === RESPONSIBILITY);
    if (structuralPending === undefined) throw new Error("Expected a real pending detailed design under the confirmed FSD");
    expect(missingDesign.migration?.pendingSourceIds).toEqual(expect.arrayContaining([OWNED.root, TEST.root]));
    const tddScope = { kind: "tdd", file: OWNED.file, parent: RESPONSIBILITY } as const;
    const reviewOldSources = async (includeChunks: string[]) =>
      data(await reviewLayer({ project, layer: "tdd", request: REQUEST, scope: tddScope, includeChunks }),
        "review explicitly selected migration sources").input;
    const originalChunk = (id: Protocol.ChunkId) => {
      const chunk = original.sourceChunks.find(source => source.id === id);
      if (chunk === undefined) throw new Error("Missing original conversion source " + id);
      return chunk;
    };
    const expectOldChunk = (items: readonly discussionInput.Item[], id: Protocol.ChunkId, role: discussionInput.ItemRole) => {
      expect(items).toContainEqual(expect.objectContaining({ ...pair("before", originalChunk(id)),
        projection: "full", coveredChunks: [], roles: expect.arrayContaining([role]) }));
    };
    const expectOldTestDocument = (items: readonly discussionInput.Item[], root: Protocol.ChunkId) => {
      const { file } = originalChunk(root);
      const document = original.sourceDocuments.find(source => source.file === file);
      if (document === undefined) throw new Error("Missing original conversion document " + file);
      expect(items).toContainEqual(expect.objectContaining({
        view: "before", projection: "document", content: document.content,
        source: { file, chunk: root, version: document.version, sha256: document.sha256 },
        coveredChunks: document.chunks.map(range => originalChunk(range.id).source),
        roles: expect.arrayContaining(["test"]),
      }));
    };
    const oldImplementationLink = { src: RESPONSIBILITY, dst: OWNED.root, rel: "details" };
    const oldFsdLink = { src: PRD, dst: FSD, rel: "derives" };
    const ordinaryOnly = await reviewOldSources([OWNED.root]);
    expectOldChunk(ordinaryOnly.items, OWNED.root, "ancestor");
    expect(ordinaryOnly.beforeRelations).toEqual(expect.arrayContaining([oldRequirementLink, oldImplementationLink, oldFsdLink]));
    expect(ordinaryOnly.items.filter(item => item.view === "before" &&
      [item.source, ...item.coveredChunks].some(source => source.chunk === FSD || source.chunk === PRD))).toEqual([]);
    expectPrdDelta(ordinaryOnly.items);

    expect(original.sourceTestCoverage.find(row => row.test === MODULE_TEST)).toMatchObject({
      subjects: [RESPONSIBILITY], testTdds: [TEST.file], unitTargets: [DIRECT_UNIT.owner],
    });
    const mixedSources = await reviewOldSources([OWNED.root, TEST.root]);
    expectOldTestDocument(mixedSources.items, OWNED.root);
    expectOldTestDocument(mixedSources.items, TEST.root);
    expectOldChunk(mixedSources.items, FSD, "test");
    expectOldChunk(mixedSources.items, MODULE_TEST, "test");
    expect(mixedSources.beforeRelations).toEqual(expect.arrayContaining([
      oldRequirementLink, oldTestLink, oldImplementationLink, oldFsdLink,
    ]));
    expectPrdDelta(mixedSources.items);

    const selectedRoot = await reviewOldSources([FSD]);
    expectOldChunk(selectedRoot.items, FSD, "ancestor");
    expectPrdDelta(selectedRoot.items);
    expect(original.sourceTestCoverage.find(row => row.test === DIRECT_UNIT.owner)?.subjects).toEqual([OWNED.root]);
    const selectedUnit = await reviewOldSources([DIRECT_UNIT.owner]);
    expectOldTestDocument(selectedUnit.items, OWNED.root);
    expectPrdDelta(selectedUnit.items);

    const unchangedPrd = data(discussionInput.buildDiscussionInput({ scope: tddScope, request: REQUEST, before: empty,
      current: beforeDecisions.semantic, includeChunks: [OWNED.root, TEST.root], prdChanges: [] }),
      "explicit migration sources without confirmed PRD changes");
    expectOldTestDocument(unchangedPrd.items, OWNED.root);
    expectOldTestDocument(unchangedPrd.items, TEST.root);
    expect(unchangedPrd.items.filter(item => item.source.file === PRD_FILE)).toEqual([]);

    const proposal = await layerProposal(project, "tdd", OWNED.file, { ...tdd, migration });
    const rejectTargets = async (artifacts: typeof migration.artifacts, code: string) => {
      expect(await applyLayerDecision({ ...proposal, changes: { ...tdd, migration: { ...migration, artifacts } } }))
        .toMatchObject({ ok: false, code });
      expect(await snapshot(project, CONVERTED)).toEqual(beforeDecisions);
      expect(fs.readFileSync(path.join(project.cwd, TEST.target))).toEqual(oldTest);
    };
    await rejectTargets([ordinary, { ...mixed, target_owner_chunk: ordinary.target_owner_chunk }], "TARGET_NOT_UNIQUE");
    await rejectTargets([{ ...ordinary, target_owner_chunk: MODULE_TEST }, { ...mixed, target_owner_chunk: OWNED.root }], "MUTATION_CONFLICT");
    const { target_owner_chunk: _owner, ...legacyTarget } = mixed;
    expect(await applyLayerDecision({ ...proposal, changes: { ...tdd, migration: { ...migration,
      artifacts: [ordinary, { ...legacyTarget, target_tdd_root: TEST.root }],
    } } })).toMatchObject({ ok: false, code: "MUTATION_CONFLICT" });
    expect(await snapshot(project, CONVERTED)).toEqual(beforeDecisions);
    const applied = data(await applyLayerDecision(proposal), "distinct ordinary root and direct TEST dispositions");
    const isUpperImpact = (issue: Protocol.Issue) => issue.code === "IMPACT_PENDING" &&
      (issue.file === FSD_FILE || issue.file === PRD_FILE || [PRD, REQUIREMENT, addition, FSD, RESPONSIBILITY, MODULE_TEST].includes(issue.chunk ?? ""));
    expect(applied.pending.filter(isUpperImpact)).toEqual([]);
    const afterTdd = await snapshot(project, CONVERTED);
    const working = data(await readLayerWorkingState({ project, version: CONVERTED }), "conversion after TDD apply")!;
    expect(working.state.confirmations!.filter(record => record.layer === "fsd")).toEqual([confirmedFsd]);
    expect(working.state.epochs.fsd).toBe(beforeTdd.state.epochs.fsd);
    expect(working.state.pending.filter(isUpperImpact)).toEqual([]);
    const accepted = working.state.acceptedFiles.find(entry => entry.file === OWNED.file && entry.layer === "tdd")!;
    expect(accepted.batchId).toBe(working.state.historyHead);
    expect(working.state.historyLength).toBe(confirmedFsd.afterIndex + 1);
    const acceptedDesign = data(await readLayerSource({ project, version: CONVERTED, source: accepted.source }, afterTdd),
      "accepted converted TDD source");
    const ownDocument = afterTdd.semantic.documents.find(document => document.file === OWNED.file)!;
    expect(acceptedDesign.documents.find(document => document.file === OWNED.file)).toEqual(ownDocument);
    expect(afterTdd.semantic.documents.find(document => document.file === FSD_FILE)).toEqual(
      beforeDecisions.semantic.documents.find(document => document.file === FSD_FILE));
    expect(afterTdd.semantic.edges).toEqual(expect.arrayContaining([
      { src: PRD, dst: FSD, rel: "derives" }, { src: RESPONSIBILITY, dst: OWNED.root, rel: "details" },
    ]));
    expect(afterTdd.semantic.testCoverage.find(row => row.test === MODULE_TEST)).toEqual(conversionModuleCoverage([DIRECT_UNIT.owner]));
    const cleanStatus = data(await readVersionSnapshot({ project, version: CONVERTED }), "conversion continues directly to TDD");
    expect(cleanStatus.phase).toBe("tdd-creating");
    expect(cleanStatus.pending.filter(isUpperImpact)).toEqual([]);
    expect(cleanStatus.migration?.pendingSourceIds).toEqual([]);
    expect(cleanStatus.migration?.pendingArtifacts).toContain(TEST.target);

    // Recreate only the obsolete pending projection emitted by older tools for this accepted TDD batch.
    // The conversion history, confirmed FSD, TDD bodies, and accepted source remain the real results above.
    const reverseImpact: Protocol.Issue = { code: "IMPACT_PENDING", severity: "warning", field: "impact",
      file: FSD_FILE, chunk: MODULE_TEST,
      message: "Affected specification " + MODULE_TEST + " requires an explicit downstream decision." };
    const fixtureWrites = data(planLayerWorkingState({ project, capture: working, state: {
      ...working.state, pending: [...working.state.pending, structuralPending, reverseImpact],
    } }), "encode the historical pending compatibility fixture");
    expect(fixtureWrites.changes).toHaveLength(1);
    const fixtureWrite = fixtureWrites.changes[0]!;
    if (fixtureWrite.action !== "write") throw new Error("Missing historical layer state bytes");
    const fixturePath = path.join(project.cwd, fixtureWrite.path);
    data(await commitWriteSet({ writeSet: fixtureWrites }), "install the isolated historical pending fixture");
    const legacyBytes = fs.readFileSync(fixturePath);
    expect(legacyBytes).toEqual(Buffer.from(fixtureWrite.bytes));
    const readSavedPending = (): Protocol.Issue[] =>
      (JSON.parse(fs.readFileSync(fixturePath, "utf8")) as { pending: Protocol.Issue[] }).pending;
    expect(readSavedPending()).toEqual(expect.arrayContaining([structuralPending, reverseImpact]));
    const legacyStatus = data(await readVersionSnapshot({ project, version: CONVERTED }), "read conversion containing obsolete FSD impact");
    expect(legacyStatus.phase).toBe("tdd-creating");
    expect(legacyStatus.pending.filter(isUpperImpact)).toEqual([]);
    expect(legacyStatus.pending).toEqual(expect.arrayContaining([...cleanStatus.pending, structuralPending]));
    expect(legacyStatus.migration).toEqual(cleanStatus.migration);
    expect(fs.readFileSync(fixturePath)).toEqual(legacyBytes);
    const tddDiscussion = data(await reviewLayer({ project, layer: "tdd", request: REQUEST,
      scope: tddScope }), "descendant discussion reads confirmed PRD deltas");
    expectPrdDelta(tddDiscussion.input.items);
    expect(fs.readFileSync(fixturePath)).toEqual(legacyBytes);
    data(await applyLayerDecision({ project, layer: "tdd", request: REQUEST,
      contextToken: tddDiscussion.contextToken, changes: noSpecEdits() }), "accept the actual TDD discussion");
    const refreshed = data(await readLayerWorkingState({ project, version: CONVERTED }), "persisted lifecycle after accepting TDD")!;
    expect(readSavedPending().filter(isUpperImpact)).toEqual([]);
    expect(refreshed.state.confirmations!.filter(record => record.layer === "fsd")).toEqual([confirmedFsd]);
    expect(refreshed.state.epochs).toEqual(working.state.epochs);
    expect(refreshed.state.historyHead).toBe(working.state.historyHead);
    const afterReview = await snapshot(project, CONVERTED);
    expect(afterReview.semantic).toEqual(afterTdd.semantic);
    expect(data(await readLayerSource({ project, version: CONVERTED, source: accepted.source }, afterReview),
      "original accepted TDD source after old impact cleanup")).toEqual(acceptedDesign);
    expect(data(await readVersionSnapshot({ project, version: CONVERTED }), "remaining genuine migration obligations").migration)
      .toEqual(cleanStatus.migration);
    expect(data(await confirmLayer({ project, layer: "tdd" }), "conversion TDD confirm").phase).toBe("tdd-confirm");
    const design = (await snapshot(project, CONVERTED)).semantic;
    expect(design.edges).not.toContainEqual(oldTestLink);
    expect(design.edges).not.toContainEqual(oldRequirementLink);
    expect(design.artifacts).toHaveLength(3);
    for (const [row, ownerFile, ownerKind] of [
      [{ owner: OWNED.root, target: OWNED.target }, OWNED.file, "tdd-root"],
      [{ owner: MODULE_TEST, target: TEST.target }, FSD_FILE, "fsd-test"],
      [DIRECT_UNIT, OWNED.file, "tdd-test"],
    ] as const) {
      expect(design.artifacts.filter(binding => binding.target === row.target)).toEqual([row]);
      expect(data(resolveArtifact({ snapshot: design, owner: row.owner }), "resolve actual /2 artifact owner"))
        .toMatchObject({ ...row, ownerFile, ownerKind });
    }
    expect(design.testCoverage.find(row => row.test === MODULE_TEST)).toEqual(conversionModuleCoverage([DIRECT_UNIT.owner]));
    expect(design.testCoverage.find(row => row.test === DIRECT_UNIT.owner)).toMatchObject({
      kind: "unit", subjects: [OWNED.root], testTdds: [], requiredRuns: [{ id: OWNED.run, scenario: null }],
    });
    expect(design.migration?.dispositions.chunks.find(row => row.source_id === TEST.root)?.target_ids)
      .toEqual(expect.arrayContaining([MODULE_TEST, DIRECT_UNIT.owner]));
    expect(design.migration?.dispositions.artifacts).toEqual(expect.arrayContaining([ordinary, mixed]));
    expect(await confirmVersion({ project, version: CONVERTED, accepted: true })).toMatchObject({ ok: false, code: "MIGRATION_INCOMPLETE" });

    const version = { kind: "version", id: CONVERTED } as const;
    const generationQuery = { project, version };
    const migrationPath = path.join(project.metaRoot, "spec-migration", CONVERTED + ".json");
    const versionPath = path.join(project.cwd, data(versionMetadataLayout({ version: CONVERTED }), "conversion metadata path").projectPath);
    const receiptStorage = () => [fs.readFileSync(migrationPath), fs.readFileSync(versionPath)] as const;
    const beforeReceipts = data(await Generation.readGenerationRecords(generationQuery), "existing verified conversion reuse");
    const originalReuse = beforeReceipts.reuses.find(row => row.active && row.target === OWNED.target);
    if (originalReuse === undefined) throw new Error("Conversion needs a verified reuse before the two writes");
    expect(originalReuse).toMatchObject({ sourcePath: OWNED.target, target: OWNED.target,
      beforeSha256: sha(oldCode), artifactSha256: sha(oldCode), active: true });
    expect(data(await Generation.readVersionArtifacts({ project, version: CONVERTED }),
      "same path and bytes require no duplicate original").entries).toEqual([]);
    expect(beforeReceipts.receipts).toEqual([]);
    const prepareModule = async () => {
      const result = data(await prepareGeneration({ project, owner: MODULE_TEST }), "sign module TEST delivery");
      if (result.mode !== "prepare") throw new Error("Expected a signed module TEST delivery");
      return result.delivery.token;
    };
    const previousToken = await prepareModule();
    const moduleToken = await prepareModule();
    expect(moduleToken).not.toBe(previousToken);
    const registerModule = (generationToken: string) => executeOperation(project.cwd, "generation.registerReceipt", { generationToken });
    const moduleProgram = conversionProgram("module");
    fs.writeFileSync(path.join(project.cwd, TEST.target), moduleProgram);
    const beforeStaleAttempt = receiptStorage();
    const beforeStaleLedger = data(await Generation.readGenerationRecords({ ...generationQuery, mode: "historical" }), "re-signed ledger");
    await expect(registerModule(previousToken)).rejects.toMatchObject({ code: "GENERATION_TOKEN_STALE", details: { effect: "none" } });
    expect(receiptStorage()).toEqual(beforeStaleAttempt);
    expect(data(await Generation.readGenerationRecords({ ...generationQuery, mode: "historical" }), "ledger after stale token"))
      .toEqual(beforeStaleLedger);

    const moduleResult = await registerModule(moduleToken);
    expect(moduleResult).toMatchObject({ target_file: TEST.target, artifact_sha256: sha(moduleProgram), version: CONVERTED });
    const afterModule = data(await Generation.readGenerationRecords(generationQuery), "records after registering module TEST");
    const moduleReceipt = afterModule.receipts.find(row => row.active && row.target === TEST.target);
    if (moduleReceipt === undefined) throw new Error("The first target must have an active write receipt");
    expect(moduleReceipt).toMatchObject({ target: TEST.target, artifactSha256: sha(moduleProgram), artifactAction: "write", active: true });
    expectOriginalRecords(beforeReceipts.ledger, afterModule.ledger);
    expect(afterModule.reuses).toContainEqual(originalReuse);
    expect(afterModule.receipts.some(row => row.target === DIRECT_UNIT.target)).toBe(false);
    const afterModuleStorage = receiptStorage();
    expect(afterModuleStorage[1]).not.toEqual(beforeStaleAttempt[1]);
    expect(JSON.parse(afterModuleStorage[0].toString("utf8"))).toMatchObject({
      schema: "spec-migration/1", sourceEncoding: "document-references/1", state: {
        artifactStates: expect.arrayContaining([
          expect.objectContaining({ sourcePath: TEST.target, status: "verified", evidenceId: moduleReceipt.id }),
          expect.objectContaining({ sourcePath: OWNED.target, status: "verified", evidenceId: originalReuse.id }),
        ]),
      },
    });
    const unitProgram = conversionProgram("unit");
    const unitReceipt = await writeGeneration(project, { owner: DIRECT_UNIT.owner }, DIRECT_UNIT.target, unitProgram, content => {
      const sections = content.matchAll(/^## Source (\S+)\n([^\n]+)\n\n([\s\S]*?)\n\n<!-- end-source:\1 -->$/gm);
      expectPrdDelta([...sections].map(section => ({ ...(JSON.parse(section[2]!) as Omit<PrdSource, "content">), content: section[3]! })));
    });
    const originalFiles = data(await Generation.readVersionArtifacts({ project, version: CONVERTED }), "original states of both TEST artifacts");
    const boundCommit = previousMerge.binding.hostCommit;
    if (boundCommit === null) throw new Error("The historical host must have a merge binding");
    const blob = e3GitBytes(project.cwd, ["rev-parse", "--verify", boundCommit + ":" + TEST.target]).toString("ascii").trim();
    expect(originalFiles.entries).toEqual([
      { target: TEST.target, owner: MODULE_TEST, ownerFile: FSD_FILE, state: "git", sha256: sha(oldTest),
        mode: oldTestMode, commit: boundCommit, blob, executable: Boolean(oldTestMode & 0o100), representation: "raw" },
      { target: DIRECT_UNIT.target, owner: DIRECT_UNIT.owner, ownerFile: OWNED.file, state: "absent" },
    ]);
    const originalTest = originalFiles.entries.find(entry => entry.target === TEST.target);
    if (originalTest?.state !== "git") throw new Error("The actual old mixed TEST must retain its bound Git original");
    const expectOriginalTest = async () => {
      const bytes = data(await readArtifactOriginalBytes(project, CONVERTED, originalTest), "read the bound mixed TEST original");
      expect(Buffer.from(bytes)).toEqual(oldTest);
      expect(bytesUnder(path.join(project.metaRoot, "generation", CONVERTED, "originals"))).toEqual(new Map());
    };
    await expectOriginalTest();
    expect(fs.readFileSync(path.join(project.cwd, OWNED.target))).toEqual(oldCode);
    const generated = data(await Generation.readGenerationRecords(generationQuery), "real /2 generation records");
    expect(generated.check.passed, JSON.stringify(generated.check.issues)).toBe(true);
    expect(generated.receipts.filter(row => row.active)).toEqual(expect.arrayContaining([moduleReceipt, unitReceipt]));
    expectOriginalRecords(afterModule.ledger, generated.ledger);
    expect(generated.reuses).toContainEqual(originalReuse);
    const saved = receiptStorage();
    expect(await registerModule(moduleToken)).toEqual(moduleResult);
    expect(receiptStorage()).toEqual(saved);
    expect(data(await Generation.readGenerationRecords(generationQuery), "records after repeating the same token")).toEqual(generated);

    const envelope = JSON.parse(saved[0].toString("utf8")) as { state: {
      sourceDocuments: (Specs.DocumentSnapshot | Pick<Specs.DocumentSnapshot, "file" | "version" | "sha256">)[];
      sourceChunks: { id: string; file: string }[];
    } };
    expect(envelope).toMatchObject({ schema: "spec-migration/1", sourceEncoding: "document-references/1" });
    const references = data(readMigrationSourceReferences(envelope), "compact historical migration references");
    const oldPrd = oldBaseline.documents.find(document => document.file === PRD_FILE)!;
    expect(references).toContainEqual({ file: oldPrd.file, version: oldPrd.version, sha256: oldPrd.sha256 });
    const compactChunks = envelope.state.sourceChunks.filter(row => row.file === oldPrd.file);
    expect(compactChunks.map(row => row.id).sort()).toEqual(oldPrd.chunks.map(row => row.id).sort());
    for (const row of compactChunks) expect(row).not.toHaveProperty("content");
    const historicalPrdPath = path.join(path.dirname(project.docsRoot), "versions", VERSION, oldPrd.file);
    const oldPrdBytes = fs.readFileSync(historicalPrdPath);
    expect(oldPrdBytes).toEqual(Buffer.from(oldPrd.content, "utf8"));
    expect(sha(oldPrdBytes)).toBe(oldPrd.sha256);
    expect(oldPrdBytes.length).toBeGreaterThan(oldPrd.content.length);
    const complete = await snapshot(project, CONVERTED);
    const scope = { ids: [MODULE_TEST], files: [FSD_FILE] };
    const scoped = data(await readMutationSnapshot({ project, version, scope, expectedMutationRevision: complete.revision }),
      "scoped conversion after both receipts");
    expect(scoped.mutationRevision).toBe(complete.revision);
    expect(scoped.revision).toBe(complete.semantic.revision);
    expect(scoped.storageFingerprint).toBe(complete.storage.fingerprint);
    expect(scoped.historyFingerprint).toBe(data(hashHistory(complete.history), "complete conversion history fingerprint"));
    const restored = complete.semantic.migration!;
    expect(restored.sourceDocuments).toEqual(original.sourceDocuments);
    expect(restored.sourceChunks).toEqual(original.sourceChunks);
    expect(scoped.business.migration).toEqual(restored);
    expect(restored.expectedArtifacts).toEqual(expect.arrayContaining([
      { path: OWNED.target, sha256: sha(oldCode) }, { path: TEST.target, sha256: sha(moduleProgram) },
      { path: DIRECT_UNIT.target, sha256: sha(unitProgram) },
    ]));
    for (const range of oldPrd.chunks) {
      const chunk = restored.sourceChunks.find(row => row.id === range.id)!;
      const slice = oldPrdBytes.subarray(range.startByte, range.endByte);
      expect(Buffer.from(chunk.content, "utf8")).toEqual(slice);
      expect(sha(slice)).toBe(range.sha256);
    }

    const scopedMigration = scoped.business.migration;
    const disposition = scopedMigration?.dispositions.chunks.find(row => row.source_id === TEST.root);
    if (scopedMigration === undefined || disposition === undefined) throw new Error("Missing the accepted old TEST disposition");
    const revisedDisposition = { ...disposition, reason: "按原共享 TEST 的两份直接测试归属补充处置说明。" };
    const revisedMigration = { ...scopedMigration, dispositions: {
      ...scopedMigration.dispositions,
      chunks: scopedMigration.dispositions.chunks.map(row => row === disposition ? revisedDisposition : row),
    } };
    expect(scoped.migrationSourceReferences).toEqual(references);
    const ordinaryWrite = data(materializeIndexedSpecStorage({ before: scoped, after: {
      ...scoped, business: { ...scoped.business, migration: revisedMigration },
    } }), "propose an ordinary indexed migration write");
    expect(ordinaryWrite.writes.changes.map(change => change.path)).toEqual([complete.storage.layout.view.migrationPath]);
    const migrationWrite = ordinaryWrite.writes.changes[0]!;
    if (migrationWrite.action !== "write") throw new Error("Expected replacement bytes for the migration envelope");
    expect(migrationWrite.before).toEqual({ state: "loaded", sha256: sha(saved[0]) });
    const rewritten = JSON.parse(Buffer.from(migrationWrite.bytes).toString("utf8")) as typeof envelope;
    expect(rewritten).toMatchObject({ schema: "spec-migration/1", sourceEncoding: "document-references/1" });
    expect(data(readMigrationSourceReferences(rewritten), "rewritten historical references")).toEqual(references);
    expect(ordinaryWrite.after.migrationSourceReferences).toEqual(references);
    expect(rewritten.state.sourceDocuments).toEqual(envelope.state.sourceDocuments);
    expect(rewritten.state.sourceChunks).toEqual(envelope.state.sourceChunks);
    expect(data(decodeMigrationStorage(rewritten, original.sourceDocuments), "expand the proposed migration envelope"))
      .toEqual(revisedMigration);
    expect(receiptStorage()).toEqual(saved);

    const registered = data(await Generation.readGenerationRecords({ ...generationQuery, mode: "historical" }), "registered writes before source loss");
    fs.rmSync(historicalPrdPath);
    try {
      const missingOriginal = { ok: false, code: "SOURCE_MISSING", details: { effect: "none",
        issues: [expect.objectContaining({ file: oldPrd.file, field: "migration.sourceDocuments" })] } };
      const missingFull = await readMutationSnapshot(generationQuery);
      expect(missingFull, "full migration read with the historical PRD missing").toMatchObject(missingOriginal);
      const missingScoped = await readMutationSnapshot({ ...generationQuery, scope });
      expect(missingScoped, "scoped migration read with the historical PRD missing").toMatchObject(missingOriginal);
      await expect(registerModule(moduleToken), "public receipt with the required historical PRD missing").rejects.toMatchObject({
        code: "SOURCE_MISSING", details: { effect: "none", issues: [expect.objectContaining({ file: oldPrd.file })] },
      });
      expect(receiptStorage()).toEqual(saved);
      expect(data(await Generation.readGenerationRecords({ ...generationQuery, mode: "historical" }), "registered writes without source bytes"))
        .toEqual(registered);
    } finally { fs.writeFileSync(historicalPrdPath, oldPrdBytes); }
    expect((await snapshot(project, CONVERTED)).revision).toBe(complete.revision);

    const plan = await configure(project, false, CONVERTED);
    expect(plan.runs.map(row => [row.id, row.target, row.targetFile]).sort()).toEqual([
      [CONVERSION_MODULE_RUN, MODULE_TEST, TEST.target], [OWNED.run, DIRECT_UNIT.owner, DIRECT_UNIT.target], [TEST.run, MODULE_TEST, TEST.target],
    ].sort());
    const first = await expectPublicConfirmation(project, plan, previous.evidence);
    const priorConfirmation = data(await readFinalConfirmation({ project, version: CONVERTED }), "pre-reopen final result")!;
    const beforeReopen = (await snapshot(project, CONVERTED)).semantic;
    const ownedArtifactPath = path.join(project.cwd, OWNED.target);
    const beforeReopenMode = fs.statSync(ownedArtifactPath).mode;
    data(await reopenLayer({ project, layer: "tdd" }), "reopen the actual conversion");
    const afterUnlockEvents = executionEvents(project);
    const prematureMerge = await mergeVersion({ project, version: CONVERTED, accepted: true,
      confirmationToken: priorConfirmation.result.confirmationToken });
    expect(prematureMerge, "reopening invalidates the confirmation used by merge")
      .toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED", details: { effect: "none" } });
    expect(executionEvents(project)).toEqual(afterUnlockEvents);
    expect(data(await readFinalConfirmation({ project, version: CONVERTED }), "conversion reopened final result")).toBeNull();
    const reopened = (await snapshot(project, CONVERTED)).semantic;
    for (const field of ["graphSchema", "documents", "edges", "artifacts", "testCoverage"] as const) expect(reopened[field]).toEqual(beforeReopen[field]);
    expect(reopened.migration?.sourceEdges).toEqual(original.sourceEdges);
    expect(reopened.migration?.sourceTestCoverage).toEqual(original.sourceTestCoverage);
    await apply(project, "tdd", OWNED.file, noSpecEdits());
    // Reuse binds the migration observation consumed by confirmation, before that confirmation advances it.
    const reuseInput = (await snapshot(project, CONVERTED)).semantic.migration!;
    const sourceArtifact = reuseInput.artifacts.find(row => row.path === OWNED.target)!;
    const sourceChunk = reuseInput.sourceChunks.find(row => row.id === sourceArtifact.owner)!;
    const sourceDocument = reuseInput.sourceDocuments.find(row => row.file === sourceChunk.file &&
      row.chunks.some(range => range.id === sourceChunk.id))!;
    expect(sourceArtifact).toEqual({ path: OWNED.target, owner: OWNED.root, sha256: sha(oldCode) });
    expect(reuseInput.dispositions.artifacts.filter(row => row.source_path === OWNED.target)).toEqual([ordinary]);
    const expectedReuseOrigin = sha(interfaceReviewFacts.canonical({
      protocol: "ait-artifact-reuse-origin/1", baselineFingerprint: preflight.baselineFingerprint,
      observation: reuseInput.observation, sourceArtifact, disposition: ordinary,
      source: { chunk: sourceChunk.id, file: sourceChunk.file, sha256: sourceChunk.source.sha256,
        documentSha256: sourceDocument.sha256 },
    }));
    data(await confirmLayer({ project, layer: "tdd" }), "reconfirm unchanged /2 design");
    const afterReopen = data(await Generation.readGenerationRecords({ project, version: { kind: "version", id: CONVERTED } }), "requalified /2 generation records");
    expect(afterReopen.check.passed, JSON.stringify(afterReopen.check.issues)).toBe(true);
    expectOriginalRecords(generated.ledger, afterReopen.ledger);
    expect(afterReopen.receipts.filter(row => row.active)).toEqual(expect.arrayContaining([moduleReceipt, unitReceipt]));
    expect(afterReopen.reuses.find(row => row.id === originalReuse.id)).toEqual({ ...originalReuse, active: false });
    expect(afterReopen.ledger.activeIds).not.toContain(originalReuse.id);
    const activeReuses = afterReopen.reuses.filter(row => row.active && row.target === OWNED.target);
    expect(activeReuses).toHaveLength(1);
    const renewedReuse = activeReuses[0]!;
    expect(renewedReuse).toMatchObject({
      version: CONVERTED, owner: OWNED.root, ownerFile: OWNED.file, tdd: OWNED.file,
      target: OWNED.target, sourcePath: sourceArtifact.path, baselineFingerprint: preflight.baselineFingerprint,
      originFingerprint: expectedReuseOrigin, beforeSha256: sha(oldCode), artifactSha256: sha(oldCode),
    });
    expect(renewedReuse.id).not.toBe(originalReuse.id);
    expect(renewedReuse.designFingerprint).not.toBe(originalReuse.designFingerprint);
    expect(afterReopen.ledger.activeIds).toContain(renewedReuse.id);
    const currentRound = data(await readLayerWorkingState({ project, version: CONVERTED }), "reconfirmed conversion round")!;
    const renewedRecord = afterReopen.ledger.records.find(row => row.id === renewedReuse.id)!;
    expect(renewedRecord).toMatchObject({ kind: "generation", schema: "generation/1", version: CONVERTED,
      manifest: { fingerprint: renewedReuse.designFingerprint } });
    expect(renewedRecord.manifest.sources.filter(source => source.id === "generation-instance")).toEqual([
      { kind: "graph", id: "generation-instance", view: "current", projection: "record", version, state: "loaded",
        sha256: sha(JSON.stringify({ instanceId: currentRound.state.instanceId, tddEpoch: currentRound.state.epochs.tdd })) },
    ]);
    const renewedState = (await snapshot(project, CONVERTED)).semantic.migration?.artifactStates;
    expect(renewedState?.filter(row => row.sourcePath === OWNED.target)).toEqual([{
      sourcePath: OWNED.target, targetOwnerChunk: OWNED.root, action: "reuse", status: "verified",
      evidenceId: renewedReuse.id, beforeSha256: sha(oldCode), currentSha256: sha(oldCode),
    }]);
    expect(fs.readFileSync(ownedArtifactPath)).toEqual(oldCode);
    expect(fs.statSync(ownedArtifactPath).mode).toBe(beforeReopenMode);
    expect(data(await Generation.readVersionArtifacts({ project, version: CONVERTED }),
      "reconfirmed conversion preserves both original states")).toEqual(originalFiles);
    await expectOriginalTest();
    await expectPublicConfirmation(project, await configure(project, false, CONVERTED), [...previous.evidence, ...first.evidence]);
    const final = data(await readFinalConfirmation({ project, version: CONVERTED }), "reconfirmed /2 version");
    if (final === null) throw new Error("Reconfirmed /2 version has no saved confirmation to merge");
    const beforeMergeEvents = executionEvents(project);
    const merged = data(await mergeVersion({ project, version: CONVERTED, accepted: true,
      confirmationToken: final.result.confirmationToken }), "merge actual /2 version");
    expect(merged.binding).toMatchObject({ docsAnchor: CONVERTED, hostCommit: final.result.binding.hostCommit });
    expect(executionEvents(project)).toEqual(beforeMergeEvents);
    const promoted = data(await readMutationSnapshot({ project, version: baselineRef }), "promoted /2 graph").semantic;
    expect(promoted).toMatchObject({ graphSchema: "ait-specgraph/2", edges: design.edges, artifacts: design.artifacts, testCoverage: design.testCoverage });
    const historical = (await snapshot(project)).semantic;
    expect(historical).toMatchObject({ documents: formerVersion.documents, edges: formerVersion.edges,
      artifacts: formerVersion.artifacts, testCoverage: formerVersion.testCoverage });
    expect(historical.graphSchema).toBeUndefined();
    expect(fs.readFileSync(metadataPath)).toEqual(oldMetadata);
    expect(data(await Acceptance.readAcceptanceView({ project, version: VERSION, mode: "historical" }), "authentic historical shared TEST results"))
      .toMatchObject({ mode: "historical", evidence: previous.evidence, check: { passed: true } });
  }));

  it("qualifies old completion and result identities through reopen while each public confirmation executes every required run", { timeout: 300_000 }, async () => isolated(async () => {
    const fixture = await migrationFixture("module"), { project } = fixture;
    const plan = await configure(project), outcome = await run(project, plan);
    await expectRealExecution(project, plan, outcome, 0);
    const archived = await appendArchivedExecution(project, outcome.evidence.find(item => item.runId === OWNED.run)!);
    const generationBefore = data(await Generation.readGenerationRecords({ project, version: ref }), "original generation history");
    const acceptanceBefore = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "original TEST history");
    const originals = originalArtifactFiles(project), initialEvents = executionEvents(project);
    const beforeReopen = await snapshot(project);
    const retiredSource = beforeReopen.semantic.migration?.sourceChunks.find(item => item.id === RETIRED.root);
    if (retiredSource === undefined) throw new Error("Missing immutable retired TDD source");
    expect(beforeReopen.semantic.migration?.dispositions.chunks).toContainEqual(expect.objectContaining({
      source_id: RETIRED.root, before_hash: retiredSource.source.sha256, action: "retire", target_ids: [],
    }));
    expect(beforeReopen.semantic.retiring.some(slice => slice.obligations.some(item =>
      item.owner === RETIRED.root && item.target === RETIRED.target))).toBe(true);
    const actions = beforeReopen.history?.batches.flatMap(batch => batch.changes.decisions.map(decision => decision.action)) ?? [];
    expect(actions).toContain("add");
    expect(actions.every(action => action === "add" || action === "modify")).toBe(true);
    const beforeReopenView = data(await readVersionSnapshot({ project }), "current migration change history");
    expect(beforeReopenView.chunkStates.every(item => item.action === "add" || item.action === "modify")).toBe(true);
    await compatibleReopen(project);
    const inactiveGeneration = data(await Registry.readRecords({ project, version: VERSION, kind: "generation" }), "physically inactive history");
    expect(inactiveGeneration.activeIds).toEqual([]);
    expect(inactiveGeneration.invalidations).toEqual(expect.arrayContaining([expect.objectContaining({ reason: "Layer tdd was reopened." })]));
    const qualified = data(await Generation.readGenerationRecords({ project, version: ref }), "qualified actual unchanged completion");
    expect(qualified.check.passed, JSON.stringify(qualified.check.issues)).toBe(true);
    expect(qualified.reuses.filter(item => item.active).map(item => ({ id: item.id, target: item.target, tdd: item.tdd,
      artifactSha256: item.artifactSha256 })).sort((a, b) => a.target.localeCompare(b.target)))
      .toEqual([OWNED, UNOWNED, TEST].map(artifact => ({
        id: generationBefore.reuses.find(item => item.active && item.target === artifact.target)!.id,
        target: artifact.target, tdd: artifact.file, artifactSha256: sha(fixture.originals.get(artifact.target)!),
      })).sort((a, b) => a.target.localeCompare(b.target)));
    const deletion = qualified.receipts.find(item => item.artifactAction === "delete")!;
    const originalDeletion = generationBefore.receipts.find(item => item.artifactAction === "delete")!;
    expect(deletion).toEqual(originalDeletion);
    expect(qualified.ledger.activeIds).not.toContain(deletion.id);
    expect(fs.existsSync(path.join(project.cwd, RETIRED.target))).toBe(false);
    await retainTdds(project);
    data(await confirmLayer({ project, layer: "tdd" }), "normal TDD confirm after legacy invalidation");
    const facts = await currentFacts(project);
    expect(facts.generation.check.passed, JSON.stringify(facts.generation.check.issues)).toBe(true);
    expect(facts.records.check.passed, JSON.stringify(facts.records.check.issues)).toBe(true);
    for (const original of [...outcome.evidence, archived]) {
      expect(facts.records.evidence.find(item => item.id === original.id)).toMatchObject({
        id: original.id, runId: original.runId, target: original.target, status: "passed", startedAt: original.startedAt,
        finishedAt: original.finishedAt, exitCode: 0, logRef: original.logRef,
      });
    }
    expect(fs.existsSync(archived.logRef!)).toBe(false);
    expect(facts.records.ledger.activeIds).toEqual([]);
    expectOriginalRecords(generationBefore.ledger, facts.generation.ledger);
    expectOriginalRecords(acceptanceBefore, facts.records.ledger);
    expect(facts.generation.receipts.filter(item => item.artifactAction === "write")).toEqual([]);
    expect(facts.generation.receipts.filter(item => item.artifactAction === "delete").map(item => item.id)).toEqual([deletion.id]);
    expect(executionEvents(project)).toEqual(initialEvents);
    const ready = facts.currentPlan!;
    expect(ready.runs).toEqual(plan.runs);
    const actual = await expectPublicConfirmation(project, ready, [...outcome.evidence, archived]);
    const confirmed = data(await readFinalConfirmation({ project, version: VERSION }), "confirmed after current TEST execution")!;
    const eventsAfterConfirmation = executionEvents(project);
    data(await mergeVersion({ project, version: VERSION, accepted: true, confirmationToken: confirmed.result.confirmationToken }), "merge current TEST execution");
    const historical = data(await Acceptance.readAcceptanceView({ project, version: VERSION, mode: "historical" }), "merged version acceptance history");
    expect(historical).toMatchObject({ version: VERSION, mode: "historical", evidence: actual.evidence, check: { passed: true } });
    expect(executionEvents(project)).toEqual(eventsAfterConfirmation);
    expectOriginalRecords(acceptanceBefore, data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "preserved prior executions"));
    for (const [file, bytes] of originals) expect(fs.readFileSync(path.join(project.metaRoot, "generation", VERSION, file))).toEqual(bytes);
    for (const [file, bytes] of fixture.legacyBytes) expect(fs.readFileSync(file)).toEqual(bytes);

    const next = "v1.1";
    data(await openVersion({ project, version: next }), "ordinary nonmigration successor");
    await apply(project, "prd", PRD_FILE, noSpecEdits());
    data(await confirmLayer({ project, layer: "prd" }), "ordinary PRD confirm");
    await apply(project, "fsd", FSD_FILE, noSpecEdits());
    await confirmFsd(project, next);
    await retainTdds(project, next);
    data(await confirmLayer({ project, layer: "tdd" }), "ordinary TDD confirm");
    const nextRef = { kind: "version" as const, id: next };
    const ordinaryBefore = data(await Generation.readGenerationRecords({ project, version: nextRef }), "ordinary authentic reuse");
    expect(ordinaryBefore.reuses.filter(item => item.active)).toHaveLength(3);
    const successor = (await snapshot(project, next)).semantic;
    expect(data(await readVersionSnapshot({ project, version: next }), "ordinary empty-delta history").chunkStates).toEqual([]);
    expect(successor.migration).toBeUndefined();
    expect(successor.retiring).toEqual([]);
    expect(ordinaryBefore.receipts.filter(item => item.artifactAction === "delete")).toEqual([]);
    expect(data(await Generation.readVersionArtifacts({ project, version: next }), "ordinary reuse needs no original copies").entries).toEqual([]);
    const successorPlan = await configure(project, false, next);
    expect(executionEvents(project)).toEqual(eventsAfterConfirmation);
    const successorOutcome = await expectPublicConfirmation(project, successorPlan, [...outcome.evidence, archived, ...actual.evidence]);
    expectOriginalRecords(acceptanceBefore, data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "baseline execution payloads stay original"));

    const ownedBytes = fs.readFileSync(path.join(project.cwd, OWNED.target));
    const successorOwned = successorOutcome.evidence.find(item => item.runId === OWNED.run)!;
    fs.appendFileSync(path.join(project.cwd, OWNED.target), "\nexports.changedAfterMigration = true;\n");
    try {
      const changed = data(await Acceptance.readCurrentAcceptanceFacts({ project, version: next }), "changed bytes invalidate current TEST");
      expect(changed.generation.check.passed).toBe(false);
      expect(changed.records.check.passed).toBe(false);
      expect(changed.currentPlan?.runFingerprints.find(item => item.runId === OWNED.run)?.fingerprint).not.toBe(successorOwned.sourceFingerprint);
    } finally { fs.writeFileSync(path.join(project.cwd, OWNED.target), ownedBytes); }
    const eventsAfterSuccessor = executionEvents(project);
    await configure(project, false, next, OWNED.run);
    const changedCommand = data(await Acceptance.readCurrentAcceptanceFacts({ project, version: next }), "changed actual command invalidates its old TEST result");
    expect(changedCommand.records.check.passed).toBe(false);
    expect(changedCommand.records.evidence.find(item => item.id === successorOwned.id)?.status).toBe("stale");
    expect(changedCommand.currentPlan?.runFingerprints.find(item => item.runId === OWNED.run)?.fingerprint).not.toBe(successorOwned.sourceFingerprint);
    expect(executionEvents(project)).toEqual(eventsAfterSuccessor);
    data(await reopenLayer({ project, layer: "tdd" }), "ordinary TDD reopen");
    const ordinary = data(await Generation.readGenerationRecords({ project, version: nextRef }), "ordinary physically invalidated reuse");
    expect(ordinary.reuses.every(item => !item.active)).toBe(true);
    expect(ordinary.ledger.activeIds).toEqual([]);
    expect(ordinary.ledger.invalidations.some(event => event.reason === "Layer tdd was reopened.")).toBe(true);
  }));

  it("changes the same owned root and TEST into explicit regenerate without false FSD pending and requires the new real receipt", { timeout: 300_000 }, async () => isolated(async () => {
    const fixture = await migrationFixture("module", true), { project } = fixture;
    const previousPlan = await configure(project), outcome = await run(project, previousPlan);
    await expectRealExecution(project, previousPlan, outcome, 0);
    expect(outcome.evidence.map(item => item.runId).sort())
      .toEqual([TEST.run, OWNED.run, UNOWNED.run, "module_reopen", SIBLING.run, SIBLING.moduleRun].sort());
    await compatibleReopen(project); await retainTdds(project, VERSION, true);
    data(await confirmLayer({ project, layer: "tdd" }), "renew unchanged source results");
    const priorTestReuse = data(await Generation.readGenerationRecords({ project, version: ref }), "original TEST reuse before refinement")
      .reuses.find(item => item.active && item.tdd === TEST.file)!;
    expect(priorTestReuse).toBeDefined();
    data(await reopenLayer({ project, layer: "tdd" }), "reopen for actual file change");
    const before = await snapshot(project), document = before.semantic.documents.find(item => item.file === OWNED.file)!;
    const fsd = before.semantic.documents.find(item => item.file === FSD_FILE)!;
    const changes = noSpecEdits();
    changes.decisions = document.chunks.map(range => ({ id: range.id, action: "modify", before: { file: document.file, documentSha256: document.sha256, range },
      content: before.semantic.chunks.find(item => item.id === range.id)!.content + "\n同一原文件修正：新增revision=2，保留generateValue行为与原属主。\n", reason: "明确修正同路径实现及该文件TEST，保持父模块契约。" }));
    changes.migration = { protocol: "spec-migration/1", chunks: [], auxiliary_files: [], artifacts: [{ source_path: OWNED.target,
      before_sha256: sha(fixture.originals.get(OWNED.target)!), action: "regenerate", target_tdd_root: OWNED.root, reason: "同路径同属主真实重新生成。" }] };
    await apply(project, "tdd", OWNED.file, changes);
    const modified = await snapshot(project);
    expect(modified.semantic.documents.find(item => item.file === FSD_FILE)).toEqual(fsd);
    expect(modified.semantic.edges).toEqual(before.semantic.edges);
    expect(modified.semantic.artifacts).toEqual(before.semantic.artifacts);
    expect(modified.semantic.testCoverage).toEqual(before.semantic.testCoverage);
    expect(modified.semantic.interfaceExports).toEqual(before.semantic.interfaceExports);
    expect(modified.semantic.dependencyUses).toEqual(before.semantic.dependencyUses);
    const fsdIds = new Set(modified.semantic.chunks.filter(chunk => chunk.layer === "fsd").map(chunk => chunk.id));
    const pending = data(await readVersionSnapshot({ project }), "actual TDD refinement pending").pending;
    expect(pending.filter(issue => issue.file?.startsWith("fsd/") ||
      (issue.chunk !== undefined && fsdIds.has(issue.chunk)))).toEqual([]);
    const selectedSource = path.join(project.cwd, TEST.target);
    const selectedBytes = fs.readFileSync(selectedSource);
    fs.rmSync(selectedSource);
    try {
      expect(await reviewLayer({ project, layer: "tdd", request: REQUEST,
        scope: { kind: "tdd", file: TEST.file, parent: MODULE_TEST }, includeArtifactPaths: [TEST.target] }))
        .toMatchObject({ ok: false, code: "SOURCE_MISSING" });
    } finally { fs.writeFileSync(selectedSource, selectedBytes); }
    await retainTdds(project, VERSION, true);
    const acceptedCurrent = await snapshot(project);
    const acceptedRound = data(await readLayerWorkingState({ project, version: VERSION }), "real accepted TEST source round")!;
    const acceptedTests = acceptedRound.state.acceptedFiles.filter(item => item.layer === "tdd" && item.file === TEST.file);
    expect(acceptedTests).toHaveLength(1);
    const accepted = data(await readLayerSource({ project, version: VERSION, source: acceptedTests[0]!.source }), "actual selected TEST source");
    const sourceRecord = path.join(project.cwd, acceptedTests[0]!.source.path);
    const sourceRecordBytes = fs.readFileSync(sourceRecord);
    fs.rmSync(sourceRecord);
    try {
      expect(await readLayerSource({ project, version: VERSION, source: acceptedTests[0]!.source }, acceptedCurrent))
        .toMatchObject({ ok: false, code: "SOURCE_MISSING" });
    } finally { fs.writeFileSync(sourceRecord, sourceRecordBytes); }
    const siblingEdge = { src: MODULE_TEST, dst: SIBLING.root, rel: "details" };
    expect(acceptedCurrent.semantic.edges).toContainEqual(siblingEdge);
    expect(acceptedCurrent.semantic.documents.find(item => item.file === SIBLING.file)?.content).toContain(SIBLING_PRIVATE);
    expect(acceptedCurrent.semantic.testCoverage.find(item => item.test === MODULE_TEST)?.testTdds).toContain(SIBLING.file);
    expect(accepted.chunks.some(item => item.id === MODULE_TEST)).toBe(true);
    for (const artifact of [OWNED, UNOWNED]) {
      const requiredDocument = acceptedCurrent.semantic.documents.find(item => item.file === artifact.file)!;
      expect(accepted.documents.find(item => item.file === artifact.file)).toEqual(requiredDocument);
    }
    expect(accepted.artifacts.filter(item => item.target === TEST.target)).toEqual([
      { owner: TEST.root, tdd: TEST.file, target: TEST.target },
    ]);
    expect(accepted.chunks.filter(item => item.file === SIBLING.file)).toEqual([]);
    expect(accepted.documents.some(item => item.file === SIBLING.file || item.content.includes(SIBLING_PRIVATE))).toBe(false);
    expect(accepted.edges).not.toContainEqual(siblingEdge);
    data(await confirmLayer({ project, layer: "tdd" }), "changed file TDD confirmation");
    const renewedTestReuse = data(await Generation.readGenerationRecords({ project, version: ref }), "new TEST reuse from exact accepted closure")
      .reuses.find(item => item.active && item.tdd === TEST.file)!;
    expect(renewedTestReuse).toMatchObject({ target: TEST.target, artifactSha256: sha(fixture.originals.get(TEST.target)!) });
    expect(renewedTestReuse.id).not.toBe(priorTestReuse.id);
    expect(renewedTestReuse.designFingerprint).not.toBe(priorTestReuse.designFingerprint);
    const prepared = data(await prepareGeneration({ project, tdd: OWNED.file }), "same owner regenerated delivery");
    if (prepared.mode !== "prepare") throw new Error("Expected real write delivery");
    fs.writeFileSync(path.join(project.cwd, OWNED.target), implementation(2));
    const missing = data(await Generation.verifyGeneration({ project, version: ref, snapshot: (await snapshot(project)).semantic, changedFiles: [OWNED.target] }), "real change missing its receipt");
    expect(missing.passed).toBe(false);
    const beforeReceiptEvents = executionEvents(project);
    expect(await confirmVersion({ project, version: VERSION, accepted: true })).toMatchObject({ ok: false, code: "MIGRATION_INCOMPLETE" });
    expect(executionEvents(project)).toEqual(beforeReceiptEvents);
    expect(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: [UNOWNED.target] }))
      .toMatchObject({ ok: false, code: "GENERATION_INVALID" });
    const completed = data(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: [OWNED.target] }), "new actual write receipt");
    if (completed.mode !== "result") throw new Error("Expected actual receipt");
    expect(completed.receipt).toMatchObject({ artifactAction: "write", target: OWNED.target, artifactSha256: sha(implementation(2)), active: true });
    const generation = data(await Generation.readGenerationRecords({ project, version: ref }), "exact current target result");
    expect(generation.receipts.filter(item => item.active && item.artifactAction === "write").map(item => item.id)).toEqual([completed.receipt.id]);
    expect(generation.reuses.filter(item => item.active).map(item => item.target).sort()).toEqual([UNOWNED.target, TEST.target, SIBLING.target].sort());
    expect(generation.receipts.find(item => item.artifactAction === "delete")?.active).toBe(true);
    expect(fs.readFileSync(path.join(project.cwd, UNOWNED.target))).toEqual(fixture.originals.get(UNOWNED.target));
    const refreshed = await configure(project), facts = await currentFacts(project);
    const oldOwned = outcome.evidence.find(item => item.runId === OWNED.run)!;
    expect(facts.records.evidence.find(item => item.id === oldOwned.id)?.status).toBe("stale");
    expect(refreshed.runFingerprints.find(item => item.runId === OWNED.run)?.fingerprint).not.toBe(oldOwned.sourceFingerprint);
    const unchangedFileQuality = outcome.evidence.find(item => item.runId === TEST.run)!;
    expect(refreshed.runFingerprints.find(item => item.runId === TEST.run)?.fingerprint).toBe(unchangedFileQuality.sourceFingerprint);
    expect(facts.records.evidence.find(item => item.id === unchangedFileQuality.id)?.status).toBe("passed");
    await expectPublicConfirmation(project, refreshed, outcome.evidence);
    const final = data(await readFinalConfirmation({ project, version: VERSION }), "actual new receipt final confirmation")!.result;
    data(await mergeVersion({ project, version: VERSION, accepted: true, confirmationToken: final.confirmationToken }), "same owner regeneration merge");
  }));

  it("rejects changed artifacts, wrong TEST bindings and missing original sources while preserving historical payloads", { timeout: 300_000 }, async () => isolated(async () => {
    const fixture = await migrationFixture("module", false, { storeRetiredOriginal: true }), { project } = fixture;
    const plan = await configure(project), outcome = await run(project, plan);
    await expectRealExecution(project, plan, outcome, 0);
    await compatibleReopen(project);
    await retainTdds(project);
    data(await confirmLayer({ project, layer: "tdd" }), "qualified unchanged design");
    expect((await currentFacts(project)).records.check.passed).toBe(true);
    const raw = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "original results to retain");
    const original = outcome.evidence.find(item => item.runId === OWNED.run)!;
    const wrongTarget = outcome.evidence.map(item => item.id === original.id ? { ...item, target: TEST.root + ":TEST" } : item);
    expect(Acceptance.verifyAcceptance({ plan, evidence: wrongTarget, currentFingerprint: plan.fingerprint }))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    const wrongSource = outcome.evidence.map(item => item.id === original.id ? { ...item, sourceFingerprint: sha("another source") } : item);
    expect(data(Acceptance.verifyAcceptance({ plan, evidence: wrongSource, currentFingerprint: plan.fingerprint }), "wrong TEST source"))
      .toMatchObject({ passed: false, issues: expect.arrayContaining([expect.objectContaining({ code: "ACCEPTANCE_STALE" })]) });
    let facts: Awaited<ReturnType<typeof currentFacts>>;
    const owned = fs.readFileSync(path.join(project.cwd, OWNED.target)); fs.appendFileSync(path.join(project.cwd, OWNED.target), "\nexports.changed = true;\n");
    facts = await currentFacts(project); expect(facts.generation.check.passed).toBe(false); expect(facts.records.check.passed).toBe(false);
    fs.writeFileSync(path.join(project.cwd, OWNED.target), owned);
    const current = await snapshot(project), source = current.semantic.migration!.sourceDocuments.find(item => item.file === "tdd/[TDD]-owned") ??
      current.semantic.migration!.sourceDocuments.find(item => item.file.includes("[TDD]-owned"))!;
    const oldFile = [...fixture.legacyBytes.keys()].find(file => file.endsWith("[TDD]-owned.md"));
    expect(source).toBeDefined(); if (oldFile === undefined) throw new Error("Missing real immutable old TDD file");
    const sourceBytes = fs.readFileSync(oldFile); expect(sourceBytes).toEqual(Buffer.from(source.content, "utf8"));
    fs.rmSync(oldFile);
    try {
      // The current migration retains the complete original document, ranges,
      // hashes and graph. Removing an extra history copy does not remove that source.
      const retainedSource = data(await Generation.readGenerationRecords({ project, version: ref }), "complete migration source survives missing history copy");
      expect(retainedSource.check.passed, JSON.stringify(retainedSource.check.issues)).toBe(true);
      expect((await snapshot(project)).semantic.migration!.sourceDocuments.find(item => item.file === source.file)).toEqual(source);
    } finally { fs.writeFileSync(oldFile, sourceBytes); }
    const catalogPath = path.join(project.metaRoot, "generation", VERSION, "migration-sources.json"), catalogBytes = fs.readFileSync(catalogPath);
    const historyQuery = { project, version: ref, mode: "historical" as const };
    const registered = data(await Generation.readGenerationRecords(historyQuery), "genuine registered generation history");
    expect(registered.reuses).toContainEqual(expect.objectContaining({ target: UNOWNED.target }));
    expect(registered.receipts).toContainEqual(expect.objectContaining({ target: RETIRED.target, artifactAction: "delete" }));
    fs.rmSync(catalogPath);
    try {
      expect(data(await Generation.readGenerationRecords(historyQuery), "registered history without migration catalog")).toEqual(registered);
      expect(await Generation.readMigrationArtifactSource({ project, version: VERSION, path: UNOWNED.target }))
        .toMatchObject({ ok: false, code: "SOURCE_MISSING", details: { issues: [
          { file: expect.stringMatching(/\/migration-sources\.json$/) },
        ] } });
    } finally { fs.writeFileSync(catalogPath, catalogBytes); }
    // A restore proposal for the retired target reads its exact saved bytes.
    const savedOriginals = data(await Generation.readVersionArtifacts({ project, version: VERSION }), "real retirement original source");
    const retiredOriginal = savedOriginals.entries.find(item => item.target === RETIRED.target);
    if (retiredOriginal?.state !== "loaded") throw new Error("The retirement fixture requires an actual stored original");
    expect(retiredOriginal.bytesFile).toBe("originals/" + sha(RETIRED.target) + ".bin");
    const retiredBytesPath = path.resolve(project.metaRoot, "generation", VERSION, retiredOriginal.bytesFile);
    const relativeOriginal = path.relative(project.cwd, retiredBytesPath);
    expect(path.isAbsolute(relativeOriginal) || relativeOriginal === ".." || relativeOriginal.startsWith(".." + path.sep)).toBe(false);
    const retiredBytes = fs.readFileSync(retiredBytesPath); expect(sha(retiredBytes)).toBe(retiredOriginal.sha256);
    expect(retiredBytes).toEqual(fixture.originals.get(RETIRED.target));
    fs.rmSync(retiredBytesPath);
    try {
      expect(data(await Generation.readGenerationRecords(historyQuery), "registered deletion without restore bytes")).toEqual(registered);
      expect(await Generation.planArtifactRestore({ project, version: ref, targets: [RETIRED.target] }))
        .toMatchObject({ ok: false, code: "SOURCE_MISSING", details: { issues: [
          { file: relativeOriginal.split(path.sep).join("/") },
        ] } });
    } finally { fs.writeFileSync(retiredBytesPath, retiredBytes); }
    // Explicit negative historical fixture: an otherwise genuine original index
    // must not be accepted as belonging to another work instance.
    const originalIndex = path.join(project.metaRoot, "generation", VERSION, "originals.json");
    const indexBytes = fs.readFileSync(originalIndex), wrongInstance = JSON.parse(indexBytes.toString("utf8")) as { instanceId: string };
    const round = data(await readLayerWorkingState({ project, version: VERSION }), "actual original owner instance")!;
    expect(wrongInstance.instanceId).toBe(round.state.instanceId);
    wrongInstance.instanceId = randomUUID(); fs.writeFileSync(originalIndex, JSON.stringify(wrongInstance));
    try {
      expect(data(await Generation.readGenerationRecords(historyQuery), "registered history with unrelated original index identity"))
        .toEqual(registered);
      expect(await Generation.readVersionArtifacts({ project, version: VERSION }))
        .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    } finally { fs.writeFileSync(originalIndex, indexBytes); }
    await configure(project, true);
    const reconfigured = await currentFacts(project);
    expect(reconfigured.records.check.passed).toBe(false);
    expect(reconfigured.records.evidence.find(item => item.id === original.id)?.status).toBe("stale");
    await appendInvalidation(project, "acceptance", "Actual TEST input changed independently of reopening.");
    facts = await currentFacts(project); expect(facts.records.check.passed).toBe(false);
    expect(facts.records.evidence.find(item => item.id === original.id)?.status).toBe("stale");
    expectOriginalRecords(raw, facts.records.ledger);
    await appendInvalidation(project, "generation", "Artifact was independently reverted.");
    const generation = data(await Generation.readGenerationRecords({ project, version: ref }), "other invalidation cannot be ignored");
    expect(generation.check.passed).toBe(false); expect(generation.reuses.every(item => !item.active)).toBe(true);
    expect(await confirmVersion({ project, version: VERSION, accepted: true })).toMatchObject({ ok: false, code: "GENERATION_INVALID" });
  }));

  it("preserves real latest failed and not-run statuses across old administrative invalidation instead of reviving an earlier pass", { timeout: 300_000 }, async () => isolated(async () => {
    const { project } = await migrationFixture("module");
    const plan = await configure(project, true), first = await run(project, plan);
    await expectRealExecution(project, plan, first, 0);
    const passed = await expectPublicConfirmation(project, plan, first.evidence);
    const completed = data(await readFinalConfirmation({ project, version: VERSION }), "previous successful confirmation")!.result;
    const beforeFail = executionEvents(project).length;
    fs.writeFileSync(path.join(project.cwd, ".git/reopen-fail"), TEST.run);
    await expect(executeOperation(project.cwd, "version.confirm", { version: VERSION })).rejects.toMatchObject({ code: "ACCEPTANCE_FAILED" });
    expect(executionEvents(project).slice(beforeFail).map(event => event.run)).toEqual([TEST.run]);
    expect(data(await readFinalConfirmation({ project, version: VERSION }), "latest failure revokes old confirmation")).toBeNull();
    expect(await mergeVersion({ project, version: VERSION, accepted: true, confirmationToken: completed.confirmationToken }))
      .toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED" });
    const afterFailure = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "recent failed confirmation records");
    const priorIds = new Set([...first.evidence, ...passed.evidence].map(item => item.id));
    const failed = afterFailure.records.filter(item => !priorIds.has(item.id)).map(readPayload)
      .filter(({ schema }) => schema === "ait-acceptance-result/1").map(({ evidence }) => evidence);
    expect(failed.map(item => item.runId).sort()).toEqual(plan.runs.map(item => item.id).sort());
    expect(failed.find(item => item.runId === TEST.run)).toMatchObject({ status: "failed", exitCode: 1,
      startedAt: expect.any(String), finishedAt: expect.any(String), signal: null, logRef: null });
    for (const item of failed.filter(item => item.runId !== TEST.run)) {
      expect(item).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null });
    }
    fs.rmSync(path.join(project.cwd, ".git/reopen-fail")); await compatibleReopen(project);
    await retainTdds(project);
    data(await confirmLayer({ project, layer: "tdd" }), "design confirmation does not promote TEST results");
    const facts = await currentFacts(project); expect(facts.records.check.passed).toBe(false);
    for (const result of failed) expect(facts.records.evidence.find(item => item.id === result.id)?.status).toBe(result.status);
    const raw = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "actual failure payloads");
    expectOriginalRecords(afterFailure, raw);
    for (const result of failed) expect(readPayload(raw.records.find(item => item.id === result.id)!).evidence).toEqual(result);
    await expectPublicConfirmation(project, facts.currentPlan!, [...first.evidence, ...passed.evidence, ...failed]);
  }));

  it.each(["prd", "fsd"] as const)("keeps the existing migration %s reopen invalidation contract", { timeout: 300_000 }, async layer => isolated(async () => {
    const { project } = await migrationFixture("module");
    const outcome = await run(project, await configure(project));
    expect(outcome).toMatchObject({ ran: true, passed: true });
    const events = executionEvents(project);
    const reviews = data(await readInterfaceReviewRecords({ project, version: VERSION }), "accepted FSD review before upper reopen");
    expect(reviews.records.length).toBeGreaterThan(0);
    const acceptanceBefore = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "original upper-layer TEST results");
    const delivery = data(await prepareGeneration({ project, tdd: OWNED.file }), "write token before upper reopen");
    if (delivery.mode !== "prepare") throw new Error("Expected real preparation");
    const generationBefore = data(await Registry.readRecords({ project, version: VERSION, kind: "generation" }), "original upper-layer generation records");

    const reopened = data(await reopenLayer({ project, layer }), "ordinary upper-layer reopen");
    const reason = `Layer ${layer} was reopened.`;
    const records = data(await Registry.readRecords({ project, version: VERSION, kind: "generation" }), "upper-layer raw invalidation");
    expectOriginalRecords(generationBefore, records);
    expect(records.activeIds).toEqual([]);
    expect(records.invalidations).toContainEqual(expect.objectContaining({ reason, recordIds: expect.arrayContaining([delivery.delivery.record.id]) }));
    expect(await Generation.resolveGenerationToken({ project, generationToken: delivery.delivery.token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    const acceptanceAfter = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "upper-layer invalidated TEST history");
    expectOriginalRecords(acceptanceBefore, acceptanceAfter);
    expect(acceptanceAfter.invalidations).toContainEqual(expect.objectContaining({ reason }));
    expect(reopened.phase).toBe(layer + "-creating");
    expect(data(await readVersionSnapshot({ project }), "upper-layer phase").phase).toBe(layer + "-creating");
    expect(await confirmVersion({ project, version: VERSION, accepted: true })).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });

    const invalidatedReview = data(await Registry.readRecords({ project, version: VERSION, kind: "review" }), "physical review history after upper reopen");
    expect(invalidatedReview.activeIds).toEqual([]);
    expect(data(await readInterfaceReviewRecords({ project, version: VERSION }), "review in the reopened phase").records).toEqual([]);
    if (layer === "prd") {
      data(await confirmLayer({ project, layer: "prd" }), "reconfirm unchanged PRD");
      await apply(project, "fsd", FSD_FILE, noSpecEdits());
    }
    expect(data(await confirmLayer({ project, layer: "fsd" }), "requalify unchanged FSD review during confirmation"))
      .toMatchObject({ phase: "fsd-confirm", interfaceReview: { state: "valid" } });
    expect(data(await readInterfaceReviewRecords({ project, version: VERSION }), "original review after source requalification")).toEqual(reviews);
    expect(data(await Registry.readRecords({ project, version: VERSION, kind: "review" }), "preserved review ledger")).toEqual(invalidatedReview);
    expect(executionEvents(project)).toEqual(events);
  }));
});

describe("quality_migration_reopen_tests", () => {
  afterEach(cleanupMigrationReopenFixtures);

  it("retains real owned/unowned reuse and completed deletion on TDD reopen while expiring write tokens and final confirmation", { timeout: 300_000 }, async () => isolated(async () => {
    const fixture = await migrationFixture("quality"), { project } = fixture;
    const plan = await configure(project), outcome = await run(project, plan);
    await expectRealExecution(project, plan, outcome, 0);
    const actual = await expectPublicConfirmation(project, plan, outcome.evidence);
    const confirmed = data(await readFinalConfirmation({ project, version: VERSION }), "original actual final confirmation")!.result;
    const acceptanceBefore = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "original TEST results");
    const eventsBefore = executionEvents(project);
    const before = await snapshot(project), beforeGeneration = data(await Generation.readGenerationRecords({ project, version: ref }), "before reopen generation");
    const originals = data(await Generation.readVersionArtifacts({ project, version: VERSION }), "authentic artifact originals");
    expect(originals.entries.map(item => item.target)).toEqual([RETIRED.target]);
    const priorRound = data(await readLayerWorkingState({ project, version: VERSION }), "original current round")!;
    data(await reopenLayer({ project, layer: "tdd" }), "migration only unlock");
    const discussion = data(await reviewLayer({ project, layer: "tdd", request: REQUEST, scope: { kind: "tdd", file: OWNED.file, parent: RESPONSIBILITY } }), "write context in reopened epoch");
    await retainTdds(project);
    data(await confirmLayer({ project, layer: "tdd" }), "unchanged TDD reconfirm");
    const unchanged = await currentFacts(project);
    expect(unchanged.generation.check.passed, JSON.stringify(unchanged.generation.check.issues)).toBe(true);
    expect(unchanged.records.check.passed, JSON.stringify(unchanged.records.check.issues)).toBe(true);
    expect(unchanged.records.evidence).toEqual(expect.arrayContaining(actual.evidence));
    expectOriginalRecords(acceptanceBefore, unchanged.records.ledger);
    expect(executionEvents(project)).toEqual(eventsBefore);
    const prepared = data(await prepareGeneration({ project, tdd: OWNED.file }), "real prior-epoch write token");
    if (prepared.mode !== "prepare") throw new Error("Expected real preparation");
    const preparedOriginals = data(await Generation.readVersionArtifacts({ project, version: VERSION }), "actual write now saves its original");
    expect(preparedOriginals.entries.map(item => item.target).sort()).toEqual([OWNED.target, RETIRED.target].sort());
    expect(preparedOriginals.entries.find(item => item.target === RETIRED.target)).toEqual(originals.entries[0]);
    const writeOriginal = preparedOriginals.entries.find(item => item.target === OWNED.target);
    if (writeOriginal === undefined || writeOriginal.state === "absent") throw new Error("Write preparation must retain its real original bytes");
    expect(writeOriginal.sha256).toBe(sha(fixture.originals.get(OWNED.target)!));
    expect(Buffer.from(data(await readArtifactOriginalBytes(project, VERSION, writeOriginal), "read the prepared write original")))
      .toEqual(fixture.originals.get(OWNED.target));
    const originalFiles = originalArtifactFiles(project);
    data(await reopenLayer({ project, layer: "tdd" }), "second migration unlock");
    expect(await applyLayerDecision({ project, layer: "tdd", request: REQUEST, contextToken: discussion.contextToken,
      changes: noSpecEdits() })).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE" });
    expect(await Generation.resolveGenerationToken({ project, generationToken: prepared.delivery.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: [OWNED.target] }))
      .toMatchObject({ ok: false, code: "TDD_NOT_CONFIRMED", details: { effect: "none" } });
    const after = await snapshot(project), round = data(await readLayerWorkingState({ project, version: VERSION }), "new current epoch")!;
    expect(round.state.instanceId).toBe(priorRound.state.instanceId); expect(round.state.epochs.tdd).toBeGreaterThan(priorRound.state.epochs.tdd);
    for (const field of ["documents", "chunks", "edges", "artifacts", "testCoverage", "retiring"] as const) expect(after.semantic[field]).toEqual(before.semantic[field]);
    expect(data(await readVersionSnapshot({ project }), "reopened version")).toMatchObject({ phase: "tdd-creating", confirmationToken: null });
    expect(data(await readFinalConfirmation({ project, version: VERSION }), "reopen removes final confirmation")).toBeNull();
    expect(await mergeVersion({ project, version: VERSION, accepted: true, confirmationToken: confirmed.confirmationToken }))
      .toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED" });
    expect(data(await Generation.readVersionArtifacts({ project, version: VERSION }), "preserved selected originals")).toEqual(preparedOriginals);
    for (const [file, bytes] of originalFiles) expect(fs.readFileSync(path.join(project.metaRoot, "generation", VERSION, file))).toEqual(bytes);
    expect(fs.existsSync(path.join(project.cwd, RETIRED.target))).toBe(false);
    for (const target of [OWNED.target, UNOWNED.target, TEST.target]) expect(fs.readFileSync(path.join(project.cwd, target))).toEqual(fixture.originals.get(target));
    expectOriginalRecords(beforeGeneration.ledger, data(await Registry.readRecords({ project, version: VERSION, kind: "generation" }), "preserved raw generation"));
    expectOriginalRecords(acceptanceBefore, data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "preserved raw TEST results"));
    expect(executionEvents(project)).toEqual(eventsBefore);
    for (const [file, bytes] of fixture.legacyBytes) expect(fs.readFileSync(file)).toEqual(bytes);
  }));
});
}

// Version readview module cases
{
const fs = fsForGovernance;

const os = osForGovernance;

const path = pathForGovernance;

const SOURCE_ROOT = fileURLToPath(new URL("..", import.meta.url));

const TEMP = path.resolve(os.tmpdir());

const owned = new Set<string>();

const retained = new Set<string>();

const activeChildren = new Set<ReturnType<typeof spawn>>();

const VERSION = "v1.0";

function hash(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }

function data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}

function tree(root: string): [string, string][] {
  const values: [string, string][] = [];
  const visit = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(current, entry.name), relative = path.relative(root, absolute).replace(/\\/g, "/");
      if (entry.isSymbolicLink()) values.push([relative, "link:" + fs.readlinkSync(absolute)]);
      else if (entry.isDirectory()) { values.push([relative + "/", "directory"]); visit(absolute); }
      else values.push([relative, hash(fs.readFileSync(absolute))]);
    }
  };
  visit(root); return values;
}

async function fixture<T>(work: (input: { root: string; home: string; project: Protocol.ProjectContext }) => Promise<T>): Promise<T> {
  const root = fs.mkdtempSync(path.join(TEMP, "ait-readview-project-")), home = fs.mkdtempSync(path.join(TEMP, "ait-readview-home-"));
  owned.add(root); owned.add(home);
  const overrides: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_AUTHOR_NAME: "readview", GIT_AUTHOR_EMAIL: "readview@example.invalid",
    GIT_COMMITTER_NAME: "readview", GIT_COMMITTER_EMAIL: "readview@example.invalid" };
  const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_CONFIG_PARAMETERS"];
  const previous = new Map([...Object.keys(overrides), ...cleared].map((key) => [key, process.env[key]]));
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof os, homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home);
  syncBuiltinESMExports(); Object.assign(process.env, overrides); for (const key of cleared) delete process.env[key];
  try {
    const initialized = data(await initializeProject({ cwd: root, name: "readview_fixture", entrypoint: { nodePath: process.execPath,
      binPath: fileURLToPath(new URL("../dist/src/bin.js", import.meta.url)) } }), "actual readview project initialization");
    return await work({ root, home, project: initialized.context });
  } catch (error) { retained.add(root); retained.add(home); console.error(JSON.stringify({ retainedReadviewFixtures: [root, home] })); throw error; }
  finally {
    homeSpy.mockRestore(); syncBuiltinESMExports(); for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

function useOriginalGraph(project: Protocol.ProjectContext): void {
  // Supply the original, empty graph envelope before exercising the public lifecycle.
  const graph = data(encodeIndexedGraph({
    nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
  }), "encode the original empty graph");
  fs.writeFileSync(path.join(project.metaRoot, "specgraph.yaml"), graph);
}

const READVIEW_FLOW_PLANNER = String.raw`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
const prd='[PRD]-product',root='[FSD]-product',leaf='[FSD]-product-engine';
const rootTest='[TDD]-product_root_tests',leafTest='[TDD]-product_leaf_tests',greet='[TDD]-product_greeting',obsolete='[TDD]-product_obsolete';
const fileOf=id=>(id.startsWith('[PRD]')?'prd/':id.startsWith('[FSD]')?'fsd/':'tdd/')+id+'.md';
const targets={[rootTest]:'tests/root_module.test.mjs',[leafTest]:'tests/leaf_module.test.mjs',[greet]:'src/greeting.mjs',[obsolete]:'src/obsolete.mjs'};
function graph(){return {nodes:{set:[],remove:[]},add:[],remove:[],artifacts:{set:[],remove:[]},tests:{set:[],remove:[]},interfaces:{set:[],remove:[]},uses:{set:[],remove:[]}};}
function node(id,file,layer,parent,role){return {id,file,layer,containing_chunk:parent,role};}
function spec(id,title,text,fsd=false){return '<!-- @id:'+id+' -->\n## '+title+'\n'+text+'\n'+(fsd?'### 对外接口\n':'');}
function testCriteria(id){
  const owner=id.replace(/:TEST$/,''),isRoot=owner===root||owner===rootTest,isLeaf=owner===leaf||owner===leafTest;
  if(owner===greet)return '1. WHEN greet("Ada") is called THEN assert the exact current greeting, its string result, and the final exclamation suffix.\n2. WHEN a number, "closed", or "resume" is supplied THEN assert USAGE_ERROR, PHASE_NOT_OPEN, or RECOVERY_PENDING respectively; no success value is substituted.\n3. Run unit_greeting from the independent leaf test artifact against this one implementation file.';
  if(owner===obsolete)return '1. WHEN oldGreeting("Ada") is called in the initial product THEN assert "old Ada" and the unique oldGreeting export.\n2. WHEN invalid type, closed state, or pending request is supplied THEN assert the exact USAGE_ERROR, PHASE_NOT_OPEN, or RECOVERY_PENDING code.\n3. The unmodified src/obsolete.mjs remains available to its unit case across iterations.';
  if(isRoot||isLeaf)return '1. Execute '+(isRoot?'quality_root':'quality_leaf')+' in its own filtered Node test process; assert the shared assertion helpers accept matching exports/error codes and reject a missing/extra export, a missing throw, or a wrong code.\n2. Execute '+(isRoot?'module_root and module_root_independent':'module_leaf and unit_greeting')+' as separate required runs against the real greeting implementation; assert exact success and all three rejection boundaries.\n3. '+'Execute the real oldGreeting compatibility checks; leaf unit_obsolete independently exercises its one-file contract. For greet("Ada"), require '+(round===1?'Hello, Ada!':'Welcome, Ada!')+'.'+'\n4. A child module passing does not substitute for this module process; the root independent case repeats the public contract and verifies calls leave the real source bytes unchanged.';
  throw Error('Unknown TEST contract '+id);
}
function tdd(id,title,target){const fence=String.fromCharCode(96).repeat(3),owner=id.replace(/:TEST$/,'');return spec(id,title,id.endsWith(':TEST')?testCriteria(id):'The only output is '+target+'. '+(owner===greet?'Export greet(name: string): string with exact '+(round===1?'Hello, ':'Welcome, ')+'name! output and USAGE_ERROR / PHASE_NOT_OPEN / RECOVERY_PENDING rejection.':owner===obsolete?'Export oldGreeting(name: string): string; successful Ada returns old Ada; reject invalid type, closed and resume with USAGE_ERROR / PHASE_NOT_OPEN / RECOVERY_PENDING.':'Generate real named quality, module and contract test cases, using the shared export/error assertion helpers and exact per-run collection filters. No business success is stubbed.')+'\n'+fence+'yaml\ntarget_file: '+target+'\n'+fence);}
function requirement(id,title){return spec(id,title,'**用户故事:** 作为调用者，我希望获得可验证的问候与持续改进，以便在迭代中保留需求身份。\n#### 验收标准\n1. WHEN 输入名称 Ada THEN 系统 SHALL 返回约定问候并保留可诊断拒绝边界。');}
function fsd(id,title,api=''){const text=id.endsWith(':TEST')?testCriteria(id):'This module owns its declared exports and exact success/rejection contract; tests run in independent module and unit processes.';return spec(id,title,text,true)+api+'\n';}
function fixtureInterface(api){
  assert.ok(api==='greet'||api==='oldGreeting');const old=api==='oldGreeting',module=old?'obsolete':'greeting',prefix=old?'old ':round===1?'Hello, ':'Welcome, ',suffix=old?'':'!',success=prefix+'Ada'+suffix;
  const rejected=(name,message,code)=>JSON.stringify({settled:'rejected',error:{name,message,code}});
  return [
    '#### '+api+'(name)',
    '| 项目 | 本接口契约 |','| --- | --- |',
    '| 入口与环境 | Node.js >=22 的同步 ES module 命名导出 '+api+'；制品为 src/'+module+'.mjs；测试从 tests/ 以 import { '+api+' } from "../src/'+module+'.mjs" 获取，项目根调用方用 "./src/'+module+'.mjs"。无第三方依赖、全局初始化、连接或释放步骤；先完成本版本 TDD、codegen 与真实 receipt，才消费该文件。 |',
    '| 签名 | export function '+api+'(name: string): string; 直接调用并同步返回，不是 Promise、工厂或结果信封。 |',
    '| 输入 | name 是必填 string，无默认值；省略/undefined、null、number、boolean、array 和 object 都以 typeof name !== "string" 拒绝。空串合法；字符串除 "closed" 和 "resume" 两个精确哨兵外均按原值保留，不 trim、不限制长度或字符，也不解析 ID、路径、URL 或凭证。 |',
    '| 类型 | 唯一参数为 JavaScript string，成功值为 string；失败同步抛出 Error 或 TypeError，稳定 code 为 Error 实例的 string 属性，另有标准 name/message。无回调、嵌套对象、联合返回或隐藏依赖类型。 |',
    '| 结果 | 成功精确等于 '+JSON.stringify(prefix)+' + name + '+JSON.stringify(suffix)+'；例如 '+api+'("Ada") 返回 '+JSON.stringify(success)+'，'+api+'("") 返回 '+JSON.stringify(prefix+suffix)+'。此返回只证明本次函数求值，不能证明 AIT 生成、receipt 或完整验收通过。 |',
    '| 非法输入 | typeof name !== "string" 时抛 TypeError，message="string required"，code="USAGE_ERROR"；先于任何字符串哨兵判断；例如 '+api+'(42)。 |',
    '| 状态边界 | name 精确等于 "closed" 时抛 Error，message="closed"，code="PHASE_NOT_OPEN"；这是此夹具的输入哨兵，不读取或改变 AIT phase 或任何持久状态。 |',
    '| 失败恢复 | name 精确等于 "resume" 时抛 Error，message="pending"，code="RECOVERY_PENDING"；调用方捕获后停止本次函数调用，不自动重试或换身份；相同参数重复仍抛同码，没有隐藏任务可续办。该函数不接收 mutationId/contextToken，不用此错误伪造 AIT 事务恢复。 |',
    '| 状态顺序 | 在声明制品实际存在后 import，再以所选字符串调用；每次求值独立且不改变状态。成功后可继续另一次调用；抛错不会产生成功值。AIT 的 PRD/FSD/TDD 确认、生成回执、真实验收和 merge 仍逐步由公共 API 完成，函数调用不能代替它们。 |',
    '| 副作用 | 函数不写文件、图或配置，不启动进程或 Git，不访问网络/远端，不修改入参或共享状态；成功和三个抛错分支均无外部效果，因此无需补偿或持久恢复记录。 |',
    '| 重复与并发 | 同参数同版本得到同返回或同错误；多个调用互不影响，没有 callback、进度事件、取消、超时或重入写入。同项目 AIT 写调用仍由宿主串行 await，不能把纯函数可并发推广为 AIT 多写安全。 |',
    '| 版本与载体 | '+(old?'旧版问候按原 obsolete TDD 承接，后续版本继续通过同一出口返回相同值。':'初始 round=1 使用 "Hello, " 前缀；后续本夹具演进版本使用 "Welcome, "；最终 "!" 与参数规则不变。')+' 这是 Node 内存函数接口，无 CLI、文件结果、取消参数或自动兼容回退。 |',
    '| 完整走查 | 先 import 上述真实模块；try 调用 '+api+'("Ada") 并比较上表精确字符串；再分别调用 42、"closed"、"resume" 并在 catch 中检查 error.code；失败分支停止该次调用，后续独立合法参数可重新求值。以下每行是可直接构造的 input JSON 和期望 JSON。 |',
    '| 场景 | input JSON | expected JSON | 后续 |','| --- | --- | --- | --- |',
    '| success | "Ada" | '+JSON.stringify(success)+' | 比较精确字符串后继续独立调用。 |',
    '| invalid_input | 42 | '+rejected('TypeError','string required','USAGE_ERROR')+' | catch 后停止本次调用。 |',
    '| state_boundary | "closed" | '+rejected('Error','closed','PHASE_NOT_OPEN')+' | catch 后停止本次调用，不改变阶段。 |',
    '| failure_recovery | "resume" | '+rejected('Error','pending','RECOVERY_PENDING')+' | catch 后停止本次调用，不自动重试。 |',
    '| compatibility | "Ada" | '+JSON.stringify(success)+' | 依据本版本制品契约比较，不静默改用另一版本。 |',
  ].join('\n')+'\n';
}
function reviewFixtureInterfaces(context){
  const rules=[
    ['D19.01','入口与环境',['Node.js >=22','import {','无第三方依赖','receipt']],
    ['D19.02','输入',['必填 string','无默认值','null','空串合法','"closed"']],
    ['D19.03','类型',['JavaScript string','Error 或 TypeError','name/message','无回调']],
    ['D19.04','结果',['成功精确等于','返回','不能证明 AIT']],
    ['D19.05','非法输入',['TypeError','message="string required"','code="USAGE_ERROR"']],
    ['D19.06','状态顺序',['每次求值独立','抛错不会产生成功值','公共 API']],
    ['D19.07','副作用',['不写文件','不启动进程','均无外部效果']],
    ['D19.08','失败恢复',['"resume"','RECOVERY_PENDING','不自动重试或换身份','相同参数重复']],
    ['D19.09','完整走查',['先 import','"Ada"','42','"closed"','"resume"','error.code']],
    ['D19.10','重复与并发',['互不影响','没有 callback','宿主串行 await']],
    ['D19.11','版本与载体',['Node 内存函数接口','无 CLI','自动兼容回退']],
    ['D19.12','完整走查',['input JSON','期望 JSON','失败分支停止']],
  ];
  return {protocol:'interface-review/1',mutationId:nextId(),requestFingerprint:context.request_fingerprint,reviewer:{kind:'model',identity:'actual-docs-consumer'},items:context.targets.map(target=>{
    const candidates=context.sources.filter(source=>source.chunk_id===target.target_chunk&&source.content.includes('export function')).sort((a,b)=>a.content.length-b.content.length),source=candidates[0];assert.ok(source);
    assert.equal(createHash('sha256').update(source.content).digest('hex'),source.hash);const lines=source.content.split('\n'),api=/export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];assert.ok(api);
    const anchor=index=>({sourceId:source.source_id,startLine:index+1,endLine:index+1});
    const row=label=>lines.findIndex(line=>line.startsWith('| '+label+' |'));
    const scenarioRows=new Map();for(const kind of ['success','invalid_input','state_boundary','failure_recovery','compatibility']){const index=row(kind);if(index>=0){const parts=lines[index].split('|').map(value=>value.trim());try{scenarioRows.set(kind,{index,input:JSON.parse(parts[2]),expected:JSON.parse(parts[3]),continuation:parts[4]});}catch{ /* malformed public examples remain blocked */ }}}
    const expectedLines=fixtureInterface(api).split('\n');
    const checks=target.criteria.map(criterion=>{const rule=rules.find(item=>item[0]===criterion);assert.ok(rule);const labels=[rule[1],...(criterion==='D19.05'?['状态边界','失败恢复']:[]),...(criterion==='D19.12'?target.required_scenario_kinds:[])],indexes=labels.map(row),index=indexes[0],text=index<0?'':lines[index],examples=criterion!=='D19.12'||target.required_scenario_kinds.every(kind=>scenarioRows.has(kind)),supported=indexes.every((value,i)=>value>=0&&lines[value]===expectedLines.find(line=>line.startsWith('| '+labels[i]+' |')))&&rule[2].every(value=>text.includes(value))&&examples;
      return {criterion,verdict:supported?'supported':'blocked',rationale:supported?'逐行核对本接口的'+rule[1]+'具体契约及适用分支；精确值与本夹具已声明的程序/TEST预期一致。':'当前接口缺少或不完整：'+rule[1]+'；禁止从实现、宿主记忆或别的 chunk 补为通过。',anchors:indexes.filter(value=>value>=0).map(anchor)};});
    const scenarios=target.required_scenario_kinds.flatMap((kind,index)=>{const found=scenarioRows.get(kind);return found===undefined?[]:[{id:kind+'_'+index,kind,api,inputJson:JSON.stringify(found.input),expectedResultJson:JSON.stringify(found.expected),continuation:found.continuation,basis:[anchor(found.index)]}];});
    return {targetChunk:target.target_chunk,sourceFingerprint:target.source_fingerprint,checks,scenarios};
  })};
}
function moduleBinding(which,units,previous){const isRoot=which===root,owner=isRoot?rootTest:leafTest;return {test_chunk:which+':TEST',kind:'module',test_tdd_roots:previous?.test_tdd_roots??[owner],subjects:isRoot?[root+':engine']:[leaf+':greeting',leaf+':obsolete'],child_tests:isRoot?[leaf+':TEST']:[],unit_targets:units,runs:previous?.runs??(isRoot?[{id:'module_root',test_tdd_root:owner,scenario_chunk:owner+':TEST'},{id:'module_root_independent',test_tdd_root:owner,scenario_chunk:owner+':TEST'}]:[{id:'module_leaf',test_tdd_root:owner,scenario_chunk:owner+':TEST'}])};}
function unitBinding(owner,testRoot,run){return {test_chunk:owner+':TEST',kind:'unit',subjects:[owner],test_tdd_roots:[testRoot],child_tests:[],unit_targets:[],runs:[{id:run,test_tdd_root:testRoot,scenario_chunk:null}]};}
let round=1;
const nextId=()=>randomUUID().replaceAll('-','_');
function graphFacts(graph){
  assert.ok(Array.isArray(graph.specs)&&Array.isArray(graph.edges),'Read the actual public graph projection');
  const facts=new Map(),uris=new Map();for(const entry of graph.specs){assert.equal(entry.metadata.source,'spec-evolution/1');assert.ok(!facts.has(entry.chunk_id));assert.equal(typeof entry.metadata.role,'string');assert.ok(entry.metadata.containingChunk===null||typeof entry.metadata.containingChunk==='string');facts.set(entry.chunk_id,{id:entry.chunk_id,file:entry.file,layer:entry.type,containing_chunk:entry.metadata.containingChunk,role:entry.metadata.role});uris.set(entry.uri,entry.chunk_id);}
  const edges=graph.edges.map(edge=>{assert.ok(uris.has(edge.src)&&uris.has(edge.dst));return {src:uris.get(edge.src),dst:uris.get(edge.dst),rel:edge.rel};});
  const tests=graph.specs.filter(entry=>entry.metadata.test_coverage!==undefined).map(entry=>{const value=entry.metadata.test_coverage;const rootFor=file=>{const roots=[...facts.values()].filter(fact=>fact.file===file&&fact.role==='root');assert.equal(roots.length,1);return roots[0].id};return {test_chunk:value.test,kind:value.kind,test_tdd_roots:value.testTdds.map(rootFor),subjects:value.subjects,child_tests:value.childTests,unit_targets:value.unitTargets,runs:value.requiredRuns.map(run=>({id:run.id,test_tdd_root:rootFor(run.testTdd),scenario_chunk:run.scenario}))};});
  const artifacts=graph.specs.filter(entry=>entry.metadata.artifact_binding!==undefined).map(entry=>{const value=entry.metadata.artifact_binding;return {tdd_root:value.owner,target_file:value.target}});
  return {facts,edges,tests,artifacts};
}
function canonicalFact(value){if(Array.isArray(value))return '['+value.map(canonicalFact).join(',')+']';if(value!==null&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonicalFact(value[key])).join(',')+'}';return JSON.stringify(value);}
function canonicalCoverage(value){return canonicalFact({...value,test_tdd_roots:[...value.test_tdd_roots].sort(),subjects:[...value.subjects].sort(),child_tests:[...value.child_tests].sort(),unit_targets:[...value.unit_targets].sort(),runs:[...value.runs].sort((a,b)=>a.id.localeCompare(b.id))});}
function selectedTddInput(task,actualGraph){
  const actual=graphFacts(actualGraph),current=actual.facts.get(task.id);
  assert.ok(!(actualGraph.pending_origins??[]).some(origin=>origin.root_id===task.id),'Ordinary sparse writes preserve current ownership');
  if(current!==undefined){assert.equal(current.layer,'tdd');assert.equal(current.role,'root');const parents=actual.edges.filter(edge=>edge.rel==='details'&&edge.dst===task.id);assert.equal(parents.length,1);return {intent:{id:task.id,file:current.file,parent:parents[0].src},origin:null,deleting:false};}

  return {intent:{id:task.id,...(task.parent===undefined?{}:{parent:task.parent})},origin:null,deleting:false};
}
function draft(context,actualGraph,moduleTest){
  const c=context.evolution,f=c.scope.file,delta=graph(),wanted=[],actual=graphFacts(actualGraph);
  const put=(id,content,parent,role)=>wanted.push({id,content,fact:node(id,f,c.scope.layer,parent,role)});
  const required=new Map(c.required_decisions.map(item=>[item.id,item]));
  if(moduleTest!==undefined){
    assert.equal(c.scope.layer,'fsd');
    assert.equal(moduleTest,c.scope.root_id+':TEST');
    assert.equal(required.has(moduleTest),false,'The module TEST has no independent confirmed-source obligation');
  }
  const addEdge=(src,dst,rel)=>{if(!actual.edges.some(edge=>edge.src===src&&edge.dst===dst&&edge.rel===rel))delta.add.push({src,dst,rel});};
  if(c.scope.layer==='prd'){
    put(prd,spec(prd,'完整产品规划','明确一份PRD、持续演进、模块和逐文件测试目标。'),null,'root');
    put(prd+':greeting',requirement(prd+':greeting',round===1?'可验证问候':'保留原身份的问候改进'),prd,'responsibility');
    put(prd+':obsolete',requirement(prd+':obsolete','保留旧版问候能力'),prd,'responsibility');
    if(round!==1)put(prd+':suffix',requirement(prd+':suffix','新增但复用原模块的能力'),prd,'responsibility');
  }else if(c.scope.layer==='fsd'){
    const isRoot=f===fileOf(root),owner=isRoot?root:leaf;
    put(owner,fsd(owner,isRoot?'根模块':'问候子模块'),null,'root');
    if(isRoot){
      put(root+':engine',fsd(root+':engine','问候边界',fixtureInterface('greet')),root,'responsibility');
      addEdge(prd,root,'derives');addEdge(prd+':greeting',root+':engine','derives');addEdge(prd+':obsolete',root+':engine','derives');
      if(round!==1)addEdge(prd+':suffix',root+':engine','derives');
    }else{
      put(leaf+':greeting',fsd(leaf+':greeting','可复用问候',fixtureInterface('greet')),leaf,'responsibility');
      put(leaf+':obsolete',fsd(leaf+':obsolete','保留旧版问候',fixtureInterface('oldGreeting')),leaf,'responsibility');
      addEdge(root+':engine',leaf,'decomposes');
    }
    put(owner+':TEST',fsd(owner+':TEST','完整模块TEST'),owner,'test');
  }else{
    const owner=c.scope.root_id;
    put(owner,tdd(owner,'唯一制品设计',targets[owner]),null,'root');
    put(owner+':TEST',tdd(owner+':TEST','文件级单元TEST',targets[owner]),owner,'test');
    const parent=owner===rootTest?root+':TEST':owner===leafTest?leaf+':TEST':owner===greet?leaf+':greeting':leaf+':obsolete';
    addEdge(parent,owner,'details');
    if(!actual.facts.has(owner)){
      delta.artifacts.set.push({tdd_root:owner,target_file:targets[owner]});
      if(owner===rootTest||owner===leafTest){
        delta.tests.set.push(unitBinding(owner,owner,owner===rootTest?'quality_root':'quality_leaf'));
        const module=owner===rootTest?root:leaf,previous=actual.tests.find(test=>test.test_chunk===module+':TEST');
        delta.tests.set.push(moduleBinding(module,previous?.unit_targets??[],previous));
      }else{
        delta.tests.set.push(unitBinding(owner,leafTest,owner===greet?'unit_greeting':'unit_obsolete'));
        const previous=actual.tests.find(test=>test.test_chunk===leaf+':TEST');
        delta.tests.set.push(moduleBinding(leaf,[...new Set([...(previous?.unit_targets??[]),owner+':TEST'])],previous));
      }
    }else{
      assert.deepEqual(actual.artifacts.filter(binding=>binding.tdd_root===owner),
        [{tdd_root:owner,target_file:targets[owner]}],'Current TDD retains its actual one-file binding');
    }
  }
  assert.ok(c.required_decisions.every(item=>wanted.some(value=>value.id===item.id)),'The fixture considers each discussed current chunk');
  const decisions=[];
  let after=null;
  for(const {id,content,fact} of wanted){
    const previous=after;
    after=id;
    const current=actual.facts.get(id),selection=required.get(id);
    if(current===undefined){
      assert.equal(selection,undefined,'A new chunk cannot have a current decision hash');
      assert.notEqual(id,moduleTest,'An accompanying module TEST must already exist');
      decisions.push({id,action:'add',reason:'确属缺少的新规划块',content,placement:{file:f,after_chunk:previous}});
      delta.nodes.set.push(fact);
      continue;
    }
    assert.deepEqual(current,fact,'An existing chunk preserves its authoritative identity and placement');
    if(selection===undefined&&id!==moduleTest)continue;
    const candidates=new Map(),marker='<!-- @id:'+id+' -->\n';
    for(const source of c.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===f)){
      const start=source.content.indexOf(marker);
      if(start<0)continue;
      const next=source.content.indexOf('\n<!-- @id:',start+marker.length),raw=source.content.slice(start,next<0?undefined:next+1);
      const hash=createHash('sha256').update(raw).digest('hex');
      const matchesIncludedTest=id===moduleTest&&(
        (source.id===id&&source.hash===hash)||
        source.covered_chunks.some(chunk=>chunk.id===id&&chunk.file===f&&chunk.hash===hash));
      if(selection?.before_hash===hash||matchesIncludedTest)candidates.set(hash,raw);
    }
    assert.equal(candidates.size,1,'Expected full exact current chunk bytes for '+id);
    const [[before_hash,before]]=candidates;
    if(before.trimEnd()!==content.trimEnd()){
      decisions.push({id,action:'modify',reason:'Apply the actual contract change under its original identity',before_hash,content});
    }
  }
  delta.artifacts.set=delta.artifacts.set.filter(binding=>!actual.artifacts.some(previous=>canonicalFact(previous)===canonicalFact(binding)));
  delta.tests.set=delta.tests.set.filter(binding=>!actual.tests.some(previous=>canonicalCoverage(previous)===canonicalCoverage(binding)));
  return {decisions,graph:delta};
}
function artifactFor(delivery){
  if(delivery.target_file==='src/greeting.mjs')return 'export function greet(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name==="closed")throw Object.assign(Error("closed"),{code:"PHASE_NOT_OPEN"});if(name==="resume")throw Object.assign(Error("pending"),{code:"RECOVERY_PENDING"});return '+JSON.stringify(round===1?'Hello, ':'Welcome, ')+'+name+"!";}\n';
  if(delivery.target_file==='src/obsolete.mjs')return 'export function oldGreeting(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name==="closed")throw Object.assign(Error("closed"),{code:"PHASE_NOT_OPEN"});if(name==="resume")throw Object.assign(Error("pending"),{code:"RECOVERY_PENDING"});return "old "+name;}\n';
  const isRoot=delivery.target_file.includes('root_module'),expected=round===1?'Hello, Ada!':'Welcome, Ada!',quality=isRoot?'quality_root':'quality_leaf';
  const lines=['import test from "node:test";','import assert from "node:assert/strict";','import fs from "node:fs";','import {fileURLToPath} from "node:url";','import * as api from "../src/greeting.mjs";',
    'const greetingFile=fileURLToPath(new URL("../src/greeting.mjs",import.meta.url)),legacyFile=fileURLToPath(new URL("../src/obsolete.mjs",import.meta.url));',
    'function expectCode(call,code){assert.throws(call,{code});}',
    'function expectExports(value,names){assert.deepEqual(Object.keys(value).sort(),[...names].sort());}',
    'function greetingContract(){expectExports(api,["greet"]);assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.equal(typeof api.greet("Ada"),"string");assert.ok(api.greet("Ada").endsWith("!"));expectCode(()=>api.greet(42),"USAGE_ERROR");expectCode(()=>api.greet("closed"),"PHASE_NOT_OPEN");expectCode(()=>api.greet("resume"),"RECOVERY_PENDING");}',
    'async function legacyContract(){assert.equal(fs.existsSync(legacyFile),true);const old=await import("../src/obsolete.mjs");expectExports(old,["oldGreeting"]);assert.equal(old.oldGreeting("Ada"),"old Ada");expectCode(()=>old.oldGreeting(42),"USAGE_ERROR");expectCode(()=>old.oldGreeting("closed"),"PHASE_NOT_OPEN");expectCode(()=>old.oldGreeting("resume"),"RECOVERY_PENDING");}',
    'test('+JSON.stringify(quality)+',()=>{expectExports({greet(){}},["greet"]);assert.throws(()=>expectExports({},["greet"]),{code:"ERR_ASSERTION"});assert.throws(()=>expectExports({greet(){},extra(){}},["greet"]),{code:"ERR_ASSERTION"});expectCode(()=>{throw Object.assign(Error("known"),{code:"USAGE_ERROR"});},"USAGE_ERROR");assert.throws(()=>expectCode(()=>{},"USAGE_ERROR"),{code:"ERR_ASSERTION"});assert.throws(()=>expectCode(()=>{throw Object.assign(Error("wrong"),{code:"OTHER"});},"USAGE_ERROR"),{code:"ERR_ASSERTION"});});',
    'test('+JSON.stringify(isRoot?'module_root':'module_leaf')+',async()=>{'+(isRoot?'assert.equal(fs.existsSync(new URL("../fail-parent",import.meta.url)),false,"requested parent failure");':'')+'greetingContract();await legacyContract();});'];
  if(isRoot)lines.push('test("module_root_independent",async()=>{const before=fs.readFileSync(greetingFile);greetingContract();await legacyContract();assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.deepEqual(fs.readFileSync(greetingFile),before);});');
  else{lines.push('test("unit_greeting",()=>greetingContract());');lines.push('test("unit_obsolete",async()=>legacyContract());');}
  return lines.join('\n')+'\n';
}
function runCommand(run){const owners={quality_root:rootTest,quality_leaf:leafTest,unit_greeting:leafTest,unit_obsolete:leafTest,module_root:rootTest,module_leaf:leafTest,module_root_independent:rootTest};assert.equal(run.test_tdd_root,owners[run.id],'Every required run selects its real test artifact');const target=targets[run.test_tdd_root];assert.ok(target);return '"'+process.execPath+'" --test --test-name-pattern="^'+run.id+'$" "'+target+'"';}
const host={
  async propose(context,current,moduleTest){
    assert.ok(context.context_token);assert.ok(context.evolution);
    const graph=current??await host.readGraph(context.version).then(result=>{
      assert.equal(result.ok,true,JSON.stringify(result));return result.data;
    });
    return draft(context,graph,moduleTest);
  },
  async modules(){return [{id:root,parent:prd},{id:leaf,parentSplit:root+':engine',childRootId:leaf}];},
  async tdds(){const tasks=[{id:rootTest,parent:root+':TEST'},{id:leafTest,parent:leaf+':TEST'},{id:greet,parent:leaf+':greeting'},{id:obsolete,parent:leaf+':obsolete'}];return [...tasks,{id:rootTest,parent:root+':TEST'},{id:leafTest,parent:leaf+':TEST'}];},
  async review(context){return reviewFixtureInterfaces(context);},
  async generate(delivery){assert.equal(Buffer.byteLength(delivery.content),delivery.bytes);assert.equal(createHash('sha256').update(delivery.content).digest('hex'),delivery.sha256);assert.ok(delivery.content.includes(delivery.tdd_root));assert.ok(delivery.content.includes('[PRD]-product'));fs.mkdirSync(path.dirname(delivery.target_file),{recursive:true});fs.writeFileSync(delivery.target_file,artifactFor(delivery));},
};
`;

const READVIEW_FLOW_CONTROLLER = String.raw`const {createCoreApi}=await import(process.argv[2]);
const {queryProjectState,queryHistory}=await import(new URL('./orchestration/session-context.js',process.argv[2]).href);
const {readVersionHeader,readVersionSnapshot}=await import(new URL('./versioning/version-manager.js',process.argv[2]).href);
const {mergeVersion}=await import(new URL('./versioning/merge-engine.js',process.argv[2]).href);
const {readVersionArtifacts}=await import(new URL('./orchestration/generation-receipts.js',process.argv[2]).href);
const {readMutationSnapshot}=await import(new URL('./specgraph/snapshot.js',process.argv[2]).href);
const {bindSources}=await import(new URL('./evidence/registry.js',process.argv[2]).href);
const {homedir}=await import('node:os');
const {spawnSync}=await import('node:child_process');
const project=JSON.parse(process.argv[3]),api=createCoreApi(),observations=[],reports=[];
const unwrap=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.data;};
const call=(method,input)=>{const[group,name]=method.split('.');return api[group][name](input);};
const ok=async(method,input)=>unwrap(await call(method,input));
const ownerReaders={queryProjectState,queryHistory,readVersionSnapshot};
const read=(method,input)=>ownerReaders[method](input);
host.readGraph=version=>call('graph.export',{version,includePendingOrigins:true});
function gitBytes(directory,args,input){
  const result=spawnSync('git',['--no-optional-locks',...args],{cwd:directory,input,windowsHide:true,env:process.env,maxBuffer:8*1024*1024});
  assert.equal(result.status,0,String(result.error??result.stderr));
  return result.stdout;
}
function git(directory,args){return gitBytes(directory,args).toString('utf8').trim();}
function tree(directory){const output={};if(!fs.existsSync(directory))return output;function visit(current){for(const item of fs.readdirSync(current,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){assert.equal(item.isSymbolicLink(),false);const full=path.join(current,item.name);if(item.isDirectory()){if(item.name!=='.git')visit(full);}else output[path.relative(directory,full).replaceAll('\\','/')]=createHash('sha256').update(fs.readFileSync(full)).digest('hex');}}visit(directory);return output;}
const heads=()=>[process.cwd(),path.resolve('project-docs')].map(directory=>git(directory,['rev-parse','HEAD']));
const bytes=()=>tree(path.resolve('project-docs'));
const evidenceDirectory=version=>path.join(project.metaRoot,'evidence',version);
const evidenceReference=version=>path.join(project.metaRoot,'evidence',version+'.ref.json');
function noGuidance(value){if(value===null||typeof value!=='object'||value instanceof Uint8Array)return;for(const [key,child]of Object.entries(value)){assert.ok(!['next_action','next_call','required_next_call','NextAction'].includes(key),key);noGuidance(child);}}
const phasesByLayer=['prd','fsd','tdd'];
const changesByRound=[
  {
    [prd]:[prd,prd+':greeting',prd+':obsolete'],
    [root]:[root,root+':engine',root+':TEST'],
    [leaf]:[leaf,leaf+':greeting',leaf+':obsolete',leaf+':TEST'],
    [rootTest]:[rootTest,rootTest+':TEST'], [leafTest]:[leafTest,leafTest+':TEST'],
    [greet]:[greet,greet+':TEST'], [obsolete]:[obsolete,obsolete+':TEST'],
  },
  {
    [prd]:[prd+':greeting',prd+':suffix'],
    [root]:[root+':engine',root+':TEST'], [leaf]:[leaf+':greeting',leaf+':TEST'],
    [rootTest]:[rootTest+':TEST'], [leafTest]:[leafTest+':TEST'], [greet]:[greet],
  },
  {},
];
let fixtureChanges,projections,previousPhase,expectedBase,baselineEmpty;
const compareById=(left,right)=>left.id.localeCompare(right.id);
function expectedLayers(){
  return phasesByLayer.map(layer=>{
    const result={layer,working:[],staged:[],committed:[]};
    for(const chunk of projections.values())if(chunk.layer===layer)result[chunk.state].push(chunk.id);
    for(const state of ['working','staged','committed'])result[state].sort();
    return result;
  });
}
async function observe(version,phase,label){
  const summary=await ok('session.get');
  const state=unwrap(await readVersionSnapshot({project,version}));
  assert.equal(state.version,version,label);assert.equal(state.phase,phase,label);
  assert.equal(state.basedOn,expectedBase,label);
  assert.deepEqual([...state.chunkStates].sort(compareById),[...projections.values()].sort(compareById),label);
  assert.equal(summary.project_root,project.cwd,label);assert.equal(summary.active_version,version,label);
  assert.equal(summary.phase,phase==='version-confirmed'?'tdd-confirm':phase,label);
  assert.equal(summary.baseline_empty,baselineEmpty,label);assert.deepEqual(summary.pending_origins??[],[],label);
  const layers=expectedLayers();
  for(const row of layers)assert.deepEqual(summary.layers[row.layer],{working:row.working.length,staged:row.staged.length,committed:row.committed.length},label+' '+row.layer);
  noGuidance(state);noGuidance(summary);
  previousPhase=phase;
  observations.push({version,phase,label,layers});return state;
}
async function observeApply(version,layer,task,applied,ids,proposal){
  const phase=layer+'-creating',label='applied '+layer+' '+task.id;
  const expected=ids.map(id=>({id,action:round===1||id===prd+':suffix'?'add':'modify'}));
  assert.equal(applied.mode,'written',label);
  assert.deepEqual([...applied.evolution.decisions].sort(compareById),expected.sort(compareById),label);
  const affected=expected.map(item=>({...item,layer,state:'working'}));
  for(const item of affected)projections.set(item.id,item);
  if(previousPhase!==phase){await observe(version,phase,label);return;}
  if(affected.length===0)return;
  const file=task.file??fileOf(task.id);
  assert.equal(applied.file,file,label);
  const body=fs.readFileSync(path.join(project.cwd,'project-docs','versions',version,file),'utf8');
  for(const id of ids){
    const marker='<!-- @id:'+id+' -->\n',start=body.indexOf(marker);
    assert.ok(start>=0&&body.lastIndexOf(marker)===start,label+' '+id);
    const next=body.indexOf('\n<!-- @id:',start+marker.length);
    const expected=proposal.decisions.find(item=>item.id===id).content;
    assert.equal(body.slice(start,next<0?undefined:next+1).trimEnd(),expected.trimEnd(),label+' '+id);
  }
}
async function observeConfirmation(version,layer,result){
  assert.equal(result.version,version);
  const currentIds = layer==='prd' ? [prd, prd+':greeting', prd+':obsolete', ...(version===versionA ? [] : [prd+':suffix'])] :
    layer==='fsd' ? [root, root+':TEST', root+':engine', leaf, leaf+':TEST', leaf+':greeting', leaf+':obsolete'] :
    [rootTest, rootTest+':TEST', leafTest, leafTest+':TEST', greet, greet+':TEST', obsolete, obsolete+':TEST'];
  assert.deepEqual([...result.confirmed].sort(),currentIds.sort());
  for(const row of projections.values())if(row.layer===layer)row.state='committed';
  return await observe(version,layer+'-confirm','confirmed '+layer.toUpperCase()+' '+version);
}
async function noActive(){const before=bytes(),state=unwrap(await read('queryProjectState',{project}));assert.equal(state.version,null);assert.equal(state.project.specificationState,'populated');assert.deepEqual(state.layers,[]);assert.equal(state.generation,null);assert.equal(state.acceptance,null);const session=await ok('session.get');assert.equal(session.active_version,null);assert.equal(session.phase,null);assert.equal(session.baseline_empty,false);for(const layer of Object.values(session.layers))assert.deepEqual(layer,{working:0,staged:0,committed:0});noGuidance(state);assert.deepEqual(bytes(),before);return state;}
async function write(layer,task,request,version,{moduleTest,unchangedTargets}={}){
  const decomposing=task.parentSplit!==undefined,method=decomposing?'fsd.decompose':layer+'.create';
  const current=layer==='tdd'?await ok('graph.export',{version,includePendingOrigins:true}):null;
  const selection=current===null?null:selectedTddInput(task,current);
  const intent=selection!==null?selection.intent:decomposing?{parentSplit:task.parentSplit,childRootId:task.childRootId,...(task.file===undefined?{}:{file:task.file})}:{id:task.id,...(task.parent===undefined?{}:{parent:task.parent}),...(task.file===undefined?{}:{file:task.file})};
  const sourceOptions={...(layer==='prd'?{userRequest:request}:{}),...(moduleTest===undefined?{}:{includeChunkIds:[moduleTest]})};
  const context=await ok(method,{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze',...sourceOptions}});
  assert.equal(context.mode,'discussion-context');assert.equal(context.evolution.original_request,request);
  if(unchangedTargets!==undefined){
    const required=context.evolution.required_decisions.map(({id})=>id).sort();
    assert.deepEqual(required,unchangedTargets.map(({id})=>id).sort());
    const discussed=context.evolution.pending.filter(({file})=>file===context.evolution.scope.file)
      .flatMap(({targets=[]})=>targets).sort(compareById);
    assert.deepEqual(discussed,unchangedTargets,'The fresh discussion selects the inspected targets and their actual sources');
    for(const target of discussed){
      assert.ok(context.evolution.upstream_changes.some(change=>change.target_ids.includes(target.id)&&
        (change.before!==null||change.after!==null)),'An unchanged leaf target must have actual upstream material: '+target.id);
    }
  }
  const proposal=await host.propose(context,current,moduleTest);
  if(unchangedTargets!==undefined){
    assert.deepEqual(proposal.decisions,[],'The leaf targets close their source obligations without body changes');
    assert.deepEqual(proposal.graph,graph());
  }
  const applied=await ok(method,{...intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...sourceOptions,...proposal}});
  const ids=unchangedTargets===undefined?fixtureChanges[task.id]??[]:[];
  await observeApply(version,layer,task,applied,ids,proposal);
  if(unchangedTargets===undefined)delete fixtureChanges[task.id];
}
async function reviewUnchangedFsdLeafTargets(version,request,task){
  const inspection=await ok('version.inspect',{version});
  const pending=inspection.evolution.pending.filter(item=>item.layer==='fsd'&&item.file===fileOf(leaf));
  const expected=[leaf,leaf+':obsolete'];
  assert.deepEqual(pending.flatMap(({causes})=>causes).sort(),expected);
  const unchangedTargets=pending.flatMap(({targets=[]})=>targets).sort(compareById);
  assert.deepEqual(unchangedTargets.map(({id,state,blocked_by})=>({id,state,blocked_by})),
    expected.map(id=>({id,state:'ready',blocked_by:[]})));
  const versionRef={kind:'version',id:version};
  const {history}=unwrap(await readMutationSnapshot({project,version:versionRef}));
  assert.deepEqual(history.batches.map(batch=>batch.changes.decisions.map(({id,action})=>[id,action])),[
    [[prd+':greeting','modify'],[prd+':suffix','add']],
    [[root+':engine','modify'],[root+':TEST','modify']],
    [[leaf+':greeting','modify'],[leaf+':TEST','modify']],
  ]);
  const [,parentBatch]=history.batches;
  for(const target of unchangedTargets){
    assert.deepEqual(target.sources.map(({source_id})=>source_id).sort(),[prd+':greeting',prd+':suffix']);
    assert.ok(target.sources.every(({confirmation_id,batch_id})=>confirmation_id!==null&&batch_id===parentBatch.id),
      'Each leaf target inherits the confirmed requirements through the actual parent batch');
  }
  const documents=()=>({baseline:tree(path.resolve('project-docs','docs','fsd')),current:tree(path.resolve('project-docs','versions',version,'fsd'))});
  const before=documents();
  await write('fsd',task,request,version,{unchangedTargets});
  assert.deepEqual(documents(),before,'Reviewing the unchanged leaf targets preserves all FSD document bytes');
  assert.deepEqual(unwrap(await readMutationSnapshot({project,version:versionRef})).history,history,
    'An empty review adds no design batch');
}
async function closeCurrentTddTests(version,request){
  const inspection=await ok('version.inspect',{version}),beforeGraph=await ok('graph.export',{version,includePendingOrigins:true}),actual=graphFacts(beforeGraph),files=new Map();
  for(const pending of inspection.evolution.pending.filter(item=>item.layer==='tdd')){
    const roots=[...actual.facts.values()].filter(fact=>fact.file===pending.file&&fact.layer==='tdd'&&fact.role==='root');
    assert.equal(roots.length,1,'Current TEST closure requires a unique actual current TDD file');assert.equal(roots[0].id,pending.root_id);
    assert.ok(pending.causes.length>0&&pending.causes.every(id=>{const fact=actual.facts.get(id);return fact?.file===pending.file&&fact.layer==='tdd'&&fact.role==='test';}),
      'Finite closure only consumes actual current TDD TEST obligations');
    assert.ok(pending.targets?.length>0&&pending.targets.every(target=>target.state==='ready'&&target.sources.length>0),
      'A TDD TEST review needs a ready target with an actual upstream source');
    files.set(pending.file,{id:roots[0].id,file:pending.file});
  }
  const documents=()=>({baseline:tree(path.resolve('project-docs','docs')),prd:tree(path.resolve('project-docs','versions',version,'prd')),
    fsd:tree(path.resolve('project-docs','versions',version,'fsd')),tdd:tree(path.resolve('project-docs','versions',version,'tdd'))});
  const beforeDocuments=documents(),tasks=[...files.values()].sort((a,b)=>a.file.localeCompare(b.file));
  assert.ok(tasks.length<=Object.keys(targets).length,'One finite pass cannot exceed this fixture current TDD files');
  for(const task of tasks){
    const current=await ok('graph.export',{version,includePendingOrigins:true});
    const selection=selectedTddInput(task,current);
    assert.equal(selection.origin,null);assert.equal(selection.intent.file,task.file);
    const context=await ok('tdd.create',{...selection.intent,evolution:{protocol:'spec-evolution/1',kind:'analyze'}});
    assert.equal(context.mode,'discussion-context');assert.equal(context.evolution.original_request,request);
    const proposal=await host.propose(context,current);
    assert.deepEqual(proposal.decisions,[],'The current TDD closes its obligation without a body change');
    assert.equal(canonicalFact(proposal.graph),canonicalFact(graph()),'TEST closure cannot alter graph');
    const applied=await ok('tdd.create',{...selection.intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...proposal}});
    await observeApply(version,'tdd',task,applied,[],proposal);
  }
  assert.deepEqual(documents(),beforeDocuments,'Finite TDD TEST closure preserves all specification document bytes');
  const afterGraph=await ok('graph.export',{version,includePendingOrigins:true});
  assert.equal(canonicalFact(afterGraph),canonicalFact(beforeGraph),'Finite TDD TEST closure preserves exact current graph facts');
  const after=await ok('version.inspect',{version});
  assert.equal(after.evolution.pending.filter(item=>item.layer==='tdd'||item.layer==='fsd').length,0,'One bounded pass closes all actual same-layer pending');
}
const versionA='v0.2',versionB='v0.10',versionC='v0.3';
async function readSameLayerTestPending(version){
  const inspection=await ok('version.inspect',{version});
  assert.equal(inspection.version,version);
  assert.equal(inspection.phase,'tdd-creating');
  const selected=inspection.evolution.pending.flatMap(({file,root_id,layer,causes,targets=[]})=>
    targets.flatMap(({id,state,blocked_by,sources})=>sources.filter(({confirmation_id})=>confirmation_id===null)
      .map(source=>({file,root_id,layer,causes,id,state,blocked_by,source}))));
  // Structural and coverage diagnostics can cite the same selected source for one target.
  return [...new Map(selected.map(item=>[canonicalFact(item),item])).values()];
}
async function design(version,iteration){
  round=iteration===1?1:2;
  const request=iteration===1?'建立完整只读状态产品与父子验收':iteration===2?'保留身份、修改问候并新增共享需求':'分析完整需求，沿用已满足的现行设计';
  fixtureChanges={...changesByRound[iteration-1]};
  projections=new Map();previousPhase=null;
  expectedBase=iteration===1?null:iteration===2?versionA:versionB;baselineEmpty=iteration===1;
  assert.equal((await ok('version.create',{version})).graph_schema,'ait-specgraph/1');
  await observe(version,'empty','opened '+version);
  if(iteration===2){
    const metadata=path.join(project.metaRoot,'versions',versionA+'.yaml'),original=fs.readFileSync(metadata);
    // Deliberate historical fault: valid identity fields with a large invalid changes value.
    const large='changes: |\n'+('  an archived analysis payload does not describe the current phase\n').repeat(8192);
    const text=original.toString('utf8');
    fs.writeFileSync(metadata,/^changes:.*$/m.test(text)?text.replace(/^changes:.*$/m,()=>large.trimEnd()):text.trimEnd()+'\n'+large);
    try{
      const before=bytes(),header=unwrap(await readVersionHeader({project}));
      assert.equal(header.version,versionB);assert.equal(header.phase,'empty');assert.equal(header.basedOn,versionA);
      const summary=await ok('session.get');
      assert.equal(summary.active_version,versionB);assert.equal(summary.phase,'empty');assert.equal(summary.baseline_empty,false);
      const selected=await readVersionSnapshot({project,version:versionA});
      assert.equal(selected.ok,false);assert.equal(selected.code,'SOURCE_INVALID');assert.deepEqual(bytes(),before);
    }finally{fs.writeFileSync(metadata,original);}
  }
  await write('prd',{id:prd},request,version);
  const prdState=await observeConfirmation(version,'prd',await ok('prd.confirm'));
  const expected=iteration===1?[[prd,'add'],[prd+':greeting','add'],[prd+':obsolete','add']]:
    iteration===2?[[prd+':greeting','modify'],[prd+':suffix','add']]:[];
  assert.deepEqual(prdState.chunkStates.map(item=>[item.id,item.action,item.state]).sort(),
    expected.map(([id,action])=>[id,action,'committed']).sort());
  for(const task of await host.modules()){
    await write('fsd',task,request,version,iteration===2?{moduleTest:task.id+':TEST'}:{});
    if(iteration===2&&task.id===leaf)await reviewUnchangedFsdLeafTargets(version,request,task);
  }
  const fsdPending=(await ok('version.inspect',{version})).evolution.pending.filter(item=>item.layer==='fsd');
  assert.deepEqual(fsdPending,[],'FSD confirmation requires all actual design obligations to be reviewed');
  const context=await ok('fsd.confirm',{reviewContext:true}),submission=await host.review(context);
  assert.ok(submission.items.every(item=>{
    const target=context.targets.find(target=>target.target_chunk===item.targetChunk);
    return target!==undefined&&item.checks.length===target.criteria.length&&item.checks.every(check=>check.verdict==='supported')&&
      canonicalFact(item.scenarios.map(scenario=>scenario.kind).sort())===canonicalFact([...target.required_scenario_kinds].sort());
  }),'Every applicable criterion and actual required scenario must match complete source lines');
  const fsdState=await observeConfirmation(version,'fsd',await ok('fsd.confirm',{review:submission}));
  assert.deepEqual(fsdState.chunkStates.filter(row=>row.layer==='fsd'&&row.state==='committed').map(row=>row.id).sort(),
    (iteration===1?[root,root+':TEST',root+':engine',leaf,leaf+':TEST',leaf+':greeting',leaf+':obsolete']:
      iteration===2?[root+':TEST',root+':engine',leaf+':TEST',leaf+':greeting']:[]).sort());
  let lateTestPending;
  for(const task of await host.tdds()){
    const observeLeaf=iteration===2&&task.id===leafTest;
    if(observeLeaf&&lateTestPending!==undefined){
      assert.deepEqual(await readSameLayerTestPending(version),lateTestPending,
        'Unrelated TDD writes leave the leaf TEST source pending until its own review');
    }
    await write('tdd',task,request,version);
    if(observeLeaf){
      assert.deepEqual(await readSameLayerTestPending(version),[],
        'The accepted leaf TEST has no same-layer source pending');
    }else if(iteration===2&&task.id===greet){
      const {history}=unwrap(await readMutationSnapshot({project,version:{kind:'version',id:version}}));
      const batch=history?.batches.at(-1);
      assert.ok(batch,'The late implementation change has an actual saved batch');
      assert.equal(batch.validation.stage,'tdd');
      assert.deepEqual(batch.changes.decisions.map(({id,action})=>({id,action})),[{id:greet,action:'modify'}]);
      lateTestPending=[{
        file:fileOf(leafTest),root_id:leafTest,layer:'tdd',causes:[leafTest],id:leafTest,state:'ready',blocked_by:[],
        source:{source_id:greet,batch_id:batch.id,confirmation_id:null},
      }];
      assert.deepEqual(await readSameLayerTestPending(version),lateTestPending,
        'Only the TEST covering the changed implementation receives its actual same-layer batch');
    }
  }
  await closeCurrentTddTests(version,request);
  const tddState=await observeConfirmation(version,'tdd',await ok('tdd.confirm'));
  assert.deepEqual(fixtureChanges,{},'Each independently expected sparse change was applied');
  const changedRoots=iteration===1?[rootTest,leafTest,greet,obsolete]:iteration===2?[rootTest,leafTest,greet]:[];
  for(const change of tddState.chunkStates)assert.ok(['add','modify'].includes(change.action),change.id);
  assert.deepEqual(tddState.chunkStates.filter(row=>row.layer==='tdd'&&row.state==='committed').map(row=>row.id).sort(),
    (iteration===1?changedRoots.flatMap(id=>[id,id+':TEST']):iteration===2?[rootTest+':TEST',leafTest+':TEST',greet]:[]).sort());
  assert.deepEqual((await ok('version.status',{version})).by_action,iteration===1?{add:18}:iteration===2?{add:1,modify:8}:{});
  return changedRoots;
}
async function corruptions(version){
  const candidates=[['active metadata YAML',path.join(project.metaRoot,'versions',version+'.yaml'),'[broken\n'],['active metadata schema',path.join(project.metaRoot,'versions',version+'.yaml'),'phase: invented-phase\n'],['missing active index',path.join(project.metaRoot,'chunks-index-'+version+'.yaml'),null],['damaged active index',path.join(project.metaRoot,'chunks-index-'+version+'.yaml'),'chunks: invalid\n'],['damaged baseline index',path.join(project.metaRoot,'chunks-index.yaml'),'chunks: invalid\n']];
  for(const [label,file,damage]of candidates){const original=fs.readFileSync(file);try{if(damage===null)fs.unlinkSync(file);else fs.writeFileSync(file,damage);const before=bytes(),state=await read('queryProjectState',{project}),history=await read('queryHistory',{project});for(const result of[state,history]){assert.equal(result.ok,false,label);assert.notEqual(result.code,'NO_ACTIVE_VERSION',label);assert.ok(typeof result.error==='string'&&result.error.length>0,label);}assert.deepEqual(bytes(),before);}finally{fs.writeFileSync(file,original);}}
}
async function generate(version,roots){
  for(const owner of roots){const delivery=await ok('delivery.prepare',{version,tddRootId:owner});await host.generate(delivery);await ok('generation.registerReceipt',{generationToken:delivery.generation_token});}
  assert.equal((await ok('generation.verifyReceipts',{version})).passed,true);
  const before=bytes(),state=unwrap(await queryProjectState({project,version}));
  assert.equal(state.version.version,version);assert.equal(state.version.phase,'tdd-confirm');
  assert.deepEqual(state.layers,expectedLayers());assert.equal(state.generation.check.passed,true);
  const selected={kind:'version',id:version};
  const deliveries=state.generation.deliveries.filter(item=>item.active&&item.version.id===version);
  const receipts=state.generation.receipts.filter(item=>item.active&&item.version.id===version);
  assert.deepEqual(deliveries.map(item=>item.target).sort(),roots.map(id=>targets[id]).sort());
  assert.deepEqual(receipts.map(item=>item.target).sort(),roots.map(id=>targets[id]).sort());
  for(const owner of roots){
    const target=targets[owner],delivery=deliveries.find(item=>item.target===target),receipt=receipts.find(item=>item.target===target);
    assert.deepEqual(delivery.version,selected);assert.deepEqual(receipt.version,selected);
    assert.equal(delivery.tdd,fileOf(owner));assert.equal(receipt.tdd,fileOf(owner));
    assert.equal(receipt.deliveryId,delivery.id);assert.equal(receipt.artifactAction,'write');
    assert.equal(receipt.artifactSha256,createHash('sha256').update(fs.readFileSync(target)).digest('hex'));
  }
  assert.deepEqual(unwrap(await queryProjectState({project,version})),state);
  noGuidance(state);assert.deepEqual(bytes(),before);
}
function fixtureCodeFingerprint(){
  const artifacts=Object.values(targets).sort((a,b)=>a.localeCompare(b)).map(file=>({
    path:file,sha256:createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
  }));
  return createHash('sha256').update(canonicalFact(artifacts)).digest('hex');
}
function isExecution(record){return JSON.parse(Buffer.from(record.payload).toString('utf8')).schema==='ait-acceptance-result/1';}
function storedExecution(record,version,codeFingerprint){
  assert.ok(record,'Expected the original execution in the acceptance ledger');
  assert.equal(record.kind,'acceptance');assert.equal(record.schema,'acceptance/1');assert.equal(record.version,version);
  const bytes=Buffer.from(record.payload),payload=JSON.parse(bytes.toString('utf8'));
  assert.equal(record.payloadHash,createHash('sha256').update(bytes).digest('hex'),record.id);
  assert.deepEqual(Object.keys(payload).sort(),['command','evidence','materialFingerprint','prerequisites','roundBinding','schema'],record.id);
  assert.equal(payload.schema,'ait-acceptance-result/1');
  assert.equal(payload.evidence.id,record.id);assert.equal(payload.evidence.logRef,null);
  assert.match(payload.materialFingerprint,/^[a-f0-9]{64}$/);
  const sources=record.manifest.sources.filter(source=>source.id.startsWith('acceptance-round:'));
  assert.equal(sources.length,1,record.id);
  const [source]=sources;
  const identity=/^acceptance-round:(acceptance\.run|version\.confirm):([A-Za-z0-9_-]{8,128})$/.exec(source.id);
  assert.ok(identity,source.id);
  assert.deepEqual(source,{kind:'command',id:source.id,view:'current',projection:'record',
    version:{kind:'version',id:version},state:'loaded',sha256:codeFingerprint},record.id);
  return {payload,source,purpose:identity[1],roundId:identity[2]};
}
function assertSuccessfulRound(ledger,observed,version,codeFingerprint,purpose){
  const roundIds=new Set();
  for(const item of observed){
    const execution=storedExecution(ledger.find(record=>record.id===item.evidence_id),version,codeFingerprint);
    assert.equal(execution.purpose,purpose,item.run_id);
    assert.equal(execution.payload.evidence.runId,item.run_id);
    assert.equal(execution.payload.evidence.status,'passed');
    roundIds.add(execution.roundId);
  }
  assert.equal(roundIds.size,1);
  return [...roundIds][0];
}
async function finish(version,first,previousEvidence=[]){
  const required=(await ok('version.inspect',{version})).acceptance.required_runs,runs=required.map(run=>({id:run.id,testChunkId:run.test_chunk,command:runCommand(run),after:[],timeoutMs:20000}));
  assert.equal((await ok('version.status',{version})).graph_schema,'ait-specgraph/1');
  const parent=runs.find(run=>run.id==='module_root'),child=runs.find(run=>run.id==='module_leaf');
  const dependent=runs.find(run=>run.id==='module_root_independent');
  assert.ok(parent&&child&&dependent);parent.after=[child.id];dependent.after=[parent.id];
  if(first){
    const missing=await call('version.confirm',{version});
    assert.equal(missing.ok,false);assert.match(JSON.stringify(missing),/acceptance|test/i);
  }
  await ok('acceptance.set',{command:'node --test',plan:{protocol:'spec-evolution/1',version,runs}});
  const expectedRuns=['module_leaf','module_root','module_root_independent','quality_leaf','quality_root','unit_greeting','unit_obsolete'];
  function successfulRun(outcome){
    assert.equal(outcome.ran,true);assert.equal(outcome.passed,true);assert.equal(outcome.exitCode,0);assert.equal(outcome.layered.complete,true);
    assert.deepEqual(outcome.layered.evidence.map(item=>item.run_id).sort(),expectedRuns);
    for(const item of outcome.layered.evidence){
      assert.equal(item.status,'passed');assert.equal(item.exit_code,0);assert.equal(item.signal,null);assert.equal(item.log_ref,null);
      assert.ok(Number.isFinite(Date.parse(item.started_at))&&Date.parse(item.finished_at)>=Date.parse(item.started_at));
    }
    return outcome.layered.evidence;
  }
  const codeFingerprint=fixtureCodeFingerprint();
  const independent=first?successfulRun(await ok('acceptance.run')):[];
  const initial=successfulRun((await ok('version.confirm',{version})).acceptance);
  const previousIds=new Set([...independent.map(item=>item.evidence_id),...previousEvidence.map(item=>item.id)]);
  assert.ok(initial.every(item=>!previousIds.has(item.evidence_id)), 'The confirmation runs its own complete TEST set');
  const initialLedger=unwrap(await queryProjectState({project,version})).acceptance.ledger.records;
  const initialRound=assertSuccessfulRound(initialLedger,initial,version,codeFingerprint,'version.confirm');
  if(independent.length>0){
    const independentRound=assertSuccessfulRound(initialLedger,independent,version,codeFingerprint,'acceptance.run');
    assert.notEqual(initialRound,independentRound);
  }
  let final=initial,finalRound=initialRound;
  if(first){
    let failedExecution;
    let failedEvidence;
    // Use the same confirmed plan. Its real parent TEST fails when the fixture marker is present.
    fs.writeFileSync('fail-parent','fail this run only\n');
    try {
      const rejected=await call('version.confirm',{version});
      assert.equal(rejected.ok,false);assert.match(JSON.stringify(rejected),/acceptance|test/i);
      const before=bytes(),state=unwrap(await read('queryProjectState',{project}));
      const history=unwrap(await read('queryHistory',{project,version}));
      assert.equal(state.version.confirmationToken,null);
      assert.equal(history.acceptance.check.passed,false);
      assert.deepEqual(history.acceptance.evidence,state.acceptance.evidence);
      assert.deepEqual(bytes(),before);
      noGuidance(state);noGuidance(history);
      const failed=state.acceptance.evidence.find(item=>item.runId===parent.id&&item.status==='failed'&&item.exitCode===1);
      assert.ok(failed);assert.equal(state.acceptance.check.passed,false);
      const ledger=state.acceptance.ledger.records;
      failedExecution=storedExecution(ledger.find(record=>record.id===failed.id),version,codeFingerprint);
      assert.equal(failedExecution.purpose,'version.confirm');assert.deepEqual(failedExecution.payload.evidence,failed);
      assert.notEqual(failedExecution.roundId,initialRound);
      const failedExecutions=ledger.filter(isExecution).map(record=>storedExecution(record,version,codeFingerprint))
        .filter(item=>item.source.id===failedExecution.source.id).map(item=>item.payload.evidence);
      failedEvidence=new Map(failedExecutions.map(item=>[item.runId,item]));
      assert.deepEqual([...failedEvidence.keys()].sort(),expectedRuns);
      assert.ok(failedExecutions.every(item=>!initial.some(previous=>previous.evidence_id===item.id)), 'A fresh confirmation after success starts a new TEST round');
      const skipped=failedEvidence.get(dependent.id);
      assert.equal(skipped.status,'not-run');assert.equal(skipped.startedAt,null);assert.match(skipped.reason,/prerequisite/i);
      for(const id of expectedRuns.filter(id=>id!==parent.id&&id!==dependent.id))assert.equal(failedEvidence.get(id).status,'passed',id);
      observations.push({version,label:'parent failed while child passed',parent:parent.id,child:child.id});
      const attemptedMerge=await call('version.merge',{version});
      assert.equal(attemptedMerge.ok,false);
    }finally{fs.unlinkSync('fail-parent');}
    final=successfulRun((await ok('version.confirm',{version})).acceptance);
    const rerun=[parent.id,dependent.id].sort();
    assert.deepEqual(final.filter(item=>item.evidence_id!==failedEvidence.get(item.run_id).id).map(item=>item.run_id).sort(),rerun);
    const ledger=unwrap(await queryProjectState({project,version})).acceptance.ledger.records;
    finalRound=assertSuccessfulRound(ledger,final,version,codeFingerprint,'version.confirm');
    assert.equal(finalRound,failedExecution.roundId);
    const actual=ledger.filter(isExecution).map(record=>storedExecution(record,version,codeFingerprint))
      .filter(item=>item.source.id===failedExecution.source.id).map(item=>item.payload.evidence);
    assert.deepEqual(actual.filter(item=>item.id!==failedEvidence.get(item.runId).id).map(item=>item.runId).sort(),rerun);
    for(const item of final.filter(item=>!rerun.includes(item.run_id))){
      const retained=failedEvidence.get(item.run_id);
      assert.equal(item.started_at,retained.startedAt,item.run_id);
      assert.equal(item.finished_at,retained.finishedAt,item.run_id);
    }
    assert.ok(actual.some(item=>item.id===failedEvidence.get(parent.id).id&&item.status==='failed'));
    assert.ok(actual.some(item=>item.id===failedEvidence.get(dependent.id).id&&item.status==='not-run'));
  }
  let staleToken;
  if(version===versionC){
    staleToken=unwrap(await readVersionSnapshot({project,version})).confirmationToken;
    assert.equal(typeof staleToken,'string');
    final=successfulRun((await ok('version.confirm',{version})).acceptance);
    const earlierIds=new Set([...initial.map(item=>item.evidence_id),...previousIds]);
    assert.ok(final.every(item=>!earlierIds.has(item.evidence_id)), 'Reconfirmation starts another complete TEST round');
    const ledger=unwrap(await queryProjectState({project,version})).acceptance.ledger.records;
    finalRound=assertSuccessfulRound(ledger,final,version,codeFingerprint,'version.confirm');
    assert.notEqual(finalRound,initialRound);
  }
  const confirmed=await observe(version,'version-confirmed','final confirmation '+version);
  assert.equal(typeof confirmed.confirmationToken,'string');
  assert.equal(confirmed.binding.docsAnchor,version);
  let merge;
  if(version===versionC){
    assert.notEqual(confirmed.confirmationToken,staleToken);
    const rejected=await mergeVersion({project,version,accepted:true,confirmationToken:staleToken});
    assert.equal(rejected.ok,false);assert.equal(rejected.code,'CONFIRMATION_STALE');
    const cli=fileURLToPath(new URL('./bin.js',process.argv[2]));
    const result=spawnSync(process.execPath,[cli,'version','merge',version],{cwd:project.cwd,encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.stdout+result.stderr);
    merge=unwrap(JSON.parse(result.stdout));
    assert.deepEqual(merge.merged_chunks,[]);
  }else{
    merge=await ok('version.merge',{version});
  }
  assert.equal(merge.git,'committed');
  assert.equal(merge.tag_created,true);
  assert.equal(git(path.dirname(project.docsRoot),['rev-parse','refs/tags/'+version]),merge.commit);
  const hostCommit=git(project.cwd,['rev-parse','HEAD']);
  assert.equal(hostCommit,confirmed.binding.hostCommit);
  await noActive();
  const before=bytes(),selected=unwrap(await read('queryHistory',{project,version}));
  const merged=selected.versions.find(item=>item.version===version);
  assert.equal(merged.phase,'merged');assert.equal(merged.basedOn,expectedBase);
  assert.deepEqual(merged.binding,{docsCommit:null,hostCommit,docsAnchor:version,codeBase:confirmed.binding.codeBase});
  assert.equal(selected.acceptance.check.passed,true);
  const historicalInspection=await ok('version.inspect',{version});
  assert.deepEqual(historicalInspection.acceptance.required_runs,required);
  assert.ok(historicalInspection.acceptance.complete);
  const oldTest=(await ok('generation.status',{version})).items.find(item=>item.target_file===targets[rootTest]);
  assert.equal(oldTest.tdd_root,rootTest);
  assert.equal(Object.hasOwn(oldTest,'owner_chunk_id'),false);
  assert.deepEqual(selected.acceptance.evidence.map(item=>item.id).sort(),final.map(item=>item.evidence_id).sort());
  assert.equal(assertSuccessfulRound(selected.acceptance.ledger.records,final,version,codeFingerprint,'version.confirm'),finalRound);
  assert.ok(selected.acceptance.evidence.every(item=>item.status==='passed'&&item.exitCode===0&&item.logRef===null));
  noGuidance(selected);assert.deepEqual(bytes(),before);reports.push({version,requiredRuns:required.length,merged:true});
  return selected;
}
fs.writeFileSync('.gitignore','project-docs/\n');
for(const directory of [process.cwd(),path.resolve('project-docs')]){if(!fs.existsSync(path.join(directory,'.git')))git(directory,['init','--initial-branch=main','--template=']);git(directory,['config','user.name','readview-fixture']);git(directory,['config','user.email','readview@example.invalid']);git(directory,['config','commit.gpgSign','false']);git(directory,['config','tag.gpgSign','false']);git(directory,['config','core.autocrlf','false']);git(directory,['add','-A']);if(git(directory,['status','--porcelain']))git(directory,['commit','-m','readview fixture baseline']);}
async function relocatedHistory(updated,unchanged,bDocs,cDocs){
  const cwd=path.join(homedir(),'historical copy 空格');
  fs.cpSync(project.cwd,cwd,{recursive:true,filter:file=>path.basename(file)!=='.git'&&file!==evidenceDirectory(versionC)});
  const copy={cwd,docsRoot:path.join(cwd,'project-docs','docs'),metaRoot:path.join(cwd,'project-docs','.meta')};
  const withoutGit=tree(cwd);
  const unavailable=await queryHistory({project:copy,version:versionB});
  assert.equal(unavailable.ok,false);
  assert.equal(unavailable.code,'GIT_FAILED');
  assert.ok(unavailable.details?.issues.some(({file})=>file==='project-docs/.meta/evidence/'+versionB+'.ref.json'));
  assert.deepEqual(tree(cwd),withoutGit);

  // Restore only the selected original evidence in this independent copy for the legacy codec.
  const docsRepository=path.dirname(project.docsRoot),copiedDocs=path.dirname(copy.docsRoot);
  for(const [version,commit] of [[versionB,bDocs],[versionC,cDocs]]){
    const directory='.meta/evidence/'+version,reference=path.join(copiedDocs,directory+'.ref.json');
    assert.equal(git(docsRepository,['rev-parse','refs/tags/'+version]),commit);
    assert.equal(fs.existsSync(path.join(copiedDocs,directory)),false);
    assert.equal(fs.existsSync(reference),version===versionB);
    if(version===versionB)fs.unlinkSync(reference);
    const files=gitBytes(docsRepository,['ls-tree','-r','--name-only','-z',commit,'--',directory])
      .toString('utf8').split('\0').filter(Boolean);
    assert.ok(files.includes(directory+'/acceptance/index.json'));
    const response=gitBytes(docsRepository,['cat-file','--batch'],files.map(file=>commit+':'+file).join('\n')+'\n');
    let offset=0;
    for(const file of files){
      const headerEnd=response.indexOf(10,offset);
      assert.ok(headerEnd>=0,file);
      const header=/^([0-9a-f]{40}|[0-9a-f]{64}) blob (\d+)$/u.exec(response.toString('ascii',offset,headerEnd));
      assert.ok(header,file);
      const bodyEnd=headerEnd+1+Number(header[2]);
      assert.equal(response[bodyEnd],10,file);
      const destination=path.join(copiedDocs,file);
      fs.mkdirSync(path.dirname(destination),{recursive:true});
      fs.writeFileSync(destination,response.subarray(headerEnd+1,bodyEnd));
      offset=bodyEnd+1;
    }
    assert.equal(offset,response.length);
  }
  const copied=tree(cwd);
  for(const [version,expected] of [[versionB,updated],[versionC,unchanged]]){
    const history=unwrap(await queryHistory({project:copy,version}));
    assert.equal(history.acceptance.check.passed,true);
    assert.deepEqual(history.acceptance.evidence,expected.acceptance.evidence);
    assert.ok(history.acceptance.evidence.every(item=>item.logRef===null));
    assert.equal(fs.existsSync(path.join(copy.metaRoot,'acceptance',version,'logs')),false);
  }
  assert.deepEqual(tree(cwd),copied);

  // Model an archived result and an archived reference using genuine executions from the copied project.
  const original=updated.acceptance.evidence.find(item=>item.runId==='module_root');
  const later=unchanged.acceptance.evidence.find(item=>item.runId===original.runId);
  const codeFingerprint=fixtureCodeFingerprint();
  function physical(records,version,id){
    const execution=storedExecution(records.ledger.records.find(item=>item.id===id),version,codeFingerprint);
    assert.equal(execution.purpose,'version.confirm');
    return execution;
  }
  const legacyPayload=({schema,evidence,command,materialFingerprint})=>({schema,evidence,command,materialFingerprint});
  const originalPayload=legacyPayload(physical(updated.acceptance,versionB,original.id).payload);
  const laterPayload=physical(unchanged.acceptance,versionC,later.id).payload;
  assert.equal(originalPayload.materialFingerprint,laterPayload.materialFingerprint);
  const logRef=path.join(project.metaRoot,'acceptance',versionB,'logs','module_root.log');
  const logSha256=createHash('sha256').update('Archived parent TEST output unavailable on this machine\n').digest('hex');
  assert.equal(fs.existsSync(logRef),false);
  const legacy={...original,logRef};
  const digest=value=>createHash('sha256').update(value).digest('hex');
  function replaceArchive(records,version,id,payload,evidence){
    const indexFile=path.join(copy.cwd,records.ledger.index.path);
    const recordFile=path.join(path.dirname(indexFile),'records',digest(id)+'.json');
    const envelope=JSON.parse(fs.readFileSync(recordFile,'utf8')),index=JSON.parse(fs.readFileSync(indexFile,'utf8'));
    assert.equal(envelope.record.id,id);
    const {source}=physical(records,version,id),manifest=envelope.record.manifest;
    const legacySources=manifest.sources.filter(entry=>entry.id!==source.id);
    assert.equal(legacySources.length,manifest.sources.length-1,id);
    envelope.record.manifest=unwrap(bindSources({policyVersion:manifest.policyVersion,sources:legacySources}));
    const payloadBytes=Buffer.from(canonicalFact(payload)+'\n'),payloadHash=digest(payloadBytes);
    envelope.record.payloadBase64=payloadBytes.toString('base64');envelope.record.payloadHash=payloadHash;
    const envelopeBytes=Buffer.from(canonicalFact(envelope)+'\n');
    const indexEntry=index.records.find(item=>item.id===id);
    indexEntry.sha256=digest(envelopeBytes);delete indexEntry.round;
    fs.writeFileSync(recordFile,envelopeBytes);fs.writeFileSync(indexFile,canonicalFact(index)+'\n');
    const confirmationFile=path.join(copy.metaRoot,'spec-confirmations',version+'.json');
    const confirmation=JSON.parse(fs.readFileSync(confirmationFile,'utf8'));
    if(confirmation.schema==='ait-final-confirmation/2'){
      const {instanceId,...request}=confirmation.request;
      confirmation.schema='ait-final-confirmation/1';confirmation.request={...request,creationMutationId:instanceId};
    }
    confirmation.result.acceptance.evidence=confirmation.result.acceptance.evidence.map(item=>item.id===id?evidence:item);
    fs.writeFileSync(confirmationFile,canonicalFact(confirmation)+'\n');
    return {payloadHash,recordFile};
  }
  // All selected results in a legacy confirmation belong to the legacy format.
  // Keep each actual run and its timestamps, hash and version binding from the copied fixture.
  for(const [version,history,selected] of [[versionB,updated,original],[versionC,unchanged,later]]){
    for(const item of history.acceptance.evidence.filter(item=>item.id!==selected.id)){
      replaceArchive(history.acceptance,version,item.id,legacyPayload(physical(history.acceptance,version,item.id).payload),item);
    }
  }
  const saved=replaceArchive(updated.acceptance,versionB,original.id,{...originalPayload,evidence:{...legacy,attempt:1},logSha256},legacy);
  const pointer={version:versionB,recordId:original.id,payloadHash:saved.payloadHash};
  const inherited={...legacy,sourceFingerprint:later.sourceFingerprint,reason:'Reused from merged baseline '+versionB+' ('+later.id+')'};
  replaceArchive(unchanged.acceptance,versionC,later.id,{schema:'acceptance-reference/1',source:pointer,original:pointer,
    runId:later.runId,target:later.target,sourceFingerprint:later.sourceFingerprint,materialFingerprint:originalPayload.materialFingerprint,logSha256},inherited);
  for(const version of [versionB,versionC]){
    const indexFile=path.join(copy.metaRoot,'evidence',version,'acceptance','index.json');
    const index=JSON.parse(fs.readFileSync(indexFile,'utf8'));
    const kept=[];
    for(const entry of index.records){
      if(entry.round===undefined){kept.push(entry);continue;}
      fs.unlinkSync(path.join(path.dirname(indexFile),'records',digest(entry.id)+'.json'));
    }
    const keptIds=new Set(kept.map(({id})=>id));
    index.schema='ait-evidence-index/1';index.records=kept;index.activeIds=index.activeIds.filter(id=>keptIds.has(id));
    const keptEvents=[];
    for(const entry of index.invalidations){
      if(entry.recordIds.every(id=>keptIds.has(id))){const {recordIds:_,...oldEntry}=entry;keptEvents.push(oldEntry);}
      else fs.unlinkSync(path.join(path.dirname(indexFile),'invalidations',digest(entry.id)+'.json'));
    }
    index.invalidations=keptEvents;
    fs.writeFileSync(indexFile,canonicalFact(index)+'\n');
  }
  const archived=tree(cwd);
  const source=unwrap(await queryHistory({project:copy,version:versionB}));
  const reference=unwrap(await queryHistory({project:copy,version:versionC}));
  assert.equal(source.acceptance.check.passed,true);assert.equal(reference.acceptance.check.passed,true);
  assert.deepEqual(source.acceptance.evidence.find(item=>item.runId===legacy.runId),legacy);
  assert.deepEqual(reference.acceptance.evidence.find(item=>item.runId===inherited.runId),inherited);
  assert.deepEqual(tree(cwd),archived);assert.equal(fs.existsSync(logRef),false);

  // A corrupt selected historical payload remains a real error, independently of its absent console output.
  fs.writeFileSync(saved.recordFile,'[broken historical execution record\n');
  const damaged=tree(cwd),bad=await queryHistory({project:copy,version:versionB});
  assert.equal(bad.ok,false);assert.equal(bad.code,'SOURCE_INVALID');assert.deepEqual(tree(cwd),damaged);
}

let roots=await design(versionA,1);await corruptions(versionA);await generate(versionA,roots);
const unrelated='untouched-by-ait.txt',unrelatedBytes='unrelated worktree content\n';
fs.writeFileSync(unrelated,unrelatedBytes);git(process.cwd(),['add','--',unrelated]);
const aHistory=await finish(versionA,true);
const aEvidence=tree(evidenceDirectory(versionA));
assert.ok(Object.keys(aEvidence).length>0);
assert.equal(fs.readFileSync(unrelated,'utf8'),unrelatedBytes);
assert.equal(git(process.cwd(),['diff','--cached','--name-only']),unrelated);
assert.equal(git(process.cwd(),['ls-tree','HEAD','--',unrelated]),'');
const a={heads:heads(),docs:tree(path.resolve('project-docs','docs')),src:tree(path.resolve('src')),graph:await ok('graph.export')};
roots=await design(versionB,2);await generate(versionB,roots);const bHistory=await finish(versionB,false);
const b={heads:heads(),docs:tree(path.resolve('project-docs','docs')),src:tree(path.resolve('src')),graph:await ok('graph.export')};
assert.notDeepEqual(b.docs,a.docs);assert.notDeepEqual(b.src,a.src);
assert.equal(b.src['obsolete.mjs'],a.src['obsolete.mjs']);
assert.equal(fs.existsSync(evidenceDirectory(versionA)),false);
const inheritedArtifacts=Object.values(targets).map(file=>({file,sha256:createHash('sha256').update(fs.readFileSync(file)).digest('hex')}));
roots=await design(versionC,3);assert.deepEqual(roots,[]);await generate(versionC,roots);
const unchanged=unwrap(await queryProjectState({project,version:versionC}));
assert.deepEqual(unchanged.version.chunkStates,[]);
const reuses=unchanged.generation.reuses.filter(({active})=>active);
assert.equal(reuses.length,inheritedArtifacts.length);
for(const {file,sha256} of inheritedArtifacts){
  const reuse=reuses.find(({target})=>target===file);
  assert.equal(reuse?.source?.version,versionB);
  assert.equal(reuse?.artifactSha256,sha256);
}
assert.deepEqual(unwrap(await readVersionArtifacts({project,version:versionC})).entries,[]);
const cHistory=await finish(versionC,false,bHistory.acceptance.evidence);
const [cHost,cDocs]=heads();
assert.equal(cHost,b.heads[0]);assert.notEqual(cDocs,b.heads[1]);
assert.deepEqual(tree(path.resolve('project-docs','docs')),b.docs);assert.deepEqual(await ok('graph.export'),b.graph);
for(const {file,sha256} of inheritedArtifacts)assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'),sha256);
for(const version of [versionA,versionB]){
  assert.equal(fs.existsSync(evidenceDirectory(version)),false);
  assert.equal(fs.existsSync(evidenceReference(version)),true);
}
assert.ok(Object.keys(tree(evidenceDirectory(versionC))).length>0);
const beforeHistory=bytes();
for(const [version,original] of [[versionA,aHistory],[versionB,bHistory],[versionC,cHistory]]){
  const history=unwrap(await queryHistory({project,version}));
  assert.deepEqual(history.generation.ledger.records,original.generation.ledger.records);
  assert.deepEqual(history.generation.ledger.invalidations,original.generation.ledger.invalidations);
  assert.deepEqual(history.acceptance.evidence,original.acceptance.evidence);
  assert.deepEqual(history.acceptance.ledger.records,original.acceptance.ledger.records);
}
assert.deepEqual(bytes(),beforeHistory);
await relocatedHistory(bHistory,cHistory,b.heads[1],cDocs);
assert.deepEqual(bytes(),beforeHistory);
let before=bytes(),history=unwrap(await read('queryHistory',{project}));
assert.deepEqual(history.versions.map(item=>item.version),[versionA,versionC,versionB]);
assert.equal(history.generation,null);assert.equal(history.acceptance,null);noGuidance(history);assert.deepEqual(bytes(),before);
const preview=await ok('version.revert',{version:versionA,preview:true});
assert.deepEqual(bytes(),before);assert.equal(preview.binding.docs_ref,versionA);
const restored=await ok('version.revert',{version:versionA,confirm:true,expectedFingerprint:preview.fingerprint});
assert.equal(restored.rollback.remote_changed,false);assert.deepEqual(heads(),a.heads);
assert.deepEqual(tree(path.resolve('project-docs','docs')),a.docs);assert.deepEqual(tree(path.resolve('src')),a.src);assert.deepEqual(await ok('graph.export'),a.graph);
assert.equal(fs.readFileSync(unrelated,'utf8'),unrelatedBytes);assert.equal(git(process.cwd(),['diff','--cached','--name-only']),unrelated);
for(const later of [versionB,versionC])assert.match(git(path.resolve('project-docs'),['rev-parse','refs/tags/'+later]),/^[a-f0-9]{40,64}$/);
await noActive();before=bytes();history=unwrap(await read('queryHistory',{project}));assert.deepEqual(history.versions.map(item=>item.version),[versionA]);
for(const later of [versionB,versionC]){
  assert.equal((await read('queryProjectState',{project,version:later})).code,'VERSION_NOT_FOUND');
  assert.equal((await read('queryHistory',{project,version:later})).code,'VERSION_NOT_FOUND');
}
assert.deepEqual(bytes(),before);
assert.deepEqual(tree(evidenceDirectory(versionA)),aEvidence);
assert.equal(fs.existsSync(evidenceReference(versionA)),false);
const returned=unwrap(await read('queryProjectState',{project,version:versionA}));
assert.equal(returned.version.phase,'merged');assert.equal(returned.acceptance.check.passed,true);assert.equal(returned.generation.check.passed,true);
assert.deepEqual(returned.acceptance.evidence,aHistory.acceptance.evidence);
assert.deepEqual(returned.generation,unwrap(await read('queryHistory',{project,version:versionA})).generation);
const next=await ok('version.create',{version:'v0.4'});assert.equal(next.version,'v0.4');
const active=unwrap(await readVersionHeader({project}));assert.equal(active.basedOn,versionA);
assert.deepEqual(tree(evidenceDirectory(versionA)),aEvidence);
for(const later of [versionB,versionC]){
  assert.deepEqual(tree(evidenceDirectory(later)),{});
  assert.equal(fs.existsSync(evidenceReference(later)),false);
}
console.log(JSON.stringify({ok:true,reports,observations,returnedToA:true,retainedLaterTagNotActive:true,
  numericHistory:[versionA,versionC,versionB],corruptionCases:5,parentAndChildIndependent:true,relocatedHistory:true}));
`;

async function runReadviewLifecycle(script: string, project: Protocol.ProjectContext, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const entrypoint = pathToFileURL(path.join(SOURCE_ROOT, "dist", "src", "index.js")).href;
    const child = spawn(process.execPath, [script, entrypoint, JSON.stringify(project), ...args], {
      cwd: project.cwd, env: process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    activeChildren.add(child);
    let stdout = "", stderr = "";
    child.stdout!.setEncoding("utf8"); child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (value: string) => { stdout += value; });
    child.stderr!.on("data", (value: string) => { stderr += value; });
    child.once("error", (error) => { activeChildren.delete(child); reject(error); });
    child.once("close", (status) => { activeChildren.delete(child); resolve({ status, stdout, stderr }); });
  });
}

async function cleanupReadviewFixtures(): Promise<void> {
  await Promise.all([...activeChildren].map((child) => new Promise<void>((resolve) => {
    child.once("close", () => resolve()); child.kill();
  })));
  vi.restoreAllMocks();
  for (const root of owned) {
    if (retained.has(root)) continue;
    if (path.dirname(path.resolve(root)).toLowerCase() !== TEMP.toLowerCase() || !path.basename(root).startsWith("ait-readview-"))
      throw new Error("Refusing unowned readview cleanup");
    fs.rmSync(root, { recursive: true, force: true });
  }
  owned.clear();
}

describe("module_versioning_version_readview_tests", () => {
  afterEach(cleanupReadviewFixtures);

  it("reads all actual layer phases, independent parent failure, merged numeric history and rollback despite a retained later tag", { timeout: 600_000 }, async () => {
    await fixture(async ({ root, home, project }) => {
      useOriginalGraph(project);
      const script = path.join(home, "readview-lifecycle.mjs");
      fs.writeFileSync(script, READVIEW_FLOW_PLANNER + "\n" + READVIEW_FLOW_CONTROLLER);
      const result = await runReadviewLifecycle(script, project);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const report = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!);
      expect(report).toMatchObject({ ok: true, returnedToA: true, retainedLaterTagNotActive: true,
        numericHistory: ["v0.2", "v0.3", "v0.10"], corruptionCases: 5, parentAndChildIndependent: true, relocatedHistory: true });
      expect(report.reports.map((entry: { version: string }) => entry.version)).toEqual(["v0.2", "v0.10", "v0.3"]);
      for (const version of ["v0.2", "v0.10", "v0.3"]) {
        for (const phase of ["empty", "prd-creating", "prd-confirm", "fsd-creating", "fsd-confirm", "tdd-creating", "tdd-confirm", "version-confirmed"]) {
          expect(report.observations.some((entry: { version: string; phase?: string }) => entry.version === version && entry.phase === phase), version + ":" + phase).toBe(true);
        }
      }
      expect(fs.existsSync(path.join(root, "project-docs", "docs", "prd", "[PRD]-product.md"))).toBe(true);
    });
  });
  it("reads exact sources and actions for two same-file FSD targets across two PRD confirmations", { timeout: 180_000 }, async () => {
    await fixture(async ({ root, project }) => {
      const version = { kind: "version", id: VERSION } as const;
      useOriginalGraph(project);
      const prd = "[PRD]-readview_targets", fsd = "[FSD]-readview_targets";
      const consumerSource = prd + ":consumer", providerSource = prd + ":provider";
      const consumer = fsd + ":consumer", provider = fsd + ":provider", test = fsd + ":TEST";
      const prdIds = [prd, consumerSource, providerSource], fsdIds = [fsd, consumer, provider, test];
      const scopes = { prd: { kind: "prd", file: "prd/" + prd + ".md" },
        fsd: { kind: "fsd", file: "fsd/" + fsd + ".md", parent: prd } } as const;
      const request = "核对同一模块中提供方和使用方各自的确认来源与设计状态。";
      const emptyGraph = (): Specs.GraphDelta => ({ nodes: { set: [], remove: [] }, add: [], remove: [],
        artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] },
        interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } });
      const snapshot = async () => data(await readMutationSnapshot({ project, version }), "read the current design and batch history");
      const review = async (layer: "prd" | "fsd") => data(await reviewLayer({ project, layer, scope: scopes[layer], request }),
        "discuss the actual " + layer + " file");
      const apply = async (layer: "prd" | "fsd", contextToken: string, decisions: Specs.Decision[], graph = emptyGraph()) => {
        const result = await applyLayerDecision({ project, layer, request, contextToken, changes: { decisions, graph } });
        return data(result, result.ok ? "apply " + layer + " decisions" : "apply " + layer + " decisions " + JSON.stringify(result.details?.issues));
      };
      const birth = async (layer: "prd" | "fsd", ids: string[], bodies: string[], graph: Specs.GraphDelta) => {
        const { file } = scopes[layer];
        graph.nodes.set = ids.map((id, index) => ({ id, file, layer, containingChunk: index === 0 ? null : ids[0]!,
          role: index === 0 ? "root" : id === test ? "test" : "responsibility" }));
        await apply(layer, (await review(layer)).contextToken, ids.map((id, index) => ({ id, action: "add",
          reason: "Establish an independently reviewable requirement or responsibility",
          content: "<!-- @id:" + id + " -->\n" + bodies[index], placement: { file, after: ids[index - 1] ?? null } })), graph);
      };
      const modify = (taken: Specs.MutationSnapshot, id: string, note: string, content?: string): Specs.Decision => {
        const chunk = taken.semantic.chunks.find((entry) => entry.id === id)!;
        const document = taken.semantic.documents.find(({ file }) => file === chunk.file)!;
        return { id, action: "modify", reason: note, before: { file: document.file, documentSha256: document.sha256,
          range: document.chunks.find((entry) => entry.id === id)! }, content: content ?? (chunk.content + "\n" + note + "\n") };
      };
      const body = (taken: Specs.MutationSnapshot, id: string) => taken.semantic.chunks.find((entry) => entry.id === id)!.content;
      const requirement = (title: string, responsibility: string) => "## " + title + "\n" +
        "**用户故事:** 作为维护者，我希望" + responsibility + "，以便保留独立的验收依据。\n" +
        "### 验收标准\n1. WHEN 查询该职责 THEN 系统 SHALL 返回其对应的确认来源。\n";
      const design = (title: string, symbol: string, text: string) =>
        "## " + title + "\n" + text + "\n### 对外接口\nexport function " + symbol + "(input: string): Promise<string>;\n";
      data(await openVersion({ project, version: VERSION }), "open the real version");
      await birth("prd", prdIds, ["## 来源产品\n展示真实的确认前后值。\n", requirement("使用方需求", "核对使用方的确认"),
        requirement("提供方需求", "核对提供方的确认")], emptyGraph());
      data(await confirmLayer({ project, layer: "prd" }), "confirm the initial requirements");
      const graph = emptyGraph();
      graph.add.push({ src: prd, dst: fsd, rel: "derives" }, { src: consumerSource, dst: consumer, rel: "derives" },
        { src: providerSource, dst: provider, rel: "derives" }, { src: consumer, dst: provider, rel: "depends_on" });
      const providerExport = { boundary: provider, symbol: "readConfirmation", definition: provider, implementation: provider };
      graph.interfaceExports.set.push(providerExport);
      graph.dependencyUses.set.push({ consumer, provider, symbols: ["readConfirmation"], boundaryConsumer: consumer, boundaryProvider: provider });
      await birth("fsd", fsdIds, [design("同文件的职责", "readModule", "定义两项可独立受理的职责。"),
        design("使用方职责", "readConsumer", "使用提供方契约核对确认来源。"),
        design("提供方职责", "readConfirmation", "提供所选确认的来源事实。"),
        design("模块 TEST", "verifyModule", "1. WHEN 分别受理两项职责 THEN 系统 SHALL 保留各自的来源与等待状态。")], graph);

      const sourceQuery = { project, version: VERSION, layer: "prd" } as const;
      const readBodies = (confirmationId: string) => readLayerConfirmations({ ...sourceQuery,
        sources: [{ confirmationId, sourceIds: [consumerSource, providerSource] }] });
      const confirmRequirements = async (consumerNote: string, providerNote: string) => {
        const before = await snapshot();
        data(await reopenLayer({ project, layer: "prd" }), "reopen the requirements with their bodies intact");
        await apply("prd", (await review("prd")).contextToken, [modify(before, consumerSource, consumerNote)]);
        const afterConsumer = await snapshot();
        await apply("prd", (await review("prd")).contextToken, [modify(afterConsumer, providerSource, providerNote)]);
        const after = await snapshot();
        const consumerBatch = afterConsumer.history!.batches.at(-1)!.id;
        const providerBatch = after.history!.batches.at(-1)!.id;
        expect(consumerBatch).not.toBe(providerBatch);
        data(await confirmLayer({ project, layer: "prd" }), "confirm the two independently applied requirements");
        const bytes = tree(root);
        const confirmations = data(await readLayerConfirmations({ ...sourceQuery, projection: "identities" }), "confirmed PRD identities");
        const confirmation = confirmations.at(-1)!;
        expect(confirmation.batchIds).toEqual([consumerBatch, providerBatch]);
        expect(confirmation.changedChunks).toEqual([consumerSource, providerSource]);
        const sources = data(await readBodies(confirmation.id), "read exact selected confirmation bodies");
        expect(sources).toHaveLength(1);
        const selected = sources[0]!;
        expect(selected.id).toBe(confirmation.id);
        const ids = [consumerSource, providerSource];
        expect(selected.before.chunks.map(({ id, content }) => [id, content])).toEqual(ids.map((id) => [id, body(before, id)]));
        expect(selected.after.chunks.map(({ id, content }) => [id, content])).toEqual(ids.map((id) => [id, body(after, id)]));
        expect(selected.after.chunks[0]!.content).toContain(consumerNote);
        expect(selected.after.chunks[1]!.content).toContain(providerNote);
        expect(tree(root)).toEqual(bytes);
        return { confirmation, selected, consumerBatch, providerBatch };
      };

      type Target = NonNullable<PendingScope["targets"]>[number];
      const observe = async (phase: "prd-confirm" | "fsd-creating", providerAction: "add" | "modify", expected: Target[]) => {
        const bytes = tree(root);
        const state = data(await queryProjectState({ project }), "query detailed project state");
        const detailed = data(await readVersionSnapshot({ project, version: VERSION }), "query recorded chunk actions");
        const session = await executeOperation(root, "session.get", undefined);
        const inspection = await executeOperation(root, "version.inspect", { version: VERSION }) as VersionInspection & EvolutionInspection;
        expect(detailed).toMatchObject({ version: VERSION, phase, basedOn: null });
        expect(state.version?.chunkStates).toEqual(detailed.chunkStates);
        expect(detailed.chunkStates.map(({ id, layer, action }) => ({ id, layer, action })).sort((a, b) => a.id.localeCompare(b.id)))
          .toEqual([{ id: prd, layer: "prd", action: "add" }, { id: consumerSource, layer: "prd", action: "modify" },
            { id: providerSource, layer: "prd", action: "modify" }, ...fsdIds.map((id) => ({ id, layer: "fsd", action: id === provider ? providerAction : "add" }))]
            .sort((a, b) => a.id.localeCompare(b.id)));
        expect(state.layers.find(({ layer }) => layer === "prd")?.committed).toEqual(expect.arrayContaining([consumerSource, providerSource]));
        expect(state.layers.find(({ layer }) => layer === "fsd")).toEqual({ layer: "fsd", working: [...fsdIds].sort(), staged: [], committed: [] });
        for (const row of state.layers) {
          for (const actionState of ["working", "staged", "committed"] as const) {
            const ids = detailed.chunkStates.filter(({ layer, state }) => layer === row.layer && state === actionState).map(({ id }) => id);
            expect(row[actionState]).toEqual(ids.sort());
          }
        }
        const counts = Object.fromEntries(state.layers.map(({ layer, working, staged, committed }) =>
          [layer, { working: working.length, staged: staged.length, committed: committed.length }]));
        expect(session).toMatchObject({ active_version: VERSION, phase, baseline_empty: true });
        expect(session).toHaveProperty("layers", counts);
        expect(inspection).toMatchObject({ version: VERSION, phase, based_on: null });
        expect(inspection.evolution!.pending.filter(({ file, targets }) => file === scopes.fsd.file && targets !== undefined)
          .map(({ file, root_id, layer, causes, targets }) => ({ file, root_id, layer, causes, targets })))
          .toEqual(expected.map((target) => ({ file: scopes.fsd.file, root_id: fsd, layer: "fsd", causes: [target.id], targets: [target] })));
        expect(tree(root)).toEqual(bytes);
        return detailed.chunkStates;
      };
      const targets = ({ confirmation, consumerBatch, providerBatch }: Awaited<ReturnType<typeof confirmRequirements>>): [Target, Target] => [
        { id: consumer, state: "blocked", blocked_by: [provider], sources: [
          { source_id: consumerSource, confirmation_id: confirmation.id, batch_id: consumerBatch }] },
        { id: provider, state: "ready", blocked_by: [], sources: [
          { source_id: providerSource, confirmation_id: confirmation.id, batch_id: providerBatch }] },
      ];
      const ready = (target: Target): Target => ({ ...target, state: "ready", blocked_by: [] });
      const accept = async (id: string, decisions: Specs.Decision[], graph = emptyGraph()) => {
        const discussion = await review("fsd");
        expect(discussion.input.requiredDecisions).toEqual([id]);
        await apply("fsd", discussion.contextToken, decisions, graph);
      };

      const first = await confirmRequirements("Use the first independent consumer criterion.", "Publish the first provider criterion.");
      const [firstConsumer, firstProvider] = targets(first);
      await observe("prd-confirm", "add", [firstConsumer, firstProvider]);
      const beforeProvider = await snapshot();
      const originalSignature = "export function readConfirmation(input: string): Promise<string>;";
      const revisedSignature = 'export function readConfirmation(input: string, projection?: "identities" | "bodies"): Promise<string>;';
      const providerText = body(beforeProvider, provider);
      expect(providerText).toContain(originalSignature + "\n");
      expect(beforeProvider.semantic.interfaceExports).toEqual([{ ...providerExport, contractSha256: hash(Buffer.from(originalSignature + "\n")) }]);
      const revisedGraph = emptyGraph();
      revisedGraph.interfaceExports.set.push(providerExport);
      await accept(provider, [modify(beforeProvider, provider, "Publish the accepted provider signature.",
        providerText.replace(originalSignature, revisedSignature))], revisedGraph);
      const afterProvider = await snapshot();
      expect(body(afterProvider, provider)).toContain(revisedSignature + "\n");
      expect(afterProvider.semantic.interfaceExports).toEqual([{ ...providerExport, contractSha256: hash(Buffer.from(revisedSignature + "\n")) }]);
      expect(afterProvider.semantic.dependencyUses).toEqual(beforeProvider.semantic.dependencyUses);
      const firstActions = await observe("fsd-creating", "modify", [ready(firstConsumer)]);
      await accept(consumer, []);
      expect(await observe("fsd-creating", "modify", [])).toEqual(firstActions);

      const second = await confirmRequirements("Use the second independent consumer criterion.", "Publish the second provider criterion.");
      expect(second.confirmation.id).not.toBe(first.confirmation.id);
      expect(second.selected.before.chunks.map(({ id, content }) => [id, content]))
        .toEqual(first.selected.after.chunks.map(({ id, content }) => [id, content]));
      const bytes = tree(root);
      expect(data(await readBodies(first.confirmation.id), "first confirmation still selects its own historical source")).toEqual([first.selected]);
      expect(tree(root)).toEqual(bytes);
      const [secondConsumer, secondProvider] = targets(second);
      const secondActions = await observe("prd-confirm", "modify", [secondConsumer, secondProvider]);
      await accept(provider, []);
      expect(await observe("fsd-creating", "modify", [ready(secondConsumer)])).toEqual(secondActions);
      await accept(consumer, []);
      expect(await observe("fsd-creating", "modify", [])).toEqual(secondActions);
    });
  });
});

describe("module_versioning_new_model_tests | direct file owners and sparse graph changes", () => {
  afterEach(cleanupReadviewFixtures);

  it("reads direct file owners and sparse changes from the selected working and merged graphs", { timeout: 180_000 }, async () => {
    await fixture(async ({ root, home, project }) => {
      const childProcess: typeof import("node:child_process") = createRequire(import.meta.url)("node:child_process");
      const prd = "[PRD]-readview_roles", requirement = prd + ":format";
      const parent = "[FSD]-readview_roles", parentDuty = parent + ":display", parentTest = parent + ":TEST";
      const leaf = "[FSD]-readview_roles-display", leafDuty = leaf + ":format", leafTest = leaf + ":TEST";
      const implementation = "[TDD]-readview_format", format = implementation + ":format", unitTest = implementation + ":TEST";
      const prdFile = "prd/" + prd + ".md", parentFile = "fsd/" + parent + ".md";
      const leafFile = "fsd/" + leaf + ".md", tddFile = "tdd/" + implementation + ".md";
      const implementationPath = "src/readview-format.cjs", unitPath = "tests/readview-format-unit.cjs";
      const leafPath = "tests/readview-display-module.cjs", parentPath = "tests/readview-root-module.cjs";
      const request = "对普通制品、文件单测和两层模块验收分别核对实际文件、状态及历史。";
      const version = { kind: "version", id: VERSION } as const;
      const next = { kind: "version", id: "v1.1" } as const;
      const work = { kind: "version", id: "v1.2" } as const;
      const baseline = { kind: "baseline" } as const;
      const docsRepository = path.dirname(project.docsRoot);
      fs.writeFileSync(path.join(root, ".gitignore"), "project-docs/\n");
      initRepo(root);
      gitCommitAll(root, "initialize the readview host baseline");
      const initialHost = git(root, ["rev-parse", "HEAD"]);
      const initialDocs = git(docsRepository, ["rev-parse", "HEAD"]);
      const versionPlan = (id: string) => path.join(project.metaRoot, "acceptance", id, "plan.local.json");
      const runLog = path.join(home, "direct-test-starts.txt");
      const runEvents = () => fs.readFileSync(runLog, "utf8").trim().split("\n").filter(Boolean);
      const failMarker = (run: string) => path.join(home, "fail-" + run);
      const trackedTest = (run: string, checks: string) => `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(runLog)}, ${JSON.stringify(run + "\n")});
${checks}
if (fs.existsSync(${JSON.stringify(failMarker(run))})) process.exitCode = 7;
`;
      const snapshot = async (selected: Protocol.VersionRef) =>
        data(await readSpecSnapshot({ project, version: selected }), "read graph for " + JSON.stringify(selected));
      const emptyGraph = (): Specs.GraphDelta => ({ nodes: { set: [], remove: [] }, add: [], remove: [],
        artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] },
        interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } });
      const coverage = (test: string, kind: Specs.TestCoverage["kind"], subject: string, run: string): Specs.TestCoverage => ({
        test, kind, subjects: [subject], testTdds: [], childTests: [], unitTargets: [],
        requiredRuns: [{ id: run, scenario: null, execution: { select: "file" } }],
      });
      const writeDesign = async (scope: Parameters<typeof reviewLayer>[0]["scope"], graph: Specs.GraphDelta,
        chunks: { id: string; role: Specs.NodeFact["role"]; body: string }[], originalRequest = request) => {
        const layer = scope.kind === "decompose" ? "fsd" : scope.kind;
        const input = { project, layer, request: originalRequest };
        const discussion = data(await reviewLayer({ ...input, scope }), "discuss " + scope.file);
        graph.nodes.set = chunks.map(({ id, role }) => ({ id, file: scope.file, layer, role,
          containingChunk: role === "root" ? null : chunks[0]!.id }));
        const decisions: Specs.Decision[] = chunks.map(({ id, body }, index) => ({ id, action: "add", reason: originalRequest,
          placement: { file: scope.file, after: chunks[index - 1]?.id ?? null }, content: "<!-- @id:" + id + " -->\n" + body + "\n" }));
        data(await applyLayerDecision({ ...input, contextToken: discussion.contextToken, changes: { graph, decisions } }),
          "apply " + scope.file);
      };
      const confirm = async (layer: Protocol.Layer) => {
        expect(data(await confirmLayer({ project, layer }), "confirm " + layer).phase).toBe(layer + "-confirm");
      };
      const versionStatus = (id: string) => executeOperation(root, "version.status", { version: id }) as Promise<VersionStatus>;
      const generationStatus = (id: string) => executeOperation(root, "generation.status", { version: id }) as Promise<GenerationStatus>;
      const inspect = (id: string) => executeOperation(root, "version.inspect", { version: id }) as Promise<VersionInspection & EvolutionInspection>;
      const prepareParent = (selected?: string) => prepareGeneration({ project, owner: parentTest,
        ...(selected === undefined ? {} : { version: selected }) });
      const expectNoGeneration = async (actions: () => Promise<void>) => {
        const before = tree(project.metaRoot);
        const reads = vi.spyOn(fsDefault.promises, "readFile");
        try {
          await actions();
          expect(reads.mock.calls.filter(([file]) => /\.(?:md|cjs)$/.test(String(file)))).toEqual([]);
        } finally { reads.mockRestore(); }
        expect(tree(project.metaRoot)).toEqual(before);
      };

      await expectNoGeneration(async () => {
        expect(await prepareParent()).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
        expect(await confirmVersion({ project, version: VERSION, accepted: true })).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
      });
      expect(await snapshot(baseline)).toMatchObject({ graphSchema: "ait-specgraph/2", chunks: [], artifacts: [], testCoverage: [] });
      data(await openVersion({ project, version: VERSION }), "open the new-format project");
      await writeDesign({ kind: "prd", file: prdFile }, emptyGraph(), [
        { id: prd, role: "root", body: "## 规格状态产品\n按实际文件展示来源。" },
        { id: requirement, role: "responsibility", body: "## 显示阶段\n**用户故事:** 作为维护者，我希望读取阶段与其证明文件。\n### 验收标准\n1. WHEN 阶段已确认 THEN 系统 SHALL 显示其实际状态。" },
      ]);
      await confirm("prd");
      const parentCoverage = coverage(parentTest, "module", parentDuty, "readview_parent");
      const parentGraph = emptyGraph();
      parentGraph.add.push({ src: prd, dst: parent, rel: "derives" });
      parentGraph.artifactBindings.set.push({ owner: parentTest, target: parentPath });
      parentGraph.testCoverage.set.push(parentCoverage);
      await writeDesign({ kind: "fsd", file: parentFile, parent: prd }, parentGraph, [
        { id: parent, role: "root", body: "## 版本状态模块\n公开入口 formatStages 接收一组阶段并按原顺序展示。\n### 对外接口\n" },
        { id: parentDuty, role: "responsibility", body: "## 展示子模块\n子模块负责格式化单个阶段和成组阶段。\n### 对外接口\n" },
        { id: parentTest, role: "test", body: "## TEST 根模块验收\n1. WHEN 组合阶段显示 THEN 验收 SHALL 核对两个阶段的完整输出顺序。\n### 对外接口\n" },
      ]);
      const leafGroups = { readview_leaf: "format-stage", readview_leaf_invalid: "reject-invalid-stage" };
      const leafCoverage: Specs.TestCoverage = {
        ...coverage(leafTest, "module", leafDuty, "readview_leaf"),
        requiredRuns: Object.entries(leafGroups).map(([id, group]) => ({ id, scenario: null, execution: { select: { group } } })),
      };
      const leafGraph = emptyGraph();
      leafGraph.add.push({ src: parentDuty, dst: leaf, rel: "decomposes" });
      leafGraph.artifactBindings.set.push({ owner: leafTest, target: leafPath });
      leafGraph.testCoverage.set.push(leafCoverage, { ...parentCoverage, childTests: [leafTest] });
      await writeDesign({ kind: "decompose", file: leafFile, parent: parentDuty, childRoot: leaf }, leafGraph, [
        { id: leaf, role: "root", body: "## 显示模块\n### 对外接口\n" },
        { id: leafDuty, role: "responsibility", body: "## 阶段格式\n显示已确认或工作中的阶段，并保持成组输入的顺序。\n### 对外接口\n" },
        { id: leafTest, role: "test", body: "## TEST 叶模块验收\n1. WHEN 格式化阶段 THEN 验收 SHALL 核对阶段文本及非法输入。\n### 对外接口\n" },
      ]);
      await confirm("fsd");
      const tddGraph = emptyGraph();
      tddGraph.add.push({ src: leafDuty, dst: implementation, rel: "details" });
      tddGraph.artifactBindings.set.push({ owner: implementation, target: implementationPath }, { owner: unitTest, target: unitPath });
      tddGraph.testCoverage.set.push(coverage(unitTest, "unit", implementation, "readview_unit"), { ...leafCoverage, unitTargets: [unitTest] });
      const tddScope = { kind: "tdd", file: tddFile, parent: leafDuty } as const;
      await writeDesign(tddScope, tddGraph, [
        { id: implementation, role: "root", body: "## 阶段显示文件\n严格接收字符串阶段名称。" },
        { id: format, role: "responsibility", body: "## 结果格式\n返回 stage: 前缀和原阶段名称，成组输出按输入顺序以空格、斜杠、空格连接。" },
        { id: unitTest, role: "test", body: "## TEST 文件验证\n1. WHEN 输入 confirmed THEN 单测 SHALL 核对精确的 stage:confirmed 输出。" },
      ]);
      // The implementation birth supplies unit coverage for the existing leaf TEST. Confirm the affected designs through their own scopes.
      data(await reopenLayer({ project, layer: "fsd" }), "reopen module coverage for its newly linked unit");
      await writeDesign({ kind: "fsd", file: parentFile, parent: prd }, emptyGraph(), []);
      await writeDesign({ kind: "decompose", file: leafFile, parent: parentDuty, childRoot: leaf }, emptyGraph(), []);
      await confirm("fsd");
      await writeDesign(tddScope, emptyGraph(), []);
      await confirm("tdd");

      const subjects = [prd, requirement, parent, parentDuty, parentTest, leaf, leafDuty, leafTest, implementation, format, unitTest].sort();
      const working = data(await queryProjectState({ project }), "working version state after design");
      expect(working.version?.chunkStates.map(({ id, state, action }) => [id, state, action]).sort())
        .toEqual(subjects.map((id) => [id, "committed", "add"]));
      const workingStatus = await versionStatus(VERSION);
      expect(workingStatus).toMatchObject({ phase: "tdd-confirm", graph_schema: "ait-specgraph/2" });
      expect(workingStatus.by_action).toEqual({ add: 11 });
      expect([...workingStatus.committed].sort()).toEqual(subjects);
      const activeGraph = await snapshot(version);
      expect(activeGraph.edges).toEqual(expect.arrayContaining([
        { src: prd, dst: parent, rel: "derives" }, { src: parentDuty, dst: leaf, rel: "decomposes" },
        { src: leafDuty, dst: implementation, rel: "details" },
      ]));
      expect(activeGraph.edges).toHaveLength(3);
      expect(activeGraph.chunks.filter(({ file }) => file === tddFile).map(({ id, role, containingChunk }) => ({ id, role, containingChunk })))
        .toEqual(expect.arrayContaining([
          { id: implementation, role: "root", containingChunk: null }, { id: format, role: "responsibility", containingChunk: implementation },
          { id: unitTest, role: "test", containingChunk: implementation },
        ]));
      expect(activeGraph.testCoverage).toEqual(expect.arrayContaining([
        { ...parentCoverage, childTests: [leafTest] }, { ...leafCoverage, unitTargets: [unitTest] },
        coverage(unitTest, "unit", implementation, "readview_unit"),
      ]));
      expect(activeGraph.testCoverage).toHaveLength(3);
      const leafTrace = path.join(home, "run-events.jsonl");
      const leafStarts = () => readTrace<{ runId: string; pid: number }>(leafTrace);
      const expectSharedLeafSession = (offset: number) => {
        const starts = leafStarts().slice(offset);
        expect(starts.map(({ runId }) => runId).sort()).toEqual(Object.keys(leafGroups).sort());
        expect(starts.map(({ pid }) => pid)).toEqual([starts[0]!.pid, starts[0]!.pid]);
        expect(starts[0]!.pid).not.toBe(process.pid);
      };
      const leafProgram = (extraChecks = "") => {
        const check = (name: string, body: string) => [
          "fs.appendFileSync(" + JSON.stringify(runLog) + ", " + JSON.stringify(name + "\n") + ");",
          "const { format } = require('../src/readview-format.cjs');",
          body,
        ].join("\n");
        return sessionTestProgram({
          readview_leaf: check("leaf", "assert.equal(format('working'), 'stage:working');" + extraChecks),
          readview_leaf_invalid: check("leaf-invalid", "assert.throws(() => format(null), TypeError);"),
        }, leafGroups)
          .replace("path.join(cwd, file)", "path.join(" + JSON.stringify(home) + ", file)")
          .replace("path.join(cwd, 'fail-' + runId)", "path.join(" + JSON.stringify(home) + ", 'fail-' + runId)")
          .replace("status: 'failed', exitCode: 23", "status: 'failed', exitCode: 7");
      };
      const artifacts = [
        { id: implementation, file: tddFile, target: implementationPath, kind: "tdd-root", bytes:
          "exports.format = stage => { if (typeof stage !== 'string') throw new TypeError('stage'); return 'stage:' + stage; };\n" +
          "exports.formatStages = stages => stages.map(exports.format).join(' / ');\n" },
        { id: unitTest, file: tddFile, target: unitPath, kind: "tdd-test", bytes: trackedTest("unit",
          "require('node:assert/strict').equal(require('../src/readview-format.cjs').format('confirmed'), 'stage:confirmed');") },
        { id: leafTest, file: leafFile, target: leafPath, kind: "fsd-test", bytes: leafProgram() },
        { id: parentTest, file: parentFile, target: parentPath, kind: "fsd-test", bytes: trackedTest("parent",
          "const assert = require('node:assert/strict'); const { formatStages } = require('../src/readview-format.cjs'); " +
          "assert.equal(formatStages(['working', 'confirmed']), 'stage:working / stage:confirmed');") },
      ] as const;
      const ownerFields = (artifact: (typeof artifacts)[number]) => ({ owner_chunk_id: artifact.id, owner_file: artifact.file,
        owner_kind: artifact.kind, target_file: artifact.target });
      const assertGeneration = async (id: string, generated: boolean) => {
        const status = await generationStatus(id);
        expect(status.items).toHaveLength(artifacts.length);
        for (const artifact of artifacts) {
          const item = status.items.find(({ target_file }) => target_file === artifact.target);
          expect(item).toMatchObject({ ...ownerFields(artifact), receipt_present: generated,
            delivery_present: generated, artifact_state: generated ? "loaded" : "absent" });
          if (artifact.kind === "tdd-root") expect(item).toHaveProperty("tdd_root", implementation);
          else expect(item).not.toHaveProperty("tdd_root");
        }
      };
      const runs = [
        { id: "readview_unit", testChunkId: unitTest, target: unitPath, execution: { select: "file" } },
        ...leafCoverage.requiredRuns.map(({ id, execution }) => ({ id, testChunkId: leafTest, target: leafPath, execution })),
        { id: "readview_parent", testChunkId: parentTest, target: parentPath, execution: { select: "file" } },
      ];
      const requiredRuns = runs.map(({ id, testChunkId, target, execution }) => ({
        id, test_chunk: testChunkId, scenario_chunk: null, file: target, execution,
      }));
      const testRunByFile = new Map([
        [path.resolve(root, unitPath), "readview_unit"],
        [path.resolve(root, leafPath), "readview_leaf"],
        [path.resolve(root, parentPath), "readview_parent"],
      ]);
      const specBodyPath = (file: unknown): string | null => {
        const name = file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString("utf8") : file;
        if (typeof name !== "string") return null;
        const relative = path.relative(root, path.resolve(root, name)).split(path.sep).join("/");
        return /^project-docs\/(?:(?:docs|versions\/v\d+\.\d+)\/(?:prd|fsd|tdd)\/|\.meta\/spec-lifecycle\/v\d+\.\d+\/documents\/).+\.md$/iu.test(relative) ? relative : null;
      };
      const observeSelection = async <T>(label: string, action: () => Promise<T>, firstRun?: string): Promise<T> => {
        const reads = vi.spyOn(fsDefault.promises, "readFile");
        const opens = vi.spyOn(fsDefault.promises, "open");
        const syncReads = vi.spyOn(fsDefault, "readFileSync");
        const syncOpens = vi.spyOn(fsDefault, "openSync");
        const starts = vi.spyOn(childProcess, "spawn");
        syncBuiltinESMExports();
        let result: T;
        let launches: string[];
        let specifications: string[];
        try {
          result = await action();
          launches = starts.mock.calls.flatMap(([, args, options]) => {
            if (Array.isArray(args) && args.includes("--list-groups")) return [];
            const argument = Array.isArray(args) ? args[0] : undefined;
            if (argument === undefined || typeof options?.cwd !== "string" || path.relative(root, options.cwd) !== "") return [];
            const run = testRunByFile.get(path.resolve(root, argument));
            return run === undefined ? [] : [run];
          });
          specifications = [reads, opens, syncReads, syncOpens].flatMap((spy) => spy.mock.calls.flatMap(([file]) => {
            const relative = specBodyPath(file);
            return relative === null ? [] : [relative];
          }));
        } finally {
          starts.mockRestore(); syncOpens.mockRestore(); syncReads.mockRestore(); opens.mockRestore(); reads.mockRestore();
          syncBuiltinESMExports();
        }
        expect(specifications, label + " specification body reads").toEqual([]);
        expect(launches[0], label + " first TEST launch").toBe(firstRun);
        return result;
      };
      const runner = { protocol: "ait-test-runner/1", file: ["node", "{file}"],
        list: ["node", "{file}", "--list-groups"], session: ["node", "{file}", "--session"], timeoutMs: 10_000 };
      const registered = await observeSelection("register the shared runner", () =>
        executeOperation(root, "acceptance.set", { runner }));
      const after = new Map([
        ["readview_unit", []], ["readview_leaf", ["readview_unit"]], ["readview_leaf_invalid", ["readview_unit"]],
        ["readview_parent", ["readview_leaf", "readview_leaf_invalid"]],
      ]);
      expect(registered).toMatchObject({ command: null, layered: {
        version: VERSION, required_runs: expect.arrayContaining(requiredRuns), complete: false, evidence: [],
        plan: { protocol: "spec-evolution/1", version: VERSION, runs: expect.arrayContaining(
          runs.map(({ id, testChunkId, target }) => ({ id, testChunkId,
            argv: testChunkId === leafTest ? ["node", target, "--session"] : ["node", target],
            after: after.get(id), timeoutMs: 10_000 }))),
        },
      } });
      const currentRuns = (await inspect(VERSION)).acceptance?.required_runs;
      expect(currentRuns).toEqual(expect.arrayContaining(requiredRuns));
      expect(currentRuns).toHaveLength(runs.length);
      expect(currentRuns?.every((run) => !Object.hasOwn(run, "test_tdd_root"))).toBe(true);
      expect(fs.existsSync(versionPlan(VERSION))).toBe(false);
      await assertGeneration(VERSION, false);
      const unitFile = path.join(root, unitPath);
      expect(fs.existsSync(unitFile)).toBe(false);
      let priorParentToken = "";
      for (const artifact of artifacts) {
        const delivery = await executeOperation(root, "delivery.prepare", { version: VERSION, ownerChunkId: artifact.id }) as MemoryDelivery;
        expect(delivery).toMatchObject(ownerFields(artifact));
        if (artifact.id === parentTest) {
          priorParentToken = delivery.generation_token;
          expect(delivery.content).toContain("公开入口 formatStages");
          expect(delivery.content).toContain("核对两个阶段的完整输出顺序");
          expect(delivery.content).not.toContain("核对阶段文本及非法输入");
          expect(delivery.content).not.toContain("核对精确的 stage:confirmed 输出");
        }
        const target = path.join(root, artifact.target);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, artifact.bytes);
        const receipt = await executeOperation(root, "generation.registerReceipt", { generationToken: delivery.generation_token });
        expect(receipt).toMatchObject({ ...ownerFields(artifact), artifact_sha256: hash(Buffer.from(artifact.bytes)) });
      }
      await assertGeneration(VERSION, true);
      const initial = data(await queryProjectState({ project }), "current evidence for direct owners");
      expect(initial.generation?.receipts.map(({ owner, ownerFile, target, artifactAction }) => ({ owner, ownerFile, target, artifactAction })))
        .toEqual(expect.arrayContaining(artifacts.map(({ id, file, target }) => ({ owner: id, ownerFile: file, target, artifactAction: "write" }))));
      expect(initial.generation?.receipts).toHaveLength(artifacts.length);

      const unitArtifact = artifacts[1];
      const originals = data(await readVersionArtifacts({ project, version: VERSION }), "read saved originals before unit TEST revert");
      expect(originals.entries).toContainEqual(expect.objectContaining({
        owner: unitTest, ownerFile: tddFile, target: unitPath, state: "absent",
      }));
      const revertTarget = { kind: "artifacts" as const, version: VERSION, owners: [unitTest] };
      const confirmedTdd = data(await readLayerConfirmations({ project, version: VERSION, layer: "tdd" }),
        "read the accepted TDD before unit TEST revert");
      const beforePreview = tree(root);
      const hostBeforeRevert = treeDigest(root, [".git", "project-docs"]);
      const preview = data(await planRevert({ project, target: revertTarget }), "preview a revert of the unit TEST owner alone");
      expect(preview).toMatchObject({ target: revertTarget, preserveSpecs: true, invalidatedVersions: [], repositories: [], issues: [] });
      expect(preview.files.filter((file) => !file.startsWith("project-docs/"))).toEqual([unitPath]);
      expect(tree(root)).toEqual(beforePreview);
      const restored = data(await executeRevert({ project, target: revertTarget, confirm: true, expectedFingerprint: preview.fingerprint }),
        "restore the original absence of the unit TEST artifact");
      expect(restored).toMatchObject({ kind: "artifacts", restoredVersion: VERSION, files: preview.files, phase: "tdd-confirm", remoteChanged: false });
      expect(fs.existsSync(unitFile)).toBe(false);
      const expectedHost = new Map(hostBeforeRevert);
      expectedHost.delete(path.relative(root, unitFile));
      expectSameDigest(expectedHost, treeDigest(root, [".git", "project-docs"]));
      expect(await snapshot(version)).toEqual(activeGraph);
      expect(data(await readLayerConfirmations({ project, version: VERSION, layer: "tdd" }), "read the preserved TDD confirmation"))
        .toEqual(confirmedTdd);
      const reverted = data(await readGenerationRecords({ project, version, mode: "historical" }), "read the selected receipt after revert");
      expect(reverted.receipts).toEqual(initial.generation?.receipts.map((receipt) =>
        receipt.owner === unitTest ? { ...receipt, active: false } : receipt));

      const unitDelivery = await executeOperation(root, "delivery.prepare", { version: VERSION, ownerChunkId: unitTest }) as MemoryDelivery;
      expect(unitDelivery).toMatchObject(ownerFields(unitArtifact));
      fs.writeFileSync(unitFile, unitArtifact.bytes);
      const unitReceipt = await executeOperation(root, "generation.registerReceipt", { generationToken: unitDelivery.generation_token });
      expect(unitReceipt).toMatchObject({ ...ownerFields(unitArtifact), artifact_sha256: hash(Buffer.from(unitArtifact.bytes)) });
      expectSameDigest(hostBeforeRevert, treeDigest(root, [".git", "project-docs"]));
      await assertGeneration(VERSION, true);
      const current = data(await queryProjectState({ project }), "current evidence after redelivery of the unit TEST");
      expect(current.generation?.receipts.filter(({ owner, active }) => owner === unitTest && active)).toEqual([
        expect.objectContaining({ ownerFile: tddFile, target: unitPath, artifactSha256: hash(Buffer.from(unitArtifact.bytes)) }),
      ]);
      const firstFinal = data(await observeSelection("initial final confirmation", () =>
        confirmVersion({ project, version: VERSION, accepted: true }), "readview_unit"), "confirm without observation");
      expect(firstFinal).toMatchObject({ acceptance: { ran: true, passed: true, exitCode: 0 } });
      expect(firstFinal).not.toHaveProperty("observed");
      expect(data(await readFinalConfirmation({ project, version: VERSION }), "read first saved final result")?.result).toEqual(firstFinal);
      const firstRuns = runEvents();
      const allStarts = ["unit", "leaf", "leaf-invalid", "parent"];
      expect(firstRuns).toEqual(allStarts);
      expectSharedLeafSession(0);
      expect(fs.existsSync(versionPlan(VERSION))).toBe(false);
      const firstMerge = await executeOperation(root, "version.merge", { version: VERSION });
      const docsCommit = git(docsRepository, ["rev-parse", "HEAD"]);
      const hostCommit = git(root, ["rev-parse", "HEAD"]);
      expect(firstMerge).toMatchObject({ version: VERSION, git: "committed", tag_created: true, commit: docsCommit });
      expect(git(docsRepository, ["rev-parse", "refs/tags/" + VERSION])).toBe(docsCommit);
      expect(docsCommit).not.toBe(initialDocs);
      expect(hostCommit).not.toBe(initialHost);
      expect(hostCommit).toBe(firstFinal.binding.hostCommit);
      expect(fs.existsSync(versionPlan(VERSION))).toBe(false);
      expect(runEvents()).toEqual(firstRuns);
      expect((await snapshot(baseline)).artifacts).toEqual(activeGraph.artifacts);
      const originalEvidenceDirectory = path.join(project.metaRoot, "evidence", VERSION);
      const originalEvidence = treeDigest(originalEvidenceDirectory);
      expect(originalEvidence.size).toBeGreaterThan(0);

      const registerPriorParent = () => completeGeneration({ project, generationToken: priorParentToken, changedFiles: [parentPath] });
      await expectNoGeneration(async () => {
        expect(await prepareParent(VERSION)).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
        expect(await registerPriorParent()).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
      });
      data(await openVersion({ project, version: next.id }), "open a successor for a child-only TEST change");
      await expectNoGeneration(async () => {
        expect(await prepareParent(next.id)).toMatchObject({ ok: false, code: "TDD_NOT_CONFIRMED" });
        expect(await registerPriorParent()).toMatchObject({ ok: false, code: "TDD_NOT_CONFIRMED" });
        expect(await confirmVersion({ project, version: next.id, accepted: true })).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
      });
      const parentScope = { kind: "fsd", file: parentFile, parent: prd } as const;
      const leafScope = { kind: "decompose", file: leafFile, parent: parentDuty, childRoot: leaf } as const;
      const childOnlyRequest = "仅在叶模块验收中核对空字符串这个内部边界。";
      await writeDesign({ kind: "prd", file: prdFile }, emptyGraph(), [], childOnlyRequest);
      await confirm("prd");
      await writeDesign(parentScope, emptyGraph(), [], childOnlyRequest);
      const fsdInput = { project, layer: "fsd", request: childOnlyRequest } as const;
      const reviseLeafCriterion = async (criterion: string) => {
        const successor = await snapshot(next);
        const leafDocument = successor.documents.find(({ file }) => file === leafFile)!;
        const leafRange = leafDocument.chunks.find(({ id }) => id === leafTest)!;
        const leafCriteria = successor.chunks.find(({ id }) => id === leafTest)!.content;
        const discussion = data(await reviewLayer({ ...fsdInput, scope: leafScope }), "discuss the child-only TEST criterion");
        expect(discussion.input.requiredDecisions).not.toContain(parentTest);
        expect(discussion.input.items).toContainEqual(expect.objectContaining({
          view: "current", content: expect.stringContaining(leafCriteria),
        }));
        const applied = data(await applyLayerDecision({ ...fsdInput, contextToken: discussion.contextToken, changes: {
          decisions: [{ id: leafTest, action: "modify", reason: fsdInput.request,
            before: { file: leafFile, documentSha256: leafDocument.sha256, range: leafRange },
            content: leafCriteria + criterion }],
          graph: emptyGraph(),
        } }), "apply the leaf TEST criterion without a parent design change");
        expect(applied.changed).toEqual([leafTest]);
      };
      await reviseLeafCriterion("\n### 补充场景\n1. WHEN 空字符串作为阶段 THEN 验收 SHALL 核对仅返回 stage: 前缀。\n");
      await confirm("fsd");
      await writeDesign(tddScope, emptyGraph(), [], childOnlyRequest);
      const tddInput = { project, layer: "tdd", request: childOnlyRequest } as const;
      const oldDiscussion = data(await reviewLayer({ ...tddInput, scope: tddScope }), "read an active TDD discussion before rework");
      await confirm("tdd");
      const beforeReopen = await snapshot(next);
      const unchangedArtifacts = artifacts.filter(({ id }) => id !== leafTest);
      const readActiveReuses = async (label: string) => {
        const stored = data(await Generation.readGenerationRecords({ project, version: next }), label);
        const reuses = stored.reuses.filter(({ active }) => active);
        expect(reuses.map(({ target }) => target).sort()).toEqual(unchangedArtifacts.map(({ target }) => target).sort());
        expect(stored.receipts).toEqual([]);
        return reuses;
      };
      const initialReuses = await readActiveReuses("read the successor's first reuse from the merged parent");
      const parentHash = hash(fs.readFileSync(path.join(root, parentPath)));
      const expectReuse = (reuse: Generation.ArtifactReuseRecord, artifact: (typeof artifacts)[number],
        sourceVersion: string, sourceDesign: string) => {
        const { id: owner, file: ownerFile, target } = artifact;
        const bytes = fs.readFileSync(path.join(root, target));
        expect(bytes).toEqual(Buffer.from(artifact.bytes));
        const artifactSha256 = hash(bytes);
        expect(reuse).toMatchObject({ owner, ownerFile, target, version: next.id, sourcePath: target,
          beforeSha256: artifactSha256, artifactSha256, source: { version: sourceVersion, owner, ownerFile, target,
            designFingerprint: sourceDesign, artifactFingerprint: artifactSha256 } });
        if (artifact.id === implementation) expect(reuse).toHaveProperty("tdd", tddFile);
        else {
          expect(reuse).not.toHaveProperty("tdd");
          expect(reuse.source).not.toHaveProperty("tdd");
        }
      };
      for (const artifact of unchangedArtifacts) {
        const reuse = initialReuses.find(({ target }) => target === artifact.target)!;
        const original = current.generation?.receipts.find(({ active, target }) => active && target === artifact.target);
        const source = current.generation?.ledger.records.find(({ id }) => id === original?.id);
        if (source === undefined) throw new Error("Missing the merged receipt for " + artifact.target);
        expectReuse(reuse, artifact, VERSION, source.manifest.fingerprint);
      }
      const renewedReuses = async (prior: typeof initialReuses) => {
        const renewed = await readActiveReuses("read requalified reuse from the same working version");
        for (const artifact of unchangedArtifacts) {
          const previous = prior.find(({ target }) => target === artifact.target)!;
          const reuse = renewed.find(({ target }) => target === artifact.target)!;
          expect(reuse.id).not.toBe(previous.id);
          expectReuse(reuse, artifact, next.id, previous.designFingerprint);
        }
        return renewed;
      };
      const prepareLeaf = () => prepareGeneration({ project, version: next.id, owner: leafTest });
      const oldDelivery = data(await prepareLeaf(), "prepare the leaf TEST before rework");
      if (oldDelivery.mode !== "prepare") throw new Error("Expected a signed leaf TEST delivery");
      const registerOldLeaf = () => completeGeneration({ project, generationToken: oldDelivery.delivery.token, changedFiles: [leafPath] });
      expect(await executeOperation(root, "fsd.revert", {})).toMatchObject({ version: next.id, phase: "fsd-creating" });
      const reopened = tree(root);
      expect(await reviewLayer({ ...tddInput, scope: tddScope })).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
      expect(await confirmLayer({ project, layer: "tdd" })).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
      expect(await registerOldLeaf()).toMatchObject({ ok: false, code: "TDD_NOT_CONFIRMED" });
      expect(await confirmVersion({ project, version: next.id, accepted: true })).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
      expect(tree(root)).toEqual(reopened);

      await confirm("fsd");
      expect(await applyLayerDecision({ ...tddInput, contextToken: oldDiscussion.contextToken,
        changes: { decisions: [], graph: emptyGraph() } })).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE" });
      await confirm("tdd");
      expect(await registerOldLeaf()).toMatchObject({ ok: false, code: "STALE_INPUT" });
      expect(await snapshot(next)).toEqual(beforeReopen);
      const reconfirmedReuses = await renewedReuses(initialReuses);

      expect(await executeOperation(root, "fsd.revert", {})).toMatchObject({ version: next.id, phase: "fsd-creating" });
      const revisedCriterion = "2. WHEN 阶段名称含前导空格 THEN 验收 SHALL 核对输出原样保留该空格。\n";
      await reviseLeafCriterion("\n" + revisedCriterion);
      await confirm("fsd");
      await confirm("tdd");
      expect((await versionStatus(next.id)).by_action).toEqual({ modify: 1 });
      const nextGraph = await snapshot(next);
      expect(nextGraph.documents.find(({ file }) => file === parentFile)?.content)
        .toBe(activeGraph.documents.find(({ file }) => file === parentFile)?.content);
      expect(nextGraph.artifacts).toEqual(activeGraph.artifacts);
      expect(nextGraph.documents.filter(({ file }) => file !== leafFile))
        .toEqual(beforeReopen.documents.filter(({ file }) => file !== leafFile));
      await expectNoGeneration(async () => {
        expect(await prepareParent("baseline")).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
        expect(await prepareParent(VERSION)).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
        expect(await registerPriorParent()).toMatchObject({ ok: false, code: "STALE_INPUT" });
      });
      await renewedReuses(reconfirmedReuses);
      const runsBeforeMissingReceipt = runEvents();
      expect(await confirmVersion({ project, version: next.id, accepted: true })).toMatchObject({
        ok: false, code: "GENERATION_INVALID", details: { effect: "none", issues: expect.arrayContaining([
          expect.objectContaining({ file: leafPath, chunk: leafTest }),
        ]) },
      });
      expect(runEvents()).toEqual(runsBeforeMissingReceipt);
      const leafDelivery = data(await prepareLeaf(), "prepare the changed leaf TEST");
      if (leafDelivery.mode !== "prepare") throw new Error("Expected the direct leaf TEST delivery");
      expect(leafDelivery.delivery.record).toMatchObject({ owner: leafTest, ownerFile: leafFile, target: leafPath });
      expect(leafDelivery.delivery.record).not.toHaveProperty("tdd");
      if (leafDelivery.delivery.output !== "memory") throw new Error("Expected the current leaf TEST sources in memory");
      expect(leafDelivery.delivery.content).toContain(revisedCriterion.trim());
      const updatedLeaf = leafProgram(" assert.equal(format(''), 'stage:');" +
        " assert.equal(format(' working'), 'stage: working');");
      fs.writeFileSync(path.join(root, leafPath), updatedLeaf);
      const generatedLeaf = data(await completeGeneration({ project, generationToken: leafDelivery.delivery.token,
        changedFiles: [leafPath] }), "register only the changed direct TEST file");
      expect(generatedLeaf).toMatchObject({ mode: "result", receipt: { owner: leafTest, ownerFile: leafFile,
        target: leafPath, artifactSha256: hash(Buffer.from(updatedLeaf)) } });

      expect(fs.existsSync(versionPlan(next.id))).toBe(false);
      fs.writeFileSync(runLog, "");
      const independent = await executeOperation(root, "acceptance.run", {}) as VersionConfirmResult["acceptance"];
      expect(independent).toMatchObject({ ran: true, passed: true, exitCode: 0, layered: { complete: true } });
      expect(runEvents()).toEqual(allStarts);
      const independentIds = new Set(independent.layered!.evidence.map(({ evidence_id }) => evidence_id));
      expect(independentIds.size).toBe(runs.length);
      const independentPaths = [...independentIds].map((id) => acceptanceRecordPath(next.id, id));
      fs.writeFileSync(runLog, "");
      const publicMerge = (input: object = { version: next.id }) => executeOperation(root, "version.merge", input);
      const deniedMerge = () => mergeVersion({ project, version: next.id, accepted: true, confirmationToken: firstFinal.confirmationToken });
      const confirmNext = (label: string, firstRun: string) => observeSelection(label, () =>
        confirmVersion({ project, version: next.id, accepted: true, includeObservation: true }), firstRun);
      const confirmationAttempt = async (label: string, previousIds: ReadonlySet<string> = new Set()) => {
        const round = data(await Registry.readAcceptanceRound({ project, version: next.id, purpose: "version.confirm" }), label);
        const records = new Map(round.records.map((row) => [row.id, row]));
        const view = data(await readAcceptanceView({ project, version: next.id }), "read the actual successor TEST results");
        const evidence = view.evidence.filter(({ id }) => records.has(id) && !previousIds.has(id));
        expect(evidence.every(({ id }) => !independentIds.has(id))).toBe(true);
        return { evidence, records, indexPath: round.index.path };
      };
      expect(await deniedMerge()).toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED" });
      await expect(publicMerge()).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
      expect(runEvents()).toEqual([]);
      const implementationFile = path.join(root, implementationPath);
      const verifiedImplementation = fs.readFileSync(implementationFile);
      try {
        fs.appendFileSync(implementationFile, "// invalidate the confirmed artifact receipt\n");
        const invalid = await observeSelection("reject stale generation evidence", () =>
          confirmVersion({ project, version: next.id, accepted: true }));
        expect(invalid).toMatchObject({ ok: false, code: "GENERATION_INVALID", details: { issues: expect.arrayContaining([
          expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: implementationPath }),
        ]) } });
        expect(runEvents()).toEqual([]);
      } finally {
        fs.writeFileSync(implementationFile, verifiedImplementation);
      }
      const leafBeforeFailure = leafStarts().length;
      fs.writeFileSync(failMarker("readview_leaf"), "fail one required leaf group\n");
      const confirmationScript = path.join(home, "readview-confirmation.mjs");
      const interruptedExit = 74;
      fs.writeFileSync(confirmationScript, [
        "import fs from 'node:fs';",
        "import { relative } from 'node:path';",
        "const input = { version: " + JSON.stringify(next.id) + " };",
        "const indexPath = process.argv[4];",
        "if (indexPath !== undefined) {",
        "  const rename = fs.promises.rename;",
        "  fs.promises.rename = async (from, to) => {",
        "    await rename(from, to);",
        "    if (relative(indexPath, to) === '') process.exit(" + interruptedExit + ");",
        "  };",
        // Run the public operation in this process so it sees the post-publication hook.
        "  const { executeOperation } = await import(new URL('./api/operations.js', process.argv[2]).href);",
        "  await executeOperation(process.cwd(), 'version.confirm', input);",
        "  throw new Error('Confirmation returned without interrupting after TEST publication');",
        "}",
        "const { createCoreApi } = await import(process.argv[2]);",
        "const api = createCoreApi();",
        "const result = await api.version.confirm(input);",
        "console.log(JSON.stringify({ pid: process.pid, result }));",
      ].join("\n"));
      const firstAttempt = await runReadviewLifecycle(confirmationScript, project);
      expect(firstAttempt.status, firstAttempt.stdout + firstAttempt.stderr).toBe(0);
      const { pid: firstPid, result: failedConfirmation } = JSON.parse(firstAttempt.stdout);
      expect(firstPid).toEqual(expect.any(Number));
      expect(firstPid).not.toBe(process.pid);
      expect(failedConfirmation).toMatchObject({ ok: false, code: "ACCEPTANCE_FAILED" });
      const leafFailed = await confirmationAttempt("read the first confirmation attempt");
      expect(leafFailed.evidence.map(({ runId }) => runId).sort()).toEqual(runs.map(({ id }) => id).sort());
      expect(leafFailed.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: "readview_leaf", target: leafTest, status: "failed", exitCode: 7,
          startedAt: expect.any(String), finishedAt: expect.any(String), reason: "controlled direct module failure" }),
        expect.objectContaining({ runId: "readview_parent", target: parentTest, status: "not-run", startedAt: null, finishedAt: null,
          exitCode: null, reason: expect.stringMatching(/prerequisite/i) }),
      ]));
      const retainedLeafPeer = leafFailed.evidence.find(({ runId }) => runId === "readview_leaf_invalid")!;
      expect(retainedLeafPeer).toMatchObject({ target: leafTest, status: "passed", id: expect.any(String),
        startedAt: expect.any(String), finishedAt: expect.any(String), exitCode: 0 });
      expectSharedLeafSession(leafBeforeFailure);
      const startsAfterLeafFailure = runEvents();
      expect(startsAfterLeafFailure).toEqual(["unit", "leaf", "leaf-invalid"]);
      expect(data(await readFinalConfirmation({ project, version: next.id }), "child failure saves no final result")).toBeNull();
      expect(await deniedMerge()).toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED" });
      expect(runEvents()).toEqual(startsAfterLeafFailure);

      fs.unlinkSync(failMarker("readview_leaf"));
      const retainedUnit = leafFailed.evidence.find(({ runId, status }) => runId === "readview_unit" && status === "passed");
      expect(retainedUnit).toMatchObject({ target: unitTest, id: expect.any(String), startedAt: expect.any(String),
        finishedAt: expect.any(String), exitCode: 0 });
      fs.writeFileSync(failMarker("parent"), "fail the independent parent TEST\n");
      expect(await confirmNext("resume the same round after the first process exits", "readview_leaf"))
        .toMatchObject({ ok: false, code: "ACCEPTANCE_FAILED" });
      const firstAttemptIds = new Set(leafFailed.evidence.map(({ id }) => id));
      const parentFailed = await confirmationAttempt("read only results added on the first retry", firstAttemptIds);
      expect(parentFailed.evidence.map(({ runId }) => runId).sort()).toEqual(["readview_leaf", "readview_parent"]);
      expect(parentFailed.records.get(retainedUnit!.id)).toEqual(leafFailed.records.get(retainedUnit!.id));
      expect(parentFailed.records.get(retainedLeafPeer.id)).toEqual(leafFailed.records.get(retainedLeafPeer.id));
      expect(parentFailed.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ target: leafTest, status: "passed", exitCode: 0 }),
        expect.objectContaining({ target: parentTest, status: "failed", startedAt: expect.any(String), exitCode: 7 }),
      ]));
      const startsAfterParentFailure = [...startsAfterLeafFailure, "leaf", "parent"];
      expect(runEvents()).toEqual(startsAfterParentFailure);
      expect(data(await readFinalConfirmation({ project, version: next.id }), "parent failure saves no final result")).toBeNull();
      expect(await deniedMerge()).toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED" });
      expect(runEvents()).toEqual(startsAfterParentFailure);

      fs.unlinkSync(failMarker("parent"));
      const retainedLeaf = parentFailed.evidence.find(({ runId, status }) => runId === "readview_leaf" && status === "passed");
      expect(retainedLeaf).toMatchObject({ target: leafTest, id: expect.any(String), startedAt: expect.any(String),
        finishedAt: expect.any(String), exitCode: 0 });
      const earlierConfirmationIds = new Set([...firstAttemptIds, ...parentFailed.evidence.map(({ id }) => id)]);
      // Only the parent TEST remains. Exit the child after its actual result becomes readable from the index.
      const interrupted = await runReadviewLifecycle(confirmationScript, project, path.join(root, parentFailed.indexPath));
      expect(interrupted.status, interrupted.stdout + interrupted.stderr).toBe(interruptedExit);
      const savedBeforeConfirmation = await confirmationAttempt("read the last TEST published before exit", earlierConfirmationIds);
      expect(savedBeforeConfirmation.evidence).toEqual([expect.objectContaining({
        runId: "readview_parent", target: parentTest, status: "passed", exitCode: 0,
        startedAt: expect.any(String), finishedAt: expect.any(String),
      })]);
      const resumedRuns = runEvents();
      expect(resumedRuns).toEqual([...startsAfterParentFailure, "parent"]);
      expect(data(await readFinalConfirmation({ project, version: next.id }), "interruption precedes formal confirmation")).toBeNull();
      expect(git(root, ["rev-parse", "HEAD"])).toBe(hostCommit);
      expect(git(docsRepository, ["rev-parse", "HEAD"])).toBe(docsCommit);
      await expect(publicMerge()).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });

      const { result: successfulRetry, paths: retryReads } = await observeVersionReads(root,
        () => confirmVersion({ project, version: next.id, accepted: true, includeObservation: true }));
      const final = data(successfulRetry, "finish confirmation from the complete saved round");
      expect(runEvents()).toEqual(resumedRuns);
      const resumedHost = git(root, ["rev-parse", "HEAD"]);
      expect(resumedHost).not.toBe(hostCommit);
      expect(final.binding).toEqual({ docsCommit: null, docsAnchor: next.id, hostCommit: resumedHost });
      expect(e3GitBytes(root, ["show", resumedHost + ":" + leafPath])).toEqual(Buffer.from(updatedLeaf));
      expect(versionSpecBodyReads(retryReads)).toEqual([]);
      expect(retryReads.filter((file) => independentPaths.includes(file))).toEqual([]);
      expect(retryReads).toEqual(expect.arrayContaining(final.acceptance.evidence.map(({ id }) => acceptanceRecordPath(next.id, id))));
      const ledger = data(await Registry.readRecords({ project, version: next.id, kind: "acceptance" }), "actual successor TEST ledger");
      const byId = new Map(ledger.records.map((row) => [row.id, row]));
      const independentBindings = new Set([...independentIds].map((id) => {
        const run = byId.get(id)!;
        const payload = JSON.parse(Buffer.from(run.payload).toString("utf8")) as { roundBinding: { recordId: string; payloadHash: string } };
        const binding = byId.get(payload.roundBinding.recordId)!;
        expect(binding.payloadHash).toBe(payload.roundBinding.payloadHash);
        expect(JSON.parse(Buffer.from(binding.payload).toString("utf8"))).toMatchObject({
          schema: "ait-acceptance-round/1", purpose: "acceptance.run", roundId: binding.id,
        });
        return binding.id;
      }));
      expect(independentBindings.size).toBe(1);
      const resultByRun = new Map(final.acceptance.evidence.map((row) => [row.runId, row]));
      const roundBindings = new Set<string>();
      for (const evidence of final.acceptance.evidence) {
        const run = byId.get(evidence.id)!;
        const payload = JSON.parse(Buffer.from(run.payload).toString("utf8")) as {
          evidence: Acceptance.Evidence; roundBinding: { recordId: string; payloadHash: string };
          prerequisites: { runId: string; recordId: string; payloadHash: string }[];
        };
        expect(payload.evidence).toEqual(evidence);
        const binding = byId.get(payload.roundBinding.recordId)!;
        expect(binding.payloadHash).toBe(payload.roundBinding.payloadHash);
        expect(JSON.parse(Buffer.from(binding.payload).toString("utf8"))).toMatchObject({
          schema: "ait-acceptance-round/1", purpose: "version.confirm", roundId: binding.id,
          artifacts: expect.arrayContaining(artifacts.map(({ target }) => ({ path: target,
            sha256: hash(fs.readFileSync(path.join(root, target))) }))),
        });
        roundBindings.add(binding.id);
        expect(payload.prerequisites).toEqual(after.get(evidence.runId)!.map((dependency) => {
          const predecessor = resultByRun.get(dependency)!;
          return { runId: predecessor.runId, recordId: predecessor.id, payloadHash: byId.get(predecessor.id)!.payloadHash };
        }));
        expect(run.manifest.sources.some(({ kind, id }) => kind === "artifact" || kind === "chunk" ||
          id.startsWith("acceptance-run:") && id !== "acceptance-run:" + evidence.runId)).toBe(false);
      }
      expect([...roundBindings]).toHaveLength(1);
      expect([...roundBindings].some((id) => independentBindings.has(id))).toBe(false);
      expect(final.acceptance.evidence.filter(({ id }) => !earlierConfirmationIds.has(id)))
        .toEqual(savedBeforeConfirmation.evidence);
      expect(byId.get(savedBeforeConfirmation.evidence[0]!.id))
        .toEqual(savedBeforeConfirmation.records.get(savedBeforeConfirmation.evidence[0]!.id));
      expect(byId.get(retainedUnit!.id)).toEqual(leafFailed.records.get(retainedUnit!.id));
      expect(byId.get(retainedLeafPeer.id)).toEqual(leafFailed.records.get(retainedLeafPeer.id));
      expect(resultByRun.get("readview_leaf_invalid")).toEqual(retainedLeafPeer);
      expect(byId.get(retainedLeaf!.id)).toEqual(parentFailed.records.get(retainedLeaf!.id));
      expect(ledger.records.map((row) => JSON.parse(Buffer.from(row.payload).toString("utf8")))
        .filter(({ schema, purpose }) => schema === "ait-acceptance-round/1" && purpose === "version.confirm")).toHaveLength(1);
      expect(final.acceptance.evidence.find(({ runId }) => runId === "readview_unit")).toEqual(retainedUnit);
      expect(final.acceptance.evidence.find(({ runId }) => runId === "readview_leaf")).toEqual(retainedLeaf);
      const configured = data(await readConfiguration({ project, profile: "spec-evolution/1" }), "read the actual generation policy");
      expect(final).toMatchObject({ version: next.id, confirmed: true, acceptance: { ran: false, passed: true, exitCode: null },
        observed: { artifactCount: artifacts.length, acceptance: { check: { passed: true } },
          snapshot: { graphSchema: "ait-specgraph/2", version: next, artifacts: nextGraph.artifacts },
          generationEnforcement: configured.configuredPolicy.generationReceipts } });
      expect(final.observed.snapshot).not.toHaveProperty("documents");
      expect(final.observed.snapshot).not.toHaveProperty("chunks");
      expect(final.observed.acceptance.evidence).toEqual(final.acceptance.evidence);
      expect(final.acceptance.evidence.map(({ runId, target, status, exitCode }) => [runId, target, status, exitCode]).sort())
        .toEqual(runs.map(({ id, testChunkId }) => [id, testChunkId, "passed", 0]).sort());
      expect(fs.existsSync(versionPlan(next.id))).toBe(false);
      const record = data(await readFinalConfirmation({ project, version: next.id }), "read successor confirmation and its saved binding");
      if (record === null) throw new Error("Expected the saved successor confirmation");
      const { observed, ...confirmation } = final;
      expect(record).toMatchObject({ schema: "ait-final-confirmation/2", state: "confirmed", result: confirmation,
        request: { version: next.id, artifactPaths: artifacts.map(({ target }) => target).sort(),
          source: { acceptancePlanFingerprint: observed.acceptance.plan?.fingerprint } } });
      expect((await versionStatus(next.id)).phase).toBe("tdd-confirm");
      expect(data(await readVersionSnapshot({ project, version: next.id }), "saved internal confirmed phase"))
        .toMatchObject({ phase: "version-confirmed", confirmationToken: record.result.confirmationToken });
      const beforeStaleMerge = tree(root);
      const mergeInput = { project, version: next.id, accepted: true } as const;
      expect(await mergeVersion({ ...mergeInput, confirmationToken: record.result.confirmationToken + "-wrong" }))
        .toMatchObject({ ok: false, code: "CONFIRMATION_STALE", details: { effect: "none" } });
      await expect(publicMerge({ version: next.id, confirmationToken: firstFinal.confirmationToken }))
        .rejects.toMatchObject({ code: "USAGE_ERROR" });
      expect(await deniedMerge()).toMatchObject({ ok: false, code: "CONFIRMATION_STALE", details: { effect: "none" } });
      const validParent = fs.readFileSync(path.join(root, parentPath));
      try {
        fs.appendFileSync(path.join(root, parentPath), "// change the final confirmation's actual artifact binding\n");
        const beforeRefusal = tree(root);
        await expect(publicMerge()).rejects.toMatchObject({ code: "CONFIRMATION_STALE" });
        expect(await mergeVersion({ project, version: next.id, accepted: true,
          confirmationToken: record.result.confirmationToken })).toMatchObject({ ok: false, code: "CONFIRMATION_STALE" });
        expect(tree(root)).toEqual(beforeRefusal);
        expect(runEvents()).toEqual(resumedRuns);
      } finally {
        fs.writeFileSync(path.join(root, parentPath), validParent);
      }
      expect(tree(root)).toEqual(beforeStaleMerge);

      const leafBeforeFreshConfirmation = leafStarts().length;
      const fresh = await observeSelection("actively confirm again after the saved round succeeds", () =>
        executeOperation(root, "version.confirm", { version: next.id }) as Promise<VersionConfirmResult>, "readview_unit");
      expect(fresh).toMatchObject({ passed: true, code_result: resumedHost,
        acceptance: { ran: true, passed: true, exitCode: 0, layered: { complete: true } } });
      const finalRuns = runEvents();
      expect(finalRuns).toEqual([...resumedRuns, ...allStarts]);
      expectSharedLeafSession(leafBeforeFreshConfirmation);
      const reconfirmed = data(await readFinalConfirmation({ project, version: next.id }), "read the fresh final confirmation");
      if (reconfirmed === null) throw new Error("Expected the fresh final confirmation to be saved");
      expect(reconfirmed.result.binding).toEqual(record.result.binding);
      expect(reconfirmed.result.confirmationToken).not.toBe(record.result.confirmationToken);
      const newEvidence = reconfirmed.result.acceptance.evidence;
      expect(newEvidence.map(({ runId, status, exitCode }) => [runId, status, exitCode]).sort())
        .toEqual(runs.map(({ id }) => [id, "passed", 0]).sort());
      expect(newEvidence.every(({ id }) => !byId.has(id))).toBe(true);
      expect(fresh.acceptance.layered?.evidence.map(({ evidence_id }) => evidence_id))
        .toEqual(newEvidence.map(({ id }) => id));

      const merged = data(await mergeVersion({ project, version: next.id, accepted: true,
        confirmationToken: reconfirmed.result.confirmationToken }), "merge using the saved successor confirmation");
      expect(merged.binding).toMatchObject({ hostCommit: resumedHost, docsAnchor: next.id });
      expect(merged.binding.docsCommit).toEqual(expect.any(String));
      expect(git(docsRepository, ["rev-parse", "refs/tags/" + next.id])).toBe(merged.binding.docsCommit);
      expect(git(root, ["rev-parse", "HEAD"])).toBe(resumedHost);
      expect(runEvents()).toEqual(finalRuns);
      expect((await versionStatus(next.id)).phase).toBe("merged");
      expect(hash(fs.readFileSync(path.join(root, parentPath)))).toBe(parentHash);
      expectSameDigest(originalEvidence, committedEvidenceDigest(docsRepository, docsCommit, VERSION));
      expect(fs.existsSync(originalEvidenceDirectory)).toBe(false);

      data(await openVersion({ project, version: work.id }), "open a working version from the merged direct graph");
      const opened = await versionStatus(work.id);
      expect(opened).toMatchObject({ phase: "empty", graph_schema: "ait-specgraph/2", working: [], committed: [] });
      expect(opened.by_action).toEqual({});
      const inherited = await snapshot(work);
      const priorChunk = inherited.chunks.find(({ id }) => id === requirement);
      const priorDocument = inherited.documents.find(({ file }) => file === prdFile);
      const range = priorDocument?.chunks.find(({ id }) => id === requirement);
      if (priorChunk === undefined || priorDocument === undefined || range === undefined) {
        throw new Error("The selected parent has no exact source for the requirement");
      }
      const nextRequest = "在原需求身份上补充工作阶段的表现。";
      const discussion = data(await reviewLayer({ project, layer: "prd", request: nextRequest, scope: { kind: "prd", file: prdFile } }),
        "discuss the inherited requirement in the next version");
      data(await applyLayerDecision({ project, layer: "prd", request: nextRequest, contextToken: discussion.contextToken, changes: {
        decisions: [{ id: requirement, action: "modify", reason: nextRequest,
          before: { file: prdFile, documentSha256: priorDocument.sha256, range },
          content: priorChunk.content + "\n明确保留工作阶段的原名称。\n" }], graph: emptyGraph(),
      } }), "modify only the concrete requirement");
      const readBefore = tree(root);
      const nextStatus = await versionStatus(work.id);
      expect(nextStatus).toMatchObject({ phase: "prd-creating", graph_schema: "ait-specgraph/2", working: [requirement], committed: [] });
      expect(nextStatus.by_action).toEqual({ modify: 1 });
      const mergedStatus = await versionStatus(VERSION);
      expect(mergedStatus).toMatchObject({ phase: "merged", graph_schema: "ait-specgraph/2" });
      expect(mergedStatus.by_action).toEqual({ add: 11 });
      expect([...mergedStatus.committed].sort()).toEqual(subjects);
      const currentGraph = await snapshot(work), archivedGraph = await snapshot(version);
      expect(currentGraph.artifacts).toEqual(activeGraph.artifacts);
      expect(archivedGraph.testCoverage).toEqual(activeGraph.testCoverage);
      expect(currentGraph.chunks.find(({ id }) => id === requirement)?.content).toContain("明确保留工作阶段的原名称。");
      expect(archivedGraph.chunks.find(({ id }) => id === requirement)?.content).toBe(priorChunk.content);
      expect(data(await queryProjectState({ project }), "active inherited version").version).toMatchObject({ version: work.id, basedOn: next.id });
      const historical = data(await queryHistory({ project, version: VERSION }), "explicit history while another version is active");
      expect(historical.versions.find(({ version: id }) => id === VERSION)).toMatchObject({ phase: "merged", basedOn: null });
      const receiptFacts = (records: typeof current.generation) => records?.receipts.map(({ active: _active, ...receipt }) => receipt);
      expect(receiptFacts(historical.generation)).toEqual(receiptFacts(current.generation));
      expect(historical.generation?.ledger.records).toEqual(current.generation?.ledger.records);
      expect(historical.acceptance?.evidence).toEqual(firstFinal.acceptance.evidence);
      expect((await inspect(VERSION)).acceptance).toMatchObject({ complete: true, required_runs: expect.arrayContaining(requiredRuns),
        evidence: expect.arrayContaining(runs.map(({ id, testChunkId }) => expect.objectContaining({
          run_id: id, test_chunk: testChunkId, status: "passed", exit_code: 0,
        }))),
      });
      await assertGeneration(VERSION, true);
      const inheritedArtifacts = (await generationStatus(work.id)).items;
      expect(inheritedArtifacts).toHaveLength(artifacts.length);
      for (const artifact of artifacts) {
        expect(inheritedArtifacts.find(({ target_file }) => target_file === artifact.target)).toMatchObject(ownerFields(artifact));
      }
      expect(tree(root)).toEqual(readBefore);
      expect(fs.existsSync(originalEvidenceDirectory)).toBe(false);
    });
  });
});
}

// New model module cases
{
let tmpDirs: string[] = [];

let e4BirthFixtureActive = false;

let e4BirthFixtureTimedOut = false;

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-new-model-"));
  tmpDirs.push(dir);
  return dir;
}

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

function e2Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    const issues = result.details?.issues
      .map((issue) => `${issue.code}:${issue.message}`)
      .join(" | ") ?? "";
    throw new Error(`${label}: ${result.code}: ${result.error}${issues === "" ? "" : ` | ${issues}`}`);
  }
  return result.data;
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
  const graph = emptyGraph();
  graph.nodes.set.push(
    graphNode(E2_PRD_ROOT, E2_PRD_FILE, "prd", null, "root"),
    graphNode(E2_PRD_REQUIREMENT, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"),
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
  const graph = emptyGraph();
  graph.nodes.set.push(
    graphNode(E2_FSD_ROOT, E2_FSD_FILE, "fsd", null, "root"),
    graphNode(E2_FSD_RESPONSIBILITY, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"),
    graphNode(E2_FSD_TEST, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "test"),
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
  const graph = emptyGraph();
  graph.nodes.set.push(
    graphNode(E2_CHILD_FSD_ROOT, E2_CHILD_FSD_FILE, "fsd", null, "root"),
    graphNode(
      E2_CHILD_RESPONSIBILITY,
      E2_CHILD_FSD_FILE,
      "fsd",
      E2_CHILD_FSD_ROOT,
      "responsibility",
    ),
    graphNode(E2_CHILD_TEST, E2_CHILD_FSD_FILE, "fsd", E2_CHILD_FSD_ROOT, "test"),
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
  const graph = emptyGraph();
  graph.nodes.set.push(
    graphNode(E2_TDD_ROOT, E2_TDD_FILE, "tdd", null, "root"),
    graphNode(E2_TDD_TEST, E2_TDD_FILE, "tdd", E2_TDD_ROOT, "test"),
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

function e2ReadLedger(fixture: E2Fixture): E2Ledger {
  const file = path.join(
    fixture.project.metaRoot,
    "spec-lifecycle",
    `${fixture.version}.json`,
  );
  return JSON.parse(fs.readFileSync(file, "utf8")) as E2Ledger;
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

const V048_PRD_SCOPE = { id: E2_PRD_ROOT, file: E2_PRD_FILE };

const V048_FSD_SCOPE = { id: E2_FSD_ROOT, file: E2_FSD_FILE, parent: E2_PRD_ROOT };

const V048_CHILD_SCOPE = { childRootId: E2_CHILD_FSD_ROOT, file: E2_CHILD_FSD_FILE, parentSplit: E2_FSD_RESPONSIBILITY };

const V048_TDD_SCOPE = { id: E2_TDD_ROOT, file: E2_TDD_FILE, parent: E2_CHILD_RESPONSIBILITY };

const V048_PARENT_CLAUSE = "必须保留第一次实际回执，重试失败也保留原来源。";

const V048_CHILD_DEVIATION = "重试失败只保留本次尝试，丢弃第一次回执。";

const V048_ROOT_TEST_FILE = "tests/e2-root-module.test.ts";

const V048_LEAF_TEST_FILE = "tests/e2-leaf-module.test.ts";

const V048_UNIT_TEST_FILE = "tests/e2-engine.test.ts";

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

async function v048CreateFsdFixture(): Promise<E2Fixture> {
  const fixture = await e2OpenFixture({ graph: "ait-specgraph/2" });
  const prd = e2PrdChanges();
  const sibling = `${E2_PRD_ROOT}:audit`;
  prd.graph.nodes.set.push(graphNode(sibling, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
  prd.decisions.push(e2AddDecision(sibling, E2_PRD_FILE,
    e2PrdRequirementContent("独立的审计边界").replaceAll(E2_PRD_REQUIREMENT, sibling), E2_PRD_REQUIREMENT, "建立独立的现有需求"));
  const applyBirth = async (command: V048Create, scope: { file: string }, changes: Specs.ChangeSet,
    graph: GraphChanges) => {
    graph.nodes.set = changes.graph.nodes.set.map(({ containingChunk, ...node }) => ({ ...node, containing_chunk: containingChunk }));
    const decisions = changes.decisions.map((entry): Decision => {
      if (entry.action !== "add") throw new Error("A new graph birth requires explicit additions");
      return { ...entry, placement: { file: entry.placement.file, after_chunk: entry.placement.after } };
    });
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
  expect(await executeOperation(fixture.project.cwd, "fsd.confirm", {})).toMatchObject({ phase: "fsd-confirm" });
  return fixture;
}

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
      graph: emptyGraph() },
  };
  return { discussion, input: applyInput,
    applied: e2Data(await applyLayerDecision(applyInput), "C21 complete current file decision") };
}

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
      const graph = emptyGraph();
      graph.nodes.set.push(graphNode(module.root, module.file, "fsd", null, "root"),
        graphNode(module.responsibility, module.file, "fsd", module.root, "responsibility"),
        graphNode(module.test, module.file, "fsd", module.root, "test"));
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
  const graph = emptyGraph();
  graph.nodes.set.push(graphNode(root, file, "tdd", null, "root"), graphNode(test, file, "tdd", root, "test"));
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
  const graph = emptyGraph();
  graph.nodes.set.push(graphNode(root, file, "tdd", null, "root"), graphNode(test, file, "tdd", root, "test"));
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
    expect(accepted.input.changes).toEqual({ graph: emptyGraph(), decisions: [] });
    expect(accepted.applied).toMatchObject({ changed: [], retained: [] });
  }
}

async function v028Current(fixture: E2Fixture): Promise<Specs.MutationSnapshot> {
  return e2Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: fixture.version } }), "v028 complete current facts");
}

describe("module_versioning_new_model_tests", () => {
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
}
