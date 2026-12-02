// [FSD]-ait_core-project:TEST — initialization, documentation-first acquisition and ordered publication.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as fs from "node:fs";

import * as os from "node:os";

import * as path from "node:path";

import { execFileSync, spawnSync, spawn } from "node:child_process";

import { createHash } from "node:crypto";

import { createRequire, syncBuiltinESMExports } from "node:module";

import type { CoreProgressEvent } from "../src/api/types.js";

import { initProject, refreshWrapper, checkProject, initializeProject, initProject as initializeLegacyFixture, inspectProject } from "../src/init/init-manager.js";

import { resolveProjectRoot } from "../src/foundation/root.js";

import { loadYaml } from "../src/foundation/yaml.js";

import { BaselineIndexSchema, SpecGraphSchema, encodeIndexedGraph, type Specs } from "../src/doc-model/schemas.js";

import { IndexManager } from "../src/indexing/index-manager.js";

import { SpecGraphStore } from "../src/specgraph/graph-model.js";

import { VersionManager, readMigrationPreflight, readPublicationRefs, openVersion } from "../src/versioning/version-manager.js";

import { versionMerge } from "../src/versioning/merge-engine.js";

import type * as Protocol from "../src/protocol/types.js";

import { readSpecSnapshot, readMutationSnapshot } from "../src/specgraph/snapshot.js";

import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";

import { createCoreApi, type ApiResult, type CoreApi, type CoreApiOptions, type Decision, type DecomposeResult, type DocumentResult, type GraphChanges, type InterfaceReviewContext, type NodeInput, type TestBinding } from "../src/index.js";

import { cloneProject } from "../src/init/clone-manager.js";

import { commitSpecificationCheckpoint } from "../src/init/repository-history.js";

import { validateRepositoryUrl, writeRepositories as writeLegacyRepositories } from "../src/init/repository-config.js";

import { withGitAuthentication } from "../src/git/credentials.js";

import type { GitCredentialRequest } from "../src/git/types.js";

import { planPublication, publishProject } from "../src/versioning/publish.js";

import { NewModelManager, applyLayerDecision, confirmLayer, readPendingLayerImpacts, reviewLayer } from "../src/new-model/model-manager.js";

const gitObservation = vi.hoisted(() => ({
  calls: [] as Array<{ cwd: string; args: string[]; remote?: { url: string; operation: "read" | "write" } }>,
  cloneFailure: null as string | null,
}));

vi.mock("../src/git/runner.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/git/runner.js")>();
  return {
    ...original,
    runGit: async (cwd: string, args: readonly string[], options?: Parameters<typeof original.runGit>[2]) => {
      gitObservation.calls.push({ cwd, args: [...args], ...(options?.remote === undefined ? {} : { remote: { ...options.remote } }) });
      if (gitObservation.cloneFailure !== null && args[0] === "clone") {
        return { status: 128, signal: null, stdout: "", stderr: gitObservation.cloneFailure };
      }
      return original.runGit(cwd, args, options);
    },
  };
});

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

function readNorm(p: string): string {
  return fs.readFileSync(p, "utf-8").replace(/\r\n/g, "\n");
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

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

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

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

function wrapperPathsOf(base: string): { cmd: string; sh: string } {
  const dir = path.join(base, "project-docs", ".ait");
  return { cmd: path.join(dir, "ait-cli.cmd"), sh: path.join(dir, "ait-cli") };
}

const IS_WINDOWS = process.platform === "win32";

const CMD_REL = "project-docs/.ait/ait-cli.cmd";

const SH_REL = "project-docs/.ait/ait-cli";

const CURRENT_REL = IS_WINDOWS ? CMD_REL : SH_REL;

const OTHER_REL = IS_WINDOWS ? SH_REL : CMD_REL;

function currentWrapperPath(base: string): string {
  return IS_WINDOWS ? wrapperPathsOf(base).cmd : wrapperPathsOf(base).sh;
}

function otherWrapperPath(base: string): string {
  return IS_WINDOWS ? wrapperPathsOf(base).sh : wrapperPathsOf(base).cmd;
}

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
      const request = "完整讨论新产品需求，不能用初始化样板替代规格。";
      const context = initData(await reviewLayer({ project, layer: "prd", request,
        scope: { kind: "prd", file: "prd/[PRD]-workflow_demo.md" } }), "real full PRD discussion");
      expect(typeof context.contextToken).toBe("string"); expect(context.contextToken.length).toBeGreaterThan(0); expect(hashTree(cwd)).toEqual(before);
      expect(initData(await initializeProject({ cwd, name: "workflow_demo", entrypoint }), "valid initialized project after legal version development").created).toEqual([]);
      expect(hashTree(cwd)).toEqual(before); expect(gitAt(path.dirname(project.docsRoot), ["rev-parse", "HEAD"]).trim()).toBe(head);

      const prd = "[PRD]-workflow_demo", requirement = prd + ":start";
      const fsd = "[FSD]-workflow_demo", responsibility = fsd + ":project", test = fsd + ":TEST";
      const prdFile = "prd/" + prd + ".md", fsdFile = "fsd/" + fsd + ".md";
      const moduleTarget = "tests/workflow-demo.test.mjs";
      const documentChunk = (id: string, title: string, body: string) =>
        "<!-- @id:" + id + " -->\n## " + title + "\n" + body + "\n";
      async function writeFirstDocument(
        layer: "prd" | "fsd", scope: Parameters<typeof reviewLayer>[0]["scope"],
        contextToken: string, document: { id: string; content: string; role: Specs.NodeFact["role"] }[],
      ) {
        const graph: Specs.GraphDelta = {
          nodes: { set: document.map(({ id, role }) => ({ id, role, layer, file: scope.file,
            containingChunk: role === "root" ? null : document[0]!.id })), remove: [] },
          add: layer === "prd" ? [] : [{ src: prd, dst: fsd, rel: "derives" }], remove: [],
          artifactBindings: { set: layer === "prd" ? [] : [{ owner: test, target: moduleTarget }], removeOwners: [] },
          testCoverage: { set: layer === "prd" ? [] : [{ test, kind: "module", subjects: [responsibility],
            testTdds: [], childTests: [], unitTargets: [], requiredRuns: [{ id: "module_workflow_demo", scenario: test }] }], removeTests: [] },
          interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] },
        };
        const decisions: Specs.Decision[] = document.map(({ id, content }, index) => ({
          id, action: "add", content, reason: "初次创建已讨论的规格块",
          placement: { file: scope.file, after: index === 0 ? null : document[index - 1]!.id },
        }));
        const written = initData(await applyLayerDecision({ project, layer, request, contextToken,
          changes: { decisions, graph } }), "write the first " + layer.toUpperCase());
        expect(written.mode).toBe("applied");
      }
      const prdScope = { kind: "prd", file: prdFile } as const;
      await writeFirstDocument("prd", prdScope, context.contextToken, [
        { id: prd, role: "root", content: documentChunk(prd, "项目需求", "从唯一需求根形成首个模块。") },
        { id: requirement, role: "responsibility", content: documentChunk(requirement, "项目入口",
          "**用户故事:** 作为开发者，我希望初始化后能首次建立规格。\n### 验收标准\n1. 初次建立唯一需求和模块根。") },
      ]);
      initData(await confirmLayer({ project, layer: "prd" }), "confirm the first PRD");
      const fsdScope = { kind: "fsd", file: fsdFile, parent: prd } as const;
      const fsdReview = initData(await reviewLayer({ project, layer: "fsd", request, scope: fsdScope }), "discuss the first FSD");
      await writeFirstDocument("fsd", fsdScope, fsdReview.contextToken, [
        { id: fsd, role: "root", content: documentChunk(fsd, "根模块", "提供项目入口。\n### 对外接口") },
        { id: responsibility, role: "responsibility", content: documentChunk(responsibility, "项目入口职责",
          "承接首个需求，实现独立项目的初始化。\n### 对外接口") },
        { id: test, role: "test", content: documentChunk(test, "模块验收", "~~~yaml\ntarget_file: " + moduleTarget +
          "\n~~~\n1. 实际初次建立项目规格，检查唯一根边。\n### 对外接口") },
      ]);
      const designed = initData(await readSpecSnapshot({ project, version: { kind: "version", id: version } }), "read the first PRD and FSD graph");
      expect(designed.graphSchema).toBe("ait-specgraph/2");
      expect(designed.chunks.filter(({ role }) => role === "root").map(({ id, file }) => [id, file]).sort())
        .toEqual([[fsd, fsdFile], [prd, prdFile]]);
      expect(designed.edges).toEqual([{ src: prd, dst: fsd, rel: "derives" }]);
      expect(fs.readFileSync(graphPath)).toEqual(baselineGraph);
    });
  });
});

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

function retainedCorpusTrees(src: string): string[] {
  return ["docs", ".meta", "versions"].filter((relative) => fs.existsSync(path.join(src, relative)));
}

function copyProjectDocs(src: string, base: string, retained: string[]): string {
  const dst = path.join(base, "project-docs");
  fs.mkdirSync(dst);
  for (const relative of [".gitignore", ...retained]) {
    const input = path.join(src, relative);
    if (fs.existsSync(input)) fs.cpSync(input, path.join(dst, relative), { recursive: true });
  }
  return dst;
}

describe("module_init_init_tests", () => {
  it("installs an entrypoint in a small populated project and keeps the complete fixture unchanged on repeat", async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      initProject(cwd, { name: "handover" });
      const wrapper = currentWrapperPath(cwd);
      fs.unlinkSync(wrapper);
      const before = hashTree(cwd);
      const installed = initData(await initializeProject({ cwd, entrypoint }), "initialize the existing populated fixture");
      expect(installed).toMatchObject({ specificationState: "populated", created: [CURRENT_REL] });
      const invocation = quoteWrapperTarget(process.execPath) + " " + quoteWrapperTarget(expectedBin());
      expect(readNorm(wrapper)).toContain(invocation);
      expect(fs.existsSync(otherWrapperPath(cwd))).toBe(false);
      const after = hashTree(cwd);
      after.delete(CURRENT_REL);
      expect(after).toEqual(before);
      const ready = initData(await inspectProject({ cwd, entrypoint }), "inspect the populated fixture");
      expect(ready).toMatchObject({ ready: true, specificationState: "populated", context: project });
      const installedTree = hashTree(cwd);
      expect(initData(await initializeProject({ cwd, entrypoint }), "repeat initialization").created).toEqual([]);
      expect(hashTree(cwd)).toEqual(installedTree);
    });
  });
});

const corpus = corpusProjectDocs();

describe("module_init_init_tests | 真实语料的只读结构", () => {
  if (corpus.existing.length === 0) {
    console.warn(
      `语料用例 skip：AIT_CORPUS_DIRS 未指向任何含 docs/ 与 .meta/ 的 project-docs 目录；` +
        `配置值 = ${JSON.stringify(corpus.configured)}`,
    );
    it.skip("缺少 project-docs 语料，已打印配置原因", () => {});
  }

  for (const src of corpus.existing) {
    it(`直接读取基线正文、索引和图（${src}）`, { timeout: 120_000 }, async () => {
      const root = path.resolve(src);
      const project = { cwd: path.dirname(root), docsRoot: path.join(root, "docs"), metaRoot: path.join(root, ".meta") };
      const baselineFiles = ["chunks-index.yaml", "specgraph.yaml"].map((name) => path.join(project.metaRoot, name));
      const baselineBytes = baselineFiles.map((file) => fs.readFileSync(file));
      const snapshot = initData(await readSpecSnapshot({ project, version: { kind: "baseline" } }), "read the actual corpus baseline");
      expect(snapshot.chunks.length).toBeGreaterThan(0);
      expect(snapshot.documents.length).toBeGreaterThan(0);
      expect(snapshot.edges.length).toBeGreaterThan(0);
      expect(baselineFiles.map((file) => fs.readFileSync(file))).toEqual(baselineBytes);
    });
  }
});

// Keep the complete copy in the history takeover scenario, outside the routine init filter.
describe("真实语料的只读结构与历史接手", () => {
  if (corpus.existing.length === 0) {
    it.skip("缺少完整接手的 project-docs 语料，已打印配置原因", () => {});
  }
  for (const src of corpus.existing) {
    it(`接手完整的真实正文、元数据和历史文件并逐项保留原字节（${src}）`, { timeout: 120_000 }, async () => {
      await withNativeInit(async ({ cwd }) => {
        const retained = retainedCorpusTrees(src);
        const before = new Map(retained.map((relative) => [relative, hashTree(path.join(src, relative))]));
        expect(before.get("docs")?.size).toBeGreaterThan(0);
        expect(before.get(".meta")?.size).toBeGreaterThan(0);
        const copy = copyProjectDocs(src, cwd, retained);
        const prdRoots = fs.readdirSync(path.join(copy, "docs", "prd"))
          .filter((file) => /^\[PRD\]-[^:]+\.md$/.test(file));
        expect(prdRoots.length).toBeGreaterThan(0);
        const name = prdRoots[0]!.replace(/^\[PRD\]-/, "").replace(/\.md$/, "");

        const result = initProject(cwd, { name });
        expect(result.status).toBe("existing");
        expect(result.createdFiles).toEqual([CURRENT_REL]);
        expect(Object.keys(result.files)).toEqual([CURRENT_REL]);
        for (const [relative, expected] of before) {
          expect(hashTree(path.join(copy, relative)), relative).toEqual(expected);
        }
        const current = currentWrapperPath(cwd);
        expect(fs.existsSync(otherWrapperPath(cwd))).toBe(false);
        const entry = readNorm(current);
        const nodeAndBin = quoteWrapperTarget(process.execPath) + " " + quoteWrapperTarget(expectedBin());
        expect(entry).toContain(IS_WINDOWS ? nodeAndBin + " %*" : "exec " + nodeAndBin + ' "$@"');
      });
    });
  }
});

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

describe("module_clone_clone_tests", () => {
const TEMP = path.resolve(os.tmpdir());

const originalCwd = process.cwd();

const owned = new Set<string>();

let caseEnvironment: Map<string, string | undefined> | null = null;

let homeSpy: ReturnType<typeof vi.spyOn> | null = null;

let timedOut = false;

function directory(label = "fixture"): string {
  const root = path.resolve(fs.mkdtempSync(path.join(TEMP, "ait-clone-" + label + "-")));
  owned.add(root);
  return root;
}

beforeEach(() => {
  if (timedOut) throw new Error("A previous clone case is still in flight; its fixture and environment are retained");
  gitObservation.calls = []; gitObservation.cloneFailure = null;
  const home = directory("home");
  fs.writeFileSync(path.join(home, "gitconfig"),
    "[user]\n\tname = AIT Clone Test\n\temail = clone@example.invalid\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n");
  const overrides: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, "appdata"), LOCALAPPDATA: path.join(home, "localappdata"),
    XDG_CONFIG_HOME: path.join(home, "xdg"), GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
    GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
  };
  const cleared = Object.keys(process.env).filter((key) => /^GIT_/i.test(key) && !Object.hasOwn(overrides, key));
  caseEnvironment = new Map([...Object.keys(overrides), ...cleared].map((key) => [key, process.env[key]]));
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof os;
  homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home); syncBuiltinESMExports();
  Object.assign(process.env, overrides);
  for (const key of cleared) delete process.env[key];
});

