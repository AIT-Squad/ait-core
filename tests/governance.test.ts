import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import childProcess, { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import { executeOperation } from "../src/api/operations.js";
import { dispatch } from "../src/cli/dispatcher.js";
import { configureAcceptance, readAcceptanceView, verifyAcceptance } from "../src/evidence/acceptance.js";
import * as interfaceReviewFacts from "../src/evidence/interface-review.js";
import {
  encodeIndexedGraph,
  hashSnapshot,
  materializeSpecStorage,
  VersionMetaSchema,
  type Specs,
} from "../src/doc-model/schemas.js";
import { readRecords } from "../src/evidence/registry.js";
import {
  buildInterfaceReviewContext,
  evaluateInterfaceReview,
  readInterfaceReviewRecords,
  type InterfaceReviewContext,
  type InterfaceReviewSubmission,
  type ReviewAnchor,
} from "../src/evidence/interface-review.js";
import { resolveProjectRoot, type ProjectRoot } from "../src/foundation/root.js";
import type * as Foundation from "../src/foundation/types.js";
import { encodeRecord, loadModel } from "../src/foundation/yaml.js";
import { IndexManager } from "../src/indexing/index-manager.js";
import { initProject } from "../src/init/init-manager.js";
import {
  checkArtifactScopeWrite, evaluateGovernance, evaluateLayerGovernance,
  governancePolicyFingerprint,
  type GovernanceFinding,
} from "../src/new-model/governance.js";
import * as discussionInput from "../src/new-model/codegen.js";
import { NewModelManager, type CreateOpts, type DocLayer } from "../src/new-model/model-manager.js";
import { validateSpec } from "../src/new-model/validator.js";
import type * as Protocol from "../src/protocol/types.js";
import { combinedView, emptySpecState, SpecGraphStore } from "../src/specgraph/graph-model.js";
import { resolveArtifact } from "../src/specgraph/model.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import * as specQueries from "../src/specgraph/queries.js";
import { applyFileSets } from "../src/transactions/mutations.js";
import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";
import { mergeVersion, versionMerge } from "../src/versioning/merge-engine.js";
import { openVersion, VersionManager } from "../src/versioning/version-manager.js";
import {
  applyLayerDecision,
  confirmLayer,
  readPendingLayerImpacts,
  reopenLayer,
  reviewLayer,
  type Applied,
  type ApplyLayerDecisionInput,
  type Discussion,
  type SpecScope,
} from "../src/new-model/model-manager.js";
import {
  confirmVersion, evaluateFinalVersion, readLayerConfirmations, readLayerLifecycleState, readLayerSource, readLayerWorkingState,
  readVersionHistory, readVersionSnapshot, type LayerWorkingState,
} from "../src/versioning/version-manager.js";

const PRD = "[PRD]-governance-fixture";
const FSD = "[FSD]-governance-fixture";
const REQUIREMENT = `${PRD}:behavior`;
const ALTERNATE = `${PRD}:alternate`;
const CORE = `${FSD}:core`;
const OTHER = `${FSD}:other`;
const TEST = `${FSD}:TEST`;
const CHECK = `${FSD}:CHECK`;
const IMPL = "[TDD]-implementation";
const TEST_TDD = "[TDD]-acceptance";
const temporaryRoots = new Set<string>();
const inheritedGitPaths = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE",
  "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE",
];

type Policy = Record<string, unknown>;
type Snapshot = Record<string, string>;
interface Target { id: string; parent: string; file: string }
interface Fixture {
  cwd: string;
  root: ProjectRoot;
  model: NewModelManager;
  versions: VersionManager;
  version: string;
}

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

async function unchanged<T>(fixture: Fixture, action: () => T | Promise<T>): Promise<T> {
  const before = treeSnapshot(fixture.cwd);
  try {
    return await action();
  } finally {
    expect(treeSnapshot(fixture.cwd)).toEqual(before);
  }
}

async function failsUnchanged(fixture: Fixture, action: () => unknown | Promise<unknown>, code: string): Promise<Error> {
  const result = await unchanged(fixture, async () => {
    try {
      await action();
      return undefined;
    } catch (error) {
      return error;
    }
  });
  expect(result).toBeInstanceOf(Error);
  expect(result).toMatchObject({ code });
  return result as Error;
}

function writeFile(fixture: Fixture, relative: string, content = "export const value = 1;\n"): void {
  const filename = path.resolve(fixture.cwd, relative);
  const within = path.relative(fixture.cwd, filename);
  if (within.startsWith("..") || path.isAbsolute(within)) throw new Error("fixture path escaped");
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, content);
}

function policy(fixture: Fixture, value: Policy): void {
  fs.writeFileSync(path.join(fixture.root.meta, "config.yaml"), stringifyYaml(value));
}

function chunk(id: string, body: string): string {
  return `<!-- @id:${id} -->\n## ${id}\n\n${body}\n`;
}

function tdd(id: string, target: string): string {
  return chunk(id, `\`\`\`yaml\ntarget_file: ${JSON.stringify(target)}\n\`\`\`\n`);
}

function prd(): string {
  const requirement = (id: string) => chunk(id,
    "**用户故事:** 作为维护者，我希望真实规格门禁生效，以便发现治理缺陷。\n\n" +
    "#### 验收标准\n1. WHEN 检查制品 THEN 系统 SHALL 返回可定位的治理结果。\n");
  return chunk(PRD, "治理回归的产品范围。") + requirement(REQUIREMENT) + requirement(ALTERNATE);
}

function fsd(core = `实现 ${REQUIREMENT}。`, other = "独立的辅助功能。", acceptance = "验收入口。"): string {
  return chunk(FSD, `治理功能树；根正文可提及 ${ALTERNATE}。`) +
    chunk(CORE, `${core}\n\n\`\`\`yaml\nderives: [${JSON.stringify(REQUIREMENT)}]\n\`\`\`\n`) +
    chunk(OTHER, other) + chunk(TEST, acceptance) + chunk(CHECK, acceptance);
}

async function create(
  fixture: Fixture, layer: DocLayer, id: string, content: string,
  options: Omit<CreateOpts, "content" | "contextToken" | "skipContext"> = {},
): Promise<void> {
  const discussion = await unchanged(fixture, () => fixture.model.createDocument(layer, id, options));
  expect(discussion.mode).toBe("discussion-context");
  if (discussion.mode !== "discussion-context") throw new Error("discussion context missing");
  const written = await fixture.model.createDocument(layer, id, {
    ...options, content, contextToken: discussion.context_token,
  });
  expect(written.mode).toBe("written");
}

function emptyFixture(): Fixture {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ait-governance-"));
  temporaryRoots.add(cwd);
  git(cwd, "init", "--quiet");
  // The historical Python-shaped initializer supplies the legacy CLI graph.
  initProject(cwd, { name: "governance-fixture" });
  const root = resolveProjectRoot(cwd);
  git(cwd, "add", "-A");
  git(cwd, "commit", "--quiet", "-m", "fixture host baseline");
  git(root.root, "add", "-A");
  git(root.root, "commit", "--quiet", "-m", "fixture specification baseline");
  return { cwd, root, model: new NewModelManager(root), versions: new VersionManager(root), version: "v1.0" };
}

async function fixture(options: { config?: Policy; targets?: Target[]; artifacts?: boolean; fsdContent?: string } = {}): Promise<Fixture> {
  const f = emptyFixture();
  policy(f, options.config ?? {});
  f.versions.versionCreate(f.version);
  await create(f, "prd", PRD, prd(), { action: "modify" });
  f.model.confirmLayer("prd");
  await create(f, "fsd", FSD, options.fsdContent ?? fsd(), { parent: PRD, action: "modify" });
  f.model.confirmLayer("fsd");
  const targets = options.targets ?? [{ id: IMPL, parent: CORE, file: "src/main.ts" }];
  for (const target of targets) {
    await create(f, "tdd", target.id, tdd(target.id, target.file), { parent: target.parent });
    if (options.artifacts !== false) {
      writeFile(f, target.file);
      git(f.cwd, "add", "--", target.file);
    }
  }
  if (targets.length > 0) f.model.confirmLayer("tdd");
  return f;
}

async function mergeBaseline(f: Fixture): Promise<void> {
  expect((await f.versions.versionConfirm(f.version)).passed).toBe(true);
  expect((await versionMerge(f.root, f.version)).git).toBe("committed");
}

async function nextVersion(f: Fixture, fsdContent = chunk(FSD, "只更新根说明，省略既有 split。")): Promise<void> {
  f.version = "v2.0";
  f.versions.versionCreate(f.version);
  await create(f, "prd", PRD, chunk(PRD, "只更新产品说明，省略既有需求。"), { action: "modify" });
  f.model.confirmLayer("prd");
  await create(f, "fsd", FSD, fsdContent, { action: "modify" });
  f.model.confirmLayer("fsd");
}

async function diagnostic(f: Fixture, explicit = true) {
  const previous = process.cwd();
  process.chdir(f.cwd);
  try {
    return await dispatch(["specgraph", "validate-new-model", ...(explicit ? ["--version", f.version] : [])]);
  } finally {
    process.chdir(previous);
  }
}

function meta(f: Fixture) {
  return loadModel(path.join(f.root.meta, "versions", `${f.version}.yaml`), VersionMetaSchema);
}

function expectLocation(error: Error, findings: GovernanceFinding[]): void {
  for (const finding of findings) {
    for (const value of [finding.code, finding.chunkId, finding.file, finding.targetFile]) {
      if (value !== undefined) expect(error.message).toContain(value);
    }
  }
}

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

