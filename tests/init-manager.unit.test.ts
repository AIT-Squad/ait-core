// [TDD]-init_manager:TEST — project initialization, inspection and wrapper refresh.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";

import { initializeProject, inspectProject, refreshProjectWrapper, type Entrypoint } from "../src/init/init-manager.js";
import { readRepositories, writeRepositories } from "../src/init/repository-config.js";
import { dumpModel, loadYaml } from "../src/foundation/yaml.js";
import { encodeIndexedGraph } from "../src/doc-model/schemas.js";
import type * as Protocol from "../src/protocol/types.js";
import { readSpecSnapshot } from "../src/specgraph/snapshot.js";
import * as Git from "../src/git/runner.js";
import { isolatedGitEnvironment, writeFile } from "./fixtures/lifecycle.js";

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
async function expectWrapperIssue(
  input: { cwd: string; entrypoint?: Entrypoint },
  field: "wrapper.missing" | "wrapper.not_executable" | "wrapper.mismatch",
): Promise<void> {
  const inspected = initData(await inspectProject(input), "inspect " + field);
  expect(inspected).toMatchObject({ ready: false, initialized: true, specificationState: "empty",
    issues: [expect.objectContaining({ code: "PROJECT_NOT_READY", severity: "block",
      field, file: currentWrapperPath(input.cwd) })] });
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
  entrypoint: Entrypoint }) => Promise<T>): Promise<T> {
  if (initTimedOut || nativeInitInProgress)
    throw new Error("Prior initialization fixture is still active; its original environment cannot be replaced");
  const base = mkTmp(), home = path.join(base, "private-home"), cwd = path.join(base, "项目 空格 initialized");
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  const project = { cwd, docsRoot: path.join(cwd, "project-docs", "docs"), metaRoot: path.join(cwd, "project-docs", ".meta") };
  const env = isolatedGitEnvironment(home, { name: "isolated-init", email: "init@example.invalid" });
  const changes: NodeJS.ProcessEnv = {
    HOME: env.HOME, USERPROFILE: env.USERPROFILE, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
    APPDATA: path.join(home, "appdata"), LOCALAPPDATA: path.join(home, "localappdata"),
    GIT_CONFIG_GLOBAL: env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: env.GIT_CONFIG_NOSYSTEM,
    GIT_CONFIG_COUNT: env.GIT_CONFIG_COUNT, GIT_OPTIONAL_LOCKS: env.GIT_OPTIONAL_LOCKS,
    GIT_TERMINAL_PROMPT: env.GIT_TERMINAL_PROMPT, GIT_ASKPASS: env.GIT_ASKPASS, SSH_ASKPASS: env.SSH_ASKPASS,
    GIT_AUTHOR_NAME: env.GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL: env.GIT_AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: env.GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL: env.GIT_COMMITTER_EMAIL,
  };
  const cleared = Object.keys(process.env).filter((key) => /^GIT_/iu.test(key) && !Object.hasOwn(changes, key));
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

describe("unit_init_manager", () => {
  it("initializes an actual empty profile and repeats without fake PRD/FSD, new commits or byte changes", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      const first = initData(await initializeProject({ cwd, name: "empty_demo", entrypoint }), "new baseline initialization");
      expect(first).toMatchObject({ context: project, projectModel: "spec-evolution/1", specificationState: "empty" });
      const initialMetadata = [
        ".meta/chunks-index.yaml", ".meta/profile.json", ".meta/spec-retiring/baseline.json", ".meta/specgraph.yaml",
      ];
      expect([...first.created].sort()).toEqual([
        ...initialMetadata.map((file) => `project-docs/${file}`),
        "project-docs/.git", "project-docs/.gitattributes", "project-docs/.gitignore", CURRENT_REL,
      ].sort());
      const baseline = initData(await readSpecSnapshot({ project, version: { kind: "baseline" } }), "actual empty baseline");
      expect(loadYaml(path.join(project.metaRoot, "specgraph.yaml"))).toEqual({ schema: "ait-specgraph/2", ...EMPTY_GRAPH_ROWS });
      expect(baseline).toMatchObject({ graphSchema: "ait-specgraph/2", chunks: [], documents: [], edges: [], artifacts: [], testCoverage: [] });
      expect(hashTree(project.docsRoot).size).toBe(0);
      expect(fs.existsSync(path.join(cwd, ".git"))).toBe(false); expect(fs.existsSync(path.join(cwd, ".gitignore"))).toBe(false);
      expect(fs.existsSync(path.join(cwd, ".gitattributes"))).toBe(false);
      const docs = path.dirname(project.docsRoot), head = gitAt(docs, ["rev-parse", "HEAD"]).trim(), before = snapshotTree(cwd);
      const defaultAttributes = "docs/** -text\nversions/** -text\n.meta/** -text\n";
      expect(gitAt(docs, ["cat-file", "blob", `${head}:.gitattributes`])).toBe(defaultAttributes);
      for (const file of initialMetadata) {
        expect(gitAt(docs, ["rev-parse", `${head}:${file}`]).trim())
          .toBe(gitAt(docs, ["hash-object", "--no-filters", file]).trim());
      }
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

      const managedFiles = ["docs/prd/bytes.md", "versions/v0.1/fsd/bytes.md", ".meta/versions/bytes.yaml"];
      const attributes = gitAt(docs, ["check-attr", "--cached", "text", "--", ...managedFiles, "README.md"]);
      expect(attributes.trim().split(/\r?\n/u)).toEqual([
        ...managedFiles.map((file) => `${file}: text: unset`),
        "README.md: text: unspecified",
      ]);
      const bytes = Buffer.from("# 规格原件\r\n第二行\n", "utf8");
      for (const file of managedFiles) writeFile(docs, file, bytes);
      gitAt(docs, ["-c", "core.autocrlf=true", "add", "--", ...managedFiles]);
      for (const file of managedFiles) {
        expect(gitAt(docs, ["rev-parse", `:${file}`]).trim())
          .toBe(gitAt(docs, ["hash-object", "--no-filters", file]).trim());
        expect(fs.readFileSync(path.join(docs, file))).toEqual(bytes);
      }
    });
  });

  it("honors existing document and host attributes when initializing a new document repository", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      const docs = path.dirname(project.docsRoot);
      const hostAttributes = "src/** text eol=lf\n";
      const docsAttributes = "# 项目自定义属性\ndocs/** text eol=lf\n";
      writeFile(cwd, ".gitattributes", hostAttributes);
      writeFile(cwd, ".gitignore", "project-docs/\n");
      gitAt(cwd, ["init", "--template=", "--initial-branch=main", "."]);
      gitAt(cwd, ["add", "--", ".gitattributes", ".gitignore"]);
      gitAt(cwd, ["commit", "--no-gpg-sign", "--no-verify", "-m", "existing host baseline"]);
      const hostHead = gitAt(cwd, ["rev-parse", "HEAD"]).trim();
      writeFile(docs, ".gitattributes", docsAttributes);

      const result = initData(await initializeProject({ cwd, entrypoint }), "initialize with existing attributes");
      expect(result.created).not.toContain("project-docs/.gitattributes");
      expect(result.skipped).toContain("project-docs/.gitattributes");
      expect(fs.readFileSync(path.join(docs, ".gitattributes"))).toEqual(Buffer.from(docsAttributes));
      expect(gitAt(docs, ["cat-file", "blob", "HEAD:.gitattributes"])).toBe(docsAttributes);
      expect(fs.readFileSync(path.join(cwd, ".gitattributes"))).toEqual(Buffer.from(hostAttributes));
      expect(gitAt(cwd, ["rev-parse", "HEAD"]).trim()).toBe(hostHead);
      expect(gitAt(cwd, ["status", "--porcelain"])).toBe("");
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

  it("returns the repository read failure for malformed shared configuration without writing files", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      initData(await initializeProject({ cwd, entrypoint }), "initialize before checking malformed repository configuration");
      const file = path.join(project.metaRoot, "repositories.yaml");
      const malformed = Buffer.from("schema_version: 1\r\nhost: [broken\r\n", "utf8");
      fs.writeFileSync(file, malformed);

      const failure = await readRepositories({ project });
      expect(failure).toMatchObject({ ok: false, code: "REPOSITORIES_INVALID", error: expect.stringContaining(file) });
      const before = snapshotTree(cwd);
      expect(await inspectProject({ cwd, entrypoint })).toStrictEqual(failure);
      expect(fs.readFileSync(file)).toEqual(malformed);
      expect(snapshotTree(cwd)).toEqual(before);
    });
  });

  it("retains an existing populated legacy project and its metadata without rebuilding history", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      const docs = path.dirname(project.docsRoot);
      const prd = "[PRD]-existing_demo", fsd = "[FSD]-existing_demo";
      const prdUri = `spec:prd:baseline:${prd}`, fsdUri = `spec:fsd:baseline:${fsd}`;
      const roots = [
        { id: fsd, uri: fsdUri, layer: "fsd", title: "示例功能设计", body: "从既有配置读取问候语。" },
        { id: prd, uri: prdUri, layer: "prd", title: "示例产品需求", body: "保留用户保存的问候语。" },
      ];
      const specs = roots.map(({ id, uri, layer, title, body }) => {
        const file = `${layer}/${id}`;
        writeFile(docs, `docs/${file}.md`, `<!-- @id:${id} -->\n## ${title}\n\n${body}\n`);
        return { uri, title, type: layer, version: "baseline", chunk_id: id, file, metadata: { source: "baseline" } };
      });
      const updated = "2026-01-01T00:00:00.000Z";
      const chunks = specs.map(({ chunk_id: id, title: heading, file }) => ({
        id, heading, file, level: 2, summary: null, metadata: {},
      }));
      writeFile(docs, ".meta/chunks-index.yaml", dumpModel({ version: 1, scope: "global", updated, chunks }));
      writeFile(docs, ".meta/specgraph.yaml", dumpModel({ version: 1, updated, specs,
        edges: [{ src: prdUri, dst: fsdUri, rel: "derives", weight: 1, metadata: {} }],
      }));
      writeFile(docs, ".gitignore", ".ait/\n");
      fs.mkdirSync(path.join(project.docsRoot, "tdd"));
      fs.mkdirSync(path.join(project.metaRoot, "versions"));

      const branch = "existing-specs";
      gitAt(docs, ["init", "--template=", `--initial-branch=${branch}`, "."]);
      gitAt(docs, ["-c", "core.autocrlf=false", "add", "--all"]);
      gitAt(docs, ["commit", "--no-gpg-sign", "--no-verify", "-m", "existing_demo baseline"]);
      const head = gitAt(docs, ["rev-parse", "HEAD"]).trim();
      const beforeRefresh = hashTree(cwd);
      const wrapper = currentWrapperPath(cwd);
      const refreshed = initData(await refreshProjectWrapper({ cwd, entrypoint }), "install the legacy project's local entrypoint");
      expect(refreshed).toMatchObject({ context: project, created: [CURRENT_REL], wrapper,
        projectModel: "legacy-v019", specificationState: "populated" });
      const afterRefresh = hashTree(cwd);
      afterRefresh.delete(CURRENT_REL);
      expect(afterRefresh).toEqual(beforeRefresh);

      const before = snapshotTree(cwd);
      const result = initData(await initializeProject({ cwd, name: "different_name", entrypoint }), "existing populated initialization");
      expect(result).toMatchObject({ context: project, created: [], wrapper,
        projectModel: "legacy-v019", specificationState: "populated" });
      const inspected = initData(await inspectProject({ cwd, entrypoint }), "existing populated project inspection");
      expect(inspected).toMatchObject({ ready: true, initialized: true, context: project,
        projectModel: "legacy-v019", specificationState: "populated", issues: [] });
      const baseline = initData(await readSpecSnapshot({ project, version: { kind: "baseline" } }), "read the kept legacy documents");
      expect(baseline).toMatchObject({ profile: "legacy-v019", edges: [{ src: prd, dst: fsd, rel: "derives" }] });
      expect(baseline.documents.map(({ file }) => file).sort()).toEqual(roots.map(({ layer, id }) => `${layer}/${id}.md`));
      expect(baseline.chunks).toHaveLength(roots.length);
      for (const { id, title, body } of roots) {
        expect(baseline.chunks.find((chunk) => chunk.id === id)).toMatchObject({ title, content: expect.stringContaining(body) });
      }
      expect(snapshotTree(cwd)).toEqual(before);
      expect(gitAt(docs, ["rev-parse", "HEAD"]).trim()).toBe(head);
      expect(fs.readFileSync(path.join(docs, ".git", "HEAD"), "utf8").trim()).toBe(`ref: refs/heads/${branch}`);
      expect(fs.existsSync(path.join(docs, ".gitattributes"))).toBe(false);
      expect(fs.existsSync(path.join(project.docsRoot, "prd", "[PRD]-different_name.md"))).toBe(false);
    });
  });

  it("fills a missing local wrapper during ordinary init while preserving all specifications and metadata", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      initData(await initializeProject({ cwd, entrypoint }), "initialize before missing wrapper");
      const wrapper = currentWrapperPath(cwd), original = fs.readFileSync(wrapper);
      fs.rmSync(wrapper);
      const before = hashTree(cwd), beforeInspection = snapshotTree(cwd);
      await expectWrapperIssue({ cwd }, "wrapper.missing");
      await expectWrapperIssue({ cwd, entrypoint }, "wrapper.missing");
      const missingBin = path.join(cwd, "missing expected bin.js");
      expect(await inspectProject({ cwd, entrypoint: { ...entrypoint, binPath: missingBin } })).toMatchObject({
        ok: false, code: "SOURCE_MISSING", details: { effect: "none", retryable: false,
          issues: [expect.objectContaining({ code: "SOURCE_MISSING", severity: "block", file: missingBin })] },
      });
      expect(snapshotTree(cwd)).toEqual(beforeInspection);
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
      const alternateBin = path.join(cwd, "另一个 包入口.cjs");
      const executionMarker = path.join(cwd, "alternate-bin-executed.txt");
      const alternateSource =
        'require("node:fs").writeFileSync(' + JSON.stringify(executionMarker) + ', "ran");\n';
      fs.writeFileSync(alternateBin, alternateSource);
      const alternateEntrypoint = { nodePath: entrypoint.nodePath, binPath: alternateBin };
      initData(await refreshProjectWrapper({ cwd, entrypoint: alternateEntrypoint }), "explicit alternate Node wrapper");
      const wrapper = currentWrapperPath(cwd), alternateBytes = fs.readFileSync(wrapper), before = snapshotTree(cwd);

      const repeated = initData(await initializeProject({ cwd, entrypoint }), "ordinary init preserves valid local entrypoint");
      expect(repeated.created).toEqual([]);
      expect(repeated.skipped).toContain(CURRENT_REL);
      expect(fs.readFileSync(wrapper)).toEqual(alternateBytes);
      expect(snapshotTree(cwd)).toEqual(before);
      for (const input of [{ cwd }, { cwd, entrypoint: alternateEntrypoint }]) {
        expect(initData(await inspectProject(input), "inspect usable stored Node target")).toMatchObject({
          ready: true, initialized: true, issues: [], projectModel: "spec-evolution/1", specificationState: "empty",
        });
      }
      await expectWrapperIssue({ cwd, entrypoint }, "wrapper.mismatch");
      expect(fs.existsSync(executionMarker)).toBe(false);
      expect(snapshotTree(cwd)).toEqual(before);

      fs.rmSync(alternateBin);
      const unavailableBefore = snapshotTree(cwd);
      await expectWrapperIssue({ cwd }, "wrapper.not_executable");
      await expectWrapperIssue({ cwd, entrypoint }, "wrapper.not_executable");
      expect(snapshotTree(cwd)).toEqual(unavailableBefore);
      fs.writeFileSync(alternateBin, alternateSource);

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
      const marker = path.join(path.dirname(wrapper), "wrapper-executed.txt");
      const markExecution = IS_WINDOWS
        ? 'type nul > "%~dp0wrapper-executed.txt"'
        : ': > "${0%/*}/wrapper-executed.txt"';
      fs.writeFileSync(wrapper, original.toString("utf8").replace(/^(?:#|rem) ait-core[^\r\n]*/mu, markExecution));
      const damagedBefore = snapshotTree(cwd);
      await expectWrapperIssue({ cwd }, "wrapper.not_executable");
      await expectWrapperIssue({ cwd, entrypoint }, "wrapper.not_executable");
      expect(fs.existsSync(marker)).toBe(false);
      expect(snapshotTree(cwd)).toEqual(damagedBefore);

      const python = IS_WINDOWS ? '@echo off\r\npython "old-ait.py" %*\r\n' : '#!/bin/sh\nexec python "old-ait.py" "$@"\n';
      fs.writeFileSync(wrapper, python, "utf8");
      const before = snapshotTree(cwd);
      await expectWrapperIssue({ cwd }, "wrapper.not_executable");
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
