// [TDD]-state_tests — 状态读模型、面板与固定显示保存的独立业务验收。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import * as OwnerState from "../src/state/state.js";
import * as CompatibilityState from "../src/cli/state.js";
import { initializeProject } from "../src/init/init-manager.js";
import { queryHistory, queryProjectState, type State as QueriedState } from "../src/orchestration/session-context.js";
import { confirmVersion, openVersion, readMigrationPreflight, readVersionSnapshot } from "../src/versioning/version-manager.js";
import { mergeVersion } from "../src/versioning/merge-engine.js";
import { writeRepositories } from "../src/init/repository-config.js";
import { executeGit } from "../src/git/runner.js";
import { configureAcceptance, planAcceptance, readAcceptanceConfiguration, readAcceptanceSources, type TestRun } from "../src/evidence/acceptance.js";
import { readGenerationRecords } from "../src/orchestration/generation-receipts.js";
import { readSpecSnapshot } from "../src/specgraph/snapshot.js";
import { applyLayerDecision, confirmLayer, readLayerLifecycleView, reopenLayer, reviewLayer } from "../src/new-model/model-manager.js";
import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";
import type * as Protocol from "../src/protocol/types.js";
import {
  loadVersionState,
  renderMarkdown,
  renderState,
  saveState,
  type StatePanel,
} from "../src/cli/state.js";
import {
  BaselineIndexSchema,
  ChangeRecordSchema,
  encodeIndexedGraph,
  SpecGraphSchema,
  VersionChunkEntrySchema,
  VersionIndexSchema,
  VersionMetaSchema,
  type Action,
  type Specs,
  type State,
  type VersionChunkEntry,
  type VersionMeta,
} from "../src/doc-model/schemas.js";
import { resolveProjectRoot, type ProjectRoot } from "../src/foundation/root.js";
import { saveModel } from "../src/foundation/yaml.js";
import { IndexManager } from "../src/indexing/index-manager.js";

const VERSION = "v0.10";
const TIME = "2026-01-02T03:04:05.000Z";
const temporaryRoots = new Set<string>();
const retainedNativeState = new Set<string>();
let stateTestTimedOut = false;
let nativeStateInProgress = false;

// 只清理由本用例登记且仍位于系统临时目录下的真实根目录。
beforeEach(() => {
  if (stateTestTimedOut || nativeStateInProgress)
    throw new Error("Prior State test timed out; its original fixture and environment remain preserved");
});
afterEach((context) => {
  const result = context.task.result;
  const timedOut = result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (result?.state === "fail" || timedOut) {
    if (timedOut) stateTestTimedOut = true;
    for (const owned of temporaryRoots) retainedNativeState.add(owned);
    console.error(JSON.stringify({ stateTest: context.task.name, timedOut,
      errors: result?.errors?.map((error) => error.message) ?? [], retainedStateFixtures: [...retainedNativeState] }));
  }
  if (stateTestTimedOut) return;
  const temp = fs.realpathSync(os.tmpdir());
  for (const owned of temporaryRoots) {
    if (retainedNativeState.has(owned)) continue;
    const resolved = fs.realpathSync(owned);
    if (resolved !== owned || path.dirname(resolved) !== temp || !path.basename(resolved).startsWith("ait-state-")) {
      throw new Error(`Refusing to remove an unowned temporary root: ${owned}`);
    }
    fs.rmSync(resolved, { recursive: true, force: true });
  }
  temporaryRoots.clear();
});

function snapshot(root: string): Map<string, Buffer | null> {
  const result = new Map<string, Buffer | null>();
  function visit(directory: string): void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (entry.isDirectory()) {
        result.set(`${relative}/`, null);
        visit(absolute);
      } else {
        result.set(relative, fs.readFileSync(absolute));
      }
    }
  }
  visit(root);
  return result;
}

function readOnly<T>(root: ProjectRoot, operation: () => T): T {
  const before = snapshot(root.root);
  try {
    return operation();
  } finally {
    expect(snapshot(root.root)).toEqual(before);
  }
}

const legacyGraph = SpecGraphSchema.parse({
  version: 1,
  updated: TIME,
  specs: [
    { uri: "spec:fsd:baseline:[FSD]-graph_only", chunk_id: "[FSD]-graph_only", title: "GRAPH_ONLY" },
    { uri: "spec:tdd:baseline:[TDD]-graph_only", chunk_id: "[TDD]-graph_only", title: "GRAPH_ONLY" },
  ],
  edges: [{ src: "spec:fsd:baseline:[FSD]-graph_only", dst: "spec:tdd:baseline:[TDD]-graph_only", rel: "details" }],
});

function fixture(): ProjectRoot {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ait-state-"));
  temporaryRoots.add(base);
  const managed = path.join(base, "project-docs");
  for (const dir of ["docs/prd", "docs/fsd", "docs/tdd", ".meta/versions", ".meta/changes", "versions"]) {
    fs.mkdirSync(path.join(managed, dir), { recursive: true });
  }
  const root = resolveProjectRoot(base);
  fs.writeFileSync(path.join(root.docs, "prd", "baseline.md"), "<!-- @id:[PRD]-baseline -->\r\n## BASELINE_ONLY\r\n原始基线字节。\r\n");
  saveModel(path.join(root.meta, "chunks-index.yaml"), BaselineIndexSchema.parse({
    updated: TIME,
    chunks: [{ id: "[PRD]-baseline", file: "prd/baseline", heading: "BASELINE_ONLY", level: 2 }],
  }));
  saveModel(path.join(root.meta, "specgraph.yaml"), legacyGraph);
  saveModel(path.join(root.meta, "changes", "chg-old.yaml"), ChangeRecordSchema.parse({
    id: "chg-old", version: "v0.9", type: "MODIFY", target: "prd/baseline#[PRD]-baseline",
    date: TIME, message: "HISTORY_ONLY", base_content: "旧内容", new_content: "新内容",
  }));
  return root;
}

function chunk(id: string, file: string | null, state: State, action: Action): VersionChunkEntry {
  return VersionChunkEntrySchema.parse({
    id, file, state, action,
    heading: file === null ? null : "HEADING_ONLY",
    level: file === null ? null : 2,
    summary: "SUMMARY_ONLY",
    commit_id: state === "committed" ? "commit-old" : null,
  });
}

function mixedChunks(): VersionChunkEntry[] {
  return [
    chunk("[TDD]-worker", "tdd/worker", "staged", "modify"),
    chunk("[PRD]-feature", "prd/feature", "working", "add"),
    chunk("[TDD]-contract", "tdd/contract", "committed", "add"),
    chunk("[FSD]-service:TEST", "fsd/service", "staged", "add"),
    chunk("[PRD]-legacy", "prd/legacy", "committed", "modify"),
    chunk("[TDD]-runner", "tdd/runner", "working", "modify"),
    chunk("[TDD]-obsolete", null, "working", "delete"),
  ];
}

function seedVersion(
  root: ProjectRoot,
  version = VERSION,
  meta: Partial<VersionMeta> = {},
  chunks = mixedChunks(),
): void {
  const model = VersionMetaSchema.parse({
    version, created_at: TIME, title: "TITLE_ONLY 独立状态验收", phase: "tdd-creating",
    prd_locked: true, impl_locked: false, changes: ["chg-old"], ...meta,
  });
  saveModel(path.join(root.meta, "versions", `${version}.yaml`), model);
  new IndexManager(root).saveVersionIndex(VersionIndexSchema.parse({
    version_name: version,
    status: model.phase === "merged" || model.merged_at !== null ? "merged" : "developing",
    chunks,
    commits: [{ id: "commit-old", timestamp: TIME, message: "HISTORY_ONLY", chunks: ["[PRD]-legacy"] }],
  }));
  saveModel(path.join(root.meta, `specgraph-${version}.yaml`), legacyGraph);
  for (const entry of chunks) {
    if (entry.file === null) continue;
    const target = path.join(root.root, "versions", version, `${entry.file}.md`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `<!-- @id:${entry.id} -->\n## HEADING_ONLY\nDOCUMENT_ONLY 原始规格。\n`);
  }
}

