import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createCoreApi, dispatch } from "../src/index.js";
import { executeOperation } from "../src/api/operations.js";
import type * as T from "../src/index.js";
import type { LayerWorkingState } from "../src/versioning/version-manager.js";

const owned = new Set<string>(), version = "v1.0", prd = "[PRD]-consumer", file = "prd/[PRD]-consumer.md";
const request = "Maintain and evolve one coherent product requirement";
const failureRequest = "Explain what happens when the requested output is unavailable.\nKeep the existing behavior for a successful request.";
const retainedDispatchFixtures = new Set<string>();
let dispatchTestTimedOut = false;
beforeEach(() => {
  if (dispatchTestTimedOut) throw new Error("Prior dispatch timeout preserved an in-flight original fixture; no later test may replace it");
});
function directory(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ait-api-dispatch-")); owned.add(root); return root;
}
afterEach((context) => {
  const timedOut = context.task.result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (timedOut || context.task.result?.state === "fail") {
    if (timedOut) dispatchTestTimedOut = true;
    const diagnostic = directory();
    for (const root of owned) retainedDispatchFixtures.add(root);
    fs.writeFileSync(path.join(diagnostic, "retained-test-result.json"), JSON.stringify({
      test: context.task.name, timedOut, roots: [...owned],
      errors: context.task.result?.errors?.map((error) => error.message) ?? [], retained: true,
    }, null, 2) + "\n");
    console.error(JSON.stringify({ dispatchTest: context.task.name, timedOut, diagnostic, retainedRoots: [...owned] }));
  }
  if (dispatchTestTimedOut) return;
  for (const root of owned) {
    if (retainedDispatchFixtures.has(root)) continue;
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !["ait-api-dispatch-", "ait-adh-"].some((prefix) => path.basename(root).startsWith(prefix))) throw new Error("Unsafe dispatch fixture cleanup");
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  owned.clear();
});
function bytes(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error("Unexpected link in dispatch fixture");
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) result[path.relative(root, absolute).replaceAll("\\", "/")] = createHash("sha256").update(fs.readFileSync(absolute)).digest("hex");
    }
  };
  visit(root); return result;
}
const emptyGraph = (): T.GraphChanges => ({ nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
  tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } });
async function initialized(): Promise<string> {
  const root = directory();
  const result = await executeOperation(root, "project.init", { name: "consumer" });
  expect(result).toMatchObject({ project_model: "spec-evolution/1", specification_state: "empty" });
  return root;
}
async function active(): Promise<string> {
  const root = await initialized();
  await executeOperation(root, "version.create", { version }); return root;
}
async function analyze(root: string): Promise<T.EvolutionDiscussionResult> {
  const result = await executeOperation(root, "prd.create", { id: prd, evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: request } });
  expect(result).toMatchObject({ mode: "discussion-context", evolution: { protocol: "spec-evolution/1", original_request: request } });
  return result as T.EvolutionDiscussionResult;
}
async function firstPrd(root: string, userRequest = request): Promise<void> {
  const api = publicClient(root);
  const context = publicDiscussion(publicData(await api.prd.create({ id: prd,
    evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest },
  }), "first PRD discussion"));
  const graph = emptyGraph();
  graph.nodes.set = [{ id: prd, file, layer: "prd", containing_chunk: null, role: "root" },
    { id: prd + ":manage", file, layer: "prd", containing_chunk: prd, role: "responsibility" }];
  const decisions: T.Decision[] = [
    { id: prd, action: "add", reason: "Establish product scope", placement: { file, after_chunk: null },
      content: "<!-- @id:" + prd + " -->\n## Product requirements\nManage coherent, traceable project requirements.\n" },
    { id: prd + ":manage", action: "add", reason: "State the user-visible requirement", placement: { file, after_chunk: prd },
      content: "<!-- @id:" + prd + ":manage -->\n### Requirement management\n**用户故事:** 作为开发者，我希望维护完整需求，以便持续演进。\n\n#### 验收标准\n1. WHEN 用户提出修改 THEN 系统 SHALL 保留既有需求身份并提供变更分析。\n" },
  ];
  const written = publicWritten(publicData(await api.prd.create({ id: prd, contextToken: context.context_token,
    evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest, decisions, graph },
  }), "first PRD apply"));
  expect(written.evolution.decisions).toEqual([{ id: prd, action: "add" }, { id: prd + ":manage", action: "add" }]);
}

/** Each client is bound through the actual public constructor, with no domain result mock. */
function publicClient(root: string): T.CoreApi {
  const previous = process.cwd(); process.chdir(root);
  try { return createCoreApi(); } finally { process.chdir(previous); }
}
function publicData<Value extends object>(result: T.ApiResult<Value>, label: string): Value {
  if (!result.ok) throw new Error(label + ": " + JSON.stringify(result));
  return result.data;
}
function publicDiscussion(result: T.DocumentResult): T.EvolutionDiscussionResult {
  if (result.mode !== "discussion-context" || result.evolution === undefined) throw new Error("Expected the complete public evolution discussion");
  return result as T.EvolutionDiscussionResult;
}
function completePrd(discussion: T.EvolutionDiscussionResult, prdFile: string, expected: string, ids: string[]) {
  const documents = discussion.evolution.sources.filter((source) =>
    source.view === "current" && source.file === prdFile && source.projection === "document");
  expect(documents).toHaveLength(1);
  const document = documents[0]!;
  const hash = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
  expect(document.content).toBe(expected);
  expect(document.hash).toBe(hash(expected));
  const starts = ids.map((id) => expected.indexOf(`<!-- @id:${id} -->`));
  const chunks = new Map(ids.map((id, index) => {
    const start = starts[index]!, end = starts[index + 1] ?? expected.length;
    expect(start, `Missing or out-of-order fixture chunk ${id}`).toBeGreaterThanOrEqual(0);
    expect(end, `Empty or out-of-order fixture chunk ${id}`).toBeGreaterThan(start);
    return [id, expected.slice(start, end)] as const;
  }));
  expect(document.covered_chunks.map(({ id, file, hash }) => ({ id, file, hash }))).toEqual(
    expect.arrayContaining([...chunks].map(([id, content]) => ({ id, file: prdFile, hash: hash(content) }))),
  );
  expect(document.covered_chunks).toHaveLength(ids.length);
  expect(discussion.evolution.required_decisions).toEqual(
    expect.arrayContaining([...chunks].map(([id, content]) => ({ id, before_hash: hash(content) }))),
  );
  expect(discussion.evolution.required_decisions).toHaveLength(ids.length);
  return chunks;
}

