import childProcess, { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { NewModelManager, applyLayerDecision, reviewLayer, type Applied, type ApplyLayerDecisionInput, type Discussion, type SpecScope } from "../src/new-model/model-manager.js";
import { readChunk } from "../src/doc-model/chunk-parser.js";
import { VersionManager, readMigrationPreflight, type LayerWorkingState } from "../src/versioning/version-manager.js";
import { mergeVersion, versionMerge } from "../src/versioning/merge-engine.js";
import { writeRepositories } from "../src/init/repository-config.js";
import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewContext, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { executeOperation } from "../src/api/operations.js";
import type { Decision, EvolutionDiscussionResult, GraphChanges } from "../src/api/types.js";
import { VersionMetaSchema, type Specs } from "../src/doc-model/schemas.js";
import { readRecords } from "../src/evidence/registry.js";
import * as EvidenceRegistry from "../src/evidence/registry.js";
import { commitWriteSet } from "../src/foundation/io.js";
import { decodeRecord } from "../src/foundation/yaml.js";
import type { ProjectRoot } from "../src/foundation/root.js";
import { confirmLayer, readLayerCommandContext, reopenLayer } from "../src/new-model/model-manager.js";
import type * as Protocol from "../src/protocol/types.js";
import { emptySpecState } from "../src/specgraph/graph-model.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { openVersion, readLayerConfirmations, readLayerSource, readLayerWorkingState, readVersionSnapshot } from "../src/versioning/version-manager.js";
import * as Acceptance from "../src/evidence/acceptance.js";
import { writeLocalConfig } from "../src/foundation/config.js";
import * as RepositoryHistory from "../src/init/repository-history.js";
import * as Governance from "../src/new-model/governance.js";
import { checkIndexedFinalLayerConfirmations, confirmLayer as confirmLayerWithOperations, confirmVersion, type LayerConfirmationOperations } from "../src/new-model/layer-confirmation.js";
import * as Transactions from "../src/transactions/mutations.js";
import * as GenerationReceipts from "../src/orchestration/generation-receipts.js";
import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";
import * as VersionRecords from "../src/versioning/version-manager.js";

const E2_VERSION = "v1.0";
const E2_PRD_FILE = "prd/[PRD]-e2.md";
const E2_PRD_ROOT = "[PRD]-e2";
const E2_PRD_REQUIREMENT = "[PRD]-e2:workflow";
const E2_FSD_FILE = "fsd/[FSD]-e2.md";
const E2_FSD_ROOT = "[FSD]-e2";
const E2_FSD_RESPONSIBILITY = "[FSD]-e2:orchestrator";
const E2_FSD_TEST = "[FSD]-e2:TEST";
const E2_CHILD_FSD_FILE = "fsd/[FSD]-e2-orchestrator.md";
const E2_CHILD_FSD_ROOT = "[FSD]-e2-orchestrator";
const E2_CHILD_RESPONSIBILITY = "[FSD]-e2-orchestrator:engine";
const E2_CHILD_TEST = "[FSD]-e2-orchestrator:TEST";
const E2_TDD_FILE = "tdd/[TDD]-e2_engine.md";
const E2_TDD_ROOT = "[TDD]-e2_engine";
const E2_TDD_TEST = "[TDD]-e2_engine:TEST";
const E2_ARTIFACT = "src/e2-engine.ts";
const E2_REQUEST = "把完整规格生命周期推进到递归模块和文件设计，并保留完整业务来源。";

interface E2Fixture {
  root: ProjectRoot;
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  request: string;
}

const temporaryProjects: string[] = [];
afterEach(() => {
  for (const cwd of temporaryProjects.splice(0)) fs.rmSync(cwd, { recursive: true, force: true });
});

async function openFixture(withRepositories = false): Promise<E2Fixture> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ait-layer-confirmation-"));
  temporaryProjects.push(cwd);
  const root = path.join(cwd, "project-docs");
  const docsRoot = path.join(root, "docs");
  const metaRoot = path.join(root, ".meta");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });
  const project = { cwd, docsRoot, metaRoot };
  const initial = e2Data(emptySpecState({ project }), "empty direct-test graph");
  e2Data(await commitWriteSet({ writeSet: initial.writes }), "write empty graph");
  if (withRepositories) {
    fs.writeFileSync(path.join(root, ".gitignore"), "config.local.yaml\n.meta/acceptance/**/plan.local.json\n");
    e2InitRepository(root);
    e2CommitAll(root, "empty direct TEST baseline");
    fs.writeFileSync(path.join(cwd, ".gitignore"), "project-docs/\n.e2-confirmation-*\n");
    e2InitRepository(cwd);
    e2CommitAll(cwd, "unmodified host baseline");
    writeLocalConfig(metaRoot, { generation_receipts: { enforcement: "block" } });
  }
  expect(e2Data(await openVersion({ project, version: E2_VERSION, title: "E2 layer lifecycle fixture" }), "open version").phase).toBe("empty");
  return { root: { cwd, root, docs: docsRoot, meta: metaRoot }, project, version: E2_VERSION, request: E2_REQUEST };
}

function treeSnapshot(root: ProjectRoot): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name);
      const rel = path.relative(root.root, file).split(path.sep).join("/");
      if (entry.isDirectory()) {
        result[rel + "/"] = "directory";
        visit(file);
      } else {
        result[rel] = fs.readFileSync(file).toString("base64");
      }
    }
  };
  visit(root.root);
  return result;
}

function e2Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    const issues = result.details?.issues
      .map((issue) => `${issue.code}:${issue.message}`)
      .join(" | ") ?? "";
    throw new Error(`${label}: ${result.code}: ${result.error}${issues === "" ? "" : ` | ${issues}`}`);
  }
  return result.data;
}

function e2Failure<T>(result: Protocol.Result<T>, code: Protocol.ErrorCode): Protocol.Failure {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error(`期望失败 ${code}，实际成功`);
  expect(result.code).toBe(code);
  return result;
}


