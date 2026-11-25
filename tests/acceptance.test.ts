// [TDD]-acceptance_tests: real lifecycle, independent TEST runs, and ordinary evidence.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

import { executeOperation } from "../src/api/operations.js";
import type { AcceptancePlan, AcceptanceStatus, VersionConfirmResult } from "../src/api/types.js";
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

// Only substitute the topology input. TEST processes themselves always run.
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
function git(cwd: string, args: string[], environment: NodeJS.ProcessEnv = process.env): string {
  const result = spawnSync("git", args, { cwd, env: { ...environment, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8", windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`Fixture git ${args.join(" ")}: ${result.stderr || result.error}`);
  return result.stdout.trim();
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
interface ChildFinish { runId: string; nonce: string; finishedAt: number; }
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
async function withSandbox<T>(work: (sandbox: Sandbox) => Promise<T>,
  allocate: () => string = () => fs.mkdtempSync(path.join(os.tmpdir(), "ait-acceptance-test-"))): Promise<T> {
  if (fixtureInProgress || fixtureTimedOut) throw new Error("A previous timed-out fixture is still active; its environment must be preserved");
  const base = allocate();
  fixtureInProgress = true;
  const home = path.join(base, "home"); const cwd = path.join(base, "project 空格 space");
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  const docsRoot = path.join(cwd, "project-docs", "docs"), metaRoot = path.join(cwd, "project-docs", ".meta");
  const project = { cwd, docsRoot, metaRoot };
  const observation: SandboxObservation = { base, home, cwd, completed: false, settled: false, retained: false };
  currentSandboxes.push(observation);
  const overrides: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
    GIT_AUTHOR_NAME: "acceptance-fixture", GIT_AUTHOR_EMAIL: "acceptance@localhost", GIT_COMMITTER_NAME: "acceptance-fixture", GIT_COMMITTER_EMAIL: "acceptance@localhost" };
  const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE"];
  const previous = new Map([...Object.keys(overrides), ...cleared].map((key) => [key, process.env[key]]));
  const homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home); syncBuiltinESMExports();
  Object.assign(process.env, overrides); for (const key of cleared) delete process.env[key];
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
function graph(): Specs.GraphDelta { return { nodes: { set: [], remove: [] }, add: [], remove: [], artifactBindings: { set: [], removeOwners: [] },
  testCoverage: { set: [], removeTests: [] }, interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } }; }
function node(chunk: string, file: string, layer: Protocol.Layer, containingChunk: string | null, role: Specs.NodeFact["role"]): Specs.NodeFact {
  return { id: chunk, file, layer, containingChunk, role };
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

function directModuleCoverage(module: Module, childTests: string[] = [], unitTargets: string[] = []): Specs.TestCoverage {
  return { test: module.test, kind: "module", subjects: [module.responsibility], testTdds: [], childTests, unitTargets,
    requiredRuns: module.runs.map((id) => ({ id, scenario: module.responsibility })) };
}

async function openFixtureDesign(sandbox: Sandbox, depth: 1 | 3, rootRuns: string[], format: FixtureGraph): Promise<Fixture> {
  const baseline = await initialize(sandbox, format);
  const modules = moduleDefinitions(depth, rootRuns);
  if (format === "ait-specgraph/2") modules.at(-1)!.runs.push("module_leaf_contract");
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
      change.testCoverage.set.push(directModuleCoverage(current));
      if (parent !== undefined) change.testCoverage.set.push(directModuleCoverage(parent, [current.test]));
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
    const artifact = path.join(fixture.project.cwd, target!); fs.mkdirSync(path.dirname(artifact), { recursive: true }); fs.writeFileSync(artifact, content!);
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
];

function directTestProgram(scenarios: Record<string, string>): string {
  return [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const assert = require('node:assert/strict');",
    "const { randomUUID } = require('node:crypto');",
    "const runId = process.argv[2];",
    "const checks = {",
    ...Object.entries(scenarios).map(([id, body]) => JSON.stringify(id) + ": async () => { " + body + " },"),
    "};",
    "assert.ok(Object.hasOwn(checks, runId), 'this file owns the requested run');",
    "const cwd = process.cwd();",
    "const testFile = path.relative(cwd, __filename).split(path.sep).join('/');",
    "const event = { runId, testFile, pid: process.pid, nonce: randomUUID(), cwd, marker: null, startedAt: Date.now() };",
    "fs.appendFileSync(path.join(cwd, 'run-events.jsonl'), JSON.stringify(event) + '\\n');",
    "process.once('exit', () => {",
    "  const finish = { runId, nonce: event.nonce, finishedAt: Date.now() };",
    "  fs.appendFileSync(path.join(cwd, 'run-finishes.jsonl'), JSON.stringify(finish) + '\\n');",
    "});",
    "(async () => {",
    "  if (fs.existsSync(path.join(cwd, 'skip-' + runId))) {",
    "    process.stdout.write('TAP version 13\\nok 1 - direct check # SKIP fixture condition\\n1..1\\n');",
    "    return;",
    "  }",
    "  await checks[runId]();",
    "  if (fs.existsSync(path.join(cwd, 'fail-' + runId))) {",
    "    process.stderr.write('controlled direct module failure\\n');",
    "    process.exitCode = 23;",
    "  }",
    "})().catch((error) => { console.error(error); process.exitCode = 1; });",
    "",
  ].join("\n");
}

async function makeDirectFixture(sandbox: Sandbox): Promise<Fixture> {
  const fixture = await openFixtureDesign(sandbox, 3, ["root_dogfood", "root_system_contract"], "ait-specgraph/2");
  const [root, parent, leaf] = fixture.modules as [Module, Module, Module];
  const unitTargets: string[] = [];
  const tddScopes: Parameters<typeof reviewLayer>[0]["scope"][] = [];
  const products: { owner: string; file: string; target: string; content: string }[] = [];
  for (const { owner, file, target, run, test, program, assertion } of DIRECT_IMPLEMENTATIONS) {
    const unit = owner + ":TEST";
    const scope = { kind: "tdd", file, parent: leaf.responsibility } as const;
    tddScopes.push(scope);
    unitTargets.push(unit);
    const change = graph();
    change.nodes.set.push(node(owner, file, "tdd", null, "root"), node(unit, file, "tdd", owner, "test"));
    change.add.push({ src: leaf.responsibility, dst: owner, rel: "details" });
    change.artifactBindings.set.push({ owner, target }, { owner: unit, target: test });
    change.testCoverage.set.push({ test: unit, kind: "unit", subjects: [owner], testTdds: [], childTests: [], unitTargets: [],
      requiredRuns: [{ id: run, scenario: null }] }, directModuleCoverage(leaf, [], [...unitTargets]));
    await apply(fixture, "tdd", scope, { graph: change, decisions: [
      add(owner, file, tddChunk(owner, target, "普通制品完整设计"), null),
      add(unit, file, tddChunk(unit, test, "TEST 文件级单元验证"), owner),
    ] });
    products.push({ owner, file, target, content: program });
  }

  // The effective FSD confirmation must cover the leaf's actual TDD TESTs.
  data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "reopen for the actual leaf coverage");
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
      owner: owner + ":TEST", file, target: test, content: directTestProgram({ [run]: assertion }),
    })),
    { owner: leaf.test, file: leaf.file, target: leaf.artifact, content: directTestProgram({
      module_leaf: "const { sum } = require('../src/engine.cjs'); const normalize = require('../src/normalizer.cjs'); assert.equal(normalize('  total ' + sum(-3, 3) + ' '), 'total 0');",
      module_leaf_contract: "const { layer2 } = require('../src/engine.cjs'); assert.equal(await layer2('input'), 'ok'); await assert.rejects(layer2(42), { code: 'USAGE_ERROR' });",
    }) },
    { owner: parent.test, file: parent.file, target: parent.artifact, content: directTestProgram({
      module_parent: "const { sum, layer1 } = require('../src/engine.cjs'); assert.equal(await layer1('input'), 'ok'); assert.equal(sum(sum(1, 2), 4), 7); await assert.rejects(layer1(42), { code: 'USAGE_ERROR' });",
    }) },
    { owner: root.test, file: root.file, target: root.artifact, content: directTestProgram({
      root_dogfood: "const { sum, layer0 } = require('../src/engine.cjs'); assert.deepEqual([await layer0('input'), sum(3, 4)], ['ok', 7]);",
      root_system_contract: "const { layer0 } = require('../src/engine.cjs'); await assert.rejects(layer0('io-failure'), { code: 'READ_FAILED' });",
    }) },
  ];
  const artifacts = [...products, ...tests];
  for (const { owner, file, target, content } of artifacts) {
    const prepared = data(await prepareGeneration({ project: fixture.project, owner }), "prepare direct owner " + owner);
    if (prepared.mode !== "prepare") throw new Error("Expected a generation delivery for " + owner);
    expect(prepared.delivery.record).toMatchObject({ owner, ownerFile: file, target });
    const output = path.join(fixture.project.cwd, target);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, content);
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
      base = fs.mkdtempSync(path.join(parent, "ait-acceptance-test-"));
    } else {
      fs.mkdirSync(base);
    }
    return base;
  });
}

const rootFixture = fixtureTemplate(async () => undefined, 1);
const layeredFixture = fixtureTemplate(async () => undefined, 3);

