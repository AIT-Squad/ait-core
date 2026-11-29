import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createCoreApi } from "../src/index.js";
import { readPublicGenerationStatus } from "../src/api/read-models.js";
import { executeOperation } from "../src/api/operations.js";
import type { Specs } from "../src/doc-model/schemas.js";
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
    const root = await initialized(), before = bytes(root), result = await executeOperation(root, "governance.getPolicy", undefined);
    expect(result).toMatchObject({ capabilities: { spec_evolution: 1, structured_graph: 1, layered_acceptance: 1, scoped_revert: 1,
      failure_details: 1, interface_review: 1, publication_details: 1, legacy_migration: 1,
      chunk_readiness: 1, context_references: 1, direct_test_artifacts: 1, package_version: expect.any(String) } });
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
