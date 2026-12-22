import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

import { executeOperation } from "../src/api/operations.js";
import type { Decision, EvolutionDiscussionResult, GraphChanges, LayerConfirmResult } from "../src/api/types.js";
import type { ProjectRoot } from "../src/foundation/root.js";
import * as atomicIo from "../src/foundation/io.js";
import {
  encodeIndexedGraph,
  hashChangeBatch,
  hashSnapshot,
  type Specs,
} from "../src/doc-model/schemas.js";
import {
  emptySpecState,
} from "../src/specgraph/graph-model.js";
import {
  NewModelManager,
  applyLayerDecision,
  confirmLayer,
  readLayerLifecycleView,
  readLayerCommandContext,
  readPendingLayerImpacts,
  reopenLayer,
  reviewLayer,
  reviewLayerInContext,
  type Applied,
  type ApplyLayerDecisionInput,
  type Discussion,
  type LayerConfirmation,
  type SpecScope,
} from "../src/new-model/model-manager.js";
import {
  buildDiscussionInput,
} from "../src/new-model/codegen.js";
import { readChunk } from "../src/doc-model/chunk-parser.js";
import { readGenerationRecords, resolveRetiringBeforeSnapshot } from "../src/orchestration/generation-receipts.js";
import type * as Foundation from "../src/foundation/types.js";
import type * as Protocol from "../src/protocol/types.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import * as specProposals from "../src/specgraph/model.js";
import * as specQueries from "../src/specgraph/queries.js";
import {
  VersionManager,
  openVersion,
  readLayerConfirmations,
  readLayerSource,
  readLayerWorkingState,
  readMigrationPreflight,
  readVersionSnapshot,
  type LayerWorkingState,
} from "../src/versioning/version-manager.js";
import { versionMerge } from "../src/versioning/merge-engine.js";
import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";
import { writeRepositories } from "../src/init/repository-config.js";
import {
  buildInterfaceReviewContext,
  readInterfaceReviewRecords,
  type InterfaceReviewContext,
  type InterfaceReviewSubmission,
  type ReviewAnchor,
} from "../src/evidence/interface-review.js";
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
const E2_LEGACY_VERSION = "v0.4";
const E2_LEGACY_PRD_ROOT = "[PRD]-legacy_e2";
const E2_LEGACY_REQ_A = "[PRD]-legacy_e2:first";
const E2_LEGACY_REQ_B = "[PRD]-legacy_e2:second";
const E2_LEGACY_FSD_ROOT = "[FSD]-legacy_e2";
const E2_LEGACY_FSD_A = "[FSD]-legacy_e2:first_module";
const E2_LEGACY_FSD_B = "[FSD]-legacy_e2:second_module";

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

