// [TDD]-evidence_integration_tests: real cross-domain evidence, exact invalidation and immutable history.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

import * as Acceptance from "../src/evidence/acceptance.js";
import * as Registry from "../src/evidence/registry.js";
import { buildInterfaceReviewContext, evaluateInterfaceReview, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import * as Foundation from "../src/foundation/io.js";
import type * as Protocol from "../src/protocol/types.js";
import type { Specs } from "../src/doc-model/schemas.js";
import { initializeProject } from "../src/init/init-manager.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { readTestScope, resolveArtifact } from "../src/specgraph/model.js";
import type { GenerationContentReferences } from "../src/new-model/codegen.js";
import { applyLayerDecision, confirmLayer, reopenLayer, reviewLayer } from "../src/new-model/model-manager.js";
import { confirmVersion, openVersion, readVersionSnapshot } from "../src/versioning/version-manager.js";
import { mergeVersion } from "../src/versioning/merge-engine.js";
import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";
import { executeRevert, planRevert } from "../src/versioning/recovery.js";
import { planDeliveryFromArtifact, prepareDelivery } from "../src/orchestration/context-delivery.js";
import { inspectArtifact, readGenerationRecords } from "../src/orchestration/generation-receipts.js";

const ORIGINAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = "v1.0";
const NEXT_VERSION = "v1.1";
const PRD_ROOT = "[PRD]-evidence_fixture";
const PRD_FILE = `prd/${PRD_ROOT}.md`;
const REQUEST = "建立具有独立单元和根模块双场景的真实组合验收，保留实际结果、来源及必要失效。";
const IMPL_FILE = "tdd/[TDD]-evidence_fixture_engine.md";
const IMPL_ROOT = "[TDD]-evidence_fixture_engine";
const IMPL_TEST = `${IMPL_ROOT}:TEST`;
const IMPL_ARTIFACT = "src/engine.cjs";
const SECONDARY_FILE = "tdd/[TDD]-evidence_fixture_secondary.md";
const SECONDARY_ROOT = "[TDD]-evidence_fixture_secondary";
const SECONDARY_TEST = `${SECONDARY_ROOT}:TEST`;
const SECONDARY_ARTIFACT = "src/secondary.cjs";
const SECONDARY_BYTES = "module.exports.multiply = (a, b) => { if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('numbers required'); return a * b; };\n";
const mutableOs = createRequire(import.meta.url)("node:os") as typeof os;
let sequence = 0;
let fixtureInProgress = false;
let evidenceTestTimedOut = false;
const retainedEvidenceFixtures = new Set<string>();
let currentEvidenceSandboxes: { base: string; home: string; cwd: string }[] = [];

beforeEach(() => {
  if (evidenceTestTimedOut || fixtureInProgress)
    throw new Error("Prior evidence integration test timed out; its original fixture and environment remain preserved");
  currentEvidenceSandboxes = [];
});
afterEach((context) => {
  const result = context.task.result;
  const timedOut = result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (result?.state !== "fail" && !timedOut) return;
  if (timedOut) evidenceTestTimedOut = true;
  for (const sandbox of currentEvidenceSandboxes) {
    if (!fs.existsSync(sandbox.base)) continue;
    retainedEvidenceFixtures.add(sandbox.base);
    console.error(JSON.stringify({ evidenceIntegrationTest: context.task.name, ...sandbox, timedOut, retained: true,
      errors: result?.errors?.map((error) => error.message) ?? [] }));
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
interface Module {
  root: string; file: string; responsibility: string; test: string;
  testRoot: string; testFile: string; artifact: string; quality: string; runs: string[];
}
interface Sandbox { base: string; home: string; project: Protocol.ProjectContext; }
interface Fixture extends Sandbox { modules: Module[]; baseline: Specs.MutationSnapshot; }
interface Event { runId: string; pid: number; nonce: string; cwd: string; marker: string | null; }
type Behavior = { mode?: "normal" | "controlled" | "exit"; exitCode?: number; timeoutMs?: number };

function removeOwned(base: string): void {
  const resolved = path.resolve(base);
  const tempRoot = path.resolve(os.tmpdir());
  expect(path.dirname(resolved).toLowerCase()).toBe(tempRoot.toLowerCase());
  expect(path.basename(resolved)).toMatch(/^ait-evidence-integration-test-/);
  const relative = path.relative(ORIGINAL_ROOT, resolved);
  expect(path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)).toBe(true);
  fs.rmSync(resolved, { recursive: true, force: true });
}
async function withSandbox<T>(work: (sandbox: Sandbox) => Promise<T>): Promise<T> {
  if (fixtureInProgress || evidenceTestTimedOut) throw new Error("A previous timed-out fixture is still active; its environment must be preserved");
  fixtureInProgress = true;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ait-evidence-integration-test-"));
  const home = path.join(base, "home"); const cwd = path.join(base, "project 空格 space");
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  const docsRoot = path.join(cwd, "project-docs", "docs"), metaRoot = path.join(cwd, "project-docs", ".meta");
  const project = { cwd, docsRoot, metaRoot };
  currentEvidenceSandboxes.push({ base, home, cwd });
  const overrides: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
    GIT_AUTHOR_NAME: "evidence-fixture", GIT_AUTHOR_EMAIL: "acceptance@localhost", GIT_COMMITTER_NAME: "evidence-fixture", GIT_COMMITTER_EMAIL: "acceptance@localhost" };
  const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE"];
  const previous = new Map([...Object.keys(overrides), ...cleared].map((key) => [key, process.env[key]]));
  const homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home); syncBuiltinESMExports();
  Object.assign(process.env, overrides); for (const key of cleared) delete process.env[key];
  let complete = false;
  try { const result = await work({ base, home, project }); complete = true; return result; }
  catch (error) {
    retainedEvidenceFixtures.add(base);
    console.error(JSON.stringify({ evidenceIntegrationFixture: base, home, cwd, retained: true,
      error: error instanceof Error ? error.message : String(error) })); throw error;
  }
  finally {
    if (evidenceTestTimedOut) {
      retainedEvidenceFixtures.add(base);
      console.error(JSON.stringify({ evidenceIntegrationFixtureSettledAfterTimeout: true, base, home, cwd, retained: true }));
    } else {
      try {
        homeSpy.mockRestore(); syncBuiltinESMExports();
        for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
        if (complete && !retainedEvidenceFixtures.has(base)) removeOwned(base);
      } finally { fixtureInProgress = false; }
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
  return `<!-- @id:${chunk} -->\n## ${title}\n本模块按真实输入验证组合结果、拒绝和状态边界。\n### 对外接口\n${api}\n`;
}
function tddChunk(chunk: string, target: string, title: string): string {
  return `<!-- @id:${chunk} -->\n## ${title}\n\`\`\`yaml\ntarget_file: ${target}\n\`\`\`\n实际验证文件内容、独立进程、失败退出与来源变化，不复制其他模块结果。\n`;
}
async function apply(fixture: Fixture, layer: Protocol.Layer, scope: Parameters<typeof reviewLayer>[0]["scope"], changes: Specs.ChangeSet): Promise<void> {
  const discussion = data(await reviewLayer({ project: fixture.project, layer, request: REQUEST, scope }), `${layer} discuss`);
  data(await applyLayerDecision({ project: fixture.project, layer, request: REQUEST, contextToken: discussion.contextToken,
    changes }), `${layer} apply`);
}
async function initialize(sandbox: Sandbox): Promise<Specs.MutationSnapshot> {
  const initialized = data(await initializeProject({ cwd: sandbox.project.cwd, entrypoint: { nodePath: process.execPath,
    binPath: path.join(ORIGINAL_ROOT, "dist", "src", "bin.js") } }), "actual evidence fixture initialization owner");
  expect(initialized.projectModel).toBe("spec-evolution/1");
  fs.writeFileSync(path.join(sandbox.project.cwd, ".gitignore"), "project-docs/\n/run-events.jsonl\n/fail-root_dogfood\n");
  fs.mkdirSync(path.join(sandbox.project.cwd, ".empty-test-report"));
  for (const root of [sandbox.project.cwd, path.join(sandbox.project.cwd, "project-docs")]) {
    if (!fs.existsSync(path.join(root, ".git"))) { git(root, ["init"]); git(root, ["symbolic-ref", "HEAD", "refs/heads/main"]); }
    git(root, ["add", "-A"]); if (git(root, ["status", "--porcelain"]).length > 0) git(root, ["commit", "-m", "isolated acceptance baseline"]);
    expect(path.resolve(git(root, ["rev-parse", "--show-toplevel"])).toLowerCase()).toBe(path.resolve(root).toLowerCase());
  }
  return data(await readMutationSnapshot({ project: sandbox.project, version: { kind: "baseline" } }), "read actual initialized baseline");
}
function moduleDefinitions(depth: 1 | 3): Module[] {
  const names = depth === 1 ? ["root"] : ["root", "parent", "leaf"];
  return names.map((name, index) => {
    const root = `[FSD]-evidence_fixture${index === 0 ? "" : index === 1 ? "-parent" : "-parent-leaf"}`;
    const responsibility = `${root}:${index === names.length - 1 ? "engine" : index === 0 ? "parent" : "leaf"}`;
    const testRoot = `[TDD]-evidence_fixture_${name}_test`;
    return { root, file: `fsd/${root}.md`, responsibility, test: `${root}:TEST`, testRoot, testFile: `tdd/${testRoot}.md`,
      artifact: `tests/${name}.test.cjs`, quality: `quality_${name}`, runs: index === 0 ? ["root_dogfood", "root_system_contract"] : [`module_${name}`] };
  });
}
function reviewSubmission(context: ReturnType<typeof buildInterfaceReviewContext> extends Protocol.Result<infer T> ? T : never): InterfaceReviewSubmission {
  return { protocol: "interface-review/1", mutationId: id("acceptance-review"), requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "evidence-fixture-interface-review" }, items: context.targets.map((target) => {
      const source = context.sources.find((entry) => entry.chunk_id === target.target_chunk);
      if (source === undefined) throw new Error(`Missing actual interface source ${target.target_chunk}`);
      const line = source.content.split("\n").findIndex((entry) => entry.includes("export function"));
      const api = /export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];
      if (line < 0 || api === undefined) throw new Error("Fixture contract does not expose a callable function");
      const anchor = { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
      return { targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
        checks: target.criteria.map((criterion) => ({ criterion, verdict: "supported" as const, rationale: `${criterion} 由本次实际接口的输入、结果、拒绝和顺序支持。`, anchors: [anchor] })),
        scenarios: target.required_scenario_kinds.map((kind, index) => ({ id: `${kind}_${index}`, kind, api,
          inputJson: JSON.stringify(api === "multiply" ? kind === "invalid_input" || kind === "failure_recovery" ? ["3", 4] : kind === "state_boundary" ? [0, 4] : [3, 4]
            : kind === "invalid_input" ? 42 : kind === "state_boundary" ? "state-boundary" : kind === "failure_recovery" ? "read-failure" : "input"),
          expectedResultJson: JSON.stringify(api === "multiply" ? kind === "invalid_input" || kind === "failure_recovery" ? { throws: "TypeError" } : kind === "state_boundary" ? 0 : 12
            : kind === "success" || kind === "compatibility" ? "ok" : { settled: "rejected", error: { code: kind === "failure_recovery" ? "READ_FAILED" : kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR" } }),
          continuation: api === "multiply" ? kind === "invalid_input" || kind === "failure_recovery" ? "捕获TypeError并纠正参数为数值后重试；无状态副作用。" : "读取实际数值结果；边界值零合法，不进入版本状态机。"
            : kind === "success" || kind === "compatibility" ? "读取字符串结果并继续核对当前版本。" : "保留真实失败原因，纠正输入或读取条件后发起新的普通调用。", basis: [anchor] })) };
    }) };
}
const IMPLEMENTATION = String.raw`module.exports.sum = (a, b) => { if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('numbers required'); return a + b; };
for (const name of ['layer0', 'layer1', 'layer2']) module.exports[name] = async (input) => {
  if (typeof input !== 'string') throw Object.assign(new TypeError('string required'), { code: 'USAGE_ERROR' });
  if (input === 'state-boundary') throw Object.assign(new Error('phase is closed'), { code: 'PHASE_NOT_OPEN' });
  if (input === 'read-failure') throw Object.assign(new Error('requested source cannot be read'), { code: 'READ_FAILED' });
  return 'ok';
};
`;
const TEST_PROGRAM = String.raw`const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const runId = process.argv[2];
const behavior = JSON.parse(process.argv[3] || '{}');
(async () => {
  if (runId === 'quality_root') {
    const { Script } = require('node:vm');
    new Script(fs.readFileSync(__filename, 'utf8'), { filename: __filename });
    assert.equal(typeof fs.appendFileSync, 'function');
  } else if (runId === 'unit_engine') {
    const { sum, layer0 } = require('../src/engine.cjs');
    assert.equal(sum(2, 3), 5);
    assert.throws(() => sum('2', 3), TypeError);
    assert.equal(await layer0('input'), 'ok');
    await assert.rejects(layer0(42), { code: 'USAGE_ERROR' });
    await assert.rejects(layer0('state-boundary'), { code: 'PHASE_NOT_OPEN' });
    await assert.rejects(layer0('read-failure'), { code: 'READ_FAILED' });
  } else if (runId === 'unit_secondary') {
    const { multiply } = require('../src/secondary.cjs');
    assert.equal(multiply(3, 4), 12);
    assert.throws(() => multiply('3', 4), TypeError);
    assert.equal(multiply(0, 4), 0);
    assert.equal(multiply(3, 4), 12);
  } else {
    const { sum } = require('../src/engine.cjs');
    const { multiply } = require('../src/secondary.cjs');
    if (runId === 'root_dogfood') assert.equal(multiply(sum(2, 3), 4), 20);
    else if (runId === 'root_system_contract') {
      assert.throws(() => sum('2', 3), TypeError);
      assert.throws(() => multiply('3', 4), TypeError);
    } else throw new Error('Unknown graph-bound integration run');
  }
  fs.appendFileSync(path.join(process.cwd(), 'run-events.jsonl'), JSON.stringify({ runId, pid: process.pid, nonce: randomUUID(), cwd: process.cwd(), marker: null }) + '\n');
  const control = path.join(process.cwd(), 'fail-' + runId);
  if (behavior.mode === 'controlled' && fs.existsSync(control)) {
    if (fs.readFileSync(control, 'utf8') === 'empty-test-report\n') {
      const { spawnSync } = require('node:child_process');
      const empty = spawnSync(process.execPath, ['--test', '--test-reporter=tap'], {
        cwd: path.join(process.cwd(), '.empty-test-report'), encoding: 'utf8', timeout: 5000,
      });
      if (empty.error) throw empty.error;
      assert.equal(empty.status, 0, empty.stderr);
      process.stdout.write(empty.stdout);
    } else {
      process.stderr.write('actual controlled integration failure\n'); process.exitCode = 19;
    }
  } else if (behavior.mode === 'exit') { process.stderr.write('actual requested integration failure\n'); process.exitCode = behavior.exitCode || 19; }
  else process.stdout.write('scenario=' + runId + ' assertions=passed\n');
})().catch((error) => { console.error(error); process.exitCode = 1; });
`;

async function recordReferencedImplementation(fixture: Fixture, artifactContent: string): Promise<void> {
  const { project } = fixture;
  const owner = fixture.modules.at(-1)!;
  const provider = `${owner.root}:secondary`;
  const sharedRequirement = `${PRD_ROOT}:layered_runs`;
  const snapshot = data(await readMutationSnapshot({ project, version: { kind: "version", id: VERSION } }),
    "read confirmed shared generation sources").semantic;
  const target = data(resolveArtifact({ snapshot, tdd: IMPL_FILE }), "resolve the selected implementation only").target;
  expect(target).toBe(IMPL_ARTIFACT);
  const beforeSelection = tree(project.cwd);
  const missing = "tdd/[TDD]-missing_selection.md";
  expect(failure(await prepareGeneration({ project, tdd: missing, contentMode: "references" }), "SOURCE_MISSING").details?.issues)
    .toEqual(expect.arrayContaining([expect.objectContaining({ file: missing })]));
  expect(tree(project.cwd)).toEqual(beforeSelection);

  const defaultResult = data(await prepareGeneration({ project, tdd: IMPL_FILE }), "confirmed default inline delivery");
  if (defaultResult.mode !== "prepare" || defaultResult.delivery.output !== "memory") throw new Error("Expected default inline text");
  const inline = defaultResult.delivery;
  const inlineBytes = Buffer.from(inline.content, "utf8");
  expect(inline).toMatchObject({ bytes: inlineBytes.byteLength, sha256: digest(inlineBytes), record: {
    target, tdd: IMPL_FILE, sourceRevision: snapshot.revision, contextSha256: digest(inlineBytes),
  } });
  const defaultText = inlineBytes.toString("utf8");
  expect(defaultText).toContain(snapshot.documents.find(({ file }) => file === IMPL_FILE)!.content);
  expect(defaultText).toContain("export type EvidenceOperand = number;");
  expect(defaultText).toContain("export function multiply(a: EvidenceOperand, b: EvidenceOperand): number;");
  const sources = [...defaultText.matchAll(/^## Source [a-f0-9]{64}\n(\{[^\n]+\})$/gm)].map((match) => JSON.parse(match[1]!) as {
    source: Protocol.Source; view: string; projection: string; roles: string[]; origins: string[];
  });
  expect(sources.filter(({ source, view }) => source.chunk === sharedRequirement && view === "current")).toEqual([
    expect.objectContaining({ roles: expect.arrayContaining(["requirement"]) }),
  ]);
  expect(sources.filter(({ source, view }) => source.chunk === provider && view === "current")).toEqual([
    expect.objectContaining({ projection: "public-interface", roles: expect.arrayContaining(["dependency", "type"]),
      origins: expect.arrayContaining([sharedRequirement]) }),
  ]);

  // Keep the real external carrier under the sandbox's owned base for cleanup.
  const tmpdir = vi.spyOn(mutableOs, "tmpdir").mockReturnValue(fixture.base);
  syncBuiltinESMExports();
  const fileResult = await prepareGeneration({ project, tdd: IMPL_FILE, contentMode: "references", output: "file" })
    .finally(() => { tmpdir.mockRestore(); syncBuiltinESMExports(); });
  const prepared = data(fileResult, "confirmed reference file delivery");
  if (prepared.mode !== "prepare" || prepared.delivery.output !== "file") throw new Error("Expected a reference file");
  const reference = prepared.delivery;
  expect(path.relative(project.cwd, reference.path).startsWith(`..${path.sep}`)).toBe(true);
  const carrier = fs.readFileSync(reference.path);
  expect(reference).toMatchObject({ bytes: carrier.byteLength, sha256: digest(carrier), record: {
    target, tdd: IMPL_FILE, sourceRevision: snapshot.revision, contextSha256: digest(carrier),
  } });
  expect(reference.sha256).not.toBe(inline.sha256);
  const compact = JSON.parse(carrier.toString("utf8")) as GenerationContentReferences;
  expect(compact.mode).toBe("generation-content-references");
  expect(new Set(compact.texts).size).toBe(compact.texts.length);
  const textBytes = compact.texts.map((text) => Buffer.from(text, "utf8"));
  const pieces = compact.content_refs.map(({ text_index, start_byte, end_byte }) => {
    expect([text_index, start_byte, end_byte].every(Number.isSafeInteger)).toBe(true);
    const text = textBytes[text_index];
    if (text === undefined) throw new Error("Reference points outside its own text table");
    expect(start_byte).toBeGreaterThanOrEqual(0);
    expect(end_byte).toBeGreaterThanOrEqual(start_byte);
    expect(end_byte).toBeLessThanOrEqual(text.byteLength);
    for (const offset of [start_byte, end_byte]) expect(offset === text.byteLength || (text[offset]! & 0xc0) !== 0x80).toBe(true);
    return text.subarray(start_byte, end_byte);
  });
  expect(Buffer.concat(pieces)).toEqual(inlineBytes);

  const beforeRejectedResults = tree(project.cwd);
  const secondaryArtifact = data(await inspectArtifact({ project, target: SECONDARY_ARTIFACT }), "observe the other real target");
  if (secondaryArtifact.state !== "absent") throw new Error("The secondary target must start absent");
  const secondaryPlan = data(await planDeliveryFromArtifact({ snapshot, tdd: SECONDARY_FILE, artifact: secondaryArtifact,
    output: "memory", contentMode: "references" }), "plan the other confirmed target references");
  const swapped = { ...secondaryPlan, context: { ...secondaryPlan.context, content: carrier.toString("utf8") } };
  failure(await prepareDelivery({ prepared: swapped }), "SOURCE_INVALID");
  failure(await completeGeneration({ project, generationToken: secondaryPlan.registration.token, changedFiles: [SECONDARY_ARTIFACT] }), "STALE_INPUT");
  failure(await completeGeneration({ project, generationToken: inline.token, changedFiles: [target] }), "STALE_INPUT");
  failure(await completeGeneration({ project, generationToken: reference.token, changedFiles: [SECONDARY_ARTIFACT] }), "GENERATION_INVALID");
  failure(await completeGeneration({ project, generationToken: reference.token, changedFiles: [target, SECONDARY_ARTIFACT] }), "GENERATION_INVALID");
  expect(tree(project.cwd)).toEqual(beforeRejectedResults);
  const artifact = path.join(project.cwd, target);
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(artifact, artifactContent);
  const receipt = data(await completeGeneration({ project, generationToken: reference.token, changedFiles: [target] }),
    "register the actual unique implementation against its reference carrier");
  expect(receipt).toMatchObject({ mode: "result", receipt: {
    deliveryId: reference.record.id, tdd: IMPL_FILE, target, artifactSha256: digest(fs.readFileSync(artifact)), active: true,
  } });
  const generated = data(await readGenerationRecords({ project, version: snapshot.version, mode: "historical" }),
    "read the delivery records behind the implementation receipt");
  for (const [delivery, bytes, active] of [[inline, inlineBytes, false], [reference, carrier, true]] as const) {
    const record = generated.ledger.records.find(({ id }) => id === delivery.record.id)!;
    expect(digest(record.payload)).toBe(record.payloadHash);
    expect(JSON.parse(Buffer.from(record.payload).toString("utf8"))).toMatchObject({ type: "delivery",
      delivery: { id: delivery.record.id, tdd: IMPL_FILE, target, contextSha256: digest(bytes) },
      contextBytes: bytes.byteLength, tokenDigest: digest(delivery.token),
    });
    expect(generated.ledger.activeIds.includes(record.id)).toBe(active);
  }
  expect(generated.receipts.map(({ deliveryId }) => deliveryId)).toEqual([reference.record.id]);
}

async function makeFixture(sandbox: Sandbox, depth: 1 | 3 = 3, withReferenceReceipt = false): Promise<Fixture> {
  const baseline = await initialize(sandbox); const modules = moduleDefinitions(depth); const fixture = { ...sandbox, baseline, modules };
  expect(data(await openVersion({ project: fixture.project, version: VERSION }), "open actual version").phase).toBe("empty");
  const prdRoot = PRD_ROOT, requirement = `${prdRoot}:layered_runs`, prdFile = PRD_FILE;
  const prdGraph = graph(); prdGraph.nodes.set.push(node(prdRoot, prdFile, "prd", null, "root"), node(requirement, prdFile, "prd", prdRoot, "responsibility"));
  await apply(fixture, "prd", { kind: "prd", file: prdFile }, { graph: prdGraph, decisions: [
    add(prdRoot, prdFile, `<!-- @id:${prdRoot} -->\n## 分层验收产品边界\n维护每项独立运行、当前来源和真实失败结果。\n`, null),
    add(requirement, prdFile, `<!-- @id:${requirement} -->\n## 分层验收需求\n**用户故事:** 作为维护者，我希望每个必需run独立完成，以便父层不借用子层成功。\n#### 验收标准\n1. WHEN 验收实际运行 THEN 系统 SHALL 核对每个 run 的实际执行结果和当前来源。\n`, prdRoot),
  ] });
  expect(data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm actual PRD").phase).toBe("prd-confirm");
  for (let index = 0; index < modules.length; index += 1) {
    const current = modules[index]!, parent = modules[index - 1]; const change = graph();
    change.nodes.set.push(node(current.root, current.file, "fsd", null, "root"), node(current.responsibility, current.file, "fsd", current.root, "responsibility"), node(current.test, current.file, "fsd", current.root, "test"));
    const secondary = `${current.root}:secondary`;
    change.nodes.set.push(node(secondary, current.file, "fsd", current.root, "responsibility"));
    if (parent === undefined) change.add.push({ src: prdRoot, dst: current.root, rel: "derives" }, { src: requirement, dst: current.responsibility, rel: "derives" });
    else change.add.push({ src: parent.responsibility, dst: current.root, rel: "decomposes" });
    const api = `export function layer${index}(input: string): Promise<string>;`;
    const secondaryApi = withReferenceReceipt
      ? "export type EvidenceOperand = number;\nexport function multiply(a: EvidenceOperand, b: EvidenceOperand): number;"
      : "export function multiply(a: number, b: number): number;";
    if (withReferenceReceipt) {
      change.add.push({ src: requirement, dst: secondary, rel: "derives" },
        { src: current.responsibility, dst: secondary, rel: "depends_on" });
      change.interfaceExports.set.push({ boundary: secondary, symbol: "EvidenceOperand", definition: secondary, implementation: secondary });
      change.dependencyUses.set.push({ consumer: current.responsibility, provider: secondary, symbols: ["EvidenceOperand", "multiply"],
        boundaryConsumer: current.responsibility, boundaryProvider: secondary });
    }
    await apply(fixture, "fsd", parent === undefined ? { kind: "fsd", file: current.file, parent: prdRoot } : { kind: "decompose", file: current.file, parent: parent.responsibility, childRoot: current.root }, {
      graph: change, decisions: [add(current.root, current.file, fsdChunk(current.root, "实际模块根"), null),
        add(current.responsibility, current.file, fsdChunk(current.responsibility, "实际组合职责", api), current.root),
        add(secondary, current.file, fsdChunk(secondary, "独立次要实现职责", secondaryApi), current.responsibility),
        add(current.test, current.file, fsdChunk(current.test, "TEST 独立模块场景"), secondary)] });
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
      { test: current.test, kind: "module", subjects: [current.responsibility, `${current.root}:secondary`], testTdds: [current.testFile], childTests: child === undefined ? [] : [child.test], unitTargets: [],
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
    { test: leaf.test, kind: "module", subjects: [leaf.responsibility, `${leaf.root}:secondary`], testTdds: [leaf.testFile], childTests: [], unitTargets: [IMPL_TEST], requiredRuns: leaf.runs.map((run) => ({ id: run, testTdd: leaf.testFile, scenario: `${leaf.testRoot}:TEST` })) });
  await apply(fixture, "tdd", { kind: "tdd", file: IMPL_FILE, parent: leaf.responsibility }, { graph: implementationGraph, decisions: [
    add(IMPL_ROOT, IMPL_FILE, tddChunk(IMPL_ROOT, IMPL_ARTIFACT, "完整实现文件设计"), null), add(IMPL_TEST, IMPL_FILE, tddChunk(IMPL_TEST, IMPL_ARTIFACT, "TEST 文件单元标准"), IMPL_ROOT)] });
  const secondaryGraph = graph();
  secondaryGraph.nodes.set.push(node(SECONDARY_ROOT, SECONDARY_FILE, "tdd", null, "root"), node(SECONDARY_TEST, SECONDARY_FILE, "tdd", SECONDARY_ROOT, "test"));
  secondaryGraph.add.push({ src: `${leaf.root}:secondary`, dst: SECONDARY_ROOT, rel: "details" });
  secondaryGraph.artifactBindings.set.push({ tdd: SECONDARY_FILE, owner: SECONDARY_ROOT, target: SECONDARY_ARTIFACT });
  secondaryGraph.testCoverage.set.push({ test: SECONDARY_TEST, kind: "unit", subjects: [SECONDARY_ROOT], testTdds: [leaf.testFile], childTests: [], unitTargets: [], requiredRuns: [{ id: "unit_secondary", testTdd: leaf.testFile, scenario: null }] },
    { test: leaf.test, kind: "module", subjects: [leaf.responsibility, `${leaf.root}:secondary`], testTdds: [leaf.testFile], childTests: [], unitTargets: [IMPL_TEST, SECONDARY_TEST], requiredRuns: leaf.runs.map((run) => ({ id: run, testTdd: leaf.testFile, scenario: `${leaf.testRoot}:TEST` })) });
  await apply(fixture, "tdd", { kind: "tdd", file: SECONDARY_FILE, parent: `${leaf.root}:secondary` }, { graph: secondaryGraph, decisions: [
    add(SECONDARY_ROOT, SECONDARY_FILE, tddChunk(SECONDARY_ROOT, SECONDARY_ARTIFACT, "独立乘法实现制品"), null),
    add(SECONDARY_TEST, SECONDARY_FILE, tddChunk(SECONDARY_TEST, SECONDARY_ARTIFACT, "TEST 独立乘法单元标准"), SECONDARY_ROOT)] });
  // Revisit each design after the coverage changes. Its unchanged text is inherited.
  for (const current of modules) {
    await apply(fixture, "tdd", { kind: "tdd", file: current.testFile, parent: current.test }, { graph: graph(), decisions: [] });
  }
  expect(data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm actual TDD").phase).toBe("tdd-confirm");
  for (const [file, target, content] of [[IMPL_FILE, IMPL_ARTIFACT, IMPLEMENTATION], [SECONDARY_FILE, SECONDARY_ARTIFACT, SECONDARY_BYTES], ...modules.map((current) => [current.testFile, current.artifact, TEST_PROGRAM])]) {
    if (withReferenceReceipt && file === IMPL_FILE) {
      await recordReferencedImplementation(fixture, `${IMPLEMENTATION}const sum = module.exports.sum;\nmodule.exports.sum = (a, b) => require('./secondary.cjs').multiply(sum(a, b), 1);\n`);
      continue;
    }
    const prepared = data(await prepareGeneration({ project: fixture.project, tdd: file! }), "actual generation delivery");
    if (prepared.mode !== "prepare") throw new Error("Generation returned a receipt before writing an artifact");
    const artifact = path.join(fixture.project.cwd, target!); fs.mkdirSync(path.dirname(artifact), { recursive: true }); fs.writeFileSync(artifact, content!);
    const receipt = data(await completeGeneration({ project: fixture.project, generationToken: prepared.delivery.token, changedFiles: [target!] }), "actual generated result");
    expect(receipt.mode).toBe("result");
  }
  expect(data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: VERSION } }), "actual generation records").check.passed).toBe(true);
  return fixture;
}
async function withFixture<T>(work: (fixture: Fixture) => Promise<T>, depth: 1 | 3 = 1, withReferenceReceipt = false): Promise<T> {
  return withSandbox(async (sandbox) => work(await makeFixture(sandbox, depth, withReferenceReceipt)));
}
function events(fixture: Fixture): Event[] {
  const file = path.join(fixture.project.cwd, "run-events.jsonl");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Event) : [];
}
async function planInput(fixture: Fixture, behaviors: Record<string, Behavior> = {}, version = VERSION) {
  const shown = data(await Acceptance.readAcceptanceConfiguration({ project: fixture.project }), "read graph run identities");
  const snapshot = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: version } }), "read exact planning snapshot");
  const configuredRuns: Acceptance.TestRun[] = shown.scope.targets.flatMap((target) => target.requiredRuns.map((run) => {
    const artifact = data(resolveArtifact({ snapshot: snapshot.semantic, tdd: run.testTdd }), `resolve the graph-bound artifact for ${run.id}`);
    const behavior = behaviors[run.id] ?? {};
    const after = run.id === "root_system_contract" ? ["root_dogfood"] : [];
    return { id: run.id, target: target.id, testTdd: run.testTdd, scenario: run.scenario, after, command: {
      executable: process.execPath, args: [path.join(fixture.project.cwd, artifact.target), run.id, JSON.stringify(behavior)],
      cwd: fixture.project.cwd, timeoutMs: behavior.timeoutMs ?? 10_000,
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
async function run(fixture: Fixture, plan: Acceptance.Plan): Promise<Acceptance.Outcome> {
  return data(await Acceptance.executeAcceptance({ project: fixture.project, plan, purpose: "acceptance.run" }), "execute real acceptance");
}
function assertActualSuccess(outcome: Acceptance.Outcome, plan: Acceptance.Plan): void {
  expect(outcome).toMatchObject({ ran: true, passed: true, exitCode: 0 });
  expect(outcome.evidence.map((entry) => entry.runId)).toEqual(plan.runs.map((entry) => entry.id));
  expect(new Set(outcome.evidence.map((entry) => entry.id)).size).toBe(plan.runs.length);
  for (const evidence of outcome.evidence) {
    const run = plan.runs.find((entry) => entry.id === evidence.runId)!;
    expect(evidence).toMatchObject({ planId: plan.id, target: run.target, status: "passed", exitCode: 0,
      signal: null, reason: null, logRef: null,
      sourceFingerprint: plan.runFingerprints.find((entry) => entry.runId === run.id)!.fingerprint });
    expect(Number.isFinite(Date.parse(evidence.startedAt ?? ""))).toBe(true);
    expect(Date.parse(evidence.finishedAt ?? "")).toBeGreaterThanOrEqual(Date.parse(evidence.startedAt!));
  }
}
function assertNewRuns(fixture: Fixture, before: Event[], plan: Acceptance.Plan,
  outcome: Acceptance.Outcome, previous: Acceptance.Evidence[]): void {
  assertActualSuccess(outcome, plan);
  const observed = events(fixture);
  expect(observed.slice(0, before.length)).toEqual(before);
  const started = observed.slice(before.length);
  expect(started.map((entry) => entry.runId)).toEqual(plan.runs.map((entry) => entry.id));
  expect(new Set(observed.map((entry) => entry.nonce)).size).toBe(observed.length);
  expect(started.every((entry) => entry.pid > 0 && path.resolve(entry.cwd) === path.resolve(fixture.project.cwd))).toBe(true);
  const previousIds = new Set(previous.map((entry) => entry.id));
  for (const evidence of outcome.evidence) expect(previousIds.has(evidence.id), evidence.runId).toBe(false);
  expect(fs.existsSync(path.join(fixture.project.metaRoot, "acceptance", plan.version, "logs"))).toBe(false);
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
const KINDS = ["review", "generation", "acceptance"] as const;
type AllLedgers = Record<typeof KINDS[number], Registry.LedgerSnapshot<Protocol.VersionId>>;
async function ledgers(fixture: Fixture): Promise<AllLedgers> {
  const result = {} as AllLedgers;
  for (const kind of KINDS) result[kind] = data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind }), `actual ${kind} ledger`);
  return result;
}
function envelopePath(fixture: Fixture, kind: typeof KINDS[number], recordId: string): string {
  return path.join(fixture.project.metaRoot, "evidence", VERSION, kind, "records", `${digest(recordId)}.json`);
}
function protectedHistory(fixture: Fixture, records: AllLedgers): Map<string, string> {
  const saved = new Map<string, string>();
  for (const kind of KINDS) for (const record of records[kind].records) {
    const absolute = envelopePath(fixture, kind, record.id);
    saved.set(absolute, digest(fs.readFileSync(absolute)));
  }
  return saved;
}
function expectHistory(saved: Map<string, string>): void {
  for (const [file, expected] of saved) { expect(fs.existsSync(file), file).toBe(true); expect(digest(fs.readFileSync(file)), file).toBe(expected); }
}
async function review(fixture: Fixture, version = VERSION) {
  const snapshot = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: version } }), "actual review source snapshot");
  const records = data(await readInterfaceReviewRecords({ project: fixture.project, version }), "actual review records");
  const context = data(buildInterfaceReviewContext({ snapshot: snapshot.semantic, existing: records.records }), "actual review source context");
  const evaluated = data(evaluateInterfaceReview({ context, existing: records.records }), "actual domain review judgment");
  return { snapshot, records, context, evaluated };
}
async function advanceUnchangedVersion(fixture: Fixture): Promise<void> {
  const opened = data(await openVersion({ project: fixture.project, version: NEXT_VERSION }), "open actual next version");
  expect(opened).toMatchObject({ phase: "empty", basedOn: VERSION });
  const unchanged = { graph: graph(), decisions: [] };
  await apply(fixture, "prd", { kind: "prd", file: PRD_FILE }, unchanged);
  expect(data(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm inherited PRD").phase).toBe("prd-confirm");
  for (let index = 0; index < fixture.modules.length; index += 1) {
    const current = fixture.modules[index]!, parent = fixture.modules[index - 1];
    await apply(fixture, "fsd", parent === undefined ? { kind: "fsd", file: current.file, parent: PRD_ROOT }
      : { kind: "decompose", file: current.file, parent: parent.responsibility, childRoot: current.root }, unchanged);
  }
  expect(data(await confirmLayer({ project: fixture.project, layer: "fsd" }), "confirm using the inherited review").phase).toBe("fsd-confirm");
  const leaf = fixture.modules.at(-1)!;
  await apply(fixture, "tdd", { kind: "tdd", file: IMPL_FILE, parent: leaf.responsibility }, unchanged);
  await apply(fixture, "tdd", { kind: "tdd", file: SECONDARY_FILE, parent: leaf.root + ":secondary" }, unchanged);
  for (const current of fixture.modules) {
    await apply(fixture, "tdd", { kind: "tdd", file: current.testFile, parent: current.test }, unchanged);
  }
  expect(data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm inherited designs and artifact reuse").phase).toBe("tdd-confirm");
}
const ROUND_SOURCE_PREFIX = "acceptance-round:";
type StructuredExecution = { schema: "ait-acceptance-result/1"; evidence: Acceptance.Evidence;
  command: Acceptance.Command; materialFingerprint: string };
function physicalExecution(ledger: AllLedgers["acceptance"], expected: Acceptance.Evidence, plan: Acceptance.Plan) {
  const record = ledger.records.find((entry) => entry.id === expected.id);
  if (record === undefined) throw new Error(`Missing saved execution ${expected.id}`);
  const run = plan.runs.find((entry) => entry.id === expected.runId);
  if (run === undefined) throw new Error(`Missing planned run ${expected.runId}`);
  expect(digest(record.payload)).toBe(record.payloadHash);
  const payload = JSON.parse(Buffer.from(record.payload).toString("utf8")) as StructuredExecution;
  expect(payload).toStrictEqual({ schema: "ait-acceptance-result/1", evidence: expected,
    command: run.command, materialFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });

  const sources = record.manifest.sources.filter((source) => source.id.startsWith(ROUND_SOURCE_PREFIX));
  expect(sources).toHaveLength(1);
  const source = sources[0]!;
  const match = /^acceptance-round:(acceptance\.run|version\.confirm):(round-[A-Za-z0-9_-]+)$/.exec(source.id);
  if (match === null) throw new Error(`Malformed round source ID ${source.id}`);
  const purpose = match[1]!, roundId = match[2]!;
  const artifacts = [...plan.sources.artifacts].sort((left, right) => left.path.localeCompare(right.path));
  const codeFingerprint = digest(canonicalRecord(artifacts));
  expect(source).toStrictEqual({ kind: "command", id: `${ROUND_SOURCE_PREFIX}${purpose}:${roundId}`,
    view: "current", projection: "record", state: "loaded", version: { kind: "version", id: record.version },
    sha256: codeFingerprint });
  return { payload, round: { roundId, purpose, codeFingerprint: source.sha256 } };
}
function canonicalRecord(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalRecord).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, entry]) => JSON.stringify(key) + ":" + canonicalRecord(entry)).join(",") + "}";
  }
  return JSON.stringify(value);
}
// Adapt real confirmation records in the archived fixture copy to the format that predates round sources.
function replaceArchivedResult(project: Protocol.ProjectContext, ledger: Registry.LedgerSnapshot<string>, recordId: string,
  payload: unknown, projected: Acceptance.Evidence): string {
  const indexFile = path.join(project.cwd, ledger.index.path);
  const recordFile = path.join(path.dirname(indexFile), "records", digest(recordId) + ".json");
  const envelope = JSON.parse(fs.readFileSync(recordFile, "utf8")) as {
    record: { id: string; payloadBase64: string; payloadHash: string; manifest: Registry.Manifest };
  };
  const index = JSON.parse(fs.readFileSync(indexFile, "utf8")) as { records: { id: string; sha256: string }[] };
  expect(envelope.record.id).toBe(recordId);
  const payloadBytes = Buffer.from(canonicalRecord(payload) + "\n");
  const payloadHash = digest(payloadBytes);
  envelope.record.payloadBase64 = payloadBytes.toString("base64");
  envelope.record.payloadHash = payloadHash;
  const manifest = envelope.record.manifest;
  envelope.record.manifest = data(Registry.bindSources({ policyVersion: manifest.policyVersion,
    sources: manifest.sources.filter((source) => !source.id.startsWith(ROUND_SOURCE_PREFIX)),
  }), "bind the archived record's original sources");
  const envelopeBytes = Buffer.from(canonicalRecord(envelope) + "\n");
  index.records.find((entry) => entry.id === recordId)!.sha256 = digest(envelopeBytes);
  fs.writeFileSync(recordFile, envelopeBytes);
  fs.writeFileSync(indexFile, canonicalRecord(index) + "\n");
  const confirmationFile = path.join(project.metaRoot, "spec-confirmations", ledger.version + ".json");
  const confirmation = JSON.parse(fs.readFileSync(confirmationFile, "utf8")) as { result: { acceptance: Acceptance.Outcome } };
  confirmation.result.acceptance.evidence = confirmation.result.acceptance.evidence.map((entry) => entry.id === recordId ? projected : entry);
  fs.writeFileSync(confirmationFile, canonicalRecord(confirmation) + "\n");
  return payloadHash;
}
async function assertHistoricalCompatibility(fixture: Fixture, originalRound: Acceptance.Evidence[], originalPlan: Acceptance.Plan,
  laterRound: Acceptance.Evidence[], laterPlan: Acceptance.Plan): Promise<void> {
  const original = originalRound.find((entry) => entry.runId === "root_dogfood")!;
  const later = laterRound.find((entry) => entry.runId === original.runId)!;
  const cwd = path.join(fixture.base, "historical copy 空格");
  fs.cpSync(fixture.project.cwd, cwd, { recursive: true, filter: (file) => ![".git", "run-events.jsonl"].includes(path.basename(file)) });
  const project = { cwd, docsRoot: path.join(cwd, "project-docs", "docs"), metaRoot: path.join(cwd, "project-docs", ".meta") };
  const first = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "copied original execution ledger");
  const next = data(await Registry.readRecords({ project, version: NEXT_VERSION, kind: "acceptance" }), "copied later execution ledger");
  const firstPayload = physicalExecution(first, original, originalPlan).payload;
  const nextPayload = physicalExecution(next, later, laterPlan).payload;
  expect(nextPayload.materialFingerprint).toBe(firstPayload.materialFingerprint);
  // Every execution selected by either archived confirmation must use the historical format.
  for (const [ledger, round, selected, plan] of [[first, originalRound, original, originalPlan], [next, laterRound, later, laterPlan]] as const) {
    for (const item of round) {
      if (item.id !== selected.id) replaceArchivedResult(project, ledger, item.id, physicalExecution(ledger, item, plan).payload, item);
    }
  }
  const logDir = path.join(project.metaRoot, "acceptance", VERSION, "logs");
  const logRef = path.join(logDir, original.runId + ".log");
  const oldLog = Buffer.from("archived console output for " + original.runId + "\n");
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(logRef, oldLog);
  const legacy = { ...original, logRef };
  const logSha256 = digest(oldLog);
  const payloadHash = replaceArchivedResult(project, first, original.id,
    { ...firstPayload, evidence: { ...legacy, attempt: 1 }, logSha256 }, legacy);
  const pointer = { version: VERSION, recordId: original.id, payloadHash };
  const reference = { schema: "acceptance-reference/1", source: pointer, original: pointer,
    runId: original.runId, target: later.target, sourceFingerprint: later.sourceFingerprint,
    materialFingerprint: firstPayload.materialFingerprint, logSha256 };
  const inherited = { ...legacy, sourceFingerprint: later.sourceFingerprint,
    reason: "Reused from merged baseline " + VERSION + " (" + later.id + ")" };
  replaceArchivedResult(project, next, later.id, reference, inherited);
  const historyInput = { project, version: NEXT_VERSION, mode: "historical" as const };
  const before = tree(path.join(cwd, "project-docs"));
  const view = data(await Acceptance.readAcceptanceView(historyInput), "legacy reference with original log present");
  expect(view.check.passed).toBe(true);
  expect(view.evidence.find((entry) => entry.runId === original.runId)).toEqual(inherited);
  expect(tree(path.join(cwd, "project-docs"))).toEqual(before);
  fs.unlinkSync(logRef);
  fs.rmdirSync(logDir);
  const withoutLogs = tree(path.join(cwd, "project-docs"));
  expect(data(await Acceptance.readAcceptanceView(historyInput), "legacy reference with no logs directory")).toEqual(view);
  const history = data(await Acceptance.readAcceptanceView({ ...historyInput, version: VERSION }), "read archived original execution without logs");
  expect(history.check.passed).toBe(true);
  expect(history.evidence.find((entry) => entry.runId === original.runId)).toEqual(legacy);
  const records = data(await Acceptance.readAcceptanceRecords({ project, version: NEXT_VERSION }), "read the original and legacy reference");
  expect(records.inherited).toHaveLength(1);
  const archived = records.inherited?.[0];
  expect(archived).toMatchObject({ evidence: inherited, reference: { id: later.id, version: NEXT_VERSION },
    original: { id: original.id, version: VERSION, payloadHash } });
  for (const record of [archived!.reference, archived!.original]) {
    expect(record.manifest.sources.some((source) => source.id.startsWith(ROUND_SOURCE_PREFIX))).toBe(false);
  }
  expect(fs.existsSync(logDir)).toBe(false);
  expect(fs.existsSync(path.join(cwd, "run-events.jsonl"))).toBe(false);
  expect(tree(path.join(cwd, "project-docs"))).toEqual(withoutLogs);
}

