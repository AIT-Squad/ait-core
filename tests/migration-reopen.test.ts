// [TDD]-version_recovery:TEST — scoped restores, explicit discard and merged dual-repository targets.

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

import { fileURLToPath } from "node:url";

import { type ProjectRoot } from "../src/foundation/root.js";

import { commitWriteSet } from "../src/foundation/io.js";

import { loadModel, decodeRecord } from "../src/foundation/yaml.js";

import { encodeIndexedGraph, VersionMetaSchema, type Specs, type VersionMeta } from "../src/doc-model/schemas.js";

import type * as Protocol from "../src/protocol/types.js";

import { NewModelManager, applyLayerDecision, confirmLayer, reviewLayer, reopenLayer } from "../src/new-model/model-manager.js";

import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";

import { prepareGeneration, completeGeneration } from "../src/versioning/generation.js";

import { planRevert, executeRevert } from "../src/versioning/recovery.js";

import { VersionManager, openVersion, readMigrationPreflight, readVersionSnapshot, confirmVersion, readLayerOrigin as readLayerLifecycleState, readLayerWorkingState, readLayerConfirmations, listLayerSourcePaths } from "../src/versioning/version-manager.js";

import { versionMerge, mergeVersion } from "../src/versioning/merge-engine.js";

import * as E4Acceptance from "../src/evidence/acceptance.js";

import type { LedgerPayload } from "../src/evidence/acceptance-results.js";

import * as E4Registry from "../src/evidence/registry.js";

import { readMutationSnapshot } from "../src/specgraph/snapshot.js";

import { initializeProject } from "../src/init/init-manager.js";

import { writeRepositories } from "../src/init/repository-config.js";

import * as E3Project from "../src/init/repository-history.js";

import { readGenerationRecords, readVersionArtifacts, resolveGenerationToken, type Delivery } from "../src/orchestration/generation-receipts.js";

import {
  createLifecycleWorkspace,
  emptyGraph as e3EmptyGraph,
  git,
  gitBuffer as e3GitBytes,
  initializeRepository as initRepo,
  isolatedGitEnvironment,
  node as e3Node,
  readTrace,
  sessionTestProgram,
  writeFile,
  type LifecycleWorkspace,
} from "./fixtures/lifecycle.js";

const fixtureWorkspaces: LifecycleWorkspace[] = [];

function isOutsideDirectory(directory: string, target: string): boolean {
  const relative = path.relative(directory, target);
  return path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep);
}

afterEach(() => {
  ioFail.failAfter = -1; ioFail.calls = 0; ioFail.failBindings = false;
  for (const workspace of fixtureWorkspaces.splice(0)) {
    try { workspace.cleanup(); }
    catch (error) { console.warn("临时项目清理失败：" + workspace.base, error); }
  }
});

function gitTry(cwd: string, args: string[]): string | null {
  const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (res.error !== undefined || res.status !== 0) {
    return null;
  }
  return typeof res.stdout === "string" ? res.stdout.trim() : "";
}

function gitCommitAll(cwd: string, message: string): void {
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", message]);
}

interface Env {
  base: string;
  root: ProjectRoot;
}

function makeEnv(base: string, opts?: { docsGit?: boolean; hostGit?: boolean }): Env {
  const docsGit = opts?.docsGit !== false;
  const hostGit = opts?.hostGit !== false;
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
    writeFile(pd, ".gitignore", ".meta/snapshots/\n.ait/\nconfig.local.yaml\n");
    initRepo(pd);
    gitCommitAll(pd, "initial baseline");
  }
  if (hostGit) {
    writeFile(base, ".gitignore", "project-docs/\n");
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

function expectSameDigest(
  before: Map<string, string>,
  after: Map<string, string>,
): void {
  expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
  for (const [rel, hash] of before) {
    expect(after.get(rel)).toBe(hash);
  }
}

function metaPathOf(root: ProjectRoot, version: string): string {
  return path.join(root.meta, "versions", `${version}.yaml`);
}

function readMeta(root: ProjectRoot, version: string): VersionMeta {
  return loadModel(metaPathOf(root, version), VersionMetaSchema);
}

const E2_VERSION = "v1.0";

const e2MutableOs = createRequire(import.meta.url)("node:os") as typeof os;

interface E2ProjectFixture { base: string; project: Protocol.ProjectContext; baseline: Specs.MutationSnapshot; }

function e2Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    const issues = result.details?.issues.map((issue) => issue.message).join(" | ") ?? "";
    throw new Error(`${label}: ${result.code}: ${result.error}${issues === "" ? "" : ` | ${issues}`}`);
  }
  return result.data;
}

function e2Sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

function versioningEntrypoint(): Parameters<typeof initializeProject>[0]["entrypoint"] {
  const manifest = JSON.parse(fs.readFileSync(path.join(e4OriginalRoot, "package.json"), "utf8")) as { bin: { ait: string } };
  return { nodePath: process.execPath, binPath: path.resolve(e4OriginalRoot, manifest.bin.ait) };
}

async function e2InitializeHistoricalGraphOne(base: string): Promise<E2ProjectFixture> {
  const initialized = e2Data(await initializeProject({ cwd: base, entrypoint: versioningEntrypoint() }), "initialize the real project fixture");
  expect(initialized.specificationState).toBe("empty");
  const project = initialized.context;
  const version = { kind: "baseline" } as const;
  const empty = e2Data(await readMutationSnapshot({ project, version }), "read the real empty /2 baseline");
  expect(empty.semantic).toMatchObject({ graphSchema: "ait-specgraph/2", chunks: [], edges: [], documents: [],
    artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [] });
  const graphEntry = empty.storage.entries.find(({ key }) => key.role === "graph");
  if (graphEntry?.state !== "loaded") throw new Error("The real initialization must write an empty baseline graph");

  // Omit the graph format marker in the production encoder to represent the historical /1 graph.
  const graph = e2Data(encodeIndexedGraph({ nodes: [], edges: [], artifacts: [], testCoverage: [],
    interfaceExports: [], dependencyUses: [] }), "encode the original /1 empty graph");
  const mode = fs.statSync(path.join(project.cwd, graphEntry.path)).mode & 0o7777;
  const written = e2Data(await commitWriteSet({ writeSet: { scope: { root: project.cwd }, changes: [{
    path: graphEntry.path, before: { state: "loaded", sha256: graphEntry.sha256 }, action: "write", bytes: graph, afterMode: mode,
  }] } }), "select the historical /1 graph in the isolated fixture");
  expect(written.changed).toEqual([graphEntry.path]);

  const baseline = e2Data(await readMutationSnapshot({ project, version }), "read the historical /1 baseline");
  expect(baseline.semantic.profile).toBe("spec-evolution/1");
  expect(baseline.semantic.graphSchema).toBeUndefined();
  expect(baseline.storage.entries.filter(({ key }) => key.role === "profile" || key.role === "index"))
    .toEqual(empty.storage.entries.filter(({ key }) => key.role === "profile" || key.role === "index"));
  return { base, project, baseline };
}

function e2LoadedStorage(snapshot: Specs.MutationSnapshot): Map<string, Buffer> {
  return new Map(snapshot.storage.entries.flatMap((entry) =>
    entry.state === "loaded"
      ? [[entry.path, Buffer.from(entry.bytes)] as const]
      : []));
}

function e2ReadMeta(project: Protocol.ProjectContext, version = E2_VERSION): VersionMeta {
  return loadModel(
    path.join(project.metaRoot, "versions", `${version}.yaml`),
    VersionMetaSchema,
  );
}

const e3VERSION = "v1.0";

const e3REQUEST = "完整维护生成设计、真实 TEST 与版本交付，保留正常失败和明确主动回退。";

const e3PRD_FILE = "prd/[PRD]-generation.md";

const e3PRD_ROOT = "[PRD]-generation";

const e3PRD_REQ = "[PRD]-generation:workflow";

const e3FSD_FILE = "fsd/[FSD]-generation.md";

const e3FSD_ROOT = "[FSD]-generation";

const e3FSD_RESP = "[FSD]-generation:engine";

const e3FSD_TEST = "[FSD]-generation:TEST";

const e3TEST_FILE = "tdd/[TDD]-generation_test.md";

const e3TEST_ROOT = "[TDD]-generation_test";

const e3TEST_TEST = "[TDD]-generation_test:TEST";

const e3IMPL_FILE = "tdd/[TDD]-generation_impl.md";

const e3IMPL_ROOT = "[TDD]-generation_impl";

const e3IMPL_TEST = "[TDD]-generation_impl:TEST";

const e3TEST_ARTIFACT = "tests/generated.test.ts";

const e3IMPL_ARTIFACT = "src/generated.ts";

let e3Sequence = 0;

function e3Data<T>(result: Protocol.Result<T>, label: string): T { return e2Data(result, label); }

function e3Sha256(value: string | Uint8Array): string {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

function e3MutationId(prefix: string): string {
  e3Sequence += 1;
  return `${prefix}-${String(e3Sequence).padStart(6, "0")}`;
}

function e3Add(
  id: string,
  file: string,
  content: string,
  after: string | null,
  reason: string,
): Extract<Specs.Decision, { action: "add" }> {
  return { id, action: "add", content, placement: { file, after }, reason };
}

function e3PrdChanges(): Specs.ChangeSet {
  const graph = e3EmptyGraph();
  graph.nodes.set.push(
    e3Node(e3PRD_ROOT, e3PRD_FILE, "prd", null, "root"),
    e3Node(e3PRD_REQ, e3PRD_FILE, "prd", e3PRD_ROOT, "responsibility"),
  );
  return {
    decisions: [
      e3Add(e3PRD_ROOT, e3PRD_FILE, [
        `<!-- @id:${e3PRD_ROOT} -->`,
        "## Generation 产品需求",
        "",
        "维护真实生成协调的产品边界。",
        "",
      ].join("\n"), null, "建立 PRD 根"),
      e3Add(e3PRD_REQ, e3PRD_FILE, [
        `<!-- @id:${e3PRD_REQ} -->`,
        "## 生成协调需求",
        "",
        "**用户故事:** 作为维护者，我希望生成设计和测试覆盖可闭合，以便安全进入生成。",
        "",
        "#### 验收标准",
        "1. WHEN TDD 出生并确认 THEN 系统 SHALL 交付唯一制品的生成上下文。",
        "",
      ].join("\n"), e3PRD_ROOT, "建立可验收需求"),
    ],
    graph,
  };
}

function e3FsdChunk(id: string, title: string, api: string, test = false): string {
  return [
    `<!-- @id:${id} -->`,
    `## ${title}`,
    test
      ? "1. WHEN 生成生命周期执行 THEN 系统 SHALL 验证正常流程、跨调用令牌失效和明确失败。"
      : "负责真实生成生命周期边界。",
    "### 对外接口",
    `export function ${api}(input: string): Promise<string>;`,
    "",
  ].join("\n");
}

function e3FsdChanges(): Specs.ChangeSet {
  const graph = e3EmptyGraph();
  graph.nodes.set.push(
    e3Node(e3FSD_ROOT, e3FSD_FILE, "fsd", null, "root"),
    e3Node(e3FSD_RESP, e3FSD_FILE, "fsd", e3FSD_ROOT, "responsibility"),
    e3Node(e3FSD_TEST, e3FSD_FILE, "fsd", e3FSD_ROOT, "test"),
  );
  graph.add.push(
    { src: e3PRD_ROOT, dst: e3FSD_ROOT, rel: "derives" },
    { src: e3PRD_REQ, dst: e3FSD_RESP, rel: "derives" },
  );
  return {
    decisions: [
      e3Add(e3FSD_ROOT, e3FSD_FILE, e3FsdChunk(e3FSD_ROOT, "Generation 根模块", "generationRoot"), null, "建立 FSD 根"),
      e3Add(e3FSD_RESP, e3FSD_FILE, e3FsdChunk(e3FSD_RESP, "Generation engine", "generateValue"), e3FSD_ROOT, "建立叶责任"),
      e3Add(e3FSD_TEST, e3FSD_FILE, e3FsdChunk(e3FSD_TEST, "TEST 模块验收", "verifyGeneration", true), e3FSD_RESP, "建立模块 TEST"),
    ],
    graph,
  };
}

function e3TddChunk(id: string, title: string, target: string, test = false): string {
  return [
    `<!-- @id:${id} -->`,
    `## ${title}`,
    "```yaml",
    `target_file: ${target}`,
    "```",
    test ? "验证正常生成与真实失败。" : "实现唯一目标文件并保持 ESM 输出。",
    "",
  ].join("\n");
}

function e3TestTddBirth(): Specs.ChangeSet {
  const graph = e3EmptyGraph();
  graph.nodes.set.push(
    e3Node(e3TEST_ROOT, e3TEST_FILE, "tdd", null, "root"),
    e3Node(e3TEST_TEST, e3TEST_FILE, "tdd", e3TEST_ROOT, "test"),
  );
  graph.add.push({ src: e3FSD_TEST, dst: e3TEST_ROOT, rel: "details" });
  graph.artifactBindings.set.push({ tdd: e3TEST_FILE, owner: e3TEST_ROOT, target: e3TEST_ARTIFACT });
  graph.testCoverage.set.push(
    {
      test: e3TEST_TEST,
      kind: "unit",
      subjects: [e3TEST_ROOT],
      testTdds: [e3TEST_FILE],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{ id: "quality_generation_test", testTdd: e3TEST_FILE, scenario: null }],
    },
    {
      test: e3FSD_TEST,
      kind: "module",
      subjects: [e3FSD_RESP],
      testTdds: [e3TEST_FILE],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{ id: "module_generation", testTdd: e3TEST_FILE, scenario: e3TEST_TEST }],
    },
  );
  return {
    decisions: [
      e3Add(e3TEST_ROOT, e3TEST_FILE, e3TddChunk(e3TEST_ROOT, "Generation test artifact", e3TEST_ARTIFACT), null, "建立独立测试制品"),
      e3Add(e3TEST_TEST, e3TEST_FILE, e3TddChunk(e3TEST_TEST, "Generation test quality", e3TEST_ARTIFACT, true), e3TEST_ROOT, "建立测试质量判据"),
    ],
    graph,
  };
}