function assertUpstreamChanges(
  context: T.EvolutionContext,
  batchId: string,
  expected: Array<{ source_id: string; before: string | null; after: string; target_ids: string[] }>,
): NonNullable<T.EvolutionContext["upstream_changes"]>[number][] {
  const changes = context.upstream_changes;
  if (changes === undefined) throw new Error("Missing confirmed upstream changes in an ordinary FSD discussion");
  expect(changes.map(({ source_id }) => source_id).sort()).toEqual(expected.map(({ source_id }) => source_id).sort());
  return expected.map((item) => {
    const change = changes.find(({ source_id }) => source_id === item.source_id)!;
    expect(change.batch_id).toBe(batchId);
    expect(change.source_revision).toMatch(/^[a-f0-9]{64}$/);
    expect(change.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(change.before).toBe(item.before);
    expect(change.after).toBe(item.after);
    expect([...change.target_ids].sort()).toEqual([...item.target_ids].sort());
    expect(change.reasons.length).toBeGreaterThan(0);
    return change;
  });
}

function publicWritten(result: T.DocumentResult): T.EvolutionWrittenResult {
  if (result.mode !== "written" || result.evolution === undefined) throw new Error("Expected the complete public written evolution result");
  return result as T.EvolutionWrittenResult;
}

const methods = [
  "project.documentVersion", "project.init", "project.clone", "project.getRepositories", "project.setRepositories",
  "version.create", "version.commit", "version.status", "version.confirm", "version.merge", "version.revert", "version.backfillTags", "version.list", "version.inspect",
  "prd.create", "prd.confirm", "prd.revert", "fsd.create", "fsd.confirm", "fsd.revert", "fsd.decompose", "tdd.create", "tdd.confirm", "tdd.revert",
  "delivery.prepare", "graph.query", "graph.impact", "graph.sync", "graph.export", "graph.validateNewModel", "search.query", "search.baselineSummary", "search.baselineStats",
  "state.get", "state.render", "state.save", "index.rebuild", "acceptance.set", "acceptance.show", "acceptance.run", "publish.push", "session.get",
  "generation.registerReceipt", "generation.verifyReceipts", "generation.status", "governance.getPolicy", "guard.evaluate",
] as const;

// This independent consumer uses the real named public methods and worker.
const stateConsumer = `
import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {createHash} from 'node:crypto';import {pathToFileURL} from 'node:url';
const [moduleRoot,root,mode]=process.argv.slice(2),version='v1.0';
const {createCoreApi}=await import(pathToFileURL(path.join(moduleRoot,'dist/src/index.js')).href);
process.chdir(root);const api=createCoreApi();
const output=path.join(root,'project-docs/versions/'+version+'/state.md');
const H=b=>createHash('sha256').update(b).digest('hex');const take=r=>{assert.equal(r.ok,true,JSON.stringify(r));return r.data};
const facts=()=>{const result={};const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name);assert.equal(e.isSymbolicLink(),false);if(e.isDirectory())walk(f);else{assert.equal(e.isFile(),true);result[path.relative(root,f).split(path.sep).join('/')]=H(fs.readFileSync(f));}}};walk(root);return result};
let result;
if(mode==='setup'){take(await api.project.init({name:'dispatch_state'}));take(await api.version.create({version}));result={setup:true};}
if(mode==='fresh'){
 const before=facts(),inspection=take(await api.version.inspect({version})),source=inspection.evolution.revision;
 const markdown=take(await api.state.save({version}));assert.equal(markdown.format,'markdown');assert.equal(markdown.saved_to,output);assert.equal(fs.readFileSync(output,'utf8'),markdown.content);assert.match(markdown.content,/^# AIT State/);
 const json=take(await api.state.save({version,format:'json'}));assert.equal(json.version,version);assert.equal(json.saved_to,output);assert.equal(json.format,undefined);const saved=JSON.parse(fs.readFileSync(output,'utf8'));assert.equal(saved.version.version,version);assert.equal(saved.version.revision,source);assert.equal(saved.version.phase,'empty');
 const after=facts();delete after[path.relative(root,output).split(path.sep).join('/')];assert.deepEqual(after,before);
 const beforeReads=facts();const state=take(await api.state.get()),rendered=take(await api.state.render()),session=take(await api.session.get()),current=take(await api.version.inspect({version})),status=take(await api.version.status({version}));assert.equal(state.version,version);assert.equal(rendered.content,markdown.content);assert.equal(session.active_version,version);assert.equal(status.version,version);assert.equal(current.evolution.revision,source);assert.deepEqual(facts(),beforeReads);
 result={saved:true,version,sourceRevision:source,onlyDisplayChanged:true,continuousQueries:5,inspectionPresent:true};
}
console.log('STATE_CONSUMER='+JSON.stringify(result));
`;
async function stateConsumerFixture(): Promise<{ root: string; home: string; environment: NodeJS.ProcessEnv; run: (mode: string) => Promise<Record<string, unknown>> }> {
  const base = directory(), root = path.join(base, "project"), home = fs.mkdtempSync(path.join(os.tmpdir(), "ait-adh-")), script = path.join(base, "state-consumer.mjs");
  owned.add(home); fs.mkdirSync(root); fs.writeFileSync(script, stateConsumer);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_AUTHOR_NAME: "dispatch_state", GIT_AUTHOR_EMAIL: "dispatch@example.invalid",
    GIT_COMMITTER_NAME: "dispatch_state", GIT_COMMITTER_EMAIL: "dispatch@example.invalid" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_TEMPLATE_DIR"]) delete env[key];
  const moduleRoot = fileURLToPath(new URL("..", import.meta.url));
  const progress = path.join(base, "state-consumer-progress.jsonl");
  fs.writeFileSync(path.join(base, "fixture-resources.json"), JSON.stringify({ root, home, script, progress }, null, 2) + "\n");
  const run = async (mode: string): Promise<Record<string, unknown>> => {
    if (dispatchTestTimedOut) throw new Error("Original dispatch fixture timed out; refusing a later child operation");
    const record = (stage: string, detail: Record<string, unknown> = {}) => fs.appendFileSync(progress,
      JSON.stringify({ at: new Date().toISOString(), stage, mode, root, home, ...detail }) + "\n");
    record("child-starting");
    const result = await new Promise<{ exit: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [script, moduleRoot, root, mode], { cwd: base, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      record("child-started", { pid: child.pid ?? null });
      let stdout = "", stderr = "", timedOut = false; child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { stdout += chunk; }); child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      const timer = setTimeout(() => { timedOut = true; record("child-watchdog-timeout"); child.kill(); }, 180_000);
      child.once("error", (error) => { clearTimeout(timer); record("child-error", { error: error.message }); reject(error); });
      child.once("close", (exit) => { clearTimeout(timer); record("child-closed", { exit, timedOut }); if (timedOut) reject(new Error("State consumer timed out: " + mode + "\n" + stderr)); else resolve({ exit, stdout, stderr }); });
    });
    expect(result.exit, mode + "\n" + result.stdout + "\n" + result.stderr).toBe(0);
    const lines = result.stdout.split(/\r?\n/).filter((line) => line.startsWith("STATE_CONSUMER=")); expect(lines).toHaveLength(1);
    return JSON.parse(lines[0]!.slice("STATE_CONSUMER=".length)) as Record<string, unknown>;
  };
  return { root, home, environment: env, run };
}

describe("quality_api_dispatch_tests", () => {
  it("covers every approved method identity without mocking successful domain results", () => {
    expect(methods).toHaveLength(47); expect(new Set(methods).size).toBe(47);
    const client = createCoreApi();
    const exposed = Object.entries(client).flatMap(([group, members]) => Object.keys(members).map((method) => group + "." + method));
    expect(exposed.sort()).toEqual([...methods].sort());
  });
});

