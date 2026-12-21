// [TDD]-version_progress:TEST — 版本工作状态和进度受理。
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncResource } from "node:async_hooks";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type ProjectRoot } from "../src/foundation/root.js";
import { commitWriteSet } from "../src/foundation/io.js";
import { loadModel, saveModel, decodeRecord } from "../src/foundation/yaml.js";
import {
  encodeIndexedGraph,
  ChangeRecordSchema,
  SpecsChangeHistorySchema,
  VersionMetaSchema,
  type Specs,
  type VersionMeta,
} from "../src/doc-model/schemas.js";
import type * as Protocol from "../src/protocol/types.js";
import {
  applyLayerDecision,
  confirmLayer,
  reviewLayer,
  reopenLayer,
  readLayerLifecycleView,
} from "../src/new-model/model-manager.js";
import {
  buildInterfaceReviewContext,
  readInterfaceReviewRecords,
  type InterfaceReviewSubmission,
} from "../src/evidence/interface-review.js";
import { prepareGeneration, completeGeneration } from "../src/versioning/generation.js";
import { readVersionHeader, prepareVersionProgress, effectiveVersionBatches } from "../src/versioning/version-progress.js";
import {
  openVersion,
  readVersionChangeSource,
  readVersionSnapshot,
  confirmVersion,
  readLayerOrigin as readLayerLifecycleState,
  readLayerConfirmations,
  readLayerChangeIdentity,
  readLayerWorkingState,
  readLayerRound,
  withLayerSourceReads,
  planLayerWorkingState,
  readLayerSemanticObservation,
  readLayerSource,
} from "../src/versioning/version-manager.js";
import { mergeVersion } from "../src/versioning/merge-engine.js";
import * as E4Acceptance from "../src/evidence/acceptance.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { initializeProject } from "../src/init/init-manager.js";
import { readGenerationRecords, type Delivery } from "../src/orchestration/generation-receipts.js";
import {
  commitAll as gitCommitAll,
  createLifecycleWorkspace,
  emptyGraph as e3EmptyGraph,
  initializeRepository as initRepo,
  isolatedGitEnvironment,
  node as e3Node,
  writeFile,
  type LifecycleWorkspace,
} from "./fixtures/lifecycle.js";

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

const T = 30_000;

const fixtureWorkspaces: LifecycleWorkspace[] = [];

function isOutsideDirectory(directory: string, target: string): boolean {
  const relative = path.relative(directory, target);
  return path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep);
}

afterEach(() => {
  for (const workspace of fixtureWorkspaces.splice(0)) {
    try { workspace.cleanup(); }
    catch (error) { console.warn("临时项目清理失败：" + workspace.base, error); }
  }
});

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

function managedSnapshot(root: ProjectRoot): Map<string, string>[] {
  return [root.docs, root.meta, path.join(root.root, "versions")].map((dir) => treeDigest(dir));
}

function expectManagedUnchanged(root: ProjectRoot, before: Map<string, string>[]): void {
  const after = managedSnapshot(root);
  before.forEach((digest, index) => expectSameDigest(digest, after[index]!));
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
    fs.writeFileSync(path.join(fixture.base, ".gitignore"), "project-docs/\n");
    initRepo(fixture.base); gitCommitAll(fixture.base, "original host");
    gitCommitAll(path.dirname(fixture.project.docsRoot), "historical /1 empty baseline");
  } else {
    const docsGit = path.join(path.dirname(fixture.project.docsRoot), ".git");
    fs.renameSync(docsGit, path.join(path.dirname(base), "initialized-docs.git"));
  }
  expect(e3Data(await openVersion({ project: fixture.project, version: e3VERSION }), "open").phase).toBe("empty");
  return { ...fixture, startBytes };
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
fs.appendFileSync(path.join(process.cwd(), 'run-events.jsonl'),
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

interface E4LayerChangeSide {
  rows: { documents?: Record<Protocol.SpecFile, unknown> };
}

function e4ReadLayerChange(project: Protocol.ProjectContext, batchId: string) {
  const file = "project-docs/.meta/changes/" + batchId + ".yaml";
  const absolute = path.join(project.cwd, file);
  const bytes = fs.readFileSync(absolute);
  const record = ChangeRecordSchema.parse(e4Data(decodeRecord({ format: "yaml", bytes }), "read change " + batchId).value);
  if (record.base_content === null || record.new_content === null) {
    throw new Error("Expected both sides of the accepted change " + batchId);
  }
  return { file, absolute, bytes, record, before: JSON.parse(record.base_content) as E4LayerChangeSide,
    after: JSON.parse(record.new_content) as E4LayerChangeSide };
}

function e4PreviousDocument(file: Protocol.SpecFile, content: string, source: ReturnType<typeof e4ReadLayerChange>) {
  return { file, previous: { batchId: source.record.id, recordSha256: e3Sha256(source.bytes), documentSha256: e3Sha256(content) } };
}

function e4Failure<T>(result: Protocol.Result<T>, code?: Protocol.ErrorCode): Protocol.Failure {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("E4 expected a rejected operation");
  if (code !== undefined) expect(result.code).toBe(code);
  expect(result.details?.issues.length).toBeGreaterThan(0);
  return result;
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
    fs.writeFileSync(path.join(fixture.base, ".gitignore"), "project-docs/\nrun-events.jsonl\nrun-finishes.jsonl\nfail-*\n");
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
  const target = path.join(project.cwd, delivery.record.target);
  fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content);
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

function e4ExpectFullPass(plan: E4Acceptance.Plan, outcome: E4Acceptance.Outcome,
  earlier: readonly E4Acceptance.Evidence[] = []): void {
  expect(outcome).toMatchObject({ ran: true, passed: true, exitCode: 0 });
  expect(outcome.evidence.map((entry) => entry.runId).sort()).toEqual(plan.runs.map((entry) => entry.id).sort());
  expect(new Set(outcome.evidence.map((entry) => entry.id)).size).toBe(plan.runs.length);
  const earlierIds = new Set(earlier.map((entry) => entry.id));
  for (const evidence of outcome.evidence) {
    const run = plan.runs.find((entry) => entry.id === evidence.runId)!;
    const fingerprint = plan.runFingerprints.find((entry) => entry.runId === run.id)!.fingerprint;
    expect(evidence).toMatchObject({ target: run.target, sourceFingerprint: fingerprint,
      status: "passed", exitCode: 0, signal: null, logRef: null, reason: null });
    expect(earlierIds.has(evidence.id)).toBe(false);
    expect(evidence.startedAt).not.toBeNull();
    expect(evidence.finishedAt).not.toBeNull();
    expect(Date.parse(evidence.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(evidence.startedAt!));
  }
}

type E4ProcessEvent = { runId: string; pid: number; nonce: string; cwd: string; testFile?: string };

function e4ReadEvents(fixture: E4Fixture): E4ProcessEvent[] {
  const file = path.join(fixture.base, "run-events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as E4ProcessEvent);
}

function e4ExpectProcesses(fixture: E4Fixture, earlier: E4ProcessEvent[], plan: E4Acceptance.Plan,
  expectedRunIds: readonly string[] = plan.runs.map((entry) => entry.id)): void {
  const events = e4ReadEvents(fixture);
  expect(events.slice(0, earlier.length)).toEqual(earlier);
  const started = events.slice(earlier.length);
  expect(started.map((entry) => entry.runId).sort()).toEqual([...expectedRunIds].sort());
  expect(started.every((entry) => entry.pid !== process.pid && entry.cwd === fixture.base)).toBe(true);
  expect(new Set(events.map((entry) => entry.nonce)).size).toBe(events.length);
  const positions = new Map(started.map(({ runId }, index) => [runId, index]));
  for (const { requiredRuns, targetFile } of plan.targets) {
    if (requiredRuns.length < 2 || requiredRuns.some(({ execution }) => execution === undefined)) continue;
    const runIds = new Set(requiredRuns.map(({ id }) => id));
    const members = started.filter(({ runId }) => runIds.has(runId));
    if (members.length === 0) continue;
    expect(members.map(({ testFile }) => testFile)).toEqual(members.map(() => targetFile));
    expect(new Set(members.map(({ pid }) => pid)).size).toBe(1);
    for (const { runId } of members) {
      const prerequisites = plan.after.find(({ run }) => run === runId)?.prerequisites ?? [];
      for (const prerequisite of prerequisites) {
        const before = positions.get(prerequisite);
        if (before !== undefined) expect(before, prerequisite + " before " + runId).toBeLessThan(positions.get(runId)!);
      }
    }
  }
}

async function e4Confirm(fixture: E4Fixture, _label = "confirm", version = e3VERSION) {
  return e4Data(await confirmVersion({ project: fixture.project, version, accepted: true }), "final confirm");
}

interface E4SiblingBoundary {
  name: string;
  root: string;
  file: string;
  parent: string;
  responsibilities: string[];
  test: string;
  testRoot: string;
  testFile: string;
  testArtifact: string;
  implementation: { root: string; file: string; unit: string; target: string; api: string; value: number } | null;
}

const e4SiblingPrdRoot = "[PRD]-e4_sibling";

const e4SiblingPrdFile = "prd/" + e4SiblingPrdRoot + ".md";

function e4SiblingBoundaries(): E4SiblingBoundary[] {
  const root = "[FSD]-e4_sibling";
  const branches = ["alpha", "beta"].map((name, index): E4SiblingBoundary => {
    const child = root + "-" + name;
    const implementation = "[TDD]-e4_sibling_" + name + "_impl";
    const testRoot = "[TDD]-e4_sibling_" + name + "_test";
    return { name, root: child, file: "fsd/" + child + ".md", parent: root + ":" + name,
      responsibilities: [child + ":engine"], test: child + ":TEST",
      testRoot, testFile: "tdd/" + testRoot + ".md", testArtifact: "tests/e4_sibling_" + name + ".test.cjs",
      implementation: { root: implementation, file: "tdd/" + implementation + ".md", unit: implementation + ":TEST",
        target: "src/e4_sibling_" + name + ".cjs", api: name, value: index === 0 ? 42 : 84 } };
  });
  const testRoot = "[TDD]-e4_sibling_root_test";
  return [{ name: "root", root, file: "fsd/" + root + ".md", parent: e4SiblingPrdRoot,
    responsibilities: branches.map((entry) => entry.parent), test: root + ":TEST",
    testRoot, testFile: "tdd/" + testRoot + ".md", testArtifact: "tests/e4_sibling_root.test.cjs",
    implementation: null }, ...branches];
}

function e4SiblingPrdBirth(): Specs.ChangeSet {
  const graph = e3EmptyGraph();
  const ids = [e4SiblingPrdRoot, e4SiblingPrdRoot + ":alpha", e4SiblingPrdRoot + ":beta"];
  for (const [index, id] of ids.entries()) graph.nodes.set.push(e3Node(id, e4SiblingPrdFile, "prd",
    index === 0 ? null : e4SiblingPrdRoot, index === 0 ? "root" : "responsibility"));
  return { graph, decisions: ids.map((id, index) => e3Add(id, e4SiblingPrdFile,
    index === 0
      ? "<!-- @id:" + id + " -->\n## Single-root sibling product\nKeep independent alpha and beta module contracts under one product root.\n"
      : "<!-- @id:" + id + " -->\n## " + (index === 1 ? "Alpha" : "Beta") + " requirement\n" +
        "**用户故事:** 作为维护者，我希望本模块独立校验字符串输入和数值运算，以便局部变更不误伤另一个模块。\n" +
        "#### 验收标准\n1. WHEN 本模块收到合法输入 THEN 系统 SHALL 返回 ok 并保留独立失败和恢复边界。\n",
    ids[index - 1] ?? null, "Create one PRD root and its two real module requirements")) };
}

function e4SiblingFsdBirth(boundary: E4SiblingBoundary, boundaries: E4SiblingBoundary[]): Specs.ChangeSet {
  const graph = e3EmptyGraph();
  graph.nodes.set.push(e3Node(boundary.root, boundary.file, "fsd", null, "root"),
    ...boundary.responsibilities.map((id) => e3Node(id, boundary.file, "fsd", boundary.root, "responsibility")),
    e3Node(boundary.test, boundary.file, "fsd", boundary.root, "test"));
  if (boundary.implementation === null) {
    graph.add.push({ src: e4SiblingPrdRoot, dst: boundary.root, rel: "derives" });
    for (const child of boundaries.filter((entry) => entry.implementation !== null)) graph.add.push({
      src: e4SiblingPrdRoot + ":" + child.name, dst: child.parent, rel: "derives",
    });
  } else graph.add.push({ src: boundary.parent, dst: boundary.root, rel: "decomposes" });
  const ids = [boundary.root, ...boundary.responsibilities, boundary.test];
  return { graph, decisions: ids.map((id, index) => e3Add(id, boundary.file,
    e3FsdChunk(id, boundary.name + (id === boundary.test ? " independent TEST" : " module contract"),
      id === boundary.test ? "verifySibling" + boundary.name
        : id === boundary.root ? "siblingBoundary" + boundary.name
        : boundary.implementation?.api ?? "sibling" + (index === 1 ? "Alpha" : "Beta"),
      id === boundary.test), ids[index - 1] ?? null, "Create a real single-root module boundary")) };
}

function e4SiblingFsdScope(boundary: E4SiblingBoundary): Parameters<typeof reviewLayer>[0]["scope"] {
  return boundary.implementation === null
    ? { kind: "fsd", file: boundary.file, parent: boundary.parent }
    : { kind: "decompose", file: boundary.file, parent: boundary.parent, childRoot: boundary.root };
}

async function e4FsdReview(fixture: E4Fixture, version: string): Promise<InterfaceReviewSubmission> {
  const snapshot = e4Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: version } }), "single-root actual FSD review source");
  const reviews = e4Data(await readInterfaceReviewRecords({ project: fixture.project, version }), "single-root actual D19 records");
  const context = e4Data(buildInterfaceReviewContext({ snapshot: snapshot.semantic, existing: reviews.records }),
    "single-root actual D19 context");
  return e3ReviewSubmission(context);
}

