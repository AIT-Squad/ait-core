import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

import type { ProjectRoot } from "../src/foundation/root.js";
import * as atomicIo from "../src/foundation/io.js";
import {
  encodeIndexedGraph,
  hashChangeBatch,
  type Specs,
} from "../src/doc-model/schemas.js";
import {
  emptySpecState,
} from "../src/specgraph/graph-model.js";
import {
  applyLayerDecision,
  confirmLayer,
  proposeEvidenceInvalidations,
  readLayerLifecycleView,
  readPendingLayerImpacts,
  reopenLayer,
  reviewLayer,
  type Applied,
  type ApplyLayerDecisionInput,
  type Discussion,
  type EvidenceInvalidationPlan,
  type LayerConfirmation,
  type SpecScope,
} from "../src/new-model/model-manager.js";
import type * as Foundation from "../src/foundation/types.js";
import type * as Protocol from "../src/protocol/types.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { queryImpact } from "../src/specgraph/queries.js";
import * as specProposals from "../src/specgraph/model.js";
import * as interfaceReviews from "../src/evidence/interface-review.js";
import {
  openVersion,
  readVersionSnapshot,
  type LayerWorkingState,
} from "../src/versioning/version-manager.js";
import {
  buildInterfaceReviewContext,
  evaluateInterfaceReview,
  readInterfaceReviewRecords,
  type InterfaceReviewCheck,
  type InterfaceReviewContext,
  type InterfaceReviewItem,
  type InterfaceReviewSubmission,
  type ReviewAnchor,
  type ReviewScenario,
} from "../src/evidence/interface-review.js";
import {
  bindSources,
  proposeRecord,
  readRecords,
  type Record as EvidenceRecord,
} from "../src/evidence/registry.js";
import { createLifecycleWorkspace, emptyGraph as e2EmptyGraphDelta, node as e2Node } from "./fixtures/lifecycle.js";

let tmpDirs: string[] = [];
let e4BirthFixtureActive = false;
let e4BirthFixtureTimedOut = false;

afterEach(async (context) => {
  if (e4BirthFixtureActive && context.task.result?.errors?.some((error) => /timed out|timeout of/i.test(error.message))) {
    e4BirthFixtureTimedOut = true;
  }
  if (e4BirthFixtureTimedOut) return;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // 清理失败仅告警不 fail（Windows 文件锁容忍）。
      console.warn(`afterEach 清理失败（忽略）: ${dir}`, err);
    }
  }
  tmpDirs = [];
});


/** 对受管目录的存在性和原始文件字节快照，覆盖新文件与新目录回滚。 */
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

// ---------------------------------------------------------------------------
// spec-evolution/1 E2：真实版本入口、完整决定、层确认与返工
//
// fixture 的初始受管状态
// 由生产 empty codec、有限写集和 openVersion 建立。旧图用例以历史空图封装为起点；
// 所有版本的规格正文、图变化和承接记录均由实际生命周期入口产生。
// ---------------------------------------------------------------------------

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
const E2_TDD_ROOT = "[TDD]-e2_engine";
const E2_REQUEST = "把完整规格生命周期推进到递归模块和文件设计，并保留完整业务来源。";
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

function e2ChangeId(prefix: string): string {
  return `${prefix}-${String(++e2Sequence).padStart(6, "0")}`;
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

function e2Workspace(): Protocol.ProjectContext {
  const { base, project, env } = createLifecycleWorkspace({ prefix: "ait-new-model-", initializeGit: false });
  tmpDirs.push(base);
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(env)])) {
    if (process.env[key] !== env[key]) vi.stubEnv(key, env[key]);
  }
  fs.mkdirSync(project.docsRoot, { recursive: true });
  return project;
}

