import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createCoreApi } from "../src/index.js";
import { projectAcceptanceStatus, readPublicGenerationStatus } from "../src/api/read-models.js";
import { executeOperation } from "../src/api/operations.js";
import type { Specs } from "../src/doc-model/schemas.js";
import { readAcceptanceView, type AcceptanceView, type Evidence, type NormalizedPublicAcceptancePlan } from "../src/evidence/acceptance.js";
import { configureAcceptanceWithObservation } from "../src/evidence/acceptance-planning.js";
import * as Generation from "../src/orchestration/generation-receipts.js";
import * as Snapshot from "../src/specgraph/snapshot.js";
import * as Versioning from "../src/versioning/version-manager.js";
import type * as T from "../src/index.js";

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
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith("ait-api-dispatch-")) throw new Error("Unsafe dispatch fixture cleanup");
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

function publicWritten(result: T.DocumentResult): T.EvolutionWrittenResult {
  if (result.mode !== "written" || result.evolution === undefined) throw new Error("Expected the complete public written evolution result");
  return result as T.EvolutionWrittenResult;
}

describe("unit_api_reads", () => {
  it("ordinary status/list/graph/policy queries preserve every formal byte", async () => {
    const root = await active(), before = bytes(root);
    for (const [operation, input] of [["version.list", undefined], ["version.status", { version }], ["version.inspect", { version }],
      ["graph.export", {}], ["search.baselineSummary", {}], ["governance.getPolicy", undefined]] as const) await executeOperation(root, operation, input);
    const client = publicClient(root);
    expect(publicData(await client.graph.export(), "legal empty baseline graph")).toMatchObject({ specs: [], edges: [] });
    expect(publicData(await client.graph.export({ version }), "legal empty active graph")).toMatchObject({ specs: [], edges: [] });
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
    expect(fs.existsSync(plan)).toBe(false);
    fs.mkdirSync(path.dirname(plan), { recursive: true });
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
  it("projects a saved direct TEST plan from its graph identity and observed acceptance view", async () => {
    const root = await active(), api = publicClient(root);
    await firstPrd(root);
    publicData(await api.prd.confirm(), "confirm requirements for the acceptance projection");

    const fsd = "[FSD]-consumer", responsibility = fsd + ":file", moduleTest = fsd + ":TEST";
    const tdd = "[TDD]-consumer_file", unitTest = tdd + ":TEST";
    const moduleTarget = "tests/consumer.module.mjs", unitTarget = "tests/consumer.unit.mjs", sourceTarget = "src/consumer.mjs";
    const moduleBytes = "module_bytes", moduleState = "module_state", unitFile = "unit_file";
    const fileExecution = { select: "file" } as const;
    const groupExecution: NonNullable<T.AcceptanceStatus["required_runs"][number]["execution"]> = {
      select: { group: "state" }, after: [{ test: moduleTest, run: moduleBytes }], prepare: ["build"], timeoutMs: 10_000,
    };
    const writeDesign = async (layer: "fsd" | "tdd", id: string, parent: string, graph: T.GraphChanges,
      chunks: { id: string; role: T.NodeInput["role"]; content: string }[]): Promise<void> => {
      const destination = layer + "/" + id + ".md";
      const intent = { id, parent, file: destination };
      const analysis = publicDiscussion(publicData(await api[layer].create({ ...intent,
        evolution: { protocol: "spec-evolution/1", kind: "analyze" },
      }), "analyze " + id));
      const decisions = chunks.map((chunk, index): T.Decision => {
        graph.nodes.set.push({ id: chunk.id, file: destination, layer,
          containing_chunk: chunk.role === "root" ? null : id, role: chunk.role });
        return { id: chunk.id, action: "add", reason: "Define the acceptance projection fixture",
          content: "<!-- @id:" + chunk.id + " -->\n" + chunk.content + (layer === "fsd" ? "### 对外接口\n" : ""),
          placement: { file: destination, after_chunk: chunks[index - 1]?.id ?? null } };
      });
      publicWritten(publicData(await api[layer].create({ ...intent, contextToken: analysis.context_token,
        evolution: { protocol: "spec-evolution/1", kind: "apply", decisions, graph },
      }), "apply " + id));
    };
    const moduleCoverage: T.TestBinding = { test_chunk: moduleTest, kind: "module", subjects: [responsibility],
      test_tdd_roots: [], child_tests: [], unit_targets: [], runs: [
        { id: moduleBytes, scenario_chunk: responsibility, execution: fileExecution },
        { id: moduleState, scenario_chunk: moduleTest, execution: groupExecution },
      ] };
    const moduleGraph = emptyGraph();
    moduleGraph.add.push({ src: prd, dst: fsd, rel: "derives" });
    moduleGraph.artifacts.set.push({ owner_chunk: moduleTest, target_file: moduleTarget });
    moduleGraph.tests.set.push(moduleCoverage);
    await writeDesign("fsd", fsd, prd, moduleGraph, [
      { id: fsd, role: "root", content: "## Consumer module\nProduce and verify the consumer file.\n" },
      { id: responsibility, role: "responsibility", content: "## File content\nProduce deterministic consumer bytes.\n" },
      { id: moduleTest, role: "test", content: "## TEST module\n1. Verify the file bytes.\n2. Verify its public observation.\n" },
    ]);
    publicData(await api.fsd.confirm(), "confirm the module and its TEST");
    const fileGraph = emptyGraph();
    fileGraph.add.push({ src: responsibility, dst: tdd, rel: "details" });
    fileGraph.artifacts.set.push({ owner_chunk: tdd, target_file: sourceTarget }, { owner_chunk: unitTest, target_file: unitTarget });
    fileGraph.tests.set.push(
      { test_chunk: unitTest, kind: "unit", subjects: [tdd], test_tdd_roots: [], child_tests: [], unit_targets: [],
        runs: [{ id: unitFile, scenario_chunk: null, execution: fileExecution }] },
      { ...moduleCoverage, unit_targets: [unitTest] },
    );
    await writeDesign("tdd", tdd, responsibility, fileGraph, [
      { id: tdd, role: "root", content: "## Consumer file\nReturn the fixed consumer value.\n" },
      { id: unitTest, role: "test", content: "## TEST file\n1. Verify the exact fixed value.\n" },
    ]);
    publicData(await api.tdd.confirm(), "confirm the direct file and unit TEST bindings");
    for (const target of [sourceTarget, unitTarget, moduleTarget]) {
      const targetPath = path.join(root, target);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, "// " + target + "\n", "utf8");
    }

    const project = { cwd: root, docsRoot: path.join(root, "project-docs", "docs"), metaRoot: path.join(root, "project-docs", ".meta") };
    const command = "node --version", timeoutMs = 600000;
    const publicPlan = { protocol: "spec-evolution/1", version, runs: [
      { id: unitFile, testChunkId: unitTest, command, after: [], timeoutMs },
      { id: moduleBytes, testChunkId: moduleTest, command, after: [], timeoutMs },
      { id: moduleState, testChunkId: moduleTest, command, after: [moduleBytes], timeoutMs },
    ] } satisfies NormalizedPublicAcceptancePlan;
    const registered = await configureAcceptanceWithObservation({ project, command, publicPlan });
    if (!registered.ok) throw new Error(registered.code + ": " + registered.error);
    const { observation, savedView } = registered.data;
    if (!("view" in observation) || savedView === undefined || savedView.plan === null) {
      throw new Error("Expected the registered acceptance plan and its indexed observation");
    }
    const { graphSchema } = observation.view.graph;
    if (graphSchema !== "ait-specgraph/2") throw new Error("Expected the graph's direct TEST format");
    expect(observation.view.documents).toEqual([]);
    expect(savedView.scope.targets.map(({ id, targetFile }) => ({ id, targetFile }))).toEqual([
      { id: moduleTest, targetFile: moduleTarget }, { id: unitTest, targetFile: unitTarget },
    ]);

    const before = bytes(root);
    const snapshot = await Snapshot.readSpecSnapshot({ project, version: { kind: "version", id: version } });
    if (!snapshot.ok) throw new Error(snapshot.code + ": " + snapshot.error);
    expect(snapshot.data.graphSchema).toBe(graphSchema);
    const fullView = await readAcceptanceView({ project, version });
    if (!fullView.ok) throw new Error(fullView.code + ": " + fullView.error);
    const status = projectAcceptanceStatus(savedView, { graphSchema }, false);
    expect(status).toStrictEqual(projectAcceptanceStatus(fullView.data, snapshot.data, false));
    expect(publicData(await api.acceptance.show(), "show the explicit plan on a direct TEST graph").layered).toStrictEqual(status);
    expect(publicData(await api.version.inspect({ version }), "inspect the direct graph in explicit mode").acceptance).toStrictEqual(status);
    const requiredRuns = [
      { id: moduleBytes, test_chunk: moduleTest, scenario_chunk: responsibility },
      { id: moduleState, test_chunk: moduleTest, scenario_chunk: moduleTest },
      { id: unitFile, test_chunk: unitTest, scenario_chunk: null },
    ];
    expect(status).toStrictEqual({ protocol: "spec-evolution/1", version, plan_fingerprint: savedView.plan.fingerprint,
      required_targets: [moduleTest, unitTest], required_runs: requiredRuns,
      uncovered_targets: [moduleTest, unitTest], uncovered_runs: [moduleBytes, moduleState, unitFile],
      plan: { ...publicPlan, runs: [publicPlan.runs[0], { ...publicPlan.runs[1], after: [unitFile] },
        { ...publicPlan.runs[2], after: [moduleBytes, unitFile] }] }, evidence: [], complete: false,
    });

    // Model two observed outcomes at the unit boundary without executing the configured commands.
    const plan = savedView.plan;
    const runFingerprint = (id: string): string => {
      const fingerprint = plan.runFingerprints.find(run => run.runId === id)?.fingerprint;
      if (fingerprint === undefined) throw new Error("The registered plan lacks a fingerprint for " + id);
      return fingerprint;
    };
    const passed: Evidence = { id: "unit-file-passed", planId: plan.id, runId: unitFile, target: unitTest,
      status: "passed", sourceFingerprint: runFingerprint(unitFile), startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:01.000Z", exitCode: 0, signal: null, reason: null, logRef: null };
    const notRun: Evidence = { id: "module-state-not-run", planId: plan.id, runId: moduleState,
      target: moduleTest, status: "not-run", sourceFingerprint: runFingerprint(moduleState), startedAt: null, finishedAt: null,
      exitCode: null, signal: null, reason: "Prerequisite did not pass", logRef: null };
    const evidence = [passed, notRun];
    const observedStatus = projectAcceptanceStatus({ ...savedView, evidence }, { graphSchema }, false);
    expect(observedStatus).toStrictEqual(projectAcceptanceStatus({ ...fullView.data, evidence }, snapshot.data, false));
    expect(observedStatus).toStrictEqual({ ...status, uncovered_targets: [moduleTest], uncovered_runs: [moduleBytes, moduleState],
      evidence: [
        { evidence_id: passed.id, plan_id: plan.id, run_id: unitFile, test_chunk: unitTest, status: "passed",
          source_fingerprint: passed.sourceFingerprint, started_at: passed.startedAt, finished_at: passed.finishedAt,
          exit_code: 0, signal: null, reason: null, log_ref: null },
        { evidence_id: notRun.id, plan_id: plan.id, run_id: moduleState, test_chunk: moduleTest, status: "not_run",
          source_fingerprint: notRun.sourceFingerprint, started_at: null, finished_at: null,
          exit_code: null, signal: null, reason: notRun.reason, log_ref: null },
      ],
    });
    expect(bytes(root)).toEqual(before);

    const graphRequiredRuns = [
      { ...requiredRuns[0]!, file: moduleTarget, execution: fileExecution },
      { ...requiredRuns[1]!, file: moduleTarget, execution: groupExecution },
      { ...requiredRuns[2]!, file: unitTarget, execution: fileExecution },
    ];
    const runner: NonNullable<T.AcceptanceSetInput["runner"]> = {
      protocol: "ait-test-runner/1", file: ["node", "--test", "{file}"], timeoutMs: 30_000,
      group: ["node", "--test", "--test-name-pattern", "{group}", "{file}"],
      prepare: { build: ["node", "--check", sourceTarget] },
    };
    const pending = publicData(await api.acceptance.set({ runner }), "configure a runner without a session or group discovery");
    const beforePendingReads = bytes(root);
    expect(pending.layered).toStrictEqual({ ...status, plan_fingerprint: null, plan: null, required_runs: graphRequiredRuns });
    expect(publicData(await api.acceptance.show(), "show the incomplete runner configuration")).toStrictEqual(pending);
    expect(publicData(await api.version.inspect({ version }), "inspect the incomplete runner configuration").acceptance)
      .toStrictEqual(pending.layered);
    const pendingView = await readAcceptanceView({ project, version });
    if (!pendingView.ok) throw new Error(pendingView.code + ": " + pendingView.error);
    const issueForRun = (run: string, reason: string) => expect.objectContaining({
      code: "ACCEPTANCE_RUN_NOT_CONFIGURED", severity: "block", chunk: moduleTest,
      file: "fsd/" + fsd + ".md", field: "runs." + run,
      message: expect.stringContaining("run " + run + " (" + moduleTarget + "): " + reason),
    });
    expect(pendingView.data.check.issues).toEqual(expect.arrayContaining([
      issueForRun(moduleBytes, "requires acceptance_runner.session"),
      issueForRun(moduleState, "requires acceptance_runner.session"),
      issueForRun(moduleState, "requires acceptance_runner.list for group state"),
    ]));
    expect(bytes(root)).toEqual(beforePendingReads);

    // This fixture observes planning only. Its command templates deliberately differ.
    const sessionArgs = ["node", "--test", "--test-reporter=tap"];
    const sessionRunner = { ...runner, list: ["node", "--test", "{file}"], session: [...sessionArgs, "{file}"] };
    const configured = publicData(await api.acceptance.set({ runner: sessionRunner }), "configure the shared test-file command");
    const beforeConfiguredReads = bytes(root);
    expect(configured.layered).toStrictEqual({ ...status, plan_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      required_runs: graphRequiredRuns, plan: { protocol: "spec-evolution/1", version, runs: [
        { id: unitFile, testChunkId: unitTest, argv: ["node", "--test", unitTarget], after: [], timeoutMs: 30_000 },
        { id: moduleBytes, testChunkId: moduleTest, argv: [...sessionArgs, moduleTarget], after: [unitFile], timeoutMs: 30_000 },
        { id: moduleState, testChunkId: moduleTest, argv: [...sessionArgs, moduleTarget],
          after: [moduleBytes, unitFile], timeoutMs: 10_000 },
      ] } });
    expect(publicData(await api.acceptance.show(), "show the current graph runner")).toStrictEqual(configured);
    expect(publicData(await api.version.inspect({ version }), "inspect the current graph runner").acceptance)
      .toStrictEqual(configured.layered);

    const currentView = await readAcceptanceView({ project, version });
    if (!currentView.ok) throw new Error(currentView.code + ": " + currentView.error);
    expect(projectAcceptanceStatus(currentView.data, { graphSchema }, true)).toStrictEqual(configured.layered);
    expect(projectAcceptanceStatus(currentView.data, snapshot.data, true)).toStrictEqual(configured.layered);
    const currentPlan = currentView.data.plan;
    if (currentPlan === null) throw new Error("Expected the current graph runner's observed plan");
    for (const { cwd, executable } of [
      { cwd: "/home/developer/project with spaces", executable: "/opt/node/bin/node" },
      { cwd: "C:/Dev/project with spaces", executable: "C:/Program Files/nodejs/node.exe" },
    ]) {
      const hosted = { ...currentView.data, plan: { ...currentPlan,
        runs: currentPlan.runs.map((run) => ({ ...run, command: { ...run.command, cwd, executable } })) } };
      expect(projectAcceptanceStatus(hosted, { graphSchema }, true)).toStrictEqual(configured.layered);
    }
    expect(bytes(root)).toEqual(beforeConfiguredReads);
  }, 120_000);

  it("uses the historical test TDD root for a legacy graph and diagnoses a missing mapping", () => {
    const root = directory();
    const project = { cwd: root, docsRoot: path.join(root, "project-docs", "docs"), metaRoot: path.join(root, "project-docs", ".meta") };
    const owner = "[FSD]-consumer:TEST", testTddRoot = "[TDD]-consumer_check", testTdd = "tdd/" + testTddRoot + ".md";
    const content = "<!-- @id:" + testTddRoot + " -->\n## Historical test TDD\n";
    const revision = createHash("sha256").update(content).digest("hex");
    const ref = { kind: "version", id: version } as const;
    const snapshot: Specs.Snapshot = { profile: "spec-evolution/1", project, version: ref, revision, chunks: [
      { id: testTddRoot, file: testTdd, layer: "tdd", role: "root", containingChunk: null, title: "Historical test TDD",
        content, summary: null, startLine: 1, source: { file: testTdd, chunk: testTddRoot, version: ref, sha256: revision } },
    ], documents: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [], retiring: [] };
    const run = { id: "legacy_file", testTdd, scenario: testTddRoot + ":check" };
    const view: AcceptanceView = { version, command: null, plan: null, publicPlan: null, mode: "historical", evidence: [],
      check: { passed: false, issues: [], fingerprint: revision },
      scope: { revision, pending: [], targets: [{ id: owner, ownerFile: "fsd/[FSD]-consumer.md", kind: "module",
        subjectChunks: [], testTdds: [testTdd], childTests: [], unitTargets: [], requiredRuns: [run] }] },
    };
    expect(projectAcceptanceStatus(view, snapshot)).toStrictEqual({ protocol: "spec-evolution/1", version,
      plan_fingerprint: null, required_targets: [owner], uncovered_targets: [owner],
      required_runs: [{ id: run.id, test_chunk: owner, test_tdd_root: testTddRoot, scenario_chunk: run.scenario }],
      uncovered_runs: [run.id], plan: null, evidence: [], complete: false,
    });
    expect(() => projectAcceptanceStatus(view, { ...snapshot, chunks: [] })).toThrow(
      expect.objectContaining({ code: "SOURCE_INVALID", message: "Test TDD file has no unique root: " + testTdd }),
    );
  });

  it("reports current file drift separately from an immutable historical receipt", async () => {
    const root = await active();
    const docsRoot = path.join(root, "project-docs", "docs");
    const project = { cwd: root, docsRoot, metaRoot: path.join(root, "project-docs", ".meta") };
    const ref = { kind: "version", id: version } as const;
    const snapshotResult = await Snapshot.readMutationSnapshot({ project, version: ref });
    if (!snapshotResult.ok) throw new Error(snapshotResult.error);
    const current = snapshotResult.data;
    const versionResult = await Versioning.readVersionSnapshot({ project, version });
    if (!versionResult.ok) throw new Error(versionResult.error);
    const versionState = versionResult.data;
    const tdd = "[TDD]-artifact", owner = tdd + ":TEST", ownerFile = "tdd/" + tdd + ".md";
    const target = "tests/artifact.unit.mjs", absolute = path.join(root, target);
    const original = "// bytes bound to the historical receipt\n", changed = original + "// current edit 雪\n";
    const digest = (content: string): string => createHash("sha256").update(content).digest("hex");
    const receiptHash = digest(original);
    const historical: Specs.Snapshot = { ...current.semantic, graphSchema: "ait-specgraph/2",
      artifacts: [{ owner, target }],
      chunks: [...current.semantic.chunks,
        { id: tdd, file: ownerFile, layer: "tdd", role: "root", containingChunk: null, title: "Artifact", content: "## Artifact\n",
          summary: null, startLine: 1, source: { file: ownerFile, chunk: tdd, version: ref, sha256: digest("## Artifact\n") } },
        { id: owner, file: ownerFile, layer: "tdd", role: "test", containingChunk: tdd, title: "TEST", content: "## TEST\n",
          summary: null, startLine: 2, source: { file: ownerFile, chunk: owner, version: ref, sha256: digest("## TEST\n") } }],
    };
    const identity = { owner, ownerFile, target, version: ref, artifactAction: "write", active: true,
      createdAt: versionState.createdAt } as const;
    const records: Generation.Records = {
      deliveries: [{ ...identity, id: "fixture-delivery", sourceRevision: historical.revision, contextSha256: historical.revision,
        beforeArtifactSha256: null, beforeRestoreRef: "fixture-before" }],
      receipts: [{ ...identity, id: "fixture-receipt", deliveryId: "fixture-delivery", artifactSha256: receiptHash }],
      reuses: [], check: { passed: true, issues: [], fingerprint: historical.revision },
      ledger: { project, version, kind: "generation", records: [], invalidations: [], activeIds: [],
        index: { path: "project-docs/.meta/evidence/generation/index.json", before: { state: "absent" } },
        fingerprint: historical.revision },
    };
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, original, "utf8");

    // Supply the validated historical facts at the unit boundary and read the working file from disk.
    const versionRead = vi.spyOn(Versioning, "readVersionSnapshot").mockResolvedValue({ ok: true,
      data: { ...versionState, phase: "merged", mergedAt: versionState.createdAt } });
    const finalRead = vi.spyOn(Versioning, "readFinalAcceptanceSources").mockResolvedValue({ ok: true, data: {
      version, instanceId: "fixture-instance", snapshot: { ...current, semantic: historical },
      acceptance: { ran: false, passed: true, exitCode: null, evidence: [], changedFiles: [], issues: [] },
    } });
    const generationRead = vi.spyOn(Generation, "readGenerationRecords").mockResolvedValue({ ok: true, data: records });
    try {
      const cases = [
        { write: () => {}, artifactState: "loaded", artifactHash: receiptHash, finding: null },
        { write: () => fs.writeFileSync(absolute, changed, "utf8"), artifactState: "loaded", artifactHash: digest(changed),
          finding: "GENERATION_ARTIFACT_CHANGED" },
        { write: () => fs.unlinkSync(absolute), artifactState: "absent", artifactHash: null, finding: "GENERATION_ARTIFACT_MISSING" },
        { write: () => fs.mkdirSync(absolute), artifactState: "unreadable", artifactHash: null, finding: "GENERATION_ARTIFACT_UNREADABLE" },
      ];
      for (const { write, artifactState, artifactHash, finding } of cases) {
        write();
        const before = bytes(root);
        const status = await readPublicGenerationStatus(project, { version, ownerChunkId: owner });
        expect(status).toMatchObject({ version, items: [{ owner_chunk_id: owner, owner_file: ownerFile, owner_kind: "tdd-test",
          target_file: target, delivery_present: true, receipt_present: true, artifact_state: artifactState,
          artifact_sha256: artifactHash, receipt_artifact_sha256: receiptHash }] });
        expect(status.items[0]!.findings.map(({ code }) => code)).toEqual(finding === null ? [] : [finding]);
        expect(generationRead).toHaveBeenLastCalledWith({ project, version: ref, mode: "historical", target });
        expect(bytes(root)).toEqual(before);
      }
    } finally {
      generationRead.mockRestore();
      finalRead.mockRestore();
      versionRead.mockRestore();
    }
  }, 120_000);
  it("exposes capability promises and real package metadata without claiming a migration", async () => {
    const root = await initialized(), before = bytes(root);
    const result = await publicClient(root).governance.getPolicy();
    expect(result).toMatchObject({ ok: true, data: { capabilities: {
      spec_evolution: 1, structured_graph: 1, layered_acceptance: 1, scoped_revert: 1,
      failure_details: 1, interface_review: 1, publication_details: 1, legacy_migration: 1,
      chunk_readiness: 1, context_references: 1, model_input: 1, direct_test_artifacts: 1, graph_test_execution: 1,
      package_version: expect.any(String),
    } } });
    expect(result).not.toHaveProperty("data.migration");
    expect(bytes(root)).toEqual(before);
  }, 120_000);
  it("reports an unreadable stored graph through public export without replacing its bytes", async () => {
    const root = await initialized(), api = publicClient(root);
    const graph = path.join(root, "project-docs", ".meta", "specgraph.yaml");
    expect(fs.existsSync(graph)).toBe(true);
    fs.writeFileSync(graph, "specs: [broken\n", "utf8");
    const before = bytes(root);
    expect(await api.graph.export()).toMatchObject({ ok: false, code: "GRAPH_UNREADABLE",
      details: { effect: "none", issues: [expect.objectContaining({ file: "project-docs/.meta/specgraph.yaml" })] } });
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
