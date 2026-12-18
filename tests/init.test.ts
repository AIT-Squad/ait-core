// [FSD]-ait_core-project:TEST — initialization, documentation-first acquisition and ordered publication.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as fs from "node:fs";

import * as os from "node:os";

import * as path from "node:path";

import { spawnSync, spawn } from "node:child_process";

import { createHash } from "node:crypto";

import { createRequire, syncBuiltinESMExports } from "node:module";

import type { CoreProgressEvent } from "../src/api/types.js";

import { initializeProject, inspectProject, refreshProjectWrapper, type Entrypoint } from "../src/init/init-manager.js";

import { loadYaml } from "../src/foundation/yaml.js";

import { encodeIndexedGraph, type Specs } from "../src/doc-model/schemas.js";

import { readMigrationPreflight, readPublicationRefs, openVersion } from "../src/versioning/version-manager.js";

import type * as Protocol from "../src/protocol/types.js";

import { readSpecSnapshot, readMutationSnapshot } from "../src/specgraph/snapshot.js";

import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";

import { createCoreApi, type ApiResult, type CoreApi, type CoreApiOptions, type Decision, type DecomposeResult, type DocumentResult, type GraphChanges, type InterfaceReviewContext, type NodeInput, type TestBinding } from "../src/index.js";

import { cloneProject } from "../src/init/clone-manager.js";

import { validateRepositoryUrl } from "../src/init/repository-config.js";

import { withGitAuthentication } from "../src/git/credentials.js";

import type { GitCredentialRequest } from "../src/git/types.js";

import { planPublication, publishProject } from "../src/versioning/publish.js";

import { applyLayerDecision, confirmLayer, readPendingLayerImpacts, reviewLayer } from "../src/new-model/model-manager.js";

import {
  commitAll, configureRepository, emptyGraph, git as fixtureGit, gitBuffer, initializeRepository,
  copyOrdinaryProjectFiles, isolatedGitEnvironment, ordinaryProjectRoot, publicationGit, writeFile,
} from "./fixtures/lifecycle.js";

const POPULATED_INIT_MEMBERS = [
  "project-docs/.meta/chunks-index.yaml",
  "project-docs/.meta/config.yaml",
  "project-docs/.meta/profile.json",
  "project-docs/.meta/spec-retiring/baseline.json",
  "project-docs/.meta/specgraph.yaml",
  "project-docs/.meta/versions/v0.1.yaml",
  "project-docs/docs/fsd/[FSD]-greeting.md",
  "project-docs/docs/prd/[PRD]-greeting.md",
  "project-docs/docs/tdd/[TDD]-greeting.md",
] as const;

const POPULATED_CONTINUATION_MEMBERS = [
  ...POPULATED_INIT_MEMBERS,
  "project-docs/.meta/chunks-index-v0.1.yaml",
  "project-docs/.meta/spec-retiring/v0.1.json",
  "project-docs/.meta/specgraph-v0.1.yaml",
  "project-docs/versions/v0.1/fsd/[FSD]-greeting.md",
  "project-docs/versions/v0.1/prd/[PRD]-greeting.md",
  "project-docs/versions/v0.1/tdd/[TDD]-greeting.md",
] as const;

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

describe("module_init_init_tests | 从已合入版本继续开发", () => {
  it("接手固定小项目后沿已合入版本开版并撤销", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      copyOrdinaryProjectFiles(cwd, POPULATED_CONTINUATION_MEMBERS);
      const docs = path.dirname(project.docsRoot);
      const initialized = initData(await initializeProject({ cwd, entrypoint }), "take over the ordinary fixture");
      expect(initialized.specificationState).toBe("populated");
      fixtureGit(docs, ["tag", "v0.1"]);
      const baseline = initData(await readSpecSnapshot({ project, version: { kind: "baseline" } }), "read the ordinary fixture baseline");
      const client = projectClient(cwd);
      const opened = publicData(await client.version.create({ version: "v0.2" }), "open a continuation");
      expect(opened).toMatchObject({ version: "v0.2", based_on: "v0.1" });
      const working = initData(await readSpecSnapshot({ project, version: { kind: "version", id: "v0.2" } }), "read the continuation");
      expect(working.edges).toEqual(baseline.edges);
      expect(working.artifacts).toEqual(baseline.artifacts);
      publicData(await client.version.revert({ version: "v0.2", confirm: true }), "discard the continuation");
      expect(initData(await readSpecSnapshot({ project, version: { kind: "baseline" } }), "read the retained baseline"))
        .toEqual(baseline);
    });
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

function runProjectCli(base: string, args: string[], operation: string | null, entrypoint?: Entrypoint) {
  const options = {
    cwd: base,
    encoding: "utf-8" as const,
    stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
    windowsHide: true,
  };
  let result;
  if (entrypoint !== undefined) {
    result = spawnSync(entrypoint.nodePath, [entrypoint.binPath, ...args], options);
  } else if (IS_WINDOWS) {
    const command = [currentWrapperPath(base), ...args].map((arg) => '"' + arg + '"').join(" ");
    result = spawnSync(process.env["ComSpec"] ?? "cmd.exe", ["/d", "/s", "/c", '"' + command + '"'], {
      ...options, windowsVerbatimArguments: true,
    });
  } else {
    result = spawnSync(currentWrapperPath(base), args, options);
  }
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

describe("module_init_init_tests | wrapper", () => {
  it("通过公开 CLI 检查并显式刷新缺失和损坏的入口，保留其余文件字节", { timeout: 120_000 }, async () => {
    await withNativeInit(async ({ cwd, entrypoint }) => {
      initData(await initializeProject({ cwd, entrypoint }), "install the wrapper before testing the public refresh");
      const wrapper = currentWrapperPath(cwd);
      const original = fs.readFileSync(wrapper);
      const damaged = IS_WINDOWS ? "@echo off\r\nexit /b 0\r\n" : "#!/bin/sh\nexit 0\n";
      writeFile(cwd, "unrelated.bin", Buffer.from([0x00, 0x61, 0xff]));
      const otherFiles = (tree: ReturnType<typeof snapshotTree>) => new Map([...tree]
        .filter(([relative, entry]) => relative !== path.relative(cwd, wrapper) && entry.hash !== null)
        .map(([relative, entry]) => [relative, entry.hash]));
      const originalOtherFiles = otherFiles(snapshotTree(cwd));

      for (const invalidWrapper of [null, damaged]) {
        const wrapperMissing = invalidWrapper === null;
        if (wrapperMissing) fs.unlinkSync(wrapper);
        else fs.writeFileSync(wrapper, invalidWrapper);
        const beforeCheck = snapshotTree(cwd);
        expect(runProjectCli(cwd, ["init", "--check"], "project.init", entrypoint)).toMatchObject({
          status: 0, payload: { ok: true, data: { ok: false, missing: wrapperMissing ? [CURRENT_REL] : [],
            wrapper_issue: wrapperMissing ? "missing" : "not_executable",
            project_model: "spec-evolution/1", specification_state: "empty" } },
        });
        expect(runProjectCli(cwd, ["init", "--check", "--refresh-wrapper"], null, entrypoint)).toMatchObject({
          status: 1, payload: { ok: false, code: "USAGE_ERROR", error: expect.stringContaining("互斥") },
        });
        expect(snapshotTree(cwd)).toEqual(beforeCheck);

        expect(runProjectCli(cwd, ["init", "--refresh-wrapper"], "project.init", entrypoint)).toMatchObject({
          status: 0, payload: { ok: true, data: { status: "existing", createdFiles: [CURRENT_REL] } },
        });
        expect(fs.readFileSync(wrapper)).toEqual(original);
        expect(runProjectCli(cwd, ["init", "--check"], "project.init")).toMatchObject({
          status: 0, payload: { ok: true, data: { ok: true, missing: [] } },
        });
        expect(otherFiles(snapshotTree(cwd))).toEqual(originalOtherFiles);
      }
    });
  });

  it("实际 wrapper 在空格和 Unicode 目录保留 cwd、参数、单 JSON 与退出码", async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      initData(await initializeProject({ cwd, name: "demo", entrypoint }), "initialize the project for the real CLI");
      initData(await openVersion({ project, version: "v0.17" }), "open the version reported by the wrapper");
      const before = snapshotTree(cwd);
      expect(runProjectCli(cwd, ["--version"], "project.documentVersion")).toMatchObject({
        status: 0, payload: { ok: true, data: { version: "v0.17" } },
      });
      expect(runProjectCli(cwd, ["init", "--check"], "project.init")).toMatchObject({
        status: 0, payload: { ok: true, data: { ok: true, missing: [] } },
      });
      expect(runProjectCli(cwd, ["init", "--未知 参数"], null)).toMatchObject({
        status: 1, payload: { ok: false, code: "USAGE_ERROR", error: "未知 flag：--未知 参数" }, progress: [],
      });
      expect(snapshotTree(cwd)).toEqual(before);
    });
  });


  it("只读检查接受模板的 LF 和 CRLF 换行", async () => {
    await withNativeInit(async ({ cwd, entrypoint }) => {
      initData(await initializeProject({ cwd, entrypoint }), "initialize before changing wrapper line endings");
      const wrapper = currentWrapperPath(cwd);
      const normalized = readNorm(wrapper);
      fs.writeFileSync(wrapper, IS_WINDOWS ? normalized : normalized.replace(/\n/g, "\r\n"));
      const before = snapshotTree(cwd);
      expect(initData(await inspectProject({ cwd, entrypoint }), "inspect alternate wrapper line endings").ready).toBe(true);
      expect(snapshotTree(cwd)).toEqual(before);
    });
  });

  it("报告 fixture 中失效的 Node 和 bin 目标", async () => {
    await withNativeInit(async ({ base, cwd, entrypoint }) => {
      const installation = path.join(base, "安装 包副本");
      fs.mkdirSync(installation);
      const nodePath = path.join(installation, path.basename(entrypoint.nodePath));
      const binPath = path.join(installation, path.basename(entrypoint.binPath));
      fs.copyFileSync(entrypoint.nodePath, nodePath);
      fs.copyFileSync(entrypoint.binPath, binPath);
      if (!IS_WINDOWS) fs.chmodSync(nodePath, 0o755);
      const copiedEntrypoint = { nodePath, binPath };
      initData(await initializeProject({ cwd, entrypoint: copiedEntrypoint }), "install the wrapper using fixture entrypoint files");
      expect(initData(await inspectProject({ cwd }), "inspect the stored fixture entrypoint").ready).toBe(true);
      for (const [part, file] of Object.entries(copiedEntrypoint)) {
        fs.renameSync(file, file + ".unavailable");
        try {
          const before = snapshotTree(cwd);
          expect(initData(await inspectProject({ cwd }), "inspect the unavailable stored entrypoint"))
            .toMatchObject({ ready: false, issues: [{ code: "PROJECT_NOT_READY", file: currentWrapperPath(cwd),
              message: expect.stringContaining(part) }] });
          expect(await inspectProject({ cwd, entrypoint: copiedEntrypoint })).toMatchObject({
            ok: false, code: "SOURCE_MISSING", details: { effect: "none", issues: [{ file }] },
          });
          expect(snapshotTree(cwd)).toEqual(before);
        } finally {
          fs.renameSync(file + ".unavailable", file);
        }
        expect(initData(await inspectProject({ cwd }), "inspect the restored entrypoint target").ready).toBe(true);
      }
    });
  });

  it.skipIf(IS_WINDOWS)("POSIX 执行位缺失时检查拒绝通过且显式刷新恢复执行", async () => {
    await withNativeInit(async ({ cwd, entrypoint }) => {
      initData(await initializeProject({ cwd, entrypoint }), "install a POSIX wrapper");
      const wrapper = currentWrapperPath(cwd);
      fs.chmodSync(wrapper, 0o644);
      const before = snapshotTree(cwd);
      expect(initData(await inspectProject({ cwd, entrypoint }), "inspect the wrapper without execute permission"))
        .toMatchObject({ ready: false, issues: [{ code: "PROJECT_NOT_READY", file: wrapper }] });
      expect(snapshotTree(cwd)).toEqual(before);
      initData(await refreshProjectWrapper({ cwd, entrypoint }), "refresh the wrapper mode");
      expect(fs.statSync(wrapper).mode & 0o111).not.toBe(0);
      expect(initData(await inspectProject({ cwd, entrypoint }), "inspect the refreshed wrapper mode").ready).toBe(true);
      expect(runProjectCli(cwd, ["--version"], "project.documentVersion")).toMatchObject({ status: 0, payload: { ok: true } });
    });
  });
});