async function e2OpenFixture(input: { graph?: "ait-specgraph/2" } = {}): Promise<E2Fixture> {
  const project = e2Workspace();
  const { cwd, docsRoot, metaRoot } = project;
  const baseline = await e2InitializeGraph(project, input.graph ?? "ait-specgraph/1");
  expect(baseline.semantic).toMatchObject({
    profile: "spec-evolution/1",
    version: { kind: "baseline" },
    chunks: [],
    documents: [],
  });
  const opened = e2Data(await openVersion({
    project,
    version: E2_VERSION,
    title: "E2 layer lifecycle fixture",
  }), "openVersion");
  expect(opened).toMatchObject({ version: E2_VERSION, phase: "empty" });
  return {
    root: { cwd, root: path.dirname(docsRoot), docs: docsRoot, meta: metaRoot },
    project,
    version: E2_VERSION,
    request: E2_REQUEST,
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

async function e2CreatePrdAndConfirm(fixture: E2Fixture): Promise<{
  prd: E2ReviewApply;
  confirmation: LayerConfirmation;
}> {
  const prd = await e2CreatePrd(fixture);
  const confirmation = e2Data(await confirmLayer({
    project: fixture.project,
    layer: "prd",
  }), "confirm PRD");
  expect(confirmation.phase).toBe("prd-confirm");
  return { prd, confirmation };
}

async function e2CreateFsdHierarchy(fixture: E2Fixture): Promise<{
  root: E2ReviewApply;
  child: E2ReviewApply;
}> {
  const root = await e2ReviewAndApply({
    fixture,
    layer: "fsd",
    scope: { kind: "fsd", file: E2_FSD_FILE, parent: E2_PRD_ROOT },
    changes: e2RootFsdChanges(),
  });
  const child = await e2ReviewAndApply({
    fixture,
    layer: "fsd",
    scope: {
      kind: "decompose",
      parent: E2_FSD_RESPONSIBILITY,
      childRoot: E2_CHILD_FSD_ROOT,
      file: E2_CHILD_FSD_FILE,
    },
    changes: e2ChildFsdChanges(),
  });
  return { root, child };
}

async function e2FsdReadyFixture(): Promise<{
  fixture: E2Fixture;
  prd: E2ReviewApply;
  fsd: Awaited<ReturnType<typeof e2CreateFsdHierarchy>>;
}> {
  const fixture = await e2OpenFixture();
  const { prd } = await e2CreatePrdAndConfirm(fixture);
  const fsd = await e2CreateFsdHierarchy(fixture);
  return { fixture, prd, fsd };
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

function e2Anchor(
  context: InterfaceReviewContext,
  target: Protocol.ChunkId,
  api: string,
): ReviewAnchor {
  const source = context.sources.find((candidate) =>
    candidate.chunk_id === target && candidate.content.includes(api));
  if (source === undefined) throw new Error(`缺少 ${target}.${api} 的完整接口来源`);
  const lines = source.content.split("\n");
  const line = lines.findIndex((item) => item.includes(api));
  if (line < 0) throw new Error(`缺少 ${target}.${api} 的接口定位行`);
  return { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
}

function e2ReviewApi(target: Protocol.ChunkId): "orchestrate" | "runLayer" {
  if (target === E2_FSD_RESPONSIBILITY) return "orchestrate";
  if (target === E2_CHILD_RESPONSIBILITY) return "runLayer";
  throw new Error(`E2 fixture 没有声明 ${target} 的可调用接口`);
}

function e2ReviewScenario(input: {
  target: Protocol.ChunkId;
  kind: ReviewScenario["kind"];
  index: number;
  anchor: ReviewAnchor;
}): ReviewScenario {
  const api = e2ReviewApi(input.target);
  const rejected = (code: Protocol.ErrorCode): string => JSON.stringify({
    settled: "rejected",
    error: { code },
  });
  let inputJson: string;
  let expectedResultJson: string;
  let continuation: string;
  if (api === "orchestrate") {
    inputJson = input.kind === "invalid_input"
      ? JSON.stringify(42)
      : JSON.stringify(E2_REQUEST);
    expectedResultJson = input.kind === "success" || input.kind === "compatibility"
      ? JSON.stringify("orchestration-accepted")
      : rejected(input.kind === "failure_recovery" ? "WRITE_FAILED"
        : input.kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR");
    continuation = input.kind === "success" || input.kind === "compatibility"
      ? "调用方 await Promise<string> 并将返回字符串作为编排结果。"
      : "调用方捕获 Promise rejection，按稳定错误码停止并查询当前阶段。";
  } else {
    inputJson = input.kind === "invalid_input"
      ? JSON.stringify({ request: 42 })
      : JSON.stringify({ request: E2_REQUEST });
    expectedResultJson = input.kind === "success" || input.kind === "compatibility"
      ? JSON.stringify({ revision: "a".repeat(64) })
      : rejected(input.kind === "failure_recovery" ? "WRITE_FAILED"
        : input.kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR");
    continuation = input.kind === "success" || input.kind === "compatibility"
      ? "调用方 await Promise<{revision:string}> 并用返回的 mutation revision 读取同一版本状态。"
      : "调用方捕获 Promise rejection；恢复类错误查询实际业务状态后重新讨论，输入或阶段错误不得写入。";
  }
  return {
    id: `${input.kind}_${input.index + 1}`,
    kind: input.kind,
    api,
    inputJson,
    expectedResultJson,
    continuation,
    basis: [{ ...input.anchor }],
  };
}

function e2ReviewSubmission(
  context: InterfaceReviewContext,
  mutationId = e2ChangeId("e2-review"),
): InterfaceReviewSubmission {
  return {
    protocol: "interface-review/1",
    mutationId,
    requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "new-model-e2-tests" },
    items: context.targets.map((target): InterfaceReviewItem => {
      const api = e2ReviewApi(target.target_chunk);
      const anchor = e2Anchor(context, target.target_chunk, api);
      const checks: InterfaceReviewCheck[] = E2_CRITERIA.map((criterion) => ({
        criterion,
        verdict: criterion === "D19.10" ? "not_applicable" : "supported",
        rationale: criterion === "D19.10"
          ? "该层协调接口按项目串行，无回调、事件、取消或可重入并发面。"
          : `${criterion} 的输入、结果、失败、顺序和失败边界均位于本次完整接口来源。`,
        anchors: [{ ...anchor }],
      }));
      const scenarios = target.required_scenario_kinds.map((kind, index) =>
        e2ReviewScenario({ target: target.target_chunk, kind, index, anchor }));
      return {
        targetChunk: target.target_chunk,
        sourceFingerprint: target.source_fingerprint,
        checks,
        scenarios,
      };
    }),
  };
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

async function e2ExpectFsdUnchanged(fixture: E2Fixture, before: Specs.Snapshot): Promise<void> {
  const after = e2Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: fixture.version } }), "read current FSD facts").semantic;
  expect(after.documents.filter((document) => document.file.startsWith("fsd/")))
    .toEqual(before.documents.filter((document) => document.file.startsWith("fsd/")));
  expect(after.chunks.filter((chunk) => chunk.layer === "fsd"))
    .toEqual(before.chunks.filter((chunk) => chunk.layer === "fsd"));
  expect(after.edges.filter((edge) => edge.rel !== "details"))
    .toEqual(before.edges.filter((edge) => edge.rel !== "details"));
}

function e2ProjectPath(
  fixture: E2Fixture,
  projectPath: Protocol.ProjectPath,
): string {
  return path.resolve(fixture.project.cwd, ...projectPath.split("/"));
}

function e2PrdModifyChanges(
  discussion: Discussion,
  snapshot: Specs.Snapshot,
  note: string,
): Specs.ChangeSet {
  return {
    decisions: e2SparseDecisions({
      discussion,
      snapshot,
      modifications: {
        [E2_PRD_REQUIREMENT]: e2PrdRequirementContent(note),
      },
    }),
    graph: e2EmptyGraphDelta(),
  };
}

async function e2ConfirmFsd(
  fixture: E2Fixture,
): Promise<{
  context: InterfaceReviewContext;
  submission: InterfaceReviewSubmission;
  confirmation: LayerConfirmation;
}> {
  const { context } = await e2ReviewContext(fixture);
  const submission = e2ReviewSubmission(context);
  const confirmation = e2Data(await confirmLayer({
    project: fixture.project,
    layer: "fsd",
    review: submission,
  }), "confirm FSD with D19 review");
  expect(confirmation).toMatchObject({
    version: fixture.version,
    layer: "fsd",
    phase: "fsd-confirm",
    interfaceReview: { state: "valid" },
  });
  return { context, submission, confirmation };
}

async function e3AppendEvidenceRecord(input: {
  fixture: E2Fixture;
  snapshot: Specs.MutationSnapshot;
  kind: "generation" | "acceptance";
  id: string;
  affected: Protocol.ChunkId;
}): Promise<EvidenceRecord> {
  const chunk = input.snapshot.semantic.chunks.find((candidate) =>
    candidate.id === input.affected);
  if (chunk === undefined) throw new Error(`缺少 E3 evidence source ${input.affected}`);
  const manifest = e2Data(bindSources({
    policyVersion: "e3-shared-helper/1",
    sources: [{
      kind: "chunk",
      view: "current",
      projection: "content",
      version: { kind: "version", id: input.fixture.version },
      id: chunk.id,
      state: "loaded",
      sha256: chunk.source.sha256,
    }],
  }), `bind ${input.kind} evidence source`);
  const payload = new Uint8Array(Buffer.from(JSON.stringify({
    schema: `${input.kind}-helper-test/1`,
    subject: input.affected,
  }), "utf8"));
  const record: EvidenceRecord = {
    id: input.id,
    kind: input.kind,
    schema: `${input.kind}/1`,
    version: input.fixture.version,
    recordedAt: "2026-11-07T00:00:00.000Z",
    payload,
    payloadHash: e2Sha256(payload),
    manifest,
  };
  const before = e2Data(await readRecords({
    project: input.fixture.project,
    version: input.fixture.version,
    kind: input.kind,
  }), `read ${input.kind} ledger before append`);
  const writes = e2Data(proposeRecord({
    project: input.fixture.project,
    record,
    existing: before,
  }), `propose ${input.kind} record`);
  await e2ExecuteWriteSets({
    project: input.fixture.project,
    version: { kind: "version", id: input.fixture.version },
    sourceRevision: input.snapshot.revision,
    writeSets: [writes],
    label: `append ${input.kind} evidence`,
  });
  return record;
}

function e3InvalidationIndexPaths(plan: EvidenceInvalidationPlan): string[] {
  return plan.writes.flatMap((writeSet) => writeSet.changes)
    .map((change) => change.path)
    .filter((file) => file.endsWith("/index.json"));
}

describe("unit_layer_impact | evidence invalidation selection", () => {
  it("defaults to all evidence kinds and lets the Generation owner exclude its index without duplicate writes", { timeout: 30_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    const reviewed = await e2ConfirmFsd(fixture);
    const snapshot = e2Data(await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "version", id: fixture.version },
    }), "read E3 evidence snapshot");
    const validation = {
      project: fixture.project,
      version: fixture.version,
      mutationId: e2ChangeId("e3-invalidation"),
      ids: [E2_PRD_ROOT],
      snapshots: [snapshot.semantic],
      graphChanged: true,
      reason: "E3 exported helper input contract",
    };
    expect(await proposeEvidenceInvalidations({ ...validation, kinds: [] })).toEqual({
      ok: true,
      data: { writes: [], recordIds: [], deliveryIds: [] },
    });

    const invokeUnknown = proposeEvidenceInvalidations as unknown as (
      input: unknown,
    ) => Promise<Protocol.Result<EvidenceInvalidationPlan>>;
    const sparseKinds = new Array(1);
    const sparseSnapshots = new Array(1);
    for (const [label, input, field] of [
      ["unknown kind", { ...validation, kinds: ["unknown"] }, "input.kinds"],
      ["sparse kinds", { ...validation, kinds: sparseKinds }, "input.kinds"],
      ["empty snapshots", { ...validation, snapshots: [], kinds: [] }, "input.snapshots"],
      ["sparse snapshots", { ...validation, snapshots: sparseSnapshots }, "input.snapshots"],
    ] as const) {
      const failure = e2Failure(await invokeUnknown(input), "USAGE_ERROR");
      expect(failure.details?.issues, label).toEqual(expect.arrayContaining([
        expect.objectContaining({ field }),
      ]));
    }

    const generation = await e3AppendEvidenceRecord({
      fixture,
      snapshot,
      kind: "generation",
      id: "e3-generation-record",
      affected: E2_FSD_RESPONSIBILITY,
    });
    const acceptance = await e3AppendEvidenceRecord({
      fixture,
      snapshot,
      kind: "acceptance",
      id: "e3-acceptance-record",
      affected: E2_FSD_RESPONSIBILITY,
    });
    const reviewLedger = e2Data(await readRecords({
      project: fixture.project,
      version: fixture.version,
      kind: "review",
    }), "read E3 review ledger");
    expect(reviewLedger.activeIds).toHaveLength(1);
    const reviewId = reviewLedger.activeIds[0]!;
    const forceReviewIds = reviewed.context.targets.map((target) => target.target_chunk);
    const common = {
      project: fixture.project,
      version: fixture.version,
      mutationId: e2ChangeId("e3-invalidation"),
      ids: [E2_FSD_RESPONSIBILITY],
      snapshots: [snapshot.semantic],
      graphChanged: false,
      forceReviewIds,
      reason: "E3 evidence owner selection",
    };

    const allKinds = e2Data(await proposeEvidenceInvalidations({
      ...common,
    }), "propose all evidence invalidations");
    expect(e3InvalidationIndexPaths(allKinds)).toEqual([
      `project-docs/.meta/evidence/${fixture.version}/review/index.json`,
      `project-docs/.meta/evidence/${fixture.version}/generation/index.json`,
      `project-docs/.meta/evidence/${fixture.version}/acceptance/index.json`,
    ]);
    expect(allKinds.recordIds).toEqual(
      [reviewId, generation.id, acceptance.id].sort(),
    );
    expect(allKinds.deliveryIds).toEqual([generation.id]);

    const ownerSplit = e2Data(await proposeEvidenceInvalidations({
      ...common,
      kinds: ["acceptance", "review", "acceptance"],
    }), "propose review/acceptance invalidations");
    expect(e3InvalidationIndexPaths(ownerSplit)).toEqual([
      `project-docs/.meta/evidence/${fixture.version}/review/index.json`,
      `project-docs/.meta/evidence/${fixture.version}/acceptance/index.json`,
    ]);
    expect(ownerSplit.recordIds).toEqual([reviewId, acceptance.id].sort());
    expect(ownerSplit.deliveryIds).toEqual([]);
    expect(e3InvalidationIndexPaths(ownerSplit).filter((file) =>
      file.includes("/generation/"))).toEqual([]);
  });
});

