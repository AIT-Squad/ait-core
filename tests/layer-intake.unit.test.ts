import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  type IndexedView,
  type Specs,
} from "../src/doc-model/schemas.js";

import {
  emptySpecState,
} from "../src/specgraph/graph-model.js";
import {
  NewModelManager,
  applyLayerDecision,
  confirmLayer,
  readPendingLayerImpacts,
  reopenLayer,
  reviewLayer,
  type Applied,
  type ApplyLayerDecisionInput,
  type Discussion,
  type LayerConfirmation,
  type SpecScope,
} from "../src/new-model/model-manager.js";

import { readChunk } from "../src/doc-model/chunk-parser.js";

import type * as Foundation from "../src/foundation/types.js";
import type * as Protocol from "../src/protocol/types.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";

import * as specProposals from "../src/specgraph/model.js";

import * as discussionSources from "../src/context/sources.js";
import * as interfaceReviews from "../src/evidence/interface-review.js";
import {
  VersionManager,
  openVersion,
  readLayerSource,
  readMigrationPreflight,
  readVersionSnapshot,
  type LayerWorkingState,
} from "../src/versioning/version-manager.js";
import { versionMerge } from "../src/versioning/merge-engine.js";
import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";
import { writeRepositories } from "../src/init/repository-config.js";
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
  readRecords,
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
const E2_TDD_FILE = "tdd/[TDD]-e2_engine.md";
const E2_TDD_ROOT = "[TDD]-e2_engine";
const E2_TDD_TEST = "[TDD]-e2_engine:TEST";

const E2_REQUEST = "把完整规格生命周期推进到递归模块和文件设计，并保留完整业务来源。";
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

interface E2Fixture {
  root: ProjectRoot;
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  request: string;
}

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

function e2LegacyFsdContent(dependencyCycle: boolean): string {
  return [
    `<!-- @id:${E2_LEGACY_FSD_ROOT} -->`,
    "## Legacy E2 功能根",
    "旧模型根模块。",
    "",
    `<!-- @id:${E2_LEGACY_FSD_A} -->`,
    "## 第一旧模块",
    "```yaml",
    `derives: [\"${E2_LEGACY_REQ_A}\"]`,
    ...(dependencyCycle ? ["depends_on: [second_module]"] : []),
    "```",
    "第一项旧模块职责。",
    "",
    `<!-- @id:${E2_LEGACY_FSD_B} -->`,
    "## 第二旧模块",
    "```yaml",
    `derives: [\"${E2_LEGACY_REQ_B}\"]`,
    ...(dependencyCycle ? ["depends_on: [first_module]"] : []),
    "```",
    "第二项旧模块职责。",
  ].join("\n");
}

async function e2LegacyMigrationFixture(input: {
  artifacts?: ReadonlyArray<{ root: string; parent: string; target: string; content: string }>;
  unowned?: Readonly<Record<string, string>>;
  dependencyCycle?: boolean;
} = {}): Promise<E2MigrationFixture> {
  const project = e2Workspace();
  const { cwd, docsRoot, metaRoot } = project;
  const projectDocs = path.dirname(docsRoot);
  for (const directory of [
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
  fs.writeFileSync(path.join(cwd, ".gitignore"), "project-docs/\n", "utf8");
  fs.writeFileSync(path.join(cwd, E2_MIGRATION_ARTIFACT), E2_MIGRATION_ARTIFACT_BYTES);
  for (const artifact of input.artifacts ?? []) {
    const target = path.join(cwd, artifact.target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, artifact.content, "utf8");
  }
  for (const [target, content] of Object.entries(input.unowned ?? {})) {
    fs.mkdirSync(path.dirname(path.join(cwd, target)), { recursive: true });
    fs.writeFileSync(path.join(cwd, target), content, "utf8");
  }
  e2InitRepository(cwd);
  e2CommitAll(cwd, "initial legacy host baseline");

  const root: ProjectRoot = { cwd, root: projectDocs, docs: docsRoot, meta: metaRoot };
  const manager = new NewModelManager(root);
  const versions = new VersionManager(root);
  versions.versionCreate(E2_LEGACY_VERSION);
  await manager.createDocument("prd", E2_LEGACY_PRD_ROOT, {
    content: e2LegacyPrdContent(),
    skipContext: true,
  });
  manager.confirmLayer("prd");
  await manager.createDocument("fsd", E2_LEGACY_FSD_ROOT, {
    content: e2LegacyFsdContent(input.dependencyCycle ?? false),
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
  writeRepositories(cwd, {
    hostUrl: ".",
    docsUrl: "project-docs",
    hostBranch: "main",
    docsBranch: "main",
  });
  e2CommitAll(projectDocs, "record migration repository identities");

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

function e2ItemCovers(
  item: Discussion["input"]["items"][number],
  id: Protocol.ChunkId,
): boolean {
  return item.source.chunk === id || item.coveredChunks.some((source) => source.chunk === id);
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

function e2FsdTestOnlyTddChanges(): Specs.ChangeSet {
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(
    e2Node(E2_TDD_ROOT, E2_TDD_FILE, "tdd", null, "root"),
    e2Node(E2_TDD_TEST, E2_TDD_FILE, "tdd", E2_TDD_ROOT, "test"),
  );
  graph.add.push({ src: E2_CHILD_TEST, dst: E2_TDD_ROOT, rel: "details" });
  graph.artifactBindings.set.push({
    tdd: E2_TDD_FILE,
    owner: E2_TDD_ROOT,
    target: "tests/e2-module.test.ts",
  });
  graph.testCoverage.set.push({
    test: E2_TDD_TEST,
    kind: "unit",
    subjects: [E2_TDD_ROOT],
    testTdds: [E2_TDD_FILE],
    childTests: [],
    unitTargets: [],
    requiredRuns: [{
      id: "quality_e2_module_test",
      testTdd: E2_TDD_FILE,
      scenario: null,
    }],
  });
  return {
    decisions: [
      e2AddDecision(
        E2_TDD_ROOT,
        E2_TDD_FILE,
        e2TddChunk(E2_TDD_ROOT, "E2 module test file", "定义模块测试制品完整设计。"),
        null,
        "只建立 TEST 承接，用于确认门禁反例",
      ),
      e2AddDecision(
        E2_TDD_TEST,
        E2_TDD_FILE,
        e2TddChunk(E2_TDD_TEST, "E2 module test quality", "验证测试文件可独立执行与清理。"),
        E2_TDD_ROOT,
        "建立测试制品自身质量判据",
      ),
    ],
    graph,
  };
}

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

const C21_ROOT_SCOPE: SpecScope = { kind: "fsd", file: E2_FSD_FILE, parent: E2_PRD_ROOT };

async function c21Impacts(fixture: E2Fixture): Promise<Protocol.Issue[]> {
  return e2Data(await readPendingLayerImpacts({ project: fixture.project, version: fixture.version }),
    "C21 read canonical unresolved impacts");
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

// The birth regressions build every accepted state through the real layer owner.
interface E4BirthModule {
  key: string; root: string; file: string; responsibility: string; test: string;
}
interface E4BirthFixture extends E2Fixture {
  base: string; home: string; modules: E4BirthModule[]; acceptedFsd: Specs.MutationSnapshot; acceptedEpochs: Record<Protocol.Layer, number>;
}
interface E4BirthPlan {
  root: string; test: string; file: string; target: string;
  scope: Extract<SpecScope, { kind: "tdd" }>; changes: Specs.ChangeSet;
}

function e4BirthImage(fixture: E4BirthFixture) {
  return {
    project: treeSnapshot({ ...fixture.root, root: fixture.project.cwd }),
    home: treeSnapshot({ ...fixture.root, root: fixture.home }),
  };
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

async function e4WithBirthFixture(depth: number, work: (fixture: E4BirthFixture) => Promise<void>): Promise<void> {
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
    await e2CreatePrdAndConfirm(fixture);
    const modules: E4BirthModule[] = [];
    for (let index = 0; index < depth; index += 1) {
      const key = `level_${index}`;
      const id = index === 0 ? "[FSD]-birth_level_0" : modules[index - 1]!.responsibility.replace(":", "-");
      modules.push({ key, root: id, file: `fsd/${id}.md`, responsibility: `${id}:${index + 1 === depth ? "engine" : "child"}`, test: `${id}:TEST` });
    }
    for (const [index, module] of modules.entries()) {
      const graph = e2EmptyGraphDelta();
      graph.nodes.set.push(e2Node(module.root, module.file, "fsd", null, "root"),
        e2Node(module.responsibility, module.file, "fsd", module.root, "responsibility"),
        e2Node(module.test, module.file, "fsd", module.root, "test"));
      if (index === 0) graph.add.push({ src: E2_PRD_ROOT, dst: module.root, rel: "derives" },
        { src: E2_PRD_REQUIREMENT, dst: module.responsibility, rel: "derives" });
      else graph.add.push({ src: modules[index - 1]!.responsibility, dst: module.root, rel: "decomposes" });
      await e2ReviewAndApply({ fixture, layer: "fsd",
        scope: index === 0 ? { kind: "fsd", file: module.file, parent: E2_PRD_ROOT }
          : { kind: "decompose", file: module.file, childRoot: module.root, parent: modules[index - 1]!.responsibility },
        changes: { graph, decisions: [
          e2AddDecision(module.root, module.file, e2FsdChunk(module.root, "递归模块", "保留完整模块边界。"), null, "建立真实模块根"),
          e2AddDecision(module.responsibility, module.file, e2FsdChunk(module.responsibility, "职责", "字符串请求返回异步字符串；非法输入拒绝，恢复保持原请求。",
            `export function birth${index}(input: string): Promise<string>;`), module.root, "建立真实递归职责"),
          e2AddDecision(module.test, module.file, e2FsdChunk(module.test, "TEST", "验证本模块、子模块和文件的成功、失败及恢复。"), module.responsibility, "建立独立模块TEST"),
        ] },
      });
    }
    const review = await e2ReviewContext(fixture);
    expect(e2Data(await confirmLayer({ project, layer: "fsd", review: e4BirthReview(review.context) }), "birth real FSD confirm").phase).toBe("fsd-confirm");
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

async function e4BirthSnapshot(fixture: E4BirthFixture): Promise<Specs.MutationSnapshot> {
  return e2Data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: fixture.version } }), "birth current actual snapshot");
}

async function e4TestBirthPlan(fixture: E4BirthFixture, index: number, serial = 1): Promise<E4BirthPlan> {
  const module = fixture.modules[index]!, root = `[TDD]-birth_${module.key}_tests_${serial}`;
  const file = `tdd/${root}.md`, test = `${root}:TEST`, target = `tests/birth-${module.key}-${serial}.test.ts`;
  const current = await e4BirthSnapshot(fixture);
  const prior = current.semantic.testCoverage.find((entry) => entry.test === module.test);
  const coverage: Specs.TestCoverage = { test: module.test, kind: "module",
    subjects: prior?.subjects ?? [module.responsibility], testTdds: [...(prior?.testTdds ?? []), file],
    childTests: prior?.childTests ?? (fixture.modules[index + 1] === undefined ? [] : [fixture.modules[index + 1]!.test]),
    unitTargets: prior?.unitTargets ?? [], requiredRuns: [...(prior?.requiredRuns ?? []),
      ...Array.from({ length: index === 0 && serial === 1 ? 2 : 1 }, (_, run) => ({
        id: `birth_module_${index}_${serial}_${run}`, testTdd: file, scenario: test,
      }))],
  };
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(e2Node(root, file, "tdd", null, "root"), e2Node(test, file, "tdd", root, "test"));
  graph.add.push({ src: module.test, dst: root, rel: "details" });
  graph.artifactBindings.set.push({ tdd: file, owner: root, target });
  graph.testCoverage.set.push(coverage, { test, kind: "unit", subjects: [root], testTdds: [file], childTests: [], unitTargets: [],
    requiredRuns: [{ id: `birth_quality_${index}_${serial}`, testTdd: file, scenario: null }] });
  return { root, test, file, target, scope: { kind: "tdd", file, parent: module.test }, changes: { graph, decisions: [
    e2AddDecision(root, file, e2TddChunk(root, "独立模块测试设计", `target_file: ${target}\n实际组合成功、失败与恢复。`), null, "细化已确认模块TEST"),
    e2AddDecision(test, file, e2TddChunk(test, "测试文件质量", "独立运行且验证完整非空收集与清理。"), root, "建立真实测试质量判据"),
  ] } };
}

async function e4ImplementationBirthPlan(fixture: E4BirthFixture): Promise<E4BirthPlan> {
  const module = fixture.modules.at(-1)!, root = "[TDD]-birth_engine", test = `${root}:TEST`, file = `tdd/${root}.md`, target = "src/birth-engine.ts";
  const current = await e4BirthSnapshot(fixture);
  const prior = current.semantic.testCoverage.find((entry) => entry.test === module.test);
  if (prior === undefined) throw new Error("Module test design must precede implementation birth");
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(e2Node(root, file, "tdd", null, "root"), e2Node(test, file, "tdd", root, "test"));
  graph.add.push({ src: module.responsibility, dst: root, rel: "details" });
  graph.artifactBindings.set.push({ tdd: file, owner: root, target });
  graph.testCoverage.set.push({ ...prior, unitTargets: [...prior.unitTargets, test] },
    { test, kind: "unit", subjects: [root], testTdds: [...prior.testTdds], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "birth_unit_engine", testTdd: prior.testTdds[0]!, scenario: null }] });
  return { root, test, file, target, scope: { kind: "tdd", file, parent: module.responsibility }, changes: { graph, decisions: [
    e2AddDecision(root, file, e2TddChunk(root, "实现设计", `target_file: ${target}\n实现与稳定失败恢复。`), null, "细化叶模块唯一制品"),
    e2AddDecision(test, file, e2TddChunk(test, "实现单元TEST", "由真实独立测试文件覆盖成功、失败与恢复。"), root, "新增真实unitTarget"),
  ] } };
}

async function e4ApplyBirth(fixture: E2Fixture, plan: E4BirthPlan): Promise<E2ReviewApply> {
  return e2ReviewAndApply({ fixture, layer: "tdd", scope: plan.scope, changes: plan.changes });
}

function expectAcceptedTddBatch(fixture: E2Fixture, file: Protocol.SpecFile,
  before: Specs.MutationSnapshot, after: Specs.MutationSnapshot, applied: Applied): Specs.ChangeBatch {
  const prior = before.history!.batches, batches = after.history!.batches;
  expect(batches).toHaveLength(prior.length + 1);
  expect(batches.slice(0, -1)).toEqual(prior);
  const batch = batches.at(-1)!;
  const { id, ...record } = batch;
  expect(id).toBe(`chg-${e2Data(hashChangeBatch(record), "hash the accepted TDD change batch")}`);
  expect(batch.baseRevision).toBe(before.revision);
  expect(batch.candidateSemanticRevision).toBe(after.semantic.revision);
  expect(batch.validation.stage).toBe("tdd");
  expect(applied.revision).toBe(after.revision);
  const ledger = e2ReadLedger(fixture);
  expect(ledger.historyHead).toBe(id);
  expect(ledger.acceptedFiles.filter((entry) => entry.file === file)).toEqual([
    expect.objectContaining({ file, layer: "tdd", batchId: id }),
  ]);
  return batch;
}

function canonicalBirthCoverage(coverage: Specs.TestCoverage): Specs.TestCoverage {
  return { ...coverage, subjects: [...coverage.subjects].sort(), childTests: [...coverage.childTests].sort(),
    unitTargets: [...coverage.unitTargets].sort(), testTdds: [...coverage.testTdds].sort(),
    requiredRuns: [...coverage.requiredRuns].sort((a, b) => a.id.localeCompare(b.id)) };
}

function expectAcceptedTddBirth(fixture: E2Fixture, plan: E4BirthPlan,
  before: Specs.MutationSnapshot, after: Specs.MutationSnapshot, applied: Applied): Specs.ChangeSet {
  const batch = expectAcceptedTddBatch(fixture, plan.file, before, after, applied);
  const expectedDecisions = plan.changes.decisions.map((decision) => {
    if (decision.action !== "add") throw new Error("A TDD birth must add new chunks");
    const marker = `<!-- @id:${plan.root} -->\n`;
    const target = ["", "```yaml", `target_file: ${JSON.stringify(plan.target)}`, "```", "", ""].join("\n");
    const content = decision.id === plan.root
      ? decision.content.replace(marker, marker + target)
      : decision.content;
    return { ...decision, content };
  });
  const document = after.semantic.documents.find((entry) => entry.file === plan.file)!;
  const ids = expectedDecisions.map((decision) => decision.id);
  expect(document.chunks.map((range) => range.id)).toEqual(ids);
  expect(batch.changes.decisions).toHaveLength(ids.length);
  expect(applied.changed).toEqual(expect.arrayContaining(ids));
  for (const [index, decision] of expectedDecisions.entries()) {
    const chunk = after.semantic.chunks.find((entry) => entry.id === decision.id)!;
    const sha256 = e2Sha256(decision.content);
    expect(chunk).toMatchObject({ file: plan.file, content: decision.content, source: { sha256 } });
    expect(document.chunks[index]).toMatchObject({ id: decision.id, sha256 });
    expect(batch.changes.decisions.find((entry) => entry.id === decision.id)).toEqual({
      ...decision, placement: { file: plan.file, after: ids[index - 1] ?? null },
    });
  }
  const fullText = expectedDecisions.map((decision) => decision.content).join("");
  const fullBytes = Buffer.from(fullText, "utf8"), sha256 = e2Sha256(fullBytes);
  expect(document).toMatchObject({ content: fullText, sha256 });
  const stored = after.storage.entries.find((entry) => entry.key.role === "document" && entry.key.file === plan.file);
  expect(stored).toMatchObject({ state: "loaded", sha256 });
  if (stored?.state !== "loaded") throw new Error("The accepted TDD must have stored bytes");
  expect(Buffer.from(stored.bytes)).toEqual(fullBytes);

  const edgeKey = (edge: Specs.Edge) => JSON.stringify(edge);
  const oldEdges = new Set(before.semantic.edges.map(edgeKey));
  expect(after.semantic.edges.filter((edge) => !oldEdges.has(edgeKey(edge))).map(edgeKey).sort())
    .toEqual(plan.changes.graph.add.map(edgeKey).sort());
  expect(after.semantic.edges).toEqual(expect.arrayContaining(before.semantic.edges));
  expect(after.semantic.edges.filter((edge) => edge.rel === "details" && ids.includes(edge.dst)))
    .toHaveLength(plan.changes.graph.add.length);
  expect(after.semantic.artifacts.filter((entry) => entry.tdd === plan.file))
    .toEqual([{ owner: plan.root, tdd: plan.file, target: plan.target }]);
  for (const expected of plan.changes.graph.testCoverage.set) {
    const actual = after.semantic.testCoverage.find((entry) => entry.test === expected.test)!;
    expect(canonicalBirthCoverage(actual)).toEqual(canonicalBirthCoverage(expected));
    expect(new Set(actual.unitTargets).size).toBe(actual.unitTargets.length);
  }
  return batch.changes;
}

async function e4CompleteBirths(fixture: E4BirthFixture): Promise<E4BirthPlan[]> {
  const plans: E4BirthPlan[] = [];
  for (let index = 0; index < fixture.modules.length; index += 1) {
    const plan = await e4TestBirthPlan(fixture, index); await e4ApplyBirth(fixture, plan); plans.push(plan);
  }
  const implementation = await e4ImplementationBirthPlan(fixture);
  await e4ApplyBirth(fixture, implementation); plans.push(implementation);
  return plans;
}

async function e4AcceptUnchangedFiles(fixture: E2Fixture, plans: E4BirthPlan[]): Promise<void> {
  for (const plan of plans) {
    const accepted = await c21DecideFile({ fixture, layer: "tdd", scope: plan.scope });
    expect(accepted.input.changes).toEqual({ graph: e2EmptyGraphDelta(), decisions: [] });
    expect(accepted.applied).toMatchObject({ changed: [], retained: [] });
  }
}

async function e4RejectBirth(fixture: E4BirthFixture, plan: E4BirthPlan, label: string): Promise<void> {
  const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request, scope: plan.scope }), "birth negative discussion");
  const before = e4BirthImage(fixture);
  const failure = e2Failure(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
    contextToken: discussion.contextToken, changes: plan.changes }), "SPEC_INVALID");
  if (failure.details !== undefined) expect(failure.details.effect, label).toBe("none");
  expect(e4BirthImage(fixture), label).toEqual(before);
}