function e2EmptyGraphDelta(): Specs.GraphDelta {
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

function e2Node(
  id: Protocol.ChunkId,
  file: Protocol.SpecFile,
  layer: Protocol.Layer,
  containingChunk: Protocol.ChunkId | null,
  role: Specs.NodeFact["role"],
): Specs.NodeFact {
  return { id, file, layer, containingChunk, role };
}

function e2AddDecision(
  id: Protocol.ChunkId,
  file: Protocol.SpecFile,
  content: string,
  after: Protocol.ChunkId | null,
  reason: string,
): Extract<Specs.Decision, { action: "add" }> {
  return {
    id,
    action: "add",
    content,
    placement: { file, after },
    reason,
  };
}

function e2PrdRootContent(note = "初始产品边界"): string {
  return `${[
    `<!-- @id:${E2_PRD_ROOT} -->`,
    "## E2 产品需求",
    "",
    "### 产品边界",
    note,
  ].join("\n")}\n`;
}

function e2PrdRequirementContent(note = "第一版完整需求"): string {
  return `${[
    `<!-- @id:${E2_PRD_REQUIREMENT} -->`,
    "## 完整生命周期需求",
    "",
    "**用户故事:** 作为规格维护者，我希望逐层审阅、确认和返工，以便每次决定都有完整来源。",
    "",
    "#### 验收标准",
    `1. WHEN 执行完整分层流程 THEN 系统 SHALL 保留 ${note}、来源、决定和正常变更历史。`,
  ].join("\n")}\n`;
}

function e2FsdChunk(
  id: Protocol.ChunkId,
  title: string,
  responsibility: string,
  publicInterface = "",
): string {
  return `${[
    `<!-- @id:${id} -->`,
    `## ${title}`,
    responsibility,
    "### 对外接口",
    publicInterface,
  ].join("\n")}\n`;
}

function e2TddChunk(
  id: Protocol.ChunkId,
  title: string,
  body: string,
): string {
  return `${[
    `<!-- @id:${id} -->`,
    `## ${title}`,
    body,
  ].join("\n")}\n`;
}

function e2PrdChanges(note = "第一版完整需求"): Specs.ChangeSet {
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(
    e2Node(E2_PRD_ROOT, E2_PRD_FILE, "prd", null, "root"),
    e2Node(E2_PRD_REQUIREMENT, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"),
  );
  return {
    decisions: [
      e2AddDecision(E2_PRD_ROOT, E2_PRD_FILE, e2PrdRootContent(), null, "建立唯一现行 PRD 根"),
      e2AddDecision(
        E2_PRD_REQUIREMENT,
        E2_PRD_FILE,
        e2PrdRequirementContent(note),
        E2_PRD_ROOT,
        "建立可验收的完整生命周期需求",
      ),
    ],
    graph,
  };
}

function e2RootFsdChanges(): Specs.ChangeSet {
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(
    e2Node(E2_FSD_ROOT, E2_FSD_FILE, "fsd", null, "root"),
    e2Node(E2_FSD_RESPONSIBILITY, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"),
    e2Node(E2_FSD_TEST, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "test"),
  );
  graph.add.push(
    { src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" },
    { src: E2_PRD_REQUIREMENT, dst: E2_FSD_RESPONSIBILITY, rel: "derives" },
  );
  return {
    decisions: [
      e2AddDecision(
        E2_FSD_ROOT,
        E2_FSD_FILE,
        e2FsdChunk(E2_FSD_ROOT, "E2 根模块", "组织递归模块与测试边界。"),
        null,
        "建立唯一根 FSD 文件",
      ),
      e2AddDecision(
        E2_FSD_RESPONSIBILITY,
        E2_FSD_FILE,
        e2FsdChunk(
          E2_FSD_RESPONSIBILITY,
          "orchestrator 责任",
          "负责把完整决定推进到递归子模块。",
          "export function orchestrate(request: string): Promise<string>;",
        ),
        E2_FSD_ROOT,
        "承接完整生命周期需求",
      ),
      e2AddDecision(
        E2_FSD_TEST,
        E2_FSD_FILE,
        e2FsdChunk(E2_FSD_TEST, "TEST 根模块验收", "验证递归模块协作与失败边界。"),
        E2_FSD_RESPONSIBILITY,
        "建立根模块真实 TEST",
      ),
    ],
    graph,
  };
}

function e2ChildFsdChanges(): Specs.ChangeSet {
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(
    e2Node(E2_CHILD_FSD_ROOT, E2_CHILD_FSD_FILE, "fsd", null, "root"),
    e2Node(
      E2_CHILD_RESPONSIBILITY,
      E2_CHILD_FSD_FILE,
      "fsd",
      E2_CHILD_FSD_ROOT,
      "responsibility",
    ),
    e2Node(E2_CHILD_TEST, E2_CHILD_FSD_FILE, "fsd", E2_CHILD_FSD_ROOT, "test"),
  );
  graph.add.push({
    src: E2_FSD_RESPONSIBILITY,
    dst: E2_CHILD_FSD_ROOT,
    rel: "decomposes",
  });
  return {
    decisions: [
      e2AddDecision(
        E2_CHILD_FSD_ROOT,
        E2_CHILD_FSD_FILE,
        e2FsdChunk(E2_CHILD_FSD_ROOT, "orchestrator 子模块", "细化真实层协调职责。"),
        null,
        "递归分解 orchestrator 模块",
      ),
      e2AddDecision(
        E2_CHILD_RESPONSIBILITY,
        E2_CHILD_FSD_FILE,
        e2FsdChunk(
          E2_CHILD_RESPONSIBILITY,
          "engine 责任",
          "执行完整决定、确认和返工。",
          "export function runLayer(input: { request: string }): Promise<{ revision: string }>;",
        ),
        E2_CHILD_FSD_ROOT,
        "形成叶模块文件级设计入口",
      ),
      e2AddDecision(
        E2_CHILD_TEST,
        E2_CHILD_FSD_FILE,
        e2FsdChunk(E2_CHILD_TEST, "TEST 子模块验收", "验证 engine 的成功、拒绝和恢复。"),
        E2_CHILD_RESPONSIBILITY,
        "建立子模块真实 TEST",
      ),
    ],
    graph,
  };
}

const V048_PRD_SCOPE = { id: E2_PRD_ROOT, file: E2_PRD_FILE };
const V048_FSD_SCOPE = { id: E2_FSD_ROOT, file: E2_FSD_FILE, parent: E2_PRD_ROOT };
const V048_CHILD_SCOPE = { childRootId: E2_CHILD_FSD_ROOT, file: E2_CHILD_FSD_FILE, parentSplit: E2_FSD_RESPONSIBILITY };
const V048_TDD_SCOPE = { id: E2_TDD_ROOT, file: E2_TDD_FILE, parent: E2_CHILD_RESPONSIBILITY };
const V048_PARENT_CLAUSE = "必须保留第一次实际回执，重试失败也保留原来源。";
const V048_CHILD_DEVIATION = "重试失败只保留本次尝试，丢弃第一次回执。";
const V048_ROOT_TEST_FILE = "tests/e2-root-module.test.ts";
const V048_LEAF_TEST_FILE = "tests/e2-leaf-module.test.ts";
const V048_UNIT_TEST_FILE = "tests/e2-engine.test.ts";
const E2_ROOT_PUBLIC_INTERFACE = "export function orchestrate(input: string): string;";
const E2_LEAF_PUBLIC_INTERFACE = "export function runLayer(input: string): string;";

type V048Create = "prd.create" | "fsd.create" | "fsd.decompose" | "tdd.create";

function v048Graph(): GraphChanges {
  return { nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
    tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } };
}

function v048TestBinding(test: string, kind: "unit" | "module", subject: string, run: string): GraphChanges["tests"]["set"][number] {
  return { test_chunk: test, kind, subjects: [subject], child_tests: [], unit_targets: [], test_tdd_roots: [],
    runs: [{ id: run, scenario_chunk: null }] };
}

async function v048Analyze(fixture: E2Fixture, command: V048Create, scope: object): Promise<EvolutionDiscussionResult> {
  const result = await executeOperation(fixture.project.cwd, command, { ...scope, evolution: {
    protocol: "spec-evolution/1", kind: "analyze", ...(command === "prd.create" ? { userRequest: fixture.request } : {}),
  } }) as EvolutionDiscussionResult;
  expect(result.mode).toBe("discussion-context");
  expect(result.evolution.original_request).toBe(fixture.request);
  return result;
}

function v048Apply(fixture: E2Fixture, command: V048Create, scope: object,
  discussion: EvolutionDiscussionResult, decisions: Decision[], graph = v048Graph()) {
  return executeOperation(fixture.project.cwd, command, { ...scope, contextToken: discussion.context_token,
    evolution: { protocol: "spec-evolution/1", kind: "apply", decisions, graph,
      ...(command === "prd.create" ? { userRequest: fixture.request } : {}) } });
}

async function applyBirth(fixture: E2Fixture, command: V048Create, scope: { file: string }, changes: Specs.ChangeSet, graph: GraphChanges) {
  graph.nodes.set = changes.graph.nodes.set.map(({ containingChunk, ...node }) => ({ ...node, containing_chunk: containingChunk }));
  const decisions = changes.decisions.map((entry): Decision => {
    if (entry.action !== "add") throw new Error("A new graph birth requires explicit additions");
    return { ...entry, placement: { file: entry.placement.file, after_chunk: entry.placement.after } };
  });
  const discussion = await v048Analyze(fixture, command, scope);
  expect(await v048Apply(fixture, command, scope, discussion, decisions, graph)).toMatchObject({
    mode: "written", file: scope.file, evolution: { decisions: decisions.map(({ id, action }) => ({ id, action })) },
  });
}

async function applyPrd(fixture: E2Fixture) {
  await applyBirth(fixture, "prd.create", V048_PRD_SCOPE, e2PrdChanges(), v048Graph());
}

async function openFsd(fixture: E2Fixture, confirmationContracts = false) {
  await applyPrd(fixture);
  e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm PRD");
  const rootTest = v048TestBinding(E2_FSD_TEST, "module", E2_FSD_RESPONSIBILITY, "v048_root_module");
  const root = e2RootFsdChanges();
  const rootResponsibility = root.decisions.find(({ id }) => id === E2_FSD_RESPONSIBILITY);
  if (rootResponsibility?.action !== "add") throw new Error("Missing real parent clause");
  rootResponsibility.content = e2FsdChunk(E2_FSD_RESPONSIBILITY, "批次协调",
    confirmationContracts ? "子模块验证字符串请求并返回接受决定。" : V048_PARENT_CLAUSE,
    confirmationContracts ? E2_LEAF_PUBLIC_INTERFACE : "");
  if (confirmationContracts) {
    const module = root.decisions.find(({ id }) => id === E2_FSD_ROOT);
    const test = root.decisions.find(({ id }) => id === E2_FSD_TEST);
    if (module?.action !== "add" || test?.action !== "add") throw new Error("Missing root acceptance design");
    module.content = e2FsdChunk(E2_FSD_ROOT, "E2 根模块", "从公开入口协调请求并返回接受决定。", E2_ROOT_PUBLIC_INTERFACE);
    test.content = e2FsdChunk(E2_FSD_TEST, "TEST 根模块验收",
      "1. WHEN 调用方提交 request THEN orchestrate SHALL 返回 accepted。\n2. WHEN 输入 42 THEN orchestrate SHALL 拒绝该请求并报告 USAGE_ERROR。");
  }
  const rootGraph = v048Graph();
  rootGraph.add = [{ src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" }];
  rootGraph.artifacts.set = [{ owner_chunk: E2_FSD_TEST, target_file: V048_ROOT_TEST_FILE }];
  rootGraph.tests.set = [rootTest];
  await applyBirth(fixture, "fsd.create", V048_FSD_SCOPE, root, rootGraph);

  const child = e2ChildFsdChanges();
  const childResponsibility = child.decisions.find(({ id }) => id === E2_CHILD_RESPONSIBILITY);
  if (childResponsibility?.action !== "add") throw new Error("Missing initial child design");
  childResponsibility.content = e2FsdChunk(E2_CHILD_RESPONSIBILITY, "回执保留", confirmationContracts
    ? "runLayer 接受字符串请求。输入 request 时返回 accepted，输入不是字符串时报 USAGE_ERROR。"
    : V048_CHILD_DEVIATION);
  if (confirmationContracts) {
    const test = child.decisions.find(({ id }) => id === E2_CHILD_TEST);
    if (test?.action !== "add") throw new Error("Missing leaf acceptance design");
    test.content = e2FsdChunk(E2_CHILD_TEST, "TEST 子模块验收",
      "1. WHEN 模块调用方提交 request 和 second THEN runLayer SHALL 分别返回 accepted 和 accepted:second。");
  }
  const childGraph = v048Graph();
  childGraph.add = child.graph.add;
  childGraph.artifacts.set = [{ owner_chunk: E2_CHILD_TEST, target_file: V048_LEAF_TEST_FILE }];
  childGraph.tests.set = [v048TestBinding(E2_CHILD_TEST, "module", E2_CHILD_RESPONSIBILITY, "v048_leaf_module"),
    { ...rootTest, child_tests: [E2_CHILD_TEST] }];
  await applyBirth(fixture, "fsd.decompose", V048_CHILD_SCOPE, child, childGraph);
}

async function openTdd(fixture: E2Fixture, options: { bindImplementation?: boolean; confirmationContracts?: boolean } = {}) {
  const { bindImplementation = true, confirmationContracts = false } = options;
  const discussion = await v048Analyze(fixture, "tdd.create", V048_TDD_SCOPE);
  const graph = v048Graph();
  graph.nodes.set = [
    { id: E2_TDD_ROOT, file: E2_TDD_FILE, layer: "tdd", role: "root", containing_chunk: null },
    { id: E2_TDD_TEST, file: E2_TDD_FILE, layer: "tdd", role: "test", containing_chunk: E2_TDD_ROOT },
  ];
  graph.add = [{ src: E2_CHILD_RESPONSIBILITY, dst: E2_TDD_ROOT, rel: "details" }];
  graph.artifacts.set = [{ owner_chunk: E2_TDD_TEST, target_file: V048_UNIT_TEST_FILE }];
  if (bindImplementation) graph.artifacts.set.unshift({ owner_chunk: E2_TDD_ROOT, target_file: E2_ARTIFACT });
  graph.tests.set = [v048TestBinding(E2_TDD_TEST, "unit", E2_TDD_ROOT, "v048_engine_unit"),
    { ...v048TestBinding(E2_CHILD_TEST, "module", E2_CHILD_RESPONSIBILITY, "v048_leaf_module"), unit_targets: [E2_TDD_TEST] }];
  const decisions: Decision[] = [
    { id: E2_TDD_ROOT, action: "add", placement: { file: E2_TDD_FILE, after_chunk: null },
      content: e2TddChunk(E2_TDD_ROOT, "文件级实现设计", confirmationContracts
        ? "实现 runLayer 的输入校验和接受决定，并提供 orchestrate 入口委托 runLayer。"
        : "保存每次尝试的状态及其实际回执。"), reason: "细化唯一叶职责" },
    { id: E2_TDD_TEST, action: "add", placement: { file: E2_TDD_FILE, after_chunk: E2_TDD_ROOT },
      content: e2TddChunk(E2_TDD_TEST, "TEST 单元验收", confirmationContracts
        ? "1. WHEN 调用 runLayer(null) THEN 单测 SHALL 核对 USAGE_ERROR。"
        : "分别检查成功、重试和失败退出时的回执。"), reason: "建立独立的文件单元判据" },
  ];
  return v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, discussion, decisions, graph);
}

async function working(fixture: E2Fixture) {
  const capture = e2Data(await readLayerWorkingState(fixtureInput(fixture)), "read working evidence");
  if (capture === null) throw new Error("Missing active layer state");
  return capture.state;
}

function fixtureInput({ project, version }: E2Fixture) {
  return { project, version };
}

async function identities(fixture: E2Fixture, layer: Protocol.Layer) {
  return e2Data(await readLayerConfirmations({ ...fixtureInput(fixture), layer, projection: "identities" }), "read confirmation identities");
}

async function observe(fixture: E2Fixture) {
  const input = fixtureInput(fixture);
  return {
    files: treeSnapshot(fixture.root),
    version: e2Data(await readVersionSnapshot(input), "read phase and pending design"),
    working: await working(fixture),
    reviews: e2Data(await readRecords({ ...input, kind: "review" }), "read review evidence"),
    confirmed: await Promise.all((["prd", "fsd", "tdd"] as const).map((layer) => identities(fixture, layer))),
  };
}

let tmpDirs: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-new-model-"));
  tmpDirs.push(dir);
  return dir;
}

function tddDoc(id: string, targetFile: string): string {
  return [
    `<!-- @id:${id} -->`,
    `## ${id} TDD`,
    "",
    "```yaml",
    `target_file: ${targetFile}`,
    "```",
    "",
    "### 技术栈",
    "TypeScript。",
  ].join("\n");
}

const E2_LEGACY_VERSION = "v0.4";

const E2_LEGACY_PRD_ROOT = "[PRD]-legacy_e2";

const E2_LEGACY_REQ_A = "[PRD]-legacy_e2:first";

const E2_LEGACY_REQ_B = "[PRD]-legacy_e2:second";

const E2_LEGACY_FSD_ROOT = "[FSD]-legacy_e2";

const E2_LEGACY_FSD_A = "[FSD]-legacy_e2:first_module";

const E2_LEGACY_FSD_B = "[FSD]-legacy_e2:second_module";

const E2_MIGRATION_SECONDARY = "[FSD]-e2:secondary";

const E2_MIGRATION_ARTIFACT = "migration-source.bin";

const E2_MIGRATION_ARTIFACT_BYTES = Buffer.from([0xff, 0x80, 0, 13, 10, 0xe9, 0x9b, 0xaa]);

const E2_CRITERIA = [
  "D19.01",
  "D19.02",
  "D19.03",
  "D19.04",
  "D19.05",
  "D19.06",
  "D19.07",
  "D19.08",
  "D19.09",
  "D19.10",
  "D19.11",
  "D19.12",
] as const;

let e2Sequence = 0;

interface E2MigrationFixture extends E2Fixture {
  legacyBaseline: Specs.MutationSnapshot;
  openedMigration: Specs.MutationSnapshot;
}

interface E2ReviewApply {
  discussion: Discussion;
  applied: Applied;
  input: ApplyLayerDecisionInput;
}

function e2Git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`git ${args.join(" ")} 失败: ${String(result.stderr || result.error)}`);
  }
  return typeof result.stdout === "string" ? result.stdout.trim() : "";
}

