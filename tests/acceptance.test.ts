// [TDD]-acceptance_tests: real lifecycle, independent TEST runs, and ordinary evidence.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

import * as Acceptance from "../src/evidence/acceptance.js";
import * as Registry from "../src/evidence/registry.js";
import * as VersionOwner from "../src/versioning/version-manager.js";
import { commitWriteSet } from "../src/foundation/io.js";
import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import type * as Protocol from "../src/protocol/types.js";
import type { Specs } from "../src/doc-model/schemas.js";
import { initializeProject } from "../src/init/init-manager.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { applyLayerDecision, confirmLayer, reopenLayer, reviewLayer } from "../src/new-model/model-manager.js";
import { confirmVersion, openVersion, readVersionSnapshot } from "../src/versioning/version-manager.js";
import { mergeVersion } from "../src/versioning/merge-engine.js";
import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";
import { executeRevert, planRevert } from "../src/versioning/recovery.js";
import { readGenerationRecords } from "../src/orchestration/generation-receipts.js";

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
interface Event { runId: string; pid: number; nonce: string; cwd: string; marker: string | null; }
type Behavior = { mode?: "normal" | "controlled" | "exit" | "wait" | "signal" | "mutate" | "tap_skip" | "text_skipped" | "json";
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
  fixtureInProgress = true;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ait-acceptance-test-"));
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
async function apply(fixture: Fixture, layer: Protocol.Layer, scope: Parameters<typeof reviewLayer>[0]["scope"], changes: Specs.ChangeSet,
  includedSources: Specs.Chunk[] = []): Promise<void> {
  const selection = includedSources.length === 0 ? {} : { includeChunks: includedSources.map((chunk) => chunk.id) };
  const discussion = data(await reviewLayer({ project: fixture.project, layer, request: REQUEST, scope, ...selection }), `${layer} discuss`);
  for (const source of includedSources) {
    const item = discussion.input.items.find((entry) => entry.view === "current" && entry.state === "active" &&
      (entry.projection === "full" && entry.source.chunk === source.id || entry.projection === "document" && entry.coveredChunks.some((covered) => covered.chunk === source.id)));
    expect(item, `Complete current discussion source ${source.id}`).toBeDefined();
    if (item === undefined) throw new Error(`Missing actual current discussion source ${source.id}`);
    if (item.projection === "document") {
      expect(item.coveredChunks).toContainEqual(source.source); expect(item.content).toContain(source.content);
    } else { expect(item.source).toEqual(source.source); expect(item.content).toBe(source.content); }
  }
  data(await applyLayerDecision({ project: fixture.project, layer, request: REQUEST, contextToken: discussion.contextToken,
    changes, ...selection }), `${layer} apply`);
}
async function initialize(sandbox: Sandbox): Promise<Specs.MutationSnapshot> {
  const initialized = data(await initializeProject({ cwd: sandbox.project.cwd,
    entrypoint: { nodePath: process.execPath, binPath: path.join(ORIGINAL_ROOT, "dist", "src", "bin.js") } }), "initialize actual project owner");
  expect(initialized.projectModel).toBe("spec-evolution/1");
  fs.writeFileSync(path.join(sandbox.project.cwd, ".gitignore"), "project-docs/\n");
  for (const root of [sandbox.project.cwd, path.join(sandbox.project.cwd, "project-docs")]) {
    if (!fs.existsSync(path.join(root, ".git"))) { git(root, ["init"]); git(root, ["symbolic-ref", "HEAD", "refs/heads/main"]); }
    git(root, ["add", "-A"]);
    if (git(root, ["status", "--porcelain"]).length > 0) git(root, ["commit", "-m", "isolated acceptance baseline"]);
    expect(path.resolve(git(root, ["rev-parse", "--show-toplevel"])).toLowerCase()).toBe(path.resolve(root).toLowerCase());
  }
  return data(await readMutationSnapshot({ project: sandbox.project, version: { kind: "baseline" } }), "read actual initialized baseline");
}
function moduleDefinitions(depth: 1 | 3): Module[] {
  const names = depth === 1 ? ["root"] : ["root", "parent", "leaf"];
  return names.map((name, index) => {
    const root = `[FSD]-acceptance_fixture${index === 0 ? "" : index === 1 ? "-parent" : "-parent-leaf"}`;
    const responsibility = `${root}:${index === names.length - 1 ? "engine" : index === 0 ? "parent" : "leaf"}`;
    const testRoot = `[TDD]-acceptance_fixture_${name}_test`;
    return { root, file: `fsd/${root}.md`, responsibility, test: `${root}:TEST`, testRoot, testFile: `tdd/${testRoot}.md`,
      artifact: `tests/${name}.test.cjs`, quality: `quality_${name}`, runs: index === 0 ? ["root_dogfood", "root_system_contract"] : [`module_${name}`] };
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
  });
  globalThis.test('root_dogfood actual rejected input through the installed Vitest runner', () => {
    assert.throws(() => sum('2', 3), TypeError);
  });
} else {
const runId = process.argv[2];
const behavior = JSON.parse(process.argv[3] || '{}');
if (process.argv.includes('--historical-control') && runId === 'root_dogfood') behavior.mode = 'controlled';
if (process.argv.includes('--continuity-control')) behavior.mode = 'controlled';
if (process.argv[4] === '--assert-literal-argv') assert.deepEqual(process.argv.slice(5), ['two words', 'a&b']);
(async () => {
assert.equal(sum(2, 3), 5);
const api = runId.includes('leaf') ? layer2 : runId.includes('parent') ? layer1 : layer0;
assert.equal(await api('input'), 'ok');
await assert.rejects(api(42), { code: 'USAGE_ERROR' });
await assert.rejects(api('state-boundary'), { code: 'PHASE_NOT_OPEN' });
await assert.rejects(api('io-failure'), { code: 'READ_FAILED' });
if (runId === 'root_system_contract') assert.throws(() => sum('2', 3), TypeError);
else if (runId === 'root_dogfood') assert.deepEqual([sum(1, 2), sum(3, 4)], [3, 7]);
else if (runId === 'module_parent') assert.equal(sum(sum(1, 2), 4), 7);
else if (runId === 'module_leaf') assert.equal(sum(-3, 3), 0);
const event = { runId, pid: process.pid, nonce: randomUUID(), cwd: process.cwd(), marker: process.env.AIT_TEST_MARKER || null };
fs.appendFileSync(path.join(process.cwd(), 'run-events.jsonl'), JSON.stringify(event) + '\n');
const stdout = behavior.stdout || 'stdout α 中文\n'.repeat(behavior.stdoutCount || 0);
const stderr = behavior.stderr || 'stderr β 单独\n'.repeat(behavior.stderrCount || 0);
if (stdout) process.stdout.write(stdout);
if (stderr) process.stderr.write(stderr);
if (behavior.mode === 'mutate') fs.appendFileSync(path.join(process.cwd(), 'src/engine.cjs'), '// actual process mutation\n');
if (behavior.mode === 'signal') process.kill(process.pid, 'SIGTERM');
else if (behavior.mode === 'wait') setTimeout(() => { fs.writeFileSync(path.join(process.cwd(), 'completed-' + runId), 'actual child finished'); process.stdout.write('wait-completed\n'); }, behavior.waitMs || 2000);
else if (behavior.mode === 'exit') { process.stderr.write('requested failure\n'); process.exitCode = behavior.exitCode || 9; }
else if (behavior.mode === 'controlled' && fs.existsSync(path.join(process.cwd(), 'fail-' + runId))) { process.stderr.write('controlled failure\n'); process.exitCode = 7; }
else if (behavior.mode === 'tap_skip') process.stdout.write('TAP version 13\nok 1 - actual assertion # SKIP fixture skip\n1..1\n');
else if (behavior.mode === 'text_skipped') process.stdout.write('Documentation mentions skipped and failed; the actual assertions above passed.\n');
else if (behavior.mode === 'json') process.stdout.write(JSON.stringify(behavior.reportPadding ? { ...behavior.report, padding: 'x'.repeat(behavior.reportPadding) } : behavior.report));
else process.stdout.write('scenario=' + runId + ' assertions=passed\n');
})().catch((error) => { console.error(error); process.exitCode = 1; });
}
`;

async function makeFixture(sandbox: Sandbox, depth: 1 | 3 = 3): Promise<Fixture> {
  const baseline = await initialize(sandbox); const modules = moduleDefinitions(depth); const fixture = { ...sandbox, baseline, modules };
  expect(data(await openVersion({ project: fixture.project, version: VERSION }), "open actual version").phase).toBe("empty");
  const prdRoot = "[PRD]-acceptance_fixture", requirement = `${prdRoot}:layered_runs`, prdFile = `prd/${prdRoot}.md`;
  const prdGraph = graph(); prdGraph.nodes.set.push(node(prdRoot, prdFile, "prd", null, "root"), node(requirement, prdFile, "prd", prdRoot, "responsibility"));
  await apply(fixture, "prd", { kind: "prd", file: prdFile }, { graph: prdGraph, decisions: [
    add(prdRoot, prdFile, `<!-- @id:${prdRoot} -->\n## 分层验收产品边界\n维护每层独立运行、当前来源和真实失败结果。\n`, null),
    add(requirement, prdFile, `<!-- @id:${requirement} -->\n## 分层验收需求\n**用户故事:** 作为维护者，我希望每个必需run独立完成，以便父层不借用子层成功。\n#### 验收标准\n1. WHEN 验收实际运行 THEN 系统 SHALL 核对每个run、实际日志和当前来源。\n`, prdRoot),
  ] });
  expect(data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm actual PRD").phase).toBe("prd-confirm");
  for (let index = 0; index < modules.length; index += 1) {
    const current = modules[index]!, parent = modules[index - 1]; const change = graph();
    change.nodes.set.push(node(current.root, current.file, "fsd", null, "root"), node(current.responsibility, current.file, "fsd", current.root, "responsibility"), node(current.test, current.file, "fsd", current.root, "test"));
    if (parent === undefined) change.add.push({ src: prdRoot, dst: current.root, rel: "derives" }, { src: requirement, dst: current.responsibility, rel: "derives" });
    else change.add.push({ src: parent.responsibility, dst: current.root, rel: "decomposes" });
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
  // A prior birth cannot discharge the later influence from coverage changes.
  for (const current of modules) {
    const snapshot = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: VERSION } }), "current test design");
    const document = snapshot.semantic.documents.find((entry) => entry.file === current.testFile)!;
    await apply(fixture, "tdd", { kind: "tdd", file: current.testFile, parent: current.test }, { graph: graph(), decisions: document.chunks.map((range) => ({ id: range.id, action: "keep" as const,
      before: { file: document.file, documentSha256: document.sha256, range }, reason: "重新核对全部后生覆盖与模块前置，明确保留实际测试设计。" })) });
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
async function withFixture<T>(work: (fixture: Fixture) => Promise<T>, depth: 1 | 3 = 1): Promise<T> {
  return withSandbox(async (sandbox) => work(await makeFixture(sandbox, depth)));
}
function events(fixture: Pick<Fixture, "project">): Event[] {
  const file = path.join(fixture.project.cwd, "run-events.jsonl");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Event) : [];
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
type ContinuityChange = "unchanged" | "source" | "coverage";
async function retainDocument(fixture: Fixture, version: string, layer: Protocol.Layer,
  scope: Parameters<typeof reviewLayer>[0]["scope"], file: string, change: ContinuityChange = "unchanged", includeImplementation = false): Promise<void> {
  const snapshot = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: version } }), "read next-round document sources");
  const document = snapshot.semantic.documents.find((entry) => entry.file === file);
  if (document === undefined) throw new Error(`Missing actual inherited document ${file}`);
  const delta = graph();
  const decisions: Specs.Decision[] = document.chunks.map((range) => {
    const before = { file, documentSha256: document.sha256, range };
    if (change === "source" && range.id === IMPL_ROOT) {
      const chunk = snapshot.semantic.chunks.find((entry) => entry.id === range.id)!;
      return { id: range.id, action: "modify", before, content: chunk.content + "\nsum 将两个参数组成数组并逐项核对 number 类型，再按既有约定相加或拒绝；返回值与错误保持兼容。\n",
        reason: "实际变更相关文件设计，保留其余设计与制品。" };
    }
    return { id: range.id, action: "keep", before, reason: "本轮完整分析当前来源，明确保留未改变的正文、图与测试责任。" };
  });
  if (change === "coverage") {
    const leaf = fixture.modules.at(-1)!;
    // This existing responsibility is the implementation's actual details
    // source. An internal TDD chunk would not be a legal unit-test subject.
    delta.testCoverage.set.push({ test: IMPL_TEST, kind: "unit", subjects: [IMPL_ROOT, leaf.responsibility], testTdds: [leaf.testFile],
      childTests: [], unitTargets: [], requiredRuns: [{ id: "unit_engine", testTdd: leaf.testFile, scenario: null }] });
  }
  await apply(fixture, layer, scope, { graph: delta, decisions },
    includeImplementation ? snapshot.semantic.chunks.filter((chunk) => chunk.file === IMPL_FILE) : []);
}
async function advanceContinuityVersion(fixture: Fixture, version: string, change: ContinuityChange = "unchanged"): Promise<void> {
  const opened = data(await openVersion({ project: fixture.project, version }), "open real next baseline round");
  expect(opened).toMatchObject({ version, phase: "empty", basedOn: version === NEXT_VERSION ? VERSION : NEXT_VERSION });
  const prdRoot = "[PRD]-acceptance_fixture", prdFile = `prd/${prdRoot}.md`;
  await retainDocument(fixture, version, "prd", { kind: "prd", file: prdFile }, prdFile);
  expect(data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm retained next-round PRD").phase).toBe("prd-confirm");
  const retainFsd = async (includeImplementation = false): Promise<void> => {
    for (let index = 0; index < fixture.modules.length; index += 1) {
      const current = fixture.modules[index]!, parent = fixture.modules[index - 1];
      await retainDocument(fixture, version, "fsd", parent === undefined ? { kind: "fsd", file: current.file, parent: prdRoot }
        : { kind: "decompose", file: current.file, parent: parent.responsibility, childRoot: current.root }, current.file, "unchanged", includeImplementation);
    }
    const fsd = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: version } }), "next-round unchanged FSD");
    const reviews = data(await readInterfaceReviewRecords({ project: fixture.project, version }), "next-round real review records");
    const context = data(buildInterfaceReviewContext({ snapshot: fsd.semantic, existing: reviews.records }), "next-round interface sources");
    expect(data(await confirmLayer({ project: fixture.project, layer: "fsd", review: reviewSubmission(context) }), "confirm retained next-round FSD").phase).toBe("fsd-confirm");
  };
  await retainFsd();
  const beforeDesign = change === "unchanged" ? null : data(Acceptance.planAcceptance(await planInput(fixture, {}, version)), "observe unchanged bytes before the design decision");
  const testBytes = change === "unchanged" ? [] : fixture.modules.map((current) => ({ current, bytes: fs.readFileSync(path.join(fixture.project.cwd, current.artifact)) }));
  const leaf = fixture.modules.at(-1)!;
  await retainDocument(fixture, version, "tdd", { kind: "tdd", file: IMPL_FILE, parent: leaf.responsibility }, IMPL_FILE, change);
  if (change === "coverage") {
    // The changed unit coverage affects each locked FSD TEST. Reopen the
    // fixture's actual FSD layer and settle those decisions before TDD again.
    expect(data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "reopen fixture FSD for actual coverage influence").phase).toBe("fsd-creating");
    await retainFsd(true);
    await retainDocument(fixture, version, "tdd", { kind: "tdd", file: IMPL_FILE, parent: leaf.responsibility }, IMPL_FILE);
  }
  // Accept each testing file after the actual implementation/coverage decision,
  // so its public lifecycle analysis discharges that decision's real influence.
  for (const current of fixture.modules) await retainDocument(fixture, version, "tdd",
    { kind: "tdd", file: current.testFile, parent: current.test }, current.testFile, "unchanged", change !== "unchanged");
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
    expect(REVISED_IMPLEMENTATION).not.toBe(IMPLEMENTATION);
    fs.writeFileSync(path.join(fixture.project.cwd, IMPL_ARTIFACT), REVISED_IMPLEMENTATION);
    data(await completeGeneration({ project: fixture.project, generationToken: prepared.delivery.token, changedFiles: [IMPL_ARTIFACT] }), "bind actual artifact to changed design");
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
async function mergeAcceptedVersion(fixture: Fixture, version: string): Promise<VersionOwner.FinalConfirmation> {
  const before = events(fixture);
  const confirmation = data(await confirmVersion({ project: fixture.project, version, accepted: true }), "confirm real accepted continuity version");
  expect(confirmation.acceptance).toMatchObject({ ran: false, passed: true, exitCode: 0 });
  expect(events(fixture)).toEqual(before);
  const saved = data(await VersionOwner.readFinalConfirmation({ project: fixture.project, version }), "read real saved continuity confirmation");
  expect(saved?.result.acceptance).toEqual(confirmation.acceptance);
  expect(data(await mergeVersion({ project: fixture.project, version, accepted: true, confirmationToken: confirmation.confirmationToken }), "merge real continuity version").merged).toBe(true);
  expect(events(fixture)).toEqual(before);
  return confirmation;
}
interface ReferencePointer { version: string; recordId: string; payloadHash: string; }
interface ReferencePayload { schema: "acceptance-reference/1"; source: ReferencePointer; original: ReferencePointer;
  runId: string; target: string; sourceFingerprint: string; materialFingerprint: string; logSha256: string; }