function e3ImplementationTddBirth(): Specs.ChangeSet {
  const graph = e3EmptyGraph();
  graph.nodes.set.push(
    e3Node(e3IMPL_ROOT, e3IMPL_FILE, "tdd", null, "root"),
    e3Node(e3IMPL_TEST, e3IMPL_FILE, "tdd", e3IMPL_ROOT, "test"),
  );
  graph.add.push({ src: e3FSD_RESP, dst: e3IMPL_ROOT, rel: "details" });
  graph.artifactBindings.set.push({ tdd: e3IMPL_FILE, owner: e3IMPL_ROOT, target: e3IMPL_ARTIFACT });
  graph.testCoverage.set.push(
    {
      test: e3IMPL_TEST,
      kind: "unit",
      subjects: [e3IMPL_ROOT],
      testTdds: [e3TEST_FILE],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{ id: "unit_generation_impl", testTdd: e3TEST_FILE, scenario: null }],
    },
    {
      test: e3FSD_TEST,
      kind: "module",
      subjects: [e3FSD_RESP],
      testTdds: [e3TEST_FILE],
      childTests: [],
      unitTargets: [e3IMPL_TEST],
      requiredRuns: [{ id: "module_generation", testTdd: e3TEST_FILE, scenario: e3TEST_TEST }],
    },
  );
  return {
    decisions: [
      e3Add(e3IMPL_ROOT, e3IMPL_FILE, e3TddChunk(e3IMPL_ROOT, "Generation implementation", e3IMPL_ARTIFACT), null, "建立实现 TDD"),
      e3Add(e3IMPL_TEST, e3IMPL_FILE, e3TddChunk(e3IMPL_TEST, "Generation implementation TEST", e3IMPL_ARTIFACT, true), e3IMPL_ROOT, "建立单元判据"),
    ],
    graph,
  };
}

async function e3ReviewApply(input: {
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  scope: Parameters<typeof reviewLayer>[0]["scope"];
  changes: Specs.ChangeSet;
}) {
  const includeChunks = input.changes.migration?.chunks.map((entry) => entry.source_id).sort();
  const discussion = e3Data(await reviewLayer({
    project: input.project,
    layer: input.layer,
    request: e3REQUEST,
    scope: input.scope,
    ...(includeChunks === undefined ? {} : { includeChunks }),
  }), `${input.layer} review`);
  if (includeChunks !== undefined) {
    const current = e3Data(await readMutationSnapshot({ project: input.project, version: { kind: "version", id: e3VERSION } }), "E3 discussion exact source observations");
    for (const id of includeChunks) {
      const active = current.semantic.chunks.find((chunk) => chunk.id === id);
      const historical = current.semantic.migration?.sourceChunks.find((chunk) => chunk.id === id);
      if (active === undefined || historical === undefined || active.source.sha256 === historical.source.sha256) continue;
      const sources = discussion.input.items.flatMap((item) => [item.source, ...item.coveredChunks]);
      expect(sources).toEqual(expect.arrayContaining([active.source, historical.source]));
      expect(discussion.input.items.some((item) => item.content.includes(active.content))).toBe(true);
      expect(discussion.input.items.some((item) => item.view === "before" && item.content.includes(historical.content))).toBe(true);
    }
  }
  const request = {
    project: input.project,
    layer: input.layer,
    request: e3REQUEST,
    contextToken: discussion.contextToken,
    changes: input.changes,
    ...(includeChunks === undefined ? {} : { includeChunks }),
  };
  e3Data(await applyLayerDecision(request), `${input.layer} apply`);
  return request;
}

function e3ReviewSubmission(
  context: ReturnType<typeof buildInterfaceReviewContext> extends Protocol.Result<infer T> ? T : never,
): InterfaceReviewSubmission {
  return {
    protocol: "interface-review/1",
    mutationId: e3MutationId("interface-review"),
    requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "tdd-coverage-birth-e2e" },
    items: context.targets.map((target) => {
      const source = context.sources.find((candidate) => candidate.chunk_id === target.target_chunk);
      if (source === undefined) throw new Error(`missing review source ${target.target_chunk}`);
      const lines = source.content.split("\n");
      const line = lines.findIndex((entry) => entry.includes("export function"));
      const api = /export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];
      if (line < 0 || api === undefined) throw new Error(`missing review api ${target.target_chunk}`);
      const anchor = { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
      return {
        targetChunk: target.target_chunk,
        sourceFingerprint: target.source_fingerprint,
        checks: target.criteria.map((criterion) => ({
          criterion,
          verdict: "supported" as const,
          rationale: `${criterion} 的输入、结果和失败边界由完整接口来源支持。`,
          anchors: [anchor],
        })),
        scenarios: target.required_scenario_kinds.map((kind, index) => ({
          id: `${kind}_${index + 1}`,
          kind,
          api,
          inputJson: JSON.stringify(kind === "invalid_input" ? 42 : "input"),
          expectedResultJson: JSON.stringify(kind === "success" || kind === "compatibility"
            ? "ok"
            : { settled: "rejected", error: { code: kind === "failure_recovery" ? "READ_FAILED" : kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR" } }),
          continuation: kind === "success" || kind === "compatibility"
            ? "调用方 await 结果并继续读取当前版本状态。"
            : "调用方按稳定错误码停止并重新读取当前阶段。",
          basis: [anchor],
        })),
      };
    }),
  };
}

async function withVersionWorkspace<T>(work: (base: string) => Promise<T>): Promise<T> {
  const workspace = createLifecycleWorkspace({ prefix: "ait-versioning-", initializeGit: false });
  fixtureWorkspaces.push(workspace);
  const env = isolatedGitEnvironment(workspace.home, { name: "ait-test", email: "test@localhost" });
  delete env.AIT_CORPUS_DIRS;
  const previous = new Map<string, string | undefined>();
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(env)])) {
    const value = env[key];
    if (process.env[key] === value) continue;
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const originalHome = e2MutableOs.homedir;
  Object.defineProperty(e2MutableOs, "homedir", { value: () => workspace.home });
  syncBuiltinESMExports();
  try {
    return await work(workspace.project.cwd);
  } finally {
    Object.defineProperty(e2MutableOs, "homedir", { value: originalHome });
    syncBuiltinESMExports();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

interface E3Fixture {
  base: string; project: Protocol.ProjectContext; baseline: Specs.MutationSnapshot; startBytes: Buffer;
}

async function e3OpenFixture(base: string, options: { git?: boolean } = {}): Promise<E3Fixture> {
  const fixture = await e2InitializeHistoricalGraphOne(base);
  const startBytes = Buffer.from("export const value = 'version-start';\r\n// 原字节  \r\n", "utf8");
  writeFile(base, e3IMPL_ARTIFACT, startBytes);
  if (options.git !== false) {
    writeFile(base, ".gitignore", "project-docs/\n");
    initRepo(fixture.base); gitCommitAll(fixture.base, "original host");
    gitCommitAll(path.dirname(fixture.project.docsRoot), "historical /1 empty baseline");
  } else {
    const docsGit = path.join(path.dirname(fixture.project.docsRoot), ".git");
    fs.renameSync(docsGit, path.join(path.dirname(base), "initialized-docs.git"));
  }
  expect(e3Data(await openVersion({ project: fixture.project, version: e3VERSION }), "open").phase).toBe("empty");
  return { ...fixture, startBytes };
}

async function e3ConfirmDesign(fixture: E3Fixture, confirm = true, checkCoverage = false) {
  const { project } = fixture;
  const prdRequest = await e3ReviewApply({ project, layer: "prd", scope: { kind: "prd", file: e3PRD_FILE }, changes: e3PrdChanges() });
  expect(e3Data(await confirmLayer({ project, layer: "prd" }), "E3 confirm PRD").phase).toBe("prd-confirm");
  await e3ReviewApply({
    project, layer: "fsd", scope: { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT }, changes: e3FsdChanges(),
  });
  const fsd = e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "E3 FSD snapshot");
  const records = e3Data(await readInterfaceReviewRecords({ project, version: e3VERSION }), "E3 review records");
  const context = e3Data(buildInterfaceReviewContext({ snapshot: fsd.semantic, existing: records.records }), "E3 D19 context");
  expect(e3Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(context) }), "E3 confirm FSD").phase).toBe("fsd-confirm");
  // The real module coverage is born with its test TDD; implementation birth then closes unitTargets.
  const testScope = { kind: "tdd" as const, file: e3TEST_FILE, parent: e3FSD_TEST };
  if (checkCoverage) {
    const discussion = e3Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: testScope }), "E3 coverage discussion");
    const invalid = e3TestTddBirth();
    invalid.graph.testCoverage.set[1] = { ...invalid.graph.testCoverage.set[1]!, test: e3FSD_ROOT };
    const before = treeDigest(path.join(fixture.base, "project-docs"), [".git"]);
    const rejected = await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST, contextToken: discussion.contextToken, changes: invalid });
    expect(rejected).toMatchObject({ ok: false, code: "SPEC_INVALID" });
    if (!rejected.ok) expect(rejected.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ field: "changes.graph.testCoverage.set" })]));
    expectSameDigest(before, treeDigest(path.join(fixture.base, "project-docs"), [".git"]));
    e3Data(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST, contextToken: discussion.contextToken, changes: e3TestTddBirth() }), "E3 legal coverage birth after rejection");
  } else {
    await e3ReviewApply({ project, layer: "tdd", scope: testScope, changes: e3TestTddBirth() });
  }
  await e3ReviewApply({
    project, layer: "tdd", scope: { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, changes: e3ImplementationTddBirth(),
  });
  await e3ReviewTestDesignAfterCoverageBirth(project);
  if (confirm) expect(e3Data(await confirmLayer({ project, layer: "tdd" }), "E3 confirm TDD").phase).toBe("tdd-confirm");
  return prdRequest;
}

async function e3ReviewTestDesignAfterCoverageBirth(project: Protocol.ProjectContext): Promise<void> {
  await e3ReviewApply({ project, layer: "tdd",
    scope: { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST },
    changes: { decisions: [], graph: e3EmptyGraph() },
  });
}

