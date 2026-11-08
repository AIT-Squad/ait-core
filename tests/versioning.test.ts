// [TDD]-versioning_tests v0.13 — versioning 域三个制品（version-manager / merge-engine /
// publish）的集成验收，覆盖 [FSD]-ait-core-versioning:TEST 第 1~8 条全部断言点。
//
// 持久化形态按 Python 当前形态断言（v0.5 对齐，doc-model schemas 为权威）：
// - 变更记录 `.meta/changes/chg-NNN.yaml`，一条一文件、全仓共享编号空间
//   （ChangeRecordSchema；编号为**文件名数值**，非字典序）；
// - 确认计划存于版本元数据 `confirmed_plan`（ReconciliationPlanSchema），
//   **不存在** `plan-<v>.yaml` / `changes-<v>.yaml` 这类 Python 不认识的独立文件；
// - 版本元数据 `.meta/versions/<v>.yaml`（含 `version` 字段）。
//
// 约束：每个用例在 os.tmpdir() 下自建真实双仓（docs 仓 = project-docs git 仓、宿主仓 =
// root.cwd git 仓）与最小合法规格树（NewModelManager 真实相位流：prd → fsd 两个 chunk，
// 无 TDD——:TEST 第 1~6 条不要求树内含 TDD，含 TDD 的合法树另有回归用例），用例间零共享；
// merge 失败注入用可控桩（`foundation/io` 原子写第 N 次抛异常，见下）、tag 引用预占、
// 宿主仓 index.lock 占用；内联文档文本一律用行数组 join，避免 ``` 围栏与 @id 注释自嵌套。
//
// 失败注入为何不走「篡改持久化计划」：merge 在执行前按 `conflict_policy` 重算计划与判定
// 输入指纹，并与持久化 `confirmed_plan` 逐项比对——任何对 operations 的篡改只会得到
// CONFIRMATION_STALE（零落盘），永远进不了执行阶段。执行期注入因此经 `foundation/io`
// 的 `atomicWriteText` 可控桩（第 N 次落盘抛异常），使 applyPlan 在**已写入部分文件**后
// 失败，从而真实覆盖 :TEST 第 3 条的字节级回退与可重试语义。
//
// 环境适配（测试侧垫片，不改实现、不改语义）：本机 node 为子进程创建 stdin pipe
// 必返 EBUSY（已实测：stdio[0]='pipe' 100% 失败，'ignore'/'inherit' 100% 正常，
// 与 node 版本、cwd、沙箱无关）；被测实现与 git 命令均不读 stdin，故经
// vi.mock("node:child_process") 将 spawnSync 的 stdin 形态 'pipe' 改写为 'ignore'，
// stdout/stderr 管道保留；子进程另移除 AIT_CORPUS_DIRS，防止副本验收递归发现语料。

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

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
/**
 * 执行期失败注入桩（`foundation/io`）：`failAfter < 0` 关闭注入；否则第
 * `failAfter + 1` 次 `atomicWriteText`（0 基，含经 saveModel 的落盘）抛异常。
 *
 * applyPlan 逐文件原子写 docs（一文件一次 `atomicWriteText`），故 `failAfter=1`
 * 恰好在**首个 docs 文件已落盘**后失败——正是「部分执行后回滚」的注入点。
 */
const ioFail = vi.hoisted(() => ({ failAfter: -1, calls: 0, failBindings: false }));

vi.mock("../src/foundation/io.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../src/foundation/io.js")>();
  return {
    ...original,
    atomicWriteText: (target: string, content: string): void => {
      if (ioFail.failBindings && /docs_commit: [0-9a-f]{40}/.test(content) && /phase: merged/.test(content)) {
        throw new Error("注入故障：绑定元数据落盘失败");
      }
      if (ioFail.failAfter >= 0) {
        const ordinal = ioFail.calls;
        ioFail.calls += 1;
        if (ordinal >= ioFail.failAfter) {
          throw new Error(`注入故障：atomicWriteText 第 ${ordinal + 1} 次落盘失败`);
        }
      }
      original.atomicWriteText(target, content);
    },
  };
});

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";

import {
  resolveProjectRoot,
  type ProjectRoot,
} from "../src/foundation/root.js";
import { withVerifiedOperation } from "../src/foundation/io.js";
import type * as Foundation from "../src/foundation/types.js";
import { loadModel, saveModel, dumpModel } from "../src/foundation/yaml.js";
import { loadConfig, writeLocalConfig } from "../src/foundation/config.js";
import {
  ChangeRecordSchema,
  SpecGraphSchema,
  VersionMetaSchema,
  hashSnapshot,
  materializeSpecStorage,
  type ChangeRecord,
  type Specs,
  type VersionMeta,
} from "../src/doc-model/schemas.js";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import type * as Protocol from "../src/protocol/types.js";
import { IndexManager } from "../src/indexing/index-manager.js";
import { NewModelManager, applyLayerDecision, confirmLayer, reviewLayer, reopenLayer, readPendingLayerImpacts } from "../src/new-model/model-manager.js";
import { validateSpec } from "../src/new-model/validator.js";
import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import { prepareGeneration, completeGeneration } from "../src/versioning/generation.js";
import { planRevert, executeRevert } from "../src/versioning/recovery.js";
import {
  VersionManager,
  commitVersion,
  openVersion,
  prepareVersionProgress,
  readMigrationPreflight,
  readVersionCheckpoint,
  readVersionHistory,
  readVersionSnapshot,
} from "../src/versioning/version-manager.js";
import { versionMerge } from "../src/versioning/merge-engine.js";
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
  emptySpecState,
} from "../src/specgraph/graph-model.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { proposeSpecChange } from "../src/specgraph/model.js";
import {
  executeMutation,
  prepareMutation,
  readMutation,
  resolveRepositoryStorageRoots,
  type MutationPurpose,
  type Outcome as MutationOutcome,
  type Plan as MutationPlan,
} from "../src/transactions/mutations.js";
import { writeRepositories } from "../src/init/repository-config.js";
import * as E3Project from "../src/init/repository-history.js";
import { prepareDelivery, type DeliveryPointer } from "../src/orchestration/context-delivery.js";
import { registerGenerationReceipt } from "../src/orchestration/generation-receipts.js";
import { readGenerationRecords, readVersionArtifacts, resolveGenerationToken, planCheckpointArtifactRestore } from "../src/orchestration/generation-receipts.js";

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
const e3ProtectedRoots = new Set<string>();
let e3StagesRunning = 0;
let e3TimedOutOperation = false;

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-versioning-"));
  tmpDirs.push(dir);
  ownedFixtureRoots.add(path.resolve(dir));
  return dir;
}