describe("target_file_existence against real effective specifications", () => {
  it.each([undefined, "warn", "block"] as const)("reports a missing artifact with enforcement %s", async (enforcement) => {
    const f = await fixture({ artifacts: false, config: enforcement === undefined ? {} : { target_file_existence: { enforcement } } });
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    expect(report.target_file_missing).toEqual([expect.objectContaining({
      code: "TDD_TARGET_FILE_MISSING", chunkId: IMPL,
      file: `tdd/${IMPL}`, targetFile: "src/main.ts", enforcement: enforcement ?? "warn",
    })]);
    expect(report.violations).toEqual(enforcement === "block" ? report.target_file_missing : []);
    expect(report.warnings).toEqual(enforcement === "block" ? [] : report.target_file_missing);
    if (enforcement === "block") {
      const error = await failsUnchanged(f, () => f.versions.versionConfirm(f.version), "INVARIANT_VIOLATION");
      expectLocation(error, report.violations);
    } else expect((await f.versions.versionConfirm(f.version)).warnings).toEqual(report.warnings);
  }, 30_000);

  it("treats directories and ENOTDIR targets as missing files with their TDD location", async () => {
    const f = await fixture({ artifacts: false, targets: [
      { id: IMPL, parent: CORE, file: "src/directory.ts" },
      { id: "[TDD]-nested", parent: OTHER, file: "src/plain/child.ts" },
    ] });
    fs.mkdirSync(path.join(f.cwd, "src", "directory.ts"), { recursive: true });
    writeFile(f, "src/plain", "not a directory");
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    expect(report.target_file_missing.map((item) => [item.chunkId, item.targetFile])).toEqual([
      [IMPL, "src/directory.ts"], ["[TDD]-nested", "src/plain/child.ts"],
    ]);
    expect(report.target_file_missing.every((item) => item.file?.startsWith("tdd/") && item.enforcement === "warn")).toBe(true);
  });

  it("preserves spaces, Unicode, and the actual filesystem case of declared targets", async () => {
    const f = await fixture({ targets: [{ id: IMPL, parent: CORE, file: "src/MiXeD 资料.ts" }] });
    expect((await unchanged(f, () => evaluateGovernance(f.root, f.version))).target_file_missing).toEqual([]);
    const other = await fixture({ artifacts: false, targets: [{ id: IMPL, parent: CORE, file: "src/mixed 资料.ts" }] });
    writeFile(other, "src/MiXeD 资料.ts");
    const report = await unchanged(other, () => evaluateGovernance(other.root, other.version));
    expect(report.target_file_missing.map((item) => item.targetFile)).toEqual(process.platform === "win32" ? [] : ["src/mixed 资料.ts"]);
  }, 30_000);

  it("does not convert a real stat IO failure into a missing-file warning", async () => {
    const f = await fixture();
    const target = path.join(f.cwd, "src", "main.ts");
    const original = fs.statSync;
    vi.spyOn(fs, "statSync").mockImplementation(((filename, ...args) => {
      if (String(filename) === target) throw Object.assign(new Error("fixture access denied"), { code: "EACCES" });
      return Reflect.apply(original, fs, [filename, ...args]);
    }) as typeof fs.statSync);
    const error = await failsUnchanged(f, () => evaluateGovernance(f.root, f.version), "GOVERNANCE_IO_ERROR");
    expect(error.message).toContain("src/main.ts");
    expect(error.message).toContain("access denied");
  });

  it("checks an unchanged baseline TDD in a documentation-only version", async () => {
    const f = await fixture({ config: { target_file_existence: { enforcement: "block" } } });
    await mergeBaseline(f);
    await nextVersion(f);
    expect(new IndexManager(f.root).queryVersion(f.version, IMPL)).toBeNull();
    fs.unlinkSync(path.join(f.cwd, "src", "main.ts"));
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    expect(report.violations).toEqual([expect.objectContaining({ code: "TDD_TARGET_FILE_MISSING", chunkId: IMPL, file: `tdd/${IMPL}`, targetFile: "src/main.ts", enforcement: "block" })]);
    expectLocation(await failsUnchanged(f, () => f.versions.versionConfirm(f.version), "INVARIANT_VIOLATION"), report.violations);
  }, 30_000);

  it.each(["missing file", "missing chunk", "parse error"])("never falls back to baseline after a version %s", async (fault) => {
    const f = await fixture();
    await mergeBaseline(f);
    await nextVersion(f);
    await create(f, "tdd", IMPL, tdd(IMPL, "src/new.ts"), { action: "modify" });
    f.model.confirmLayer("tdd");
    writeFile(f, "src/new.ts");
    const source = path.join(f.root.root, "versions", f.version, "tdd", `${IMPL}.md`);
    expect(fs.existsSync(path.join(f.root.docs, "tdd", `${IMPL}.md`))).toBe(true);
    if (fault === "missing file") fs.unlinkSync(source);
    else if (fault === "missing chunk") fs.writeFileSync(source, tdd("[TDD]-different", "src/new.ts"));
    else fs.appendFileSync(source, `\n${tdd(IMPL, "src/new.ts")}`);
    const error = await failsUnchanged(f, () => evaluateGovernance(f.root, f.version), fault === "parse error" ? "CHUNK_PARSE_ERROR" : "GOVERNANCE_SOURCE_MISSING");
    expect(error.message).toContain(IMPL);
    if (fault === "parse error") {
      expect(error).toMatchObject({ file: `versions/${f.version}/tdd/${IMPL}.md`, line: expect.any(Number) });
      expect((error as Error & { line: number }).line).toBeGreaterThan(0);
    } else expect(error.message).toContain(f.version);
  }, 30_000);

  it("fails explicitly for an absent version and a missing version index", async () => {
    const f = await fixture();
    await failsUnchanged(f, () => evaluateGovernance(f.root, "v9.9"), "VERSION_NOT_FOUND");
    fs.unlinkSync(path.join(f.root.meta, `chunks-index-${f.version}.yaml`));
    await unchanged(f, () => expect(() => evaluateGovernance(f.root, f.version)).toThrow());
  });
});