async function e3Prepare(project: Protocol.ProjectContext, tdd = e3IMPL_FILE, output: "memory" | "file" = "memory") {
  const result = e3Data(await prepareGeneration({ project, tdd, output }), "E3 prepare generation");
  if (result.mode !== "prepare") throw new Error("E3 prepare returned a receipt");
  const bytes = result.delivery.output === "memory"
    ? Buffer.from(result.delivery.content, "utf8") : fs.readFileSync(result.delivery.path);
  expect(bytes.length).toBe(result.delivery.bytes);
  expect(e3Sha256(bytes)).toBe(result.delivery.sha256);
  if (result.delivery.output === "file") {
    expect(path.isAbsolute(result.delivery.path)).toBe(true);
    expect(isOutsideDirectory(project.cwd, result.delivery.path)).toBe(true);
  }
  return result.delivery;
}

async function e3WriteAndComplete(project: Protocol.ProjectContext, delivery: Awaited<ReturnType<typeof e3Prepare>>, text: string) {
  writeFile(project.cwd, delivery.record.target, text);
  const result = e3Data(await completeGeneration({
    project, generationToken: delivery.token, changedFiles: [delivery.record.target],
  }), "E3 complete generation");
  if (result.mode !== "result") throw new Error("E3 result returned a delivery");
  expect(result.receipt).toMatchObject({ artifactAction: "write", target: delivery.record.target, artifactSha256: e3Sha256(text), active: true });
  return result.receipt;
}

function e3ReadMergedBinding(root: ProjectRoot, version: string): E3Project.Binding {
  const metadata = readMeta(root, version);
  if (typeof metadata.code_result !== "string") throw new Error("Historical version has no host binding");
  const hostCommit = metadata.code_result;
  const docsCommit = git(root.root, ["rev-parse", "refs/tags/" + version + "^{commit}"]);
  const inside = e3Data(decodeRecord({ format: "yaml", bytes: e3GitBytes(root.root,
    ["show", docsCommit + ":.meta/versions/" + version + ".yaml"]) }), "merged binding inside D");
  expect(VersionMetaSchema.parse(inside.value)).toMatchObject({ phase: "merged", docs_commit: null,
    code_result: hostCommit, revert_anchor: { docs_ref: version, code_result: hostCommit } });
  return { version, docsCommit, hostCommit, docsAnchor: version };
}

async function e3LegacyMergedHistory(base: string) {
  const { root } = makeEnv(base);
  const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
  writeRepositories(root.cwd, { hostUrl: ".", docsUrl: "project-docs", hostBranch: "main", docsBranch: "main" });
  gitCommitAll(root.root, "E3 repository identities");
  const vm = new VersionManager(root);
  const bindings = new Map<string, E3Project.Binding>();
  for (const [index, version] of ["v0.1", "v0.2", "v0.3"].entries()) {
    vm.versionCreate(version);
    if (index === 0) {
      await buildContent(root);
      vm.versionCommit(version);
    } else {
      const model = new NewModelManager(root);
      await model.createDocument("prd", "[PRD]-demo", { content: `${PRD_DOC}\n\n历史版本 ${version}\n`, action: "modify", skipContext: true });
      model.confirmLayer("prd");
    }
    writeFile(root.cwd, "src/historical.ts", `export const version = '${version}';\n`);
    if (index === 1) writeFile(root.cwd, "src/later.ts", "export const later = true;\n");
    if (index === 2) fs.rmSync(path.join(root.cwd, "src", "later.ts"));
    await vm.versionConfirm(version);
    await versionMerge(root, version);
    bindings.set(version, e3ReadMergedBinding(root, version));
  }
  for (const cwd of [root.root, root.cwd]) {
    git(cwd, ["update-ref", "refs/remotes/origin/main", git(cwd, ["rev-parse", "HEAD"])]);
  }
  return { root, project, bindings };
}

function e3TrackedTree(cwd: string, commit: string): Map<string, Buffer> {
  const records = e3GitBytes(cwd, ["ls-tree", "-r", "-z", commit]).toString("utf8").split("\0");
  if (records.pop() !== "") throw new Error(`Incomplete ls-tree output for ${commit}`);
  const entries = records.map((record) => {
    const tab = record.indexOf("\t");
    const [, oid] = /^[0-7]{6} blob ([0-9a-f]{40}(?:[0-9a-f]{24})?)$/.exec(record.slice(0, tab)) ?? [];
    if (tab < 0 || tab === record.length - 1 || oid === undefined) {
      throw new Error(`Invalid ls-tree blob record for ${commit}: ${record}`);
    }
    return { relative: record.slice(tab + 1), oid };
  });
  const tree = new Map<string, Buffer>();
  if (entries.length === 0) return tree;

  const input = entries.map(({ oid }) => oid).join("\n") + "\n";
  const batch = e3GitBytes(cwd, ["cat-file", "--batch"], input);
  let offset = 0;
  for (const { relative, oid } of entries) {
    const headerEnd = batch.indexOf(0x0a, offset);
    const header = headerEnd < 0 ? "" : batch.toString("utf8", offset, headerEnd);
    const [, returnedOid, size] = /^([0-9a-f]+) blob ([0-9]+)$/.exec(header) ?? [];
    const start = headerEnd + 1, end = start + Number(size);
    if (returnedOid !== oid || !Number.isSafeInteger(end) || batch[end] !== 0x0a) {
      throw new Error(`Invalid cat-file blob record for ${commit}:${relative}`);
    }
    tree.set(relative, batch.subarray(start, end));
    offset = end + 1;
  }
  if (offset !== batch.length) throw new Error(`Unexpected cat-file output after blobs for ${commit}`);
  return tree;
}

function e3ExpectTrackedTree(cwd: string, expected: Map<string, Buffer>): void {
  const tracked = e3GitBytes(cwd, ["ls-files", "-z"]).toString("utf8").split("\0").filter(Boolean).sort();
  expect(tracked).toEqual([...expected.keys()].sort());
  for (const [relative, bytes] of expected) expect(fs.readFileSync(path.join(cwd, relative))).toEqual(bytes);
  expect(e3GitBytes(cwd, ["diff", "--cached", "--name-only"])).toHaveLength(0);
}

const e4OriginalRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface E4Fixture extends E3Fixture { root: ProjectRoot; }

type E4Behavior = "normal" | "controlled" | "skip" | "mutate" | "timeout" | "signal";

const e4IMPL_ARTIFACT = "src/e4_engine.cjs";

const e4TEST_ARTIFACT = "tests/e4_engine.test.cjs";

const e4Implementation = "exports.value = 42;\nexports.sum = (a, b) => { if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('numbers required'); return a + b; };\n";

const e4TestProgram = String.raw`'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const implementation = {};
new Function('exports', 'module', fs.readFileSync(path.join(process.cwd(), process.argv[2]), 'utf8'))(
  implementation, { exports: implementation });
const runId = process.argv[3];
const behavior = process.argv[4] || 'normal';
assert.equal(implementation.value, 42);
assert.equal(implementation.sum(2, 3), 5);
assert.throws(() => implementation.sum('2', 3), TypeError);
if (runId === 'module_generation') assert.deepEqual([implementation.sum(1, 2), implementation.sum(-3, 3)], [3, 0]);
else if (runId === 'unit_generation_impl') assert.equal(implementation.sum(10, -10), 0);
else assert.equal(typeof implementation.sum, 'function');
fs.appendFileSync(path.join(process.cwd(), 'e4-process-events.jsonl'),
  JSON.stringify({ runId, pid: process.pid, nonce: randomUUID(), cwd: process.cwd() }) + '\n');
if (behavior === 'controlled' && fs.existsSync(path.join(process.cwd(), 'fail-' + runId))) process.exitCode = 7;
if (behavior === 'mutate') fs.appendFileSync(path.join(process.cwd(), process.argv[2]), '// mutated by real acceptance\n');
if (behavior === 'timeout') setInterval(() => undefined, 1000);
if (behavior === 'signal') process.kill(process.pid, 'SIGTERM');
if (behavior === 'skip') process.stdout.write('TAP version 13\nok 1 - actual scenario # SKIP requested\n1..1\n');
else process.stdout.write('run=' + runId + ' independent assertions completed\n');
`;

function e4Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error("E4 " + label + ": " + result.code + ": " + result.error + "\n" + JSON.stringify(result.details));
  return result.data;
}

function e4ExpectContinuousHistory(project: Protocol.ProjectContext, snapshot: Specs.MutationSnapshot,
  label: string, before?: Specs.MutationSnapshot): void {
  const batches = snapshot.history?.batches;
  expect(batches?.length, label + " has actual persisted history").toBeGreaterThan(0);
  expect(batches?.at(-1)?.candidateSemanticRevision, label + " history tail").toBe(snapshot.semantic.revision);
  if (snapshot.semantic.version.kind !== "version") throw new Error("History observation requires the actual working version");
  expect(e2ReadMeta(project, snapshot.semantic.version.id).lifecycle?.mutationRevision,
    label + " lifecycle source").toBe(snapshot.revision);
  if (before !== undefined) {
    const prefix = before.history?.batches ?? [];
    expect(batches?.slice(0, prefix.length), label + " preserves original batches").toEqual(prefix);
    expect(batches?.length, label + " appends one real owner batch").toBe(prefix.length + 1);
    expect(batches?.at(-1)?.baseRevision, label + " original before mutation").toBe(before.revision);
  }
}

async function e4OpenFixture(base: string, hostGit = true): Promise<E4Fixture> {
  const fixture = await e2InitializeHistoricalGraphOne(base);
  expect(isOutsideDirectory(e4OriginalRoot, fixture.base)).toBe(true);
  const root: ProjectRoot = { cwd: fixture.base, root: path.join(fixture.base, "project-docs"),
    docs: fixture.project.docsRoot, meta: fixture.project.metaRoot };
  const startBytes = Buffer.from("module.exports = { value: 'version-start' };\r\n");
  writeFile(base, e4IMPL_ARTIFACT, startBytes);
  fs.appendFileSync(path.join(root.root, ".gitignore"),
    ".meta/acceptance/**/plan.local.json\n.meta/acceptance/**/executions/\n");
  gitCommitAll(root.root, "E4 historical /1 empty baseline");
  if (hostGit) {
    writeFile(base, ".gitignore", "project-docs/\ne4-process-events.jsonl\nfail-*\n");
    initRepo(fixture.base); gitCommitAll(fixture.base, "E4 version-start host bytes");
  }
  e4Data(await openVersion({ project: fixture.project, version: e3VERSION, title: "E4 actual lifecycle" }), "open");
  return { ...fixture, root, startBytes };
}

async function e4ReviewApply(project: Protocol.ProjectContext, layer: Protocol.Layer,
  scope: Parameters<typeof reviewLayer>[0]["scope"], changes: Specs.ChangeSet): Promise<void> {
  const includeChunks = changes.migration?.chunks.map((entry) => entry.source_id).sort();
  const discussion = e4Data(await reviewLayer({ project, layer, request: e3REQUEST, scope,
    ...(includeChunks === undefined ? {} : { includeChunks }) }), layer + " discussion");
  e4Data(await applyLayerDecision({ project, layer, request: e3REQUEST,
    contextToken: discussion.contextToken, changes,
    ...(includeChunks === undefined ? {} : { includeChunks }) }),
    layer + " accepted decision");
}

async function e4ReviewTestDesign(project: Protocol.ProjectContext): Promise<void> {
  await e4ReviewApply(project, "tdd", { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST },
    { decisions: [], graph: e3EmptyGraph() });
}

