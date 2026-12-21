// [FSD]-ait_core-evidence:TEST — real cross-domain evidence, exact invalidation and immutable history.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { encodeIndexedGraph, type Specs } from "../src/doc-model/schemas.js";
import { initializeProject } from "../src/init/init-manager.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { readTestScope, resolveArtifact } from "../src/specgraph/model.js";
import type { GenerationContentReferences } from "../src/new-model/codegen.js";
import { applyLayerDecision, confirmLayer, reopenLayer, reviewLayer } from "../src/new-model/model-manager.js";
import { confirmVersion, openVersion, readVersionSnapshot } from "../src/versioning/version-manager.js";
import { mergeVersion } from "../src/versioning/merge-engine.js";
import { completeGeneration, prepareGeneration, registerGenerationReceiptForDelivery } from "../src/versioning/generation.js";
import { executeRevert, planRevert } from "../src/versioning/recovery.js";
import { planDeliveryFromArtifact, prepareDelivery } from "../src/orchestration/context-delivery.js";
import { inspectArtifact, readGenerationRecords, resolveGenerationToken, verifyGeneration } from "../src/orchestration/generation-receipts.js";

import {
  createLifecycleWorkspace, git, gitBuffer, graph, isolatedGitEnvironment, managedRunnerCommand, node, readTrace, writeFile,
} from "./fixtures/lifecycle.js";

const ORIGINAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACE_PREFIX = "ait-evidence-integration-test-";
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
interface Module {
  root: string; file: string; responsibility: string; test: string;
  testRoot: string; testFile: string; artifact: string; quality: string; runs: string[];
}
interface Sandbox { base: string; home: string; project: Protocol.ProjectContext; }
interface Fixture extends Sandbox { modules: Module[]; }
type FixtureLocation = Pick<Sandbox, "base" | "project">;
let fixtureTemplate: (FixtureLocation & { directory: string; modules: Module[] }) | undefined;

afterAll(() => {
  if (fixtureTemplate !== undefined) removeOwnedDirectory(fixtureTemplate.directory);
});
interface Event { runId: string; pid: number; nonce: string; cwd: string; marker: string | null; }
type Behavior = { mode?: "normal" | "controlled" | "exit"; exitCode?: number; timeoutMs?: number };