describe("artifact_scopes use real tracked files and exact exemptions", () => {
  it("ignores untracked caches, honors exact normalized exemptions, and respects directory boundaries", async () => {
    const f = await fixture({
      config: { artifact_scopes: { "tests/": {
        parent_suffix: ":TEST", enforcement: "block", exempt_paths: ["./tests/nested/../exempt.ts"],
      } } },
      targets: [{ id: TEST_TDD, parent: TEST, file: "tests/owned.ts" }],
    });
    const tracked = ["tests/orphan.ts", "tests/exempt.ts", "tests/exempt.ts.backup", "tests-other/adjacent.ts", "tests/retired.ts"];
    for (const file of [...tracked, "tests/cache/untracked.ts"]) writeFile(f, file);
    git(f.cwd, "add", "--", ...tracked);
    fs.unlinkSync(path.join(f.cwd, "tests", "retired.ts"));
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    expect(report.warnings).toEqual([]);
    expect(report.violations).toEqual([
      expect.objectContaining({ code: "UNCOVERED_ARTIFACT", file: "tests/exempt.ts.backup", targetFile: "tests/exempt.ts.backup", enforcement: "block" }),
      expect.objectContaining({ code: "UNCOVERED_ARTIFACT", file: "tests/orphan.ts", targetFile: "tests/orphan.ts", enforcement: "block" }),
    ]);
  });

  it("reports configured acceptance suffixes with independent strengths and exact split exemptions", async () => {
    const f = await fixture({ targets: [], config: { artifact_scopes: {
      "tests/": { parent_suffix: ":TEST", exempt_test_splits: [`${TEST}_other`] },
      "checks/": { parent_suffix: ":CHECK", enforcement: "block", exempt_test_splits: [`${CHECK}_other`] },
    } } });
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    expect(report.warnings).toEqual([expect.objectContaining({ code: "TEST_SPLIT_UNCOVERED", chunkId: TEST, file: `fsd/${FSD}`, enforcement: "warn" })]);
    expect(report.violations).toEqual([expect.objectContaining({ code: "TEST_SPLIT_UNCOVERED", chunkId: CHECK, file: `fsd/${FSD}`, enforcement: "block" })]);
    policy(f, { artifact_scopes: {
      "tests/": { parent_suffix: ":TEST", exempt_test_splits: [TEST] },
      "checks/": { parent_suffix: ":CHECK", enforcement: "block", exempt_test_splits: [CHECK] },
    } });
    expect(await unchanged(f, () => evaluateGovernance(f.root, f.version))).toEqual({ violations: [], warnings: [], target_file_missing: [], derives_residue: [] });
  });

  it("deduplicates the same uncovered acceptance split with block taking precedence", async () => {
    const f = await fixture({ targets: [], config: { artifact_scopes: {
      "tests/": { parent_suffix: ":TEST", enforcement: "warn" },
      "specs/": { parent_suffix: ":TEST", enforcement: "block" },
    } } });
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    expect(report.warnings).toEqual([]);
    expect(report.violations).toEqual([expect.objectContaining({ code: "TEST_SPLIT_UNCOVERED", chunkId: TEST, enforcement: "block" })]);
  });

  it("fails when configured coverage cannot enumerate the host Git repository", async () => {
    const f = await fixture({ config: { artifact_scopes: { "tests/": { parent_suffix: ":TEST" } } } });
    fs.renameSync(path.join(f.cwd, ".git"), path.join(f.cwd, ".host-git-disabled"));
    const error = await failsUnchanged(f, () => evaluateGovernance(f.root, f.version), "GOVERNANCE_IO_ERROR");
    expect(error.message).toContain("Git");
  });

  it("requires no Git command when no scopes are configured", async () => {
    const f = await fixture();
    fs.renameSync(path.join(f.cwd, ".git"), path.join(f.cwd, ".host-git-disabled"));
    const spawn = vi.spyOn(childProcess, "spawnSync");
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    expect(report.violations).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("fails on tracked-artifact IO errors instead of treating the scope as empty", async () => {
    const f = await fixture({ config: { artifact_scopes: { "tests/": { parent_suffix: ":TEST", exempt_test_splits: [TEST] } } } });
    writeFile(f, "tests/unowned.ts");
    git(f.cwd, "add", "--", "tests/unowned.ts");
    const target = path.join(f.cwd, "tests", "unowned.ts");
    const original = fs.statSync;
    vi.spyOn(fs, "statSync").mockImplementation(((filename, ...args) => {
      if (String(filename) === target) throw Object.assign(new Error("tracked IO failure"), { code: "EIO" });
      return Reflect.apply(original, fs, [filename, ...args]);
    }) as typeof fs.statSync);
    const error = await failsUnchanged(f, () => evaluateGovernance(f.root, f.version), "GOVERNANCE_IO_ERROR");
    expect(error.message).toContain("tests/unowned.ts");
  });
});

describe("the production TDD create path enforces both directions before writing", () => {
  it("creates an absent target under the right parent and defers existence blocking to confirm", async () => {
    const f = await fixture({ targets: [], config: {
      artifact_scopes: { "tests/": { parent_suffix: ":TEST", enforcement: "block" } },
      target_file_existence: { enforcement: "block" },
    } });
    await unchanged(f, () => checkArtifactScopeWrite(f.root, TEST_TDD, "tests/new.ts", TEST));
    await create(f, "tdd", TEST_TDD, tdd(TEST_TDD, "tests/new.ts"), { parent: TEST });
    expect(fs.existsSync(path.join(f.cwd, "tests", "new.ts"))).toBe(false);
    expect(new IndexManager(f.root).queryVersion(f.version, TEST_TDD)).not.toBeNull();
    expect(combinedView(f.root, f.version).edgesTo(TEST_TDD, "details").map((edge) => edge.src)).toEqual([TEST]);
    f.model.confirmLayer("tdd");
    const error = await failsUnchanged(f, () => f.versions.versionConfirm(f.version), "INVARIANT_VIOLATION");
    expect(error.message).toContain("TDD_TARGET_FILE_MISSING");
    expect(error.message).toContain("tests/new.ts");
  });

  it.each([
    ["tests/wrong.ts", CORE, "TEST_SCOPE_PARENT_MISMATCH"],
    ["src/reverse.ts", TEST, "TEST_SCOPE_PARENT_MISMATCH"],
    ["tests-other/neighbor.ts", TEST, "TEST_SCOPE_PARENT_MISMATCH"],
    ["tests/../src/escape.ts", TEST, "TARGET_FILE_SCOPE_ESCAPE"],
    ["tests\\..\\src\\escape.ts", TEST, "TARGET_FILE_SCOPE_ESCAPE"],
    ["tests/../../outside.ts", TEST, "TARGET_FILE_SCOPE_ESCAPE"],
  ])("rejects target %s with parent %s without changing any bytes", async (target, parent, code) => {
    const f = await fixture({ targets: [], config: { artifact_scopes: {
      "tests/": { parent_suffix: ":TEST", enforcement: "warn", exempt_paths: ["tests/wrong.ts"], exempt_test_splits: [TEST] },
    } } });
    const options = { parent: parent! };
    const context = await unchanged(f, () => f.model.createDocument("tdd", TEST_TDD, options));
    if (context.mode !== "discussion-context") throw new Error("context missing");
    await failsUnchanged(f, () => f.model.createDocument("tdd", TEST_TDD, {
      ...options, content: tdd(TEST_TDD, target!), contextToken: context.context_token,
    }), code!);
  });

  it("allows adjacent unmanaged directories under ordinary parents", async () => {
    const f = await fixture({ targets: [], config: { artifact_scopes: { "tests/": { parent_suffix: ":TEST" } } } });
    await create(f, "tdd", IMPL, tdd(IMPL, "tests-other/main.ts"), { parent: CORE });
    expect(new IndexManager(f.root).queryVersion(f.version, IMPL)).not.toBeNull();
  });

  it("uses the union of scopes sharing a suffix and supports a custom acceptance suffix", async () => {
    const f = await fixture({ targets: [], config: { artifact_scopes: {
      "tests/": { parent_suffix: ":TEST" },
      "specs/": { parent_suffix: ":TEST" },
      "checks/": { parent_suffix: ":CHECK" },
    } } });
    for (const [id, parent, target] of [
      ["[TDD]-first", TEST, "tests/./nested/../first.ts"],
      ["[TDD]-second", TEST, "specs/second.ts"],
      ["[TDD]-custom", CHECK, "checks/custom.ts"],
    ]) await create(f, "tdd", id!, tdd(id!, target!), { parent: parent! });
    f.model.confirmLayer("tdd");
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    expect(report.violations).toEqual([]);
    expect(report.warnings.map((item) => item.code)).toEqual(["TDD_TARGET_FILE_MISSING", "TDD_TARGET_FILE_MISSING", "TDD_TARGET_FILE_MISSING"]);
  });

  it.each(["parent", "target"])("diagnoses an existing TDD whose %s was damaged outside the manager", async (damage) => {
    const f = await fixture();
    policy(f, { artifact_scopes: { "tests/": { parent_suffix: ":TEST", enforcement: "warn" } } });
    if (damage === "parent") {
      const store = new SpecGraphStore(f.root);
      const graph = store.load(f.version);
      const edge = graph.edges.find((item) => item.rel === "details" && item.dst.endsWith(`:${IMPL}`));
      expect(edge).toBeDefined();
      edge!.src = edge!.src.replace(/:core$/, ":TEST");
      store.save(f.version, graph);
    } else fs.writeFileSync(path.join(f.root.root, "versions", f.version, "tdd", `${IMPL}.md`), tdd(IMPL, "tests/damaged.ts"));
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    expect(report.violations).toEqual([expect.objectContaining({
      code: "TEST_SCOPE_PARENT_MISMATCH", chunkId: IMPL, file: `tdd/${IMPL}`,
      targetFile: damage === "parent" ? "src/main.ts" : "tests/damaged.ts", enforcement: "block",
    })]);
  });
});

describe("derives_residue scans effective functional split bodies", () => {
  it.each([undefined, "warn", "block"] as const)("keeps missing mappings and severity %s while ignoring roots and acceptance splits", async (enforcement) => {
    const f = await fixture({
      config: {
        artifact_scopes: { "checks/": { parent_suffix: ":CHECK", exempt_test_splits: [CHECK] } },
        ...(enforcement === undefined ? {} : { derives_residue: { enforcement } }),
      },
      fsdContent: fsd(`实现 ${REQUIREMENT}；同时声称 ${ALTERNATE} 和 ${ALTERNATE}。`, "普通辅助功能。", `验收 ${ALTERNATE}。`),
    });
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    expect(report.derives_residue).toEqual([expect.objectContaining({ code: "DERIVES_RESIDUE", chunkId: CORE, file: `fsd/${FSD}`, enforcement: enforcement ?? "warn" })]);
    expect(report.derives_residue[0]!.message).toContain(ALTERNATE);
    expect(report.derives_residue[0]!.message).not.toContain(REQUIREMENT);
    expect(report.violations).toEqual(enforcement === "block" ? report.derives_residue : []);
    expect(report.warnings).toEqual(enforcement === "block" ? [] : report.derives_residue);
  });

  it("uses version replacements while inheriting omitted baseline splits", async () => {
    const f = await fixture({ fsdContent: fsd(`声称 ${ALTERNATE}。`, `也声称 ${ALTERNATE}。`) });
    await mergeBaseline(f);
    const baseline = await unchanged(f, () => evaluateGovernance(f.root));
    expect(baseline.derives_residue.map((item) => item.chunkId)).toEqual([CORE, OTHER]);
    await nextVersion(f, chunk(FSD, "更新根说明。") + chunk(CORE, "当前实现不再声称额外需求。"));
    const effective = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    expect(effective.derives_residue.map((item) => item.chunkId)).toEqual([OTHER]);
    expect(await unchanged(f, () => evaluateGovernance(f.root, "v1.0"))).toEqual(baseline);
  }, 30_000);
});

describe("governance policy compatibility and deterministic read-only results", () => {
  it("keeps missing and null defaults compatible and generation_receipts report independent", async () => {
    const f = emptyFixture();
    const initial = await unchanged(f, () => governancePolicyFingerprint(f.root));
    expect(initial).toMatch(/^[a-f0-9]{64}$/);
    policy(f, { artifact_scopes: null, target_file_existence: null, derives_residue: null });
    expect(await unchanged(f, () => governancePolicyFingerprint(f.root))).toBe(initial);
    policy(f, { generation_receipts: { enforcement: "report" }, unrelated_future_key: [1, 2, 3] });
    expect(await unchanged(f, () => governancePolicyFingerprint(f.root))).toBe(initial);
    expect(await unchanged(f, () => evaluateGovernance(f.root))).toEqual({ violations: [], warnings: [], target_file_missing: [], derives_residue: [] });
  });

  const badPolicies: [string, Policy][] = [
    ["scope array", { artifact_scopes: [] }],
    ["scope number", { artifact_scopes: 2 }],
    ["scope null entry", { artifact_scopes: { tests: null } }],
    ["scope array entry", { artifact_scopes: { tests: [] } }],
    ["missing suffix", { artifact_scopes: { tests: {} } }],
    ["non-colon suffix", { artifact_scopes: { tests: { parent_suffix: "TEST" } } }],
    ["empty suffix", { artifact_scopes: { tests: { parent_suffix: ":" } } }],
    ["scope report strength", { artifact_scopes: { tests: { parent_suffix: ":TEST", enforcement: "report" } } }],
    ["scope boolean strength", { artifact_scopes: { tests: { parent_suffix: ":TEST", enforcement: true } } }],
    ["path exemption string", { artifact_scopes: { tests: { parent_suffix: ":TEST", exempt_paths: "tests/a.ts" } } }],
    ["path exemption item", { artifact_scopes: { tests: { parent_suffix: ":TEST", exempt_paths: [3] } } }],
    ["split exemption string", { artifact_scopes: { tests: { parent_suffix: ":TEST", exempt_test_splits: TEST } } }],
    ["split exemption item", { artifact_scopes: { tests: { parent_suffix: ":TEST", exempt_test_splits: [null] } } }],
    ["empty prefix", { artifact_scopes: { "": { parent_suffix: ":TEST" } } }],
    ["absolute prefix", { artifact_scopes: { "/outside": { parent_suffix: ":TEST" } } }],
    ["drive prefix", { artifact_scopes: { "C:\\outside": { parent_suffix: ":TEST" } } }],
    ["UNC prefix", { artifact_scopes: { "//server/share": { parent_suffix: ":TEST" } } }],
    ["escaping prefix", { artifact_scopes: { "../outside": { parent_suffix: ":TEST" } } }],
    ["escaping exemption", { artifact_scopes: { tests: { parent_suffix: ":TEST", exempt_paths: ["../outside.ts"] } } }],
    ["absolute exemption", { artifact_scopes: { tests: { parent_suffix: ":TEST", exempt_paths: ["C:/outside.ts"] } } }],
    ["existence array", { target_file_existence: [] }],
    ["existence number", { target_file_existence: 1 }],
    ["existence report strength", { target_file_existence: { enforcement: "report" } }],
    ["residue array", { derives_residue: [] }],
    ["residue number", { derives_residue: 1 }],
    ["residue report strength", { derives_residue: { enforcement: "report" } }],
  ];
  it.each(badPolicies)("rejects %s as CONFIG_UNREADABLE without writing", async (_name, config) => {
    const f = emptyFixture();
    policy(f, config);
    await failsUnchanged(f, () => evaluateGovernance(f.root), "CONFIG_UNREADABLE");
    await failsUnchanged(f, () => governancePolicyFingerprint(f.root), "CONFIG_UNREADABLE");
    await failsUnchanged(f, () => checkArtifactScopeWrite(f.root, TEST_TDD, "tests/new.ts", TEST), "CONFIG_UNREADABLE");
  });

  it("rejects malformed YAML and invalid local policy overrides", async () => {
    const f = emptyFixture();
    fs.writeFileSync(path.join(f.root.meta, "config.yaml"), "artifact_scopes: [unterminated\n");
    await failsUnchanged(f, () => evaluateGovernance(f.root), "CONFIG_UNREADABLE");
    policy(f, { target_file_existence: { enforcement: "warn" } });
    fs.writeFileSync(path.join(f.root.meta, "config.local.yaml"), stringifyYaml({ target_file_existence: { enforcement: "report" } }));
    await failsUnchanged(f, () => evaluateGovernance(f.root), "CONFIG_UNREADABLE");
  });

  it("rejects invalid policy through real create and confirm entry points with zero writes", async () => {
    const f = await fixture({ targets: [] });
    const context = await unchanged(f, () => f.model.createDocument("tdd", IMPL, { parent: CORE }));
    if (context.mode !== "discussion-context") throw new Error("context missing");
    policy(f, { target_file_existence: { enforcement: "report" } });
    await failsUnchanged(f, () => f.model.createDocument("tdd", IMPL, {
      parent: CORE, content: tdd(IMPL, "src/main.ts"), contextToken: context.context_token,
    }), "CONFIG_UNREADABLE");
    await failsUnchanged(f, () => f.versions.versionConfirm(f.version), "CONFIG_UNREADABLE");
  });

  it("normalizes policy order, path spelling, null defaults, and exemption sets deterministically", async () => {
    const f = emptyFixture();
    policy(f, { artifact_scopes: {
      "./tests/nested/../": { parent_suffix: ":TEST", enforcement: null, exempt_paths: ["tests/b.ts", "tests/./a.ts", "tests/a.ts"], exempt_test_splits: [TEST, CHECK, TEST] },
      checks: { parent_suffix: ":CHECK", enforcement: "block", exempt_paths: null, exempt_test_splits: null },
    }, target_file_existence: null, derives_residue: {} });
    const fingerprint = await unchanged(f, () => governancePolicyFingerprint(f.root));
    policy(f, { derives_residue: { enforcement: "warn" }, target_file_existence: { enforcement: "warn" }, artifact_scopes: {
      "checks/": { parent_suffix: ":CHECK", enforcement: "block", exempt_test_splits: [], exempt_paths: [] },
      "tests/": { parent_suffix: ":TEST", enforcement: "warn", exempt_test_splits: [CHECK, TEST], exempt_paths: ["tests/a.ts", "tests/b.ts"] },
    } });
    expect(await unchanged(f, () => governancePolicyFingerprint(f.root))).toBe(fingerprint);
    expect(await unchanged(f, () => governancePolicyFingerprint(f.root))).toBe(fingerprint);
  });
});

describe("diagnostic, confirm, and merge consume the same governance facts", () => {
  async function warningFixture(): Promise<Fixture> {
    const f = await fixture({
      artifacts: false,
      config: { artifact_scopes: { "tests/": { parent_suffix: ":TEST", enforcement: "warn" } } },
      fsdContent: fsd(`声称 ${ALTERNATE}。`),
    });
    writeFile(f, "tests/unowned.ts");
    git(f.cwd, "add", "--", "tests/unowned.ts");
    return f;
  }

  it("returns matching warnings and locations from diagnostic with explicit and automatic versions", async () => {
    const f = await warningFixture();
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    expect(report.warnings.map((item) => item.code)).toEqual([
      "DERIVES_RESIDUE", "TDD_TARGET_FILE_MISSING", "TEST_SPLIT_UNCOVERED", "UNCOVERED_ARTIFACT",
    ]);
    for (const explicit of [true, false]) {
      const result = await unchanged(f, () => diagnostic(f, explicit));
      expect(result).toMatchObject({ ok: true, data: {
        passed: true, violations: [], policy_violations: report.violations,
        warnings: report.warnings, target_file_missing: report.target_file_missing,
        derives_residue: report.derives_residue,
      } });
    }
  });

  it("returns matching warnings from successful confirm and merge", async () => {
    const f = await warningFixture();
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    expect(await unchanged(f, () => evaluateGovernance(f.root, f.version))).toEqual(report);
    const keys = report.warnings.map((item) => [item.code, item.chunkId ?? "", item.file ?? "", item.targetFile ?? "", item.message].join("\0"));
    expect(keys).toEqual([...keys].sort());
    expect((await f.versions.versionConfirm(f.version)).warnings).toEqual(report.warnings);
    expect((await versionMerge(f.root, f.version)).warnings).toEqual(report.warnings);
  }, 30_000);

  it("keeps block diagnostic facts identical to the shared report without mutating the tree", async () => {
    const f = await fixture({ artifacts: false, config: {
      target_file_existence: { enforcement: "block" }, derives_residue: { enforcement: "block" },
      artifact_scopes: { "tests/": { parent_suffix: ":TEST", enforcement: "block" } },
    }, fsdContent: fsd(`声称 ${ALTERNATE}。`) });
    writeFile(f, "tests/unowned.ts");
    git(f.cwd, "add", "--", "tests/unowned.ts");
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    const result = await unchanged(f, () => diagnostic(f));
    expect(result).toMatchObject({ ok: true, data: {
      passed: true, violations: [], policy_violations: report.violations,
      warnings: report.warnings, target_file_missing: report.target_file_missing,
      derives_residue: report.derives_residue,
    } });
  });

  it("blocks confirm before source commits, metadata changes, or acceptance execution", async () => {
    const f = await fixture({ artifacts: false, config: {
      target_file_existence: { enforcement: "block" }, derives_residue: { enforcement: "block" },
      artifact_scopes: { "tests/": { parent_suffix: ":TEST", enforcement: "block" } },
      acceptance_command: `"${process.execPath}" ".acceptance-marker.cjs"`,
    }, fsdContent: fsd(`声称 ${ALTERNATE}。`) });
    writeFile(f, "tests/unowned.ts");
    writeFile(f, ".acceptance-marker.cjs", 'require("node:fs").writeFileSync("acceptance-ran", "unexpected");\n');
    git(f.cwd, "add", "--", "tests/unowned.ts");
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    const head = git(f.cwd, "rev-parse", "HEAD");
    expectLocation(await failsUnchanged(f, () => f.versions.versionConfirm(f.version), "INVARIANT_VIOLATION"), report.violations);
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(head);
    expect(meta(f).confirmed_plan).toBeNull();
    expect(fs.existsSync(path.join(f.cwd, "acceptance-ran"))).toBe(false);
  });

  it.each(["missing artifact", "uncovered artifact"])("rechecks %s after confirmation and blocks confirm and merge without writes", async (change) => {
    const f = await fixture({ config: {
      target_file_existence: { enforcement: "block" },
      artifact_scopes: { "tests/": { parent_suffix: ":TEST", enforcement: "block", exempt_test_splits: [TEST] } },
    } });
    await f.versions.versionConfirm(f.version);
    if (change === "missing artifact") fs.unlinkSync(path.join(f.cwd, "src", "main.ts"));
    else {
      writeFile(f, "tests/late.ts");
      git(f.cwd, "add", "--", "tests/late.ts");
    }
    const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
    expect(report.violations.map((item) => item.code)).toEqual([change === "missing artifact" ? "TDD_TARGET_FILE_MISSING" : "UNCOVERED_ARTIFACT"]);
    expectLocation(await failsUnchanged(f, () => f.versions.versionConfirm(f.version), "INVARIANT_VIOLATION"), report.violations);
    expectLocation(await failsUnchanged(f, () => versionMerge(f.root, f.version), change === "missing artifact" ? "CONFIRMATION_STALE" : "INVARIANT_VIOLATION"), report.violations);
  }, 30_000);

  it.each(["target policy", "derives policy", "path exemption", "split exemption"])("makes confirmation stale when %s changes after confirm", async (change) => {
    const baseScope = { parent_suffix: ":TEST", enforcement: "warn", exempt_test_splits: [TEST], exempt_paths: [] as string[] };
    const f = await fixture({ config: { artifact_scopes: { tests: baseScope } } });
    await f.versions.versionConfirm(f.version);
    const next: Policy = { artifact_scopes: { tests: baseScope } };
    if (change === "target policy") next.target_file_existence = { enforcement: "block" };
    else if (change === "derives policy") next.derives_residue = { enforcement: "block" };
    else if (change === "path exemption") next.artifact_scopes = { tests: { ...baseScope, exempt_paths: ["tests/retired.ts"] } };
    else next.artifact_scopes = { tests: { ...baseScope, exempt_test_splits: [TEST, `${FSD}:another_TEST`] } };
    policy(f, next);
    await failsUnchanged(f, () => versionMerge(f.root, f.version), "CONFIRMATION_STALE");
  }, 30_000);
});

// ---------------------------------------------------------------------------
// spec-evolution/1 E2 governance helper
//
// Build the producing version through the public lifecycle before opening its successor.
// The codec-only fixture below deliberately has no version lineage and exercises rejection.
// ---------------------------------------------------------------------------

const GOVERNANCE_E2_VERSION = "v1.0";
const GOVERNANCE_E2_BASELINE = "v0.9";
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

async function governanceE2InstallBaseline(
  fixture: GovernanceE2Fixture,
): Promise<Specs.MutationSnapshot> {
  const before = governanceE2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "baseline" },
  }), "read governance E2 baseline snapshot");
  const semantic = governanceE2Semantic(fixture.project, { kind: "baseline" });
  const materialized = governanceE2Data(materializeSpecStorage({
    before,
    after: semantic,
    history: before.history,
    profileState: before.profileState,
  }), "materialize governance E2 snapshot");
  await governanceE2CommitWrites({
    writeSets: [materialized.writes],
    label: "persist governance E2 baseline",
  });
  const reread = governanceE2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "baseline" },
  }), "re-read governance E2 baseline");
  expect(reread.semantic.revision).toBe(semantic.revision);
  return reread;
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
  const graph = governanceFlowGraph();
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