afterEach((context) => {
  timedOut = context.task.result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (timedOut) {
    console.error(JSON.stringify({ cloneFixtureRetained: [...owned], reason: "in-flight timeout" }));
    return;
  }
  process.chdir(originalCwd);
  homeSpy?.mockRestore(); homeSpy = null; syncBuiltinESMExports();
  for (const [key, value] of caseEnvironment ?? []) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  caseEnvironment = null; gitObservation.calls = []; gitObservation.cloneFailure = null;
  if (context.task.result?.state === "fail") {
    console.error(JSON.stringify({ cloneFixtureRetained: [...owned], test: context.task.name }));
    owned.clear();
    return;
  }
  for (const root of owned) {
    const relative = path.relative(TEMP, root);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)
      || path.dirname(root) !== TEMP || !path.basename(root).startsWith("ait-clone-")) {
      throw new Error("Unsafe clone fixture cleanup refused: " + root);
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  owned.clear();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    env: {
      ...process.env, GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "AIT Clone Test", GIT_AUTHOR_EMAIL: "clone@example.invalid",
      GIT_COMMITTER_NAME: "AIT Clone Test", GIT_COMMITTER_EMAIL: "clone@example.invalid",
    },
  }).trim();
}

function api(cwd: string): CoreApi {
  const before = process.cwd(); process.chdir(cwd);
  try { return createCoreApi(); } finally { process.chdir(before); }
}

function unwrap<T extends object>(result: ApiResult<T>): T {
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error(result.code + ": " + result.error);
  return result.data;
}

function cloneOwnerData<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}

function cloneContext(cwd: string): Protocol.ProjectContext {
  return { cwd: path.resolve(cwd), docsRoot: path.resolve(cwd, "project-docs", "docs"), metaRoot: path.resolve(cwd, "project-docs", ".meta") };
}

async function failedClone(cwd: string, input: Parameters<typeof cloneProject>[1]) {
  let caught: unknown;
  try { await cloneProject(cwd, input); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  return caught as Error & { code: string; details?: Protocol.Failure["details"] };
}

function treeHash(root: string): string {
  const hash = createHash("sha256");
  const visit = (folder: string): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(folder, entry.name), relative = path.relative(root, absolute).split(path.sep).join("/");
      hash.update(relative + "\0" + (entry.isDirectory() ? "d" : "f") + "\0");
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) hash.update(fs.readFileSync(absolute));
      else hash.update("link").update(fs.readlinkSync(absolute));
    }
  };
  visit(root);
  return hash.digest("hex");
}

interface Fixture {
  root: string; hostRemote: string; docsRemote: string; hostBranch: string; docsBranch: string;
  hostHead: string; docsHead: string; repositories: string;
}

async function makeFixture(options: {
  hostBranch?: string; docsBranch?: string; hostTree?: Record<string, string>; rootLabel?: string;
  omitBranches?: boolean; profile?: "legacy-v019"; historicalGraph?: boolean;
} = {}): Promise<Fixture> {
  const root = directory(options.rootLabel ?? "remotes"), hostBranch = options.hostBranch ?? "trunk-host", docsBranch = options.docsBranch ?? "specs-live";
  const hostWork = path.join(root, "host work"), docsWork = path.join(root, "docs work");
  const hostRemote = path.join(root, "host remote.git"), docsRemote = path.join(root, "docs remote.git");
  fs.mkdirSync(hostWork); git(hostWork, "init", "-b", hostBranch);
  for (const [relative, content] of Object.entries(options.hostTree ?? { "README.md": "host repository\n", "src/value.txt": "value\n" })) {
    const target = path.join(hostWork, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content);
  }
  git(hostWork, "add", "."); git(hostWork, "commit", "-m", "host baseline");
  git(root, "clone", "--bare", hostWork, hostRemote); git(hostRemote, "symbolic-ref", "HEAD", "refs/heads/" + hostBranch);
  fs.mkdirSync(docsWork);
  if (options.profile === "legacy-v019") initializeLegacyFixture(docsWork, { name: "clone-fixture" });
  else {
    unwrap(await api(docsWork).project.init({ name: "clone-fixture" }));
    if (options.historicalGraph) {
      // Start the historical release from the canonical /1 empty graph.
      const graph = cloneOwnerData(encodeIndexedGraph({
        nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
      }), "encode the historical clone graph");
      fs.writeFileSync(path.join(cloneContext(docsWork).metaRoot, "specgraph.yaml"), graph);
    }
  }
  const repositories = path.join(docsWork, "project-docs", ".meta", "repositories.yaml");
  const repositoryInput = { hostUrl: hostRemote, docsUrl: docsRemote, ...(options.omitBranches ? {} : { hostBranch, docsBranch }) };
  if (options.profile === "legacy-v019") writeLegacyRepositories(docsWork, repositoryInput);
  else unwrap(await api(docsWork).project.setRepositories(repositoryInput));
  fs.writeFileSync(path.join(docsWork, "project-docs", ".gitattributes"), ".meta/repositories.yaml -text\n");
  const docs = path.join(docsWork, "project-docs");
  git(docs, "checkout", "-B", docsBranch); git(docs, "add", "."); git(docs, "commit", "-m", "associate repositories");
  git(docs, "tag", "docs-v1"); git(root, "clone", "--bare", docs, docsRemote);
  git(docsRemote, "symbolic-ref", "HEAD", "refs/heads/" + docsBranch);
  return { root, hostRemote, docsRemote, hostBranch, docsBranch, hostHead: git(hostWork, "rev-parse", "HEAD"),
    docsHead: git(docs, "rev-parse", "HEAD"), repositories: fs.readFileSync(repositories, "utf8") };
}

const POPULATED_CLONE_VERSION = "v1.0";

const POPULATED_CLONE_RUNS = ["module_clone_populated", "quality_clone_populated", "unit_clone_populated"];

const CLONE_HTTP_BACKEND_SCRIPT = String.raw`
const fs=await import('node:fs'),http=await import('node:http'),{spawnSync}=await import('node:child_process'),path=await import('node:path');
const cfg=JSON.parse(process.argv[1]);
const server=http.createServer((req,res)=>{
 const parts=[];req.on('data',chunk=>parts.push(Buffer.from(chunk)));req.on('end',()=>{
 const url=new URL(req.url,'http://fixture.invalid'),body=Buffer.concat(parts),authorization=req.headers.authorization??'';
 const authenticated=authorization==='Basic '+Buffer.from(cfg.user+':'+cfg.password).toString('base64');
 const record={method:req.method,path:url.pathname,authenticated};fs.appendFileSync(cfg.requests,JSON.stringify(record)+'\n');
 if(!authenticated||req.method==='POST'&&!fs.existsSync(cfg.allow)){
   res.writeHead(401,{'WWW-Authenticate':'Basic realm="actual-clone-fixture"','Content-Type':'text/plain'});res.end('authentication required');return;
 }
 const result=spawnSync('git',['http-backend'],{encoding:null,windowsHide:true,input:body,env:{...process.env,GIT_PROJECT_ROOT:cfg.root,GIT_HTTP_EXPORT_ALL:'1',PATH_INFO:decodeURIComponent(url.pathname),QUERY_STRING:url.search.slice(1),REQUEST_METHOD:req.method,CONTENT_TYPE:req.headers['content-type']??'',CONTENT_LENGTH:String(body.length),REMOTE_USER:cfg.user}});
 if(result.error||result.status!==0){res.writeHead(500);res.end('fixture backend failure');return;}
 const output=Buffer.from(result.stdout),boundary=output.indexOf('\r\n\r\n'),fallback=output.indexOf('\n\n'),index=boundary>=0?boundary:fallback,separator=boundary>=0?4:2;
 if(index<0){res.writeHead(500);res.end('fixture missing headers');return;}
 const headers={},lines=output.subarray(0,index).toString('utf8').split(/\r?\n/);let status=200;
 for(const line of lines){const colon=line.indexOf(':');if(colon<0)continue;const key=line.slice(0,colon),value=line.slice(colon+1).trim();if(key.toLowerCase()==='status')status=Number(value.split(' ')[0]);else headers[key]=value;}
 res.writeHead(status,headers);res.end(output.subarray(index+separator));
 });
});server.listen(0,'127.0.0.1',()=>fs.writeFileSync(cfg.ready,JSON.stringify({port:server.address().port})));
const timer=setInterval(()=>{if(!fs.existsSync(cfg.ready)||fs.existsSync(cfg.stop)){clearInterval(timer);server.close(()=>process.exit(0));}},25);
`;

