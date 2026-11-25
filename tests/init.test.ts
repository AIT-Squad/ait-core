// [TDD]-init_tests — 合法空基线、既有项目、幂等初始化与本机入口验收。
// legacy 入口保留原根文档与 derives 行为；当前入口不造假 PRD/FSD。
// 普通 inspect 只读文件与配置；已有 wrapper 保留、缺失补齐，显式 refresh 才替换。
// 覆盖实际 wrapper、元数据字节、平台/UTF-8 路径及正常错误，并保留逐层规格流程。
// 约束：每个用例在 os.tmpdir() 下从零 mkdtemp，用例间零共享；
// 文件内容断言经规范化读取（换行不敏感）。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";

import type { CoreProgressEvent } from "../src/api/types.js";
import {
  initProject,
  refreshWrapper,
  checkProject,
  initializeProject,
  inspectProject,
  refreshProjectWrapper,
} from "../src/init/init-manager.js";
import { writeRepositories } from "../src/init/repository-config.js";
import { resolveProjectRoot } from "../src/foundation/root.js";
import { loadYaml } from "../src/foundation/yaml.js";
import {
  BaselineIndexSchema,
  SpecGraphSchema,
  encodeIndexedGraph,
  type Specs,
} from "../src/doc-model/schemas.js";
import { IndexManager } from "../src/indexing/index-manager.js";
import { SpecGraphStore } from "../src/specgraph/graph-model.js";
import { NewModelManager } from "../src/new-model/model-manager.js";
import { VersionManager } from "../src/versioning/version-manager.js";
import { versionMerge } from "../src/versioning/merge-engine.js";
import type * as Protocol from "../src/protocol/types.js";
import { readSpecSnapshot } from "../src/specgraph/snapshot.js";
import { openVersion } from "../src/versioning/version-manager.js";
import { applyLayerDecision, confirmLayer, readPendingLayerImpacts, reviewLayer } from "../src/new-model/model-manager.js";
import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import * as Git from "../src/git/runner.js";

let tmpDirs: string[] = [];
const retainedInitFixtures = new Set<string>();
let initTimedOut = false;
let nativeInitInProgress = false;

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-init-"));
  tmpDirs.push(dir);
  return dir;
}

beforeEach(() => {
  if (initTimedOut || nativeInitInProgress)
    throw new Error("Prior initialization test timed out; its original fixture and environment remain preserved");
});
afterEach((context) => {
  const result = context.task.result;
  const timedOut = result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (result?.state === "fail" || timedOut) {
    if (timedOut) initTimedOut = true;
    for (const dir of tmpDirs) retainedInitFixtures.add(dir);
    console.error(JSON.stringify({ initTest: context.task.name, timedOut,
      errors: result?.errors?.map((error) => error.message) ?? [], retainedInitFixtures: [...retainedInitFixtures] }));
  }
  if (initTimedOut) return;
  for (const dir of tmpDirs) {
    if (retainedInitFixtures.has(dir)) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // 清理失败仅告警不 fail（Windows 文件锁容忍）。
      console.warn(`afterEach 清理失败（忽略）: ${dir}`, err);
    }
  }
  tmpDirs = [];
});

/** 规范化读取：CRLF→LF，换行不敏感。 */
function readNorm(p: string): string {
  return fs.readFileSync(p, "utf-8").replace(/\r\n/g, "\n");
}

/** 毫秒级同步休眠（供 EBUSY 重试退避）。 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 在指定目录执行 git 并返回 stdout。
 * Windows 下 spawnSync 偶发 EBUSY（杀软/文件锁瞬时占用），做有限次退避重试。
 */
function gitAt(cwd: string, args: string[]): string {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      // stdin 必须 ignore：本环境下 stdin=pipe 的 spawn 会被拒（EBUSY）
      return execFileSync("git", args, {
        cwd,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      lastErr = err;
      if ((err as NodeJS.ErrnoException).code !== "EBUSY") throw err;
      sleepSync(100 * (attempt + 1));
    }
  }
  throw lastErr;
}

/** 递归快照 dir 下全部文件（排除 .git）的字节哈希，返回 rel→sha256。 */
function hashTree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (cur: string): void => {
    for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
      const abs = path.join(cur, e.name);
      if (e.isDirectory()) {
        if (e.name === ".git") continue;
        walk(abs);
      } else if (e.isFile()) {
        const rel = path.relative(dir, abs).split(path.sep).join("/");
        out.set(
          rel,
          createHash("sha256").update(fs.readFileSync(abs)).digest("hex"),
        );
      }
    }
  };
  walk(dir);
  return out;
}

// ---------------------------------------------------------------------------
// :TEST 第 1 条 — 空目录 init 全就位
// ---------------------------------------------------------------------------

describe("空目录 init", () => {
  it("骨架/空基线/docs git 仓/首文档/derives 边全部就位（:TEST 第 1 条）", () => {
    const base = mkTmp();
    const result = initProject(base, { name: "demo" });
    const root = resolveProjectRoot(base);

    // InitResult 契约：fresh、双根 chunk/spec、关键落盘文件入 createdFiles
    expect(result.status).toBe("fresh");
    expect(result.chunks).toBe(2);
    expect(result.specs).toBe(2);
    for (const rel of [
      "project-docs/.meta/chunks-index.yaml",
      "project-docs/.meta/specgraph.yaml",
      "project-docs/.gitignore",
      "project-docs/docs/prd/[PRD]-demo.md",
      "project-docs/docs/fsd/[FSD]-demo.md",
    ]) {
      expect(result.createdFiles).toContain(rel);
    }

    // 骨架目录齐备
    for (const dir of [
      root.docs,
      path.join(root.docs, "prd"),
      path.join(root.docs, "fsd"),
      path.join(root.docs, "tdd"),
      root.meta,
      path.join(root.meta, "versions"),
    ]) {
      expect(fs.statSync(dir).isDirectory()).toBe(true);
    }

    // 空基线引导落盘并被基线提交捕获：HEAD 上索引为空（chunks: []）
    const headIndex = gitAt(root.root, [
      "show",
      "HEAD:.meta/chunks-index.yaml",
    ]);
    expect(headIndex).toMatch(/chunks:\s*\[\]/);

    // 基线刷新后：双根 chunk 入索引（committed），derives 边入图
    const index = new IndexManager(root).loadBaseline();
    expect(index.chunks.map((r) => r.id).sort()).toEqual([
      "[FSD]-demo",
      "[PRD]-demo",
    ]);
    // v0.5：基线索引无 stats（统计只在版本索引上），故此处只断言条目本身
    expect(index.chunks).toHaveLength(2);
    const graph = new SpecGraphStore(root).load();
    const derives = graph.edges.filter((e) => e.rel === "derives");
    expect(derives).toHaveLength(1);
    expect(derives[0]).toMatchObject({
      src: "spec:prd:baseline:[PRD]-demo",
      dst: "spec:fsd:baseline:[FSD]-demo",
      rel: "derives",
    });

    // 落盘的基线索引与关系图经 doc_model 域 schema 校验（Python 当前形态）
    const indexOnDisk = BaselineIndexSchema.parse(
      loadYaml(path.join(root.meta, "chunks-index.yaml")),
    );
    expect(indexOnDisk.chunks).toHaveLength(2);
    const graphOnDisk = SpecGraphSchema.parse(
      loadYaml(path.join(root.meta, "specgraph.yaml")),
    );
    // 图中 specs 为数组（不是 Python 早期形态的对象映射）
    expect(Array.isArray(graphOnDisk.specs)).toBe(true);
    expect(graphOnDisk.specs).toHaveLength(2);
    const diskDerives = graphOnDisk.edges.filter((e) => e.rel === "derives");
    expect(diskDerives).toHaveLength(1);
    expect(diskDerives[0]?.metadata?.["source"]).toBe("new-model-cli");

    // docs 仓独立 git：.git 存在且有基线提交
    expect(fs.statSync(path.join(root.root, ".git")).isDirectory()).toBe(
      true,
    );
    const log = gitAt(root.root, ["log", "--format=%s"]);
    expect(log).toContain("initial baseline");

    // 首个 PRD/FSD 根文档含 @id 根 chunk
    const prdText = readNorm(path.join(root.docs, "prd", "[PRD]-demo.md"));
    const fsdText = readNorm(path.join(root.docs, "fsd", "[FSD]-demo.md"));
    expect(prdText).toContain("<!-- @id:[PRD]-demo -->");
    expect(fsdText).toContain("<!-- @id:[FSD]-demo -->");
    // InitResult.files 记录规范化内容
    expect(result.files["project-docs/docs/prd/[PRD]-demo.md"]).toContain(
      "<!-- @id:[PRD]-demo -->",
    );
  });
});

// ---------------------------------------------------------------------------
// :TEST 第 2 条 — 幂等重跑
// ---------------------------------------------------------------------------

