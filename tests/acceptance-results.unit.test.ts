// [TDD]-acceptance_results:TEST — run identity, current evidence and selective invalidation.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createHash, randomUUID } from "node:crypto";

import fs from "node:fs";

import os from "node:os";

import path from "node:path";

import { createRequire, syncBuiltinESMExports } from "node:module";

import { fileURLToPath } from "node:url";

import * as Acceptance from "../src/evidence/acceptance.js";

import * as Planning from "../src/evidence/acceptance-planning.js";
import { readIndexedAcceptanceFacts, roundIdentityForRecord, selectRound, type IndexedAcceptanceFacts, type LedgerPayload } from "../src/evidence/acceptance-results.js";
import * as Registry from "../src/evidence/registry.js";
import { commitWriteSet } from "../src/foundation/io.js";
import * as Snapshot from "../src/specgraph/snapshot.js";
import { reopenLayer } from "../src/new-model/model-manager.js";
import { mergeVersion } from "../src/versioning/merge-engine.js";

import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";

import type * as Protocol from "../src/protocol/types.js";

import { encodeIndexedGraph, type Specs } from "../src/doc-model/schemas.js";

import { initializeProject } from "../src/init/init-manager.js";

import { readMutationSnapshot } from "../src/specgraph/snapshot.js";

import { applyLayerDecision, confirmLayer, reviewLayer, type Discussion } from "../src/new-model/model-manager.js";

import { confirmVersion, openVersion } from "../src/versioning/version-manager.js";

import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";

import { readGenerationRecords } from "../src/orchestration/generation-receipts.js";
import {
  createLifecycleWorkspace, directModuleCoverage, git, graph, isolatedGitEnvironment,
  managedRunnerCommand, node, ordinaryProjectRoot, readTrace, sessionTestProgram, writeFile, type LifecycleWorkspace,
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

const NEXT_VERSION = "v1.1";
const THIRD_VERSION = "v1.2";

const REQUEST = "建立具有独立单元、叶模块、父模块和根双场景的真实分层验收，并保留真实退出结果与普通证据。";

const IMPL_FILE = "tdd/[TDD]-acceptance_fixture_engine.md";

const IMPL_ROOT = "[TDD]-acceptance_fixture_engine";

const IMPL_TEST = `${IMPL_ROOT}:TEST`;

const IMPL_ARTIFACT = "src/engine.cjs";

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
  root: string; file: string; responsibility: string; test: string;
  testRoot: string; testFile: string; artifact: string; quality: string; runs: string[];
}

interface Sandbox { base: string; home: string; project: Protocol.ProjectContext; }
type SandboxAllocation = Pick<LifecycleWorkspace, "base" | "home" | "project" | "env">;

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