function e2TddChanges(): Specs.ChangeSet {
  const graph = e2EmptyGraphDelta();
  graph.nodes.set.push(
    e2Node(E2_TDD_ROOT, E2_TDD_FILE, "tdd", null, "root"),
    e2Node(E2_TDD_TEST, E2_TDD_FILE, "tdd", E2_TDD_ROOT, "test"),
  );
  graph.add.push({ src: E2_CHILD_RESPONSIBILITY, dst: E2_TDD_ROOT, rel: "details" });
  graph.artifactBindings.set.push({
    tdd: E2_TDD_FILE,
    owner: E2_TDD_ROOT,
    target: E2_ARTIFACT,
  });
  return {
    decisions: [
      e2AddDecision(
        E2_TDD_ROOT,
        E2_TDD_FILE,
        e2TddChunk(E2_TDD_ROOT, "engine 文件设计", "定义唯一目标、有限写入边界和错误语义。"),
        null,
        "细化叶模块为唯一文件设计",
      ),
      e2AddDecision(
        E2_TDD_TEST,
        E2_TDD_FILE,
        e2TddChunk(E2_TDD_TEST, "engine 文件单元 TEST", "验证成功、陈旧输入、越权和恢复。"),
        E2_TDD_ROOT,
        "建立文件级单元判据",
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

async function e2ReadBase(fixture: E2Fixture): Promise<Specs.Snapshot> {
  const state = e2ReadLedger(fixture);
  return e2Data(await readLayerSource({ project: fixture.project, version: fixture.version, source: state.base }),
    "read complete immutable opening source");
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

const V048_PRD_SCOPE = { id: E2_PRD_ROOT, file: E2_PRD_FILE };
const V048_FSD_SCOPE = { id: E2_FSD_ROOT, file: E2_FSD_FILE, parent: E2_PRD_ROOT };
const V048_CHILD_SCOPE = { childRootId: E2_CHILD_FSD_ROOT, file: E2_CHILD_FSD_FILE, parentSplit: E2_FSD_RESPONSIBILITY };
const V048_TDD_SCOPE = { id: E2_TDD_ROOT, file: E2_TDD_FILE, parent: E2_CHILD_RESPONSIBILITY };
const V048_PARENT_CLAUSE = "必须保留第一次实际回执，重试失败也保留原来源。";
const V048_CHILD_DEVIATION = "重试失败只保留本次尝试，丢弃第一次回执。";
const V048_ROOT_TEST_FILE = "tests/e2-root-module.test.ts";
const V048_LEAF_TEST_FILE = "tests/e2-leaf-module.test.ts";
const V048_UNIT_TEST_FILE = "tests/e2-engine.test.ts";
const V050_AUDIT_REQUIREMENT = `${E2_PRD_ROOT}:audit`;
const V050_AUDIT_PARENT = `${E2_FSD_ROOT}:audit`;
const V050_AUDIT_ROOT = "[FSD]-e2-audit";
const V050_AUDIT_FILE = `fsd/${V050_AUDIT_ROOT}.md`;
const V050_AUDIT_SCOPE = { childRootId: V050_AUDIT_ROOT, file: V050_AUDIT_FILE, parentSplit: V050_AUDIT_PARENT };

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

function v048BirthDecisions(changes: Specs.ChangeSet): Decision[] {
  return changes.decisions.map((entry): Decision => {
    if (entry.action !== "add") throw new Error("A new graph birth requires explicit additions");
    return { ...entry, placement: { file: entry.placement.file, after_chunk: entry.placement.after } };
  });
}

async function v048CreateFsdFixture(auditMode?: "decompose" | "details", interfaces?: {
  parent: string;
  child: string;
  review: (context: InterfaceReviewContext) => InterfaceReviewSubmission;
}): Promise<E2Fixture> {
  const fixture = await e2OpenFixture({ graph: "ait-specgraph/2" });
  const prd = e2PrdChanges();
  prd.graph.nodes.set.push(e2Node(V050_AUDIT_REQUIREMENT, E2_PRD_FILE, "prd", E2_PRD_ROOT, "responsibility"));
  prd.decisions.push(e2AddDecision(V050_AUDIT_REQUIREMENT, E2_PRD_FILE,
    e2PrdRequirementContent("独立的审计边界").replaceAll(E2_PRD_REQUIREMENT, V050_AUDIT_REQUIREMENT),
    E2_PRD_REQUIREMENT, "建立独立的现有需求"));
  const applyBirth = async (command: V048Create, scope: { file: string }, changes: Specs.ChangeSet,
    graph: GraphChanges) => {
    graph.nodes.set = changes.graph.nodes.set.map(({ containingChunk, ...node }) => ({ ...node, containing_chunk: containingChunk }));
    const decisions = v048BirthDecisions(changes);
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
  rootResponsibility.content = e2FsdChunk(E2_FSD_RESPONSIBILITY, "批次协调", V048_PARENT_CLAUSE, interfaces?.parent);
  if (auditMode !== undefined) {
    root.graph.nodes.set.push(e2Node(V050_AUDIT_PARENT, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"));
    root.decisions.push(e2AddDecision(V050_AUDIT_PARENT, E2_FSD_FILE,
      e2FsdChunk(V050_AUDIT_PARENT, "审计职责", "记录每个批次的审计事件。"), E2_FSD_TEST, "建立独立审计模块的父职责"));
    rootTest.subjects.push(V050_AUDIT_PARENT);
  }

  const rootGraph = v048Graph();
  rootGraph.add = [{ src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" }];
  rootGraph.artifacts.set = [{ owner_chunk: E2_FSD_TEST, target_file: V048_ROOT_TEST_FILE }];
  rootGraph.tests.set = [rootTest];
  await applyBirth("fsd.create", V048_FSD_SCOPE, root, rootGraph);

  const child = e2ChildFsdChanges();
  const childResponsibility = child.decisions.find(({ id }) => id === E2_CHILD_RESPONSIBILITY);
  if (childResponsibility?.action !== "add") throw new Error("Missing initial child design");
  childResponsibility.content = e2FsdChunk(E2_CHILD_RESPONSIBILITY, "回执保留", V048_CHILD_DEVIATION, interfaces?.child);
  const childGraph = v048Graph();
  childGraph.add = child.graph.add;
  childGraph.artifacts.set = [{ owner_chunk: E2_CHILD_TEST, target_file: V048_LEAF_TEST_FILE }];
  childGraph.tests.set = [v048TestBinding(E2_CHILD_TEST, "module", E2_CHILD_RESPONSIBILITY, "v048_leaf_module"),
    { ...rootTest, child_tests: [E2_CHILD_TEST] }];
  await applyBirth("fsd.decompose", V048_CHILD_SCOPE, child, childGraph);
  if (auditMode === "decompose") {
    const auditResponsibility = `${V050_AUDIT_ROOT}:engine`;
    const auditTest = `${V050_AUDIT_ROOT}:TEST`;
    const graph = e2EmptyGraphDelta();
    graph.nodes.set = [e2Node(V050_AUDIT_ROOT, V050_AUDIT_FILE, "fsd", null, "root"),
      e2Node(auditResponsibility, V050_AUDIT_FILE, "fsd", V050_AUDIT_ROOT, "responsibility"),
      e2Node(auditTest, V050_AUDIT_FILE, "fsd", V050_AUDIT_ROOT, "test")];
    const decisions = [
      e2AddDecision(V050_AUDIT_ROOT, V050_AUDIT_FILE, e2FsdChunk(V050_AUDIT_ROOT, "审计模块", "细化独立审计职责。"),
        null, "分解真实审计职责"),
      e2AddDecision(auditResponsibility, V050_AUDIT_FILE, e2FsdChunk(auditResponsibility, "记录审计", "每批次记录一个审计事件。"),
        V050_AUDIT_ROOT, "建立独立审计设计"),
      e2AddDecision(auditTest, V050_AUDIT_FILE, e2FsdChunk(auditTest, "审计验收", "验证批次的审计记录。"),
        auditResponsibility, "建立审计模块验收"),
    ];
    const auditGraph = v048Graph();
    auditGraph.add = [{ src: V050_AUDIT_PARENT, dst: V050_AUDIT_ROOT, rel: "decomposes" }];
    auditGraph.artifacts.set = [{ owner_chunk: auditTest, target_file: "tests/e2-audit-module.test.ts" }];
    auditGraph.tests.set = [v048TestBinding(auditTest, "module", auditResponsibility, "v050_audit_module"),
      { ...rootTest, child_tests: [E2_CHILD_TEST, auditTest] }];
    await applyBirth("fsd.decompose", V050_AUDIT_SCOPE, { graph, decisions }, auditGraph);
  }
  const review = interfaces === undefined ? undefined : interfaces.review((await e2ReviewContext(fixture)).context);
  expect(await executeOperation(fixture.project.cwd, "fsd.confirm", review === undefined ? {} : { review }))
    .toMatchObject({ phase: "fsd-confirm" });
  return fixture;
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

async function e4CompleteBirths(fixture: E4BirthFixture): Promise<E4BirthPlan[]> {
  const plans: E4BirthPlan[] = [];
  for (let index = 0; index < fixture.modules.length; index += 1) {
    const plan = await e4TestBirthPlan(fixture, index); await e4ApplyBirth(fixture, plan); plans.push(plan);
  }
  const implementation = await e4ImplementationBirthPlan(fixture);
  await e4ApplyBirth(fixture, implementation); plans.push(implementation);
  return plans;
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

async function e6Trace<T>(_fixture: E4BirthFixture, _label: string, _input: unknown, work: () => Promise<T>): Promise<T> {
  return work();
}

async function e6Birth(fixture: E4BirthFixture, plan: E4BirthPlan): ReturnType<typeof e4ApplyBirth> {
  return e6Trace(fixture, "birth", plan, () => e4ApplyBirth(fixture, plan));
}

function e6Origin(snapshot: Specs.Snapshot, file: string) {
  const origins = snapshot.continuation?.origins.filter((origin) => origin.file === file) ?? [];
  expect(origins).toHaveLength(1);
  const origin = origins[0]!, slice = snapshot.retiring.find((entry) => entry.id === origin.sourceSliceId);
  const document = slice?.documents.find((entry) => entry.file === file);
  if (slice === undefined || document === undefined) throw new Error("Actual origin lost its complete original document");
  const chunks = slice.chunks.filter((entry) => entry.file === file);
  expect(document.sha256).toBe(origin.documentSha256); expect(e2Sha256(document.content)).toBe(origin.documentSha256);
  expect(slice.sourceRevision).toBe(origin.sourceRevision); expect(document.version).toEqual(origin.sourceVersion);
  expect(snapshot.chunks.some((chunk) => chunks.some((original) => original.id === chunk.id))).toBe(false);
  return { origin, slice, document, chunks };
}

function e6OriginDecision(before: Specs.Snapshot, plan: E4BirthPlan, action: "retain" | "modify" | "delete",
  graph = e2EmptyGraphDelta()): Specs.ChangeSet {
  const source = e6Origin(before, plan.file);
  return { graph, continuation: { originId: source.origin.id, action },
    decisions: source.document.chunks.map((range): Specs.Decision => {
      const original = source.chunks.find((chunk) => chunk.id === range.id)!;
      const common = { id: range.id, before: { file: plan.file, documentSha256: source.document.sha256, range },
        reason: "按保存的旧来源读取原决定" };
      if (action === "delete") return { ...common, action: "delete" };
      if (action === "retain") return { ...common, action: "keep" };
      return { ...common, action: "modify", content: `${original.content}\n原有身份下的历史细化。\n` };
    }) };
}

function e6ArchivedSnapshot(before: Specs.MutationSnapshot, changes: Specs.ChangeSet, layer: Protocol.Layer): Specs.MutationSnapshot {
  const projection = e2Data(e2HistoricalChange(before, changes, layer), "read exact archived design transition");
  expect(projection.report.passed, JSON.stringify(projection.report.issues)).toBe(true);
  return projection.after;
}

async function e6AcceptUnchangedTdds(fixture: E4BirthFixture): Promise<void> {
  const current = await e4BirthSnapshot(fixture);
  const files = current.semantic.documents.filter((document) => document.file.startsWith("tdd/")).map((document) => document.file).sort().reverse();
  for (const file of files) {
    const snapshot = await e4BirthSnapshot(fixture), root = snapshot.semantic.chunks.find((chunk) => chunk.file === file && chunk.role === "root")!;
    const parents = snapshot.semantic.edges.filter((edge) => edge.rel === "details" && edge.dst === root.id);
    expect(parents).toHaveLength(1);
    await c21DecideFile({ fixture, layer: "tdd", scope: { kind: "tdd", file, parent: parents[0]!.src } });
  }
  const pending = await c21Impacts(fixture), after = await e4BirthSnapshot(fixture);
  const sameFileTests = new Map<string, string>();
  for (const issue of pending.filter((entry) => entry.code === "IMPACT_PENDING" && entry.chunk !== undefined)) {
    const chunk = after.semantic.chunks.find((entry) => entry.id === issue.chunk);
    if (chunk?.layer !== "tdd" || chunk.role !== "test") continue;
    sameFileTests.set(chunk.file, chunk.id);
  }
  const beforeDocuments = after.semantic.documents, beforeGraph = after.semantic.edges;
  for (const [file] of [...sameFileTests].sort(([a], [b]) => a.localeCompare(b))) {
    const now = await e4BirthSnapshot(fixture), root = now.semantic.chunks.find((chunk) => chunk.file === file && chunk.role === "root")!;
    const parent = now.semantic.edges.find((edge) => edge.rel === "details" && edge.dst === root.id)!.src;
    const kept = await c21DecideFile({ fixture, layer: "tdd", scope: { kind: "tdd", file, parent } });
    expect(kept.input.changes.decisions).toEqual([]);
  }
  const closed = await e4BirthSnapshot(fixture); expect(closed.semantic.documents).toEqual(beforeDocuments); expect(closed.semantic.edges).toEqual(beforeGraph);
}

async function e6ArchivedFsdIsolation(fixture: E4BirthFixture, detached: E4BirthPlan[]) {
  await confirmChangedBirthDesign(fixture, fixture.modules.length - 1, "核对所有待分离文件的真实上层设计依据。");
  const initial = await e4BirthSnapshot(fixture);
  for (const plan of detached) {
    const edge = initial.semantic.edges.find((item) => item.rel === "details" && item.dst === plan.root);
    if (edge === undefined) throw new Error("Missing real structural owner for rejection");
    const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "tdd", request: fixture.request,
      scope: plan.scope }), "discuss the TDD whose only details edge is selected");
    const graph = e2EmptyGraphDelta(); graph.remove.push(edge);
    const candidate = e4BirthImage(fixture), pending = await c21Impacts(fixture);
    const root = initial.semantic.chunks.find((chunk) => chunk.id === plan.root)!;
    const validEdit = e2SparseDecisions({ discussion, snapshot: initial.semantic,
      modifications: { [plan.root]: `${root.content}\n保留该文件并明确原有设计边界。\n` } });
    for (const decisions of [[], validEdit]) {
      const failure = e2Failure(await applyLayerDecision({ project: fixture.project, layer: "tdd", request: fixture.request,
        contextToken: discussion.contextToken, changes: { graph, decisions } }), "SPEC_INVALID");
      expect(failure.details?.effect ?? "none").toBe("none");
      expect(failure.details?.issues).toContainEqual(expect.objectContaining({ file: plan.file, field: "changes.graph" }));
      expect(e4BirthImage(fixture)).toEqual(candidate);
      expect(await c21Impacts(fixture)).toEqual(pending);
    }
  }
  e2Data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "open the FSD to observe its actual source before reading history");
  const before = await e4BirthSnapshot(fixture);
  const graph = e2EmptyGraphDelta();
  for (const plan of detached) {
    const parent = before.semantic.edges.find((edge) => edge.rel === "details" && edge.dst === plan.root)?.src;
    if (parent === undefined) throw new Error("Retiring fixture lost its real original parent");
    graph.remove.push({ src: parent, dst: plan.root, rel: "details" });
  }
  const bytes = e4BirthImage(fixture);
  const snapshot = e6ArchivedSnapshot(before, { graph, decisions: [] }, "fsd");
  for (const plan of detached) {
    const source = e6Origin(snapshot.semantic, plan.file);
    expect(source.document.content).toBe(before.semantic.documents.find((document) => document.file === plan.file)?.content);
    expect(source.slice.edges).toEqual(expect.arrayContaining(graph.remove.filter((edge) => edge.dst === plan.root)));
  }
  expect(e4BirthImage(fixture)).toEqual(bytes);
  return { before, snapshot };
}

function e6ArchivedReentry(before: Specs.MutationSnapshot, plan: E4BirthPlan, parent: E4BirthModule,
  action: "retain" | "modify", restoreOriginalCoverage = false): Specs.ChangeSet {
  const source = e6Origin(before.semantic, plan.file), graph = e2EmptyGraphDelta();
  graph.nodes.set.push(...source.chunks.map(({ id, file, layer, containingChunk, role }) => e2Node(id, file, layer, containingChunk, role)));
  graph.add.push({ src: parent.test, dst: plan.root, rel: "details" });
  const binding = source.slice.artifacts.find((entry) => entry.tdd === plan.file && entry.owner === plan.root);
  if (binding === undefined) throw new Error("Missing original owner binding");
  graph.artifactBindings.set.push(binding);
  if (!restoreOriginalCoverage) {
    const unit = source.slice.testCoverage.find((entry) => entry.test === plan.test)!;
    const module = before.semantic.testCoverage.find((entry) => entry.test === parent.test)!;
    graph.testCoverage.set.push(unit, { ...structuredClone(module), testTdds: [...module.testTdds, plan.file].sort(),
      requiredRuns: [...module.requiredRuns, { id: "archived_parent_run", testTdd: plan.file, scenario: plan.test }] });
  }
  return e6OriginDecision(before.semantic, plan, action, graph);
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

describe("unit_layer_selection | module TEST discussion and child correction", () => {
  it("rejects complete command rewrites at FSD and TDD consumers using only their actual provider sources", { timeout: 120_000 }, async () => {
    const parentCommand = "ait model dispatch", childCommand = "ait model read";
    const contract = (command: string) => [
      `#### \`${command}\``,
      "| 项目 | 规约 |",
      "| --- | --- |",
      `| CLI 用法 | \`${command} <key> --format <format>\` |`,
      "| 参数与缺省 | `key` 必填，`format` 默认为 `json`。 |",
      "| 返回 | 输出对应键的值。 |",
      "| 错误与副作用 | 缺少键时报告 USAGE_ERROR，找不到键时报告 SOURCE_MISSING，无写入。 |",
      "| 行为 | 以原键查询。 |",
    ].join("\n");
    const review = (context: InterfaceReviewContext): InterfaceReviewSubmission => ({
      protocol: "interface-review/1",
      mutationId: e2ChangeId("v067-command-review"),
      requestFingerprint: context.request_fingerprint,
      reviewer: { kind: "model", identity: "command-provider-fixture" },
      items: context.targets.map((target) => {
        const api = target.target_chunk === E2_FSD_RESPONSIBILITY ? parentCommand : childCommand;
        const anchor = e2Anchor(context, target.target_chunk, api);
        return {
          targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
          checks: E2_CRITERIA.map((criterion) => ({ criterion, verdict: "supported",
            rationale: "核对提供方命令、参数、输出与只读失败条款。", anchors: [anchor] })),
          scenarios: target.required_scenario_kinds.map((kind) => ({
            id: kind, kind, api, inputJson: JSON.stringify({ args: kind === "invalid_input" ? [] : ["sample"] }),
            expectedResultJson: JSON.stringify(kind === "invalid_input" ? { code: "USAGE_ERROR" } : { stdout: "sample value" }),
            continuation: "读取实际结果或按错误码停止，保留当前状态。", basis: [anchor],
          })),
        };
      }),
    });
    const fixture = await v048CreateFsdFixture("decompose", { parent: contract(parentCommand), child: contract(childCommand), review });
    const { cwd } = fixture.project;
    const absoluteSpec = (file: string) => e2ProjectPath(fixture, `project-docs/versions/${fixture.version}/${file}`);

    const tryConsumerChange = async (operation: "fsd.decompose" | "tdd.create", scope: typeof V048_CHILD_SCOPE | typeof V048_TDD_SCOPE,
      consumer: string, provider: string, command: string) => {
      const current = (await v028Current(fixture)).semantic;
      const source = current.chunks.find(({ id }) => id === provider)!;
      const target = current.chunks.find(({ id }) => id === consumer)!;
      const discussion = await v048Analyze(fixture, operation, scope);
      expect(discussion.evolution.sources).toContainEqual(expect.objectContaining({
        id: provider, file: source.file, view: "current", hash: source.source.sha256, content: source.content,
      }));
      expect(discussion.evolution.sources.some(({ file }) => file === V050_AUDIT_FILE)).toBe(false);
      const before = treeSnapshot(fixture.root);
      const rewritten = contract(command).replace("以原键查询。", "查询前将键转为小写。");
      const rejected = v048Modify(discussion, consumer, `${target.content}\n### 重写命令规约\n${rewritten}\n`);
      const readBytes = vi.spyOn(atomicIo, "readBytes");
      try {
        await expect(v048Apply(fixture, operation, scope, discussion, [rejected])).rejects.toMatchObject({
          code: "MUTATION_CONFLICT", details: { effect: "none", issues: expect.arrayContaining([expect.objectContaining({
            file: scope.file, chunk: consumer, field: "changes.decisions.content", message: expect.stringContaining(provider),
          })]) },
        });
        const opened = readBytes.mock.calls.map(([input]) => path.resolve(input.scope.root, input.path));
        expect(opened).toContain(absoluteSpec(source.file));
        expect(opened).not.toContain(absoluteSpec(V050_AUDIT_FILE));
      } finally {
        readBytes.mockRestore();
      }
      expect(treeSnapshot(fixture.root)).toEqual(before);

      const example = ["", "### 本地用法", `以本模块的原始键调用 \`${command}\`。`, "```sh", `${command} sample --format json`, "```", ""].join("\n");
      const valid = v048Modify(discussion, consumer, target.content + example);
      expect(await v048Apply(fixture, operation, scope, discussion, [valid])).toMatchObject({
        mode: "written", file: scope.file, evolution: { decisions: [{ id: consumer, action: "modify" }] },
      });
      const after = (await v028Current(fixture)).semantic;
      expect(after.chunks.find(({ id }) => id === consumer)?.content).toContain(example.trim());
      expect(after.chunks.find(({ id }) => id === provider)).toEqual(source);
    };

    await executeOperation(cwd, "fsd.revert", {});
    await tryConsumerChange("fsd.decompose", V048_CHILD_SCOPE, E2_CHILD_RESPONSIBILITY, E2_FSD_RESPONSIBILITY, parentCommand);
    for (const scope of [C21_ROOT_SCOPE, C21_CHILD_SCOPE, {
      kind: "decompose", file: V050_AUDIT_FILE, parent: V050_AUDIT_PARENT, childRoot: V050_AUDIT_ROOT,
    }] as const) await c21DecideFile({ fixture, layer: "fsd", scope });
    expect(await executeOperation(cwd, "fsd.confirm", { review: review((await e2ReviewContext(fixture)).context) }))
      .toMatchObject({ phase: "fsd-confirm" });

    const tdd = e2TddChanges(), graph = v048Graph();
    graph.nodes.set = tdd.graph.nodes.set.map(({ containingChunk, ...node }) => ({ ...node, containing_chunk: containingChunk }));
    graph.add = tdd.graph.add;
    graph.artifacts.set = [{ owner_chunk: E2_TDD_ROOT, target_file: E2_ARTIFACT },
      { owner_chunk: E2_TDD_TEST, target_file: V048_UNIT_TEST_FILE }];
    graph.tests.set = [v048TestBinding(E2_TDD_TEST, "unit", E2_TDD_ROOT, "v067_command_unit"),
      { ...v048TestBinding(E2_CHILD_TEST, "module", E2_CHILD_RESPONSIBILITY, "v048_leaf_module"), unit_targets: [E2_TDD_TEST] }];
    const birth = await v048Analyze(fixture, "tdd.create", V048_TDD_SCOPE);
    expect(await v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, birth, v048BirthDecisions(tdd), graph))
      .toMatchObject({ mode: "written", file: E2_TDD_FILE });
    await tryConsumerChange("tdd.create", V048_TDD_SCOPE, E2_TDD_ROOT, E2_CHILD_RESPONSIBILITY, childCommand);
  });

  it("uses the exact responsibility for mixed sibling decomposition and detail discussions", { timeout: 90_000 }, async () => {
    const fixture = await v048CreateFsdFixture("details");
    const opening = (await v028Current(fixture)).semantic;
    const before = treeSnapshot(fixture.root);
    const scope = { ...V048_TDD_SCOPE, parent: V050_AUDIT_PARENT };
    const wrongScope = { ...scope, parent: E2_FSD_RESPONSIBILITY };
    await expect(v048Analyze(fixture, "tdd.create", wrongScope)).rejects.toMatchObject({
      code: "DEPENDENCY_INVALID", details: { effect: "none", issues: [expect.objectContaining({
        file: E2_FSD_FILE, chunk: E2_FSD_RESPONSIBILITY,
      })] },
    });
    const discussion = await v048Analyze(fixture, "tdd.create", scope);
    expect(discussion.evolution.sources).toContainEqual(expect.objectContaining({
      id: V050_AUDIT_PARENT, file: E2_FSD_FILE, view: "current",
    }));
    expect(treeSnapshot(fixture.root)).toEqual(before);

    const tdd = e2TddChanges();
    const decisions = v048BirthDecisions(tdd);
    const graph = v048Graph();
    graph.nodes.set = tdd.graph.nodes.set.map(({ containingChunk, ...node }) => ({ ...node, containing_chunk: containingChunk }));
    graph.add = [{ src: V050_AUDIT_PARENT, dst: E2_TDD_ROOT, rel: "details" }];
    graph.artifacts.set = [{ owner_chunk: E2_TDD_ROOT, target_file: E2_ARTIFACT },
      { owner_chunk: E2_TDD_TEST, target_file: V048_UNIT_TEST_FILE }];
    graph.tests.set = [v048TestBinding(E2_TDD_TEST, "unit", E2_TDD_ROOT, "v050_engine_unit"), {
      ...v048TestBinding(E2_FSD_TEST, "module", E2_FSD_RESPONSIBILITY, "v048_root_module"),
      subjects: [E2_FSD_RESPONSIBILITY, V050_AUDIT_PARENT], child_tests: [E2_CHILD_TEST], unit_targets: [E2_TDD_TEST],
    }];
    await expect(v048Apply(fixture, "tdd.create", wrongScope, discussion, decisions, graph))
      .rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
    const wrongEdge = { ...graph, add: [{ ...graph.add[0]!, src: E2_FSD_RESPONSIBILITY }] };
    await expect(v048Apply(fixture, "tdd.create", scope, discussion, decisions, wrongEdge))
      .rejects.toMatchObject({ code: "SPEC_INVALID", details: { effect: "none" } });
    expect(treeSnapshot(fixture.root)).toEqual(before);
    expect(await v048Apply(fixture, "tdd.create", scope, discussion, decisions, graph))
      .toMatchObject({ mode: "written", file: E2_TDD_FILE, evolution: {
        decisions: [{ id: E2_TDD_ROOT, action: "add" }, { id: E2_TDD_TEST, action: "add" }],
      } });

    const after = (await v028Current(fixture)).semantic;
    const owners = after.edges.filter(({ dst }) => dst === E2_TDD_ROOT || dst === E2_CHILD_FSD_ROOT);
    expect(owners).toHaveLength(2);
    expect(owners).toEqual(expect.arrayContaining([
      { src: V050_AUDIT_PARENT, dst: E2_TDD_ROOT, rel: "details" },
      { src: E2_FSD_RESPONSIBILITY, dst: E2_CHILD_FSD_ROOT, rel: "decomposes" },
    ]));
    expect(after.documents.filter(({ file }) => file !== E2_TDD_FILE)).toEqual(opening.documents);
    const accepted = treeSnapshot(fixture.root);
    await expect(v048Analyze(fixture, "tdd.create", V048_TDD_SCOPE))
      .rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
    expect(treeSnapshot(fixture.root)).toEqual(accepted);

    expect(await executeOperation(fixture.project.cwd, "fsd.revert", {})).toMatchObject({ phase: "fsd-creating" });
    const reopened = treeSnapshot(fixture.root);
    await expect(v048Analyze(fixture, "fsd.decompose", V050_AUDIT_SCOPE)).rejects.toMatchObject({
      code: "DEPENDENCY_INVALID", details: { effect: "none", issues: [expect.objectContaining({
        file: E2_FSD_FILE, chunk: V050_AUDIT_PARENT,
      })] },
    });
    expect((await v048Analyze(fixture, "fsd.decompose", V048_CHILD_SCOPE)).evolution.relations)
      .toContainEqual({ src: E2_FSD_RESPONSIBILITY, dst: E2_CHILD_FSD_ROOT, rel: "decomposes" });
    expect(treeSnapshot(fixture.root)).toEqual(reopened);
  });

  it("retains module acceptance sources after a child TEST-only edit and settles each TDD across FSD reconfirmation", { timeout: 180_000 }, async () => {
    const fixture = await v048CreateFsdFixture("details");
    const { cwd } = fixture.project;
    const tdd = e2TddChanges();
    const graph = v048Graph();
    graph.nodes.set = tdd.graph.nodes.set.map(({ containingChunk, ...node }) => ({ ...node, containing_chunk: containingChunk }));
    graph.add = tdd.graph.add;
    graph.artifacts.set = [{ owner_chunk: E2_TDD_ROOT, target_file: E2_ARTIFACT },
      { owner_chunk: E2_TDD_TEST, target_file: V048_UNIT_TEST_FILE }];
    graph.tests.set = [v048TestBinding(E2_TDD_TEST, "unit", E2_TDD_ROOT, "v050_engine_unit"),
      { ...v048TestBinding(E2_CHILD_TEST, "module", E2_CHILD_RESPONSIBILITY, "v048_leaf_module"), unit_targets: [E2_TDD_TEST] }];
    const birth = await v048Analyze(fixture, "tdd.create", V048_TDD_SCOPE);
    expect(await v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, birth, v048BirthDecisions(tdd), graph))
      .toMatchObject({ mode: "written", file: E2_TDD_FILE, chunks: expect.arrayContaining([E2_TDD_ROOT, E2_TDD_TEST]) });

    const siblingRoot = "[TDD]-e2_recovery", siblingTest = siblingRoot + ":TEST";
    const sibling = { id: siblingRoot, file: `tdd/${siblingRoot}.md`, parent: E2_CHILD_RESPONSIBILITY };
    const siblingGraph = v048Graph();
    siblingGraph.nodes.set = [
      { id: siblingRoot, file: sibling.file, layer: "tdd", containing_chunk: null, role: "root" },
      { id: siblingTest, file: sibling.file, layer: "tdd", containing_chunk: siblingRoot, role: "test" },
    ];
    siblingGraph.add = [{ src: sibling.parent, dst: siblingRoot, rel: "details" }];
    siblingGraph.artifacts.set = [{ owner_chunk: siblingRoot, target_file: "src/e2-recovery.ts" },
      { owner_chunk: siblingTest, target_file: "tests/e2-recovery.test.ts" }];
    siblingGraph.tests.set = [v048TestBinding(siblingTest, "unit", siblingRoot, "v066_recovery_unit"),
      { ...v048TestBinding(E2_CHILD_TEST, "module", E2_CHILD_RESPONSIBILITY, "v048_leaf_module"), unit_targets: [E2_TDD_TEST, siblingTest] }];
    const siblingBirth = await v048Analyze(fixture, "tdd.create", sibling);
    expect(await v048Apply(fixture, "tdd.create", sibling, siblingBirth, v048BirthDecisions({ graph: e2EmptyGraphDelta(), decisions: [
      e2AddDecision(siblingRoot, sibling.file, e2TddChunk(siblingRoot, "Recovery design", "Restore the original receipt."), null, "Detail the shared responsibility."),
      e2AddDecision(siblingTest, sibling.file, e2TddChunk(siblingTest, "Recovery unit TEST", "When recovery succeeds, expect the original receipt identifier."), siblingRoot, "Verify the recovery design."),
    ] }), siblingGraph)).toMatchObject({ mode: "written", file: sibling.file, evolution: {
      decisions: [{ id: siblingRoot, action: "add" }, { id: siblingTest, action: "add" }],
    } });

    const independent = await v048MigrationFilePlan(fixture, "[TDD]-e2_audit", V050_AUDIT_PARENT, "src/e2-audit.ts", 2);
    await e4ApplyBirth(fixture, independent);

    const rootScript = "export const moduleAcceptance = '组合验收';\r\n";
    const childScript = "export const childAcceptance = '子模块验收';\r\n";
    const unitScript = [
      "import { expect, it } from 'vitest';",
      "import { readReceipt } from '../src/e2-engine.js';",
      "it('保留回执的原始标识', () => {",
      "  expect(readReceipt('original-id')).toBe('original-id');",
      "});",
      "",
    ].join("\r\n");
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(cwd, E2_ARTIFACT), "export const readReceipt = (id: string) => id;\n", "utf8");
    fs.mkdirSync(path.join(cwd, "tests"));
    for (const [file, content] of [[V048_ROOT_TEST_FILE, rootScript], [V048_LEAF_TEST_FILE, childScript], [V048_UNIT_TEST_FILE, unitScript]] as const) {
      fs.writeFileSync(path.join(cwd, file), content, "utf8");
    }
    const unit = await v048Analyze(fixture, "tdd.create", V048_TDD_SCOPE);
    const before = (await v028Current(fixture)).semantic;
    const documentSource = (file: Protocol.SpecFile, id: Protocol.ChunkId) => expect.objectContaining({
      file, view: "current", projection: "document", content: before.documents.find((document) => document.file === file)!.content,
      covered_chunks: expect.arrayContaining([expect.objectContaining({ id })]),
    });
    expect(unit.evolution.sources).toContainEqual(documentSource(E2_TDD_FILE, E2_TDD_ROOT));
    expect(unit.evolution.sources).toContainEqual(expect.objectContaining({ id: E2_CHILD_RESPONSIBILITY, file: E2_CHILD_FSD_FILE,
      view: "current", content: e2FsdChunk(E2_CHILD_RESPONSIBILITY, "回执保留", V048_CHILD_DEVIATION) }));
    expect(unit.background).toContain(`${V048_UNIT_TEST_FILE}\n\n${unitScript}`);

    expect(await executeOperation(cwd, "fsd.revert", {})).toMatchObject({ phase: "fsd-creating" });
    const parent = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    const child = await v048Analyze(fixture, "fsd.decompose", V048_CHILD_SCOPE);
    expect(parent.evolution.sources).toContainEqual(documentSource(E2_FSD_FILE, E2_FSD_TEST));
    expect(parent.background).toContain(`${V048_ROOT_TEST_FILE}\n\n${rootScript}`);
    expect(child.evolution.sources).toContainEqual(documentSource(E2_CHILD_FSD_FILE, E2_CHILD_TEST));
    expect(child.background).toContain(`${V048_LEAF_TEST_FILE}\n\n${childScript}`);
    expect(child.evolution.sources.some(({ id, covered_chunks }) =>
      id === E2_TDD_TEST || covered_chunks.some(({ id: covered }) => covered === E2_TDD_TEST))).toBe(false);
    expect(child.background).not.toContain(unitScript);
    expect(parent.evolution.bindings.tests).toContainEqual(expect.objectContaining({ test_chunk: E2_FSD_TEST, child_tests: [E2_CHILD_TEST] }));
    const leafCoverage = child.evolution.bindings.tests.find(({ test_chunk }) => test_chunk === E2_CHILD_TEST);
    expect([...(leafCoverage?.unit_targets ?? [])].sort()).toEqual([E2_TDD_TEST, siblingTest].sort());

    const oldChildTest = before.chunks.find(({ id }) => id === E2_CHILD_TEST)!;
    const testEdit = "子模块独立检查三次失败后清理临时内存。";
    const edited = oldChildTest.content.replace("\n### 对外接口\n", `\n${testEdit}\n\n### 对外接口\n`);
    expect(await v048Apply(fixture, "fsd.decompose", V048_CHILD_SCOPE, child, [v048Modify(child, oldChildTest.id, edited)]))
      .toMatchObject({ mode: "written", file: E2_CHILD_FSD_FILE, evolution: { decisions: [{ id: E2_CHILD_TEST, action: "modify" }] } });
    const childEdit = await v028Current(fixture), after = childEdit.semantic;
    expect(after.chunks.find(({ id }) => id === E2_CHILD_TEST)?.content).toBe(edited);
    expect(after.testCoverage).toEqual(before.testCoverage);

    const parentAfter = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    expect(parentAfter.evolution.sources).toEqual(parent.evolution.sources);
    expect(parentAfter.background).toBe(parent.background);
    expect(parentAfter.evolution.sources.some(({ id, covered_chunks }) =>
      id === E2_CHILD_TEST || covered_chunks.some(({ id: covered }) => covered === E2_CHILD_TEST))).toBe(false);
    for (const childOnly of [childScript, unitScript, testEdit]) expect(parentAfter.background).not.toContain(childOnly);
    expect(parentAfter.evolution.pending.filter(({ file }) => file === E2_FSD_FILE)).toEqual([]);
    expect((await c21Impacts(fixture)).filter(({ file }) => file === E2_FSD_FILE)).toEqual([]);
    expect(await v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, parent, []))
      .toMatchObject({ mode: "written", file: E2_FSD_FILE, evolution: { decisions: [] } });
    const retainedParent = await v028Current(fixture);
    expect(retainedParent.history).toEqual(childEdit.history);
    expect(retainedParent.semantic.documents).toEqual(after.documents);

    const confirmFsd = async () => {
      for (const scope of [C21_ROOT_SCOPE, C21_CHILD_SCOPE]) {
        expect((await c21DecideFile({ fixture, layer: "fsd", scope })).applied.changed).toEqual([]);
      }
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "fsd" }), "confirm the FSD interval").phase).toBe("fsd-confirm");
      return e2Data(await readLayerConfirmations({ project: fixture.project, version: fixture.version, layer: "fsd", projection: "identities" }),
        "read the ordinary FSD confirmation interval").at(-1)!;
    };
    const reviseProvider = async (note: string) => {
      const snapshot = (await v028Current(fixture)).semantic;
      const previous = snapshot.chunks.find(({ id }) => id === E2_CHILD_RESPONSIBILITY)!.content;
      const next = previous.replace("\n### 对外接口\n", `\n${note}\n\n### 对外接口\n`);
      const discussion = await v048Analyze(fixture, "fsd.decompose", V048_CHILD_SCOPE);
      expect(await v048Apply(fixture, "fsd.decompose", V048_CHILD_SCOPE, discussion, [v048Modify(discussion, E2_CHILD_RESPONSIBILITY, next)]))
        .toMatchObject({ mode: "written", file: E2_CHILD_FSD_FILE, evolution: { decisions: [{ id: E2_CHILD_RESPONSIBILITY, action: "modify" }] } });
      return { before: previous, after: next, batch_id: (await v028Current(fixture)).history!.batches.at(-1)!.id };
    };
    const discuss = (scope: typeof V048_TDD_SCOPE) => v048Analyze(fixture, "tdd.create", scope);
    const providerChanges = ({ evolution }: EvolutionDiscussionResult) =>
      evolution.upstream_changes!.filter(({ source_id }) => source_id === E2_CHILD_RESPONSIBILITY);
    const expectSource = (discussion: EvolutionDiscussionResult, target: string, change: Awaited<ReturnType<typeof reviseProvider>>) =>
      expect(providerChanges(discussion)).toEqual([expect.objectContaining({ ...change, target_ids: [target, `${target}:TEST`] })]);
    const pendingFor = ({ evolution }: EvolutionDiscussionResult, file: string) => evolution.pending.filter((entry) => entry.file === file);

    // Observe the real graph query in each operation, with the independent audit design in the same graph.
    const withOneConfirmedImpact = async <T>(operation: () => Promise<T>, confirmedBatch?: string): Promise<T> => {
      const trace = vi.spyOn(specQueries, "queryConfirmedImpact");
      const reads = vi.spyOn(atomicIo, "readBytes");
      try {
        const result = await operation();
        const tddCalls = trace.mock.calls.filter(([input]) => input.layer === "tdd");
        expect(tddCalls).toHaveLength(1);
        expect(tddCalls[0]![0].current.chunks.map(({ id }) => id)).toContain(independent.root);
        if (confirmedBatch !== undefined) {
          const source = e2ProjectPath(fixture, "project-docs/.meta/changes/" + confirmedBatch + ".yaml");
          expect(reads.mock.calls.filter(([input]) => path.resolve(input.scope.root, input.path) === source))
            .toHaveLength(1);
        }
        return result;
      } finally {
        reads.mockRestore();
        trace.mockRestore();
      }
    };
    const original = await reviseProvider("The receipt retains its original identifier.");
    const originalConfirmation = await confirmFsd();
    expect(originalConfirmation.batchIds).toContain(original.batch_id);
    const lifecycle = e2Data(await withOneConfirmedImpact(() =>
      readLayerLifecycleView({ project: fixture.project, version: fixture.version })),
    "read existing TDD obligations as soon as FSD opens the layer");
    expect(lifecycle.pending.filter(({ file }) => file === independent.file)).toEqual([]);
    expect(lifecycle.targetStates?.some(({ file }) => file === independent.file)).toBe(false);
    for (const { file, id } of [V048_TDD_SCOPE, sibling]) {
      expect(lifecycle.pending).toContainEqual(expect.objectContaining({ code: "IMPACT_PENDING", file, chunk: id,
        message: expect.stringContaining(E2_CHILD_RESPONSIBILITY) }));
      expect(lifecycle.targetStates).toContainEqual(expect.objectContaining({ file, id, state: "ready",
        sources: expect.arrayContaining([expect.objectContaining({ source_id: E2_CHILD_RESPONSIBILITY,
          confirmation_id: originalConfirmation.id, batch_id: original.batch_id })]) }));
    }
    const first = await withOneConfirmedImpact(() => discuss(V048_TDD_SCOPE));
    expectSource(first, E2_TDD_ROOT, original);
    const siblingBeforeAcceptance = await discuss(sibling);
    expectSource(siblingBeforeAcceptance, siblingRoot, original);
    await v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, first, []);
    const writtenImpacts = e2ReadLedger(fixture).pending.filter(({ code }) => code === "IMPACT_PENDING");
    expect(writtenImpacts.filter(({ file }) => file === sibling.file))
      .toEqual(lifecycle.pending.filter(({ file }) => file === sibling.file));
    expect(writtenImpacts.filter(({ file }) => file === E2_TDD_FILE)).toEqual([]);
    const correction = await discuss(V048_TDD_SCOPE);
    expect(pendingFor(correction, E2_TDD_FILE)).toEqual([]);
    expect(providerChanges(correction)).toEqual([]);
    expect(correction.evolution.required_decisions.map(({ id }) => id)).toEqual([E2_TDD_ROOT, E2_TDD_TEST]);
    expect(correction.background).toContain(V048_CHILD_DEVIATION);
    expect(correction.background).toContain(unitScript);
    const beforeCorrection = await v028Current(fixture);
    const acceptedBeforeCorrection = (await e25Working(fixture)).acceptedFiles.find(({ file }) => file === E2_TDD_FILE);
    if (acceptedBeforeCorrection === undefined) throw new Error("Expected a recorded acceptance before correcting the root");
    const rootBeforeCorrection = beforeCorrection.semantic.chunks.find(({ id }) => id === E2_TDD_ROOT)!;
    const testBeforeCorrection = beforeCorrection.semantic.chunks.find(({ id }) => id === E2_TDD_TEST)!;
    const correctedRoot = rootBeforeCorrection.content + "\nAlways preserve the original receipt identifier.\n";
    expect(await v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, correction, [v048Modify(correction, E2_TDD_ROOT, correctedRoot)]))
      .toMatchObject({ mode: "written", file: E2_TDD_FILE, chunks: [E2_TDD_ROOT] });
    const corrected = await v028Current(fixture);
    expect(corrected.semantic.chunks.find(({ id }) => id === E2_TDD_ROOT)?.content).toBe(correctedRoot);
    expect(corrected.semantic.chunks.find(({ id }) => id === E2_TDD_TEST))
      .toMatchObject({ content: testBeforeCorrection.content, source: testBeforeCorrection.source });
    e4ExpectRevisionStructure(beforeCorrection.semantic, corrected.semantic, E2_TDD_FILE);
    const correctedAcceptance = (await e25Working(fixture)).acceptedFiles.find(({ file }) => file === E2_TDD_FILE);
    expect(correctedAcceptance).toMatchObject({ batchId: corrected.history?.batches.at(-1)?.id,
      confirmationSources: acceptedBeforeCorrection.confirmationSources });
    expect(pendingFor(await discuss(V048_TDD_SCOPE), E2_TDD_FILE)).toEqual([]);
    const siblingAfterAcceptance = await discuss(sibling);
    expectSource(siblingAfterAcceptance, siblingRoot, original);
    expect(providerChanges(siblingAfterAcceptance)).toEqual(providerChanges(siblingBeforeAcceptance));
    const waiting = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }),
      "read the unaccepted sibling source after accepting only the engine");
    const gap = { file: sibling.file, chunk: siblingRoot, code: "IMPACT_PENDING",
      message: expect.stringContaining(E2_CHILD_RESPONSIBILITY) };
    expect(waiting.pending).toContainEqual(expect.objectContaining(gap));
    expect(waiting.pending.filter(({ code, file }) => code === "IMPACT_PENDING" && file === E2_TDD_FILE)).toEqual([]);
    const beforeBlockedConfirmation = treeSnapshot(fixture.root);
    const blocked = e2Failure(await confirmLayer({ project: fixture.project, layer: "tdd" }), "SPEC_INVALID");
    expect(blocked.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
      expect.objectContaining({ ...gap, severity: "block" }),
    ]) });
    expect(treeSnapshot(fixture.root)).toEqual(beforeBlockedConfirmation);

    expect(await executeOperation(cwd, "fsd.revert", {})).toMatchObject({ phase: "fsd-creating" });
    expect(await confirmFsd()).toMatchObject({ batchIds: [], changedChunks: [] });
    const consumed = await discuss(V048_TDD_SCOPE);
    expect(pendingFor(consumed, E2_TDD_FILE)).toEqual([]);
    expect(providerChanges(consumed)).toEqual([]);
    const delayed = await discuss(sibling);
    expect(pendingFor(delayed, sibling.file).flatMap(({ targets }) => targets ?? []).map(({ id }) => id).sort())
      .toEqual([siblingRoot, siblingTest]);
    expectSource(delayed, siblingRoot, original);
    const siblingBefore = (await v028Current(fixture)).semantic.chunks.find(({ id }) => id === siblingRoot)!.content;
    const siblingAfter = siblingBefore + "\nRestore the receipt with its original identifier.\n";
    expect(await v048Apply(fixture, "tdd.create", sibling, delayed, [v048Modify(delayed, siblingRoot, siblingAfter)]))
      .toMatchObject({ mode: "written", file: sibling.file, chunks: [siblingRoot] });
    expect((await v028Current(fixture)).semantic.chunks.find(({ id }) => id === siblingRoot)?.content).toBe(siblingAfter);
    const changedTest = await discuss(sibling);
    expect(pendingFor(changedTest, sibling.file).flatMap(({ targets }) => targets ?? []).map(({ id }) => id))
      .toEqual([siblingTest]);
    await v048Apply(fixture, "tdd.create", sibling, changedTest, []);
    const settledSibling = await discuss(sibling);
    expect(pendingFor(settledSibling, sibling.file)).toEqual([]);

    expect(await executeOperation(cwd, "fsd.revert", {})).toMatchObject({ phase: "fsd-creating" });
    const latest = await reviseProvider("The original identifier must also be returned after a failed retry.");
    expect(latest.before).toBe(original.after);
    const latestConfirmation = await confirmFsd();
    expect(latestConfirmation).toMatchObject({ batchIds: [latest.batch_id], changedChunks: [E2_CHILD_RESPONSIBILITY] });
    const engineDiscussion = await discuss(V048_TDD_SCOPE), siblingDiscussion = await discuss(sibling);
    expectSource(engineDiscussion, E2_TDD_ROOT, latest);
    expectSource(siblingDiscussion, siblingRoot, latest);
    const beforeStale = treeSnapshot(fixture.root);
    await expect(v048Apply(fixture, "tdd.create", sibling, settledSibling, []))
      .rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
    expect(treeSnapshot(fixture.root)).toEqual(beforeStale);

    const beforeEngineApply = await v028Current(fixture);
    const independentAcceptance = (await e25Working(fixture)).acceptedFiles.find(({ file }) => file === independent.file);
    expect(independentAcceptance).toBeDefined();
    const originalEngineTest = beforeEngineApply.semantic.chunks.find(({ id }) => id === E2_TDD_TEST)!;
    const engineRoot = beforeEngineApply.semantic.chunks.find(({ id }) => id === E2_TDD_ROOT)!;
    const engineBody = engineRoot.content + "\nReturn the original receipt identifier after a failed retry.\n";
    const engineEdit = [v048Modify(engineDiscussion, E2_TDD_ROOT, engineBody)];
    const unitPath = path.join(cwd, V048_UNIT_TEST_FILE);
    const revisedScript = unitScript + "// The current test file has changed.\r\n";
    fs.writeFileSync(unitPath, revisedScript, "utf8");
    try {
      for (const decisions of [[], engineEdit]) {
        await expect(v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, engineDiscussion, decisions))
          .rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
      }
      expect(treeSnapshot(fixture.root)).toEqual(beforeStale);
      expect(fs.readFileSync(unitPath, "utf8")).toBe(revisedScript);
    } finally {
      fs.writeFileSync(unitPath, unitScript, "utf8");
    }

    const engineWrite = await withOneConfirmedImpact(
      () => v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, engineDiscussion, engineEdit), latest.batch_id);
    const engineApplied = await v028Current(fixture);
    expect(engineApplied.revision).not.toBe(beforeEngineApply.revision);
    expect(engineWrite).toMatchObject({ mode: "written", file: E2_TDD_FILE, chunks: [E2_TDD_ROOT],
      evolution: { revision: engineApplied.revision, pending: expect.arrayContaining([
        expect.objectContaining({ file: sibling.file, causes: [siblingRoot] }),
      ]) },
    });
    e4ExpectRevisionStructure(beforeEngineApply.semantic, engineApplied.semantic, E2_TDD_FILE);
    expect(engineApplied.semantic.chunks.find(({ id }) => id === E2_TDD_ROOT)?.content).toBe(engineBody);
    expect(engineApplied.semantic.chunks.find(({ id }) => id === E2_TDD_TEST)).toMatchObject({
      content: originalEngineTest.content, source: originalEngineTest.source,
    });
    expect(fs.readFileSync(unitPath, "utf8")).toBe(unitScript);
    const engineWorking = await e25Working(fixture);
    const acceptedEngine = engineWorking.acceptedFiles.find(({ file }) => file === E2_TDD_FILE);
    if (acceptedEngine === undefined) throw new Error("The root edit did not record the accepted file");
    expect(acceptedEngine.batchId).toBe(engineApplied.history?.batches.at(-1)?.id);
    const acceptedEngineSource = e2Data(await readLayerSource({ project: fixture.project, version: fixture.version,
      source: acceptedEngine.source }, engineApplied), "read the applied root and its unchanged TEST from the accepted source");
    expect(acceptedEngineSource.documents.find(({ file }) => file === E2_TDD_FILE))
      .toEqual(engineApplied.semantic.documents.find(({ file }) => file === E2_TDD_FILE));
    expect(acceptedEngine.confirmationSources?.filter(({ confirmationId }) => confirmationId === latestConfirmation.id))
      .toEqual([E2_TDD_ROOT, E2_TDD_TEST].map((target) => ({ confirmationId: latestConfirmation.id,
        source: E2_CHILD_RESPONSIBILITY, target })));
    expect(engineWorking.pending.filter(({ code, file }) => code === "IMPACT_PENDING" && file === E2_TDD_FILE)).toEqual([]);
    expect(engineWorking.acceptedFiles.find(({ file }) => file === independent.file)).toEqual(independentAcceptance);
    const acceptedDiscussion = await discuss(V048_TDD_SCOPE);
    expect(pendingFor(acceptedDiscussion, E2_TDD_FILE)).toEqual([]);
    expect(providerChanges(acceptedDiscussion)).toEqual([]);
    expect(acceptedDiscussion.evolution.sources).toContainEqual(expect.objectContaining({ file: E2_TDD_FILE,
      view: "current", projection: "document", content: expect.stringContaining(engineBody) }));
    const afterEngine = treeSnapshot(fixture.root);
    await expect(v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, engineDiscussion, engineEdit))
      .rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
    expect(treeSnapshot(fixture.root)).toEqual(afterEngine);
    const beforeSiblingApply = await v028Current(fixture);
    const siblingBody = siblingAfter + "\nReturn the original identifier after a failed retry.\n";
    const siblingEdit = [v048Modify(siblingDiscussion, siblingRoot, siblingBody)];
    const siblingWrite = await withOneConfirmedImpact(
      () => v048Apply(fixture, "tdd.create", sibling, siblingDiscussion, siblingEdit), latest.batch_id);
    const acceptedSibling = await v028Current(fixture);
    expect(acceptedSibling.revision).not.toBe(beforeSiblingApply.revision);
    expect(siblingWrite).toMatchObject({ mode: "written", file: sibling.file, chunks: [siblingRoot],
      evolution: { revision: acceptedSibling.revision, pending: expect.arrayContaining([
        expect.objectContaining({ file: sibling.file, causes: [siblingTest] }),
      ]) },
    });
    expect(acceptedSibling.history?.batches.at(-1)).toMatchObject({ baseRevision: beforeSiblingApply.revision });
    expect(acceptedSibling.semantic.chunks.find(({ id }) => id === siblingRoot)?.content).toBe(siblingBody);
    expect((await e25Working(fixture)).acceptedFiles.find(({ file }) => file === E2_TDD_FILE)).toEqual(acceptedEngine);
    const remaining = await c21Impacts(fixture);
    expect(remaining.filter(({ file }) => file === E2_TDD_FILE)).toEqual([]);
    expect([...new Set(remaining.filter(({ file }) => file === sibling.file).map(({ chunk }) => chunk))]).toEqual([siblingTest]);
    const beforeReplay = treeSnapshot(fixture.root);
    await expect(v048Apply(fixture, "tdd.create", sibling, siblingDiscussion, siblingEdit))
      .rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
    expect(treeSnapshot(fixture.root)).toEqual(beforeReplay);

    const settleSibling = await discuss(sibling);
    expect(await withOneConfirmedImpact(() => v048Apply(fixture, "tdd.create", sibling, settleSibling, []), latest.batch_id))
      .toMatchObject({ mode: "written", file: sibling.file,
        evolution: { revision: acceptedSibling.revision, decisions: [], pending: [] } });
    expect(await c21Impacts(fixture)).toEqual([]);

    await executeOperation(cwd, "fsd.revert", {});
    const followup = await reviseProvider("Return the original identifier when a delayed recovery completes.");
    const followupConfirmation = await confirmFsd();
    expect(followupConfirmation.batchIds).toContain(followup.batch_id);
    const activeTargets = (discussion: EvolutionDiscussionResult, file: string) =>
      pendingFor(discussion, file).flatMap(({ targets }) => targets ?? []).map(({ id }) => id).sort();
    const followupEngine = await discuss(V048_TDD_SCOPE);
    expectSource(followupEngine, E2_TDD_ROOT, followup);
    const beforeTestOnly = await v028Current(fixture);
    const engineTestBody = beforeTestOnly.semantic.chunks.find(({ id }) => id === E2_TDD_TEST)!.content;
    const testOnlyBody = engineTestBody + "\nWhen recovery completes later, verify the initial identifier.\n";
    expect(await v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, followupEngine, [v048Modify(followupEngine, E2_TDD_TEST, testOnlyBody)]))
      .toMatchObject({ mode: "written", chunks: [E2_TDD_TEST] });
    const rootStillPending = await discuss(V048_TDD_SCOPE);
    expect(activeTargets(rootStillPending, E2_TDD_FILE)).toEqual([E2_TDD_ROOT]);
    const testOnly = await v028Current(fixture);
    expect(testOnly.semantic.chunks.find(({ id }) => id === E2_TDD_ROOT))
      .toEqual(beforeTestOnly.semantic.chunks.find(({ id }) => id === E2_TDD_ROOT));
    const acceptedTestOnly = (await e25Working(fixture)).acceptedFiles.find(({ file }) => file === E2_TDD_FILE);
    expect(acceptedTestOnly?.confirmationSources?.filter(({ confirmationId }) => confirmationId === followupConfirmation.id))
      .toEqual([{ confirmationId: followupConfirmation.id, source: E2_CHILD_RESPONSIBILITY, target: E2_TDD_TEST }]);

    const finalEngineBody = engineBody + "\nPreserve the identifier through delayed recovery.\n";
    const finalTestBody = testOnlyBody + "\nVerify that a retry does not replace the original identifier.\n";
    expect(await v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, rootStillPending, [
      v048Modify(rootStillPending, E2_TDD_ROOT, finalEngineBody),
      v048Modify(rootStillPending, E2_TDD_TEST, finalTestBody),
    ])).toMatchObject({ mode: "written", chunks: expect.arrayContaining([E2_TDD_ROOT, E2_TDD_TEST]) });
    expect(activeTargets(await discuss(V048_TDD_SCOPE), E2_TDD_FILE)).toEqual([]);
    const acceptedBoth = (await e25Working(fixture)).acceptedFiles.find(({ file }) => file === E2_TDD_FILE);
    expect(acceptedBoth?.confirmationSources?.filter(({ confirmationId }) => confirmationId === followupConfirmation.id)
      .map(({ target }) => target)).toEqual([E2_TDD_ROOT, E2_TDD_TEST]);

    const followupSibling = await discuss(sibling);
    expectSource(followupSibling, siblingRoot, followup);
    const beforeGraphOnly = await v028Current(fixture);
    const unitCoverage = v048TestBinding(siblingTest, "unit", siblingRoot, "v066_recovery_unit");
    const graphOnly = v048Graph();
    graphOnly.tests.set.push({
      ...unitCoverage,
      test_tdd_roots: [],
      runs: [
        ...unitCoverage.runs.map(({ id, scenario_chunk }) => ({ id, scenario_chunk })),
        { id: "v090_delayed_recovery_unit", scenario_chunk: null },
      ],
    });
    await v048Apply(fixture, "tdd.create", sibling, followupSibling, [], graphOnly);
    const afterGraphOnly = await v028Current(fixture);
    expect(afterGraphOnly.semantic.documents).toEqual(beforeGraphOnly.semantic.documents);
    expect(afterGraphOnly.semantic.testCoverage.find(({ test }) => test === siblingTest)?.requiredRuns.map(({ id }) => id))
      .toEqual(["v066_recovery_unit", "v090_delayed_recovery_unit"]);
    const settleRemaining = await discuss(sibling);
    expect(activeTargets(settleRemaining, sibling.file)).toEqual([siblingRoot]);
    await v048Apply(fixture, "tdd.create", sibling, settleRemaining, []);
    expect((await v028Current(fixture)).history).toEqual(afterGraphOnly.history);
    expect(await c21Impacts(fixture)).toEqual([]);

    await executeOperation(cwd, "fsd.revert", {});
    const sequential = await reviseProvider("Verify the original identifier when receipt lookup is interrupted.");
    const sequentialConfirmation = await confirmFsd();
    const sequentialDiscussion = await discuss(V048_TDD_SCOPE);
    expectSource(sequentialDiscussion, E2_TDD_ROOT, sequential);
    expect(sequentialDiscussion.background).toContain(unitScript);
    const beforeSequential = (await v028Current(fixture)).semantic;
    const testBody = beforeSequential.chunks.find(({ id }) => id === E2_TDD_TEST)!.content +
      "\nVerify that the original identifier survives interrupted lookup.\n";
    expect(await v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, sequentialDiscussion, [v048Modify(sequentialDiscussion, E2_TDD_TEST, testBody)]))
      .toMatchObject({ mode: "written", chunks: [E2_TDD_TEST] });
    const selectedSources = async () => (await e25Working(fixture)).acceptedFiles.find(({ file }) => file === E2_TDD_FILE)
      ?.confirmationSources?.filter(({ confirmationId }) => confirmationId === sequentialConfirmation.id);
    const confirmedSource = { confirmationId: sequentialConfirmation.id, source: E2_CHILD_RESPONSIBILITY };
    expect(await selectedSources()).toEqual([{ ...confirmedSource, target: E2_TDD_TEST }]);

    const rootOnly = await discuss(V048_TDD_SCOPE);
    expect(activeTargets(rootOnly, E2_TDD_FILE)).toEqual([E2_TDD_ROOT]);
    const beforeRoot = (await v028Current(fixture)).semantic.chunks.find(({ id }) => id === E2_TDD_ROOT)!.content;
    const revisedRoot = beforeRoot + "\nRetain the original record during interrupted receipt lookup.\n";
    expect(await v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, rootOnly, [v048Modify(rootOnly, E2_TDD_ROOT, revisedRoot)]))
      .toMatchObject({ mode: "written", chunks: [E2_TDD_ROOT] });
    const rootOnlyResult = await v028Current(fixture);
    const rootBatch = rootOnlyResult.history!.batches.at(-1)!;
    expect(rootOnlyResult.semantic.chunks.find(({ id }) => id === E2_TDD_TEST)?.content).toBe(testBody);
    expect(await selectedSources()).toEqual([{ ...confirmedSource, target: E2_TDD_ROOT }]);
    expect((await c21Impacts(fixture)).filter(({ file }) => file === E2_TDD_FILE)).toEqual(expect.arrayContaining([
      expect.objectContaining({ chunk: E2_TDD_TEST, field: "testCoverage:" + rootBatch.id + ":" + E2_TDD_ROOT }),
    ]));
    const renewedUnit = await discuss(V048_TDD_SCOPE);
    expect(activeTargets(renewedUnit, E2_TDD_FILE)).toEqual([E2_TDD_TEST]);
    expect(providerChanges(renewedUnit)).toEqual([expect.objectContaining({ ...sequential, target_ids: [E2_TDD_TEST] })]);
    expect(renewedUnit.evolution.upstream_changes).toContainEqual(expect.objectContaining({
      source_id: E2_TDD_ROOT, batch_id: rootBatch.id, before: beforeRoot, after: revisedRoot, target_ids: [E2_TDD_TEST],
    }));
    expect(await v048Apply(fixture, "tdd.create", V048_TDD_SCOPE, renewedUnit, []))
      .toMatchObject({ mode: "written", evolution: { decisions: [] } });
    expect(await selectedSources()).toEqual([E2_TDD_ROOT, E2_TDD_TEST].map((target) => ({ ...confirmedSource, target })));
    expect((await c21Impacts(fixture)).filter(({ file }) => file === E2_TDD_FILE)).toEqual([]);
    await v048Apply(fixture, "tdd.create", sibling, await discuss(sibling), []);
    expect(await c21Impacts(fixture)).toEqual([]);
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm after accepting the real source gap").phase)
      .toBe("tdd-confirm");
    expect(e2Data(await prepareGeneration({ project: fixture.project, tdd: sibling.file, output: "memory" }),
      "prepare actual generation after accepting the sibling design")).toMatchObject({
      mode: "prepare", delivery: { record: { owner: siblingRoot, tdd: sibling.file, target: "src/e2-recovery.ts" } },
    });
    expect(e2Data(await prepareGeneration({ project: fixture.project, owner: E2_TDD_TEST, output: "memory" }),
      "prepare the real direct unit TEST without a redundant design decision")).toMatchObject({
      mode: "prepare", delivery: { record: { owner: E2_TDD_TEST, ownerFile: E2_TDD_FILE, target: V048_UNIT_TEST_FILE } },
    });
  });

  it("restores qualified public types from an ordinary accepted TDD without selecting the same-named sibling", { timeout: 120_000 }, async () => {
    const fixture = await e2OpenFixture({ graph: "ait-specgraph/2" });
    await e2CreatePrdAndConfirm(fixture);
    const provider = E2_FSD_ROOT + ":records", sibling = E2_FSD_ROOT + ":shadow";
    const method = "export function readRecord(input: string): RecordResult;";
    // The public re-export name also names an unrelated artifact in this graph.
    const publicEntry = "src/e2-record-api.ts";
    const result = "export type RecordResult = { payload: e2_record_api.RecordPayload; previous?: RecordPayload };";
    const payload = "export type RecordPayload = { id: string };";
    const siblingPayload = "export type RecordPayload = { shadowOnly: number };";
    const externalSymbol = "readAuditRecord";
    const externalDeclaration = "export function readAuditRecord(input: string): Promise<string>;";
    const sharedRule = "Read operations preserve the original identifier.";
    const clause = (symbol: string, declaration: string, entry?: string) => [
      "#### `" + symbol + "`",
      "| 项目 | 规约 |",
      "| --- | --- |",
      "| 完整声明 | `" + declaration + "` |",
      ...(entry === undefined ? [] : ["| 入口取得与运行环境 | 由 `" + entry + "` 重导出该类型。 |"]),
      "| 行为 | 保留实际记录及其原始标识。 |",
      "",
    ].join("\n");
    const contract = [clause("readRecord", method), clause("RecordResult", result), clause("RecordPayload", payload, publicEntry)].join("\n");
    const shadow = [clause("readShadow", "export function readShadow(input: string): Promise<string>;"),
      clause("RecordResult", "export type RecordResult = { payload: RecordPayload };"),
      clause("RecordPayload", siblingPayload)].join("\n");
    const fsd = e2RootFsdChanges();
    const dependency: Specs.Edge = { src: E2_FSD_RESPONSIBILITY, dst: provider, rel: "depends_on" };
    const use = { consumer: E2_FSD_RESPONSIBILITY, provider, symbols: ["readRecord"],
      boundaryConsumer: E2_FSD_RESPONSIBILITY, boundaryProvider: provider };
    const externalUse = { consumer: sibling, provider: E2_FSD_RESPONSIBILITY, symbols: [externalSymbol],
      boundaryConsumer: sibling, boundaryProvider: E2_FSD_RESPONSIBILITY };
    const ancestorDesign = fsd.decisions.find(({ id }) => id === E2_FSD_RESPONSIBILITY);
    if (ancestorDesign?.action !== "add") throw new Error("Missing the ancestor design");
    ancestorDesign.content = e2FsdChunk(E2_FSD_RESPONSIBILITY, "协调记录", sharedRule,
      clause("orchestrate", "export function orchestrate(input: string): Promise<string>;") + "\n" +
      clause(externalSymbol, externalDeclaration));
    fsd.graph.add = [{ src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" }, dependency,
      { src: sibling, dst: E2_FSD_RESPONSIBILITY, rel: "depends_on" }];
    fsd.graph.nodes.set.push(e2Node(provider, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"),
      e2Node(sibling, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"));
    fsd.decisions.push(
      e2AddDecision(provider, E2_FSD_FILE,
        e2FsdChunk(provider, "记录提供方", "返回实际记录。", contract), E2_FSD_TEST, "登记真实的记录契约"),
      e2AddDecision(sibling, E2_FSD_FILE, e2FsdChunk(sibling, "独立旁支", "返回独立旁支信息。", shadow),
        provider, "保留同名但无依赖的公开类型"),
    );
    for (const [boundary, symbols] of [[provider, ["readRecord", "RecordResult", "RecordPayload"]],
      [sibling, ["readShadow", "RecordResult", "RecordPayload"]]] as const) {
      fsd.graph.interfaceExports.set.push(...symbols.map((symbol) => ({ boundary, symbol, definition: boundary, implementation: boundary })));
    }
    fsd.graph.interfaceExports.set.push({ boundary: E2_FSD_RESPONSIBILITY, symbol: externalSymbol,
      definition: E2_FSD_RESPONSIBILITY, implementation: E2_FSD_RESPONSIBILITY });
    fsd.graph.dependencyUses.set.push(use, externalUse);
    fsd.graph.artifactBindings.set.push({ owner: E2_FSD_TEST, target: V048_ROOT_TEST_FILE });
    fsd.graph.testCoverage.set.push({ test: E2_FSD_TEST, kind: "module",
      subjects: [E2_FSD_RESPONSIBILITY, provider, sibling], childTests: [], unitTargets: [], testTdds: [],
      requiredRuns: [{ id: "records_module", scenario: null }] });
    await e2ReviewAndApply({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE, changes: fsd });
    const review = (await e2ReviewContext(fixture)).context;
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "fsd", review: e4BirthReview(review) }),
      "confirm accepted sibling contracts").phase).toBe("fsd-confirm");

    const providerFile = await v048MigrationFilePlan(fixture, "[TDD]-e2_records", provider, "src/e2-records.ts", 2);
    await e4ApplyBirth(fixture, providerFile);
    const siblingFile = await v048MigrationFilePlan(fixture, "[TDD]-e2_shadow_records", sibling, publicEntry, 2);
    await e4ApplyBirth(fixture, siblingFile);
    const target = await v048MigrationFilePlan(fixture, E2_TDD_ROOT, E2_FSD_RESPONSIBILITY, E2_ARTIFACT, 2);
    const design = target.changes.decisions.find(({ id }) => id === target.root);
    if (design?.action !== "add") throw new Error("Missing the new consumer design");
    design.content += "\n用原始标识调用 readRecord，消费已登记的记录结果及明细。\n";
    const { applied } = await e4ApplyBirth(fixture, target);
    expect(applied.changed).toContain(target.root);

    const readFull = async () => e2Data(await readLayerCommandContext({ project: fixture.project }), "open the full current TDD context");
    const full = await readFull();
    const indexed = e2Data(await readMutationSnapshot({ project: fixture.project, version: full.current.semantic.version,
      scope: { files: [], ids: [] } }), "open the indexed current TDD context");
    const providerBinding = { owner: providerFile.root, target: providerFile.target };
    const providerDetails = { src: provider, dst: providerFile.root, rel: "details" };
    const expectRestored = async (state: Awaited<ReturnType<typeof readFull>>, batchId: string | null) => {
      const accepted = state.working?.state.acceptedFiles.find(({ file }) => file === target.file);
      if (accepted === undefined) throw new Error("The normal TDD apply did not record an accepted source");
      expect(accepted).toMatchObject({ layer: "tdd", batchId });
      const reference = { project: fixture.project, version: fixture.version, source: accepted.source };
      const document = state.current.semantic.documents.find(({ file }) => file === target.file);
      for (const observed of [state.current, indexed]) {
        const restored = e2Data(await readLayerSource(reference, observed), "restore the actual accepted TDD source");
        expect(document).toBeDefined();
        expect(restored.documents.find(({ file }) => file === target.file)).toEqual(document);
        expect(restored.chunks).toContainEqual(expect.objectContaining({ id: providerFile.root, file: providerFile.file, role: "root" }));
        expect(restored.artifacts).toContainEqual(providerBinding);
        expect(restored.edges).toEqual(expect.arrayContaining([dependency, providerDetails]));
        expect(restored.dependencyUses).toEqual(expect.arrayContaining([use, externalUse]));
        expect(restored.documents.some(({ file }) => file === siblingFile.file)).toBe(false);
        expect(restored.artifacts.some(({ owner }) => owner === siblingFile.root)).toBe(false);
      }
    };
    await expectRestored(full, full.current.history!.batches.at(-1)!.id);

    const input = { project: fixture.project, layer: "tdd" as const, request: fixture.request, scope: target.scope };
    const indexedDiscussion = e2Data(await reviewLayer(input), "normal indexed TDD discussion of its accepted source");
    const fullDiscussion = e2Data(await reviewLayerInContext(input, full), "full TDD discussion of the same accepted source");
    const publicSource = e2Data(readChunk({ snapshot: full.current.semantic, chunk: provider,
      projection: "public-interface" }), "read the exact full provider interface");
    if (publicSource.state !== "present") throw new Error("The actual records provider lacks its public interface");
    const original = Buffer.from(publicSource.content, "utf8");
    const sections = (discussion: Discussion, view: "before" | "current") => {
      const items = discussion.input.items.filter((item) => item.view === view);
      expect(items.some((item) => e2ItemCovers(item, sibling) || item.source.file === siblingFile.file ||
        item.source.file === providerFile.file || item.content.includes(siblingPayload))).toBe(false);
      const projected = items.filter((item) => item.projection === "public-interface" && item.source.chunk === provider);
      expect(projected).toHaveLength(3);
      return [method, result, payload].map((declaration, index) => {
        const section = projected.find(({ content }) => content.includes(declaration));
        if (section?.ranges === undefined) throw new Error("Missing the exact provider section for " + declaration);
        expect(section.source).toEqual(publicSource.source);
        expect(section.reasons).toContain((index === 0 ? "public dependency " : "dependency type closure ") + provider);
        expect(Buffer.concat(section.ranges.map(([start, end]) => original.subarray(start, end))).toString("utf8")).toBe(section.content);
        const { source, content, ranges, roles, reasons } = section;
        return { source, content, ranges, roles, reasons };
      });
    };
    const expected = sections(indexedDiscussion, "current");
    expect(new Set(expected.map(({ ranges }) => JSON.stringify(ranges))).size).toBe(3);
    expect(sections(indexedDiscussion, "before")).toEqual(expected);
    expect(sections(fullDiscussion, "current")).toEqual(expected);
    expect(sections(fullDiscussion, "before")).toEqual(expected);

    const ancestor = full.current.semantic.chunks.find(({ id }) => id === E2_FSD_RESPONSIBILITY)!;
    expect(ancestor.content).toContain(externalDeclaration);
    for (const discussion of [indexedDiscussion, fullDiscussion]) {
      for (const view of ["before", "current"] as const) {
        const ownContract = discussion.input.items.filter((item) => item.view === view &&
          item.source.chunk === ancestor.id && item.roles.includes("ancestor"));
        expect(ownContract).toEqual([expect.objectContaining({
          source: ancestor.source, view, projection: "full", content: ancestor.content,
          roles: ["ancestor"], reasons: [`structural ancestor ${ancestor.id}`],
        })]);
      }
    }

    const foreign = full.current.semantic.chunks.find(({ id }) => id === providerFile.root)!;
    const apply = { project: fixture.project, layer: "tdd" as const, request: fixture.request,
      contextToken: indexedDiscussion.contextToken };
    const beforeRejected = treeSnapshot(fixture.root);
    const rejected = e2Failure(await applyLayerDecision({ ...apply, changes: { graph: e2EmptyGraphDelta(), decisions: [{
      id: foreign.id, action: "modify", before: e2SourceRef(full.current.semantic, foreign.id),
      content: foreign.content + "\nChange a separate implementation design.\n", reason: "A navigation-only owner is outside the current file.",
    }] } }), "SPEC_INVALID");
    expect(rejected.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
      expect.objectContaining({ file: target.file, chunk: foreign.id }),
    ]) });
    expect(treeSnapshot(fixture.root)).toEqual(beforeRejected);

    const rootDesign = full.current.semantic.chunks.find(({ id }) => id === target.root)!;
    const copiedInterface = rootDesign.content + "\n### 对外接口\n\n" + clause("readRecord", method) + "\n";
    const copied = e2Failure(await applyLayerDecision({ ...apply, changes: {
      graph: e2EmptyGraphDelta(), decisions: e2SparseDecisions({ discussion: indexedDiscussion, snapshot: full.current.semantic,
        modifications: { [target.root]: copiedInterface } }),
    } }), "MUTATION_CONFLICT");
    expect(copied.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
      expect.objectContaining({ file: target.file, chunk: target.root, field: "changes.decisions.content",
        message: expect.stringContaining(provider) }),
    ]) });
    expect(copied.error).toContain(method);
    expect(treeSnapshot(fixture.root)).toEqual(beforeRejected);

    expect(e2Data(await applyLayerDecision({ ...apply, changes: { graph: e2EmptyGraphDelta(), decisions: [] } }),
      "accept the full TDD discussion with an empty difference")).toMatchObject({ changed: [], retained: [] });
    const retained = await readFull();
    expect(retained.current.history).toEqual(full.current.history);
    expect(retained.current.semantic.documents).toEqual(full.current.semantic.documents);
    await expectRestored(retained, null);
    const acceptedDiscussion = e2Data(await reviewLayer(input), "discuss the accepted sources again without extra selections");
    for (const view of ["before", "current"] as const) expect(sections(acceptedDiscussion, view)).toEqual(expected);
    e25ExpectDiscussionSource(acceptedDiscussion, "before", retained.current.semantic, target.root);
    e25ExpectDiscussionSource(acceptedDiscussion, "current", retained.current.semantic, target.test);
    expect((await c21Impacts(fixture)).filter(({ file }) => file === target.file)).toEqual([]);
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm all accepted designs").phase)
      .toBe("tdd-confirm");

    const delivery = e2Data(await prepareGeneration({ project: fixture.project, tdd: target.file, output: "memory" }),
      "prepare generation from the retained qualified contracts");
    if (delivery.mode !== "prepare") throw new Error("Expected a delivery for the new artifact");
    const artifact = e2ProjectPath(fixture, target.target);
    fs.mkdirSync(path.dirname(artifact), { recursive: true });
    const artifactBytes = "export const readRecordId = (id: string) => id;\n";
    fs.writeFileSync(artifact, artifactBytes, "utf8");
    const recorded = e2Data(await completeGeneration({ project: fixture.project, generationToken: delivery.delivery.token,
      changedFiles: [target.target] }), "record the actual generated artifact");
    if (recorded.mode !== "result") throw new Error("Expected a receipt for the generated bytes");
    expect(recorded.receipt).toMatchObject({ owner: target.root, target: target.target, artifactSha256: e2Sha256(artifactBytes) });
    expect(e2Data(await reopenLayer({ project: fixture.project, layer: "tdd" }), "reopen the same TDD design").phase)
      .toBe("tdd-creating");
    expect((await c21DecideFile({ fixture, layer: "tdd", scope: target.scope })).applied.changed).toEqual([]);
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm unchanged qualified sources for reuse").phase)
      .toBe("tdd-confirm");
    const records = e2Data(await readGenerationRecords({ project: fixture.project, version: retained.current.semantic.version,
      owner: target.root, mode: "current" }), "read the confirmed reuse of the ordinary artifact");
    expect(records.reuses.filter(({ active }) => active)).toEqual([expect.objectContaining({
      owner: target.root, ownerFile: target.file, target: target.target, artifactSha256: e2Sha256(artifactBytes),
    })]);
    expect(fs.readFileSync(artifact, "utf8")).toBe(artifactBytes);
  });

  it("restores qualified alias owners after empty and modified top-level and recursive FSD module TEST decisions", { timeout: 180_000 }, async () => {
    const fixture = await e2OpenFixture({ graph: "ait-specgraph/2" });
    await e2CreatePrdAndConfirm(fixture);
    const provider = `${E2_FSD_ROOT}:records`;
    const sibling = `${E2_FSD_ROOT}:shadow`;
    const api = "export function orchestrate(input: string, options?: RecordResult): Promise<string>;";
    // The named public entry and the defining responsibility have different artifact owners.
    const publicEntry = "src/e2-record-api.ts";
    const result = "export type RecordResult = { payload: e2_record_api.RecordPayload; previous?: RecordPayload };";
    const payload = "export type RecordPayload = { id: string };";
    const clause = (symbol: string, declaration: string, entry?: string) => [
      "#### `" + symbol + "`",
      "| 项目 | 规约 |",
      "| --- | --- |",
      "| 完整声明 | `" + declaration + "` |",
      ...(entry === undefined ? [] : ["| 入口取得与运行环境 | 由 `" + entry + "` 重导出该类型。 |"]),
      "| 行为 | 保留回执的原始标识。 |",
      "",
    ].join("\n");
    const dependency: Specs.Edge = { src: E2_FSD_RESPONSIBILITY, dst: provider, rel: "depends_on" };
    const use = { consumer: E2_FSD_RESPONSIBILITY, provider, symbols: ["RecordResult"],
      boundaryConsumer: E2_FSD_RESPONSIBILITY, boundaryProvider: provider };
    const publicApi = { boundary: E2_FSD_RESPONSIBILITY, symbol: "orchestrate", definition: E2_FSD_RESPONSIBILITY,
      implementation: E2_FSD_RESPONSIBILITY, projectPublic: true as const };
    const root = e2RootFsdChanges();
    const parent = root.decisions.find(({ id }) => id === E2_FSD_RESPONSIBILITY);
    if (parent?.action !== "add") throw new Error("Missing the actual parent responsibility");
    parent.content = e2FsdChunk(parent.id, "批次编排", "按原始标识处理批次。", clause("orchestrate", api));
    root.graph.add = [{ src: E2_PRD_ROOT, dst: E2_FSD_ROOT, rel: "derives" }, dependency];
    root.graph.nodes.set.push(e2Node(provider, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"),
      e2Node(sibling, E2_FSD_FILE, "fsd", E2_FSD_ROOT, "responsibility"));
    root.decisions.push(
      e2AddDecision(provider, E2_FSD_FILE, e2FsdChunk(provider, "真实记录类型", "提供回执类型。", [
        clause("readRecord", "export function readRecord(input: string): Promise<string>;"),
        clause("RecordResult", result), clause("RecordPayload", payload, publicEntry),
      ].join("\n")), E2_FSD_TEST, "登记真正供模块验收调用的记录类型"),
      e2AddDecision(sibling, E2_FSD_FILE, e2FsdChunk(sibling, "独立旁支", "提供独立类型。", [
        clause("readShadow", "export function readShadow(input: string): Promise<string>;"),
        clause("RecordPayload", "export type RecordPayload = { shadowOnly: number };"),
      ].join("\n")), provider, "建立同一类型短名的独立提供方"),
    );
    root.graph.interfaceExports.set.push(publicApi,
      ...["readRecord", "RecordResult", "RecordPayload"].map((symbol) => ({ boundary: provider, symbol, definition: provider, implementation: provider })),
      { boundary: sibling, symbol: "RecordPayload", definition: sibling, implementation: sibling });
    root.graph.dependencyUses.set.push(use);
    root.graph.artifactBindings.set.push({ owner: E2_FSD_TEST, target: V048_ROOT_TEST_FILE });
    const rootCoverage: Specs.TestCoverage = { test: E2_FSD_TEST, kind: "module",
      subjects: [E2_FSD_RESPONSIBILITY, provider, sibling], childTests: [], unitTargets: [], testTdds: [],
      requiredRuns: [{ id: "records_root_module", scenario: null }] };
    root.graph.testCoverage.set.push(rootCoverage);
    await e2ReviewAndApply({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE, changes: root });

    const child = e2ChildFsdChanges();
    const implementation = child.decisions.find(({ id }) => id === E2_CHILD_RESPONSIBILITY);
    if (implementation?.action !== "add") throw new Error("Missing the actual child responsibility");
    implementation.content = e2FsdChunk(implementation.id, "叶模块职责", "细化已登记的批次编排入口。",
      "export function runLayer(input: string): Promise<string>;");
    child.graph.artifactBindings.set.push({ owner: E2_CHILD_TEST, target: V048_LEAF_TEST_FILE });
    child.graph.testCoverage.set.push({ ...rootCoverage, childTests: [E2_CHILD_TEST] }, {
      test: E2_CHILD_TEST, kind: "module", subjects: [E2_CHILD_RESPONSIBILITY], childTests: [], unitTargets: [], testTdds: [],
      requiredRuns: [{ id: "records_child_module", scenario: null }],
    });
    await e2ReviewAndApply({ fixture, layer: "fsd", scope: C21_CHILD_SCOPE, changes: child });
    const { context } = await e2ReviewContext(fixture);
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "fsd", review: e4BirthReview(context) }),
      "confirm the actual module contracts").phase).toBe("fsd-confirm");

    const providerFile = await v048MigrationFilePlan(fixture, "[TDD]-e2_records", provider, "src/e2-records.ts", 2);
    await e4ApplyBirth(fixture, providerFile);
    const shadowFile = await v048MigrationFilePlan(fixture, "[TDD]-e2_shadow_records", sibling, publicEntry, 2);
    await e4ApplyBirth(fixture, shadowFile);
    await executeOperation(fixture.project.cwd, "fsd.revert", {});

    for (const { scope, test, testFile, parentEdge } of [
      { scope: C21_ROOT_SCOPE, test: E2_FSD_TEST, testFile: V048_ROOT_TEST_FILE, parentEdge: root.graph.add[0]! },
      { scope: C21_CHILD_SCOPE, test: E2_CHILD_TEST, testFile: V048_LEAF_TEST_FILE, parentEdge: child.graph.add[0]! },
    ]) {
      const request = { project: fixture.project, layer: "fsd" as const, request: fixture.request, scope };
      for (const edit of ["验收公开批次入口时验证嵌套回执标识。", undefined] as const) {
        const before = await v028Current(fixture);
        const original = before.semantic.chunks.find(({ id }) => id === test)!.content;
        const content = edit === undefined ? original : original.replace("\n### 对外接口\n", `\n${edit}\n\n### 对外接口\n`);
        const { applied } = await e2ReviewAndApply({ fixture, layer: "fsd", scope, changes: (discussion) => ({
          graph: e2EmptyGraphDelta(), decisions: e2SparseDecisions({ discussion, snapshot: before.semantic,
            modifications: edit === undefined ? {} : { [test]: content } }),
        }) });
        expect(applied).toMatchObject({ mode: "applied", changed: edit === undefined ? [] : [test] });
        const full = e2Data(await readLayerCommandContext({ project: fixture.project }), "read the complete accepted FSD state");
        const current = full.current.semantic;
        const accepted = (await e25Working(fixture)).acceptedFiles.find(({ file }) => file === scope.file);
        if (accepted === undefined) throw new Error(`Missing the accepted FSD source for ${scope.file}`);
        expect(accepted).toMatchObject({ layer: "fsd", batchId: edit === undefined ? null : full.current.history!.batches.at(-1)!.id });
        if (edit === undefined) expect(full.current.history).toEqual(before.history);
        const target = current.chunks.find(({ id }) => id === test)!;
        expect(target.content).toBe(content);

        const indexed = e2Data(await readMutationSnapshot({ project: fixture.project, version: current.version,
          scope: { files: [], ids: [] } }), "read the index for the same accepted FSD state");
        const reference = { project: fixture.project, version: fixture.version, source: accepted.source };
        const contracts = current.interfaceExports.filter(({ boundary, symbol }) =>
          boundary === provider && (symbol === "RecordResult" || symbol === "RecordPayload") ||
          boundary === publicApi.boundary && symbol === publicApi.symbol);
        expect(contracts).toHaveLength(3);
        for (const observed of [full.current, indexed]) {
          const restored = e2Data(await readLayerSource(reference, observed), "restore one actual module TEST acceptance");
          expect(restored.chunks.find(({ id }) => id === test)).toEqual(target);
          expect(restored.documents.find(({ file }) => file === scope.file))
            .toEqual(current.documents.find(({ file }) => file === scope.file));
          expect(restored.chunks.find(({ id }) => id === providerFile.root))
            .toMatchObject({ file: providerFile.file, layer: "tdd", role: "root" });
          expect(restored.edges).toEqual(expect.arrayContaining([parentEdge, dependency,
            { src: provider, dst: providerFile.root, rel: "details" }]));
          expect(restored.artifacts).toEqual(expect.arrayContaining([
            { owner: test, target: testFile }, { owner: providerFile.root, target: providerFile.target },
          ]));
          expect(restored.interfaceExports).toEqual(expect.arrayContaining(contracts));
          expect(restored.dependencyUses).toContainEqual(use);
          expect(restored.artifacts.some(({ owner }) => owner === shadowFile.root)).toBe(false);
          expect(restored.documents.some(({ file }) => file === shadowFile.file)).toBe(false);
        }

        const completeDiscussion = e2Data(await reviewLayerInContext(request, full), "read the accepted source against the complete graph");
        const indexedDiscussion = e2Data(await reviewLayer(request), "read the same acceptance through the normal indexed discussion");
        const sections = (discussion: Discussion, view: "before" | "current") => ([
          [publicApi.definition, api, `test scope ${publicApi.definition}`],
          [provider, result, `dependency type closure ${provider}`],
          [provider, payload, `dependency type closure ${provider}`],
        ] as const).map(([chunk, declaration, reason]) => {
          const item = discussion.input.items.find((candidate) => candidate.view === view && candidate.source.chunk === chunk &&
            candidate.projection === "public-interface" && candidate.content.includes(declaration) && candidate.reasons.includes(reason));
          if (item === undefined) throw new Error(`Missing ${view} module contract ${declaration} for ${test}`);
          expect(item.roles).toContain(chunk === provider ? "dependency" : "test");
          return { source: item.source, content: item.content, ranges: item.ranges, roles: item.roles, reasons: item.reasons };
        });
        const expected = sections(completeDiscussion, "current");
        const providerText = e2Data(readChunk({ snapshot: current, chunk: provider, projection: "public-interface" }), "read the full provider interface");
        if (providerText.state !== "present") throw new Error("Missing actual provider declarations");
        for (const section of expected.slice(1)) {
          if (section.ranges === undefined) throw new Error("Nested declarations must retain their separate byte ranges");
          const bytes = Buffer.from(providerText.content, "utf8");
          expect(section.source).toEqual(providerText.source);
          expect(Buffer.concat(section.ranges.map(([start, end]) => bytes.subarray(start, end))).toString("utf8")).toBe(section.content);
        }
        expect(expected[1]!.ranges).not.toEqual(expected[2]!.ranges);
        for (const discussion of [completeDiscussion, indexedDiscussion]) {
          expect(sections(discussion, "current")).toEqual(expected);
          expect(sections(discussion, "before")).toEqual(expected);
          for (const view of ["before", "current"] as const) e25ExpectDiscussionSource(discussion, view, current, test);
          expect(discussion.input.items.some((item) => item.source.file.startsWith("tdd/") ||
            item.coveredChunks.some(({ file }) => file.startsWith("tdd/")) ||
            item.projection === "public-interface" && item.source.chunk === sibling)).toBe(false);
        }
      }
    }
    const pending = await c21Impacts(fixture);
    expect(pending.filter(({ file }) => file === E2_FSD_FILE || file === E2_CHILD_FSD_FILE)).toEqual([]);
    const finalReview = e4BirthReview((await e2ReviewContext(fixture)).context);
    expect(e2Data(await confirmLayer({ project: fixture.project, layer: "fsd", review: finalReview }),
      "confirm the full saved module TEST decisions")).toMatchObject({ phase: "fsd-confirm", interfaceReview: { state: "valid" } });
  });

  it("corrects an existing child from its confirmed parent while a sibling module has a real pending change", { timeout: 90_000 }, async () => {
    const fixture = await v048CreateFsdFixture("decompose");
    const { cwd } = fixture.project;
    const opening = await v028Current(fixture);
    const before = opening.semantic;
    const openingPrd = opening.history!.batches.find(({ validation }) => validation.stage === "prd")!;
    const initialConfirmation = e2ReadLedger(fixture).confirmations!.find(({ layer }) => layer === "prd")!;
    const originalAudit = before.chunks.find(({ id }) => id === V050_AUDIT_REQUIREMENT)!;
    const parent = before.chunks.find(({ id }) => id === E2_FSD_RESPONSIBILITY)!;
    const auditParent = before.chunks.find(({ id }) => id === V050_AUDIT_PARENT)!;
    const original = before.chunks.find(({ id }) => id === E2_CHILD_RESPONSIBILITY)!;
    expect(original.content).toContain(V048_CHILD_DEVIATION);
    const corrected = original.content.replace(V048_CHILD_DEVIATION, V048_PARENT_CLAUSE);

    await executeOperation(cwd, "prd.revert", {});
    const openPrd = treeSnapshot(fixture.root);
    await expect(v048Analyze(fixture, "fsd.decompose", V048_CHILD_SCOPE)).rejects.toMatchObject({ code: "PHASE_NOT_OPEN" });
    expect(treeSnapshot(fixture.root)).toEqual(openPrd);
    const prd = await v048Analyze(fixture, "prd.create", V048_PRD_SCOPE);
    const changedRequirement = e2PrdRequirementContent("审计必须记录原始批次标识").replaceAll(E2_PRD_REQUIREMENT, V050_AUDIT_REQUIREMENT);
    expect(await v048Apply(fixture, "prd.create", V048_PRD_SCOPE, prd, [v048Modify(prd, V050_AUDIT_REQUIREMENT, changedRequirement)]))
      .toMatchObject({ file: E2_PRD_FILE, chunks: [V050_AUDIT_REQUIREMENT] });
    const auditPrdBatch = (await v028Current(fixture)).history!.batches.at(-1)!;
    const confirmed = await executeOperation(cwd, "prd.confirm", {}) as LayerConfirmResult;
    expect(confirmed).toMatchObject({ phase: "prd-confirm", confirmed_batches: expect.arrayContaining([auditPrdBatch.id]) });
    const auditConfirmation = e2ReadLedger(fixture).confirmations!.filter(({ layer }) => layer === "prd").at(-1)!;
    expect(auditConfirmation.id).not.toBe(initialConfirmation.id);
    expect(auditConfirmation.changes.map(({ id }) => id)).toEqual([auditPrdBatch.id]);
    const top = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    const prdChanges = top.evolution.upstream_changes!;
    const initialPrdChunks = before.chunks.filter(({ layer }) => layer === "prd");
    expect(prdChanges).toHaveLength(initialPrdChunks.length + 1);
    const openingChanges = prdChanges.filter(({ batch_id }) => batch_id === openingPrd.id);
    expect(openingChanges).toHaveLength(initialPrdChunks.length);
    expect(openingChanges).toEqual(expect.arrayContaining(initialPrdChunks.map(({ id, content }) => expect.objectContaining({
      source_id: id, before: null, after: content, source_revision: initialConfirmation.beforeRevision,
      revision: initialConfirmation.afterRevision, target_ids: [],
    }))));
    expect(prdChanges.filter(({ batch_id }) => batch_id === auditPrdBatch.id)).toEqual([
      expect.objectContaining({ source_id: V050_AUDIT_REQUIREMENT, before: originalAudit.content, after: changedRequirement,
        source_revision: auditConfirmation.beforeRevision, revision: auditConfirmation.afterRevision, target_ids: [E2_FSD_ROOT] }),
    ]);
    const topTargets = top.evolution.pending.filter(({ file }) => file === E2_FSD_FILE).flatMap(({ targets }) => targets ?? []);
    expect(topTargets).toEqual([{
      id: E2_FSD_ROOT, state: "ready", blocked_by: [], sources: [
        { source_id: V050_AUDIT_REQUIREMENT, batch_id: auditPrdBatch.id, confirmation_id: auditConfirmation.id },
      ],
    }]);
    const auditParentAfter = e2FsdChunk(auditParent.id, "审计职责", "记录每个批次的审计事件及原始批次标识。");
    expect(await v048Apply(fixture, "fsd.create", V048_FSD_SCOPE, top, [v048Modify(top, auditParent.id, auditParentAfter)]))
      .toMatchObject({ file: E2_FSD_FILE, chunks: [auditParent.id] });
    const auditFsdBatch = (await v028Current(fixture)).history!.batches.at(-1)!;

    const audit = await v048Analyze(fixture, "fsd.decompose", V050_AUDIT_SCOPE);
    expect(audit.evolution.pending).toContainEqual(expect.objectContaining({ file: V050_AUDIT_FILE,
      causes: expect.arrayContaining([V050_AUDIT_ROOT]) }));
    expect(audit.evolution.upstream_changes!.filter(({ batch_id }) => batch_id === auditPrdBatch.id)).toEqual([
      expect.objectContaining({ source_id: V050_AUDIT_REQUIREMENT, before: originalAudit.content, after: changedRequirement,
        source_revision: auditConfirmation.beforeRevision, revision: auditConfirmation.afterRevision, target_ids: [V050_AUDIT_ROOT] }),
    ]);
    expect(audit.evolution.upstream_changes!.filter(({ batch_id }) => batch_id === auditFsdBatch.id)).toEqual([
      expect.objectContaining({ source_id: auditParent.id, before: auditParent.content,
        after: auditParentAfter, target_ids: [V050_AUDIT_ROOT] }),
    ]);
    const settledParent = (await v028Current(fixture)).semantic;
    const image = treeSnapshot(fixture.root);
    await expect(v048Analyze(fixture, "fsd.decompose", { ...V048_CHILD_SCOPE, parentSplit: V050_AUDIT_PARENT }))
      .rejects.toMatchObject({ code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
    expect(treeSnapshot(fixture.root)).toEqual(image);

    const child = await v048Analyze(fixture, "fsd.decompose", V048_CHILD_SCOPE);
    expect(child.evolution.upstream_changes).toEqual([]);
    expect(child.evolution.relations).toContainEqual({ src: parent.id, dst: E2_CHILD_FSD_ROOT, rel: "decomposes" });
    expect(child.evolution.sources).toContainEqual(expect.objectContaining({ id: parent.id, file: parent.file,
      view: "current", hash: parent.source.sha256, content: parent.content }));
    expect(child.evolution.pending.some(({ file, causes }) => file === E2_CHILD_FSD_FILE || causes.includes(parent.id))).toBe(false);
    expect(child.evolution.required_decisions, "the unaffected confirmed parent permits correction of its own child")
      .toContainEqual({ id: original.id, before_hash: original.source.sha256 });
    expect(await v048Apply(fixture, "fsd.decompose", V048_CHILD_SCOPE, child, [v048Modify(child, original.id, corrected)]))
      .toMatchObject({ mode: "written", file: E2_CHILD_FSD_FILE, src: parent.id, dst: E2_CHILD_FSD_ROOT, rel: "decomposes",
        evolution: { decisions: [{ id: original.id, action: "modify" }] } });
    const childResult = await v028Current(fixture), after = childResult.semantic;
    expect(after.chunks.find(({ id }) => id === original.id)?.content).toBe(corrected);
    expect(after.documents.filter(({ file }) => file !== E2_CHILD_FSD_FILE))
      .toEqual(settledParent.documents.filter(({ file }) => file !== E2_CHILD_FSD_FILE));
    expect(after.edges).toEqual(settledParent.edges);
    expect(after.testCoverage).toEqual(settledParent.testCoverage);
    expect((await v048Analyze(fixture, "fsd.decompose", V050_AUDIT_SCOPE)).evolution.pending)
      .toContainEqual(expect.objectContaining({ file: V050_AUDIT_FILE, causes: expect.arrayContaining([V050_AUDIT_ROOT]) }));

    const childAcceptance = (await e25Working(fixture)).acceptedFiles.find(({ file }) => file === E2_CHILD_FSD_FILE);
    const auditRoot = settledParent.chunks.find(({ id }) => id === V050_AUDIT_ROOT)!;
    const auditContent = auditRoot.content.replace("细化独立审计职责。", "细化独立审计职责并记录原始批次标识。");
    expect(await v048Apply(fixture, "fsd.decompose", V050_AUDIT_SCOPE, audit, [v048Modify(audit, auditRoot.id, auditContent)]))
      .toMatchObject({ mode: "written", file: V050_AUDIT_FILE, evolution: { decisions: [{ id: auditRoot.id, action: "modify" }] } });
    const afterAudit = await v028Current(fixture);
    expect(afterAudit.history?.batches.at(-1)).toMatchObject({ baseRevision: childResult.revision });
    expect(afterAudit.semantic.chunks.find(({ id }) => id === auditRoot.id)?.content).toBe(auditContent);
    expect(afterAudit.semantic.documents.filter(({ file }) => file !== V050_AUDIT_FILE))
      .toEqual(after.documents.filter(({ file }) => file !== V050_AUDIT_FILE));
    expect((await e25Working(fixture)).acceptedFiles.find(({ file }) => file === E2_CHILD_FSD_FILE)).toEqual(childAcceptance);
    expect((await c21Impacts(fixture)).filter(({ file }) => file === E2_CHILD_FSD_FILE)).toEqual([]);

    await executeOperation(cwd, "prd.revert", {});
    const prdForParent = await v048Analyze(fixture, "prd.create", V048_PRD_SCOPE);
    const changedWorkflow = e2PrdRequirementContent("重试结束后在第一份回执附上重试结果");
    expect(await v048Apply(fixture, "prd.create", V048_PRD_SCOPE, prdForParent, [v048Modify(prdForParent, E2_PRD_REQUIREMENT, changedWorkflow)]))
      .toMatchObject({ file: E2_PRD_FILE, chunks: [E2_PRD_REQUIREMENT] });
    expect(await executeOperation(cwd, "prd.confirm", {})).toMatchObject({ phase: "prd-confirm" });
    const pendingParent = await v048Analyze(fixture, "fsd.create", V048_FSD_SCOPE);
    expect(pendingParent.evolution.upstream_changes).toContainEqual(expect.objectContaining({
      source_id: E2_PRD_REQUIREMENT, after: changedWorkflow, target_ids: [E2_FSD_ROOT],
    }));
    expect(pendingParent.evolution.required_decisions).toContainEqual({ id: parent.id, before_hash: parent.source.sha256 });
    const stillPending = await v048Analyze(fixture, "fsd.decompose", V048_CHILD_SCOPE);
    expect(stillPending.evolution.required_decisions.some(({ id }) => id === original.id)).toBe(false);
    const acceptedChild = after.chunks.find(({ id }) => id === original.id)!;
    const pendingImage = treeSnapshot(fixture.root);
    await expect(v048Apply(fixture, "fsd.decompose", V048_CHILD_SCOPE, stillPending, [{
      id: original.id, action: "modify", before_hash: acceptedChild.source.sha256,
      content: corrected + "\n在第一份回执附上重试结果。\n", reason: "父模块尚未处置新需求时申请子设计修订",
    }])).rejects.toMatchObject({ code: "SPEC_INVALID", details: { effect: "none" } });
    expect(treeSnapshot(fixture.root)).toEqual(pendingImage);
  });
});