describe("幂等重跑", () => {
  it("既有文件字节不变，status=existing，skipped 记录已存在项（:TEST 第 2 条）", () => {
    const base = mkTmp();
    const first = initProject(base, { name: "demo" });
    expect(first.status).toBe("fresh");

    const before = hashTree(path.join(base, "project-docs"));
    const second = initProject(base, { name: "demo" });
    const after = hashTree(path.join(base, "project-docs"));

    // 幂等：既有内容字节不变（哈希集合与逐项哈希全等）
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [rel, hash] of before) {
      expect(after.get(rel), `字节已变：${rel}`).toBe(hash);
    }

    // 重跑返回现状摘要：status=existing、零新建、skipped 记录已存在项
    expect(second.status).toBe("existing");
    expect(second.createdFiles).toEqual([]);
    expect(second.skipped).toContain("project-docs/.meta/chunks-index.yaml");
    expect(second.skipped).toContain("project-docs/.meta/specgraph.yaml");
    expect(second.skipped).toContain(
      "project-docs/docs/prd/[PRD]-demo.md",
    );
    expect(second.skipped).toContain(
      "project-docs/docs/fsd/[FSD]-demo.md",
    );
    expect(second.chunks).toBe(2);
    expect(second.specs).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// :TEST 第 3 条 — gitignore 规则
// ---------------------------------------------------------------------------

describe("unit_host_gitignore | legacy initialization compatibility", () => {
  it("宿主 .gitignore 含 project-docs/；docs 仓内忽略 snapshots/.ait/机器字段（:TEST 第 3 条）", () => {
    const base = mkTmp();
    // 宿主为 git 仓：触发宿主 .gitignore 追加
    gitAt(base, ["init"]);
    const result = initProject(base, { name: "demo" });
    const root = resolveProjectRoot(base);

    // 宿主隔离：project-docs/ 独立成行写入宿主 .gitignore
    const hostIgnore = readNorm(path.join(base, ".gitignore"));
    expect(hostIgnore.split("\n").map((l) => l.trim())).toContain(
      "project-docs/",
    );
    expect(result.files[".gitignore"]).toContain("project-docs/");

    // docs 仓内规则：快照 / .ait / 机器特定配置字段齐备
    const docsIgnore = readNorm(path.join(root.root, ".gitignore"));
    const lines = docsIgnore.split("\n").map((l) => l.trim());
    expect(lines).toContain(".meta/snapshots/");
    expect(lines).toContain(".ait/");
    expect(lines).toContain(".meta/config.local.yaml");
  });
});

// ---------------------------------------------------------------------------
// :TEST 第 4 条 — 宿主非 git 仓
// ---------------------------------------------------------------------------

describe("宿主非 git 仓", () => {
  it("init 正常完成并标注宿主隔离跳过，不报错（:TEST 第 4 条）", () => {
    const base = mkTmp(); // 不做 git init：宿主非 git 仓

    const result = initProject(base, { name: "demo" });

    // 正常完成：fresh 且骨架落盘
    expect(result.status).toBe("fresh");
    expect(fs.existsSync(path.join(base, "project-docs", "docs"))).toBe(
      true,
    );
    // 标注跳过：skipped 记录宿主隔离跳过原因
    expect(
      result.skipped.some((s) => s.includes("宿主非 git 仓")),
    ).toBe(true);
    // init 只建立文档仓，不初始化宿主源码仓。
    expect(fs.existsSync(path.join(base, ".git"))).toBe(false);
    // 不创建宿主 .gitignore
    expect(fs.existsSync(path.join(base, ".gitignore"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 白板推进冒烟 — init 后无需手工建目录推进 version→prd→merge
// ---------------------------------------------------------------------------

describe("白板推进", () => {
  it("init 后直接 version create→简单 prd 写入→merge，全程无需手工建目录（冒烟级）", async () => {
    const base = mkTmp();
    initProject(base, { name: "demo" });
    const root = resolveProjectRoot(base);
    // merge 的 docs 仓提交使用纯 git commit：白板环境未必有全局身份，
    // 测试在 docs 仓内置仓级身份（不依赖、不污染全局配置）
    gitAt(root.root, ["config", "user.name", "ait-test"]);
    gitAt(root.root, ["config", "user.email", "ait-test@localhost"]);

    const vm = new VersionManager(root);
    const nm = new NewModelManager(root);

    // version create：唯一开放版本，空工作区自建
    expect(vm.versionCreate("v0.1").version).toBe("v0.1");

    // 简单 prd 需求写入（内容契约：用户故事 + 编号验收标准）
    const content = [
      "<!-- @id:[PRD]-demo:smoke -->",
      "## smoke 需求",
      "",
      "**用户故事:** 作为用户，我要冒烟验证白板推进。",
      "",
      "### 验收标准",
      "",
      "1. init 后无需手工建目录即可推进到 merge。",
      "",
    ].join("\n");
    const written = await nm.createDocument("prd", "[PRD]-demo:smoke", {
      content,
      skipContext: true,
    });
    expect(written.mode).toBe("written");

    // commit → confirm → merge：全链无需任何手工建目录
    expect(vm.versionCommit("v0.1").committed).toContain(
      "[PRD]-demo:smoke",
    );
    const confirmed = await vm.versionConfirm("v0.1");
    expect(confirmed.passed).toBe(true);
    const merged = await versionMerge(root, "v0.1");
    expect(merged.merged_chunks).toContain("[PRD]-demo:smoke");

    // 落盘事实：smoke chunk 已合入 baseline 文档与索引
    const mergedDoc = readNorm(
      path.join(root.docs, "prd", "[PRD]-demo.md"),
    );
    expect(mergedDoc).toContain("<!-- @id:[PRD]-demo:smoke -->");
    expect(
      new IndexManager(root)
        .loadBaseline()
        .chunks.map((r) => r.id),
    ).toContain("[PRD]-demo:smoke");
  });
});

// ---------------------------------------------------------------------------
// :TEST 第 6 条 — 项目本地 wrapper
// ---------------------------------------------------------------------------

/** 仓库根（tests/ 的上一级）：独立解析 bin 目标，不复用被测实现的路径计算。 */
const REPO_ROOT = path.resolve(import.meta.dirname, "..");

/** 独立解析 ait-core bin 绝对路径（读 package.json 的 bin.ait）。 */
function expectedBin(): string {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf-8"),
  ) as { bin?: string | Record<string, string> };
  const bin = pkg.bin;
  const rel =
    typeof bin === "string" ? bin : (bin?.["ait"] as string | undefined);
  expect(rel, "package.json 缺少 bin.ait").toBeTruthy();
  return path.resolve(REPO_ROOT, rel as string);
}

/** project-docs/.ait 下的两种 wrapper 形态路径（实际只有本平台那一个落盘）。 */
function wrapperPathsOf(base: string): { cmd: string; sh: string } {
  const dir = path.join(base, "project-docs", ".ait");
  return { cmd: path.join(dir, "ait-cli.cmd"), sh: path.join(dir, "ait-cli") };
}

const IS_WINDOWS = process.platform === "win32";
const CMD_REL = "project-docs/.ait/ait-cli.cmd";
const SH_REL = "project-docs/.ait/ait-cli";

/** 本平台 wrapper 相对路径：Windows 只写 `.cmd`，POSIX 只写无扩展名脚本。 */
const CURRENT_REL = IS_WINDOWS ? CMD_REL : SH_REL;
/** 另一平台形态：init 不写、--check 不校验、--refresh-wrapper 不重写。 */
const OTHER_REL = IS_WINDOWS ? SH_REL : CMD_REL;

/** 本平台 wrapper 的绝对路径。 */
function currentWrapperPath(base: string): string {
  return IS_WINDOWS ? wrapperPathsOf(base).cmd : wrapperPathsOf(base).sh;
}

/** 另一平台 wrapper 的绝对路径（断言其不存在）。 */
function otherWrapperPath(base: string): string {
  return IS_WINDOWS ? wrapperPathsOf(base).sh : wrapperPathsOf(base).cmd;
}

/** stderr 仅允许公共 API 进度事件，不能混入业务结果、日志或异常栈。 */
function parseWrapperProgress(stderr: string): CoreProgressEvent[] {
  return stderr.split(/\r?\n/).filter((line) => line.trim() !== "").map((line) => {
    const value: unknown = JSON.parse(line);
    expect(value).toBeTypeOf("object");
    expect(value).not.toBeNull();
    expect(Array.isArray(value)).toBe(false);
    const event = value as CoreProgressEvent;
    expect(Object.keys(event).sort()).toEqual([
      "operation", "operationId", "stage", "status",
    ]);
    for (const field of ["operationId", "operation"] as const) {
      expect(event[field]).toBeTypeOf("string");
      expect(event[field].trim()).not.toBe("");
    }
    expect([
      "read", "validate", "assemble", "write_bundle", "register_delivery",
      "acceptance", "git", "persist",
    ]).toContain(event.stage);
    expect(["started", "completed", "failed"]).toContain(event.status);
    return event;
  });
}

/** 实际执行生成入口；Windows 必须经 cmd，POSIX 直接运行可执行 wrapper。 */
function runWrapper(base: string, args: string[], operation: string | null) {
  const wrapper = currentWrapperPath(base);
  const options = {
    cwd: base,
    encoding: "utf-8" as const,
    stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
    windowsHide: true,
  };
  const result = IS_WINDOWS
    ? spawnSync(
        process.env["ComSpec"] ?? "cmd.exe",
        [
          "/d", "/s", "/c",
          '"' + [wrapper, ...args].map((arg) => '"' + arg + '"').join(" ") + '"',
        ],
        { ...options, windowsVerbatimArguments: true },
      )
    : spawnSync(wrapper, args, options);
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  const progress = parseWrapperProgress(result.stderr);
  if (operation !== null) {
    expect(progress.length).toBeGreaterThan(0);
    expect(new Set(progress.map((event) => event.operation))).toEqual(new Set([operation]));
    expect(new Set(progress.map((event) => event.operationId)).size).toBe(1);
    expect(progress.some((event) => event.status === "failed")).toBe(false);
    const started = progress.findIndex((event) =>
      event.stage === "validate" && event.status === "started",
    );
    const completed = progress.findIndex((event) =>
      event.stage === "validate" && event.status === "completed",
    );
    expect(started).toBeGreaterThanOrEqual(0);
    expect(completed).toBeGreaterThan(started);
  }
  const lines = result.stdout.trim().split(/\r?\n/);
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toBe("");
  return {
    status: result.status,
    payload: JSON.parse(lines[0]!) as Record<string, unknown>,
    progress,
  };
}

/** 记录目录与文件元数据，捕获 check 重写同字节内容或改变执行位的行为。 */
function snapshotTree(base: string) {
  const snapshot = new Map<
    string, { mode: number; mtime: number; hash: string | null }
  >();
  const walk = (current: string): void => {
    const stat = fs.lstatSync(current);
    snapshot.set(path.relative(base, current), {
      mode: stat.mode,
      mtime: stat.mtimeMs,
      hash: stat.isFile()
        ? createHash("sha256").update(fs.readFileSync(current)).digest("hex")
        : null,
    });
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(current)) walk(path.join(current, name));
    }
  };
  walk(base);
  return snapshot;
}

/** 仅用于模板断言，不调用被测实现的引用函数。 */
function quoteWrapperTarget(target: string): string {
  return IS_WINDOWS
    ? '"' + target.replace(/%/g, "%%") + '"'
    : "'" + target.replace(/'/g, "'\\''") + "'";
}

describe("wrapper", () => {
  it(`init 只写本平台 wrapper（${CURRENT_REL}）并转发到 ait-core bin（:TEST 第 6 条）`, () => {
    const base = mkTmp();
    const result = initProject(base, { name: "demo" });
    const current = currentWrapperPath(base);
    const bin = expectedBin();

    // 只写本平台形态：另一平台 wrapper 不被预写，也不出现在 createdFiles
    expect(fs.existsSync(current)).toBe(true);
    expect(fs.existsSync(otherWrapperPath(base))).toBe(false);
    expect(result.createdFiles).toContain(CURRENT_REL);
    expect(result.createdFiles).not.toContain(OTHER_REL);

    if (IS_WINDOWS) {
      // Windows wrapper 显式调用 Node，禁用延迟展开并透传退出码。
      const cmd = readNorm(current);
      const cmdLines = cmd.split("\n").map((l) => l.trim());
      expect(cmdLines[0]).toBe("@echo off");
      expect(cmd).toContain("setlocal DisableDelayedExpansion");
      expect(cmd).toContain(
        `${quoteWrapperTarget(process.execPath)} ${quoteWrapperTarget(bin)} %*`,
      );
      expect(cmd.toLowerCase()).toContain("exit /b %errorlevel%");
    } else {
      // POSIX wrapper 显式用 Node 执行 bin，不依赖 bin 的执行位。
      const sh = readNorm(current);
      expect(sh.split("\n")[0]).toBe("#!/bin/sh");
      expect(sh).toContain(
        `exec ${quoteWrapperTarget(process.execPath)} ${quoteWrapperTarget(bin)} "$@"`,
      );
      expect(fs.statSync(current).mode & 0o111).not.toBe(0);
    }

    // wrapper 不入 docs 仓版本控制：docs 仓内 .gitignore 已含 .ait/
    expect(readNorm(path.join(base, "project-docs", ".gitignore"))).toContain(
      ".ait/",
    );
  });

  it("重跑幂等：本平台 wrapper 字节不变、计入 skipped（:TEST 第 6 条）", () => {
    const base = mkTmp();
    const first = initProject(base, { name: "demo" });
    expect(first.createdFiles).toContain(CURRENT_REL);
    expect(first.createdFiles).not.toContain(OTHER_REL);

    const current = currentWrapperPath(base);
    const before = fs.readFileSync(current);
    const hash = createHash("sha256").update(before).digest("hex");

    const second = initProject(base, { name: "demo" });

    expect(
      createHash("sha256").update(fs.readFileSync(current)).digest("hex"),
    ).toBe(hash);
    expect(fs.readFileSync(current).equals(before)).toBe(true);
    expect(second.status).toBe("existing");
    expect(second.createdFiles).toEqual([]);
    expect(second.skipped).toContain(CURRENT_REL);
    // 重跑同样不补写另一平台形态
    expect(fs.existsSync(otherWrapperPath(base))).toBe(false);
    expect(second.skipped).not.toContain(OTHER_REL);
  });

  it("--refresh-wrapper 强制重写本平台 wrapper：删除/写坏后恢复，其余产物不动（:TEST 第 6 条）", () => {
    const base = mkTmp();
    initProject(base, { name: "demo" });
    const current = currentWrapperPath(base);
    const other = otherWrapperPath(base);
    const original = fs.readFileSync(current);

    // 记录其余产物：refresh 只应重写 wrapper
    const indexFile = path.join(
      base,
      "project-docs",
      ".meta",
      "chunks-index.yaml",
    );
    const indexBefore = createHash("sha256")
      .update(fs.readFileSync(indexFile))
      .digest("hex");
    const docsBefore = hashTree(path.join(base, "project-docs", "docs"));
    const metaBefore = hashTree(path.join(base, "project-docs", ".meta"));

    // 删除本平台 wrapper：refresh 应恢复
    fs.rmSync(current);
    const refreshed = refreshWrapper(base);
    expect(refreshed.createdFiles).toContain(CURRENT_REL);
    expect(refreshed.createdFiles).not.toContain(OTHER_REL);
    expect(refreshed.status).toBe("existing");
    expect(fs.existsSync(current)).toBe(true);
    expect(fs.readFileSync(current).equals(original)).toBe(true);

    // 写坏本平台 wrapper（模拟安装路径变更后的陈旧 wrapper）：refresh 应强制重写
    fs.writeFileSync(
      current,
      IS_WINDOWS ? "@echo off\nrem tampered\n" : "#!/bin/sh\n# tampered\n",
      "utf-8",
    );
    const refreshedAgain = refreshWrapper(base);
    expect(refreshedAgain.createdFiles).toContain(CURRENT_REL);
    expect(fs.readFileSync(current).equals(original)).toBe(true);
    expect(readNorm(current)).not.toContain("tampered");
    // 另一平台形态始终不被创建
    expect(fs.existsSync(other)).toBe(false);

    // 其余既有产物字节不变
    expect(
      createHash("sha256").update(fs.readFileSync(indexFile)).digest("hex"),
    ).toBe(indexBefore);
    expect(hashTree(path.join(base, "project-docs", "docs"))).toEqual(docsBefore);

    // init 的等价入口 --refresh-wrapper：同样强制重写本平台文件（不只认顶层函数）
    fs.rmSync(current);
    const viaInit = initProject(base, { name: "demo", refreshWrapper: true });
    expect(viaInit.createdFiles).toContain(CURRENT_REL);
    expect(viaInit.createdFiles).not.toContain(OTHER_REL);
    expect(fs.readFileSync(current).equals(original)).toBe(true);
    expect(fs.existsSync(other)).toBe(false);
    expect(hashTree(path.join(base, "project-docs", "docs"))).toEqual(docsBefore);
    expect(hashTree(path.join(base, "project-docs", ".meta"))).toEqual(metaBefore);
  });

  it("--check 只要求本平台 wrapper 且零写入（:TEST 第 6 条）", () => {
    const base = mkTmp();
    initProject(base, { name: "demo" });
    const current = currentWrapperPath(base);
    const other = otherWrapperPath(base);

    // 齐备时 ok=true、无 missing：另一平台 wrapper 缺失不算未就绪
    const healthy = checkProject(base);
    expect(healthy.ok).toBe(true);
    expect(healthy.missing).toEqual([]);
    expect(healthy.missing).not.toContain(OTHER_REL);
    expect(initProject(base, { name: "demo", check: true }).skipped).toEqual(
      [],
    );

    // 删除本平台 wrapper：missing 精确报告该文件
    fs.rmSync(current);
    const broken = checkProject(base);
    expect(broken.ok).toBe(false);
    expect(broken.missing).toContain(CURRENT_REL);
    expect(broken.missing).not.toContain(OTHER_REL);

    // 零写入：--check 不重建 wrapper、不新建骨架、不改动任何既有文件
    const before = hashTree(path.join(base, "project-docs"));
    const checked = initProject(base, { name: "demo", check: true });
    const after = hashTree(path.join(base, "project-docs"));
    expect(fs.existsSync(current)).toBe(false);
    expect(checked.createdFiles).toEqual([]);
    expect(checked.status).toBe("existing");
    expect(checked.skipped).toContain(`check: ${CURRENT_REL}`);
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [rel, hash] of before) {
      expect(after.get(rel), `--check 意外写入：${rel}`).toBe(hash);
    }

    // 白板目录上 --check 同样零写入：不创建 project-docs
    const blank = mkTmp();
    const blankCheck = initProject(blank, { check: true });
    expect(blankCheck.createdFiles).toEqual([]);
    expect(blankCheck.skipped.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(blank, "project-docs"))).toBe(false);

    // 补齐本平台 wrapper 后 check 恢复 ok（另一平台仍缺失，不构成未就绪）
    refreshWrapper(base);
    expect(checkProject(base).ok).toBe(true);
    expect(fs.existsSync(current)).toBe(true);
    expect(fs.existsSync(other)).toBe(false);
  });

  it("实际 wrapper 在空格/Unicode 目录保留 cwd、完整参数、单 JSON 与退出码（:TEST 第 8 条）", () => {
    const base = path.join(mkTmp(), "项目 空格 '入口");
    fs.mkdirSync(base);
    initProject(base, { name: "demo" });
    new VersionManager(resolveProjectRoot(base)).versionCreate("v0.17");
    const before = snapshotTree(base);

    expect(runWrapper(base, ["--version"], "project.documentVersion")).toMatchObject({
      status: 0,
      payload: { ok: true, data: { version: "v0.17" } },
    });
    expect(runWrapper(base, ["init", "--check"], "project.init")).toMatchObject({
      status: 0,
      payload: { ok: true, data: { ok: true, missing: [] } },
    });
    const invalid = runWrapper(base, ["init", "--未知 参数"], null);
    expect(invalid.status).toBeGreaterThan(0);
    expect(invalid.status).toBe(1);
    expect(invalid.payload).toMatchObject({
      ok: false,
      code: "USAGE_ERROR",
      error: "未知 flag：--未知 参数",
    });
    // 参数解析在调用公共 API 之前拒绝，没有虚构的阶段进度。
    expect(invalid.progress).toEqual([]);
    expect(snapshotTree(base)).toEqual(before);
  });

  it.each(["旧 Python", "旧包入口", "任意损坏脚本"])(
    "--check 拒绝%s且不执行，refresh 恢复真实入口并保留其余字节（:TEST 第 9 条）",
    (kind) => {
      const base = mkTmp();
      initProject(base, { name: "demo" });
      const current = currentWrapperPath(base);
      const original = fs.readFileSync(current);
      const marker = path.join(base, "wrapper-executed.txt");
      let broken: string;
      if (kind === "旧 Python") {
        broken = IS_WINDOWS
          ? '@echo off\r\npython "old-ait.py" %*\r\n'
          : '#!/bin/sh\nexec python "old-ait.py" "$@"\n';
      } else if (kind === "旧包入口") {
        const oldBin = path.join(base, "old-bin.js");
        fs.copyFileSync(expectedBin(), oldBin);
        broken = readNorm(current).replace(
          quoteWrapperTarget(expectedBin()), quoteWrapperTarget(oldBin),
        );
      } else {
        broken = IS_WINDOWS
          ? '@echo off\r\n> "' + marker + '" echo executed\r\n'
          : '#!/bin/sh\nprintf executed > ' + quoteWrapperTarget(marker) + '\n';
      }
      fs.writeFileSync(current, broken, "utf-8");
      const before = snapshotTree(base);
      const repeated = initProject(base, { name: "demo" });
      expect(repeated.createdFiles).toEqual([]);
      expect(repeated.skipped).toContain(CURRENT_REL);
      expect(fs.readFileSync(current, "utf-8")).toBe(broken);
      expect(snapshotTree(base)).toEqual(before);
      expect(checkProject(base)).toEqual({ ok: false, missing: [CURRENT_REL] });
      const checked = initProject(base, { name: "demo", check: true });
      expect(checked.createdFiles).toEqual([]);
      expect(checked.skipped).toContain('check: ' + CURRENT_REL);
      expect(snapshotTree(base)).toEqual(before);
      expect(fs.existsSync(marker)).toBe(false);

      const unchanged = hashTree(base);
      unchanged.delete(CURRENT_REL);
      const refreshed = refreshWrapper(base);
      expect(refreshed.createdFiles).toEqual([CURRENT_REL]);
      expect(Object.keys(refreshed.files)).toEqual([CURRENT_REL]);
      expect(fs.readFileSync(current)).toEqual(original);
      expect(checkProject(base)).toEqual({ ok: true, missing: [] });
      expect(runWrapper(base, ["--version"], "project.documentVersion")).toMatchObject({
        status: 0, payload: { ok: true },
      });
      const after = hashTree(base);
      after.delete(CURRENT_REL);
      expect(after).toEqual(unchanged);
    },
  );

  it("--check 允许模板 LF/CRLF 差异且保持原字节", () => {
    const base = mkTmp();
    initProject(base, { name: "demo" });
    const wrapper = currentWrapperPath(base);
    const normalized = readNorm(wrapper);
    fs.writeFileSync(wrapper, IS_WINDOWS ? normalized : normalized.replace(/\n/g, "\r\n"));
    const before = snapshotTree(base);
    expect(checkProject(base)).toEqual({ ok: true, missing: [] });
    expect(snapshotTree(base)).toEqual(before);
  });

  it("--check 报告本例包副本的 Node/bin 目标缺失，不改动真实 Node", async () => {
    const packageCopy = path.join(mkTmp(), "安装 包副本");
    fs.mkdirSync(packageCopy);
    fs.copyFileSync(
      path.join(REPO_ROOT, "package.json"), path.join(packageCopy, "package.json"),
    );
    fs.cpSync(path.join(REPO_ROOT, "src"), path.join(packageCopy, "src"), {
      recursive: true,
    });
    // The Git runner's compiled synckit worker is a package runtime artifact;
    // copy it alongside the source fixture so initProject exercises the same
    // source-relative layout as the installed package.
    fs.mkdirSync(path.join(packageCopy, "dist/src/git"), { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, "dist/src/git/worker.js"),
      path.join(packageCopy, "dist/src/git/worker.js"),
    );
    fs.symlinkSync(
      path.join(REPO_ROOT, "node_modules"),
      path.join(packageCopy, "node_modules"),
      "junction",
    );
    const binCopy = path.join(packageCopy, path.relative(REPO_ROOT, expectedBin()));
    fs.mkdirSync(path.dirname(binCopy), { recursive: true });
    fs.copyFileSync(expectedBin(), binCopy);
    const nodeCopy = path.join(packageCopy, path.basename(process.execPath));
    fs.copyFileSync(process.execPath, nodeCopy);
    const fixture = await import(
      path.join(packageCopy, "src/init/init-manager.ts").split(path.sep).join("/")
    ) as typeof import("../src/init/init-manager.js");
    const base = mkTmp();
    const nodeDescriptor = Object.getOwnPropertyDescriptor(process, "execPath")!;
    try {
      Object.defineProperty(process, "execPath", { ...nodeDescriptor, value: nodeCopy });
      fixture.initProject(base, { name: "demo" });
      expect(fixture.checkProject(base)).toEqual({ ok: true, missing: [] });
      for (const target of [nodeCopy, binCopy]) {
        fs.renameSync(target, target + ".unavailable");
        try {
          const before = snapshotTree(base);
          const checked = fixture.checkProject(base);
          expect(checked.ok).toBe(false);
          expect(checked.missing).toContain(CURRENT_REL);
          expect(checked.missing).toContain(
            path.relative(base, target).split(path.sep).join("/"),
          );
          expect(snapshotTree(base)).toEqual(before);
        } finally {
          fs.renameSync(target + ".unavailable", target);
        }
        expect(fixture.checkProject(base)).toEqual({ ok: true, missing: [] });
      }
    } finally {
      Object.defineProperty(process, "execPath", nodeDescriptor);
    }
  });

  it.skipIf(IS_WINDOWS)("POSIX --check 拒绝缺执行位的 wrapper，refresh 后可直接执行", () => {
    const base = mkTmp();
    initProject(base, { name: "demo" });
    const wrapper = currentWrapperPath(base);
    fs.chmodSync(wrapper, 0o644);
    const before = snapshotTree(base);
    expect(checkProject(base)).toEqual({ ok: false, missing: [CURRENT_REL] });
    expect(snapshotTree(base)).toEqual(before);
    refreshWrapper(base);
    expect(fs.statSync(wrapper).mode & 0o111).not.toBe(0);
    expect(checkProject(base)).toEqual({ ok: true, missing: [] });
    expect(runWrapper(base, ["--version"], "project.documentVersion")).toMatchObject({
        status: 0, payload: { ok: true },
      });
  });
});

// ---------------------------------------------------------------------------
// :TEST 第 5/7 条 — Python 版 ait 真实仓库副本上 init 不改写 .meta
// ---------------------------------------------------------------------------

const REPO_PROJECT_DOCS = path.join(REPO_ROOT, "project-docs");

function initData<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}
const EMPTY_GRAPH_ROWS = {
  nodes: [],
  edges: [],
  artifacts: [],
  testCoverage: [],
  interfaceExports: [],
  dependencyUses: [],
};

/** Use the canonical /1 graph as historical input in an initialized project. */
function installHistoricalGraph(project: Protocol.ProjectContext): string {
  const graphPath = path.join(project.metaRoot, "specgraph.yaml");
  const graph = initData(encodeIndexedGraph(EMPTY_GRAPH_ROWS), "encode the historical /1 graph");
  fs.writeFileSync(graphPath, graph);
  return graphPath;
}

async function withNativeInit<T>(work: (input: { base: string; cwd: string; home: string; project: Protocol.ProjectContext;
  entrypoint: { nodePath: string; binPath: string } }) => Promise<T>): Promise<T> {
  if (initTimedOut || nativeInitInProgress)
    throw new Error("Prior initialization fixture is still active; its original environment cannot be replaced");
  const base = mkTmp(), home = path.join(base, "private-home"), cwd = path.join(base, "项目 空格 initialized");
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  const project = { cwd, docsRoot: path.join(cwd, "project-docs", "docs"), metaRoot: path.join(cwd, "project-docs", ".meta") };
  const changes: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
    GIT_AUTHOR_NAME: "isolated-init", GIT_AUTHOR_EMAIL: "init@example.invalid", GIT_COMMITTER_NAME: "isolated-init", GIT_COMMITTER_EMAIL: "init@example.invalid" };
  const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_CONFIG_PARAMETERS"];
  const previous = new Map([...Object.keys(changes), ...cleared].map((key) => [key, process.env[key]]));
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof os;
  const homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home); syncBuiltinESMExports();
  Object.assign(process.env, changes); for (const key of cleared) delete process.env[key];
  nativeInitInProgress = true;
  try { return await work({ base, cwd, home, project, entrypoint: { nodePath: process.execPath, binPath: expectedBin() } }); }
  catch (error) {
    for (const dir of tmpDirs) retainedInitFixtures.add(dir);
    console.error(JSON.stringify({ initFixture: base, home, cwd, retainedInitFixtures: [...retainedInitFixtures],
      error: error instanceof Error ? error.message : String(error) })); throw error;
  }
  finally {
    if (initTimedOut) {
      for (const dir of tmpDirs) retainedInitFixtures.add(dir);
      console.error(JSON.stringify({ initFixtureSettledAfterTimeout: true, base, home, cwd,
        retainedInitFixtures: [...retainedInitFixtures] }));
    } else {
      homeSpy.mockRestore(); syncBuiltinESMExports();
      for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      nativeInitInProgress = false;
    }
  }
}
describe("quality_init_tests", () => {
  it("owns fresh outside paths and a private Git HOME, rejecting unknown input before file writes", async () => {
    await withNativeInit(async ({ base, cwd, home, project, entrypoint }) => {
      const relativeBase = path.relative(REPO_ROOT, base);
      expect(path.isAbsolute(relativeBase) || relativeBase === ".." || relativeBase.startsWith(".." + path.sep)).toBe(true);
      expect(os.homedir()).toBe(home); expect(process.env.GIT_CONFIG_GLOBAL).toBe(path.join(home, "gitconfig"));
      const before = snapshotTree(base);
      const rejected = await initializeProject({ cwd, entrypoint, force: true } as Parameters<typeof initializeProject>[0]);
      expect(rejected).toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
      expect(fs.existsSync(project.docsRoot)).toBe(false); expect(snapshotTree(base)).toEqual(before);
    });
  });
});

describe("unit_root_resolve", () => {
  it("retains exact four paths, absence, malformed skeleton and internal-cwd distinctions without upward search or writes", async () => {
    await withNativeInit(async ({ cwd, project }) => {
      expect(() => resolveProjectRoot(cwd)).toThrowError(expect.objectContaining({ code: "NOT_AT_PROJECT_ROOT" }));
      fs.mkdirSync(project.docsRoot, { recursive: true });
      expect(() => resolveProjectRoot(cwd)).toThrowError(expect.objectContaining({ code: "PROJECT_DOCS_MALFORMED" }));
      fs.mkdirSync(project.metaRoot);
      const child = path.join(cwd, "nested"); fs.mkdirSync(child);
      const before = snapshotTree(cwd), actual = resolveProjectRoot(cwd);
      expect(actual).toEqual({ cwd, root: path.join(cwd, "project-docs"), docs: project.docsRoot, meta: project.metaRoot });
      expect(Object.values(actual).every(path.isAbsolute)).toBe(true); expect(resolveProjectRoot(cwd)).toEqual(actual);
      for (const inside of [actual.root, actual.docs, actual.meta]) expect(() => resolveProjectRoot(inside))
        .toThrowError(expect.objectContaining({ code: "CWD_INSIDE_PROJECT_DOCS" }));
      expect(() => resolveProjectRoot(child)).toThrowError(expect.objectContaining({ code: "NOT_AT_PROJECT_ROOT" }));
      expect(snapshotTree(cwd)).toEqual(before);
    });
  });

  it("reports an actual lstat permission refusal without changing the project", async () => {
    await withNativeInit(async ({ cwd, project }) => {
      fs.mkdirSync(project.docsRoot, { recursive: true }); fs.mkdirSync(project.metaRoot);
      const before = snapshotTree(cwd), mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
      const original = mutableFs.lstatSync;
      const spy = vi.spyOn(mutableFs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: unknown) => {
        if (path.resolve(String(file)) === path.resolve(project.docsRoot)) throw Object.assign(new Error("controlled actual lstat denial"), { code: "EACCES" });
        return Reflect.apply(original, mutableFs, options === undefined ? [file] : [file, options]);
      }) as typeof fs.lstatSync);
      syncBuiltinESMExports();
      try {
        expect(() => resolveProjectRoot(cwd)).toThrowError(expect.objectContaining({ code: "READ_FAILED", file: project.docsRoot }));
      } finally { spy.mockRestore(); syncBuiltinESMExports(); }
      expect(snapshotTree(cwd)).toEqual(before);
    });
  });
});

describe("unit_init_manager", () => {
  it("initializes an actual empty profile and repeats without fake PRD/FSD, new commits or byte changes", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      const first = initData(await initializeProject({ cwd, name: "empty_demo", entrypoint }), "new baseline initialization");
      expect(first).toMatchObject({ context: project, projectModel: "spec-evolution/1", specificationState: "empty" });
      const baseline = initData(await readSpecSnapshot({ project, version: { kind: "baseline" } }), "actual empty baseline");
      expect(loadYaml(path.join(project.metaRoot, "specgraph.yaml"))).toEqual({ schema: "ait-specgraph/2", ...EMPTY_GRAPH_ROWS });
      expect(baseline).toMatchObject({ graphSchema: "ait-specgraph/2", chunks: [], documents: [], edges: [], artifacts: [], testCoverage: [] });
      expect(hashTree(project.docsRoot).size).toBe(0);
      expect(fs.existsSync(path.join(cwd, ".git"))).toBe(false); expect(fs.existsSync(path.join(cwd, ".gitignore"))).toBe(false);
      const docs = path.dirname(project.docsRoot), head = gitAt(docs, ["rev-parse", "HEAD"]).trim(), before = snapshotTree(cwd);
      expect(path.resolve(gitAt(docs, ["rev-parse", "--show-toplevel"]).trim())).toBe(path.resolve(docs));
      const second = initData(await initializeProject({ cwd, name: "empty_demo", entrypoint }), "ordinary initialized project repeat");
      expect(second.created).toEqual([]); expect(second.context).toEqual(project);
      expect(second.skipped).toEqual(expect.arrayContaining([
        "project-docs/.meta/chunks-index.yaml", "project-docs/.meta/specgraph.yaml",
        "project-docs/.gitignore", "project-docs/.git", CURRENT_REL,
      ]));
      expect(gitAt(docs, ["rev-parse", "HEAD"]).trim()).toBe(head); expect(snapshotTree(cwd)).toEqual(before);
      expect(initData(await inspectProject({ cwd, entrypoint }), "read actual ready empty project")).toMatchObject({ ready: true, initialized: true,
        projectModel: "spec-evolution/1", specificationState: "empty" });
      expect(snapshotTree(cwd)).toEqual(before);
    });
  });

  it("inspects uninitialized and ready projects from files and shared repository configuration without Git or writes", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      const blankBefore = snapshotTree(cwd);
      const blank = initData(await inspectProject({ cwd }), "uninitialized project inspection");
      expect(blank).toEqual({ cwd, ready: false, initialized: false, context: null,
        repositories: null, issues: [], projectModel: null, specificationState: "uninitialized" });
      expect(snapshotTree(cwd)).toEqual(blankBefore);

      initData(await initializeProject({ cwd, entrypoint }), "empty initialization with default name");
      const repositories = {
        hostUrl: "https://example.invalid/team/source.git", docsUrl: "https://example.invalid/team/specs.git",
        hostBranch: "code-main", docsBranch: "spec-main",
      };
      initData(await writeRepositories({ project, value: repositories }), "shared repository configuration");
      const before = snapshotTree(cwd);
      const git = vi.spyOn(Git, "runGit").mockRejectedValue(new Error("Project inspection must only read files"));
      const gitSync = vi.spyOn(Git, "runGitSync").mockImplementation(() => { throw new Error("Project inspection must only read files"); });
      try {
        for (const input of [{ cwd }, { cwd, entrypoint }]) {
          const inspected = initData(await inspectProject(input), "file-only ready project inspection");
          expect(inspected).toEqual({ cwd, ready: true, initialized: true, context: project,
            repositories, issues: [], projectModel: "spec-evolution/1", specificationState: "empty" });
          expect(inspected).not.toHaveProperty("host");
          expect(inspected).not.toHaveProperty("docs");
        }
        expect(git).not.toHaveBeenCalled();
        expect(gitSync).not.toHaveBeenCalled();
      } finally {
        git.mockRestore();
        gitSync.mockRestore();
      }
      expect(snapshotTree(cwd)).toEqual(before);
    });
  });

  it("retains an existing populated legacy project and its metadata without rebuilding history", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      initProject(cwd, { name: "existing_demo" });
      const before = snapshotTree(cwd);
      const docs = path.dirname(project.docsRoot), head = gitAt(docs, ["rev-parse", "HEAD"]).trim();
      const result = initData(await initializeProject({ cwd, name: "different_name", entrypoint }), "existing populated initialization");
      expect(result).toMatchObject({ context: project, created: [], wrapper: currentWrapperPath(cwd),
        projectModel: "legacy-v019", specificationState: "populated" });
      const inspected = initData(await inspectProject({ cwd, entrypoint }), "existing populated project inspection");
      expect(inspected).toMatchObject({ ready: true, initialized: true, context: project,
        projectModel: "legacy-v019", specificationState: "populated", issues: [] });
      expect(snapshotTree(cwd)).toEqual(before);
      expect(gitAt(docs, ["rev-parse", "HEAD"]).trim()).toBe(head);
      expect(fs.existsSync(path.join(project.docsRoot, "prd", "[PRD]-different_name.md"))).toBe(false);
    });
  });

  it("fills a missing local wrapper during ordinary init while preserving all specifications and metadata", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      initData(await initializeProject({ cwd, entrypoint }), "initialize before missing wrapper");
      const wrapper = currentWrapperPath(cwd), original = fs.readFileSync(wrapper);
      fs.rmSync(wrapper);
      const before = hashTree(cwd);
      const inspected = initData(await inspectProject({ cwd, entrypoint }), "missing local wrapper inspection");
      expect(inspected).toMatchObject({ ready: false, initialized: true, specificationState: "empty",
        issues: [expect.objectContaining({ code: "PROJECT_NOT_READY", file: wrapper })] });
      const result = initData(await initializeProject({ cwd, entrypoint }), "ordinary init fills missing wrapper");
      expect(result.created).toEqual([CURRENT_REL]);
      expect(fs.readFileSync(wrapper)).toEqual(original);
      const after = hashTree(cwd); after.delete(CURRENT_REL);
      expect(after).toEqual(before);
      expect(hashTree(project.docsRoot).size).toBe(0);
      expect(fs.existsSync(otherWrapperPath(cwd))).toBe(false);
    });
  });

  it("preserves a valid Node wrapper and historical /1 graph until an explicit refresh replaces only the wrapper", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      initData(await initializeProject({ cwd, entrypoint }), "initialize before loading the historical graph");
      const graphPath = installHistoricalGraph(project);
      const initialGraph = fs.readFileSync(graphPath);
      const baselineRef = { kind: "baseline" } as const;
      const baseline = initData(await readSpecSnapshot({ project, version: baselineRef }), "read historical /1 baseline");
      expect(baseline).toMatchObject({ profile: "spec-evolution/1", chunks: [], edges: [] });
      expect(baseline).not.toHaveProperty("graphSchema");
      const alternateBin = path.join(cwd, "另一个 包入口.js");
      fs.copyFileSync(entrypoint.binPath, alternateBin);
      const alternateEntrypoint = { nodePath: entrypoint.nodePath, binPath: alternateBin };
      initData(await refreshProjectWrapper({ cwd, entrypoint: alternateEntrypoint }), "explicit alternate Node wrapper");
      const wrapper = currentWrapperPath(cwd), alternateBytes = fs.readFileSync(wrapper), before = snapshotTree(cwd);

      const repeated = initData(await initializeProject({ cwd, entrypoint }), "ordinary init preserves valid local entrypoint");
      expect(repeated.created).toEqual([]);
      expect(repeated.skipped).toContain(CURRENT_REL);
      expect(fs.readFileSync(wrapper)).toEqual(alternateBytes);
      expect(snapshotTree(cwd)).toEqual(before);
      expect(initData(await inspectProject({ cwd }), "inspect stored Node target")).toMatchObject({
        ready: true, projectModel: "spec-evolution/1", specificationState: "empty",
      });
      expect(initData(await inspectProject({ cwd, entrypoint }), "inspect requested Node target")).toMatchObject({ ready: false,
        issues: [expect.objectContaining({ code: "PROJECT_NOT_READY", file: wrapper })] });
      expect(snapshotTree(cwd)).toEqual(before);

      const unchanged = hashTree(cwd); unchanged.delete(CURRENT_REL);
      const refreshed = initData(await refreshProjectWrapper({ cwd, entrypoint }), "explicit Node wrapper refresh");
      expect(refreshed).toMatchObject({ created: [CURRENT_REL], wrapper, projectModel: "spec-evolution/1", specificationState: "empty" });
      expect(fs.readFileSync(wrapper)).not.toEqual(alternateBytes);
      const after = hashTree(cwd); after.delete(CURRENT_REL);
      expect(after).toEqual(unchanged);
      expect(initData(await inspectProject({ cwd, entrypoint }), "refreshed local entrypoint").ready).toBe(true);
      expect(fs.readFileSync(graphPath)).toEqual(initialGraph);
      expect(loadYaml(graphPath)).toEqual({ schema: "ait-specgraph/1", ...EMPTY_GRAPH_ROWS });
      expect(initData(await readSpecSnapshot({ project, version: baselineRef }), "read /1 baseline after check and refresh")).toEqual(baseline);
    });
  });

  it("rejects an old Python wrapper without executing or replacing it, then accepts an explicit refresh", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, entrypoint }) => {
      initData(await initializeProject({ cwd, entrypoint }), "initialize before old wrapper check");
      const wrapper = currentWrapperPath(cwd), original = fs.readFileSync(wrapper);
      const python = IS_WINDOWS ? '@echo off\r\npython "old-ait.py" %*\r\n' : '#!/bin/sh\nexec python "old-ait.py" "$@"\n';
      fs.writeFileSync(wrapper, python, "utf8");
      const before = snapshotTree(cwd);
      expect(initData(await inspectProject({ cwd }), "old Python wrapper inspection")).toMatchObject({ ready: false,
        issues: [expect.objectContaining({ code: "PROJECT_NOT_READY", file: wrapper })] });
      expect(await initializeProject({ cwd, entrypoint })).toMatchObject({ ok: false, code: "PROJECT_NOT_READY",
        details: { effect: "none", issues: [expect.objectContaining({ file: wrapper })] } });
      expect(snapshotTree(cwd)).toEqual(before);
      initData(await refreshProjectWrapper({ cwd, entrypoint }), "explicit Python-to-Node wrapper replacement");
      expect(fs.readFileSync(wrapper)).toEqual(original);
      expect(initData(await inspectProject({ cwd, entrypoint }), "current Node wrapper inspection").ready).toBe(true);
    });
  });

  it("reports invalid baseline content and rejects repeated init without changing the damaged sources", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      initData(await initializeProject({ cwd, entrypoint }), "initialize before invalid baseline check");
      const graph = path.join(project.metaRoot, "specgraph.yaml");
      fs.writeFileSync(graph, "specs: [broken\n", "utf8");
      const before = snapshotTree(cwd);
      const inspected = initData(await inspectProject({ cwd, entrypoint }), "invalid baseline inspection");
      expect(inspected).toMatchObject({ ready: false, initialized: true, specificationState: "invalid" });
      expect(inspected.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ severity: "block", file: expect.stringContaining("specgraph.yaml") }),
      ]));
      expect(await initializeProject({ cwd, entrypoint })).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
      expect(snapshotTree(cwd)).toEqual(before);
    });
  });

  it("rejects invalid cwd and an unavailable entrypoint before writing a project", async () => {
    await withNativeInit(async ({ cwd, entrypoint }) => {
      const before = snapshotTree(cwd);
      expect(await initializeProject({ cwd: "relative-project", entrypoint })).toMatchObject({ ok: false, code: "INVALID_PATH", details: { effect: "none" } });
      const missing = path.join(cwd, "missing Node.exe");
      const rejected = await initializeProject({ cwd, entrypoint: { nodePath: missing, binPath: entrypoint.binPath } });
      expect(rejected).toMatchObject({ ok: false, code: "SOURCE_MISSING", details: { effect: "none",
        issues: [expect.objectContaining({ code: "SOURCE_MISSING", file: missing })] } });
      expect(snapshotTree(cwd)).toEqual(before);
    });
  });

  it("reports the actual documentation Git failure and retains the files already created", async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      const owned = path.join(cwd, "user-note.txt"), bytes = Buffer.from("用户文件\r\n", "utf8");
      fs.writeFileSync(owned, bytes);
      const git = vi.spyOn(Git, "runGit").mockResolvedValue({ status: 128, signal: null,
        stdout: "", stderr: "fatal: cannot initialize documentation repository: Permission denied\n" });
      try {
        const failed = await initializeProject({ cwd, entrypoint });
        const message = "Documentation repository initialization failed: fatal: cannot initialize documentation repository: Permission denied";
        expect(failed).toEqual({ ok: false, code: "GIT_FAILED", error: message,
          details: { issues: [{ code: "GIT_FAILED", message, severity: "block", file: path.dirname(project.docsRoot) }],
            retryable: false, effect: "partial" } });
        expect(git).toHaveBeenCalledTimes(1);
        expect(git.mock.calls[0]?.[0]).toBe(path.dirname(project.docsRoot));
        expect(git.mock.calls[0]?.[1]).toEqual(["init", "--template=", "--initial-branch=main", "."]);
        expect(fs.readFileSync(owned)).toEqual(bytes);
        expect(fs.existsSync(path.join(project.metaRoot, "chunks-index.yaml"))).toBe(true);
        expect(fs.existsSync(path.join(project.metaRoot, "specgraph.yaml"))).toBe(true);
        expect(fs.existsSync(currentWrapperPath(cwd))).toBe(true);
        expect(fs.existsSync(path.join(cwd, "project-docs", ".git"))).toBe(false);
      } finally { git.mockRestore(); }
    });
  });
});

