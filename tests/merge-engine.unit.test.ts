// [TDD]-merge_engine:TEST — confirmed merge, continuity and repository binding.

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

import type { VersionMergeResult } from "../src/api/types.js";
import { type ProjectRoot } from "../src/foundation/root.js";

import { commitWriteSet } from "../src/foundation/io.js";

import { decodeRecord, loadModel } from "../src/foundation/yaml.js";

import { encodeIndexedGraph, VersionMetaSchema, type Specs, type VersionMeta } from "../src/doc-model/schemas.js";

import type * as Protocol from "../src/protocol/types.js";

import { applyLayerDecision, confirmLayer, reviewLayer, reopenLayer } from "../src/new-model/model-manager.js";

import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";

import { prepareGeneration, completeGeneration } from "../src/versioning/generation.js";

import { planRevert, executeRevert } from "../src/versioning/recovery.js";

import {
  confirmVersion,
  evaluateFinalVersion,
  listLayerSourcePaths,
  openVersion,
  readFinalConfirmation,
  readLayerConfirmations,
  readLayerOrigin as readLayerLifecycleState,
  readLayerSource,
  readLayerWorkingState,
  readVersionSnapshot,
} from "../src/versioning/version-manager.js";

import { mergeVersion, type Merged } from "../src/versioning/merge-engine.js";

import * as E4Acceptance from "../src/evidence/acceptance.js";

import { querySpecRelations, readMutationSnapshot, readSpecSnapshot } from "../src/specgraph/snapshot.js";

import { initializeProject } from "../src/init/init-manager.js";

import { readGenerationRecords, readVersionArtifacts, type Delivery } from "../src/orchestration/generation-receipts.js";

let tmpDirs: string[] = [];

const ownedFixtureRoots = new Set<string>();

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-versioning-"));
  tmpDirs.push(dir); ownedFixtureRoots.add(path.resolve(dir));
  return dir;
}

function isOutsideDirectory(directory: string, target: string): boolean {
  const relative = path.relative(directory, target);
  return path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep);
}

afterEach(() => {
  ioFail.failAfter = -1; ioFail.calls = 0; ioFail.failBindings = false;
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); }
    catch (error) { console.warn("临时项目清理失败：" + dir, error); }
  }
  tmpDirs = []; ownedFixtureRoots.clear();
});

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (res.error !== undefined || res.status !== 0) {
    const detail =
      typeof res.stderr === "string" && res.stderr.trim() !== ""
        ? res.stderr.trim()
        : String(res.error ?? `exit=${res.status ?? "?"}`);
    throw new Error(`git ${args.join(" ")} 失败（cwd=${cwd}）：${detail}`);
  }
  return typeof res.stdout === "string" ? res.stdout.trim() : "";
}

function gitTry(cwd: string, args: string[]): string | null {
  const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (res.error !== undefined || res.status !== 0) {
    return null;
  }
  return typeof res.stdout === "string" ? res.stdout.trim() : "";
}