describe("unit_layer_selection | current pending and accepted sources", () => {
  it("delivers two unconsumed confirmations of the same requirement in confirmed order", { timeout: 60_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    const before = e2PrdRequirementContent();
    const intermediate = e2PrdRequirementContent("已确认的第一次修改");
    const latest = e2PrdRequirementContent("已确认的第二次修改");
    const draft = e2PrdRequirementContent("同一确认区间内先写入的草稿");
    for (const contents of [[draft, intermediate], [latest]]) {
      e2Data(await reopenLayer({ project: fixture.project, layer: "prd" }), "reopen the current PRD");
      for (const content of contents) {
        const current = await v028Current(fixture);
        await e2ReviewAndApply({ fixture, layer: "prd", scope: { kind: "prd", file: E2_PRD_FILE }, changes: (discussion) => ({
          decisions: e2SparseDecisions({ discussion, snapshot: current.semantic, modifications: { [E2_PRD_REQUIREMENT]: content } }),
          graph: e2EmptyGraphDelta(),
        }) });
      }
      expect(e2Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm the selected requirement").phase).toBe("prd-confirm");
    }
    const bytes = treeSnapshot(fixture.root);
    const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_ROOT_SCOPE }), "review both confirmed changes before accepting the FSD file");
    const records = discussion.input.upstreamChanges.filter(({ source }) => source === E2_PRD_REQUIREMENT);
    expect(records.map((change) => ({ before: change.before?.content, after: change.after?.content, targets: change.targetChunks }))).toEqual([
      { before, after: intermediate, targets: [E2_FSD_RESPONSIBILITY] },
      { before: intermediate, after: latest, targets: [E2_FSD_RESPONSIBILITY] },
    ]);
    expect(new Set(records.map(({ confirmationId }) => confirmationId)).size).toBe(2);
    expect(records.every(({ confirmationId }) => confirmationId !== null)).toBe(true);
    const confirmations = e2ReadLedger(fixture).confirmations!.filter(({ layer }) => layer === "prd").slice(-2);
    expect(records.map(({ confirmationId, batchId, beforeRevision, afterRevision }) =>
      ({ confirmationId, batchId, beforeRevision, afterRevision }))).toEqual(confirmations.map((record) => ({
      confirmationId: record.id, batchId: record.changes.at(-1)!.id,
      beforeRevision: record.beforeRevision, afterRevision: record.afterRevision,
    })));
    expect(treeSnapshot(fixture.root)).toEqual(bytes);
    const accepted = e2Data(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
      contextToken: discussion.contextToken, changes: { decisions: [], graph: e2EmptyGraphDelta() } }), "accept both sources for the existing FSD design");
    expect(accepted.changed).toEqual([]);
    const again = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_ROOT_SCOPE }), "reread the FSD discussion after accepting both confirmations");
    expect(again.input.upstreamChanges.filter(({ source }) => source === E2_PRD_REQUIREMENT)).toEqual([]);
    expect(e2ReadLedger(fixture).acceptedFiles.find(({ file }) => file === E2_FSD_FILE)?.confirmationSources)
      .toEqual(expect.arrayContaining(confirmations.map(({ id }) => expect.objectContaining({
        confirmationId: id, source: E2_PRD_REQUIREMENT, target: E2_FSD_RESPONSIBILITY,
      }))));
  });

  it("keeps a same-ID migrated PRD source immutable while later current decisions consume its accepted design", { timeout: 120_000 }, async () => {
    const fixture = await e2LegacyMigrationFixture();
    const file = `prd/${E2_LEGACY_PRD_ROOT}.md`, requirement = `${E2_LEGACY_PRD_ROOT}:workflow`;
    const sourceIds = [E2_LEGACY_PRD_ROOT, E2_LEGACY_REQ_A, E2_LEGACY_REQ_B];
    const original = structuredClone(fixture.openedMigration.semantic.migration!);
    const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "prd", request: fixture.request,
      scope: { kind: "prd", file }, includeChunks: sourceIds }), "complete same-ID original PRD discussion");
    const graph = e2EmptyGraphDelta();
    graph.nodes.set.push(e2Node(E2_LEGACY_PRD_ROOT, file, "prd", null, "root"),
      e2Node(requirement, file, "prd", E2_LEGACY_PRD_ROOT, "responsibility"));
    const changes: Specs.ChangeSet = { graph, decisions: [
      e2AddDecision(E2_LEGACY_PRD_ROOT, file,
        e2PrdRootContent("保留原根身份并形成完整当前设计").replaceAll(E2_PRD_ROOT, E2_LEGACY_PRD_ROOT),
        null, "先建立实际不存在的同ID当前根，旧迁移来源仍须独立处置"),
      e2AddDecision(requirement, file, e2PrdRequirementContent("同ID迁移承接两项旧需求").replaceAll(E2_PRD_REQUIREMENT, requirement),
        E2_LEGACY_PRD_ROOT, "明确归并两项旧需求"),
    ], migration: { protocol: "spec-migration/1", artifacts: [], auxiliary_files: [], chunks: [
      e2MigrationDisposition(discussion, E2_LEGACY_REQ_A, [requirement]),
      e2MigrationDisposition(discussion, E2_LEGACY_REQ_B, [requirement]),
    ] } };
    expect(discussion.input.items.filter((item) => item.view === "current" && item.source.file === file)).toEqual([]);
    for (const id of sourceIds) expect(discussion.input.items.some((item) =>
      item.view === "before" && e2ItemCovers(item, id))).toBe(true);
    e2Data(await applyLayerDecision({ project: fixture.project, layer: "prd", request: fixture.request,
      contextToken: discussion.contextToken, includeChunks: sourceIds, changes }), "real same-ID active PRD birth");
    const born = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "same-ID active birth leaves immutable root source pending");
    expect(born.semantic.migration?.sourceChunks).toEqual(original.sourceChunks);
    expect(born.semantic.migration?.sourceDocuments).toEqual(original.sourceDocuments);
    expect(born.semantic.chunks.filter((chunk) => chunk.id === E2_LEGACY_PRD_ROOT)).toHaveLength(1);
    expect(born.history!.batches.at(-1)!.changes.decisions.find((decision) => decision.id === E2_LEGACY_PRD_ROOT)?.action).toBe("add");
    expect(born.semantic.migration?.dispositions.chunks.some((entry) => entry.source_id === E2_LEGACY_PRD_ROOT)).toBe(false);
    const birthState = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }),
      "migration source completeness after real same-ID birth");
    expect(birthState.migration?.pendingSourceIds).toContain(E2_LEGACY_PRD_ROOT);
    for (const id of [E2_LEGACY_REQ_A, E2_LEGACY_REQ_B]) expect(birthState.migration?.pendingSourceIds).not.toContain(id);

    const replacement = e2Data(await reviewLayer({ project: fixture.project, layer: "prd", request: fixture.request,
      scope: { kind: "prd", file }, includeChunks: [E2_LEGACY_PRD_ROOT] }), "discuss exact old root after its active replacement exists");
    expect(replacement.input.requiredDecisions).toEqual([E2_LEGACY_PRD_ROOT, requirement].sort());
    e25ExpectDiscussionSource(replacement, "current", born.semantic, E2_LEGACY_PRD_ROOT);
    const originalDocument = original.sourceDocuments.find((document) => document.file === file)!;
    expect(replacement.input.items.some((item) => item.view === "before" && item.projection === "document"
      && e2ItemCovers(item, E2_LEGACY_PRD_ROOT) && item.content === originalDocument.content)).toBe(true);
    const settled = e2Data(await applyLayerDecision({ project: fixture.project, layer: "prd", request: fixture.request,
      contextToken: replacement.contextToken, includeChunks: [E2_LEGACY_PRD_ROOT], changes: {
        graph: e2EmptyGraphDelta(), decisions: [], migration: { protocol: "spec-migration/1", artifacts: [], auxiliary_files: [], chunks: [
          e2MigrationDisposition(replacement, E2_LEGACY_PRD_ROOT, [E2_LEGACY_PRD_ROOT]),
        ] },
      } }), "settle the exact immutable source for the same-ID current root");
    expect(settled.retained).toEqual([]);
    const first = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "same-ID current and immutable original views");
    expect(first.semantic.documents).toEqual(born.semantic.documents);
    expect(first.semantic.migration?.dispositions.chunks).toEqual(expect.arrayContaining(sourceIds.map((id) =>
      expect.objectContaining({ source_id: id, action: "replace", target_ids: [id === E2_LEGACY_PRD_ROOT ? E2_LEGACY_PRD_ROOT : requirement] }))));
    expect(e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }),
      "same-ID migration root explicitly settled").migration?.pendingSourceIds).not.toContain(E2_LEGACY_PRD_ROOT);
    expect(first.semantic.migration?.sourceChunks).toEqual(original.sourceChunks);
    expect(first.semantic.migration?.sourceDocuments).toEqual(original.sourceDocuments);
    expect(first.semantic.chunks.filter((chunk) => chunk.id === E2_LEGACY_PRD_ROOT)).toHaveLength(1);
    expect(first.semantic.chunks.find((chunk) => chunk.id === E2_LEGACY_PRD_ROOT)?.content)
      .not.toBe(original.sourceChunks.find((chunk) => chunk.id === E2_LEGACY_PRD_ROOT)?.content);
    const next = e2Data(await reviewLayer({ project: fixture.project, layer: "prd", request: fixture.request,
      scope: { kind: "prd", file } }), "ordinary iteration after same-ID migration");
    e25ExpectDiscussionSource(next, "before", first.semantic, E2_LEGACY_PRD_ROOT);
    const legacyFsdIds = [E2_LEGACY_FSD_ROOT, E2_LEGACY_FSD_A, E2_LEGACY_FSD_B].sort();
    const pendingFsds = async () => e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }),
      "read unrelated old FSD disposition obligations").migration?.pendingSourceIds.filter((id) => legacyFsdIds.includes(id)).sort();
    expect(await pendingFsds()).toEqual(legacyFsdIds);
    const unrelatedPending = (await c21Impacts(fixture)).filter((issue) => legacyFsdIds.includes(issue.chunk!));
    e2Data(await applyLayerDecision({ project: fixture.project, layer: "prd", request: fixture.request, contextToken: next.contextToken,
      changes: { graph: e2EmptyGraphDelta(), decisions: e2SparseDecisions({ discussion: next, snapshot: first.semantic,
        modifications: { [requirement]: e2PrdRequirementContent("下一轮完整需求").replaceAll(E2_PRD_REQUIREMENT, requirement) } }) } }),
    "ordinary complete current same-ID iteration");
    const after = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "read same-ID iteration result");
    expect(after.semantic.migration?.sourceChunks).toEqual(original.sourceChunks);
    expect(after.semantic.migration?.sourceDocuments).toEqual(original.sourceDocuments);
    expect(after.semantic.chunks.find((chunk) => chunk.id === requirement)?.content).toContain("下一轮完整需求");
    expect(await pendingFsds()).toEqual(legacyFsdIds);
    expect(await c21Impacts(fixture)).toEqual(expect.arrayContaining(unrelatedPending));
    expect((await e25Working(fixture)).acceptedFiles.find((entry) => entry.file === file)?.batchId).toBe(after.history!.batches.at(-1)!.id);
    expect(unrelatedPending.map((issue) => issue.chunk)).toEqual(expect.arrayContaining([E2_LEGACY_FSD_A, E2_LEGACY_FSD_B]));
  });

  it("keeps delayed before across two upper edits, advances it only after a complete target decision and never replays historical proposals", { timeout: 120_000 }, async () => {
    const { fixture } = await e2FsdReadyFixture();
    const baseline = await e2ReadBase(fixture);
    expect(baseline.chunks).toEqual([]);
    const initial = e2Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: fixture.version } }), "accepted original recursive source");
    const opened = await e25Working(fixture);
    const childSource = opened.acceptedFiles.find((entry) => entry.file === E2_CHILD_FSD_FILE)!;
    expect(childSource).toBeDefined();
    const fixedBase = opened.base;
    const propose = vi.spyOn(specProposals, "proposeSpecChange");
    const impact = vi.spyOn(specQueries, "queryImpact");
    const expectReadFacts = async (priorChildImpacts: readonly Protocol.Issue[]) => {
      propose.mockClear(); impact.mockClear();
      const state = await e25Working(fixture);
      const pending = await c21Impacts(fixture);
      expect(pending.filter(({ file }) => file === E2_CHILD_FSD_FILE).map(({ chunk }) => chunk).sort())
        .toEqual([E2_CHILD_FSD_ROOT, E2_CHILD_RESPONSIBILITY].sort());
      const persisted = state.pending.filter(({ code, file }) => code === "IMPACT_PENDING" && file === E2_CHILD_FSD_FILE);
      expect(persisted.map(({ chunk }) => chunk).sort()).toEqual(priorChildImpacts.map(({ chunk }) => chunk).sort());
      const lifecycle = e2Data(await readLayerLifecycleView({ project: fixture.project, version: fixture.version }), "reread current lifecycle");
      expect(lifecycle.pending).toEqual(pending);
      const confirmation = state.confirmations?.filter(({ layer, invalidated }) => layer === "prd" && !invalidated).at(-1);
      if (confirmation === undefined) throw new Error("The parent design has no active PRD source");
      expect(lifecycle.targetStates).toContainEqual(expect.objectContaining({ file: E2_CHILD_FSD_FILE, id: E2_CHILD_FSD_ROOT,
        state: "ready", sources: expect.arrayContaining([expect.objectContaining({ source_id: E2_PRD_REQUIREMENT,
          confirmation_id: confirmation.id, reasons: expect.arrayContaining([expect.objectContaining({
            from: E2_FSD_RESPONSIBILITY, to: E2_CHILD_FSD_ROOT, relation: "decomposes",
          })]) })]) }));
      const identity = ({ code, file, chunk }: Protocol.Issue) => ({ code, file, chunk });
      expect(pending.map(identity)).toEqual(expect.arrayContaining(state.pending
        .filter(({ code }) => code === "IMPACT_PENDING").map(identity)));
      expect(state.pending.some((issue) => issue.code === "SPEC_PENDING")).toBe(true);
      const version = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "reread current version obligations");
      expect(version.pending).toEqual(expect.arrayContaining(state.pending));
      const command = e2Data(await readLayerCommandContext({ project: fixture.project }), "ordinary same-command values");
      expect(command.working?.state).toEqual(state);
      expect(command.current.semantic.revision).toBe(lifecycle.revision);
      expect(propose).not.toHaveBeenCalled(); expect(impact).not.toHaveBeenCalled();
      return state;
    };
    const modifyParent = async (note: string) => {
      await confirmChangedRequirement(fixture, note);
      const priorChildImpacts = (await c21Impacts(fixture)).filter(({ file }) => file === E2_CHILD_FSD_FILE);
      propose.mockClear(); impact.mockClear();
      const applied = await c21DecideFile({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE,
        append: { [E2_FSD_RESPONSIBILITY]: note } });
      expect(propose).toHaveBeenCalledTimes(1);
      expect(impact).not.toHaveBeenCalled();
      expect(propose.mock.calls[0]![0].changes).toEqual(applied.input.changes);
      const snapshot = e2Data(await readMutationSnapshot({ project: fixture.project,
        version: { kind: "version", id: fixture.version } }), "current exact upper design");
      return { snapshot, priorChildImpacts };
    };
    try {
      const first = await modifyParent("第一轮上游变化 A，子模块尚未承接。");
      expect((await expectReadFacts(first.priorChildImpacts)).acceptedFiles.find((entry) => entry.file === E2_CHILD_FSD_FILE)).toEqual(childSource);
      const { snapshot: second, priorChildImpacts } = await modifyParent("第二轮上游变化 B，必须保留原 before。");
      expect(priorChildImpacts.map(({ chunk }) => chunk).sort()).toEqual([E2_CHILD_FSD_ROOT, E2_CHILD_RESPONSIBILITY].sort());
      expect((await expectReadFacts(priorChildImpacts)).acceptedFiles.find((entry) => entry.file === E2_CHILD_FSD_FILE)).toEqual(childSource);
      const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
        scope: C21_CHILD_SCOPE }), "delayed complete child discussion after two changes");
      e25ExpectDiscussionSource(discussion, "before", initial.semantic, E2_FSD_RESPONSIBILITY);
      e25ExpectDiscussionSource(discussion, "current", second.semantic, E2_FSD_RESPONSIBILITY);
      propose.mockClear(); impact.mockClear();
      e2Data(await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
        contextToken: discussion.contextToken, changes: { graph: e2EmptyGraphDelta(), decisions: [] } }), "accept latest upper design with an empty body difference");
      expect(propose).toHaveBeenCalledTimes(1);
      expect(impact).not.toHaveBeenCalled();
      expect((await v028Current(fixture)).history?.batches).toEqual(second.history?.batches);
      expect((await c21Impacts(fixture)).filter((issue) => C21_CHILD_IDS.includes(issue.chunk!))).toEqual([]);
      const consumed = await e25Working(fixture), accepted = consumed.acceptedFiles.find((entry) => entry.file === E2_CHILD_FSD_FILE)!;
      expect(accepted.source).not.toEqual(childSource.source);
      const source = e2Data(await readLayerSource({ project: fixture.project, version: fixture.version,
        source: accepted.source }), "read exact latest consumed source");
      const { revision, ...body } = source;
      expect(e2Data(hashSnapshot(body), "hash accepted related closure")).toBe(revision);
      expect(source.documents.find((entry) => entry.file === E2_FSD_FILE)).toEqual(second.semantic.documents.find((entry) => entry.file === E2_FSD_FILE));
      expect(source.edges.every((edge) => source.chunks.some((chunk) => chunk.id === edge.src) &&
        source.chunks.some((chunk) => chunk.id === edge.dst))).toBe(true);
      expect(source.chunks.filter((chunk) => chunk.layer === "prd").map((chunk) => chunk.file)).toEqual([E2_PRD_FILE, E2_PRD_FILE]);
      const { snapshot: third, priorChildImpacts: priorToThird } = await modifyParent("第三轮上游变化 C，before 应推进到已承接 B。");
      await expectReadFacts(priorToThird);
      const next = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
        scope: C21_CHILD_SCOPE }), "review next update after consumption");
      e25ExpectDiscussionSource(next, "before", second.semantic, E2_FSD_RESPONSIBILITY);
      e25ExpectDiscussionSource(next, "current", third.semantic, E2_FSD_RESPONSIBILITY);
      e25ExpectDiscussionSource(next, "before", source, E2_CHILD_RESPONSIBILITY);
      expect(next.input.beforeRelations).toEqual(expect.arrayContaining(source.edges));
      expect(e2ReadLedger(fixture).base).toEqual(opened.base);
      expect((await e25Working(fixture)).base).toEqual(fixedBase);
    } finally { propose.mockRestore(); impact.mockRestore(); }
  });

  it("replaces resolved structural warnings with the actual current proposal report instead of preserving obsolete SPEC_PENDING", { timeout: 60_000 }, async () => {
    const fixture = await e2OpenFixture();
    await e2CreatePrdAndConfirm(fixture);
    const initial = await e25Working(fixture);
    const noRoot = initial.pending.filter((issue) => issue.code === "SPEC_PENDING" && issue.message.includes("no real root FSD design"));
    expect(noRoot.length).toBeGreaterThan(0);
    const applied = await e2ReviewAndApply({ fixture, layer: "fsd", scope: C21_ROOT_SCOPE, changes: e2RootFsdChanges() });
    const current = await e25Working(fixture);
    const expected = applied.applied.pending.filter((issue) => issue.code === "SPEC_PENDING");
    const structural = current.pending.filter((issue) => issue.code === "SPEC_PENDING");
    expect(structural).toHaveLength(expected.length);
    expect(structural).toEqual(expect.arrayContaining(expected));
    for (const old of noRoot) expect(current.pending).not.toContainEqual(old);
    expect(expected.length).toBeGreaterThan(0);
    const state = e2Data(await readVersionSnapshot({ project: fixture.project, version: fixture.version }), "real structural pending after root design");
    expect(state.pending).toEqual(expect.arrayContaining(expected));
    for (const old of noRoot) expect(state.pending).not.toContainEqual(old);
  });

  it.each(["missing", "damaged"] as const)("rejects a %s accepted source without falling back to opening base or rewriting current facts", { timeout: 60_000 }, async (fault) => {
    const { fixture } = await e2FsdReadyFixture();
    const state = await e25Working(fixture), accepted = state.acceptedFiles.find((entry) => entry.file === E2_CHILD_FSD_FILE)!;
    const file = e2ProjectPath(fixture, accepted.source.path), bytes = fs.readFileSync(file);
    if (fault === "missing") fs.unlinkSync(file); else fs.writeFileSync(file, "{\"damaged\":true}\n", "utf8");
    const failedState = treeSnapshot(fixture.root);
    try {
      e2Failure(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request, scope: C21_CHILD_SCOPE }),
        fault === "missing" ? "SOURCE_MISSING" : "SOURCE_INVALID");
      expect(treeSnapshot(fixture.root)).toEqual(failedState);
      expect(await e25Working(fixture)).toEqual(state);
    } finally { fs.writeFileSync(file, bytes); }
    const restored = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
      scope: C21_CHILD_SCOPE }), "exact source restored after explicit test fault");
    expect(restored.input.complete).toBe(true);
  });
});