const expectedMixed: StatePanel = {
  version: VERSION, title: "TITLE_ONLY 独立状态验收", phase: "tdd-creating",
  prd_locked: true, impl_locked: false, merged: false,
  working: ["[PRD]-feature", "[TDD]-runner", "[TDD]-obsolete"],
  staged: ["[TDD]-worker", "[FSD]-service:TEST"],
  committed: ["[TDD]-contract", "[PRD]-legacy"],
  by_action: { modify: 3, add: 3, delete: 1 },
  prd_chunks: ["[PRD]-feature", "[PRD]-legacy"],
  fsd_chunks: ["[FSD]-service:TEST"],
  tdd_chunks: ["[TDD]-worker", "[TDD]-contract", "[TDD]-runner", "[TDD]-obsolete"],
  counts: { working: 3, staged: 2, committed: 2, prd: 2, fsd: 1, tdd: 4 },
};

const NEW_VERSION = "v1.0";
const STATE_OUTPUT = "project-docs/versions/" + NEW_VERSION + "/state.md";
function stateHash(bytes: string | Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }
function stateData<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}
async function readOnlyAsync<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const before = snapshot(root);
  try { return await operation(); }
  finally { expect(snapshot(root)).toEqual(before); }
}
function expectOnlyDisplayChanged(root: string, before: Map<string, Buffer | null>, content: string): void {
  const after = snapshot(root);
  for (const [relative, bytes] of before) {
    if (relative !== STATE_OUTPUT) expect(after.get(relative), relative).toEqual(bytes);
  }
  for (const [relative, bytes] of after) {
    if (before.has(relative) || relative === STATE_OUTPUT) continue;
    expect(relative.endsWith("/"), relative).toBe(true);
    expect(STATE_OUTPUT.startsWith(relative), relative).toBe(true);
    expect(bytes).toBeNull();
  }
  expect(after.get(STATE_OUTPUT)).toEqual(Buffer.from(content, "utf8"));
}

async function nativeStateFixture<T>(work: (input: { root: string; home: string; project: Protocol.ProjectContext }) => Promise<T>, active = true): Promise<T> {
  if (stateTestTimedOut || nativeStateInProgress)
    throw new Error("Prior State fixture is still active; its original environment cannot be replaced");
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, "ait-state-new-")), home = fs.mkdtempSync(path.join(temp, "ait-state-home-"));
  temporaryRoots.add(root); temporaryRoots.add(home);
  const overrides: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_AUTHOR_NAME: "state", GIT_AUTHOR_EMAIL: "state@example.invalid",
    GIT_COMMITTER_NAME: "state", GIT_COMMITTER_EMAIL: "state@example.invalid" };
  const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_CONFIG_PARAMETERS"];
  const previous = new Map([...Object.keys(overrides), ...cleared].map((key) => [key, process.env[key]]));
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof os;
  const homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home); syncBuiltinESMExports();
  Object.assign(process.env, overrides); for (const key of cleared) delete process.env[key];
  nativeStateInProgress = true;
  try {
    const initialized = stateData(await initializeProject({ cwd: root, name: "state_fixture", entrypoint: { nodePath: process.execPath,
      binPath: fileURLToPath(new URL("../dist/src/bin.js", import.meta.url)) } }), "actual native state initialization");
    if (active) stateData(await openVersion({ project: initialized.context, version: NEW_VERSION }), "actual state version");
    return await work({ root, home, project: initialized.context });
  } catch (error) { retainedNativeState.add(root); retainedNativeState.add(home); console.error(JSON.stringify({ retainedStateFixtures: [root, home] })); throw error; }
  finally {
    if (stateTestTimedOut) {
      retainedNativeState.add(root); retainedNativeState.add(home);
      console.error(JSON.stringify({ stateFixtureSettledAfterTimeout: true, root, home,
        retainedStateFixtures: [...retainedNativeState] }));
    } else {
      homeSpy.mockRestore(); syncBuiltinESMExports(); for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      nativeStateInProgress = false;
    }
  }
}
const STATE_REQUIREMENT = "[PRD]-state_fixture";
const STATE_MODULE = "[FSD]-state_fixture";
const STATE_RESPONSIBILITY = STATE_MODULE + ":display";
const STATE_IMPLEMENTATION = "[TDD]-state_fixture_display";
const STATE_MODULE_TEST = STATE_MODULE + ":TEST";
const STATE_UNIT_TEST = STATE_IMPLEMENTATION + ":TEST";
const STATE_PRD_FILE = `prd/${STATE_REQUIREMENT}.md`;
const STATE_FSD_FILE = `fsd/${STATE_MODULE}.md`;
const STATE_TDD_FILE = `tdd/${STATE_IMPLEMENTATION}.md`;
const STATE_IMPLEMENTATION_TARGET = "src/display.cjs";
const STATE_MODULE_TARGET = "tests/display-module.cjs";
const STATE_UNIT_TARGET = "tests/display-unit.cjs";
const STATE_REQUEST = "记录和展示普通制品、模块验收和单测各自的属主与来源。";

function stateGraph(): Specs.GraphDelta {
  return {
    nodes: { set: [], remove: [] }, add: [], remove: [], artifactBindings: { set: [], removeOwners: [] },
    testCoverage: { set: [], removeTests: [] }, interfaceExports: { set: [], remove: [] },
    dependencyUses: { set: [], remove: [] },
  };
}

function stateDesignChunk(
  id: string, file: string, layer: Protocol.Layer, containingChunk: string | null,
  role: Specs.NodeFact["role"], after: string | null, body: string,
): { node: Specs.NodeFact; decision: Specs.Decision } {
  return {
    node: { id, file, layer, containingChunk, role },
    decision: { id, action: "add", placement: { file, after }, content: `<!-- @id:${id} -->\n${body}\n`, reason: STATE_REQUEST },
  };
}

async function applyStateDesign(
  project: Protocol.ProjectContext, scope: Exclude<Parameters<typeof reviewLayer>[0]["scope"], { kind: "decompose" }>,
  graph: Specs.GraphDelta, chunks: ReturnType<typeof stateDesignChunk>[] = [],
  includeChunks: string[] = [],
): Promise<void> {
  const layer = scope.kind;
  graph.nodes.set.push(...chunks.map(({ node }) => node));
  const request = { project, layer, request: STATE_REQUEST, includeChunks };
  const discussion = stateData(await reviewLayer({ ...request, scope }), `review state fixture ${scope.file}`);
  stateData(await applyLayerDecision({ ...request, contextToken: discussion.contextToken,
    changes: { graph, decisions: chunks.map(({ decision }) => decision) } }), `apply state fixture ${scope.file}`);
}

function stateTestCoverage(test: string, kind: "module" | "unit", subject: string, id: string): Specs.TestCoverage {
  return { test, kind, subjects: [subject], testTdds: [], childTests: [], unitTargets: [], requiredRuns: [{ id, scenario: null }] };
}