function initRepo(dir: string): void {
  git(dir, ["init"]);
  git(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(dir, ["config", "user.name", "ait"]);
  git(dir, ["config", "user.email", "ait@localhost"]);
}

function gitCommitAll(dir: string, message: string): void {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", message]);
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

async function e2WithFixtureHome<T>(work: () => Promise<T>): Promise<T> {
  const original = e2MutableOs.homedir;
  const isolatedHome = mkTmp();
  Object.defineProperty(e2MutableOs, "homedir", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: () => isolatedHome,
  });
  syncBuiltinESMExports();
  try {
    return await work();
  } finally {
    Object.defineProperty(e2MutableOs, "homedir", {
      configurable: true,
      enumerable: true,
      writable: true,
      value: original,
    });
    syncBuiltinESMExports();
  }
}

function versioningEntrypoint(): Parameters<typeof initializeProject>[0]["entrypoint"] {
  const manifest = JSON.parse(fs.readFileSync(path.join(e4OriginalRoot, "package.json"), "utf8")) as { bin: { ait: string } };
  return { nodePath: process.execPath, binPath: path.resolve(e4OriginalRoot, manifest.bin.ait) };
}

async function e2InitializeHistoricalGraphOne(): Promise<E2ProjectFixture> {
  const base = mkTmp();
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

function e3Sha256(value: string | Uint8Array): string {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

function e3MutationId(prefix: string): string {
  e3Sequence += 1;
  return `${prefix}-${String(e3Sequence).padStart(6, "0")}`;
}

function e3EmptyGraph(): Specs.GraphDelta {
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

function e3Node(
  id: string,
  file: string,
  layer: Protocol.Layer,
  containingChunk: string | null,
  role: Specs.NodeFact["role"],
): Specs.NodeFact {
  return { id, file, layer, containingChunk, role };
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

async function e3WithEnvironment<T>(work: () => Promise<T>): Promise<T> {
  return e2WithFixtureHome(async () => {
    const home = e2MutableOs.homedir();
    const updates: NodeJS.ProcessEnv = {
      HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
      GIT_AUTHOR_NAME: "ait-test", GIT_AUTHOR_EMAIL: "test@localhost",
      GIT_COMMITTER_NAME: "ait-test", GIT_COMMITTER_EMAIL: "test@localhost",
    };
    const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "AIT_CORPUS_DIRS"];
    const prior = new Map([...Object.keys(updates), ...cleared].map((key) => [key, process.env[key]]));
    Object.assign(process.env, updates); for (const key of cleared) delete process.env[key];
    try { return await work(); }
    finally { for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    } }
  });
}

interface E3Fixture {
  base: string; project: Protocol.ProjectContext; baseline: Specs.MutationSnapshot; startBytes: Buffer;
}

function e3GitBytes(cwd: string, args: string[]): Buffer {
  const result = spawnSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  if (result.error !== undefined || result.status !== 0) throw new Error(`E3 git bytes failed ${args.join(" ")}: ${String(result.stderr)}`);
  return Buffer.from(result.stdout);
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

async function e4WithEnvironment<T>(work: () => Promise<T>): Promise<T> { return e3WithEnvironment(work); }

async function e4OpenFixture(hostGit = true): Promise<E4Fixture> {
  const fixture = await e2InitializeHistoricalGraphOne();
  expect(isOutsideDirectory(e4OriginalRoot, fixture.base)).toBe(true);
  const root: ProjectRoot = { cwd: fixture.base, root: path.join(fixture.base, "project-docs"),
    docs: fixture.project.docsRoot, meta: fixture.project.metaRoot };
  fs.mkdirSync(path.join(fixture.base, "src"), { recursive: true });
  const startBytes = Buffer.from("module.exports = { value: 'version-start' };\r\n");
  fs.writeFileSync(path.join(fixture.base, e4IMPL_ARTIFACT), startBytes);
  fs.appendFileSync(path.join(root.root, ".gitignore"),
    ".meta/acceptance/**/plan.local.json\n.meta/acceptance/**/executions/\n");
  gitCommitAll(root.root, "E4 historical /1 empty baseline");
  if (hostGit) {
    fs.writeFileSync(path.join(fixture.base, ".gitignore"), "project-docs/\ne4-process-events.jsonl\nfail-*\n");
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

type E4ProcessEvent = { runId: string; pid: number; nonce: string; cwd: string };

function e4ReadEvents(fixture: E4Fixture): E4ProcessEvent[] {
  const file = path.join(fixture.base, "e4-process-events.jsonl");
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
}

async function e4Ready(hostGit = true): Promise<{ fixture: E4Fixture; plan: E4Acceptance.Plan }> {
  const fixture = await e4OpenFixture(hostGit);
  await e4Design(fixture); await e4Generate(fixture);
  const plan = await e4Configure(fixture); const outcome = await e4Run(fixture, plan);
  expect(outcome.passed, JSON.stringify(outcome.issues)).toBe(true);
  expect(outcome.exitCode).toBe(0);
  return { fixture, plan };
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

async function e4ObserveMerge<T>(project: Protocol.ProjectContext, version: string, invoke: () => Promise<T>) {
  const VersionManager = await import("../src/versioning/version-manager.js");
  const Snapshot = await import("../src/specgraph/snapshot.js");
  const Registry = await import("../src/evidence/registry.js");
  const Files = await import("../src/foundation/io.js");
  const unrelatedRecordReads: string[] = [];
  let validatingConfirmation = false;
  const readConfirmation = VersionManager.readFinalConfirmation;
  const confirmation = vi.spyOn(VersionManager, "readFinalConfirmation").mockImplementation(async (input) => {
    validatingConfirmation = true;
    try { return await readConfirmation(input); }
    finally { validatingConfirmation = false; }
  });
  const readFile = fs.promises.readFile;
  const recordReads = vi.spyOn(fs.promises, "readFile").mockImplementation((...args: Parameters<typeof readFile>) => {
    const [file] = args;
    if (!validatingConfirmation && typeof file === "string") {
      const relative = path.relative(project.cwd, file).replace(/\\/g, "/");
      if (/^project-docs\/\.meta\/evidence\/[^/]+\/(?:review|generation|acceptance)\/(?:records|invalidations)\//u.test(relative)) {
        unrelatedRecordReads.push(relative);
      }
    }
    return Reflect.apply(readFile, fs.promises, args);
  });
  const captures = vi.spyOn(Snapshot, "openIndexedMutationSnapshot");
  const indexedPaths = vi.spyOn(Registry, "listRecordPaths");
  const rawReads = vi.spyOn(Files, "readBytes");
  try {
    const value = await invoke();
    expect(confirmation).toHaveBeenCalledTimes(1);
    expect(confirmation).toHaveBeenCalledWith({ project, version });
    expect(captures.mock.calls.map(([input]) => input.version)).toEqual([{ kind: "baseline" }, { kind: "version", id: version }]);
    expect(indexedPaths.mock.calls.map(([input]) => input)).toEqual(
      ["review", "generation", "acceptance"].map((kind) => ({ project, version, kind })));
    const reads = rawReads.mock.calls.map(([input]) => input.path.replace(/\\/g, "/"));
    const documents = reads.filter((file) => /^project-docs\/(?:docs|versions\/[^/]+)\/(?:prd|fsd|tdd)\/.*\.md$/u.test(file));
    expect(reads.filter((file) => file === `project-docs/.meta/spec-confirmations/${version}.json`)).toHaveLength(1);
    expect(unrelatedRecordReads).toEqual([]);
    return { value, documents };
  } finally {
    rawReads.mockRestore(); indexedPaths.mockRestore(); captures.mockRestore(); recordReads.mockRestore(); confirmation.mockRestore();
  }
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

type E4NormalGenerationRead = Pick<Extract<Awaited<ReturnType<typeof readGenerationRecords>>, { ok: true }>["data"],
  "reuses" | "receipts" | "deliveries" | "check">;

async function e4ReadNormalGeneration(project: Protocol.ProjectContext, version: string): Promise<E4NormalGenerationRead> {
  const result = e4Data(await readGenerationRecords({ project, version: { kind: "version", id: version } }), "normal generation");
  return { reuses: result.reuses, receipts: result.receipts, deliveries: result.deliveries, check: result.check };
}

async function e4SiblingConfirmFsd(fixture: E4Fixture, version: string): Promise<void> {
  const snapshot = e4Data(await readMutationSnapshot({ project: fixture.project,
    version: { kind: "version", id: version } }), "single-root actual FSD review source");
  const reviews = e4Data(await readInterfaceReviewRecords({ project: fixture.project, version }), "single-root actual D19 records");
  const context = e4Data(buildInterfaceReviewContext({ snapshot: snapshot.semantic, existing: reviews.records }),
    "single-root actual D19 context");
  expect(e4Data(await confirmLayer({ project: fixture.project, layer: "fsd", review: e3ReviewSubmission(context) }),
    "single-root actual FSD confirmation").phase).toBe("fsd-confirm");
}

describe("unit_version_manager | actual TEST and final binding", () => {

  it.each([true, false])("confirms hostGit=%s after independent TEST runs and merges a single D using its saved vx.x tag", { timeout: 300_000 }, async (hostGit) => {
    await e4WithEnvironment(async () => {
      const { fixture, plan } = await e4Ready(hostGit);
      const processEvents = e4ReadEvents(fixture);
      const records = e4Data(await E4Acceptance.readAcceptanceRecords({ project: fixture.project, version: e3VERSION }), "actual evidence");
      expect(records.evidence).toHaveLength(plan.runs.length);
      for (const entry of records.evidence) {
        expect(entry).toMatchObject({ status: "passed", exitCode: 0, signal: null });
        expect(entry.startedAt).not.toBeNull(); expect(entry.finishedAt).not.toBeNull();
        expect(entry.logRef).toBeNull();
      }
      const docsHead = git(fixture.root.root, ["rev-parse", "HEAD"]);
      const working = e4Data(await readLayerWorkingState({ project: fixture.project, version: e3VERSION }), "all accepted file facts before merge");
      if (working === null) throw new Error("Actual current merge unexpectedly used inline lifecycle");
      const sources = e4Data(await listLayerSourcePaths({ project: fixture.project, version: e3VERSION }), "all accepted immutable source paths before merge");
      const sourceBytes = new Map(sources.map((file) => [file, fs.readFileSync(path.join(fixture.base, file))]));
      const currentSources = new Set(working.state.acceptedFiles.map((entry) => entry.source.path));
      const manifests = sources.filter((file) => file.includes("/changes/"));
      expect(manifests.length).toBeGreaterThan(0);
      expect(manifests.some((file) => !currentSources.has(file))).toBe(true);
      expect(sources).not.toContain(working.state.base.path);
      const Snapshot = await import("../src/specgraph/snapshot.js");
      const Generation = await import("../src/orchestration/generation-receipts.js");
      const Sources = await import("../src/context/sources.js");
      const originalGeneration = Generation.readGenerationRecords;
      const specReads = vi.spyOn(Snapshot, "readSpecSnapshot");
      const mutationReads = vi.spyOn(Snapshot, "readMutationSnapshot");
      const standaloneSources = vi.spyOn(Sources, "resolveSources");
      const sourceResolvers = vi.spyOn(Sources, "createSourceResolver");
      const acceptanceFacts = vi.spyOn(E4Acceptance, "readCurrentAcceptanceFacts");
      const generationScopes: { input: Parameters<typeof readGenerationRecords>[0]; snapshotReads: number;
        standaloneGenerationSources: number; resolverBuilds: number }[] = [];
      const generationReads = vi.spyOn(Generation, "readGenerationRecords").mockImplementation(async (input) => {
        const snapshotStart = specReads.mock.calls.length, standaloneStart = standaloneSources.mock.calls.length;
        const resolverStart = sourceResolvers.mock.calls.length;
        const result = await originalGeneration(input);
        if (input.version.kind === "version" && input.version.id === e3VERSION && input.mode !== "historical") {
          generationScopes.push({ input,
            snapshotReads: specReads.mock.calls.slice(snapshotStart).filter(([read]) => read.version.kind === "version" && read.version.id === e3VERSION).length,
            standaloneGenerationSources: standaloneSources.mock.calls.slice(standaloneStart)
              .filter(([read]) => "profile" in read && read.profile === "generation").length,
            resolverBuilds: sourceResolvers.mock.calls.length - resolverStart });
        }
        return result;
      });
      let confirmed: Awaited<ReturnType<typeof e4Confirm>>;
      try {
        confirmed = await e4Confirm(fixture);
        expect(acceptanceFacts).toHaveBeenCalledTimes(1);
        const [{ observed }, purpose] = acceptanceFacts.mock.calls[0]!;
        expect(purpose).toBe("version.confirm");
        expect(observed?.snapshot.version).toEqual({ kind: "version", id: e3VERSION });
        const currentSnapshots = await Promise.all(mutationReads.mock.calls.flatMap(([input], index) =>
          input.version.kind === "version" && input.version.id === e3VERSION ? [mutationReads.mock.results[index]!.value] : []));
        expect(currentSnapshots.some((result: Awaited<ReturnType<typeof readMutationSnapshot>>) =>
          result.ok && result.data.semantic === observed?.snapshot)).toBe(true);
        expect(generationScopes).toHaveLength(1);
        expect(generationScopes[0]!.input.observed?.snapshot).toEqual(observed?.snapshot);
        expect(generationScopes[0]).toMatchObject({ snapshotReads: 0, standaloneGenerationSources: 0, resolverBuilds: 1 });
        const facts = e4Data<E4Acceptance.CurrentAcceptanceFacts>(await acceptanceFacts.mock.results[0]!.value, "same invocation actual acceptance facts");
        expect(facts.generation.receipts.filter((entry) => entry.active)).toHaveLength(2);
        expect(facts.currentPlan?.sources.artifacts.map((entry) => entry.path).sort()).toEqual([e4IMPL_ARTIFACT, e4TEST_ARTIFACT].sort());
        expect(facts.records.evidence).toEqual([]);
      } finally {
        generationReads.mockRestore(); acceptanceFacts.mockRestore(); sourceResolvers.mockRestore();
        standaloneSources.mockRestore(); mutationReads.mockRestore(); specReads.mockRestore();
      }
      e4ExpectFullPass(plan, confirmed.acceptance, records.evidence);
      e4ExpectProcesses(fixture, processEvents, plan);
      const confirmationEvents = e4ReadEvents(fixture);
      expect(confirmed.binding.hostCommit).toBe(hostGit ? git(fixture.base, ["rev-parse", "HEAD"]) : null);
      const record = e4Data(await readFinalConfirmation({ project: fixture.project, version: e3VERSION }), "ordinary confirmation");
      expect(record?.result).toEqual(confirmed);
      expect(record?.request.source.materialFingerprint).toBe(confirmed.fingerprint);
      const evaluated = e4Data(await evaluateFinalVersion({ project: fixture.project, version: e3VERSION }), "read-only final evidence evaluation");
      expect(evaluated.acceptance).toMatchObject({ ran: false, passed: true, exitCode: 0 });
      const byRun = (left: E4Acceptance.Evidence, right: E4Acceptance.Evidence) => left.runId.localeCompare(right.runId);
      expect([...evaluated.acceptance.evidence].sort(byRun)).toEqual([...confirmed.acceptance.evidence].sort(byRun));
      const executed = e4Data(await E4Acceptance.readAcceptanceRecords({ project: fixture.project, version: e3VERSION }),
        "saved actual final TEST evidence");
      const independentIds = new Set(records.evidence.map(({ id }) => id));
      expect(executed.evidence.filter(({ id }) => independentIds.has(id)).sort(byRun))
        .toEqual([...records.evidence].sort(byRun));
      const executionChecks = evaluated.evidence.checks.filter((check) => check.kind === "acceptance");
      expect(executionChecks).toHaveLength(plan.runs.length);
      for (const execution of confirmed.acceptance.evidence) {
        const saved = executed.ledger.records.find((entry) => entry.id === execution.id);
        if (saved === undefined) throw new Error("No saved record for final TEST " + execution.runId);
        expect(executed.ledger.activeIds).toContain(execution.id);
        expect(executionChecks).toContainEqual(expect.objectContaining({ id: execution.id, runId: execution.runId,
          status: "valid", subjects: [execution.target], sourceFingerprint: execution.sourceFingerprint,
          recordFingerprint: saved.payloadHash }));
      }
      expect(e4ReadEvents(fixture)).toEqual(confirmationEvents);
      const lookup = { project: fixture.project, version: e3VERSION };
      const mergeInput = { ...lookup, accepted: true, confirmationToken: confirmed.confirmationToken } as const;
      const tagRef = "refs/tags/" + e3VERSION;
      if (hostGit) {
        const beforeWrongToken = e4RepositoryState(fixture.root);
        const wrongToken = e4Failure(await mergeVersion({ ...mergeInput,
          confirmationToken: confirmed.confirmationToken + "-wrong" }), "CONFIRMATION_STALE");
        expect(wrongToken.details?.effect).toBe("none");
        e4ExpectRepositoryState(fixture.root, beforeWrongToken);
        expect(gitTry(fixture.root.root, ["show-ref", "--verify", tagRef])).toBeNull();
        const finalFile = path.join(fixture.project.metaRoot, "spec-confirmations", e3VERSION + ".json");
        const finalBytes = fs.readFileSync(finalFile);
        fs.rmSync(finalFile);
        try {
          const beforeMissing = e4RepositoryState(fixture.root);
          expect(e4Data(await readFinalConfirmation(lookup), "absent saved record")).toBeNull();
          e4Failure(await mergeVersion(mergeInput), "CONFIRMATION_REQUIRED");
          e4ExpectRepositoryState(fixture.root, beforeMissing);
          expect(gitTry(fixture.root.root, ["show-ref", "--verify", tagRef])).toBeNull();
        } finally {
          fs.writeFileSync(finalFile, finalBytes);
        }

        const localConfig = path.join(fixture.project.metaRoot, "config.local.yaml");
        const configBytes = fs.existsSync(localConfig) ? fs.readFileSync(localConfig) : null;
        if (configBytes === null) fs.writeFileSync(localConfig, "{}\n");
        else fs.appendFileSync(localConfig, "\n# Changed after final confirmation\n");
        try {
          const beforeStale = e4RepositoryState(fixture.root);
          e4Failure(await readFinalConfirmation(lookup), "CONFIRMATION_STALE");
          e4Failure(await mergeVersion(mergeInput), "CONFIRMATION_STALE");
          e4ExpectRepositoryState(fixture.root, beforeStale);
          expect(gitTry(fixture.root.root, ["show-ref", "--verify", tagRef])).toBeNull();
        } finally {
          if (configBytes === null) fs.rmSync(localConfig);
          else fs.writeFileSync(localConfig, configBytes);
        }
      }
      const VersionManager = await import("../src/versioning/version-manager.js");
      const SpecQueries = await import("../src/specgraph/queries.js");
      const confirmationRead = vi.spyOn(VersionManager, "readFinalConfirmation");
      const reviewFacts = vi.spyOn(E4Acceptance, "readCurrentAcceptanceFacts");
      const impacts = vi.spyOn(SpecQueries, "queryImpact");
      let merged: Merged;
      try {
        merged = e4Data(await mergeVersion(mergeInput), "merge");
        expect(confirmationRead).toHaveBeenCalledTimes(1);
        expect(confirmationRead).toHaveBeenCalledWith(lookup);
        expect(e4Data(await confirmationRead.mock.results[0]!.value, "confirmation consumed by merge")).toEqual(record);
        expect(reviewFacts).not.toHaveBeenCalled();
        expect(impacts).not.toHaveBeenCalled();
      } finally {
        confirmationRead.mockRestore();
        reviewFacts.mockRestore();
        impacts.mockRestore();
      }
      expect(e4ReadEvents(fixture)).toEqual(confirmationEvents);
      const commit = merged.binding.docsCommit!;
      expect(merged).toMatchObject({ version: e3VERSION, merged: true,
        binding: { version: e3VERSION, docsAnchor: e3VERSION, docsCommit: commit, hostCommit: confirmed.binding.hostCommit } });
      expect(git(fixture.root.root, ["rev-parse", "HEAD"])).toBe(commit);
      if (hostGit) expect(git(fixture.base, ["rev-parse", "HEAD"])).toBe(confirmed.binding.hostCommit);
      for (const [file, bytes] of sourceBytes) {
        expect(file.startsWith("project-docs/")).toBe(true);
        expect(e3GitBytes(fixture.root.root, ["show", commit + ":" + file.slice("project-docs/".length)])).toEqual(bytes);
        expect(fs.readFileSync(path.join(fixture.base, file))).toEqual(bytes);
      }
      expect(git(fixture.root.root, ["status", "--porcelain", "--untracked-files=all"])).toBe("");
      expect(git(fixture.root.root, ["rev-list", "--count", docsHead + ".." + commit])).toBe("1");
      const value = e4Data(decodeRecord({ format: "yaml", bytes: new Uint8Array(e3GitBytes(fixture.root.root,
        ["show", commit + ":.meta/versions/" + e3VERSION + ".yaml"])) }), "metadata inside D").value;
      const inside = VersionMetaSchema.parse(value);
      expect(inside).toMatchObject({ phase: "merged", docs_commit: null, code_result: confirmed.binding.hostCommit,
        revert_anchor: { docs_ref: e3VERSION, code_result: confirmed.binding.hostCommit } });
      expect(git(fixture.root.root, ["rev-parse", "refs/tags/" + inside.revert_anchor!.docs_ref])).toBe(commit);
      expect(e4Data(await readVersionSnapshot({ project: fixture.project, version: e3VERSION }), "merged state"))
        .toMatchObject({ phase: "merged", confirmationToken: null,
          binding: { docsCommit: null, docsAnchor: e3VERSION, hostCommit: confirmed.binding.hostCommit } });
      expect(e4Data(await readFinalConfirmation(lookup), "merged version has no pending confirmation")).toBeNull();
      const afterMerge = e4RepositoryState(fixture.root);
      e4Failure(await mergeVersion(mergeInput), "PHASE_NOT_OPEN");
      e4ExpectRepositoryState(fixture.root, afterMerge);
      expect(git(fixture.root.root, ["rev-parse", tagRef])).toBe(commit);
      expect(e4ReadEvents(fixture)).toEqual(confirmationEvents);
      expect(await reopenLayer({ project: fixture.project, layer: "prd" })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
    });
  });

  it("confirms a reopened TDD from its accepted empty analysis and a new batch, then blocks a genuinely unconfirmed upstream change", { timeout: 240_000 }, async () => {
    await e4WithEnvironment(async () => {
      const fixture = await e4OpenFixture(), { project } = fixture;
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

      const confirmNewFsdSource = async (note: string) => {
        const oldDesign = await snapshot();
        expect(e4Data(await reopenLayer({ project, layer: "prd" }), "reopen the original requirement").phase).toBe("prd-creating");
        const document = oldDesign.semantic.documents.find(({ file }) => file === e3PRD_FILE)!;
        await e4ReviewApply(project, "prd", { kind: "prd", file: e3PRD_FILE }, { graph: e3EmptyGraph(), decisions: [{
          id: e3PRD_REQ, action: "modify", reason: note,
          before: { file: e3PRD_FILE, documentSha256: document.sha256, range: document.chunks.find(({ id }) => id === e3PRD_REQ)! },
          content: readOwner(oldDesign, e3PRD_REQ).content + "\n" + note + "\n",
        }] });
        e4Data(await confirmLayer({ project, layer: "prd" }), "confirm the new requirement source");
        const fsd = e4Data(await reviewLayer({ project, layer: "fsd", request: e3REQUEST,
          scope: { kind: "fsd", file: e3FSD_FILE, parent: e3PRD_ROOT } }), "read the affected FSD responsibility");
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
        await e4SiblingConfirmFsd(fixture, e3VERSION);
        const [confirmed] = await confirmations("fsd");
        expect(confirmed).toMatchObject({ layer: "fsd", batchIds: [upstream.id],
          afterRevision: upstream.candidateSemanticRevision, changedChunks: [e3FSD_RESP] });
        const discussion = e4Data(await reviewLayer({ project, layer: "tdd", request: e3REQUEST, scope: implScope }),
          "read the newly confirmed FSD source for the implementation");
        expect(discussion.input.upstreamChanges.filter(({ source }) => source === e3FSD_RESP)).toEqual([
          expect.objectContaining({ confirmationId: confirmed!.id, batchIds: [upstream.id],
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
      expect(working.state.acceptedFiles.find(({ file }) => file === e3TEST_FILE)).toMatchObject({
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
      const implementation = readOwner(current, e3IMPL_ROOT);
      expect(retained.chunks.find(({ id }) => id === e3IMPL_ROOT)).toEqual(implementation);
      for (const note of implementationDetails) expect(implementation.content).toContain(note);
      expect((await e4Prepare(project)).record.target).toBe(e4IMPL_ARTIFACT);
      expect((await e4Prepare(project, e3TEST_FILE)).record.target).toBe(e4TEST_ARTIFACT);
      expectSameDigest(beforeEmptyFiles, treeDigest(versionDirectory));
    });
  });

  describe("source_continuity", () => {
    it("merges a zero-difference successor after a full fresh TEST round on unchanged inherited artifacts", { timeout: 420_000 }, async () => {
      await e4WithEnvironment(async () => {
        const fixture = await e4OpenFixture(), { project, root } = fixture;
        await e4Design(fixture);
        await e4Generate(fixture);
        const originalArtifacts = new Map([e4IMPL_ARTIFACT, e4TEST_ARTIFACT].map((target) =>
          [target, fs.readFileSync(path.join(project.cwd, target))]));
        await e4Configure(fixture);
        const first = await e4Confirm(fixture);
        const parent = e4Data(await mergeVersion({ project, version: e3VERSION, accepted: true,
          confirmationToken: first.confirmationToken }), "real parent merge before zero-difference iteration");
        const baseline = e4Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "actual inherited baseline");
        const next = "v2.0";
        const version = { kind: "version", id: next } as const;
        expect(e4Data(await openVersion({ project, version: next }), "open a successor without proposed changes"))
          .toMatchObject({ basedOn: e3VERSION, binding: { codeBase: parent.binding.hostCommit } });
        await e4ExpectFreshBaselineRound(project, next, baseline);
        for (const layer of ["prd", "fsd", "tdd"] as const) await e4ReviewUnchangedLayer(fixture, next, layer);
        const checked = e4Data(await readMutationSnapshot({ project, version }), "confirmed zero-difference design");
        expect(checked.history).toBeNull();
        expect(checked.semantic.documents.map(({ file, sha256 }) => ({ file, sha256 })))
          .toEqual(baseline.semantic.documents.map(({ file, sha256 }) => ({ file, sha256 })));
        const inherited = await e4ReadNormalGeneration(project, next);
        expect(inherited.check.passed).toBe(true);
        expect(inherited.receipts).toEqual([]);
        expect(inherited.deliveries).toEqual([]);
        expect(inherited.reuses.filter((entry) => entry.active).map((entry) => entry.target).sort()).toEqual([...originalArtifacts.keys()].sort());
        for (const reuse of inherited.reuses.filter((entry) => entry.active)) {
          expect(reuse.source).toMatchObject({ version: e3VERSION, tdd: reuse.tdd, target: reuse.target,
            artifactFingerprint: e3Sha256(originalArtifacts.get(reuse.target)!) });
        }
        expect(e4Data(await readVersionArtifacts({ project, version: next }), "no original byte writes for inherited files").entries).toEqual([]);
        const plan = await e4Configure(fixture, {}, e4IMPL_ARTIFACT, next);
        expect(plan.runs.map((entry) => entry.id).sort()).toEqual(["module_generation", "quality_generation_test", "unit_generation_impl"]);
        const firstEvents = e4ReadEvents(fixture);
        const confirmed = await e4Confirm(fixture, "full current TEST on the zero-difference version", next);
        e4ExpectFullPass(plan, confirmed.acceptance, first.acceptance.evidence);
        e4ExpectProcesses(fixture, firstEvents, plan);
        const nextEvents = e4ReadEvents(fixture);
        const reconfirmed = await e4Confirm(fixture, "successful round starts another complete round", next);
        e4ExpectFullPass(plan, reconfirmed.acceptance, [...first.acceptance.evidence, ...confirmed.acceptance.evidence]);
        e4ExpectProcesses(fixture, nextEvents, plan);
        expect(reconfirmed.confirmationToken).not.toBe(confirmed.confirmationToken);
        expect(reconfirmed.binding.hostCommit).toBe(parent.binding.hostCommit);
        const beforeMerge = e4ReadEvents(fixture);
        const beforeStale = e4RepositoryState(root);
        expect(e4Data(await readFinalConfirmation({ project, version: next }), "latest full TEST round")?.result)
          .toEqual(reconfirmed);
        e4Failure(await mergeVersion({ project, version: next, accepted: true,
          confirmationToken: confirmed.confirmationToken }), "CONFIRMATION_STALE");
        e4ExpectRepositoryState(root, beforeStale);
        expect(gitTry(root.root, ["show-ref", "--verify", "refs/tags/" + next])).toBeNull();
        const evidenceDirectory = path.join(project.metaRoot, "evidence", next);
        const evidenceDigests = treeDigest(evidenceDirectory);
        const oldExecutionPath = path.join("acceptance", "records", e3Sha256(confirmed.acceptance.evidence[0]!.id) + ".json");
        expect(evidenceDigests.has(oldExecutionPath)).toBe(true);
        const Api = await import("../src/api/operations.js");
        const { value: merged, documents } = await e4ObserveMerge(project, next, async () =>
          await Api.executeOperation(project.cwd, "version.merge", { version: next }) as VersionMergeResult);
        expect(documents).toEqual([]);
        expect(merged).toMatchObject({ version: next, merged_chunks: [], git: "committed", tag_created: true });
        const commit = merged.commit!;
        expect(commit).not.toBe(parent.binding.docsCommit);
        expect(git(root.root, ["rev-parse", "refs/tags/" + next])).toBe(commit);
        expect(e2ReadMeta(project, next).revert_anchor).toEqual({ docs_ref: next, code_result: parent.binding.hostCommit });
        for (const [file, expectedHash] of evidenceDigests) {
          const docsPath = `.meta/evidence/${next}/${file.replace(/\\/g, "/")}`;
          expect(e3Sha256(e3GitBytes(root.root, ["show", commit + ":" + docsPath]))).toBe(expectedHash);
        }
        expect(e4ReadEvents(fixture)).toEqual(beforeMerge);
        for (const [target, bytes] of originalArtifacts) expect(fs.readFileSync(path.join(project.cwd, target))).toEqual(bytes);
      });
    });

    it("uses the actual nonmonotonic parent, completes a failed TEST round on retry, and opens from the restored dual-repository baseline", { timeout: 600_000 }, async () => {
      await e4WithEnvironment(async () => {
        const fixture = await e4OpenFixture(), { project, root } = fixture;
        const second = "v0.9", followup = "v2.1", restoredRound = "v2.2";
        const snapshot = async (version: Protocol.VersionRef) =>
          e4Data(await readMutationSnapshot({ project, version }), "current fixture specifications");
        const merge = async (confirmed: Awaited<ReturnType<typeof e4Confirm>>) => {
          const processes = e4ReadEvents(fixture);
          const result = e4Data(await mergeVersion({ project, version: confirmed.version, accepted: true,
            confirmationToken: confirmed.confirmationToken }), "merge actual confirmed version");
          expect(e4ReadEvents(fixture)).toEqual(processes);
          return result;
        };
        await e4Design(fixture);
        await e4Generate(fixture);
        const firstPlan = await e4Configure(fixture);
        const firstEvents = e4ReadEvents(fixture);
        const first = await e4Confirm(fixture);
        e4ExpectFullPass(firstPlan, first.acceptance);
        e4ExpectProcesses(fixture, firstEvents, firstPlan);
        const firstBinding = (await merge(first)).binding;
        const firstBaseline = await snapshot({ kind: "baseline" });
        const firstVersion = { kind: "version", id: e3VERSION } as const;
        const firstPublished = e4Data(await readSpecSnapshot({ project, version: firstVersion }), "original published specifications");
        const firstRelations = e4Data(await querySpecRelations({ project, version: e3VERSION, target: e3IMPL_ROOT }),
          "original published implementation relations");
        expect(firstRelations).toMatchObject({ found: true, edges: [
          { src: e3FSD_RESP, dst: e3IMPL_ROOT, rel: "details" },
        ] });
        expect(firstPublished.edges).toEqual(firstBaseline.semantic.edges);
        for (const [target, owner] of [[e4IMPL_ARTIFACT, e3IMPL_ROOT], [e4TEST_ARTIFACT, e3TEST_ROOT]]) {
          expect(firstPublished.artifacts.filter((artifact) => artifact.target === target))
            .toEqual([expect.objectContaining({ owner, target })]);
        }
        const firstTddConfirmations = e4Data(await readLayerConfirmations({
          project, version: e3VERSION, layer: "tdd", projection: "identities",
        }), "original merged TDD confirmation identities");
        expect(firstTddConfirmations).toHaveLength(1);
        const firstMetadata = fs.readFileSync(metaPathOf(root, e3VERSION));
        const firstLedger = treeDigest(path.join(project.metaRoot, "evidence", e3VERSION));
        const firstCode = fs.readFileSync(path.join(project.cwd, e4IMPL_ARTIFACT));

        expect(e4Data(await openVersion({ project, version: second }), "open lower numbered second version"))
          .toMatchObject({ basedOn: e3VERSION, binding: { codeBase: firstBinding.hostCommit } });
        await e4ExpectFreshBaselineRound(project, second, firstBaseline);
        const secondVersion = { kind: "version", id: second } as const;
        const opened = (await snapshot(secondVersion)).semantic;
        const prd = opened.documents.find((entry) => entry.file === e3PRD_FILE)!;
        const requirement = opened.chunks.find((entry) => entry.id === e3PRD_REQ)!;
        const range = prd.chunks.find((entry) => entry.id === requirement.id)!;
        const note = "2. WHEN the implementation is revised THEN the full test plan still applies.";
        await e4ReviewApply(project, "prd", { kind: "prd", file: prd.file }, { graph: e3EmptyGraph(), decisions: [{
          id: requirement.id, action: "modify", before: { file: prd.file, documentSha256: prd.sha256, range },
          content: requirement.content + "\n" + note + "\n", reason: "Record the actual second-round requirement",
        }] });
        e4Data(await confirmLayer({ project, layer: "prd" }), "second PRD confirmed");
        for (const layer of ["fsd", "tdd"] as const) await e4ReviewUnchangedLayer(fixture, second, layer);
        const reused = await e4ReadNormalGeneration(project, second);
        expect(reused.reuses.filter((entry) => entry.active).map((entry) => entry.target).sort())
          .toEqual([e4IMPL_ARTIFACT, e4TEST_ARTIFACT].sort());
        expect(e4Data(await readVersionArtifacts({ project, version: second }), "unchanged artifacts need no backup").entries).toEqual([]);
        const revisedCode = e4Implementation + "exports.secondRevision = true;\n";
        await e4WriteReceipt(project, await e4Prepare(project), revisedCode);
        expect(e4Data(await readVersionArtifacts({ project, version: second }), "the sole changed artifact keeps its original").entries)
          .toEqual([expect.objectContaining({ target: e4IMPL_ARTIFACT, state: "loaded", sha256: e3Sha256(firstCode) })]);
        const plan = await e4Configure(fixture, { unit_generation_impl: "controlled" }, e4IMPL_ARTIFACT, second);
        const independent = await e4Run(fixture, plan);
        e4ExpectFullPass(plan, independent, first.acceptance.evidence);
        const beforeConfirm = e4ReadEvents(fixture);
        const confirmed = await e4Confirm(fixture, "second actual complete confirmation", second);
        e4ExpectFullPass(plan, confirmed.acceptance, [...first.acceptance.evidence, ...independent.evidence]);
        e4ExpectProcesses(fixture, beforeConfirm, plan);
        expect(e4Data(await readFinalConfirmation({ project, version: second }), "latest successful confirmation")?.result).toEqual(confirmed);

        const failureFile = path.join(fixture.base, "fail-unit_generation_impl");
        fs.writeFileSync(failureFile, "fail a later confirmation\n");
        const beforeFailure = e4ReadEvents(fixture);
        e4Failure(await confirmVersion({ project, version: second, accepted: true }), "ACCEPTANCE_FAILED");
        e4ExpectProcesses(fixture, beforeFailure, plan, ["quality_generation_test", "unit_generation_impl"]);
        const history = e4Data(await E4Acceptance.readAcceptanceRecords({ project, version: second }), "actual failed final invocation");
        const earlierIds = new Set([...independent.evidence, ...confirmed.acceptance.evidence].map((entry) => entry.id));
        const failedAttempt = history.evidence.filter((entry) => !earlierIds.has(entry.id));
        expect(failedAttempt).toHaveLength(3);
        expect(failedAttempt).toEqual(expect.arrayContaining([
          expect.objectContaining({ runId: "quality_generation_test", target: e3TEST_TEST, status: "passed", exitCode: 0 }),
          expect.objectContaining({ runId: "unit_generation_impl", target: e3IMPL_TEST,
            status: "failed", exitCode: 7, logRef: null, startedAt: expect.any(String), finishedAt: expect.any(String) }),
          expect.objectContaining({ runId: "module_generation", target: e3FSD_TEST,
            status: "not-run", exitCode: null, startedAt: null, finishedAt: null }),
        ]));
        const retained = failedAttempt.find((entry) => entry.runId === "quality_generation_test")!;
        expect(e4Data(await readFinalConfirmation({ project, version: second }), "failed round has no effective confirmation")).toBeNull();
        expect(e4Data(await readVersionSnapshot({ project, version: second }), "failed round visible status"))
          .toMatchObject({ phase: "tdd-confirm", confirmationToken: null });
        const failureState = e4RepositoryState(root);
        const failedProcesses = e4ReadEvents(fixture);
        e4Failure(await mergeVersion({ project, version: second, accepted: true,
          confirmationToken: confirmed.confirmationToken }), "CONFIRMATION_REQUIRED");
        e4ExpectRepositoryState(root, failureState);
        expect(e4ReadEvents(fixture)).toEqual(failedProcesses);
        fs.rmSync(failureFile);
        const beforeRetry = e4ReadEvents(fixture);
        const retried = await e4Confirm(fixture, "complete the same failed confirmation round", second);
        e4ExpectFullPass(plan, retried.acceptance, history.evidence.filter((entry) => entry.id !== retained.id));
        expect(retried.acceptance.evidence.find((entry) => entry.runId === retained.runId)).toEqual(retained);
        e4ExpectProcesses(fixture, beforeRetry, plan, ["unit_generation_impl", "module_generation"]);
        expect(retried.confirmationToken).not.toBe(confirmed.confirmationToken);
        const saved = e4Data(await E4Acceptance.readAcceptanceRecords({ project, version: second }), "retry execution ledger");
        const savedRecord = (id: string) => {
          const record = saved.ledger.records.find((entry) => entry.id === id);
          if (record === undefined) throw new Error("Missing saved TEST record " + id);
          expect(record).toMatchObject({ version: second, kind: "acceptance", schema: "acceptance/1" });
          expect(record.payloadHash).toBe(e3Sha256(record.payload));
          return record;
        };
        const roundOf = (item: E4Acceptance.Evidence, attempt: readonly E4Acceptance.Evidence[]) => {
          const record = savedRecord(item.id);
          const run = plan.runs.find((entry) => entry.id === item.runId);
          const after = plan.after.find((entry) => entry.run === item.runId);
          if (run === undefined || after === undefined) throw new Error("Missing required TEST plan entry " + item.runId);
          if (item.finishedAt !== null) expect(record.recordedAt).toBe(item.finishedAt);
          const sources = record.manifest.sources.filter((source) => source.id.startsWith("acceptance-round:"));
          expect(sources).toHaveLength(1);
          const source = sources[0]!;
          expect(source).toMatchObject({
            kind: "command", view: "current", projection: "record", state: "loaded",
            version: { kind: "version", id: second }, sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          });
          const identity = /^acceptance-round:(acceptance\.run|version\.confirm):([^:]+)$/.exec(source.id);
          if (identity === null) throw new Error("Invalid TEST round source " + source.id);
          const round = { roundId: identity[2]!, purpose: identity[1]!, codeFingerprint: source.sha256 };
          const binding = savedRecord(round.roundId);
          const sharedPayload: unknown = JSON.parse(Buffer.from(binding.payload).toString("utf8"));
          expect(sharedPayload).toEqual({
            schema: "ait-acceptance-round/1", ...round, planId: plan.id, planFingerprint: plan.fingerprint,
            sourceRevision: plan.sourceRevision, configurationFingerprint: plan.sources.configurationFingerprint,
            artifacts: plan.sources.artifacts,
          });
          expect(binding.manifest.sources).toContainEqual({
            kind: "configuration", id: "acceptance-round-binding", view: "current", projection: "record",
            state: "loaded", version: { kind: "version", id: second }, sha256: binding.payloadHash,
          });
          const material = record.manifest.sources.find(({ id }) => id === "acceptance-material:" + run.id);
          expect(material).toMatchObject({ kind: "command", state: "loaded", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
          const prerequisites = after.prerequisites.map((runId) => {
            const prerequisite = attempt.find((entry) => entry.runId === runId);
            if (prerequisite === undefined) throw new Error("Missing direct TEST prerequisite " + runId);
            const original = savedRecord(prerequisite.id);
            return { runId, recordId: original.id, payloadHash: original.payloadHash };
          });
          const payload: unknown = JSON.parse(Buffer.from(record.payload).toString("utf8"));
          expect(payload).toEqual({
            schema: "ait-acceptance-result/1", evidence: item, command: run.command, materialFingerprint: material!.sha256,
            roundBinding: { recordId: binding.id, payloadHash: binding.payloadHash }, prerequisites,
          });
          return round;
        };
        const round = roundOf(retained, failedAttempt);
        expect(round).toEqual({ roundId: expect.any(String), purpose: "version.confirm", codeFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
        for (const attempt of [failedAttempt, retried.acceptance.evidence]) {
          for (const item of attempt) expect(roundOf(item, attempt)).toEqual(round);
        }
        const previousRound = roundOf(confirmed.acceptance.evidence[0]!, confirmed.acceptance.evidence);
        expect(previousRound.roundId).not.toBe(round.roundId);
        const independentRound = roundOf(independent.evidence[0]!, independent.evidence);
        expect(independentRound.purpose).toBe("acceptance.run");
        expect(independentRound.roundId).not.toBe(round.roundId);
        expect(e4Data(await readFinalConfirmation({ project, version: second }), "saved effective retry confirmation")?.result).toEqual(retried);
        const { value: secondMerge, documents: promotionReads } = await e4ObserveMerge(project, second, () => merge(retried));
        expect([...new Set(promotionReads)].sort()).toEqual([
          `project-docs/docs/${e3PRD_FILE}`, `project-docs/versions/${second}/${e3PRD_FILE}`,
        ]);
        const secondBinding = secondMerge.binding;
        expect(secondBinding.hostCommit).not.toBe(firstBinding.hostCommit);
        expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(secondBinding.hostCommit);
        expect(git(root.root, ["rev-parse", "refs/tags/" + second])).toBe(secondBinding.docsCommit);
        expect(git(root.root, ["rev-parse", "refs/tags/" + e3VERSION])).toBe(firstBinding.docsCommit);
        expect(e4Data(await readSpecSnapshot({ project, version: firstVersion }), "unchanged published nodes, sources, and artifacts"))
          .toEqual(firstPublished);
        expect(e4Data(await querySpecRelations({ project, version: e3VERSION, target: e3IMPL_ROOT }),
          "unchanged published implementation relations")).toEqual(firstRelations);
        const secondBaseline = await snapshot({ kind: "baseline" });
        expect(secondBaseline.semantic.chunks.find((entry) => entry.id === e3PRD_REQ)?.content).toContain(note);
        expect(fs.readFileSync(path.join(project.cwd, e4IMPL_ARTIFACT), "utf8")).toBe(revisedCode);
        expect(fs.readFileSync(metaPathOf(root, e3VERSION))).toEqual(firstMetadata);
        expectSameDigest(firstLedger, treeDigest(path.join(project.metaRoot, "evidence", e3VERSION)));

        expect(e4Data(await openVersion({ project, version: followup }), "open from latest effective merge"))
          .toMatchObject({ basedOn: second, binding: { codeBase: secondBinding.hostCommit } });
        await e4ExpectFreshBaselineRound(project, followup, secondBaseline);
        e4Data(await executeRevert({ project, target: { kind: "discard", version: followup }, confirm: true }), "discard the unused follow-up");
        const selection = { kind: "merged" as const, version: e3VERSION };
        const preview = e4Data(await planRevert({ project, target: selection }), "preview restore of the higher numbered original");
        expect(preview.binding).toEqual(firstBinding);
        e4Data(await executeRevert({ project, target: selection, confirm: true, expectedFingerprint: preview.fingerprint }), "restore first actual D and C");
        expect(git(root.root, ["rev-parse", "HEAD"])).toBe(firstBinding.docsCommit);
        expect(git(root.cwd, ["rev-parse", "HEAD"])).toBe(firstBinding.hostCommit);
        expect(fs.readFileSync(path.join(project.cwd, e4IMPL_ARTIFACT))).toEqual(firstCode);
        expect(await snapshot({ kind: "baseline" })).toEqual(firstBaseline);
        expect(e4Data(await readLayerConfirmations({
          project, version: e3VERSION, layer: "tdd", projection: "identities",
        }), "restored original TDD confirmation identities")).toEqual(firstTddConfirmations);
        expect(e4Data(await openVersion({ project, version: restoredRound }), "open from restored baseline"))
          .toMatchObject({ basedOn: e3VERSION, binding: { codeBase: firstBinding.hostCommit } });
        await e4ExpectFreshBaselineRound(project, restoredRound, firstBaseline);
        e4Failure(await prepareGeneration({ project, tdd: e3IMPL_FILE }), "TDD_NOT_CONFIRMED");
        for (const layer of ["prd", "fsd", "tdd"] as const) await e4ReviewUnchangedLayer(fixture, restoredRound, layer);
        const restoredDesign = await snapshot({ kind: "version", id: restoredRound });
        expect(restoredDesign.history).toBeNull();
        expect(treeDigest(path.join(root.root, "versions", restoredRound, "tdd"))).toEqual(new Map());
        expect((await e4Prepare(project)).record.target).toBe(e4IMPL_ARTIFACT);
      });
    });
    it("reads saved legacy execution and reuse records when the original machine log is absent", { timeout: 300_000 }, async () => {
      await e4WithEnvironment(async () => {
        const fixture = await e4OpenFixture(), { project } = fixture;
        await e4Design(fixture);
        await e4Generate(fixture);
        const plan = await e4Configure(fixture);
        const first = await e4Confirm(fixture);
        e4ExpectFullPass(plan, first.acceptance);
        e4Data(await mergeVersion({ project, version: e3VERSION, accepted: true,
          confirmationToken: first.confirmationToken }), "historical fixture source merge");
        const second = "v1.1";
        e4Data(await openVersion({ project, version: second }), "historical fixture reference owner");
        const registry = await import("../src/evidence/registry.js");
        const ledger = async (version: string) => e4Data(await registry.readRecords({ project, version,
          kind: "acceptance" }), "read exact acceptance ledger for the historical fixture");
        const append = async (record: import("../src/evidence/registry.js").Record<string>) => {
          const writes = e4Data(registry.proposeRecord({ project, record, existing: await ledger(record.version) }), "materialize historical fixture record");
          e4Data(await commitWriteSet({ writeSet: writes }), "write historical compatibility input");
        };
        // Convert the whole saved confirmation after the genuine source version has merged.
        const archived = await ledger(e3VERSION);
        const finalFile = path.join(project.metaRoot, "spec-confirmations", e3VERSION + ".json");
        const saved = JSON.parse(fs.readFileSync(finalFile, "utf8")) as import("../src/versioning/version-manager.js").FinalConfirmationRecord;
        const oldLog = path.join(fixture.base, "other-machine", "project-docs", ".meta", "acceptance", e3VERSION, "logs", "module.log");
        const logSha256 = e3Sha256("legacy console output, unavailable here");
        const legacyExecutions = saved.result.acceptance.evidence.map((entry) => {
          const physical = archived.records.find((record) => record.id === entry.id)!;
          const execution = JSON.parse(Buffer.from(physical.payload).toString("utf8")) as {
            schema: string; evidence: E4Acceptance.Evidence; command: E4Acceptance.Command; materialFingerprint: string;
          };
          expect(execution.evidence).toEqual(entry);
          const moduleRun = entry.runId === "module_generation";
          const evidence = { ...entry, logRef: moduleRun ? oldLog : null };
          const { schema, command, materialFingerprint } = execution;
          const payload = Buffer.from(JSON.stringify({ schema, evidence, command, materialFingerprint,
            logSha256: moduleRun ? logSha256 : null }));
          const manifest = e4Data(registry.bindSources({ policyVersion: physical.manifest.policyVersion,
            sources: physical.manifest.sources.filter((source) => !source.id.startsWith("acceptance-round:")),
          }), "bind the original sources of a legacy execution");
          return { evidence, materialFingerprint, record: { ...physical, payload, payloadHash: e3Sha256(payload), manifest } };
        });
        const legacyEvidence = legacyExecutions.map((entry) => entry.evidence);
        const ledgerDirectory = path.dirname(path.join(project.cwd, archived.index.path));
        expect(ledgerDirectory).toBe(path.join(project.metaRoot, "evidence", e3VERSION, "acceptance"));
        fs.renameSync(ledgerDirectory, path.join(fixture.base, "current-acceptance-ledger"));
        const legacyRecords = legacyExecutions.map((entry) => entry.record).sort((left, right) =>
          left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
        const writes = e4Data(registry.proposeTransition({ project, existing: await ledger(e3VERSION),
          append: legacyRecords, invalidations: [] }), "materialize the complete legacy ledger");
        e4Data(await commitWriteSet({ writeSet: writes }), "save the legacy execution records");
        const { instanceId, ...request } = saved.request;
        fs.writeFileSync(finalFile, JSON.stringify({ ...saved, schema: "ait-final-confirmation/1",
          request: { ...request, creationMutationId: instanceId }, result: { ...saved.result,
            acceptance: { ...saved.result.acceptance, evidence: legacyEvidence } } }));
        const { evidence: legacyResult, record: original, materialFingerprint } = legacyExecutions
          .find((entry) => entry.evidence.runId === "module_generation")!;
        const pointer = { version: e3VERSION, recordId: original.id, payloadHash: original.payloadHash };
        const referencePayload = { schema: "acceptance-reference/1", source: pointer, original: pointer,
          runId: legacyResult.runId, target: legacyResult.target, sourceFingerprint: legacyResult.sourceFingerprint,
          materialFingerprint, logSha256 };
        const referenceBytes = Buffer.from(JSON.stringify(referencePayload));
        const reference = { ...original, version: second, id: "legacy-reused-module", payload: referenceBytes,
          payloadHash: e3Sha256(referenceBytes) };
        await append(reference);

        const before = e4RepositoryState(fixture.root), beforeEvents = e4ReadEvents(fixture);
        expect(fs.existsSync(oldLog)).toBe(false);
        const view = e4Data(await E4Acceptance.readAcceptanceView({ project, version: e3VERSION,
          mode: "historical" }), "old structured execution without its console file");
        expect(view.check.passed).toBe(true);
        expect(view.evidence).toEqual(legacyEvidence);
        const current = e4Data(await E4Acceptance.readAcceptanceRecords({ project, version: second }), "old saved reuse lookup");
        expect(current.inherited).toHaveLength(1);
        const savedReuse = current.inherited![0]!;
        expect(savedReuse.original).toMatchObject({ id: original.id, version: e3VERSION, payloadHash: original.payloadHash });
        expect(Buffer.from(savedReuse.original.payload)).toEqual(original.payload);
        expect(savedReuse.reference).toMatchObject({ id: reference.id, version: second, payloadHash: reference.payloadHash });
        expect(Buffer.from(savedReuse.reference.payload)).toEqual(referenceBytes);
        expect(savedReuse.evidence).toEqual({ ...legacyResult,
          reason: "Reused from merged baseline " + e3VERSION + " (" + reference.id + ")" });
        expect(e4ReadEvents(fixture)).toEqual(beforeEvents);
        e4ExpectRepositoryState(fixture.root, before);
        expect(fs.existsSync(oldLog)).toBe(false);

        // Bad structured records remain errors even though logs are optional at query time.
        const originalFile = path.join(project.cwd, path.dirname((await ledger(e3VERSION)).index.path), "records", e3Sha256(original.id) + ".json");
        const referenceFile = path.join(project.cwd, path.dirname(current.ledger.index.path), "records", e3Sha256(reference.id) + ".json");
        for (const file of [originalFile, referenceFile]) {
          const bytes = fs.readFileSync(file);
          try {
            fs.appendFileSync(file, "\ninvalid historical data\n");
            const damaged = e4RepositoryState(fixture.root);
            e4Failure(await E4Acceptance.readAcceptanceRecords({ project, version: second }), "SOURCE_INVALID");
            e4ExpectRepositoryState(fixture.root, damaged);
          } finally { fs.writeFileSync(file, bytes); }
        }
        e4ExpectRepositoryState(fixture.root, before);
        const circularId = "legacy-circular-module";
        const circularPayload = Buffer.from(JSON.stringify({ ...referencePayload,
          source: { version: second, recordId: circularId, payloadHash: reference.payloadHash } }));
        await append({ ...reference, id: circularId, payload: circularPayload, payloadHash: e3Sha256(circularPayload),
          recordedAt: new Date(Date.parse(reference.recordedAt) + 1).toISOString() });
        const circularFixture = e4RepositoryState(fixture.root);
        e4Failure(await E4Acceptance.readAcceptanceRecords({ project, version: second }), "SOURCE_INVALID");
        e4ExpectRepositoryState(fixture.root, circularFixture);
        expect(e4ReadEvents(fixture)).toEqual(beforeEvents);
      });
    });
  });

  it("preserves unrelated staged and working content while committing only approved artifacts and specifications", { timeout: 300_000 }, async () => {
    await e4WithEnvironment(async () => {
      const fixture = await e4OpenFixture();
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
      const mergeInput = { project: fixture.project, version: e3VERSION, accepted: true,
        confirmationToken: confirmed.confirmationToken } as const;
      const docsRepo = fixture.root.root;
      const occupiedTag = e3VERSION + "/occupied";
      git(docsRepo, ["tag", occupiedTag]);
      try {
        const beforeFailure = e4RepositoryState(fixture.root);
        const beforeEvents = e4ReadEvents(fixture);
        const rejected = e4Failure(await mergeVersion(mergeInput), "GIT_FAILED");
        expect(rejected.error).toContain("refs/tags/" + e3VERSION);
        expect(rejected.details?.effect).toBe("rolled-back");
        expect(gitTry(docsRepo, ["show-ref", "--verify", "refs/tags/" + e3VERSION])).toBeNull();
        expect(git(docsRepo, ["rev-parse", "refs/tags/" + occupiedTag])).toBe(beforeFailure.docs);
        e4ExpectRepositoryState(fixture.root, beforeFailure);
        expect(e4ReadEvents(fixture)).toEqual(beforeEvents);
        expect(e4Data(await readFinalConfirmation({ project: fixture.project, version: e3VERSION }),
          "same pending confirmation after rollback")?.result).toEqual(confirmed);
      } finally {
        git(docsRepo, ["tag", "-d", occupiedTag]);
      }
      const merged = e4Data(await mergeVersion(mergeInput), "selected merge after removing the tag conflict");
      expect(e3GitBytes(fixture.root.root, ["show", ":user-doc.txt"])).toEqual(docsStage);
      expect(fs.readFileSync(userDocs, "utf8")).toBe("docs working\n");
      expect(e3GitBytes(fixture.root.root, ["ls-tree", "-r", "--name-only", merged.binding.docsCommit!]).toString()).not.toContain("user-doc.txt");
    });
  });

  it("new failed parent evidence supersedes prior success and explicit TDD reopen requires confirmation again", { timeout: 300_000 }, async () => {
    await e4WithEnvironment(async () => {
      const fixture = await e4OpenFixture(); await e4Design(fixture); await e4Generate(fixture);
      const plan = await e4Configure(fixture, { module_generation: "controlled" });
      expect((await e4Run(fixture, plan)).passed).toBe(true);
      fs.writeFileSync(path.join(fixture.base, "fail-module_generation"), "new actual failure\n");
      expect((await e4Run(fixture, plan)).passed).toBe(false);
      e4Failure(await confirmVersion({ project: fixture.project, version: e3VERSION, accepted: true }), "ACCEPTANCE_FAILED");
      fs.rmSync(path.join(fixture.base, "fail-module_generation"));
      expect((await e4Run(fixture, plan)).passed).toBe(true);
      const confirmed = await e4Confirm(fixture);
      e4Data(await reopenLayer({ project: fixture.project, layer: "tdd" }), "explicit design reopen invalidates confirmation");
      const before = e4RepositoryState(fixture.root);
      e4Failure(await mergeVersion({ project: fixture.project, version: e3VERSION, accepted: true,
        confirmationToken: confirmed.confirmationToken }), "CONFIRMATION_REQUIRED");
      e4ExpectRepositoryState(fixture.root, before);
    });
  });
});