describe("unit_api_operations", () => {
  it.each(methods)("rejects unknown fields before project probing for %s", async (method) => {
    const root = directory(), before = bytes(root);
    await expect(executeOperation(root, method, { unapproved_field: true })).rejects.toMatchObject({ code: "USAGE_ERROR" });
    expect(bytes(root)).toEqual(before);
  });
  it.each([
    ["prd.create", { id: prd, content: "legacy", evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: request } }],
    ["prd.create", { id: prd, evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: request, mutationId: "mutation-123", decisions: [], graph: emptyGraph() } }],
    ["fsd.create", { id: "[FSD]-consumer", evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: "replacement" } }],
    ["version.inspect", { version: null }],
    ["version.confirm", { version, mutationId: "removed" }],
    ["version.merge", { version, recovery: "resume" }],
    ["state.save", { version, checkpoint: "removed" }],
    ["prd.revert", { mutationId: "removed" }],
    ["acceptance.set", { command: "node --test", plan: { protocol: "spec-evolution/1", version, mutationId: "removed", runs: [{ id: "unit", testChunkId: "[TDD]-consumer:TEST" }] } }],
    ["version.inspect", { version, recoveryId: "mu-original", includeReviewContext: true }],
    ["version.revert", { version, rollback: { kind: "version", tddRootIds: ["[TDD]-consumer"] } }],
    ["fsd.confirm", { reviewContext: true, review: {} }],
    ["fsd.create", { id: "[FSD]-consumer", contextToken: "discussion-token", evolution: { protocol: "spec-evolution/1", kind: "apply", originId: "po-" + "1".repeat(64), decisions: [], graph: emptyGraph() } }],
    ["version.create", { version, migration: { protocol: "spec-migration/1", baselineFingerprint: null } }],
    ["generation.registerReceipt", { generationToken: "opaque", artifactAction: "invalid" }],
  ] as const)("rejects invalid union branches without writes: %s", async (operation, input) => {
    const root = directory(), before = bytes(root);
    await expect(executeOperation(root, operation, input)).rejects.toMatchObject({ code: "USAGE_ERROR" });
    expect(bytes(root)).toEqual(before);
  });
  it.each([
    ["project.clone", {}], ["version.create", {}], ["version.status", { version: null }],
    ["prd.create", {}], ["fsd.decompose", { parentSplit: "[FSD]-consumer:part" }],
    ["delivery.prepare", {}], ["graph.query", {}], ["graph.impact", {}],
    ["search.query", {}], ["acceptance.set", {}], ["generation.registerReceipt", {}],
    ["generation.verifyReceipts", {}], ["generation.status", {}], ["guard.evaluate", { toolName: "read" }],
  ] as const)("requires the declared fields before project access: %s", async (operation, input) => {
    const root = directory(), before = bytes(root);
    await expect(executeOperation(root, operation, input)).rejects.toMatchObject({ code: "USAGE_ERROR" });
    expect(bytes(root)).toEqual(before);
  });
  it("prevents old content/skipContext from bypassing controlled evolution on new projects", async () => {
    const root = await active(), before = bytes(root);
    await expect(executeOperation(root, "prd.create", { id: prd, content: "legacy", skipContext: true })).rejects.toMatchObject({ code: "EVOLUTION_REQUIRED" });
    expect(bytes(root)).toEqual(before);
  }, 120_000);
  it("applies sparse PRD decisions through Node and CLI and rejects stale or deleting requests atomically", async () => {
    const root = directory(), api = publicClient(root), requirement = prd + ":manage";
    publicData(await api.project.init({ name: "consumer" }), "sparse PRD project init");
    publicData(await api.version.create({ version }), "sparse PRD version create");
    await firstPrd(root, failureRequest);
    const analysis = { protocol: "spec-evolution/1", kind: "analyze", userRequest: failureRequest } as const;
    const discuss = async () => publicDiscussion(publicData(await api.prd.create({ id: prd, evolution: analysis }), "sparse PRD discussion"));
    const evolution = (decisions: T.Decision[], graph = emptyGraph()) => ({
      protocol: "spec-evolution/1" as const, kind: "apply" as const, userRequest: failureRequest, decisions, graph,
    });
    const proposalFile = path.join(directory(), "evolution.json");
    const submitCli = async (proposal: T.EvolutionInput, token?: string) => {
      fs.writeFileSync(proposalFile, JSON.stringify(proposal), "utf8");
      const previous = process.cwd();
      process.chdir(root);
      try {
        return await dispatch(["prd", "create", prd, "--evolution-file", proposalFile,
          ...(token === undefined ? [] : ["--context-token", token])]);
      } finally {
        process.chdir(previous);
      }
    };
    const originalText = fs.readFileSync(path.join(root, "project-docs", "versions", version, file), "utf8");
    const before = bytes(root), first = await discuss();
    const initialChunks = completePrd(first, file, originalText, [prd, requirement]);
    const cli = publicDiscussion(publicData(await submitCli(analysis), "CLI sparse PRD discussion") as unknown as T.DocumentResult);
    expect(cli.evolution).toEqual(first.evolution);
    expect(cli.evolution.original_request).toBe(failureRequest);
    expect(cli.evolution.scope).toEqual({ root_id: prd, file, layer: "prd" });
    expect(bytes(root)).toEqual(before);

    const selected = [...initialChunks].find(([, content]) => content.includes("### Requirement management"));
    expect(selected?.[0]).toBe(requirement);
    if (selected === undefined) throw new Error("The complete PRD is missing the requirement selected for the failure case");
    const failureCase = "2. WHEN 无法提供请求结果 THEN 系统 SHALL 说明失败原因。\n";
    const editedText = selected[1] + failureCase;
    const decision: T.Decision = { id: selected[0], action: "modify", content: editedText, reason: "Add the failure case to the existing requirement" };
    const badHash = "0".repeat(64);
    const stale = { ok: false, code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } };
    expect(await api.prd.create({ id: prd, contextToken: "invalid-normal-discussion-token", evolution: evolution([decision]) }))
      .toMatchObject({ ok: false, code: "CONTEXT_TOKEN_INVALID", details: { effect: "none" } });
    expect(bytes(root)).toEqual(before);
    expect(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: evolution([{ ...decision, before_hash: badHash }]) })).toMatchObject(stale);
    expect(bytes(root)).toEqual(before);
    const invalidSpec = { ok: false, code: "SPEC_INVALID", details: { effect: "none" } };
    const missing = prd + ":missing";
    expect(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: evolution([{ ...decision, id: missing }]) }))
      .toMatchObject(invalidSpec);
    expect(bytes(root)).toEqual(before);
    expect(await api.prd.create({ id: "[PRD]-different", evolution: analysis })).toMatchObject(invalidSpec);
    expect(bytes(root)).toEqual(before);
    for (const action of ["keep", "delete"] as const) {
      const invalid = { ...evolution([]), decisions: [
        { id: requirement, action, before_hash: createHash("sha256").update(selected[1]).digest("hex"), reason: "Historical decision supplied as a current write" },
      ] };
      const rejected = { ok: false, code: "USAGE_ERROR", details: { effect: "none" } };
      expect(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: invalid } as unknown as T.PrdInput)).toMatchObject(rejected);
      expect(bytes(root)).toEqual(before);
      expect(await submitCli(invalid as unknown as T.EvolutionInput, cli.context_token)).toMatchObject(rejected);
      expect(bytes(root)).toEqual(before);
    }
    const implicitRemoval = emptyGraph();
    implicitRemoval.nodes.remove.push(requirement);
    const mixedProposal = evolution([decision], implicitRemoval);
    const rejected = { ok: false, code: "USAGE_ERROR", details: { effect: "none" } };
    expect(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: mixedProposal })).toMatchObject(rejected);
    expect(bytes(root)).toEqual(before);
    expect(await submitCli(mixedProposal, cli.context_token)).toMatchObject(rejected);
    expect(bytes(root)).toEqual(before);
    const undecided = emptyGraph(), newId = prd + ":undecided";
    undecided.nodes.set.push({ id: newId, file, layer: "prd", containing_chunk: prd, role: "responsibility" });
    expect(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: evolution([], undecided) }))
      .toMatchObject({ ok: false, code: "SPEC_INVALID", details: { effect: "none", issues: [expect.objectContaining({ chunk_id: newId })] } });
    expect(bytes(root)).toEqual(before);

    const changed = publicWritten(publicData(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: evolution([decision]) }), "Node sparse PRD apply"));
    const written = { mode: "written", file, chunks: [requirement], evolution: { decisions: [{ id: requirement, action: "modify" }], staged_deletions: [] } };
    expect(changed).toMatchObject(written);
    const second = await discuss();
    const secondText = originalText.replace(selected[1], editedText);
    completePrd(second, file, secondText, [prd, requirement]);
    expect(second.context_token).not.toBe(first.context_token);
    const finalText = editedText.replace("说明失败原因", "说明失败原因并保留可重试信息");
    const nextDecision: T.Decision = { ...decision, content: finalText, before_hash: createHash("sha256").update(editedText).digest("hex") };
    const currentBytes = bytes(root);
    expect(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: evolution([nextDecision]) })).toMatchObject(stale);
    expect(bytes(root)).toEqual(currentBytes);
    expect(await submitCli(evolution([{ ...nextDecision, before_hash: badHash }]), second.context_token)).toMatchObject(stale);
    expect(bytes(root)).toEqual(currentBytes);
    expect(await submitCli(evolution([nextDecision]), second.context_token)).toMatchObject({ ok: true, data: written });

    const after = await discuss();
    const modifiedText = originalText.replace(selected[1], finalText);
    completePrd(after, file, modifiedText, [prd, requirement]);
    expect(after.evolution).toMatchObject({ relations: first.evolution.relations, bindings: first.evolution.bindings });
    const afterBytes = bytes(root);
    expect(await api.prd.create({ id: prd, contextToken: after.context_token, evolution: evolution([{ ...decision, content: finalText }]) }))
      .toMatchObject({ ok: false, code: "SPEC_INVALID", details: { effect: "none" } });
    expect(bytes(root)).toEqual(afterBytes);
    const unchanged = { mode: "written", file, chunks: [], evolution: { decisions: [], staged_deletions: [], pending: after.evolution.pending } };
    expect(await api.prd.create({ id: prd, contextToken: after.context_token, evolution: evolution([]) })).toMatchObject({ ok: true, data: unchanged });
    expect(await submitCli(evolution([]), (await discuss()).context_token)).toMatchObject({ ok: true, data: unchanged });
    const final = await discuss();
    completePrd(final, file, modifiedText, [prd, requirement]);
    expect(final.evolution).toMatchObject({ relations: after.evolution.relations, bindings: after.evolution.bindings, pending: after.evolution.pending });

    const newRequirement = prd + ":audit";
    const newText = `<!-- @id:${newRequirement} -->\n### Unavailable output audit\n` +
      "**用户故事:** 作为审计人员，我希望查看已记录的失败事件，以便核实发生了什么。\n\n" +
      "#### 验收标准\n1. WHEN 检查失败记录 THEN 系统 SHALL 显示故障时间和原因。\n";
    const newGraph = emptyGraph();
    newGraph.nodes.set.push({ id: newRequirement, layer: "prd", file, containing_chunk: prd, role: "responsibility" });
    const add = { id: newRequirement, action: "add" as const, reason: "Give audit users an independent requirement",
      content: newText, placement: { file, after_chunk: requirement } };
    expect(await submitCli(evolution([add], newGraph), final.context_token)).toMatchObject({ ok: true, data: { mode: "written", file,
      chunks: [newRequirement], evolution: { decisions: [{ id: newRequirement, action: "add" }], staged_deletions: [] } } });
    completePrd(await discuss(), file, modifiedText + newText, [prd, requirement, newRequirement]);
  }, 180_000);
  it("keeps init check read-only and reports an existing active version before migration", async () => {
    const root = await active(), before = bytes(root);
    await executeOperation(root, "project.init", { check: true });
    expect(bytes(root)).toEqual(before);
    await expect(executeOperation(root, "version.create", { version: "v2.0", migration: { protocol: "spec-migration/1", baselineFingerprint: "0".repeat(64) } })).rejects.toMatchObject({ code: "ACTIVE_VERSION_EXISTS" });
    expect(bytes(root)).toEqual(before);
  }, 120_000);
});