function referencePayload(record: Registry.Record<string>): ReferencePayload {
  return JSON.parse(Buffer.from(record.payload).toString("utf8")) as ReferencePayload;
}
function assertInheritedExecution(evidence: Acceptance.Evidence, original: Acceptance.Evidence, plan: Acceptance.Plan): void {
  const { sourceFingerprint: _originalFingerprint, reason: _originalReason, ...execution } = original;
  const { sourceFingerprint, reason, ...projected } = evidence;
  expect(projected).toEqual(execution);
  expect(sourceFingerprint).toBe(plan.runFingerprints.find((entry) => entry.runId === evidence.runId)!.fingerprint);
  expect(reason).toMatch(/^Reused from merged baseline /);
}
function evidenceByRun(evidence: Acceptance.Evidence[]): Acceptance.Evidence[] {
  return [...evidence].sort((left, right) => left.runId.localeCompare(right.runId));
}
function assertCompactReferences(records: Acceptance.Records, original: Acceptance.Outcome, plan: Acceptance.Plan,
  sourceVersion: string, sourceLedger: Registry.LedgerSnapshot<string>): void {
  expect(records.check.passed, JSON.stringify(records.check.issues)).toBe(true);
  expect(records.inherited).toHaveLength(plan.runs.length);
  expect(records.ledger.records).toHaveLength(plan.runs.length);
  for (const entry of records.inherited!) {
    const payload = referencePayload(entry.reference), execution = original.evidence.find((item) => item.runId === payload.runId)!;
    const physical = sourceLedger.records.find((record) => record.id === payload.source.recordId)!;
    expect(Object.keys(payload).sort()).toEqual(["schema", "source", "original", "runId", "target", "sourceFingerprint", "materialFingerprint", "logSha256"].sort());
    expect(payload.schema).toBe("acceptance-reference/1");
    expect(payload.source).toEqual({ version: sourceVersion, recordId: physical.id, payloadHash: physical.payloadHash });
    expect(payload.original).toEqual({ version: VERSION, recordId: execution.id, payloadHash: entry.original.payloadHash });
    expect(entry.original.id).toBe(execution.id); expect(entry.original.version).toBe(VERSION);
    expect(JSON.parse(Buffer.from(entry.original.payload).toString("utf8")).schema).toBe("ait-acceptance-result/1");
    expect(payload.logSha256).toBe(digest(fs.readFileSync(execution.logRef!)));
    expect(Buffer.from(entry.reference.payload).toString("utf8")).not.toContain(execution.logRef!);
    expect(entry.reference.payload.byteLength).toBeLessThan(entry.original.payload.byteLength);
    expect(entry.reference.id).not.toBe(execution.id);
    expect(records.ledger.records.some((record) => record.id === execution.id)).toBe(false);
    assertInheritedExecution(entry.evidence, execution, plan);
  }
}
async function appendNegativeReference(fixture: Fixture, records: Acceptance.Records, payload: unknown,
  recordId = id("negative-acceptance-reference")): Promise<() => void> {
  const last = records.ledger.records.reduce((latest, record) => Math.max(latest, Date.parse(record.recordedAt)), 0);
  const content = new Uint8Array(Buffer.from(JSON.stringify(payload) + "\n"));
  const record: Registry.Record<string> = { ...records.inherited![0]!.reference, id: recordId,
    recordedAt: new Date(last + 1).toISOString(), payload: content, payloadHash: digest(content) };
  const writes = data(Registry.proposeRecord({ project: fixture.project, existing: records.ledger, record }), "append labelled negative reference through Registry");
  const originals = writes.changes.map((change) => {
    const file = path.join(writes.scope.root, change.path);
    return { file, bytes: fs.existsSync(file) ? fs.readFileSync(file) : null };
  });
  data(await commitWriteSet({ writeSet: writes }), "persist finite negative reference fixture");
  return () => { for (const original of originals) {
    expect(outsideOriginalRoot(original.file)).toBe(true);
    if (original.bytes === null) fs.unlinkSync(original.file); else fs.writeFileSync(original.file, original.bytes);
  } };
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
function assertRealProcessFacts(outcome: Acceptance.Outcome, plan: Acceptance.Plan): void {
  expect(outcome.ran).toBe(true); expect(outcome.passed, JSON.stringify(outcome.issues)).toBe(true); expect(outcome.exitCode).toBe(0);
  expect(outcome.evidence.map((entry) => entry.runId).sort()).toEqual(plan.runs.map((entry) => entry.id).sort());
  expect(new Set(outcome.evidence.map((entry) => entry.id)).size).toBe(plan.runs.length);
  for (const evidence of outcome.evidence) {
    expect(evidence.status).toBe("passed"); expect(evidence.startedAt).not.toBeNull(); expect(evidence.finishedAt).not.toBeNull();
    expect(evidence.exitCode).toBe(0); expect(evidence.signal).toBeNull(); expect(evidence.logRef).not.toBeNull();
    expect(evidence.sourceFingerprint).toBe(plan.runFingerprints.find((entry) => entry.runId === evidence.runId)!.fingerprint);
  }
}
function assertRealEvidence(outcome: Acceptance.Outcome, plan: Acceptance.Plan): void {
  assertRealProcessFacts(outcome, plan);
  for (const evidence of outcome.evidence) {
    expect(fs.readFileSync(evidence.logRef!, "utf8")).toContain(evidence.runId);
    const log = decodedLog(evidence.logRef!);
    expect(log.stdout).toContain(evidence.runId);
    expect(log.command).toEqual(plan.runs.find((run) => run.id === evidence.runId)!.command);
    const { status, startedAt, finishedAt, exitCode, signal, reason } = evidence;
    expect(log.result).toEqual({ status, startedAt, finishedAt, exitCode, signal, reason });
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
function decodedLog(file: string): { command: Acceptance.Command; stdout: string; stderr: string; result: Record<string, unknown> } {
  const input = fs.readFileSync(file); const prefix = "[command]\n";
  if (!input.subarray(0, prefix.length).equals(Buffer.from(prefix))) throw new Error("Log lacks its actual command");
  let offset = input.indexOf(10, prefix.length);
  if (offset < 0) throw new Error("Log contains an incomplete command");
  const command = JSON.parse(input.subarray(prefix.length, offset).toString("utf8")) as Acceptance.Command;
  offset += 1;
  const channels: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] };
  let result: Record<string, unknown> | null = null;
  while (offset < input.length) {
    const suffix = "\n[result]\n";
    if (input.subarray(offset, offset + suffix.length).equals(Buffer.from(suffix))) {
      result = JSON.parse(input.subarray(offset + suffix.length).toString("utf8")) as Record<string, unknown>;
      break;
    }
    const end = input.indexOf(10, offset); if (end < 0) throw new Error("Log contains an incomplete stream header");
    const header = /^\[(stdout|stderr) (\d+) bytes\]$/.exec(input.subarray(offset, end).toString("utf8"));
    if (header === null) throw new Error("Log does not identify its captured stream bytes");
    const length = Number(header[2]); offset = end + 1;
    if (offset + length > input.length) throw new Error("Log truncated an actual stream chunk");
    channels[header[1] as "stdout" | "stderr"].push(input.subarray(offset, offset + length)); offset += length;
  }
  if (result === null) throw new Error("Log lacks its actual exit result");
  return { command, stdout: Buffer.concat(channels.stdout).toString("utf8"), stderr: Buffer.concat(channels.stderr).toString("utf8"), result };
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
  it("current facts keep saved and current plans distinct, match independent owners and retain real latest failures and log staleness", { timeout: 300_000 }, async () => {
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
      const actualLog = second.evidence.find((item) => item.runId === "root_system_contract")!.logRef!, logBytes = fs.readFileSync(actualLog);
      try {
        fs.appendFileSync(actualLog, "foreign bytes after the actual full log\n");
        const stale = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }), "actual changed log current facts");
        expect(stale.records.check.passed).toBe(false);
        expect(stale.records.evidence.find((item) => item.logRef === actualLog)?.status).toBe("stale");
        expect(stale.currentPlan!.reusableEvidenceIds).not.toContain(second.evidence.find((item) => item.logRef === actualLog)!.id);
        expect(stale.configuration.plan).toEqual(plan); expect(stale.currentPlan!.fingerprint).toBe(plan.fingerprint);
      } finally { fs.writeFileSync(actualLog, logBytes); }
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

describe("module_acceptance_acceptance_tests", () => {
  it("reuses every actual passed run for confirm without adding results or logs, while explicit run executes the full plan", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture), first = await run(fixture, plan); assertRealEvidence(first, plan);
      const originalRecords = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "original passed records");
      const originalLogs = first.evidence.map((entry) => [entry.logRef!, digest(fs.readFileSync(entry.logRef!))]);
      const counter = events(fixture);
      const outcome = data(await Acceptance.executeAcceptance({ project: fixture.project, plan, purpose: "version.confirm" }), "confirm reuses all current evidence");
      expect(outcome).toMatchObject({ ran: false, passed: true, exitCode: 0, changedFiles: [] });
      expect(outcome.evidence).toEqual(plan.runs.map((run) => first.evidence.find((entry) => entry.runId === run.id)!));
      expect(events(fixture)).toEqual(counter);
      const after = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "ledger after all-reuse confirm");
      expect(after.ledger.records).toEqual(originalRecords.ledger.records);
      expect(after.ledger.activeIds).toEqual(originalRecords.ledger.activeIds);
      for (const [file, hash] of originalLogs) expect(digest(fs.readFileSync(file!))).toBe(hash);
      const explicit = data(await Acceptance.runAcceptance({ project: fixture.project, plan }), "ordinary explicit run executes all required runs");
      assertRealEvidence(explicit, plan); expect(events(fixture)).toHaveLength(counter.length + plan.runs.length);
      for (const item of explicit.evidence) expect(first.evidence.some((old) => old.id === item.id)).toBe(false);
      expect(data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "all repeated real results").evidence).toHaveLength(plan.runs.length * 2);
    });
  });

  it("runs only the latest failed required run and never revives its older passed result", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture, { root_dogfood: { mode: "controlled" } });
      const first = await run(fixture, plan); assertRealEvidence(first, plan);
      const controlled = path.join(fixture.project.cwd, "fail-root_dogfood"); fs.writeFileSync(controlled, "fail the next actual run\n");
      const latest = await run(fixture, plan); expect(latest.passed).toBe(false);
      const failed = latest.evidence.find((entry) => entry.runId === "root_dogfood")!;
      expect(failed).toMatchObject({ status: "failed", exitCode: 7 });
      fs.unlinkSync(controlled); const before = events(fixture);
      const outcome = data(await Acceptance.executeAcceptance({ project: fixture.project, plan, purpose: "version.confirm" }), "confirm selects latest failed run");
      expect(outcome).toMatchObject({ ran: true, passed: true, exitCode: 0 });
      expect(events(fixture).slice(before.length).map((entry) => entry.runId)).toEqual(["root_dogfood"]);
      expect(outcome.evidence.find((entry) => entry.runId === "root_dogfood")).toMatchObject({ status: "passed", exitCode: 0 });
      for (const entry of latest.evidence.filter((entry) => entry.runId !== "root_dogfood"))
        expect(outcome.evidence.find((item) => item.runId === entry.runId)).toEqual(entry);
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "selective append");
      expect(records.evidence).toHaveLength(plan.runs.length * 2 + 1);
      expect(records.evidence.find((entry) => entry.id === first.evidence.find((entry) => entry.runId === "root_dogfood")!.id)?.status).toBe("passed");
      expect(outcome.evidence).not.toContainEqual(first.evidence.find((entry) => entry.runId === "root_dogfood"));
    });
  });

  it("invalidates a changed command between calls and reuses the other current results", { timeout: 180_000 }, async () => {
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
      expect(events(fixture).slice(before.length).map((entry) => entry.runId)).toEqual(["root_dogfood"]);
      expect(events(fixture).at(-1)?.marker).toBe("updated command input");
      for (const reused of first.evidence.filter((entry) => entry.runId !== "root_dogfood")) expect(outcome.evidence).toContainEqual(reused);
    });
  });

  it("invalidates regenerated leaf TEST inputs and ancestor modules while retaining unrelated file results", { timeout: 240_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture), first = await run(fixture, plan); assertRealEvidence(first, plan);
      const leaf = fixture.modules[2]!;
      const delivery = data(await prepareGeneration({ project: fixture.project, tdd: leaf.testFile }), "prepare actual leaf test revision");
      if (delivery.mode !== "prepare") throw new Error("Expected a genuine leaf TEST delivery");
      fs.appendFileSync(path.join(fixture.project.cwd, leaf.artifact), "\n// next ordinary TEST revision\n");
      data(await completeGeneration({ project: fixture.project, generationToken: delivery.delivery.token, changedFiles: [leaf.artifact] }), "record actual revised TEST bytes");
      const updated = await configure(fixture);
      const changed = updated.runFingerprints.filter((entry) => entry.fingerprint !== plan.runFingerprints.find((old) => old.runId === entry.runId)!.fingerprint).map((entry) => entry.runId);
      expect(changed.sort()).toEqual(["quality_leaf", "unit_engine", "module_leaf", "module_parent", "root_dogfood", "root_system_contract"].sort());
      const unrelated = first.evidence.filter((entry) => ["quality_root", "quality_parent"].includes(entry.runId));
      expect(updated.reusableEvidenceIds.sort()).toEqual(unrelated.map((entry) => entry.id).sort());
      const before = events(fixture);
      const outcome = data(await Acceptance.executeAcceptance({ project: fixture.project, plan: updated, purpose: "version.confirm" }), "confirm revised managed TEST input");
      assertRealEvidence(outcome, updated);
      expect(events(fixture).slice(before.length).map((entry) => entry.runId).sort()).toEqual(changed.sort());
      for (const reused of unrelated) expect(outcome.evidence).toContainEqual(reused);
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
      expect(decodedLog(actual.logRef!).stderr).toContain("requested failure");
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
      const plan = await configure(fixture, { unit_engine: { mode, waitMs: 2000, timeoutMs: 150 } });
      const outcome = await run(fixture, plan); const actual = outcome.evidence.find((entry) => entry.runId === "unit_engine")!;
      expect(outcome.ran).toBe(true); expect(outcome.passed).toBe(false); expect(actual.status).toBe("failed");
      expect(actual.startedAt).not.toBeNull(); expect(actual.finishedAt).not.toBeNull(); expect(actual.reason).not.toBeNull();
      if (mode === "wait") expect(actual.reason).toMatch(/timeout|exceeded/i);
      else expect(actual.signal !== null || actual.exitCode !== 0).toBe(true);
      expect(outcome.evidence.filter((entry) => entry.runId.startsWith("root_")).every((entry) => entry.status === "not-run")).toBe(true);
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
      expect(actual).toMatchObject({ status: "failed", startedAt: null, finishedAt: null, exitCode: null, signal: null });
      expect(actual.reason).toMatch(/start|spawn|executable/i); expect(events(fixture)).toEqual([]);
    });
  });

  it("marks real source mutation stale and never patches its original fingerprint", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const before = fs.readFileSync(path.join(fixture.project.cwd, IMPL_ARTIFACT));
      const plan = await configure(fixture, { unit_engine: { mode: "mutate" } });
      const baselineBeforeRun = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "baseline" } }), "configured baseline before source mutation");
      const baselineTreeBeforeRun = tree(fixture.project.docsRoot);
      const baselineBytes = baselineBeforeRun.storage.entries.flatMap((entry): [string, Buffer][] => entry.state === "loaded"
        ? [[entry.path, fs.readFileSync(path.join(fixture.project.cwd, entry.path))]] : []);
      const outcome = await run(fixture, plan); const actual = outcome.evidence.find((entry) => entry.runId === "unit_engine")!;
      expect(outcome.ran).toBe(true); expect(outcome.passed).toBe(false); expect(actual.status).toBe("stale");
      expect(actual.sourceFingerprint).toBe(plan.runFingerprints.find((entry) => entry.runId === "unit_engine")!.fingerprint);
      expect(outcome.changedFiles).toContain(IMPL_ARTIFACT); expect(fs.readFileSync(path.join(fixture.project.cwd, IMPL_ARTIFACT))).not.toEqual(before);
      for (const item of outcome.evidence.filter((entry) => entry.runId.startsWith("root_"))) {
        expect(item.startedAt).not.toBeNull(); expect(item.status).toBe("stale");
        expect(item.sourceFingerprint).toBe(plan.runFingerprints.find((entry) => entry.runId === item.runId)!.fingerprint);
      }
      expect(data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "stale actual source").check.passed).toBe(false);
      const baseline = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "baseline" } }), "baseline remains isolated");
      expect(baseline.semantic).toEqual(fixture.baseline.semantic);
      expect(baseline.storage).toEqual(fixture.baseline.storage);
      expect(baseline.profileState).toEqual(fixture.baseline.profileState);
      expect(baseline.history).toEqual(fixture.baseline.history);
      expect(baseline).toEqual(baselineBeforeRun);
      expect(tree(fixture.project.docsRoot)).toEqual(baselineTreeBeforeRun);
      for (const [file, bytes] of baselineBytes) expect(fs.readFileSync(path.join(fixture.project.cwd, file))).toEqual(bytes);
    });
  });

  it("captures complete stdout/stderr bytes, Unicode, cwd and an explicit safe environment", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const stdout = "stdout α 中文\n".repeat(8192), stderr = "stderr β 单独\n".repeat(4096);
      const plan = await configure(fixture, { root_dogfood: { stdoutCount: 8192, stderrCount: 4096, env: { AIT_TEST_MARKER: "private child value" } } });
      const outcome = await run(fixture, plan); assertRealEvidence(outcome, plan);
      const actual = outcome.evidence.find((entry) => entry.runId === "root_dogfood")!; const log = decodedLog(actual.logRef!);
      expect(log.stdout).toBe(stdout + "scenario=root_dogfood assertions=passed\n"); expect(log.stderr).toBe(stderr);
      expect(events(fixture).find((entry) => entry.runId === "root_dogfood")).toMatchObject({ cwd: fixture.project.cwd, marker: "private child value" });
      const input = await planInput(fixture); input.configuredRuns[0]!.command.env = { AIT_TEST_SECRET: "fixture-only-not-a-secret" };
      const rejected = failure(await Acceptance.readAcceptanceSources({ project: fixture.project, version: VERSION, configuredRuns: input.configuredRuns }), "ACCEPTANCE_PLAN_INVALID");
      expect(rejected.details?.effect).toBe("none"); expect(JSON.stringify(rejected)).not.toContain("fixture-only-not-a-secret");
    });
  });

  it("reports actual log persistence failure after real processes have run", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture);
      const logs = path.join(fixture.project.metaRoot, "acceptance", VERSION, "logs");
      const originalRename = fs.promises.rename; let injected = 0;
      const renameSpy = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
        if (path.dirname(String(to)) === logs && injected === 0) {
          injected += 1; throw Object.assign(new Error("controlled actual log persistence EIO"), { code: "EIO" });
        }
        return originalRename(from, to);
      });
      let result: Protocol.Result<Acceptance.Outcome>;
      try { result = await Acceptance.runAcceptance({ project: fixture.project, plan }); }
      finally { renameSpy.mockRestore(); }
      const rejected = failure(result!, "WRITE_FAILED");
      expect(injected).toBe(1); expect(rejected.error).toContain("controlled actual log persistence EIO");
      expect(rejected.details?.effect).toBe("partial");
      expect(events(fixture).map((entry) => entry.runId)).toEqual(plan.runs.map((entry) => entry.id));
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "failed persistence cannot fabricate evidence");
      expect(records.evidence).toEqual([]); expect(records.check.passed).toBe(false);
    });
  });

  it("uses TAP directives and structured skip counts while ordinary skipped wording remains a normal program", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      for (const [name, behavior, expected] of [
        ["plain wording", { mode: "text_skipped" }, "passed"],
        ["TAP directive", { mode: "tap_skip" }, "skipped"],
        ["structured skip", { mode: "json", reporter: "joined", report: {
          numTotalTestSuites: 1, numPassedTestSuites: 1, numFailedTestSuites: 0, numPendingTestSuites: 0,
          numTotalTests: 1, numPassedTests: 0, numFailedTests: 0, numPendingTests: 1, numTodoTests: 0, success: true,
          testResults: [{ name: "actual-root-pending.test.cjs", status: "passed", assertionResults: [{ fullName: "root_dogfood explicitly pending scenario", status: "pending" }] }],
        } }, "skipped"],
      ] as const) {
        const plan = await configure(fixture, { root_dogfood: behavior }, name); const outcome = await run(fixture, plan);
        expect(outcome.evidence.find((entry) => entry.runId === "root_dogfood")?.status).toBe(expected);
        expect(outcome.passed).toBe(expected === "passed");
        const facts = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }), "actual current facts preserve runner skip classification");
        expect(facts.records.check.passed).toBe(expected === "passed");
        const actual = outcome.evidence.find((entry) => entry.runId === "root_dogfood")!;
        expect(facts.records.evidence.find((entry) => entry.id === actual.id)?.status).toBe(expected);
        if (expected === "skipped") {
          const rejected = failure(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "ACCEPTANCE_FAILED");
          expect(rejected.details?.issues.some((entry) => entry.code === "ACCEPTANCE_SKIPPED")).toBe(true);
        }
      }
    });
  });

  it.each([
    { name: "empty object with joined reporter", reporter: "joined", report: {} },
    { name: "empty object with split reporter", reporter: "split", report: {} },
    { name: "zero collected tests", reporter: "joined", report: { numTotalTests: 0, numPendingTests: 0, testResults: [], success: true } },
    { name: "missing pending count", reporter: "joined", report: { numTotalTests: 1, numFailedTests: 0, testResults: [], success: true } },
    { name: "non-numeric test count", reporter: "joined", report: { numTotalTests: "1", numPendingTests: 0, testResults: [], success: true } },
    { name: "negative test count", reporter: "joined", report: { numTotalTests: -1, numPendingTests: 0, testResults: [], success: true } },
    { name: "explicit failed cases despite exit zero", reporter: "split", report: { numTotalTests: 1, numPendingTests: 0, numFailedTests: 1, testResults: [], success: false } },
  ] as const)("rejects a recognized runner with $name", { timeout: 120_000 }, async ({ name, reporter, report }) => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture, { root_dogfood: { mode: "json", reporter, report } }, name); const outcome = await run(fixture, plan);
      const actual = outcome.evidence.find((entry) => entry.runId === "root_dogfood")!;
      expect(actual.startedAt).not.toBeNull(); expect(actual.exitCode).toBe(0); expect(actual.status).toBe("failed"); expect(outcome.passed).toBe(false); expect(outcome.exitCode).toBe(0);
      expect(data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "invalid runner record").check.passed).toBe(false);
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
      const evidence = outcome.evidence.find((entry) => entry.runId === "root_dogfood")!;
      const report = JSON.parse(decodedLog(evidence.logRef!).stdout) as { numTotalTests: number; numPassedTests: number; numFailedTests: number;
        numPendingTests: number; numTodoTests: number; success: boolean; testResults: { name: string; assertionResults: { fullName: string; status: string }[] }[] };
      expect(report).toMatchObject({ numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true });
      expect(report.testResults).toHaveLength(1); expect(path.resolve(report.testResults[0]!.name)).toBe(actualTest);
      expect(report.testResults[0]!.assertionResults.map((entry) => entry.status)).toEqual(["passed", "passed"]);
      expect(report.testResults[0]!.assertionResults.every((entry) => entry.fullName.includes("root_dogfood"))).toBe(true);
      expect(data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "actual runner saved evidence").check.passed).toBe(true);
    });
  });

  it("refuses unverified recognized runner output beyond its parsing budget", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture, { root_dogfood: { mode: "json", reporter: "joined", reportPadding: 17 * 1024 * 1024,
        report: { numTotalTests: 1, numPendingTests: 0, numFailedTests: 0, testResults: [], success: true } } });
      const outcome = await run(fixture, plan); const actual = outcome.evidence.find((entry) => entry.runId === "root_dogfood")!;
      expect(outcome.ran).toBe(true); expect(outcome.passed).toBe(false); expect(actual.status).toBe("failed");
      expect(actual.reason).toMatch(/budget|verify|unverif/i); expect(fs.statSync(actual.logRef!).size).toBeGreaterThan(16 * 1024 * 1024);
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

  it("marks missing ordinary result logs stale without repairing historical records", { timeout: 120_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const outcome = await run(fixture, plan); assertRealEvidence(outcome, plan);
      const ledger = data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind: "acceptance" }), "saved immutable evidence");
      const hashes = ledger.records.map((entry) => [entry.id, entry.payloadHash]);
      fs.unlinkSync(outcome.evidence.find((entry) => entry.runId === "root_dogfood")!.logRef!);
      const beforeRead = tree(path.join(fixture.project.cwd, "project-docs"));
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "missing actual log");
      expect(records.check.passed).toBe(false); expect(records.evidence.find((entry) => entry.runId === "root_dogfood")?.status).toBe("stale");
      expect(data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind: "acceptance" }), "history remains original").records.map((entry) => [entry.id, entry.payloadHash])).toEqual(hashes);
      expect(tree(path.join(fixture.project.cwd, "project-docs"))).toEqual(beforeRead);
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
  it("confirms the latest passed results and reads their merged history without running commands", { timeout: 600_000 }, async () => {
    await withFixture(async (fixture) => {
      for (const root of [fixture.project.cwd, path.dirname(fixture.project.docsRoot)]) {
        git(root, ["config", "--local", "user.name", "historical-acceptance-fixture"]);
        git(root, ["config", "--local", "user.email", "historical-acceptance@localhost"]);
      }
      const { plan, publicPlan } = await configurePublic(fixture, true);
      const control = path.join(fixture.project.cwd, "fail-root_dogfood");
      fs.writeFileSync(control, "fail the first real historical run\n");
      const first = await run(fixture, plan);
      expect(first).toMatchObject({ ran: true, passed: false, exitCode: 7 });
      expect(first.evidence.find((entry) => entry.runId === "root_dogfood")).toMatchObject({ status: "failed", exitCode: 7 });
      const rejected = failure(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "ACCEPTANCE_FAILED");
      expect(rejected.details?.issues.some((entry) => entry.code === "ACCEPTANCE_FAILED")).toBe(true);
      fs.unlinkSync(control);
      const second = await run(fixture, plan); assertRealEvidence(second, plan);
      const beforeConfirm = events(fixture);
      const confirmation = data(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "confirm actual failed-then-passed version");
      expect(confirmation.acceptance).toMatchObject({ ran: false, passed: true, exitCode: 0 });
      expect(events(fixture)).toEqual(beforeConfirm);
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
      expect(shown.evidence.map((entry) => entry.id).sort()).toEqual(second.evidence.map((entry) => entry.id).sort());
      failure(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }), "NO_ACTIVE_VERSION");
      expect(data(await Acceptance.readAcceptanceView({ project: fixture.project, version: VERSION, mode: "historical" }), "repeat normal historical read")).toEqual(shown);
      expect(tree(fixture.base)).toEqual(before); expect(events(fixture)).toEqual(beforeConfirm);
    });
  });
});