describe("unit_layer_selection | archived origin refinement", () => {
  it("preserves complete archived source bytes and restores same-parent TEST ownership in the historical view", { timeout: 180_000 }, async () => {
    await e4WithBirthFixture(1, async (fixture) => {
      const module = fixture.modules[0]!;
      const main = await e4TestBirthPlan(fixture, 0); await e6Birth(fixture, main);
      const detached = await e4TestBirthPlan(fixture, 0, 2); await e6Birth(fixture, detached);
      const implementation = await e6AdditionalImplementation(fixture, 1); await e6Birth(fixture, implementation);
      await e6AcceptUnchangedTdds(fixture);
      const { before, snapshot } = await e6ArchivedFsdIsolation(fixture, [detached, implementation]);
      const image = e4BirthImage(fixture);
      const source = e6Origin(snapshot.semantic, detached.file);
      const matching = e2Data(buildDiscussionInput({ request: fixture.request, before: snapshot.semantic, current: snapshot.semantic,
        scope: { kind: "tdd", file: detached.file, parent: module.test, originId: source.origin.id } }), "read archived discussion source");
      expect(matching.pendingOrigins).toContainEqual(source.origin);
      expect(matching.items.some((entry) => entry.view === "before" && entry.content === source.document.content)).toBe(true);
      const restored = e6ArchivedSnapshot(snapshot, e6ArchivedReentry(snapshot, detached, module, "retain", true), "tdd");
      const coverageBefore = before.semantic.testCoverage.find((entry) => entry.test === module.test)!;
      const coverageAfter = restored.semantic.testCoverage.find((entry) => entry.test === module.test)!;
      expect(coverageAfter.testTdds).toEqual(coverageBefore.testTdds);
      expect(coverageAfter.requiredRuns).toEqual(coverageBefore.requiredRuns);
      expect(restored.semantic.documents.find((entry) => entry.file === detached.file)?.content).toBe(source.document.content);

      const deleting = e6Origin(restored.semantic, implementation.file);
      const retired = e6ArchivedSnapshot(restored, e6OriginDecision(restored.semantic, implementation, "delete"), "tdd");
      expect(retired.semantic.continuation?.resolutions).toEqual(expect.arrayContaining([
        expect.objectContaining({ originId: deleting.origin.id, action: "delete" }),
      ]));
      const old = e2Data(resolveRetiringBeforeSnapshot({ snapshot: retired.semantic, tdd: implementation.file,
        target: implementation.target }), "read actual archived deletion basis");
      expect(old.documents.find((entry) => entry.file === implementation.file)?.content).toBe(deleting.document.content);
      expect(old.artifacts).toContainEqual({ owner: implementation.root, tdd: implementation.file, target: implementation.target });
      expect(retired.semantic.documents.filter((entry) => entry.file.startsWith("fsd/")))
        .toEqual(before.semantic.documents.filter((entry) => entry.file.startsWith("fsd/")));
      expect(e4BirthImage(fixture)).toEqual(image);
    });
  });

  it("reads a historical cross-parent TEST reentry with its exact target, source and appended run", { timeout: 180_000 }, async () => {
    await e4WithBirthFixture(2, async (fixture) => {
      const plans = await e4CompleteBirths(fixture);
      const root = fixture.modules[0]!, leaf = fixture.modules[1]!, detached = plans[1]!;
      const surviving = await e4TestBirthPlan(fixture, 1, 2);
      await e6Birth(fixture, surviving);
      await e6AcceptUnchangedTdds(fixture);
      const engine = plans.at(-1)!;
      const before = await e4BirthSnapshot(fixture);
      const engineCoverage = before.semantic.testCoverage.find((entry) => entry.test === engine.test)!;
      expect(engineCoverage.testTdds).toEqual([detached.file]);
      expect(engineCoverage.requiredRuns).toEqual([{ id: "birth_unit_engine", testTdd: detached.file, scenario: null }]);
      const detachedOwner = before.semantic.edges.find((entry) => entry.rel === "details" && entry.dst === detached.root)!;
      const truncated = e2EmptyGraphDelta(); truncated.remove.push(detachedOwner);
      const intact = e4BirthImage(fixture);
      const lostBinding = e2Failure(e2HistoricalChange(before, { graph: truncated, decisions: [] }, "fsd"), "DEPENDENCY_INVALID");
      expect(lostBinding.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ chunk: engine.test })]));
      expect(e4BirthImage(fixture)).toEqual(intact);

      const binding = { ...engineCoverage, testTdds: [surviving.file],
        requiredRuns: [{ id: "birth_unit_engine", testTdd: surviving.file, scenario: null }] };
      const graph = e2EmptyGraphDelta(); graph.testCoverage.set.push(binding);
      await confirmChangedBirthDesign(fixture, 1, "选择保留测试文件以承接已确认的实现验证。");
      await e2ReviewAndApply({ fixture, layer: "tdd", scope: engine.scope, changes: { graph, decisions: [] } });
      const rebound = await e4BirthSnapshot(fixture);
      expect(rebound.semantic.testCoverage.find((entry) => entry.test === engine.test)).toEqual(binding);
      expect(rebound.semantic.artifacts).toContainEqual({ owner: surviving.root, tdd: surviving.file, target: surviving.target });
      expect(rebound.semantic.edges).toContainEqual({ src: leaf.test, dst: surviving.root, rel: "details" });
      const { snapshot } = await e6ArchivedFsdIsolation(fixture, [detached]);
      expect(snapshot.semantic.testCoverage.find((entry) => entry.test === engine.test)).toEqual(binding);
      const image = e4BirthImage(fixture), source = e6Origin(snapshot.semantic, detached.file);
      const valid = e6ArchivedReentry(snapshot, detached, root, "modify");
      for (const fault of ["missing-continuation", "wrong-origin", "source-hash", "source-range", "partial-source",
        "old-id-add", "wrong-target"] as const) {
        const change = structuredClone(valid);
        if (fault === "missing-continuation") delete change.continuation;
        else if (fault === "wrong-origin") change.continuation!.originId = `po-${"0".repeat(64)}`;
        else if (fault === "partial-source") change.decisions.pop();
        else if (fault === "old-id-add") change.decisions[0] = e2AddDecision(detached.root, detached.file,
          source.chunks.find((chunk) => chunk.id === detached.root)!.content, null, "不把原身份伪装成新块");
        else if (fault === "wrong-target") change.graph.artifactBindings.set[0]!.target = "tests/foreign-target.test.ts";
        else {
          const old = change.decisions[0]!;
          if (old.action === "add") throw new Error("Archived modification must bind a real before source");
          if (fault === "source-hash") old.before.documentSha256 = "0".repeat(64);
          else old.before.range.sha256 = "0".repeat(64);
        }
        const rejected = e2HistoricalChange(snapshot, change, "tdd");
        expect(rejected.ok && rejected.data.report.passed, fault).toBe(false);
        expect(e4BirthImage(fixture), fault).toEqual(image);
      }
      const repeatedSource = structuredClone(valid);
      repeatedSource.decisions.push(structuredClone(repeatedSource.decisions.find((decision) => decision.id === detached.root)!));
      const duplicateDecision = e2Failure(e2HistoricalChange(snapshot, repeatedSource, "tdd"), "SOURCE_INVALID");
      expect(duplicateDecision.error).toContain(`duplicate id ${detached.root}`);
      expect(e4BirthImage(fixture)).toEqual(image);

      const repeatedRun = structuredClone(valid);
      const coverage = repeatedRun.graph.testCoverage.set.find((entry) => entry.test === root.test)!;
      coverage.requiredRuns.at(-1)!.id = coverage.requiredRuns[0]!.id;
      const duplicateRun = e2HistoricalChange(snapshot, repeatedRun, "tdd");
      expect(duplicateRun.ok && duplicateRun.data.report.passed).toBe(false);
      expect(e4BirthImage(fixture)).toEqual(image);

      expect(valid.decisions.map((decision) => decision.id).sort()).toEqual([detached.root, detached.test].sort());
      const restored = e6ArchivedSnapshot(snapshot, valid, "tdd");
      expect(restored.semantic.continuation?.origins.some((entry) => entry.id === source.origin.id)).toBe(false);
      expect(restored.semantic.edges).toContainEqual({ src: root.test, dst: detached.root, rel: "details" });
      expect(restored.semantic.edges).not.toContainEqual({ src: leaf.test, dst: detached.root, rel: "details" });
      expect(restored.semantic.artifacts).toContainEqual({ owner: detached.root, tdd: detached.file, target: detached.target });
      const rootCoverage = snapshot.semantic.testCoverage.find((entry) => entry.test === root.test)!;
      const restoredCoverage = restored.semantic.testCoverage.find((entry) => entry.test === root.test)!;
      expect(restoredCoverage.testTdds).toEqual([...rootCoverage.testTdds, detached.file].sort());
      expect(restoredCoverage.requiredRuns).toHaveLength(rootCoverage.requiredRuns.length + 1);
      expect(restoredCoverage.requiredRuns).toEqual(expect.arrayContaining([
        ...rootCoverage.requiredRuns,
        { id: "archived_parent_run", testTdd: detached.file, scenario: detached.test },
      ]));
      expect(restored.semantic.testCoverage.find((entry) => entry.test === engine.test)).toEqual(binding);
      expect(restored.semantic.testCoverage.find((entry) => entry.test === leaf.test))
        .toEqual(snapshot.semantic.testCoverage.find((entry) => entry.test === leaf.test));
      expect(e4BirthImage(fixture)).toEqual(image);
    });
  });
});

