import { describe, expect, it } from "vitest";
import path from "node:path";
import ts from "typescript";
import { createCoreApi } from "ait-core";
import type { AcceptanceSetInput, ApiResult, Decision, DocLayer, GraphChanges, NodeInput, ReferencedContext, ReferencedDiscussion, TextRef } from "ait-core";
import { withLifecycleWorkspace, writeFile } from "./fixtures/lifecycle.js";
import {
  isDeclarationFile,
  isWithinDirectory,
  resolveAitDeclarationEntry,
  withTypeScriptConsumer,
} from "./fixtures/typescript-consumer.js";

const declarationEntry = resolveAitDeclarationEntry(import.meta.url);

function expectCoreApiDeclaration(program: ts.Program, packageDirectory: string): void {
  const tree = program.getSourceFile(path.join(packageDirectory, "api", "types.d.ts"));
  if (tree === undefined) throw new Error("Public declaration closure was not loaded");
  const core = tree.statements.find((node) => ts.isInterfaceDeclaration(node) && node.name.text === "CoreApi");
  if (core === undefined) throw new Error("CoreApi declaration is missing");
}

function publicData<T extends object>(result: ApiResult<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.data;
}

function versionedTestGraph(): GraphChanges {
  return {
    nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
    tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] },
  };
}

function clientAt(cwd: string): ReturnType<typeof createCoreApi> {
  const previous = process.cwd();
  process.chdir(cwd);
  try { return createCoreApi(); } finally { process.chdir(previous); }
}