function e2InitRepository(directory: string): void {
  e2Git(directory, ["init"]);
  e2Git(directory, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  e2Git(directory, ["config", "user.name", "ait-e2-tests"]);
  e2Git(directory, ["config", "user.email", "ait-e2-tests@localhost"]);
}

function e2CommitAll(directory: string, message: string): void {
  e2Git(directory, ["add", "-A"]);
  e2Git(directory, ["commit", "-m", message]);
}

type E2Ledger = LayerWorkingState;

function e2Sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

function e2ChangeId(prefix: string): string {
  return `${prefix}-${String(++e2Sequence).padStart(6, "0")}`;
}

function e2LegacyPrdContent(): string {
  return [
    `<!-- @id:${E2_LEGACY_PRD_ROOT} -->`,
    "## Legacy E2 产品需求",
    "",
    "### 概述",
    "旧 writer 下两个近亲需求将在新模型中显式归并。",
    "",
    `<!-- @id:${E2_LEGACY_REQ_A} -->`,
    "## 第一项旧需求",
    "",
    "**用户故事:** 作为维护者，我希望第一项旧流程可追溯，以便迁移时不丢来源。",
    "",
    "#### 验收标准",
    "1. WHEN 迁移第一项旧需求 THEN 系统 SHALL 保留完整旧来源。",
    "",
    `<!-- @id:${E2_LEGACY_REQ_B} -->`,
    "## 第二项旧需求",
    "",
    "**用户故事:** 作为维护者，我希望第二项旧流程可追溯，以便迁移时不丢来源。",
    "",
    "#### 验收标准",
    "1. WHEN 迁移第二项旧需求 THEN 系统 SHALL 保留完整旧来源。",
  ].join("\n");
}

function e2LegacyFsdContent(): string {
  return [
    `<!-- @id:${E2_LEGACY_FSD_ROOT} -->`,
    "## Legacy E2 功能根",
    "旧模型根模块。",
    "",
    `<!-- @id:${E2_LEGACY_FSD_A} -->`,
    "## 第一旧模块",
    "```yaml",
    `derives: [\"${E2_LEGACY_REQ_A}\"]`,
    "```",
    "第一项旧模块职责。",
    "",
    `<!-- @id:${E2_LEGACY_FSD_B} -->`,
    "## 第二旧模块",
    "```yaml",
    `derives: [\"${E2_LEGACY_REQ_B}\"]`,
    "```",
    "第二项旧模块职责。",
  ].join("\n");
}

async function e2LegacyMigrationFixture(input: {
  artifacts?: ReadonlyArray<{ root: string; parent: string; target: string; content: string }>;
  unowned?: Readonly<Record<string, string>>;
} = {}): Promise<E2MigrationFixture> {
  const base = mkTmp();
  const projectDocs = path.join(base, "project-docs");
  const docsRoot = path.join(projectDocs, "docs");
  const metaRoot = path.join(projectDocs, ".meta");
  for (const directory of [
    docsRoot,
    metaRoot,
    path.join(docsRoot, "prd"),
    path.join(docsRoot, "fsd"),
    path.join(docsRoot, "tdd"),
    path.join(metaRoot, "versions"),
  ]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.writeFileSync(
    path.join(projectDocs, ".gitignore"),
    ".meta/snapshots/\n.ait/\nconfig.local.yaml\n",
    "utf8",
  );
  e2InitRepository(projectDocs);
  e2CommitAll(projectDocs, "initial legacy docs baseline");
  fs.writeFileSync(path.join(base, ".gitignore"), "project-docs/\n", "utf8");
  fs.writeFileSync(path.join(base, E2_MIGRATION_ARTIFACT), E2_MIGRATION_ARTIFACT_BYTES);
  for (const artifact of input.artifacts ?? []) {
    const target = path.join(base, artifact.target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, artifact.content, "utf8");
  }
  for (const [target, content] of Object.entries(input.unowned ?? {})) {
    fs.mkdirSync(path.dirname(path.join(base, target)), { recursive: true });
    fs.writeFileSync(path.join(base, target), content, "utf8");
  }
  e2InitRepository(base);
  e2CommitAll(base, "initial legacy host baseline");

  const root: ProjectRoot = { cwd: base, root: projectDocs, docs: docsRoot, meta: metaRoot };
  const manager = new NewModelManager(root);
  const versions = new VersionManager(root);
  versions.versionCreate(E2_LEGACY_VERSION);
  await manager.createDocument("prd", E2_LEGACY_PRD_ROOT, {
    content: e2LegacyPrdContent(),
    skipContext: true,
  });
  manager.confirmLayer("prd");
  await manager.createDocument("fsd", E2_LEGACY_FSD_ROOT, {
    content: e2LegacyFsdContent(),
    parent: E2_LEGACY_PRD_ROOT,
    skipContext: true,
  });
  if ((input.artifacts?.length ?? 0) > 0) {
    manager.confirmLayer("fsd");
    for (const artifact of input.artifacts!) {
      await manager.createDocument("tdd", artifact.root, {
        content: tddDoc(artifact.root, artifact.target), parent: artifact.parent, skipContext: true,
      });
    }
    manager.confirmLayer("tdd");
  } else {
    versions.versionCommit(E2_LEGACY_VERSION);
  }
  await versions.versionConfirm(E2_LEGACY_VERSION);
  await versionMerge(root, E2_LEGACY_VERSION);
  writeRepositories(base, {
    hostUrl: ".",
    docsUrl: "project-docs",
    hostBranch: "main",
    docsBranch: "main",
  });
  e2CommitAll(projectDocs, "record migration repository identities");

  const project: Protocol.ProjectContext = { cwd: base, docsRoot, metaRoot };
  const legacyBaseline = e2Data(await readMutationSnapshot({
    project,
    version: { kind: "baseline" },
  }), "read real legacy baseline before migration open");
  const preflight = e2Data(await readMigrationPreflight({ project }), "read real legacy migration preflight");
  const opened = e2Data(await openVersion({
    project,
    version: E2_VERSION,
    title: "E2 legacy migration",
    migration: {
      protocol: "spec-migration/1",
      baselineFingerprint: preflight.baselineFingerprint,
    },
  }), "open real legacy migration version");
  expect(opened).toMatchObject({
    version: E2_VERSION,
    phase: "empty",
    migration: { baselineFingerprint: preflight.baselineFingerprint },
  });
  const openedMigration = e2Data(await readMutationSnapshot({
    project,
    version: { kind: "version", id: E2_VERSION },
  }), "read opened real migration snapshot");
  return {
    root,
    project,
    version: E2_VERSION,
    request: E2_REQUEST,
    legacyBaseline,
    openedMigration,
  };
}

async function e2ReviewAndApply(input: {
  fixture: E2Fixture;
  layer: Protocol.Layer;
  scope: SpecScope;
  changes: Specs.ChangeSet | ((discussion: Discussion) => Specs.ChangeSet);
  request?: string;
  includeChunks?: Protocol.ChunkId[];
  includeArtifactPaths?: Protocol.ProjectPath[];
}): Promise<E2ReviewApply> {
  const request = input.request ?? input.fixture.request;
  const discussion = e2Data(await reviewLayer({
    project: input.fixture.project,
    layer: input.layer,
    request,
    scope: input.scope,
    ...(input.includeChunks === undefined ? {} : { includeChunks: input.includeChunks }),
    ...(input.includeArtifactPaths === undefined ? {} : { includeArtifactPaths: input.includeArtifactPaths }),
  }), `${input.layer} reviewLayer`);
  const applyInput: ApplyLayerDecisionInput = {
    project: input.fixture.project,
    layer: input.layer,
    request,
    contextToken: discussion.contextToken,
    changes: typeof input.changes === "function" ? input.changes(discussion) : input.changes,
    ...(input.includeChunks === undefined ? {} : { includeChunks: input.includeChunks }),
    ...(input.includeArtifactPaths === undefined ? {} : { includeArtifactPaths: input.includeArtifactPaths }),
  };
  const applied = e2Data(await applyLayerDecision(applyInput), `${input.layer} applyLayerDecision`);
  return { discussion, applied, input: applyInput };
}

async function e2ReviewContext(fixture: E2Fixture): Promise<{
  snapshot: Specs.MutationSnapshot;
  context: InterfaceReviewContext;
}> {
  const snapshot = e2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "version", id: fixture.version },
  }), "read review snapshot");
  const records = e2Data(await readInterfaceReviewRecords({
    project: fixture.project,
    version: fixture.version,
  }), "read interface review records");
  const context = e2Data(buildInterfaceReviewContext({
    snapshot: snapshot.semantic,
    existing: records.records,
  }), "build interface review context");
  return { snapshot, context };
}

function e2MigrationHashEvidence(
  chunks: readonly Specs.Chunk[],
  documents: readonly Specs.DocumentSnapshot[],
): Array<{
  id: Protocol.ChunkId;
  file: Protocol.SpecFile;
  sourceVersion: Protocol.VersionRef;
  documentVersion: Protocol.VersionRef | null;
  sourceSha256: Protocol.Sha256;
  chunkContentSha256: Protocol.Sha256;
  rangeSha256: Protocol.Sha256 | null;
  rangeBytesSha256: Protocol.Sha256 | null;
  rangeEqualsChunkContent: boolean;
}> {
  return chunks.map((chunk) => {
    const document = documents.find((candidate) => candidate.file === chunk.file);
    const range = document?.chunks.find((candidate) => candidate.id === chunk.id);
    const rangeBytes = document === undefined || range === undefined
      ? null
      : Buffer.from(document.content, "utf8").subarray(range.startByte, range.endByte);
    const chunkBytes = Buffer.from(chunk.content, "utf8");
    return {
      id: chunk.id,
      file: chunk.file,
      sourceVersion: structuredClone(chunk.source.version),
      documentVersion: document === undefined ? null : structuredClone(document.version),
      sourceSha256: chunk.source.sha256,
      chunkContentSha256: e2Sha256(chunkBytes),
      rangeSha256: range?.sha256 ?? null,
      rangeBytesSha256: rangeBytes === null ? null : e2Sha256(rangeBytes),
      rangeEqualsChunkContent: rangeBytes !== null && rangeBytes.equals(chunkBytes),
    };
  });
}

function e2MigrationDisposition(
  discussion: Discussion,
  sourceId: Protocol.ChunkId,
  targetIds: Protocol.ChunkId[],
): NonNullable<Specs.ChangeSet["migration"]>["chunks"][number] {
  const migration = discussion.input.migration;
  const source = migration?.sourceChunks.find((chunk) => chunk.id === sourceId);
  const document = migration?.sourceDocuments.find((entry) => entry.file === source?.file);
  const range = document?.chunks.find((entry) => entry.id === sourceId);
  if (source === undefined || document === undefined || range === undefined) {
    throw new Error(`Discussion omitted the immutable migration source ${sourceId}`);
  }
  const origin = discussion.input.items.find((item) => item.view === "before" && item.continuation === undefined &&
    (item.projection === "full" && item.source.chunk === sourceId && item.source.sha256 === source.source.sha256 ||
      item.projection === "document" && item.source.file === document.file && item.source.sha256 === document.sha256 &&
        item.coveredChunks.some((covered) => covered.chunk === sourceId && covered.sha256 === source.source.sha256)));
  if (origin === undefined) throw new Error(`Discussion did not provide the exact original source ${sourceId}`);
  expect(range.sha256).toBe(source.source.sha256);
  expect(origin.source.version).toEqual(source.source.version);
  expect(origin.content).toBe(origin.projection === "document" ? document.content : source.content);
  return {
    source_id: sourceId,
    before_hash: range.sha256,
    action: "replace",
    target_ids: [...targetIds],
    reason: `以显式新模型目标累计替换 ${sourceId}`,
  };
}

function e2MigrationPrdChanges(discussion: Discussion): Specs.ChangeSet {
  const active = e2PrdChanges("归并两项旧需求后的完整现行需求");
  return {
    ...active,
    migration: {
      protocol: "spec-migration/1",
      chunks: [
        e2MigrationDisposition(discussion, E2_LEGACY_PRD_ROOT, [E2_PRD_ROOT]),
        e2MigrationDisposition(discussion, E2_LEGACY_REQ_A, [E2_PRD_REQUIREMENT]),
        e2MigrationDisposition(discussion, E2_LEGACY_REQ_B, [E2_PRD_REQUIREMENT]),
      ],
      artifacts: [],
      auxiliary_files: [],
    },
  };
}

function e2MigrationFsdActiveChanges(): Specs.ChangeSet {
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(
    e2Node(E2_FSD_ROOT, E2_FSD_FILE, "fsd", null, "root"),
    e2Node(E2_FSD_RESPONSIBILITY, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"),
    e2Node(E2_MIGRATION_SECONDARY, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"),
    e2Node(E2_FSD_TEST, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "test"),
  );
  graph.add.push({ src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" });
  graph.artifactBindings.set.push({ owner: E2_FSD_TEST, target: "tests/e2-migration-module.test.ts" });
  graph.testCoverage.set.push({ test: E2_FSD_TEST, kind: "module", subjects: [E2_FSD_RESPONSIBILITY, E2_MIGRATION_SECONDARY],
    childTests: [], unitTargets: [], testTdds: [], requiredRuns: [{ id: "e2_migration_module", scenario: null }] });
  return {
    decisions: [
      e2AddDecision(
        E2_FSD_ROOT,
        E2_FSD_FILE,
        e2FsdChunk(E2_FSD_ROOT, "E2 migration 根模块", "组织归并后的两个模块责任。"),
        null,
        "建立迁移后的唯一根 FSD",
      ),
      e2AddDecision(
        E2_FSD_RESPONSIBILITY,
        E2_FSD_FILE,
        e2FsdChunk(
          E2_FSD_RESPONSIBILITY,
          "orchestrator 责任",
          "承接旧第一模块并协调完整流程。",
          "export function orchestrate(request: string): Promise<string>;",
        ),
        E2_FSD_ROOT,
        "承接主要旧模块职责",
      ),
      e2AddDecision(
        E2_MIGRATION_SECONDARY,
        E2_FSD_FILE,
        e2FsdChunk(E2_MIGRATION_SECONDARY, "secondary 责任", "承接旧第二模块并保持独立边界。"),
        E2_FSD_RESPONSIBILITY,
        "承接第二项旧模块职责",
      ),
      e2AddDecision(
        E2_FSD_TEST,
        E2_FSD_FILE,
        e2FsdChunk(E2_FSD_TEST, "TEST migration 模块验收", "验证归并、来源与缺处置拒绝。"),
        E2_MIGRATION_SECONDARY,
        "建立迁移后模块 TEST",
      ),
    ],
    graph,
  };
}

function e2MigrationFsdInitialChanges(discussion: Discussion): Specs.ChangeSet {
  return {
    ...e2MigrationFsdActiveChanges(),
    migration: {
      protocol: "spec-migration/1",
      chunks: [
        e2MigrationDisposition(discussion, E2_LEGACY_FSD_ROOT, [E2_FSD_ROOT]),
        e2MigrationDisposition(discussion, E2_LEGACY_FSD_A, [E2_FSD_RESPONSIBILITY]),
      ],
      artifacts: [],
      auxiliary_files: [],
    },
  };
}

function e2ReadLedger(fixture: E2Fixture): E2Ledger {
  const file = path.join(
    fixture.project.metaRoot,
    "spec-lifecycle",
    `${fixture.version}.json`,
  );
  return JSON.parse(fs.readFileSync(file, "utf8")) as E2Ledger;
}

const C21_ROOT_SCOPE: SpecScope = { kind: "fsd", file: E2_FSD_FILE, parent: E2_PRD_ROOT };

interface E4BirthPlan {
  root: string; test: string; file: string; target: string;
  scope: Extract<SpecScope, { kind: "tdd" }>; changes: Specs.ChangeSet;
}

function e4BirthReview(context: InterfaceReviewContext): InterfaceReviewSubmission {
  return {
    protocol: "interface-review/1",
    mutationId: e2ChangeId("e4-birth-review"),
    requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "recursive-birth-regression" },
    items: context.targets.map((target) => {
      const source = context.sources.find((entry) => entry.chunk_id === target.target_chunk);
      const api = source === undefined ? undefined : /export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];
      const line = source?.content.split("\n").findIndex((text) => text.includes("export function"));
      if (source === undefined || api === undefined || line === undefined || line < 0) throw new Error("Missing actual birth interface anchor");
      const anchor = { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
      return {
        targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
        checks: E2_CRITERIA.map((criterion) => ({ criterion, verdict: "supported" as const,
          rationale: "依据该声明核对字符串输入、字符串结果和调用失败边界。", anchors: [anchor] })),
        scenarios: target.required_scenario_kinds.map((kind, index) => ({
          id: `${kind}_${index}`, kind, api,
          inputJson: JSON.stringify(kind === "invalid_input" ? 42 : "request"),
          expectedResultJson: JSON.stringify(kind === "success" || kind === "compatibility" ? "accepted" : {
            settled: "rejected", error: { code: kind === "failure_recovery" ? "WRITE_FAILED"
              : kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR" },
          }),
          continuation: "await 完整结果；失败时按稳定错误停止或显式恢复同一请求。", basis: [anchor],
        })),
      };
    }),
  };
}

async function v028Current(fixture: E2Fixture): Promise<Specs.MutationSnapshot> {
  return e2Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: fixture.version } }), "v028 complete current facts");
}