describe("quality_evidence_integration_tests", () => {
  it("initializes through the real business entry in an isolated external project and private repositories", { timeout: 60_000 }, async () => {
    let owned = "";
    await withSandbox(async (sandbox) => {
      owned = sandbox.base; const baseline = await initialize(sandbox);
      expect(baseline.semantic.profile).toBe("spec-evolution/1"); expect(baseline.semantic.chunks).toEqual([]);
      const relative = path.relative(ORIGINAL_ROOT, sandbox.base);
      expect(os.homedir()).toBe(sandbox.home); expect(path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)).toBe(true);
      for (const directory of [sandbox.project.cwd, path.join(sandbox.project.cwd, "project-docs")]) {
        expect(path.resolve(git(directory, ["rev-parse", "--show-toplevel"])).toLowerCase()).toBe(directory.toLowerCase());
      }
    });
    expect(fs.existsSync(owned)).toBe(false);
  });

});

describe("module_evidence_evidence_integration_tests | source equality is not business success", () => {
  it("does not turn a syntactically fresh empty source list into review, generation or acceptance success", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const empty = data(Registry.bindSources({ policyVersion: "evidence-integration-negative/1", sources: [] }), "legal empty generic manifest");
      expect(data(Registry.compareSources({ stored: empty, current: empty }), "source equality only").status).toBe("fresh");
      const actualReview = await review(fixture); expect(actualReview.evaluated.status.state).toBe("valid");
      const generated = data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: VERSION } }), "actual generated artifacts");
      expect(generated.check.passed).toBe(true); expect(generated.receipts).toHaveLength(3);
      const acceptance = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "no actual process evidence");
      expect(acceptance.evidence).toEqual([]); expect(acceptance.check.passed).toBe(false); expect(events(fixture)).toEqual([]);
      const before = tree(path.join(fixture.project.cwd, "project-docs"));
      const input = await planInput(fixture);
      const pending = data(Acceptance.planAcceptance({ ...input, sources: { ...input.sources, artifacts: [] } }), "incomplete actual-source input stays blocked");
      expect(pending.issues.some((entry) => entry.severity === "block")).toBe(true);
      expect(data(Acceptance.verifyAcceptance({ plan: pending, evidence: [], currentFingerprint: pending.fingerprint }), "empty manifest is not a passed outcome").passed).toBe(false);
      expect(tree(path.join(fixture.project.cwd, "project-docs"))).toEqual(before);
    });
  });
});