afterEach(() => {
  // 注入桩是本文件级共享状态，用例间必须复位（零共享的硬约束）。
  ioFail.failAfter = -1;
  ioFail.calls = 0;
  ioFail.failBindings = false;
  // A runner timeout does not cancel an in-flight Promise. Preserve its owned
  // resources until that operation has settled; never turn cleanup into drift.
  if (e3StagesRunning > 0) { e3TimedOutOperation = true; return; }
  for (const dir of tmpDirs) {
    if (e3ProtectedRoots.has(path.resolve(dir)) || e3StagesRunning > 0) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // 清理失败仅告警不 fail（Windows 文件锁容忍）。
      console.warn(`afterEach 清理失败（忽略）: ${dir}`, err);
    }
  }
  tmpDirs = [];
  for (const root of ownedFixtureRoots) if (!e3ProtectedRoots.has(root)) ownedFixtureRoots.delete(root);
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
function initRepo(dir: string): void {
  git(dir, ["init"]);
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

/**
 * 搭建 project-docs 骨架（docs/{prd,fsd,tdd} + .meta/versions）。
 * docsGit：project-docs 为独立 git 仓（含 .gitignore 与 initial baseline 提交）；
 * hostGit：root.cwd 为宿主 git 仓（.gitignore 隔离 project-docs/，含 initial 提交）。
 */
function makeEnv(opts?: { docsGit?: boolean; hostGit?: boolean }): Env {
  const docsGit = opts?.docsGit !== false;
  const hostGit = opts?.hostGit !== false;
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

describe("生命周期全流程", () => {
  it(
    "create→commit→confirm→merge 全流程；第二开放版本 ACTIVE_VERSION_EXISTS；confirm 指纹持久化且 docs/.meta 零额外落盘；merge 原子落盘",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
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
      expect(confirm.code_result).toBe(git(root.cwd, ["rev-parse", "HEAD"]));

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
        git(root.root, ["rev-parse", "--verify", `refs/tags/ait/${V}`]),
      ).toBe(merge.commit);
      const mergedMeta = readMeta(root, V);
      expect(mergedMeta.phase).toBe("merged");
      // docs_commit 记录「按计划落盘 docs」那一步的提交；绑定提交（AIT <v> meta:
      // record bindings）在其后，tag 建在绑定提交上，故 merge.commit 是更晚的 HEAD
      expect(typeof mergedMeta.docs_commit).toBe("string");
      const log = git(root.root, ["log", "--format=%H"]).split(String.fromCharCode(10));
      expect(log.indexOf(mergedMeta.docs_commit as string)).toBeGreaterThan(0);
      expect(log.indexOf(mergedMeta.docs_commit as string)).toBeGreaterThan(
        log.indexOf(merge.commit as string),
      );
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
      const { root } = makeEnv();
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

describe("confirm 门禁", () => {
  it(
    "六不变式违例 → INVARIANT_VIOLATION 拒绝且零落盘",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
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

  it(
    "制品验收三态：未配置真空通过 / exit≠0 ACCEPTANCE_FAILED / 配置损坏 CONFIG_UNREADABLE",
    { timeout: T },
    async () => {
      // 未配置：真空通过（ran=false）
      {
        const { root } = makeEnv();
        const vm = await advanceToCommit(root);
        const confirm = await vm.versionConfirm(V);
        expect(confirm.acceptance).toEqual({
          ran: false,
          passed: true,
          exitCode: null,
        });
      }
      // exit≠0：ACCEPTANCE_FAILED 且零落盘
      {
        const { root } = makeEnv();
        const vm = await advanceToCommit(root);
        writeLocalConfig(root.meta, { acceptanceCommand: "exit 3" });
        const docsBefore = treeDigest(root.docs);
        const metaBefore = treeDigest(root.meta);
        await expectErrCode(vm.versionConfirm(V), "ACCEPTANCE_FAILED");
        expectSameDigest(docsBefore, treeDigest(root.docs));
        expectSameDigest(metaBefore, treeDigest(root.meta));
        expect(readMeta(root, V).confirmed_plan ?? null).toBe(null);
      }
      // 配置损坏：CONFIG_UNREADABLE 拒而不放
      {
        const { root } = makeEnv();
        const vm = await advanceToCommit(root);
        fs.writeFileSync(
          path.join(root.meta, "config.local.yaml"),
          "- not\n- an\n- object\n",
        );
        await expectErrCode(vm.versionConfirm(V), "CONFIG_UNREADABLE");
        expect(readMeta(root, V).confirmed_plan ?? null).toBe(null);
      }
    },
  );

  it(
    "宿主仓脏 → confirm 主动提交并绑定 code_result（新 HEAD）",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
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
    "宿主仓 clean → 绑定 HEAD（不产生新提交）",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
      const vm = await advanceToCommit(root);
      const headBefore = git(root.cwd, ["rev-parse", "HEAD"]);
      const confirm = await vm.versionConfirm(V);
      expect(confirm.code_result).toBe(headBefore);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(headBefore);
    },
  );

  it(
    "宿主非 git 仓 → code_result=null 跳过不报错，confirm 其余语义不变",
    { timeout: T },
    async () => {
      const { root } = makeEnv({ hostGit: false });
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
      const { root } = makeEnv();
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

describe("merge 原子性", () => {
  it(
    "指纹一致原子落盘：baseline 提升（省略≠删除）+ 绑定字段 + revert_anchor + tag 创建并验证存在",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
      const { confirm, merge } = await advanceToMerged(root);

      // baseline 提升：版本 chunk 字节落进 docs/ 对应文件
      for (const rel of [
        path.join("prd", "[PRD]-demo.md"),
        path.join("fsd", "[FSD]-demo.md"),
      ]) {
        expect(fs.existsSync(path.join(root.docs, rel))).toBe(true);
      }
      expect(
        fs.readFileSync(path.join(root.docs, "fsd", "[FSD]-demo.md"), "utf-8"),
      ).toContain("@id:[FSD]-demo");
      // 基线索引重建收录提升 chunk
      const baseline = new IndexManager(root).loadBaseline();
      expect(baseline.chunks.map((r) => r.id).sort()).toEqual(
        [...CHUNK_IDS].sort(),
      );
      // 绑定字段：phase=merged、docs_commit 落盘、code_result 保留 confirm 绑定值
      const meta = readMeta(root, V);
      expect(meta.phase).toBe("merged");
      expect(meta.merged_at).not.toBe(null);
      expect(typeof meta.docs_commit).toBe("string");
      expect(meta.code_result).toBe(confirm.code_result);
      // revert_anchor：docs_ref 为版本锚点标签，code_result 与绑定一致
      expect(meta.revert_anchor).toEqual({
        docs_ref: `refs/tags/ait/${V}`,
        code_result: meta.code_result ?? null,
      });
      // tag 创建并验证存在：refs/tags/ait/<v> 指向返回 commit
      expect(merge.tag_created).toBe(true);
      expect(
        git(root.root, ["rev-parse", "--verify", `refs/tags/ait/${V}`]),
      ).toBe(merge.commit);
      // 版本索引与版本图保留（与 Python 一致）：status=merged、图内节点在册
      expect(new IndexManager(root).loadVersionIndex(V).status).toBe("merged");
      expect(fs.existsSync(path.join(root.root, "versions", V))).toBe(true);
      expect(
        loadModel(path.join(root.meta, `specgraph-${V}.yaml`), SpecGraphSchema)
          .specs.map((s) => s.chunk_id)
          .sort(),
      ).toEqual([...CHUNK_IDS].sort());
    },
  );

  it(
    "未 confirm → CONFIRMATION_REQUIRED；计划已过期 → CONFIRMATION_STALE，均零落盘并附 recovery 指引",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
      const vm = new VersionManager(root);
      vm.versionCreate(V);
      await buildContent(root);
      vm.versionCommit(V);

      // 未 confirm（无 confirmed_plan）→ CONFIRMATION_REQUIRED 零落盘
      const docsBefore = treeDigest(root.docs);
      const metaBefore = treeDigest(root.meta);
      const noPlan = await captureErr(versionMerge(root, V));
      expect((noPlan as { code?: unknown }).code).toBe("CONFIRMATION_REQUIRED");
      expect((noPlan as Error).message).toContain("recovery");
      expectSameDigest(docsBefore, treeDigest(root.docs));
      expectSameDigest(metaBefore, treeDigest(root.meta));
      expect(
        gitTry(root.root, ["rev-parse", "--verify", `refs/tags/ait/${V}`]),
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
      expect((stale as Error).message).toContain("recovery");
      // 零落盘：docs/.meta 字节不变、无 tag 产生
      expectSameDigest(docsBefore2, treeDigest(root.docs));
      expectSameDigest(metaBefore2, treeDigest(root.meta));
      expect(
        gitTry(root.root, ["rev-parse", "--verify", `refs/tags/ait/${V}`]),
      ).toBe(null);
    },
  );

  it(
    "执行阶段注入失败（已写入部分文件）→ docs 与 .meta 字节级回退到操作前，撤除故障后可重试成功",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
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
      expect((err as Error).message).toContain("可安全重试");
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
        git(root.root, ["rev-parse", "--verify", `refs/tags/ait/${V}`]),
      ).toBe(retry.commit);
      expect(readMeta(root, V).phase).toBe("merged");
      expect(
        new IndexManager(root).loadBaseline().chunks.map((r) => r.id).sort(),
      ).toEqual([...CHUNK_IDS].sort());
    },
  );

  it(
    "tag 引用预占冲突 → 不阻断 merge（tag_created=false，可回滚性由绑定 SHA 兜底）",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
      await advanceToConfirm(root);
      // 预占 tag 引用制造冲突点
      const preHead = git(root.root, ["rev-parse", "HEAD"]);
      git(root.root, ["tag", `ait/${V}`, preHead]);

      const merge = await versionMerge(root, V);
      // tag 失败不阻断：merge 成功落盘，tag_created=false
      expect(merge.tag_created).toBe(false);
      expect(merge.commit).not.toBe(null);
      expect(readMeta(root, V).phase).toBe("merged");
      expect(typeof readMeta(root, V).docs_commit).toBe("string");
      // 预占 tag 未被移动（SHA 兜底语义：绑定字段承载可回滚性）
      expect(git(root.root, ["rev-parse", `refs/tags/ait/${V}`])).toBe(preHead);
      // 绑定字段仍记录锚点 ref（解析时可回落到 SHA）
      expect(readMeta(root, V).revert_anchor?.docs_ref).toBe(
        `refs/tags/ait/${V}`,
      );
    },
  );
});

// ---------------------------------------------------------------------------
// :TEST 5 — revert 双态
// ---------------------------------------------------------------------------

describe("revert 双态", () => {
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
      const { root } = makeEnv();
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
      const { root } = makeEnv();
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
    const { root } = makeEnv({ hostGit: false });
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
    expect(readMeta(root, V).recovery_journal).toBeNull();
  });

  it(
    "未合入版本：confirm:false 拒绝；confirm:true 物理清空工作区、索引/图/元数据与本版本 chg 文件，基线不动",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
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
    "merged 版本：tag 优先解析锚点，docs 仓 reset 到锚点且 clean",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
      const { vm, merge } = await advanceToMerged(root);
      const docsCommit = readMeta(root, V).docs_commit as string;
      expect(typeof docsCommit).toBe("string");
      // merge 已建 refs/tags/ait/<v>（指向绑定提交）；docs_commit 是更早的 docs 提交
      expect(git(root.root, ["rev-parse", `refs/tags/ait/${V}`])).toBe(
        merge.commit,
      );
      expect(docsCommit).not.toBe(merge.commit);
      // 后续提交使 docs 仓偏离锚点（保持 clean 以便 reset 后校验）
      fs.writeFileSync(
        path.join(root.root, "post-merge-docs.txt"),
        "docs 后续\n",
      );
      gitCommitAll(root.root, "post-merge docs");

      const res = await vm.versionRevert(V, { confirm: true });
      expect(res.mode).toBe("merged");
      // tag 优先：docs 锚点解析为 tag 目标（merge 最终 HEAD，≠ docs_commit）
      expect(res.docs_anchor).toBe(merge.commit);
      expect(res.docs_anchor).not.toBe(docsCommit);
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(merge.commit);
      expect(git(root.root, ["status", "--porcelain"])).toBe("");
      expect(fs.existsSync(path.join(root.root, "post-merge-docs.txt"))).toBe(
        false,
      );
      // merged 回滚不删被回滚版本自身的制品：锚点提交把它们原样带回
      expect(fs.existsSync(path.join(root.meta, `versions/${V}.yaml`))).toBe(
        true,
      );
    },
  );

  it(
    "merged 版本：tag 缺失 → 绑定字段 SHA 兜底（docs 到 docs_commit）",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
      const { vm, merge } = await advanceToMerged(root);
      const docsCommit = readMeta(root, V).docs_commit as string;
      expect(typeof docsCommit).toBe("string");
      // 删除版本号标签 → revert_anchor.docs_ref 与 refs/tags/ait/<v> 同 ref，
      // 一并失效，只能走 docs_commit 兜底
      git(root.root, ["tag", "-d", `ait/${V}`]);
      expect(
        gitTry(root.root, ["rev-parse", "--verify", `refs/tags/ait/${V}`]),
      ).toBe(null);
      // 构造偏离：docs 后续提交
      fs.writeFileSync(path.join(root.root, "later.txt"), "later\n");
      gitCommitAll(root.root, "later docs");

      const res = await vm.versionRevert(V, { confirm: true });
      // SHA 兜底：锚点 = 绑定 docs_commit（≠ tag 曾指向的 merge 最终 HEAD）
      expect(res.docs_anchor).toBe(docsCommit);
      expect(res.docs_anchor).not.toBe(merge.commit);
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(docsCommit);
      expect(git(root.root, ["status", "--porcelain"])).toBe("");
      expect(fs.existsSync(path.join(root.root, "later.txt"))).toBe(false);
    },
  );

  it(
    "merged 版本：双仓同步回滚，双仓到达各自锚点且 clean",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
      const { vm, confirm, merge } = await advanceToMerged(root);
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
    },
  );

  it(
    "merged 版本：单仓 reset 失败（宿主 index.lock 占用）→ 双仓恢复操作前状态",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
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
      const { root } = makeEnv();
      const { vm } = await advanceToMerged(root);
      // 破坏全部 docs 锚点：删版本号标签 + 绑定 docs_commit 置为不存在的 SHA
      git(root.root, ["tag", "-d", `ait/${V}`]);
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
      expect(readMeta(root, V).recovery_journal ?? null).toBe(null);
    },
  );

  it(
    "merged 版本：绑定但不可解析的宿主锚点 → REVERT_PRECHECK_FAILED 零写入",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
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

describe("publish", () => {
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
    const { root } = makeEnv();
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
    "双仓一体发布：按序推送（先宿主后文档）含版本锚点标签",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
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

  it(
    "无远端 / 无上游 → failed + 稳定错误码（PUSH_NO_REMOTE / PUSH_NO_UPSTREAM），不静默跳过",
    { timeout: T },
    async () => {
      // 无远端
      {
        const { root } = makeEnv();
        fs.writeFileSync(path.join(root.cwd, "a.txt"), "a\n");
        gitCommitAll(root.cwd, "host a");
        fs.writeFileSync(path.join(root.root, "b.txt"), "b\n");
        gitCommitAll(root.root, "docs b");
        const report = await push(root);
        expect(report.host.status).toBe("failed");
        expect(report.host.detail).toContain("PUSH_NO_REMOTE");
        expect(report.docs.status).toBe("failed");
        expect(report.docs.detail).toContain("PUSH_NO_REMOTE");
      }
      // 有远端但无上游
      {
        const { root } = makeEnv();
        const holder = mkTmp();
        const bare = path.join(holder, "r.git");
        git(holder, ["init", "--bare", bare]);
        const url = bare.replace(/\\/g, "/");
        git(root.cwd, ["remote", "add", "origin", url]);
        git(root.root, ["remote", "add", "origin", url]);
        const report = await push(root);
        expect(report.host.status).toBe("failed");
        expect(report.host.detail).toContain("PUSH_NO_UPSTREAM");
        expect(report.docs.status).toBe("failed");
        expect(report.docs.detail).toContain("PUSH_NO_UPSTREAM");
      }
    },
  );

  it(
    "单仓失败标明失败仓，不回滚成功侧",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
      // docs 仓可推；宿主仓无远端（失败侧）
      const bareDocs = setupRemote(root.root, "docs-remote");
      fs.writeFileSync(path.join(root.root, "notes.txt"), "docs 待推\n");
      gitCommitAll(root.root, "docs notes");
      const docsHead = git(root.root, ["rev-parse", "HEAD"]);

      const report = await push(root);
      expect(report.host.status).toBe("failed");
      expect(report.host.detail).toContain("PUSH_NO_REMOTE");
      expect(report.docs.status).toBe("pushed");
      // 成功侧不回滚：docs 远端已收敛
      expect(gitBare(bareDocs, ["rev-parse", "main"])).toBe(docsHead);
    },
  );

  it(
    "dryRun 只列待推提交与标签，不推送",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
      const bareHost = setupRemote(root.cwd, "host-remote");
      const bareDocs = setupRemote(root.root, "docs-remote");
      fs.writeFileSync(path.join(root.cwd, "feature.txt"), "host 待推\n");
      gitCommitAll(root.cwd, "host feature");
      fs.writeFileSync(path.join(root.root, "notes.txt"), "docs 待推\n");
      gitCommitAll(root.root, "docs notes");
      git(root.root, ["tag", `ait/${V}`]);
      const bareHostMain = gitBare(bareHost, ["rev-parse", "main"]);
      const bareDocsMain = gitBare(bareDocs, ["rev-parse", "main"]);

      const report = await push(root, { dryRun: true });
      expect(report.host.status).toBe("nothing");
      expect(report.host.detail).toContain("dry-run");
      expect(report.host.detail).toContain("待推提交 1 个");
      expect(report.docs.status).toBe("nothing");
      expect(report.docs.detail).toContain("dry-run");
      expect(report.docs.detail).toContain(`ait/${V}`);
      // 远端零变化：分支未前移、标签未随行
      expect(gitBare(bareHost, ["rev-parse", "main"])).toBe(bareHostMain);
      expect(gitBare(bareDocs, ["rev-parse", "main"])).toBe(bareDocsMain);
      expect(
        gitBare(bareDocs, ["rev-parse", "--verify", `refs/tags/ait/${V}`]),
      ).toBe(null);
    },
  );

  it(
    "宿主非 git 仓 → not_applicable 标明，只发文档仓",
    { timeout: T },
    async () => {
      const { root } = makeEnv({ hostGit: false });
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
// 判定顺序（version_manager 实现逻辑 §7）：非 git 宿主 → 无 anchor →
// tag 已存在 → 无 docs_commit → 以 docs_commit 重建。故 no_docs_commit 用例
// 必须先删掉标签，否则会先命中 tag_present。

describe("backfill-tags", () => {
  it(
    "缺标签 → 以 docs_commit 补建 ait/<v>，记入 backfilled，不改写版本元数据",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
      const { vm, merge } = await advanceToMerged(root);
      const docsCommit = readMeta(root, V).docs_commit as string;
      expect(typeof docsCommit).toBe("string");
      // merge 建在绑定提交上；docs_commit 是更早的 docs 提交，二者不同
      expect(docsCommit).not.toBe(merge.commit);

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
      // 标签重新指向绑定字段 docs_commit（不是 merge 的绑定提交）
      expect(
        git(root.root, ["rev-parse", "--verify", `refs/tags/ait/${V}`]),
      ).toBe(docsCommit);
      // 只建标签：版本元数据逐字节不变
      expectSameDigest(metaBefore, treeDigest(root.meta));
    },
  );

  it(
    "标签已存在 → skipped(tag_present)，既有标签不被移动",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
      const { vm, merge } = await advanceToMerged(root);
      expect(
        git(root.root, ["rev-parse", `refs/tags/ait/${V}`]),
      ).toBe(merge.commit);

      const res = vm.backfillRevertTags();
      expect(res.git).toBe("committed");
      expect(res.backfilled).toEqual([]);
      expect(res.skipped).toEqual([{ version: V, reason: "tag_present" }]);
      // 标签原样保留（非 -f 重建，不指向 docs_commit）
      expect(git(root.root, ["rev-parse", `refs/tags/ait/${V}`])).toBe(
        merge.commit,
      );
    },
  );

  it(
    "已合入但缺 docs_commit → skipped(no_docs_commit)；无 anchor → skipped(no_anchor)",
    { timeout: T },
    async () => {
      // 缺 docs_commit：anchor 在册、标签已删，才轮到 no_docs_commit 判定
      {
        const { root } = makeEnv();
        const { vm } = await advanceToMerged(root);
        git(root.root, ["tag", "-d", `ait/${V}`]);
        const meta = readMeta(root, V);
        expect(meta.revert_anchor?.docs_ref).toBe(`refs/tags/ait/${V}`);
        meta.docs_commit = null;
        saveModel(metaPathOf(root, V), meta);

        const res = vm.backfillRevertTags();
        expect(res.git).toBe("committed");
        expect(res.backfilled).toEqual([]);
        expect(res.skipped).toEqual([{ version: V, reason: "no_docs_commit" }]);
        expect(
          gitTry(root.root, ["rev-parse", "--verify", `refs/tags/ait/${V}`]),
        ).toBe(null);
      }
      // 无 anchor：revert_anchor 缺失优先于 tag 存在性判定
      {
        const { root } = makeEnv();
        const { vm } = await advanceToMerged(root);
        const meta = readMeta(root, V);
        meta.revert_anchor = null;
        saveModel(metaPathOf(root, V), meta);

        const res = vm.backfillRevertTags();
        expect(res.backfilled).toEqual([]);
        expect(res.skipped).toEqual([{ version: V, reason: "no_anchor" }]);
      }
    },
  );

  it(
    "非 git 宿主（docs 非仓）→ git=unavailable，不报错",
    { timeout: T },
    async () => {
      // docs 非 git 仓时，宿主仓也必须非 git：isGitRepo(root.root) 走
      // `git rev-parse --git-dir`，会向上级目录探测，父目录是宿主 git 仓时
      // project-docs 会被判为「仓内子目录」而非非 git 宿主。
      const { root } = makeEnv({ docsGit: false, hostGit: false });
      const res = new VersionManager(root).backfillRevertTags();
      expect(res).toEqual({ backfilled: [], skipped: [], git: "unavailable" });
    },
  );

  it(
    "重复执行幂等：二次全部 skipped(tag_present)，标签与 .meta 零变化",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
      const { vm } = await advanceToMerged(root);
      const docsCommit = readMeta(root, V).docs_commit as string;
      git(root.root, ["tag", "-d", `ait/${V}`]);

      const first = vm.backfillRevertTags();
      expect(first.backfilled).toEqual([V]);
      const metaAfterFirst = treeDigest(root.meta);
      const tagAfterFirst = git(root.root, ["rev-parse", `refs/tags/ait/${V}`]);
      expect(tagAfterFirst).toBe(docsCommit);

      const second = vm.backfillRevertTags();
      expect(second.git).toBe("committed");
      expect(second.backfilled).toEqual([]);
      expect(second.skipped).toEqual([{ version: V, reason: "tag_present" }]);
      expect(git(root.root, ["rev-parse", `refs/tags/ait/${V}`])).toBe(
        tagAfterFirst,
      );
      expectSameDigest(metaAfterFirst, treeDigest(root.meta));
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

describe("读取诊断", () => {
  it(
    "版本工作区文档重复 chunk id → CHUNK_PARSE_ERROR，带文件与行号，零落盘",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
      const vm = await advanceToCommit(root);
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
        const { root } = makeEnv();
        const vm = await advanceToCommit(root);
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
        const { root } = makeEnv();
        const vm = await advanceToCommit(root);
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

        const docsBefore = treeDigest(root.docs);
        const err = await captureErr(vm.versionConfirm(V));
        expect((err as { code?: unknown }).code).toBe("MERGE_SOURCE_MISSING");
        expect((err as { code?: unknown }).code).not.toBe("CHUNK_PARSE_ERROR");
        expect((err as { line?: unknown }).line).toBeUndefined();
        expectSameDigest(docsBefore, treeDigest(root.docs));
        expect(readMeta(root, V).confirmed_plan ?? null).toBe(null);
      }
      // 索引记录指向的工作区文件根本不存在（非本版本正常写路径产生的条目）
      {
        const { root } = makeEnv();
        const vm = await advanceToCommit(root);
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

        const err = await captureErr(vm.versionConfirm(V));
        expect((err as { code?: unknown }).code).toBe("MERGE_SOURCE_MISSING");
        expect((err as { code?: unknown }).code).not.toBe("CHUNK_PARSE_ERROR");
        expect((err as Error).message).toContain("[PRD]-ghost");
        expect(readMeta(root, V).confirmed_plan ?? null).toBe(null);
      }
    },
  );

  it(
    "三类根因不混同：只有文档解析失败报 CHUNK_PARSE_ERROR，缺失一律 MERGE_SOURCE_MISSING，健康路径照常通过",
    { timeout: T },
    async () => {
      /** 结果码：成功记为 `ok`，失败取错误码（不假设三者都会失败）。 */
      const outcomeOf = async (
        label: string,
        body: (doc: string) => void,
      ): Promise<string> => {
        const { root } = makeEnv();
        const vm = await advanceToCommit(root);
        const entry = new IndexManager(root)
          .loadVersionIndex(V)
          .chunks.find((c) => c.id === "[PRD]-demo");
        const doc = workspaceDocPath(root, entry?.file as string);
        body(doc);
        try {
          const confirm = await vm.versionConfirm(V);
          if (confirm.passed && confirm.planned_operations === CHUNK_IDS.length) {
            return "ok";
          }
          return `unexpected:${JSON.stringify(confirm)}`;
        } catch (err) {
          return String((err as { code?: unknown }).code);
        }
      };

      const healthy = await outcomeOf("文件与 chunk 齐备", () => {});
      const noChunk = await outcomeOf("文件内无该 chunk", (doc) => {
        const original = fs.readFileSync(doc, "utf-8");
        fs.writeFileSync(doc, dropChunkText(original, "[PRD]-demo"));
      });
      const noFile = await outcomeOf("文件缺失", (doc) => {
        fs.rmSync(doc);
      });
      const unparsable = await outcomeOf("文档解析失败", (doc) => {
        const original = fs.readFileSync(doc, "utf-8");
        fs.writeFileSync(doc, duplicateChunkText(original, "[PRD]-demo"));
      });

      // 对照：健康工作区正常通过，证明上面三种失败都来自被注入的那一处
      expect(healthy).toBe("ok");
      // 缺失类两种根因归同一码
      expect(noChunk).toBe("MERGE_SOURCE_MISSING");
      expect(noFile).toBe("MERGE_SOURCE_MISSING");
      // 解析类独占另一码，不被吞成源缺失
      expect(unparsable).toBe("CHUNK_PARSE_ERROR");
      // 严格二分：三类根因落在两个互不相交的码上，且没有任何第三种码混入
      expect(new Set([noChunk, noFile, unparsable])).toEqual(
        new Set(["MERGE_SOURCE_MISSING", "CHUNK_PARSE_ERROR"]),
      );
      expect(unparsable).not.toBe(noFile);
      expect(unparsable).not.toBe(noChunk);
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

describe("override 冲突门禁", () => {
  it(
    "基线含 [PRD]-new：prd create [PRD]-new --overrides [PRD]-demo 成功（create 不拦截），version confirm 拒绝 MODIFY_RENAME_COLLISION 且 docs/.meta 零落盘",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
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
      const { root } = makeEnv();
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
      const { root } = makeEnv();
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

describe("生成回执门禁", () => {
  it.each([false, true])("缺回执（prepare=%s）：report 报告且允许确认，block 零落盘拒绝", { timeout: T }, async (prepared) => {
    const { root } = makeEnv();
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
    const { root } = makeEnv({ hostGit: false });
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
    const { root } = makeEnv({ hostGit: false });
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
      const { root } = makeEnv();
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
    const { root } = makeEnv();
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
    const { root } = makeEnv();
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
    const { root } = makeEnv();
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

describe("实际正文门禁", () => {
  for (const gate of ["confirm", "merge"] as const) {
    it.each(CONTENT_CORRUPTIONS)(gate + " 拒绝 $name 且受管目录零落盘", { timeout: T }, async ({ file, code, mutate }) => {
      const { root } = makeEnv();
      const vm = await buildGenerationVersion(root);
      if (gate === "merge") await vm.versionConfirm(V);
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

describe("原始图端点门禁", () => {
  for (const gate of ["confirm", "merge"] as const) {
    for (const side of ["baseline", "version"] as const) {
      it.each([false, true])(gate + " 拒绝 " + side + " 原始图悬空边（双端缺失=%s）且零落盘", { timeout: T }, async (bothMissing) => {
        const { root } = makeEnv();
        const vm = await versionOverBaseline(root);
        if (gate === "merge") await vm.versionConfirm(V);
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
    const { root } = makeEnv();
    const vm = await versionOverBaseline(root);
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

describe("连续两轮基线字节隔离", () => {
  it("第一轮 merge 清理生命周期；第二轮逐层写入、confirm、返工、commit 与未合入 revert 均不改基线或历史", { timeout: T }, async () => {
    const { root } = makeEnv();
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

describe("既有治理策略的版本门禁", () => {
  it.each(["confirm", "merge"] as const)("纯文档版本 %s 仍阻断缺失的基线制品，零提交且受管目录零落盘", { timeout: T }, async (gate) => {
    const { root } = makeEnv();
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
    const { root } = makeEnv();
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
    expect((error as Error).message).toContain("recovery");
    expectManagedUnchanged(root, before);
    expect(readMeta(root, V).confirmed_plan?.input_fingerprint).toBe(confirmed.plan_fingerprint);
    expect([root.cwd, root.root].map((dir) => git(dir, ["rev-parse", "HEAD"]))).toEqual(heads);
  });

  it("warn 在 confirm/merge 返回相同定位，纯文档回执豁免且未配 scope 的非 Git 宿主可用", { timeout: T }, async () => {
    const { root } = makeEnv({ hostGit: false });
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
    const { root } = makeEnv();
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
    const { root } = makeEnv({ hostGit: false });
    const vm = await advanceToCommit(root);
    writeLocalConfig(root.meta, policy);
    const before = managedSnapshot(root);
    await expectErrCode(vm.versionConfirm(V), "CONFIG_UNREADABLE");
    expectManagedUnchanged(root, before);
  });

  for (const enforcement of ["warn", "block"] as const) {
    it.each(["UNCOVERED_ARTIFACT", "TEST_SPLIT_UNCOVERED", "DERIVES_RESIDUE"] as const)(
      enforcement + " 治理实际 %s，warn 在 merge 保留诊断，block 不落盘", { timeout: T }, async (code) => {
        const { root } = makeEnv();
        const vm = new VersionManager(root);
        vm.versionCreate(V);
        await createWithContext(root, "prd", "[PRD]-demo", PRD_DOC + "\n\n" + seedRequirement("[PRD]-demo:behavior", "demo 制品"));
        await dispatchOk(root.cwd, ["prd", "confirm"]);
        const leaf = code === "TEST_SPLIT_UNCOVERED"
          ? FSD_LEAF_DOC.replaceAll(":implementation", ":TEST")
          : FSD_LEAF_DOC + (code === "DERIVES_RESIDUE" ? "\n\n满足 [PRD]-demo:behavior。" : "");
        await createWithContext(root, "fsd", "[FSD]-demo", FSD_DOC + "\n\n" + leaf, ["--parent", "[PRD]-demo"]);
        await dispatchOk(root.cwd, ["fsd", "confirm"]);
        if (code === "DERIVES_RESIDUE") {
          writeLocalConfig(root.meta, { derives_residue: { enforcement } });
        } else {
          writeLocalConfig(root.meta, { artifact_scopes: { tests: { parent_suffix: ":TEST", enforcement } } });
        }
        if (code === "UNCOVERED_ARTIFACT") {
          fs.mkdirSync(path.join(root.cwd, "tests"));
          fs.writeFileSync(path.join(root.cwd, "tests/unmanaged.test.ts"), "export {};\n");
          git(root.cwd, ["add", "--", "tests/unmanaged.test.ts"]);
        }
        const before = managedSnapshot(root);
        const hostHead = git(root.cwd, ["rev-parse", "HEAD"]);
        if (enforcement === "block") {
          const error = await captureErr(vm.versionConfirm(V));
          expect(error).toMatchObject({ code: "INVARIANT_VIOLATION" });
          expect((error as Error).message).toContain(code);
          expectManagedUnchanged(root, before);
          expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(hostHead);
        } else {
          const confirmed = await vm.versionConfirm(V);
          expect(confirmed.warnings).toEqual([expect.objectContaining({ code, enforcement })]);
          expect((await versionMerge(root, V)).warnings).toEqual(confirmed.warnings);
        }
      },
    );
  }

  it.each(["existence", "scope", "path-exemption", "node-exemption", "derives"] as const)(
    "确认后 %s 策略变化使计划过期，重新确认后可合入", { timeout: T }, async (change) => {
      const { root } = makeEnv();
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

describe("语料副本隔离", () => {
  it("保留两仓历史、工程跟踪与忽略制品，原验收在复制的依赖上运行且子进程不继承语料目录", { timeout: T }, async () => {
    const { root: source } = makeEnv();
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
    const { root: source } = makeEnv();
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

// ---------------------------------------------------------------------------
// E2 — spec-evolution/1 版本基础、批次投影与检查点
//
// 本区只登记已真实实现并执行的 E2 测试。E3/E4 后续责任
//（unit_merge_engine / unit_version_recovery / unit_generation_coordinator /
// module_versioning_versioning_tests）仍由各自设计和实现阶段补齐；这里不创建
// skip/todo/stub，也不把本组通过登记成完整模块 receipt。
// ---------------------------------------------------------------------------

const E2_VERSION = "v1.0";
const E2_NEXT_VERSION = "v1.1";
const E2_PRD_ROOT = "[PRD]-e2";
const E2_PRD_REQUIREMENT = "[PRD]-e2:feature";
const E2_FSD_ROOT = "[FSD]-e2";
const E2_FSD_IMPL = "[FSD]-e2:implementation";
const E2_FSD_TEST = "[FSD]-e2:TEST";
const E2_LOCK_PRD_OTHER = "[PRD]-e2:other";
const E2_LOCK_FSD_EXISTING = "[FSD]-e2:existing";
const E2_DERIVES: Specs.Edge = {
  src: E2_PRD_REQUIREMENT,
  dst: E2_FSD_IMPL,
  rel: "derives",
};

const e2MutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
const e2MutableOs = createRequire(import.meta.url)("node:os") as typeof os;
let e2MutationSequence = 0;

interface E2ProjectFixture {
  base: string;
  project: Protocol.ProjectContext;
  baseline: Specs.MutationSnapshot;
}

interface E2ChunkFact {
  id: Protocol.ChunkId;
  layer: Protocol.Layer;
  containingChunk: Protocol.ChunkId | null;
  role: Specs.Chunk["role"];
}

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

function e2ProjectFixture(): { base: string; project: Protocol.ProjectContext } {
  const base = mkTmp();
  const docsRoot = path.join(base, "project-docs", "docs");
  const metaRoot = path.join(base, "project-docs", ".meta");
  // 合法项目骨架来自 init 契约；版本工作目录仍必须由 openVersion 自己产生。
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(path.join(metaRoot, "versions"), { recursive: true });
  return {
    base,
    project: {
      cwd: base,
      docsRoot,
      metaRoot,
    },
  };
}

async function e2WithRecoveryHome<T>(work: () => Promise<T>): Promise<T> {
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

async function e2RunPlan(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  sourceRevision: Protocol.Sha256;
  purpose: MutationPurpose;
  plan: MutationPlan;
  recovery?: "resume" | "compensate";
}): Promise<Protocol.Result<MutationOutcome>> {
  return withVerifiedOperation({
    authorize: async () => ({
      ok: true,
      data: {
        project: structuredClone(input.project),
        version: structuredClone(input.version),
        purpose: input.purpose,
        expectedRevision: input.sourceRevision,
        grants: input.plan.executionUses.map((use) => structuredClone(use.grant)),
      },
    }),
    revalidate: async () => ({ ok: true, data: { revision: input.sourceRevision } }),
    execute: (operation) => executeMutation({
      operation,
      plan: input.plan,
      ...(input.recovery === undefined ? {} : { recovery: input.recovery }),
    }),
  });
}

async function e2ExecuteWriteSets(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  sourceRevision: Protocol.Sha256;
  writeSets: Foundation.WriteSet[];
  label: string;
  purpose?: MutationPurpose;
}): Promise<{ plan: MutationPlan; outcome: MutationOutcome }> {
  const writeSets = input.writeSets.filter((set) => set.changes.length > 0);
  expect(writeSets.length, `${input.label}: real transaction must contain writes`).toBeGreaterThan(0);
  const ordinal = ++e2MutationSequence;
  const mutationId = `versioning-e2-${String(ordinal).padStart(6, "0")}`;
  const requestFingerprint = e2Sha256(
    `${mutationId}\n${input.sourceRevision}\n${writeSets.flatMap((set) => set.changes.map((change) => change.path)).join("\n")}`,
  );
  const purpose = input.purpose ?? "spec.apply";
  const plan = e2Data(await prepareMutation({
    project: input.project,
    mutationId,
    requestFingerprint,
    intent: {
      version: input.version,
      purpose,
      sourceRevision: input.sourceRevision,
    },
    fileSets: writeSets,
    recoveryRoot: mkTmp(),
  }), `${input.label} prepare`);
  const outcome = e2Data(await e2RunPlan({
    project: input.project,
    version: input.version,
    sourceRevision: input.sourceRevision,
    purpose,
    plan,
  }), `${input.label} execute`);
  expect(outcome.status, `${input.label}: ${JSON.stringify(outcome.issues)}`).toBe("completed");
  return { plan, outcome };
}

async function e2InitializeEmptyBaseline(): Promise<E2ProjectFixture> {
  const fixture = e2ProjectFixture();
  const empty = e2Data(emptySpecState({ project: fixture.project }), "E2 emptySpecState");
  await e2ExecuteWriteSets({
    project: fixture.project,
    version: { kind: "baseline" },
    sourceRevision: empty.snapshot.revision,
    writeSets: [empty.writes],
    label: "E2 initialize strict empty baseline",
  });
  const baseline = e2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "baseline" },
  }), "E2 read strict empty baseline");
  return { ...fixture, baseline };
}

function e2Document(
  file: Protocol.SpecFile,
  version: Protocol.VersionRef,
  content: string,
  facts: readonly E2ChunkFact[],
): { document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } {
  const parsed = e2Data(parseSpecDocument({ file, version, content }), `E2 parse ${file}`);
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  expect(parsed.chunks.map((chunk) => chunk.id)).toEqual(facts.map((fact) => fact.id));
  return {
    document: parsed.document,
    chunks: parsed.chunks.map((chunk) => {
      const fact = byId.get(chunk.id);
      if (fact === undefined) throw new Error(`E2 missing graph fact for ${chunk.id}`);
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

const E2_PRD_BYTES = [
  "# E2 exact header  ",
  "",
  `<!-- @id:${E2_PRD_ROOT} -->`,
  "## E2 product",
  "",
  "### 概述",
  "保留 CRLF、尾随空格与完整原字节。  ",
  "",
  "### 范围",
  "验证版本基础与检查点。",
  "",
  "### 目标与度量",
  "所有状态来自真实 codec 与 transaction。",
  "",
  "### 反向要求",
  "- 不在测试侧创建版本目录。",
  "",
  `<!-- @id:${E2_PRD_REQUIREMENT} -->`,
  "## 需求：E2 feature",
  "",
  "**用户故事:** 作为维护者，我希望锁定真实批次，以便返工后不会自动重确认。",
  "",
  "#### 验收标准",
  "",
  "1. WHEN 批次确认后返工 THEN 系统 SHALL 只接受新的当前决定。",
  "",
].join("\r\n");

const E2_FSD_BYTES = [
  `<!-- @id:${E2_FSD_ROOT} -->`,
  "## E2 module root",
  "",
  "### 对外接口",
  "",
  "### 模块职责",
  "协调 E2 版本状态。",
  "",
  `<!-- @id:${E2_FSD_IMPL} -->`,
  "## E2 implementation",
  "",
  "### 对外接口",
  "readE2State(): string",
  "",
  "### 模块职责",
  "提供 E2 状态读取。",
  "",
  `<!-- @id:${E2_FSD_TEST} -->`,
  "## TEST",
  "",
  "### 对外接口",
  "",
  "### 模块职责",
  "验证 E2 版本状态。",
  "",
].join("\r\n");

const E2_LOCK_PRD_BYTES = `${E2_PRD_BYTES}\r\n${[
  `<!-- @id:${E2_LOCK_PRD_OTHER} -->`,
  "## 需求：E2 other",
  "",
  "**用户故事:** 作为维护者，我希望保留另一条真实需求，以便验证 locked target。",
  "",
  "#### 验收标准",
  "",
  "1. WHEN 新增关系触及已锁目标 THEN 系统 SHALL 写前拒绝。",
  "",
].join("\r\n")}`;

const E2_LOCK_FSD_BYTES = `${E2_FSD_BYTES}\r\n${[
  `<!-- @id:${E2_LOCK_FSD_EXISTING} -->`,
  "## E2 existing responsibility",
  "",
  "### 对外接口",
  "readExistingState(): string",
  "",
  "### 模块职责",
  "作为已存在且未被首批锁定的真实下游。",
  "",
].join("\r\n")}`;

function e2NormalSemantic(project: Protocol.ProjectContext): Specs.Snapshot {
  const version: Protocol.VersionRef = { kind: "baseline" };
  const prd = e2Document("prd/[PRD]-e2.md", version, E2_PRD_BYTES, [
    { id: E2_PRD_ROOT, layer: "prd", containingChunk: null, role: "root" },
    { id: E2_PRD_REQUIREMENT, layer: "prd", containingChunk: E2_PRD_ROOT, role: "responsibility" },
  ]);
  const fsd = e2Document("fsd/[FSD]-e2.md", version, E2_FSD_BYTES, [
    { id: E2_FSD_ROOT, layer: "fsd", containingChunk: null, role: "root" },
    { id: E2_FSD_IMPL, layer: "fsd", containingChunk: E2_FSD_ROOT, role: "responsibility" },
    { id: E2_FSD_TEST, layer: "fsd", containingChunk: E2_FSD_ROOT, role: "test" },
  ]);
  const withoutRevision: Omit<Specs.Snapshot, "revision"> = {
    profile: "spec-evolution/1",
    project: structuredClone(project),
    version,
    chunks: [...prd.chunks, ...fsd.chunks],
    edges: [{ src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" }],
    documents: [prd.document, fsd.document],
    artifacts: [],
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  };
  return {
    ...withoutRevision,
    revision: e2Data(hashSnapshot(withoutRevision), "E2 hash normal semantic baseline"),
  };
}

function e2LockSemantic(project: Protocol.ProjectContext): Specs.Snapshot {
  const version: Protocol.VersionRef = { kind: "baseline" };
  const prd = e2Document("prd/[PRD]-e2.md", version, E2_LOCK_PRD_BYTES, [
    { id: E2_PRD_ROOT, layer: "prd", containingChunk: null, role: "root" },
    { id: E2_PRD_REQUIREMENT, layer: "prd", containingChunk: E2_PRD_ROOT, role: "responsibility" },
    { id: E2_LOCK_PRD_OTHER, layer: "prd", containingChunk: E2_PRD_ROOT, role: "responsibility" },
  ]);
  const fsd = e2Document("fsd/[FSD]-e2.md", version, E2_LOCK_FSD_BYTES, [
    { id: E2_FSD_ROOT, layer: "fsd", containingChunk: null, role: "root" },
    { id: E2_FSD_IMPL, layer: "fsd", containingChunk: E2_FSD_ROOT, role: "responsibility" },
    { id: E2_FSD_TEST, layer: "fsd", containingChunk: E2_FSD_ROOT, role: "test" },
    { id: E2_LOCK_FSD_EXISTING, layer: "fsd", containingChunk: E2_FSD_ROOT, role: "responsibility" },
  ]);
  const withoutRevision: Omit<Specs.Snapshot, "revision"> = {
    profile: "spec-evolution/1",
    project: structuredClone(project),
    version,
    chunks: [...prd.chunks, ...fsd.chunks],
    edges: [
      { src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" },
      { src: E2_LOCK_PRD_OTHER, dst: E2_LOCK_FSD_EXISTING, rel: "derives" },
    ],
    documents: [prd.document, fsd.document],
    artifacts: [],
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  };
  return {
    ...withoutRevision,
    revision: e2Data(hashSnapshot(withoutRevision), "E2 hash lock semantic baseline"),
  };
}

async function e2MaterializeLockBaseline(): Promise<E2ProjectFixture> {
  const fixture = await e2InitializeEmptyBaseline();
  const materialized = e2Data(materializeSpecStorage({
    before: fixture.baseline,
    after: e2LockSemantic(fixture.project),
    history: null,
    profileState: fixture.baseline.profileState,
  }), "E2 materialize lock baseline");
  await e2ExecuteWriteSets({
    project: fixture.project,
    version: { kind: "baseline" },
    sourceRevision: fixture.baseline.revision,
    writeSets: [materialized.writes],
    label: "E2 commit lock baseline",
  });
  const baseline = e2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "baseline" },
  }), "E2 reload lock baseline");
  return { ...fixture, baseline };
}

async function e2MaterializeNormalBaseline(): Promise<E2ProjectFixture> {
  const fixture = await e2InitializeEmptyBaseline();
  const semantic = e2NormalSemantic(fixture.project);
  const materialized = e2Data(materializeSpecStorage({
    before: fixture.baseline,
    after: semantic,
    history: null,
    profileState: fixture.baseline.profileState,
  }), "E2 materialize normal baseline");
  await e2ExecuteWriteSets({
    project: fixture.project,
    version: { kind: "baseline" },
    sourceRevision: fixture.baseline.revision,
    writeSets: [materialized.writes],
    label: "E2 commit normal baseline",
  });
  const baseline = e2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "baseline" },
  }), "E2 reload normal baseline");
  return { ...fixture, baseline };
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

function e2CheckpointFile(
  project: Protocol.ProjectContext,
  version: string,
  layer: "start" | Protocol.Layer,
  revision: string,
): string {
  return path.join(project.metaRoot, "spec-checkpoints", version, layer, `${revision}.json`);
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

function e2GraphProposal(
  before: Specs.MutationSnapshot,
  action: "add" | "remove",
): Specs.Proposal {
  const graph = e2EmptyGraphDelta();
  graph[action] = [structuredClone(E2_DERIVES)];
  const proposal = e2Data(proposeSpecChange({
    before,
    changes: { decisions: [], graph },
    validation: {
      stage: "prd",
      required: [],
      pendingAllowed: true,
      policy: structuredClone(before.policy),
    },
  }), `E2 propose graph ${action}`);
  expect(
    proposal.report.passed,
    proposal.report.issues.map((issue) => `${issue.code}:${issue.message}`).join(" | "),
  ).toBe(true);
  return proposal;
}

function e2RelationProposal(input: {
  before: Specs.MutationSnapshot;
  edge: Specs.Edge;
  action: "add" | "remove";
}): Specs.Proposal {
  const graph = e2EmptyGraphDelta();
  graph[input.action] = [structuredClone(input.edge)];
  const proposal = e2Data(proposeSpecChange({
    before: input.before,
    changes: { decisions: [], graph },
    validation: {
      stage: "prd",
      required: [],
      pendingAllowed: true,
      policy: structuredClone(input.before.policy),
    },
  }), `E2 propose ${input.action} ${input.edge.rel} ${input.edge.src} -> ${input.edge.dst}`);
  expect(
    proposal.report.passed,
    proposal.report.issues.map((issue) => `${issue.code}:${issue.message}`).join(" | "),
  ).toBe(true);
  return proposal;
}

function e2ReplaceRelationProposal(input: {
  before: Specs.MutationSnapshot;
  remove: Specs.Edge;
  add: Specs.Edge;
}): Specs.Proposal {
  const graph = e2EmptyGraphDelta();
  graph.remove.push(structuredClone(input.remove));
  graph.add.push(structuredClone(input.add));
  const proposal = e2Data(proposeSpecChange({
    before: input.before,
    changes: { decisions: [], graph },
    validation: {
      stage: "prd",
      required: [],
      pendingAllowed: true,
      policy: structuredClone(input.before.policy),
    },
  }), `E2 replace ${input.remove.rel} relation`);
  expect(
    proposal.report.passed,
    proposal.report.issues.map((issue) => `${issue.code}:${issue.message}`).join(" | "),
  ).toBe(true);
  return proposal;
}

function e2NewFsdSiblingProposal(input: {
  before: Specs.MutationSnapshot;
  id: Protocol.ChunkId;
  edge: Specs.Edge;
}): Specs.Proposal {
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push({
    id: input.id,
    file: "fsd/[FSD]-e2.md",
    layer: "fsd",
    containingChunk: E2_FSD_ROOT,
    role: "responsibility",
  });
  graph.add.push(structuredClone(input.edge));
  const content = [
    `<!-- @id:${input.id} -->`,
    `## ${input.id} responsibility`,
    "",
    "### 对外接口",
    "readLockedBoundary(): string",
    "",
    "### 模块职责",
    "作为本批真实新建的同级责任节点。",
    "",
  ].join("\r\n");
  const proposal = e2Data(proposeSpecChange({
    before: input.before,
    changes: {
      decisions: [{
        id: input.id,
        action: "add",
        content,
        placement: { file: "fsd/[FSD]-e2.md", after: E2_LOCK_FSD_EXISTING },
        reason: "exercise locked relation boundary with one real new sibling",
      }],
      graph,
    },
    validation: {
      stage: "prd",
      required: [],
      pendingAllowed: true,
      policy: structuredClone(input.before.policy),
    },
  }), `E2 propose new FSD sibling ${input.id}`);
  expect(
    proposal.report.passed,
    proposal.report.issues.map((issue) => `${issue.code}:${issue.message}`).join(" | "),
  ).toBe(true);
  return proposal;
}

async function e2LockedGraphFixture(): Promise<E2ProjectFixture & {
  working: Specs.MutationSnapshot;
  lockedBatch: string;
}> {
  const fixture = await e2MaterializeLockBaseline();
  expect(fs.existsSync(path.join(fixture.base, "project-docs", "versions", E2_VERSION))).toBe(false);
  e2Data(await openVersion({ project: fixture.project, version: E2_VERSION }), "E2 open lock version");
  const opened = e2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "version", id: E2_VERSION },
  }), "E2 read lock working version");
  const first = e2GraphProposal(opened, "add");
  const applied = await e2ApplyGraphProposal({
    fixture,
    before: opened,
    proposal: first,
    expectedPhase: "empty",
  });
  const lockedBatch = first.history.batches.at(-1)?.id;
  if (lockedBatch === undefined) throw new Error("E2 lock fixture has no first batch");
  const committed = e2Data(await commitVersion({
    project: fixture.project,
    version: E2_VERSION,
  }), "E2 lock fixture standalone commit");
  expect(committed.changes).toEqual([lockedBatch]);
  expect(committed.committed).toEqual([E2_PRD_REQUIREMENT, E2_FSD_IMPL]);
  const working = e2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "version", id: E2_VERSION },
  }), "E2 reread locked working version");
  return { ...fixture, working, lockedBatch };
}

async function e2OpenNormalVersion(): Promise<E2ProjectFixture & {
  opened: Awaited<ReturnType<typeof openVersion>> extends Protocol.Result<infer T> ? T : never;
  working: Specs.MutationSnapshot;
}> {
  const fixture = await e2MaterializeNormalBaseline();
  expect(fs.existsSync(path.join(fixture.base, "project-docs", "versions", E2_VERSION))).toBe(false);
  const opened = e2Data(await openVersion({
    project: fixture.project,
    version: E2_VERSION,
    title: "E2 normal iteration",
  }), "E2 open normal version");
  const working = e2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "version", id: E2_VERSION },
  }), "E2 read opened working version");
  return { ...fixture, opened, working };
}

async function e2ApplyGraphProposal(input: {
  fixture: E2ProjectFixture;
  before: Specs.MutationSnapshot;
  proposal: Specs.Proposal;
  expectedPhase: Protocol.Phase;
}): Promise<{ progress: Awaited<ReturnType<typeof prepareVersionProgress>> extends Protocol.Result<infer T> ? T : never; working: Specs.MutationSnapshot }> {
  const progress = e2Data(await prepareVersionProgress({
    project: input.fixture.project,
    version: E2_VERSION,
    before: input.before,
    working: input.proposal.after,
    layer: "prd",
    expectedPhase: input.expectedPhase,
    nextPhase: "prd-creating",
    commit: "none",
  }), "E2 prepare graph apply progress");
  await e2ExecuteWriteSets({
    project: input.fixture.project,
    version: { kind: "version", id: E2_VERSION },
    sourceRevision: progress.sourceRevision,
    writeSets: [input.proposal.writes, progress.writes],
    label: "E2 apply graph proposal and progress",
  });
  const working = e2Data(await readMutationSnapshot({
    project: input.fixture.project,
    version: { kind: "version", id: E2_VERSION },
  }), "E2 reload graph proposal");
  expect(working.revision).toBe(input.proposal.after.revision);
  return { progress, working };
}

async function e2ConfirmedPrdCheckpoint(): Promise<E2ProjectFixture & {
  working: Specs.MutationSnapshot;
  batchId: string;
  checkpoint: Specs.MutationSnapshot;
}> {
  const fixture = await e2OpenNormalVersion();
  const proposal = e2GraphProposal(fixture.working, "add");
  const applied = await e2ApplyGraphProposal({
    fixture,
    before: fixture.working,
    proposal,
    expectedPhase: "empty",
  });
  const batchId = proposal.history.batches.at(-1)?.id;
  if (batchId === undefined) throw new Error("E2 graph proposal has no change batch");
  const confirm = e2Data(await prepareVersionProgress({
    project: fixture.project,
    version: E2_VERSION,
    before: applied.working,
    working: applied.working,
    layer: "prd",
    expectedPhase: "prd-creating",
    nextPhase: "prd-confirm",
    commit: "pending",
  }), "E2 prepare PRD confirmation checkpoint");
  expect(confirm.changes).toEqual([batchId]);
  expect(confirm.checkpoint).toBe(applied.working.revision);
  await e2ExecuteWriteSets({
    project: fixture.project,
    version: { kind: "version", id: E2_VERSION },
    sourceRevision: confirm.sourceRevision,
    writeSets: [confirm.writes],
    label: "E2 commit PRD confirmation checkpoint",
  });
  const checkpoint = e2Data(await readVersionCheckpoint({
    project: fixture.project,
    version: E2_VERSION,
    layer: "prd",
  }), "E2 read PRD checkpoint");
  return { ...fixture, working: applied.working, batchId, checkpoint };
}

async function e2PatchPromiseMethod<T>(
  method: "rename",
  replacement: unknown,
  work: () => Promise<T>,
): Promise<T> {
  const promises = e2MutableFs.promises as unknown as Record<string, unknown>;
  const descriptor = Object.getOwnPropertyDescriptor(promises, method);
  if (descriptor === undefined) throw new Error(`missing fs.promises.${method}`);
  Object.defineProperty(promises, method, { ...descriptor, value: replacement });
  try {
    return await work();
  } finally {
    Object.defineProperty(promises, method, descriptor);
  }
}

function e2InjectedIoError(syscall: string): NodeJS.ErrnoException {
  const error = new Error(`EACCES: injected ${syscall} failure`) as NodeJS.ErrnoException;
  error.code = "EACCES";
  error.syscall = syscall;
  return error;
}

async function e2FailBusinessRename<T>(input: {
  matches: (destination: string) => boolean;
  work: () => Promise<T>;
  beforeFailure?: () => void;
}): Promise<T> {
  const original = e2MutableFs.promises.rename;
  let injected = false;
  return e2PatchPromiseMethod("rename", async (
    source: fs.PathLike,
    destination: fs.PathLike,
  ): Promise<void> => {
    if (
      !injected &&
      path.basename(String(source)).endsWith(".stage") &&
      input.matches(path.resolve(String(destination)))
    ) {
      injected = true;
      input.beforeFailure?.();
      throw e2InjectedIoError("rename-business-target");
    }
    await Reflect.apply(original, e2MutableFs.promises, [source, destination]);
  }, input.work);
}

async function e2LegacyMigrationFixture(options?: { artifact?: boolean }): Promise<{
  root: ProjectRoot;
  project: Protocol.ProjectContext;
}> {
  const { root } = makeEnv();
  writeRepositories(root.cwd, {
    hostUrl: root.cwd,
    docsUrl: root.root,
    hostBranch: "main",
    docsBranch: "main",
  });
  gitCommitAll(root.root, "record repository identities");
  if (options?.artifact === true) {
    const { vm } = await generatedVersion(root);
    await vm.versionConfirm(V);
    await versionMerge(root, V);
  } else {
    await advanceToMerged(root);
  }
  return {
    root,
    project: { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta },
  };
}

describe("quality_versioning_tests | E2 真实初始化与只读观察", () => {
  it("严格空基线经 codec+Transactions 初始化，openVersion 不依赖测试侧预建版本目录", { timeout: T }, async () => {
    await e2WithRecoveryHome(async () => {
      const fixture = await e2InitializeEmptyBaseline();
      const versionRoot = path.join(fixture.base, "project-docs", "versions", E2_VERSION);
      expect(fs.existsSync(versionRoot)).toBe(false);

      const opened = e2Data(await openVersion({
        project: fixture.project,
        version: E2_VERSION,
        title: "strict empty",
      }), "E2 open strict empty version");
      expect(opened).toMatchObject({
        version: E2_VERSION,
        title: "strict empty",
        basedOn: null,
        phase: "empty",
        chunkStates: [],
      });
      const beforeReads = treeDigest(path.join(fixture.base, "project-docs"));
      const explicit = e2Data(await readVersionSnapshot({
        project: fixture.project,
        version: E2_VERSION,
      }), "E2 explicit version read");
      const active = e2Data(await readVersionSnapshot({
        project: fixture.project,
      }), "E2 active version read");
      const history = e2Data(await readVersionHistory({ project: fixture.project }), "E2 version history");
      const start = e2Data(await readVersionCheckpoint({
        project: fixture.project,
        version: E2_VERSION,
        layer: "start",
      }), "E2 start checkpoint");
      expect(explicit).toEqual(active);
      expect(history.versions.map((version) => version.version)).toEqual([E2_VERSION]);
      expect(start.revision).toBe(opened.revision);
      expect(start.semantic.version).toEqual({ kind: "version", id: E2_VERSION });
      expect(start.semantic.chunks).toEqual([]);
      expectSameDigest(beforeReads, treeDigest(path.join(fixture.base, "project-docs")));
    });
  });

  it("普通完整基线逐字节携带到同一 VersionRef，原 baseline 在 open/read 后保持不变", { timeout: T }, async () => {
    await e2WithRecoveryHome(async () => {
      const fixture = await e2MaterializeNormalBaseline();
      const baselineRevision = fixture.baseline.revision;
      const baselineStorage = e2LoadedStorage(fixture.baseline);
      const baselineDocs = treeDigest(fixture.project.docsRoot);
      const opened = e2Data(await openVersion({
        project: fixture.project,
        version: E2_VERSION,
      }), "E2 open complete baseline version");
      expect(opened.phase).toBe("empty");

      const working = e2Data(await readMutationSnapshot({
        project: fixture.project,
        version: { kind: "version", id: E2_VERSION },
      }), "E2 read carried working baseline");
      const expectedRef: Protocol.VersionRef = { kind: "version", id: E2_VERSION };
      expect(working.semantic.version).toEqual(expectedRef);
      expect(working.semantic.documents.every((document) =>
        document.version.kind === "version" && document.version.id === E2_VERSION)).toBe(true);
      expect(working.semantic.chunks.every((chunk) =>
        chunk.source.version.kind === "version" && chunk.source.version.id === E2_VERSION)).toBe(true);
      expect(new Map(working.semantic.documents.map((document) => [
        document.file,
        document.content,
      ]))).toEqual(new Map([
        ["prd/[PRD]-e2.md", E2_PRD_BYTES],
        ["fsd/[FSD]-e2.md", E2_FSD_BYTES],
      ]));
      expect(working.semantic.edges).toEqual(fixture.baseline.semantic.edges);

      const baselineAfter = e2Data(await readMutationSnapshot({
        project: fixture.project,
        version: { kind: "baseline" },
      }), "E2 reread immutable baseline");
      expect(baselineAfter.revision).toBe(baselineRevision);
      expect(e2LoadedStorage(baselineAfter)).toEqual(baselineStorage);
      expectSameDigest(baselineDocs, treeDigest(fixture.project.docsRoot));
    });
  });
});

describe("unit_version_manager | E2 open、进度、迁移与检查点", () => {
  it("legacy 只能使用真实 preflight fingerprint；配置、仓 HEAD 与外部活动版本漂移均拒绝", { timeout: 120_000 }, async () => {
    await e2WithRecoveryHome(async () => {
      const wrongProfile = await e2LegacyMigrationFixture();
      const withoutMigration = await openVersion({
        project: wrongProfile.project,
        version: E2_VERSION,
      });
      expect(withoutMigration).toMatchObject({ ok: false, code: "MIGRATION_REQUIRED" });
      expect(fs.existsSync(path.join(wrongProfile.project.metaRoot, "versions", `${E2_VERSION}.yaml`))).toBe(false);

      const preflight = e2Data(await readMigrationPreflight({ project: wrongProfile.project }), "E2 real migration preflight");
      expect(preflight).toMatchObject({
        protocol: "spec-migration/1",
        sourceProfile: "legacy-v019",
        targetProfile: "spec-evolution/1",
        eligible: true,
      });
      expect(preflight.baselineFingerprint).toMatch(/^[0-9a-f]{64}$/);
      writeLocalConfig(wrongProfile.project.metaRoot, { acceptanceCommand: "exit 0" });
      const staleConfig = await openVersion({
        project: wrongProfile.project,
        version: E2_VERSION,
        migration: {
          protocol: "spec-migration/1",
          baselineFingerprint: preflight.baselineFingerprint,
        },
      });
      expect(staleConfig).toMatchObject({ ok: false, code: "MIGRATION_STALE" });

      const afterConfig = e2Data(await readMigrationPreflight({ project: wrongProfile.project }), "E2 refreshed config preflight");
      fs.writeFileSync(path.join(wrongProfile.root.cwd, "external-head.txt"), "external\n");
      gitCommitAll(wrongProfile.root.cwd, "external host drift");
      const staleHead = await openVersion({
        project: wrongProfile.project,
        version: E2_VERSION,
        migration: {
          protocol: "spec-migration/1",
          baselineFingerprint: afterConfig.baselineFingerprint,
        },
      });
      expect(staleHead).toMatchObject({ ok: false, code: "MIGRATION_STALE" });

      const foreign = new VersionManager(wrongProfile.root).versionCreate("v0.5");
      expect(foreign.version).toBe("v0.5");
      const blockedByForeignVersion = await openVersion({
        project: wrongProfile.project,
        version: E2_VERSION,
        migration: {
          protocol: "spec-migration/1",
          baselineFingerprint: afterConfig.baselineFingerprint,
        },
      });
      expect(blockedByForeignVersion).toMatchObject({ ok: false, code: "ACTIVE_VERSION_EXISTS" });
    });
  });

  it("readMigrationPreflight 零写 recovery；migration open 接受原计划自身 activeVersion 效果并建立唯一活动版本", { timeout: 90_000 }, async () => {
    await e2WithRecoveryHome(async () => {
      const successful = await e2LegacyMigrationFixture({ artifact: true });
      const recoveryDirectory = path.join(e2MutableOs.homedir(), ".ait", "recovery");
      const recoveryBefore = treeDigest(recoveryDirectory);
      const real = e2Data(await readMigrationPreflight({ project: successful.project }), "E2 successful migration preflight");
      expectSameDigest(recoveryBefore, treeDigest(recoveryDirectory));
      const opened = e2Data(await openVersion({
        project: successful.project,
        version: E2_VERSION,
        migration: {
          protocol: "spec-migration/1",
          baselineFingerprint: real.baselineFingerprint,
        },
      }), "E2 migration open");
      expect(opened.migration?.baselineFingerprint).toBe(real.baselineFingerprint);
      expect(opened.revision).toMatch(/^[0-9a-f]{64}$/);
      const migrationSnapshot = e2Data(await readMutationSnapshot({
        project: successful.project,
        version: { kind: "version", id: E2_VERSION },
      }), "E2 migration working snapshot");
      const migration = migrationSnapshot.semantic.migration;
      if (migration === undefined) throw new Error("E2 migration snapshot is missing migration source");
      const dispositions = new Map(migration.dispositions.artifacts.map((item) => [item.source_path, item]));
      const states = new Map(migration.artifactStates.map((state) => [state.sourcePath, state]));
      const expectedPendingArtifacts = migration.artifacts
        .map((artifact) => artifact.path)
        .filter((sourcePath) =>
          !dispositions.has(sourcePath) || states.get(sourcePath)?.status !== "verified");
      expect(expectedPendingArtifacts).toEqual(["src/demo.ts"]);
      expect(opened.migration?.pendingArtifacts).toEqual(expectedPendingArtifacts);
      expect(opened.pending.filter((issue) => issue.code === "MIGRATION_ARTIFACT_PENDING")
        .map((issue) => issue.file)).toEqual(expectedPendingArtifacts);
      const second = await openVersion({
        project: successful.project,
        version: E2_NEXT_VERSION,
      });
      expect(second).toMatchObject({ ok: false, code: "ACTIVE_VERSION_EXISTS" });
    });
  });

  it("standalone commit 锁定 graph touched 但不确认，也不创建层 checkpoint", { timeout: T }, async () => {
    await e2WithRecoveryHome(async () => {
      const fixture = await e2OpenNormalVersion();
      const add = e2GraphProposal(fixture.working, "add");
      const addBatch = add.history.batches.at(-1)?.id;
      if (addBatch === undefined) throw new Error("E2 add proposal has no batch");

      const beforeNone = treeDigest(path.join(fixture.base, "project-docs"));
      const none = e2Data(await prepareVersionProgress({
        project: fixture.project,
        version: E2_VERSION,
        before: fixture.working,
        working: add.after,
        layer: "prd",
        expectedPhase: "empty",
        nextPhase: "prd-creating",
        commit: "none",
      }), "E2 none progress");
      expect(none).toMatchObject({
        commit: "none",
        phase: "prd-creating",
        changes: [],
        invalidatedChanges: [],
        checkpoint: null,
      });
      expectSameDigest(beforeNone, treeDigest(path.join(fixture.base, "project-docs")));
      await e2ExecuteWriteSets({
        project: fixture.project,
        version: { kind: "version", id: E2_VERSION },
        sourceRevision: none.sourceRevision,
        writeSets: [add.writes, none.writes],
        label: "E2 commit none proposal",
      });
      const added = e2Data(await readMutationSnapshot({
        project: fixture.project,
        version: { kind: "version", id: E2_VERSION },
      }), "E2 read added graph batch");

      const committed = e2Data(await commitVersion({
        project: fixture.project,
        version: E2_VERSION,
      }), "E2 standalone commit entry");
      expect(committed.changes).toEqual([addBatch]);
      expect(committed.committed).toEqual([E2_PRD_REQUIREMENT, E2_FSD_IMPL]);
      // This fixture exercises the version/storage providers directly, not a
      // complete layer operation. It has real history but intentionally no
      // model-manager ledger; current lifecycle reads must refuse that state.
      const afterStandalone = e2ReadMeta(fixture.project);
      expect(afterStandalone.phase).toBe("prd-creating");
      expect(added.history?.batches.flatMap((batch) => batch.changes.decisions)).toEqual([]);
      expect(await readVersionSnapshot({ project: fixture.project, version: E2_VERSION }))
        .toMatchObject({ ok: false, code: "SOURCE_MISSING", details: { effect: "none" } });
      expect(await readVersionCheckpoint({
        project: fixture.project,
        version: E2_VERSION,
        layer: "prd",
      })).toMatchObject({ ok: false, code: "SOURCE_MISSING" });

      const remove = e2GraphProposal(added, "remove");
      const locked = await prepareVersionProgress({
        project: fixture.project,
        version: E2_VERSION,
        before: added,
        working: remove.after,
        layer: "prd",
        expectedPhase: "prd-creating",
        nextPhase: "prd-creating",
        commit: "none",
      });
      expect(locked).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
      if (!locked.ok) expect(locked.error).toContain(E2_PRD_REQUIREMENT);
    });
  });

  it("锁边界正例：已存在 locked PRD 上游可向本批真实新 FSD 责任建 derives 出生边", { timeout: T }, async () => {
    await e2WithRecoveryHome(async () => {
      const fixture = await e2LockedGraphFixture();
      const birth = "[FSD]-e2:birth";
      const proposal = e2NewFsdSiblingProposal({
        before: fixture.working,
        id: birth,
        edge: { src: E2_PRD_REQUIREMENT, dst: birth, rel: "derives" },
      });
      expect(proposal.after.semantic.chunks.some((chunk) => chunk.id === birth)).toBe(true);
      expect(proposal.after.semantic.edges).toContainEqual({
        src: E2_PRD_REQUIREMENT,
        dst: birth,
        rel: "derives",
      });

      const before = treeDigest(path.join(fixture.base, "project-docs"));
      const progress = e2Data(await prepareVersionProgress({
        project: fixture.project,
        version: E2_VERSION,
        before: fixture.working,
        working: proposal.after,
        layer: "prd",
        expectedPhase: "prd-creating",
        nextPhase: "prd-creating",
        commit: "none",
      }), "E2 legal locked structural birth");
      expect(progress).toMatchObject({
        commit: "none",
        phase: "prd-creating",
        changes: [],
        invalidatedChanges: [],
        checkpoint: null,
      });
      expectSameDigest(before, treeDigest(path.join(fixture.base, "project-docs")));
    });
  });

  it.each([
    {
      name: "locked source 新增 depends_on 到本批新同级节点",
      expectedLocked: E2_FSD_IMPL,
      proposal: (before: Specs.MutationSnapshot): Specs.Proposal => {
        const id = "[FSD]-e2:locked_dep_provider";
        return e2NewFsdSiblingProposal({
          before,
          id,
          edge: { src: E2_FSD_IMPL, dst: id, rel: "depends_on" },
        });
      },
    },
    {
      name: "本批新同级节点新增 depends_on 到 locked target",
      expectedLocked: E2_FSD_IMPL,
      proposal: (before: Specs.MutationSnapshot): Specs.Proposal => {
        const id = "[FSD]-e2:locked_dep_consumer";
        return e2NewFsdSiblingProposal({
          before,
          id,
          edge: { src: id, dst: E2_FSD_IMPL, rel: "depends_on" },
        });
      },
    },
    {
      name: "删除触及 locked 两端的既有 derives",
      expectedLocked: E2_PRD_REQUIREMENT,
      proposal: (before: Specs.MutationSnapshot): Specs.Proposal =>
        e2RelationProposal({ before, edge: E2_DERIVES, action: "remove" }),
    },
    {
      name: "locked PRD 上游重指已由未锁 PRD 承接的既有 FSD 下游",
      expectedLocked: E2_PRD_REQUIREMENT,
      proposal: (before: Specs.MutationSnapshot): Specs.Proposal => e2ReplaceRelationProposal({
        before,
        remove: { src: E2_LOCK_PRD_OTHER, dst: E2_LOCK_FSD_EXISTING, rel: "derives" },
        add: { src: E2_PRD_REQUIREMENT, dst: E2_LOCK_FSD_EXISTING, rel: "derives" },
      }),
    },
  ])("锁边界非法关系矩阵：$name", { timeout: T }, async ({ expectedLocked, proposal }) => {
    await e2WithRecoveryHome(async () => {
      const fixture = await e2LockedGraphFixture();
      const candidate = proposal(fixture.working);
      const before = treeDigest(path.join(fixture.base, "project-docs"));
      const result = await prepareVersionProgress({
        project: fixture.project,
        version: E2_VERSION,
        before: fixture.working,
        working: candidate.after,
        layer: "prd",
        expectedPhase: "prd-creating",
        nextPhase: "prd-creating",
        commit: "none",
      });
      expect(result).toMatchObject({
        ok: false,
        code: "PHASE_NOT_OPEN",
        details: {
          effect: "none",
          issues: [expect.objectContaining({ chunk: expectedLocked })],
        },
      });
      if (!result.ok) {
        expect(result.error).toContain("locked by standalone commit");
      }
      expectSameDigest(before, treeDigest(path.join(fixture.base, "project-docs")));
    });
  });

  it("normal 工作批次与下游影响必须进入 pending，不能因非 migration 被投影为空", { timeout: T }, async () => {
    await e2WithRecoveryHome(async () => {
      const fixture = await e3OpenFixture({ git: false });
      await e3ReviewApply({ project: fixture.project, layer: "prd",
        scope: { kind: "prd", file: e3PRD_FILE }, changes: e3PrdChanges() });
      const working = e2Data(await readMutationSnapshot({ project: fixture.project,
        version: { kind: "version", id: E2_VERSION } }), "real normal pending snapshot");
      const latest = working.history?.batches.at(-1);
      if (latest === undefined) throw new Error("Real layer apply did not create its history batch");
      const report = e2Data(validateSpec({ snapshot: working.semantic, validation: latest.validation }),
        "real normal specification pending");
      const expectedPending = report.issues.filter((issue) => issue.code === "SPEC_PENDING");
      expect(expectedPending.length).toBeGreaterThan(0);
      const state = e2Data(await readVersionSnapshot({
        project: fixture.project,
        version: E2_VERSION,
      }), "E2 normal pending projection");
      expect(state.pending).toHaveLength(expectedPending.length);
      expect(state.pending).toEqual(expect.arrayContaining(expectedPending));
    });
  });

  it("none/pending/reopen 均为只读提案；reopen 失效旧批次且不会自动重锁", { timeout: 60_000 }, async () => {
    await e2WithRecoveryHome(async () => {
      const fixture = await e2OpenNormalVersion();
      const add = e2GraphProposal(fixture.working, "add");
      const addBatch = add.history.batches.at(-1)?.id;
      if (addBatch === undefined) throw new Error("E2 add proposal has no batch");
      const applied = await e2ApplyGraphProposal({
        fixture,
        before: fixture.working,
        proposal: add,
        expectedPhase: "empty",
      });
      const beforePending = treeDigest(path.join(fixture.base, "project-docs"));
      const confirmed = e2Data(await prepareVersionProgress({
        project: fixture.project,
        version: E2_VERSION,
        before: applied.working,
        working: applied.working,
        layer: "prd",
        expectedPhase: "prd-creating",
        nextPhase: "prd-confirm",
        commit: "pending",
      }), "E2 direct pending confirmation");
      expect(confirmed.changes).toEqual([addBatch]);
      expect(confirmed.checkpoint).toBe(applied.working.revision);
      expectSameDigest(beforePending, treeDigest(path.join(fixture.base, "project-docs")));
      await e2ExecuteWriteSets({
        project: fixture.project,
        version: { kind: "version", id: E2_VERSION },
        sourceRevision: confirmed.sourceRevision,
        writeSets: [confirmed.writes],
        purpose: "layer.confirm",
        label: "E2 execute direct layer confirmation",
      });

      const beforeReopen = treeDigest(path.join(fixture.base, "project-docs"));
      const reopen = e2Data(await prepareVersionProgress({
        project: fixture.project,
        version: E2_VERSION,
        before: applied.working,
        working: applied.working,
        layer: "prd",
        expectedPhase: "prd-confirm",
        nextPhase: "prd-creating",
        commit: "reopen",
      }), "E2 reopen progress");
      expect(reopen.changes).toEqual([]);
      expect(reopen.invalidatedChanges).toEqual([addBatch]);
      expect(reopen.reopened).toEqual([E2_PRD_REQUIREMENT, E2_FSD_IMPL]);
      expect(reopen.checkpoint).toBeNull();
      expectSameDigest(beforeReopen, treeDigest(path.join(fixture.base, "project-docs")));
      await e2ExecuteWriteSets({
        project: fixture.project,
        version: { kind: "version", id: E2_VERSION },
        sourceRevision: reopen.sourceRevision,
        writeSets: [reopen.writes],
        purpose: "layer.revert",
        label: "E2 execute reopen projection",
      });
      expect(e2ReadMeta(fixture.project).lifecycle).toMatchObject({
        committedBatchIds: [],
        invalidatedBatchIds: [addBatch],
        checkpoints: {},
      });

      const oldCannotRelock = await prepareVersionProgress({
        project: fixture.project,
        version: E2_VERSION,
        before: applied.working,
        working: applied.working,
        layer: "prd",
        expectedPhase: "prd-creating",
        nextPhase: "prd-confirm",
        commit: "pending",
      });
      expect(oldCannotRelock).toMatchObject({ ok: false, code: "COMMIT_EMPTY" });

      const remove = e2GraphProposal(applied.working, "remove");
      const reapplied = await e2ApplyGraphProposal({
        fixture,
        before: applied.working,
        proposal: remove,
        expectedPhase: "prd-creating",
      });
      const removeBatch = remove.history.batches.at(-1)?.id;
      if (removeBatch === undefined) throw new Error("E2 remove proposal has no batch");
      expect(removeBatch).not.toBe(addBatch);
      const beforeReconfirm = treeDigest(path.join(fixture.base, "project-docs"));
      const pending = e2Data(await prepareVersionProgress({
        project: fixture.project,
        version: E2_VERSION,
        before: reapplied.working,
        working: reapplied.working,
        layer: "prd",
        expectedPhase: "prd-creating",
        nextPhase: "prd-confirm",
        commit: "pending",
      }), "E2 pending confirm progress");
      expect(pending.changes).toEqual([removeBatch]);
      expect(pending.committed).toEqual([E2_PRD_REQUIREMENT, E2_FSD_IMPL]);
      expect(pending.checkpoint).toBe(reapplied.working.revision);
      expectSameDigest(beforeReconfirm, treeDigest(path.join(fixture.base, "project-docs")));
      await e2ExecuteWriteSets({
        project: fixture.project,
        version: { kind: "version", id: E2_VERSION },
        sourceRevision: pending.sourceRevision,
        writeSets: [pending.writes],
        purpose: "layer.confirm",
        label: "E2 execute pending confirmation",
      });
      expect(e2ReadMeta(fixture.project).lifecycle).toMatchObject({
        committedBatchIds: [removeBatch],
        invalidatedBatchIds: [addBatch],
        checkpoints: { prd: reapplied.working.revision },
      });
    });
  });

  it("checkpoint 保留全部原字节并在目录迁移后只重绑定 ProjectContext", { timeout: T }, async () => {
    await e2WithRecoveryHome(async () => {
      const fixture = await e2ConfirmedPrdCheckpoint();
      expect(fixture.checkpoint.revision).toBe(fixture.working.revision);
      expect(fixture.checkpoint.semantic).toEqual(fixture.working.semantic);
      expect(e2LoadedStorage(fixture.checkpoint)).toEqual(e2LoadedStorage(fixture.working));
      const prdEntry = fixture.checkpoint.storage.entries.find((entry) =>
        entry.key.role === "document" && entry.key.file === "prd/[PRD]-e2.md");
      expect(prdEntry?.state).toBe("loaded");
      if (prdEntry?.state === "loaded") {
        expect(Buffer.from(prdEntry.bytes).toString("utf8")).toBe(E2_PRD_BYTES);
      }

      const holder = mkTmp();
      const movedBase = path.join(holder, "moved-project");
      fs.cpSync(fixture.base, movedBase, { recursive: true, dereference: false });
      const movedProject: Protocol.ProjectContext = {
        cwd: movedBase,
        docsRoot: path.join(movedBase, "project-docs", "docs"),
        metaRoot: path.join(movedBase, "project-docs", ".meta"),
      };
      const moved = e2Data(await readVersionCheckpoint({
        project: movedProject,
        version: E2_VERSION,
        layer: "prd",
        checkpoint: fixture.working.revision,
      }), "E2 read moved checkpoint");
      expect(moved.revision).toBe(fixture.working.revision);
      expect(moved.semantic.project).toEqual(movedProject);
      expect(moved.storage.project).toEqual(movedProject);
      expect(e2LoadedStorage(moved)).toEqual(e2LoadedStorage(fixture.working));
    });
  });

  it.each(["utf8", "duplicate-key", "base64-hash", "identity"] as const)(
    "坏 checkpoint（%s）显式拒绝且原坏字节不被暗修复",
    { timeout: T },
    async (kind) => {
      await e2WithRecoveryHome(async () => {
        const fixture = await e2ConfirmedPrdCheckpoint();
        const file = e2CheckpointFile(fixture.project, E2_VERSION, "prd", fixture.working.revision);
        const original = fs.readFileSync(file);
        let broken: Buffer;
        if (kind === "utf8") {
          broken = Buffer.from([0xff, 0xfe, 0xfd, 0x0a]);
        } else if (kind === "duplicate-key") {
          broken = Buffer.from(
            original.toString("utf8").replace(
              '"schema":',
              '"schema":"ait-spec-checkpoint/1","schema":',
            ),
            "utf8",
          );
        } else {
          const parsed = JSON.parse(original.toString("utf8")) as {
            version: string;
            snapshot: { storage: { entries: { state: string; bytesBase64?: string }[] } };
          };
          if (kind === "base64-hash") {
            const loaded = parsed.snapshot.storage.entries.find((entry) => entry.state === "loaded");
            if (loaded === undefined) throw new Error("E2 checkpoint has no loaded entry");
            loaded.bytesBase64 = Buffer.from("tampered checkpoint bytes", "utf8").toString("base64");
          } else {
            parsed.version = E2_NEXT_VERSION;
          }
          broken = Buffer.from(`${JSON.stringify(parsed)}\n`, "utf8");
        }
        fs.writeFileSync(file, broken);
        const result = await readVersionCheckpoint({
          project: fixture.project,
          version: E2_VERSION,
          layer: "prd",
          checkpoint: fixture.working.revision,
        });
        expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
        expect(fs.readFileSync(file)).toEqual(broken);
      });
    },
  );

  it("checkpoint 路径身份、链接与同名不同内容 collision 均拒绝", { timeout: T }, async () => {
    await e2WithRecoveryHome(async () => {
      const fixture = await e2ConfirmedPrdCheckpoint();
      const original = e2CheckpointFile(fixture.project, E2_VERSION, "prd", fixture.working.revision);
      const fakeRevision = "f".repeat(64);
      const wrongPath = e2CheckpointFile(fixture.project, E2_VERSION, "prd", fakeRevision);
      fs.mkdirSync(path.dirname(wrongPath), { recursive: true });
      fs.copyFileSync(original, wrongPath);
      const pathMismatch = await readVersionCheckpoint({
        project: fixture.project,
        version: E2_VERSION,
        layer: "prd",
        checkpoint: fakeRevision,
      });
      expect(pathMismatch).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      expect(fs.readFileSync(wrongPath)).toEqual(fs.readFileSync(original));

      const linkTarget = mkTmp();
      fs.rmSync(original);
      fs.symlinkSync(linkTarget, original, process.platform === "win32" ? "junction" : "dir");
      const linked = await readVersionCheckpoint({
        project: fixture.project,
        version: E2_VERSION,
        layer: "prd",
        checkpoint: fixture.working.revision,
      });
      expect(linked).toMatchObject({ ok: false, code: "INVALID_PATH" });
      expect(fs.lstatSync(original).isSymbolicLink()).toBe(true);

      const collisionFixture = await e2OpenNormalVersion();
      const add = e2GraphProposal(collisionFixture.working, "add");
      const applied = await e2ApplyGraphProposal({
        fixture: collisionFixture,
        before: collisionFixture.working,
        proposal: add,
        expectedPhase: "empty",
      });
      const collisionFile = e2CheckpointFile(
        collisionFixture.project,
        E2_VERSION,
        "prd",
        applied.working.revision,
      );
      fs.mkdirSync(path.dirname(collisionFile), { recursive: true });
      const foreign = Buffer.from("foreign checkpoint bytes\n", "utf8");
      fs.writeFileSync(collisionFile, foreign);
      const collision = await prepareVersionProgress({
        project: collisionFixture.project,
        version: E2_VERSION,
        before: applied.working,
        working: applied.working,
        layer: "prd",
        expectedPhase: "prd-creating",
        nextPhase: "prd-confirm",
        commit: "pending",
      });
      expect(collision).toMatchObject({ ok: false, code: "MUTATION_CONFLICT" });
      expect(fs.readFileSync(collisionFile)).toEqual(foreign);
      expect(e2ReadMeta(collisionFixture.project).phase).toBe("prd-creating");
    });
  });

  it("open 的 working/meta/start-checkpoint 同事务失败会完整补偿，撤除故障后可重试", { timeout: T }, async () => {
    await e2WithRecoveryHome(async () => {
      const fixture = await e2InitializeEmptyBaseline();
      const checkpointSegment = path.join(
        "project-docs",
        ".meta",
        "spec-checkpoints",
        E2_VERSION,
        "start",
      );
      const result = await e2FailBusinessRename({
        matches: (destination) => destination.includes(checkpointSegment),
        work: () => openVersion({ project: fixture.project, version: E2_VERSION }),
      });
      expect(result).toMatchObject({
        ok: false,
        code: "WRITE_FAILED",
        details: { effect: "rolled-back", retryable: true },
      });
      expect(fs.existsSync(path.join(fixture.project.metaRoot, "versions", `${E2_VERSION}.yaml`))).toBe(false);
      expect(fs.existsSync(path.join(fixture.project.metaRoot, "spec-checkpoints", E2_VERSION))).toBe(false);
      expect(fs.existsSync(path.join(fixture.base, "project-docs", "versions", E2_VERSION))).toBe(false);

      const retry = e2Data(await openVersion({
        project: fixture.project,
        version: E2_VERSION,
      }), "E2 retry compensated open");
      expect(retry.phase).toBe("empty");
      expect(e2Data(await readVersionCheckpoint({
        project: fixture.project,
        version: E2_VERSION,
        layer: "start",
      }), "E2 retry start checkpoint").revision).toBe(retry.revision);
    });
  });

  it("真实 Transactions partial recovery 阻断 openVersion，不能当作空状态继续", { timeout: T }, async () => {
    await e2WithRecoveryHome(async () => {
      const fixture = await e2InitializeEmptyBaseline();
      const firstPath = "project-docs/.meta/e2-pending-first.bin";
      const secondPath = "project-docs/.meta/e2-pending-second.bin";
      const firstAbsolute = path.join(fixture.base, ...firstPath.split("/"));
      const secondAbsolute = path.join(fixture.base, ...secondPath.split("/"));
      const mutationId = `versioning-e2-pending-${String(++e2MutationSequence).padStart(6, "0")}`;
      const requestFingerprint = e2Sha256(`${mutationId}\n${fixture.baseline.revision}`);
      const plan = e2Data(await prepareMutation({
        project: fixture.project,
        mutationId,
        requestFingerprint,
        intent: {
          version: { kind: "baseline" },
          purpose: "spec.apply",
          sourceRevision: fixture.baseline.revision,
        },
        fileSets: [
          {
            scope: { root: fixture.project.cwd },
            changes: [{
              path: firstPath,
              before: { state: "absent" },
              action: "write",
              bytes: new Uint8Array(Buffer.from("first-after", "utf8")),
            }],
          },
          {
            scope: { root: fixture.project.cwd },
            changes: [{
              path: secondPath,
              before: { state: "absent" },
              action: "write",
              bytes: new Uint8Array(Buffer.from("second-after", "utf8")),
            }],
          },
        ],
      }), "E2 prepare pending recovery");
      try {
        const partialResult = await e2FailBusinessRename({
          matches: (destination) => destination === path.resolve(secondAbsolute),
          beforeFailure: () => fs.writeFileSync(firstAbsolute, "third-party bytes", "utf8"),
          work: () => e2RunPlan({
            project: fixture.project,
            version: { kind: "baseline" },
            sourceRevision: fixture.baseline.revision,
            purpose: "spec.apply",
            plan,
          }),
        });
        const partial = e2Data(partialResult, "E2 execute pending recovery fixture");
        expect(partial.status).toBe("partial");
        expect(fs.readFileSync(firstAbsolute, "utf8")).toBe("third-party bytes");
        expect(fs.existsSync(secondAbsolute)).toBe(false);

        const blocked = await openVersion({
          project: fixture.project,
          version: E2_VERSION,
        });
        expect(blocked).toMatchObject({ ok: false, code: "RECOVERY_PENDING" });
        expect(fs.existsSync(path.join(fixture.project.metaRoot, "versions", `${E2_VERSION}.yaml`))).toBe(false);
      } finally {
        const expectedRecoveryParent = path.resolve(path.join(e2MutableOs.homedir(), ".ait", "recovery"));
        const recoveryRoot = path.resolve(plan.storage.root);
        const relative = path.relative(expectedRecoveryParent, recoveryRoot);
        if (relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
          fs.rmSync(recoveryRoot, { recursive: true, force: true });
        }
      }
    });
  });
});

// E3: public lifecycle fixtures. E4 final-confirm/module acceptance remains separate.
const e3VERSION = "v1.0";
const e3REQUEST = "E3 真实生成、恢复与文件范围测试。";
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

async function e3Stage<T>(label: string, work: () => Promise<T>): Promise<T> {
  const directory = path.resolve("tmp/e3-20261107/versioning-stage-evidence");
  fs.mkdirSync(directory, { recursive: true });
  const log = path.join(directory, `${process.pid}.jsonl`);
  const started = process.hrtime.bigint();
  const record = (state: string, extra: Record<string, unknown> = {}) => fs.appendFileSync(log,
    `${JSON.stringify({ label, state, pid: process.pid, at: new Date().toISOString(),
      elapsedMs: Number(process.hrtime.bigint() - started) / 1_000_000,
      fixtureRoots: [...tmpDirs], ...extra })}\n`);
  e3StagesRunning += 1;
  record("started");
  try {
    const result = await work();
    if (e3TimedOutOperation) throw new Error(`Timed-out E3 fixture stopped after settling stage: ${label}`);
    const value = result !== null && typeof result === "object" ? result as Record<string, unknown> : null;
    const details = value?.details !== null && typeof value?.details === "object" ? value.details as Record<string, unknown> : null;
    const data = value?.data !== null && typeof value?.data === "object" ? value.data as Record<string, unknown> : null;
    record("completed", { ok: value?.ok, code: value?.code, effect: details?.effect,
      recoveryId: details?.recoveryId ?? data?.recoveryId, resultFingerprint: data?.fingerprint });
    return result;
  }
  catch (error) { record("failed", { error: error instanceof Error ? error.stack : String(error) }); throw error; }
  finally { e3StagesRunning -= 1; }
}

function e3Data<T>(result: Protocol.Result<T>, label: string): T {
  if (e3TimedOutOperation) throw new Error(`A prior E3 timeout settled; refusing later fixture effects at ${label}`);
  if (!result.ok) {
    const diagnostics = path.resolve("tmp/e3-20261107/versioning-test-failures");
    fs.mkdirSync(diagnostics, { recursive: true });
    fs.writeFileSync(path.join(diagnostics, `${Date.now()}-${label.replace(/[^A-Za-z0-9_-]/g, "_")}.json`), JSON.stringify({ label, result }, null, 2), "utf8");
    throw new Error(`${label}: ${result.code}: ${result.error}: ${JSON.stringify(result.details?.issues ?? [])}`);
  }
  return result.data;
}

function e3Sha256(value: string | Uint8Array): string {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

function e3MutationId(prefix: string): string {
  e3Sequence += 1;
  return `${prefix}-${String(e3Sequence).padStart(6, "0")}`;
}

function e3EmptyGraph(): Specs.GraphDelta {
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

function e3Node(
  id: string,
  file: string,
  layer: Protocol.Layer,
  containingChunk: string | null,
  role: Specs.NodeFact["role"],
): Specs.NodeFact {
  return { id, file, layer, containingChunk, role };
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
      ? "1. WHEN 生成生命周期执行 THEN 系统 SHALL 验证成功、漂移拒绝与可恢复重放。"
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
    test ? "验证成功、漂移拒绝和可恢复重放。" : "实现唯一目标文件并保持 ESM 输出。",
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
    mutationId: e3MutationId(`${input.layer}-apply`),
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
            : { settled: "rejected", error: { code: kind === "failure_recovery" ? "RECOVERY_PENDING" : kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR" } }),
          continuation: kind === "success" || kind === "compatibility"
            ? "调用方 await 结果并继续读取当前版本状态。"
            : "调用方按稳定错误码停止、恢复或重新读取当前阶段。",
          basis: [anchor],
        })),
      };
    }),
  };
}

/** Real Git fixtures use an isolated home/config; fresh children receive the same home. */
async function e3WithEnvironment<T>(work: () => Promise<T>): Promise<T> {
  if (e3TimedOutOperation) throw new Error("A prior E3 timeout is still being preserved; no later fixture may change its environment");
  return e2WithRecoveryHome(async () => {
    const updates: NodeJS.ProcessEnv = {
      HOME: e2MutableOs.homedir(), USERPROFILE: e2MutableOs.homedir(),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(e2MutableOs.homedir(), "gitconfig"),
      GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
      GIT_AUTHOR_NAME: "ait-e3", GIT_AUTHOR_EMAIL: "e3@localhost",
      GIT_COMMITTER_NAME: "ait-e3", GIT_COMMITTER_EMAIL: "e3@localhost",
    };
    const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE"];
    const previous = new Map([...Object.keys(updates), ...cleared].map((key) => [key, process.env[key]]));
    Object.assign(process.env, updates);
    cleared.forEach((key) => { delete process.env[key]; });
    e3StagesRunning += 1;
    try {
      const result = await work();
      if (e3TimedOutOperation) throw new Error("Timed-out E3 work settled; its remaining stages were not accepted");
      return result;
    }
    catch (error) {
      // Failed real recovery scenarios retain their owned project/home for byte-level diagnosis.
      const retained = [...tmpDirs];
      tmpDirs = [];
      const failure = { e3Failure: error instanceof Error ? error.message : String(error), retainedFixtureRoots: retained };
      const diagnostics = path.resolve("tmp/e3-20261107/versioning-test-failures");
      fs.mkdirSync(diagnostics, { recursive: true });
      fs.writeFileSync(path.join(diagnostics, `${Date.now()}-fixture-roots.json`), JSON.stringify(failure, null, 2), "utf8");
      console.error(JSON.stringify(failure));
      throw error;
    }
    finally {
      e3StagesRunning -= 1;
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
}

interface E3Fixture {
  base: string;
  project: Protocol.ProjectContext;
  baseline: Specs.MutationSnapshot;
  startBytes: Buffer;
}

async function e3OpenFixture(options: { git?: boolean } = {}): Promise<E3Fixture> {
  const fixture = await e2InitializeEmptyBaseline();
  const startBytes = Buffer.from("export const value = 'version-start';\r\n// 原字节  \r\n", "utf8");
  fs.mkdirSync(path.join(fixture.base, "src"), { recursive: true });
  fs.writeFileSync(path.join(fixture.base, e3IMPL_ARTIFACT), startBytes);
  if (options.git !== false) {
    fs.writeFileSync(path.join(fixture.base, ".gitignore"), "project-docs/\nignored/\n");
    initRepo(fixture.base);
    gitCommitAll(fixture.base, "E3 start host bytes");
    const docs = path.join(fixture.base, "project-docs");
    initRepo(docs);
    gitCommitAll(docs, "E3 strict empty baseline");
  }
  const roots = e3Data(await resolveRepositoryStorageRoots({ project: fixture.project }), "E3 roots");
  expect(fs.existsSync(roots.checkpointRoot)).toBe(false);
  const state = e3Data(await openVersion({ project: fixture.project, version: e3VERSION }), "E3 open");
  expect(state.phase).toBe("empty");
  const checkpoint = e3Data(await readVersionArtifacts({
    project: fixture.project, version: e3VERSION, checkpoint: "version-start",
  }), "E3 version-start artifacts");
  expect(checkpoint.checkpointId).toBe(state.revision);
  expect(checkpoint.aliases).toEqual(["version-start"]);
  expect(path.relative(fixture.base, roots.checkpointRoot).startsWith("..")).toBe(true);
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
    const rejected = await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST, mutationId: e3MutationId("coverage-rejected"), contextToken: discussion.contextToken, changes: invalid });
    expect(rejected).toMatchObject({ ok: false, code: "SPEC_INVALID" });
    if (!rejected.ok) expect(rejected.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ field: "changes.graph.testCoverage.set" })]));
    expectSameDigest(before, treeDigest(path.join(fixture.base, "project-docs"), [".git"]));
    e3Data(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST, mutationId: e3MutationId("coverage-accepted"), contextToken: discussion.contextToken, changes: e3TestTddBirth() }), "E3 legal coverage birth after rejection");
  } else {
    await e3ReviewApply({ project, layer: "tdd", scope: testScope, changes: e3TestTddBirth() });
  }
  await e3ReviewApply({
    project, layer: "tdd", scope: { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, changes: e3ImplementationTddBirth(),
  });
  await e3KeepTestDesignAfterCoverageBirth(project);
  if (confirm) expect(e3Data(await confirmLayer({ project, layer: "tdd" }), "E3 confirm TDD").phase).toBe("tdd-confirm");
  return prdRequest;
}

/** A prior add cannot discharge influence from the later shared coverage birth. */
async function e3KeepTestDesignAfterCoverageBirth(project: Protocol.ProjectContext): Promise<void> {
  const current = e3Data(await readMutationSnapshot({ project,
    version: { kind: "version", id: e3VERSION } }), "E3 shared coverage after implementation birth");
  const document = current.semantic.documents.find((entry) => entry.file === e3TEST_FILE);
  if (document === undefined) throw new Error("E3 shared coverage lost its actual test TDD source");
  await e3ReviewApply({ project, layer: "tdd",
    scope: { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST }, changes: {
      decisions: document.chunks.map((range): Specs.Decision => ({
        id: range.id,
        action: "keep",
        before: { file: document.file, documentSha256: document.sha256, range: structuredClone(range) },
        reason: "重新审阅实现出生后的共享测试覆盖，明确保留完整测试文件及其单元判据。",
      })),
      graph: e3EmptyGraph(),
    },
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
    expect(path.relative(project.cwd, result.delivery.path).startsWith("..")).toBe(true);
  }
  return result.delivery;
}

async function e3WriteAndComplete(project: Protocol.ProjectContext, delivery: Awaited<ReturnType<typeof e3Prepare>>, text: string) {
  if (e3TimedOutOperation) throw new Error("A prior E3 timeout prevents another artifact write");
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

describe("unit_version_recovery | E3 artifact and discard", () => {
  // One full PRD/FSD/D19/TDD lifecycle plus two real Git inventories and durable restore plans.
  it("artifacts restores version-start bytes before first delivery, removes a new file and preserves confirmed specifications", { timeout: 180_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture();
      await e3ConfirmDesign(fixture);
      const { project } = fixture;
      const beforeDelivery = "export const value = 'first-delivery-before';\n";
      fs.writeFileSync(path.join(fixture.base, e3IMPL_ARTIFACT), beforeDelivery);
      const implementation = await e3Prepare(project);
      expect(implementation.record.beforeArtifactSha256).toBe(e3Sha256(beforeDelivery));
      await e3WriteAndComplete(project, implementation, "export const value = 'generated';\n");
      const test = await e3Prepare(project, e3TEST_FILE, "file");
      await e3WriteAndComplete(project, test, "export const test = 'generated';\n");
      const before = e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "E3 confirmed snapshot");
      const specs = new Map(e2LoadedStorage(before));
      const businessBeforePreview = treeDigest(path.join(fixture.base, "project-docs"), [".git"]);
      const preview = e3Data(await planRevert({ project, target: { kind: "artifacts", version: e3VERSION, tdds: [e3IMPL_FILE, e3TEST_FILE], checkpoint: "version-start" } }), "E3 artifact preview");
      expect(preview).toMatchObject({ preserveSpecs: true, binding: null, repositories: [], invalidatedVersions: [] });
      expect(preview.files).toEqual(expect.arrayContaining([e3IMPL_ARTIFACT, e3TEST_ARTIFACT]));
      expectSameDigest(businessBeforePreview, treeDigest(path.join(fixture.base, "project-docs"), [".git"]));
      const reverted = e3Data(await executeRevert({ project, planId: preview.id, expectedFingerprint: preview.fingerprint, mutationId: e3MutationId("artifact-revert"), confirm: true }), "E3 execute artifacts");
      expect(reverted).toMatchObject({ kind: "artifacts", restoredVersion: e3VERSION, phase: "tdd-confirm", remoteChanged: false });
      expect(fs.readFileSync(path.join(fixture.base, e3IMPL_ARTIFACT))).toEqual(fixture.startBytes);
      expect(fs.existsSync(path.join(fixture.base, e3TEST_ARTIFACT))).toBe(false);
      const after = e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "E3 preserved specifications");
      expect(after.semantic).toEqual(before.semantic);
      expect(e2LoadedStorage(after)).toEqual(specs);
      expect(e3Data(await readVersionSnapshot({ project }), "E3 preserved phase").phase).toBe("tdd-confirm");
      const records = e3Data(await readGenerationRecords({ project, version: { kind: "version", id: e3VERSION } }), "E3 invalidated records");
      expect(records.deliveries).toHaveLength(2);
      expect(records.deliveries.every((record) => !record.active)).toBe(true);
      expect(records.receipts.every((record) => !record.active)).toBe(true);
      expect(await resolveGenerationToken({ project, generationToken: implementation.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      expect(await resolveGenerationToken({ project, generationToken: test.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      expect((await e3Prepare(project)).record.active).toBe(true);
    });
  });

  it("discard uses the complete start inventory, removes only governed working state and makes old tokens unusable", { timeout: 180_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture();
      const originalBaseline = new Map(e2LoadedStorage(fixture.baseline));
      const originalStart = e3Data(await readVersionArtifacts({ project: fixture.project, version: e3VERSION, checkpoint: "version-start" }), "E3 original creation");
      const oldPrdRequest = await e3ConfirmDesign(fixture);
      const implementation = await e3Prepare(fixture.project);
      await e3WriteAndComplete(fixture.project, implementation, "export const value = 'discard';\n");
      const test = await e3Prepare(fixture.project, e3TEST_FILE);
      await e3WriteAndComplete(fixture.project, test, "export const discardedTest = true;\n");
      const untouched = path.join(fixture.base, "user-outside.bin");
      fs.writeFileSync(untouched, Buffer.from([7, 0, 255]));
      const preview = e3Data(await planRevert({ project: fixture.project, target: { kind: "discard", version: e3VERSION } }), "E3 discard preview");
      expect(preview).toMatchObject({ preserveSpecs: false, repositories: [], binding: null, invalidatedVersions: [e3VERSION] });
      const mutationId = e3MutationId("discard-version");
      const input = { project: fixture.project, planId: preview.id, expectedFingerprint: preview.fingerprint, mutationId, confirm: true as const };
      const result = e3Data(await executeRevert(input), "E3 discard execute");
      expect(result).toMatchObject({ kind: "discard", restoredVersion: null, phase: null, remoteChanged: false });
      expect(await readVersionSnapshot({ project: fixture.project })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
      expect(fs.existsSync(path.join(fixture.project.metaRoot, "versions", `${e3VERSION}.yaml`))).toBe(false);
      // File-level restore removes every managed byte; empty containers have no Git/SpecGraph identity.
      expect(treeDigest(path.join(fixture.base, "project-docs", "versions", e3VERSION)).size).toBe(0);
      expect(treeDigest(path.join(fixture.project.metaRoot, "spec-checkpoints", e3VERSION)).size).toBe(0);
      expect(fs.existsSync(path.join(fixture.project.metaRoot, "spec-lifecycle", `${e3VERSION}.json`))).toBe(false);
      expect(fs.readFileSync(path.join(fixture.base, e3IMPL_ARTIFACT))).toEqual(fixture.startBytes);
      expect(fs.existsSync(path.join(fixture.base, e3TEST_ARTIFACT))).toBe(false);
      expect(fs.readFileSync(untouched)).toEqual(Buffer.from([7, 0, 255]));
      expect(e2LoadedStorage(e3Data(await readMutationSnapshot({ project: fixture.project, version: { kind: "baseline" } }), "E3 discard baseline"))).toEqual(originalBaseline);
      expect(await resolveGenerationToken({ project: fixture.project, generationToken: implementation.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      expect(await executeRevert(input)).toEqual({ ok: true, data: result });
      const closed = e3Data(await readVersionArtifacts({ project: fixture.project, version: e3VERSION, checkpoint: "version-start" }), "E3 completed discard closure");
      expect(closed.creationMutationId).toBe(originalStart.creationMutationId);
      expect(closed.discardEvidenceId).not.toBeNull();
      const recreated = e3Data(await openVersion({ project: fixture.project, version: e3VERSION }), "E3 recreate discarded identity");
      expect(recreated.phase).toBe("empty");
      const newStart = e3Data(await readVersionArtifacts({ project: fixture.project, version: e3VERSION, checkpoint: "version-start" }), "E3 successor creation");
      expect(newStart.creationMutationId).not.toBe(originalStart.creationMutationId);
      expect(newStart.id).not.toBe(originalStart.id);
      expect(newStart.inventoryRef).not.toBe(originalStart.inventoryRef);
      expect(newStart.previousDiscardEvidenceId).toBe(closed.discardEvidenceId);
      expect(newStart.discardEvidenceId).toBeNull();
      const oldLayerReplay = await applyLayerDecision(oldPrdRequest);
      fs.writeFileSync(path.resolve("tmp/e3-20261107/final-versioning-old-layer-replay.json"), JSON.stringify({ input: oldPrdRequest, result: oldLayerReplay }, null, 2));
      expect(oldLayerReplay).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE" });
      const successorDiscussion = e3Data(await reviewLayer({ project: fixture.project, layer: "prd", request: e3REQUEST,
        scope: { kind: "prd", file: e3PRD_FILE } }), "E3 successor discussion");
      const beforeReusedId = treeDigest(path.join(fixture.base, "project-docs"), [".git"]);
      expect(await applyLayerDecision({ ...oldPrdRequest, contextToken: successorDiscussion.contextToken })).toMatchObject({ ok: false, code: "MUTATION_CONFLICT" });
      expectSameDigest(beforeReusedId, treeDigest(path.join(fixture.base, "project-docs"), [".git"]));
      expect(await resolveGenerationToken({ project: fixture.project, generationToken: implementation.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      const recreatedBeforeReplay = treeDigest(path.join(fixture.base, "project-docs"), [".git"]);
      const oldReplay = await executeRevert(input);
      expect(oldReplay).toMatchObject({ ok: false, code: "RECOVERY_PENDING", details: { effect: "partial" } });
      expectSameDigest(recreatedBeforeReplay, treeDigest(path.join(fixture.base, "project-docs"), [".git"]));
      expect(e3Data(await readVersionSnapshot({ project: fixture.project }), "E3 recreated current version").phase).toBe("empty");
      await e3Stage("same-number successor full PRD FSD TDD", () => e3ConfirmDesign(fixture));
      const successorDelivery = await e3Prepare(fixture.project);
      expect(successorDelivery.token).not.toBe(implementation.token);
      await e3WriteAndComplete(fixture.project, successorDelivery, "export const value = 'successor';\n");
      expect(e3Data(await readVersionSnapshot({ project: fixture.project }), "E3 successor generated state").phase).toBe("tdd-confirm");
    });
  });

  it("a preview freezes exact before bytes and stale execution preserves third-party edits", { timeout: 180_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture();
      await e3ConfirmDesign(fixture);
      const delivery = await e3Prepare(fixture.project);
      await e3WriteAndComplete(fixture.project, delivery, "export const value = 'planned';\n");
      const target = { kind: "artifacts" as const, version: e3VERSION, tdds: [e3IMPL_FILE], checkpoint: "version-start" as const };
      const first = e3Data(await planRevert({ project: fixture.project, target }), "E3 freeze preview");
      const roots = e3Data(await resolveRepositoryStorageRoots({ project: fixture.project }), "E3 preview storage root");
      const previewPath = path.join(roots.checkpointRoot, "prepared-reverts", first.id, "preview.json");
      const stat = fs.statSync(previewPath);
      const repeated = e3Data(await planRevert({ project: fixture.project, target }), "E3 preview replay");
      expect(repeated).toEqual(first);
      expect(fs.statSync(previewPath).mtimeMs).toBe(stat.mtimeMs);
      const beforeWrongPreview = treeDigest(fixture.base, [".git"]);
      expect(await executeRevert({ project: fixture.project, planId: first.id, expectedFingerprint: "0".repeat(64), mutationId: e3MutationId("wrong-preview-fingerprint"), confirm: true })).toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      const anotherProject = e2ProjectFixture();
      expect(await executeRevert({ project: anotherProject.project, planId: first.id, expectedFingerprint: first.fingerprint, mutationId: e3MutationId("wrong-preview-project"), confirm: true })).toMatchObject({ ok: false });
      expectSameDigest(beforeWrongPreview, treeDigest(fixture.base, [".git"]));
      fs.writeFileSync(path.join(fixture.base, e3IMPL_ARTIFACT), "third-party after preview\n");
      const before = treeDigest(fixture.base, [".git"]);
      const stale = await executeRevert({ project: fixture.project, planId: first.id, expectedFingerprint: first.fingerprint, mutationId: e3MutationId("stale-preview"), confirm: true });
      expect(stale).toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      expectSameDigest(before, treeDigest(fixture.base, [".git"]));
      expect(fs.readFileSync(path.join(fixture.base, e3IMPL_ARTIFACT), "utf8")).toBe("third-party after preview\n");
    });
  });
});

describe("unit_generation_coordinator | E3 real lifecycle", () => {
  // Real lifecycle plus memory/file transactions and an independent project-token rejection.
  it("requires TDD confirmation; memory/file delivery binds exact bytes and rejects stale, wrong-project and multi-target results", { timeout: 180_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture();
      await e3ConfirmDesign(fixture, false);
      const beforeRejectedPrepare = treeDigest(path.join(fixture.base, "project-docs"), [".git"]);
      expect(await prepareGeneration({ project: fixture.project, tdd: e3IMPL_FILE })).toMatchObject({ ok: false, code: "TDD_NOT_CONFIRMED" });
      expectSameDigest(beforeRejectedPrepare, treeDigest(path.join(fixture.base, "project-docs"), [".git"]));
      e3Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "E3 confirm before delivery");
      const memory = await e3Prepare(fixture.project);
      const file = await e3Prepare(fixture.project, e3IMPL_FILE, "file");
      expect(file.sha256).toBe(memory.sha256);
      expect(file.bytes).toBe(memory.bytes);
      expect(file.token).not.toBe(memory.token);
      expect(await resolveGenerationToken({ project: fixture.project, generationToken: memory.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      const replay = await e3Prepare(fixture.project, e3IMPL_FILE, "file");
      expect(replay).toEqual(file);
      const other = e2ProjectFixture();
      const before = treeDigest(path.join(fixture.base, "project-docs"), [".git"]);
      expect(await completeGeneration({ project: other.project, generationToken: file.token, changedFiles: [e3IMPL_ARTIFACT] })).toMatchObject({ ok: false, code: "GENERATION_INVALID" });
      expect(await completeGeneration({ project: fixture.project, generationToken: file.token, changedFiles: [e3IMPL_ARTIFACT, e3TEST_ARTIFACT] })).toMatchObject({ ok: false, code: "GENERATION_INVALID" });
      expect(await completeGeneration({ project: fixture.project, generationToken: file.token, changedFiles: [e3IMPL_ARTIFACT], artifactAction: "delete" })).toMatchObject({ ok: false, code: "GENERATION_INVALID" });
      expectSameDigest(before, treeDigest(path.join(fixture.base, "project-docs"), [".git"]));
      const receipt = await e3WriteAndComplete(fixture.project, file, "export const value = 'written';\n");
      const firstResult = e3Data(await completeGeneration({ project: fixture.project, generationToken: file.token, changedFiles: [e3IMPL_ARTIFACT] }), "E3 complete replay");
      expect(firstResult).toEqual({ mode: "result", receipt });
      expect(e3FreshProcess({ action: "complete", input: { project: fixture.project, generationToken: file.token, changedFiles: [e3IMPL_ARTIFACT] } }).result).toEqual({ ok: true, data: firstResult });
      expect(e3Data(await readVersionSnapshot({ project: fixture.project }), "E3 state after receipt")).toMatchObject({ phase: "tdd-confirm", confirmationToken: null, mergedAt: null });
    });
  });

  it("an unrelated valid receipt advances artifact observation without making another prepared target stale", { timeout: 180_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture();
      await e3ConfirmDesign(fixture);
      const implementation = await e3Prepare(fixture.project);
      const test = await e3Prepare(fixture.project, e3TEST_FILE);
      fs.mkdirSync(path.dirname(path.join(fixture.base, e3TEST_ARTIFACT)), { recursive: true });
      fs.writeFileSync(path.join(fixture.base, e3TEST_ARTIFACT), "unregistered second-target bytes\n");
      const beforeRejected = treeDigest(path.join(fixture.base, "project-docs"), [".git"]);
      const hiddenRange = await completeGeneration({ project: fixture.project, generationToken: implementation.token, changedFiles: [e3IMPL_ARTIFACT] });
      expect(hiddenRange).toMatchObject({ ok: false });
      if (!hiddenRange.ok) expect(["GENERATION_INVALID", "STALE_INPUT"]).toContain(hiddenRange.code);
      expectSameDigest(beforeRejected, treeDigest(path.join(fixture.base, "project-docs"), [".git"]));
      fs.rmSync(path.join(fixture.base, e3TEST_ARTIFACT));
      await e3WriteAndComplete(fixture.project, test, "export const quality = true;\n");
      const receipt = await e3WriteAndComplete(fixture.project, implementation, "export const value = 'independent';\n");
      const records = e3Data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: e3VERSION } }), "E3 independent receipts");
      expect(records.receipts.filter((entry) => entry.active)).toHaveLength(2);
      expect(records.receipts).toContainEqual(receipt);
      expect(records.check.passed).toBe(true);
      expect(e3Data(await readVersionSnapshot({ project: fixture.project }), "E3 no final confirmation").phase).toBe("tdd-confirm");
    });
  });
});

describe("unit_version_manager | E3 start capture", () => {
  it("non-Git creation and generation stay available while unknown start bytes cannot be invented for artifact rollback", { timeout: 120_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture({ git: false });
      await e3ConfirmDesign(fixture);
      const delivery = await e3Prepare(fixture.project);
      await e3WriteAndComplete(fixture.project, delivery, "export const value = 'non-git';\n");
      const before = treeDigest(fixture.base);
      expect(await planCheckpointArtifactRestore({ project: fixture.project, version: e3VERSION, checkpoint: "version-start", scope: { kind: "tdds", tdds: [e3IMPL_FILE] } })).toMatchObject({ ok: false, code: "REVERT_PRECHECK_FAILED" });
      expectSameDigest(before, treeDigest(fixture.base));
    });
  });

  it("externally missing metadata without a completed discard cannot create a second same-number instance", { timeout: 90_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture();
      const original = e3Data(await readVersionArtifacts({ project: fixture.project, version: e3VERSION, checkpoint: "version-start" }), "E3 missing metadata original start");
      const metadata = path.join(fixture.project.metaRoot, "versions", `${e3VERSION}.yaml`);
      fs.rmSync(metadata); // Explicit negative external corruption, never a success fixture.
      const before = treeDigest(fixture.base, [".git"]);
      const result = await openVersion({ project: fixture.project, version: e3VERSION });
      expect(result).toMatchObject({ ok: false, details: { effect: "none" } });
      if (!result.ok) expect(["SOURCE_MISSING", "SOURCE_INVALID"]).toContain(result.code);
      expectSameDigest(before, treeDigest(fixture.base, [".git"]));
      expect(fs.existsSync(metadata)).toBe(false);
      expect(original.discardEvidenceId).toBeNull();
    });
  });
});

function e3MigrationChanges(input: { snapshot: Specs.Snapshot; layer: Protocol.Layer; changes: Specs.ChangeSet; artifacts?: boolean }): Specs.ChangeSet {
  const migration = input.snapshot.migration;
  if (migration === undefined) throw new Error("E3 migration source is absent");
  const changes = structuredClone(input.changes);
  const dispositions: NonNullable<Specs.ChangeSet["migration"]> = { protocol: "spec-migration/1", chunks: [], artifacts: [], auxiliary_files: [] };
  for (const source of migration.sourceChunks.filter((chunk) => chunk.layer === input.layer)) {
    const document = migration.sourceDocuments.find((candidate) => candidate.file === source.file);
    const range = document?.chunks.find((candidate) => candidate.id === source.id);
    if (document === undefined || range === undefined) throw new Error(`E3 missing original source range ${source.id}`);
    const target = input.layer === "prd" ? (source.containingChunk === null ? e3PRD_ROOT : e3PRD_REQ)
      : input.layer === "fsd" ? (source.containingChunk === null ? e3FSD_ROOT : e3FSD_RESP) : e3IMPL_ROOT;
    changes.decisions.push({ id: source.id, action: "delete", before: { file: source.file, documentSha256: document.sha256, range: structuredClone(range) }, reason: "完整旧来源由明确新设计替换；原记录保留" });
    dispositions.chunks.push({ source_id: source.id, before_hash: source.source.sha256, action: "replace", target_ids: [target], reason: "逐源审阅后由同层完整目标承接" });
  }
  if (input.artifacts) {
    for (const artifact of migration.artifacts) dispositions.artifacts.push({ source_path: artifact.path, before_sha256: artifact.sha256, action: "reuse", target_tdd_root: e3IMPL_ROOT, reason: "保留原路径、原字节及相容的当前完整设计" });
  }
  changes.migration = dispositions;
  return changes;
}

async function e3MigrationAtTdd() {
  const { root, project } = await e3Stage("legacy artifact baseline", () => e2LegacyMigrationFixture({ artifact: true }));
  const original = fs.readFileSync(path.join(root.cwd, "src/demo.ts"));
  const preflight = e3Data(await readMigrationPreflight({ project }), "E3 migration preflight");
  e3Data(await openVersion({ project, version: e3VERSION, migration: { protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint } }), "E3 migration open");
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

async function e3MigrationArtifactDesign(action: "reuse" | "regenerate") {
  const fixture = await e3MigrationAtTdd();
  const { project, snapshot } = fixture;
  await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST }, changes: e3TestTddBirth() });
  // The real replacement target is born before disposition of the historical source.
  const implementation = e3ImplementationTddBirth();
  for (const decision of implementation.decisions) if (decision.action === "add") decision.content = decision.content.replaceAll(e3IMPL_ARTIFACT, "src/demo.ts");
  implementation.graph.artifactBindings.set[0]!.target = "src/demo.ts";
  await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, changes: implementation });
  const pending = await snapshot();
  const source = pending.semantic.migration!.sourceChunks.find((chunk) => chunk.layer === "tdd" && chunk.containingChunk === null)!;
  const oldDocument = pending.semantic.migration!.sourceDocuments.find((document) => document.file === source.file)!;
  const artifact = pending.semantic.migration!.artifacts.find((entry) => entry.path === "src/demo.ts")!;
  const document = pending.semantic.documents.find((entry) => entry.file === e3IMPL_FILE)!;
  await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, changes: {
    decisions: [
      ...document.chunks.map((range): Specs.Decision => ({ id: range.id, action: "keep", before: { file: document.file, documentSha256: document.sha256, range }, reason: "保留刚完成的完整替换目标设计" })),
      { id: source.id, action: "delete", before: { file: oldDocument.file, documentSha256: oldDocument.sha256, range: oldDocument.chunks.find((range) => range.id === source.id)! }, reason: "旧设计身份明确退出，由已经存在的新目标完整承接" },
    ], graph: e3EmptyGraph(), migration: { protocol: "spec-migration/1",
      chunks: [{ source_id: source.id, before_hash: source.source.sha256, action: "replace", target_ids: [e3IMPL_ROOT], reason: "完整历史来源由已实际出生的同层目标承接" }],
      artifacts: [{ source_path: artifact.path, before_sha256: artifact.sha256, action, target_tdd_root: e3IMPL_ROOT, reason: action === "reuse" ? "原路径原字节与当前替换设计相容" : "新设计需真实重新生成原路径制品" }], auxiliary_files: [] },
  } });
  await e3KeepTestDesignAfterCoverageBirth(project);
  const confirmed = e3Data(await confirmLayer({ project, layer: "tdd" }), "E3 replacement TDD confirm");
  expect(confirmed.phase).toBe("tdd-confirm");
  return { ...fixture, source };
}

describe("unit_generation_coordinator | E3 migration reuse", () => {
  // The old artifact comes from a real legacy merge; all source dispositions and reuse are actual layer APIs.
  it("real TDD confirmation atomically verifies an explicitly discussed migration reuse without inventing a Receipt", { timeout: 240_000 }, async () => {
    await e3WithEnvironment(async () => {
      const { root, project } = await e2LegacyMigrationFixture({ artifact: true });
      const original = fs.readFileSync(path.join(root.cwd, "src/demo.ts"));
      const preflight = e3Data(await readMigrationPreflight({ project }), "E3 reuse migration preflight");
      e3Data(await openVersion({ project, version: e3VERSION, migration: { protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint } }), "E3 reuse migration open");
      const snapshot = async () => e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "E3 current migration");
      await e3ReviewApply({ project, layer: "prd", scope: { kind: "prd", file: e3PRD_FILE }, changes: e3MigrationChanges({ snapshot: (await snapshot()).semantic, layer: "prd", changes: e3PrdChanges() }) });
      e3Data(await confirmLayer({ project, layer: "prd" }), "E3 reuse PRD confirm");
      await e3ReviewApply({ project, layer: "fsd", scope: { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT }, changes: e3MigrationChanges({ snapshot: (await snapshot()).semantic, layer: "fsd", changes: e3FsdChanges() }) });
      const fsd = await snapshot();
      const records = e3Data(await readInterfaceReviewRecords({ project, version: e3VERSION }), "E3 reuse D19 records");
      const context = e3Data(buildInterfaceReviewContext({ snapshot: fsd.semantic, existing: records.records }), "E3 reuse D19 context");
      e3Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(context) }), "E3 reuse FSD confirm");
      await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST }, changes: e3TestTddBirth() });
      const sourceTdd = (await snapshot()).semantic.migration!.sourceChunks.find((chunk) => chunk.layer === "tdd" && chunk.containingChunk === null)!;
      const implFile = sourceTdd.file;
      const implementation = JSON.parse(JSON.stringify(e3ImplementationTddBirth())
        .replaceAll(e3IMPL_TEST, `${sourceTdd.id}:TEST`).replaceAll(e3IMPL_ROOT, sourceTdd.id)
        .replaceAll(e3IMPL_FILE, implFile).replaceAll(e3IMPL_ARTIFACT, "src/demo.ts")) as Specs.ChangeSet;
      await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: implFile, parent: e3FSD_RESP }, changes: implementation });
      const pending = await snapshot();
      const currentRoot = pending.semantic.chunks.find((chunk) => chunk.id === sourceTdd.id)!;
      const sourceDocument = pending.semantic.migration!.sourceDocuments.find((document) => document.file === sourceTdd.file)!;
      const sourceRange = sourceDocument.chunks.find((range) => range.id === sourceTdd.id)!;
      const artifact = pending.semantic.migration!.artifacts[0]!;
      await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: implFile, parent: e3FSD_RESP }, changes: {
        decisions: [{ id: sourceTdd.id, action: "modify", before: { file: sourceTdd.file, documentSha256: sourceDocument.sha256, range: sourceRange }, content: currentRoot.content, reason: "原TDD身份保留，完整新设计经真实分析适配且制品字节不变" },
          ...pending.semantic.chunks.filter((chunk) => chunk.file === implFile && chunk.id !== sourceTdd.id).map((chunk): Specs.Decision => {
            const document = pending.semantic.documents.find((entry) => entry.file === implFile)!;
            return { id: chunk.id, action: "keep", before: { file: implFile, documentSha256: document.sha256, range: document.chunks.find((range) => range.id === chunk.id)! }, reason: "保留本文件单元判据" };
          })],
        graph: e3EmptyGraph(),
        migration: { protocol: "spec-migration/1", chunks: [{ source_id: sourceTdd.id, before_hash: sourceTdd.source.sha256, action: "replace", target_ids: [sourceTdd.id], reason: "同一稳定TDD身份承接完整现行设计" }], artifacts: [{ source_path: artifact.path, before_sha256: artifact.sha256, action: "reuse", target_tdd_root: sourceTdd.id, reason: "原路径原字节与当前相容设计已明确审阅" }], auxiliary_files: [] },
      } });
      await e3KeepTestDesignAfterCoverageBirth(project);
      const beforeConfirm = await snapshot();
      expect(beforeConfirm.semantic.migration?.artifactStates).toEqual([expect.objectContaining({ sourcePath: "src/demo.ts", status: "pending", action: "reuse" })]);
      const beforeFailure = treeDigest(root.root, [".git"]);
      const beforeGeneration = e3Data(await readGenerationRecords({ project, version: { kind: "version", id: e3VERSION } }), "E3 reuse before atomic confirm");
      const generationIndex = path.resolve(project.cwd, beforeGeneration.ledger.index.path);
      const failed = await e2FailBusinessRename({ matches: (destination) => destination === generationIndex, work: () => confirmLayer({ project, layer: "tdd" }) });
      expect(failed).toMatchObject({ ok: false, code: "WRITE_FAILED", details: { effect: "rolled-back" } });
      expectSameDigest(beforeFailure, treeDigest(root.root, [".git"]));
      expect((await snapshot()).semantic.migration?.artifactStates[0]?.status).toBe("pending");
      expect(e3Data(await readGenerationRecords({ project, version: { kind: "version", id: e3VERSION } }), "E3 no early reuse evidence").reuses).toEqual([]);
      if (failed.ok || failed.details?.recoveryId === null || failed.details?.recoveryId === undefined) throw new Error("E3 reuse fault lost its recovery identity");
      const originalPlan = e3Data(await readMutation({ project, recoveryId: failed.details.recoveryId }), "E3 failed reuse original Plan");
      if (originalPlan === null) throw new Error("E3 reuse fault lost its original Plan");
      const confirmed = e3Data(await confirmLayer({ project, layer: "tdd" }), "E3 reuse real TDD confirm");
      expect(confirmed.phase).toBe("tdd-confirm");
      const after = await snapshot();
      expect(after.semantic.migration?.baselineFingerprint).toBe(preflight.baselineFingerprint);
      const generation = e3Data(await readGenerationRecords({ project, version: { kind: "version", id: e3VERSION } }), "E3 independent reuse evidence");
      expect(generation.reuses).toHaveLength(1);
      expect(generation.reuses[0]).toMatchObject({ active: true, target: "src/demo.ts", sourcePath: "src/demo.ts", artifactSha256: e3Sha256(original), beforeSha256: e3Sha256(original) });
      expect(generation.receipts).toEqual([]);
      expect(generation.deliveries).toEqual([]);
      expect(after.semantic.migration?.artifactStates).toEqual([expect.objectContaining({ sourcePath: "src/demo.ts", status: "verified", evidenceId: generation.reuses[0]!.id })]);
      expect(e3Data(await readVersionSnapshot({ project }), "E3 reuse projection").migration?.pendingArtifacts).toEqual([]);
      const state = e2ReadMeta(project);
      expect(state.lifecycle?.mutationRevision).toBe(after.revision);
      expect(await confirmLayer({ project, layer: "tdd" })).toEqual({ ok: true, data: confirmed });
      expect(e3Data(await readMutation({ project, recoveryId: failed.details.recoveryId }), "E3 reuse recovered original Plan")?.plan.fingerprint).toBe(originalPlan.plan.fingerprint);
      expect(fs.readFileSync(path.join(root.cwd, "src/demo.ts"))).toEqual(original);
    });
  });
});

