// [TDD]-graph_model:TEST

import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { parse as parseYaml } from "yaml";
import { commitWriteSet, toPosixRel } from "../src/foundation/io.js";
import type * as Foundation from "../src/foundation/types.js";
import { dumpModel } from "../src/foundation/yaml.js";
import { parseSpecDocument, readChunk } from "../src/doc-model/chunk-parser.js";
import {
  VersionMetaSchema,
  encodeIndexedGraph,
  encodeIndexedIndex,
  encodeRetiringRecord,
  hashMutation,
  hashSnapshot,
  hashStorage,
  materializeSpecStorage,
  type Specs,
} from "../src/doc-model/schemas.js";
import type * as Protocol from "../src/protocol/types.js";
import { rebuildBaseline as rebuildStoredBaseline } from "../src/indexing/index-manager.js";
import {
  combinedView,
  emptySpecState,
  readStoredGraph,
  SpecGraphStore,
  syncSpecgraph,
} from "../src/specgraph/graph-model.js";
import { readMutationSnapshot, readSpecSnapshot } from "../src/specgraph/snapshot.js";
import { openVersion } from "../src/versioning/version-manager.js";
import { encodeIndexedGraphDelta } from "../src/doc-model/schemas.js";

let tmpDirs: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-indexing-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // 清理失败仅告警不 fail（Windows 文件锁容忍）。
      console.warn(`afterEach 清理失败（忽略）: ${dir}`, err);
    }
  }
  tmpDirs = [];
});

const E1_VERSION = "v0.21";

const E1_PROFILE_PATH = "project-docs/.meta/profile.json";

const e1MutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;

interface E1ProjectFixture {
  base: string;
  project: Protocol.ProjectContext;
}

function e1ProjectFixture(): E1ProjectFixture {
  const base = mkTmp();
  const docsRoot = path.join(base, "project-docs", "docs");
  const metaRoot = path.join(base, "project-docs", ".meta");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(path.join(metaRoot, "versions"), { recursive: true });
  return {
    base,
    project: { cwd: base, docsRoot, metaRoot },
  };
}

function e1Sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

function e1Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    const issues = result.details?.issues.map((issue) => issue.message).join(" | ") ?? "";
    throw new Error(`${label}: ${result.code}: ${result.error}${issues === "" ? "" : ` | ${issues}`}`);
  }
  return result.data;
}

function e1Clone<T>(value: T): T {
  return structuredClone(value);
}

function e1ProjectFile(project: Protocol.ProjectContext, projectPath: string): string {
  return path.join(project.cwd, ...projectPath.split("/"));
}

function e1WriteSet(
  project: Protocol.ProjectContext,
  changes: Foundation.Write[],
): Foundation.WriteSet {
  return { scope: { root: project.cwd }, changes };
}

async function e1CommitWriteSets(input: {
  project: Protocol.ProjectContext;
  writeSets: Foundation.WriteSet[];
  label: string;
}): Promise<Foundation.CommitResult> {
  for (const set of input.writeSets) {
    expect(set.scope.root, input.label).toBe(input.project.cwd);
  }
  const writes = e1WriteSet(input.project, input.writeSets.flatMap((set) => set.changes));
  expect(writes.changes.length, input.label).toBeGreaterThan(0);
  return e1Data(await commitWriteSet({ writeSet: writes }), input.label);
}

interface E1ChunkFact {
  id: Protocol.ChunkId;
  layer: Protocol.Layer;
  containingChunk: Protocol.ChunkId | null;
  role: Specs.Chunk["role"];
}

function e1Document(
  file: Protocol.SpecFile,
  version: Protocol.VersionRef,
  content: string,
  facts: readonly E1ChunkFact[],
): { document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } {
  const parsed = e1Data(parseSpecDocument({ file, version, content }), `parse ${file}`);
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  expect(parsed.chunks.map((chunk) => chunk.id)).toEqual(facts.map((fact) => fact.id));
  return {
    document: parsed.document,
    chunks: parsed.chunks.map((chunk) => {
      const fact = byId.get(chunk.id);
      if (fact === undefined) throw new Error(`missing graph fact for ${chunk.id}`);
      return {
        ...chunk,
        file,
        layer: fact.layer,
        containingChunk: fact.containingChunk,
        role: fact.role,
      };
    }),
  };
}

function e1Snapshot(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  projection?: Specs.Snapshot["projection"],
): Specs.Snapshot {
  const prdContent = [
    "# 产品文件头  ",
    "保留 CRLF、Unicode 与头尾原字节。",
    "",
    "<!-- @id:[PRD]-widget -->",
    "<!-- @summary: Widget 的显式摘要 -->",
    "# Widget product",
    "用户故事：开发者持续演进一份完整产品规格。",
    "1. 验收：实现、测试与模块关系均可追溯。",
    "",
  ].join("\r\n");
  const fsdContent = [
    "<!-- @id:[FSD]-widget -->",
    "## Widget module",
    "根模块定义单一实现责任和独立模块 TEST。",
    "### 对外接口",
    "",
    "<!-- @id:[FSD]-widget:engine -->",
    "## Widget engine",
    "叶职责细化到唯一实现 TDD。",
    "### 对外接口",
    "export interface WidgetEngine { run(input: string): string }",
    "",
    "<!-- @id:[FSD]-widget:TEST -->",
    "## Widget TEST",
    "验证模块正常、损坏输入与重启读取场景。",
    "### 对外接口",
    "",
  ].join("\n");
  const tddContent = [
    "TDD 文件头不会由 chunks 重拼。",
    "",
    "<!-- @id:[TDD]-widget -->",
    "## Widget implementation",
    "实现保持初始行为。",
    "",
    "<!-- @id:[TDD]-widget:TEST -->",
    "## Widget implementation TEST",
    "验证实现文件的成功、失败与重试边界。",
    "",
  ].join("\n");
  const testsContent = [
    "<!-- @id:[TDD]-widget_tests -->",
    "## Widget tests",
    "测试制品完整文件设计；关系与 target 只来自 SpecGraph。",
    "",
    "<!-- @id:[TDD]-widget_tests:TEST -->",
    "## Widget tests TEST",
    "验证测试制品可独立收集、执行与清理。",
    "",
  ].join("\n");

  const prd = e1Document("prd/[PRD]-widget.md", version, prdContent, [{
    id: "[PRD]-widget",
    layer: "prd",
    containingChunk: null,
    role: "root",
  }]);
  const fsdDoc = e1Document("fsd/[FSD]-widget.md", version, fsdContent, [
    { id: "[FSD]-widget", layer: "fsd", containingChunk: null, role: "root" },
    {
      id: "[FSD]-widget:engine",
      layer: "fsd",
      containingChunk: "[FSD]-widget",
      role: "responsibility",
    },
    {
      id: "[FSD]-widget:TEST",
      layer: "fsd",
      containingChunk: "[FSD]-widget",
      role: "test",
    },
  ]);
  const implementation = e1Document("tdd/[TDD]-widget.md", version, tddContent, [
    { id: "[TDD]-widget", layer: "tdd", containingChunk: null, role: "root" },
    {
      id: "[TDD]-widget:TEST",
      layer: "tdd",
      containingChunk: "[TDD]-widget",
      role: "test",
    },
  ]);
  const tests = e1Document("tdd/[TDD]-widget_tests.md", version, testsContent, [
    { id: "[TDD]-widget_tests", layer: "tdd", containingChunk: null, role: "root" },
    {
      id: "[TDD]-widget_tests:TEST",
      layer: "tdd",
      containingChunk: "[TDD]-widget_tests",
      role: "test",
    },
  ]);

  const chunks = [
    ...prd.chunks,
    ...fsdDoc.chunks,
    ...implementation.chunks,
    ...tests.chunks,
  ];
  const documents = [
    prd.document,
    fsdDoc.document,
    implementation.document,
    tests.document,
  ];
  const withoutRevision: Omit<Specs.Snapshot, "revision"> = {
    profile: "spec-evolution/1",
    project: e1Clone(project),
    version: e1Clone(version),
    ...(projection === undefined ? {} : { projection }),
    chunks,
    documents,
    edges: [
      { src: "[PRD]-widget", dst: "[FSD]-widget", rel: "derives" },
      { src: "[FSD]-widget:engine", dst: "[TDD]-widget", rel: "details" },
      { src: "[FSD]-widget:TEST", dst: "[TDD]-widget_tests", rel: "details" },
    ],
    artifacts: [
      { tdd: "tdd/[TDD]-widget.md", owner: "[TDD]-widget", target: "src/widget.ts" },
      {
        tdd: "tdd/[TDD]-widget_tests.md",
        owner: "[TDD]-widget_tests",
        target: "tests/widget.test.ts",
      },
    ],
    testCoverage: [
      {
        test: "[FSD]-widget:TEST",
        kind: "module",
        subjects: ["[FSD]-widget:engine"],
        testTdds: ["tdd/[TDD]-widget_tests.md"],
        childTests: [],
        unitTargets: ["[TDD]-widget:TEST"],
        requiredRuns: [{
          id: "module_widget",
          testTdd: "tdd/[TDD]-widget_tests.md",
          scenario: "[TDD]-widget_tests:TEST",
        }],
      },
      {
        test: "[TDD]-widget:TEST",
        kind: "unit",
        subjects: ["[TDD]-widget"],
        testTdds: ["tdd/[TDD]-widget_tests.md"],
        childTests: [],
        unitTargets: [],
        requiredRuns: [{
          id: "unit_widget",
          testTdd: "tdd/[TDD]-widget_tests.md",
          scenario: null,
        }],
      },
      {
        test: "[TDD]-widget_tests:TEST",
        kind: "unit",
        subjects: ["[TDD]-widget_tests"],
        testTdds: ["tdd/[TDD]-widget_tests.md"],
        childTests: [],
        unitTargets: [],
        requiredRuns: [{
          id: "quality_widget_tests",
          testTdd: "tdd/[TDD]-widget_tests.md",
          scenario: null,
        }],
      },
    ],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  };
  return {
    ...withoutRevision,
    revision: e1Data(hashSnapshot(withoutRevision), "hash complete snapshot"),
  };
}

