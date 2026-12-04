// [TDD]-host_gitignore:TEST

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { stringify } from "yaml";

import { initializeProject } from "../src/init/init-manager.js";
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

function seedLegacyBaseline(project: Protocol.ProjectContext): void {
  for (const directory of ["prd", "fsd", "tdd"].map((layer) => path.join(project.docsRoot, layer))) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.mkdirSync(path.join(project.metaRoot, "versions"), { recursive: true });
  const roots = [
    { type: "fsd", id: "[FSD]-demo", title: "demo 功能分解根", body: "（根骨架：功能分解待补。）" },
    { type: "prd", id: "[PRD]-demo", title: "demo 产品 PRD", body: "（根骨架：产品需求待补。）" },
  ];
  const specs = roots.map(({ type, id, title, body }) => {
    const file = `${type}/${id}`;
    fs.writeFileSync(path.join(project.docsRoot, `${file}.md`), `<!-- @id:${id} -->\n## ${title}\n\n${body}\n`);
    return { uri: `spec:${type}:baseline:${id}`, title, type, version: "baseline", chunk_id: id, file, metadata: { source: "baseline" } };
  });
  const chunks = specs.map(({ chunk_id: id, title: heading, file }) => ({ id, heading, file, level: 2, summary: null, metadata: {} }));
  const edges = [{ src: "spec:prd:baseline:[PRD]-demo", dst: "spec:fsd:baseline:[FSD]-demo", rel: "derives",
    weight: 1, metadata: { source: "new-model-cli" } }];
  const updated = "2026-01-01T00:00:00.000Z";
  fs.writeFileSync(path.join(project.metaRoot, "chunks-index.yaml"), stringify({ version: 1, scope: "global", updated, chunks }));
  fs.writeFileSync(path.join(project.metaRoot, "specgraph.yaml"), stringify({ version: 1, updated, specs, edges }));
}

const docsIgnoreRules = [".meta/snapshots/", ".ait/", ".meta/config.local.yaml"];
const docsIgnoredFiles = [".meta/snapshots/example.md", ".ait/example.json", ".meta/config.local.yaml"];