describe("module_acceptance_acceptance_tests | merged baseline continuity", () => {
  it("carries actual executions through two real merged baselines using compact direct references without new TEST events", { timeout: 600_000 }, async () => {
    await withFixture(async (fixture) => {
      const { plan: baselinePlan } = await configurePublic(fixture);
      const original = await run(fixture, baselinePlan); assertRealEvidence(original, baselinePlan);
      const firstLedger = data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind: "acceptance" }), "original execution ledger");
      const originalBytes = firstLedger.records.map((record) => [record.id, digest(record.payload)]);
      const originalLogs = original.evidence.map((entry) => [entry.logRef!, digest(fs.readFileSync(entry.logRef!))]);
      const firstConfirmation = await mergeAcceptedVersion(fixture, VERSION);
      const counter = events(fixture);
      // Historical execution reconstruction must never depend on this local-only
      // plan. The real committed final outcome, snapshot and ledger remain intact.
      const firstLocalPlan = path.join(fixture.project.metaRoot, "acceptance", VERSION, "plan.local.json");
      expect(fs.existsSync(firstLocalPlan)).toBe(true); fs.unlinkSync(firstLocalPlan);
      await advanceContinuityVersion(fixture, NEXT_VERSION);
      const next = await configurePublic(fixture, false, NEXT_VERSION);
      const outcome = data(await Acceptance.executeAcceptance({ project: fixture.project, plan: next.plan, purpose: "version.confirm" }), "reuse directly merged original execution");
      expect(outcome).toMatchObject({ ran: false, passed: true, exitCode: 0, changedFiles: [] });
      expect(events(fixture)).toEqual(counter);
      for (const entry of outcome.evidence) assertInheritedExecution(entry, original.evidence.find((item) => item.runId === entry.runId)!, next.plan);
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: NEXT_VERSION }), "current resolved baseline references");
      assertCompactReferences(records, original, next.plan, VERSION, firstLedger);
      const nextLogs = path.join(fixture.project.metaRoot, "acceptance", NEXT_VERSION, "logs");
      expect(fs.existsSync(nextLogs) ? fs.readdirSync(nextLogs) : []).toEqual([]);
      const beforeRead = tree(fixture.base);
      const shown = data(await Acceptance.readAcceptanceView({ project: fixture.project, version: NEXT_VERSION }), "public current inherited evidence");
      expect(shown.check.passed).toBe(true); expect(evidenceByRun(shown.evidence)).toEqual(evidenceByRun(outcome.evidence));
      const facts = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: NEXT_VERSION }), "current inherited observation");
      expect(evidenceByRun(facts.records.evidence)).toEqual(evidenceByRun(outcome.evidence));
      expect(facts.currentPlan!.reusableEvidenceIds.sort()).toEqual(original.evidence.map((entry) => entry.id).sort());
      expect(tree(fixture.base)).toEqual(beforeRead);
      const secondConfirmation = await mergeAcceptedVersion(fixture, NEXT_VERSION);
      expect(evidenceByRun(secondConfirmation.acceptance.evidence)).toEqual(evidenceByRun(outcome.evidence));
      const nextLocalPlan = path.join(fixture.project.metaRoot, "acceptance", NEXT_VERSION, "plan.local.json");
      fs.unlinkSync(nextLocalPlan);
      await advanceContinuityVersion(fixture, THIRD_VERSION);
      const third = await configurePublic(fixture, false, THIRD_VERSION);
      const carried = data(await Acceptance.executeAcceptance({ project: fixture.project, plan: third.plan, purpose: "version.confirm" }), "resolve a real second reference hop to original execution");
      expect(carried).toMatchObject({ ran: false, passed: true, exitCode: 0 });
      expect(events(fixture)).toEqual(counter);
      const thirdRecords = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: THIRD_VERSION }), "third-round real reference chain");
      assertCompactReferences(thirdRecords, original, third.plan, NEXT_VERSION, records.ledger);
      const mergedThird = await mergeAcceptedVersion(fixture, THIRD_VERSION);
      expect(evidenceByRun(mergedThird.acceptance.evidence)).toEqual(evidenceByRun(carried.evidence));
      const historical = data(await Acceptance.readAcceptanceView({ project: fixture.project, version: THIRD_VERSION, mode: "historical" }), "merged reference history agrees with version confirmation");
      expect(historical.check.passed).toBe(true); expect(evidenceByRun(historical.evidence)).toEqual(evidenceByRun(carried.evidence));
      expect(data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind: "acceptance" }), "original payloads remain untouched").records.map((record) => [record.id, digest(record.payload)])).toEqual(originalBytes);
      for (const [file, hash] of originalLogs) expect(digest(fs.readFileSync(file!))).toBe(hash);
      expect(evidenceByRun(firstConfirmation.acceptance.evidence)).toEqual(evidenceByRun(original.evidence));
      expect(events(fixture)).toEqual(counter);
    }, 3);
  });

  it.each([
    { kind: "command", changed: ["unit_engine", "module_leaf", "module_parent", "root_dogfood", "root_system_contract"] },
    { kind: "artifact", changed: ["unit_engine", "module_leaf", "module_parent", "root_dogfood", "root_system_contract"] },
    { kind: "source", changed: ["unit_engine", "module_leaf", "module_parent", "root_dogfood", "root_system_contract"] },
    { kind: "coverage", changed: ["unit_engine", "module_leaf", "module_parent", "root_dogfood", "root_system_contract"] },
  ] as const)("reruns exact affected and prerequisite-parent runs after a real $kind change while retaining unrelated results", { timeout: 600_000 }, async ({ kind, changed }) => {
    await withFixture(async (fixture) => {
      const { plan: baselinePlan } = await configurePublic(fixture), original = await run(fixture, baselinePlan);
      assertRealEvidence(original, baselinePlan); await mergeAcceptedVersion(fixture, VERSION);
      const counter = events(fixture);
      await advanceContinuityVersion(fixture, NEXT_VERSION, kind === "source" || kind === "coverage" ? kind : "unchanged");
      if (kind === "artifact") {
        const prepared = data(await prepareGeneration({ project: fixture.project, version: NEXT_VERSION, tdd: IMPL_FILE }), "deliver actual implementation byte change");
        if (prepared.mode !== "prepare") throw new Error("Expected real implementation delivery");
        fs.appendFileSync(path.join(fixture.project.cwd, IMPL_ARTIFACT), "\n// changed managed implementation bytes\n");
        data(await completeGeneration({ project: fixture.project, generationToken: prepared.delivery.token, changedFiles: [IMPL_ARTIFACT] }), "receipt actual new implementation bytes");
      }
      const { plan } = await configurePublic(fixture, false, NEXT_VERSION, false, kind === "command" ? { unit_engine: ' "--changed-real-command"' } : {});
      const outcome = data(await Acceptance.executeAcceptance({ project: fixture.project, plan, purpose: "version.confirm" }), "confirm affected current sources only");
      expect(outcome).toMatchObject({ ran: true, passed: true, exitCode: 0 });
      const observed = events(fixture).slice(counter.length).map((entry) => entry.runId);
      expect([...observed].sort()).toEqual([...changed].sort());
      expect(observed.indexOf("module_leaf")).toBeGreaterThan(observed.indexOf("unit_engine"));
      expect(observed.indexOf("module_parent")).toBeGreaterThan(observed.indexOf("module_leaf"));
      for (const runId of ["root_dogfood", "root_system_contract"]) expect(observed.indexOf(runId)).toBeGreaterThan(observed.indexOf("module_parent"));
      for (const entry of outcome.evidence) {
        const previous = original.evidence.find((item) => item.runId === entry.runId)!;
        if ((changed as readonly string[]).includes(entry.runId)) {
          expect(entry.id).not.toBe(previous.id); expect(entry.planId).toBe(plan.id); expect(entry.reason).toBeNull();
          expect(entry.logRef).not.toBe(previous.logRef);
        } else assertInheritedExecution(entry, previous, plan);
      }
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: NEXT_VERSION }), "mixed real executions and references");
      expect(records.inherited!.map((entry) => entry.evidence.runId).sort()).toEqual(["quality_leaf", "quality_parent", "quality_root"]);
      expect(records.ledger.records.filter((record) => referencePayload(record).schema === "acceptance-reference/1")).toHaveLength(3);
      expect(records.ledger.records.filter((record) => JSON.parse(Buffer.from(record.payload).toString("utf8")).schema === "ait-acceptance-result/1")).toHaveLength(changed.length);
      expect(data(await Acceptance.readAcceptanceView({ project: fixture.project, version: NEXT_VERSION }), "public mixed evidence").check.passed).toBe(true);
      const unchangedCounter = events(fixture);
      expect(evidenceByRun((await mergeAcceptedVersion(fixture, NEXT_VERSION)).acceptance.evidence)).toEqual(evidenceByRun(outcome.evidence));
      expect(events(fixture)).toEqual(unchangedCounter);
    }, 3);
  });

  it("ignores a descriptive default label for explicit identical commands and still runs an explicit acceptance request", { timeout: 600_000 }, async () => {
    await withFixture(async (fixture) => {
      const { plan: baselinePlan } = await configurePublic(fixture), original = await run(fixture, baselinePlan);
      assertRealEvidence(original, baselinePlan); await mergeAcceptedVersion(fixture, VERSION);
      await advanceContinuityVersion(fixture, NEXT_VERSION);
      const { plan, publicPlan } = await configurePublic(fixture, false, NEXT_VERSION);
      const changed = data(await Acceptance.configureAcceptance({ project: fixture.project, command: "new human-readable default label", plan, publicPlan }), "save a label with all actual run commands explicit");
      expect(changed.plan!.runFingerprints).toEqual(plan.runFingerprints);
      const counter = events(fixture);
      const inherited = data(await Acceptance.executeAcceptance({ project: fixture.project, plan: changed.plan!, purpose: "version.confirm" }), "label-only baseline reuse");
      expect(inherited).toMatchObject({ ran: false, passed: true }); expect(events(fixture)).toEqual(counter);
      for (const entry of inherited.evidence) assertInheritedExecution(entry, original.evidence.find((item) => item.runId === entry.runId)!, changed.plan!);
      const explicit = data(await Acceptance.runAcceptance({ project: fixture.project, plan: changed.plan! }), "explicit acceptance runs all commands after baseline reuse");
      assertRealEvidence(explicit, changed.plan!);
      expect(events(fixture).slice(counter.length).map((entry) => entry.runId)).toEqual(changed.plan!.runs.map((entry) => entry.id));
      for (const entry of explicit.evidence) expect(original.evidence.some((old) => old.id === entry.id)).toBe(false);
    });
  });

  it("keeps current failed, not-run and invalidated results authoritative over merged baseline passes", { timeout: 600_000 }, async () => {
    await withFixture(async (fixture) => {
      const { plan: baselinePlan } = await configurePublic(fixture, false, VERSION, true), original = await run(fixture, baselinePlan);
      assertRealEvidence(original, baselinePlan); await mergeAcceptedVersion(fixture, VERSION);
      await advanceContinuityVersion(fixture, NEXT_VERSION);
      const { plan } = await configurePublic(fixture, false, NEXT_VERSION, true);
      const control = path.join(fixture.project.cwd, "fail-module_leaf"); fs.writeFileSync(control, "actual current leaf failure\n");
      const failed = await run(fixture, plan);
      expect(failed).toMatchObject({ ran: true, passed: false, exitCode: 7 });
      expect(failed.evidence.find((entry) => entry.runId === "module_leaf")).toMatchObject({ status: "failed", exitCode: 7 });
      for (const runId of ["module_parent", "root_dogfood", "root_system_contract"]) expect(failed.evidence.find((entry) => entry.runId === runId)).toMatchObject({ status: "not-run", startedAt: null, logRef: null });
      const before = events(fixture);
      const current = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: NEXT_VERSION }), "latest current failure blocks older baseline success");
      expect(current.records.check.passed).toBe(false); expect(current.records.inherited ?? []).toEqual([]);
      expect(current.records.evidence.every((entry) => !original.evidence.some((old) => old.id === entry.id))).toBe(true);
      failure(await confirmVersion({ project: fixture.project, version: NEXT_VERSION, accepted: true }), "ACCEPTANCE_FAILED");
      expect(events(fixture).slice(before.length).map((entry) => entry.runId)).toEqual(["module_leaf"]);
      fs.unlinkSync(control);
      const beforeRepair = events(fixture);
      const repaired = data(await Acceptance.executeAcceptance({ project: fixture.project, plan, purpose: "version.confirm" }), "real retry current failed and not-run results");
      expect(repaired.passed).toBe(true);
      expect(events(fixture).slice(beforeRepair.length).map((entry) => entry.runId)).toEqual(["module_leaf", "module_parent", "root_dogfood", "root_system_contract"]);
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
      const rerun = data(await Acceptance.executeAcceptance({ project: fixture.project, plan, purpose: "version.confirm" }), "real execution after current invalidation");
      expect(rerun.passed).toBe(true);
      expect(events(fixture).slice(beforeRerun.length).map((entry) => entry.runId)).toEqual(["root_dogfood", "root_system_contract"]);
    }, 3);
  });

  it("invalidates physical references and rejects corrupt original, log, identity and cyclic reference negatives without fake passes", { timeout: 600_000 }, async () => {
    await withFixture(async (fixture) => {
      const { plan: baselinePlan } = await configurePublic(fixture), original = await run(fixture, baselinePlan);
      assertRealEvidence(original, baselinePlan); await mergeAcceptedVersion(fixture, VERSION);
      await advanceContinuityVersion(fixture, NEXT_VERSION);
      const { plan } = await configurePublic(fixture, false, NEXT_VERSION);
      const reused = data(await Acceptance.executeAcceptance({ project: fixture.project, plan, purpose: "version.confirm" }), "establish real references before labelled faults");
      expect(reused).toMatchObject({ ran: false, passed: true });
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: NEXT_VERSION }), "real inherited fault inputs");
      const beforeEvents = events(fixture), entry = records.inherited![0]!, payload = referencePayload(entry.reference);
      const root = fixture.modules[0]!.test;
      const proposal = data(Acceptance.proposeAcceptanceInvalidation({ records, affected: [root], reason: "Labelled negative inherited result invalidation" }), "map projected execution IDs to physical reference IDs");
      const affected = records.inherited!.filter((item) => item.evidence.target === root);
      expect(proposal.evidenceIds.sort()).toEqual(affected.map((item) => item.reference.id).sort());
      for (const item of affected) expect(proposal.evidenceIds).not.toContain(item.original.id);
      const indexFile = path.join(fixture.project.cwd, records.ledger.index.path), indexBytes = fs.readFileSync(indexFile);
      const changed = data(await commitWriteSet({ writeSet: proposal.writes }), "persist physical reference invalidation negative");
      try {
        const invalid = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: NEXT_VERSION }), "invalidated inherited projections");
        expect(invalid.check.passed).toBe(false);
        for (const item of affected) expect(invalid.evidence.find((value) => value.id === item.evidence.id)?.status).toBe("stale");
        const origin = data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind: "acceptance" }), "origin ledger after current reference invalidation");
        for (const item of affected) expect(origin.activeIds).toContain(item.original.id);
      } finally {
        fs.writeFileSync(indexFile, indexBytes);
        for (const file of changed.changed.filter((file) => file !== records.ledger.index.path)) fs.unlinkSync(path.join(fixture.project.cwd, file));
      }
      const logFile = entry.evidence.logRef!, logBytes = fs.readFileSync(logFile);
      for (const fault of ["changed-log", "missing-log"] as const) {
        try {
          if (fault === "changed-log") fs.appendFileSync(logFile, "labelled negative corrupt original log\n"); else fs.unlinkSync(logFile);
          const invalid = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: NEXT_VERSION }), fault);
          expect(invalid.check.passed).toBe(false); expect(invalid.evidence.find((item) => item.id === entry.evidence.id)?.status).toBe("stale");
        } finally { fs.writeFileSync(logFile, logBytes); }
      }
      const originalLedger = data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind: "acceptance" }), "original payload corruption location");
      const originalFile = path.join(fixture.project.cwd, path.dirname(originalLedger.index.path), "records", `${digest(entry.original.id)}.json`);
      const originalFileBytes = fs.readFileSync(originalFile);
      try {
        fs.appendFileSync(originalFile, "labelled negative corrupt original record\n");
        failure(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: NEXT_VERSION }), "SOURCE_INVALID");
      } finally { fs.writeFileSync(originalFile, originalFileBytes); }
      for (const corrupt of [
        { ...payload, source: { ...payload.source, version: NEXT_VERSION } },
        { ...payload, original: { ...payload.original, payloadHash: "0".repeat(64) } },
        { ...payload, original: { ...payload.original, recordId: "missing-original-record" } },
        { ...payload, logSha256: "0".repeat(64) },
        { ...payload, startedAt: new Date().toISOString(), evidence: entry.evidence },
      ]) {
        const restore = await appendNegativeReference(fixture, records, corrupt);
        try { failure(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: NEXT_VERSION }), "SOURCE_INVALID"); }
        finally { restore(); }
      }
      // A self-referential version ancestry plus a self reference is a labelled
      // corruption case only; no successful lifecycle fixture is written by hand.
      const metadataFile = path.join(fixture.project.metaRoot, "versions", `${NEXT_VERSION}.yaml`), metadataBytes = fs.readFileSync(metadataFile);
      const metadata = metadataBytes.toString("utf8"); expect(metadata).toContain(`based_on: ${VERSION}`);
      const selfReferenceId = id("negative-self-reference"), selfPayload = { ...payload,
        source: { version: NEXT_VERSION, recordId: selfReferenceId, payloadHash: "0".repeat(64) } };
      fs.writeFileSync(metadataFile, metadata.replace(`based_on: ${VERSION}`, `based_on: ${NEXT_VERSION}`));
      const restoreCycle = await appendNegativeReference(fixture, records, selfPayload, selfReferenceId);
      try { failure(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: NEXT_VERSION })); }
      finally { restoreCycle(); fs.writeFileSync(metadataFile, metadataBytes); }
      const restored = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: NEXT_VERSION }), "all negative faults restored to real reference bytes");
      expect(restored.check.passed).toBe(true); expect(restored.ledger.records).toEqual(records.ledger.records);
      expect(events(fixture)).toEqual(beforeEvents);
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
          const command = `"${executable}" "${script}" "${run.id}" "{}" "--assert-literal-argv" "two words" "a&b" && echo native-shell-${run.id}` +
            (exitCode !== 0 && run.id === "root_dogfood" ? ` && exit /b ${exitCode}` : "");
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
        const outcome = await run(fixture, plan);
        expect(outcome.ran).toBe(true); expect(outcome.passed).toBe(exitCode === 0); expect(outcome.exitCode).toBe(exitCode);
        for (const evidence of outcome.evidence) {
          expect(evidence.startedAt).not.toBeNull(); expect(evidence.finishedAt).not.toBeNull(); expect(evidence.signal).toBeNull(); expect(evidence.logRef).not.toBeNull();
          const requestedFailure = exitCode !== 0 && evidence.runId === "root_dogfood";
          expect(evidence.exitCode).toBe(requestedFailure ? exitCode : 0); expect(evidence.status).toBe(requestedFailure ? "failed" : "passed");
          expect(evidence.sourceFingerprint).toBe(plan.runFingerprints.find((entry) => entry.runId === evidence.runId)!.fingerprint);
          const log = decodedLog(evidence.logRef!); expect(log.stdout).toContain(`scenario=${evidence.runId} assertions=passed`);
          expect(log.stdout).toContain(`native-shell-${evidence.runId}`); expect(log.stderr).toBe("");
        }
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