describe("unit_layer_intake | recursive TDD birth", () => {
  it("confirms three real FSD levels once, appends multiple test designs and runs, then reaches TDD confirmation without reopening FSD", { timeout: 300_000 }, async () => {
    await e4WithBirthFixture(3, async (fixture) => {
      const repositories = [fixture.project.cwd, fixture.root.root].map((cwd) => ({
        cwd, head: e2Git(cwd, ["rev-parse", "HEAD"]), index: fs.readFileSync(path.join(cwd, ".git", "index")),
      }));
      const unrelated = fs.readFileSync(path.join(fixture.project.cwd, "unrelated.bin"));
      const fsdIds = new Set(fixture.acceptedFsd.semantic.chunks.filter((chunk) => chunk.layer === "fsd").map((chunk) => chunk.id));
      const first = await e4TestBirthPlan(fixture, 0);
      const applied = await e4ApplyBirth(fixture, first);
      const afterFirst = await e4BirthSnapshot(fixture);
      expectAcceptedTddBirth(fixture, first, fixture.acceptedFsd, afterFirst, applied.applied);
      expect(applied.applied.pending.filter((issue) => issue.code === "IMPACT_PENDING")).toEqual([]);
      const second = await e4TestBirthPlan(fixture, 0, 2);
      await e4ApplyBirth(fixture, second);
      const plans = [first, second];
      for (const index of [1, 2]) {
        const plan = await e4TestBirthPlan(fixture, index); await e4ApplyBirth(fixture, plan); plans.push(plan);
      }
      const implementation = await e4ImplementationBirthPlan(fixture);
      await e4ApplyBirth(fixture, implementation); plans.push(implementation);
      const current = await e4BirthSnapshot(fixture);
      const rootCoverage = current.semantic.testCoverage.find((entry) => entry.test === fixture.modules[0]!.test)!;
      expect(rootCoverage.testTdds).toEqual([first.file, second.file]);
      expect(rootCoverage.requiredRuns.map((run) => run.id)).toEqual([
        "birth_module_0_1_0", "birth_module_0_1_1", "birth_module_0_2_0",
      ]);
      expect(current.semantic.testCoverage.find((entry) => entry.test === fixture.modules[2]!.test)?.unitTargets).toEqual([implementation.test]);
      const pending = await c21Impacts(fixture);
      expect(pending.filter((issue) => fsdIds.has(issue.chunk!))).toEqual([]);
      expect(pending).toContainEqual(expect.objectContaining({
        file: plans.at(-2)!.file, chunk: plans.at(-2)!.root, message: expect.stringContaining(implementation.root),
      }));
      expect(current.semantic.documents.filter((document) => document.file.startsWith("fsd/")))
        .toEqual(fixture.acceptedFsd.semantic.documents.filter((document) => document.file.startsWith("fsd/")));
      expect(current.semantic.edges.filter((edge) => edge.rel !== "details")).toEqual(fixture.acceptedFsd.semantic.edges);
      await e4AcceptUnchangedFiles(fixture, plans);
      expect(await c21Impacts(fixture)).toEqual([]);
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "single-direction actual TDD confirm").phase).toBe("tdd-confirm");
      const ledger = e2ReadLedger(fixture);
      expect(ledger.epochs).toMatchObject({ prd: fixture.acceptedEpochs.prd, fsd: fixture.acceptedEpochs.fsd });
      for (const repository of repositories) {
        expect(e2Git(repository.cwd, ["rev-parse", "HEAD"])).toBe(repository.head);
        expect(fs.readFileSync(path.join(repository.cwd, ".git", "index"))).toEqual(repository.index);
      }
      expect(fs.readFileSync(path.join(fixture.project.cwd, "unrelated.bin"))).toEqual(unrelated);
      for (const plan of plans) expect(fs.existsSync(path.join(fixture.project.cwd, plan.target))).toBe(false);
    });
  });

  it("rejects initial coverage with expanded subjects or missing and foreign child TESTs before a valid recursive test birth", { timeout: 180_000 }, async () => {
    await e4WithBirthFixture(2, async (fixture) => {
      const valid = await e4TestBirthPlan(fixture, 0);
      for (const fault of ["expanded subjects", "missing child TEST", "foreign child TEST"] as const) {
        const plan = structuredClone(valid);
        const coverage = plan.changes.graph.testCoverage.set.find((entry) => entry.kind === "module")!;
        if (fault === "expanded subjects") coverage.subjects.push(fixture.modules[1]!.responsibility);
        else if (fault === "missing child TEST") coverage.childTests = [];
        else coverage.childTests = [fixture.modules[0]!.test];
        await e4RejectBirth(fixture, plan, fault);
      }
      const accepted = await e4ApplyBirth(fixture, valid);
      expect(accepted.applied.changed).toEqual(expect.arrayContaining([valid.root, valid.test]));
      expect(accepted.applied.pending.filter((issue) => issue.code === "IMPACT_PENDING" && issue.chunk?.startsWith("[FSD]-"))).toEqual([]);
    });
  });

  it("preserves old module coverage, unit targets and every original run when another real test TDD is born", { timeout: 180_000 }, async () => {
    await e4WithBirthFixture(1, async (fixture) => {
      const plans = await e4CompleteBirths(fixture);
      const valid = await e4TestBirthPlan(fixture, 0, 2);
      for (const fault of ["remove run", "replace run", "remove subject", "remove unit target", "replace unit target", "foreign owner", "remove coverage"] as const) {
        const plan = structuredClone(valid);
        const coverage = plan.changes.graph.testCoverage.set.find((entry) => entry.kind === "module")!;
        if (fault === "remove run") coverage.requiredRuns.shift();
        else if (fault === "replace run") coverage.requiredRuns[0] = { ...coverage.requiredRuns[0]!, id: "replacement_original_run" };
        else if (fault === "remove subject") coverage.subjects = [];
        else if (fault === "remove unit target") coverage.unitTargets = [];
        else if (fault === "replace unit target") coverage.unitTargets = [plans[0]!.test];
        else if (fault === "foreign owner") coverage.test = plans[0]!.test;
        else plan.changes.graph.testCoverage.removeTests.push(fixture.modules[0]!.test);
        await e4RejectBirth(fixture, plan, fault);
      }
      await e4ApplyBirth(fixture, valid);
      const current = await e4BirthSnapshot(fixture);
      const coverage = current.semantic.testCoverage.find((entry) => entry.test === fixture.modules[0]!.test)!;
      expect(coverage.unitTargets).toEqual([plans[1]!.test]);
      expect(coverage.requiredRuns.map((run) => run.id)).toEqual([
        "birth_module_0_1_0", "birth_module_0_1_1", "birth_module_0_2_0",
      ]);
    });
  });

  it("rejects existing FSD or TDD body edits, deletion, structural rewiring and dependency changes mixed into a new file scope", { timeout: 180_000 }, async () => {
    await e4WithBirthFixture(1, async (fixture) => {
      const plans = await e4CompleteBirths(fixture);
      const current = await e4BirthSnapshot(fixture);
      const valid = await e4TestBirthPlan(fixture, 0, 2);
      for (const fault of ["FSD body", "TDD body", "TDD delete", "old details", "depends_on", "existing node"] as const) {
        const plan = structuredClone(valid);
        const id = fault === "FSD body" || fault === "existing node" ? fixture.modules[0]!.responsibility : plans[0]!.root;
        const chunk = current.semantic.chunks.find((entry) => entry.id === id)!;
        if (fault === "FSD body" || fault === "TDD body") plan.changes.decisions.push({
          id, action: "modify", before: e2SourceRef(current.semantic, id), content: chunk.content + "\n既有设计发生真实变化。\n", reason: "不能借新文件出生修改其它设计",
        });
        else if (fault === "TDD delete") {
          plan.changes.decisions.push({ id, action: "delete", before: e2SourceRef(current.semantic, id), reason: "不能借新出生删除原设计" });
          plan.changes.graph.nodes.remove.push(id);
        } else if (fault === "old details") plan.changes.graph.remove.push({ src: fixture.modules[0]!.test, dst: plans[0]!.root, rel: "details" });
        else if (fault === "depends_on") plan.changes.graph.add.push({ src: fixture.modules[0]!.responsibility, dst: fixture.modules[0]!.test, rel: "depends_on" });
        else plan.changes.graph.nodes.set.push(e2Node(id, chunk.file, "fsd", chunk.containingChunk, chunk.role));
        await e4RejectBirth(fixture, plan, fault);
      }
      expect((await e4BirthSnapshot(fixture)).semantic).toEqual(current.semantic);
      expect((await e4ApplyBirth(fixture, valid)).applied.changed).toContain(valid.root);
    });
  });

  it("keeps an existing TEST coverage edit and a new root test birth within the confirmed FSD boundary", { timeout: 180_000 }, async () => {
    await e4WithBirthFixture(2, async (fixture) => {
      const plans = await e4CompleteBirths(fixture);
      const current = await e4BirthSnapshot(fixture), leafTest = plans[1]!;
      const unit = current.semantic.testCoverage.find((entry) => entry.test === leafTest.test)!;
      const coverage = { ...unit, subjects: [...unit.subjects, fixture.modules[1]!.test].sort() };
      const graph = e2EmptyGraphDelta();
      graph.testCoverage.set.push(coverage);
      const changed = await e2ReviewAndApply({ fixture, layer: "tdd", scope: leafTest.scope, changes: { graph, decisions: [] } });
      const afterChange = await e4BirthSnapshot(fixture);
      expect(afterChange.semantic.testCoverage.find((entry) => entry.test === leafTest.test)).toEqual(coverage);
      expect(afterChange.semantic.documents).toEqual(current.semantic.documents);
      expect(changed.applied.pending.filter((issue) => issue.code === "IMPACT_PENDING")).toEqual([]);
      const next = await e4TestBirthPlan(fixture, 0, 2);
      const born = await e4ApplyBirth(fixture, next);
      const afterBirth = await e4BirthSnapshot(fixture);
      expectAcceptedTddBirth(fixture, next, afterChange, afterBirth, born.applied);
      expect(afterBirth.semantic.testCoverage.find((entry) => entry.test === leafTest.test)).toEqual(coverage);
      await e4AcceptUnchangedFiles(fixture, [...plans, next]);
      expect(await c21Impacts(fixture)).toEqual([]);
      await e2ExpectFsdUnchanged(fixture, fixture.acceptedFsd.semantic);
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm coverage and new test design").phase).toBe("tdd-confirm");
    });
  });
});