describe("unit_layer_selection | archived module sources", () => {
  it("blocks removing a live module boundary and reads the original module after a historical deletion", { timeout: 300_000 }, async () => {
    await e7WithSiblingFixture(async (fixture) => {
      const root = fixture.modules[0]!, alpha = fixture.modules[1]!, beta = fixture.modules[2]!;
      const boundary = `${root.root}:beta`, deletedIds = [boundary, beta.root, beta.responsibility, beta.test];
      const acceptedAlpha = (await e25Working(fixture)).acceptedFiles.find((entry) => entry.file === alpha.file)!;
      const alphaSource = e2Data(await readLayerSource({ project: fixture.project, version: fixture.version,
        source: acceptedAlpha.source }), "read related alpha design without the unrelated beta subtree");
      expect(alphaSource.documents.map((entry) => entry.file)).toEqual(expect.arrayContaining([E2_PRD_FILE, root.file, alpha.file]));
      expect(alphaSource.documents.map((entry) => entry.file)).not.toContain(beta.file);
      e2Data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "reopen the normal FSD workflow");
      const before = await e4BirthSnapshot(fixture);
      const discussion = e2Data(await reviewLayer({ project: fixture.project, layer: "fsd", request: fixture.request,
        scope: { kind: "fsd", file: root.file, parent: E2_PRD_ROOT } }), "read current decomposed module identities");
      const historicalGraph = e2EmptyGraphDelta();
      historicalGraph.nodes.remove.push(boundary);
      const edge: Specs.Edge = { src: boundary, dst: beta.root, rel: "decomposes" };
      historicalGraph.remove.push(edge);
      const changes: Specs.ChangeSet = { graph: historicalGraph, decisions: [{ id: boundary, action: "delete",
        before: e2SourceRef(before.semantic, boundary), reason: "旧格式删除完整模块边界" }] };
      const graphOnly = e2EmptyGraphDelta(); graphOnly.remove.push(edge);
      const stable = e4BirthImage(fixture), pending = await c21Impacts(fixture);
      for (const invalid of [changes, { graph: graphOnly, decisions: [] }]) {
        const result = await applyLayerDecision({ project: fixture.project, layer: "fsd", request: fixture.request,
          contextToken: discussion.contextToken, changes: invalid });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.details?.effect ?? "none").toBe("none");
        expect(e4BirthImage(fixture)).toEqual(stable);
        expect(await c21Impacts(fixture)).toEqual(pending);
      }
      const isolated = e6ArchivedSnapshot(before, changes, "fsd");
      const original = e6Origin(isolated.semantic, beta.file);
      expect(original.slice.edges).toContainEqual(edge);
      expect(original.document.content).toBe(before.semantic.documents.find((entry) => entry.file === beta.file)?.content);
      const archivedChanges: Specs.ChangeSet = { graph: e2EmptyGraphDelta(), continuation: { originId: original.origin.id, action: "delete" },
        decisions: original.document.chunks.map((range) => ({ id: range.id, action: "delete",
          before: { file: beta.file, documentSha256: original.document.sha256, range }, reason: "旧版处置原模块完整来源" })) };
      const settled = e6ArchivedSnapshot(isolated, archivedChanges, "fsd");
      expect(settled.semantic.chunks.filter((chunk) => deletedIds.includes(chunk.id))).toEqual([]);
      expect(settled.semantic.continuation?.origins.filter((origin) => origin.layer === "fsd")).toEqual([]);
      const reread = e6ArchivedSnapshot(settled, { graph: e2EmptyGraphDelta(), decisions: [] }, "fsd");
      expect(reread.semantic.documents).toEqual(settled.semantic.documents);
      expect(reread.semantic.continuation).toEqual(settled.semantic.continuation);
      expect(reread.history?.batches.slice(0, settled.history!.batches.length)).toEqual(settled.history!.batches);
      expect(e4BirthImage(fixture)).toEqual(stable);
    });
  });
});
