import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createCoreApi } from "../src/api/core.js";
import { executeOperation } from "../src/api/operations.js";
import type * as T from "../src/index.js";
import type { LayerWorkingState } from "../src/versioning/version-manager.js";

const owned = new Set<string>(), version = "v1.0", prd = "[PRD]-consumer", file = "prd/[PRD]-consumer.md";
const request = "Maintain and evolve one coherent product requirement";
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
async function firstPrd(root: string): Promise<void> {
  const context = await analyze(root), graph = emptyGraph();
  graph.nodes.set = [{ id: prd, file, layer: "prd", containing_chunk: null, role: "root" },
    { id: `${prd}:manage`, file, layer: "prd", containing_chunk: prd, role: "responsibility" }];
  const decisions: T.Decision[] = [
    { id: prd, action: "add", reason: "Establish product scope", placement: { file, after_chunk: null },
      content: `<!-- @id:${prd} -->\n## Product requirements\nManage coherent, traceable project requirements.\n` },
    { id: `${prd}:manage`, action: "add", reason: "State the user-visible requirement", placement: { file, after_chunk: prd },
      content: `<!-- @id:${prd}:manage -->\n### Requirement management\n**用户故事:** 作为开发者，我希望维护完整需求，以便持续演进。\n\n#### 验收标准\n1. WHEN 用户提出修改 THEN 系统 SHALL 保留既有需求身份并提供变更分析。\n` },
  ];
  const written = await executeOperation(root, "prd.create", { id: prd, contextToken: context.context_token,
    evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: request, decisions, graph } });
  expect(written).toMatchObject({ mode: "written", evolution: { protocol: "spec-evolution/1" } });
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
  it("requires complete decisions for existing PRD chunks and keeps stable identities", async () => {
    const root = await active(); await firstPrd(root); const context = await analyze(root), before = bytes(root);
    expect(context.evolution.required_decisions.map((decision) => decision.id).sort()).toEqual([prd, `${prd}:manage`].sort());
    const decisions: T.Decision[] = context.evolution.required_decisions.map((item) => ({ id: item.id, action: "keep", before_hash: item.before_hash, reason: "Retain the discussed requirement" }));
    await expect(executeOperation(root, "prd.create", { id: prd, contextToken: "invalid-normal-discussion-token",
      evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: request, decisions, graph: emptyGraph() } })).rejects.toMatchObject({ code: "CONTEXT_TOKEN_INVALID" });
    expect(bytes(root)).toEqual(before);
    await expect(executeOperation(root, "prd.create", { id: prd, contextToken: context.context_token,
      evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: request, decisions: [], graph: emptyGraph() } })).rejects.toMatchObject({ code: "IMPACT_UNRESOLVED" });
    expect(bytes(root)).toEqual(before);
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
  it("exposes capability promises and real package metadata without claiming a migration", async () => {
    const root = await initialized(), before = bytes(root), result = await executeOperation(root, "governance.getPolicy", undefined);
    expect(result).toMatchObject({ capabilities: { spec_evolution: 1, structured_graph: 1, layered_acceptance: 1, scoped_revert: 1,
      failure_details: 1, interface_review: 1, publication_details: 1, legacy_migration: 1, package_version: expect.any(String) } });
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
  it("persists cumulative public pending and advances a lower file's before source only after it actually accepts the latest upstream design", async () => {
    const root = directory(), api = publicClient(root);
    publicData(await api.project.init({ name: "consumer" }), "public project init");
    publicData(await api.version.create({ version }), "public version create");
    const requirement = prd + ":manage", fsd = "[FSD]-consumer", fsdFile = "fsd/" + fsd + ".md";
    const responsibility = fsd + ":manage", moduleTest = fsd + ":TEST";
    const requirementText = (revision: number): string => `<!-- @id:${requirement} -->\n## Requirement management\n` +
      `**用户故事:** 作为开发者，我希望维护完整需求第${revision}次决定，以便持续演进。\n\n` +
      "#### 验收标准\n1. WHEN 用户提出修改 THEN 系统 SHALL 保留既有需求身份并提供变更分析。\n";
    const prdAnalyze = async (client = publicClient(root)) => publicDiscussion(publicData(await client.prd.create({ id: prd,
      evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: request } }), "public PRD discussion"));
    const first = await prdAnalyze(api), prdGraph = emptyGraph();
    prdGraph.nodes.set.push({ id: prd, file, layer: "prd", containing_chunk: null, role: "root" },
      { id: requirement, file, layer: "prd", containing_chunk: prd, role: "responsibility" });
    publicWritten(publicData(await api.prd.create({ id: prd, contextToken: first.context_token,
      evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: request, graph: prdGraph, decisions: [
        { id: prd, action: "add", reason: "Create the complete product boundary", placement: { file, after_chunk: null },
          content: `<!-- @id:${prd} -->\n## Consumer product\nMaintain one complete current product and its real module design.\n` },
        { id: requirement, action: "add", reason: "Create the original accepted user requirement", content: requirementText(0),
          placement: { file, after_chunk: prd } },
      ] } }), "public first PRD apply"));
    publicData(await api.prd.confirm(), "public first PRD confirm");
    const fsdAnalyze = async (client = publicClient(root)) => publicDiscussion(publicData(await client.fsd.create({ id: fsd,
      parent: prd, evolution: { protocol: "spec-evolution/1", kind: "analyze" } }), "public FSD discussion"));
    const firstFsd = await fsdAnalyze(api), fsdGraph = emptyGraph();
    const fsdContents = [
      { id: fsd, role: "root" as const, content: `<!-- @id:${fsd} -->\n## Consumer module\nMaintain the actual whole requirement document and one leaf responsibility.\n### 对外接口\n` },
      { id: responsibility, role: "responsibility" as const, content: `<!-- @id:${responsibility} -->\n## Requirement design\nKeep the current complete requirement as this responsibility's source. No executable public API is exported.\n### 对外接口\n` },
      { id: moduleTest, role: "test" as const, content: `<!-- @id:${moduleTest} -->\n## TEST module acceptance\n1. WHEN requirements change THEN 系统 SHALL retain the actual original and current documents until explicitly accepted.\n### 对外接口\n` },
    ];
    fsdGraph.nodes.set.push(...fsdContents.map((chunk) => ({ id: chunk.id, file: fsdFile, layer: "fsd" as const,
      containing_chunk: chunk.role === "root" ? null : fsd, role: chunk.role })));
    fsdGraph.add.push({ src: prd, dst: fsd, rel: "derives" }, { src: requirement, dst: responsibility, rel: "derives" });
    publicWritten(publicData(await api.fsd.create({ id: fsd, parent: prd, contextToken: firstFsd.context_token,
      evolution: { protocol: "spec-evolution/1", kind: "apply", graph: fsdGraph,
        decisions: fsdContents.map((chunk, index): T.Decision => ({ id: chunk.id, action: "add", reason: "Accept this complete module source",
          content: chunk.content, placement: { file: fsdFile, after_chunk: fsdContents[index - 1]?.id ?? null } })) } }), "public first FSD apply"));
    const stateFile = path.join(root, "project-docs/.meta/spec-lifecycle/" + version + ".json");
    const working = (): LayerWorkingState => JSON.parse(fs.readFileSync(stateFile, "utf8")) as LayerWorkingState;
    const initialSource = working().acceptedFiles.find((entry) => entry.file === fsdFile)!.source;
    expect(working().schema).toBe("ait-layer-current/1");
    const baseReference = working().base;
    const changePrd = async (revision: number, client = publicClient(root)): Promise<T.EvolutionWrittenResult> => {
      const discussion = await prdAnalyze(client);
      expect(discussion.evolution.required_decisions.map((item) => item.id).sort()).toEqual([prd, requirement].sort());
      const decisions = discussion.evolution.required_decisions.map((item): T.Decision => item.id === requirement
        ? { id: item.id, action: "modify", before_hash: item.before_hash, content: requirementText(revision), reason: "Apply this actual complete upstream decision" }
        : { id: item.id, action: "keep", before_hash: item.before_hash, reason: "Retain the exact product root" });
      return publicWritten(publicData(await client.prd.create({ id: prd, contextToken: discussion.context_token,
        evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: request, decisions, graph: emptyGraph() } }), "public changed PRD apply"));
    };
    publicData(await api.prd.revert(), "public upstream reopen");
    await changePrd(1, api);
    const changedTwice = await changePrd(2);
    expect(changedTwice.evolution.pending).toEqual(expect.arrayContaining([expect.objectContaining({ root_id: fsd, file: fsdFile, layer: "fsd" })]));
    const inspection = publicData(await publicClient(root).version.inspect({ version }), "fresh public pending query");
    expect(inspection.evolution?.pending).toEqual(expect.arrayContaining(changedTwice.evolution.pending));
    expect(inspection.evolution?.original_request).toBe(request);
    expect(working().acceptedFiles.find((entry) => entry.file === fsdFile)!.source).toEqual(initialSource);
    publicData(await api.prd.confirm(), "public changed PRD confirmation");
    const beforeReads = bytes(root), delayed = await fsdAnalyze();
    const assertSources = (context: T.EvolutionContext, oldRevision: number, currentRevision: number): void => {
      expect(context.original_request).toBe(request);
      expect(context.scope).toEqual({ root_id: fsd, file: fsdFile, layer: "fsd" });
      expect(context.required_decisions.map((item) => item.id).sort()).toEqual(fsdContents.map((chunk) => chunk.id).sort());
      expect(context.sources.some((source) => source.view === "before" && source.file === file && source.content.includes(requirementText(oldRevision).trim()))).toBe(true);
      expect(context.sources.some((source) => source.view === "current" && source.file === file && source.content.includes(requirementText(currentRevision).trim()))).toBe(true);
      for (const item of context.required_decisions) expect(context.sources.some((source) => source.view === "current" && source.file === fsdFile &&
        source.covered_chunks.some((chunk) => chunk.id === item.id && chunk.hash === item.before_hash))).toBe(true);
      expect(context.relations).toEqual(expect.arrayContaining(fsdGraph.add));
      expect(context.before_relations).toEqual(expect.arrayContaining(fsdGraph.add));
      expect(context.bindings).toEqual({ artifacts: [], tests: [] });
      expect(context.interfaces).toEqual([]); expect(context.before_interfaces).toEqual([]);
      expect(context.dependency_uses).toEqual([]); expect(context.before_dependency_uses).toEqual([]);
      expect(context).not.toHaveProperty("migration");
    };
    assertSources(delayed.evolution, 0, 2);
    expect(bytes(root)).toEqual(beforeReads);
    const retainedDecisions: T.Decision[] = delayed.evolution.required_decisions.map((item) => ({ id: item.id, action: "keep",
      before_hash: item.before_hash, reason: "The complete module explicitly accepts the second upstream design" }));
    const apply = { id: fsd, parent: prd, contextToken: delayed.context_token, evolution: {
      protocol: "spec-evolution/1" as const, kind: "apply" as const, decisions: retainedDecisions, graph: emptyGraph(),
    } };
    const retained = publicWritten(publicData(await api.fsd.create(apply), "public actual downstream acceptance"));
    const acceptedSource = working().acceptedFiles.find((entry) => entry.file === fsdFile)!.source;
    expect(acceptedSource).not.toEqual(initialSource);
    expect(working().pending.filter((issue) => issue.code === "IMPACT_PENDING" && issue.file === fsdFile)).toEqual([]);
    const afterAcceptance = bytes(root);
    expect(await api.fsd.create(apply)).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
    expect(bytes(root)).toEqual(afterAcceptance);
    expect(retained.evolution.decisions).toEqual(retainedDecisions.map(({ id, action }) => ({ id, action })));
    publicData(await api.prd.revert(), "public second upstream reopen");
    await changePrd(3);
    publicData(await api.prd.confirm(), "public third upstream confirmation");
    const latest = await fsdAnalyze();
    assertSources(latest.evolution, 2, 3);
    expect(working().acceptedFiles.find((entry) => entry.file === fsdFile)!.source).toEqual(acceptedSource);
    expect(working().base).toEqual(baseReference);
    expect(fs.existsSync(path.join(root, "project-docs/.meta/spec-lifecycle/v1.0.base.json"))).toBe(false);
    const sourceFile = path.join(root, acceptedSource.path), sourceBytes = fs.readFileSync(sourceFile);
    fs.rmSync(sourceFile); // Deliberate negative fixture; a public read cannot repair this source from history.
    const missing = bytes(root);
    expect(await publicClient(root).fsd.create({ id: fsd, parent: prd,
      evolution: { protocol: "spec-evolution/1", kind: "analyze" } })).toMatchObject({ ok: false, code: "SOURCE_MISSING", details: { effect: "none" } });
    expect(bytes(root)).toEqual(missing);
    fs.writeFileSync(sourceFile, sourceBytes);
    assertSources((await fsdAnalyze()).evolution, 2, 3);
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
async function verifyRealNormalLifecycle(): Promise<void> {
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
  const call = async (operation: string, input?: object): Promise<Record<string, unknown>> =>
    await executeOperation(fixture.root, operation, input) as Record<string, unknown>;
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
      const decisions: T.Decision[] = context.evolution.required_decisions.map((item) => ({ id: item.id, action: "keep", before_hash: item.before_hash, reason }));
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
    ], emptyGraph()); await call("prd.confirm");
    const fd = emptyGraph(); fd.add.push({ src: p, dst: f, rel: "derives" }, { src: p + ":value", dst: f + ":value", rel: "derives" });
    await write("fsd", f, p, [
      { id: f, role: "root", content: spec(f, "Value module", "Own one deterministic text artifact. No runtime function, service or external API is exported.", true) },
      { id: f + ":value", role: "responsibility", content: spec(f + ":value", "Value file", "Produce fixtures/value.txt with the exact UTF-8 bytes answer=42 followed by LF. No executable API or dependency is exported.", true) },
      { id: f + ":TEST", role: "test", content: spec(f + ":TEST", "Whole value module acceptance", "### 验收标准\n1. WHEN module_scope runs in its own filtered Node test process THEN assert the real artifact is exactly the ten UTF-8 bytes answer=42 followed by LF.\n2. WHEN the module reads the artifact THEN assert its raw bytes remain unchanged and no hidden output is accepted.\n3. The module process must actually pass independently; the unit_value result does not replace module_scope.", true) },
    ], fd);
    const review = await call("fsd.confirm", { reviewContext: true }) as unknown as T.InterfaceReviewContext;
    expect(review.targets).toEqual([]);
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
    await call("tdd.confirm");
    const query = await call("graph.query", { version, target: f + ":value" }) as unknown as T.DepsResult;
    expect(query).toMatchObject({ found: true, target: f + ":value", direction: "both" });
    expect(query.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ src: p + ":value", dst: f + ":value", rel: "derives" }),
      expect.objectContaining({ src: f + ":value", dst: value, rel: "details" }),
    ]));
    expect(await call("graph.query", { version, target: f + ":value", rels: [] })).toMatchObject({ found: true, edges: [] });
    expect(await call("graph.query", { version, target: f + ":value", direction: "in", rels: ["derives"] })).toMatchObject({ direction: "in", edges: [expect.objectContaining({ src: p + ":value", dst: f + ":value", rel: "derives" })] });
    expect(await call("graph.query", { version, target: f + ":value", direction: "out", rels: ["details"], includePendingOrigins: true })).toMatchObject({ direction: "out", edges: [expect.objectContaining({ dst: value, rel: "details" })], pending_origins: [], origin_edges: [] });
    const outputs: Record<string, string> = { [value]: "answer=42\n", [tests]: [
      "import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';",
      "const target=new URL('../fixtures/value.txt',import.meta.url),expected='answer=42\\n';",
      "const check=x=>assert.equal(x,expected);",
      "test('unit_value',()=>check(fs.readFileSync(target,'utf8')));",
      "test('module_scope',()=>{const before=fs.readFileSync(target);check(before.toString('utf8'));assert.deepEqual(fs.readFileSync(target),before);assert.equal(before.length,10);});",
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
    for (const evidence of accepted.layered!.evidence) {
      expect(evidence).toMatchObject({ status: "passed", exit_code: 0, signal: null, reason: null,
        source_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), started_at: expect.any(String), finished_at: expect.any(String), log_ref: expect.any(String) });
      expect(evidence).not.toHaveProperty("attempt");
    }
    const confirmed = await call("version.confirm", { version });
    expect(confirmed).toMatchObject({ passed: true, acceptance: { passed: true, exitCode: 0, layered: { complete: true } }, code_result: expect.any(String) });
    const inspection = await call("version.inspect", { version }) as unknown as T.VersionInspection & T.EvolutionInspection;
    expect(inspection.confirmation.state).toBe("valid");
    expect(inspection.evolution).toMatchObject({ protocol: "spec-evolution/1", original_request: "Deliver one exact file value with independent unit, module and test-quality acceptance", pending: [] });
    const merged = await call("version.merge", { version });
    expect(merged).toMatchObject({ git: "committed", tag_created: true });
    expect(git(path.dirname(project.docsRoot), ["rev-parse", "refs/tags/" + version + "^{commit}"])).toBe(git(path.dirname(project.docsRoot), ["rev-parse", "HEAD"]));
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(confirmed.code_result);
    expect(fs.readFileSync(path.join(fixture.root, "fixtures/value.txt"), "utf8")).toBe("answer=42\n");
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
