// [TDD]-acceptance_engine:TEST — process scheduling and actual runner outcome classification.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createHash, randomUUID } from "node:crypto";
import * as childProcess from "node:child_process";

import fs from "node:fs";

import os from "node:os";

import path from "node:path";

import { createRequire, syncBuiltinESMExports } from "node:module";

import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { executeOperation } from "../src/api/operations.js";

import type { VersionConfirmResult } from "../src/api/types.js";

import * as Acceptance from "../src/evidence/acceptance.js";

import * as Registry from "../src/evidence/registry.js";

import * as VersionOwner from "../src/versioning/version-manager.js";

import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";

import type { Snapshot as ConfigurationSnapshot } from "../src/foundation/config-types.js";
import type * as Protocol from "../src/protocol/types.js";

import { encodeIndexedGraph, type Specs } from "../src/doc-model/schemas.js";

import { initializeProject } from "../src/init/init-manager.js";

import { readMutationSnapshot } from "../src/specgraph/snapshot.js";

import { applyLayerDecision, confirmLayer, reopenLayer, reviewLayer, type Discussion } from "../src/new-model/model-manager.js";

import { openVersion } from "../src/versioning/version-manager.js";

import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";

import { readGenerationRecords } from "../src/orchestration/generation-receipts.js";

import {
  createLifecycleWorkspace, directModuleCoverage, git, graph, managedRunnerCommand, node, readTrace, sessionTestProgram, writeFile,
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

const PEER_ROOT = "[TDD]-acceptance_fixture_peer";
const PEER_TEST = `${PEER_ROOT}:TEST`;
const PEER_FILE = `tdd/${PEER_ROOT}.md`;
const PEER_ARTIFACT = "src/peer-engine.cjs";
const PEER_TEST_ARTIFACT = "tests/peer-engine.unit.test.cjs";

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

interface Fixture extends Sandbox { modules: Module[]; baseline: Specs.MutationSnapshot; }

interface Event { runId: string; pid: number; nonce: string; cwd: string; marker: string | null; startedAt?: number; testFile?: string; }

interface ChildFinish { runId: string; nonce: string; releasedAt?: number; finishedAt: number; }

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

interface FixtureGraphRunner {
  configuration: NonNullable<ConfigurationSnapshot["testRunner"]>;
  executionsByRun: Readonly<Record<string, NonNullable<Specs.TestCoverage["requiredRuns"][number]["execution"]>>>;
  programsByOwner?: Readonly<Record<string, string>>;
  interleavedUnits?: { primary: string[]; peer: string[] };
}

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
  writeFile(sandbox.project.cwd, ".gitignore", "project-docs/\n");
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
const scheduled = process.argv.includes('--schedule-control');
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
if (scheduled) event.startedAt = Date.now();
fs.appendFileSync(path.join(process.cwd(), 'run-events.jsonl'), JSON.stringify(event) + '\n');
if (scheduled) {
  const control = fs.readFileSync(path.join(process.cwd(), 'schedule-control'), 'utf8');
  const ready = path.join(control, runId + '.ready');
  const release = path.join(control, event.nonce + '.release');
  fs.writeFileSync(ready + '.tmp', JSON.stringify(event));
  fs.renameSync(ready + '.tmp', ready);
  while (!fs.existsSync(release) && !fs.existsSync(path.join(control, 'release-all'))) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const releasedAt = Date.now();
  process.once('exit', () => {
    const finished = { runId, nonce: event.nonce, releasedAt, finishedAt: Date.now() };
    fs.appendFileSync(path.join(process.cwd(), 'run-finishes.jsonl'), JSON.stringify(finished) + '\n');
    fs.writeFileSync(path.join(control, event.nonce + '.finished'), '');
  });
  if (fs.existsSync(path.join(control, event.nonce + '.fail'))) {
    behavior.mode = 'exit';
    behavior.exitCode = 7;
  }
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

async function openFixtureDesign(sandbox: Sandbox, depth: 1 | 3, rootRuns: string[], format: FixtureGraph,
  graphRunner?: FixtureGraphRunner): Promise<Fixture> {
  const baseline = await initialize(sandbox, format);
  if (graphRunner !== undefined) {
    const configurationFile = path.join(sandbox.project.metaRoot, "config.yaml");
    fs.appendFileSync(configurationFile, "\nacceptance_runner: " + JSON.stringify(graphRunner.configuration) + "\n");
  }
  const moduleCoverage = (owner: Module, childTests: string[] = []): Specs.TestCoverage => {
    const coverage = directModuleCoverage(owner, childTests);
    if (graphRunner !== undefined) {
      coverage.requiredRuns = coverage.requiredRuns.map((run) => ({ ...run,
        execution: graphRunner.executionsByRun[run.id] ?? { select: "file" },
      }));
    }
    return coverage;
  };
  const modules = moduleDefinitions(depth, rootRuns);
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
      change.testCoverage.set.push(moduleCoverage(current));
      if (parent !== undefined) change.testCoverage.set.push(moduleCoverage(parent, [current.test]));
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

async function makeDirectFixture(sandbox: Sandbox, moduleRuns: string[], graphRunner?: FixtureGraphRunner): Promise<Fixture> {
  const fixture = await openFixtureDesign(sandbox, 1, moduleRuns, "ait-specgraph/2", graphRunner);
  const root = fixture.modules[0]!;
  const unitArtifact = "tests/engine.unit.test.cjs";
  const tddScope = { kind: "tdd", file: IMPL_FILE, parent: root.responsibility } as const;
  const change = graph();
  change.nodes.set.push(node(IMPL_ROOT, IMPL_FILE, "tdd", null, "root"), node(IMPL_TEST, IMPL_FILE, "tdd", IMPL_ROOT, "test"));
  change.add.push({ src: root.responsibility, dst: IMPL_ROOT, rel: "details" });
  change.artifactBindings.set.push({ owner: IMPL_ROOT, target: IMPL_ARTIFACT }, { owner: IMPL_TEST, target: unitArtifact });
  const version = { kind: "version", id: VERSION } as const;
  const admittedDesign = data(await readMutationSnapshot({ project: fixture.project, version }), "read admitted FSD coverage");
  const moduleCoverage = admittedDesign.semantic.testCoverage.find(({ test }) => test === root.test);
  if (moduleCoverage === undefined) throw new Error("The admitted FSD has no module TEST coverage");
  const primaryIds = graphRunner?.interleavedUnits?.primary ?? ["unit_engine"];
  const peerIds = graphRunner?.interleavedUnits?.peer;
  const unitCoverage = (test: string, owner: string, ids: string[], peerDeclared: boolean): Specs.TestCoverage => ({
    test, kind: "unit", subjects: [owner], testTdds: [], childTests: [], unitTargets: [],
    requiredRuns: ids.map((id) => {
      if (graphRunner === undefined) return { id, scenario: null };
      const execution = graphRunner.executionsByRun[id] ?? { select: "file" };
      const after = execution.after?.filter(({ test }) => peerDeclared || test !== PEER_TEST);
      return { id, scenario: null, execution: { ...execution, ...(after === undefined ? {} : { after }) } };
    }),
  });
  const moduleWithUnits = { ...moduleCoverage, unitTargets: [...moduleCoverage.unitTargets, IMPL_TEST] };
  change.testCoverage.set.push(unitCoverage(IMPL_TEST, IMPL_ROOT, primaryIds, false), moduleWithUnits);
  await apply(fixture, "tdd", tddScope, { graph: change, decisions: [
    add(IMPL_ROOT, IMPL_FILE, tddChunk(IMPL_ROOT, IMPL_ARTIFACT, "普通制品完整设计"), null),
    add(IMPL_TEST, IMPL_FILE, tddChunk(IMPL_TEST, unitArtifact, "TEST 文件级单元验证"), IMPL_ROOT),
  ] });

  const peerScope = { kind: "tdd", file: PEER_FILE, parent: root.responsibility } as const;
  if (peerIds !== undefined) {
    const peer = graph();
    peer.nodes.set.push(node(PEER_ROOT, PEER_FILE, "tdd", null, "root"), node(PEER_TEST, PEER_FILE, "tdd", PEER_ROOT, "test"));
    peer.add.push({ src: root.responsibility, dst: PEER_ROOT, rel: "details" });
    peer.artifactBindings.set.push({ owner: PEER_ROOT, target: PEER_ARTIFACT }, { owner: PEER_TEST, target: PEER_TEST_ARTIFACT });
    peer.testCoverage.set.push(unitCoverage(PEER_TEST, PEER_ROOT, peerIds, true),
      { ...moduleWithUnits, unitTargets: [...moduleWithUnits.unitTargets, PEER_TEST] });
    await apply(fixture, "tdd", peerScope, { graph: peer, decisions: [
      add(PEER_ROOT, PEER_FILE, tddChunk(PEER_ROOT, PEER_ARTIFACT, "同模块第二普通制品设计"), null),
      add(PEER_TEST, PEER_FILE, tddChunk(PEER_TEST, PEER_TEST_ARTIFACT, "TEST 第二文件级单元验证"), PEER_ROOT),
    ] });
    const interleaving = graph();
    interleaving.testCoverage.set.push(unitCoverage(IMPL_TEST, IMPL_ROOT, primaryIds, true));
    await apply(fixture, "tdd", tddScope, { graph: interleaving, decisions: [] });
  }

  // Reconfirm the module against the file unit TESTs that now precede it.
  data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "reopen FSD for direct unit coverage");
  const retainedDesign = { graph: graph(), decisions: [] };
  await apply(fixture, "fsd", { kind: "fsd", file: root.file, parent: "[PRD]-acceptance_fixture" }, retainedDesign);
  const current = data(await readMutationSnapshot({ project: fixture.project, version }), "current direct TEST design").semantic;
  expect(current.graphSchema).toBe("ait-specgraph/2");
  const reviews = data(await readInterfaceReviewRecords({ project: fixture.project, version: VERSION }), "direct interface review records");
  const review = data(buildInterfaceReviewContext({ snapshot: current, existing: reviews.records }), "direct interface review context");
  expect(data(await confirmLayer({ project: fixture.project, layer: "fsd", review: reviewSubmission(review) }), "confirm direct FSD").phase).toBe("fsd-confirm");
  await apply(fixture, "tdd", tddScope, retainedDesign);
  if (peerIds !== undefined) await apply(fixture, "tdd", peerScope, retainedDesign);
  expect(data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm direct TDD").phase).toBe("tdd-confirm");

  const programFor = (runIds: string[]) => "require('node:assert/strict').ok(" + JSON.stringify(runIds) +
    ".includes(process.argv[2]), 'this file owns the requested run');\n" + TEST_PROGRAM;
  const artifacts = [
    { owner: IMPL_ROOT, file: IMPL_FILE, target: IMPL_ARTIFACT, content: IMPLEMENTATION },
    { owner: IMPL_TEST, file: IMPL_FILE, target: unitArtifact, content: graphRunner?.programsByOwner?.[IMPL_TEST] ?? programFor(primaryIds) },
    { owner: root.test, file: root.file, target: root.artifact, content: graphRunner?.programsByOwner?.[root.test] ?? programFor(root.runs) },
    ...(peerIds === undefined ? [] : [
      { owner: PEER_ROOT, file: PEER_FILE, target: PEER_ARTIFACT, content: IMPLEMENTATION },
      { owner: PEER_TEST, file: PEER_FILE, target: PEER_TEST_ARTIFACT, content: graphRunner?.programsByOwner?.[PEER_TEST] ?? programFor(peerIds) },
    ]),
  ];
  for (const { owner, file, target, content } of artifacts) {
    const prepared = data(await prepareGeneration({ project: fixture.project, owner }), "prepare direct owner " + owner);
    if (prepared.mode !== "prepare") throw new Error("Missing generation delivery for " + owner);
    expect(prepared.delivery.record).toMatchObject({ owner, ownerFile: file, target });
    writeFile(fixture.project.cwd, target, content);
    const saved = data(await completeGeneration({ project: fixture.project, generationToken: prepared.delivery.token,
      changedFiles: [target] }), "record direct owner " + owner);
    if (saved.mode !== "result") throw new Error("Missing generation receipt for " + owner);
    expect(saved.receipt).toMatchObject({ owner, ownerFile: file, target, artifactSha256: digest(content), active: true });
  }
  return fixture;
}

function events(fixture: Pick<Fixture, "project">): Event[] {
  const file = path.join(fixture.project.cwd, "run-events.jsonl");
  return fs.existsSync(file) ? readTrace<Event>(file) : [];
}

async function planInput(fixture: Fixture, behaviors: Record<string, Behavior> = {}, version = VERSION) {
  const shown = data(await Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "read graph run identities");
  const snapshot = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: version } }), "read exact planning snapshot");
  const configuredRuns: Acceptance.TestRun[] = shown.scope.targets.flatMap((target) => target.requiredRuns.map((run) => {
    const artifact = target.targetFile ?? snapshot.semantic.artifacts.find((entry) => entry.tdd === run.testTdd)?.target;
    if (artifact === undefined) throw new Error(`Required run ${run.id} has no actual test artifact`);
    const binding = target.targetFile === undefined ? { testTdd: run.testTdd } : { targetFile: target.targetFile };
    return { id: run.id, target: target.id, ...binding, scenario: run.scenario, after: [],
      command: managedRunnerCommand(fixture.project.cwd, artifact, run.id, behaviors[run.id]) };
  }));
  return { version, snapshot: snapshot.semantic, affected: [] as string[],
    generation: data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: version } }), "real generation inputs"),
    existing: data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version }), "real existing acceptance records").evidence,
    configuredRuns, sources: data(await Acceptance.readAcceptanceSources({ project: fixture.project, version, configuredRuns }), "real execution sources") };
}