describe("unit_api_reads", () => {
  it("ordinary status/list/graph/policy queries preserve every formal byte", async () => {
    const root = await active(), before = bytes(root);
    for (const [operation, input] of [["version.list", undefined], ["version.status", { version }], ["version.inspect", { version }],
      ["graph.export", {}], ["search.baselineSummary", {}], ["governance.getPolicy", undefined]] as const) await executeOperation(root, operation, input);
    const summary = await executeOperation(root, "search.baselineSummary", undefined);
    expect(summary).toMatchObject({ scope: "all", items: [] });
    const stats = await executeOperation(root, "search.baselineStats", undefined);
    expect(stats).toMatchObject({ docs: { prd: 0, fsd: 0, tdd: 0 }, chunks: 0, versions: [version] });
    expect(await executeOperation(root, "search.query", { query: "consumer" })).toEqual({ query: "consumer", count: 0, hits: [] });
    expect(bytes(root)).toEqual(before);
  }, 120_000);
  it("reads the public session summary without opening the detailed acceptance plan", async () => {
    const root = await initialized(), api = publicClient(root);
    const empty = { working: 0, staged: 0, committed: 0 };
    const emptySummary = { project_root: root, active_version: null, phase: null,
      baseline_empty: true, layers: { prd: empty, fsd: empty, tdd: empty } };
    const initializedBytes = bytes(root);
    expect(await api.session.get()).toMatchObject({ ok: true, data: emptySummary });
    expect(bytes(root)).toEqual(initializedBytes);

    publicData(await api.version.create({ version }), "session version create");
    await firstPrd(root);
    publicData(await api.acceptance.set({ command: "node --test" }), "configure the detailed acceptance plan");
    const initial = { ...emptySummary, active_version: version, phase: "prd-creating",
      layers: { prd: { ...empty, working: 2 }, fsd: empty, tdd: empty } };
    expect(await api.session.get()).toMatchObject({ ok: true, data: initial });
    publicData(await api.prd.confirm(), "commit the PRD in the session fixture");
    const before = bytes(root);
    const summary = publicData(await api.session.get(), "committed session summary");
    expect(summary).toMatchObject({ ...initial, phase: "prd-confirm", layers: { prd: { ...empty, committed: 2 }, fsd: empty, tdd: empty } });
    expect(summary.text).toContain("PRD：working=0, staged=0, committed=2");
    expect(summary.pending_origins ?? []).toEqual([]);
    const detailed = publicData(await api.state.get({ version }), "detailed session state");
    expect(detailed).toMatchObject({ version, phase: summary.phase, committed: [prd, prd + ":manage"],
      counts: { working: 0, staged: 0, committed: 2, prd: 2, fsd: 0, tdd: 0 } });
    expect(bytes(root)).toEqual(before);

    // Only the detailed read consumes this deliberately corrupted plan.
    const plan = path.join(root, "project-docs", ".meta", "acceptance", version, "plan.local.json");
    expect(fs.existsSync(plan)).toBe(true);
    fs.writeFileSync(plan, "{ invalid acceptance plan\n", "utf8");
    const corrupt = bytes(root);
    expect(await api.state.get({ version })).toMatchObject({ ok: false, code: "SOURCE_INVALID",
      error: expect.stringContaining("plan.local.json"), details: { effect: "none" } });
    expect(publicData(await api.session.get(), "session over an unrelated detailed fault")).toEqual(summary);
    expect(bytes(root)).toEqual(corrupt);

    // The summary still reports corruption in a source on its own read path.
    const baselineIndex = path.join(root, "project-docs", ".meta", "chunks-index.yaml");
    expect(fs.existsSync(baselineIndex)).toBe(true);
    fs.writeFileSync(baselineIndex, "chunks: [broken\n", "utf8");
    const corruptSummarySource = bytes(root);
    expect(await api.session.get()).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
    expect(bytes(root)).toEqual(corruptSummarySource);
  }, 120_000);
  it("exposes capability promises and real package metadata without claiming a migration", async () => {
    const root = await initialized(), before = bytes(root), result = await executeOperation(root, "governance.getPolicy", undefined);
    expect(result).toMatchObject({ capabilities: { spec_evolution: 1, structured_graph: 1, layered_acceptance: 1, scoped_revert: 1,
      failure_details: 1, interface_review: 1, publication_details: 1, legacy_migration: 1, package_version: expect.any(String) } });
    expect(bytes(root)).toEqual(before);
  }, 120_000);
  it("reports an unreadable governance policy without replacing its bytes", async () => {
    const root = await initialized(), api = publicClient(root);
    // Deliberate configuration corruption exercises the public failure branch.
    fs.writeFileSync(path.join(root, "project-docs", ".meta", "config.local.yaml"), "acceptance_command: [broken\n", "utf8");
    const before = bytes(root);
    expect(await api.governance.getPolicy()).toMatchObject({ ok: false, code: "CONFIG_UNREADABLE", details: { effect: "none" } });
    expect(bytes(root)).toEqual(before);
  }, 120_000);
  it("refuses corrupted version metadata rather than returning an empty history", async () => {
    const root = await active(), metadata = path.join(root, "project-docs", ".meta", "versions", `${version}.yaml`);
    expect(fs.existsSync(metadata)).toBe(true);
    // Deliberate corruption is a negative fixture, never a successful setup.
    fs.writeFileSync(metadata, "version: [broken\n"); const before = bytes(root);
    await expect(executeOperation(root, "version.list", undefined)).rejects.toMatchObject({ code: expect.any(String) });
    expect(bytes(root)).toEqual(before);
  }, 120_000);
});

