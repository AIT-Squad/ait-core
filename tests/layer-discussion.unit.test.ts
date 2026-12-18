import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import fsDefault from "node:fs";
import * as path from "node:path";
import { executeOperation } from "../src/api/operations.js";
import type { Decision, EvolutionDiscussionResult, GraphChanges, InterfaceReviewContext, InterfaceReviewSubmission, LayerConfirmResult } from "../src/api/types.js";
import type { ProjectRoot } from "../src/foundation/root.js";
import * as atomicIo from "../src/foundation/io.js";
import { encodeIndexedGraph, encodeIndexedIndex, encodeMigrationStorage, hashChangeBatch, hashIndexedRevisions,
  type IndexedView, type IndexedViewInput, type Specs } from "../src/doc-model/schemas.js";
import { emptySpecState, type Edge } from "../src/specgraph/graph-model.js";
import {
  applyLayerDecision,
  confirmLayer,
  readLayerDiscussionContext,
  readPendingLayerImpacts,
  reopenLayer,
  reviewLayer,
  reviewLayerInContext,
  type Applied,
  type ApplyLayerDecisionInput,
  type Discussion,
  type SpecScope,
} from "../src/new-model/model-manager.js";
import type * as Foundation from "../src/foundation/types.js";
import type * as Protocol from "../src/protocol/types.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import * as snapshotReads from "../src/specgraph/snapshot.js";
import * as specProposals from "../src/specgraph/model.js";
import * as discussionSources from "../src/context/sources.js";
import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";
import { openVersion, readLayerConfirmations, readLayerWorkingState, type LayerWorkingState } from "../src/versioning/version-manager.js";
import { commitAll, createLifecycleWorkspace, emptyGraph, initializeRepository, node, writeFile, type LifecycleWorkspace } from "./fixtures/lifecycle.js";

const workspaces: LifecycleWorkspace[] = [];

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

const E2_REQUEST = "把完整规格生命周期推进到递归模块和文件设计，并保留完整业务来源。";

interface E2Fixture {
  root: ProjectRoot;
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  request: string;
}

interface E2ReviewApply {
  discussion: Discussion;
  applied: Applied;
  input: ApplyLayerDecisionInput;
}

type E2Ledger = LayerWorkingState;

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

async function e2ExecuteWriteSets(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  sourceRevision: Protocol.Sha256;
  writeSets: Foundation.WriteSet[];
  label: string;
}): Promise<void> {
  const changes = input.writeSets.flatMap((set) => {
    expect(path.resolve(set.scope.root)).toBe(path.resolve(input.project.cwd));
    return set.changes;
  });
  expect(changes.length, `${input.label} must produce real finite writes`).toBeGreaterThan(0);
  e2Data(await atomicIo.commitWriteSet({ writeSet: { scope: { root: input.project.cwd }, changes } }), input.label);
}

async function e2InitializeGraph(project: Protocol.ProjectContext, graph: "ait-specgraph/1" | "ait-specgraph/2"): Promise<Specs.MutationSnapshot> {
  const empty = e2Data(emptySpecState({ project }), "emptySpecState");
  const writes = empty.writes;
  if (graph === "ait-specgraph/1") {
    // Install a historical empty envelope before opening a version. The lifecycle will inherit and update it.
    const graphWrite = writes.changes.find((change) => change.path === "project-docs/.meta/specgraph.yaml");
    if (graphWrite?.action !== "write") throw new Error("Missing empty baseline graph write");
    graphWrite.bytes = e2Data(encodeIndexedGraph({
      nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
    }), "encode the canonical empty legacy graph");
  }
  await e2ExecuteWriteSets({ project, version: { kind: "baseline" },
    sourceRevision: empty.snapshot.revision, writeSets: [writes], label: "initialize spec-evolution empty baseline" });
  const baseline = e2Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "read initialized baseline");
  expect(baseline.semantic.graphSchema).toBe(graph === "ait-specgraph/1" ? undefined : graph);
  return baseline;
}

async function e2OpenFixture(input: {
  version?: Protocol.VersionId;
  request?: string;
  graph?: "ait-specgraph/2";
  commitBaseline?: boolean;
} = {}): Promise<E2Fixture> {
  const workspace = createLifecycleWorkspace({ prefix: "ait-new-model-", initializeGit: false });
  workspaces.push(workspace);
  const { project, env } = workspace;
  const { cwd, docsRoot, metaRoot } = project;
  const projectDocs = path.dirname(docsRoot);
  fs.mkdirSync(docsRoot, { recursive: true });
  initializeRepository(cwd, env);
  initializeRepository(projectDocs, env);
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(env)])) {
    if (process.env[key] !== env[key]) vi.stubEnv(key, env[key]);
  }
  const baseline = await e2InitializeGraph(project, input.graph ?? "ait-specgraph/1");
  expect(baseline.semantic).toMatchObject({
    profile: "spec-evolution/1",
    version: { kind: "baseline" },
    chunks: [],
    documents: [],
  });
  if (input.commitBaseline) {
    writeFile(cwd, ".gitignore", "project-docs/\n");
    commitAll(cwd, "Initialize the fixture host", env);
    commitAll(projectDocs, "Initialize the fixture specification baseline", env);
  }
  const version = input.version ?? E2_VERSION;
  const opened = e2Data(await openVersion({
    project,
    version,
    title: "E2 layer lifecycle fixture",
  }), "openVersion");
  expect(opened).toMatchObject({ version, phase: "empty" });
  return {
    root: { cwd, root: projectDocs, docs: docsRoot, meta: metaRoot },
    project,
    version,
    request: input.request ?? E2_REQUEST,
  };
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

