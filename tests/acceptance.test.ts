// [TDD]-acceptance_tests: real lifecycle, independent TEST runs, and ordinary evidence.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { executeOperation } from "../src/api/operations.js";
import type { AcceptanceConfigResult, AcceptancePlan, AcceptanceResult, AcceptanceSetInput, AcceptanceStatus, VersionConfirmResult } from "../src/api/types.js";
import * as Acceptance from "../src/evidence/acceptance.js";
import * as Registry from "../src/evidence/registry.js";
import * as VersionOwner from "../src/versioning/version-manager.js";
import { commitWriteSet } from "../src/foundation/io.js";
import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import type * as Protocol from "../src/protocol/types.js";
import { encodeIndexedGraph, type Specs } from "../src/doc-model/schemas.js";
import { initializeProject } from "../src/init/init-manager.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { applyLayerDecision, confirmLayer, reopenLayer, reviewLayer, type Discussion } from "../src/new-model/model-manager.js";
import { confirmVersion, openVersion, readVersionSnapshot } from "../src/versioning/version-manager.js";
import { mergeVersion } from "../src/versioning/merge-engine.js";
import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";
import { executeRevert, planRevert } from "../src/versioning/recovery.js";
import { readGenerationRecords } from "../src/orchestration/generation-receipts.js";
import {
  createLifecycleWorkspace, directModuleCoverage, git, graph, isolatedGitEnvironment, sessionTestProgram,
  managedRunnerCommand, node, ordinaryProjectRoot, readTrace, writeFile, type LifecycleWorkspace,
} from "./fixtures/lifecycle.js";

const ORIGINAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = "v1.0";
const NEXT_VERSION = "v1.1";
const THIRD_VERSION = "v1.2";
const REQUEST = "建立具有独立单元、叶模块、父模块和根双场景的真实分层验收，并保留真实退出结果与普通证据。";
const IMPL_FILE = "tdd/[TDD]-acceptance_fixture_engine.md";
const IMPL_ROOT = "[TDD]-acceptance_fixture_engine";
const IMPL_TEST = `${IMPL_ROOT}:TEST`;
const IMPL_ARTIFACT = "src/engine.cjs";
const DIRECT_GROUPS: Readonly<Record<string, string>> = {
  module_leaf: "Leaf total [0]",
  module_leaf_contract: "Leaf API & 错误",
  root_dogfood: "Root dogfood",
  root_system_contract: "Root contract",
  root_contract_followup: "Root contract follow-up",
  unit_normalizer: "Normalizer API",
};
const PREPARATION_NAME = "fixture-data";
const PREPARATION_SCRIPT = "scripts/prepare 测试 & data.cjs";
const PREPARATION_ARGUMENT = "示例 数据 & fixtures.json";
const INTERRUPTED_RUN = "module_parent";
const INTERRUPTION_HOLD = "hold-module_parent";
const INTERRUPTION_READY = "ready-module_parent";
const RUNNER_TIMEOUT_MS = 30_000;
type SharedRunner = Extract<AcceptanceSetInput, { runner: unknown }>["runner"];
const SHARED_RUNNER: SharedRunner = {
  protocol: "ait-test-runner/1",
  file: ["node", "{file}", "{runId}"],
  group: ["node", "{file}", "{runId}", "{group}"],
  list: ["node", "{file}", "--list-groups"],
  session: ["node", "{file}", "--session"],
  prepare: { [PREPARATION_NAME]: ["node", PREPARATION_SCRIPT, PREPARATION_ARGUMENT] },
  timeoutMs: RUNNER_TIMEOUT_MS,
};

const mutableOs = createRequire(import.meta.url)("node:os") as typeof os;
let sequence = 0;
let fixtureInProgress = false;
let fixtureTimedOut = false;
interface SandboxObservation {
  base: string; home: string; cwd: string; completed: boolean; settled: boolean; retained: boolean;
}
let currentSandboxes: SandboxObservation[] = [];

function recordSandboxEvidence(sandbox: SandboxObservation, stage: string, detail: Record<string, unknown> = {}): void {
  try {
    fs.appendFileSync(path.join(sandbox.base, "fixture-evidence.jsonl"), JSON.stringify({
      at: new Date().toISOString(), stage, ...sandbox, ...detail,
    }) + "\n");
  } catch (error) {
    console.error(JSON.stringify({ acceptanceFixture: sandbox.base, home: sandbox.home, retained: true,
      evidenceWriteError: error instanceof Error ? error.message : String(error) }));
  }
}

beforeEach(() => {
  if (fixtureTimedOut || fixtureInProgress) throw new Error("Prior acceptance fixture is still retained after timeout; its original environment cannot be replaced");
  currentSandboxes = [];
});
afterEach((context) => {
  const result = context.task.result;
  const timedOut = result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (result?.state !== "fail" && !timedOut) return;
  // Vitest races the callback against its timeout without cancelling it. Mark
  // the actual runner result before late callback completion can clean up.
  if (timedOut) fixtureTimedOut = true;
  for (const sandbox of currentSandboxes) {
    if (!fs.existsSync(sandbox.base)) continue;
    sandbox.retained = true;
    recordSandboxEvidence(sandbox, timedOut ? "vitest-timeout-retained" : "vitest-failure-retained", {
      test: context.task.name, errors: result?.errors?.map((error) => error.message) ?? [],
    });
    console.error(JSON.stringify({ acceptanceFixture: sandbox.base, home: sandbox.home, cwd: sandbox.cwd,
      retained: true, timedOut, evidence: path.join(sandbox.base, "fixture-evidence.jsonl") }));
  }
});

function digest(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function id(prefix: string): string { return `${prefix}-${++sequence}-${randomUUID()}`; }
function data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: ${result.code}: ${result.error}\n${JSON.stringify(result.details)}`);
  return result.data;
}
function failure<T>(result: Protocol.Result<T>, code?: Protocol.ErrorCode): Protocol.Failure {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected a rejected operation");
  if (code !== undefined) expect(result.code).toBe(code);
  expect(result.details?.issues.length).toBeGreaterThan(0);
  return result;
}
function originalState(): { head: string; index: string | null; files: [string, string][] } {
  const files = git(ORIGINAL_ROOT, ["ls-files", "-co", "--exclude-standard", "-z"]).split("\0").filter(Boolean).sort();
  const index = path.resolve(ORIGINAL_ROOT, git(ORIGINAL_ROOT, ["rev-parse", "--git-path", "index"]));
  return { head: git(ORIGINAL_ROOT, ["rev-parse", "HEAD"]), index: fs.existsSync(index) ? digest(fs.readFileSync(index)) : null,
    files: files.map((relative) => {
      const absolute = path.join(ORIGINAL_ROOT, relative);
      if (!fs.existsSync(absolute)) return [relative, "absent"];
      const stat = fs.lstatSync(absolute);
      return [relative, stat.isSymbolicLink() ? `link:${fs.readlinkSync(absolute)}` : stat.isFile() ? digest(fs.readFileSync(absolute)) : "directory"];
    }) };
}
const ORIGINAL_BEFORE = originalState();
afterAll(() => { expect(originalState()).toEqual(ORIGINAL_BEFORE); });

interface Module {
  root: string; file: string; responsibility: string; localResponsibility?: string; test: string;
  testRoot: string; testFile: string; artifact: string; quality: string; runs: string[];
}
interface Sandbox { base: string; home: string; project: Protocol.ProjectContext; }
type SandboxAllocation = Pick<LifecycleWorkspace, "base" | "home" | "project" | "env">;
interface Fixture extends Sandbox { modules: Module[]; baseline: Specs.MutationSnapshot; }
interface Event { runId: string; pid: number; nonce: string; cwd: string; marker: string | null; startedAt?: number; testFile?: string; }
interface ChildFinish { runId: string; nonce: string; finishedAt: number; releaseNonce?: string; }
interface ToolStart { testFile: string; pid: number; }
type Behavior = { mode?: "controlled" | "delay" | "exit" | "json";
  exitCode?: number; waitMs?: number; timeoutMs?: number; report?: unknown; reporter?: "split"; env?: Record<string, string>; };

function outsideOriginalRoot(target: string): boolean {
  const relative = path.relative(ORIGINAL_ROOT, path.resolve(target));
  return path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`);
}
function removeOwned(base: string): void {
  const resolved = path.resolve(base);
  const tempRoot = path.resolve(os.tmpdir());
  expect(path.dirname(resolved).toLowerCase()).toBe(tempRoot.toLowerCase());
  expect(path.basename(resolved)).toMatch(/^ait-acceptance-test-/);
  expect(outsideOriginalRoot(resolved)).toBe(true);
  fs.rmSync(resolved, { recursive: true, force: true });
}
function createBlankSandbox(base = fs.mkdtempSync(path.join(os.tmpdir(), "ait-acceptance-test-"))): SandboxAllocation {
  const home = path.join(base, "home");
  const cwd = path.join(base, "project 空格 space");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd);
  const docsRoot = path.join(cwd, "project-docs", "docs");
  const metaRoot = path.join(cwd, "project-docs", ".meta");
  return { base, home, project: { cwd, docsRoot, metaRoot }, env: isolatedGitEnvironment(home) };
}
async function withSandbox<T>(work: (sandbox: Sandbox) => Promise<T>,
  allocate: () => SandboxAllocation = () => createLifecycleWorkspace({ initializeGit: false })): Promise<T> {
  if (fixtureInProgress || fixtureTimedOut) throw new Error("A previous timed-out fixture is still active; its environment must be preserved");
  const { base, home, project, env } = allocate();
  fixtureInProgress = true;
  const { cwd } = project;
  const observation: SandboxObservation = { base, home, cwd, completed: false, settled: false, retained: false };
  currentSandboxes.push(observation);
  const homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home); syncBuiltinESMExports();
  const previous = new Map<string, string | undefined>();
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(env)])) {
    const value = env[key];
    if (process.env[key] === value) continue;
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  let complete = false;
  try { const result = await work({ base, home, project }); complete = true; observation.completed = true; return result; }
  catch (error) {
    observation.retained = true;
    const message = error instanceof Error ? error.message : String(error);
    recordSandboxEvidence(observation, "callback-failed-retained", { error: message });
    console.error(JSON.stringify({ acceptanceFixture: base, home, cwd, retained: true, error: message })); throw error;
  }
  finally {
    observation.settled = true;
    if (fixtureTimedOut) {
      observation.retained = true;
      recordSandboxEvidence(observation, "callback-settled-after-timeout", { retained: true });
    } else {
      homeSpy.mockRestore(); syncBuiltinESMExports();
      for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      try { if (complete && !observation.retained) removeOwned(base); }
      finally { fixtureInProgress = false; }
    }
  }
}
function add(chunk: string, file: string, content: string, after: string | null): Specs.Decision {
  return { id: chunk, action: "add", content, placement: { file, after }, reason: "明确建立当前文件的实际职责、测试或场景。" };
}
function fsdChunk(chunk: string, title: string, api = ""): string {
  return `<!-- @id:${chunk} -->\n## ${title}\n本模块按真实输入验证组合结果、拒绝和正常错误处理。\n### 对外接口\n${api}\n`;
}
function tddChunk(chunk: string, target: string, title: string): string {
  return `<!-- @id:${chunk} -->\n## ${title}\n\`\`\`yaml\ntarget_file: ${target}\n\`\`\`\n实际验证文件内容、独立进程、失败退出与来源变化，不复制其他模块结果。\n`;
}
async function apply(fixture: Fixture, layer: Protocol.Layer, scope: Parameters<typeof reviewLayer>[0]["scope"],
  change: Specs.ChangeSet | ((input: Discussion["input"]) => Specs.ChangeSet),
  includedSources: Specs.Chunk[] = [], request: string = REQUEST): Promise<Discussion["input"]> {
  const selection = includedSources.length === 0 ? {} : { includeChunks: includedSources.map((chunk) => chunk.id) };
  const discussion = data(await reviewLayer({ project: fixture.project, layer, request, scope, ...selection }), `${layer} discuss`);
  for (const source of includedSources) {
    const item = discussion.input.items.find((entry) => entry.view === "current" && entry.state === "active" &&
      (entry.projection === "full" && entry.source.chunk === source.id || entry.projection === "document" && entry.coveredChunks.some((covered) => covered.chunk === source.id)));
    expect(item, `Complete current discussion source ${source.id}`).toBeDefined();
    if (item === undefined) throw new Error(`Missing actual current discussion source ${source.id}`);
    if (item.projection === "document") {
      expect(item.coveredChunks).toContainEqual(source.source); expect(item.content).toContain(source.content);
    } else { expect(item.source).toEqual(source.source); expect(item.content).toBe(source.content); }
  }
  const changes = typeof change === "function" ? change(discussion.input) : change;
  data(await applyLayerDecision({ project: fixture.project, layer, request, contextToken: discussion.contextToken,
    changes, ...selection }), `${layer} apply`);
  return discussion.input;
}
type FixtureGraph = "ait-specgraph/1" | "ait-specgraph/2";

async function initialize(sandbox: Sandbox, format: FixtureGraph = "ait-specgraph/2"): Promise<Specs.MutationSnapshot> {
  const initialized = data(await initializeProject({ cwd: sandbox.project.cwd,
    entrypoint: { nodePath: process.execPath, binPath: path.join(ORIGINAL_ROOT, "dist", "src", "bin.js") } }), "initialize actual project owner");
  expect(initialized.projectModel).toBe("spec-evolution/1");
  if (format === "ait-specgraph/1") {
    // Seed the empty historical envelope before committing the sandbox baseline.
    const graphBytes = data(encodeIndexedGraph({
      nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
    }), "encode the canonical historical acceptance graph");
    fs.writeFileSync(path.join(sandbox.project.metaRoot, "specgraph.yaml"), graphBytes);
  }
  fs.writeFileSync(path.join(sandbox.project.cwd, ".gitignore"), "project-docs/\n");
  for (const root of [sandbox.project.cwd, path.join(sandbox.project.cwd, "project-docs")]) {
    if (!fs.existsSync(path.join(root, ".git"))) { git(root, ["init"]); git(root, ["symbolic-ref", "HEAD", "refs/heads/main"]); }
    git(root, ["add", "-A"]);
    if (git(root, ["status", "--porcelain"]).length > 0) git(root, ["commit", "-m", "isolated acceptance baseline"]);
    expect(path.resolve(git(root, ["rev-parse", "--show-toplevel"])).toLowerCase()).toBe(path.resolve(root).toLowerCase());
  }
  const baseline = data(await readMutationSnapshot({ project: sandbox.project, version: { kind: "baseline" } }), "read actual initialized baseline");
  expect(baseline.semantic.graphSchema ?? "ait-specgraph/1").toBe(format);
  return baseline;
}
function moduleDefinitions(depth: 1 | 3, rootRuns: string[], format: FixtureGraph): Module[] {
  const names = depth === 1 ? ["root"] : ["root", "parent", "leaf"];
  return names.map((name, index) => {
    const root = `[FSD]-acceptance_fixture${index === 0 ? "" : index === 1 ? "-parent" : "-parent-leaf"}`;
    const responsibility = `${root}:${index === names.length - 1 ? "engine" : index === 0 ? "parent" : "leaf"}`;
    const testRoot = `[TDD]-acceptance_fixture_${name}_test`;
    return { root, file: `fsd/${root}.md`, responsibility,
      ...(format === "ait-specgraph/2" && name === "parent" ? { localResponsibility: `${root}:local_label` } : {}),
      test: `${root}:TEST`, testRoot, testFile: `tdd/${testRoot}.md`,
      artifact: format === "ait-specgraph/2" && name === "leaf" ? "tests/叶 模块 & total.test.cjs" : `tests/${name}.test.cjs`, quality: `quality_${name}`, runs: index === 0 ? rootRuns : [`module_${name}`] };
  });
}
function directCoverage(module: Module, childTests: string[] = [], unitTargets: string[] = []): Specs.TestCoverage {
  const coverage = directModuleCoverage(module, childTests, unitTargets);
  if (module.localResponsibility !== undefined) coverage.subjects.push(module.localResponsibility);
  return { ...coverage, requiredRuns: coverage.requiredRuns.map((run) => ({ ...run, execution: directExecution(run.id, module.test) })) };
}

function directExecution(runId: string, owner: string): Specs.TestRunExecution {
  const group = DIRECT_GROUPS[runId];
  return {
    select: group === undefined ? "file" : { group },
    ...(runId === "root_contract_followup" ? { after: [{ test: owner, run: "root_system_contract" }] } : {}),
    ...(["module_leaf", "unit_parent_label", "root_dogfood"].includes(runId) ? { prepare: [PREPARATION_NAME] } : {}),
  };
}

function saveSharedRunner(fixture: Fixture, runner: SharedRunner = SHARED_RUNNER): Promise<AcceptanceConfigResult> {
  return executeOperation(fixture.project.cwd, "acceptance.set", { runner }) as Promise<AcceptanceConfigResult>;
}

function observedDirectTestProgram(scenarios: Record<string, string>): string {
  return String.raw`
if (process.argv[2] !== '--list-groups') {
  const fs = require('node:fs');
  const path = require('node:path');
  const testFile = path.relative(process.cwd(), __filename).split(path.sep).join('/');
  fs.appendFileSync('tool-starts.jsonl', JSON.stringify({ testFile, pid: process.pid }) + '\n');
}
` + sessionTestProgram(scenarios, DIRECT_GROUPS);
}

const HOLD_DIRECT_RUN = String.raw`
const hold = 'hold-' + runId;
if (fs.existsSync(hold)) {
  const ready = 'ready-' + runId;
  fs.writeFileSync(ready + '.tmp', event.nonce);
  fs.renameSync(ready + '.tmp', ready);
  const deadline = Date.now() + 120_000;
  while (fs.existsSync(hold)) {
    signal.throwIfAborted();
    assert.ok(Date.now() < deadline, 'fixture hold was not released');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
`;

