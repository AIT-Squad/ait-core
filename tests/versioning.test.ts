// [TDD]-versioning_tests v0.45 — 真实版本生命周期、当前业务事实、分层 TEST、双仓绑定与主动回退。
// legacy-v019 兼容回归与 spec-evolution/1 使用各自真实入口；不构造恢复 Plan 或检查点。
// 每个用例只在独立临时项目中建立业务状态；实际 TEST 由 AIT 验收入口运行。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
import { loadConfig, writeLocalConfig } from "../src/foundation/config.js";
import {
  ChangeRecordSchema,
  hashMutation,
  hashSnapshot,
  hashStorage,
  encodeIndexedGraph,
  materializeSpecStorage,
  SpecGraphSchema,
  SpecsChangeHistorySchema,
  VersionMetaSchema,
  type ChangeRecord,
  type LayerLifecycleState,
  type Specs,
  type VersionMeta,
} from "../src/doc-model/schemas.js";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import type * as Protocol from "../src/protocol/types.js";
import { IndexManager } from "../src/indexing/index-manager.js";
import { NewModelManager, applyLayerDecision, confirmLayer, reviewLayer, reopenLayer, readPendingLayerImpacts, readLayerLifecycleView } from "../src/new-model/model-manager.js";
import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import { prepareGeneration, completeGeneration } from "../src/versioning/generation.js";
import { planRevert, executeRevert } from "../src/versioning/recovery.js";
import {
  VersionManager,
  commitVersion,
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
  prepareLayerSource,
  readLayerSource,
  listLayerSourcePaths,
  prepareVersionProgress,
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
import * as E3Project from "../src/init/repository-history.js";
import { prepareDelivery, type DeliveryPointer } from "../src/orchestration/context-delivery.js";
import { registerGenerationReceipt } from "../src/orchestration/generation-receipts.js";
import { readGenerationRecords, readVersionArtifacts, resolveGenerationToken, readMigrationArtifactSource, type Delivery } from "../src/orchestration/generation-receipts.js";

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
      // 同一个 D 保存短标签及代码绑定，不回填 D 自身的 SHA。
      const meta = readMeta(root, V);
      expect(meta.phase).toBe("merged");
      expect(meta.merged_at).not.toBe(null);
      expect(meta.docs_commit).toBeNull();
      expect(meta.code_result).toBe(confirm.code_result);
      // revert_anchor：docs_ref 为版本锚点标签，code_result 与绑定一致
      expect(meta.revert_anchor).toEqual({
        docs_ref: V,
        code_result: meta.code_result ?? null,
      });
      // 短标签指向唯一文档提交。
      expect(merge.tag_created).toBe(true);
      expect(
        git(root.root, ["rev-parse", "--verify", `refs/tags/${V}`]),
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
    "未 confirm → CONFIRMATION_REQUIRED；计划已过期 → CONFIRMATION_STALE，均在写入前拒绝",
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
      const { root } = makeEnv();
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
      expect(readMeta(root, V).docs_commit).toBeNull();
      expect(git(root.root, ["rev-parse", `refs/tags/${V}`])).toBe(
        merge.commit,
      );
      // 后续提交使 docs 仓偏离锚点（保持 clean 以便 reset 后校验）
      fs.writeFileSync(
        path.join(root.root, "post-merge-docs.txt"),
        "docs 后续\n",
      );
      gitCommitAll(root.root, "post-merge docs");

      const res = await vm.versionRevert(V, { confirm: true });
      expect(res.mode).toBe("merged");
      // 从短标签恢复目标版本自身的完整 D。
      expect(res.docs_anchor).toBe(merge.commit);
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
    "旧格式 merged 历史：旧标签缺失时按保存的 docs_commit SHA 兜底",
    { timeout: T },
    async () => {
      const { root } = makeEnv();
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
// 显式旧格式夹具保留 SHA/backfill 兼容。当前 merge 的单 D/短标签在前组验证。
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

  it(
    "已合入但缺 docs_commit → skipped(no_docs_commit)；无 anchor → skipped(no_anchor)",
    { timeout: T },
    async () => {
      // 缺 docs_commit：anchor 在册、标签已删，才轮到 no_docs_commit 判定
      {
        const { root } = makeEnv();
        const { vm, merge } = await advanceToMerged(root);
        seedLegacyMergedBinding(root, V, merge.commit!);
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
      const { vm, merge } = await advanceToMerged(root);
      seedLegacyMergedBinding(root, V, merge.commit!);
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

function versioningEntrypoint(): Parameters<typeof initializeProject>[0]["entrypoint"] {
  const manifest = JSON.parse(fs.readFileSync(path.join(e4OriginalRoot, "package.json"), "utf8")) as { bin: { ait: string } };
  return { nodePath: process.execPath, binPath: path.resolve(e4OriginalRoot, manifest.bin.ait) };
}

async function e2InitializeHistoricalGraphOne(): Promise<E2ProjectFixture> {
  const base = mkTmp();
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

async function e3MigrationAtTdd() {
  const { root, project } = await e2LegacyMigrationFixture({ artifact: true });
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

async function e3MigrationArtifactDesign(action: "reuse" | "regenerate", extraContent = "") {
  const fixture = await e3MigrationAtTdd();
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


describe("unit_version_manager | v030_storage_reuse", () => {
  it("confirms complete migration reuse with larger ordinary design/history bytes and rejects unequal or falsely fingerprinted storage", { timeout: 240_000 }, async () => {
    await e3WithEnvironment(async () => {
      const extraContent = "v030 ordinary content Ω：完整保留本轮文件设计及历史原字节。\n".repeat(1024);
      const fixture = await e3MigrationArtifactDesign("reuse", extraContent);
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

      // These proposals reuse the before/after pair produced by real confirm.
      // The stored phase is already confirmed: a storage rejection must happen
      // before the later phase guard, rather than passing with a stale proposal.
      const propose = (candidate: Specs.MutationSnapshot) => prepareVersionProgress({ project,
        version: e3VERSION, before, working: candidate, layer: "tdd",
        expectedPhase: "tdd-creating", nextPhase: "tdd-confirm", commit: "pending" });
      const unchanged = treeDigest(fixture.root.root, [".git"]);
      const validStorage = e4Failure(await propose(working), "PHASE_NOT_OPEN");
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


describe("unit_generation_coordinator | E3 replacement identity", () => {
  it("births the different-ID target before discussing source replacement and real zero-Receipt reuse", { timeout: 240_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3MigrationArtifactDesign("reuse");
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
    await e3WithEnvironment(async () => {
      const { root, project } = await e2LegacyMigrationFixture({ artifact: true });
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
      expect((await snapshot()).semantic.migration?.artifactStates.filter((entry) => entry.sourcePath === "src/demo.ts")).toEqual([expect.objectContaining({ sourcePath: "src/demo.ts", action: "retire", status: "verified", currentSha256: null })]);
      const specsBeforeRestore = await snapshot();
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


/** 只读消费真实 merge 已创建的 D/C/短标签，不再创建同名标签或额外文档提交。 */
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
    await vm.versionConfirm(version);
    await versionMerge(root, version);
    bindings.set(version, e3ReadMergedBinding(root, version));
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
async function e4OpenFixture(hostGit = true): Promise<E4Fixture> {
  const fixture = await e2InitializeHistoricalGraphOne();
  expect(isOutsideDirectory(e4OriginalRoot, fixture.base)).toBe(true);
  const root: ProjectRoot = { cwd: fixture.base, root: path.join(fixture.base, "project-docs"),
    docs: fixture.project.docsRoot, meta: fixture.project.metaRoot };
  fs.mkdirSync(path.join(fixture.base, "src"), { recursive: true });
  const startBytes = Buffer.from("module.exports = { value: 'version-start' };\r\n");
  fs.writeFileSync(path.join(fixture.base, e4IMPL_ARTIFACT), startBytes);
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

async function e4Ready(hostGit = true): Promise<{ fixture: E4Fixture; plan: E4Acceptance.Plan }> {
  const fixture = await e4OpenFixture(hostGit);
  await e4Design(fixture); await e4Generate(fixture);
  const plan = await e4Configure(fixture); const outcome = await e4Run(fixture, plan);
  expect(outcome.passed, JSON.stringify(outcome.issues)).toBe(true);
  expect(outcome.exitCode).toBe(0);
  return { fixture, plan };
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
function e4SiblingModuleCoverage(boundary: E4SiblingBoundary, boundaries: E4SiblingBoundary[],
  unitTargets: string[]): Specs.TestCoverage {
  return { test: boundary.test, kind: "module", subjects: boundary.responsibilities,
    testTdds: [boundary.testFile],
    childTests: boundaries.filter((entry) => boundary.responsibilities.includes(entry.parent)).map((entry) => entry.test),
    unitTargets, requiredRuns: [{ id: "e4_sibling_module_" + boundary.name,
      testTdd: boundary.testFile, scenario: boundary.testRoot + ":TEST" }] };
}
function e4SiblingTestBirth(boundary: E4SiblingBoundary, boundaries: E4SiblingBoundary[]): Specs.ChangeSet {
  const graph = e3EmptyGraph();
  graph.nodes.set.push(e3Node(boundary.testRoot, boundary.testFile, "tdd", null, "root"),
    e3Node(boundary.testRoot + ":TEST", boundary.testFile, "tdd", boundary.testRoot, "test"));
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
  const graph = e3EmptyGraph();
  graph.nodes.set.push(e3Node(implementation.root, implementation.file, "tdd", null, "root"),
    e3Node(implementation.unit, implementation.file, "tdd", implementation.root, "test"));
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
  await e4ReviewApply(fixture.project, layer, scope, { graph: e3EmptyGraph(),
    decisions: document.chunks.flatMap((range): Specs.Decision[] => {
      const note = append.get(range.id);
      if (note === undefined) return [];
      const chunk = snapshot.semantic.chunks.find((entry) => entry.id === range.id);
      if (chunk === undefined) throw new Error("Sibling modification lost its actual chunk " + range.id);
      return [{ id: range.id, action: "modify", before: { file: document.file, documentSha256: document.sha256, range },
        content: chunk.content + "\n" + note + "\n",
        reason: "Apply the actual beta-only requirement and its downstream contract change" }];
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
describe("module_versioning_versioning_tests | E4 normal reuse unrelated sibling module", () => {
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
  let firstPlan: E4Acceptance.Plan;
  let firstExecution: E4Acceptance.Outcome;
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
  beforeEach(() => stage("sibling first actual independent root alpha beta acceptance", async () => {
    firstPlan = await e4SiblingConfigure(fixture);
    firstExecution = await e4Run(fixture, firstPlan);
    e4ExpectFullPass(firstPlan, firstExecution);
    const events = fs.readFileSync(path.join(fixture.base, "e4-process-events.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { runId: string; pid: number; nonce: string; cwd: string });
    expect(events.map((entry) => entry.runId).sort()).toEqual(firstPlan.runs.map((entry) => entry.id).sort());
    expect(new Set(events.map((entry) => entry.nonce)).size).toBe(8);
    expect(events.every((entry) => entry.pid !== process.pid && entry.cwd === fixture.base)).toBe(true);
  }), 300_000);
  beforeEach(() => stage("sibling first actual final confirmation after all eight runs", async () => {
    const events = e4ReadEvents(fixture);
    firstConfirmation = await e4Confirm(fixture, "e4-sibling-first-confirm");
    e4ExpectFullPass(firstPlan, firstConfirmation.acceptance, firstExecution.evidence);
    e4ExpectProcesses(fixture, events, firstPlan);
  }), 600_000);
  beforeEach(() => stage("sibling first actual D and immutable five-artifact baseline", async () => {
    const events = e4ReadEvents(fixture);
    merged = e4Data(await mergeVersion({ project: fixture.project,
      version: e3VERSION, accepted: true, confirmationToken: firstConfirmation.confirmationToken }), "single-root actual first merge");
    expect(e4ReadEvents(fixture)).toEqual(events);
    expect(git(fixture.root.root, ["rev-parse", "refs/tags/" + e3VERSION])).toBe(merged.binding.docsCommit);
    firstMetadata = fs.readFileSync(metaPathOf(fixture.root, e3VERSION));
    firstHistory = treeDigest(path.join(fixture.project.metaRoot, "evidence", e3VERSION));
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
      changes: { decisions: [], graph: e3EmptyGraph() } }), "consume only the newly covered implementation source");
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
      const earlierEvents = e4ReadEvents(fixture);
      const independent = await e4Run(fixture, plan);
      e4ExpectProcesses(fixture, earlierEvents, plan);
      e4ExpectFullPass(plan, independent, firstConfirmation.acceptance.evidence);
      const events = e4ReadEvents(fixture);
      const confirmed = await e4Confirm(fixture, "second requirement", second);
      e4ExpectFullPass(plan, confirmed.acceptance, independent.evidence);
      e4ExpectProcesses(fixture, events, plan);
      const beforeMerge = e4ReadEvents(fixture);
      const result = e4Data(await mergeVersion({ project: fixture.project, version: second, accepted: true,
        confirmationToken: confirmed.confirmationToken }), "actual changed second merge");
      expect(e4ReadEvents(fixture)).toEqual(beforeMerge);
      expect(result.merged).toBe(true);
      expect(result.binding.hostCommit).not.toBe(merged.binding.hostCommit);
      expect(git(fixture.root.root, ["rev-parse", "refs/tags/" + second])).toBe(result.binding.docsCommit);
      expect(fs.readFileSync(rootPath)).toEqual(rootOriginal.bytes);
      expect(fs.statSync(rootPath).mode & 0o7777).toBe(rootOriginal.mode);
      expect(fs.readFileSync(betaPath, "utf8")).toBe(revisedImplementation);
      expect(fs.readFileSync(path.join(fixture.base, beta.testArtifact), "utf8")).toBe(betaTestProgram);
      expect(fs.readFileSync(metaPathOf(fixture.root, e3VERSION))).toEqual(firstMetadata);
      expectSameDigest(firstHistory, treeDigest(path.join(fixture.project.metaRoot, "evidence", e3VERSION)));
      const promoted = e4Data(await readMutationSnapshot({ project: fixture.project,
        version: { kind: "baseline" } }), "latest second promoted baseline");
      const betaDesign = promoted.semantic.chunks.find((entry) => entry.id === beta.implementation!.root);
      expect(betaDesign?.content).toContain("Beta 的实现须落实本次局部需求");
      const mergedHistory = treeDigest(path.join(fixture.project.metaRoot, "spec-history"));
      const third = "v1.2";
      expect(e4Data(await openVersion({ project: fixture.project, version: third }), "third normal open"))
        .toMatchObject({ basedOn: second, phase: "empty", binding: { codeBase: result.binding.hostCommit } });
      await e4ExpectFreshBaselineRound(fixture.project, third, promoted);
      const thirdSource = e4Data(await readLayerLifecycleState({ project: fixture.project, version: third }), "latest baseline before next analysis");
      expect(thirdSource.state.base.semantic.chunks.find((entry) => entry.id === beta.implementation!.root)?.content).toBe(betaDesign?.content);
      expect(thirdSource.state.base.semantic.documents.find(({ file }) => file === beta.testFile)?.content)
        .toBe(promoted.semantic.documents.find(({ file }) => file === beta.testFile)?.content);
      expect(thirdSource.state.base.semantic.documents.find(({ file }) => file === root.testFile)?.content)
        .toBe(firstSnapshot.semantic.documents.find(({ file }) => file === root.testFile)?.content);
      expectSameDigest(mergedHistory, treeDigest(path.join(fixture.project.metaRoot, "spec-history")));
      expect(fs.readFileSync(metaPathOf(fixture.root, e3VERSION))).toEqual(firstMetadata);
    });
  });
});



describe("unit_generation_coordinator | E4 unchanged first completion", () => {
  const stage = e4PreparedEnvironment();
  let fixture: E4Fixture;
  let delivery: Awaited<ReturnType<typeof e4Prepare>>;
  beforeEach(() => stage("unchanged first completion real open and confirmed complete design", async () => {
    fixture = await e4OpenFixture();
    await e4Design(fixture);
  }), 300_000);
  beforeEach(() => stage("unchanged first completion actual new delivery without artifact writes", async () => {
    delivery = await e4Prepare(fixture.project);
    expect(delivery.record.target).toBe(e4IMPL_ARTIFACT);
    expect(fs.readFileSync(path.join(fixture.base, e4IMPL_ARTIFACT))).toEqual(fixture.startBytes);
  }), 300_000);
  it("records and verifies the first write receipt for the loaded target's original bytes",
    { timeout: 180_000 }, async () => {
      await stage("unchanged first completion records the actual write and verifies its receipt", async () => {
        const { project } = fixture;
        const version = { kind: "version", id: e3VERSION } as const;
        const target = path.join(fixture.base, e4IMPL_ARTIFACT);
        const bytes = fs.readFileSync(target), mode = fs.statSync(target).mode & 0o7777;
        const sha256 = e3Sha256(bytes);
        expect(bytes).toEqual(fixture.startBytes);
        expect(delivery.record.beforeArtifactSha256).toBe(sha256);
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
});


/** Encode the read-only wire shape with the normal JSON file framing. */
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

describe("unit_version_manager | current lifecycle and ordinary state", () => {
  it("binds two PRD confirmations to individual FSD targets and releases a consumer only after its provider is accepted", { timeout: 180_000 }, async () => {
    await e4WithEnvironment(async () => {
      const fixture = await e4OpenFixture(false);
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

  it("selects the real active version and rejects open conflicts without decoding a merged plan payload, while fully validating selected metadata", { timeout: 180_000 }, async () => {
    await e3WithEnvironment(async () => {
      const { root } = makeEnv();
      const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
      writeRepositories(root.cwd, { hostUrl: root.cwd, docsUrl: root.root, hostBranch: "main", docsBranch: "main" });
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
    await e3WithEnvironment(async () => {
      const originalId = "[PRD]-demo", capturedSummary = "原索引摘要 Ω：完整承接旧产品边界";
      const { root, project } = await e2LegacyMigrationFixture({ indexOnlySummary: capturedSummary });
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
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture({ git: false });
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
    await e3WithEnvironment(async () => {
      const { project, base } = await e3OpenFixture({ git: false });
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
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture({ git: false }), project = fixture.project;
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
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture({ git: false }), project = fixture.project;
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
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture({ git: false }), project = fixture.project;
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
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture({ git: false }), project = fixture.project;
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

const e48UnitArtifact = "tests/e4_engine.unit.test.cjs";
const e48Owners = [
  { owner: e3IMPL_ROOT, ownerFile: e3IMPL_FILE, target: e4IMPL_ARTIFACT },
  { owner: e3IMPL_TEST, ownerFile: e3IMPL_FILE, target: e48UnitArtifact },
  { owner: e3FSD_TEST, ownerFile: e3FSD_FILE, target: e4TEST_ARTIFACT },
] as const;
const e48FsdScope = { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT } as const;
const e48TddScope = { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP } as const;
const e48PrdScope = { kind: "prd", file: e3PRD_FILE } as const;
const e48ParentClause = "The engine must return 5 when sum receives 2 and 3.";
const e48ChildClause = (result: number) => `This file implements sum(2, 3) as ${result}.`;

function e48ModuleCoverage(unitTargets: string[]): Specs.TestCoverage {
  return { test: e3FSD_TEST, kind: "module", subjects: [e3FSD_RESP], testTdds: [], childTests: [], unitTargets,
    requiredRuns: [{ id: "module_generation", scenario: null }, { id: "quality_generation_test", scenario: null }] };
}

function e48FsdBirth(): Specs.ChangeSet {
  const changes = e3FsdChanges();
  changes.graph.add = [{ src: e3PRD_ROOT, dst: e3FSD_ROOT, rel: "derives" }];
  changes.graph.artifactBindings.set = [{ owner: e3FSD_TEST, target: e4TEST_ARTIFACT }];
  changes.graph.testCoverage.set = [e48ModuleCoverage([])];
  for (const decision of changes.decisions) {
    if (decision.action !== "add") continue;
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
      requiredRuns: [{ id: "unit_generation_impl", scenario: null }] },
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
  const current = await e48Snapshot(project, { kind: "version", id: version });
  const records = e4Data(await readInterfaceReviewRecords({ project, version }), "direct graph interface reviews");
  const review = e4Data(buildInterfaceReviewContext({ snapshot: current, existing: records.records }), "direct FSD contract");
  expect(e4Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(review) }),
    "confirm unchanged FSD clauses and current test coverage").phase).toBe("fsd-confirm");
}

async function e48WriteArtifacts(project: Protocol.ProjectContext, version: string) {
  const completed = [];
  for (const identity of e48Owners) {
    const result = e4Data(await prepareGeneration({ project, version, owner: identity.owner, output: "memory" }),
      "prepare by the actual artifact owner " + identity.owner);
    if (result.mode !== "prepare" || result.delivery.output !== "memory") throw new Error("Expected a full memory delivery for " + identity.owner);
    const { delivery } = result;
    expect(delivery.record).toMatchObject({ ...identity, version: { kind: "version", id: version }, artifactAction: "write" });
    expect(delivery.content).toContain(`<!-- @id:${identity.owner} -->`);
    if (identity.owner === e3IMPL_TEST) {
      expect(delivery.content).toContain(`<!-- @id:${e3IMPL_ROOT} -->`);
      expect(delivery.content).toContain("## Current tested artifact");
      expect(delivery.content).toContain(`"tested_file": "${e4IMPL_ARTIFACT}"`);
      expect(delivery.content).toContain(e4Implementation);
      expect(delivery.content).toContain(`"target_file": "${e48UnitArtifact}"`);
    }
    if (identity.owner === e3FSD_TEST) {
      expect(delivery.content).toContain(`<!-- @id:${e3FSD_ROOT} -->`);
      expect(delivery.content).toContain(e48ParentClause);
    }
    if (identity.owner !== e3IMPL_ROOT) expect(delivery.record.tdd).toBeUndefined();
    const runs = identity.owner === e3IMPL_TEST ? ["unit_generation_impl"] : ["module_generation", "quality_generation_test"];
    const program = identity.owner === e3IMPL_ROOT ? e4Implementation + "// /2 managed implementation\n" :
      e4TestProgram.replace("const runId = process.argv[3];",
        `const runId = process.argv[3];\nassert.ok(${JSON.stringify(runs)}.includes(runId), 'run belongs to this TEST');`);
    const receipt = await e4WriteReceipt(project, delivery, program);
    expect(receipt).toMatchObject({ ...identity, deliveryId: delivery.record.id, artifactAction: "write", active: true });
    completed.push({ ...identity, receipt, token: delivery.token, bytes: Buffer.from(program) });
  }
  const records = e4Data(await readGenerationRecords({ project, version: { kind: "version", id: version } }), "verify all three direct owners");
  expect(records.check).toMatchObject({ passed: true, issues: [] });
  expect(records.receipts.filter(({ active }) => active)).toHaveLength(e48Owners.length);
  expect(records.receipts.filter(({ active }) => active)).toEqual(expect.arrayContaining(completed.map(({ receipt }) => receipt)));
  return completed;
}

function e48MigrationDispositions(source: NonNullable<Specs.Snapshot["migration"]>, layer: Protocol.Layer): E3MigrationChange {
  return { protocol: "spec-migration/1", chunks: source.sourceChunks.filter((entry) => entry.layer === layer).map((entry) => ({
    source_id: entry.id, before_hash: entry.source.sha256, action: "replace",
    target_ids: entry.file === e3TEST_FILE ? [e3FSD_TEST, e3IMPL_TEST] : [entry.id],
    reason: "Carry forward the original responsibility and the actual tests under direct file ownership.",
  })), artifacts: [], auxiliary_files: [] };
}

describe("unit_version_recovery | explicit artifacts discard and layer reopen", () => {
  it("restores only selected original artifact bytes, deletes a selected new file and keeps the confirmed design", { timeout: 180_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture({ git: false });
      await e3ConfirmDesign(fixture);
      const implementation = await e3Prepare(fixture.project);
      const originals = e3Data(await readVersionArtifacts({ project: fixture.project, version: e3VERSION }), "selected originals");
      expect(originals.entries.map((entry) => entry.target)).toEqual([e3IMPL_ARTIFACT]);
      await e3WriteAndComplete(fixture.project, implementation, "export const value = 'first';\n");
      await e3WriteAndComplete(fixture.project, await e3Prepare(fixture.project), "export const value = 'second';\n");
      const test = await e3Prepare(fixture.project, e3TEST_FILE);
      await e3WriteAndComplete(fixture.project, test, "export const generatedTest = true;\n");
      const outside = path.join(fixture.base, "user-outside.bin"), outsideBytes = Buffer.from([0, 255, 7]);
      fs.writeFileSync(outside, outsideBytes);
      const before = e3Data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: e3VERSION } }), "confirmed source");
      const currentFile = path.join(fixture.project.metaRoot, "spec-lifecycle", e3VERSION + ".json");
      const baseFile = path.join(fixture.project.metaRoot, "spec-lifecycle", e3VERSION + ".base.json");
      const currentBytes = fs.readFileSync(currentFile);
      expect(fs.existsSync(baseFile)).toBe(false);
      const target = { kind: "artifacts" as const, version: e3VERSION, tdds: [e3IMPL_FILE, e3TEST_FILE] };
      const beforePreview = treeDigest(fixture.base);
      const preview = e3Data(await planRevert({ project: fixture.project, target }), "artifact preview");
      expectSameDigest(beforePreview, treeDigest(fixture.base));
      expect(preview).toMatchObject({ target, preserveSpecs: true, binding: null, repositories: [] });
      expect(preview.files).toEqual(expect.arrayContaining([e3IMPL_ARTIFACT, e3TEST_ARTIFACT]));
      expect(preview.files).not.toContain("user-outside.bin");
      expect(await executeRevert({ project: fixture.project, target, expectedFingerprint: "0".repeat(64), confirm: true }))
        .toMatchObject({ ok: false, code: "STALE_INPUT" });
      const result = e3Data(await executeRevert({ project: fixture.project, target,
        expectedFingerprint: preview.fingerprint, confirm: true }), "artifact revert");
      expect(result).toMatchObject({ kind: "artifacts", restoredVersion: e3VERSION, phase: "tdd-confirm", remoteChanged: false });
      expect(fs.readFileSync(path.join(fixture.base, e3IMPL_ARTIFACT))).toEqual(fixture.startBytes);
      expect(fs.existsSync(path.join(fixture.base, e3TEST_ARTIFACT))).toBe(false);
      expect(fs.readFileSync(outside)).toEqual(outsideBytes);
      expect(e3Data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: e3VERSION } }), "preserved source").semantic).toEqual(before.semantic);
      expect(fs.readFileSync(currentFile)).toEqual(currentBytes);
      expect(fs.existsSync(baseFile)).toBe(false);
      expect(await resolveGenerationToken({ project: fixture.project, generationToken: implementation.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      const records = e3Data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: e3VERSION } }), "invalidated generation");
      expect(records.deliveries.every((entry) => !entry.active)).toBe(true);
      expect(records.receipts.every((entry) => !entry.active)).toBe(true);
      expect(await planRevert({ project: fixture.project, target: { ...target, tdds: [] } })).toMatchObject({ ok: false, code: "USAGE_ERROR" });
      expect(await planRevert({ project: fixture.project, target: { ...target, tdds: [e3IMPL_FILE, e3IMPL_FILE] } })).toMatchObject({ ok: false, code: "USAGE_ERROR" });
      expect((await e3Prepare(fixture.project)).token).not.toBe(implementation.token);
    });
  });

  it("initializes /2, corrects a child design under an unchanged confirmed clause, and restores each artifact owner separately", { timeout: 300_000 }, async () => {
    await e4WithEnvironment(async () => {
      const base = mkTmp();
      const { context: project, specificationState } = e4Data(await initializeProject({ cwd: base, name: "direct_artifacts",
        entrypoint: versioningEntrypoint() }), "initialize a fresh project");
      expect(specificationState).toBe("empty");
      const empty = await e48Snapshot(project, { kind: "baseline" });
      expect(empty).toMatchObject({ graphSchema: "ait-specgraph/2", chunks: [], edges: [], artifacts: [], testCoverage: [] });
      const version = { kind: "version", id: e3VERSION } as const;
      const implementation = path.join(base, e4IMPL_ARTIFACT);
      const original = Buffer.from("module.exports = { value: 'original' };\r\n");
      fs.mkdirSync(path.dirname(implementation), { recursive: true });
      fs.writeFileSync(implementation, original);
      const originalMode = fs.statSync(implementation).mode & 0o7777;
      const sentinel = path.join(base, "unmanaged.bin");
      const sentinelBytes = Buffer.from([0, 255, 13, 10]);
      fs.writeFileSync(sentinel, sentinelBytes);
      expect(e4Data(await openVersion({ project, version: version.id }), "open from the empty /2 baseline"))
        .toMatchObject({ phase: "empty", basedOn: null });
      expect((await e48Snapshot(project, version)).graphSchema).toBe("ait-specgraph/2");
      await e4ReviewApply(project, "prd", e48PrdScope, e3PrdChanges());
      expect(e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the real PRD").phase).toBe("prd-confirm");
      await e4ReviewApply(project, "fsd", e48FsdScope, e48FsdBirth());
      const fsd = await e48Snapshot(project, version);
      const review = e4Data(buildInterfaceReviewContext({ snapshot: fsd, existing: [] }), "initial interface review");
      e4Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(review) }), "initial FSD confirmation");
      await e4ReviewApply(project, "tdd", e48TddScope, e48TddBirth(6));
      await e48CloseFsdCoverage(project, version.id);
      const fsdConfirmations = e4Data(await readLayerConfirmations({ project, version: version.id, layer: "fsd", projection: "identities" }),
        "current effective FSD confirmations");
      expect(fsdConfirmations.at(-1)).toMatchObject({ layer: "fsd", changedChunks: [], batchIds: [] });
      const incorrectlyDesigned = await e48Snapshot(project, version);
      const child = incorrectlyDesigned.chunks.find(({ id }) => id === e3IMPL_ROOT)!;
      const document = incorrectlyDesigned.documents.find(({ file }) => file === e3IMPL_FILE)!;
      const range = document.chunks.find(({ id }) => id === child.id)!;
      const parent = incorrectlyDesigned.chunks.find(({ id }) => id === e3FSD_RESP)!;
      expect(child.content).toContain(e48ChildClause(6));
      expect(parent.content).toContain(e48ParentClause);
      const beforeCorrection = treeDigest(path.dirname(project.docsRoot), [".git"]);
      expect(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: { ...e48TddScope, parent: e3FSD_TEST } }))
        .toMatchObject({ ok: false, code: "DEPENDENCY_INVALID" });
      const correction = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: e48TddScope }),
        "open a correction with the actual confirmed parent");
      expect(correction.input.requiredDecisions).toContain(e3IMPL_ROOT);
      expect(correction.input.relations).toContainEqual({ src: e3FSD_RESP, dst: e3IMPL_ROOT, rel: "details" });
      expect(correction.input.items.some((item) => item.source.sha256 === parent.source.sha256 && item.content.includes(e48ParentClause))).toBe(true);
      expectSameDigest(beforeCorrection, treeDigest(path.dirname(project.docsRoot), [".git"]));
      const apply = (decisions: Specs.Decision[]) => applyLayerDecision({ project, layer: "tdd", request: e3REQUEST,
        contextToken: correction.contextToken, changes: { decisions, graph: e3EmptyGraph() } });
      const parentDocument = incorrectlyDesigned.documents.find(({ file }) => file === e3FSD_FILE)!;
      expect(await apply([{ id: parent.id, action: "modify", before: { file: parentDocument.file,
        documentSha256: parentDocument.sha256, range: parentDocument.chunks.find(({ id }) => id === parent.id)! },
        content: parent.content.replace(e48ParentClause, "The engine must return 6 when sum receives 2 and 3."),
        reason: "Attempt to change the parent using the child discussion." }])).toMatchObject({ ok: false });
      expectSameDigest(beforeCorrection, treeDigest(path.dirname(project.docsRoot), [".git"]));
      expect(e4Data(await apply([{ id: child.id, action: "modify", before: { file: document.file, documentSha256: document.sha256, range },
        content: child.content.replace(e48ChildClause(6), e48ChildClause(5)),
        reason: "Correct the file design to match the already confirmed engine clause." }]), "accept the actual child correction").changed)
        .toEqual([e3IMPL_ROOT]);
      const corrected = await e48Snapshot(project, version);
      expect(corrected.documents.find(({ file }) => file === e3FSD_FILE)).toEqual(incorrectlyDesigned.documents.find(({ file }) => file === e3FSD_FILE));
      expect(corrected.chunks.find(({ id }) => id === e3IMPL_ROOT)?.content).toContain(e48ChildClause(5));
      expect(corrected.edges).toEqual(incorrectlyDesigned.edges);
      expect(corrected.artifacts).toEqual(incorrectlyDesigned.artifacts);
      expect(e4Data(await readVersionSnapshot({ project }), "child correction leaves TDD open").phase).toBe("tdd-creating");
      for (const { owner } of e48Owners) {
        expect(await prepareGeneration({ project, owner })).toMatchObject({ ok: false, code: "TDD_NOT_CONFIRMED" });
      }
      await e4ReviewApply(project, "tdd", e48TddScope, { decisions: [], graph: e3EmptyGraph() });
      expect(e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the corrected design").phase).toBe("tdd-confirm");
      const files = await e48WriteArtifacts(project, version.id);
      const confirmed = await e48Snapshot(project, version);
      const activeFiles = new Map(files.map(({ target, bytes }) => [target, bytes]));
      for (const selected of [...files].reverse()) {
        const selection = { kind: "artifacts" as const, version: version.id, owners: [selected.owner] };
        const before = treeDigest(base, [".git"]);
        const preview = e4Data(await planRevert({ project, target: selection }), "preview only " + selected.owner);
        expect(preview).toMatchObject({ target: selection, preserveSpecs: true });
        expect(preview.files.filter((file) => !file.startsWith("project-docs/"))).toEqual([selected.target]);
        expectSameDigest(before, treeDigest(base, [".git"]));
        expect(e4Data(await executeRevert({ project, target: selection, expectedFingerprint: preview.fingerprint, confirm: true }),
          "restore only " + selected.owner)).toMatchObject({ phase: "tdd-confirm", restoredVersion: version.id, remoteChanged: false });
        activeFiles.delete(selected.target);
        const absolute = path.join(base, selected.target);
        if (selected.owner === e3IMPL_ROOT) {
          expect(fs.readFileSync(absolute)).toEqual(original);
          expect(fs.statSync(absolute).mode & 0o7777).toBe(originalMode);
        } else {
          expect(fs.existsSync(absolute)).toBe(false);
        }
        for (const [file, bytes] of activeFiles) expect(fs.readFileSync(path.join(base, file))).toEqual(bytes);
        expect(fs.readFileSync(sentinel)).toEqual(sentinelBytes);
        expect(await resolveGenerationToken({ project, generationToken: selected.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
        expect(await e48Snapshot(project, version)).toEqual(confirmed);
      }
    });
  });

  it("discards the working round and permits a new same-number round whose old discussion and generation tokens stay invalid", { timeout: 180_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture({ git: false }), project = fixture.project;
      const baseline = e2LoadedStorage(fixture.baseline), oldRequest = await e3ConfirmDesign(fixture);
      const delivery = await e3Prepare(project);
      await e3WriteAndComplete(project, delivery, "export const discardMe = true;\n");
      const outside = path.join(fixture.base, "user.txt"); fs.writeFileSync(outside, "keep user\n");
      const sourcePaths = e3Data(await listLayerSourcePaths({ project, version: e3VERSION }), "selected version's original sources before discard");
      expect(sourcePaths).not.toContain("project-docs/.meta/spec-lifecycle/" + e3VERSION + ".base.json");
      expect(sourcePaths.some((file) => file.includes("/changes/"))).toBe(true);
      const unrelated = [
        "project-docs/.meta/spec-lifecycle/" + e3VERSION + "/sources/user-notes.txt",
        "project-docs/.meta/spec-lifecycle/" + e3VERSION + "/documents/user-notes.txt",
        "project-docs/.meta/spec-lifecycle/v9.9/user-history.bin",
      ];
      for (const file of unrelated) {
        fs.mkdirSync(path.dirname(path.join(project.cwd, file)), { recursive: true });
        fs.writeFileSync(path.join(project.cwd, file), "unrelated original user bytes\n");
      }
      const target = { kind: "discard" as const, version: e3VERSION };
      const beforePreview = treeDigest(fixture.base);
      const preview = e3Data(await planRevert({ project, target }), "discard preview");
      expectSameDigest(beforePreview, treeDigest(fixture.base));
      expect(preview.invalidatedVersions).toEqual([e3VERSION]);
      expect(preview.files).toEqual(expect.arrayContaining(sourcePaths));
      for (const file of unrelated) expect(preview.files).not.toContain(file);
      expect(e3Data(await executeRevert({ project, target, expectedFingerprint: preview.fingerprint, confirm: true }), "discard"))
        .toMatchObject({ kind: "discard", restoredVersion: null, phase: null, remoteChanged: false });
      expect(await readVersionSnapshot({ project })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
      expect(fs.existsSync(path.join(project.metaRoot, "versions", e3VERSION + ".yaml"))).toBe(false);
      expect(fs.existsSync(path.join(project.metaRoot, "spec-lifecycle", e3VERSION + ".json"))).toBe(false);
      for (const file of sourcePaths) expect(fs.existsSync(path.join(project.cwd, file))).toBe(false);
      for (const file of unrelated) expect(fs.readFileSync(path.join(project.cwd, file), "utf8")).toBe("unrelated original user bytes\n");
      expect(e2LoadedStorage(e3Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "discard baseline"))).toEqual(baseline);
      expect(fs.readFileSync(path.join(fixture.base, e3IMPL_ARTIFACT))).toEqual(fixture.startBytes);
      expect(fs.readFileSync(outside, "utf8")).toBe("keep user\n");
      e3Data(await openVersion({ project, version: e3VERSION }), "new same-number round");
      expect(await applyLayerDecision(oldRequest)).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE" });
      expect(await resolveGenerationToken({ project, generationToken: delivery.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      await e3ConfirmDesign(fixture);
      expect((await e3Prepare(project)).token).not.toBe(delivery.token);
    });
  });

  it.each(["prd", "fsd", "tdd"] as const)("reopens %s from generated TDD confirmation while preserving bodies and invalidating downstream evidence", { timeout: 180_000 }, async (layer) => {
    await e3WithEnvironment(async () => {
      const fixture = await e3OpenFixture({ git: false }); await e3ConfirmDesign(fixture);
      const delivery = await e3Prepare(fixture.project);
      await e3WriteAndComplete(fixture.project, delivery, "export const value = 'reopen';\n");
      const bodies = treeDigest(path.join(fixture.base, "project-docs", "versions", e3VERSION));
      const artifact = fs.readFileSync(path.join(fixture.base, e3IMPL_ARTIFACT));
      const beforeFacts = e3Data(await readLayerWorkingState({ project: fixture.project, version: e3VERSION }), "facts before layer reopen");
      if (beforeFacts === null) throw new Error("Layer reopen requires current facts in this fixture");
      const baseReference = beforeFacts.state.base;
      const result = e3Data(await reopenLayer({ project: fixture.project, layer }), "reopen");
      expect(result.phase).toBe(layer + "-creating");
      expect(result.restoredFiles).toEqual([]);
      expectSameDigest(bodies, treeDigest(path.join(fixture.base, "project-docs", "versions", e3VERSION)));
      expect(fs.readFileSync(path.join(fixture.base, e3IMPL_ARTIFACT))).toEqual(artifact);
      const afterFacts = e3Data(await readLayerWorkingState({ project: fixture.project, version: e3VERSION }), "facts after layer reopen");
      if (afterFacts === null) throw new Error("Layer reopen lost current business facts");
      expect(afterFacts.state.base).toEqual(beforeFacts.state.base);
      expect(afterFacts.state.instanceId).toBe(beforeFacts.state.instanceId);
      expect(afterFacts.state.acceptedFiles).toEqual(beforeFacts.state.acceptedFiles);
      expect(afterFacts.state.epochs[layer]).toBe(beforeFacts.state.epochs[layer] + 1);
      expect(afterFacts.state.base).toEqual(baseReference);
      expect(await resolveGenerationToken({ project: fixture.project, generationToken: delivery.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      expect(e3Data(await readVersionSnapshot({ project: fixture.project }), "reopened current phase").confirmationToken).toBeNull();
    });
  });
});


describe("unit_version_manager | actual TEST and final binding", () => {
  it.each([true, false])("confirms hostGit=%s after independent TEST runs and merges a single D using its saved vx.x tag", { timeout: 300_000 }, async (hostGit) => {
    await e4WithEnvironment(async () => {
      const { fixture, plan } = await e4Ready(hostGit);
      const processEvents = e4ReadEvents(fixture);
      const records = e4Data(await E4Acceptance.readAcceptanceRecords({ project: fixture.project, version: e3VERSION }), "actual evidence");
      expect(records.evidence).toHaveLength(plan.runs.length);
      for (const entry of records.evidence) {
        expect(entry).toMatchObject({ status: "passed", exitCode: 0, signal: null });
        expect(entry.startedAt).not.toBeNull(); expect(entry.finishedAt).not.toBeNull();
        expect(entry.logRef).toBeNull();
      }
      const docsHead = git(fixture.root.root, ["rev-parse", "HEAD"]);
      const working = e4Data(await readLayerWorkingState({ project: fixture.project, version: e3VERSION }), "all accepted file facts before merge");
      if (working === null) throw new Error("Actual current merge unexpectedly used inline lifecycle");
      const sources = e4Data(await listLayerSourcePaths({ project: fixture.project, version: e3VERSION }), "all accepted immutable source paths before merge");
      const sourceBytes = new Map(sources.map((file) => [file, fs.readFileSync(path.join(fixture.base, file))]));
      const currentSources = new Set(working.state.acceptedFiles.map((entry) => entry.source.path));
      const manifests = sources.filter((file) => file.includes("/changes/"));
      expect(manifests.length).toBeGreaterThan(0);
      expect(manifests.some((file) => !currentSources.has(file))).toBe(true);
      expect(sources).not.toContain(working.state.base.path);
      const Snapshot = await import("../src/specgraph/snapshot.js");
      const Generation = await import("../src/orchestration/generation-receipts.js");
      const Sources = await import("../src/context/sources.js");
      const originalGeneration = Generation.readGenerationRecords;
      const specReads = vi.spyOn(Snapshot, "readSpecSnapshot");
      const mutationReads = vi.spyOn(Snapshot, "readMutationSnapshot");
      const standaloneSources = vi.spyOn(Sources, "resolveSources");
      const sourceResolvers = vi.spyOn(Sources, "createSourceResolver");
      const acceptanceFacts = vi.spyOn(E4Acceptance, "readCurrentAcceptanceFacts");
      const generationScopes: { input: Parameters<typeof readGenerationRecords>[0]; snapshotReads: number;
        standaloneGenerationSources: number; resolverBuilds: number }[] = [];
      const generationReads = vi.spyOn(Generation, "readGenerationRecords").mockImplementation(async (input) => {
        const snapshotStart = specReads.mock.calls.length, standaloneStart = standaloneSources.mock.calls.length;
        const resolverStart = sourceResolvers.mock.calls.length;
        const result = await originalGeneration(input);
        if (input.version.kind === "version" && input.version.id === e3VERSION && input.mode !== "historical") {
          generationScopes.push({ input,
            snapshotReads: specReads.mock.calls.slice(snapshotStart).filter(([read]) => read.version.kind === "version" && read.version.id === e3VERSION).length,
            standaloneGenerationSources: standaloneSources.mock.calls.slice(standaloneStart).filter(([read]) => read.profile === "generation").length,
            resolverBuilds: sourceResolvers.mock.calls.length - resolverStart });
        }
        return result;
      });
      let confirmed: Awaited<ReturnType<typeof e4Confirm>>;
      try {
        confirmed = await e4Confirm(fixture);
        expect(acceptanceFacts).toHaveBeenCalledTimes(1);
        const observed = acceptanceFacts.mock.calls[0]![0].observed;
        expect(observed?.snapshot.version).toEqual({ kind: "version", id: e3VERSION });
        const currentSnapshots = await Promise.all(mutationReads.mock.calls.flatMap(([input], index) =>
          input.version.kind === "version" && input.version.id === e3VERSION ? [mutationReads.mock.results[index]!.value] : []));
        expect(currentSnapshots.some((result: Awaited<ReturnType<typeof readMutationSnapshot>>) =>
          result.ok && result.data.semantic === observed?.snapshot)).toBe(true);
        expect(generationScopes).toHaveLength(1);
        expect(generationScopes[0]!.input.observed?.snapshot).toEqual(observed?.snapshot);
        expect(generationScopes[0]).toMatchObject({ snapshotReads: 0, standaloneGenerationSources: 0, resolverBuilds: 1 });
        const facts = e4Data<E4Acceptance.CurrentAcceptanceFacts>(await acceptanceFacts.mock.results[0]!.value, "same invocation actual acceptance facts");
        expect(facts.generation.receipts.filter((entry) => entry.active)).toHaveLength(2);
        expect(facts.currentPlan?.sources.artifacts.map((entry) => entry.path).sort()).toEqual([e4IMPL_ARTIFACT, e4TEST_ARTIFACT].sort());
        expect(facts.records.evidence).toEqual(records.evidence);
      } finally {
        generationReads.mockRestore(); acceptanceFacts.mockRestore(); sourceResolvers.mockRestore();
        standaloneSources.mockRestore(); mutationReads.mockRestore(); specReads.mockRestore();
      }
      e4ExpectFullPass(plan, confirmed.acceptance, records.evidence);
      e4ExpectProcesses(fixture, processEvents, plan);
      const confirmationEvents = e4ReadEvents(fixture);
      expect(confirmed.binding.hostCommit).toBe(hostGit ? git(fixture.base, ["rev-parse", "HEAD"]) : null);
      const record = e4Data(await readFinalConfirmation({ project: fixture.project, version: e3VERSION }), "ordinary confirmation");
      expect(record?.result).toEqual(confirmed);
      expect(record?.request.source.materialFingerprint).toBe(confirmed.fingerprint);
      const evaluated = e4Data(await evaluateFinalVersion({ project: fixture.project, version: e3VERSION }), "read-only final evidence evaluation");
      expect(evaluated.acceptance).toMatchObject({ ran: false, passed: true, exitCode: 0 });
      const byRun = (left: E4Acceptance.Evidence, right: E4Acceptance.Evidence) => left.runId.localeCompare(right.runId);
      expect([...evaluated.acceptance.evidence].sort(byRun)).toEqual([...confirmed.acceptance.evidence].sort(byRun));
      const executed = e4Data(await E4Acceptance.readAcceptanceRecords({ project: fixture.project, version: e3VERSION }),
        "saved actual final TEST evidence");
      const executionChecks = evaluated.evidence.checks.filter((check) => check.kind === "acceptance");
      expect(executionChecks).toHaveLength(plan.runs.length);
      for (const execution of confirmed.acceptance.evidence) {
        const saved = executed.ledger.records.find((entry) => entry.id === execution.id);
        if (saved === undefined) throw new Error("No saved record for final TEST " + execution.runId);
        expect(executed.ledger.activeIds).toContain(execution.id);
        expect(executionChecks).toContainEqual(expect.objectContaining({ id: execution.id, runId: execution.runId,
          status: "valid", subjects: [execution.target], sourceFingerprint: execution.sourceFingerprint,
          recordFingerprint: saved.payloadHash }));
      }
      expect(e4ReadEvents(fixture)).toEqual(confirmationEvents);
      const merged = e4Data(await mergeVersion({ project: fixture.project, version: e3VERSION, accepted: true,
        confirmationToken: confirmed.confirmationToken }), "merge");
      expect(e4ReadEvents(fixture)).toEqual(confirmationEvents);
      const commit = merged.binding.docsCommit!;
      for (const [file, bytes] of sourceBytes) {
        expect(file.startsWith("project-docs/")).toBe(true);
        expect(e3GitBytes(fixture.root.root, ["show", commit + ":" + file.slice("project-docs/".length)])).toEqual(bytes);
        expect(fs.readFileSync(path.join(fixture.base, file))).toEqual(bytes);
      }
      expect(git(fixture.root.root, ["status", "--porcelain", "--untracked-files=all"])).toBe("");
      expect(git(fixture.root.root, ["rev-list", "--count", docsHead + ".." + commit])).toBe("1");
      const value = e4Data(decodeRecord({ format: "yaml", bytes: new Uint8Array(e3GitBytes(fixture.root.root,
        ["show", commit + ":.meta/versions/" + e3VERSION + ".yaml"])) }), "metadata inside D").value;
      const inside = VersionMetaSchema.parse(value);
      expect(inside).toMatchObject({ phase: "merged", docs_commit: null, code_result: confirmed.binding.hostCommit,
        revert_anchor: { docs_ref: e3VERSION, code_result: confirmed.binding.hostCommit } });
      expect(git(fixture.root.root, ["rev-parse", "refs/tags/" + inside.revert_anchor!.docs_ref])).toBe(commit);
      expect(e4Data(await readVersionSnapshot({ project: fixture.project, version: e3VERSION }), "merged state"))
        .toMatchObject({ phase: "merged", confirmationToken: null,
          binding: { docsCommit: null, docsAnchor: e3VERSION, hostCommit: confirmed.binding.hostCommit } });
      expect(await reopenLayer({ project: fixture.project, layer: "prd" })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
    });
  });

  it("confirms a reopened TDD from its accepted empty analysis and a new batch, then blocks a genuinely unconfirmed upstream change", { timeout: 240_000 }, async () => {
    await e4WithEnvironment(async () => {
      const fixture = await e4OpenFixture(), { project } = fixture;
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

      const confirmNewFsdSource = async (note: string) => {
        const oldDesign = await snapshot();
        expect(e4Data(await reopenLayer({ project, layer: "prd" }), "reopen the original requirement").phase).toBe("prd-creating");
        const document = oldDesign.semantic.documents.find(({ file }) => file === e3PRD_FILE)!;
        await e4ReviewApply(project, "prd", { kind: "prd", file: e3PRD_FILE }, { graph: e3EmptyGraph(), decisions: [{
          id: e3PRD_REQ, action: "modify", reason: note,
          before: { file: e3PRD_FILE, documentSha256: document.sha256, range: document.chunks.find(({ id }) => id === e3PRD_REQ)! },
          content: readOwner(oldDesign, e3PRD_REQ).content + "\n" + note + "\n",
        }] });
        e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the new requirement source");
        const fsd = e4Data(await reviewLayer({ project, layer: "fsd", request: e3REQUEST,
          scope: { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT } }), "read the affected FSD responsibility");
        expect(fsd.input.targetStates).toEqual(expect.arrayContaining([expect.objectContaining({ id: e3FSD_RESP, state: "ready",
          sources: expect.arrayContaining([expect.objectContaining({ source_id: e3PRD_REQ })]) })]));
        const upstream = await modify("fsd", e3FSD_FILE, e3PRD_ROOT, e3FSD_RESP, note);
        expect(await Api.executeOperation(project.cwd, "version.status", { version: e3VERSION }))
          .toMatchObject({ phase: "fsd-creating", working: expect.arrayContaining([e3FSD_RESP]) });
        const unconfirmedFiles = managedSnapshot(fixture.root);
        expect(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: implScope }))
          .toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
        const denied = e4Failure(await prepareGeneration({ project, tdd: e3IMPL_FILE }), "TDD_NOT_CONFIRMED");
        expect(denied.details?.issues).toEqual(expect.arrayContaining([
          expect.objectContaining({ file: e3FSD_FILE, chunk: e3FSD_RESP, severity: "block" }),
        ]));
        expectManagedUnchanged(fixture.root, unconfirmedFiles);
        await e4SiblingConfirmFsd(fixture, e3VERSION);
        const [confirmed] = await confirmations("fsd");
        expect(confirmed).toMatchObject({ layer: "fsd", batchIds: [upstream.id],
          afterRevision: upstream.candidateSemanticRevision, changedChunks: [e3FSD_RESP] });
        const discussion = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: implScope }),
          "read the newly confirmed FSD source for the implementation");
        expect(discussion.input.upstreamChanges.filter(({ source }) => source === e3FSD_RESP)).toEqual([
          expect.objectContaining({ confirmationId: confirmed!.id, batchIds: [upstream.id],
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
      expect(working.state.acceptedFiles.find(({ file }) => file === e3TEST_FILE)).toMatchObject({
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
      const implementation = readOwner(current, e3IMPL_ROOT);
      expect(retained.chunks.find(({ id }) => id === e3IMPL_ROOT)).toEqual(implementation);
      for (const note of implementationDetails) expect(implementation.content).toContain(note);
      expect((await e4Prepare(project)).record.target).toBe(e4IMPL_ARTIFACT);
      expect((await e4Prepare(project, e3TEST_FILE)).record.target).toBe(e4TEST_ARTIFACT);
      expectSameDigest(beforeEmptyFiles, treeDigest(versionDirectory));
    });
  });

  describe("source_continuity", () => {
    it("merges a zero-difference successor after a full fresh TEST round on unchanged inherited artifacts", { timeout: 420_000 }, async () => {
      await e4WithEnvironment(async () => {
        const fixture = await e4OpenFixture(), { project, root } = fixture;
        await e4Design(fixture);
        await e4Generate(fixture);
        const originalArtifacts = new Map([e4IMPL_ARTIFACT, e4TEST_ARTIFACT].map((target) =>
          [target, fs.readFileSync(path.join(project.cwd, target))]));
        await e4Configure(fixture);
        const first = await e4Confirm(fixture);
        const parent = e4Data(await mergeVersion({ project, version: e3VERSION, accepted: true,
          confirmationToken: first.confirmationToken }), "real parent merge before zero-difference iteration");
        const baseline = e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "actual inherited baseline");
        const next = "v2.0";
        const version = { kind: "version", id: next } as const;
        expect(e4Data(await openVersion({ project, version: next }), "open a successor without proposed changes"))
          .toMatchObject({ basedOn: e3VERSION, binding: { codeBase: parent.binding.hostCommit } });
        await e4ExpectFreshBaselineRound(project, next, baseline);
        for (const layer of ["prd", "fsd", "tdd"] as const) await e4ReviewUnchangedLayer(fixture, next, layer);
        const checked = e4Data(await readMutationSnapshot({ project, version }), "confirmed zero-difference design");
        expect(checked.history).toBeNull();
        expect(checked.semantic.documents.map(({ file, sha256 }) => ({ file, sha256 })))
          .toEqual(baseline.semantic.documents.map(({ file, sha256 }) => ({ file, sha256 })));
        const inherited = await e4ReadNormalGeneration(project, next);
        expect(inherited.check.passed).toBe(true);
        expect(inherited.receipts).toEqual([]);
        expect(inherited.deliveries).toEqual([]);
        expect(inherited.reuses.filter((entry) => entry.active).map((entry) => entry.target).sort()).toEqual([...originalArtifacts.keys()].sort());
        for (const reuse of inherited.reuses.filter((entry) => entry.active)) {
          expect(reuse.source).toMatchObject({ version: e3VERSION, tdd: reuse.tdd, target: reuse.target,
            artifactFingerprint: e3Sha256(originalArtifacts.get(reuse.target)!) });
        }
        expect(e4Data(await readVersionArtifacts({ project, version: next }), "no original byte writes for inherited files").entries).toEqual([]);
        const plan = await e4Configure(fixture, {}, e4IMPL_ARTIFACT, next);
        expect(plan.runs.map((entry) => entry.id).sort()).toEqual(["module_generation", "quality_generation_test", "unit_generation_impl"]);
        const firstEvents = e4ReadEvents(fixture);
        const confirmed = await e4Confirm(fixture, "full current TEST on the zero-difference version", next);
        e4ExpectFullPass(plan, confirmed.acceptance, first.acceptance.evidence);
        e4ExpectProcesses(fixture, firstEvents, plan);
        const nextEvents = e4ReadEvents(fixture);
        const reconfirmed = await e4Confirm(fixture, "successful round starts another complete round", next);
        e4ExpectFullPass(plan, reconfirmed.acceptance, [...first.acceptance.evidence, ...confirmed.acceptance.evidence]);
        e4ExpectProcesses(fixture, nextEvents, plan);
        expect(reconfirmed.confirmationToken).not.toBe(confirmed.confirmationToken);
        expect(reconfirmed.binding.hostCommit).toBe(parent.binding.hostCommit);
        const beforeMerge = e4ReadEvents(fixture);
        e4Failure(await mergeVersion({ project, version: next, accepted: true,
          confirmationToken: confirmed.confirmationToken }), "CONFIRMATION_STALE");
        const merged = e4Data(await mergeVersion({ project, version: next, accepted: true,
          confirmationToken: reconfirmed.confirmationToken }), "merge consumes the latest full TEST on inherited bytes");
        expect(merged.binding).toMatchObject({ hostCommit: parent.binding.hostCommit, docsAnchor: next });
        expect(merged.binding.docsCommit).not.toBe(parent.binding.docsCommit);
        expect(git(root.root, ["rev-parse", "refs/tags/" + next])).toBe(merged.binding.docsCommit);
        expect(e4ReadEvents(fixture)).toEqual(beforeMerge);
        for (const [target, bytes] of originalArtifacts) expect(fs.readFileSync(path.join(project.cwd, target))).toEqual(bytes);
      });
    });

    it("uses the actual nonmonotonic parent, completes a failed TEST round on retry, and opens from the restored dual-repository baseline", { timeout: 600_000 }, async () => {
      await e4WithEnvironment(async () => {
        const fixture = await e4OpenFixture(), { project, root } = fixture;
        const second = "v0.9", followup = "v2.1", restoredRound = "v2.2";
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
        const firstBinding = (await merge(first)).binding;
        const firstBaseline = await snapshot({ kind: "baseline" });
        const firstTddConfirmations = e4Data(await readLayerConfirmations({
          project, version: e3VERSION, layer: "tdd", projection: "identities",
        }), "original merged TDD confirmation identities");
        expect(firstTddConfirmations).toHaveLength(1);
        const firstMetadata = fs.readFileSync(metaPathOf(root, e3VERSION));
        const firstLedger = treeDigest(path.join(project.metaRoot, "evidence", e3VERSION));
        const firstCode = fs.readFileSync(path.join(project.cwd, e4IMPL_ARTIFACT));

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
        expect(e4Data(await readVersionArtifacts({ project, version: second }), "the sole changed artifact keeps its original").entries)
          .toEqual([expect.objectContaining({ target: e4IMPL_ARTIFACT, state: "loaded", sha256: e3Sha256(firstCode) })]);
        const plan = await e4Configure(fixture, { unit_generation_impl: "controlled" }, e4IMPL_ARTIFACT, second);
        const independent = await e4Run(fixture, plan);
        e4ExpectFullPass(plan, independent, first.acceptance.evidence);
        const beforeConfirm = e4ReadEvents(fixture);
        const confirmed = await e4Confirm(fixture, "second actual complete confirmation", second);
        e4ExpectFullPass(plan, confirmed.acceptance, [...first.acceptance.evidence, ...independent.evidence]);
        e4ExpectProcesses(fixture, beforeConfirm, plan);
        expect(e4Data(await readFinalConfirmation({ project, version: second }), "latest successful confirmation")?.result).toEqual(confirmed);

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
        expectSameDigest(firstLedger, treeDigest(path.join(project.metaRoot, "evidence", e3VERSION)));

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
        expect(restoredDesign.history).toBeNull();
        expect(treeDigest(path.join(root.root, "versions", restoredRound, "tdd"))).toEqual(new Map());
        expect((await e4Prepare(project)).record.target).toBe(e4IMPL_ARTIFACT);
      });
    });
    it("reads saved legacy execution and reuse records when the original machine log is absent", { timeout: 300_000 }, async () => {
      await e4WithEnvironment(async () => {
        const fixture = await e4OpenFixture(), { project } = fixture;
        await e4Design(fixture);
        await e4Generate(fixture);
        const plan = await e4Configure(fixture);
        const first = await e4Confirm(fixture);
        e4ExpectFullPass(plan, first.acceptance);
        e4Data(await mergeVersion({ project, version: e3VERSION, accepted: true,
          confirmationToken: first.confirmationToken }), "historical fixture source merge");
        const second = "v1.1";
        e4Data(await openVersion({ project, version: second }), "historical fixture reference owner");
        const registry = await import("../src/evidence/registry.js");
        const ledger = async (version: string) => e4Data(await registry.readRecords({ project, version,
          kind: "acceptance" }), "read exact acceptance ledger for the historical fixture");
        const append = async (record: import("../src/evidence/registry.js").Record<string>) => {
          const writes = e4Data(registry.proposeRecord({ project, record, existing: await ledger(record.version) }), "materialize historical fixture record");
          e4Data(await commitWriteSet({ writeSet: writes }), "write historical compatibility input");
        };
        // Convert the whole saved confirmation after the genuine source version has merged.
        const archived = await ledger(e3VERSION);
        const finalFile = path.join(project.metaRoot, "spec-confirmations", e3VERSION + ".json");
        const saved = JSON.parse(fs.readFileSync(finalFile, "utf8")) as import("../src/versioning/version-manager.js").FinalConfirmationRecord;
        const oldLog = path.join(fixture.base, "other-machine", "project-docs", ".meta", "acceptance", e3VERSION, "logs", "module.log");
        const logSha256 = e3Sha256("legacy console output, unavailable here");
        const legacyExecutions = saved.result.acceptance.evidence.map((entry) => {
          const physical = archived.records.find((record) => record.id === entry.id)!;
          const execution = JSON.parse(Buffer.from(physical.payload).toString("utf8")) as {
            schema: string; evidence: E4Acceptance.Evidence; command: E4Acceptance.Command; materialFingerprint: string;
          };
          expect(execution.evidence).toEqual(entry);
          const moduleRun = entry.runId === "module_generation";
          const evidence = { ...entry, logRef: moduleRun ? oldLog : null };
          const { schema, command, materialFingerprint } = execution;
          const payload = Buffer.from(JSON.stringify({ schema, evidence, command, materialFingerprint,
            logSha256: moduleRun ? logSha256 : null }));
          const manifest = e4Data(registry.bindSources({ policyVersion: physical.manifest.policyVersion,
            sources: physical.manifest.sources.filter((source) => !source.id.startsWith("acceptance-round:")),
          }), "bind the original sources of a legacy execution");
          return { evidence, materialFingerprint, record: { ...physical, payload, payloadHash: e3Sha256(payload), manifest } };
        });
        const legacyEvidence = legacyExecutions.map((entry) => entry.evidence);
        const ledgerDirectory = path.dirname(path.join(project.cwd, archived.index.path));
        expect(ledgerDirectory).toBe(path.join(project.metaRoot, "evidence", e3VERSION, "acceptance"));
        fs.renameSync(ledgerDirectory, path.join(fixture.base, "current-acceptance-ledger"));
        const legacyRecords = legacyExecutions.map((entry) => entry.record).sort((left, right) =>
          left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
        const writes = e4Data(registry.proposeTransition({ project, existing: await ledger(e3VERSION),
          append: legacyRecords, invalidations: [] }), "materialize the complete legacy ledger");
        e4Data(await commitWriteSet({ writeSet: writes }), "save the legacy execution records");
        const { instanceId, ...request } = saved.request;
        fs.writeFileSync(finalFile, JSON.stringify({ ...saved, schema: "ait-final-confirmation/1",
          request: { ...request, creationMutationId: instanceId }, result: { ...saved.result,
            acceptance: { ...saved.result.acceptance, evidence: legacyEvidence } } }));
        const { evidence: legacyResult, record: original, materialFingerprint } = legacyExecutions
          .find((entry) => entry.evidence.runId === "module_generation")!;
        const pointer = { version: e3VERSION, recordId: original.id, payloadHash: original.payloadHash };
        const referencePayload = { schema: "acceptance-reference/1", source: pointer, original: pointer,
          runId: legacyResult.runId, target: legacyResult.target, sourceFingerprint: legacyResult.sourceFingerprint,
          materialFingerprint, logSha256 };
        const referenceBytes = Buffer.from(JSON.stringify(referencePayload));
        const reference = { ...original, version: second, id: "legacy-reused-module", payload: referenceBytes,
          payloadHash: e3Sha256(referenceBytes) };
        await append(reference);

        const before = e4RepositoryState(fixture.root), beforeEvents = e4ReadEvents(fixture);
        expect(fs.existsSync(oldLog)).toBe(false);
        const view = e4Data(await E4Acceptance.readAcceptanceView({ project, version: e3VERSION,
          mode: "historical" }), "old structured execution without its console file");
        expect(view.check.passed).toBe(true);
        expect(view.evidence).toEqual(legacyEvidence);
        const current = e4Data(await E4Acceptance.readAcceptanceRecords({ project, version: second }), "old saved reuse lookup");
        expect(current.inherited).toHaveLength(1);
        const savedReuse = current.inherited![0]!;
        expect(savedReuse.original).toMatchObject({ id: original.id, version: e3VERSION, payloadHash: original.payloadHash });
        expect(Buffer.from(savedReuse.original.payload)).toEqual(original.payload);
        expect(savedReuse.reference).toMatchObject({ id: reference.id, version: second, payloadHash: reference.payloadHash });
        expect(Buffer.from(savedReuse.reference.payload)).toEqual(referenceBytes);
        expect(savedReuse.evidence).toEqual({ ...legacyResult,
          reason: "Reused from merged baseline " + e3VERSION + " (" + reference.id + ")" });
        expect(e4ReadEvents(fixture)).toEqual(beforeEvents);
        e4ExpectRepositoryState(fixture.root, before);
        expect(fs.existsSync(oldLog)).toBe(false);

        // Bad structured records remain errors even though logs are optional at query time.
        const originalFile = path.join(project.cwd, path.dirname((await ledger(e3VERSION)).index.path), "records", e3Sha256(original.id) + ".json");
        const referenceFile = path.join(project.cwd, path.dirname(current.ledger.index.path), "records", e3Sha256(reference.id) + ".json");
        for (const file of [originalFile, referenceFile]) {
          const bytes = fs.readFileSync(file);
          try {
            fs.appendFileSync(file, "\ninvalid historical data\n");
            const damaged = e4RepositoryState(fixture.root);
            e4Failure(await E4Acceptance.readAcceptanceRecords({ project, version: second }), "SOURCE_INVALID");
            e4ExpectRepositoryState(fixture.root, damaged);
          } finally { fs.writeFileSync(file, bytes); }
        }
        e4ExpectRepositoryState(fixture.root, before);
        const circularId = "legacy-circular-module";
        const circularPayload = Buffer.from(JSON.stringify({ ...referencePayload,
          source: { version: second, recordId: circularId, payloadHash: reference.payloadHash } }));
        await append({ ...reference, id: circularId, payload: circularPayload, payloadHash: e3Sha256(circularPayload),
          recordedAt: new Date(Date.parse(reference.recordedAt) + 1).toISOString() });
        const circularFixture = e4RepositoryState(fixture.root);
        e4Failure(await E4Acceptance.readAcceptanceRecords({ project, version: second }), "SOURCE_INVALID");
        e4ExpectRepositoryState(fixture.root, circularFixture);
        expect(e4ReadEvents(fixture)).toEqual(beforeEvents);
      });
    });
  });

  it("preserves unrelated staged and working content while committing only approved artifacts and specifications", { timeout: 300_000 }, async () => {
    await e4WithEnvironment(async () => {
      const fixture = await e4OpenFixture();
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
    await e4WithEnvironment(async () => {
      const fixture = await e4OpenFixture(); await e4Design(fixture);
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
    await e4WithEnvironment(async () => {
      const fixture = await e4OpenFixture(); await e4Design(fixture); await e4Generate(fixture);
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
    await e4WithEnvironment(async () => {
      const fixture = await e4OpenFixture(); await e4Design(fixture); await e4Generate(fixture);
      const plan = await e4Configure(fixture, { module_generation: "controlled" });
      expect((await e4Run(fixture, plan)).passed).toBe(true);
      fs.writeFileSync(path.join(fixture.base, "fail-module_generation"), "new actual failure\n");
      expect((await e4Run(fixture, plan)).passed).toBe(false);
      e4Failure(await confirmVersion({ project: fixture.project, version: e3VERSION, accepted: true }), "ACCEPTANCE_FAILED");
      fs.rmSync(path.join(fixture.base, "fail-module_generation"));
      expect((await e4Run(fixture, plan)).passed).toBe(true);
      const confirmed = await e4Confirm(fixture);
      e4Data(await reopenLayer({ project: fixture.project, layer: "tdd" }), "explicit design reopen invalidates confirmation");
      const before = e4RepositoryState(fixture.root);
      e4Failure(await mergeVersion({ project: fixture.project, version: e3VERSION, accepted: true,
        confirmationToken: confirmed.confirmationToken }), "CONFIRMATION_REQUIRED");
      e4ExpectRepositoryState(fixture.root, before);
    });
  });
});

describe("unit_version_recovery | actual merged A B C target", () => {
  it("large_pathspec_revert previews and restores real merged A across two repositories", { timeout: 300_000 }, async () => {
    await e4WithEnvironment(async () => {
      const fixture = await e4OpenFixture(), { root, project } = fixture;
      const shared = "large pathspec 目录/shared section " + "segment-".repeat(5);
      const originalPaths = Array.from({ length: 256 }, (_, index) =>
        `${shared}/original ${String(index).padStart(4, "0")} 原态 ${"long-name-".repeat(5)}.bin`);
      const laterPaths = Array.from({ length: 256 }, (_, index) =>
        `${shared}/later ${String(index).padStart(4, "0")} 后态 ${"long-name-".repeat(5)}.bin`);
      const selectedPaths = [...originalPaths, ...laterPaths];
      expect(selectedPaths.reduce((length, relative) => length + relative.length + 1, 0)).toBeGreaterThan(50_000);
      const sides = [{ name: "host" as const, cwd: root.cwd }, { name: "docs" as const, cwd: root.root }].map((side) => ({
        ...side, user: path.join(side.cwd, shared, "user outside selected files.bin"),
        bytes: originalPaths.map((_, index) => Buffer.concat([
          Buffer.from([0, 255, index & 255]), Buffer.from(`${side.name} A ${index}\r\n`, "utf8"),
        ])),
        modes: [] as number[],
      }));
      for (const side of sides) {
        fs.mkdirSync(path.join(side.cwd, shared), { recursive: true });
        originalPaths.forEach((relative, index) => {
          const absolute = path.join(side.cwd, relative);
          fs.writeFileSync(absolute, side.bytes[index]!);
          if (process.platform !== "win32" && index % 64 === 0) fs.chmodSync(absolute, 0o755);
          side.modes.push(fs.statSync(absolute).mode & (process.platform === "win32" ? fs.constants.S_IWUSR : 0o777));
        });
        gitCommitAll(side.cwd, "large pathspec original files before actual A merge");
      }
      await e4Design(fixture); await e4Generate(fixture);
      const acceptance = await e4Configure(fixture);
      expect((await e4Run(fixture, acceptance)).passed).toBe(true);
      const confirmed = await e4Confirm(fixture);
      const merged = e4Data(await mergeVersion({ project, version: e3VERSION, accepted: true,
        confirmationToken: confirmed.confirmationToken }), "large pathspec actual A merge");
      const target = { version: e3VERSION, docsCommit: merged.binding.docsCommit!,
        hostCommit: confirmed.binding.hostCommit!, docsAnchor: e3VERSION };
      expect(target.hostCommit).not.toBeNull();
      expect(target.docsCommit).not.toBeNull();
      const atA = e4RepositoryState(root);
      const targetStages = sides.map((side) => e3GitBytes(side.cwd, ["ls-files", "--stage", "-z"]));
      const baseline = e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "large pathspec A graph and specifications");
      const metadata = fs.readFileSync(metaPathOf(root, e3VERSION));
      const state = e4Data(await readVersionSnapshot({ project, version: e3VERSION }), "large pathspec A version state");
      const userBytes = Buffer.from([0, 255, 8, 13, 10]);
      for (const side of sides) {
        originalPaths.forEach((relative, index) => {
          const absolute = path.join(side.cwd, relative);
          if (index % 2 === 1) fs.rmSync(absolute);
          else {
            fs.writeFileSync(absolute, Buffer.from(`${side.name} later ${index}\n`));
            if (process.platform !== "win32") fs.chmodSync(absolute, 0o644);
          }
        });
        laterPaths.forEach((relative, index) => fs.writeFileSync(path.join(side.cwd, relative),
          Buffer.from(`${side.name} later-only ${index}\n`)));
        gitCommitAll(side.cwd, "large pathspec changed and added files after A");
        fs.writeFileSync(side.user, userBytes);
      }
      const before = e4RepositoryState(root), refs = sides.map((side) => git(side.cwd, ["show-ref"]));
      const beforeModes = sides.map((side) => selectedPaths.filter((relative) => fs.existsSync(path.join(side.cwd, relative)))
        .map((relative) => [relative, fs.statSync(path.join(side.cwd, relative)).mode]));
      const selection = { kind: "merged" as const, version: e3VERSION };
      const preview = e4Data(await planRevert({ project, target: selection }), "large pathspec preview");
      expect(preview.binding).toEqual(target);
      expect(preview.repositories.map((entry) => [entry.name, entry.targetCommit]))
        .toEqual([["docs", target.docsCommit], ["host", target.hostCommit]]);
      for (const repository of preview.repositories) {
        const relative = repository.changedPaths.map((file) => repository.name === "docs" ? file.slice("project-docs/".length) : file);
        expect(relative.reduce((length, file) => length + file.length + 1, 0)).toBeGreaterThan(50_000);
        expect(relative).toEqual(expect.arrayContaining(selectedPaths));
        expect(relative.some((file) => file.endsWith("user outside selected files.bin"))).toBe(false);
      }
      e4ExpectRepositoryState(root, before);
      expect(sides.map((side) => git(side.cwd, ["show-ref"]))).toEqual(refs);
      expect(sides.map((side) => selectedPaths.filter((relative) => fs.existsSync(path.join(side.cwd, relative)))
        .map((relative) => [relative, fs.statSync(path.join(side.cwd, relative)).mode]))).toEqual(beforeModes);
      const restored = e4Data(await executeRevert({ project, target: selection,
        expectedFingerprint: preview.fingerprint, confirm: true }), "large pathspec restore A");
      expect(restored).toMatchObject({ kind: "merged", restoredVersion: e3VERSION, phase: "merged", remoteChanged: false });
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(target.docsCommit);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(target.hostCommit);
      expect(git(root.root, ["rev-parse", "refs/tags/" + e3VERSION])).toBe(target.docsCommit);
      sides.forEach((side, sideIndex) => {
        expect(e3GitBytes(side.cwd, ["ls-files", "--stage", "-z"])).toEqual(targetStages[sideIndex]);
        originalPaths.forEach((relative, index) => {
          const absolute = path.join(side.cwd, relative);
          expect(fs.readFileSync(absolute)).toEqual(side.bytes[index]);
          expect(fs.statSync(absolute).mode & (process.platform === "win32" ? fs.constants.S_IWUSR : 0o777)).toBe(side.modes[index]);
        });
        for (const relative of laterPaths) expect(fs.existsSync(path.join(side.cwd, relative))).toBe(false);
        expect(fs.readFileSync(side.user)).toEqual(userBytes);
        const files = treeDigest(side.cwd, side.name === "host" ? [".git", "project-docs"] : [".git"]);
        files.delete(path.relative(side.cwd, side.user));
        expectSameDigest(side.name === "host" ? atA.hostFiles : atA.docsFiles, files);
      });
      expect(fs.readFileSync(metaPathOf(root, e3VERSION))).toEqual(metadata);
      expect(e4Data(await readVersionSnapshot({ project, version: e3VERSION }), "large pathspec restored A state")).toEqual(state);
      expect(e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "large pathspec restored A graph and specifications")).toEqual(baseline);
    });
  });

  it("previews D_A/C_A and restores A itself after B and C, preserving unrelated files", { timeout: 240_000 }, async () => {
    await e3WithEnvironment(async () => {
      const { root, project, bindings } = await e3LegacyMergedHistory(), target = bindings.get("v0.1")!;
      const docs = e3TrackedTree(root.root, target.docsCommit), host = e3TrackedTree(root.cwd, target.hostCommit!);
      fs.writeFileSync(path.join(root.cwd, "user-untracked.bin"), Buffer.from([0, 255, 8]));
      fs.writeFileSync(path.join(root.root, "user-untracked.txt"), "keep docs\n");
      const before = e4RepositoryState(root), selection = { kind: "merged" as const, version: "v0.1" };
      const preview = e3Data(await planRevert({ project, target: selection }), "merged preview");
      expect(preview.binding).toEqual(target);
      expect(preview.repositories.map((entry) => [entry.name, entry.targetCommit])).toEqual([["docs", target.docsCommit], ["host", target.hostCommit]]);
      expect(preview.invalidatedVersions).toEqual(["v0.2", "v0.3"]);
      e4ExpectRepositoryState(root, before);
      const restored = e3Data(await executeRevert({ project, target: selection,
        expectedFingerprint: preview.fingerprint, confirm: true }), "restore A");
      expect(restored).toMatchObject({ kind: "merged", restoredVersion: "v0.1", phase: "merged", remoteChanged: false });
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(target.docsCommit);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(target.hostCommit);
      e3ExpectTrackedTree(root.root, docs); e3ExpectTrackedTree(root.cwd, host);
      expect(fs.readFileSync(path.join(root.cwd, "user-untracked.bin"))).toEqual(Buffer.from([0, 255, 8]));
      expect(fs.readFileSync(path.join(root.root, "user-untracked.txt"), "utf8")).toBe("keep docs\n");
      expect(readMeta(root, "v0.1").phase).toBe("merged");
      expect(fs.existsSync(metaPathOf(root, "v0.3"))).toBe(false);
      // The preserved user files remain in this temporary fixture. Exclude
      // them locally before exercising migration's separate clean-source gate.
      fs.appendFileSync(path.join(root.cwd, ".git", "info", "exclude"), "\n/user-untracked.bin\n");
      fs.appendFileSync(path.join(root.root, ".git", "info", "exclude"), "\n/user-untracked.txt\n");
      expect(git(root.cwd, ["status", "--porcelain"])).toBe("");
      expect(git(root.root, ["status", "--porcelain"])).toBe("");
      const preflight = e3Data(await readMigrationPreflight({ project }), "restored baseline preflight");
      expect(e3Data(await openVersion({ project, version: "v0.4",
        migration: { protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint } }), "develop after A"))
        .toMatchObject({ phase: "empty", basedOn: "v0.1" });
      expect(fs.readFileSync(path.join(root.cwd, "user-untracked.bin"))).toEqual(Buffer.from([0, 255, 8]));
      expect(fs.readFileSync(path.join(root.root, "user-untracked.txt"), "utf8")).toBe("keep docs\n");
    });
  });
});


async function e4MigrationReady(): Promise<{ fixture: E4Fixture; plan: E4Acceptance.Plan; auxiliary: string;
  legacyHistory: Map<string, string>; origin: string }> {
  // This source is explicitly legacy product output. New successful migration
  // state below is established only by current lifecycle APIs and real receipts.
  const { root } = makeEnv();
  writeRepositories(root.cwd, { hostUrl: root.cwd, docsUrl: root.root, hostBranch: "main", docsBranch: "main" });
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
    changes: { decisions: [], graph: e3EmptyGraph() }, artifacts: "regenerate" });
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
  it("converts an actual merged /1 project to /2 using the original paths and separately executed direct TEST owners", { timeout: 420_000 }, async () => {
    await e4WithEnvironment(async () => {
      const fixture = await e4OpenFixture();
      const { project, root } = fixture;
      const configured = await dispatchOk(root.cwd, ["repos", "set", "--host-url", root.cwd, "--docs-url", root.root,
        "--host-branch", "main", "--docs-branch", "main"]);
      expect(configured).toMatchObject({ repositories: { schema_version: 1,
        host: { url: root.cwd, branch: "main" }, docs: { url: root.root, branch: "main", path: "project-docs" },
      } });
      git(root.root, ["add", "--", ".meta/repositories.yaml"]);
      git(root.root, ["commit", "-m", "Record the conversion fixture repository identities"]);
      await e4Design(fixture);
      await e4Generate(fixture);
      const oldPlan = await e4Configure(fixture);
      const oldConfirmation = await e4Confirm(fixture);
      e4ExpectFullPass(oldPlan, oldConfirmation.acceptance);
      const oldMerged = e4Data(await mergeVersion({ project, version: e3VERSION, accepted: true,
        confirmationToken: oldConfirmation.confirmationToken }), "merge the actual /1 source");
      const baseline = { kind: "baseline" } as const;
      const oldVersion = { kind: "version", id: e3VERSION } as const;
      const oldGraph = await e48Snapshot(project, baseline);
      const oldHistoricalGraph = await e48Snapshot(project, oldVersion);
      const graphPath = path.join(project.metaRoot, "specgraph.yaml");
      const oldGraphBytes = fs.readFileSync(graphPath);
      const oldMetaBytes = fs.readFileSync(metaPathOf(root, e3VERSION));
      expect(oldGraph.graphSchema).toBeUndefined();
      expect(oldGraph.edges).toContainEqual({ src: e3FSD_TEST, dst: e3TEST_ROOT, rel: "details" });
      expect(oldGraph.artifacts).toContainEqual({ owner: e3TEST_ROOT, tdd: e3TEST_FILE, target: e4TEST_ARTIFACT });
      const oldArtifacts = new Map([e4IMPL_ARTIFACT, e4TEST_ARTIFACT].map((file) =>
        [file, fs.readFileSync(path.join(project.cwd, file))]));
      const next = { kind: "version", id: "v1.1" } as const;
      expect(e4Data(await openVersion({ project, version: next.id }), "ordinary /1 successor"))
        .toMatchObject({ basedOn: e3VERSION, phase: "empty" });
      const ordinary = await e48Snapshot(project, next);
      expect(ordinary.graphSchema).toBeUndefined();
      expect(ordinary.artifacts).toEqual(oldGraph.artifacts);
      expect(ordinary.migration).toBeUndefined();
      e4Data(await executeRevert({ project, target: { kind: "discard", version: next.id }, confirm: true }), "discard the ordinary observation round");
      expect(fs.readFileSync(graphPath)).toEqual(oldGraphBytes);

      const preflight = e4Data(await readMigrationPreflight({ project }), "preflight from the actual merged Node baseline");
      expect(preflight).toMatchObject({ sourceProfile: "spec-evolution/1", sourceGraphSchema: "ait-specgraph/1",
        targetGraphSchema: "ait-specgraph/2", docsCommit: oldMerged.binding.docsCommit, hostCommit: oldMerged.binding.hostCommit });
      expect(e4Data(await openVersion({ project, version: next.id, migration: { protocol: "spec-migration/1",
        baselineFingerprint: preflight.baselineFingerprint } }), "open explicit /1 to /2 conversion"))
        .toMatchObject({ phase: "empty", basedOn: e3VERSION });
      const opened = await e48Snapshot(project, next);
      expect(opened).toMatchObject({ graphSchema: "ait-specgraph/2", chunks: [], artifacts: [], migration: {
        sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2", sourceEdges: oldGraph.edges,
        sourceDocuments: oldGraph.documents, sourceTestCoverage: oldGraph.testCoverage,
      } });
      const source = opened.migration!;
      for (const [file, bytes] of oldArtifacts) {
        expect(source.artifacts.find(({ path }) => path === file)).toMatchObject({ sha256: e3Sha256(bytes) });
        expect(fs.readFileSync(path.join(project.cwd, file))).toEqual(bytes);
      }
      await e4ReviewApply(project, "prd", e48PrdScope, e3PrdChanges());
      const pending = e4Data(await readVersionSnapshot({ project, version: next.id }), "original PRD still awaits explicit dispositions");
      expect(pending.migration?.pendingSourceIds).toEqual(expect.arrayContaining([e3PRD_ROOT, e3PRD_REQ]));
      await e4ReviewApply(project, "prd", e48PrdScope, { decisions: [], graph: e3EmptyGraph(), migration: e48MigrationDispositions(source, "prd") });
      expect(e4Data(await confirmLayer({ project, layer: "prd" }), "conversion PRD confirmation").phase).toBe("prd-confirm");
      await e4ReviewApply(project, "fsd", e48FsdScope, { ...e48FsdBirth(), migration: e48MigrationDispositions(source, "fsd") });
      await e4SiblingConfirmFsd(fixture, next.id);
      const oldOwners = [[e4IMPL_ARTIFACT, e3IMPL_ROOT], [e4TEST_ARTIFACT, e3FSD_TEST]] as const;
      const dispositions = e48MigrationDispositions(source, "tdd");
      for (const [file, owner] of oldOwners) {
        dispositions.artifacts.push({ source_path: file, before_sha256: e3Sha256(oldArtifacts.get(file)!), action: "regenerate",
          target_owner_chunk: owner, reason: "Keep the original managed path and regenerate its uniquely owned artifact." });
      }
      await e4ReviewApply(project, "tdd", e48TddScope, { ...e48TddBirth(5), migration: dispositions });
      await e48CloseFsdCoverage(project, next.id);
      await e4ReviewApply(project, "tdd", e48TddScope, { decisions: [], graph: e3EmptyGraph() });
      expect(e4Data(await confirmLayer({ project, layer: "tdd" }), "conversion TDD and direct TEST confirmation").phase).toBe("tdd-confirm");
      const converted = await e48Snapshot(project, next);
      expect(converted.edges).toEqual(expect.arrayContaining([
        { src: e3PRD_ROOT, dst: e3FSD_ROOT, rel: "derives" }, { src: e3FSD_RESP, dst: e3IMPL_ROOT, rel: "details" },
      ]));
      expect(converted.edges).toHaveLength(2);
      expect(converted.documents.some(({ file }) => file === e3TEST_FILE)).toBe(false);
      expect(converted.migration?.dispositions.chunks.find(({ source_id }) => source_id === e3TEST_ROOT)?.target_ids.slice().sort())
        .toEqual([e3FSD_TEST, e3IMPL_TEST].sort());
      expect(converted.artifacts.slice().sort((a, b) => a.owner.localeCompare(b.owner)))
        .toEqual(e48Owners.map(({ owner, target }) => ({ owner, target })).sort((a, b) => a.owner.localeCompare(b.owner)));
      expect(fs.readFileSync(graphPath)).toEqual(oldGraphBytes);
      expect(await confirmVersion({ project, version: next.id, accepted: true })).toMatchObject({ ok: false, code: "MIGRATION_INCOMPLETE" });
      const files = await e48WriteArtifacts(project, next.id);
      const originalFiles = e4Data(await readVersionArtifacts({ project, version: next.id }), "real originals prepared for the conversion");
      for (const file of files) {
        const old = oldArtifacts.get(file.target);
        const saved = originalFiles.entries.find(({ target }) => target === file.target);
        expect(saved).toMatchObject({ owner: file.owner, ownerFile: file.ownerFile, state: old === undefined ? "absent" : "loaded" });
        if (saved?.state === "loaded") {
          expect(fs.readFileSync(path.join(project.metaRoot, "generation", next.id, saved.bytesFile))).toEqual(old);
        }
        const before = managedSnapshot(root);
        const preview = e4Data(await planRevert({ project, target: { kind: "artifacts", version: next.id, owners: [file.owner] } }),
          "actual file-level preview for " + file.owner);
        expect(preview.preserveSpecs).toBe(true);
        expect(preview.files.filter((target) => !target.startsWith("project-docs/"))).toEqual([file.target]);
        expectManagedUnchanged(root, before);
      }
      const plan = await e4Configure(fixture, {}, e4IMPL_ARTIFACT, next.id);
      expect(plan.runs.map(({ id, target, targetFile }) => [id, target, targetFile]).sort()).toEqual([
        ["module_generation", e3FSD_TEST, e4TEST_ARTIFACT], ["quality_generation_test", e3FSD_TEST, e4TEST_ARTIFACT],
        ["unit_generation_impl", e3IMPL_TEST, e48UnitArtifact],
      ]);
      const events = e4ReadEvents(fixture);
      const confirmation = await e4Confirm(fixture, "run every direct TEST before conversion merge", next.id);
      e4ExpectFullPass(plan, confirmation.acceptance, oldConfirmation.acceptance.evidence);
      e4ExpectProcesses(fixture, events, plan);
      const beforeMerge = e4ReadEvents(fixture);
      const merged = e4Data(await mergeVersion({ project, version: next.id, accepted: true,
        confirmationToken: confirmation.confirmationToken }), "promote the verified /2 graph");
      expect(merged.binding.docsAnchor).toBe(next.id);
      expect(e4ReadEvents(fixture)).toEqual(beforeMerge);
      expect(await e48Snapshot(project, baseline)).toMatchObject({ graphSchema: "ait-specgraph/2",
        edges: converted.edges, artifacts: converted.artifacts, testCoverage: converted.testCoverage });
      expect(await e48Snapshot(project, oldVersion)).toEqual(oldHistoricalGraph);
      expect(fs.readFileSync(metaPathOf(root, e3VERSION))).toEqual(oldMetaBytes);
      expect(e4Data(await E4Acceptance.readAcceptanceView({ project, version: e3VERSION, mode: "historical" }),
        "read the actual /1 TEST history").evidence).toEqual(oldConfirmation.acceptance.evidence);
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
      expect(preparedOriginals.entries.find((entry) => entry.target === selected)).toMatchObject({
        owner: e3IMPL_ROOT, tdd: e3IMPL_FILE, state: "loaded", sha256: e3Sha256(original), mode: originalMode,
      });
      expect({ ...preparedOriginals, entries: preparedOriginals.entries.filter((entry) => entry.target !== selected) }).toEqual(untouchedOriginals);
      // This attempted write has no completion receipt; the user discards its actual changed bytes.
      const pendingBytes = Buffer.concat([original, Buffer.from(" \r\n")]);
      fs.writeFileSync(path.join(root.cwd, selected), pendingBytes);
      expect(fs.readFileSync(path.join(root.cwd, selected))).toEqual(pendingBytes);
      expect(pendingBytes).not.toEqual(original);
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
        includeArtifactPaths: [selected], changes: { graph: e3EmptyGraph(), migration: implementation.migration!,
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
        expect((await e4Run(fixture, configured.plan)).passed).toBe(true);
      };
      await configure(e3VERSION);
      const confirmed = await e4Confirm(fixture);
      e3Data(await mergeVersion({ project, version: e3VERSION, accepted: true, confirmationToken: confirmed.confirmationToken }), "adoption merge");
      const historyBytes = fs.readFileSync(metaPathOf(root, e3VERSION));
      e3Data(await openVersion({ project, version: "v1.1" }), "ordinary adoption successor");
      for (const layer of ["prd", "fsd", "tdd"] as const) await e4ReviewUnchangedLayer(fixture, "v1.1", layer, fileReview);
      const normal = e3Data(await readGenerationRecords({ project, version: { kind: "version", id: "v1.1" } }), "ordinary source reuse");
      expect(normal.receipts).toEqual([]); expect(normal.deliveries).toEqual([]);
      expect(normal.reuses.filter((entry) => entry.active)).toHaveLength(2);
      expect(normal.reuses.find((entry) => entry.target === selected)?.source?.version).toBe(e3VERSION);
      await configure("v1.1");
      const next = await e4Confirm(fixture, "normal adopted configuration", "v1.1");
      e3Data(await mergeVersion({ project, version: "v1.1", accepted: true, confirmationToken: next.confirmationToken }), "ordinary adoption merge");
      expect(fs.readFileSync(metaPathOf(root, e3VERSION))).toEqual(historyBytes);
      expect(fs.readFileSync(path.join(root.cwd, selected))).toEqual(original);
      expect(fs.statSync(path.join(root.cwd, selected)).mode & 0o777).toBe(originalMode);
      expect(fs.readFileSync(path.join(root.cwd, optional))).toEqual(optionalBytes);
      expect(fs.statSync(path.join(root.cwd, optional)).mode & 0o777).toBe(optionalMode);
    });
  });
});


describe("unit_generation_coordinator | unit_version_manager | v034_reuse_regeneration", () => {
  it("regenerates one verified reused artifact under its confirmed design and reruns every required real TEST process", { timeout: 300_000 }, async () => {
    await e3WithEnvironment(async () => {
      const fixture = await e3MigrationArtifactDesign("reuse");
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
      for (const result of firstResults.evidence) {
        expect(result).toMatchObject({ status: "passed", exitCode: 0, signal: null, logRef: null });
        expect(result.startedAt).not.toBeNull(); expect(result.finishedAt).not.toBeNull();
        const stored = firstResults.ledger.records.find((entry) => entry.id === result.id);
        if (stored === undefined) throw new Error("v034 actual execution is absent from its ledger");
        const payload = JSON.parse(Buffer.from(stored.payload).toString("utf8")) as {
          evidence: E4Acceptance.Evidence; command: E4Acceptance.Command; logSha256?: string;
        };
        expect(payload.evidence).toEqual(result);
        expect(payload.command).toEqual(firstPlan.runs.find((run) => run.id === result.runId)!.command);
        expect(payload.logSha256).toBeUndefined();
        const sourcePaths = stored.manifest.sources.filter((source) => source.kind === "artifact").map((source) => source.id).sort();
        expect(sourcePaths).toEqual(result.runId === "quality_generation_test" ? [e3TEST_ARTIFACT] : [target, e3TEST_ARTIFACT].sort());
      }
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
      expect(capturedOriginal).toEqual({ target, owner: e3IMPL_ROOT, tdd: e3IMPL_FILE,
        state: "loaded", sha256: e3Sha256(original), mode: originalMode,
        bytesFile: "originals/" + e3Sha256(target) + ".bin" });
      if (capturedOriginal?.state !== "loaded") throw new Error("v034 write preparation did not save its actual original bytes");
      const originalFile = path.join(project.metaRoot, "generation", e3VERSION, capturedOriginal.bytesFile);
      expect(fs.readFileSync(originalFile)).toEqual(original);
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
      expect(fs.readFileSync(originalFile)).toEqual(original);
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
      expect(fs.readFileSync(originalFile)).toEqual(original);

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
    await e3WithEnvironment(async () => {
      const Generation = await import("../src/orchestration/generation-receipts.js");
      const Api = await import("../src/api/operations.js");
      const migration = await e3MigrationAtTdd();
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

      const deletion = e4Data(await prepareGeneration({ project, tdd: retired.file, artifactAction: "delete" }), "v036 A real delete delivery");
      if (deletion.mode !== "prepare") throw new Error("v036 retirement did not prepare its real delete delivery");
      expect(deletion.delivery.record).toMatchObject({ version: { kind: "version", id: e3VERSION },
        tdd: retired.file, target, artifactAction: "delete", beforeArtifactSha256: e3Sha256(original) });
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
      e4Data(await mergeVersion({ project, version: e3VERSION, accepted: true,
        confirmationToken: aConfirmed.confirmationToken }), "v036 A migration merge");
      const promoted = e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "v036 A promoted baseline");
      expect(promoted.semantic.retiring).toEqual([]);
      expect(promoted.semantic.migration).toBeUndefined();
      expect(e4Data(await readVersionSnapshot({ project, version: V }), "v036 actual predecessor remains legacy").phase).toBe("merged");
      const ledgerDirectory = path.join(root.cwd, path.dirname(aRecords.ledger.index.path));
      const ledgerBytes = treeDigest(ledgerDirectory);
      const receiptFile = path.join(ledgerDirectory, "records", e3Sha256(receipt.id) + ".json");
      const receiptBytes = fs.readFileSync(receiptFile);
      const historicalFiles = metaHistoryDigests(root.meta);
      const aHistory = treeDigest(path.join(root.root, "versions", e3VERSION));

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
        expectSameDigest(ledgerBytes, treeDigest(ledgerDirectory));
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
        for (const layer of ["prd", "fsd", "tdd"] as const) await e4ReviewUnchangedLayer(fixture, version, layer);
        const current = await assertHistoricalDeletion(version);

        if (version === "v1.1") {
          // Completed retirements create no successor obligation. Artifact reuse in B
          // still verifies its source against A's indexed generation ledger.
          const sourceLedger = path.posix.dirname(aRecords.ledger.index.path);
          const sourceReceipt = path.relative(project.cwd, receiptFile).split(path.sep).join("/");
          for (const damage of ["missing", "corrupt"] as const) {
            try {
              if (damage === "missing") fs.rmSync(receiptFile);
              else fs.writeFileSync(receiptFile, Buffer.concat([receiptBytes, Buffer.from("\ninvalid historical receipt\n")]));
              const damaged = treeDigest(root.root, [".git"]);
              const expected = { code: "SOURCE_INVALID", details: { effect: "none", issues: expect.arrayContaining([
                expect.objectContaining({ code: "SOURCE_INVALID", file: damage === "missing" ? sourceLedger : sourceReceipt }),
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
      expectSameDigest(ledgerBytes, treeDigest(ledgerDirectory));
      for (const [file, hash] of legacyFiles) expect(metaHistoryDigests(root.meta).get(file)).toBe(hash);
    });
  });
});


describe("unit_generation_coordinator | unit_version_manager | module_versioning_versioning_tests | v037_reviewed_artifact_reuse", () => {
  it("binds reviewed unchanged artifacts to the changed current requirement without copying historical TEST results", { timeout: 600_000 }, async () => {
    await e3WithEnvironment(async () => {
      const Generation = await import("../src/orchestration/generation-receipts.js");
      const fixture = await e4OpenFixture();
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
        if (layer === "prd" && note !== undefined) {
          const range = document.chunks.find((entry) => entry.id === e3PRD_REQ)!;
          const chunk = current.semantic.chunks.find((entry) => entry.id === e3PRD_REQ)!;
          changes.decisions.push({ id: range.id, action: "modify",
            before: { file: document.file, documentSha256: document.sha256, range },
            content: chunk.content + "\n" + note + "\n",
            reason: "修改已有需求的说明，保持原生成、实现和 TEST 设计所满足的行为。" });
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
      await e4Generate(fixture);
      const aWrites = e4Data(await readGenerationRecords({ project,
        version: { kind: "version", id: e3VERSION } }), "v037 A actual original writes");
      expect(aWrites.receipts.filter((entry) => entry.active && entry.artifactAction === "write")).toHaveLength(2);
      const originalFacts = await currentFacts(e3VERSION);
      const artifacts = targets.map((target) => ({ target, bytes: fs.readFileSync(path.join(project.cwd, target)),
        mode: fs.statSync(path.join(project.cwd, target)).mode & 0o7777 }));
      const aDesign = await snapshot(e3VERSION);
      e4Data(await reopenLayer({ project, layer: "tdd" }), "v037 A one real TDD reopen");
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
      await reviewCurrent("fsd", { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT });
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
    });
  });
});