async function makePopulatedCloneFixture(): Promise<Fixture> {
  const fixture = await makeFixture({ historicalGraph: true });
  const work = path.join(fixture.root, "docs work"), docs = path.join(work, "project-docs"), core = api(work);
  git(work, "init", "-b", fixture.hostBranch); fs.writeFileSync(path.join(work, ".gitignore"), "/project-docs/\n");
  fs.writeFileSync(path.join(work, "README.md"), "real populated clone host\n"); git(work, "add", ".gitignore", "README.md"); git(work, "commit", "-m", "real populated host start");
  const version = POPULATED_CLONE_VERSION, request = "生成可复用文件和真实单元/模块验收，使完整规格可由克隆接手。";
  const prd = "[PRD]-clone_populated", fsd = "[FSD]-clone_populated", tdd = "[TDD]-clone_populated", tests = "[TDD]-clone_populated_tests";
  const target = "src/clone-populated.mjs", testTarget = "tests/clone-populated.test.mjs", fence = "```";
  const file = (id: string) => `${id.startsWith("[PRD]") ? "prd" : id.startsWith("[FSD]") ? "fsd" : "tdd"}/${id}.md`;
  const graph = (): GraphChanges => ({ nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } });
  const chunk = (id: string, title: string, text: string, exported?: string) => `<!-- @id:${id} -->\n## ${title}\n${text}\n${exported === undefined ? "" : `### 对外接口\n${exported}\n`}`;
  const node = (id: string, layer: NodeInput["layer"], parent: string | null, role: NodeInput["role"]): NodeInput => ({ id, file: file(id.split(":")[0]!), layer, containing_chunk: parent, role });
  const coverage = (id: string, run: string): TestBinding => ({ test_chunk: `${id}:TEST`, kind: "unit", subjects: [id], test_tdd_roots: [tests], child_tests: [], unit_targets: [], runs: [{ id: run, test_tdd_root: tests, scenario_chunk: null }] });
  const moduleCoverage = (units: string[]): TestBinding => ({ test_chunk: `${fsd}:TEST`, kind: "module", subjects: [`${fsd}:engine`], test_tdd_roots: [tests], child_tests: [], unit_targets: units,
    runs: [{ id: "module_clone_populated", test_tdd_root: tests, scenario_chunk: `${tests}:TEST` }] });
  async function apply(layer: "prd" | "fsd" | "tdd", id: string, parent: string | undefined, contents: Array<{ id: string; content: string }>, changes: GraphChanges) {
    const intent = { id, ...(parent === undefined ? {} : { parent }) };
    const context = unwrap(await (layer === "prd" ? core.prd.create({ id, evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: request } }) :
      core[layer].create({ ...intent, evolution: { protocol: "spec-evolution/1", kind: "analyze" } })));
    if (context.mode !== "discussion-context" || context.evolution === undefined) throw new Error("Real populated source did not yield full evolution context");
    const decisions: Decision[] = [];
    let after: string | null = null;
    for (const item of contents) { decisions.push({ id: item.id, action: "add", reason: "新增实际需求/模块/制品", content: item.content, placement: { file: file(id), after_chunk: after } }); after = item.id; }
    const evolution = { protocol: "spec-evolution/1" as const, kind: "apply" as const, decisions, graph: changes };
    const result = unwrap(await (layer === "prd" ? core.prd.create({ id, contextToken: context.context_token, evolution: { ...evolution, userRequest: request } }) :
      core[layer].create({ ...intent, contextToken: context.context_token, evolution })));
    expect(result.mode).toBe("written");
  }
  unwrap(await core.version.create({ version }));
  let changes = graph(); changes.nodes.set = [node(prd, "prd", null, "root"), node(`${prd}:generate`, "prd", prd, "responsibility")];
  await apply("prd", prd, undefined, [{ id: prd, content: chunk(prd, "克隆产品规划", "保持一份需求、模块和逐文件交付。") },
    { id: `${prd}:generate`, content: chunk(`${prd}:generate`, "完整实际交付", "**用户故事:** 作为开发者，我希望克隆完整可验证规格，以便继续同一工程。\n#### 验收标准\n1. WHEN 交付有效 THEN 系统 SHALL 保留规格、制品和真实验收。") }], changes); unwrap(await core.prd.confirm());
  changes = graph(); changes.nodes.set = [node(fsd, "fsd", null, "root"), node(`${fsd}:engine`, "fsd", fsd, "responsibility"), node(`${fsd}:TEST`, "fsd", fsd, "test")];
  changes.add = [{ src: prd, dst: fsd, rel: "derives" }, { src: `${prd}:generate`, dst: `${fsd}:engine`, rel: "derives" }];
  await apply("fsd", fsd, prd, [{ id: fsd, content: chunk(fsd, "可克隆模块", "完整模块与独立验收。", "") },
    { id: `${fsd}:engine`, content: chunk(`${fsd}:engine`, "字符串接口", "name必填字符串，无默认；成功返回精确问候。非字符串抛USAGE_ERROR，closed边界抛PHASE_NOT_OPEN。", "export function greet(name: string): string;") },
    { id: `${fsd}:TEST`, content: chunk(`${fsd}:TEST`, "模块独立TEST", "独立组合场景按顺序断言有效输入、普通类型错误、阶段边界和再次提交有效输入的结果。", "") }], changes);
  const review = unwrap(await core.fsd.confirm({ reviewContext: true }));
  const examples = new Map<string, { input: string | number; result: unknown }>([
    ["success", { input: "Ada", result: "Hello, Ada!" }],
    ["invalid_input", { input: 42, result: { code: "USAGE_ERROR" } }],
    ["state_boundary", { input: "closed", result: { code: "PHASE_NOT_OPEN" } }],
    ["compatibility", { input: "中文", result: "Hello, 中文!" }],
  ]);
  unwrap(await core.fsd.confirm({ review: { protocol: "interface-review/1", mutationId: "clone-populated-review", requestFingerprint: review.request_fingerprint,
    reviewer: { kind: "model", identity: "clone-populated-consumer" }, items: review.targets.map((target) => {
      const source = review.sources.find((item) => item.chunk_id === target.target_chunk); if (source === undefined) throw new Error("Missing complete actual interface source");
      const line = source.content.split("\n").findIndex((text) => text.includes("export function")) + 1; expect(line).toBeGreaterThan(0);
      const anchor = { sourceId: source.source_id, startLine: line, endLine: line };
      return { targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint, checks: target.criteria.map((criterion) => ({ criterion, verdict: "supported" as const,
        rationale: "规格声明了字符串输入、精确结果、输入错误以及阶段边界。", anchors: [anchor] })),
        scenarios: target.required_scenario_kinds.map((kind, index) => {
          const example = examples.get(kind);
          if (example === undefined) throw new Error("The populated clone fixture has no declared example for " + kind);
          return { id: `${kind}_${index}`, kind, api: "greet", inputJson: JSON.stringify(example.input),
            expectedResultJson: JSON.stringify(example.result), continuation: "下一次调用按自己的输入产生结果。", basis: [anchor] };
        }) };
    }) } }));
  changes = graph(); changes.nodes.set = [node(tests, "tdd", null, "root"), node(`${tests}:TEST`, "tdd", tests, "test")]; changes.add = [{ src: `${fsd}:TEST`, dst: tests, rel: "details" }];
  changes.artifacts.set = [{ tdd_root: tests, target_file: testTarget }]; changes.tests.set = [moduleCoverage([]), coverage(tests, "quality_clone_populated")];
  await apply("tdd", tests, `${fsd}:TEST`, [{ id: tests, content: chunk(tests, "实际测试文件", `${fence}yaml\ntarget_file: ${testTarget}\n${fence}\n使用Node test导入真实greet并逐项断言。`) },
    { id: `${tests}:TEST`, content: chunk(`${tests}:TEST`, "测试制品质量", "1. 每个受管运行用Node test执行自身场景，禁only/skip/todo。\n2. 独立质量场景验证缺失值与Unicode值。\n3. 独立模块场景验证有效调用、普通错误、阶段错误与下一次有效调用。\n4. 任一断言失败必须非零退出。") }], changes);
  changes = graph(); changes.nodes.set = [node(tdd, "tdd", null, "root"), node(`${tdd}:TEST`, "tdd", tdd, "test")]; changes.add = [{ src: `${fsd}:engine`, dst: tdd, rel: "details" }];
  changes.artifacts.set = [{ tdd_root: tdd, target_file: target }]; changes.tests.set = [coverage(tdd, "unit_clone_populated"), moduleCoverage([`${tdd}:TEST`])];
  await apply("tdd", tdd, `${fsd}:engine`, [{ id: tdd, content: chunk(tdd, "单文件完整实现", `${fence}yaml\ntarget_file: ${target}\n${fence}\n导出greet并严格实现已声明所有边界。`) },
    { id: `${tdd}:TEST`, content: chunk(`${tdd}:TEST`, "文件单元TEST", "1. 实际调用greet(Ada)断言精确问候。\n2. greet(42)抛USAGE_ERROR。\n3. greet(closed)抛PHASE_NOT_OPEN。") }], changes);
  await apply("tdd", tests, `${fsd}:TEST`, [], graph()); unwrap(await core.tdd.confirm());
  for (const id of [tdd, tests]) {
    const delivery = unwrap(await core.delivery.prepare({ version, tddRootId: id }));
    const code = id === tdd ? `export function greet(name) {
  if (typeof name !== "string") throw Object.assign(new Error("name"), { code: "USAGE_ERROR" });
  if (name === "closed") throw Object.assign(new Error("closed"), { code: "PHASE_NOT_OPEN" });
  return "Hello, " + name + "!";
}
` : `import test from "node:test";
import assert from "node:assert/strict";
import { greet } from "../src/clone-populated.mjs";

const scenarios = {
  unit_clone_populated() {
    assert.equal(greet("Ada"), "Hello, Ada!");
    assert.throws(() => greet(42), { code: "USAGE_ERROR" });
    assert.throws(() => greet("closed"), { code: "PHASE_NOT_OPEN" });
  },
  quality_clone_populated() {
    assert.throws(() => greet(), { code: "USAGE_ERROR" });
    assert.equal(greet("中文"), "Hello, 中文!");
  },
  module_clone_populated() {
    assert.equal(greet("First"), "Hello, First!");
    assert.throws(() => greet(null), { code: "USAGE_ERROR" });
    assert.throws(() => greet("closed"), { code: "PHASE_NOT_OPEN" });
    assert.equal(greet("Next"), "Hello, Next!");
  },
};
const runId = process.argv[2];
assert.ok(Object.hasOwn(scenarios, runId), "Unknown populated clone TEST run: " + runId);
test(runId, scenarios[runId]);
`;
    const targetFile = path.resolve(work, delivery.target_file); fs.mkdirSync(path.dirname(targetFile), { recursive: true }); fs.writeFileSync(targetFile, code);
    expect(unwrap(await core.generation.registerReceipt({ generationToken: delivery.generation_token })).artifact_sha256).toBe(createHash("sha256").update(code).digest("hex"));
  }
  expect(unwrap(await core.generation.verifyReceipts({ version })).findings).toEqual([]);
  const inspected = unwrap(await core.version.inspect({ version }));
  if (inspected.acceptance === undefined) throw new Error("Actual populated source has no required acceptance plan");
  const runs = inspected.acceptance.required_runs.map((run) => ({ id: run.id, testChunkId: run.test_chunk,
    command: `"${process.execPath}" "${testTarget}" ${run.id}`, timeoutMs: 20_000, after: [] as string[] }));
  expect(runs.map((run) => run.id).sort()).toEqual(POPULATED_CLONE_RUNS);
  unwrap(await core.acceptance.set({ command: "node --test", plan: { protocol: "spec-evolution/1", version, runs } }));
  const accepted = unwrap(await core.acceptance.run()); expect(accepted).toMatchObject({ ran: true, passed: true, layered: { complete: true } });
  expect(unwrap(await core.version.confirm({ version })).passed).toBe(true); unwrap(await core.version.merge({ version }));
  const baseline = cloneOwnerData(await readMutationSnapshot({ project: cloneContext(work), version: { kind: "baseline" } }), "actual populated baseline");
  expect(baseline.semantic.profile).toBe("spec-evolution/1"); expect(baseline.semantic.chunks.length).toBeGreaterThan(0);
  const hostHead = git(work, "rev-parse", "HEAD"), docsHead = git(docs, "rev-parse", "HEAD");
  // Preserve shared raw remote values: the fresh advertised populated remotes
  // replace only fixture-owned originals before the destination is cloned.
  fs.renameSync(fixture.hostRemote, `${fixture.hostRemote}.empty-source`); fs.renameSync(fixture.docsRemote, `${fixture.docsRemote}.empty-source`);
  git(fixture.root, "clone", "--bare", work, fixture.hostRemote); git(fixture.root, "clone", "--bare", docs, fixture.docsRemote);
  return { ...fixture, hostHead, docsHead, repositories: fs.readFileSync(path.join(docs, ".meta/repositories.yaml"), "utf8") };
}

async function cloneHttpBackend(fixture: Fixture) {
  const control = directory("http-control"), ready = path.join(control, "ready.json"), requests = path.join(control, "requests.jsonl");
  const allow = path.join(control, "allow-post"), stop = path.join(control, "stop");
  const username = "clone-test-user", password = "CLONE_PRIVATE_PASSWORD_SENTINEL";
  const child = spawn(process.execPath, ["--input-type=module", "--eval", CLONE_HTTP_BACKEND_SCRIPT,
    JSON.stringify({ root: fixture.root, ready, requests, allow, stop, user: username, password })],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } });
  let stderr = ""; child.stderr.setEncoding("utf8"); child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(ready) && child.exitCode === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  if (!fs.existsSync(ready)) { child.kill(); throw new Error("Actual HTTP fixture did not start: " + stderr); }
  const port = (JSON.parse(fs.readFileSync(ready, "utf8")) as { port: number }).port;
  const transportUrl = "http://127.0.0.1:" + port + "/" + encodeURIComponent(path.basename(fixture.hostRemote));
  const url = "https://clone-auth.invalid/" + encodeURIComponent(path.basename(fixture.hostRemote));
  git(os.homedir(), "config", "--file", process.env.GIT_CONFIG_GLOBAL!, "url." + transportUrl + ".insteadOf", url);
  expect(validateRepositoryUrl(url)).toBe(url);
  return { url, transportUrl, password, allow, requests, credential: { username, password, storage: "store" as const },
    async close() {
      fs.writeFileSync(stop, "stop exact fixture server\n");
      const deadline = Date.now() + 5_000;
      while (child.exitCode === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      if (child.exitCode === null) child.kill();
    } };
}

describe("actual non-interactive authentication", () => {
  it("prepares credentials without a helper, preserves docs on rejection and succeeds on a later explicit call", { timeout: 240_000 }, async () => {
    const fixture = await makeFixture(), server = await cloneHttpBackend(fixture), cwd = directory("http-auth");
    const input = { docsUrl: fixture.docsRemote, hostUrl: server.url }, requests: GitCredentialRequest[] = [];
    try {
      const failed = await withGitAuthentication({ onCredential: async (request) => { requests.push(request); return server.credential; } },
        () => failedClone(cwd, input));
      expect(failed).toMatchObject({ code: "GIT_AUTH_REJECTED", details: { effect: "partial" } });
      expect(failed.message).toContain(server.url); expect(failed.message).toContain("代码仓拉取失败"); expect(failed.message).toContain(cwd);
      expect(requests.length).toBeGreaterThan(0); expect(requests[0]?.canStore).toBe(false);
      const docs = path.join(cwd, "project-docs"), docsHead = git(docs, "rev-parse", "HEAD");
      expect(docsHead).toBe(fixture.docsHead);
      const traffic = fs.readFileSync(server.requests, "utf8").trim().split("\n")
        .map((line) => JSON.parse(line) as { method: string; authenticated: boolean });
      expect(traffic.some((request) => request.method === "GET" && !request.authenticated)).toBe(true);
      expect(traffic.some((request) => request.method === "GET" && request.authenticated)).toBe(true);
      expect(traffic.some((request) => request.method === "POST")).toBe(true);
      expect(failed.message).not.toContain(server.password); expect(JSON.stringify(failed)).not.toContain(server.password);
      fs.writeFileSync(server.allow, "allow exact authenticated transport\n");
      const result = await withGitAuthentication({ onCredential: async (request) => { requests.push(request); return server.credential; } },
        () => cloneProject(cwd, input));
      expect(result).toMatchObject({ resumed: true, host: { url: server.url, commit: fixture.hostHead }, docs: { commit: docsHead } });
      expect(git(cwd, "config", "--local", "--get", "remote.origin.url")).toBe(server.url);
      expect(git(cwd, "remote", "get-url", "origin")).toBe(server.transportUrl);
      expect(fs.readFileSync(path.join(docs, ".meta", "repositories.yaml"), "utf8")).toBe(fixture.repositories);
      expect(fs.readFileSync(path.join(cwd, ".git", "config"), "utf8")).not.toContain(server.password);
      expect(JSON.stringify(requests)).not.toContain(server.password);
    } finally { if (!timedOut) await server.close(); }
  });
});