function writeFixturePreparation(fixture: Fixture): void {
  writeFile(fixture.project.cwd, PREPARATION_SCRIPT, [
    "const fs = require('node:fs');",
    "const assert = require('node:assert/strict');",
    "const argument = process.argv[2];",
    "assert.deepEqual(process.argv.slice(2), [" + JSON.stringify(PREPARATION_ARGUMENT) + "]);",
    "const exitCode = fs.existsSync('fail-preparation') ? 19 : 0;",
    "if (exitCode === 0) fs.writeFileSync(argument, JSON.stringify({ prepared: true }));",
    "fs.appendFileSync('preparation-events.jsonl', JSON.stringify({ argument, exitCode, finishedAt: Date.now() }) + '\\n');",
    "process.exitCode = exitCode;",
    "",
  ].join("\n"));
}
function reviewSubmission(context: ReturnType<typeof buildInterfaceReviewContext> extends Protocol.Result<infer T> ? T : never): InterfaceReviewSubmission {
  return { protocol: "interface-review/1", mutationId: id("acceptance-review"), requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "acceptance-fixture-interface-review" }, items: context.targets.map((target) => {
      const source = context.sources.find((entry) => entry.chunk_id === target.target_chunk);
      if (source === undefined) throw new Error(`Missing actual interface source ${target.target_chunk}`);
      const line = source.content.split("\n").findIndex((entry) => entry.includes("export function"));
      const api = /export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];
      if (line < 0 || api === undefined) throw new Error("Fixture contract does not expose a callable function");
      const anchor = { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
      return { targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
        checks: target.criteria.map((criterion) => ({ criterion, verdict: "supported" as const, rationale: `${criterion} 由本次实际接口的输入、结果、拒绝和顺序支持。`, anchors: [anchor] })),
        scenarios: target.required_scenario_kinds.map((kind, index) => ({ id: `${kind}_${index}`, kind, api,
          inputJson: JSON.stringify(kind === "invalid_input" ? 42 : kind === "state_boundary" ? "state-boundary" : kind === "failure_recovery" ? "io-failure" : "input"),
          expectedResultJson: JSON.stringify(kind === "success" || kind === "compatibility" ? "ok" : { settled: "rejected", error: { code: kind === "failure_recovery" ? "READ_FAILED" : kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR" } }),
          continuation: kind === "success" || kind === "compatibility" ? "读取字符串结果并继续核对当前版本。" : "按稳定错误码停止当前调用；修正输入后重新发起普通调用。", basis: [anchor] })) };
    }) };
}
const IMPLEMENTATION = String.raw`module.exports.sum = (a, b) => { if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('numbers required'); return a + b; };
for (const name of ['layer0', 'layer1', 'layer2']) module.exports[name] = async (input) => {
  if (typeof input !== 'string') throw Object.assign(new TypeError('string required'), { code: 'USAGE_ERROR' });
  if (input === 'state-boundary') throw Object.assign(new Error('phase is closed'), { code: 'PHASE_NOT_OPEN' });
  if (input === 'io-failure') throw Object.assign(new Error('fixture input cannot be read'), { code: 'READ_FAILED' });
  return 'ok';
};
`;
const REVISED_IMPLEMENTATION = IMPLEMENTATION.replace("typeof a !== 'number' || typeof b !== 'number'",
  "![a, b].every((value) => typeof value === 'number')");
const TEST_PROGRAM = String.raw`const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { sum, layer0, layer1, layer2 } = require('../src/engine.cjs');
if (typeof globalThis.test === 'function') {
  globalThis.test('root_dogfood actual sum through the installed Vitest runner', () => {
    assert.equal(sum(2, 3), 5);
    fs.appendFileSync(path.join(process.cwd(), 'run-events.jsonl'), JSON.stringify({ runId: 'root_dogfood', pid: process.pid, nonce: randomUUID(), cwd: process.cwd(), marker: process.env.AIT_TEST_MARKER || null }) + '\n');
    fs.appendFileSync(path.join(process.cwd(), 'vitest-cases.jsonl'), JSON.stringify('sum') + '\n');
  });
  globalThis.test('root_dogfood actual rejected input through the installed Vitest runner', () => {
    assert.throws(() => sum('2', 3), TypeError);
    fs.appendFileSync(path.join(process.cwd(), 'vitest-cases.jsonl'), JSON.stringify('rejected-input') + '\n');
  });
} else {
const runId = process.argv[2];
const behavior = JSON.parse(process.argv[3] || '{}');
if (process.argv.includes('--historical-control') && runId === 'root_dogfood') behavior.mode = 'controlled';
if (process.argv.includes('--continuity-control')) behavior.mode = 'controlled';
const scheduleProbe = process.argv.includes('--schedule-probe');
(async () => {
assert.equal(sum(2, 3), 5);
const api = runId.includes('leaf') ? layer2 : runId.includes('parent') ? layer1 : layer0;
assert.equal(await api('input'), 'ok');
await assert.rejects(api(42), { code: 'USAGE_ERROR' });
await assert.rejects(api('state-boundary'), { code: 'PHASE_NOT_OPEN' });
await assert.rejects(api('io-failure'), { code: 'READ_FAILED' });
if (runId === 'unit_engine' && path.basename(__filename) === 'leaf.test.cjs') {
  assert.equal(await layer2('input'), 'ok');
  await assert.rejects(layer2(42), { code: 'USAGE_ERROR' });
}
if (runId === 'root_system_contract') assert.throws(() => sum('2', 3), TypeError);
else if (runId === 'root_dogfood') assert.deepEqual([sum(1, 2), sum(3, 4)], [3, 7]);
else if (runId === 'module_parent') assert.equal(sum(sum(1, 2), 4), 7);
else if (runId === 'module_leaf') assert.equal(sum(-3, 3), 0);
const event = { runId, pid: process.pid, nonce: randomUUID(), cwd: process.cwd(), marker: process.env.AIT_TEST_MARKER || null };
if (scheduleProbe) event.startedAt = Date.now();
fs.appendFileSync(path.join(process.cwd(), 'run-events.jsonl'), JSON.stringify(event) + '\n');
const failureControl = path.join(process.cwd(), 'fail-' + runId);
if (scheduleProbe) {
  let releaseNonce;
  process.once('exit', () => {
    const finished = { runId, nonce: event.nonce, releaseNonce, finishedAt: Date.now() };
    fs.appendFileSync(path.join(process.cwd(), 'run-finishes.jsonl'), JSON.stringify(finished) + '\n');
  });
  if (fs.existsSync(path.join(process.cwd(), 'hold-' + runId))) {
    const ready = path.join(process.cwd(), 'ready-' + runId);
    fs.writeFileSync(ready + '.tmp', event.nonce);
    fs.renameSync(ready + '.tmp', ready);
    const release = path.join(process.cwd(), 'release-' + runId);
    while (!fs.existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 20));
    releaseNonce = fs.readFileSync(release, 'utf8');
    assert.equal(releaseNonce, event.nonce);
  }
  if (fs.existsSync(failureControl) && fs.readFileSync(failureControl, 'utf8') === 'timeout\n') {
    // A broken managed timer should fail without leaving the fixture child alive.
    await new Promise((resolve) => setTimeout(resolve, 30_000));
    throw new Error('Managed timeout did not stop the waiting scenario');
  }
}
if (behavior.mode === 'delay') await new Promise((resolve) => setTimeout(resolve, behavior.waitMs));
if (behavior.mode === 'exit') { process.stderr.write('requested failure\n'); process.exitCode = behavior.exitCode || 9; }
else if (behavior.mode === 'controlled' && fs.existsSync(failureControl)) {
  process.stderr.write('controlled failure\n'); process.exitCode = 7;
}
else if (behavior.mode === 'json') process.stdout.write(JSON.stringify(behavior.report));
else process.stdout.write('scenario=' + runId + ' assertions=passed\n');
})().catch((error) => { console.error(error); process.exitCode = 1; });
}
`;

async function openFixtureDesign(sandbox: Sandbox, depth: 1 | 3, rootRuns: string[], format: FixtureGraph): Promise<Fixture> {
  const baseline = await initialize(sandbox, format);
  const modules = moduleDefinitions(depth, rootRuns, format);
  if (format === "ait-specgraph/2") modules.at(-1)!.runs.push("module_leaf_contract");
  const fixture = { ...sandbox, baseline, modules };
  expect(data(await openVersion({ project: fixture.project, version: VERSION }), "open actual version").phase).toBe("empty");
  if (format === "ait-specgraph/2") {
    const registered = await saveSharedRunner(fixture);
    expect(registered.layered).toMatchObject({ version: VERSION, required_runs: [], plan: null, evidence: [] });
    writeFixturePreparation(fixture);
  }
  const prdRoot = "[PRD]-acceptance_fixture", requirement = `${prdRoot}:layered_runs`, prdFile = `prd/${prdRoot}.md`;
  const prdGraph = graph(); prdGraph.nodes.set.push(node(prdRoot, prdFile, "prd", null, "root"), node(requirement, prdFile, "prd", prdRoot, "responsibility"));
  await apply(fixture, "prd", { kind: "prd", file: prdFile }, { graph: prdGraph, decisions: [
    add(prdRoot, prdFile, `<!-- @id:${prdRoot} -->\n## 分层验收产品边界\n维护每层独立运行、当前来源和真实失败结果。\n`, null),
    add(requirement, prdFile, `<!-- @id:${requirement} -->\n## 分层验收需求\n**用户故事:** 作为维护者，我希望每个必需run独立完成，以便父层不借用子层成功。\n#### 验收标准\n1. WHEN 验收实际运行 THEN 系统 SHALL 核对每个run、结构化退出状态和当前来源。\n`, prdRoot),
  ] });
  expect(data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm actual PRD").phase).toBe("prd-confirm");
  for (let index = 0; index < modules.length; index += 1) {
    const current = modules[index]!, parent = modules[index - 1]; const change = graph();
    change.nodes.set.push(node(current.root, current.file, "fsd", null, "root"), node(current.responsibility, current.file, "fsd", current.root, "responsibility"), node(current.test, current.file, "fsd", current.root, "test"));
    if (parent === undefined) {
      change.add.push({ src: prdRoot, dst: current.root, rel: "derives" });
      if (format === "ait-specgraph/1") change.add.push({ src: requirement, dst: current.responsibility, rel: "derives" });
    } else {
      change.add.push({ src: parent.responsibility, dst: current.root, rel: "decomposes" });
    }
    if (format === "ait-specgraph/2") {
      change.artifactBindings.set.push({ owner: current.test, target: current.artifact });
      change.testCoverage.set.push(directCoverage(current));
      if (parent !== undefined) change.testCoverage.set.push(directCoverage(parent, [current.test]));
    }
    const api = `export function layer${index}(input: string): Promise<string>;`;
    const decisions = [add(current.root, current.file, fsdChunk(current.root, "实际模块根"), null),
      add(current.responsibility, current.file, fsdChunk(current.responsibility, "实际组合职责", api), current.root)];
    if (current.localResponsibility !== undefined) {
      const local = current.localResponsibility;
      change.nodes.set.push(node(local, current.file, "fsd", current.root, "responsibility"));
      decisions.push(add(local, current.file, fsdChunk(local, "直属标签格式化"), current.responsibility));
    }
    decisions.push(add(current.test, current.file, fsdChunk(current.test, "TEST 独立模块场景"), current.localResponsibility ?? current.responsibility));
    await apply(fixture, "fsd", parent === undefined ? { kind: "fsd", file: current.file, parent: prdRoot } : { kind: "decompose", file: current.file, parent: parent.responsibility, childRoot: current.root }, {
      graph: change, decisions });
  }
  const fsd = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: VERSION } }), "actual FSD source");
  const reviews = data(await readInterfaceReviewRecords({ project: fixture.project, version: VERSION }), "actual review ledger");
  const context = data(buildInterfaceReviewContext({ snapshot: fsd.semantic, existing: reviews.records }), "actual review context");
  expect(data(await confirmLayer({ project: fixture.project, layer: "fsd", review: reviewSubmission(context) }), "confirm actual FSD").phase).toBe("fsd-confirm");
  return fixture;
}

async function makeFixture(sandbox: Sandbox, depth: 1 | 3 = 3,
  rootRuns = ["root_dogfood", "root_system_contract"]): Promise<Fixture> {
  const fixture = await openFixtureDesign(sandbox, depth, rootRuns, "ait-specgraph/1");
  const { modules } = fixture;
  for (let index = 0; index < modules.length; index += 1) {
    const current = modules[index]!, child = modules[index + 1]; const change = graph();
    const scenarios = current.runs.map((run) => `${current.testRoot}:${run}`); const qualityTest = `${current.testRoot}:TEST`;
    change.nodes.set.push(node(current.testRoot, current.testFile, "tdd", null, "root"), ...scenarios.map((chunk) => node(chunk, current.testFile, "tdd", current.testRoot, "responsibility")), node(qualityTest, current.testFile, "tdd", current.testRoot, "test"));
    change.add.push({ src: current.test, dst: current.testRoot, rel: "details" });
    change.artifactBindings.set.push({ tdd: current.testFile, owner: current.testRoot, target: current.artifact });
    change.testCoverage.set.push({ test: qualityTest, kind: "unit", subjects: [current.testRoot], testTdds: [current.testFile], childTests: [], unitTargets: [], requiredRuns: [{ id: current.quality, testTdd: current.testFile, scenario: null }] },
      { test: current.test, kind: "module", subjects: [current.responsibility], testTdds: [current.testFile], childTests: child === undefined ? [] : [child.test], unitTargets: [],
        requiredRuns: current.runs.map((run) => ({ id: run, testTdd: current.testFile, scenario: qualityTest })) });
    const chunks = [current.testRoot, ...scenarios, qualityTest];
    await apply(fixture, "tdd", { kind: "tdd", file: current.testFile, parent: current.test }, { graph: change,
      decisions: chunks.map((chunk, chunkIndex) => add(chunk, current.testFile, tddChunk(chunk, current.artifact, chunk.endsWith(":TEST") ? "TEST 真实测试制品质量" : "独立模块运行场景"), chunks[chunkIndex - 1] ?? null)) });
  }
  const leaf = modules[modules.length - 1]!; const implementationGraph = graph();
  implementationGraph.nodes.set.push(node(IMPL_ROOT, IMPL_FILE, "tdd", null, "root"), node(IMPL_TEST, IMPL_FILE, "tdd", IMPL_ROOT, "test"));
  implementationGraph.add.push({ src: leaf.responsibility, dst: IMPL_ROOT, rel: "details" });
  implementationGraph.artifactBindings.set.push({ tdd: IMPL_FILE, owner: IMPL_ROOT, target: IMPL_ARTIFACT });
  implementationGraph.testCoverage.set.push({ test: IMPL_TEST, kind: "unit", subjects: [IMPL_ROOT], testTdds: [leaf.testFile], childTests: [], unitTargets: [], requiredRuns: [{ id: "unit_engine", testTdd: leaf.testFile, scenario: null }] },
    { test: leaf.test, kind: "module", subjects: [leaf.responsibility], testTdds: [leaf.testFile], childTests: [], unitTargets: [IMPL_TEST], requiredRuns: leaf.runs.map((run) => ({ id: run, testTdd: leaf.testFile, scenario: `${leaf.testRoot}:TEST` })) });
  await apply(fixture, "tdd", { kind: "tdd", file: IMPL_FILE, parent: leaf.responsibility }, { graph: implementationGraph, decisions: [
    add(IMPL_ROOT, IMPL_FILE, tddChunk(IMPL_ROOT, IMPL_ARTIFACT, "完整实现文件设计"), null), add(IMPL_TEST, IMPL_FILE, tddChunk(IMPL_TEST, IMPL_ARTIFACT, "TEST 文件单元标准"), IMPL_ROOT)] });
  // All following decisions consume the same untouched test bodies.
  const testDesign = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: VERSION } }), "current test designs");
  // A prior birth cannot discharge the later influence from coverage changes.
  for (const current of modules) {
    await apply(fixture, "tdd", { kind: "tdd", file: current.testFile, parent: current.test }, { graph: graph(), decisions: [] },
      testDesign.semantic.chunks.filter((chunk) => chunk.file === current.testFile));
  }
  expect(data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm actual TDD").phase).toBe("tdd-confirm");
  for (const [file, target, content] of [[IMPL_FILE, IMPL_ARTIFACT, IMPLEMENTATION], ...modules.map((current) => [current.testFile, current.artifact, TEST_PROGRAM])]) {
    const prepared = data(await prepareGeneration({ project: fixture.project, tdd: file! }), "actual generation delivery");
    if (prepared.mode !== "prepare") throw new Error("Generation returned a receipt before writing an artifact");
    writeFile(fixture.project.cwd, target!, content!);
    const receipt = data(await completeGeneration({ project: fixture.project, generationToken: prepared.delivery.token, changedFiles: [target!] }), "actual generated result");
    expect(receipt.mode).toBe("result");
  }
  expect(data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: VERSION } }), "actual generation records").check.passed).toBe(true);
  return fixture;
}
const DIRECT_IMPLEMENTATIONS = [
  { owner: IMPL_ROOT, file: IMPL_FILE, target: IMPL_ARTIFACT, run: "unit_engine", test: "tests/unit-engine.test.cjs",
    program: IMPLEMENTATION, assertion: "const { sum } = require('../src/engine.cjs'); assert.equal(sum(2, 3), 5); assert.throws(() => sum('2', 3), TypeError);" },
  { owner: "[TDD]-acceptance_fixture_normalizer", file: "tdd/[TDD]-acceptance_fixture_normalizer.md", target: "src/normalizer.cjs",
    run: "unit_normalizer", test: "tests/unit-normalizer.test.cjs", program: "module.exports = (value) => value.trim();\n",
    assertion: "const normalize = require('../src/normalizer.cjs'); assert.equal(normalize('  label  '), 'label'); assert.throws(() => normalize(42), TypeError);" },
  { owner: "[TDD]-acceptance_fixture_parent_label", file: "tdd/[TDD]-acceptance_fixture_parent_label.md", target: "src/parent-label.cjs",
    run: "unit_parent_label", test: "tests/unit-parent-label.test.cjs",
    program: "module.exports = (value) => '[' + value.trim() + ']';\n",
    assertion: "const label = require('../src/parent-label.cjs'); assert.equal(label('  parent  '), '[parent]'); assert.throws(() => label(42), TypeError);" },
];