async function withFixture<T>(work: (fixture: Fixture) => Promise<T>, depth: 1 | 3 = 1): Promise<T> {
  return (depth === 1 ? rootFixture : layeredFixture)(work);
}
function readTrace<T>(file: string): T[] {
  return fs.readFileSync(file, "utf8").trimEnd().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as T);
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
    const behavior = behaviors[run.id] ?? {};
    return { id: run.id, target: target.id, testTdd: run.testTdd, scenario: run.scenario, after: [], command: {
      executable: process.execPath, args: [path.join(fixture.project.cwd, artifact.target), run.id, JSON.stringify(behavior),
        ...(behavior.reporter === "joined" ? ["--reporter=json"] : behavior.reporter === "split" ? ["--reporter", "json"] : [])],
      cwd: fixture.project.cwd, timeoutMs: behavior.timeoutMs ?? (behavior.mode === "wait" ? 150 : 10_000),
      ...(behavior.env === undefined ? {} : { env: behavior.env }),
    } };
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
function readPhysicalCoreCount(): number {
  const options = { encoding: "utf8", windowsHide: true } as const;
  if (process.platform === "win32") {
    const powershell = path.join(process.env.SystemRoot ?? "C:\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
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

async function configureSchedule(fixture: Fixture, settings: Record<string, { after?: string[]; delayMs?: number; timeoutMs?: number }>): Promise<Acceptance.Plan> {
  const input = await planInput(fixture);
  const runs = input.configuredRuns.map((run) => {
    const { after = [], delayMs = 0, timeoutMs = 30_000 } = settings[run.id] ?? {};
    const args = [process.execPath, run.command.args[0]!, run.id, "{}", "--continuity-control", "--schedule-probe", "--schedule-delay=" + delayMs];
    return { id: run.id, testChunkId: run.target, after, timeoutMs, command: args.map((arg) => '"' + arg + '"').join(" ") };
  });
  await executeOperation(fixture.project.cwd, "acceptance.set", { command: "managed scheduling fixtures",
    plan: { protocol: "spec-evolution/1", version: VERSION, runs } });
  const configured = data(await Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "configured scheduling plan");
  expect(configured.check.passed).toBe(true);
  expect(configured.plan).not.toBeNull();
  return configured.plan!;
}

function publicConfirm(fixture: Fixture): Promise<VersionConfirmResult> {
  return executeOperation(fixture.project.cwd, "version.confirm", { version: VERSION }) as Promise<VersionConfirmResult>;
}

function childIntervals(fixture: Fixture, started: Event[], evidence: Acceptance.Evidence[]) {
  const finishFile = path.join(fixture.project.cwd, "run-finishes.jsonl");
  const finishes = readTrace<ChildFinish>(finishFile);
  const intervals = new Map<string, { start: number; finish: number }>();
  for (const event of started) {
    const saved = evidence.find(({ runId }) => runId === event.runId)!;
    const finished = finishes.filter(({ nonce }) => nonce === event.nonce);
    expect(finished, event.runId).toHaveLength(1);
    expect(finished[0]!.runId).toBe(event.runId);
    expect(event.cwd).toBe(fixture.project.cwd);
    expect(event.startedAt).toBeGreaterThanOrEqual(Date.parse(saved.startedAt!));
    expect(finished[0]!.finishedAt).toBeGreaterThanOrEqual(event.startedAt!);
    expect(finished[0]!.finishedAt).toBeLessThanOrEqual(Date.parse(saved.finishedAt!));
    intervals.set(event.runId, { start: event.startedAt!, finish: finished[0]!.finishedAt });
  }
  return intervals;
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
  const records = await assertRecordedRuns(fixture, plan, confirmation.acceptance, "version.confirm");
  const completed = events(fixture);
  const saved = data(await VersionOwner.readFinalConfirmation({ project: fixture.project, version: plan.version }), "read saved continuity confirmation");
  expect(saved?.result.acceptance).toEqual(confirmation.acceptance);
  expect(data(await mergeVersion({ project: fixture.project, version: plan.version, accepted: true,
    confirmationToken: confirmation.confirmationToken }), "merge current confirmed version").merged).toBe(true);
  expect(events(fixture)).toEqual(completed);
  return { confirmation, records };
}
interface ReferencePointer { version: string; recordId: string; payloadHash: string; }
interface ReferencePayload { schema: "acceptance-reference/1"; source: ReferencePointer; original: ReferencePointer;
  runId: string; target: string; sourceFingerprint: string; materialFingerprint: string; logSha256: string; }
interface ResultPayload { schema: "ait-acceptance-result/1"; evidence: Acceptance.Evidence; command: Acceptance.Command;
  materialFingerprint: string; }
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
function evidenceByRun<T extends { runId: string }>(evidence: T[]): T[] {
  return [...evidence].sort((left, right) => left.runId.localeCompare(right.runId));
}
function archivedRecordFile(project: Protocol.ProjectContext, ledger: Registry.LedgerSnapshot<string>, recordId: string): string {
  return path.join(project.cwd, path.dirname(ledger.index.path), "records", digest(recordId) + ".json");
}
// Adapt an isolated copy of genuine merged results to the historical storage format.
// Preserve the actual execution and material sources while removing the round binding.
function replaceArchivedPayload(project: Protocol.ProjectContext, ledger: Registry.LedgerSnapshot<string>, recordId: string,
  payload: unknown): { payloadHash: string; restore: () => void } {
  const file = archivedRecordFile(project, ledger, recordId), indexFile = path.join(project.cwd, ledger.index.path);
  const recordBytes = fs.readFileSync(file), indexBytes = fs.readFileSync(indexFile);
  const envelope = JSON.parse(recordBytes.toString("utf8")) as {
    record: { id: string; payloadBase64: string; payloadHash: string; manifest: Registry.Manifest };
  };
  const index = JSON.parse(indexBytes.toString("utf8")) as { records: { id: string; sha256: string }[] };
  expect(envelope.record.id).toBe(recordId);
  const payloadBytes = Buffer.from(canonicalTestData(payload) + "\n");
  const payloadHash = digest(payloadBytes);
  envelope.record.payloadBase64 = payloadBytes.toString("base64");
  envelope.record.payloadHash = payloadHash;
  const { policyVersion, sources } = envelope.record.manifest;
  envelope.record.manifest = data(Registry.bindSources({ policyVersion,
    sources: sources.filter(({ kind, id }) => kind !== "command" || !id.startsWith(ROUND_SOURCE_PREFIX)),
  }), "bind archived execution sources");
  const updated = Buffer.from(canonicalTestData(envelope) + "\n");
  index.records.find((entry) => entry.id === recordId)!.sha256 = digest(updated);
  fs.writeFileSync(file, updated);
  fs.writeFileSync(indexFile, canonicalTestData(index) + "\n");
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
  fs.writeFileSync(file, canonicalTestData(value) + "\n");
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
  expect(tree(directory).filter(([name]) => name.startsWith("logs/") || /\.log$/i.test(name))).toEqual([]);
}
async function assertRecordedRuns(fixture: Fixture, plan: Acceptance.Plan, outcome: Pick<Acceptance.Outcome, "evidence">,
  purpose: RoundPurpose) {
  const ledger = data(await Registry.readRecords({ project: fixture.project, version: plan.version, kind: "acceptance" }), "ordinary structured results");
  const codeSources = plan.sources.artifacts.map(({ path: file }) => ({ path: file,
    sha256: digest(fs.readFileSync(path.join(fixture.project.cwd, file))),
  })).sort((left, right) => left.path.localeCompare(right.path));
  const codeFingerprint = digest(canonicalTestData(codeSources));
  const payloads = new Map<string, ResultPayload>();
  const roundFacts: RecordedRound[] = [];
  for (const evidence of outcome.evidence) {
    const record = ledger.records.find((entry) => entry.id === evidence.id)!;
    const run = plan.runs.find((entry) => entry.id === evidence.runId)!;
    const payload = resultPayload(record);
    expect(payload).toEqual({ schema: "ait-acceptance-result/1", evidence, command: run.command,
      materialFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const round = recordedRound(record);
    expect(round).toMatchObject({ purpose, codeFingerprint });
    roundFacts.push(round);
    expect(evidence.logRef).toBeNull();
    expect(record.manifest.sources).toContainEqual(expect.objectContaining({ kind: "command", id: "acceptance-run:" + run.id, sha256: evidence.sourceFingerprint }));
    const artifactSources = record.manifest.sources.filter((entry) => entry.kind === "artifact");
    const testArtifact = run.targetFile ?? fixture.modules.find((entry) => entry.testFile === run.testTdd)!.artifact;
    expect(artifactSources.map((entry) => entry.id)).toContain(testArtifact);
    for (const source of artifactSources) expect(plan.sources.artifacts).toContainEqual({ path: source.id, sha256: source.sha256 });
    payloads.set(run.id, payload);
  }
  expect(ledger.records.every((record) => resultPayload(record).schema === "ait-acceptance-result/1")).toBe(true);
  expect(roundFacts).toHaveLength(plan.runs.length);
  for (const facts of roundFacts) expect(facts).toEqual(roundFacts[0]);
  assertNoLogs(fixture, plan.version);
  return { ledger, payloads, round: roundFacts[0]! };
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
    });
  });

  it("generated fixture programs execute real contract assertions and observable failure exits", { timeout: 120_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const script = path.join(sandbox.project.cwd, "tests", "root.test.cjs");
      fs.mkdirSync(path.dirname(script)); fs.mkdirSync(path.join(sandbox.project.cwd, "src"));
      fs.writeFileSync(path.join(sandbox.project.cwd, IMPL_ARTIFACT), IMPLEMENTATION); fs.writeFileSync(script, TEST_PROGRAM);
      const passed = spawnSync(process.execPath, [script, "quality_root", "{}"], { cwd: sandbox.project.cwd, env: { ...process.env }, encoding: "utf8", windowsHide: true });
      const failed = spawnSync(process.execPath, [script, "quality_root", JSON.stringify({ mode: "exit", exitCode: 23 })], { cwd: sandbox.project.cwd, env: { ...process.env }, encoding: "utf8", windowsHide: true });
      expect(passed.status).toBe(0); expect(passed.stdout).toContain("assertions=passed"); expect(failed.status).toBe(23); expect(failed.stderr).toContain("requested failure");
      expect(events(sandbox)).toHaveLength(2); expect(new Set(events(sandbox).map((entry) => entry.nonce)).size).toBe(2);
      expect(fs.existsSync(sandbox.project.metaRoot)).toBe(false);
    });
  });
});