describe("module_api_dispatch_api_dispatch_tests", () => {
  it("exposes only confirmed PRD changes and advances the FSD before source after downstream acceptance", async () => {
    const root = directory(), api = publicClient(root);
    publicData(await api.project.init({ name: "consumer" }), "public project init");
    publicData(await api.version.create({ version }), "public version create");
    const requirement = prd + ":manage", auditRequirement = prd + ":audit";
    const fsd = "[FSD]-consumer", fsdFile = "fsd/" + fsd + ".md";
    const responsibility = fsd + ":manage", auditResponsibility = fsd + ":audit", moduleTest = fsd + ":TEST";
    const rootText = "<!-- @id:" + prd + " -->\n## Consumer product\nMaintain one complete current product and its real module design.\n";
    const auditText = "<!-- @id:" + auditRequirement + " -->\n## Requirement audit\n**用户故事:** 作为维护者，我希望核对需求是否被模块承担。\n\n#### 验收标准\n1. WHEN 查询需求 THEN 系统 SHALL 显示真实的设计关系。\n";
    const requirementText = (revision: number, draft = false): string => "<!-- @id:" + requirement + " -->\n## Requirement management\n" +
      "**用户故事:** 作为开发者，我希望维护完整需求第" + revision + (draft ? "次草稿" : "次决定") + "，以便持续演进。\n\n" +
      "#### 验收标准\n1. WHEN 用户提出修改 THEN 系统 SHALL 保留既有需求身份并提供变更分析。\n";
    const prdAnalyze = async (client = publicClient(root)) => publicDiscussion(publicData(await client.prd.create({ id: prd,
      evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: request } }), "public PRD discussion"));
    const first = await prdAnalyze(api), prdGraph = emptyGraph();
    prdGraph.nodes.set.push({ id: prd, file, layer: "prd", containing_chunk: null, role: "root" },
      { id: requirement, file, layer: "prd", containing_chunk: prd, role: "responsibility" },
      { id: auditRequirement, file, layer: "prd", containing_chunk: prd, role: "responsibility" });
    publicWritten(publicData(await api.prd.create({ id: prd, contextToken: first.context_token,
      evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: request, graph: prdGraph, decisions: [
        { id: prd, action: "add", reason: "Create the complete product boundary", placement: { file, after_chunk: null },
          content: rootText },
        { id: requirement, action: "add", reason: "Create the original accepted user requirement", content: requirementText(0),
          placement: { file, after_chunk: prd } },
        { id: auditRequirement, action: "add", reason: "Establish the separate audit requirement", placement: { file, after_chunk: requirement },
          content: auditText },
      ] } }), "public first PRD apply"));
    const prdIds = [prd, requirement, auditRequirement];
    const prdDocument = (content: string): string => rootText + content + auditText;
    const readPrd = async (content: string) => {
      const discussion = await prdAnalyze();
      const chunks = completePrd(discussion, file, prdDocument(content), prdIds);
      return { chunks, content: chunks.get(requirement)! };
    };
    const confirmedBatches = new Set<string>();
    const confirmPrd = async (newBatchCount: number): Promise<string> => {
      const result = publicData(await api.prd.confirm(), "public PRD confirmation");
      expect(result).toMatchObject({ version, phase: "prd-confirm" });
      expect([...result.confirmed].sort()).toEqual([...prdIds].sort());
      const ids = result.confirmed_batches;
      if (ids === undefined) throw new Error("Missing public confirmed batch IDs");
      expect(new Set(ids).size).toBe(ids.length);
      const newIds = ids.filter((id) => !confirmedBatches.has(id));
      expect(newIds).toHaveLength(newBatchCount);
      for (const id of ids) {
        expect(id).toEqual(expect.any(String));
        expect(id.length).toBeGreaterThan(0);
        confirmedBatches.add(id);
      }
      return newIds.at(-1)!;
    };
    const fsdInput = { id: fsd, parent: prd, evolution: { protocol: "spec-evolution/1", kind: "analyze" } } as const;
    const fsdAnalyze = async (client = publicClient(root)) => publicDiscussion(publicData(await client.fsd.create(fsdInput), "public FSD discussion"));
    const inspect = async () => publicData(await publicClient(root).version.inspect({ version }), "fresh public pending query");
    const fsdPending = (result: Awaited<ReturnType<typeof inspect>>) => {
      expect(result.evolution?.original_request).toBe(request);
      return result.evolution!.pending.filter(({ file }) => file === fsdFile);
    };
    const assertDraftClosed = async (): Promise<void> => {
      const before = bytes(root);
      expect(await publicClient(root).fsd.create(fsdInput)).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN", details: { effect: "none" } });
      const state = await inspect();
      expect(state.phase).toBe("prd-creating");
      expect(fsdPending(state)).toEqual([]);
      expect(bytes(root)).toEqual(before);
    };
    const a0 = await readPrd(requirementText(0));
    await assertDraftClosed();
    const birthBatch = await confirmPrd(1);
    const firstFsd = await fsdAnalyze(api), fsdGraph = emptyGraph();
    expect(firstFsd.evolution.scope).toEqual({ root_id: fsd, file: fsdFile, layer: "fsd" });
    expect(firstFsd.evolution.required_decisions).toEqual([]);
    const [, birth] = assertUpstreamChanges(firstFsd.evolution, birthBatch, prdIds.map((source_id) => ({
      source_id, before: null, after: a0.chunks.get(source_id)!, target_ids: [],
    })));
    const fsdContents = [
      { id: fsd, role: "root" as const, content: `<!-- @id:${fsd} -->\n## Consumer module\nMaintain the actual whole requirement document and one leaf responsibility.\n### 对外接口\n` },
      { id: responsibility, role: "responsibility" as const, content: `<!-- @id:${responsibility} -->\n## Requirement design\nKeep the current complete requirement as this responsibility's source. No executable public API is exported.\n### 对外接口\n` },
      { id: moduleTest, role: "test" as const, content: `<!-- @id:${moduleTest} -->\n## TEST module acceptance\n1. WHEN requirements change THEN 系统 SHALL retain the actual original and current documents until explicitly accepted.\n### 对外接口\n` },
      { id: auditResponsibility, role: "responsibility" as const, content: "<!-- @id:" + auditResponsibility + " -->\n## Requirement audit design\nOwn the traceability checks for accepted requirements.\n### 对外接口\n" },
    ];
    fsdGraph.nodes.set.push(...fsdContents.map((chunk) => ({ id: chunk.id, file: fsdFile, layer: "fsd" as const,
      containing_chunk: chunk.role === "root" ? null : fsd, role: chunk.role })));
    fsdGraph.add.push({ src: prd, dst: fsd, rel: "derives" }, { src: requirement, dst: responsibility, rel: "derives" },
      { src: auditRequirement, dst: auditResponsibility, rel: "derives" });
    publicWritten(publicData(await api.fsd.create({ id: fsd, parent: prd, contextToken: firstFsd.context_token,
      evolution: { protocol: "spec-evolution/1", kind: "apply", graph: fsdGraph,
        decisions: fsdContents.map((chunk, index): T.Decision => ({ id: chunk.id, action: "add", reason: "Accept this complete module source",
          content: chunk.content, placement: { file: fsdFile, after_chunk: fsdContents[index - 1]?.id ?? null } })) } }), "public first FSD apply"));
    const edgeDiscussion = await fsdAnalyze(api);
    const edgeOnly = emptyGraph(), edge: T.EdgeInput = { src: requirement, dst: auditResponsibility, rel: "derives" };
    edgeOnly.add.push(edge);
    const changedGraph = publicWritten(publicData(await api.fsd.create({ id: fsd, parent: prd, contextToken: edgeDiscussion.context_token,
      evolution: { protocol: "spec-evolution/1", kind: "apply", decisions: [], graph: edgeOnly },
    }), "public edge-only FSD apply"));
    expect(changedGraph.evolution).toMatchObject({ decisions: [], staged_deletions: [] });
    const afterEdge = (await fsdAnalyze(api)).evolution;
    const ownDocument = (context: T.EvolutionContext) => context.sources.find((source) =>
      source.view === "current" && source.file === fsdFile && source.projection === "document");
    expect(ownDocument(edgeDiscussion.evolution)).toBeDefined();
    expect(ownDocument(afterEdge)?.content).toBe(ownDocument(edgeDiscussion.evolution)?.content);
    expect(afterEdge.bindings).toEqual(edgeDiscussion.evolution.bindings);
    expect(afterEdge.relations).toEqual(expect.arrayContaining([...fsdGraph.add, edge]));
    const queried = publicData(await api.graph.query({ version, target: auditResponsibility, direction: "in", rels: ["derives"] }), "public edge-only graph query");
    expect(queried).toMatchObject({ found: true, direction: "in", edges: expect.arrayContaining([expect.objectContaining(edge), expect.objectContaining({ src: auditRequirement, dst: auditResponsibility, rel: "derives" })]) });
    fsdGraph.add.push(edge);
    const stateFile = path.join(root, "project-docs/.meta/spec-lifecycle/" + version + ".json");
    const working = (): LayerWorkingState => JSON.parse(fs.readFileSync(stateFile, "utf8")) as LayerWorkingState;
    const currentFsdSource = () => working().acceptedFiles.find((entry) => entry.file === fsdFile)!.source;
    const initialSource = currentFsdSource();
    expect(working().schema).toBe("ait-layer-current/1");
    const baseReference = working().base;
    const changePrd = async (prior: Awaited<ReturnType<typeof readPrd>>, content: string): Promise<void> => {
      const discussion = await prdAnalyze();
      const chunks = completePrd(discussion, file, prdDocument(prior.content), prdIds);
      expect(chunks).toEqual(prior.chunks);
      const source = discussion.evolution.required_decisions.find((item) => item.id === requirement)!;
      const decisions: T.Decision[] = [{ id: requirement, action: "modify", before_hash: source.before_hash,
        content, reason: "Apply the actual upstream requirement change" }];
      const written = publicWritten(publicData(await publicClient(root).prd.create({ id: prd, contextToken: discussion.context_token,
        evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: request, decisions, graph: emptyGraph() } }), "public changed PRD apply"));
      expect(written).toMatchObject({ file, chunks: [requirement], phase: "prd-creating", evolution: {
        decisions: [{ id: requirement, action: "modify" }], staged_deletions: [],
      } });
      expect(written.evolution.pending.filter(({ file }) => file === fsdFile)).toEqual([]);
      await assertDraftClosed();
    };
    const targetIds = [responsibility, auditResponsibility];
    const assertConfirmedPending = async (): Promise<void> => {
      const state = await inspect();
      expect(state.phase).toBe("prd-confirm");
      expect(state.evolution!.pending.filter(({ layer }) => layer === "prd")).toEqual([]);
      const pending = fsdPending(state);
      for (const entry of pending) expect(entry).toMatchObject({ root_id: fsd, file: fsdFile, layer: "fsd" });
      expect(pending.flatMap(({ causes }) => causes).sort()).toEqual([...targetIds].sort());
    };
    const assertSources = (context: T.EvolutionContext, oldContent: string, currentContent: string): void => {
      expect(context.original_request).toBe(request);
      expect(context.scope).toEqual({ root_id: fsd, file: fsdFile, layer: "fsd" });
      expect(context.required_decisions.map((item) => item.id).sort()).toEqual(fsdContents.map((chunk) => chunk.id).sort());
      for (const [view, content] of [["before", oldContent], ["current", currentContent]] as const) {
        const documents = context.sources.filter((source) => source.view === view && source.file === file && source.projection === "document");
        expect(documents).toHaveLength(1);
        expect(documents[0]!.content).toBe(prdDocument(content));
        expect(documents[0]!.covered_chunks).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: requirement, file, hash: createHash("sha256").update(content).digest("hex") }),
        ]));
      }
      for (const item of context.required_decisions) expect(context.sources.some((source) => source.view === "current" && source.file === fsdFile &&
        source.covered_chunks.some((chunk) => chunk.id === item.id && chunk.hash === item.before_hash))).toBe(true);
      expect(context.relations).toEqual(expect.arrayContaining(fsdGraph.add));
      expect(context.before_relations).toEqual(expect.arrayContaining(fsdGraph.add));
      expect(context.bindings).toEqual({ artifacts: [], tests: [] });
      expect(context.interfaces).toEqual([]); expect(context.before_interfaces).toEqual([]);
      expect(context.dependency_uses).toEqual([]); expect(context.before_dependency_uses).toEqual([]);
      expect(context).not.toHaveProperty("migration");
    };
    publicData(await api.prd.revert(), "public upstream reopen");
    const draftText = requirementText(1, true);
    await changePrd(a0, draftText);
    const draft = await readPrd(draftText);
    await changePrd(draft, requirementText(1));
    const a1 = await readPrd(requirementText(1));
    expect(currentFsdSource()).toEqual(initialSource);
    const a1Batch = await confirmPrd(2);
    const beforeReads = bytes(root);
    await assertConfirmedPending();
    const firstChange = await fsdAnalyze();
    assertSources(firstChange.evolution, a0.content, a1.content);
    const [firstConfirmedChange] = assertUpstreamChanges(firstChange.evolution, a1Batch, [
      { source_id: requirement, before: a0.content, after: a1.content, target_ids: targetIds },
    ]);
    expect(firstConfirmedChange!.source_revision).toBe(birth!.revision);
    expect(currentFsdSource()).toEqual(initialSource);
    expect(bytes(root)).toEqual(beforeReads);
    const retained = publicWritten(publicData(await api.fsd.create({ id: fsd, parent: prd, contextToken: firstChange.context_token,
      evolution: { protocol: "spec-evolution/1", kind: "apply", decisions: [], graph: emptyGraph() },
    }), "public actual downstream acceptance"));
    expect(retained).toMatchObject({ chunks: [], phase: "fsd-creating", evolution: { decisions: [], staged_deletions: [] } });
    const acceptedSource = currentFsdSource();
    expect(acceptedSource).not.toEqual(initialSource);
    expect(working().pending.filter((issue) => issue.code === "IMPACT_PENDING" && issue.file === fsdFile)).toEqual([]);
    expect(fsdPending(await inspect())).toEqual([]);
    const reviewedFsd = (await fsdAnalyze()).evolution;
    expect(reviewedFsd.upstream_changes).toEqual([]);
    expect(ownDocument(reviewedFsd)?.content).toBe(ownDocument(afterEdge)?.content);
    publicData(await api.prd.revert(), "public second upstream reopen");
    await changePrd(a1, requirementText(2));
    const a2 = await readPrd(requirementText(2));
    const a2Batch = await confirmPrd(1);
    const beforeLatestReads = bytes(root);
    await assertConfirmedPending();
    const assertLatest = (context: T.EvolutionContext): void => {
      assertSources(context, a1.content, a2.content);
      const [secondConfirmedChange] = assertUpstreamChanges(context, a2Batch, [
        { source_id: requirement, before: a1.content, after: a2.content, target_ids: targetIds },
      ]);
      expect(secondConfirmedChange!.source_revision).toBe(firstConfirmedChange!.revision);
    };
    assertLatest((await fsdAnalyze()).evolution);
    expect(bytes(root)).toEqual(beforeLatestReads);
    expect(currentFsdSource()).toEqual(acceptedSource);
    expect(working().base).toEqual(baseReference);
    expect(fs.existsSync(path.join(root, "project-docs/.meta/spec-lifecycle/v1.0.base.json"))).toBe(false);
    const sourceFile = path.join(root, acceptedSource.path), sourceBytes = fs.readFileSync(sourceFile);
    fs.rmSync(sourceFile); // Deliberate negative fixture; a public read cannot repair this source from history.
    try {
      const missing = bytes(root);
      expect(await publicClient(root).fsd.create(fsdInput)).toMatchObject({ ok: false, code: "SOURCE_MISSING", details: { effect: "none" } });
      expect(bytes(root)).toEqual(missing);
    } finally {
      fs.writeFileSync(sourceFile, sourceBytes);
    }
    assertLatest((await fsdAnalyze()).evolution);
  }, 300_000);

  it("starts a second public iteration from the complete merged PRD and preserves neighboring requirements and edges", async () => {
    await verifyRealNormalLifecycle(async (root, client, prdRoot, requirement, sibling) => {
      const nextVersion = "v1.1", targetFile = `prd/${prdRoot}.md`;
      const baselinePath = path.join(root, "project-docs", "docs", targetFile);
      const baseline = fs.readFileSync(baselinePath, "utf8");
      const mergedSummary = publicData(await client.session.get(), "merged session summary");
      expect(mergedSummary).toMatchObject({ active_version: null, phase: null, baseline_empty: false });
      publicData(await client.version.create({ version: nextVersion }), "open a public iteration over the merged PRD");
      const analyze = async () => publicDiscussion(publicData(await client.prd.create({ id: prdRoot,
        evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: failureRequest },
      }), "analyze the whole merged PRD"));
      const siblingEdges = async () => {
        const graph = publicData(await client.graph.query({ version: nextVersion, target: sibling, direction: "out", rels: ["derives"] }), "query the neighboring PRD requirement");
        expect(graph).toMatchObject({ found: true, target: sibling, direction: "out" });
        return graph.edges.map(({ src, dst, rel }) => ({ src, dst, rel }));
      };
      const originalEdges = await siblingEdges();
      expect(originalEdges).toEqual([{ src: sibling, dst: "[FSD]-scope:value", rel: "derives" }]);
      const before = bytes(root), first = await analyze();
      expect(first.evolution).toMatchObject({ original_request: failureRequest, scope: { root_id: prdRoot, file: targetFile, layer: "prd" } });
      const ids = [prdRoot, requirement, sibling];
      const chunks = completePrd(first, targetFile, baseline, ids);
      expect(bytes(root)).toEqual(before);
      const selected = [...chunks].find(([, content]) => content.includes("## Exact value"));
      expect(selected?.[0]).toBe(requirement);
      if (selected === undefined) throw new Error("The completed PRD omitted the existing output requirement");

      const apply = async (discussion: T.EvolutionDiscussionResult, decisions: T.Decision[]) => publicWritten(publicData(await client.prd.create({
        id: prdRoot, contextToken: discussion.context_token,
        evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: failureRequest, decisions, graph: emptyGraph() },
      }), "apply the decision from the same complete discussion"));
      const firstChange = selected[1] + "3. WHEN 生成文件失败 THEN 系统 SHALL 报告故障原因。\n";
      const edit = (content: string): T.Decision => ({ id: selected[0], action: "modify", content, reason: "Complete the failure behavior on the original ID" });
      expect(await apply(first, [edit(firstChange)])).toMatchObject({ chunks: [requirement], evolution: { decisions: [{ id: requirement, action: "modify" }] } });
      const second = await analyze();
      completePrd(second, targetFile, baseline.replace(selected[1], firstChange), ids);
      const lastChange = firstChange.replace("报告故障原因", "报告故障原因并明确是否可以重试");
      expect(await apply(second, [edit(lastChange)])).toMatchObject({ chunks: [requirement], evolution: { decisions: [{ id: requirement, action: "modify" }] } });
      const expected = baseline.replace(selected[1], lastChange);
      const current = await analyze();
      completePrd(current, targetFile, expected, ids);
      expect(await apply(current, [])).toMatchObject({ chunks: [], evolution: { decisions: [], staged_deletions: [], pending: current.evolution.pending } });
      const final = await analyze();
      completePrd(final, targetFile, expected, ids);
      expect(final.evolution).toMatchObject({ relations: first.evolution.relations, bindings: first.evolution.bindings });
      expect(await siblingEdges()).toEqual(originalEdges);
      publicData(await client.prd.confirm(), "confirm the second PRD");
      expect(fs.readFileSync(path.join(root, "project-docs", "versions", nextVersion, targetFile), "utf8")).toBe(expected);
      expect(fs.readFileSync(baselinePath, "utf8")).toBe(baseline);
    });
  }, 300_000);

  it("projects original requirement and current chunks through real controlled analysis without writing", async () => {
    const root = await active(); await firstPrd(root); const before = bytes(root), result = await analyze(root);
    expect(result.evolution.original_request).toBe(request);
    expect(result.evolution.sources.some((source) => source.content.includes("维护完整需求"))).toBe(true);
    expect(result.context_token).toEqual(expect.any(String));
    expect(result.evolution.scope).toEqual({ root_id: prd, file, layer: "prd" });
    expect(result.evolution.source_revision).toMatch(/^[a-f0-9]{64}$/);
    expect(result.evolution.bindings).toEqual({ artifacts: [], tests: [] });
    expect(result.evolution.interfaces).toEqual([]); expect(result.evolution.before_interfaces).toEqual([]);
    expect(result.evolution.dependency_uses).toEqual([]); expect(result.evolution.before_dependency_uses).toEqual([]);
    expect(result.evolution).not.toHaveProperty("migration");
    for (const item of result.evolution.sources) expect(item).toMatchObject({ id: expect.any(String), file: expect.any(String), content: expect.any(String), hash: expect.stringMatching(/^[a-f0-9]{64}$/), origins: expect.any(Array), covered_chunks: expect.any(Array) });
    expect(bytes(root)).toEqual(before);
    await executeOperation(root, "prd.confirm", undefined);
    const reverted = await executeOperation(root, "prd.revert", {});
    expect(reverted).toMatchObject({ phase: "prd-creating", rollback: { kind: "layer", layer: "prd", restored_files: [], remote_changed: false } });
    const after = await analyze(root);
    expect(after.evolution.original_request).toBe(request);
    expect(after.evolution.sources.some((source) => source.content.includes("维护完整需求"))).toBe(true);
  }, 180_000);
  it("saves Markdown and JSON State through named public methods with one fixed output and continuous real queries", async () => {
    const fixture = await stateConsumerFixture(); await fixture.run("setup");
    expect(await fixture.run("fresh")).toMatchObject({ saved: true, version, onlyDisplayChanged: true, continuousQueries: 5, inspectionPresent: true });
  }, 390_000);
});

