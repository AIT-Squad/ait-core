// [TDD]-generation_artifact:TEST — current artifact observation and version-bound originals.

import { afterEach, describe, expect, it, vi } from "vitest";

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

import { commitWriteSet } from "../src/foundation/io.js";
import { type ProjectRoot } from "../src/foundation/root.js";

import type * as Protocol from "../src/protocol/types.js";

import { NewModelManager } from "../src/new-model/model-manager.js";

import { VersionManager, openVersion, readMigrationPreflight } from "../src/versioning/version-manager.js";

import { versionMerge } from "../src/versioning/merge-engine.js";

import { writeRepositories } from "../src/init/repository-config.js";

const V = "v0.4";

let tmpDirs: string[] = [];

const ownedFixtureRoots = new Set<string>();

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-versioning-"));
  tmpDirs.push(dir); ownedFixtureRoots.add(path.resolve(dir));
  return dir;
}

afterEach(() => {
  ioFail.failAfter = -1; ioFail.calls = 0; ioFail.failBindings = false;
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); }
    catch (error) { console.warn("临时项目清理失败：" + dir, error); }
  }
  tmpDirs = []; ownedFixtureRoots.clear();
});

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

interface Env {
  base: string;
  root: ProjectRoot;
}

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

function managedSnapshot(root: ProjectRoot): Map<string, string>[] {
  return [root.docs, root.meta, path.join(root.root, "versions")].map((dir) => treeDigest(dir));
}

const e2MutableOs = createRequire(import.meta.url)("node:os") as typeof os;

function e2Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    const issues = result.details?.issues.map((issue) => issue.message).join(" | ") ?? "";
    throw new Error(`${label}: ${result.code}: ${result.error}${issues === "" ? "" : ` | ${issues}`}`);
  }
  return result.data;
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

async function e2LegacyMigrationFixture(): Promise<{ root: ProjectRoot; project: Protocol.ProjectContext }> {
  const { root } = makeEnv();
  writeRepositories(root.cwd, {
    hostUrl: root.cwd, docsUrl: root.root, hostBranch: "main", docsBranch: "main",
  });
  gitCommitAll(root.root, "record repository identities");
  await advanceToMerged(root);
  return { root, project: { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta } };
}

const e3VERSION = "v1.0";

function e3Data<T>(result: Protocol.Result<T>, label: string): T { return e2Data(result, label); }