describe("unit_acceptance_engine", () => {
  it("bounds real confirmation processes by physical cores and fills a free slot", { timeout: 240_000 }, async () => {
    const rootRuns = ["root_a_fast", "root_b_slow", "root_c_refill", "root_d_join"];
    await withSandbox(async (sandbox) => {
      const fixture = await makeFixture(sandbox, 1, rootRuns);
      const plan = await configureSchedule(fixture, {
        root_a_fast: { delayMs: 750 }, root_b_slow: { delayMs: 2_500 }, root_c_refill: { delayMs: 450 },
        root_d_join: { after: ["root_a_fast", "root_b_slow"] },
      });
      expect(plan.runs.map(({ id }) => id)).toEqual(["quality_root", "unit_engine", ...rootRuns]);
      for (const cores of [1, 2]) {
        const before = events(fixture);
        processorTopology.cores = cores;
        try {
          const outcome = await assertPublicConfirmation(fixture, plan, await publicConfirm(fixture));
          assertRunEvents(fixture, plan, before, undefined, cores === 1 ? "serial" : "parallel");
          const intervals = childIntervals(fixture, events(fixture).slice(before.length), outcome.evidence);
          const fast = intervals.get("root_a_fast")!;
          const slow = intervals.get("root_b_slow")!;
          const refill = intervals.get("root_c_refill")!;
          const join = intervals.get("root_d_join")!;
          expect(peakRunning([...intervals.values()])).toBe(cores);
          const recordedIntervals = outcome.evidence.map(({ startedAt, finishedAt }) => ({ start: Date.parse(startedAt!), finish: Date.parse(finishedAt!) }));
          expect(peakRunning(recordedIntervals)).toBe(cores);
          expect(join.start).toBeGreaterThanOrEqual(Math.max(fast.finish, slow.finish));
          if (cores === 1) {
            expect(slow.start).toBeGreaterThanOrEqual(fast.finish);
            expect(refill.start).toBeGreaterThanOrEqual(slow.finish);
          } else {
            expect(Math.max(fast.start, slow.start)).toBeLessThan(Math.min(fast.finish, slow.finish));
            expect(refill.start).toBeGreaterThanOrEqual(fast.finish);
            expect(refill.start).toBeLessThan(slow.finish);
            expect(slow.finish).toBeGreaterThan(fast.finish);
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
    const cases: { id: string; behavior: Behavior; status: Acceptance.Evidence["status"]; reason: RegExp | null }[] = [
      { id: "plain_wording", behavior: { mode: "text_skipped" }, status: "passed", reason: null },
      { id: "tap_positive", behavior: { stdout: "TAP version 13\nok 1 - real assertion\n1..1\n" }, status: "passed", reason: null },
      { id: "tap_directive", behavior: { mode: "tap_skip" }, status: "skipped", reason: /skipped/i },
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
    ];
    await withSandbox(async (sandbox) => {
      // All report cases use the same two managed files and one configured plan.
      const fixture = await makeFixture(sandbox, 1, cases.map(({ id }) => id));
      const plan = await configure(fixture, Object.fromEntries(cases.map(({ id, behavior }) => [id, behavior])));
      const outcome = await run(fixture, plan);
      expect(outcome).toMatchObject({ ran: true, passed: false, exitCode: 0 });
      assertRunEvents(fixture, plan, []);
      const facts = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }), "current report classifications");
      expect(facts.records.check.passed).toBe(false);
      for (const { id, status, reason } of cases) {
        const evidence = outcome.evidence.find(({ runId }) => runId === id)!;
        expect(evidence, id).toMatchObject({ status, exitCode: 0, signal: null, logRef: null,
          startedAt: expect.any(String), finishedAt: expect.any(String) });
        if (reason === null) expect(evidence.reason, id).toBeNull();
        else expect(evidence.reason, id).toMatch(reason);
        expect(facts.records.evidence.find((entry) => entry.id === evidence.id), id).toEqual(evidence);
      }
      await assertRecordedRuns(fixture, plan, outcome, "acceptance.run");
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

type RunResult = Pick<Acceptance.Evidence, "runId" | "status" | "exitCode">;

function assertRunResults(evidence: Acceptance.Evidence[], expected: RunResult[], plan: Acceptance.Plan): void {
  expect(evidenceByRun(evidence.map(({ runId, status, exitCode }) => ({ runId, status, exitCode })))).toEqual(evidenceByRun(expected));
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
      expect(result, result.runId).toMatchObject({ startedAt: null, finishedAt: null, reason: expect.stringMatching(/prerequisite/i) });
    } else {
      expect(Date.parse(result.finishedAt!), result.runId).toBeGreaterThanOrEqual(Date.parse(result.startedAt!));
      if (result.status === "skipped") expect(result.reason, result.runId).toMatch(/skip/i);
      if (result.status === "failed") expect(result.reason, result.runId).toContain(String(result.exitCode));
    }
  }
}

describe("module_acceptance_acceptance_tests", () => {
  it("executes the directly bound unit, leaf, parent and root files as separate TEST runs", { timeout: 300_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const fixture = await makeDirectFixture(sandbox);
      const [root, parent, leaf] = fixture.modules as [Module, Module, Module];
      const expected = [
        ...DIRECT_IMPLEMENTATIONS.map(({ run, owner, test }) => ({
          id: run, target: owner + ":TEST", targetFile: test, scenario: null as string | null, prerequisites: [] as string[],
        })),
        { id: "module_leaf", target: leaf.test, targetFile: leaf.artifact, scenario: leaf.responsibility, prerequisites: ["unit_engine", "unit_normalizer"] },
        { id: "module_leaf_contract", target: leaf.test, targetFile: leaf.artifact, scenario: leaf.responsibility, prerequisites: ["unit_engine", "unit_normalizer"] },
        { id: "module_parent", target: parent.test, targetFile: parent.artifact, scenario: parent.responsibility, prerequisites: ["module_leaf", "module_leaf_contract"] },
        { id: "root_dogfood", target: root.test, targetFile: root.artifact, scenario: root.responsibility, prerequisites: ["module_parent"] },
        { id: "root_system_contract", target: root.test, targetFile: root.artifact, scenario: root.responsibility, prerequisites: ["module_parent"] },
      ];
      const orderedIds = expected.map(({ id }) => id);
      const publicShow = await executeOperation(fixture.project.cwd, "acceptance.show", {}) as { layered: AcceptanceStatus };
      expect(publicShow.layered).toMatchObject({ complete: false, plan: null, evidence: [] });
      expect(publicShow.layered.required_runs).toHaveLength(expected.length);
      expect(publicShow.layered.required_runs).toEqual(expect.arrayContaining(expected.map(({ id, target, scenario }) => ({
        id, test_chunk: target, scenario_chunk: scenario,
      }))));
      for (const run of publicShow.layered.required_runs) expect(run).not.toHaveProperty("test_tdd_root");
      failure(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "ACCEPTANCE_PLAN_REQUIRED");

      const configuredRuns: AcceptancePlan["runs"] = expected.map(({ id, target, targetFile }) => ({
        id, testChunkId: target, command: [process.execPath, path.join(fixture.project.cwd, targetFile), id]
          .map((arg) => '"' + arg + '"').join(" "), after: [], timeoutMs: 30_000,
      }));
      const savePlan = (runs: AcceptancePlan["runs"]) => executeOperation(fixture.project.cwd, "acceptance.set", {
        command: "explicit direct TEST commands", plan: { protocol: "spec-evolution/1", version: VERSION, runs },
      });
      for (const invalid of [configuredRuns.slice(1), [...configuredRuns, configuredRuns[0]!],
        configuredRuns.map((run) => run.id === "unit_engine" ? { ...run, after: ["module_parent"] } : run)]) {
        await expect(savePlan(invalid)).rejects.toMatchObject({ code: "ACCEPTANCE_PLAN_INVALID" });
      }
      expect(events(fixture)).toEqual([]);
      await savePlan(configuredRuns);
      const configured = data(await Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "direct TEST file plan");
      expect(configured.check).toMatchObject({ passed: true, issues: [] });
      if (configured.plan === null) throw new Error("Direct TEST plan was not saved");
      const { plan } = configured;
      expect(plan.runs.map(({ id, target, targetFile, scenario }) => ({ id, target, targetFile, scenario })))
        .toEqual(expected.map(({ prerequisites: _, ...run }) => run));
      expect(plan.after).toEqual(expected.map(({ id, prerequisites }) => ({ run: id, prerequisites })));
      for (const run of plan.runs) expect(run).not.toHaveProperty("testTdd");

      const leafFile = path.join(fixture.project.cwd, leaf.artifact);
      const leafBytes = fs.readFileSync(leafFile);
      fs.unlinkSync(leafFile); // Explicit missing-artifact fault inside the sandbox.
      try {
        const absent = failure(await Acceptance.readAcceptanceSources({ project: fixture.project, version: VERSION, configuredRuns: plan.runs }), "SOURCE_MISSING");
        expect(absent.error).toContain(leaf.artifact);
        failure(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }));
        expect(events(fixture)).toEqual([]);
      } finally {
        fs.writeFileSync(leafFile, leafBytes);
      }

      const skip = path.join(fixture.project.cwd, "skip-unit_normalizer");
      const fail = path.join(fixture.project.cwd, "fail-module_leaf");
      fs.writeFileSync(skip, "temporarily skip the bound unit\n");
      fs.writeFileSync(fail, "temporarily fail the bound leaf scene\n");
      await expect(publicConfirm(fixture)).rejects.toMatchObject({ code: "ACCEPTANCE_FAILED", details: { issues: expect.arrayContaining([
        expect.objectContaining({ code: "ACCEPTANCE_SKIPPED" }),
      ]) } });
      assertRunEvents(fixture, plan, [], ["unit_engine", "unit_normalizer"], "parallel");
      const skipped = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "direct skip and blocked successors");
      expect(skipped.check.passed).toBe(false);
      assertRunResults(skipped.evidence, [
        { runId: "unit_engine", status: "passed", exitCode: 0 },
        { runId: "unit_normalizer", status: "skipped", exitCode: 0 },
        ...orderedIds.slice(2).map((runId) => ({ runId, status: "not-run" as const, exitCode: null })),
      ], plan);
      const unitAttempt = childIntervals(fixture, events(fixture), skipped.evidence);
      const skippedRound = await assertRecordedRuns(fixture, plan, skipped, "version.confirm");

      fs.unlinkSync(skip);
      const beforeLeaf = events(fixture);
      await expect(publicConfirm(fixture)).rejects.toMatchObject({ code: "ACCEPTANCE_FAILED", details: { issues: expect.arrayContaining([
        expect.objectContaining({ code: "ACCEPTANCE_FAILED", message: expect.stringContaining("23") }),
      ]) } });
      assertRunEvents(fixture, plan, beforeLeaf, ["unit_normalizer", "module_leaf", "module_leaf_contract"], "parallel");
      const failed = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "direct leaf failure and blocked parent");
      const priorIds = new Set(skipped.evidence.map(({ id }) => id));
      const retryEvidence = failed.evidence.filter(({ id }) => !priorIds.has(id));
      expect(failed.check.passed).toBe(false);
      assertRunResults(retryEvidence, [
        { runId: "unit_normalizer", status: "passed", exitCode: 0 },
        { runId: "module_leaf", status: "failed", exitCode: 23 },
        { runId: "module_leaf_contract", status: "passed", exitCode: 0 },
        ...orderedIds.slice(4).map((runId) => ({ runId, status: "not-run" as const, exitCode: null })),
      ], plan);
      const leafAttempt = childIntervals(fixture, events(fixture).slice(beforeLeaf.length), retryEvidence);
      for (const runId of ["module_leaf", "module_leaf_contract"]) {
        expect(leafAttempt.get(runId)!.start, runId).toBeGreaterThanOrEqual(Math.max(
          unitAttempt.get("unit_engine")!.finish, leafAttempt.get("unit_normalizer")!.finish,
        ));
      }
      expect(data(await VersionOwner.readFinalConfirmation({ project: fixture.project, version: VERSION }), "blocked direct confirmation")).toBeNull();

      fs.unlinkSync(fail);
      const beforeParent = events(fixture);
      const retained = [...skipped.evidence, ...retryEvidence].filter(({ status }) => status === "passed");
      const confirmed = await assertPublicConfirmation(fixture, plan, await publicConfirm(fixture), retained);
      assertRunEvents(fixture, plan, beforeParent, ["module_leaf", "module_parent", "root_dogfood", "root_system_contract"], "parallel");
      for (const event of events(fixture)) {
        expect(event.cwd).toBe(fixture.project.cwd);
        expect(event.testFile).toBe(expected.find(({ id }) => id === event.runId)?.targetFile);
      }
      expect(new Set(events(fixture).map(({ testFile }) => testFile)).size).toBe(5);
      const finalAttempt = childIntervals(fixture, events(fixture).slice(beforeParent.length), confirmed.evidence);
      const intervals = new Map([...unitAttempt, ...leafAttempt, ...finalAttempt]);
      expect(intervals.size).toBe(expected.length);
      const byRun = new Map(confirmed.evidence.map((entry) => [entry.runId, entry]));
      for (const { id, prerequisites } of expected) {
        for (const prerequisite of prerequisites) {
          expect(Date.parse(byRun.get(id)!.startedAt!), id).toBeGreaterThanOrEqual(Date.parse(byRun.get(prerequisite)!.finishedAt!));
          expect(intervals.get(id)!.start, id).toBeGreaterThanOrEqual(intervals.get(prerequisite)!.finish);
        }
      }
      const recorded = await assertRecordedRuns(fixture, plan, confirmed, "version.confirm");
      expect(recorded.round).toEqual(skippedRound.round);
      const queried = data(await Acceptance.readAcceptanceView({ project: fixture.project, version: VERSION }), "query each direct result");
      expect(queried.check.passed).toBe(true);
      for (const entry of confirmed.evidence) expect(queried.evidence.find(({ id }) => id === entry.id)).toEqual(entry);
      for (const missing of ["module_parent", "root_system_contract"]) {
        expect(data(Acceptance.verifyAcceptance({ plan, currentFingerprint: plan.fingerprint,
          evidence: confirmed.evidence.filter(({ runId }) => runId !== missing) }), "incomplete direct TEST coverage").passed).toBe(false);
      }
    });
  });

  it("joins two real confirmation branches and retries only the failed branch and its successor", { timeout: 300_000 }, async () => {
    const rootRuns = ["root_a_independent", "root_b_controlled", "root_c_join"];
    await withSandbox(async (sandbox) => {
      const fixture = await makeFixture(sandbox, 1, rootRuns);
      const physicalCores = readPhysicalCoreCount();
      expect(Number.isSafeInteger(physicalCores) && physicalCores > 0).toBe(true);
      const settings = {
        root_a_independent: { delayMs: 1_950 },
        root_b_controlled: { delayMs: 300, timeoutMs: 1_250 },
        root_c_join: { after: ["root_a_independent", "root_b_controlled"] },
      };
      const plan = await configureSchedule(fixture, settings);
      expect(plan.runs.map(({ id }) => id)).toEqual(["quality_root", "unit_engine", ...rootRuns]);
      expect(plan.after.find(({ run }) => run === "root_c_join")?.prerequisites).toEqual([
        "quality_root", "root_a_independent", "root_b_controlled", "unit_engine",
      ]);
      const baseline = await assertPublicConfirmation(fixture, plan, await publicConfirm(fixture));
      assertRunEvents(fixture, plan, [], undefined, "parallel");
      const baselineIntervals = childIntervals(fixture, events(fixture), baseline.evidence);
      const independent = baselineIntervals.get("root_a_independent")!;
      const controlled = baselineIntervals.get("root_b_controlled")!;
      expect(baselineIntervals.get("root_c_join")!.start).toBeGreaterThanOrEqual(Math.max(independent.finish, controlled.finish));
      expect(peakRunning([...baselineIntervals.values()])).toBeLessThanOrEqual(physicalCores);
      if (physicalCores > 1) expect(Math.max(independent.start, controlled.start)).toBeLessThan(Math.min(independent.finish, controlled.finish));
      else expect(controlled.start).toBeGreaterThanOrEqual(independent.finish);
      const original = await assertRecordedRuns(fixture, plan, baseline, "version.confirm");

      const control = path.join(fixture.project.cwd, "fail-root_b_controlled");
      fs.writeFileSync(control, "timeout this real process\n");
      const beforeTimeout = events(fixture);
      await expect(publicConfirm(fixture)).rejects.toMatchObject({ code: "ACCEPTANCE_FAILED", details: { issues: expect.arrayContaining([
        expect.objectContaining({ code: "ACCEPTANCE_FAILED", message: expect.stringMatching(/timeout/i) }),
        expect.objectContaining({ code: "ACCEPTANCE_NOT_RUN", message: expect.stringMatching(/prerequisite/i) }),
      ]) } });
      const started = ["quality_root", "unit_engine", "root_a_independent", "root_b_controlled"];
      assertRunEvents(fixture, plan, beforeTimeout, started, "parallel");
      const ledger = data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind: "acceptance" }), "round after real timeout");
      const timeoutEvidence = ledger.records.slice(original.ledger.records.length).map((record) => resultPayload(record).evidence);
      expect(timeoutEvidence.map(({ runId }) => runId)).toEqual(plan.runs.map(({ id }) => id));
      const timedOut = timeoutEvidence.find(({ runId }) => runId === "root_b_controlled")!;
      expect(timedOut).toMatchObject({ status: "failed", startedAt: expect.any(String), finishedAt: expect.any(String), reason: expect.stringMatching(/timeout/i) });
      expect(timeoutEvidence.find(({ runId }) => runId === "root_c_join")).toMatchObject({
        status: "not-run", startedAt: null, finishedAt: null, exitCode: null, signal: null, reason: expect.stringMatching(/prerequisite/i),
      });
      const retained = timeoutEvidence.filter(({ status }) => status === "passed");
      expect(retained.map(({ runId }) => runId)).toEqual(["quality_root", "unit_engine", "root_a_independent"]);
      childIntervals(fixture, events(fixture).slice(beforeTimeout.length).filter(({ runId }) => runId !== "root_b_controlled"), retained);
      const timedOutRound = await assertRecordedRuns(fixture, plan, { evidence: timeoutEvidence }, "version.confirm");
      expect(timedOutRound.round.roundId).not.toBe(original.round.roundId);
      expect(data(await VersionOwner.readFinalConfirmation({ project: fixture.project, version: VERSION }), "confirmation after timeout")).toBeNull();

      const extended = await configureSchedule(fixture, { ...settings, root_b_controlled: { ...settings.root_b_controlled, timeoutMs: 10_000 } });
      expect(extended.sources.artifacts).toEqual(plan.sources.artifacts);
      expect(extended.runs.map(({ command }) => command.args)).toEqual(plan.runs.map(({ command }) => command.args));
      expect(extended.runs.filter((run, index) => run.command.timeoutMs !== plan.runs[index]?.command.timeoutMs).map(({ id }) => id))
        .toEqual(["root_b_controlled"]);
      const beforeFailure = events(fixture);
      await expect(publicConfirm(fixture)).rejects.toMatchObject({ code: "ACCEPTANCE_FAILED", details: { issues: expect.arrayContaining([
        expect.objectContaining({ code: "ACCEPTANCE_FAILED", message: expect.stringContaining("7") }),
      ]) } });
      assertRunEvents(fixture, extended, beforeFailure, ["root_b_controlled"]);
      const failedLedger = data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind: "acceptance" }), "same round after nonzero exit");
      const failedAttempts = failedLedger.records.slice(ledger.records.length);
      expect(failedAttempts.map((record) => resultPayload(record).evidence)).toMatchObject([
        { runId: "root_b_controlled", status: "failed", exitCode: 7 },
        { runId: "root_c_join", status: "not-run", startedAt: null, finishedAt: null },
      ]);
      for (const record of failedAttempts) expect(recordedRound(record)).toEqual(timedOutRound.round);

      fs.unlinkSync(control);
      const beforeRepair = events(fixture);
      const repaired = await assertPublicConfirmation(fixture, extended, await publicConfirm(fixture), retained);
      assertRunEvents(fixture, extended, beforeRepair, ["root_b_controlled", "root_c_join"]);
      const repairedIntervals = childIntervals(fixture, events(fixture).slice(beforeRepair.length), repaired.evidence);
      expect(repairedIntervals.get("root_c_join")!.start).toBeGreaterThanOrEqual(repairedIntervals.get("root_b_controlled")!.finish);
      expect(repairedIntervals.get("root_c_join")!.start).toBeGreaterThanOrEqual(Date.parse(retained.find(({ runId }) => runId === "root_a_independent")!.finishedAt!));
      const repairedLedger = await assertRecordedRuns(fixture, extended, repaired, "version.confirm");
      expect(repairedLedger.round).toEqual(timedOutRound.round);
      const newResults = repairedLedger.ledger.records.slice(failedLedger.records.length).map((record) => resultPayload(record).evidence);
      expect(newResults).toEqual(repaired.evidence.filter(({ runId }) => runId === "root_b_controlled" || runId === "root_c_join"));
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
      expect(original.round.purpose).toBe("acceptance.run");
      expect(confirmedRecords.round.purpose).toBe("version.confirm");
      expect(confirmedRecords.round.roundId).not.toBe(original.round.roundId);
      expect(confirmedRecords.round.codeFingerprint).toBe(original.round.codeFingerprint);

      const beforeRepeat = events(fixture);
      const repeated = data(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "confirm the same version again");
      assertRealEvidence(repeated.acceptance, plan);
      assertNewResults(repeated.acceptance, [...first.evidence, ...confirmed.acceptance.evidence]);
      assertRunEvents(fixture, plan, beforeRepeat, undefined, "parallel");
      const saved = await assertRecordedRuns(fixture, plan, repeated.acceptance, "version.confirm");
      expect(saved.round.purpose).toBe("version.confirm");
      expect(saved.round.roundId).not.toBe(confirmedRecords.round.roundId);
      expect(saved.round.codeFingerprint).toBe(confirmedRecords.round.codeFingerprint);
      expect(saved.ledger.records).toHaveLength(plan.runs.length * 3);
      for (const old of original.ledger.records) expect(saved.ledger.records.find((entry) => entry.id === old.id)).toEqual(old);
      expect(data(await VersionOwner.readFinalConfirmation({ project: fixture.project, version: VERSION }), "read repeat confirmation")?.result).toEqual(repeated);
    }, 3);
  });

  it("retries only failed, timed-out and blocked runs within one incomplete round", { timeout: 240_000 }, async () => {
    await withFixture(async (fixture) => {
      const failureControl = path.join(fixture.project.cwd, "fail-module_leaf");
      fs.writeFileSync(failureControl, "delay and fail this real leaf process\n");
      const behavior = { mode: "controlled", waitMs: 1_500, timeoutMs: 900 } as const;
      const behaviors = { module_leaf: behavior, root_dogfood: { mode: "controlled" as const } };
      const plan = await configure(fixture, behaviors);
      const deferred = ["module_leaf", "module_parent", "root_dogfood", "root_system_contract"];
      const blocked = deferred.slice(1);
      const first = await run(fixture, plan);
      expect(first).toMatchObject({ ran: true, passed: false });
      assertRunEvents(fixture, plan, [], plan.runs.filter(({ id }) => !blocked.includes(id)).map(({ id }) => id));
      const leaf = first.evidence.find(({ runId }) => runId === "module_leaf")!;
      expect(leaf).toMatchObject({ status: "failed", logRef: null });
      expect(leaf.reason).toMatch(/timeout/i);
      const firstRecords = await assertRecordedRuns(fixture, plan, first, "acceptance.run");
      expect(firstRecords.round.purpose).toBe("acceptance.run");

      const extended = await configure(fixture, { ...behaviors, module_leaf: { ...behavior, timeoutMs: 10_000 } });
      expect(extended.sources.artifacts).toEqual(plan.sources.artifacts);
      expect(extended.runs.filter((entry, index) => entry.command.timeoutMs !== plan.runs[index]?.command.timeoutMs).map(({ id }) => id)).toEqual(["module_leaf"]);
      const beforeRetry = events(fixture);
      const second = await run(fixture, extended);
      expect(second).toMatchObject({ ran: true, passed: false, exitCode: 7 });
      assertRunEvents(fixture, extended, beforeRetry, ["module_leaf"]);
      expect(second.evidence.find(({ runId }) => runId === "module_leaf")).toMatchObject({ status: "failed", exitCode: 7, logRef: null });
      for (const runId of blocked) expect(second.evidence.find((entry) => entry.runId === runId)).toMatchObject({
        status: "not-run", startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null,
      });
      const retained = first.evidence.filter(({ runId }) => !deferred.includes(runId));
      expect(second.evidence.filter(({ runId }) => !deferred.includes(runId))).toEqual(retained);
      const secondRecords = await assertRecordedRuns(fixture, extended, second, "acceptance.run");
      expect(secondRecords.round).toEqual(firstRecords.round);
      expect(secondRecords.ledger.records).toHaveLength(plan.runs.length + deferred.length);

      fs.unlinkSync(failureControl);
      const successorControl = path.join(fixture.project.cwd, "fail-root_dogfood");
      fs.writeFileSync(successorControl, "fail a newly unblocked run\n");
      const beforeUnblocked = events(fixture);
      const unblocked = await run(fixture, extended);
      expect(unblocked).toMatchObject({ ran: true, passed: false, exitCode: 7 });
      assertRunEvents(fixture, extended, beforeUnblocked, extended.runs.filter(({ id }) => deferred.includes(id)).map(({ id }) => id));
      expect(unblocked.evidence.find(({ runId }) => runId === "module_leaf")).toMatchObject({ status: "passed", exitCode: 0, logRef: null });
      expect(unblocked.evidence.find(({ runId }) => runId === "root_dogfood")).toMatchObject({ status: "failed", exitCode: 7, logRef: null });
      const unblockedRecords = await assertRecordedRuns(fixture, extended, unblocked, "acceptance.run");
      expect(unblockedRecords.round).toEqual(firstRecords.round);

      fs.unlinkSync(successorControl);
      const beforeRepair = events(fixture);
      const repaired = await run(fixture, extended);
      assertRealEvidence(repaired, extended, unblocked.evidence.filter(({ status }) => status === "passed"));
      assertRunEvents(fixture, extended, beforeRepair, ["root_dogfood"]);
      assertNewResults({ ...repaired, evidence: repaired.evidence.filter(({ runId }) => runId === "root_dogfood") }, unblocked.evidence);
      const repairedRecords = await assertRecordedRuns(fixture, extended, repaired, "acceptance.run");
      expect(repairedRecords.round).toEqual(firstRecords.round);
      expect(repairedRecords.ledger.records).toHaveLength(plan.runs.length + deferred.length * 2 + 1);
      for (const earlier of firstRecords.ledger.records) expect(repairedRecords.ledger.records.find(({ id }) => id === earlier.id)).toEqual(earlier);

      const beforeNew = events(fixture);
      const fresh = await run(fixture, extended);
      assertRealEvidence(fresh, extended);
      assertRunEvents(fixture, extended, beforeNew);
      assertNewResults(fresh, repaired.evidence);
      const next = await assertRecordedRuns(fixture, extended, fresh, "acceptance.run");
      expect(next.round).toMatchObject({ purpose: firstRecords.round.purpose, codeFingerprint: firstRecords.round.codeFingerprint });
      expect(next.round.roundId).not.toBe(firstRecords.round.roundId);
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
      expect(current.round.roundId).not.toBe(previous.round.roundId);
      expect(current.round.codeFingerprint).not.toBe(previous.round.codeFingerprint);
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

  it("takes the first actual nonzero root exit in the stable plan order", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture, { root_dogfood: { mode: "exit", exitCode: 17 }, root_system_contract: { mode: "exit", exitCode: 29 } });
      const outcome = await run(fixture, plan); expect(outcome.passed).toBe(false); expect(outcome.exitCode).toBe(17);
      expect(outcome.evidence.find((entry) => entry.runId === "root_dogfood")?.exitCode).toBe(17);
      expect(outcome.evidence.find((entry) => entry.runId === "root_system_contract")?.exitCode).toBe(29);
      expect(events(fixture).filter((entry) => entry.runId.startsWith("root_")).map((entry) => entry.runId)).toEqual(["root_dogfood", "root_system_contract"]);
    });
  });

  it.each(["wait", "signal"] as const)("records an actual %s failure without passing dependants", { timeout: 120_000 }, async (mode) => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture, { unit_engine: { mode, waitMs: 2000, timeoutMs: mode === "wait" ? 150 : 10_000 } });
      const outcome = await run(fixture, plan); const actual = outcome.evidence.find((entry) => entry.runId === "unit_engine")!;
      expect(outcome.ran).toBe(true); expect(outcome.passed).toBe(false); expect(actual.status).toBe("failed");
      expect(actual.startedAt).not.toBeNull(); expect(actual.finishedAt).not.toBeNull(); expect(actual.logRef).toBeNull();
      if (mode === "wait") {
        expect(actual.reason).toMatch(/timeout|exceeded/i);
        expect(fs.existsSync(path.join(fixture.project.cwd, "completed-unit_engine"))).toBe(false);
      } else if (process.platform === "win32" && actual.signal === null) {
        expect(actual.exitCode).not.toBeNull(); expect(actual.exitCode).not.toBe(0);
      } else {
        expect(actual).toMatchObject({ signal: "SIGTERM", exitCode: null });
        expect(actual.reason).toContain("SIGTERM");
      }
      for (const item of outcome.evidence.filter((entry) => entry.runId.startsWith("root_"))) {
        expect(item).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null });
      }
      await assertRecordedRuns(fixture, plan, outcome, "acceptance.run");
    });
  });

  it("distinguishes OS startup rejection from a started process and an actual exit code", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const executable = path.join(fixture.project.cwd, "not-an-executable.exe"); fs.writeFileSync(executable, "This is a real ordinary file, not an executable.\n", { mode: 0o600 });
      const input = await planInput(fixture);
      input.configuredRuns = input.configuredRuns.map((entry) => entry.id === "quality_root" ? { ...entry, command: { ...entry.command, executable, args: [] } } : entry);
      input.sources = data(await Acceptance.readAcceptanceSources({ project: fixture.project, version: VERSION, configuredRuns: input.configuredRuns }), "actual invalid-program bytes");
      const plan = data(Acceptance.planAcceptance(input), "plan an OS-rejected program");
      const configured = data(await Acceptance.configureAcceptance({ project: fixture.project, command: "OS startup rejection", plan }), "save OS rejection plan");
      const outcome = await run(fixture, configured.plan!); const actual = outcome.evidence.find((entry) => entry.runId === "quality_root")!;
      expect(outcome.ran).toBe(false); expect(outcome.passed).toBe(false); expect(outcome.exitCode).toBeNull();
      expect(actual).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null });
      expect(actual.reason).toMatch(/start|spawn|executable/i); expect(events(fixture)).toEqual([]);
    });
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
      expect(current.round.roundId).not.toBe(previous.round.roundId);
      expect(current.round.codeFingerprint).not.toBe(previous.round.codeFingerprint);
      const baseline = data(await readMutationSnapshot({ project: fixture.project, version: baselineRef }), "baseline remains isolated");
      expect(baseline).toEqual(configuredBaseline);
    });
  });

  it("uses Unicode output during real execution and persists only the structured result", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture, { root_dogfood: { stdoutCount: 8192, stderrCount: 4096, env: { AIT_TEST_MARKER: "private child value" } } });
      const outcome = await run(fixture, plan); assertRealEvidence(outcome, plan);
      const { ledger } = await assertRecordedRuns(fixture, plan, outcome, "acceptance.run");
      const record = ledger.records.find((entry) => resultPayload(entry).evidence.runId === "root_dogfood")!;
      const saved = Buffer.from(record.payload).toString("utf8");
      expect(saved).not.toContain("stdout α 中文"); expect(saved).not.toContain("stderr β 单独");
      expect(events(fixture).find((entry) => entry.runId === "root_dogfood")).toMatchObject({ cwd: fixture.project.cwd, marker: "private child value" });
      const input = await planInput(fixture); input.configuredRuns[0]!.command.env = { AIT_TEST_SECRET: "fixture-only-not-a-secret" };
      const rejected = failure(await Acceptance.readAcceptanceSources({ project: fixture.project, version: VERSION, configuredRuns: input.configuredRuns }), "ACCEPTANCE_PLAN_INVALID");
      expect(rejected.details?.effect).toBe("none"); expect(JSON.stringify(rejected)).not.toContain("fixture-only-not-a-secret");
    });
  });

  it("reports a structured-result write failure after the real commands finish", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture);
      const empty = data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind: "acceptance" }), "read empty acceptance ledger");
      const recordsDirectory = path.join(fixture.project.cwd, path.dirname(empty.index.path), "records");
      const originalRename = fs.promises.rename; let injected = 0;
      const renameSpy = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
        if (path.dirname(String(to)) === recordsDirectory && injected === 0) {
          injected += 1; throw Object.assign(new Error("controlled structured result persistence EIO"), { code: "EIO" });
        }
        return originalRename(from, to);
      });
      let result: Protocol.Result<Acceptance.Outcome>;
      try { result = await Acceptance.runAcceptance({ project: fixture.project, plan }); }
      finally { renameSpy.mockRestore(); }
      const rejected = failure(result!, "WRITE_FAILED");
      expect(injected).toBe(1); expect(rejected.error).toContain("controlled structured result persistence EIO");
      expect(rejected.details?.effect).toBe("partial");
      expect(events(fixture).map((entry) => entry.runId)).toEqual(plan.runs.map((entry) => entry.id));
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "failed persistence cannot fabricate evidence");
      expect(records.evidence).toEqual([]); expect(records.check.passed).toBe(false);
    });
  });

  it("blocks final confirmation when a real zero-exit process reports invalid or skipped results", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture, {
        root_dogfood: { mode: "json", reporter: "split", report: {} },
        root_system_contract: { mode: "tap_skip" },
      });
      const blocked = failure(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "ACCEPTANCE_FAILED");
      expect(blocked.details?.issues).toContainEqual(expect.objectContaining({ code: "ACCEPTANCE_FAILED", message: expect.stringMatching(/structured runner/i) }));
      expect(blocked.details?.issues).toContainEqual(expect.objectContaining({ code: "ACCEPTANCE_SKIPPED" }));
      assertRunEvents(fixture, plan, [], undefined, "parallel");
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "saved zero-exit evidence");
      expect(records.check.passed).toBe(false);
      for (const [runId, status] of [["root_dogfood", "failed"], ["root_system_contract", "skipped"]] as const) {
        expect(records.evidence.find((entry) => entry.runId === runId)).toMatchObject({ status, exitCode: 0, signal: null, logRef: null,
          startedAt: expect.any(String), finishedAt: expect.any(String), reason: expect.any(String) });
      }
      const saved = await assertRecordedRuns(fixture, plan, records, "version.confirm");
      expect(saved.round.purpose).toBe("version.confirm");
      expect(data(await VersionOwner.readFinalConfirmation({ project: fixture.project, version: VERSION }), "no final result from invalid reports")).toBeNull();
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

  it("refuses unverified recognized runner output beyond its parsing budget", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture, { root_dogfood: { mode: "json", reporter: "joined", reportPadding: 17 * 1024 * 1024,
        report: { numTotalTests: 1, numPendingTests: 0, numFailedTests: 0, testResults: [], success: true } } });
      const outcome = await run(fixture, plan); const actual = outcome.evidence.find((entry) => entry.runId === "root_dogfood")!;
      expect(outcome.ran).toBe(true); expect(outcome.passed).toBe(false); expect(actual.status).toBe("failed");
      expect(actual.reason).toMatch(/budget|verify|unverif/i); expect(actual.logRef).toBeNull(); assertNoLogs(fixture, VERSION);
    });
  });

  it("isolates progress callback errors from actual command results", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const observed: Protocol.Progress[] = [];
      const outcome = data(await Acceptance.runAcceptance({ project: fixture.project, plan, onProgress: (event) => {
        observed.push(event); throw new Error("observer-only failure");
      } }), "ordinary run survives an observer error");
      assertRealEvidence(outcome, plan);
      expect(observed.map((event) => event.status)).toEqual(["started", "completed"]);
      expect(data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "ordinary saved callback result").check.passed).toBe(true);
    });
  });

  it("reads structured results without a log directory and without rewriting records", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const outcome = await run(fixture, plan); assertRealEvidence(outcome, plan);
      const beforeRead = tree(path.join(fixture.project.cwd, "project-docs")), beforeEvents = events(fixture);
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "current result without log files");
      expect(records.check.passed).toBe(true); expect(evidenceByRun(records.evidence)).toEqual(evidenceByRun(outcome.evidence));
      await assertRecordedRuns(fixture, plan, outcome, "acceptance.run");
      expect(tree(path.join(fixture.project.cwd, "project-docs"))).toEqual(beforeRead);
      expect(events(fixture)).toEqual(beforeEvents);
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