describe("populated full baseline", () => {
  it("clones a merged populated profile and reads its saved TEST results without console logs", { timeout: 510_000 }, async () => {
    const fixture = await makePopulatedCloneFixture(), cwd = directory("populated 中文 space"), input = { docsUrl: fixture.docsRemote };
    const expected = git(fixture.docsRemote, "ls-tree", "-r", "HEAD").split(/\r?\n/u).filter(Boolean);
    const result = await cloneProject(cwd, input), docs = path.join(cwd, "project-docs");
    expect(result).toMatchObject({ resumed: false, host: { commit: fixture.hostHead, branch: fixture.hostBranch },
      docs: { commit: fixture.docsHead, branch: fixture.docsBranch } });
    const snapshot = cloneOwnerData(await readMutationSnapshot({ project: cloneContext(cwd), version: { kind: "baseline" } }), "cloned populated baseline");
    expect(snapshot.semantic.profile).toBe("spec-evolution/1"); expect(snapshot.semantic.chunks.length).toBeGreaterThan(0);
    expect(snapshot.semantic.graphSchema).toBeUndefined();
    expect(snapshot.semantic.edges).toContainEqual({ src: "[PRD]-clone_populated:generate", dst: "[FSD]-clone_populated:engine", rel: "derives" });
    expect(git(docs, "ls-tree", "-r", "HEAD").split(/\r?\n/u).filter(Boolean)).toEqual(expected);
    expect(fs.readFileSync(path.join(docs, ".meta", "repositories.yaml"), "utf8")).toBe(fixture.repositories);
    expect(git(cwd, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/" + fixture.hostBranch);
    expect(git(docs, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/" + fixture.docsBranch);
    const tag = "refs/tags/" + POPULATED_CLONE_VERSION;
    expect(git(docs, "rev-parse", tag)).toBe(git(fixture.docsRemote, "rev-parse", tag));
    expect(git(cwd, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(git(docs, "status", "--porcelain", "--untracked-files=all")).toBe("");
    const wrapper = fs.readFileSync(result.wrapper), before = treeHash(cwd);
    expect(wrapper.length).toBeGreaterThan(0); expect((await cloneProject(cwd, input)).resumed).toBe(true);
    expect(treeHash(cwd)).toBe(before); expect(fs.readFileSync(result.wrapper)).toEqual(wrapper);

    const historical = unwrap(await api(cwd).version.inspect({ version: POPULATED_CLONE_VERSION }));
    expect(historical).toMatchObject({ phase: "merged", bindings: { docs_ref: POPULATED_CLONE_VERSION, code_result: fixture.hostHead },
      acceptance: { version: POPULATED_CLONE_VERSION, complete: true, uncovered_runs: [] } });
    expect(historical.acceptance?.evidence.map(({ run_id, status, exit_code }) => ({ run_id, status, exit_code }))
      .sort((left, right) => left.run_id.localeCompare(right.run_id))).toEqual(
      POPULATED_CLONE_RUNS.map((run_id) => ({ run_id, status: "passed", exit_code: 0 })));
    expect(fs.existsSync(path.join(docs, ".meta", "acceptance", POPULATED_CLONE_VERSION, "logs"))).toBe(false);
    expect(treeHash(cwd)).toBe(before);

    const source = api(path.join(fixture.root, "docs work"));
    const client = api(cwd);
    const project = cloneContext(cwd);
    const historicalInput = { version: POPULATED_CLONE_VERSION };
    const sourceGraph = unwrap(await source.graph.export(historicalInput));
    const sourceEndpoints = sourceGraph.edges.map(({ src, dst, rel }) => ({ src, dst, rel }));
    expect(sourceEndpoints.length).toBeGreaterThan(0);
    const sourceGeneration = unwrap(await source.generation.status(historicalInput));
    expect(sourceGeneration.items).toHaveLength(2);
    for (const item of sourceGeneration.items) {
      expect(item).toMatchObject({ artifact_state: "loaded", receipt_present: true,
        artifact_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u), findings: [] });
      expect(item.artifact_sha256).toBe(item.receipt_artifact_sha256);
    }
    const verifyOriginalHistory = async () => {
      const graph = unwrap(await client.graph.export(historicalInput));
      expect(graph.edges.map(({ src, dst, rel }) => ({ src, dst, rel }))).toEqual(sourceEndpoints);
      expect(unwrap(await client.generation.status(historicalInput))).toEqual(sourceGeneration);
    };
    await verifyOriginalHistory();

    const graphPath = path.join(project.metaRoot, "specgraph.yaml");
    const storedGraph = fs.readFileSync(graphPath);
    const beforeRefresh = hashTree(cwd);
    fs.writeFileSync(result.wrapper, "outdated project entrypoint\n");
    const refreshed = unwrap(await client.project.init({ refreshWrapper: true }));
    if (!("createdFiles" in refreshed)) throw new Error("Wrapper refresh returned a project check result");
    expect(refreshed.createdFiles).toEqual([CURRENT_REL]);
    expect(fs.readFileSync(result.wrapper)).toEqual(wrapper);
    expect(fs.readFileSync(graphPath)).toEqual(storedGraph);
    expect(hashTree(cwd)).toEqual(beforeRefresh);
    await verifyOriginalHistory();

    const ordinary = "v1.1";
    expect(unwrap(await client.version.create({ version: ordinary }))).toMatchObject({ based_on: POPULATED_CLONE_VERSION });
    const ordinarySnapshot = cloneOwnerData(await readSpecSnapshot({ project, version: { kind: "version", id: ordinary } }), "ordinary working version in the clone");
    expect(ordinarySnapshot.graphSchema).toBeUndefined();
    expect(ordinarySnapshot.edges).toEqual(snapshot.semantic.edges);
    expect(ordinarySnapshot.artifacts).toEqual(snapshot.semantic.artifacts);
    unwrap(await client.version.revert({ version: ordinary, confirm: true }));

    const preflight = cloneOwnerData(await readMigrationPreflight({ project }), "preflight the cloned historical graph");
    expect(preflight).toMatchObject({ sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2", eligible: true });
    const conversion = "v1.2";
    const opened = cloneOwnerData(await openVersion({ project, version: conversion, migration: {
      protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint,
    } }), "explicitly open a graph conversion in the clone");
    expect(opened).toMatchObject({ basedOn: POPULATED_CLONE_VERSION, phase: "empty",
      migration: { baselineFingerprint: preflight.baselineFingerprint } });
    const converted = cloneOwnerData(await readSpecSnapshot({ project, version: { kind: "version", id: conversion } }), "explicit conversion graph");
    expect(converted).toMatchObject({ graphSchema: "ait-specgraph/2",
      migration: { sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2" } });
    expect(fs.readFileSync(graphPath)).toEqual(storedGraph);
    await verifyOriginalHistory();
  });
});
});

describe("module_project_publication_tests", () => {
const HOST_PATH = "src/app.txt";

const STAGED_PATH = "unrelated/staged.txt";

const WORKTREE_PATH = "unrelated/worktree.txt";

const temporaryRoots = new Set<string>();

const environmentBefore = new Map<string, string | undefined>();

const retainedPublicationFixtures = new Set<string>();

let publicationTimedOut = false;

function sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

function data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    throw new Error(`${label}: ${result.code}: ${result.error}`);
  }
  return result.data;
}

function rememberEnvironment(key: string): void {
  if (!environmentBefore.has(key)) environmentBefore.set(key, process.env[key]);
}

function setEnvironment(key: string, value: string): void {
  rememberEnvironment(key);
  process.env[key] = value;
}

function clearEnvironment(key: string): void {
  rememberEnvironment(key);
  delete process.env[key];
}

function temporaryRoot(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryRoots.add(directory);
  return directory;
}

function isolateProcess(home: string): void {
  fs.mkdirSync(home, { recursive: true });
  const globalConfig = path.join(home, "publication-global.gitconfig");
  fs.writeFileSync(globalConfig, "", "utf8");
  setEnvironment("HOME", home);
  setEnvironment("USERPROFILE", home);
  setEnvironment("GIT_CONFIG_GLOBAL", globalConfig);
  setEnvironment("GIT_CONFIG_NOSYSTEM", "1");
  setEnvironment("XDG_CONFIG_HOME", path.join(home, "xdg"));
  setEnvironment("GIT_CONFIG_COUNT", "0");
  clearEnvironment("GIT_CONFIG_PARAMETERS");
  setEnvironment("GIT_TERMINAL_PROMPT", "0");
  setEnvironment("GIT_ASKPASS", "");
  setEnvironment("SSH_ASKPASS", "");
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
  ]) clearEnvironment(key);
  expect(path.resolve(os.homedir())).toBe(path.resolve(home));
}

function gitBuffer(cwd: string, args: readonly string[], input?: string): Buffer {
  return execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    input,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

function git(cwd: string, args: readonly string[], input?: string): string {
  return gitBuffer(cwd, args, input).toString("utf8").replace(/\r?\n$/u, "");
}

function configureRepository(cwd: string): void {
  git(cwd, ["config", "user.name", "publication tests"]);
  git(cwd, ["config", "user.email", "publication@example.invalid"]);
  git(cwd, ["config", "commit.gpgsign", "false"]);
  git(cwd, ["config", "tag.gpgsign", "false"]);
  git(cwd, ["config", "core.autocrlf", "false"]);
  git(cwd, ["config", "core.hooksPath", path.join(cwd, ".git", "no-hooks")]);
}

function initializeRepository(cwd: string): void {
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, ["init", "--quiet", "--initial-branch=main"]);
  configureRepository(cwd);
}

function writeFile(cwd: string, relative: string, value: string | Uint8Array): void {
  const target = path.join(cwd, ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, value);
}

function commitAll(cwd: string, message: string): string {
  git(cwd, ["add", "--all"]);
  git(cwd, ["commit", "--quiet", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

beforeEach(() => {
  if (publicationTimedOut) throw new Error("Prior publication test timed out; its original fixture and environment remain preserved");
});

afterEach((context) => {
  const result = context.task.result;
  const timedOut = result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (result?.state === "fail" || timedOut) {
    if (timedOut) publicationTimedOut = true;
    for (const directory of temporaryRoots) retainedPublicationFixtures.add(directory);
    console.error(JSON.stringify({ publicationTest: context.task.name, timedOut,
      errors: result?.errors?.map((error) => error.message) ?? [], retainedPublicationFixtures: [...retainedPublicationFixtures] }));
  }
  if (publicationTimedOut) return;
  for (const [key, value] of environmentBefore) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  environmentBefore.clear();
  for (const directory of [...temporaryRoots].sort((left, right) => right.length - left.length)) {
    if (retainedPublicationFixtures.has(directory)) continue;
    const resolved = path.resolve(directory);
    const relative = path.relative(path.resolve(os.tmpdir()), resolved);
    if (
      !relative || relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
      !(path.basename(resolved).startsWith("ait-publication-") || path.basename(resolved).startsWith("ait-pub-h-"))
    ) {
      throw new Error(`refusing to remove non-publication fixture: ${resolved}`);
    }
    fs.rmSync(resolved, { recursive: true, force: true });
    temporaryRoots.delete(directory);
  }
});

interface NewPublicationFixture {
  root: string;
  home: string;
  project: Protocol.ProjectContext;
  hostRemote: string | null;
  docsRemote: string;
}

async function withNewPublication<T>(
  work: (fixture: NewPublicationFixture) => Promise<T>,
  options: { host?: boolean; hostBranch?: string; docsBranch?: string } = {},
): Promise<T> {
  const root = temporaryRoot("ait-publication-new-project-");
  const home = temporaryRoot("ait-pub-h-");
  isolateProcess(home);
  const initialized = publicData(await publicationClient(root).project.init({ name: "publication_fixture" }),
    "initialize empty publication project");
  expect(initialized).toMatchObject({ status: "fresh", project_model: "spec-evolution/1", specification_state: "empty" });
  const docs = path.join(root, "project-docs");
  const project = { cwd: root, docsRoot: path.join(docs, "docs"), metaRoot: path.join(docs, ".meta") };
  configureRepository(docs);
  const hostBranch = options.hostBranch ?? "main";
  const docsBranch = options.docsBranch ?? "main";
  if (git(docs, ["symbolic-ref", "--short", "HEAD"]) !== docsBranch) git(docs, ["branch", "-m", docsBranch]);
  let hostRemote: string | null = null;
  if (options.host !== false) {
    initializeRepository(root);
    if (hostBranch !== "main") git(root, ["branch", "-m", hostBranch]);
    fs.appendFileSync(path.join(root, ".git", "info", "exclude"), "/project-docs/\n", "utf8");
    writeFile(root, ".gitignore", "project-docs/\n");
    writeFile(root, HOST_PATH, "actual host baseline\n");
    commitAll(root, "host publication baseline");
    hostRemote = temporaryRoot("ait-publication-new-host-remote-");
    git(root, ["init", "--bare", "--initial-branch=" + hostBranch, hostRemote]);
    git(root, ["remote", "add", "origin", hostRemote]);
    git(root, ["push", "--set-upstream", "origin", hostBranch]);
  }
  const docsRemote = temporaryRoot("ait-publication-new-docs-remote-");
  git(root, ["init", "--bare", "--initial-branch=" + docsBranch, docsRemote]);
  git(docs, ["remote", "add", "origin", docsRemote]);
  git(docs, ["push", "--set-upstream", "origin", docsBranch]);
  return work({ root, home, project, hostRemote, docsRemote });
}

function preserveUserChanges(directory: string, label: string): () => void {
  const staged = Buffer.from(label + " staged\n");
  const worktree = Buffer.from(label + " worktree\n");
  const untracked = Buffer.from([0x75, 0x73, 0x65, 0x72, 0x00, 0xff]);
  writeFile(directory, STAGED_PATH, staged);
  git(directory, ["add", "--", STAGED_PATH]);
  writeFile(directory, STAGED_PATH, label + " staged worktree\n");
  writeFile(directory, WORKTREE_PATH, worktree);
  writeFile(directory, "unrelated/untracked.bin", untracked);
  const stagedBlob = gitBuffer(directory, ["show", `:${STAGED_PATH}`]);
  return () => {
    expect(gitBuffer(directory, ["show", `:${STAGED_PATH}`])).toEqual(stagedBlob);
    expect(fs.readFileSync(path.join(directory, STAGED_PATH))).toEqual(Buffer.from(label + " staged worktree\n"));
    expect(fs.readFileSync(path.join(directory, WORKTREE_PATH))).toEqual(worktree);
    expect(fs.readFileSync(path.join(directory, "unrelated/untracked.bin"))).toEqual(untracked);
    expect(git(directory, ["diff", "--cached", "--name-only"])).toBe(STAGED_PATH);
  };
}

async function observeDocumentCommit<T>(docs: string, commit: () => Promise<T>): Promise<T> {
  const docsRoot = fs.realpathSync(docs);
  const trace = path.join(temporaryRoot("ait-publication-merge-trace-"), "git-events.jsonl");
  const previous = process.env.GIT_TRACE2_EVENT;
  // The API worker inherits this before dispatch. Fixture setup and publication stay outside the trace.
  setEnvironment("GIT_TRACE2_EVENT", trace.split(path.sep).join("/"));
  let result: T;
  try {
    result = await commit();
  } finally {
    if (previous === undefined) clearEnvironment("GIT_TRACE2_EVENT");
    else setEnvironment("GIT_TRACE2_EVENT", previous);
  }

  const events = fs.readFileSync(trace, "utf8").trimEnd().split(/\r?\n/u).map((line) => JSON.parse(line) as {
    event: string;
    sid: string;
    worktree?: string;
    name?: string;
    argv?: string[];
  });
  const worktrees = new Map<string, string>();
  for (const { event, sid, worktree } of events) {
    if (event === "def_repo" && worktree !== undefined) worktrees.set(sid, worktree);
  }
  const commands = events.filter(({ event }) => event === "cmd_name");
  const docCommands = commands.filter(({ sid }) => {
    const worktree = worktrees.get(sid);
    return worktree !== undefined && path.relative(docsRoot, worktree) === "";
  });
  expect(docCommands.length).toBeGreaterThan(0);
  const adds = docCommands.filter(({ name }) => name === "add");
  expect(adds).toHaveLength(1);
  expect(events.find(({ event, sid }) => event === "start" && sid === adds[0]!.sid)?.argv)
    .toEqual(expect.arrayContaining(["add", "-A", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"]));
  expect(docCommands.filter(({ name }) => name === "write-tree")).toHaveLength(1);
  for (const { sid, name } of commands) {
    if (name === "hash-object" || name === "mktree") {
      expect(worktrees.has(sid), `Trace2 could not attribute git ${name} to a worktree`).toBe(true);
    }
  }
  expect(docCommands.filter(({ name }) => name === "hash-object" || name === "mktree")).toHaveLength(0);
  return result;
}

function installPublicationHook(remote: string, events: string, label: "host" | "docs", rejectedRef?: string): string {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const hooks = path.join(remote, "hooks");
  const hook = path.join(hooks, "update");
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(hook, "#!/bin/sh\nprintf '%s:%s\\n' " + quote(label) + ' "$1" >> ' +
    quote(events.replaceAll("\\", "/")) + "\n" + (rejectedRef === undefined ? "" :
      'if [ "$1" = ' + quote(rejectedRef) + " ]; then echo 'owned-publication-tag-rejected' >&2; exit 1; fi\n") + "exit 0\n");
  fs.chmodSync(hook, 0o755);
  git(remote, ["config", "core.hooksPath", hooks]);
  return hook;
}

function initializedModuleInterface(): string {
  const rejected = (name: string, message: string, code: string) => JSON.stringify({ settled: "rejected", error: { name, message, code } });
  return [
    "#### identity(name)",
    "| 项目 | 本接口契约 |", "| --- | --- |",
    '| 入口与环境 | Node.js >=22 同步 ES module 命名导出 identity，制品 src/native-init.mjs。测试通过 import { identity } from "../src/native-init.mjs" 调用。无第三方依赖、初始化或释放；真实生成和回执完成后才能消费文件。 |',
    '| 签名与类型 | export function identity(name: string): string; 唯一必填 JavaScript string 参数，成功同步返回 string；不是 Promise/信封。失败抛 Error 或 TypeError，其 name/message/code 都是 string。没有隐藏依赖类型。 |',
    '| 输入 | name 必填且无默认；undefined、null、number、boolean、array、object 均因 typeof name !== "string" 拒绝。空串合法，其他字符原样保留，不 trim、不解析URL/路径/凭据。精确字符串 "closed" 和 "unavailable" 是下述输入哨兵。 |',
    '| 结果 | identity("Ada") 精确返回 "Hello, Ada!"；一般成功等于 "Hello, " + name + "!"，空串返回 "Hello, !"。结果仅证明本次纯函数求值，不证明AIT生成、回执或整体验收完成。 |',
    '| 非法输入 | 非string先抛 TypeError，message="string required"、code="USAGE_ERROR"，例如identity(42)；非法类型优先于两个字符串哨兵。 |',
    '| 状态边界 | name==="closed" 时抛 Error，message="closed"、code="PHASE_NOT_OPEN"。仅是夹具输入，不读取或改变AIT阶段。 |',
    '| 失败结果 | name==="unavailable" 时抛 Error，message="source unavailable"、code="SOURCE_MISSING"。调用方捕获后停止本次求值，不自动重试或换身份；相同输入仍抛同码，失败时返回精确异常。 |',
    '| 状态顺序 | 先完成真实文件交付及回执，再import和调用；每次调用独立。成功后可作后续独立调用；抛错不会返回成功值，不推进AIT阶段。规格确认与验收仍由AIT实际owners完成。 |',
    '| 副作用 | 不写文件、Git、图、配置或入参，不启动进程，不访问网络/凭据，不改变共享状态；成功和所有抛错分支均无外部效果，因此无补偿需求。 |',
    '| 重复与并发 | 同参数同版本结果或错误相同；多个纯函数调用互不影响。没有callback、progress、cancel、timeout或重入写入。AIT同项目写调用仍由宿主串行await，不因纯函数可并发扩大权限。 |',
    '| 版本与载体 | 本夹具版本v1.0固定上述结果。Node内存同步函数，无CLI/文件返回/自动兼容回退；制品缺失先停止，不能借旧文件伪造完成。 |',
    '| 完整走查 | 先import真实模块；try identity("Ada")并比较精确字符串，再分别try 42、"closed"、"unavailable"并在catch检查error.name/message/code；失败停止本次调用，后续合法输入是独立求值。下方input JSON与expected JSON是可直接消费的具体场景。 |',
    "| 场景 | input JSON | expected JSON | 后续 |", "| --- | --- | --- | --- |",
    '| success | "Ada" | "Hello, Ada!" | 比较精确结果后继续独立调用。 |',
    "| invalid_input | 42 | " + rejected("TypeError", "string required", "USAGE_ERROR") + " | 捕获并停止本次求值。 |",
    '| state_boundary | "closed" | ' + rejected("Error", "closed", "PHASE_NOT_OPEN") + " | 停止本次求值，不改变AIT阶段。 |",
    '| failure_recovery | "unavailable" | ' + rejected("Error", "source unavailable", "SOURCE_MISSING") + " | 捕获错误并停止本次调用。 |",
    '| compatibility | "Ada" | "Hello, Ada!" | 核对此版本，不改用另一版本。 |',
  ].join("\n") + "\n";
}

function initializedModuleReview(context: InterfaceReviewContext, mutationId: string): InterfaceReviewSubmission {
  const criteria: Record<string, { rows: string[]; required: string[] }> = {
    "D19.01": { rows: ["入口与环境"], required: ["Node.js >=22", "import { identity }", "无第三方依赖"] },
    "D19.02": { rows: ["输入"], required: ["必填且无默认", "undefined", "空串合法"] },
    "D19.03": { rows: ["签名与类型"], required: ["export function identity(name: string): string;", "Error 或 TypeError", "隐藏依赖类型"] },
    "D19.04": { rows: ["结果"], required: ["Hello, Ada!", "Hello, !", "不证明AIT"] },
    "D19.05": { rows: ["非法输入", "状态边界", "失败结果"], required: ["USAGE_ERROR", "PHASE_NOT_OPEN", "SOURCE_MISSING"] },
    "D19.06": { rows: ["状态顺序"], required: ["抛错不会返回成功值", "不推进AIT阶段", "实际owners"] },
    "D19.07": { rows: ["副作用"], required: ["不写文件", "不启动进程", "无外部效果"] },
    "D19.08": { rows: ["失败结果"], required: ["不自动重试或换身份", "失败时返回精确异常"] },
    "D19.09": { rows: ["完整走查"], required: ["先import真实模块", '"Ada"', '"closed"', '"unavailable"', "error.name/message/code"] },
    "D19.10": { rows: ["重复与并发"], required: ["互不影响", "宿主串行await", "callback"] },
    "D19.11": { rows: ["版本与载体"], required: ["v1.0", "Node内存同步函数", "无CLI/文件返回/自动兼容回退"] },
    "D19.12": { rows: ["完整走查", "success", "invalid_input", "state_boundary", "failure_recovery", "compatibility"], required: ["input JSON", "expected JSON"] },
  };
  return { protocol: "interface-review/1", mutationId, requestFingerprint: context.request_fingerprint,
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
          const input = kind === "invalid_input" ? 42 : kind === "state_boundary" ? "closed" : kind === "failure_recovery" ? "unavailable" : "Ada";
          const expected = kind === "success" || kind === "compatibility" ? "Hello, Ada!" : { settled: "rejected", error: {
            name: kind === "invalid_input" ? "TypeError" : "Error", message: kind === "invalid_input" ? "string required" : kind === "state_boundary" ? "closed" : "source unavailable",
            code: kind === "invalid_input" ? "USAGE_ERROR" : kind === "state_boundary" ? "PHASE_NOT_OPEN" : "SOURCE_MISSING" } };
          return { id: "init_" + kind + "_" + index, kind, api: "identity", inputJson: JSON.stringify(input), expectedResultJson: JSON.stringify(expected),
            continuation: kind === "success" || kind === "compatibility" ? "比较本版本精确结果后允许下一次独立调用。" : "捕获完整错误并停止本次求值，不改变AIT状态或自动重试。", basis: [anchor(kind)] };
        }) };
    }) };
}

async function buildManagedPublication(fixture: NewPublicationFixture) {
  const cwd = fixture.root, project = fixture.project;
  const client = publicationClient(cwd);
  publicData(await client.project.setRepositories({
    hostUrl: fixture.hostRemote!, docsUrl: fixture.docsRemote, hostBranch: "main", docsBranch: "main",
  }), "actual shared publication association");
  const docsDirectory = path.dirname(project.docsRoot);
  git(docsDirectory, ["add", "--", ".meta/repositories.yaml"]);
  git(docsDirectory, ["commit", "--quiet", "-m", "actual publication association before managed version"]);
  git(cwd, ["rm", "--", HOST_PATH]);
  git(cwd, ["commit", "--quiet", "-m", "remove fixture infrastructure source before managed version"]);
  const initialized = data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "actual empty publication source");
  expect(initialized.semantic.graphSchema).toBe("ait-specgraph/2");
  expect(initialized.semantic.chunks).toEqual([]);
  const version = "v1.0", request = "从合法空项目完整讨论产品，递归拆分可复用模块，并逐文件设计实现与各级TEST；初始化不能伪造规格。";
  const prd = "[PRD]-native_init", root = "[FSD]-native_init", leaf = "[FSD]-native_init-engine";
  const rootTests = root + ":TEST", leafTests = leaf + ":TEST";
  const implementation = "[TDD]-native_init_identity", unitTest = implementation + ":TEST";
  const files: Record<string, string> = { [prd]: "prd/" + prd + ".md", [root]: "fsd/" + root + ".md",
    [leaf]: "fsd/" + leaf + ".md", [implementation]: "tdd/" + implementation + ".md" };
  const targets: Record<string, string> = { [rootTests]: "tests/native-init-root.test.mjs", [leafTests]: "tests/native-init-leaf.test.mjs",
    [implementation]: "src/native-init.mjs", [unitTest]: "tests/native-init-identity.test.mjs" };
  const owners = [
    { id: implementation, file: files[implementation]!, kind: "tdd-root" },
    { id: unitTest, file: files[implementation]!, kind: "tdd-test" },
    { id: leafTests, file: files[leaf]!, kind: "fsd-test" },
    { id: rootTests, file: files[root]!, kind: "fsd-test" },
  ] as const;
  const declaration = (owner: string) => "~~~yaml\ntarget_file: " + targets[owner] + "\n~~~\n";
  const moduleCoverage = (module: string, children: string[], units: string[]): TestBinding => {
    const isRoot = module === root;
    const test = module + ":TEST";
    const level = isRoot ? "root" : "leaf";
    return { test_chunk: test, kind: "module", subjects: [module + (isRoot ? ":engine" : ":identity")],
      test_tdd_roots: [], child_tests: children, unit_targets: units,
      runs: [{ id: "quality_native_init_" + level, scenario_chunk: null },
        { id: "module_native_init_" + level, scenario_chunk: test }] };
  };
  const graph = (): GraphChanges => ({ nodes: { set: [], remove: [] }, add: [], remove: [],
    artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] },
    interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } });
  const chunk = (id: string, title: string, body: string, fsd = false) => "<!-- @id:" + id + " -->\n## " + title + "\n" + body + "\n" + (fsd ? "### 对外接口\n" : "");
  const node = (id: string, file: string, layer: Protocol.Layer, parent: string | null, role: NodeInput["role"]): NodeInput => ({ id, file, layer, containing_chunk: parent, role });
  const current = async () => data(await readMutationSnapshot({ project, version: { kind: "version", id: version } }), "actual initialized module snapshot");
  async function apply(layer: Protocol.Layer, scope: Parameters<typeof reviewLayer>[0]["scope"],
    contents: Array<{ id: string; content: string }>, delta: GraphChanges) {
    const id = scope.kind === "decompose" ? scope.childRoot : Object.keys(files).find((key) => files[key] === scope.file)!;
    const invoke = (step: { kind: "analyze" } | { kind: "apply"; contextToken: string; decisions: Decision[]; graph: GraphChanges }) => {
      const protocol = "spec-evolution/1" as const;
      const input = { id, file: scope.file };
      if (scope.kind === "prd") {
        return step.kind === "analyze"
          ? client.prd.create({ ...input, evolution: { protocol, kind: "analyze", userRequest: request } })
          : client.prd.create({ ...input, contextToken: step.contextToken, evolution: {
            protocol, kind: "apply", userRequest: request, decisions: step.decisions, graph: step.graph,
          } });
      }
      const value = step.kind === "analyze"
        ? { evolution: { protocol, kind: "analyze" as const } }
        : { contextToken: step.contextToken, evolution: { protocol, kind: "apply" as const, decisions: step.decisions, graph: step.graph } };
      if (scope.kind === "decompose") return client.fsd.decompose({ parentSplit: scope.parent, childRootId: id, file: scope.file, ...value });
      const documentInput = { ...input, ...(scope.parent === undefined ? {} : { parent: scope.parent }), ...value };
      return scope.kind === "fsd" ? client.fsd.create(documentInput) : client.tdd.create(documentInput);
    };
    const before = await current();
    const discussion = publicData<DocumentResult | DecomposeResult>(await invoke({ kind: "analyze" }), "public " + layer + " discussion");
    if (discussion.mode !== "discussion-context" || discussion.evolution === undefined) throw new Error("Complete public discussion missing");
    expect(discussion.context_token).toEqual(expect.any(String));
    expect(discussion.context_token).not.toBe("");
    expect(discussion.version).toBe(version);
    expect(discussion.evolution.scope).toEqual({ root_id: id, file: scope.file, layer });
    expect(discussion.evolution.original_request).toBe(request);
    const document = before.semantic.documents.find((entry) => entry.file === scope.file);
    const documentIds = document?.chunks.map((entry) => entry.id) ?? [];
    expect([...documentIds].sort()).toEqual(before.semantic.chunks.filter((entry) => entry.file === scope.file)
      .map((entry) => entry.id).sort());
    if (document === undefined) expect(discussion.evolution.required_decisions).toEqual([]);
    for (const required of discussion.evolution.required_decisions) {
      expect(document?.chunks.find((entry) => entry.id === required.id)?.sha256).toBe(required.before_hash);
    }
    if (scope.kind === "tdd" && document === undefined) {
      const ids = new Set(discussion.evolution.sources.filter((source) => source.view === "current" && source.state === "active")
        .flatMap((source) => [source.id, ...source.covered_chunks.map((entry) => entry.id)]));
      expect([...ids]).toEqual(expect.arrayContaining([leaf + ":identity", leafTests]));
    }
    const decisions: Decision[] = [];
    let after = document?.chunks.at(-1)?.id ?? null;
    for (const value of contents) {
      decisions.push({ id: value.id, action: "add", content: value.content, reason: "建立实际缺少的需求、模块或制品设计",
        placement: { file: scope.file, after_chunk: after } });
      after = value.id;
    }
    const result = publicData<DocumentResult | DecomposeResult>(await invoke({ kind: "apply", contextToken: discussion.context_token,
      decisions, graph: delta }), "public " + layer + " apply");
    if (result.mode !== "written" || result.evolution === undefined) throw new Error("Complete public apply result missing");
    expect(result).toMatchObject(scope.kind === "decompose"
      ? { file: scope.file, src: scope.parent, dst: id, rel: "decomposes" }
      : { file: scope.file, layer, id });
    expect(result.evolution.revision).toMatch(/^[0-9a-f]{64}$/u);
    expect(result.evolution.decisions.map(({ id, action }) => [id, action]).sort())
      .toEqual(decisions.map(({ id, action }) => [id, action]).sort());
  }
  async function reviewPending(layer: "fsd" | "tdd") {
    expect(data(await readPendingLayerImpacts({ project, version }), "pending before " + layer + " confirmation")).toEqual([]);
    expect((await current()).semantic.continuation?.origins ?? []).toEqual([]);
  }
  expect(publicData(await client.version.create({ version }), "public version open")).toMatchObject({ version, based_on: null });
  let delta = graph(); delta.nodes.set = [node(prd, files[prd]!, "prd", null, "root"), node(prd + ":start", files[prd]!, "prd", prd, "responsibility")];
  await apply("prd", { kind: "prd", file: files[prd]! }, [
    { id: prd, content: chunk(prd, "初始化后的完整产品规划", "保持唯一PRD并从真实空现状逐层形成模块、文件和测试。") },
    { id: prd + ":start", content: chunk(prd + ":start", "可验证的模块起点", "**用户故事:** 作为开发者，我希望空项目能持续形成完整模块和文件设计，以便后续生成不丢失需求身份。\n#### 验收标准\n1. WHEN 初始化并完成逐层讨论 THEN 系统 SHALL 保留唯一文件属主、PRD追溯链及独立TEST。") },
  ], delta);
  publicData(await client.prd.confirm(), "public PRD confirmation");
  delta = graph(); delta.nodes.set = [node(root, files[root]!, "fsd", null, "root"), node(root + ":engine", files[root]!, "fsd", root, "responsibility"), node(root + ":TEST", files[root]!, "fsd", root, "test")];
  delta.add = [{ src: prd, dst: root, rel: "derives" }];
  delta.artifacts.set = [{ owner_chunk: rootTests, target_file: targets[rootTests]! }];
  delta.tests.set = [moduleCoverage(root, [], [])];
  await apply("fsd", { kind: "fsd", file: files[root]!, parent: prd }, [
    { id: root, content: chunk(root, "产品根模块", "根模块提供稳定边界并递归分解复用子模块，模块验收独立于子模块。", true) },
    { id: root + ":engine", content: chunk(root + ":engine", "可复用函数边界", "本职责只分解子模块，完整接口由以下契约约束。", true) + initializedModuleInterface() },
    { id: rootTests, content: chunk(rootTests, "根模块完整验收", declaration(rootTests) + "1. WHEN 后续执行根模块验收 THEN 断言公开函数的成功与三个错误边界。\n2. WHEN 子模块通过 THEN 仍须独立执行本模块的真实root运行，不能复制子结果。", true) },
  ], delta);
  delta = graph(); delta.nodes.set = [node(leaf, files[leaf]!, "fsd", null, "root"), node(leaf + ":identity", files[leaf]!, "fsd", leaf, "responsibility"), node(leaf + ":TEST", files[leaf]!, "fsd", leaf, "test")];
  delta.add = [{ src: root + ":engine", dst: leaf, rel: "decomposes" }];
  delta.artifacts.set = [{ owner_chunk: leafTests, target_file: targets[leafTests]! }];
  delta.tests.set = [moduleCoverage(leaf, [], []), moduleCoverage(root, [leafTests], [])];
  await apply("fsd", { kind: "decompose", file: files[leaf]!, parent: root + ":engine", childRoot: leaf }, [
    { id: leaf, content: chunk(leaf, "纯函数子模块", "最下级模块拥有唯一实现与本模块独立TEST。", true) },
    { id: leaf + ":identity", content: chunk(leaf + ":identity", "唯一文件纯函数", "本叶职责只detail到一个文件TDD，输入与错误可直接消费。", true) + initializedModuleInterface() },
    { id: leafTests, content: chunk(leafTests, "叶模块完整验收", declaration(leafTests) + "1. WHEN 后续执行leaf模块运行 THEN 在真实实现上分别断言成功、非法输入、状态错误和缺失来源。\n2. WHEN 单元测试通过 THEN 仍须独立运行模块验收。", true) },
  ], delta); await reviewPending("fsd");
  const context = publicData(await client.fsd.confirm({ reviewContext: true }), "public complete interface review sources");
  expect(context.targets.map((target) => target.target_chunk).sort()).toEqual([root + ":engine", leaf + ":identity"].sort());
  const review = initializedModuleReview(context, "native-init-first-interface-review");
  expect(review.items).toHaveLength(2);
  expect(review.items.every((item) => item.checks.length === 12 && item.scenarios.length === 5)).toBe(true);
  publicData(await client.fsd.confirm({ review }), "public recursive FSD confirmation");
  const file = files[implementation]!;
  const parent = leaf + ":identity";
  delta = graph();
  delta.nodes.set = [node(implementation, file, "tdd", null, "root"), node(unitTest, file, "tdd", implementation, "test")];
  delta.add = [{ src: parent, dst: implementation, rel: "details" }];
  delta.artifacts.set = [implementation, unitTest].map((id) => ({ owner_chunk: id, target_file: targets[id]! }));
  delta.tests.set = [
    { test_chunk: unitTest, kind: "unit", subjects: [implementation], test_tdd_roots: [], child_tests: [], unit_targets: [],
      runs: [{ id: "unit_native_init_identity", scenario_chunk: null }] },
    moduleCoverage(leaf, [], [unitTest]),
  ];
  await apply("tdd", { kind: "tdd", file, parent }, [
    { id: implementation, content: chunk(implementation, "唯一文件完整设计", declaration(implementation) +
      "仅生成identity，严格实现上层完整参数、返回和三个失败边界。") },
    { id: unitTest, content: chunk(unitTest, "本文件单元约束", declaration(unitTest) +
      "1. WHEN 后续执行本文件单测 THEN 真实断言成功输出及USAGE_ERROR/PHASE_NOT_OPEN/SOURCE_MISSING。\n" +
      "2. WHEN 缺少导出或没有抛错 THEN 测试必须非零失败。\n3. WHEN 实现/来源变化 THEN 原结果不能代替新的实际运行。") },
  ], delta);

  const designed = (await current()).semantic;
  expect(designed.edges).toHaveLength(3);
  expect(designed.edges).toEqual(expect.arrayContaining([
    { src: prd, dst: root, rel: "derives" }, { src: root + ":engine", dst: leaf, rel: "decomposes" },
    { src: parent, dst: implementation, rel: "details" },
  ]));
  expect(designed.artifacts).toHaveLength(owners.length);
  expect(designed.artifacts).toEqual(expect.arrayContaining(owners.map(({ id }) => ({ owner: id, target: targets[id] }))));
  expect(designed.testCoverage).toHaveLength(3);
  expect(designed.testCoverage).toEqual(expect.arrayContaining([
    { test: rootTests, kind: "module", subjects: [root + ":engine"], testTdds: [], childTests: [leafTests], unitTargets: [],
      requiredRuns: expect.arrayContaining([{ id: "module_native_init_root", scenario: rootTests }, { id: "quality_native_init_root", scenario: null }]) },
    { test: leafTests, kind: "module", subjects: [parent], testTdds: [], childTests: [], unitTargets: [unitTest],
      requiredRuns: expect.arrayContaining([{ id: "module_native_init_leaf", scenario: leafTests }, { id: "quality_native_init_leaf", scenario: null }]) },
    { test: unitTest, kind: "unit", subjects: [implementation], testTdds: [], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "unit_native_init_identity", scenario: null }] },
  ]));

  // Reconfirm the leaf TEST after its unit coverage gains the actual TDD owner.
  publicData(await client.fsd.revert(), "reopen FSD for the actual unit TEST coverage");
  await apply("fsd", { kind: "fsd", file: files[root]!, parent: prd }, [], graph());
  await apply("fsd", { kind: "decompose", file: files[leaf]!, parent: root + ":engine", childRoot: leaf }, [], graph());
  const updatedReview = publicData(await client.fsd.confirm({ reviewContext: true }), "updated FSD interface sources");
  const refreshedReview = initializedModuleReview(updatedReview, "native-init-confirmed-coverage-review");
  publicData(await client.fsd.confirm({ review: refreshedReview }), "confirm FSD with its actual unit coverage");
  await apply("tdd", { kind: "tdd", file, parent }, [], graph());
  await reviewPending("tdd");
  publicData(await client.tdd.confirm(), "public complete file-TDD confirmation");
  return { version, prd, rootTests, leafTests, unitTest, owners, targets, client };
}

function publicData<T extends object>(result: ApiResult<T>, label: string): T {
  expect(result.ok, label + ": " + JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}

function publicationClient(cwd: string, options?: CoreApiOptions): CoreApi {
  const previous = process.cwd(); process.chdir(cwd);
  try { return createCoreApi(options); } finally { process.chdir(previous); }
}

function managedPublicationArtifact(target: string, managed: Pick<Awaited<ReturnType<typeof buildManagedPublication>>, "targets" | "rootTests" | "unitTest">): string {
  if (target === "src/native-init.mjs") return 'export function identity(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name==="closed")throw Object.assign(Error("closed"),{code:"PHASE_NOT_OPEN"});if(name==="unavailable")throw Object.assign(Error("source unavailable"),{code:"SOURCE_MISSING"});return "Hello, "+name+"!";}\n';
  const unit = target === managed.targets[managed.unitTest];
  const level = target === managed.targets[managed.rootTests] ? "root" : "leaf";
  const quality = "quality_native_init_" + level, module = "module_native_init_" + level;
  const lines = [
    'import test from "node:test";import assert from "node:assert/strict";import fs from "node:fs";import * as api from "../src/native-init.mjs";',
    'function exportsAre(value){assert.deepEqual(Object.keys(value).sort(),["identity"]);}',
    'function codeIs(call,code){assert.throws(call,{code});}',
    'function contract(){exportsAre(api);assert.equal(api.identity("Ada"),"Hello, Ada!");assert.equal(api.identity(""),"Hello, !");assert.equal(typeof api.identity("Ada"),"string");codeIs(()=>api.identity(42),"USAGE_ERROR");codeIs(()=>api.identity("closed"),"PHASE_NOT_OPEN");codeIs(()=>api.identity("unavailable"),"SOURCE_MISSING");}',
    'test(' + JSON.stringify(quality) + ',()=>{exportsAre({identity(){}});assert.throws(()=>exportsAre({}),{code:"ERR_ASSERTION"});assert.throws(()=>exportsAre({identity(){},extra(){}}),{code:"ERR_ASSERTION"});codeIs(()=>{throw Object.assign(Error("known"),{code:"USAGE_ERROR"})},"USAGE_ERROR");assert.throws(()=>codeIs(()=>{},"USAGE_ERROR"),{code:"ERR_ASSERTION"});assert.throws(()=>codeIs(()=>{throw Object.assign(Error("wrong"),{code:"OTHER"})},"USAGE_ERROR"),{code:"ERR_ASSERTION"});});',
    'test(' + JSON.stringify(module) + ',()=>{const file=new URL("../src/native-init.mjs",import.meta.url),before=fs.readFileSync(file);contract();assert.deepEqual(fs.readFileSync(file),before);});',
  ];
  if (unit) return [...lines.slice(0, 4), 'test("unit_native_init_identity",()=>contract());'].join("\n") + "\n";
  return lines.join("\n") + "\n";
}

function publicationHistoryCopy(source: { root: string; project: Protocol.ProjectContext }, label: string) {
  const root = temporaryRoot("ait-publication-bound-" + label + "-"), docs = path.join(root, "project-docs");
  git(root, ["clone", "--no-hardlinks", "--", source.root, "."]);
  git(root, ["clone", "--no-hardlinks", "--", path.dirname(source.project.docsRoot), docs]);
  configureRepository(root); configureRepository(docs);
  return { root, docs, project: { cwd: root, docsRoot: path.join(docs, "docs"), metaRoot: path.join(docs, ".meta") } };
}

function writeOutsideDocumentPaths(docs: string): void {
  for (let index = 0; index < 256; index++) {
    writeFile(docs, `unrelated/batch ${index % 16}/document ${index}.txt`, `unrelated content ${index}\n`);
  }
}

describe("approved document commit scope", () => {
  it.each([2, 48])("commits approved additions in %i directories alongside modifications and deletions", { timeout: 120_000 }, async (directoryCount) => {
    await withNewPublication(async ({ project, root }) => {
      const docs = path.dirname(project.docsRoot);
      const version = "v1.0";
      const metadataPath = ".meta/versions/" + version + ".yaml";
      const modified = "docs/batch/edited note.txt";
      const deleted = "docs/batch/retired.txt";
      const added = Array.from({ length: directoryCount }, (_, index) => `docs/batch/folder ${index}/[new note].txt`);
      writeFile(docs, ".gitattributes", "docs/batch/edited* text eol=lf\n");
      writeFile(docs, modified, "original\n");
      writeFile(docs, deleted, "retired\n");
      writeFile(docs, STAGED_PATH, "committed user content\n");
      git(docs, ["config", "core.filemode", String(!IS_WINDOWS)]);
      const parent = commitAll(docs, "document batch fixture baseline");
      const codeCommit = git(root, ["rev-parse", "HEAD"]);
      const metadata = [
        "version: " + version, "created_at: 2026-11-30T00:00:00Z", "phase: merged", "docs_commit: null",
        "code_result: " + codeCommit, "revert_anchor:", "  docs_ref: " + version, "  code_result: " + codeCommit, "",
      ].join("\n");
      writeFile(docs, metadataPath, metadata);
      writeFile(docs, modified, "filtered change\r\n");
      if (!IS_WINDOWS) fs.chmodSync(path.join(docs, modified), 0o755);
      fs.unlinkSync(path.join(docs, deleted));
      for (const relative of added) writeFile(docs, relative, relative + "\n");
      const staged = Buffer.from("staged user content\n");
      writeFile(docs, STAGED_PATH, staged);
      git(docs, ["add", "--", STAGED_PATH]);
      const outsideIndex = gitBuffer(docs, ["ls-files", "--stage", "-z", "--", STAGED_PATH]);
      const outsideWorktree = Buffer.from("uncommitted user content\n");
      writeFile(docs, STAGED_PATH, outsideWorktree);
      writeFile(docs, WORKTREE_PATH, outsideWorktree);
      if (directoryCount > 2) writeOutsideDocumentPaths(docs);
      const before = hashTree(docs);

      const approved = [metadataPath, modified, deleted, ...added];
      const binding = await observeDocumentCommit(docs, async () => data(await commitSpecificationCheckpoint({
        project, docsPaths: approved, binding: { hostCommit: codeCommit },
        message: "commit approved document batch", version, metadataPath,
      }), "commit the approved document paths"));
      expect(binding).toEqual({ version, docsCommit: git(docs, ["rev-parse", "HEAD"]), hostCommit: codeCommit, docsAnchor: version });
      const { docsCommit } = binding;
      expect(git(docs, ["rev-parse", "refs/tags/" + version + "^{commit}"])).toBe(docsCommit);
      expect(git(docs, ["rev-parse", docsCommit + "^1"])).toBe(parent);
      expect(git(root, ["rev-parse", "HEAD"])).toBe(codeCommit);
      const changed = git(docs, ["diff-tree", "--no-commit-id", "--name-status", "--no-renames", "-r", "-z", docsCommit])
        .split("\0").slice(0, -1);
      const changes = new Map<string, string>();
      for (let index = 0; index < changed.length; index += 2) changes.set(changed[index + 1]!, changed[index]!);
      expect(changed).toHaveLength(approved.length * 2);
      expect(changes).toEqual(new Map<string, string>([
        [metadataPath, "A"], [modified, "M"], [deleted, "D"], ...added.map((relative): [string, string] => [relative, "A"]),
      ]));
      expect(gitBuffer(docs, ["show", docsCommit + ":" + metadataPath])).toEqual(Buffer.from(metadata));
      expect(gitBuffer(docs, ["show", docsCommit + ":" + modified])).toEqual(Buffer.from("filtered change\n"));
      expect(git(docs, ["ls-tree", docsCommit, "--", modified])).toMatch(IS_WINDOWS ? /^100644 blob /u : /^100755 blob /u);
      expect(gitBuffer(docs, ["show", docsCommit + ":" + added[0]!])).toEqual(Buffer.from(added[0]! + "\n"));
      expect(git(docs, ["ls-tree", docsCommit, "--", deleted])).toBe("");
      expect(git(docs, ["ls-files", "--", deleted])).toBe("");
      expect(git(docs, ["diff", "--cached", "--name-only", "-z"])).toBe(STAGED_PATH + "\0");
      expect(gitBuffer(docs, ["ls-files", "--stage", "-z", "--", STAGED_PATH])).toEqual(outsideIndex);
      expect(gitBuffer(docs, ["show", ":" + STAGED_PATH])).toEqual(staged);
      expect(gitBuffer(docs, ["show", docsCommit + ":" + STAGED_PATH])).toEqual(Buffer.from("committed user content\n"));
      expect(hashTree(docs)).toEqual(before);
      if (!IS_WINDOWS) expect(fs.statSync(path.join(docs, modified)).mode & 0o111).toBe(0o111);
    });
  });

  it("rejects a selected path below an out-of-scope file among many unrelated paths", { timeout: 120_000 }, async () => {
    await withNewPublication(async ({ project, root }) => {
      const docs = path.dirname(project.docsRoot);
      const version = "v1.0", metadataPath = ".meta/versions/" + version + ".yaml";
      const hostCommit = git(root, ["rev-parse", "HEAD"]);
      const docsHead = git(docs, ["rev-parse", "HEAD"]);
      writeFile(docs, metadataPath, [
        "version: " + version, "created_at: 2026-11-30T00:00:00Z", "phase: merged", "docs_commit: null",
        "code_result: " + hostCommit, "revert_anchor:", "  docs_ref: " + version, "  code_result: " + hostCommit, "",
      ].join("\n"));
      writeOutsideDocumentPaths(docs);
      writeFile(docs, STAGED_PATH, "outside staged content\n");
      git(docs, ["add", "--", STAGED_PATH]);
      const blockingFile = "docs/batch/unselected file";
      const approved = blockingFile + "/approved.txt";
      writeFile(docs, blockingFile, "user owns this path\n");
      const index = gitBuffer(docs, ["ls-files", "--stage", "-z"]);
      const worktree = hashTree(docs);

      const rejected = await commitSpecificationCheckpoint({ project, docsPaths: [metadataPath, approved],
        binding: { hostCommit }, message: "reject overlapping approved path", version, metadataPath });
      expect(rejected).toMatchObject({ ok: false, code: "REVERT_PRECHECK_FAILED",
        error: "Selected path conflicts with an unselected user path: " + approved, details: { effect: "none" } });
      expect(git(docs, ["rev-parse", "HEAD"])).toBe(docsHead);
      expect(git(root, ["rev-parse", "HEAD"])).toBe(hostCommit);
      expect(git(docs, ["tag", "--list", version])).toBe("");
      expect(gitBuffer(docs, ["ls-files", "--stage", "-z"])).toEqual(index);
      expect(hashTree(docs)).toEqual(worktree);
    });
  });
});

describe("publication outcomes", () => {
  it("observes the actual divergent host remote, leaves docs not-run, then publishes both without force after a real merge", { timeout: 240_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot), docsBefore = git(fixture.docsRemote, ["rev-parse", "refs/heads/main"]);
      writeFile(fixture.root, HOST_PATH, "local changed host bytes\n"); const localHost = commitAll(fixture.root, "local host change");
      writeFile(docs, "release-note.txt", "new real document bytes\n"); const localDocs = commitAll(docs, "local docs change");
      const plan = data(await planPublication({ project: fixture.project, refs: data(await readPublicationRefs({ project: fixture.project }), "actual original owner refs") }), "fixed local publication plan");
      const other = temporaryRoot("ait-publication-competing-host-"); git(other, ["clone", fixture.hostRemote!, "."]); configureRepository(other);
      writeFile(other, "independent.txt", "actual competing commit\n"); const competing = commitAll(other, "remote competing host commit"); git(other, ["push", "origin", "main"]);
      expect(competing).not.toBe(localHost);
      const failed = data(await publishProject({ plan, expectedFingerprint: plan.fingerprint }), "actual remote host rejection");
      expect(failed.complete).toBe(false); expect(failed.codePrerequisite.state).toBe("failed");
      expect(failed.repositories[0]).toMatchObject({ name: "host", status: "failed", refs: [{ expectedCommit: localHost, observedCommit: null }] });
      expect(failed.repositories[0]?.refs[0]).toMatchObject({ status: "failed", code: "GIT_FAILED", error: expect.any(String) });
      expect(failed.repositories[0]!.refs[0]!.error).toMatch(/reject|fetch first|non.fast.forward/i);
      expect(failed.repositories[1]?.refs.every((ref) => ref.status === "not-run")).toBe(true);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBefore); expect(git(fixture.hostRemote!, ["rev-parse", "refs/heads/main"])).toBe(competing);
      git(fixture.root, ["fetch", "origin"]); git(fixture.root, ["merge", "--no-edit", "origin/main"]);
      const next = data(await planPublication({ project: fixture.project, refs: data(await readPublicationRefs({ project: fixture.project }), "same actual docs refs after legal host merge") }), "new actual publication plan");
      const completed = data(await publishProject({ plan: next, expectedFingerprint: next.fingerprint }), "host then docs publication");
      expect(completed.complete).toBe(true); expect(completed.codePrerequisite.state).toBe("verified");
      expect(git(fixture.hostRemote!, ["rev-parse", "refs/heads/main"])).toBe(git(fixture.root, ["rev-parse", "HEAD"]));
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(localDocs);
      const repeatedPlan = data(await planPublication({ project: fixture.project,
        refs: data(await readPublicationRefs({ project: fixture.project }), "owner refs for exact repeated publication") }), "current same-head plan");
      const repeated = data(await publishProject({ plan: repeatedPlan, expectedFingerprint: repeatedPlan.fingerprint }), "same remote ref no-op");
      expect(repeated.repositories.every((repository) => repository.status === "nothing")).toBe(true);
    });
  });

  it("publishes only docs when the actual host is non-Git and there are no registered code bindings", { timeout: 180_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot); writeFile(docs, "release-note.txt", "actual docs-only change\n"); const expected = commitAll(docs, "docs-only publication");
      const refs = data(await readPublicationRefs({ project: fixture.project }), "actual no-code binding refs"); expect(refs.bindings).toEqual([]);
      const plan = data(await planPublication({ project: fixture.project, refs }), "actual docs-only plan");
      const result = data(await publishProject({ plan, expectedFingerprint: plan.fingerprint }), "actual docs-only publication");
      expect(result).toMatchObject({ complete: true, codePrerequisite: { state: "not-applicable" }, repositories: [{ name: "host", status: "not-applicable" }, { name: "docs", status: "pushed" }] });
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(expected); expect(fs.existsSync(path.join(fixture.root, ".git"))).toBe(false);
    }, { host: false });
  });
});

