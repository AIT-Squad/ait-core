// [TDD]-version_final:TEST — 终审事实和确认绑定。
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type ProjectRoot } from "../src/foundation/root.js";
import { commitWriteSet } from "../src/foundation/io.js";
import {
  loadModel,
  decodeRecord,
} from "../src/foundation/yaml.js";
import {
  encodeIndexedGraph,
  VersionMetaSchema,
  type ArtifactOriginals,
  type Specs,
  type VersionMeta,
} from "../src/doc-model/schemas.js";
import type * as Protocol from "../src/protocol/types.js";
import {
  applyLayerDecision,
  confirmLayer,
  reviewLayer,
  reopenLayer,
} from "../src/new-model/model-manager.js";
import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import { prepareGeneration, completeGeneration } from "../src/versioning/generation.js";
import { executeRevert } from "../src/versioning/recovery.js";
import {
  openVersion,
  readVersionChangeSource,
  confirmVersion,
  readFinalConfirmation,
  readMergedGenerationEvidence,
  saveFinalConfirmation,
  readLayerOrigin as readLayerLifecycleState,
  readLayerConfirmations,
  readLayerWorkingState,
  withLayerSourceReads,
  planLayerWorkingState,
  prepareFinalConfirmation,
  type FinalConfirmationRecord,
} from "../src/versioning/version-manager.js";
import { mergeVersion } from "../src/versioning/merge-engine.js";
import * as E4Acceptance from "../src/evidence/acceptance.js";
import { listRecordPaths, readAcceptanceRound, type Record as EvidenceRecord } from "../src/evidence/registry.js";
import { readMutationSnapshot, readSpecSnapshot } from "../src/specgraph/snapshot.js";
import { initializeProject } from "../src/init/init-manager.js";
import { writeRepositories } from "../src/init/repository-config.js";
import * as E3Project from "../src/init/repository-history.js";
import { readGenerationRecords, readVersionArtifacts, type Delivery } from "../src/orchestration/generation-receipts.js";
import { readArtifactOriginalBytes } from "../src/orchestration/generation-restore.js";
import {
  commitAll as gitCommitAll,
  createLifecycleWorkspace,
  emptyGraph as e3EmptyGraph,
  git,
  gitBuffer as e3GitBytes,
  initializeRepository as initRepo,
  isolatedGitEnvironment,
  node as e3Node,
  writeFile,
  sessionTestProgram,
  type LifecycleWorkspace,
} from "./fixtures/lifecycle.js";

const acceptanceProcess = vi.hoisted(() => ({
  started: undefined as ((args: readonly string[], cwd: string | URL | undefined) => void) | undefined,
}));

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
  const spawn = ((...args: Parameters<typeof original.spawn>) => {
    const child = original.spawn(...args);
    const observe = acceptanceProcess.started;
    const argv = args[1];
    if (observe !== undefined && Array.isArray(argv)) {
      child.once("spawn", () => observe(argv, args[2]?.cwd));
    }
    return child;
  }) as typeof original.spawn;
  return { ...original, default: original, spawn, spawnSync: spawnSyncPatched };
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

type E3MigrationChange = NonNullable<Specs.ChangeSet["migration"]>;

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

const e4Preparation = "fixture-ready";

const e4GraphExecution: Readonly<Record<string, Specs.TestRunExecution>> = {
  unit_generation_impl: { select: "file", prepare: [e4Preparation] },
  module_generation: { select: { group: "module" }, prepare: [e4Preparation] },
  quality_generation_test: { select: { group: "quality" }, after: [{ test: e3FSD_TEST, run: "module_generation" }] },
};

function e4GraphCheck(input: string, assertion: string): string {
  return [
    `const implementation = require(path.join(cwd, ${JSON.stringify(input)}));`,
    "assert.equal(implementation.value, 42);",
    "assert.equal(implementation.sum(2, 3), 5);",
    "assert.throws(() => implementation.sum('2', 3), TypeError);",
    assertion,
  ].join("\n");
}

const e4ModuleTestProgram = sessionTestProgram({
  module_generation: e4GraphCheck(e4IMPL_ARTIFACT,
    "assert.deepEqual([implementation.sum(1, 2), implementation.sum(-3, 3)], [3, 0]);"),
  quality_generation_test: e4GraphCheck(e4IMPL_ARTIFACT, "assert.equal(typeof implementation.sum, 'function');"),
}, { module_generation: "module", quality_generation_test: "quality" })
  // Keep the existing controlled failure code in the real per-run report.
  .replace("status: 'failed', exitCode: 23,", "status: 'failed', exitCode: 7,");

const e4UnitTestProgram = sessionTestProgram({
  unit_generation_impl: e4GraphCheck(e4IMPL_ARTIFACT, "assert.equal(implementation.sum(10, -10), 0);"),
});

function e4GraphRunner() {
  return {
    protocol: "ait-test-runner/1" as const,
    file: ["node", "{file}", "{runId}"],
    group: ["node", "{file}", "{runId}", "{group}"],
    list: ["node", "{file}", "--list-groups"],
    session: ["node", "{file}", "--session"],
    prepare: { [e4Preparation]: ["node", "-e", "process.exit(0)"] },
    timeoutMs: 10_000,
  };
}

function e4Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error("E4 " + label + ": " + result.code + ": " + result.error + "\n" + JSON.stringify(result.details));
  return result.data;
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

async function e4Run(fixture: E4Fixture, plan: E4Acceptance.Plan): Promise<E4Acceptance.Outcome> {
  const outcome = e4Data(await E4Acceptance.executeAcceptance({ project: fixture.project, plan,
    purpose: "acceptance.run" }), "independent actual runs");
  expect(outcome.ran).toBe(true);
  expect(outcome.evidence.map((entry) => entry.runId).sort()).toEqual(plan.runs.map((entry) => entry.id).sort());
  expect(new Set(outcome.evidence.map((entry) => entry.id)).size).toBe(plan.runs.length);
  expect(outcome.evidence.every((entry) => entry.logRef === null)).toBe(true);
  return outcome;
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

async function e4ReviewUnchangedLayer(fixture: E4Fixture, version: string, layer: Protocol.Layer,
  reviewer: typeof e3ReviewSubmission = e3ReviewSubmission): Promise<void> {
  const snapshot = e4Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: version } }), "second round " + layer + " source");
  for (const document of snapshot.semantic.documents.filter((entry) =>
    entry.file.startsWith(layer + "/")).sort((a, b) => a.file.localeCompare(b.file))) {
    const scope: Parameters<typeof reviewLayer>[0]["scope"] = layer === "prd"
      ? { kind: "prd", file: document.file } : layer === "fsd"
        ? { kind: "fsd", file: document.file, parent: e3PRD_ROOT }
        : { kind: "tdd", file: document.file, parent: document.file === e3TEST_FILE ? e3FSD_TEST : e3FSD_RESP };
    await e4ReviewApply(fixture.project, layer, scope, {
      decisions: [], graph: e3EmptyGraph(),
    });
  }
  if (layer === "fsd") {
    const current = e4Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: version } }), "second FSD review snapshot");
    const records = e4Data(await readInterfaceReviewRecords({ project: fixture.project, version }), "second review records");
    const context = e4Data(buildInterfaceReviewContext({ snapshot: current.semantic, existing: records.records }), "second actual review context");
    e4Data(await confirmLayer({ project: fixture.project, layer, review: reviewer(context) }), "second FSD confirm");
  } else {
    const before = layer === "tdd" ? e4Data(await readMutationSnapshot({ project: fixture.project,
      version: { kind: "version", id: version } }), "normal reuse before real TDD confirm") : null;
    const historyPath = path.join(fixture.project.metaRoot, "spec-history", version + ".json");
    const historyBytes = before !== null && fs.existsSync(historyPath) ? fs.readFileSync(historyPath) : null;
    e4Data(await confirmLayer({ project: fixture.project, layer }), "second " + layer + " confirm");
    if (before !== null) {
      const after = e4Data(await readMutationSnapshot({ project: fixture.project,
        version: { kind: "version", id: version } }), "normal reuse after real TDD confirm");
      expect(after.semantic).toEqual(before.semantic);
      expect(after.history).toEqual(before.history);
      if (historyBytes === null) expect(fs.existsSync(historyPath)).toBe(false);
      else expect(fs.readFileSync(historyPath)).toEqual(historyBytes);
      if (before.semantic.migration === undefined) expect(after.semantic.migration).toBeUndefined();
      else expect(after.semantic.migration).toEqual(before.semantic.migration);
    }
  }
}

async function e4Confirm(fixture: E4Fixture, _label = "confirm", version = e3VERSION) {
  return e4Data(await confirmVersion({ project: fixture.project, version, accepted: true }), "final confirm");
}