async function e4Design(fixture: E4Fixture): Promise<void> {
  const { project } = fixture;
  const baseFile = path.join(project.metaRoot, "spec-lifecycle", e3VERSION + ".base.json");
  expect(fs.existsSync(baseFile)).toBe(false);
  const start = e4Data(await readLayerLifecycleState({ project, version: e3VERSION }), "complete fixed version start");
  const unchangedBase = async (): Promise<void> => {
    expect(fs.existsSync(baseFile)).toBe(false);
    const source = e4Data(await readLayerLifecycleState({ project, version: e3VERSION }), "unchanged fixed version start");
    expect(source.state.base).toEqual(start.state.base);
  };
  await e4ReviewApply(project, "prd", { kind: "prd", file: e3PRD_FILE }, e3PrdChanges());
  e4Data(await confirmLayer({ project, layer: "prd" }), "PRD confirm");
  await unchangedBase();
  await e4ReviewApply(project, "fsd", { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT }, e3FsdChanges());
  const fsd = e4Data(await readMutationSnapshot({ project, version: { kind: "version", id: e3VERSION } }), "FSD source");
  const reviews = e4Data(await readInterfaceReviewRecords({ project, version: e3VERSION }), "review source");
  const context = e4Data(buildInterfaceReviewContext({ snapshot: fsd.semantic, existing: reviews.records }), "review context");
  e4Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(context) }), "FSD confirm with real review");
  await unchangedBase();
  const testBirth = e3TestTddBirth();
  for (const decision of testBirth.decisions) if (decision.action === "add") {
    decision.content = decision.content.replaceAll(e3TEST_ARTIFACT, e4TEST_ARTIFACT);
  }
  testBirth.graph.artifactBindings.set[0]!.target = e4TEST_ARTIFACT;
  await e4ReviewApply(project, "tdd", { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST }, testBirth);
  const implBirth = e3ImplementationTddBirth();
  for (const decision of implBirth.decisions) if (decision.action === "add") {
    decision.content = decision.content.replaceAll(e3IMPL_ARTIFACT, e4IMPL_ARTIFACT);
  }
  implBirth.graph.artifactBindings.set[0]!.target = e4IMPL_ARTIFACT;
  await e4ReviewApply(project, "tdd", { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, implBirth);
  await e4ReviewTestDesign(project);
  e4Data(await confirmLayer({ project, layer: "tdd" }), "TDD confirm");
  await unchangedBase();
}

async function e4Prepare(project: Protocol.ProjectContext, tdd = e3IMPL_FILE) {
  const result = e4Data(await prepareGeneration({ project, tdd }), "generation delivery");
  if (result.mode !== "prepare" || result.delivery.output !== "memory") throw new Error("E4 generation did not deliver its full memory bundle");
  expect(e2Sha256(result.delivery.content)).toBe(result.delivery.sha256);
  expect(Buffer.byteLength(result.delivery.content)).toBe(result.delivery.bytes);
  return result.delivery;
}

async function e4WriteReceipt(project: Protocol.ProjectContext, delivery: Pick<Delivery, "record" | "token">, content: string) {
  writeFile(project.cwd, delivery.record.target, content);
  const result = e4Data(await completeGeneration({ project, generationToken: delivery.token,
    changedFiles: [delivery.record.target] }), "real generated bytes receipt");
  if (result.mode !== "result") throw new Error("E4 receipt returned a delivery");
  expect(result.receipt).toMatchObject({ artifactAction: "write", artifactSha256: e2Sha256(content), active: true });
  return result.receipt;
}

async function e4Generate(fixture: E4Fixture, implementationTarget = e4IMPL_ARTIFACT,
  observeMigrationHistory = false): Promise<void> {
  let prior = observeMigrationHistory ? e4Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: e3VERSION } }), "migration before real generation receipts") : undefined;
  const implementation = await e4Prepare(fixture.project);
  expect(implementation.record.target).toBe(implementationTarget);
  await e4WriteReceipt(fixture.project, implementation, e4Implementation);
  if (prior !== undefined) {
    const after = e4Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: e3VERSION } }), "migration after implementation receipt");
    e4ExpectContinuousHistory(fixture.project, after, "migration implementation receipt", prior);
    prior = after;
  }
  const test = await e4Prepare(fixture.project, e3TEST_FILE);
  await e4WriteReceipt(fixture.project, test, e4TestProgram);
  if (prior !== undefined) {
    const after = e4Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: e3VERSION } }), "migration after test receipt");
    e4ExpectContinuousHistory(fixture.project, after, "migration test receipt", prior);
  }
  const records = e4Data(await readGenerationRecords({ project: fixture.project,
    version: { kind: "version", id: e3VERSION } }), "current generation");
  expect(records.check.passed, JSON.stringify(records.check.issues)).toBe(true);
  expect(records.receipts.filter((entry) => entry.active)).toHaveLength(2);
}

async function e4Configure(fixture: E4Fixture, behaviors: Record<string, E4Behavior> = {},
  implementationTarget = e4IMPL_ARTIFACT, version = e3VERSION): Promise<E4Acceptance.Plan> {
  const shown = e4Data(await E4Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "read required run identities");
  const snapshot = e4Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: version } }), "plan snapshot");
  const configuredRuns: E4Acceptance.TestRun[] = shown.scope.targets.flatMap((target) =>
    target.requiredRuns.map((run) => {
      const testTdd = run.testTdd;
      const file = target.targetFile ?? (testTdd === undefined ? undefined :
        snapshot.semantic.artifacts.find((entry) => entry.tdd === testTdd)?.target);
      if (file === undefined) throw new Error("Required run lost its actual test artifact: " + run.id);
      return { id: run.id, target: target.id, scenario: run.scenario, after: [],
        ...(testTdd === undefined ? { targetFile: file } : { testTdd }),
        command: { executable: process.execPath,
          args: [path.join(fixture.base, file),
            implementationTarget, run.id, behaviors[run.id] ?? "normal"],
          cwd: fixture.base, timeoutMs: behaviors[run.id] === "timeout" ? 100 : 10_000 } };
    }));
  const plan = e4Data(E4Acceptance.planAcceptance({
    version, snapshot: snapshot.semantic, affected: [],
    generation: e4Data(await readGenerationRecords({ project: fixture.project,
      version: { kind: "version", id: version } }), "plan generation"),
    existing: e4Data(await E4Acceptance.readAcceptanceRecords({ project: fixture.project, version }),
      "existing actual results").evidence, configuredRuns,
    sources: e4Data(await E4Acceptance.readAcceptanceSources({ project: fixture.project,
      version, configuredRuns }), "actual run sources"),
  }), "pure acceptance plan");
  const configured = e4Data(await E4Acceptance.configureAcceptance({
    project: fixture.project, command: "E4 independent required scenarios", plan,
  }), "configure actual plan");
  expect(configured.check.passed, JSON.stringify(configured.check.issues)).toBe(true);
  if (configured.plan === null) throw new Error("Actual acceptance plan was not saved");
  return configured.plan;
}

function e4RepositoryState(root: ProjectRoot) {
  return { host: gitTry(root.cwd, ["rev-parse", "HEAD"]), docs: git(root.root, ["rev-parse", "HEAD"]),
    hostIndex: fs.existsSync(path.join(root.cwd, ".git", "index")) ? fs.readFileSync(path.join(root.cwd, ".git", "index")) : null,
    docsIndex: fs.readFileSync(path.join(root.root, ".git", "index")),
    hostFiles: treeDigest(root.cwd, [".git", "project-docs"]), docsFiles: treeDigest(root.root, [".git"]) };
}

function e4ExpectRepositoryState(root: ProjectRoot, expected: ReturnType<typeof e4RepositoryState>): void {
  const actual = e4RepositoryState(root);
  expect(actual.host).toBe(expected.host); expect(actual.docs).toBe(expected.docs);
  expect(actual.hostIndex).toEqual(expected.hostIndex); expect(actual.docsIndex).toEqual(expected.docsIndex);
  expectSameDigest(expected.hostFiles, actual.hostFiles); expectSameDigest(expected.docsFiles, actual.docsFiles);
}

async function e4Confirm(fixture: E4Fixture, _label = "confirm", version = e3VERSION) {
  return e4Data(await confirmVersion({ project: fixture.project, version, accepted: true }), "final confirm");
}

const e48UnitArtifact = "tests/e4_engine.unit.test.cjs";

const e48Owners = [
  { owner: e3IMPL_ROOT, ownerFile: e3IMPL_FILE, target: e4IMPL_ARTIFACT },
  { owner: e3IMPL_TEST, ownerFile: e3IMPL_FILE, target: e48UnitArtifact },
  { owner: e3FSD_TEST, ownerFile: e3FSD_FILE, target: e4TEST_ARTIFACT },
] as const;

const e48FsdScope = { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT } as const;

const e48TddScope = { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP } as const;

const e48PrdScope = { kind: "prd", file: e3PRD_FILE } as const;

const e48ParentClause = "The engine must return 5 when sum receives 2 and 3.";
const e48ModuleSignature = "export function sum(a: number, b: number): number;";
const e48ModuleCriterion = "WHEN a caller invokes sum(2, 3) through the module interface THEN the module SHALL return 5.";

const e48ModuleChecks = String.raw`assert.equal(sum(2, 3), 5);
assert.throws(() => sum('2', 3), TypeError);`;
const e48CombinedModuleCheck = "assert.deepEqual([sum(1, 2), sum(-3, 3)], [3, 0]);";

const e48ModuleProgram = String.raw`'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { sum } = require(path.join(process.cwd(), process.argv[2]));
const runId = process.argv[3];
assert.ok(runId === 'module_generation' || runId === 'quality_generation_test');
${e48ModuleChecks}
if (runId === 'module_generation') ${e48CombinedModuleCheck}
`;

const e48ChildClause = (result: number) => `This file implements sum(2, 3) as ${result}.`;

function e48ModuleCoverage(unitTargets: string[]): Specs.TestCoverage {
  return { test: e3FSD_TEST, kind: "module", subjects: [e3FSD_RESP], testTdds: [], childTests: [], unitTargets,
    requiredRuns: [{ id: "module_generation", scenario: null }, { id: "quality_generation_test", scenario: null }] };
}

function e48FsdBirth(): Specs.ChangeSet {
  const changes = e3FsdChanges();
  changes.graph.add = [{ src: e3PRD_ROOT, dst: e3FSD_ROOT, rel: "derives" }];
  changes.graph.artifactBindings.set = [{ owner: e3FSD_TEST, target: e4TEST_ARTIFACT }];
  changes.graph.testCoverage.set = [e48ModuleCoverage([])];
  for (const decision of changes.decisions) {
    if (decision.action !== "add") continue;
    if (decision.id === e3FSD_ROOT) {
      decision.content = decision.content.replace("export function generationRoot(input: string): Promise<string>;", e48ModuleSignature);
    }
    if (decision.id === e3FSD_RESP) {
      decision.content = decision.content.replace("### 对外接口", `${e48ParentClause}\n\n### 对外接口`);
    }
    if (decision.id === e3FSD_TEST) {
      decision.content = decision.content.replace("### 对外接口",
        `2. ${e48ModuleCriterion}\n\n\`\`\`yaml\ntarget_file: ${e4TEST_ARTIFACT}\n\`\`\`\n\n### 对外接口`);
    }
  }
  return changes;
}

function e48TddBirth(sum: number): Specs.ChangeSet {
  const changes = e3ImplementationTddBirth();
  changes.graph.artifactBindings.set = [{ owner: e3IMPL_ROOT, target: e4IMPL_ARTIFACT },
    { owner: e3IMPL_TEST, target: e48UnitArtifact }];
  changes.graph.testCoverage.set = [
    { test: e3IMPL_TEST, kind: "unit", subjects: [e3IMPL_ROOT], testTdds: [], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "unit_generation_impl", scenario: null }] },
    e48ModuleCoverage([e3IMPL_TEST]),
  ];
  for (const decision of changes.decisions) {
    if (decision.action !== "add") continue;
    if (decision.id === e3IMPL_TEST) decision.content = decision.content.replace(e3IMPL_ARTIFACT, e48UnitArtifact);
    if (decision.id === e3IMPL_ROOT) {
      decision.content = decision.content.replace(e3IMPL_ARTIFACT, e4IMPL_ARTIFACT) + "\n\n" + e48ChildClause(sum) + "\n";
    }
  }
  return changes;
}

async function e48Snapshot(project: Protocol.ProjectContext, version: Protocol.VersionRef) {
  return e4Data(await readMutationSnapshot({ project, version }), "read the actual selected version graph").semantic;
}

async function e48CloseFsdCoverage(project: Protocol.ProjectContext, version: string): Promise<void> {
  expect(e4Data(await reopenLayer({ project, layer: "fsd" }), "review coverage after its actual unit design").phase).toBe("fsd-creating");
  await e4ReviewApply(project, "fsd", e48FsdScope, { decisions: [], graph: e3EmptyGraph() });
  const current = await e48Snapshot(project, { kind: "version", id: version });
  const records = e4Data(await readInterfaceReviewRecords({ project, version }), "direct graph interface reviews");
  const review = e4Data(buildInterfaceReviewContext({ snapshot: current, existing: records.records }), "direct FSD contract");
  expect(e4Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(review) }),
    "confirm unchanged FSD clauses and current test coverage").phase).toBe("fsd-confirm");
}