function createBlankSandbox(base: string): SandboxAllocation {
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

function moduleDefinitions(depth: 1 | 3, rootRuns: string[]): Module[] {
  const names = depth === 1 ? ["root"] : ["root", "parent", "leaf"];
  return names.map((name, index) => {
    const root = `[FSD]-acceptance_fixture${index === 0 ? "" : index === 1 ? "-parent" : "-parent-leaf"}`;
    const responsibility = `${root}:${index === names.length - 1 ? "engine" : index === 0 ? "parent" : "leaf"}`;
    const testRoot = `[TDD]-acceptance_fixture_${name}_test`;
    return { root, file: `fsd/${root}.md`, responsibility, test: `${root}:TEST`, testRoot, testFile: `tdd/${testRoot}.md`,
      artifact: `tests/${name}.test.cjs`, quality: `quality_${name}`, runs: index === 0 ? rootRuns : [`module_${name}`] };
  });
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

const HISTORY_PREPARATION = "historical_fixture";

function graphHistoryCoverage(coverage: Specs.TestCoverage): Specs.TestCoverage {
  return { ...coverage, requiredRuns: coverage.requiredRuns.map(run => ({ ...run,
    execution: run.id === "root_dogfood" ? { select: "file",
      after: [{ test: coverage.test, run: "module_leaf_contract" }], prepare: [HISTORY_PREPARATION] } : { select: "file" },
  })) };
}

function sharedSessionCoverage(coverage: Specs.TestCoverage, shared: boolean): Specs.TestCoverage {
  if (!shared) return coverage;
  return { ...coverage, requiredRuns: coverage.requiredRuns.map((run, index) => ({ ...run,
    execution: coverage.requiredRuns.length > 1 ? { select: { group: "session-" + run.id },
      ...(index === 0 ? {} : { after: [{ test: coverage.test, run: coverage.requiredRuns[index - 1]!.id }] }) } : { select: "file" },
  })) };
}

async function openFixtureDesign(sandbox: Sandbox, depth: 1 | 3, rootRuns: string[], format: FixtureGraph,
  graphHistory = false, sharedSession = false): Promise<Fixture> {
  const baseline = await initialize(sandbox, format);
  const modules = moduleDefinitions(depth, rootRuns);
  if (format === "ait-specgraph/2" && (!sharedSession || graphHistory)) modules.at(-1)!.runs.push("module_leaf_contract");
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
      const coverage = directModuleCoverage(current);
      const configured = sharedSession ? sharedSessionCoverage(coverage, parent === undefined) : coverage;
      change.testCoverage.set.push(graphHistory ? graphHistoryCoverage(configured) : configured);
      if (parent !== undefined) {
        const parentCoverage = directModuleCoverage(parent, [current.test]);
        change.testCoverage.set.push(sharedSession ? sharedSessionCoverage(parentCoverage, false) : parentCoverage);
      }
    }
    const api = `export function layer${index}(input: string): Promise<string>;`;
    await apply(fixture, "fsd", parent === undefined ? { kind: "fsd", file: current.file, parent: prdRoot } : { kind: "decompose", file: current.file, parent: parent.responsibility, childRoot: current.root }, {
      graph: change, decisions: [add(current.root, current.file, fsdChunk(current.root, "实际模块根"), null),
        add(current.responsibility, current.file, fsdChunk(current.responsibility, "实际组合职责", api), current.root),
        add(current.test, current.file, fsdChunk(current.test, "TEST 独立模块场景"), current.responsibility)] });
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

function fixtureTemplate<Seed>(prepare: (fixture: Fixture) => Promise<Seed>, depth: 1 | 3) {
  const parent = os.tmpdir();
  let base: string | undefined;
  let origin: { directory: string; fixture: Fixture; seed: Seed } | undefined;

  afterAll(() => {
    if (origin !== undefined) removeOwned(origin.directory);
  });

  return async <T>(work: (fixture: Fixture, seed: Seed) => Promise<T>): Promise<T> => withSandbox(async (sandbox) => {
    if (origin === undefined) {
      const fixture = await makeFixture(sandbox, depth);
      const seed = await prepare(fixture);
      const directory = fs.mkdtempSync(path.join(parent, "ait-acceptance-test-template-"));
      // Retain both Git repositories and every original source byte in an unused copy.
      origin = { directory, fixture, seed };
      try {
        fs.cpSync(sandbox.base, directory, { recursive: true, verbatimSymlinks: true });
      } catch (error) {
        removeOwned(directory);
        origin = undefined;
        throw error;
      }
    } else {
      // Restore to the original absolute path. Project identity and command cwd are path-bound.
      fs.cpSync(origin.directory, sandbox.base, { recursive: true, verbatimSymlinks: true });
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
    fs.mkdirSync(base);
    return createBlankSandbox(base);
  });
}

const rootFixture = fixtureTemplate(async () => undefined, 1);

const layeredFixture = fixtureTemplate(async () => undefined, 3);

async function withFixture<T>(work: (fixture: Fixture) => Promise<T>, depth: 1 | 3 = 1): Promise<T> {
  return (depth === 1 ? rootFixture : layeredFixture)(work);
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

const INDEXED_UNIT_TARGET = "tests/engine.unit.test.cjs";

const INDEXED_TEST_PROGRAM = TEST_PROGRAM
  .replace("const scheduleArg = ",
    "if (fs.existsSync(path.join(process.cwd(), 'timeout-' + runId))) { behavior.mode = 'wait'; behavior.waitMs = 60_000; }\nconst scheduleArg = ")
  .replace("const event = { runId,", "const event = { runId, testFile: __filename,");

async function writeIndexedArtifact(fixture: Fixture, owner: string, target: string, content: string,
  beforeReceipt?: () => Promise<void>): Promise<void> {
  const delivery = data(await prepareGeneration({ project: fixture.project, version: VERSION, owner }), "sign indexed artifact delivery");
  if (delivery.mode !== "prepare") throw new Error(`Expected a delivery for ${owner}`);
  writeFile(fixture.project.cwd, target, content);
  await beforeReceipt?.();
  expect(data(await completeGeneration({ project: fixture.project, generationToken: delivery.delivery.token,
    changedFiles: [target] }), `register the real ${owner} artifact`)).toMatchObject({
    mode: "result", receipt: { owner, target, artifactSha256: digest(content) },
  });
}

async function makeIndexedFixture(sandbox: Sandbox, graphHistory = false, prepareUnit = false,
  sharedSession = false, rootRuns = graphHistory ? ["root_dogfood"] : ["root_dogfood", "root_system_contract"]): Promise<Fixture> {
  const fixture = await openFixtureDesign(sandbox, graphHistory || sharedSession ? 1 : 3, rootRuns,
    "ait-specgraph/2", graphHistory, sharedSession);
  const leaf = fixture.modules.at(-1)!;
  const scope = { kind: "tdd", file: IMPL_FILE, parent: leaf.responsibility } as const;
  const design = graph();
  design.nodes.set = [node(IMPL_ROOT, IMPL_FILE, "tdd", null, "root"), node(IMPL_TEST, IMPL_FILE, "tdd", IMPL_ROOT, "test")];
  design.add = [{ src: leaf.responsibility, dst: IMPL_ROOT, rel: "details" }];
  design.artifactBindings.set = [{ owner: IMPL_ROOT, target: IMPL_ARTIFACT }, { owner: IMPL_TEST, target: INDEXED_UNIT_TARGET }];
  const moduleCoverage = directModuleCoverage(leaf, [], [IMPL_TEST]);
  const configuredModuleCoverage = sharedSession ? sharedSessionCoverage(moduleCoverage, true) : moduleCoverage;
  design.testCoverage.set = [graphHistory ? graphHistoryCoverage(configuredModuleCoverage) : configuredModuleCoverage, {
    test: IMPL_TEST, kind: "unit", subjects: [IMPL_ROOT], testTdds: [], childTests: [], unitTargets: [],
    requiredRuns: [{ id: "unit_engine", scenario: null, ...(graphHistory || sharedSession ? { execution: { select: "file" as const,
      ...(graphHistory && prepareUnit ? { prepare: [HISTORY_PREPARATION] } : {}) } } : {}) }],
  }];
  await apply(fixture, "tdd", scope, { graph: design, decisions: [
    add(IMPL_ROOT, IMPL_FILE, tddChunk(IMPL_ROOT, IMPL_ARTIFACT, "实际运算接口设计"), null),
    add(IMPL_TEST, IMPL_FILE, tddChunk(IMPL_TEST, INDEXED_UNIT_TARGET, "TEST 文件单元判据"), IMPL_ROOT),
  ] });
  data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "review the new unit prerequisites");
  const prdRoot = "[PRD]-acceptance_fixture";
  for (const [index, module] of fixture.modules.entries()) {
    const parent = fixture.modules[index - 1];
    await apply(fixture, "fsd", parent === undefined ? { kind: "fsd", file: module.file, parent: prdRoot }
      : { kind: "decompose", file: module.file, parent: parent.responsibility, childRoot: module.root }, { graph: graph(), decisions: [] });
  }
  const version = { kind: "version", id: VERSION } as const;
  const snapshot = data(await readMutationSnapshot({ project: fixture.project, version }), "read current FSD for renewed review");
  const records = data(await readInterfaceReviewRecords({ project: fixture.project, version: VERSION }), "read the renewed review ledger");
  const context = data(buildInterfaceReviewContext({ snapshot: snapshot.semantic, existing: records.records }), "read the renewed interface context");
  expect(data(await confirmLayer({ project: fixture.project, layer: "fsd", review: reviewSubmission(context) }), "confirm the new unit coverage").phase).toBe("fsd-confirm");
  await apply(fixture, "tdd", scope, { graph: graph(), decisions: [] });
  expect(data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm the direct TEST graph").phase).toBe("tdd-confirm");
  if (graphHistory) {
    data(await Acceptance.configureAcceptance({ project: fixture.project, runner: { protocol: "ait-test-runner/1",
      file: ["node", "{file}", "{runId}", "{}", "--continuity-control"],
      session: ["node", "{file}", "--session"], timeoutMs: 60_000,
      prepare: { [HISTORY_PREPARATION]: ["node", "-e", "process.exitCode = 0"] },
    } }), "configure the shared graph runner before generating TEST entrypoints");
  } else if (sharedSession) {
    data(await Acceptance.configureAcceptance({ project: fixture.project, runner: { protocol: "ait-test-runner/1",
      file: ["node", "{file}", "{runId}"], group: ["node", "{file}", "{runId}", "{group}"],
      list: ["node", "{file}", "--list-groups"], session: ["node", "{file}", "--session", "{file}"], timeoutMs: 5_000,
    } }), "configure the shared graph runner before generating TEST entrypoints");
  }
  const sessionProgram = (module: Module): string => {
    const body = "assert.equal(require('../src/engine.cjs').sum(2, 3), 5);";
    const groups = sharedSession && module === fixture.modules[0]
      ? Object.fromEntries(module.runs.map((run) => [run, "session-" + run])) : {};
    return sessionTestProgram(Object.fromEntries(module.runs.map((run) => [run, body])), groups)
      .replace("function runSession() {\n  const writeProtocol", "function runSession() {\n  const traceWire = (entry) => trace('session-wire.jsonl', { ...entry, pid: process.pid, file: testFile });\n  traceWire({ type: 'open' });\n  const writeProtocol")
      .replace("      const { type, id, file, select } = JSON.parse(line);", "      const request = JSON.parse(line);\n      traceWire(request);\n      const { type, id, file, select } = request;")
      .replace("        emit({ type: 'result', id, select, ...result });", "        if (fs.existsSync(path.join(cwd, 'omit-' + id))) process.exit(0);\n        emit({ type: 'result', id, select, ...result });")
      .replace("return { status: 'failed', exitCode: 23, signal: null, count, reason: 'controlled direct module failure' };",
        graphHistory ? "return { status: 'failed', exitCode: 7, signal: null, count, reason: 'controlled direct module failure' };" :
          "return { status: 'failed', exitCode: 23, signal: null, count, reason: 'controlled direct module failure' };");
  };
  await writeIndexedArtifact(fixture, IMPL_ROOT, IMPL_ARTIFACT, IMPLEMENTATION);
  await writeIndexedArtifact(fixture, IMPL_TEST, INDEXED_UNIT_TARGET,
    sharedSession ? sessionProgram({ ...fixture.modules.at(-1)!, runs: ["unit_engine"] }) : INDEXED_TEST_PROGRAM);
  for (const module of fixture.modules)
    await writeIndexedArtifact(fixture, module.test, module.artifact,
      graphHistory || sharedSession ? sessionProgram(module) : INDEXED_TEST_PROGRAM);
  return fixture;
}

async function indexedRegistrationPlan(fixture: Fixture, commandChanged = false, leafTimeout = 5_000): Promise<Acceptance.Plan> {
  const { project } = fixture;
  const version = { kind: "version", id: VERSION } as const;
  const snapshot = data(await readMutationSnapshot({ project, version }), "read the complete fixture design for the input plan").semantic;
  const configuredRuns: Acceptance.TestRun[] = snapshot.testCoverage.flatMap((coverage) => {
    const targetFile = snapshot.artifacts.find((binding) => binding.owner === coverage.test)!.target;
    return coverage.requiredRuns.map((run) => ({
      id: run.id, target: coverage.test, targetFile, scenario: run.scenario, after: [],
      command: { executable: process.execPath, cwd: project.cwd,
        args: [path.join(project.cwd, targetFile), run.id, "{}", "--continuity-control",
          ...(commandChanged && run.id === "root_dogfood" ? ["--changed-command"] : [])],
        timeoutMs: run.id === "module_leaf_contract" ? leafTimeout : 30_000 },
    }));
  });
  const sources = data(await Acceptance.readAcceptanceSources({ project, version: VERSION, configuredRuns }), "observe actual execution sources");
  const generation = data(await readGenerationRecords({ project, version, mode: "current" }), "observe actual generation inputs");
  expect(generation.check).toMatchObject({ passed: true, issues: [] });
  return data(Acceptance.planAcceptance({ version: VERSION, snapshot, generation, configuredRuns, sources, existing: [], affected: [] }),
    "form the direct plan from actual inputs");
}

async function registerIndexedPlan(fixture: Fixture, plan: Acceptance.Plan, command = "indexed fixture plan") {
  const registered = data(await Planning.configureAcceptanceWithObservation({ project: fixture.project, command, plan }),
    "register and project the indexed plan");
  if (!("view" in registered.observation) || registered.savedView === undefined || registered.configuration.plan === null) {
    throw new Error("Expected a registered indexed plan and its saved view");
  }
  expect(registered.savedView.plan).toEqual(registered.configuration.plan);
  return { plan: registered.configuration.plan, saved: registered.savedView };
}

async function observeIndexedReads<T>(operation: () => Promise<T>, planCount: number, purpose?: Acceptance.AcceptancePurpose): Promise<T> {
  const planReads = vi.spyOn(Planning, "planFromIndexedObservation");
  const snapshotReads = vi.spyOn(Snapshot, "readSpecSnapshot");
  const indexedReads = vi.spyOn(Snapshot, "readMutationSnapshot");
  const fullLedgerReads = vi.spyOn(Registry, "readRecords");
  const roundReads = vi.spyOn(Registry, "readAcceptanceRound");
  const opens = vi.spyOn(fs.promises, "open");
  const reads = vi.spyOn(fs.promises, "readFile");
  try {
    const result = await operation();
    expect(planReads).toHaveBeenCalledTimes(planCount);
    expect(indexedReads).toHaveBeenCalledTimes(1);
    expect(indexedReads.mock.calls[0]![0]).toMatchObject({
      version: { kind: "version", id: VERSION }, selection: { files: [], chunks: [] },
    });
    expect(fullLedgerReads.mock.calls.filter(([request]) => request.kind === "acceptance")).toEqual([]);
    expect(roundReads).toHaveBeenCalledTimes(1);
    expect(roundReads.mock.calls[0]![0]).toMatchObject({ version: VERSION });
    expect(roundReads.mock.calls[0]![0].purpose).toBe(purpose);
    expect(snapshotReads).not.toHaveBeenCalled();
    expect([...opens.mock.calls, ...reads.mock.calls].map(([file]) => String(file)).filter((file) => /\.md$/i.test(file))).toEqual([]);
    return result;
  } finally {
    planReads.mockRestore(); snapshotReads.mockRestore(); indexedReads.mockRestore();
    fullLedgerReads.mockRestore(); roundReads.mockRestore(); opens.mockRestore(); reads.mockRestore();
  }
}

function decodePayload<T>(record: Registry.Record): T {
  return JSON.parse(Buffer.from(record.payload).toString("utf8")) as T;
}

function nextExecutionSecond(ledger: Registry.LedgerSnapshot): string {
  const last = Math.max(...ledger.records.map(({ recordedAt }) => Date.parse(recordedAt)));
  return new Date((Math.floor(last / 1_000) + 1) * 1_000).toISOString().slice(0, -5);
}

function indexedRound({ records, runSources, currentPlan }: IndexedAcceptanceFacts, evidence: Acceptance.Evidence) {
  const record = records.ledger.records.find(({ id }) => id === evidence.id);
  if (record === undefined) throw new Error(`Execution ${evidence.id} is absent from the physical ledger`);
  expect(digest(record.payload)).toBe(record.payloadHash);
  const payload = decodePayload<LedgerPayload>(record);
  expect(payload.evidence).toEqual(evidence);
  const source = runSources.find(({ runId }) => runId === evidence.runId);
  expect(source).toBeDefined();
  expect(payload.materialFingerprint).toBe(source?.materialFingerprint);
  expect(payload.command).toEqual(currentPlan?.runs.find(({ id }) => id === evidence.runId)?.command);
  const round = data(roundIdentityForRecord(record, payload), "decode the real recorded round identity");
  if (round === null) throw new Error(`Execution ${evidence.id} is missing its current round`);
  return round;
}

function assertCompactRound(facts: IndexedAcceptanceFacts, evidence: Acceptance.Evidence[]): void {
  const { records, currentPlan } = facts;
  if (currentPlan === null) throw new Error("The direct TEST plan is absent");
  const byId = new Map(records.ledger.records.map(record => [record.id, record]));
  const byRun = new Map(evidence.map(item => [item.runId, item]));
  const { roundId, purpose } = indexedRound(facts, evidence[0]!);
  const roundRecord = byId.get(roundId)!;
  expect(digest(roundRecord.payload)).toBe(roundRecord.payloadHash);
  expect([...byId.values()].filter(record => decodePayload<{ schema: string }>(record).schema === "ait-acceptance-round/1"))
    .toEqual([roundRecord]);
  for (const item of evidence) {
    const record = byId.get(item.id)!;
    const payload = decodePayload<LedgerPayload>(record);
    expect(payload).toMatchObject({ schema: "ait-acceptance-result/1", evidence: item,
      roundBinding: { recordId: roundId, payloadHash: roundRecord.payloadHash } });
    expect(payload.prerequisites).toEqual(currentPlan.after.find(entry => entry.run === item.runId)!.prerequisites.map(runId => {
      const prior = byId.get(byRun.get(runId)!.id)!;
      return { runId, recordId: prior.id, payloadHash: prior.payloadHash };
    }));
    expect(record.manifest.sources.map(source => source.id).sort()).toEqual([
      'acceptance-configuration', 'acceptance-run:' + item.runId, 'acceptance-command:' + item.runId,
      'acceptance-closure:' + item.runId, 'acceptance-material:' + item.runId, 'acceptance-round:' + purpose + ':' + roundId,
    ].sort());
    expect(item.logRef).toBeNull();
  }
}

function replaceExecutionReferences(records: Acceptance.Records, recordId: string,
  prerequisites: Acceptance.AcceptancePrerequisiteReference[]): Acceptance.Records {
  const stored = records.ledger.records.find(record => record.id === recordId)!;
  const payload = Buffer.from(JSON.stringify({ ...decodePayload<LedgerPayload>(stored), prerequisites }));
  const altered = { ...stored, payload, payloadHash: digest(payload) };
  return { ...records, ledger: { ...records.ledger,
    records: records.ledger.records.map(record => record.id === recordId ? altered : record) } };
}

async function withDamagedAcceptanceRecord(project: Protocol.ProjectContext, id: string, read: () => Promise<void>): Promise<void> {
  const paths = data(await Registry.listRecordPaths({ project, version: VERSION, kind: "acceptance" }), "list actual acceptance record paths");
  const record = paths.find(file => path.posix.basename(file) === digest(id) + ".json");
  if (record === undefined) throw new Error("The fixture ledger does not contain " + id);
  const file = path.join(project.cwd, record);
  const original = fs.readFileSync(file);
  fs.writeFileSync(file, Buffer.concat([original, Buffer.from("\ncorrupted\n")]));
  try { await read(); }
  finally { fs.writeFileSync(file, original); }
}

async function installLegacyAcceptanceHistory(fixture: Fixture, plan: Acceptance.Plan,
  empty: Registry.LedgerSnapshot): Promise<void> {
  const { project } = fixture;
  const scope = { project, version: plan.version, kind: "acceptance" } as const;
  const current = data(await Registry.readRecords(scope), "read actual confirmation executions to build the legacy fixture");
  const historical = data(await readMutationSnapshot({ project, version: { kind: "version", id: plan.version } }),
    "read the issuing version for the legacy expanded sources").semantic;
  const materials = Planning.materialFingerprints(historical, plan);
  const manifests = new Map(data(Planning.buildRunManifests(historical, plan, materials), "bind legacy expanded sources")
    .map(({ runId, manifest }) => [runId, manifest]));
  const legacy = current.records.flatMap(record => {
    const original = decodePayload<LedgerPayload>(record);
    if (original.schema !== "ait-acceptance-result/1") return [];
    const { evidence, command } = original;
    const materialFingerprint = materials.get(evidence.runId)!;
    const payload = Buffer.from(JSON.stringify({ schema: original.schema, evidence, command, materialFingerprint, logSha256: null }));
    return [{ ...record, payload, payloadHash: digest(payload), manifest: manifests.get(evidence.runId)! }];
  });
  expect(legacy).toHaveLength(plan.runs.length);
  expect(legacy.some(record => record.manifest.sources.filter(source => source.id.startsWith("acceptance-run:")).length > 1)).toBe(true);
  const writes = data(Registry.proposeTransition({ project, existing: empty, append: legacy, invalidations: [] }), "encode legacy fixture records");
  // Keep the actual new carrier in the isolated sandbox and install the old encoding of the same confirmed facts.
  const directory = path.dirname(path.join(project.cwd, current.index.path));
  fs.renameSync(directory, path.join(fixture.base, "original-compact-acceptance"));
  data(await commitWriteSet({ writeSet: writes }), "install legacy fixture records");
}

const ROUND_SOURCE_PREFIX = "acceptance-round:";
type RecordedAcceptanceResult = Required<Pick<LedgerPayload,
  "schema" | "evidence" | "command" | "materialFingerprint" | "prerequisites">>;
interface HistoricalPointer { version: string; recordId: string; payloadHash: string; }
interface HistoricalReference { schema: "acceptance-reference/1"; source: HistoricalPointer; original: HistoricalPointer;
  runId: string; target: string; sourceFingerprint: string; materialFingerprint: string; logSha256: string; }

async function openHistoricalSuccessor(fixture: Fixture, version: string, basedOn: string): Promise<void> {
  const { project, modules } = fixture;
  expect(data(await openVersion({ project, version }), "open a successor of the merged project")).toMatchObject({
    version, phase: "empty", basedOn,
  });
  const prdRoot = "[PRD]-acceptance_fixture";
  const retained = { graph: graph(), decisions: [] };
  await apply(fixture, "prd", { kind: "prd", file: `prd/${prdRoot}.md` }, retained);
  expect(data(await confirmLayer({ project, layer: "prd" }), "confirm the successor PRD").phase).toBe("prd-confirm");
  for (const [index, module] of modules.entries()) {
    const parent = modules[index - 1];
    await apply(fixture, "fsd", parent === undefined ? { kind: "fsd", file: module.file, parent: prdRoot }
      : { kind: "decompose", file: module.file, parent: parent.responsibility, childRoot: module.root }, retained);
  }
  const snapshot = data(await readMutationSnapshot({ project, version: { kind: "version", id: version } }), "read the successor FSD");
  const reviews = data(await readInterfaceReviewRecords({ project, version }), "read the successor review records");
  const context = data(buildInterfaceReviewContext({ snapshot: snapshot.semantic, existing: reviews.records }), "read the successor review inputs");
  expect(data(await confirmLayer({ project, layer: "fsd", review: reviewSubmission(context) }), "confirm the successor FSD").phase).toBe("fsd-confirm");
  await apply(fixture, "tdd", { kind: "tdd", file: IMPL_FILE, parent: modules.at(-1)!.responsibility }, retained);
  for (const module of [...modules].reverse()) {
    await apply(fixture, "tdd", { kind: "tdd", file: module.testFile, parent: module.test }, retained);
  }
  expect(data(await confirmLayer({ project, layer: "tdd" }), "confirm the successor TDD").phase).toBe("tdd-confirm");
}

async function mergeHistoricalFixture(fixture: Fixture, plan: Acceptance.Plan, previous: Acceptance.Evidence[] = []) {
  const { project } = fixture;
  const version = plan.version;
  const beforeRuns = events(fixture).length;
  const confirmation = data(await confirmVersion({ project, version, accepted: true }), "record real historical executions");
  assertRealEvidence(confirmation.acceptance, plan);
  const evidence = confirmation.acceptance.evidence;
  const previousIds = new Set(previous.map(({ id }) => id));
  expect(evidence.some(({ id }) => previousIds.has(id))).toBe(false);
  const completed = events(fixture);
  expect(completed.slice(beforeRuns).map(({ runId }) => runId).sort()).toEqual(plan.runs.map(({ id }) => id).sort());
  const ledger = data(await Registry.readRecords({ project, version, kind: "acceptance" }), "read the real confirmation ledger");
  const runRecords = ledger.records.filter(record => decodePayload<LedgerPayload>(record).schema === "ait-acceptance-result/1");
  expect(runRecords.map(({ id }) => id).sort()).toEqual(evidence.map(({ id }) => id).sort());
  const payloads = new Map(runRecords.map(record => {
    expect(digest(record.payload)).toBe(record.payloadHash);
    const payload = decodePayload<RecordedAcceptanceResult>(record);
    expect(payload.evidence).toEqual(evidence.find(({ id }) => id === record.id));
    expect(payload.command).toEqual(plan.runs.find(({ id }) => id === payload.evidence.runId)?.command);
    return [payload.evidence.runId, payload] as const;
  }));
  expect(data(await mergeVersion({ project, version, accepted: true, confirmationToken: confirmation.confirmationToken }),
    "merge the confirmed historical fixture").merged).toBe(true);
  expect(events(fixture)).toEqual(completed);
  return { confirmation, records: { ledger, runRecords, payloads } };
}

function archivedRecordFile(project: Protocol.ProjectContext, ledger: Registry.LedgerSnapshot<string>, recordId: string): string {
  return path.join(project.cwd, path.dirname(ledger.index.path), "records", digest(recordId) + ".json");
}
interface ArchivedIndex {
  schema: string;
  records: { id: string; sha256: string; round?: { roundId: string; purpose: Acceptance.AcceptancePurpose; codeFingerprint: string; recordedAt: string } }[];
  invalidations: { id: string; sha256: string }[];
  activeIds: string[];
}
function useLegacyIndex(project: Protocol.ProjectContext, ledger: Registry.LedgerSnapshot<string>): void {
  const indexFile = path.join(project.cwd, ledger.index.path);
  const index = JSON.parse(fs.readFileSync(indexFile, "utf8")) as ArchivedIndex;
  expect(index.schema).toBe("ait-evidence-index/2");
  expect(index.invalidations).toEqual([]);
  const bindings = ledger.records.filter(({ id }) => id.startsWith("round-"));
  expect(bindings).toHaveLength(1);
  const bindingId = bindings[0]!.id;
  fs.unlinkSync(archivedRecordFile(project, ledger, bindingId));
  index.schema = "ait-evidence-index/1";
  index.records = index.records.filter(({ id }) => id !== bindingId).map(({ id, sha256 }) => ({ id, sha256 }));
  index.activeIds = index.activeIds.filter((id) => id !== bindingId);
  fs.writeFileSync(indexFile, Planning.canonical(index) + "\n");
}
// Adapt an isolated copy of genuine merged results to the historical storage format.
// Preserve the actual execution and material sources while removing the round binding.
function replaceArchivedPayload(project: Protocol.ProjectContext, ledger: Registry.LedgerSnapshot<string>, recordId: string,
  payload: unknown, legacy = true, sourceHashes: Readonly<Record<string, string>> = {},
  recordedAt?: string): { payloadHash: string; restore: () => void } {
  const file = archivedRecordFile(project, ledger, recordId), indexFile = path.join(project.cwd, ledger.index.path);
  const recordBytes = fs.readFileSync(file), indexBytes = fs.readFileSync(indexFile);
  const envelope = JSON.parse(recordBytes.toString("utf8")) as {
    record: { id: string; recordedAt: string; payloadBase64: string; payloadHash: string; manifest: Registry.Manifest };
  };
  const index = JSON.parse(indexBytes.toString("utf8")) as ArchivedIndex;
  expect(envelope.record.id).toBe(recordId);
  const payloadBytes = Buffer.from(Planning.canonical(payload) + "\n");
  const payloadHash = digest(payloadBytes);
  envelope.record.payloadBase64 = payloadBytes.toString("base64");
  envelope.record.payloadHash = payloadHash;
  if (legacy || Object.keys(sourceHashes).length > 0) {
    const { policyVersion, sources } = envelope.record.manifest;
    envelope.record.manifest = data(Registry.bindSources({ policyVersion,
      sources: sources.filter(({ id }) => !legacy || !id.startsWith(ROUND_SOURCE_PREFIX))
        .map(source => Object.hasOwn(sourceHashes, source.id) ? { ...source, sha256: sourceHashes[source.id]! } : source),
    }), "bind archived execution sources");
  }
  const indexed = index.records.find((entry) => entry.id === recordId)!;
  if (recordedAt !== undefined) {
    envelope.record.recordedAt = recordedAt;
    if (indexed.round !== undefined) indexed.round.recordedAt = recordedAt;
  }
  const updated = Buffer.from(Planning.canonical(envelope) + "\n");
  indexed.sha256 = digest(updated);
  fs.writeFileSync(file, updated);
  fs.writeFileSync(indexFile, Planning.canonical(index) + "\n");
  return { payloadHash, restore: () => { fs.writeFileSync(file, recordBytes); fs.writeFileSync(indexFile, indexBytes); } };
}
function archivedConfirmation(project: Protocol.ProjectContext, version: string): string {
  return path.join(project.metaRoot, "spec-confirmations", version + ".json");
}
function replaceArchivedConfirmationEvidence(project: Protocol.ProjectContext, version: string,
  evidence: Acceptance.Evidence): void {
  const file = archivedConfirmation(project, version);
  const value = JSON.parse(fs.readFileSync(file, "utf8")) as { result: { acceptance: Acceptance.Outcome } };
  value.result.acceptance.evidence = value.result.acceptance.evidence.map((entry) => entry.runId === evidence.runId ? evidence : entry);
  fs.writeFileSync(file, Planning.canonical(value) + "\n");
}

describe("unit_acceptance_results | unit_acceptance_engine", () => {
  it("keeps missing current and historical execution evidence visible in the read-only ordinary project", async () => {
    const cwd = ordinaryProjectRoot();
    const project = { cwd, docsRoot: path.join(cwd, "project-docs", "docs"),
      metaRoot: path.join(cwd, "project-docs", ".meta") };
    const version = "v0.1";
    const metadataNames = fs.readdirSync(project.metaRoot).sort();

    const records = data(await Acceptance.readAcceptanceRecords({ project, version }), "ordinary project records");
    expect(records.evidence).toEqual([]);
    expect(records.check).toMatchObject({ passed: false,
      issues: [expect.objectContaining({ code: "ACCEPTANCE_PLAN_REQUIRED" })] });
    const current = data(await Acceptance.readAcceptanceView({ project, version }), "ordinary project current view");
    expect(current).toMatchObject({ version, mode: "current", plan: null, publicPlan: null,
      evidence: records.evidence, check: records.check });
    failure(await Acceptance.readAcceptanceView({ project, version, mode: "historical" }), "SOURCE_MISSING");

    expect(fs.existsSync(path.join(cwd, records.ledger.index.path))).toBe(false);
    expect(fs.readdirSync(project.metaRoot).sort()).toEqual(metadataNames);
  });

  it("projects a registered direct TEST plan from indexed facts and preserves only actual same-round successes", { timeout: 300_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const fixture = await makeIndexedFixture(sandbox);
      const { project } = fixture;
      const input = await indexedRegistrationPlan(fixture);
      const initial = await observeIndexedReads(() => registerIndexedPlan(fixture, input), 0);
      const { plan } = initial;
      expect(initial.saved).toMatchObject({ version: VERSION, mode: "current", command: "indexed fixture plan",
        evidence: [], check: { passed: false } });
      expect(initial.saved.check.issues.map(({ code }) => code)).toEqual(Array(6).fill("ACCEPTANCE_NOT_RUN"));
      const readCurrent = async (purpose: Acceptance.AcceptancePurpose) => {
        const selected = data(await Snapshot.readMutationSnapshot({ project, version: { kind: "version", id: VERSION },
          selection: { files: [], chunks: [] } }), "read current indexed TEST design");
        return readIndexedAcceptanceFacts(selected.view, purpose);
      };
      const readFacts = async (purpose: Acceptance.AcceptancePurpose = "acceptance.run") =>
        data(await readCurrent(purpose), "read indexed acceptance facts");
      const before = tree(fixture.base);
      const facts = await observeIndexedReads(readFacts, 1, "acceptance.run");
      expect(facts).toMatchObject({ version: VERSION, currentPlan: plan, configuration: { plan },
        records: { evidence: [], check: initial.saved.check }, generation: { check: { passed: true } } });
      expect(tree(fixture.base)).toEqual(before);
      expect(events(fixture)).toEqual([]);
      let selectedRegistration = initial;
      const execute = async (registration = selectedRegistration) => data(await Acceptance.executeAcceptance({
        project, plan: registration.plan, purpose: "acceptance.run", facts: await readFacts(),
      }), "start real direct TEST executions");
      const root = fixture.modules[0]!;
      const leaf = fixture.modules.at(-1)!;
      const runIds = plan.runs.map(({ id }) => id);
      expect(runIds).toEqual(["unit_engine", "module_leaf", "module_leaf_contract", "module_parent", "root_dogfood", "root_system_contract"]);
      expect(plan.after).toEqual([
        { run: "unit_engine", prerequisites: [] },
        { run: "module_leaf", prerequisites: ["unit_engine"] },
        { run: "module_leaf_contract", prerequisites: ["unit_engine"] },
        { run: "module_parent", prerequisites: ["module_leaf", "module_leaf_contract"] },
        { run: "root_dogfood", prerequisites: ["module_parent"] },
        { run: "root_system_contract", prerequisites: ["module_parent"] },
      ]);
      for (const [target, targetFile, ids] of [[IMPL_TEST, INDEXED_UNIT_TARGET, ["unit_engine"]],
        ...fixture.modules.map(({ test, artifact, runs }) => [test, artifact, runs] as const)] as const) {
        expect(plan.runs.filter((run) => run.target === target).map((run) => run.id).sort()).toEqual([...ids].sort());
        for (const run of plan.runs.filter((run) => run.target === target)) expect(run).toMatchObject({ targetFile });
      }
      const expectedPaths = [IMPL_ARTIFACT, INDEXED_UNIT_TARGET, ...fixture.modules.map(({ artifact }) => artifact)].sort();
      expect(plan.sources.artifacts.map(({ path: artifact }) => artifact).sort()).toEqual(expectedPaths);
      for (const asset of plan.sources.artifacts) expect(asset.sha256).toBe(digest(fs.readFileSync(path.join(project.cwd, asset.path))));
      const failControl = path.join(project.cwd, "fail-module_leaf");
      const timeoutControl = path.join(project.cwd, "timeout-module_leaf_contract");
      fs.writeFileSync(failControl, "real nonzero exit");
      fs.writeFileSync(timeoutControl, "real timeout");
      const partial = await observeIndexedReads(execute, 1, "acceptance.run");
      expect(partial).toMatchObject({ ran: true, passed: false, exitCode: 7 });
      expect(partial.evidence.map(({ runId }) => runId)).toEqual(runIds);
      const [unit, failed, timedOut, ...blocked] = partial.evidence;
      expect(unit).toMatchObject({ runId: "unit_engine", target: IMPL_TEST, status: "passed", exitCode: 0 });
      expect(failed).toMatchObject({ runId: "module_leaf", target: leaf.test, status: "failed", exitCode: 7, signal: null });
      expect(timedOut).toMatchObject({ runId: "module_leaf_contract", target: leaf.test, status: "failed", reason: "Process exceeded its configured timeout" });
      for (const evidence of [unit!, failed!, timedOut!]) {
        expect(Number.isFinite(Date.parse(evidence.startedAt ?? ""))).toBe(true);
        expect(Date.parse(evidence.finishedAt ?? "")).toBeGreaterThanOrEqual(Date.parse(evidence.startedAt!));
      }
      for (const evidence of blocked) expect(evidence).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null,
        exitCode: null, signal: null, logRef: null, reason: "A required prerequisite did not pass" });
      expect(events(fixture).map(({ runId }) => runId)).toEqual(runIds.slice(0, 3));
      const observedPartial = await readFacts();
      expect(observedPartial.records.check.passed).toBe(false);
      expect(observedPartial.records.evidence).toEqual(expect.arrayContaining(partial.evidence));
      expect(observedPartial.currentPlan?.reusableEvidenceIds).toEqual([unit!.id]);
      const round = indexedRound(observedPartial, unit!);
      expect(round.purpose).toBe("acceptance.run");
      for (const evidence of partial.evidence) expect(indexedRound(observedPartial, evidence)).toEqual(round);
      assertCompactRound(observedPartial, partial.evidence);
      const roundRecord = observedPartial.records.ledger.records.find(({ id }) => id === round.roundId)!;
      expect(decodePayload<Acceptance.AcceptanceRoundBinding>(roundRecord)).toMatchObject({
        artifacts: plan.sources.artifacts, planId: plan.id, planFingerprint: plan.fingerprint,
        sourceRevision: plan.sourceRevision, configurationFingerprint: plan.sources.configurationFingerprint,
      });

      fs.unlinkSync(failControl);
      fs.unlinkSync(timeoutControl);
      selectedRegistration = await registerIndexedPlan(fixture, await indexedRegistrationPlan(fixture, false, 8_000));
      const retryPlan = selectedRegistration.plan;
      expect(retryPlan.fingerprint).not.toBe(plan.fingerprint);
      expect(retryPlan.runs.find(({ id }) => id === timedOut!.runId)?.command.timeoutMs).toBe(8_000);
      expect(retryPlan.runs.map((run) => run.id === "module_leaf_contract"
        ? { ...run, command: { ...run.command, timeoutMs: 5_000 } } : run)).toEqual(plan.runs);
      const previousEvents = events(fixture);
      const retry = await observeIndexedReads(execute, 1, "acceptance.run");
      assertRealEvidence(retry, retryPlan, [unit!]);
      expect(events(fixture).slice(previousEvents.length).map(({ runId }) => runId)).toEqual(runIds.slice(1));
      const completed = await readFacts();
      expect(completed.records.check).toMatchObject({ passed: true, issues: [] });
      expect(completed.records.ledger.records).toHaveLength(retry.evidence.length + partial.evidence.length);
      assertCompactRound(completed, retry.evidence);
      for (const evidence of retry.evidence) expect(indexedRound(completed, evidence)).toEqual(round);
      const retriedTimeout = retry.evidence.find(({ runId }) => runId === timedOut!.runId)!;
      expect(retriedTimeout.id).not.toBe(timedOut!.id);
      expect(retriedTimeout.sourceFingerprint).not.toBe(timedOut!.sourceFingerprint);
      const expectedExecutions = new Map([...partial.evidence, ...retry.evidence].map(item => [item.id, item]));
      expect(completed.records.evidence).toHaveLength(expectedExecutions.size);
      expect(new Map(completed.records.evidence.map(item => [item.id, item]))).toEqual(expectedExecutions);

      const rootFile = path.join(project.cwd, root.artifact);
      const missing = rootFile + ".missing";
      fs.renameSync(rootFile, missing);
      try { failure(await readCurrent("acceptance.run"), "SOURCE_MISSING"); }
      finally { fs.renameSync(missing, rootFile); }
      fs.writeFileSync(failControl, "a new failure after complete coverage");
      const starts = events(fixture).length;
      const newPartial = await execute();
      expect(newPartial.passed).toBe(false);
      expect(events(fixture).slice(starts).map(({ runId }) => runId)).toEqual(runIds.slice(0, 3));
      const newest = await readFacts();
      expect(newest.records.check.passed).toBe(false);
      const newUnit = newPartial.evidence.find(({ runId }) => runId === "unit_engine")!;
      expect(newUnit.id).not.toBe(unit!.id);
      const latestIdentity = indexedRound(newest, newUnit);
      expect(latestIdentity.roundId).not.toBe(round.roundId);
      expect(newest.records.ledger.records).toHaveLength(1 + newPartial.evidence.length);
      expect(newest.records.evidence.map(({ id }) => id).sort()).toEqual(newPartial.evidence.map(({ id }) => id).sort());
      const detailed = data(await Acceptance.readAcceptanceRecords({ project, version: VERSION }), "read explicit detailed acceptance history");
      expect(detailed.evidence).toEqual(expect.arrayContaining([unit!, newUnit]));
      const rootExecution = newPartial.evidence.find(item => item.runId === "root_dogfood")!;
      const predecessor = "module_parent";
      const priorId = retry.evidence.find(item => item.runId === predecessor)!.id;
      const currentId = newPartial.evidence.find(item => item.runId === predecessor)!.id;
      const priorRoundParent = completed.records.ledger.records.find(record => record.id === priorId)!;
      const latestRoundParent = newest.records.ledger.records.find(record => record.id === currentId)!;
      const validReference = { runId: predecessor, recordId: latestRoundParent.id, payloadHash: latestRoundParent.payloadHash };
      const manifests = new Map(newest.runSources.map(({ runId, manifest }) => [runId, manifest]));
      for (const references of [[validReference, validReference],
        [{ runId: predecessor, recordId: priorRoundParent.id, payloadHash: priorRoundParent.payloadHash }]]) {
        const malformed = replaceExecutionReferences(detailed, rootExecution.id, references);
        const rejected = failure(selectRound(retryPlan, "acceptance.run", malformed, manifests), "SOURCE_INVALID");
        expect(rejected.error).toContain("invalid prerequisite reference for " + predecessor);
      }
      await withDamagedAcceptanceRecord(project, round.roundId, async () => {
        const selected = await observeIndexedReads(readFacts, 1, "acceptance.run");
        expect(selected.records.evidence).toEqual(newest.records.evidence);
        failure(await Acceptance.readAcceptanceRecords({ project, version: VERSION }), "SOURCE_INVALID");
      });
      await withDamagedAcceptanceRecord(project, latestIdentity.roundId, async () => {
        failure(await readCurrent("acceptance.run"), "SOURCE_INVALID");
      });
      fs.unlinkSync(failControl);

      const changedProgram = INDEXED_TEST_PROGRAM + "\n// reviewed change to the actual root TEST bytes\n";
      await writeIndexedArtifact(fixture, root.test, root.artifact, changedProgram, async () => {
        const before = tree(fixture.base);
        const drift = await readFacts();
        expect(drift.configuration.plan).toEqual(retryPlan);
        expect(drift.configuration.check.issues).toContainEqual(expect.objectContaining({ code: "ACCEPTANCE_PLAN_STALE" }));
        expect(drift.records.check.passed).toBe(false);
        const rootEvidence = newPartial.evidence.filter(({ target }) => target === root.test);
        expect(drift.records.evidence).toEqual(expect.arrayContaining(rootEvidence.map((item) => expect.objectContaining({
          id: item.id, status: "stale", sourceFingerprint: item.sourceFingerprint,
        }))));
        failure(await Acceptance.executeAcceptance({ project, plan: retryPlan, purpose: "acceptance.run", facts: drift }), "ACCEPTANCE_PLAN_STALE");
        expect(tree(fixture.base)).toEqual(before);
      });
      const revised = await registerIndexedPlan(fixture, await indexedRegistrationPlan(fixture));
      const beforeRevised = events(fixture).length;
      const reexecuted = await execute(revised);
      assertRealEvidence(reexecuted, revised.plan);
      expect(events(fixture).slice(beforeRevised).map(({ runId }) => runId)).toEqual(runIds);
      for (const event of events(fixture).slice(beforeRevised)) {
        const plannedRun = revised.plan.runs.find(({ id }) => id === event.runId)!;
        expect(fs.realpathSync(event.cwd)).toBe(fs.realpathSync(project.cwd));
        expect(event.pid).not.toBe(process.pid);
        expect(event.testFile).toBe(fs.realpathSync(path.join(project.cwd, plannedRun.targetFile!)));
      }
      const verified = await readFacts();
      expect(verified.records.check.passed).toBe(true);
      const revisedRound = indexedRound(verified, reexecuted.evidence[0]!);
      expect(revisedRound.codeFingerprint).not.toBe(round.codeFingerprint);
      expect(revisedRound.roundId).not.toBe(indexedRound(newest, newUnit).roundId);
      expect(reexecuted.evidence[0]!.id).not.toBe(newUnit.id);

      const beforeCommandChange = events(fixture);
      const description = "Revised description for the same explicit TEST commands";
      const described = await registerIndexedPlan(fixture, await indexedRegistrationPlan(fixture), description);
      expect(described.plan.sources.defaultCommand).toBe(description);
      expect(described.plan.sources.configurationFingerprint).not.toBe(revised.plan.sources.configurationFingerprint);
      expect(described.plan.fingerprint).not.toBe(revised.plan.fingerprint);
      expect(described.plan.runs).toEqual(revised.plan.runs);
      expect(described.plan.runFingerprints).toEqual(revised.plan.runFingerprints);
      expect(described.saved.evidence).toEqual(verified.records.evidence);
      expect(described.saved.check.passed).toBe(true);
      const describedFacts = await readFacts();
      expect(describedFacts.records.ledger).toEqual(verified.records.ledger);
      expect(describedFacts.currentPlan?.reusableEvidenceIds).toEqual(reexecuted.evidence.map(({ id }) => id));
      expect(events(fixture)).toEqual(beforeCommandChange);

      const withChangedCommand = await registerIndexedPlan(fixture, await indexedRegistrationPlan(fixture, true), description);
      const newFacts = await readFacts();
      const affected = reexecuted.evidence.find(({ runId }) => runId === "root_dogfood")!;
      const unaffected = reexecuted.evidence.find(({ runId }) => runId === "root_system_contract")!;
      expect(withChangedCommand.saved.check.passed).toBe(false);
      expect(withChangedCommand.saved.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: affected.id, status: "stale", sourceFingerprint: affected.sourceFingerprint }), unaffected,
      ]));
      expect(newFacts.records.evidence).toEqual(withChangedCommand.saved.evidence);
      expect(newFacts.records.check).toEqual(withChangedCommand.saved.check);
      expect(newFacts.records.ledger).toEqual(verified.records.ledger);
      expect(withChangedCommand.plan.sources.configurationFingerprint).toBe(described.plan.sources.configurationFingerprint);
      expect(withChangedCommand.plan.fingerprint).not.toBe(described.plan.fingerprint);
      expect(withChangedCommand.plan.runFingerprints.filter((entry, index) =>
        entry.fingerprint !== described.plan.runFingerprints[index]?.fingerprint).map(({ runId }) => runId))
        .toEqual([affected.runId]);
      expect(newFacts.currentPlan?.reusableEvidenceIds).toEqual(reexecuted.evidence.filter(({ id }) => id !== affected.id).map(({ id }) => id));
      failure(await Acceptance.executeAcceptance({ project, plan: revised.plan, purpose: "acceptance.run", facts: newFacts }), "ACCEPTANCE_PLAN_STALE");
      expect(events(fixture)).toEqual(beforeCommandChange);

      const confirmationPlan = withChangedCommand.plan;
      const confirmationFacts = await readFacts("version.confirm");
      expect(confirmationFacts.records.evidence).toEqual([]);
      processorTopology.cores = 2;
      try {
        const confirmed = data(await Acceptance.executeAcceptance({ project, plan: confirmationPlan,
          purpose: "version.confirm", facts: confirmationFacts }), "start a separate confirmation round");
        assertRealEvidence(confirmed, confirmationPlan);
        const confirmedFacts = await observeIndexedReads(() => readFacts("version.confirm"), 1, "version.confirm");
        assertCompactRound(confirmedFacts, confirmed.evidence);
        expect(confirmedFacts.records.ledger.records).toHaveLength(1 + confirmed.evidence.length);
        const confirmationRound = indexedRound(confirmedFacts, confirmed.evidence[0]!);
        expect(confirmationRound).toMatchObject({ purpose: "version.confirm" });
        expect(confirmationRound.roundId).not.toBe(revisedRound.roundId);
        const independent = await readFacts();
        expect(independent.records.evidence.map(({ id }) => id).sort()).toEqual(reexecuted.evidence.map(({ id }) => id).sort());

        const history = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "read both purposes and prior rounds");
        const second = nextExecutionSecond(history);
        const earlier = history.records.find(({ id }) => id === rootExecution.id)!;
        const later = history.records.find(({ id }) => id === affected.id)!;
        const laterTime = second + ".0000001Z";
        const laterPayload = decodePayload<LedgerPayload>(later);
        const beforeTimes = tree(project.metaRoot);
        const shiftedLater = replaceArchivedPayload(project, history, later.id, { ...laterPayload,
          evidence: { ...laterPayload.evidence, finishedAt: laterTime },
        }, false, {}, laterTime);
        try {
          for (const [fraction, expected] of [["Z", reexecuted], [".0000002Z", newPartial]] as const) {
            const shiftedEarlier = replaceArchivedPayload(project, history, earlier.id,
              decodePayload<LedgerPayload>(earlier), false, {}, second + fraction);
            try {
              const current = await readFacts("acceptance.run");
              expect(current.records.evidence.map(({ id }) => id).sort()).toEqual(expected.evidence.map(({ id }) => id).sort());
              const confirmationOnly = await readFacts("version.confirm");
              expect(confirmationOnly.records.evidence).toEqual(confirmedFacts.records.evidence);
              expect(confirmationOnly.records.check).toEqual(confirmedFacts.records.check);
            } finally { shiftedEarlier.restore(); }
          }
        } finally { shiftedLater.restore(); }
        expect(tree(project.metaRoot)).toEqual(beforeTimes);
      } finally { processorTopology.cores = undefined; }

      const allRecords = data(await Acceptance.readAcceptanceRecords({ project, version: VERSION }), "read records for an actual prerequisite invalidation");
      const invalidation = data(Acceptance.proposeAcceptanceInvalidation({ records: allRecords,
        affected: [IMPL_TEST], reason: "The unit TEST source was revoked" }), "propose invalidating only unit TEST executions");
      expect(invalidation.evidenceIds.sort()).toEqual(allRecords.evidence.filter(item => item.target === IMPL_TEST).map(item => item.id).sort());
      data(await commitWriteSet({ writeSet: invalidation.writes }), "record the unit invalidation in the fixture ledger");
      const recordedEvents = events(fixture);
      const invalidated = await readFacts("version.confirm");
      expect(invalidated.records.check.passed).toBe(false);
      expect(invalidated.records.evidence).toHaveLength(confirmationPlan.runs.length);
      expect(invalidated.records.evidence.every(item => item.status === "stale")).toBe(true);
      expect(events(fixture)).toEqual(recordedEvents);
    });
  });

  it("retains durable graph results from a new binding until formal confirmation succeeds", { timeout: 180_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const fixture = await makeIndexedFixture(sandbox, true, true);
      const { project } = fixture;
      const version = { kind: "version", id: VERSION } as const;
      const confirm = () => confirmVersion({ project, version: VERSION, accepted: true });
      const readFacts = async () => {
        const snapshot = data(await readMutationSnapshot({ project, version, selection: { files: [], chunks: [] } }),
          "read the confirmed TEST graph");
        const facts = data(await readIndexedAcceptanceFacts(snapshot.view, "version.confirm"), "read the current confirmation round");
        if (facts.currentPlan === null) throw new Error("The confirmation round has no graph plan");
        return { ...facts, currentPlan: facts.currentPlan };
      };
      const select = (facts: Awaited<ReturnType<typeof readFacts>>, confirmedIds?: readonly string[]) => data(selectRound(
        facts.currentPlan, "version.confirm", facts.records,
        new Map(facts.runSources.map(({ runId, manifest }) => [runId, manifest])), facts.preparations, confirmedIds,
      ), "select the eligible confirmation round");
      const openAppender = Registry.openAcceptanceAppender;
      const interrupted: Protocol.Failure = { ok: false, code: "WRITE_FAILED", error: "Interrupted at the fixture ledger boundary",
        details: { issues: [{ code: "WRITE_FAILED", message: "Fixture ledger interruption", severity: "block" }],
          retryable: true, effect: "none" } };
      const interruptConfirmation = async (matches: (record: Registry.Record) => boolean, afterAppend: boolean) => {
        const appender = vi.spyOn(Registry, "openAcceptanceAppender").mockImplementation(async input => {
          const opened = await openAppender(input);
          if (!opened.ok) return opened;
          const append: typeof opened.data.append = async record => {
            if (!matches(record)) return opened.data.append(record);
            if (!afterAppend) return interrupted;
            const saved = await opened.data.append(record);
            return saved.ok ? interrupted : saved;
          };
          return { ok: true, data: { append } };
        });
        try {
          const stopped = failure(await confirm(), "WRITE_FAILED");
          expect(stopped.error).toBe(interrupted.error);
          expect(stopped.details?.effect).toBe("partial");
        } finally { appender.mockRestore(); }
      };
      const preparationRecord = (record: Registry.Record) => decodePayload<{ schema: string }>(record).schema === "ait-acceptance-preparation/1";
      const executionOf = (runId: string) => (record: Registry.Record) =>
        decodePayload<Partial<LedgerPayload>>(record).evidence?.runId === runId;
      processorTopology.cores = 1;
      try {
        const previous = data(await confirm(), "formally confirm the previous full round");
        const previousFacts = await readFacts();
        const previousRound = indexedRound(previousFacts, previous.acceptance.evidence[0]!);
        const confirmedIds = previous.acceptance.evidence.map(({ id }) => id);
        expect(select(previousFacts, confirmedIds)).toMatchObject({ retained: new Map(), retainedPreparations: new Map() });
        const originalEvents = events(fixture);
        const originalConfirmation = fs.readFileSync(archivedConfirmation(project, VERSION));
        const runIds = previousFacts.currentPlan.runs.map(({ id }) => id);
        expect(runIds).toEqual(["unit_engine", "module_leaf_contract", "root_dogfood"]);

        await interruptConfirmation(preparationRecord, false);
        const bound = await readFacts();
        const boundRound = select(bound, confirmedIds);
        expect(boundRound.identity.roundId).not.toBe(previousRound.roundId);
        expect(boundRound).toMatchObject({ retained: new Map(), retainedPreparations: new Map() });
        expect(bound.records.evidence).toEqual([]);
        expect(bound.records.ledger.records.map(({ id }) => id)).toEqual([boundRound.identity.roundId]);
        expect(bound.records.check).toMatchObject({ passed: false,
          issues: runIds.map(runId => ({ code: "ACCEPTANCE_NOT_RUN", field: "runs." + runId })) });
        expect(events(fixture)).toEqual(originalEvents);

        await interruptConfirmation(preparationRecord, true);
        const prepared = await readFacts();
        const preparedRound = select(prepared, confirmedIds);
        const preparation = prepared.records.ledger.records.find(preparationRecord)!;
        const reference = { name: HISTORY_PREPARATION, recordId: preparation.id, payloadHash: preparation.payloadHash };
        expect(preparedRound).toEqual({ identity: boundRound.identity, retained: new Map(),
          retainedPreparations: new Map([[HISTORY_PREPARATION, reference]]) });
        expect(prepared.records.evidence).toEqual([]);
        expect(prepared.records.check).toEqual(bound.records.check);
        expect(events(fixture)).toEqual(originalEvents);

        await interruptConfirmation(executionOf("unit_engine"), true);
        const partial = await readFacts();
        const [unit] = partial.records.evidence;
        expect(partial.records.evidence).toHaveLength(1);
        expect(unit).toMatchObject({ runId: "unit_engine", status: "passed" });
        expect(confirmedIds).not.toContain(unit!.id);
        expect(partial.records.check).toMatchObject({ passed: false,
          issues: runIds.slice(1).map(runId => ({ code: "ACCEPTANCE_NOT_RUN", field: "runs." + runId })) });
        const partialRound = select(partial, confirmedIds);
        expect(partialRound.identity).toEqual(boundRound.identity);
        expect(partialRound.retained).toEqual(new Map([["unit_engine", unit]]));
        const unitRecord = partial.records.ledger.records.find(({ id }) => id === unit!.id)!;
        const unitPreparation = partialRound.retainedPreparations.get(HISTORY_PREPARATION)!;
        expect(decodePayload<LedgerPayload>(unitRecord).preparations).toEqual([unitPreparation]);
        expect(partial.records.ledger.records.find(({ id }) => id === preparation.id)).toEqual(preparation);
        expect(events(fixture).slice(originalEvents.length).map(({ runId }) => runId)).toEqual(["unit_engine"]);

        await interruptConfirmation(executionOf("root_dogfood"), true);
        const complete = await readFacts();
        expect(complete.records.check).toMatchObject({ passed: true, issues: [] });
        const completeEvidence = runIds.map(runId => complete.records.evidence.find(item => item.runId === runId)!);
        expect(completeEvidence[0]).toEqual(unit);
        const completeRound = select(complete, confirmedIds);
        expect(completeRound).toEqual({ ...partialRound, retained: new Map(completeEvidence.map(item => [item.runId, item])) });
        expect([...select(complete, []).retained.values()]).toEqual(completeEvidence);
        expect(select(complete).identity.roundId).not.toBe(boundRound.identity.roundId);
        const finishedEvents = events(fixture);
        expect(finishedEvents.slice(originalEvents.length).map(({ runId }) => runId)).toEqual(runIds);
        expect(fs.readFileSync(archivedConfirmation(project, VERSION))).toEqual(originalConfirmation);

        const confirmed = data(await confirm(), "finish formal confirmation from the complete saved round");
        expect(confirmed.acceptance).toMatchObject({ ran: false, passed: true, evidence: completeEvidence });
        expect(events(fixture)).toEqual(finishedEvents);
        const confirmedFacts = await readFacts();
        expect(confirmedFacts.records.ledger).toEqual(complete.records.ledger);
        const newRound = select(confirmedFacts, confirmed.acceptance.evidence.map(({ id }) => id));
        expect(newRound.identity.roundId).not.toBe(boundRound.identity.roundId);
        expect(newRound).toMatchObject({ retained: new Map(), retainedPreparations: new Map() });

        const rechecked = data(await confirm(), "explicitly recheck the formally successful round");
        const recheckedFacts = await readFacts();
        assertRealEvidence(rechecked.acceptance, recheckedFacts.currentPlan);
        expect(events(fixture).slice(finishedEvents.length).map(({ runId }) => runId)).toEqual(runIds);
        for (const item of rechecked.acceptance.evidence) {
          expect(completeEvidence.map(({ id }) => id)).not.toContain(item.id);
          expect(indexedRound(recheckedFacts, item).roundId).not.toBe(boundRound.identity.roundId);
        }
      } finally { processorTopology.cores = undefined; }
    });
  });

  it("selects the confirmed graph round from real run bindings without a local plan", { timeout: 180_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const fixture = await makeIndexedFixture(sandbox, true);
      const { project } = fixture;
      const localPlan = path.join(project.metaRoot, "acceptance", VERSION, "plan.local.json");
      expect(fs.existsSync(localPlan)).toBe(false);

      const readFacts = async (purpose: Acceptance.AcceptancePurpose = "version.confirm") => {
        const snapshot = data(await readMutationSnapshot({ project, version: { kind: "version", id: VERSION },
          selection: { files: [], chunks: [] } }), "read the graph runner's indexed snapshot");
        const facts = data(await readIndexedAcceptanceFacts(snapshot.view, purpose), "read indexed graph run results");
        const plan = facts.currentPlan;
        if (plan === null) throw new Error("Missing graph run plan " + JSON.stringify(facts.records.check.issues));
        return { ...facts, currentPlan: plan };
      };
      const choose = (facts: Awaited<ReturnType<typeof readFacts>>, purpose: Acceptance.AcceptancePurpose) =>
        data(selectRound(facts.currentPlan, purpose, facts.records,
          new Map(facts.runSources.map(({ runId, manifest }) => [runId, manifest])), facts.preparations), "select the graph run round");
      const initial = await readFacts();
      const runId = "root_dogfood";
      const failControl = path.join(project.cwd, "fail-" + runId);
      fs.writeFileSync(failControl, "fail the first graph confirmation attempt\n");
      const partial = data(await Acceptance.executeAcceptance({ project, plan: initial.currentPlan,
        purpose: "version.confirm", facts: initial }), "record real incomplete graph results");
      expect(partial).toMatchObject({ ran: true, passed: false });
      const failed = partial.evidence.find(item => item.runId === runId)!;
      expect(failed).toMatchObject({ status: "failed", exitCode: 7 });
      fs.unlinkSync(failControl);

      const incomplete = await readFacts();
      const chosen = choose(incomplete, "version.confirm");
      const retained = partial.evidence.filter(item => item.status === "passed");
      expect(retained.map(item => item.runId)).toEqual(["unit_engine", "module_leaf_contract"]);
      expect(chosen.identity).toEqual(indexedRound(incomplete, failed));
      expect([...chosen.retained.values()]).toEqual(retained);
      expect(incomplete.currentPlan.reusableEvidenceIds.sort()).toEqual(retained.map(item => item.id).sort());
      const preparationReference = chosen.retainedPreparations.get(HISTORY_PREPARATION)!;
      const preparationRecord = incomplete.records.ledger.records.find(({ id }) => id === preparationReference.recordId)!;
      expect(preparationReference).toEqual({ name: HISTORY_PREPARATION, recordId: preparationRecord.id,
        payloadHash: digest(preparationRecord.payload) });
      const preparation = decodePayload<Acceptance.AcceptancePreparationResult>(preparationRecord);
      expect(preparation).toMatchObject({ name: HISTORY_PREPARATION, status: "passed", exitCode: 0,
        roundBinding: { recordId: chosen.identity.roundId }, sourceFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
      const otherPurpose = choose(await readFacts("acceptance.run"), "acceptance.run");
      expect(otherPurpose).toMatchObject({ identity: { purpose: "acceptance.run", codeFingerprint: chosen.identity.codeFingerprint },
        retained: new Map(), retainedPreparations: new Map() });
      expect(otherPurpose.identity.roundId).not.toBe(chosen.identity.roundId);

      const second = nextExecutionSecond(incomplete.records.ledger);
      const failedRecord = incomplete.records.ledger.records.find(({ id }) => id === failed.id)!;
      const failedPayload = decodePayload<LedgerPayload>(failedRecord);
      const prerequisiteReference = failedPayload.prerequisites!.find(({ runId }) => runId === "module_leaf_contract")!;
      const prerequisiteRecord = incomplete.records.ledger.records.find(({ id }) => id === prerequisiteReference.recordId)!;
      const prerequisitePayload = decodePayload<LedgerPayload>(prerequisiteRecord);
      const manifests = new Map(incomplete.runSources.map(({ runId, manifest }) => [runId, manifest]));
      for (const [source, description] of [[preparationRecord, "started before preparation " + HISTORY_PREPARATION],
        [prerequisiteRecord, "started without its prerequisite " + prerequisiteReference.runId]] as const) {
        for (const [completion, launch, invalid] of [["Z", ".0000001Z", false], [".0000001Z", "Z", true]] as const) {
          const finishedAt = second + completion;
          const shiftedSource = Buffer.from(JSON.stringify(source.id === preparationRecord.id ? { ...preparation, finishedAt }
            : { ...prerequisitePayload, evidence: { ...prerequisitePayload.evidence, finishedAt } }));
          const payloadHash = digest(shiftedSource);
          const shiftedFailure = Buffer.from(JSON.stringify({ ...failedPayload,
            evidence: { ...failed, startedAt: second + launch, finishedAt: second + ".1Z" },
            preparations: failedPayload.preparations?.map(reference => reference.recordId === source.id ? { ...reference, payloadHash } : reference),
            prerequisites: failedPayload.prerequisites?.map(reference => reference.recordId === source.id ? { ...reference, payloadHash } : reference),
          }));
          const changedRecords = incomplete.records.ledger.records.map(record => {
            if (record.id === source.id) return { ...record, recordedAt: finishedAt, payload: shiftedSource, payloadHash };
            if (record.id === failed.id) return { ...record, recordedAt: second + ".1Z", payload: shiftedFailure, payloadHash: digest(shiftedFailure) };
            return record;
          });
          const records = { ...incomplete.records, ledger: { ...incomplete.records.ledger, records: changedRecords } };
          const selected = selectRound(incomplete.currentPlan, "version.confirm", records, manifests, incomplete.preparations);
          if (invalid) expect(failure(selected, "SOURCE_INVALID").error).toContain(description);
          else {
            const result = data(selected, "select the same round after a passing prerequisite finished");
            expect(result.identity).toEqual(chosen.identity);
            expect([...result.retained.values()].map(({ id }) => id)).toEqual(retained.map(({ id }) => id));
            expect(result.retainedPreparations.get(HISTORY_PREPARATION)).toMatchObject({ recordId: preparationRecord.id });
          }
        }
      }

      const confirmed = data(await confirmVersion({ project, version: VERSION, accepted: true }), "confirm the graph round");
      const completed = await readFacts();
      assertRealEvidence(confirmed.acceptance, completed.currentPlan, retained);
      expect(completed.records.check).toMatchObject({ passed: true, issues: [] });
      const final = confirmed.acceptance.evidence.find(item => item.runId === runId)!;
      expect(final.id).not.toBe(failed.id);
      expect(final.sourceFingerprint).toBe(failed.sourceFingerprint);
      expect(indexedRound(completed, final)).toEqual(chosen.identity);
      const fresh = choose(completed, "version.confirm");
      expect(fresh.identity.roundId).not.toBe(chosen.identity.roundId);
      expect(fresh.retained.size + fresh.retainedPreparations.size).toBe(0);
      const current = data(await Acceptance.readAcceptanceView({ project, version: VERSION }), "read the current graph result view");
      expect(current).toMatchObject({ mode: "current", plan: { fingerprint: completed.currentPlan.fingerprint },
        publicPlan: completed.publicPlan, check: { passed: true } });
      expect(current.evidence).toEqual(expect.arrayContaining(confirmed.acceptance.evidence));

      // Keep the real execution IDs while varying the ledger times before merge.
      const executionId = /^ar-[0-9]{13}-[0-9]{6}-/;
      expect(failed.id).toMatch(executionId);
      expect(final.id).toMatch(executionId);
      expect(final.id > failed.id, "the passing retry has the later execution ID").toBe(true);
      const currentLedger = completed.records.ledger;
      const currentSecond = nextExecutionSecond(currentLedger);
      const passingPayload = decodePayload<LedgerPayload>(currentLedger.records.find(({ id }) => id === final.id)!);
      const currentInput = { project, version: VERSION };
      const beforeTimes = tree(project.metaRoot);
      for (const [passedFraction, failedFraction, latestByTimePassed] of [
        [".0000001Z", "Z", true],
        ["Z", ".0000001Z", false],
        [".0000000Z", "Z", true],
        ["Z", ".0000000Z", true],
      ] as const) {
        const shiftedPass = { ...final, finishedAt: currentSecond + passedFraction };
        const shiftedFailure = { ...failed, finishedAt: currentSecond + failedFraction };
        const passing = replaceArchivedPayload(project, currentLedger, final.id,
          { ...passingPayload, evidence: shiftedPass }, false, {}, shiftedPass.finishedAt);
        try {
          const failing = replaceArchivedPayload(project, currentLedger, failed.id,
            { ...failedPayload, evidence: shiftedFailure }, false, {}, shiftedFailure.finishedAt);
          try {
            const beforeRead = tree(project.metaRoot);
            const observed = await readFacts();
            const selected = choose(observed, "version.confirm");
            const view = data(await Acceptance.readAcceptanceView(currentInput), "read the current executions with their original IDs");
            expect(view.publicPlan).toEqual(current.publicPlan);
            expect(view.evidence).toEqual(expect.arrayContaining([shiftedPass, shiftedFailure]));
            expect(view.check).toEqual(observed.records.check);
            expect(view.check.passed).toBe(latestByTimePassed);
            expect(view.check.issues).toEqual(latestByTimePassed ? [] : [expect.objectContaining({
              code: "ACCEPTANCE_FAILED", field: `runs.${runId}`, severity: "block",
            })]);
            if (latestByTimePassed) {
              expect(selected.identity.roundId).not.toBe(chosen.identity.roundId);
              expect(selected.retained.size).toBe(0);
            } else {
              expect(selected.identity).toEqual(chosen.identity);
              expect([...selected.retained.values()]).toEqual(retained);
              expect(observed.currentPlan.reusableEvidenceIds).toEqual(retained.map(({ id }) => id));
              expect(selected.retained.has(runId)).toBe(false);
              const { ledger } = observed.records;
              const invalidated = { ...observed.records, ledger: { ...ledger, activeIds: ledger.activeIds.filter(id => id !== failed.id) } };
              const afterInvalidation = data(selectRound(observed.currentPlan, "version.confirm", invalidated, manifests, observed.preparations),
                "select the round after the latest failed execution is invalidated");
              expect(afterInvalidation.identity).toEqual(chosen.identity);
              expect([...afterInvalidation.retained.values()]).toEqual(retained);
              expect(afterInvalidation.retained.has(runId)).toBe(false);
            }
            expect(tree(project.metaRoot)).toEqual(beforeRead);
          } finally { failing.restore(); }
        } finally { passing.restore(); }
      }
      expect(tree(project.metaRoot)).toEqual(beforeTimes);

      expect(data(await mergeVersion({ project, version: VERSION, accepted: true, confirmationToken: confirmed.confirmationToken }),
        "merge the confirmed graph history").merged).toBe(true);
      expect(fs.existsSync(localPlan)).toBe(false);
      const archivedInput = { project, version: VERSION, mode: "historical" } as const;
      const beforeReads = tree(project.metaRoot);
      const historical = data(await Acceptance.readAcceptanceView(archivedInput), "read graph history without a local plan");
      expect(historical).toMatchObject({ mode: "historical", version: VERSION, plan: { fingerprint: completed.currentPlan.fingerprint },
        evidence: confirmed.acceptance.evidence, check: { passed: true, issues: [] } });
      expect(historical.publicPlan?.runs.find(run => run.id === runId)).toMatchObject({
        testChunkId: final.target, after: ["module_leaf_contract", "unit_engine"], timeoutMs: 60_000,
        argv: [expect.stringMatching(/^node(?:\.exe)?$/i), fixture.modules[0]!.artifact, "--session"],
      });
      const ledger = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "read the archived acceptance ledger");
      expect(ledger.records.map(({ id }) => id)).toContain(failed.id);
      expect(historical.evidence.map(({ id }) => id)).not.toContain(failed.id);
      const record = ledger.records.find(({ id }) => id === final.id)!;
      const payload = decodePayload<LedgerPayload>(record);
      const command = payload.command!;
      const selectedSource = completed.runSources.find(source => source.runId === runId)!;
      expect(final.sourceFingerprint).toBe(completed.currentPlan.runFingerprints.find(entry => entry.runId === runId)?.fingerprint);
      expect(record.manifest.sources).toContainEqual(expect.objectContaining({ id: "acceptance-run:" + runId, sha256: final.sourceFingerprint }));
      expect(payload).toMatchObject({ evidence: final, roundBinding: preparation.roundBinding,
        preparations: [preparationReference], materialFingerprint: selectedSource.materialFingerprint });
      expect(payload.prerequisites).toEqual(["module_leaf_contract", "unit_engine"].map(prerequisiteRun => {
        const prerequisite = confirmed.acceptance.evidence.find(item => item.runId === prerequisiteRun)!;
        const prior = ledger.records.find(({ id }) => id === prerequisite.id)!;
        return { runId: prerequisiteRun, recordId: prior.id, payloadHash: digest(prior.payload) };
      }));
      expect(tree(project.metaRoot)).toEqual(beforeReads);

      const verifyArchivedPayload = async (changed: LedgerPayload, error?: string, bindCommand = false) => {
        const sourceHashes = bindCommand ? { ["acceptance-command:" + runId]: digest(Planning.canonical(changed.command)) } : {};
        const { restore } = replaceArchivedPayload(project, ledger, record.id, changed, false, sourceHashes);
        try {
          const before = tree(project.metaRoot);
          const read = await Acceptance.readAcceptanceView(archivedInput);
          if (error === undefined) expect(data(read, "read equivalent empty command environment")).toEqual(historical);
          else {
            failure(read, "SOURCE_INVALID");
            if (!read.ok) expect(read.error).toContain(error);
          }
          expect(tree(project.metaRoot)).toEqual(before);
        } finally { restore(); }
      };
      const mismatchedHash = "f".repeat(64);
      await verifyArchivedPayload({ ...payload, command: { ...command, env: {} } }, undefined, true);
      await verifyArchivedPayload({ ...payload, command: { ...command, args: [...command.args, "--other-command"] } }, record.id, true);
      await verifyArchivedPayload({ ...payload, evidence: { ...final, sourceFingerprint: mismatchedHash } }, record.id);
      await verifyArchivedPayload({ ...payload, preparations: [{ ...preparationReference, payloadHash: mismatchedHash }] }, HISTORY_PREPARATION);
      const prerequisite = payload.prerequisites![0]!;
      await verifyArchivedPayload({ ...payload, prerequisites: [{ ...prerequisite, payloadHash: mismatchedHash }, ...payload.prerequisites!.slice(1)] }, prerequisite.runId);

      const confirmationFile = archivedConfirmation(project, VERSION);
      const originalConfirmation = fs.readFileSync(confirmationFile);
      try {
        replaceArchivedConfirmationEvidence(project, VERSION, failed);
        expect(failure(await Acceptance.readAcceptanceView(archivedInput), "SOURCE_INVALID").error)
          .toContain("historical confirmation differs from its saved document commit");
      } finally { fs.writeFileSync(confirmationFile, originalConfirmation); }

      const archivedFailed = ledger.records.find(({ id }) => id === failed.id)!;
      const archivedFailedPayload = decodePayload<LedgerPayload>(archivedFailed);
      const confirmedAt = final.finishedAt!;
      const laterFailureAt = confirmedAt.replace(/Z$/, "000001Z");
      const laterFailure = replaceArchivedPayload(project, ledger, failed.id,
        { ...archivedFailedPayload, evidence: { ...failed, finishedAt: laterFailureAt } }, false, {}, laterFailureAt);
      try {
        const beforeRejectedRead = tree(project.metaRoot);
        expect(failure(await Acceptance.readAcceptanceView(archivedInput), "SOURCE_INVALID").error)
          .toContain("does not select its real final record");
        expect(tree(project.metaRoot)).toEqual(beforeRejectedRead);
      } finally { laterFailure.restore(); }

      const equivalentAt = confirmedAt.replace(/Z$/, "0Z");
      const equivalent = replaceArchivedPayload(project, ledger, final.id,
        { ...payload, evidence: { ...final, finishedAt: equivalentAt } }, false, {}, equivalentAt);
      try {
        const beforeRejectedRead = tree(project.metaRoot);
        expect(failure(await Acceptance.readAcceptanceView(archivedInput), "SOURCE_INVALID").error)
          .toContain("differs from its actual final ledger result");
        expect(tree(project.metaRoot)).toEqual(beforeRejectedRead);
      } finally { equivalent.restore(); }
      expect(fs.readFileSync(confirmationFile)).toEqual(originalConfirmation);
      expect(tree(project.metaRoot)).toEqual(beforeReads);
    });
  });

  it("reads compact and legacy encodings of a merged plan after the next version opens", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const { project } = fixture;
      const { plan, publicPlan } = await configurePublic(fixture);
      const empty = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }),
        "read the empty acceptance ledger before confirmation");
      const confirmed = data(await confirmVersion({ project, version: VERSION, accepted: true }), "confirm the legacy version with actual executions");
      assertRealEvidence(confirmed.acceptance, plan);
      expect(data(await mergeVersion({ project, version: VERSION, accepted: true, confirmationToken: confirmed.confirmationToken }),
        "merge the legacy acceptance history").merged).toBe(true);
      const actual = data(await openVersion({ project, version: NEXT_VERSION }), "open the next actual version");
      expect(actual.basedOn).toBe(VERSION);
      const before = tree(project.cwd);
      const compact = data(await Acceptance.readAcceptanceView({ project, version: VERSION, mode: "historical" }), "read the compact confirmed execution");
      expect(compact).toMatchObject({ version: VERSION, mode: "historical", plan, publicPlan,
        evidence: confirmed.acceptance.evidence, check: { passed: true, issues: [] } });
      expect(tree(project.cwd)).toEqual(before);
      const savedPlan = path.join(project.metaRoot, "acceptance", VERSION, "plan.local.json");
      const heldPlan = path.join(fixture.base, "saved-acceptance-plan.json");
      fs.renameSync(savedPlan, heldPlan);
      try {
        const withoutPlanBefore = tree(project.cwd);
        const historical = { project, version: VERSION, mode: "historical" } as const;
        const withoutPlan = data(await Acceptance.readAcceptanceView(historical), "read the confirmed executions without a local plan");
        expect(withoutPlan).toMatchObject({ version: VERSION, mode: "historical", command: null, plan: null, publicPlan: null,
          scope: compact.scope, check: { passed: true, issues: [] } });
        expect(withoutPlan.evidence).toEqual(confirmed.acceptance.evidence);
        await withDamagedAcceptanceRecord(project, confirmed.acceptance.evidence[0]!.id, async () => {
          failure(await Acceptance.readAcceptanceView(historical), "SOURCE_INVALID");
        });
        expect(tree(project.cwd)).toEqual(withoutPlanBefore);
      } finally { fs.renameSync(heldPlan, savedPlan); }
      expect(tree(project.cwd)).toEqual(before);
      await installLegacyAcceptanceHistory(fixture, plan, empty);
      const legacyBefore = tree(project.cwd);
      const legacy = data(await Acceptance.readAcceptanceView({ project, version: VERSION, mode: "historical" }), "read the actual legacy expanded execution");
      expect(legacy).toEqual(compact);
      expect(tree(project.cwd)).toEqual(legacyBefore);
    });
  });


  it("resolves two compact historical reference hops and rejects damaged origins without a local plan or logs", { timeout: 600_000 }, async () => {
    await withFixture(async (fixture) => {
      const cwd = path.join(fixture.base, "copied historical project");
      const project = { cwd, docsRoot: path.join(cwd, "project-docs", "docs"), metaRoot: path.join(cwd, "project-docs", ".meta") };
      // Preserve exact acceptance bytes before the next merge archives them. The copy has no document repository.
      const copyAcceptanceLedger = (ledger: Registry.LedgerSnapshot) => {
        const directory = path.dirname(ledger.index.path);
        const source = path.join(fixture.project.cwd, directory);
        fs.cpSync(source, path.join(cwd, directory), { recursive: true });
        return path.dirname(source) + ".ref.json";
      };
      const { plan: baselinePlan } = await configurePublic(fixture);
      const { confirmation: first, records: baseline } = await mergeHistoricalFixture(fixture, baselinePlan);
      const baselineReferenceFile = copyAcceptanceLedger(baseline.ledger);
      await openHistoricalSuccessor(fixture, NEXT_VERSION, VERSION);
      const { plan } = await configurePublic(fixture, false, NEXT_VERSION);
      const { confirmation: second, records: following } = await mergeHistoricalFixture(fixture, plan, first.acceptance.evidence);
      const followingReferenceFile = copyAcceptanceLedger(following.ledger);
      await openHistoricalSuccessor(fixture, THIRD_VERSION, NEXT_VERSION);
      const thirdPlan = (await configurePublic(fixture, false, THIRD_VERSION)).plan;
      const { records: latest } = await mergeHistoricalFixture(fixture, thirdPlan, [...first.acceptance.evidence, ...second.acceptance.evidence]);
      fs.cpSync(path.dirname(fixture.project.docsRoot), path.dirname(project.docsRoot), { recursive: true,
        filter: (file) => path.basename(file) !== ".git" && file !== baselineReferenceFile && file !== followingReferenceFile,
      });
      const beforeEvents = events(fixture);
      const runId = "root_dogfood", original = baseline.payloads.get(runId)!, next = following.payloads.get(runId)!;
      expect(original.materialFingerprint).toBe(next.materialFingerprint);
      const logRef = path.join(fixture.project.metaRoot, "acceptance", VERSION, "logs", runId + ".log");
      const legacyExecution = { ...original.evidence, logRef };
      const directHistory = { project, version: NEXT_VERSION, mode: "historical" as const };
      const directView = data(await Acceptance.readAcceptanceView(directHistory), "read copied compact executions before legacy conversion");
      expect(directView.check.passed).toBe(true);
      expect(directView.evidence).toEqual(second.acceptance.evidence);
      const join = following.payloads.get(runId)!;
      expect(join.prerequisites.length).toBeGreaterThan(0);
      const wrongReference = { ...join.prerequisites[0]!, payloadHash: "0".repeat(64) };
      const { restore: restoreDirect } = replaceArchivedPayload(project, following.ledger, join.evidence.id,
        { ...join, prerequisites: [wrongReference, ...join.prerequisites.slice(1)] }, false);
      try {
        const rejected = failure(await Acceptance.readAcceptanceView(directHistory), "SOURCE_INVALID");
        expect(rejected.error).toContain("invalid prerequisite reference for " + wrongReference.runId);
      }
      finally { restoreDirect(); }
      expect(data(await Acceptance.readAcceptanceView(directHistory), "read restored compact references")).toEqual(directView);
      // Each archived confirmation comes entirely from the legacy format.
      for (const saved of [baseline, following, latest]) {
        useLegacyIndex(project, saved.ledger);
        for (const record of saved.runRecords) {
          const { schema, evidence, command, materialFingerprint } = decodePayload<LedgerPayload>(record);
          if (evidence.runId !== runId) replaceArchivedPayload(project, saved.ledger, record.id, { schema, evidence, command, materialFingerprint });
        }
      }
      const historicalLog = Buffer.from("archived console output for " + runId + "\n");
      const legacyPayload = { schema: original.schema, command: original.command, materialFingerprint: original.materialFingerprint,
        evidence: { ...legacyExecution, attempt: 1 }, logSha256: digest(historicalLog) };
      const origin = replaceArchivedPayload(project, baseline.ledger, legacyExecution.id, legacyPayload);
      replaceArchivedConfirmationEvidence(project, VERSION, legacyExecution);
      const pointer = { version: VERSION, recordId: legacyExecution.id, payloadHash: origin.payloadHash };
      const reference: HistoricalReference = { schema: "acceptance-reference/1", source: pointer, original: pointer,
        runId, target: next.evidence.target, sourceFingerprint: next.evidence.sourceFingerprint,
        materialFingerprint: original.materialFingerprint, logSha256: legacyPayload.logSha256 };
      const secondReference = replaceArchivedPayload(project, following.ledger, next.evidence.id, reference);
      const reused = { ...legacyExecution, sourceFingerprint: reference.sourceFingerprint,
        reason: "Reused from merged baseline " + VERSION + " (" + next.evidence.id + ")" };
      replaceArchivedConfirmationEvidence(project, NEXT_VERSION, reused);
      const finalRun = latest.payloads.get(runId)!;
      expect(finalRun.materialFingerprint).toBe(original.materialFingerprint);
      const thirdReference = { ...reference, source: { version: NEXT_VERSION, recordId: next.evidence.id, payloadHash: secondReference.payloadHash },
        sourceFingerprint: finalRun.evidence.sourceFingerprint };
      replaceArchivedPayload(project, latest.ledger, finalRun.evidence.id, thirdReference);
      const carried = { ...reused, sourceFingerprint: finalRun.evidence.sourceFingerprint,
        reason: "Reused from merged baseline " + NEXT_VERSION + " (" + finalRun.evidence.id + ")" };
      replaceArchivedConfirmationEvidence(project, THIRD_VERSION, carried);
      for (const [saved, replacedId] of [[baseline, legacyExecution.id], [following, next.evidence.id], [latest, finalRun.evidence.id]] as const) {
        const archived = data(await Registry.readRecords({ project, version: saved.ledger.version, kind: "acceptance" }), "read physical historical fixtures");
        expect(archived.records).toHaveLength(saved.runRecords.length);
        for (const record of archived.records) {
          const originalRecord = saved.ledger.records.find(({ id }) => id === record.id)!;
          expect(record.manifest.sources).toEqual(originalRecord.manifest.sources.filter(({ id }) => !id.startsWith(ROUND_SOURCE_PREFIX)));
          if (record.id !== replacedId) {
            const { schema, evidence, command, materialFingerprint } = decodePayload<LedgerPayload>(originalRecord);
            expect(decodePayload<LedgerPayload>(record)).toEqual({ schema, evidence, command, materialFingerprint });
          }
        }
      }
      expect(fs.existsSync(logRef)).toBe(false);
      expect(fs.existsSync(path.join(project.metaRoot, "acceptance", VERSION, "logs"))).toBe(false);
      const originalLocalPlan = path.join(project.metaRoot, "acceptance", VERSION, "plan.local.json");
      fs.unlinkSync(originalLocalPlan);
      const history = { project, version: NEXT_VERSION, mode: "historical" as const };
      const copied = tree(cwd);
      const originalLogs = path.dirname(logRef);
      expect(fs.existsSync(originalLogs)).toBe(false);
      fs.mkdirSync(originalLogs);
      fs.writeFileSync(logRef, historicalLog);
      let withLog: Acceptance.AcceptanceView;
      try {
        withLog = data(await Acceptance.readAcceptanceView(history), "read the reference when the original console log still exists");
        expect(fs.readFileSync(logRef)).toEqual(historicalLog);
        expect(tree(cwd)).toEqual(copied);
      } finally {
        fs.unlinkSync(logRef);
        fs.rmdirSync(originalLogs);
      }
      const shownOriginal = data(await Acceptance.readAcceptanceView({ ...history, version: VERSION }), "old execution without its original log");
      expect(shownOriginal).toMatchObject({ plan: null, publicPlan: null, check: { passed: true, issues: [] } });
      expect(shownOriginal.evidence.find((entry) => entry.runId === runId)).toEqual(legacyExecution);
      const shown = data(await Acceptance.readAcceptanceView(history), "legacy reference in a different worktree");
      expect(shown).toEqual(withLog);
      expect(shown.check.passed).toBe(true);
      expect(shown.evidence.find((entry) => entry.runId === runId)).toMatchObject({ ...legacyExecution,
        sourceFingerprint: reference.sourceFingerprint, reason: expect.stringContaining(VERSION) });
      const carriedView = data(await Acceptance.readAcceptanceView({ ...history, version: THIRD_VERSION }), "resolve two historical hops to the original execution");
      expect(carriedView.check.passed).toBe(true);
      expect(carriedView.evidence.find((entry) => entry.runId === runId)).toEqual(carried);
      const carriedRecords = data(await Acceptance.readAcceptanceRecords({ project, version: THIRD_VERSION }), "read the twice-inherited physical reference");
      expect(carriedRecords.inherited).toHaveLength(1);
      expect(carriedRecords.inherited?.[0]).toMatchObject({ evidence: carried,
        reference: { id: finalRun.evidence.id, version: THIRD_VERSION },
        original: { id: legacyExecution.id, version: VERSION, payloadHash: pointer.payloadHash },
      });
      expect(decodePayload<HistoricalReference>(carriedRecords.inherited![0]!.reference)).toEqual(thirdReference);
      const records = data(await Acceptance.readAcceptanceRecords({ project, version: NEXT_VERSION }), "resolve the physical legacy reference");
      expect(records.inherited).toHaveLength(1);
      const resolved = records.inherited![0]!;
      expect(resolved.reference.id).toBe(next.evidence.id);
      expect(resolved.original).toMatchObject({ id: legacyExecution.id, version: VERSION, payloadHash: pointer.payloadHash });
      expect(decodePayload<LedgerPayload>(resolved.original)).toEqual(legacyPayload);
      const referenceText = Buffer.from(resolved.reference.payload).toString("utf8");
      expect(JSON.parse(referenceText)).toEqual(reference);
      expect(referenceText).not.toContain(logRef);
      expect(resolved.reference.payload.byteLength).toBeLessThan(resolved.original.payload.byteLength);
      const proposal = data(Acceptance.proposeAcceptanceInvalidation({ records, affected: [reused.target], reason: "Invalidate copied historical reference" }), "map projected identity to the physical reference");
      expect(proposal.evidenceIds).toContain(resolved.reference.id);
      expect(proposal.evidenceIds).not.toContain(resolved.original.id);
      expect(tree(cwd)).toEqual(copied);

      const originalFile = archivedRecordFile(project, baseline.ledger, legacyExecution.id);
      await withDamagedAcceptanceRecord(project, legacyExecution.id, async () => {
        const rejected = failure(await Acceptance.readAcceptanceView({ ...history, version: THIRD_VERSION }), "SOURCE_INVALID");
        expect(rejected.details?.issues.some(({ file, message }) =>
          file?.endsWith(path.basename(originalFile)) || message.includes(path.basename(originalFile)))).toBe(true);
      });
      const firstFinal = archivedConfirmation(project, VERSION), finalBytes = fs.readFileSync(firstFinal);
      try {
        fs.unlinkSync(firstFinal);
        failure(await Acceptance.readAcceptanceView(history), "SOURCE_MISSING");
      } finally { fs.writeFileSync(firstFinal, finalBytes); }
      const wrongHash = "0".repeat(64);
      const corruptHop = replaceArchivedPayload(project, latest.ledger, finalRun.evidence.id,
        { ...thirdReference, source: { ...thirdReference.source, payloadHash: wrongHash } });
      try {
        const rejected = failure(await Acceptance.readAcceptanceView({ ...history, version: THIRD_VERSION }), "SOURCE_INVALID");
        expect(rejected.error).toContain("baseline's current final result");
      } finally { corruptHop.restore(); }

      for (const [corrupt, diagnostic] of [
        [{ ...reference, source: { ...reference.source, version: NEXT_VERSION } }, "direct basedOn version"],
        [{ ...reference, original: { ...reference.original, payloadHash: wrongHash } }, "actual final execution"],
        [{ ...reference, original: { ...reference.original, recordId: "missing-original-record" } }, "actual final execution"],
        [{ ...reference, logSha256: wrongHash }, "actual final execution"],
        [{ ...reference, materialFingerprint: wrongHash }, "complete source comparison"],
        [{ ...reference, evidence: reused }, next.evidence.id],
      ] as const) {
        const middle = replaceArchivedPayload(project, following.ledger, next.evidence.id, corrupt);
        // Bind the final hop to the faulty payload so resolution reaches the intended historical check.
        const last = replaceArchivedPayload(project, latest.ledger, finalRun.evidence.id,
          { ...thirdReference, source: { ...thirdReference.source, payloadHash: middle.payloadHash } });
        try {
          const rejected = failure(await Acceptance.readAcceptanceView({ ...history, version: THIRD_VERSION }), "SOURCE_INVALID");
          expect(rejected.error).toContain(diagnostic);
        } finally {
          last.restore();
          middle.restore();
        }
      }
      const metadata = path.join(project.metaRoot, "versions", NEXT_VERSION + ".yaml"), metadataBytes = fs.readFileSync(metadata);
      expect(metadataBytes.toString("utf8")).toContain("based_on: " + VERSION);
      const { restore } = replaceArchivedPayload(project, following.ledger, next.evidence.id, { ...reference,
        source: { version: NEXT_VERSION, recordId: next.evidence.id, payloadHash: "0".repeat(64) } });
      try {
        fs.writeFileSync(metadata, metadataBytes.toString("utf8").replace("based_on: " + VERSION, "based_on: " + NEXT_VERSION));
        failure(await Acceptance.readAcceptanceView(history), "SOURCE_INVALID");
      } finally { restore(); fs.writeFileSync(metadata, metadataBytes); }
      expect(data(await Acceptance.readAcceptanceView(history), "historical query after restoring the fault fixtures")).toEqual(shown);
      expect(tree(cwd)).toEqual(copied);

      for (const version of [NEXT_VERSION, THIRD_VERSION]) {
        fs.unlinkSync(path.join(project.metaRoot, "acceptance", version, "plan.local.json"));
      }
      const withoutPlans = tree(cwd);
      for (const [version, prior] of [[NEXT_VERSION, shown], [THIRD_VERSION, carriedView]] as const) {
        const view = data(await Acceptance.readAcceptanceView({ ...history, version }), "read inherited evidence without a local plan");
        expect(view).toMatchObject({ plan: null, publicPlan: null, evidence: prior.evidence, check: { passed: true, issues: [] } });
      }
      expect(tree(cwd)).toEqual(withoutPlans);
      expect(events({ project })).toEqual([]); expect(events(fixture)).toEqual(beforeEvents);
    });
  });

  it("current facts keep saved and current plans distinct, match independent owners and retain real latest failures and cross-call source staleness", { timeout: 300_000 }, async () => {
    await withFixture(async (fixture) => {
      const empty = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }), "actual current facts before plan configuration");
      expect(empty).toMatchObject({ version: VERSION, currentPlan: null, configuration: { command: null, plan: null, check: { passed: false } }, records: { check: { passed: false } } });
      expect(empty.records).toEqual(data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "independent null-plan records"));
      expect(empty.configuration).toEqual(data(await Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "independent null-plan configuration"));
      const { plan } = await configurePublic(fixture, true);
      const first = await run(fixture, plan); assertRealEvidence(first, plan);
      const savedFile = path.join(fixture.project.metaRoot, "acceptance", VERSION, "plan.local.json"), savedBytes = fs.readFileSync(savedFile);
      const before = tree(fixture.base), counter = events(fixture);
      const facts = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }), "actual complete stable current facts");
      const observed = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION,
        observed: { snapshot: facts.snapshot, generation: facts.generation } }), "reuse the real same-invocation snapshot and generation");
      expect(observed).toEqual(facts);
      const observedSnapshot = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION,
        observed: { snapshot: facts.snapshot } }), "derive generation from the same real observed snapshot");
      expect(observedSnapshot).toEqual(facts);
      failure(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION,
        observed: { snapshot: { ...facts.snapshot, project: { ...fixture.project, cwd: fixture.base } }, generation: facts.generation } }), "SOURCE_INVALID");
      failure(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION,
        observed: { snapshot: facts.snapshot, generation: { ...facts.generation, ledger: { ...facts.generation.ledger, version: NEXT_VERSION } } } }), "SOURCE_INVALID");
      expect(facts!.snapshot).toEqual(data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: VERSION } }), "independent semantic snapshot").semantic);
      expect(facts!.generation).toEqual(data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: VERSION }, mode: "current" }), "independent current generation"));
      expect(facts!.configuration).toEqual(data(await Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "independent saved configuration"));
      expect(facts!.records).toEqual(data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "independent complete current records"));
      const sources = data(await Acceptance.readAcceptanceSources({ project: fixture.project, version: VERSION, configuredRuns: plan.runs }), "independent complete current execution sources");
      const current = data(Acceptance.planAcceptance({ version: VERSION, snapshot: facts!.snapshot, generation: facts!.generation,
        existing: facts!.records.evidence, configuredRuns: plan.runs, affected: [], sources }), "independent current pure plan");
      expect(facts!.currentPlan).toEqual(current);
      expect(facts!.configuration.plan).toEqual(JSON.parse(savedBytes.toString("utf8")).plan);
      expect(facts!.configuration.plan?.reusableEvidenceIds).toEqual([]);
      expect(facts!.currentPlan?.reusableEvidenceIds.sort()).toEqual(first.evidence.map((item) => item.id).sort());
      expect(facts!.currentPlan?.fingerprint).toBe(plan.fingerprint); expect(facts!.records.check.passed).toBe(true);
      expect(tree(fixture.base)).toEqual(before); expect(events(fixture)).toEqual(counter);
      const originalPayloads = facts!.records.ledger.records.map((record) => [record.id, digest(record.payload)]);
      facts!.records.evidence[0]!.status = "failed"; facts!.currentPlan!.reusableEvidenceIds.length = 0;
      const fresh = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }), "caller cannot poison another facts invocation");
      expect(fresh.records.check.passed).toBe(true); expect(fresh.currentPlan!.reusableEvidenceIds).toHaveLength(plan.runs.length);
      expect(fresh.records.ledger.records.map((record) => [record.id, digest(record.payload)])).toEqual(originalPayloads);

      fs.writeFileSync(path.join(fixture.project.cwd, "fail-root_dogfood"), "fail the second actual run\n");
      const second = await run(fixture, plan); expect(second.passed).toBe(false);
      const failed = second.evidence.find((item) => item.runId === "root_dogfood")!;
      const latest = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }), "actual latest failed facts");
      expect(latest.records.check.passed).toBe(false);
      expect(latest.records.evidence.find((item) => item.id === failed.id)).toMatchObject({ status: "failed", exitCode: 7 });
      expect(latest.currentPlan!.reusableEvidenceIds).not.toContain(first.evidence.find((item) => item.runId === "root_dogfood")!.id);
      const managed = path.join(fixture.project.cwd, fixture.modules[0]!.artifact), managedBytes = fs.readFileSync(managed);
      try {
        fs.appendFileSync(managed, "\n// changed managed test bytes between commands\n");
        const stale = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }), "current facts after the test artifact changed");
        const previous = second.evidence.find((item) => item.runId === "root_system_contract")!;
        expect(stale.records.check.passed).toBe(false);
        expect(stale.records.evidence.find((item) => item.id === previous.id)).toMatchObject({ status: "stale", sourceFingerprint: previous.sourceFingerprint });
        expect(stale.currentPlan!.reusableEvidenceIds).not.toContain(previous.id);
        expect(stale.configuration.plan).toEqual(plan);
        expect(stale.currentPlan!.fingerprint).not.toBe(plan.fingerprint);
      } finally { fs.writeFileSync(managed, managedBytes); }
      expect(fs.readFileSync(savedFile)).toEqual(savedBytes);
    });
  });

  it("shows exact graph run identities before configuration and never treats no command as passed", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const before = tree(path.join(fixture.project.cwd, "project-docs"));
      const shown = data(await Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "unconfigured show");
      expect(shown.command).toBeNull(); expect(shown.plan).toBeNull(); expect(shown.check.passed).toBe(false);
      expect(shown.scope.targets.flatMap((target) => target.requiredRuns.map((run) => run.id)).sort()).toEqual(["quality_root", "root_dogfood", "root_system_contract", "unit_engine"]);
      const rootRuns = shown.scope.targets.find((target) => target.id === fixture.modules[0]!.test)!.requiredRuns;
      expect(rootRuns.map((run) => run.scenario)).toEqual([`${fixture.modules[0]!.testRoot}:TEST`, `${fixture.modules[0]!.testRoot}:TEST`]);
      expect(new Set(rootRuns.map((run) => run.id)).size).toBe(2);
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "unconfigured records");
      expect(records.evidence).toEqual([]); expect(records.check.passed).toBe(false); expect(events(fixture)).toEqual([]);
      failure(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "ACCEPTANCE_PLAN_REQUIRED");
      expect(tree(path.join(fixture.project.cwd, "project-docs"))).toEqual(before);
      const commandOnly = data(await Acceptance.configureAcceptance({ project: fixture.project, command: "explicit default without per-run commands" }), "configure only the default command");
      expect(commandOnly.plan).toBeNull(); expect(commandOnly.check.passed).toBe(false);
      expect(commandOnly.scope.targets.flatMap((target) => target.requiredRuns)).toHaveLength(4); expect(events(fixture)).toEqual([]);
    });
  });

  it("checks every same-TEST run, immutable fingerprints and real-record identity independently", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const outcome = await run(fixture, plan); assertRealEvidence(outcome, plan);
      const passed = data(Acceptance.verifyAcceptance({ plan, evidence: outcome.evidence, currentFingerprint: plan.fingerprint }), "real evidence verification");
      expect(passed.passed).toBe(true);
      const missing = outcome.evidence.filter((entry) => entry.runId !== "root_system_contract");
      expect(data(Acceptance.verifyAcceptance({ plan, evidence: missing, currentFingerprint: plan.fingerprint }), "missing root scene").passed).toBe(false);
      for (const status of ["failed", "not-run", "skipped", "stale"] as const) {
        const negative = outcome.evidence.map((entry) => entry.runId === "root_system_contract" ? { ...entry, status, reason: `negative ${status} input`,
          ...(status === "not-run" ? { startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null } : {}) } : entry);
        expect(data(Acceptance.verifyAcceptance({ plan, evidence: negative, currentFingerprint: plan.fingerprint }), `${status} root scene`).passed).toBe(false);
      }
      const first = outcome.evidence[0]!;
      failure(Acceptance.verifyAcceptance({ plan, evidence: [...outcome.evidence, first], currentFingerprint: plan.fingerprint }), "SOURCE_INVALID");
      const swapped = outcome.evidence.map((entry) => entry.runId === "root_dogfood" ? { ...entry, runId: "root_system_contract" } : entry.runId === "root_system_contract" ? { ...entry, runId: "root_dogfood" } : entry);
      expect(data(Acceptance.verifyAcceptance({ plan, evidence: swapped, currentFingerprint: plan.fingerprint }), "swapped source bindings").passed).toBe(false);
      failure(Acceptance.verifyAcceptance({ plan, evidence: outcome.evidence, currentFingerprint: "f".repeat(64) }), "STALE_INPUT");
      const after = data(Acceptance.planAcceptance(await planInput(fixture)), "plan after actual results");
      expect(after.fingerprint).toBe(plan.fingerprint); expect(after.reusableEvidenceIds.sort()).toEqual(outcome.evidence.map((entry) => entry.id).sort());
      expect(data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION, targets: [] }), "empty target selection").evidence).toEqual([]);
    });
  });

  it("keeps one shared session per TEST while recording selections, prerequisites, exits, retries and missing results", { timeout: 240_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const rootRuns = ["root_dogfood", "root_system_contract", "root_missing"] as const;
      const fixture = await makeIndexedFixture(sandbox, false, false, true, [...rootRuns]);
      const { project } = fixture;
      const configuration = data(await Acceptance.readAcceptanceConfiguration({ project }), "read the shared session acceptance configuration");
      if (configuration.plan === null) throw new Error("The shared session plan was not derived");
      const plan = configuration.plan;
      const root = fixture.modules[0]!;
      const rootTarget = plan.targets.find((target) => target.id === root.test);
      expect(rootTarget?.requiredRuns.map(({ id }) => id).sort()).toEqual([...rootRuns].sort());
      const plannedSelections = new Map(rootTarget?.requiredRuns.map(({ id, execution }) => [id, execution?.select]));
      for (const run of rootRuns) expect(plannedSelections.get(run)).toEqual({ group: "session-" + run });
      const wireFile = path.join(project.cwd, "session-wire.jsonl");
      const wire = () => fs.existsSync(wireFile)
        ? readTrace<{ type: string; id?: string; pid: number; file: string; select?: unknown }>(wireFile) : [];
      const rootRequests = () => wire().filter((entry) => entry.type === "run" && rootRuns.includes(entry.id as typeof rootRuns[number]));
      const rootEvents = () => events(fixture).filter((entry) => rootRuns.includes(entry.runId as typeof rootRuns[number]));
      const execute = async () => data(await Acceptance.executeAcceptance({ project, plan, purpose: "acceptance.run" }),
        "execute the shared session acceptance");
      const first = await execute();
      expect(first).toMatchObject({ ran: true, passed: true, exitCode: 0 });
      const firstRequests = rootRequests();
      expect(firstRequests.map(({ id }) => id)).toEqual([...rootRuns]);
      expect(firstRequests.map(({ select }) => select)).toEqual(rootRuns.map((run) => ({ group: "session-" + run })));
      expect(new Set(firstRequests.map(({ pid }) => pid)).size).toBe(1);
      expect(wire().filter(({ type, file }) => type === "open" && file === root.artifact)).toHaveLength(1);
      const firstEvents = rootEvents();
      expect(firstEvents.map(({ runId }) => runId)).toEqual([...rootRuns]);
      expect(new Set(firstEvents.map(({ pid }) => pid)).size).toBe(1);

      writeFile(project.cwd, "fail-" + rootRuns[1], "fail the second selected item\n");
      const second = await execute();
      const secondByRun = new Map(second.evidence.map((entry) => [entry.runId, entry]));
      expect(second.passed).toBe(false);
      expect(secondByRun.get(rootRuns[0])).toMatchObject({ status: "passed", exitCode: 0 });
      expect(secondByRun.get(rootRuns[1])).toMatchObject({ status: "failed", exitCode: 23, signal: null });
      expect(secondByRun.get(rootRuns[2])).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null,
        exitCode: null, signal: null, reason: expect.stringMatching(/prerequisite/i) });
      const secondRequests = rootRequests().slice(firstRequests.length);
      expect(secondRequests.map(({ id }) => id)).toEqual(rootRuns.slice(0, 2));
      expect(secondRequests.map(({ select }) => select)).toEqual(rootRuns.slice(0, 2).map((run) => ({ group: "session-" + run })));
      expect(new Set(secondRequests.map(({ pid }) => pid)).size).toBe(1);
      expect(rootEvents().slice(firstEvents.length).map(({ runId }) => runId)).toEqual(rootRuns.slice(0, 2));
      const secondRecords = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "read blocked shared session records");
      const blockedRecord = secondRecords.records.find(({ id }) => id === secondByRun.get(rootRuns[2])!.id)!;
      expect(decodePayload<LedgerPayload>(blockedRecord).prerequisites?.map(({ runId }) => runId))
        .toEqual(plan.after.find((entry) => entry.run === rootRuns[2])!.prerequisites);

      fs.unlinkSync(path.join(project.cwd, "fail-" + rootRuns[1]));
      const third = await execute();
      const thirdByRun = new Map(third.evidence.map((entry) => [entry.runId, entry]));
      expect(third).toMatchObject({ ran: true, passed: true, exitCode: 0 });
      expect(thirdByRun.get(rootRuns[0])).toEqual(secondByRun.get(rootRuns[0]));
      expect(thirdByRun.get(rootRuns[1])).toMatchObject({ status: "passed", exitCode: 0 });
      expect(thirdByRun.get(rootRuns[1])!.id).not.toBe(secondByRun.get(rootRuns[1])!.id);
      expect(thirdByRun.get(rootRuns[2])).toMatchObject({ status: "passed", exitCode: 0 });
      const thirdRequests = rootRequests().slice(firstRequests.length + secondRequests.length);
      expect(thirdRequests.map(({ id }) => id)).toEqual(rootRuns.slice(1));
      expect(thirdRequests.map(({ select }) => select)).toEqual(rootRuns.slice(1).map((run) => ({ group: "session-" + run })));
      expect(new Set(thirdRequests.map(({ pid }) => pid)).size).toBe(1);
      expect(rootEvents().slice(firstEvents.length + rootRuns.length - 1).map(({ runId }) => runId)).toEqual(rootRuns.slice(1));

      writeFile(project.cwd, "omit-" + rootRuns[1], "omit the selected result\n");
      const fourth = await execute();
      const fourthByRun = new Map(fourth.evidence.map((entry) => [entry.runId, entry]));
      expect(fourth.passed).toBe(false);
      expect(fourthByRun.get(rootRuns[1])).toMatchObject({ status: "failed", startedAt: expect.any(String),
        finishedAt: expect.any(String), exitCode: null, signal: null, reason: expect.stringMatching(/without a complete item report/i) });
      expect(fourthByRun.get(rootRuns[2])).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null,
        exitCode: null, signal: null, reason: expect.stringMatching(/prerequisite/i) });
      const fourthRequests = rootRequests().slice(firstRequests.length + secondRequests.length + thirdRequests.length);
      expect(fourthRequests.map(({ id }) => id)).toEqual(rootRuns.slice(0, 2));
      expect(fourthRequests.map(({ select }) => select)).toEqual(rootRuns.slice(0, 2).map((run) => ({ group: "session-" + run })));
      expect(new Set(fourthRequests.map(({ pid }) => pid)).size).toBe(1);
      const history = data(await Acceptance.readAcceptanceRecords({ project, version: VERSION }), "retain shared session history");
      expect(history.evidence.some(({ id }) => id === first.evidence.find(({ runId }) => runId === rootRuns[1])!.id)).toBe(true);
      expect(history.evidence.some(({ id }) => id === thirdByRun.get(rootRuns[2])!.id)).toBe(true);
    });
  });

  it("retains the latest failed result and never revives its older passed record", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture, { root_dogfood: { mode: "controlled" } });
      const first = await run(fixture, plan); assertRealEvidence(first, plan);
      const old = first.evidence.find((entry) => entry.runId === "root_dogfood")!;
      fs.writeFileSync(path.join(fixture.project.cwd, "fail-root_dogfood"), "actual runtime failure request\n");
      const second = await run(fixture, plan); expect(second.passed).toBe(false); expect(second.exitCode).toBe(7);
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "append-only ordinary results");
      expect(records.evidence).toHaveLength(8); expect(records.check.passed).toBe(false);
      const results = records.evidence.filter((entry) => entry.runId === "root_dogfood");
      expect(results).toHaveLength(2); expect(new Set(results.map((entry) => entry.id)).size).toBe(2);
      expect(results.find((entry) => entry.id !== old.id)).toMatchObject({ status: "failed", exitCode: 7 });
      expect(records.evidence.find((entry) => entry.id === old.id)?.status).toBe("passed");
      const planned = data(Acceptance.planAcceptance(await planInput(fixture, { root_dogfood: { mode: "controlled" } })), "replan same actual sources");
      expect(planned.fingerprint).toBe(plan.fingerprint); expect(planned.reusableEvidenceIds).not.toContain(old.id);

      const latestFailure = second.evidence.find((entry) => entry.runId === old.runId)!;
      expect(latestFailure.id > old.id).toBe(true);
      const secondAfterExecutions = nextExecutionSecond(records.ledger);
      const laterPass = { ...old, finishedAt: secondAfterExecutions + ".1Z" };
      const earlierFailure = { ...latestFailure, finishedAt: secondAfterExecutions + "Z" };
      const otherRuns = first.evidence.filter(({ runId }) => runId !== old.runId);
      const verify = (evidence: Acceptance.Evidence[]) => data(Acceptance.verifyAcceptance({
        plan, evidence: [...otherRuns, ...evidence], currentFingerprint: plan.fingerprint,
      }), "verify standalone historical execution order");
      expect(verify([earlierFailure, laterPass]).passed).toBe(false);
      const earlierAttempt = { ...latestFailure, finishedAt: laterPass.finishedAt, attempt: 1 };
      const laterAttempt = { ...old, finishedAt: earlierFailure.finishedAt, attempt: 2 };
      expect(verify([laterAttempt, earlierAttempt]).passed).toBe(true);
    });
  });

  it("returns a pure exact invalidation proposal and rejects corrupted owner JSON without repair", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const outcome = await run(fixture, plan); assertRealEvidence(outcome, plan);
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "actual invalidation records");
      const before = tree(path.join(fixture.project.cwd, "project-docs")); const rootTest = fixture.modules[0]!.test;
      const proposal = data(Acceptance.proposeAcceptanceInvalidation({ records, affected: [rootTest], reason: "Review actual root inputs" }), "pure invalidation");
      expect(proposal.evidenceIds.sort()).toEqual(outcome.evidence.filter((entry) => entry.target === rootTest).map((entry) => entry.id).sort());
      expect(proposal.writes.changes.length).toBeGreaterThan(0); expect(tree(path.join(fixture.project.cwd, "project-docs"))).toEqual(before);
      const savedPath = path.join(fixture.project.metaRoot, "acceptance", VERSION, "plan.local.json"); const saved = fs.readFileSync(savedPath, "utf8");
      fs.writeFileSync(savedPath, saved.replace("{", '{"schema":"duplicate-invalid",'));
      const corrupted = tree(path.join(fixture.project.cwd, "project-docs"));
      failure(await Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "SOURCE_INVALID");
      expect(tree(path.join(fixture.project.cwd, "project-docs"))).toEqual(corrupted);
    });
  });
});