describe("unit_generation_coordinator | E3 replacement identity", () => {
  it("births the different-ID target before discussing source replacement and real zero-Receipt reuse", { timeout: 240_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3MigrationArtifactDesign("reuse");
      expect(fixture.source.id).not.toBe(e3IMPL_ROOT);
      const records = e3Data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: e3VERSION } }), "E3 different identity reuse records");
      expect(records.reuses).toEqual([expect.objectContaining({ tdd: e3IMPL_FILE, target: "src/demo.ts", active: true, artifactSha256: e3Sha256(fixture.original) })]);
      expect(records.receipts).toEqual([]);
      expect(records.deliveries).toEqual([]);
      expect((await fixture.snapshot()).semantic.migration?.artifactStates).toEqual([expect.objectContaining({ sourcePath: "src/demo.ts", targetTddRoot: e3IMPL_ROOT, action: "reuse", status: "verified" })]);
      expect(fs.readFileSync(path.join(fixture.root.cwd, "src/demo.ts"))).toEqual(fixture.original);
    });
  });
});

describe("unit_version_recovery | E3 migration regenerate", () => {
  // Each row has its own real legacy merge and full current migration lifecycle.
  it.each(["normal", "resume", "third-party"] as const)("regenerate then %s restore preserves origin, resets evidence and protects unselected expected bytes", { timeout: 240_000 }, async (mode) => {
    await e3WithEnvironment(async () => {
      const fixture = await e3MigrationArtifactDesign("regenerate");
      const { project, root } = fixture;
      const testDelivery = await e3Prepare(project, e3TEST_FILE);
      const testText = "export const migrationQuality = true;\n";
      await e3WriteAndComplete(project, testDelivery, testText);
      const delivery = await e3Prepare(project);
      await e3WriteAndComplete(project, delivery, "export const regenerated = true;\n");
      const before = await fixture.snapshot();
      expect(before.semantic.migration?.artifactStates).toEqual([expect.objectContaining({ action: "regenerate", status: "verified", evidenceId: expect.any(String) })]);
      const target = { kind: "artifacts" as const, version: e3VERSION, tdds: [e3IMPL_FILE], checkpoint: "version-start" as const };
      const testPath = path.join(root.cwd, e3TEST_ARTIFACT);
      if (mode === "normal") {
        fs.writeFileSync(testPath, "outside selected scope before preview\n");
        const preserved = managedSnapshot(root);
        expect(await planRevert({ project, target })).toMatchObject({ ok: false, code: "MIGRATION_STALE", details: { effect: "none" } });
        expectManagedUnchanged(root, preserved);
        fs.writeFileSync(testPath, testText);
      }
      const preview = e3Data(await planRevert({ project, target }), "E3 regenerate restore preview");
      const mutationId = e3MutationId(`migration-${mode}`);
      const input = { project, planId: preview.id, expectedFingerprint: preview.fingerprint, mutationId, confirm: true as const };
      if (mode === "normal") {
        fs.writeFileSync(testPath, "outside selected scope after preview\n");
        const preserved = managedSnapshot(root);
        expect(await executeRevert(input)).toMatchObject({ ok: false, code: "MIGRATION_STALE", details: { effect: "none" } });
        expectManagedUnchanged(root, preserved);
        fs.writeFileSync(testPath, testText);
        e3Data(await executeRevert(input), "E3 regenerate restore execution");
      } else {
        const killed = e3FreshProcess({ action: "revert", input, crashDestination: path.join(root.cwd, "src/demo.ts") });
        expect(killed.crashed).toBe(true);
        const original = e3Data(await readMutation({ project, mutationId }), "E3 migration original interrupted Plan");
        if (original === null) throw new Error("Migration crash has no original durable Plan");
        if (mode === "third-party") fs.writeFileSync(testPath, "unknown unselected external bytes\n");
        const resumed = e3FreshProcess({ action: "revert", input: { ...input, recovery: "resume" } }).result;
        expect(e3Data(await readMutation({ project, mutationId }), "E3 migration retained Plan")?.plan.fingerprint).toBe(original.plan.fingerprint);
        if (mode === "third-party") {
          expect(resumed).toMatchObject({ ok: false, code: "MIGRATION_STALE" });
          expect(fs.readFileSync(testPath, "utf8")).toBe("unknown unselected external bytes\n");
          return;
        }
        expect(resumed).toMatchObject({ ok: true, data: { phase: "tdd-confirm", remoteChanged: false } });
      }
      const restored = await fixture.snapshot();
      expect(fs.readFileSync(path.join(root.cwd, "src/demo.ts"))).toEqual(fixture.original);
      expect(fs.readFileSync(testPath, "utf8")).toBe(testText);
      expect(restored.semantic.documents).toEqual(before.semantic.documents);
      expect(restored.semantic.edges).toEqual(before.semantic.edges);
      expect(restored.semantic.migration?.baselineFingerprint).toBe(fixture.preflight.baselineFingerprint);
      expect(restored.semantic.migration?.dispositions).toEqual(before.semantic.migration?.dispositions);
      expect(restored.semantic.migration?.expectedArtifacts).toEqual(expect.arrayContaining([
        { path: "src/demo.ts", sha256: e3Sha256(fixture.original) }, { path: e3TEST_ARTIFACT, sha256: e3Sha256(testText) },
      ]));
      expect(restored.semantic.migration?.artifactStates).toEqual([expect.objectContaining({ sourcePath: "src/demo.ts", action: "regenerate", status: "pending", currentSha256: e3Sha256(fixture.original), evidenceId: null })]);
      expect(e2ReadMeta(project).lifecycle?.mutationRevision).toBe(restored.revision);
      expect(await resolveGenerationToken({ project, generationToken: delivery.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      const fresh = await e3Prepare(project);
      expect(fresh.token).not.toBe(delivery.token);
      await e3WriteAndComplete(project, fresh, "export const regeneratedAgain = true;\n");
    });
  });
});

describe("unit_generation_coordinator | E3 retiring old artifact", () => {
  it("coordinator delete consumes the complete retired old TDD source, verifies real absence and never invents an active old owner", { timeout: 240_000 }, async () => {
    await e3WithEnvironment(async () => {
      const { root, project } = await e2LegacyMigrationFixture({ artifact: true });
      const original = fs.readFileSync(path.join(root.cwd, "src/demo.ts"));
      const preflight = e3Data(await readMigrationPreflight({ project }), "E3 retirement preflight");
      e3Data(await openVersion({ project, version: e3VERSION, migration: { protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint } }), "E3 retirement open");
      const snapshot = async () => e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "E3 retirement snapshot");
      await e3ReviewApply({ project, layer: "prd", scope: { kind: "prd", file: e3PRD_FILE }, changes: e3MigrationChanges({ snapshot: (await snapshot()).semantic, layer: "prd", changes: e3PrdChanges() }) });
      e3Data(await confirmLayer({ project, layer: "prd" }), "E3 retirement PRD confirm");
      await e3ReviewApply({ project, layer: "fsd", scope: { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT }, changes: e3MigrationChanges({ snapshot: (await snapshot()).semantic, layer: "fsd", changes: e3FsdChanges() }) });
      const fsd = await snapshot();
      const records = e3Data(await readInterfaceReviewRecords({ project, version: e3VERSION }), "E3 retirement review records");
      const context = e3Data(buildInterfaceReviewContext({ snapshot: fsd.semantic, existing: records.records }), "E3 retirement review context");
      e3Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(context) }), "E3 retirement FSD confirm");
      const before = await snapshot();
      const retirement = e3MigrationChanges({ snapshot: before.semantic, layer: "tdd", changes: e3TestTddBirth() });
      retirement.migration!.chunks = retirement.migration!.chunks.map((entry) => ({ ...entry, action: "retire", target_ids: [], reason: "显式退役旧文件设计并由新实现设计替代；保留完整原来源" }));
      retirement.migration!.artifacts = before.semantic.migration!.artifacts.map((artifact) => ({ source_path: artifact.path, before_sha256: artifact.sha256, action: "retire", target_tdd_root: null, reason: "显式退出旧制品，后续真实delete回执核验" }));
      await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST }, changes: retirement });
      await e3ReviewApply({ project, layer: "tdd", scope: { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, changes: e3ImplementationTddBirth() });
      await e3KeepTestDesignAfterCoverageBirth(project);
      e3Data(await confirmLayer({ project, layer: "tdd" }), "E3 retirement TDD confirm");
      const retired = before.semantic.migration!.sourceChunks.find((chunk) => chunk.layer === "tdd" && chunk.containingChunk === null)!;
      const confirmed = await snapshot();
      expect(confirmed.semantic.chunks.some((chunk) => chunk.id === retired.id)).toBe(false);
      const deliveryResult = await prepareGeneration({ project, tdd: retired.file, artifactAction: "delete" });
      if (!deliveryResult.ok) {
        const diagnostics = path.resolve("tmp/e3-20261107/versioning-test-failures");
        fs.mkdirSync(diagnostics, { recursive: true });
        fs.writeFileSync(path.join(diagnostics, `${Date.now()}-retiring-source-selection.json`), JSON.stringify({
          input: { project, tdd: retired.file, artifactAction: "delete" }, result: deliveryResult,
          mutationRevision: confirmed.revision,
          retiring: confirmed.semantic.retiring.map((slice) => ({ id: slice.id, sourceRevision: slice.sourceRevision, roots: slice.roots, artifacts: slice.artifacts, obligations: slice.obligations })),
        }, null, 2), "utf8");
      }
      const prepared = e3Data(deliveryResult, "E3 coordinator retirement delivery");
      if (prepared.mode !== "prepare") throw new Error("E3 delete expected delivery");
      expect(prepared.delivery.record).toMatchObject({ artifactAction: "delete", target: "src/demo.ts", beforeArtifactSha256: e3Sha256(original) });
      fs.rmSync(path.join(root.cwd, "src/demo.ts"));
      const result = e3Data(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: ["src/demo.ts"], artifactAction: "delete" }), "E3 coordinator real delete receipt");
      if (result.mode !== "result") throw new Error("E3 delete expected receipt");
      expect(result.receipt).toMatchObject({ artifactAction: "delete", artifactState: "absent", beforeArtifactSha256: e3Sha256(original), target: "src/demo.ts" });
      expect(fs.existsSync(path.join(root.cwd, "src/demo.ts"))).toBe(false);
      expect((await snapshot()).semantic.migration?.artifactStates).toEqual([expect.objectContaining({ sourcePath: "src/demo.ts", action: "retire", status: "verified", currentSha256: null })]);
      const specsBeforeRestore = await snapshot();
      const restore = e3Data(await planRevert({ project, target: { kind: "artifacts", version: e3VERSION, tdds: [retired.file], checkpoint: "version-start" } }), "E3 source-only retired artifacts preview");
      e3Data(await executeRevert({ project, planId: restore.id, expectedFingerprint: restore.fingerprint, mutationId: e3MutationId("retired-artifact-restore"), confirm: true }), "E3 restore retired artifact before state");
      expect(fs.readFileSync(path.join(root.cwd, "src/demo.ts"))).toEqual(original);
      const restored = await snapshot();
      expect(restored.semantic.documents).toEqual(specsBeforeRestore.semantic.documents);
      expect(restored.semantic.edges).toEqual(specsBeforeRestore.semantic.edges);
      expect(restored.semantic.migration?.baselineFingerprint).toBe(preflight.baselineFingerprint);
      expect(restored.semantic.migration?.expectedArtifacts).toEqual(expect.arrayContaining([{ path: "src/demo.ts", sha256: e3Sha256(original) }]));
      expect(restored.semantic.migration?.artifactStates).toEqual([expect.objectContaining({ sourcePath: "src/demo.ts", action: "retire", status: "pending", currentSha256: e3Sha256(original), evidenceId: null })]);
      expect(await resolveGenerationToken({ project, generationToken: prepared.delivery.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      const fresh = e3Data(await prepareGeneration({ project, tdd: retired.file, artifactAction: "delete" }), "E3 retire again after artifact restore");
      expect(fresh.mode).toBe("prepare");
      if (fresh.mode === "prepare") expect(fresh.delivery.token).not.toBe(prepared.delivery.token);
    });
  });
});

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