async function designStateModule(project: Protocol.ProjectContext, historical = false): Promise<void> {
  const requirement = `${STATE_REQUIREMENT}:display`;
  await applyStateDesign(project, { kind: "prd", file: STATE_PRD_FILE }, stateGraph(), [
    stateDesignChunk(STATE_REQUIREMENT, STATE_PRD_FILE, "prd", null, "root", null, "## 状态示例\n记录制品文件的真实归属。"),
    stateDesignChunk(requirement, STATE_PRD_FILE, "prd", STATE_REQUIREMENT, "responsibility", STATE_REQUIREMENT,
      "## 显示可读状态\n**用户故事:** 作为维护者，我希望区分来源和测试文件。\n#### 验收标准\n1. WHEN 读取已登记制品 THEN 系统 SHALL 显示真实文件。"),
  ]);
  expect(stateData(await confirmLayer({ project, layer: "prd" }), "confirm state fixture PRD").phase).toBe("prd-confirm");
  const fsd = stateGraph();
  fsd.add.push({ src: STATE_REQUIREMENT, dst: STATE_MODULE, rel: "derives" });
  if (historical) fsd.add.push({ src: requirement, dst: STATE_RESPONSIBILITY, rel: "derives" });
  else {
    fsd.artifactBindings.set.push({ owner: STATE_MODULE_TEST, target: STATE_MODULE_TARGET });
    fsd.testCoverage.set.push(stateTestCoverage(STATE_MODULE_TEST, "module", STATE_RESPONSIBILITY, "state_module"));
  }
  await applyStateDesign(project, { kind: "fsd", file: STATE_FSD_FILE, parent: STATE_REQUIREMENT }, fsd, [
    stateDesignChunk(STATE_MODULE, STATE_FSD_FILE, "fsd", null, "root", null, "## 状态模块\n管理当前流程的展示。\n### 对外接口\n"),
    stateDesignChunk(STATE_RESPONSIBILITY, STATE_FSD_FILE, "fsd", STATE_MODULE, "responsibility", STATE_MODULE,
      "## 显示阶段\n根据实际阶段返回相应信息。\n### 对外接口\n"),
    stateDesignChunk(STATE_MODULE_TEST, STATE_FSD_FILE, "fsd", STATE_MODULE, "test", STATE_RESPONSIBILITY,
      "## TEST 模块验收\n1. WHEN 读取模块的当前阶段 THEN 测试 SHALL 核对组合结果。\n### 对外接口\n"),
  ]);
  expect(stateData(await confirmLayer({ project, layer: "fsd" }), "confirm state fixture FSD").phase).toBe("fsd-confirm");
}

async function designDirectStateArtifacts(project: Protocol.ProjectContext): Promise<void> {
  await designStateModule(project);
  const tdd = stateGraph();
  tdd.add.push({ src: STATE_RESPONSIBILITY, dst: STATE_IMPLEMENTATION, rel: "details" });
  tdd.artifactBindings.set.push({ owner: STATE_IMPLEMENTATION, target: STATE_IMPLEMENTATION_TARGET },
    { owner: STATE_UNIT_TEST, target: STATE_UNIT_TARGET });
  const moduleCoverage = stateTestCoverage(STATE_MODULE_TEST, "module", STATE_RESPONSIBILITY, "state_module");
  moduleCoverage.unitTargets.push(STATE_UNIT_TEST);
  tdd.testCoverage.set.push(stateTestCoverage(STATE_UNIT_TEST, "unit", STATE_IMPLEMENTATION, "state_unit"), moduleCoverage);
  const scope = { kind: "tdd", file: STATE_TDD_FILE, parent: STATE_RESPONSIBILITY } as const;
  await applyStateDesign(project, scope, tdd, [
    stateDesignChunk(STATE_IMPLEMENTATION, STATE_TDD_FILE, "tdd", null, "root", null,
      "## 状态文件\n有效的阶段名称可显示，其他值须明确拒绝。"),
    stateDesignChunk(STATE_UNIT_TEST, STATE_TDD_FILE, "tdd", STATE_IMPLEMENTATION, "test", STATE_IMPLEMENTATION,
      "## TEST 文件验证\n1. WHEN 输入合法阶段 THEN 单测 SHALL 验证阶段值，非法输入须抛出异常。"),
  ]);
  stateData(await reopenLayer({ project, layer: "fsd" }), "reopen the state module to confirm its unit coverage");
  await applyStateDesign(project, { kind: "fsd", file: STATE_FSD_FILE, parent: STATE_REQUIREMENT }, stateGraph());
  stateData(await confirmLayer({ project, layer: "fsd" }), "reconfirm state module coverage");
  await applyStateDesign(project, scope, stateGraph());
  expect(stateData(await confirmLayer({ project, layer: "tdd" }), "confirm direct state artifacts").phase).toBe("tdd-confirm");
}

async function writeStateArtifact(
  project: Protocol.ProjectContext, selector: { owner: string } | { tdd: string }, target: string, content: string,
) {
  const prepared = stateData(await prepareGeneration({ project, ...selector }), `prepare ${target}`);
  if (prepared.mode !== "prepare") throw new Error(`No delivery for ${target}`);
  expect(prepared.delivery.record.target).toBe(target);
  const output = path.join(project.cwd, target);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, content);
  const completed = stateData(await completeGeneration({ project, generationToken: prepared.delivery.token,
    changedFiles: [target] }), `record ${target}`);
  if (completed.mode !== "result") throw new Error(`No receipt for ${target}`);
  expect(completed.receipt).toMatchObject({ target, artifactAction: "write", artifactSha256: stateHash(content) });
  return { delivery: prepared.delivery.record, receipt: completed.receipt };
}

const HISTORICAL_TEST_ROOT = "[TDD]-state_fixture_test";
const HISTORICAL_TEST_ID = HISTORICAL_TEST_ROOT + ":TEST";
const HISTORICAL_TEST_FILE = `tdd/${HISTORICAL_TEST_ROOT}.md`;
const MIGRATED_VERSION = "v1.1";
const STATE_IMPLEMENTATION_BYTES = "exports.display = phase => { if (typeof phase !== 'string') throw new TypeError('phase'); return phase; };\n";

async function stateFixtureGit(cwd: string, ...args: string[]): Promise<void> {
  const result = stateData(await executeGit({ cwd, command: { purpose: "local", args } }), `fixture Git ${args[0]}`);
  expect(result.exitCode, result.stderr).toBe(0);
}

async function openHistoricalStateFixture(project: Protocol.ProjectContext): Promise<void> {
  const docs = path.dirname(project.docsRoot);
  // Keep the initialized baseline empty and encode it using the original graph format.
  const graph = stateData(encodeIndexedGraph({
    nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
  }), "encode the empty historical graph");
  fs.writeFileSync(path.join(project.metaRoot, "specgraph.yaml"), graph);
  fs.writeFileSync(path.join(project.cwd, ".gitignore"), "/project-docs/\n");
  await stateFixtureGit(project.cwd, "init", "--template=", "--initial-branch=main");
  await stateFixtureGit(project.cwd, "add", "-A");
  await stateFixtureGit(project.cwd, "commit", "--no-gpg-sign", "--no-verify", "-m", "isolated historical host");
  stateData(await writeRepositories({ project, value: { hostUrl: project.cwd, docsUrl: docs, hostBranch: "main", docsBranch: "main" } }),
    "bind the isolated historical repositories");
  fs.appendFileSync(path.join(docs, ".gitignore"), ".meta/acceptance/**/plan.local.json\n");
  await stateFixtureGit(docs, "add", ".gitignore", ".meta/specgraph.yaml", ".meta/repositories.yaml");
  await stateFixtureGit(docs, "commit", "--no-gpg-sign", "--no-verify", "-m", "isolated historical graph baseline");
  stateData(await openVersion({ project, version: NEW_VERSION }), "open the historical state version");
}

function historicalStateCoverage(test: string, kind: "module" | "unit", subject: string, run: string): Specs.TestCoverage {
  return { ...stateTestCoverage(test, kind, subject, run), testTdds: [HISTORICAL_TEST_FILE],
    requiredRuns: [{ id: run, testTdd: HISTORICAL_TEST_FILE, scenario: kind === "module" ? HISTORICAL_TEST_ID : null }] };
}