async function expectRunRoundTrip(historical: boolean): Promise<void> {
  await withLifecycleWorkspace(async ({ project }) => {
    const api = clientAt(project.cwd);
    const version = historical ? "v1.0" : "v1.1";
    const protocol = "spec-evolution/1" as const;
    const userRequest = "Return a stable plain-text value and verify its exact contents.";
    const prd = "[PRD]-contracts", requirement = prd + ":value";
    const fsd = "[FSD]-contracts", responsibility = fsd + ":value", moduleTest = fsd + ":TEST";
    const tdd = "[TDD]-contracts", unitTest = tdd + ":TEST";
    const testTdd = "[TDD]-contracts_tests", testTddTest = testTdd + ":TEST";
    const fsdFile = `fsd/${fsd}.md`, tddFile = `tdd/${tdd}.md`, testTddFile = `tdd/${testTdd}.md`;
    const moduleFile = "tests/api-types.test.ts", unitFile = "tests/api-types.unit.test.ts";
    const valueFile = "fixtures/contracts.txt";
    const moduleRunId = "module-api-contracts-api_types_tests", unitRunId = "unit-api_types";
    const qualityRunId = "quality-api_types_tests";
    const group = "module_api_contracts_api_types_tests";
    const originalRun = { id: moduleRunId, test_tdd_root: testTdd, scenario_chunk: testTddTest };
    const execution = { select: { group }, after: [{ test: moduleTest, run: qualityRunId }], timeoutMs: 12_000 };
    const currentRun = { id: moduleRunId, scenario_chunk: null, execution };
    const qualityRun = { id: qualityRunId, scenario_chunk: null, execution: { select: { group: "quality_api_types_tests" } } };
    const moduleCoverage = { test_chunk: moduleTest, kind: "module" as const, subjects: [responsibility], child_tests: [] };
    const unitCoverage = { test_chunk: unitTest, kind: "unit" as const, subjects: [tdd], child_tests: [], unit_targets: [] };
    const target = (file: string) => '```yaml\ntarget_file: "' + file + '"\n```\n\n';

    async function writeDesign(layer: DocLayer, id: string, parent: string | undefined, graph: GraphChanges,
      chunks: [string, NodeInput["role"], string, string][]): Promise<void> {
      const file = `${layer}/${id}.md`;
      const intent = { id, file, ...(parent === undefined ? {} : { parent }) };
      const analysis = { protocol, kind: "analyze" as const };
      const context = publicData(await (layer === "prd"
        ? api.prd.create({ ...intent, evolution: { ...analysis, userRequest } })
        : api[layer].create({ ...intent, evolution: analysis })));
      if (context.mode !== "discussion-context") throw new Error("Expected a specification discussion");
      const decisions: Decision[] = chunks.map(([chunk, role, title, text], index) => {
        graph.nodes.set.push({ id: chunk, file, layer, role, containing_chunk: role === "root" ? null : id });
        return {
          id: chunk, action: "add", reason: "Specify the value and its independent verification.",
          placement: { file, after_chunk: chunks[index - 1]?.[0] ?? null },
          content: `<!-- @id:${chunk} -->
## ${title}
${text}
${layer === "fsd" ? "### 对外接口\n" : ""}`,
        };
      });
      const input = { ...intent, contextToken: context.context_token };
      const evolution = { protocol, kind: "apply" as const, graph, decisions };
      const applied = await (layer === "prd"
        ? api.prd.create({ ...input, evolution: { ...evolution, userRequest } })
        : api[layer].create({ ...input, evolution }));
      expect(publicData(applied)).toMatchObject({ mode: "written" });
    }

    publicData(await api.project.init({ name: "api_contracts" }));
    if (historical) {
      // Seed the empty legacy envelope, then build its tested bindings through the public API.
      writeFile(project.cwd, "project-docs/.meta/specgraph.yaml", JSON.stringify({
        artifacts: [], dependencyUses: [], edges: [], interfaceExports: [], nodes: [], schema: "ait-specgraph/1", testCoverage: [],
      }) + "\n");
    }
    expect(publicData(await api.version.create({ version })).graph_schema).toBe(historical ? "ait-specgraph/1" : "ait-specgraph/2");
    if (!historical) {
      const singleRunConfiguration = {
        runner: {
          protocol: "ait-test-runner/1",
          file: ["node", "--test", "{file}"],
          group: ["node", "--test", "--test-name-pattern", "{groupPattern}", "{file}"],
          list: ["node", "{file}", "--list-groups"],
        },
      } satisfies AcceptanceSetInput;
      const sessionConfiguration = {
        runner: { ...singleRunConfiguration.runner, session: ["node", "{file}", "--session"] },
      } satisfies AcceptanceSetInput;
      publicData(await api.acceptance.set(sessionConfiguration));
    }
    await writeDesign("prd", prd, undefined, versionedTestGraph(), [
      [prd, "root", "Plain-text value", userRequest],
      [requirement, "responsibility", "Exact contents", "**用户故事:** 作为调用方，我希望读取固定文本，以便核对结果。\n#### 验收标准\n1. WHEN 读取文件 THEN 系统 SHALL 返回 `value` 与换行。"],
    ]);
    publicData(await api.prd.confirm());
    const fsdGraph = versionedTestGraph();
    fsdGraph.add.push({ src: prd, dst: fsd, rel: "derives" });
    if (!historical) {
      fsdGraph.artifacts.set.push({ owner_chunk: moduleTest, target_file: moduleFile });
      fsdGraph.tests.set.push({ ...moduleCoverage, unit_targets: [], test_tdd_roots: [],
        runs: [currentRun, qualityRun] });
    }
    const criteria = "#### 验收标准\n1. WHEN the generated file is read THEN its complete text SHALL be `value` followed by LF.";
    await writeDesign("fsd", fsd, prd, fsdGraph, [
      [fsd, "root", "Text module", "Provide a plain-text file. The module exports no callable interface."],
      [responsibility, "responsibility", "Exact value", "Write the confirmed value followed by LF."],
      [moduleTest, "test", "Independent module test", (historical ? "" : target(moduleFile)) + criteria],
    ]);
    publicData(await api.fsd.confirm());

    if (historical) {
      const tests = versionedTestGraph();
      tests.add.push({ src: moduleTest, dst: testTdd, rel: "details" });
      tests.artifacts.set.push({ tdd_root: testTdd, target_file: moduleFile });
      tests.tests.set.push({ test_chunk: testTddTest, kind: "unit", subjects: [testTdd], child_tests: [], unit_targets: [],
        test_tdd_roots: [testTdd], runs: [{ id: qualityRunId, test_tdd_root: testTdd, scenario_chunk: null }] },
      { ...moduleCoverage, unit_targets: [], test_tdd_roots: [testTdd], runs: [originalRun] });
      await writeDesign("tdd", testTdd, moduleTest, tests, [
        [testTdd, "root", "Historical verification file", target(moduleFile) + "Verify the exact text through independent unit and module runs."],
        [testTddTest, "test", "Legacy test criteria", criteria],
      ]);
    }
    const tddGraph = versionedTestGraph();
    tddGraph.add.push({ src: responsibility, dst: tdd, rel: "details" });
    tddGraph.artifacts.set.push(historical ? { tdd_root: tdd, target_file: valueFile } : { owner_chunk: tdd, target_file: valueFile });
    if (!historical) tddGraph.artifacts.set.push({ owner_chunk: unitTest, target_file: unitFile });
    tddGraph.tests.set.push(historical ? {
      ...unitCoverage, test_tdd_roots: [testTdd], runs: [{ id: unitRunId, test_tdd_root: testTdd, scenario_chunk: null }],
    } : {
      ...unitCoverage, test_tdd_roots: [], runs: [{ id: unitRunId, scenario_chunk: null, execution: { select: "file" } }],
    }, historical ? { ...moduleCoverage, unit_targets: [unitTest], test_tdd_roots: [testTdd], runs: [originalRun] }
      : { ...moduleCoverage, unit_targets: [unitTest], test_tdd_roots: [], runs: [currentRun, qualityRun] });
    await writeDesign("tdd", tdd, responsibility, tddGraph, [
      [tdd, "root", "Value file", target(valueFile) + "Write one exact UTF-8 line."],
      [unitTest, "test", "Unit test", (historical ? "" : target(unitFile)) + criteria],
    ]);

    const graph = publicData(await api.graph.export({ version }));
    const spec = (id: string) => graph.specs.find(({ chunk_id }) => chunk_id === id);
    expect(spec(moduleTest)).toMatchObject({ file: fsdFile, metadata: { role: "test", containingChunk: fsd } });
    expect(spec(moduleTest)?.metadata.test_coverage).toStrictEqual({
      test: moduleTest, kind: "module", subjects: [responsibility], childTests: [], unitTargets: [unitTest],
      testTdds: historical ? [testTddFile] : [], requiredRuns: historical
        ? [{ id: moduleRunId, testTdd: testTddFile, scenario: testTddTest }]
        : [{ id: moduleRunId, scenario: null, execution }, { id: qualityRunId, scenario: null, execution: qualityRun.execution }],
    });
    const artifactOwner = historical ? testTdd : moduleTest;
    expect(spec(artifactOwner)?.metadata.artifact_binding).toStrictEqual(historical
      ? { tdd: testTddFile, owner: artifactOwner, target: moduleFile } : { owner: artifactOwner, target: moduleFile });
    if (historical) expect(spec(moduleTest)?.metadata).not.toHaveProperty("artifact_binding");
    else expect(spec(unitTest)).toMatchObject({ file: tddFile, metadata: { artifact_binding: { owner: unitTest, target: unitFile } } });

    const { layered } = publicData(await api.acceptance.show());
    expect(layered?.version).toBe(version);
    expect(layered?.required_runs.filter(({ test_chunk }) => test_chunk === moduleTest)).toStrictEqual(historical
      ? [{ ...originalRun, test_chunk: moduleTest }]
      : [currentRun, qualityRun].map((run) => ({ ...run, test_chunk: moduleTest, file: moduleFile })));
    if (!historical) {
      expect(layered?.required_runs.find(({ id }) => id === unitRunId)).toStrictEqual({
        id: unitRunId, test_chunk: unitTest, scenario_chunk: null, file: unitFile, execution: { select: "file" },
      });
      expect(layered?.plan).toStrictEqual({
        protocol,
        version,
        runs: [
          { id: unitRunId, testChunkId: unitTest, argv: ["node", "--test", unitFile], after: [], timeoutMs: 600_000 },
          { id: qualityRunId, testChunkId: moduleTest, argv: ["node", moduleFile, "--session"], after: [unitRunId], timeoutMs: 600_000 },
          { id: moduleRunId, testChunkId: moduleTest, argv: ["node", moduleFile, "--session"], after: [qualityRunId, unitRunId], timeoutMs: 12_000 },
        ],
      });
    }
  }, { prefix: "ait-api-run-contracts-" });
}