function e1OriginalGraphWrites(project: Protocol.ProjectContext): Foundation.WriteSet {
  const { writes } = e1Data(emptySpecState({ project }), "prepare project layout");
  const graphPath = e1Layout({ kind: "baseline" }).graphPath;
  const bytes = e1Data(encodeIndexedGraph({
    nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
  }), "encode the original /1 graph envelope");
  return { ...writes, changes: writes.changes.map((change) =>
    change.path === graphPath && change.action === "write" ? { ...change, bytes } : change) };
}

const DIRECT_EXECUTE = "[FSD]-widget-engine:execute";

const DIRECT_REPORT = "[FSD]-widget-engine:report";

const DIRECT_EXECUTE_SYMBOL = "execute";

const DIRECT_INTERFACES: Readonly<Record<string, string>> = {
  "[FSD]-widget:engine": 'export function runWidget(input: string): { ok: true; report: string } | { ok: false; code: "EMPTY_INPUT" };',
  [DIRECT_EXECUTE]: 'export function execute(input: string): { ok: true; value: string } | { ok: false; code: "EMPTY_INPUT" };',
  [DIRECT_REPORT]: 'export function formatReport(input: string): { ok: true; report: string } | { ok: false; code: "EMPTY_INPUT" };',
};

const DIRECT_EXECUTE_USE: Specs.Snapshot["dependencyUses"][number] = {
  consumer: DIRECT_REPORT,
  provider: DIRECT_EXECUTE,
  boundaryConsumer: DIRECT_REPORT,
  boundaryProvider: DIRECT_EXECUTE,
  symbols: [DIRECT_EXECUTE_SYMBOL],
};

const DIRECT_GRAPH_EDGES: Specs.Edge[] = [
  { src: "[PRD]-widget", dst: "[FSD]-widget", rel: "derives" },
  { src: "[FSD]-widget:engine", dst: "[FSD]-widget-engine", rel: "decomposes" },
  { src: DIRECT_REPORT, dst: DIRECT_EXECUTE, rel: "depends_on" },
  { src: "[FSD]-widget-engine:execute", dst: "[TDD]-widget", rel: "details" },
  { src: "[FSD]-widget-engine:report", dst: "[TDD]-report", rel: "details" },
];

const DIRECT_GRAPH_BINDINGS: Specs.ArtifactBinding[] = [
  { owner: "[FSD]-widget:TEST", target: "tests/widget.test.ts" },
  { owner: "[FSD]-widget-engine:TEST", target: "tests/engine.test.ts" },
  { owner: "[TDD]-widget", target: "src/widget.ts" },
  { owner: "[TDD]-widget:TEST", target: "tests/widget.unit.test.ts" },
  { owner: "[TDD]-report", target: "src/report.ts" },
  { owner: "[TDD]-report:TEST", target: "tests/report.unit.test.ts" },
];

const DIRECT_GRAPH_RUNS = {
  "[FSD]-widget:TEST": [{ id: "module_widget", scenario: null, execution: { select: "file" } }],
  "[FSD]-widget-engine:TEST": [{
    id: "module_engine",
    scenario: null,
    execution: { select: "file", after: [], prepare: [] },
  }],
  "[TDD]-widget:TEST": [{ id: "unit_widget", scenario: null, execution: { select: "file" } }],
  "[TDD]-report:TEST": [{
    id: "unit_report",
    scenario: null,
    execution: {
      select: { group: "unit-report" },
      after: [{ test: "[TDD]-widget:TEST", run: "unit_widget" }],
      prepare: ["build", "pack"],
      timeoutMs: 37_500,
    },
  }],
} satisfies Record<string, Specs.TestCoverage["requiredRuns"]>;