async function e3RunProject<T>(plan: MutationPlan, execute: (operation: Protocol.VerifiedOperation) => Protocol.AsyncResult<T>): Protocol.AsyncResult<T> {
  return withVerifiedOperation({
    authorize: async () => ({ ok: true, data: {
      project: plan.input.project, version: plan.input.intent.version,
      purpose: plan.input.intent.purpose, expectedRevision: plan.input.intent.sourceRevision,
      grants: plan.executionUses.map((use) => use.grant),
    } }),
    revalidate: async (approval) => ({ ok: true, data: { revision: approval.expectedRevision } }),
    execute,
  });
}

/** Legacy merged history is real product output. Project binds its current short-tag format;
 * this fixture exercises historical recovery, not the unimplemented E4 new-profile merge gate. */
async function e3BindLegacyShortTag(root: ProjectRoot, version: string): Promise<Required<E3Project.Binding>> {
  const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
  const metadataPath = `.meta/versions/${version}.yaml`;
  const projectPath = `project-docs/${metadataPath}`;
  const original = fs.readFileSync(metaPathOf(root, version));
  const metadata = readMeta(root, version);
  expect(metadata.phase).toBe("merged");
  if (typeof metadata.code_result !== "string") throw new Error("E3 historical merge has no real host binding");
  const hostCommit = metadata.code_result;
  const bytes = Buffer.from(dumpModel({ ...metadata, docs_commit: null, revert_anchor: { docs_ref: version, code_result: hostCommit } }), "utf8");
  const checkpoint = e3Data(await E3Project.captureRepositoryState({ project, paths: [projectPath] }), "E3 capture legacy binding");
  const sourceRevision = e3Sha256(original);
  const message = `E3 historical binding ${version}`;
  const prepared = e3Data(await E3Project.planRepositoryOperation({
    project, checkpoint, sourceRevision, version: { kind: "version", id: version },
    requestFingerprint: e3Sha256(bytes),
    bindingWrites: [{ scope: { root: root.cwd }, changes: [{ path: projectPath, action: "write", before: { state: "loaded", sha256: sourceRevision }, bytes: new Uint8Array(bytes) }] }],
    request: { kind: "commit-specification", docsPaths: [metadataPath], binding: { hostCommit }, message, layout: { version, metadataPath } },
  }), "E3 plan short tag binding");
  const plan = e3Data(await prepareMutation({ ...prepared.recipe, mutationId: e3MutationId("historical-binding") }), "E3 prepare short tag binding");
  const binding = e3Data(await e3RunProject(plan, (operation) => E3Project.commitSpecificationCheckpoint({
    operation, prepared, plan, checkpoint, docsPaths: [metadataPath], binding: { hostCommit }, message,
  })), "E3 execute short tag binding");
  expect(binding).toMatchObject({ hostCommit, docsAnchor: version, docsCommit: git(root.root, ["rev-parse", "HEAD"]) });
  expect(git(root.root, ["rev-parse", `refs/tags/${version}^{commit}`])).toBe(binding.docsCommit);
  expect(readMeta(root, version).phase).toBe("merged");
  return binding;
}