async function configure(fixture: Fixture, behaviors: Record<string, Behavior> = {}, label = "fixture acceptance", version = VERSION): Promise<Acceptance.Plan> {
  const input = await planInput(fixture, behaviors, version);
  return savePlan(fixture, input, label);
}

async function savePlan(fixture: Fixture, input: Awaited<ReturnType<typeof planInput>>, label: string,
  publicPlan?: Acceptance.NormalizedPublicAcceptancePlan): Promise<Acceptance.Plan> {
  const plan = data(Acceptance.planAcceptance(input), "pure real-input plan");
  const saved = data(await Acceptance.configureAcceptance({ project: fixture.project, command: label, plan,
    ...(publicPlan === undefined ? {} : { publicPlan }) }), "save canonical real plan");
  expect(saved.check.passed, JSON.stringify(saved.check.issues)).toBe(true);
  if (saved.plan === null) throw new Error("Configuration did not save its run plan");
  return saved.plan;
}

async function replaceCommands(fixture: Fixture, input: Awaited<ReturnType<typeof planInput>>,
  commandFor: (run: Acceptance.TestRun) => Acceptance.Command): Promise<void> {
  input.configuredRuns = input.configuredRuns.map((run) => ({ ...run, command: commandFor(run) }));
  input.sources = data(await Acceptance.readAcceptanceSources({ project: fixture.project, version: input.version,
    configuredRuns: input.configuredRuns }), "actual execution sources for custom commands");
}

async function configureSchedule(fixture: Fixture, settings: Record<string, { after?: string[]; timeoutMs?: number }>): Promise<Acceptance.Plan> {
  const input = await planInput(fixture);
  input.configuredRuns = input.configuredRuns.map((run) => ({ ...run, after: settings[run.id]?.after ?? [] }));
  await replaceCommands(fixture, input, ({ id, command }) => ({
    ...command, args: [...command.args, "--schedule-control"], timeoutMs: settings[id]?.timeoutMs ?? 60_000,
  }));
  return savePlan(fixture, input, "managed scheduling fixtures");
}

interface SessionTrace {
  type: "open" | "run" | "cancel";
  pid: number;
  file: string;
  id?: string;
  testChunkId?: string;
  select?: "file" | { group: string };
  timeoutMs?: number;
}

function sessionTrace(fixture: Fixture): SessionTrace[] {
  const filename = path.join(fixture.project.cwd, "session-wire.jsonl");
  return fs.existsSync(filename) ? readTrace<SessionTrace>(filename) : [];
}

function controlledSessionProgram(runIds: readonly string[], groups: Record<string, string> = {},
  implementationPath = "../src/engine.cjs"): string {
  const controlled = String.raw`
const control = fs.readFileSync(path.join(cwd, 'schedule-control'), 'utf8');
const ready = path.join(control, runId + '.ready');
const release = path.join(control, event.nonce + '.release');
fs.writeFileSync(ready + '.tmp', JSON.stringify(event));
fs.renameSync(ready + '.tmp', ready);
while (!signal.aborted && !fs.existsSync(release) && !fs.existsSync(path.join(control, 'release-all'))) {
  await new Promise((resolve) => setTimeout(resolve, 20));
}
assert.equal(require(${JSON.stringify(implementationPath)}).sum(2, 3), 5);
fs.writeFileSync(path.join(control, event.nonce + '.finished'), '');
`;
  const program = sessionTestProgram(Object.fromEntries(runIds.map((runId) => [runId, controlled])), groups);
  // Keep the shared fixture lifecycle and change only the deliberate wire-level faults.
  return program
    .replace("  const runs = new Map();", String.raw`  const runs = new Map();
  const traceWire = (entry) => trace('session-wire.jsonl', { ...entry, pid: process.pid, file: testFile });
  traceWire({ type: 'open' });`)
    .replace("      const { type, id, file, select } = JSON.parse(line);", String.raw`      const request = JSON.parse(line);
      const { type, id, file, select } = request;
      traceWire(request);`)
    .replace("        emit({ type: 'result', id, select, ...result });", String.raw`        const control = fs.readFileSync(path.join(cwd, 'schedule-control'), 'utf8');
        const ready = JSON.parse(fs.readFileSync(path.join(control, id + '.ready'), 'utf8'));
        if (fs.existsSync(path.join(control, ready.nonce + '.fail'))) {
          result = { status: 'failed', exitCode: 7, signal: null, count: result.count, reason: 'Process exited with 7' };
        }
        const faultFile = path.join(cwd, 'session-fault-' + id);
        const fault = fs.existsSync(faultFile) ? fs.readFileSync(faultFile, 'utf8') : null;
        const message = { type: 'result', id, select, ...result };
        if (fault === 'wrong-group') {
          emit({ ...message, select: { group: '其他组' } });
        } else if (fault === 'duplicate') {
          const report = JSON.stringify(message) + '\n';
          writeProtocol(report + report);
        } else if (fault === 'exit') {
          process.exit(31);
        } else if (fault !== 'omit') {
          emit(message);
        }`);
}

interface ScheduleControl {
  ready(runId: string): Promise<Event>;
  expectStartedRuns(runIds: readonly string[]): Promise<void>;
  complete(runId: string, result?: "fail"): Promise<void>;
}

async function withSchedule<T>(fixture: Fixture, invoke: () => Promise<T>, drive: (control: ScheduleControl) => Promise<void>): Promise<T> {
  const directory = fs.mkdtempSync(path.join(fixture.base, "schedule-"));
  fs.writeFileSync(path.join(fixture.project.cwd, "schedule-control"), directory);
  const execution = invoke();
  void execution.catch(() => {});
  const wait = (condition: () => boolean, label: string) =>
    expect.poll(condition, { timeout: 25_000, interval: 20, message: label }).toBe(true);
  const ready = async (runId: string): Promise<Event> => {
    const marker = path.join(directory, runId + ".ready");
    await wait(() => fs.existsSync(marker), runId + " child ready");
    const event = JSON.parse(fs.readFileSync(marker, "utf8")) as Event;
    expect(event.runId).toBe(runId);
    return event;
  };
  try {
    await drive({
      ready,
      async expectStartedRuns(runIds) {
        const startedRuns = () => fs.readdirSync(directory)
          .filter((file) => file.endsWith(".ready")).map((file) => path.basename(file, ".ready")).sort();
        // Wait for the number of ready children before checking which runs acquired the slots.
        await wait(() => startedRuns().length >= runIds.length, `waiting for ${runIds.length} children to be ready`);
        expect(startedRuns()).toEqual([...runIds].sort());
      },
      async complete(runId, result) {
        const { nonce } = await ready(runId);
        if (result === "fail") fs.writeFileSync(path.join(directory, nonce + ".fail"), "");
        fs.writeFileSync(path.join(directory, nonce + ".release"), "");
        const marker = path.join(directory, nonce + ".finished");
        await wait(() => fs.existsSync(marker), runId + " child finished");
      },
    });
    return await execution;
  } finally {
    // Let waiting children exit if the controller fails before releasing them.
    fs.writeFileSync(path.join(directory, "release-all"), "");
    await Promise.allSettled([execution]);
  }
}

async function withoutSpecBodyReads<T>(project: Protocol.ProjectContext, invoke: () => Promise<T>): Promise<T> {
  const docsRepository = path.dirname(project.docsRoot);
  const readFile = vi.spyOn(fs.promises, "readFile");
  const readFileSync = vi.spyOn(fs, "readFileSync");
  const open = vi.spyOn(fs.promises, "open");
  syncBuiltinESMExports();
  try {
    const result = await invoke();
    const readOpens = open.mock.calls.filter(([, flags]) => typeof flags === "string"
      ? /r|\+/.test(flags)
      : flags === undefined || (flags & fs.constants.O_WRONLY) === 0);
    const paths = [...readFile.mock.calls, ...readFileSync.mock.calls, ...readOpens].flatMap(([file]) => {
      const filename = typeof file === "string" ? file : file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString() : null;
      if (filename === null) return [];
      const relative = path.relative(docsRepository, filename).split(path.sep).join("/");
      return !relative.startsWith("../") && !path.isAbsolute(relative) && /(?:^|\/)(?:prd|fsd|tdd)\/.*\.md$/i.test(relative)
        ? [relative] : [];
    });
    expect(paths, "TEST execution selection read a specification body").toEqual([]);
    return result;
  } finally {
    open.mockRestore();
    readFileSync.mockRestore();
    readFile.mockRestore();
    syncBuiltinESMExports();
  }
}

function publicConfirm(fixture: Fixture): Promise<VersionConfirmResult> {
  return executeOperation(fixture.project.cwd, "version.confirm", { version: VERSION }) as Promise<VersionConfirmResult>;
}

function assertChildCompletions(fixture: Fixture, started: Event[]): void {
  const finishFile = path.join(fixture.project.cwd, "run-finishes.jsonl");
  const finishes = readTrace<ChildFinish>(finishFile);
  for (const event of started) {
    const finished = finishes.filter(({ nonce }) => nonce === event.nonce);
    expect(finished, event.runId).toHaveLength(1);
    expect(finished[0]!.runId).toBe(event.runId);
    expect(event.cwd).toBe(fixture.project.cwd);
    expect(event.pid).toBeGreaterThan(0);
    const { releasedAt, finishedAt } = finished[0]!;
    // The child's ready and exit records are independent of the parent's spawn callback.
    if (releasedAt !== undefined) expect(releasedAt).toBeGreaterThanOrEqual(event.startedAt!);
    expect(finishedAt).toBeGreaterThanOrEqual(releasedAt ?? event.startedAt!);
  }
}