// C21 repairs use actual layer operations and fault only their temporary stores.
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
      graph: e2EmptyGraphDelta() },
  };
  return { discussion, input: applyInput,
    applied: e2Data(await applyLayerDecision(applyInput), "C21 complete current file decision") };
}

async function confirmChangedRequirement(fixture: E2Fixture, note: string, graph = e2EmptyGraphDelta()): Promise<void> {
  e2Data(await reopenLayer({ project: fixture.project, layer: "prd" }), "reopen the requirement before a new design decision");
  const current = await v028Current(fixture);
  await e2ReviewAndApply({ fixture, layer: "prd", scope: { kind: "prd", file: E2_PRD_FILE }, changes: (discussion) => ({
    ...e2PrdModifyChanges(discussion, current.semantic, note), graph,
  }) });
  expect(e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm the new requirement source").phase)
    .toBe("prd-confirm");
}

const C21_CHILD_IDS = [E2_CHILD_FSD_ROOT, E2_CHILD_RESPONSIBILITY, E2_CHILD_TEST].sort();
const C21_ROOT_SCOPE: SpecScope = { kind: "fsd", file: E2_FSD_FILE, parent: E2_PRD_ROOT };
const C21_CHILD_SCOPE: SpecScope = { kind: "decompose", file: E2_CHILD_FSD_FILE,
  parent: E2_FSD_RESPONSIBILITY, childRoot: E2_CHILD_FSD_ROOT };

async function c21Impacts(fixture: E2Fixture): Promise<Protocol.Issue[]> {
  return e2Data(await readPendingLayerImpacts({ project: fixture.project, version: fixture.version }),
    "C21 read canonical unresolved impacts");
}

describe("unit_layer_impact | pending confirmation chronology", () => {
  it("uses real batch chronology so an earlier empty child analysis and review leave the newer parent impact pending", { timeout: 30_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    await c21DecideFile({ fixture, layer: "fsd", scope: C21_CHILD_SCOPE });
    await confirmChangedRequirement(fixture, "打开第一次实际父职责变更的上游需求。");
    const parent = await c21DecideFile({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE,
      append: { [E2_FSD_RESPONSIBILITY]: "新的子模块责任约束。" } });
    expect(parent.applied.changed).toEqual([E2_FSD_RESPONSIBILITY]);
    const pending = await c21Impacts(fixture);
    const childPending = pending.filter(({ file }) => file === E2_CHILD_FSD_FILE).map(({ chunk }) => chunk).sort();
    expect(childPending).toContain(E2_CHILD_FSD_ROOT);
    const reviewed = await e2ReviewContext(fixture);
    const submission = e2ReviewSubmission(reviewed.context);
    expect(e2Data(evaluateInterfaceReview({ context: reviewed.context, existing: [], submission }),
      "C21 actual D19 validation").status.state).toBe("valid");
    const beforeConfirm = treeSnapshot(fixture.root);
    const refused = e2Failure(await confirmLayer({ project: fixture.project, layer: "fsd", review: submission }), "SPEC_INVALID");
    expect(refused.details?.issues.filter(({ code, file }) => code === "IMPACT_PENDING" && file === E2_CHILD_FSD_FILE)
      .map(({ chunk }) => chunk).sort()).toEqual(childPending);
    expect(treeSnapshot(fixture.root)).toEqual(beforeConfirm);
    const state = e2Data(await readLayerLifecycleView({ project: fixture.project, version: fixture.version }), "current unconsumed sources");
    expect(state.pending).toEqual(pending);
    expect(state.targetStates).toEqual(expect.arrayContaining(childPending.map((id) => expect.objectContaining({
      id, file: E2_CHILD_FSD_FILE, sources: expect.arrayContaining([expect.objectContaining({ source_id: E2_PRD_REQUIREMENT })]),
    }))));
    await c21DecideFile({ fixture, layer: "fsd", scope: C21_CHILD_SCOPE });
    expect((await c21Impacts(fixture)).filter((issue) => C21_CHILD_IDS.includes(issue.chunk!))).toEqual([]);
    await confirmChangedRequirement(fixture, "打开第二次实际父职责变更的上游需求。");
    await c21DecideFile({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE,
      append: { [E2_FSD_RESPONSIBILITY]: "又一次改变子模块前提。" } });
    expect((await c21Impacts(fixture)).filter((issue) => C21_CHILD_IDS.includes(issue.chunk!)).map((issue) => issue.chunk).sort())
      .toEqual(childPending);
    const history = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "C21 real history order").history!;
    const changed = history.batches.flatMap((batch) => batch.changes.decisions).filter((decision) =>
      decision.id === E2_FSD_RESPONSIBILITY).map((decision) => decision.action);
    expect(changed).toEqual(["add", "modify", "modify"]);
    expect(history.batches.flatMap((batch) => batch.changes.decisions).some((decision) => decision.action === "keep")).toBe(false);
  });

  it("keeps current FSD bytes and real pending on default reopen, invalidates review and reconfirms without another keep", { timeout: 30_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_ROOT_SCOPE }), "FSD discussion before confirmation and reopen");
    const source = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "complete FSD before confirmation and reopen");
    const reviewed = await e2ConfirmFsd(fixture);
    const originalPending = await c21Impacts(fixture), originalEpochs = { ...e2ReadLedger(fixture).epochs };
    const reviewBefore = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "active review before FSD reopen");
    const originalReviews = e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "original decoded review before FSD reopen");
    expect(reviewBefore.activeIds.length).toBeGreaterThan(0);
    const childPath = e2ProjectPath(fixture, `project-docs/versions/${fixture.version}/${E2_CHILD_FSD_FILE}`);
    const childBytes = fs.readFileSync(childPath);
    const acceptCurrentSources = async () => {
      for (const scope of [C21_ROOT_SCOPE, C21_CHILD_SCOPE]) {
        const { applied } = await c21DecideFile({ fixture, layer: "fsd", scope });
        expect(applied).toMatchObject({ changed: [], retained: [] });
      }
    };
    const reopened = e2Data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "reopen current FSD");
    expect(reopened.restoredFiles).toEqual([]);
    expect(reopened.invalidated.chunks).toEqual(expect.arrayContaining(C21_CHILD_IDS));
    expect(fs.readFileSync(childPath)).toEqual(childBytes);
    expect(e2ReadLedger(fixture).epochs.fsd).toBe(originalEpochs.fsd + 1);
    expect(e2ReadLedger(fixture).epochs.prd).toBe(originalEpochs.prd);
    expect(await c21Impacts(fixture)).toEqual(originalPending);
    const reviewAfter = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "review invalidated by FSD reopen");
    expect(reviewAfter.activeIds.filter((id) => reviewBefore.activeIds.includes(id))).toEqual([]);
    expect(reviewAfter.records).toEqual(reviewBefore.records);
    expect(reviewAfter.invalidations.length).toBeGreaterThan(reviewBefore.invalidations.length);
    expect(e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "ordinary read immediately after FSD reopen").records).toEqual([]);
    const beforeStaleInput = treeSnapshot(fixture.root);
    e2Failure(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
      contextToken: discussion.contextToken, changes: { graph: e2EmptyGraphDelta(),
        decisions: e2SparseDecisions({ discussion, snapshot: source.semantic }) } }), "CONTEXT_TOKEN_STALE");
    expect(treeSnapshot(fixture.root)).toEqual(beforeStaleInput);
    await acceptCurrentSources();
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "fsd" }), "normally reconfirm unchanged FSD without another review")).toMatchObject({
      phase: "fsd-confirm", interfaceReview: { state: "valid" },
    });
    expect(e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "physical invalidation history after ordinary reconfirmation")).toEqual(reviewAfter);
    expect(e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "qualified original review after ordinary reconfirmation")).toEqual(originalReviews);
    expect(e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "unchanged FSD remains reviewed in the normal state read").interfaceReview?.state).toBe("valid");
    e2Data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "reopen unchanged FSD for an equivalent submitted review");
    const repeatedReopen = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "physical review ledger before equivalent resubmission");
    await acceptCurrentSources();
    const equivalent = { ...reviewed.submission, mutationId: e2ChangeId("e2-equivalent-review") };
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "fsd", review: equivalent }), "reconfirm equivalent review without another payload").interfaceReview?.state).toBe("valid");
    expect(e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "equivalent submission preserves original payload and invalidations")).toEqual(repeatedReopen);
    expect(e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "equivalent resubmission still projects the original review")).toEqual(originalReviews);
    expect(fs.readFileSync(childPath)).toEqual(childBytes);
    expect(await c21Impacts(fixture)).toEqual(originalPending);
    await e2ExpectFsdUnchanged(fixture, source.semantic);
  });
});