interface E4RevisionReady {
  fixture: E4BirthFixture;
  plans: E4BirthPlan[];
}

async function e4RevisionStep<T>(label: string, work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  console.info(JSON.stringify({ tddRevisionStep: label, state: "started" }));
  try { return await work(); }
  finally { console.info(JSON.stringify({ tddRevisionStep: label, elapsedMs: Date.now() - started })); }
}

async function e4PrepareRevisionHarness(): Promise<{
  run(work: (ready: E4RevisionReady) => Promise<void>): Promise<void>;
  settle(): Promise<void>;
}> {
  let publish!: () => void, fail!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => { publish = resolve; fail = reject; });
  let dispatch!: (work: (value: E4RevisionReady) => Promise<void>) => void;
  const action = new Promise<(value: E4RevisionReady) => Promise<void>>((resolve) => { dispatch = resolve; });
  let started = false;
  // The actual fixture scope owns HOME and cleanup until the dispatched test
  // settles. No successful state is copied or rewritten between hooks.
  const pending = e4WithBirthFixture(2, async (fixture) => {
    const plans: E4BirthPlan[] = [];
    for (let index = 0; index < fixture.modules.length; index += 1) {
      const plan = await e4TestBirthPlan(fixture, index);
      await e4RevisionStep(`birth module ${index}`, () => e4ApplyBirth(fixture, plan));
      plans.push(plan);
    }
    const implementation = v029MultipleDetails(await e4ImplementationBirthPlan(fixture), 3);
    await e4RevisionStep("birth implementation", () => e4ApplyBirth(fixture, implementation));
    plans.push(implementation);
    await e4RevisionStep("fresh initial decisions", () => e4AcceptUnchangedFiles(fixture, plans));
    expect(await c21Impacts(fixture)).toEqual([]);
    expect(fixture.acceptedFsd.semantic.chunks.some((chunk) => chunk.layer === "tdd")).toBe(false);
    publish();
    const work = await action;
    await work({ fixture, plans });
  }).then(() => ({ ok: true as const }), (error: unknown) => {
    fail(error);
    return { ok: false as const, error };
  });
  await ready;
  const finish = async () => {
    const result = await pending;
    if (!result.ok) throw result.error;
  };
  return {
    async run(work) {
      if (started) throw new Error("TDD revision fixture work was dispatched twice");
      started = true; dispatch(work); await finish();
    },
    async settle() {
      if (!started) { started = true; dispatch(async () => undefined); }
      await finish();
    },
  };
}

async function e4RevisionInput(
  ready: E4RevisionReady,
  append: Readonly<Record<string, string>>,
): Promise<{ before: Specs.MutationSnapshot; input: ApplyLayerDecisionInput }> {
  const plan = ready.plans.at(-1)!;
  const discussion = e2Data(await reviewLayer({ project: ready.fixture.project, layer: "tdd",
    request: ready.fixture.request, scope: plan.scope }), "review existing TDD revision");
  const before = await e4BirthSnapshot(ready.fixture);
  const modifications: Record<string, string> = {};
  for (const [id, text] of Object.entries(append)) {
    const chunk = before.semantic.chunks.find((entry) => entry.id === id);
    if (chunk === undefined) throw new Error(`Missing actual TDD revision source ${id}`);
    modifications[id] = `${chunk.content}\n${text}\n`;
  }
  return { before, input: { project: ready.fixture.project, layer: "tdd", request: ready.fixture.request,
    contextToken: discussion.contextToken,
    changes: { graph: e2EmptyGraphDelta(), decisions: e2SparseDecisions({ discussion,
      snapshot: before.semantic, modifications }) } } };
}

function e4ExpectRevisionStructure(before: Specs.Snapshot, after: Specs.Snapshot, file: string): void {
  expect(after.edges).toEqual(before.edges);
  expect(after.artifacts).toEqual(before.artifacts);
  expect(after.testCoverage).toEqual(before.testCoverage);
  expect(after.interfaceExports).toEqual(before.interfaceExports);
  expect(after.dependencyUses).toEqual(before.dependencyUses);
  expect(after.retiring).toEqual(before.retiring);
  expect(after.migration).toEqual(before.migration);
  expect(after.documents.filter((entry) => entry.file !== file)).toEqual(before.documents.filter((entry) => entry.file !== file));
  expect(after.chunks.map(({ id, file: chunkFile, layer, containingChunk, role }) => ({ id, file: chunkFile, layer, containingChunk, role })))
    .toEqual(before.chunks.map(({ id, file: chunkFile, layer, containingChunk, role }) => ({ id, file: chunkFile, layer, containingChunk, role })));
}

async function confirmChangedBirthDesign(fixture: E4BirthFixture, moduleIndex: number, note: string): Promise<void> {
  await confirmChangedRequirement(fixture, note);
  const scopes = fixture.modules.map((module, index): SpecScope => index === 0
    ? { kind: "fsd", file: module.file, parent: E2_PRD_ROOT }
    : { kind: "decompose", file: module.file, childRoot: module.root, parent: fixture.modules[index - 1]!.responsibility });
  for (const [index, scope] of scopes.entries()) {
    const module = fixture.modules[index]!;
    const before = await v028Current(fixture);
    await e2ReviewAndApply({ fixture, layer: "fsd", scope, changes: (discussion) => {
      const targets = discussion.input.requiredDecisions;
      if (index <= moduleIndex) expect(targets).toContain(module.responsibility);
      const body = before.semantic.chunks.find(({ id }) => id === module.responsibility)!.content;
      const modifications = index <= moduleIndex ? {
        [module.responsibility]: body.replace("\n### 对外接口\n", "\n" + note + "\n### 对外接口\n"),
      } : {};
      return { graph: e2EmptyGraphDelta(), decisions: e2SparseDecisions({ discussion, snapshot: before.semantic, modifications }) };
    } });
  }
  const beforeClosure = await v028Current(fixture);
  for (const scope of scopes) {
    const settled = await c21DecideFile({ fixture, layer: "fsd", scope });
    expect(settled.applied).toMatchObject({ changed: [], retained: [] });
    expect((await c21Impacts(fixture)).filter(({ file }) => file === scope.file)).toEqual([]);
  }
  const afterClosure = await v028Current(fixture);
  expect(afterClosure.semantic.documents).toEqual(beforeClosure.semantic.documents);
  expect(afterClosure.semantic.edges).toEqual(beforeClosure.semantic.edges);
  expect(afterClosure.history?.batches).toEqual(beforeClosure.history?.batches);
  const reviewed = await e2ReviewContext(fixture);
  expect(e2Data(await confirmLayer({ project: fixture.project, layer: "fsd", review: e4BirthReview(reviewed.context) }),
    "confirm changed FSD design sources").phase).toBe("fsd-confirm");
}

async function e4ExpectAppliedRevision(ready: E4RevisionReady, proposed: Awaited<ReturnType<typeof e4RevisionInput>>, applied: Applied) {
  const { fixture, plans } = ready;
  const after = await e4BirthSnapshot(fixture), implementation = plans.at(-1)!, moduleTest = plans[1]!;
  const decisions = proposed.input.changes.decisions;
  expect(applied.pending.filter((issue) => issue.code === "IMPACT_PENDING")).toEqual([]);
  expect([...applied.changed].sort()).toEqual(decisions.map(({ id }) => id).sort());
  for (const decision of decisions) {
    if (decision.action !== "modify") throw new Error("Expected a real TDD modification");
    expect(after.semantic.chunks.find(({ id }) => id === decision.id))
      .toMatchObject({ file: implementation.file, content: decision.content });
  }
  e4ExpectRevisionStructure(proposed.before.semantic, after.semantic, implementation.file);
  const batch = expectAcceptedTddBatch(fixture, implementation.file, proposed.before, after, applied);
  const documentPath = e2ProjectPath(fixture, `project-docs/versions/${fixture.version}/${implementation.file}`);
  const documentBytes = fs.readFileSync(documentPath);

  const pending = await c21Impacts(fixture);
  const coveredPending = pending.filter(({ field }) => field?.startsWith("testCoverage:"));
  expect(coveredPending.length).toBeGreaterThan(0);
  expect(coveredPending.every(({ file, chunk }) => file === moduleTest.file && chunk === moduleTest.root)).toBe(true);
  const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request,
    scope: moduleTest.scope }), "discuss the newly changed designs covered by the module test");
  const batchId = batch.id;
  const sources = discussion.input.upstreamChanges.filter(({ batchId: sourceBatch }) => sourceBatch === batchId);
  expect(sources.map(({ source }) => source).sort()).toEqual(decisions.map(({ id }) => id).sort());
  for (const decision of decisions) {
    if (decision.action !== "modify") throw new Error("Expected the accepted TDD modification");
    const before = proposed.before.semantic.chunks.find(({ id }) => id === decision.id)!;
    expect(sources.find(({ source }) => source === decision.id)).toMatchObject({
      batchId, confirmationId: null, targetChunks: [moduleTest.root],
      before: { content: before.content }, after: { content: decision.content },
    });
  }
  const accepted = e2Data(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
    contextToken: discussion.contextToken, changes: { graph: e2EmptyGraphDelta(), decisions: [] } }),
  "accept only the covered test design sources with an empty difference");
  expect(accepted.changed).toEqual([]);
  expect((await c21Impacts(fixture)).filter(({ field }) => field?.startsWith("testCoverage:"))).toEqual([]);
  await e4AcceptUnchangedFiles(fixture, plans);
  expect(await c21Impacts(fixture)).toEqual([]);
  const settled = await e4BirthSnapshot(fixture);
  expect(settled.semantic.documents).toEqual(after.semantic.documents);
  expect(settled.semantic.edges).toEqual(after.semantic.edges);
  expect(settled.history).toEqual(after.history);
  expect(fs.readFileSync(documentPath)).toEqual(documentBytes);
  const retained = e2ReadLedger(fixture).acceptedFiles.find(({ file }) => file === implementation.file);
  if (retained === undefined) throw new Error("Empty acceptance lost the current implementation source");
  expect(retained).toMatchObject({ layer: "tdd", batchId: null });
  const retainedSource = e2Data(await readLayerSource({ project: fixture.project, version: fixture.version,
    source: retained.source }), "read the implementation retained by empty acceptance");
  expect(retainedSource.documents.find(({ file }) => file === implementation.file))
    .toEqual(after.semantic.documents.find(({ file }) => file === implementation.file));
  return { after, batch };
}