async function e4ExpectFreshBaselineRound(project: Protocol.ProjectContext, version: string,
  expected: Specs.MutationSnapshot): Promise<void> {
  const current = e4Data(await readMutationSnapshot({ project, version: { kind: "version", id: version } }), "fresh complete round");
  expect(current.history).toBeNull();
  expect(current.semantic.version).toEqual({ kind: "version", id: version });
  expect(e2ReadMeta(project, version)).toMatchObject({ projection: "indexed/1", storage_format: "delta/1" });
  expect(fs.existsSync(path.join(project.metaRoot, "chunks-index-" + version + ".yaml"))).toBe(false);
  expect(fs.existsSync(path.join(project.metaRoot, "specgraph-" + version + ".yaml"))).toBe(false);
  const workspace = path.join(path.dirname(project.docsRoot), "versions", version);
  expect([...treeDigest(workspace).keys()].filter((file) => file !== "state.md" && file.endsWith(".md"))).toEqual([]);
  expect(e4Data(await readVersionArtifacts({ project, version }), "opening has no artifact originals").entries).toEqual([]);
  const effective = e4Data(await readMutationSnapshot({ project, version: { kind: "version", id: version },
    scope: { files: [], ids: [] } }), "inherited index without text");
  expect(effective.documents).toEqual([]);
  expect(effective.index.documents).toEqual(expected.semantic.documents.map(({ file, sha256 }) => ({ file, sha256 })));
  expect(effective.graph.edges).toEqual(expected.semantic.edges);
  const documentFacts = (snapshot: Specs.Snapshot) => snapshot.documents.map(({ version: _version, ...document }) => document);
  const chunkFacts = (snapshot: Specs.Snapshot) => snapshot.chunks.map(({ source, ...chunk }) => ({ ...chunk,
    source: { file: source.file, chunk: source.chunk, sha256: source.sha256 } }));
  expect(documentFacts(current.semantic)).toEqual(documentFacts(expected.semantic));
  expect(chunkFacts(current.semantic)).toEqual(chunkFacts(expected.semantic));
  for (const field of ["edges", "artifacts", "testCoverage", "interfaceExports", "dependencyUses"] as const)
    expect(current.semantic[field]).toEqual(expected.semantic[field]);
  expect(current.semantic.retiring).toEqual([]);
  expect(current.semantic.continuation).toBeUndefined();
  expect(current.semantic.migration).toBeUndefined();
  const capture = e4Data(await readLayerWorkingState({ project, version }), "fresh current facts");
  if (capture === null) throw new Error("New round unexpectedly used the historical inline lifecycle");
  expect(capture.state).toMatchObject({ schema: "ait-layer-current/1", version,
    epochs: { prd: 0, fsd: 0, tdd: 0 }, originalRequest: null,
    semanticRevision: current.semantic.revision, historyLength: 0, historyHead: null, pending: [], acceptedFiles: [] });
  const base = e4Data(await readLayerLifecycleState({ project, version }), "fresh fixed source");
  expect(base.state.base).toEqual({ semantic: current.semantic, revision: current.revision });
  expect(base.before).toEqual(Buffer.from(capture.before));
  const inheritedDocuments = current.storage.entries.flatMap((entry) =>
    entry.key.role === "document" && entry.state === "loaded" ? [{ file: entry.key.file,
      sha256: entry.sha256, bytes: Buffer.from(entry.bytes) }] : []);
  expect(inheritedDocuments.sort((left, right) => (left.file ?? "").localeCompare(right.file ?? "")))
    .toEqual(expected.semantic.documents.map(({ file, sha256, content }) => ({
      file, sha256, bytes: Buffer.from(content, "utf8"),
    })).sort((left, right) => left.file.localeCompare(right.file)));
  expect(capture.state.base.revision).toBe(current.revision);
  expect(capture.state.base.path).toBe("project-docs/.meta/versions/" + version + ".yaml");
  expect(capture.state.base.sha256).toBe(current.semantic.revision);
  expect(current.storage.entries.filter(entry => entry.key.role === "document" &&
    entry.key.version?.kind === "version" && entry.key.version.id === version)).toEqual([]);
  expect(fs.existsSync(path.join(project.metaRoot, "spec-lifecycle", version + ".base.json"))).toBe(false);
}

async function e4ExpectArtifactOriginal(
  project: Protocol.ProjectContext,
  originals: ArtifactOriginals,
  expected: Pick<ArtifactOriginals["entries"][number], "target" | "owner" | "tdd" | "ownerFile"> & {
    bytes: Buffer; mode: number; commit: string | null;
  },
): Promise<void> {
  const { target, owner, tdd, ownerFile, bytes, mode, commit } = expected;
  const entries = originals.entries.filter((entry) => entry.target === target);
  expect(entries, target).toHaveLength(1);
  const [original] = entries;
  if (original === undefined || original.state === "absent" || commit === null) {
    throw new Error("Expected the saved original and its opening code commit for " + target);
  }
  expect(original).toMatchObject({ owner, sha256: e3Sha256(bytes), mode });
  expect(original.tdd).toBe(tdd);
  expect(original.ownerFile ?? original.tdd).toBe(ownerFile ?? tdd);
  expect(e2ReadMeta(project, originals.version).code_base).toBe(commit);

  const tree = e3GitBytes(project.cwd, ["ls-tree", "--full-tree", "-z", commit, "--", target]);
  const match = /^(100644|100755) blob ([0-9a-f]+)\t([^\0]+)\0$/u.exec(tree.toString("utf8"));
  const [, fileMode, blob, treePath] = match ?? [];
  if (blob === undefined) throw new Error("Expected one ordinary Git tree entry for " + target);
  const executable = (mode & 0o100) !== 0;
  expect(treePath).toBe(target);
  expect(fileMode).toBe(executable ? "100755" : "100644");
  expect(e3GitBytes(project.cwd, ["cat-file", "blob", blob])).toEqual(bytes);

  const bytesFile = "originals/" + e3Sha256(target) + ".bin";
  const storedBytesPath = path.join(project.metaRoot, "generation", originals.version, bytesFile);
  if (original.state === "git") {
    expect(original).toMatchObject({ commit, blob, executable, representation: "raw" });
    expect(fs.existsSync(storedBytesPath)).toBe(false);
  } else {
    expect(original.bytesFile).toBe(bytesFile);
    expect(fs.readFileSync(storedBytesPath)).toEqual(bytes);
  }
  const restored = e4Data(await readArtifactOriginalBytes(project, originals.version, original), "resolve original bytes for " + target);
  expect(Buffer.from(restored)).toEqual(bytes);
}

async function e4DirectTestDesign(project: Protocol.ProjectContext, version: Extract<Protocol.VersionRef, { kind: "version" }>,
  implementationTarget: string, unitTarget: string, options: {
    moduleTarget?: string;
    execution?: Readonly<Record<string, Specs.TestRunExecution>>;
    migration?: Record<"fsd" | "tdd", E3MigrationChange>;
  } = {}): Promise<void> {
  const { moduleTarget = e4TEST_ARTIFACT, execution, migration } = options;
  const requiredRun = (id: string): Specs.TestCoverage["requiredRuns"][number] => ({ id, scenario: null,
    ...(execution?.[id] === undefined ? {} : { execution: execution[id] }) });
  const fsd = e3FsdChanges();
  const coverage: Specs.TestCoverage = { test: e3FSD_TEST, kind: "module", subjects: [e3FSD_RESP],
    testTdds: [], childTests: [], unitTargets: [], requiredRuns: [requiredRun("module_generation"), requiredRun("quality_generation_test")] };
  fsd.graph.add = [{ src: e3PRD_ROOT, dst: e3FSD_ROOT, rel: "derives" }];
  fsd.graph.artifactBindings.set = [{ owner: e3FSD_TEST, target: moduleTarget }];
  fsd.graph.testCoverage.set = [coverage];
  for (const decision of fsd.decisions) if (decision.action === "add" && decision.id === e3FSD_TEST) {
    decision.content = decision.content.replace("### 对外接口",
      "```yaml\ntarget_file: " + moduleTarget + "\n```\n\n### 对外接口");
  }
  if (migration !== undefined) fsd.migration = migration.fsd;
  await e4ReviewApply(project, "fsd", { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT }, fsd);
  const fsdSource = e4Data(await readMutationSnapshot({ project, version }), "actual direct FSD design");
  const review = e4Data(buildInterfaceReviewContext({ snapshot: fsdSource.semantic, existing: [] }), "review the FSD design");
  e4Data(await confirmLayer({ project, layer: "fsd", review: e3ReviewSubmission(review) }), "confirm the FSD");

  const tdd = e3ImplementationTddBirth();
  for (const decision of tdd.decisions) if (decision.action === "add" && decision.id === e3IMPL_ROOT) {
    decision.content = decision.content.replace(e3IMPL_ARTIFACT, implementationTarget);
  }
  tdd.graph.artifactBindings.set = [{ owner: e3IMPL_ROOT, target: implementationTarget }, { owner: e3IMPL_TEST, target: unitTarget }];
  tdd.graph.testCoverage.set = [
    { test: e3IMPL_TEST, kind: "unit", subjects: [e3IMPL_ROOT], testTdds: [], childTests: [], unitTargets: [],
      requiredRuns: [requiredRun("unit_generation_impl")] },
    { ...coverage, unitTargets: [e3IMPL_TEST] },
  ];
  for (const decision of tdd.decisions) if (decision.action === "add" && decision.id === e3IMPL_TEST) {
    decision.content = decision.content.replace(e3IMPL_ARTIFACT, unitTarget);
  }
  if (migration !== undefined) tdd.migration = migration.tdd;
  await e4ReviewApply(project, "tdd", { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP }, tdd);
}

const e4MutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;

async function e4ObserveTestSelection<T>(project: Protocol.ProjectContext, commands: ReadonlyMap<string, string>,
  action: () => Promise<T>, firstRun?: string, evidenceScope?: {
    required: readonly string[]; excluded: readonly string[];
  }, expectedSessionStarts?: number): Promise<T> {
  const markdownBeforeTest: string[] = [];
  const openedEvidence = new Set<string>();
  let launched: string | undefined;
  let sessionStarts = 0;
  const observeFile = (file: unknown): void => {
    const filename = file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString("utf8") : file;
    if (typeof filename !== "string") return;
    const projectFile = path.relative(project.cwd, filename).split(path.sep).join("/");
    if (evidenceScope !== undefined && projectFile.startsWith("project-docs/.meta/evidence/")) openedEvidence.add(projectFile);
    if (launched !== undefined) return;
    const relative = path.relative(path.dirname(project.docsRoot), filename).split(path.sep).join("/");
    if (/^(?:(?:docs|versions\/v\d+\.\d+)\/(?:prd|fsd|tdd)\/|\.meta\/spec-lifecycle\/v\d+\.\d+\/documents\/).+\.md$/iu.test(relative)) {
      markdownBeforeTest.push(relative);
    }
  };
  const { readFileSync, openSync } = e4MutableFs;
  const { readFile, open } = e4MutableFs.promises;
  const syncReads = vi.spyOn(e4MutableFs, "readFileSync").mockImplementation((...args) => {
    observeFile(args[0]);
    return readFileSync(...args);
  });
  const syncOpens = vi.spyOn(e4MutableFs, "openSync").mockImplementation((...args) => {
    observeFile(args[0]);
    return openSync(...args);
  });
  const reads = vi.spyOn(e4MutableFs.promises, "readFile").mockImplementation((...args) => {
    observeFile(args[0]);
    return readFile(...args);
  });
  const opens = vi.spyOn(e4MutableFs.promises, "open").mockImplementation((...args) => {
    observeFile(args[0]);
    return open(...args);
  });
  syncBuiltinESMExports();
  acceptanceProcess.started = (args, cwd) => {
    if (cwd !== project.cwd) return;
    for (const arg of args) {
      const unquoted = arg.startsWith('"') && arg.endsWith('"') ? arg.slice(1, -1) : arg;
      if (unquoted === "--session") sessionStarts++;
      launched ??= commands.get(unquoted);
    }
  };
  try {
    const result = await action();
    expect(launched, "first actual TEST process").toBe(firstRun);
    if (expectedSessionStarts !== undefined) expect(sessionStarts, "shared TEST tool starts").toBe(expectedSessionStarts);
    expect(markdownBeforeTest, "specification Markdown opened before that process started").toEqual([]);
    if (evidenceScope !== undefined) {
      expect([...openedEvidence], "required acceptance record reads").toEqual(expect.arrayContaining([...evidenceScope.required]));
      expect(evidenceScope.excluded.filter(file => openedEvidence.has(file)), "unrelated TEST records opened").toEqual([]);
    }
    return result;
  } finally {
    acceptanceProcess.started = undefined;
    opens.mockRestore();
    reads.mockRestore();
    syncOpens.mockRestore();
    syncReads.mockRestore();
    syncBuiltinESMExports();
  }
}