async function e48WriteArtifacts(project: Protocol.ProjectContext, version: string,
  moduleProgram = e48ModuleProgram) {
  const completed = [];
  for (const identity of e48Owners) {
    const result = e4Data(await prepareGeneration({ project, version, owner: identity.owner, output: "memory" }),
      "prepare by the actual artifact owner " + identity.owner);
    if (result.mode !== "prepare" || result.delivery.output !== "memory") throw new Error("Expected a full memory delivery for " + identity.owner);
    const { delivery } = result;
    expect(delivery.record).toMatchObject({ ...identity, version: { kind: "version", id: version }, artifactAction: "write" });
    expect(delivery.content).toContain(`<!-- @id:${identity.owner} -->`);
    if (identity.owner !== e3FSD_TEST) {
      expect(delivery.content).toContain(e48ChildClause(5));
    }
    if (identity.owner === e3IMPL_TEST) {
      expect(delivery.content).toContain(`<!-- @id:${e3IMPL_ROOT} -->`);
      expect(delivery.content).toContain("## Current tested artifact");
      expect(delivery.content).toContain(`"tested_file": "${e4IMPL_ARTIFACT}"`);
      expect(delivery.content).toContain(e4Implementation);
      expect(delivery.content).toContain(`"target_file": "${e48UnitArtifact}"`);
    }
    if (identity.owner === e3FSD_TEST) {
      expect(delivery.content).toContain(`<!-- @id:${e3FSD_ROOT} -->`);
      expect(delivery.content).toContain(e48ModuleSignature);
      expect(delivery.content).toContain(e48ModuleCriterion);
      expect(delivery.content).not.toContain(e48ParentClause);
      expect(delivery.content).not.toContain(e48ChildClause(5));
      expect(delivery.content).not.toContain("## Current tested artifact");
    }
    if (identity.owner !== e3IMPL_ROOT) expect(delivery.record.tdd).toBeUndefined();
    const unitProgram = e4TestProgram.replace("const runId = process.argv[3];",
      "const runId = process.argv[3];\nassert.equal(runId, 'unit_generation_impl');");
    const program = identity.owner === e3IMPL_ROOT ? e4Implementation + "// /2 managed implementation\n"
      : identity.owner === e3FSD_TEST ? moduleProgram : unitProgram;
    const receipt = await e4WriteReceipt(project, delivery, program);
    expect(receipt).toMatchObject({ ...identity, deliveryId: delivery.record.id, artifactAction: "write", active: true });
    completed.push({ ...identity, receipt, token: delivery.token, bytes: Buffer.from(program) });
  }
  const records = e4Data(await readGenerationRecords({ project, version: { kind: "version", id: version } }), "verify all three direct owners");
  expect(records.check).toMatchObject({ passed: true, issues: [] });
  expect(records.receipts.filter(({ active }) => active)).toHaveLength(e48Owners.length);
  expect(records.receipts.filter(({ active }) => active)).toEqual(expect.arrayContaining(completed.map(({ receipt }) => receipt)));
  return completed;
}