function v029MultipleDetails(plan: E4BirthPlan, count: number): E4BirthPlan {
  const result = structuredClone(plan), root = result.changes.decisions.find((entry) => entry.id === plan.root)!;
  const test = result.changes.decisions.find((entry) => entry.id === plan.test)!;
  const internals = Array.from({ length: count - 2 }, (_, index) => `${plan.root}:${index === 0 ? "module" : `detail_${index}`}`);
  result.changes.decisions = [root, ...internals.map((id, index) => e2AddDecision(id, plan.file,
    e2TddChunk(id, "文件内部设计", `保留完整文件的第 ${index + 1} 项职责、输入和失败判据。`),
    index === 0 ? plan.root : internals[index - 1]!, "细化同一制品内的真实设计chunk")), test];
  if (test.action !== "add") throw new Error("A v029 birth must contain a genuinely new TEST");
  test.placement.after = internals.at(-1) ?? plan.root;
  result.changes.graph.nodes.set = [e2Node(plan.root, plan.file, "tdd", null, "root"),
    ...internals.map((id) => e2Node(id, plan.file, "tdd", plan.root, "responsibility")),
    e2Node(plan.test, plan.file, "tdd", plan.root, "test")];
  result.changes.graph.add = [plan.root, ...internals, plan.test].map((dst) => ({ src: plan.scope.parent, dst, rel: "details" }));
  return result;
}

async function v048MigrationFilePlan(fixture: E2Fixture, root: string, parent: string, target: string,
  details: number, unitTarget = `tests/${root.slice(6)}.test.ts`): Promise<E4BirthPlan> {
  const { semantic } = await v028Current(fixture);
  const moduleTest = semantic.testCoverage.find(({ test }) => test === E2_FSD_TEST);
  if (moduleTest === undefined) throw new Error("Missing the already accepted module TEST for migrated file design");
  const file = `tdd/${root}.md`, test = `${root}:TEST`;
  const graph = e2EmptyGraphDelta();
  graph.artifactBindings.set.push({ owner: root, target }, { owner: test, target: unitTarget });
  graph.testCoverage.set.push({ ...moduleTest, unitTargets: [...moduleTest.unitTargets, test] }, {
    test, kind: "unit", subjects: [root], childTests: [], unitTargets: [], testTdds: [],
    requiredRuns: [{ id: `unit_${root.slice(6)}`, scenario: null }],
  });
  const plan = v029MultipleDetails({ root, test, file, target, scope: { kind: "tdd", file, parent }, changes: { graph, decisions: [
    e2AddDecision(root, file, e2TddChunk(root, "完整现行文件设计", "从真实旧文件和模块契约形成完整的现行设计。"), null, "承接普通制品"),
    e2AddDecision(test, file, e2TddChunk(test, "TEST 文件验证", "验证原有成功、拒绝及失败行为。"), root, "建立直接单测文件属主"),
  ] } }, details);
  plan.changes.graph.add = [{ src: parent, dst: root, rel: "details" }];
  return plan;
}

async function v048MigratedBirth(fixture: E2Fixture, plan: E4BirthPlan, includeArtifactPaths?: string[]): Promise<void> {
  const { applied, discussion } = await e2ReviewAndApply({ fixture, layer: "tdd", scope: plan.scope,
    changes: plan.changes, ...(includeArtifactPaths === undefined ? {} : { includeArtifactPaths }) });
  const ids = plan.changes.decisions.map(({ id }) => id);
  expect(applied.changed).toEqual(expect.arrayContaining(ids));
  if (includeArtifactPaths !== undefined) {
    const sources = discussion.input.artifactSources;
    expect(sources?.map(({ path }) => path)).toEqual(includeArtifactPaths);
    for (const source of sources ?? []) {
      const original = fs.readFileSync(path.join(fixture.project.cwd, source.path));
      expect(source.sha256).toBe(e2Sha256(original));
      expect(source.byteLength).toBe(original.length);
      expect(Buffer.from(source.content, source.encoding)).toEqual(original);
      expect(source.hostCommit).toMatch(/^[0-9a-f]{40}$/);
    }
  }
  const { semantic, history } = await v028Current(fixture);
  const document = semantic.documents.find(({ file }) => file === plan.file)!;
  expect(document.chunks.map(({ id }) => id)).toEqual(ids);
  expect(fs.readFileSync(path.join(fixture.root.root, "versions", fixture.version, plan.file), "utf8")).toBe(document.content);
  expect(semantic.edges.filter(({ dst }) => ids.includes(dst))).toEqual([{ src: plan.scope.parent, dst: plan.root, rel: "details" }]);
  expect(semantic.artifacts.filter(({ owner }) => ids.includes(owner))).toEqual(expect.arrayContaining(plan.changes.graph.artifactBindings.set));
  expect(history?.batches.at(-1)?.changes.decisions.map(({ id }) => id)).toEqual(ids);
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const E2_CONFIRMATION_RUNS = [
  { id: "v048_engine_unit", owner: E2_TDD_TEST, file: V048_UNIT_TEST_FILE, check: [
    'assert.throws(() => runLayer(null), { code: "USAGE_ERROR" });',
  ], api: "runLayer" },
  { id: "v048_leaf_module", owner: E2_CHILD_TEST, file: V048_LEAF_TEST_FILE, check: [
    'assert.deepEqual(["request", "second"].map(runLayer), ["accepted", "accepted:second"]);',
  ], api: "runLayer" },
  { id: "v048_root_module", owner: E2_FSD_TEST, file: V048_ROOT_TEST_FILE, check: [
    'assert.equal(orchestrate("request"), "accepted");',
    'assert.throws(() => orchestrate(42), { code: "USAGE_ERROR" });',
  ], api: "orchestrate" },
] as const;
const E2_RUN_TRACE = ".e2-confirmation-runs";
const E2_FAIL_LEAF = ".e2-confirmation-fail-leaf";

async function generateConfirmationArtifact(fixture: E2Fixture, owner: string, target: string, content: string) {
  const input = fixtureInput(fixture);
  const prepared = e2Data(await prepareGeneration({ ...input, owner, contentMode: "inline" }), `prepare ${owner}`);
  expect(prepared.mode).toBe("prepare");
  if (prepared.mode !== "prepare") throw new Error(`Missing generation delivery for ${owner}`);
  expect(prepared.delivery.record.target).toBe(target);
  if (owner === E2_FSD_TEST) {
    if (prepared.delivery.output !== "memory") throw new Error("Expected the root module acceptance bundle in memory");
    expect(prepared.delivery.content).toContain(E2_ROOT_PUBLIC_INTERFACE);
    expect(prepared.delivery.content).not.toContain(E2_LEAF_PUBLIC_INTERFACE);
    expect(prepared.delivery.content).not.toContain("TEST 子模块验收");
  }
  const file = path.join(fixture.project.cwd, target);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  const completed = e2Data(await completeGeneration({ project: input.project, generationToken: prepared.delivery.token,
    changedFiles: [target] }), `record ${owner}`);
  expect(completed).toMatchObject({ mode: "result", receipt: { artifactSha256: e2Sha256(content) } });
}

async function confirmFsdWithReviewedDesign(fixture: E2Fixture, retainChild = false) {
  const { project } = fixture;
  await openFsd(fixture, true);
  // Creating the child attached its prerequisite to the parent's own TEST coverage.
  // Capture the completed parent design while its layer is still open.
  const parent = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
  expect(await v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, parent, [])).toMatchObject({
    mode: "written", file: E2_FSD_FILE,
  });
  if (retainChild) {
    const child = await v048Analyze(fixture, "fsd.decompose", V048_CHILD_SCOPE);
    expect(await v048Apply(fixture, "fsd.decompose", V048_CHILD_SCOPE, child, [])).toMatchObject({
      mode: "written", file: E2_CHILD_FSD_FILE,
    });
  }
  const accepted = (await working(fixture)).acceptedFiles.find(({ file }) => file === E2_FSD_FILE);
  if (accepted === undefined) throw new Error("Missing the accepted root module design");
  const source = e2Data(await readLayerSource({ ...fixtureInput(fixture), source: accepted.source }), "read accepted root TEST source");
  expect(source.testCoverage.find(({ test }) => test === E2_FSD_TEST)).toMatchObject({ childTests: [E2_CHILD_TEST] });
  const { context } = await e2ReviewContext(fixture);
  e2Data(await confirmLayer({ project, layer: "fsd", review: e4BirthReview(context) }), "confirm the reviewed FSD");
}

async function confirmTddWithObservedProgress(fixture: E2Fixture, expectedPhase: "tdd-creating" | "fsd-confirm",
  expectation?: "reject" | readonly Protocol.SpecFile[]) {
  const { project, version } = fixture;
  const progress = vi.spyOn(VersionRecords, "prepareVersionProgress");
  const reuse = vi.spyOn(GenerationReceipts, "planArtifactReuses");
  const commit = vi.spyOn(Transactions, "applyFileSets");
  try {
    const result = await confirmLayer({ project, layer: "tdd" });
    if (expectation === "reject") {
      expect(reuse).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      return result;
    }
    if (!result.ok) return result;
    expect(progress).toHaveBeenCalledTimes(1);
    expect(reuse).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledTimes(1);
    const [request] = progress.mock.calls[0]!;
    expect(request).toMatchObject({ project, version, expectedPhase, nextPhase: "tdd-confirm", layer: "tdd", commit: "pending" });
    expect(request.working).toBe(request.before);
    const [reuseRequest] = reuse.mock.calls[0]!;
    expect(reuseRequest.snapshot).toBe(request.before.semantic);
    const preparation: Awaited<ReturnType<typeof VersionRecords.prepareVersionProgress>> = await progress.mock.results[0]!.value;
    const proposal = e2Data(preparation, "read the original progress proposal");
    expect(proposal.confirmedRetentions).toEqual(expectation);
    if (expectation === undefined) {
      expect(reuseRequest).not.toHaveProperty("confirmedRetentions");
    } else {
      expect(reuseRequest.confirmedRetentions).toBe(proposal.confirmedRetentions);
    }
    expect(commit.mock.calls[0]![0].fileSets).toContain(proposal.writes);
    expect(result.data).toMatchObject({ phase: proposal.phase, confirmedChunks: proposal.committed, confirmedBatchIds: proposal.changes });
    const order = [progress, reuse, commit].map((spy) => spy.mock.invocationCallOrder[0]!);
    expect(order).toEqual([...order].sort((left, right) => left - right));
    return result;
  } finally {
    commit.mockRestore();
    reuse.mockRestore();
    progress.mockRestore();
  }
}

async function rejectTddWithoutAcceptedSource(fixture: E2Fixture, source: Protocol.ProjectPath,
  expectedPhase: "tdd-creating" | "fsd-confirm") {
  const sourcePath = path.join(fixture.project.cwd, source);
  const sourceBytes = fs.readFileSync(sourcePath);
  fs.unlinkSync(sourcePath);
  try {
    const beforeFailure = treeSnapshot(fixture.root);
    expect(e2Failure(await confirmTddWithObservedProgress(fixture, expectedPhase, "reject"), "SOURCE_MISSING").details).toMatchObject({
      effect: "none", issues: expect.arrayContaining([expect.objectContaining({ code: "SOURCE_MISSING", file: source })]),
    });
    expect(treeSnapshot(fixture.root)).toEqual(beforeFailure);
  } finally {
    fs.writeFileSync(sourcePath, sourceBytes);
  }
}