async function e3LegacyMergedHistory() {
  const { root } = makeEnv();
  const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
  writeRepositories(root.cwd, { hostUrl: root.cwd, docsUrl: root.root, hostBranch: "main", docsBranch: "main" });
  gitCommitAll(root.root, "E3 repository identities");
  const vm = new VersionManager(root);
  const bindings = new Map<string, E3Project.Binding>();
  for (const [index, version] of ["v0.1", "v0.2", "v0.3"].entries()) {
    vm.versionCreate(version);
    if (index === 0) {
      await buildContent(root);
      vm.versionCommit(version);
    } else {
      const model = new NewModelManager(root);
      await model.createDocument("prd", "[PRD]-demo", { content: `${PRD_DOC}\n\n历史版本 ${version}\n`, action: "modify", skipContext: true });
      model.confirmLayer("prd");
    }
    fs.mkdirSync(path.join(root.cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(root.cwd, "src", "historical.ts"), `export const version = '${version}';\n`);
    if (index === 1) fs.writeFileSync(path.join(root.cwd, "src", "later.ts"), "export const later = true;\n");
    if (index === 2) fs.rmSync(path.join(root.cwd, "src", "later.ts"));
    await e3Stage(`legacy ${version} confirm`, () => vm.versionConfirm(version));
    await e3Stage(`legacy ${version} merge`, () => versionMerge(root, version));
    bindings.set(version, await e3Stage(`legacy ${version} Project binding`, () => e3BindLegacyShortTag(root, version)));
  }
  return { root, project, bindings };
}

function e3GitBytes(cwd: string, args: string[]): Buffer {
  const result = spawnSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  if (result.error !== undefined || result.status !== 0) throw new Error(`E3 git bytes failed ${args.join(" ")}: ${String(result.stderr)}`);
  return Buffer.from(result.stdout);
}

function e3TrackedTree(cwd: string, commit: string): Map<string, Buffer> {
  const paths = e3GitBytes(cwd, ["ls-tree", "-r", "--name-only", "-z", commit]).toString("utf8").split("\0").filter(Boolean);
  return new Map(paths.map((relative) => [relative, e3GitBytes(cwd, ["show", `${commit}:${relative}`])]));
}

function e3ExpectTrackedTree(cwd: string, expected: Map<string, Buffer>): void {
  const tracked = e3GitBytes(cwd, ["ls-files", "-z"]).toString("utf8").split("\0").filter(Boolean).sort();
  expect(tracked).toEqual([...expected.keys()].sort());
  for (const [relative, bytes] of expected) expect(fs.readFileSync(path.join(cwd, relative))).toEqual(bytes);
  expect(e3GitBytes(cwd, ["diff", "--cached", "--name-only"])).toHaveLength(0);
}

describe("unit_version_recovery | E3 merged historical targets", () => {
  let history: Awaited<ReturnType<typeof e3LegacyMergedHistory>>;
  // Three actual legacy merges and current Project bindings are prepared once,
  // before the restore cases. Each case receives its own byte-identical Git copy.
  beforeAll(async () => {
    history = await e3Stage("prepare three real merged versions", () => e3WithEnvironment(e3LegacyMergedHistory));
    for (const root of tmpDirs) e3ProtectedRoots.add(path.resolve(root));
  }, 180_000);
  afterAll(() => {
    if (e3StagesRunning > 0 || e3TimedOutOperation) return;
    for (const root of e3ProtectedRoots) {
      if (ownedFixtureRoots.has(root)) fs.rmSync(root, { recursive: true, force: true });
    }
    e3ProtectedRoots.clear();
  });
  const copyHistory = () => {
    if (history === undefined) throw new Error("Real merged history preparation did not complete");
    const base = mkTmp();
    fs.cpSync(history.root.cwd, base, { recursive: true, dereference: false });
    const root = resolveProjectRoot(base);
    return { root, project: { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta }, bindings: history.bindings };
  };
  it("previews actual D_a/C_a and restores a itself from c, preserving unrelated untracked files and replaying the original result", { timeout: 300_000 }, async () => {
    await e3WithEnvironment(async () => {
      const { root, project, bindings } = copyHistory();
      const target = bindings.get("v0.1")!;
      if (target.docsCommit === null || target.hostCommit === null) throw new Error("E3 historical target is unbound");
      const docsTree = e3TrackedTree(root.root, target.docsCommit);
      const hostTree = e3TrackedTree(root.cwd, target.hostCommit);
      const preflight = e3Data(await e3Stage("active d migration preflight", () => readMigrationPreflight({ project })), "E3 later active migration preflight");
      const active = e3Data(await e3Stage("open active d", () => openVersion({ project, version: "v0.4", migration: { protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint } })), "E3 later new-profile active d");
      expect(active.phase).toBe("empty");
      expect(active.migration?.baselineFingerprint).toBe(preflight.baselineFingerprint);
      fs.writeFileSync(path.join(root.cwd, "user-untracked.bin"), Buffer.from([0, 255, 13, 10]));
      fs.writeFileSync(path.join(root.root, "user-untracked.txt"), "user docs\n");
      const preview = e3Data(await e3Stage("merged a preview", () => planRevert({ project, target: { kind: "merged", version: "v0.1" } })), "E3 merged preview");
      expect(preview.binding).toEqual(target);
      expect(preview.repositories.map((repo) => [repo.name, repo.targetCommit])).toEqual([["docs", target.docsCommit], ["host", target.hostCommit]]);
      expect(preview.invalidatedVersions).toEqual(["v0.2", "v0.3", "v0.4"]);
      const headBeforeFailure = [root.root, root.cwd].map((cwd) => git(cwd, ["rev-parse", "HEAD"]));
      const filesBeforeFailure = [treeDigest(root.root, [".git"]), treeDigest(root.cwd, [".git", "project-docs"])];
      const lock = path.join(root.cwd, ".git", "index.lock");
      fs.writeFileSync(lock, "E3 second repository fault\n");
      let secondRepositoryFailure: Awaited<ReturnType<typeof executeRevert>>;
      try {
        secondRepositoryFailure = await e3Stage("second repository fault and compensation", () => executeRevert({ project, planId: preview.id, expectedFingerprint: preview.fingerprint, mutationId: e3MutationId("second-repo-failure"), confirm: true }));
      } finally { fs.rmSync(lock, { force: true }); }
      expect(secondRepositoryFailure).toMatchObject({ ok: false, details: { effect: "rolled-back" } });
      expect([root.root, root.cwd].map((cwd) => git(cwd, ["rev-parse", "HEAD"]))).toEqual(headBeforeFailure);
      expectSameDigest(filesBeforeFailure[0]!, treeDigest(root.root, [".git"]));
      expectSameDigest(filesBeforeFailure[1]!, treeDigest(root.cwd, [".git", "project-docs"]));
      const mutationId = e3MutationId("merged-restore");
      const request = { project, planId: preview.id, expectedFingerprint: preview.fingerprint, mutationId, confirm: true as const };
      const restored = e3Data(await e3Stage("restore merged a original Plan", () => executeRevert(request)), "E3 restore merged a");
      expect(restored).toMatchObject({ kind: "merged", restoredVersion: "v0.1", phase: "merged", remoteChanged: false });
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(target.docsCommit);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(target.hostCommit);
      e3ExpectTrackedTree(root.root, docsTree);
      e3ExpectTrackedTree(root.cwd, hostTree);
      expect(fs.readFileSync(path.join(root.cwd, "user-untracked.bin"))).toEqual(Buffer.from([0, 255, 13, 10]));
      expect(fs.readFileSync(path.join(root.root, "user-untracked.txt"), "utf8")).toBe("user docs\n");
      expect(readMeta(root, "v0.1")).toMatchObject({ phase: "merged", code_result: target.hostCommit, revert_anchor: { docs_ref: "v0.1" } });
      expect(fs.existsSync(metaPathOf(root, "v0.3"))).toBe(false);
      expect(await readVersionSnapshot({ project })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
      expect(fs.existsSync(metaPathOf(root, "v0.4"))).toBe(false);
      expect(await e3Stage("merged completed request replay", () => executeRevert(request))).toEqual({ ok: true, data: restored });
      const mutation = e3Data(await readMutation({ project, mutationId }), "E3 original recovery record");
      expect(mutation).toMatchObject({ state: "completed", outcome: { recoveryId: restored.recoveryId } });
    });
  });

  it("a real later active legacy version has complete before protection, while an unreadable governed source rejects merged restore", { timeout: 240_000 }, async () => {
    await e3WithEnvironment(async () => {
      const { root, project } = copyHistory();
      const vm = new VersionManager(root);
      vm.versionCreate("v0.4");
      await new NewModelManager(root).createDocument("prd", "[PRD]-demo", { content: `${PRD_DOC}\n\n尚未合入的 d\n`, action: "modify", skipContext: true });
      const active = e3Data(await readVersionSnapshot({ project }), "E3 actual later legacy activity");
      expect(active).toMatchObject({ version: "v0.4", phase: "prd-creating", mergedAt: null });
      expect(readMeta(root, "v0.4").lifecycle).toBeUndefined();
      const legacyPaths = [
        "project-docs/.meta/chunks-index-v0.4.yaml",
        "project-docs/.meta/specgraph-v0.4.yaml",
        "project-docs/.meta/versions/v0.4.yaml",
        "project-docs/versions/v0.4/prd/[PRD]-demo.md",
      ];
      const originalFiles = new Map(legacyPaths.map((file) => [file, fs.readFileSync(path.join(root.cwd, file))]));
      const originalDocs = treeDigest(root.root, [".git"]);
      const originalHost = treeDigest(root.cwd, [".git", "project-docs"]);
      const hostHead = git(root.cwd, ["rev-parse", "HEAD"]);
      const docsHead = git(root.root, ["rev-parse", "HEAD"]);
      const hostIndex = fs.readFileSync(path.join(root.cwd, ".git", "index"));
      const docsIndex = fs.readFileSync(path.join(root.root, ".git", "index"));
      const protectedPreview = e3Data(await planRevert({
        project, target: { kind: "merged", version: "v0.1" },
      }), "E3 readable legacy active before is protectable");
      expect(protectedPreview.invalidatedVersions).toEqual(["v0.2", "v0.3", "v0.4"]);
      expect(protectedPreview.files).toEqual(expect.arrayContaining(legacyPaths));
      expect(protectedPreview.issues).toEqual([]);
      const checkpoint = e3Data(await E3Project.captureRepositoryState({
        project, paths: protectedPreview.files,
      }), "E3 public finite before checkpoint");
      const docsCheckpoint = checkpoint.repositories.find((repository) => repository.name === "docs")!;
      expect(docsCheckpoint).toMatchObject({ head: docsHead, cwd: root.root });
      const { decodeRepositorySnapshotBytes } = await import("../src/transactions/mutations.js");
      const protectedDocs = e3Data(decodeRepositorySnapshotBytes({
        bytes: new Uint8Array(fs.readFileSync(docsCheckpoint.restoreRef)),
        expectedSha256: docsCheckpoint.snapshotSha256,
      }), "E3 original public repository before image");
      expect(protectedDocs.fingerprint).toBe(docsCheckpoint.beforeFingerprint);
      expect(protectedDocs.index.state).toBe("loaded");
      if (protectedDocs.index.state !== "loaded") throw new Error("Legacy active protection lost the actual docs index");
      expect(Buffer.from(protectedDocs.index.bytes)).toEqual(docsIndex);
      expect(protectedDocs.index.sha256).toBe(e3Sha256(docsIndex));
      for (const [file, bytes] of originalFiles) {
        const relative = path.relative(root.root, path.join(root.cwd, file)).replace(/\\/g, "/");
        const captured = protectedDocs.files.find((entry) => entry.path === relative);
        expect(captured?.state).toBe("loaded");
        if (captured?.state !== "loaded") throw new Error("Missing protected legacy source: " + file);
        expect(Buffer.from(captured.bytes)).toEqual(bytes);
        expect(captured.sha256).toBe(e3Sha256(bytes));
      }
      expectSameDigest(originalDocs, treeDigest(root.root, [".git"]));
      expectSameDigest(originalHost, treeDigest(root.cwd, [".git", "project-docs"]));
      expect(fs.readFileSync(path.join(root.root, ".git", "index"))).toEqual(docsIndex);
      expect(fs.readFileSync(path.join(root.cwd, ".git", "index"))).toEqual(hostIndex);

      // Explicit negative: the managed PRD path is now a directory containing
      // a Markdown source the owner cannot decode. A missing version-side file
      // alone may legally fall back to baseline and is not this failure.
      const source = path.join(root.root, "versions", "v0.4", "prd", "[PRD]-demo.md");
      const outside = path.join(e2MutableOs.homedir(), "outside-managed-revert-source.bin");
      const outsideBytes = Buffer.from([0, 255, 13, 10, 7]);
      fs.writeFileSync(outside, outsideBytes);
      fs.unlinkSync(source);
      fs.mkdirSync(source);
      const unreadableSource = path.join(source, "unreadable.md");
      const unreadableBytes = Buffer.from([0xff, 0xfe, 0x80]);
      fs.writeFileSync(unreadableSource, unreadableBytes);
      const before = treeDigest(root.root, [".git"]);
      const rejected = await planRevert({ project, target: { kind: "merged", version: "v0.1" } });
      expect(rejected).toMatchObject({ ok: false, code: "REVERT_PRECHECK_FAILED", details: { effect: "none", recoveryId: null } });
      if (rejected.ok) throw new Error("Unreadable governed source was accepted as a protectable legacy iteration");
      expect(rejected.error).toContain("active version v0.4 cannot be fully protected");
      expect(rejected.error).toContain("is not valid UTF-8");
      expect(rejected.details?.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "SOURCE_INVALID",
          file: "project-docs/versions/v0.4/prd/[PRD]-demo.md/unreadable.md" }),
      ]));
      expectSameDigest(before, treeDigest(root.root, [".git"]));
      expectSameDigest(originalHost, treeDigest(root.cwd, [".git", "project-docs"]));
      expect(fs.statSync(source).isDirectory()).toBe(true);
      expect(fs.readFileSync(unreadableSource)).toEqual(unreadableBytes);
      expect(fs.readFileSync(outside)).toEqual(outsideBytes);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(hostHead);
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(docsHead);
      expect(fs.readFileSync(path.join(root.root, ".git", "index"))).toEqual(docsIndex);
      expect(fs.readFileSync(path.join(root.cwd, ".git", "index"))).toEqual(hostIndex);
      expect(vm.versionStatus("v0.4").phase).toBe("prd-creating");
    });
  });
});