describe("unit_host_gitignore | actual policy and repeated native initialization", () => {
  it("isolates the docs repository and root tarballs while retaining nested files, source ownership and original bytes", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      gitAt(cwd, ["init", "--quiet", "--template=", "--initial-branch=main"]);
      const policyBytes = fs.readFileSync(path.join(REPO_ROOT, ".gitignore"));
      const hostIgnore = path.join(cwd, ".gitignore");
      fs.writeFileSync(hostIgnore, policyBytes);
      const archive = Buffer.from([0x1f, 0x8b, 0x00, 0xff, 0x41, 0x49, 0x54]);
      const archivePath = path.join(cwd, "existing-package.tgz");
      fs.writeFileSync(archivePath, archive);
      const ownedFiles = ["src/main.ts", "tests/main.test.ts", "README.md", "docs/reference.md",
        "package.json", "tsconfig.json", "vitest.config.ts", "nested/ordinary.txt", "nested/package.tgz"];
      for (const relative of ownedFiles) {
        const absolute = path.join(cwd, relative);
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, `owned fixture ${relative}\r\n`);
      }
      const ownedBefore = new Map(ownedFiles.map((relative) => [relative, fs.readFileSync(path.join(cwd, relative))]));
      const initialized = initData(await initializeProject({ cwd, name: "host_policy", entrypoint }), "native host ignore initialization");
      expect(initialized.context).toEqual(project);
      expect(fs.readFileSync(hostIgnore)).toEqual(policyBytes);
      expect(fs.readFileSync(archivePath)).toEqual(archive);
      const beforeRepeat = snapshotTree(cwd);
      expect(initData(await initializeProject({ cwd, name: "host_policy", entrypoint }), "same host policy initialization repeat").created).toEqual([]);
      expect(snapshotTree(cwd)).toEqual(beforeRepeat);
      expect(fs.readFileSync(hostIgnore)).toEqual(policyBytes);
      expect(fs.readFileSync(archivePath)).toEqual(archive);
      for (const [relative, bytes] of ownedBefore) expect(fs.readFileSync(path.join(cwd, relative)), relative).toEqual(bytes);

      const docs = path.dirname(project.docsRoot), note = "docs/fixture-note.txt";
      fs.writeFileSync(path.join(docs, note), "independent documentation repository\r\n");
      gitAt(docs, ["add", "--", note]);
      expect(gitAt(docs, ["ls-files", "-z"]).split("\0")).toEqual(expect.arrayContaining([note, ".meta/profile.json"]));
      const ignoredPaths = ["project-docs/docs/fixture-note.txt", "project-docs/.git/HEAD", "existing-package.tgz"];
      const checked = spawnSync("git", ["check-ignore", "--no-index", "--", ...ignoredPaths, ...ownedFiles], {
        cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      });
      expect(checked.error).toBeUndefined(); expect(checked.status, checked.stderr).toBe(0);
      expect(checked.stdout.split(/\r?\n/).filter(Boolean).sort()).toEqual([...ignoredPaths].sort());
      gitAt(cwd, ["add", "--", ".gitignore", ...ownedFiles]);
      expect(gitAt(cwd, ["ls-files", "-z"]).split("\0").filter(Boolean).sort()).toEqual([".gitignore", ...ownedFiles].sort());
      expect(fs.readFileSync(hostIgnore)).toEqual(policyBytes); expect(fs.readFileSync(archivePath)).toEqual(archive);
    });
  });
});