function removeOwnedDirectory(directory: string): void {
  const resolved = path.resolve(directory);
  const tempRoot = path.resolve(os.tmpdir());
  expect(path.dirname(resolved).toLowerCase()).toBe(tempRoot.toLowerCase());
  expect(path.basename(resolved).startsWith(WORKSPACE_PREFIX)).toBe(true);
  const relative = path.relative(ORIGINAL_ROOT, resolved);
  expect(path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)).toBe(true);
  fs.rmSync(resolved, { recursive: true, force: true });
}
function createEvidenceWorkspace(location?: FixtureLocation): Sandbox & { env: NodeJS.ProcessEnv } {
  if (location === undefined) return createLifecycleWorkspace({ prefix: WORKSPACE_PREFIX, initializeGit: false });
  const { base, project } = location;
  fs.mkdirSync(base);
  const home = fs.mkdtempSync(path.join(base, "home-"));
  return { base, home, project: { ...project }, env: isolatedGitEnvironment(home) };
}
async function withSandbox<T>(work: (sandbox: Sandbox) => Promise<T>, location?: FixtureLocation): Promise<T> {
  if (fixtureInProgress || evidenceTestTimedOut) throw new Error("A previous timed-out fixture is still active; its environment must be preserved");
  const { base, home, project, env } = createEvidenceWorkspace(location);
  const { cwd } = project;
  fixtureInProgress = true;
  currentEvidenceSandboxes.push({ base, home, cwd });
  env.GIT_AUTHOR_NAME = "evidence-fixture";
  env.GIT_COMMITTER_NAME = "evidence-fixture";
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
        if (complete && !retainedEvidenceFixtures.has(base)) removeOwnedDirectory(base);
      } finally { fixtureInProgress = false; }
    }
  }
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
async function apply(fixture: Sandbox, layer: Protocol.Layer, scope: Parameters<typeof reviewLayer>[0]["scope"], changes: Specs.ChangeSet): Promise<void> {
  const discussion = data(await reviewLayer({ project: fixture.project, layer, request: REQUEST, scope }), `${layer} discuss`);
  data(await applyLayerDecision({ project: fixture.project, layer, request: REQUEST, contextToken: discussion.contextToken,
    changes }), `${layer} apply`);
}
async function initialize(sandbox: Sandbox, historicalGraph = false): Promise<Specs.MutationSnapshot> {
  const initialized = data(await initializeProject({ cwd: sandbox.project.cwd, entrypoint: { nodePath: process.execPath,
    binPath: path.join(ORIGINAL_ROOT, "dist", "src", "bin.js") } }), "actual evidence fixture initialization owner");
  expect(initialized.projectModel).toBe("spec-evolution/1");
  if (historicalGraph) {
    // Seed the historical graph before committing the sandbox baseline.
    const bytes = data(encodeIndexedGraph({ nodes: [], edges: [], artifacts: [], testCoverage: [],
      interfaceExports: [], dependencyUses: [] }), "encode the canonical empty /1 graph");
    fs.writeFileSync(path.join(sandbox.project.metaRoot, "specgraph.yaml"), bytes);
  }
  const { cwd } = sandbox.project;
  const docs = path.join(cwd, "project-docs");
  fs.writeFileSync(path.join(cwd, ".gitignore"), "project-docs/\n/run-events.jsonl\n/fail-root_dogfood\n");
  git(cwd, ["init", "--template=", "--initial-branch=main"]);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", "isolated acceptance baseline"]);
  // Initialization already committed the documentation baseline. Only the historical seed changes it.
  if (historicalGraph) {
    git(docs, ["add", "--", ".meta/specgraph.yaml"]);
    git(docs, ["commit", "-m", "isolated acceptance baseline"]);
  }
  for (const root of [cwd, docs]) {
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
  if (typeof inline.content !== "string") throw new Error("Expected default inline delivery as text");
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
  writeFile(project.cwd, target, artifactContent);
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
  expect(generated.receipts).toEqual([expect.objectContaining({ deliveryId: reference.record.id,
    tdd: IMPL_FILE, target: IMPL_ARTIFACT, version: snapshot.version })]);
  expect(generated.receipts[0]!.ownerFile).toBeUndefined();
}

async function makeFixture(sandbox: Sandbox, depth: 1 | 3 = 3, withReferenceReceipt = false): Promise<Fixture> {
  const baseline = await initialize(sandbox, true);
  expect(baseline.semantic.graphSchema).toBeUndefined();
  const modules = moduleDefinitions(depth); const fixture = { ...sandbox, modules };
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
    const qualityTest = `${current.testRoot}:TEST`;
    change.nodes.set.push(node(current.testRoot, current.testFile, "tdd", null, "root"),
      node(qualityTest, current.testFile, "tdd", current.testRoot, "test"));
    change.add.push({ src: current.test, dst: current.testRoot, rel: "details" });
    change.artifactBindings.set.push({ tdd: current.testFile, owner: current.testRoot, target: current.artifact });
    change.testCoverage.set.push({ test: qualityTest, kind: "unit", subjects: [current.testRoot], testTdds: [current.testFile], childTests: [], unitTargets: [], requiredRuns: [{ id: current.quality, testTdd: current.testFile, scenario: null }] },
      { test: current.test, kind: "module", subjects: [current.responsibility, `${current.root}:secondary`], testTdds: [current.testFile], childTests: child === undefined ? [] : [child.test], unitTargets: [],
        requiredRuns: current.runs.map((run) => ({ id: run, testTdd: current.testFile, scenario: qualityTest })) });
    const chunks = [current.testRoot, qualityTest];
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
    writeFile(fixture.project.cwd, target!, content!);
    const receipt = data(await completeGeneration({ project: fixture.project, generationToken: prepared.delivery.token, changedFiles: [target!] }), "actual generated result");
    expect(receipt.mode).toBe("result");
  }
  return fixture;
}
async function withFixture<T>(work: (fixture: Fixture) => Promise<T>, depth: 1 | 3 = 1, withReferenceReceipt = false): Promise<T> {
  if (depth !== 1 || withReferenceReceipt) {
    return withSandbox(async (sandbox) => work(await makeFixture(sandbox, depth, withReferenceReceipt)));
  }

  // A retained failure owns its original path, so a later case needs a new preparation.
  if (fixtureTemplate !== undefined && retainedEvidenceFixtures.has(fixtureTemplate.base)) {
    removeOwnedDirectory(fixtureTemplate.directory);
    fixtureTemplate = undefined;
  }
  const template = fixtureTemplate;
  return withSandbox(async (sandbox) => {
    if (template !== undefined) {
      // Generation receipts bind to the original project path. Copy both repositories and all evidence into a fresh sandbox there.
      fs.cpSync(template.directory, sandbox.project.cwd, { recursive: true, verbatimSymlinks: true });
      return work({ ...sandbox, modules: structuredClone(template.modules) });
    }

    const fixture = await makeFixture(sandbox, depth);
    if (evidenceTestTimedOut) throw new Error("The evidence fixture preparation timed out");
    // Capture the real prepared project before any scenario configures or executes acceptance.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), WORKSPACE_PREFIX + "template-"));
    try {
      fs.cpSync(fixture.project.cwd, directory, { recursive: true, verbatimSymlinks: true });
    } catch (error) {
      removeOwnedDirectory(directory);
      throw error;
    }
    fixtureTemplate = { directory, base: sandbox.base, project: { ...sandbox.project }, modules: structuredClone(fixture.modules) };
    return work(fixture);
  }, template);
}
function events(fixture: Sandbox): Event[] {
  const file = path.join(fixture.project.cwd, "run-events.jsonl");
  return fs.existsSync(file) ? readTrace<Event>(file) : [];
}
async function planInput(fixture: Fixture, behaviors: Record<string, Behavior> = {}, version = VERSION) {
  const { project } = fixture;
  const { snapshot, generation, records, configuration } = data(await Acceptance.readCurrentAcceptanceFacts({ project, version }),
    "read the graph, generation and existing acceptance at the planning point");
  expect(snapshot.graphSchema).toBeUndefined();
  expect(generation.check.passed, JSON.stringify(generation.check.issues)).toBe(true);
  const testArtifacts = new Map<Protocol.SpecFile, Protocol.ProjectPath>();
  const configuredRuns: Acceptance.TestRun[] = configuration.scope.targets.flatMap((target) => target.requiredRuns.map((run) => {
    const testTdd = run.testTdd;
    if (testTdd === undefined || testTdd.trim() === "" || !target.testTdds.includes(testTdd)) {
      throw new Error(`Historical run ${run.id} has no bound test TDD in ${target.id}`);
    }
    let artifact = testArtifacts.get(testTdd);
    if (artifact === undefined) {
      artifact = data(resolveArtifact({ snapshot, tdd: testTdd }), `resolve the graph-bound artifact for ${run.id}`).target;
      testArtifacts.set(testTdd, artifact);
    }
    const behavior = behaviors[run.id] ?? {};
    const after = run.id === "root_system_contract" ? ["root_dogfood"] : [];
    return { id: run.id, target: target.id, testTdd, scenario: run.scenario, after,
      command: managedRunnerCommand(project.cwd, artifact, run.id, behavior) };
  }));
  const sources = data(await Acceptance.readAcceptanceSources({ project, version, configuredRuns }), "real execution sources");
  return { input: { version, snapshot, affected: [], generation, existing: records.evidence, configuredRuns, sources }, records };
}
async function configure(fixture: Fixture, behaviors: Record<string, Behavior> = {}, label = "fixture acceptance"): Promise<Acceptance.Plan> {
  const { input } = await planInput(fixture, behaviors);
  return savePlan(fixture, input, label);
}
async function savePlan(fixture: Fixture, input: Parameters<typeof Acceptance.planAcceptance>[0], label = "fixture acceptance"): Promise<Acceptance.Plan> {
  const plan = data(Acceptance.planAcceptance(input), "pure real-input plan");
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
function assertNewRuns(fixture: Sandbox, before: Event[], plan: Acceptance.Plan,
  outcome: Acceptance.Outcome, previous: Acceptance.Evidence[]): Event[] {
  assertActualSuccess(outcome, plan);
  const observed = events(fixture);
  expect(observed.slice(0, before.length)).toEqual(before);
  const started = observed.slice(before.length);
  expect(started.map((entry) => entry.runId).sort()).toEqual(plan.runs.map((entry) => entry.id).sort());
  const startOrder = new Map(started.map(({ runId }, index) => [runId, index]));
  for (const { run, prerequisites } of plan.after) {
    for (const prerequisite of prerequisites) expect(startOrder.get(prerequisite)!, prerequisite).toBeLessThan(startOrder.get(run)!);
  }
  expect(new Set(observed.map((entry) => entry.nonce)).size).toBe(observed.length);
  expect(started.every((entry) => entry.pid > 0 && path.resolve(entry.cwd) === path.resolve(fixture.project.cwd))).toBe(true);
  const previousIds = new Set(previous.map((entry) => entry.id));
  for (const evidence of outcome.evidence) expect(previousIds.has(evidence.id), evidence.runId).toBe(false);
  expect(fs.existsSync(path.join(fixture.project.metaRoot, "acceptance", plan.version, "logs"))).toBe(false);
  return observed;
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
async function ledgers(fixture: Sandbox): Promise<AllLedgers> {
  const result = {} as AllLedgers;
  for (const kind of KINDS) result[kind] = data(await Registry.readRecords({ project: fixture.project, version: VERSION, kind }), `actual ${kind} ledger`);
  return result;
}
function envelopePath(fixture: Sandbox, kind: typeof KINDS[number], recordId: string, version = VERSION): string {
  return path.join(fixture.project.metaRoot, "evidence", version, kind, "records", `${digest(recordId)}.json`);
}

async function observeEvidenceReads<T>(invoke: () => Promise<T>): Promise<{ result: T; paths: Set<string> }> {
  const reads = vi.spyOn(fs.promises, "readFile");
  syncBuiltinESMExports();
  try {
    const result = await invoke();
    const paths = new Set(reads.mock.calls.flatMap(([file]) => typeof file === "string" ? [path.resolve(file)] : []));
    return { result, paths };
  } finally {
    reads.mockRestore();
    syncBuiltinESMExports();
  }
}
function protectedHistory(fixture: Sandbox, records: AllLedgers): Map<string, string> {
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
async function review(fixture: Sandbox, version = VERSION, observed?: Specs.Snapshot) {
  const snapshot = observed ?? data(await readMutationSnapshot({ project: fixture.project, version: { kind: "version", id: version } }),
    "actual review source snapshot").semantic;
  const records = data(await readInterfaceReviewRecords({ project: fixture.project, version }), "actual review records");
  const context = data(buildInterfaceReviewContext({ snapshot, existing: records.records }), "actual review source context");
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
interface StructuredExecution {
  evidence: Acceptance.Evidence;
  roundBinding: Acceptance.AcceptanceRecordReference;
  prerequisites: Acceptance.AcceptancePrerequisiteReference[];
}

function recordedExecution(ledger: AllLedgers["acceptance"], id: string): StructuredExecution {
  const record = ledger.records.find((entry) => entry.id === id);
  if (record === undefined) throw new Error(`Missing saved execution ${id}`);
  return JSON.parse(Buffer.from(record.payload).toString("utf8")) as StructuredExecution;
}

describe("quality_evidence_integration_tests", () => {
  it("initializes through the real business entry in an isolated external project and private repositories", { timeout: 60_000 }, async () => {
    let owned = "";
    await withSandbox(async (sandbox) => {
      owned = sandbox.base; const baseline = await initialize(sandbox);
      expect(baseline.semantic).toMatchObject({ profile: "spec-evolution/1", graphSchema: "ait-specgraph/2", chunks: [] });
      const relative = path.relative(ORIGINAL_ROOT, sandbox.base);
      expect(os.homedir()).toBe(sandbox.home); expect(path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)).toBe(true);
    });
    expect(fs.existsSync(owned)).toBe(false);
  });

});

describe("module_evidence_evidence_integration_tests | source equality is not business success", () => {
  it("does not turn a syntactically fresh empty source list into review, generation or acceptance success", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const empty = data(Registry.bindSources({ policyVersion: "evidence-integration-negative/1", sources: [] }), "legal empty generic manifest");
      expect(data(Registry.compareSources({ stored: empty, current: empty }), "source equality only").status).toBe("fresh");
      const before = tree(path.join(fixture.project.cwd, "project-docs"));
      const { input, records: acceptance } = await planInput(fixture);
      const actualReview = await review(fixture, VERSION, input.snapshot);
      expect(actualReview.evaluated.status.state).toBe("valid");
      expect(input.generation.receipts).toHaveLength(3);
      expect(acceptance.evidence).toEqual([]); expect(acceptance.check.passed).toBe(false); expect(events(fixture)).toEqual([]);
      const pending = data(Acceptance.planAcceptance({ ...input, sources: { ...input.sources, artifacts: [] } }), "incomplete actual-source input stays blocked");
      expect(pending.issues.some((entry) => entry.severity === "block")).toBe(true);
      expect(data(Acceptance.verifyAcceptance({ plan: pending, evidence: [], currentFingerprint: pending.fingerprint }), "empty manifest is not a passed outcome").passed).toBe(false);
      expect(tree(path.join(fixture.project.cwd, "project-docs"))).toEqual(before);
    });
  });
});