function e1DirectSnapshot(project: Protocol.ProjectContext, version: Protocol.VersionRef): Specs.Snapshot {
  const original = e1Snapshot(project, version, "indexed/1");
  const prdFile = "prd/[PRD]-widget.md";
  const coverage: Specs.TestCoverage[] = [
    { test: "[FSD]-widget:TEST", kind: "module", subjects: ["[FSD]-widget:engine"],
      testTdds: [], childTests: ["[FSD]-widget-engine:TEST"], unitTargets: [],
      requiredRuns: DIRECT_GRAPH_RUNS["[FSD]-widget:TEST"] },
    { test: "[FSD]-widget-engine:TEST", kind: "module",
      subjects: ["[FSD]-widget-engine:execute", "[FSD]-widget-engine:report"], testTdds: [],
      childTests: [], unitTargets: ["[TDD]-report:TEST", "[TDD]-widget:TEST"],
      requiredRuns: DIRECT_GRAPH_RUNS["[FSD]-widget-engine:TEST"] },
    { test: "[TDD]-widget:TEST", kind: "unit", subjects: ["[TDD]-widget"], testTdds: [],
      childTests: [], unitTargets: [], requiredRuns: DIRECT_GRAPH_RUNS["[TDD]-widget:TEST"] },
    { test: "[TDD]-report:TEST", kind: "unit", subjects: ["[TDD]-report"], testTdds: [],
      childTests: [], unitTargets: [], requiredRuns: DIRECT_GRAPH_RUNS["[TDD]-report:TEST"] },
  ];
  const designs = [
    { root: "[FSD]-widget", layer: "fsd", responsibilities: ["engine"], acceptance: [
      'WHEN a user submits "Alpha", THEN the widget SHALL return { ok: true, report: "Widget: ALPHA" }.',
      'WHEN a user submits an empty string, THEN the widget SHALL return { ok: false, code: "EMPTY_INPUT" }.',
    ] },
    { root: "[FSD]-widget-engine", layer: "fsd", responsibilities: ["execute", "report"], acceptance: [
      'WHEN the engine formats "Alpha", THEN it SHALL consume the execute result and emit the report "Widget: ALPHA".',
      'WHEN execution rejects an empty string, THEN the engine SHALL return EMPTY_INPUT and emit zero report lines.',
    ] },
    { root: "[TDD]-widget", layer: "tdd", responsibilities: ["input"], acceptance: [
      'WHEN execute receives "Alpha", THEN it SHALL return { ok: true, value: "ALPHA" }.',
      'WHEN execute receives an empty string, THEN it SHALL return { ok: false, code: "EMPTY_INPUT" }.',
    ] },
    { root: "[TDD]-report", layer: "tdd", responsibilities: [], acceptance: [
      'WHEN execute returns a value of "ALPHA", THEN formatReport SHALL return { ok: true, report: "Widget: ALPHA" }.',
      'WHEN execute returns EMPTY_INPUT, THEN formatReport SHALL return that error without a report field.',
    ] },
  ] as const;
  const designDocuments = designs.map(({ root, layer, responsibilities, acceptance }) => {
    const facts: E1ChunkFact[] = [{ id: root, layer, containingChunk: null, role: "root" },
      ...responsibilities.map((name) => ({ id: `${root}:${name}`, layer, containingChunk: root,
        role: "responsibility" as const })),
      { id: `${root}:TEST`, layer, containingChunk: root, role: "test" }];
    const content = facts.map(({ id, role }) => {
      const target = DIRECT_GRAPH_BINDINGS.find(({ owner }) => owner === id)?.target;
      const lines = [`<!-- @id:${id} -->`, `## ${id}`, ""];
      if (role === "test") {
        lines.push("### 验收标准", "", ...acceptance.map((criterion, index) => `${index + 1}. ${criterion}`), "");
      } else {
        lines.push(id === DIRECT_REPORT ? "Call execute, format its value, and pass through EMPTY_INPUT."
          : "Describe the widget behavior.", "");
      }
      if (target !== undefined) lines.push("```yaml", `target_file: ${target}`, "```", "");
      if (layer === "fsd") {
        lines.push("### 对外接口", "");
        const definition = DIRECT_INTERFACES[id];
        if (definition !== undefined) lines.push(definition, "");
      }
      return lines.join("\n");
    }).join("\n");
    return e1Document(`${layer}/${root}.md`, version, content, facts);
  });
  const { revision: _originalRevision, ...body } = original;
  const semantic: Omit<Specs.Snapshot, "revision"> = {
    ...body, graphSchema: "ait-specgraph/2",
    documents: [original.documents.find(({ file }) => file === prdFile)!, ...designDocuments.map(({ document }) => document)],
    chunks: [original.chunks.find(({ id }) => id === "[PRD]-widget")!, ...designDocuments.flatMap(({ chunks }) => chunks)],
    edges: DIRECT_GRAPH_EDGES, artifacts: DIRECT_GRAPH_BINDINGS, testCoverage: coverage,
    dependencyUses: [DIRECT_EXECUTE_USE],
  };
  const projectionSource = { ...semantic, revision: e1Data(hashSnapshot(semantic), "hash interface projection source") };
  const contract = e1Data(readChunk({ snapshot: projectionSource, chunk: DIRECT_EXECUTE, projection: "public-interface" }),
    "read the execute contract from its specification");
  if (contract.state !== "present") throw new Error(`execute interface is ${contract.state}`);
  const withExports: Omit<Specs.Snapshot, "revision"> = { ...semantic, interfaceExports: [{
    boundary: DIRECT_EXECUTE, definition: DIRECT_EXECUTE, implementation: "[TDD]-widget",
    symbol: DIRECT_EXECUTE_SYMBOL, contractSha256: e1Sha256(contract.content),
  }] };
  return { ...withExports, revision: e1Data(hashSnapshot(withExports), "hash the /2 archive fixture") };
}

function e1Layout(version: Protocol.VersionRef): Specs.LayoutView {
  if (version.kind === "baseline") {
    return {
      version,
      documentsRoot: "project-docs/docs",
      graphPath: "project-docs/.meta/specgraph.yaml",
      indexPath: "project-docs/.meta/chunks-index.yaml",
      historyPath: null,
      migrationPath: null,
      retiringPath: "project-docs/.meta/spec-retiring/baseline.json",
    };
  }
  return {
    version,
    documentsRoot: `project-docs/versions/${version.id}`,
    graphPath: `project-docs/.meta/specgraph-${version.id}.yaml`,
    indexPath: `project-docs/.meta/chunks-index-${version.id}.yaml`,
    historyPath: `project-docs/.meta/spec-history/${version.id}.json`,
    migrationPath: null,
    retiringPath: `project-docs/.meta/spec-retiring/${version.id}.json`,
  };
}

function e1RehashStorage(
  withoutFingerprint: Omit<Specs.StorageSnapshot, "fingerprint">,
): Specs.StorageSnapshot {
  return {
    ...withoutFingerprint,
    fingerprint: e1Data(hashStorage(withoutFingerprint), "hash storage fixture"),
  };
}

function e1RehashMutation(
  withoutRevision: Omit<Specs.MutationSnapshot, "revision">,
): Specs.MutationSnapshot {
  return {
    ...withoutRevision,
    revision: e1Data(hashMutation(withoutRevision), "hash mutation fixture"),
  };
}