describe("module_init_init_tests", () => {
  it("runs the actual wrapper, opens the empty version and begins full PRD discussion without adding template documents", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      initData(await initializeProject({ cwd, name: "workflow_demo", entrypoint }), "actual init for independent module scenario");
      const checked = runWrapper(cwd, ["init", "--check"], "project.init");
      expect(checked).toMatchObject({ status: 0, payload: { ok: true, data: { ok: true, missing: [] } } });
      const graphPath = path.join(project.metaRoot, "specgraph.yaml");
      const baselineGraph = fs.readFileSync(graphPath);
      const baseline = initData(await readSpecSnapshot({ project, version: { kind: "baseline" } }), "read actual /2 baseline before opening");
      expect(baseline).toMatchObject({ graphSchema: "ait-specgraph/2", chunks: [], edges: [], documents: [] });
      const version = "v1.0";
      expect(initData(await openVersion({ project, version }), "actual version creation")).toMatchObject({ version, phase: "empty", basedOn: null });
      const working = initData(await readSpecSnapshot({ project, version: { kind: "version", id: version } }), "read actual /2 working graph");
      expect(working).toMatchObject({
        version: { kind: "version", id: version }, graphSchema: "ait-specgraph/2",
        chunks: [], edges: [], documents: [], artifacts: [], testCoverage: [],
      });
      expect(fs.readFileSync(graphPath)).toEqual(baselineGraph);
      const before = hashTree(cwd), head = gitAt(path.dirname(project.docsRoot), ["rev-parse", "HEAD"]).trim();
      const context = initData(await reviewLayer({ project, layer: "prd", request: "完整讨论新产品需求，不能用初始化样板替代规格。",
        scope: { kind: "prd", file: "prd/[PRD]-workflow_demo.md" } }), "real full PRD discussion");
      expect(typeof context.contextToken).toBe("string"); expect(context.contextToken.length).toBeGreaterThan(0); expect(hashTree(cwd)).toEqual(before);
      expect(initData(await initializeProject({ cwd, name: "workflow_demo", entrypoint }), "valid initialized project after legal version development").created).toEqual([]);
      expect(hashTree(cwd)).toEqual(before); expect(gitAt(path.dirname(project.docsRoot), ["rev-parse", "HEAD"]).trim()).toBe(head);
    });
  });
});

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