async function expectSharedRetainedConfirmationSource(fixture: E2Fixture) {
  const { project, version } = fixture;
  const state = await working(fixture);
  const retained = state.acceptedFiles.filter(({ file }) => file === E2_FSD_FILE || file === E2_CHILD_FSD_FILE);
  expect(retained.map(({ file }) => file).sort()).toEqual([E2_FSD_FILE, E2_CHILD_FSD_FILE].sort());
  for (const { file, source, retainedEpoch } of retained) {
    expect(source.selection?.file).toBe(file);
    expect(retainedEpoch).toBe(state.epochs.fsd);
  }
  const [first, second] = retained;
  if (first === undefined || second === undefined || second.source.selection === undefined) throw new Error("Missing retained FSD sources");
  expect(second.source.path).toBe(first.source.path);
  expect(second.source.sha256).toBe(first.source.sha256);
  const original = path.join(project.cwd, first.source.path);
  expect(e2Sha256(fs.readFileSync(original))).toBe(first.source.sha256);

  const view = e2Data(await readMutationSnapshot({ project, version: { kind: "version", id: version },
    scope: { ids: [], files: [] } }), "read the confirmed index");
  const { projectPath } = e2Data(VersionRecords.versionMetadataLayout({ version }), "locate real version metadata");
  const metadata = fs.readFileSync(path.join(project.cwd, projectPath));
  const meta = VersionMetaSchema.parse(e2Data(decodeRecord({ format: "yaml", bytes: metadata }), "decode actual version metadata").value);
  const lifecycle = path.join(project.metaRoot, "spec-lifecycle", version + ".json");
  const read = vi.spyOn(fs.promises, "readFile");
  const readCount = (source: string) => read.mock.calls.filter(([file]) => typeof file === "string" && path.relative(source, file) === "").length;
  try {
    expect(e2Data(await checkIndexedFinalLayerConfirmations(view, state, meta), "validate both retained selections")).toBeNull();
    expect(readCount(original)).toBe(1);
    expect(readCount(lifecycle)).toBe(1);

    const badReferences = [
      { source: { ...second.source, sha256: e2Sha256("incorrect retained source") }, file: second.source.path },
      { source: { ...second.source, selection: { ...second.source.selection, file: first.file } }, file: second.file },
    ];
    for (const { source, file } of badReferences) {
      read.mockClear();
      const damaged = { ...state, acceptedFiles: state.acceptedFiles.map((entry) => entry === second ? { ...entry, source } : entry) };
      const failure = e2Failure(await checkIndexedFinalLayerConfirmations(view, damaged, meta), "SOURCE_INVALID");
      expect(failure.details).toMatchObject({ effect: "none", issues: [expect.objectContaining({ code: "SOURCE_INVALID", file })] });
      expect(readCount(original)).toBe(1);
      expect(readCount(lifecycle)).toBe(1);
    }
  } finally {
    read.mockRestore();
  }
}

async function prepareConfirmationArtifacts(fixture: E2Fixture) {
  const { project } = fixture;
  await confirmFsdWithReviewedDesign(fixture);
  await openTdd(fixture, { confirmationContracts: true });
  e2Data(await confirmLayer({ project, layer: "tdd" }), "confirm TDD for final confirmation");
  await generateConfirmationArtifact(fixture, E2_TDD_ROOT, E2_ARTIFACT, [
    "function runLayer(input) {",
    '  if (typeof input !== "string") throw Object.assign(new TypeError("Expected a request"), { code: "USAGE_ERROR" });',
    '  return input === "request" ? "accepted" : "accepted:" + input;',
    "}",
    "function orchestrate(input) { return runLayer(input); }",
    "module.exports = { runLayer, orchestrate };",
    "",
  ].join("\n"));
  for (const { id, owner, file, api, check } of E2_CONFIRMATION_RUNS) {
    const failureControl = owner === E2_CHILD_TEST
      ? [`assert.equal(fs.existsSync(${JSON.stringify(E2_FAIL_LEAF)}), false);`]
      : [];
    await generateConfirmationArtifact(fixture, owner, file, [
      'const assert = require("node:assert/strict");',
      'const fs = require("node:fs");',
      'const { test } = require("node:test");',
      `const { ${api} } = require(${JSON.stringify("../" + E2_ARTIFACT)});`,
      `test(${JSON.stringify(id)}, () => {`,
      `  fs.appendFileSync(${JSON.stringify(E2_RUN_TRACE)}, ${JSON.stringify(id + "\n")});`,
      ...[...check, ...failureControl].map(line => "  " + line),
      "});",
      "",
    ].join("\n"));
  }
}

function readConfirmationRuns(fixture: E2Fixture): string[] {
  const file = path.join(fixture.project.cwd, E2_RUN_TRACE);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
}

async function confirmWithoutSpecReadsBeforeTest<T>(project: Protocol.ProjectContext, invoke: () => Promise<T>): Promise<T> {
  const readFile = vi.spyOn(fs.promises, "readFile");
  const readFileSync = vi.spyOn(fs, "readFileSync");
  const open = vi.spyOn(fs.promises, "open");
  const spawn = vi.spyOn(childProcess, "spawn");
  syncBuiltinESMExports();
  try {
    const result = await invoke();
    const firstTest = spawn.mock.calls.findIndex(([, args]) =>
      Array.isArray(args) && args.some((arg) => arg.includes("--test-reporter=tap")));
    expect(firstTest, "the managed TEST command must actually launch").toBeGreaterThanOrEqual(0);
    const firstTestOrder = spawn.mock.invocationCallOrder[firstTest]!;
    const reads = [
      ...readFile.mock.calls.map(([file], index) => ({ file, order: readFile.mock.invocationCallOrder[index]! })),
      ...readFileSync.mock.calls.map(([file], index) => ({ file, order: readFileSync.mock.invocationCallOrder[index]! })),
      ...open.mock.calls.map(([file], index) => ({ file, order: open.mock.invocationCallOrder[index]! })),
    ];
    const docsRepository = path.dirname(project.docsRoot);
    const specReads = reads.flatMap(({ file, order }) => {
      if (order >= firstTestOrder) return [];
      const name = typeof file === "string" ? file
        : file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString() : null;
      if (name === null) return [];
      const relative = path.relative(docsRepository, name).split(path.sep).join("/");
      return !relative.startsWith("../") && !path.isAbsolute(relative) && /(?:^|\/)(?:prd|fsd|tdd)\/.*\.md$/i.test(relative)
        ? [relative] : [];
    });
    expect(specReads, "specification bodies read before the first TEST starts").toEqual([]);
    return result;
  } finally {
    spawn.mockRestore();
    open.mockRestore();
    readFileSync.mockRestore();
    readFile.mockRestore();
    syncBuiltinESMExports();
  }
}

async function configureConfirmationRuns(fixture: E2Fixture) {
  const publicPlan: Acceptance.NormalizedPublicAcceptancePlan = {
    protocol: "spec-evolution/1",
    version: fixture.version,
    runs: E2_CONFIRMATION_RUNS.map(({ id, owner, file }) => ({ id, testChunkId: owner, after: [], timeoutMs: 30_000,
      command: `"${process.execPath}" --test --test-reporter=tap "${file}"` })),
  };
  const configured = e2Data(await Acceptance.configureAcceptance({ project: fixture.project,
    command: "node --test", publicPlan }), "configure complete confirmation TEST plan");
  expect(configured.check).toMatchObject({ passed: true, issues: [] });
  expect(configured.plan?.after).toEqual([
    { run: "v048_engine_unit", prerequisites: [] },
    { run: "v048_leaf_module", prerequisites: ["v048_engine_unit"] },
    { run: "v048_root_module", prerequisites: ["v048_leaf_module"] },
  ]);
  return publicPlan;
}