async function designHistoricalStateArtifacts(project: Protocol.ProjectContext): Promise<void> {
  await designStateModule(project, true);
  const testScope = { kind: "tdd", file: HISTORICAL_TEST_FILE, parent: STATE_MODULE_TEST } as const;
  const implScope = { kind: "tdd", file: STATE_TDD_FILE, parent: STATE_RESPONSIBILITY } as const;
  const moduleCoverage = historicalStateCoverage(STATE_MODULE_TEST, "module", STATE_RESPONSIBILITY, "state_module");
  const testGraph = stateGraph();
  testGraph.add.push({ src: STATE_MODULE_TEST, dst: HISTORICAL_TEST_ROOT, rel: "details" });
  testGraph.artifactBindings.set.push({ tdd: HISTORICAL_TEST_FILE, owner: HISTORICAL_TEST_ROOT, target: STATE_MODULE_TARGET });
  testGraph.testCoverage.set.push(historicalStateCoverage(HISTORICAL_TEST_ID, "unit", HISTORICAL_TEST_ROOT, "state_test_quality"), moduleCoverage);
  await applyStateDesign(project, testScope, testGraph, [
    stateDesignChunk(HISTORICAL_TEST_ROOT, HISTORICAL_TEST_FILE, "tdd", null, "root", null,
      "## 旧测试文件设计\n按每个运行身份执行独立断言。"),
    stateDesignChunk(HISTORICAL_TEST_ID, HISTORICAL_TEST_FILE, "tdd", HISTORICAL_TEST_ROOT, "test", HISTORICAL_TEST_ROOT,
      "## TEST 运行与模块验证\n1. WHEN 运行模块场景 THEN 测试 SHALL 核对实际显示。\n2. WHEN 运行质量场景 THEN 测试 SHALL 核对实际公开入口。"),
  ]);
  const implGraph = stateGraph();
  implGraph.add.push({ src: STATE_RESPONSIBILITY, dst: STATE_IMPLEMENTATION, rel: "details" });
  implGraph.artifactBindings.set.push({ tdd: STATE_TDD_FILE, owner: STATE_IMPLEMENTATION, target: STATE_IMPLEMENTATION_TARGET });
  implGraph.testCoverage.set.push(historicalStateCoverage(STATE_UNIT_TEST, "unit", STATE_IMPLEMENTATION, "state_unit"),
    { ...moduleCoverage, unitTargets: [STATE_UNIT_TEST] });
  await applyStateDesign(project, implScope, implGraph, [
    stateDesignChunk(STATE_IMPLEMENTATION, STATE_TDD_FILE, "tdd", null, "root", null,
      "## 旧普通文件设计\n返回实际阶段值，非法输入抛出异常。"),
    stateDesignChunk(STATE_UNIT_TEST, STATE_TDD_FILE, "tdd", STATE_IMPLEMENTATION, "test", STATE_IMPLEMENTATION,
      "## TEST 原文件验证\n1. WHEN 输入为空 THEN 单测 SHALL 验证异常。"),
  ]);
  stateData(await reopenLayer({ project, layer: "fsd" }), "reopen historical module coverage");
  await applyStateDesign(project, { kind: "fsd", file: STATE_FSD_FILE, parent: STATE_REQUIREMENT }, stateGraph());
  stateData(await confirmLayer({ project, layer: "fsd" }), "reconfirm historical module coverage");
  await applyStateDesign(project, testScope, stateGraph(), [], [STATE_IMPLEMENTATION, STATE_UNIT_TEST]);
  await applyStateDesign(project, implScope, stateGraph());
  stateData(await confirmLayer({ project, layer: "tdd" }), "confirm historical state design");
}

async function mergeHistoricalStateFixture(project: Protocol.ProjectContext): Promise<void> {
  const version = { kind: "version", id: NEW_VERSION } as const;
  const semantic = stateData(await readSpecSnapshot({ project, version }), "historical state graph to merge");
  const config = stateData(await readAcceptanceConfiguration({ project }), "historical state TEST scope");
  const runs: TestRun[] = config.scope.targets.flatMap((target) => target.requiredRuns.map((run) => {
    expect(run.testTdd).toBe(HISTORICAL_TEST_FILE);
    return { id: run.id, target: target.id, testTdd: HISTORICAL_TEST_FILE, scenario: run.scenario, after: [],
      command: { executable: process.execPath, cwd: project.cwd, args: [path.join(project.cwd, STATE_MODULE_TARGET), run.id] } };
  }));
  expect(runs.map(({ id }) => id).sort()).toEqual(["state_module", "state_test_quality", "state_unit"]);
  const generation = stateData(await readGenerationRecords({ project, version }), "historical generation for TEST plan");
  const sources = stateData(await readAcceptanceSources({ project, version: NEW_VERSION, configuredRuns: runs }), "historical state TEST sources");
  const plan = stateData(planAcceptance({ version: NEW_VERSION, snapshot: semantic, affected: [], generation,
    existing: [], configuredRuns: runs, sources }), "plan historical state TEST runs");
  stateData(await configureAcceptance({ project, command: "historical state fixture", plan }), "configure historical state TEST runs");
  const confirmation = stateData(await confirmVersion({ project, version: NEW_VERSION, accepted: true }), "confirm historical state version");
  expect(confirmation.acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0 });
  stateData(await mergeVersion({ project, version: NEW_VERSION, accepted: true,
    confirmationToken: confirmation.confirmationToken }), "merge historical state version");
}

describe("unit_state_panel", () => {
  it("keeps compatibility exports identical and rejects invalid ordinary State input", () => {
    expect(CompatibilityState.renderState).toBe(OwnerState.renderState);
    expect(CompatibilityState.saveStateView).toBe(OwnerState.saveStateView);
    expect(OwnerState.renderState({} as { state: QueriedState }))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(OwnerState.renderState({ state: {} as QueriedState }))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(OwnerState.renderState({ state: {} as QueriedState, extra: true } as unknown as { state: QueriedState }))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
  });

  it("imports the actual compatibility facade in a fresh Node host without project IO, subprocesses or state creation", { timeout: 30_000 }, () => {
    const temp = fs.realpathSync(os.tmpdir());
    const root = fs.mkdtempSync(path.join(temp, "ait-state-panel-")), home = fs.mkdtempSync(path.join(temp, "ait-state-panel-home-"));
    temporaryRoots.add(root); temporaryRoots.add(home);
    const before = snapshot(root), homeBefore = snapshot(home);
    let verified = false;
    try {
      const probe = spawnSync(process.execPath, ["--input-type=module", "--eval", `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import path from 'node:path';
        import cp from 'node:child_process';
        import { fileURLToPath } from 'node:url';
        import { syncBuiltinESMExports } from 'node:module';
        const [ownerUrl, panelUrl, project, home] = process.argv.slice(1), attempts = [];
        const check = (value, method) => {
          if (typeof value !== 'string' && !Buffer.isBuffer(value) && !(value instanceof URL)) return;
          const absolute = path.resolve(value instanceof URL ? fileURLToPath(value) : String(value));
          if ([project, home].some(root => { const relative = path.relative(root, absolute);
            return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)); })) {
            attempts.push({ method, absolute }); throw new Error('Unexpected state import business IO: ' + method);
          }
        };
        for (const name of ['access', 'open', 'readFile', 'stat', 'lstat', 'readdir', 'realpath', 'mkdir', 'writeFile', 'unlink', 'rename', 'copyFile']) {
          for (const [object, key] of [[fs, name + 'Sync'], [fs.promises, name]]) {
            const original = object[key]; if (typeof original !== 'function') continue;
            object[key] = function (...args) { check(args[0], key);
              if (name === 'rename' || name === 'copyFile') check(args[1], key);
              return Reflect.apply(original, this, args); };
          }
        }
        let processes = 0;
        for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
          cp[name] = () => { processes++; throw new Error('Unexpected state import subprocess'); };
        }
        syncBuiltinESMExports();
        const owner = await import(ownerUrl), panel = await import(panelUrl);
        const exports = ['StateError', 'loadVersionState', 'renderMarkdown', 'renderState', 'saveState', 'saveStateView'].sort();
        assert.deepEqual(Object.keys(panel).sort(), exports);
        for (const key of exports) { assert.equal(typeof panel[key], 'function'); assert.equal(panel[key], owner[key]); }
        assert.deepEqual(attempts, []); assert.equal(processes, 0);
        process.stdout.write(JSON.stringify({ exports, businessIO: attempts.length, processes }));
      `, new URL("../dist/src/state/state.js", import.meta.url).href,
      new URL("../dist/src/cli/state.js", import.meta.url).href, root, home], {
        cwd: root, encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg") },
      });
      expect(probe.error).toBeUndefined(); expect(probe.status, probe.stderr).toBe(0); expect(probe.stderr).toBe("");
      expect(JSON.parse(probe.stdout)).toEqual({ exports: Object.keys(CompatibilityState).sort(), businessIO: 0, processes: 0 });
      expect(snapshot(root)).toEqual(before); expect(snapshot(home)).toEqual(homeBefore);
      verified = true;
    } finally {
      if (!verified) { retainedNativeState.add(root); retainedNativeState.add(home); }
    }
  });
});