async function governanceE2Fixture(): Promise<GovernanceE2Fixture> {
  const fixture = await governanceE2CreateProject();
  const { project } = fixture;
  const parent = { ...fixture, version: GOVERNANCE_E2_BASELINE };
  governanceFlowInitializeRepositories(project);
  const design = await governanceE2ConfirmDesign(parent);
  await governanceFlowGenerate(parent, GOVERNANCE_E2_IMPL, GOVERNANCE_E2_IMPL_TARGET,
    'module.exports = async (input) => ({ accepted: input.trim().length > 0 });\n');
  await governanceFlowGenerate(parent, GOVERNANCE_E2_TESTS, GOVERNANCE_E2_TEST_TARGET, [
    'const assert = require("node:assert/strict");',
    'const govern = require("../src/governance-e2.cjs");',
    'async function main() {',
    '  switch (process.argv[2]) {',
    '    case "unit_governance_e2": assert.deepEqual(await govern("source"), { accepted: true }); break;',
    '    case "module_governance_e2": assert.deepEqual(await govern(" "), { accepted: false }); break;',
    '    case "quality_governance_e2": assert.equal(typeof govern, "function"); break;',
    '    default: assert.fail("unknown fixture run");',
    '  }',
    '}',
    'main().catch((error) => { console.error(error); process.exitCode = 1; });', '',
  ].join("\n"));
  const runs = design.testCoverage.flatMap((coverage) => coverage.requiredRuns.map(({ id }) => ({
    id, testChunkId: coverage.test,
    command: `"${process.execPath}" "${GOVERNANCE_E2_TEST_TARGET}" "${id}"`, after: [], timeoutMs: 10_000,
  })));
  const configured = governanceE2Data(await configureAcceptance({ project, command: runs[0]!.command,
    publicPlan: { protocol: "spec-evolution/1", version: parent.version, runs },
  }), "configure the producing version's real TEST runs");
  expect(configured.check.passed, JSON.stringify(configured.check.issues)).toBe(true);
  const confirmed = governanceE2Data(await confirmVersion({ project, version: parent.version, accepted: true }),
    "run the producing version's acceptance and bind its code");
  expect(confirmed.acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0 });
  const merged = governanceE2Data(await mergeVersion({ project, version: parent.version, accepted: true,
    confirmationToken: confirmed.confirmationToken,
  }), "merge the producing version and create its document tag");
  expect(merged.binding).toMatchObject({ version: parent.version, docsAnchor: parent.version, hostCommit: confirmed.binding.hostCommit });
  expect(git(path.dirname(project.docsRoot), "rev-parse", parent.version)).toBe(merged.binding.docsCommit);
  const opened = governanceE2Data(await openVersion({ project, version: fixture.version, title: "governance E2 fixture" }),
    "open governance E2 version from the actual merged parent");
  expect(opened).toMatchObject({ phase: "empty", basedOn: parent.version, binding: { codeBase: confirmed.binding.hostCommit } });
  return fixture;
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