async function makeDirectFixture(sandbox: Sandbox): Promise<Fixture> {
  const fixture = await openFixtureDesign(sandbox, 3, ["root_dogfood", "root_system_contract", "root_contract_followup"], "ait-specgraph/2");
  const [root, parent, leaf] = fixture.modules as [Module, Module, Module];
  const parentResponsibility = parent.localResponsibility;
  if (parentResponsibility === undefined) throw new Error("Parent fixture has no direct responsibility");
  const leafUnits: string[] = [];
  const tddScopes: Parameters<typeof reviewLayer>[0]["scope"][] = [];
  const products: { owner: string; file: string; target: string; content: string }[] = [];
  for (const { owner, file, target, run, test, program, assertion } of DIRECT_IMPLEMENTATIONS) {
    const unit = owner + ":TEST";
    const ownsParentUnit = run === "unit_parent_label";
    const responsibility = ownsParentUnit ? parentResponsibility : leaf.responsibility;
    const scope = { kind: "tdd", file, parent: responsibility } as const;
    tddScopes.push(scope);
    if (!ownsParentUnit) leafUnits.push(unit);
    const coverage = ownsParentUnit ? directCoverage(parent, [leaf.test], [unit]) : directCoverage(leaf, [], leafUnits);
    const change = graph();
    change.nodes.set.push(node(owner, file, "tdd", null, "root"), node(unit, file, "tdd", owner, "test"));
    change.add.push({ src: responsibility, dst: owner, rel: "details" });
    change.artifactBindings.set.push({ owner, target }, { owner: unit, target: test });
    change.testCoverage.set.push({ test: unit, kind: "unit", subjects: [owner], testTdds: [], childTests: [], unitTargets: [],
      requiredRuns: [{ id: run, scenario: null, execution: directExecution(run, unit) }] }, coverage);
    await apply(fixture, "tdd", scope, { graph: change, decisions: [
      add(owner, file, tddChunk(owner, target, "普通制品完整设计"), null),
      add(unit, file, tddChunk(unit, test, "TEST 文件级单元验证"), owner),
    ] });
    products.push({ owner, file, target, content: program });
  }

  // Confirm the effective FSD coverage after attaching the actual TDD TESTs.
  data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "reopen for the actual direct unit coverage");
  const retainedDesign = { graph: graph(), decisions: [] };
  await apply(fixture, "fsd", { kind: "fsd", file: root.file, parent: "[PRD]-acceptance_fixture" }, retainedDesign);
  await apply(fixture, "fsd", { kind: "decompose", file: parent.file, parent: root.responsibility, childRoot: parent.root }, retainedDesign);
  await apply(fixture, "fsd", { kind: "decompose", file: leaf.file, parent: parent.responsibility, childRoot: leaf.root }, retainedDesign);
  const version = { kind: "version", id: VERSION } as const;
  const current = data(await readMutationSnapshot({ project: fixture.project, version }), "direct TEST design").semantic;
  const reviews = data(await readInterfaceReviewRecords({ project: fixture.project, version: VERSION }), "direct TEST interface records");
  const context = data(buildInterfaceReviewContext({ snapshot: current, existing: reviews.records }), "direct TEST interface sources");
  expect(data(await confirmLayer({ project: fixture.project, layer: "fsd", review: reviewSubmission(context) }), "confirm actual direct FSD coverage").phase).toBe("fsd-confirm");
  for (const scope of tddScopes) await apply(fixture, "tdd", scope, retainedDesign);
  expect(data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm direct TDD and TEST designs").phase).toBe("tdd-confirm");

  const tests = [
    ...DIRECT_IMPLEMENTATIONS.map(({ owner, file, test, run, assertion }) => ({
      owner: owner + ":TEST", file, target: test, content: observedDirectTestProgram({ [run]: assertion }),
    })),
    { owner: leaf.test, file: leaf.file, target: leaf.artifact, content: observedDirectTestProgram({
      module_leaf: "const { sum } = require('../src/engine.cjs'); const normalize = require('../src/normalizer.cjs'); assert.equal(normalize('  total ' + sum(-3, 3) + ' '), 'total 0');",
      module_leaf_contract: "const { layer2 } = require('../src/engine.cjs'); assert.equal(await layer2('input'), 'ok'); await assert.rejects(layer2(42), { code: 'USAGE_ERROR' });",
    }) },
    { owner: parent.test, file: parent.file, target: parent.artifact, content: observedDirectTestProgram({
      [INTERRUPTED_RUN]: "const { sum, layer1 } = require('../src/engine.cjs'); const label = require('../src/parent-label.cjs');" +
        "assert.equal(await layer1('input'), 'ok'); assert.equal(label('  total ' + sum(sum(1, 2), 4) + ' '), '[total 7]');" +
        "await assert.rejects(layer1(42), { code: 'USAGE_ERROR' });" + HOLD_DIRECT_RUN,
    }) },
    { owner: root.test, file: root.file, target: root.artifact, content: observedDirectTestProgram({
      root_dogfood: "const { sum, layer0 } = require('../src/engine.cjs'); assert.deepEqual([await layer0('input'), sum(3, 4)], ['ok', 7]); " +
        "assert.deepEqual(JSON.parse(fs.readFileSync(" + JSON.stringify(PREPARATION_ARGUMENT) + ", 'utf8')), { prepared: true });" + HOLD_DIRECT_RUN,
      root_system_contract: "const { layer0 } = require('../src/engine.cjs'); await assert.rejects(layer0('io-failure'), { code: 'READ_FAILED' });",
      root_contract_followup: "const { layer0 } = require('../src/engine.cjs'); await assert.rejects(layer0('state-boundary'), { code: 'PHASE_NOT_OPEN' });",
    }) },
  ];
  const artifacts = [...products, ...tests];
  for (const { owner, file, target, content } of artifacts) {
    const prepared = data(await prepareGeneration({ project: fixture.project, owner }), "prepare direct owner " + owner);
    if (prepared.mode !== "prepare") throw new Error("Expected a generation delivery for " + owner);
    expect(prepared.delivery.record).toMatchObject({ owner, ownerFile: file, target });
    writeFile(fixture.project.cwd, target, content);
    const saved = data(await completeGeneration({ project: fixture.project, generationToken: prepared.delivery.token,
      changedFiles: [target] }), "record direct owner " + owner);
    if (saved.mode !== "result") throw new Error("Expected a generation receipt for " + owner);
    expect(saved.receipt).toMatchObject({ owner, ownerFile: file, target, artifactSha256: digest(content), active: true });
  }
  const generation = data(await readGenerationRecords({ project: fixture.project, version }), "verified direct TEST files");
  expect(generation.check).toMatchObject({ passed: true, issues: [] });
  expect(generation.receipts.filter(({ active }) => active)).toHaveLength(artifacts.length);
  return fixture;
}

function fixtureTemplate<Seed>(prepare: (fixture: Fixture) => Promise<Seed>, depth: 1 | 3, build = makeFixture) {
  const parent = os.tmpdir();
  let base: string | undefined;
  let origin: { directory: string; fixture: Fixture; seed: Seed } | undefined;

  afterAll(() => {
    if (origin !== undefined) removeOwned(origin.directory);
  });

  return async <T>(work: (fixture: Fixture, seed: Seed) => Promise<T>): Promise<T> => withSandbox(async (sandbox) => {
    if (origin === undefined) {
      const fixture = await build(sandbox, depth);
      const seed = await prepare(fixture);
      const directory = fs.mkdtempSync(path.join(parent, "ait-acceptance-test-template-"));
      // Preserve the prepared project and both repositories for the write cases.
      origin = { directory, fixture, seed };
      try {
        fs.cpSync(fixture.project.cwd, directory, { recursive: true, verbatimSymlinks: true });
      } catch (error) {
        removeOwned(directory);
        origin = undefined;
        throw error;
      }
    } else {
      // Restore the path-bound project into a fresh sandbox with its own empty HOME.
      fs.cpSync(origin.directory, sandbox.project.cwd, { recursive: true, verbatimSymlinks: true });
      expect(sandbox.project).toEqual(origin.fixture.project);
    }
    return work(structuredClone(origin.fixture), structuredClone(origin.seed));
  }, () => {
    // Successful cases remove this directory. A failed case keeps its original
    // location and bytes for diagnostics, so the next case makes a new fixture.
    if (base === undefined || fs.existsSync(base)) {
      if (origin !== undefined) removeOwned(origin.directory);
      origin = undefined;
      const sandbox = createLifecycleWorkspace({ initializeGit: false });
      base = sandbox.base;
      return sandbox;
    }
    return createBlankSandbox(base);
  });
}

const rootFixture = fixtureTemplate(async () => undefined, 1);
const layeredFixture = fixtureTemplate(async () => undefined, 3);
const directFixture = fixtureTemplate(async () => undefined, 3, makeDirectFixture);

async function withFixture<T>(work: (fixture: Fixture) => Promise<T>, depth: 1 | 3 = 1): Promise<T> {
  return (depth === 1 ? rootFixture : layeredFixture)(work);
}

function toolStarts(fixture: Fixture): ToolStart[] {
  const file = path.join(fixture.project.cwd, "tool-starts.jsonl");
  return fs.existsSync(file) ? readTrace<ToolStart>(file) : [];
}

function assertToolStarts(fixture: Fixture, plan: Acceptance.Plan, before: ToolStart[], executed: Event[]): void {
  const observed = toolStarts(fixture);
  expect(observed.slice(0, before.length)).toEqual(before);
  const starts = observed.slice(before.length);
  const files = new Set(executed.map(({ runId }) => plan.runs.find(({ id }) => id === runId)!.targetFile));
  expect(starts.map(({ testFile }) => testFile).sort()).toEqual([...files].sort());
  for (const { testFile, runId, pid } of executed) {
    expect(starts.find((start) => start.testFile === testFile)?.pid, runId).toBe(pid);
  }
}

function events(fixture: Pick<Fixture, "project">): Event[] {
  const file = path.join(fixture.project.cwd, "run-events.jsonl");
  return fs.existsSync(file) ? readTrace<Event>(file) : [];
}
async function planInput(fixture: Fixture, behaviors: Record<string, Behavior> = {}, version = VERSION) {
  const shown = data(await Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "read graph run identities");
  const snapshot = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: version } }), "read exact planning snapshot");
  const configuredRuns: Acceptance.TestRun[] = shown.scope.targets.flatMap((target) => target.requiredRuns.map((run) => {
    const artifact = snapshot.semantic.artifacts.find((entry) => entry.tdd === run.testTdd);
    if (artifact === undefined) throw new Error(`Required run ${run.id} has no actual test artifact`);
    const { timeoutMs, ...behavior } = behaviors[run.id] ?? {};
    const command = managedRunnerCommand(fixture.project.cwd, artifact.target, run.id, behavior);
    return { id: run.id, target: target.id, testTdd: run.testTdd, scenario: run.scenario, after: [],
      command: timeoutMs === undefined ? command : { ...command, timeoutMs } };
  }));
  return { version, snapshot: snapshot.semantic, affected: [] as string[],
    generation: data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: version } }), "real generation inputs"),
    existing: data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version }), "real existing acceptance records").evidence,
    configuredRuns, sources: data(await Acceptance.readAcceptanceSources({ project: fixture.project, version, configuredRuns }), "real execution sources") };
}
async function configure(fixture: Fixture, behaviors: Record<string, Behavior> = {}, label = "fixture acceptance", version = VERSION): Promise<Acceptance.Plan> {
  const input = await planInput(fixture, behaviors, version); const plan = data(Acceptance.planAcceptance(input), "pure real-input plan");
  const saved = data(await Acceptance.configureAcceptance({ project: fixture.project, command: label, plan }), "save canonical real plan");
  expect(saved.check.passed, JSON.stringify(saved.check.issues)).toBe(true);
  if (saved.plan === null) throw new Error("Configuration did not save its run plan");
  return saved.plan;
}
async function configurePublic(fixture: Fixture, historicalControl = false, version = VERSION,
  controlAll = false): Promise<{ plan: Acceptance.Plan; publicPlan: Acceptance.NormalizedPublicAcceptancePlan }> {
  const input = await planInput(fixture, {}, version);
  const shell = process.platform === "win32" ? path.resolve(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe") : "/bin/sh";
  const runs = input.configuredRuns.map((run) => ({ id: run.id, testChunkId: run.target,
    command: `"${process.execPath}" "${run.command.args[0]}" "${run.id}" "{}"` + (historicalControl ? ' "--historical-control"' : "") + (controlAll ? ' "--continuity-control"' : ""),
    after: [] as string[], timeoutMs: 600_000 }));
  input.configuredRuns = input.configuredRuns.map((run) => {
    const request = runs.find((entry) => entry.id === run.id)!;
    return { ...run, after: request.after, command: { executable: shell,
      args: process.platform === "win32" ? ["/d", "/s", "/c", request.command] : ["-c", request.command], cwd: fixture.project.cwd, timeoutMs: request.timeoutMs } };
  });
  input.sources = data(await Acceptance.readAcceptanceSources({ project: fixture.project, version, configuredRuns: input.configuredRuns }), "public shell sources");
  const plan = data(Acceptance.planAcceptance(input), "public exact shell plan");
  const publicPlan: Acceptance.NormalizedPublicAcceptancePlan = { protocol: "spec-evolution/1", version, runs };
  const saved = data(await Acceptance.configureAcceptance({ project: fixture.project, command: "actual public per-run shell plan", plan, publicPlan }), "persist exact public plan");
  if (saved.plan === null) throw new Error("Public plan was not persisted");
  return { plan: saved.plan, publicPlan };
}
function readPhysicalCoreCount(): number {
  const options = { encoding: "utf8", windowsHide: true } as const;
  if (process.platform === "win32") {
    const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return Number(execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
      "(Get-CimInstance Win32_Processor -ErrorAction Stop | Measure-Object -Property NumberOfCores -Sum).Sum"], options).trim());
  }
  if (process.platform === "darwin") return Number(execFileSync("/usr/sbin/sysctl", ["-n", "hw.physicalcpu"], options).trim());
  if (process.platform === "linux") {
    const root = "/sys/devices/system/cpu";
    const ids = fs.readFileSync(path.join(root, "online"), "utf8").trim().split(",").flatMap((range) => {
      const [first = 0, last = first] = range.split("-").map(Number);
      return Array.from({ length: last - first + 1 }, (_, offset) => first + offset);
    });
    return new Set(ids.map((cpu) => fs.readFileSync(path.join(root, "cpu" + cpu, "topology", "thread_siblings_list"), "utf8").trim())).size;
  }
  throw new Error("Physical core discovery is unavailable on " + process.platform);
}

async function configureSchedule(fixture: Fixture, rootRuns: readonly [string, string, string], controlledTimeoutMs = 30_000): Promise<Acceptance.Plan> {
  const [independent, controlled, join] = rootRuns;
  const input = await planInput(fixture);
  input.configuredRuns = input.configuredRuns.map((run) => ({ ...run,
    after: run.id === join ? [independent, controlled] : [],
    // Direct argv lets the managed timer terminate the waiting Node process.
    command: { ...run.command, args: [...run.command.args, "--continuity-control", "--schedule-probe"],
      timeoutMs: run.id === controlled ? controlledTimeoutMs : 30_000 },
  }));
  input.sources = data(await Acceptance.readAcceptanceSources({ project: fixture.project, version: VERSION,
    configuredRuns: input.configuredRuns }), "real scheduling sources");
  const proposed = data(Acceptance.planAcceptance(input), "real scheduling plan");
  const configured = data(await Acceptance.configureAcceptance({ project: fixture.project, plan: proposed,
    command: "managed scheduling fixtures" }), "save scheduling plan");
  expect(configured.check.passed).toBe(true);
  expect(configured.plan).not.toBeNull();
  return configured.plan!;
}

async function withoutSpecBodyReads<T>(fixture: Fixture, operation: string, invoke: () => Promise<T>,
  untilTestStarts?: { runs: AcceptancePlan["runs"]; expectedFirst: readonly string[] }): Promise<T> {
  const docsRepository = path.dirname(fixture.project.docsRoot);
  const readFile = vi.spyOn(fs.promises, "readFile");
  const readFileSync = vi.spyOn(fs, "readFileSync");
  const open = vi.spyOn(fs.promises, "open");
  let firstStart: { runId: string; readFileCalls: number; readFileSyncCalls: number; openCalls: number } | undefined;
  const observeTestStart = () => {
    if (untilTestStarts === undefined) return;
    const childProcesses = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");
    const realSpawn = childProcesses.spawn;
    return vi.spyOn(childProcesses, "spawn").mockImplementation((executable, args, options) => {
      const child = realSpawn(executable, args, options);
      const shellCommand = Array.isArray(args) ? args.at(-1) : undefined;
      // cmd.exe receives outer quotes when the configured shell command is dispatched.
      const run = untilTestStarts.runs.find(({ argv, command }) => {
        if (argv !== undefined) return Array.isArray(args) && args.length === argv.length - 1 &&
          args.every((argument, index) => argument === argv[index + 1]);
        return command !== undefined &&
          (shellCommand === command || process.platform === "win32" && shellCommand === '"' + command + '"');
      });
      if (options?.cwd === fixture.project.cwd && run !== undefined) {
        child.once("spawn", () => {
          firstStart ??= { runId: run.id, readFileCalls: readFile.mock.calls.length,
            readFileSyncCalls: readFileSync.mock.calls.length, openCalls: open.mock.calls.length };
        });
      }
      return child;
    });
  };
  const spawn = observeTestStart();
  syncBuiltinESMExports();
  try {
    const result = await invoke();
    if (untilTestStarts !== undefined) {
      expect(untilTestStarts.expectedFirst, operation + " must start an expected approved TEST process").toContain(firstStart?.runId);
    }
    // Include ranged reads and stop observing confirmation once its first TEST has started.
    const readOpens = open.mock.calls.slice(0, firstStart?.openCalls).filter(([, flags]) => typeof flags === "string"
      ? /r|\+/.test(flags)
      : flags === undefined || (flags & fs.constants.O_WRONLY) === 0);
    const reads = [
      ...readFile.mock.calls.slice(0, firstStart?.readFileCalls),
      ...readFileSync.mock.calls.slice(0, firstStart?.readFileSyncCalls),
      ...readOpens,
    ].flatMap(([file]) => {
      const name = typeof file === "string" ? file : file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString() : null;
      if (name === null) return [];
      const relative = path.relative(docsRepository, name).split(path.sep).join("/");
      return !relative.startsWith("../") && !path.isAbsolute(relative) && /(?:^|\/)(?:prd|fsd|tdd)\/.*\.md$/i.test(relative)
        ? [relative] : [];
    });
    expect(reads, operation + " should read no current or historical specification bodies").toEqual([]);
    return result;
  } finally {
    spawn?.mockRestore();
    open.mockRestore();
    readFileSync.mockRestore();
    readFile.mockRestore();
    syncBuiltinESMExports();
  }
}

function publicConfirm(fixture: Fixture): Promise<VersionConfirmResult> {
  return executeOperation(fixture.project.cwd, "version.confirm", { version: VERSION }) as Promise<VersionConfirmResult>;
}

function launchFixtureConfirmation(fixture: Fixture) {
  const runner = path.join(ORIGINAL_ROOT, "node_modules", "vite-node", "vite-node.mjs");
  const entrypoint = path.join(ORIGINAL_ROOT, "src", "bin.ts");
  const child = spawn(process.execPath, [runner, "--script", entrypoint, "version", "confirm", VERSION], {
    cwd: fixture.project.cwd, env: { ...process.env }, windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"], timeout: 120_000, killSignal: "SIGKILL",
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const finished = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.once("error", (error) => { stderr += error.message; });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
  return { child, finished };
}

function isFixtureProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function childIntervals(fixture: Fixture, started: Event[]) {
  const finishFile = path.join(fixture.project.cwd, "run-finishes.jsonl");
  const finishes = readTrace<ChildFinish>(finishFile);
  const intervals = new Map<string, { start: number; finish: number; nonce: string; releaseNonce: string | undefined }>();
  for (const event of started) {
    const finished = finishes.filter(({ nonce }) => nonce === event.nonce);
    expect(finished, event.runId).toHaveLength(1);
    const [completion] = finished;
    expect(completion!.runId).toBe(event.runId);
    expect(event.cwd).toBe(fixture.project.cwd);
    // The parent can observe spawn after the child has already written its own start event.
    expect(completion!.finishedAt).toBeGreaterThanOrEqual(event.startedAt!);
    intervals.set(event.runId, { start: event.startedAt!, finish: completion!.finishedAt,
      nonce: event.nonce, releaseNonce: completion!.releaseNonce });
  }
  return intervals;
}

async function confirmAfterBranchReadiness(fixture: Fixture, branchRuns: readonly string[], parallel: boolean): Promise<VersionConfirmResult> {
  const marker = (stage: string, runId: string) => path.join(fixture.project.cwd, `${stage}-${runId}`);
  const pending = new Set(branchRuns);
  for (const runId of pending) fs.writeFileSync(marker("hold", runId), "");
  let settled = false;
  const confirming = publicConfirm(fixture).finally(() => { settled = true; });
  const release = async () => {
    while (pending.size > 0 && !settled) {
      const ready = [...pending].filter((runId) => fs.existsSync(marker("ready", runId)));
      // A serial scheduler starts its second branch after the first finishes.
      if (!parallel || ready.length === pending.size) {
        for (const runId of ready) {
          const released = marker("release", runId);
          fs.writeFileSync(released + ".tmp", fs.readFileSync(marker("ready", runId)));
          fs.renameSync(released + ".tmp", released);
          pending.delete(runId);
        }
      }
      if (pending.size > 0) await sleep(20);
    }
  };
  const [confirmation] = await Promise.all([confirming, release()]);
  expect([...pending]).toEqual([]);
  for (const runId of branchRuns) fs.unlinkSync(marker("hold", runId));
  return confirmation;
}

async function assertPublicConfirmation(fixture: Fixture, plan: Acceptance.Plan, confirmed: VersionConfirmResult,
  retained: Acceptance.Evidence[] = []) {
  expect(confirmed).toMatchObject({ version: VERSION, passed: true,
    acceptance: { ran: true, passed: true, exitCode: 0, layered: { complete: true, uncovered_runs: [] } } });
  const saved = data(await VersionOwner.readFinalConfirmation({ project: fixture.project, version: VERSION }), "stored public confirmation");
  expect(saved).not.toBeNull();
  const outcome = saved!.result.acceptance;
  assertRealEvidence(outcome, plan, retained);
  expect(confirmed.acceptance.layered?.evidence).toEqual(outcome.evidence.map((entry) => ({
    evidence_id: entry.id, plan_id: entry.planId, test_chunk: entry.target, run_id: entry.runId, status: "passed",
    source_fingerprint: entry.sourceFingerprint, exit_code: 0, signal: null, reason: null,
    started_at: entry.startedAt, finished_at: entry.finishedAt, log_ref: null,
  })));
  return outcome;
}

type ContinuityChange = "unchanged" | "source" | "coverage";
const CONTINUITY_DESIGN = {
  source: {
    request: "维护者要求求和结果为负零时统一返回正零，使区分正负零的调用方获得稳定结果。",
    criterion: "WHEN 两个求和操作数均为负零 THEN 入口 SHALL 返回正零，使用 Object.is 验证。",
    design: "求和入口在既有数值校验后相加，将负零结果规范为正零。",
  },
  coverage: {
    request: "维护者要求对叶模块的文本入口新增独立的文件级验收。",
    criterion: "WHEN 单独执行文件单元场景 THEN 场景 SHALL 直接验证叶模块文本入口接受文本并拒绝非文本。",
    design: "由单独运行的文件单元场景验证叶模块文本入口的合法文本结果与非文本拒绝。",
  },
} as const;

async function continuitySnapshot(fixture: Fixture, version: string): Promise<Specs.Snapshot> {
  return data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: version } }),
    "read current continuity sources").semantic;
}