// The birth regressions build every accepted state through the real layer owner.
interface E4BirthModule {
  key: string; root: string; file: string; responsibility: string; test: string;
}
interface E4BirthFixture extends E2Fixture {
  base: string; home: string; modules: E4BirthModule[]; acceptedFsd: Specs.MutationSnapshot; acceptedEpochs: Record<Protocol.Layer, number>;
}

function e4BirthReview(context: InterfaceReviewContext): InterfaceReviewSubmission {
  return {
    protocol: "interface-review/1",
    mutationId: e2ChangeId("e4-birth-review"),
    requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "recursive-birth-regression" },
    items: context.targets.map((target) => {
      const declaration = /\bexport[ \t]+function[ \t]+([A-Za-z_$][\w$]*)[ \t]*(?=[(<])/;
      const source = context.sources.find(({ chunk_id, content }) => chunk_id === target.target_chunk && declaration.test(content));
      const match = source === undefined ? null : declaration.exec(source.content);
      const api = match?.[1];
      if (source === undefined || match === null || api === undefined) {
        throw new Error(`Missing actual birth interface anchor for ${target.target_chunk}`);
      }
      const line = source.content.slice(0, match.index).split("\n").length;
      const anchor = { sourceId: source.source_id, startLine: line, endLine: line };
      return {
        targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
        checks: E2_CRITERIA.map((criterion) => ({ criterion, verdict: "supported" as const,
          rationale: "实际接口明确字符串输入、异步字符串结果、拒绝及顺序恢复边界。", anchors: [anchor] })),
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

function e6ArchivedSnapshot(before: Specs.MutationSnapshot, changes: Specs.ChangeSet, layer: Protocol.Layer): Specs.MutationSnapshot {
  const projection = e2Data(e2HistoricalChange(before, changes, layer), "read exact archived design transition");
  expect(projection.report.passed, JSON.stringify(projection.report.issues)).toBe(true);
  return projection.after;
}

async function e7WithSiblingFixture(work: (fixture: E4BirthFixture) => Promise<void>,
  options: { emptyInterfaces?: boolean; secondaryRequirement?: Protocol.ChunkId } = {}): Promise<void> {
  if (e4BirthFixtureActive || e4BirthFixtureTimedOut) throw new Error("An earlier birth fixture is still active");
  e4BirthFixtureActive = true;
  const temp = fs.realpathSync(os.tmpdir());
  const base = fs.mkdtempSync(path.join(temp, "ait-new-model-birth-"));
  const home = path.join(base, "home"), cwd = path.join(base, "project 空格");
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  const template = path.join(home, "git-template"); fs.mkdirSync(template);
  const overrides: Record<string, string> = {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_TEMPLATE_DIR: template,
    GIT_AUTHOR_NAME: "birth fixture", GIT_AUTHOR_EMAIL: "birth@localhost",
    GIT_COMMITTER_NAME: "birth fixture", GIT_COMMITTER_EMAIL: "birth@localhost",
  };
  const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS",
    "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"];
  const previous = new Map([...Object.keys(overrides), ...cleared].map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides); for (const key of cleared) delete process.env[key];
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof import("node:os");
  const homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home); syncBuiltinESMExports();
  let completed = false;
  try {
    const docsRoot = path.join(cwd, "project-docs", "docs"), metaRoot = path.join(cwd, "project-docs", ".meta");
    fs.mkdirSync(docsRoot, { recursive: true }); fs.mkdirSync(metaRoot, { recursive: true });
    const project = { cwd, docsRoot, metaRoot };
    const root = { cwd, root: path.dirname(docsRoot), docs: docsRoot, meta: metaRoot };
    await e2InitializeGraph(project, "ait-specgraph/1");
    fs.writeFileSync(path.join(cwd, ".gitignore"), "project-docs/\n");
    fs.writeFileSync(path.join(cwd, "unrelated.bin"), Buffer.from([0, 255, 7, 13, 10]));
    e2InitRepository(root.root); e2CommitAll(root.root, "birth specification baseline");
    e2InitRepository(cwd); e2CommitAll(cwd, "birth host baseline");
    e2Data(await openVersion({ project, version: E2_VERSION, title: "recursive birth" }), "birth real openVersion");
    const fixture: E2Fixture = { root, project, version: E2_VERSION, request: E2_REQUEST };
    const { secondaryRequirement } = options;
    if (secondaryRequirement === undefined) await e2CreatePrdAndConfirm(fixture);
    else {
      const prd = e2PrdChanges();
      prd.graph.nodes.set.push(e2Node(secondaryRequirement, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
      prd.decisions.push(e2AddDecision(secondaryRequirement, E2_PRD_FILE,
        e2PrdRequirementContent("独立验收模块职责和输入边界。").replaceAll(E2_PRD_REQUIREMENT, secondaryRequirement),
        E2_PRD_REQUIREMENT, "确立独立可追溯的结构来源"));
      await e2ReviewAndApply({ fixture, layer: "prd", scope: { kind: "prd", file: E2_PRD_FILE }, changes: prd });
      expect(e2Data(await confirmLayer({ project, layer: "prd" }), "confirm both sibling fixture requirements").phase).toBe("prd-confirm");
    }
    const rootModule: E4BirthModule = { key: "level_0", root: "[FSD]-birth_level_0", file: "fsd/[FSD]-birth_level_0.md",
      responsibility: "[FSD]-birth_level_0:child", test: "[FSD]-birth_level_0:TEST" };
    const alpha: E4BirthModule = { key: "level_1", root: "[FSD]-birth_level_0-child", file: "fsd/[FSD]-birth_level_0-child.md",
      responsibility: "[FSD]-birth_level_0-child:engine", test: "[FSD]-birth_level_0-child:TEST" };
    const beta: E4BirthModule = { key: "retained_beta", root: "[FSD]-birth_level_0-beta", file: "fsd/[FSD]-birth_level_0-beta.md",
      responsibility: "[FSD]-birth_level_0-beta:engine", test: "[FSD]-birth_level_0-beta:TEST" };
    const boundary = "[FSD]-birth_level_0:beta", modules = [rootModule, alpha, beta];
    // The root is planned with both sibling responsibilities before it has
    // any decomposition. Each child is then born through its real own scope.
    for (const [index, module] of [rootModule, alpha, beta].entries()) {
      const graph = e2EmptyGraphDelta();
      graph.nodes.set.push(e2Node(module.root, module.file, "fsd", null, "root"),
        e2Node(module.responsibility, module.file, "fsd", module.root, "responsibility"),
        e2Node(module.test, module.file, "fsd", module.root, "test"));
      const parent = index === 0 ? E2_PRD_ROOT : index === 1 ? rootModule.responsibility : boundary;
      if (index === 0) {
        graph.nodes.set.push(e2Node(boundary, module.file, "fsd", module.root, "responsibility"));
        graph.add.push({ src: E2_PRD_ROOT, dst: module.root, rel: "derives" },
          { src: E2_PRD_REQUIREMENT, dst: module.responsibility, rel: "derives" });
        if (secondaryRequirement !== undefined) graph.add.push({ src: secondaryRequirement, dst: module.responsibility, rel: "derives" });
      } else graph.add.push({ src: parent, dst: module.root, rel: "decomposes" });
      await e2ReviewAndApply({ fixture, layer: "fsd",
        scope: index === 0 ? { kind: "fsd", file: module.file, parent }
          : { kind: "decompose", file: module.file, childRoot: module.root, parent },
        changes: { graph, decisions: [
          e2AddDecision(module.root, module.file, e2FsdChunk(module.root, "真实模块", "保留完整模块和独立TEST边界。"), null, "建立实际模块根"),
          e2AddDecision(module.responsibility, module.file, e2FsdChunk(module.responsibility, "模块职责", "字符串请求返回异步字符串，非法输入拒绝并保持原请求恢复边界。",
            options.emptyInterfaces === true ? "" : `export function retainedSibling${index}(input: string): Promise<string>;`), module.root, "建立真实模块职责"),
          ...(index === 0 ? [e2AddDecision(boundary, module.file, e2FsdChunk(boundary, "Beta模块边界", "真实独立同级子模块，将通过完整来源决定是否退出。",
            options.emptyInterfaces === true ? "" : "export function retainedBetaBoundary(input: string): Promise<string>;"), module.responsibility, "从首次完整规划声明第二个子模块")] : []),
          e2AddDecision(module.test, module.file, e2FsdChunk(module.test, "TEST", "独立验收模块整体成功、拒绝和恢复。"), index === 0 ? boundary : module.responsibility, "建立真实模块TEST"),
        ] },
      });
    }
    for (const [module, parent] of [[beta, boundary], [alpha, rootModule.responsibility], [rootModule, E2_PRD_ROOT]] as const) {
      await c21DecideFile({ fixture, layer: "fsd", scope: module === rootModule ? { kind: "fsd", file: module.file, parent }
        : { kind: "decompose", file: module.file, childRoot: module.root, parent } });
    }
    const review = await e2ReviewContext(fixture);
    const confirmed = await confirmLayer({ project, layer: "fsd",
      ...(review.context.targets.length === 0 ? {} : { review: e4BirthReview(review.context) }),
    });
    expect(e2Data(confirmed, "birth real FSD confirm").phase).toBe("fsd-confirm");
    const acceptedFsd = e2Data(await readMutationSnapshot({ project, version: { kind: "version", id: fixture.version } }), "read confirmed FSD view");
    await work({ ...fixture, base, home, modules, acceptedFsd, acceptedEpochs: { ...e2ReadLedger(fixture).epochs } });
    completed = true;
  } catch (error) {
    console.error(JSON.stringify({ recursiveBirthFixture: base, retained: true, error: String(error) }));
    throw error;
  } finally {
    if (!e4BirthFixtureTimedOut) {
      homeSpy.mockRestore(); syncBuiltinESMExports();
      for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      e4BirthFixtureActive = false;
      if (completed) {
        const resolved = fs.realpathSync(base);
        if (path.dirname(resolved) !== temp || !path.basename(resolved).startsWith("ait-new-model-birth-")) throw new Error("Unsafe birth fixture cleanup");
        fs.rmSync(resolved, { recursive: true, force: true });
      }
    }
  }
}

// v0.28 uses the existing lifecycle and evidence owners for every accepted fixture.
async function v028Current(fixture: E2Fixture): Promise<Specs.MutationSnapshot> {
  return e2Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: fixture.version } }), "v028 complete current facts");
}

async function v028ReviewLedger(fixture: E2Fixture) {
  return e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }),
    "v028 actual review ledger");
}