describe("custom branches and restored version", () => {
  it("uses independent custom branches and their actual upstream destinations", { timeout: 180_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot);
      writeFile(fixture.root, HOST_PATH, "custom host branch bytes\n");
      const hostCommit = commitAll(fixture.root, "custom host publication");
      publicData(await publicationClient(fixture.root).project.setRepositories({
        hostUrl: fixture.hostRemote!, docsUrl: fixture.docsRemote, hostBranch: "code-main", docsBranch: "docs-main",
      }), "share the two actual custom branch destinations");
      writeFile(docs, "release-note.txt", "custom docs branch bytes\n");
      const docsCommit = commitAll(docs, "custom docs publication");
      const plan = data(await planPublication({ project: fixture.project,
        refs: data(await readPublicationRefs({ project: fixture.project }), "custom branch owner refs") }), "custom branch plan");
      expect(plan.repositories.map((repository) => [repository.localRef, repository.remoteRef, repository.upstream])).toEqual([
        ["refs/heads/code-main", "refs/heads/code-main", "refs/remotes/origin/code-main"],
        ["refs/heads/docs-main", "refs/heads/docs-main", "refs/remotes/origin/docs-main"],
      ]);
      const result = data(await publishProject({ plan, expectedFingerprint: plan.fingerprint }), "custom branch publication");
      expect(result).toMatchObject({ complete: true, repositories: [
        { name: "host", status: "pushed", refs: [{ source: "refs/heads/code-main", destination: "refs/heads/code-main", observedCommit: hostCommit }] },
        { name: "docs", status: "pushed", refs: [{ source: "refs/heads/docs-main", destination: "refs/heads/docs-main", observedCommit: docsCommit }] },
      ] });
      expect(git(fixture.hostRemote!, ["rev-parse", "refs/heads/code-main"])).toBe(hostCommit);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/docs-main"])).toBe(docsCommit);

      const cloneRoot = temporaryRoot("ait-publication-retry-clone-");
      const client = publicationClient(cloneRoot);
      const input = { docsUrl: fixture.docsRemote, docsBranch: "docs-main", branch: "code-retry" };
      const failed = await client.project.clone(input);
      expect(failed).toMatchObject({ ok: false, code: "CLONE_BRANCH_NOT_FOUND", error: expect.stringContaining("code-retry"),
        details: { effect: "partial" } });
      const checkoutDocs = path.join(cloneRoot, "project-docs");
      expect(git(checkoutDocs, ["rev-parse", "HEAD"])).toBe(docsCommit);
      expect(fs.existsSync(path.join(cloneRoot, HOST_PATH))).toBe(false);
      const localNote = Buffer.from("user changes between clone calls\n");
      writeFile(checkoutDocs, "local-note.txt", localNote);
      git(fixture.root, ["push", "origin", "HEAD:refs/heads/code-retry"]);
      const retried = publicData(await client.project.clone(input), "repeat clone after the requested code branch is available");
      expect(retried).toMatchObject({ resumed: true,
        host: { url: fixture.hostRemote, branch: "code-retry", commit: hostCommit },
        docs: { url: fixture.docsRemote, branch: "docs-main", commit: docsCommit },
      });
      expect(git(checkoutDocs, ["rev-parse", "HEAD"])).toBe(docsCommit);
      expect(fs.readFileSync(path.join(checkoutDocs, "local-note.txt"))).toEqual(localNote);
      expect(fs.readFileSync(path.join(cloneRoot, HOST_PATH), "utf8")).toBe("custom host branch bytes\n");
    }, { hostBranch: "code-main", docsBranch: "docs-main" });
  });

  it("publishes real C/D bindings in order, retries the short tag, and restores the version in a fresh clone", { timeout: 1_200_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const hostRemote = fixture.hostRemote;
      if (hostRemote === null) throw new Error("Bound publication requires the host remote");
      const docs = path.dirname(fixture.project.docsRoot);
      const managed = await buildManagedPublication(fixture);
      const client = managed.client;
      const expectedArtifacts = new Map<string, Buffer>();
      for (const { id, file, kind } of managed.owners) {
        const delivery = publicData(await client.delivery.prepare({ ownerChunkId: id, version: managed.version, output: "memory" }),
          "public one-file delivery");
        expect(Buffer.byteLength(delivery.content, "utf8")).toBe(delivery.bytes);
        expect(sha256(delivery.content)).toBe(delivery.sha256);
        expect(delivery.content).toContain("<!-- @id:" + id + " -->");
        expect(delivery.content).toContain("<!-- @id:" + managed.prd + " -->");
        const owner = { owner_chunk_id: id, owner_kind: kind, owner_file: file, target_file: managed.targets[id] };
        expect(delivery).toMatchObject({ ...owner, version: managed.version, target_state: "absent" });
        if (kind === "tdd-root") expect(delivery.tdd_root).toBe(id);
        else expect(delivery).not.toHaveProperty("tdd_root");
        if (kind === "tdd-test") {
          const tested = expectedArtifacts.get("src/native-init.mjs");
          expect(tested).toBeDefined();
          expect(delivery.content).toContain('"tested_file": "src/native-init.mjs"');
          expect(delivery.content).toContain(tested!.toString("utf8"));
        }
        const bytes = Buffer.from(managedPublicationArtifact(delivery.target_file, managed));
        writeFile(fixture.root, delivery.target_file, bytes);
        expectedArtifacts.set(delivery.target_file, bytes);
        const receipt = publicData(await client.generation.registerReceipt({ generationToken: delivery.generation_token }),
          "public one-file receipt");
        expect(receipt).toMatchObject({ ...owner, version: managed.version,
          bundle_sha256: delivery.sha256, artifact_sha256: sha256(bytes) });
      }
      expect(publicData(await client.generation.verifyReceipts({ version: managed.version }), "complete bound receipts"))
        .toMatchObject({ passed: true, findings: [] });
      const inspection = publicData(await client.version.inspect({ version: managed.version }), "required publication runs");
      if (inspection.acceptance === undefined) throw new Error("Bound acceptance contract missing");
      expect([...inspection.acceptance.required_runs].sort((left, right) => left.id.localeCompare(right.id))).toEqual([
        { id: "module_native_init_leaf", test_chunk: managed.leafTests, scenario_chunk: managed.leafTests },
        { id: "module_native_init_root", test_chunk: managed.rootTests, scenario_chunk: managed.rootTests },
        { id: "quality_native_init_leaf", test_chunk: managed.leafTests, scenario_chunk: null },
        { id: "quality_native_init_root", test_chunk: managed.rootTests, scenario_chunk: null },
        { id: "unit_native_init_identity", test_chunk: managed.unitTest, scenario_chunk: null },
      ]);
      const runs = inspection.acceptance.required_runs.map((run) => {
        expect(run).not.toHaveProperty("test_tdd_root");
        const target = managed.targets[run.test_chunk];
        if (target === undefined) throw new Error("Run selects an unowned TEST");
        return { id: run.id, testChunkId: run.test_chunk,
          command: '"' + process.execPath + '" --test --test-name-pattern="^' + run.id + '$" "' + target + '"',
          timeoutMs: 20_000, after: run.id === "module_native_init_root" ? ["module_native_init_leaf"] : [] };
      });
      publicData(await client.acceptance.set({ command: "node --test", plan: { protocol: "spec-evolution/1", version: managed.version, runs } }), "five independent run plan");
      const accepted = publicData(await client.acceptance.run(), "five independent publication runs");
      expect(accepted).toMatchObject({ ran: true, passed: true, exitCode: 0, layered: { complete: true, uncovered_runs: [] } });
      if (accepted.layered === undefined) throw new Error("Actual run evidence missing");
      const confirmed = publicData(await client.version.confirm({ version: managed.version }), "final bound confirmation");
      expect(confirmed).toMatchObject({ version: managed.version, passed: true, acceptance: { ran: true, passed: true, exitCode: 0,
        layered: { complete: true, uncovered_runs: [] } } });
      const confirmedEvidence = confirmed.acceptance.layered?.evidence;
      if (confirmedEvidence === undefined) throw new Error("Final confirmation run evidence missing");
      for (const run of runs) {
        const expected = { status: "passed", exit_code: 0, signal: null, reason: null, log_ref: null,
          started_at: expect.any(String), finished_at: expect.any(String), source_fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u) };
        const evidence = accepted.layered.evidence.filter((entry) => entry.run_id === run.id).at(-1);
        const current = confirmedEvidence.filter((entry) => entry.run_id === run.id).at(-1);
        expect(evidence).toMatchObject(expected);
        expect(current).toMatchObject(expected);
        expect(current!.evidence_id).not.toBe(evidence!.evidence_id);
      }
      const docsParent = git(docs, ["rev-parse", "HEAD"]);
      const checkDocs = preserveUserChanges(docs, "docs publication");
      const merged = await observeDocumentCommit(docs, async () =>
        publicData(await client.version.merge({ version: managed.version }), "final bound merge"));
      expect(merged.git).toBe("committed");
      const codeCommit = git(fixture.root, ["rev-parse", "HEAD"]);
      const docsCommit = git(docs, ["rev-parse", "HEAD"]);
      expect(confirmed.code_result).toBe(codeCommit);
      expect(merged.commit).toBe(docsCommit);
      expect(git(docs, ["rev-parse", "refs/tags/" + managed.version])).toBe(docsCommit);
      expect(git(docs, ["rev-parse", docsCommit + "^1"])).toBe(docsParent);
      const promotedPrd = "docs/prd/" + managed.prd + ".md";
      const docsChanges = git(docs, ["diff-tree", "--no-commit-id", "--name-status", "--no-renames", "-r", "-z", docsCommit]);
      expect(docsChanges).toContain("A\0" + promotedPrd + "\0");
      expect(docsChanges).toContain("M\0.meta/chunks-index.yaml\0");
      expect(docsChanges.split("\0")).not.toContain(STAGED_PATH);
      expect(gitBuffer(docs, ["show", docsCommit + ":" + promotedPrd]))
        .toEqual(fs.readFileSync(path.join(docs, promotedPrd)));
      expect(gitBuffer(docs, ["show", ":" + promotedPrd]))
        .toEqual(gitBuffer(docs, ["show", docsCommit + ":" + promotedPrd]));
      const metadataPath = ".meta/versions/" + managed.version + ".yaml";
      expect(gitBuffer(docs, ["show", docsCommit + ":" + metadataPath]))
        .toEqual(fs.readFileSync(path.join(docs, metadataPath)));
      expect(loadYaml(path.join(docs, metadataPath))).toMatchObject({
        phase: "merged", docs_commit: null, code_result: codeCommit,
        revert_anchor: { docs_ref: managed.version, code_result: codeCommit },
      });
      checkDocs();
      const refs = data(await readPublicationRefs({ project: fixture.project }), "committed C D and metadata tags");
      expect(refs.docsTags).toEqual([managed.version]);
      expect(refs.bindings.length).toBeGreaterThanOrEqual(2);
      for (const binding of refs.bindings) {
        expect(binding.codeCommit).toBe(codeCommit);
        expect(binding.docsCommit).toBe(docsCommit);
        expect(sha256(gitBuffer(docs, ["show", binding.docsCommit + ":" + binding.metadataPath]))).toBe(binding.metadataSha256);
      }
      const semantic = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "baseline" } }), "merged bound graph").semantic;
      expect(semantic.graphSchema).toBe("ait-specgraph/2");
      expect(semantic.chunks).toHaveLength(10);
      expect(semantic.artifacts).toHaveLength(4);

      const unreachable = publicationHistoryCopy(fixture, "unreachable-code");
      fs.appendFileSync(path.join(unreachable.root, ".git", "info", "exclude"), "\n/project-docs/\n");
      git(unreachable.root, ["checkout", "--orphan", "publication-orphan"]);
      git(unreachable.root, ["rm", "-rf", "--", "."]);
      writeFile(unreachable.root, "orphan.txt", "unrelated host history\n");
      git(unreachable.root, ["add", "--", "orphan.txt"]);
      git(unreachable.root, ["commit", "--quiet", "-m", "unrelated publication branch"]);
      git(unreachable.root, ["branch", "--set-upstream-to=origin/main", "publication-orphan"]);
      const unreachRefs = data(await readPublicationRefs({ project: unreachable.project }), "locally available bound C in unrelated branch");
      const rejected = await planPublication({ project: unreachable.project, refs: unreachRefs });
      expect(rejected).toMatchObject({ ok: false, code: "PUSH_CODE_BINDING_UNAVAILABLE", details: { effect: "none" } });
      expect(git(hostRemote, ["rev-parse", "refs/heads/main"])).not.toBe(codeCommit);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");

      const docsBeforePush = git(fixture.docsRemote, ["rev-parse", "refs/heads/main"]);
      const hostBeforePush = git(hostRemote, ["rev-parse", "refs/heads/main"]);
      git(unreachable.docs, ["tag", "--delete", managed.version]);
      const missingTag = await publicationClient(unreachable.root).publish.push();
      expect(missingTag).toMatchObject({ ok: false, code: "SOURCE_MISSING",
        error: expect.stringContaining("refs/tags/" + managed.version) });
      git(unreachable.docs, ["tag", managed.version, docsCommit]);
      const unavailableGit = path.join(unreachable.root, "unavailable-host-git");
      fs.renameSync(path.join(unreachable.root, ".git"), unavailableGit);
      const missingHost = await publicationClient(unreachable.root).publish.push();
      expect(missingHost).toMatchObject({ ok: false, code: "SOURCE_INVALID", error: expect.stringMatching(/host is unavailable/i) });
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBeforePush);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");

      // This local fixture endpoint produces a real transport failure without a per-ref response.
      const missingPushEndpoint = path.join(fixture.home, "unavailable-push.git");
      git(fixture.root, ["remote", "set-url", "--push", "origin", missingPushEndpoint]);
      const unknown = publicData(await client.publish.push(), "host transport failure without a ref response");
      expect(unknown).toMatchObject({ host: { status: "failed" }, docs: { status: "failed" }, publication: {
        complete: false, codePrerequisite: { state: "failed", observedCommit: null }, repositories: [
          { name: "host", status: "failed", refs: [{ kind: "branch", status: "unknown", expectedCommit: codeCommit,
            observedCommit: null, code: "GIT_FAILED", error: expect.stringMatching(/git repository|could not read|does not exist/i) }] },
          { name: "docs", status: "not-run", refs: [
            { kind: "branch", status: "not-run", expectedCommit: docsCommit, observedCommit: null },
            { kind: "tag", status: "not-run", expectedCommit: docsCommit, observedCommit: null },
          ] },
        ],
      } });
      expect(git(hostRemote, ["rev-parse", "refs/heads/main"])).toBe(hostBeforePush);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBeforePush);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");
      git(fixture.root, ["config", "--unset-all", "remote.origin.pushurl"]);

      const checkHost = preserveUserChanges(fixture.root, "host publication");
      const events = path.join(fixture.home, "published-refs.txt");
      installPublicationHook(hostRemote, events, "host");
      const docsHook = installPublicationHook(fixture.docsRemote, events, "docs", "refs/tags/" + managed.version);
      const partial = publicData(await client.publish.push(), "ordered publication with actual tag rejection");
      if (partial.publication === undefined) throw new Error("Detailed publication result missing");
      expect(partial).toMatchObject({ host: { status: "pushed" }, docs: { status: "failed" } });
      expect(partial.publication).toMatchObject({ complete: false, codePrerequisite: { state: "verified", observedCommit: codeCommit }, repositories: [
        { name: "host", status: "pushed", refs: [{ status: "pushed", expectedCommit: codeCommit, observedCommit: codeCommit }] },
        { name: "docs", status: "partial", refs: [
          { kind: "branch", status: "pushed", expectedCommit: docsCommit, observedCommit: docsCommit },
          { kind: "tag", status: "failed", code: "GIT_FAILED", expectedCommit: docsCommit, observedCommit: null },
        ] },
      ] });
      expect(partial.publication.repositories[1]!.refs[1]!.error).toMatch(/owned-publication-tag-rejected|hook declined|reject/i);
      expect(git(hostRemote, ["rev-parse", "refs/heads/main"])).toBe(codeCommit);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsCommit);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");
      expect(fs.readFileSync(events, "utf8").trim().split(/\r?\n/u)).toEqual([
        "host:refs/heads/main", "docs:refs/heads/main", "docs:refs/tags/" + managed.version,
      ]);
      checkHost();
      checkDocs();
      fs.unlinkSync(docsHook);
      git(fixture.root, ["fetch", "--no-tags", "origin"]);
      git(docs, ["fetch", "--no-tags", "origin"]);
      git(docs, ["tag", "v99.0", docsCommit]);
      const tagRefs = data(await readPublicationRefs({ project: fixture.project }), "registered short tag selection");
      expect(tagRefs.docsTags).toEqual([managed.version]);
      const tagPlan = data(await planPublication({ project: fixture.project, refs: tagRefs }), "tag-only plan");
      expect(tagPlan.repositories.every((repository) => repository.commits.length === 0)).toBe(true);
      const completed = publicData(await client.publish.push(), "publish the missing short tag");
      expect(completed.publication).toMatchObject({ complete: true, codePrerequisite: { state: "verified", observedCommit: codeCommit }, repositories: [
        { name: "host", status: "nothing", refs: [{ status: "nothing" }] },
        { name: "docs", status: "pushed", refs: [{ kind: "branch", status: "nothing" },
          { kind: "tag", status: "pushed", expectedCommit: docsCommit, observedCommit: docsCommit }] },
      ] });
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe(managed.version);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/tags/" + managed.version])).toBe(docsCommit);
      expect(publicData(await client.publish.push(), "repeat completed publication").publication?.repositories.every((repository) => repository.status === "nothing")).toBe(true);
      expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(codeCommit);
      expect(git(docs, ["rev-parse", "HEAD"])).toBe(docsCommit);
      checkHost();
      checkDocs();

      const cloneRoot = temporaryRoot("ait-publication-bound-fresh-clone-");
      const cloneClient = publicationClient(cloneRoot);
      const cloned = publicData(await cloneClient.project.clone({ docsUrl: fixture.docsRemote }), "docs-first clone of published version");
      expect(cloned).toMatchObject({ resumed: false,
        host: { path: cloneRoot, url: hostRemote, branch: "main", commit: codeCommit },
        docs: { path: path.join(cloneRoot, "project-docs"), url: fixture.docsRemote, branch: "main", commit: docsCommit },
      });
      expect(git(path.join(cloneRoot, "project-docs"), ["tag", "--list"])).toBe(managed.version);
      expect(git(cloneRoot, ["rev-parse", "--abbrev-ref", "@{upstream}"])).toBe("origin/main");
      expect(git(path.join(cloneRoot, "project-docs"), ["rev-parse", "--abbrev-ref", "@{upstream}"])).toBe("origin/main");
      for (const [target, bytes] of expectedArtifacts) expect(fs.readFileSync(path.resolve(cloneRoot, target))).toEqual(bytes);
      expect(fs.statSync(cloned.wrapper).isFile()).toBe(true);
      expect(data(await inspectProject({ cwd: cloneRoot }), "cloned project inspection"))
        .toMatchObject({ ready: true, projectModel: "spec-evolution/1", specificationState: "populated" });
      const cloneProject: Protocol.ProjectContext = { cwd: cloneRoot, docsRoot: path.join(cloneRoot, "project-docs", "docs"), metaRoot: path.join(cloneRoot, "project-docs", ".meta") };
      const cloneSemantic = data(await readMutationSnapshot({ project: cloneProject, version: { kind: "baseline" } }), "cloned managed baseline").semantic;
      expect(cloneSemantic.chunks.map((chunk) => [chunk.id, chunk.file, chunk.role, chunk.containingChunk]))
        .toEqual(semantic.chunks.map((chunk) => [chunk.id, chunk.file, chunk.role, chunk.containingChunk]));
      expect(cloneSemantic.graphSchema).toBe("ait-specgraph/2");
      expect(cloneSemantic.edges).toEqual(semantic.edges);
      expect(cloneSemantic.artifacts).toEqual(semantic.artifacts);
      expect(cloneSemantic.testCoverage).toEqual(semantic.testCoverage);
      for (const binding of cloneSemantic.artifacts) {
        const pending = [binding.owner], seen = new Set<string>();
        while (pending.length > 0) {
          const id = pending.pop()!;
          if (seen.has(id)) continue;
          seen.add(id);
          const chunk = cloneSemantic.chunks.find((entry) => entry.id === id);
          expect(chunk).toBeDefined();
          if (chunk?.containingChunk) pending.push(chunk.containingChunk);
          for (const edge of cloneSemantic.edges) if (edge.dst === id && ["derives", "decomposes", "details"].includes(edge.rel)) pending.push(edge.src);
        }
        expect(seen.has(managed.prd)).toBe(true);
        expect(cloneSemantic.artifacts.filter((entry) => entry.target === binding.target)).toHaveLength(1);
      }
      expect(publicData(await cloneClient.project.clone({ docsUrl: fixture.docsRemote }), "repeat completed clone").resumed).toBe(true);
      expect(git(cloneRoot, ["rev-parse", "HEAD"])).toBe(codeCommit);
      expect(git(path.join(cloneRoot, "project-docs"), ["rev-parse", "HEAD"])).toBe(docsCommit);
      for (const [target, bytes] of expectedArtifacts) expect(fs.readFileSync(path.resolve(cloneRoot, target))).toEqual(bytes);

      const historical = publicData(await cloneClient.version.inspect({ version: managed.version }), "cloned historical TEST evidence");
      expect(historical.acceptance?.complete).toBe(true);
      expect(historical.acceptance?.required_runs).toHaveLength(runs.length);
      expect(historical.acceptance?.required_runs).toEqual(expect.arrayContaining(inspection.acceptance.required_runs));
      for (const run of runs) {
        const expected = confirmedEvidence.filter((entry) => entry.run_id === run.id).at(-1);
        expect(expected).toBeDefined();
        expect(historical.acceptance?.evidence.filter((entry) => entry.run_id === run.id).at(-1)).toEqual(expected);
      }
      const cloneDocs = path.dirname(cloneProject.docsRoot);
      configureRepository(cloneRoot);
      configureRepository(cloneDocs);
      const hostExtra = "extra-host.txt", docsExtra = "extra-docs.txt";
      writeFile(cloneRoot, hostExtra, "local code repository work after clone\n");
      const laterHost = commitAll(cloneRoot, "local code change beyond the published binding");
      writeFile(cloneDocs, docsExtra, "local document repository work after clone\n");
      const laterDocs = commitAll(cloneDocs, "local docs change beyond the published binding");
      const preview = publicData(await cloneClient.version.revert({ version: managed.version, preview: true }),
        "preview the committed dual-repository binding from the cloned history");
      expect(preview.binding).toEqual({ docs_commit: docsCommit, code_commit: codeCommit, docs_ref: managed.version });
      expect(preview.repositories).toEqual([
        { name: "docs", directory: cloneDocs, current_commit: laterDocs, target_commit: docsCommit,
          changed_paths: ["project-docs/.meta/versions/" + managed.version + ".yaml", "project-docs/" + docsExtra] },
        { name: "host", directory: cloneRoot, current_commit: laterHost, target_commit: codeCommit, changed_paths: [hostExtra] },
      ]);
      expect(preview.issues).toEqual([]);
      expect(git(cloneRoot, ["rev-parse", "HEAD"])).toBe(laterHost);
      expect(git(cloneDocs, ["rev-parse", "HEAD"])).toBe(laterDocs);
      const restored = publicData(await cloneClient.version.revert({ version: managed.version, confirm: true,
        expectedFingerprint: preview.fingerprint }), "explicitly restore the cloned dual-repository version");
      expect(restored).toMatchObject({ mode: "merged", docs_anchor: docsCommit, host_anchor: codeCommit,
        rollback: { kind: "version", remote_changed: false } });
      expect(git(cloneRoot, ["rev-parse", "HEAD"])).toBe(codeCommit);
      expect(git(cloneDocs, ["rev-parse", "HEAD"])).toBe(docsCommit);
      expect(fs.existsSync(path.join(cloneRoot, hostExtra))).toBe(false);
      expect(fs.existsSync(path.join(cloneDocs, docsExtra))).toBe(false);
      expect(git(hostRemote, ["rev-parse", "refs/heads/main"])).toBe(codeCommit);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsCommit);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe(managed.version);
      for (const [target, bytes] of expectedArtifacts) expect(fs.readFileSync(path.resolve(cloneRoot, target))).toEqual(bytes);
    });
  });
});
});