function peakRunning(intervals: { start: number; finish: number }[]): number {
  return Math.max(...intervals.map(({ start }) => intervals.filter((run) => run.start <= start && start < run.finish).length));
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

interface ResultPayload { schema: "ait-acceptance-result/1"; evidence: Acceptance.Evidence; command: Acceptance.Command;
  materialFingerprint: string; roundBinding: Acceptance.AcceptanceRecordReference;
  prerequisites: Acceptance.AcceptancePrerequisiteReference[]; preparations?: Acceptance.AcceptancePreparationReference[]; }

type RoundPurpose = "acceptance.run" | "version.confirm";

interface RecordedRound { roundId: string; purpose: RoundPurpose; codeFingerprint: string; }

const ROUND_SOURCE_PREFIX = "acceptance-round:";

function resultPayload(record: Registry.Record<string>): ResultPayload {
  return JSON.parse(Buffer.from(record.payload).toString("utf8")) as ResultPayload;
}

function recordedRound(record: Registry.Record<string>): RecordedRound {
  const sources = record.manifest.sources.filter(({ id }) => id.startsWith(ROUND_SOURCE_PREFIX));
  expect(sources).toHaveLength(1);
  const source = sources[0]!;
  const [, purpose, roundId] = source.id.split(":");
  if ((purpose !== "acceptance.run" && purpose !== "version.confirm") || roundId === undefined) {
    throw new Error("Invalid acceptance round source for " + record.id);
  }
  expect(roundId).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
  expect(source).toEqual({ kind: "command", id: ROUND_SOURCE_PREFIX + purpose + ":" + roundId,
    view: "current", projection: "record", version: { kind: "version", id: record.version }, state: "loaded",
    sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  return { roundId, purpose, codeFingerprint: source.sha256! };
}

function canonicalTestData(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalTestData).join(",") + "]";
  if (value !== null && typeof value === "object") return "{" + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => JSON.stringify(key) + ":" + canonicalTestData(item)).join(",") + "}";
  return JSON.stringify(value);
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
  expect(tree(directory).filter(([name]) => name.startsWith("logs/") || /\.log$/i.test(name))).toEqual([]);
}

async function assertRecordedRuns(fixture: Fixture, plan: Acceptance.Plan, outcome: Pick<Acceptance.Outcome, "evidence">,
  purpose: RoundPurpose) {
  const ledger = data(await Registry.readRecords({ project: fixture.project, version: plan.version, kind: "acceptance" }), "ordinary structured results");
  const codeSources = plan.sources.artifacts.map(({ path: file }) => ({ path: file,
    sha256: digest(fs.readFileSync(path.join(fixture.project.cwd, file))),
  })).sort((left, right) => left.path.localeCompare(right.path));
  const codeFingerprint = digest(canonicalTestData(codeSources));
  expect(outcome.evidence).toHaveLength(plan.runs.length);
  const recordsById = new Map(ledger.records.map((record) => [record.id, record]));
  const evidenceByRun = new Map(outcome.evidence.map((evidence) => [evidence.runId, evidence]));
  const round = recordedRound(recordsById.get(outcome.evidence[0]!.id)!);
  expect(round).toMatchObject({ purpose, codeFingerprint });
  const bindings = ledger.records.filter((record) => {
    const payload = JSON.parse(Buffer.from(record.payload).toString("utf8")) as { schema: string };
    return payload.schema === "ait-acceptance-round/1" && recordedRound(record).roundId === round.roundId;
  });
  expect(bindings).toHaveLength(1);
  const binding = bindings[0]!;
  expect(binding.id).toBe(round.roundId);
  expect(JSON.parse(Buffer.from(binding.payload).toString("utf8"))).toEqual({ schema: "ait-acceptance-round/1", ...round,
    planId: plan.id, planFingerprint: plan.fingerprint, sourceRevision: plan.sourceRevision,
    configurationFingerprint: plan.sources.configurationFingerprint, artifacts: plan.sources.artifacts });
  const roundBinding = { recordId: binding.id, payloadHash: digest(binding.payload) };
  for (const evidence of outcome.evidence) {
    const record = recordsById.get(evidence.id)!;
    const run = plan.runs.find((entry) => entry.id === evidence.runId)!;
    const prerequisites = plan.after.find(({ run: id }) => id === run.id)!.prerequisites.map((runId) => {
      const prerequisite = recordsById.get(evidenceByRun.get(runId)!.id)!;
      return { runId, recordId: prerequisite.id, payloadHash: digest(prerequisite.payload) };
    });
    const payload = resultPayload(record);
    expect(payload, run.id).toEqual({ schema: "ait-acceptance-result/1", evidence, command: run.command,
      materialFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/), roundBinding, prerequisites });
    expect(recordedRound(record)).toEqual(round);
    expect(evidence.logRef).toBeNull();
    expect(record.manifest.sources).toContainEqual(expect.objectContaining({ kind: "command", id: "acceptance-run:" + run.id, sha256: evidence.sourceFingerprint }));
    expect(record.manifest.sources).toContainEqual(expect.objectContaining({ kind: "command", id: "acceptance-material:" + run.id,
      sha256: payload.materialFingerprint }));
    expect(record.manifest.sources.map(({ id }) => id).sort(), run.id).toEqual([
      "acceptance-run:" + run.id, "acceptance-command:" + run.id, "acceptance-closure:" + run.id,
      "acceptance-material:" + run.id, "acceptance-configuration", ROUND_SOURCE_PREFIX + purpose + ":" + round.roundId,
    ].sort());
    const testArtifact = run.targetFile ?? fixture.modules.find((entry) => entry.testFile === run.testTdd)!.artifact;
    expect(codeSources).toContainEqual(expect.objectContaining({ path: testArtifact }));
  }
  assertNoLogs(fixture, plan.version);
  return { ledger, binding, round };
}

interface AcceptanceWrite {
  path: string;
  bytes: number;
  elapsedMs: number;
  published: boolean;
  dispatchedRuns: string[];
  recordId: string | null;
  subject: string | null;
  indexIds: string[] | null;
}

async function observeAcceptanceWrites<T>(fixture: Fixture, label: string,
  invoke: (writes: readonly AcceptanceWrite[]) => Promise<T>, failPublicationOf?: string) {
  const { cwd, metaRoot } = fixture.project;
  const base = path.join(metaRoot, "evidence", VERSION, "acceptance");
  const indexPath = path.join(base, "index.json");
  const indexIds = (bytes: Buffer) => (JSON.parse(bytes.toString("utf8")) as { records: { id: string }[] }).records.map(({ id }) => id);
  const initialIds = fs.existsSync(indexPath) ? indexIds(fs.readFileSync(indexPath)) : [];
  const spawn = vi.spyOn(childProcess, "spawn");
  const writes: AcceptanceWrite[] = [];
  const appends: string[] = [];
  let appendElapsedMs = 0;
  const openAppender = Registry.openAcceptanceAppender;
  const appender = vi.spyOn(Registry, "openAcceptanceAppender").mockImplementation(async (input) => {
    const opened = await openAppender(input);
    if (!opened.ok) return opened;
    return { ok: true, data: { async append(record: Registry.Record): Protocol.AsyncResult<void> {
      appends.push(record.id);
      const started = performance.now();
      try { return await opened.data.append(record); }
      finally { appendElapsedMs += performance.now() - started; }
    } } };
  });
  const otherPaths: string[] = [];
  const rename = fs.promises.rename;
  const spy = vi.spyOn(fs.promises, "rename").mockImplementation(async (source, target) => {
    const filename = path.resolve(String(target));
    const relative = path.relative(cwd, filename).split(path.sep).join("/");
    const isIndex = filename === indexPath;
    if (!isIndex && path.dirname(filename) !== path.join(base, "records")) {
      otherPaths.push(relative);
      return rename(source, target);
    }
    const staged = fs.readFileSync(source);
    const record = isIndex ? null : (JSON.parse(staged.toString("utf8")) as {
      record: { id: string; payloadBase64: string };
    }).record;
    const payload = record === null ? null : JSON.parse(Buffer.from(record.payloadBase64, "base64").toString("utf8")) as {
      name?: string; evidence?: { runId: string };
    };
    const write: AcceptanceWrite = {
      path: relative, bytes: staged.length, elapsedMs: 0, published: false,
      dispatchedRuns: spawn.mock.calls.flatMap(([, args, options]) =>
        options?.cwd === cwd && Array.isArray(args) && typeof args[1] === "string" ? [args[1]] : []),
      recordId: record?.id ?? null, subject: payload?.evidence?.runId ?? payload?.name ?? null,
      indexIds: isIndex ? indexIds(staged) : null,
    };
    const previous = writes.at(-1);
    writes.push(write);
    const started = performance.now();
    try {
      if (isIndex && failPublicationOf !== undefined && previous?.subject === failPublicationOf)
        throw new Error("fixture interrupted acceptance index publication");
      await rename(source, target);
      write.published = true;
    } finally {
      write.elapsedMs = performance.now() - started;
    }
  });
  const started = performance.now();
  try {
    const result = await invoke(writes);
    expect(otherPaths).toEqual([]);
    return { result, writes, initialIds, appends, opened: appender.mock.calls.length };
  } finally {
    spy.mockRestore();
    appender.mockRestore();
    spawn.mockRestore();
    console.info(JSON.stringify({ acceptanceWrites: label,
      recordWrites: writes.filter(({ indexIds }) => indexIds === null).length,
      indexWrites: writes.filter(({ indexIds }) => indexIds !== null).length,
      publishedIndexes: writes.filter(({ indexIds, published }) => indexIds !== null && published).length,
      bytes: writes.reduce((total, write) => total + write.bytes, 0),
      appendElapsedMs,
      renameElapsedMs: writes.reduce((total, write) => total + write.elapsedMs, 0),
      elapsedMs: performance.now() - started,
    }));
  }
}