describe("unit_layer_intake | existing TDD body revision", () => {
  let harness: Awaited<ReturnType<typeof e4PrepareRevisionHarness>>;
  beforeEach(async () => { harness = await e4RevisionStep("prepare real confirmed FSD and completed TDD births", e4PrepareRevisionHarness); }, 300_000);
  afterEach(async () => { if (harness !== undefined) await harness.settle(); }, 30_000);

  it("modifies the existing root, responsibility and unit TEST in one file without creating FSD work", { timeout: 180_000 }, async () => {
    await harness.run(async (ready) => {
      const { fixture, plans } = ready, implementation = plans.at(-1)!;
      await confirmChangedBirthDesign(fixture, fixture.modules.length - 1, "核对实现的根、职责与文件级 TEST。");
      const epochsBefore = { ...e2ReadLedger(fixture).epochs };
      const responsibility = implementation.root + ":module";
      const proposed = await e4RevisionInput(ready, {
        [implementation.root]: "实际实现设计的新边界；完整原设计继续保留。",
        [responsibility]: "修订同一文件的普通实现职责。",
        [implementation.test]: "单元TEST增加相同接口的错误恢复判据。",
      });
      const applied = e2Data(await e4RevisionStep("apply root, responsibility and TEST bodies", () => applyLayerDecision(proposed.input)), "apply body revision");
      const { batch } = await e4ExpectAppliedRevision(ready, proposed, applied);
      expect(batch.changes.decisions.map(({ id, action }) => ({ id, action }))).toEqual(expect.arrayContaining(
        [implementation.root, responsibility, implementation.test].map((id) => ({ id, action: "modify" }))));
      expect(e2Data(await e4RevisionStep("confirm revised TDD layer", () => confirmLayer({ project: fixture.project, layer: "tdd" })), "confirm revised TDD").phase).toBe("tdd-confirm");
      const ledger = e2ReadLedger(fixture);
      expect(ledger.epochs).toMatchObject({ prd: epochsBefore.prd, fsd: epochsBefore.fsd });
      await e2ExpectFsdUnchanged(fixture, proposed.before.semantic);
    });
  });

  it("reopens only TDD after a receipt and changes its unit TEST while the FSD review stays valid", { timeout: 180_000 }, async () => {
    await harness.run(async (ready) => {
      const { fixture } = ready, implementation = ready.plans.at(-1)!;
      e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "initial TDD confirm before reopening");
      const prepared = e2Data(await prepareGeneration({ project: fixture.project, tdd: implementation.file, output: "memory" }), "real implementation delivery");
      if (prepared.mode !== "prepare") throw new Error("Expected actual generation delivery");
      const artifact = path.join(fixture.project.cwd, implementation.target);
      fs.mkdirSync(path.dirname(artifact), { recursive: true });
      fs.writeFileSync(artifact, "export const bodyRevision = 1;\n");
      const receipt = e2Data(await completeGeneration({ project: fixture.project,
        generationToken: prepared.delivery.token, changedFiles: [implementation.target] }), "real generated implementation receipt");
      expect(receipt.mode).toBe("result");
      const evidenceBefore = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "generation" }), "actual generation evidence before reopen");
      expect(evidenceBefore.activeIds.length).toBeGreaterThan(0);
      const reviewBefore = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "actual active FSD review before TDD reopen");
      const reviewContextBefore = (await e2ReviewContext(fixture)).context;
      expect(reviewBefore.activeIds).toHaveLength(1);
      const expectOriginalReview = async () => {
        const actual = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "original FSD review after TDD-only work");
        expect(actual.activeIds).toEqual(reviewBefore.activeIds);
        expect(actual.records).toEqual(reviewBefore.records);
        expect(actual.invalidations).toEqual(reviewBefore.invalidations);
        const context = (await e2ReviewContext(fixture)).context;
        expect(context.request_fingerprint).toBe(reviewContextBefore.request_fingerprint);
        expect(context.targets.map(({ target_chunk, source_fingerprint }) => ({ target_chunk, source_fingerprint })))
          .toEqual(reviewContextBefore.targets.map(({ target_chunk, source_fingerprint }) => ({ target_chunk, source_fingerprint })));
      };
      const epochsBefore = { ...e2ReadLedger(fixture).epochs };
      const reopened = e2Data(await reopenLayer({ project: fixture.project, layer: "tdd" }), "ordinary TDD reopen");
      expect(reopened).toMatchObject({ phase: "tdd-creating", restoredFiles: [] });
      await expectOriginalReview();
      const noSource = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request,
        scope: implementation.scope }), "review an unchanged implementation after reopening");
      expect(noSource.input.requiredDecisions).toEqual([]);
      const beforeRefusal = await e4BirthSnapshot(fixture);
      const test = beforeRefusal.semantic.chunks.find(({ id }) => id === implementation.test)!;
      const rejectedState = treeSnapshot(fixture.root);
      e2Failure(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
        contextToken: noSource.contextToken, changes: { graph: e2EmptyGraphDelta(), decisions: [{
          id: test.id, action: "modify", before: e2SourceRef(beforeRefusal.semantic, test.id),
          content: test.content + "\n未确认来源不能修改单元 TEST。\n", reason: "核对原来源门禁",
        }] } }), "SPEC_INVALID");
      expect(treeSnapshot(fixture.root)).toEqual(rejectedState);
      await expectOriginalReview();
      await confirmChangedBirthDesign(fixture, fixture.modules.length - 1, "补充文件级单元 TEST 的真实上层要求。");
      const reviewedSource = await v028ReviewLedger(fixture), reviewedContext = (await e2ReviewContext(fixture)).context;
      const proposed = await e4RevisionInput(ready, { [implementation.test]: "新增真实单元错误边界，保留原根设计与所有结构。" });
      expect(proposed.input.changes.decisions.map(({ id, action }) => ({ id, action })))
        .toEqual([{ id: implementation.test, action: "modify" }]);
      const applied = e2Data(await applyLayerDecision(proposed.input), "apply existing unit TEST alone");
      await e4ExpectAppliedRevision(ready, proposed, applied);
      const evidenceAfter = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "generation" }), "generation evidence after TDD body change");
      expect(evidenceAfter.activeIds.filter((id) => evidenceBefore.activeIds.includes(id))).toEqual([]);
      for (const original of evidenceBefore.records) expect(evidenceAfter.records.find((entry) => entry.id === original.id)).toEqual(original);
      await v028ExpectValidReview(fixture, reviewedSource, reviewedContext);
      expect(fs.readFileSync(artifact, "utf8")).toBe("export const bodyRevision = 1;\n");
      expect(await c21Impacts(fixture)).toEqual([]);
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "reconfirm revised unit TEST").phase).toBe("tdd-confirm");
      await v028ExpectValidReview(fixture, reviewedSource, reviewedContext);
      expect(e2ReadLedger(fixture).epochs.tdd).toBeGreaterThan(epochsBefore.tdd);
      await e2ExpectFsdUnchanged(fixture, proposed.before.semantic);
    });
  });

  it("records a root-only modification and preserves the same file’s TEST", { timeout: 120_000 }, async () => {
    await harness.run(async (ready) => {
      const implementation = ready.plans.at(-1)!;
      await confirmChangedBirthDesign(ready.fixture, ready.fixture.modules.length - 1, "提供只改实现根的有效来源。");
      const proposed = await e4RevisionInput(ready, { [implementation.root]: "只有根正文发生实际变化。" });
      expect(proposed.input.changes.decisions.map(({ id, action }) => ({ id, action })))
        .toEqual([{ id: implementation.root, action: "modify" }]);
      const applied = e2Data(await applyLayerDecision(proposed.input), "modify only the root with its TEST covered by discussion");
      expect(applied.retained).toEqual([]);
      const { after } = await e4ExpectAppliedRevision(ready, proposed, applied);
      expect(after.semantic.chunks.find((chunk) => chunk.id === implementation.test)?.content)
        .toBe(proposed.before.semantic.chunks.find((chunk) => chunk.id === implementation.test)?.content);
      expect(await c21Impacts(ready.fixture)).toEqual([]);
    });
  });

  it("still invalidates the actual accepted FSD review when prd is explicitly reopened", { timeout: 90_000 }, async () => {
    await harness.run(async (ready) => {
      const { fixture } = ready;
      const before = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "active FSD review before upper reopen");
      const originalReviews = e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "original decoded FSD review before upper reopen");
      const sources = (await e2ReviewContext(fixture)).context;
      const stale = await e4RevisionInput(ready, {});
      expect(before.activeIds).toHaveLength(1);
      const reopened = e2Data(await reopenLayer({ project: fixture.project, layer: "prd" }), "actual explicit upper-layer reopen");
      expect(reopened.phase).toBe("prd-creating");
      const after = e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "FSD review invalidated by explicit upper reopen");
      expect(after.activeIds.filter((id) => before.activeIds.includes(id))).toEqual([]);
      expect(after.records).toEqual(before.records);
      expect(after.invalidations.length).toBeGreaterThan(before.invalidations.length);
      expect(reopened.invalidated.chunks).toEqual(expect.arrayContaining(fixture.modules.map((module) => module.responsibility)));
      const current = (await e2ReviewContext(fixture)).context;
      expect(current.request_fingerprint).toBe(sources.request_fingerprint);
      expect(current.targets.map((target) => target.source_fingerprint)).toEqual(sources.targets.map((target) => target.source_fingerprint));
      expect(e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "no active review after upper reopen").records).toEqual([]);
      expect(e2ReadLedger(fixture).epochs.prd).toBe(fixture.acceptedEpochs.prd + 1);
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "normally reconfirm unchanged PRD").phase).toBe("prd-confirm");
      for (const module of fixture.modules) {
        const parent = module === fixture.modules[0] ? E2_PRD_ROOT
          : fixture.acceptedFsd.semantic.edges.find((edge) => edge.rel === "decomposes" && edge.dst === module.root)!.src;
        await c21DecideFile({ fixture, layer: "fsd", scope: module === fixture.modules[0]
          ? { kind: "fsd", file: module.file, parent }
          : { kind: "decompose", file: module.file, parent, childRoot: module.root } });
      }
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "fsd" }), "normally reconfirm identical FSD sources after upper reopen"))
        .toMatchObject({ phase: "fsd-confirm", interfaceReview: { state: "valid" } });
      expect(e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }), "physical invalidation history remains after successful confirmation"))
        .toEqual(after);
      expect(e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }), "ordinary confirmed read qualifies unchanged original review"))
        .toEqual(originalReviews);
      const confirmedBytes = treeSnapshot(fixture.root);
      e2Failure(await applyLayerDecision(stale.input), "CONTEXT_TOKEN_STALE");
      expect(treeSnapshot(fixture.root)).toEqual(confirmedBytes);
      await e2ExpectFsdUnchanged(fixture, stale.before.semantic);
    });
  });

  it("enforces file ownership for mixed body and graph decisions", { timeout: 180_000 }, async () => {
    await harness.run(async (ready) => {
      const { fixture, plans } = ready, implementation = plans.at(-1)!;
      await confirmChangedBirthDesign(fixture, fixture.modules.length - 1, "核对混合提案的真实上层依据。");
      for (const kind of ["cross-file", "upper-body", "add", "delete", "node", "artifact", "coverage", "runs", "depends-on", "interface", "dependency-use"] as const) {
        console.info(JSON.stringify({ tddRevisionNegative: kind, state: "started" }));
        const proposed = await e4RevisionInput(ready, { [implementation.root]: `真实正文变化及禁止的 ${kind} 混合输入。` });
        const changes = structuredClone(proposed.input.changes), graph = changes.graph;
        const current = proposed.before.semantic;
        if (kind === "cross-file" || kind === "upper-body") {
          const id = kind === "cross-file" ? plans[0]!.root : fixture.modules[0]!.responsibility;
          const chunk = current.chunks.find((entry) => entry.id === id)!;
          changes.decisions.push({ id, action: "modify", before: e2SourceRef(current, id), content: `${chunk.content}\n跨范围正文。\n`, reason: "不得以既有TDD正文例外修改其它文件" });
        } else if (kind === "add") {
          const id = `${implementation.root}:new_internal`;
          changes.decisions.push(e2AddDecision(id, implementation.file, e2TddChunk(id, "新增内部设计", "此处不是根和TEST既有正文演进。"), implementation.root, "明确新增必须走普通影响判定"));
          graph.nodes.set.push(e2Node(id, implementation.file, "tdd", implementation.root, "responsibility"));
        } else if (kind === "delete") {
          changes.decisions.push({ id: implementation.test, action: "delete", before: e2SourceRef(current, implementation.test),
            reason: "删除原单元TEST不能冒充正文演进" });
          graph.nodes.remove.push(implementation.test);
          graph.testCoverage.removeTests.push(implementation.test);
        } else if (kind === "node") {
          const chunk = current.chunks.find((entry) => entry.id === implementation.root)!;
          graph.nodes.set.push(e2Node(chunk.id, chunk.file, chunk.layer, chunk.containingChunk, chunk.role));
        } else if (kind === "artifact") {
          graph.artifactBindings.set.push({ tdd: implementation.file, owner: implementation.root, target: "src/redirected-body-revision.ts" });
        } else if (kind === "coverage" || kind === "runs") {
          const coverage = structuredClone(current.testCoverage.find((entry) => entry.test === implementation.test)!);
          if (kind === "coverage") coverage.subjects.push(fixture.modules.at(-1)!.test);
          else coverage.requiredRuns[0] = { ...coverage.requiredRuns[0]!, id: "replacement_body_revision_run" };
          graph.testCoverage.set.push(coverage);
        } else if (kind === "depends-on") {
          graph.add.push({ src: fixture.modules.at(-1)!.responsibility, dst: fixture.modules.at(-1)!.test, rel: "depends_on" });
        } else if (kind === "interface") {
          graph.interfaceExports.set.push({ boundary: fixture.modules[0]!.responsibility, symbol: "bodyRevisionContract",
            definition: implementation.root, implementation: implementation.root });
        } else graph.dependencyUses.set.push({ consumer: implementation.root, provider: plans[0]!.root,
          symbols: ["foreignDependency"], boundaryConsumer: fixture.modules.at(-1)!.responsibility,
          boundaryProvider: fixture.modules[0]!.responsibility });
        const before = e4BirthImage(fixture);
        const result = await applyLayerDecision({ ...proposed.input, changes });
        console.info(JSON.stringify({ tddRevisionNegative: kind, ok: result.ok, ...(result.ok ? {} : { code: result.code, error: result.error }) }));
        if (kind === "cross-file" || kind === "upper-body") {
          const rejected = e2Failure(result, "SPEC_INVALID");
          expect(rejected.details?.effect ?? "none", kind).toBe("none");
          expect(e4BirthImage(fixture), kind).toEqual(before);
          continue;
        }
        if (!result.ok) {
          if (kind === "node") {
            expect(result.code).toBe("MUTATION_CONFLICT");
            expect(result.error).toBe(`Unchanged node fact ${implementation.root} must not be recreated.`);
          } else if (kind === "artifact") {
            expect(result.code).toBe("MUTATION_CONFLICT");
            expect(result.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ field: "changes.graph.artifactBindings" })]));
          } else expect(["SPEC_INVALID", "DEPENDENCY_INVALID", "INTERFACE_MISSING", "PHASE_NOT_OPEN", "IMPACT_UNRESOLVED", "MUTATION_CONFLICT"]).toContain(result.code);
          expect(result.details?.effect ?? "none", kind).toBe("none");
          expect(e4BirthImage(fixture), kind).toEqual(before);
        } else {
          expect(result.data.pending.filter((issue) => issue.code === "IMPACT_PENDING"), kind).toEqual([]);
          const accepted = await e4BirthSnapshot(fixture);
          expect(accepted.semantic.chunks.find(({ id }) => id === implementation.root)?.content).toBe(changes.decisions[0]?.action === "modify" ? changes.decisions[0].content : undefined);
          await e2ExpectFsdUnchanged(fixture, current);
          await e4AcceptUnchangedFiles(fixture, plans);
          expect(await c21Impacts(fixture), kind).toEqual([]);
          await confirmChangedBirthDesign(fixture, fixture.modules.length - 1, "继续核对混合提案：" + kind);
        }
      }
    });
  });

  it("records a TEST coverage revision and restoration without adding an FSD obligation", { timeout: 180_000 }, async () => {
    await harness.run(async (ready) => {
      const { fixture, plans } = ready, leafTest = plans[1]!, implementation = plans.at(-1)!;
      const addedImplementation = await e6AdditionalImplementation({ ...fixture, modules: [fixture.modules[1]!] }, 4);
      await e4ApplyBirth(fixture, addedImplementation);
      plans.splice(plans.length - 1, 0, addedImplementation);
      const initial = await e4BirthSnapshot(fixture);
      const originalCoverage = structuredClone(initial.semantic.testCoverage.find((entry) => entry.test === leafTest.test)!);
      const alteredCoverage = { ...originalCoverage, subjects: [...originalCoverage.subjects, fixture.modules[1]!.test] };
      const applyCoverage = async (coverage: Specs.TestCoverage, label: string) => {
        const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request, scope: leafTest.scope }), label);
        expect(discussion.input.requiredDecisions).toEqual([leafTest.root]);
        const graph = e2EmptyGraphDelta(); graph.testCoverage.set.push(coverage);
        return e2Data(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
          contextToken: discussion.contextToken, changes: { graph, decisions: [] } }), label);
      };
      await applyCoverage(alteredCoverage, "actual earlier coverage design change");
      const changed = await e4BirthSnapshot(fixture);
      expect(changed.semantic.documents).toEqual(initial.semantic.documents);
      expect(changed.semantic.edges).toEqual(initial.semantic.edges);
      expect(changed.semantic.testCoverage.find((entry) => entry.test === leafTest.test)).toEqual({
        ...alteredCoverage, subjects: [...alteredCoverage.subjects].sort(),
      });
      expect(await c21Impacts(fixture)).toEqual([]);
      const restorationSource = await e6AdditionalImplementation({ ...fixture, modules: [fixture.modules[1]!] }, 5);
      await e4ApplyBirth(fixture, restorationSource);
      plans.splice(plans.length - 1, 0, restorationSource);
      const beforeRestoration = await e4BirthSnapshot(fixture);
      await applyCoverage(originalCoverage, "real explicit coverage restoration");
      const restored = await e4BirthSnapshot(fixture);
      expect(restored.semantic.edges).toEqual(beforeRestoration.semantic.edges);
      expect(restored.semantic.artifacts).toEqual(beforeRestoration.semantic.artifacts);
      expect(restored.semantic.testCoverage.find(({ test }) => test === leafTest.test)).toEqual(originalCoverage);
      expect(restored.semantic.testCoverage.filter(({ test }) => test !== leafTest.test))
        .toEqual(beforeRestoration.semantic.testCoverage.filter(({ test }) => test !== leafTest.test));
      expect(restored.history!.batches.length).toBe(initial.history!.batches.length + 3);
      await confirmChangedBirthDesign(fixture, 1, "为覆盖恢复后的实现修订建立有效设计来源。");
      const proposed = await e4RevisionInput(ready, { [implementation.root]: "覆盖恢复后的完整根设计。" });
      const result = e2Data(await applyLayerDecision(proposed.input), "body revision after a recorded coverage restoration");
      await e4ExpectAppliedRevision(ready, proposed, result);
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm TDD after coverage restoration").phase).toBe("tdd-confirm");
    });
  });

});