async function v028StoreReview(fixture: E2Fixture, snapshot: Specs.Snapshot, targets: Protocol.ChunkId[],
  emptyPayload = false): Promise<EvidenceRecord> {
  const context = e2Data(buildInterfaceReviewContext({ snapshot, existing: [], targetChunks: targets }),
    "v028 complete selected review sources");
  const submission = context.targets.every((target) => target.target_chunk === E2_FSD_RESPONSIBILITY ||
    target.target_chunk === E2_CHILD_RESPONSIBILITY) ? e2ReviewSubmission(context) : e4BirthReview(context);
  expect(e2Data(evaluateInterfaceReview({ context, existing: [], submission }), "v028 validate real D19 submission").status.state)
    .toBe("valid");
  submission.mutationId = e2ChangeId("v028-review");
  if (emptyPayload) submission.items = [];
  const payload = new Uint8Array(Buffer.from(`${JSON.stringify(submission)}\n`, "utf8"));
  const manifest = e2Data(bindSources({ policyVersion: "D19/1", sources: [
    ...context.sources.map((source) => ({ kind: "chunk" as const, view: "current" as const,
      projection: "content" as const, version: { kind: "version" as const, id: fixture.version },
      id: source.source_id, state: "loaded" as const, sha256: source.hash })),
    { kind: "graph", view: "current", projection: "record", version: { kind: "version", id: fixture.version },
      id: `interface-review:${fixture.version}`, state: "loaded", sha256: context.request_fingerprint },
  ] }), "v028 bind actual complete review sources");
  const record: EvidenceRecord = { id: submission.mutationId, kind: "review", schema: "review/1", version: fixture.version,
    recordedAt: "2026-11-14T00:00:00.000Z", payload, payloadHash: e2Sha256(payload), manifest };
  const ledger = await v028ReviewLedger(fixture);
  const writes = e2Data(proposeRecord({ project: fixture.project, record, existing: ledger }), "v028 source-bound registry proposal");
  await e2ExecuteWriteSets({ project: fixture.project, version: snapshot.version, sourceRevision: snapshot.revision,
    writeSets: [writes], label: emptyPayload ? "v028 register explicit corrupt-owner fixture" : "v028 persist independently reviewed target" });
  return record;
}