function e1EmptyWorkingPrestate(
  baseline: Specs.MutationSnapshot,
  version: Protocol.VersionRef,
  graphSchema?: Specs.Snapshot["graphSchema"],
): Specs.MutationSnapshot {
  const layout = e1Layout(version);
  const semanticWithoutRevision: Omit<Specs.Snapshot, "revision"> = {
    ...(graphSchema === undefined ? {} : { graphSchema }),
    profile: "spec-evolution/1",
    project: e1Clone(baseline.semantic.project),
    version: e1Clone(version),
    chunks: [],
    edges: [],
    documents: [],
    artifacts: [],
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  };
  const semantic: Specs.Snapshot = {
    ...semanticWithoutRevision,
    revision: e1Data(hashSnapshot(semanticWithoutRevision), "hash empty working semantic"),
  };
  const profile = baseline.storage.entries.find((entry) => entry.key.role === "profile");
  if (profile === undefined || profile.state !== "loaded") {
    throw new Error("initialized baseline did not capture a loaded profile");
  }
  const absent = (
    projectPath: Protocol.ProjectPath,
    role: Specs.StorageRole,
  ): Specs.StorageEntry => ({
    path: projectPath,
    key: { role, version: e1Clone(version), file: null },
    state: "absent",
  });
  const storage = e1RehashStorage({
    protocol: "spec-storage/1",
    project: e1Clone(baseline.semantic.project),
    layout: { view: layout, profilePath: E1_PROFILE_PATH },
    completeRoots: [{
      version: e1Clone(version),
      role: "document",
      root: layout.documentsRoot,
      filePaths: [],
    }],
    entries: [
      absent(layout.graphPath, "graph"),
      absent(layout.indexPath, "index"),
      ...(layout.historyPath === null ? [] : [absent(layout.historyPath, "history")]),
      absent(layout.retiringPath, "retiring"),
      e1Clone(profile),
    ],
  });
  return e1RehashMutation({
    semantic,
    storage,
    policy: e1Clone(baseline.policy),
    profileState: e1Clone(baseline.profileState),
    history: null,
  });
}

interface E1LegacyFixture extends E1ProjectFixture {
  prdPath: string;
  fsdPath: string;
  indexPath: string;
  graphPath: string;
}

function e1LegacyFixture(): E1LegacyFixture {
  const fixture = e1ProjectFixture();
  const prdDir = path.join(fixture.project.docsRoot, "prd");
  const fsdDir = path.join(fixture.project.docsRoot, "fsd");
  const tddDir = path.join(fixture.project.docsRoot, "tdd");
  fs.mkdirSync(prdDir, { recursive: true });
  fs.mkdirSync(fsdDir, { recursive: true });
  fs.mkdirSync(tddDir, { recursive: true });
  const prdPath = path.join(prdDir, "legacy.md");
  const fsdPath = path.join(fsdDir, "legacy.md");
  fs.writeFileSync(
    prdPath,
    [
      "# Legacy PRD header",
      "",
      "<!-- @id:[PRD]-legacy -->",
      "## Legacy requirement",
      "legacy requirement body",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    fsdPath,
    [
      "<!-- @id:[FSD]-legacy -->",
      "## Legacy module",
      "legacy module body",
      "",
    ].join("\n"),
    "utf8",
  );
  return {
    ...fixture,
    prdPath,
    fsdPath,
    indexPath: path.join(fixture.project.metaRoot, "chunks-index.yaml"),
    graphPath: path.join(fixture.project.metaRoot, "specgraph.yaml"),
  };
}

function e1FileDigest(file: string): string {
  return e1Sha256(new Uint8Array(fs.readFileSync(file)));
}

function e1TreeDigests(root: string): Map<string, string> {
  const result = new Map<string, string>();
  if (!fs.existsSync(root)) return result;
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) {
        result.set(path.relative(root, absolute).replace(/\\/g, "/"), e1FileDigest(absolute));
      }
    }
  };
  walk(root);
  return result;
}