describe("unit_version_recovery | explicit artifacts discard and layer reopen", () => {
  it("restores only selected original artifact bytes, deletes a selected new file and keeps the confirmed design", { timeout: 180_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e3OpenFixture(base, { git: false });
      await e3ConfirmDesign(fixture);
      const implementation = await e3Prepare(fixture.project);
      const originals = e3Data(await readVersionArtifacts({ project: fixture.project, version: e3VERSION }), "selected originals");
      expect(originals.entries.map((entry) => entry.target)).toEqual([e3IMPL_ARTIFACT]);
      await e3WriteAndComplete(fixture.project, implementation, "export const value = 'first';\n");
      await e3WriteAndComplete(fixture.project, await e3Prepare(fixture.project), "export const value = 'second';\n");
      const test = await e3Prepare(fixture.project, e3TEST_FILE);
      await e3WriteAndComplete(fixture.project, test, "export const generatedTest = true;\n");
      const outside = path.join(fixture.base, "user-outside.bin"), outsideBytes = Buffer.from([0, 255, 7]);
      fs.writeFileSync(outside, outsideBytes);
      const before = e3Data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: e3VERSION } }), "confirmed source");
      const currentFile = path.join(fixture.project.metaRoot, "spec-lifecycle", e3VERSION + ".json");
      const baseFile = path.join(fixture.project.metaRoot, "spec-lifecycle", e3VERSION + ".base.json");
      const currentBytes = fs.readFileSync(currentFile);
      expect(fs.existsSync(baseFile)).toBe(false);
      const target = { kind: "artifacts" as const, version: e3VERSION, tdds: [e3IMPL_FILE, e3TEST_FILE] };
      const beforePreview = treeDigest(fixture.base);
      const preview = e3Data(await planRevert({ project: fixture.project, target }), "artifact preview");
      expectSameDigest(beforePreview, treeDigest(fixture.base));
      expect(preview).toMatchObject({ target, preserveSpecs: true, binding: null, repositories: [] });
      expect(preview.files).toEqual(expect.arrayContaining([e3IMPL_ARTIFACT, e3TEST_ARTIFACT]));
      expect(preview.files).not.toContain("user-outside.bin");
      expect(await executeRevert({ project: fixture.project, target, expectedFingerprint: "0".repeat(64), confirm: true }))
        .toMatchObject({ ok: false, code: "STALE_INPUT" });
      const result = e3Data(await executeRevert({ project: fixture.project, target,
        expectedFingerprint: preview.fingerprint, confirm: true }), "artifact revert");
      expect(result).toMatchObject({ kind: "artifacts", restoredVersion: e3VERSION, phase: "tdd-confirm", remoteChanged: false });
      expect(fs.readFileSync(path.join(fixture.base, e3IMPL_ARTIFACT))).toEqual(fixture.startBytes);
      expect(fs.existsSync(path.join(fixture.base, e3TEST_ARTIFACT))).toBe(false);
      expect(fs.readFileSync(outside)).toEqual(outsideBytes);
      expect(e3Data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: e3VERSION } }), "preserved source").semantic).toEqual(before.semantic);
      expect(fs.readFileSync(currentFile)).toEqual(currentBytes);
      expect(fs.existsSync(baseFile)).toBe(false);
      expect(await resolveGenerationToken({ project: fixture.project, generationToken: implementation.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      const records = e3Data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: e3VERSION } }), "invalidated generation");
      expect(records.deliveries.every((entry) => !entry.active)).toBe(true);
      expect(records.receipts.every((entry) => !entry.active)).toBe(true);
      expect(await planRevert({ project: fixture.project, target: { ...target, tdds: [] } })).toMatchObject({ ok: false, code: "USAGE_ERROR" });
      expect(await planRevert({ project: fixture.project, target: { ...target, tdds: [e3IMPL_FILE, e3IMPL_FILE] } })).toMatchObject({ ok: false, code: "USAGE_ERROR" });
      expect((await e3Prepare(fixture.project)).token).not.toBe(implementation.token);
    });
  });

  it("initializes /2, corrects a child design under an unchanged confirmed clause, and restores each artifact owner separately", { timeout: 300_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const { context: project, specificationState } = e4Data(await initializeProject({ cwd: base, name: "direct_artifacts",
        entrypoint: versioningEntrypoint() }), "initialize a fresh project");
      expect(specificationState).toBe("empty");
      const empty = await e48Snapshot(project, { kind: "baseline" });
      expect(empty).toMatchObject({ graphSchema: "ait-specgraph/2", chunks: [], edges: [], artifacts: [], testCoverage: [] });
      const version = { kind: "version", id: e3VERSION } as const;
      const implementation = path.join(base, e4IMPL_ARTIFACT);
      const original = Buffer.from("module.exports = { value: 'original' };\r\n");
      fs.mkdirSync(path.dirname(implementation), { recursive: true });
      fs.writeFileSync(implementation, original);
      const originalMode = fs.statSync(implementation).mode & 0o7777;
      const sentinel = path.join(base, "unmanaged.bin");
      const sentinelBytes = Buffer.from([0, 255, 13, 10]);
      fs.writeFileSync(sentinel, sentinelBytes);
      expect(e4Data(await openVersion({ project, version: version.id }), "open from the empty /2 baseline"))
        .toMatchObject({ phase: "empty", basedOn: null });
      expect((await e48Snapshot(project, version)).graphSchema).toBe("ait-specgraph/2");
      await e4ReviewApply(project, "prd", e48PrdScope, e3PrdChanges());
      expect(e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the real PRD").phase).toBe("prd-confirm");
      await e4ReviewApply(project, "fsd", e48FsdScope, e48FsdBirth());
      const fsd = await e48Snapshot(project, version);
      const review = e4Data(buildInterfaceReviewContext({ snapshot: fsd, existing: [] }), "initial interface review");
      e4Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(review) }), "initial FSD confirmation");
      await e4ReviewApply(project, "tdd", e48TddScope, e48TddBirth(6));
      await e48CloseFsdCoverage(project, version.id);
      const fsdConfirmations = e4Data(await readLayerConfirmations({ project, version: version.id, layer: "fsd", projection: "identities" }),
        "current effective FSD confirmations");
      expect(fsdConfirmations.at(-1)).toMatchObject({ layer: "fsd", changedChunks: [], batchIds: [] });
      const incorrectlyDesigned = await e48Snapshot(project, version);
      const child = incorrectlyDesigned.chunks.find(({ id }) => id === e3IMPL_ROOT)!;
      const document = incorrectlyDesigned.documents.find(({ file }) => file === e3IMPL_FILE)!;
      const range = document.chunks.find(({ id }) => id === child.id)!;
      const parent = incorrectlyDesigned.chunks.find(({ id }) => id === e3FSD_RESP)!;
      expect(child.content).toContain(e48ChildClause(6));
      expect(parent.content).toContain(e48ParentClause);
      const beforeCorrection = treeDigest(path.dirname(project.docsRoot), [".git"]);
      expect(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: { ...e48TddScope, parent: e3FSD_TEST } }))
        .toMatchObject({ ok: false, code: "DEPENDENCY_INVALID" });
      const correction = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: e48TddScope }),
        "open a correction with the actual confirmed parent");
      expect(correction.input.requiredDecisions).toContain(e3IMPL_ROOT);
      expect(correction.input.relations).toContainEqual({ src: e3FSD_RESP, dst: e3IMPL_ROOT, rel: "details" });
      expect(correction.input.items.some((item) => item.source.sha256 === parent.source.sha256 && item.content.includes(e48ParentClause))).toBe(true);
      expectSameDigest(beforeCorrection, treeDigest(path.dirname(project.docsRoot), [".git"]));
      const apply = (decisions: Specs.Decision[]) => applyLayerDecision({ project, layer: "tdd", request: e3REQUEST,
        contextToken: correction.contextToken, changes: { decisions, graph: e3EmptyGraph() } });
      const parentDocument = incorrectlyDesigned.documents.find(({ file }) => file === e3FSD_FILE)!;
      expect(await apply([{ id: parent.id, action: "modify", before: { file: parentDocument.file,
        documentSha256: parentDocument.sha256, range: parentDocument.chunks.find(({ id }) => id === parent.id)! },
        content: parent.content.replace(e48ParentClause, "The engine must return 6 when sum receives 2 and 3."),
        reason: "Attempt to change the parent using the child discussion." }])).toMatchObject({ ok: false });
      expectSameDigest(beforeCorrection, treeDigest(path.dirname(project.docsRoot), [".git"]));
      expect(e4Data(await apply([{ id: child.id, action: "modify", before: { file: document.file, documentSha256: document.sha256, range },
        content: child.content.replace(e48ChildClause(6), e48ChildClause(5)),
        reason: "Correct the file design to match the already confirmed engine clause." }]), "accept the actual child correction").changed)
        .toEqual([e3IMPL_ROOT]);
      const corrected = await e48Snapshot(project, version);
      expect(corrected.documents.find(({ file }) => file === e3FSD_FILE)).toEqual(incorrectlyDesigned.documents.find(({ file }) => file === e3FSD_FILE));
      expect(corrected.chunks.find(({ id }) => id === e3IMPL_ROOT)?.content).toContain(e48ChildClause(5));
      expect(corrected.edges).toEqual(incorrectlyDesigned.edges);
      expect(corrected.artifacts).toEqual(incorrectlyDesigned.artifacts);
      expect(e4Data(await readVersionSnapshot({ project }), "child correction leaves TDD open").phase).toBe("tdd-creating");
      for (const { owner } of e48Owners) {
        expect(await prepareGeneration({ project, owner })).toMatchObject({ ok: false, code: "TDD_NOT_CONFIRMED" });
      }
      await e4ReviewApply(project, "tdd", e48TddScope, { decisions: [], graph: e3EmptyGraph() });
      expect(e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the corrected design").phase).toBe("tdd-confirm");
      const files = await e48WriteArtifacts(project, version.id);
      const confirmed = await e48Snapshot(project, version);
      const activeFiles = new Map(files.map(({ target, bytes }) => [target, bytes]));
      for (const selected of [...files].reverse()) {
        const selection = { kind: "artifacts" as const, version: version.id, owners: [selected.owner] };
        const before = treeDigest(base, [".git"]);
        const preview = e4Data(await planRevert({ project, target: selection }), "preview only " + selected.owner);
        expect(preview).toMatchObject({ target: selection, preserveSpecs: true });
        expect(preview.files.filter((file) => !file.startsWith("project-docs/"))).toEqual([selected.target]);
        expectSameDigest(before, treeDigest(base, [".git"]));
        expect(e4Data(await executeRevert({ project, target: selection, expectedFingerprint: preview.fingerprint, confirm: true }),
          "restore only " + selected.owner)).toMatchObject({ phase: "tdd-confirm", restoredVersion: version.id, remoteChanged: false });
        activeFiles.delete(selected.target);
        const absolute = path.join(base, selected.target);
        if (selected.owner === e3IMPL_ROOT) {
          expect(fs.readFileSync(absolute)).toEqual(original);
          expect(fs.statSync(absolute).mode & 0o7777).toBe(originalMode);
        } else {
          expect(fs.existsSync(absolute)).toBe(false);
        }
        for (const [file, bytes] of activeFiles) expect(fs.readFileSync(path.join(base, file))).toEqual(bytes);
        expect(fs.readFileSync(sentinel)).toEqual(sentinelBytes);
        expect(await resolveGenerationToken({ project, generationToken: selected.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
        expect(await e48Snapshot(project, version)).toEqual(confirmed);
      }
    });
  });

  it("discards the working round and permits a new same-number round whose old discussion and generation tokens stay invalid", { timeout: 180_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e3OpenFixture(base, { git: false }), project = fixture.project;
      const baseline = e2LoadedStorage(fixture.baseline), oldRequest = await e3ConfirmDesign(fixture);
      const delivery = await e3Prepare(project);
      await e3WriteAndComplete(project, delivery, "export const discardMe = true;\n");
      const outside = path.join(fixture.base, "user.txt"); fs.writeFileSync(outside, "keep user\n");
      const sourcePaths = e3Data(await listLayerSourcePaths({ project, version: e3VERSION }), "selected version's original sources before discard");
      expect(sourcePaths).not.toContain("project-docs/.meta/spec-lifecycle/" + e3VERSION + ".base.json");
      expect(sourcePaths.some((file) => file.includes("/changes/"))).toBe(true);
      const unrelated = [
        "project-docs/.meta/spec-lifecycle/" + e3VERSION + "/sources/user-notes.txt",
        "project-docs/.meta/spec-lifecycle/" + e3VERSION + "/documents/user-notes.txt",
        "project-docs/.meta/spec-lifecycle/v9.9/user-history.bin",
      ];
      for (const file of unrelated) {
        fs.mkdirSync(path.dirname(path.join(project.cwd, file)), { recursive: true });
        fs.writeFileSync(path.join(project.cwd, file), "unrelated original user bytes\n");
      }
      const target = { kind: "discard" as const, version: e3VERSION };
      const beforePreview = treeDigest(fixture.base);
      const preview = e3Data(await planRevert({ project, target }), "discard preview");
      expectSameDigest(beforePreview, treeDigest(fixture.base));
      expect(preview.invalidatedVersions).toEqual([e3VERSION]);
      expect(preview.files).toEqual(expect.arrayContaining(sourcePaths));
      for (const file of unrelated) expect(preview.files).not.toContain(file);
      expect(e3Data(await executeRevert({ project, target, expectedFingerprint: preview.fingerprint, confirm: true }), "discard"))
        .toMatchObject({ kind: "discard", restoredVersion: null, phase: null, remoteChanged: false });
      expect(await readVersionSnapshot({ project })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
      expect(fs.existsSync(path.join(project.metaRoot, "versions", e3VERSION + ".yaml"))).toBe(false);
      expect(fs.existsSync(path.join(project.metaRoot, "spec-lifecycle", e3VERSION + ".json"))).toBe(false);
      for (const file of sourcePaths) expect(fs.existsSync(path.join(project.cwd, file))).toBe(false);
      for (const file of unrelated) expect(fs.readFileSync(path.join(project.cwd, file), "utf8")).toBe("unrelated original user bytes\n");
      expect(e2LoadedStorage(e3Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "discard baseline"))).toEqual(baseline);
      expect(fs.readFileSync(path.join(fixture.base, e3IMPL_ARTIFACT))).toEqual(fixture.startBytes);
      expect(fs.readFileSync(outside, "utf8")).toBe("keep user\n");
      e3Data(await openVersion({ project, version: e3VERSION }), "new same-number round");
      expect(await applyLayerDecision(oldRequest)).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE" });
      expect(await resolveGenerationToken({ project, generationToken: delivery.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      await e3ConfirmDesign(fixture);
      expect((await e3Prepare(project)).token).not.toBe(delivery.token);
    });
  });

  it.each([
    { stage: "only its binding", hasPreparation: false, hasResult: false },
    { stage: "a completed preparation", hasPreparation: true, hasResult: false },
    { stage: "a partial execution and a legacy external log reference", hasPreparation: true, hasResult: true },
  ])("discards an unfinished acceptance round with $stage", { timeout: 180_000 }, async ({ hasPreparation, hasResult }) => {
    await withVersionWorkspace(async (base) => {
      const { context: project } = e4Data(await initializeProject({ cwd: base, name: "discard_acceptance",
        entrypoint: versioningEntrypoint() }), "initialize the direct TEST fixture");
      const version = e3VERSION;
      const preparation = "fixture_ready";
      const runner = { protocol: "ait-test-runner/1", file: ["node", "{file}", e4IMPL_ARTIFACT, "{runId}"],
        session: ["node", "{file}", "--session"],
        prepare: { [preparation]: ["node", "-e", "process.stdout.write('fixture ready')"] }, timeoutMs: 10_000 };
      fs.appendFileSync(path.join(project.metaRoot, "config.yaml"), "\nacceptance_runner: " + JSON.stringify(runner) + "\n");
      const original = Buffer.from("module.exports = { value: 'before this round' };\r\n");
      writeFile(base, e4IMPL_ARTIFACT, original);
      writeFile(base, ".gitignore", "project-docs/\n");
      initRepo(base);
      gitCommitAll(base, "host before the incomplete acceptance round");
      const baselineRef = { kind: "baseline" } as const;
      const baseline = e2LoadedStorage(e4Data(await readMutationSnapshot({ project, version: baselineRef }), "read the pre-round baseline"));
      e4Data(await openVersion({ project, version }), "open a working round");

      const withExecution = (changes: Specs.ChangeSet): Specs.ChangeSet => {
        for (const coverage of changes.graph.testCoverage.set) {
          coverage.requiredRuns = coverage.requiredRuns.map((run) => ({ ...run,
            scenario: run.id === "module_generation" ? e3FSD_RESP : run.scenario,
            execution: { select: "file", prepare: coverage.kind === "unit" ? [preparation] : [] },
          }));
        }
        return changes;
      };
      await e4ReviewApply(project, "prd", e48PrdScope, e3PrdChanges());
      e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the PRD");
      await e4ReviewApply(project, "fsd", e48FsdScope, withExecution(e48FsdBirth()));
      const fsd = await e48Snapshot(project, { kind: "version", id: version });
      const review = e4Data(buildInterfaceReviewContext({ snapshot: fsd, existing: [] }), "review the direct FSD");
      e4Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(review) }), "confirm the FSD");
      await e4ReviewApply(project, "tdd", e48TddScope, withExecution(e48TddBirth(5)));
      await e48CloseFsdCoverage(project, version);
      await e4ReviewApply(project, "tdd", e48TddScope, { decisions: [], graph: e3EmptyGraph() });
      e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the TDD");
      const moduleChecks = `const { sum } = require(path.join(cwd, ${JSON.stringify(e4IMPL_ARTIFACT)}));
${e48ModuleChecks}`;
      const moduleProgram = sessionTestProgram({
        module_generation: moduleChecks + "\n" + e48CombinedModuleCheck,
        quality_generation_test: moduleChecks,
      });
      await e48WriteArtifacts(project, version, moduleProgram);

      const config = e4Data(await E4Acceptance.readAcceptanceConfiguration({ project }), "read the routed TEST plan");
      expect(config.check.passed, JSON.stringify(config.check.issues)).toBe(true);
      const { plan } = config;
      if (plan === null) throw new Error("Missing the fixture's actual TEST plan");
      expect(plan.runs.map(({ id, target, targetFile }) => [id, target, targetFile])).toEqual([
        ["unit_generation_impl", e3IMPL_TEST, e48UnitArtifact],
        ["module_generation", e3FSD_TEST, e4TEST_ARTIFACT],
        ["quality_generation_test", e3FSD_TEST, e4TEST_ARTIFACT],
      ]);

      const otherVersionLog = "project-docs/.meta/acceptance/v0.9/logs/retained.log";
      const retainedBytes = Buffer.from("retained log from a different version\n");
      writeFile(base, otherVersionLog, retainedBytes);
      const formerCheckout = path.join(path.dirname(base), "former checkout");
      const formerLogPath = "project-docs/.meta/acceptance/" + version + "/logs/previous-run.log";
      const externalLog = path.join(formerCheckout, formerLogPath);
      const externalBytes = Buffer.from("recorded output from the previous checkout\n");
      if (hasResult) writeFile(formerCheckout, formerLogPath, externalBytes);

      const payloadOf = ({ payload }: E4Registry.Record) => JSON.parse(Buffer.from(payload).toString("utf8")) as
        E4Acceptance.AcceptanceRoundBinding | E4Acceptance.AcceptancePreparationResult | LedgerPayload;
      const interruption: Protocol.Failure = { ok: false, code: "WRITE_FAILED", error: "Interrupted at the acceptance ledger boundary" };
      const openAppender = E4Registry.openAcceptanceAppender;
      let firstModuleRun: string | undefined;
      const appender = vi.spyOn(E4Registry, "openAcceptanceAppender").mockImplementation(async (input) => {
        const opened = await openAppender(input);
        if (!opened.ok) return opened;
        return { ok: true, data: { append: async (record) => {
          const fact = payloadOf(record);
          if (fact.schema === "ait-acceptance-round/1") return opened.data.append(record);
          if (fact.schema === "ait-acceptance-preparation/1") {
            if (!hasPreparation) return interruption;
            const saved = await opened.data.append(record);
            return saved.ok && !hasResult ? interruption : saved;
          }
          expect(fact.evidence).toMatchObject({ status: "passed", exitCode: 0, logRef: null });
          if (fact.evidence.runId === "unit_generation_impl") {
            expect(fact.evidence.target).toBe(e3IMPL_TEST);
            return opened.data.append(record);
          }
          expect(fact.evidence.target).toBe(e3FSD_TEST);
          if (firstModuleRun === undefined) {
            firstModuleRun = fact.evidence.runId;
            return opened.data.append(record);
          }
          // Fail the current publication while retaining the executed result in the historical log-bearing format.
          const { schema, evidence, command, materialFingerprint } = fact;
          const payload = Buffer.from(JSON.stringify({ schema, evidence: { ...evidence, logRef: externalLog, attempt: 1 },
            command, materialFingerprint, logSha256: e2Sha256(externalBytes) }));
          const saved = await opened.data.append({ ...record, payload, payloadHash: e2Sha256(payload) });
          return saved.ok ? interruption : saved;
        } } };
      });
      try {
        expect(await E4Acceptance.executeAcceptance({ project, plan, purpose: "acceptance.run" })).toMatchObject({
          ...interruption, details: { effect: "partial" },
        });
      } finally {
        appender.mockRestore();
      }

      const ledgerInput = { project, version, kind: "acceptance" } as const;
      const ledger = e4Data(await E4Registry.readRecords(ledgerInput), "read the durable interrupted round");
      const facts = ledger.records.map(payloadOf);
      const expectedSchemas = ["ait-acceptance-round/1"];
      if (hasPreparation) expectedSchemas.push("ait-acceptance-preparation/1");
      if (hasResult) expectedSchemas.push("ait-acceptance-result/1", "ait-acceptance-result/1", "ait-acceptance-result/1");
      expect(facts.map(({ schema }) => schema).sort()).toEqual(expectedSchemas.sort());
      const round = ledger.records.find((record) => payloadOf(record).schema === "ait-acceptance-round/1")!;
      expect(payloadOf(round)).toMatchObject({ roundId: round.id, purpose: "acceptance.run", planId: plan.id });
      const preparationRecord = ledger.records.find((record) => payloadOf(record).schema === "ait-acceptance-preparation/1");
      if (preparationRecord !== undefined) expect(payloadOf(preparationRecord)).toMatchObject({
        name: preparation, status: "passed", exitCode: 0, roundBinding: { recordId: round.id, payloadHash: round.payloadHash },
      });
      if (hasResult) {
        const trace = readTrace<{ runId: string; testFile: string; pid: number }>(path.join(base, "run-events.jsonl"));
        expect(trace.map(({ runId, testFile }) => [runId, testFile]).sort()).toEqual([
          ["module_generation", e4TEST_ARTIFACT], ["quality_generation_test", e4TEST_ARTIFACT],
        ]);
        expect(new Set(trace.map(({ pid }) => pid)).size).toBe(1);
        const executions = facts.filter((fact) => fact.schema === "ait-acceptance-result/1");
        const unit = executions.find(({ evidence }) => evidence.runId === "unit_generation_impl");
        const retainedModule = executions.find(({ evidence }) => evidence.runId === firstModuleRun);
        const historicalModule = executions.find(({ evidence }) => evidence.target === e3FSD_TEST && evidence.runId !== firstModuleRun);
        const unitRecord = ledger.records.find(({ id }) => id === unit?.evidence.id);
        expect(unit).toMatchObject({ evidence: { target: e3IMPL_TEST, status: "passed", exitCode: 0, logRef: null },
          roundBinding: { recordId: round.id, payloadHash: round.payloadHash },
          preparations: [{ name: preparation, recordId: preparationRecord?.id, payloadHash: preparationRecord?.payloadHash }] });
        expect(retainedModule).toMatchObject({ evidence: { target: e3FSD_TEST, status: "passed", exitCode: 0, logRef: null },
          roundBinding: { recordId: round.id, payloadHash: round.payloadHash },
          prerequisites: [{ runId: "unit_generation_impl", recordId: unitRecord?.id, payloadHash: unitRecord?.payloadHash }] });
        expect(historicalModule).toMatchObject({
          evidence: { target: e3FSD_TEST, status: "passed", exitCode: 0, logRef: externalLog },
          logSha256: e2Sha256(externalBytes),
        });
        expect(historicalModule?.roundBinding).toBeUndefined();
        const acceptance = e4Data(await E4Acceptance.readAcceptanceRecords({ project, version }),
          "read the current and historical acceptance results");
        expect(acceptance.evidence).toEqual(expect.arrayContaining(executions.map(({ evidence }) => expect.objectContaining({
          id: evidence.id, runId: evidence.runId, status: "passed", exitCode: 0, logRef: evidence.logRef,
        }))));
      } else {
        expect(fs.existsSync(path.join(base, "run-events.jsonl"))).toBe(false);
      }
      const owned = e4Data(await E4Registry.listRecordPaths(ledgerInput), "list the current version's index and records");
      expect(owned).toHaveLength(facts.length + 1);
      for (const file of owned) expect(fs.existsSync(path.join(base, file))).toBe(true);
      const currentLedgerPrefix = path.posix.dirname(ledger.index.path) + "/";
      const target = { kind: "discard", version } as const;
      if (hasResult) {
        const readRecords = E4Registry.readRecords;
        const corrupted = vi.spyOn(E4Registry, "readRecords").mockImplementation(async (input) => {
          const result = await readRecords(input);
          if (!result.ok || input.kind !== "acceptance") return result;
          return {
            ...result,
            data: {
              ...result.data,
              records: result.data.records.map((record) => {
                const payload = JSON.parse(Buffer.from(record.payload).toString("utf8")) as LedgerPayload;
                if (payload.schema !== "ait-acceptance-result/1") return record;
                const corruptedPayload = Buffer.from(JSON.stringify({
                  ...payload, evidence: { ...payload.evidence, id: payload.evidence.id + "-corrupt" },
                }));
                return { ...record, payload: corruptedPayload };
              }),
            },
          };
        });
        try {
          expect(await planRevert({ project, target })).toMatchObject({
            ok: false, code: "SOURCE_INVALID", details: { effect: "none" },
          });
        } finally {
          corrupted.mockRestore();
        }
      }
      const before = treeDigest(base);
      const preview = e4Data(await planRevert({ project, target }), "preview discarding the unfinished round");
      expect(preview).toMatchObject({ target, preserveSpecs: false, invalidatedVersions: [version] });
      expect(preview.files.filter((file) => file.startsWith(currentLedgerPrefix))).toEqual(owned.slice().sort());
      expect(preview.files).not.toContain(otherVersionLog);
      expect(preview.files).not.toContain(formerLogPath);
      expectSameDigest(before, treeDigest(base));

      const reverted = e4Data(await executeRevert({ project, target, expectedFingerprint: preview.fingerprint, confirm: true }), "discard the unfinished round");
      expect(reverted).toEqual({ kind: "discard", restoredVersion: null, files: preview.files, phase: null, remoteChanged: false });
      for (const file of owned) expect(fs.existsSync(path.join(base, file))).toBe(false);
      expect(fs.readFileSync(path.join(base, otherVersionLog))).toEqual(retainedBytes);
      if (hasResult) expect(fs.readFileSync(externalLog)).toEqual(externalBytes);
      expect(fs.readFileSync(path.join(base, e4IMPL_ARTIFACT))).toEqual(original);
      expect(await readVersionSnapshot({ project })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
      expect(e2LoadedStorage(e4Data(await readMutationSnapshot({ project, version: baselineRef }), "read the preserved baseline"))).toEqual(baseline);
      expect(e4Data(await openVersion({ project, version }), "open a new round with the same number"))
        .toMatchObject({ version, phase: "empty", basedOn: null });
      expect(e4Data(await E4Registry.listRecordPaths(ledgerInput), "check the new round's acceptance ledger")).toEqual([]);
    });
  });

  it.each(["prd", "fsd", "tdd"] as const)("reopens %s from generated TDD confirmation while preserving bodies and invalidating downstream evidence", { timeout: 180_000 }, async (layer) => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e3OpenFixture(base, { git: false }); await e3ConfirmDesign(fixture);
      const delivery = await e3Prepare(fixture.project);
      await e3WriteAndComplete(fixture.project, delivery, "export const value = 'reopen';\n");
      const bodies = treeDigest(path.join(fixture.base, "project-docs", "versions", e3VERSION));
      const artifact = fs.readFileSync(path.join(fixture.base, e3IMPL_ARTIFACT));
      const beforeFacts = e3Data(await readLayerWorkingState({ project: fixture.project, version: e3VERSION }), "facts before layer reopen");
      if (beforeFacts === null) throw new Error("Layer reopen requires current facts in this fixture");
      const baseReference = beforeFacts.state.base;
      const result = e3Data(await reopenLayer({ project: fixture.project, layer }), "reopen");
      expect(result.phase).toBe(layer + "-creating");
      expect(result.restoredFiles).toEqual([]);
      expectSameDigest(bodies, treeDigest(path.join(fixture.base, "project-docs", "versions", e3VERSION)));
      expect(fs.readFileSync(path.join(fixture.base, e3IMPL_ARTIFACT))).toEqual(artifact);
      const afterFacts = e3Data(await readLayerWorkingState({ project: fixture.project, version: e3VERSION }), "facts after layer reopen");
      if (afterFacts === null) throw new Error("Layer reopen lost current business facts");
      expect(afterFacts.state.base).toEqual(beforeFacts.state.base);
      expect(afterFacts.state.instanceId).toBe(beforeFacts.state.instanceId);
      expect(afterFacts.state.acceptedFiles).toEqual(beforeFacts.state.acceptedFiles);
      expect(afterFacts.state.epochs[layer]).toBe(beforeFacts.state.epochs[layer] + 1);
      expect(afterFacts.state.base).toEqual(baseReference);
      expect(await resolveGenerationToken({ project: fixture.project, generationToken: delivery.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      expect(e3Data(await readVersionSnapshot({ project: fixture.project }), "reopened current phase").confirmationToken).toBeNull();
    });
  });
});