function appendContinuityDesign(snapshot: Specs.Snapshot, id: string, text: string, reason: string): Specs.Decision {
  const chunk = snapshot.chunks.find((entry) => entry.id === id);
  const document = snapshot.documents.find((entry) => entry.file === chunk?.file);
  const range = document?.chunks.find((entry) => entry.id === id);
  if (chunk === undefined || document === undefined || range === undefined) throw new Error("Missing current design for " + id);
  return { id, action: "modify", before: { file: chunk.file, documentSha256: document.sha256, range },
    content: chunk.content + "\n" + text + "\n", reason };
}

function assertContinuitySource(discussion: Discussion["input"], target: string, edge: Specs.Edge, acceptedText: string): void {
  expect(discussion.targetStates?.find(({ id }) => id === target)).toMatchObject({ state: "ready", blocked_by: [] });
  const upstream = discussion.upstreamChanges.find(({ source, targetChunks }) => source === edge.src && targetChunks.includes(target));
  expect(upstream?.afterRelations).toContainEqual(edge);
  expect(upstream?.after?.content).toContain(acceptedText);
  expect(upstream?.before?.content).not.toContain(acceptedText);
}

async function advanceContinuityVersion(fixture: Fixture, version: string, change: ContinuityChange = "unchanged"): Promise<void> {
  const opened = data(await openVersion({ project: fixture.project, version }), "open real next baseline round");
  expect(opened).toMatchObject({ version, phase: "empty", basedOn: version === NEXT_VERSION ? VERSION : NEXT_VERSION });
  const prdRoot = "[PRD]-acceptance_fixture", requirement = prdRoot + ":layered_runs", prdFile = "prd/" + prdRoot + ".md";
  const revision = change === "unchanged" ? undefined : CONTINUITY_DESIGN[change];
  const request = revision?.request ?? REQUEST;
  const retained = { graph: graph(), decisions: [] };
  const prdChange = revision === undefined ? retained : { graph: graph(), decisions: [appendContinuityDesign(
    await continuitySnapshot(fixture, version), requirement, "2. " + revision.criterion, revision.request)] };
  await apply(fixture, "prd", { kind: "prd", file: prdFile }, prdChange, [], request);
  expect(data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm next-round PRD").phase).toBe("prd-confirm");

  for (let index = 0; index < fixture.modules.length; index += 1) {
    const current = fixture.modules[index]!, parent = fixture.modules[index - 1];
    const scope: Parameters<typeof reviewLayer>[0]["scope"] = parent === undefined ? { kind: "fsd", file: current.file, parent: prdRoot }
      : { kind: "decompose", file: current.file, parent: parent.responsibility, childRoot: current.root };
    if (revision === undefined) {
      await apply(fixture, "fsd", scope, retained, [], request);
      continue;
    }
    const edge: Specs.Edge = parent === undefined ? { src: requirement, dst: current.responsibility, rel: "derives" }
      : { src: parent.responsibility, dst: current.root, rel: "decomposes" };
    const snapshot = await continuitySnapshot(fixture, version);
    const decision = appendContinuityDesign(snapshot, current.responsibility, "### 本轮责任约束\n" + revision.design, revision.request);
    const discussion = await apply(fixture, "fsd", scope, (discussion) => {
      assertContinuitySource(discussion, current.responsibility, edge, parent === undefined ? revision.criterion : revision.design);
      return { graph: graph(), decisions: [decision] };
    }, [], request);
    if (discussion.targetStates?.some(({ id, state }) => id !== current.responsibility && state === "ready")) {
      await apply(fixture, "fsd", scope, retained, [], request);
    }
  }
  const fsd = await continuitySnapshot(fixture, version);
  const reviews = data(await readInterfaceReviewRecords({ project: fixture.project, version }), "next-round real review records");
  const context = data(buildInterfaceReviewContext({ snapshot: fsd, existing: reviews.records }), "next-round interface sources");
  expect(data(await confirmLayer({ project: fixture.project, layer: "fsd", review: reviewSubmission(context) }), "confirm next-round FSD").phase).toBe("fsd-confirm");

  const beforeDesign = change === "unchanged" ? null : data(Acceptance.planAcceptance(await planInput(fixture, {}, version)), "observe unchanged bytes before the design decision");
  const testBytes = change === "unchanged" ? [] : fixture.modules.map((current) => ({ current, bytes: fs.readFileSync(path.join(fixture.project.cwd, current.artifact)) }));
  const leaf = fixture.modules.at(-1)!;
  const implScope = { kind: "tdd", file: IMPL_FILE, parent: leaf.responsibility } as const;
  const changedSource = change === "source" ? IMPL_ROOT : change === "coverage" ? IMPL_TEST : undefined;
  if (revision === undefined || changedSource === undefined) {
    await apply(fixture, "tdd", implScope, retained, [], request);
  } else {
    const snapshot = await continuitySnapshot(fixture, version);
    const delta = graph();
    const decisions: Specs.Decision[] = [];
    if (change === "source") {
      decisions.push(appendContinuityDesign(snapshot, IMPL_ROOT,
        "sum 保留参数类型检查。相加后使用 Object.is 判断负零并返回正零，其余结果原样返回。", revision.request));
    } else {
      const coverage = snapshot.testCoverage.find(({ test }) => test === IMPL_TEST);
      if (coverage === undefined) throw new Error("Missing current implementation unit coverage");
      expect(coverage.subjects).toEqual([IMPL_ROOT]);
      delta.testCoverage.set.push({ ...coverage, subjects: [...coverage.subjects, leaf.responsibility] });
    }
    const discussion = await apply(fixture, "tdd", implScope, (discussion) => {
      assertContinuitySource(discussion, changedSource, { src: leaf.responsibility, dst: IMPL_ROOT, rel: "details" }, revision.design);
      return { graph: delta, decisions };
    }, [], request);
    if (discussion.targetStates?.some(({ id, state }) => id !== changedSource && state === "ready")) {
      await apply(fixture, "tdd", implScope, retained, [], request);
    }
  }

  const implementationSources = revision === undefined ? [] : (await continuitySnapshot(fixture, version)).chunks
    .filter(({ file }) => file === IMPL_FILE);
  for (const current of [...fixture.modules].reverse()) {
    const background = current === leaf ? [] : implementationSources;
    await apply(fixture, "tdd", { kind: "tdd", file: current.testFile, parent: current.test }, (discussion) => {
      const covered = discussion.upstreamChanges.filter(({ confirmationId, source }) =>
        confirmationId === null && (source === IMPL_ROOT || source === IMPL_TEST));
      if (changedSource === undefined || current !== leaf) {
        expect(covered).toEqual([]);
      } else {
        expect(discussion.targetStates?.find(({ id }) => id === current.testRoot)).toMatchObject({ state: "ready", blocked_by: [] });
        expect(covered).toHaveLength(1);
        const source = covered[0]!;
        expect(source.source).toBe(changedSource);
        expect(source.targetChunks).toEqual([current.testRoot]);
        expect(source.batchIds).toContain(source.batchId);
        expect(source.beforeRevision).not.toBe(source.afterRevision);
        expect(source.before?.source).toMatchObject({ chunk: changedSource, file: IMPL_FILE });
        expect(source.after?.source).toMatchObject({ chunk: changedSource, file: IMPL_FILE });
        if (change === "source") {
          expect(source.after?.source.sha256).not.toBe(source.before?.source.sha256);
          expect(source.after?.content).toContain("使用 Object.is 判断负零");
        } else {
          expect(source.after?.source.sha256).toBe(source.before?.source.sha256);
          expect(source.after?.content).toBe(source.before?.content);
        }
      }
      return retained;
    }, background, request);
  }
  expect(data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm actual next-round TDD").phase).toBe("tdd-confirm");
  if (change !== "unchanged") {
    // Compare the real design/coverage change before writing any new artifact.
    // These incomplete-generation plans are pure observations, never executed
    // or saved as a configured plan.
    const afterDesign = data(Acceptance.planAcceptance(await planInput(fixture, {}, version)), "observe source-only acceptance invalidation");
    expect(afterDesign.sources).toEqual(beforeDesign!.sources);
    expect(afterDesign.runs).toEqual(beforeDesign!.runs);
    expect(afterDesign.after).toEqual(beforeDesign!.after);
    if (change === "source") expect(afterDesign.targets).toEqual(beforeDesign!.targets);
    else {
      const beforeUnit = beforeDesign!.targets.find((target) => target.id === IMPL_TEST)!;
      const afterUnit = afterDesign.targets.find((target) => target.id === IMPL_TEST)!;
      expect([...afterUnit.subjectChunks].sort()).toEqual([IMPL_ROOT, leaf.responsibility].sort());
      expect({ ...afterUnit, subjectChunks: beforeUnit.subjectChunks }).toEqual(beforeUnit);
      expect(afterDesign.targets.filter((target) => target.id !== IMPL_TEST)).toEqual(beforeDesign!.targets.filter((target) => target.id !== IMPL_TEST));
    }
    expect(afterDesign.runFingerprints.filter((entry) => entry.fingerprint !== beforeDesign!.runFingerprints.find((before) => before.runId === entry.runId)!.fingerprint)
      .map((entry) => entry.runId).sort()).toEqual(["unit_engine", "module_leaf", "module_parent", "root_dogfood", "root_system_contract"].sort());
    expect(afterDesign.issues.some((issue) => issue.code === "GENERATION_INVALID")).toBe(true);
    const prepared = data(await prepareGeneration({ project: fixture.project, version, tdd: IMPL_FILE }), "deliver changed implementation design");
    if (prepared.mode !== "prepare") throw new Error("Changed design did not produce a real generation delivery");
    const implementation = change === "source" ? IMPLEMENTATION.replace("return a + b;",
      "const result = a + b; return Object.is(result, -0) ? 0 : result;") : REVISED_IMPLEMENTATION;
    expect(implementation).not.toBe(IMPLEMENTATION);
    const artifact = path.join(fixture.project.cwd, IMPL_ARTIFACT);
    fs.writeFileSync(artifact, implementation);
    data(await completeGeneration({ project: fixture.project, generationToken: prepared.delivery.token, changedFiles: [IMPL_ARTIFACT] }), "bind actual artifact to changed design");
    if (change === "source") {
      const requireArtifact = createRequire(import.meta.url);
      const { sum } = requireArtifact(artifact) as { sum(a: number, b: number): number };
      delete requireArtifact.cache[artifact];
      expect(sum(-0, -0)).toBe(0);
    }
    const generation = data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: version } }), "verify real changed-round generation and reviewed test reuse");
    expect(generation.check.passed, JSON.stringify(generation.check.issues)).toBe(true);
    for (const { current, bytes } of testBytes) {
      expect(fs.readFileSync(path.join(fixture.project.cwd, current.artifact))).toEqual(bytes);
      const reuses = generation.reuses.filter((reuse) => reuse.active && reuse.tdd === current.testFile && reuse.target === current.artifact);
      expect(reuses).toHaveLength(1);
      expect(reuses[0]).toMatchObject({ beforeSha256: digest(bytes), artifactSha256: digest(bytes), source: { version: opened.basedOn } });
      expect(generation.receipts.filter((receipt) => receipt.active && receipt.tdd === current.testFile)).toEqual([]);
    }
  }
}
async function mergeAcceptedVersion(fixture: Fixture, plan: Acceptance.Plan,
  previous: Acceptance.Evidence[] = []) {
  const before = events(fixture);
  const confirmation = data(await confirmVersion({ project: fixture.project, version: plan.version, accepted: true }), "confirm complete current TEST plan");
  assertRealEvidence(confirmation.acceptance, plan);
  assertNewResults(confirmation.acceptance, previous);
  assertRunEvents(fixture, plan, before, undefined, "parallel");
  const completed = events(fixture);
  const saved = data(await VersionOwner.readFinalConfirmation({ project: fixture.project, version: plan.version }), "read saved continuity confirmation");
  expect(saved?.result.acceptance).toEqual(confirmation.acceptance);
  expect(data(await mergeVersion({ project: fixture.project, version: plan.version, accepted: true,
    confirmationToken: confirmation.confirmationToken }), "merge current confirmed version").merged).toBe(true);
  expect(events(fixture)).toEqual(completed);
  return confirmation;
}
interface RecordedRun {
  evidence: Acceptance.Evidence;
  prerequisites: { runId: string; recordId: string }[];
}
type RoundPurpose = "acceptance.run" | "version.confirm";
interface RecordedRound { roundId: string; purpose: RoundPurpose; codeFingerprint: string; }
const ROUND_SOURCE_PREFIX = "acceptance-round:";
function recordedRound(record: Registry.Record<string>): RecordedRound {
  const source = record.manifest.sources.find(({ id }) => id.startsWith(ROUND_SOURCE_PREFIX));
  const [, purpose, roundId] = source?.id.split(":") ?? [];
  if ((purpose !== "acceptance.run" && purpose !== "version.confirm") || !roundId || !source?.sha256) {
    throw new Error("Invalid acceptance round source for " + record.id);
  }
  return { roundId, purpose, codeFingerprint: source.sha256 };
}
function evidenceRound(records: Acceptance.Records, evidence: Acceptance.Evidence): RecordedRound {
  const record = records.ledger.records.find(({ id }) => id === evidence.id);
  if (record === undefined) throw new Error(`Missing acceptance execution ${evidence.id}`);
  return recordedRound(record);
}

function evidenceByRun<T extends { runId: string }>(evidence: T[]): T[] {
  return [...evidence].sort((left, right) => left.runId.localeCompare(right.runId));
}
function archivedRecordFile(project: Protocol.ProjectContext, ledger: Registry.LedgerSnapshot<string>, recordId: string): string {
  return path.join(project.cwd, path.dirname(ledger.index.path), "records", digest(recordId) + ".json");
}
async function run(fixture: Fixture, plan: Acceptance.Plan): Promise<Acceptance.Outcome> {
  return data(await Acceptance.executeAcceptance({ project: fixture.project, plan, purpose: "acceptance.run" }), "execute real acceptance");
}
function assertRealEvidence(outcome: Acceptance.Outcome, plan: Acceptance.Plan, retained: Acceptance.Evidence[] = []): void {
  expect(outcome).toMatchObject({ ran: true, passed: true, exitCode: 0 });
  expect(plan.runs.map((entry) => entry.id).sort()).toEqual(plan.targets.flatMap((target) => target.requiredRuns.map((run) => run.id)).sort());
  expect(outcome.evidence.map((entry) => entry.runId)).toEqual(plan.runs.map((entry) => entry.id));
  expect(new Set(outcome.evidence.map((entry) => entry.id)).size).toBe(plan.runs.length);
  for (const evidence of outcome.evidence) {
    const run = plan.runs.find((entry) => entry.id === evidence.runId)!;
    const previous = retained.find((entry) => entry.runId === run.id);
    if (previous !== undefined) expect(evidence).toEqual(previous);
    expect(evidence).toMatchObject({ planId: previous?.planId ?? plan.id, target: run.target, status: "passed", exitCode: 0, signal: null, logRef: null, reason: null,
      sourceFingerprint: plan.runFingerprints.find((entry) => entry.runId === run.id)!.fingerprint });
    expect(Number.isFinite(Date.parse(evidence.startedAt ?? ""))).toBe(true);
    expect(Date.parse(evidence.finishedAt ?? "")).toBeGreaterThanOrEqual(Date.parse(evidence.startedAt!));
    expect(evidence).not.toHaveProperty("attempt");
  }
}
function assertNewResults(outcome: Acceptance.Outcome, earlier: Acceptance.Evidence[]): void {
  const earlierIds = new Set(earlier.map((item) => item.id));
  expect(outcome.evidence.filter((item) => earlierIds.has(item.id))).toEqual([]);
}
function assertRunEvents(fixture: Fixture, plan: Acceptance.Plan, before: Event[], expected = plan.runs.map((run) => run.id),
  order: "serial" | "parallel" = "serial"): void {
  const observed = events(fixture);
  expect(observed.slice(0, before.length)).toEqual(before);
  const started = observed.slice(before.length).map((entry) => entry.runId);
  expect(order === "serial" ? started : [...started].sort()).toEqual(order === "serial" ? expected : [...expected].sort());
  expect(new Set(observed.map((entry) => entry.nonce)).size).toBe(observed.length);
}
function assertNoLogs(fixture: Fixture, version: string): void {
  const directory = path.join(fixture.project.metaRoot, "acceptance", version);
  const entries = fs.readdirSync(directory, { recursive: true, withFileTypes: true });
  expect(entries.filter(({ name }) => name === "logs" || /\.log$/i.test(name))).toEqual([]);
}
async function assertRecordedRuns(fixture: Fixture, plan: Acceptance.Plan, outcome: Pick<Acceptance.Outcome, "evidence">,
  purpose: RoundPurpose, observed?: Registry.LedgerSnapshot<string>) {
  const ledger = observed ?? data(await Registry.readRecords({ project: fixture.project, version: plan.version, kind: "acceptance" }),
    "ordinary structured results");
  const recordsById = new Map(ledger.records.map((record) => [record.id, record]));
  expect(outcome.evidence).toHaveLength(plan.runs.length);
  const byRun = new Map(outcome.evidence.map((evidence) => [evidence.runId, evidence]));
  const round = recordedRound(recordsById.get(outcome.evidence[0]!.id)!);
  expect(round.purpose).toBe(purpose);
  expect([...byRun.keys()].sort()).toEqual(plan.runs.map(({ id }) => id).sort());
  for (const { run, prerequisites } of plan.after) {
    const evidence = byRun.get(run)!;
    const record = recordsById.get(evidence.id)!;
    const saved = JSON.parse(Buffer.from(record.payload).toString("utf8")) as RecordedRun;
    expect(saved.evidence).toEqual(evidence);
    expect(recordedRound(record)).toEqual(round);
    expect(evidence.logRef).toBeNull();
    expect(saved.prerequisites.map(({ runId }) => runId)).toEqual(prerequisites);
    for (const { runId, recordId } of saved.prerequisites) {
      const predecessor = byRun.get(runId)!;
      expect(recordId).toBe(predecessor.id);
      if (evidence.startedAt !== null) expect(predecessor.status).toBe("passed");
    }
  }
  return round;
}