/** 拷贝 project-docs 到 <base>/project-docs（跳过 .git/.ait，独立验证本地入口补齐）。 */
function copyProjectDocs(src: string, base: string): string {
  const dst = path.join(base, "project-docs");
  fs.cpSync(src, dst, {
    recursive: true,
    filter: (p) =>
      !p.split(path.sep).some((part) => part === ".git" || part === ".ait"),
  });
  return dst;
}

describe("Python 仓库副本", () => {
  const corpus = corpusProjectDocs();
  if (corpus.existing.length === 0) {
    console.warn(
      `Python 仓库副本用例 skip：AIT_CORPUS_DIRS 未指向任何含 docs/ 与 .meta/ 的 ` +
        `project-docs 目录；配置值 = ${JSON.stringify(corpus.configured)}`,
    );
    it.skip("缺少 Python project-docs 语料，已打印配置原因", () => {});
  }

  for (const src of corpus.existing) {
    it(
      `init 返回 existing，.meta 全部文件字节不变（${src}）`,
      { timeout: 120_000 },
      () => {
        const base = mkTmp();
        // 裸拷贝（不含 .git）：docs 仓缺失时由 init 自行补齐，.meta 必须原样
        copyProjectDocs(src, base);
        const metaDir = path.join(base, "project-docs", ".meta");
        const docsDir = path.join(base, "project-docs", "docs");
        expect(fs.existsSync(metaDir)).toBe(true);

        // 语料自身的根名：init 传同名才不会另建根文档（否则会补写新根，属预期行为）
        const prdRoots = fs
          .readdirSync(path.join(docsDir, "prd"))
          .filter((f) => /^\[PRD\]-[^:]+\.md$/.test(f));
        expect(prdRoots.length).toBeGreaterThan(0);
        const name = String(prdRoots[0])
          .replace(/^\[PRD\]-/, "")
          .replace(/\.md$/, "");

        const before = hashTree(metaDir);
        const docsBefore = hashTree(docsDir);
        expect(before.size).toBeGreaterThan(0);

        const result = initProject(base, { name });

        // 已初始化：status=existing；既有产物零改写，只在 wrapper 缺失时补齐
        expect(result.status).toBe("existing");
        const nonWrapper = result.createdFiles.filter(
          (f) => !f.startsWith("project-docs/.ait/"),
        );
        expect(nonWrapper).toEqual([]);
        for (const rel of Object.keys(result.files)) {
          expect(rel, `既有文件被改写：${rel}`).toMatch(
            /^project-docs\/\.ait\//,
          );
        }

        // .meta 全部文件字节不变（基线索引、关系图、历史版本目录一并比对）
        const after = hashTree(metaDir);
        expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
        for (const [rel, hash] of before) {
          expect(after.get(rel), `.meta 字节已变：${rel}`).toBe(hash);
        }
        // docs 全部文件字节不变
        expect(hashTree(docsDir)).toEqual(docsBefore);

        // wrapper 按需补齐（拷贝时排除了 .ait/）：只写本平台形态，转发目标仍指向 ait-core bin
        const current = currentWrapperPath(base);
        expect(fs.existsSync(current)).toBe(true);
        expect(fs.existsSync(otherWrapperPath(base))).toBe(false);
        expect(result.createdFiles).toContain(CURRENT_REL);
        expect(result.createdFiles).not.toContain(OTHER_REL);
        const currentText = readNorm(current);
        expect(currentText).toContain(quoteWrapperTarget(process.execPath));
        expect(currentText).toContain(quoteWrapperTarget(expectedBin()));
        if (IS_WINDOWS) {
          expect(currentText.split("\n")[0]).toBe("@echo off");
          expect(currentText).toContain("%*");
        } else {
          expect(currentText.split("\n")[0]).toBe("#!/bin/sh");
          expect(currentText).toContain(
            `exec ${quoteWrapperTarget(process.execPath)} ${quoteWrapperTarget(expectedBin())} "$@"`,
          );
        }
      },
    );
  }
});

