// [TDD]-host_gitignore:TEST

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

import { resolveProjectRoot } from "../src/foundation/root.js";
import { initializeProject, initProject } from "../src/init/init-manager.js";
import type * as Protocol from "../src/protocol/types.js";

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

function initData<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}

async function withNativeInit(work: (input: {
  cwd: string;
  project: Protocol.ProjectContext;
  entrypoint: { nodePath: string; binPath: string };
}) => Promise<void>): Promise<void> {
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
  try { return await work({ cwd, project, entrypoint: { nodePath: process.execPath, binPath: expectedBin() } }); }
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