describe("quality_api_types_tests", () => {
  it("uses an actual declaration closure without importing implementation sources", () => {
    const source = `
import { createCoreApi } from "ait-core";

const api = createCoreApi();
const delivery = await api.delivery.prepare({ ownerChunkId: "[FSD]-consumer:TEST" });
if (delivery.ok) {
  await api.generation.registerReceipt({ generationToken: delivery.data.generation_token });
}
`;
    withTypeScriptConsumer(declarationEntry, source, (result) => {
      expectCoreApiDeclaration(result.program, result.packageDirectory);
      expect(result.implementationReads).toEqual([]);
      expect(result.diagnostics).toEqual([]);
      expect(result.externalDeclarations.length).toBeGreaterThan(0);
      expect(result.externalDeclarations.every((file) => isDeclarationFile(file) &&
        result.dependencyRoots.some((root) => isWithinDirectory(root, file)))).toBe(true);
    });
  });
  it("recognizes all three declaration suffixes without allowing implementation TypeScript", () => {
    expect(["types.d.ts", "types.d.cts", "types.d.mts"].map(isDeclarationFile)).toEqual([true, true, true]);
    expect(["implementation.ts", "implementation.cts", "implementation.mts", "implementation.tsx"].map(isDeclarationFile))
      .toEqual([false, false, false, false]);
  });
});