async function governanceE2Gate(
  fixture: GovernanceE2Fixture,
  stage: Protocol.Layer,
  review?: InterfaceReviewSubmission,
): Protocol.AsyncResult<Protocol.CheckReport> {
  const current = governanceE2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "version", id: fixture.version },
  }), `read ${stage} governance source`);
  return evaluateLayerGovernance({
    project: fixture.project,
    version: fixture.version,
    stage,
    required: governanceE2Required(current.semantic, stage),
    pendingAllowed: true,
    ...(review === undefined ? {} : { review }),
  });
}

describe("quality_governance_tests", () => {
  it("collects both E2 groups without disabled modifiers", () => {
    const source = fs.readFileSync(new URL(import.meta.url), "utf8");
    expect(source).toContain('describe("quality_governance_tests"');
    expect(source).toContain('describe("unit_governance"');
    expect(source).toContain('describe("governance_current_impact_obligations"');
    for (const modifier of ["only", "skip", "todo"]) {
      expect(source).not.toContain(`.${modifier}(`);
      expect(source).not.toContain(`.${modifier}.`);
    }
  });

  it("rejects a populated codec baseline with no producing version without writing", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    const baseline = await governanceE2InstallBaseline(fixture);
    expect(baseline.semantic.documents).toHaveLength(4);
    const before = treeSnapshot(fixture.project.cwd);
    const failure = governanceE2Failure(await openVersion({ project: fixture.project, version: fixture.version }), "SOURCE_MISSING");
    expect(failure.error).toContain("The populated baseline has no document repository commit");
    expect(failure.details?.effect).toBe("none");
    expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
  });

  it("opens a complete codec-backed baseline from its real merge before validating it", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2Fixture();
    const current = governanceE2Data(await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "version", id: fixture.version },
    }), "read quality governance snapshot");
    expect(current.policy).toMatchObject({
      profile: "spec-evolution/1",
      strictCore: true,
      configuredPolicy: {
        generationReceipts: "report",
        targetFileExistence: "warn",
        derivesResidue: "warn",
      },
    });
    expect(current.storage.entries.filter((entry) => entry.key.role === "document" && entry.state === "loaded"))
      .toHaveLength(4);
    expect(current.history).toBeNull();
    const report = governanceE2Data(validateSpec({
      snapshot: current.semantic,
      validation: {
        stage: "tdd",
        required: governanceE2Required(current.semantic, "tdd"),
        pendingAllowed: false,
        policy: current.policy,
      },
    }), "validate quality governance snapshot");
    expect(report.passed, JSON.stringify(report.issues)).toBe(true);
    const before = treeSnapshot(fixture.project.cwd);
    const prd = governanceE2Data(await governanceE2Gate(fixture, "prd"), "run read-only PRD governance");
    expect(prd.passed, JSON.stringify(prd.issues)).toBe(true);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
  });
});