function tree(root: string): [string, string][] {
  const result: [string, string][] = [];
  function visit(directory: string): void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const absolute = path.join(directory, entry.name), relative = path.relative(root, absolute).replace(/\\/g, "/");
      if (entry.isDirectory()) visit(absolute); else result.push([relative, digest(fs.readFileSync(absolute))]);
    }
  }
  visit(root); return result;
}

describe("quality_acceptance_tests", () => {
  it("owns an external temporary project, private Git boundaries and isolated HOME", { timeout: 60_000 }, async () => {
    let owned = "";
    await withSandbox(async (sandbox) => {
      owned = sandbox.base; const baseline = await initialize(sandbox);
      expect(outsideOriginalRoot(sandbox.base)).toBe(true);
      expect(os.homedir()).toBe(sandbox.home); expect(process.env.HOME).toBe(sandbox.home);
      expect(baseline.semantic.profile).toBe("spec-evolution/1"); expect(baseline.semantic.chunks).toEqual([]);
      expect(git(sandbox.project.cwd, ["rev-parse", "--show-toplevel"])).not.toBe(ORIGINAL_ROOT);
    });
    expect(fs.existsSync(owned)).toBe(false);
  });

  it("rejects missing fields, unknown fields and missing sources before any write or process", { timeout: 30_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const before = tree(sandbox.project.cwd);
      for (const input of [null, {}, { project: sandbox.project }, { command: "node test" },
        { project: sandbox.project, command: "node test", unknown: true }]) {
        const rejected = failure(await Acceptance.configureAcceptance(input as Parameters<typeof Acceptance.configureAcceptance>[0]), "USAGE_ERROR");
        expect(rejected.details?.effect).toBe("none");
      }
      const rejected = failure(await Acceptance.configureAcceptance({ project: sandbox.project, command: "node test" }));
      expect(rejected.details?.effect).toBe("none"); expect(tree(sandbox.project.cwd)).toEqual(before);
    }, createBlankSandbox);
  });

  it("generated fixture programs execute real contract assertions and observable failure exits", { timeout: 120_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const cwd = sandbox.project.cwd;
      const script = "tests/root.test.cjs";
      writeFile(cwd, IMPL_ARTIFACT, IMPLEMENTATION);
      writeFile(cwd, script, TEST_PROGRAM);
      const invoke = (behavior: Behavior) => {
        const command = managedRunnerCommand(cwd, script, "quality_root", behavior);
        return spawnSync(command.executable, command.args, { cwd, env: { ...process.env }, encoding: "utf8", windowsHide: true });
      };
      const passed = invoke({});
      const failed = invoke({ mode: "exit", exitCode: 23 });
      expect(passed.status).toBe(0); expect(passed.stdout).toContain("assertions=passed"); expect(failed.status).toBe(23); expect(failed.stderr).toContain("requested failure");
      expect(events(sandbox)).toHaveLength(2); expect(new Set(events(sandbox).map((entry) => entry.nonce)).size).toBe(2);
      expect(fs.existsSync(sandbox.project.metaRoot)).toBe(false);
    }, createBlankSandbox);
  });
});

type RunResult = Pick<Acceptance.Evidence, "runId" | "exitCode"> & (
  | { status: "not-run"; reason: string }
  | { status: Exclude<Acceptance.Evidence["status"], "not-run"> }
);

function assertRunResults(evidence: Acceptance.Evidence[], expected: RunResult[], plan: Acceptance.Plan): void {
  expect(evidenceByRun(evidence.map(({ runId, status, exitCode, reason }) => ({
    runId, status, exitCode, ...(status === "not-run" ? { reason } : {}),
  })))).toEqual(evidenceByRun(expected));
  expect(new Set(evidence.map(({ id }) => id)).size).toBe(expected.length);
  for (const result of evidence) {
    expect(result, result.runId).toMatchObject({
      planId: plan.id,
      target: plan.runs.find(({ id }) => id === result.runId)!.target,
      sourceFingerprint: plan.runFingerprints.find(({ runId }) => runId === result.runId)!.fingerprint,
      signal: null,
      logRef: null,
    });
    if (result.status === "not-run") {
      expect(result, result.runId).toMatchObject({ startedAt: null, finishedAt: null });
    } else {
      expect(Date.parse(result.finishedAt!), result.runId).toBeGreaterThanOrEqual(Date.parse(result.startedAt!));
      if (result.status === "skipped") expect(result.reason, result.runId).toMatch(/skip/i);
      if (result.status === "failed") expect(result.reason, result.runId).toContain(String(result.exitCode));
    }
  }
}