const e4MutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;

describe("unit_version_progress", () => {
  it("binds two PRD confirmations to individual FSD targets and releases a consumer only after its provider is accepted", { timeout: 180_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base, false);
      const { project, root } = fixture;
      const version = { kind: "version", id: e3VERSION } as const;
      const boundaries = e4SiblingBoundaries();
      const module = boundaries[0]!, alpha = boundaries[1]!, beta = boundaries[2]!;
      const consumer = alpha.parent, provider = beta.parent;
      const consumerSource = e4SiblingPrdRoot + ":alpha", providerSource = e4SiblingPrdRoot + ":beta";
      const scopes = { prd: { kind: "prd", file: e4SiblingPrdFile } as const, fsd: e4SiblingFsdScope(module) };
      const snapshot = async () => e4Data(await readMutationSnapshot({ project, version }), "actual specification and history");
      const readTargets = async () => (e4Data(await readLayerLifecycleView({ project, version: version.id }),
        "current target-level pending state").targetStates ?? []).filter(({ file }) => file === module.file);
      const review = async () => e4Data(await reviewLayer({ project, layer: "fsd", scope: scopes.fsd, request: e3REQUEST }),
        "same-file discussion with independently selected targets");
      const apply = (contextToken: string, decisions: Specs.Decision[]) => applyLayerDecision({ project, layer: "fsd",
        request: e3REQUEST, contextToken, changes: { decisions, graph: e3EmptyGraph() } });
      const modify = (observed: Specs.MutationSnapshot, id: string, note: string): Extract<Specs.Decision, { action: "modify" }> => {
        const chunk = observed.semantic.chunks.find((entry) => entry.id === id)!;
        const document = observed.semantic.documents.find(({ file }) => file === chunk.file)!;
        return { id, action: "modify", before: { file: document.file, documentSha256: document.sha256,
          range: document.chunks.find((range) => range.id === id)! }, content: chunk.content + "\n" + note + "\n", reason: note };
      };
      await e4ReviewApply(project, "prd", scopes.prd, e4SiblingPrdBirth());
      e4Data(await confirmLayer({ project, layer: "prd" }), "establish the original requirements");
      const design = e4SiblingFsdBirth(module, boundaries);
      design.graph.add.push({ src: consumer, dst: provider, rel: "depends_on" });
      design.graph.interfaceExports.set.push({ boundary: provider, symbol: "siblingBeta", definition: provider, implementation: provider });
      design.graph.dependencyUses.set.push({ consumer, provider, symbols: ["siblingBeta"], boundaryConsumer: consumer, boundaryProvider: provider });
      await e4ReviewApply(project, "fsd", scopes.fsd, design);
      const original = await snapshot();
      const originalPrd = original.history!.batches.find(({ validation, changes }) => validation.stage === "prd" &&
        changes.decisions.some(({ id, action }) => id === e4SiblingPrdRoot && action === "add"))!;
      expect(originalPrd.changes.decisions.map(({ id, action }) => [id, action])).toEqual([
        [e4SiblingPrdRoot, "add"], [consumerSource, "add"], [providerSource, "add"],
      ]);
      const body = (state: Specs.MutationSnapshot, id: string) => state.semantic.chunks.find((entry) => entry.id === id)!.content;
      const confirmPrdChanges = async (notes: [string, string], draft: string) => {
        expect(e4Data(await reopenLayer({ project, layer: "prd" }), "reopen the actual upper layer").phase).toBe("prd-creating");
        const first = await snapshot();
        await e4ReviewApply(project, "prd", scopes.prd, { graph: e3EmptyGraph(),
          decisions: [modify(first, consumerSource, draft), modify(first, providerSource, notes[1])] });
        const draftState = await snapshot();
        await e4ReviewApply(project, "prd", scopes.prd, { graph: e3EmptyGraph(), decisions: [{
          ...modify(draftState, consumerSource, notes[0]),
          content: body(first, consumerSource) + "\n" + notes[0] + "\n",
        }] });
        const accepted = await snapshot();
        const previousIds = new Set(first.history!.batches.map(({ id }) => id));
        const drafts = accepted.history!.batches.filter(({ id }) => !previousIds.has(id));
        expect(drafts.map(({ validation, changes }) => [validation.stage, changes.decisions.map(({ id }) => id)]))
          .toEqual([["prd", [consumerSource, providerSource]], ["prd", [consumerSource]]]);
        expect(body(accepted, e4SiblingPrdRoot)).toBe(body(original, e4SiblingPrdRoot));
        const batches = drafts.map(({ id }) => id);
        // The initial birth still owns the unchanged PRD root. A reopened confirmation restores that batch
        // along with the new drafts, while its historical delta contains only the actual new changes.
        expect(e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the original root and both actual drafts").confirmedBatchIds)
          .toEqual([originalPrd.id, ...batches]);
        const observed = e4Data(await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }), "read graph and revision only");
        const graph = e4Data(await readLayerConfirmations({ project, version: version.id, layer: "prd", projection: "graph" }, observed),
          "read published confirmation graph").at(-1)!;
        expect(graph).toMatchObject({ batchIds: batches, beforeRevision: expect.any(String), afterRevision: accepted.semantic.revision,
          changedChunks: [consumerSource, providerSource] });
        expect(graph.before.chunks.find(({ id }) => id === consumerSource)).not.toHaveProperty("content");
        const [source] = e4Data(await readLayerConfirmations({ project, version: version.id, layer: "prd",
          sources: [{ confirmationId: graph.id, sourceIds: [consumerSource] }] }, observed), "read selected exact source text");
        expect(source!.before.chunks.map(({ id, content }) => [id, content])).toEqual([[consumerSource, body(first, consumerSource)]]);
        expect(source!.after.chunks.map(({ id, content }) => [id, content])).toEqual([[consumerSource, body(accepted, consumerSource)]]);
        expect(source!.after.chunks[0]!.content).toContain(notes[0]);
        expect(source!.after.chunks[0]!.content).not.toContain(draft);
        return { graph, source };
      };
      const first = await confirmPrdChanges(["Alpha A1 remains independently verified.", "Beta B1 supplies the shared contract."], "unconfirmed alpha draft");
      const blocked = await review();
      const expectedTargets = [expect.objectContaining({ id: consumer, state: "blocked", blocked_by: [provider],
        sources: expect.arrayContaining([expect.objectContaining({ source_id: consumerSource, confirmation_id: first.graph.id })]) }),
      expect.objectContaining({ id: provider, state: "ready", blocked_by: [],
        sources: expect.arrayContaining([expect.objectContaining({ source_id: providerSource, confirmation_id: first.graph.id })]) })];
      expect(blocked.input.targetStates).toEqual(expect.arrayContaining(expectedTargets));
      expect(await readTargets()).toEqual(blocked.input.targetStates);
      expect(blocked.input.requiredDecisions).toEqual([provider]);
      const before = await snapshot();
      const beforeRejected = managedSnapshot(root);
      const consumerDecision = modify(before, consumer, "Alpha handles the accepted provider contract.");
      const providerDecision = modify(before, provider, "Beta records how it handles the shared contract.");
      providerDecision.content = body(before, provider).replace("\n### 对外接口\n", "\n" + providerDecision.reason + "\n### 对外接口\n");
      for (const decisions of [[consumerDecision], [providerDecision, consumerDecision], [consumerDecision, providerDecision]]) {
        const refused = e4Failure(await apply(blocked.contextToken, decisions), "IMPACT_UNRESOLVED");
        expect(refused.error).toContain(provider);
        expect(refused.details?.effect).toBe("none");
        expectManagedUnchanged(root, beforeRejected);
      }
      e4Data(await apply(blocked.contextToken, [providerDecision]), "accept only the provider decision");
      const beforeStale = managedSnapshot(root);
      expect(await apply(blocked.contextToken, [])).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE" });
      expectManagedUnchanged(root, beforeStale);
      const ready = await review();
      expect(ready.input.requiredDecisions).toEqual([consumer]);
      expect(ready.input.targetStates?.map(({ id, state }) => [id, state])).toEqual([[consumer, "ready"]]);
      const accepted = e4Data(await readLayerWorkingState({ project, version: version.id }), "source pairs after provider acceptance")!;
      const file = accepted.state.acceptedFiles.find((entry) => entry.file === module.file)!;
      expect(file.confirmationSources?.filter(({ confirmationId }) => confirmationId === first.graph.id)).toEqual([
        { confirmationId: first.graph.id, source: providerSource, target: provider },
      ]);
      const beforeEmpty = await snapshot();
      expect(body(beforeEmpty, provider)).toContain(providerDecision.reason);
      expect(beforeEmpty.semantic.interfaceExports.filter(({ boundary }) => boundary === provider))
        .toEqual(before.semantic.interfaceExports.filter(({ boundary }) => boundary === provider));
      e4Data(await apply(ready.contextToken, []), "accept the now-ready consumer without a body change");
      const emptyApplied = await snapshot();
      expect(emptyApplied.history).toEqual(beforeEmpty.history);
      expect(emptyApplied.semantic).toEqual(beforeEmpty.semantic);
      const acceptedConsumer = e4Data(await readLayerWorkingState({ project, version: version.id }), "source pairs after empty consumer acceptance")!;
      expect(acceptedConsumer.state.acceptedFiles.find((entry) => entry.file === module.file)?.confirmationSources).toEqual(expect.arrayContaining([
        { confirmationId: first.graph.id, source: consumerSource, target: consumer },
        { confirmationId: first.graph.id, source: providerSource, target: provider },
      ]));
      expect(await readTargets()).toEqual([]);

      const second = await confirmPrdChanges(["Alpha A2 changes its own requirement again.", "Beta B2 rechecks the shared contract."], "second unconfirmed alpha draft");
      expect(second.graph.id).not.toBe(first.graph.id);
      expect(second.source!.before.chunks).toEqual(first.source!.after.chunks);
      const observed = e4Data(await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }), "current index for historical confirmation lookup");
      expect(e4Data(await readLayerConfirmations({ project, version: version.id, layer: "prd",
        sources: [{ confirmationId: first.graph.id, sourceIds: [consumerSource] }] }, observed), "first confirmation stays independently readable"))
        .toEqual([first.source]);
      const secondDiscussion = await review();
      expect(secondDiscussion.input.requiredDecisions).toEqual([provider]);
      const beforeSecondEmpty = await snapshot();
      e4Data(await apply(secondDiscussion.contextToken, []), "accept the second provider with an empty difference");
      const secondEmptyApplied = await snapshot();
      expect(secondEmptyApplied.history).toEqual(beforeSecondEmpty.history);
      expect(secondEmptyApplied.semantic).toEqual(beforeSecondEmpty.semantic);
      const secondConsumer = await review();
      expect(secondConsumer.input.requiredDecisions).toEqual([consumer]);
      expect(secondConsumer.input.targetStates?.find(({ id }) => id === consumer)?.sources).toEqual(expect.arrayContaining([
        expect.objectContaining({ source_id: consumerSource, confirmation_id: second.graph.id }),
      ]));
      e4Data(await apply(secondConsumer.contextToken, []), "accept the second consumer from its own new source");
      expect(await readTargets()).toEqual([]);
      expect(body(original, consumer)).toBe(body(secondEmptyApplied, consumer));
    });
  });

  it("reconfirms ordinary /2 batches against the clauses they consume and the real parent responsibilities", { timeout: 240_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const { context: project } = e4Data(await initializeProject({ cwd: base, name: "contract_source_reconfirmation",
        entrypoint: versioningEntrypoint() }), "initialize an ordinary contract project");
      const root = { cwd: base, root: path.dirname(project.docsRoot), docs: project.docsRoot, meta: project.metaRoot };
      const version = { kind: "version", id: e3VERSION } as const;
      const selection = { project, version: version.id };
      const boundaries = e4SiblingBoundaries();
      const [module, alpha, beta] = boundaries;
      if (module === undefined || alpha?.implementation == null || beta?.implementation == null) throw new Error("Missing sibling designs");
      const alphaImpl = alpha.implementation;
      const betaImpl = { ...beta.implementation, target: "src/e4_sibling_beta.ts" };
      const qualifiedKey = "e4_sibling_beta.Key";
      const provider = beta.parent, consumer = alpha.parent;
      const definition = beta.responsibilities[0], alphaResponsibility = alpha.responsibilities[0];
      if (definition === undefined || alphaResponsibility === undefined) throw new Error("Missing leaf responsibilities");
      const prdScope = { kind: "prd", file: e4SiblingPrdFile } as const;
      const fsdScope = e4SiblingFsdScope(module), alphaScope = e4SiblingFsdScope(alpha), betaScope = e4SiblingFsdScope(beta);
      const alphaTdd = { kind: "tdd", file: alphaImpl.file, parent: alphaResponsibility } as const;
      const betaTdd = { kind: "tdd", file: betaImpl.file, parent: definition } as const;
      const snapshot = async () => e4Data(await readMutationSnapshot({ project, version }), "current ordinary /2 design");
      const readAccepted = async (file: string) => {
        const capture = e4Data(await readLayerWorkingState(selection), "read actual accepted design");
        const entry = capture?.state.acceptedFiles.find((accepted) => accepted.file === file);
        if (entry === undefined) throw new Error("No accepted design for " + file);
        return entry;
      };
      const currentChunk = (view: Specs.MutationSnapshot, id: string) => {
        const chunk = view.semantic.chunks.find((entry) => entry.id === id);
        if (chunk === undefined) throw new Error("Missing actual chunk " + id);
        return chunk;
      };
      const replace = (view: Specs.MutationSnapshot, id: string, oldText: string, newText: string): Specs.Decision => {
        const chunk = currentChunk(view, id);
        const document = view.semantic.documents.find(({ file }) => file === chunk.file);
        const range = document?.chunks.find((entry) => entry.id === id);
        if (document === undefined || range === undefined || !chunk.content.includes(oldText)) {
          throw new Error("Missing indexed contract source " + id + " for " + oldText);
        }
        return { id, action: "modify", reason: "Revise an identified contract source",
          before: { file: document.file, documentSha256: document.sha256, range }, content: chunk.content.replace(oldText, newText) };
      };
      const accept = (layer: Protocol.Layer, scope: Parameters<typeof reviewLayer>[0]["scope"]) =>
        e4ReviewApply(project, layer, scope, { decisions: [], graph: e3EmptyGraph() });
      const confirmFsd = async () => {
        const { semantic } = await snapshot();
        const { records } = e4Data(await readInterfaceReviewRecords(selection), "actual interface review records");
        const context = e4Data(buildInterfaceReviewContext({ snapshot: semantic, existing: records }), "review actual contracts");
        const sources = [...context.sources].sort((left, right) =>
          Number(right.content.includes("export function")) - Number(left.content.includes("export function")));
        const review = e3ReviewSubmission({ ...context, sources });
        for (const item of review.items) {
          if (item.targetChunk !== definition) continue;
          for (const scenario of item.scenarios) if (scenario.api === "loadBeta" && scenario.kind !== "invalid_input") {
            scenario.inputJson = JSON.stringify({ key: "sample" });
          }
        }
        return confirmLayer({ project, layer: "fsd", review });
      };
      const originalUse = { consumer, provider, symbols: ["loadBeta"], boundaryConsumer: consumer, boundaryProvider: provider };
      const use = { ...originalUse, provider: definition };
      const clause = (symbol: string, declaration: string) => [
        "#### `" + symbol + "`", "| 项目 | 规约 |", "| --- | --- |", "| 完整声明 | `" + declaration + "` |", "",
      ].join("\n");
      const shared = "Shared constraint: all requests use the project key.";
      const coverage = (member: E4SiblingBoundary): Specs.TestCoverage => ({ test: member.test, kind: "module",
        subjects: member.responsibilities, testTdds: [], childTests: [], unitTargets: [],
        requiredRuns: [{ id: "module_sibling_" + member.name, scenario: null }] });
      const addFsd = async (member: E4SiblingBoundary, childTests?: string[]) => {
        const design = e4SiblingFsdBirth(member, boundaries);
        design.graph.add = design.graph.add.filter(({ rel, dst }) => rel !== "derives" || dst === module.root);
        if (member === module) {
          const exported = design.decisions.find(({ id }) => id === provider);
          if (exported?.action !== "add") throw new Error("Missing real publication boundary");
          exported.content += "\n" + shared + "\nThe loadBeta and resetBeta operations use the published BetaRequest contract.\n";
          design.graph.add.push({ src: consumer, dst: provider, rel: "depends_on" });
          exported.content += "\n" + clause("Key", "export type Key = string;");
          design.graph.dependencyUses.set.push(originalUse);
        }
        const target = "tests/sibling_" + member.name + ".test.ts";
        const test = design.decisions.find(({ id }) => id === member.test);
        if (test?.action !== "add") throw new Error("Missing module TEST " + member.test);
        test.content = e3TddChunk(member.test, "Sibling module TEST", target, true) +
          "### 对外接口\nexport function verifySibling" + member.name + "(input: string): Promise<string>;\n";
        if (member === beta) {
          const body = design.decisions.find(({ id }) => id === definition);
          if (body?.action !== "add") throw new Error("Missing real declaration owner");
          body.content += "\n" + [
            clause("loadBeta", "export function loadBeta(input: BetaRequest): Promise<string>;"),
            clause("resetBeta", "export function resetBeta(input: string): Promise<string>;"),
            clause("BetaRequest", "export type BetaRequest = { key: " + qualifiedKey + " };"),
          ].join("\n");
        }
        design.graph.artifactBindings.set = [{ owner: member.test, target }];
        design.graph.testCoverage.set = [coverage(member), ...(childTests === undefined ? [] : [{ ...coverage(module), childTests }])];
        await e4ReviewApply(project, "fsd", e4SiblingFsdScope(member), design);
      };
      const addTdd = async (scope: typeof alphaTdd, impl: typeof alphaImpl, moduleTest: string) => {
        const moduleCoverage = (await snapshot()).semantic.testCoverage.find(({ test }) => test === moduleTest);
        if (moduleCoverage?.kind !== "module") throw new Error("Missing a real module TEST for " + impl.root);
        const graph = e3EmptyGraph(), testTarget = "tests/sibling_" + impl.api + ".unit.test.ts";
        graph.nodes.set = [e3Node(impl.root, impl.file, "tdd", null, "root"), e3Node(impl.unit, impl.file, "tdd", impl.root, "test")];
        graph.add = [{ src: scope.parent, dst: impl.root, rel: "details" }];
        graph.artifactBindings.set = [{ owner: impl.root, target: impl.target }, { owner: impl.unit, target: testTarget }];
        graph.testCoverage.set = [{ test: impl.unit, kind: "unit", subjects: [impl.root], testTdds: [], childTests: [],
          unitTargets: [], requiredRuns: [{ id: "unit_sibling_" + impl.api, scenario: null }] }, { ...moduleCoverage, unitTargets: [impl.unit] }];
        await e4ReviewApply(project, "tdd", scope, { decisions: [
          e3Add(impl.root, impl.file, e3TddChunk(impl.root, impl.api + " implementation", impl.target), null, "Detail the actual leaf"),
          e3Add(impl.unit, impl.file, e3TddChunk(impl.unit, impl.api + " unit TEST", testTarget, true), impl.root, "Cover the implementation"),
        ], graph });
      };

      e4Data(await openVersion(selection), "open without a migration");
      await e4ReviewApply(project, "prd", prdScope, e4SiblingPrdBirth());
      e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the shared PRD");
      await addFsd(module);
      await addFsd(beta, [beta.test]);
      await addFsd(alpha, [alpha.test, beta.test]);
      e4Data(await confirmFsd(), "confirm the initial module hierarchy");
      e4Data(await reopenLayer({ project, layer: "prd" }), "open the PRD for the cross-module contract");
      const request = await snapshot();
      const criterion = "1. WHEN 本模块收到合法输入 THEN 系统 SHALL 返回 ok 并保留独立失败和恢复边界。";
      await e4ReviewApply(project, "prd", prdScope, { graph: e3EmptyGraph(), decisions: [
        replace(request, e4SiblingPrdRoot + ":beta", criterion, criterion + "\n2. WHEN Alpha 调用 Beta THEN 系统 SHALL 校验项目键。"),
      ] });
      e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the cross-module requirement");
      const links = e3EmptyGraph();
      links.interfaceExports.set = ["loadBeta", "resetBeta", "BetaRequest"].map(symbol =>
        ({ boundary: provider, symbol, definition, implementation: definition }));
      links.interfaceExports.set.push({ boundary: provider, symbol: "Key", definition: provider, implementation: definition });
      await e4ReviewApply(project, "fsd", fsdScope, { graph: links, decisions: [replace(await snapshot(), provider, shared,
        "Shared constraint: validate every request against the project key.")] });
      const beforeReattachment = await snapshot();
      const reattachment = e3EmptyGraph();
      reattachment.dependencyUses.remove.push({ consumer, provider, symbol: "loadBeta" });
      reattachment.dependencyUses.set.push(use);
      await e4ReviewApply(project, "fsd", fsdScope, { decisions: [], graph: reattachment });
      const reattached = await snapshot();
      expect(reattached.semantic.documents).toEqual(beforeReattachment.semantic.documents);
      const reattachmentBatch = reattached.history?.batches.at(-1);
      expect(reattachmentBatch?.changes).toMatchObject({ decisions: [], graph: { dependencyUses: reattachment.dependencyUses } });
      if (reattachmentBatch === undefined) throw new Error("Missing the accepted graph reattachment");
      const graphChange = e4ReadLayerChange(project, reattachmentBatch.id);
      expect(graphChange.before.rows.documents).toBeUndefined();
      expect(graphChange.after.rows.documents).toBeUndefined();
      const providerBatch = beforeReattachment.history?.batches.at(-1);
      if (providerBatch === undefined) throw new Error("Missing the provider's accepted document change");
      let previousModuleChange = e4ReadLayerChange(project, providerBatch.id);
      // Finish accepting the ready parent sources against the updated graph before discussing either child.
      await accept("fsd", fsdScope);
      expect((await snapshot()).history).toEqual(reattached.history);
      await e4ReviewApply(project, "fsd", betaScope, { graph: e3EmptyGraph(), decisions: [
        replace(await snapshot(), definition, "负责真实生成生命周期边界。", "负责真实生成生命周期边界并校验项目键。"),
      ] });
      await accept("fsd", betaScope);
      await accept("fsd", alphaScope);
      const registered = e4Data(await confirmFsd(), "confirm the registered cross-module contract");
      expect(registered.confirmedBatchIds).toContain(reattachmentBatch?.id);
      const fsdGraphInput = { ...selection, layer: "fsd", projection: "graph" } as const;
      const readIndex = async () => e4Data(await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }),
        "read the current version index without spec bodies");
      const readFsdGraphs = async () => e4Data(await readLayerConfirmations(fsdGraphInput, await readIndex(), true),
        "read the real FSD confirmation graphs for TDD");
      const registration = (await readFsdGraphs()).at(-1);
      if (registration === undefined) throw new Error("The real cross-module FSD confirmation is missing");
      expect(registration.batchIds).toContain(reattachmentBatch?.id);
      expect(registration.before.dependencyUses).toContainEqual(originalUse);
      expect(registration.after.dependencyUses).toContainEqual(use);
      expect(registration.after.dependencyUses).not.toContainEqual(originalUse);
      await addTdd(betaTdd, betaImpl, beta.test);
      await addTdd(alphaTdd, alphaImpl, alpha.test);
      const confirmTdd = () => confirmLayer({ project, layer: "tdd" });
      await accept("tdd", betaTdd);
      await accept("tdd", alphaTdd);
      e4Data(await confirmTdd(), "confirm both actual TDD batches");
      const betaDetails = { src: definition, dst: betaImpl.root, rel: "details" } as const;
      const betaBinding = { owner: betaImpl.root, target: betaImpl.target };
      const afterTddBirth = await readIndex();
      expect(afterTddBirth.graph.edges).toContainEqual(betaDetails);
      expect(afterTddBirth.graph.artifacts).toContainEqual(betaBinding);
      const historicalRegistration = (await readFsdGraphs()).find(({ id }) => id === registration.id);
      if (historicalRegistration === undefined) throw new Error("The original FSD confirmation must remain readable");
      for (const side of [historicalRegistration.before, historicalRegistration.after]) {
        expect(side.edges).not.toContainEqual(betaDetails);
        expect(side.artifacts).not.toContainEqual(betaBinding);
      }
      e4Data(await reopenLayer({ project, layer: "fsd" }), "refresh module TEST acceptance after TDD coverage is attached");
      await accept("fsd", fsdScope);
      await accept("fsd", betaScope);
      await accept("fsd", alphaScope);
      e4Data(await confirmFsd(), "confirm the accepted module TEST coverage");
      await accept("tdd", betaTdd);
      await accept("tdd", alphaTdd);
      e4Data(await confirmTdd(), "confirm the ordinary graph and its current module TEST analysis");
      const originalFsd = await readAccepted(alpha.file), originalTdd = await readAccepted(alphaImpl.file);
      const originalSources = e4Data(await readLayerSource({ ...selection, source: originalTdd.source }), "read the accepted contract source");
      expect(originalSources).toMatchObject({ graphSchema: "ait-specgraph/2" });
      expect(originalSources.dependencyUses).toContainEqual(use);
      expect(originalSources.chunks.find(({ id }) => id === definition)?.file).toBe(beta.file);
      const originalTddBatch = (await snapshot()).history?.batches.find(({ changes }) =>
        changes.decisions.some(({ id, action }) => id === alphaImpl.root && action === "add"));
      if (originalTddBatch === undefined) throw new Error("Missing original implementation batch");

      for (const { name, scope, owner, from, to, affectsConsumer, changedContract } of [
        { name: "independent clause", scope: betaScope, owner: definition, affectsConsumer: false, changedContract: true,
          from: "resetBeta(input: string)", to: "resetBeta(input: string, retry?: boolean)" },
        { name: "consumed clause", scope: betaScope, owner: definition, affectsConsumer: true, changedContract: true,
          from: "loadBeta(input: BetaRequest)", to: "loadBeta(input: BetaRequest, strict?: boolean)" },
        { name: "required type", scope: betaScope, owner: definition, affectsConsumer: true, changedContract: true,
          from: "BetaRequest = { key: " + qualifiedKey + " }",
          to: "BetaRequest = { key: " + qualifiedKey + "; trace?: boolean }" },
        { name: "shared constraint", scope: fsdScope, owner: provider, affectsConsumer: true, changedContract: true,
          from: "Shared constraint: validate every request against the project key.", to: "Shared constraint: all requests use the current project key." },
        { name: "parent responsibility", scope: fsdScope, owner: consumer, affectsConsumer: true, changedContract: false,
          from: "负责真实生成生命周期边界。", to: "负责真实生成生命周期边界并保持本职责的独立失败结果。" },
      ]) {
        if (scope === fsdScope) {
          e4Data(await reopenLayer({ project, layer: "prd" }), "open the governing PRD for " + name);
          const current = await snapshot();
          const id = e4SiblingPrdRoot + (owner === provider ? ":beta" : ":alpha");
          const requirement = currentChunk(current, id).content.trimEnd();
          await e4ReviewApply(project, "prd", prdScope, { graph: e3EmptyGraph(), decisions: [
            replace(current, id, requirement, requirement + "\n3. WHEN 本模块处理请求 THEN 系统 SHALL 按当前约定返回结果。"),
          ] });
          e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the governing requirement for " + name);
        } else {
          e4Data(await reopenLayer({ project, layer: "fsd" }), "reopen for " + name);
        }
        const before = await snapshot();
        await e4ReviewApply(project, "fsd", scope, { decisions: [replace(before, owner, from, to)], graph: e3EmptyGraph() });
        const after = await snapshot();
        const batch = after.history?.batches.at(-1);
        if (batch === undefined) throw new Error("The accepted edit has no real history batch");
        expect(batch.changes.decisions.map(({ id }) => id), name).toEqual([owner]);
        if (scope === fsdScope) {
          const original = before.semantic.documents.find(({ file }) => file === module.file)!;
          const changed = e4ReadLayerChange(project, batch.id);
          expect(previousModuleChange.after.rows.documents?.[module.file], name)
            .toEqual({ file: module.file, content: original.content });
          expect(changed.before.rows.documents?.[module.file], name)
            .toEqual(e4PreviousDocument(module.file, original.content, previousModuleChange));
          previousModuleChange = changed;
        }
        const pending = e4Data(await readLayerLifecycleView(selection), "inspect exact FSD impact for " + name);
        const contractField = "contractImpact:" + batch.id + ":" + owner;
        expect(pending.pending.some(({ chunk, field }) => chunk === consumer && field === contractField), name)
          .toBe(affectsConsumer && changedContract);

        if (scope === fsdScope) {
          await accept("fsd", fsdScope);
          const body = currentChunk(await snapshot(), definition).content.trimEnd();
          await e4ReviewApply(project, "fsd", betaScope, { graph: e3EmptyGraph(), decisions: [
            replace(await snapshot(), definition, body, body.replace("### 对外接口",
              "The provider observes the current project requirements for " + name + ".\n### 对外接口")),
          ] });
        }
        await accept("fsd", betaScope);
        if (affectsConsumer) {
          const unchanged = managedSnapshot(root);
          const refusal = e4Failure(await confirmFsd());
          expect(["SPEC_INVALID", "IMPACT_UNRESOLVED"]).toContain(refusal.code);
          expect(refusal.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
            expect.objectContaining({ file: scope === fsdScope ? alpha.file : module.file, severity: "block" }),
          ]) });
          expectManagedUnchanged(root, unchanged);
          if (changedContract) await accept("fsd", fsdScope);
          else {
            const child = await snapshot();
            const body = currentChunk(child, alphaResponsibility).content.trimEnd();
            await e4ReviewApply(project, "fsd", alphaScope, { graph: e3EmptyGraph(), decisions: [
              replace(child, alphaResponsibility, body, body.replace("### 对外接口",
                "Keep the parent responsibility’s newly defined independent failure result.\n### 对外接口")),
            ] });
          }
          await accept("fsd", alphaScope);
        }
        const confirmedDesign = await snapshot();
        const firstBatch = after.history?.batches.findIndex(({ id }) => id === batch.id);
        if (firstBatch === undefined || firstBatch < 0) throw new Error("Missing batch in actual FSD history");
        const intervalBatches = confirmedDesign.history?.batches.slice(firstBatch).map(({ id }) => id);
        e4Data(await confirmFsd(), "confirm accepted FSD sources after " + name);
        if (!affectsConsumer) expect(await readAccepted(alpha.file)).toMatchObject({
          source: originalFsd.source, confirmationSources: originalFsd.confirmationSources, designFingerprint: originalFsd.designFingerprint,
        });
        const indexed = await readIndex();
        const graph = await (async () => {
          const reads = vi.spyOn(e4MutableFs.promises, "readFile");
          const opens = vi.spyOn(e4MutableFs.promises, "open");
          try {
            const graphs = e4Data(await readLayerConfirmations(fsdGraphInput, indexed, true), "read the real FSD confirmation interval");
            const paths = [...reads.mock.calls, ...opens.mock.calls].flatMap(([input]) =>
              typeof input !== "string" ? [] : [path.relative(base, input).split(path.sep).join("/")]);
            expect(paths.filter(file => file.endsWith("/" + betaImpl.file) || file === betaBinding.target), name).toEqual([]);
            return graphs.at(-1);
          } finally {
            opens.mockRestore();
            reads.mockRestore();
          }
        })();
        if (graph === undefined) throw new Error("No effective FSD confirmation for " + name);
        expect(graph).toMatchObject({ batchIds: intervalBatches, changedChunks: expect.arrayContaining([owner]) });
        if (changedContract) {
          for (const [side, view] of [[graph.before, before], [graph.after, confirmedDesign]] as const) {
            for (const id of new Set([owner, definition, provider])) {
              const expected = currentChunk(view, id);
              expect(side.chunks.find((chunk) => chunk.id === id), name)
                .toMatchObject({ file: expected.file, content: expected.content, source: expected.source });
              expect(e3Sha256(expected.content)).toBe(expected.source.sha256);
            }
          }
          expect(indexed.index.chunks.find(({ id }) => id === owner)?.range.sha256).toBe(currentChunk(after, owner).source.sha256);
          if (name === "required type") {
            const fullGraph = e4Data(await readLayerConfirmations(fsdGraphInput, await snapshot(), true),
              "restore the same confirmed type declarations from full sources").at(-1);
            expect(fullGraph).toEqual(graph);
            for (const side of [graph.before, graph.after]) {
              expect(side.interfaceExports).toContainEqual(expect.objectContaining({
                boundary: provider, symbol: "Key", definition: provider, implementation: definition,
              }));
              expect(side.chunks.find(({ id }) => id === provider)?.content).toContain("export type Key = string;");
              expect(side.edges).toContainEqual(betaDetails);
              expect(side.artifacts.filter(({ owner }) => owner === betaImpl.root)).toEqual([betaBinding]);
              expect(side.chunks.find(({ id }) => id === betaImpl.root)).not.toHaveProperty("content");
            }
          }
        }

        await accept("tdd", betaTdd);
        const confirmationProposal = async () => {
          const current = await snapshot();
          return prepareVersionProgress({ ...selection, before: current, working: current, layer: "tdd",
            expectedPhase: "tdd-creating", nextPhase: "tdd-confirm", commit: "pending" });
        };
        if (affectsConsumer) {
          const unchanged = managedSnapshot(root);
          const refusal = e4Failure(await confirmationProposal(), "IMPACT_UNRESOLVED");
          const discussion = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: alphaTdd }),
            "inspect the consumer before its TDD is reaccepted");
          expect(discussion.input.targetStates, name).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: alphaImpl.root, file: alphaImpl.file }),
          ]));
          expect(refusal.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
            expect.objectContaining({ file: alphaImpl.file, chunk: alphaImpl.root }),
          ]) });
          expectManagedUnchanged(root, unchanged);
          await accept("tdd", alphaTdd);
        } else {
          expect(await readAccepted(alphaImpl.file)).toMatchObject({ source: originalTdd.source,
            confirmationSources: originalTdd.confirmationSources, designFingerprint: originalTdd.designFingerprint });
        }
        const progress = e4Data(await confirmationProposal(), "resolve actual TDD inputs after " + name);
        expect(progress).toMatchObject({ phase: "tdd-confirm", changes: expect.arrayContaining([originalTddBatch.id]) });
        expect((await snapshot()).history).toEqual(confirmedDesign.history);
        e4Data(await confirmTdd(), "apply the complete TDD confirmation after " + name);
        if (!affectsConsumer) {
          const retained = await readAccepted(alphaImpl.file);
          const beforeReopen = await snapshot();
          e4Data(await reopenLayer({ project, layer: "fsd" }), "reopen after the independent clause change");
          e4Data(await confirmFsd(), "reconfirm the same source without changing design");
          const [previous, repeated] = (await readFsdGraphs()).slice(-2);
          expect(previous?.id).toBe(graph.id);
          expect(repeated).toMatchObject({ batchIds: [], changedChunks: [], beforeRevision: graph.afterRevision,
            afterRevision: graph.afterRevision });
          const discussion = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: alphaTdd }),
            "discuss the consumer after the provider was reconfirmed");
          expect(discussion.input.upstreamChanges).toEqual([]);
          expect(await readAccepted(alphaImpl.file)).toEqual(retained);
          e4Data(await confirmTdd(), "reconfirm the still-eligible TDD without replaying accepted choices");
          expect((await snapshot()).history).toEqual(beforeReopen.history);
          expect((await snapshot()).semantic).toEqual(beforeReopen.semantic);
        }
      }
      const anchor = originalTdd.source.selection;
      if (anchor === undefined) throw new Error("Expected the original retained TDD selection");
      const current = e4Data(await readMutationSnapshot({ project, version, scope: { files: [], ids: [] } }),
        "current index for the original accepted contract");
      const historical = e4Data(await readVersionChangeSource({ ...selection, current, revision: anchor.sourceRevision,
        files: [beta.file, alphaImpl.file] }), "read the original contract at the accepted TDD source revision");
      for (const id of [definition, alphaImpl.root]) {
        const original = originalSources.chunks.find((chunk) => chunk.id === id);
        expect(original).toBeDefined();
        expect(historical.chunks.find((chunk) => chunk.id === id)).toEqual(original);
      }
    });
  });

  it("rejects obsolete actions and node removal atomically while preserving their historical wire form", { timeout: T }, async () => {
    await withVersionWorkspace(async (base) => {
      const { project } = await e3OpenFixture(base, { git: false });
      const scope = { kind: "prd" as const, file: e3PRD_FILE };
      await e3ReviewApply({ project, layer: "prd", scope, changes: e3PrdChanges() });
      const readCurrent = async () => e3Data(await readMutationSnapshot({ project,
        version: { kind: "version", id: e3VERSION } }), "ordinary decision fixture");
      const current = await readCurrent(), document = current.semantic.documents.find((entry) => entry.file === scope.file)!;
      const original = current.semantic.chunks.find((entry) => entry.id === e3PRD_REQ)!;
      const before = (id: string) => ({ file: document.file, documentSha256: document.sha256,
        range: document.chunks.find((entry) => entry.id === id)! });
      const actual: Specs.Decision = { id: original.id, action: "modify", before: before(original.id),
        content: original.content + "\nA real requirement clarification.\n", reason: "Clarify the actual requirement" };
      const oldActions: Specs.Decision[] = ["keep", "delete"].map((action) => ({ id: e3PRD_ROOT,
        action: action as "keep" | "delete", before: before(e3PRD_ROOT), reason: "Saved historical action" }));
      for (const action of oldActions) {
        const batch = current.history!.batches.at(-1)!;
        const persisted = JSON.stringify({ ...current.history, batches: [{ ...batch,
          changes: { decisions: [action], graph: e3EmptyGraph() } }] });
        const wire = e3Data(decodeRecord({ format: "json", bytes: Buffer.from(persisted) }), "old immutable action record");
        expect(SpecsChangeHistorySchema.parse(wire.value).batches[0]?.changes.decisions).toEqual([action]);
      }
      const remove = e3EmptyGraph();
      remove.nodes.remove.push(e3PRD_ROOT);
      const invalid: { changes: Specs.ChangeSet; expected: Protocol.Failure }[] = [
        ...oldActions.map((action) => ({ changes: { decisions: [actual, action], graph: e3EmptyGraph() },
          expected: { ok: false as const, code: "SPEC_INVALID" as const,
            error: "Current discussion decisions only accept add or modify: " + action.id } })),
        { changes: { decisions: [actual], graph: remove }, expected: { ok: false, code: "MUTATION_CONFLICT",
          error: "Current proposals cannot remove chunk " + e3PRD_ROOT + ".", details: { retryable: false,
            effect: "none", issues: [{ code: "MUTATION_CONFLICT", severity: "block", chunk: e3PRD_ROOT,
              field: "changes.graph.nodes.remove", message: "Current proposals cannot remove chunk " + e3PRD_ROOT + "." }] } } },
      ];
      const discussion = e3Data(await reviewLayer({ project, layer: "prd", scope, request: e3REQUEST }), "ordinary PRD review");
      const input = { project, layer: "prd" as const, request: e3REQUEST, contextToken: discussion.contextToken };
      const digest = treeDigest(base);
      for (const { changes, expected } of invalid) {
        expect(await applyLayerDecision({ ...input, changes })).toEqual(expected);
        expectSameDigest(digest, treeDigest(base));
        expect(await readCurrent()).toEqual(current);
      }
      const applied = e3Data(await applyLayerDecision({ ...input, changes: { decisions: [actual], graph: e3EmptyGraph() } }), "sparse ordinary change");
      expect(applied.changed).toEqual([original.id]);
      expect(applied.retained).toEqual([]);
      const changed = await readCurrent();
      expect(changed.history?.batches.at(-1)?.changes.decisions).toEqual([{
        ...actual, placement: { file: e3PRD_FILE, after: e3PRD_ROOT },
      }]);
      expect(changed.semantic.chunks.find((entry) => entry.id === e3PRD_ROOT))
        .toEqual(current.semantic.chunks.find((entry) => entry.id === e3PRD_ROOT));
    });
  });

  it("confirms a reopened TDD from its accepted empty analysis and a new batch, then blocks a genuinely unconfirmed upstream change", { timeout: 240_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base), { project } = fixture;
      const version = { kind: "version", id: e3VERSION } as const;
      const snapshot = async () => e4Data(await readMutationSnapshot({ project, version }), "actual current specification");
      const modify = async (layer: "tdd" | "fsd", file: string, parent: string, id: string, note: string) => {
        const current = await snapshot();
        const document = current.semantic.documents.find((entry) => entry.file === file)!;
        const range = document.chunks.find((entry) => entry.id === id)!;
        const chunk = current.semantic.chunks.find((entry) => entry.id === id)!;
        await e4ReviewApply(project, layer, { kind: layer, file, parent }, {
          decisions: [{ id, action: "modify", before: { file, documentSha256: document.sha256, range },
            content: chunk.content + "\n" + note + "\n", reason: note }], graph: e3EmptyGraph(),
        });
        const batch = (await snapshot()).history!.batches.at(-1)!;
        expect(batch.changes.decisions.map((entry) => [entry.id, entry.action])).toEqual([[id, "modify"]]);
        return batch;
      };
      const confirmations = async (layer: Protocol.Layer) => e4Data(await readLayerConfirmations({
        project, version: e3VERSION, layer, projection: "identities",
      }), `${layer} confirmation identities`);
      const confirmedSources = async () => e4Data(await readLayerConfirmations({
        project, version: e3VERSION, layer: "tdd",
      }), "complete TDD confirmation sources");
      await e4Design(fixture);
      const initial = await snapshot();
      const Api = await import("../src/api/operations.js");
      const implScope = { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP } as const;
      const testScope = { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST } as const;
      const versionDirectory = path.join(fixture.root.root, "versions", e3VERSION);
      const changeDirectory = path.join(project.metaRoot, "changes");
      const readOwner = (state: Specs.MutationSnapshot, id: string) => state.semantic.chunks.find((entry) => entry.id === id)!;
      for (const [layer, chunk] of [["prd", e3PRD_REQ], ["fsd", e3FSD_RESP], ["tdd", e3IMPL_ROOT]] as const) {
        const records = await confirmations(layer);
        expect(records).toHaveLength(1);
        const batches = initial.history!.batches.filter((batch) => batch.validation.stage === layer);
        expect(records[0]).toMatchObject({ layer, batchIds: batches.map((batch) => batch.id),
          afterRevision: batches.at(-1)!.candidateSemanticRevision, changedChunks: expect.arrayContaining([chunk]) });
        expect(records[0]!.beforeRevision).not.toBe(records[0]!.afterRevision);
      }
      const initialFsd = initial.history!.batches.find(({ validation }) => validation.stage === "fsd")!;
      const initialTdd = (await confirmations("tdd"))[0]!;
      const firstDelivery = await e4Prepare(project);
      e4Data(await reopenLayer({ project, layer: "tdd" }), "reopen the TDD without a new source");
      expect(await confirmations("tdd")).toEqual([]);
      expect(e2ReadMeta(project).lifecycle?.invalidatedBatchIds).toEqual(expect.arrayContaining(initialTdd.batchIds));
      const retryDiscussion = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: implScope }),
        "discuss the retained TDD without a new FSD source");
      expect(retryDiscussion.input.targetStates?.some(({ id }) => id === e3IMPL_ROOT) ?? false).toBe(false);
      const previous = await snapshot();
      const { file, sha256, chunks } = previous.semantic.documents.find(({ file }) => file === e3IMPL_FILE)!;
      const beforeRejected = managedSnapshot(fixture.root);
      const unselected = e4Failure(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST,
        contextToken: retryDiscussion.contextToken, changes: { graph: e3EmptyGraph(), decisions: [{
          id: e3IMPL_ROOT, action: "modify", reason: "Attempt a change without a new upstream source",
          before: { file, documentSha256: sha256, range: chunks.find(({ id }) => id === e3IMPL_ROOT)! },
          content: readOwner(previous, e3IMPL_ROOT).content + "\nUnselected design draft.\n",
        }] } }), "SPEC_INVALID");
      expect(unselected.details).toMatchObject({ effect: "none", issues: [expect.objectContaining({ file, chunk: e3IMPL_ROOT })] });
      e4Failure(await prepareGeneration({ project, tdd: e3IMPL_FILE }), "TDD_NOT_CONFIRMED");
      expectManagedUnchanged(fixture.root, beforeRejected);
      const retainedFiles = treeDigest(versionDirectory);
      const retainedChanges = treeDigest(changeDirectory);
      for (const scope of [implScope, testScope]) {
        await e4ReviewApply(project, "tdd", scope, { decisions: [], graph: e3EmptyGraph() });
      }
      const reopened = e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the retained TDD decisions after a TDD-only reopen");
      expect(reopened.confirmedBatchIds).toEqual(initialTdd.batchIds);
      const tddIds = [e3IMPL_ROOT, e3IMPL_TEST, e3TEST_ROOT, e3TEST_TEST].sort();
      expect([...reopened.confirmedChunks].sort()).toEqual(tddIds);
      expect(await confirmations("tdd")).toEqual([initialTdd, expect.objectContaining({ layer: "tdd",
        batchIds: [], beforeRevision: initialTdd.afterRevision, afterRevision: initialTdd.afterRevision, changedChunks: [] })]);
      expectSameDigest(retainedFiles, treeDigest(versionDirectory));
      expectSameDigest(retainedChanges, treeDigest(changeDirectory));
      expect((await e4Prepare(project)).token).not.toBe(firstDelivery.token);

      const fsdScope = { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT } as const;
      const confirmNewPrdSource = async (note: string) => {
        const oldDesign = await snapshot();
        expect(e4Data(await reopenLayer({ project, layer: "prd" }), "reopen the original requirement").phase).toBe("prd-creating");
        const document = oldDesign.semantic.documents.find(({ file }) => file === e3PRD_FILE)!;
        await e4ReviewApply(project, "prd", { kind: "prd", file: e3PRD_FILE }, { graph: e3EmptyGraph(), decisions: [{
          id: e3PRD_REQ, action: "modify", reason: note,
          before: { file: e3PRD_FILE, documentSha256: document.sha256, range: document.chunks.find(({ id }) => id === e3PRD_REQ)! },
          content: readOwner(oldDesign, e3PRD_REQ).content + "\n" + note + "\n",
        }] });
        e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the new requirement source");
        return oldDesign;
      };
      const confirmNewFsdSource = async (note: string) => {
        const oldDesign = await confirmNewPrdSource(note);
        const fsd = e4Data(await reviewLayer({ project, layer: "fsd", request: e3REQUEST, scope: fsdScope }),
          "read the affected FSD responsibility");
        expect(fsd.input.targetStates).toEqual(expect.arrayContaining([expect.objectContaining({ id: e3FSD_RESP, state: "ready",
          sources: expect.arrayContaining([expect.objectContaining({ source_id: e3PRD_REQ })]) })]));
        const upstream = await modify("fsd", e3FSD_FILE, e3PRD_ROOT, e3FSD_RESP, note);
        expect(await Api.executeOperation(project.cwd, "version.status", { version: e3VERSION }))
          .toMatchObject({ phase: "fsd-creating", working: expect.arrayContaining([e3FSD_RESP]) });
        const unconfirmedFiles = managedSnapshot(fixture.root);
        expect(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: implScope }))
          .toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
        const denied = e4Failure(await prepareGeneration({ project, tdd: e3IMPL_FILE }), "TDD_NOT_CONFIRMED");
        expect(denied.details).toMatchObject({ effect: "none", issues: [expect.objectContaining({
          code: "TDD_NOT_CONFIRMED", severity: "block", message: expect.stringContaining("fsd-creating"),
        })] });
        expectManagedUnchanged(fixture.root, unconfirmedFiles);
        expect(e4Data(await confirmLayer({ project, layer: "fsd", review: await e4FsdReview(fixture, e3VERSION) }),
          "single-root actual FSD confirmation").phase).toBe("fsd-confirm");
        const [confirmed] = await confirmations("fsd");
        expect(confirmed).toMatchObject({ layer: "fsd", batchIds: [upstream.id],
          afterRevision: upstream.candidateSemanticRevision, changedChunks: [e3FSD_RESP] });
        const discussion = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: implScope }),
          "read the newly confirmed FSD source for the implementation");
        expect(discussion.input.upstreamChanges.filter(({ source }) => source === e3FSD_RESP)).toEqual([
          expect.objectContaining({ confirmationId: confirmed!.id, batchId: upstream.id, batchIds: [upstream.id],
            beforeRevision: confirmed!.beforeRevision, afterRevision: confirmed!.afterRevision,
            before: expect.objectContaining({ content: readOwner(oldDesign, e3FSD_RESP).content }),
            after: expect.objectContaining({ content: expect.stringContaining(note) }) }),
        ]);
        return confirmed!;
      };

      const implementationDetails = ["Preserve the first implementation detail.", "Preserve the second implementation detail."] as const;
      let latestImplementationBatch: string | undefined;
      for (const note of implementationDetails) {
        const upstream = await confirmNewFsdSource(note);
        const before = await snapshot();
        const change = await modify("tdd", e3IMPL_FILE, e3FSD_RESP, e3IMPL_ROOT, note);
        latestImplementationBatch = change.id;
        const updated = await snapshot();
        const workingAfterChange = e4Data(await readLayerWorkingState({ project, version: e3VERSION }), "accepted implementation change");
        expect(workingAfterChange?.state.acceptedFiles.find(({ file }) => file === e3IMPL_FILE)).toMatchObject({ batchId: change.id,
          confirmationSources: expect.arrayContaining([{ confirmationId: upstream.id, source: e3FSD_RESP, target: e3IMPL_ROOT }]) });

        const remaining = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: implScope }),
          "review the remaining implementation TEST obligation");
        expect(remaining.input.requiredDecisions).toEqual([e3IMPL_TEST]);
        expect(remaining.input.targetStates).toEqual([expect.objectContaining({ id: e3IMPL_TEST, state: "ready", blocked_by: [],
          sources: expect.arrayContaining([expect.objectContaining({ source_id: e3FSD_RESP,
            confirmation_id: upstream.id, batch_id: upstream.batchIds[0] })]) })]);
        e4Data(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST, contextToken: remaining.contextToken,
          changes: { decisions: [], graph: e3EmptyGraph() } }), "accept the implementation TEST without changing its design");

        const covered = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: testScope }),
          "review the test artifact against the newly accepted implementation");
        expect(covered.input.upstreamChanges.filter(({ source }) => source === e3IMPL_ROOT)).toEqual([expect.objectContaining({
          confirmationId: null, batchId: change.id, batchIds: [change.id], targetChunks: [e3TEST_ROOT],
          afterRevision: change.candidateSemanticRevision,
          before: expect.objectContaining({ content: readOwner(before, e3IMPL_ROOT).content }),
          after: expect.objectContaining({ content: readOwner(updated, e3IMPL_ROOT).content }),
        })]);
        e4Data(await applyLayerDecision({ project, layer: "tdd", request: e3REQUEST, contextToken: covered.contextToken,
          changes: { decisions: [], graph: e3EmptyGraph() } }), "accept the new covered implementation source");
        const afterEmptyAcceptance = await snapshot();
        expect(afterEmptyAcceptance.history).toEqual(updated.history);
        expect(afterEmptyAcceptance.semantic).toEqual(updated.semantic);

        const confirmation = e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the new implementation decision");
        expect(confirmation.confirmedBatchIds).toContain(change.id);
        expect([...confirmation.confirmedChunks].sort()).toEqual(tddIds);
        const [identity] = await confirmations("tdd");
        expect(identity).toMatchObject({ layer: "tdd", batchIds: [change.id],
          afterRevision: change.candidateSemanticRevision, changedChunks: [e3IMPL_ROOT] });
        const [source] = await confirmedSources();
        expect(source).toMatchObject(identity!);
        const after = await snapshot();
        expect(confirmation.revision).toBe(after.revision);
        expect(source!.before.chunks.find(({ id }) => id === e3IMPL_ROOT)?.content).toBe(readOwner(before, e3IMPL_ROOT).content);
        expect(source!.after.chunks.find(({ id }) => id === e3IMPL_ROOT)?.content).toBe(readOwner(after, e3IMPL_ROOT).content);
        const accepted = e4Data(await readLayerWorkingState({ project, version: e3VERSION }), "current accepted implementation source");
        expect(accepted?.state.acceptedFiles.find(({ file }) => file === e3IMPL_FILE)).toMatchObject({
          batchId: null, retainedEpoch: accepted?.state.epochs.tdd,
          source: { selection: { sourceRevision: change.candidateSemanticRevision } },
          confirmationSources: expect.arrayContaining([
            { confirmationId: upstream.id, source: e3FSD_RESP, target: e3IMPL_ROOT },
            { confirmationId: upstream.id, source: e3FSD_RESP, target: e3IMPL_TEST },
          ]),
        });
      }

      if (latestImplementationBatch === undefined) throw new Error("The implementation updates did not record a batch");
      const upstream = await confirmNewFsdSource("The independently tested implementation contract must account for this requirement.");
      const testDiscussion = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: testScope }),
        "review the module test affected by the newly confirmed contract");
      expect(testDiscussion.input.upstreamChanges).toEqual(expect.arrayContaining([expect.objectContaining({
        confirmationId: upstream.id, source: e3FSD_RESP, targetChunks: expect.arrayContaining([e3TEST_ROOT]),
      })]));
      const added = await modify("tdd", e3TEST_FILE, e3FSD_TEST, e3TEST_ROOT, "Record the new independent test design detail.");
      const workingAfterChange = e4Data(await readLayerWorkingState({ project, version: e3VERSION }), "accepted test design change");
      expect(workingAfterChange?.state.acceptedFiles.find(({ file }) => file === e3TEST_FILE)).toMatchObject({ batchId: added.id });
      const beforeEmpty = await snapshot();
      const beforeEmptyFiles = treeDigest(versionDirectory);
      const beforeEmptyChanges = treeDigest(changeDirectory);
      await e4ReviewApply(project, "tdd", implScope, { decisions: [], graph: e3EmptyGraph() });
      await e4ReviewTestDesign(project);
      const afterEmpty = await snapshot();
      expect(afterEmpty.history).toEqual(beforeEmpty.history);
      expect(afterEmpty.semantic).toEqual(beforeEmpty.semantic);
      expectSameDigest(beforeEmptyFiles, treeDigest(versionDirectory));
      expectSameDigest(beforeEmptyChanges, treeDigest(changeDirectory));
      const working = e4Data(await readLayerWorkingState({ project, version: e3VERSION }), "current real retained and new TDD sources");
      if (working === null) throw new Error("Reopened TDD has no current analysis sources");
      const accepted = working.state.acceptedFiles.find(({ file }) => file === e3IMPL_FILE)!;
      expect(accepted).toMatchObject({ batchId: null, retainedEpoch: working.state.epochs.tdd,
        confirmationSources: expect.arrayContaining([
          { confirmationId: upstream.id, source: e3FSD_RESP, target: e3IMPL_ROOT },
          { confirmationId: upstream.id, source: e3FSD_RESP, target: e3IMPL_TEST },
        ]) });
      const acceptedTest = working.state.acceptedFiles.find(({ file }) => file === e3TEST_FILE);
      expect(acceptedTest).toMatchObject({
        batchId: null, retainedEpoch: working.state.epochs.tdd,
        source: { selection: { sourceRevision: added.candidateSemanticRevision } },
        confirmationSources: expect.arrayContaining([{ confirmationId: upstream.id, source: e3FSD_RESP, target: e3TEST_ROOT }]),
      });
      const confirmed = e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm existing and new batches together");
      expect(confirmed.confirmedBatchIds).toEqual(expect.arrayContaining([latestImplementationBatch, added.id]));
      const [identity] = await confirmations("tdd");
      expect(identity).toMatchObject({ layer: "tdd", batchIds: [added.id],
        afterRevision: added.candidateSemanticRevision, changedChunks: [e3TEST_ROOT] });
      const [source] = await confirmedSources();
      expect(source).toMatchObject(identity!);
      expect(source!.after.chunks.find(({ id }) => id === e3TEST_ROOT)?.content)
        .toContain("Record the new independent test design detail.");
      expect([...confirmed.confirmedChunks].sort()).toEqual(tddIds);
      expect(await Api.executeOperation(project.cwd, "version.status", { version: e3VERSION }))
        .toMatchObject({ phase: "tdd-confirm", working: [], staged: [], committed: expect.arrayContaining(tddIds) });
      const batches = e2ReadMeta(project).lifecycle!;
      expect(batches.committedBatchIds).toEqual(expect.arrayContaining([latestImplementationBatch, added.id]));
      expect(batches.invalidatedBatchIds).not.toContain(latestImplementationBatch);
      const current = await snapshot();
      expect(confirmed.revision).toBe(current.revision);
      const retained = e4Data(await readLayerSource({ project, version: e3VERSION, source: accepted.source }), "real accepted implementation source");
      if (accepted.source.selection === undefined || acceptedTest?.source.selection === undefined) {
        throw new Error("Expected both TDDs to retain their real file selections");
      }
      const readInputs = { project, version: e3VERSION };
      const changePath = path.join(project.cwd, accepted.source.path);
      const layerFile = "project-docs/.meta/spec-lifecycle/" + e3VERSION + ".json";
      const layerPath = path.join(project.cwd, layerFile);
      const metadataPath = metaPathOf(fixture.root, e3VERSION);
      const historyPath = path.join(project.metaRoot, "spec-history", e3VERSION + ".json");
      const layerBytes = fs.readFileSync(layerPath);
      const changeBytes = fs.readFileSync(changePath);
      const originalTestBatch = initial.history!.batches.find(({ changes }) =>
        changes.decisions.some(({ id, action }) => id === e3TEST_ROOT && action === "add"));
      if (originalTestBatch === undefined) throw new Error("Missing the TEST document's first accepted batch");
      const originalTestChange = e4ReadLayerChange(project, originalTestBatch.id);
      const recordedTest = e4ReadLayerChange(project, added.id);
      const originalTestDocument = initial.semantic.documents.find(({ file }) => file === e3TEST_FILE)!;
      expect(recordedTest.before.rows.documents?.[e3TEST_FILE])
        .toEqual(e4PreviousDocument(e3TEST_FILE, originalTestDocument.content, originalTestChange));
      const metadataBytes = fs.readFileSync(metadataPath);
      const historyBytes = fs.readFileSync(historyPath);
      const beforeReads = managedSnapshot(fixture.root);
      expect(accepted.source.path).toBe(acceptedTest.source.path);
      expect(accepted.source.sha256).toBe(e3Sha256(changeBytes));
      expect(acceptedTest.source.sha256).toBe(accepted.source.sha256);
      expect([accepted.source.selection.file, acceptedTest.source.selection.file]).toEqual([e3IMPL_FILE, e3TEST_FILE]);

      const yaml = await import("../src/foundation/yaml.js");
      const reads = vi.spyOn(e4MutableFs.promises, "readFile");
      const decodes = vi.spyOn(yaml, "decodeRecord");
      const expectRead = (file: string, original: Buffer, count: number) => {
        expect(reads.mock.calls.filter(([name]) => typeof name === "string" && path.resolve(name) === file), file)
          .toHaveLength(count);
        expect(decodes.mock.calls.filter(([{ bytes }]) => original.equals(Buffer.from(bytes))), file)
          .toHaveLength(count);
      };
      const readImplementation = () => readLayerSource({ ...readInputs, source: accepted.source }, current, "current");
      const readTest = () => readLayerSource({ ...readInputs, source: acceptedTest.source }, current);
      const readObservedHistory = () => readLayerSemanticObservation({ ...readInputs, snapshot: current.semantic });
      const readVersionFacts = () => Promise.all([readVersionHeader(readInputs), readObservedHistory()]);
      const expectedVersionFacts = [
        { ok: true, data: { version: e3VERSION, phase: "tdd-confirm", basedOn: null, revision: current.revision, merged: false } },
        { ok: true, data: { semantic: current.semantic, history: current.history } },
      ];
      const expectVersionFactReads = (count: number) => {
        expectRead(metadataPath, metadataBytes, count);
        expectRead(historyPath, historyBytes, count);
      };
      try {
        const { scopedTest, readFactsAfterSuccess } = await withLayerSourceReads(async () => {
          const [workingResult, round, observation, confirmation] = await Promise.all([
            readLayerWorkingState(readInputs),
            readLayerRound({ ...readInputs, project: { ...project } }),
            readObservedHistory(),
            readLayerConfirmations({ ...readInputs, layer: "tdd", projection: "identities" }, current),
          ]);
          const capture = e4Data(workingResult, "read the lifecycle shared by both TDD sources");
          if (capture === null) throw new Error("Expected the current lifecycle for both selections");
          expect(capture.state.acceptedFiles).toEqual(working.state.acceptedFiles);
          capture.state.epochs.tdd++;
          capture.before[0] = 0;
          expect(e4Data(await readLayerWorkingState(readInputs), "a returned capture cannot change other reads"))
            .toMatchObject({ state: { epochs: working.state.epochs }, before: new Uint8Array(layerBytes) });
          expect(e4Data(round, "read the shared round")).toEqual({
            instanceId: working.state.instanceId, tddEpoch: working.state.epochs.tdd,
          });
          expect(e4Data(observation, "read the shared semantic observation")).toEqual({
            semantic: current.semantic, history: current.history,
          });
          expect(e4Data(confirmation, "read the confirmation of the shared change")[0]).toEqual(identity);
          const [implementationSource, testSource, nestedFacts] = await withLayerSourceReads(() => Promise.all([
            readImplementation(), readTest(), readVersionFacts(),
          ]));
          expect(nestedFacts).toEqual(expectedVersionFacts);
          expect(e4Data(implementationSource, "read the implementation selection")).toEqual(retained);
          const tests = e4Data(testSource, "read the independent TEST selection from the same change");
          expect(tests.revision).toBe(acceptedTest.source.revision);
          expect(tests.documents.find(({ file }) => file === e3TEST_FILE))
            .toEqual(current.semantic.documents.find(({ file }) => file === e3TEST_FILE));
          expect(tests.chunks.filter(({ file }) => file === e3TEST_FILE))
            .toEqual(current.semantic.chunks.filter(({ file }) => file === e3TEST_FILE));
          const selection = accepted.source.selection!;
          const wrongSelection = { ...accepted.source, selection: { ...selection, testChunks: [...selection.testChunks, "[TDD]-unknown:TEST"] } };
          expect(await readLayerSource({ ...readInputs, source: wrongSelection }, current)).toMatchObject({
            ok: false, code: "SOURCE_INVALID", details: { effect: "none", issues: [expect.objectContaining({ file: e3IMPL_FILE })] },
          });
          expect(e4Data(await readImplementation(), "a rejected selection does not invalidate a valid source")).toEqual(retained);
          return { scopedTest: tests, readFactsAfterSuccess: AsyncResource.bind(readVersionFacts) };
        });
        expectRead(layerPath, layerBytes, 1);
        expectRead(changePath, changeBytes, 1);
        expectRead(originalTestChange.absolute, originalTestChange.bytes, 1);
        expectVersionFactReads(1);

        const [independentImplementation, independentTest] = await Promise.all([
          withLayerSourceReads(readImplementation), withLayerSourceReads(readTest),
        ]);
        expect(e4Data(independentImplementation, "the independent current scope rereads the originals")).toEqual(retained);
        expect(e4Data(independentTest, "the independent historical scope rereads the originals")).toEqual(scopedTest);
        expectRead(layerPath, layerBytes, 3);
        expectRead(changePath, changeBytes, 3);
        expectRead(originalTestChange.absolute, originalTestChange.bytes, 3);
        expect(await readFactsAfterSuccess()).toEqual(expectedVersionFacts);
        expectRead(layerPath, layerBytes, 4);
        expectRead(changePath, changeBytes, 3);
        expectVersionFactReads(2);
        expectManagedUnchanged(fixture.root, beforeReads);

        reads.mockClear();
        decodes.mockClear();
        const storedLayer = JSON.parse(layerBytes.toString("utf8")) as typeof working.state;
        const badLayer = Buffer.from(JSON.stringify({ ...storedLayer, version: "v9.9" }) + "\n");
        fs.writeFileSync(layerPath, badLayer);
        await withLayerSourceReads(async () => {
          const failed = { ok: false, code: "SOURCE_INVALID", details: { effect: "none", issues: [expect.objectContaining({ file: layerFile })] } };
          expect(await readLayerRound(readInputs)).toMatchObject(failed);
          expect(await readImplementation()).toMatchObject(failed);
        });
        expectRead(layerPath, badLayer, 1);
        expectRead(changePath, changeBytes, 0);
        expect(fs.readFileSync(layerPath)).toEqual(badLayer);
        fs.writeFileSync(layerPath, layerBytes);

        reads.mockClear();
        decodes.mockClear();
        const changedBytes = Buffer.concat([changeBytes, Buffer.from("\n")]);
        fs.writeFileSync(changePath, changedBytes);
        const failure = new Error("stop the failed read scope");
        let readAfterFailure: typeof readImplementation | undefined;
        let readFactsAfterFailure: typeof readVersionFacts | undefined;
        await expect(withLayerSourceReads(async () => {
          const failed = { ok: false, code: "SOURCE_INVALID", details: { effect: "none",
            issues: [expect.objectContaining({ file: accepted.source.path })] } };
          expect(await readImplementation()).toMatchObject(failed);
          expect(await readTest()).toMatchObject(failed);
          readAfterFailure = AsyncResource.bind(readImplementation);
          await withLayerSourceReads(async () => {
            expect(await readVersionFacts()).toEqual(expectedVersionFacts);
            readFactsAfterFailure = AsyncResource.bind(readVersionFacts);
            throw failure;
          });
        })).rejects.toBe(failure);
        expectRead(layerPath, layerBytes, 1);
        expectRead(changePath, changedBytes, 1);
        expectVersionFactReads(1);
        expect(fs.readFileSync(changePath)).toEqual(changedBytes);
        fs.writeFileSync(changePath, changeBytes);

        reads.mockClear();
        decodes.mockClear();
        expect(e4Data(await readAfterFailure!(), "a callback from a failed scope reads the restored originals")).toEqual(retained);
        expectRead(layerPath, layerBytes, 1);
        expectRead(changePath, changeBytes, 1);
        expect(await readFactsAfterFailure!()).toEqual(expectedVersionFacts);
        expectRead(layerPath, layerBytes, 2);
        expectRead(changePath, changeBytes, 1);
        expectVersionFactReads(1);
      } finally {
        decodes.mockRestore();
        reads.mockRestore();
        fs.writeFileSync(layerPath, layerBytes);
        fs.writeFileSync(changePath, changeBytes);
      }
      expectManagedUnchanged(fixture.root, beforeReads);

      const rootChanges = current.history!.batches.filter(({ validation, changes }) => validation.stage === "tdd" &&
        changes.decisions.some(({ id, action }) => id === e3IMPL_ROOT && (action === "add" || action === "modify")));
      expect(rootChanges).toHaveLength(3);
      const [birth, firstEdit, secondEdit] = rootChanges.map(({ id }) => e4ReadLayerChange(project, id));
      if (birth === undefined || firstEdit === undefined || secondEdit === undefined) {
        throw new Error("Expected the birth and two actual edits of the implementation");
      }
      const rootAfterBirth = initial.semantic.documents.find(({ file }) => file === e3IMPL_FILE)!;
      expect(firstEdit.before.rows.documents?.[e3IMPL_FILE])
        .toEqual(e4PreviousDocument(e3IMPL_FILE, rootAfterBirth.content, birth));
      const readSecondEdit = () => readLayerChangeIdentity({ ...readInputs, batchId: secondEdit.record.id });
      const secondIdentity = e4Data(await readSecondEdit(), "read the bound second edit");
      fs.rmSync(birth.absolute);
      try {
        expect(await readLayerChangeIdentity({ ...readInputs, batchId: firstEdit.record.id }))
          .toMatchObject({ ok: false, code: "SOURCE_MISSING", details: { effect: "none", issues: [expect.objectContaining({ file: birth.file })] } });
        expect(e4Data(await readSecondEdit(), "resolve only the immediate predecessor's after bytes")).toEqual(secondIdentity);
      } finally {
        fs.writeFileSync(birth.absolute, birth.bytes);
      }
      expectManagedUnchanged(fixture.root, beforeReads);
      const implementation = readOwner(current, e3IMPL_ROOT);
      expect(retained.chunks.find(({ id }) => id === e3IMPL_ROOT)).toEqual(implementation);
      for (const note of implementationDetails) expect(implementation.content).toContain(note);
      expect((await e4Prepare(project)).record.target).toBe(e4IMPL_ARTIFACT);
      expect((await e4Prepare(project, e3TEST_FILE)).record.target).toBe(e4TEST_ARTIFACT);
      expectSameDigest(beforeEmptyFiles, treeDigest(versionDirectory));

      const fsdChanges = current.history!.batches.filter(({ validation, changes }) => validation.stage === "fsd" &&
        changes.decisions.some(({ id, action }) => id === e3FSD_RESP && action === "modify"));
      expect(fsdChanges).toHaveLength(implementationDetails.length + 1);
      const latestFsd = fsdChanges.at(-1)!;
      await confirmNewPrdSource("Reassess the retained FSD body against this newly confirmed requirement.");
      const unacceptedFsd = await snapshot();
      expect(readOwner(unacceptedFsd, e3FSD_RESP).content).toBe(readOwner(current, e3FSD_RESP).content);
      expect(e2ReadMeta(project).lifecycle?.invalidatedBatchIds).toContain(latestFsd.id);
      // Open FSD through the normal version transition while leaving its sole pending source untouched.
      const head = e4Data(await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }), "indexed FSD progress source");
      const opened = e4Data(await prepareVersionProgress({ project, version: version.id, before: head, working: head, layer: "fsd",
        expectedPhase: "prd-confirm", nextPhase: "fsd-creating", commit: "none" }), "open FSD without accepting its pending source");
      e4Data(await commitWriteSet({ writeSet: opened.writes }), "save the FSD phase transition");
      const beforeFsdRejection = managedSnapshot(fixture.root);
      const confirmFsd = async () => confirmLayer({ project, layer: "fsd", review: await e4FsdReview(fixture, e3VERSION) });
      const refusedFsd = e4Failure(await confirmFsd());
      expect(["SPEC_INVALID", "IMPACT_UNRESOLVED"]).toContain(refusedFsd.code);
      expect(refusedFsd.details).toMatchObject({ effect: "none", issues: expect.arrayContaining([
        expect.objectContaining({ file: e3FSD_FILE, chunk: e3FSD_RESP, severity: "block" }),
      ]) });
      expectManagedUnchanged(fixture.root, beforeFsdRejection);
      expect(await confirmations("fsd")).toEqual([]);

      const discussion = e4Data(await reviewLayer({ project, layer: "fsd", request: e3REQUEST, scope: fsdScope }),
        "discuss the current source of the retained responsibility");
      const currentPrd = (await confirmations("prd")).at(-1)!;
      expect(discussion.input.targetStates).toEqual(expect.arrayContaining([expect.objectContaining({ id: e3FSD_RESP,
        sources: expect.arrayContaining([expect.objectContaining({ source_id: e3PRD_REQ, confirmation_id: currentPrd.id })]),
      })]));
      e4Data(await applyLayerDecision({ project, layer: "fsd", request: e3REQUEST, contextToken: discussion.contextToken,
        changes: { decisions: [], graph: e3EmptyGraph() } }), "accept the new source without rewriting the retained FSD body");
      const settledFsd = await snapshot();
      expect(settledFsd.semantic).toEqual(unacceptedFsd.semantic);
      expect(settledFsd.history).toEqual(unacceptedFsd.history);
      const reconfirmedFsd = e4Data(await confirmFsd(), "reconfirm the retained FSD after accepting its current source");
      const effectiveFsdIds = [initialFsd.id, latestFsd.id];
      expect(reconfirmedFsd).toMatchObject({ phase: "fsd-confirm", confirmedBatchIds: effectiveFsdIds });

      const incremental = (await confirmations("fsd")).at(-1)!;
      expect(incremental).toMatchObject({ layer: "fsd", batchIds: [], changedChunks: [] });
      expect(incremental.beforeRevision).toBe(incremental.afterRevision);
      const persisted = e4Data(await readLayerWorkingState({ project, version: version.id }), "saved evidence for the FSD reconfirmation");
      const activeConfirmation = persisted?.state.confirmations?.filter(({ layer, invalidated }) => layer === "fsd" && !invalidated).at(-1);
      expect(activeConfirmation?.id).toBe(incremental.id);
      expect(activeConfirmation?.changes.map(({ id }) => id)).toEqual(effectiveFsdIds);

      const mergeBatches = e4Data(effectiveVersionBatches({ meta: e2ReadMeta(project), history: settledFsd.history }),
        "select the effective history consumed by merge");
      expect(mergeBatches.filter(({ validation }) => validation.stage === "fsd")).toEqual([initialFsd, latestFsd]);
    });
  });

  it("rejects every missing reopened TDD source and promotes the last accepted body for each chunk", { timeout: 300_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base), { project, root } = fixture;
      await e4Design(fixture);
      await e4Generate(fixture);
      await e4Configure(fixture);
      const parent = await e4Confirm(fixture);
      e4Data(await mergeVersion({ project, version: parent.version, accepted: true,
        confirmationToken: parent.confirmationToken }), "merge the original two-file TDD design");
      const baselineRef = { kind: "baseline" } as const;
      const version = { kind: "version", id: "v1.1" } as const;
      const selection = { project, version: version.id };
      const snapshot = async (ref: Protocol.VersionRef = version) =>
        e4Data(await readMutationSnapshot({ project, version: ref }), "two-file TDD source");
      const baseline = await snapshot(baselineRef);
      expect(e4Data(await openVersion(selection), "open the indexed successor").basedOn).toBe(parent.version);
      const prdScope = { kind: "prd", file: e3PRD_FILE } as const;
      const fsdScope = { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT } as const;
      const implScope = { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP } as const;
      const testScope = { kind: "tdd", file: e3TEST_FILE, parent: e3FSD_TEST } as const;
      const retain = (scope: typeof implScope | typeof testScope) =>
        e4ReviewApply(project, "tdd", scope, { decisions: [], graph: e3EmptyGraph() });
      const chunk = (source: Specs.MutationSnapshot, id: Protocol.ChunkId) =>
        source.semantic.chunks.find((entry) => entry.id === id)!;
      const edit = (source: Specs.MutationSnapshot, id: Protocol.ChunkId, note: string,
        originalContent = chunk(source, id).content): Specs.Decision => {
        const file = chunk(source, id).file;
        const document = source.semantic.documents.find((entry) => entry.file === file)!;
        return { id, action: "modify", reason: note, content: originalContent + "\n" + note + "\n",
          before: { file, documentSha256: document.sha256, range: document.chunks.find((entry) => entry.id === id)! } };
      };
      const accept = async (scope: typeof prdScope | typeof fsdScope | typeof implScope | typeof testScope,
        decisions: Specs.Decision[]): Promise<Specs.ChangeBatch> => {
        await e4ReviewApply(project, scope.kind, scope, { decisions, graph: e3EmptyGraph() });
        const batch = (await snapshot()).history!.batches.at(-1)!;
        expect(batch.changes.decisions.map(({ id, action }) => [id, action])).toEqual(decisions.map(({ id }) => [id, "modify"]));
        return batch;
      };
      const advanceUpstream = async (note: string) => {
        await accept(prdScope, [edit(await snapshot(), e3PRD_REQ, note)]);
        e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the revised requirement");
        await accept(fsdScope, [edit(await snapshot(), e3FSD_RESP, note)]);
        e4Data(await confirmLayer({ project, layer: "fsd", review: await e4FsdReview(fixture, version.id) }),
          "confirm the implementation's new upstream design");
      };
      const confirmTdd = () => confirmLayer({ project, layer: "tdd" });
      await advanceUpstream("Clarify the first governed version of the implementation contract.");
      const original = await snapshot();
      const oldDetail = "First implementation interpretation Ω.";
      const finalDetail = "Latest implementation interpretation 确认.";
      const shared = await accept(implScope, [edit(original, e3IMPL_ROOT, oldDetail),
        edit(original, e3IMPL_TEST, "Keep the reviewed unit criterion for both interpretations.")]);
      await retain(testScope);
      expect(e4Data(await confirmTdd(), "confirm both members of the first TDD batch").confirmedBatchIds).toContain(shared.id);

      e4Data(await reopenLayer({ project, layer: "prd" }), "open a second real upstream change");
      await advanceUpstream("Clarify the second governed version of the implementation contract.");
      const middle = await snapshot();
      const latest = await accept(implScope, [edit(middle, e3IMPL_ROOT, finalDetail, chunk(original, e3IMPL_ROOT).content)]);
      await retain(implScope);
      const other = await accept(testScope, [edit(await snapshot(), e3TEST_ROOT, "Keep the independently reviewed module test design.")]);
      await retain(testScope);
      e4Data(await confirmTdd(), "confirm the superseding root and the second TDD");

      expect(e4Data(await reopenLayer({ project, layer: "tdd" }), "reopen only the TDD layer").phase).toBe("tdd-creating");
      const reopened = await snapshot();
      expect(e2ReadMeta(project, version.id).lifecycle?.invalidatedBatchIds)
        .toEqual(expect.arrayContaining([shared.id, latest.id, other.id]));
      await retain(implScope);
      await retain(testScope);
      expect((await snapshot()).history).toEqual(reopened.history);
      expect((await snapshot()).semantic).toEqual(reopened.semantic);
      const workingState = async () => {
        const capture = e4Data(await readLayerWorkingState(selection), "read the current TDD acceptances");
        if (capture === null) throw new Error("Expected the working lifecycle and its real acceptance sources");
        return capture;
      };
      const retained = await workingState();
      for (const { file } of [implScope, testScope]) {
        expect(retained.state.acceptedFiles.find((entry) => entry.file === file)).toMatchObject({
          batchId: null, retainedEpoch: retained.state.epochs.tdd, source: { selection: { file } },
        });
      }
      const impl = [e3IMPL_ROOT, e3IMPL_TEST].sort().map((id) => ({ file: e3IMPL_FILE, chunk: id }));
      const test = [{ file: e3TEST_FILE, chunk: e3TEST_ROOT }];
      for (const { scopes, issues } of [
        { scopes: [implScope], issues: impl },
        { scopes: [testScope, implScope], issues: [...impl, ...test] },
      ]) {
        const capture = await workingState();
        const omitted = new Set<string>(scopes.map(({ file }) => file));
        expect(capture.state.acceptedFiles.filter(({ file }) => omitted.has(file)))
          .toHaveLength(scopes.length);
        // Remove only the selected current acceptances. Keep the applied bodies,
        // immutable history and all earlier confirmations as real fixture data.
        const writes = e4Data(planLayerWorkingState({ project, capture,
          state: { ...capture.state, acceptedFiles: capture.state.acceptedFiles.filter(({ file }) => !omitted.has(file)) } }),
          "isolate absent TDD acceptance sources");
        expect(writes.changes.map(({ path }) => path)).toEqual(["project-docs/.meta/spec-lifecycle/" + version.id + ".json"]);
        e4Data(await commitWriteSet({ writeSet: writes }), "apply the negative fixture once");
        expect((await snapshot()).semantic).toEqual(reopened.semantic);
        expect((await snapshot()).history).toEqual(reopened.history);
        const blocked = await workingState();
        const beforeRejection = managedSnapshot(root);
        const denied = e4Failure(await confirmTdd(), "IMPACT_UNRESOLVED");
        expect(denied.details?.effect).toBe("none");
        expect(denied.details?.issues.map(({ code, severity, field, file, chunk }) => ({ code, severity, field, file, chunk })))
          .toEqual(issues.map((issue) => ({ ...issue, code: "IMPACT_UNRESOLVED", severity: "block", field: "confirmationSources" })));
        expect(e4Data(await readVersionSnapshot(selection), "rejection keeps the TDD open").phase).toBe("tdd-creating");
        e4Failure(await prepareGeneration({ project, tdd: e3IMPL_FILE }), "TDD_NOT_CONFIRMED");
        expect(await workingState()).toEqual(blocked);
        expectManagedUnchanged(root, beforeRejection);
        for (const scope of scopes) await retain(scope);
      }

      const confirmed = e4Data(await confirmTdd(), "confirm once each changed chunk has a current design source");
      const current = await snapshot();
      const effective = e4Data(effectiveVersionBatches({ meta: e2ReadMeta(project, version.id), history: current.history }),
        "read the same effective batches used by promotion");
      expect(confirmed).toMatchObject({ phase: "tdd-confirm", confirmedBatchIds: [shared.id, latest.id, other.id] });
      expect(effective.filter(({ validation }) => validation.stage === "tdd")).toEqual([shared, latest, other]);
      expect(current.history).toEqual(reopened.history);

      const document = (snapshot: Specs.MutationSnapshot) => snapshot.semantic.documents.find(({ file }) => file === e3IMPL_FILE)!;
      const firstDocument = document(original), middleDocument = document(middle), lastDocument = document(current);
      expect(firstDocument.content).toBe(document(baseline).content);
      expect(new Set([firstDocument.sha256, middleDocument.sha256, lastDocument.sha256]).size).toBe(3);
      const firstChange = e4ReadLayerChange(project, shared.id);
      const lastChange = e4ReadLayerChange(project, latest.id);
      expect(firstChange.before.rows.documents?.[e3IMPL_FILE]).toEqual({ file: e3IMPL_FILE, content: firstDocument.content });
      expect(firstChange.after.rows.documents?.[e3IMPL_FILE]).toEqual({ file: e3IMPL_FILE, content: middleDocument.content });
      expect(lastChange.after.rows.documents?.[e3IMPL_FILE]).toEqual({ file: e3IMPL_FILE, content: lastDocument.content });
      const prior = e4PreviousDocument(e3IMPL_FILE, middleDocument.content, firstChange);
      expect(lastChange.before.rows.documents?.[e3IMPL_FILE]).toEqual(prior);
      expect(lastChange.record.base_content).not.toContain(oldDetail);
      const intervening = middle.history!.batches.slice(middle.history!.batches.findIndex(({ id }) => id === shared.id) + 1);
      expect(intervening.map(({ validation }) => validation.stage)).toEqual(expect.arrayContaining(["prd", "fsd"]));

      const readAt = (state: Specs.MutationSnapshot) => readVersionChangeSource({ ...selection, revision: state.semantic.revision,
        current: current.semantic, history: current.history, files: [e3IMPL_FILE] });
      for (const state of [original, middle, current]) {
        const restored = e4Data(await readAt(state), "reconstruct the exact accepted document");
        expect(restored.documents).toEqual([document(state)]);
        expect(restored.chunks.filter(({ file }) => file === e3IMPL_FILE))
          .toEqual(state.semantic.chunks.filter(({ file }) => file === e3IMPL_FILE));
      }

      const readLatest = () => readLayerChangeIdentity({ ...selection, batchId: latest.id });
      const savedIdentity = e4Data(await readLatest(), "read the compact record and its original storage identity");
      expect(savedIdentity.sha256).toBe(e3Sha256(lastChange.bytes));
      const parentSnapshot = await snapshot({ kind: "version", id: parent.version });
      const parentBatch = parentSnapshot.history?.batches.find(({ changes }) =>
        changes.decisions.some(({ id, action }) => id === e3IMPL_ROOT && action === "add"));
      if (parentBatch === undefined) throw new Error("Missing the real parent document change");
      const foreign = e4ReadLayerChange(project, parentBatch.id);
      const unrelated = e4ReadLayerChange(project, intervening.find(({ validation }) => validation.stage === "fsd")!.id);
      const replacePrevious = (row: unknown) => saveModel(lastChange.absolute, { ...lastChange.record,
        base_content: JSON.stringify({ ...lastChange.before, rows: { ...lastChange.before.rows,
          documents: { ...lastChange.before.rows.documents, [e3IMPL_FILE]: row },
        } }) });
      const assertInvalid = (result: Protocol.Result<unknown>, label: string, file = lastChange.file) => {
        expect(result, label).toMatchObject({ ok: false, code: "SOURCE_INVALID",
          details: { effect: "none", issues: [expect.objectContaining({ file })] } });
      };
      const beforeHistoryReads = managedSnapshot(root);
      try {
        for (const [label, row] of [
          ["wrong file", { ...prior, file: e3TEST_FILE }],
          ["different file's actual change", e4PreviousDocument(e3IMPL_FILE, middleDocument.content, unrelated)],
          ["a genuine parent-version change", e4PreviousDocument(e3IMPL_FILE, firstDocument.content, foreign)],
          ["self reference", e4PreviousDocument(e3IMPL_FILE, lastDocument.content, lastChange)],
          ["wrong previous document digest", { ...prior, previous: { ...prior.previous, documentSha256: lastDocument.sha256 } }],
        ] as const) {
          replacePrevious(row);
          const invalidBytes = fs.readFileSync(lastChange.absolute);
          assertInvalid(await readLatest(), label);
          expect(fs.readFileSync(lastChange.absolute)).toEqual(invalidBytes);
        }

        replacePrevious({ file: e3IMPL_FILE, content: middleDocument.content });
        const historicalInline = fs.readFileSync(lastChange.absolute);
        expect(e4Data(await readAt(middle), "restore an older inline before row").documents).toEqual([middleDocument]);
        expect(fs.readFileSync(lastChange.absolute)).toEqual(historicalInline);
        fs.writeFileSync(lastChange.absolute, lastChange.bytes);

        fs.rmSync(firstChange.absolute);
        expect(await readLatest()).toMatchObject({ ok: false, code: "SOURCE_MISSING",
          details: { effect: "none", issues: [expect.objectContaining({ file: firstChange.file })] } });
        expect(fs.existsSync(firstChange.absolute)).toBe(false);
        saveModel(firstChange.absolute, { ...firstChange.record, version: parent.version });
        assertInvalid(await readLatest(), "a record with the wrong version at the right path", firstChange.file);
        const damaged = Buffer.concat([firstChange.bytes, Buffer.from("\n")]);
        fs.writeFileSync(firstChange.absolute, damaged);
        assertInvalid(await readLatest(), "changed predecessor envelope bytes");
        expect(fs.readFileSync(firstChange.absolute)).toEqual(damaged);
      } finally {
        fs.writeFileSync(firstChange.absolute, firstChange.bytes);
        fs.writeFileSync(lastChange.absolute, lastChange.bytes);
      }
      expect(e4Data(await readLatest(), "restored original records remain effective")).toEqual(savedIdentity);
      expectManagedUnchanged(root, beforeHistoryReads);
      const changed = [e3IMPL_ROOT, e3IMPL_TEST, e3TEST_ROOT];
      const { executeOperation } = await import("../src/api/operations.js");
      expect(await executeOperation(project.cwd, "version.status", { version: version.id })).toMatchObject({
        phase: "tdd-confirm", working: [], staged: [], committed: expect.arrayContaining(changed),
      });
      for (const { scope, target, content } of [
        { scope: implScope, target: e4IMPL_ARTIFACT, content: e4Implementation },
        { scope: testScope, target: e4TEST_ARTIFACT, content: e4TestProgram },
      ]) {
        const delivery = await e4Prepare(project, scope.file);
        expect(delivery.record).toMatchObject({ version, target });
        await e4WriteReceipt(project, delivery, content + "// Materialized from the reconfirmed design.\n");
      }
      const plan = await e4Configure(fixture, {}, e4IMPL_ARTIFACT, version.id);
      const beforeFinal = e4ReadEvents(fixture);
      const final = await e4Confirm(fixture, "confirm the reconciled design with actual TEST runs", version.id);
      e4ExpectFullPass(plan, final.acceptance, parent.acceptance.evidence);
      e4ExpectProcesses(fixture, beforeFinal, plan);
      const afterFinal = e4ReadEvents(fixture);
      const merged = e4Data(await mergeVersion({ ...selection, accepted: true, confirmationToken: final.confirmationToken }),
        "promote the actual effective TDD batch set");
      expect(merged.mergedChunks.filter((id) => id.startsWith("[TDD]-"))).toEqual([...changed].sort());
      expect(e4ReadEvents(fixture)).toEqual(afterFinal);
      const promoted = await snapshot(baselineRef);
      for (const id of changed) {
        expect(chunk(promoted, id).content).toBe(chunk(current, id).content);
        expect(chunk(promoted, id).source.sha256).toBe(chunk(current, id).source.sha256);
        expect(chunk(promoted, id).content).not.toBe(chunk(baseline, id).content);
      }
      expect(chunk(promoted, e3IMPL_ROOT).content).toContain(finalDetail);
      expect(chunk(promoted, e3IMPL_ROOT).content).not.toContain(oldDetail);
      expect(Buffer.from(chunk(promoted, e3TEST_TEST).content, "utf8"))
        .toEqual(Buffer.from(chunk(baseline, e3TEST_TEST).content, "utf8"));
      expect(chunk(promoted, e3TEST_TEST).source.sha256).toBe(chunk(baseline, e3TEST_TEST).source.sha256);
    });
  });
});
