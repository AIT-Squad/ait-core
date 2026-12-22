import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createChunkReader, parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import { hashSnapshot, type Specs } from "../src/doc-model/schemas.js";
import { bindSources } from "../src/evidence/source-manifest.js";
import {
  GENERATION_CONFIRMATIONS,
  bindGenerationConfirmations,
  generationClosureProjection,
  generationSelectionSource,
  historicalTypeContexts,
  isGenerationRangeSource,
  listTestCases,
  matchesAcceptedGenerationItem,
  matchesGenerationRangeBytes,
  scopedGenerationChunkSources,
  storedTestResultSource,
  testEntrypointPlan,
  type GenerationSourceContext,
} from "../src/orchestration/generation-sources.js";
import type * as Protocol from "../src/protocol/types.js";

const VERSION = { kind: "version", id: "v0.103" } as const;
const FSD = "fsd/[FSD]-catalog.md";
const PROVIDER = "[FSD]-catalog";
const TDD = "tdd/[TDD]-catalog.md";
const ROOT = "[TDD]-catalog";
const OWNER = "[TDD]-catalog:TEST";
const TARGET = "tests/catalog.test.ts";
const PROJECT: Protocol.ProjectContext = {
  cwd: os.tmpdir(),
  docsRoot: path.join(os.tmpdir(), "project-docs", "docs"),
  metaRoot: path.join(os.tmpdir(), "project-docs", ".meta"),
};
const HASH = "a".repeat(64);

type Item = GenerationSourceContext["items"][number];
type TestPlan = Parameters<typeof listTestCases>[1];

function ok<T>(result: Protocol.Result<T>): T {
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
  return result.data;
}

function snapshotFixture(section = ""): Specs.Snapshot {
  const parsed = ok(parseSpecDocument({
    file: FSD,
    version: VERSION,
    content: `<!-- @id:${PROVIDER} -->\n## Catalog\n### 对外接口\n${section}`,
  }));
  const data: Omit<Specs.Snapshot, "revision"> = {
    graphSchema: "ait-specgraph/2", profile: "spec-evolution/1", project: PROJECT, version: VERSION,
    chunks: parsed.chunks.map(chunk => ({ ...chunk, file: FSD, layer: "fsd", role: "root", containingChunk: null })),
    documents: [parsed.document], edges: [], artifacts: [], testCoverage: [], interfaceExports: [],
    dependencyUses: [], retiring: [],
  };
  return { ...data, revision: ok(hashSnapshot(data)) };
}

function publicSource(snapshot: Specs.Snapshot) {
  const reader = ok(createChunkReader({ snapshot }));
  const original = ok(reader.read(PROVIDER, "public-interface"));
  if (original.state !== "present") throw new Error("Fixture requires a public interface");
  return { reader, ...original };
}

function selected(original: { source: Protocol.Source; content: string }, ...clauses: string[]): Item {
  const bytes = Buffer.from(original.content);
  const ranges: [number, number][] = clauses.map(clause => {
    const start = bytes.indexOf(clause);
    if (start < 0) throw new Error(`Fixture clause missing: ${clause}`);
    return [start, start + Buffer.byteLength(clause)];
  });
  return {
    source: original.source, projection: "public-interface", view: "current", state: "active",
    content: clauses.join(""), ranges, roles: ["dependency"], origins: [], reasons: [], coveredChunks: [],
  };
}

function context(items: Item[]): GenerationSourceContext {
  return { owner: OWNER, ownerFile: TDD, tdd: TDD, target: TARGET, items };
}

function listedTestCasesPlan(runs: TestPlan["runs"], listed: unknown): TestPlan {
  const output = JSON.stringify(listed) ?? "null";
  return {
    owner: OWNER, target: TARGET, runs, discoveryRoutes: [], timeoutMs: 5000, selectionSha256: HASH,
    list: [process.execPath, "-e", `process.stdout.write(${JSON.stringify(output)})`],
  };
}

function exportsIn(snapshot: Specs.Snapshot, sourceContext: GenerationSourceContext): unknown {
  const projection = ok(generationClosureProjection({ snapshot, context: sourceContext, scoped: true, validatedSnapshot: true }));
  if (projection === null || typeof projection !== "object" || Array.isArray(projection)) {
    throw new Error("Expected a generation closure object");
  }
  return projection.interfaceExports;
}