function initData<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}

function publicData<T extends object>(result: ApiResult<T>, label: string): T {
  expect(result.ok, label + ": " + JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}

function projectClient(cwd: string, options?: CoreApiOptions): CoreApi {
  const previous = process.cwd(); process.chdir(cwd);
  try { return createCoreApi(options); } finally { process.chdir(previous); }
}

function relativeRepositoryAddress(cwd: string, repository: string): string {
  return path.relative(cwd, repository).split(path.sep).join("/");
}

function expectLocalOrigin(cwd: string, actualUrl: string, repository: string): void {
  expect(fixtureGit(cwd, ["config", "--local", "--get", "remote.origin.url"])).toBe(actualUrl);
  expect(path.resolve(cwd, actualUrl)).toBe(repository);
}

function restoreEnvironment(previous: Map<string, string | undefined>): void {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function useGitHome(home: string, identity: { name: string; email: string }): Map<string, string | undefined> {
  const inheritedGitKeys = Object.keys(process.env).filter((key) => /^GIT_/iu.test(key));
  const env = isolatedGitEnvironment(home, identity);
  const overrides: NodeJS.ProcessEnv = {
    HOME: env.HOME, USERPROFILE: env.USERPROFILE, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
    APPDATA: path.join(home, "appdata"), LOCALAPPDATA: path.join(home, "localappdata"),
    GIT_CONFIG_GLOBAL: env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: env.GIT_CONFIG_NOSYSTEM,
    GIT_CONFIG_COUNT: env.GIT_CONFIG_COUNT, GIT_OPTIONAL_LOCKS: env.GIT_OPTIONAL_LOCKS,
    GIT_TERMINAL_PROMPT: env.GIT_TERMINAL_PROMPT, GIT_ASKPASS: env.GIT_ASKPASS, SSH_ASKPASS: env.SSH_ASKPASS,
    GIT_AUTHOR_NAME: env.GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL: env.GIT_AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: env.GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL: env.GIT_COMMITTER_EMAIL,
  };
  const previous = new Map([...inheritedGitKeys, ...Object.keys(overrides)].map((key) => [key, process.env[key]]));
  for (const key of inheritedGitKeys) if (!Object.hasOwn(overrides, key)) delete process.env[key];
  Object.assign(process.env, overrides);
  return previous;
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
  entrypoint: Entrypoint }) => Promise<T>): Promise<T> {
  if (initTimedOut || nativeInitInProgress)
    throw new Error("Prior initialization fixture is still active; its original environment cannot be replaced");
  const base = mkTmp(), home = path.join(base, "private-home"), cwd = path.join(base, "项目 空格 initialized");
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  const project = { cwd, docsRoot: path.join(cwd, "project-docs", "docs"), metaRoot: path.join(cwd, "project-docs", ".meta") };
  const previous = useGitHome(home, { name: "isolated-init", email: "init@example.invalid" });
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof os;
  const homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home); syncBuiltinESMExports();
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
      restoreEnvironment(previous);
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
      const initialized = initData(await initializeProject({ cwd, name: "workflow_demo", entrypoint }), "actual init for independent module scenario");
      expect(initialized.wrapper).toBe(currentWrapperPath(cwd));
      expect(fs.existsSync(otherWrapperPath(cwd))).toBe(false);
      const checked = runProjectCli(cwd, ["init", "--check"], "project.init");
      expect(checked).toMatchObject({ status: 0, payload: { ok: true, data: { ok: true, missing: [] } } });
      const graphPath = path.join(project.metaRoot, "specgraph.yaml");
      const baselineGraph = fs.readFileSync(graphPath);
      const docs = path.dirname(project.docsRoot);
      const head = fixtureGit(docs, ["rev-parse", "HEAD"]);
      expect(fixtureGit(docs, ["log", "-1", "--format=%s"])).toBe("initial baseline");
      expect(gitBuffer(docs, ["show", "HEAD:.meta/specgraph.yaml"])).toEqual(baselineGraph);
      expect(gitBuffer(docs, ["show", "HEAD:.meta/chunks-index.yaml"]))
        .toEqual(fs.readFileSync(path.join(project.metaRoot, "chunks-index.yaml")));
      const baseline = initData(await readSpecSnapshot({ project, version: { kind: "baseline" } }), "read actual /2 baseline before opening");
      expect(baseline).toMatchObject({ graphSchema: "ait-specgraph/2", chunks: [], edges: [], documents: [] });
      const version = "v1.0";
      expect(runProjectCli(cwd, ["version", "create", version], "version.create")).toMatchObject({
        status: 0, payload: { ok: true, data: { version, based_on: null, graph_schema: "ait-specgraph/2" } },
      });
      const working = initData(await readSpecSnapshot({ project, version: { kind: "version", id: version } }), "read actual /2 working graph");
      expect(working).toMatchObject({
        version: { kind: "version", id: version }, graphSchema: "ait-specgraph/2",
        chunks: [], edges: [], documents: [], artifacts: [], testCoverage: [],
      });
      expect(fs.readFileSync(graphPath)).toEqual(baselineGraph);
      const before = hashTree(cwd);
      const request = "完整讨论新产品需求，不能用初始化样板替代规格。";
      const context = initData(await reviewLayer({ project, layer: "prd", request,
        scope: { kind: "prd", file: "prd/[PRD]-workflow_demo.md" } }), "real full PRD discussion");
      expect(typeof context.contextToken).toBe("string"); expect(context.contextToken.length).toBeGreaterThan(0); expect(hashTree(cwd)).toEqual(before);
      expect(fixtureGit(docs, ["rev-parse", "HEAD"])).toBe(head);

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

function corpusProjectDocs(): { configured: string[]; explicit: boolean } {
  const configured = (process.env.AIT_CORPUS_DIRS ?? "").split(";").map((item) => item.trim()).filter(Boolean);
  return { configured, explicit: configured.length !== 0 };
}

function requireCorpusProjectDocs(configured: string): string {
  const input = path.resolve(configured);
  const root = path.basename(input) === ".meta" ? path.dirname(input)
    : fs.existsSync(path.join(input, "project-docs", ".meta")) ? path.join(input, "project-docs") : input;
  if (!fs.existsSync(path.join(root, "docs")) || !fs.existsSync(path.join(root, ".meta"))) {
    throw new Error("AIT_CORPUS_DIRS did not provide project-docs with docs/ and .meta/: " + root);
  }
  return root;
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
  it("installs an entrypoint in a small populated project and keeps the populated input unchanged", async () => {
    await withNativeInit(async ({ cwd, project, entrypoint }) => {
      copyOrdinaryProjectFiles(cwd, POPULATED_INIT_MEMBERS);
      const docs = path.dirname(project.docsRoot);
      initializeRepository(docs);
      commitAll(docs, "ordinary populated baseline");
      const wrapper = currentWrapperPath(cwd);
      const head = fixtureGit(docs, ["rev-parse", "HEAD"]);
      const before = hashTree(cwd);
      const installed = initData(await initializeProject({ cwd, entrypoint }), "initialize the existing populated fixture");
      expect(installed).toMatchObject({ specificationState: "populated", created: expect.arrayContaining([CURRENT_REL]) });
      expect(installed.created.filter((file) => file !== CURRENT_REL)).toEqual(["project-docs/.gitignore"]);
      const invocation = quoteWrapperTarget(process.execPath) + " " + quoteWrapperTarget(expectedBin());
      expect(readNorm(wrapper)).toContain(invocation);
      expect(fs.existsSync(otherWrapperPath(cwd))).toBe(false);
      const after = hashTree(cwd);
      after.delete(CURRENT_REL);
      after.delete("project-docs/.gitignore");
      expect(after).toEqual(before);
      expect(fixtureGit(docs, ["rev-parse", "HEAD"])).toBe(head);
      const ready = initData(await inspectProject({ cwd, entrypoint }), "inspect the populated fixture");
      expect(ready).toMatchObject({ ready: true, specificationState: "populated", context: project });
    });
  });
});