// Origin continuation uses complete ordinary source/history and the current layer.
async function e6Trace<T>(_fixture: E4BirthFixture, _label: string, _input: unknown, work: () => Promise<T>): Promise<T> {
  return work();
}

async function e6Birth(fixture: E4BirthFixture, plan: E4BirthPlan): ReturnType<typeof e4ApplyBirth> {
  return e6Trace(fixture, "birth", plan, () => e4ApplyBirth(fixture, plan));
}

async function e6Confirm(fixture: E4BirthFixture, input: Parameters<typeof confirmLayer>[0]): ReturnType<typeof confirmLayer> {
  return e6Trace(fixture, `confirm ${input.layer}`, input, () => confirmLayer(input));
}

async function e6AdditionalImplementation(fixture: E4BirthFixture, serial: number): Promise<E4BirthPlan> {
  const current = await e4BirthSnapshot(fixture), module = fixture.modules.at(-1)!;
  const root = `[TDD]-origin_engine_${serial}`, test = `${root}:TEST`, file = `tdd/${root}.md`, target = `src/origin-engine-${serial}.ts`;
  const moduleCoverage = current.semantic.testCoverage.find((entry) => entry.test === module.test)!;
  const graph = e2EmptyGraphDelta(); graph.nodes.set.push(e2Node(root, file, "tdd", null, "root"), e2Node(test, file, "tdd", root, "test"));
  graph.add.push({ src: module.responsibility, dst: root, rel: "details" }); graph.artifactBindings.set.push({ owner: root, tdd: file, target });
  graph.testCoverage.set.push({ ...structuredClone(moduleCoverage), unitTargets: [...moduleCoverage.unitTargets, test] },
    { test, kind: "unit", subjects: [root], testTdds: [moduleCoverage.testTdds[0]!], childTests: [], unitTargets: [],
      requiredRuns: [{ id: `origin_implementation_${serial}`, testTdd: moduleCoverage.testTdds[0]!, scenario: null }] });
  return { root, test, file, target, scope: { kind: "tdd", file, parent: module.responsibility }, changes: { graph, decisions: [
    e2AddDecision(root, file, e2TddChunk(root, "独立实现原来源", `target_file: ${target}\n稳定输入和错误恢复。`), null, "真实实现出生"),
    e2AddDecision(test, file, e2TddChunk(test, "独立实现TEST", [
      "1. 输入本实现的真实根、TEST、唯一制品绑定和已确认FSD职责，执行完整TDD讨论与提交，断言details归属唯一且模块unit_targets记录本TEST。",
      "2. 输入本文件完整pending-origin和已确认的替代职责，仅提交自己的unit覆盖后重入，断言原根、规格文件与制品目标保持，父模块自动恢复本unitTarget且不新增上层设计待办。",
      "3. 输入完整旧文件逐块delete决定，执行真实来源处置，断言原职责已退出current仍可沿原来源讨论、形成唯一退役义务，且FSD正文和原操作历史保持。",
    ].join("\n")), root, "真实unitTarget"),
  ] } };
}

async function e7TestBirthPlan(fixture: E4BirthFixture, index: number): Promise<E4BirthPlan> {
  const plan = await e4TestBirthPlan(fixture, index);
  const current = await e4BirthSnapshot(fixture), module = fixture.modules[index]!;
  const coverage = plan.changes.graph.testCoverage.set.find((entry) => entry.test === module.test)!;
  if (!current.semantic.testCoverage.some((entry) => entry.test === module.test)) {
    const subjects = current.semantic.chunks.filter((chunk) =>
      chunk.layer === "fsd" && chunk.file === module.file && chunk.role === "responsibility").map((chunk) => chunk.id);
    const childTests = new Set<string>(), unitTargets = new Set<string>();
    for (const edge of current.semantic.edges) {
      if (!subjects.includes(edge.src) || (edge.rel !== "decomposes" && edge.rel !== "details")) continue;
      const root = current.semantic.chunks.find((chunk) => chunk.id === edge.dst);
      const layer = edge.rel === "decomposes" ? "fsd" : "tdd";
      if (root === undefined || root.layer !== layer || root.role !== "root") throw new Error("E7 actual module edge has no real root");
      const tests = current.semantic.chunks.filter((chunk) => chunk.layer === layer &&
        chunk.file === root.file && chunk.role === "test" && chunk.containingChunk === root.id);
      if (tests.length !== 1) throw new Error("E7 actual child has no unique own TEST");
      (layer === "fsd" ? childTests : unitTargets).add(tests[0]!.id);
    }
    coverage.subjects = subjects;
    coverage.childTests = [...childTests];
    coverage.unitTargets = [...unitTargets];
  }
  // This regression submits canonical ordering; equivalent unsorted caller
  // coverage remains a separate contract boundary, not an invalid-user claim.
  for (const entry of plan.changes.graph.testCoverage.set) {
    for (const field of ["subjects", "childTests", "unitTargets", "testTdds"] as const) entry[field].sort();
    entry.requiredRuns.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  }
  return plan;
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

describe("unit_layer_intake | first TEST birth and coverage order", () => {
  it("confirms real TEST births with permuted coverage sets without reopening the accepted FSD", { timeout: 600_000 }, async () => {
    await e7WithSiblingFixture(async (fixture) => {
      const root = fixture.modules[0]!, alpha = fixture.modules[1]!, beta = fixture.modules[2]!;
      const accepted = await e4BirthSnapshot(fixture);
      expect(accepted.semantic.chunks.some((chunk) => chunk.layer === "tdd")).toBe(false);
      expect((await c21Impacts(fixture)).filter((issue) => issue.chunk?.startsWith("[FSD]"))).toEqual([]);
      const oldHistory = structuredClone((await e4BirthSnapshot(fixture)).history!.batches);
      const acceptedEpochs = { ...e2ReadLedger(fixture).epochs };
      const acceptedFsdDocuments = accepted.semantic.documents.filter((document) => document.file.startsWith("fsd/"));
      const acceptedFsdChunks = accepted.semantic.chunks.filter((chunk) => chunk.layer === "fsd");
      const acceptedFsdEdges = accepted.semantic.edges.filter((edge) => !edge.dst.startsWith("[TDD]-"));
      const expectNoNewUpper = async (applied: E2ReviewApply) => {
        expect(applied.applied.pending.filter((issue) => issue.code === "IMPACT_PENDING" && issue.chunk?.startsWith("[FSD]"))).toEqual([]);
        expect((await c21Impacts(fixture)).filter((issue) => issue.code === "IMPACT_PENDING" && issue.chunk?.startsWith("[FSD]"))).toEqual([]);
        const current = await e4BirthSnapshot(fixture);
        expect(current.semantic.documents.filter((document) => document.file.startsWith("fsd/"))).toEqual(acceptedFsdDocuments);
        expect(current.semantic.chunks.filter((chunk) => chunk.layer === "fsd")).toEqual(acceptedFsdChunks);
        expect(current.semantic.edges.filter((edge) => !edge.dst.startsWith("[TDD]-"))).toEqual(acceptedFsdEdges);
      };
      const first = await e7TestBirthPlan(fixture, 0), firstCoverage = first.changes.graph.testCoverage.set.find((coverage) => coverage.kind === "module")!;
      expect(firstCoverage.requiredRuns).toHaveLength(2);
      firstCoverage.requiredRuns.reverse();
      const firstApplied = await e6Birth(fixture, first);
      await expectNoNewUpper(firstApplied);
      const firstState = await e4BirthSnapshot(fixture), firstCoverageStored = firstState.semantic.testCoverage.find((coverage) => coverage.test === root.test)!;
      expect(firstCoverageStored.requiredRuns.map((run) => run.id)).toEqual(firstCoverage.requiredRuns.map((run) => run.id).sort());
      expectAcceptedTddBirth(fixture, first, accepted, firstState, firstApplied.applied);
      expect(firstCoverageStored).toMatchObject({
        subjects: [root.responsibility, root.root + ":beta"].sort(), childTests: [alpha.test, beta.test].sort(),
      });
      const second = await e4TestBirthPlan(fixture, 0, 2), secondCoverage = second.changes.graph.testCoverage.set.find((coverage) => coverage.kind === "module")!;
      expect(secondCoverage.testTdds).toHaveLength(2); expect(secondCoverage.requiredRuns).toHaveLength(3);
      secondCoverage.testTdds.reverse(); secondCoverage.requiredRuns.reverse();
      await expectNoNewUpper(await e6Birth(fixture, second));
      const alphaTest = await e7TestBirthPlan(fixture, 1); await expectNoNewUpper(await e6Birth(fixture, alphaTest));
      const betaTest = await e7TestBirthPlan(fixture, 2); await expectNoNewUpper(await e6Birth(fixture, betaTest));
      const implementation = await e4ImplementationBirthPlan({ ...fixture, modules: [alpha] });
      await expectNoNewUpper(await e6Birth(fixture, implementation));
      const betaImplementation = await e6AdditionalImplementation({ ...fixture, modules: [beta] }, 3);
      await expectNoNewUpper(await e6Birth(fixture, betaImplementation));
      const pending = await c21Impacts(fixture);
      expect([...new Set(pending.map(({ file }) => file))].sort()).toEqual([alphaTest.file, betaTest.file].sort());
      await e4AcceptUnchangedFiles(fixture, [first, second, alphaTest, betaTest, implementation, betaImplementation]);
      expect(await c21Impacts(fixture)).toEqual([]);
      expect(e2Data(await e6Confirm(fixture, { project: fixture.project, layer: "tdd" }), "E9 real complete TDD confirmation without upper reopen").phase).toBe("tdd-confirm");
      expect((await e4BirthSnapshot(fixture)).history!.batches.slice(0, oldHistory.length)).toEqual(oldHistory);
      expect(e2ReadLedger(fixture).epochs.fsd).toBe(acceptedEpochs.fsd);
      const final = await e4BirthSnapshot(fixture);
      expect(final.semantic.documents.filter((document) => document.file.startsWith("fsd/"))).toEqual(acceptedFsdDocuments);
      expect(final.semantic.continuation?.origins ?? []).toEqual([]);
    });
  });
});

// v0.28 uses the existing lifecycle and evidence owners for every accepted fixture.
async function v028Current(fixture: E2Fixture): Promise<Specs.MutationSnapshot> {
  return e2Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: fixture.version } }), "v028 complete current facts");
}