describe("unit_graph_model | 空状态、权威边与真实 graph store", () => {
  it("emptySpecState 的完整 create-only 提案可重复，含 profile.json，且输入与磁盘保持原样", () => {
    const fixture = e1ProjectFixture();
    const existingFile = path.join(fixture.base, "existing.txt");
    fs.writeFileSync(existingFile, Buffer.from([0x00, 0x0d, 0x0a, 0xff]));
    const diskBefore = e1TreeDigests(fixture.base);
    const existingMtime = fs.statSync(existingFile).mtimeMs;
    const input = Object.freeze({ project: Object.freeze({ ...fixture.project }) });
    const equivalentInput = { project: { ...fixture.project } };
    const inputBefore = e1Clone(equivalentInput);

    const first = e1Data(emptySpecState(input), "frozen empty-state request");
    expect(e1TreeDigests(fixture.base)).toEqual(diskBefore);
    expect(fs.statSync(existingFile).mtimeMs).toBe(existingMtime);

    const second = e1Data(emptySpecState(equivalentInput), "equivalent independent empty-state request");
    expect(second).toStrictEqual(first);
    expect(first.snapshot).toMatchObject({
      graphSchema: "ait-specgraph/2",
      chunks: [],
      documents: [],
      edges: [],
      artifacts: [],
      testCoverage: [],
      interfaceExports: [],
      dependencyUses: [],
      retiring: [],
    });
    expect(first.writes.scope.root).toBe(fixture.project.cwd);
    expect(first.writes.changes.map((change) => change.path).sort()).toEqual([
      "project-docs/.meta/chunks-index.yaml",
      E1_PROFILE_PATH,
      "project-docs/.meta/spec-retiring/baseline.json",
      "project-docs/.meta/specgraph.yaml",
    ].sort());
    for (const change of first.writes.changes) {
      expect(change.action).toBe("write");
      expect(change.before).toStrictEqual({ state: "absent" });
    }
    const profile = first.writes.changes.find((change) => change.path === E1_PROFILE_PATH);
    expect(profile?.action).toBe("write");
    if (profile?.action !== "write") throw new Error("profile write missing");
    expect(JSON.parse(Buffer.from(profile.bytes).toString("utf8"))).toEqual({
      basedOnVersion: null,
      profile: "spec-evolution/1",
      schema: "ait-project-profile/1",
    });
    expect(input).toStrictEqual(inputBefore);
    expect(equivalentInput).toStrictEqual(inputBefore);
    expect(e1TreeDigests(fixture.base)).toEqual(diskBefore);
    expect(fs.statSync(existingFile).mtimeMs).toBe(existingMtime);
  });

  it("legacy sync 执行实际非 no-op 写入、保留显式边并幂等；ghost 权威端点拒绝且原字节不变", async () => {
    const fixture = e1LegacyFixture();
    e1Data(await rebuildStoredBaseline({ project: fixture.project }), "legacy index for graph sync");
    const absent = e1Data(await readStoredGraph({ project: fixture.project }), "read absent graph");
    expect(absent.graph).toEqual({ version: 1, updated: null, specs: [], edges: [] });

    const first = e1Data(await syncSpecgraph({ project: fixture.project }), "first graph sync");
    expect(first.graph.specs.map((spec) => spec.chunk_id).sort()).toEqual([
      "[FSD]-legacy",
      "[PRD]-legacy",
    ]);
    expect(fs.existsSync(fixture.graphPath)).toBe(true);

    const graph = parseYaml(fs.readFileSync(fixture.graphPath, "utf8")) as {
      version: number;
      updated: string | null;
      specs: Array<{
        uri: string;
        title: string;
        type: string;
        version: string;
        chunk_id: string;
        file: string;
        metadata: Record<string, unknown>;
      }>;
      edges: Array<{
        src: string;
        dst: string;
        rel: string;
        weight: number;
        metadata: Record<string, unknown>;
      }>;
    };
    const prd = graph.specs.find((spec) => spec.chunk_id === "[PRD]-legacy");
    const fsdNode = graph.specs.find((spec) => spec.chunk_id === "[FSD]-legacy");
    if (prd === undefined || fsdNode === undefined) throw new Error("legacy sync omitted endpoints");
    graph.edges.push({
      src: prd.uri,
      dst: fsdNode.uri,
      rel: "derives",
      weight: 1,
      metadata: { source: "manual", reason: "authoritative fixture edge" },
    });
    fs.writeFileSync(fixture.graphPath, dumpModel(graph), "utf8");

    const index = parseYaml(fs.readFileSync(fixture.indexPath, "utf8")) as {
      chunks: Array<{ id: string; heading: string }>;
    };
    const fsdIndex = index.chunks.find((chunk) => chunk.id === "[FSD]-legacy");
    if (fsdIndex === undefined) throw new Error("legacy index missing FSD");
    fsdIndex.heading = "Legacy module updated from authoritative index";
    fs.writeFileSync(fixture.indexPath, dumpModel(index), "utf8");
    const beforeNonNoop = fs.readFileSync(fixture.graphPath);

    const updated = e1Data(await syncSpecgraph({ project: fixture.project }), "non-noop graph sync");
    expect(fs.readFileSync(fixture.graphPath).equals(beforeNonNoop)).toBe(false);
    expect(updated.graph.edges).toContainEqual(expect.objectContaining({
      rel: "derives",
      metadata: expect.objectContaining({ source: "manual" }),
    }));
    expect(updated.graph.specs.find((spec) => spec.chunk_id === "[FSD]-legacy")?.title)
      .toBe("Legacy module updated from authoritative index");

    const stable = fs.readFileSync(fixture.graphPath);
    e1Data(await syncSpecgraph({ project: fixture.project }), "idempotent graph sync");
    expect(fs.readFileSync(fixture.graphPath).equals(stable)).toBe(true);

    const ghostGraph = parseYaml(fs.readFileSync(fixture.graphPath, "utf8")) as typeof graph;
    const ghostUri = "spec:fsd:baseline:[FSD]-ghost";
    ghostGraph.specs.push({
      uri: ghostUri,
      title: "Ghost",
      type: "fsd",
      version: "baseline",
      chunk_id: "[FSD]-ghost",
      file: "fsd/ghost",
      metadata: { source: "manual" },
    });
    ghostGraph.edges.push({
      src: prd.uri,
      dst: ghostUri,
      rel: "derives",
      weight: 1,
      metadata: { source: "manual" },
    });
    fs.writeFileSync(fixture.graphPath, dumpModel(ghostGraph), "utf8");
    const ghostBytes = fs.readFileSync(fixture.graphPath);
    const rejected = await syncSpecgraph({ project: fixture.project });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.code).toBe("SOURCE_INVALID");
    expect(fs.readFileSync(fixture.graphPath).equals(ghostBytes)).toBe(true);
  });

  it("distinguishes absent, unreadable and damaged legacy graphs without writing the combined view", async () => {
    const { base, project } = e1LegacyFixture();
    e1Data(await rebuildStoredBaseline({ project }), "prepare the legacy index");
    const { graph: baseline } = e1Data(await syncSpecgraph({ project }), "save the legacy baseline graph");
    const root = { cwd: base, root: path.dirname(project.docsRoot), docs: project.docsRoot, meta: project.metaRoot };
    const store = new SpecGraphStore(root);
    const version = { kind: "version", id: "v0.20" } as const;
    const { graphPath } = e1Layout(version);
    const selectedFile = e1ProjectFile(project, graphPath);
    const exportSelected = () => readStoredGraph({ project, version: version.id });
    const combined = () => combinedView(root, version.id);
    const empty = { version: 1, updated: null, specs: [], edges: [] };

    const absent = e1TreeDigests(base);
    expect(await exportSelected()).toStrictEqual({ ok: true, data: { graph: empty } });
    expect(store.load(version.id)).toStrictEqual(empty);
    expect(combined().nodes).toEqual(combinedView(root).nodes);
    expect(combined().hasNode("[PRD]-legacy")).toBe(true);
    expect(e1TreeDigests(base)).toEqual(absent);
    expect(fs.existsSync(selectedFile)).toBe(false);

    // A failed read must surface even when an existence probe would return false.
    const denied = Object.assign(new Error(`EACCES: cannot read ${selectedFile}`), {
      code: "EACCES", path: selectedFile,
    });
    const originalRead = e1MutableFs.readFileSync;
    const blockedRead = vi.spyOn(e1MutableFs, "readFileSync").mockImplementation((...args) => {
      if (args[0] === selectedFile) throw denied;
      return originalRead(...args);
    });
    syncBuiltinESMExports();
    try {
      const readError = expect.objectContaining({ code: "EACCES", path: selectedFile });
      expect(() => store.load(version.id)).toThrowError(readError);
      expect(combined).toThrowError(readError);
    } finally {
      blockedRead.mockRestore();
      syncBuiltinESMExports();
    }
    expect(e1TreeDigests(base)).toEqual(absent);
    expect(fs.existsSync(selectedFile)).toBe(false);

    const graphIssue = { issues: [expect.objectContaining({ file: graphPath })], effect: "none" };
    fs.mkdirSync(selectedFile);
    const unreadable = e1TreeDigests(base);
    expect(await exportSelected()).toMatchObject({ ok: false, code: "READ_FAILED", details: graphIssue });
    expect(e1TreeDigests(base)).toEqual(unreadable);
    expect(fs.statSync(selectedFile).isDirectory()).toBe(true);
    fs.rmdirSync(selectedFile);

    const prd = baseline.specs.find(({ chunk_id }) => chunk_id === "[PRD]-legacy");
    if (prd === undefined) throw new Error("legacy baseline omitted the PRD");
    const versionNode = { ...prd, version: version.id, uri: `spec:prd:${version.id}:${prd.chunk_id}` };
    const saved = { ...empty, specs: [versionNode] };
    fs.writeFileSync(selectedFile, dumpModel(saved), "utf8");
    const savedBytes = e1TreeDigests(base);
    expect(await exportSelected()).toStrictEqual({ ok: true, data: { graph: saved } });
    expect(store.load(version.id)).toStrictEqual(saved);
    expect(combined().nodes.get(prd.chunk_id)).toMatchObject({ version: version.id, uri: versionNode.uri });
    expect(combined().hasNode("[FSD]-legacy")).toBe(true);
    expect(e1TreeDigests(base)).toEqual(savedBytes);

    fs.writeFileSync(selectedFile, "specs: [", "utf8");
    const damaged = e1TreeDigests(base);
    expect(await exportSelected()).toMatchObject({ ok: false, code: "GRAPH_UNREADABLE", details: graphIssue });
    const graphError = expect.objectContaining({ code: "GRAPH_UNREADABLE", message: expect.stringContaining(selectedFile) });
    expect(() => store.load(version.id)).toThrowError(graphError);
    expect(combined).toThrowError(graphError);
    expect(e1TreeDigests(base)).toEqual(damaged);
  });
});