// Preserve the original real iteration: three design layers, two artifacts,
// three independent TEST processes, final confirmation and merge.
async function verifyRealNormalLifecycle(
  afterMerge?: (root: string, client: T.CoreApi, prdRoot: string, requirement: string, sibling: string) => Promise<void>,
): Promise<void> {
  const { spawnSync } = await import("node:child_process");
  const fixture = await stateConsumerFixture(), project = {
    cwd: fixture.root, docsRoot: path.join(fixture.root, "project-docs/docs"), metaRoot: path.join(fixture.root, "project-docs/.meta"),
  };
  const h = (value: Uint8Array | string): string => createHash("sha256").update(value).digest("hex");
  const environmentKeys = [...new Set([...Object.keys(process.env), ...Object.keys(fixture.environment)])];
  const previousEnvironment = new Map(environmentKeys.map((key) => [key, process.env[key]]));
  for (const key of environmentKeys) { const value = fixture.environment[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof os;
  const homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(fixture.home); syncBuiltinESMExports();
  const client = publicClient(fixture.root);
  const call = async (operation: string, input?: object): Promise<Record<string, unknown>> => {
    const [group, name] = operation.split(".") as [keyof T.CoreApi, string];
    const members = client[group] as unknown as Record<string, (value?: object) => Promise<T.ApiResult<Record<string, unknown>>>>;
    return publicData(await members[name]!(input), operation);
  };
  const git = (directory: string, args: string[]): string => {
    const result = spawnSync("git", ["--no-optional-locks", ...args], { cwd: directory, env: process.env, windowsHide: true, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0); return result.stdout.trim();
  };
  try {
    // Establish this fresh fixture's own identity before either repository or
    // version source exists. Author environment alone is not Git user config.
    const gitConfig = path.join(fixture.home, "gitconfig");
    expect(fixture.environment.GIT_CONFIG_GLOBAL).toBe(gitConfig);
    expect(fixture.environment.GIT_CONFIG_SYSTEM).toBe(gitConfig);
    for (const [key, value] of [["user.name", "dispatch_scope"], ["user.email", "scope@example.invalid"],
      ["commit.gpgsign", "false"], ["tag.gpgsign", "false"]]) git(fixture.root, ["config", "--file", gitConfig, key!, value!]);
    git(fixture.root, ["init", "-b", "main"]); git(fixture.root, ["config", "user.name", "dispatch_scope"]);
    git(fixture.root, ["config", "user.email", "scope@example.invalid"]); git(fixture.root, ["commit", "--allow-empty", "-m", "scope fixture baseline"]);
    await fixture.run("setup");
    for (const repository of [fixture.root, path.dirname(project.docsRoot)]) {
      expect(path.resolve(git(repository, ["rev-parse", "--show-toplevel"]))).toBe(path.resolve(repository));
      expect(path.resolve(git(repository, ["rev-parse", "--absolute-git-dir"]))).toBe(path.join(repository, ".git"));
      expect(git(repository, ["config", "--get", "user.name"])).toBe("dispatch_scope");
      expect(git(repository, ["config", "--get", "user.email"])).toBe("scope@example.invalid");
      expect(git(repository, ["config", "--get", "commit.gpgsign"])).toBe("false");
      expect(git(repository, ["config", "--get", "tag.gpgsign"])).toBe("false");
      expect(git(repository, ["remote"])).toBe("");
      expect(git(repository, ["tag", "--list", version])).toBe("");
      expect(git(repository, ["diff", "--cached", "--name-only"])).toBe("");
    }
    const p = "[PRD]-scope", f = "[FSD]-scope", value = "[TDD]-scope_value", tests = "[TDD]-scope_tests";
    const files: Record<string, string> = { [p]: "prd/" + p + ".md", [f]: "fsd/" + f + ".md", [value]: "tdd/" + value + ".md", [tests]: "tdd/" + tests + ".md" };
    const spec = (id: string, title: string, body: string, fsd = false): string => `<!-- @id:${id} -->\n## ${title}\n${body}\n${fsd ? "### 对外接口\n" : ""}`;
    const reason = "Review this real one-module file contract and preserve complete traceability";
    const write = async (layer: "prd" | "fsd" | "tdd", id: string, parent: string | undefined,
      wanted: Array<{ id: string; content: string; role: "root" | "responsibility" | "test" }>, delta: T.GraphChanges): Promise<void> => {
      const identity = { id, file: files[id]!, ...(parent === undefined ? {} : { parent }) };
      const context = await call(layer + ".create", { ...identity, evolution: { protocol: "spec-evolution/1", kind: "analyze", ...(layer === "prd" ? { userRequest: "Deliver one exact file value with independent unit, module and test-quality acceptance" } : {}) } }) as unknown as T.EvolutionDiscussionResult;
      expect(context.mode).toBe("discussion-context"); expect(context.evolution.pending_origins ?? []).toEqual([]);
      const old = new Map(context.evolution.required_decisions.map((item) => [item.id, item.before_hash]));
      const decisions: T.Decision[] = [];
      let after: string | null = null;
      for (const chunk of wanted) {
        if (!old.has(chunk.id)) {
          decisions.push({ id: chunk.id, action: "add", content: chunk.content, reason, placement: { file: files[id]!, after_chunk: after } });
          delta.nodes.set.push({ id: chunk.id, file: files[id]!, layer, containing_chunk: chunk.role === "root" ? null : id, role: chunk.role });
        }
        after = chunk.id;
      }
      await call(layer + ".create", { ...identity, contextToken: context.context_token, evolution: { protocol: "spec-evolution/1", kind: "apply", decisions, graph: delta,
        ...(layer === "prd" ? { userRequest: context.evolution.original_request } : {}) } });
    };
    await write("prd", p, undefined, [
      { id: p, role: "root", content: spec(p, "Exact file product", "Produce one deterministic value file and verify its complete module behavior.") },
      { id: p + ":value", role: "responsibility", content: spec(p + ":value", "Exact value", "**用户故事:** 作为调用者，我希望获得固定内容的制品文件，以便独立核验完整交付。\n#### 验收标准\n1. WHEN 读取生成文件 THEN 系统 SHALL 返回精确 answer=42 加换行。\n2. WHEN 验证模块 THEN 系统 SHALL 独立执行单元、模块和测试质量判据。") },
      { id: p + ":review", role: "responsibility", content: spec(p + ":review", "Independent review", "**用户故事:** 作为审阅者，我希望核验交付，以便独立确认文件的实际内容。\n#### 验收标准\n1. WHEN 核验制品 THEN 系统 SHALL 提供可比较的文件内容。") },
    ], emptyGraph()); await call("prd.confirm");
    const fd = emptyGraph(); fd.add.push({ src: p, dst: f, rel: "derives" }, { src: p + ":value", dst: f + ":value", rel: "derives" },
      { src: p + ":review", dst: f + ":value", rel: "derives" });
    await write("fsd", f, p, [
      { id: f, role: "root", content: spec(f, "Value module", "Own one deterministic text artifact. No runtime function, service or external API is exported.", true) },
      { id: f + ":value", role: "responsibility", content: spec(f + ":value", "Value file", "Produce fixtures/value.txt with the exact UTF-8 bytes answer=42 followed by LF. No executable API or dependency is exported.", true) },
      { id: f + ":TEST", role: "test", content: spec(f + ":TEST", "Whole value module acceptance", "### 验收标准\n1. WHEN module_scope runs in its own filtered Node test process THEN assert the real artifact is exactly the ten UTF-8 bytes answer=42 followed by LF.\n2. WHEN the module reads the artifact THEN assert its raw bytes remain unchanged and no hidden output is accepted.\n3. The module process must actually pass independently; the unit_value result does not replace module_scope.", true) },
    ], fd);
    const review = await call("fsd.confirm", { reviewContext: true }) as unknown as T.InterfaceReviewContext;
    expect(review.targets).toEqual([]);
    const beforeInspection = bytes(fixture.root);
    const plainInspection = publicData(await client.version.inspect({ version }), "inspect the explicit version");
    expect(plainInspection).toMatchObject({ version, phase: "fsd-creating" });
    expect(plainInspection).not.toHaveProperty("review_context");
    expect(publicData(await client.version.inspect({ version, includeReviewContext: true }), "inspect with interface review context"))
      .toMatchObject({ version, phase: "fsd-creating", review_context: { targets: [] } });
    expect(bytes(fixture.root)).toEqual(beforeInspection);
    const confirmedFsd = await call("fsd.confirm");
    expect(confirmedFsd).toMatchObject({ phase: "fsd-confirm", interface_review: { state: "valid", required_targets: [], valid_targets: [] } });
    const tddChunks = (id: string, body: string, criteria: string): Array<{ id: string; role: "root" | "test"; content: string }> => [
      { id, role: "root", content: spec(id, "Unique artifact contract", body) }, { id: id + ":TEST", role: "test", content: spec(id + ":TEST", "Independent file unit criteria", criteria) },
    ];
    const td = emptyGraph(); td.add.push({ src: f + ":TEST", dst: tests, rel: "details" }); td.artifacts.set.push({ tdd_root: tests, target_file: "tests/scope_value.test.mjs" });
    td.tests.set.push({ test_chunk: tests + ":TEST", kind: "unit", test_tdd_roots: [tests], subjects: [tests], child_tests: [], unit_targets: [], runs: [{ id: "quality_scope", test_tdd_root: tests, scenario_chunk: null }] },
      { test_chunk: f + ":TEST", kind: "module", test_tdd_roots: [tests], subjects: [f + ":value"], child_tests: [], unit_targets: [], runs: [{ id: "module_scope", test_tdd_root: tests, scenario_chunk: tests + ":TEST" }] });
    await write("tdd", tests, f + ":TEST", tddChunks(tests,
      "Generate one Node test artifact at tests/scope_value.test.mjs. Import node:test, node:assert/strict and node:fs. Independently named unit_value and module_scope read ../fixtures/value.txt and require exact answer=42 plus LF. module_scope checks raw bytes remain unchanged after reading. quality_scope independently verifies the assertion accepts the correct value and rejects a different value; all three names are anchored process filters.",
      "### 验收标准\n1. WHEN quality_scope executes THEN assert the actual comparison helper accepts answer=42 plus LF.\n2. WHEN the same helper receives answer=41 plus LF THEN assert it throws rather than reporting success.\n3. quality_scope must actually pass in its own filtered Node test process independently from unit_value and module_scope."), td);
    const vd = emptyGraph(); vd.add.push({ src: f + ":value", dst: value, rel: "details" }); vd.artifacts.set.push({ tdd_root: value, target_file: "fixtures/value.txt" });
    vd.tests.set.push({ test_chunk: value + ":TEST", kind: "unit", test_tdd_roots: [tests], subjects: [value], child_tests: [], unit_targets: [], runs: [{ id: "unit_value", test_tdd_root: tests, scenario_chunk: null }] },
      { test_chunk: f + ":TEST", kind: "module", test_tdd_roots: [tests], subjects: [f + ":value"], child_tests: [], unit_targets: [value + ":TEST"], runs: [{ id: "module_scope", test_tdd_root: tests, scenario_chunk: tests + ":TEST" }] });
    await write("tdd", value, f + ":value", tddChunks(value, "The only output is fixtures/value.txt with exactly ten UTF-8 ASCII bytes answer=42 followed by one LF. No code, API, BOM, extra text or other file is produced.", "### 验收标准\n1. WHEN unit_value reads the actual unique artifact THEN assert its exact bytes equal answer=42 plus LF and its length is ten.\n2. WHEN the artifact is empty, changed or absent THEN the real read or exact comparison must fail.\n3. unit_value must actually pass in its own filtered Node test process; module and quality outcomes cannot substitute for it."), vd);
    const closure = await call("version.inspect", { version }) as unknown as T.VersionInspection & T.EvolutionInspection;
    expect(closure.evolution).toBeDefined();
    const pending = [...new Map(closure.evolution!.pending.filter((item) => item.layer === "tdd").map((item) => [item.root_id, item])).values()];
    expect(pending.every((item) => item.causes.length > 0 && item.causes.every((id) => id === tests + ":TEST" || id === value + ":TEST"))).toBe(true);
    expect(pending.length).toBeLessThanOrEqual(2);
    for (const item of pending) await write("tdd", item.root_id, item.root_id === tests ? f + ":TEST" : f + ":value", [], emptyGraph());
    const tddIntent = { id: value, parent: f + ":value", file: files[value]! };
    const tddDiscussion = publicDiscussion(publicData(await client.tdd.create({ ...tddIntent,
      evolution: { protocol: "spec-evolution/1", kind: "analyze" },
    }), "TDD owner removal discussion"));
    const beforeRemoval = bytes(fixture.root), removeOwner = emptyGraph();
    removeOwner.artifacts.remove.push(value);
    expect(await client.tdd.create({ ...tddIntent, contextToken: tddDiscussion.context_token,
      evolution: { protocol: "spec-evolution/1", kind: "apply", decisions: [], graph: removeOwner },
    })).toMatchObject({ ok: false, code: "MUTATION_CONFLICT", details: { effect: "none", issues: [expect.objectContaining({ chunk_id: value })] } });
    expect(bytes(fixture.root)).toEqual(beforeRemoval);
    await call("tdd.confirm");
    const query = await call("graph.query", { version, target: f + ":value" }) as unknown as T.DepsResult;
    expect(query).toMatchObject({ found: true, target: f + ":value", direction: "both" });
    expect(query.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ src: p + ":value", dst: f + ":value", rel: "derives" }),
      expect.objectContaining({ src: f + ":value", dst: value, rel: "details" }),
    ]));
    expect(await call("graph.query", { version, target: f + ":value", rels: [] })).toMatchObject({ found: true, edges: [] });
    const inbound = await call("graph.query", { version, target: f + ":value", direction: "in", rels: ["derives"] }) as unknown as T.DepsResult;
    expect(inbound).toMatchObject({ direction: "in", edges: expect.arrayContaining([
      expect.objectContaining({ src: p + ":value", dst: f + ":value", rel: "derives" }),
      expect.objectContaining({ src: p + ":review", dst: f + ":value", rel: "derives" }),
    ]) });
    expect(inbound.edges).toHaveLength(2);
    expect(await call("graph.query", { version, target: f + ":value", direction: "out", rels: ["details"], includePendingOrigins: true })).toMatchObject({ direction: "out", edges: [expect.objectContaining({ dst: value, rel: "details" })], pending_origins: [], origin_edges: [] });
    const failureMarker = path.join(fixture.home, "fail-module-scope");
    const outputs: Record<string, string> = { [value]: "answer=42\n", [tests]: [
      "import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';",
      "const target=new URL('../fixtures/value.txt',import.meta.url),expected='answer=42\\n';",
      "const check=x=>assert.equal(x,expected);",
      "test('unit_value',()=>check(fs.readFileSync(target,'utf8')));",
      "test('module_scope',()=>{const before=fs.readFileSync(target);check(before.toString('utf8'));assert.deepEqual(fs.readFileSync(target),before);assert.equal(before.length,10);assert.equal(fs.existsSync(" + JSON.stringify(failureMarker) + "),false,'intentional module failure');});",
      "test('quality_scope',()=>{check(expected);assert.throws(()=>check('answer=41\\n'));});",
    ].join("\n") + "\n" };
    for (const id of [value, tests]) {
      const delivery = await call("delivery.prepare", { version, tddRootId: id }) as unknown as T.MemoryDelivery;
      expect(delivery.tdd_root).toBe(id); expect(delivery.content).toContain(p); expect(delivery.content).toContain(id);
      expect(delivery.bytes).toBe(Buffer.byteLength(delivery.content)); expect(delivery.sha256).toBe(h(delivery.content));
      const target = path.join(fixture.root, delivery.target_file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, outputs[id]!);
      const receipt = await call("generation.registerReceipt", { generationToken: delivery.generation_token }); expect(receipt.artifact_sha256).toBe(h(fs.readFileSync(target)));
    }
    const planRuns = [
      { id: "unit_value", testChunkId: value + ":TEST" }, { id: "module_scope", testChunkId: f + ":TEST" }, { id: "quality_scope", testChunkId: tests + ":TEST" },
    ].map((run, index) => ({ ...run, command: `"${process.execPath}" --test --test-name-pattern="^${run.id}$" "tests/scope_value.test.mjs"`, ...(index === 0 ? {} : { timeoutMs: 20_000, after: [] }) }));
    await call("acceptance.set", { command: "node --test", plan: { protocol: "spec-evolution/1", version, runs: planRuns } });
    const accepted = await call("acceptance.run") as unknown as T.AcceptanceResult;
    expect(accepted).toMatchObject({ ran: true, passed: true, exitCode: 0, layered: { complete: true, uncovered_runs: [] } });
    for (const run of planRuns) expect(accepted.layered!.evidence.filter((item) => item.run_id === run.id)).toHaveLength(1);


    const configured = await call("acceptance.show") as unknown as T.AcceptanceConfigResult;
    expect(configured.layered?.plan?.runs.map((run) => run.id)).toEqual(planRuns.map((run) => run.id));
    expect(configured.layered?.plan?.runs[0]).toMatchObject({ command: planRuns[0]!.command, after: [], timeoutMs: 600000 });
    const assertPassedRuns = (result: T.AcceptanceResult): T.TestEvidence[] => {
      expect(result).toMatchObject({ ran: true, passed: true, exitCode: 0, layered: { complete: true, uncovered_runs: [], uncovered_targets: [] } });
      const expectedRuns = planRuns.map((run) => run.id).sort();
      const evidence = result.layered!.evidence;
      expect(evidence.map((item) => item.run_id).sort()).toEqual(expectedRuns);
      for (const item of evidence) {
        expect(item).toMatchObject({ status: "passed", exit_code: 0, signal: null, reason: null,
          source_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), started_at: expect.any(String), finished_at: expect.any(String), log_ref: null });
        expect(item).not.toHaveProperty("attempt");
      }
      return evidence;
    };
    const standaloneEvidence = assertPassedRuns(accepted);
    const previous = publicData(await client.version.confirm({ version }), "public first final confirmation");
    const previousEvidence = assertPassedRuns(previous.acceptance);
    const standaloneIds = new Set(standaloneEvidence.map((item) => item.evidence_id));
    for (const item of previousEvidence) expect(standaloneIds.has(item.evidence_id)).toBe(false);

    // The test process observes this fixture input outside the project. The
    // configured plan, specifications and governed test artifact stay identical.
    fs.writeFileSync(failureMarker, "fail module once\n", "utf8");
    try {
      expect(await client.version.confirm({ version })).toMatchObject({ ok: false, code: "ACCEPTANCE_FAILED" });
      const failed = publicData(await client.version.inspect({ version }), "failed re-confirmation inspection");
      expect(failed.confirmation.state).toBe("missing");
      expect(failed.acceptance).toMatchObject({ complete: false, evidence: expect.arrayContaining([
        expect.objectContaining({ run_id: "module_scope", status: "failed", exit_code: 1, signal: null, log_ref: null }),
      ]) });
      expect(await client.version.merge({ version })).toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED" });
    } finally {
      fs.rmSync(failureMarker, { force: true });
    }
    const confirmed = publicData(await client.version.confirm({ version }), "public confirmation retry");
    expect(confirmed).toMatchObject({ passed: true, code_result: expect.any(String) });
    const confirmationEvidence = assertPassedRuns(confirmed.acceptance);
    const earlierIds = new Set([...standaloneEvidence, ...previousEvidence].map((item) => item.evidence_id));
    for (const item of confirmationEvidence) expect(earlierIds.has(item.evidence_id)).toBe(false);
    const inspection = publicData(await client.version.inspect({ version }), "confirmed version inspection");
    expect(inspection.confirmation.state).toBe("valid");
    expect(inspection.evolution).toMatchObject({ protocol: "spec-evolution/1", original_request: "Deliver one exact file value with independent unit, module and test-quality acceptance", pending: [] });
    expect(inspection.acceptance?.evidence).toEqual(expect.arrayContaining(confirmationEvidence));
    const merged = await call("version.merge", { version });
    expect(merged).toMatchObject({ git: "committed", tag_created: true });
    expect(git(path.dirname(project.docsRoot), ["rev-parse", "refs/tags/" + version + "^{commit}"])).toBe(git(path.dirname(project.docsRoot), ["rev-parse", "HEAD"]));
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(confirmed.code_result);
    expect(fs.readFileSync(path.join(fixture.root, "fixtures/value.txt"), "utf8")).toBe("answer=42\n");
    const beforeHistoricalRead = bytes(fixture.root);
    const historical = publicData(await client.version.inspect({ version }), "merged version historical inspection");
    expect(historical.phase).toBe("merged");
    expect(historical.acceptance?.evidence).toEqual(expect.arrayContaining(confirmationEvidence));
    expect(bytes(fixture.root)).toEqual(beforeHistoricalRead);
    if (afterMerge !== undefined) await afterMerge(fixture.root, client, p, p + ":value", p + ":review");
  } finally {
    homeSpy.mockRestore(); syncBuiltinESMExports();
    for (const [key, value] of previousEnvironment) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

describe("unit_api_operations", () => {
  it("completes the real public design generation acceptance confirmation and merge flow", async () => {
    await verifyRealNormalLifecycle();
  }, 600_000);
});