describe("unit_state_api", () => {
  it("renders the complete actual State deterministically without filesystem reads or shared containers", { timeout: 120_000 }, async () => {
    await nativeStateFixture(async ({ root, project }) => {
      const actual = stateData(await readOnlyAsync(root, () => queryProjectState({ project })), "actual State for pure renderer");
      expect(actual.version).toMatchObject({ version: NEW_VERSION, phase: "empty", chunkStates: [] });
      expect(actual.layers).toEqual([
        { layer: "prd", working: [], staged: [], committed: [] },
        { layer: "fsd", working: [], staged: [], committed: [] },
        { layer: "tdd", working: [], staged: [], committed: [] },
      ]);
      expect(actual.generation).not.toBeNull(); expect(actual.acceptance).not.toBeNull();
      const before = snapshot(root), mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
      const descriptor = Object.getOwnPropertyDescriptor(mutableFs, "readFileSync")!;
      let fileReads = 0;
      Object.defineProperty(mutableFs, "readFileSync", { ...descriptor, value: () => {
        fileReads++; throw new Error("Pure renderer performed a file read");
      } });
      syncBuiltinESMExports();
      let rendered: Protocol.Result<OwnerState.Rendered>;
      try {
        rendered = OwnerState.renderState({ state: actual, format: "json" });
        expect(OwnerState.renderState({ state: actual, format: "json" })).toEqual(rendered);
        const markdown = stateData(OwnerState.renderState({ state: actual }), "pure actual markdown");
        expect(markdown.format).toBe("markdown");
        if (markdown.format !== "markdown") throw new Error("Missing Markdown content");
        expect(markdown.content).toContain("- Phase: `empty`");
        expect(markdown.content.match(/^\| (?:working|staged|committed) \| 0 \| - \|$/gm)).toHaveLength(9);
      } finally {
        Object.defineProperty(mutableFs, "readFileSync", descriptor); syncBuiltinESMExports();
      }
      expect(fileReads).toBe(0);
      const result = stateData(rendered!, "actual complete JSON rendering");
      if (result.format !== "json") throw new Error("Missing complete JSON State");
      expect(result.state).toEqual(actual);
      expect(result.state).not.toBe(actual);
      expect(result.state.layers).not.toBe(actual.layers);
      expect(result.state.version).not.toBe(actual.version);
      expect(result.state.generation).not.toBe(actual.generation);
      expect(result.state.acceptance).not.toBe(actual.acceptance);
      expect(snapshot(root)).toEqual(before);
    });
  });

  it("reports an uninitialized project without creating state or repairing sources", async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ait-state-uninitialized-"));
    temporaryRoots.add(root);
    const project: Protocol.ProjectContext = {
      cwd: root, docsRoot: path.join(root, "project-docs", "docs"), metaRoot: path.join(root, "project-docs", ".meta"),
    };
    expect(await readOnlyAsync(root, () => queryProjectState({ project })))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("returns the real no-active State and refuses saving it without new output", { timeout: 120_000 }, async () => {
    await nativeStateFixture(async ({ root, home, project }) => {
      const actual = stateData(await readOnlyAsync(root, () => queryProjectState({ project })), "actual no-active State");
      expect(actual).toMatchObject({ version: null, layers: [], generation: null, acceptance: null });
      expect(OwnerState.renderState({ state: actual, format: "json" }))
        .toEqual({ ok: true, data: { format: "json", state: actual } });
      const before = snapshot(root), homeBefore = snapshot(home);
      expect(await OwnerState.saveStateView({ project, state: actual, output: STATE_OUTPUT }))
        .toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION", details: { effect: "none" } });
      expect(snapshot(root)).toEqual(before); expect(snapshot(home)).toEqual(homeBefore);
    }, false);
  });

  it("rejects output outside the selected fixed state.md without changing source bytes", { timeout: 120_000 }, async () => {
    await nativeStateFixture(async ({ root, home, project }) => {
      const actual = stateData(await readOnlyAsync(root, () => queryProjectState({ project })), "actual source for output boundary");
      const before = snapshot(root), homeBefore = snapshot(home);
      for (const output of ["project-docs/docs/prd/owned.md", "project-docs/.meta/specgraph.yaml", "project-docs/versions/v9.0/state.md", "../escape.md"]) {
        expect(await OwnerState.saveStateView({ project, state: actual, output }))
          .toMatchObject({ ok: false, code: "INVALID_PATH", details: { effect: "none" } });
      }
      expect(snapshot(root)).toEqual(before); expect(snapshot(home)).toEqual(homeBefore);
    });
  });
});

describe("module_api_presentation_state_tests", () => {
  it("shows each direct artifact owner and its real receipt in one version", { timeout: 120_000 }, async () => {
    await nativeStateFixture(async ({ root, project }) => {
      await designDirectStateArtifacts(project);
      const version = { kind: "version", id: NEW_VERSION } as const;
      const semantic = stateData(await readOnlyAsync(root, () => readSpecSnapshot({ project, version })), "direct artifact graph");
      expect(semantic.graphSchema).toBe("ait-specgraph/2");
      const artifacts = [
        { role: "tdd-root", owner: STATE_IMPLEMENTATION, ownerFile: STATE_TDD_FILE, target: STATE_IMPLEMENTATION_TARGET,
          tdd: STATE_TDD_FILE, content: STATE_IMPLEMENTATION_BYTES },
        { role: "fsd-test", owner: STATE_MODULE_TEST, ownerFile: STATE_FSD_FILE, target: STATE_MODULE_TARGET,
          content: "require('node:assert/strict').equal(require('../src/display.cjs').display('confirmed'), 'confirmed');\n" },
        { role: "tdd-test", owner: STATE_UNIT_TEST, ownerFile: STATE_TDD_FILE, target: STATE_UNIT_TARGET,
          content: "require('node:assert/strict').throws(() => require('../src/display.cjs').display(null), TypeError);\n" },
      ] as const;
      const issued: Awaited<ReturnType<typeof writeStateArtifact>>[] = [];
      for (const artifact of artifacts) {
        issued.push(await writeStateArtifact(project, { owner: artifact.owner }, artifact.target, artifact.content));
      }
      const before = snapshot(root);
      const state = stateData(await queryProjectState({ project }), "actual state with all three receipts");
      const json = stateData(renderState({ state, format: "json" }), "direct artifact JSON");
      const markdown = stateData(renderState({ state }), "direct artifact Markdown");
      if (json.format !== "json" || markdown.format !== "markdown") throw new Error("Unexpected state display format");
      expect(json.state.version).toMatchObject({ version: NEW_VERSION, phase: "tdd-confirm" });
      expect(json.state.generation?.deliveries).toHaveLength(3);
      expect(json.state.generation?.receipts).toHaveLength(3);
      expect(json.state.generation?.check).toMatchObject({ passed: true, issues: [] });
      for (const [index, artifact] of artifacts.entries()) {
        const { owner, ownerFile, target, role } = artifact;
        const original = issued[index]!;
        expect(semantic.artifacts).toContainEqual({ owner, target });
        const delivery = json.state.generation?.deliveries.find((entry) => entry.id === original.delivery.id);
        const receipt = json.state.generation?.receipts.find((entry) => entry.id === original.receipt.id);
        expect(delivery).toMatchObject({ owner, ownerFile, target, version, active: true });
        expect(receipt).toMatchObject({ owner, ownerFile, target, version, active: true,
          deliveryId: original.delivery.id, artifactSha256: stateHash(artifact.content) });
        if ("tdd" in artifact) {
          expect(delivery?.tdd).toBe(artifact.tdd);
          expect(receipt?.tdd).toBe(artifact.tdd);
        } else {
          expect(delivery).not.toHaveProperty("tdd");
          expect(receipt).not.toHaveProperty("tdd");
        }
        expect(markdown.content.split("\n")).toContain(`| ${role} | ${owner} | ${ownerFile} | ${target} | 交付、写入回执 |`);
      }
      expect(snapshot(root)).toEqual(before);
      const saved = stateData(await OwnerState.saveStateView({ project, state, output: STATE_OUTPUT }), "save direct artifact state");
      expect(saved).toEqual({ path: path.resolve(root, STATE_OUTPUT), sha256: stateHash(markdown.content) });
      expectOnlyDisplayChanged(root, before, markdown.content);
      expect(await readOnlyAsync(root, () => queryProjectState({ project }))).toEqual({ ok: true, data: state });

      const missingOwnerFile = structuredClone(state);
      const moduleReceipt = missingOwnerFile.generation?.receipts.find(({ owner }) => owner === STATE_MODULE_TEST);
      if (moduleReceipt === undefined) throw new Error("Missing module TEST receipt fixture");
      delete moduleReceipt.ownerFile;
      for (const format of ["json", "markdown"] as const) {
        expect(renderState({ state: missingOwnerFile, format })).toMatchObject({ ok: false, code: "USAGE_ERROR" });
      }
      moduleReceipt.ownerFile = STATE_TDD_FILE;
      expect(renderState({ state: missingOwnerFile, format: "json" })).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    });
  });

  it("renders original history while a real graph conversion keeps its new pending ownership fields", { timeout: 120_000 }, async () => {
    await nativeStateFixture(async ({ root, project }) => {
      await openHistoricalStateFixture(project);
      await designHistoricalStateArtifacts(project);
      const historicRef = { kind: "version", id: NEW_VERSION } as const;
      expect(stateData(await readSpecSnapshot({ project, version: historicRef }), "actual original graph").graphSchema).toBeUndefined();
      const implementation = await writeStateArtifact(project, { tdd: STATE_TDD_FILE }, STATE_IMPLEMENTATION_TARGET, STATE_IMPLEMENTATION_BYTES);
      const historicalTestBytes = `const assert = require('node:assert/strict');
const { display } = require('../src/display.cjs');
switch (process.argv[2]) {
  case 'state_module': assert.equal(display('confirmed'), 'confirmed'); break;
  case 'state_test_quality': assert.equal(typeof display, 'function'); break;
  case 'state_unit': assert.throws(() => display(null), TypeError); break;
  default: assert.fail('Unrecognized historical test run');
}
`;
      const historicalTest = await writeStateArtifact(project, { tdd: HISTORICAL_TEST_FILE }, STATE_MODULE_TARGET, historicalTestBytes);
      await mergeHistoricalStateFixture(project);
      const preflight = stateData(await readMigrationPreflight({ project }), "preflight the original state graph");
      expect(preflight).toMatchObject({ sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2", eligible: true });
      stateData(await openVersion({ project, version: MIGRATED_VERSION, migration: { protocol: "spec-migration/1",
        baselineFingerprint: preflight.baselineFingerprint } }), "open the actual state graph conversion");

      const before = snapshot(root);
      const historical = stateData(await queryHistory({ project, version: NEW_VERSION }), "version-scoped historical generation");
      const historicalState = stateData(await queryProjectState({ project, version: NEW_VERSION }), "explicit original state");
      const historicalJSON = stateData(renderState({ state: historicalState, format: "json" }), "historical JSON");
      const historicalMarkdown = stateData(renderState({ state: historicalState }), "historical Markdown");
      if (historicalJSON.format !== "json" || historicalMarkdown.format !== "markdown") throw new Error("Missing original state formats");
      expect(historicalJSON.state.version).toMatchObject({ version: NEW_VERSION, phase: "merged" });
      expect(historicalJSON.state.generation).toEqual(historical.generation);
      expect(historicalJSON.state.generation?.receipts).toHaveLength(2);
      for (const [issued, tdd, target, bytes] of [
        [implementation, STATE_TDD_FILE, STATE_IMPLEMENTATION_TARGET, STATE_IMPLEMENTATION_BYTES],
        [historicalTest, HISTORICAL_TEST_FILE, STATE_MODULE_TARGET, historicalTestBytes],
      ] as const) {
        const delivery = historicalJSON.state.generation?.deliveries.find(({ id }) => id === issued.delivery.id);
        const receipt = historicalJSON.state.generation?.receipts.find(({ id }) => id === issued.receipt.id);
        expect(delivery).toMatchObject({ tdd, target, version: historicRef });
        expect(receipt).toMatchObject({ tdd, target, version: historicRef, deliveryId: issued.delivery.id,
          artifactSha256: stateHash(bytes) });
        expect(delivery).not.toHaveProperty("ownerFile");
        expect(receipt).not.toHaveProperty("ownerFile");
        expect(historicalMarkdown.content.split("\n")).toContain(`| legacy-tdd | - | ${tdd} | ${target} | 交付、写入回执 |`);
      }

      const current = stateData(await queryProjectState({ project }), "actual conversion state");
      const currentJSON = stateData(renderState({ state: current, format: "json" }), "conversion JSON");
      const currentMarkdown = stateData(renderState({ state: current }), "conversion Markdown");
      if (currentJSON.format !== "json" || currentMarkdown.format !== "markdown") throw new Error("Missing conversion state formats");
      expect(currentJSON.state.version).toMatchObject({ version: MIGRATED_VERSION, basedOn: NEW_VERSION, phase: "empty" });
      const conversion = currentJSON.state.version?.migration;
      expect(conversion?.baselineFingerprint).toBe(preflight.baselineFingerprint);
      expect(conversion?.artifactStates).toEqual(expect.arrayContaining([
        { sourcePath: STATE_IMPLEMENTATION_TARGET, targetOwnerChunk: null, action: "regenerate", status: "pending",
          beforeSha256: stateHash(STATE_IMPLEMENTATION_BYTES), currentSha256: stateHash(STATE_IMPLEMENTATION_BYTES), evidenceId: null },
        { sourcePath: STATE_MODULE_TARGET, targetOwnerChunk: null, action: "regenerate", status: "pending",
          beforeSha256: stateHash(historicalTestBytes), currentSha256: stateHash(historicalTestBytes), evidenceId: null },
      ]));
      expect(conversion?.artifactStates.every((entry) => !("targetTddRoot" in entry))).toBe(true);
      expect(currentJSON.state.generation?.receipts).toEqual([]);
      expect(currentMarkdown.content).toContain(`# AIT State — ${MIGRATED_VERSION}`);
      expect(currentMarkdown.content).toContain(`MIGRATION_ARTIFACT_PENDING — ${STATE_MODULE_TARGET}`);
      expect(currentMarkdown.content).not.toContain("legacy-tdd");
      expect(snapshot(root)).toEqual(before);
    }, false);
  });

  it("saves the fixed Markdown display and preserves complete state, semantic sources and lifecycle", { timeout: 120_000 }, async () => {
    await nativeStateFixture(async ({ root, home, project }) => {
      const actual = stateData(await readOnlyAsync(root, () => queryProjectState({ project })), "actual State before save");
      const semanticBefore = stateData(await readOnlyAsync(root, () => readSpecSnapshot({ project, version: { kind: "version", id: NEW_VERSION } })), "semantic source before save");
      const lifecycleBefore = stateData(await readOnlyAsync(root, () => readLayerLifecycleView({ project, version: NEW_VERSION })), "lifecycle before save");
      const versionBefore = stateData(await readOnlyAsync(root, () => readVersionSnapshot({ project, version: NEW_VERSION })), "version before save");
      const rendered = stateData(OwnerState.renderState({ state: actual }), "default Markdown before save");
      if (rendered.format !== "markdown") throw new Error("Expected default Markdown display");
      const before = snapshot(root), homeBefore = snapshot(home);
      const saved = stateData(await OwnerState.saveStateView({ project, state: actual, output: STATE_OUTPUT }), "ordinary fixed display save");
      expect(saved).toEqual({ path: path.resolve(root, STATE_OUTPUT), sha256: stateHash(rendered.content) });
      expect(fs.readFileSync(saved.path, "utf8")).toBe(rendered.content);
      expectOnlyDisplayChanged(root, before, rendered.content);
      expect(snapshot(home)).toEqual(homeBefore);
      expect(await readOnlyAsync(root, () => readSpecSnapshot({ project, version: { kind: "version", id: NEW_VERSION } })))
        .toEqual({ ok: true, data: semanticBefore });
      expect(await readOnlyAsync(root, () => readLayerLifecycleView({ project, version: NEW_VERSION })))
        .toEqual({ ok: true, data: lifecycleBefore });
      expect(await readOnlyAsync(root, () => readVersionSnapshot({ project, version: NEW_VERSION })))
        .toEqual({ ok: true, data: versionBefore });
      expect(await readOnlyAsync(root, () => queryProjectState({ project }))).toEqual({ ok: true, data: actual });
      expect(OwnerState.renderState({ state: actual, format: "json" }))
        .toEqual({ ok: true, data: { format: "json", state: actual } });
      const savedTree = snapshot(root);
      expect(await OwnerState.saveStateView({ project, state: actual, format: "markdown", output: STATE_OUTPUT }))
        .toEqual({ ok: true, data: saved });
      expect(snapshot(root)).toEqual(savedTree); expect(snapshot(home)).toEqual(homeBefore);
    });
  });
});

describe("state source errors", () => {
  it("reports conflicting active versions while keeping explicit selection usable", () => {
    const root = fixture();
    seedVersion(root); seedVersion(root, "v0.11");
    for (const operation of [
      () => loadVersionState(root),
      () => renderState(root, undefined, "json"),
      () => renderState(root, null, "markdown"),
      () => saveState(root),
    ]) {
      expect(() => readOnly(root, () => operation())).toThrowError(expect.objectContaining({ code: "ACTIVE_VERSION_CONFLICT" }));
    }
    expect(readOnly(root, () => loadVersionState(root, VERSION))).toEqual(expectedMixed);
  });

  it("reports invalid metadata rather than treating it as an empty or missing version", () => {
    const root = fixture(); seedVersion(root);
    const source = path.join(root.meta, "versions", VERSION + ".yaml");
    fs.writeFileSync(source, fs.readFileSync(source, "utf8").replace(/^phase:.*$/m, "phase: invalid-phase"));
    for (const operation of [
      () => loadVersionState(root),
      () => loadVersionState(root, VERSION),
      () => renderState(root, VERSION, "json"),
      () => renderState(root, VERSION, "markdown"),
      () => saveState(root, VERSION),
    ]) {
      expect(() => readOnly(root, () => operation())).toThrowError(expect.objectContaining({
        code: "SCHEMA_VALIDATION_ERROR", message: expect.stringContaining("phase"),
      }));
    }
  });

  it("reports an unreadable version index without hiding its source failure", () => {
    const root = fixture(); seedVersion(root);
    const source = path.join(root.meta, "chunks-index-" + VERSION + ".yaml");
    fs.writeFileSync(source, "chunks: invalid-index\n");
    for (const operation of [
      () => loadVersionState(root),
      () => renderState(root, VERSION, "json"),
      () => renderState(root, VERSION, "markdown"),
      () => saveState(root, VERSION),
    ]) {
      expect(() => readOnly(root, () => operation())).toThrowError(expect.objectContaining({
        code: "INDEX_UNREADABLE", message: expect.stringContaining(source),
      }));
    }
  });
});

describe("state read model", () => {
  it("reads exact metadata, state/layer IDs, counts and actions without changing any bytes", () => {
    const root = fixture();
    seedVersion(root, "v0.9", { phase: "merged", merged_at: TIME });
    seedVersion(root);
    const first = readOnly(root, () => loadVersionState(root));
    expect(first).toEqual(expectedMixed);
    expect(readOnly(root, () => loadVersionState(root))).toEqual(first);
    expect(readOnly(root, () => loadVersionState(root, VERSION))).toEqual(first);
  });

  it.each(["no versions", "only merged versions"])("rejects implicit selection with NO_VERSION: %s", (scenario) => {
    const root = fixture();
    if (scenario === "only merged versions") seedVersion(root, "v0.9", { phase: "merged", merged_at: TIME });
    for (const operation of [
      () => loadVersionState(root),
      () => renderState(root, undefined, "json"),
      () => renderState(root, null, "markdown"),
      () => saveState(root),
    ]) {
      expect(() => readOnly(root, () => operation())).toThrowError(expect.objectContaining({ code: "NO_VERSION" }));
    }
  });

  it("rejects an explicit unknown version without falling back to the active version", () => {
    const root = fixture();
    seedVersion(root);
    for (const operation of [
      () => loadVersionState(root, "v9.99"),
      () => renderState(root, "v9.99", "json"),
      () => renderState(root, "v9.99", "markdown"),
      () => saveState(root, "v9.99"),
    ]) {
      expect(() => readOnly(root, () => operation())).toThrowError(expect.objectContaining({ code: "VERSION_NOT_FOUND" }));
    }
  });

  it.each([
    { phase: "merged" as const, merged_at: null },
    { phase: "coding" as const, merged_at: TIME },
  ])("explicitly reads a merged version ($phase, $merged_at) while another version is active", (meta) => {
    const root = fixture();
    seedVersion(root);
    seedVersion(root, "v0.9", { ...meta, title: "Archived", impl_locked: true }, [
      chunk("[PRD]-archived", "prd/archived", "committed", "add"),
    ]);
    const expected: StatePanel = {
      version: "v0.9", title: "Archived", phase: meta.phase, prd_locked: true, impl_locked: true, merged: true,
      working: [], staged: [], committed: ["[PRD]-archived"], by_action: { add: 1 },
      prd_chunks: ["[PRD]-archived"], fsd_chunks: [], tdd_chunks: [],
      counts: { working: 0, staged: 0, committed: 1, prd: 1, fsd: 0, tdd: 0 },
    };
    expect(readOnly(root, () => loadVersionState(root, "v0.9"))).toEqual(expected);
    expect(readOnly(root, () => renderState(root, "v0.9", "json"))).toEqual(expected);
    const markdown = readOnly(root, () => renderState(root, "v0.9", "markdown"));
    expect(markdown).toMatchObject({ version: "v0.9", format: "markdown", content: expect.stringContaining("[PRD]-archived") });
    expect(readOnly(root, () => loadVersionState(root))).toEqual(expectedMixed);
  });

  it("represents an empty version with null title, unlocked metadata and zero counts", () => {
    const root = fixture();
    seedVersion(root, VERSION, { phase: "empty", title: null, prd_locked: false }, []);
    const panel = readOnly(root, () => loadVersionState(root));
    expect(panel).toEqual({
      version: VERSION, title: null, phase: "empty", prd_locked: false, impl_locked: false, merged: false,
      working: [], staged: [], committed: [], by_action: {}, prd_chunks: [], fsd_chunks: [], tdd_chunks: [],
      counts: { working: 0, staged: 0, committed: 0, prd: 0, fsd: 0, tdd: 0 },
    });
    const markdown = readOnly(root, () => renderMarkdown(panel));
    expect(markdown.match(/^\| (?:working|staged|committed) \| 0 \| - \|$/gm)).toHaveLength(9);
    expect(markdown).not.toMatch(/\[(?:PRD|FSD|TDD)\]-/);
  });
});

describe("state rendering", () => {
  it("returns the actual structured panel for JSON and a Markdown wrapper for Markdown", () => {
    const root = fixture();
    seedVersion(root);
    expect(readOnly(root, () => renderState(root, VERSION, "json"))).toEqual(expectedMixed);
    const panel = readOnly(root, () => loadVersionState(root));
    const content = readOnly(root, () => renderMarkdown(panel));
    expect(readOnly(root, () => renderState(root, undefined, "markdown"))).toEqual({ version: VERSION, format: "markdown", content });
  });

  it("renders only phase and current-version layer/state tables, excluding history and graph data", () => {
    const root = fixture();
    seedVersion(root);
    seedVersion(root, "v0.9", { phase: "merged", merged_at: TIME }, [
      chunk("[PRD]-archived", "prd/archived", "committed", "add"),
    ]);
    const panel = readOnly(root, () => loadVersionState(root));
    const markdown = readOnly(root, () => renderMarkdown(panel));
    expect(markdown.match(/^#{1,3} .+$/gm)).toEqual([
      `# AIT State — ${VERSION}`, "## 当前执行阶段", "## 当前版本 Chunk", "### PRD", "### FSD", "### TDD",
    ]);
    expect(markdown.match(/^- .+$/gm)).toEqual(["- Phase: `tdd-creating`"]);
    const tables = markdown.split(/^### /m).slice(1).map((section) => ({
      layer: section.split("\n")[0],
      rows: section.split("\n").filter((line) => /^\| (working|staged|committed) \|/.test(line))
        .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim())),
    }));
    expect(tables).toEqual([
      { layer: "PRD", rows: [["working", "1", "`[PRD]-feature`"], ["staged", "0", "-"], ["committed", "1", "`[PRD]-legacy`"]] },
      { layer: "FSD", rows: [["working", "0", "-"], ["staged", "1", "`[FSD]-service:TEST`"], ["committed", "0", "-"]] },
      { layer: "TDD", rows: [["working", "2", "`[TDD]-runner`, `[TDD]-obsolete`"], ["staged", "1", "`[TDD]-worker`"], ["committed", "1", "`[TDD]-contract`"]] },
    ]);
    expect(markdown).not.toMatch(/TITLE_ONLY|HEADING_ONLY|SUMMARY_ONLY|DOCUMENT_ONLY|BASELINE_ONLY|HISTORY_ONLY|GRAPH_ONLY|chg-old|commit-old/);
    expect(markdown).not.toMatch(/\[PRD\]-baseline|\[PRD\]-archived|graph_only|spec:|specgraph|derives|details|depends_on|edges?|历史|孤立/i);
  });

  it("distinguishes a later valid phase and changed indexed chunks without using stale documents", () => {
    const root = fixture();
    seedVersion(root);
    const beforeJson = readOnly(root, () => renderState(root, VERSION, "json"));
    const beforeMarkdown = readOnly(root, () => renderState(root, VERSION, "markdown"));
    seedVersion(root, VERSION, { phase: "coding", impl_locked: true }, [
      chunk("[TDD]-worker", "tdd/worker", "committed", "modify"),
    ]);
    const panel = readOnly(root, () => renderState(root, VERSION, "json"));
    expect(panel).toEqual({
      version: VERSION, title: expectedMixed.title, phase: "coding", prd_locked: true, impl_locked: true, merged: false,
      working: [], staged: [], committed: ["[TDD]-worker"], by_action: { modify: 1 },
      prd_chunks: [], fsd_chunks: [], tdd_chunks: ["[TDD]-worker"],
      counts: { working: 0, staged: 0, committed: 1, prd: 0, fsd: 0, tdd: 1 },
    });
    const markdown = readOnly(root, () => renderState(root, VERSION, "markdown"));
    expect(panel).not.toEqual(beforeJson);
    expect(markdown).not.toEqual(beforeMarkdown);
    expect(markdown).toMatchObject({ content: expect.stringContaining("- Phase: `coding`") });
    if (!("content" in markdown)) throw new Error("Expected Markdown wrapper");
    expect(markdown.content).toContain("| committed | 1 | `[TDD]-worker` |");
    expect(markdown.content).not.toMatch(/\[PRD\]-feature|\[TDD\]-runner/);
  });
});