async function v028ReviewLedger(fixture: E2Fixture) {
  return e2Data(await readRecords({ project: fixture.project, version: fixture.version, kind: "review" }),
    "v028 actual review ledger");
}

async function v028ExpectValidReview(fixture: E2Fixture, expected: Awaited<ReturnType<typeof v028ReviewLedger>>,
  original: InterfaceReviewContext): Promise<void> {
  const ledger = await v028ReviewLedger(fixture);
  expect(ledger).toEqual(expected);
  const existing = e2Data(await readInterfaceReviewRecords({ project: fixture.project, version: fixture.version }),
    "v028 decode original source-bound review").records;
  expect(e2Data(evaluateInterfaceReview({ context: original, existing }), "v028 evaluate retained review").status.state)
    .toBe("valid");
}

describe("unit_layer_intake | v028_finite_apply", () => {
  it("resolves complete analysis once and applies one indexed TDD proposal while preserving reviewed FSD and source guards", { timeout: 120_000 }, async () => {
    await e4WithBirthFixture(1, async (fixture) => {
      const module = fixture.modules[0]!;
      const moduleTest = await e4TestBirthPlan(fixture, 0);
      await e4ApplyBirth(fixture, moduleTest);
      const implementation = await e4ImplementationBirthPlan(fixture);
      let reviewed = await e2ReviewContext(fixture), ledger = await v028ReviewLedger(fixture);
      let fsd = fixture.acceptedFsd;
      const sources = vi.spyOn(discussionSources, "selectDiscussionSourceFiles");
      const proposals = vi.spyOn(specProposals, "proposeSpecChange");
      const contexts = vi.spyOn(interfaceReviews, "buildInterfaceReviewContext");
      try {
        const scope = implementation.scope;
        const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd",
          request: fixture.request, scope }), "v028 analyze real implementation TDD");
        expect(sources.mock.calls.filter(([input]) => input.scope.file === scope.file)).toHaveLength(1);
        expect(sources.mock.calls.find(([input]) => input.scope.file === scope.file)?.[0]).toMatchObject({ scope });
        expect(discussion.input.complete).toBe(true);
        expect(discussion.input.request).toBe(fixture.request);
        e25ExpectDiscussionSource(discussion, "current", fsd.semantic, E2_PRD_REQUIREMENT);
        e25ExpectDiscussionSource(discussion, "current", fsd.semantic, module.responsibility);
        const beforeBirth = treeSnapshot(fixture.root);
        const missingTest = structuredClone(implementation.changes);
        missingTest.decisions = missingTest.decisions.filter((decision) => decision.id !== implementation.test);
        sources.mockClear();
        const omitted = e2Failure(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
          contextToken: discussion.contextToken, changes: missingTest }), "SPEC_INVALID");
        expect(omitted.details?.effect ?? "none").toBe("none");
        expect(sources).not.toHaveBeenCalled();
        expect(contexts).not.toHaveBeenCalled();
        expect(treeSnapshot(fixture.root)).toEqual(beforeBirth);
        proposals.mockClear();
        const born = e2Data(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
          contextToken: discussion.contextToken, changes: implementation.changes }), "apply actual complete TDD birth");
        expect(proposals).toHaveBeenCalledTimes(1);
        const implementationPath = "project-docs/versions/" + fixture.version + "/" + implementation.file;
        expect(proposals.mock.calls[0]![0].before).toMatchObject({ projection: "indexed/1",
          physical: expect.arrayContaining([{ path: implementationPath, before: { state: "absent" } }]),
        });
        expect(contexts).not.toHaveBeenCalled();
        expect(born.changed).toEqual(expect.arrayContaining([implementation.root, implementation.test]));
        await e4AcceptUnchangedFiles(fixture, [moduleTest, implementation]);
        expect(await c21Impacts(fixture)).toEqual([]);
        const afterBirth = await v028Current(fixture);
        expect(afterBirth.semantic.edges).toContainEqual({ src: module.responsibility, dst: implementation.root, rel: "details" });
        expect(afterBirth.semantic.artifacts).toContainEqual({ owner: implementation.root, tdd: implementation.file, target: implementation.target });
        expect(afterBirth.semantic.chunks.find((chunk) => chunk.id === implementation.root)?.content)
          .toContain("实现与稳定失败恢复。");
        expect(afterBirth.semantic.testCoverage.find((entry) => entry.test === module.test)).toMatchObject({
          testTdds: [moduleTest.file], unitTargets: [implementation.test],
        });
        expect(afterBirth.semantic.testCoverage.find((entry) => entry.test === implementation.test)).toMatchObject({
          kind: "unit", subjects: [implementation.root], testTdds: [moduleTest.file],
          requiredRuns: [{ id: "birth_unit_engine", testTdd: moduleTest.file, scenario: null }],
        });
        expect(afterBirth.semantic.testCoverage.find((entry) => entry.test === moduleTest.test)).toMatchObject({
          kind: "unit", subjects: [moduleTest.root], testTdds: [moduleTest.file],
        });
        await e2ExpectFsdUnchanged(fixture, fsd.semantic);
        await v028ExpectValidReview(fixture, ledger, reviewed.context);

        await confirmChangedBirthDesign(fixture, 0, "给现有实现提供新的确认依据。");
        const before = await v028Current(fixture);
        fsd = before;
        reviewed = await e2ReviewContext(fixture);
        ledger = await v028ReviewLedger(fixture);
        sources.mockClear(); contexts.mockClear();
        const next = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request, scope }),
          "v028 analyze existing complete TDD");
        expect(sources.mock.calls.filter(([input]) => input.scope.file === scope.file)).toHaveLength(1);
        e25ExpectDiscussionSource(next, "current", before.semantic, implementation.root);
        e25ExpectDiscussionSource(next, "current", before.semantic, implementation.test);
        expect(next.input.requiredDecisions).toContain(implementation.root);
        const oldRoot = before.semantic.chunks.find((chunk) => chunk.id === implementation.root)!;
        const changes: Specs.ChangeSet = { graph: e2EmptyGraphDelta(),
          decisions: e2SparseDecisions({ discussion: next, snapshot: before.semantic,
            modifications: { [implementation.root]: `${oldRoot.content}\n保留全部原设计并细化错误分支。\n` } }) };
        const input: ApplyLayerDecisionInput = { project: fixture.project, layer: "tdd", request: fixture.request,
          contextToken: next.contextToken, changes };
        const original = treeSnapshot(fixture.root);
        sources.mockClear();
        proposals.mockClear();
        const wrongSource = structuredClone(input);
        const decision = wrongSource.changes.decisions[0]!;
        if (decision.action === "add") throw new Error("Existing TDD must have a real before source");
        decision.before.documentSha256 = "0".repeat(64);
        for (const [label, rejected, code] of [
          ["wrong complete document source", wrongSource, "STALE_INPUT"],
          ["wrong signed token", { ...input, contextToken: `${input.contextToken.slice(0, -1)}${input.contextToken.endsWith("a") ? "b" : "a"}` }, "CONTEXT_TOKEN_INVALID"],
          ["previous accepted token", { ...input, contextToken: discussion.contextToken }, "CONTEXT_TOKEN_STALE"],
        ] as const) {
          proposals.mockClear();
          const failure = e2Failure(await applyLayerDecision(rejected), code);
          expect(failure.details?.effect ?? "none", label).toBe("none");
          expect(proposals, label).not.toHaveBeenCalled();
          expect(sources, label).not.toHaveBeenCalled();
          expect(contexts, label).not.toHaveBeenCalled();
          expect(treeSnapshot(fixture.root), label).toEqual(original);
        }
        sources.mockClear();
        proposals.mockClear();
        const applied = e2Data(await applyLayerDecision(input), "apply the indexed source-bound TDD modification");
        expect(sources).not.toHaveBeenCalled();
        expect(proposals).toHaveBeenCalledTimes(1);
        const beforeDocument = before.semantic.documents.find((entry) => entry.file === implementation.file)!;
        expect(beforeDocument.chunks.map((range) => range.id)).toEqual([implementation.root, implementation.test]);
        expect(proposals.mock.calls[0]![0]).toMatchObject({
          before: { projection: "indexed/1", mutationRevision: before.revision,
            scope: { files: [implementation.file] }, documents: [beforeDocument] },
          changes,
          validation: { stage: "tdd", required: next.input.requiredDecisions },
        });
        // Vitest exposes only the last overload in mock.calls. The spy records both branches.
        const proposalBefore = proposals.mock.calls[0]![0].before as IndexedView | Specs.MutationSnapshot;
        if (!("projection" in proposalBefore) || proposalBefore.projection !== "indexed/1") {
          throw new Error("Expected indexed TDD proposal input");
        }
        expect(proposalBefore.origins).toEqual([{ file: implementation.file, path: implementationPath }]);
        expect(proposalBefore.physical).toContainEqual({ path: implementationPath, before: { state: "loaded",
          sha256: e2Sha256(Buffer.from(original[implementationPath.slice("project-docs/".length)]!, "base64")) } });
        expect(proposalBefore.physical.map(({ path: file }) => file)).not.toContain(
          "project-docs/versions/" + fixture.version + "/" + moduleTest.file);
        for (const name of ["specgraph", "chunks-index"]) {
          const file = ".meta/" + name + "-" + fixture.version + ".yaml";
          const bytes = original[file];
          const before = bytes === undefined ? { state: "absent" } : {
            state: "loaded", sha256: e2Sha256(Buffer.from(bytes, "base64")),
          };
          expect(proposalBefore.physical).toContainEqual({ path: "project-docs/" + file, before });
        }
        expect(contexts).not.toHaveBeenCalled();
        expect(applied.changed).toContain(implementation.root);
        expect(applied.retained).toEqual([]);
        const after = await v028Current(fixture);
        expect(after.semantic.chunks.find((chunk) => chunk.id === implementation.root)?.content)
          .toBe(`${oldRoot.content}\n保留全部原设计并细化错误分支。\n`);
        expect(after.semantic.chunks.find((chunk) => chunk.id === implementation.test)?.content)
          .toBe(before.semantic.chunks.find((chunk) => chunk.id === implementation.test)?.content);
        expect(after.semantic.edges).toEqual(before.semantic.edges);
        expect(after.semantic.artifacts).toEqual(before.semantic.artifacts);
        const afterDocument = after.semantic.documents.find((entry) => entry.file === implementation.file)!;
        expect(afterDocument.chunks.map((range) => range.id)).toEqual(beforeDocument.chunks.map((range) => range.id));
        const batch = expectAcceptedTddBatch(fixture, implementation.file, before, after, applied);
        expect(batch.changes.decisions).toEqual([
          { ...changes.decisions[0], placement: { file: implementation.file, after: null } },
        ]);
        await e2ExpectFsdUnchanged(fixture, fsd.semantic);
        await v028ExpectValidReview(fixture, ledger, reviewed.context);
        expect(contexts).not.toHaveBeenCalled();
      } finally { sources.mockRestore(); proposals.mockRestore(); contexts.mockRestore(); }
      const actual = await e2ReviewContext(fixture);
      expect(actual.context.targets).toEqual(reviewed.context.targets);
      expect(actual.context.request_fingerprint).toBe(reviewed.context.request_fingerprint);
      const reopened = e2Data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "v028 actual force-scope FSD reopen");
      expect(reopened.invalidated.evidenceIds).toEqual(expect.arrayContaining(ledger.activeIds));
      const invalidated = await v028ReviewLedger(fixture);
      expect(invalidated.activeIds).toEqual([]);
      expect(invalidated.records).toEqual(ledger.records);
    });
  });

  it("keeps valid review through real details and TEST binding changes and rejects replacing the original artifact binding", { timeout: 120_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    const reviewed = await e2ConfirmFsd(fixture), original = await v028ReviewLedger(fixture), fsd = await v028Current(fixture);
    const contexts = vi.spyOn(interfaceReviews, "buildInterfaceReviewContext");
    try {
      const scope: SpecScope = { kind: "tdd", file: E2_TDD_FILE, parent: E2_CHILD_TEST };
      const changes = e2FsdTestOnlyTddChanges();
      const moduleCoverage: Specs.TestCoverage = {
        test: E2_CHILD_TEST,
        kind: "module",
        subjects: [E2_CHILD_RESPONSIBILITY],
        testTdds: [E2_TDD_FILE],
        childTests: [],
        unitTargets: [],
        requiredRuns: [{ id: "module_e2_child_test", testTdd: E2_TDD_FILE, scenario: E2_TDD_TEST }],
      };
      changes.graph.testCoverage.set.push(moduleCoverage);
      const born = await e2ReviewAndApply({ fixture, layer: "tdd", scope, changes });
      expect(born.applied.changed).toEqual(expect.arrayContaining([E2_TDD_ROOT, E2_TDD_TEST]));
      let current = await v028Current(fixture);
      expect(current.semantic.edges).toContainEqual({ src: E2_CHILD_TEST, dst: E2_TDD_ROOT, rel: "details" });
      expect(current.semantic.artifacts).toContainEqual({ owner: E2_TDD_ROOT, tdd: E2_TDD_FILE, target: "tests/e2-module.test.ts" });
      expect(current.semantic.testCoverage.find((entry) => entry.test === E2_CHILD_TEST)).toEqual(moduleCoverage);
      expect(contexts).not.toHaveBeenCalled();
      await v028ExpectValidReview(fixture, original, reviewed.context);
      const coverage = current.semantic.testCoverage.find((entry) => entry.test === E2_TDD_TEST)!;
      expect(coverage.requiredRuns.map((run) => run.id)).toEqual(["quality_e2_module_test"]);
      const target = "tests/e2-module.test.ts", testPath = e2ProjectPath(fixture, target);
      const testContent = "// 完整现行测试依据。\nexport const currentTest = true;\n";
      fs.mkdirSync(path.dirname(testPath), { recursive: true });
      fs.writeFileSync(testPath, testContent, "utf8");
      const revise = () => reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request, scope });
      const apply = (discussion: Discussion, graph: Specs.GraphDelta) => applyLayerDecision({ project: fixture.project,
        layer: "tdd", request: fixture.request, contextToken: discussion.contextToken, changes: { graph, decisions: [] } });
      const providerTest = "[TDD]-e2_covered_implementation:TEST";
      const covered = await v029MigrationFilePlan(fixture, { root: "[TDD]-e2_covered_implementation",
        target: "src/e2-covered-implementation.ts", parent: E2_CHILD_RESPONSIBILITY, details: 2, moduleTest: E2_CHILD_TEST });
      await e4ApplyBirth(fixture, covered);
      const execution = e2Data(await revise(), "discuss actual execution binding change");
      expect(execution.input.upstreamChanges).toContainEqual(expect.objectContaining({ source: providerTest, targetChunks: [E2_TDD_ROOT] }));
      expect(execution.input.testArtifact).toEqual({ state: "loaded", target, content: testContent, sha256: e2Sha256(testContent) });
      const run = { id: "v028_quality_additional_run", testTdd: E2_TDD_FILE, scenario: E2_TDD_TEST };
      const graph = e2EmptyGraphDelta();
      graph.testCoverage.set.push({ ...structuredClone(coverage), requiredRuns: [...coverage.requiredRuns, run] });
      e2Data(await apply(execution, graph), "apply a legal graph-only TEST execution binding change");
      current = await v028Current(fixture);
      expect(current.semantic.testCoverage.find((entry) => entry.test === E2_TDD_TEST)?.requiredRuns)
        .toEqual([...coverage.requiredRuns, run]);
      expect(current.semantic.artifacts).toEqual(expect.arrayContaining([
        { owner: E2_TDD_ROOT, tdd: E2_TDD_FILE, target: "tests/e2-module.test.ts" },
      ]));
      const laterDesign = await v029MigrationFilePlan(fixture, { root: "[TDD]-e2_later_implementation",
        target: "src/e2-later-implementation.ts", parent: E2_CHILD_RESPONSIBILITY, details: 2, moduleTest: E2_CHILD_TEST });
      await e4ApplyBirth(fixture, laterDesign);
      const remapDiscussion = e2Data(await revise(), "discuss existing ownership with a new covered source");
      expect(remapDiscussion.input.requiredDecisions).toEqual([E2_TDD_ROOT]);
      expect(remapDiscussion.input.upstreamChanges).toContainEqual(expect.objectContaining({
        source: laterDesign.root, targetChunks: [E2_TDD_ROOT],
      }));
      const stable = treeSnapshot(fixture.root);
      const remap = e2EmptyGraphDelta();
      remap.artifactBindings.set.push({ owner: E2_TDD_ROOT, tdd: E2_TDD_FILE, target: "tests/e2-module-updated.test.ts" });
      const refused = e2Failure(await apply(remapDiscussion, remap), "MUTATION_CONFLICT");
      expect(refused.details?.effect ?? "none").toBe("none");
      expect(treeSnapshot(fixture.root)).toEqual(stable);
      await v028ExpectValidReview(fixture, original, reviewed.context);
      await e2ExpectFsdUnchanged(fixture, fsd.semantic);
      expect(contexts).not.toHaveBeenCalled();
    } finally { contexts.mockRestore(); }
    expect((await e2ReviewContext(fixture)).context.targets).toEqual(reviewed.context.targets);
  });
});