interface E3ChildRequest {
  action: "revert" | "complete";
  input: Parameters<typeof executeRevert>[0] | Parameters<typeof completeGeneration>[0];
  response: string;
  crashDestination?: string;
  marker?: string;
}

function e3FreshProcess(request: Omit<E3ChildRequest, "response" | "marker"> & { crashDestination?: string }): {
  status: number | null; signal: NodeJS.Signals | null; result: Protocol.Result<unknown> | null; crashed: boolean;
} {
  const directory = mkTmp();
  const response = path.join(directory, "response.json");
  const marker = path.join(directory, "crashed.txt");
  const requestPath = path.join(directory, "request.json");
  fs.writeFileSync(requestPath, JSON.stringify({ ...request, response, marker }), "utf8");
  const child = spawnSync(process.execPath, [
    path.resolve("node_modules/vitest/vitest.mjs"), "run", "tests/versioning.test.ts", "-t", "E3 durable child entry", "--reporter=dot",
  ], {
    cwd: path.resolve("."), env: { ...process.env, AIT_E3_CHILD_REQUEST: requestPath },
    stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", windowsHide: true, timeout: 90_000,
  });
  const crashed = fs.existsSync(marker);
  if (!crashed && (child.error !== undefined || child.status !== 0)) {
    throw new Error(`E3 fresh child failed: ${child.error?.message ?? child.status}\n${child.stdout}\n${child.stderr}`);
  }
  return {
    status: child.status, signal: child.signal,
    result: fs.existsSync(response) ? JSON.parse(fs.readFileSync(response, "utf8")) as Protocol.Result<unknown> : null,
    crashed,
  };
}