/** A fixed complete fixture contract, not another product planner. */
function initializedModuleInterface(): string {
  const rejected = (name: string, message: string, code: string) => JSON.stringify({ settled: "rejected", error: { name, message, code } });
  return [
    "#### identity(name)",
    "| 项目 | 本接口契约 |", "| --- | --- |",
    '| 入口与环境 | Node.js >=22 同步 ES module 命名导出 identity，制品 src/native-init.mjs。测试通过 import { identity } from "../src/native-init.mjs" 调用。无第三方依赖、初始化或释放；真实生成和回执完成后才能消费文件。 |',
    '| 签名与类型 | export function identity(name: string): string; 唯一必填 JavaScript string 参数，成功同步返回 string；不是 Promise/信封。非法输入抛 TypeError，其 name/message/code 都是 string。没有隐藏依赖类型。 |',
    '| 输入 | name 必填且无默认；undefined、null、number、boolean、array、object 均因 typeof name !== "string" 拒绝。空串合法，其他字符原样保留，不 trim、不解析URL/路径/凭据。所有字符串遵循相同规则。 |',
    '| 结果 | identity("Ada") 精确返回 "Hello, Ada!"；一般成功等于 "Hello, " + name + "!"，空串返回 "Hello, !"。结果仅证明本次纯函数求值，不证明AIT生成、回执或整体验收完成。 |',
    '| 非法输入 | 非string抛 TypeError，message="string required"、code="USAGE_ERROR"，例如identity(42)。非法输入不返回成功值。 |',
    '| 状态边界 | 函数无可变状态；identity("")合法且返回"Hello, !"，不读取或改变AIT阶段。重复空串输入得到相同结果。 |',
    '| 失败处理 | 调用identity(42)捕获完整TypeError后停止本次求值，不自动重试。下一次合法输入identity("Ada")是独立求值，返回"Hello, Ada!"，无后台任务。 |',
    '| 状态顺序 | 先完成真实文件交付及回执，再import和调用；每次调用独立。成功后可作后续独立调用；抛错不会返回成功值，不推进AIT阶段。规格确认与验收仍由AIT实际owners完成。 |',
    '| 副作用 | 不写文件、Git、图、配置或入参，不启动进程，不访问网络/凭据，不改变共享状态；成功和非法输入均无外部效果。 |',
    '| 重复与并发 | 同参数同版本结果或错误相同；多个纯函数调用互不影响。没有callback、progress、cancel、timeout或重入写入。AIT同项目写调用仍由宿主串行await，不因纯函数可并发扩大权限。 |',
    '| 版本与载体 | 本夹具版本v1.0固定上述结果。Node内存同步函数，无CLI/文件返回/自动兼容回退；制品缺失先停止，不能借旧文件伪造完成。 |',
    '| 完整走查 | 先import真实模块；try identity("Ada")并比较精确字符串，调用identity("")检查空串边界，再try identity(42)并在catch检查error.name/message/code；失败停止本次调用，后续合法输入是独立求值。下方input JSON与expected JSON是可直接消费的具体场景。 |',
    "| 场景 | input JSON | expected JSON | 后续 |", "| --- | --- | --- | --- |",
    '| success | "Ada" | "Hello, Ada!" | 比较精确结果后继续独立调用。 |',
    "| invalid_input | 42 | " + rejected("TypeError", "string required", "USAGE_ERROR") + " | 捕获并停止本次求值。 |",
    '| state_boundary | "" | "Hello, !" | 无可变状态，继续独立调用。 |',
    '| failure_recovery | 42 | ' + rejected("TypeError", "string required", "USAGE_ERROR") + ' | 停止本次错误求值；下一次独立调用identity("Ada")返回"Hello, Ada!"。 |',
    '| compatibility | "Ada" | "Hello, Ada!" | 核对此版本，不改用另一版本。 |',
  ].join("\n") + "\n";
}