describe("state persistence", () => {
  it.each([
    { label: "implicit active version, new file", selected: undefined, existing: false },
    { label: "explicit active version, old file", selected: VERSION, existing: true },
    { label: "explicit merged version, old file", selected: "v0.9", existing: true },
  ])("saves only state.md, returns its path and is byte-stable: $label", ({ selected, existing }) => {
    const root = fixture();
    seedVersion(root);
    seedVersion(root, "v0.9", { phase: "merged", merged_at: TIME }, [
      chunk("[PRD]-archived", "prd/archived", "committed", "add"),
    ]);
    const version = selected ?? VERSION;
    const relative = `versions/${version}/state.md`;
    const target = path.join(root.root, relative);
    if (existing) fs.writeFileSync(target, "# Stale state\r\n");
    const panel = readOnly(root, () => loadVersionState(root, selected));
    const content = readOnly(root, () => renderMarkdown(panel));
    const expected = snapshot(root.root);
    expected.set(relative, Buffer.from(content, "utf8"));
    expect(saveState(root, selected)).toBe(target);
    expect(fs.readFileSync(target, "utf8")).toBe(content);
    expect(snapshot(root.root)).toEqual(expected);
    expect(saveState(root, selected)).toBe(target);
    expect(snapshot(root.root)).toEqual(expected);
  });

  it("creates the missing version directory for an empty version without changing metadata or indexes", () => {
    const root = fixture();
    seedVersion(root, VERSION, { phase: "empty", title: null, prd_locked: false }, []);
    const directory = path.join(root.root, "versions", VERSION);
    expect(fs.existsSync(directory)).toBe(false);
    const panel = readOnly(root, () => loadVersionState(root));
    const content = readOnly(root, () => renderMarkdown(panel));
    const expected = snapshot(root.root);
    expected.set(`versions/${VERSION}/`, null);
    expected.set(`versions/${VERSION}/state.md`, Buffer.from(content, "utf8"));
    expect(saveState(root)).toBe(path.join(directory, "state.md"));
    expect(snapshot(root.root)).toEqual(expected);
  });
});