// v0.29 mirrors the reviewed F2 root/module/TEST shape with small real projects.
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

async function v029Birth(input: { fixture: E2Fixture; plan: E4BirthPlan; includeArtifactPaths?: string[];
}): Promise<Specs.MutationSnapshot> {
  const { fixture, plan } = input, before = await v028Current(fixture);
  const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request,
    scope: plan.scope, ...(input.includeArtifactPaths === undefined ? {} : { includeArtifactPaths: input.includeArtifactPaths }) }), "v029 complete real birth discussion");
  if (input.includeArtifactPaths !== undefined) {
    expect(discussion.input.artifactSources).toHaveLength(1);
    const source = discussion.input.artifactSources![0]!, bytes = fs.readFileSync(path.join(fixture.project.cwd, source.path));
    expect(source.path).toBe(input.includeArtifactPaths[0]);
    expect(source.sha256).toBe(e2Sha256(bytes));
    expect(source.byteLength).toBe(bytes.length);
    expect(Buffer.from(source.content, source.encoding)).toEqual(bytes);
    expect(source.originFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(source.hostCommit).toMatch(/^[0-9a-f]{40}$/);
  }
  const applied = e2Data(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
    contextToken: discussion.contextToken, changes: plan.changes,
    ...(input.includeArtifactPaths === undefined ? {} : { includeArtifactPaths: input.includeArtifactPaths }) }), "v029 actual multi-chunk birth");
  const after = await v028Current(fixture);
  expectAcceptedTddBirth(fixture, plan, before, after, applied);
  expect(after.semantic.documents.filter((entry) => entry.file !== plan.file))
    .toEqual(before.semantic.documents);
  await e2ExpectFsdUnchanged(fixture, before.semantic);
  const pending = await c21Impacts(fixture);
  expect(pending.filter((issue) => issue.chunk?.startsWith("[FSD]-"))).toEqual([]);
  expect(applied.pending.filter((issue) => issue.code === "IMPACT_PENDING" && issue.chunk?.startsWith("[FSD]-"))).toEqual([]);
  const oldImplementations = before.semantic.artifacts.filter((entry) => !entry.target.startsWith("tests/"))
    .flatMap((entry) => before.semantic.chunks.filter((chunk) => chunk.file === entry.tdd).map((chunk) => chunk.id));
  expect(applied.pending.filter((issue) => issue.code === "IMPACT_PENDING" && oldImplementations.includes(issue.chunk!))).toEqual([]);
  return after;
}

describe("unit_layer_intake | v029_multi_chunk_details", () => {
  it.each([2, 3, 7])("preserves all %i real details, first parent/leaf TEST and later TEST append through TDD confirmation", { timeout: 300_000 }, async (count) => {
    await e4WithBirthFixture(2, async (fixture) => {
      expect(fixture.acceptedFsd.semantic.continuation).toBeUndefined();
      const first = v029MultipleDetails(await e4TestBirthPlan(fixture, 0), 3);
      await v029Birth({ fixture, plan: first });
      const leaf = v029MultipleDetails(await e4TestBirthPlan(fixture, 1), 3);
      await v029Birth({ fixture, plan: leaf });
      const implementation = v029MultipleDetails(await e4ImplementationBirthPlan(fixture), count);
      const withImplementation = await v029Birth({ fixture, plan: implementation });
      const module = fixture.modules[1]!, oldCoverage = withImplementation.semantic.testCoverage.find((entry) => entry.test === module.test)!;
      expect(oldCoverage.unitTargets).toEqual([implementation.test]);
      const appended = v029MultipleDetails(await e4TestBirthPlan(fixture, 1, 2), 3);
      const after = await v029Birth({ fixture, plan: appended });
      const coverage = after.semantic.testCoverage.find((entry) => entry.test === module.test)!;
      expect(coverage.subjects).toEqual(oldCoverage.subjects);
      expect(coverage.childTests).toEqual(oldCoverage.childTests);
      expect(coverage.unitTargets).toEqual(oldCoverage.unitTargets);
      expect(coverage.testTdds).toEqual([...oldCoverage.testTdds, appended.file].sort());
      expect(coverage.requiredRuns).toEqual(expect.arrayContaining(oldCoverage.requiredRuns));
      expect(coverage.requiredRuns).toHaveLength(oldCoverage.requiredRuns.length + 1);
      expect(after.semantic.testCoverage.find((entry) => entry.test === appended.test)?.requiredRuns[0]?.scenario).toBeNull();
      expect(coverage.requiredRuns.find((run) => run.testTdd === appended.file)?.scenario).toBe(appended.test);
      expect(await c21Impacts(fixture)).toContainEqual(expect.objectContaining({ file: leaf.file,
        message: expect.stringContaining(implementation.root) }));
      await e4AcceptUnchangedFiles(fixture, [first, leaf, implementation, appended]);
      expect(await c21Impacts(fixture)).toEqual([]);
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "v029 real complete multi-details confirmation").phase).toBe("tdd-confirm");
      const confirmed = await v028Current(fixture);
      expect(confirmed.semantic.documents).toEqual(after.semantic.documents);
      expect(confirmed.semantic.edges).toEqual(after.semantic.edges);
      expect(confirmed.semantic.testCoverage).toEqual(after.semantic.testCoverage);
      expect(e2ReadLedger(fixture).epochs).toMatchObject({ prd: fixture.acceptedEpochs.prd, fsd: fixture.acceptedEpochs.fsd });
      await e2ExpectFsdUnchanged(fixture, fixture.acceptedFsd.semantic);
    });
  });

  it("rejects foreign ownership and missing birth facts before accepting a seven-edge append", { timeout: 300_000 }, async () => {
    await e4WithBirthFixture(2, async (fixture) => {
      const plans = await e4CompleteBirths(fixture);
      const valid = v029MultipleDetails(await e4TestBirthPlan(fixture, 1, 2), 7);
      for (const fault of ["foreign FSD", "ghost endpoint", "missing root", "missing TEST", "missing artifact", "old run removed"] as const) {
        const plan = structuredClone(valid);
        if (fault === "foreign FSD") plan.changes.graph.add[1]!.src = fixture.modules[0]!.test;
        else if (fault === "ghost endpoint") plan.changes.graph.add[1]!.dst = `${plan.root}:absent`;
        else if (fault === "missing artifact") plan.changes.graph.artifactBindings.set = [];
        else if (fault === "old run removed") plan.changes.graph.testCoverage.set.find((entry) => entry.kind === "module")!.requiredRuns.shift();
        else {
          const id = fault === "missing root" ? plan.root : plan.test;
          plan.changes.decisions = plan.changes.decisions.filter((entry) => entry.id !== id);
          plan.changes.graph.nodes.set = plan.changes.graph.nodes.set.filter((entry) => entry.id !== id);
        }
        await e4RejectBirth(fixture, plan, fault);
      }
      const before = await v028Current(fixture), leaf = plans[1]!, graph = e2EmptyGraphDelta();
      const unit = before.semantic.testCoverage.find((entry) => entry.test === leaf.test)!;
      const coverage = { ...unit, subjects: [...unit.subjects, fixture.modules[1]!.test].sort() };
      graph.testCoverage.set.push(coverage);
      const changed = await e2ReviewAndApply({ fixture, layer: "tdd", scope: leaf.scope, changes: { graph, decisions: [] } });
      expect(changed.applied.pending.filter(({ code }) => code === "IMPACT_PENDING")).toEqual([]);
      const after = await v029Birth({ fixture, plan: valid });
      expect(after.semantic.testCoverage.find((entry) => entry.test === leaf.test)).toEqual(coverage);
      await e4AcceptUnchangedFiles(fixture, [...plans, valid]);
      expect(await c21Impacts(fixture)).toEqual([]);
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm the seven-edge append").phase).toBe("tdd-confirm");
    });
  });
});