function assertAcceptanceWrites(observed: { writes: readonly AcceptanceWrite[]; initialIds: string[]; appends: string[]; opened: number },
  indexPath: string, recordIds: string[], failedRecordId?: string): AcceptanceWrite[] {
  const { writes, initialIds, appends, opened } = observed;
  const recordsDirectory = path.posix.join(path.posix.dirname(indexPath), "records");
  const attemptedIds = failedRecordId === undefined ? recordIds : [...recordIds, failedRecordId];
  expect(opened).toBe(attemptedIds.length === 0 ? 0 : 1);
  expect(appends).toEqual(attemptedIds);
  expect(writes).toHaveLength(attemptedIds.length * 2);
  const indexed = [...initialIds];
  return attemptedIds.map((id, offset) => {
    const [body, index] = writes.slice(offset * 2, offset * 2 + 2);
    expect(body).toMatchObject({ path: recordsDirectory + "/" + digest(id) + ".json", recordId: id, published: true, indexIds: null });
    expect(index).toMatchObject({ path: indexPath, recordId: null, published: id !== failedRecordId });
    indexed.push(id);
    expect([...index!.indexIds!].sort()).toEqual([...indexed].sort());
    expect(body!.bytes).toBeGreaterThan(0);
    expect(index!.bytes).toBeGreaterThan(0);
    return index!;
  });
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

describe("unit_acceptance_engine", () => {
  it("bounds real confirmation processes by physical cores and fills a free slot", { timeout: 240_000 }, async () => {
    const [refillRun, fastRun, slowRun, peerRun, joinRun, tailRun] = [
      "root_a_refill", "root_b_fast", "root_c_slow", "root_d_peer", "root_e_join", "root_f_tail",
    ] as const;
    const rootRuns = [refillRun, fastRun, slowRun, peerRun, joinRun, tailRun];
    const setupRuns = ["quality_root", "unit_engine"];
    await withSandbox(async (sandbox) => {
      const fixture = await makeFixture(sandbox, 1, rootRuns);
      // Each branch has one direct successor. The refill reaches the tail in one edge, and the other three go through the join.
      const plan = await configureSchedule(fixture, {
        [joinRun]: { after: [fastRun, slowRun, peerRun] },
        [tailRun]: { after: [refillRun, joinRun] },
      });
      const runIds = plan.runs.map(({ id }) => id);
      expect(runIds).toEqual([...setupRuns, ...rootRuns]);
      const planPath = path.join(fixture.project.metaRoot, "acceptance", VERSION, "plan.local.json");
      const planBytes = fs.readFileSync(planPath);
      for (const cores of [1, 2]) {
        const before = events(fixture);
        processorTopology.cores = cores;
        try {
          const confirmation = await withSchedule(fixture, () => publicConfirm(fixture), async ({ complete, expectStartedRuns }) => {
            for (const runId of setupRuns) await complete(runId);
            if (cores === 1) {
              await expectStartedRuns([...setupRuns, refillRun]);
              for (const runId of rootRuns) await complete(runId);
              return;
            }
            // The first two of the three equally long branches acquire both slots before the earlier short branch.
            const firstStarts = [...setupRuns, fastRun, slowRun];
            await expectStartedRuns(firstStarts);
            await complete(fastRun);
            await expectStartedRuns([...firstStarts, peerRun]);
            await complete(peerRun);
            // The join still depends on the held slow child, so the shorter branch can fill the slot.
            await expectStartedRuns([...firstStarts, peerRun, refillRun]);
            await complete(refillRun);
            await complete(slowRun);
            await complete(joinRun);
            await complete(tailRun);
          });
          const outcome = await assertPublicConfirmation(fixture, plan, confirmation);
          assertRunEvents(fixture, plan, before, undefined, cores === 1 ? "serial" : "parallel");
          assertChildCompletions(fixture, events(fixture).slice(before.length));
          const recorded = outcome.evidence.map(({ runId, startedAt, finishedAt }) => ({
            runId, start: Date.parse(startedAt!), finish: Date.parse(finishedAt!),
          }));
          expect(peakRunning(recorded)).toBe(cores);
          const byRun = new Map(recorded.map((interval) => [interval.runId, interval]));
          const fast = byRun.get(fastRun)!;
          const slow = byRun.get(slowRun)!;
          const peer = byRun.get(peerRun)!;
          const refill = byRun.get(refillRun)!;
          const join = byRun.get(joinRun)!;
          const tail = byRun.get(tailRun)!;
          expect(join.start).toBeGreaterThanOrEqual(Math.max(fast.finish, slow.finish, peer.finish));
          expect(tail.start).toBeGreaterThanOrEqual(Math.max(refill.finish, join.finish));
          expect(fs.readFileSync(planPath)).toEqual(planBytes);
          if (cores === 1) {
            for (let index = 1; index < recorded.length; index++) {
              expect(recorded[index]!.start).toBeGreaterThanOrEqual(recorded[index - 1]!.finish);
            }
          } else {
            expect(peer.start).toBeGreaterThanOrEqual(fast.finish);
            expect(refill.start).toBeGreaterThanOrEqual(Math.max(fast.finish, peer.finish));
            expect(refill.finish).toBeLessThanOrEqual(slow.finish);
          }
          const { ledger } = await assertRecordedRuns(fixture, plan, outcome, "version.confirm");
          const executionIds = new Set(outcome.evidence.map(({ id }) => id));
          expect(ledger.records.filter(({ id }) => executionIds.has(id)).map((record) => resultPayload(record).evidence.runId))
            .toEqual(plan.runs.map(({ id }) => id));
        } finally {
          processorTopology.cores = undefined;
        }
      }
    });
  });

  it("separates standalone execution and verifies confirmation timeout, retries and a changed-code round", { timeout: 240_000 }, async () => {
    const passingRun = "root_a_pass";
    const failingRun = "root_b_fail";
    const dependentRun = "root_c_dependent";
    const moduleRuns = [passingRun, failingRun, dependentRun];
    const settings = { [failingRun]: { timeoutMs: 15_000 }, [dependentRun]: { after: [passingRun, failingRun] } };
    await withSandbox(async (sandbox) => {
      const fixture = await makeDirectFixture(sandbox, moduleRuns);
      const { project } = fixture;
      const plan = await configureSchedule(fixture, settings);
      const runIds = plan.runs.map(({ id }) => id);
      expect(runIds).toEqual(["unit_engine", ...moduleRuns]);
      expect(plan.runs.every((run) => run.targetFile !== undefined && run.testTdd === undefined)).toBe(true);
      expect(plan.after).toEqual([
        { run: "unit_engine", prerequisites: [] },
        { run: passingRun, prerequisites: ["unit_engine"] },
        { run: failingRun, prerequisites: ["unit_engine"] },
        { run: dependentRun, prerequisites: [passingRun, failingRun, "unit_engine"] },
      ]);

      const runRound = async (currentPlan: Acceptance.Plan, label: string,
        drive: (control: ScheduleControl, writes: readonly AcceptanceWrite[]) => Promise<void>) => {
        const { facts } = data(await VersionOwner.prepareFinalConfirmation({ project, version: VERSION, accepted: true }), "prepare confirmed TEST inputs");
        expect(facts.plan.id).toBe(currentPlan.id);
        expect(facts.plan.runFingerprints).toEqual(currentPlan.runFingerprints);
        const observed = facts.acceptanceFacts;
        expect(observed).toHaveProperty("view.graph.graphSchema", "ait-specgraph/2");
        expect(observed).toHaveProperty("runSources", expect.arrayContaining(currentPlan.runs.map(({ id }) => expect.objectContaining({ runId: id }))));
        const publication = await observeAcceptanceWrites(fixture, label, (writes) => withSchedule(fixture,
          () => withoutSpecBodyReads(project, () => Acceptance.executeAcceptance({ project,
            plan: facts.plan, purpose: "version.confirm", facts: observed })), (control) => drive(control, writes)));
        return { outcome: data(publication.result, "execute the observed direct TEST plan"), publication };
      };
      const byRun = (outcome: Acceptance.Outcome, runId: string) => outcome.evidence.find((entry) => entry.runId === runId)!;
      processorTopology.cores = 2;
      try {
        const standalone = await withSchedule(fixture, () => withoutSpecBodyReads(project, () => run(fixture, plan)), async ({ complete, expectStartedRuns }) => {
          await complete("unit_engine");
          await expectStartedRuns(["unit_engine", passingRun]);
          for (const runId of moduleRuns) await complete(runId);
        });
        assertRunEvents(fixture, plan, []);
        assertRealEvidence(standalone, plan);
        for (let index = 1; index < standalone.evidence.length; index++) {
          expect(Date.parse(standalone.evidence[index]!.startedAt!)).toBeGreaterThanOrEqual(Date.parse(standalone.evidence[index - 1]!.finishedAt!));
        }
        const standaloneSaved = await assertRecordedRuns(fixture, plan, standalone, "acceptance.run");

        const beforeFirst = events(fixture);
        const { outcome: first, publication: firstWrites } = await runRound(plan, "confirmation timeout", async ({ ready, complete }) => {
          await complete("unit_engine");
          await Promise.all([ready(passingRun), ready(failingRun)]);
          await complete(passingRun);
          // Leave the ready failing child waiting for AIT to terminate it.
        });
        expect(first).toMatchObject({ ran: true, passed: false });
        expect(first.evidence.map(({ runId }) => runId)).toEqual(runIds);
        expect(first.evidence.map(({ id }) => id).filter((id) => standalone.evidence.some((entry) => entry.id === id))).toEqual([]);
        expect(byRun(first, passingRun)).toMatchObject({ status: "passed", startedAt: expect.any(String), finishedAt: expect.any(String) });
        const timedOut = byRun(first, failingRun);
        expect(timedOut).toMatchObject({ status: "failed", startedAt: expect.any(String), finishedAt: expect.any(String),
          reason: expect.stringMatching(/exceeded.*timeout/i) });
        expect(timedOut.exitCode).not.toBe(0);
        expect(byRun(first, dependentRun)).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null,
          exitCode: null, signal: null, reason: expect.stringMatching(/prerequisite/) });
        assertRunEvents(fixture, plan, beforeFirst, ["unit_engine", passingRun, failingRun], "parallel");
        const firstEvents = events(fixture).slice(beforeFirst.length);
        const waiting = firstEvents.find(({ runId }) => runId === failingRun)!;
        assertChildCompletions(fixture, firstEvents.filter(({ runId }) => runId !== failingRun));
        expect(waiting.cwd).toBe(project.cwd);
        expect(waiting.pid).toBeGreaterThan(0);
        expect(Date.parse(timedOut.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(timedOut.startedAt!));
        expect(Date.parse(byRun(first, passingRun).finishedAt!)).toBeLessThanOrEqual(Date.parse(timedOut.finishedAt!));
        expect(readTrace<ChildFinish>(path.join(project.cwd, "run-finishes.jsonl")).some(({ nonce }) => nonce === waiting.nonce)).toBe(false);
        const firstSaved = await assertRecordedRuns(fixture, plan, first, "version.confirm");
        expect(firstSaved.round.roundId).not.toBe(standaloneSaved.round.roundId);
        expect(firstSaved.round.codeFingerprint).toBe(standaloneSaved.round.codeFingerprint);
        for (const previouslySaved of standaloneSaved.ledger.records) expect(firstSaved.ledger.records).toContainEqual(previouslySaved);
        const firstIndexes = assertAcceptanceWrites(firstWrites, firstSaved.ledger.index.path,
          [firstSaved.binding.id, ...first.evidence.map(({ id }) => id)]);
        expect(firstIndexes[0]!.dispatchedRuns).toEqual([]);
        expect(firstIndexes[1]!.dispatchedRuns).toEqual(["unit_engine"]);

        const beforeRetry = events(fixture);
        const { outcome: second, publication: secondWrites } = await runRound(plan, "confirmation retry after timeout", async ({ complete }) => {
          await complete(failingRun);
          await complete(dependentRun, "fail");
        });
        expect(second).toMatchObject({ ran: true, passed: false, exitCode: 7 });
        const retainedPasses = first.evidence.filter(({ status }) => status === "passed");
        for (const retained of retainedPasses) expect(byRun(second, retained.runId)).toEqual(retained);
        expect(byRun(second, failingRun)).toMatchObject({ status: "passed", exitCode: 0 });
        expect(byRun(second, failingRun).id).not.toBe(timedOut.id);
        expect(byRun(second, dependentRun)).toMatchObject({ status: "failed", exitCode: 7, signal: null,
          reason: expect.stringMatching(/exited with 7/), startedAt: expect.any(String) });
        expect(byRun(second, dependentRun).id).not.toBe(byRun(first, dependentRun).id);
        expect(Date.parse(byRun(second, dependentRun).startedAt!)).toBeGreaterThanOrEqual(Date.parse(byRun(second, failingRun).finishedAt!));
        assertRunEvents(fixture, plan, beforeRetry, [failingRun, dependentRun]);
        const secondSaved = await assertRecordedRuns(fixture, plan, second, "version.confirm");
        expect(secondSaved.binding).toEqual(firstSaved.binding);
        expect(secondSaved.round).toEqual(firstSaved.round);
        for (const previouslySaved of firstSaved.ledger.records) expect(secondSaved.ledger.records).toContainEqual(previouslySaved);
        assertAcceptanceWrites(secondWrites, secondSaved.ledger.index.path, [byRun(second, failingRun).id, byRun(second, dependentRun).id]);

        const beforeLastRetry = events(fixture);
        const { outcome: final, publication: finalWrites } = await runRound(plan, "confirmation final pending run", async ({ complete }) => {
          await complete(dependentRun);
        });
        assertRunEvents(fixture, plan, beforeLastRetry, [dependentRun]);
        assertRealEvidence(final, plan, second.evidence.filter(({ status }) => status === "passed"));
        expect(byRun(final, dependentRun).id).not.toBe(byRun(second, dependentRun).id);
        const finalSaved = await assertRecordedRuns(fixture, plan, final, "version.confirm");
        expect(finalSaved.round).toEqual(firstSaved.round);
        expect(finalSaved.binding).toEqual(firstSaved.binding);
        assertAcceptanceWrites(finalWrites, finalSaved.ledger.index.path, [byRun(final, dependentRun).id]);
        for (const previouslySaved of secondSaved.ledger.records) expect(finalSaved.ledger.records).toContainEqual(previouslySaved);

        const beforeInterrupted = events(fixture);
        const progress: Protocol.Progress[] = [];
        let settled = false;
        const interrupted = await observeAcceptanceWrites(fixture, "confirmation interrupted index publication", (writes) =>
          withSchedule(fixture, () => Acceptance.executeAcceptance({ project, plan, purpose: "version.confirm",
            onProgress: (event) => progress.push(event) }).finally(() => { settled = true; }), async ({ ready, complete }) => {
            await complete("unit_engine");
            await Promise.all([ready(passingRun), ready(failingRun)]);
            await complete(failingRun);
            await expect.poll(() => writes.filter(({ indexIds }) => indexIds !== null).length,
              { timeout: 25_000 }).toBe(3);
            expect(settled).toBe(false);
            expect(events(fixture).slice(beforeInterrupted.length).map(({ runId }) => runId)).not.toContain(dependentRun);
            await complete(passingRun);
          }), failingRun);
        expect(interrupted.result).toMatchObject({ ok: false, code: "WRITE_FAILED",
          error: expect.stringContaining("fixture interrupted acceptance index publication"), details: { effect: "partial" } });
        expect(progress.map(({ status }) => status)).toEqual(["started", "failed"]);
        assertRunEvents(fixture, plan, beforeInterrupted, ["unit_engine", passingRun, failingRun], "parallel");
        assertChildCompletions(fixture, events(fixture).slice(beforeInterrupted.length));
        const partial = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "read durable prefix after interrupted write");
        const attemptedBody = interrupted.writes.find(({ subject }) => subject === failingRun)!;
        const newRecords = partial.records.filter(({ id }) => !finalSaved.ledger.records.some((record) => record.id === id));
        const retainedBinding = newRecords.find(({ id }) => id.startsWith("round-"))!;
        const retainedUnit = newRecords.find(({ id }) => id !== retainedBinding.id)!;
        expect(newRecords).toHaveLength(2);
        expect(resultPayload(retainedUnit).evidence).toMatchObject({ runId: "unit_engine", status: "passed",
          startedAt: expect.any(String), finishedAt: expect.any(String) });
        assertAcceptanceWrites(interrupted, partial.index.path, [retainedBinding.id, retainedUnit.id], attemptedBody.recordId!);
        expect(fs.existsSync(path.join(project.cwd, attemptedBody.path))).toBe(false);
        for (const record of finalSaved.ledger.records) expect(partial.records).toContainEqual(record);

        // Start a new Node process to force acceptance to recover from the published on-disk prefix.
        const entry = pathToFileURL(path.join(ORIGINAL_ROOT, "dist", "src", "evidence", "acceptance.js")).href;
        const resumeScript = [
          "const [entry, projectJson] = process.argv.slice(1);",
          "const { executeAcceptance, readAcceptanceConfiguration } = await import(entry);",
          "const project = JSON.parse(projectJson);",
          "const configuration = await readAcceptanceConfiguration({ project });",
          "if (!configuration.ok || configuration.data.plan === null) throw new Error(JSON.stringify(configuration));",
          "const result = await executeAcceptance({ project, plan: configuration.data.plan, purpose: 'version.confirm' });",
          "process.stdout.write(JSON.stringify(result));",
        ].join("\n");
        const beforeRestart = events(fixture);
        const resumed = await withSchedule(fixture, async () => {
          const { stdout } = await promisify(childProcess.execFile)(process.execPath,
            ["--input-type=module", "--eval", resumeScript, entry, JSON.stringify(project)],
            { cwd: project.cwd, timeout: 90_000, encoding: "utf8", windowsHide: true });
          return data(JSON.parse(stdout.toString()) as Protocol.Result<Acceptance.Outcome>, "resume the persisted round in a new process");
        }, async ({ complete }) => {
          // Release either way on a single-core host, then verify only the missing nodes ran.
          await Promise.all([complete(passingRun), complete(failingRun)]);
          await complete(dependentRun);
        });
        assertRunEvents(fixture, plan, beforeRestart, moduleRuns, "parallel");
        assertChildCompletions(fixture, events(fixture).slice(beforeRestart.length));
        assertRealEvidence(resumed, plan, [resultPayload(retainedUnit).evidence]);
        expect(byRun(resumed, failingRun).id).not.toBe(attemptedBody.recordId);
        const resumedSaved = await assertRecordedRuns(fixture, plan, resumed, "version.confirm");
        expect(resumedSaved.binding).toEqual(retainedBinding);
        expect(resumedSaved.ledger.records.filter(({ id }) => !partial.records.some((record) => record.id === id)).map(({ id }) => id).sort())
          .toEqual(moduleRuns.map((runId) => byRun(resumed, runId).id).sort());
        for (const record of partial.records) expect(resumedSaved.ledger.records).toContainEqual(record);

        const { facts, confirmedEvidenceIds } = data(await VersionOwner.prepareFinalConfirmation({ project, version: VERSION, accepted: true }),
          "prepare formal confirmation of the completed but unconfirmed round");
        expect(confirmedEvidenceIds).toEqual([]);
        const beforeFormal = events(fixture);
        const formal = await observeAcceptanceWrites(fixture, "formal confirmation of completed evidence", () =>
          Acceptance.executeAcceptance({ project, plan: facts.plan, facts: facts.acceptanceFacts, purpose: "version.confirm" }, confirmedEvidenceIds));
        expect(data(formal.result, "reuse completed unconfirmed evidence")).toMatchObject({ ran: false, passed: true, exitCode: null, evidence: resumed.evidence });
        assertAcceptanceWrites(formal, resumedSaved.ledger.index.path, []);
        expect(events(fixture)).toEqual(beforeFormal);

        const beforeIncomplete = events(fixture);
        const { outcome: incomplete, publication: incompleteWrites } = await runRound(plan,
          "confirmation failure ahead of another prerequisite", async ({ ready, complete }, writes) => {
            await complete("unit_engine");
            await Promise.all([ready(passingRun), ready(failingRun)]);
            await complete(failingRun, "fail");
            await expect.poll(() => writes.filter(({ published, indexIds }) => published && indexIds !== null).length,
              { timeout: 25_000 }).toBe(3);
            // The other direct prerequisite is still held. A blocked result cannot publish early either.
            expect(writes.filter(({ subject }) => subject === dependentRun)).toEqual([]);
            await complete(passingRun);
          });
        assertRunEvents(fixture, plan, beforeIncomplete, ["unit_engine", passingRun, failingRun], "parallel");
        expect(incomplete).toMatchObject({ ran: true, passed: false, exitCode: 7 });
        expect(byRun(incomplete, passingRun).status).toBe("passed");
        expect(byRun(incomplete, dependentRun).status).toBe("not-run");
        const incompleteSaved = await assertRecordedRuns(fixture, plan, incomplete, "version.confirm");
        expect(incompleteSaved.round.roundId).not.toBe(finalSaved.round.roundId);
        expect(incompleteSaved.round.codeFingerprint).toBe(finalSaved.round.codeFingerprint);
        assertAcceptanceWrites(incompleteWrites, incompleteSaved.ledger.index.path,
          [incompleteSaved.binding.id, ...["unit_engine", failingRun, passingRun, dependentRun].map((runId) => byRun(incomplete, runId).id)]);
        expect(incomplete.evidence.map(({ runId }) => runId)).toEqual(runIds);

        const unitArtifact = plan.runs.find(({ id }) => id === "unit_engine")?.targetFile;
        if (unitArtifact === undefined) throw new Error("The unit run has no bound test file");
        const revisedCode = IMPLEMENTATION.replace("typeof a !== 'number' || typeof b !== 'number'", "!Number.isFinite(a) || !Number.isFinite(b)");
        const revisedUnit = fs.readFileSync(path.join(project.cwd, unitArtifact), "utf8") +
          "\nassert.throws(() => sum(Infinity, 1), TypeError);\n";
        const changes = [
          { owner: IMPL_ROOT, target: IMPL_ARTIFACT, content: revisedCode },
          { owner: IMPL_TEST, target: unitArtifact, content: revisedUnit },
        ];
        // The unit delivery must capture the new implementation bytes as its tested source.
        for (const { owner, target, content } of changes) {
          const delivery = data(await prepareGeneration({ project, owner }), "prepare changed " + target);
          if (delivery.mode !== "prepare") throw new Error("Expected a new delivery for " + target);
          writeFile(project.cwd, target, content);
          const result = data(await completeGeneration({ project, generationToken: delivery.delivery.token,
            changedFiles: [target] }), "record changed " + target);
          if (result.mode !== "result") throw new Error("Expected a receipt for " + target);
          expect(result.receipt).toMatchObject({ owner, target, artifactSha256: digest(content), active: true });
        }
        const revisedPlan = await configureSchedule(fixture, settings);
        expect(revisedPlan.runs).toEqual(plan.runs);
        const revisedHashes = new Map(changes.map(({ target, content }) => [target, digest(content)]));
        expect(revisedPlan.sources.artifacts).toEqual(plan.sources.artifacts.map((artifact) => ({
          ...artifact, sha256: revisedHashes.get(artifact.path) ?? artifact.sha256,
        })));

        const beforeRevised = events(fixture);
        const { outcome: revised, publication: revisedWrites } = await runRound(revisedPlan, "confirmation changed-code round",
          async ({ ready, complete }, writes) => {
            await complete("unit_engine");
            await Promise.all([ready(passingRun), ready(failingRun)]);
            await complete(passingRun);
            await expect.poll(() => writes.filter(({ published, indexIds }) => published && indexIds !== null).length,
              { timeout: 25_000 }).toBe(3);
            await complete(failingRun);
            await complete(dependentRun);
          });
        assertRunEvents(fixture, revisedPlan, beforeRevised, runIds, "parallel");
        assertRealEvidence(revised, revisedPlan);
        const revisedSaved = await assertRecordedRuns(fixture, revisedPlan, revised, "version.confirm");
        expect(revisedSaved.round.roundId).not.toBe(incompleteSaved.round.roundId);
        expect(revisedSaved.round.codeFingerprint).not.toBe(incompleteSaved.round.codeFingerprint);
        expect(revised.evidence.map(({ id }) => id).filter((id) => incompleteSaved.ledger.records.some((record) => record.id === id))).toEqual([]);
        const revisedIndexes = assertAcceptanceWrites(revisedWrites, revisedSaved.ledger.index.path,
          [revisedSaved.binding.id, ...revised.evidence.map(({ id }) => id)]);
        expect(revisedIndexes[3]!.dispatchedRuns).not.toContain(dependentRun);
      } finally {
        processorTopology.cores = undefined;
      }
    });
  });

  it("shares one preparation between its consumers and retries only unfinished branches", { timeout: 240_000 }, async () => {
    const preparation = "shared_fixture";
    const [failsThenPasses, secondConsumer] = ["root_a_consumer", "root_b_consumer"] as const;
    const [firstIndependent, secondIndependent] = ["root_c_independent", "root_d_independent"] as const;
    const consumers = [failsThenPasses, secondConsumer];
    const independents = [firstIndependent, secondIndependent];
    const moduleRuns = [...consumers, ...independents];
    const groups = Object.fromEntries(moduleRuns.map((runId) => [runId, "group_" + runId]));
    const preparationScript = "tests/prepare-fixture.cjs";
    const preparationArgs = [preparationScript, preparation, "{}", "--schedule-control"];
    await withSandbox(async (sandbox) => {
      const fixture = await makeDirectFixture(sandbox, moduleRuns, {
        configuration: { protocol: "ait-test-runner/1", file: ["node", "{file}", "{runId}", "{}", "--schedule-control"],
          group: ["node", "{file}", "{runId}", "{group}"], list: ["node", "{file}", "--list-groups"],
          session: ["node", "{file}", "--session"],
          prepare: { [preparation]: ["node", ...preparationArgs] }, timeoutMs: 60_000 },
        executionsByRun: Object.fromEntries(moduleRuns.map((runId) => [runId, { select: { group: groups[runId]! },
          ...(consumers.some((consumer) => consumer === runId) ? { prepare: [preparation] } : {}),
        }])),
        programsByOwner: { [moduleDefinitions(1, moduleRuns)[0]!.test]: controlledSessionProgram(moduleRuns, groups) },
      });
      const { project } = fixture;
      writeFile(project.cwd, preparationScript, TEST_PROGRAM);
      const configuration = data(await Acceptance.readAcceptanceConfiguration({ project }), "read graph-owned TEST plan");
      const plan = configuration.plan;
      if (plan === null) throw new Error("Graph TEST plan is missing: " + JSON.stringify(configuration.check.issues));
      expect(plan.runs.map(({ id }) => id)).toEqual(["unit_engine", ...moduleRuns]);

      const ledger = async () => data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "read preparation and TEST results");
      const preparations = (saved: Registry.LedgerSnapshot) => saved.records.flatMap((record) => {
        const payload = JSON.parse(Buffer.from(record.payload).toString("utf8")) as Acceptance.AcceptancePreparationResult;
        return payload.schema === "ait-acceptance-preparation/1" ? [{ record, payload }] : [];
      });
      const resultFor = (outcome: Acceptance.Outcome, runId: string) => outcome.evidence.find((entry) => entry.runId === runId)!;
      const storedResult = (saved: Registry.LedgerSnapshot, outcome: Acceptance.Outcome, runId: string) =>
        resultPayload(saved.records.find(({ id }) => id === resultFor(outcome, runId).id)!);
      const runRound = async (label: string, expected: string[],
        drive: (control: ScheduleControl, writes: readonly AcceptanceWrite[]) => Promise<void>) => {
        const before = events(fixture);
        const publication = await observeAcceptanceWrites(fixture, label, (writes) => withSchedule(fixture,
          () => Acceptance.executeAcceptance({ project, plan, purpose: "version.confirm" }), (control) => drive(control, writes)));
        assertRunEvents(fixture, plan, before, expected, "parallel");
        assertChildCompletions(fixture, events(fixture).slice(before.length));
        return { outcome: data(publication.result, "execute graph TEST round"), publication };
      };
      const reference = (record: Registry.Record) => ({ name: preparation, recordId: record.id, payloadHash: digest(record.payload) });

      processorTopology.cores = 2;
      try {
        const { outcome: first, publication: firstWrites } = await runRound("shared preparation fails",
          ["unit_engine", preparation, ...independents], async ({ ready, complete }, writes) => {
            await complete("unit_engine");
            await Promise.all([ready(preparation), ready(firstIndependent)]);
            await complete(firstIndependent);
            await complete(secondIndependent);
            await expect.poll(() => writes.filter(({ published, indexIds }) => published && indexIds !== null).length,
              { timeout: 25_000 }).toBe(4);
            await complete(preparation, "fail");
          });
        expect(first).toMatchObject({ ran: true, passed: false });
        const firstLedger = await ledger();
        const firstPreparations = preparations(firstLedger);
        expect(firstPreparations).toHaveLength(1);
        const failedPreparation = firstPreparations[0]!;
        const { roundBinding } = failedPreparation.payload;
        const round = firstLedger.records.find(({ id }) => id === roundBinding.recordId)!;
        expect(roundBinding.payloadHash).toBe(digest(round.payload));
        expect(failedPreparation.payload).toMatchObject({ name: preparation, status: "failed", exitCode: 7, signal: null,
          startedAt: expect.any(String), finishedAt: expect.any(String), reason: "Process exited with 7",
          command: { executable: process.execPath, args: preparationArgs, cwd: project.cwd, timeoutMs: 60_000 },
          sourceFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
        expect(failedPreparation.record.manifest.sources).toContainEqual(expect.objectContaining({
          kind: "command", id: "acceptance-preparation:" + preparation, sha256: failedPreparation.payload.sourceFingerprint,
        }));
        for (const runId of consumers) {
          expect(resultFor(first, runId)).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null, exitCode: null,
            reason: expect.stringContaining("Required preparation " + preparation) });
          expect(storedResult(firstLedger, first, runId)).toMatchObject({ roundBinding, preparations: [reference(failedPreparation.record)] });
        }
        for (const runId of independents) {
          const evidence = resultFor(first, runId);
          expect(evidence).toMatchObject({ status: "passed", exitCode: 0 });
          expect(Date.parse(evidence.finishedAt!)).toBeLessThanOrEqual(Date.parse(failedPreparation.payload.finishedAt!));
          expect(storedResult(firstLedger, first, runId)).not.toHaveProperty("preparations");
        }
        const firstIndexes = assertAcceptanceWrites(firstWrites, firstLedger.index.path, [round.id,
          resultFor(first, "unit_engine").id, ...independents.map((runId) => resultFor(first, runId).id),
          failedPreparation.record.id, ...consumers.map((runId) => resultFor(first, runId).id)]);
        expect(firstIndexes[0]!.dispatchedRuns).toEqual([]);
        expect(firstIndexes[1]!.dispatchedRuns).toEqual(["unit_engine"]);
        const realIntervals = [failedPreparation.payload, ...first.evidence.filter(({ startedAt }) => startedAt !== null)]
          .map(({ startedAt, finishedAt }) => ({ start: Date.parse(startedAt!), finish: Date.parse(finishedAt!) }));
        expect(peakRunning(realIntervals)).toBe(2);

        const { outcome: second, publication: secondWrites } = await runRound("shared preparation unlocks two consumers",
          [preparation, ...consumers], async ({ ready, complete }, writes) => {
            await complete(preparation);
            await Promise.all(consumers.map((runId) => ready(runId)));
            await complete(failsThenPasses, "fail");
            await expect.poll(() => writes.filter(({ published, indexIds }) => published && indexIds !== null).length,
              { timeout: 25_000 }).toBe(2);
            await complete(secondConsumer);
          });
        expect(second).toMatchObject({ ran: true, passed: false, exitCode: 7 });
        expect(resultFor(second, failsThenPasses)).toMatchObject({ status: "failed", exitCode: 7, reason: "Process exited with 7" });
        expect(resultFor(second, secondConsumer)).toMatchObject({ status: "passed", exitCode: 0 });
        const secondLedger = await ledger();
        const secondPreparations = preparations(secondLedger);
        expect(secondPreparations).toHaveLength(2);
        const passedPreparation = secondPreparations.find(({ payload }) => payload.status === "passed")!;
        expect(passedPreparation.payload).toMatchObject({ name: preparation, roundBinding, exitCode: 0, signal: null, reason: null,
          sourceFingerprint: failedPreparation.payload.sourceFingerprint });
        expect(passedPreparation.record.id).not.toBe(failedPreparation.record.id);
        expect(secondLedger.records).toContainEqual(failedPreparation.record);
        for (const record of firstLedger.records) expect(secondLedger.records).toContainEqual(record);
        const secondIndexes = assertAcceptanceWrites(secondWrites, secondLedger.index.path,
          [passedPreparation.record.id, ...consumers.map((runId) => resultFor(second, runId).id)]);
        expect(secondIndexes[0]!.dispatchedRuns).toEqual([preparation]);
        for (const runId of consumers) {
          const evidence = resultFor(second, runId);
          expect(evidence.id).not.toBe(resultFor(first, runId).id);
          expect(Date.parse(evidence.startedAt!)).toBeGreaterThanOrEqual(Date.parse(passedPreparation.payload.finishedAt!));
          expect(storedResult(secondLedger, second, runId)).toMatchObject({ roundBinding, preparations: [reference(passedPreparation.record)] });
        }
        for (const evidence of first.evidence.filter(({ status }) => status === "passed")) expect(resultFor(second, evidence.runId)).toEqual(evidence);

        const { outcome: final, publication: finalWrites } = await runRound("shared preparation retained for final consumer",
          [failsThenPasses], async ({ complete }) => { await complete(failsThenPasses); });
        assertRealEvidence(final, plan, second.evidence.filter(({ status }) => status === "passed"));
        const retried = resultFor(final, failsThenPasses);
        expect(retried.id).not.toBe(resultFor(second, failsThenPasses).id);
        const finalLedger = await ledger();
        expect(finalLedger.records.filter(({ id }) => !secondLedger.records.some((record) => record.id === id)).map(({ id }) => id)).toEqual([retried.id]);
        for (const record of secondLedger.records) expect(finalLedger.records).toContainEqual(record);
        expect(storedResult(finalLedger, final, failsThenPasses)).toMatchObject({ roundBinding, preparations: [reference(passedPreparation.record)] });
        assertAcceptanceWrites(finalWrites, finalLedger.index.path, [retried.id]);
      } finally {
        processorTopology.cores = undefined;
      }
    });
  });

  it("retains independently published session results through invalid reports, cancellation and runner exit", { timeout: 240_000 }, async () => {
    const [keep, timeout, wrong, duplicate, fail, missing, exit, blocked] = [
      "root_a_keep", "root_b_timeout", "root_c_wrong", "root_d_duplicate", "root_e_fail", "root_f_missing", "root_g_exit", "root_h_blocked",
    ] as const;
    const moduleRuns = [keep, timeout, wrong, duplicate, fail, missing, exit, blocked];
    const root = moduleDefinitions(1, moduleRuns)[0]!;
    const groups = Object.fromEntries(moduleRuns.map((runId) => [runId, "group_" + runId]));
    await withSandbox(async (sandbox) => {
      const fixture = await makeDirectFixture(sandbox, moduleRuns, {
        configuration: { protocol: "ait-test-runner/1", file: ["node", "{file}", "{runId}", "{}", "--schedule-control"],
          group: ["node", "{file}", "{runId}", "{group}"], list: ["node", "{file}", "--list-groups"],
          session: ["node", "{file}", "--session"], timeoutMs: 60_000 },
        executionsByRun: Object.fromEntries(moduleRuns.map((runId) => [runId, { select: { group: groups[runId]! },
          ...(runId === timeout ? { timeoutMs: 12_000 } : {}),
          ...(runId === blocked ? { after: [{ test: root.test, run: fail }] } : {}),
        }])),
        programsByOwner: { [root.test]: controlledSessionProgram(moduleRuns, groups) },
      });
      const { project } = fixture;
      const { plan, check } = data(await Acceptance.readAcceptanceConfiguration({ project }), "read session protocol plan");
      if (plan === null || !check.passed) throw new Error("Session plan failed: " + JSON.stringify(check.issues));
      const faultFor = { [wrong]: "wrong-group", [duplicate]: "duplicate", [missing]: "omit", [exit]: "exit" };
      for (const [runId, fault] of Object.entries(faultFor)) writeFile(project.cwd, "session-fault-" + runId, fault);
      const readLedger = async () => data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "read session results");
      const execute = () => Acceptance.executeAcceptance({ project, plan, purpose: "version.confirm" });
      const find = (outcome: Acceptance.Outcome, runId: string) => outcome.evidence.find((entry) => entry.runId === runId)!;
      processorTopology.cores = 2;
      try {
        const first = await withSchedule(fixture, execute, async ({ ready, complete }) => {
          await complete("unit_engine");
          const [kept, failed] = await Promise.all([ready(keep), ready(fail)]);
          expect(kept.pid).toBe(failed.pid);
          await complete(keep);
          const waiting = await ready(timeout);
          expect(waiting.pid).toBe(kept.pid);
          await expect.poll(async () => (await readLedger()).records.filter(({ id }) => id.startsWith("ar-"))
            .map((record) => resultPayload(record).evidence.runId), { timeout: 25_000 }).toEqual(["unit_engine", keep]);
          await complete(fail, "fail");
          await complete(wrong);
          await complete(duplicate);
          const unfinished = await ready(missing);
          expect(unfinished.pid).toBe(waiting.pid);
          await expect.poll(() => sessionTrace(fixture).filter(({ type }) => type === "cancel").map(({ id }) => id),
            { timeout: 25_000 }).toEqual([timeout]);
          expect(readTrace<ChildFinish>(path.join(project.cwd, "run-finishes.jsonl")).some(({ nonce }) => nonce === unfinished.nonce)).toBe(false);
          await complete(missing);
          expect((await ready(exit)).pid).toBe(kept.pid);
          expect(sessionTrace(fixture).some(({ id }) => id === blocked)).toBe(false);
          await complete(exit);
        });
        const unsuccessful = data(first, "execute the failing session round");
        expect(unsuccessful).toMatchObject({ ran: true, passed: false, exitCode: 7 });
        expect(unsuccessful.evidence.map(({ runId }) => runId)).toEqual(plan.runs.map(({ id }) => id));
        expect(find(unsuccessful, keep)).toMatchObject({ status: "passed", exitCode: 0, signal: null, reason: null });
        expect(find(unsuccessful, fail)).toMatchObject({ status: "failed", exitCode: 7 });
        for (const [runId, reason] of [[timeout, /configured timeout/], [wrong, /different file or group/],
          [duplicate, /duplicate or conflicting/], [missing, /without a complete item report/], [exit, /without a complete item report/]] as const) {
          expect(find(unsuccessful, runId)).toMatchObject({ status: "failed", exitCode: null, signal: null,
            startedAt: expect.any(String), finishedAt: expect.any(String), reason: expect.stringMatching(reason) });
        }
        expect(find(unsuccessful, blocked)).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null,
          exitCode: null, signal: null, reason: expect.stringMatching(/prerequisite/) });
        const saved = await readLedger();
        const previousPasses = unsuccessful.evidence.filter(({ status }) => status === "passed");
        const before = events(fixture);
        const sent = sessionTrace(fixture);
        expect(sent.filter(({ type }) => type === "open")).toHaveLength(1);
        expect(sent.findIndex(({ type, id }) => type === "run" && id === missing)).toBeLessThan(
          sent.findIndex(({ type, id }) => type === "cancel" && id === timeout));
        const firstPid = sent.find(({ type }) => type === "open")!.pid;
        for (const runId of moduleRuns.filter((id) => id !== blocked)) {
          expect(sent.filter(({ type, id }) => type === "run" && id === runId)).toEqual([expect.objectContaining({
            file: root.artifact, testChunkId: root.test, select: { group: groups[runId] }, pid: firstPid,
            timeoutMs: runId === timeout ? 12_000 : 60_000,
          })]);
        }
        for (const runId of Object.keys(faultFor)) fs.unlinkSync(path.join(project.cwd, "session-fault-" + runId));
        const remaining = plan.runs.map(({ id }) => id).filter((id) => !previousPasses.some(({ runId }) => runId === id));
        const continued = await withSchedule(fixture, execute, async ({ complete }) => {
          // The failure has a dependent and receives priority. Release it first while the short-budget item is ready.
          await complete(fail);
          for (const runId of remaining.filter((id) => id !== fail)) await complete(runId);
        });
        const successful = data(continued, "retry only the session gaps");
        assertRealEvidence(successful, plan, previousPasses);
        assertRunEvents(fixture, plan, before, remaining, "parallel");
        const retry = sessionTrace(fixture).slice(sent.length);
        expect(retry.filter(({ type }) => type === "open")).toHaveLength(1);
        expect(retry.flatMap(({ type, id }) => type === "run" ? [id] : []).sort()).toEqual([...remaining].sort());
        expect(retry.some(({ type }) => type === "cancel")).toBe(false);
        const after = await readLedger();
        for (const record of saved.records) expect(after.records).toContainEqual(record);
        const dependentRecord = after.records.find(({ id }) => id === find(successful, blocked).id)!;
        const prerequisite = after.records.find(({ id }) => id === find(successful, fail).id)!;
        expect(resultPayload(dependentRecord).prerequisites).toContainEqual({ runId: fail, recordId: prerequisite.id,
          payloadHash: digest(prerequisite.payload) });
      } finally {
        processorTopology.cores = undefined;
      }
    });
  });

  it("releases one core across interleaved test owners and their separate preparations", { timeout: 240_000 }, async () => {
    const [primaryStart, primaryEnd] = ["unit_engine", "unit_engine_finish"] as const;
    const [peerStart, peerEnd] = ["unit_peer", "unit_peer_finish"] as const;
    const moduleRun = "root_contract";
    const [primaryPrep, peerPrep] = ["primary_fixture", "peer_fixture"] as const;
    const preparationScript = "tests/prepare-session.cjs";
    const groups = { [primaryStart]: "initial", [primaryEnd]: "finish", [peerStart]: "initial", [peerEnd]: "finish" };
    await withSandbox(async (sandbox) => {
      const fixture = await makeDirectFixture(sandbox, [moduleRun], {
        configuration: { protocol: "ait-test-runner/1", file: ["node", "{file}", "{runId}", "{}", "--schedule-control"],
          group: ["node", "{file}", "{runId}", "{group}"], list: ["node", "{file}", "--list-groups"],
          session: ["node", "{file}", "--session"], timeoutMs: 60_000,
          prepare: Object.fromEntries([primaryPrep, peerPrep].map((name) => [name, ["node", preparationScript, name, "{}", "--schedule-control"]])) },
        interleavedUnits: { primary: [primaryStart, primaryEnd], peer: [peerStart, peerEnd] },
        executionsByRun: {
          [primaryStart]: { select: { group: groups[primaryStart] }, prepare: [primaryPrep] },
          [peerStart]: { select: { group: groups[peerStart] }, prepare: [peerPrep], after: [{ test: IMPL_TEST, run: primaryStart }] },
          [primaryEnd]: { select: { group: groups[primaryEnd] }, prepare: [primaryPrep],
            after: [{ test: IMPL_TEST, run: primaryStart }, { test: PEER_TEST, run: peerStart }] },
          [peerEnd]: { select: { group: groups[peerEnd] }, prepare: [peerPrep], after: [{ test: IMPL_TEST, run: primaryEnd }] },
        },
        programsByOwner: {
          [IMPL_TEST]: controlledSessionProgram([primaryStart, primaryEnd], groups),
          [PEER_TEST]: controlledSessionProgram([peerStart, peerEnd], groups, "../src/peer-engine.cjs"),
        },
      });
      const { project } = fixture;
      writeFile(project.cwd, preparationScript, TEST_PROGRAM);
      const { plan, check } = data(await Acceptance.readAcceptanceConfiguration({ project }), "read interleaved session plan");
      if (plan === null || !check.passed) throw new Error("Interleaved session plan failed: " + JSON.stringify(check.issues));
      expect(plan.runs.map(({ id }) => id)).toEqual([primaryStart, peerStart, primaryEnd, peerEnd, moduleRun]);
      const executionOrder = [primaryPrep, primaryStart, peerPrep, peerStart, primaryEnd, peerEnd, moduleRun];
      processorTopology.cores = 1;
      try {
        const publication = await observeAcceptanceWrites(fixture, "interleaved owners at one core", (writes) => withSchedule(fixture,
          () => Acceptance.executeAcceptance({ project, plan, purpose: "version.confirm" }), async ({ complete, expectStartedRuns }) => {
            for (const [index, runId] of executionOrder.entries()) {
              await expectStartedRuns(executionOrder.slice(0, index + 1));
              // Every previous preparation or run was successfully published before this item was dispatched.
              expect(writes.filter(({ indexIds, published }) => indexIds !== null && published).length).toBeGreaterThanOrEqual(index + 1);
              await complete(runId);
            }
          }));
        const outcome = data(publication.result, "execute interleaved owners with one core");
        assertRealEvidence(outcome, plan);
        assertRunEvents(fixture, plan, [], executionOrder);
        assertChildCompletions(fixture, events(fixture));
        const wire = sessionTrace(fixture);
        const opens = wire.filter(({ type }) => type === "open");
        expect(opens).toHaveLength(2);
        const dispatches = wire.filter(({ type }) => type === "run");
        expect(dispatches.map(({ id, testChunkId }) => [id, testChunkId])).toEqual([
          [primaryStart, IMPL_TEST], [peerStart, PEER_TEST], [primaryEnd, IMPL_TEST], [peerEnd, PEER_TEST],
        ]);
        expect(opens.map(({ pid }) => pid)).toEqual([dispatches[0]!.pid, dispatches[1]!.pid]);
        expect(dispatches.map(({ pid }) => pid)).toEqual([opens[0]!.pid, opens[1]!.pid, opens[0]!.pid, opens[1]!.pid]);
        expect(opens[0]!.pid).not.toBe(opens[1]!.pid);
        expect(opens.map(({ file }) => file)).toEqual(["tests/engine.unit.test.cjs", PEER_TEST_ARTIFACT]);

        const ledger = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "interleaved results");
        const byId = new Map(ledger.records.map((record) => [record.id, record]));
        const resultsByRun = new Map(outcome.evidence.map(({ runId, id }) => [runId, byId.get(id)!]));
        const recordForPreparation = new Map<string, Registry.Record>();
        for (const record of ledger.records) {
          const payload = JSON.parse(Buffer.from(record.payload).toString("utf8")) as Acceptance.AcceptancePreparationResult;
          if (payload.schema === "ait-acceptance-preparation/1") {
            expect(payload).toMatchObject({ status: "passed", exitCode: 0, reason: null });
            expect(recordForPreparation.has(payload.name)).toBe(false);
            recordForPreparation.set(payload.name, record);
          }
        }
        expect([...recordForPreparation.keys()].sort()).toEqual([primaryPrep, peerPrep].sort());
        for (const [name, consumers] of [[primaryPrep, [primaryStart, primaryEnd]], [peerPrep, [peerStart, peerEnd]]] as const) {
          const record = recordForPreparation.get(name)!;
          for (const runId of consumers) expect(resultPayload(resultsByRun.get(runId)!).preparations).toEqual([{
            name, recordId: record.id, payloadHash: digest(record.payload),
          }]);
        }
        for (const { run: runId, prerequisites } of plan.after) {
          expect(resultPayload(resultsByRun.get(runId)!).prerequisites).toEqual(prerequisites.map((runId) => {
            const record = resultsByRun.get(runId)!;
            return { runId, recordId: record.id, payloadHash: digest(record.payload) };
          }));
        }
        const bindingId = resultPayload(resultsByRun.get(primaryStart)!).roundBinding.recordId;
        assertAcceptanceWrites(publication, ledger.index.path, [bindingId, ...executionOrder.map((id) =>
          (recordForPreparation.get(id) ?? resultsByRun.get(id))!.id)]);
      } finally {
        processorTopology.cores = undefined;
      }
    });
  });

  it("takes the first actual nonzero root exit in the stable plan order", { timeout: 120_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const fixture = await makeFixture(sandbox, 1);
      const plan = await configure(fixture, {
        root_dogfood: { mode: "exit", exitCode: 17 },
        root_system_contract: { mode: "exit", exitCode: 29 },
      });
      const outcome = await run(fixture, plan);
      expect(outcome).toMatchObject({ ran: true, passed: false, exitCode: 17 });
      expect(outcome.evidence.filter(({ runId }) => runId.startsWith("root_")).map(({ runId, exitCode }) => [runId, exitCode])).toEqual([
        ["root_dogfood", 17], ["root_system_contract", 29],
      ]);
      assertRunEvents(fixture, plan, []);
      await assertRecordedRuns(fixture, plan, outcome, "acceptance.run");
    });
  });

  it.each(["wait", "signal"] as const)("records an actual %s failure without passing dependants", { timeout: 120_000 }, async (mode) => {
    await withSandbox(async (sandbox) => {
      const fixture = await makeFixture(sandbox, 1);
      const plan = await configure(fixture, { unit_engine: { mode, waitMs: 2_000, timeoutMs: mode === "wait" ? 150 : 10_000 } });
      const outcome = await run(fixture, plan);
      const actual = outcome.evidence.find(({ runId }) => runId === "unit_engine")!;
      expect(outcome).toMatchObject({ ran: true, passed: false });
      expect(actual).toMatchObject({ status: "failed", startedAt: expect.any(String), finishedAt: expect.any(String), logRef: null });
      if (mode === "wait") {
        expect(actual.reason).toMatch(/timeout|exceeded/i);
        expect(fs.existsSync(path.join(fixture.project.cwd, "completed-unit_engine"))).toBe(false);
      } else if (process.platform === "win32" && actual.signal === null) {
        expect(actual.exitCode).not.toBeNull();
        expect(actual.exitCode).not.toBe(0);
      } else {
        expect(actual).toMatchObject({ signal: "SIGTERM", exitCode: null });
        expect(actual.reason).toContain("SIGTERM");
      }
      for (const item of outcome.evidence.filter(({ runId }) => runId.startsWith("root_"))) {
        expect(item).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null, exitCode: null,
          signal: null, logRef: null, reason: expect.stringMatching(/prerequisite/i) });
      }
      expect(events(fixture).some(({ runId }) => runId.startsWith("root_"))).toBe(false);
      if (mode === "signal") assertRunEvents(fixture, plan, [], ["quality_root", "unit_engine"]);
      await assertRecordedRuns(fixture, plan, outcome, "acceptance.run");
    });
  });

  it("distinguishes OS startup rejection from a started process and an actual exit code", { timeout: 120_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const fixture = await makeFixture(sandbox, 1);
      const executable = path.join(fixture.project.cwd, "not-an-executable.exe");
      fs.writeFileSync(executable, "An ordinary file with no executable format.\n", { mode: 0o600 });
      const input = await planInput(fixture);
      await replaceCommands(fixture, input, ({ id, command }) => id === "quality_root" ? { ...command, executable, args: [] } : command);
      const plan = await savePlan(fixture, input, "OS startup rejection");
      const outcome = await run(fixture, plan);
      expect(outcome).toMatchObject({ ran: false, passed: false, exitCode: null });
      const actual = outcome.evidence.find(({ runId }) => runId === "quality_root");
      expect(actual).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null, exitCode: null, signal: null,
        logRef: null, reason: expect.stringMatching(/start|spawn|executable/i) });
      expect(events(fixture)).toEqual([]);
      await assertRecordedRuns(fixture, plan, outcome, "acceptance.run");
    });
  });

  it("keeps direct executable argv, Unicode output and observer failures tied to real results", { timeout: 120_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const fixture = await makeFixture(sandbox, 1);
      const input = await planInput(fixture, {
        root_dogfood: { stdoutCount: 8192, stderrCount: 4096, env: { AIT_TEST_MARKER: "private child value" } },
      });
      const literalArgv = ["--assert-literal-argv", "two words", "a&b"];
      await replaceCommands(fixture, input, ({ command }) => ({ ...command, args: [...command.args, ...literalArgv] }));
      const plan = await savePlan(fixture, input, "direct executable literal argv and Unicode output");
      const originalPlan = canonicalTestData(plan);
      const planPath = path.join(fixture.project.metaRoot, "acceptance", VERSION, "plan.local.json");
      const planBytes = fs.readFileSync(planPath);
      const observed: Protocol.Progress[] = [];
      const outcome = data(await Acceptance.runAcceptance({ project: fixture.project, plan, onProgress: (event) => {
        observed.push(event);
        throw new Error("observer-only failure");
      } }), "ordinary run survives a throwing observer");
      assertRealEvidence(outcome, plan);
      expect(observed.map(({ status }) => status)).toEqual(["started", "completed"]);
      assertRunEvents(fixture, plan, []);
      expect(events(fixture).find(({ runId }) => runId === "root_dogfood")).toMatchObject({
        cwd: fixture.project.cwd, marker: "private child value",
      });
      const { ledger } = await assertRecordedRuns(fixture, plan, outcome, "acceptance.run");
      const unicodeResult = outcome.evidence.find(({ runId }) => runId === "root_dogfood")!;
      const saved = Buffer.from(ledger.records.find(({ id }) => id === unicodeResult.id)!.payload).toString("utf8");
      expect(saved).not.toContain("stdout α 中文");
      expect(saved).not.toContain("stderr β 单独");
      expect(data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "ordinary saved callback result").check.passed).toBe(true);
      expect(canonicalTestData(plan)).toBe(originalPlan);
      expect(fs.readFileSync(planPath)).toEqual(planBytes);
      expect(data(await Acceptance.readAcceptanceSources({ project: fixture.project, version: VERSION, configuredRuns: plan.runs }),
        "unchanged actual direct execution sources")).toEqual(plan.sources);
      for (const { command } of plan.runs) {
        expect(command.executable).toBe(process.execPath);
        expect(command.args.slice(-literalArgv.length)).toEqual(literalArgv);
      }
      const [first, ...remaining] = plan.runs;
      const configuredRuns = [{ ...first!, command: { ...first!.command, env: { AIT_TEST_SECRET: "fixture-only-not-a-secret" } } }, ...remaining];
      const rejected = await Acceptance.readAcceptanceSources({ project: fixture.project, version: VERSION, configuredRuns });
      expect(rejected).toMatchObject({ ok: false, code: "ACCEPTANCE_PLAN_INVALID", details: { effect: "none" } });
      expect(JSON.stringify(rejected)).not.toContain("fixture-only-not-a-secret");
    });
  });

  it("distinguishes valid, skipped, empty and malformed runner reports with one file-level fixture", { timeout: 120_000 }, async () => {
    const passedReport = {
      numTotalTestSuites: 1, numPassedTestSuites: 1, numFailedTestSuites: 0, numPendingTestSuites: 0,
      numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true,
      testResults: [{ name: "file-fixture.test.cjs", status: "passed", assertionResults: [{ fullName: "checks fixture sum", status: "passed" }] }],
    };
    const pendingReport = { ...passedReport, numPassedTests: 0, numPendingTests: 1,
      testResults: [{ name: "pending.test.cjs", status: "passed", assertionResults: [{ fullName: "explicitly pending scenario", status: "pending" }] }],
    };
    const emptyReport = { ...passedReport, numTotalTests: 0, numPassedTests: 0,
      testResults: [{ name: "empty.test.cjs", status: "passed", assertionResults: [] }],
    };
    const failedReport = { ...passedReport, numPassedTestSuites: 0, numFailedTestSuites: 1,
      numPassedTests: 0, numFailedTests: 1, success: false,
      testResults: [{ name: "failed.test.cjs", status: "failed", assertionResults: [{ fullName: "reported failing assertion", status: "failed" }] }],
    };
    const { numPendingTests: _missing, ...missingPendingCount } = passedReport;
    const todoTapReport = "TAP version 13\nnot ok 1 - pending assertion # TODO fixture todo\n1..1\n";
    const tapExitCode = 17;
    const cases: { id: string; behavior: Behavior; status: Acceptance.Evidence["status"]; reason: RegExp | null; exitCode?: number }[] = [
      { id: "plain_wording", behavior: { mode: "text_skipped" }, status: "passed", reason: null },
      { id: "tap_positive", behavior: { stdout: "TAP version 13\nok 1 - real assertion\n1..1\n" }, status: "passed", reason: null },
      { id: "tap_directive", behavior: { mode: "tap_skip" }, status: "skipped", reason: /skipped/i },
      { id: "tap_todo", behavior: { stdout: todoTapReport }, status: "skipped", reason: /todo/i },
      { id: "tap_todo_nonzero", behavior: { mode: "exit", exitCode: tapExitCode, stdout: todoTapReport },
        status: "failed", reason: /exited with 17/i, exitCode: tapExitCode },
      { id: "tap_todo_with_failure", behavior: { stdout: "TAP version 13\nnot ok 1 - real failure\nnot ok 2 - pending assertion # TODO fixture todo\n1..2\n" },
        status: "failed", reason: /TAP.*failed test/i },
      { id: "tap_todo_with_bailout", behavior: { stdout: "TAP version 13\nnot ok 1 - pending assertion # TODO fixture todo\nBail out! fixture cannot continue\n" },
        status: "failed", reason: /TAP.*failed test|Bail out/i },
      { id: "tap_no_collection", behavior: { mode: "tap_empty" }, status: "failed", reason: /zero collected/i },
      { id: "json_complete", behavior: { mode: "json", reporter: "split", report: passedReport }, status: "passed", reason: null },
      { id: "json_structured_skip", behavior: { mode: "json", reporter: "joined", report: pendingReport }, status: "skipped", reason: /pending/i },
      { id: "json_empty_joined", behavior: { mode: "json", reporter: "joined", report: {} }, status: "failed", reason: /statistic/i },
      { id: "json_empty_split", behavior: { mode: "json", reporter: "split", report: {} }, status: "failed", reason: /statistic/i },
      { id: "json_zero_collected", behavior: { mode: "json", reporter: "joined", report: emptyReport }, status: "failed", reason: /zero collected/i },
      { id: "json_missing_count", behavior: { mode: "json", reporter: "joined", report: missingPendingCount }, status: "failed", reason: /numPendingTests/ },
      { id: "json_string_count", behavior: { mode: "json", reporter: "joined", report: { ...passedReport, numTotalTests: "1" } }, status: "failed", reason: /numTotalTests/ },
      { id: "json_negative_count", behavior: { mode: "json", reporter: "joined", report: { ...passedReport, numTotalTests: -1 } }, status: "failed", reason: /numTotalTests/ },
      { id: "json_explicit_failure", behavior: { mode: "json", reporter: "split", report: failedReport }, status: "failed", reason: /explicitly reports failed/i },
      { id: "json_over_budget", behavior: { mode: "json", reporter: "joined", reportPadding: 17 * 1024 * 1024,
        report: { numTotalTests: 1, numPendingTests: 0, numFailedTests: 0, testResults: [], success: true } },
        status: "failed", reason: /budget|verify|unverif/i },
    ];
    await withSandbox(async (sandbox) => {
      // All report cases use the same two managed files and one configured plan.
      const fixture = await makeFixture(sandbox, 1, cases.map(({ id }) => id));
      const plan = await configure(fixture, Object.fromEntries(cases.map(({ id, behavior }) => [id, behavior])));
      const outcome = await run(fixture, plan);
      expect(outcome).toMatchObject({ ran: true, passed: false, exitCode: tapExitCode });
      assertRunEvents(fixture, plan, []);
      const facts = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }), "current report classifications");
      expect(facts.records.check.passed).toBe(false);
      for (const { id, status, reason, exitCode = 0 } of cases) {
        const evidence = outcome.evidence.find(({ runId }) => runId === id)!;
        expect(evidence, id).toMatchObject({ status, exitCode, signal: null, logRef: null,
          startedAt: expect.any(String), finishedAt: expect.any(String) });
        if (reason === null) expect(evidence.reason, id).toBeNull();
        else expect(evidence.reason, id).toMatch(reason);
        expect(facts.records.evidence.find((entry) => entry.id === evidence.id), id).toEqual(evidence);
      }
      await assertRecordedRuns(fixture, plan, outcome, "acceptance.run");
    });
  });

  it.skipIf(process.platform !== "win32")("honors quoted Windows shell paths, literal arguments, builtins and real exits", { timeout: 180_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const fixture = await makeFixture(sandbox, 1);
      const toolDirectory = path.join(fixture.base, "node runtime 空格 space");
      fs.mkdirSync(toolDirectory);
      const executable = path.join(toolDirectory, "node.exe");
      fs.copyFileSync(process.execPath, executable);
      const toolHash = digest(fs.readFileSync(executable));
      expect(executable).toContain(" ");
      expect(toolHash).toBe(digest(fs.readFileSync(process.execPath)));
      const shell = path.resolve(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
      for (const exitCode of [0, 23]) {
        const input = await planInput(fixture);
        const markers = new Map<string, string>();
        const runs = input.configuredRuns.map((run) => {
          const script = run.command.args[0]!;
          expect(script).toContain(" ");
          const shellMarker = path.join(fixture.project.cwd, "shell-" + exitCode + "-" + run.id + ".txt");
          markers.set(run.id, shellMarker);
          const command = '"' + executable + '" "' + script + '" "' + run.id + '" "{}" "--assert-literal-argv" "two words" "a&b"' +
            ' && echo native-shell-' + run.id + ' > "' + shellMarker + '"' +
            (exitCode !== 0 && run.id === "root_dogfood" ? " && exit /b " + exitCode : "");
          return { id: run.id, testChunkId: run.target, command, after: [...run.after], timeoutMs: 20_000 };
        });
        const publicPlan: Acceptance.NormalizedPublicAcceptancePlan = { protocol: "spec-evolution/1", version: VERSION, runs };
        const shellArgs = new Map(runs.map(({ id, command }) => [id, ["/d", "/s", "/c", command]]));
        await replaceCommands(fixture, input, ({ id }) => ({ executable: shell, args: shellArgs.get(id)!, cwd: fixture.project.cwd, timeoutMs: 20_000 }));
        const plan = await savePlan(fixture, input, "real quoted Windows shell commands", publicPlan);
        const originalPlan = canonicalTestData(plan);
        const planPath = path.join(fixture.project.metaRoot, "acceptance", VERSION, "plan.local.json");
        const planBytes = fs.readFileSync(planPath);
        const before = events(fixture);
        const outcome = await run(fixture, plan);
        expect(outcome).toMatchObject({ ran: true, passed: exitCode === 0, exitCode });
        for (const evidence of outcome.evidence) {
          const requestedFailure = exitCode !== 0 && evidence.runId === "root_dogfood";
          expect(evidence).toMatchObject({ status: requestedFailure ? "failed" : "passed", exitCode: requestedFailure ? exitCode : 0,
            startedAt: expect.any(String), finishedAt: expect.any(String), signal: null, logRef: null,
            sourceFingerprint: plan.runFingerprints.find(({ runId }) => runId === evidence.runId)!.fingerprint });
          expect(fs.readFileSync(markers.get(evidence.runId)!, "utf8").trim()).toBe("native-shell-" + evidence.runId);
        }
        assertRunEvents(fixture, plan, before);
        await assertRecordedRuns(fixture, plan, outcome, "acceptance.run");
        expect(canonicalTestData(plan)).toBe(originalPlan);
        expect(fs.readFileSync(planPath)).toEqual(planBytes);
        const shown = data(await Acceptance.readAcceptanceView({ project: fixture.project, version: VERSION }), "exact public shell plan after execution");
        expect(shown.publicPlan).toEqual(publicPlan);
        expect(shown.plan?.fingerprint).toBe(plan.fingerprint);
        for (const actual of shown.plan!.runs) expect(actual.command.args).toEqual(shellArgs.get(actual.id));
        expect(data(await Acceptance.readAcceptanceSources({ project: fixture.project, version: VERSION, configuredRuns: plan.runs }),
          "unchanged actual Windows execution sources")).toEqual(plan.sources);
        expect(digest(fs.readFileSync(executable))).toBe(toolHash);
      }
    });
  });
});