const V028_SECONDARY_REQUIREMENT = `${E2_PRD_ROOT}:review_attachment`;

async function v028WithDependencyReview(work: (input: {
  fixture: E4BirthFixture;
  before: Specs.MutationSnapshot;
  context: InterfaceReviewContext;
  records: { records: interfaceReviews.InterfaceReviewRecord[] };
  ledger: Awaited<ReturnType<typeof v028ReviewLedger>>;
  alternative: Protocol.ChunkId;
}) => Promise<void>, options: { secondaryRequirement?: Protocol.ChunkId } = {}): Promise<void> {
  await e7WithSiblingFixture(async (fixture) => {
    const root = fixture.modules[0]!, alpha = fixture.modules[1]!, beta = fixture.modules[2]!;
    const boundary = `${root.root}:beta`, alternative = `${beta.root}:alternative_input`;
    const direct = e2EmptyGraphDelta();
    direct.add.push({ src: E2_PRD_REQUIREMENT, dst: boundary, rel: "derives" });
    await confirmChangedRequirement(fixture, "为实际提供方和使用方补充共享类型需求。", direct);
    const rootScope = { kind: "fsd", file: root.file, parent: E2_PRD_ROOT } as const;
    await c21DecideFile({ fixture, layer: "fsd", scope: rootScope, append: {
      [root.responsibility]: "使用新的共享请求类型。", [boundary]: "公开实际请求类型。",
    } });
    let current = await v028Current(fixture);
    let discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: { kind: "decompose", file: beta.file, childRoot: beta.root, parent: boundary } }), "v028 discuss provider type definitions");
    let graph = e2EmptyGraphDelta();
    graph.nodes.set.push(e2Node(alternative, beta.file, "fsd", beta.root, "responsibility"));
    e2Data(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
      contextToken: discussion.contextToken, changes: { graph, decisions: [
        ...e2SparseDecisions({ discussion, snapshot: current.semantic, modifications: {
          [beta.responsibility]: `${current.semantic.chunks.find((chunk) => chunk.id === beta.responsibility)!.content}\nexport type V028Input = string;\n`,
        } }),
        e2AddDecision(alternative, beta.file, e2FsdChunk(alternative, "替代输入类型", "export type V028Alternative = string;"),
          beta.responsibility, "建立真实可选择的第二个提供方类型"),
      ] } }), "v028 apply actual provider definitions");
    await confirmChangedRequirement(fixture, "将确认的共享类型映射到模块边界和使用方。");
    current = await v028Current(fixture);
    discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: { kind: "fsd", file: root.file, parent: E2_PRD_ROOT } }), "v028 discuss exposed provider and concrete sibling use");
    graph = e2EmptyGraphDelta();
    graph.interfaceExports.set.push(
      { boundary, symbol: "V028Input", definition: beta.responsibility, implementation: beta.responsibility },
      { boundary, symbol: "V028Alternative", definition: alternative, implementation: alternative },
    );
    e2Data(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
      contextToken: discussion.contextToken, changes: { graph, decisions: e2SparseDecisions({ discussion,
        snapshot: current.semantic, modifications: {
          [boundary]: current.semantic.chunks.find((chunk) => chunk.id === boundary)!.content
            .replace("input: string", "input: V028Input | V028Alternative"),
        } }) } }), "v028 accept the provider's complete exported contract first");
    const provider = await c21DecideFile({ fixture, layer: "fsd", scope: {
      kind: "decompose", file: beta.file, childRoot: beta.root, parent: boundary,
    } });
    expect(provider.applied).toMatchObject({ changed: [], retained: [] });
    current = await v028Current(fixture);
    discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request, scope: rootScope }),
      "v028 discuss the consumer only after provider acceptance");
    expect(discussion.input.requiredDecisions).toContain(root.responsibility);
    graph = e2EmptyGraphDelta();
    graph.add.push({ src: root.responsibility, dst: boundary, rel: "depends_on" });
    graph.dependencyUses.set.push({ consumer: root.responsibility, provider: beta.responsibility,
      symbols: ["V028Input"], boundaryConsumer: root.responsibility, boundaryProvider: boundary });
    e2Data(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
      contextToken: discussion.contextToken, changes: { graph, decisions: [] } }), "v028 accept the consumer's dependency on the provider");
    current = await v028Current(fixture);
    discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: { kind: "decompose", file: alpha.file, childRoot: alpha.root, parent: root.responsibility } }), "v028 discuss concrete child consumer");
    graph = e2EmptyGraphDelta();
    graph.dependencyUses.set.push({ consumer: alpha.responsibility, provider: beta.responsibility,
      symbols: ["V028Input"], boundaryConsumer: root.responsibility, boundaryProvider: boundary });
    e2Data(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
      contextToken: discussion.contextToken, changes: { graph, decisions: e2SparseDecisions({ discussion,
        snapshot: current.semantic, modifications: {
          [alpha.responsibility]: current.semantic.chunks.find((chunk) => chunk.id === alpha.responsibility)!.content
            .replace("input: string", "input: V028Input"),
        } }) } }), "v028 apply child use of complete shared type");
    for (const module of [root, alpha, beta]) await c21DecideFile({ fixture, layer: "fsd",
      scope: module === root ? { kind: "fsd", file: module.file, parent: E2_PRD_ROOT }
        : { kind: "decompose", file: module.file, childRoot: module.root,
          parent: module === alpha ? root.responsibility : boundary } });
    const ready = await e2ReviewContext(fixture);
    e2Data(await confirmLayer({ project: fixture.project, layer: "fsd", review: e4BirthReview(ready.context) }),
      "v028 confirm real provider, type and consumer design");
    // Reopen through the owner before deriving mutable candidate proposals.
    // Independent source-bound records then describe this same complete design.
    e2Data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "v028 ordinary candidate design epoch");
    const before = await v028Current(fixture);
    const context = e2Data(buildInterfaceReviewContext({ snapshot: before.semantic, existing: [] }), "v028 full reference review");
    await v028StoreReview(fixture, before.semantic, context.targets.map((target) => target.target_chunk));
    for (const target of context.targets) await v028StoreReview(fixture, before.semantic, [target.target_chunk]);
    const records = e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }),
      "v028 independently bound target records");
    expect(e2Data(evaluateInterfaceReview({ context, existing: records.records }), "v028 complete source-bound review").status.state).toBe("valid");
    expect(context.sources.some((source) => source.content.includes("export type V028Input = string;"))).toBe(true);
    await work({ fixture, before, context, records, ledger: await v028ReviewLedger(fixture), alternative });
  }, options);
}

