// [TDD]-acceptance_planning:TEST — normalized configured commands and graph-derived run plans.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createHash, randomUUID } from "node:crypto";

import fs from "node:fs";

import os from "node:os";

import path from "node:path";

import { createRequire, syncBuiltinESMExports } from "node:module";

import { fileURLToPath } from "node:url";

import { executeOperation } from "../src/api/operations.js";
import type { AcceptanceConfigResult } from "../src/api/types.js";
import * as Acceptance from "../src/evidence/acceptance.js";
import {
  configurationFromObservation, configureAcceptance, evidenceCheck, latestEvidence, planFromIndexedObservation,
  readPlanningConfiguration, readPlanningGraph, readStoredPlan,
} from "../src/evidence/acceptance-planning.js";
import { readIndexedAcceptanceFacts } from "../src/evidence/acceptance-results.js";

import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";

import type * as Protocol from "../src/protocol/types.js";

import { encodeIndexedGraph, type Specs } from "../src/doc-model/schemas.js";

import { initializeProject } from "../src/init/init-manager.js";

import * as IndexedQueries from "../src/specgraph/model-queries.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";

import { applyLayerDecision, confirmLayer, reopenLayer, reviewLayer, type Discussion } from "../src/new-model/model-manager.js";

import { openVersion } from "../src/versioning/version-manager.js";

import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";

import { readGenerationRecords, readIndexedAcceptanceGeneration } from "../src/orchestration/generation-receipts.js";
import {
  createLifecycleWorkspace, directModuleCoverage, directTestProgram, git, graph,
  managedRunnerCommand, node, ordinaryProjectRoot, readTrace, sessionTestProgram, writeFile,
} from "./fixtures/lifecycle.js";

const processorTopology = vi.hoisted(() => ({ cores: undefined as number | undefined }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execFile = actual.execFile.bind(undefined);
  const realQuery = promisify(actual.execFile);
  Object.defineProperty(execFile, promisify.custom, { value: (file: string, args: string[], options: object) => {
    const cores = processorTopology.cores;
    if (cores !== undefined && (args?.at(-1)?.includes("Win32_Processor") || args?.at(-1) === "hw.physicalcpu")) {
      const stdout = args.at(-1) === "hw.physicalcpu" ? String(cores) : Array(cores).fill("1").join("\r\n");
      return Promise.resolve({ stdout, stderr: "" });
    }
    return Reflect.apply(realQuery, undefined, [file, args, options]);
  } });
  return { ...actual, execFile };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const root = "/sys/devices/system/cpu";
  return { ...actual,
    readdir: (...args: unknown[]) => {
      const [file] = args;
      const cores = processorTopology.cores;
      if (cores !== undefined && file === root) {
        return Promise.resolve(Array.from({ length: cores * 2 }, (_, cpu) => "cpu" + cpu));
      }
      return Reflect.apply(actual.readdir, undefined, args);
    },
    readFile: (...args: unknown[]) => {
      const [file] = args;
      const cores = processorTopology.cores;
      if (cores !== undefined && typeof file === "string") {
        if (file === root + "/online") return Promise.resolve("0-" + (cores * 2 - 1));
        const match = /^\/sys\/devices\/system\/cpu\/cpu(\d+)\/topology\/thread_siblings_list$/.exec(file);
        if (match !== null) {
          const firstSibling = Number(match[1]) % cores;
          return Promise.resolve(firstSibling + "," + (firstSibling + cores));
        }
      }
      return Reflect.apply(actual.readFile, undefined, args);
    },
  };
});

const ORIGINAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const VERSION = "v1.0";

const REQUEST = "建立具有独立单元、叶模块、父模块和根双场景的真实分层验收，并保留真实退出结果与普通证据。";

const IMPL_FILE = "tdd/[TDD]-acceptance_fixture_engine.md";

const IMPL_ROOT = "[TDD]-acceptance_fixture_engine";

const IMPL_TEST = `${IMPL_ROOT}:TEST`;

const IMPL_ARTIFACT = "src/engine.cjs";
const UNIT_ARTIFACT = "tests/engine.unit.test.cjs";
const CHILD_IMPL_ROOT = "[TDD]-acceptance_fixture_child_engine";
const CHILD_UNIT_ARTIFACT = "tests/child-engine.unit.test.cjs";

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

interface Fixture extends Sandbox { modules: Module[]; baseline: Specs.MutationSnapshot; }

interface Event { runId: string; pid: number; nonce: string; cwd: string; marker: string | null; startedAt?: number; testFile?: string; }

type Behavior = { mode?: "normal" | "controlled" | "exit" | "wait" | "signal" | "tap_skip" | "tap_empty" | "text_skipped" | "json";
  exitCode?: number; waitMs?: number; timeoutMs?: number; report?: unknown; reportPadding?: number; reporter?: "joined" | "split";
  stdout?: string; stderr?: string; stdoutCount?: number; stderrCount?: number; env?: Record<string, string>; };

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