describe("module_init_init_tests | 固定项目只读结构", () => {
  it("只读检查固定项目的基线与未就绪入口", { timeout: 120_000 }, async () => {
    const cwd = ordinaryProjectRoot();
    const project = { cwd, docsRoot: path.join(cwd, "project-docs", "docs"), metaRoot: path.join(cwd, "project-docs", ".meta") };
    const before = snapshotTree(cwd);
    const snapshot = initData(await readSpecSnapshot({ project, version: { kind: "baseline" } }), "read the fixed ordinary project baseline");
    expect(snapshot.chunks.length).toBeGreaterThan(0);
    expect(snapshot.documents.length).toBeGreaterThan(0);
    expect(snapshot.edges.length).toBeGreaterThan(0);
    const inspection = initData(await inspectProject({ cwd }), "inspect the fixed ordinary project without initialization");
    expect(inspection).toMatchObject({ ready: false, initialized: false, context: project,
      projectModel: "spec-evolution/1", specificationState: "populated" });
    expect(inspection.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "PROJECT_NOT_READY", file: path.join(cwd, "project-docs", ".git") }),
      expect.objectContaining({ code: "PROJECT_NOT_READY", file: currentWrapperPath(cwd) }),
    ]));
    expect(snapshotTree(cwd)).toEqual(before);
  });
});

const corpus = corpusProjectDocs();