type E4AcceptancePointer = { recordId: string; payloadHash: string };

type E4PrerequisitePointer = E4AcceptancePointer & { runId: string };

function e4RecordPointer(record: EvidenceRecord): E4AcceptancePointer {
  expect(record.payloadHash).toBe(e3Sha256(record.payload));
  return { recordId: record.id, payloadHash: record.payloadHash };
}

function e4RoundBinding(plan: E4Acceptance.Plan, records: readonly EvidenceRecord[]): EvidenceRecord {
  const bindings = records.filter(record => JSON.parse(Buffer.from(record.payload).toString("utf8")).schema === "ait-acceptance-round/1");
  expect(bindings).toHaveLength(1);
  const binding = bindings[0]!;
  const artifacts = plan.sources.artifacts;
  const codeFingerprint = e3Sha256(JSON.stringify([...artifacts].sort((a, b) => a.path.localeCompare(b.path))
    .map(({ path, sha256 }) => ({ path, sha256 }))));
  expect(JSON.parse(Buffer.from(binding.payload).toString("utf8"))).toEqual({
    schema: "ait-acceptance-round/1", roundId: binding.id, purpose: "version.confirm", codeFingerprint,
    planId: plan.id, planFingerprint: plan.fingerprint, sourceRevision: plan.sourceRevision,
    configurationFingerprint: plan.sources.configurationFingerprint, artifacts,
  });
  expect(binding.version).toBe(plan.version);
  expect(binding.manifest.sources.map(({ id, sha256 }) => ({ id, sha256 }))).toEqual(expect.arrayContaining([
    { id: "acceptance-round-binding", sha256: binding.payloadHash },
    { id: "acceptance-round:version.confirm:" + binding.id, sha256: codeFingerprint },
  ]));
  expect(binding.manifest.sources).toHaveLength(2);
  return binding;
}

function e4RoundPreparation(records: readonly EvidenceRecord[], binding: EvidenceRecord): EvidenceRecord {
  const preparations = records.filter(({ payload }) => JSON.parse(Buffer.from(payload).toString("utf8")).schema === "ait-acceptance-preparation/1");
  expect(preparations).toHaveLength(1);
  const preparation = preparations[0]!;
  expect(JSON.parse(Buffer.from(preparation.payload).toString("utf8"))).toMatchObject({
    name: e4Preparation, roundBinding: e4RecordPointer(binding), status: "passed", exitCode: 0, signal: null, reason: null,
    startedAt: expect.any(String), finishedAt: preparation.recordedAt,
  });
  return preparation;
}

function e4ExpectDirectExecutions(plan: E4Acceptance.Plan, records: readonly EvidenceRecord[], binding: EvidenceRecord,
  evidence: readonly E4Acceptance.Evidence[], prepared?: EvidenceRecord): void {
  const byId = new Map(records.map(record => [record.id, record]));
  const byRun = new Map(evidence.map(item => [item.runId, item]));
  for (const item of evidence) {
    const stored = byId.get(item.id);
    const run = plan.runs.find(({ id }) => id === item.runId);
    const row = plan.after.find(({ run }) => run === item.runId);
    if (stored === undefined || run === undefined || row === undefined) throw new Error("Missing current TEST record " + item.runId);
    const prerequisites = row.prerequisites.map((runId): E4PrerequisitePointer => {
      const result = byRun.get(runId);
      const prior = result === undefined ? undefined : byId.get(result.id);
      if (prior === undefined) throw new Error("Missing actual prerequisite " + runId);
      return { runId, ...e4RecordPointer(prior) };
    });
    const preparationNames = plan.targets.find(({ id }) => id === item.target)?.requiredRuns
      .find(({ id }) => id === item.runId)?.execution?.prepare ?? [];
    const preparations = prepared === undefined || item.startedAt === null ? [] :
      preparationNames.map(name => ({ name, ...e4RecordPointer(prepared) }));
    if (prepared !== undefined && preparations.length > 0) {
      const { finishedAt } = JSON.parse(Buffer.from(prepared.payload).toString("utf8")) as { finishedAt: string };
      expect(Date.parse(item.startedAt!)).toBeGreaterThanOrEqual(Date.parse(finishedAt));
    }
    expect(stored.version).toBe(plan.version);
    e4RecordPointer(stored);
    expect(JSON.parse(Buffer.from(stored.payload).toString("utf8"))).toEqual({
      schema: "ait-acceptance-result/1", evidence: item, command: run.command,
      materialFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/), roundBinding: e4RecordPointer(binding), prerequisites,
      ...(preparations.length === 0 ? {} : { preparations }),
    });
    expect(stored.manifest.sources.map(({ id }) => id).sort()).toEqual([
      "acceptance-closure:" + item.runId, "acceptance-command:" + item.runId, "acceptance-configuration",
      "acceptance-material:" + item.runId, "acceptance-round:version.confirm:" + binding.id, "acceptance-run:" + item.runId,
      ...(prepared === undefined ? [] : ["acceptance-graph-runner"]),
    ].sort());
    if (item.status === "passed") for (const { runId } of prerequisites) {
      const prior = byRun.get(runId)!;
      expect(prior.status).toBe("passed");
      expect(Date.parse(item.startedAt!)).toBeGreaterThanOrEqual(Date.parse(prior.finishedAt!));
    }
  }
}