describe("module_acceptance_acceptance_tests", () => {
  it("shows the configured command from the ordinary project", async () => {
    expect(await executeOperation(ordinaryProjectRoot(), "acceptance.show", {})).toEqual({
      command: "node --test tests/main.test.mjs tests/cli.test.mjs",
    });
  });

  it("runs every first-version TEST once per file and releases a successor while its sibling group is held", { timeout: 300_000 }, async () => {
    await directFixture(async (fixture) => {
      const [root, parent, leaf] = fixture.modules as [Module, Module, Module];
      const expected = [
        ...DIRECT_IMPLEMENTATIONS.map(({ run, owner, test }) => ({
          id: run, testChunkId: owner + ":TEST", file: test, prerequisites: [],
        })),
        { id: "module_leaf", testChunkId: leaf.test, file: leaf.artifact, prerequisites: ["unit_engine", "unit_normalizer"] },
        { id: "module_leaf_contract", testChunkId: leaf.test, file: leaf.artifact, prerequisites: ["unit_engine", "unit_normalizer"] },
        { id: "module_parent", testChunkId: parent.test, file: parent.artifact, prerequisites: ["module_leaf", "module_leaf_contract", "unit_parent_label"] },
        { id: "root_dogfood", testChunkId: root.test, file: root.artifact, prerequisites: ["module_parent"] },
        { id: "root_system_contract", testChunkId: root.test, file: root.artifact, prerequisites: ["module_parent"] },
        { id: "root_contract_followup", testChunkId: root.test, file: root.artifact, prerequisites: ["module_parent", "root_system_contract"] },
      ];
      const registered = await withoutSpecBodyReads(fixture, "acceptance.set", () => saveSharedRunner(fixture));
      const shown = await withoutSpecBodyReads(fixture, "acceptance.show", () =>
        executeOperation(fixture.project.cwd, "acceptance.show", {})) as AcceptanceConfigResult;
      expect(shown).toEqual(registered);
      expect(shown.layered).toMatchObject({ version: VERSION, complete: false, evidence: [] });
      const publicPlan = shown.layered?.plan;
      if (publicPlan === null || publicPlan === undefined) throw new Error("The graph did not produce a shared runner plan");
      expect(publicPlan.version).toBe(VERSION);
      expect(evidenceByRun(shown.layered!.required_runs.map(({ id, ...run }) => ({ runId: id, ...run })))).toEqual(evidenceByRun(
        expected.map(({ id, testChunkId, file }) => ({ runId: id, test_chunk: testChunkId, file,
          scenario_chunk: fixture.modules.find(({ test }) => test === testChunkId)?.responsibility ?? null,
          execution: directExecution(id, testChunkId),
        })),
      ));
      expect(publicPlan.runs).toHaveLength(expected.length);
      for (const { id, testChunkId, file, prerequisites } of expected) {
        const group = DIRECT_GROUPS[id];
        const shared = fixture.modules.some(({ test, runs }) => test === testChunkId && runs.length > 1);
        const argv = shared ? ["node", file, "--session"] : ["node", file, id, ...(group === undefined ? [] : [group])];
        expect(publicPlan.runs.find((run) => run.id === id), id).toEqual({ id, testChunkId,
          argv, after: prerequisites, timeoutMs: RUNNER_TIMEOUT_MS });
      }
      expect(events(fixture)).toEqual([]);
      expect(toolStarts(fixture)).toEqual([]);
      const preparationFile = path.join(fixture.project.cwd, "preparation-events.jsonl");
      expect(fs.existsSync(preparationFile)).toBe(false);

      const configured = data(await Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "first graph plan");
      if (configured.plan === null) throw new Error("The confirmed graph has no derived plan");
      const { plan } = configured;
      const physicalCores = readPhysicalCoreCount();
      expect(Number.isSafeInteger(physicalCores) && physicalCores > 0).toBe(true);
      const held = path.join(fixture.project.cwd, "hold-root_dogfood");
      const ready = path.join(fixture.project.cwd, "ready-root_dogfood");
      if (physicalCores > 1) fs.writeFileSync(held, "");
      let settled = false;
      const confirming = withoutSpecBodyReads(fixture, "first graph version.confirm", () => publicConfirm(fixture),
        { runs: publicPlan.runs, expectedFirst: ["unit_engine", "unit_normalizer", "unit_parent_label"] })
        .finally(() => { settled = true; });
      const observeWhileHeld = async () => {
        if (physicalCores === 1) return;
        try {
          await expect.poll(() => settled || fs.existsSync(ready) && events(fixture).some(({ runId }) => runId === "root_contract_followup"),
            { timeout: 60_000 }).toBe(true);
          expect(settled).toBe(false);
          const heldNonce = fs.readFileSync(ready, "utf8");
          const finishes = readTrace<ChildFinish>(path.join(fixture.project.cwd, "run-finishes.jsonl"));
          expect(finishes.some(({ nonce }) => nonce === heldNonce)).toBe(false);
          const partial = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "durable group results during a live session");
          expect(partial.evidence).toContainEqual(expect.objectContaining({ runId: "root_system_contract", status: "passed" }));
          expect(partial.evidence.some(({ runId }) => runId === "root_dogfood")).toBe(false);
        } finally {
          fs.unlinkSync(held);
        }
      };
      const [result, observed] = await Promise.allSettled([confirming, observeWhileHeld()]);
      if (result.status === "rejected") throw result.reason;
      if (observed.status === "rejected") throw observed.reason;
      const confirmation = result.value;
      const outcome = await assertPublicConfirmation(fixture, plan, confirmation);
      assertRunEvents(fixture, plan, [], expected.map(({ id }) => id), "parallel");
      const started = events(fixture);
      assertToolStarts(fixture, plan, [], started);
      const intervals = childIntervals(fixture, started);
      for (const { id, file, prerequisites } of expected) {
        expect(started.find(({ runId }) => runId === id)?.testFile, id).toBe(file);
        for (const prerequisite of prerequisites) {
          expect(intervals.get(id)!.start, id).toBeGreaterThanOrEqual(intervals.get(prerequisite)!.finish);
        }
      }
      const preparations = readTrace<{ argument: string; exitCode: number; finishedAt: number }>(preparationFile);
      expect(preparations).toEqual([{ argument: PREPARATION_ARGUMENT, exitCode: 0, finishedAt: expect.any(Number) }]);
      for (const id of ["module_leaf", "unit_parent_label", "root_dogfood"]) {
        expect(intervals.get(id)!.start, id).toBeGreaterThanOrEqual(preparations[0]!.finishedAt);
      }
      const queried = data(await Acceptance.readAcceptanceView({ project: fixture.project, version: VERSION }), "verified graph results");
      expect(queried.check).toMatchObject({ passed: true, issues: [] });
      expect(evidenceByRun(queried.evidence)).toEqual(evidenceByRun(outcome.evidence));
      expect(events(fixture)).toEqual(started);
    });
  });

  it("locates missing session, group and list capabilities before running the plan", { timeout: 300_000 }, async () => {
    await directFixture(async (fixture) => {
      const leaf = fixture.modules[2]!;
      const unit = DIRECT_IMPLEMENTATIONS.find(({ run }) => run === "unit_normalizer")!;
      for (const [capability, id, owner, ownerFile, artifact] of [
        ["session", "module_leaf", leaf.test, leaf.file, leaf.artifact],
        ["group", unit.run, unit.owner + ":TEST", unit.file, unit.test],
        ["list", "module_leaf_contract", leaf.test, leaf.file, leaf.artifact],
      ] as const) {
        const { [capability]: _entry, ...runner } = SHARED_RUNNER;
        const configured = await saveSharedRunner(fixture, runner);
        expect(configured.layered).toMatchObject({ version: VERSION, plan: null, complete: false });
        await expect(executeOperation(fixture.project.cwd, "acceptance.run", {})).rejects.toMatchObject({
          code: "ACCEPTANCE_PLAN_REQUIRED", details: { issues: expect.arrayContaining([
            expect.objectContaining({ code: "ACCEPTANCE_RUN_NOT_CONFIGURED", field: "runs." + id, chunk: owner,
              file: ownerFile, message: expect.stringContaining(`(${artifact}): requires acceptance_runner.${capability}`) }),
          ]) },
        });
      }
      expect(await saveSharedRunner(fixture)).toMatchObject({ layered: { plan: { version: VERSION } } });
      const leafFile = path.join(fixture.project.cwd, leaf.artifact);
      const original = fs.readFileSync(leafFile);
      fs.unlinkSync(leafFile);
      try {
        await expect(publicConfirm(fixture)).rejects.toMatchObject({ code: "GENERATION_INVALID", details: {
          issues: expect.arrayContaining([expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: leaf.artifact, chunk: leaf.test })]),
        } });
      } finally {
        fs.writeFileSync(leafFile, original);
      }

      const prepared = data(await prepareGeneration({ project: fixture.project, owner: leaf.test }), "prepare grouped artifact");
      if (prepared.mode !== "prepare") throw new Error("Expected the leaf TEST delivery");
      writeFile(fixture.project.cwd, leaf.artifact, observedDirectTestProgram({ module_leaf: "assert.equal(require('../src/engine.cjs').sum(2, 3), 5);" }));
      const missingGroup = failure(await completeGeneration({ project: fixture.project, generationToken: prepared.delivery.token,
        changedFiles: [leaf.artifact] }), "GENERATION_INVALID");
      expect(missingGroup.details?.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ file: leaf.artifact, chunk: leaf.test, field: "module_leaf_contract",
          message: expect.stringContaining(DIRECT_GROUPS.module_leaf_contract!) }),
      ]));
      expect(events(fixture)).toEqual([]);
      expect(toolStarts(fixture)).toEqual([]);
      expect(fs.existsSync(path.join(fixture.project.cwd, "preparation-events.jsonl"))).toBe(false);
    });
  });

  it("keeps unrelated results when preparation fails and resumes only missing confirmation work", { timeout: 300_000 }, async () => {
    await directFixture(async (fixture) => {
      const configured = data(await Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "retry graph plan");
      if (configured.plan === null) throw new Error("The retry fixture has no derived plan");
      const { plan } = configured;
      const preparationFile = path.join(fixture.project.cwd, "preparation-events.jsonl");
      const stopPreparation = path.join(fixture.project.cwd, "fail-preparation");
      fs.writeFileSync(stopPreparation, "temporarily fail fixture preparation\n");
      await expect(publicConfirm(fixture)).rejects.toMatchObject({ code: "ACCEPTANCE_FAILED" });
      const independentRuns = ["unit_engine", "unit_normalizer", "module_leaf_contract"];
      const blockedByPreparation = ["unit_parent_label", "module_leaf"];
      const blockedAncestors = ["module_parent", ...fixture.modules[0]!.runs];
      assertRunEvents(fixture, plan, [], independentRuns, "parallel");
      const initialStarts = toolStarts(fixture);
      assertToolStarts(fixture, plan, [], events(fixture));
      const failed = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "failed preparation results");
      expect(failed.check.passed).toBe(false);
      assertRunResults(failed.evidence, [
        ...independentRuns.map((runId) => ({ runId, status: "passed" as const, exitCode: 0 })),
        ...blockedByPreparation.map((runId) => ({ runId, status: "not-run" as const, exitCode: null,
          reason: `Required preparation ${PREPARATION_NAME} did not pass: Process exited with 19` })),
        ...blockedAncestors.map((runId) => ({ runId, status: "not-run" as const, exitCode: null,
          reason: "A required prerequisite did not pass" })),
      ], plan);
      expect(readTrace<{ exitCode: number }>(preparationFile).map(({ exitCode }) => exitCode)).toEqual([19]);
      expect(data(await VersionOwner.readFinalConfirmation({ project: fixture.project, version: VERSION }), "failed preparation confirmation")).toBeNull();
      const retained = failed.evidence.filter(({ status }) => status === "passed");
      const originalRound = evidenceRound(failed, retained[0]!);
      expect(originalRound.purpose).toBe("version.confirm");

      fs.unlinkSync(stopPreparation);
      const skipLeaf = path.join(fixture.project.cwd, "skip-module_leaf");
      fs.writeFileSync(skipLeaf, "temporarily skip the prepared leaf group\n");
      const beforeSkip = events(fixture);
      await expect(publicConfirm(fixture)).rejects.toMatchObject({ code: "ACCEPTANCE_FAILED", details: {
        issues: expect.arrayContaining([expect.objectContaining({ code: "ACCEPTANCE_SKIPPED", field: "runs.module_leaf" })]),
      } });
      assertRunEvents(fixture, plan, beforeSkip, blockedByPreparation, "parallel");
      const startsAfterSkip = toolStarts(fixture);
      assertToolStarts(fixture, plan, initialStarts, events(fixture).slice(beforeSkip.length));
      const skipped = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "skipped prepared group");
      const skippedLeaf = skipped.evidence.filter(({ runId }) => runId === "module_leaf").at(-1);
      expect(skippedLeaf).toMatchObject({ status: "skipped", exitCode: 0 });
      expect(evidenceRound(skipped, skippedLeaf!)).toEqual(originalRound);
      const parentUnit = skipped.evidence.filter(({ runId }) => runId === "unit_parent_label").at(-1);
      expect(parentUnit).toMatchObject({ status: "passed", exitCode: 0 });
      expect(data(await VersionOwner.readFinalConfirmation({ project: fixture.project, version: VERSION }), "skipped group confirmation")).toBeNull();

      fs.unlinkSync(skipLeaf);
      const beforeRepair = events(fixture);
      const outcome = await assertPublicConfirmation(fixture, plan, await publicConfirm(fixture), [...retained, parentUnit!]);
      assertRunEvents(fixture, plan, beforeRepair, ["module_leaf", ...blockedAncestors], "parallel");
      assertToolStarts(fixture, plan, startsAfterSkip, events(fixture).slice(beforeRepair.length));
      expect(readTrace<{ exitCode: number }>(preparationFile).map(({ exitCode }) => exitCode)).toEqual([19, 0]);
      const repaired = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "completed graph retry");
      expect(repaired.check.passed).toBe(true);
      for (const result of outcome.evidence) {
        expect(repaired.evidence.find(({ id }) => id === result.id)).toEqual(result);
        expect(evidenceRound(repaired, result)).toEqual(originalRound);
      }
    });
  });

  it("resumes the same partial confirmation after terminating the CLI process", { timeout: 300_000 }, async () => {
    await directFixture(async (fixture) => {
      const configured = data(await Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "interruption fixture plan");
      if (configured.plan === null) throw new Error("The interruption fixture has no derived plan");
      const { plan } = configured;
      const pendingRuns = [INTERRUPTED_RUN, ...fixture.modules[0]!.runs];
      const cwd = fixture.project.cwd;
      const hold = path.join(cwd, INTERRUPTION_HOLD);
      const ready = path.join(cwd, INTERRUPTION_READY);
      const finishFile = path.join(cwd, "run-finishes.jsonl");
      const readPreparations = () => readTrace<{ argument: string; exitCode: number; finishedAt: number }>(path.join(cwd, "preparation-events.jsonl"));
      fs.writeFileSync(hold, "");
      const first = launchFixtureConfirmation(fixture);
      let interrupted: Event | undefined;
      let stoppedAt: number | undefined;
      try {
        await expect.poll(() => fs.existsSync(ready) || first.child.exitCode !== null || first.child.signalCode !== null,
          { timeout: 60_000 }).toBe(true);
        if (!fs.existsSync(ready)) throw new Error("Confirmation exited before the held TEST started: " + (await first.finished).stderr);
        const nonce = fs.readFileSync(ready, "utf8");
        interrupted = events(fixture).find((event) => event.runId === INTERRUPTED_RUN && event.nonce === nonce);
        expect(interrupted).toBeDefined();
        expect(readTrace<ChildFinish>(finishFile).some((event) => event.nonce === nonce)).toBe(false);
        expect(first.child.kill("SIGKILL")).toBe(true);
        expect((await first.finished).code).not.toBe(0);
      } finally {
        if (first.child.exitCode === null && first.child.signalCode === null) first.child.kill("SIGKILL");
        await first.finished;
        // Release the waiting fixture TEST only after its confirmation process has exited.
        fs.rmSync(hold, { force: true });
        const waiting = interrupted ?? events(fixture).find(({ runId }) => runId === INTERRUPTED_RUN);
        if (waiting !== undefined) {
          // A force-terminated TEST can disappear without running its exit callback.
          await expect.poll(() => !isFixtureProcessRunning(waiting.pid) ||
            readTrace<ChildFinish>(finishFile).some(({ nonce }) => nonce === waiting.nonce), { timeout: 10_000 }).toBe(true);
          stoppedAt = Date.now();
        }
      }

      if (interrupted === undefined || stoppedAt === undefined) throw new Error("The interrupted TEST process was not observed to stop");
      const started = events(fixture);
      const partial = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "interrupted confirmation results");
      const retained = partial.evidence;
      const retainedRunIds = plan.runs.map(({ id }) => id).filter((id) => !pendingRuns.includes(id));
      assertRunEvents(fixture, plan, [], [...retainedRunIds, INTERRUPTED_RUN], "parallel");
      const initialStarts = toolStarts(fixture);
      assertToolStarts(fixture, plan, [], started);
      assertRunResults(retained, retainedRunIds.map((runId) => ({ runId, status: "passed", exitCode: 0 })), plan);
      const originalRound = evidenceRound(partial, retained[0]!);
      expect(originalRound.purpose).toBe("version.confirm");
      expect(partial.check.passed).toBe(false);
      const status = await executeOperation(cwd, "acceptance.show", {}) as AcceptanceConfigResult;
      expect(status.layered).toMatchObject({ version: VERSION, complete: false });
      expect([...status.layered!.uncovered_runs].sort()).toEqual([...pendingRuns].sort());
      expect(data(await VersionOwner.readFinalConfirmation({ project: fixture.project, version: VERSION }), "interrupted final confirmation")).toBeNull();
      expect(events(fixture)).toEqual(started);
      expect(readPreparations()).toEqual([{ argument: PREPARATION_ARGUMENT, exitCode: 0, finishedAt: expect.any(Number) }]);
      // This prepared output is transient. Its pending consumer needs it in the restarted process.
      fs.unlinkSync(path.join(cwd, PREPARATION_ARGUMENT));

      const restarted = await launchFixtureConfirmation(fixture).finished;
      expect(restarted.code, restarted.stderr).toBe(0);
      const confirmed = data(JSON.parse(restarted.stdout) as Protocol.Result<VersionConfirmResult>, "restarted confirmation");
      const outcome = await assertPublicConfirmation(fixture, plan, confirmed, retained);
      assertRunEvents(fixture, plan, started, pendingRuns, "parallel");
      assertToolStarts(fixture, plan, initialStarts, events(fixture).slice(started.length));
      const completed = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "recovered confirmation results");
      expect(completed.check.passed).toBe(true);
      expect(evidenceByRun(completed.evidence)).toEqual(evidenceByRun(outcome.evidence));
      expect(await assertRecordedRuns(fixture, plan, outcome, "version.confirm", completed.ledger)).toEqual(originalRound);
      for (const result of retained) {
        expect(completed.ledger.records.find(({ id }) => id === result.id)).toEqual(partial.ledger.records.find(({ id }) => id === result.id));
      }
      const rerun = outcome.evidence.find(({ runId }) => runId === INTERRUPTED_RUN)!;
      const normalRuns = events(fixture).filter(({ nonce }) => nonce !== interrupted.nonce);
      const intervals = childIntervals(fixture, normalRuns);
      expect(intervals.get(INTERRUPTED_RUN)!.start).toBeGreaterThanOrEqual(stoppedAt);
      expect(Date.parse(rerun.startedAt!)).toBeGreaterThanOrEqual(stoppedAt);
      for (const runId of fixture.modules[0]!.runs) {
        expect(Date.parse(outcome.evidence.find((entry) => entry.runId === runId)!.startedAt!)).toBeGreaterThanOrEqual(Date.parse(rerun.finishedAt!));
      }
      const preparations = readPreparations();
      expect(preparations).toEqual([0, 0].map((exitCode) => ({ argument: PREPARATION_ARGUMENT, exitCode, finishedAt: expect.any(Number) })));
      expect(events(fixture).find(({ runId }) => runId === "root_dogfood")!.startedAt).toBeGreaterThanOrEqual(preparations[1]!.finishedAt);
    });
  });

  it("joins two real confirmation branches and retries each failed or blocked run through public confirmation", { timeout: 300_000 }, async () => {
    const rootRuns = ["root_a_independent", "root_b_controlled", "root_c_join"] as const;
    const [independent, controlled, join] = rootRuns;
    await withSandbox(async (sandbox) => {
      const fixture = await makeFixture(sandbox, 1, [...rootRuns]);
      const physicalCores = readPhysicalCoreCount();
      expect(Number.isSafeInteger(physicalCores) && physicalCores > 0).toBe(true);
      const parallel = physicalCores > 1;
      const plan = await configureSchedule(fixture, rootRuns);
      expect(plan.runs.map(({ id }) => id)).toEqual(["quality_root", "unit_engine", ...rootRuns]);
      expect(plan.after.find(({ run }) => run === join)?.prerequisites).toEqual(expect.arrayContaining([independent, controlled]));
      const confirmed = await confirmAfterBranchReadiness(fixture, [independent, controlled], parallel);
      const baseline = await assertPublicConfirmation(fixture, plan, confirmed);
      assertRunEvents(fixture, plan, [], undefined, "parallel");
      const observed = events(fixture);
      const intervals = childIntervals(fixture, observed);
      const branchA = intervals.get(independent)!;
      const branchB = intervals.get(controlled)!;
      // With multiple cores, each child was still waiting when the other published readiness.
      expect(branchA.releaseNonce).toBe(branchA.nonce);
      expect(branchB.releaseNonce).toBe(branchB.nonce);
      expect(intervals.get(join)!.start).toBeGreaterThanOrEqual(Math.max(branchA.finish, branchB.finish));
      const resultByRun = new Map(baseline.evidence.map((entry) => [entry.runId, entry]));
      expect(Date.parse(resultByRun.get(join)!.startedAt!)).toBeGreaterThanOrEqual(Math.max(
        Date.parse(resultByRun.get(independent)!.finishedAt!), Date.parse(resultByRun.get(controlled)!.finishedAt!),
      ));
      if (!parallel) {
        const [first, second] = observed.filter(({ runId }) => runId === independent || runId === controlled);
        expect(second!.startedAt).toBeGreaterThanOrEqual(intervals.get(first!.runId)!.finish);
        expect(Date.parse(resultByRun.get(second!.runId)!.startedAt!))
          .toBeGreaterThanOrEqual(Date.parse(resultByRun.get(first!.runId)!.finishedAt!));
      }

      const timeoutPlan = await configureSchedule(fixture, rootRuns, 5_000);
      const readResults = async (label: string) => data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), label);
      const control = path.join(fixture.project.cwd, `fail-${controlled}`);
      fs.writeFileSync(control, "timeout\n");
      const beforeTimeout = events(fixture);
      await expect(publicConfirm(fixture)).rejects.toMatchObject({ code: "ACCEPTANCE_FAILED", details: { issues: expect.arrayContaining([
        expect.objectContaining({ code: "ACCEPTANCE_FAILED", field: `runs.${controlled}`, message: expect.stringMatching(/timeout/i) }),
        expect.objectContaining({ code: "ACCEPTANCE_NOT_RUN", field: `runs.${join}`, message: expect.stringMatching(/prerequisite/i) }),
      ]) } });
      assertRunEvents(fixture, timeoutPlan, beforeTimeout, ["quality_root", "unit_engine", independent, controlled], "parallel");
      const timedProcess = events(fixture).slice(beforeTimeout.length).find(({ runId }) => runId === controlled)!;
      const finishes = readTrace<ChildFinish>(path.join(fixture.project.cwd, "run-finishes.jsonl"));
      expect(finishes.some(({ nonce }) => nonce === timedProcess.nonce)).toBe(false);
      const timeoutRecords = await readResults("public confirmation timeout and blocked successor");
      const baselineIds = new Set(baseline.evidence.map(({ id }) => id));
      const timeoutEvidence = timeoutRecords.evidence.filter(({ id }) => !baselineIds.has(id));
      const timedOut = timeoutEvidence.find(({ runId }) => runId === controlled)!;
      expect(timedOut).toMatchObject({ status: "failed", startedAt: expect.any(String), finishedAt: expect.any(String), reason: expect.stringMatching(/timeout/i) });
      expect(Date.parse(timedOut.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(timedOut.startedAt!));
      expect(timeoutEvidence.find(({ runId }) => runId === join)).toMatchObject({
        status: "not-run", startedAt: null, finishedAt: null,
      });
      const retained = timeoutEvidence.filter(({ status }) => status === "passed");
      expect(retained.map(({ runId }) => runId).sort()).toEqual(["quality_root", "unit_engine", independent].sort());
      const timeoutRound = evidenceRound(timeoutRecords, timedOut);
      expect(timeoutRound.purpose).toBe("version.confirm");
      expect(timeoutRound.roundId).not.toBe(evidenceRound(timeoutRecords, baseline.evidence[0]!).roundId);
      expect(data(await VersionOwner.readFinalConfirmation({ project: fixture.project, version: VERSION }), "confirmation after timeout")).toBeNull();

      const extended = await configureSchedule(fixture, rootRuns);
      expect(extended.runs).toEqual(timeoutPlan.runs.map((run) => run.id === controlled ? {
        ...run, command: { ...run.command, timeoutMs: 30_000 },
      } : run));
      fs.writeFileSync(control, "exit 7\n");
      const beforeFailure = events(fixture);
      await expect(publicConfirm(fixture)).rejects.toMatchObject({ code: "ACCEPTANCE_FAILED", details: { issues: expect.arrayContaining([
        expect.objectContaining({ code: "ACCEPTANCE_FAILED", field: `runs.${controlled}`, message: expect.stringContaining("7") }),
      ]) } });
      assertRunEvents(fixture, extended, beforeFailure, [controlled]);
      const failed = await readResults("real nonzero exit after timeout");
      const failedBranch = failed.evidence.filter(({ runId }) => runId === controlled).at(-1)!;
      expect(failedBranch).toMatchObject({ status: "failed", exitCode: 7 });
      expect(evidenceRound(failed, failedBranch)).toEqual(timeoutRound);

      fs.unlinkSync(control);
      const joinControl = path.join(fixture.project.cwd, `fail-${join}`);
      fs.writeFileSync(joinControl, "fail the newly unblocked successor\n");
      const beforeRepair = events(fixture);
      await expect(publicConfirm(fixture)).rejects.toMatchObject({ code: "ACCEPTANCE_FAILED", details: { issues: expect.arrayContaining([
        expect.objectContaining({ code: "ACCEPTANCE_FAILED", field: `runs.${join}`, message: expect.stringContaining("7") }),
      ]) } });
      assertRunEvents(fixture, extended, beforeRepair, [controlled, join]);
      const joined = await readResults("controlled branch passed and newly unblocked join failed");
      const passedBranch = joined.evidence.filter(({ runId }) => runId === controlled).at(-1)!;
      expect(passedBranch).toMatchObject({ status: "passed", exitCode: 0 });
      const failedJoin = joined.evidence.filter(({ runId }) => runId === join).at(-1)!;
      expect(failedJoin).toMatchObject({ status: "failed", exitCode: 7 });
      expect(Date.parse(failedJoin.startedAt!)).toBeGreaterThanOrEqual(Date.parse(passedBranch.finishedAt!));

      fs.unlinkSync(joinControl);
      const beforeJoinRetry = events(fixture);
      const repaired = await assertPublicConfirmation(fixture, extended, await publicConfirm(fixture), [...retained, passedBranch]);
      assertRunEvents(fixture, extended, beforeJoinRetry, [join]);
      const finalRecords = await readResults("same public confirmation round after repair");
      const repairedJoin = repaired.evidence.find(({ runId }) => runId === join)!;
      expect(repairedJoin.id).not.toBe(failedJoin.id);
      expect(evidenceRound(finalRecords, repairedJoin)).toEqual(timeoutRound);
    });
  });

  it("executes the full plan after an explicit run and again on the same version", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture);
      const first = await run(fixture, plan);
      assertRealEvidence(first, plan); assertRunEvents(fixture, plan, []);
      const original = await assertRecordedRuns(fixture, plan, first, "acceptance.run");

      const beforeConfirm = events(fixture);
      const confirmed = data(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "confirm after an explicit full run");
      assertRealEvidence(confirmed.acceptance, plan);
      assertNewResults(confirmed.acceptance, first.evidence);
      assertRunEvents(fixture, plan, beforeConfirm, undefined, "parallel");
      const confirmedRecords = await assertRecordedRuns(fixture, plan, confirmed.acceptance, "version.confirm");
      expect(original.purpose).toBe("acceptance.run");
      expect(confirmedRecords.purpose).toBe("version.confirm");
      expect(confirmedRecords.roundId).not.toBe(original.roundId);
      expect(confirmedRecords.codeFingerprint).toBe(original.codeFingerprint);

      const beforeRepeat = events(fixture);
      const repeated = data(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "confirm the same version again");
      assertRealEvidence(repeated.acceptance, plan);
      assertNewResults(repeated.acceptance, [...first.evidence, ...confirmed.acceptance.evidence]);
      assertRunEvents(fixture, plan, beforeRepeat, undefined, "parallel");
      const saved = await assertRecordedRuns(fixture, plan, repeated.acceptance, "version.confirm");
      expect(saved.purpose).toBe("version.confirm");
      expect(saved.roundId).not.toBe(confirmedRecords.roundId);
      expect(saved.codeFingerprint).toBe(confirmedRecords.codeFingerprint);
      expect(data(await VersionOwner.readFinalConfirmation({ project: fixture.project, version: VERSION }), "read repeat confirmation")?.result).toEqual(repeated);
    }, 3);
  });

  it("runs acceptance serially and recovers the same round by extending only the timed-out run", { timeout: 240_000 }, async () => {
    await withFixture(async (fixture) => {
      const behavior = { mode: "delay", waitMs: 8_000, timeoutMs: 5_000 } as const;
      const plan = await configure(fixture, { module_leaf: behavior });
      const blocked = ["module_parent", "root_dogfood", "root_system_contract"];
      const first = await run(fixture, plan);
      expect(first).toMatchObject({ ran: true, passed: false });
      const started = plan.runs.filter(({ id }) => !blocked.includes(id)).map(({ id }) => id);
      assertRunEvents(fixture, plan, [], started);
      const executions = started.map((runId) => first.evidence.find((entry) => entry.runId === runId)!);
      for (let index = 1; index < executions.length; index += 1) {
        expect(Date.parse(executions[index]!.startedAt!)).toBeGreaterThanOrEqual(Date.parse(executions[index - 1]!.finishedAt!));
      }
      const leaf = first.evidence.find(({ runId }) => runId === "module_leaf")!;
      expect(leaf).toMatchObject({ status: "failed", exitCode: null, reason: expect.stringMatching(/timeout/i) });
      for (const runId of blocked) expect(first.evidence.find((entry) => entry.runId === runId)).toMatchObject({
        status: "not-run", startedAt: null, finishedAt: null,
      });
      const readResults = async (label: string) => data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), label);
      const originalRound = evidenceRound(await readResults("independent timeout round"), leaf);
      expect(originalRound.purpose).toBe("acceptance.run");

      const extended = await configure(fixture, { module_leaf: { ...behavior, timeoutMs: 30_000 } });
      expect(extended.sources.artifacts).toEqual(plan.sources.artifacts);
      expect(extended.runs).toEqual(plan.runs.map((run) => run.id === "module_leaf" ? {
        ...run, command: { ...run.command, timeoutMs: 30_000 },
      } : run));
      const beforeRepair = events(fixture);
      const repaired = await run(fixture, extended);
      assertRealEvidence(repaired, extended, first.evidence.filter(({ status }) => status === "passed"));
      assertRunEvents(fixture, extended, beforeRepair, ["module_leaf", ...blocked]);
      const repairedLeaf = repaired.evidence.find(({ runId }) => runId === "module_leaf")!;
      expect(repairedLeaf.id).not.toBe(leaf.id);
      expect(evidenceRound(await readResults("independent repaired round"), repairedLeaf)).toEqual(originalRound);

      const beforeNew = events(fixture);
      const fresh = await run(fixture, extended);
      assertRealEvidence(fresh, extended);
      assertRunEvents(fixture, extended, beforeNew);
      assertNewResults(fresh, repaired.evidence);
      const next = evidenceRound(await readResults("new completed independent round"), fresh.evidence[0]!);
      expect(next).toMatchObject({ purpose: "acceptance.run", codeFingerprint: originalRound.codeFingerprint });
      expect(next.roundId).not.toBe(originalRound.roundId);
    }, 3);
  });

  it("invalidates a changed command between calls and executes all of the current required runs", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture), first = await run(fixture, plan); assertRealEvidence(first, plan);
      const updated = await configure(fixture, { root_dogfood: { env: { AIT_TEST_MARKER: "updated command input" } } });
      expect(updated.fingerprint).not.toBe(plan.fingerprint);
      const changedRun = first.evidence.find((entry) => entry.runId === "root_dogfood")!;
      expect(updated.reusableEvidenceIds).not.toContain(changedRun.id);
      expect(updated.reusableEvidenceIds.sort()).toEqual(first.evidence.filter((entry) => entry.runId !== "root_dogfood").map((entry) => entry.id).sort());
      const before = events(fixture);
      const outcome = data(await Acceptance.executeAcceptance({ project: fixture.project, plan: updated, purpose: "version.confirm" }), "confirm changed command inputs");
      assertRealEvidence(outcome, updated);
      assertRunEvents(fixture, updated, before, undefined, "parallel");
      expect(events(fixture).slice(before.length).find((entry) => entry.runId === "root_dogfood")?.marker).toBe("updated command input");
      assertNewResults(outcome, first.evidence);
    });
  });

  it("invalidates regenerated leaf TEST inputs and ancestor modules while rerunning unrelated required tests too", { timeout: 240_000 }, async () => {
    await withFixture(async (fixture) => {
      const behaviors = { quality_root: { mode: "controlled" as const } };
      const plan = await configure(fixture, behaviors);
      const control = path.join(fixture.project.cwd, "fail-quality_root");
      fs.writeFileSync(control, "fail the current round before revising TEST code\n");
      const first = await run(fixture, plan);
      expect(first).toMatchObject({ ran: true, passed: false, exitCode: 7 });
      const unstarted = ["root_dogfood", "root_system_contract"];
      assertRunEvents(fixture, plan, [], plan.runs.filter(({ id }) => !unstarted.includes(id)).map(({ id }) => id));
      expect(first.evidence.find(({ runId }) => runId === "quality_root")).toMatchObject({ status: "failed", exitCode: 7 });
      expect(first.evidence.find(({ runId }) => runId === "quality_parent")).toMatchObject({ status: "passed", exitCode: 0 });
      const previous = await assertRecordedRuns(fixture, plan, first, "acceptance.run");
      const leaf = fixture.modules[2]!;
      const delivery = data(await prepareGeneration({ project: fixture.project, tdd: leaf.testFile }), "prepare actual leaf test revision");
      if (delivery.mode !== "prepare") throw new Error("Expected a genuine leaf TEST delivery");
      fs.appendFileSync(path.join(fixture.project.cwd, leaf.artifact), "\n// next ordinary TEST revision\n");
      data(await completeGeneration({ project: fixture.project, generationToken: delivery.delivery.token, changedFiles: [leaf.artifact] }), "record actual revised TEST bytes");
      fs.unlinkSync(control);
      const updated = await configure(fixture, behaviors);
      const changed = updated.runFingerprints.filter((entry) => entry.fingerprint !== plan.runFingerprints.find((old) => old.runId === entry.runId)!.fingerprint).map((entry) => entry.runId);
      expect(changed.sort()).toEqual(["quality_leaf", "unit_engine", "module_leaf", "module_parent", "root_dogfood", "root_system_contract"].sort());
      for (const id of ["quality_root", "quality_parent"])
        expect(updated.runFingerprints.find(({ runId }) => runId === id)).toEqual(plan.runFingerprints.find(({ runId }) => runId === id));
      const before = events(fixture);
      const outcome = await run(fixture, updated);
      assertRealEvidence(outcome, updated);
      assertRunEvents(fixture, updated, before);
      assertNewResults(outcome, first.evidence);
      const current = await assertRecordedRuns(fixture, updated, outcome, "acceptance.run");
      expect(current.roundId).not.toBe(previous.roundId);
      expect(current.codeFingerprint).not.toBe(previous.codeFingerprint);
    }, 3);
  });

  it("runs unit, leaf, parent and both root scenes as eight independent processes in prerequisite order", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const root = fixture.modules[0]!, parent = fixture.modules[1]!, leaf = fixture.modules[2]!;
      const plan = await configure(fixture, { root_dogfood: { env: { AIT_TEST_MARKER: "独立 child environment" } } });
      expect(plan.runs).toHaveLength(8);
      expect(plan.after.find((entry) => entry.run === "module_parent")?.prerequisites).toContain("module_leaf");
      expect(plan.after.find((entry) => entry.run === "root_dogfood")?.prerequisites).toContain("module_parent");
      const outcome = await run(fixture, plan); assertRealEvidence(outcome, plan);
      const observed = events(fixture); expect(observed).toHaveLength(8); expect(new Set(observed.map((entry) => entry.nonce)).size).toBe(8);
      const position = (runId: string): number => observed.findIndex((entry) => entry.runId === runId);
      expect(position("unit_engine")).toBeGreaterThan(position("quality_leaf"));
      expect(position("module_leaf")).toBeGreaterThan(position("unit_engine"));
      expect(position("module_parent")).toBeGreaterThan(position("module_leaf"));
      for (const scene of root.runs) expect(position(scene)).toBeGreaterThan(position("module_parent"));
      expect(observed.every((entry) => entry.cwd === fixture.project.cwd)).toBe(true);
      expect(observed.find((entry) => entry.runId === "root_dogfood")?.marker).toBe("独立 child environment");
      expect(outcome.changedFiles).toEqual([]);
      const onlyUnits = outcome.evidence.filter((entry) => ![root.test, parent.test, leaf.test].includes(entry.target));
      expect(data(Acceptance.verifyAcceptance({ plan, evidence: onlyUnits, currentFingerprint: plan.fingerprint }), "unit success cannot replace modules").passed).toBe(false);
      const noParent = outcome.evidence.filter((entry) => entry.target !== parent.test);
      expect(data(Acceptance.verifyAcceptance({ plan, evidence: noParent, currentFingerprint: plan.fingerprint }), "child success cannot replace parent").passed).toBe(false);
      expect(data(await Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "results do not expire their own plan").plan?.fingerprint).toBe(plan.fingerprint);
    }, 3);
  });

  it("records real leaf failure and keeps parent and both root scenes not-run", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture, { module_leaf: { mode: "exit", exitCode: 23 } });
      const outcome = await run(fixture, plan); expect(outcome.ran).toBe(true); expect(outcome.passed).toBe(false); expect(outcome.exitCode).toBe(23);
      const actual = outcome.evidence.find((entry) => entry.runId === "module_leaf")!;
      expect(actual).toMatchObject({ status: "failed", exitCode: 23 }); expect(actual.reason).toContain("23");
      expect(actual.logRef).toBeNull();
      expect(outcome.issues).toContainEqual(expect.objectContaining({ code: "ACCEPTANCE_FAILED", message: expect.stringContaining("23") }));
      expect(outcome.issues).toContainEqual(expect.objectContaining({ code: "ACCEPTANCE_PROCESS_DIAGNOSTIC", message: expect.stringContaining("requested failure") }));
      const blocked = ["module_parent", "root_dogfood", "root_system_contract"];
      assertRunEvents(fixture, plan, [], plan.runs.filter((run) => !blocked.includes(run.id)).map((run) => run.id));
      await assertRecordedRuns(fixture, plan, outcome, "acceptance.run");
      for (const runId of ["module_parent", "root_dogfood", "root_system_contract"]) {
        expect(outcome.evidence.find((entry) => entry.runId === runId)).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null });
        expect(events(fixture).some((entry) => entry.runId === runId)).toBe(false);
      }
      expect(data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "failed layered evidence").check.passed).toBe(false);
    }, 3);
  });

  it("starts a full round after regenerating managed product code during an incomplete round", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const behaviors = { root_dogfood: { mode: "controlled" as const } };
      const baselineRef = { kind: "baseline" } as const;
      const beforeConfiguration = data(await readMutationSnapshot({ project: fixture.project, version: baselineRef }), "baseline before acceptance configuration");
      expect(beforeConfiguration.semantic).toEqual(fixture.baseline.semantic);
      expect(beforeConfiguration.storage).toEqual(fixture.baseline.storage);

      const plan = await configure(fixture, behaviors);
      const configuredBaseline = data(await readMutationSnapshot({ project: fixture.project, version: baselineRef }), "baseline after acceptance configuration");
      expect(configuredBaseline.semantic).toEqual(beforeConfiguration.semantic);
      // Storage includes the captured document, graph and index bytes.
      expect(configuredBaseline.storage).toEqual(beforeConfiguration.storage);
      const control = path.join(fixture.project.cwd, "fail-root_dogfood");
      fs.writeFileSync(control, "fail an actual required run before revising product code\n");
      const incomplete = await run(fixture, plan);
      expect(incomplete).toMatchObject({ ran: true, passed: false, exitCode: 7 });
      assertRunEvents(fixture, plan, []);
      const previous = await assertRecordedRuns(fixture, plan, incomplete, "acceptance.run");

      const delivery = data(await prepareGeneration({ project: fixture.project, tdd: IMPL_FILE }), "prepare the managed product change");
      if (delivery.mode !== "prepare") throw new Error("Expected a genuine product code delivery");
      fs.writeFileSync(path.join(fixture.project.cwd, IMPL_ARTIFACT), REVISED_IMPLEMENTATION);
      data(await completeGeneration({ project: fixture.project, generationToken: delivery.delivery.token, changedFiles: [IMPL_ARTIFACT] }), "save the revised product bytes");
      fs.unlinkSync(control);
      const revised = await configure(fixture, behaviors);
      expect(revised.sources.artifacts.filter(({ path: artifact }) => artifact === IMPL_ARTIFACT)).toEqual([{ path: IMPL_ARTIFACT, sha256: digest(REVISED_IMPLEMENTATION) }]);
      expect(revised.sources.artifacts.filter(({ path: artifact }) => artifact !== IMPL_ARTIFACT)).toEqual(plan.sources.artifacts.filter(({ path: artifact }) => artifact !== IMPL_ARTIFACT));
      const before = events(fixture);
      const outcome = await run(fixture, revised);
      assertRealEvidence(outcome, revised);
      assertRunEvents(fixture, revised, before);
      assertNewResults(outcome, incomplete.evidence);
      const current = await assertRecordedRuns(fixture, revised, outcome, "acceptance.run");
      expect(current.roundId).not.toBe(previous.roundId);
      expect(current.codeFingerprint).not.toBe(previous.codeFingerprint);
      const baseline = data(await readMutationSnapshot({ project: fixture.project, version: baselineRef }), "baseline remains isolated");
      expect(baseline).toEqual(configuredBaseline);
    });
  });

  it("reports a run-result write failure and preserves earlier durable results", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture);
      const failedRun = "root_dogfood";
      const failedIndex = plan.runs.findIndex(({ id }) => id === failedRun);
      expect(failedIndex).toBeGreaterThan(0);
      const empty = data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind: "acceptance" }), "read empty acceptance ledger");
      const recordsDirectory = path.join(fixture.project.cwd, path.dirname(empty.index.path), "records");
      const originalRename = fs.promises.rename;
      let unpublished: Acceptance.Evidence | undefined;
      const renameSpy = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
        if (path.dirname(String(to)) === recordsDirectory) {
          const staged = JSON.parse(await fs.promises.readFile(from, "utf8")) as { record: { payloadBase64: string } };
          const payload = JSON.parse(Buffer.from(staged.record.payloadBase64, "base64").toString("utf8")) as { schema: string; evidence?: Acceptance.Evidence };
          if (payload.schema === "ait-acceptance-result/1" && payload.evidence?.runId === failedRun) {
            unpublished = payload.evidence;
            throw Object.assign(new Error("controlled structured result persistence EIO"), { code: "EIO" });
          }
        }
        return originalRename(from, to);
      });
      let result: Protocol.Result<Acceptance.Outcome>;
      try { result = await Acceptance.runAcceptance({ project: fixture.project, plan }); }
      finally { renameSpy.mockRestore(); }
      const rejected = failure(result, "WRITE_FAILED");
      expect(unpublished).toMatchObject({ runId: failedRun, status: "passed", exitCode: 0, finishedAt: expect.any(String) });
      expect(rejected.error).toContain("controlled structured result persistence EIO");
      expect(rejected.details?.effect).toBe("partial");
      const started = events(fixture);
      assertRunEvents(fixture, plan, [], plan.runs.slice(0, failedIndex + 1).map(({ id }) => id));
      const partial = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "results after failed publication");
      assertRunResults(partial.evidence, plan.runs.slice(0, failedIndex).map(({ id }) => ({ runId: id, status: "passed", exitCode: 0 })), plan);
      expect(partial.ledger.records.some(({ id }) => id === unpublished!.id)).toBe(false);
      expect(partial.check.passed).toBe(false);
      const originalRound = evidenceRound(partial, partial.evidence[0]!);

      const repaired = await run(fixture, plan);
      assertRealEvidence(repaired, plan, partial.evidence);
      assertRunEvents(fixture, plan, started, plan.runs.slice(failedIndex).map(({ id }) => id));
      expect(repaired.evidence.find(({ runId }) => runId === failedRun)?.id).not.toBe(unpublished!.id);
      expect(await assertRecordedRuns(fixture, plan, repaired, "acceptance.run")).toEqual(originalRound);
    });
  });

  it("blocks final confirmation when a real zero-exit process reports invalid results", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const runId = "root_dogfood";
      const plan = await configure(fixture, { [runId]: { mode: "json", reporter: "split", report: {} } });
      await expect(publicConfirm(fixture)).rejects.toMatchObject({ code: "ACCEPTANCE_FAILED", details: { issues: expect.arrayContaining([
        expect.objectContaining({ code: "ACCEPTANCE_FAILED", field: `runs.${runId}`, message: expect.stringMatching(/structured runner/i) }),
      ]) } });
      assertRunEvents(fixture, plan, [], undefined, "parallel");
      const completed = events(fixture);
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "saved zero-exit evidence");
      expect(records.check.passed).toBe(false);
      const invalid = records.evidence.find((entry) => entry.runId === runId)!;
      expect(invalid).toMatchObject({ status: "failed", exitCode: 0, signal: null, logRef: null,
        startedAt: expect.any(String), finishedAt: expect.any(String), reason: expect.stringMatching(/structured runner/i) });
      await assertRecordedRuns(fixture, plan, records, "version.confirm", records.ledger);
      expect(data(await VersionOwner.readFinalConfirmation({ project: fixture.project, version: VERSION }), "no final result from an invalid report")).toBeNull();
      expect(await executeOperation(fixture.project.cwd, "acceptance.show", {})).toMatchObject({ layered: {
        version: VERSION, plan_fingerprint: plan.fingerprint, complete: false, uncovered_runs: [runId],
        evidence: expect.arrayContaining([expect.objectContaining({ evidence_id: invalid.id, run_id: runId,
          status: "failed", exit_code: 0, reason: invalid.reason, log_ref: null })]),
      } });
      expect(events(fixture)).toEqual(completed);
    });
  });

  it("accepts the complete JSON report produced by the installed Vitest runner executing the managed test artifact", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const input = await planInput(fixture); const actualTest = path.join(fixture.project.cwd, fixture.modules[0]!.artifact);
      const runner = path.join(ORIGINAL_ROOT, "node_modules", "vitest", "vitest.mjs");
      expect(fs.statSync(runner).isFile()).toBe(true);
      input.configuredRuns = input.configuredRuns.map((entry) => entry.id === "root_dogfood" ? { ...entry, command: {
        ...entry.command, args: [runner, "run", actualTest, "--globals", "--reporter=json", "--pool=forks", "--maxWorkers=1", "--minWorkers=1", "--no-file-parallelism"], timeoutMs: 30_000,
      } } : entry);
      input.sources = data(await Acceptance.readAcceptanceSources({ project: fixture.project, version: VERSION, configuredRuns: input.configuredRuns }), "actual Vitest command inputs");
      const proposed = data(Acceptance.planAcceptance(input), "actual Vitest process plan");
      const configured = data(await Acceptance.configureAcceptance({ project: fixture.project, command: "real Vitest JSON runner", plan: proposed }), "save actual Vitest command");
      const outcome = await run(fixture, configured.plan!); assertRealEvidence(outcome, configured.plan!);
      const cases = readTrace<string>(path.join(fixture.project.cwd, "vitest-cases.jsonl"));
      expect(cases).toEqual(["sum", "rejected-input"]);
      assertRunEvents(fixture, configured.plan!, []);
      await assertRecordedRuns(fixture, configured.plan!, outcome, "acceptance.run");
      expect(data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "actual runner saved evidence").check.passed).toBe(true);
    });
  });

  it("restores the selected artifact, retains design and invalidates affected acceptance", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const accepted = await run(fixture, plan); assertRealEvidence(accepted, plan);
      const unitId = accepted.evidence.find((entry) => entry.runId === "unit_engine")!.id;
      const specification = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: VERSION } }), "accepted original design");
      const preview = data(await planRevert({ project: fixture.project, target: { kind: "artifacts", version: VERSION, tdds: [IMPL_FILE] } }), "actual artifact restore preview");
      expect(preview.preserveSpecs).toBe(true); expect(fs.existsSync(path.join(fixture.project.cwd, IMPL_ARTIFACT))).toBe(true);
      const restored = data(await executeRevert({ project: fixture.project, target: preview.target, expectedFingerprint: preview.fingerprint, confirm: true }), "actual artifact restore");
      expect(restored.kind).toBe("artifacts"); expect(restored.phase).toBe("tdd-confirm"); expect(fs.existsSync(path.join(fixture.project.cwd, IMPL_ARTIFACT))).toBe(false);
      expect(data(await readVersionSnapshot({ project: fixture.project, version: VERSION }), "design remains confirmed").phase).toBe("tdd-confirm");
      const retained = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: VERSION } }), "retained specification");
      expect(retained.semantic.documents).toEqual(specification.semantic.documents); expect(retained.semantic.edges).toEqual(specification.semantic.edges);
      const ledger = data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind: "acceptance" }), "artifact restore invalidation ledger");
      expect(ledger.activeIds).not.toContain(unitId); expect(ledger.records.some((entry) => entry.id === unitId)).toBe(true);
      const generated = data(await prepareGeneration({ project: fixture.project, tdd: IMPL_FILE }), "regenerate retained design");
      if (generated.mode !== "prepare") throw new Error("Expected a genuine regeneration delivery");
      fs.writeFileSync(path.join(fixture.project.cwd, IMPL_ARTIFACT), IMPLEMENTATION);
      data(await completeGeneration({ project: fixture.project, generationToken: generated.delivery.token, changedFiles: [IMPL_ARTIFACT] }), "regenerate actual original bytes");
      const replanned = await configure(fixture); expect(replanned.reusableEvidenceIds).not.toContain(unitId);
    });
  });
});