describe("unit_version_recovery | actual merged A B C target", () => {
  it("large_pathspec_revert previews and restores real merged A across two repositories", { timeout: 300_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base), { root, project } = fixture;
      const shared = "large pathspec 目录/shared section " + "segment-".repeat(5);
      const originalPaths = Array.from({ length: 256 }, (_, index) =>
        `${shared}/original ${String(index).padStart(4, "0")} 原态 ${"long-name-".repeat(5)}.bin`);
      const laterPaths = Array.from({ length: 256 }, (_, index) =>
        `${shared}/later ${String(index).padStart(4, "0")} 后态 ${"long-name-".repeat(5)}.bin`);
      const selectedPaths = [...originalPaths, ...laterPaths];
      expect(selectedPaths.reduce((length, relative) => length + relative.length + 1, 0)).toBeGreaterThan(50_000);
      const sides = [{ name: "host" as const, cwd: root.cwd }, { name: "docs" as const, cwd: root.root }].map((side) => ({
        ...side, user: path.join(side.cwd, shared, "user outside selected files.bin"),
        bytes: originalPaths.map((_, index) => Buffer.concat([
          Buffer.from([0, 255, index & 255]), Buffer.from(`${side.name} A ${index}\r\n`, "utf8"),
        ])),
        modes: [] as number[],
      }));
      for (const side of sides) {
        fs.mkdirSync(path.join(side.cwd, shared), { recursive: true });
        originalPaths.forEach((relative, index) => {
          const absolute = path.join(side.cwd, relative);
          fs.writeFileSync(absolute, side.bytes[index]!);
          if (process.platform !== "win32" && index % 64 === 0) fs.chmodSync(absolute, 0o755);
          side.modes.push(fs.statSync(absolute).mode & (process.platform === "win32" ? fs.constants.S_IWUSR : 0o777));
        });
        gitCommitAll(side.cwd, "large pathspec original files before actual A merge");
      }
      await e4Design(fixture); await e4Generate(fixture);
      const plan = await e4Configure(fixture);
      const confirmed = await e4Confirm(fixture);
      const { ran, passed, evidence } = confirmed.acceptance;
      expect(ran).toBe(true);
      expect(passed).toBe(true);
      expect(evidence.map((entry) => entry.runId).sort()).toEqual(plan.runs.map((entry) => entry.id).sort());
      expect(new Set(evidence.map((entry) => entry.id)).size).toBe(plan.runs.length);
      expect(evidence.every((entry) => entry.logRef === null)).toBe(true);
      const merged = e4Data(await mergeVersion({ project, version: e3VERSION, accepted: true,
        confirmationToken: confirmed.confirmationToken }), "large pathspec actual A merge");
      const target = { version: e3VERSION, docsCommit: merged.binding.docsCommit!,
        hostCommit: confirmed.binding.hostCommit!, docsAnchor: e3VERSION };
      expect(target.hostCommit).not.toBeNull();
      expect(target.docsCommit).not.toBeNull();
      const atA = e4RepositoryState(root);
      const targetStages = sides.map((side) => e3GitBytes(side.cwd, ["ls-files", "--stage", "-z"]));
      const baseline = e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "large pathspec A graph and specifications");
      const metadata = fs.readFileSync(metaPathOf(root, e3VERSION));
      const state = e4Data(await readVersionSnapshot({ project, version: e3VERSION }), "large pathspec A version state");
      const userBytes = Buffer.from([0, 255, 8, 13, 10]);
      for (const side of sides) {
        originalPaths.forEach((relative, index) => {
          const absolute = path.join(side.cwd, relative);
          if (index % 2 === 1) fs.rmSync(absolute);
          else {
            fs.writeFileSync(absolute, Buffer.from(`${side.name} later ${index}\n`));
            if (process.platform !== "win32") fs.chmodSync(absolute, 0o644);
          }
        });
        laterPaths.forEach((relative, index) => fs.writeFileSync(path.join(side.cwd, relative),
          Buffer.from(`${side.name} later-only ${index}\n`)));
        gitCommitAll(side.cwd, "large pathspec changed and added files after A");
        fs.writeFileSync(side.user, userBytes);
      }
      const before = e4RepositoryState(root), refs = sides.map((side) => git(side.cwd, ["show-ref"]));
      const beforeModes = sides.map((side) => selectedPaths.filter((relative) => fs.existsSync(path.join(side.cwd, relative)))
        .map((relative) => [relative, fs.statSync(path.join(side.cwd, relative)).mode]));
      const selection = { kind: "merged" as const, version: e3VERSION };
      const preview = e4Data(await planRevert({ project, target: selection }), "large pathspec preview");
      expect(preview.binding).toEqual(target);
      expect(preview.repositories.map((entry) => [entry.name, entry.targetCommit]))
        .toEqual([["docs", target.docsCommit], ["host", target.hostCommit]]);
      for (const repository of preview.repositories) {
        const relative = repository.changedPaths.map((file) => repository.name === "docs" ? file.slice("project-docs/".length) : file);
        expect(relative.reduce((length, file) => length + file.length + 1, 0)).toBeGreaterThan(50_000);
        expect(relative).toEqual(expect.arrayContaining(selectedPaths));
        expect(relative.some((file) => file.endsWith("user outside selected files.bin"))).toBe(false);
      }
      e4ExpectRepositoryState(root, before);
      expect(sides.map((side) => git(side.cwd, ["show-ref"]))).toEqual(refs);
      expect(sides.map((side) => selectedPaths.filter((relative) => fs.existsSync(path.join(side.cwd, relative)))
        .map((relative) => [relative, fs.statSync(path.join(side.cwd, relative)).mode]))).toEqual(beforeModes);
      const restored = e4Data(await executeRevert({ project, target: selection,
        expectedFingerprint: preview.fingerprint, confirm: true }), "large pathspec restore A");
      expect(restored).toMatchObject({ kind: "merged", restoredVersion: e3VERSION, phase: "merged", remoteChanged: false });
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(target.docsCommit);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(target.hostCommit);
      expect(git(root.root, ["rev-parse", "refs/tags/" + e3VERSION])).toBe(target.docsCommit);
      sides.forEach((side, sideIndex) => {
        expect(e3GitBytes(side.cwd, ["ls-files", "--stage", "-z"])).toEqual(targetStages[sideIndex]);
        originalPaths.forEach((relative, index) => {
          const absolute = path.join(side.cwd, relative);
          expect(fs.readFileSync(absolute)).toEqual(side.bytes[index]);
          expect(fs.statSync(absolute).mode & (process.platform === "win32" ? fs.constants.S_IWUSR : 0o777)).toBe(side.modes[index]);
        });
        for (const relative of laterPaths) expect(fs.existsSync(path.join(side.cwd, relative))).toBe(false);
        expect(fs.readFileSync(side.user)).toEqual(userBytes);
        const files = treeDigest(side.cwd, side.name === "host" ? [".git", "project-docs"] : [".git"]);
        files.delete(path.relative(side.cwd, side.user));
        expectSameDigest(side.name === "host" ? atA.hostFiles : atA.docsFiles, files);
      });
      expect(fs.readFileSync(metaPathOf(root, e3VERSION))).toEqual(metadata);
      expect(e4Data(await readVersionSnapshot({ project, version: e3VERSION }), "large pathspec restored A state")).toEqual(state);
      expect(e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "large pathspec restored A graph and specifications")).toEqual(baseline);
    });
  });

  it("previews D_A/C_A and restores A itself after B and C, preserving unrelated files", { timeout: 240_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const { root, project, bindings } = await e3LegacyMergedHistory(base), target = bindings.get("v0.1")!;
      const docs = e3TrackedTree(root.root, target.docsCommit), host = e3TrackedTree(root.cwd, target.hostCommit!);
      const repositories = [root.root, root.cwd];
      const protectedRefs = ["for-each-ref", "--format=%(objectname) %(refname)", "refs/tags", "refs/remotes"];
      const refsBefore = repositories.map((cwd) => git(cwd, protectedRefs));
      expect(refsBefore[0]!.split("\n")).toContain(bindings.get("v0.3")!.docsCommit + " refs/remotes/origin/main");
      expect(refsBefore[1]!.split("\n")).toContain(bindings.get("v0.3")!.hostCommit + " refs/remotes/origin/main");
      for (const future of ["v0.2", "v0.3"]) {
        expect(refsBefore[0]!.split("\n")).toContain(bindings.get(future)!.docsCommit + " refs/tags/" + future);
      }
      const stagedFile = "user-staged.txt";
      const stagedBytes = Buffer.from("user staged bytes\n");
      const worktreeBytes = Buffer.from("user unstaged bytes\n");
      for (const cwd of repositories) {
        writeFile(cwd, stagedFile, stagedBytes);
        git(cwd, ["add", "--", stagedFile]);
        writeFile(cwd, stagedFile, worktreeBytes);
      }
      fs.writeFileSync(path.join(root.cwd, "user-untracked.bin"), Buffer.from([0, 255, 8]));
      fs.writeFileSync(path.join(root.root, "user-untracked.txt"), "keep docs\n");
      const before = e4RepositoryState(root), selection = { kind: "merged" as const, version: "v0.1" };
      const preview = e3Data(await planRevert({ project, target: selection }), "merged preview");
      expect(preview.binding).toEqual(target);
      expect(preview.repositories.map((entry) => [entry.name, entry.targetCommit])).toEqual([["docs", target.docsCommit], ["host", target.hostCommit]]);
      expect(preview.invalidatedVersions).toEqual(["v0.2", "v0.3"]);
      expect(preview.files).not.toContain(stagedFile);
      expect(preview.files).not.toContain("project-docs/" + stagedFile);
      e4ExpectRepositoryState(root, before);

      // This managed path is identical in A and C. The independent stage and
      // worktree bytes must still put it within the restore precheck's scope.
      const managed = "docs/fsd/[FSD]-demo.md";
      const managedPath = path.join(root.root, managed);
      const original = fs.readFileSync(managedPath);
      expect(original).toEqual(docs.get(managed));
      expect(preview.files).not.toContain("project-docs/" + managed);
      const stagedDesign = Buffer.concat([original, Buffer.from("\nIndependent staged design wording.\n")]);
      const workingDesign = Buffer.concat([original, Buffer.from("\nIndependent working design wording.\n")]);
      const restore = vi.spyOn(E3Project, "restoreRepositories");
      try {
        writeFile(root.root, managed, stagedDesign);
        git(root.root, ["--literal-pathspecs", "add", "--", managed]);
        writeFile(root.root, managed, workingDesign);
        expect(e3GitBytes(root.root, ["show", ":" + managed])).toEqual(stagedDesign);
        expect(fs.readFileSync(managedPath)).toEqual(workingDesign);
        const divergent = e4RepositoryState(root);
        const rejected = await planRevert({ project, target: selection });
        expect(rejected).toMatchObject({ ok: false, code: "REVERT_PRECHECK_FAILED", details: { effect: "none", issues: [
          expect.objectContaining({ code: "REVERT_PRECHECK_FAILED", severity: "block", file: managed }),
        ] } });
        e4ExpectRepositoryState(root, divergent);
        expect(repositories.map((cwd) => git(cwd, protectedRefs))).toEqual(refsBefore);
        expect(await executeRevert({ project, target: selection, expectedFingerprint: preview.fingerprint, confirm: true }))
          .toEqual(rejected);
        expect(restore).not.toHaveBeenCalled();
        e4ExpectRepositoryState(root, divergent);
        expect(repositories.map((cwd) => git(cwd, protectedRefs))).toEqual(refsBefore);

        fs.writeFileSync(managedPath, original);
        fs.writeFileSync(path.join(root.root, ".git", "index"), before.docsIndex);
        e4ExpectRepositoryState(root, before);

        const hostIssue: Protocol.Issue = { code: "GIT_FAILED", severity: "block", file: root.cwd,
          message: "Unable to switch the host repository ref" };
        const compensationIssue: Protocol.Issue = { code: "GIT_FAILED", severity: "block", file: root.root,
          message: "Unable to restore the document repository ref" };
        for (const effect of ["rolled-back", "partial"] as const) {
          const failure: Protocol.Failure = { ok: false, code: "GIT_FAILED", error: hostIssue.message,
            details: { effect, retryable: false, issues: effect === "partial" ? [hostIssue, compensationIssue] : [hostIssue] } };
          restore.mockResolvedValueOnce(failure);
          expect(await executeRevert({ project, target: selection, expectedFingerprint: preview.fingerprint, confirm: true }))
            .toEqual(failure);
        }
        expect(restore.mock.calls.map(([input]) => input)).toEqual([
          { project, target, scope: "both", paths: preview.files },
          { project, target, scope: "both", paths: preview.files },
        ]);
      } finally {
        restore.mockRestore();
      }

      const restored = e3Data(await executeRevert({ project, target: selection,
        expectedFingerprint: preview.fingerprint, confirm: true }), "restore A");
      expect(restored).toMatchObject({ kind: "merged", restoredVersion: "v0.1", phase: "merged", remoteChanged: false });
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(target.docsCommit);
      expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(target.hostCommit);
      expect(repositories.map((cwd) => git(cwd, protectedRefs))).toEqual(refsBefore);
      for (const cwd of repositories) {
        expect(e3GitBytes(cwd, ["show", ":" + stagedFile])).toEqual(stagedBytes);
        expect(fs.readFileSync(path.join(cwd, stagedFile))).toEqual(worktreeBytes);
        git(cwd, ["reset", "--", stagedFile]);
      }
      e3ExpectTrackedTree(root.root, docs); e3ExpectTrackedTree(root.cwd, host);
      expect(fs.readFileSync(path.join(root.cwd, "user-untracked.bin"))).toEqual(Buffer.from([0, 255, 8]));
      expect(fs.readFileSync(path.join(root.root, "user-untracked.txt"), "utf8")).toBe("keep docs\n");
      expect(readMeta(root, "v0.1").phase).toBe("merged");
      expect(fs.existsSync(metaPathOf(root, "v0.3"))).toBe(false);
      // The preserved user files remain in this temporary fixture. Exclude
      // them locally before exercising migration's separate clean-source gate.
      fs.appendFileSync(path.join(root.cwd, ".git", "info", "exclude"), "\n/user-untracked.bin\n/" + stagedFile + "\n");
      fs.appendFileSync(path.join(root.root, ".git", "info", "exclude"), "\n/user-untracked.txt\n/" + stagedFile + "\n");
      expect(git(root.cwd, ["status", "--porcelain"])).toBe("");
      expect(git(root.root, ["status", "--porcelain"])).toBe("");
      const preflight = e3Data(await readMigrationPreflight({ project }), "restored baseline preflight");
      expect(e3Data(await openVersion({ project, version: "v0.4",
        migration: { protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint } }), "develop after A"))
        .toMatchObject({ phase: "empty", basedOn: "v0.1" });
      expect(fs.readFileSync(path.join(root.cwd, "user-untracked.bin"))).toEqual(Buffer.from([0, 255, 8]));
      expect(fs.readFileSync(path.join(root.root, "user-untracked.txt"), "utf8")).toBe("keep docs\n");
    });
  });
});