describe("module_api_contracts_api_types_tests", () => {
  it("reconstructs ordered UTF-8 references and distinguishes empty text from an absent source", async () => {
    const file = "fsd/[FSD]-consumer.md";
    const id = "[FSD]-consumer";
    const shared: TextRef = { text_index: 0, start_byte: 3, end_byte: 13 };
    const empty: TextRef = { text_index: 0, start_byte: 13, end_byte: 13 };
    const source = {
      id, file, version: "v1.0", view: "current", state: "active", hash: "a".repeat(64),
      roles: ["dependency"], origins: ["[PRD]-consumer"], projection: "public-interface", covered_chunks: [],
      content_ref: shared,
    } satisfies ReferencedContext["sources"][number];
    const upstream = {
      batch_id: "first-confirmation-batch", source_id: "[PRD]-consumer", source_revision: "prior-revision",
      revision: "confirmed-revision", target_ids: [id], reasons: ["The interface follows this requirement"],
      before_ref: null, after_ref: shared,
    } satisfies NonNullable<ReferencedContext["upstream_changes"]>[number];
    const discussion: ReferencedDiscussion = {
      mode: "discussion-context-references", version: "v1.0", layer: "fsd", id,
      parent: "[PRD]-consumer", context_token: "discussion-token", texts: ["前规格😀后"],
      background_refs: [{ text_index: 0, start_byte: 0, end_byte: 3 }, shared, shared,
        { text_index: 0, start_byte: 13, end_byte: 16 }],
      evolution: {
        protocol: "spec-evolution/1", original_request: "补充接口要求", source_revision: "confirmed-revision",
        scope: { root_id: id, file, layer: "fsd" }, required_decisions: [], sources: [source],
        relations: [], before_relations: [], pending: [], bindings: { artifacts: [], tests: [] },
        before_bindings: { artifacts: [], tests: [] }, interfaces: [], dependency_uses: [], before_interfaces: [],
        before_dependency_uses: [], required_test_targets: [], allowed_new_root: id,
        upstream_changes: [upstream, { ...upstream, batch_id: "second-confirmation-batch", before_ref: shared, after_ref: empty }],
      },
    };
    const decode = (ref: TextRef): string => {
      const text = discussion.texts[ref.text_index];
      if (text === undefined) throw new RangeError("Unknown discussion text index");
      return Buffer.from(text, "utf8").subarray(ref.start_byte, ref.end_byte).toString("utf8");
    };
    expect(discussion.background_refs.map(decode).join("")).toBe("前规格😀规格😀后");
    expect(discussion.evolution.sources.map(({ content_ref }) => decode(content_ref))).toEqual(["规格😀"]);
    expect(discussion.evolution.upstream_changes?.map(({ before_ref, after_ref }) => [
      before_ref === null ? null : decode(before_ref), after_ref === null ? null : decode(after_ref),
    ])).toEqual([[null, "规格😀"], ["规格😀", ""]]);
    await expectRunRoundTrip(true);
    await expectRunRoundTrip(false);
  }, 90_000);
});