describe("unit_layer_confirmation", () => {
  it("keeps the effective FSD confirmation and first independent TEST design after explicit graph migration", { timeout: 600_000 }, async () => {
    const engineRoot = "[TDD]-v029_engine", testRoot = "[TDD]-v029_module_tests", providerRoot = "[TDD]-v029_provider";
    const fixture = await e2LegacyMigrationFixture({ artifacts: [
      { root: engineRoot, parent: E2_LEGACY_FSD_A, target: "src/v029-engine.ts", content: "export const originalEngine = true;\n" },
      { root: testRoot, parent: E2_LEGACY_FSD_B, target: "tests/v029-module.test.ts", content: "export const originalModuleTest = true;\n" },
      { root: providerRoot, parent: E2_LEGACY_FSD_B, target: "src/v029-provider.ts", content: "export const originalProvider = true;\n" },
    ], unowned: { "tsconfig.json": '{"compilerOptions":{"strict":true}}\n', "vitest.config.ts": 'export default { test: { include: ["tests/**/*.test.ts"] } };\n' } });
    const original = structuredClone(fixture.openedMigration.semantic.migration!), allOldTdds = [engineRoot, testRoot, providerRoot];
    const sourceHashes = e2MigrationHashEvidence(original.sourceChunks, original.sourceDocuments);
    expect(allOldTdds.every((id) => original.sourceChunks.some((chunk) => chunk.id === id))).toBe(true);
    expect(original.artifacts.filter((entry) => ["tsconfig.json", "vitest.config.ts"].includes(entry.path)))
      .toEqual(["tsconfig.json", "vitest.config.ts"].map((file) => ({ path: file, owner: null,
        sha256: e2Sha256(fs.readFileSync(path.join(fixture.project.cwd, file))) })));
    const prdSources = [E2_LEGACY_PRD_ROOT, E2_LEGACY_REQ_A, E2_LEGACY_REQ_B];
    await e2ReviewAndApply({ fixture, layer: "prd", scope: { kind: "prd", file: E2_PRD_FILE },
      includeChunks: prdSources, changes: e2MigrationPrdChanges });
    e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "v029 actual migrated PRD confirmation");
    const fsdSources = [E2_LEGACY_FSD_ROOT, E2_LEGACY_FSD_A, E2_LEGACY_FSD_B];
    const fsd = e2MigrationFsdActiveChanges();
    const expectedModuleRuns = [{ id: "e2_migration_failure", scenario: null }, { id: "e2_migration_module", scenario: null }];
    fsd.graph.testCoverage.set[0]!.requiredRuns = expectedModuleRuns;
    const provider = fsd.decisions.find((decision) => decision.id === E2_MIGRATION_SECONDARY)!;
    if (provider.action !== "add") throw new Error("Migration fixture provider must be born through the real FSD owner");
    provider.content = e2FsdChunk(E2_MIGRATION_SECONDARY, "共享提供方", "提供字符串能力，非法输入拒绝，失败后停止并重新讨论。",
      "export function v029Provider(input: string): Promise<string>;");
    const consumer = fsd.decisions.find((decision) => decision.id === E2_FSD_RESPONSIBILITY)!;
    if (consumer.action !== "add") throw new Error("Migration fixture consumer must be born through the real FSD owner");
    consumer.content = e2FsdChunk(E2_FSD_RESPONSIBILITY, "orchestrator 责任",
      "承接旧第一模块，将字符串请求交给同级 v029Provider，await 完整字符串结果；输入非法或提供方拒绝时停止并重新讨论。",
      "export function orchestrate(request: string): Promise<string>;");
    fsd.graph.add.push({ src: E2_FSD_RESPONSIBILITY, dst: E2_MIGRATION_SECONDARY, rel: "depends_on" });
    fsd.graph.interfaceExports.set.push({ boundary: E2_MIGRATION_SECONDARY, symbol: "v029Provider",
      definition: E2_MIGRATION_SECONDARY, implementation: E2_MIGRATION_SECONDARY });
    fsd.graph.dependencyUses.set.push({ consumer: E2_FSD_RESPONSIBILITY, provider: E2_MIGRATION_SECONDARY,
      symbols: ["v029Provider"], boundaryConsumer: E2_FSD_RESPONSIBILITY, boundaryProvider: E2_MIGRATION_SECONDARY });
    await e2ReviewAndApply({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE, includeChunks: fsdSources,
      changes: (discussion) => {
        const migration = e2MigrationFsdInitialChanges(discussion).migration!;
        migration.chunks.push(e2MigrationDisposition(discussion, E2_LEGACY_FSD_B, [E2_MIGRATION_SECONDARY]));
        return { ...fsd, migration };
      } });
    const review = await e2ReviewContext(fixture);
    e2Data(await confirmLayer({ project: fixture.project, layer: "fsd", review: e4BirthReview(review.context) }), "v029 actual shared dependency FSD confirmation");
    const upper = await v028Current(fixture), epochs = { ...e2ReadLedger(fixture).epochs };
    expect(upper.semantic.edges).toContainEqual({ src: E2_FSD_RESPONSIBILITY, dst: E2_MIGRATION_SECONDARY, rel: "depends_on" });
    const providerInterface = e2Data(readChunk({ snapshot: upper.semantic, chunk: E2_MIGRATION_SECONDARY,
      projection: "public-interface" }), "v029 actual provider contract bytes");
    expect(providerInterface.state).toBe("present");
    if (providerInterface.state !== "present") throw new Error("The actual shared provider must expose its complete contract");
    expect(providerInterface.content).toContain("export function v029Provider(input: string): Promise<string>;");
    expect(upper.semantic.interfaceExports).toEqual(fsd.graph.interfaceExports.set.map((entry) => ({
      ...entry, contractSha256: e2Sha256(providerInterface.content),
    })));
    expect(upper.semantic.dependencyUses).toEqual(fsd.graph.dependencyUses.set);
    const oldTest = { id: testRoot, path: "tests/v029-module.test.ts" };
    const engine = await v048MigrationFilePlan(fixture, engineRoot, E2_FSD_RESPONSIBILITY, "src/v029-engine.ts", 7, oldTest.path);
    const fsdSource = { project: fixture.project, version: fixture.version, layer: "fsd" as const, projection: "identities" as const };
    const beforeFsd = e2Data(await readLayerConfirmations(fsdSource), "read confirmed migrated FSD identity");
    expect(beforeFsd).toHaveLength(1);
    await v048MigratedBirth(fixture, engine);
    const active = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "read active migrated TDD state");
    expect(active.phase).toBe("tdd-creating");
    const current = await v028Current(fixture);
    expect(current.semantic.graphSchema).toBe("ait-specgraph/2");
    expect(current.semantic.testCoverage.find(({ test }) => test === E2_FSD_TEST)?.unitTargets).toContain(engine.test);
    expect(current.semantic.artifacts).toContainEqual({ owner: engine.test, target: oldTest.path });
    expect(current.semantic.documents.filter(({ file }) => file.startsWith("fsd/")))
      .toEqual(upper.semantic.documents.filter(({ file }) => file.startsWith("fsd/")));
    expect(current.semantic.artifacts).toContainEqual({ owner: E2_FSD_TEST, target: "tests/e2-migration-module.test.ts" });
    expect(e2Data(await readLayerConfirmations(fsdSource), "reread confirmed migrated FSD identity")).toEqual(beforeFsd);
    expect(e2ReadLedger(fixture).epochs.fsd).toBe(epochs.fsd);
  });

  it("commits the accepted PRD batch and source while keeping the FSD work pending", { timeout: 30_000 }, async () => {
    const fixture = await openFixture();
    await applyPrd(fixture);
    const input = fixtureInput(fixture);
    const before = await working(fixture);
    const accepted = before.acceptedFiles.find(({ file }) => file === E2_PRD_FILE);
    if (accepted === undefined || accepted.batchId === null) throw new Error("Missing the actual accepted PRD batch");
    const source = e2Data(await readLayerSource({ ...input, source: accepted.source }), "read accepted PRD source");
    expect(source.chunks.find(({ id }) => id === E2_PRD_REQUIREMENT)?.content).toBe(e2PrdRequirementContent());
    const downstream = before.pending.filter(({ chunk }) => chunk === E2_PRD_ROOT || chunk === E2_PRD_REQUIREMENT);
    expect(downstream).toContainEqual(expect.objectContaining({ code: "SPEC_PENDING", message: expect.stringContaining("no real root FSD design") }));

    const confirmed = e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm accepted PRD");
    expect(confirmed).toMatchObject({ phase: "prd-confirm", confirmedBatchIds: [accepted.batchId],
      confirmedChunks: expect.arrayContaining([E2_PRD_ROOT, E2_PRD_REQUIREMENT]) });
    const [saved] = e2Data(await readLayerConfirmations({ ...input, layer: "prd" }), "read confirmed PRD sources");
    expect(saved).toMatchObject({ batchIds: confirmed.confirmedBatchIds, changedChunks: confirmed.confirmedChunks });
    expect(saved?.after.chunks.find(({ id }) => id === E2_PRD_REQUIREMENT)?.content).toBe(e2PrdRequirementContent());
    expect((await working(fixture)).pending).toEqual(expect.arrayContaining(downstream));
    expect(e2Data(await readVersionSnapshot(input), "read confirmed phase").phase).toBe("prd-confirm");
    const beforeFsd = await observe(fixture);
    expect(e2Failure(await confirmLayer({ project: fixture.project, layer: "fsd" }), "PHASE_NOT_OPEN").details?.effect).toBe("none");
    expect(await observe(fixture)).toEqual(beforeFsd);
  });

  it("rejects a missing accepted-layer source and preserves confirmation and evidence", { timeout: 30_000 }, async () => {
    const fixture = await openFixture();
    await openFsd(fixture);
    const intact = await observe(fixture);
    const relative = "project-docs/.meta/spec-lifecycle/" + fixture.version + ".json";
    const ledger = path.join(fixture.project.cwd, relative);
    const bytes = fs.readFileSync(ledger);
    fs.unlinkSync(ledger);
    const faulted = treeSnapshot(fixture.root);
    try {
      const failed = e2Failure(await confirmLayer({ project: fixture.project, layer: "fsd" }), "SOURCE_MISSING");
      expect(failed.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
        expect.objectContaining({ code: "SOURCE_MISSING", file: relative }),
      ]) });
      expect(treeSnapshot(fixture.root)).toEqual(faulted);
    } finally {
      fs.writeFileSync(ledger, bytes);
    }
    expect(await observe(fixture)).toEqual(intact);
  });

  it("rejects a same-parent dependency with no resolved provider contract", { timeout: 30_000 }, async () => {
    const fixture = await openFixture();
    await applyPrd(fixture);
    e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm PRD before FSD design");
    const provider = E2_FSD_ROOT + ":provider";
    const root = e2RootFsdChanges();
    const responsibility = root.decisions.find(({ id }) => id === E2_FSD_RESPONSIBILITY);
    if (responsibility?.action !== "add") throw new Error("Missing actual consumer design");
    responsibility.content = e2FsdChunk(E2_FSD_RESPONSIBILITY, "批次协调", V048_PARENT_CLAUSE);
    root.graph.nodes.set.push(e2Node(provider, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"));
    root.decisions.push(e2AddDecision(provider, E2_FSD_FILE, e2FsdChunk(provider, "提供方", "提供共享请求的接口。",
      "export function serve(input: string): Promise<string>;"), E2_FSD_TEST, "建立同父提供方"));
    const graph = v048Graph();
    graph.add = [{ src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" },
      { src: E2_FSD_RESPONSIBILITY, dst: provider, rel: "depends_on" }];
    graph.artifacts.set = [{ owner_chunk: E2_FSD_TEST, target_file: V048_ROOT_TEST_FILE }];
    graph.tests.set = [{ ...v048TestBinding(E2_FSD_TEST, "module", E2_FSD_RESPONSIBILITY, "v048_root_module"),
      subjects: [E2_FSD_RESPONSIBILITY, provider] }];
    await applyBirth(fixture, "fsd.create", V048_FSD_SCOPE, root, graph);
    const before = await observe(fixture);
    expect(before.version.phase).toBe("fsd-creating");
    expect(await confirmLayer({ project: fixture.project, layer: "fsd" })).toMatchObject({
      code: "SPEC_INVALID", details: { effect: "none", issues: expect.arrayContaining([
        expect.objectContaining({ code: "SPEC_PENDING", severity: "block", file: E2_FSD_FILE,
          chunk: E2_FSD_RESPONSIBILITY, message: expect.stringContaining(provider) }),
      ]) },
    });
    expect(await observe(fixture)).toEqual(before);
  });

  it("rejects a TDD implementation without its uniquely bound artifact owner", { timeout: 30_000 }, async () => {
    const fixture = await openFixture();
    await openFsd(fixture);
    e2Data(await confirmLayer({ project: fixture.project, layer: "fsd" }), "confirm FSD before TDD design");
    const before = await observe(fixture);
    const outcome = await openTdd(fixture, { bindImplementation: false }).then(
      () => ({ applied: true as const }),
      (error: unknown) => ({ applied: false as const, error }),
    );
    const incompleteBinding = { code: "SPEC_INVALID", details: { effect: "none", issues: expect.arrayContaining([
      expect.objectContaining({ code: "SPEC_PENDING", file: E2_TDD_FILE, chunk: E2_TDD_ROOT,
        message: expect.stringContaining("no unique artifact binding") }),
    ]) } };
    if (outcome.applied) {
      const open = await observe(fixture);
      expect(await confirmLayer({ project: fixture.project, layer: "tdd" })).toMatchObject(incompleteBinding);
      expect(await observe(fixture)).toEqual(open);
    } else {
      expect(outcome.error).toMatchObject(incompleteBinding);
      expect(await observe(fixture)).toEqual(before);
    }
  });

  it("rejects a stale interface review fingerprint before committing FSD", { timeout: 30_000 }, async () => {
    const fixture = await openFixture();
    await openFsd(fixture);
    const before = await observe(fixture);
    const failed = e2Failure(await confirmLayer({ project: fixture.project, layer: "fsd", review: {
      protocol: "interface-review/1", mutationId: "e2-stale-review-000001", requestFingerprint: "0".repeat(64),
      reviewer: { kind: "model", identity: "new-model-e2-tests" }, items: [],
    } }), "INTERFACE_REVIEW_STALE");
    expect(failed.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
      expect.objectContaining({ code: "INTERFACE_REVIEW_STALE", field: "input.submission.requestFingerprint" }),
    ]) });
    expect(await observe(fixture)).toEqual(before);
  });

  it("keeps FSD confirmation alongside current TDD and independent module and unit bindings", { timeout: 60_000 }, async () => {
    const fixture = await openFixture();
    await openFsd(fixture);
    const input = fixtureInput(fixture);
    const accepted = (await working(fixture)).acceptedFiles.filter(({ layer }) => layer === "fsd");
    expect(accepted.map(({ file }) => file).sort()).toEqual([E2_FSD_FILE, E2_CHILD_FSD_FILE].sort());
    const confirmed = e2Data(await confirmLayer({ project: fixture.project, layer: "fsd" }), "confirm direct TEST FSD");
    expect(confirmed).toMatchObject({ phase: "fsd-confirm", interfaceReview: { state: "valid" } });
    expect([...confirmed.confirmedBatchIds].sort()).toEqual(accepted.map(({ batchId }) => batchId).sort());
    const fsd = await identities(fixture, "fsd");
    expect(fsd).toHaveLength(1);
    const fsdEpoch = (await working(fixture)).epochs.fsd;
    const review = e2Data(await readRecords({ ...input, kind: "review" }), "read confirmed review");

    const beforeTdd = await observe(fixture);
    expect(e2Failure(await confirmLayer({ project: fixture.project, layer: "tdd" }), "PHASE_NOT_OPEN").details?.effect).toBe("none");
    expect(await observe(fixture)).toEqual(beforeTdd);

    expect(await openTdd(fixture)).toMatchObject({ mode: "written", file: E2_TDD_FILE, chunks: expect.arrayContaining([E2_TDD_ROOT, E2_TDD_TEST]) });
    const current = e2Data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: fixture.version } }), "read live direct TEST graph");
    expect(current.semantic.graphSchema).toBe("ait-specgraph/2");
    expect(current.semantic.artifacts).toEqual(expect.arrayContaining([
      { owner: E2_CHILD_TEST, target: V048_LEAF_TEST_FILE }, { owner: E2_TDD_TEST, target: V048_UNIT_TEST_FILE },
      { owner: E2_TDD_ROOT, target: E2_ARTIFACT },
    ]));
    expect(current.semantic.testCoverage).toEqual(expect.arrayContaining([
      expect.objectContaining({ test: E2_CHILD_TEST, unitTargets: [E2_TDD_TEST] }),
      expect.objectContaining({ test: E2_TDD_TEST, subjects: [E2_TDD_ROOT] }),
    ]));
    expect(await identities(fixture, "fsd")).toEqual(fsd);
    expect((await working(fixture)).epochs.fsd).toBe(fsdEpoch);
    expect(e2Data(await readRecords({ ...input, kind: "review" }), "read retained review")).toEqual(review);
    expect(e2Data(await readVersionSnapshot(input), "read current TDD phase").phase).toBe("tdd-creating");
  });

  it("reconfirms retained FSD and TDD in order and admits generation after the TDD confirmation", { timeout: 60_000 }, async () => {
    const fixture = await openFixture();
    const input = fixtureInput(fixture);
    const { project } = input;
    await confirmFsdWithReviewedDesign(fixture, true);
    await openTdd(fixture, { confirmationContracts: true });
    const initialTdd = await observe(fixture);
    const initialSource = initialTdd.working.acceptedFiles.find(({ file }) => file === E2_TDD_FILE)?.source.path;
    if (initialSource === undefined) throw new Error("Missing the first accepted TDD source");
    await rejectTddWithoutAcceptedSource(fixture, initialSource, "tdd-creating");
    expect(await observe(fixture)).toEqual(initialTdd);
    const firstTdd = e2Data(await confirmTddWithObservedProgress(fixture, "tdd-creating"), "confirm the original TDD");
    await expectSharedRetainedConfirmationSource(fixture);
    const original = await observe(fixture);
    const [, originalFsd = [], originalTdd = []] = original.confirmed;
    const originalDesign = await v028Current(fixture);
    const retainedTdd = original.working.acceptedFiles.find(({ file }) => file === E2_TDD_FILE);
    if (retainedTdd?.batchId == null) throw new Error("Missing the original accepted TDD source");
    const generation = { ...input, owner: E2_TDD_ROOT, contentMode: "inline" as const };

    expect(e2Data(await reopenLayer({ project, layer: "prd" }), "reopen the unchanged PRD").phase).toBe("prd-creating");
    const beforePrd = await observe(fixture);
    for (const layer of ["fsd", "tdd"] as const) {
      expect(e2Failure(await confirmLayer({ project, layer }), "PHASE_NOT_OPEN").details?.effect).toBe("none");
    }
    expect(await observe(fixture)).toEqual(beforePrd);

    expect(e2Data(await confirmLayer({ project, layer: "prd" }), "reconfirm unchanged PRD")).toMatchObject({
      phase: "prd-confirm", confirmedBatchIds: [],
    });
    const beforeFsd = await observe(fixture);
    expect(e2Failure(await confirmLayer({ project, layer: "tdd" }), "PHASE_NOT_OPEN").details?.effect).toBe("none");
    expect(await observe(fixture)).toEqual(beforeFsd);
    expect(e2Data(await confirmLayer({ project, layer: "fsd" }), "directly reconfirm retained FSD")).toMatchObject({
      phase: "fsd-confirm", interfaceReview: { state: "valid" },
    });

    const beforeTdd = await observe(fixture);
    const [, fsd = []] = beforeTdd.confirmed;
    expect(fsd).toEqual([...originalFsd, expect.objectContaining({ batchIds: [], changedChunks: [] })]);
    expect(fsd.at(-1)?.id).not.toBe(originalFsd.at(-1)?.id);
    expect(beforeTdd.reviews.records).toEqual(original.reviews.records);
    expect(e2Failure(await prepareGeneration(generation), "TDD_NOT_CONFIRMED").details?.effect).toBe("none");
    expect(await observe(fixture)).toEqual(beforeTdd);

    await rejectTddWithoutAcceptedSource(fixture, retainedTdd.source.path, "fsd-confirm");
    expect(await observe(fixture)).toEqual(beforeTdd);

    expect(e2Data(await confirmTddWithObservedProgress(fixture, "fsd-confirm"), "directly reconfirm retained TDD")).toMatchObject({
      phase: "tdd-confirm", confirmedChunks: firstTdd.confirmedChunks, confirmedBatchIds: [retainedTdd.batchId],
    });
    const tdd = await identities(fixture, "tdd");
    expect(tdd).toEqual([...originalTdd, expect.objectContaining({ batchIds: [], changedChunks: [] })]);
    expect(tdd.at(-1)?.id).not.toBe(originalTdd.at(-1)?.id);
    expect(await identities(fixture, "fsd")).toEqual(fsd);
    const currentDesign = await v028Current(fixture);
    expect(currentDesign.semantic).toEqual(originalDesign.semantic);
    expect(currentDesign.history).toEqual(originalDesign.history);
    expect(e2Data(await prepareGeneration(generation), "prepare from the retained TDD")).toMatchObject({
      mode: "prepare", delivery: { record: { owner: E2_TDD_ROOT, ownerFile: E2_TDD_FILE, target: E2_ARTIFACT } },
    });

    expect(e2Data(await reopenLayer({ project, layer: "tdd" }), "reopen TDD for unchanged design acceptance").phase)
      .toBe("tdd-creating");
    const discussion = await v048Analyze(fixture, "tdd.create", V048_TDD_SCOPE);
    expect(await v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, discussion, [])).toMatchObject({
      mode: "written", file: E2_TDD_FILE,
    });
    const accepted = await working(fixture);
    expect(accepted.acceptedFiles.find(({ file }) => file === E2_TDD_FILE)).toMatchObject({
      batchId: null, retainedEpoch: accepted.epochs.tdd,
    });
    e2Data(await confirmTddWithObservedProgress(fixture, "tdd-creating"), "confirm the accepted unchanged TDD design");
    expect(e2Data(await reopenLayer({ project, layer: "tdd" }), "reopen the confirmed TDD design").phase).toBe("tdd-creating");
    e2Data(await confirmTddWithObservedProgress(fixture, "tdd-creating", [E2_TDD_FILE]), "reconfirm the carried TDD design");
  });

  it("prepares and uses one progress proposal before planning artifact reuse for reopened indexed TDD", async () => {
    const fixture = await openFixture();
    const { project, version } = fixture;
    const context = e2Data(await readLayerCommandContext({ project }), "read the indexed fixture");
    const { current, working } = context;
    if (working === null) throw new Error("Missing indexed working state");
    expect(current.semantic).toMatchObject({ projection: "indexed/1" });
    const fingerprint = current.semantic.revision;
    const reopened = {
      ...context,
      header: { ...context.header, phase: "tdd-creating" as const, revision: current.revision },
      working: { ...working, state: { ...working.state,
        epochs: { ...working.state.epochs, tdd: working.state.epochs.tdd + 1 },
        originalRequest: { text: fixture.request, fingerprint: e2Sha256(fixture.request) },
        confirmations: [{ id: fingerprint, layer: "tdd" as const, beforeRevision: fingerprint,
          afterRevision: fingerprint, beforeIndex: 0, afterIndex: 0, changes: [], invalidated: true as const }],
      } },
    };
    const emptyWrites = { scope: { root: project.cwd }, changes: [] };
    const proposal: VersionRecords.VersionProgressProposal = { sourceRevision: current.revision,
      versionRevision: current.revision, version, layer: "tdd", commit: "pending", phase: "tdd-confirm",
      committed: [E2_TDD_ROOT], reopened: [], changes: ["confirmed-tdd-batch"], invalidatedChanges: [],
      writes: { scope: { root: project.cwd }, changes: [] } };
    const commit = vi.fn();
    const operations: LayerConfirmationOperations = {
      parseConfirmInput: () => ({ ok: true, data: { project, layer: "tdd", review: undefined } }),
      readLayerCommandContext: async () => ({ ok: true, data: reopened }),
      phaseForCreating: () => "tdd-creating",
      phaseForConfirm: () => "tdd-confirm",
      requireNewProfile: () => ({ ok: true, data: null }),
      lifecyclePath: () => working.state.base.path,
      lifecycleFailure: (code, error) => ({ ok: false, code, error }),
      checkAcceptedArtifactAnalysis: async () => ({ ok: true, data: null }),
      validationRequired: () => [],
      governanceReportFailure: (_report, error) => ({ ok: false, code: "SPEC_INVALID", error }),
      prepareInterfaceReview: async () => ({ ok: true, data: { status: undefined, writes: emptyWrites } }),
      semanticChangeId: () => fingerprint,
      planReuseConfirmationState: () => ({ ok: true, data: { after: current, writes: emptyWrites } }),
      commitLayerWrites: async (writes, result) => {
        commit(writes);
        return { ok: true, data: result };
      },
    };
    const governance = vi.spyOn(Governance, "evaluateLayerGovernance").mockResolvedValue({
      ok: true, data: { passed: true, issues: [], fingerprint },
    });
    const progress = vi.spyOn(VersionRecords, "prepareVersionProgress").mockResolvedValue({ ok: true, data: proposal });
    const reuse = vi.spyOn(GenerationReceipts, "planArtifactReuses").mockResolvedValue({ ok: true, data: {
      kind: "normal-baseline", project, version, sourceRevision: fingerprint, mutationId: fingerprint,
      requestFingerprint: fingerprint, ledgerBeforeFingerprint: fingerprint, records: [], evidenceRecords: [], writes: emptyWrites,
    } });
    try {
      const result = e2Data(await confirmLayerWithOperations({ project, layer: "tdd" }, operations), "reconfirm indexed TDD");
      expect(result).toMatchObject({ phase: proposal.phase, confirmedChunks: proposal.committed, confirmedBatchIds: proposal.changes });
      expect(governance).toHaveBeenCalledTimes(1);
      expect(progress).toHaveBeenCalledTimes(1);
      expect(progress).toHaveBeenCalledWith({ project, version, before: current, working: current,
        layer: "tdd", expectedPhase: "tdd-creating", nextPhase: "tdd-confirm", commit: "pending" });
      expect(reuse).toHaveBeenCalledTimes(1);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(commit.mock.calls[0]![0]).toContain(proposal.writes);
      const order = [governance, progress, reuse, commit].map((spy) => spy.mock.invocationCallOrder[0]!);
      expect(order).toEqual([...order].sort((left, right) => left - right));

      const error = "TDD confirmation has changes without current accepted design sources";
      const blocked: Protocol.Failure = { ok: false, code: "IMPACT_UNRESOLVED", error, details: {
        effect: "none", retryable: false, issues: [{ code: "IMPACT_UNRESOLVED", message: error, severity: "block",
          file: E2_TDD_FILE, chunk: E2_TDD_ROOT, field: "confirmationSources" }],
      } };
      progress.mockClear().mockResolvedValueOnce(blocked);
      reuse.mockClear();
      commit.mockClear();
      expect(await confirmLayerWithOperations({ project, layer: "tdd" }, operations)).toBe(blocked);
      expect(progress).toHaveBeenCalledTimes(1);
      expect(reuse).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
    } finally {
      governance.mockRestore();
      progress.mockRestore();
      reuse.mockRestore();
    }
  });

  it("rejects final confirmation before the active version has an effective TDD confirmation", async () => {
    const fixture = await openFixture();
    const accepted = { ...fixtureInput(fixture), accepted: true as const };
    const before = await observe(fixture);
    const execute = vi.spyOn(Acceptance, "executeAcceptance");
    const bind = vi.spyOn(RepositoryHistory, "bindArtifactCommit");
    const save = vi.spyOn(VersionRecords, "saveFinalConfirmation");
    try {
      const refused = { ...accepted, accepted: false } as unknown as Parameters<typeof confirmVersion>[0];
      expect(e2Failure(await confirmVersion(refused), "USAGE_ERROR").details?.effect).toBe("none");
      expect(e2Failure(await confirmVersion({ ...accepted, version: "v1.1" }), "PHASE_NOT_OPEN").details?.effect).toBe("none");
      expect(e2Failure(await confirmVersion(accepted), "PHASE_NOT_OPEN").details?.effect).toBe("none");
      expect(await observe(fixture)).toEqual(before);
      expect(execute).not.toHaveBeenCalled();
      expect(bind).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
    } finally {
      execute.mockRestore();
      bind.mockRestore();
      save.mockRestore();
    }
  });

  it("coordinates each managed TEST round, artifact binding, final record and merge", { timeout: 240_000 }, async () => {
    const fixture = await openFixture(true);
    const input = fixtureInput(fixture);
    const accepted = { ...input, accepted: true as const };
    await prepareConfirmationArtifacts(fixture);
    const hostStart = e2Git(input.project.cwd, ["rev-parse", "HEAD"]);
    const docsStart = e2Git(fixture.root.root, ["rev-parse", "HEAD"]);
    const artifactPaths = [E2_ARTIFACT, ...E2_CONFIRMATION_RUNS.map(({ file }) => file)].sort();
    const requiredRuns = E2_CONFIRMATION_RUNS.map(({ id }) => id);
    const [unitRun, leafRun, rootRun] = E2_CONFIRMATION_RUNS;
    const retriedTrace = [unitRun.id, leafRun.id, leafRun.id, rootRun.id];
    const prepared = vi.spyOn(VersionRecords, "prepareFinalConfirmation");
    const execute = vi.spyOn(Acceptance, "executeAcceptance");
    const evaluate = vi.spyOn(VersionRecords, "evaluateFinalInvocation");
    const readRound = vi.spyOn(EvidenceRegistry, "readAcceptanceRound");
    const readLedger = vi.spyOn(EvidenceRegistry, "readRecords");
    const bind = vi.spyOn(RepositoryHistory, "bindArtifactCommit");
    const save = vi.spyOn(VersionRecords, "saveFinalConfirmation");
    const readOutcome = async (index: number) => {
      const actual: Protocol.Result<Acceptance.Outcome> = await execute.mock.results[index]!.value;
      return e2Data(actual, "managed TEST outcome");
    };
    const readPhase = async () => e2Data(await readVersionSnapshot(input), "read final confirmation phase");
    const readRecord = async () => e2Data(await VersionRecords.readFinalConfirmation(input), "read effective final record");
    try {
      expect(e2Failure(await confirmVersion(accepted), "ACCEPTANCE_PLAN_REQUIRED").details?.effect).toBe("none");
      expect(execute).not.toHaveBeenCalled();
      const publicPlan = await configureConfirmationRuns(fixture);
      const failureFlag = path.join(input.project.cwd, E2_FAIL_LEAF);
      fs.writeFileSync(failureFlag, "fail leaf TEST\n");
      const rejected = e2Failure(await confirmWithoutSpecReadsBeforeTest(input.project,
        () => confirmVersion({ ...accepted, includeObservation: true })), "ACCEPTANCE_FAILED");
      const failedRound = await readOutcome(0);
      expect(rejected.details).toMatchObject({ effect: "partial", issues: failedRound.issues });
      expect(rejected).not.toHaveProperty("data");
      expect(failedRound).toMatchObject({ ran: true, passed: false, exitCode: 1, evidence: [
        { runId: unitRun.id, target: unitRun.owner, status: "passed", exitCode: 0,
          startedAt: expect.any(String), finishedAt: expect.any(String) },
        { runId: leafRun.id, target: leafRun.owner, status: "failed", exitCode: 1,
          startedAt: expect.any(String), finishedAt: expect.any(String) },
        { runId: rootRun.id, target: rootRun.owner, status: "not-run", exitCode: null,
          startedAt: null, finishedAt: null, reason: expect.stringContaining("prerequisite") },
      ] });
      expect(readConfirmationRuns(fixture)).toEqual([unitRun.id, leafRun.id]);
      expect(await readPhase()).toMatchObject({ phase: "tdd-confirm", confirmationToken: null });
      expect(await readRecord()).toBeNull();
      expect(e2Git(input.project.cwd, ["rev-parse", "HEAD"])).toBe(hostStart);
      expect(evaluate).not.toHaveBeenCalled();
      expect(bind).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();

      fs.unlinkSync(failureFlag);
      const writeIssue = { code: "WRITE_FAILED", message: "final record storage unavailable", severity: "block" as const };
      save.mockResolvedValueOnce({ ok: false, code: "WRITE_FAILED", error: writeIssue.message,
        details: { effect: "rolled-back", retryable: true, issues: [writeIssue] } });
      const saveFailure = e2Failure(await confirmWithoutSpecReadsBeforeTest(input.project,
        () => confirmVersion({ ...accepted, includeObservation: true })), "WRITE_FAILED");
      const retriedRound = await readOutcome(1);
      expect(retriedRound).toMatchObject({ ran: true, passed: true, exitCode: 0, issues: [] });
      expect(retriedRound.evidence.map(({ runId }) => runId)).toEqual(requiredRuns);
      expect(retriedRound.evidence[0]).toEqual(failedRound.evidence[0]);
      for (const index of [1, 2]) {
        expect(retriedRound.evidence[index]).toMatchObject({ status: "passed", exitCode: 0,
          startedAt: expect.any(String), finishedAt: expect.any(String) });
        expect(retriedRound.evidence[index]!.id).not.toBe(failedRound.evidence[index]!.id);
      }
      expect(readConfirmationRuns(fixture)).toEqual(retriedTrace);
      const boundHead = e2Git(input.project.cwd, ["rev-parse", "HEAD"]);
      expect(boundHead).not.toBe(hostStart);
      expect(e2Git(input.project.cwd, ["diff-tree", "--no-commit-id", "--name-only", "-r", boundHead]).split("\n").sort())
        .toEqual(artifactPaths);
      expect(saveFailure.error).toBe(writeIssue.message);
      expect(saveFailure.details).toEqual({ effect: "partial", retryable: true, issues: [writeIssue,
        expect.objectContaining({ code: "ARTIFACT_COMMIT_CREATED", severity: "warning", message: expect.stringContaining(boundHead) })] });
      expect(saveFailure).not.toHaveProperty("data");
      expect(await readPhase()).toMatchObject({ phase: "tdd-confirm", confirmationToken: null, binding: { hostCommit: null } });
      expect(await readRecord()).toBeNull();
      expect(e2Git(fixture.root.root, ["rev-parse", "HEAD"])).toBe(docsStart);

      const acceptedEvidence = retriedRound.evidence[0]!;
      const listEvidencePaths = async () => e2Data(await EvidenceRegistry.listRecordPaths({ ...input, kind: "acceptance" }),
        "list the stored acceptance paths");
      const paths = await listEvidencePaths();
      const evidenceFile = paths.find((file) => path.basename(file) === e2Sha256(acceptedEvidence.id) + ".json");
      if (evidenceFile === undefined) throw new Error("The retained TEST result has no stored record");
      const absoluteEvidencePath = path.join(input.project.cwd, evidenceFile);
      const intactEvidence = fs.readFileSync(absoluteEvidencePath);
      try {
        fs.writeFileSync(absoluteEvidencePath, "{}");
        const damaged = e2Failure(await confirmVersion(accepted), "SOURCE_INVALID");
        expect(damaged.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
          expect.objectContaining({ code: "SOURCE_INVALID", file: evidenceFile }),
        ]) });
        expect(execute).toHaveBeenCalledTimes(2);
        expect(evaluate).toHaveBeenCalledTimes(1);
        expect(bind).toHaveBeenCalledTimes(1);
        expect(save).toHaveBeenCalledTimes(1);
        expect(readConfirmationRuns(fixture)).toEqual(retriedTrace);
        expect(e2Git(input.project.cwd, ["rev-parse", "HEAD"])).toBe(boundHead);
      } finally {
        fs.writeFileSync(absoluteEvidencePath, intactEvidence);
      }

      const plain = e2Data(await confirmVersion(accepted), "confirm with ordinary result");
      expect(plain).not.toHaveProperty("observed");
      expect(plain).toMatchObject({ confirmed: true, version: input.version, binding: { hostCommit: boundHead, docsCommit: null },
        acceptance: { ran: false, passed: true, exitCode: null } });
      expect(plain.acceptance).toEqual(await readOutcome(2));
      expect(plain.acceptance.evidence).toEqual(retriedRound.evidence);
      expect(evaluate.mock.calls[1]![0].ledger).toEqual(evaluate.mock.calls[0]![0].ledger);
      expect(await listEvidencePaths()).toEqual(paths);
      expect(await readRecord()).toMatchObject({ schema: "ait-final-confirmation/2", state: "confirmed",
        request: { artifactPaths, version: input.version }, result: plain });
      expect(await readPhase()).toMatchObject({ phase: "version-confirmed", confirmationToken: plain.confirmationToken, binding: plain.binding });
      expect(readConfirmationRuns(fixture)).toEqual(retriedTrace);
      expect(e2Git(input.project.cwd, ["rev-parse", "HEAD"])).toBe(boundHead);

      const rechecked = e2Data(await confirmVersion(accepted), "recheck after the completed round was confirmed");
      const recheckedEvidence = rechecked.acceptance.evidence;
      expect(rechecked.acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0, issues: [] });
      expect(recheckedEvidence.map(({ runId }) => runId)).toEqual(requiredRuns);
      expect(recheckedEvidence.every(({ id, status, exitCode }) => status === "passed" && exitCode === 0 &&
        plain.acceptance.evidence.every((previous) => previous.id !== id))).toBe(true);
      expect((await readRecord())?.result).toEqual(rechecked);
      expect(readConfirmationRuns(fixture)).toEqual([...retriedTrace, ...requiredRuns]);

      const historicalRecords = paths.filter((file) => path.posix.basename(path.posix.dirname(file)) === "records")
        .map((file) => fs.realpathSync(path.join(input.project.cwd, file)));
      const latestPaths = await listEvidencePaths();
      const currentRecords = recheckedEvidence.map(({ id }) => {
        const file = latestPaths.find((candidate) => path.basename(candidate) === e2Sha256(id) + ".json");
        if (file === undefined) throw new Error("The current TEST result has no stored record");
        expect(paths).not.toContain(file);
        return fs.realpathSync(path.join(input.project.cwd, file));
      });
      expect(historicalRecords.length).toBeGreaterThan(0);
      const observed = await (async () => {
        const readFile = vi.spyOn(fs.promises, "readFile");
        try {
          const result = await confirmVersion({ ...accepted, includeObservation: true });
          const reads = readFile.mock.calls.flatMap(([file]) => typeof file === "string" ? [file] : []);
          expect(reads.filter((file) => historicalRecords.some((old) => path.relative(old, file) === ""))).toEqual([]);
          expect(currentRecords.every((current) => reads.some((file) => path.relative(current, file) === ""))).toBe(true);
          return e2Data(result, "confirm with invocation observation");
        } finally {
          readFile.mockRestore();
        }
      })();
      const actual = await readOutcome(4);
      const preparation: Awaited<ReturnType<typeof VersionRecords.prepareFinalConfirmation>> = await prepared.mock.results[6]!.value;
      const gate = e2Data(preparation, "read design facts used by the same invocation");
      expect(gate.revoked).toBe(true);
      expect(gate.facts).toMatchObject({ view: { graph: { graphSchema: "ait-specgraph/2" }, documents: [] } });
      expect(gate.confirmedEvidenceIds).toEqual(recheckedEvidence.map(({ id }) => id));
      const evaluation: Awaited<ReturnType<typeof VersionRecords.evaluateFinalInvocation>> = await evaluate.mock.results[3]!.value;
      const evaluated = e2Data(evaluation, "read evaluated facts for the successful invocation");
      expect(evaluated.generationEnforcement).toBe("block");
      expect(evaluated.snapshot).toMatchObject({ graphSchema: "ait-specgraph/2", version: { kind: "version", id: input.version } });
      expect(evaluated.snapshot.artifacts).toEqual(expect.arrayContaining([
        { owner: E2_TDD_ROOT, target: E2_ARTIFACT },
        ...E2_CONFIRMATION_RUNS.map(({ owner, file }) => ({ owner, target: file })),
      ]));
      expect(observed.acceptance).toEqual(actual);
      expect(actual).toMatchObject({ ran: true, passed: true, exitCode: 0, issues: [] });
      expect(observed.observed).toEqual({ artifactCount: artifactPaths.length, snapshot: evaluated.snapshot,
        generationEnforcement: evaluated.generationEnforcement,
        acceptance: { version: input.version, mode: "current", command: "node --test",
          plan: gate.facts.plan, publicPlan, scope: gate.facts.acceptanceFacts.configuration.scope, evidence: actual.evidence,
          check: { passed: true, issues: actual.issues, fingerprint: gate.facts.plan.fingerprint } } });
      expect(actual.evidence.map(({ runId }) => runId).sort()).toEqual([...requiredRuns].sort());
      expect(actual.evidence.every(({ id, status, exitCode }) => status === "passed" && exitCode === 0 &&
        recheckedEvidence.every((previous) => previous.id !== id))).toBe(true);
      const { observed: _observation, ...official } = observed;
      const recorded = await readRecord();
      expect(recorded?.request).toMatchObject({ artifactPaths, source: { acceptancePlanFingerprint: gate.facts.plan.fingerprint } });
      expect(recorded?.request.source).toEqual(evaluated.source);
      expect(recorded?.confirmation).toEqual(evaluated.confirmation);
      expect(recorded?.result).toEqual(official);
      expect(await readPhase()).toMatchObject({ phase: "version-confirmed", confirmationToken: official.confirmationToken,
        binding: official.binding });
      const fullTrace = [...retriedTrace, ...requiredRuns, ...requiredRuns];
      expect(readConfirmationRuns(fixture)).toEqual(fullTrace);

      expect(prepared).toHaveBeenCalledTimes(7);
      expect(execute).toHaveBeenCalledTimes(5);
      expect(evaluate).toHaveBeenCalledTimes(4);
      expect(bind).toHaveBeenCalledTimes(4);
      expect(save).toHaveBeenCalledTimes(4);
      for (const [index, preparationIndex] of [2, 4, 5, 6].entries()) {
        const preparationOrder = prepared.mock.invocationCallOrder[preparationIndex]!;
        const executeOrder = execute.mock.invocationCallOrder[index + 1]!;
        const evaluateOrder = evaluate.mock.invocationCallOrder[index]!;
        const bindOrder = bind.mock.invocationCallOrder[index]!;
        const roundReads = readRound.mock.invocationCallOrder.flatMap((order, callIndex) =>
          order > executeOrder && order < evaluateOrder ? [callIndex] : []);
        expect(roundReads).toHaveLength(1);
        const readIndex = roundReads[0]!;
        expect(readRound.mock.calls[readIndex]).toEqual([{ ...input, purpose: "version.confirm" }]);
        const ledgerResult: Awaited<ReturnType<typeof EvidenceRegistry.readAcceptanceRound>> = await readRound.mock.results[readIndex]!.value;
        const ledger = e2Data(ledgerResult, "read the committed TEST round supplied to final evaluation");
        const gateResult: Awaited<ReturnType<typeof VersionRecords.prepareFinalConfirmation>> = await prepared.mock.results[preparationIndex]!.value;
        const executionGate = e2Data(gateResult, "read the original preparation facts");
        expect(execute.mock.calls[index + 1]![1]).toBe(executionGate.confirmedEvidenceIds);
        const evaluationInput = evaluate.mock.calls[index]![0];
        expect(evaluationInput.facts).toBe(executionGate.facts);
        expect(evaluationInput.outcome).toBe(await readOutcome(index + 1));
        expect(evaluationInput.ledger).toBe(ledger);
        expect(ledger).toMatchObject({ version: input.version, kind: "acceptance",
          roundWindow: { purpose: "version.confirm" } });
        const physicalRecords = new Map(ledger.records.map((record) => [record.id, record]));
        if (index >= 2) {
          for (const earlier of (await readOutcome(index)).evidence) {
            expect(physicalRecords.has(earlier.id)).toBe(false);
          }
        }
        for (const evidence of evaluationInput.outcome.evidence) {
          const record = physicalRecords.get(evidence.id);
          if (record === undefined) throw new Error(`Execution ${evidence.id} was omitted from the committed TEST round`);
          expect(ledger.activeIds).toContain(evidence.id);
          expect(e2Sha256(record.payload)).toBe(record.payloadHash);
          expect(JSON.parse(Buffer.from(record.payload).toString("utf8"))).toMatchObject({ evidence });
        }
        const order = [preparationOrder, executeOrder, readRound.mock.invocationCallOrder[readIndex]!,
          evaluateOrder, bindOrder, save.mock.invocationCallOrder[index]!];
        expect(order).toEqual([...order].sort((left, right) => left - right));
        expect(readLedger.mock.calls.filter(([request], callIndex) => request.kind === "acceptance" &&
          readLedger.mock.invocationCallOrder[callIndex]! > executeOrder &&
          readLedger.mock.invocationCallOrder[callIndex]! < bindOrder)).toEqual([]);
      }
      expect(execute).toHaveBeenLastCalledWith({ project: input.project, plan: gate.facts.plan, purpose: "version.confirm",
        facts: gate.facts.acceptanceFacts }, gate.confirmedEvidenceIds);
      expect(e2Git(input.project.cwd, ["rev-parse", "HEAD"])).toBe(boundHead);
      expect(e2Git(fixture.root.root, ["rev-parse", "HEAD"])).toBe(docsStart);

      const merged = e2Data(await mergeVersion({ ...accepted, confirmationToken: official.confirmationToken }), "merge effective confirmation");
      expect(merged.binding).toMatchObject({ hostCommit: boundHead, docsAnchor: input.version,
        docsCommit: e2Git(fixture.root.root, ["rev-parse", "HEAD"]) });
      expect(await readPhase()).toMatchObject({ phase: "merged" });
      expect(execute).toHaveBeenCalledTimes(5);
      expect(readConfirmationRuns(fixture)).toEqual(fullTrace);
    } finally {
      prepared.mockRestore();
      execute.mockRestore();
      evaluate.mockRestore();
      readRound.mockRestore();
      readLedger.mockRestore();
      bind.mockRestore();
      save.mockRestore();
    }
  });
});