describe("module-acceptance-historical_results | historical ordinary results", () => {
  it("reads structured results without a log directory and without rewriting records", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const outcome = await run(fixture, plan); assertRealEvidence(outcome, plan);
      const beforeRead = tree(path.join(fixture.project.cwd, "project-docs")), beforeEvents = events(fixture);
      const shown = await executeOperation(fixture.project.cwd, "acceptance.show", {}) as AcceptanceConfigResult;
      expect(shown).toMatchObject({ command: "fixture acceptance", layered: {
        version: VERSION, plan_fingerprint: plan.fingerprint, complete: true, uncovered_runs: [],
      } });
      expect(evidenceByRun((shown.layered?.evidence ?? []).map(({ evidence_id, run_id, status, exit_code, log_ref }) => ({
        evidence_id, runId: run_id, status, exit_code, log_ref,
      })))).toEqual(evidenceByRun(outcome.evidence).map(({ id, runId }) => ({
        evidence_id: id, runId, status: "passed", exit_code: 0, log_ref: null,
      })));
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "current result without log files");
      expect(records.check.passed).toBe(true); expect(evidenceByRun(records.evidence)).toEqual(evidenceByRun(outcome.evidence));
      await assertRecordedRuns(fixture, plan, outcome, "acceptance.run", records.ledger);
      assertNoLogs(fixture, VERSION);
      expect(tree(path.join(fixture.project.cwd, "project-docs"))).toEqual(beforeRead);
      expect(events(fixture)).toEqual(beforeEvents);
    });
  });

  it("retries a failed confirmation and reads the merged result without starting TESTs", { timeout: 600_000 }, async () => {
    await withFixture(async (fixture) => {
      const { plan, publicPlan } = await configurePublic(fixture, true);
      const control = path.join(fixture.project.cwd, "fail-root_dogfood");
      fs.writeFileSync(control, "fail the first real historical run\n");
      const first = await run(fixture, plan);
      expect(first).toMatchObject({ ran: true, passed: false, exitCode: 7 });
      expect(first.evidence.find((entry) => entry.runId === "root_dogfood")).toMatchObject({ status: "failed", exitCode: 7 });
      const beforeFailure = events(fixture);
      const rejected = failure(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "ACCEPTANCE_FAILED");
      expect(rejected.details?.issues).toContainEqual(expect.objectContaining({ code: "ACCEPTANCE_FAILED", message: expect.stringContaining("7") }));
      assertRunEvents(fixture, plan, beforeFailure, undefined, "parallel");
      const recorded = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "failed confirmation round before retry");
      const explicitIds = new Set(first.evidence.map(({ id }) => id));
      const failedEvidence = recorded.evidence.filter(({ id }) => !explicitIds.has(id));
      const failedRound = await assertRecordedRuns(fixture, plan, { evidence: failedEvidence }, "version.confirm", recorded.ledger);
      const savedBeforeRetry = failedEvidence.filter(({ status }) => status === "passed");
      expect(savedBeforeRetry).toHaveLength(plan.runs.length - 1);
      fs.unlinkSync(control);
      const beforeExplicitRepair = events(fixture);
      const second = await run(fixture, plan);
      const earlierExplicit = first.evidence.filter(({ status }) => status === "passed");
      assertRealEvidence(second, plan, earlierExplicit);
      assertRunEvents(fixture, plan, beforeExplicitRepair, ["root_dogfood"]);
      const beforeConfirm = events(fixture);
      const confirmation = data(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "confirm actual failed-then-passed version");
      assertRealEvidence(confirmation.acceptance, plan, savedBeforeRetry);
      expect(confirmation.acceptance.evidence.filter(({ runId }) => runId !== "root_dogfood").map(({ id }) => id).sort()).toEqual(savedBeforeRetry.map(({ id }) => id).sort());
      assertNewResults(confirmation.acceptance, [...first.evidence, ...second.evidence]);
      assertRunEvents(fixture, plan, beforeConfirm, ["root_dogfood"]);
      const repaired = await assertRecordedRuns(fixture, plan, confirmation.acceptance, "version.confirm");
      const explicit = await assertRecordedRuns(fixture, plan, second, "acceptance.run");
      expect(repaired).toEqual(failedRound);
      expect(repaired.roundId).not.toBe(explicit.roundId);
      const afterConfirm = events(fixture);
      let finalStateQueries = 0;
      const noFinalRecursion = vi.spyOn(VersionOwner, "readVersionSnapshot").mockImplementation(async () => {
        finalStateQueries += 1; throw new Error("Configuration read entered final Version evaluation");
      });
      try {
        const configured = data(await Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "confirmed configuration reads active identity");
        expect(configured.check.passed).toBe(true); expect(configured.plan?.fingerprint).toBe(plan.fingerprint);
        expect(finalStateQueries).toBe(0);
      } finally { noFinalRecursion.mockRestore(); }
      expect(data(await mergeVersion({ project: fixture.project, version: VERSION, accepted: true,
        confirmationToken: confirmation.confirmationToken }), "merge actual ordinary acceptance version").merged).toBe(true);
      const before = tree(fixture.base);
      const shown = data(await Acceptance.readAcceptanceView({ project: fixture.project, version: VERSION, mode: "historical" }), "read saved ordinary historical acceptance");
      expect(shown).toMatchObject({ version: VERSION, mode: "historical", publicPlan, check: { passed: true } });
      expect(shown.evidence).toEqual(confirmation.acceptance.evidence);
      expect(shown.evidence.map((entry) => entry.id).sort()).toEqual(confirmation.acceptance.evidence.map((entry) => entry.id).sort());
      failure(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }), "NO_ACTIVE_VERSION");
      expect(data(await Acceptance.readAcceptanceView({ project: fixture.project, version: VERSION, mode: "historical" }), "repeat normal historical read")).toEqual(shown);
      expect(tree(fixture.base)).toEqual(before); expect(events(fixture)).toEqual(afterConfirm);
    });
  });
});