describe("module_evidence_evidence_integration_tests", () => {
  it("binds independent TEST files and runs, reuses the parent through a private child edit and regenerates it for a changed public contract", { timeout: 240_000 }, async () => {
    await withSandbox(async (sandbox) => {
      const { project } = sandbox;
      const version = { kind: "version", id: VERSION } as const;
      expect((await initialize(sandbox)).semantic.graphSchema).toBe("ait-specgraph/2");
      const initializedFiles = tree(project.cwd);
      failure(await prepareGeneration({ project, owner: IMPL_TEST, output: "file" }), "NO_ACTIVE_VERSION");
      expect(tree(project.cwd)).toEqual(initializedFiles);
      expect(data(await openVersion({ project, version: VERSION }), "open the direct TEST version").phase).toBe("empty");
      const registration = data(await Acceptance.configureAcceptance({ project, runner: {
        protocol: "ait-test-runner/1", file: ["node", "--test", "--test-reporter=tap", "{file}"], timeoutMs: 10_000,
      } }), "register the project runner before the TEST graph is defined");
      expect(registration.plan).toBeNull();

      const requirement = `${PRD_ROOT}:direct_evidence`;
      const prd = graph();
      prd.nodes.set = [node(PRD_ROOT, PRD_FILE, "prd", null, "root"), node(requirement, PRD_FILE, "prd", PRD_ROOT, "responsibility")];
      await apply(sandbox, "prd", { kind: "prd", file: PRD_FILE }, { graph: prd, decisions: [
        add(PRD_ROOT, PRD_FILE, `<!-- @id:${PRD_ROOT} -->\n## 受管证据\n验证实际文件及其独立测试依据。\n`, null),
        add(requirement, PRD_FILE, `<!-- @id:${requirement} -->\n## 运算与独立测试\n**用户故事:** 作为维护者，我希望分别验证求和与模块组合行为。\n#### 验收标准\n1. WHEN 输入合法数值 THEN 系统 SHALL 返回正确的求和值。\n`, PRD_ROOT),
      ] });
      expect(data(await confirmLayer({ project, layer: "prd" }), "confirm direct PRD").phase).toBe("prd-confirm");

      const parent = "[FSD]-evidence_fixture";
      const parentFile = `fsd/${parent}.md`;
      const parentResponsibility = `${parent}:operations`;
      const parentTest = `${parent}:TEST`;
      const parentTarget = "tests/direct-parent.test.cjs";
      const parentRun = "direct_parent";
      const parentScope = { kind: "fsd", file: parentFile, parent: PRD_ROOT } as const;
      const module = "[FSD]-evidence_fixture-operations";
      const moduleFile = `fsd/${module}.md`;
      const responsibility = `${module}:engine`;
      const moduleTest = `${module}:TEST`;
      const moduleTarget = "tests/direct-module.test.cjs";
      const unitTarget = "tests/direct-engine.test.cjs";
      const moduleRun = "direct_module";
      const unitRun = "direct_unit";
      const fileRun = (id: string) => ({ id, scenario: null, execution: { select: "file" as const } });
      const contract = "export function layer0(input: string): Promise<string>;";
      const parentContract = "export function layer2(input: string): Promise<string>;";
      const revisedParentContract = "export function layer1(input: string): Promise<string>;";
      const parentCriterion = "独立调用公开入口 layer2，验证返回状态与关闭时的错误。";
      const revisedParentCriterion = "独立调用公开入口 layer1，验证返回状态与关闭时的错误。";
      const moduleCriterion = "通过公开入口核对组合运算及关闭状态拒绝。";
      const revisedModuleCriterion = "另外通过同一公开入口验证负数求和。";
      const moduleCoverage: Specs.TestCoverage = { test: moduleTest, kind: "module", subjects: [responsibility],
        testTdds: [], childTests: [], unitTargets: [], requiredRuns: [fileRun(moduleRun)] };
      const fsdScope = { kind: "decompose", file: moduleFile, parent: parentResponsibility, childRoot: module } as const;
      const top = graph();
      top.nodes.set = [node(parent, parentFile, "fsd", null, "root"), node(parentResponsibility, parentFile, "fsd", parent, "responsibility"),
        node(parentTest, parentFile, "fsd", parent, "test")];
      top.add = [{ src: PRD_ROOT, dst: parent, rel: "derives" }];
      top.artifactBindings.set = [{ owner: parentTest, target: parentTarget }];
      const parentCoverage: Specs.TestCoverage = { test: parentTest, kind: "module", subjects: [parentResponsibility], testTdds: [], childTests: [],
        unitTargets: [], requiredRuns: [fileRun(parentRun)] };
      top.testCoverage.set = [parentCoverage];
      await apply(sandbox, "fsd", parentScope, { graph: top, decisions: [
        add(parent, parentFile, fsdChunk(parent, "产品组合验收边界", parentContract), null),
        add(parentResponsibility, parentFile, fsdChunk(parentResponsibility, "运算子模块", contract), parent),
        add(parentTest, parentFile, fsdChunk(parentTest, "TEST 端到端组合验收").replace("### 对外接口",
          `${parentCriterion}\n### 对外接口`), parentResponsibility),
      ] });
      const fsd = graph();
      fsd.nodes.set = [node(module, moduleFile, "fsd", null, "root"), node(responsibility, moduleFile, "fsd", module, "responsibility"),
        node(moduleTest, moduleFile, "fsd", module, "test")];
      fsd.add = [{ src: parentResponsibility, dst: module, rel: "decomposes" }];
      fsd.artifactBindings.set = [{ owner: moduleTest, target: moduleTarget }];
      fsd.testCoverage.set = [moduleCoverage, { ...parentCoverage, childTests: [moduleTest] }];
      await apply(sandbox, "fsd", fsdScope, { graph: fsd, decisions: [
        add(module, moduleFile, fsdChunk(module, "运算模块真实边界"), null),
        add(responsibility, moduleFile, fsdChunk(responsibility, "实现运算状态接口"), module),
        add(moduleTest, moduleFile, fsdChunk(moduleTest, "TEST 模块验收").replace("### 对外接口", `${moduleCriterion}\n### 对外接口`), responsibility),
      ] });

      const pendingReview = await review(sandbox);
      expect(pendingReview.context.targets.map(({ target_chunk }) => target_chunk).sort()).toEqual([parent, parentResponsibility].sort());
      expect(data(await confirmLayer({ project, layer: "fsd", review: reviewSubmission(pendingReview.context) }),
        "confirm the module's real reviewed interface").phase).toBe("fsd-confirm");

      const tddScope = { kind: "tdd", file: IMPL_FILE, parent: responsibility } as const;
      const tdd = graph();
      tdd.nodes.set = [node(IMPL_ROOT, IMPL_FILE, "tdd", null, "root"), node(IMPL_TEST, IMPL_FILE, "tdd", IMPL_ROOT, "test")];
      tdd.add = [{ src: responsibility, dst: IMPL_ROOT, rel: "details" }];
      tdd.artifactBindings.set = [{ owner: IMPL_ROOT, target: IMPL_ARTIFACT }, { owner: IMPL_TEST, target: unitTarget }];
      tdd.testCoverage.set = [
        { test: IMPL_TEST, kind: "unit", subjects: [IMPL_ROOT], testTdds: [], childTests: [], unitTargets: [],
          requiredRuns: [fileRun(unitRun)] },
        { ...moduleCoverage, unitTargets: [IMPL_TEST] },
      ];
      await apply(sandbox, "tdd", tddScope, { graph: tdd, decisions: [
        add(IMPL_ROOT, IMPL_FILE, `<!-- @id:${IMPL_ROOT} -->\n## 运算普通文件的完整设计\n验证两个数值后求和，非法输入抛出 TypeError。\n通过独立入口读取状态，关闭时拒绝。\n`, null),
        add(IMPL_TEST, IMPL_FILE, `<!-- @id:${IMPL_TEST} -->\n## TEST 运算文件单元判据\n### 验收判据\n1. 输入 2 与 3 时，断言 sum 返回 5。\n2. 将第一个参数替换为字符串 "2" 时，断言 sum 抛出 TypeError。\n`, IMPL_ROOT),
      ] });
      data(await reopenLayer({ project, layer: "fsd" }), "review the completed module unit coverage");
      await apply(sandbox, "fsd", parentScope, { graph: graph(), decisions: [] });
      await apply(sandbox, "fsd", fsdScope, { graph: graph(), decisions: [] });
      const refreshedReview = await review(sandbox);
      expect(data(await confirmLayer({ project, layer: "fsd", review: reviewSubmission(refreshedReview.context) }),
        "reconfirm the actual module coverage").phase).toBe("fsd-confirm");
      const beforeTddConfirmation = tree(project.cwd);
      failure(await prepareGeneration({ project, version: VERSION, owner: parentTest, output: "file" }), "TDD_NOT_CONFIRMED");
      expect(tree(project.cwd)).toEqual(beforeTddConfirmation);
      await apply(sandbox, "tdd", tddScope, { graph: graph(), decisions: [] });
      expect(data(await confirmLayer({ project, layer: "tdd" }), "confirm direct TEST design").phase).toBe("tdd-confirm");
      const confirmedReview = await review(sandbox);
      expect(confirmedReview.evaluated.status.state).toBe("valid");

      const { snapshot } = confirmedReview;
      const scopes = [parentTest, moduleTest, IMPL_TEST].map((target) => data(readTestScope({ snapshot, target }), `read TEST coverage for ${target}`));
      expect(scopes.flatMap(({ pending }) => pending)).toEqual([]);
      const targets = scopes.flatMap((scope) => scope.targets);
      expect(targets).toHaveLength(3);
      expect(targets).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: parentTest, ownerFile: parentFile, targetFile: parentTarget, kind: "module",
          subjectChunks: [parentResponsibility], childTests: [moduleTest], unitTargets: [], requiredRuns: [fileRun(parentRun)] }),
        expect.objectContaining({ id: moduleTest, ownerFile: moduleFile, targetFile: moduleTarget, kind: "module",
          subjectChunks: [responsibility], testTdds: [], unitTargets: [IMPL_TEST], requiredRuns: [fileRun(moduleRun)] }),
        expect.objectContaining({ id: IMPL_TEST, ownerFile: IMPL_FILE, targetFile: unitTarget, kind: "unit",
          subjectChunks: [IMPL_ROOT], testTdds: [], requiredRuns: [fileRun(unitRun)] }),
      ]));
      expect(snapshot.artifacts).toHaveLength(4);
      for (const [owner, target] of [[IMPL_ROOT, IMPL_ARTIFACT], [IMPL_TEST, unitTarget], [moduleTest, moduleTarget], [parentTest, parentTarget]] as const) {
        const chunk = snapshot.chunks.find(({ id }) => id === owner);
        expect(chunk?.content).toMatch(new RegExp(`^target_file: ["']?${target.replaceAll(".", "\\.")}["']?$`, "m"));
      }

      const implementationBytes = `${IMPLEMENTATION}// 被测字节 雪 🧪  \r\n`;
      const moduleFailureFile = "fail-direct-module";
      const program = (name: string, assertions: string, marker: string | null = null) => [
        "const assert = require('node:assert/strict');",
        "const { test } = require('node:test');",
        "const { appendFileSync, existsSync } = require('node:fs');",
        "const { randomUUID } = require('node:crypto');",
        "const { sum, layer0, layer1, layer2 } = require('../src/engine.cjs');",
        `test(${JSON.stringify(name)}, async () => {`,
        assertions,
        `  appendFileSync('run-events.jsonl', JSON.stringify({ runId: ${JSON.stringify(name)}, pid: process.pid, nonce: randomUUID(), cwd: process.cwd(), marker: ${JSON.stringify(marker)} }) + '\\n');`,
        ...(name === moduleRun ? [`  assert.equal(existsSync(${JSON.stringify(moduleFailureFile)}), false, 'controlled child failure');`] : []),
        "});\n",
      ].join("\n");
      const parentProgram = (entry: "layer1" | "layer2") => program(parentRun,
        `  assert.equal(await ${entry}('parent'), 'ok');\n  await assert.rejects(${entry}('state-boundary'), { code: 'PHASE_NOT_OPEN' });`, entry);
      const owners = [
        { owner: IMPL_ROOT, ownerFile: IMPL_FILE, ownerKind: "tdd-root", target: IMPL_ARTIFACT, bytes: implementationBytes },
        { owner: moduleTest, ownerFile: moduleFile, ownerKind: "fsd-test", target: moduleTarget,
          bytes: program(moduleRun, "  assert.equal(sum(sum(2, 3), -2), 3);\n  assert.equal(await layer0('input'), 'ok');\n  await assert.rejects(layer0('state-boundary'), { code: 'PHASE_NOT_OPEN' });") },
        { owner: IMPL_TEST, ownerFile: IMPL_FILE, ownerKind: "tdd-test", target: unitTarget,
          bytes: program(unitRun, "  assert.equal(sum(2, 3), 5);\n  assert.throws(() => sum('2', 3), TypeError);") },
        { owner: parentTest, ownerFile: parentFile, ownerKind: "fsd-test", target: parentTarget,
          bytes: parentProgram("layer2") },
      ] as const;
      const tddText = snapshot.documents.find(({ file }) => file === IMPL_FILE)!.content;
      const deliveryIds = new Set<string>();
      const receiptIds = new Map<string, string>();
      let initialParentToken = "";
      for (const { owner, ownerFile, ownerKind, target, bytes } of owners) {
        const identity = { owner, ownerFile, target };
        expect(data(resolveArtifact({ snapshot, owner }), `resolve ${owner}`)).toMatchObject({ ...identity, ownerKind });
        const inline = data(await prepareGeneration({ project, version: VERSION, owner }), `deliver ${owner}`);
        if (inline.mode !== "prepare" || inline.delivery.output !== "memory" || typeof inline.delivery.content !== "string") {
          throw new Error(`Expected inline memory text for ${owner}`);
        }
        expect(inline.delivery.record).toMatchObject({ ...identity, version });
        expect(inline.delivery).toMatchObject({ bytes: Buffer.byteLength(inline.delivery.content), sha256: digest(inline.delivery.content) });
        expect(inline.delivery.content).toContain(`"target_file": "${target}"`);
        expect(inline.delivery.content).toContain('"state": "absent"');
        if (owner !== IMPL_TEST) expect(inline.delivery.content).not.toContain("## Current tested artifact");

        let delivery: Pick<typeof inline.delivery, "record" | "token"> = inline.delivery;
        if (owner === IMPL_ROOT) {
          expect(inline.delivery.content).toContain(tddText);
        } else if (owner === moduleTest) {
          expect(inline.delivery.content).toContain(moduleCriterion);
          expect(inline.delivery.content).toContain(contract);
        } else if (owner === IMPL_TEST) {
          expect(inline.delivery.content).toContain(tddText);
          expect(inline.delivery.content).toContain(`"tested_file": "${IMPL_ARTIFACT}"`);
          expect(inline.delivery.content).toContain(`"sha256": "${digest(implementationBytes)}"`);
          expect(inline.delivery.content).toContain(implementationBytes);
          const refs = data(await prepareGeneration({ project, version: VERSION, owner, contentMode: "references" }), "deliver unit TEST by reference");
          if (refs.mode !== "prepare" || refs.delivery.output !== "memory" || typeof refs.delivery.content === "string") {
            throw new Error("Expected structured reference memory delivery for the unit TEST");
          }
          const material = refs.delivery.content;
          expect(material.mode).toBe("generation-content-references");
          const carrier = Buffer.from(JSON.stringify({ mode: material.mode, texts: material.texts, content_refs: material.content_refs }), "utf8");
          expect(material.texts.filter((text) => text === implementationBytes)).toHaveLength(1);
          const expanded = Buffer.concat(material.content_refs.map(({ text_index, start_byte, end_byte }) =>
            Buffer.from(material.texts[text_index]!).subarray(start_byte, end_byte)));
          expect(expanded).toEqual(Buffer.from(inline.delivery.content));
          expect(refs.delivery.record).toMatchObject({ ...identity, version, contextSha256: digest(carrier) });
          expect(refs.delivery).toMatchObject({ bytes: carrier.byteLength, sha256: digest(carrier) });
          expect(refs.delivery.sha256).not.toBe(inline.delivery.sha256);
          failure(await completeGeneration({ project, generationToken: inline.delivery.token, changedFiles: [target] }), "STALE_INPUT");
          failure(await completeGeneration({ project, generationToken: refs.delivery.token, changedFiles: [IMPL_ARTIFACT] }), "GENERATION_INVALID");
          delivery = refs.delivery;
        } else {
          expect(inline.delivery.content).toContain(parentContract);
          expect(inline.delivery.content).not.toContain(moduleCriterion);
          initialParentToken = inline.delivery.token;
        }
        writeFile(project.cwd, target, bytes);
        const completed = data(await completeGeneration({ project, generationToken: delivery.token, changedFiles: [target] }), `receipt for ${owner}`);
        expect(completed).toMatchObject({ mode: "result", receipt: { ...identity, version, deliveryId: delivery.record.id,
          artifactAction: "write", artifactSha256: digest(bytes), active: true } });
        if (completed.mode !== "result") throw new Error(`Missing receipt for ${owner}`);
        if (owner === parentTest) {
          const repeat = data(await registerGenerationReceiptForDelivery({ project, generationToken: delivery.token }),
            "register the same parent bytes against the same real token");
          expect(repeat.receipt).toEqual(completed.receipt);
        }
        deliveryIds.add(delivery.record.id);
        receiptIds.set(owner, completed.receipt.id);
      }
      expect(deliveryIds.size).toBe(owners.length);
      expect(new Set(receiptIds.values()).size).toBe(owners.length);
      const generation = data(await readGenerationRecords({ project, version }), "verify the current records for all three owners");
      expect(generation.check).toMatchObject({ passed: true, issues: [] });
      expect(generation.receipts).toHaveLength(owners.length);
      const receipt = generation.ledger.records.find(({ id }) => id === receiptIds.get(IMPL_TEST))!;
      expect(receipt.manifest.sources).toContainEqual({ kind: "artifact", id: IMPL_ARTIFACT, view: "current", projection: "raw",
        version, state: "loaded", sha256: digest(implementationBytes) });
      const changedFiles = [...new Set(owners.map(({ target }) => target))].sort();
      expect(changedFiles).toHaveLength(owners.length);
      const verified = data(await verifyGeneration({ project, version, snapshot, changedFiles }),
        "verify the separately generated product and TEST files");
      expect(verified).toMatchObject({ passed: true, issues: [] });

      const configured = data(await Acceptance.readAcceptanceConfiguration({ project }), "derive first-version commands from the TEST graph and shared runner");
      expect(configured.check).toMatchObject({ passed: true, issues: [] });
      const plan = configured.plan;
      if (plan === null) throw new Error("Missing the first-version TEST plan");
      expect(plan.runs.map(({ id, target, targetFile, command }) => [id, target, targetFile, command.args])).toEqual([
        [unitRun, IMPL_TEST, unitTarget, ["--test", "--test-reporter=tap", unitTarget]],
        [moduleRun, moduleTest, moduleTarget, ["--test", "--test-reporter=tap", moduleTarget]],
        [parentRun, parentTest, parentTarget, ["--test", "--test-reporter=tap", parentTarget]],
      ]);
      expect(plan.sources.artifacts).toEqual(owners.map(({ target, bytes }) => ({ path: target, sha256: digest(bytes) }))
        .sort((left, right) => left.path.localeCompare(right.path)));
      const prerequisiteOrder = [
        { run: unitRun, prerequisites: [] }, { run: moduleRun, prerequisites: [unitRun] }, { run: parentRun, prerequisites: [moduleRun] },
      ];
      expect(plan.after).toEqual(prerequisiteOrder);
      expect(events(sandbox)).toEqual([]);
      const request = { project, version: VERSION, accepted: true } as const;
      const control = path.join(project.cwd, moduleFailureFile);
      fs.writeFileSync(control, "fail the module's real TEST for this attempt\n");
      failure(await confirmVersion(request), "ACCEPTANCE_FAILED");
      const firstExecutions = events(sandbox);
      expect(firstExecutions.map(({ runId }) => runId)).toEqual([unitRun, moduleRun]);
      const unfinished = data(await Acceptance.readAcceptanceRecords({ project, version: VERSION }), "read the unfinished first-version round");
      expect(unfinished.check.passed).toBe(false);
      expect(unfinished.evidence).toHaveLength(plan.runs.length);
      const independent = unfinished.evidence.find(({ runId }) => runId === unitRun)!;
      const failedModule = unfinished.evidence.find(({ runId }) => runId === moduleRun)!;
      const blockedParent = unfinished.evidence.find(({ runId }) => runId === parentRun)!;
      expect(independent).toMatchObject({ target: IMPL_TEST, status: "passed", exitCode: 0 });
      expect(failedModule).toMatchObject({ target: moduleTest, status: "failed", exitCode: 1,
        startedAt: expect.any(String), finishedAt: expect.any(String) });
      expect(blockedParent).toMatchObject({ target: parentTest, status: "not-run", startedAt: null, finishedAt: null, exitCode: null,
        reason: "A required prerequisite did not pass" });
      const blockedExecution = recordedExecution(unfinished.ledger, blockedParent.id);
      expect(blockedExecution.prerequisites).toContainEqual(expect.objectContaining({ runId: moduleRun, recordId: failedModule.id }));

      fs.unlinkSync(control);
      const final = data(await confirmVersion(request), "finish the same first-version confirmation round");
      expect(final).toMatchObject({ version: VERSION, confirmed: true });
      assertActualSuccess(final.acceptance, plan);
      const executions = events(sandbox);
      expect(executions.slice(0, firstExecutions.length)).toEqual(firstExecutions);
      expect(executions.slice(firstExecutions.length).map(({ runId }) => runId)).toEqual([moduleRun, parentRun]);
      const accepted = data(await Acceptance.readAcceptanceRecords({ project, version: VERSION }), "read the separately saved direct TEST results");
      expect(accepted.check).toMatchObject({ passed: true, issues: [] });
      expect(accepted.evidence).toHaveLength(unfinished.evidence.length + 2);
      expect(accepted.evidence).toEqual(expect.arrayContaining([...unfinished.evidence, ...final.acceptance.evidence]));
      const unitEvidence = final.acceptance.evidence.find(({ runId }) => runId === unitRun)!;
      const moduleEvidence = final.acceptance.evidence.find(({ runId }) => runId === moduleRun)!;
      const parentEvidence = final.acceptance.evidence.find(({ runId }) => runId === parentRun)!;
      expect(unitEvidence).toEqual(independent);
      expect(moduleEvidence.id).not.toBe(failedModule.id);
      expect(parentEvidence.id).not.toBe(blockedParent.id);
      const wrongOwnerEvidence = final.acceptance.evidence.map((evidence) =>
        evidence.id === unitEvidence.id ? { ...evidence, target: IMPL_ROOT } : evidence);
      failure(Acceptance.verifyAcceptance({ plan, evidence: wrongOwnerEvidence, currentFingerprint: plan.fingerprint }), "SOURCE_INVALID");
      const parentExecution = recordedExecution(accepted.ledger, parentEvidence.id);
      for (const evidence of final.acceptance.evidence) {
        expect(recordedExecution(accepted.ledger, evidence.id).roundBinding).toEqual(blockedExecution.roundBinding);
      }
      expect(parentExecution.prerequisites).toContainEqual(expect.objectContaining({ runId: moduleRun, recordId: moduleEvidence.id }));
      const originalHistory = protectedHistory(sandbox, await ledgers(sandbox));

      fs.appendFileSync(path.join(project.cwd, parentTarget), "// explicit parent TEST byte drift\n");
      const current = data(await Acceptance.readCurrentAcceptanceFacts({ project, version: VERSION }), "observe exactly the changed parent TEST artifact");
      expect(current.records.evidence).toContainEqual(unitEvidence);
      expect(current.records.evidence).toContainEqual(moduleEvidence);
      expect(current.records.evidence).toContainEqual(expect.objectContaining({ id: parentEvidence.id, status: "stale" }));
      expect(current.records.check.passed).toBe(false);
      const currentPlan = current.currentPlan;
      if (currentPlan === null) throw new Error("Expected the current source-bound direct TEST plan");
      // A completed graph round cannot supply executions for a new round after a TEST artifact changes.
      expect(currentPlan.reusableEvidenceIds).toEqual([]);
      expect(currentPlan.runFingerprints).toEqual([
        { runId: unitRun, fingerprint: unitEvidence.sourceFingerprint },
        { runId: moduleRun, fingerprint: moduleEvidence.sourceFingerprint },
        { runId: parentRun, fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) },
      ]);
      expect(currentPlan.runFingerprints[2]!.fingerprint).not.toBe(parentEvidence.sourceFingerprint);
      expect((await review(sandbox, VERSION, current.snapshot)).evaluated.status.state).toBe("valid");
      const history = data(await readGenerationRecords({ project, version, mode: "historical" }), "read every original direct TEST and implementation receipt");
      for (const { owner, ownerFile, target, bytes } of owners) {
        const selected = data(await readGenerationRecords({ project, version, owner }), `current generation result for ${owner}`);
        expect(selected.check.passed).toBe(owner !== parentTest);
        if (owner === parentTest) expect(selected.check.issues).toContainEqual(expect.objectContaining({
          code: "GENERATION_ARTIFACT_CHANGED", file: parentTarget,
        }));
        expect(history.receipts.filter((receipt) => receipt.owner === owner)).toEqual([expect.objectContaining({ id: receiptIds.get(owner), owner, ownerFile,
          version, target, artifactSha256: digest(bytes) })]);
      }
      expectHistory(originalHistory);
      expect(events(sandbox)).toEqual(executions);

      const parentPath = path.join(project.cwd, parentTarget);
      const parentBytes = owners.find(({ owner }) => owner === parentTest)!.bytes;
      fs.writeFileSync(parentPath, parentBytes);
      expect(data(await mergeVersion({ project, version: VERSION, accepted: true, confirmationToken: final.confirmationToken }),
        "merge the original real TEST results").merged).toBe(true);
      const mergedFiles = tree(project.cwd);
      const mergedParent = data(await readGenerationRecords({ project, version, owner: parentTest, mode: "historical" }),
        "read the original parent TEST receipt after merge");
      expect(mergedParent.receipts).toEqual([expect.objectContaining({ id: receiptIds.get(parentTest), target: parentTarget })]);
      failure(await prepareGeneration({ project, version: VERSION, owner: parentTest, output: "file" }), "NO_ACTIVE_VERSION");
      failure(await resolveGenerationToken({ project, generationToken: initialParentToken }), "STALE_INPUT");
      expect(tree(project.cwd)).toEqual(mergedFiles);

      async function applySuccessor(
        versionId: Protocol.VersionId,
        layer: Protocol.Layer,
        scope: Parameters<typeof reviewLayer>[0]["scope"],
        edits: { id: string; previous: string; replacement: string }[] = [],
      ): Promise<void> {
        const discussion = data(await reviewLayer({ project, layer, request: REQUEST, scope }), `discuss ${scope.file}`);
        const decisions: Specs.Decision[] = [];
        if (edits.length > 0) {
          const design = data(await readMutationSnapshot({ project, version: { kind: "version", id: versionId } }),
            `read current source for ${scope.file}`).semantic;
          const document = design.documents.find(({ file }) => file === scope.file);
          for (const edit of edits) {
            const range = document?.chunks.find(({ id }) => id === edit.id);
            const current = design.chunks.find(({ id }) => id === edit.id);
            if (document === undefined || range === undefined || current === undefined || !current.content.includes(edit.previous)) {
              throw new Error(`Missing prior fixture text for ${edit.id}`);
            }
            decisions.push({ id: edit.id, action: "modify", before: { file: document.file, documentSha256: document.sha256, range },
              content: current.content.replace(edit.previous, edit.replacement), reason: "Analyze the actual revised source." });
          }
        }
        data(await applyLayerDecision({ project, layer, request: REQUEST, contextToken: discussion.contextToken,
          changes: { graph: graph(), decisions } }), `apply ${scope.file}`);
      }

      async function readSuccessorPlan(versionId: Protocol.VersionId): Promise<Acceptance.Plan> {
        const configured = data(await Acceptance.readAcceptanceConfiguration({ project }), "derive the successor plan with the same shared runner");
        if (!configured.check.passed || configured.plan === null) throw new Error(JSON.stringify(configured.check.issues));
        expect(configured.plan.version).toBe(versionId);
        expect(configured.plan.after).toEqual(prerequisiteOrder);
        return configured.plan;
      }

      async function writeSuccessorTest(versionId: Protocol.VersionId, owner: string, ownerFile: string, target: string,
        design: { required: string[]; excluded?: string[] }, bytes: string) {
        const version = { kind: "version", id: versionId } as const;
        const prepared = data(await prepareGeneration({ project, version: versionId, owner }), `prepare current ${owner}`);
        if (prepared.mode !== "prepare" || prepared.delivery.output !== "memory" || typeof prepared.delivery.content !== "string") {
          throw new Error(`Expected a new complete memory delivery for ${owner}`);
        }
        const observed = data(await inspectArtifact({ project, target }), `observe the original ${target}`);
        if (observed.state !== "loaded") throw new Error(`Expected a loaded original ${target}`);
        expect(prepared.delivery.record).toMatchObject({ owner, ownerFile, target, version, beforeArtifactSha256: observed.sha256 });
        expect(prepared.delivery.content).toContain(observed.content);
        for (const clause of design.required) expect(prepared.delivery.content).toContain(clause);
        for (const clause of design.excluded ?? []) expect(prepared.delivery.content).not.toContain(clause);
        expect(data(await resolveGenerationToken({ project, generationToken: prepared.delivery.token }), "verify the real successor delivery token"))
          .toMatchObject({ owner, ownerFile, target, version, deliveryId: prepared.delivery.record.id });
        writeFile(project.cwd, target, bytes);
        const result = data(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: [target] }),
          `record new bytes for ${owner}`);
        if (result.mode !== "result") throw new Error(`Missing current receipt for ${owner}`);
        const records = data(await readGenerationRecords({ project, version, owner }), "observe the current owner's matching receipt");
        expect(records.check).toMatchObject({ passed: true, issues: [] });
        expect(records.receipts).toContainEqual(expect.objectContaining({ id: result.receipt.id, owner, ownerFile, target,
          active: true, deliveryId: prepared.delivery.record.id, artifactSha256: digest(bytes) }));
        expect(data(await inspectArtifact({ project, target }), "inspect the current test artifact")).toMatchObject({ state: "loaded", sha256: digest(bytes) });
        return { receiptId: result.receipt.id, records };
      }

      const nextVersion = { kind: "version", id: NEXT_VERSION } as const;
      const prdScope = { kind: "prd", file: PRD_FILE } as const;
      data(await openVersion({ project, version: NEXT_VERSION }), "open successor for a change confined to the child TEST");
      await applySuccessor(NEXT_VERSION, "prd", prdScope);
      data(await confirmLayer({ project, layer: "prd" }), "confirm unchanged PRD");
      await applySuccessor(NEXT_VERSION, "fsd", parentScope);
      await applySuccessor(NEXT_VERSION, "fsd", fsdScope, [{ id: moduleTest, previous: moduleCriterion,
        replacement: moduleCriterion + "\n" + revisedModuleCriterion }]);
      const childReview = await review(sandbox, NEXT_VERSION);
      data(await confirmLayer({ project, layer: "fsd", review: reviewSubmission(childReview.context) }), "confirm the real child TEST edit");
      await applySuccessor(NEXT_VERSION, "tdd", tddScope);
      data(await confirmLayer({ project, layer: "tdd" }), "confirm successor implementation and unit design");

      const reusedParent = data(await readGenerationRecords({ project, version: nextVersion, owner: parentTest }), "check real parent TEST reuse");
      expect(reusedParent.check).toMatchObject({ passed: true, issues: [] });
      expect(reusedParent.deliveries).toEqual([]);
      expect(reusedParent.receipts).toEqual([]);
      const originalParentManifest = mergedParent.ledger.records.find(({ id }) => id === receiptIds.get(parentTest))!.manifest;
      expect(reusedParent.reuses).toEqual([expect.objectContaining({ owner: parentTest, ownerFile: parentFile, target: parentTarget,
        active: true, artifactSha256: digest(parentBytes), source: expect.objectContaining({ version: VERSION, owner: parentTest,
          ownerFile: parentFile, target: parentTarget, artifactFingerprint: digest(parentBytes), designFingerprint: originalParentManifest.fingerprint }) })]);
      expect(fs.readFileSync(parentPath, "utf8")).toBe(parentBytes);
      expect(events(sandbox)).toEqual(executions);
      const childBytes = program(moduleRun, "  assert.equal(sum(-4, -3), -7);\n  assert.equal(await layer0('input'), 'ok');\n  await assert.rejects(layer0('state-boundary'), { code: 'PHASE_NOT_OPEN' });",
        "child negative sums");
      await writeSuccessorTest(NEXT_VERSION, moduleTest, moduleFile, moduleTarget,
        { required: [moduleCriterion, revisedModuleCriterion] }, childBytes);
      const childPlan = await readSuccessorPlan(NEXT_VERSION);
      const unrun = data(await Acceptance.readAcceptanceRecords({ project, version: NEXT_VERSION }), "no successor execution supplied by parent reuse");
      expect(unrun.evidence).toEqual([]);
      expect(unrun.check.passed).toBe(false);
      const childRequest = { project, version: NEXT_VERSION, accepted: true } as const;
      const childFinal = data(await confirmVersion(childRequest), "run the successor's own unit, child and parent TESTs");
      const childExecutions = assertNewRuns(sandbox, executions, childPlan, childFinal.acceptance, accepted.evidence);
      expect(childExecutions.slice(executions.length).map(({ runId, marker }) => [runId, marker]))
        .toEqual([[unitRun, null], [moduleRun, "child negative sums"], [parentRun, "layer2"]]);
      const passedParent = childFinal.acceptance.evidence.find(({ runId }) => runId === parentRun)!;
      const completedChildRound = data(await Acceptance.readAcceptanceRecords({ project, version: NEXT_VERSION }), "read the successor's own parent TEST evidence");
      expect(completedChildRound.check.passed).toBe(true);
      expect(completedChildRound.evidence).toContainEqual(passedParent);
      const successorParentExecution = recordedExecution(completedChildRound.ledger, passedParent.id);
      expect(successorParentExecution.roundBinding.recordId).not.toBe(parentExecution.roundBinding.recordId);
      expect(data(await mergeVersion({ ...childRequest, confirmationToken: childFinal.confirmationToken }), "merge independently run successor TESTs").merged).toBe(true);
      const mergedExecutions = [
        { version: VERSION, expected: final.acceptance.evidence },
        { version: NEXT_VERSION, expected: childFinal.acceptance.evidence },
      ];
      for (const { version: archivedVersion, expected } of mergedExecutions) {
        const history = data(await Acceptance.readAcceptanceView({ project, version: archivedVersion, mode: "historical" }),
          "read each version's own confirmed executions");
        expect(history.check.passed).toBe(true);
        expect(history.evidence).toEqual(expected);
      }
      expect(events(sandbox)).toEqual(childExecutions);

      const contractVersion = "v1.2";
      data(await openVersion({ project, version: contractVersion }), "open the public contract change");
      await applySuccessor(contractVersion, "prd", prdScope, [{ id: PRD_ROOT, previous: "验证实际文件及其独立测试依据。",
        replacement: "公开组合入口从 layer2 切换为 layer1。仍须独立验证文件和模块。" }]);
      data(await confirmLayer({ project, layer: "prd" }), "confirm the changed public entry requirement");
      await applySuccessor(contractVersion, "fsd", parentScope, [
        { id: parent, previous: parentContract, replacement: revisedParentContract },
        { id: parentTest, previous: parentCriterion, replacement: revisedParentCriterion },
      ]);
      await applySuccessor(contractVersion, "fsd", fsdScope);
      const publicReview = await review(sandbox, contractVersion);
      data(await confirmLayer({ project, layer: "fsd", review: reviewSubmission(publicReview.context) }), "confirm the changed parent public interface");
      await applySuccessor(contractVersion, "tdd", tddScope);
      data(await confirmLayer({ project, layer: "tdd" }), "confirm current test design before new parent generation");

      const changedVersion = { kind: "version", id: contractVersion } as const;
      const parentBeforeGeneration = data(await readGenerationRecords({ project, version: changedVersion, owner: parentTest }),
        "check whether the previous parent TEST remains valid after the public contract changes");
      expect(parentBeforeGeneration.reuses.filter(({ active }) => active)).toEqual([]);
      const revisedParentBytes = parentProgram("layer1");
      const { receiptId: newParentReceipt, records: refreshedParent } = await writeSuccessorTest(contractVersion, parentTest, parentFile, parentTarget, {
        required: [revisedParentContract, revisedParentCriterion],
        excluded: [parentContract, revisedModuleCriterion, implementationBytes],
      }, revisedParentBytes);
      expect(newParentReceipt).not.toBe(receiptIds.get(parentTest));
      const parentManifest = refreshedParent.ledger.records.find(({ id }) => id === newParentReceipt)?.manifest;
      for (const id of [parent, parentTest]) expect(parentManifest?.sources).toContainEqual(expect.objectContaining({
        kind: "chunk", id, view: "current", projection: "content", version: changedVersion, state: "loaded",
      }));
      expect(parentManifest?.sources.some(({ id }) => id === moduleTest)).toBe(false);
      expect(fs.readFileSync(path.join(project.cwd, moduleTarget), "utf8")).toBe(childBytes);
      expect(fs.readFileSync(parentPath, "utf8")).toBe(revisedParentBytes);
      const contractPlan = await readSuccessorPlan(contractVersion);
      const contractFinal = data(await confirmVersion({ project, version: contractVersion, accepted: true }), "run the current public parent contract");
      const contractExecutions = assertNewRuns(sandbox, childExecutions, contractPlan, contractFinal.acceptance,
        [...final.acceptance.evidence, ...childFinal.acceptance.evidence]);
      expect(contractExecutions.at(-1)).toMatchObject({ runId: parentRun, marker: "layer1" });
      const contractResults = data(await Acceptance.readAcceptanceRecords({ project, version: contractVersion }), "read the current public contract execution");
      const contractResult = contractFinal.acceptance.evidence.find(({ runId }) => runId === parentRun)!;
      expect(contractResults.check).toMatchObject({ passed: true, issues: [] });
      expect(contractResult.sourceFingerprint).not.toBe(passedParent.sourceFingerprint);
      expect(contractResults.evidence).toContainEqual(contractResult);
      expect(recordedExecution(contractResults.ledger, contractResult.id).roundBinding.recordId)
        .not.toBe(successorParentExecution.roundBinding.recordId);
      expect(data(await readGenerationRecords({ project, version, owner: parentTest, mode: "historical" }), "read the unchanged historical parent receipt"))
        .toEqual(mergedParent);
    });
  });
  it("keeps genuine artifact and review reuse separate from two independent full confirmations", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const { input } = await planInput(fixture);
      const approved = await review(fixture, VERSION, input.snapshot);
      expect(approved.evaluated.status.state).toBe("valid");
      const reviewRecord = approved.records.records[0];
      if (reviewRecord === undefined) throw new Error("Expected an actual saved interface review");
      expect(approved.evaluated.status.valid_targets).toContain(reviewRecord.target_chunk);
      const generated = input.generation;
      expect(generated.receipts.map((entry) => entry.target).sort()).toEqual([IMPL_ARTIFACT, SECONDARY_ARTIFACT, fixture.modules[0]!.artifact].sort());
      const plan = await savePlan(fixture, input);
      const [rootModule] = fixture.modules;
      const graphScope = data(readTestScope({ snapshot: approved.snapshot, target: rootModule!.test }), "resolve the module TEST coverage from the active graph");
      const rootTarget = graphScope.targets.find((entry) => entry.id === rootModule!.test);
      expect(rootTarget).toMatchObject({ ownerFile: rootModule!.file, testTdds: [rootModule!.testFile],
        unitTargets: expect.arrayContaining([IMPL_TEST, SECONDARY_TEST]) });
      expect(data(resolveArtifact({ snapshot: approved.snapshot, tdd: rootModule!.testFile }), "resolve the shared TEST artifact owner"))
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
      const beforeRead = tree(path.join(fixture.project.cwd, "project-docs"));
      const records = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "real layered acceptance records");
      expect(records.check.passed).toBe(true); expect(records.evidence).toHaveLength(5);
      expect(records.evidence).toEqual(expect.arrayContaining(outcome.evidence));
      expect(tree(path.join(fixture.project.cwd, "project-docs"))).toEqual(beforeRead);
      const beforeConfirm = events(fixture);
      const firstConfirmation = data(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "first actual version confirmation");
      expect(firstConfirmation).toMatchObject({ version: VERSION, confirmed: true });
      const firstVersionEvents = assertNewRuns(fixture, beforeConfirm, plan, firstConfirmation.acceptance, outcome.evidence);
      const confirmedRoot = firstConfirmation.acceptance.evidence.find(({ runId }) => runId === "root_dogfood")!;
      const confirmedEnvelope = envelopePath(fixture, "acceptance", confirmedRoot.id);
      const originalBytes = fs.readFileSync(confirmedEnvelope);
      const firstMerge = data(await mergeVersion({ project: fixture.project, version: VERSION, accepted: true,
        confirmationToken: firstConfirmation.confirmationToken }), "merge the first actual confirmation");
      expect(firstMerge.merged).toBe(true);
      expect(events(fixture)).toEqual(firstVersionEvents);

      const historyInput = { project: fixture.project, version: VERSION, mode: "historical" } as const;
      expect(fs.readFileSync(confirmedEnvelope)).toEqual(originalBytes);
      try {
        fs.appendFileSync(confirmedEnvelope, "damaged original result\n");
        failure(await Acceptance.readAcceptanceView(historyInput), "SOURCE_INVALID");
      } finally {
        fs.writeFileSync(confirmedEnvelope, originalBytes);
      }
      const restoredHistory = data(await Acceptance.readAcceptanceView(historyInput), "read the restored local result before the second merge");
      expect(restoredHistory.check.passed).toBe(true);
      expect(restoredHistory.evidence).toContainEqual(confirmedRoot);

      const artifactBytes = new Map(generated.receipts.map((receipt) => [receipt.target, fs.readFileSync(path.join(fixture.project.cwd, receipt.target))]));
      await advanceUnchangedVersion(fixture);
      const { input: nextInput } = await planInput(fixture, {}, NEXT_VERSION);
      const inheritedReview = await review(fixture, NEXT_VERSION, nextInput.snapshot);
      expect(inheritedReview.evaluated.status.state).toBe("valid");
      expect(inheritedReview.records.records).toContainEqual(expect.objectContaining({
        target_chunk: reviewRecord.target_chunk, record_fingerprint: reviewRecord.record_fingerprint,
      }));
      const reused = nextInput.generation;
      expect(reused.deliveries).toEqual([]);
      expect(reused.receipts).toEqual([]);
      expect(reused.reuses.filter((entry) => entry.active).map((entry) => entry.target).sort()).toEqual([...artifactBytes.keys()].sort());
      for (const reuse of reused.reuses) {
        const bytes = artifactBytes.get(reuse.target)!;
        expect(fs.readFileSync(path.join(fixture.project.cwd, reuse.target))).toEqual(bytes);
        expect(reuse).toMatchObject({ version: NEXT_VERSION, beforeSha256: digest(bytes), artifactSha256: digest(bytes),
          source: { version: VERSION, tdd: reuse.tdd, target: reuse.target, artifactFingerprint: digest(bytes) } });
      }
      const nextPlan = await savePlan(fixture, nextInput);
      expect(nextPlan.runs.map((entry) => entry.id)).toEqual(plan.runs.map((entry) => entry.id));
      const beforeNext = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: NEXT_VERSION }), "no new-version TEST results before confirmation");
      expect(beforeNext.evidence).toEqual([]);
      expect(beforeNext.check.passed).toBe(false);
      expect(events(fixture)).toEqual(firstVersionEvents);
      const secondConfirmation = data(await confirmVersion({ project: fixture.project, version: NEXT_VERSION, accepted: true }), "confirm reused artifacts with new TEST processes");
      expect(secondConfirmation).toMatchObject({ version: NEXT_VERSION, confirmed: true });
      const secondVersionEvents = assertNewRuns(fixture, firstVersionEvents, nextPlan, secondConfirmation.acceptance,
        [...outcome.evidence, ...firstConfirmation.acceptance.evidence]);
      expect(data(await mergeVersion({ project: fixture.project, version: NEXT_VERSION, accepted: true,
        confirmationToken: secondConfirmation.confirmationToken }), "merge the second actual confirmation").merged).toBe(true);
      expect(events(fixture)).toEqual(secondVersionEvents);
      expect(data(await readVersionSnapshot({ project: fixture.project, version: NEXT_VERSION }), "read actual merged successor").phase).toBe("merged");
      const firstEvidenceDir = path.join(fixture.project.metaRoot, "evidence", VERSION);
      expect(fs.existsSync(firstEvidenceDir)).toBe(false);
      expect(fs.existsSync(path.join(fixture.project.metaRoot, "acceptance", VERSION, "logs"))).toBe(false);
      const history = data(await Acceptance.readAcceptanceView(historyInput), "read confirmed first-version evidence without its logs");
      expect(history.check.passed).toBe(true);
      expect(history.evidence).toContainEqual(confirmedRoot);
      expect(fs.existsSync(firstEvidenceDir)).toBe(false);

      const docs = path.dirname(fixture.project.docsRoot);
      const committedEnvelope = path.relative(docs, confirmedEnvelope).replace(/\\/g, "/");
      const { docsCommit } = firstMerge.binding;
      if (docsCommit === null) throw new Error("Expected the first merge to bind its documentation commit");
      expect(gitBuffer(docs, ["show", docsCommit + ":" + committedEnvelope])).toEqual(originalBytes);

      const reference = firstEvidenceDir + ".ref.json";
      const referenceBytes = fs.readFileSync(reference);
      try {
        fs.appendFileSync(reference, "damaged historical evidence reference\n");
        failure(await Acceptance.readAcceptanceView(historyInput), "SOURCE_INVALID");
      } finally {
        fs.writeFileSync(reference, referenceBytes);
      }
      expect(fs.existsSync(firstEvidenceDir)).toBe(false);
      expect(events(fixture)).toEqual(secondVersionEvents);
    }, 1, true);
  });

  it("keeps review and generation valid when the latest real test fails with unchanged fresh sources", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture, { root_dogfood: { mode: "controlled" } });
      const first = await run(fixture, plan); assertActualSuccess(first, plan);
      const passedId = first.evidence.find((entry) => entry.runId === "root_dogfood")!.id;
      const passedPath = envelopePath(fixture, "acceptance", passedId);
      const history = new Map([[passedPath, digest(fs.readFileSync(passedPath))]]);
      fs.writeFileSync(path.join(fixture.project.cwd, "fail-root_dogfood"), "actual failure selected without changing managed source\n");
      const failed = await run(fixture, plan); expect(failed.ran).toBe(true); expect(failed.passed).toBe(false); expect(failed.exitCode).toBe(19);
      const { snapshot, generation, records, currentPlan } = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }),
        "read the current sources, generation matches and acceptance result");
      expect((await review(fixture, VERSION, snapshot)).evaluated.status.state).toBe("valid");
      expect(generation.check.passed).toBe(true);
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
      const stored = record.manifest.sources.find(({ id }) => id === `acceptance-run:${latest.runId}`);
      const current = currentPlan?.runFingerprints.find(({ runId }) => runId === latest.runId);
      if (currentPlan === null || stored === undefined || current === undefined) {
        throw new Error("Expected the saved and current sources for the failed run");
      }
      const { policyVersion } = record.manifest;
      const savedSource = data(Registry.bindSources({ policyVersion, sources: [stored] }), "bind the failed run's recorded source");
      const liveSource = data(Registry.bindSources({ policyVersion, sources: [{ ...stored, sha256: current.fingerprint }] }),
        "bind the current run source");
      expect(data(Registry.compareSources({ stored: savedSource, current: liveSource }), "compare saved and current sources").status).toBe("fresh");
      expect(currentPlan.fingerprint).toBe(plan.fingerprint);
      expect(currentPlan.reusableEvidenceIds).not.toContain(passedId);
      expectHistory(history);
      const confirmationRequest = { project: fixture.project, version: VERSION, accepted: true as const };
      const control = path.join(fixture.project.cwd, "fail-root_dogfood");
      fs.mkdirSync(path.join(fixture.project.cwd, ".empty-test-report"));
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
      const unfinishedRound = recordedExecution(unfinished.ledger, blocked.id).roundBinding.recordId;
      const standaloneRound = recordedExecution(unfinished.ledger, latest.id).roundBinding.recordId;
      expect(unfinishedRound).not.toBe(standaloneRound);
      const blockedPath = envelopePath(fixture, "acceptance", blocked.id);
      history.set(blockedPath, digest(fs.readFileSync(blockedPath)));

      fs.unlinkSync(control);
      const retry = await observeEvidenceReads(() => confirmVersion(confirmationRequest));
      const selected = data(retry.result, "finish the same confirmation after repairing TEST behavior");
      expect(retry.paths.has(blockedPath)).toBe(true);
      expect(retry.paths.has(envelopePath(fixture, "acceptance", latest.id))).toBe(false);
      expect(selected).toMatchObject({ version: VERSION, confirmed: true });
      assertActualSuccess(selected.acceptance, plan);
      const afterRetry = events(fixture);
      expect(afterRetry.slice(0, startedByConfirmation.length)).toEqual(startedByConfirmation);
      expect(afterRetry.slice(startedByConfirmation.length).map((entry) => entry.runId)).toEqual(["root_dogfood", "root_system_contract"]);
      expect(new Set(afterRetry.map((entry) => entry.nonce)).size).toBe(afterRetry.length);
      const completed = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "read the completed confirmation round");
      expect(completed.check.passed).toBe(true);
      expect(completed.evidence).toHaveLength(unfinished.evidence.length + 2);
      expect(completed.evidence).toContainEqual(blocked);
      for (const entry of selected.acceptance.evidence) {
        const preceding = attempt.find((item) => item.runId === entry.runId)!;
        expect(completed.evidence.find((item) => item.id === entry.id)).toEqual(entry);
        expect(independentIds.has(entry.id)).toBe(false);
        if (preceding.status === "passed") expect(entry).toEqual(preceding);
        else expect(attempt.map((item) => item.id)).not.toContain(entry.id);
      }
      const completedDependent = selected.acceptance.evidence.find(({ runId }) => runId === blocked.runId)!;
      expect(recordedExecution(completed.ledger, completedDependent.id).roundBinding.recordId).toBe(unfinishedRound);
      expectHistory(history);
      expect((await review(fixture)).evaluated.status.state).toBe("valid");
      expect(data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: VERSION } }), "full confirmation leaves matching generation independent").check.passed).toBe(true);
    });
  });

  it("detects an actual primary artifact change while preserving unrelated secondary fingerprints and immutable history", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const first = await run(fixture, plan); assertActualSuccess(first, plan);
      const prior = await ledgers(fixture); const original = protectedHistory(fixture, prior);
      const primaryId = first.evidence.find((entry) => entry.runId === "unit_engine")!.id, secondaryId = first.evidence.find((entry) => entry.runId === "unit_secondary")!.id;
      fs.appendFileSync(path.join(fixture.project.cwd, IMPL_ARTIFACT), "// explicit source drift for this negative case\n");
      const beforeRead = tree(path.join(fixture.project.cwd, "project-docs"));
      const facts = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }), "current per-run byte validity");
      expect(facts.generation.check.passed).toBe(false);
      expect(facts.generation.check.issues.some((entry) => entry.file === IMPL_ARTIFACT)).toBe(true);
      expect((await review(fixture, VERSION, facts.snapshot)).evaluated.status.state).toBe("valid");
      const { records } = facts;
      const primaryExecution = first.evidence.find((entry) => entry.id === primaryId)!;
      expect(recordedExecution(records.ledger, primaryExecution.id).evidence.status).toBe("passed");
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

  it("keeps review and generation valid across acceptance description and command changes", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture);
      const first = await run(fixture, plan);
      const firstEvents = assertNewRuns(fixture, [], plan, first, []);
      const previous = first.evidence.find(({ runId }) => runId === "unit_engine")!;
      const previousPath = envelopePath(fixture, "acceptance", previous.id);
      const previousBytes = fs.readFileSync(previousPath);

      const description = "new human-readable acceptance description";
      const changed = data(await Acceptance.configureAcceptance({ project: fixture.project, command: description }), "update the local default description");
      expect(changed.plan).toBeNull();
      const replan = await configure(fixture, {}, description);
      const history = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "read the original execution after changing the description");
      expect(history.check.passed).toBe(true);
      expect(history.evidence).toContainEqual(previous);
      expect(events(fixture)).toEqual(firstEvents);

      const confirmation = data(await confirmVersion({ project: fixture.project, version: VERSION, accepted: true }), "confirm the updated plan with new executions");
      expect(confirmation).toMatchObject({ version: VERSION, confirmed: true });
      const confirmedEvents = assertNewRuns(fixture, firstEvents, replan, confirmation.acceptance, first.evidence);
      const primary = confirmation.acceptance.evidence.find(({ runId }) => runId === "unit_engine")!;
      const secondary = confirmation.acceptance.evidence.find(({ runId }) => runId === "unit_secondary")!;

      await configure(fixture, { unit_engine: { mode: "exit", exitCode: 23 } }, description);
      const facts = data(await Acceptance.readCurrentAcceptanceFacts({ project: fixture.project, version: VERSION }),
        "observe the actual command change and independent generation match");
      expect(facts.records.check.passed).toBe(false);
      expect(facts.records.evidence).toContainEqual(expect.objectContaining({ id: primary.id, status: "stale" }));
      expect(facts.records.evidence).toContainEqual(secondary);
      expect(facts.generation.check.passed).toBe(true);
      expect((await review(fixture, VERSION, facts.snapshot)).evaluated.status.state).toBe("valid");
      expect(fs.readFileSync(previousPath)).toEqual(previousBytes);
      expect(events(fixture)).toEqual(confirmedEvents);
    });
  });

  it("reopens through the real lifecycle and invalidates affected review, generation and acceptance in all three ledgers", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const first = await run(fixture, plan); assertActualSuccess(first, plan);
      const prior = await ledgers(fixture); const original = protectedHistory(fixture, prior);
      expect(prior.review.activeIds.length).toBeGreaterThan(0); expect(prior.generation.activeIds.length).toBeGreaterThan(0); expect(prior.acceptance.activeIds).toHaveLength(6);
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

  it("rejects damaged or withdrawn acceptance evidence while review and generation remain valid", { timeout: 180_000 }, async () => {
    await withFixture(async (fixture) => {
      const plan = await configure(fixture); const first = await run(fixture, plan); assertActualSuccess(first, plan);
      const saved = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "read the actual acceptance round");
      const result = first.evidence.find(({ runId }) => runId === "root_system_contract")!;
      const sharedBindingId = recordedExecution(saved.ledger, result.id).roundBinding.recordId;
      const source = envelopePath(fixture, "acceptance", sharedBindingId);
      const resultPath = envelopePath(fixture, "acceptance", result.id);
      const originalResult = fs.readFileSync(resultPath);
      const bytes = fs.readFileSync(source);
      fs.appendFileSync(source, "damaged acceptance binding\n");
      const corruptState = tree(path.join(fixture.project.cwd, "project-docs"));
      failure(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "SOURCE_INVALID");
      expect((await review(fixture)).evaluated.status.state).toBe("valid");
      expect(data(await readGenerationRecords({ project: fixture.project, version: { kind: "version", id: VERSION } }), "other green domain cannot hide corrupt acceptance").check.passed).toBe(true);
      expect(tree(path.join(fixture.project.cwd, "project-docs"))).toEqual(corruptState);
      fs.writeFileSync(source, bytes);
      expect(data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }), "restored original negative-fixture bytes").check.passed).toBe(true);
      const writes = data(Registry.proposeInvalidation({ project: fixture.project, records: saved.ledger,
        ids: [sharedBindingId], reason: "The current round binding is withdrawn", invalidationId: id("withdraw-round-binding"),
      }), "withdraw the required current round binding through the registry");
      data(await Foundation.commitWriteSet({ writeSet: writes }), "apply the binding invalidation");
      const withdrawn = data(await Acceptance.readAcceptanceRecords({ project: fixture.project, version: VERSION }),
        "execution results with their current round binding withdrawn");
      expect(withdrawn.check.passed).toBe(false);
      expect(withdrawn.ledger.activeIds).not.toContain(sharedBindingId);
      expect(withdrawn.ledger.records).toContainEqual(saved.ledger.records.find(({ id }) => id === result.id));
      expect(fs.readFileSync(resultPath)).toEqual(originalResult);
      expect(fs.readFileSync(source)).toEqual(bytes);
    });
  });

});