function ownedTestSnapshot(executions: Specs.TestCoverage["requiredRuns"]): Specs.Snapshot {
  const provider = snapshotFixture();
  const chunks: Specs.Chunk[] = [{
    id: OWNER, file: TDD, layer: "tdd", role: "test", containingChunk: ROOT,
    title: "Unit TEST", content: "", source: { file: TDD, chunk: OWNER, version: VERSION, sha256: HASH },
    summary: null, startLine: 1,
  }];
  return {
    ...provider, chunks, artifacts: [{ owner: OWNER, target: TARGET }],
    testCoverage: [{ test: OWNER, kind: "unit", subjects: [], testTdds: [], childTests: [], unitTargets: [], requiredRuns: executions }],
  };
}

describe("unit_generation_sources", () => {
  it("requires complete, correctly ordered UTF-8 slices from the exact accepted original", () => {
    const left = "目录 🧪\n";
    const right = "尾项 Ω\n";
    const snapshot = snapshotFixture(left + "保留但未选择\n" + right);
    const original = publicSource(snapshot);
    const input = selected(original, left, right);
    const [first, second] = input.ranges!;
    expect(matchesGenerationRangeBytes(original.reader, input)).toBe(true);
    expect(matchesAcceptedGenerationItem(snapshot, original.reader, input, undefined, [input])).toBe(true);
    expect(matchesAcceptedGenerationItem(snapshot, original.reader, input)).toBe(false);

    for (const invalid of [
      { ...input, ranges: [] },
      { ...input, ranges: [second!, first!] },
      { ...input, ranges: [first!, first!] },
      { ...input, ranges: [[first![0] + 1, first![1]], second!] as Item["ranges"] },
      { ...input, ranges: [[first![0], first![1]], [second![0], second![1] + 1]] as Item["ranges"] },
      { ...input, content: left },
      { ...input, content: input.content + "额外" },
      { ...input, source: { ...input.source, sha256: HASH } },
      { ...input, coveredChunks: [input.source] },
    ]) {
      expect(matchesGenerationRangeBytes(original.reader, invalid as Item)).toBe(false);
    }
  });

  it("binds same-source clauses together while keeping range evidence separate from selected content", () => {
    const first = "第一条\n";
    const second = "第二条\n";
    const original = publicSource(snapshotFixture(first + second));
    const moved = publicSource(snapshotFixture("未选择的前置正文\n" + first + second));
    const clauses = [selected(original, first), selected(original, second)];
    const entries = scopedGenerationChunkSources(clauses);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ kind: "chunk", id: PROVIDER, projection: "public-interface", version: VERSION });
    expect(isGenerationRangeSource(entries[1]!)).toBe(true);
    expect(scopedGenerationChunkSources([...clauses].reverse())).toEqual(entries);
    const movedEntries = scopedGenerationChunkSources([selected(moved, first), selected(moved, second)]);
    expect(movedEntries[0]).toEqual(entries[0]);
    expect(movedEntries[1]!.sha256).not.toBe(entries[1]!.sha256);
    expect(scopedGenerationChunkSources([clauses[0]!, { ...clauses[1]!, view: "before" }])).toHaveLength(4);
  });

  it("reconstructs the old named type projection from original clauses and isolates current issuance", async () => {
    const broken = "| `Broken` | `export type Broken = /* owner's note */ string;` | `Catalog.Broken` |\n";
    const balanced = "| `Balanced` | `export type Balanced = /* 'owner' */ string;` | `Catalog.Balanced` |\n";
    const plain = "| `Plain` | `export type Plain = string;` | `Catalog.Plain` |\n";
    const named = "#### `Catalog.Named`\n`export interface Named { /* owner's note */ value: string }`\n";
    const tableHeader = "| 名称 | 完整声明 | 别名 |\n| --- | --- | --- |\n";
    const table = tableHeader + broken + balanced + plain;
    const section = "目录 Ω\n" + table + "\n" + named;
    const symbols = ["Catalog.Broken", "Catalog.Balanced", "Catalog.Plain", "Named"];
    const snapshot = snapshotFixture(section);
    const closureSnapshot: Specs.Snapshot = {
      ...snapshot,
      artifacts: [{ owner: OWNER, target: TARGET }],
      interfaceExports: symbols.map(symbol => ({
        boundary: PROVIDER, definition: PROVIDER, symbol, implementation: ROOT, contractSha256: HASH,
      })),
    };
    const original = publicSource(snapshot);
    const input = context([selected(original, tableHeader, balanced, plain), selected(original, named)]);
    const [historical, withAlias] = ok(await historicalTypeContexts(snapshot, input, {}));
    expect(historical?.items).toEqual(input.items);
    const extra = selected(original, broken);
    expect(withAlias?.items).toEqual([...input.items, extra]);
    expect(matchesGenerationRangeBytes(original.reader, withAlias!.items.at(-1)!)).toBe(true);

    const withBroken = context([selected(original, table), selected(original, named)]);
    const [covered, duplicate] = ok(await historicalTypeContexts(snapshot, withBroken, {}));
    expect(duplicate).toBeUndefined();
    expect(covered?.items).toEqual(withBroken.items);
    expect(exportsIn(closureSnapshot, withBroken)).toEqual([...symbols].sort().map(symbol => expect.objectContaining({ symbol })));
    expect(exportsIn(closureSnapshot, covered!)).toEqual([
      expect.objectContaining({ symbol: "Catalog.Balanced" }), expect.objectContaining({ symbol: "Catalog.Plain" }),
    ]);

    const wrongOriginal = { ...input.items[0]!, source: { ...original.source, sha256: HASH } };
    const wrong = context([wrongOriginal]);
    const wrongCandidates = ok(await historicalTypeContexts(snapshot, wrong, {}));
    expect(wrongCandidates.map(candidate => candidate.items)).toEqual([wrong.items]);
    const before = context(input.items.map(entry => ({ ...entry, view: "before" })));
    expect(ok(await historicalTypeContexts(snapshot, before, {})).map(candidate => candidate.items)).toEqual([before.items]);
  });

  it("binds accepted confirmations to the manifest and rejects a different version or duplicate identity", () => {
    const selection = generationSelectionSource(context([]), VERSION);
    const base = ok(bindSources({ policyVersion: "generation-test/1", sources: [selection] }));
    expect(ok(bindGenerationConfirmations(base, VERSION, []))).toEqual(base);
    const proof = { confirmationId: HASH, source: PROVIDER, target: ROOT };
    const bound = ok(bindGenerationConfirmations(base, VERSION, [proof]));
    const entry = storedTestResultSource(bound, GENERATION_CONFIRMATIONS, VERSION);
    expect(entry).toMatchObject({ kind: "graph", view: "current", projection: "record", state: "loaded", version: VERSION });
    const changed = ok(bindGenerationConfirmations(base, VERSION, [{ ...proof, target: OWNER }]));
    expect(storedTestResultSource(changed, GENERATION_CONFIRMATIONS)?.sha256).not.toBe(entry?.sha256);
    expect(storedTestResultSource(bound, GENERATION_CONFIRMATIONS, { kind: "baseline" })).toBeUndefined();
    expect(storedTestResultSource({ ...bound, sources: [...bound.sources, entry!] }, GENERATION_CONFIRMATIONS)).toBeUndefined();
  });

  it("plans independent group selection and rejects an omitted execution or shared session", () => {
    const regular = { id: "catalog", scenario: null, execution: { select: { group: "catalog" } } };
    const other = { id: "supplier", scenario: null, execution: { select: { group: "supplier" } } };
    const cfg = {
      shared: { file: "ait.yaml", state: "loaded" as const, sha256: HASH, values: {} },
      testRunner: {
        protocol: "ait-test-runner/1" as const, file: ["runner", "{file}"],
        group: ["runner", "{file}", "{group}"], list: ["inventory", "{file}"],
      },
    };
    const record = { owner: OWNER, ownerFile: TDD, target: TARGET };
    const plan = ok(testEntrypointPlan(ownedTestSnapshot([regular]), record, HASH, cfg, false));
    expect(plan).toMatchObject({ owner: OWNER, target: TARGET, runs: [{ id: "catalog", select: { group: "catalog" } }], list: ["inventory", TARGET] });
    expect(testEntrypointPlan(ownedTestSnapshot([regular, { id: "omitted", scenario: null }]), record, HASH, cfg, false))
      .toMatchObject({ ok: false, code: "GENERATION_INVALID", details: { issues: [expect.objectContaining({ field: "omitted", chunk: OWNER, file: TARGET })] } });
    expect(testEntrypointPlan(ownedTestSnapshot([regular, other]), record, HASH, cfg, false))
      .toMatchObject({ ok: false, code: "GENERATION_INVALID", error: expect.stringContaining("acceptance_runner.session") });
    const shared = { ...cfg, testRunner: { ...cfg.testRunner, session: ["runner", "{file}"] } };
    expect(ok(testEntrypointPlan(ownedTestSnapshot([other, regular]), record, HASH, shared, false)))
      .toMatchObject({ runs: [{ id: "catalog", select: { group: "catalog" } }, { id: "supplier", select: { group: "supplier" } }] });
  });

  it("reports all Vitest group ambiguities once and preserves duplicate parameter instances across same-group runs", async () => {
    const ambiguousRuns = [
      { id: "alpha-run", select: { group: "alpha" } },
      { id: "beta-run", select: { group: "beta" } },
    ];
    const firstConflict = "TEST list case matches multiple groups (alpha, beta): \"alpha beta > first\"";
    const secondConflict = "TEST list case matches multiple groups (alpha, beta): \"alpha beta > second\"";
    const conflictReport = `${firstConflict}; ${secondConflict}`;
    const ambiguous = await listTestCases(PROJECT, listedTestCasesPlan(ambiguousRuns, [
      { file: TARGET, name: "alpha beta > first" },
      { file: TARGET, name: "alpha beta > second" },
    ]));
    expect(ambiguous).toMatchObject({ ok: false, code: "GENERATION_INVALID", error: conflictReport });
    if (ambiguous.ok) throw new Error("Expected the Vitest list ambiguity to fail");
    const issues = ambiguous.details?.issues ?? [];
    expect(issues).toHaveLength(2);
    expect(issues.map(issue => issue.field)).toEqual(["alpha-run", "beta-run"]);
    expect(new Set(issues.map(issue => issue.field)).size).toBe(2);
    expect(issues).toEqual([
      expect.objectContaining({ code: "GENERATION_INVALID", file: TARGET, chunk: OWNER, field: "alpha-run", message: conflictReport }),
      expect.objectContaining({ code: "GENERATION_INVALID", file: TARGET, chunk: OWNER, field: "beta-run", message: conflictReport }),
    ]);

    const duplicateName = "parameterized > same instance";
    const sameGroup = await listTestCases(PROJECT, listedTestCasesPlan([
      { id: "phase-one", select: { group: "parameterized" } },
      { id: "phase-two", select: { group: "parameterized" } },
      { id: "whole-file", select: "file" },
    ], [
      { file: TARGET, name: duplicateName },
      { file: TARGET, name: duplicateName },
    ]));
    expect(sameGroup).toEqual({
      ok: true,
      data: createHash("sha256").update(
        `[{"cases":[${JSON.stringify(duplicateName)},${JSON.stringify(duplicateName)}],"id":"parameterized"}]`,
      ).digest("hex"),
    });
  });

  it("fails closed when a file inventory omits the declared group or leaves regular cases unassigned", async () => {
    function list(groups: { id: string; cases: string[] }[]): Promise<Protocol.Result<Protocol.Sha256>> {
      return listTestCases(PROJECT, listedTestCasesPlan([{ id: "catalog", select: { group: "catalog" } }], { groups }));
    }

    const complete = [{ id: "catalog", cases: ["case A"] }];
    expect(await list(complete)).toEqual({
      ok: true,
      data: createHash("sha256").update('[{"cases":["case A"],"id":"catalog"}]').digest("hex"),
    });
    expect(await list([{ id: "catalog", cases: [] }])).toMatchObject({
      ok: false, code: "GENERATION_INVALID",
      details: { issues: [expect.objectContaining({ file: TARGET, chunk: OWNER, field: "catalog", message: expect.stringContaining("missing or empty") })] },
    });
    expect(await list([...complete, { id: "outside", cases: ["unassigned"] }])).toMatchObject({
      ok: false, code: "GENERATION_INVALID", error: expect.stringContaining("outside > unassigned"),
    });
  });
});