describe("module-acceptance-historical_results | merged baseline continuity", () => {
  // Every continuation starts with the same real merged history. Only its new
  // version, configuration, child processes and resulting evidence belong to the case.
  const withMergedBaseline = fixtureTemplate(async (fixture) => {
    const { plan } = await configurePublic(fixture);
    return { plan, confirmation: await mergeAcceptedVersion(fixture, plan) };
  }, 3);

  it("reads three real merged versions without logs and rejects a damaged recorded result", { timeout: 600_000 }, async () => {
    await withMergedBaseline(async (fixture, { plan: baselinePlan, confirmation: firstConfirmation }) => {
      const readLedger = (version: string) => Registry.readRecords({ project: fixture.project, version, kind: "acceptance" });
      const evidenceRoot = path.join(fixture.project.metaRoot, "evidence");
      const referenceFor = (version: string) => path.join(evidenceRoot, version + ".ref.json");
      const firstLedger = data(await readLedger(VERSION), "first merged acceptance records");
      expect(fs.statSync(path.join(fixture.project.cwd, firstLedger.index.path)).isFile()).toBe(true);
      const originalLedgers = new Map([[VERSION, firstLedger]]);
      const counter = events(fixture);
      failure(await mergeVersion({ project: fixture.project, version: VERSION, accepted: true,
        confirmationToken: firstConfirmation.confirmationToken }), "PHASE_NOT_OPEN");
      expect(events(fixture)).toEqual(counter);

      const expected = new Map([[VERSION, firstConfirmation.acceptance.evidence]]);
      const previous = [...firstConfirmation.acceptance.evidence];
      for (const version of [NEXT_VERSION, THIRD_VERSION]) {
        const before = events(fixture);
        await advanceContinuityVersion(fixture, version);
        const { plan } = await configurePublic(fixture, false, version);
        expect(plan.sources.artifacts).toEqual(baselinePlan.sources.artifacts);
        expect(plan.runs.map(({ id }) => id)).toEqual(baselinePlan.runs.map(({ id }) => id));
        const current = data(await Acceptance.readAcceptanceView({ project: fixture.project, version }), "unexecuted current view");
        expect(current.check.passed).toBe(false);
        expect(current.evidence).toEqual([]);
        expect(events(fixture)).toEqual(before);
        const confirmation = await mergeAcceptedVersion(fixture, plan, previous);
        expected.set(version, confirmation.acceptance.evidence);
        const ledger = data(await readLedger(version), "read the newly merged acceptance ledger");
        expect(fs.statSync(path.join(fixture.project.cwd, ledger.index.path)).isFile()).toBe(true);
        originalLedgers.set(version, ledger);
        previous.push(...confirmation.acceptance.evidence);
      }

      const completed = events(fixture);
      expect(completed).toHaveLength(counter.length + baselinePlan.runs.length * 2);
      const query = (version: string) => Acceptance.readAcceptanceView({ project: fixture.project, version, mode: "historical" });
      const documents = path.dirname(fixture.project.docsRoot);
      for (const version of [VERSION, NEXT_VERSION]) {
        expect(fs.existsSync(path.join(evidenceRoot, version))).toBe(false);
        expect(fs.statSync(referenceFor(version)).isFile()).toBe(true);
      }
      expect(fs.statSync(path.join(evidenceRoot, THIRD_VERSION)).isDirectory()).toBe(true);
      expect(fs.existsSync(referenceFor(THIRD_VERSION))).toBe(false);
      const beforeReads = tree(documents);
      for (const [version, evidence] of expected) {
        assertNoLogs(fixture, version);
        const historical = data(await query(version), "read the version's own merged execution");
        expect(historical).toMatchObject({ version, mode: "historical", check: { passed: true } });
        expect(evidenceByRun(historical.evidence)).toEqual(evidenceByRun(evidence));
        expect(data(await readLedger(version), "read original acceptance records after later merges")).toEqual(originalLedgers.get(version));
        expect(data(await query(version), "repeat merged result query")).toEqual(historical);
      }
      expect(tree(documents)).toEqual(beforeReads);
      expect(events(fixture)).toEqual(completed);

      const record = archivedRecordFile(fixture.project, originalLedgers.get(THIRD_VERSION)!, expected.get(THIRD_VERSION)![0]!.id);
      const original = fs.readFileSync(record);
      try {
        fs.appendFileSync(record, "corrupt saved acceptance result\n");
        const damaged = fs.readFileSync(record);
        failure(await query(THIRD_VERSION), "SOURCE_INVALID");
        expect(fs.readFileSync(record)).toEqual(damaged);
      } finally {
        fs.writeFileSync(record, original);
      }
      const restoredBaseline = data(await query(THIRD_VERSION), "restored baseline results");
      expect(restoredBaseline.check.passed).toBe(true);
      expect(evidenceByRun(restoredBaseline.evidence)).toEqual(evidenceByRun(expected.get(THIRD_VERSION)!));

      const reference = referenceFor(VERSION);
      const referencePath = path.relative(fixture.project.cwd, reference).split(path.sep).join("/");
      const originalReference = fs.readFileSync(reference);
      const firstBinding = JSON.parse(originalReference.toString("utf8")) as { schema: string; version: string; commit: string; tree: string };
      const nextBinding = JSON.parse(fs.readFileSync(referenceFor(NEXT_VERSION), "utf8")) as { commit: string; tree: string };
      expect(nextBinding.commit).not.toBe(firstBinding.commit);
      const wrongReference = Buffer.from(JSON.stringify({ ...firstBinding, commit: nextBinding.commit, tree: nextBinding.tree }) + "\n");
      try {
        fs.unlinkSync(reference);
        const missing = failure(await query(VERSION), "SOURCE_MISSING");
        expect(missing.details?.issues).toContainEqual(expect.objectContaining({ file: referencePath }));
        expect(fs.existsSync(reference)).toBe(false);
        expect(fs.existsSync(path.join(evidenceRoot, VERSION))).toBe(false);

        fs.writeFileSync(reference, wrongReference);
        const mismatched = failure(await query(VERSION), "SOURCE_INVALID");
        expect(mismatched.details?.issues).toContainEqual(expect.objectContaining({ file: referencePath }));
        expect(fs.readFileSync(reference)).toEqual(wrongReference);
        expect(fs.existsSync(path.join(evidenceRoot, VERSION))).toBe(false);
      } finally {
        fs.writeFileSync(reference, originalReference);
      }
      const restoredHistory = data(await query(VERSION), "restored historical results");
      expect(restoredHistory.check.passed).toBe(true);
      expect(evidenceByRun(restoredHistory.evidence)).toEqual(evidenceByRun(firstConfirmation.acceptance.evidence));
      expect(tree(documents)).toEqual(beforeReads);
      expect(events(fixture)).toEqual(completed);
    });
  });

  it.each(["artifact", "source", "coverage"] as const)("executes every required run after a real %s change", { timeout: 600_000 }, async (kind) => {
    await withMergedBaseline(async (fixture, { plan: baselinePlan, confirmation: original }) => {
      const counter = events(fixture);
      await advanceContinuityVersion(fixture, NEXT_VERSION, kind === "source" || kind === "coverage" ? kind : "unchanged");
      if (kind === "artifact") {
        const prepared = data(await prepareGeneration({ project: fixture.project, version: NEXT_VERSION, tdd: IMPL_FILE }), "deliver actual implementation byte change");
        if (prepared.mode !== "prepare") throw new Error("Expected real implementation delivery");
        fs.appendFileSync(path.join(fixture.project.cwd, IMPL_ARTIFACT), "\n// changed managed implementation bytes\n");
        data(await completeGeneration({ project: fixture.project, generationToken: prepared.delivery.token, changedFiles: [IMPL_ARTIFACT] }), "receipt actual new implementation bytes");
      }
      const { plan } = await configurePublic(fixture, false, NEXT_VERSION);
      const changedArtifacts = plan.sources.artifacts.filter((entry) => baselinePlan.sources.artifacts.find((old) => old.path === entry.path)?.sha256 !== entry.sha256);
      expect(changedArtifacts.map((entry) => entry.path)).toEqual([IMPL_ARTIFACT]);
      const confirmation = await mergeAcceptedVersion(fixture, plan, original.acceptance.evidence);
      const outcome = confirmation.acceptance;
      const observed = events(fixture).slice(counter.length).map((entry) => entry.runId);
      expect([...observed].sort()).toEqual(plan.runs.map(({ id }) => id).sort());
      const recordedByRun = new Map(outcome.evidence.map((entry) => [entry.runId, entry]));
      for (const [prerequisite, dependent] of [
        ["unit_engine", "module_leaf"],
        ["module_leaf", "module_parent"],
        ["module_parent", "root_dogfood"],
        ["module_parent", "root_system_contract"],
      ] as const) {
        expect(observed.indexOf(dependent), dependent).toBeGreaterThan(observed.indexOf(prerequisite));
        expect(Date.parse(recordedByRun.get(dependent)!.startedAt!), dependent)
          .toBeGreaterThanOrEqual(Date.parse(recordedByRun.get(prerequisite)!.finishedAt!));
      }
      const view = data(await Acceptance.readAcceptanceView({ project: fixture.project, version: NEXT_VERSION, mode: "historical" }), "second merged version has its own executions");
      expect(view.check.passed).toBe(true); expect(evidenceByRun(view.evidence)).toEqual(evidenceByRun(outcome.evidence));
    });
  });

  it("keeps current failed, not-run and invalidated results authoritative over merged baseline passes", { timeout: 600_000 }, async () => {
    await withFixture(async (fixture) => {
      const { plan: baselinePlan } = await configurePublic(fixture, false, VERSION, true);
      const baseline = await mergeAcceptedVersion(fixture, baselinePlan);
      const original = baseline.acceptance;
      await advanceContinuityVersion(fixture, NEXT_VERSION);
      const { plan } = await configurePublic(fixture, false, NEXT_VERSION, true);
      const beforeFirst = events(fixture);
      failure(await mergeVersion({ project: fixture.project, version: NEXT_VERSION, accepted: true,
        confirmationToken: baseline.confirmationToken }), "CONFIRMATION_REQUIRED");
      expect(events(fixture)).toEqual(beforeFirst);
      const earlier = data(await confirmVersion({ project: fixture.project, version: NEXT_VERSION, accepted: true }), "establish a real earlier current confirmation");
      assertRealEvidence(earlier.acceptance, plan); assertNewResults(earlier.acceptance, original.evidence);
      assertRunEvents(fixture, plan, beforeFirst, undefined, "parallel");
      const control = path.join(fixture.project.cwd, "fail-module_leaf"); fs.writeFileSync(control, "actual current leaf failure\n");
      const beforeFailure = events(fixture);
      const rejected = failure(await confirmVersion({ project: fixture.project, version: NEXT_VERSION, accepted: true }), "ACCEPTANCE_FAILED");
      expect(rejected.details?.issues).toContainEqual(expect.objectContaining({ code: "ACCEPTANCE_FAILED", message: expect.stringContaining("7") }));
      expect(rejected.details?.issues).toContainEqual(expect.objectContaining({ code: "ACCEPTANCE_PROCESS_DIAGNOSTIC", message: expect.stringContaining("controlled failure") }));
      const blocked = ["module_parent", "root_dogfood", "root_system_contract"];
      assertRunEvents(fixture, plan, beforeFailure, plan.runs.filter((run) => !blocked.includes(run.id)).map((run) => run.id), "parallel");
      const current = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: NEXT_VERSION }), "new failed results are authoritative");
      expect(current.records.check.passed).toBe(false); expect(current.records.inherited ?? []).toEqual([]);
      expect(current.records.evidence.every((entry) => !original.evidence.some((old) => old.id === entry.id))).toBe(true);
      const earlierIds = new Set(earlier.acceptance.evidence.map((item) => item.id));
      const failed = current.records.evidence.filter((item) => !earlierIds.has(item.id));
      expect(failed).toHaveLength(plan.runs.length);
      expect(failed.find((entry) => entry.runId === "module_leaf")).toMatchObject({ status: "failed", exitCode: 7, logRef: null });
      for (const runId of blocked) expect(failed.find((entry) => entry.runId === runId)).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null });
      const beforeMerge = events(fixture);
      failure(await mergeVersion({ project: fixture.project, version: NEXT_VERSION, accepted: true, confirmationToken: earlier.confirmationToken }), "CONFIRMATION_REQUIRED");
      expect(events(fixture)).toEqual(beforeMerge);
      fs.unlinkSync(control);
      const beforeRepair = events(fixture);
      const repaired = data(await confirmVersion({ project: fixture.project, version: NEXT_VERSION, accepted: true }), "fully reconfirm after fixing the leaf").acceptance;
      const retained = failed.filter(({ status }) => status === "passed");
      const reruns = ["module_leaf", ...blocked];
      assertRealEvidence(repaired, plan, retained);
      assertRunEvents(fixture, plan, beforeRepair, plan.runs.filter(({ id }) => reruns.includes(id)).map(({ id }) => id), "parallel");
      expect(repaired.evidence.filter(({ runId }) => !reruns.includes(runId))).toEqual(plan.runs.flatMap(({ id }) => retained.filter(({ runId }) => runId === id)));
      assertNewResults({ ...repaired, evidence: repaired.evidence.filter(({ runId }) => reruns.includes(runId)) }, [...original.evidence, ...earlier.acceptance.evidence, ...failed]);
      await assertRecordedRuns(fixture, plan, repaired, "version.confirm");
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: NEXT_VERSION }), "current successful physical result ledger");
      const root = fixture.modules[0]!.test;
      const invalidation = data(Acceptance.proposeAcceptanceInvalidation({ records, affected: [root], reason: "Labelled negative current stale decision" }), "invalidate actual current root identities");
      data(await commitWriteSet({ writeSet: invalidation.writes }), "save ordinary current result invalidation");
      const stale = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: NEXT_VERSION }), "current stale results cannot fall back to baseline");
      expect(stale.records.check.passed).toBe(false); expect(stale.records.inherited ?? []).toEqual([]);
      for (const runId of ["root_dogfood", "root_system_contract"]) {
        const latest = repaired.evidence.find((entry) => entry.runId === runId)!;
        expect(stale.records.evidence.find((entry) => entry.id === latest.id)?.status).toBe("stale");
        expect(stale.currentPlan!.reusableEvidenceIds).not.toContain(original.evidence.find((entry) => entry.runId === runId)!.id);
      }
      const beforeRerun = events(fixture);
      const confirmation = await mergeAcceptedVersion(fixture, plan, repaired.evidence);
      expect(events(fixture)).toHaveLength(beforeRerun.length + plan.runs.length);
      assertRealEvidence(confirmation.acceptance, plan);
    }, 3);
  });
});