describe("unit_governance", () => {
  it("rejects malformed ordinary layer-gate inputs without reading project state", async () => {
    const cwd = governanceE2TemporaryRoot("ait-governance-input-");
    const project = { cwd, docsRoot: path.join(cwd, "project-docs", "docs"), metaRoot: path.join(cwd, "project-docs", ".meta") };
    fs.mkdirSync(project.docsRoot, { recursive: true });
    fs.mkdirSync(project.metaRoot, { recursive: true });
    fs.writeFileSync(path.join(cwd, "sentinel.bin"), Buffer.from([0, 255, 10, 13, 128]));
    const base = { project, version: GOVERNANCE_E2_VERSION, stage: "prd" as const, required: [GOVERNANCE_E2_PRD], pendingAllowed: true };
    const before = treeSnapshot(cwd);
    const inputs: unknown[] = [null, {},
      { ...base, required: [""] }, { ...base, required: [GOVERNANCE_E2_PRD, GOVERNANCE_E2_PRD] }];
    for (const input of inputs) {
      const result = await evaluateLayerGovernance(input as Parameters<typeof evaluateLayerGovernance>[0]);
      expect(result).toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
      expect(treeSnapshot(cwd)).toEqual(before);
    }
  });

  it("keeps ordinary layer-gate inputs and repeated reports compatible", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    await governanceE2OpenFirst(fixture);
    const current = governanceE2Data(await readMutationSnapshot({
      project: fixture.project, version: { kind: "version", id: fixture.version },
    }), "read ordinary layer-gate input source");
    const ordinary: Parameters<typeof evaluateLayerGovernance>[0] = {
      project: { ...fixture.project }, version: fixture.version, stage: "prd",
      required: governanceE2Required(current.semantic, "prd"), pendingAllowed: true,
    };
    const original = JSON.stringify(ordinary), before = treeSnapshot(fixture.project.cwd);
    const first = governanceE2Data(await evaluateLayerGovernance(ordinary), "ordinary layer-gate input");
    const second = governanceE2Data(await evaluateLayerGovernance(structuredClone(ordinary)), "equivalent ordinary layer-gate input");
    expect(first.passed, JSON.stringify(first.issues)).toBe(true);
    expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(second).toEqual(first);
    const emptyRequired = governanceE2Data(await evaluateLayerGovernance({ ...ordinary, required: [] }), "ordinary empty required array");
    expect(emptyRequired.passed, JSON.stringify(emptyRequired.issues)).toBe(true);
    expect(JSON.stringify(ordinary)).toBe(original);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
  });

  describe("dedicated providers", () => {
    let fixture: GovernanceE2Fixture;

    beforeEach(async () => {
      fixture = await governanceE2Fixture();
    }, 30_000);

    it("rejects codegen and final until their real generation and acceptance providers exist", { timeout: 15_000 }, async () => {
      const before = treeSnapshot(fixture.project.cwd);
      for (const stage of ["codegen", "final"] as const) {
        const result = await evaluateLayerGovernance({
          project: fixture.project,
          version: fixture.version,
          stage,
          required: [],
          pendingAllowed: false,
        } as unknown as Parameters<typeof evaluateLayerGovernance>[0]);
        const failure = governanceE2Failure(result, "USAGE_ERROR");
        expect(failure.error).toContain("dedicated providers");
        expect(failure.details?.effect).toBe("none");
        expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
      }
    });
  });

  it("keeps strict core violations blocking under legacy warn and report policy facts", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    await governanceE2OpenFirst(fixture);
    const current = governanceE2Data(await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "version", id: fixture.version },
    }), "read strict governance snapshot");
    expect(current.policy).toMatchObject({
      strictCore: true,
      configuredPolicy: {
        generationReceipts: "report",
        targetFileExistence: "warn",
        derivesResidue: "warn",
      },
    });
    const validation = governanceE2Data(validateSpec({
      snapshot: current.semantic,
      validation: {
        stage: "prd",
        required: ["[PRD]-missing_required"],
        pendingAllowed: true,
        policy: current.policy,
      },
    }), "validate strict required source");
    expect(validation.passed).toBe(false);
    expect(validation.issues).toContainEqual(expect.objectContaining({
      code: "REQUIRED_INVALID",
      severity: "block",
    }));
    const gate = governanceE2Data(await evaluateLayerGovernance({
      project: fixture.project,
      version: fixture.version,
      stage: "prd",
      required: ["[PRD]-missing_required"],
      pendingAllowed: true,
    }), "run strict required governance");
    expect(gate.passed).toBe(false);
    expect(gate.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "REQUIRED_INVALID", severity: "block" }),
    ]));
  });

  it("requires real review evidence, rejects a fresh blocked conclusion, and accepts a complete inline FSD review", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    await governanceE2OpenFirst(fixture);
    const context = await governanceE2ReviewContext(fixture);
    expect(context.targets.length).toBeGreaterThan(0);
    const before = treeSnapshot(fixture.project.cwd);
    const missing = governanceE2Data(await governanceE2Gate(fixture, "fsd"), "run missing-review FSD governance");
    expect(missing.passed).toBe(false);
    expect(missing.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "INTERFACE_REVIEW_REQUIRED", severity: "block", field: "interfaceReview" }),
    ]));
    const missingConfirmation = governanceE2Failure(await confirmLayer({
      project: fixture.project, layer: "fsd",
    }), "INTERFACE_REVIEW_REQUIRED");
    expect(missingConfirmation.details?.issues).toContainEqual(expect.objectContaining({
      code: "INTERFACE_REVIEW_RECORD_MISSING", field: "existing",
      chunk: GOVERNANCE_E2_RESPONSIBILITY, severity: "block",
    }));
    expect(missingConfirmation.details?.effect).toBe("none");

    const blocked = governanceE2Submission(context, true);
    const blockedGate = governanceE2Data(
      await governanceE2Gate(fixture, "fsd", blocked),
      "run blocked inline FSD governance",
    );
    expect(blockedGate.passed).toBe(false);
    expect(blockedGate.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "INTERFACE_REVIEW_CONCLUSION_BLOCKED", severity: "block" }),
    ]));

    const valid = governanceE2Submission(context);
    const inline = governanceE2Data(
      await governanceE2Gate(fixture, "fsd", valid),
      "run valid inline FSD governance",
    );
    expect(inline.passed, JSON.stringify(inline.issues)).toBe(true);
    expect(governanceE2Data(await readInterfaceReviewRecords({
      project: fixture.project,
      version: fixture.version,
    }), "verify inline review remains read-only").records).toEqual([]);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
  });

  it("reconfirms an unchanged reopened FSD through governance without replacing its invalidated review payload", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    const design = await governanceE2OpenFirst(fixture);
    const context = await governanceE2ReviewContext(fixture);
    expect(context.targets.map((target) => target.target_chunk)).toEqual([GOVERNANCE_E2_RESPONSIBILITY]);
    const review = governanceE2Submission(context);
    review.items[0]!.checks[0]!.rationale = "本轮核对完整接口的入参、原始错误与返回契约。";
    const reviewed = governanceE2Data(await confirmLayer({
      project: fixture.project, layer: "fsd", review,
    }), "confirm FSD with its actual complete interface review");
    expect(reviewed.phase).toBe("fsd-confirm");
    expect(reviewed.interfaceReview).toMatchObject({
      state: "valid", required_targets: [GOVERNANCE_E2_RESPONSIBILITY], valid_targets: [GOVERNANCE_E2_RESPONSIBILITY],
    });
    const beforeReopen = await governanceFlowSnapshot(fixture);
    const original = governanceE2Data(await readRecords({
      project: fixture.project, version: fixture.version, kind: "review",
    }), "read the original confirmed review ledger");
    const originalSubmission = original.records.find(({ id }) => id === review.mutationId);
    if (originalSubmission === undefined) throw new Error("Missing the original interface review submission");
    expect(original.activeIds).toContain(review.mutationId);
    expect(original.invalidations).toEqual([]);
    expect(originalSubmission.payloadHash).toBe(governanceE2Sha256(originalSubmission.payload));
    const saved = governanceE2Data(await readInterfaceReviewRecords({
      project: fixture.project, version: fixture.version,
    }), "read the original confirmed review projection");
    expect(saved.records).toHaveLength(1);

    const reopened = governanceE2Data(await reopenLayer({
      project: fixture.project, layer: "fsd",
    }), "reopen the reviewed FSD through the real lifecycle");
    expect(reopened.phase).toBe("fsd-creating");
    expect(reopened.invalidated.evidenceIds).toContain(review.mutationId);
    expect((await governanceFlowSnapshot(fixture)).semantic).toEqual(beforeReopen.semantic);
    const invalidated = governanceE2Data(await readRecords({
      project: fixture.project, version: fixture.version, kind: "review",
    }), "read the physical review invalidation after reopen");
    expect(invalidated.records).toEqual(original.records);
    expect(invalidated.activeIds).toEqual([]);
    expect(invalidated.invalidations).toEqual([expect.objectContaining({
      kind: "review", recordIds: expect.arrayContaining([review.mutationId]), reason: "Layer fsd was reopened.",
    })]);
    const reviewDirectory = path.dirname(governanceE2TargetPath(fixture, invalidated.index.path));
    const invalidatedReviewFiles = treeSnapshot(reviewDirectory);
    const openTree = treeSnapshot(fixture.project.cwd);
    expect(governanceE2Data(await readInterfaceReviewRecords({
      project: fixture.project, version: fixture.version,
    }), "plain read keeps the open phase physically inactive").records).toEqual([]);
    const blocked = governanceE2Data(await governanceE2Gate(fixture, "fsd", governanceE2Submission(context, true)),
      "a fresh blocked review still rejects unchanged reopened sources");
    expect(blocked.passed).toBe(false);
    expect(blocked.issues).toContainEqual(expect.objectContaining({
      code: "INTERFACE_REVIEW_CONCLUSION_BLOCKED", severity: "block",
    }));
    const gate = governanceE2Data(await governanceE2Gate(fixture, "fsd"),
      "governance qualifies the original review using its actual snapshot");
    expect(gate.passed, JSON.stringify(gate.issues)).toBe(true);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(openTree);

    const assemble = vi.spyOn(discussionInput, "prepareDiscussionInput");
    const impacts = vi.spyOn(specQueries, "queryImpact");
    const rebuildReview = vi.spyOn(interfaceReviewFacts, "buildInterfaceReviewContext");
    const reconfirmed = await (async () => {
      try {
        const confirmed = governanceE2Data(await confirmLayer({
          project: fixture.project, layer: "fsd",
        }), "reconfirm unchanged FSD without a replacement review submission");
        expect(assemble).not.toHaveBeenCalled();
        expect(impacts).not.toHaveBeenCalled();
        expect(rebuildReview).not.toHaveBeenCalled();
        return confirmed;
      } finally {
        assemble.mockRestore();
        impacts.mockRestore();
        rebuildReview.mockRestore();
      }
    })();
    expect(reconfirmed.phase).toBe("fsd-confirm");
    expect(reconfirmed.interfaceReview).toMatchObject({
      state: "valid", request_fingerprint: context.request_fingerprint,
      required_targets: [GOVERNANCE_E2_RESPONSIBILITY], valid_targets: [GOVERNANCE_E2_RESPONSIBILITY],
    });
    const confirmedTree = treeSnapshot(fixture.project.cwd);
    expect(governanceE2Data(await readInterfaceReviewRecords({
      project: fixture.project, version: fixture.version,
    }), "ordinary reads qualify the original review after FSD confirmation").records).toEqual(saved.records);
    const after = governanceE2Data(await readRecords({
      project: fixture.project, version: fixture.version, kind: "review",
    }), "read the unchanged payload and invalidation history after reconfirmation");
    expect(after.records.find(({ id }) => id === review.mutationId)).toEqual(originalSubmission);
    expect(after.records.filter(({ id }) => original.records.some((record) => record.id === id))).toEqual(original.records);
    expect(after.activeIds).not.toContain(review.mutationId);
    expect(after.invalidations).toEqual(invalidated.invalidations);
    const reviewFiles = treeSnapshot(reviewDirectory);
    for (const [file, bytes] of Object.entries(invalidatedReviewFiles)) {
      if (file !== path.basename(invalidated.index.path)) expect(reviewFiles[file]).toBe(bytes);
    }
    expect(treeSnapshot(fixture.project.cwd)).toEqual(confirmedTree);
    await governanceE2ApplyTdd(fixture, design);
    const tddTree = treeSnapshot(fixture.project.cwd);
    const tddGate = governanceE2Data(await governanceE2Gate(fixture, "tdd"), "TDD governance consumes the qualified original review");
    expect(tddGate.passed, JSON.stringify(tddGate.issues)).toBe(true);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(tddTree);
  });

  it("reads a real saved review for TDD, allows absent targets, and invalidates changed FSD review sources", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    const design = await governanceE2OpenFirst(fixture);
    const context = await governanceE2ReviewContext(fixture);
    expect(governanceE2Data(await confirmLayer({ project: fixture.project, layer: "fsd",
      review: governanceE2Submission(context),
    }), "persist current review through ordinary FSD confirmation").interfaceReview?.state).toBe("valid");
    await governanceE2ApplyTdd(fixture, design);
    const saved = governanceE2Data(await readInterfaceReviewRecords({
      project: fixture.project, version: fixture.version,
    }), "read saved review before design change");
    const evidence = governanceE2Data(await readRecords({
      project: fixture.project, version: fixture.version, kind: "review",
    }), "read original review evidence");

    const fsdGate = governanceE2Data(await governanceE2Gate(fixture, "fsd"), "run saved-review FSD governance");
    expect(fsdGate.passed, JSON.stringify(fsdGate.issues)).toBe(true);
    const tddGate = governanceE2Data(await governanceE2Gate(fixture, "tdd"), "run absent-target TDD governance");
    expect(tddGate.passed, JSON.stringify(tddGate.issues)).toBe(true);
    expect(fs.existsSync(governanceE2TargetPath(fixture, GOVERNANCE_E2_IMPL_TARGET))).toBe(false);
    expect(fs.existsSync(governanceE2TargetPath(fixture, GOVERNANCE_E2_TEST_TARGET))).toBe(false);

    governanceE2Data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "reopen the actual saved FSD review");
    await governanceE2EditEngine(fixture, "同时核对输入来源和调用者提供的版本",
      "读取完整来源和版本并返回可处理的门禁结论。",
      "export function govern(input: string, revision: string): Promise<{ accepted: boolean }>;");
    const staleReview = governanceE2Data(evaluateInterfaceReview({
      context: await governanceE2ReviewContext(fixture),
      existing: saved.records,
    }), "evaluate saved review against changed source");
    const changedTree = treeSnapshot(fixture.project.cwd);
    expect(staleReview.status.state).toBe("stale");
    expect(staleReview.status.issues).toContainEqual(expect.objectContaining({
      code: "INTERFACE_REVIEW_RECORD_STALE", severity: "block", chunk: GOVERNANCE_E2_RESPONSIBILITY,
    }));
    const stale = governanceE2Data(await governanceE2Gate(fixture, "tdd"), "run stale-review TDD governance");
    expect(stale.passed).toBe(false);
    expect(stale.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "INTERFACE_REVIEW_STALE", severity: "block", chunk: GOVERNANCE_E2_RESPONSIBILITY }),
    ]));
    const invalidated = governanceE2Data(await readRecords({
      project: fixture.project, version: fixture.version, kind: "review",
    }), "read invalidated original review evidence");
    expect(invalidated.records).toEqual(evidence.records);
    expect(invalidated.activeIds).toEqual([]);
    expect(governanceE2Data(await readInterfaceReviewRecords({
      project: fixture.project,
      version: fixture.version,
    }), "re-read active review after design change").records).toEqual([]);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(changedTree);
  });

  it("blocks unreadable directories and real-path escaping symlinks while preserving an absent target as pending", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    await governanceE2ConfirmDesign(fixture);
    const target = governanceE2TargetPath(fixture, GOVERNANCE_E2_IMPL_TARGET);
    expect(fs.existsSync(target)).toBe(false);
    const absent = governanceE2Data(await governanceE2Gate(fixture, "tdd"), "run initial absent-target governance");
    expect(absent.passed, JSON.stringify(absent.issues)).toBe(true);

    fs.mkdirSync(target, { recursive: true });
    const directoryTree = treeSnapshot(fixture.project.cwd);
    const unreadable = governanceE2Data(await governanceE2Gate(fixture, "tdd"), "run directory-target governance");
    expect(unreadable.passed).toBe(false);
    expect(unreadable.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "READ_FAILED", severity: "block", file: GOVERNANCE_E2_IMPL_TARGET }),
    ]));
    expect(fs.statSync(target).isDirectory()).toBe(true);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(directoryTree);
    fs.rmdirSync(target);

    const external = governanceE2TemporaryRoot("ait-governance-external-");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(external, target, process.platform === "win32" ? "junction" : "dir");
    const escaped = governanceE2Data(await governanceE2Gate(fixture, "tdd"), "run escaping-symlink governance");
    expect(escaped.passed).toBe(false);
    expect(escaped.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "INVALID_PATH", severity: "block", file: GOVERNANCE_E2_IMPL_TARGET }),
    ]));
    expect(fs.realpathSync(target)).toBe(fs.realpathSync(external));
    expect(fs.readdirSync(external)).toEqual([]);
  });

  describe("read-only failures", () => {
    let sourceFixture: GovernanceE2Fixture;
    let configFixture: GovernanceE2Fixture;

    beforeEach(async () => {
      sourceFixture = await governanceE2Fixture();
    }, 30_000);

    beforeEach(async () => {
      configFixture = await governanceE2CreateProject();
      await governanceE2OpenFirst(configFixture);
    }, 30_000);

    it("rejects a mismatched inherited FSD and unreadable configuration without repairing either", { timeout: 30_000 }, async () => {
      const sourceSnapshot = governanceE2Data(await readMutationSnapshot({
        project: sourceFixture.project,
        version: { kind: "version", id: sourceFixture.version },
      }), "read source before corruption");
      const sourcePath = governanceE2DocumentPath(sourceSnapshot, GOVERNANCE_E2_FSD_FILE);
      const sourceRelative = `project-docs/versions/${GOVERNANCE_E2_BASELINE}/${GOVERNANCE_E2_FSD_FILE}`;
      const historicalPath = governanceE2TargetPath(sourceFixture, sourceRelative);
      expect(sourcePath).toBe(historicalPath);
      const baselinePath = path.join(sourceFixture.project.docsRoot, GOVERNANCE_E2_FSD_FILE);
      const activePath = governanceE2TargetPath(sourceFixture,
        `project-docs/versions/${sourceFixture.version}/${GOVERNANCE_E2_FSD_FILE}`);
      expect(fs.existsSync(activePath)).toBe(false);
      expect(fs.readFileSync(baselinePath)).toEqual(fs.readFileSync(sourcePath));
      const sourceGate = () => evaluateLayerGovernance({
        project: sourceFixture.project,
        version: sourceFixture.version,
        stage: "tdd",
        required: [GOVERNANCE_E2_IMPL],
        pendingAllowed: true,
      });
      fs.appendFileSync(sourcePath, Buffer.from([0xff]));
      const corruptBytes = fs.readFileSync(sourcePath);
      const sourceTree = treeSnapshot(sourceFixture.project.cwd);
      const mismatched = governanceE2Failure(await sourceGate(), "SOURCE_INVALID");
      expect(mismatched.error).toBe(`Selected document bytes do not match the index: ${sourceRelative}`);
      expect(mismatched.details?.effect).toBe("none");
      expect(mismatched.details?.issues).toContainEqual(expect.objectContaining({
        code: "SOURCE_INVALID", file: GOVERNANCE_E2_FSD_FILE,
      }));
      expect(fs.readFileSync(sourcePath)).toEqual(corruptBytes);
      expect(treeSnapshot(sourceFixture.project.cwd)).toEqual(sourceTree);

      fs.appendFileSync(baselinePath, Buffer.from([0xfe]));
      const corruptBaselineBytes = fs.readFileSync(baselinePath);
      const displaced = path.join(sourceFixture.project.cwd, "damaged-inherited-fsd.bin");
      fs.renameSync(sourcePath, displaced);
      const missingTree = treeSnapshot(sourceFixture.project.cwd);
      const missing = governanceE2Failure(await sourceGate(), "SOURCE_MISSING");
      expect(missing.error).toBe(`Indexed version document source is missing: ${sourceRelative}`);
      expect(missing.details?.effect).toBe("none");
      expect(missing.details?.issues).toContainEqual(expect.objectContaining({
        code: "SOURCE_MISSING", file: GOVERNANCE_E2_FSD_FILE,
      }));
      expect(fs.readFileSync(displaced)).toEqual(corruptBytes);
      expect(fs.readFileSync(baselinePath)).toEqual(corruptBaselineBytes);
      expect(fs.existsSync(sourcePath)).toBe(false);
      expect(fs.existsSync(activePath)).toBe(false);
      expect(treeSnapshot(sourceFixture.project.cwd)).toEqual(missingTree);

      fs.writeFileSync(configFixture.configPath, "artifact_scopes: [unterminated\n");
      const configBytes = fs.readFileSync(configFixture.configPath);
      const configTree = treeSnapshot(configFixture.project.cwd);
      const configFailure = await evaluateLayerGovernance({
        project: configFixture.project,
        version: configFixture.version,
        stage: "prd",
        required: [GOVERNANCE_E2_PRD],
        pendingAllowed: true,
      });
      governanceE2Failure(configFailure, "CONFIG_UNREADABLE");
      expect(fs.readFileSync(configFixture.configPath)).toEqual(configBytes);
      expect(treeSnapshot(configFixture.project.cwd)).toEqual(configTree);
    });
  });

});