function initializedModuleReview(context: Extract<ReturnType<typeof buildInterfaceReviewContext>, { ok: true }>["data"]): InterfaceReviewSubmission {
  const criteria: Record<string, { rows: string[]; required: string[] }> = {
    "D19.01": { rows: ["入口与环境"], required: ["Node.js >=22", "import { identity }", "无第三方依赖"] },
    "D19.02": { rows: ["输入"], required: ["必填且无默认", "undefined", "空串合法"] },
    "D19.03": { rows: ["签名与类型"], required: ["export function identity(name: string): string;", "TypeError", "隐藏依赖类型"] },
    "D19.04": { rows: ["结果"], required: ["Hello, Ada!", "Hello, !", "不证明AIT"] },
    "D19.05": { rows: ["非法输入", "状态边界", "失败处理"], required: ["USAGE_ERROR", "无可变状态", "TypeError"] },
    "D19.06": { rows: ["状态顺序"], required: ["抛错不会返回成功值", "不推进AIT阶段", "实际owners"] },
    "D19.07": { rows: ["副作用"], required: ["不写文件", "不启动进程", "无外部效果"] },
    "D19.08": { rows: ["失败处理"], required: ["不自动重试", "下一次合法输入", "独立求值", "无后台任务"] },
    "D19.09": { rows: ["完整走查"], required: ["先import真实模块", '"Ada"', 'identity("")', "identity(42)", "error.name/message/code"] },
    "D19.10": { rows: ["重复与并发"], required: ["互不影响", "宿主串行await", "callback"] },
    "D19.11": { rows: ["版本与载体"], required: ["v1.0", "Node内存同步函数", "无CLI/文件返回/自动兼容回退"] },
    "D19.12": { rows: ["完整走查", "success", "invalid_input", "state_boundary", "failure_recovery", "compatibility"], required: ["input JSON", "expected JSON"] },
  };
  return { protocol: "interface-review/1", mutationId: "native-init-complete-interface-review", requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "independent-init-module-consumer" }, items: context.targets.map((target) => {
      const source = context.sources.filter((item) => item.chunk_id === target.target_chunk && item.content.includes("export function identity"))
        .sort((left, right) => left.content.length - right.content.length)[0];
      if (source === undefined) throw new Error("Actual interface source missing for " + target.target_chunk);
      expect(createHash("sha256").update(source.content).digest("hex")).toBe(source.hash);
      const lines = source.content.split(/\r?\n/u), anchor = (label: string) => {
        const line = lines.findIndex((value) => value.startsWith("| " + label + " |"));
        if (line < 0) throw new Error("Actual interface row missing: " + label);
        return { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
      };
      return { targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
        checks: target.criteria.map((criterion) => {
          const rule = criteria[criterion]; if (rule === undefined) throw new Error("Unknown required interface criterion: " + criterion);
          const anchors = rule.rows.map(anchor), actual = anchors.map((item) => lines[item.startLine - 1]!).join("\n");
          for (const required of rule.required) expect(actual).toContain(required);
          return { criterion, verdict: "supported", rationale: "逐行核对identity接口的" + rule.rows.join("、") + "具体参数、结果和适用失败；以下锚点为本次实际来源。", anchors };
        }), scenarios: target.required_scenario_kinds.map((kind, index) => {
          const invalid = kind === "invalid_input" || kind === "failure_recovery";
          const input = invalid ? 42 : kind === "state_boundary" ? "" : "Ada";
          const expected = invalid ? { settled: "rejected", error: {
            name: "TypeError", message: "string required", code: "USAGE_ERROR" } } : kind === "state_boundary" ? "Hello, !" : "Hello, Ada!";
          return { id: "init_" + kind + "_" + index, kind, api: "identity", inputJson: JSON.stringify(input), expectedResultJson: JSON.stringify(expected),
            continuation: invalid ? '捕获完整TypeError并停止本次求值；下一次独立调用identity("Ada")返回"Hello, Ada!"。' : "比较本版本精确结果后允许下一次独立调用。", basis: [anchor(kind)] };
        }) };
    }) };
}