function v028Proposal(before: Specs.MutationSnapshot, changes: Specs.ChangeSet, stage: Protocol.Layer = "fsd"): Specs.Proposal {
  const proposal = e2Data(specProposals.proposeSpecChange({ before, changes, validation: {
    stage, required: [], pendingAllowed: true, policy: before.policy,
  } }), "v028 production candidate proposal");
  expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
  return proposal;
}

function v028Modify(before: Specs.Snapshot, id: Protocol.ChunkId, content: string): Specs.ChangeSet {
  return { graph: e2EmptyGraphDelta(), decisions: [{ id, action: "modify", before: e2SourceRef(before, id), content,
    reason: "真实来源发生已明确决定的变化，重新核对原审阅。" }] };
}

function v028StaleRecordIds(ledger: Awaited<ReturnType<typeof v028ReviewLedger>>, stale: Set<Protocol.ChunkId>): string[] {
  return ledger.records.filter((record) => ledger.activeIds.includes(record.id) &&
    (JSON.parse(Buffer.from(record.payload).toString("utf8")) as InterfaceReviewSubmission).items
      .some((item) => stale.has(item.targetChunk))).map((record) => record.id).sort();
}

describe("unit_layer_impact | v028_review_invalidation", () => {
  it("matches full review fingerprints for PRD, FSD, provider, shared-type, export, structural, dependency and removed-target changes", { timeout: 300_000 }, async () => {
    await v028WithDependencyReview(async ({ fixture, before, context, records, ledger, alternative }) => {
      const root = fixture.modules[0]!, alpha = fixture.modules[1]!, beta = fixture.modules[2]!;
      const boundary = `${root.root}:beta`;
      const content = (id: string) => before.semantic.chunks.find((chunk) => chunk.id === id)!.content;
      const changedFsd = v028Modify(before.semantic, alpha.responsibility, `${content(alpha.responsibility)}\n相关 FSD 的返回约束变化。\n`);
      const provider = { graph: e2EmptyGraphDelta(), decisions: [] } as Specs.ChangeSet;
      const oldUse = before.semantic.dependencyUses.find((use) => use.consumer === alpha.responsibility)!;
      provider.graph.dependencyUses.remove.push({ consumer: oldUse.consumer, provider: oldUse.provider, symbol: "V028Input" });
      provider.graph.dependencyUses.set.push({ ...oldUse, provider: alternative, symbols: ["V028Alternative"] });
      const exported = v028Modify(before.semantic, beta.root,
        content(beta.root).replace("### 对外接口", "export type V028Input = string;\n### 对外接口"));
      exported.decisions.push({ id: beta.responsibility, action: "modify", before: e2SourceRef(before.semantic, beta.responsibility),
        content: content(beta.responsibility).replace("export type V028Input = string;\n", ""),
        reason: "将同一完整类型移交真实模块根，导出指向实际新定义。" });
      exported.graph.interfaceExports.set.push({ boundary, symbol: "V028Input", definition: beta.root, implementation: beta.root });
      const structural: Specs.ChangeSet = { graph: e2EmptyGraphDelta(), decisions: [] };
      const removedAttachment: Specs.Edge = { src: E2_PRD_REQUIREMENT, dst: root.responsibility, rel: "derives" };
      const addedAttachment: Specs.Edge = { src: V028_SECONDARY_REQUIREMENT, dst: boundary, rel: "derives" };
      expect(before.semantic.edges).toContainEqual(removedAttachment);
      expect(before.semantic.edges).not.toContainEqual(addedAttachment);
      expect(before.semantic.edges).toContainEqual({ ...addedAttachment, dst: root.responsibility });
      structural.graph.remove.push(removedAttachment);
      structural.graph.add.push(addedAttachment);
      const dependency = v028Modify(before.semantic, alpha.responsibility,
        content(alpha.responsibility).replace("input: V028Input", "input: string"));
      dependency.graph.remove.push({ src: root.responsibility, dst: boundary, rel: "depends_on" });
      dependency.graph.add.push({ src: boundary, dst: root.responsibility, rel: "depends_on" });
      for (const use of before.semantic.dependencyUses) for (const symbol of use.symbols)
        dependency.graph.dependencyUses.remove.push({ consumer: use.consumer, provider: use.provider, symbol });
      dependency.graph.dependencyUses.set.push({ consumer: boundary, provider: root.responsibility,
        symbols: ["retainedSibling0"], boundaryConsumer: boundary, boundaryProvider: root.responsibility });
      const deleted: Specs.ChangeSet = { graph: e2EmptyGraphDelta(), decisions: [{ id: alpha.responsibility, action: "delete",
        before: e2SourceRef(before.semantic, alpha.responsibility), reason: "明确删除已审阅目标，原记录必须失效。" }] };
      deleted.graph.nodes.remove.push(alpha.responsibility);
      deleted.graph.dependencyUses.remove.push({ consumer: oldUse.consumer, provider: oldUse.provider, symbol: "V028Input" });
      const cases: Array<{ name: string; changes: Specs.ChangeSet; stage?: Protocol.Layer; stale: string[] }> = [
        { name: "related FSD", changes: changedFsd, stale: [alpha.responsibility] },
        { name: "complete PRD root", stage: "prd", changes: v028Modify(before.semantic, E2_PRD_ROOT,
          e2PrdRootContent("审阅闭包实际消费的完整 PRD 根边界发生变化")), stale: context.targets.map((target) => target.target_chunk) },
        { name: "provider replacement", changes: provider, stale: [alpha.responsibility] },
        { name: "shared type", changes: v028Modify(before.semantic, beta.responsibility,
          content(beta.responsibility).replace("export type V028Input = string;", "export type V028Input = string | number;")), stale: [alpha.responsibility, beta.responsibility] },
        { name: "export ownership", changes: exported, stale: [root.responsibility, boundary] },
        { name: "structural attachment", changes: structural, stale: [root.responsibility, boundary] },
        { name: "dependency reattachment", changes: dependency, stale: [root.responsibility, boundary] },
        { name: "target deletion", changes: deleted, stale: [alpha.responsibility] },
      ];
      let selectedPlan: EvidenceInvalidationPlan | undefined;
      for (const scenario of cases) {
        const proposal = scenario.name === "target deletion" ? {
          after: e6ArchivedSnapshot(before, scenario.changes, "fsd"),
          touched: scenario.changes.decisions.map((decision) => decision.id),
        } : v028Proposal(before, scenario.changes, scenario.stage);
        const current = proposal.after.semantic;
        const full = e2Data(buildInterfaceReviewContext({ snapshot: current, existing: records.records }),
          `v028 full review reference for ${scenario.name}`);
        const fingerprints = new Map(full.targets.map((target) => [target.target_chunk, target.source_fingerprint]));
        const stale = new Set(context.targets.filter((target) => fingerprints.get(target.target_chunk) !== target.source_fingerprint)
          .map((target) => target.target_chunk));
        expect([...stale], scenario.name).toEqual(expect.arrayContaining(scenario.stale));
        const impact = e2Data(queryImpact({ before: before.semantic, after: current, changes: scenario.changes }),
          `v028 actual graph impact for ${scenario.name}`);
        const original = treeSnapshot(fixture.root), contexts = vi.spyOn(interfaceReviews, "buildInterfaceReviewContext");
        let plan: EvidenceInvalidationPlan | undefined;
        try {
          plan = e2Data(await proposeEvidenceInvalidations({ project: fixture.project, version: fixture.version,
            mutationId: e2ChangeId("v028-invalidation"), snapshots: [before.semantic, current],
            ids: [...new Set([...proposal.touched, ...impact.affected.map((entry) => entry.chunk)])],
            graphChanged: true, kinds: ["review"], reason: `v028 real ${scenario.name} invalidates its sources` }),
          `v028 selective invalidation for ${scenario.name}`);
          expect(plan.recordIds, scenario.name).toEqual(v028StaleRecordIds(ledger, stale));
          expect(contexts).toHaveBeenCalledTimes(1);
          const selected = contexts.mock.calls[0]![0].targetChunks;
          expect(selected).toBeDefined();
          expect(selected).toEqual(expect.arrayContaining([...stale].filter((id) => fingerprints.has(id))));
          if (scenario.name === "export ownership" || scenario.name === "structural attachment" || scenario.name === "dependency reattachment")
            expect(selected).toEqual(expect.arrayContaining([root.responsibility, boundary]));
          if (scenario.name === "target deletion") expect(selected).not.toContain(alpha.responsibility);
          expect(treeSnapshot(fixture.root), scenario.name).toEqual(original);
        } finally { contexts.mockRestore(); }
        if (scenario.name === "related FSD") {
          expect(stale.has(beta.responsibility)).toBe(false);
          if (plan === undefined) throw new Error("Related FSD produced no invalidation proposal");
          selectedPlan = plan;
        }
      }
      if (selectedPlan === undefined) throw new Error("No actual related-FSD invalidation proposal");
      await e2ExecuteWriteSets({ project: fixture.project, version: before.semantic.version, sourceRevision: before.revision,
        writeSets: selectedPlan.writes, label: "v028 persist actual record-level invalidation selection" });
      const after = await v028ReviewLedger(fixture);
      expect(after.records).toEqual(ledger.records);
      expect(after.activeIds).toEqual(ledger.activeIds.filter((id) => !selectedPlan!.recordIds.includes(id)));
      const remaining = e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }),
        "v028 unrelated module reviews remain readable");
      expect(remaining.records.map((record) => record.target_chunk)).toContain(beta.responsibility);
      expect(remaining.records.map((record) => record.target_chunk)).not.toContain(alpha.responsibility);
    }, { secondaryRequirement: V028_SECONDARY_REQUIREMENT });
  });

  it("retains full single-snapshot legacy evaluation and record-level force scopes", { timeout: 300_000 }, async () => {
    await v028WithDependencyReview(async ({ fixture, before, context, records, ledger }) => {
      const alpha = fixture.modules[1]!, beta = fixture.modules[2]!;
      const chunk = before.semantic.chunks.find((entry) => entry.id === alpha.responsibility)!;
      const changes = v028Modify(before.semantic, chunk.id, `${chunk.content}\n旧单快照调用必须重新核对完整来源。\n`);
      const current = v028Proposal(before, changes).after.semantic;
      const full = e2Data(buildInterfaceReviewContext({ snapshot: current, existing: records.records }), "v028 legacy full source reference");
      const fingerprints = new Map(full.targets.map((target) => [target.target_chunk, target.source_fingerprint]));
      const stale = new Set(context.targets.filter((target) => fingerprints.get(target.target_chunk) !== target.source_fingerprint)
        .map((target) => target.target_chunk));
      const contexts = vi.spyOn(interfaceReviews, "buildInterfaceReviewContext"), original = treeSnapshot(fixture.root);
      try {
        const legacy = e2Data(await proposeEvidenceInvalidations({ project: fixture.project, version: fixture.version,
          mutationId: e2ChangeId("v028-legacy"), ids: [alpha.responsibility], snapshots: [current], graphChanged: true,
          kinds: ["review"], reason: "v028 preserve legacy full evaluation" }), "v028 legacy single-snapshot call");
        expect(legacy.recordIds).toEqual(v028StaleRecordIds(ledger, stale));
        expect(contexts).toHaveBeenCalledTimes(1);
        expect(contexts.mock.calls[0]![0].targetChunks).toBeUndefined();
        contexts.mockClear();
        const forced = e2Data(await proposeEvidenceInvalidations({ project: fixture.project, version: fixture.version,
          mutationId: e2ChangeId("v028-force"), ids: [], snapshots: [before.semantic, before.semantic], graphChanged: false,
          forceReviewIds: [beta.responsibility], kinds: ["review"], reason: "v028 explicit unchanged-source reopening scope" }),
        "v028 force scope with unchanged complete sources");
        expect(forced.recordIds).toEqual(v028StaleRecordIds(ledger, new Set([beta.responsibility])));
        expect(contexts).not.toHaveBeenCalled();
        contexts.mockClear();
        const forcedLegacy = e2Data(await proposeEvidenceInvalidations({ project: fixture.project, version: fixture.version,
          mutationId: e2ChangeId("v028-force-legacy"), ids: [], snapshots: [before.semantic], graphChanged: false,
          forceReviewIds: [beta.responsibility], kinds: ["review"], reason: "v028 legacy force scope" }), "v028 legacy force scope");
        expect(forcedLegacy.recordIds).toEqual(forced.recordIds);
        expect(contexts).toHaveBeenCalledTimes(1);
        expect(contexts.mock.calls[0]![0].targetChunks).toBeUndefined();
        expect(treeSnapshot(fixture.root)).toEqual(original);
      } finally { contexts.mockRestore(); }
    });
  });

  it("lets the review owner reject corrupt payloads before both the unchanged-source fast path and legacy evaluation", { timeout: 120_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    await e2ConfirmFsd(fixture);
    const before = await v028Current(fixture);
    const corrupt = await v028StoreReview(fixture, before.semantic, [E2_CHILD_RESPONSIBILITY], true);
    expect((await v028ReviewLedger(fixture)).activeIds).toContain(corrupt.id);
    e2Failure(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "SOURCE_INVALID");
    const original = treeSnapshot(fixture.root), contexts = vi.spyOn(interfaceReviews, "buildInterfaceReviewContext");
    try {
      for (const snapshots of [[before.semantic, before.semantic], [before.semantic]]) {
        const failure = e2Failure(await proposeEvidenceInvalidations({ project: fixture.project, version: fixture.version,
          mutationId: e2ChangeId("v028-corrupt-review"), ids: [E2_TDD_ROOT], snapshots, graphChanged: true,
          kinds: ["review"], reason: "v028 decode every real active owner payload before selection" }), "SOURCE_INVALID");
        expect(failure.error).toContain("contains no review items");
        expect(contexts).not.toHaveBeenCalled();
        expect(treeSnapshot(fixture.root)).toEqual(original);
      }
    } finally { contexts.mockRestore(); }
  });
});