describe("module_acceptance_acceptance_tests | historical ordinary results", () => {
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
      const failedConfirmationLedger = data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind: "acceptance" }), "failed confirmation round before retry");
      const failedRoundRecords = failedConfirmationLedger.records.map((record) => ({
        round: recordedRound(record), evidence: resultPayload(record).evidence,
      })).filter(({ round }) => round.purpose === "version.confirm");
      expect(failedRoundRecords).toHaveLength(plan.runs.length);
      const failedRound = failedRoundRecords[0]!.round;
      for (const { round } of failedRoundRecords) expect(round).toEqual(failedRound);
      const savedBeforeRetry = failedRoundRecords.map(({ evidence }) => evidence).filter(({ status }) => status === "passed");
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
      expect(repaired.round).toEqual(failedRound);
      expect(repaired.round.roundId).not.toBe(explicit.round.roundId);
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

describe("module_acceptance_acceptance_tests | merged baseline continuity", () => {
  // Every continuation starts with the same real merged history. Only its new
  // version, configuration, child processes and resulting evidence belong to the case.
  const withMergedBaseline = fixtureTemplate(async (fixture) => {
    const { plan } = await configurePublic(fixture);
    return { plan, ...await mergeAcceptedVersion(fixture, plan) };
  }, 3);

  it("fully confirms two real versions with unchanged artifacts and reads both merged outcomes", { timeout: 600_000 }, async () => {
    await withMergedBaseline(async (fixture, { plan: baselinePlan, confirmation: firstConfirmation, records }) => {
      const firstLedger = records.ledger;
      const firstArtifacts = baselinePlan.sources.artifacts;
      const counter = events(fixture);
      await advanceContinuityVersion(fixture, NEXT_VERSION);
      const next = await configurePublic(fixture, false, NEXT_VERSION);
      expect(next.plan.sources.artifacts).toEqual(firstArtifacts);
      expect(next.plan.runs.map((run) => run.id)).toEqual(baselinePlan.runs.map((run) => run.id));
      const beforeConfirm = data(await Acceptance.readAcceptanceView({ project: fixture.project, version: NEXT_VERSION }), "unexecuted current view");
      expect(beforeConfirm.check.passed).toBe(false); expect(beforeConfirm.evidence).toEqual([]);
      expect(events(fixture)).toEqual(counter);
      const { confirmation: secondConfirmation } = await mergeAcceptedVersion(fixture, next.plan, firstConfirmation.acceptance.evidence);
      const completed = events(fixture), before = tree(fixture.base);
      expect(completed).toHaveLength(counter.length + next.plan.runs.length);
      for (const [version, expected] of [[VERSION, firstConfirmation], [NEXT_VERSION, secondConfirmation]] as const) {
        const historical = data(await Acceptance.readAcceptanceView({ project: fixture.project, version, mode: "historical" }), "read the version's own merged execution");
        expect(historical.check.passed).toBe(true);
        expect(evidenceByRun(historical.evidence)).toEqual(evidenceByRun(expected.acceptance.evidence));
      }
      expect(data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind: "acceptance" }), "original structured history remains unchanged")).toEqual(firstLedger);
      expect(tree(fixture.base)).toEqual(before); expect(events(fixture)).toEqual(completed);
    });
  });

  it.each([
    { kind: "command", changed: ["unit_engine", "module_leaf", "module_parent", "root_dogfood", "root_system_contract"] },
    { kind: "artifact", changed: ["unit_engine", "module_leaf", "module_parent", "root_dogfood", "root_system_contract"] },
    { kind: "source", changed: ["unit_engine", "module_leaf", "module_parent", "root_dogfood", "root_system_contract"] },
    { kind: "coverage", changed: ["unit_engine", "module_leaf", "module_parent", "root_dogfood", "root_system_contract"] },
  ] as const)("executes every required run after a real $kind change while binding the affected sources", { timeout: 600_000 }, async ({ kind, changed }) => {
    await withMergedBaseline(async (fixture, { plan: baselinePlan, confirmation: original, records: before }) => {
      const counter = events(fixture);
      await advanceContinuityVersion(fixture, NEXT_VERSION, kind === "source" || kind === "coverage" ? kind : "unchanged");
      if (kind === "artifact") {
        const prepared = data(await prepareGeneration({ project: fixture.project, version: NEXT_VERSION, tdd: IMPL_FILE }), "deliver actual implementation byte change");
        if (prepared.mode !== "prepare") throw new Error("Expected real implementation delivery");
        fs.appendFileSync(path.join(fixture.project.cwd, IMPL_ARTIFACT), "\n// changed managed implementation bytes\n");
        data(await completeGeneration({ project: fixture.project, generationToken: prepared.delivery.token, changedFiles: [IMPL_ARTIFACT] }), "receipt actual new implementation bytes");
      }
      const { plan } = await configurePublic(fixture, false, NEXT_VERSION, false, kind === "command" ? { unit_engine: ' "--changed-real-command"' } : {});
      const changedArtifacts = plan.sources.artifacts.filter((entry) => baselinePlan.sources.artifacts.find((old) => old.path === entry.path)?.sha256 !== entry.sha256);
      expect(changedArtifacts.map((entry) => entry.path)).toEqual(kind === "command" ? [] : [IMPL_ARTIFACT]);
      const { confirmation, records: after } = await mergeAcceptedVersion(fixture, plan, original.acceptance.evidence);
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
      const changedMaterials = [...after.payloads].filter(([runId, payload]) => payload.materialFingerprint !== before.payloads.get(runId)!.materialFingerprint)
        .map(([runId]) => runId).sort();
      // Parent and leaf file quality runs also see their changed upper module contracts.
      const upstream = kind === "source" || kind === "coverage" ? ["quality_parent", "quality_leaf"] : [];
      expect(changedMaterials).toEqual([...changed, ...upstream].sort());
      expect(after.ledger.records).toHaveLength(plan.runs.length);
      const view = data(await Acceptance.readAcceptanceView({ project: fixture.project, version: NEXT_VERSION, mode: "historical" }), "second merged version has its own executions");
      expect(view.check.passed).toBe(true); expect(evidenceByRun(view.evidence)).toEqual(evidenceByRun(outcome.evidence));
    });
  });

  it("ignores a descriptive default label for explicit identical commands and still runs an explicit acceptance request", { timeout: 600_000 }, async () => {
    await withFixture(async (fixture) => {
      const { plan: baselinePlan } = await configurePublic(fixture);
      const { confirmation } = await mergeAcceptedVersion(fixture, baselinePlan);
      const original = confirmation.acceptance;
      await advanceContinuityVersion(fixture, NEXT_VERSION);
      const { plan, publicPlan } = await configurePublic(fixture, false, NEXT_VERSION);
      const changed = data(await Acceptance.configureAcceptance({ project: fixture.project, command: "new human-readable default label", plan, publicPlan }), "save a label with all actual run commands explicit");
      expect(changed.plan!.runs).toEqual(plan.runs);
      expect(changed.plan!.sources.defaultCommand).toBe("new human-readable default label");
      expect(changed.plan!.sources.configurationFingerprint).not.toBe(plan.sources.configurationFingerprint);
      const counter = events(fixture);
      const confirmed = data(await confirmVersion({ project: fixture.project, version: NEXT_VERSION, accepted: true }), "recheck the complete plan after a label-only change");
      assertRealEvidence(confirmed.acceptance, changed.plan!); assertRunEvents(fixture, changed.plan!, counter, undefined, "parallel");
      assertNewResults(confirmed.acceptance, original.evidence);
      const beforeExplicit = events(fixture);
      const explicit = data(await Acceptance.runAcceptance({ project: fixture.project, plan: changed.plan! }), "explicit acceptance runs all commands after confirmation");
      assertRealEvidence(explicit, changed.plan!); assertRunEvents(fixture, changed.plan!, beforeExplicit);
      assertNewResults(explicit, [...original.evidence, ...confirmed.acceptance.evidence]);
    });
  });

  it("keeps current failed, not-run and invalidated results authoritative over merged baseline passes", { timeout: 600_000 }, async () => {
    await withFixture(async (fixture) => {
      const { plan: baselinePlan } = await configurePublic(fixture, false, VERSION, true);
      const { confirmation: baseline } = await mergeAcceptedVersion(fixture, baselinePlan);
      const original = baseline.acceptance;
      await advanceContinuityVersion(fixture, NEXT_VERSION);
      const { plan } = await configurePublic(fixture, false, NEXT_VERSION, true);
      const beforeFirst = events(fixture);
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
      const { confirmation } = await mergeAcceptedVersion(fixture, plan, repaired.evidence);
      expect(events(fixture)).toHaveLength(beforeRerun.length + plan.runs.length);
      assertRealEvidence(confirmation.acceptance, plan);
    }, 3);
  });

  it("reads migrated historical executions and compact references in a copy without logs, and rejects damaged origins", { timeout: 600_000 }, async () => {
    await withFixture(async (fixture) => {
      const { plan: baselinePlan } = await configurePublic(fixture);
      const { confirmation: first, records: baseline } = await mergeAcceptedVersion(fixture, baselinePlan);
      await advanceContinuityVersion(fixture, NEXT_VERSION);
      const { plan } = await configurePublic(fixture, false, NEXT_VERSION);
      const { confirmation: second, records: following } = await mergeAcceptedVersion(fixture, plan, first.acceptance.evidence);
      await advanceContinuityVersion(fixture, THIRD_VERSION);
      const thirdPlan = (await configurePublic(fixture, false, THIRD_VERSION)).plan;
      const { records: latest } = await mergeAcceptedVersion(fixture, thirdPlan, [...first.acceptance.evidence, ...second.acceptance.evidence]);
      const cwd = path.join(fixture.base, "copied historical project");
      fs.cpSync(fixture.project.cwd, cwd, { recursive: true, filter: (file) => ![".git", "run-events.jsonl"].includes(path.basename(file)) });
      const project = { cwd, docsRoot: path.join(cwd, "project-docs", "docs"), metaRoot: path.join(cwd, "project-docs", ".meta") };
      const beforeEvents = events(fixture);
      const runId = "root_dogfood", original = baseline.payloads.get(runId)!, next = following.payloads.get(runId)!;
      expect(original.materialFingerprint).toBe(next.materialFingerprint);
      const logRef = path.join(fixture.project.metaRoot, "acceptance", VERSION, "logs", runId + ".log");
      const legacyExecution = { ...original.evidence, logRef };
      // Each archived confirmation comes entirely from the legacy format.
      for (const saved of [baseline, following, latest]) {
        for (const record of saved.ledger.records) {
          const { schema, evidence, command, materialFingerprint } = resultPayload(record);
          if (evidence.runId !== runId) replaceArchivedPayload(project, saved.ledger, record.id, { schema, evidence, command, materialFingerprint });
        }
      }
      const legacyPayload = { schema: original.schema, command: original.command, materialFingerprint: original.materialFingerprint,
        evidence: { ...legacyExecution, attempt: 1 }, logSha256: digest("historical console output is not copied\n") };
      const origin = replaceArchivedPayload(project, baseline.ledger, legacyExecution.id, legacyPayload);
      replaceArchivedConfirmationEvidence(project, VERSION, legacyExecution);
      const pointer = { version: VERSION, recordId: legacyExecution.id, payloadHash: origin.payloadHash };
      const reference: ReferencePayload = { schema: "acceptance-reference/1", source: pointer, original: pointer,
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
        expect(archived.records).toHaveLength(saved.ledger.records.length);
        for (const record of archived.records) {
          const originalRecord = saved.ledger.records.find(({ id }) => id === record.id)!;
          expect(record.manifest.sources).toEqual(originalRecord.manifest.sources.filter(({ id }) => !id.startsWith(ROUND_SOURCE_PREFIX)));
          if (record.id !== replacedId) expect(resultPayload(record)).toEqual(resultPayload(originalRecord));
        }
      }
      expect(fs.existsSync(logRef)).toBe(false);
      expect(fs.existsSync(path.join(project.metaRoot, "acceptance", VERSION, "logs"))).toBe(false);
      const originalLocalPlan = path.join(project.metaRoot, "acceptance", VERSION, "plan.local.json");
      fs.unlinkSync(originalLocalPlan);
      const history = { project, version: NEXT_VERSION, mode: "historical" as const };
      const copied = tree(cwd);
      const shownOriginal = data(await Acceptance.readAcceptanceView({ ...history, version: VERSION }), "old execution without its original log");
      expect(shownOriginal.check.passed).toBe(true);
      expect(shownOriginal.evidence.find((entry) => entry.runId === runId)).toEqual(legacyExecution);
      const shown = data(await Acceptance.readAcceptanceView(history), "legacy reference in a different worktree");
      expect(shown.check.passed).toBe(true);
      expect(shown.evidence.find((entry) => entry.runId === runId)).toMatchObject({ ...legacyExecution,
        sourceFingerprint: reference.sourceFingerprint, reason: expect.stringContaining(VERSION) });
      const carriedView = data(await Acceptance.readAcceptanceView({ ...history, version: THIRD_VERSION }), "resolve two historical hops to the original execution");
      expect(carriedView.check.passed).toBe(true);
      expect(carriedView.evidence.find((entry) => entry.runId === runId)).toEqual(carried);
      const records = data(await Acceptance.readAcceptanceRecords({ project, version: NEXT_VERSION }), "resolve the physical legacy reference");
      expect(records.inherited).toHaveLength(1);
      const resolved = records.inherited![0]!;
      expect(resolved.reference.id).toBe(next.evidence.id);
      expect(resolved.original).toMatchObject({ id: legacyExecution.id, version: VERSION, payloadHash: pointer.payloadHash });
      expect(resultPayload(resolved.original)).toEqual(legacyPayload);
      const referenceText = Buffer.from(resolved.reference.payload).toString("utf8");
      expect(JSON.parse(referenceText)).toEqual(reference);
      expect(referenceText).not.toContain(logRef);
      expect(resolved.reference.payload.byteLength).toBeLessThan(resolved.original.payload.byteLength);
      const proposal = data(Acceptance.proposeAcceptanceInvalidation({ records, affected: [reused.target], reason: "Invalidate copied historical reference" }), "map projected identity to the physical reference");
      expect(proposal.evidenceIds).toContain(resolved.reference.id);
      expect(proposal.evidenceIds).not.toContain(resolved.original.id);
      expect(tree(cwd)).toEqual(copied);

      const originalFile = archivedRecordFile(project, baseline.ledger, legacyExecution.id), originalBytes = fs.readFileSync(originalFile);
      try {
        fs.appendFileSync(originalFile, "labelled negative corrupt original record\n");
        failure(await Acceptance.readAcceptanceView(history), "SOURCE_INVALID");
      } finally { fs.writeFileSync(originalFile, originalBytes); }
      const firstFinal = archivedConfirmation(project, VERSION), finalBytes = fs.readFileSync(firstFinal);
      try {
        fs.unlinkSync(firstFinal);
        failure(await Acceptance.readAcceptanceView(history), "SOURCE_MISSING");
      } finally { fs.writeFileSync(firstFinal, finalBytes); }
      for (const corrupt of [
        { ...reference, source: { ...reference.source, version: NEXT_VERSION } },
        { ...reference, original: { ...reference.original, payloadHash: "0".repeat(64) } },
        { ...reference, original: { ...reference.original, recordId: "missing-original-record" } },
        { ...reference, logSha256: "0".repeat(64) },
        { ...reference, materialFingerprint: "0".repeat(64) },
        { ...reference, evidence: reused },
      ]) {
        const { restore } = replaceArchivedPayload(project, following.ledger, next.evidence.id, corrupt);
        try { failure(await Acceptance.readAcceptanceView(history), "SOURCE_INVALID"); }
        finally { restore(); }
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
      expect(events({ project })).toEqual([]); expect(events(fixture)).toEqual(beforeEvents);
    });
  });
});