async function v029MigrationFilePlan(fixture: E2Fixture, input: {
  root: string; target: string; parent: string; testFile?: boolean; details: number; moduleTest?: string;
}): Promise<E4BirthPlan> {
  const current = await v028Current(fixture), root = input.root, test = `${root}:TEST`, file = `tdd/${root}.md`;
  const graph = e2EmptyGraphDelta();
  const moduleTest = input.moduleTest ?? E2_FSD_TEST;
  const previous = current.semantic.testCoverage.find((entry) => entry.test === moduleTest);
  graph.artifactBindings.set.push({ owner: root, tdd: file, target: input.target });
  if (input.testFile === true) {
    graph.testCoverage.set.push({ test: E2_FSD_TEST, kind: "module", subjects: previous?.subjects ?? [E2_FSD_RESPONSIBILITY, E2_MIGRATION_SECONDARY],
      childTests: previous?.childTests ?? [], unitTargets: previous?.unitTargets ?? [],
      testTdds: [...(previous?.testTdds ?? []), file], requiredRuns: [...(previous?.requiredRuns ?? []),
        { id: `module_${root.slice(6)}`, testTdd: file, scenario: test }] });
    graph.testCoverage.set.push({ test, kind: "unit", subjects: [root], testTdds: [file], childTests: [], unitTargets: [],
      requiredRuns: [{ id: `quality_${root.slice(6)}`, testTdd: file, scenario: null }] });
  } else {
    if (previous === undefined) throw new Error("The real module TEST must precede its implementation fixture");
    graph.testCoverage.set.push({ ...structuredClone(previous), unitTargets: [...previous.unitTargets, test] },
      { test, kind: "unit", subjects: [root], testTdds: [previous.testTdds[0]!], childTests: [], unitTargets: [],
        requiredRuns: [{ id: `unit_${root.slice(6)}`, testTdd: previous.testTdds[0]!, scenario: null }] });
  }
  const plan: E4BirthPlan = { root, test, file, target: input.target,
    scope: { kind: "tdd", file, parent: input.parent }, changes: { graph, decisions: [
      e2AddDecision(root, file, e2TddChunk(root, "完整现行文件设计", `target_file: ${input.target}\n从真实旧文件、需求和模块契约形成完整现行设计。`), null, "先建立完整当前文件设计，旧来源独立处置"),
      e2AddDecision(test, file, e2TddChunk(test, "现行文件TEST", "保留全部旧行为，验证成功、非法输入、来源与失败边界。"), root, "建立当前唯一文件的真实单元判据"),
    ] } };
  return v029MultipleDetails(plan, input.details);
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

async function v029MigrationReplace(fixture: E2Fixture, plan: E4BirthPlan, expectedRemaining: string[],
  testSource?: { id: string; path: string }): Promise<void> {
  const sourceId = testSource?.id ?? plan.root;
  const targetOwner = testSource === undefined ? plan.root : plan.test;
  const targetPath = testSource?.path ?? plan.target;
  const before = await v028Current(fixture), original = structuredClone(before.semantic.migration!);
  const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request,
    scope: plan.scope, includeChunks: [sourceId] }), "v029 exact immutable old TDD identity discussion");
  const source = original.sourceChunks.find((chunk) => chunk.id === sourceId)!;
  expect(source).toBeDefined();
  expect(discussion.input.items.some((item) => item.view === "before" && e2ItemCovers(item, sourceId) &&
    (item.projection === "document" ? item.content === original.sourceDocuments.find((document) => document.file === source.file)!.content : item.content === source.content))).toBe(true);
  e25ExpectDiscussionSource(discussion, "current", before.semantic, targetOwner);
  const artifact = original.artifacts.find((entry) => entry.path === targetPath)!;
  expect(artifact.owner).toBe(sourceId);
  const input: ApplyLayerDecisionInput = { project: fixture.project, layer: "tdd", request: fixture.request,
    contextToken: discussion.contextToken, includeChunks: [sourceId], changes: { graph: e2EmptyGraphDelta(),
      decisions: [],
      migration: { protocol: "spec-migration/1", chunks: [e2MigrationDisposition(discussion, sourceId, [targetOwner])],
        artifacts: [{ source_path: targetPath, before_sha256: artifact.sha256, action: "reuse", target_owner_chunk: targetOwner,
          reason: "复用真实已跟踪制品，按当前模块TEST独立验收，不重建当前设计" }], auxiliary_files: [] },
    } };
  const stable = treeSnapshot(fixture.root);
  const wrongHash = structuredClone(input);
  wrongHash.changes.migration!.chunks[0]!.before_hash = "0".repeat(64);
  e2Failure(await applyLayerDecision(wrongHash), "STALE_INPUT");
  expect(treeSnapshot(fixture.root)).toEqual(stable);
  const wrongTarget = structuredClone(input);
  wrongTarget.changes.migration!.chunks[0]!.target_ids = [`${plan.root}:missing`];
  e2Failure(await applyLayerDecision(wrongTarget), "MIGRATION_INCOMPLETE");
  expect(treeSnapshot(fixture.root)).toEqual(stable);
  const applied = e2Data(await applyLayerDecision(input), "v029 exact implementation or TEST source replacement");
  const after = await v028Current(fixture);
  expect(after.semantic.documents).toEqual(before.semantic.documents);
  expect(after.semantic.chunks).toEqual(before.semantic.chunks);
  expect(after.semantic.edges).toEqual(before.semantic.edges);
  expect(after.semantic.artifacts).toEqual(before.semantic.artifacts);
  expect(after.semantic.testCoverage).toEqual(before.semantic.testCoverage);
  expect(after.semantic.interfaceExports).toEqual(before.semantic.interfaceExports);
  expect(after.semantic.dependencyUses).toEqual(before.semantic.dependencyUses);
  expect(after.semantic.migration?.sourceChunks).toEqual(original.sourceChunks);
  expect(after.semantic.migration?.sourceDocuments).toEqual(original.sourceDocuments);
  expect(after.semantic.migration?.sourceEdges).toEqual(original.sourceEdges);
  expect(after.semantic.migration?.dispositions.chunks.filter((entry) => entry.source_id === sourceId))
    .toEqual([expect.objectContaining({ action: "replace", before_hash: source.source.sha256, target_ids: [targetOwner] })]);
  expect(after.semantic.migration?.dispositions.artifacts.filter((entry) => entry.source_path === targetPath))
    .toEqual(input.changes.migration!.artifacts);
  const state = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "v029 remaining explicit migration source obligations");
  expect(state.migration?.pendingSourceIds.sort()).toEqual([...expectedRemaining].sort());
  expect(applied.pending.filter((issue) => issue.code === "IMPACT_PENDING" && issue.chunk?.startsWith("[FSD]-"))).toEqual([]);
  const implementations = before.semantic.artifacts.filter((entry) => !entry.target.startsWith("tests/"))
    .flatMap(({ owner }) => before.semantic.chunks.filter((chunk) => chunk.id === owner || chunk.containingChunk === owner)
      .map(({ id }) => id));
  expect(applied.pending.filter((issue) => issue.code === "IMPACT_PENDING" && implementations.includes(issue.chunk!))).toEqual([]);
  const recorded = after.history?.batches.at(-1)?.changes;
  expect(recorded?.decisions).toEqual([]);
  expect(recorded?.migration?.chunks).toEqual(input.changes.migration!.chunks);
  expect(fs.readFileSync(path.join(fixture.project.cwd, targetPath))).toEqual(Buffer.from(
    targetPath.startsWith("tests/") ? "export const originalModuleTest = true;\n" : targetPath.includes("provider") ? "export const originalProvider = true;\n" : "export const originalEngine = true;\n"));
}

describe("unit_layer_intake | v029_real_migration_shapes", () => {
  it("preserves shared dependencies, exact old implementation/TEST identities and two selected unowned configurations through real TDD confirmation", { timeout: 600_000 }, async () => {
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
    await v048MigratedBirth(fixture, engine);
    const providerPlan = await v048MigrationFilePlan(fixture, providerRoot, E2_MIGRATION_SECONDARY, "src/v029-provider.ts", 2);
    await v048MigratedBirth(fixture, providerPlan);
    const beforeReplacement = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "v029 same-ID births retain all old source obligations");
    expect(beforeReplacement.migration?.pendingSourceIds.sort()).toEqual([...allOldTdds].sort());
    const currentCoverage = (await v028Current(fixture)).semantic.testCoverage.find((entry) => entry.test === E2_FSD_TEST)!;
    expect(currentCoverage.unitTargets.sort()).toEqual([engine.test, providerPlan.test].sort());
    expect(currentCoverage.testTdds).toEqual([]);
    expect(currentCoverage.requiredRuns).toEqual(expectedModuleRuns);
    await v029MigrationReplace(fixture, engine, [engineRoot, providerRoot], oldTest);
    await v029MigrationReplace(fixture, engine, [providerRoot]);
    await v029MigrationReplace(fixture, providerPlan, []);

    const plans = [engine, providerPlan], selectedBytes = new Map(["tsconfig.json", "vitest.config.ts"].map((file) =>
      [file, fs.readFileSync(path.join(fixture.project.cwd, file))]));
    for (const [index, target] of ["tsconfig.json", "vitest.config.ts"].entries()) {
      const plan = await v048MigrationFilePlan(fixture, `[TDD]-v029_${index === 0 ? "typescript" : "vitest"}_config`,
        E2_FSD_RESPONSIBILITY, target, index === 0 ? 2 : 3);
      const source = (await v028Current(fixture)).semantic.migration!.artifacts.find((entry) => entry.path === target)!;
      plan.changes.migration = { protocol: "spec-migration/1", chunks: [], auxiliary_files: [], artifacts: [{ source_path: target,
        before_sha256: source.sha256, action: "reuse", target_owner_chunk: plan.root, reason: "根据首次完整文件来源显式纳管现有配置，保留原字节" }] };
      const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request,
        scope: plan.scope, includeArtifactPaths: [target] }), "v029 first unowned configuration source choice");
      expect(discussion.input.artifactSources?.map((entry) => entry.path)).toEqual([target]);
      const input: ApplyLayerDecisionInput = { project: fixture.project, layer: "tdd", request: fixture.request,
        contextToken: discussion.contextToken, includeArtifactPaths: [target], changes: plan.changes };
      const stable = treeSnapshot(fixture.root), missing = structuredClone(input);
      missing.changes.migration!.artifacts = [];
      e2Failure(await applyLayerDecision(missing), "MIGRATION_INCOMPLETE");
      expect(treeSnapshot(fixture.root)).toEqual(stable);
      const bad = structuredClone(input); bad.changes.migration!.artifacts[0]!.before_sha256 = "0".repeat(64);
      e2Failure(await applyLayerDecision(bad), "STALE_INPUT");
      expect(treeSnapshot(fixture.root)).toEqual(stable);
      await v048MigratedBirth(fixture, plan, [target]);
      expect(fs.readFileSync(path.join(fixture.project.cwd, target))).toEqual(selectedBytes.get(target));
      plans.push(plan);
    }
    const final = await v028Current(fixture), module = final.semantic.testCoverage.find((entry) => entry.test === E2_FSD_TEST)!;
    expect(module.subjects).toEqual(currentCoverage.subjects);
    expect(module.childTests).toEqual(currentCoverage.childTests);
    expect(module.unitTargets).toEqual(plans.map(({ test }) => test).sort());
    expect(module.requiredRuns).toEqual(currentCoverage.requiredRuns);
    expect(module.testTdds).toEqual([]);
    expect(final.semantic.artifacts).toContainEqual({ owner: engine.test, target: oldTest.path });
    expect(final.semantic.migration?.dispositions.artifacts).toContainEqual(expect.objectContaining({
      source_path: oldTest.path, target_owner_chunk: engine.test, action: "reuse",
    }));
    expect(e2MigrationHashEvidence(final.semantic.migration!.sourceChunks, final.semantic.migration!.sourceDocuments)).toEqual(sourceHashes);
    expect(final.semantic.migration?.sourceEdges).toEqual(original.sourceEdges);
    for (const plan of plans) await c21DecideFile({ fixture, layer: "tdd", scope: plan.scope,
      ...(selectedBytes.has(plan.target) ? { includeArtifactPaths: [plan.target] } : {}) });
    expect(await c21Impacts(fixture)).toEqual([]);
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "v029 real migration, reuse and unowned configuration TDD confirmation").phase).toBe("tdd-confirm");
    await e2ExpectFsdUnchanged(fixture, upper.semantic);
    expect(e2ReadLedger(fixture).epochs).toMatchObject({ prd: epochs.prd, fsd: epochs.fsd });
    const confirmed = await v028Current(fixture);
    expect(confirmed.semantic.documents).toEqual(final.semantic.documents);
    expect(confirmed.semantic.edges).toEqual(final.semantic.edges);
    expect(confirmed.semantic.testCoverage).toEqual(final.semantic.testCoverage);
    expect(confirmed.semantic.migration?.sourceChunks).toEqual(original.sourceChunks);
    expect(confirmed.semantic.migration?.sourceDocuments).toEqual(original.sourceDocuments);
    for (const [file, bytes] of selectedBytes) expect(fs.readFileSync(path.join(fixture.project.cwd, file))).toEqual(bytes);
  });
});