// C21-01/C21-02 use real layer operations. The semantic-only E2 fixtures above
// retain their storage/unit boundary and do not manufacture lifecycle records.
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

function governanceFlowGraph(): Specs.GraphDelta {
  return {
    nodes: { set: [], remove: [] }, add: [], remove: [],
    artifactBindings: { set: [], removeOwners: [] },
    testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] },
    dependencyUses: { set: [], remove: [] },
  };
}

function governanceFlowNode(
  id: string, file: string, layer: Protocol.Layer,
  containingChunk: string | null, role: Specs.NodeFact["role"],
): Specs.NodeFact {
  return { id, file, layer, containingChunk, role };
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
  const prdGraph = governanceFlowGraph();
  prdGraph.nodes.set = [
    governanceFlowNode(GOVERNANCE_FLOW_PRD, GOVERNANCE_FLOW_PRD_FILE, "prd", null, "root"),
    governanceFlowNode(GOVERNANCE_FLOW_REQUIREMENT, GOVERNANCE_FLOW_PRD_FILE, "prd", GOVERNANCE_FLOW_PRD, "responsibility"),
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
  const rootGraph = governanceFlowGraph();
  rootGraph.nodes.set = [
    governanceFlowNode(GOVERNANCE_FLOW_FSD, GOVERNANCE_FLOW_FSD_FILE, "fsd", null, "root"),
    governanceFlowNode(GOVERNANCE_FLOW_RESPONSIBILITY, GOVERNANCE_FLOW_FSD_FILE, "fsd", GOVERNANCE_FLOW_FSD, "responsibility"),
    governanceFlowNode(GOVERNANCE_FLOW_TEST, GOVERNANCE_FLOW_FSD_FILE, "fsd", GOVERNANCE_FLOW_FSD, "test"),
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
  const childGraph = governanceFlowGraph();
  childGraph.nodes.set = [
    governanceFlowNode(GOVERNANCE_FLOW_CHILD, GOVERNANCE_FLOW_CHILD_FILE, "fsd", null, "root"),
    governanceFlowNode(GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, GOVERNANCE_FLOW_CHILD_FILE, "fsd", GOVERNANCE_FLOW_CHILD, "responsibility"),
    governanceFlowNode(GOVERNANCE_FLOW_CHILD_TEST, GOVERNANCE_FLOW_CHILD_FILE, "fsd", GOVERNANCE_FLOW_CHILD, "test"),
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
    changes: { decisions, graph: governanceFlowGraph() },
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
  const graph = governanceFlowGraph();
  graph.nodes.set = [governanceFlowNode(root, file, "tdd", null, "root"), governanceFlowNode(test, file, "tdd", root, "test")];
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
  const graph = governanceFlowGraph();
  graph.nodes.set = [
    governanceFlowNode(root, scope.file, "tdd", null, "root"),
    governanceFlowNode(unit, scope.file, "tdd", root, "test"),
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
    const draftTree = treeSnapshot(project.cwd);
    for (const { owner } of targets) {
      const blocked = governanceE2Failure(await prepare(owner), "TDD_NOT_CONFIRMED");
      expect(blocked.error).toContain("current phase is tdd-creating");
      expect(blocked.details?.effect).toBe("none");
    }
    expect(treeSnapshot(project.cwd)).toEqual(draftTree);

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
    for (const { owner } of targets) {
      const blocked = governanceE2Failure(await prepare(owner), "TDD_NOT_CONFIRMED");
      expect(blocked.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
        expect.objectContaining({ file: GOVERNANCE_FLOW_CHILD_FILE, chunk: scope.parent, severity: "block" }),
      ]) });
    }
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
      contextToken: next.contextToken, changes: { graph: governanceFlowGraph(), decisions: [] },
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
      const absent = governanceE2TargetPath(fixture, target);
      fs.mkdirSync(absent, { recursive: true });
      const unreadableTree = treeSnapshot(project.cwd);
      const unreadable = governanceE2Failure(await prepare(owner), "TDD_NOT_CONFIRMED");
      expect(unreadable.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
        expect.objectContaining({ code: "READ_FAILED", severity: "block", file: target }),
      ]) });
      expect(treeSnapshot(project.cwd)).toEqual(unreadableTree);
      fs.rmdirSync(absent);
      const generated = governanceE2Data(await prepare(owner), "admit " + ownerKind + " with a confirmed file owner");
      if (generated.mode !== "prepare" || generated.delivery.output !== "memory") throw new Error("Missing delivery for " + owner);
      expect(generated.delivery.record).toMatchObject({ owner, ownerFile, target, version: versionRef, beforeArtifactSha256: null });
      const { content } = generated.delivery;
      expect(content).toContain('"target_file": "' + target + '"');
      expect(content).toContain("拒绝纯空白输入并区分有效请求。");
      if (ownerKind === "fsd-test") {
        expect(content).toContain("细化真实的层操作。");
        expect(content).toContain("验证实际执行、拒绝与恢复。");
      } else {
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
        fs.writeFileSync(absent, implementation);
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
        contextToken: discussion.contextToken, changes: { decisions: [], graph: governanceFlowGraph() }, includeChunks,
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
    const mergedTree = treeSnapshot(project.cwd);
    const history = governanceE2Data(await readVersionHistory({ project }), "read merged version history");
    expect(history.versions).toMatchObject([{ version, phase: "merged", binding: { docsAnchor: version, hostCommit: binding.hostCommit } }]);
    const historical = governanceE2Data(await readAcceptanceView({ project, version, mode: "historical" }), "read stored TEST outcomes after merge");
    expect(historical.evidence).toHaveLength(configuredRuns.length);
    expect(historical.evidence).toEqual(expect.arrayContaining(acceptance.evidence));
    expect(treeSnapshot(project.cwd)).toEqual(mergedTree);
  });

  it("rejects legacy actions in the same ordinary batch as a real modification", { timeout: 90_000 }, async () => {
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
        graph: governanceFlowGraph(),
      } }), "SPEC_INVALID");
      expect(rejected).toEqual({
        ok: false, code: "SPEC_INVALID",
        error: `Current discussion decisions only accept add or modify: ${GOVERNANCE_FLOW_TEST}`,
      });
      expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
    }
    expect(await governanceFlowSnapshot(fixture)).toEqual(snapshot);
    expect(governanceE2Data(await applyLayerDecision({ ...request, changes: {
      decisions: [modify], graph: governanceFlowGraph(),
    } }), "apply only the actual modification")).toMatchObject({ changed: [GOVERNANCE_FLOW_RESPONSIBILITY], retained: [] });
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
    const removingIdentity = governanceFlowGraph();
    removingIdentity.nodes.remove = [GOVERNANCE_FLOW_CHILD_RESPONSIBILITY];
    const removed = governanceE2Failure(await apply(removingIdentity), "MUTATION_CONFLICT");
    expect(removed.details?.issues).toContainEqual(expect.objectContaining({
      chunk: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, field: "changes.graph.nodes.remove", severity: "block",
    }));
    expect(removed.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(before);

    const removingParent = governanceFlowGraph();
    removingParent.remove = [{ src: GOVERNANCE_FLOW_RESPONSIBILITY, dst: GOVERNANCE_FLOW_CHILD, rel: "decomposes" }];
    const orphan = governanceE2Failure(await apply(removingParent), "SPEC_INVALID");
    expect(orphan.details?.issues).toContainEqual(expect.objectContaining({
      code: "SPEC_INVALID", field: "changes.graph", file: GOVERNANCE_FLOW_CHILD_FILE,
      chunk: GOVERNANCE_FLOW_CHILD, severity: "block",
    }));
    expect(orphan.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(before);

    const emptyProvider = governanceFlowGraph();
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

    const crossModule = governanceFlowGraph();
    crossModule.add = [{ src: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, dst: GOVERNANCE_FLOW_RESPONSIBILITY, rel: "depends_on" }];
    const invalidDependency = governanceE2Failure(await apply(crossModule), "SPEC_INVALID");
    expect(invalidDependency.details?.issues).toContainEqual(expect.objectContaining({
      code: "DEPENDENCY_INVALID", file: GOVERNANCE_FLOW_CHILD_FILE, chunk: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, severity: "block",
    }));
    expect(invalidDependency.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(before);

    const sibling = `${GOVERNANCE_FLOW_CHILD}:normalization`;
    const addSibling = governanceFlowGraph();
    addSibling.nodes.set = [governanceFlowNode(sibling, GOVERNANCE_FLOW_CHILD_FILE, "fsd", GOVERNANCE_FLOW_CHILD, "responsibility")];
    const admitted = await governanceFlowApply({ fixture, layer: "fsd", scope, changes: { graph: addSibling, decisions: [
      governanceFlowAdd(sibling, GOVERNANCE_FLOW_CHILD_FILE, governanceE2FsdChunk(sibling, "Input normalization",
        "整理提交的输入并保持独立的接口。", "export function normalize(input: string): string;"), GOVERNANCE_FLOW_CHILD_TEST),
    ] } });
    expect(admitted.applied.changed).toContain(sibling);
    const siblingDependency = { src: GOVERNANCE_FLOW_CHILD_RESPONSIBILITY, dst: sibling, rel: "depends_on" } as const;
    const depends = governanceFlowGraph();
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
      changes: { graph: governanceFlowGraph(), decisions: [{ id: sibling, action: "modify",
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
      changes: { graph: governanceFlowGraph(), decisions: [{ id: preserved.id, action: "modify",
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
    expect(blocked.details?.issues).toContainEqual(expect.objectContaining({
      file: GOVERNANCE_E2_FSD_FILE, chunk: GOVERNANCE_E2_RESPONSIBILITY, severity: "block",
    }));
    expect(blocked.details?.effect).toBe("none");
    expect(treeSnapshot(project.cwd)).toEqual(unconfirmedTree);
  });

  it("reads the historical inline lifecycle without replacing its bytes", { timeout: 30_000 }, async () => {
    const fixture = await governanceFlowOpen();
    const input = { project: fixture.project, version: fixture.version };
    const ledger = path.join(fixture.project.metaRoot, "spec-lifecycle", `${fixture.version}.json`);
    const openingBytes = fs.readFileSync(ledger);
    const openingTree = treeSnapshot(fixture.project.cwd);
    const opening = await governanceFlowSnapshot(fixture);
    const capture = governanceE2Data(await readLayerWorkingState(input), "read current opening record");
    if (capture === null) throw new Error("expected an opening record with a fixed baseline reference");
    expect(capture.state).toMatchObject({ schema: "ait-layer-current/1", version: fixture.version });
    expect(capture.state.base).toEqual({
      path: `project-docs/.meta/versions/${fixture.version}.yaml`,
      sha256: opening.semantic.revision, revision: opening.revision,
    });
    expect(Buffer.from(capture.before)).toEqual(openingBytes);
    expect(governanceE2Data(await readLayerSource({ ...input, source: capture.state.base }),
      "read the current record’s fixed baseline source")).toEqual(opening.semantic);
    const state = {
      schema: "ait-layer-lifecycle/2" as const, version: fixture.version,
      instanceId: capture.state.instanceId, epochs: capture.state.epochs,
      originalRequest: capture.state.originalRequest, base: opening,
    };
    const referenced = governanceE2Data(await readLayerLifecycleState(input), "read opening facts through the current reference");
    const byPath = ({ path: left }: Specs.StorageEntry, { path: right }: Specs.StorageEntry) => left.localeCompare(right);
    const { storage: referencedStorage, ...referencedBase } = referenced.state.base;
    const { storage: openingStorage, ...openingBase } = opening;
    expect({ ...referenced.state, base: referencedBase }).toEqual({ ...state, base: openingBase });
    expect({ ...referencedStorage, entries: [...referencedStorage.entries].sort(byPath) })
      .toEqual({ ...openingStorage, entries: [...openingStorage.entries].sort(byPath) });
    expect(referenced.before).toEqual(openingBytes);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(openingTree);

    const { project: _semanticProject, ...semantic } = opening.semantic;
    const { project: _storageProject, entries, ...storage } = opening.storage;
    // Encode a historical inline record from the facts captured at opening.
    const wire = { ...state, base: { ...state.base, semantic, storage: {
      ...storage, entries: entries.map((entry) => entry.state === "absent" ? entry : {
        path: entry.path, key: entry.key, state: entry.state, sha256: entry.sha256,
        bytesBase64: Buffer.from(entry.bytes).toString("base64"),
      }),
    } } };
    const { bytes } = governanceE2Data(encodeRecord({ format: "json", value: JSON.parse(JSON.stringify(wire)) }),
      "encode the historical inline lifecycle with its canonical JSON terminator");
    const inlineBytes = Buffer.from(bytes);
    fs.writeFileSync(ledger, inlineBytes);
    const before = treeSnapshot(fixture.project.cwd);
    expect(governanceE2Data(await readLayerWorkingState(input), "classify older inline record")).toBeNull();
    const historical = governanceE2Data(await readLayerLifecycleState(input), "read historical facts and exact inline bytes");
    const { storage: historicalStorage, ...historicalBase } = historical.state.base;
    expect({ ...historical.state, base: historicalBase }).toEqual({ ...state, base: openingBase });
    expect({ ...historicalStorage, entries: [...historicalStorage.entries].sort(byPath) })
      .toEqual({ ...openingStorage, entries: [...openingStorage.entries].sort(byPath) });
    expect(historical.before).toEqual(inlineBytes);
    expect(governanceE2Data(await readVersionHistory({ project: fixture.project }), "list historical lifecycle"))
      .toMatchObject({ versions: [{ version: fixture.version, phase: "empty", pending: [] }] });
    expect(fs.readFileSync(ledger)).toEqual(inlineBytes);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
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
      changes: { graph: governanceFlowGraph(), decisions: [{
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
    const prdGraph = governanceFlowGraph();
    prdGraph.nodes.set = [governanceFlowNode(GOVERNANCE_FLOW_PRD, prdScope.file, "prd", null, "root"),
      ...responsibilities.map(({ source }) => governanceFlowNode(source, prdScope.file, "prd", GOVERNANCE_FLOW_PRD, "responsibility"))];
    await governanceFlowApply({ fixture, layer: "prd", scope: prdScope, changes: { graph: prdGraph, decisions: [
      governanceFlowAdd(GOVERNANCE_FLOW_PRD, prdScope.file, chunk(GOVERNANCE_FLOW_PRD, "三项可独立核对的门禁职责。"), null),
      ...responsibilities.map((entry, index) => governanceFlowAdd(entry.source, prdScope.file, formula(entry, "返回可核对的结果"),
        responsibilities[index - 1]?.source ?? GOVERNANCE_FLOW_PRD)),
    ] } });
    governanceE2Data(await confirmLayer({ project, layer: "prd" }), "confirm the initial three requirements");

    const graph = governanceFlowGraph();
    const derives = ({ source, target }: Responsibility): Specs.Edge => ({ src: source, dst: target, rel: "derives" });
    const dependency: Specs.Edge = { src: consumer.target, dst: provider.target, rel: "depends_on" };
    const use: Specs.Snapshot["dependencyUses"][number] = { consumer: consumer.target, provider: provider.target,
      boundaryConsumer: consumer.target, boundaryProvider: provider.target, symbols: [provider.api] };
    graph.nodes.set = [governanceFlowNode(GOVERNANCE_FLOW_FSD, scope.file, "fsd", null, "root"),
      ...responsibilities.map(({ target }) => governanceFlowNode(target, scope.file, "fsd", GOVERNANCE_FLOW_FSD, "responsibility")),
      governanceFlowNode(GOVERNANCE_FLOW_TEST, scope.file, "fsd", GOVERNANCE_FLOW_FSD, "test")];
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
      request: GOVERNANCE_FLOW_REQUEST, contextToken: discussion.contextToken, changes: { decisions, graph: governanceFlowGraph() } });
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

    const draft = governanceFlowGraph();
    draft.nodes.set = [governanceFlowNode(GOVERNANCE_FLOW_PRD, GOVERNANCE_FLOW_PRD_FILE, "prd", null, "root")];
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
      missing: "version has no current layer business state",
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

  it("C21-01 rejects an outdated discussion source across sequential calls without changing snapshot or history", { timeout: 90_000 }, async () => {
    const fixture = await governanceFlowReady();
    const changed = await governanceFlowEditParent(fixture);
    await governanceFlowEditParent(fixture, "下一次顺序变更要求重新分析完整上下文");
    const snapshotBefore = await governanceFlowSnapshot(fixture);
    const before = treeSnapshot(fixture.project.cwd);
    const failure = governanceE2Failure(await applyLayerDecision(changed.input), "CONTEXT_TOKEN_STALE");
    expect(failure.details?.effect).toBe("none");
    const after = await governanceFlowSnapshot(fixture);
    expect(after).toEqual(snapshotBefore);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
  });
});