async function withE1InheritedIndex(run: (input: E1ProjectFixture & {
  parent: { kind: "version"; id: string };
  version: { kind: "version"; id: string };
  historical: { kind: "version"; id: string };
}) => Promise<void>, schema: "ait-specgraph/1" | "ait-specgraph/2" = "ait-specgraph/1"): Promise<void> {
  const fixture = e1ProjectFixture();
  const { project } = fixture;
  const baseline = { kind: "baseline" } as const;
  const direct = schema === "ait-specgraph/2";
  const historical = { kind: "version", id: "v0.20" } as const;
  const parent = { kind: "version", id: "v0.22" } as const;
  // Keep the original non-monotonic case. The /2 case advances from its two tagged imports.
  const version = { kind: "version", id: direct ? "v0.23" : E1_VERSION } as const;
  const projection = "indexed/1";
  const source = (selected: Protocol.VersionRef, directFormat: boolean) => directFormat
    ? e1DirectSnapshot(project, selected) : e1Snapshot(project, selected, projection);
  const parentSnapshot = source(parent, direct);
  const initialized = e1OriginalGraphWrites(project);
  await e1CommitWriteSets({ project, writeSets: [initialized], label: "initialize the original index fixture" });
  const initial = e1Data(await readMutationSnapshot({ project, version: baseline }), "read initialized index");

  const home = path.join(fixture.base, "git-home");
  const template = path.join(home, "template");
  fs.mkdirSync(template, { recursive: true });
  const environment = {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, "config"), GIT_CONFIG_COUNT: "0",
    GIT_TEMPLATE_DIR: template, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
    GIT_CONFIG: undefined, GIT_CONFIG_PARAMETERS: undefined, GIT_DIR: undefined, GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined, GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
    GIT_COMMON_DIR: undefined, GIT_NAMESPACE: undefined, GIT_AUTHOR_DATE: undefined, GIT_COMMITTER_DATE: undefined,
  };
  const previous = Object.entries(environment).map(([key, value]) => ({ key, value, original: process.env[key] }));
  try {
    for (const { key, value } of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const docsCwd = path.dirname(project.docsRoot);
    const gitIn = (cwd: string, ...args: string[]) => {
      const result = spawnSync("git", args, { cwd, encoding: "utf8" });
      expect(result.status, result.error?.message ?? result.stderr).toBe(0);
      return result.stdout.trim();
    };
    const configure = (cwd: string) => {
      gitIn(cwd, "init", "--quiet");
      gitIn(cwd, "config", "core.autocrlf", "false");
      gitIn(cwd, "config", "core.hooksPath", template);
    };
    const commit = (cwd: string, message: string, ...flags: string[]) => {
      gitIn(cwd, "-c", "user.name=AIT Fixture", "-c", "user.email=ait@example.invalid",
        "commit", "--quiet", ...flags, "-m", message);
      return gitIn(cwd, "rev-parse", "HEAD");
    };
    configure(docsCwd);
    if (direct) configure(project.cwd);

    const importArchive = async (snapshot: Specs.Snapshot, mergedAt: string, basedOn: string | null,
      codeBase: string | null): Promise<string | null> => {
      if (snapshot.version.kind !== "version") throw new Error("archive must have a version");
      const id = snapshot.version.id;
      const directFormat = snapshot.graphSchema === "ait-specgraph/2";
      const live = e1Data(await readMutationSnapshot({ project, version: baseline }), `read the baseline before ${id}`);
      const populated = e1Data(materializeSpecStorage({ before: live, after: source(baseline, directFormat),
        history: null, profileState: live.profileState }), `prepare the committed baseline for ${id}`);
      const archive = e1EmptyWorkingPrestate(initial, snapshot.version, snapshot.graphSchema);
      const stored = e1Data(materializeSpecStorage({ before: archive, after: snapshot,
        history: null, profileState: archive.profileState }), `prepare the complete archive ${id}`);
      const codeResult = direct ? commit(project.cwd, `host fixture for ${id}`, "--allow-empty") : null;
      const tag = `ait/${id}`;
      const meta = VersionMetaSchema.parse({ version: id, projection, created_at: mergedAt, merged_at: mergedAt,
        phase: "merged", dependencies: { based_on: basedOn }, code_base: codeBase, code_result: codeResult,
        revert_anchor: { docs_ref: `refs/tags/${tag}`, code_result: codeResult } });
      const metadata = e1WriteSet(project, [{ path: `project-docs/.meta/versions/${id}.yaml`, before: { state: "absent" },
        action: "write", bytes: Buffer.from(dumpModel(meta), "utf8") }]);
      await e1CommitWriteSets({ project, writeSets: [populated.writes, stored.writes, metadata],
        label: `import the original index, graph and documents for ${id}` });
      gitIn(docsCwd, "add", "--", ".");
      const docsCommit = commit(docsCwd, `document fixture for ${id}`);
      gitIn(docsCwd, "tag", tag);
      expect(gitIn(docsCwd, "rev-parse", `refs/tags/${tag}^{commit}`)).toBe(docsCommit);
      expect(e1Data(await readSpecSnapshot({ project, version: snapshot.version }), `read committed archive ${id}`).revision)
        .toBe(snapshot.revision);
      return codeResult;
    };

    const historicalCode = direct
      ? await importArchive(source(historical, false), "2026-11-06T00:00:00Z", null, null) : null;
    const parentCode = await importArchive(parentSnapshot, "2026-11-07T00:00:00Z", direct ? historical.id : null, historicalCode);
    expect(e1Data(await openVersion({ project, version: version.id }), "open an ordinary indexed child"))
      .toMatchObject({ phase: "empty", basedOn: parent.id, binding: { codeBase: parentCode } });
    await run({ ...fixture, parent, version, historical: direct ? historical : parent });
  } finally {
    for (const { key, original } of previous) {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  }
}

async function e1ObserveIndexedRead<T>(project: Protocol.ProjectContext, run: () => Promise<T>) {
  const asyncRead = vi.spyOn(e1MutableFs.promises, "readFile");
  const syncRead = vi.spyOn(e1MutableFs, "readFileSync");
  const write = vi.spyOn(e1MutableFs.promises, "writeFile");
  const rename = vi.spyOn(e1MutableFs.promises, "rename");
  try {
    const value = await run();
    const markdown = [...asyncRead.mock.calls, ...syncRead.mock.calls].flatMap(([file]) => {
      if (typeof file !== "string" || !file.endsWith(".md")) return [];
      return [toPosixRel(project.cwd, file)];
    });
    expect(write).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    return { value, markdown: [...new Set(markdown)].sort() };
  } finally {
    asyncRead.mockRestore();
    syncRead.mockRestore();
    write.mockRestore();
    rename.mockRestore();
  }
}

function e1HistoricalIndexFixture(projection?: "indexed/1") {
  const fixture = e1ProjectFixture();
  const { project } = fixture;
  const version = { kind: "version", id: "v0.20" } as const;
  const layout = e1Layout(version);
  const { writes } = e1Data(emptySpecState({ project }), "prepare a historical project profile");
  const profile = writes.changes.find((change) => change.path === E1_PROFILE_PATH);
  if (profile?.action !== "write") throw new Error("profile write missing");
  fs.writeFileSync(e1ProjectFile(project, E1_PROFILE_PATH), profile.bytes);
  const mergedAt = "2026-11-06T00:00:00Z";
  const meta = VersionMetaSchema.parse({
    version: version.id,
    ...(projection === undefined ? {} : { projection }),
    created_at: mergedAt,
    merged_at: mergedAt,
    phase: "merged",
  });
  fs.writeFileSync(path.join(project.metaRoot, "versions", `${version.id}.yaml`), dumpModel(meta), "utf8");
  return { ...fixture, version, layout };
}

describe("indexed graph export", () => {
  it("reports the missing historical graph when an earlier indexed/1 version lists a node", async () => {
    const { base, project, version, layout } = e1HistoricalIndexFixture("indexed/1");
    const node: Specs.NodeFact = {
      id: "[PRD]-historical",
      file: "prd/[PRD]-historical.md",
      layer: "prd",
      containingChunk: null,
      role: "root",
    };
    const { document, chunks } = e1Document(node.file, version,
      `<!-- @id:${node.id} -->
# Historical product

Archived description.
`, [node]);
    const { title, summary, startLine } = chunks[0]!;
    const indexBytes = e1Data(encodeIndexedIndex({
      documents: [{ file: document.file, sha256: document.sha256 }],
      chunks: [{ id: node.id, file: node.file, title, summary, startLine, range: document.chunks[0]! }],
    }), "encode the historical index");
    fs.writeFileSync(e1ProjectFile(project, layout.indexPath), indexBytes);

    const graphPath = e1ProjectFile(project, layout.graphPath);
    const before = e1TreeDigests(base);
    const read = () => readStoredGraph({ project, version: version.id });
    const observed = await e1ObserveIndexedRead(project, async () => ({
      exported: await read(),
      scoped: await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }),
    }));
    const missingGraph = {
      ok: false,
      code: "SOURCE_MISSING",
      details: { issues: expect.arrayContaining([expect.objectContaining({ file: layout.graphPath })]) },
    };
    expect(observed.value.exported).toMatchObject(missingGraph);
    expect(observed.value.scoped).toMatchObject(missingGraph);
    expect(observed.markdown).toEqual([]);
    expect(e1TreeDigests(base)).toEqual(before);
    expect(fs.existsSync(graphPath)).toBe(false);

    // The full reader also verifies the archived Markdown before reporting the missing graph.
    const documentPath = e1ProjectFile(project, `${layout.documentsRoot}/${node.file}`);
    fs.mkdirSync(path.dirname(documentPath), { recursive: true });
    fs.writeFileSync(documentPath, document.content, "utf8");
    const beforeFullRead = e1TreeDigests(base);
    expect(await readSpecSnapshot({ project, version })).toMatchObject(missingGraph);
    expect(e1TreeDigests(base)).toEqual(beforeFullRead);

    const graphBytes = e1Data(encodeIndexedGraph({
      nodes: [node], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
    }), "encode the original /1 graph");
    fs.writeFileSync(graphPath, graphBytes);
    const retiringBytes = e1Data(encodeRetiringRecord({ schema: "ait-spec-retiring/1", slices: [] }),
      "encode the empty historical retirement record");
    const retiringPath = e1ProjectFile(project, layout.retiringPath);
    fs.mkdirSync(path.dirname(retiringPath), { recursive: true });
    fs.writeFileSync(retiringPath, retiringBytes);
    const beforeStoredRead = e1TreeDigests(base);
    expect(e1Data(await read(), "export the saved historical graph").graph).toStrictEqual({
      version: 1,
      updated: null,
      specs: [{
        uri: `spec:prd:${version.id}:${node.id}`,
        title,
        type: "prd",
        version: version.id,
        chunk_id: node.id,
        file: node.file,
        metadata: { source: "spec-evolution/1", containingChunk: null, role: "root" },
      }],
      edges: [],
    });
    expect(e1TreeDigests(base)).toEqual(beforeStoredRead);
  });

  it.each([
    { description: "an earlier indexed/1 version with an empty index", projection: "indexed/1" },
    { description: "an original version with omitted projection", projection: undefined },
  ] as const)("exports an empty graph for $description", async ({ projection }) => {
    const { base, project, version, layout } = e1HistoricalIndexFixture(projection);
    if (projection === "indexed/1") {
      fs.mkdirSync(e1ProjectFile(project, layout.documentsRoot), { recursive: true });
    }
    const indexBytes = e1Data(encodeIndexedIndex({ documents: [], chunks: [] }), "encode the empty historical index");
    fs.writeFileSync(e1ProjectFile(project, layout.indexPath), indexBytes);
    const before = e1TreeDigests(base);
    const { value, markdown } = await e1ObserveIndexedRead(project, () => readStoredGraph({ project, version: version.id }));
    expect(value).toStrictEqual({ ok: true, data: { graph: { version: 1, updated: null, specs: [], edges: [] } } });
    expect(markdown).toEqual([]);
    expect(fs.existsSync(e1ProjectFile(project, layout.graphPath))).toBe(false);
    expect(e1TreeDigests(base)).toEqual(before);
  });

  it("exports each version's actual /2 edges and direct TEST owners while retaining the original /1 graph", { timeout: 60_000 }, async () => {
    await withE1InheritedIndex(async ({ project, parent, version, historical }) => {
      const layout = e1Layout(version);
      const archive = e1Layout(parent);
      const root = path.dirname(project.docsRoot);
      const listBefore = e1TreeDigests(root);
      const read = async (id: string) => e1Data(await readStoredGraph({ project, version: id }), "export graph").graph;
      const historicalGraphFile = e1ProjectFile(project, e1Layout(historical).graphPath);
      const historicalGraphBytes = fs.readFileSync(historicalGraphFile);
      const old = await read(historical.id);
      const inherited = await e1ObserveIndexedRead(project, async () => ({
        baselineGraph: e1Data(await readStoredGraph({ project }), "export baseline graph").graph,
        parentGraph: await read(parent.id),
        childGraph: await read(version.id),
      }));
      expect(inherited.markdown).toEqual([]);
      const { baselineGraph, parentGraph, childGraph } = inherited.value;
      const uri = (version: string, id: string) => `spec:${id.slice(1, 4).toLowerCase()}:${version}:${id}`;
      const edges = (graph: Specs.StoredGraph) => graph.edges.map(({ src, dst, rel }) => ({ src, dst, rel }));
      const projectedEdges = (version: string, businessEdges: Specs.Edge[]) => businessEdges.map(({ src, dst, rel }) => ({
        src: uri(version, src), dst: uri(version, dst), rel,
      }));
      const historicalSnapshot = e1Snapshot(project, historical, "indexed/1");
      const legacyEdges = historicalSnapshot.edges;
      expect(edges(old)).toHaveLength(legacyEdges.length);
      expect(edges(old)).toEqual(expect.arrayContaining(projectedEdges(historical.id, legacyEdges)));
      expect(edges(parentGraph)).toHaveLength(DIRECT_GRAPH_EDGES.length);
      expect(edges(parentGraph)).toEqual(expect.arrayContaining(projectedEdges(parent.id, DIRECT_GRAPH_EDGES)));
      expect(edges(childGraph)).toHaveLength(DIRECT_GRAPH_EDGES.length);
      expect(edges(childGraph)).toEqual(expect.arrayContaining(projectedEdges(version.id, DIRECT_GRAPH_EDGES)));
      expect(childGraph.specs.map(({ chunk_id }) => chunk_id)).toEqual(parentGraph.specs.map(({ chunk_id }) => chunk_id));
      expect(e1TreeDigests(root)).toEqual(listBefore);
      expect(fs.existsSync(e1ProjectFile(project, layout.graphPath))).toBe(false);
      for (const [graph, id] of [[old, historical.id], [parentGraph, parent.id], [childGraph, version.id]] as const) {
        for (const node of graph.specs) expect(node).toMatchObject({ uri: uri(id, node.chunk_id), version: id });
      }
      const testCoverage = (graph: Specs.StoredGraph, test: string) =>
        graph.specs.find(({ chunk_id }) => chunk_id === test)?.metadata.test_coverage;
      const requiredRuns = (graph: Specs.StoredGraph, test: string) => {
        const coverage = testCoverage(graph, test);
        if (coverage === null || typeof coverage !== "object" || Array.isArray(coverage)) {
          throw new Error(`Missing stored test coverage for ${test}`);
        }
        return coverage.requiredRuns;
      };
      for (const coverage of historicalSnapshot.testCoverage) {
        expect(testCoverage(old, coverage.test)).toStrictEqual(coverage);
      }
      for (const graph of [baselineGraph, parentGraph, childGraph]) {
        for (const [test, expectedRuns] of Object.entries(DIRECT_GRAPH_RUNS)) {
          expect(requiredRuns(graph, test)).toStrictEqual(expectedRuns);
        }
        for (const { owner, target } of DIRECT_GRAPH_BINDINGS) {
          const node = graph.specs.find(({ chunk_id }) => chunk_id === owner);
          const isTest = owner.endsWith(":TEST");
          expect(node?.metadata).toMatchObject({ role: isTest ? "test" : "root",
            containingChunk: isTest ? owner.slice(0, -5) : null });
          expect(node?.metadata.artifact_binding).toEqual({ owner, target });
          if (isTest) expect(node?.metadata.test_coverage).toMatchObject({ test: owner });
        }
      }
      const legacy = "[TDD]-widget_tests";
      expect(old.specs.find(({ chunk_id }) => chunk_id === legacy)).toMatchObject({ uri: uri(historical.id, legacy),
        metadata: { artifact_binding: { tdd: "tdd/[TDD]-widget_tests.md", owner: legacy, target: "tests/widget.test.ts" } } });
      expect(childGraph.specs.some(({ chunk_id }) => chunk_id === legacy)).toBe(false);
      const sourceVersionBytes = fs.readFileSync(e1ProjectFile(project, archive.graphPath));
      const synced = e1Data(await syncSpecgraph({ project }), "sync the actual /2 baseline").graph;
      expect(edges(synced)).toHaveLength(DIRECT_GRAPH_EDGES.length);
      expect(edges(synced)).toEqual(expect.arrayContaining(projectedEdges("baseline", DIRECT_GRAPH_EDGES)));
      expect(synced.specs.filter(({ metadata }) => metadata.artifact_binding !== undefined)
        .map(({ metadata }) => metadata.artifact_binding)).toEqual(expect.arrayContaining(DIRECT_GRAPH_BINDINGS));
      for (const [test, expectedRuns] of Object.entries(DIRECT_GRAPH_RUNS)) {
        expect(requiredRuns(synced, test)).toStrictEqual(expectedRuns);
      }
      expect(fs.readFileSync(e1ProjectFile(project, archive.graphPath))).toEqual(sourceVersionBytes);
      expect(await read(historical.id)).toEqual(old);
      expect(fs.readFileSync(historicalGraphFile)).toEqual(historicalGraphBytes);

      const scope = { ids: [], files: [] };
      const view = e1Data(await readMutationSnapshot({ project, version: parent, scope }), "read the parent graph source");
      const replacement: Specs.Edge = { src: DIRECT_EXECUTE, dst: DIRECT_REPORT, rel: "depends_on" };
      const contract = e1Data(readChunk({ snapshot: e1DirectSnapshot(project, parent), chunk: DIRECT_REPORT,
        projection: "public-interface" }), "read the alternate dependency contract");
      if (contract.state !== "present") throw new Error("missing replacement provider contract");
      const semantic = e1DirectSnapshot(project, parent);
      const reportExport: Specs.Snapshot["interfaceExports"][number] = { boundary: DIRECT_REPORT, definition: DIRECT_REPORT,
        implementation: "[TDD]-report", symbol: "formatReport", contractSha256: e1Sha256(contract.content) };
      const updatedEdges = DIRECT_GRAPH_EDGES.map((edge) => edge.rel === "depends_on" ? replacement : edge);
      const engineTest = "[FSD]-widget-engine:TEST";
      const updatedEngineRuns: Specs.TestCoverage["requiredRuns"] = [{
        id: "module_engine",
        scenario: null,
        execution: {
          select: { group: "engine-regression" },
          after: [],
          prepare: ["build"],
          timeoutMs: 41_000,
        },
      }];
      const deltaBytes = e1Data(encodeIndexedGraphDelta(view.graph, {
        ...view.graph,
        edges: updatedEdges,
        testCoverage: view.graph.testCoverage.map((coverage) => coverage.test === engineTest
          ? { ...coverage, requiredRuns: updatedEngineRuns } : coverage),
        interfaceExports: [...semantic.interfaceExports, reportExport],
        dependencyUses: [{ consumer: DIRECT_EXECUTE, provider: DIRECT_REPORT,
          boundaryConsumer: DIRECT_EXECUTE, boundaryProvider: DIRECT_REPORT, symbols: [reportExport.symbol] }],
      }), "encode the graph edge and run replacement");
      const deltaPath = e1ProjectFile(project, layout.graphPath);
      fs.writeFileSync(deltaPath, deltaBytes);
      const fullPreRead = e1TreeDigests(root);
      const updated = await read(version.id);
      expect(edges(updated)).toHaveLength(updatedEdges.length);
      expect(edges(updated)).toEqual(expect.arrayContaining(projectedEdges(version.id, updatedEdges)));
      for (const [test, expectedRuns] of Object.entries(DIRECT_GRAPH_RUNS)) {
        expect(requiredRuns(updated, test)).toStrictEqual(test === engineTest ? updatedEngineRuns : expectedRuns);
      }
      expect(await read(parent.id)).toEqual(parentGraph);
      expect(await read(historical.id)).toEqual(old);
      expect(e1TreeDigests(root)).toEqual(fullPreRead);
      expect(fs.existsSync(e1ProjectFile(project, layout.indexPath))).toBe(false);

      fs.writeFileSync(deltaPath, "{incomplete", "utf8");
      const corrupt = e1TreeDigests(root);
      const broken = await readStoredGraph({ project, version: version.id });
      expect(broken).toMatchObject({ ok: false, code: "GRAPH_UNREADABLE",
        details: { issues: expect.arrayContaining([expect.objectContaining({ file: layout.graphPath })]) } });
      expect(e1TreeDigests(root)).toEqual(corrupt);
      fs.writeFileSync(deltaPath, deltaBytes);
      fs.unlinkSync(e1ProjectFile(project, archive.graphPath));
      const missingSource = e1TreeDigests(root);
      const missing = await readStoredGraph({ project, version: version.id });
      expect(missing).toMatchObject({ ok: false, code: "SOURCE_MISSING",
        details: { issues: expect.arrayContaining([expect.objectContaining({ file: archive.graphPath })]) } });
      expect(e1TreeDigests(root)).toEqual(missingSource);
    }, "ait-specgraph/2");
  });
});