function e3Sha256(value: string | Uint8Array): string {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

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

import { inspectArtifact, readMigrationArtifactSource } from "../src/orchestration/generation-artifact.js";
import { planOriginals } from "../src/orchestration/generation-restore.js";

function createArtifactProject(): Protocol.ProjectContext {
  const cwd = mkTmp();
  return { cwd, docsRoot: path.join(cwd, "project-docs", "docs"), metaRoot: path.join(cwd, "project-docs", ".meta") };
}

describe("unit_generation_artifact", () => {
  it("distinguishes exact UTF-8 bytes, a loaded empty file and an absent artifact", async () => {
    const project = createArtifactProject();
    const text = "保留 UTF-8\r\nwithout normalization\n";
    fs.writeFileSync(path.join(project.cwd, "existing.txt"), text);
    fs.writeFileSync(path.join(project.cwd, "empty.txt"), Buffer.alloc(0));
    const before = treeDigest(project.cwd);

    for (const [target, content] of [["existing.txt", text], ["empty.txt", ""]] as const) {
      expect(await inspectArtifact({ project, target })).toEqual({ ok: true, data: {
        state: "loaded", target, content, sha256: e3Sha256(content),
      } });
    }
    expect(await inspectArtifact({ project, target: "missing.txt" })).toEqual({
      ok: true, data: { state: "absent", target: "missing.txt" },
    });
    expect(treeDigest(project.cwd)).toEqual(before);
  });

  it("rejects escaping paths and links and reports unreadable artifact contents", async () => {
    const project = createArtifactProject();
    const outside = mkTmp();
    fs.writeFileSync(path.join(outside, "artifact.txt"), "outside the project\r\n");
    fs.writeFileSync(path.join(project.cwd, "invalid.txt"), Buffer.from([0xff, 0xfe]));
    fs.symlinkSync(outside, path.join(project.cwd, "linked"), process.platform === "win32" ? "junction" : "dir");
    const before = treeDigest(project.cwd);
    const outsideBefore = treeDigest(outside);

    for (const target of ["../artifact.txt", path.join(outside, "artifact.txt")]) {
      expect(await inspectArtifact({ project, target })).toMatchObject({
        ok: false, code: "INVALID_PATH", details: { effect: "none" },
      });
    }
    expect(await inspectArtifact({ project, target: "invalid.txt" })).toMatchObject({ ok: true, data: {
      state: "unreadable", target: "invalid.txt", issue: { code: "SOURCE_INVALID", file: "invalid.txt", severity: "block" },
    } });
    expect(await inspectArtifact({ project, target: "linked/artifact.txt" })).toMatchObject({
      ok: false, code: "INVALID_PATH", details: { effect: "none", issues: [{ file: "linked/artifact.txt" }] },
    });
    expect(fs.realpathSync(path.join(project.cwd, "linked"))).toBe(fs.realpathSync(outside));
    expect(treeDigest(project.cwd)).toEqual(before);
    expect(treeDigest(outside)).toEqual(outsideBefore);
  });

  it("reads matching migration originals and rejects missing or invalid sources without writes", { timeout: 180_000 }, async () => {
    await e3WithEnvironment(async () => {
      const { root, project } = await e2LegacyMigrationFixture();
      const selected = "tsconfig.json";
      const original = Buffer.from('{"compilerOptions":{"strict":true,"target":"ES2022"},"include":["src/**/*.ts"]}\r\n');
      const working = Buffer.from('{"compilerOptions":{"strict":false}}\n');
      const selectedPath = path.join(project.cwd, selected);
      git(root.cwd, ["config", "core.autocrlf", "false"]);
      fs.writeFileSync(selectedPath, original);
      gitCommitAll(root.cwd, "existing unowned build configuration");
      const hostCommit = git(root.cwd, ["rev-parse", "HEAD"]);
      const preflight = e3Data(await readMigrationPreflight({ project }), "unowned preflight");
      const opening = e3Data(await openVersion({ project, version: e3VERSION,
        migration: { protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint },
      }), "open the bound migration source");
      expect(opening.version).toBe(e3VERSION);
      const input = { project, version: opening.version, path: selected };
      const generationDir = path.join(project.metaRoot, "generation", opening.version);
      const originalsIndex = path.join(generationDir, "originals.json");
      const before = managedSnapshot(root);
      const source = e3Data(await readMigrationArtifactSource(input), "selected actual file");
      expect(source.path).toBe(selected);
      expect(source.originalBytesMatch).toBe(true);
      expect(Buffer.from(source.original.bytes)).toEqual(original);
      expect(source.original.sha256).toBe(e3Sha256(original));
      expect(source.hostCommit).toBe(hostCommit);
      expect(source.baselineFingerprint).toBe(preflight.baselineFingerprint);
      expect(source.originFingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(source.original.mode).toBe(fs.statSync(selectedPath).mode & 0o777);
      expect(source.current).toEqual({ target: selected, ...source.original });
      expect(fs.readFileSync(selectedPath)).toEqual(original);
      expect(fs.existsSync(originalsIndex)).toBe(false);
      expect(managedSnapshot(root)).toEqual(before);

      const planned = e3Data(await planOriginals(project, opening.version, [{
        target: selected, owner: "[TDD]-config", tdd: "tdd/[TDD]-config.md",
      }]), "plan the first original from the bound commit");
      const savedOriginal = planned.originals.entries.find((entry) => entry.target === selected);
      expect(savedOriginal).toMatchObject({ state: "git", commit: hostCommit, sha256: source.original.sha256 });
      if (savedOriginal?.state !== "git") throw new Error("Expected a Git original for the selected path");

      fs.writeFileSync(selectedPath, working);
      const changed = managedSnapshot(root);
      expect(await readMigrationArtifactSource(input)).toMatchObject({
        ok: false, code: "SOURCE_MISSING", details: { effect: "none", issues: [{ file: selected }] },
      });
      expect(fs.readFileSync(selectedPath)).toEqual(working);
      expect(await readMigrationArtifactSource({ ...input, path: "scratch.bin" })).toMatchObject({
        ok: false, code: "SOURCE_INVALID", details: { effect: "none", issues: [{ file: "scratch.bin" }] },
      });
      expect(managedSnapshot(root)).toEqual(changed);

      e3Data(await commitWriteSet({ writeSet: planned.writes }), "save the first original reference");
      const registered = managedSnapshot(root);
      const restored = e3Data(await readMigrationArtifactSource(input), "read the registered Git original");
      expect(restored).toEqual({
        ...source,
        original: { ...source.original, bytes: expect.any(Uint8Array) },
        originalBytesMatch: false,
        current: {
          state: "loaded", target: selected, bytes: new Uint8Array(working),
          sha256: e3Sha256(working), mode: fs.statSync(selectedPath).mode & 0o777,
        },
      });
      expect(Buffer.from(restored.original.bytes)).toEqual(original);
      expect(fs.readFileSync(selectedPath)).toEqual(working);
      expect(managedSnapshot(root)).toEqual(registered);

      const originalIndexBytes = fs.readFileSync(originalsIndex);
      fs.writeFileSync(originalsIndex, JSON.stringify({
        ...planned.originals, entries: [{ ...savedOriginal, blob: hostCommit }],
      }));
      const badReference = managedSnapshot(root);
      expect(await readMigrationArtifactSource(input)).toMatchObject({
        ok: false, code: "SOURCE_INVALID", details: { effect: "none", issues: [{ file: selected }] },
      });
      expect(fs.readFileSync(selectedPath)).toEqual(working);
      expect(managedSnapshot(root)).toEqual(badReference);
      fs.writeFileSync(originalsIndex, originalIndexBytes);

      const catalogPath = path.join(generationDir, "migration-sources.json");
      const savedCatalog = fs.readFileSync(catalogPath);
      fs.unlinkSync(catalogPath);
      const missing = managedSnapshot(root);
      expect(await readMigrationArtifactSource(input)).toMatchObject({
        ok: false, code: "SOURCE_MISSING", details: { effect: "none", issues: [{ file: expect.stringMatching(/\/migration-sources\.json$/) }] },
      });
      expect(managedSnapshot(root)).toEqual(missing);

      const conflicting = JSON.parse(savedCatalog.toString("utf8"));
      const selectedEntry = conflicting.entries.find((entry: { path: string }) => entry.path === selected);
      if (selectedEntry === undefined) throw new Error("Expected the original catalog entry");
      selectedEntry.sha256 = e3Sha256("conflicting catalog digest");
      fs.writeFileSync(catalogPath, JSON.stringify(conflicting));
      const damaged = managedSnapshot(root);
      expect(await readMigrationArtifactSource(input)).toMatchObject({
        ok: false, code: "SOURCE_INVALID", details: { effect: "none", issues: [{ file: expect.stringMatching(/\/migration-sources\.json$/) }] },
      });
      expect(managedSnapshot(root)).toEqual(damaged);
    });
  });
});