describe("module_acceptance_acceptance_tests | shell command dispatch", () => {
  it.skipIf(process.platform !== "win32")("Windows only: executes quoted tool/script paths, literal spaced and ampersand arguments, shell builtins and nonzero exits", { timeout: 240_000 }, async () => {
    await withFixture(async (fixture) => {
      const toolDirectory = path.join(fixture.base, "node runtime 空格 space"); fs.mkdirSync(toolDirectory);
      const executable = path.join(toolDirectory, "node.exe"); fs.copyFileSync(process.execPath, executable);
      const toolHash = digest(fs.readFileSync(executable));
      expect(executable).toContain(" "); expect(toolHash).toBe(digest(fs.readFileSync(process.execPath)));
      const shell = path.resolve(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
      for (const exitCode of [0, 23]) {
        const input = await planInput(fixture);
        const runs = input.configuredRuns.map((run) => {
          const script = run.command.args[0]!; expect(script).toContain(" ");
          const shellMarker = path.join(fixture.project.cwd, "shell-" + run.id + ".txt");
          const command = '"' + executable + '" "' + script + '" "' + run.id + '" "{}" "--assert-literal-argv" "two words" "a&b" && echo native-shell-' + run.id + ' > "' + shellMarker + '"' +
            (exitCode !== 0 && run.id === "root_dogfood" ? " && exit /b " + exitCode : "");
          return { id: run.id, testChunkId: run.target, command, after: [] as string[], timeoutMs: 20_000 };
        });
        input.configuredRuns = input.configuredRuns.map((run) => ({ ...run, command: { executable: shell,
          args: ["/d", "/s", "/c", runs.find((entry) => entry.id === run.id)!.command], cwd: fixture.project.cwd, timeoutMs: 20_000 } }));
        input.sources = data(await Acceptance.readAcceptanceSources({ project: fixture.project, version: VERSION, configuredRuns: input.configuredRuns }), "actual quoted Windows command sources");
        const proposed = data(Acceptance.planAcceptance(input), "real quoted Windows shell plan");
        const publicPlan: Acceptance.NormalizedPublicAcceptancePlan = { protocol: "spec-evolution/1", version: VERSION, runs };
        const configured = data(await Acceptance.configureAcceptance({ project: fixture.project, command: "real quoted Windows shell commands",
          plan: proposed, publicPlan }), "persist unchanged quoted commands");
        if (configured.plan === null) throw new Error("Windows shell plan was not saved");
        const plan = configured.plan, originalPlan = canonicalTestData(plan);
        const planPath = path.join(fixture.project.metaRoot, "acceptance", VERSION, "plan.local.json"), planBytes = fs.readFileSync(planPath);
        const before = events(fixture);
        const outcome = await run(fixture, plan);
        expect(outcome.ran).toBe(true); expect(outcome.passed).toBe(exitCode === 0); expect(outcome.exitCode).toBe(exitCode);
        for (const evidence of outcome.evidence) {
          expect(evidence.startedAt).not.toBeNull(); expect(evidence.finishedAt).not.toBeNull(); expect(evidence.signal).toBeNull(); expect(evidence.logRef).toBeNull();
          const requestedFailure = exitCode !== 0 && evidence.runId === "root_dogfood";
          expect(evidence.exitCode).toBe(requestedFailure ? exitCode : 0); expect(evidence.status).toBe(requestedFailure ? "failed" : "passed");
          expect(evidence.sourceFingerprint).toBe(plan.runFingerprints.find((entry) => entry.runId === evidence.runId)!.fingerprint);
          expect(fs.readFileSync(path.join(fixture.project.cwd, "shell-" + evidence.runId + ".txt"), "utf8").trim()).toBe("native-shell-" + evidence.runId);
        }
        assertRunEvents(fixture, plan, before);
        await assertRecordedRuns(fixture, plan, outcome, "acceptance.run");
        expect(canonicalTestData(plan)).toBe(originalPlan); expect(fs.readFileSync(planPath)).toEqual(planBytes);
        const shown = data(await Acceptance.readAcceptanceView({ project: fixture.project, version: VERSION }), "exact original public shell text after execution");
        expect(shown.publicPlan).toEqual(publicPlan); expect(shown.plan?.fingerprint).toBe(plan.fingerprint);
        expect(data(await Acceptance.readAcceptanceSources({ project: fixture.project, version: VERSION, configuredRuns: plan.runs }), "unchanged actual Windows execution sources")).toEqual(plan.sources);
        for (const actual of shown.plan!.runs) expect(actual.command.args).toEqual(["/d", "/s", "/c", runs.find((entry) => entry.id === actual.id)!.command]);
        expect(digest(fs.readFileSync(executable))).toBe(toolHash);
      }
    });
  });

  it("keeps direct executable argv escaping and exact plan sources for literal spaces and ampersands", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const input = await planInput(fixture);
      input.configuredRuns = input.configuredRuns.map((run) => ({ ...run, command: { ...run.command,
        args: [...run.command.args, "--assert-literal-argv", "two words", "a&b"] } }));
      input.sources = data(await Acceptance.readAcceptanceSources({ project: fixture.project, version: VERSION, configuredRuns: input.configuredRuns }), "actual direct executable argv sources");
      const proposed = data(Acceptance.planAcceptance(input), "direct executable literal argv plan");
      const configured = data(await Acceptance.configureAcceptance({ project: fixture.project, command: "direct executable argv regression",
        plan: proposed }), "save direct executable plan");
      if (configured.plan === null) throw new Error("Direct executable plan was not saved");
      const plan = configured.plan, originalPlan = canonicalTestData(plan);
      const planPath = path.join(fixture.project.metaRoot, "acceptance", VERSION, "plan.local.json"), planBytes = fs.readFileSync(planPath);
      const outcome = await run(fixture, plan); assertRealEvidence(outcome, plan);
      expect(canonicalTestData(plan)).toBe(originalPlan); expect(fs.readFileSync(planPath)).toEqual(planBytes);
      expect(data(await Acceptance.readAcceptanceSources({ project: fixture.project, version: VERSION, configuredRuns: plan.runs }), "unchanged actual direct execution sources")).toEqual(plan.sources);
      expect(plan.runs.every((entry) => entry.command.executable === process.execPath)).toBe(true);
      expect(plan.runs.every((entry) => entry.command.args.slice(-3).join("|") === "--assert-literal-argv|two words|a&b")).toBe(true);
      expect(events(fixture)).toHaveLength(plan.runs.length);
    });
  });
});