// This child entry consumes only the serialized public request. It cannot share a parent operation or cache.
if (process.env["AIT_E3_CHILD_REQUEST"] !== undefined) {
  describe("quality_versioning_tests | E3 durable child entry", () => {
    it("executes a persisted original request in a fresh process", { timeout: 80_000 }, async () => {
      const request = JSON.parse(fs.readFileSync(process.env["AIT_E3_CHILD_REQUEST"]!, "utf8")) as E3ChildRequest;
      const original = e2MutableFs.promises.rename;
      if (request.crashDestination !== undefined) {
        Object.defineProperty(e2MutableFs.promises, "rename", { configurable: true, writable: true, value: async (source: fs.PathLike, destination: fs.PathLike): Promise<void> => {
          await Reflect.apply(original, e2MutableFs.promises, [source, destination]);
          if (path.basename(String(source)).endsWith(".stage") && path.resolve(String(destination)) === path.resolve(request.crashDestination!)) {
            fs.writeFileSync(request.marker!, "business rename completed before process death\n");
            process.kill(process.pid, "SIGKILL");
            await new Promise(() => undefined);
          }
        } });
      }
      const result = request.action === "revert"
        ? await executeRevert(request.input as Parameters<typeof executeRevert>[0])
        : await completeGeneration(request.input as Parameters<typeof completeGeneration>[0]);
      fs.writeFileSync(request.response, JSON.stringify(result), "utf8");
    });
  });
}