if (corpus.explicit) {
  describe("module_init_init_tests | 真实语料的只读结构", () => {
    for (const configured of corpus.configured) {
      it(`直接读取基线正文、索引和图（${configured}）`, { timeout: 120_000 }, async () => {
        const root = requireCorpusProjectDocs(configured);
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
}

// Select this separate history scenario with AIT_CORPUS_DIRS pointing to the required corpus.
describe("真实语料的只读结构与历史接手", () => {
  if (!corpus.explicit) {
    it.skip("需要通过 AIT_CORPUS_DIRS 显式提供完整历史接手语料", () => {});
    return;
  }
  for (const configured of corpus.configured) {
    it(`接手完整的真实正文、元数据和历史文件并逐项保留原字节（${configured}）`, { timeout: 120_000 }, async () => {
      const src = requireCorpusProjectDocs(configured);
      await withNativeInit(async ({ cwd, entrypoint }) => {
        const retained = retainedCorpusTrees(src);
        const before = new Map(retained.map((relative) => [relative, hashTree(path.join(src, relative))]));
        expect(before.get("docs")?.size).toBeGreaterThan(0);
        expect(before.get(".meta")?.size).toBeGreaterThan(0);
        expect(before.get("versions")?.size).toBeGreaterThan(0);
        const copy = copyProjectDocs(src, cwd, retained);
        const initialized = initData(await initializeProject({ cwd, entrypoint }), "initialize the real history copy");
        expect(initialized.specificationState).toBe("populated");
        expect(initialized.created).toContain(CURRENT_REL);

        const current = currentWrapperPath(cwd);
        const currentBytes = fs.readFileSync(current);
        const client = projectClient(cwd);
        const sourceWrapper = path.join(src, ".ait", path.basename(current));
        if (fs.existsSync(sourceWrapper)) {
          const legacyBytes = fs.readFileSync(sourceWrapper);
          fs.writeFileSync(current, legacyBytes);
          const beforeCheck = snapshotTree(cwd);
          const inspection = initData(await inspectProject({ cwd, entrypoint }), "inspect the retained source wrapper");
          const checked = publicData(await client.project.init({ check: true }), "check the retained source wrapper");
          expect(checked).toMatchObject({ ok: inspection.ready, missing: [] });
          if (inspection.ready) {
            expect(checked).not.toHaveProperty("wrapper_issue");
          } else {
            expect(inspection.issues).toMatchObject([{ code: "PROJECT_NOT_READY", file: current,
              field: expect.stringMatching(/^wrapper\.(not_executable|mismatch)$/u) }]);
            expect(checked).toMatchObject({ wrapper_issue: inspection.issues[0]!.field!.slice("wrapper.".length) });
          }
          expect(snapshotTree(cwd)).toEqual(beforeCheck);
          const refreshed = publicData(await client.project.init({ refreshWrapper: true }), "refresh the source wrapper explicitly");
          expect(refreshed).toMatchObject({ status: "existing",
            createdFiles: legacyBytes.equals(currentBytes) ? [] : [CURRENT_REL] });
          expect(fs.readFileSync(current)).toEqual(currentBytes);
          expect(fs.readFileSync(sourceWrapper)).toEqual(legacyBytes);
        }
        expect(initData(await inspectProject({ cwd, entrypoint }), "inspect the taken-over corpus"))
          .toMatchObject({ ready: true, specificationState: "populated" });
        expect(fs.existsSync(otherWrapperPath(cwd))).toBe(false);
        for (const [relative, expected] of before) {
          expect(hashTree(path.join(copy, relative)), relative).toEqual(expected);
          expect(hashTree(path.join(src, relative)), relative).toEqual(expected);
        }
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
      const graph = emptyGraph;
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
      expect(runProjectCli(cwd, ["init", "--check"], "project.init")).toMatchObject({ status: 0, payload: { ok: true, data: { ok: true, missing: [] } } });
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
      const head = fixtureGit(path.dirname(project.docsRoot), ["rev-parse", "HEAD"]).trim(), beforeRepeat = hashTree(cwd);
      expect(initData(await initializeProject({ cwd, name: "native_init", entrypoint }), "idempotent init after actual complete layer development").created).toEqual([]);
      expect(runProjectCli(cwd, ["init", "--check"], "project.init")).toMatchObject({ status: 0, payload: { ok: true, data: { ok: true, missing: [] } } });
      expect(hashTree(cwd)).toEqual(beforeRepeat); expect(fixtureGit(path.dirname(project.docsRoot), ["rev-parse", "HEAD"]).trim()).toBe(head);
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
  const home = directory("home");
  caseEnvironment = useGitHome(home, { name: "AIT Clone Test", email: "clone@example.invalid" });
  fs.writeFileSync(path.join(home, "gitconfig"),
    "[user]\n\tname = AIT Clone Test\n\temail = clone@example.invalid\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n");
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof os;
  homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home); syncBuiltinESMExports();
});

afterEach((context) => {
  timedOut = context.task.result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (timedOut) {
    console.error(JSON.stringify({ cloneFixtureRetained: [...owned], reason: "in-flight timeout" }));
    return;
  }
  process.chdir(originalCwd);
  homeSpy?.mockRestore(); homeSpy = null; syncBuiltinESMExports();
  if (caseEnvironment !== null) restoreEnvironment(caseEnvironment);
  caseEnvironment = null;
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
  return fixtureGit(cwd, args);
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
  omitBranches?: boolean; historicalGraph?: boolean; sharedHostBranch?: string; sharedDocsBranch?: string;
} = {}): Promise<Fixture> {
  const root = directory(options.rootLabel ?? "remotes"), hostBranch = options.hostBranch ?? "trunk-host", docsBranch = options.docsBranch ?? "specs-live";
  const hostWork = path.join(root, "host work"), docsWork = path.join(root, "docs work");
  const hostRemote = path.join(root, "host remote.git"), docsRemote = path.join(root, "docs 文档 remote.git");
  fs.mkdirSync(hostWork); git(hostWork, "init", "-b", hostBranch);
  for (const [relative, content] of Object.entries(options.hostTree ?? { "README.md": "host repository\n", "src/value.txt": "value\n" })) {
    writeFile(hostWork, relative, content);
  }
  git(hostWork, "add", "."); git(hostWork, "commit", "-m", "host baseline");
  git(root, "clone", "--bare", hostWork, hostRemote); git(hostRemote, "symbolic-ref", "HEAD", "refs/heads/" + hostBranch);
  if (options.sharedHostBranch !== undefined) git(hostRemote, "branch", options.sharedHostBranch, "HEAD");
  fs.mkdirSync(docsWork);
  unwrap(await projectClient(docsWork).project.init({ name: "clone_fixture" }));
  if (options.historicalGraph) installHistoricalGraph(cloneContext(docsWork));
  const repositories = path.join(docsWork, "project-docs", ".meta", "repositories.yaml");
  const repositoryInput = {
    hostUrl: relativeRepositoryAddress(docsWork, hostRemote), docsUrl: relativeRepositoryAddress(docsWork, docsRemote),
    ...(options.omitBranches ? {} : { hostBranch: options.sharedHostBranch ?? hostBranch, docsBranch: options.sharedDocsBranch ?? docsBranch }),
  };
  unwrap(await projectClient(docsWork).project.setRepositories(repositoryInput));
  fs.writeFileSync(path.join(docsWork, "project-docs", ".gitattributes"), ".meta/repositories.yaml -text\n");
  const docs = path.join(docsWork, "project-docs");
  git(docs, "checkout", "-B", docsBranch); git(docs, "add", "."); git(docs, "commit", "-m", "associate repositories");
  git(docs, "tag", "docs-v1"); git(root, "clone", "--bare", docs, docsRemote);
  git(docsRemote, "symbolic-ref", "HEAD", "refs/heads/" + docsBranch);
  if (options.sharedDocsBranch !== undefined) git(docsRemote, "branch", options.sharedDocsBranch, "HEAD");
  const committed = gitBuffer(docs, ["show", "HEAD:.meta/repositories.yaml"]);
  expect(committed).toEqual(fs.readFileSync(repositories));
  return { root, hostRemote, docsRemote, hostBranch, docsBranch, hostHead: git(hostWork, "rev-parse", "HEAD"),
    docsHead: git(docs, "rev-parse", "HEAD"), repositories: committed.toString("utf8") };
}

function checkoutDirectory(fixture: Fixture, label: string): string {
  return fs.mkdtempSync(path.join(fixture.root, label + "-"));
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
  const fixture = await makeFixture({ historicalGraph: true, omitBranches: true });
  const work = path.join(fixture.root, "docs work"), docs = path.join(work, "project-docs"), core = projectClient(work);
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

describe("portable repository associations", () => {
  it("uses the committed host association and docs default, then applies a one-time fork and explicit branches", { timeout: 120_000 }, async () => {
    const sharedHostBranch = "shared-code", sharedDocsBranch = "alternate-docs";
    const fixture = await makeFixture({ sharedHostBranch, sharedDocsBranch });
    const cwd = checkoutDirectory(fixture, "默认 checkout");
    const docsUrl = relativeRepositoryAddress(cwd, fixture.docsRemote);
    const client = projectClient(cwd);
    const acquired = unwrap(await client.project.clone({ docsUrl }));
    expect(acquired).toMatchObject({ resumed: false, host: { branch: sharedHostBranch, commit: fixture.hostHead },
      docs: { branch: fixture.docsBranch, commit: fixture.docsHead } });
    expectLocalOrigin(cwd, acquired.host.url, fixture.hostRemote);
    expectLocalOrigin(acquired.docs.path, acquired.docs.url, fixture.docsRemote);
    const shared = { schema_version: 1, host: { url: relativeRepositoryAddress(cwd, fixture.hostRemote), branch: sharedHostBranch },
      docs: { url: docsUrl, branch: sharedDocsBranch, path: "project-docs" } };
    expect(unwrap(await client.project.getRepositories()).repositories).toEqual(shared);

    const forkWork = checkoutDirectory(fixture, "fork work");
    git(forkWork, "clone", "--", fixture.hostRemote, ".");
    git(forkWork, "checkout", "-b", "fork-code");
    writeFile(forkWork, "src/value.txt", "one-time fork content\n");
    const forkCommit = commitAll(forkWork, "distinct code from fork");
    const forkRemote = path.join(fixture.root, "代码 fork remote.git");
    git(fixture.root, "clone", "--bare", "--", forkWork, forkRemote);
    git(forkRemote, "symbolic-ref", "HEAD", "refs/heads/" + fixture.hostBranch);
    const forkCwd = checkoutDirectory(fixture, "接手 fork");
    const forkClient = projectClient(forkCwd);
    const fork = unwrap(await forkClient.project.clone({ docsUrl: relativeRepositoryAddress(forkCwd, fixture.docsRemote),
      hostUrl: relativeRepositoryAddress(forkCwd, forkRemote), branch: "fork-code", docsBranch: sharedDocsBranch }));
    expect(fork).toMatchObject({ resumed: false, host: { branch: "fork-code", commit: forkCommit },
      docs: { branch: sharedDocsBranch, commit: fixture.docsHead } });
    expect(fs.readFileSync(path.join(forkCwd, "src", "value.txt"))).toEqual(Buffer.from("one-time fork content\n"));
    expectLocalOrigin(forkCwd, fork.host.url, forkRemote);
    expectLocalOrigin(fork.docs.path, fork.docs.url, fixture.docsRemote);
    expect(unwrap(await forkClient.project.getRepositories()).repositories).toEqual(shared);
    for (const docs of [acquired.docs.path, fork.docs.path]) {
      const committed = gitBuffer(docs, ["show", "HEAD:.meta/repositories.yaml"]);
      expect(committed).toEqual(Buffer.from(fixture.repositories));
      expect(fs.readFileSync(path.join(docs, ".meta", "repositories.yaml"))).toEqual(committed);
    }
  });

  it("rejects machine addresses before clone writes or association replacement, and preserves raw Git origins", { timeout: 120_000 }, async () => {
    const fixture = await makeFixture();
    const source = path.join(fixture.root, "docs work"), docs = path.join(source, "project-docs");
    const configuration = path.join(docs, ".meta", "repositories.yaml");
    git(source, "init", "-b", fixture.hostBranch);
    git(source, "remote", "add", "origin", fixture.hostRemote);
    git(docs, "remote", "add", "origin", fixture.docsRemote);
    const sourceClient = projectClient(source);
    const valid = { hostUrl: relativeRepositoryAddress(source, fixture.hostRemote), docsUrl: relativeRepositoryAddress(source, fixture.docsRemote) };
    const before = treeHash(source);
    const checkout = checkoutDirectory(fixture, "address validation");
    const empty = treeHash(checkout);
    const machineAddresses = ["/local/host.git", "C:/local/host.git", "C:host.git", String.raw`\\machine\share\host.git`, "file:///C:/local/host.git"];
    for (const invalid of machineAddresses) {
      for (const field of ["hostUrl", "docsUrl"] as const) {
        expect(await sourceClient.project.setRepositories({ ...valid, [field]: invalid })).toMatchObject({
          ok: false, code: "REPOSITORIES_INVALID", error: expect.stringContaining(field), details: { effect: "none" },
        });
        const failed = await failedClone(checkout, { docsUrl: relativeRepositoryAddress(checkout, fixture.docsRemote), [field]: invalid });
        expect(failed).toMatchObject({ code: "REPOSITORIES_INVALID", details: { effect: "none" } });
        expect(treeHash(checkout)).toBe(empty);
      }
    }
    expect(treeHash(source)).toBe(before);
    expect(fs.readFileSync(configuration, "utf8")).toBe(fixture.repositories);
    const replacement = { hostUrl: "https://git.example.invalid/team/source.git", docsUrl: valid.docsUrl };
    const updated = unwrap(await sourceClient.project.setRepositories(replacement));
    expect(updated).toEqual({ path: configuration, repositories: { schema_version: 1,
      host: { url: replacement.hostUrl }, docs: { url: replacement.docsUrl, path: "project-docs" } } });
    expect(unwrap(await sourceClient.project.getRepositories())).toEqual(updated);
    expectLocalOrigin(source, fixture.hostRemote, fixture.hostRemote);
    expectLocalOrigin(docs, fixture.docsRemote, fixture.docsRemote);
  });

  it("retains the acquired docs with an invalid committed association even with an explicit host override", { timeout: 120_000 }, async () => {
    const fixture = await makeFixture();
    const source = path.join(fixture.root, "docs work"), docs = path.join(source, "project-docs");
    const relative = ".meta/repositories.yaml", configuration = path.join(docs, relative);
    const invalid = { schema_version: 1, host: { url: "C:/foreign/host.git" },
      docs: { url: relativeRepositoryAddress(source, fixture.docsRemote), path: "project-docs" } };
    writeFile(docs, relative, JSON.stringify(invalid) + "\n");
    const committed = commitAll(docs, "legacy association with a machine address");
    git(docs, "push", fixture.docsRemote, "HEAD:refs/heads/" + fixture.docsBranch);
    const badBytes = gitBuffer(docs, ["show", committed + ":" + relative]);
    const stored = await projectClient(source).project.getRepositories();
    expect(stored).toMatchObject({ ok: false, code: "REPOSITORIES_INVALID" });
    if (stored.ok) throw new Error("Invalid association unexpectedly loaded");
    for (const detail of [configuration, "host.url", "HTTPS", "相对路径"]) expect(stored.error).toContain(detail);
    expect(fs.readFileSync(configuration)).toEqual(badBytes);

    const cwd = checkoutDirectory(fixture, "legacy machine address");
    const error = await failedClone(cwd, { docsUrl: relativeRepositoryAddress(cwd, fixture.docsRemote),
      hostUrl: relativeRepositoryAddress(cwd, fixture.hostRemote) });
    const checkoutDocs = path.join(cwd, "project-docs");
    expect(error).toMatchObject({ code: "REPOSITORIES_INVALID", details: { effect: "partial" } });
    for (const detail of [path.join(checkoutDocs, relative), "host.url", "HTTPS", "相对路径"]) expect(error.message).toContain(detail);
    expect(git(checkoutDocs, "rev-parse", "HEAD")).toBe(committed);
    expect(fs.readFileSync(path.join(checkoutDocs, relative))).toEqual(badBytes);
    expect(fs.existsSync(path.join(cwd, ".git"))).toBe(false);
    expect(fs.existsSync(currentWrapperPath(cwd))).toBe(false);
  });
});

describe("actual non-interactive authentication", () => {
  it("prepares credentials without a helper, preserves docs on rejection and succeeds on a later explicit call", { timeout: 240_000 }, async () => {
    const fixture = await makeFixture(), server = await cloneHttpBackend(fixture), cwd = checkoutDirectory(fixture, "http-auth");
    const input = { docsUrl: relativeRepositoryAddress(cwd, fixture.docsRemote), hostUrl: server.url };
    const requests: GitCredentialRequest[] = [];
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
      expectLocalOrigin(docs, result.docs.url, fixture.docsRemote);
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
    const fixture = await makePopulatedCloneFixture(), cwd = checkoutDirectory(fixture, "populated 中文 space");
    const input = { docsUrl: relativeRepositoryAddress(cwd, fixture.docsRemote) };
    const expected = git(fixture.docsRemote, "ls-tree", "-r", "HEAD").split(/\r?\n/u).filter(Boolean);
    const result = await cloneProject(cwd, input), docs = path.join(cwd, "project-docs");
    expect(result).toMatchObject({ resumed: false, host: { commit: fixture.hostHead, branch: fixture.hostBranch },
      docs: { commit: fixture.docsHead, branch: fixture.docsBranch } });
    expectLocalOrigin(cwd, result.host.url, fixture.hostRemote);
    expectLocalOrigin(docs, result.docs.url, fixture.docsRemote);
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

    const historical = unwrap(await projectClient(cwd).version.inspect({ version: POPULATED_CLONE_VERSION }));
    expect(historical).toMatchObject({ phase: "merged", bindings: { docs_ref: POPULATED_CLONE_VERSION, code_result: fixture.hostHead },
      acceptance: { version: POPULATED_CLONE_VERSION, complete: true, uncovered_runs: [] } });
    expect(historical.acceptance?.evidence.map(({ run_id, status, exit_code }) => ({ run_id, status, exit_code }))
      .sort((left, right) => left.run_id.localeCompare(right.run_id))).toEqual(
      POPULATED_CLONE_RUNS.map((run_id) => ({ run_id, status: "passed", exit_code: 0 })));
    expect(fs.existsSync(path.join(docs, ".meta", "acceptance", POPULATED_CLONE_VERSION, "logs"))).toBe(false);
    expect(treeHash(cwd)).toBe(before);

    const source = projectClient(path.join(fixture.root, "docs work"));
    const client = projectClient(cwd);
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
    expect(refreshed).toMatchObject({ status: "existing", createdFiles: [CURRENT_REL] });
    expect(fs.readFileSync(result.wrapper)).toEqual(wrapper);
    expect(fs.readFileSync(graphPath)).toEqual(storedGraph);
    expect(hashTree(cwd)).toEqual(beforeRefresh);
    await verifyOriginalHistory();

    const ordinary = "v1.1";
    expect(runProjectCli(cwd, ["version", "create", ordinary], "version.create")).toMatchObject({
      status: 0, payload: { ok: true, data: { version: ordinary, based_on: POPULATED_CLONE_VERSION, graph_schema: "ait-specgraph/1" } },
    });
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

function temporaryRoot(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryRoots.add(directory);
  return directory;
}

function isolateProcess(home: string): void {
  fs.mkdirSync(home, { recursive: true });
  const previous = useGitHome(home, { name: "publication tests", email: "publication@example.invalid" });
  for (const [key, value] of previous) if (!environmentBefore.has(key)) environmentBefore.set(key, value);
  expect(path.resolve(os.homedir())).toBe(path.resolve(home));
}

const git = publicationGit;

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
  restoreEnvironment(environmentBefore);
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

interface LocalPublicationFixture {
  root: string;
  home: string;
  project: Protocol.ProjectContext;
}

interface NewPublicationFixture extends LocalPublicationFixture {
  hostRemote: string | null;
  docsRemote: string;
}

async function createLocalPublicationProject(host = true): Promise<LocalPublicationFixture> {
  const root = temporaryRoot("ait-publication-new-project-");
  const home = temporaryRoot("ait-pub-h-");
  isolateProcess(home);
  const initialized = publicData(await projectClient(root).project.init({ name: "publication_fixture" }),
    "initialize empty publication project");
  expect(initialized).toMatchObject({ status: "fresh", project_model: "spec-evolution/1", specification_state: "empty" });
  const docs = path.join(root, "project-docs");
  const project = { cwd: root, docsRoot: path.join(docs, "docs"), metaRoot: path.join(docs, ".meta") };
  configureRepository(docs);
  if (host) {
    initializeRepository(root);
    fs.appendFileSync(path.join(root, ".git", "info", "exclude"), "/project-docs/\n", "utf8");
    writeFile(root, ".gitignore", "project-docs/\n");
    writeFile(root, HOST_PATH, "actual host baseline\n");
    commitAll(root, "host publication baseline");
  }
  return { root, home, project };
}

async function withNewPublication<T>(
  work: (fixture: NewPublicationFixture) => Promise<T>,
  { host = true, hostBranch = "main", docsBranch = "main" }: { host?: boolean; hostBranch?: string; docsBranch?: string } = {},
): Promise<T> {
  const fixture = await createLocalPublicationProject(host);
  const { root, project } = fixture;
  const docs = path.dirname(project.docsRoot);
  if (git(docs, ["symbolic-ref", "--short", "HEAD"]) !== docsBranch) git(docs, ["branch", "-m", docsBranch]);
  let hostRemote: string | null = null;
  if (host) {
    if (hostBranch !== "main") git(root, ["branch", "-m", hostBranch]);
    hostRemote = temporaryRoot("ait-publication-new-host-remote-");
    git(root, ["init", "--bare", "--initial-branch=" + hostBranch, hostRemote]);
    git(root, ["remote", "add", "origin", hostRemote]);
    git(root, ["push", "--set-upstream", "origin", hostBranch]);
  }
  const docsRemote = temporaryRoot("ait-publication-new-docs-remote-");
  git(root, ["init", "--bare", "--initial-branch=" + docsBranch, docsRemote]);
  git(docs, ["remote", "add", "origin", docsRemote]);
  git(docs, ["push", "--set-upstream", "origin", docsBranch]);
  return work({ ...fixture, hostRemote, docsRemote });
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

function installPublicationHooks(remote: string, events: string, label: "host" | "docs", rejectedRef?: string): string {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const hooks = path.join(remote, "hooks");
  const receiveHook = path.join(hooks, "pre-receive");
  const updateHook = path.join(hooks, "update");
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(receiveHook, [
    "#!/bin/sh", "{", "  printf '%s' " + quote(label),
    '  while read -r old new ref; do printf " %s" "$ref"; done',
    "  printf '\\n'", "} >> " + quote(events.replaceAll("\\", "/")), "",
  ].join("\n"));
  fs.chmodSync(receiveHook, 0o755);
  if (rejectedRef !== undefined) {
    fs.writeFileSync(updateHook, "#!/bin/sh\n" +
      'if [ "$1" = ' + quote(rejectedRef) + " ]; then echo 'owned-publication-tag-rejected' >&2; exit 1; fi\n");
    fs.chmodSync(updateHook, 0o755);
  }
  git(remote, ["config", "core.hooksPath", hooks]);
  return updateHook;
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
  const client = projectClient(cwd);
  publicData(await client.project.setRepositories({
    hostUrl: relativeRepositoryAddress(cwd, fixture.hostRemote!),
    docsUrl: relativeRepositoryAddress(cwd, fixture.docsRemote), hostBranch: "main", docsBranch: "main",
  }), "actual shared publication association");
  const docsDirectory = path.dirname(project.docsRoot);
  git(docsDirectory, ["add", "--", ".meta/repositories.yaml"]);
  git(docsDirectory, ["commit", "--quiet", "-m", "actual publication association before managed version"]);
  git(cwd, ["rm", "--", HOST_PATH]);
  // The destination checkout can change the implementation's text line endings independently of the documentation bytes.
  writeFile(cwd, ".gitattributes", "* -text\nsrc/native-init.mjs text\n");
  git(cwd, ["add", "--", ".gitattributes"]);
  git(cwd, ["commit", "--quiet", "-m", "prepare portable host checkout before managed version"]);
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

  it("reports an unconfigured remote without changing either local repository", { timeout: 120_000 }, async () => {
    const fixture = await createLocalPublicationProject();
    const docs = path.dirname(fixture.project.docsRoot);
    const before = snapshotTree(fixture.root);
    const client = projectClient(fixture.root);
    const missingRemote = { ok: false, code: "REMOTE_NOT_CONFIGURED", error: expect.stringMatching(/no configured remote/i) };
    expect(await client.publish.push({ dryRun: true })).toMatchObject(missingRemote);
    expect(await client.publish.push()).toMatchObject(missingRemote);
    expect(snapshotTree(fixture.root)).toEqual(before);
    expect(git(fixture.root, ["remote"])).toBe("");
    expect(git(docs, ["remote"])).toBe("");
  });

  it("reports that the docs remote does not support atomic publication and leaves its branch unchanged", { timeout: 180_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot);
      const branch = "refs/heads/main", upstream = "refs/remotes/origin/main";
      const before = git(fixture.docsRemote, ["rev-parse", branch]);
      git(fixture.docsRemote, ["config", "receive.advertiseAtomic", "false"]);
      writeFile(docs, "release-note.txt", "pending document commit\n");
      const pending = commitAll(docs, "document change before atomic capability rejection");
      const failed = publicData(await projectClient(fixture.root).publish.push(), "publish to an actual remote without atomic capability");
      expect(failed.publication).toMatchObject({ complete: false, repositories: [
        { name: "host", status: "not-applicable" },
        { name: "docs", status: "failed", code: "GIT_FAILED", error: expect.stringMatching(/atomic push/i), refs: [
          { kind: "branch", destination: branch, status: "failed", code: "GIT_FAILED", expectedCommit: pending, observedCommit: null },
        ] },
      ] });
      expect(git(fixture.docsRemote, ["rev-parse", branch])).toBe(before);
      expect(git(docs, ["rev-parse", upstream])).toBe(before);
      expect(git(docs, ["rev-parse", "HEAD"])).toBe(pending);
    }, { host: false });
  });

  it("publishes only docs when the project has no host repository or shared host configuration", { timeout: 180_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot); writeFile(docs, "release-note.txt", "actual docs-only change\n"); const expected = commitAll(docs, "docs-only publication");
      const refs = data(await readPublicationRefs({ project: fixture.project }), "unregistered document history");
      expect(refs.docsTags).toEqual([]);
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
      publicData(await projectClient(fixture.root).project.setRepositories({
        hostUrl: relativeRepositoryAddress(fixture.root, fixture.hostRemote!),
        docsUrl: relativeRepositoryAddress(fixture.root, fixture.docsRemote), hostBranch: "code-main", docsBranch: "docs-main",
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
      const client = projectClient(cloneRoot);
      const input = { docsUrl: relativeRepositoryAddress(cloneRoot, fixture.docsRemote), docsBranch: "docs-main", branch: "code-retry" };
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
        host: { branch: "code-retry", commit: hostCommit },
        docs: { branch: "docs-main", commit: docsCommit },
      });
      expectLocalOrigin(cloneRoot, retried.host.url, fixture.hostRemote!);
      expectLocalOrigin(checkoutDocs, retried.docs.url, fixture.docsRemote);
      expect(gitBuffer(checkoutDocs, ["show", "HEAD:.meta/repositories.yaml"]))
        .toEqual(gitBuffer(docs, ["show", docsCommit + ":.meta/repositories.yaml"]));
      expect(git(checkoutDocs, ["rev-parse", "HEAD"])).toBe(docsCommit);
      expect(fs.readFileSync(path.join(checkoutDocs, "local-note.txt"))).toEqual(localNote);
      expect(fs.readFileSync(path.join(cloneRoot, HOST_PATH), "utf8")).toBe("custom host branch bytes\n");
    }, { hostBranch: "code-main", docsBranch: "docs-main" });
  });

  it("publishes the docs branch and registered tags together, retries a rejected tag, and continues the merged version in another local checkout", { timeout: 1_200_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const hostRemote = fixture.hostRemote;
      if (hostRemote === null) throw new Error("Bound publication requires the host remote");
      const docs = path.dirname(fixture.project.docsRoot);
      const managed = await buildManagedPublication(fixture);
      const client = managed.client;

      // Import a historical document-only release and its publication registration into the same history.
      const legacyVersion = "v0.1";
      const legacyTag = "ait/" + legacyVersion;
      const legacyShortRef = "refs/tags/" + legacyVersion;
      const managedTagRef = "refs/tags/" + managed.version;
      const legacyMetadataPath = ".meta/versions/" + legacyVersion + ".yaml";
      const registration = ".meta/spec-confirmations/" + legacyVersion + ".json";
      const legacyMetadata = {
        version: legacyVersion, phase: "merged", created_at: "2026-01-01T00:00:00.000Z",
        merged_at: "2026-01-01T00:00:00.000Z", revert_anchor: { docs_ref: "refs/tags/" + legacyTag },
      };
      writeFile(docs, legacyMetadataPath, JSON.stringify(legacyMetadata) + "\n");
      writeFile(docs, registration, JSON.stringify({
        schema: "ait-final-confirmation/1", state: "confirmed", request: { version: legacyVersion },
        result: { binding: { docsAnchor: legacyVersion, hostCommit: null } },
      }) + "\n");
      git(docs, ["add", "--", legacyMetadataPath, registration]);
      git(docs, ["commit", "--quiet", "-m", "import historical document-only release", "--", legacyMetadataPath, registration]);
      const legacyDocsCommit = git(docs, ["rev-parse", "HEAD"]);
      git(docs, ["tag", legacyTag, legacyDocsCommit]);
      git(docs, ["tag", legacyVersion, legacyDocsCommit]);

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
          argv: ["node", "--test", "--test-name-pattern=^" + run.id + "$", target],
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
      const merged = publicData(await client.version.merge({ version: managed.version }), "final bound merge");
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
      expect(publicData(await client.version.list(), "mixed merged version history").versions).toMatchObject([
        { version: legacyVersion, phase: "merged", merged: true },
        { version: managed.version, phase: "merged", merged: true },
      ]);
      expect(JSON.parse(git(docs, ["show", docsCommit + ":" + legacyMetadataPath]))).toEqual(legacyMetadata);
      git(docs, ["tag", "v99.0", docsCommit]);
      const registeredTags = [legacyVersion, managed.version];
      const docsBranch = { kind: "branch", source: "refs/heads/main", destination: "refs/heads/main", expectedCommit: docsCommit };
      const legacyTagResult = { kind: "tag", source: legacyShortRef, destination: legacyShortRef, expectedCommit: legacyDocsCommit };
      const managedTagResult = { kind: "tag", source: managedTagRef, destination: managedTagRef, expectedCommit: docsCommit };
      const docsNotRun = [docsBranch, legacyTagResult, managedTagResult]
        .map((ref) => ({ ...ref, status: "not-run", observedCommit: null }));
      const refs = data(await readPublicationRefs({ project: fixture.project }), "registered document tags from mixed history");
      expect(refs).toEqual({ revision: expect.stringMatching(/^[0-9a-f]{64}$/u), docsTags: registeredTags });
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
      const orphanCommit = git(unreachable.root, ["rev-parse", "HEAD"]);
      git(unreachable.root, ["remote", "set-url", "--push", "origin", hostRemote]);
      git(unreachable.docs, ["remote", "set-url", "--push", "origin", fixture.docsRemote]);
      const orphanClient = projectClient(unreachable.root);
      const docsBeforePush = git(fixture.docsRemote, ["rev-parse", "refs/heads/main"]);
      const hostBeforePush = git(hostRemote, ["rev-parse", "refs/heads/main"]);
      const orphanPreview = publicData(await orphanClient.publish.push({ dryRun: true }), "preview unrelated host branch");
      expect(orphanPreview.publication).toMatchObject({ dryRun: true, complete: false,
        codePrerequisite: { state: "unverified", observedCommit: null, requiredCommits: [] },
        repositories: [
          { name: "host", status: "not-run", refs: [{ source: "refs/heads/publication-orphan",
            destination: "refs/heads/main", expectedCommit: orphanCommit }] },
          { name: "docs", status: "not-run" },
        ],
      });
      const rejected = publicData(await orphanClient.publish.push(), "Git rejects the unrelated host history");
      expect(rejected.publication).toMatchObject({ dryRun: false, complete: false,
        codePrerequisite: { state: "failed", code: "PUSH_PREREQUISITE_FAILED", observedCommit: null, requiredCommits: [] },
        repositories: [
          { name: "host", status: "failed", refs: [{ kind: "branch", status: "failed", code: "GIT_FAILED",
            expectedCommit: orphanCommit, observedCommit: null, error: expect.stringMatching(/reject|fetch first|non.fast.forward/i) }] },
          { name: "docs", status: "not-run", refs: docsNotRun },
        ],
      });
      expect(git(hostRemote, ["rev-parse", "refs/heads/main"])).toBe(hostBeforePush);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBeforePush);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");

      git(unreachable.docs, ["tag", "--delete", managed.version]);
      const missingTag = await orphanClient.publish.push();
      expect(missingTag).toMatchObject({ ok: false, code: "SOURCE_MISSING",
        error: expect.stringContaining("refs/tags/" + managed.version) });
      git(unreachable.docs, ["tag", managed.version, docsCommit]);
      const unavailableGit = path.join(unreachable.root, "unavailable-host-git");
      fs.renameSync(path.join(unreachable.root, ".git"), unavailableGit);
      const missingHost = await orphanClient.publish.push();
      expect(missingHost).toMatchObject({ ok: false, code: "PROJECT_NOT_READY",
        error: expect.stringMatching(/configured publication host repository is missing/i) });
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBeforePush);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");

      // This local fixture endpoint produces a real transport failure without a per-ref response.
      const missingPushEndpoint = path.join(fixture.home, "unavailable-push.git");
      git(fixture.root, ["remote", "set-url", "--push", "origin", missingPushEndpoint]);
      const beforePreview = snapshotTree(fixture.root);
      const dryRun = publicData(await client.publish.push({ dryRun: true }), "read-only preview of the mixed merged history");
      expect(dryRun.host.detail).toContain(codeCommit);
      expect(dryRun.docs.detail).toContain(docsCommit);
      expect(dryRun.docs.detail).toContain("uncommitted changes");
      expect(dryRun.publication).toMatchObject({ dryRun: true, complete: false,
        codePrerequisite: { state: "unverified", observedCommit: null, requiredCommits: [] },
        repositories: [
          { name: "host", status: "not-run", refs: [{ kind: "branch", status: "not-run", expectedCommit: codeCommit }] },
          { name: "docs", status: "not-run", dirty: true, refs: docsNotRun },
        ],
      });
      expect(snapshotTree(fixture.root)).toEqual(beforePreview);
      expect(git(hostRemote, ["rev-parse", "refs/heads/main"])).toBe(hostBeforePush);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBeforePush);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");

      const unknown = publicData(await client.publish.push(), "host transport failure without a ref response");
      expect(unknown).toMatchObject({ host: { status: "failed" }, docs: { status: "failed" }, publication: {
        complete: false, codePrerequisite: { state: "failed", observedCommit: null }, repositories: [
          { name: "host", status: "failed", refs: [{ kind: "branch", status: "unknown", expectedCommit: codeCommit,
            observedCommit: null, code: "GIT_FAILED", error: expect.stringMatching(/git repository|could not read|does not exist/i) }] },
          { name: "docs", status: "not-run", refs: docsNotRun },
        ],
      } });
      expect(git(hostRemote, ["rev-parse", "refs/heads/main"])).toBe(hostBeforePush);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBeforePush);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");
      git(fixture.root, ["config", "--unset-all", "remote.origin.pushurl"]);

      const checkHost = preserveUserChanges(fixture.root, "host publication");
      const events = path.join(fixture.home, "published-refs.txt");
      const receiveBatches = () => fs.readFileSync(events, "utf8").trim().split(/\r?\n/u).map((line) => {
        const [repository, ...refs] = line.split(" ");
        return [repository, ...refs.sort()];
      });
      const remoteTags = () => git(fixture.docsRemote, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/tags"])
        .split(/\r?\n/u).filter(Boolean);
      installPublicationHooks(hostRemote, events, "host");
      const docsUpdateHook = installPublicationHooks(fixture.docsRemote, events, "docs", legacyShortRef);
      const rejectedBatch = publicData(await client.publish.push(), "atomic document publication with actual tag rejection");
      if (rejectedBatch.publication === undefined) throw new Error("Detailed publication result missing");
      expect(rejectedBatch).toMatchObject({ host: { status: "pushed" }, docs: { status: "failed" } });
      expect(rejectedBatch.publication).toMatchObject({ complete: false,
        codePrerequisite: { state: "verified", observedCommit: codeCommit }, repositories: [
          { name: "host", status: "pushed", refs: [{ status: "pushed", expectedCommit: codeCommit, observedCommit: codeCommit }] },
          { name: "docs", status: "failed", code: "GIT_FAILED", refs: [docsBranch, legacyTagResult, managedTagResult]
            .map((ref) => ({ ...ref, status: "failed", code: "GIT_FAILED", observedCommit: null })) },
        ],
      });
      expect(rejectedBatch.publication.repositories[1]?.refs.find((ref) => ref.destination === legacyShortRef)?.error)
        .toMatch(/owned-publication-tag-rejected|hook declined|reject/i);
      const main = "refs/heads/main", trackingMain = "refs/remotes/origin/main";
      expect(git(hostRemote, ["rev-parse", main])).toBe(codeCommit);
      expect(git(fixture.docsRemote, ["rev-parse", main])).toBe(docsBeforePush);
      expect(remoteTags()).toEqual([]);
      expect(git(fixture.root, ["rev-parse", trackingMain])).toBe(codeCommit);
      expect(git(docs, ["rev-parse", trackingMain])).toBe(docsBeforePush);
      const docsBatch = ["docs", main, legacyShortRef, managedTagRef];
      const rejectedBatches = [["host", main], docsBatch];
      expect(receiveBatches()).toEqual(rejectedBatches);
      checkHost();
      checkDocs();

      fs.unlinkSync(docsUpdateHook);
      const retryPreview = publicData(await client.publish.push({ dryRun: true }), "preview after the atomic docs rejection");
      expect(retryPreview.host.detail).toContain("pending commits 0");
      expect(retryPreview.docs.detail).toContain(docsCommit);
      expect(retryPreview.publication).toMatchObject({ complete: false, dryRun: true,
        codePrerequisite: { state: "unverified", observedCommit: null, requiredCommits: [] },
        repositories: [{ name: "host", status: "not-run" }, { name: "docs", status: "not-run", refs: docsNotRun }],
      });
      expect(receiveBatches()).toEqual(rejectedBatches);

      const retried = publicData(await client.publish.push(), "retry the full document branch and tag batch");
      expect(retried.publication).toMatchObject({ complete: true,
        codePrerequisite: { state: "verified", observedCommit: codeCommit, requiredCommits: [] }, repositories: [
          { name: "host", status: "nothing", refs: [{ status: "nothing", observedCommit: codeCommit }] },
          { name: "docs", status: "pushed", refs: [
            { ...docsBranch, status: "pushed", observedCommit: docsCommit },
            { ...legacyTagResult, status: "pushed", observedCommit: legacyDocsCommit },
            { ...managedTagResult, status: "pushed", observedCommit: docsCommit },
          ] },
        ],
      });
      const publishedTags = [legacyShortRef + " " + legacyDocsCommit, managedTagRef + " " + docsCommit];
      expect(git(hostRemote, ["rev-parse", main])).toBe(codeCommit);
      expect(git(fixture.docsRemote, ["rev-parse", main])).toBe(docsCommit);
      expect(git(docs, ["rev-parse", trackingMain])).toBe(docsCommit);
      expect(remoteTags()).toEqual(publishedTags);
      const retriedBatches = [...rejectedBatches, docsBatch];
      expect(receiveBatches()).toEqual(retriedBatches);

      git(fixture.docsRemote, ["update-ref", "-d", legacyShortRef, legacyDocsCommit]);
      expect(remoteTags()).toEqual([managedTagRef + " " + docsCommit]);
      const tagRefs = data(await readPublicationRefs({ project: fixture.project }), "registered short tag selection");
      expect(tagRefs.docsTags).toEqual(registeredTags);
      const tagPlan = data(await planPublication({ project: fixture.project, refs: tagRefs }), "tag-only plan");
      expect(tagPlan.remoteVerification).toBe("required-at-execution");
      expect(tagPlan.repositories.map((repository) => repository.commits)).toEqual([[], []]);
      const tagPreview = publicData(await client.publish.push({ dryRun: true }), "preview with both upstream branches synchronized");
      expect(tagPreview.host.detail).toContain("pending commits 0");
      expect(tagPreview.docs.detail).toContain("pending commits 0");
      expect(tagPreview.docs.detail).toContain(legacyShortRef);
      expect(tagPreview.docs.detail).toContain(managedTagRef);
      expect(tagPreview.publication).toMatchObject({ dryRun: true, complete: false,
        repositories: [{ name: "host", status: "not-run" }, { name: "docs", status: "not-run", refs: docsNotRun }],
      });
      expect(receiveBatches()).toEqual(retriedBatches);
      const tagUpdateHook = installPublicationHooks(fixture.docsRemote, events, "docs", legacyShortRef);
      const tagRejected = publicData(await client.publish.push(), "reject the missing tag on the already synchronized docs branch");
      expect(tagRejected.publication).toMatchObject({ complete: false, repositories: [
        { name: "host", status: "nothing" },
        { name: "docs", status: "partial", refs: [
          { ...docsBranch, status: "nothing", observedCommit: docsCommit },
          { ...legacyTagResult, status: "failed", code: "GIT_FAILED", observedCommit: null },
          { ...managedTagResult, status: "nothing", observedCommit: docsCommit },
        ] },
      ] });
      expect(git(fixture.docsRemote, ["rev-parse", main])).toBe(docsCommit);
      expect(remoteTags()).toEqual([managedTagRef + " " + docsCommit]);
      const tagRejectedBatches = [...retriedBatches, ["docs", legacyShortRef]];
      expect(receiveBatches()).toEqual(tagRejectedBatches);
      fs.unlinkSync(tagUpdateHook);
      const completed = publicData(await client.publish.push(), "fill the missing tag on the already synchronized docs branch");
      expect(completed.publication).toMatchObject({ complete: true,
        codePrerequisite: { state: "verified", observedCommit: codeCommit, requiredCommits: [] }, repositories: [
          { name: "host", status: "nothing", refs: [{ status: "nothing", observedCommit: codeCommit }] },
          { name: "docs", status: "pushed", refs: [
            { ...docsBranch, status: "nothing", observedCommit: docsCommit },
            { ...legacyTagResult, status: "pushed", observedCommit: legacyDocsCommit },
            { ...managedTagResult, status: "nothing", observedCommit: docsCommit },
          ] },
        ],
      });
      expect(remoteTags()).toEqual(publishedTags);
      const completedBatches = [...tagRejectedBatches, ["docs", legacyShortRef]];
      expect(receiveBatches()).toEqual(completedBatches);
      const repeated = publicData(await client.publish.push(), "repeat completed publication");
      expect(repeated.publication).toMatchObject({ complete: true, repositories: [
        { name: "host", status: "nothing", refs: [{ kind: "branch", status: "nothing" }] },
        { name: "docs", status: "nothing", refs: [
          { ...docsBranch, status: "nothing", observedCommit: docsCommit },
          { ...legacyTagResult, status: "nothing", observedCommit: legacyDocsCommit },
          { ...managedTagResult, status: "nothing", observedCommit: docsCommit },
        ] },
      ] });
      expect(remoteTags()).toEqual(publishedTags);
      expect(receiveBatches()).toEqual(completedBatches);
      expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(codeCommit);
      expect(git(docs, ["rev-parse", "HEAD"])).toBe(docsCommit);
      checkHost();
      checkDocs();

      // A different local user and Git checkout configuration model the handoff on this machine.
      const sourceImage = hashTree(fixture.root);
      const sourceSession = publicData(await client.session.get(), "source merged session");
      expect(sourceSession).toMatchObject({ active_version: null, project_root: fixture.root });
      expect(fs.existsSync(path.join(fixture.project.metaRoot, "config.local.yaml"))).toBe(true);
      const cloneRoot = temporaryRoot("ait-publication-bound-fresh-clone-中文 space-");
      const cloneHome = temporaryRoot("ait-pub-h-handoff-");
      isolateProcess(cloneHome);
      expect(cloneHome).not.toBe(fixture.home);
      git(cloneHome, ["config", "--global", "core.autocrlf", "true"]);
      const cloneClient = projectClient(cloneRoot);
      const cloneInput = { docsUrl: relativeRepositoryAddress(cloneRoot, fixture.docsRemote) };
      const cloned = publicData(await cloneClient.project.clone(cloneInput), "docs-first clone of published version");
      const cloneDocs = path.join(cloneRoot, "project-docs");
      expect(cloned).toMatchObject({ resumed: false,
        host: { path: cloneRoot, branch: "main", commit: codeCommit },
        docs: { path: cloneDocs, branch: "main", commit: docsCommit },
      });
      expectLocalOrigin(cloneRoot, cloned.host.url, hostRemote);
      expectLocalOrigin(cloneDocs, cloned.docs.url, fixture.docsRemote);
      expect(git(path.join(cloneRoot, "project-docs"), ["tag", "--list"]).split(/\r?\n/u)).toEqual(registeredTags);
      expect(git(cloneRoot, ["rev-parse", "--abbrev-ref", "@{upstream}"])).toBe("origin/main");
      expect(git(path.join(cloneRoot, "project-docs"), ["rev-parse", "--abbrev-ref", "@{upstream}"])).toBe("origin/main");
      expect(git(cloneDocs, ["config", "--get", "core.autocrlf"])).toBe("false");
      expect(git(cloneRoot, ["config", "--get", "core.autocrlf"])).toBe("true");
      expect(git(cloneDocs, ["rev-parse", "refs/tags/" + managed.version + "^{commit}"])).toBe(docsCommit);
      const committedDocs = gitBuffer(docs, ["ls-tree", "-r", "--name-only", "-z", docsCommit]).toString("utf8").split("\0").filter(Boolean);
      expect(committedDocs).toContain(promotedPrd);
      for (const relative of committedDocs) {
        const actual = fs.readFileSync(path.resolve(cloneDocs, relative));
        expect(actual, relative).toEqual(gitBuffer(docs, ["show", docsCommit + ":" + relative]));
      }
      expect(fs.existsSync(path.join(cloneDocs, ".meta", "config.local.yaml"))).toBe(false);
      expect(fs.existsSync(path.join(cloneDocs, ".meta", "acceptance", managed.version, "plan.local.json"))).toBe(false);
      expect(cloned.wrapper).toBe(currentWrapperPath(cloneRoot));
      expect(runProjectCli(cloneRoot, ["init", "--check"], "project.init")).toMatchObject({
        status: 0, payload: { ok: true, data: { ok: true, missing: [] } },
      });
      expect(publicData(await cloneClient.session.get(), "destination initially has no work session"))
        .toMatchObject({ active_version: null, project_root: cloneRoot, baseline_empty: false });
      const implementation = "src/native-init.mjs";
      const checkedOutArtifacts = new Map(expectedArtifacts);
      checkedOutArtifacts.set(implementation, Buffer.from(expectedArtifacts.get(implementation)!.toString("utf8").replace(/\n/g, "\r\n")));
      expect(checkedOutArtifacts.get(implementation)).not.toEqual(expectedArtifacts.get(implementation));
      for (const [target, bytes] of checkedOutArtifacts) expect(fs.readFileSync(path.resolve(cloneRoot, target))).toEqual(bytes);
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
      expect(publicData(await cloneClient.project.clone(cloneInput), "repeat completed clone").resumed).toBe(true);
      expect(git(cloneRoot, ["rev-parse", "HEAD"])).toBe(codeCommit);
      expect(git(path.join(cloneRoot, "project-docs"), ["rev-parse", "HEAD"])).toBe(docsCommit);
      for (const [target, bytes] of checkedOutArtifacts) expect(fs.readFileSync(path.resolve(cloneRoot, target))).toEqual(bytes);

      const historical = publicData(await cloneClient.version.inspect({ version: managed.version }), "cloned historical TEST evidence");
      expect(historical).toMatchObject({ phase: "merged", bindings: { docs_ref: managed.version, code_result: codeCommit } });
      expect(historical.acceptance?.complete).toBe(true);
      expect(historical.acceptance?.required_runs).toHaveLength(runs.length);
      expect(historical.acceptance?.required_runs).toEqual(expect.arrayContaining(inspection.acceptance.required_runs));
      for (const run of runs) {
        const expected = confirmedEvidence.filter((entry) => entry.run_id === run.id).at(-1);
        expect(expected).toBeDefined();
        expect(historical.acceptance?.evidence.filter((entry) => entry.run_id === run.id).at(-1)).toEqual(expected);
      }
      expect(path.dirname(cloneProject.docsRoot)).toBe(cloneDocs);
      configureRepository(cloneRoot);
      configureRepository(cloneDocs);
      git(cloneRoot, ["config", "core.autocrlf", "true"]);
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
      expect(remoteTags()).toEqual(publishedTags);
      for (const [target, bytes] of checkedOutArtifacts) expect(fs.readFileSync(path.resolve(cloneRoot, target))).toEqual(bytes);

      // Continue the handed-off baseline within the destination's own work session.
      const next = "v1.1";
      expect(runProjectCli(cloneRoot, ["version", "create", next], "version.create")).toMatchObject({
        status: 0, payload: { ok: true, data: { version: next, based_on: managed.version, graph_schema: "ait-specgraph/2" } },
      });
      expect(publicData(await cloneClient.session.get(), "new destination session")).toMatchObject({
        project_root: cloneRoot, active_version: next, baseline_empty: false,
      });
      const opened = publicData(await cloneClient.version.inspect({ version: next }), "new version binding");
      expect(opened).toMatchObject({ based_on: managed.version, bindings: { code_base: codeCommit } });
      const inherited = data(await readSpecSnapshot({ project: cloneProject, version: { kind: "version", id: next } }), "the handed-off baseline");
      expect(inherited.graphSchema).toBe("ait-specgraph/2");
      expect(inherited.documents).toEqual(cloneSemantic.documents.map((document) => ({
        ...document, version: { kind: "version", id: next },
      })));
      expect(inherited.edges).toEqual(cloneSemantic.edges);
      expect(inherited.artifacts).toEqual(cloneSemantic.artifacts);
      expect(inherited.testCoverage).toEqual(cloneSemantic.testCoverage);

      const request = "在另一个本地工作环境重新核对已有版本，保留当前需求和接口，使用本机工具实际运行各级测试。";
      const graph = (): GraphChanges => ({ nodes: { set: [], remove: [] }, add: [], remove: [],
        artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] },
        interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } });
      const prdIntent = { id: managed.prd, file: "prd/" + managed.prd + ".md" };
      const prdContext = publicData(await cloneClient.prd.create({ ...prdIntent,
        evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: request } }), "new destination PRD discussion");
      if (prdContext.mode !== "discussion-context" || prdContext.evolution === undefined) throw new Error("Missing destination PRD context");
      expect(prdContext.version).toBe(next);
      const priorRequirement = inherited.chunks.find((chunk) => chunk.id === managed.prd + ":start");
      expect(priorRequirement).toBeDefined();
      expect(prdContext.evolution.sources.some((source) => source.content.includes(priorRequirement!.content))).toBe(true);
      publicData(await cloneClient.prd.create({ ...prdIntent, contextToken: prdContext.context_token,
        evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: request, decisions: [], graph: graph() } }), "apply actual retained requirements");
      publicData(await cloneClient.prd.confirm(), "destination PRD confirmation");
      const root = managed.rootTests.slice(0, -":TEST".length), leaf = managed.leafTests.slice(0, -":TEST".length);
      type Scope = { kind: "fsd" | "decompose" | "tdd"; id: string; parent: string };
      async function reviewRetained({ kind, id, parent }: Scope) {
        const file = (kind === "tdd" ? "tdd/" : "fsd/") + id + ".md";
        function call(contextToken?: string) {
          const protocol = "spec-evolution/1" as const;
          const input = contextToken === undefined
            ? { file, evolution: { protocol, kind: "analyze" as const } }
            : { file, contextToken, evolution: { protocol, kind: "apply" as const, decisions: [] as Decision[], graph: graph() } };
          if (kind === "decompose") return cloneClient.fsd.decompose({ ...input, parentSplit: parent, childRootId: id });
          if (kind === "fsd") return cloneClient.fsd.create({ ...input, id, parent });
          return cloneClient.tdd.create({ ...input, id, parent });
        }
        const context = publicData<DocumentResult | DecomposeResult>(await call(), "destination " + kind + " discussion");
        if (context.mode !== "discussion-context" || context.evolution === undefined) throw new Error("Missing retained specification context: " + id);
        expect(context.version).toBe(next);
        expect(context.evolution.sources.some((source) => source.file === file && source.content.includes("<!-- @id:" + id + " -->"))).toBe(true);
        publicData<DocumentResult | DecomposeResult>(await call(context.context_token), "apply retained " + kind);
      }
      await reviewRetained({ kind: "fsd", id: root, parent: managed.prd });
      await reviewRetained({ kind: "decompose", id: leaf, parent: root + ":engine" });
      const review = publicData(await cloneClient.fsd.confirm({ reviewContext: true }), "destination interface review");
      publicData(await cloneClient.fsd.confirm({ review: initializedModuleReview(review, "handoff-interface-review") }), "destination FSD confirmation");
      const implementationOwner = managed.owners.find((owner) => owner.kind === "tdd-root")!;
      await reviewRetained({ kind: "tdd", id: implementationOwner.id, parent: leaf + ":identity" });
      publicData(await cloneClient.tdd.confirm(), "destination TDD confirmation");
      expect(publicData(await cloneClient.generation.verifyReceipts({ version: next }), "verify inherited artifacts in the current checkout"))
        .toMatchObject({ passed: true, findings: [] });

      // Register the same project-relative literal arguments against the new active version.
      const registered = publicData(await cloneClient.acceptance.set({ command: "node --test",
        plan: { protocol: "spec-evolution/1", version: "current", runs } }), "register destination portable run plan");
      expect(registered.layered).toMatchObject({ version: next, plan: { version: next }, evidence: [], complete: false });
      expect(registered.layered?.plan?.runs.map(({ id, argv }) => ({ id, argv }))).toEqual(runs.map(({ id, argv }) => ({ id, argv })));
      const localConfirmation = publicData(await cloneClient.version.confirm({ version: next }), "destination real independent confirmation");
      expect(localConfirmation).toMatchObject({ passed: true, code_result: codeCommit,
        acceptance: { ran: true, passed: true, layered: { version: next, complete: true, uncovered_runs: [] } } });
      const destinationResults = localConfirmation.acceptance.layered?.evidence ?? [];
      const sourceResultIds = new Set(confirmedEvidence.map(({ evidence_id }) => evidence_id));
      for (const run of runs) {
        const evidence = destinationResults.filter(({ run_id }) => run_id === run.id);
        expect(evidence).toHaveLength(1);
        expect(evidence[0]).toMatchObject({ status: "passed", exit_code: 0 });
        expect(sourceResultIds.has(evidence[0]!.evidence_id)).toBe(false);
      }
      const mergedNext = publicData(await cloneClient.version.merge({ version: next }), "destination merged continuation");
      expect(mergedNext).toMatchObject({ version: next, git: "committed" });
      const nextDocsCommit = git(cloneDocs, ["rev-parse", "HEAD"]);
      expect(nextDocsCommit).not.toBe(docsCommit);
      expect(git(cloneDocs, ["rev-parse", "refs/tags/" + next])).toBe(nextDocsCommit);
      expect(git(cloneDocs, ["rev-parse", "refs/tags/" + managed.version])).toBe(docsCommit);
      expect(git(cloneRoot, ["rev-parse", "HEAD"])).toBe(codeCommit);
      expect(publicData(await cloneClient.version.inspect({ version: managed.version }), "retained historical results after handoff").acceptance)
        .toEqual(historical.acceptance);
      expect(publicData(await cloneClient.session.get(), "destination now merged").active_version).toBeNull();
      for (const [target, bytes] of checkedOutArtifacts) expect(fs.readFileSync(path.resolve(cloneRoot, target))).toEqual(bytes);
      expect(publicData(await client.session.get(), "source session is still merged")).toEqual(sourceSession);
      expect(hashTree(fixture.root)).toEqual(sourceImage);
      expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(codeCommit);
      expect(git(docs, ["rev-parse", "HEAD"])).toBe(docsCommit);
    });
  });
});
});