describe("module_evidence_evidence_integration_tests", () => {
  it("keeps genuine artifact and review reuse separate from two independent full confirmations", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const approved = await review(fixture); expect(approved.evaluated.status.state).toBe("valid");
      expect(approved.context.version).toBe(VERSION); expect(approved.context.rule_version).toBe("D19/1");
      for (const target of approved.context.targets) {
        const record = approved.records.records.find((entry) => entry.target_chunk === target.target_chunk)!;
        expect(record.source_fingerprint).toBe(target.source_fingerprint); expect(record.rule_version).toBe("D19/1");
        expect(record.checks.map((check) => check.criterion).sort()).toEqual([...target.criteria].sort());
        for (const check of record.checks) {
          expect(check.verdict).toBe("supported"); expect(check.rationale).toContain(check.criterion);
          expect(check.anchors.length).toBeGreaterThan(0);
          for (const anchor of check.anchors) expect(approved.context.sources.some((source) => source.source_id === anchor.sourceId)).toBe(true);
        }
        expect(record.scenarios.map((scenario) => scenario.kind).sort()).toEqual([...target.required_scenario_kinds].sort());
        for (const scenario of record.scenarios) {
          expect(scenario.api.length).toBeGreaterThan(0); expect(scenario.continuation.length).toBeGreaterThan(0);
          expect(scenario.basis.length).toBeGreaterThan(0);
          expect(JSON.parse(scenario.inputJson)).toBeDefined(); expect(JSON.parse(scenario.expectedResultJson)).toBeDefined();
        }
      }
      const generated = data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: VERSION } }), "real receipt match");
      expect(generated.check.passed).toBe(true); expect(generated.receipts.map((entry) => entry.target).sort()).toEqual([IMPL_ARTIFACT, SECONDARY_ARTIFACT, fixture.modules[0]!.artifact].sort());
      for (const receipt of generated.receipts) {
        expect(receipt.artifactAction).toBe("write");
        if (receipt.artifactAction === "write") expect(receipt.artifactSha256).toBe(digest(fs.readFileSync(path.join(fixture.project.cwd, receipt.target))));
      }
      const prior = await ledgers(fixture); const original = protectedHistory(fixture, prior);
      for (const record of prior.review.records) {
        expect(record.version).toBe(VERSION);
        for (const source of record.manifest.sources.filter((entry) => entry.kind === "chunk"))
          expect(source.version).toEqual({ kind: "version", id: VERSION });
      }
      const plan = await configure(fixture);
      const [rootModule] = fixture.modules;
      const graphScope = data(readTestScope({ snapshot: approved.snapshot.semantic, target: rootModule!.test }), "resolve the module TEST coverage from the active graph");
      const rootTarget = graphScope.targets.find((entry) => entry.id === rootModule!.test);
      expect(rootTarget).toMatchObject({ ownerFile: rootModule!.file, testTdds: [rootModule!.testFile],
        unitTargets: expect.arrayContaining([IMPL_TEST, SECONDARY_TEST]) });
      expect(data(resolveArtifact({ snapshot: approved.snapshot.semantic, tdd: rootModule!.testFile }), "resolve the shared TEST artifact owner"))
        .toMatchObject({ tdd: rootModule!.testFile, owner: rootModule!.testRoot, target: rootModule!.artifact });
      const runMappings = plan.runs.map(({ id, target, testTdd, scenario, command }) => ({ id, target, testTdd, scenario, script: command.args[0] }));
      expect(runMappings).toEqual(expect.arrayContaining([
        { id: "quality_root", target: `${rootModule!.testRoot}:TEST`, testTdd: rootModule!.testFile, scenario: null, script: path.join(fixture.project.cwd, rootModule!.artifact) },
        { id: "root_dogfood", target: rootModule!.test, testTdd: rootModule!.testFile, scenario: `${rootModule!.testRoot}:TEST`, script: path.join(fixture.project.cwd, rootModule!.artifact) },
        { id: "root_system_contract", target: rootModule!.test, testTdd: rootModule!.testFile, scenario: `${rootModule!.testRoot}:TEST`, script: path.join(fixture.project.cwd, rootModule!.artifact) },
        { id: "unit_engine", target: IMPL_TEST, testTdd: rootModule!.testFile, scenario: null, script: path.join(fixture.project.cwd, rootModule!.artifact) },
        { id: "unit_secondary", target: SECONDARY_TEST, testTdd: rootModule!.testFile, scenario: null, script: path.join(fixture.project.cwd, rootModule!.artifact) },
      ]));
      expect(runMappings).toHaveLength(5);
      const outcome = await run(fixture, plan);
      assertNewRuns(fixture, [], plan, outcome, []);
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "real layered acceptance records");
      expect(records.check.passed).toBe(true); expect(records.evidence).toHaveLength(5);
      const primary = records.ledger.records.find((entry) => records.evidence.find((fact) => fact.id === entry.id)?.runId === "unit_engine")!;
      const secondary = records.ledger.records.find((entry) => records.evidence.find((fact) => fact.id === entry.id)?.runId === "unit_secondary")!;
      expect(primary.manifest.sources).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "chunk", id: IMPL_ROOT, sha256: approved.snapshot.semantic.chunks.find((chunk) => chunk.id === IMPL_ROOT)!.source.sha256 }),
        expect.objectContaining({ kind: "artifact", id: IMPL_ARTIFACT, sha256: digest(fs.readFileSync(path.join(fixture.project.cwd, IMPL_ARTIFACT))) }),
        expect.objectContaining({ kind: "configuration" }), expect.objectContaining({ kind: "graph" }),
      ]));
      expect(secondary.manifest.sources.some((source) => source.kind === "artifact" && source.id === SECONDARY_ARTIFACT)).toBe(true);
      expect(secondary.manifest.sources.some((source) => source.kind === "artifact" && source.id === IMPL_ARTIFACT)).toBe(false);
      const root = records.ledger.records.find((entry) => records.evidence.find((fact) => fact.id === entry.id)?.runId === "root_dogfood")!;
      expect(root.manifest.sources.filter((source) => source.kind === "artifact").map((source) => source.id)).toEqual(expect.arrayContaining([IMPL_ARTIFACT, SECONDARY_ARTIFACT]));
      for (const record of records.ledger.records) expect(data(Registry.compareSources({ stored: record.manifest, current: record.manifest }), "original source identity").status).toBe("fresh");
      const beforeRead = tree(path.join(fixture.project.cwd, "project-docs"));
      await review(fixture); await ledgers(fixture); await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION });
      expect(tree(path.join(fixture.project.cwd, "project-docs"))).toEqual(beforeRead); expectHistory(original);
      const allOriginal = await ledgers(fixture), allOriginalBytes = protectedHistory(fixture, allOriginal);
      const beforeConfirm = events(fixture);
      const firstConfirmation = data(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "first actual version confirmation");
      expect(firstConfirmation).toMatchObject({ version: VERSION, confirmed: true });
      assertNewRuns(fixture, beforeConfirm, plan, firstConfirmation.acceptance, outcome.evidence);
      expectHistory(allOriginalBytes);
      const afterConfirm = await ledgers(fixture);
      expect(afterConfirm.review).toEqual(allOriginal.review);
      expect(afterConfirm.generation).toEqual(allOriginal.generation);
      expect(afterConfirm.acceptance.records).toHaveLength(10);
      const firstVersionEvents = events(fixture);
      expect(data(await mergeVersion({ project: fixture.project, version: VERSION, accepted: true,
        confirmationToken: firstConfirmation.confirmationToken }), "merge the first actual confirmation").merged).toBe(true);
      expect(events(fixture)).toEqual(firstVersionEvents);

      const artifactBytes = new Map(generated.receipts.map((receipt) => [receipt.target, fs.readFileSync(path.join(fixture.project.cwd, receipt.target))]));
      await advanceUnchangedVersion(fixture);
      const inheritedReview = await review(fixture, NEXT_VERSION);
      expect(inheritedReview.evaluated.status.state).toBe("valid");
      expect(inheritedReview.records.records.map((entry) => entry.record_fingerprint).sort())
        .toEqual(approved.records.records.map((entry) => entry.record_fingerprint).sort());
      const reused = data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: NEXT_VERSION } }), "real inherited artifact evidence");
      expect(reused.check.passed, JSON.stringify(reused.check.issues)).toBe(true);
      expect(reused.deliveries).toEqual([]);
      expect(reused.receipts).toEqual([]);
      expect(reused.reuses.filter((entry) => entry.active).map((entry) => entry.target).sort()).toEqual([...artifactBytes.keys()].sort());
      for (const reuse of reused.reuses) {
        const bytes = artifactBytes.get(reuse.target)!;
        expect(fs.readFileSync(path.join(fixture.project.cwd, reuse.target))).toEqual(bytes);
        expect(reuse).toMatchObject({ version: NEXT_VERSION, beforeSha256: digest(bytes), artifactSha256: digest(bytes),
          source: { version: VERSION, tdd: reuse.tdd, target: reuse.target, artifactFingerprint: digest(bytes) } });
      }
      const nextPlan = await configure(fixture, {}, "fixture acceptance", NEXT_VERSION);
      expect(nextPlan.runs.map((entry) => entry.id)).toEqual(plan.runs.map((entry) => entry.id));
      const beforeNext = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: NEXT_VERSION }), "no new-version TEST results before confirmation");
      expect(beforeNext.evidence).toEqual([]);
      expect(beforeNext.check.passed).toBe(false);
      expect(events(fixture)).toEqual(firstVersionEvents);
      const secondConfirmation = data(await confirmVersion({ project: fixture.project, version: NEXT_VERSION, accepted: true }), "confirm reused artifacts with new TEST processes");
      expect(secondConfirmation).toMatchObject({ version: NEXT_VERSION, confirmed: true });
      assertNewRuns(fixture, firstVersionEvents, nextPlan, secondConfirmation.acceptance, [...outcome.evidence, ...firstConfirmation.acceptance.evidence]);
      const secondVersionEvents = events(fixture);
      expect(data(await mergeVersion({ project: fixture.project, version: NEXT_VERSION, accepted: true,
        confirmationToken: secondConfirmation.confirmationToken }), "merge the second actual confirmation").merged).toBe(true);
      expect(events(fixture)).toEqual(secondVersionEvents);
      expect(data(await readVersionSnapshot({ project: fixture.project, version: NEXT_VERSION }), "read actual merged successor").phase).toBe("merged");
      expectHistory(allOriginalBytes);
      await assertHistoricalCompatibility(fixture, firstConfirmation.acceptance.evidence, plan, secondConfirmation.acceptance.evidence, nextPlan);
      expectHistory(allOriginalBytes);
      expect(events(fixture)).toEqual(secondVersionEvents);
    }, 1, true);
  });

  it("keeps review and generation valid when the latest real test fails with unchanged fresh sources", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture, { root_dogfood: { mode: "controlled" } });
      const first = await run(fixture, plan); assertActualSuccess(first, plan);
      const original = protectedHistory(fixture, await ledgers(fixture)); const passedId = first.evidence.find((entry) => entry.runId === "root_dogfood")!.id;
      fs.writeFileSync(path.join(fixture.project.cwd, "fail-root_dogfood"), "actual failure selected without changing managed source\n");
      const failed = await run(fixture, plan); expect(failed.ran).toBe(true); expect(failed.passed).toBe(false); expect(failed.exitCode).toBe(19);
      expect((await review(fixture)).evaluated.status.state).toBe("valid");
      expect(data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: VERSION } }), "generation bytes still match").check.passed).toBe(true);
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "latest real failure");
      expect(records.check.passed).toBe(false); expect(records.evidence).toHaveLength(10);
      expect(records.evidence.find((entry) => entry.id === passedId)?.status).toBe("passed");
      const latest = failed.evidence.find((entry) => entry.runId === "root_dogfood")!;
      expect(records.evidence.find((entry) => entry.id === latest.id)).toEqual(latest);
      expect(latest.status).toBe("failed"); expect(latest.exitCode).toBe(19); expect(latest.startedAt).not.toBeNull(); expect(latest.finishedAt).not.toBeNull();
      expect(latest).toMatchObject({ signal: null, logRef: null, reason: "Process exited with 19" });
      expect(failed.issues).toContainEqual(expect.objectContaining({ code: "ACCEPTANCE_PROCESS_DIAGNOSTIC",
        message: "actual controlled integration failure" }));
      expect(fs.existsSync(path.join(fixture.project.metaRoot, "acceptance", VERSION, "logs"))).toBe(false);
      const record = records.ledger.records.find((entry) => entry.id === latest.id)!;
      expect(data(Registry.compareSources({ stored: record.manifest, current: record.manifest }), "fresh failed record").status).toBe("fresh");
      const replan = data(Acceptance.planAcceptance(await planInput(fixture, { root_dogfood: { mode: "controlled" } })), "unchanged inputs after failure");
      expect(replan.fingerprint).toBe(plan.fingerprint); expect(replan.reusableEvidenceIds).not.toContain(passedId); expectHistory(original);
      const confirmationRequest = { project: fixture.project, version: VERSION, accepted: true as const };
      const control = path.join(fixture.project.cwd, "fail-root_dogfood");
      fs.writeFileSync(control, "empty-test-report\n");
      const starts = events(fixture);
      const rejected = failure(await confirmVersion(confirmationRequest), "ACCEPTANCE_FAILED");
      expect(rejected.details?.effect).toBe("partial");
      expect(rejected.details?.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "ACCEPTANCE_FAILED", message: "TAP reported zero collected tests" }),
        expect.objectContaining({ code: "ACCEPTANCE_NOT_RUN", message: "A required prerequisite did not pass" }),
      ]));
      expect(data(await readVersionSnapshot({ project: fixture.project, version: VERSION }), "failed TEST cannot confirm the version").phase).not.toBe("version-confirmed");
      expect(plan.after.find((entry) => entry.run === "root_system_contract")?.prerequisites).toContain("root_dogfood");
      const firstAttemptRuns = ["quality_root", "unit_engine", "unit_secondary", "root_dogfood"];
      const startedByConfirmation = events(fixture);
      expect(startedByConfirmation.slice(0, starts.length)).toEqual(starts);
      expect(startedByConfirmation.slice(starts.length).map((entry) => entry.runId).sort()).toEqual(firstAttemptRuns.slice().sort());
      const unfinished = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "saved TEST outcomes after a blocked confirmation");
      expect(unfinished.check.passed).toBe(false);
      const independentIds = new Set([...first.evidence, ...failed.evidence].map((entry) => entry.id));
      const attempt = unfinished.evidence.filter((entry) => !independentIds.has(entry.id));
      expect(attempt.map((entry) => entry.runId).sort()).toEqual([...firstAttemptRuns, "root_system_contract"].sort());
      const emptyRun = attempt.find((entry) => entry.runId === "root_dogfood")!;
      expect(emptyRun).toMatchObject({ status: "failed", exitCode: 0, reason: "TAP reported zero collected tests", signal: null, logRef: null });
      expect(Date.parse(emptyRun.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(emptyRun.startedAt!));
      const blocked = attempt.find((entry) => entry.runId === "root_system_contract")!;
      expect(blocked).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null,
        reason: "A required prerequisite did not pass" });
      const unfinishedRound = physicalExecution(unfinished.ledger, emptyRun, plan).round;
      const standaloneRound = physicalExecution(unfinished.ledger, latest, plan).round;
      expect(unfinishedRound.purpose).toBe("version.confirm");
      expect(standaloneRound.purpose).toBe("acceptance.run");
      expect(unfinishedRound.roundId).not.toBe(standaloneRound.roundId);
      for (const item of attempt) expect(physicalExecution(unfinished.ledger, item, plan).round).toMatchObject({
        roundId: unfinishedRound.roundId, codeFingerprint: unfinishedRound.codeFingerprint, purpose: "version.confirm",
      });
      const unfinishedHistory = protectedHistory(fixture, await ledgers(fixture));

      fs.unlinkSync(control);
      for (const source of plan.sources.artifacts) expect(digest(fs.readFileSync(path.join(fixture.project.cwd, source.path)))).toBe(source.sha256);
      const selected = data(await confirmVersion(confirmationRequest), "finish the same confirmation after repairing TEST behavior");
      expect(selected).toMatchObject({ version: VERSION, confirmed: true });
      assertActualSuccess(selected.acceptance, plan);
      const afterRetry = events(fixture);
      expect(afterRetry.slice(0, startedByConfirmation.length)).toEqual(startedByConfirmation);
      expect(afterRetry.slice(startedByConfirmation.length).map((entry) => entry.runId)).toEqual(["root_dogfood", "root_system_contract"]);
      expect(new Set(afterRetry.map((entry) => entry.nonce)).size).toBe(afterRetry.length);
      const completed = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "read the completed confirmation round");
      expect(completed.check.passed).toBe(true);
      expect(completed.evidence).toHaveLength(unfinished.evidence.length + 2);
      for (const entry of selected.acceptance.evidence) {
        const preceding = attempt.find((item) => item.runId === entry.runId)!;
        expect(completed.evidence.find((item) => item.id === entry.id)).toEqual(entry);
        expect(independentIds.has(entry.id)).toBe(false);
        if (preceding.status === "passed") expect(entry).toEqual(preceding);
        else expect(attempt.map((item) => item.id)).not.toContain(entry.id);
        expect(physicalExecution(completed.ledger, entry, plan).round).toMatchObject({ roundId: unfinishedRound.roundId,
          codeFingerprint: unfinishedRound.codeFingerprint, purpose: "version.confirm" });
      }
      expectHistory(unfinishedHistory);
      expect((await review(fixture)).evaluated.status.state).toBe("valid");
      expect(data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: VERSION } }), "full confirmation leaves matching generation independent").check.passed).toBe(true);
      expectHistory(original);
    });
  });

  it("detects an actual primary artifact change while preserving unrelated secondary fingerprints and immutable history", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const first = await run(fixture, plan); assertActualSuccess(first, plan);
      const prior = await ledgers(fixture); const original = protectedHistory(fixture, prior);
      const primaryId = first.evidence.find((entry) => entry.runId === "unit_engine")!.id, secondaryId = first.evidence.find((entry) => entry.runId === "unit_secondary")!.id;
      fs.appendFileSync(path.join(fixture.project.cwd, IMPL_ARTIFACT), "// explicit source drift for this negative case\n");
      const after = data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: VERSION } }), "actual generated byte mismatch");
      expect(after.check.passed).toBe(false); expect(after.check.issues.some((entry) => entry.file === IMPL_ARTIFACT)).toBe(true);
      expect((await review(fixture)).evaluated.status.state).toBe("valid");
      const beforeRead = tree(path.join(fixture.project.cwd, "project-docs"));
      const saved = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "read saved facts without a new source scan");
      expect(saved.evidence.find((entry) => entry.id === primaryId)?.status).toBe("passed");
      const facts = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }), "current per-run byte validity");
      const records = facts.records;
      expect(records.check.passed).toBe(false); expect(records.evidence.find((entry) => entry.id === primaryId)?.status).toBe("stale");
      expect(records.evidence.find((entry) => entry.id === secondaryId)?.status).toBe("passed");
      const replan = facts.currentPlan;
      if (replan === null) throw new Error("Expected current source-bound acceptance plan");
      expect(replan.runFingerprints.find((entry) => entry.runId === "unit_engine")?.fingerprint).not.toBe(plan.runFingerprints.find((entry) => entry.runId === "unit_engine")?.fingerprint);
      expect(replan.runFingerprints.find((entry) => entry.runId === "unit_secondary")?.fingerprint).toBe(plan.runFingerprints.find((entry) => entry.runId === "unit_secondary")?.fingerprint);
      expect(replan.reusableEvidenceIds).toContain(secondaryId); expect(replan.reusableEvidenceIds).not.toContain(primaryId);
      expect(tree(path.join(fixture.project.cwd, "project-docs"))).toEqual(beforeRead);
      expectHistory(original);
    });
  });

  it("preserves explicit run sources and history across a default description change and confirms with new results", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture);
      const first = await run(fixture, plan);
      assertNewRuns(fixture, [], plan, first, []);
      const firstEvents = events(fixture);
      const original = protectedHistory(fixture, await ledgers(fixture));

      const description = "new human-readable acceptance description";
      const changed = data(await Acceptance.configureAcceptance({ project: fixture.project, command: description }), "update the local default description");
      expect(changed.plan).toBeNull(); expect(changed.check.passed).toBe(false);
      expect((await review(fixture)).evaluated.status.state).toBe("valid");
      expect(data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: VERSION } }), "receipts still match after the description change").check.passed).toBe(true);

      const replan = await configure(fixture, {}, description);
      expect(replan.runs.map((entry) => entry.id).sort()).toEqual(["quality_root", "root_dogfood", "root_system_contract", "unit_engine", "unit_secondary"]);
      expect(replan.runs).toEqual(plan.runs);
      expect(replan.sources.artifacts).toEqual(plan.sources.artifacts);
      expect(replan.runFingerprints).toEqual(plan.runFingerprints);
      expect(replan.sources.defaultCommand).toBe(description);
      expect(replan.sources.configurationFingerprint).not.toBe(plan.sources.configurationFingerprint);
      expect(replan.fingerprint).not.toBe(plan.fingerprint);
      expect(replan.id).not.toBe(plan.id);
      expect(replan.reusableEvidenceIds.slice().sort()).toEqual(first.evidence.map((entry) => entry.id).sort());

      const history = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "read the originally stored execution results");
      expect(history.check.passed).toBe(true);
      expect(history.evidence).toEqual(first.evidence);
      expectHistory(original);
      expect(events(fixture)).toEqual(firstEvents);

      const confirmation = data(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "confirm the complete plan after the description change");
      expect(confirmation).toMatchObject({ version: VERSION, confirmed: true });
      assertNewRuns(fixture, firstEvents, replan, confirmation.acceptance, first.evidence);
      const confirmedEvents = events(fixture);
      const saved = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "read the original and newly confirmed executions");
      const bothRuns = [...first.evidence, ...confirmation.acceptance.evidence];
      expect(saved.evidence).toHaveLength(bothRuns.length);
      for (const entry of bothRuns) expect(saved.evidence.find((record) => record.id === entry.id)).toEqual(entry);
      expectHistory(original);
      const confirmedHistory = protectedHistory(fixture, await ledgers(fixture));

      const changedRun = await configure(fixture, { unit_engine: { mode: "exit", exitCode: 23 } }, description);
      expect(changedRun.sources.configurationFingerprint).toBe(replan.sources.configurationFingerprint);
      expect(changedRun.runs.filter((entry) => entry.id !== "unit_engine")).toEqual(replan.runs.filter((entry) => entry.id !== "unit_engine"));
      expect(changedRun.runs.find((entry) => entry.id === "unit_engine")!.command)
        .not.toEqual(replan.runs.find((entry) => entry.id === "unit_engine")!.command);
      const current = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }), "check current evidence after changing the explicit engine command");
      expect(current.records.check.passed).toBe(false);
      expect(current.currentPlan?.id).toBe(changedRun.id);
      const primary = confirmation.acceptance.evidence.find((entry) => entry.runId === "unit_engine")!;
      const secondary = confirmation.acceptance.evidence.find((entry) => entry.runId === "unit_secondary")!;
      expect(current.records.evidence.find((entry) => entry.id === primary.id)?.status).toBe("stale");
      expect(current.records.evidence.find((entry) => entry.id === secondary.id)?.status).toBe("passed");
      expect(changedRun.runFingerprints.find((entry) => entry.runId === primary.runId)!.fingerprint).not.toBe(primary.sourceFingerprint);
      expect(changedRun.runFingerprints.find((entry) => entry.runId === secondary.runId)?.fingerprint).toBe(secondary.sourceFingerprint);
      expect(changedRun.reusableEvidenceIds).not.toContain(primary.id);
      expect(changedRun.reusableEvidenceIds).toContain(secondary.id);
      expectHistory(confirmedHistory);
      expect(events(fixture)).toEqual(confirmedEvents);
    });
  });

  it("reopens through the real lifecycle and invalidates affected review, generation and acceptance in all three ledgers", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const first = await run(fixture, plan); assertActualSuccess(first, plan);
      const prior = await ledgers(fixture); const original = protectedHistory(fixture, prior);
      expect(prior.review.activeIds.length).toBeGreaterThan(0); expect(prior.generation.activeIds.length).toBeGreaterThan(0); expect(prior.acceptance.activeIds).toHaveLength(5);
      const reopened = data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "actual FSD reopen");
      expect(reopened.phase).toBe("fsd-creating");
      const after = await ledgers(fixture);
      for (const kind of KINDS) {
        expect(after[kind].records.map((entry) => entry.id)).toEqual(prior[kind].records.map((entry) => entry.id));
        const relevant = kind === "generation" ? data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: VERSION }, mode: "historical" }), "historical generation after actual reopen").receipts.map((entry) => entry.id) : prior[kind].activeIds;
        for (const recordId of relevant) expect(after[kind].activeIds, `${kind}:${recordId}`).not.toContain(recordId);
        expect(after[kind].invalidations.length, kind).toBeGreaterThan(prior[kind].invalidations.length);
      }
      const reviewed = await review(fixture); expect(reviewed.evaluated.status.state).not.toBe("valid");
      expect(data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "reopened tests remain unavailable").check.passed).toBe(false);
      expectHistory(original); expect(events(fixture)).toHaveLength(5);
    });
  });

  it("restores one actual artifact and invalidates only source-related acceptance while preserving unrelated active evidence", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const first = await run(fixture, plan); assertActualSuccess(first, plan);
      const prior = await ledgers(fixture); const original = protectedHistory(fixture, prior);
      const primary = first.evidence.find((entry) => entry.runId === "unit_engine")!, secondary = first.evidence.find((entry) => entry.runId === "unit_secondary")!;
      const preview = data(await planRevert({ project: fixture.project, target: { kind: "artifacts", version: VERSION, tdds: [IMPL_FILE] } }), "exact real artifact preview");
      expect(preview.preserveSpecs).toBe(true);
      data(await executeRevert({ project: fixture.project, target: preview.target, expectedFingerprint: preview.fingerprint, confirm: true }), "execute actual artifact restore");
      expect(fs.existsSync(path.join(fixture.project.cwd, IMPL_ARTIFACT))).toBe(false); expect(fs.readFileSync(path.join(fixture.project.cwd, SECONDARY_ARTIFACT), "utf8")).toBe(SECONDARY_BYTES);
      const after = await ledgers(fixture); expect(after.acceptance.activeIds).not.toContain(primary.id); expect(after.acceptance.activeIds).toContain(secondary.id);
      for (const runId of ["root_dogfood", "root_system_contract"]) expect(after.acceptance.activeIds).not.toContain(first.evidence.find((entry) => entry.runId === runId)!.id);
      expect((await review(fixture)).evaluated.status.state).toBe("valid");
      const secondaryReceipts = data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: VERSION }, tdd: SECONDARY_FILE }), "unrelated actual generation sources");
      expect(secondaryReceipts.check.passed).toBe(true); expect(secondaryReceipts.receipts.some((entry) => entry.active)).toBe(true);
      const next = data(await prepareGeneration({ project: fixture.project, tdd: IMPL_FILE }), "regenerate restored primary");
      if (next.mode !== "prepare") throw new Error("Expected a real primary generation delivery");
      fs.writeFileSync(path.join(fixture.project.cwd, IMPL_ARTIFACT), IMPLEMENTATION);
      data(await completeGeneration({ project: fixture.project, generationToken: next.delivery.token, changedFiles: [IMPL_ARTIFACT] }), "record regenerated actual bytes");
      const replan = await configure(fixture); expect(replan.reusableEvidenceIds).toContain(secondary.id); expect(replan.reusableEvidenceIds).not.toContain(primary.id);
      expectHistory(original); expect(events(fixture)).toHaveLength(5);
    });
  });

  it("rejects wrong kind/schema, repeated identity and corrupt payload even when other domains have green records", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const first = await run(fixture, plan); assertActualSuccess(first, plan);
      const actual = await ledgers(fixture); const original = protectedHistory(fixture, actual);
      const record = actual.acceptance.records[0]!;
      const before = tree(path.join(fixture.project.cwd, "project-docs"));
      failure(Registry.proposeRecord({ project: fixture.project, existing: actual.acceptance,
        record: { ...record, schema: "review/1" } }), "USAGE_ERROR");
      failure(Registry.proposeRecord({ project: fixture.project, existing: actual.acceptance,
        record: { ...record, kind: "review", schema: "review/1" } }));
      const changedPayload = Buffer.from('{"passed":true,"source":"self-report cannot authorize this result"}\n');
      failure(Registry.proposeRecord({ project: fixture.project, existing: actual.acceptance,
        record: { ...record, payload: changedPayload, payloadHash: digest(changedPayload) } }), "MUTATION_CONFLICT");
      expect(tree(path.join(fixture.project.cwd, "project-docs"))).toEqual(before);
      const source = envelopePath(fixture, "acceptance", record.id); const bytes = fs.readFileSync(source);
      const text = bytes.toString("utf8"); const parsed = JSON.parse(text) as { record: { payloadBase64: string } };
      const tampered = text.replace(parsed.record.payloadBase64, Buffer.from("corrupted negative payload").toString("base64"));
      fs.writeFileSync(source, tampered);
      const corruptState = tree(path.join(fixture.project.cwd, "project-docs"));
      failure(await Registry.readRecords({ project: fixture.project, version: VERSION, kind: "acceptance" }), "SOURCE_INVALID");
      failure(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "SOURCE_INVALID");
      expect((await review(fixture)).evaluated.status.state).toBe("valid");
      expect(data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: VERSION } }), "other green domain cannot hide corrupt acceptance").check.passed).toBe(true);
      expect(tree(path.join(fixture.project.cwd, "project-docs"))).toEqual(corruptState);
      fs.writeFileSync(source, bytes); expectHistory(original);
      expect(data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "restored original negative-fixture bytes").check.passed).toBe(true);
    });
  });

  it("preserves complete ordinary records and invalidations through finite registry writes", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const outcome = await run(fixture, plan); assertActualSuccess(outcome, plan);
      const actual = await ledgers(fixture); const original = protectedHistory(fixture, actual);
      const cwd = path.join(fixture.base, "registry copy 空格");
      const project: Protocol.ProjectContext = { cwd, docsRoot: path.join(cwd, "project-docs", "docs"), metaRoot: path.join(cwd, "project-docs", ".meta") };
      fs.mkdirSync(project.docsRoot, { recursive: true }); fs.mkdirSync(project.metaRoot, { recursive: true });
      const copiedHistory = new Map<string, string>();
      for (const kind of KINDS) {
        const empty = data(await Registry.readRecords({ project, version: VERSION, kind }), "empty ordinary registry ledger");
        expect(empty.records).toEqual([]); expect(empty.activeIds).toEqual([]);
        const first = actual[kind].records[0]!;
        const firstWrite = data(Registry.proposeRecord({ project, existing: empty, record: first }), "complete ordinary record proposal");
        data(await Foundation.commitWriteSet({ writeSet: firstWrite }), "commit one ordinary record");
        const firstSaved = data(await Registry.readRecords({ project, version: VERSION, kind }), "read first complete record");
        expect(firstSaved.records).toEqual([first]);
        const combined = data(Registry.proposeTransition({ project, existing: firstSaved,
          append: actual[kind].records, invalidations: [] }), "combine complete ordinary records");
        if (kind === "acceptance") {
          const treeBefore = tree(project.cwd);
          const pathsBefore = fs.readdirSync(project.cwd, { recursive: true }).sort();
          const indexPath = firstSaved.index.path;
          const index = path.join(project.cwd, indexPath);
          const indexBefore = fs.readFileSync(index);
          expect(combined.changes.every((change) => change.action === "write")).toBe(true);
          const indexWrite = combined.changes.find((change) => change.path === indexPath);
          const laterWrite = combined.changes.find((change) => change.action === "write" && change.before.state === "absent");
          if (indexWrite?.action !== "write" || laterWrite === undefined) throw new Error("Expected the index update and a new record");
          const indexAfter = Buffer.from(indexWrite.bytes);
          expect(indexAfter).not.toEqual(indexBefore);
          const rename = fs.promises.rename;
          for (const { file, effect, injection } of [
            { file: indexPath, effect: "none", injection: "injected acceptance append index write failure" },
            { file: laterWrite.path, effect: "rolled-back", injection: "injected acceptance append record write failure" },
          ] as const) {
            const target = path.join(project.cwd, file);
            const completedRenames: string[] = [];
            const injectedFaults: { completedRenames: string[]; indexBytes: Buffer }[] = [];
            const injectFailure = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
              if (to === target && injectedFaults.length === 0) {
                injectedFaults.push({ completedRenames: [...completedRenames], indexBytes: fs.readFileSync(index) });
                throw Object.assign(new Error(injection), { code: "EACCES" });
              }
              await rename(from, to);
              completedRenames.push(String(to));
            });
            try {
              const fault = failure(await Foundation.commitWriteSet({ writeSet: combined }), "WRITE_FAILED");
              const message = `Unable to write ${file}: ${injection}`;
              expect(fault.error).toBe(message);
              expect(fault.details).toEqual({ effect, retryable: false, issues: [
                { code: "WRITE_FAILED", severity: "block", message, file },
              ] });
            } finally {
              injectFailure.mockRestore();
            }
            expect(injectedFaults).toHaveLength(1);
            const faultObserved = injectedFaults[0]!;
            if (effect === "none") {
              expect(faultObserved.completedRenames).toEqual([]);
              expect(faultObserved.indexBytes).toEqual(indexBefore);
            } else {
              expect(faultObserved.completedRenames[0]).toBe(index);
              expect(faultObserved.indexBytes).toEqual(indexAfter);
            }
            expect(fs.readFileSync(index)).toEqual(indexBefore);
            expect(tree(project.cwd)).toEqual(treeBefore);
            expect(fs.readdirSync(project.cwd, { recursive: true }).sort()).toEqual(pathsBefore);
            expect(data(await Registry.readRecords({ project, version: VERSION, kind }), "ordinary ledger after rejected append")).toEqual(firstSaved);
          }
        }
        data(await Foundation.commitWriteSet({ writeSet: combined }), "commit finite ordinary ledger transition");
        for (const invalidation of actual[kind].invalidations) {
          const current = data(await Registry.readRecords({ project, version: VERSION, kind }), "read current ordinary invalidation history");
          const transition = data(Registry.proposeTransition({ project, existing: current, append: [], invalidations: [invalidation] }), "retain the original invalidation order");
          data(await Foundation.commitWriteSet({ writeSet: transition }), "commit one finite invalidation transition");
        }
        const saved = data(await Registry.readRecords({ project, version: VERSION, kind }), "read complete ordinary ledger");
        expect(saved.records).toEqual(actual[kind].records); expect(saved.invalidations).toEqual(actual[kind].invalidations);
        expect(saved.activeIds).toEqual(actual[kind].activeIds);
        for (const record of saved.records) {
          expect(record).toMatchObject({ version: VERSION, kind, schema: actual[kind].records.find((entry) => entry.id === record.id)!.schema });
          expect(digest(record.payload)).toBe(record.payloadHash);
          expect(data(Registry.compareSources({ stored: record.manifest, current: record.manifest }), "preserved ordinary source identity").status).toBe("fresh");
          const file = path.join(project.metaRoot, "evidence", VERSION, kind, "records", digest(record.id) + ".json");
          copiedHistory.set(file, digest(fs.readFileSync(file)));
        }
      }
      const before = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "ordinary active acceptance records");
      const invalidationId = id("ordinary-invalidation"), reason = "明确失效本次副本中的普通 TEST 记录，保留完整历史结果。";
      const invalidated = data(Registry.proposeInvalidation({ project, records: before, ids: before.activeIds,
        reason, invalidationId }), "ordinary business invalidation proposal");
      data(await Foundation.commitWriteSet({ writeSet: invalidated }), "commit finite ordinary invalidation");
      const after = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "read invalidated ordinary ledger");
      expect(after.activeIds).toEqual([]); expect(after.records).toEqual(before.records);
      expect(after.invalidations).toContainEqual({ id: invalidationId, version: VERSION, kind: "acceptance", recordIds: before.activeIds, reason });
      expectHistory(copiedHistory); expectHistory(original);
      const unchanged = await ledgers(fixture); for (const kind of KINDS) expect(unchanged[kind]).toEqual(actual[kind]);
      expect(events(fixture)).toHaveLength(5);
    });
  });

});