describe("unit_version_recovery | E3 durable process recovery", () => {
  // Every row starts its own real lifecycle and kills a child only after a real artifact restore.
  it.each(["resume", "compensate", "third-party"] as const)("fresh-process %s keeps the original Plan and protects unknown bytes", { timeout: 240_000 }, async (mode) => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture();
      await e3ConfirmDesign(fixture);
      const delivery = await e3Prepare(fixture.project);
      const generated = "export const value = 'before-revert';\n";
      await e3WriteAndComplete(fixture.project, delivery, generated);
      const preview = e3Data(await planRevert({ project: fixture.project, target: { kind: "artifacts", version: e3VERSION, tdds: [e3IMPL_FILE], checkpoint: "version-start" } }), "E3 durable preview");
      const mutationId = e3MutationId("durable-revert");
      const input = { project: fixture.project, planId: preview.id, expectedFingerprint: preview.fingerprint, mutationId, confirm: true as const };
      const target = path.join(fixture.base, e3IMPL_ARTIFACT);
      const killed = e3FreshProcess({ action: "revert", input, crashDestination: target });
      expect(killed.crashed).toBe(true);
      expect(killed.result).toBeNull();
      expect(fs.readFileSync(target)).toEqual(fixture.startBytes);
      const interrupted = e3Data(await readMutation({ project: fixture.project, mutationId }), "E3 durable original record");
      if (interrupted === null) throw new Error("E3 crash lost durable original Plan");
      const fingerprint = interrupted.plan.fingerprint;
      if (mode === "third-party") fs.writeFileSync(target, "external third-party bytes\n");
      const recovered = e3FreshProcess({ action: "revert", input: { ...input, recovery: mode === "compensate" ? "compensate" : "resume" } });
      expect(recovered.status).toBe(0);
      if (mode === "resume") {
        expect(recovered.result).toMatchObject({ ok: true, data: { restoredVersion: e3VERSION, phase: "tdd-confirm", remoteChanged: false } });
        expect(fs.readFileSync(target)).toEqual(fixture.startBytes);
        expect(e3FreshProcess({ action: "revert", input }).result).toEqual(recovered.result);
      } else if (mode === "compensate") {
        expect(recovered.result).toMatchObject({ ok: false, details: { effect: "rolled-back" } });
        expect(fs.readFileSync(target, "utf8")).toBe(generated);
        expect(e3Data(await resolveGenerationToken({ project: fixture.project, generationToken: delivery.token }), "E3 token restored by compensation").deliveryId).toBe(delivery.record.id);
      } else {
        expect(recovered.result).toMatchObject({ ok: false, code: "RECOVERY_PENDING", details: { effect: "partial" } });
        expect(fs.readFileSync(target, "utf8")).toBe("external third-party bytes\n");
        expect(await openVersion({ project: fixture.project, version: "v1.1" })).toMatchObject({ ok: false, code: "RECOVERY_PENDING" });
      }
      const after = e3Data(await readMutation({ project: fixture.project, mutationId }), "E3 retained original Plan");
      expect(after?.plan.fingerprint).toBe(fingerprint);
      expect(after?.plan.storage.recoveryId).toBe(interrupted.plan.storage.recoveryId);
    });
  });

  it("an interrupted real discard blocks same-number open with its durable recovery identity", { timeout: 150_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture();
      await e3ConfirmDesign(fixture);
      const delivery = await e3Prepare(fixture.project);
      await e3WriteAndComplete(fixture.project, delivery, "export const beforeDiscard = true;\n");
      const preview = e3Data(await planRevert({ project: fixture.project, target: { kind: "discard", version: e3VERSION } }), "E3 interrupted discard preview");
      const mutationId = e3MutationId("interrupted-discard");
      const request = { project: fixture.project, planId: preview.id, expectedFingerprint: preview.fingerprint, mutationId, confirm: true as const };
      expect(e3FreshProcess({ action: "revert", input: request, crashDestination: path.join(fixture.base, e3IMPL_ARTIFACT) }).crashed).toBe(true);
      const original = e3Data(await readMutation({ project: fixture.project, mutationId }), "E3 interrupted discard Plan");
      if (original === null) throw new Error("Discard interruption lost its original Plan");
      const before = treeDigest(fixture.base, [".git"]);
      expect(await openVersion({ project: fixture.project, version: e3VERSION })).toMatchObject({ ok: false, code: "RECOVERY_PENDING", details: { recoveryId: original.plan.storage.recoveryId } });
      expectSameDigest(before, treeDigest(fixture.base, [".git"]));
      expect(e3FreshProcess({ action: "revert", input: { ...request, recovery: "compensate" } }).result).toMatchObject({ ok: false, details: { effect: "rolled-back" } });
    });
  });
});

describe("unit_version_recovery | E3 unchanged selected artifacts", () => {
  it("unchanged version-start targets stay protected without rewriting bytes or mtime, including completed-replay drift", { timeout: 180_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture();
      await e3ConfirmDesign(fixture);
      const file = path.join(fixture.base, e3IMPL_ARTIFACT);
      const before = fs.statSync(file);
      expect(fs.existsSync(path.join(fixture.base, e3TEST_ARTIFACT))).toBe(false);
      const preview = e3Data(await planRevert({ project: fixture.project, target: { kind: "artifacts", version: e3VERSION, tdds: [e3IMPL_FILE, e3TEST_FILE], checkpoint: "version-start" } }), "E3 unchanged preview");
      const input = { project: fixture.project, planId: preview.id, expectedFingerprint: preview.fingerprint, mutationId: e3MutationId("unchanged-artifact"), confirm: true as const };
      e3Data(await executeRevert(input), "E3 unchanged restore");
      expect(fs.readFileSync(file)).toEqual(fixture.startBytes);
      expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs);
      expect(fs.existsSync(path.join(fixture.base, e3TEST_ARTIFACT))).toBe(false);
      fs.writeFileSync(file, "external after completed restore\n");
      const replay = await executeRevert(input);
      expect(replay).toMatchObject({ ok: false, code: "RECOVERY_PENDING", details: { effect: "partial" } });
      expect(fs.readFileSync(file, "utf8")).toBe("external after completed restore\n");
    });
  });
});

describe("unit_version_recovery | E3 layer reopen", () => {
  it.each(["prd", "fsd", "tdd"] as const)("reopening %s from generated TDD-confirm preserves working bytes and invalidates real downstream tokens", { timeout: 150_000 }, async (layer) => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture();
      await e3ConfirmDesign(fixture);
      const delivery = await e3Prepare(fixture.project);
      await e3WriteAndComplete(fixture.project, delivery, "export const value = 'reopen';\n");
      const docs = treeDigest(path.join(fixture.base, "project-docs", "versions", e3VERSION));
      const artifact = fs.readFileSync(path.join(fixture.base, e3IMPL_ARTIFACT));
      const result = e3Data(await reopenLayer({ project: fixture.project, layer, mutationId: e3MutationId(`reopen-${layer}`) }), "E3 layer reopen after generation");
      expect(result.phase).toBe(`${layer}-creating`);
      expectSameDigest(docs, treeDigest(path.join(fixture.base, "project-docs", "versions", e3VERSION)));
      expect(fs.readFileSync(path.join(fixture.base, e3IMPL_ARTIFACT))).toEqual(artifact);
      expect(await resolveGenerationToken({ project: fixture.project, generationToken: delivery.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      const records = e3Data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: e3VERSION } }), "E3 reopened generation facts");
      expect(records.deliveries).toHaveLength(1);
      expect(records.receipts).toHaveLength(1);
      expect(records.deliveries[0]?.active).toBe(false);
      expect(records.receipts[0]?.active).toBe(false);
      const metadata = e2ReadMeta(fixture.project);
      if (layer === "tdd") expect(metadata.lifecycle?.checkpoints.fsd).toBeDefined();
      if (layer !== "prd") expect(metadata.lifecycle?.checkpoints.prd).toBeDefined();
      expect(e3Data(await readVersionSnapshot({ project: fixture.project }), "E3 reopened version state").confirmationToken).toBeNull();
    });
  });
});

// Current repair regressions use the existing real codec/open/layer providers.
// No test constructs a successful lifecycle ledger or final confirmation.
async function c21WorkingPrdFixture() {
  const fixture = await e3OpenFixture({ git: false });
  const opened = e2Data(await openVersion({ project: fixture.project, version: E2_VERSION }),
    "C21 original empty open replay");
  await e3ReviewApply({ project: fixture.project, layer: "prd",
    scope: { kind: "prd", file: e3PRD_FILE }, changes: e3PrdChanges() });
  const working = e2Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: E2_VERSION } }), "C21 real working PRD");
  const batch = working.history?.batches.at(-1);
  if (batch === undefined) throw new Error("C21 real PRD apply lost its history batch");
  return { ...fixture, working, opened, batchId: batch.id };
}

/** Fail a real journal write, either before metadata application or at completion. */
async function c21FailCommitJournal(
  stage: "before" | "after",
  work: () => ReturnType<typeof commitVersion>,
): Promise<{ result: Awaited<ReturnType<typeof commitVersion>>; mutationId: string }> {
  const promises = e2MutableFs.promises;
  const originalOpen = promises.open;
  const originalRename = promises.rename;
  let mutationId: string | null = null;
  const matchingJournal = (file: string) => {
    try {
      const value = JSON.parse(fs.readFileSync(file, "utf8")) as {
        state?: string; request?: { mutationId?: string };
      };
      return value.request?.mutationId?.startsWith("version-commit-") ? value : null;
    } catch { return null; }
  };
  const openDescriptor = Object.getOwnPropertyDescriptor(promises, "open")!;
  const renameDescriptor = Object.getOwnPropertyDescriptor(promises, "rename")!;
  if (stage === "before") {
    Object.defineProperty(promises, "open", { ...openDescriptor,
      value: async (...args: Parameters<typeof originalOpen>) => {
        const file = String(args[0]);
        if (mutationId === null && path.basename(file) === ".journal.tmp") {
          const journal = matchingJournal(path.join(path.dirname(file), "journal.json"));
          if (journal?.state === "prepared" && journal.request?.mutationId !== undefined) {
            mutationId = journal.request.mutationId;
            throw e2InjectedIoError("journal-open-before-metadata");
          }
        }
        return Reflect.apply(originalOpen, promises, args);
      },
    });
  } else {
    Object.defineProperty(promises, "rename", { ...renameDescriptor,
      value: async (source: fs.PathLike, destination: fs.PathLike): Promise<void> => {
        if (mutationId === null && path.basename(String(destination)) === "journal.json") {
          const journal = matchingJournal(String(source));
          if (journal?.state === "completed" && journal.request?.mutationId !== undefined) {
            mutationId = journal.request.mutationId;
            throw e2InjectedIoError("journal-rename-after-metadata");
          }
        }
        await Reflect.apply(originalRename, promises, [source, destination]);
      },
    });
  }
  try {
    const result = await work();
    expect(mutationId, `C21 ${stage} journal fault must be exercised`).not.toBeNull();
    if (mutationId === null) throw new Error("C21 journal injection did not run");
    return { result, mutationId };
  } finally {
    Object.defineProperty(promises, "open", openDescriptor);
    Object.defineProperty(promises, "rename", renameDescriptor);
  }
}

describe("unit_version_manager | C21 read, snapshot, recovery and pending", () => {
  it("C21-03 explicit version reads ignore unrelated corrupt metadata and still reject target corruption, absence and default conflicts", { timeout: 60_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await c21WorkingPrdFixture();
      const input = { project: fixture.project, version: E2_VERSION };
      const healthy = e2Data(await readVersionSnapshot(input), "C21 explicit healthy state");
      const unrelated = path.join(fixture.project.metaRoot, "versions", "v9.9.yaml");
      fs.writeFileSync(unrelated, "version: [\n", "utf8");
      let before = treeDigest(fixture.base);
      expect(await readVersionSnapshot(input)).toEqual({ ok: true, data: healthy });
      expect(await readVersionSnapshot({ project: fixture.project }))
        .toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
      expect(await readVersionHistory({ project: fixture.project }))
        .toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
      expectSameDigest(before, treeDigest(fixture.base));
      fs.rmSync(unrelated);

      const target = path.join(fixture.project.metaRoot, "versions", `${E2_VERSION}.yaml`);
      const original = fs.readFileSync(target);
      fs.writeFileSync(target, "version: [\n", "utf8");
      before = treeDigest(fixture.base);
      expect(await readVersionSnapshot(input))
        .toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
      expectSameDigest(before, treeDigest(fixture.base));
      fs.rmSync(target);
      before = treeDigest(fixture.base);
      expect(await readVersionSnapshot(input))
        .toMatchObject({ ok: false, code: "VERSION_NOT_FOUND", details: { effect: "none" } });
      expectSameDigest(before, treeDigest(fixture.base));
      fs.writeFileSync(target, original);
      // Deliberate external conflict, never a successful second-version fixture.
      saveModel(unrelated, { ...e2ReadMeta(fixture.project), version: "v9.9" });
      before = treeDigest(fixture.base);
      expect(await readVersionSnapshot(input)).toEqual({ ok: true, data: healthy });
      expect(await readVersionSnapshot({ project: fixture.project }))
        .toMatchObject({ ok: false, code: "ACTIVE_VERSION_CONFLICT", details: { effect: "none" } });
      expectSameDigest(before, treeDigest(fixture.base));
    });
  });

  it.each(["before", "working"] as const)("C21-04 rejects %s bytes, SHA and revision tampering without metadata/checkpoint writes", { timeout: 60_000 }, async (side) => {
    await e2WithRecoveryHome(async () => {
      const fixture = await e2OpenNormalVersion();
      const proposal = e2GraphProposal(fixture.working, "add");
      const input = { project: fixture.project, version: E2_VERSION,
        before: fixture.working, working: proposal.after, layer: "prd" as const,
        expectedPhase: "empty" as const, nextPhase: "prd-creating" as const, commit: "none" as const };
      const original = treeDigest(fixture.base);
      expect(await prepareVersionProgress(input)).toMatchObject({ ok: true });
      expectSameDigest(original, treeDigest(fixture.base));
      for (const corruption of ["bytes", "sha256", "revision"] as const) {
        const candidate = structuredClone(input[side]);
        if (corruption === "revision") {
          candidate.revision = candidate.revision === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64);
        } else {
          const entry = candidate.storage.entries.find((item) => item.state === "loaded" && item.bytes.length > 0);
          if (entry === undefined || entry.state !== "loaded") throw new Error("C21 fixture has no raw storage bytes");
          if (corruption === "bytes") entry.bytes[0] = (entry.bytes[0] ?? 0) ^ 1;
          else entry.sha256 = entry.sha256 === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64);
        }
        const result = await prepareVersionProgress({ ...input, [side]: candidate });
        expect(result, `${side}.${corruption}`).toMatchObject({ ok: false, code: "SOURCE_INVALID",
          details: { effect: "none", recoveryId: null } });
        expectSameDigest(original, treeDigest(fixture.base));
      }
      await e2ApplyGraphProposal({ fixture, before: fixture.working, proposal, expectedPhase: "empty" });
      const beforeStale = treeDigest(fixture.base);
      expect(await prepareVersionProgress(input)).toMatchObject({ ok: false, code: "STALE_INPUT",
        details: { effect: "none" } });
      expectSameDigest(beforeStale, treeDigest(fixture.base));
    });
  });

  it.each(["before", "after"] as const)("C21-05 recovers the same standalone Plan after metadata-%s journal failure and preserves second-empty semantics", { timeout: 90_000 }, async (stage) => {
    await e3WithEnvironment(async () => {
      const fixture = await c21WorkingPrdFixture();
      const request = { project: fixture.project, version: E2_VERSION };
      const metadata = path.join(fixture.project.metaRoot, "versions", `${E2_VERSION}.yaml`);
      const before = fs.readFileSync(metadata);
      const failed = await c21FailCommitJournal(stage, () => commitVersion(request));
      expect(failed.result).toMatchObject({ ok: false, code: "WRITE_FAILED", details: { effect: "partial" } });
      if (failed.result.ok || !failed.result.details?.recoveryId) throw new Error("C21 partial commit lost its recovery ID");
      const recoveryId = failed.result.details.recoveryId;
      const original = e2Data(await readMutation({ project: fixture.project, recoveryId }), "C21 original commit Plan");
      if (original === null) throw new Error("C21 original commit Plan is absent");
      expect(original.canResume).toBe(true);
      expect(original.plan.input.mutationId).toBe(failed.mutationId);
      expect(original.plan.input.intent.purpose).toBe("version.commit");
      const afterFault = fs.readFileSync(metadata);
      if (stage === "before") expect(afterFault).toEqual(before);
      else expect(afterFault).not.toEqual(before);
      const retried = e2Data(await commitVersion(request), "C21 resume original standalone commit");
      expect(retried).toEqual({ committed: [e3PRD_ROOT, e3PRD_REQ], changes: [fixture.batchId] });
      const completed = e2Data(await readMutation({ project: fixture.project, recoveryId }), "C21 completed original Plan");
      expect(completed).toMatchObject({ state: "completed", plan: {
        fingerprint: original.plan.fingerprint, input: { mutationId: failed.mutationId }, storage: { recoveryId },
      } });
      expect(completed?.plan.input.fileSets).toEqual(original.plan.input.fileSets);
      expect(e2ReadMeta(fixture.project).phase).toBe("prd-creating");
      expect(e2ReadMeta(fixture.project).lifecycle?.checkpoints.prd).toBeUndefined();
      expect(await commitVersion(request)).toMatchObject({ ok: false, code: "COMMIT_EMPTY", details: { effect: "none" } });
      if (stage === "after") expect(fs.readFileSync(metadata)).toEqual(afterFault);
    });
  });

  it("C21-05 retains the original recovery ID and third-party metadata bytes", { timeout: 90_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await c21WorkingPrdFixture();
      const request = { project: fixture.project, version: E2_VERSION };
      const failed = await c21FailCommitJournal("after", () => commitVersion(request));
      if (failed.result.ok || !failed.result.details?.recoveryId) throw new Error("C21 fault was not partial");
      const recoveryId = failed.result.details.recoveryId;
      const original = e2Data(await readMutation({ project: fixture.project, recoveryId }), "C21 drift original Plan");
      const metadata = path.join(fixture.project.metaRoot, "versions", `${E2_VERSION}.yaml`);
      saveModel(metadata, { ...e2ReadMeta(fixture.project), title: "third-party metadata change" });
      const bytes = fs.readFileSync(metadata);
      expect(await commitVersion(request)).toMatchObject({ ok: false, code: "RECOVERY_PENDING",
        details: { effect: "partial", recoveryId } });
      expect(fs.readFileSync(metadata)).toEqual(bytes);
      expect(e2Data(await readMutation({ project: fixture.project, recoveryId }), "C21 preserved drift Plan")?.plan.fingerprint)
        .toBe(original?.plan.fingerprint);
    });
  });

  it("C21-05 a legitimately discarded same-number instance receives a different standalone commit identity", { timeout: 150_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await c21WorkingPrdFixture();
      const input = { project: fixture.project, version: E2_VERSION };
      const firstStart = e2Data(await readVersionArtifacts({ ...input, checkpoint: "version-start" }),
        "C21 first creation identity");
      const first = await c21FailCommitJournal("after", () => commitVersion(input));
      if (first.result.ok || !first.result.details?.recoveryId) throw new Error("C21 first commit fault missing");
      e2Data(await commitVersion(input), "C21 finish first instance commit");
      const discard = e2Data(await planRevert({ project: fixture.project,
        target: { kind: "discard", version: E2_VERSION } }), "C21 legitimate first instance discard plan");
      e2Data(await executeRevert({ project: fixture.project, planId: discard.id,
        expectedFingerprint: discard.fingerprint, mutationId: e3MutationId("c21-instance-discard"),
        confirm: true }), "C21 legitimate first instance discard");
      expect(await readVersionSnapshot({ project: fixture.project }))
        .toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
      e2Data(await openVersion(input), "C21 open same-number successor");
      const secondStart = e2Data(await readVersionArtifacts({ ...input, checkpoint: "version-start" }),
        "C21 successor creation identity");
      expect(secondStart.creationMutationId).not.toBe(firstStart.creationMutationId);
      await e3ReviewApply({ project: fixture.project, layer: "prd",
        scope: { kind: "prd", file: e3PRD_FILE }, changes: e3PrdChanges() });
      const second = await c21FailCommitJournal("after", () => commitVersion(input));
      if (second.result.ok || !second.result.details?.recoveryId) throw new Error("C21 successor commit fault missing");
      expect(second.mutationId).not.toBe(first.mutationId);
      expect(second.result.details.recoveryId).not.toBe(first.result.details.recoveryId);
      e2Data(await commitVersion(input), "C21 finish successor commit");
      expect(e2Data(await readMutation({ project: fixture.project, recoveryId: first.result.details.recoveryId }),
        "C21 preserved first instance Plan")?.state).toBe("completed");
      expect(e2Data(await readMutation({ project: fixture.project, recoveryId: second.result.details.recoveryId }),
        "C21 successor Plan")?.plan.input.mutationId).toBe(second.mutationId);
    });
  });

  it("C21 frozen empty open replay stays independent of subsequent real PRD pending state", { timeout: 60_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await c21WorkingPrdFixture();
      const input = { project: fixture.project, version: E2_VERSION };
      const current = e2Data(await readVersionSnapshot(input), "C21 current real PRD state");
      expect(current.phase).toBe("prd-creating");
      expect(current.pending.length).toBeGreaterThan(0);
      const before = treeDigest(fixture.base);
      expect(await openVersion(input)).toEqual({ ok: true, data: fixture.opened });
      expect(fixture.opened).toMatchObject({ phase: "empty", pending: [], chunkStates: [] });
      expectSameDigest(before, treeDigest(fixture.base));
    });
  });

  it("C21 pending projection uses true layer obligations while frozen open replay stays at its original start", { timeout: 120_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture({ git: false });
      const input = { project: fixture.project, version: E2_VERSION };
      const original = e2Data(await openVersion(input), "C21 frozen empty result");
      await e3ConfirmDesign(fixture);
      const reopened = e2Data(await reopenLayer({ project: fixture.project, layer: "prd",
        mutationId: e3MutationId("c21-prd-reopen") }), "C21 real upstream reopen");
      expect(reopened.phase).toBe("prd-creating");
      const before = treeDigest(fixture.base);
      const impacts = e2Data(await readPendingLayerImpacts(input), "C21 canonical pending");
      expect(impacts.length).toBeGreaterThan(0);
      expect(impacts.map((issue) => issue.chunk)).toEqual(expect.arrayContaining([e3FSD_RESP, e3IMPL_ROOT]));
      const state = e2Data(await readVersionSnapshot(input), "C21 true current pending state");
      expect(state.pending.filter((issue) => issue.code === "IMPACT_PENDING")).toEqual(impacts);
      expect(state.phase).toBe("prd-creating");
      expect(state.confirmationToken).toBeNull();
      expect(await openVersion(input)).toEqual({ ok: true, data: original });
      expect(original).toMatchObject({ phase: "empty", chunkStates: [] });
      expect(original.pending.filter((issue) => issue.code === "IMPACT_PENDING")).toEqual([]);
      expectSameDigest(before, treeDigest(fixture.base));
    });
  });
});