function e2PrdChanges(note = "第一版完整需求"): Specs.ChangeSet {
  const graph = emptyGraph();
  graph.nodes.set.push(
    node(E2_PRD_ROOT, E2_PRD_FILE, "prd", null, "root"),
    node(E2_PRD_REQUIREMENT, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"),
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
  const graph = emptyGraph();
  graph.nodes.set.push(
    node(E2_FSD_ROOT, E2_FSD_FILE, "fsd", null, "root"),
    node(E2_FSD_RESPONSIBILITY, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"),
    node(E2_FSD_TEST, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "test"),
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
  const graph = emptyGraph();
  graph.nodes.set.push(
    node(E2_CHILD_FSD_ROOT, E2_CHILD_FSD_FILE, "fsd", null, "root"),
    node(
      E2_CHILD_RESPONSIBILITY,
      E2_CHILD_FSD_FILE,
      "fsd",
      E2_CHILD_FSD_ROOT,
      "responsibility",
    ),
    node(E2_CHILD_TEST, E2_CHILD_FSD_FILE, "fsd", E2_CHILD_FSD_ROOT, "test"),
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

async function e2CreatePrd(
  fixture: E2Fixture,
  note = "第一版完整需求",
  request = fixture.request,
): Promise<E2ReviewApply> {
  return e2ReviewAndApply({
    fixture,
    layer: "prd",
    scope: { kind: "prd", file: E2_PRD_FILE },
    changes: e2PrdChanges(note),
    request,
  });
}

function e2SourceRef(
  snapshot: Specs.Snapshot,
  id: Protocol.ChunkId,
): Specs.ChunkSourceRef {
  const chunk = snapshot.chunks.find((candidate) => candidate.id === id);
  const document = chunk === undefined
    ? undefined
    : snapshot.documents.find((candidate) => candidate.file === chunk.file);
  const range = document?.chunks.find((candidate) => candidate.id === id);
  if (chunk === undefined || document === undefined || range === undefined) {
    throw new Error(`无法为 ${id} 绑定真实当前来源`);
  }
  return {
    file: chunk.file,
    documentSha256: document.sha256,
    range: { ...range },
  };
}

function e2SparseDecisions(input: {
  discussion: Discussion;
  snapshot: Specs.Snapshot;
  modifications?: Readonly<Record<string, string>>;
}): Specs.Decision[] {
  return Object.entries(input.modifications ?? {}).map(([id, content]) => {
    if (!input.discussion.input.requiredDecisions.includes(id)) {
      throw new Error(`Missing current discussion source for ${id}`);
    }
    return { id, action: "modify", before: e2SourceRef(input.snapshot, id), content, reason: `Apply actual change to ${id}` };
  });
}

function e2HistoricalChange(before: Specs.MutationSnapshot, changes: Specs.ChangeSet,
  layer: Protocol.Layer): ReturnType<typeof specProposals.projectHistoricalSpecChange> {
  const previous = before.history?.batches ?? [];
  const prior = previous.at(-1);
  if (prior === undefined) throw new Error("The historical fixture needs the genuine preceding change record");
  const archived: Omit<Specs.ChangeBatch, "id"> = {
    baseRevision: before.revision, changes,
    validation: { stage: layer, policy: before.policy, pendingAllowed: true, required: [] },
    candidateSemanticRevision: prior.candidateSemanticRevision,
    reportFingerprint: prior.reportFingerprint,
  };
  const digest = hashChangeBatch(archived);
  if (!digest.ok) return digest;
  const id = `chg-${digest.data}`;
  const history: Specs.ChangeHistory = {
    protocol: "spec-change/1", basedOnRevision: before.history!.basedOnRevision,
    batches: [...previous, { ...archived, id }],
  };
  return specProposals.projectHistoricalSpecChange({ before, history, batchIndex: previous.length, changes });
}

function e2ReadLedger(fixture: E2Fixture): E2Ledger {
  const file = path.join(
    fixture.project.metaRoot,
    "spec-lifecycle",
    `${fixture.version}.json`,
  );
  return JSON.parse(fs.readFileSync(file, "utf8")) as E2Ledger;
}

function e2ProjectPath(
  fixture: E2Fixture,
  projectPath: Protocol.ProjectPath,
): string {
  return path.resolve(fixture.project.cwd, ...projectPath.split("/"));
}

function e2ItemCovers(
  item: Discussion["input"]["items"][number],
  id: Protocol.ChunkId,
): boolean {
  return item.source.chunk === id || item.coveredChunks.some((source) => source.chunk === id);
}

const V048_PRD_SCOPE = { id: E2_PRD_ROOT, file: E2_PRD_FILE };

const V048_FSD_SCOPE = { id: E2_FSD_ROOT, file: E2_FSD_FILE, parent: E2_PRD_ROOT };

const V048_CHILD_SCOPE = { childRootId: E2_CHILD_FSD_ROOT, file: E2_CHILD_FSD_FILE, parentSplit: E2_FSD_RESPONSIBILITY };

const V048_PARENT_CLAUSE = "必须保留第一次实际回执，重试失败也保留原来源。";

const V048_CHILD_DEVIATION = "重试失败只保留本次尝试，丢弃第一次回执。";

const V048_ROOT_TEST_FILE = "tests/e2-root-module.test.ts";

const V048_LEAF_TEST_FILE = "tests/e2-leaf-module.test.ts";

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

function v048Modify(discussion: EvolutionDiscussionResult, id: string, content: string): Decision {
  const source = discussion.evolution.required_decisions.find((entry) => entry.id === id);
  if (source === undefined) throw new Error(`Missing actual create source for ${id}`);
  return { id, action: "modify", before_hash: source.before_hash, content, reason: "承接实际讨论来源并修订现有设计" };
}

async function v048CreateFsdFixture(): Promise<E2Fixture> {
  const fixture = await e2OpenFixture({ graph: "ait-specgraph/2" });
  const prd = e2PrdChanges();
  const sibling = `${E2_PRD_ROOT}:audit`;
  prd.graph.nodes.set.push(node(sibling, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
  prd.decisions.push(e2AddDecision(sibling, E2_PRD_FILE,
    e2PrdRequirementContent("独立的审计边界").replaceAll(E2_PRD_REQUIREMENT, sibling), E2_PRD_REQUIREMENT, "建立独立的现有需求"));
  const applyBirth = async (command: V048Create, scope: { file: string }, changes: Specs.ChangeSet,
    graph: GraphChanges) => {
    graph.nodes.set = changes.graph.nodes.set.map(({ containingChunk, ...node }) => ({ ...node, containing_chunk: containingChunk }));
    const decisions = changes.decisions.map((entry): Decision => {
      if (entry.action !== "add") throw new Error("A new graph birth requires explicit additions");
      return { ...entry, placement: { file: entry.placement.file, after_chunk: entry.placement.after } };
    });
    const discussion = await v048Analyze(fixture, command, scope);
    expect(await v048Apply(fixture, command, scope, discussion, decisions, graph)).toMatchObject({
      mode: "written", file: scope.file, evolution: { decisions: decisions.map(({ id, action }) => ({ id, action })) },
    });
  };
  await applyBirth("prd.create", V048_PRD_SCOPE, prd, v048Graph());
  expect(await executeOperation(fixture.project.cwd, "prd.confirm", {})).toMatchObject({ phase: "prd-confirm" });

  const rootTest = v048TestBinding(E2_FSD_TEST, "module", E2_FSD_RESPONSIBILITY, "v048_root_module");
  const root = e2RootFsdChanges();
  const rootResponsibility = root.decisions.find(({ id }) => id === E2_FSD_RESPONSIBILITY);
  if (rootResponsibility?.action !== "add") throw new Error("Missing real parent clause");
  rootResponsibility.content = e2FsdChunk(E2_FSD_RESPONSIBILITY, "批次协调", V048_PARENT_CLAUSE);

  const rootGraph = v048Graph();
  rootGraph.add = [{ src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" }];
  rootGraph.artifacts.set = [{ owner_chunk: E2_FSD_TEST, target_file: V048_ROOT_TEST_FILE }];
  rootGraph.tests.set = [rootTest];
  await applyBirth("fsd.create", V048_FSD_SCOPE, root, rootGraph);

  const child = e2ChildFsdChanges();
  const childResponsibility = child.decisions.find(({ id }) => id === E2_CHILD_RESPONSIBILITY);
  if (childResponsibility?.action !== "add") throw new Error("Missing initial child design");
  childResponsibility.content = e2FsdChunk(E2_CHILD_RESPONSIBILITY, "回执保留", V048_CHILD_DEVIATION);
  const childGraph = v048Graph();
  childGraph.add = child.graph.add;
  childGraph.artifacts.set = [{ owner_chunk: E2_CHILD_TEST, target_file: V048_LEAF_TEST_FILE }];
  childGraph.tests.set = [v048TestBinding(E2_CHILD_TEST, "module", E2_CHILD_RESPONSIBILITY, "v048_leaf_module"),
    { ...rootTest, child_tests: [E2_CHILD_TEST] }];
  await applyBirth("fsd.decompose", V048_CHILD_SCOPE, child, childGraph);
  expect(await executeOperation(fixture.project.cwd, "fsd.confirm", {})).toMatchObject({ phase: "fsd-confirm" });
  return fixture;
}

const E2_ARCHIVE_PROVIDER = E2_FSD_ROOT + ":archive";
const E2_ARCHIVE_DESIGN = "[TDD]-e2-archive";
const E2_ARCHIVE_FILE = "tdd/" + E2_ARCHIVE_DESIGN + ".md";
const E2_ARCHIVE_RECEIPT = 'export type ArchiveReceipt = "archive";';

function receiptProviderContract(provider: "audit" | "archive"): string {
  return provider === "audit" ? 'export function readReceipt(key: string): "audit";'
    : "export function readReceipt(key: string): ArchiveReceipt;";
}

async function confirmReceiptProviderFsd(project: Protocol.ProjectContext): Promise<void> {
  const review = await executeOperation(project.cwd, "fsd.confirm", { reviewContext: true }) as InterfaceReviewContext;
  expect(review.targets.length).toBeGreaterThan(0);
  const submission: InterfaceReviewSubmission = {
    protocol: review.protocol, mutationId: "e2-receipt-" + review.request_fingerprint,
    requestFingerprint: review.request_fingerprint, reviewer: { kind: "model", identity: "e2-receipt-fixture" },
    items: review.targets.map((target) => {
      const source = review.sources.find(({ chunk_id, content }) => chunk_id === target.target_chunk &&
        content.includes("export function readReceipt"));
      if (source === undefined) throw new Error("Missing receipt provider for " + target.target_chunk);
      const line = source.content.split("\n").findIndex((text) => text.includes("export function readReceipt")) + 1;
      const anchor = { sourceId: source.source_id, startLine: line, endLine: line };
      return { targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
        checks: target.criteria.map((criterion) => ({ criterion, verdict: "supported",
          rationale: "The receipt lookup takes a string key and returns the designated provider result.", anchors: [anchor] })),
        scenarios: target.required_scenario_kinds.map((kind) => ({ id: kind, kind, api: "readReceipt",
          inputJson: JSON.stringify({ key: kind === "invalid_input" ? null : "first" }),
          expectedResultJson: JSON.stringify(kind === "invalid_input" ? { error: "TypeError" }
            : target.target_chunk === E2_ARCHIVE_PROVIDER ? "archive" : "audit"),
          continuation: "Use the receipt result or retry with a string key after invalid input.", basis: [anchor] })),
      };
    }),
  };
  expect(await executeOperation(project.cwd, "fsd.confirm", { review: submission })).toMatchObject({ phase: "fsd-confirm" });
}

async function createMergedTopCorrectionFixture(options: { discussionProviders?: true; receiptChild?: true } = {}): Promise<{ fixture: E2Fixture; sibling: string }> {
  const fixture = await e2OpenFixture({ graph: "ait-specgraph/2", commitBaseline: true,
    request: "重试失败时应沿用第一次实际回执。" });
  const { project, version } = fixture;
  const sibling = E2_FSD_ROOT + ":audit";
  const prd = e2PrdChanges("第一次实际回执");
  const requirement = prd.decisions.find(({ id }) => id === E2_PRD_REQUIREMENT);
  if (requirement?.action !== "add") throw new Error("The fixture needs the product's original requirement");
  requirement.content += "2. WHEN 重试失败 THEN 系统 SHALL " + V048_PARENT_CLAUSE + "\n";
  await e2ReviewAndApply({ fixture, layer: "prd", scope: { kind: "prd", file: E2_PRD_FILE }, changes: prd });
  expect(await executeOperation(project.cwd, "prd.confirm", {})).toMatchObject({ phase: "prd-confirm" });

  const moduleTarget = "tests/e2-top-module.cjs";
  const moduleCoverage: Specs.TestCoverage = {
    test: E2_FSD_TEST, kind: "module", subjects: [E2_FSD_RESPONSIBILITY, sibling,
      ...(options.discussionProviders ? [E2_ARCHIVE_PROVIDER] : [])], testTdds: [], childTests: [], unitTargets: [],
    requiredRuns: [{ id: "module_e2_top", scenario: null, execution: { select: "file" } }],
  };
  const root = emptyGraph();
  root.nodes.set.push(node(E2_FSD_ROOT, E2_FSD_FILE, "fsd", null, "root"),
    node(E2_FSD_RESPONSIBILITY, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"),
    node(sibling, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"),
    node(E2_FSD_TEST, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "test"));
  root.add.push({ src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" });
  root.artifactBindings.set.push({ owner: E2_FSD_TEST, target: moduleTarget });
  root.testCoverage.set.push(moduleCoverage);
  const rootDecisions: Specs.ChangeSet["decisions"] = [
    e2AddDecision(E2_FSD_ROOT, E2_FSD_FILE, e2FsdChunk(E2_FSD_ROOT, "回执模块", "组织回执与审计。"), null, "建立顶层模块"),
    e2AddDecision(E2_FSD_RESPONSIBILITY, E2_FSD_FILE,
      e2FsdChunk(E2_FSD_RESPONSIBILITY, "回执保留", V048_CHILD_DEVIATION), E2_FSD_ROOT, "记录原有回执设计"),
    e2AddDecision(sibling, E2_FSD_FILE, e2FsdChunk(sibling, "独立审计", "统计已记录的事件。",
      options.discussionProviders ? receiptProviderContract("audit") : ""), E2_FSD_RESPONSIBILITY, "建立相邻的独立职责"),
    e2AddDecision(E2_FSD_TEST, E2_FSD_FILE, e2FsdChunk(E2_FSD_TEST, "TEST 顶层模块", "验证处理回执和审计计数。")
      .replace("### 对外接口", "```yaml\ntarget_file: " + moduleTarget + "\n```\n\n### 对外接口"), sibling, "建立模块验收"),
  ];
  if (options.discussionProviders) {
    root.nodes.set.push(node(E2_ARCHIVE_PROVIDER, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"));
    rootDecisions.push(e2AddDecision(E2_ARCHIVE_PROVIDER, E2_FSD_FILE,
      e2FsdChunk(E2_ARCHIVE_PROVIDER, "归档读取", "提供归档中的原始回执。"), sibling, "建立可切换的提供方"));
    root.add.push({ src: E2_FSD_RESPONSIBILITY, dst: sibling, rel: "depends_on" });
    root.interfaceExports.set.push({ boundary: sibling, definition: sibling, implementation: sibling, symbol: "readReceipt" });
    root.dependencyUses.set.push({ consumer: E2_FSD_RESPONSIBILITY, provider: sibling,
      boundaryConsumer: E2_FSD_RESPONSIBILITY, boundaryProvider: sibling, symbols: ["readReceipt"] });
  }
  await e2ReviewAndApply({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE, changes: { graph: root, decisions: rootDecisions } });
  const childCoverage: Specs.TestCoverage = {
    test: E2_CHILD_TEST, kind: "module", subjects: [E2_CHILD_RESPONSIBILITY], testTdds: [], childTests: [], unitTargets: [],
    requiredRuns: [{ id: "v048_leaf_module", scenario: null, execution: { select: "file" } }],
  };
  if (options.receiptChild) {
    const child = e2ChildFsdChanges();
    const responsibility = child.decisions.find(({ id }) => id === E2_CHILD_RESPONSIBILITY);
    const test = child.decisions.find(({ id }) => id === E2_CHILD_TEST);
    if (responsibility?.action !== "add" || test?.action !== "add") throw new Error("Missing child fixture additions");
    responsibility.content = e2FsdChunk(E2_CHILD_RESPONSIBILITY, "Receipt handling", V048_CHILD_DEVIATION);
    const target = ["```yaml", "target_file: " + V048_LEAF_TEST_FILE, "```", "", "### 对外接口"].join("\n");
    test.content = test.content.replace("### 对外接口", target);
    moduleCoverage.childTests.push(E2_CHILD_TEST);
    child.graph.artifactBindings.set.push({ owner: E2_CHILD_TEST, target: V048_LEAF_TEST_FILE });
    child.graph.testCoverage.set.push(childCoverage, structuredClone(moduleCoverage));
    await e2ReviewAndApply({ fixture, layer: "fsd", scope: C21_CHILD_SCOPE, changes: child });
    const parentTest = rootDecisions.find(({ id }) => id === E2_FSD_TEST);
    if (parentTest?.action !== "add") throw new Error("Missing root module TEST design");
    const rootReview = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    expect(await v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, rootReview, [
      v048Modify(rootReview, E2_FSD_TEST, parentTest.content.replace("验证处理回执和审计计数。",
        "验证回执子模块与顶层审计协作时，调用方仍能读取回执和审计计数。")),
    ])).toMatchObject({ mode: "written", chunks: [E2_FSD_TEST] });
  }
  if (options.discussionProviders) await confirmReceiptProviderFsd(project);
  else expect(await executeOperation(project.cwd, "fsd.confirm", {})).toMatchObject({ phase: "fsd-confirm" });

  const testHeader = 'const assert = require("node:assert/strict");\n';
  const artifacts = [{ owner: E2_FSD_TEST, file: moduleTarget, content: testHeader +
    'assert.equal(require("../src/receipt.cjs")(["first", "retry"]), "retry");\n' +
    'assert.equal(require("../src/audit.cjs")(["first", "retry"]), 2);\n' + (options.discussionProviders
      ? 'assert.equal(require("../src/audit.cjs").readReceipt("first"), "audit");\n' +
        'assert.equal(require("../src/archive.cjs").readReceipt("first"), "archive");\n' : "") }];
  if (options.receiptChild) artifacts.push({ owner: E2_CHILD_TEST, file: V048_LEAF_TEST_FILE, content: testHeader +
    'assert.equal(require("../src/receipt.cjs")(["first", "retry"]), "retry");\n' });
  const design = (chunk: string, title: string, target: string, body: string) =>
    ["<!-- @id:" + chunk + " -->", "## " + title, "```yaml", "target_file: " + target, "```", body, ""].join("\n");
  for (const { parent, name, implementation, expected } of [
    { parent: options.receiptChild ? E2_CHILD_RESPONSIBILITY : E2_FSD_RESPONSIBILITY,
      name: "receipt", implementation: "values.at(-1)", expected: "retry" },
    { parent: sibling, name: "audit", implementation: "values.length", expected: 2 },
    ...(options.discussionProviders ? [{ parent: E2_ARCHIVE_PROVIDER, name: "archive", implementation: "values[0]", expected: "first" }] : []),
  ]) {
    const id = "[TDD]-e2-" + name, test = id + ":TEST", file = "tdd/" + id + ".md";
    const implementationTarget = "src/" + name + ".cjs", unitTarget = "tests/e2-" + name + ".cjs";
    const graph = emptyGraph();
    graph.nodes.set.push(node(id, file, "tdd", null, "root"), node(test, file, "tdd", id, "test"));
    graph.add.push({ src: parent, dst: id, rel: "details" });
    graph.artifactBindings.set.push({ owner: id, target: implementationTarget }, { owner: test, target: unitTarget });
    const owningModule = parent === E2_CHILD_RESPONSIBILITY ? childCoverage : moduleCoverage;
    owningModule.unitTargets.push(test);
    graph.testCoverage.set.push({ test, kind: "unit", subjects: [id], testTdds: [], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "unit_e2_" + name, scenario: null, execution: { select: "file" } }] }, structuredClone(owningModule));
    await e2ReviewAndApply({ fixture, layer: "tdd", scope: { kind: "tdd", file, parent }, changes: { graph, decisions: [
      e2AddDecision(id, file, design(id, name, implementationTarget, "实现该职责的文件级行为。" +
        (id === E2_ARCHIVE_DESIGN ? "\n\n### 对外接口\n" + E2_ARCHIVE_RECEIPT : "")), null, "细化直属制品"),
      e2AddDecision(test, file, design(test, "TEST " + name, unitTarget,
        `1. 验证输入 ["first", "retry"] 时返回 ${JSON.stringify(expected)}。`), id, "建立单测"),
    ] } });
    const implementationBody = "module.exports = (values) => " + implementation + ";\n";
    const lookup = options.discussionProviders && (name === "audit" || name === "archive")
      ? 'module.exports.readReceipt = (key) => { if (typeof key !== "string") throw new TypeError("string key required"); return ' +
        JSON.stringify(name) + '; };\n' : "";
    artifacts.push({ owner: id, file: implementationTarget, content: implementationBody + lookup },
      { owner: test, file: unitTarget, content: testHeader +
        'assert.equal(require("../' + implementationTarget + '")(["first", "retry"]), ' + JSON.stringify(expected) + ');\n' });
  }
  expect(await executeOperation(project.cwd, "tdd.confirm", {})).toMatchObject({ phase: "tdd-confirm" });
  await executeOperation(project.cwd, "acceptance.set", {
    runner: { protocol: "ait-test-runner/1", file: ["node", "{file}"] },
  });
  for (const { owner, file, content } of artifacts) {
    const prepared = e2Data(await prepareGeneration({ project, owner }), "prepare the real fixture artifact " + file);
    if (prepared.mode !== "prepare") throw new Error("Expected a generation delivery for " + owner);
    expect(prepared.delivery.record.target).toBe(file);
    writeFile(project.cwd, file, content);
    const completed = e2Data(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: [file] }),
      "register the real fixture artifact " + file);
    expect(completed.mode).toBe("result");
  }
  expect(await executeOperation(project.cwd, "version.confirm", { version })).toMatchObject({ version, passed: true,
    acceptance: { ran: true, passed: true, layered: { complete: true, evidence: expect.arrayContaining([
      { run_id: "unit_e2_receipt", status: "passed" }, { run_id: "unit_e2_audit", status: "passed" },
      { run_id: "module_e2_top", status: "passed" },
    ].map((run) => expect.objectContaining(run))) } } });
  expect(await executeOperation(project.cwd, "version.merge", { version })).toMatchObject({ version, git: "committed", tag_created: true });
  const opened = e2Data(await openVersion({ project, version: "v1.1" }), "open from the actual merged top-level design");
  expect(opened.basedOn).toBe(version);
  return { fixture: { ...fixture, version: opened.version }, sibling };
}

async function c21DecideFile(input: {
  fixture: E2Fixture;
  layer: Protocol.Layer;
  scope: SpecScope;
  append?: Readonly<Record<string, string>>;
  includeArtifactPaths?: Protocol.ProjectPath[];
}): Promise<E2ReviewApply> {
  const { fixture } = input;
  const discussion = e2Data(await reviewLayer({
    project: fixture.project, layer: input.layer, request: fixture.request, scope: input.scope,
    ...(input.includeArtifactPaths === undefined ? {} : { includeArtifactPaths: input.includeArtifactPaths }),
  }), "C21 review existing file");
  const snapshot = e2Data(await readMutationSnapshot({
    project: fixture.project, version: { kind: "version", id: fixture.version },
  }), "C21 current decision sources");
  const modifications: Record<string, string> = {};
  for (const [id, suffix] of Object.entries(input.append ?? {})) {
    const chunk = snapshot.semantic.chunks.find((candidate) => candidate.id === id);
    if (chunk === undefined) throw new Error(`C21 modification has no real source: ${id}`);
    modifications[id] = `${chunk.content}\n${suffix}\n`;
  }
  const applyInput: ApplyLayerDecisionInput = {
    project: fixture.project, layer: input.layer, request: fixture.request,
    contextToken: discussion.contextToken,
    ...(input.includeArtifactPaths === undefined ? {} : { includeArtifactPaths: input.includeArtifactPaths }),
    changes: { decisions: e2SparseDecisions({ discussion, snapshot: snapshot.semantic, modifications }),
      graph: emptyGraph() },
  };
  return { discussion, input: applyInput,
    applied: e2Data(await applyLayerDecision(applyInput), "C21 complete current file decision") };
}

const C21_ROOT_SCOPE: SpecScope = { kind: "fsd", file: E2_FSD_FILE, parent: E2_PRD_ROOT };

const C21_CHILD_SCOPE: SpecScope = { kind: "decompose", file: E2_CHILD_FSD_FILE,
  parent: E2_FSD_RESPONSIBILITY, childRoot: E2_CHILD_FSD_ROOT };

async function c21Impacts(fixture: E2Fixture): Promise<Protocol.Issue[]> {
  return e2Data(await readPendingLayerImpacts({ project: fixture.project, version: fixture.version }),
    "C21 read canonical unresolved impacts");
}

async function e25Working(fixture: E2Fixture): Promise<LayerWorkingState> {
  const capture = e2Data(await readLayerWorkingState({ project: fixture.project, version: fixture.version }),
    "read persisted current layer facts");
  if (capture === null) throw new Error("A normally opened version must use current layer storage");
  expect(capture.state).toEqual(e2ReadLedger(fixture));
  return capture.state;
}

function e25ExpectDiscussionSource(discussion: Discussion, view: "before" | "current", snapshot: Specs.Snapshot,
  id: Protocol.ChunkId): void {
  const chunk = snapshot.chunks.find((entry) => entry.id === id);
  const document = snapshot.documents.find((entry) => entry.file === chunk?.file);
  if (chunk === undefined || document === undefined) throw new Error(`Missing actual expected source ${id}`);
  const items = discussion.input.items.filter((item) => item.view === view && e2ItemCovers(item, id));
  expect(items.length, `${view} must include the complete source for ${id}`).toBeGreaterThan(0);
  expect(items.some((item) => item.projection === "document" ? item.content === document.content
    : item.projection === "full" && item.content === chunk.content), `${view} source bytes for ${id}`).toBe(true);
}

async function e2CheckInheritedChildOpening(fixture: E2Fixture, current: Specs.Snapshot): Promise<void> {
  const { project, request } = fixture;
  const context = e2Data(await readLayerDiscussionContext({ project, layer: "fsd" }), "read indexed discussion context");
  if (!("kind" in context)) throw new Error("The inherited child must use indexed discussion");
  const { state } = context.working;
  const parentVersion = { kind: "version", id: "v0.9" } as const;
  const originalVersion = { kind: "baseline" } as const;
  const document = current.documents.find(({ file }) => file === E2_PRD_FILE);
  if (document === undefined) throw new Error("Missing original PRD for the parent capture");
  const originalDocument = { ...document, version: originalVersion };
  const originalChunks = current.chunks.filter(({ file }) => file === E2_PRD_FILE)
    .map((chunk) => ({ ...chunk, source: { ...chunk.source, version: originalVersion } }));
  const { content: _content, ...prdBinding } = originalChunks.find(({ id }) => id === E2_PRD_REQUIREMENT)!;
  const originPath = "project-docs/docs/" + document.file;
  const original = { file: document.file, sha256: document.sha256, version: originalVersion };
  const { graph, index, physical, policy, profileState } = context.selected;
  const migration: NonNullable<Specs.Snapshot["migration"]> = {
    protocol: "spec-migration/1", sourceProfile: "spec-evolution/1", sourceGraphSchema: "ait-specgraph/1",
    targetGraphSchema: "ait-specgraph/2", baselineFingerprint: document.sha256, sourceChunks: originalChunks,
    sourceDocuments: [originalDocument], sourceEdges: [], sourceTestCoverage: [], sourceInterfaceExports: [], sourceDependencyUses: [],
    artifacts: [], auxiliaryFiles: [], expectedArtifacts: [], authorizedEffects: [], artifactStates: [],
    dispositions: { protocol: "spec-migration/1", artifacts: [], auxiliary_files: [], chunks: originalChunks.map(({ id, source }) => ({
      source_id: id, before_hash: source.sha256, action: "retain", target_ids: [id], reason: "Inherit the original PRD text.",
    })) },
    observation: { revision: document.sha256, hostCommit: "fixture-host", docsCommit: "fixture-docs",
      specRevision: document.sha256, configRevision: policy.fingerprint },
  };
  const captured = (path: string, bytes: string | Uint8Array): IndexedView["physical"][number] => ({
    path, before: { state: "loaded", sha256: createHash("sha256").update(bytes).digest("hex") },
  });
  const parentFiles: IndexedView["physical"] = [
    captured("project-docs/.meta/specgraph-v0.9.yaml", e2Data(encodeIndexedGraph(graph), "encode the parent graph")),
    captured("project-docs/.meta/chunks-index-v0.9.yaml", e2Data(encodeIndexedIndex(index, "indexed/1"), "encode the parent index")),
    captured("project-docs/.meta/spec-migration/v0.9.json",
      e2Data(encodeMigrationStorage(migration, [originalDocument]), "encode the parent's original PRD reference")),
    ...physical.filter(({ path }) => path === "project-docs/.meta/profile.json"),
    { path: "project-docs/.meta/spec-retiring/v0.9.json", before: { state: "absent" } },
    { path: "project-docs/.meta/spec-history/v0.9.json", before: { state: "absent" } },
  ];
  const captureParent = (scope: IndexedView["scope"], originalContent: string): Protocol.Result<IndexedView> => {
    const documents = current.documents.filter(({ file }) => scope.files.includes(file)).map((entry) => ({ ...entry, version: parentVersion }));
    const origins = documents.map(({ file }) => ({ file, path: "project-docs/versions/" + parentVersion.id + "/" + file }));
    const view: IndexedViewInput = { project, version: parentVersion, index, graph, documents, origins, scope,
      projection: "indexed/1", policy, profileState, history: null, business: { migration, retiring: [] },
      physical: [...parentFiles, captured(originPath, originalContent),
        ...documents.map(({ content }, position) => captured(origins[position]!.path, content))],
      migrationSourceReferences: [original],
      migrationSourceOrigins: [{ ...original, originPath, originVersion: originalVersion }],
      migrationPrdSources: [prdBinding],
    };
    const revisions = hashIndexedRevisions(view);
    return revisions.ok ? { ok: true, data: { ...view, ...revisions.data } } : revisions;
  };
  const parentMetadataScope: IndexedView["scope"] = { files: [], ids: [] };
  const parentView = e2Data(captureParent(parentMetadataScope, document.content), "capture the verified migrated parent");
  const opening = { ...state.base, sha256: context.selected.revision, revision: context.selected.mutationRevision };
  const successor = {
    ...context,
    header: { ...context.header, basedOn: parentVersion.id },
    working: { ...context.working, state: { ...state, base: opening,
      acceptedFiles: state.acceptedFiles.filter(({ file }) => file !== E2_CHILD_FSD_FILE) } },
  };
  const command = { project, layer: "fsd" as const, request, scope: C21_CHILD_SCOPE };
  // Simulate only the parent reads; each requested projection has its own verified bodies and physical facts.
  const reads: { readMutationSnapshot(input: Parameters<typeof readMutationSnapshot>[0] & { scope?: IndexedView["scope"] }):
    Protocol.AsyncResult<Specs.MutationSnapshot | IndexedView> } = snapshotReads;
  const read = reads.readMutationSnapshot;
  let originalContent = document.content;
  const capture = vi.spyOn(reads, "readMutationSnapshot").mockImplementation(async (input) => {
    if (input.version.kind !== "version" || input.version.id !== parentVersion.id) return read(input);
    if (input.scope === undefined) throw new Error("The read must request a finite parent projection");
    const selected = captureParent(input.scope, originalContent);
    if (selected.ok && input.expectedMutationRevision !== undefined) {
      expect(selected.data.mutationRevision).toBe(input.expectedMutationRevision);
    }
    return selected;
  });
  try {
    const inherited = e2Data(await reviewLayerInContext(command, successor), "review the first inherited child on the opening revision");
    e25ExpectDiscussionSource(inherited, "before", current, E2_CHILD_RESPONSIBILITY);
    e25ExpectDiscussionSource(inherited, "current", current, E2_FSD_RESPONSIBILITY);
    expect(inherited.input.requiredDecisions).toContain(E2_CHILD_RESPONSIBILITY);
    expect(inherited.input.requiredDecisions).not.toContain(E2_FSD_RESPONSIBILITY);
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ version: parentVersion,
      expectedMutationRevision: parentView.mutationRevision,
      scope: expect.objectContaining({ files: expect.arrayContaining([E2_CHILD_FSD_FILE]) }) }));

    const mismatched = { ...successor, working: { ...successor.working, state: { ...successor.working.state,
      base: { ...opening, sha256: state.base.sha256 } } } };
    const stale = e2Failure(await reviewLayerInContext(command, mismatched), "SOURCE_INVALID");
    expect(stale.error).toBe("Recorded opening differs from the actual parent specification");
    expect(stale.details?.issues).toContainEqual(expect.objectContaining({ file: opening.path }));

    originalContent += "\nChanged migration original.\n";
    const invalidParent = e2Failure(captureParent(parentMetadataScope, originalContent), "SOURCE_INVALID");
    expect(invalidParent.error).toBe("Migration original does not match its captured bytes");
    expect(invalidParent.details?.issues).toContainEqual(expect.objectContaining({ file: originPath }));
    expect(await reviewLayerInContext(command, successor)).toEqual(invalidParent);
  } finally { capture.mockRestore(); }
}

async function v028Current(fixture: E2Fixture): Promise<Specs.MutationSnapshot> {
  return e2Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: fixture.version } }), "v028 complete current facts");
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const workspace of workspaces.splice(0)) workspace.cleanup();
});

describe("unit_layer_discussion", () => {
  it("delivers the complete PRD with free text, records only actual sparse changes and preserves four-action history", { timeout: 30_000 }, async () => {
    const request = "出账后，我想一次带走本轮所有结算记录。\n如果导出失败，请保留上一次能下载的清单。";
    const fixture = await e2OpenFixture({ request });
    const sibling = `${E2_PRD_ROOT}:sibling`, added = `${E2_PRD_ROOT}:additional`;
    const scope = { kind: "prd" as const, file: E2_PRD_FILE };
    const initial = e2PrdChanges("批量导出结算清单");
    const siblingOriginal = e2PrdRequirementContent("计费联系人接收通知").replaceAll(E2_PRD_REQUIREMENT, sibling);
    initial.graph.nodes.set.push(node(sibling, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
    initial.decisions.push(e2AddDecision(sibling, E2_PRD_FILE, siblingOriginal, E2_PRD_REQUIREMENT, "建立兄弟需求"));
    await e2ReviewAndApply({ fixture, layer: "prd", scope, changes: initial });
    const before = await v028Current(fixture);
    const review = async () => e2Data(await reviewLayer({ project: fixture.project, layer: "prd", request: fixture.request, scope }), "review current PRD");
    const apply = (discussion: Discussion, changes: Specs.ChangeSet) => applyLayerDecision({ project: fixture.project,
      layer: "prd", request: fixture.request, contextToken: discussion.contextToken, changes });
    const prdPath = e2ProjectPath(fixture, `project-docs/versions/${fixture.version}/${E2_PRD_FILE}`);
    const originalPrd = fs.readFileSync(prdPath, "utf8");
    const beforeDiscussion = treeSnapshot(fixture.root);
    const pendingBeforeDiscussion = await c21Impacts(fixture);
    const first = await review();
    expect(first.input.revision).toBe(before.semantic.revision);
    expect(treeSnapshot(fixture.root)).toEqual(beforeDiscussion);
    expect(await c21Impacts(fixture)).toEqual(pendingBeforeDiscussion);
    const currentPrd = first.input.items.filter((entry) => entry.view === "current" && entry.projection === "document");
    expect(first.input).toMatchObject({ complete: true, request });
    expect(currentPrd.map((entry) => entry.content)).toEqual([originalPrd]);
    expect(currentPrd[0]?.content).toContain(e2PrdRootContent());
    expect(currentPrd[0]?.content).toContain(e2PrdRequirementContent("批量导出结算清单"));
    expect(currentPrd[0]?.content).toContain(siblingOriginal);
    expect(first.input.requiredDecisions).toEqual([E2_PRD_ROOT, E2_PRD_REQUIREMENT, sibling].sort());
    // The host selects the billing export requirement from the complete discussion.
    const target = E2_PRD_REQUIREMENT;
    const replacement = e2PrdRequirementContent("批量导出本轮结算清单，失败保留上次结果");
    const [modify] = e2SparseDecisions({ discussion: first, snapshot: before.semantic, modifications: { [target]: replacement } });
    if (modify?.action !== "modify") throw new Error("Missing first PRD modification");
    const keep: Specs.Decision = { id: E2_PRD_ROOT, action: "keep", before: e2SourceRef(before.semantic, E2_PRD_ROOT), reason: "旧格式保留" };
    const remove: Specs.Decision = { id: sibling, action: "delete", before: e2SourceRef(before.semantic, sibling), reason: "旧格式删除" };
    const add = e2AddDecision(added, E2_PRD_FILE,
      e2PrdRequirementContent("新增独立能力：核对账期审计记录").replaceAll(E2_PRD_REQUIREMENT, added), E2_PRD_REQUIREMENT,
      "对照现行结算清单和计费通知后，账期审计记录承担独立的追溯目标");
    const addGraph = emptyGraph(); addGraph.nodes.set.push(node(added, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
    const mixedGraph = structuredClone(addGraph); mixedGraph.nodes.remove.push(sibling);
    const historicalChanges = { graph: mixedGraph, decisions: [modify, add, keep, remove] };
    const removalGraph = emptyGraph(); removalGraph.nodes.remove.push(sibling);
    const fake = { ...modify, content: before.semantic.chunks.find((chunk) => chunk.id === E2_PRD_REQUIREMENT)!.content };
    const stable = treeSnapshot(fixture.root), pending = await c21Impacts(fixture);
    const invalid: [Specs.ChangeSet, Protocol.ErrorCode][] = [
      [historicalChanges, "SPEC_INVALID"],
      [{ graph: emptyGraph(), decisions: [modify, keep] }, "SPEC_INVALID"],
      [{ graph: emptyGraph(), decisions: [modify, remove] }, "SPEC_INVALID"],
      [{ graph: emptyGraph(), decisions: [fake] }, "MUTATION_CONFLICT"],
      [{ graph: removalGraph, decisions: [modify] }, "MUTATION_CONFLICT"],
      [{ graph: mixedGraph, decisions: [modify, add] }, "MUTATION_CONFLICT"],
    ];
    for (const [changes, code] of invalid) {
      const refused = e2Failure(await apply(first, changes), code);
      expect(refused.details?.effect ?? "none").toBe("none");
      expect(treeSnapshot(fixture.root)).toEqual(stable);
      expect(await c21Impacts(fixture)).toEqual(pending);
    }
    const historical = e2Data(e2HistoricalChange(before, historicalChanges, "prd"), "read the archived four-action format");
    expect(historical.report.passed).toBe(true);
    expect(historical.after.semantic.chunks.map((chunk) => chunk.id).sort()).toEqual([E2_PRD_ROOT, E2_PRD_REQUIREMENT, added].sort());
    expect(historical.after.semantic.chunks.find((chunk) => chunk.id === E2_PRD_ROOT)?.content)
      .toBe(before.semantic.chunks.find((chunk) => chunk.id === E2_PRD_ROOT)?.content);
    expect(historical.after.history?.batches.at(-1)?.changes.decisions.map((decision) => decision.action).sort())
      .toEqual(["add", "delete", "keep", "modify"]);
    expect(treeSnapshot(fixture.root)).toEqual(stable);

    expect(e2Data(await apply(first, { graph: emptyGraph(), decisions: [modify] }), "first sparse edit"))
      .toMatchObject({ changed: [target], retained: [] });
    const middle = await v028Current(fixture);
    const middlePrd = fs.readFileSync(prdPath, "utf8");
    const beforeSecondDiscussion = treeSnapshot(fixture.root);
    const pendingBeforeSecondDiscussion = await c21Impacts(fixture);
    const second = await review();
    expect(second.input).toMatchObject({ complete: true, request, revision: middle.semantic.revision });
    const middleDocument = middle.semantic.documents.find(({ file }) => file === E2_PRD_FILE)!;
    expect(second.input.items.filter(({ view, projection }) => view === "current" && projection === "document"))
      .toEqual([expect.objectContaining({ content: middlePrd, source: {
        chunk: E2_PRD_ROOT, file: E2_PRD_FILE, version: middleDocument.version, sha256: middleDocument.sha256,
      } })]);
    expect(treeSnapshot(fixture.root)).toEqual(beforeSecondDiscussion);
    expect(await c21Impacts(fixture)).toEqual(pendingBeforeSecondDiscussion);
    e25ExpectDiscussionSource(second, "current", middle.semantic, target);
    expect(middle.history?.batches.at(-1)?.changes).toEqual({
      graph: emptyGraph(), decisions: [{ ...modify, placement: { file: E2_PRD_FILE, after: E2_PRD_ROOT } }],
    });
    expect(middle.semantic.chunks.find((chunk) => chunk.id === sibling)?.content).toBe(siblingOriginal);
    const originalSibling = before.semantic.documents.find((entry) => entry.file === E2_PRD_FILE)?.chunks.find((range) => range.id === sibling);
    const shiftedSibling = middle.semantic.documents.find((entry) => entry.file === E2_PRD_FILE)?.chunks.find((range) => range.id === sibling);
    const byteDelta = Buffer.byteLength(replacement) - Buffer.byteLength(e2PrdRequirementContent("批量导出结算清单"));
    expect(originalSibling).toBeDefined();
    expect(shiftedSibling).toMatchObject({ startByte: originalSibling!.startByte + byteDelta, endByte: originalSibling!.endByte + byteDelta,
      sha256: originalSibling!.sha256 });
    const siblingBody = e2PrdRequirementContent("第二项实际修改").replaceAll(E2_PRD_REQUIREMENT, sibling);
    const applied = e2Data(await apply(second, { graph: addGraph, decisions: [
      ...e2SparseDecisions({ discussion: second, snapshot: middle.semantic, modifications: { [sibling]: siblingBody } }), add,
    ] }), "second sparse edit and addition");
    expect(applied.changed.sort()).toEqual([sibling, added].sort());
    expect(applied.retained).toEqual([]);
    const addedState = await v028Current(fixture);
    expect(addedState.semantic.chunks.find((chunk) => chunk.id === target)?.content).toBe(replacement);
    expect(addedState.semantic.chunks.find((chunk) => chunk.id === sibling)?.content).toBe(siblingBody);
    expect(addedState.semantic.chunks.find((chunk) => chunk.id === added)?.content).toBe(add.content);
    const additionBatch = addedState.history?.batches.at(-1)?.changes;
    expect(additionBatch?.decisions.map(({ id, action }) => ({ id, action })).sort((left, right) => left.id.localeCompare(right.id)))
      .toEqual([{ id: added, action: "add" }, { id: sibling, action: "modify" }]);
    expect(additionBatch?.graph).toEqual(addGraph);

    const third = await review();
    const latestBody = e2PrdRequirementContent("批量导出本轮结算，失败保留上次结果和错误明细");
    const decisions = e2SparseDecisions({ discussion: third, snapshot: addedState.semantic, modifications: { [target]: latestBody } });
    expect(e2Data(await apply(third, { graph: emptyGraph(), decisions }), "edit the same PRD chunk against its latest source"))
      .toMatchObject({ changed: [target], retained: [] });
    const after = await v028Current(fixture);
    expect(after.semantic.chunks.find((chunk) => chunk.id === target)).toMatchObject({ file: E2_PRD_FILE, content: latestBody });
    expect(after.semantic.chunks.find((chunk) => chunk.id === E2_PRD_ROOT)?.content).toBe(e2PrdRootContent());
    expect(after.semantic.chunks.find((chunk) => chunk.id === sibling)?.content).toBe(siblingBody);
    expect(after.semantic.chunks.find((chunk) => chunk.id === added)?.content).toBe(add.content);
    expect(after.semantic.edges).toEqual(before.semantic.edges);
    expect(after.history?.batches.slice(0, before.history!.batches.length)).toEqual(before.history!.batches);
    expect(after.history?.batches.at(-1)?.changes).toEqual({ graph: emptyGraph(),
      decisions: [{ ...decisions[0], placement: { file: E2_PRD_FILE, after: E2_PRD_ROOT } }],
    });
    expect(e2Data(await apply(await review(), { graph: emptyGraph(), decisions: [] }), "empty PRD difference"))
      .toMatchObject({ changed: [], retained: [] });
    const unchanged = await v028Current(fixture);
    expect(unchanged.semantic.documents).toEqual(after.semantic.documents);
    expect(unchanged.semantic.chunks).toEqual(after.semantic.chunks);
    expect(unchanged.history?.batches).toEqual(after.history?.batches);
    const finalBytes = treeSnapshot(fixture.root);
    e2Failure(await apply(first, { graph: emptyGraph(), decisions: [modify] }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(fixture.root)).toEqual(finalBytes);
  });

  it("rejects missing, duplicate, stale, cross-file, cross-project, request, and appended-source decision misuse without writes", { timeout: 30_000 }, async () => {
    const fixture = await e2OpenFixture();
    await e2CreatePrd(fixture);
    const discussion = e2Data(await reviewLayer({
      project: fixture.project,
      layer: "prd",
      request: fixture.request,
      scope: { kind: "prd", file: E2_PRD_FILE },
      includeChunks: [E2_PRD_ROOT],
    }), "review current PRD for binding failures");
    const current = e2Data(await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "version", id: fixture.version },
    }), "read current PRD for decisions");
    const complete = e2SparseDecisions({
      discussion,
      snapshot: current.semantic,
      modifications: {
        [E2_PRD_REQUIREMENT]: e2PrdRequirementContent("第二版决定"),
      },
    });
    const base: ApplyLayerDecisionInput = {
      project: fixture.project,
      layer: "prd",
      request: fixture.request,

      contextToken: discussion.contextToken,
      changes: { decisions: complete, graph: emptyGraph() },
      includeChunks: [E2_PRD_ROOT],
    };

    let before = treeSnapshot(fixture.root);
    const invoke = applyLayerDecision as (input: unknown) => ReturnType<typeof applyLayerDecision>;
    for (const invalid of [
      { ...base, request: undefined },
      { ...base, request: 1 },
      { ...base, unknownField: true },
      { ...base, layer: "spec" },
      { ...base, changes: { ...base.changes, decisions: [{ ...complete[0], reason: 1 }] } },
    ]) {
      expect(e2Failure(await invoke(invalid), "USAGE_ERROR").details?.effect ?? "none").toBe("none");
      expect(treeSnapshot(fixture.root)).toEqual(before);
    }
    const missingDecisionGraph = emptyGraph();
    missingDecisionGraph.nodes.set.push(node(`${E2_PRD_ROOT}:missing_body`, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
    e2Failure(await applyLayerDecision({ ...base, changes: { decisions: complete, graph: missingDecisionGraph } }), "SPEC_INVALID");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    e2Failure(await applyLayerDecision({
      ...base,

      changes: { decisions: [complete[0]!, complete[0]!], graph: emptyGraph() },
    }), "MUTATION_CONFLICT");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    const { includeChunks: _boundIncludeChunks, ...withoutIncludeChunks } = base;
    e2Failure(await applyLayerDecision({
      ...withoutIncludeChunks,

    }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    e2Failure(await applyLayerDecision({
      ...base,

      request: "未经 PRD reopen 的另一个用户请求",
    }), "STALE_INPUT");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    const foreignId = "[PRD]-foreign";
    const foreignFile = "prd/[PRD]-foreign.md";
    const foreign = e2AddDecision(
      foreignId,
      foreignFile,
      e2PrdRootContent("越权文件"),
      null,
      "不得跨文件写入",
    );
    e2Failure(await applyLayerDecision({
      ...base,

      changes: {
        decisions: [foreign],
        graph: {
          ...emptyGraph(),
          nodes: { set: [node(foreignId, foreignFile, "prd", null, "root")], remove: [] },
        },
      },
    }), "SPEC_INVALID");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    const accepted = e2Data(await applyLayerDecision(base), "apply valid source-bound modification");
    expect(accepted.changed).toContain(E2_PRD_REQUIREMENT);
    before = treeSnapshot(fixture.root);
    e2Failure(await applyLayerDecision({
      ...base,

    }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(fixture.root)).toEqual(before);

    const other = await e2OpenFixture({ version: fixture.version });
    const otherBefore = treeSnapshot(other.root);
    e2Failure(await applyLayerDecision({
      ...base,
      project: other.project,

    }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(other.root)).toEqual(otherBefore);
  });

  it("corrects one inherited top-level responsibility through public create after an empty PRD confirmation", { timeout: 120_000 }, async () => {
    const { fixture, sibling } = await createMergedTopCorrectionFixture();
    const { project, version } = fixture;
    const prdPath = path.join(project.docsRoot, E2_PRD_FILE);
    const prdBytes = fs.readFileSync(prdPath);
    const prd = await v048Analyze(fixture, "prd.create", V048_PRD_SCOPE);
    expect(await v048Apply(fixture, "prd.create", V048_PRD_SCOPE, prd, [])).toMatchObject({
      mode: "written", file: E2_PRD_FILE, chunks: [], evolution: { decisions: [] },
    });
    expect(await executeOperation(project.cwd, "prd.confirm", {})).toMatchObject({ phase: "prd-confirm", confirmed_batches: [] });
    const confirmed = e2Data(await readLayerConfirmations({ project, version, layer: "prd", projection: "identities" }),
      "read this version's actual PRD confirmation");
    expect(confirmed).toMatchObject([{ changedChunks: [], batchIds: [] }]);

    const before = (await v028Current(fixture)).semantic;
    const original = before.chunks.find(({ id }) => id === E2_FSD_RESPONSIBILITY)!;
    const neighbor = before.chunks.find(({ id }) => id === sibling)!;
    const requirement = before.chunks.find(({ id }) => id === E2_PRD_REQUIREMENT)!;
    const fsdDocument = before.documents.find(({ file }) => file === E2_FSD_FILE)!;
    const derives = { src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" };
    expect(before.edges.filter(({ rel }) => rel === "derives")).toEqual([derives]);
    expect(requirement.content).toContain(V048_PARENT_CLAUSE);
    expect(original.content).toContain(V048_CHILD_DEVIATION);
    const stable = treeSnapshot(fixture.root);
    const top = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    expect(top.evolution.scope).toEqual({ root_id: E2_FSD_ROOT, file: E2_FSD_FILE, layer: "fsd" });
    expect(top.evolution.upstream_changes).toEqual([]);
    expect(top.evolution.required_decisions.filter(({ id }) => id !== E2_FSD_TEST)).toEqual(
      [original, neighbor].map(({ id, source }) => ({ id, before_hash: source.sha256 })).sort((a, b) => a.id.localeCompare(b.id)));
    expect(top.evolution.sources).toContainEqual(expect.objectContaining({ id: E2_PRD_ROOT, file: E2_PRD_FILE,
      projection: "document", view: "current", content: prdBytes.toString("utf8"),
      covered_chunks: expect.arrayContaining([expect.objectContaining({ id: requirement.id, hash: requirement.source.sha256 })]),
    }));
    expect(top.evolution.sources).toContainEqual(expect.objectContaining({ id: E2_FSD_ROOT, file: E2_FSD_FILE,
      projection: "document", view: "current", content: fsdDocument.content,
    }));
    expect(treeSnapshot(fixture.root)).toEqual(stable);

    const corrected = original.content.replace(V048_CHILD_DEVIATION, V048_PARENT_CLAUSE);
    const correction = v048Modify(top, original.id, corrected);
    await expect(v048Apply(fixture, "fsd.create", { ...V048_FSD_SCOPE, file: "fsd/[FSD]-other.md" }, top, [correction]))
      .rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE", message: "Submitted file differs from the bound discussion scope" });
    expect(treeSnapshot(fixture.root)).toEqual(stable);
    await expect(v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, top, [correction, {
      id: requirement.id, action: "modify", content: requirement.content.replace(V048_PARENT_CLAUSE, V048_CHILD_DEVIATION),
      before_hash: requirement.source.sha256, reason: "尝试从顶层设计提交改写产品要求",
    }])).rejects.toMatchObject({ code: "SPEC_INVALID", message: expect.stringContaining(requirement.id) });
    expect(treeSnapshot(fixture.root)).toEqual(stable);
    const addition = E2_FSD_ROOT + ":unrelated";
    const graph = v048Graph();
    graph.nodes.set.push({ id: addition, file: E2_FSD_FILE, layer: "fsd", containing_chunk: E2_FSD_ROOT, role: "responsibility" });
    await expect(v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, top, [correction, {
      id: addition, action: "add", content: e2FsdChunk(addition, "额外职责", "扩展本轮未讨论的模块范围。"),
      placement: { file: E2_FSD_FILE, after_chunk: sibling }, reason: "尝试借用纠错范围新增职责",
    }], graph)).rejects.toMatchObject({ code: "SPEC_INVALID", message: expect.stringContaining(addition), details: { effect: "none" } });
    expect(treeSnapshot(fixture.root)).toEqual(stable);

    expect(await v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, top, [correction])).toMatchObject({
      mode: "written", file: E2_FSD_FILE, chunks: [original.id], evolution: { decisions: [{ id: original.id, action: "modify" }] },
    });
    const after = (await v028Current(fixture)).semantic;
    const changed = after.chunks.find(({ id }) => id === original.id)!;
    expect(changed).toMatchObject({ file: E2_FSD_FILE, content: corrected });
    expect(after.chunks.find(({ id }) => id === sibling)).toMatchObject({ content: neighbor.content, source: neighbor.source });
    expect(after.documents.filter(({ file }) => file !== E2_FSD_FILE)).toEqual(before.documents.filter(({ file }) => file !== E2_FSD_FILE));
    expect(fs.readFileSync(prdPath)).toEqual(prdBytes);
    expect(e2Data(await readLayerConfirmations({ project, version, layer: "prd", projection: "identities" }),
      "read the PRD confirmation after accepting the FSD correction")).toEqual(confirmed);
    expect(after.edges).toEqual(before.edges);
    expect(after.artifacts).toEqual(before.artifacts);
    expect(after.testCoverage).toEqual(before.testCoverage);

    const afterWrite = treeSnapshot(fixture.root);
    await expect(v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, top, [{ ...correction,
      action: "modify", before_hash: changed.source.sha256, content: corrected.replace(V048_PARENT_CLAUSE, V048_CHILD_DEVIATION),
    }])).rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
    expect(treeSnapshot(fixture.root)).toEqual(afterWrite);

    const beforeReopen = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    await executeOperation(project.cwd, "prd.revert", {});
    const reopenedTree = treeSnapshot(fixture.root);
    await expect(v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, beforeReopen, []))
      .rejects.toMatchObject({ code: "PHASE_NOT_OPEN" });
    expect(treeSnapshot(fixture.root)).toEqual(reopenedTree);
    const reconsideredPrd = await v048Analyze(fixture, "prd.create", V048_PRD_SCOPE);
    expect(await v048Apply(fixture, "prd.create", V048_PRD_SCOPE, reconsideredPrd, [])).toMatchObject({ chunks: [] });
    expect(await executeOperation(project.cwd, "prd.confirm", {})).toMatchObject({ phase: "prd-confirm", confirmed_batches: [] });
    expect((await v028Current(fixture)).semantic.documents).toEqual(after.documents);
    const reconfirmedTree = treeSnapshot(fixture.root);
    await expect(v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, beforeReopen, []))
      .rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
    expect(treeSnapshot(fixture.root)).toEqual(reconfirmedTree);
  });

  it("resolves inherited and accepted TDD sources using the provider and declaration from each view", { timeout: 120_000 }, async () => {
    const { fixture, sibling: audit } = await createMergedTopCorrectionFixture({ discussionProviders: true });
    const { project, request, version } = fixture;
    const receipt = "[TDD]-e2-receipt";
    const auditDesign = "[TDD]-e2-audit";
    const receiptTest = receipt + ":TEST", auditTest = auditDesign + ":TEST";
    const scope = { kind: "tdd", file: "tdd/" + receipt + ".md", parent: E2_FSD_RESPONSIBILITY } as const;
    const auditScope = { kind: "tdd", file: "tdd/" + auditDesign + ".md", parent: audit } as const;
    const opening = (await v028Current(fixture)).semantic;
    const prd = await v048Analyze(fixture, "prd.create", V048_PRD_SCOPE);
    expect(await v048Apply(fixture, "prd.create", V048_PRD_SCOPE, prd, [])).toMatchObject({ chunks: [] });
    expect(await executeOperation(project.cwd, "prd.confirm", {})).toMatchObject({ phase: "prd-confirm", confirmed_batches: [] });

    const dependency = (dst: string): GraphChanges["add"][number] => ({ src: E2_FSD_RESPONSIBILITY, dst, rel: "depends_on" });
    const remap = v048Graph();
    remap.remove.push(dependency(audit));
    remap.add.push(dependency(E2_ARCHIVE_PROVIDER));
    remap.uses.remove.push({ consumer_chunk: E2_FSD_RESPONSIBILITY, provider_chunk: audit, symbol: "readReceipt" });
    remap.uses.set.push({ consumer_chunk: E2_FSD_RESPONSIBILITY, provider_chunk: E2_ARCHIVE_PROVIDER,
      boundary_consumer: E2_FSD_RESPONSIBILITY, boundary_provider: E2_ARCHIVE_PROVIDER, symbols: ["ArchiveReceipt", "readReceipt"] });
    remap.interfaces.set.push(
      { boundary_chunk: E2_ARCHIVE_PROVIDER, definition_chunk: E2_ARCHIVE_PROVIDER, implementation_chunk: E2_ARCHIVE_DESIGN, symbol: "readReceipt" },
      { boundary_chunk: E2_ARCHIVE_PROVIDER, definition_chunk: E2_ARCHIVE_DESIGN, implementation_chunk: E2_ARCHIVE_DESIGN, symbol: "ArchiveReceipt" },
    );
    const receiptResponsibility = opening.chunks.find(({ id }) => id === E2_FSD_RESPONSIBILITY)!;
    const archiveResponsibility = opening.chunks.find(({ id }) => id === E2_ARCHIVE_PROVIDER)!;
    const auditResponsibility = opening.chunks.find(({ id }) => id === audit)!;
    const fsd = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    expect(await v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, fsd, [
      v048Modify(fsd, receiptResponsibility.id, receiptResponsibility.content.replace(V048_CHILD_DEVIATION,
        "从归档接口读取实际回执，再应用原有回退条件。")),
      v048Modify(fsd, archiveResponsibility.id, archiveResponsibility.content.trimEnd() + "\n" + receiptProviderContract("archive") + "\n"),
      v048Modify(fsd, auditResponsibility.id, auditResponsibility.content.replace("统计已记录的事件。", "只统计已记录的事件，空清单计数为零。")),
    ], remap)).toMatchObject({ mode: "written", file: E2_FSD_FILE });
    await confirmReceiptProviderFsd(project);
    const confirmedDesign = await v028Current(fixture);
    const current = confirmedDesign.semantic;
    const confirmedBatch = confirmedDesign.history?.batches.at(-1);
    if (confirmedBatch?.validation.stage !== "fsd") throw new Error("Missing the actual confirmed FSD change");
    expect((await e25Working(fixture)).acceptedFiles.some(({ file }) => file === scope.file)).toBe(false);

    const unitTarget = "tests/e2-receipt.cjs";
    const unitPath = e2ProjectPath(fixture, unitTarget);
    const unitBytes = fs.readFileSync(unitPath);
    const discuss = async (expectedReads: readonly string[], includeChunks?: string[]) => {
      const tree = treeSnapshot(fixture.root), pending = await c21Impacts(fixture);
      const acceptedSource = e2ReadLedger(fixture).acceptedFiles.find(({ file }) => file === scope.file)?.source.path;
      const reads = vi.spyOn(fsDefault.promises, "readFile");
      const selected = vi.spyOn(discussionSources, "selectDiscussionSourceFiles");
      try {
        const discussion = e2Data(await reviewLayer({ project, request, layer: "tdd", scope,
          ...(includeChunks === undefined ? {} : { includeChunks }) }), "review the actual indexed TDD design");
        expect(discussion.input).toMatchObject({ scope, request, complete: true });
        for (const id of [audit, E2_ARCHIVE_PROVIDER, E2_ARCHIVE_DESIGN, auditDesign]) {
          expect(discussion.input.requiredDecisions).not.toContain(id);
        }
        const designFiles = new Set(reads.mock.calls.map(([file]) => String(file).replaceAll("\\", "/"))
          .flatMap((file) => [scope.file, auditScope.file, E2_ARCHIVE_FILE].filter((candidate) => file.endsWith("/" + candidate))));
        expect(designFiles).toEqual(new Set(expectedReads));
        const receiptSelections = selected.mock.calls.map(([selection]) => selection)
          .filter(({ scope: selectedScope }) => selectedScope.file === scope.file);
        for (const view of ["before", "current"] as const) {
          const rounds = receiptSelections.filter((selection) => selection.view === view);
          expect(rounds.length, view).toBeGreaterThan(0);
          // A new set of material can reveal another provider. The same material needs only one walk for this file.
          expect(new Set(rounds.map(({ material }) => material)).size, view).toBe(rounds.length);
          for (const { targetChunks } of rounds) expect([...targetChunks].sort(), view).toEqual([receipt, receiptTest]);
        }
        const expectReadOnce = (file: string, beforeOrder = Infinity) => {
          const expected = e2ProjectPath(fixture, file);
          expect(reads.mock.calls.filter(([observed], index) => typeof observed === "string" &&
            path.resolve(observed) === expected && reads.mock.invocationCallOrder[index]! < beforeOrder), file).toHaveLength(1);
        };
        expectReadOnce(`project-docs/.meta/spec-lifecycle/${version}.json`);
        const currentSelections = selected.mock.calls.flatMap(([selection], index) =>
          selection.view === "current" && selection.scope.file === scope.file ? [selected.mock.invocationCallOrder[index]!] : []);
        expect(currentSelections.length).toBeGreaterThan(1);
        const lastCurrentSelection = currentSelections.at(-1)!;
        for (const file of ["specgraph", "chunks-index"]) {
          expectReadOnce(`project-docs/.meta/${file}-${version}.yaml`);
          // Inheritance is read once across current selection rounds. The before-view has its own selection.
          expectReadOnce(`project-docs/.meta/${file}-${E2_VERSION}.yaml`, lastCurrentSelection);
        }
        for (const batchId of new Set(discussion.input.upstreamChanges.filter(({ confirmationId }) => confirmationId !== null)
          .map(({ batchId }) => batchId))) {
          expectReadOnce(`project-docs/.meta/changes/${batchId}.yaml`);
        }
        if (acceptedSource?.startsWith("project-docs/.meta/changes/")) expectReadOnce(acceptedSource);
        expect(discussion.input.testArtifact).toEqual({ state: "loaded", target: unitTarget,
          content: unitBytes.toString("utf8"), sha256: createHash("sha256").update(unitBytes).digest("hex") });
        expect(fs.readFileSync(unitPath)).toEqual(unitBytes);
        expect(treeSnapshot(fixture.root)).toEqual(tree);
        expect(await c21Impacts(fixture)).toEqual(pending);
        return discussion;
      } finally { selected.mockRestore(); reads.mockRestore(); }
    };
    const expectReceiptDocument = (discussion: Discussion, view: "before" | "current", snapshot: Specs.Snapshot) => {
      const document = snapshot.documents.find(({ file }) => file === scope.file)!;
      const items = discussion.input.items.filter((item) => item.view === view && item.source.file === scope.file &&
        item.projection === "document");
      expect(items).toEqual([expect.objectContaining({
        content: document.content,
        source: expect.objectContaining({ chunk: receipt, sha256: document.sha256 }),
      })]);
      expect(items[0]!.coveredChunks.map(({ chunk, sha256 }) => ({ chunk, sha256 }))).toEqual(document.chunks
        .map(({ id, sha256 }) => ({ chunk: id, sha256 })));
    };
    const expectContract = (discussion: Discussion, view: "before" | "current", snapshot: Specs.Snapshot, id: string, signature: string) => {
      const source = snapshot.chunks.find((chunk) => chunk.id === id)!.source;
      expect(discussion.input.items).toContainEqual(expect.objectContaining({ view,
        source: expect.objectContaining({ chunk: source.chunk, file: source.file, sha256: source.sha256 }),
        projection: "public-interface", content: expect.stringContaining(signature),
      }));
    };
    const expectProvider = (discussion: Discussion, view: "before" | "current", snapshot: Specs.Snapshot, provider: string) => {
      const { dependencyUses, beforeDependencyUses, relations, beforeRelations } = discussion.input;
      expect((view === "before" ? beforeDependencyUses : dependencyUses).filter(({ consumer }) => consumer === E2_FSD_RESPONSIBILITY))
        .toEqual(snapshot.dependencyUses.filter(({ consumer }) => consumer === E2_FSD_RESPONSIBILITY));
      const effective = view === "before" ? beforeRelations : relations;
      expect(effective).toContainEqual(dependency(provider));
      expect(effective).not.toContainEqual(dependency(provider === audit ? E2_ARCHIVE_PROVIDER : audit));
    };

    const first = await discuss([scope.file, E2_ARCHIVE_FILE]);
    expect(first.input.revision).toBe(current.revision);
    expect(first.input.requiredDecisions).toEqual([receipt, receiptTest]);
    expectReceiptDocument(first, "before", opening);
    expectReceiptDocument(first, "current", current);
    const currentResponsibility = current.chunks.find(({ id }) => id === E2_FSD_RESPONSIBILITY)!;
    expect(first.input.upstreamChanges.filter(({ source }) => source === E2_FSD_RESPONSIBILITY)).toEqual([
      expect.objectContaining({ confirmationId: expect.any(String), batchId: confirmedBatch.id,
        targetChunks: expect.arrayContaining([receipt]), before: expect.objectContaining({ content: receiptResponsibility.content }),
        after: expect.objectContaining({ content: currentResponsibility.content }) }),
    ]);
    expectProvider(first, "before", opening, audit);
    expectProvider(first, "current", current, E2_ARCHIVE_PROVIDER);
    expectContract(first, "before", opening, audit, receiptProviderContract("audit"));
    expectContract(first, "current", current, E2_ARCHIVE_PROVIDER, receiptProviderContract("archive"));
    expectContract(first, "current", current, E2_ARCHIVE_DESIGN, E2_ARCHIVE_RECEIPT);
    expect(first.input.interfaceExports).toContainEqual(expect.objectContaining({ boundary: E2_ARCHIVE_PROVIDER,
      symbol: "ArchiveReceipt", definition: E2_ARCHIVE_DESIGN, implementation: E2_ARCHIVE_DESIGN }));
    expect(first.input.items.some((item) => e2ItemCovers(item, auditDesign) || e2ItemCovers(item, E2_FSD_ROOT) ||
      item.view === "before" && e2ItemCovers(item, E2_ARCHIVE_DESIGN))).toBe(false);

    const explicitChunks = [receipt, auditDesign];
    const explicit = await discuss([scope.file, E2_ARCHIVE_FILE, auditScope.file], explicitChunks);
    expectProvider(explicit, "before", opening, audit);
    expectProvider(explicit, "current", current, E2_ARCHIVE_PROVIDER);
    e25ExpectDiscussionSource(explicit, "before", opening, auditDesign);
    e25ExpectDiscussionSource(explicit, "current", current, auditDesign);
    expect(explicit.input.requiredDecisions).toEqual(first.input.requiredDecisions);
    const beforeReadOnlyAttempt = treeSnapshot(fixture.root), pendingBeforeReadOnlyAttempt = await c21Impacts(fixture);
    const readOnlyBody = current.chunks.find(({ id }) => id === auditDesign)!.content;
    const readOnlyWrite = e2Failure(await applyLayerDecision({ project, request, layer: "tdd",
      contextToken: explicit.contextToken, includeChunks: explicitChunks, changes: { graph: emptyGraph(), decisions: [{
        id: auditDesign, action: "modify", before: e2SourceRef(current, auditDesign),
        content: readOnlyBody.trimEnd() + "\n\nChange the read-only audit design.\n", reason: "Attempt to write an explicitly selected source",
      }] },
    }), "SPEC_INVALID");
    expect(readOnlyWrite.details).toMatchObject({ effect: "none", issues: [expect.objectContaining({ chunk: auditDesign })] });
    expect(treeSnapshot(fixture.root)).toEqual(beforeReadOnlyAttempt);
    expect(await c21Impacts(fixture)).toEqual(pendingBeforeReadOnlyAttempt);

    const reviewTdd = async (targetScope: SpecScope) => e2Data(await reviewLayer({ project, request, layer: "tdd", scope: targetScope }),
      "review " + targetScope.file);
    const submitTdd = (discussion: Discussion, decisions: Specs.Decision[] = []) => applyLayerDecision({
      project, request, layer: "tdd", contextToken: discussion.contextToken, changes: { graph: emptyGraph(), decisions },
    });
    const appendTdd = (discussion: Discussion, snapshot: Specs.Snapshot, id: string, clause: string) => {
      const original = snapshot.chunks.find((chunk) => chunk.id === id)!;
      return submitTdd(discussion, e2SparseDecisions({ discussion, snapshot, modifications: {
        [id]: original.content.trimEnd() + "\n\n" + clause + "\n",
      } }));
    };
    const expectReady = (discussion: Discussion, file: string, id: string, source: string) => {
      expect(discussion.input.requiredDecisions).toContain(id);
      expect(discussion.input.targetStates).toContainEqual(expect.objectContaining({ id, file, state: "ready", blocked_by: [],
        sources: expect.arrayContaining([expect.objectContaining({ source_id: source })]),
      }));
    };
    const expectUnchangedCriterion = (snapshot: Specs.Snapshot, id: string) => {
      const before = current.chunks.find((chunk) => chunk.id === id)!;
      expect(snapshot.chunks.find((chunk) => chunk.id === id)).toMatchObject({ content: before.content, source: before.source });
    };
    const auditDiscussion = await reviewTdd(auditScope);
    expectReady(first, scope.file, receipt, E2_FSD_RESPONSIBILITY);
    expectReady(auditDiscussion, auditScope.file, auditDesign, audit);
    const pendingForBoth = async () => (await c21Impacts(fixture)).filter(({ file }) => file === scope.file || file === auditScope.file);
    const pendingBeforeReceipt = await pendingForBoth();
    const auditPending = pendingBeforeReceipt.filter(({ file }) => file === auditScope.file);
    expect(pendingBeforeReceipt).toContainEqual(expect.objectContaining({ file: scope.file, chunk: receipt }));
    expect(auditPending).toContainEqual(expect.objectContaining({ chunk: auditDesign }));

    expect(e2Data(await appendTdd(first, current, receipt, "按归档契约保留实际回执。"), "accept the receipt design").changed)
      .toEqual([receipt]);
    const accepted = (await v028Current(fixture)).semantic;
    expect(accepted.revision).not.toBe(current.revision);
    expectUnchangedCriterion(accepted, receiptTest);
    expect(await pendingForBoth()).toEqual(auditPending);
    const receiptAcceptance = (await e25Working(fixture)).acceptedFiles.find(({ file }) => file === scope.file);
    expect(receiptAcceptance).toMatchObject({ layer: "tdd", source: { path: expect.stringMatching(/^project-docs\/\.meta\/changes\//) } });
    const receiptRetention = await reviewTdd(scope);
    expect(receiptRetention.input.requiredDecisions).toEqual([receipt, receiptTest]);
    expect(e2Data(await appendTdd(auditDiscussion, current, auditDesign, "独立审计新增已记录事件的计数说明。"),
      "accept the audit design using its original discussion").changed).toEqual([auditDesign]);
    const latest = (await v028Current(fixture)).semantic;
    expectUnchangedCriterion(latest, auditTest);
    expect(latest.testCoverage).toEqual(current.testCoverage);
    expect(await pendingForBoth()).toEqual([]);
    expect((await e25Working(fixture)).acceptedFiles.find(({ file }) => file === scope.file)).toEqual(receiptAcceptance);

    const historical = await discuss([scope.file, E2_ARCHIVE_FILE, auditScope.file], [auditDesign]);
    expect(historical).toMatchObject({ version, input: { revision: latest.revision } });
    expect(historical.input.requiredDecisions).toEqual([receipt, receiptTest]);
    expectReceiptDocument(historical, "before", accepted);
    expectReceiptDocument(historical, "current", latest);
    expect(historical.input.upstreamChanges.filter(({ source }) => source === receipt)).toEqual([]);
    expectProvider(historical, "before", accepted, E2_ARCHIVE_PROVIDER);
    expectProvider(historical, "current", latest, E2_ARCHIVE_PROVIDER);
    expectContract(historical, "before", accepted, E2_ARCHIVE_DESIGN, E2_ARCHIVE_RECEIPT);
    expectContract(historical, "current", latest, E2_ARCHIVE_DESIGN, E2_ARCHIVE_RECEIPT);
    e25ExpectDiscussionSource(historical, "before", accepted, receipt);
    e25ExpectDiscussionSource(historical, "before", accepted, auditDesign);
    e25ExpectDiscussionSource(historical, "current", latest, auditDesign);
    expect(historical.input.requiredDecisions).toEqual(receiptRetention.input.requiredDecisions);
    expect(historical.input.targetStates).toEqual(receiptRetention.input.targetStates);
    const auditCriteriaDiscussion = await reviewTdd(auditScope);
    const beforeEmpty = await v028Current(fixture);
    expect(e2Data(await submitTdd(receiptRetention), "accept the receipt file without a text change"))
      .toMatchObject({ changed: [], retained: [] });
    const afterEmpty = await v028Current(fixture);
    expect(afterEmpty.semantic.documents).toEqual(beforeEmpty.semantic.documents);
    expect(afterEmpty.history?.batches).toEqual(beforeEmpty.history?.batches);
    expect(await pendingForBoth()).toEqual([]);
    const retainedReceipt = (await e25Working(fixture)).acceptedFiles.find(({ file }) => file === scope.file);
    expect(retainedReceipt).toMatchObject({ layer: "tdd", batchId: null });
    expect(e2Data(await appendTdd(auditCriteriaDiscussion, latest, auditTest, "验证空清单的审计计数为零。"),
      "edit the audit test criterion using its original discussion")).toMatchObject({ changed: [auditTest], retained: [] });
    expect(await pendingForBoth()).toEqual([]);
    expect((await e25Working(fixture)).acceptedFiles.find(({ file }) => file === scope.file)).toEqual(retainedReceipt);

    const expectStale = async (discussion: Discussion) => {
      const stable = treeSnapshot(fixture.root), pending = await c21Impacts(fixture);
      expect(e2Failure(await submitTdd(discussion), "CONTEXT_TOKEN_STALE").details?.effect).toBe("none");
      expect(treeSnapshot(fixture.root)).toEqual(stable);
      expect(await c21Impacts(fixture)).toEqual(pending);
    };
    await expectStale(receiptRetention);
    await expectStale(auditCriteriaDiscussion);

    const receiptCriterion = await reviewTdd(scope);
    const beforeCriterion = (await v028Current(fixture)).semantic;
    expect(e2Data(await appendTdd(receiptCriterion, beforeCriterion, receiptTest,
      '确认回执为 "retry" 字符串，不能用尝试次数代替回执。'), "accept the actual receipt unit criterion").changed).toEqual([receiptTest]);
    const acceptedUnit = (await v028Current(fixture)).semantic;
    const acceptedCriterion = acceptedUnit.chunks.find(({ id }) => id === receiptTest)!;
    expect(acceptedCriterion.source.sha256).not.toBe(beforeCriterion.chunks.find(({ id }) => id === receiptTest)!.source.sha256);

    const coveredRoot = await discuss([scope.file, E2_ARCHIVE_FILE]);
    expect(coveredRoot.input.requiredDecisions).toEqual([receipt, receiptTest]);
    expectReceiptDocument(coveredRoot, "before", acceptedUnit);
    expectReceiptDocument(coveredRoot, "current", acceptedUnit);
    expect(e2Data(await appendTdd(coveredRoot, acceptedUnit, receipt,
      '遇到多次尝试时按已有单测的 ["first", "retry"] 示例返回最后一项回执。'), "accept root design with complete unit sources").changed)
      .toEqual([receipt]);
    const acceptedRoot = (await v028Current(fixture)).semantic;
    const afterCovered = await discuss([scope.file, E2_ARCHIVE_FILE]);
    expect(afterCovered.input.revision).toBe(acceptedRoot.revision);
    expect(afterCovered.input.revision).not.toBe(coveredRoot.input.revision);
    expectReceiptDocument(afterCovered, "current", acceptedRoot);
    expect(afterCovered.input.targetStates).toEqual([]);
    expect(afterCovered.input.upstreamChanges.filter(({ source }) => source === receipt)).toEqual([]);
    expect(await pendingForBoth()).toEqual([]);

    const unitMode = fs.statSync(unitPath).mode;
    const beforeMissingSource = await v028Current(fixture);
    fs.unlinkSync(unitPath);
    try {
      const missingUnit = await reviewTdd(scope);
      expect(missingUnit.input.testArtifact).toEqual({ state: "absent", target: unitTarget });
      expect(missingUnit.input.requiredDecisions).toEqual([receipt, receiptTest]);
      expect(e2Data(await appendTdd(missingUnit, beforeMissingSource.semantic, receipt,
        "空回执列表不形成成功回执，且读取最后一项时保持原列表。"), "accept root design with a missing unit source").changed).toEqual([receipt]);
      expect(fs.existsSync(unitPath)).toBe(false);
    } finally {
      fs.writeFileSync(unitPath, unitBytes, { mode: unitMode });
    }
    const afterMissingSource = await v028Current(fixture);
    const changedRootBatch = afterMissingSource.history!.batches.at(-1)!;
    const originalRoot = beforeMissingSource.semantic.chunks.find(({ id }) => id === receipt)!;
    const revisedRoot = afterMissingSource.semantic.chunks.find(({ id }) => id === receipt)!;
    expect(afterMissingSource.semantic.chunks.find(({ id }) => id === receiptTest))
      .toMatchObject({ content: acceptedCriterion.content, source: acceptedCriterion.source });
    expect(await pendingForBoth()).toEqual([expect.objectContaining({ code: "IMPACT_PENDING", file: scope.file,
      chunk: receiptTest })]);

    const pendingUnit = await discuss([scope.file, E2_ARCHIVE_FILE]);
    expectReceiptDocument(pendingUnit, "before", afterMissingSource.semantic);
    expectReceiptDocument(pendingUnit, "current", afterMissingSource.semantic);
    expect(pendingUnit.input.requiredDecisions).toEqual([receipt, receiptTest]);
    expect(pendingUnit.input.targetStates).toEqual([expect.objectContaining({ id: receiptTest, file: scope.file,
      state: "ready", blocked_by: [], sources: [expect.objectContaining({ source_id: receipt,
        batch_id: changedRootBatch.id, confirmation_id: null })] })]);
    expect(pendingUnit.input.upstreamChanges.filter(({ source }) => source === receipt)).toEqual([expect.objectContaining({
      confirmationId: null, batchId: changedRootBatch.id, batchIds: [changedRootBatch.id], targetChunks: [receiptTest],
      beforeRevision: beforeMissingSource.semantic.revision, afterRevision: afterMissingSource.semantic.revision,
      before: expect.objectContaining({ content: originalRoot.content, source: originalRoot.source }),
      after: expect.objectContaining({ content: revisedRoot.content, source: revisedRoot.source }),
    })]);
    expect(e2Data(await submitTdd(pendingUnit), "accept the unit obligation from its own batch").changed).toEqual([]);
    expect(await pendingForBoth()).toEqual([]);
    const afterUnitAcceptance = await v028Current(fixture);
    expect(afterUnitAcceptance.semantic.documents).toEqual(afterMissingSource.semantic.documents);
    expect(afterUnitAcceptance.history?.batches).toEqual(afterMissingSource.history?.batches);

    const beforeProviderChange = await reviewTdd(scope);
    const archiveScope = { kind: "tdd", file: E2_ARCHIVE_FILE, parent: E2_ARCHIVE_PROVIDER } as const;
    const archiveDiscussion = await reviewTdd(archiveScope);
    const baselineArchive = latest.chunks.find(({ id }) => id === E2_ARCHIVE_DESIGN)!;
    const changedContract = 'export type ArchiveReceipt = "archive" | "recovered";';
    expect(e2Data(await submitTdd(archiveDiscussion, e2SparseDecisions({ discussion: archiveDiscussion, snapshot: latest,
      modifications: { [E2_ARCHIVE_DESIGN]: baselineArchive.content.replace(E2_ARCHIVE_RECEIPT, changedContract) },
    })), "change the actual provider contract").changed).toEqual([E2_ARCHIVE_DESIGN]);
    const changedProvider = (await v028Current(fixture)).semantic;
    expect(changedProvider.chunks.find(({ id }) => id === E2_ARCHIVE_DESIGN)?.content).toContain(changedContract);
    await expectStale(beforeProviderChange);
  });

  it("resolves inherited and accepted contracts in top-level and recursive FSD discussions", { timeout: 120_000 }, async () => {
    const { fixture, sibling: audit } = await createMergedTopCorrectionFixture({ discussionProviders: true, receiptChild: true });
    const { project, request, version } = fixture;
    const auditDesign = "[TDD]-e2-audit";
    const receiptDesign = "[TDD]-e2-receipt";
    const inherited = (await v028Current(fixture)).semantic;
    const prd = await v048Analyze(fixture, "prd.create", V048_PRD_SCOPE);
    expect(await v048Apply(fixture, "prd.create", V048_PRD_SCOPE, prd, [])).toMatchObject({ chunks: [] });
    expect(await executeOperation(project.cwd, "prd.confirm", {})).toMatchObject({ phase: "prd-confirm", confirmed_batches: [] });

    const discuss = async (scope: SpecScope, includeChunks?: string[]) => {
      const tree = treeSnapshot(fixture.root), pending = await c21Impacts(fixture);
      const reads = vi.spyOn(fsDefault.promises, "readFile");
      const discussion = await (async () => {
        try {
          const result = e2Data(await reviewLayer({ project, request, layer: "fsd", scope,
            ...(includeChunks === undefined ? {} : { includeChunks }) }), "review the indexed FSD sources");
          const designFiles = reads.mock.calls.map(([file]) => String(file).replaceAll("\\", "/"));
          expect(designFiles.some((file) => file.endsWith("/tdd/" + receiptDesign + ".md"))).toBe(false);
          return result;
        } finally { reads.mockRestore(); }
      })();
      expect(discussion).toMatchObject({ version, input: { scope, request, complete: true } });
      expect(discussion.input.requiredDecisions).not.toContain(auditDesign);
      expect(discussion.input.requiredDecisions).not.toContain(E2_ARCHIVE_DESIGN);
      expect(discussion.input.items.some((item) => e2ItemCovers(item, receiptDesign))).toBe(false);
      expect(treeSnapshot(fixture.root)).toEqual(tree);
      expect(await c21Impacts(fixture)).toEqual(pending);
      return discussion;
    };
    const dependency = (dst: string): Specs.Edge => ({ src: E2_FSD_RESPONSIBILITY, dst, rel: "depends_on" });
    const expectProvider = (discussion: Discussion, view: "before" | "current", snapshot: Specs.Snapshot,
      provider: "audit" | "archive") => {
      const id = provider === "audit" ? audit : E2_ARCHIVE_PROVIDER;
      const { items, relations, beforeRelations, dependencyUses, beforeDependencyUses } = discussion.input;
      expect((view === "before" ? beforeRelations : relations).filter(({ src, rel }) =>
        src === E2_FSD_RESPONSIBILITY && rel === "depends_on")).toEqual([dependency(id)]);
      const uses = snapshot.dependencyUses.filter(({ consumer }) => consumer === E2_FSD_RESPONSIBILITY);
      expect(uses).toEqual([expect.objectContaining({ provider: id })]);
      expect((view === "before" ? beforeDependencyUses : dependencyUses)
        .filter(({ consumer }) => consumer === E2_FSD_RESPONSIBILITY)).toEqual(uses);
      const chunk = snapshot.chunks.find((entry) => entry.id === id)!;
      expect(items.some((item) => item.view === view && e2ItemCovers(item, id) &&
        item.content.includes(receiptProviderContract(provider)) &&
        [item.source, ...item.coveredChunks].some((source) => source.chunk === id && source.sha256 === chunk.source.sha256))).toBe(true);
      if (provider === "archive") {
        const { source } = snapshot.chunks.find(({ id }) => id === E2_ARCHIVE_DESIGN)!;
        expect(items).toContainEqual(expect.objectContaining({ view, projection: "public-interface",
          source: expect.objectContaining({ chunk: source.chunk, file: source.file, sha256: source.sha256 }),
          content: expect.stringContaining(E2_ARCHIVE_RECEIPT),
        }));
      } else {
        expect(items.some((item) => item.view === view && e2ItemCovers(item, E2_ARCHIVE_DESIGN))).toBe(false);
      }
    };

    const topOpening = await discuss(C21_ROOT_SCOPE);
    expectProvider(topOpening, "before", inherited, "audit");
    expectProvider(topOpening, "current", inherited, "audit");
    const childBeforeParentChange = await discuss(C21_CHILD_SCOPE);
    expect(childBeforeParentChange.input.requiredDecisions).toContain(E2_CHILD_RESPONSIBILITY);
    const remap = v048Graph();
    remap.remove.push(dependency(audit));
    remap.add.push(dependency(E2_ARCHIVE_PROVIDER));
    remap.uses.remove.push({ consumer_chunk: E2_FSD_RESPONSIBILITY, provider_chunk: audit, symbol: "readReceipt" });
    remap.uses.set.push({ consumer_chunk: E2_FSD_RESPONSIBILITY, provider_chunk: E2_ARCHIVE_PROVIDER,
      boundary_consumer: E2_FSD_RESPONSIBILITY, boundary_provider: E2_ARCHIVE_PROVIDER, symbols: ["readReceipt"] });
    remap.interfaces.set.push(
      { boundary_chunk: E2_ARCHIVE_PROVIDER, definition_chunk: E2_ARCHIVE_PROVIDER, implementation_chunk: E2_ARCHIVE_DESIGN, symbol: "readReceipt" },
      { boundary_chunk: E2_ARCHIVE_PROVIDER, definition_chunk: E2_ARCHIVE_DESIGN, implementation_chunk: E2_ARCHIVE_DESIGN, symbol: "ArchiveReceipt" },
    );
    const top = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    const receipt = inherited.chunks.find(({ id }) => id === E2_FSD_RESPONSIBILITY)!;
    const archive = inherited.chunks.find(({ id }) => id === E2_ARCHIVE_PROVIDER)!;
    expect(await v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, top, [
      v048Modify(top, receipt.id, receipt.content.replace(V048_CHILD_DEVIATION, V048_PARENT_CLAUSE)),
      v048Modify(top, archive.id, archive.content.trimEnd() + "\n" + receiptProviderContract("archive") + "\n"),
    ], remap)).toMatchObject({ mode: "written", file: E2_FSD_FILE });
    const next = (await v028Current(fixture)).semantic;
    expect((await e25Working(fixture)).acceptedFiles.map(({ file }) => file)).not.toContain(E2_CHILD_FSD_FILE);
    const afterParentChange = treeSnapshot(fixture.root), pendingAfterParentChange = await c21Impacts(fixture);
    expect(e2Failure(await applyLayerDecision({ project, request, layer: "fsd", contextToken: childBeforeParentChange.contextToken,
      changes: { graph: emptyGraph(), decisions: [] },
    }), "CONTEXT_TOKEN_STALE").details?.effect).toBe("none");
    expect(treeSnapshot(fixture.root)).toEqual(afterParentChange);
    expect(await c21Impacts(fixture)).toEqual(pendingAfterParentChange);

    const topAccepted = await discuss(C21_ROOT_SCOPE);
    expectProvider(topAccepted, "before", next, "archive");
    expectProvider(topAccepted, "current", next, "archive");
    e25ExpectDiscussionSource(topAccepted, "before", next, E2_FSD_RESPONSIBILITY);

    const childOpening = await discuss(C21_CHILD_SCOPE);
    expectProvider(childOpening, "before", inherited, "audit");
    expectProvider(childOpening, "current", next, "archive");
    expect(childOpening.input.requiredDecisions).toContain(E2_CHILD_RESPONSIBILITY);
    expect(childOpening.input.requiredDecisions).not.toContain(E2_FSD_RESPONSIBILITY);
    expect(childOpening.input.items.some((item) => e2ItemCovers(item, E2_FSD_ROOT) || e2ItemCovers(item, auditDesign))).toBe(false);
    const explicit = await discuss(C21_CHILD_SCOPE, [auditDesign]);
    expectProvider(explicit, "before", inherited, "audit");
    expectProvider(explicit, "current", next, "archive");
    e25ExpectDiscussionSource(explicit, "before", inherited, auditDesign);
    e25ExpectDiscussionSource(explicit, "current", next, auditDesign);
    expect(explicit.input.requiredDecisions).toEqual(childOpening.input.requiredDecisions);

    expect((await c21DecideFile({ fixture, layer: "fsd", scope: C21_CHILD_SCOPE,
      append: { [E2_CHILD_RESPONSIBILITY]: V048_PARENT_CLAUSE } })).applied.changed).toEqual([E2_CHILD_RESPONSIBILITY]);
    const accepted = (await v028Current(fixture)).semantic;
    expect((await e25Working(fixture)).acceptedFiles.find(({ file }) => file === E2_CHILD_FSD_FILE))
      .toMatchObject({ layer: "fsd", source: { path: expect.stringMatching(/^project-docs\/\.meta\/changes\//) } });
    const childAccepted = await discuss(C21_CHILD_SCOPE, [auditDesign]);
    expectProvider(childAccepted, "before", accepted, "archive");
    expectProvider(childAccepted, "current", accepted, "archive");
    e25ExpectDiscussionSource(childAccepted, "before", accepted, E2_CHILD_RESPONSIBILITY);
    e25ExpectDiscussionSource(childAccepted, "before", accepted, auditDesign);
    e25ExpectDiscussionSource(childAccepted, "current", accepted, auditDesign);
  });

  it("corrects the existing child after an empty PRD confirmation using only its actual owning parent", { timeout: 60_000 }, async () => {
    const fixture = await v048CreateFsdFixture();
    const { cwd } = fixture.project;
    await executeOperation(cwd, "prd.revert", {});
    const prd = await v048Analyze(fixture, "prd.create", V048_PRD_SCOPE);
    expect(await v048Apply(fixture, "prd.create", V048_PRD_SCOPE, prd, [])).toMatchObject({ file: E2_PRD_FILE, chunks: [] });
    expect(await executeOperation(cwd, "prd.confirm", {})).toMatchObject({ phase: "prd-confirm" });
    const top = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    expect(await v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, top, [])).toMatchObject({ file: E2_FSD_FILE, chunks: [] });
    const before = (await v028Current(fixture)).semantic;
    const image = treeSnapshot(fixture.root);
    await e2CheckInheritedChildOpening(fixture, before);
    await expect(v048Analyze(fixture, "fsd.decompose", { ...V048_CHILD_SCOPE, parentSplit: E2_FSD_TEST }))
      .rejects.toMatchObject({ code: "DEPENDENCY_INVALID", details: { effect: "none" } });
    const child = await v048Analyze(fixture, "fsd.decompose", V048_CHILD_SCOPE);
    expect(child.evolution.scope).toEqual({ root_id: E2_CHILD_FSD_ROOT, file: E2_CHILD_FSD_FILE, layer: "fsd" });
    const parent = before.chunks.find(({ id }) => id === E2_FSD_RESPONSIBILITY)!;
    expect(child.evolution.sources).toContainEqual(expect.objectContaining({
      id: parent.id, file: E2_FSD_FILE, view: "current", hash: parent.source.sha256, content: parent.content,
    }));
    expect(parent.content).toContain(V048_PARENT_CLAUSE);
    expect((child.evolution.upstream_changes ?? []).some(({ source_id }) => source_id === parent.id)).toBe(false);
    expect(child.evolution.required_decisions.some(({ id }) => id === parent.id)).toBe(false);
    const original = before.chunks.find(({ id }) => id === E2_CHILD_RESPONSIBILITY)!;
    expect(original.content).toContain(V048_CHILD_DEVIATION);
    const corrected = original.content.replace(V048_CHILD_DEVIATION, V048_PARENT_CLAUSE);
    const correction = v048Modify(child, original.id, corrected);
    await expect(v048Apply(fixture, "fsd.decompose", { ...V048_CHILD_SCOPE, parentSplit: E2_FSD_TEST }, child, [correction]))
      .rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE", message: "Submitted target differs from the bound discussion scope" });
    expect(treeSnapshot(fixture.root)).toEqual(image);
    await expect(v048Apply(fixture, "fsd.decompose", V048_CHILD_SCOPE, child, [correction, {
      id: parent.id, action: "modify", before_hash: parent.source.sha256,
      content: parent.content.replace(V048_PARENT_CLAUSE, "重试时不保留第一次实际回执。"), reason: "尝试用子设计的令牌回写父契约",
    }])).rejects.toMatchObject({ code: "SPEC_INVALID", message: expect.stringContaining(parent.id) });
    expect(treeSnapshot(fixture.root)).toEqual(image);
    expect(await v048Apply(fixture, "fsd.decompose", V048_CHILD_SCOPE, child, [correction])).toMatchObject({
      mode: "written", file: E2_CHILD_FSD_FILE, src: parent.id, dst: E2_CHILD_FSD_ROOT, rel: "decomposes",
      evolution: { decisions: [{ id: original.id, action: "modify" }] },
    });
    const after = (await v028Current(fixture)).semantic;
    expect(after.chunks.find(({ id }) => id === original.id)).toMatchObject({ file: E2_CHILD_FSD_FILE, content: corrected });
    expect(after.documents.filter(({ file }) => file !== E2_CHILD_FSD_FILE)).toEqual(before.documents.filter(({ file }) => file !== E2_CHILD_FSD_FILE));
    expect(after.edges).toEqual(before.edges);
    expect(after.artifacts).toEqual(before.artifacts);
    expect(after.testCoverage).toEqual(before.testCoverage);
  });

  it("selects confirmed FSD responsibilities before reading and accepts only the ready targets through public create", { timeout: 90_000 }, async () => {
    const fixture = await e2OpenFixture();
    const { root, project } = fixture;
    const a = E2_FSD_RESPONSIBILITY, b = E2_FSD_ROOT + ":provider", c = E2_FSD_ROOT + ":standalone";
    const shared = E2_PRD_REQUIREMENT, extra = E2_PRD_ROOT + ":audit";
    const extraBody = (note: string) => e2PrdRequirementContent(note).replaceAll(shared, extra);
    const prdScope = { kind: "prd", file: E2_PRD_FILE } as const;
    const publicScope = { id: E2_FSD_ROOT, file: E2_FSD_FILE, parent: E2_PRD_ROOT };
    const empty = (): GraphChanges => ({ nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
      tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } });
    const analyzeInput = { ...publicScope, evolution: { protocol: "spec-evolution/1", kind: "analyze" } };
    const analyze = async () => {
      const discussion = await executeOperation(project.cwd, "fsd.create", analyzeInput) as EvolutionDiscussionResult;
      expect(discussion).toMatchObject({ mode: "discussion-context", evolution: { original_request: fixture.request,
        scope: { root_id: E2_FSD_ROOT, file: E2_FSD_FILE, layer: "fsd" } } });
      return discussion;
    };
    const apply = (discussion: EvolutionDiscussionResult, decisions: Decision[], graph = empty()) =>
      executeOperation(project.cwd, "fsd.create", { ...publicScope, contextToken: discussion.context_token,
        evolution: { protocol: "spec-evolution/1", kind: "apply", decisions, graph } });
    const targetStates = (discussion: EvolutionDiscussionResult) => discussion.evolution.pending
      .filter(({ file }) => file === E2_FSD_FILE).flatMap(({ targets }) => targets ?? []).sort((left, right) => left.id.localeCompare(right.id));
    const dependency = (consumer: string, provider: string) => ({ src: consumer, dst: provider, rel: "depends_on" as const });
    const use = (consumer: string, provider: string, symbol: string) => ({ consumer_chunk: consumer, provider_chunk: provider,
      boundary_consumer: consumer, boundary_provider: provider, symbols: [symbol] });
    const upstream = async (body: string, audit?: string) => {
      const current = await v028Current(fixture);
      const delta = emptyGraph();
      if (audit !== undefined) delta.add.push({ src: extra, dst: a, rel: "derives" });
      return e2ReviewAndApply({ fixture, layer: "prd", scope: prdScope, changes: (discussion) => ({
        graph: delta, decisions: e2SparseDecisions({ discussion, snapshot: current.semantic, modifications: {
          [shared]: body, ...(audit === undefined ? {} : { [extra]: audit }),
        } }),
      }) });
    };
    const confirmPrd = async () => {
      const batch = (await v028Current(fixture)).history!.batches.at(-1)!.id;
      const result = await executeOperation(project.cwd, "prd.confirm", {}) as LayerConfirmResult;
      expect(result.phase).toBe("prd-confirm");
      expect(result.confirmed_batches).toContain(batch);
      return batch;
    };
    const prd = e2PrdChanges();
    const extra0 = extraBody("记录原始独立审计边界"), extra1 = extraBody("按第一轮审计约束核对消费者");
    prd.graph.nodes.set.push(node(extra, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
    prd.decisions.push(e2AddDecision(extra, E2_PRD_FILE, extra0, shared, "提供同一职责的第二条来源"));
    await e2ReviewAndApply({ fixture, layer: "prd", scope: prdScope, changes: prd });
    await confirmPrd();

    const design = e2RootFsdChanges(), graph = empty();
    for (const id of [b, c]) design.graph.nodes.set.push(node(id, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"));
    design.decisions.push(e2AddDecision(b, E2_FSD_FILE, e2FsdChunk(b, "提供方", "提供共享请求的接口。",
      "export function serve(input: string): Promise<string>;"), E2_FSD_TEST, "建立同父提供方"),
    e2AddDecision(c, E2_FSD_FILE, e2FsdChunk(c, "独立职责", "验证独立输入。",
      "export function audit(input: string): Promise<string>;"), b, "建立独立职责"));
    graph.nodes.set = design.graph.nodes.set.map(({ containingChunk, ...node }) => ({ ...node, containing_chunk: containingChunk }));
    graph.add = [...design.graph.add, { src: shared, dst: b, rel: "derives" }, dependency(a, b)];
    graph.interfaces.set = ([[a, "orchestrate"], [b, "serve"], [c, "audit"]] as const).map(([id, symbol]) => ({
      boundary_chunk: id, definition_chunk: id, implementation_chunk: id, symbol,
    }));
    graph.uses.set = [use(a, b, "serve")];
    const birth = design.decisions.map((decision): Decision => {
      if (decision.action !== "add") throw new Error("The root FSD fixture must begin with additions");
      return { ...decision, placement: { file: E2_FSD_FILE, after_chunk: decision.placement.after } };
    });
    const openingDiscussion = await analyze(), openingTree = treeSnapshot(root);
    const cycle = structuredClone(graph);
    cycle.add.push(dependency(b, a));
    cycle.uses.set.push(use(b, a, "orchestrate"));
    await expect(apply(openingDiscussion, birth, cycle)).rejects.toMatchObject({ code: "SPEC_INVALID", details: { effect: "none",
      issues: expect.arrayContaining([expect.objectContaining({ code: "DEPENDENCY_CYCLE", severity: "block",
        message: expect.stringContaining(a) })]) } });
    expect(treeSnapshot(root)).toEqual(openingTree);
    expect(await apply(openingDiscussion, birth, graph)).toMatchObject({ mode: "written", file: E2_FSD_FILE,
      chunks: expect.arrayContaining([a, b, c]), evolution: { decisions: birth.map(({ id, action }) => ({ id, action })) } });
    const initialDiscussion = await analyze();
    expect(targetStates(initialDiscussion)).toEqual([]);
    const opened = await v028Current(fixture);
    expect(opened.semantic.edges).toContainEqual(dependency(a, b));
    const original = opened.semantic.chunks.find(({ id }) => id === a)!;
    const standalone = opened.semantic.chunks.find(({ id }) => id === c)!;

    await executeOperation(project.cwd, "prd.revert", {});
    const shared0 = e2PrdRequirementContent(), shared1 = e2PrdRequirementContent("首轮已确认的共享响应");
    await upstream(shared1, extra1);
    const draftTree = treeSnapshot(root), phaseReads = vi.spyOn(fsDefault.promises, "readFile");
    try {
      await expect(analyze()).rejects.toMatchObject({ code: "PHASE_NOT_OPEN" });
      await expect(apply(initialDiscussion, [])).rejects.toMatchObject({ code: "PHASE_NOT_OPEN" });
      expect(phaseReads.mock.calls.filter(([file]) => String(file).endsWith(".md"))).toEqual([]);
    } finally { phaseReads.mockRestore(); }
    expect(treeSnapshot(root)).toEqual(draftTree);
    const firstBatch = await confirmPrd();
    const designPath = e2ProjectPath(fixture, "project-docs/versions/" + fixture.version + "/" + E2_FSD_FILE);
    const selected = vi.spyOn(discussionSources, "selectDiscussionSourceFiles");
    const reads = vi.spyOn(fsDefault.promises, "readFile");
    const first = await (async () => {
      try {
        const result = await analyze();
        const selectionCall = selected.mock.calls.findIndex(([input]) => input.scope.kind === "fsd" && input.scope.file === E2_FSD_FILE);
        const bodyRead = reads.mock.calls.findIndex(([file]) => typeof file === "string" && path.resolve(file) === designPath);
        expect(selectionCall).toBeGreaterThanOrEqual(0);
        expect([...(selected.mock.calls[selectionCall]![0].targetChunks)].sort()).toEqual([b, E2_FSD_TEST].sort());
        expect(bodyRead).toBeGreaterThanOrEqual(0);
        expect(selected.mock.invocationCallOrder[selectionCall]).toBeLessThan(reads.mock.invocationCallOrder[bodyRead]!);
        return result;
      } finally { selected.mockRestore(); reads.mockRestore(); }
    })();
    const targets = targetStates(first), firstA = targets.find(({ id }) => id === a)!, firstB = targets.find(({ id }) => id === b)!;
    expect(targets.map(({ id }) => id)).toEqual([a, b]);
    expect(firstA).toMatchObject({ state: "blocked", blocked_by: [b] });
    expect(firstB).toMatchObject({ state: "ready", blocked_by: [] });
    expect(firstA.sources.map(({ source_id }) => source_id).sort()).toEqual([shared, extra].sort());
    expect(firstB.sources).toEqual(firstA.sources.filter(({ source_id }) => source_id === shared));
    expect(firstA.sources.every(({ batch_id, confirmation_id }) => batch_id === firstBatch && confirmation_id !== null)).toBe(true);
    expect(first.evolution.required_decisions.map(({ id }) => id)).toEqual([b]);
    const checkSource = (discussion: EvolutionDiscussionResult, source: string, batch: string, before: string, after: string, ids: string[]) =>
      expect(discussion.evolution.upstream_changes?.filter(({ source_id }) => source_id === source)).toEqual([
        expect.objectContaining({ batch_id: batch, before, after, target_ids: ids }),
      ]);
    checkSource(first, shared, firstBatch, shared0, shared1, [a, b]);
    checkSource(first, extra, firstBatch, extra0, extra1, [a]);
    const changedBody = original.content.replace("\n### 对外接口\n", "\n明确首轮消费约束。\n### 对外接口\n");
    expect(changedBody).not.toBe(original.content);
    const applyA = { id: a, action: "modify" as const, before_hash: original.source.sha256, content: changedBody, reason: "承接消费者的确认来源" };
    const provider = opened.semantic.chunks.find(({ id }) => id === b)!;
    const providerBody = provider.content.replace("\n### 对外接口\n", "\n明确提供方的内部处理约束。\n### 对外接口\n");
    expect(providerBody).not.toBe(provider.content);
    const applyB = { id: b, action: "modify" as const, before_hash: provider.source.sha256,
      content: providerBody, reason: "承接提供方的确认来源" };
    const interfaceChanges = (decisions: readonly Decision[]): GraphChanges => {
      const changes = empty();
      changes.interfaces.set = graph.interfaces.set.filter(({ boundary_chunk }) => decisions.some(({ id }) => id === boundary_chunk));
      return changes;
    };
    const blockedTree = treeSnapshot(root);
    const blockedMessage = `Target ${a} is waiting for provider ${b}`;
    for (const decisions of [[applyA], [applyB, applyA]]) {
      await expect(apply(first, decisions, interfaceChanges(decisions))).rejects.toMatchObject({
        code: "SPEC_INVALID", message: blockedMessage, details: { effect: "none", retryable: false,
          issues: [{ code: "IMPACT_UNRESOLVED", severity: "block", message: blockedMessage, chunk: a, file: E2_FSD_FILE }] },
      });
      expect(treeSnapshot(root)).toEqual(blockedTree);
    }
    const fsdBytes = fs.readFileSync(designPath);
    expect(await apply(first, [])).toMatchObject({ mode: "written", file: E2_FSD_FILE, chunks: [], evolution: { decisions: [] } });
    expect(fs.readFileSync(designPath)).toEqual(fsdBytes);
    const afterProvider = treeSnapshot(root);
    await expect(apply(first, [applyA])).rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
    expect(treeSnapshot(root)).toEqual(afterProvider);
    const available = await analyze();
    expect(targetStates(available)).toEqual([{ ...firstA, state: "ready", blocked_by: [] }]);
    expect(available.evolution.required_decisions).toEqual([{ id: a, before_hash: applyA.before_hash }]);
    checkSource(available, shared, firstBatch, shared0, shared1, [a]);
    checkSource(available, extra, firstBatch, extra0, extra1, [a]);
    expect(available.evolution.upstream_changes?.map(({ source_id }) => source_id).sort()).toEqual([extra, shared].sort());
    expect(await apply(available, [applyA], interfaceChanges([applyA]))).toMatchObject({ mode: "written", file: E2_FSD_FILE,
      chunks: [a], evolution: { decisions: [{ id: a, action: "modify" }] } });
    expect(targetStates(await analyze())).toEqual([]);

    await executeOperation(project.cwd, "prd.revert", {});
    const shared2 = e2PrdRequirementContent("第二轮确认的回退边界");
    await upstream(shared2);
    const nextBatch = await confirmPrd();
    expect(nextBatch).not.toBe(firstBatch);
    const next = await analyze();
    const nextSource = { source_id: shared, batch_id: nextBatch, confirmation_id: expect.any(String) };
    const nextTargets = targetStates(next);
    const [nextA, nextB] = nextTargets;
    expect(nextTargets).toEqual([
      { id: a, state: "blocked", blocked_by: [b], sources: [nextSource] },
      { id: b, state: "ready", blocked_by: [], sources: [nextSource] },
    ]);
    expect(nextA!.sources).toEqual(nextB!.sources);
    expect(nextA!.sources[0]!.confirmation_id).not.toBe(firstB.sources[0]!.confirmation_id);
    checkSource(next, shared, nextBatch, shared1, shared2, [a, b]);
    expect(next.evolution.upstream_changes?.map(({ source_id }) => source_id)).toEqual([shared]);
    expect(next.evolution.required_decisions).toEqual([{ id: b, before_hash: applyB.before_hash }]);
    expect(await apply(next, [applyB], interfaceChanges([applyB]))).toMatchObject({ mode: "written", file: E2_FSD_FILE, chunks: [b],
      evolution: { decisions: [{ id: b, action: "modify" }] } });
    const remap = empty();
    remap.remove = [dependency(a, b)]; remap.add = [dependency(a, c)];
    remap.uses.remove = [{ consumer_chunk: a, provider_chunk: b, symbol: "serve" }];
    remap.uses.set = [use(a, c, "audit")];
    const remapDiscussion = await analyze();
    expect(targetStates(remapDiscussion)).toEqual([{ ...nextA, state: "ready", blocked_by: [] }]);
    expect(remapDiscussion.evolution.required_decisions.map(({ id }) => id)).toEqual([a]);
    checkSource(remapDiscussion, shared, nextBatch, shared1, shared2, [a]);
    expect(remapDiscussion.evolution.upstream_changes?.map(({ source_id }) => source_id)).toEqual([shared]);
    const beforeRemap = await v028Current(fixture);
    expect(await apply(remapDiscussion, [], remap)).toMatchObject({ mode: "written", file: E2_FSD_FILE, evolution: { decisions: [] } });
    const afterRemap = await v028Current(fixture);
    expect(afterRemap.semantic.edges.filter(({ rel }) => rel === "depends_on")).toEqual([dependency(a, c)]);
    expect(afterRemap.semantic.dependencyUses).toEqual([{ consumer: a, provider: c, boundaryConsumer: a, boundaryProvider: c, symbols: ["audit"] }]);
    expect(afterRemap.semantic.documents).toEqual(beforeRemap.semantic.documents);
    expect(afterRemap.semantic.chunks.find(({ id }) => id === c)?.content).toBe(standalone.content);
    expect(afterRemap.semantic.chunks.find(({ id }) => id === b)?.content).toBe(providerBody);
    expect(afterRemap.semantic.chunks.find(({ id }) => id === a)?.content).toBe(changedBody);
    expect(targetStates(await analyze())).toEqual([]);
  });

  it("applies a bounded PRD edit, preserves shared module sources and settles only the module that accepts the impact", { timeout: 120_000 }, async () => {
    const fixture = await e2OpenFixture(), shared = `${E2_PRD_ROOT}:shared`;
    const prd = e2PrdChanges();
    prd.graph.nodes.set.push(node(shared, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
    prd.decisions.push(e2AddDecision(shared, E2_PRD_FILE,
      e2PrdRequirementContent("共享模块仍承接的第二项真实需求").replaceAll(E2_PRD_REQUIREMENT, shared), E2_PRD_REQUIREMENT, "建立独立共享来源"));
    const scope = { kind: "prd" as const, file: E2_PRD_FILE };
    await e2ReviewAndApply({ fixture, layer: "prd", scope, changes: prd });
    e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm both PRD sources");
    const removedEdge: Specs.Edge = { src: E2_PRD_REQUIREMENT, dst: E2_FSD_RESPONSIBILITY, rel: "derives" };
    const retainedEdge: Specs.Edge = { src: shared, dst: E2_FSD_RESPONSIBILITY, rel: "derives" };
    const root = e2RootFsdChanges(); root.graph.add.push(retainedEdge);
    await e2ReviewAndApply({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE, changes: root });
    await e2ReviewAndApply({ fixture, layer: "fsd", scope: C21_CHILD_SCOPE, changes: e2ChildFsdChanges() });
    const initial = await v028Current(fixture);
    e2Data(await reopenLayer({ project: fixture.project, layer: "prd" }), "reopen PRD for a real shared relationship change");
    const review = async () => e2Data(await reviewLayer({ project: fixture.project, layer: "prd",
      request: fixture.request, scope }), "discuss both current PRD sources");
    const apply = (discussion: Discussion, changes: Specs.ChangeSet) => applyLayerDecision({ project: fixture.project, layer: "prd",
      request: fixture.request, contextToken: discussion.contextToken, changes });
    const first = await review();
    const narrowed = e2PrdRequirementContent("缩小导出范围并保留既有共享模块");
    const modification = e2SparseDecisions({ discussion: first, snapshot: initial.semantic,
      modifications: { [E2_PRD_REQUIREMENT]: narrowed } });
    const versionPath = (file: string) => e2ProjectPath(fixture, `project-docs/versions/${fixture.version}/${file}`);
    const prdPath = versionPath(E2_PRD_FILE);
    const untouched = new Map([E2_FSD_FILE, E2_CHILD_FSD_FILE].map((file) => [versionPath(file), fs.readFileSync(versionPath(file))]));
    const reads = vi.spyOn(fsDefault.promises, "readFile");
    try {
      expect(e2Data(await apply(first, { graph: emptyGraph(), decisions: modification }), "apply the single shared PRD change"))
        .toMatchObject({ changed: [E2_PRD_REQUIREMENT], retained: [] });
      const managed = new Set([prdPath, ...untouched.keys()]);
      const observed = reads.mock.calls.flatMap(([file]) => typeof file === "string" && managed.has(file) ? [file] : []);
      expect(new Set(observed)).toEqual(new Set([prdPath]));
    } finally {
      reads.mockRestore();
    }
    for (const [file, bytes] of untouched) expect(fs.readFileSync(file)).toEqual(bytes);
    const original = await v028Current(fixture);
    expect(original.semantic.chunks.find((chunk) => chunk.id === E2_PRD_REQUIREMENT)?.content).toBe(narrowed);
    expect(original.semantic.chunks.find((chunk) => chunk.id === shared)?.content)
      .toBe(initial.semantic.chunks.find((chunk) => chunk.id === shared)?.content);
    expect(original.semantic.edges).toEqual(initial.semantic.edges);
    expect((await c21Impacts(fixture)).filter((issue) => issue.file === E2_FSD_FILE || issue.file === E2_CHILD_FSD_FILE)).toEqual([]);
    const discussion = await review();
    const rejectGraph = emptyGraph();
    rejectGraph.nodes.remove.push(E2_PRD_REQUIREMENT);
    rejectGraph.remove.push(removedEdge);
    const stable = treeSnapshot(fixture.root);
    e2Failure(await apply(discussion, { graph: rejectGraph, decisions: [{ id: E2_PRD_REQUIREMENT, action: "delete",
      before: e2SourceRef(original.semantic, E2_PRD_REQUIREMENT), reason: "拒绝移除现行共享来源" }] }), "SPEC_INVALID");
    expect(treeSnapshot(fixture.root)).toEqual(stable);

    const graph = emptyGraph(); graph.remove.push(removedEdge);
    expect(e2Data(await apply(discussion, { graph, decisions: [] }), "remove one relation with a surviving owner").retained).toEqual([]);
    const after = await v028Current(fixture);
    expect(after.semantic.documents).toEqual(original.semantic.documents);
    expect(after.semantic.edges).toContainEqual(retainedEdge);
    expect(after.semantic.edges).toEqual(original.semantic.edges.filter((edge) =>
      edge.src !== removedEdge.src || edge.dst !== removedEdge.dst || edge.rel !== removedEdge.rel));
    expect(after.semantic.continuation?.origins ?? []).toEqual([]);
    expect(after.history?.batches.at(-1)?.changes).toEqual({ graph, decisions: [] });
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm relation-only PRD change").phase)
      .toBe("prd-confirm");
    const child = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_CHILD_SCOPE }), "read last accepted and current shared sources");
    expect(child.input.request).toBe(fixture.request);
    e25ExpectDiscussionSource(child, "before", initial.semantic, E2_PRD_REQUIREMENT);
    e25ExpectDiscussionSource(child, "current", after.semantic, shared);
    expect(child.input.beforeRelations).toContainEqual(removedEdge);
    expect(child.input.relations).toContainEqual(retainedEdge);
    expect(child.input.relations).not.toContainEqual(removedEdge);
    const beforeRootAcceptance = await e25Working(fixture);
    const confirmation = beforeRootAcceptance.confirmations?.find(({ layer, afterRevision, invalidated }) =>
      layer === "prd" && afterRevision === after.semantic.revision && !invalidated);
    if (confirmation === undefined) throw new Error("The relation-only decision has no active PRD confirmation");
    const confirmationId = confirmation.id;
    const rootDiscussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_ROOT_SCOPE }), "select the responsibility affected by the confirmed relation change");
    const removalSource = { confirmation_id: confirmationId, source_id: E2_PRD_REQUIREMENT };
    expect(rootDiscussion.input.targetStates).toContainEqual(expect.objectContaining({
      id: E2_FSD_RESPONSIBILITY, state: "ready",
      sources: expect.arrayContaining([expect.objectContaining(removalSource)]),
    }));
    expect((child.input.targetStates ?? []).flatMap(({ sources }) => sources))
      .not.toContainEqual(expect.objectContaining(removalSource));
    expect(child.input.upstreamChanges).not.toContainEqual(expect.objectContaining({ confirmationId, source: E2_PRD_REQUIREMENT }));
    const acceptedRoot = await c21DecideFile({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE });
    expect(acceptedRoot.applied).toMatchObject({ changed: [], retained: [] });
    const afterRootAcceptance = await e25Working(fixture);
    expect(afterRootAcceptance.acceptedFiles.filter(({ file }) => file !== E2_FSD_FILE))
      .toEqual(beforeRootAcceptance.acceptedFiles.filter(({ file }) => file !== E2_FSD_FILE));
    const childDiscussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_CHILD_SCOPE }), "read the child's source after accepting the parent responsibility");
    expect(childDiscussion.input.targetStates).toContainEqual(expect.objectContaining({ file: E2_CHILD_FSD_FILE,
      id: E2_CHILD_FSD_ROOT, state: "ready", sources: expect.arrayContaining([expect.objectContaining(removalSource)]) }));
    expect(childDiscussion.input.upstreamChanges).toContainEqual(expect.objectContaining({ confirmationId,
      source: E2_PRD_REQUIREMENT, beforeRelations: expect.arrayContaining([removedEdge]),
      targetChunks: expect.arrayContaining([E2_CHILD_FSD_ROOT]) }));
    const childPending = await c21Impacts(fixture);
    const acceptedChild = await c21DecideFile({ fixture, layer: "fsd", scope: C21_CHILD_SCOPE });
    expect(acceptedChild.applied).toMatchObject({ changed: [], retained: [] });
    expect(await c21Impacts(fixture)).toEqual(childPending.filter((issue) => issue.file !== E2_CHILD_FSD_FILE));
    const afterChildAcceptance = await e25Working(fixture);
    expect(afterChildAcceptance.acceptedFiles.filter(({ file }) => file !== E2_CHILD_FSD_FILE))
      .toEqual(afterRootAcceptance.acceptedFiles.filter(({ file }) => file !== E2_CHILD_FSD_FILE));
    expect(afterChildAcceptance.acceptedFiles.find(({ file }) => file === E2_CHILD_FSD_FILE)?.confirmationSources)
      .toContainEqual(expect.objectContaining({ confirmationId, source: E2_PRD_REQUIREMENT, target: E2_CHILD_FSD_ROOT }));
    const inherited = await v028Current(fixture);
    expect(inherited.semantic.documents).toEqual(after.semantic.documents);
    expect(inherited.semantic.edges).toEqual(after.semantic.edges);
    expect(inherited.history?.batches).toEqual(after.history?.batches);
  });
});