describe("module_init_init_tests", () => {
  it("independently closes complete /1 PRD and recursive FSD to file TDD confirmation after actual initialization", { timeout: 600_000 }, async () => {
    await withNativeInit(async ({ cwd, project, home, entrypoint }) => {
      const version = "v1.0", request = "从合法空项目完整讨论产品，递归拆分可复用模块，并逐文件设计实现与各级TEST；初始化不能伪造规格。";
      const prd = "[PRD]-native_init", root = "[FSD]-native_init", leaf = "[FSD]-native_init-engine";
      const rootTests = "[TDD]-native_init_root_tests", leafTests = "[TDD]-native_init_leaf_tests", implementation = "[TDD]-native_init_identity";
      const files: Record<string, string> = { [prd]: "prd/" + prd + ".md", [root]: "fsd/" + root + ".md", [leaf]: "fsd/" + leaf + ".md",
        [rootTests]: "tdd/" + rootTests + ".md", [leafTests]: "tdd/" + leafTests + ".md", [implementation]: "tdd/" + implementation + ".md" };
      const targets: Record<string, string> = { [rootTests]: "tests/native-init-root.test.mjs", [leafTests]: "tests/native-init-leaf.test.mjs", [implementation]: "src/native-init.mjs" };
      const graph = (): Specs.GraphDelta => ({ nodes: { set: [], remove: [] }, add: [], remove: [], artifactBindings: { set: [], removeOwners: [] },
        testCoverage: { set: [], removeTests: [] }, interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } });
      const chunk = (id: string, title: string, body: string, fsd = false) => "<!-- @id:" + id + " -->\n## " + title + "\n" + body + "\n" + (fsd ? "### 对外接口\n" : "");
      const node = (id: string, file: string, layer: Protocol.Layer, parent: string | null, role: Specs.NodeFact["role"]): Specs.NodeFact => ({ id, file, layer, containingChunk: parent, role });
      const current = async () => initData(await readSpecSnapshot({ project, version: { kind: "version", id: version } }), "actual complete initialized module snapshot");
      async function apply(layer: Protocol.Layer, scope: Parameters<typeof reviewLayer>[0]["scope"], contents: Array<{ id: string; content: string }>, delta: Specs.GraphDelta, expectedReady: readonly string[] = []) {
        const before = await current(), image = hashTree(cwd), discussion = initData(await reviewLayer({ project, layer, request, scope }), "complete native init " + layer + " discussion");
        expect(hashTree(cwd)).toEqual(image);
        // The token is opaque; the real apply owner verifies its source and
        // protocol when it consumes this exact unmodified returned value.
        expect(typeof discussion.contextToken).toBe("string"); expect(discussion.contextToken.length).toBeGreaterThan(0);
        expect(discussion.mode).toBe("discussion"); expect(discussion.version).toBe(version); expect(discussion.input.scope).toEqual(scope);
        expect(discussion.input.request).toBe(request);
        const document = before.documents.find((entry) => entry.file === scope.file);
        const graphChunks = before.chunks.filter((entry) => entry.file === scope.file).map((entry) => entry.id).sort();
        expect((document?.chunks.map((entry) => entry.id) ?? []).sort()).toEqual(graphChunks);
        expect([...discussion.input.requiredDecisions].sort()).toEqual([...expectedReady].sort());
        if (expectedReady.includes(leafTests)) {
          expect(graphChunks).toEqual([leafTests, leafTests + ":TEST"]);
          expect(discussion.input.targetStates).toEqual([expect.objectContaining({
            file: scope.file, id: leafTests, state: "ready", sources: expect.arrayContaining([
              expect.objectContaining({ source_id: implementation }),
              expect.objectContaining({ source_id: implementation + ":TEST" }),
            ]),
          })]);
        }
        const decisions: Specs.Decision[] = [];
        let after = document?.chunks.at(-1)?.id ?? null;
        for (const { id, content } of contents) {
          const range = document?.chunks.find((entry) => entry.id === id);
          if (document !== undefined && range !== undefined) {
            expect(before.chunks.find((entry) => entry.id === id)?.content).not.toBe(content);
            decisions.push({ id, action: "modify", content, reason: "补充初始需求的重复初始化约束",
              before: { file: document.file, documentSha256: document.sha256, range } });
          } else {
            decisions.push({ id, action: "add", content, reason: "初始完整规划确实缺少此需求/模块/制品块",
              placement: { file: scope.file, after } });
            after = id;
          }
        }
        const result = initData(await applyLayerDecision({ project, layer, request, contextToken: discussion.contextToken, changes: { decisions, graph: delta } }), "native init real " + layer + " apply");
        expect(result.mode).toBe("applied"); expect(result.version).toBe(version);
        expect(result.revision).toMatch(/^[0-9a-f]{64}$/u);
        return result;
      }
      async function reviewPending(layer: "fsd" | "tdd", expectedReady: readonly string[] = []) {
        const before = await current(), pending = initData(await readPendingLayerImpacts({ project, version }), "actual initialized layer pending");
        expect([...new Set(pending.map((issue) => issue.chunk))].sort()).toEqual([...expectedReady].sort());
        const pendingFiles = [...new Set(pending.map((issue) => issue.file))];
        for (const file of pendingFiles) {
          const owners = before.chunks.filter((entry) => entry.file === file && entry.role === "root");
          expect(owners).toHaveLength(1); expect(owners[0]!.layer).toBe(layer);
        }
        expect(pendingFiles.length).toBeLessThanOrEqual(before.documents.filter((entry) => entry.file.startsWith(layer + "/")).length);
        for (const file of pendingFiles.sort()) {
          const latest = await current(), owner = latest.chunks.find((entry) => entry.file === file && entry.role === "root")!;
          const parents = latest.edges.filter((edge) => edge.dst === owner.id && ["derives", "decomposes", "details"].includes(edge.rel));
          expect(parents).toHaveLength(1);
          const edge = parents[0]!, scope: Parameters<typeof reviewLayer>[0]["scope"] = edge.rel === "decomposes"
            ? { kind: "decompose", file: file!, parent: edge.src, childRoot: owner.id }
            : layer === "fsd" ? { kind: "fsd", file: file!, parent: edge.src } : { kind: "tdd", file: file!, parent: edge.src };
          const readyInFile = expectedReady.filter((id) => latest.chunks.some((entry) => entry.file === file && entry.id === id));
          const reviewed = await apply(layer, scope, [], graph(), readyInFile);
          expect(reviewed.changed).toEqual([]);
          expect(await current()).toEqual(latest);
        }
        expect(initData(await readPendingLayerImpacts({ project, version }), "pending after finite source-bound reviews")).toEqual([]);
        expect((await current()).continuation?.origins ?? []).toEqual([]);
      }
      initData(await initializeProject({ cwd, name: "native_init", entrypoint }), "independent actual native initialization");
      // This scenario retains the historical separate test TDDs and their /1 edges.
      const graphPath = installHistoricalGraph(project);
      expect(loadYaml(graphPath)).toMatchObject({ schema: "ait-specgraph/1" });
      expect(os.homedir()).toBe(home); expect(fs.existsSync(path.join(cwd, ".git"))).toBe(false);
      const empty = initData(await readSpecSnapshot({ project, version: { kind: "baseline" } }), "actual empty historical baseline");
      expect(empty).not.toHaveProperty("graphSchema");
      expect(empty.chunks).toEqual([]); expect(empty.edges).toEqual([]); expect(hashTree(project.docsRoot).size).toBe(0);
      expect(runWrapper(cwd, ["init", "--check"], "project.init")).toMatchObject({ status: 0, payload: { ok: true, data: { ok: true, missing: [] } } });
      expect(initData(await openVersion({ project, version }), "actual initialized version open").phase).toBe("empty");
      expect(await current()).not.toHaveProperty("graphSchema");
      const prdScope = { kind: "prd", file: files[prd]! } as const;
      const requirement = prd + ":start";
      const initialRequirement = "**用户故事:** 作为开发者，我希望空项目能持续形成完整模块和文件设计，以便后续生成不丢失需求身份。\n#### 验收标准\n1. WHEN 初始化并完成逐层讨论 THEN 系统 SHALL 保留唯一文件属主、PRD追溯链及独立TEST。";
      let delta = graph(); delta.nodes.set = [node(prd, files[prd]!, "prd", null, "root"), node(requirement, files[prd]!, "prd", prd, "responsibility")];
      await apply("prd", prdScope, [
        { id: prd, content: chunk(prd, "初始化后的完整产品规划", "保持唯一PRD并从真实空现状逐层形成模块、文件和测试。") },
        { id: requirement, content: chunk(requirement, "可验证的模块起点", initialRequirement) },
      ], delta);
      const originalPrd = (await current()).documents.find((entry) => entry.file === prdScope.file);
      const repeatedInitCriterion = "2. WHEN 对已有项目普通重复初始化 THEN 系统 SHALL 保留原有规格字节和文件属主。";
      const revised = await apply("prd", prdScope, [{ id: requirement,
        content: chunk(requirement, "可验证的模块起点", initialRequirement + "\n" + repeatedInitCriterion) }], graph(), [prd, requirement]);
      expect(revised.changed).toEqual([requirement]);
      const revisedPrd = (await current()).documents.find((entry) => entry.file === prdScope.file);
      expect(revisedPrd?.content).toContain(repeatedInitCriterion);
      expect(revisedPrd?.chunks.find((entry) => entry.id === prd)?.sha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(revisedPrd?.chunks.find((entry) => entry.id === prd)?.sha256).toBe(originalPrd?.chunks.find((entry) => entry.id === prd)?.sha256);
      initData(await confirmLayer({ project, layer: "prd" }), "actual initialized PRD confirm");
      delta = graph(); delta.nodes.set = [node(root, files[root]!, "fsd", null, "root"), node(root + ":engine", files[root]!, "fsd", root, "responsibility"), node(root + ":TEST", files[root]!, "fsd", root, "test")];
      delta.add = [{ src: prd, dst: root, rel: "derives" }, { src: prd + ":start", dst: root + ":engine", rel: "derives" }];
      await apply("fsd", { kind: "fsd", file: files[root]!, parent: prd }, [
        { id: root, content: chunk(root, "产品根模块", "根模块提供稳定边界并递归分解复用子模块，模块验收独立于子模块。", true) },
        { id: root + ":engine", content: chunk(root + ":engine", "可复用函数边界", "本职责只分解子模块，完整接口由以下契约约束。", true) + initializedModuleInterface() },
        { id: root + ":TEST", content: chunk(root + ":TEST", "根模块完整验收", "1. WHEN 后续执行根模块验收 THEN 断言公开函数的成功、空串边界和非法类型错误。\n2. WHEN 子模块通过 THEN 仍须独立执行本模块的真实root运行，不能复制子结果。", true) },
      ], delta);
      delta = graph(); delta.nodes.set = [node(leaf, files[leaf]!, "fsd", null, "root"), node(leaf + ":identity", files[leaf]!, "fsd", leaf, "responsibility"), node(leaf + ":TEST", files[leaf]!, "fsd", leaf, "test")];
      delta.add = [{ src: root + ":engine", dst: leaf, rel: "decomposes" }];
      await apply("fsd", { kind: "decompose", file: files[leaf]!, parent: root + ":engine", childRoot: leaf }, [
        { id: leaf, content: chunk(leaf, "纯函数子模块", "最下级模块拥有唯一实现与本模块独立TEST。", true) },
        { id: leaf + ":identity", content: chunk(leaf + ":identity", "唯一文件纯函数", "本叶职责只detail到一个文件TDD，输入与错误可直接消费。", true) + initializedModuleInterface() },
        { id: leaf + ":TEST", content: chunk(leaf + ":TEST", "叶模块完整验收", "1. WHEN 后续执行leaf模块运行 THEN 在真实实现上分别断言成功、空串边界、非法输入及后续合法独立调用。\n2. WHEN 单元测试通过 THEN 仍须独立运行模块验收。", true) },
      ], delta); await reviewPending("fsd");
      const fsd = await current(), records = initData(await readInterfaceReviewRecords({ project, version }), "actual initialized interface ledger");
      const context = initData(buildInterfaceReviewContext({ snapshot: fsd, existing: records.records }), "actual complete initialized D19 sources");
      expect(context.targets.map((target) => target.target_chunk).sort()).toEqual([root + ":engine", leaf + ":identity"].sort());
      const review = initializedModuleReview(context); expect(review.items).toHaveLength(2);
      expect(review.items.every((item) => item.checks.length === 12 && item.scenarios.length === 5)).toBe(true);
      initData(await confirmLayer({ project, layer: "fsd", review }), "actual recursive initialized FSD confirmation");
      const moduleCoverage = (owner: string, testTdd: string, units: string[]): Specs.TestCoverage => ({ test: owner + ":TEST", kind: "module", subjects: [owner === root ? root + ":engine" : leaf + ":identity"],
        testTdds: [files[testTdd]!], childTests: owner === root ? [leaf + ":TEST"] : [], unitTargets: units,
        requiredRuns: [{ id: owner === root ? "module_native_init_root" : "module_native_init_leaf", testTdd: files[testTdd]!, scenario: testTdd + ":TEST" }] });
      const birth = async (id: string, parent: string, testId: string, run: string, module?: Specs.TestCoverage) => {
        const file = files[id]!, target = targets[id]!, delta = graph();
        delta.nodes.set = [node(id, file, "tdd", null, "root"), node(id + ":TEST", file, "tdd", id, "test")]; delta.add = [{ src: parent, dst: id, rel: "details" }];
        delta.artifactBindings.set = [{ tdd: file, owner: id, target }];
        delta.testCoverage.set = [{ test: id + ":TEST", kind: "unit", subjects: [id], testTdds: [files[testId]!], childTests: [], unitTargets: [], requiredRuns: [{ id: run, testTdd: files[testId]!, scenario: null }] }, ...(module === undefined ? [] : [module])];
        await apply("tdd", { kind: "tdd", file, parent }, [
          { id, content: chunk(id, "唯一文件完整设计", "~~~yaml\ntarget_file: " + target + "\n~~~\n" + (id === implementation ? "仅生成identity，严格实现上层完整参数、成功返回、空串边界和非法类型错误。" : "后续生成真实独立Node test文件；质量运行须反证缺导出、漏抛错和错误码不符；模块运行不得用单元结果代替。") ) },
          { id: id + ":TEST", content: chunk(id + ":TEST", "本文件单元与质量约束", "1. WHEN 后续执行此文件对应运行 THEN 真实断言明确的成功输出、空串边界及USAGE_ERROR。\n2. WHEN 缺少导出或没有抛错 THEN 测试必须非零失败，不吞断言。\n3. WHEN 实现/来源变化 THEN 原结果不能代替新的实际运行。") },
        ], delta);
      };
      await birth(rootTests, root + ":TEST", rootTests, "quality_native_init_root", moduleCoverage(root, rootTests, []));
      await birth(leafTests, leaf + ":TEST", leafTests, "quality_native_init_leaf", moduleCoverage(leaf, leafTests, []));
      await birth(implementation, leaf + ":identity", leafTests, "unit_native_init_identity", moduleCoverage(leaf, leafTests, [implementation + ":TEST"]));
      await reviewPending("tdd", [leafTests]);
      expect(initData(await confirmLayer({ project, layer: "tdd" }), "actual initialized complete file-TDD confirmation").phase).toBe("tdd-confirm");
      const final = await current();
      expect(final).not.toHaveProperty("graphSchema");
      expect(final.chunks).toHaveLength(14); expect(final.artifacts).toHaveLength(3); expect(final.testCoverage).toHaveLength(5);
      expect(initData(await readPendingLayerImpacts({ project, version }), "actual fully confirmed initialized pending")).toEqual([]);
      expect(final.continuation?.origins ?? []).toEqual([]);
      expect(final.edges.filter((edge) => edge.rel === "derives").every((edge) => final.chunks.find((entry) => entry.id === edge.dst)?.file === files[root])).toBe(true);
      for (const owner of [root, leaf]) {
        const responsibilities = final.chunks.filter((entry) => entry.file === files[owner] && entry.role === "responsibility").map((entry) => entry.id);
        expect(new Set(final.edges.filter((edge) => responsibilities.includes(edge.src) && ["decomposes", "details"].includes(edge.rel)).map((edge) => edge.rel))).toEqual(new Set([owner === root ? "decomposes" : "details"]));
      }
      for (const binding of final.artifacts) {
        expect(final.artifacts.filter((entry) => entry.target === binding.target)).toHaveLength(1);
        const pending = [binding.owner], seen = new Set<string>();
        while (pending.length > 0) { const id = pending.pop()!; if (seen.has(id)) continue; seen.add(id);
          const value = final.chunks.find((entry) => entry.id === id); expect(value).toBeDefined(); if (value?.containingChunk !== null && value?.containingChunk !== undefined) pending.push(value.containingChunk);
          pending.push(...final.edges.filter((edge) => edge.dst === id && ["derives", "decomposes", "details"].includes(edge.rel)).map((edge) => edge.src)); }
        expect(seen.has(prd)).toBe(true); expect(fs.existsSync(path.join(cwd, binding.target))).toBe(false);
      }
      const head = gitAt(path.dirname(project.docsRoot), ["rev-parse", "HEAD"]).trim(), beforeRepeat = hashTree(cwd);
      expect(initData(await initializeProject({ cwd, name: "native_init", entrypoint }), "idempotent init after actual complete layer development").created).toEqual([]);
      expect(runWrapper(cwd, ["init", "--check"], "project.init")).toMatchObject({ status: 0, payload: { ok: true, data: { ok: true, missing: [] } } });
      expect(hashTree(cwd)).toEqual(beforeRepeat); expect(gitAt(path.dirname(project.docsRoot), ["rev-parse", "HEAD"]).trim()).toBe(head);
    });
  });
});