async function withSandbox<T>(work: (sandbox: Sandbox) => Promise<T>): Promise<T> {
  if (fixtureInProgress || fixtureTimedOut) throw new Error("A previous timed-out fixture is still active; its environment must be preserved");
  const { base, home, project, env } = createLifecycleWorkspace({ initializeGit: false });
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

function moduleDefinitions(depth: 1 | 2 | 3, rootRuns: string[]): Module[] {
  const names = depth === 1 ? ["root"] : depth === 2 ? ["root", "leaf"] : ["root", "parent", "leaf"];
  return names.map((name, index) => {
    const root = "[FSD]-acceptance_fixture" + names.slice(1, index + 1).map((segment) => "-" + segment).join("");
    const responsibility = `${root}:${names[index + 1] ?? "engine"}`;
    const testRoot = `[TDD]-acceptance_fixture_${name}_test`;
    return { root, file: `fsd/${root}.md`, responsibility, test: `${root}:TEST`, testRoot, testFile: `tdd/${testRoot}.md`,
      ...(depth === 2 && index === 0 ? { localResponsibility: `${root}:local_engine` } : {}),
      artifact: `tests/${name}.test.cjs`, quality: `quality_${name}`, runs: index === 0 ? rootRuns : [`module_${name}`] };
  });
}

type FixtureExecutions = Readonly<Partial<Record<string, Specs.TestRunExecution>>>;

function directCoverage(module: Module, childTests: string[] = [], unitTargets: string[] = [],
  executions: FixtureExecutions = {}): Specs.TestCoverage {
  const coverage = directModuleCoverage(module, childTests, unitTargets);
  if (module.localResponsibility !== undefined) coverage.subjects.push(module.localResponsibility);
  coverage.requiredRuns = coverage.requiredRuns.map(run => {
    const execution = executions[run.id];
    return execution === undefined ? run : { ...run, execution };
  });
  return coverage;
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
if (process.argv.includes('--schedule-probe')) behavior.waitMs = 2_800;
const scheduleArg = process.argv.find((arg) => arg.startsWith('--schedule-delay='));
if (scheduleArg) behavior.delayMs = Number(scheduleArg.slice('--schedule-delay='.length));
if (process.argv[4] === '--assert-literal-argv') assert.deepEqual(process.argv.slice(5), ['two words', 'a&b']);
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
if (process.argv.includes('--schedule-probe')) event.startedAt = Date.now();
fs.appendFileSync(path.join(process.cwd(), 'run-events.jsonl'), JSON.stringify(event) + '\n');
if (process.argv.includes('--schedule-probe')) {
  process.once('exit', () => {
    const finished = { runId, nonce: event.nonce, finishedAt: Date.now() };
    fs.appendFileSync(path.join(process.cwd(), 'run-finishes.jsonl'), JSON.stringify(finished) + '\n');
  });
  if (behavior.delayMs) await new Promise((resolve) => setTimeout(resolve, behavior.delayMs));
}
const stdout = behavior.stdout || 'stdout α 中文\n'.repeat(behavior.stdoutCount || 0);
const stderr = behavior.stderr || 'stderr β 单独\n'.repeat(behavior.stderrCount || 0);
if (stdout) process.stdout.write(stdout);
if (stderr) process.stderr.write(stderr);
if (behavior.mode === 'signal') process.kill(process.pid, 'SIGTERM');
else if (behavior.mode === 'wait') setTimeout(() => { fs.writeFileSync(path.join(process.cwd(), 'completed-' + runId), 'actual child finished'); process.stdout.write('wait-completed\n'); }, behavior.waitMs || 2000);
else if (behavior.mode === 'exit') { process.stderr.write('requested failure\n'); process.exitCode = behavior.exitCode || 9; }
else if (behavior.mode === 'controlled' && fs.existsSync(path.join(process.cwd(), 'fail-' + runId))) {
  if (behavior.waitMs) await new Promise((resolve) => setTimeout(resolve, behavior.waitMs));
  process.stderr.write('controlled failure\n'); process.exitCode = 7;
}
else if (behavior.mode === 'tap_skip') process.stdout.write('TAP version 13\nok 1 - actual assertion # SKIP fixture skip\n1..1\n');
else if (behavior.mode === 'tap_empty') process.stdout.write('TAP version 13\n1..0\n');
else if (behavior.mode === 'text_skipped') process.stdout.write('Documentation mentions skipped and failed; the actual assertions above passed.\n');
else if (behavior.mode === 'json') process.stdout.write(JSON.stringify(behavior.reportPadding ? { ...behavior.report, padding: 'x'.repeat(behavior.reportPadding) } : behavior.report));
else process.stdout.write('scenario=' + runId + ' assertions=passed\n');
})().catch((error) => { console.error(error); process.exitCode = 1; });
}
`;

async function openFixtureDesign(sandbox: Sandbox, depth: 1 | 2 | 3, rootRuns: string[], format: FixtureGraph,
  executions: FixtureExecutions = {}): Promise<Fixture> {
  const baseline = await initialize(sandbox, format);
  const modules = moduleDefinitions(depth, rootRuns);
  if (format === "ait-specgraph/2" && depth !== 2) modules.at(-1)!.runs.push("module_leaf_contract");
  const fixture = { ...sandbox, baseline, modules };
  expect(data(await openVersion({ project: fixture.project, version: VERSION }), "open actual version").phase).toBe("empty");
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
      change.testCoverage.set.push(directCoverage(current, [], [], executions));
      if (parent !== undefined) change.testCoverage.set.push(directCoverage(parent, [current.test], [], executions));
    }
    const api = `export function layer${index}(input: string): Promise<string>;`;
    const decisions = [add(current.root, current.file, fsdChunk(current.root, "实际模块根"), null),
      add(current.responsibility, current.file, fsdChunk(current.responsibility, "实际组合职责", api), current.root)];
    if (current.localResponsibility !== undefined) {
      const local = current.localResponsibility;
      change.nodes.set.push(node(local, current.file, "fsd", current.root, "responsibility"));
      decisions.push(add(local, current.file, fsdChunk(local, "直属求和实现"), current.responsibility));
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

async function makeDirectFixture(sandbox: Sandbox, withChild = false, options: {
  executions?: FixtureExecutions;
  rootProgram?: string;
  unitProgram?: string;
  beforeArtifacts?: (fixture: Fixture) => Promise<void>;
} = {}): Promise<Fixture> {
  const { executions = {}, rootProgram, unitProgram, beforeArtifacts } = options;
  const fixture = await openFixtureDesign(sandbox, withChild ? 2 : 1,
    withChild ? ["root_dogfood"] : ["root_dogfood", "root_system_contract", "root_release"], "ait-specgraph/2", executions);
  const [root, child] = fixture.modules;
  if (root === undefined) throw new Error("Direct fixture has no root module");
  const implementations = [{ owner: IMPL_ROOT, file: IMPL_FILE, target: IMPL_ARTIFACT, testFile: UNIT_ARTIFACT,
    run: "unit_engine", module: root, parent: root.localResponsibility ?? root.responsibility,
    testContent: unitProgram ?? (child === undefined ? TEST_PROGRAM : directTestProgram({
      unit_engine: "const { sum } = require('../src/engine.cjs'); assert.throws(() => sum('2', 3), TypeError);",
    })) }];
  if (child !== undefined) {
    implementations.push({ owner: CHILD_IMPL_ROOT, file: `tdd/${CHILD_IMPL_ROOT}.md`, target: "src/child-engine.cjs",
      testFile: CHILD_UNIT_ARTIFACT, run: "unit_child_engine", module: child, parent: child.responsibility,
      testContent: directTestProgram({ unit_child_engine: "const { sum } = require('../src/child-engine.cjs'); assert.equal(sum(-3, 3), 0);" }) });
  }

  const artifacts: { owner: string; file: string; target: string; content: string }[] = [];
  const tddScopes = [];
  for (const { owner, file, target, testFile, run, module, parent, testContent } of implementations) {
    const test = owner + ":TEST";
    const scope = { kind: "tdd", file, parent } as const;
    tddScopes.push(scope);
    const change = graph();
    change.nodes.set.push(node(owner, file, "tdd", null, "root"), node(test, file, "tdd", owner, "test"));
    change.add.push({ src: parent, dst: owner, rel: "details" });
    change.artifactBindings.set.push({ owner, target }, { owner: test, target: testFile });
    const execution = executions[run];
    change.testCoverage.set.push({ test, kind: "unit", subjects: [owner], testTdds: [], childTests: [], unitTargets: [],
      requiredRuns: [{ id: run, scenario: null, ...(execution === undefined ? {} : { execution }) }] },
    directCoverage(module, module === root && child !== undefined ? [child.test] : [], [test], executions));
    await apply(fixture, "tdd", scope, { graph: change, decisions: [
      add(owner, file, tddChunk(owner, target, "普通制品完整设计"), null),
      add(test, file, tddChunk(test, testFile, "TEST 文件级单元验证"), owner),
    ] });
    artifacts.push({ owner, file, target, content: IMPLEMENTATION }, { owner: test, file, target: testFile, content: testContent });
  }
  if (child !== undefined) {
    artifacts.push({ owner: child.test, file: child.file, target: child.artifact,
      content: directTestProgram({ module_leaf: "const { layer1 } = require('../src/child-engine.cjs'); assert.equal(await layer1('input'), 'ok');" }) });
  }
  artifacts.push({ owner: root.test, file: root.file, target: root.artifact, content: rootProgram ?? (child === undefined ? TEST_PROGRAM : directTestProgram({
    root_dogfood: "const { sum, layer0 } = require('../src/engine.cjs'); assert.equal(sum(2, 3), 5); assert.equal(await layer0('input'), 'ok');",
  })) });

  // The admitted FSD coverage includes the new unit TEST prerequisites.
  data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "reopen FSD for direct unit coverage");
  const retained = { graph: graph(), decisions: [] };
  await apply(fixture, "fsd", { kind: "fsd", file: root.file, parent: "[PRD]-acceptance_fixture" }, retained);
  if (child !== undefined) {
    await apply(fixture, "fsd", { kind: "decompose", file: child.file, parent: root.responsibility, childRoot: child.root }, retained);
  }
  const version = { kind: "version", id: VERSION } as const;
  const current = data(await readMutationSnapshot({ project: fixture.project, version }), "read direct TEST design").semantic;
  expect(current.graphSchema).toBe("ait-specgraph/2");
  const records = data(await readInterfaceReviewRecords({ project: fixture.project, version: VERSION }), "read direct interface records");
  const review = data(buildInterfaceReviewContext({ snapshot: current, existing: records.records }), "read direct review context");
  expect(data(await confirmLayer({ project: fixture.project, layer: "fsd", review: reviewSubmission(review) }), "confirm direct FSD").phase).toBe("fsd-confirm");
  for (const scope of tddScopes) await apply(fixture, "tdd", scope, retained);
  expect(data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm direct TDD").phase).toBe("tdd-confirm");

  await beforeArtifacts?.(fixture);
  for (const { owner, file, target, content } of artifacts) {
    const prepared = data(await prepareGeneration({ project: fixture.project, owner }), "prepare " + owner);
    if (prepared.mode !== "prepare") throw new Error("Missing generation delivery for " + owner);
    expect(prepared.delivery.record).toMatchObject({ owner, ownerFile: file, target });
    writeFile(fixture.project.cwd, target, content);
    const saved = data(await completeGeneration({ project: fixture.project, generationToken: prepared.delivery.token,
      changedFiles: [target] }), "record " + owner);
    if (saved.mode !== "result") throw new Error("Missing generation receipt for " + owner);
    expect(saved.receipt).toMatchObject({ owner, ownerFile: file, target, artifactSha256: digest(content), active: true });
  }
  return fixture;
}

async function withFixture<T>(work: (fixture: Fixture) => Promise<T>): Promise<T> {
  return withSandbox(async (sandbox) => work(await makeFixture(sandbox, 1)));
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
    return { id: run.id, target: target.id, testTdd: run.testTdd, scenario: run.scenario, after: [],
      command: managedRunnerCommand(fixture.project.cwd, artifact.target, run.id, behaviors[run.id]) };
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

async function configurePublic(fixture: Fixture, historicalControl = false, version = VERSION, controlAll = false,
  commandSuffixes: Record<string, string> = {}): Promise<{ plan: Acceptance.Plan; publicPlan: Acceptance.NormalizedPublicAcceptancePlan }> {
  const input = await planInput(fixture, {}, version);
  const shell = process.platform === "win32" ? path.resolve(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe") : "/bin/sh";
  const runs = input.configuredRuns.map((run) => ({ id: run.id, testChunkId: run.target,
    command: `"${process.execPath}" "${run.command.args[0]}" "${run.id}" "{}"` + (historicalControl ? ' "--historical-control"' : "") + (controlAll ? ' "--continuity-control"' : "") + (commandSuffixes[run.id] ?? ""),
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

async function withoutSpecBodyReads<T>(project: Protocol.ProjectContext, invoke: () => Promise<T>): Promise<T> {
  const docsRepository = path.dirname(project.docsRoot);
  const asyncReads = vi.spyOn(fs.promises, "readFile");
  const syncReads = vi.spyOn(fs, "readFileSync");
  const opens = vi.spyOn(fs.promises, "open");
  const specificationPath = (file: unknown): string[] => {
    const filename = typeof file === "string" ? file : file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString() : null;
    if (filename === null) return [];
    const relative = path.relative(docsRepository, filename).split(path.sep).join("/");
    return !relative.startsWith("../") && !path.isAbsolute(relative) && /(?:^|\/)(?:prd|fsd|tdd)\/.*\.md$/i.test(relative) ? [relative] : [];
  };
  syncBuiltinESMExports();
  try {
    const result = await invoke();
    expect([...asyncReads.mock.calls, ...syncReads.mock.calls].flatMap(([file]) => specificationPath(file)), "whole specification reads").toEqual([]);
    const readOpens = opens.mock.calls.filter(([, flags]) => typeof flags === "string"
      ? /r|\+/.test(flags)
      : flags === undefined || (flags & fs.constants.O_WRONLY) === 0);
    expect(readOpens.flatMap(([file]) => specificationPath(file)), "specification opens for range reads").toEqual([]);
    return result;
  } finally {
    opens.mockRestore();
    syncReads.mockRestore();
    asyncReads.mockRestore();
    syncBuiltinESMExports();
  }
}

describe("unit_acceptance_planning | unit_acceptance_engine", () => {

  describe("execution evidence ordering", () => {
    const wholeSecond = "2025-12-01T00:00:00Z";
    const passingEvidence: Acceptance.Evidence = {
      id: "result-passed", planId: "plan-fixture", runId: "run-fixture", target: IMPL_TEST,
      status: "passed", sourceFingerprint: digest("fixture"), startedAt: wholeSecond,
      finishedAt: wholeSecond, exitCode: 0, signal: null, logRef: null, reason: null,
    };
    const notRun: Acceptance.Evidence = {
      ...passingEvidence, id: "result-a", status: "not-run", startedAt: null, finishedAt: null,
      exitCode: null, reason: "Prerequisite did not pass",
    };

    it("accepts an execution from a whole second to a fractional second and rejects the reverse", () => {
      const fractionalSecond = "2025-12-01T00:00:00.000000001Z";
      const valid = { ...passingEvidence, finishedAt: fractionalSecond };
      expect(data(evidenceCheck(valid), "valid mixed-precision execution")).toEqual(valid);
      expect(failure(evidenceCheck({ ...passingEvidence, startedAt: fractionalSecond }), "SOURCE_INVALID").error)
        .toBe("evidence end precedes its start");
    });

    it.each([
      { label: "whole and fractional seconds", earlier: wholeSecond, later: "2025-12-01T00:00:00.000000001Z" },
      { label: "different submillisecond times", earlier: "2025-12-01T00:00:00.000000001Z", later: "2025-12-01T00:00:00.000000002Z" },
    ])("chooses the latest execution by UTC time in either input order for $label", ({ earlier, later }) => {
      const older = { ...passingEvidence, id: "result-z", finishedAt: earlier };
      const newer = { ...passingEvidence, id: "result-a", finishedAt: later };
      for (const candidates of [[older, newer], [newer, older]]) {
        expect(data(latestEvidence(candidates), "latest by UTC time").get(passingEvidence.runId)).toEqual(newer);
      }
    });

    it("breaks equal UTC times by ID code order in either input order", () => {
      const smallerId = { ...passingEvidence, id: "result-Z", finishedAt: "2025-12-01T00:00:00.1Z" };
      const largerId = { ...passingEvidence, id: "result-a", finishedAt: "2025-12-01T00:00:00.100000000Z" };
      for (const candidates of [[smallerId, largerId], [largerId, smallerId]]) {
        expect(data(latestEvidence(candidates), "latest at equal UTC time").get(passingEvidence.runId)).toEqual(largerId);
      }
    });

    it("retains input order when a result has no execution time or sequence", () => {
      const runId = passingEvidence.runId;
      expect(data(latestEvidence([passingEvidence, notRun]), "not-run result last").get(runId)).toEqual(notRun);
      expect(data(latestEvidence([notRun, passingEvidence]), "passed result last").get(runId)).toEqual(passingEvidence);
    });

    it("retains numeric historical attempt order even when the higher attempt did not run", () => {
      const earlierAttempt = { ...passingEvidence, id: "result-z", attempt: 2 };
      const laterAttempt = { ...notRun, attempt: 10 };
      for (const candidates of [[earlierAttempt, laterAttempt], [laterAttempt, earlierAttempt]]) {
        expect(data(latestEvidence(candidates), "latest historical attempt").get(passingEvidence.runId)).toEqual(notRun);
      }
    });

    it("retains the execution ID sequence when completion times are reversed", () => {
      const earlierSequence = {
        ...passingEvidence, id: "ar-1764547200000-000009-fixture", finishedAt: "2025-12-01T00:00:00.2Z",
      };
      const laterSequence: Acceptance.Evidence = {
        ...passingEvidence, id: "ar-1764547200000-000010-fixture", finishedAt: "2025-12-01T00:00:00.1Z",
        status: "stale", reason: "Sources changed",
      };
      for (const candidates of [[earlierSequence, laterSequence], [laterSequence, earlierSequence]]) {
        expect(data(latestEvidence(candidates), "latest numbered execution").get(passingEvidence.runId)).toEqual(laterSequence);
      }
    });
  });

  it("reads plan configuration and artifact sources directly from the ordinary project", async () => {
    const cwd = ordinaryProjectRoot();
    const project = { cwd, docsRoot: path.join(cwd, "project-docs", "docs"),
      metaRoot: path.join(cwd, "project-docs", ".meta") };
    const configuration = data(await Acceptance.readAcceptanceConfiguration({ project }), "ordinary project configuration");
    expect(configuration).toMatchObject({ command: "node --test tests/main.test.mjs tests/cli.test.mjs", plan: null,
      check: { passed: false, issues: [expect.objectContaining({ code: "NO_ACTIVE_VERSION" })] } });
    const requiredRuns = configuration.scope.targets.flatMap(({ id, targetFile, requiredRuns }) =>
      requiredRuns.map(({ id: runId, scenario }) => ({ id: runId, target: id, targetFile, scenario })));
    expect(requiredRuns.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "greeting-cli", target: "[FSD]-greeting:TEST", targetFile: "tests/cli.test.mjs", scenario: null },
      { id: "greeting-unit", target: "[TDD]-greeting:TEST", targetFile: "tests/main.test.mjs", scenario: null },
    ]);
    const sources = data(await withoutSpecBodyReads(project, () =>
      Acceptance.readAcceptanceSources({ project, version: "v0.1", configuredRuns: [] })), "ordinary historical plan sources");
    expect(sources.defaultCommand).toBe(configuration.command);
    expect(sources.artifacts).toEqual(["src/main.mjs", "tests/cli.test.mjs", "tests/main.test.mjs"]
      .map((file) => ({ path: file, sha256: digest(fs.readFileSync(path.join(cwd, file))) })));
  });

  it("keeps exact normalized public commands and distinguishes a plan without public text", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      await configure(fixture);
      const savedPath = path.join(fixture.project.metaRoot, "acceptance", VERSION, "plan.local.json");
      const legacyBytes = fs.readFileSync(savedPath);
      expect(JSON.parse(legacyBytes.toString("utf8"))).not.toHaveProperty("publicPlan");
      expect(data(await Acceptance.readAcceptanceView({ project: fixture.project, version: VERSION }), "direct plan has no invented public text").publicPlan).toBeNull();
      expect(fs.readFileSync(savedPath)).toEqual(legacyBytes);
      const { plan, publicPlan } = await configurePublic(fixture);
      const savedBytes = fs.readFileSync(savedPath), before = tree(fixture.base);
      const view = data(await Acceptance.readAcceptanceView({ project: fixture.project, version: VERSION }), "read exact public current view");
      expect(view).toMatchObject({ version: VERSION, mode: "current", publicPlan });
      expect(view.plan?.fingerprint).toBe(plan.fingerprint);
      expect(view.scope.targets.flatMap((target) => target.requiredRuns.map((run) => run.id)).sort()).toEqual(plan.runs.map((run) => run.id).sort());
      expect(view.publicPlan?.runs.every((run) => run.after.length === 0 && run.timeoutMs === 600_000)).toBe(true);
      expect(plan.after.some((entry) => entry.prerequisites.length > 0)).toBe(true);
      const malformed = [
        { ...publicPlan, version: "v9.0" },
        { ...publicPlan, runs: publicPlan.runs.slice(1) }, { ...publicPlan, runs: [...publicPlan.runs, publicPlan.runs[0]!] },
        ...["command", "target", "timeout", "after", "unknown"].map((kind) => ({ ...publicPlan,
          runs: publicPlan.runs.map((run, index) => index !== 0 ? run : kind === "command" ? { ...run, command: run.command + " different" }
            : kind === "target" ? { ...run, testChunkId: "[TDD]-foreign:TEST" } : kind === "timeout" ? { ...run, timeoutMs: run.timeoutMs + 1 }
              : kind === "after" ? { ...run, after: ["root_system_contract"] } : { ...run, unknown: true }) })),
      ];
      for (const request of malformed) failure(await Acceptance.configureAcceptance({ project: fixture.project,
        command: "actual public per-run shell plan", plan, publicPlan: request as Acceptance.NormalizedPublicAcceptancePlan }));
      expect(fs.readFileSync(savedPath)).toEqual(savedBytes);
      failure(await Acceptance.readAcceptanceView({ project: fixture.project, version: "v9.0" }));
      failure(await Acceptance.readAcceptanceView({ project: fixture.project, version: VERSION, mode: "historical" }));
      expect(tree(fixture.base)).toEqual(before);
      expect(events(fixture)).toEqual([]);
    });
  });

  it("registers literal argv and reads the saved plan after its local tool disappears", { timeout: 180_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const fixture = await makeDirectFixture(sandbox);
      const { base, project } = fixture;
      const windows = process.platform === "win32";
      const foreignExecutable = windows ? "/usr/bin/node" : "C:\\Tools\\node.exe";
      const tool = "ait-test-acceptance-" + randomUUID() + (windows ? ".exe" : "");
      const args = [UNIT_ARTIFACT, "中文 参数", "a&b|c;d <e> $(f) %PATH%", foreignExecutable, ""];
      const unit = { id: "unit_engine", testChunkId: IMPL_TEST, after: [], timeoutMs: 30_000 };
      const direct = { ...unit, argv: [tool, ...args] };
      const command = "node --version";
      const protocol = "spec-evolution/1";
      const { scope } = data(await withoutSpecBodyReads(project, () => Acceptance.readAcceptanceConfiguration({ project })),
        "read the real direct TEST scope");
      const runs = scope.targets.flatMap((target) => target.requiredRuns.map(({ id }) => ({
        id, testChunkId: target.id, command, after: [], timeoutMs: 30_000,
      })));
      const register = (request: object) => executeOperation(project.cwd, "acceptance.set", { command, plan: {
        protocol, version: "current", runs: runs.map((run) => run.id === unit.id ? request : run),
      } });

      const before = tree(project.cwd);
      for (const { request, code, message } of [
        { request: direct, code: "ACCEPTANCE_PLAN_INVALID", message: "cannot find a local executable for " + tool },
        { request: { ...direct, command }, code: "USAGE_ERROR", message: "cannot specify both command and argv" },
        { request: { ...unit, argv: [foreignExecutable] }, code: "ACCEPTANCE_PLAN_INVALID", message: "argv must start with a tool name" },
        { request: { ...unit, command: '"' + foreignExecutable + '" --version' }, code: "ACCEPTANCE_PLAN_INVALID",
          message: "starts with an absolute executable path for another platform" },
      ]) {
        await expect(register(request)).rejects.toMatchObject({ code, message: expect.stringContaining(message) });
      }
      expect(tree(project.cwd)).toEqual(before);

      const toolDirectory = path.join(base, "acceptance tools");
      fs.mkdirSync(toolDirectory);
      const executable = path.join(toolDirectory, tool);
      if (windows) {
        fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), executable);
      } else {
        fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      }
      const pathKey = (windows ? Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") : "PATH") ?? "PATH";
      const previousPath = process.env[pathKey];
      let registered: AcceptanceConfigResult;
      try {
        process.env[pathKey] = [toolDirectory, previousPath].filter(Boolean).join(path.delimiter);
        registered = await withoutSpecBodyReads(project, () => register(direct)) as AcceptanceConfigResult;
      } finally {
        if (previousPath === undefined) delete process.env[pathKey];
        else process.env[pathKey] = previousPath;
      }
      expect(registered.layered?.version).toBe(VERSION);
      expect(registered.layered?.plan?.version).toBe(VERSION);
      expect(registered.layered?.plan?.runs.find(({ id }) => id === unit.id)).toEqual(direct);

      const savedPath = path.join(project.metaRoot, "acceptance", VERSION, "plan.local.json");
      const savedBytes = fs.readFileSync(savedPath);
      fs.renameSync(executable, path.join(toolDirectory, "retired-" + tool));
      const { value } = data(await withoutSpecBodyReads(project, () => readStoredPlan(project, VERSION)), "read the saved plan without its tool");
      expect(value?.publicPlan).toEqual({ protocol, version: VERSION, runs: runs.map((run) => run.id === unit.id ? direct : run) });
      expect(value?.plan?.runs.find(({ id }) => id === unit.id)?.command).toEqual({
        executable, args, cwd: project.cwd, timeoutMs: unit.timeoutMs, env: {},
      });
      expect(fs.readFileSync(savedPath)).toEqual(savedBytes);
      expect(events(fixture)).toEqual([]);
    });
  });

  it("plans from real sources without IO and rejects missing, duplicate, foreign and cyclic runs", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const input = await planInput(fixture); const before = tree(fixture.project.cwd);
      const planned = data(Acceptance.planAcceptance(input), "valid pure plan");
      expect(planned.runs).toHaveLength(4); expect(planned.issues).toEqual([]); expect(planned.sources.artifacts).toHaveLength(2);
      for (const source of planned.sources.artifacts) expect(source.sha256).toBe(digest(fs.readFileSync(path.join(fixture.project.cwd, source.path))));
      const first = input.configuredRuns[0]!;
      const invalid: Acceptance.TestRun[][] = [input.configuredRuns.slice(1), [...input.configuredRuns, first],
        [{ ...first, id: "not-from-the-graph" }, ...input.configuredRuns.slice(1)],
        input.configuredRuns.map((run) => run.id === "root_dogfood" ? { ...run, testTdd: "tdd/[TDD]-ghost.md" } : run),
        input.configuredRuns.map((run) => run.id === "root_dogfood" ? { ...run, after: ["root_system_contract"] } : run.id === "root_system_contract" ? { ...run, after: ["root_dogfood"] } : run)];
      for (const configuredRuns of invalid) failure(Acceptance.planAcceptance({ ...input, configuredRuns }), "ACCEPTANCE_PLAN_INVALID");
      const pending = data(Acceptance.planAcceptance({ ...input, configuredRuns: [], sources: input.sources }), "explicitly pending empty configuration");
      expect(data(Acceptance.verifyAcceptance({ plan: pending, evidence: [], currentFingerprint: pending.fingerprint }), "pending check").passed).toBe(false);
      failure(Acceptance.planAcceptance({ ...input, generation: null as unknown as typeof input.generation }), "SOURCE_INVALID");
      expect(tree(fixture.project.cwd)).toEqual(before);
    });
  });

  it("requires both direct unit and child module runs before scheduling the parent module", { timeout: 180_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const fixture = await makeDirectFixture(sandbox, true);
      const { project } = fixture;
      const [parent, child] = fixture.modules;
      if (parent === undefined || child === undefined) throw new Error("Mixed TEST fixture needs a parent and a child module");
      const parentRun = "root_dogfood";
      const childRun = "module_leaf";
      const unitRun = "unit_engine";
      const childUnitRun = "unit_child_engine";
      const expected = [
        { id: childUnitRun, target: CHILD_IMPL_ROOT + ":TEST", targetFile: CHILD_UNIT_ARTIFACT, prerequisites: [] },
        { id: unitRun, target: IMPL_TEST, targetFile: UNIT_ARTIFACT, prerequisites: [] },
        { id: childRun, target: child.test, targetFile: child.artifact, prerequisites: [childUnitRun] },
        { id: parentRun, target: parent.test, targetFile: parent.artifact, prerequisites: [childRun, unitRun] },
      ];
      processorTopology.cores = 2;
      try {
        for (const failedRun of [unitRun, childRun, null]) {
          // Distinct commands require each prerequisite to execute again in every case.
          const runs: Acceptance.NormalizedPublicAcceptancePlan["runs"] = expected.map(({ id, target, targetFile }) => ({
            id, testChunkId: target, argv: ["node", targetFile, id, failedRun ?? "all-pass"], after: [], timeoutMs: 30_000,
          }));
          await withoutSpecBodyReads(project, () => executeOperation(project.cwd, "acceptance.set", {
            command: "mixed TEST plan", plan: { protocol: "spec-evolution/1", version: VERSION, runs },
          }));
          const { plan } = data(await Acceptance.readAcceptanceConfiguration({ project }), "read mixed TEST plan");
          if (plan === null) throw new Error("The mixed TEST plan was not saved");
          expect(plan.runs.map(({ id, target, targetFile }) => ({ id, target, targetFile })))
            .toEqual(expected.map(({ prerequisites: _prerequisites, ...run }) => run));
          expect(plan.after).toEqual(expected.map(({ id, prerequisites }) => ({ run: id, prerequisites })));

          const control = failedRun === null ? null : path.join(project.cwd, "fail-" + failedRun);
          if (control !== null) fs.writeFileSync(control, "fail this prerequisite");
          const priorEvents = events(fixture).length;
          const result = await Acceptance.executeAcceptance({ project, plan, purpose: "version.confirm" });
          if (control !== null) fs.unlinkSync(control);
          const outcome = data(result, "execute mixed TEST prerequisites");
          const evidence = new Map(outcome.evidence.map((entry) => [entry.runId, entry]));
          const parentEvidence = evidence.get(parentRun)!;
          const started = events(fixture).slice(priorEvents);
          expect(outcome).toMatchObject({ ran: true, passed: failedRun === null, exitCode: failedRun === null ? 0 : 23 });
          expect(outcome.evidence.map(({ runId }) => runId)).toEqual(expected.map(({ id }) => id));
          expect(new Set(outcome.evidence.map(({ id }) => id)).size).toBe(expected.length);
          for (const prerequisite of [childUnitRun, unitRun, childRun]) {
            expect(evidence.get(prerequisite)).toMatchObject({ status: prerequisite === failedRun ? "failed" : "passed",
              exitCode: prerequisite === failedRun ? 23 : 0, startedAt: expect.any(String), finishedAt: expect.any(String) });
          }
          const startedRuns = expected.filter(({ id }) => failedRun === null || id !== parentRun);
          expect(started).toHaveLength(startedRuns.length);
          expect(started).toEqual(expect.arrayContaining(startedRuns.map(({ id, targetFile }) =>
            expect.objectContaining({ runId: id, testFile: targetFile }))));
          if (failedRun === null) {
            expect(parentEvidence).toMatchObject({ target: parent.test, status: "passed", exitCode: 0,
              startedAt: expect.any(String), finishedAt: expect.any(String) });
            const parentStart = started.find(({ runId }) => runId === parentRun)!.startedAt!;
            const finishes = readTrace<{ nonce: string; finishedAt: number }>(path.join(project.cwd, "run-finishes.jsonl"));
            for (const prerequisite of [unitRun, childRun]) {
              const { nonce } = started.find(({ runId }) => runId === prerequisite)!;
              expect(parentStart).toBeGreaterThanOrEqual(finishes.find((finish) => finish.nonce === nonce)!.finishedAt);
            }
          } else {
            expect(parentEvidence).toMatchObject({ target: parent.test, status: "not-run", startedAt: null, finishedAt: null,
              exitCode: null, signal: null, logRef: null, reason: expect.stringMatching(/prerequisite/) });
            expect(outcome.issues).toContainEqual(expect.objectContaining({ code: "ACCEPTANCE_NOT_RUN", field: "runs." + parentRun }));
          }
        }
      } finally {
        processorTopology.cores = undefined;
      }
    });
  });

  it("materializes the first graph plan with grouped runs and preparation consumers", { timeout: 180_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const rootTest = "[FSD]-acceptance_fixture:TEST";
      const after = (run: string) => ({ test: rootTest, run });
      const group = "root_dogfood[core]+";
      const literal = "路径 带空格 & $|<>";
      const preparationTrace = "planning-preparation.jsonl";
      const sessionTrace = "planning-sessions.jsonl";
      const discoveryTrace = "planning-discovery.jsonl";
      const checkPreparation = "assert.ok(fs.existsSync(path.join(cwd, " + JSON.stringify(preparationTrace) + ")));";
      const caseBodies = {
        module_leaf_contract: "assert.equal(require('../src/engine.cjs').sum(-1, 1), 0);",
        root_dogfood: checkPreparation + " assert.equal(require('../src/engine.cjs').sum(2, 3), 5);",
        root_system_contract: "assert.throws(() => require('../src/engine.cjs').sum('2', 3), TypeError);",
        root_release: "assert.equal(await require('../src/engine.cjs').layer0('input'), 'ok');",
      };
      const groupNames = { module_leaf_contract: "module_leaf_contract", root_dogfood: group,
        root_system_contract: "root_system_contract", root_release: "root_release" };
      const rootProgram = [
        'if (["--session", "--list-groups"].includes(process.argv[2])) {',
        '  const [,, mode, ...args] = process.argv;',
        '  require("node:assert/strict").deepEqual(args, mode === "--session" ? [' + JSON.stringify(literal) + '] : []);',
        '  const trace = mode === "--session" ? ' + JSON.stringify(sessionTrace) + ' : ' + JSON.stringify(discoveryTrace) + ';',
        '  require("node:fs").appendFileSync(trace, JSON.stringify({ pid: process.pid, cwd: process.cwd() }) + "\\n");',
        '}',
        sessionTestProgram(caseBodies, groupNames),
      ].join("\n");
      const unitProgram = directTestProgram({ unit_engine: checkPreparation +
        " assert.deepEqual(process.argv.slice(3), [" + JSON.stringify(literal) + "]);" +
        " assert.throws(() => require('../src/engine.cjs').sum('2', 3), TypeError);" });
      const { project } = sandbox;
      const version = { kind: "version", id: VERSION } as const;
      const planPath = path.join(project.metaRoot, "acceptance", VERSION, "plan.local.json");
      const configPath = path.join(project.metaRoot, "config.yaml");
      const readSharedConfig = () => fs.existsSync(configPath) ? fs.readFileSync(configPath) : null;
      const fileRunner = { protocol: "ait-test-runner/1" as const, file: ["node", "{file}", "{runId}", literal], timeoutMs: 60_000 };
      const tools = { list: ["node", "{file}", "--list-groups"],
        prepare: { build: ["node", "scripts/准备 工作.cjs", literal] } };
      const runner = { ...fileRunner, ...tools, session: ["node", "{file}", "--session", literal] };
      const setRunner = (input: NonNullable<Parameters<typeof configureAcceptance>[0]["runner"]>) =>
        withoutSpecBodyReads(project, () => configureAcceptance({ project, runner: input }));
      writeFile(project.cwd, tools.prepare.build[1]!, [
        'require("node:assert/strict").deepEqual(process.argv.slice(2), [' + JSON.stringify(literal) + ']);',
        'require("node:fs").appendFileSync(' + JSON.stringify(preparationTrace) +
          ', JSON.stringify({ cwd: process.cwd(), finishedAt: Date.now() }) + "\\n");',
      ].join("\n"));
      const observe = () => withoutSpecBodyReads(project, async () => {
        const observation = data(await readPlanningGraph(project, version, true), "read the accepted metadata graph");
        if (!("view" in observation)) throw new Error("Expected an indexed TEST observation");
        const { view } = observation;
        const configuration = data(await readPlanningConfiguration(observation), "read the registered runner");
        const generation = data(await readIndexedAcceptanceGeneration(view), "read bound test artifacts");
        const scope = data(IndexedQueries.readIndexedTestScope(view), "read the TEST run selection");
        return { view, generation, existing: [], saved: null, configuration, scope };
      });
      const fixture = await makeDirectFixture(sandbox, false, {
        rootProgram,
        unitProgram,
        executions: {
          unit_engine: { select: "file", prepare: ["build"] },
          module_leaf_contract: { select: { group: groupNames.module_leaf_contract } },
          root_dogfood: { select: { group }, after: [after("module_leaf_contract")], prepare: ["build"], timeoutMs: 30_000 },
          root_system_contract: { select: { group: groupNames.root_system_contract }, after: [after("module_leaf_contract")] },
          root_release: { select: { group: groupNames.root_release }, after: [after("root_dogfood"), after("root_system_contract")] },
        },
        beforeArtifacts: async ({ modules: [root] }) => {
          const originalConfig = readSharedConfig();
          expect(fs.existsSync(planPath)).toBe(false);
          const invalidTool = failure(await setRunner({ ...fileRunner, file: ["ait-missing-tool-" + randomUUID(), "{file}"] }), "ACCEPTANCE_PLAN_INVALID");
          expect(invalidTool.details?.issues).toContainEqual(expect.objectContaining({
            field: "acceptance_runner.file", message: expect.stringMatching(/cannot find a local executable/i),
          }));
          const invalidTemplate = failure(await setRunner({ ...fileRunner, file: ["node", "--file={file}"] }), "ACCEPTANCE_PLAN_INVALID");
          expect(invalidTemplate.details?.issues).toContainEqual(expect.objectContaining({
            field: "acceptance_runner.file", message: expect.stringContaining("{file}"),
          }));
          expect(readSharedConfig()).toEqual(originalConfig);

          const pending = data(await setRunner(fileRunner), "save a runner with graph configuration gaps");
          expect(pending.plan).toBeNull();
          expect(pending.check).toMatchObject({ passed: false, issues: expect.arrayContaining([
            expect.objectContaining({ code: "ACCEPTANCE_RUN_NOT_CONFIGURED", chunk: rootTest, file: root!.file,
              field: "runs.root_dogfood", message: expect.stringContaining(root!.artifact + "): requires acceptance_runner.list") }),
            expect.objectContaining({ code: "ACCEPTANCE_RUN_NOT_CONFIGURED", chunk: IMPL_TEST, file: IMPL_FILE,
              field: "runs.unit_engine", message: expect.stringContaining(UNIT_ARTIFACT + "): requires undefined preparation build") }),
          ]) });
          const missingSession = data(await setRunner({ ...fileRunner, ...tools,
            group: ["node", "{file}", "{groupPattern}", "{runId}", literal] }), "record a group runner without shared execution");
          expect(missingSession.plan).toBeNull();
          expect(missingSession.check).toMatchObject({ passed: false, issues: [...root!.runs].sort().map(id => expect.objectContaining({
            code: "ACCEPTANCE_RUN_NOT_CONFIGURED", chunk: rootTest, file: root!.file, field: "runs." + id,
            message: "TEST " + rootTest + ", run " + id + " (" + root!.artifact + "): requires acceptance_runner.session",
          })) });
          // Project the same observation as one grouped run and one ordinary file run.
          const single = await observe();
          const { view } = single;
          const singleView = { ...view, graph: { ...view.graph, testCoverage: view.graph.testCoverage.map(coverage =>
            coverage.test !== rootTest ? coverage : { ...coverage, requiredRuns: coverage.requiredRuns
              .filter(run => run.id === "root_dogfood").map(run => ({ ...run, execution: { select: { group }, timeoutMs: 30_000 } })) },
          ) } };
          const scope = data(IndexedQueries.readIndexedTestScope(singleView), "read the single-run TEST scope");
          const singlePlan = data(await withoutSpecBodyReads(project, () => planFromIndexedObservation({ ...single, view: singleView, scope })),
            "plan each single TEST without session");
          expect(singlePlan.issues).toEqual([]);
          expect(singlePlan.publicPlan?.runs).toEqual([
            { id: "unit_engine", testChunkId: IMPL_TEST, argv: ["node", UNIT_ARTIFACT, "unit_engine", literal], after: [], timeoutMs: 60_000 },
            { id: "root_dogfood", testChunkId: rootTest, after: ["unit_engine"], timeoutMs: 30_000,
              argv: ["node", root!.artifact, "(?:^|\\s)root_dogfood\\[core\\]\\+(?=\\s|$)", "root_dogfood", literal] },
          ]);
          expect(readSharedConfig()?.toString("utf8")).toContain("acceptance_runner:");
          expect(fs.existsSync(planPath)).toBe(false);
          data(await setRunner(runner), "save shared execution and discovery without a group command");
          for (const trace of [preparationTrace, sessionTrace, discoveryTrace]) {
            expect(fs.existsSync(path.join(project.cwd, trace))).toBe(false);
          }
        },
      });
      const root = fixture.modules[0]!;
      const configured = data(await withoutSpecBodyReads(project, () => Acceptance.readAcceptanceConfiguration({ project })), "read the first complete graph configuration");
      expect(configured.check).toMatchObject({ passed: true, issues: [] });
      const input = await observe();
      const build = (candidate: typeof input = input) => withoutSpecBodyReads(project, () => planFromIndexedObservation(candidate));
      const planned = data(await build(), "materialize the plan from TEST metadata");
      const plan = planned.currentPlan;
      if (plan === null) throw new Error("The first graph plan is absent");
      const expectedAfter = [
        { run: "unit_engine", prerequisites: [] },
        { run: "module_leaf_contract", prerequisites: ["unit_engine"] },
        { run: "root_dogfood", prerequisites: ["module_leaf_contract", "unit_engine"] },
        { run: "root_system_contract", prerequisites: ["module_leaf_contract", "unit_engine"] },
        { run: "root_release", prerequisites: ["root_dogfood", "root_system_contract", "unit_engine"] },
      ];
      const sessionArgs = [root.artifact, "--session", literal];
      const unitArgs = [UNIT_ARTIFACT, "unit_engine", literal];
      expect(plan).toMatchObject({ version: VERSION, fingerprint: configured.plan?.fingerprint, issues: [], after: expectedAfter });
      expect(plan.runs.map(({ id, target, targetFile }) => ({ id, target, targetFile }))).toEqual(expectedAfter.map(({ run: id }) =>
        id === "unit_engine" ? { id, target: IMPL_TEST, targetFile: UNIT_ARTIFACT } : { id, target: rootTest, targetFile: root.artifact }));
      const timeoutFor = (id: string) => id === "root_dogfood" ? 30_000 : 60_000;
      const argsFor = (id: string) => id === "unit_engine" ? unitArgs : sessionArgs;
      for (const { id, command } of plan.runs) {
        expect(command).toMatchObject({ executable: process.execPath, args: argsFor(id), cwd: project.cwd, timeoutMs: timeoutFor(id) });
      }
      expect(planned.publicPlan).toEqual({ protocol: "spec-evolution/1", version: VERSION,
        runs: expectedAfter.map(({ run: id, prerequisites }) => ({ id, testChunkId: id === "unit_engine" ? IMPL_TEST : rootTest,
          argv: ["node", ...argsFor(id)], after: prerequisites, timeoutMs: timeoutFor(id) })) });
      expect(planned.preparations).toEqual([{ name: "build", runIds: ["root_dogfood", "unit_engine"],
        command: { executable: process.execPath, args: runner.prepare.build.slice(1), cwd: project.cwd, timeoutMs: 60_000 } }]);
      expect(new Set(plan.runFingerprints.map(({ fingerprint }) => fingerprint)).size).toBe(expectedAfter.length);
      const reread = data(await build(await observe()), "rebuild with a new observation and no saved plan");
      expect(reread).toEqual(planned);
      expect(fs.existsSync(planPath)).toBe(false);

      const withExecution = (id: string, execution: Specs.TestRunExecution) => ({ ...input.view,
        graph: { ...input.view.graph, testCoverage: input.view.graph.testCoverage.map(coverage => ({ ...coverage,
          requiredRuns: coverage.requiredRuns.map(run => run.id === id ? { ...run, execution } : run),
        })) },
      });
      for (const [id, reference, issue] of [
        ["root_dogfood", after("missing_run"), "TEST_COVERAGE_INVALID"],
        ["unit_engine", after("root_dogfood"), "DEPENDENCY_CYCLE"],
      ] as const) {
        const view = withExecution(id, { select: "file", after: [reference] });
        const invalid = failure(await build({ ...input, view }), "ACCEPTANCE_PLAN_INVALID");
        expect(invalid.details?.issues).toEqual([expect.objectContaining({ code: issue, severity: "block",
          field: "requiredRuns.execution.after", message: expect.stringContaining(reference.run) })]);
      }

      for (const [selection, timeout] of [[{ group: "renamed group" }, 30_000], [{ group }, 45_000]] as const) {
        const view = withExecution("root_dogfood", { select: selection, after: [after("module_leaf_contract")],
          prepare: ["build"], timeoutMs: timeout });
        const scope = data(IndexedQueries.readIndexedTestScope(view), "project one changed run in the same TEST");
        const changed = data(await build({ ...input, view, scope }), "rebuild after changing a single selector or timeout");
        expect(changed.publicPlan?.runs.find(({ id }) => id === "root_dogfood")).toMatchObject({
          argv: ["node", ...sessionArgs], timeoutMs: timeout,
        });
        const fingerprints = new Map(changed.currentPlan?.runFingerprints.map(({ runId, fingerprint }) => [runId, fingerprint]));
        const materials = new Map(changed.runSources.map(({ runId, materialFingerprint }) => [runId, materialFingerprint]));
        expect(plan.runFingerprints.filter(({ runId, fingerprint }) => fingerprints.get(runId) !== fingerprint).map(({ runId }) => runId).sort())
          .toEqual(["root_dogfood", "root_release"]);
        expect(planned.runSources.filter(({ runId, materialFingerprint }) => materials.get(runId) !== materialFingerprint).map(({ runId }) => runId).sort())
          .toEqual(["root_dogfood", "root_release"]);
      }

      expect(events(fixture)).toEqual([]);
      expect(fs.existsSync(path.join(project.cwd, preparationTrace))).toBe(false);
      expect(fs.existsSync(path.join(project.cwd, sessionTrace))).toBe(false);
      const discovery = readTrace<{ pid: number; cwd: string }>(path.join(project.cwd, discoveryTrace));
      expect(discovery).toEqual([{ pid: expect.any(Number), cwd: project.cwd }]);
      const outcome = data(await Acceptance.executeAcceptance({ project, plan, purpose: "version.confirm" }), "execute the first graph plan");
      expect(outcome).toMatchObject({ ran: true, passed: true, exitCode: 0, issues: [] });
      expect(outcome.evidence.map(({ runId, target, status, exitCode }) => ({ runId, target, status, exitCode })))
        .toEqual(expectedAfter.map(({ run: runId }) => ({ runId, target: runId === "unit_engine" ? IMPL_TEST : rootTest,
          status: "passed", exitCode: 0 })));
      const started = events(fixture);
      expect(started.map(({ runId }) => runId).sort()).toEqual(expectedAfter.map(({ run }) => run).sort());
      const sessions = readTrace<{ pid: number; cwd: string }>(path.join(project.cwd, sessionTrace));
      expect(sessions).toEqual([{ pid: expect.any(Number), cwd: project.cwd }]);
      for (const entry of started.filter(({ runId }) => runId !== "unit_engine")) {
        expect(entry).toMatchObject({ pid: sessions[0]!.pid, testFile: root.artifact });
      }
      expect(readTrace(path.join(project.cwd, discoveryTrace))).toEqual(discovery);
      const preparations = readTrace<{ cwd: string; finishedAt: number }>(path.join(project.cwd, preparationTrace));
      expect(preparations).toEqual([{ cwd: project.cwd, finishedAt: expect.any(Number) }]);
      const byRun = new Map(started.map(entry => [entry.runId, entry]));
      for (const id of ["unit_engine", "root_dogfood"]) {
        expect(byRun.get(id)?.startedAt).toBeGreaterThanOrEqual(preparations[0]!.finishedAt);
      }
      const finished = readTrace<{ runId: string; finishedAt: number }>(path.join(project.cwd, "run-finishes.jsonl"));
      const finishByRun = new Map(finished.map(entry => [entry.runId, entry.finishedAt]));
      for (const { run, prerequisites } of expectedAfter) for (const prerequisite of prerequisites) {
        expect(byRun.get(run)?.startedAt).toBeGreaterThanOrEqual(finishByRun.get(prerequisite)!);
      }
      expect(fs.existsSync(planPath)).toBe(false);
    });
  });

  it("registers and reads every direct TEST run from one graph scope without opening specification bodies", { timeout: 180_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const fixture = await makeDirectFixture(sandbox);
      const { project } = fixture;
      const root = fixture.modules[0]!;
      const version = { kind: "version", id: VERSION } as const;
      const command = "direct TEST plan configuration";
      const expected = [
        { id: "unit_engine", target: IMPL_TEST, targetFile: UNIT_ARTIFACT, scenario: null, prerequisites: [] },
        { id: "module_leaf_contract", target: root.test, targetFile: root.artifact, scenario: root.responsibility, prerequisites: ["unit_engine"] },
        { id: "root_dogfood", target: root.test, targetFile: root.artifact, scenario: root.responsibility, prerequisites: ["module_leaf_contract", "unit_engine"] },
        { id: "root_system_contract", target: root.test, targetFile: root.artifact, scenario: root.responsibility, prerequisites: ["module_leaf_contract", "unit_engine"] },
        { id: "root_release", target: root.test, targetFile: root.artifact, scenario: root.responsibility, prerequisites: ["root_dogfood", "root_system_contract", "unit_engine"] },
      ];
      const explicitAfter = new Map([
        ["root_dogfood", ["module_leaf_contract"]],
        ["root_system_contract", ["module_leaf_contract"]],
        ["root_release", ["root_dogfood", "root_system_contract"]],
      ]);
      const runs: Acceptance.NormalizedPublicAcceptancePlan["runs"] = expected.map((run) => ({ id: run.id, testChunkId: run.target,
        command: [process.execPath, path.join(project.cwd, run.targetFile), run.id].map((value) => '"' + value + '"').join(" "),
        after: explicitAfter.get(run.id) ?? [], timeoutMs: 30_000 })).reverse();
      const publicPlan = { protocol: "spec-evolution/1", version: VERSION, runs } as const;
      const setPlan = (entries: typeof runs) => executeOperation(project.cwd, "acceptance.set", { command, plan: { ...publicPlan, runs: entries } });
      const absent = runs.filter(({ id }) => id !== "unit_engine");
      const unknownPrerequisite = runs.map((run) => run.id === "root_dogfood" ? { ...run, after: ["unknown_run"] } : run);
      const cycle = runs.map((run) => run.id === "unit_engine" ? { ...run, after: ["root_system_contract"] } : run);
      for (const invalid of [absent, [...runs, runs[0]!], unknownPrerequisite, cycle]) {
        await expect(setPlan(invalid)).rejects.toMatchObject({ code: "ACCEPTANCE_PLAN_INVALID" });
      }
      expect(fs.existsSync(path.join(project.metaRoot, "acceptance", VERSION, "plan.local.json"))).toBe(false);

      const scopeRead = vi.spyOn(IndexedQueries, "readIndexedTestScope");
      try {
        const configured = await withoutSpecBodyReads(project, () => setPlan(runs)) as AcceptanceConfigResult;
        expect(scopeRead).toHaveBeenCalledTimes(1);
        expect(configured).toMatchObject({ command, layered: {
          version: VERSION, complete: false, evidence: [],
          plan: { ...publicPlan, runs: runs.map((run) => ({ ...run, after: expected.find(({ id }) => id === run.id)!.prerequisites })) },
        } });
        expect(configured.layered?.required_runs).toHaveLength(expected.length);
        expect(configured.layered?.required_runs).toEqual(expect.arrayContaining(expected.map(({ id, target, scenario }) => ({
          id, test_chunk: target, scenario_chunk: scenario,
        }))));

        scopeRead.mockClear();
        const facts = await withoutSpecBodyReads(project, async () => {
          const { view } = data(await readMutationSnapshot({ project, version, selection: { files: [], chunks: [] } }), "read confirmed TEST metadata");
          return data(await readIndexedAcceptanceFacts(view), "read the complete first-round run manifest");
        });
        expect(scopeRead).toHaveBeenCalledTimes(1);
        const plan = facts.currentPlan;
        expect(plan).not.toBeNull();
        if (plan === null) throw new Error("The configured TEST manifest is absent");
        expect(plan).toMatchObject({ version: VERSION, issues: [], reusableEvidenceIds: [] });
        expect(plan.runs.map(({ id, target, targetFile, scenario }) => ({ id, target, targetFile, scenario })))
          .toEqual(expected.map(({ prerequisites: _prerequisites, ...run }) => run));
        for (const run of plan.runs) {
          expect(run).not.toHaveProperty("testTdd");
          expect(run.command.args.at(-1)).toBe(runs.find(({ id }) => id === run.id)!.command);
          expect(run.command.timeoutMs).toBe(30_000);
        }
        expect(plan.after).toEqual(expected.map(({ id, prerequisites }) => ({ run: id, prerequisites })));
        expect(facts.runSources.map(({ runId }) => runId)).toEqual(expected.map(({ id }) => id).sort());
        expect(new Set(plan.runFingerprints.map(({ fingerprint }) => fingerprint)).size).toBe(expected.length);
        expect(plan.fingerprint).toBe(configured.layered?.plan_fingerprint);
        expect(facts.publicPlan).toEqual(publicPlan);
        expect(facts.configuration.check.passed).toBe(true);
        expect(facts.records.evidence).toEqual([]);

        const configuration = data(await readPlanningConfiguration({ view: facts.view }), "read matching run configuration");
        const { scope: currentScope } = facts.configuration;
        expect(plan.sourceRevision).toBe(currentScope.revision);

        // Both branches share module_leaf_contract. Every source manifest stays local to its own run.
        for (const { runId, manifest, materialFingerprint } of facts.runSources) {
          expect(manifest.sources.filter(({ kind }) => kind === "chunk" || kind === "artifact")).toEqual([]);
          expect(manifest.sources.map(({ id }) => id).filter((id) => /^acceptance-(run|command|closure|material):/.test(id)).sort())
            .toEqual([`acceptance-closure:${runId}`, `acceptance-command:${runId}`, `acceptance-material:${runId}`, `acceptance-run:${runId}`]);
          expect(manifest.sources).toContainEqual(expect.objectContaining({ id: `acceptance-material:${runId}`, sha256: materialFingerprint }));
        }

        const rebuild = (saved: Acceptance.Plan) => withoutSpecBodyReads(project, async () => {
          const result = data(await planFromIndexedObservation({ view: facts.view, generation: facts.generation,
            existing: [], saved, configuration, scope: currentScope }), "rebuild the same accepted TEST graph");
          if (result.currentPlan === null) throw new Error("The rebuilt TEST plan is absent");
          return { plan: result.currentPlan, runSources: result.runSources };
        });
        const changedRuns = (original: ReadonlyMap<string, string>, current: ReadonlyMap<string, string>) =>
          [...original.keys()].filter((id) => original.get(id) !== current.get(id)).sort();
        const fingerprints = (candidate: Acceptance.Plan) => new Map(candidate.runFingerprints.map(({ runId, fingerprint }) => [runId, fingerprint]));
        const materials = (sources: typeof facts.runSources) => new Map(sources.map(({ runId, materialFingerprint }) => [runId, materialFingerprint]));
        const originalFingerprints = fingerprints(plan);
        const originalMaterials = materials(facts.runSources);

        const commandChanged = await rebuild({ ...plan, runs: plan.runs.map((run) => run.id === "root_dogfood"
          ? { ...run, command: { ...run.command, args: run.command.args.map((arg, index) =>
            index === run.command.args.length - 1 ? arg + " --fingerprint-probe" : arg) } } : run) });
        expect(commandChanged.plan.issues).toEqual([]);
        expect(commandChanged.plan.after).toEqual(plan.after);
        expect(changedRuns(originalFingerprints, fingerprints(commandChanged.plan))).toEqual(["root_dogfood", "root_release"]);
        expect(changedRuns(originalMaterials, materials(commandChanged.runSources))).toEqual(["root_dogfood", "root_release"]);

        const prerequisiteChanged = await rebuild({ ...plan, runs: plan.runs.map((run) => run.id === "root_release"
          ? { ...run, after: run.after.filter((id) => id !== "root_dogfood") } : run) });
        expect(prerequisiteChanged.plan.issues).toEqual([]);
        expect(prerequisiteChanged.plan.after).toEqual(plan.after.map((entry) => entry.run === "root_release"
          ? { ...entry, prerequisites: ["root_system_contract", "unit_engine"] } : entry));
        expect(changedRuns(originalFingerprints, fingerprints(prerequisiteChanged.plan))).toEqual(["root_release"]);
        expect(changedRuns(originalMaterials, materials(prerequisiteChanged.runSources))).toEqual(["root_release"]);
        const stalePlan = { ...plan, sourceRevision: digest("previous direct TEST revision") };
        const stale = configurationFromObservation(configuration, currentScope, {
          schema: "ait-acceptance-plan/1", version: VERSION, command: configuration.acceptanceCommand, plan: stalePlan,
        }, plan);
        expect(stale.check).toMatchObject({ passed: false,
          issues: [expect.objectContaining({ code: "ACCEPTANCE_PLAN_STALE", severity: "block" })] });

        const unboundView = { ...facts.view, graph: { ...facts.view.graph,
          artifacts: facts.view.graph.artifacts.filter(({ owner }) => owner !== root.test) } };
        const scope = data(IndexedQueries.readIndexedTestScope(unboundView), "project an unbound module TEST");
        expect(scope.pending).toContainEqual({ code: "SPEC_PENDING", severity: "warning", file: root.file, chunk: root.test,
          message: "TEST has no bound test file yet." });
        const unbound = scope.targets.find(({ id }) => id === root.test);
        expect(unbound?.targetFile).toBeUndefined();
        expect(unbound?.requiredRuns.map(({ id }) => id)).toEqual([...root.runs].sort());
        failure(await planFromIndexedObservation({ view: unboundView, generation: facts.generation, existing: [], saved: plan,
          configuration, scope, artifacts: plan.sources.artifacts }), "ACCEPTANCE_PLAN_INVALID");

        const changedArtifact = path.join(project.cwd, root.artifact);
        fs.appendFileSync(changedArtifact, "\n// Changed test source for the fingerprint assertion.\n");
        const artifactChanged = await rebuild(plan);
        expect(artifactChanged.plan.sources.artifacts).toContainEqual({ path: root.artifact, sha256: digest(fs.readFileSync(changedArtifact)) });
        expect(changedRuns(originalFingerprints, fingerprints(artifactChanged.plan)))
          .toEqual(["module_leaf_contract", "root_dogfood", "root_release", "root_system_contract"]);
        expect(artifactChanged.plan.issues).toContainEqual(expect.objectContaining({ code: "GENERATION_INVALID", severity: "block" }));
        expect(artifactChanged.runSources).toEqual([]);
      } finally {
        scopeRead.mockRestore();
      }
      expect(events(fixture)).toEqual([]);
    });
  });
});