describe("unit_version_final", () => {
  it("uses the /2 index for final gates, the first run, same-round retry, and merged host handoff", { timeout: 300_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const { context: project } = e4Data(await initializeProject({ cwd: base, name: "indexed_final_confirmation",
        entrypoint: versioningEntrypoint() }), "initialize the direct TEST project");
      const root = { cwd: base, root: path.dirname(project.docsRoot), docs: project.docsRoot, meta: project.metaRoot };
      fs.writeFileSync(path.join(base, ".gitignore"), "project-docs/\nrun-events.jsonl\nrun-finishes.jsonl\nfail-*\n");
      initRepo(base);
      gitCommitAll(base, "direct TEST host before generation");
      fs.appendFileSync(path.join(root.root, ".gitignore"), ".meta/acceptance/**/plan.local.json\n");
      writeRepositories(base, { hostUrl: ".", docsUrl: "project-docs", hostBranch: "main", docsBranch: "main" });
      gitCommitAll(root.root, "record direct TEST fixture repositories");
      const baseline = e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "real /2 baseline");
      const fixture: E4Fixture = { base, project, root, baseline, startBytes: Buffer.alloc(0) };
      const version = { kind: "version", id: e3VERSION } as const;
      const selection = { project, version: version.id };
      const request = { ...selection, accepted: true as const };
      const open = e4Data(await openVersion(selection), "open a normal /2 version");
      expect(open).toMatchObject({ basedOn: null, phase: "empty" });
      await e4ExpectFreshBaselineRound(project, version.id, baseline);
      const unitTarget = "tests/e4_engine.unit.test.cjs";
      const runs = [
        { id: "unit_generation_impl", testChunkId: e3IMPL_TEST, file: unitTarget },
        { id: "module_generation", testChunkId: e3FSD_TEST, file: e4TEST_ARTIFACT },
        { id: "quality_generation_test", testChunkId: e3FSD_TEST, file: e4TEST_ARTIFACT },
      ];
      const commands = new Map(runs.map(({ id }) => [id, id]));
      commands.set("--session", "module_generation");
      const planFile = path.join(project.metaRoot, "acceptance", version.id, "plan.local.json");
      const observe = <T>(action: () => Promise<T>, firstRun?: string,
        evidenceScope?: Parameters<typeof e4ObserveTestSelection>[4]) => e4ObserveTestSelection(project, commands, action, firstRun, evidenceScope, firstRun === undefined ? 0 : 1);
      const refused = async (code: Protocol.ErrorCode): Promise<Protocol.Failure> => {
        const before = managedSnapshot(root);
        const failure = e4Failure(await observe(() => confirmVersion(request)), code);
        expect(failure.details?.effect).toBe("none");
        expectManagedUnchanged(root, before);
        expect(e4ReadEvents(fixture)).toEqual([]);
        return failure;
      };

      await e4ReviewApply(project, "prd", { kind: "prd", file: e3PRD_FILE }, e3PrdChanges());
      e4Data(await confirmLayer({ project, layer: "prd" }), "confirm governing PRD");
      await e4DirectTestDesign(project, version, e4IMPL_ARTIFACT, unitTarget, { execution: e4GraphExecution });
      await refused("PHASE_NOT_OPEN");
      expect(e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm direct TEST design").phase).toBe("tdd-confirm");
      const confirmedState = e4Data(await readLayerWorkingState(selection), "saved confirmed layer state");
      if (confirmedState === null) throw new Error("Expected a real current layer record");
      const pending: Protocol.Issue = { code: "IMPACT_PENDING", severity: "warning", field: "impact", chunk: e3IMPL_ROOT,
        file: e3IMPL_FILE, message: "Affected specification " + e3IMPL_ROOT + " requires an explicit downstream decision." };
      // A negative fixture checks an unresolved impact in otherwise authentic confirmed storage.
      // Normal layer confirmation refuses to persist this combination.
      const pendingChange = e4Data(planLayerWorkingState({ project, capture: confirmedState,
        state: { ...confirmedState.state, pending: [...confirmedState.state.pending, pending] } }), "prepare pending-gate input");
      expect(pendingChange.changes).toHaveLength(1);
      const pendingFile = path.join(base, pendingChange.changes[0]!.path);
      e4Data(await commitWriteSet({ writeSet: pendingChange }), "store pending-gate input");
      try {
        expect((await refused("IMPACT_UNRESOLVED")).details?.issues).toContainEqual(pending);
      } finally {
        fs.writeFileSync(pendingFile, confirmedState.before);
      }
      const design = confirmedState.state.acceptedFiles.find(({ file }) => file === e3IMPL_FILE);
      if (design === undefined) throw new Error("The confirmed TDD did not retain its actual design source");
      const designPath = path.join(base, design.source.path);
      const designBytes = fs.readFileSync(designPath);
      expect(e3Sha256(designBytes)).toBe(design.source.sha256);
      fs.appendFileSync(designPath, "\n");
      try {
        await refused("SOURCE_INVALID");
      } finally {
        fs.writeFileSync(designPath, designBytes);
      }

      const { executeOperation } = await import("../src/api/operations.js");
      const requiredRuns = runs.map(({ id, testChunkId, file }) => ({ id, test_chunk: testChunkId, scenario_chunk: null,
        file, execution: e4GraphExecution[id] }));
      const configured = await observe(() => executeOperation(base, "acceptance.set", { runner: e4GraphRunner() }));
      expect(configured).toMatchObject({ command: null, layered: { required_runs: expect.arrayContaining(requiredRuns),
        evidence: [], complete: false } });
      expect(fs.existsSync(planFile)).toBe(false);

      for (const { owner, file, content } of [
        { owner: e3IMPL_ROOT, file: e4IMPL_ARTIFACT, content: e4Implementation },
        { owner: e3IMPL_TEST, file: unitTarget, content: e4UnitTestProgram },
        { owner: e3FSD_TEST, file: e4TEST_ARTIFACT, content: e4ModuleTestProgram },
      ]) {
        const result = e4Data(await prepareGeneration({ project, owner }), "prepare the directly owned artifact " + file);
        if (result.mode !== "prepare") throw new Error("Expected a genuine delivery for " + owner);
        expect(result.delivery.record).toMatchObject({ owner, target: file, version });
        if (owner === e3FSD_TEST) {
          writeFile(base, file, content);
          await refused("GENERATION_INVALID");
        }
        const receipt = await e4WriteReceipt(project, result.delivery, content);
        expect(receipt).toMatchObject({ owner, target: file, deliveryId: result.delivery.record.id, artifactSha256: e3Sha256(content) });
      }
      const implementation = path.join(base, e4IMPL_ARTIFACT);
      fs.appendFileSync(implementation, "// bytes outside their receipt\n");
      try {
        await refused("GENERATION_INVALID");
      } finally {
        fs.writeFileSync(implementation, e4Implementation);
      }
      expect(e4Data(await readFinalConfirmation(selection), "no early final record")).toBeNull();
      const plan = e4Data(await E4Acceptance.readAcceptanceConfiguration({ project }), "effective graph TEST plan").plan;
      if (plan === null) throw new Error("The graph plan is missing");
      expect(plan.runs.map(({ id, target, targetFile, testTdd }) => ({ id, target, targetFile, testTdd })))
        .toEqual(expect.arrayContaining([
          { id: "unit_generation_impl", target: e3IMPL_TEST, targetFile: unitTarget, testTdd: undefined },
          { id: "module_generation", target: e3FSD_TEST, targetFile: e4TEST_ARTIFACT, testTdd: undefined },
          { id: "quality_generation_test", target: e3FSD_TEST, targetFile: e4TEST_ARTIFACT, testTdd: undefined },
        ]));
      expect(plan.runs).toHaveLength(runs.length);
      expect(plan.after).toEqual(expect.arrayContaining([
        { run: "unit_generation_impl", prerequisites: [] },
        { run: "module_generation", prerequisites: ["unit_generation_impl"] },
        { run: "quality_generation_test", prerequisites: expect.arrayContaining(["module_generation", "unit_generation_impl"]) },
      ]));
      const indexed = e4Data(await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }), "active /2 index");
      const full = e4Data(await readMutationSnapshot({ project, version }), "active complete /2 view");
      expect(indexed).toMatchObject({ projection: "indexed/1", graph: { graphSchema: "ait-specgraph/2" }, documents: [],
        revision: full.semantic.revision, mutationRevision: full.revision, storageFingerprint: full.storage.fingerprint });
      expect(plan.sourceRevision).toBe(indexed.revision);

      const beforeIndependent = e4ReadEvents(fixture);
      const independent = await e4Run(fixture, plan);
      e4ExpectFullPass(plan, independent);
      e4ExpectProcesses(fixture, beforeIndependent, plan);
      const independentPaths = e4Data(await listRecordPaths({ ...selection, kind: "acceptance" }), "independent acceptance paths")
        .filter(file => file.includes("/records/"));
      expect(independentPaths).toHaveLength(plan.runs.length + 2);
      const beforeFinal = e4ReadEvents(fixture);
      const failureFlag = path.join(base, "fail-module_generation");
      fs.writeFileSync(failureFlag, "fail this actual module run\n");
      await observe(() => expect(executeOperation(base, "version.confirm", { version: version.id })).rejects.toMatchObject({
        code: "ACCEPTANCE_FAILED", details: { effect: "partial" },
      }), "unit_generation_impl", { required: [], excluded: independentPaths });
      const firstEvents = e4ReadEvents(fixture);
      e4ExpectProcesses(fixture, beforeFinal, plan, ["unit_generation_impl", "module_generation"]);
      const firstRecords = e4Data(await E4Acceptance.readAcceptanceRecords(selection), "actual aborted direct TEST round");
      const independentIds = new Set(independent.evidence.map(({ id }) => id));
      const failed = firstRecords.evidence.filter(({ id }) => !independentIds.has(id));
      expect(failed).toHaveLength(runs.length);
      const retained = failed.find(({ runId }) => runId === "unit_generation_impl");
      expect(retained).toMatchObject({ status: "passed", exitCode: 0, startedAt: expect.any(String), finishedAt: expect.any(String) });
      expect(failed).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: "module_generation", status: "failed", exitCode: 7, startedAt: expect.any(String), finishedAt: expect.any(String) }),
        expect.objectContaining({ runId: "quality_generation_test", status: "not-run", exitCode: null, startedAt: null, finishedAt: null,
          reason: expect.stringContaining("prerequisite") }),
      ]));
      const firstRound = e4Data(await readAcceptanceRound({ ...selection, purpose: "version.confirm" }), "actual failed confirmation round");
      expect(firstRound.records).toHaveLength(plan.runs.length + 2);
      const binding = e4RoundBinding(plan, firstRound.records);
      const firstPreparation = e4RoundPreparation(firstRound.records, binding);
      e4ExpectDirectExecutions(plan, firstRound.records, binding, failed, firstPreparation);
      const firstRoundPaths = e4Data(await listRecordPaths({ ...selection, kind: "acceptance" }), "first confirmation ledger paths")
        .filter(file => file.includes("/records/") && !independentPaths.includes(file));
      expect(firstRoundPaths).toHaveLength(plan.runs.length + 2);
      expect(e4Data(await readFinalConfirmation(selection), "failed round leaves no confirmation")).toBeNull();
      const unconfirmed = e4Data(await observe(() => prepareFinalConfirmation(request)),
        "read the preflight after a failed round with no formal confirmation");
      expect(unconfirmed).toMatchObject({ revoked: false, confirmedEvidenceIds: [] });
      expect(e4ReadEvents(fixture)).toEqual(firstEvents);
      expect(e2ReadMeta(project)).toMatchObject({ phase: "tdd-confirm", code_result: null });
      const hostBeforeRetry = git(base, ["rev-parse", "HEAD"]);
      fs.rmSync(failureFlag);

      const scope = { required: firstRoundPaths, excluded: independentPaths };
      const echoed = await observe(() => executeOperation(base, "version.confirm", { version: version.id }), "module_generation", scope);
      const saved = e4Data(await observe(() => readFinalConfirmation(selection), undefined, scope), "saved final /2 confirmation");
      if (saved === null) throw new Error("The completed TEST round did not save its result");
      e4ExpectFullPass(plan, saved.result.acceptance, [...independent.evidence, ...failed.filter(({ status }) => status !== "passed")]);
      e4ExpectProcesses(fixture, firstEvents, plan, ["module_generation", "quality_generation_test"]);
      expect(saved.result.acceptance.evidence.find(({ runId }) => runId === "unit_generation_impl")).toEqual(retained);
      const completedRound = e4Data(await readAcceptanceRound({ ...selection, purpose: "version.confirm" }), "completed confirmation round");
      expect(completedRound.records).toHaveLength(firstRound.records.length + 2);
      const completedBinding = e4RoundBinding(plan, completedRound.records);
      expect(completedBinding).toEqual(binding);
      for (const recorded of firstRound.records) expect(completedRound.records.find(({ id }) => id === recorded.id)).toEqual(recorded);
      expect(e4RoundPreparation(completedRound.records, completedBinding)).toEqual(firstPreparation);
      e4ExpectDirectExecutions(plan, completedRound.records, completedBinding, saved.result.acceptance.evidence, firstPreparation);

      // Vary the observed ordering of real attempts without changing the saved confirmation or the on-disk ledger.
      const moduleRun = "module_generation";
      const successfulModule = saved.result.acceptance.evidence.find(({ runId }) => runId === moduleRun);
      const selectedModule = completedRound.records.find(({ id }) => id === successfulModule?.id);
      const priorFailure = completedRound.records.find(({ id }) => id === failed.find(({ runId }) => runId === moduleRun)?.id);
      const standaloneModule = firstRecords.ledger.records.find(({ id }) => id === independent.evidence.find(({ runId }) => runId === moduleRun)?.id);
      if (selectedModule === undefined || priorFailure === undefined || standaloneModule === undefined) {
        throw new Error("Expected actual module attempts from both TEST purposes");
      }
      const time = selectedModule.recordedAt;
      const wholeSecond = time.slice(0, 19) + "Z";
      const equalTime = time.replace(/Z$/, "0Z");
      const laterFraction = time.replace(/Z$/, "1Z");
      const earlyId = "0-module-attempt";
      const lateId = "z-module-attempt";
      const standalonePayload = JSON.parse(Buffer.from(standaloneModule.payload).toString("utf8")) as {
        roundBinding?: { recordId: string };
      };
      const standaloneRoundId = standalonePayload.roundBinding?.recordId;
      if (standaloneRoundId === undefined) throw new Error("Expected the independent acceptance round binding");
      const standaloneRoundRecords = firstRecords.ledger.records.filter((record) => {
        const payload = JSON.parse(Buffer.from(record.payload).toString("utf8")) as {
          roundBinding?: { recordId: string };
        };
        return record.id === standaloneRoundId || payload.roundBinding?.recordId === standaloneRoundId;
      });
      expect(standaloneRoundRecords.map(({ id }) => id)).toEqual(expect.arrayContaining([standaloneModule.id]));
      const readRound = vi.spyOn(await import("../src/evidence/registry.js"), "readAcceptanceRound");
      try {
        for (const { name, source, id, recordedAt, stale } of [
          { name: "whole second", source: priorFailure, id: earlyId, recordedAt: wholeSecond, stale: false },
          { name: "later nonzero fraction", source: priorFailure, id: earlyId, recordedAt: laterFraction, stale: true },
          { name: "equal instant and earlier ID", source: priorFailure, id: earlyId, recordedAt: equalTime, stale: false },
          { name: "equal instant and later ID", source: priorFailure, id: lateId, recordedAt: equalTime, stale: true },
          { name: "later independent acceptance", source: standaloneModule, id: lateId, recordedAt: laterFraction, stale: false },
        ]) {
          const actual = JSON.parse(Buffer.from(source.payload).toString("utf8")) as { evidence: E4Acceptance.Evidence };
          const payload = Buffer.from(JSON.stringify({ ...actual, evidence: { ...actual.evidence, id,
            startedAt: recordedAt, finishedAt: recordedAt } }));
          const competingResult = { ...source, id, recordedAt, payload, payloadHash: e3Sha256(payload) };
          const additions = source.id === standaloneModule.id
            ? [...standaloneRoundRecords, competingResult]
            : [competingResult];
          readRound.mockResolvedValueOnce({ ok: true, data: { ...completedRound,
            records: [...completedRound.records, ...additions],
            activeIds: [...completedRound.activeIds, ...additions.map(({ id: recordId }) => recordId)] } });
          const result = await readFinalConfirmation(selection);
          if (stale) expect(result, name).toMatchObject({ ok: false, code: "CONFIRMATION_STALE",
            error: "A recorded TEST result changed after confirmation" });
          else expect(result, name).toEqual({ ok: true, data: saved });
        }
        expect(readRound).toHaveBeenCalledTimes(5);
      } finally {
        readRound.mockRestore();
      }
      const artifactPaths = [e4IMPL_ARTIFACT, e4TEST_ARTIFACT, unitTarget].sort();
      const { hostCommit } = saved.result.binding;
      expect(hostCommit).toBe(git(base, ["rev-parse", "HEAD"]));
      expect(hostCommit).not.toBe(hostBeforeRetry);
      expect(saved).toMatchObject({ schema: "ait-final-confirmation/2", state: "confirmed",
        request: { version: version.id, artifactPaths, instanceId: confirmedState.state.instanceId,
          source: { mutationRevision: indexed.mutationRevision, materialFingerprint: saved.result.fingerprint,
            acceptancePlanFingerprint: plan.fingerprint, acceptancePlan: { id: plan.id, after: plan.after, runs: plan.runs } } },
        confirmation: { semanticRevision: indexed.revision, storageFingerprint: indexed.storageFingerprint,
          historyFingerprint: indexed.historyFingerprint } });
      expect(e2ReadMeta(project)).toMatchObject({ phase: "version-confirmed", code_result: hostCommit,
        revert_anchor: { docs_ref: version.id, code_result: hostCommit } });
      expect(echoed).toMatchObject({ version: version.id, passed: true, plan_fingerprint: saved.result.fingerprint,
        planned_operations: artifactPaths.length, code_result: hostCommit, acceptance: { ran: true, passed: true, exitCode: 0,
          layered: { complete: true, plan_fingerprint: plan.fingerprint, uncovered_runs: [],
            required_runs: expect.arrayContaining(requiredRuns), evidence: expect.arrayContaining(
            saved.result.acceptance.evidence.map(({ id, runId, target, startedAt, finishedAt }) => expect.objectContaining({
              evidence_id: id, run_id: runId, test_chunk: target, status: "passed", started_at: startedAt, finished_at: finishedAt,
            }))) } } });
      const pathsAfterRetry = e4Data(await listRecordPaths({ ...selection, kind: "acceptance" }), "retained confirmation ledger paths")
        .filter(file => file.includes("/records/") && !independentPaths.includes(file));
      expect(pathsAfterRetry).toHaveLength(completedRound.records.length);
      const beforeRecheck = e4ReadEvents(fixture);
      const { observed, ...rechecked } = e4Data(await observe(() => confirmVersion({ ...request, includeObservation: true }),
        "unit_generation_impl", scope), "successful confirmation opens a fresh round");
      expect(observed.snapshot).toMatchObject({ graphSchema: "ait-specgraph/2", graphRunner: true });
      e4ExpectFullPass(plan, rechecked.acceptance, [...independent.evidence, ...firstRecords.evidence, ...saved.result.acceptance.evidence]);
      e4ExpectProcesses(fixture, beforeRecheck, plan);
      const latest = e4Data(await readAcceptanceRound({ ...selection, purpose: "version.confirm" }), "fresh confirmation ledger");
      const latestBinding = e4RoundBinding(plan, latest.records);
      expect(latestBinding.id).not.toBe(binding.id);
      expect(latest.records).toHaveLength(plan.runs.length + 2);
      const newPreparation = e4RoundPreparation(latest.records, latestBinding);
      expect(newPreparation.id).not.toBe(firstPreparation.id);
      e4ExpectDirectExecutions(plan, latest.records, latestBinding, rechecked.acceptance.evidence, newPreparation);
      const latestPaths = e4Data(await listRecordPaths({ ...selection, kind: "acceptance" }), "all confirmation ledger paths")
        .filter(file => file.includes("/records/") && !independentPaths.includes(file) && !pathsAfterRetry.includes(file));
      expect(latestPaths).toHaveLength(plan.runs.length + 2);
      expect(e4Data(await observe(() => readFinalConfirmation(selection), undefined, {
        required: latestPaths, excluded: [...independentPaths, ...pathsAfterRetry],
      }), "effective confirmation uses only its own round")?.result).toEqual(rechecked);
      const finishedEvents = e4ReadEvents(fixture);
      e4Failure(await mergeVersion({ ...request, confirmationToken: saved.result.confirmationToken }), "CONFIRMATION_STALE");
      const merged = await executeOperation(base, "version.merge", { version: version.id });
      expect(e4ReadEvents(fixture)).toEqual(finishedEvents);
      const bindingInCommit = e3ReadMergedBinding(root, version.id);
      expect(merged).toMatchObject({ version: version.id, commit: bindingInCommit.docsCommit, tag_created: true });
      expect(bindingInCommit.hostCommit).toBe(rechecked.binding.hostCommit);
      expect(rechecked.binding.hostCommit).toBe(hostCommit);
      for (const file of artifactPaths) {
        expect(e3GitBytes(base, ["show", hostCommit + ":" + file])).toEqual(fs.readFileSync(path.join(base, file)));
      }
      const savedFsd = confirmedState.state.confirmations?.find(({ layer }) => layer === "fsd");
      if (savedFsd === undefined) throw new Error("The original FSD confirmation was not recorded");
      const beforeHistory = managedSnapshot(root);
      await withLayerSourceReads(async () => {
        const input = { ...selection, layer: "fsd" as const };
        const identities = e4Data(await readLayerConfirmations({ ...input, projection: "identities" }),
          "read the merged version's original FSD confirmation");
        const graphs = e4Data(await readLayerConfirmations({ ...input, projection: "graph" }, undefined, true),
          "read the merged version's original FSD graph for TDD");
        expect(identities).toEqual([expect.objectContaining({ id: savedFsd.id,
          batchIds: savedFsd.changes.map(({ id }) => id), beforeRevision: savedFsd.beforeRevision,
          afterRevision: savedFsd.afterRevision })]);
        expect(graphs).toEqual(identities.map(identity => expect.objectContaining(identity)));
        const expectedSource = full.semantic.chunks.find(({ id }) => id === e3FSD_RESP)?.source;
        expect(expectedSource).toBeDefined();
        expect(graphs[0]?.after.chunks.find(({ id }) => id === e3FSD_RESP)?.source).toEqual(expectedSource);
      });
      expectManagedUnchanged(root, beforeHistory);
      const historical = e4Data(await E4Acceptance.readAcceptanceView({ ...selection, mode: "historical" }), "actual merged TEST history");
      expect(historical.evidence).toEqual(rechecked.acceptance.evidence);
      expect(historical.plan).toEqual({ ...plan, reusableEvidenceIds: [] });
      expect(fs.existsSync(planFile)).toBe(false);

      // Use the actual merged parent above for all handoff cases.
      const parentCommit = bindingInCommit.hostCommit;
      if (parentCommit === null) throw new Error("The merged /2 fixture has no host commit");
      const finalPath = path.join(project.metaRoot, "spec-confirmations", version.id + ".json");
      const committedFinal = e3GitBytes(root.root, ["show", bindingInCommit.docsCommit + ":.meta/spec-confirmations/" + version.id + ".json"]);
      const finalBytes = fs.readFileSync(finalPath);
      expect(finalBytes).toEqual(committedFinal);
      const evidence = e4Data(await observe(() => readMergedGenerationEvidence(selection)), "read merged generation evidence without Markdown");
      expect(evidence).toEqual({ hostCommit: parentCommit, docsCommit: bindingInCommit.docsCommit, artifactPaths });
      const record = JSON.parse(committedFinal.toString("utf8")) as FinalConfirmationRecord;
      fs.writeFileSync(finalPath, JSON.stringify({ ...record, request: { ...record.request, artifactPaths: artifactPaths.slice(1) } }));
      try {
        e4Failure(await observe(() => readMergedGenerationEvidence(selection)), "SOURCE_INVALID");
      } finally {
        fs.writeFileSync(finalPath, finalBytes);
      }

      const next = { project, version: "v1.1" };
      expect(git(base, ["rev-parse", "HEAD"])).toBe(parentCommit);
      expect(e4Data(await openVersion(next), "open on the exact bound parent commit"))
        .toMatchObject({ basedOn: version.id, phase: "empty", binding: { codeBase: parentCommit } });
      e4Data(await executeRevert({ project, target: { kind: "discard", version: next.version }, confirm: true }),
        "discard the exact-HEAD probe");
      const denied = async (file: string) => {
        const before = e4RepositoryState(root);
        const failure = e4Failure(await openVersion(next), "SOURCE_INVALID");
        expect(failure.details).toMatchObject({ effect: "none", issues: [expect.objectContaining({ file })] });
        expect(fs.existsSync(metaPathOf(root, next.version))).toBe(false);
        expect(fs.existsSync(path.join(root.root, "versions", next.version))).toBe(false);
        e4ExpectRepositoryState(root, before);
        return failure;
      };

      const parentTree = git(base, ["rev-parse", parentCommit + "^{tree}"]);
      const unrelated = git(base, ["commit-tree", parentTree, "-m", "Unrelated history with the same files"]);
      git(base, ["switch", "-c", "unrelated-history", unrelated]);
      expect((await denied(base)).error).toContain(parentCommit);

      git(base, ["switch", "-c", "managed-blob-change", parentCommit]);
      fs.appendFileSync(implementation, "// Different committed managed bytes\n");
      const changedBlob = gitCommitAll(base, "Change a managed blob after AIT merge");
      expect(git(base, ["rev-parse", changedBlob + "^"])).toBe(parentCommit);
      expect((await denied(e4IMPL_ARTIFACT)).error).toContain("managed artifact");

      git(base, ["switch", "-c", "managed-mode-change", parentCommit]);
      const originalEntry = git(base, ["ls-tree", parentCommit, "--", e4IMPL_ARTIFACT]);
      const mode = originalEntry.startsWith("100755 ") ? "-x" : "+x";
      git(base, ["update-index", "--chmod=" + mode, "--", e4IMPL_ARTIFACT]);
      git(base, ["commit", "-m", "Change only a managed executable bit"]);
      const modeEntry = git(base, ["ls-tree", "HEAD", "--", e4IMPL_ARTIFACT]);
      expect(modeEntry.slice(7)).toBe(originalEntry.slice(7));
      expect(modeEntry.slice(0, 6)).not.toBe(originalEntry.slice(0, 6));
      expect((await denied(e4IMPL_ARTIFACT)).error).toContain("managed artifact");

      git(base, ["switch", "-c", "unrelated-descendant", parentCommit]);
      const unrelatedFile = "unrelated notes.txt";
      writeFile(base, unrelatedFile, "Unrelated committed notes.\n");
      const descendant = gitCommitAll(base, "Add an unrelated tracked file");
      expect(git(base, ["rev-parse", descendant + "^"])).toBe(parentCommit);
      writeFile(base, unrelatedFile, "Unrelated staged notes.\n");
      git(base, ["add", "--", unrelatedFile]);
      writeFile(base, unrelatedFile, "Unrelated unstaged notes.\n");
      const staged = e3GitBytes(base, ["show", ":" + unrelatedFile]);
      expect(e4Data(await openVersion(next), "open on a descendant with only unrelated changes"))
        .toMatchObject({ basedOn: version.id, phase: "empty", binding: { codeBase: parentCommit } });
      expect(git(base, ["rev-parse", "HEAD"])).toBe(descendant);
      expect(e3GitBytes(base, ["show", ":" + unrelatedFile])).toEqual(staged);
      expect(fs.readFileSync(path.join(base, unrelatedFile), "utf8")).toBe("Unrelated unstaged notes.\n");
    });
  });

  it("retires the outer TEST of a misregistered input and preserves the parent's actual runs", { timeout: 300_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const { executeOperation } = await import("../src/api/operations.js");
      const { context: project } = e4Data(await initializeProject({ cwd: base, name: "confirmed_test_input_correction",
        entrypoint: versioningEntrypoint() }), "initialize the correction project");
      const root = { cwd: base, root: path.dirname(project.docsRoot), docs: project.docsRoot, meta: project.metaRoot };
      writeFile(base, ".gitignore", "project-docs/\nrun-events.jsonl\nrun-finishes.jsonl\n");
      initRepo(base);
      gitCommitAll(base, "host before the first generation");
      fs.appendFileSync(path.join(root.root, ".gitignore"), ".meta/acceptance/**/plan.local.json\n");
      writeRepositories(base, { hostUrl: ".", docsUrl: "project-docs", hostBranch: "main", docsBranch: "main" });
      gitCommitAll(root.root, "configure the correction fixture repositories");
      const baseline = e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "empty /2 baseline");
      const fixture: E4Fixture = { base, project, root, baseline, startBytes: Buffer.alloc(0) };
      const original = { kind: "version", id: e3VERSION } as const;
      const corrected = { kind: "version", id: "v1.1" } as const;
      const inputOwner = "[TDD]-generation_input_fixture";
      const testOwner = inputOwner + ":TEST";
      const oldTdd = "tdd/" + inputOwner + ".md";
      const inputFile = "tests/fixtures/e4_correction_input.cjs";
      const testFile = "tests/e4_correction_input.unit.test.cjs";
      const realUnitFile = "tests/e4_engine.unit.test.cjs";
      const removedRun = "unit_fixture_input";
      const inputBytes = Buffer.from(e4Implementation.replaceAll("\n", "\r\n") + "// retained fixture input Ω  \n");
      const inputSha256 = e3Sha256(inputBytes);
      const inputTestProgram = sessionTestProgram({
        [removedRun]: e4GraphCheck(inputFile, "assert.equal(typeof implementation.sum, 'function');"),
      });
      const testSha256 = e3Sha256(inputTestProgram);
      const indexed = async (version: Protocol.VersionRef) => e4Data(await readMutationSnapshot({ project,
        version, scope: { files: [], ids: [] } }), "read the effective /2 graph");

      e4Data(await openVersion({ project, version: original.id }), "open the original version");
      await e4ReviewApply(project, "prd", { kind: "prd", file: e3PRD_FILE }, e3PrdChanges());
      e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the original requirements");
      await e4DirectTestDesign(project, original, e4IMPL_ARTIFACT, realUnitFile, { execution: {
        unit_generation_impl: { select: "file" },
        module_generation: { select: { group: "module" } },
        quality_generation_test: { select: { group: "quality" } },
      } });
      const parentCoverage = (await indexed(original)).graph.testCoverage.find(({ test }) => test === e3FSD_TEST);
      if (parentCoverage?.kind !== "module") throw new Error("The fixture needs the real parent TEST coverage");
      const graph = e3EmptyGraph();
      graph.nodes.set.push(e3Node(inputOwner, oldTdd, "tdd", null, "root"), e3Node(testOwner, oldTdd, "tdd", inputOwner, "test"));
      graph.add.push({ src: e3FSD_RESP, dst: inputOwner, rel: "details" });
      graph.artifactBindings.set.push({ owner: inputOwner, target: inputFile }, { owner: testOwner, target: testFile });
      graph.testCoverage.set.push({ test: testOwner, kind: "unit", subjects: [inputOwner], testTdds: [], childTests: [],
        unitTargets: [], requiredRuns: [{ id: removedRun, scenario: null, execution: { select: "file" } }] },
      { ...parentCoverage, unitTargets: [...parentCoverage.unitTargets, testOwner] });
      await e4ReviewApply(project, "tdd", { kind: "tdd", file: oldTdd, parent: e3FSD_RESP }, { graph, decisions: [
        e3Add(inputOwner, oldTdd, e3TddChunk(inputOwner, "Fixture input declared as a deliverable", inputFile),
          null, "Record the initial registration of the fixture input"),
        e3Add(testOwner, oldTdd, e3TddChunk(testOwner, "Outer check of the fixture input", testFile, true),
          inputOwner, "Record the outer unit run added by the initial registration"),
      ] });
      e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the original design and both unit prerequisites");
      await executeOperation(base, "acceptance.set", { runner: e4GraphRunner() });
      for (const [owner, content] of [[e3IMPL_ROOT, e4Implementation], [e3IMPL_TEST, e4UnitTestProgram],
        [e3FSD_TEST, e4ModuleTestProgram], [inputOwner, inputBytes.toString("utf8")], [testOwner, inputTestProgram]] as const) {
        const result = e4Data(await prepareGeneration({ project, owner }), "prepare the original artifact " + owner);
        if (result.mode !== "prepare") throw new Error("Expected an original generation delivery for " + owner);
        await e4WriteReceipt(project, result.delivery, content);
      }
      const currentPlan = async (version: string) => {
        const { plan } = e4Data(await E4Acceptance.readAcceptanceConfiguration({ project }), "read the current graph TEST plan");
        if (plan === null) throw new Error("The graph TEST plan is missing");
        expect(plan.version).toBe(version);
        expect(fs.existsSync(path.join(project.metaRoot, "acceptance", version, "plan.local.json"))).toBe(false);
        return plan;
      };
      const originalPlan = await currentPlan(original.id);
      expect(originalPlan.after.find(({ run }) => run === "module_generation")?.prerequisites)
        .toEqual(expect.arrayContaining([removedRun, "unit_generation_impl"]));
      const originalEvents = e4ReadEvents(fixture);
      const originalFinal = await e4Confirm(fixture);
      e4ExpectFullPass(originalPlan, originalFinal.acceptance);
      e4ExpectProcesses(fixture, originalEvents, originalPlan);
      await executeOperation(base, "version.merge", { version: original.id });
      expect(e4Data(await openVersion({ project, version: corrected.id }), "open from the actual merged design").basedOn).toBe(original.id);
      await e4ReviewUnchangedLayer(fixture, corrected.id, "prd");
      await e4ReviewUnchangedLayer(fixture, corrected.id, "fsd");
      await e4ReviewApply(project, "tdd", { kind: "tdd", file: e3IMPL_FILE, parent: e3FSD_RESP },
        { decisions: [], graph: e3EmptyGraph() });

      const before = await indexed(corrected);
      const selection = { project, version: corrected.id };
      const fsdConfirmations = () => readLayerConfirmations({ ...selection, layer: "fsd", projection: "identities" });
      const confirmedFsd = e4Data(await fsdConfirmations(), "original confirmed FSD in the successor");
      const scope = { id: inputOwner, file: oldTdd, parent: e3FSD_RESP };
      const protocol = "spec-evolution/1";
      const discussion = await executeOperation(base, "tdd.create", { ...scope, evolution: { protocol, kind: "analyze" } });
      if (!("context_token" in discussion) || typeof discussion.context_token !== "string") throw new Error("Expected a correction discussion token");
      expect(await executeOperation(base, "tdd.create", { ...scope, contextToken: discussion.context_token,
        evolution: { protocol, kind: "apply", decisions: [], graph: {
          nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] },
          interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] },
        }, testInputCorrection: { inputFile, testFile, reason: "Keep the fixture data and retire only its mistakenly registered outer TEST" } },
      })).toMatchObject({ mode: "written", evolution: { staged_deletions: [testOwner] } });
      e4Data(await confirmLayer({ project, layer: "tdd" }), "confirm the correction and retained implementation");
      const after = await indexed(corrected);
      expect(e4Data(await fsdConfirmations(), "FSD confirmation after the correction")).toEqual(confirmedFsd);
      expect(after.graph.testCoverage.find(({ test }) => test === e3FSD_TEST)).toEqual(parentCoverage);
      expect(after.index.documents.some(({ file }) => file === oldTdd)).toBe(false);
      const batch = after.history?.batches.find(({ changes }) => changes.testInputCorrection?.testOwner === testOwner);
      expect(batch?.changes.testInputCorrection).toMatchObject({ owner: inputOwner, inputFile, inputSha256, testOwner, testFile, testSha256 });
      const oldSource = e4Data(await readVersionChangeSource({ ...selection, current: after, revision: before.revision, files: [oldTdd] }),
        "query the original design and bindings from the accepted change");
      expect(oldSource.artifacts.filter(({ owner }) => owner === inputOwner || owner === testOwner)).toEqual(expect.arrayContaining([
        { owner: inputOwner, target: inputFile }, { owner: testOwner, target: testFile },
      ]));
      expect(oldSource.documents.map(({ file, sha256 }) => ({ file, sha256 }))).toEqual(before.index.documents.filter(({ file }) => file === oldTdd));

      const retiredPath = path.join(base, testFile);
      const retiredBytes = fs.readFileSync(retiredPath);
      const retiredMode = fs.statSync(retiredPath).mode & 0o777;
      const delivery = await executeOperation(base, "delivery.prepare", { ownerChunkId: testOwner, version: corrected.id,
        artifactAction: "delete", output: "memory" });
      expect(delivery).toMatchObject({ version: corrected.id, owner_chunk_id: testOwner, owner_file: oldTdd, owner_kind: "tdd-test",
        target_file: testFile, target_state: "loaded", artifact_action: "delete", before_artifact_sha256: testSha256 });
      if (!("generation_token" in delivery) || typeof delivery.generation_token !== "string") throw new Error("Expected a deletion delivery token");
      const retainedPath = path.join(base, inputFile);
      expect(fs.readFileSync(retainedPath)).toEqual(inputBytes);
      expect(e3Sha256(retiredBytes)).toBe(testSha256);
      expect(fs.readFileSync(retiredPath)).toEqual(retiredBytes);
      fs.rmSync(retiredPath);
      const beforeGates = e4ReadEvents(fixture);
      const denied = async () => {
        await expect(executeOperation(base, "version.confirm", { version: corrected.id }))
          .rejects.toMatchObject({ code: "GENERATION_INVALID", details: { effect: "none" } });
        expect(e4ReadEvents(fixture)).toEqual(beforeGates);
        expect(e4Data(await readFinalConfirmation(selection), "unmet correction gate saves no confirmation")).toBeNull();
      };
      await denied();
      expect(await executeOperation(base, "generation.registerReceipt", { generationToken: delivery.generation_token, artifactAction: "delete" }))
        .toMatchObject({ version: corrected.id, owner_chunk_id: testOwner, owner_file: oldTdd, target_file: testFile,
          artifact_action: "delete", artifact_state: "absent", before_artifact_sha256: testSha256 });
      const originals = e4Data(await readVersionArtifacts(selection), "only the deleted TEST has an original artifact entry");
      expect(originals.entries).toHaveLength(1);
      await e4ExpectArtifactOriginal(project, originals, { target: testFile, owner: testOwner, ownerFile: oldTdd,
        bytes: retiredBytes, mode: retiredMode, commit: originalFinal.binding.hostCommit });
      const plan = await currentPlan(corrected.id);
      expect(plan.runs.map(({ id }) => id).sort()).toEqual(originalPlan.runs.map(({ id }) => id).filter(id => id !== removedRun).sort());
      expect(plan.runs).toHaveLength(originalPlan.runs.length - 1);
      expect(plan.after.find(({ run }) => run === "module_generation")?.prerequisites).toEqual(["unit_generation_impl"]);
      fs.writeFileSync(retainedPath, Buffer.concat([inputBytes, Buffer.from("// drift after the receipt\n")]));
      try {
        await denied();
      } finally {
        fs.writeFileSync(retainedPath, inputBytes);
      }

      expect(await executeOperation(base, "version.confirm", { version: corrected.id })).toMatchObject({ version: corrected.id, passed: true,
        acceptance: { ran: true, passed: true, exitCode: 0 } });
      const saved = e4Data(await readFinalConfirmation(selection), "confirmed artifacts and actual revised TEST round");
      expect(saved?.request.artifactPaths).toEqual([e4IMPL_ARTIFACT, realUnitFile, e4TEST_ARTIFACT, inputFile, testFile].sort());
      if (saved === null) throw new Error("The real correction confirmation must be saved");
      e4ExpectFullPass(plan, saved.result.acceptance, originalFinal.acceptance.evidence);
      e4ExpectProcesses(fixture, beforeGates, plan);
      const beforeMerge = e4ReadEvents(fixture);
      expect(await executeOperation(base, "version.merge", { version: corrected.id })).toMatchObject({ version: corrected.id, tag_created: true });
      expect(e4ReadEvents(fixture)).toEqual(beforeMerge);
      expect(fs.readFileSync(retainedPath)).toEqual(inputBytes);
      expect(fs.existsSync(retiredPath)).toBe(false);
      const binding = e3ReadMergedBinding(root, corrected.id);
      expect(e3GitBytes(base, ["show", binding.hostCommit + ":" + inputFile])).toEqual(inputBytes);
      const promoted = await indexed({ kind: "baseline" });
      expect(promoted.graph.artifacts).toEqual(after.graph.artifacts);
      expect(promoted.graph.artifacts.some(({ target }) => target === inputFile || target === testFile)).toBe(false);
      const historical = e4Data(await readSpecSnapshot({ project, version: original }), "read the original merged version after correction");
      expect(historical.artifacts.filter(({ target }) => target === inputFile || target === testFile))
        .toEqual(oldSource.artifacts.filter(({ target }) => target === inputFile || target === testFile));
      expect(git(base, ["rev-parse", "HEAD"])).toBe(binding.hostCommit);
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(binding.docsCommit);

      const independentInput = Buffer.concat([inputBytes, Buffer.from("// independent fixture edit\n")]);
      const independentTest = "// An independent test at the formerly retired path.\n";
      let host = binding.hostCommit;
      for (const [file, content] of [[inputFile, independentInput], [testFile, independentTest]] as const) {
        writeFile(base, file, content);
        git(base, ["add", "--", file]);
        git(base, ["commit", "-m", "Independently update " + file, "--", file]);
        const head = git(base, ["rev-parse", "HEAD"]);
        expect(git(base, ["rev-parse", head + "^"])).toBe(host);
        expect(git(base, ["diff-tree", "--no-commit-id", "--name-only", "-r", head])).toBe(file);
        host = head;
      }
      const next = { project, version: "v1.2" };
      expect(e4Data(await openVersion(next), "open after independent edits to the detached paths")).toMatchObject({
        basedOn: corrected.id, phase: "empty", binding: { codeBase: binding.hostCommit },
      });
      const successor = await indexed({ kind: "version", id: next.version });
      expect(successor.history).toBeNull();
      expect(successor.graph.artifacts).toEqual(promoted.graph.artifacts);
      expect(git(root.root, ["rev-parse", "HEAD"])).toBe(binding.docsCommit);
      expect(git(base, ["rev-parse", "HEAD"])).toBe(host);
      expect(fs.readFileSync(retainedPath)).toEqual(independentInput);
      expect(fs.readFileSync(retiredPath, "utf8")).toBe(independentTest);
    });
  });

  it("preserves unrelated staged and working content while committing only approved artifacts and specifications", { timeout: 300_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base);
      const user = path.join(fixture.base, "user.txt"); fs.writeFileSync(user, "original\n");
      git(fixture.base, ["add", "--", "user.txt"]); git(fixture.base, ["commit", "-m", "user original"]);
      await e4Design(fixture); await e4Generate(fixture);
      const plan = await e4Configure(fixture); expect((await e4Run(fixture, plan)).passed).toBe(true);
      fs.writeFileSync(user, "staged\n"); git(fixture.base, ["add", "--", "user.txt"]); fs.writeFileSync(user, "working\n");
      const staged = e3GitBytes(fixture.base, ["show", ":user.txt"]), confirmed = await e4Confirm(fixture);
      expect(e3GitBytes(fixture.base, ["show", ":user.txt"])).toEqual(staged);
      expect(fs.readFileSync(user, "utf8")).toBe("working\n");
      expect(e3GitBytes(fixture.base, ["show", confirmed.binding.hostCommit! + ":user.txt"]).toString()).toBe("original\n");
      expect(git(fixture.base, ["diff-tree", "--no-commit-id", "--name-only", "-r", confirmed.binding.hostCommit!]).split("\n").sort())
        .toEqual([e4IMPL_ARTIFACT, e4TEST_ARTIFACT].sort());
      const userDocs = path.join(fixture.root.root, "user-doc.txt"); fs.writeFileSync(userDocs, "docs staged\n");
      git(fixture.root.root, ["add", "--", "user-doc.txt"]); fs.writeFileSync(userDocs, "docs working\n");
      const docsStage = e3GitBytes(fixture.root.root, ["show", ":user-doc.txt"]);
      const merged = e4Data(await mergeVersion({ project: fixture.project, version: e3VERSION, accepted: true,
        confirmationToken: confirmed.confirmationToken }), "selected merge");
      expect(e3GitBytes(fixture.root.root, ["show", ":user-doc.txt"])).toEqual(docsStage);
      expect(fs.readFileSync(userDocs, "utf8")).toBe("docs working\n");
      expect(e3GitBytes(fixture.root.root, ["ls-tree", "-r", "--name-only", merged.binding.docsCommit!]).toString()).not.toContain("user-doc.txt");
    });
  });

  it("missing receipt, missing configuration and refused user acceptance cannot become a final confirmation", { timeout: 240_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base); await e4Design(fixture);
      const request = { project: fixture.project, version: e3VERSION, accepted: true as const };
      const before = e4RepositoryState(fixture.root), missing = e4Failure(await confirmVersion(request));
      expect(["GENERATION_INVALID", "ACCEPTANCE_PLAN_REQUIRED"]).toContain(missing.code);
      e4ExpectRepositoryState(fixture.root, before);
      await e4Generate(fixture);
      e4Failure(await confirmVersion(request), "ACCEPTANCE_PLAN_REQUIRED");
      e4Failure(await confirmVersion({ ...request, accepted: false } as unknown as Parameters<typeof confirmVersion>[0]), "USAGE_ERROR");
      expect(e2ReadMeta(fixture.project).code_result).toBeNull();
    });
  });

  it("new failed parent evidence supersedes prior success and explicit TDD reopen requires confirmation again", { timeout: 300_000 }, async () => {
    await withVersionWorkspace(async (base) => {
      const fixture = await e4OpenFixture(base); await e4Design(fixture); await e4Generate(fixture);
      const plan = await e4Configure(fixture, { module_generation: "controlled" });
      const { project, root } = fixture;
      const selection = { project, version: e3VERSION };
      const beforeFirstRun = e4ReadEvents(fixture);
      const originalPass = await e4Run(fixture, plan);
      e4ExpectFullPass(plan, originalPass);
      e4ExpectProcesses(fixture, beforeFirstRun, plan);

      fs.writeFileSync(path.join(fixture.base, "fail-module_generation"), "new actual failure\n");
      const beforeIndependentFailure = e4ReadEvents(fixture);
      const independentFailure = await e4Run(fixture, plan);
      expect(independentFailure.passed).toBe(false);
      expect(independentFailure.evidence.find(({ runId }) => runId === "module_generation"))
        .toMatchObject({ status: "failed", exitCode: 7 });
      e4ExpectProcesses(fixture, beforeIndependentFailure, plan);

      const beforeConfirmFailure = e4ReadEvents(fixture);
      e4Failure(await confirmVersion({ ...selection, accepted: true }), "ACCEPTANCE_FAILED");
      e4ExpectProcesses(fixture, beforeConfirmFailure, plan);
      const failedConfirmation = e4Data(await E4Acceptance.readAcceptanceRecords(selection), "failed final round records");
      const independentIds = new Set([...originalPass.evidence, ...independentFailure.evidence].map(({ id }) => id));
      const failedRound = failedConfirmation.evidence.filter(({ id }) => !independentIds.has(id));
      expect(failedRound).toHaveLength(plan.runs.length);
      expect(failedRound.find(({ runId }) => runId === "module_generation")).toMatchObject({ status: "failed", exitCode: 7 });
      const passedRuns = failedRound.filter(({ status }) => status === "passed");
      expect(passedRuns.map(({ runId }) => runId).sort()).toEqual(["quality_generation_test", "unit_generation_impl"]);

      fs.rmSync(path.join(fixture.base, "fail-module_generation"));
      const beforeIndependentRetry = e4ReadEvents(fixture);
      const standalone = await e4Run(fixture, plan);
      e4ExpectFullPass(plan, standalone, [...originalPass.evidence, ...failedRound, ...independentFailure.evidence.filter(({ status }) => status !== "passed")]);
      e4ExpectProcesses(fixture, beforeIndependentRetry, plan, ["module_generation"]);
      for (const previous of independentFailure.evidence.filter(({ status }) => status === "passed")) {
        expect(standalone.evidence.find(({ runId }) => runId === previous.runId)).toEqual(previous);
      }
      const finalPath = path.join(project.metaRoot, "spec-confirmations", e3VERSION + ".json");
      expect(e4Data(await readFinalConfirmation(selection), "no saved final confirmation after standalone TEST")).toBeNull();
      expect(fs.existsSync(finalPath)).toBe(false);
      const { executeOperation } = await import("../src/api/operations.js");
      expect(await executeOperation(project.cwd, "version.inspect", { version: e3VERSION })).toMatchObject({
        phase: "tdd-confirm", confirmation: { state: "missing", plan_fingerprint: null, current_fingerprint: null, planned_operations: 0 },
      });

      const started = e4ReadEvents(fixture);
      const confirmed = await e4Confirm(fixture);
      const saved = e4Data(await readFinalConfirmation(selection), "effective record from the real final TEST round");
      if (saved === null) throw new Error("Successful confirmation must save an effective record");
      const savedBytes = fs.readFileSync(finalPath);
      expect(JSON.parse(savedBytes.toString("utf8"))).toEqual(saved);
      const metadata = e2ReadMeta(project);
      expect(metadata).toMatchObject({ phase: "version-confirmed", docs_commit: null, code_result: confirmed.binding.hostCommit,
        revert_anchor: { docs_ref: e3VERSION, code_result: confirmed.binding.hostCommit } });
      expect(saved).toMatchObject({ schema: "ait-final-confirmation/2", state: "confirmed", result: confirmed,
        request: { version: e3VERSION, artifactPaths: [e4IMPL_ARTIFACT, e4TEST_ARTIFACT].sort(),
          source: { materialFingerprint: confirmed.fingerprint, mutationRevision: metadata.lifecycle!.mutationRevision } } });
      expect(saved.request.instanceId).toBe(e4Data(await readLayerWorkingState(selection), "current version instance")?.state.instanceId);
      e4ExpectFullPass(plan, confirmed.acceptance, [...originalPass.evidence, ...independentFailure.evidence,
        ...standalone.evidence, ...failedRound.filter(({ status }) => status !== "passed")]);
      e4ExpectProcesses(fixture, started, plan, ["module_generation"]);
      for (const previous of passedRuns) {
        expect(confirmed.acceptance.evidence.find(({ runId }) => runId === previous.runId)).toEqual(previous);
      }
      const completed = e4ReadEvents(fixture);
      expect(await executeOperation(project.cwd, "version.inspect", { version: e3VERSION })).toMatchObject({
        phase: "tdd-confirm", confirmation: { state: "valid", plan_fingerprint: confirmed.fingerprint,
          current_fingerprint: confirmed.fingerprint, planned_operations: saved.request.artifactPaths.length },
        bindings: { code_result: confirmed.binding.hostCommit, docs_ref: e3VERSION },
      });

      const savedState = e4RepositoryState(root);
      const incomplete = { ...saved, result: { ...saved.result, acceptance: { ...saved.result.acceptance, evidence: [] } } };
      e4Failure(await saveFinalConfirmation({ project, record: incomplete }), "USAGE_ERROR");
      e4Failure(await saveFinalConfirmation({ project, record: saved }), "PHASE_NOT_OPEN");
      e4ExpectRepositoryState(root, savedState);

      const artifact = path.join(project.cwd, e4IMPL_ARTIFACT);
      const exactBytes = fs.readFileSync(artifact);
      try {
        fs.appendFileSync(artifact, "\n// a real change after confirmation\n");
        e4Failure(await readFinalConfirmation(selection), "CONFIRMATION_STALE");
        expect(await executeOperation(project.cwd, "version.inspect", { version: e3VERSION })).toMatchObject({
          confirmation: { state: "stale" },
        });
        expect(fs.readFileSync(finalPath)).toEqual(savedBytes);
        fs.writeFileSync(artifact, exactBytes);
        fs.writeFileSync(finalPath, JSON.stringify({ ...saved, state: "incomplete" }));
        e4Failure(await readFinalConfirmation(selection), "SOURCE_INVALID");
      } finally {
        fs.writeFileSync(artifact, exactBytes);
        fs.writeFileSync(finalPath, savedBytes);
      }
      expect(e4Data(await readFinalConfirmation(selection), "restored original confirmation")).toEqual(saved);
      expect(e4ReadEvents(fixture)).toEqual(completed);
      e4Data(await reopenLayer({ project: fixture.project, layer: "tdd" }), "explicit design reopen invalidates confirmation");
      expect(e4Data(await readFinalConfirmation(selection), "no effective final confirmation after reopening")).toBeNull();
      const before = e4RepositoryState(fixture.root);
      e4Failure(await mergeVersion({ project: fixture.project, version: e3VERSION, accepted: true,
        confirmationToken: confirmed.confirmationToken }), "CONFIRMATION_REQUIRED");
      e4ExpectRepositoryState(fixture.root, before);
    });
  });
});