describe("unit_host_gitignore | legacy initialization compatibility", () => {
  it("宿主 .gitignore 含 project-docs/；docs 仓内忽略 snapshots/.ait/机器字段（:TEST 第 3 条）", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      gitAt(cwd, ["init", "--quiet", "--template=", "--initial-branch=main"]);
      const result = initData(await initializeProject({ cwd, name: "demo", entrypoint }), "initialize a new Git host");
      expect(result.context).toEqual(project);
      expect(result.created).toEqual(expect.arrayContaining([".gitignore", "project-docs/.gitignore"]));
      expect(readNorm(path.join(cwd, ".gitignore")).split("\n")).toContain("project-docs/");

      const docs = path.dirname(project.docsRoot);
      expect(readNorm(path.join(docs, ".gitignore")).split("\n")).toEqual(expect.arrayContaining(docsIgnoreRules));
      expect(gitAt(docs, ["check-ignore", "--", ...docsIgnoredFiles]).trim().split(/\r?\n/)).toEqual(docsIgnoredFiles);
    });
  });

  it("preserves the historical documentation repository and appends the host rule without changing tracked packages", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      gitAt(cwd, ["init", "--quiet", "--template=", "--initial-branch=main"]);
      const hostIgnore = path.join(cwd, ".gitignore");
      const hostRules = Buffer.from("/*.tgz\r\nlocal-notes.txt");
      fs.writeFileSync(hostIgnore, hostRules);
      const trackedArchive = "tracked-package.tgz";
      const untrackedArchive = "untracked-package.tgz";
      const archive = Buffer.from([0x1f, 0x8b, 0x00, 0xff]);
      for (const relative of [trackedArchive, untrackedArchive]) fs.writeFileSync(path.join(cwd, relative), archive);
      gitAt(cwd, ["add", "--", ".gitignore"]);
      gitAt(cwd, ["add", "--force", "--", trackedArchive]);
      const trackedBefore = gitAt(cwd, ["ls-files", "-z"]);
      expect(trackedBefore.split("\0").filter(Boolean)).toEqual([".gitignore", trackedArchive]);

      seedLegacyBaseline(project);
      const docs = path.dirname(project.docsRoot);
      const docsIgnore = path.join(docs, ".gitignore");
      const docsRules = Buffer.from([...docsIgnoreRules, "local-docs.txt", ""].join("\r\n"));
      fs.writeFileSync(docsIgnore, docsRules);
      gitAt(docs, ["init", "--quiet", "--template=", "--initial-branch=main"]);
      gitAt(docs, ["add", "--all"]);
      gitAt(docs, ["commit", "--quiet", "-m", "Historical documentation baseline"]);
      const docsBefore = snapshotTree(docs);

      const wrapperName = process.platform === "win32" ? "ait-cli.cmd" : "ait-cli";
      const wrapper = path.join(docs, ".ait", wrapperName);
      const result = initData(await initializeProject({ cwd, name: "demo", entrypoint }), "initialize an existing historical project");
      expect(result).toMatchObject({ context: project, projectModel: "legacy-v019", specificationState: "populated", wrapper });
      expect([...result.created].sort()).toEqual([".gitignore", `project-docs/.ait/${wrapperName}`]);
      expect(result.skipped).toContain("project-docs/.gitignore");
      expect(fs.readFileSync(hostIgnore)).toEqual(Buffer.concat([hostRules, Buffer.from("\nproject-docs/\n")]));
      expect(fs.readFileSync(docsIgnore)).toEqual(docsRules);
      const docsAfter = snapshotTree(docs);
      expect(fs.lstatSync(path.dirname(wrapper)).isDirectory()).toBe(true);
      const wrapperStat = fs.lstatSync(wrapper);
      expect(wrapperStat.isFile()).toBe(true);
      expect(wrapperStat.size).toBeGreaterThan(0);
      docsAfter.delete(".ait");
      docsAfter.delete(path.join(".ait", wrapperName));
      // Creating .ait may change the documentation repository root directory mtime.
      expect(docsAfter.get("")).toEqual({ ...docsBefore.get(""), mtime: expect.any(Number) });
      docsAfter.delete("");
      docsBefore.delete("");
      expect(docsAfter).toEqual(docsBefore);
      expect(gitAt(docs, ["check-ignore", "--", ...docsIgnoredFiles, "local-docs.txt"]).trim().split(/\r?\n/))
        .toEqual([...docsIgnoredFiles, "local-docs.txt"]);
      const hostIgnored = ["project-docs/docs/prd/", untrackedArchive, "local-notes.txt"];
      expect(gitAt(cwd, ["check-ignore", "--", ...hostIgnored, trackedArchive]).trim().split(/\r?\n/)).toEqual(hostIgnored);
      expect(gitAt(cwd, ["ls-files", "-z"])).toBe(trackedBefore);
      for (const relative of [trackedArchive, untrackedArchive]) expect(fs.readFileSync(path.join(cwd, relative))).toEqual(archive);

      const beforeRepeat = snapshotTree(cwd);
      expect(initData(await initializeProject({ cwd, name: "demo", entrypoint }), "repeat the historical initialization").created).toEqual([]);
      expect(snapshotTree(cwd)).toEqual(beforeRepeat);
    });
  });
});

describe("unit_host_gitignore | actual policy and repeated native initialization", () => {
  it("isolates the docs repository and root tarballs while retaining nested files, source ownership and original bytes", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      gitAt(cwd, ["init", "--quiet", "--template=", "--initial-branch=main"]);
      const policyBytes = fs.readFileSync(path.join(REPO_ROOT, ".gitignore"));
      const rules = policyBytes.toString("utf8").split(/\r?\n/);
      expect(rules).toContain("project-docs/");
      expect(rules).toContain("/*.tgz");
      expect(rules).toContain("!/tests/fixtures/ordinary-project/project-docs/");
      const hostIgnore = path.join(cwd, ".gitignore");
      fs.writeFileSync(hostIgnore, policyBytes);
      const archive = Buffer.from([0x1f, 0x8b, 0x00, 0xff, 0x41, 0x49, 0x54]);
      const archivePath = path.join(cwd, "existing-package.tgz");
      fs.writeFileSync(archivePath, archive);
      const ownedFiles = ["src/main.ts", "tests/main.test.ts", "README.md", "docs/reference.md",
        "package.json", "tsconfig.json", "vitest.config.ts", "nested/ordinary.txt", "nested/package.tgz",
        "tests/fixtures/ordinary-project/project-docs/.meta/profile.json",
        "tests/fixtures/ordinary-project/project-docs/docs/prd/[PRD]-greeting.md",
        "tests/fixtures/ordinary-project/project-docs/versions/v0.1/prd/[PRD]-greeting.md"];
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
      const otherNestedDoc = "tests/fixtures/another-project/project-docs/docs/note.md";
      fs.mkdirSync(path.dirname(path.join(cwd, otherNestedDoc)), { recursive: true });
      fs.writeFileSync(path.join(cwd, otherNestedDoc), "Other nested documentation\n");
      const ignoredPaths = ["project-docs/docs/fixture-note.txt", "project-docs/.git/HEAD", "existing-package.tgz", otherNestedDoc];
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
