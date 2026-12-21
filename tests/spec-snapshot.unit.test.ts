// [TDD]-spec_snapshot:TEST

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
import { createRequire } from "node:module";
import { serialize, deserialize } from "node:v8";
import { parse as parseYaml } from "yaml";
import { commitWriteSet, toPosixRel } from "../src/foundation/io.js";
import * as fileIo from "../src/foundation/io.js";
import type * as Foundation from "../src/foundation/types.js";
import { dumpModel } from "../src/foundation/yaml.js";
import * as recordCodec from "../src/foundation/yaml.js";
import { parseSpecDocument, readChunk } from "../src/doc-model/chunk-parser.js";
import {
  VersionMetaSchema,
  SpecsMutationSnapshotSchema,
  encodeIndexedGraph,
  encodeMigrationStorage,
  encodeRetiringRecord,
  hashMutation,
  hashSnapshot,
  hashStorage,
  materializeIndexedMigrationStorage,
  materializeSpecStorage,
  type Specs,
} from "../src/doc-model/schemas.js";
import type * as Protocol from "../src/protocol/types.js";
import { emptySpecState } from "../src/specgraph/graph-model.js";
import {
  openIndexedMutationSnapshot,
  querySpecRelations,
  readMutationSnapshot,
  readSpecSnapshot,
  readVersionHistorySource,
  withGenerationSourceReads,
  withVersionHistoryReads,
} from "../src/specgraph/snapshot.js";
import { proposeSpecChange } from "../src/specgraph/model.js";
import { applyLayerDecision, reviewLayer } from "../src/new-model/model-manager.js";
import { writeRepositories } from "../src/init/repository-config.js";
import { openVersion, readMigrationPreflight } from "../src/versioning/version-manager.js";
import { readActiveVersionIdentity, readVersionIdentity } from "../src/specgraph/snapshot.js";
import { execFileSync } from "node:child_process";
import { Hash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { resolveSelectedRetiringBeforeSnapshot } from "../src/orchestration/generation-receipts.js";
import * as chunkParser from "../src/doc-model/chunk-parser.js";
import type { Chunk } from "../src/doc-model/chunk-parser.js";
import * as docModelSchemas from "../src/doc-model/schemas.js";
import { hashHistory } from "../src/doc-model/schemas.js";
import { makeCompleteSnapshot } from "./fixtures/model-snapshot.js";
import { copyOrdinaryProjectFiles, ordinaryProjectRoot } from "./fixtures/lifecycle.js";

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

const E1_BASELINE_NOTE_PATH = "project-docs/docs/notes.txt";

const E1_VERSION_NOTE_PATH = `project-docs/versions/${E1_VERSION}/notes.txt`;

const E1_VERSION_UNCHUNKED_PATH = `project-docs/versions/${E1_VERSION}/tdd/notes.md`;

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

function e1DirectSnapshot(project: Protocol.ProjectContext, version: Protocol.VersionRef): Specs.Snapshot {
  const original = e1Snapshot(project, version, "indexed/1");
  const prdFile = "prd/[PRD]-widget.md";
  const coverage: Specs.TestCoverage[] = [
    { test: "[FSD]-widget:TEST", kind: "module", subjects: ["[FSD]-widget:engine"],
      testTdds: [], childTests: ["[FSD]-widget-engine:TEST"], unitTargets: [],
      requiredRuns: [{ id: "module_widget", scenario: null }] },
    { test: "[FSD]-widget-engine:TEST", kind: "module",
      subjects: ["[FSD]-widget-engine:execute", "[FSD]-widget-engine:report"], testTdds: [],
      childTests: [], unitTargets: ["[TDD]-report:TEST", "[TDD]-widget:TEST"],
      requiredRuns: [{ id: "module_engine", scenario: null }] },
    { test: "[TDD]-widget:TEST", kind: "unit", subjects: ["[TDD]-widget"], testTdds: [],
      childTests: [], unitTargets: [], requiredRuns: [{ id: "unit_widget", scenario: null }] },
    { test: "[TDD]-report:TEST", kind: "unit", subjects: ["[TDD]-report"], testTdds: [],
      childTests: [], unitTargets: [], requiredRuns: [{ id: "unit_report", scenario: null }] },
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

function e1SourceRef(
  snapshot: Specs.Snapshot,
  id: Protocol.ChunkId,
): Specs.ChunkSourceRef {
  const chunk = snapshot.chunks.find((candidate) => candidate.id === id);
  const document = snapshot.documents.find((candidate) => candidate.file === chunk?.file);
  const range = document?.chunks.find((candidate) => candidate.id === id);
  if (chunk === undefined || document === undefined || range === undefined) {
    throw new Error(`source fixture missing ${id}`);
  }
  return {
    file: chunk.file,
    documentSha256: document.sha256,
    range: e1Clone(range),
  };
}

function e1EmptyGraphDelta(): Specs.GraphDelta {
  return {
    nodes: { set: [], remove: [] },
    add: [],
    remove: [],
    artifactBindings: { set: [], removeOwners: [] },
    testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] },
    dependencyUses: { set: [], remove: [] },
  };
}

const E1_CONFIG_BYTES = new Uint8Array(Buffer.from(
  [
    "# exact shared config bytes",
    "generation_receipts:",
    "  enforcement: block",
    "target_file_existence:",
    "  enforcement: block",
    "derives_residue:",
    "  enforcement: block",
    "",
  ].join("\r\n"),
  "utf8",
));

const E1_BASELINE_NOTE_BYTES = new Uint8Array(Buffer.from(
  "baseline auxiliary note\r\nnot a specification\r\n",
  "utf8",
));

const E1_VERSION_NOTE_BYTES = new Uint8Array([
  0x6e, 0x6f, 0x74, 0x65, 0x73, 0x0d, 0x0a, 0x00, 0xff, 0x0a,
]);

const E1_VERSION_UNCHUNKED_BYTES = new Uint8Array(Buffer.from(
  "# Unchunked design note\r\n\r\nNo @id directive; preserve every byte.  \r\n",
  "utf8",
));

function e1VersionMetaBytes(): Uint8Array {
  const model = VersionMetaSchema.parse({
    version: E1_VERSION,
    created_at: "2026-11-07T00:00:00.000Z",
    merged_at: null,
    owner: "indexing-test",
    changes: [],
    dependencies: { based_on: null, conflicts_with: [], merge_after: [] },
    snapshot: null,
    phase: "prd-creating",
    title: "spec-evolution integration fixture",
    prd_locked: false,
    impl_locked: false,
    docs_commit: null,
    code_base: null,
    code_result: null,
    confirmed_plan: null,
    revert_anchor: null,
    historical_anchor_repairs: [],
    generation: null,
  });
  return new Uint8Array(Buffer.from(dumpModel(model), "utf8"));
}

function e1LoadedBytes(
  snapshot: Specs.MutationSnapshot,
  projectPath: Protocol.ProjectPath,
): Uint8Array {
  const entry = snapshot.storage.entries.find((candidate) => candidate.path === projectPath);
  if (entry === undefined || entry.state !== "loaded") {
    throw new Error(`loaded storage entry missing: ${projectPath}`);
  }
  return new Uint8Array(entry.bytes);
}

function e1StorageBytes(
  snapshot: Specs.MutationSnapshot,
): Map<Protocol.ProjectPath, Uint8Array> {
  return new Map(snapshot.storage.entries.flatMap((entry) =>
    entry.state === "loaded" ? [[entry.path, new Uint8Array(entry.bytes)] as const] : []));
}

interface E1IntegratedFixture extends E1ProjectFixture {
  initWrites: Foundation.WriteSet;
  baseline: Specs.MutationSnapshot;
  workingBefore: Specs.MutationSnapshot;
  workingAfter: Specs.MutationSnapshot;
  semanticAfter: Specs.Snapshot;
  proposal: Specs.Proposal;
  baselineBytesBeforeWorking: Map<Protocol.ProjectPath, Uint8Array>;
  commits: Foundation.CommitResult[];
}

async function e1CreateIntegratedFixture(): Promise<E1IntegratedFixture> {
  const fixture = e1ProjectFixture();
  const version: Protocol.VersionRef = { kind: "version", id: E1_VERSION };
  const commits: Foundation.CommitResult[] = [];

  const initWrites = e1OriginalGraphWrites(fixture.project);
  commits.push(await e1CommitWriteSets({
    project: fixture.project,
    writeSets: [initWrites],
    label: "empty baseline initialization",
  }));

  const emptyBaseline = e1Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "baseline" },
  }), "read initialized empty baseline");
  const baselineSemantic = e1Snapshot(fixture.project, { kind: "baseline" });
  const materializedBaseline = e1Data(materializeSpecStorage({
    before: emptyBaseline,
    after: baselineSemantic,
    history: null,
    profileState: emptyBaseline.profileState,
  }), "materialize baseline semantic state");
  const baselineFixtureWrites = e1WriteSet(fixture.project, [
    {
      path: "project-docs/.meta/config.yaml",
      before: { state: "absent" },
      action: "write",
      bytes: E1_CONFIG_BYTES,
    },
    {
      path: E1_BASELINE_NOTE_PATH,
      before: { state: "absent" },
      action: "write",
      bytes: E1_BASELINE_NOTE_BYTES,
    },
  ]);
  commits.push(await e1CommitWriteSets({
    project: fixture.project,
    writeSets: [materializedBaseline.writes, baselineFixtureWrites],
    label: "materialize complete baseline",
  }));

  const baseline = e1Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "baseline" },
  }), "reload complete baseline");
  const baselineBytesBeforeWorking = e1StorageBytes(baseline);

  const workingPrestate = e1EmptyWorkingPrestate(baseline, version);
  const workingSemantic = e1Snapshot(fixture.project, version);
  const materializedWorking = e1Data(materializeSpecStorage({
    before: workingPrestate,
    after: workingSemantic,
    history: null,
    profileState: workingPrestate.profileState,
  }), "materialize prepared working version");
  const workingFixtureWrites = e1WriteSet(fixture.project, [
    {
      path: `project-docs/.meta/versions/${E1_VERSION}.yaml`,
      before: { state: "absent" },
      action: "write",
      bytes: e1VersionMetaBytes(),
    },
    {
      path: E1_VERSION_NOTE_PATH,
      before: { state: "absent" },
      action: "write",
      bytes: E1_VERSION_NOTE_BYTES,
    },
    {
      path: E1_VERSION_UNCHUNKED_PATH,
      before: { state: "absent" },
      action: "write",
      bytes: E1_VERSION_UNCHUNKED_BYTES,
    },
  ]);
  commits.push(await e1CommitWriteSets({
    project: fixture.project,
    writeSets: [materializedWorking.writes, workingFixtureWrites],
    label: "prepare working version storage",
  }));

  const workingBefore = e1Data(await readMutationSnapshot({
    project: fixture.project,
    version,
  }), "read prepared working version");
  const modifiedRoot = [
    "<!-- @id:[TDD]-widget -->",
    "## Widget implementation",
    "实现已由当前 proposal 更新，并保留文件头和 sibling 原字节。",
    "",
  ].join("\n");
  const proposal = e1Data(proposeSpecChange({
    before: workingBefore,
    changes: {
      decisions: [{
        id: "[TDD]-widget",
        action: "modify",
        before: e1SourceRef(workingBefore.semantic, "[TDD]-widget"),
        content: modifiedRoot,
        reason: "exercise pure proposal plus finite storage writes",
      }],
      graph: e1EmptyGraphDelta(),
    },
    validation: {
      stage: "final",
      required: ["[TDD]-widget"],
      pendingAllowed: false,
      policy: e1Clone(workingBefore.policy),
    },
  }), "propose working specification change");
  if (!proposal.report.passed) {
    throw new Error(
      `proposal validation failed: ${proposal.report.issues.map((issue) => `${issue.code}:${issue.message}`).join(" | ")}`,
    );
  }
  commits.push(await e1CommitWriteSets({
    project: fixture.project,
    writeSets: [proposal.writes],
    label: "commit working specification proposal",
  }));

  const workingAfter = e1Data(await readMutationSnapshot({
    project: fixture.project,
    version,
  }), "reload committed working mutation");
  const semanticAfter = e1Data(await readSpecSnapshot({
    project: fixture.project,
    version,
  }), "reload committed working semantic snapshot");
  return {
    ...fixture,
    initWrites,
    baseline,
    workingBefore,
    workingAfter,
    semanticAfter,
    proposal,
    baselineBytesBeforeWorking,
    commits,
  };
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

describe("unit_spec_snapshot | 全量目录、当前 history/config 与 fail-closed 查询", () => {
  it("reserves only the canonical current state display across stable reads while retaining every other source and frozen old capture", { timeout: 60_000 }, async () => {
    const fixture = await e1CreateIntegratedFixture(), version: Protocol.VersionRef = { kind: "version", id: E1_VERSION };
    const root = `project-docs/versions/${E1_VERSION}`, displayPath = `${root}/state.md`, display = e1ProjectFile(fixture.project, displayPath);
    const expected = fixture.workingAfter, history = e1LoadedBytes(expected, expected.storage.layout.view.historyPath!);
    const metadata = e1ProjectFile(fixture.project, `project-docs/.meta/versions/${E1_VERSION}.yaml`), metadataBytes = fs.readFileSync(metadata);
    const assertCurrent = async () => {
      const actual = e1Data(await readMutationSnapshot({ project: fixture.project, version, expectedMutationRevision: expected.revision }), "read current display-independent source");
      expect(actual).toEqual(expected);
      expect(actual.semantic.documents.some((document) => document.file === "state.md")).toBe(false);
      expect(actual.storage.entries.some((entry) => entry.path === displayPath)).toBe(false);
      expect(actual.storage.completeRoots.flatMap((item) => item.filePaths)).not.toContain(displayPath);
      expect(e1Data(await readSpecSnapshot({ project: fixture.project, version }), "display-independent semantic")).toEqual(expected.semantic);
      expect(e1LoadedBytes(actual, expected.storage.layout.view.historyPath!)).toEqual(history);
      expect(fs.readFileSync(metadata)).toEqual(metadataBytes);
    };
    await assertCurrent();
    for (const bytes of [Buffer.from("# current display\n<!-- @id:[PRD]-display_must_not_parse -->\n"), Buffer.from([0xff, 0x00, 0x81])]) {
      fs.writeFileSync(display, bytes); await assertCurrent(); expect(fs.readFileSync(display)).toEqual(bytes);
    }
    fs.unlinkSync(display); await assertCurrent();
    for (const relative of ["state.json", "prd/state.md", "notes-new.txt", ".ait-display.stage", ".ait-display.restore"] as const) {
      const file = e1ProjectFile(fixture.project, `${root}/${relative}`), bytes = Buffer.from(`foreign full source ${relative}\0雪`);
      fs.writeFileSync(file, bytes);
      const actual = e1Data(await readMutationSnapshot({ project: fixture.project, version }), `read full source ${relative}`);
      expect(actual.revision).not.toBe(expected.revision);
      expect(actual.storage.completeRoots.flatMap((item) => item.filePaths)).toContain(`${root}/${relative}`);
      expect(e1LoadedBytes(actual, `${root}/${relative}`)).toEqual(new Uint8Array(bytes));
      expect(await readMutationSnapshot({ project: fixture.project, version, expectedMutationRevision: expected.revision })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      expect(fs.readFileSync(file)).toEqual(bytes); fs.unlinkSync(file); await assertCurrent();
    }
    // Explicit old-contract frozen capture: root state.md was an auxiliary
    // member. Build only pure immutable data; do not rewrite a live lifecycle.
    const frozenBytes = new Uint8Array(Buffer.from("old frozen display bytes\r\n\0雪"));
    const { fingerprint: _currentStorageFingerprint, ...currentStorage } = e1Clone(expected.storage);
    const oldStorage = e1RehashStorage({ ...currentStorage,
      completeRoots: expected.storage.completeRoots.map((item) => ({ ...e1Clone(item), filePaths: [...item.filePaths, displayPath].sort() })),
      entries: [...e1Clone(expected.storage.entries), { path: displayPath, key: { role: "auxiliary", version, file: "state.md" },
        state: "loaded", sha256: e1Sha256(frozenBytes), bytes: frozenBytes } satisfies Specs.StorageEntry].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
    });
    const { revision: _currentMutationRevision, ...currentMutation } = e1Clone(expected);
    const frozen = SpecsMutationSnapshotSchema.parse(e1RehashMutation({ ...currentMutation, storage: oldStorage }));
    const encoded = serialize(frozen), encodedHash = e1Sha256(encoded);
    const decoded = SpecsMutationSnapshotSchema.parse(deserialize(encoded));
    expect(decoded).toEqual(frozen); expect(e1LoadedBytes(decoded, displayPath)).toEqual(frozenBytes);
    const { fingerprint: _storageFingerprint, ...storedContent } = decoded.storage;
    const { revision: _mutationRevision, ...mutationContent } = decoded;
    expect(e1Data(hashStorage(storedContent), "old storage original hash")).toBe(oldStorage.fingerprint);
    expect(e1Data(hashMutation(mutationContent), "old mutation original hash")).toBe(frozen.revision);
    expect(frozen.revision).not.toBe(expected.revision);
    fs.writeFileSync(display, Buffer.from(frozenBytes));
    expect(await readMutationSnapshot({ project: fixture.project, version, expectedMutationRevision: frozen.revision })).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(e1Sha256(encoded)).toBe(encodedHash); expect(SpecsMutationSnapshotSchema.parse(deserialize(encoded))).toEqual(frozen);
    expect(fs.readFileSync(metadata)).toEqual(metadataBytes); expect(e1LoadedBytes(expected, expected.storage.layout.view.historyPath!)).toEqual(history);
    fs.unlinkSync(display);
    // Baseline and legacy views keep the original auxiliary rule.
    const baselineDisplayPath = "project-docs/docs/state.md", baselineDisplay = e1ProjectFile(fixture.project, baselineDisplayPath);
    fs.writeFileSync(baselineDisplay, Buffer.from(frozenBytes));
    const baseline = e1Data(await readMutationSnapshot({ project: fixture.project, version: { kind: "baseline" } }), "baseline state remains full source");
    expect(baseline.revision).not.toBe(fixture.baseline.revision); expect(e1LoadedBytes(baseline, baselineDisplayPath)).toEqual(frozenBytes);
    fs.unlinkSync(baselineDisplay);
    const legacy = e1LegacyFixture(), legacyVersion = path.join(legacy.base, "project-docs", "versions", E1_VERSION);
    fs.mkdirSync(legacyVersion, { recursive: true });
    fs.writeFileSync(path.join(legacy.project.metaRoot, "versions", `${E1_VERSION}.yaml`), e1VersionMetaBytes());
    fs.writeFileSync(path.join(legacyVersion, "state.md"), Buffer.from(frozenBytes));
    const legacySnapshot = e1Data(await readMutationSnapshot({ project: legacy.project, version }), "legacy current display remains auxiliary");
    expect(legacySnapshot.semantic.profile).toBe("legacy-v019"); expect(e1LoadedBytes(legacySnapshot, displayPath)).toEqual(frozenBytes);
  });

  it("rejects display directories, links, unsafe ancestors and Windows aliases while preserving foreign paths", { timeout: 60_000 }, async () => {
    const fixture = await e1CreateIntegratedFixture(), version: Protocol.VersionRef = { kind: "version", id: E1_VERSION };
    const root = path.join(fixture.base, "project-docs", "versions", E1_VERSION), display = path.join(root, "state.md");
    const outside = mkTmp(), bytes = Buffer.from("foreign display target\0雪"); fs.writeFileSync(path.join(outside, "foreign.bin"), bytes);
    const originalTree = e1TreeDigests(fixture.base), outsideTree = e1TreeDigests(outside);
    fs.mkdirSync(display);
    expect(await readMutationSnapshot({ project: fixture.project, version })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(fs.lstatSync(display).isDirectory()).toBe(true); expect(fs.readdirSync(display)).toEqual([]); fs.rmdirSync(display);
    fs.symlinkSync(outside, display, process.platform === "win32" ? "junction" : "dir");
    expect(await readSpecSnapshot({ project: fixture.project, version })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(fs.lstatSync(display).isSymbolicLink()).toBe(true); expect(e1TreeDigests(outside)).toEqual(outsideTree); fs.unlinkSync(display);
    const moved = path.join(outside, "original-version-root"); fs.renameSync(root, moved);
    fs.symlinkSync(moved, root, process.platform === "win32" ? "junction" : "dir");
    expect(await readMutationSnapshot({ project: fixture.project, version })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(fs.lstatSync(root).isSymbolicLink()).toBe(true); fs.unlinkSync(root); fs.renameSync(moved, root);
    expect(e1TreeDigests(fixture.base)).toEqual(originalTree);
    if (process.platform === "win32") {
      const alias = path.join(root, "STATE.md"); fs.writeFileSync(alias, bytes);
      expect(await readMutationSnapshot({ project: fixture.project, version })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      expect(fs.readFileSync(alias)).toEqual(bytes); fs.renameSync(alias, path.join(root, "display-case-temporary"));
      fs.renameSync(path.join(root, "display-case-temporary"), display);
      expect(e1Data(await readMutationSnapshot({ project: fixture.project, version }), "canonical Windows display").revision).toBe(fixture.workingAfter.revision);
      fs.unlinkSync(display);
    } else {
      const fifo = spawnSync("mkfifo", [display], { encoding: "utf8" }); expect(fifo.status, fifo.stderr).toBe(0);
      expect(await readMutationSnapshot({ project: fixture.project, version })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      expect(fs.lstatSync(display).isFIFO()).toBe(true); fs.unlinkSync(display);
    }
    expect(e1TreeDigests(fixture.base)).toEqual(originalTree); expect(e1TreeDigests(outside)).toEqual(outsideTree);
  });

  it("保留 whole bytes 与辅助文件，proposal/materializer 不静默过滤；坏源、缺源不回退", async () => {
    const fixture = await e1CreateIntegratedFixture();
    const version: Protocol.VersionRef = { kind: "version", id: E1_VERSION };
    const versionRoot = `project-docs/versions/${E1_VERSION}`;
    const versionRootFact = fixture.workingAfter.storage.completeRoots.find((root) =>
      root.root === versionRoot && root.version.kind === "version" && root.version.id === E1_VERSION);
    expect(versionRootFact?.filePaths).toContain(E1_VERSION_NOTE_PATH);
    expect(versionRootFact?.filePaths).toContain(E1_VERSION_UNCHUNKED_PATH);
    const noteEntry = fixture.workingAfter.storage.entries.find((entry) =>
      entry.path === E1_VERSION_NOTE_PATH);
    expect(noteEntry).toMatchObject({
      path: E1_VERSION_NOTE_PATH,
      key: {
        role: "auxiliary",
        version: { kind: "version", id: E1_VERSION },
        file: "notes.txt",
      },
      state: "loaded",
      sha256: e1Sha256(E1_VERSION_NOTE_BYTES),
    });
    if (noteEntry?.state !== "loaded") throw new Error("working auxiliary note not loaded");
    expect(noteEntry.bytes).toEqual(E1_VERSION_NOTE_BYTES);
    expect(fs.readFileSync(e1ProjectFile(fixture.project, E1_VERSION_NOTE_PATH)))
      .toEqual(Buffer.from(E1_VERSION_NOTE_BYTES));
    expect(fixture.proposal.writes.changes.some((change) => change.path === E1_VERSION_NOTE_PATH))
      .toBe(false);
    expect(fixture.proposal.writes.changes.some((change) =>
      change.path === E1_VERSION_UNCHUNKED_PATH)).toBe(false);
    const proposalNote = fixture.proposal.after.storage.entries.find((entry) =>
      entry.path === E1_VERSION_NOTE_PATH);
    expect(proposalNote?.state).toBe("loaded");
    if (proposalNote?.state === "loaded") expect(proposalNote.bytes).toEqual(E1_VERSION_NOTE_BYTES);
    const unchunkedEntry = fixture.workingAfter.storage.entries.find((entry) =>
      entry.path === E1_VERSION_UNCHUNKED_PATH);
    expect(unchunkedEntry).toMatchObject({
      key: {
        role: "auxiliary",
        version: { kind: "version", id: E1_VERSION },
        file: "tdd/notes.md",
      },
      state: "loaded",
      sha256: e1Sha256(E1_VERSION_UNCHUNKED_BYTES),
    });
    if (unchunkedEntry?.state !== "loaded") throw new Error("unchunked Markdown auxiliary missing");
    expect(unchunkedEntry.bytes).toEqual(E1_VERSION_UNCHUNKED_BYTES);
    expect(fixture.semanticAfter.documents.some((document) => document.file === "tdd/notes.md"))
      .toBe(false);
    expect(fixture.semanticAfter.chunks.some((chunk) => chunk.file === "tdd/notes.md"))
      .toBe(false);

    const baselineNote = fixture.baseline.storage.entries.find((entry) =>
      entry.path === E1_BASELINE_NOTE_PATH);
    expect(baselineNote).toMatchObject({
      key: { role: "auxiliary", version: { kind: "baseline" }, file: "notes.txt" },
      state: "loaded",
    });
    const prd = fixture.semanticAfter.documents.find((document) =>
      document.file === "prd/[PRD]-widget.md");
    const prdDiskPath = e1ProjectFile(
      fixture.project,
      `${versionRoot}/prd/[PRD]-widget.md`,
    );
    expect(prd?.content).toBe(fs.readFileSync(prdDiskPath, "utf8"));
    expect(prd?.content).toContain("# 产品文件头  \r\n");
    expect(prd?.content.endsWith("\r\n")).toBe(true);
    expect(prd?.sha256).toBe(e1FileDigest(prdDiskPath));
    const prdChunk = fixture.semanticAfter.chunks.find((chunk) => chunk.id === "[PRD]-widget");
    expect(prdChunk?.content.startsWith("<!-- @id:[PRD]-widget -->\r\n")).toBe(true);
    expect(prdChunk?.summary).toBe("Widget 的显式摘要");

    expect(fixture.workingAfter.history).not.toBeNull();
    expect(fixture.workingAfter.history?.batches).toHaveLength(1);
    expect(fixture.workingAfter.policy.configuredPolicy).toMatchObject({
      generationReceipts: "block",
      targetFileExistence: "block",
      derivesResidue: "block",
    });
    expect(fixture.workingAfter.policy.fingerprint).toBe(fixture.workingBefore.policy.fingerprint);
    const historyPath = fixture.workingAfter.storage.layout.view.historyPath;
    if (historyPath === null) throw new Error("working history path missing");
    const historyEntry = fixture.workingAfter.storage.entries.find((entry) => entry.path === historyPath);
    if (historyEntry?.state !== "loaded") throw new Error("working history bytes missing");
    const historyEnvelope = JSON.parse(Buffer.from(historyEntry.bytes).toString("utf8")) as {
      schema: string;
      history: Specs.ChangeHistory;
    };
    expect(historyEnvelope.schema).toBe("ait-spec-history/1");
    expect(historyEnvelope.history).toEqual(fixture.workingAfter.history);

    const noOp = e1Data(materializeSpecStorage({
      before: fixture.workingAfter,
      after: fixture.workingAfter.semantic,
      history: fixture.workingAfter.history,
      profileState: fixture.workingAfter.profileState,
    }), "materialize reloaded working state");
    expect(noOp.writes.changes).toEqual([]);
    expect(noOp.storage.fingerprint).toBe(fixture.workingAfter.storage.fingerprint);
    const noOpNote = noOp.storage.entries.find((entry) => entry.path === E1_VERSION_NOTE_PATH);
    expect(noOpNote?.state).toBe("loaded");
    if (noOpNote?.state === "loaded") expect(noOpNote.bytes).toEqual(E1_VERSION_NOTE_BYTES);
    const noOpUnchunked = noOp.storage.entries.find((entry) =>
      entry.path === E1_VERSION_UNCHUNKED_PATH);
    expect(noOpUnchunked?.state).toBe("loaded");
    if (noOpUnchunked?.state === "loaded") {
      expect(noOpUnchunked.bytes).toEqual(E1_VERSION_UNCHUNKED_BYTES);
    }

    const validMiss = e1Data(await querySpecRelations({
      project: fixture.project,
      target: "[PRD]-does_not_exist",
      version: E1_VERSION,
    }), "valid unknown relation query");
    expect(validMiss).toMatchObject({ found: false, edges: [] });

    const historyDiskPath = e1ProjectFile(fixture.project, historyPath);
    const historyBytes = fs.readFileSync(historyDiskPath);
    fs.writeFileSync(historyDiskPath, "{not valid history", "utf8");
    const badHistory = await readSpecSnapshot({ project: fixture.project, version });
    expect(badHistory.ok).toBe(false);
    if (!badHistory.ok) expect(badHistory.code).toBe("SOURCE_INVALID");
    fs.writeFileSync(historyDiskPath, historyBytes);

    const configPath = e1ProjectFile(fixture.project, "project-docs/.meta/config.yaml");
    const configBytes = fs.readFileSync(configPath);
    fs.writeFileSync(configPath, "bad: [unclosed\n", "utf8");
    const badConfigQuery = await querySpecRelations({
      project: fixture.project,
      target: "[FSD]-widget:engine",
      version: E1_VERSION,
    });
    expect(badConfigQuery.ok).toBe(false);
    if (!badConfigQuery.ok) expect(badConfigQuery.code).toBe("CONFIG_UNREADABLE");
    fs.writeFileSync(configPath, configBytes);

    const workingTddPath = e1ProjectFile(
      fixture.project,
      `${versionRoot}/tdd/[TDD]-widget.md`,
    );
    const workingTddBytes = fs.readFileSync(workingTddPath);
    fs.rmSync(workingTddPath);
    const missingWorking = await readSpecSnapshot({ project: fixture.project, version });
    expect(missingWorking.ok).toBe(false);
    if (!missingWorking.ok) expect(missingWorking.code).toBe("SOURCE_MISSING");
    const baselineStillPresent = e1Data(await readSpecSnapshot({
      project: fixture.project,
      version: { kind: "baseline" },
    }), "baseline remains independently readable");
    expect(baselineStillPresent.chunks.some((chunk) => chunk.id === "[TDD]-widget")).toBe(true);
    const missingQuery = await querySpecRelations({
      project: fixture.project,
      target: "[TDD]-widget",
      version: E1_VERSION,
    });
    expect(missingQuery.ok).toBe(false);
    fs.writeFileSync(workingTddPath, workingTddBytes);

    fs.appendFileSync(
      workingTddPath,
      "\n<!-- @id:[TDD]-widget -->\n## Duplicate source\n",
      "utf8",
    );
    const malformed = await readSpecSnapshot({ project: fixture.project, version });
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.code).toBe("SPEC_INVALID");
    const malformedQuery = await querySpecRelations({
      project: fixture.project,
      target: "[TDD]-widget",
      version: E1_VERSION,
    });
    expect(malformedQuery.ok).toBe(false);
  });

  it("reads only selected generation sections and uses their original version paths", { timeout: 60_000 }, async () => {
    await withE1InheritedIndex(async ({ project, version, parent }) => {
      const file = "fsd/[FSD]-widget.md";
      const root = "[FSD]-widget";
      const chunk = `${root}:engine`;
      const workingLayout = e1Layout(version);
      const parentLayout = e1Layout(parent);
      const originPath = `${parentLayout.documentsRoot}/${file}`;
      const original = fs.readFileSync(e1ProjectFile(project, originPath));
      const startByte = original.indexOf(`<!-- @id:${chunk} -->`);
      const endByte = original.indexOf(`<!-- @id:${root}:TEST -->`);
      expect(startByte).toBeGreaterThan(0);
      expect(endByte).toBeGreaterThan(startByte);
      const section = original.subarray(startByte, endByte);
      const range = { id: chunk, startByte, endByte, sha256: e1Sha256(section) };

      const scope = { ids: [], files: [] };
      const graphOnly = await e1ObserveIndexedRead(project, () => withGenerationSourceReads(async () => ({
        graph: e1Data(await readMutationSnapshot({ project, version, scope }), "read the working index for navigation"),
        archived: e1Data(await readMutationSnapshot({ project, version: parent, scope }), "read the merged parent for navigation"),
      })));
      expect(graphOnly.markdown).toEqual([]);
      expect(graphOnly.rangeMarkdown).toEqual([]);
      const { graph, archived } = graphOnly.value;
      expect(archived).toMatchObject({ version: parent, index: graph.index, graph: graph.graph, documents: [], origins: [] });
      expect(graph.physical).toEqual(expect.arrayContaining([workingLayout.graphPath, workingLayout.indexPath]
        .map((path) => ({ path, before: { state: "absent" } }))));
      expect(graph.index.chunks.find(({ id }) => id === root)).toMatchObject({ file });
      expect(graph.index.chunks.find(({ id }) => id === chunk)?.range).toEqual(range);
      const navigation = await e1ObserveIndexedRead(project, () => querySpecRelations({ project, version: version.id, target: root }));
      expect(navigation.markdown).toEqual([]);
      expect(navigation.rangeMarkdown).toEqual([]);
      expect(e1Data(navigation.value, "navigate the containing FSD by graph ID")).toMatchObject({ found: true });
      const expectedMutationRevision = graph.mutationRevision;

      const partial = await e1ObserveIndexedRead(project, () => readMutationSnapshot({ project, version,
        expectedMutationRevision, selection: { files: [], chunks: [chunk, chunk] } }));
      expect(partial.markdown).toEqual([]);
      expect(partial.rangeMarkdown).toEqual([originPath]);
      for (const metadataPath of [parentLayout.graphPath, parentLayout.indexPath]) {
        expect(graphOnly.requests.filter(({ path }) => path === metadataPath), metadataPath).toHaveLength(1);
        expect(partial.requests.filter(({ path }) => path === metadataPath), metadataPath).toHaveLength(1);
      }
      expect(partial.requests.filter(({ path }) => path.endsWith(".md"))).toEqual([
        { path: originPath, range: { startByte, endByte } },
      ]);
      const selected = e1Data(partial.value, "read just the requested FSD responsibility");
      expect(selected.view).toMatchObject({ version, documents: [], origins: [], index: graph.index, graph: graph.graph,
        revision: graph.revision, mutationRevision: expectedMutationRevision });
      expect(selected.sections).toEqual([{
        source: { file, chunk, version, sha256: range.sha256 },
        originVersion: parent, originPath, range, content: section.toString("utf8"),
      }]);

      const full = await e1ObserveIndexedRead(project, () => readMutationSnapshot({ project, version,
        expectedMutationRevision, selection: { files: [file, file], chunks: [chunk, root] } }));
      expect(full.markdown).toEqual([originPath]);
      expect(full.rangeMarkdown).toEqual([]);
      expect(full.requests.filter(({ path }) => path.endsWith(".md"))).toEqual([
        { path: originPath, range: undefined },
      ]);
      const selectedFile = e1Data(full.value, "read the exact whole FSD once for overlapping selections");
      expect(selectedFile.sections).toEqual([]);
      expect(selectedFile.view.origins).toEqual([{ file, path: originPath }]);
      expect(selectedFile.view.documents).toEqual([expect.objectContaining({
        file, version, content: original.toString("utf8"), sha256: e1Sha256(original),
      })]);
      const complete = e1Data(await readMutationSnapshot({ project, version }), "fully verify the same working version");
      expect(selectedFile.view.revision).toBe(complete.semantic.revision);
      expect(selectedFile.view.mutationRevision).toBe(complete.revision);

      const prdFile = "prd/[PRD]-widget.md";
      const prdId = "[PRD]-widget";
      const prd = complete.semantic.chunks.find(({ id }) => id === prdId)!;
      const prdDocument = complete.semantic.documents.find(({ file }) => file === prdFile)!;
      const prdRange = prdDocument.chunks.find(({ id }) => id === prdId)!;
      const request = "更新需求正文并保留来源绑定";
      const discussion = e1Data(await reviewLayer({ project, layer: "prd", request, scope: { kind: "prd", file: prdFile } }),
        "discuss a working document rewrite");
      const revised = prd.content.replace("Widget product", "Widget product 原件");
      e1Data(await applyLayerDecision({ project, layer: "prd", request, contextToken: discussion.contextToken,
        changes: { decisions: [{ id: prdId, action: "modify", reason: request, content: revised,
          before: { file: prdFile, documentSha256: prdDocument.sha256, range: prdRange } }], graph: e1EmptyGraphDelta() },
      }), "accept a working document rewrite");

      const workingSelection = { project, version, selection: { files: [], chunks: [prdId] } };
      const stale = await e1ObserveIndexedRead(project, () => readMutationSnapshot({ ...workingSelection, expectedMutationRevision }));
      expect(stale.value).toMatchObject({ ok: false, code: "STALE_INPUT",
        details: { issues: [expect.objectContaining({ field: "expectedMutationRevision" })] } });
      expect(stale.markdown).toEqual([]);
      expect(stale.rangeMarkdown).toEqual([]);

      const working = e1Data(await readMutationSnapshot(workingSelection), "read the newly bound working bytes");
      expect(working.view.physical).toContainEqual({ path: workingLayout.graphPath, before: { state: "absent" } });
      const workingPath = `${workingLayout.documentsRoot}/${prdFile}`;
      const diskPath = e1ProjectFile(project, workingPath);
      expect(working.sections).toEqual([expect.objectContaining({
        source: { file: prdFile, chunk: prdId, version, sha256: e1Sha256(revised) },
        originVersion: version, originPath: workingPath, content: revised,
      })]);
      const workingBytes = fs.readFileSync(diskPath);
      const { startByte: workingStart, endByte: workingEnd } = working.sections[0]!.range;
      const corrupt = Buffer.from(workingBytes);
      corrupt[workingStart] = 0xff;
      const changedByte = workingBytes.indexOf("Widget product 原件", workingStart);
      expect(changedByte).toBeGreaterThanOrEqual(workingStart);
      expect(changedByte).toBeLessThan(workingEnd);
      const digestMismatch = Buffer.from(workingBytes);
      digestMismatch[changedByte] = "w".charCodeAt(0);
      const boundSelection = { ...workingSelection, expectedMutationRevision: working.view.mutationRevision };
      const location = { details: { issues: [expect.objectContaining({ file: prdFile, chunk: prdId })] } };
      for (const damaged of [digestMismatch, corrupt, workingBytes.subarray(0, workingEnd - 1)]) {
        fs.writeFileSync(diskPath, damaged);
        const invalid = await e1ObserveIndexedRead(project, () => readMutationSnapshot(boundSelection));
        expect(invalid.value).toMatchObject({ ok: false, code: "SOURCE_INVALID", ...location });
        expect(invalid.markdown).toEqual([]);
        expect(invalid.rangeMarkdown).toEqual([workingPath]);
      }
      const invalidInScope = await e1ObserveIndexedRead(project, () => withGenerationSourceReads(
        () => readMutationSnapshot(boundSelection),
      ));
      expect(invalidInScope.value).toMatchObject({ ok: false, code: "SOURCE_INVALID", ...location });
      expect(invalidInScope.markdown).toEqual([]);
      expect(invalidInScope.rangeMarkdown).toEqual([workingPath]);
      fs.unlinkSync(diskPath);
      const missing = await e1ObserveIndexedRead(project, () => readMutationSnapshot(boundSelection));
      expect(missing.value).toMatchObject({ ok: false, code: "SOURCE_MISSING", ...location });
      expect(missing.markdown).toEqual([]);
      expect(missing.rangeMarkdown).toEqual([]);
    });
  });

  it("keeps explicit conversion originals bound to the merged archive while navigating the target graph", { timeout: 60_000 }, async () => {
    await withE1InheritedIndex(async ({ project, version, parent }) => {
      const baseline = { kind: "baseline" } as const;
      const file = "fsd/[FSD]-widget.md";
      const originPath = `${e1Layout(parent).documentsRoot}/${file}`;
      const bytes = fs.readFileSync(e1ProjectFile(project, originPath));
      const sha256 = e1Sha256(bytes);
      const { navigation, archived } = await withGenerationSourceReads(async () => ({
        navigation: await e1ObserveIndexedRead(project, () => readMutationSnapshot({ project, version,
          selection: { files: [], chunks: [] } })),
        archived: await e1ObserveIndexedRead(project, () => readMutationSnapshot({ project, version,
          scope: { ids: [], files: [] } })),
      }));
      expect(navigation.markdown).toEqual([]);
      expect(navigation.rangeMarkdown).toEqual([]);
      const current = e1Data(navigation.value, "navigate the explicit conversion without opening source Markdown");
      expect(current.sections).toEqual([]);
      expect(current.view).toMatchObject({ version, documents: [], graph: { graphSchema: "ait-specgraph/2", nodes: [] },
        business: { migration: { sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2" } } });

      expect(archived.markdown).toContain(originPath);
      expect(archived.markdown).not.toContain(`${e1Layout(baseline).documentsRoot}/${file}`);
      expect(archived.markdown).not.toContain(`${e1Layout(version).documentsRoot}/${file}`);
      const resolved = e1Data(archived.value, "resolve original files from the merged conversion source");
      expect(resolved).toMatchObject({ version, documents: [], revision: current.view.revision,
        mutationRevision: current.view.mutationRevision });
      expect(resolved.migrationSourceOrigins).toContainEqual({ file, version: baseline, sha256, originPath, originVersion: parent });
      expect(resolved.business.migration?.sourceDocuments).toContainEqual(expect.objectContaining({
        file, version: baseline, sha256, content: bytes.toString("utf8"),
      }));
      expect(resolved.physical).toContainEqual({ path: originPath, before: { state: "loaded", sha256 } });

      const migration = resolved.business.migration!;
      const prdFile = "prd/[PRD]-widget.md";
      const prdId = "[PRD]-widget";
      const originalPrd = migration.sourceDocuments.find(({ file }) => file === prdFile)!;
      const { content: originalChunk, ...chunkIdentity } = migration.sourceChunks.find(({ id }) => id === prdId)!;
      const range = originalPrd.chunks.find(({ id }) => id === prdId)!;
      const originalPath = e1Layout(parent).documentsRoot + "/" + prdFile;
      const diskPath = e1ProjectFile(project, originalPath);
      const originalBytes = fs.readFileSync(diskPath);
      expect(originalBytes.subarray(range.startByte, range.endByte).toString("utf8")).toBe(originalChunk);
      expect(range.startByte).toBeGreaterThan(0);

      const compact = e1Data(materializeIndexedMigrationStorage({ before: resolved, migration,
        originals: migration.sourceDocuments }), "store the verified migration originals by reference");
      expect(compact.after.migrationSourceReferences).toContainEqual({ file: prdFile, version: baseline, sha256: originalPrd.sha256 });
      if (compact.writes.changes.length > 0) {
        await e1CommitWriteSets({ project, writeSets: [compact.writes], label: "store the compact migration fixture" });
      }
      // The read probe also covers this compact envelope before the version has any current documents.
      fs.mkdirSync(e1ProjectFile(project, e1Layout(version).documentsRoot), { recursive: true });
      const read = (migrationPrdChunks: string[]) => e1ObserveIndexedRead(project, () => readMutationSnapshot({ project, version,
        expectedMutationRevision: compact.after.mutationRevision, selection: { files: [], chunks: [], migrationPrdChunks } }));
      const head = await read([]);
      expect(head.markdown).toEqual([]);
      expect(head.rangeMarkdown).toEqual([]);
      const identities = e1Data(head.value, "read index-bound migration identities without Markdown");
      expect(identities.view).toMatchObject({ version, documents: [], origins: [] });
      expect(chunkIdentity.source.version).toEqual(baseline);
      expect(identities.view.migrationPrdSources).toEqual([chunkIdentity]);
      expect(identities.view.business.migration?.sourceChunks.some(({ id }) => id === prdId)).toBe(false);
      expect(identities.migrationPrdSections ?? []).toEqual([]);

      const selected = await read([prdId, prdId]);
      expect(selected.markdown).toEqual([]);
      expect(selected.rangeMarkdown).toEqual([originalPath]);
      const loaded = e1Data(selected.value, "read the original PRD range once");
      expect(loaded.view).toEqual(identities.view);
      expect(loaded.sections).toEqual([]);
      expect(loaded.migrationPrdSections).toEqual([{ source: chunkIdentity.source, originVersion: parent,
        originPath: originalPath, range, content: originalChunk }]);

      const location = { details: { issues: [expect.objectContaining({ file: prdFile, chunk: prdId })] } };
      const altered = Buffer.from(originalBytes);
      altered[range.startByte] = 0xff;
      try {
        fs.writeFileSync(diskPath, altered);
        const corrupt = await read([prdId]);
        expect(corrupt.value).toMatchObject({ ok: false, code: "SOURCE_INVALID", ...location });
        expect(corrupt.markdown).toEqual([]);
        expect(corrupt.rangeMarkdown).toEqual([originalPath]);
        fs.unlinkSync(diskPath);
        const missing = await read([prdId]);
        expect(missing.value).toMatchObject({ ok: false, code: "SOURCE_MISSING", ...location });
        expect(missing.markdown).toEqual([]);
        expect(missing.rangeMarkdown).toEqual([]);
      } finally {
        fs.writeFileSync(diskPath, originalBytes);
      }

      const retiredRoot = migration.sourceChunks.find(({ id }) => id === "[FSD]-widget")!;
      const sourceRevision = migration.observation.specRevision;
      const reason = "旧模块设计已退役";
      const retirement: Specs.RetiringSlice = {
        id: `ret-${e1Sha256(`${sourceRevision}\u0000${retiredRoot.id}`)}`,
        sourceRevision,
        roots: [retiredRoot.id],
        reason: `${retiredRoot.id}: ${reason}`,
        obligations: [],
        documents: migration.sourceDocuments,
        chunks: migration.sourceChunks,
        edges: migration.sourceEdges,
        artifacts: migration.artifacts.flatMap(({ owner, path: target }) => {
          const chunk = migration.sourceChunks.find(({ id }) => id === owner);
          return chunk === undefined ? [] : [{ owner: chunk.id, target, tdd: chunk.file }];
        }),
        testCoverage: migration.sourceTestCoverage,
        interfaceExports: migration.sourceInterfaceExports,
        dependencyUses: migration.sourceDependencyUses,
      };
      const layout = layoutFor(version, true);
      const retirementPath = e1ProjectFile(project, layout.retiringPath);
      const retiredMigration = { ...migration, dispositions: { ...migration.dispositions, chunks: [{
        source_id: retiredRoot.id, before_hash: retiredRoot.source.sha256, action: "retire" as const, target_ids: [], reason,
      }] } };
      const writeMigration = (state: NonNullable<Specs.Snapshot["migration"]>) =>
        fs.writeFileSync(e1ProjectFile(project, layout.migrationPath!), e1Data(
          encodeMigrationStorage(state, migration.sourceDocuments), "encode the migration dispositions and artifact states"));
      writeMigration(retiredMigration);
      const writeRetirement = (slice: Specs.RetiringSlice) => fs.writeFileSync(retirementPath, e1Data(
        encodeRetiringRecord({ schema: "ait-spec-retiring/1", slices: [slice] }), "encode compact retirement decisions"));
      writeRetirement(retirement);

      const readGeneration = () => e1ObserveIndexedRead(project, () => readMutationSnapshot({ project, version,
        selection: { files: [], chunks: [] } }));
      const readFinalConfirmation = () => e1ObserveIndexedRead(project, () => readMutationSnapshot({ project, version,
        selection: { files: [], chunks: [] }, finalConfirmation: true }));
      const readComplete = () => e1ObserveIndexedRead(project, () => readMutationSnapshot({ project, version }));
      const complete = await readComplete();
      const full = e1Data(complete.value, "restore the retirement slice for a complete read");
      expect(complete.markdown).toContain(originPath);
      expect(full.semantic.documents).toEqual([]);
      expect(full.semantic.retiring).toEqual([retirement]);
      const restoredSlice = full.semantic.retiring[0]!;
      const retiredFiles = new Set(restoredSlice.documents.map(({ file }) => file));
      const chunkIds = restoredSlice.chunks.filter(({ file }) => retiredFiles.has(file)).map(({ id }) => id).sort();
      expect(chunkIds).toContain("[FSD]-widget:engine");

      const retiredDiskPath = e1ProjectFile(project, originPath);
      fs.unlinkSync(retiredDiskPath);
      try {
        const generation = await readGeneration();
        expect(generation.markdown).toEqual([]);
        expect(generation.rangeMarkdown).toEqual([]);
        const { view } = e1Data(generation.value, "read generation with an unselected retired document missing");
        expect(view.business.retiring).toEqual([]);
        expect(view.business.retirementBindings?.map(({ id, sourceRevision, roots, chunkIds, obligations, obligationSources }) =>
          ({ id, sourceRevision, roots, chunkIds, obligations, obligationSources }))).toEqual([{
          id: retirement.id, sourceRevision, roots: retirement.roots, chunkIds, obligations: [], obligationSources: undefined,
        }]);
        expect(view.revision).toBe(full.semantic.revision);
        expect(view.storageFingerprint).toBe(full.storage.fingerprint);
        expect(view.historyFingerprint).toBe(e1Data(hashHistory(full.history), "hash the complete history"));
        expect(view.mutationRevision).toBe(full.revision);
        expect((await readComplete()).value).toMatchObject({ ok: false, code: "SOURCE_MISSING",
          details: { issues: [expect.objectContaining({ file, field: "migration.sourceDocuments" })] } });
      } finally {
        fs.writeFileSync(retiredDiskPath, bytes);
      }

      writeRetirement({ ...retirement, id: `ret-${"0".repeat(64)}` });
      try {
        expect((await readGeneration()).value).toMatchObject({ ok: false, code: "SOURCE_INVALID",
          details: { issues: [expect.objectContaining({ file: layout.retiringPath })] } });
      } finally {
        writeRetirement(retirement);
      }

      const parentGraphPath = e1Layout(parent).graphPath;
      const parentGraphDisk = e1ProjectFile(project, parentGraphPath);
      const parentGraphBytes = fs.readFileSync(parentGraphDisk);
      fs.unlinkSync(parentGraphDisk);
      try {
        expect((await readGeneration()).value).toMatchObject({ ok: false, code: "SOURCE_MISSING",
          details: { issues: [expect.objectContaining({ file: parentGraphPath })] } });
      } finally {
        fs.writeFileSync(parentGraphDisk, parentGraphBytes);
      }

      const owner = "[TDD]-widget";
      const target = "src/widget.ts";
      const oldTdd = migration.sourceChunks.find(({ id }) => id === owner)!;
      const oldDocument = migration.sourceDocuments.find(({ file }) => file === oldTdd.file)!;
      const oldTddPath = `${e1Layout(parent).documentsRoot}/${oldTdd.file}`;
      const artifactPath = e1ProjectFile(project, target);
      const beforeSha256 = e1Sha256(fs.readFileSync(artifactPath));
      const evidenceId = "grc-widget-delete";
      const obligation = { owner, target, evidenceId: null };
      const artifactRetirement: Specs.RetiringSlice = {
        ...retirement,
        id: `ret-${e1Sha256(`${sourceRevision}\u0000${owner}`)}`,
        roots: [owner],
        reason: "旧制品已退役",
        obligations: [obligation],
      };
      writeRetirement(artifactRetirement);
      const retiringArtifact: NonNullable<Specs.Snapshot["migration"]> = {
        ...retiredMigration,
        dispositions: {
          ...retiredMigration.dispositions,
          chunks: [{ source_id: owner, before_hash: oldTdd.source.sha256, action: "retire", target_ids: [], reason }],
          artifacts: [{ source_path: target, before_sha256: beforeSha256, action: "retire", target_owner_chunk: null, reason }],
        },
        artifactStates: migration.artifactStates.map((state) => state.sourcePath === target
          ? { ...state, action: "retire", status: "pending", currentSha256: beforeSha256, evidenceId: null } : state),
      };
      const recordDeletion = (receipt: string | null): NonNullable<Specs.Snapshot["migration"]> => ({
        ...retiringArtifact,
        artifactStates: retiringArtifact.artifactStates.map((state) => state.sourcePath === target
          ? { ...state, status: "verified", currentSha256: null, evidenceId: receipt } : state),
        expectedArtifacts: retiringArtifact.expectedArtifacts.map((artifact) => artifact.path === target
          ? { ...artifact, sha256: null } : artifact),
      });
      const expectOriginalRetirementSources = (view: docModelSchemas.IndexedView) => {
        expect(view.business.migration?.sourceChunks).toContainEqual(oldTdd);
        expect(view.business.migration?.sourceDocuments).toContainEqual(oldDocument);
        expect(view.migrationSourceOrigins).toContainEqual({ file: oldTdd.file, version: oldDocument.version,
          sha256: oldDocument.sha256, originPath: oldTddPath, originVersion: parent });
        expect(view.physical).toContainEqual({ path: oldTddPath, before: { state: "loaded", sha256: oldDocument.sha256 } });
        const restored = e1Data(resolveSelectedRetiringBeforeSnapshot({
          snapshot: { ...view.graph, ...view.business, project, version, profile: view.profileState.view,
            revision: view.revision, projection: view.projection },
          tdd: oldTdd.file,
          target,
        }), "resolve the original delete design against the restored migration sources");
        expect(restored.profile).toBe("spec-evolution/1");
        expect(restored.chunks).toContainEqual(oldTdd);
        expect(restored.documents).toContainEqual(oldDocument);
      };
      const expectOriginalRetirement = async (label: string) => {
        const observed = await readGeneration();
        expect(observed.markdown).toContain(oldTddPath);
        const { view } = e1Data(observed.value, label);
        expect(view.business.retirementBindings).toBeUndefined();
        expect(view.business.retiring).toEqual([expect.objectContaining({
          id: artifactRetirement.id,
          obligations: [obligation],
          chunks: expect.arrayContaining([oldTdd]),
          artifacts: expect.arrayContaining([{ owner, target, tdd: oldTdd.file }]),
        })]);
        expectOriginalRetirementSources(view);
        return view;
      };
      writeMigration(retiringArtifact);
      const pendingGeneration = await expectOriginalRetirement("materialize the pending retirement for delete generation");
      const expectPendingFinalBinding = async () => {
        const observed = await readFinalConfirmation();
        expect(observed.markdown).toEqual([]);
        expect(observed.rangeMarkdown).toEqual([]);
        const { view } = e1Data(observed.value, "read the pending approved retirement for final confirmation");
        expect(view.mutationRevision).toBe(pendingGeneration.mutationRevision);
        expect(view.business.retiring).toEqual([]);
        expect(view.business.migration?.sourceChunks.some(({ id }) => id === owner)).toBe(false);
        expect(view.business.migration?.artifactStates).toContainEqual(expect.objectContaining({
          sourcePath: target, action: "retire", status: "pending", evidenceId: null,
        }));
        expect(view.business.retirementBindings).toEqual([expect.objectContaining({
          id: artifactRetirement.id, sourceRevision, roots: [owner], obligations: [obligation],
          obligationSources: [oldTdd.source],
          documents: expect.arrayContaining([{ file: oldTdd.file, version: baseline, sha256: oldDocument.sha256 }]),
        })]);
      };
      await expectPendingFinalBinding();
      const driftedBytes = Buffer.from("unexpected retirement target content\n");
      const originalArtifact = fs.readFileSync(artifactPath);
      fs.writeFileSync(artifactPath, driftedBytes);
      try {
        const changedTarget = await readFinalConfirmation();
        expect(changedTarget.markdown).toContain(oldTddPath);
        const { view } = e1Data(changedTarget.value, "retain full retirement sources when the pending artifact bytes differ");
        expect(view.business.retirementBindings).toBeUndefined();
        expectOriginalRetirementSources(view);
      } finally {
        fs.writeFileSync(artifactPath, originalArtifact);
      }
      writeMigration(recordDeletion(evidenceId));
      await expectOriginalRetirement("materialize the retirement while the target still exists");
      fs.unlinkSync(artifactPath);
      writeMigration(retiringArtifact);
      await expectPendingFinalBinding();
      fs.unlinkSync(parentGraphDisk);
      try {
        const missing = await readFinalConfirmation();
        expect(missing.markdown).toEqual([]);
        expect(missing.rangeMarkdown).toEqual([]);
        expect(missing.value).toMatchObject({ ok: false, code: "SOURCE_MISSING",
          details: { issues: [expect.objectContaining({ file: parentGraphPath })] } });
      } finally {
        fs.writeFileSync(parentGraphDisk, parentGraphBytes);
      }
      writeMigration(recordDeletion(null));
      await expectOriginalRetirement("materialize the absent retirement without a recorded receipt");

      writeMigration(recordDeletion(evidenceId));
      const settledFull = e1Data((await readComplete()).value, "restore the completed historical retirement");
      const oldTddDisk = e1ProjectFile(project, oldTddPath);
      const oldTddBytes = fs.readFileSync(oldTddDisk);
      expect(e1Sha256(oldTddBytes)).toBe(oldDocument.sha256);
      fs.unlinkSync(oldTddDisk);
      const settled = await readGeneration().finally(() => fs.writeFileSync(oldTddDisk, oldTddBytes));
      expect(settled.markdown).toEqual([]);
      expect(settled.rangeMarkdown).toEqual([]);
      const { view: settledView } = e1Data(settled.value, "bind the completed retirement from index and graph metadata");
      expect(settledView.business.retiring).toEqual([]);
      expect(settledView.graph.artifacts).toEqual([]);
      expect(settledView.business.migration?.artifactStates).toContainEqual(expect.objectContaining({
        sourcePath: target, action: "retire", status: "verified", currentSha256: null, evidenceId,
      }));
      expect(settledView.business.retirementBindings).toEqual([expect.objectContaining({
        id: artifactRetirement.id,
        sourceRevision,
        roots: [owner],
        obligations: [obligation],
        obligationSources: [oldTdd.source],
        documents: expect.arrayContaining([{ file: oldTdd.file, version: baseline, sha256: oldDocument.sha256 }]),
        chunkIds,
      })]);
      expect(settledView.revision).toBe(settledFull.semantic.revision);
      expect(settledView.mutationRevision).toBe(settledFull.revision);

      const generationWithBody = await e1ObserveIndexedRead(project, () => readMutationSnapshot({ project, version,
        selection: { files: [], chunks: [], migrationPrdChunks: [prdId] } }));
      expect(generationWithBody.markdown).toContain(oldTddPath);
      const design = e1Data(generationWithBody.value, "read the original design for generation when requested");
      expect(design.migrationPrdSections).toEqual([{ source: chunkIdentity.source, originVersion: parent,
        originPath: originalPath, range, content: originalChunk }]);
      expect(design.view.business.retirementBindings).toBeUndefined();
      expect(design.view.business.retiring).toEqual(settledFull.semantic.retiring);
      expect(design.view.mutationRevision).toBe(settledView.mutationRevision);
      expectOriginalRetirementSources(design.view);

      writeRetirement({ ...artifactRetirement, obligations: [{ ...obligation, evidenceId: "grc-different-delete" }] });
      for (const readRetirement of [readGeneration, readFinalConfirmation]) {
        const mismatched = await readRetirement();
        expect(mismatched.markdown).toEqual([]);
        expect(mismatched.rangeMarkdown).toEqual([]);
        expect(mismatched.value).toMatchObject({ ok: false, code: "SOURCE_INVALID",
          details: { issues: [expect.objectContaining({ file: target, chunk: owner })] } });
      }
    }, "graph-conversion");
  });
});

async function withE1InheritedIndex(run: (input: E1ProjectFixture & {
  parent: { kind: "version"; id: string };
  version: { kind: "version"; id: string };
  historical: { kind: "version"; id: string };
}) => Promise<void>, mode: "ait-specgraph/1" | "ait-specgraph/2" | "graph-conversion" = "ait-specgraph/1"): Promise<void> {
  const fixture = e1ProjectFixture();
  const { project } = fixture;
  const baseline = { kind: "baseline" } as const;
  const direct = mode === "ait-specgraph/2";
  const conversion = mode === "graph-conversion";
  const bindHost = direct || conversion;
  const historical = { kind: "version", id: "v0.20" } as const;
  const parent = { kind: "version", id: "v0.22" } as const;
  // Keep the original non-monotonic case. The /2 and conversion cases advance from their tagged parent.
  const version = { kind: "version", id: bindHost ? "v0.23" : E1_VERSION } as const;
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
    if (bindHost) configure(project.cwd);
    if (conversion) {
      fs.writeFileSync(path.join(project.cwd, ".gitignore"), "project-docs/\ngit-home/\n");
      for (const { target } of parentSnapshot.artifacts) {
        const file = e1ProjectFile(project, target);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "export {};\n");
      }
      writeRepositories(project.cwd, { hostUrl: ".", docsUrl: "project-docs" });
      gitIn(project.cwd, "add", "--", ".gitignore", ...parentSnapshot.artifacts.map(({ target }) => target));
    }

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
      const codeResult = bindHost ? commit(project.cwd, `host fixture for ${id}`, "--allow-empty") : null;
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
    if (conversion) {
      const preflight = e1Data(await readMigrationPreflight({ project }), "read the committed graph conversion source");
      expect(preflight).toMatchObject({ sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2",
        hostCommit: parentCode });
      const opened = e1Data(await openVersion({ project, version: version.id,
        migration: { protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint },
      }), "open explicit graph conversion");
      expect(opened).toMatchObject({ phase: "empty", basedOn: parent.id, binding: { codeBase: parentCode },
        migration: { baselineFingerprint: preflight.baselineFingerprint } });
    } else {
      expect(e1Data(await openVersion({ project, version: version.id }), "open an ordinary indexed child"))
        .toMatchObject({ phase: "empty", basedOn: parent.id, binding: { codeBase: parentCode } });
    }
    await run({ ...fixture, parent, version, historical: direct ? historical : parent });
  } finally {
    for (const { key, original } of previous) {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  }
}

async function e1ObserveIndexedRead<T>(project: Protocol.ProjectContext, run: () => Promise<T>) {
  const readBytes = vi.spyOn(fileIo, "readBytes");
  const asyncRead = vi.spyOn(e1MutableFs.promises, "readFile");
  const syncRead = vi.spyOn(e1MutableFs, "readFileSync");
  const open = vi.spyOn(e1MutableFs.promises, "open");
  const write = vi.spyOn(e1MutableFs.promises, "writeFile");
  const rename = vi.spyOn(e1MutableFs.promises, "rename");
  const markdownPaths = ([file]: [unknown, ...unknown[]]) =>
    typeof file === "string" && file.endsWith(".md") ? [toPosixRel(project.cwd, file)] : [];
  try {
    const value = await run();
    const markdown = [...asyncRead.mock.calls, ...syncRead.mock.calls].flatMap(markdownPaths);
    const rangeMarkdown = open.mock.calls.flatMap(markdownPaths);
    expect(write).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    const requests = readBytes.mock.calls.map(([{ path, range }]) => ({ path, range }));
    return { value, markdown: markdown.sort(), rangeMarkdown, requests };
  } finally {
    readBytes.mockRestore();
    asyncRead.mockRestore();
    syncRead.mockRestore();
    open.mockRestore();
    write.mockRestore();
    rename.mockRestore();
  }
}

describe("indexed snapshot source and logical version identity", () => {
  it("reads only the selected inherited bytes and records a distinct physical write prestate", { timeout: 60_000 }, async () => {
    await withE1InheritedIndex(async ({ project, version }) => {
      const file = "prd/[PRD]-widget.md";
      const id = "[PRD]-widget";
      const layout = e1Layout(version);
      const sourcePath = `project-docs/docs/${file}`;
      const childPath = `${layout.documentsRoot}/${file}`;
      const workspace = path.dirname(project.docsRoot);
      const before = e1TreeDigests(workspace);
      const graphOnly = await e1ObserveIndexedRead(project, () => openIndexedMutationSnapshot({ project, version }));
      const opened = e1Data(graphOnly.value, "open the effective graph and index without Markdown");
      const graph = opened.view;
      expect(graph).toMatchObject({ version, documents: [], origins: [], scope: { ids: [], files: [] } });
      expect(graphOnly.markdown).toEqual([]);
      expect(graphOnly.rangeMarkdown).toEqual([]);
      expect(graphOnly.requests.filter(({ path }) => path.endsWith(".md"))).toEqual([]);
      expect(graphOnly.requests.filter(({ path }) => path === E1_PROFILE_PATH)).toHaveLength(1);

      const selectedScope = { ids: [id], files: [file] };
      const observed = await e1ObserveIndexedRead(project, async () => {
        const selected = e1Data(await opened.readScope({ ids: [id, id], files: [file, file] }), "select the inherited file");
        const repeated = e1Data(await opened.readScope(selectedScope), "select the same source in the same view");
        expect(repeated).toEqual(selected);
        return selected;
      });
      expect(observed.markdown).toEqual([sourcePath]);
      expect(observed.rangeMarkdown).toEqual([]);
      expect(observed.requests.filter(({ path }) => path.startsWith("project-docs/.meta/"))).toEqual([]);
      const partial = observed.value;
      expect(partial).toMatchObject({ version, scope: selectedScope, index: graph.index, graph: graph.graph,
        history: graph.history, mutationRevision: graph.mutationRevision, storageFingerprint: graph.storageFingerprint });
      expect(opened.view.documents).toEqual([]);
      const whole = e1Data(await readMutationSnapshot({ project, version }), "verify the full effective capture");
      expect(partial.documents.map(({ file }) => file)).toEqual([file]);
      expect(partial.documents[0]?.content).toBe(fs.readFileSync(e1ProjectFile(project, sourcePath), "utf8"));
      expect(partial.origins).toContainEqual({ file, path: sourcePath });
      expect(partial.physical).toContainEqual({ path: childPath, before: { state: "absent" } });
      expect(partial.revision).toBe(graph.revision);
      expect(partial.revision).toBe(whole.semantic.revision);
      expect(partial.mutationRevision).toBe(whole.revision);
      expect(e1TreeDigests(workspace)).toEqual(before);

      const old = partial.documents[0]!;
      const row = partial.index.chunks.find((entry) => entry.id === id)!;
      const raw = Buffer.from(old.content, "utf8").subarray(row.range.startByte, row.range.endByte).toString("utf8");
      const request = "保留完整索引来源并修改一个条目";
      const scope = { kind: "prd", file } as const;
      const discussion = e1Data(await reviewLayer({ project, layer: "prd", request, scope }), "discuss one inherited file");
      e1Data(await applyLayerDecision({ project, layer: "prd", request, contextToken: discussion.contextToken,
        changes: { decisions: [{ id, action: "modify", reason: request, before: { file, documentSha256: old.sha256, range: row.range },
          content: raw.replace("Widget product", "Widget product 中文") }], graph: e1EmptyGraphDelta() } }), "accept the new physical file");
      const reopened = e1Data(await openIndexedMutationSnapshot({ project, version }), "open the independently changed version");
      expect(reopened.view.mutationRevision).not.toBe(graph.mutationRevision);
      const changed = e1Data(await reopened.readScope({ ids: [id], files: [] }), "read the same target in the child");
      expect(changed.mutationRevision).toBe(reopened.view.mutationRevision);
      expect(changed.origins).toContainEqual({ file, path: childPath });
      expect(changed.physical).toContainEqual({ path: childPath,
        before: { state: "loaded", sha256: e1FileDigest(e1ProjectFile(project, childPath)) } });
      expect(changed.documents[0]?.content).toContain("Widget product 中文");
      expect(partial.documents[0]?.content).toBe(old.content);
      expect(await readMutationSnapshot({ project, version, scope: { ids: [id], files: [] },
        expectedMutationRevision: partial.mutationRevision })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      const stale = await e1ObserveIndexedRead(project, () => openIndexedMutationSnapshot({ project, version,
        expectedMutationRevision: graph.mutationRevision }));
      expect(stale.value).toMatchObject({ ok: false, code: "STALE_INPUT",
        details: { issues: [expect.objectContaining({ field: "expectedMutationRevision" })] } });
      expect(stale.requests.filter(({ path }) => path.endsWith(".md"))).toEqual([]);

      const childDiskPath = e1ProjectFile(project, childPath);
      const childBytes = fs.readFileSync(childDiskPath);
      fs.unlinkSync(childDiskPath);
      try {
        const missingScope = await e1ObserveIndexedRead(project, async () => {
          const captured = e1Data(await openIndexedMutationSnapshot({ project, version }), "open metadata with a missing source");
          return captured.readScope({ ids: [id], files: [] });
        });
        expect(missingScope.value).toMatchObject({ ok: false, code: "SOURCE_MISSING",
          details: { issues: [expect.objectContaining({ file, chunk: id })] } });
        expect(missingScope.requests.filter(({ path }) => path.endsWith(".md"))).toEqual([
          { path: childPath, range: undefined },
        ]);
      } finally {
        fs.writeFileSync(childDiskPath, childBytes);
      }
      fs.unlinkSync(e1ProjectFile(project, layout.indexPath));
      const missing = await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } });
      expect(missing).toMatchObject({ ok: false, code: "SOURCE_MISSING",
        details: { issues: expect.arrayContaining([expect.objectContaining({ file: layout.indexPath })]) } });
      expect(fs.existsSync(e1ProjectFile(project, layout.indexPath))).toBe(false);
    });
  });
});

describe("version identity metadata", () => {
  const current = "v0.9";
  const historical = "v0.10";
  const createdAt = "2026-11-01T00:00:00.000Z";
  const mergedAt = "2026-11-02T00:00:00.000Z";
  const version = { kind: "version", id: current } as const;
  const metadataPath = (id: string) => `project-docs/.meta/versions/${id}.yaml`;
  const currentPath = metadataPath(current);
  const historicalPath = metadataPath(historical);

  // These isolated records exercise the reader's accepted storage formats and damaged inputs.
  function writeRecord(project: Protocol.ProjectContext, id: string, bytes: string | Uint8Array) {
    fs.writeFileSync(e1ProjectFile(project, metadataPath(id)), bytes);
  }

  it("decodes only necessary fields from current and historical CRLF Unicode records", async () => {
    const { project, base } = e1ProjectFixture();
    const currentIdentity = { version: current, phase: "prd-creating", merged_at: null,
      dependencies: { based_on: historical } };
    const historicalIdentity = { version: historical, phase: "merged", merged_at: mergedAt,
      dependencies: { based_on: null } };
    const retainedText = "历史变更 🧪 Ω";
    const recordBytes = (identity: typeof currentIdentity | typeof historicalIdentity) => dumpModel(VersionMetaSchema.parse({
      ...identity, created_at: createdAt,
      changes: ["嵌套内容\nversion: v0.999\nphase: merged\nmerged_at: null\ndependencies:\n  based_on: v0.998\n",
        retainedText.repeat(16_000)],
      snapshot: "原始快照\nversion: v0.997\nphase: merged\n",
      generation: { epoch: "历史交付 🧪", deliveries: [] },
    })).replaceAll("\n", "\r\n");
    writeRecord(project, current, recordBytes(currentIdentity));
    const archived = recordBytes(historicalIdentity);
    writeRecord(project, historical, archived);
    const before = e1TreeDigests(base);
    const decode = vi.spyOn(recordCodec, "decodeRecord");
    const completeMetadata = vi.spyOn(VersionMetaSchema, "safeParse");
    const expectProjections = (...values: object[]) => {
      expect(decode.mock.calls.map(([{ format }]) => format)).toEqual(values.map(() => "yaml"));
      expect(decode.mock.results.map(({ value }) => value)).toEqual(values.map((value) => ({ ok: true, data: { value } })));
      expect(completeMetadata).not.toHaveBeenCalled();
      decode.mockClear();
    };
    try {
      const direct = await e1ObserveIndexedRead(project, () => readVersionIdentity({ project, version: current }));
      expect(direct.value).toEqual({ ok: true,
        data: { version: current, phase: "prd-creating", merged: false, basedOn: historical } });
      expect(direct.requests).toEqual([{ path: currentPath, range: undefined }]);
      expectProjections(currentIdentity);
      const archive = await e1ObserveIndexedRead(project, () => readVersionIdentity({ project, version: historical }));
      expect(archive.value).toEqual({ ok: true,
        data: { version: historical, phase: "merged", merged: true, basedOn: null } });
      expect(archive.requests).toEqual([{ path: historicalPath, range: undefined }]);
      expectProjections(historicalIdentity);

      const active = await e1ObserveIndexedRead(project, () => readActiveVersionIdentity({ project }));
      const identity = e1Data(active.value, "select around the archive");
      expect(identity).toEqual({ version: current, sourceFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(active.requests).toEqual([historicalPath, currentPath].map((path) => ({ path, range: undefined })));
      expectProjections(historicalIdentity, currentIdentity);
      expect(e1TreeDigests(base)).toEqual(before);

      writeRecord(project, historical, archived.replace(retainedText, "历次变更 🧪 Ω"));
      const editedFixture = e1TreeDigests(base);
      expect(editedFixture.get(historicalPath)).not.toBe(before.get(historicalPath));
      const changed = e1Data(await readActiveVersionIdentity({ project }), "bind the changed historical bytes");
      expect(changed.version).toBe(current);
      expect(changed.sourceFingerprint).not.toBe(identity.sourceFingerprint);
      expectProjections(historicalIdentity, currentIdentity);
      expect(e1TreeDigests(base)).toEqual(editedFixture);
    } finally {
      completeMetadata.mockRestore();
      decode.mockRestore();
    }
  });

  it.each(["canonical block", "legacy JSON flow", "legacy document markers"])(
    "preserves omitted identity defaults and complete reads for %s metadata", async (format) => {
      const { project, base } = e1ProjectFixture();
      const minimal = { version: current, created_at: createdAt };
      const block = dumpModel(minimal);
      const text = format === "legacy JSON flow" ? JSON.stringify(minimal) + "\n"
        : format === "legacy document markers" ? `---\n${block}...\n` : block;
      writeRecord(project, current, text);
      const before = e1TreeDigests(base);
      const decode = vi.spyOn(recordCodec, "decodeRecord");
      const completeMetadata = vi.spyOn(VersionMetaSchema, "safeParse");
      try {
        expect(await readVersionIdentity({ project, version: current })).toEqual({ ok: true,
          data: { version: current, phase: "empty", merged: false, basedOn: null } });
        expect(e1Data(await readActiveVersionIdentity({ project }), "select defaulted current metadata").version).toBe(current);
        const decodedText = format === "canonical block" ? `version: ${current}\n` : text;
        expect(decode.mock.calls.map(([{ format, bytes }]) => ({ format, text: Buffer.from(bytes).toString("utf8") })))
          .toEqual([{ format: "yaml", text: decodedText }, { format: "yaml", text: decodedText }]);
        expect(completeMetadata).toHaveBeenCalledTimes(format === "canonical block" ? 0 : 2);

        const semantic = e1Data(await readSpecSnapshot({ project, version }), "read the complete historical-format source");
        expect(semantic).toMatchObject({ profile: "legacy-v019", version, documents: [], chunks: [], edges: [] });
        expect(e1Data(await readMutationSnapshot({ project, version }), "read the complete mutation source").semantic).toEqual(semantic);
        expect(e1TreeDigests(base)).toEqual(before);
      } finally {
        completeMetadata.mockRestore();
        decode.mockRestore();
      }
    },
  );

  it.each(["prd_locked", "impl_locked", "coding", "recovery-pending"])(
    "accepts the historical %s phase for active selection and complete reads", async (phase) => {
      const { project, base } = e1ProjectFixture();
      writeRecord(project, current, dumpModel({ version: current, created_at: createdAt, phase }));
      const before = e1TreeDigests(base);
      expect(await readVersionIdentity({ project, version: current })).toMatchObject({ ok: false, code: "SOURCE_INVALID",
        details: { effect: "none", issues: [expect.objectContaining({ field: `${currentPath}.phase` })] } });
      expect(e1Data(await readActiveVersionIdentity({ project }), "select a legacy active phase").version).toBe(current);
      expect(await readSpecSnapshot({ project, version })).toMatchObject({ ok: true,
        data: { version, profile: "legacy-v019", chunks: [], edges: [] } });
      expect(e1TreeDigests(base)).toEqual(before);
    },
  );

  it.each([
    { phase: "merged", merged_at: null },
    { phase: "prd-creating", merged_at: mergedAt },
  ])("filters merged metadata with phase=$phase and merged_at=$merged_at", async ({ phase, merged_at }) => {
    const { project, base } = e1ProjectFixture();
    writeRecord(project, current, dumpModel({ version: current, created_at: createdAt, phase, merged_at,
      dependencies: { based_on: historical } }));
    const before = e1TreeDigests(base);
    expect(await readVersionIdentity({ project, version: current })).toEqual({ ok: true,
      data: { version: current, phase, merged: true, basedOn: historical } });
    expect(await readActiveVersionIdentity({ project })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION", details: { effect: "none" } });
    expect(e1TreeDigests(base)).toEqual(before);
  });

  it("rejects malformed identity arguments before accessing real metadata", async () => {
    const { project, base } = e1ProjectFixture();
    writeRecord(project, current, Buffer.from([0xff]));
    const before = e1TreeDigests(base);
    const observed = await e1ObserveIndexedRead(project, async () => {
      const directInputs: unknown[] = [null, { project }, { project, version: current, unexpected: true },
        ...["v00.9", "v0.09", "../v0.9", "baseline", version].map((version) => ({ project, version }))];
      for (const input of directInputs) {
        expect(await readVersionIdentity(input as Parameters<typeof readVersionIdentity>[0]))
          .toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
      }
      for (const input of [null, {}, { project, version: current }]) {
        expect(await readActiveVersionIdentity(input as Parameters<typeof readActiveVersionIdentity>[0]))
          .toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
      }
    });
    expect(observed.requests).toEqual([]);
    expect(e1TreeDigests(base)).toEqual(before);
  });

  it("distinguishes absent and competing identities and reports damaged metadata before a conflict", async () => {
    const { project, base } = e1ProjectFixture();
    const empty = e1TreeDigests(base);
    for (const result of [await readVersionIdentity({ project, version: current }),
      await readSpecSnapshot({ project, version }), await readMutationSnapshot({ project, version })]) {
      expect(result).toMatchObject({ ok: false, code: "VERSION_NOT_FOUND", details: { effect: "none",
        issues: [expect.objectContaining({ file: currentPath })] } });
    }
    expect(await readActiveVersionIdentity({ project })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION", details: { effect: "none" } });
    expect(e1TreeDigests(base)).toEqual(empty);

    const competing = "v0.8";
    for (const id of [current, competing]) writeRecord(project, id, dumpModel({ version: id, created_at: createdAt }));
    const candidates = e1TreeDigests(base);
    expect(await readActiveVersionIdentity({ project })).toMatchObject({ ok: false, code: "ACTIVE_VERSION_CONFLICT",
      error: expect.stringContaining(`${competing}, ${current}`), details: { effect: "none" } });
    expect(e1TreeDigests(base)).toEqual(candidates);

    const damaged = "v0.99";
    writeRecord(project, damaged, dumpModel({ version: damaged, created_at: createdAt, phase: "bad-phase" }));
    const corrupted = e1TreeDigests(base);
    expect(await readActiveVersionIdentity({ project })).toMatchObject({ ok: false, code: "SOURCE_INVALID",
      details: { effect: "none", issues: [expect.objectContaining({ field: `${metadataPath(damaged)}.phase` })] } });
    expect(await readVersionIdentity({ project, version: current })).toMatchObject({ ok: true, data: { version: current } });
    expect(e1TreeDigests(base)).toEqual(corrupted);
  });

  it("reports an unreadable version file and preserves its actual path", async () => {
    const { project, base } = e1ProjectFixture();
    const blocked = e1ProjectFile(project, currentPath);
    fs.mkdirSync(blocked);
    const before = e1TreeDigests(base);
    expect(await readVersionIdentity({ project, version: current })).toMatchObject({ ok: false, code: "READ_FAILED",
      details: { effect: "none", issues: [expect.objectContaining({ file: currentPath })] } });
    expect(fs.lstatSync(blocked).isDirectory()).toBe(true);
    expect(e1TreeDigests(base)).toEqual(before);
  });

  const validRecord = `version: ${current}\ncreated_at: ${createdAt}\nphase: prd-creating\nmerged_at: null\ndependencies:\n  based_on: null\n`;
  it.each([
    { fault: "missing version", bytes: validRecord.replace(`version: ${current}\n`, ""), field: "version" },
    { fault: "invalid version type", bytes: validRecord.replace(`version: ${current}`, "version: 9"), field: "version" },
    { fault: "mismatched version", bytes: validRecord.replace(`version: ${current}`, "version: v0.8"), field: "version", scopedField: true },
    { fault: "duplicate version", bytes: validRecord + "version: v0.8\n", field: "version", scopedField: true, duplicate: true },
    { fault: "duplicate phase", bytes: validRecord + "phase: empty\n", field: "phase", scopedField: true, duplicate: true },
    { fault: "duplicate merged_at", bytes: validRecord + "merged_at: null\n", field: "merged_at", scopedField: true, duplicate: true },
    { fault: "duplicate based_on", bytes: validRecord + "  based_on: v0.8\n", field: "dependencies.based_on", scopedField: true, duplicate: true },
    { fault: "invalid phase", bytes: validRecord.replace("prd-creating", "invalid-phase"), field: "phase" },
    { fault: "invalid merged_at", bytes: validRecord.replace("merged_at: null", "merged_at: 42"), field: "merged_at" },
    { fault: "invalid dependencies", bytes: validRecord.replace("dependencies:\n  based_on: null", "dependencies: []"), field: "dependencies" },
    { fault: "invalid based_on", bytes: validRecord.replace("based_on: null", "based_on: 42"), field: "dependencies.based_on" },
    { fault: "invalid UTF-8 outside the identity fields", bytes: Buffer.concat([Buffer.from(validRecord + "# "), Buffer.from([0xff, 0x80])]) },
  ])("preserves the $fault diagnostic on real metadata", async ({ bytes, field, scopedField, duplicate }) => {
    const { project, base } = e1ProjectFixture();
    expect(bytes).not.toEqual(validRecord);
    writeRecord(project, current, bytes);
    const before = e1TreeDigests(base);
    const identityLocation = field === undefined ? { file: currentPath }
      : scopedField ? { file: currentPath, field } : { field: `${currentPath}.${field}` };
    const results = [await readVersionIdentity({ project, version: current }), await readActiveVersionIdentity({ project }),
      await readSpecSnapshot({ project, version }), await readMutationSnapshot({ project, version })];
    for (const [index, result] of results.entries()) {
      const location = duplicate && index >= 2 ? { file: currentPath } : identityLocation;
      expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none",
        issues: [expect.objectContaining({ code: "SOURCE_INVALID", severity: "block", ...location })] } });
    }
    expect(e1TreeDigests(base)).toEqual(before);
  });

  it("retains strict complete metadata validation after a necessary identity read succeeds", async () => {
    const { project, base } = e1ProjectFixture();
    writeRecord(project, current, validRecord + "changes:\n  - 42\n");
    const before = e1TreeDigests(base);
    expect(await readVersionIdentity({ project, version: current })).toEqual({ ok: true,
      data: { version: current, phase: "prd-creating", merged: false, basedOn: null } });
    expect(e1Data(await readActiveVersionIdentity({ project }), "select using necessary fields").version).toBe(current);
    for (const result of [await readSpecSnapshot({ project, version }), await readMutationSnapshot({ project, version })]) {
      expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none",
        issues: [expect.objectContaining({ field: `${currentPath}.changes.0` })] } });
    }
    expect(e1TreeDigests(base)).toEqual(before);
  });
});

const ZERO_SHA256 = "0".repeat(64);

const POLICY_SHA256 = "1".repeat(64);

function rawSha256(value: string | Uint8Array): string {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  return createHash("sha256").update(bytes).digest("hex");
}

function expectOk<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    throw new Error(`${label}: ${result.code}: ${result.error}`);
  }
  return result.data;
}

function cloneFixture<T>(value: T): T {
  return structuredClone(value);
}

interface FixtureChunkInput {
  id: Protocol.ChunkId;
  layer: Protocol.Layer;
  role: Specs.Chunk["role"];
  containingChunk: Protocol.ChunkId | null;
  title: string;
  summary?: string | null;
  raw: string;
}

function makeDocumentFixture(
  file: Protocol.SpecFile,
  version: Protocol.VersionRef,
  inputs: readonly FixtureChunkInput[],
  header = "",
): { document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } {
  let content = header;
  const ranges: Specs.ChunkRange[] = [];
  const chunks: Specs.Chunk[] = [];
  for (const input of inputs) {
    const startByte = Buffer.byteLength(content, "utf8");
    const startLine = (content.match(/\n/g)?.length ?? 0) + 1;
    content += input.raw;
    const endByte = Buffer.byteLength(content, "utf8");
    const sha256 = rawSha256(input.raw);
    const range: Specs.ChunkRange = { id: input.id, startByte, endByte, sha256 };
    ranges.push(range);
    chunks.push({
      id: input.id,
      file,
      layer: input.layer,
      title: input.title,
      content: input.raw,
      source: { file, chunk: input.id, version: cloneFixture(version), sha256 },
      summary: input.summary ?? null,
      startLine,
      containingChunk: input.containingChunk,
      role: input.role,
    });
  }
  return {
    document: {
      file,
      version: cloneFixture(version),
      content,
      sha256: rawSha256(content),
      headerEndByte: Buffer.byteLength(header, "utf8"),
      chunks: ranges,
    },
    chunks,
  };
}

function emptyGraphDelta(): Specs.GraphDelta {
  return {
    nodes: { set: [], remove: [] },
    add: [],
    remove: [],
    artifactBindings: { set: [], removeOwners: [] },
    testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] },
    dependencyUses: { set: [], remove: [] },
  };
}

function rehashSnapshot(snapshot: Specs.Snapshot): Specs.Snapshot {
  const { revision: _revision, ...withoutRevision } = snapshot;
  return {
    ...snapshot,
    revision: expectOk(hashSnapshot(withoutRevision), "hashSnapshot fixture"),
  };
}

function validationFor(
  snapshot: Specs.Snapshot,
  stage: Specs.ValidationInput["stage"] = "final",
  pendingAllowed = false,
  required: Protocol.ChunkId[] = snapshot.chunks.map((chunk) => chunk.id),
): Specs.ValidationInput {
  return {
    stage,
    required: [...required],
    pendingAllowed,
    policy: {
      profile: snapshot.profile,
      configuredPolicy: {
        generationReceipts: "block",
        targetFileExistence: "block",
        derivesResidue: "block",
        artifactScopes: [],
      },
      strictCore: snapshot.profile === "spec-evolution/1",
      fingerprint: POLICY_SHA256,
    },
  };
}

function rebuildFile(
  snapshot: Specs.Snapshot,
  oldFile: Protocol.SpecFile,
  inputs: readonly FixtureChunkInput[],
  newFile = oldFile,
): Specs.Snapshot {
  const next = cloneFixture(snapshot);
  next.documents = next.documents.filter((document) => document.file !== oldFile);
  next.chunks = next.chunks.filter((chunk) => chunk.file !== oldFile);
  const rebuilt = makeDocumentFixture(newFile, next.version, inputs);
  next.documents.push(rebuilt.document);
  next.chunks.push(...rebuilt.chunks);
  return rehashSnapshot(next);
}

function layoutFor(version: Protocol.VersionRef, migration = false): Specs.LayoutView {
  if (version.kind === "baseline") {
    return {
      version: { kind: "baseline" },
      documentsRoot: "project-docs/docs",
      graphPath: "project-docs/.meta/specgraph.yaml",
      indexPath: "project-docs/.meta/chunks-index.yaml",
      historyPath: null,
      migrationPath: null,
      retiringPath: "project-docs/.meta/spec-retiring/baseline.json",
    };
  }
  return {
    version: cloneFixture(version),
    documentsRoot: `project-docs/versions/${version.id}`,
    graphPath: `project-docs/.meta/specgraph-${version.id}.yaml`,
    indexPath: `project-docs/.meta/chunks-index-${version.id}.yaml`,
    historyPath: `project-docs/.meta/spec-history/${version.id}.json`,
    migrationPath: migration ? `project-docs/.meta/spec-migration/${version.id}.json` : null,
    retiringPath: `project-docs/.meta/spec-retiring/${version.id}.json`,
  };
}

function rehashStorage(storage: Specs.StorageSnapshot): Specs.StorageSnapshot {
  const { fingerprint: _fingerprint, ...withoutFingerprint } = storage;
  return {
    ...storage,
    fingerprint: expectOk(hashStorage(withoutFingerprint), "hashStorage fixture"),
  };
}

function rehashMutation(mutation: Specs.MutationSnapshot): Specs.MutationSnapshot {
  const { revision: _revision, ...withoutRevision } = mutation;
  return {
    ...mutation,
    revision: expectOk(hashMutation(withoutRevision), "hashMutation fixture"),
  };
}

function makeMaterializedMutation(
  snapshot: Specs.Snapshot,
  auxiliaryText = "preserve auxiliary bytes\n",
): Specs.MutationSnapshot {
  const layout = layoutFor(snapshot.version);
  const profileBytes = new Uint8Array(Buffer.from(
    '{"basedOnVersion":null,"profile":"spec-evolution/1","schema":"ait-project-profile/1"}\n',
    "utf8",
  ));
  const profileSha = rawSha256(profileBytes);
  const absent = (
    path: Protocol.ProjectPath,
    role: Specs.StorageRole,
    version: Protocol.VersionRef | null,
  ): Specs.StorageEntry => ({ path, key: { role, version, file: null }, state: "absent" });
  const entries: Specs.StorageEntry[] = [
    absent(layout.graphPath, "graph", cloneFixture(snapshot.version)),
    absent(layout.indexPath, "index", cloneFixture(snapshot.version)),
    absent(layout.retiringPath, "retiring", cloneFixture(snapshot.version)),
    {
      path: "project-docs/.meta/profile.json",
      key: { role: "profile", version: null, file: null },
      state: "loaded",
      sha256: profileSha,
      bytes: profileBytes,
    },
    {
      path: "project-docs/notes/keep.txt",
      key: { role: "auxiliary", version: null, file: null },
      state: "loaded",
      sha256: rawSha256(auxiliaryText),
      bytes: new Uint8Array(Buffer.from(auxiliaryText, "utf8")),
    },
  ];
  if (layout.historyPath !== null) {
    entries.push(absent(layout.historyPath, "history", cloneFixture(snapshot.version)));
  }
  const emptySemantic = rehashSnapshot({
    ...(snapshot.graphSchema === undefined ? {} : { graphSchema: snapshot.graphSchema }),
    profile: "spec-evolution/1",
    project: cloneFixture(snapshot.project),
    version: cloneFixture(snapshot.version),
    revision: ZERO_SHA256,
    chunks: [],
    edges: [],
    documents: [],
    artifacts: [],
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  });
  const storage = rehashStorage({
    protocol: "spec-storage/1",
    project: cloneFixture(snapshot.project),
    layout: { view: layout, profilePath: "project-docs/.meta/profile.json" },
    completeRoots: [{
      version: cloneFixture(snapshot.version),
      role: "document",
      root: layout.documentsRoot,
      filePaths: [],
    }],
    entries,
    fingerprint: ZERO_SHA256,
  });
  const policy = validationFor(snapshot).policy;
  const profileState: Specs.ProfileState = {
    persisted: "spec-evolution/1",
    view: "spec-evolution/1",
    sourceFingerprint: profileSha,
    transition: null,
  };
  const emptyMutation = rehashMutation({
    semantic: emptySemantic,
    storage,
    policy,
    profileState,
    history: null,
    revision: ZERO_SHA256,
  });
  const materialized = expectOk(materializeSpecStorage({
    before: emptyMutation,
    after: snapshot,
    history: null,
    profileState,
  }), "materialize complete fixture");
  return rehashMutation({
    semantic: cloneFixture(snapshot),
    storage: materialized.storage,
    policy,
    profileState,
    history: null,
    revision: ZERO_SHA256,
  });
}

function safeDiskPath(root: string, projectPath: Protocol.ProjectPath): string {
  if (projectPath === "" || isAbsolute(projectPath) || projectPath.split("/").includes("..")) {
    throw new Error(`unsafe project path: ${projectPath}`);
  }
  const target = resolve(root, ...projectPath.split("/"));
  const fromRoot = relative(root, target);
  if (fromRoot === ".." || fromRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(fromRoot)) {
    throw new Error(`path escapes fixture root: ${projectPath}`);
  }
  return target;
}

function seedStorage(root: string, storage: Specs.StorageSnapshot): void {
  for (const entry of storage.entries) {
    const path = safeDiskPath(root, entry.path);
    if (entry.state === "absent") {
      rmSync(path, { force: true });
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, entry.bytes);
  }
}

const INDEXED_PRD_FILE = "prd/[PRD]-product.md";

const INDEXED_PRD_ROOT = "[PRD]-product";

const INDEXED_PRD_NEIGHBOR = "[PRD]-product:scope";

const INDEXED_SIBLING_FILE = "fsd/[FSD]-product-storage.md";

const INDEXED_WORK = { kind: "version", id: "v0.2" } as const;

const INDEXED_BASE = { kind: "baseline" } as const;

const INDEXED_SCOPE = { ids: [INDEXED_PRD_ROOT], files: [INDEXED_PRD_FILE] };

const INDEXED_REQUEST = "调整共享需求的交付说明，继续保留模型与存储两个模块的归属和测试。";

function indexedPrdRoot(note: string, closeFence = true): string {
  return [
    "<!-- @id:[PRD]-product -->",
    "# Product",
    "## 概述",
    note,
    "~~~markdown",
    "<!-- @id:[PRD]-product:fenced -->",
    ...(closeFence ? ["~~~", "    <!-- @id:[PRD]-product:indented -->"] : []),
    "",
  ].join("\r\n");
}

const INDEXED_NEIGHBOR_BYTES = [
  "<!-- @id:[PRD]-product:scope -->",
  "## 原有需求",
  "**用户故事:** 作为开发者，我希望继承原有规格，以便持续维护两个模块。",
  "#### 验收标准",
  "1. 当读取原有规格时，系统应保留字节 Ω。",
  "",
].join("\r\n");

async function withIndexedProject(run: (project: Protocol.ProjectContext, original: Specs.Snapshot) => Promise<void>) {
  const cwd = mkdtempSync(join(tmpdir(), "ait-doc-model-indexed-"));
  try {
    const { documentsRoot } = layoutFor(INDEXED_BASE);
    const project = { cwd, docsRoot: safeDiskPath(cwd, documentsRoot), metaRoot: join(cwd, "project-docs", ".meta") };
    const home = join(cwd, "home");
    const template = join(home, "git-template");
    mkdirSync(template, { recursive: true });
    for (const [key, value] of Object.entries({
      HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
      GIT_TEMPLATE_DIR: template, GIT_ASKPASS: "", SSH_ASKPASS: "",
      GIT_CONFIG: undefined, GIT_CONFIG_PARAMETERS: undefined, GIT_DIR: undefined, GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined, GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
      GIT_COMMON_DIR: undefined, GIT_NAMESPACE: undefined, GIT_AUTHOR_DATE: undefined, GIT_COMMITTER_DATE: undefined,
    })) vi.stubEnv(key, value);

    // Import a committed, pre-indexed baseline to exercise the ordinary historical upgrade path.
    const original = rebuildFile(makeCompleteSnapshot(project, INDEXED_BASE), INDEXED_PRD_FILE, [
      { id: INDEXED_PRD_ROOT, layer: "prd", role: "root", containingChunk: null, title: "Product", raw: indexedPrdRoot("基线 α") },
      { id: INDEXED_PRD_NEIGHBOR, layer: "prd", role: "responsibility", containingChunk: INDEXED_PRD_ROOT,
        title: "原有需求", raw: INDEXED_NEIGHBOR_BYTES },
    ]);
    seedStorage(cwd, makeMaterializedMutation(original).storage);
    const prior = { kind: "version", id: "v0.3" } as const;
    const earlier = { kind: "version", id: "v0.4" } as const;
    const older = rebuildFile(original, INDEXED_PRD_FILE, [
      { id: INDEXED_PRD_ROOT, layer: "prd", role: "root", containingChunk: null, title: "Product", raw: indexedPrdRoot("更早的确认版本 β") },
      { id: INDEXED_PRD_NEIGHBOR, layer: "prd", role: "responsibility", containingChunk: INDEXED_PRD_ROOT,
        title: "原有需求", raw: INDEXED_NEIGHBOR_BYTES },
    ]);
    const docsRepo = dirname(project.docsRoot);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: docsRepo, stdio: "pipe" });
    git("init", "--quiet");
    git("config", "core.autocrlf", "false");
    git("config", "core.hooksPath", home);
    const versions = join(project.metaRoot, "versions");
    mkdirSync(versions, { recursive: true });
    for (const [source, ref, basedOn, mergedAt] of [
      [older, earlier, null, "2026-01-01T00:00:00Z"],
      [original, prior, earlier.id, "2026-01-02T00:00:00Z"],
    ] as const) {
      const historical = rehashSnapshot({ ...source, version: ref,
        documents: source.documents.map((document) => ({ ...document, version: ref })),
        chunks: source.chunks.map((chunk) => ({ ...chunk, source: { ...chunk.source, version: ref } })),
      });
      seedStorage(cwd, makeMaterializedMutation(historical).storage);
      const metadata = VersionMetaSchema.parse({ version: ref.id, created_at: mergedAt, merged_at: mergedAt,
        phase: "merged", dependencies: { based_on: basedOn },
        revert_anchor: { docs_ref: `refs/tags/ait/${ref.id}`, code_result: null },
      });
      writeFileSync(join(versions, `${ref.id}.yaml`), dumpModel(metadata), "utf8");
      git("add", "--", ".");
      git("-c", "user.name=AIT Fixture", "-c", "user.email=ait@example.invalid", "commit", "--quiet", "-m", `historical baseline ${ref.id}`);
      git("tag", `ait/${ref.id}`);
    }
    const baseline = expectOk(await readSpecSnapshot({ project, version: INDEXED_BASE }), "historical full baseline");
    expect(baseline.revision).toBe(original.revision);
    expect(baseline.projection).toBeUndefined();
    expect(expectOk(await openVersion({ project, version: INDEXED_WORK.id }), "open indexed version"))
      .toMatchObject({ version: INDEXED_WORK.id, basedOn: "v0.3", phase: "empty" });
    await run(project, original);
  } finally {
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function observeIndexedWork<T>(project: Protocol.ProjectContext, run: () => T | Promise<T>) {
  const read = vi.spyOn(fs.promises, "readFile");
  const parse = vi.spyOn(chunkParser, "parseSpecDocument");
  const hash = vi.spyOn(Hash.prototype, "update");
  try {
    const value = await run();
    const reads = read.mock.calls.flatMap(([path]) => {
      if (typeof path !== "string" || !path.endsWith(".md")) return [];
      const file = relative(project.cwd, path).replaceAll("\\", "/");
      return file.startsWith("project-docs/") ? [file] : [];
    });
    const parses = parse.mock.calls.map(([input]) => input.file);
    const digests = hash.mock.calls.flatMap(([input]: [unknown, ...unknown[]]) => {
      if (typeof input === "string") return [input];
      if (!ArrayBuffer.isView(input)) return [];
      return [Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString("utf8")];
    });
    return { value, reads, parses, digests };
  } finally {
    hash.mockRestore();
    parse.mockRestore();
    read.mockRestore();
  }
}

function indexedValidation(view: docModelSchemas.IndexedView): Specs.ValidationInput {
  return { stage: "final", required: [], pendingAllowed: false, policy: view.policy };
}

function indexedModify(view: docModelSchemas.IndexedView, content: string): Specs.ChangeSet {
  const row = view.index.chunks.find(({ id }) => id === INDEXED_PRD_ROOT)!;
  const document = view.documents.find(({ file }) => file === INDEXED_PRD_FILE)!;
  return { decisions: [{ action: "modify", id: row.id, reason: "修改共享需求原文", content,
    before: { file: row.file, documentSha256: document.sha256, range: row.range } }], graph: emptyGraphDelta() };
}

function expectFailure<T>(result: Protocol.Result<T>, label: string): Protocol.Failure {
  if (result.ok) {
    throw new Error(`${label}: 期望失败，实际成功 ${JSON.stringify(result.data)}`);
  }
  return result;
}

describe("indexed snapshots on a non-monotonic parent chain", () => {
  it("binds accepted byte ranges and preserves original sources on a non-monotonic parent chain", { timeout: 60_000 }, async () => {
    await withIndexedProject(async (project, original) => {
      const workingLayout = layoutFor(INDEXED_WORK);
      const workingPath = `${workingLayout.documentsRoot}/${INDEXED_PRD_FILE}`;
      const baselineLayout = layoutFor(INDEXED_BASE);
      const baselinePath = `${baselineLayout.documentsRoot}/${INDEXED_PRD_FILE}`;
      const siblingPath = `${baselineLayout.documentsRoot}/${INDEXED_SIBLING_FILE}`;
      const prior = { kind: "version", id: "v0.3" } as const;
      const earlier = { kind: "version", id: "v0.4" } as const;
      for (const [version, basedOn, phase, merged] of [
        [earlier, null, "merged", true], [prior, earlier.id, "merged", true], [INDEXED_WORK, prior.id, "empty", false],
      ] as const) {
        expect(await readVersionIdentity({ project, version: version.id })).toEqual({ ok: true,
          data: { version: version.id, basedOn, phase, merged } });
      }

      const baselineRoot = indexedPrdRoot("基线 α");
      const baselineBytes = Buffer.from(baselineRoot + INDEXED_NEIGHBOR_BYTES);
      const workingDiskPath = safeDiskPath(project.cwd, workingPath);
      const beforeRead = await e1ObserveIndexedRead(project, () => readMutationSnapshot({ project, version: INDEXED_WORK, scope: INDEXED_SCOPE }));
      const before = expectOk(beforeRead.value, "read the inherited PRD before writing");
      expect(beforeRead.markdown).toEqual([baselinePath]);
      expect(beforeRead.rangeMarkdown).toEqual([]);
      expect(before).toMatchObject({ projection: "indexed/1", origins: [{ file: INDEXED_PRD_FILE, path: baselinePath }],
        documents: [{ file: INDEXED_PRD_FILE, content: baselineBytes.toString(), sha256: rawSha256(baselineBytes) }] });
      expect(before.physical).toEqual(expect.arrayContaining([
        { path: workingPath, before: { state: "absent" } },
        { path: baselinePath, before: { state: "loaded", sha256: rawSha256(baselineBytes) } },
      ]));
      expect(existsSync(workingDiskPath)).toBe(false);
      const oldNeighbor = before.index.chunks.find(({ id }) => id === INDEXED_PRD_NEIGHBOR)!.range;
      expect(oldNeighbor.startByte).toBe(Buffer.byteLength(baselineRoot));

      const content = indexedPrdRoot("增加交付说明 🧪\r\n保留中文和相邻块 Ω");
      const workingBytes = Buffer.from(content + INDEXED_NEIGHBOR_BYTES);
      const discussion = expectOk(await reviewLayer({ project, layer: "prd", request: INDEXED_REQUEST,
        scope: { kind: "prd", file: INDEXED_PRD_FILE } }), "discuss the selected inherited PRD");
      const changes = indexedModify(before, content);
      const accepted = await observeIndexedWork(project, () => applyLayerDecision({ project, layer: "prd",
        request: INDEXED_REQUEST, contextToken: discussion.contextToken, changes }));
      expectOk(accepted.value, "accept one PRD section on the working version");
      expect([...new Set(accepted.reads)]).toEqual([baselinePath]);
      expect([...new Set(accepted.parses)]).toEqual([INDEXED_PRD_FILE]);
      expect(accepted.digests).toEqual(expect.arrayContaining([content, workingBytes.toString()]));
      expect(accepted.digests).not.toContain(INDEXED_NEIGHBOR_BYTES);
      for (const chunk of original.chunks.filter(({ file }) => file === INDEXED_SIBLING_FILE)) {
        expect(accepted.digests).not.toContain(chunk.content);
      }
      expect(readFileSync(workingDiskPath)).toEqual(workingBytes);
      expect(readFileSync(safeDiskPath(project.cwd, baselinePath))).toEqual(baselineBytes);
      expect(existsSync(safeDiskPath(project.cwd, `${workingLayout.documentsRoot}/${INDEXED_SIBLING_FILE}`))).toBe(false);

      const selectedRead = await e1ObserveIndexedRead(project, () => readMutationSnapshot({ project, version: INDEXED_WORK, scope: INDEXED_SCOPE }));
      const selected = expectOk(selectedRead.value, "read the accepted physical source");
      expect(selectedRead.markdown).toEqual([workingPath]);
      expect(selectedRead.rangeMarkdown).toEqual([]);
      expect(selected.origins).toEqual([{ file: INDEXED_PRD_FILE, path: workingPath }]);
      expect(selected.physical).toContainEqual({ path: workingPath, before: { state: "loaded", sha256: rawSha256(workingBytes) } });
      expect(selected.physical.map(({ path }) => path)).not.toContain(siblingPath);
      expect(selected.documents).toEqual([expect.objectContaining({ file: INDEXED_PRD_FILE, version: INDEXED_WORK,
        content: workingBytes.toString(), sha256: rawSha256(workingBytes) })]);
      expect(selected.mutationRevision).not.toBe(before.mutationRevision);
      expect(selected.graph).toEqual(before.graph);
      expect(selected.history).toMatchObject({ protocol: "spec-change/1", basedOnRevision: before.mutationRevision,
        batches: [{ baseRevision: before.mutationRevision, candidateSemanticRevision: selected.revision }] });
      expect(selected.history?.batches[0]?.changes.decisions).toEqual([{
        id: INDEXED_PRD_ROOT, action: "modify", reason: changes.decisions[0]?.reason, content,
        before: { file: INDEXED_PRD_FILE, documentSha256: rawSha256(baselineBytes),
          range: { id: INDEXED_PRD_ROOT, startByte: 0, endByte: oldNeighbor.startByte, sha256: rawSha256(baselineRoot) } },
        placement: { file: INDEXED_PRD_FILE, after: null },
      }]);
      const startByte = Buffer.byteLength(content), endByte = workingBytes.length;
      expect(startByte).toBeGreaterThan(oldNeighbor.startByte);
      const neighbor = { id: INDEXED_PRD_NEIGHBOR, startByte, endByte, sha256: rawSha256(INDEXED_NEIGHBOR_BYTES) };
      expect(selected.documents[0]?.chunks).toEqual([
        { id: INDEXED_PRD_ROOT, startByte: 0, endByte: startByte, sha256: rawSha256(content) }, neighbor,
      ]);
      const rangeRead = await e1ObserveIndexedRead(project, () => readMutationSnapshot({ project, version: INDEXED_WORK,
        expectedMutationRevision: selected.mutationRevision, selection: { files: [], chunks: [INDEXED_PRD_NEIGHBOR] } }));
      expect(rangeRead.markdown).toEqual([]);
      expect(rangeRead.rangeMarkdown).toEqual([workingPath]);
      expect(rangeRead.requests.filter(({ path }) => path.endsWith(".md"))).toEqual([{ path: workingPath, range: { startByte, endByte } }]);
      expect(expectOk(rangeRead.value, "read the shifted neighbor from the exact raw range").sections).toEqual([{
        source: { file: INDEXED_PRD_FILE, chunk: INDEXED_PRD_NEIGHBOR, version: INDEXED_WORK, sha256: neighbor.sha256 },
        originVersion: INDEXED_WORK, originPath: workingPath, range: neighbor, content: INDEXED_NEIGHBOR_BYTES,
      }]);
      expect(readFileSync(workingDiskPath).subarray(startByte, endByte)).toEqual(Buffer.from(INDEXED_NEIGHBOR_BYTES));

      const request = { project, version: INDEXED_WORK, expectedMutationRevision: selected.mutationRevision };
      const readNeighbor = () => readMutationSnapshot({ ...request, selection: { files: [], chunks: [INDEXED_PRD_NEIGHBOR] } });
      const readScopedSelection = () => e1ObserveIndexedRead(project, async () => {
        const metadata = expectOk(await readMutationSnapshot({ ...request, scope: { ids: [], files: [] } }),
          "open the generation scope with the actual working history");
        expect(metadata).toMatchObject({ index: selected.index, graph: selected.graph, history: selected.history,
          revision: selected.revision, mutationRevision: selected.mutationRevision, documents: [], origins: [] });

        const independent = expectOk(rangeRead.value, "read the shifted neighbor independently");
        expect(expectOk(await readNeighbor(), "read the first selected range")).toEqual(independent);
        expect(await readMutationSnapshot({ ...request, expectedMutationRevision: before.mutationRevision,
          selection: { files: [INDEXED_SIBLING_FILE], chunks: [] } })).toMatchObject({ ok: false, code: "STALE_INPUT",
          details: { retryable: true, issues: [expect.objectContaining({ field: "expectedMutationRevision" })] } });

        const both = expectOk(await withGenerationSourceReads(() => readMutationSnapshot({ ...request,
          selection: { files: [], chunks: [INDEXED_PRD_NEIGHBOR, INDEXED_PRD_ROOT, INDEXED_PRD_NEIGHBOR] } })),
          "select one new range and the same neighbor in a nested scope");
        const rootRange = selected.documents[0]!.chunks[0]!;
        expect(both.view).toEqual(independent.view);
        expect(both.sections).toEqual([{
          source: { file: INDEXED_PRD_FILE, chunk: INDEXED_PRD_ROOT, version: INDEXED_WORK, sha256: rawSha256(content) },
          originVersion: INDEXED_WORK, originPath: workingPath, range: rootRange, content,
        }, ...independent.sections]);

        const wholeFile = expectOk(await readMutationSnapshot({ ...request,
          selection: { files: [INDEXED_PRD_FILE, INDEXED_PRD_FILE], chunks: [INDEXED_PRD_NEIGHBOR] } }),
          "select the original whole document once");
        expect(wholeFile.view).toMatchObject({ documents: selected.documents, origins: selected.origins,
          revision: selected.revision, mutationRevision: selected.mutationRevision });
        expect(wholeFile.sections).toEqual([]);
        expect(expectOk(await readMutationSnapshot({ ...request, scope: INDEXED_SCOPE }),
          "reuse the captured whole file for a non-empty mutation scope")).toEqual(selected);
        expect(await readMutationSnapshot({ ...request, expectedMutationRevision: before.mutationRevision,
          scope: { ids: [], files: [INDEXED_SIBLING_FILE] } })).toMatchObject({ ok: false, code: "STALE_INPUT",
          details: { retryable: true, issues: [expect.objectContaining({ field: "expectedMutationRevision" })] } });
        expect(expectOk(await readNeighbor(), "narrow the selection after the whole-file read")).toEqual(independent);
        expect(expectOk(await readMutationSnapshot({ ...request, selection: { files: [], chunks: [] } }),
          "return to metadata only")).toEqual({ view: metadata, sections: [] });
      });
      const finalizeMutation = vi.spyOn(docModelSchemas, "finalizeCapturedMutation");
      const validateSemantic = vi.spyOn(docModelSchemas, "validateCapturedSemanticStorage");
      const { scoped, complete, semantic } = await withGenerationSourceReads(async () => {
        try {
          const scoped = await readScopedSelection();
          expect(finalizeMutation).not.toHaveBeenCalled();
          expect(validateSemantic).not.toHaveBeenCalled();

          const complete = await e1ObserveIndexedRead(project, () => readMutationSnapshot(request));
          expect(finalizeMutation).toHaveBeenCalledTimes(1);
          expect(validateSemantic).not.toHaveBeenCalled();

          const semantic = await e1ObserveIndexedRead(project, () => readSpecSnapshot({ project, version: INDEXED_WORK,
            expectedSemanticRevision: selected.revision }));
          expect(finalizeMutation).toHaveBeenCalledTimes(1);
          expect(validateSemantic).toHaveBeenCalledTimes(1);
          return { scoped, complete, semantic };
        } finally {
          finalizeMutation.mockRestore();
          validateSemantic.mockRestore();
        }
      });
      const parentLayout = layoutFor(prior);
      const sharedMetadata = [workingLayout.graphPath, workingLayout.indexPath, workingLayout.historyPath!,
        parentLayout.graphPath, parentLayout.indexPath, `project-docs/.meta/versions/${prior.id}.yaml`];
      for (const metadataPath of sharedMetadata) {
        expect(scoped.requests.filter(({ path }) => path === metadataPath), metadataPath).toHaveLength(1);
      }
      expect(scoped.requests.filter(({ path }) => path === `project-docs/.meta/versions/${INDEXED_WORK.id}.yaml`)).toHaveLength(1);
      expect([...complete.requests, ...semantic.requests].filter(({ path }) => sharedMetadata.includes(path))).toEqual([]);
      expect(scoped.markdown).toEqual([workingPath]);
      expect(scoped.rangeMarkdown).toEqual([workingPath, workingPath]);
      expect(scoped.requests.filter(({ path }) => path.endsWith(".md"))).toEqual([
        { path: workingPath, range: { startByte, endByte } },
        { path: workingPath, range: { startByte: 0, endByte: startByte } },
        { path: workingPath, range: undefined },
      ]);

      const inheritedPaths = original.documents.filter(({ file }) => file !== INDEXED_PRD_FILE)
        .map(({ file }) => `${baselineLayout.documentsRoot}/${file}`).sort();
      expect(complete.markdown).toEqual(inheritedPaths);
      expect(complete.rangeMarkdown).toEqual([]);
      expect(semantic.markdown).toEqual([]);
      expect(semantic.rangeMarkdown).toEqual([]);
      const completeInScope = expectOk(complete.value, "read the full mutation in the generation scope");
      expect(completeInScope.revision).toBe(selected.mutationRevision);
      expect(completeInScope.storage.fingerprint).toBe(selected.storageFingerprint);
      expect(expectOk(semantic.value, "validate the complete semantic snapshot in the same scope")).toEqual(completeInScope.semantic);
      expect(completeInScope.semantic.revision).toBe(selected.revision);

      const reopenedSelection = await e1ObserveIndexedRead(project, readNeighbor);
      expect(reopenedSelection.value).toEqual(rangeRead.value);
      expect(reopenedSelection.markdown).toEqual([]);
      expect(reopenedSelection.rangeMarkdown).toEqual([workingPath]);
      for (const metadataPath of sharedMetadata) {
        expect(reopenedSelection.requests.filter(({ path }) => path === metadataPath), metadataPath).toHaveLength(1);
      }

      const fullObservation = await observeIndexedWork(project, () => readMutationSnapshot({ project, version: INDEXED_WORK }));
      const full = expectOk(fullObservation.value, "fully read the same working state");
      expect(full).toEqual(completeInScope);
      expect(fullObservation.reads).toContain(siblingPath);
      expect(fullObservation.parses).toContain(INDEXED_SIBLING_FILE);
      expect(fullObservation.digests).toContain(INDEXED_NEIGHBOR_BYTES);
      expect(full.semantic.revision).toBe(selected.revision);
      expect(full.revision).toBe(selected.mutationRevision);
      expect(full.storage.fingerprint).toBe(selected.storageFingerprint);
      expect(expectOk(hashHistory(full.history), "full history identity")).toBe(selected.historyFingerprint);
      expect(full.semantic.chunks.find(({ id }) => id === INDEXED_PRD_NEIGHBOR)).toMatchObject({
        startLine: content.split("\r\n").length, content: INDEXED_NEIGHBOR_BYTES, source: { sha256: neighbor.sha256 },
      });

      const archived = [
        { version: prior, bytes: baselineBytes },
        { version: earlier, bytes: Buffer.from(indexedPrdRoot("更早的确认版本 β") + INDEXED_NEIGHBOR_BYTES) },
      ];
      for (const { version, bytes } of archived) {
        const originPath = `${layoutFor(version).documentsRoot}/${INDEXED_PRD_FILE}`;
        const observed = await e1ObserveIndexedRead(project, () => readSpecSnapshot({ project, version }));
        const source = expectOk(observed.value, `read the original ${version.id} bytes`);
        expect(observed.markdown.filter((file) => file.endsWith(INDEXED_PRD_FILE))).toEqual([originPath]);
        expect(source.documents.find(({ file }) => file === INDEXED_PRD_FILE)).toMatchObject({
          version, content: bytes.toString(), sha256: rawSha256(bytes),
        });
        expect(readFileSync(safeDiskPath(project.cwd, originPath))).toEqual(bytes);
      }
    });
  });

  it("does not expand scoped reads when a malformed replacement, ownership conflict or unrelated body is rejected", { timeout: 60_000 }, async () => {
    await withIndexedProject(async (project) => {
      const before = expectOk(await readMutationSnapshot({ project, version: INDEXED_WORK, scope: INDEXED_SCOPE }), "selected original");
      const badContent = indexedPrdRoot("未闭合围栏 🧪", false);
      const swallowed = expectFailure(proposeSpecChange({ before, changes: indexedModify(before, badContent),
        validation: indexedValidation(before) }), "unclosed fence suppresses the next real boundary");
      expect(["SOURCE_INVALID", "SPEC_INVALID"]).toContain(swallowed.code);
      expect(swallowed.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining({
        file: INDEXED_PRD_FILE, chunk: INDEXED_PRD_NEIGHBOR,
      })]));
      const neighborChanged = expectFailure(parseSpecDocument({
        file: INDEXED_PRD_FILE, version: INDEXED_WORK, content: indexedPrdRoot("合法变更") + INDEXED_NEIGHBOR_BYTES.replace("Ω", "β"),
        selection: { before: before.documents[0]!, changedIds: [INDEXED_PRD_ROOT], expectedIds: [INDEXED_PRD_ROOT, INDEXED_PRD_NEIGHBOR] },
      }), "unselected bytes cannot change");
      expect(neighborChanged).toMatchObject({ code: "SOURCE_INVALID", details: { issues: [expect.objectContaining({
        file: INDEXED_PRD_FILE, chunk: INDEXED_PRD_NEIGHBOR,
      })] } });

      const empty = expectOk(await readMutationSnapshot({ project, version: INDEXED_WORK, scope: { ids: [], files: [] } }), "graph-only original");
      expect(empty.documents).toEqual([]);
      const graph = emptyGraphDelta();
      graph.remove.push({ src: INDEXED_PRD_ROOT, dst: "[FSD]-product", rel: "derives" });
      const parentless = expectFailure(proposeSpecChange({ before: empty, changes: { decisions: [], graph },
        validation: indexedValidation(empty) }), "remove the last structural source");
      expect(parentless).toMatchObject({ code: "SPEC_INVALID", details: { issues: expect.arrayContaining([
        expect.objectContaining({ file: expect.stringMatching(/^fsd\//), chunk: expect.stringMatching(/^\[FSD\]-product/) }),
      ]) } });

      const modelTest = "[FSD]-product-model:TEST";
      const storageTestTdd = "tdd/[TDD]-storage_module_tests.md";
      const modelTdd = "tdd/[TDD]-model.md";
      const worker = "[FSD]-product-model:worker";
      const provider = expectOk(await readMutationSnapshot({ project, version: INDEXED_WORK,
        scope: { ids: [worker], files: [modelTdd, storageTestTdd] } }), "only changed graph content bindings");
      const missingInterface = emptyGraphDelta();
      missingInterface.add.push({ src: "[FSD]-product-storage:repository", dst: worker, rel: "depends_on" });
      const duplicateTarget = emptyGraphDelta();
      duplicateTarget.artifactBindings.set.push({ owner: "[TDD]-model", tdd: modelTdd, target: "src/storage.ts" });
      const wrongTestOwner = emptyGraphDelta();
      const coverage = provider.graph.testCoverage.find(({ test }) => test === modelTest)!;
      wrongTestOwner.testCoverage.set.push({ ...coverage, testTdds: [storageTestTdd] });
      for (const [graph, issue] of [
        [missingInterface, { code: "INTERFACE_MISSING", file: "fsd/[FSD]-product-model.md", chunk: worker }],
        [duplicateTarget, { code: "TARGET_NOT_UNIQUE", file: "src/storage.ts" }],
        [wrongTestOwner, { code: "TEST_COVERAGE_INVALID", file: "fsd/[FSD]-product-model.md", chunk: modelTest }],
      ] as const) {
        const proposal = expectOk(proposeSpecChange({ before: provider, changes: { decisions: [], graph },
          validation: indexedValidation(provider) }), issue.code);
        expect(proposal.report.passed).toBe(false);
        expect(proposal.report.issues).toEqual(expect.arrayContaining([expect.objectContaining(issue)]));
        expect(proposal.writes.changes).toEqual([]);
        expect(proposal.batch).toBeNull();
      }
      const after = expectOk(await readMutationSnapshot({ project, version: INDEXED_WORK, scope: INDEXED_SCOPE }), "all rejected writes leave original identity");
      expect(after.mutationRevision).toBe(before.mutationRevision);
      expect(after.history).toEqual(before.history);
      expect(existsSync(safeDiskPath(project.cwd, `${layoutFor(INDEXED_WORK).documentsRoot}/${INDEXED_PRD_FILE}`))).toBe(false);

      const prior = { kind: "version", id: "v0.3" } as const;
      const earlier = { kind: "version", id: "v0.4" } as const;
      const siblingPath = (version: Protocol.VersionRef) => `${layoutFor(version).documentsRoot}/${INDEXED_SIBLING_FILE}`;
      const baselineSibling = siblingPath(INDEXED_BASE);
      const priorSibling = siblingPath(prior);
      const earlierSibling = siblingPath(earlier);
      const candidates = [baselineSibling, priorSibling, earlierSibling];
      const expectedSha256 = before.index.documents.find(({ file }) => file === INDEXED_SIBLING_FILE)?.sha256;
      const originalBytes = readFileSync(safeDiskPath(project.cwd, baselineSibling));
      for (const file of candidates) {
        const bytes = readFileSync(safeDiskPath(project.cwd, file));
        expect(bytes, file).toEqual(originalBytes);
        expect(rawSha256(bytes), file).toBe(expectedSha256);
      }

      const damagedBytes = "changed bytes outside the accepted scope\r\n损坏";
      expect(rawSha256(damagedBytes)).not.toBe(expectedSha256);
      writeFileSync(safeDiskPath(project.cwd, baselineSibling), damagedBytes);
      const fallback = await observeIndexedWork(project, () => readSpecSnapshot({ project, version: INDEXED_WORK }));
      expect([...new Set(fallback.reads.filter((file) => candidates.includes(file)))]).toEqual([baselineSibling, priorSibling]);
      const inherited = expectOk(fallback.value, "use the matching parent document after baseline damage");
      expect(inherited.revision).toBe(before.revision);
      expect(inherited.documents.find(({ file }) => file === INDEXED_SIBLING_FILE)).toMatchObject({
        content: originalBytes.toString("utf8"), sha256: expectedSha256,
      });

      for (const file of [priorSibling, earlierSibling]) writeFileSync(safeDiskPath(project.cwd, file), damagedBytes);
      const scoped = await observeIndexedWork(project, () => readMutationSnapshot({ project, version: INDEXED_WORK, scope: INDEXED_SCOPE,
        expectedMutationRevision: before.mutationRevision }));
      const selected = expectOk(scoped.value, "unrelated corruption does not expand the limited read");
      expect(selected.documents).toEqual(before.documents);
      expect(selected.origins).toEqual(before.origins);
      expect([...new Set(scoped.reads)]).toEqual([`${layoutFor(INDEXED_BASE).documentsRoot}/${INDEXED_PRD_FILE}`]);
      expect([...new Set(scoped.parses)]).toEqual([INDEXED_PRD_FILE]);
      const full = await observeIndexedWork(project, () => readSpecSnapshot({ project, version: INDEXED_WORK }));
      expect(full.reads).toEqual(expect.arrayContaining(candidates));
      expect(expectFailure(full.value, "explicit full audit finds corrupted inherited source")).toMatchObject({
        code: "SOURCE_INVALID", details: { issues: expect.arrayContaining([expect.objectContaining({
          file: INDEXED_SIBLING_FILE, chunk: "[FSD]-product-storage",
        })]) },
      });
    });
  });

});

describe("ordinary project snapshot sources", () => {
  const baseline = { kind: "baseline" } as const;
  const merged = { kind: "version", id: "v0.1" } as const;
  const baselineLayout = layoutFor(baseline);
  const mergedLayout = layoutFor(merged);
  const prd = "[PRD]-greeting";
  const fsd = "[FSD]-greeting";
  const tdd = "[TDD]-greeting";
  const roots = [
    { id: prd, file: `prd/${prd}.md`, heading: "Greeting program" },
    { id: fsd, file: `fsd/${fsd}.md`, heading: "Greeting module" },
    { id: tdd, file: `tdd/${tdd}.md`, heading: "Node greeting entrypoint" },
  ];
  const scope = { ids: roots.map(({ id }) => id), files: [] };
  const fsdFile = `fsd/${fsd}.md`;

  function projectAt(cwd: string): Protocol.ProjectContext {
    return { cwd, docsRoot: join(cwd, "project-docs", "docs"), metaRoot: join(cwd, "project-docs", ".meta") };
  }

  it.each([baselineLayout, mergedLayout])("reads and repeats the fixed $documentsRoot snapshot", async (layout) => {
    const { version, documentsRoot } = layout;
    const project = projectAt(resolve(ordinaryProjectRoot()));
    const manifestPath = join(project.cwd, "seed.json");
    const manifestBefore = readFileSync(manifestPath);
    const { files } = JSON.parse(manifestBefore.toString("utf8")) as { files: string[] };
    const memberBytes = () => files.map((file) => readFileSync(safeDiskPath(project.cwd, file)));
    const before = memberBytes();
    const readIndexed = () => readMutationSnapshot({ project, version, scope });
    const observed = await e1ObserveIndexedRead(project, async () => ({
      indexed: expectOk(await readIndexed(), `read ${documentsRoot} index`),
      snapshot: expectOk(await readSpecSnapshot({ project, version }), `read ${documentsRoot} snapshot`),
      repeated: expectOk(await readIndexed(), `repeat ${documentsRoot} index read`),
    }));
    const { indexed, snapshot, repeated } = observed.value;

    expect(indexed).toMatchObject({ project, version, projection: "indexed/1" });
    expect(snapshot).toMatchObject({ project, version, revision: indexed.revision });
    if (version.kind === "version") {
      expect(expectOk(await readVersionIdentity({ project, version: version.id }), "read the merged version identity"))
        .toEqual({ version: "v0.1", phase: "merged", merged: true, basedOn: null });
      const metadata = VersionMetaSchema.parse(parseYaml(readFileSync(join(project.metaRoot, "versions", `${version.id}.yaml`), "utf8")));
      expect(metadata).toMatchObject({ projection: indexed.projection, lifecycle: { mutationRevision: indexed.mutationRevision } });
    }

    expect(new Map(indexed.index.chunks.map(({ id, file }) => [id, file])))
      .toEqual(new Map(indexed.graph.nodes.map(({ id, file }) => [id, file])));
    expect(indexed.graph.edges).toEqual([
      { src: prd, dst: fsd, rel: "derives" },
      { src: `${fsd}:format`, dst: tdd, rel: "details" },
    ]);
    expect(indexed.graph.artifacts).toEqual([
      { owner: `${fsd}:TEST`, target: "tests/cli.test.mjs" },
      { owner: tdd, target: "src/main.mjs" },
      { owner: `${tdd}:TEST`, target: "tests/main.test.mjs" },
    ]);
    expect(snapshot.edges).toEqual(indexed.graph.edges);
    expect(snapshot.artifacts).toEqual(indexed.graph.artifacts);

    for (const { id, file, heading } of roots) {
      const sourcePath = `${documentsRoot}/${file}`;
      const original = readFileSync(safeDiskPath(project.cwd, sourcePath));
      const chunk = expectOk(readChunk({ snapshot, chunk: id, projection: "full" }), `read ${id}`);
      const row = indexed.index.chunks.find((candidate) => candidate.id === id);
      if (!row) throw new Error(`Missing indexed root ${id}`);
      const { startByte, endByte, sha256 } = row.range;
      const section = original.subarray(startByte, endByte);

      expect(indexed.graph.nodes.find((node) => node.id === id)).toMatchObject({ file, role: "root", containingChunk: null });
      expect(row.file).toBe(file);
      expect(indexed.origins).toContainEqual({ file, path: sourcePath });
      expect(indexed.documents.find((document) => document.file === file))
        .toMatchObject({ version, content: original.toString("utf8"), sha256: rawSha256(original) });
      expect(indexed.index.documents).toContainEqual({ file, sha256: rawSha256(original) });
      expect(chunk.source).toEqual({ file, chunk: id, version, sha256 });
      expect(section).toHaveLength(endByte - startByte);
      expect(section).toEqual(Buffer.from(chunk.content, "utf8"));
      expect(chunk.content).toContain(`## ${heading}`);
    }

    expect(repeated.index).toEqual(indexed.index);
    expect(repeated.graph).toEqual(indexed.graph);
    expect(repeated.revision).toBe(indexed.revision);
    expect(repeated.mutationRevision).toBe(indexed.mutationRevision);
    expect(memberBytes()).toEqual(before);
    expect(readFileSync(manifestPath)).toEqual(manifestBefore);
  });

  it("keeps baseline, merged, complete, and overlapping generation operations independent", async () => {
    const project = projectAt(resolve(ordinaryProjectRoot()));
    const chunk = fsd + ":format";
    const selection = { files: [], chunks: [chunk] };
    const read = (version: Protocol.VersionRef) => readMutationSnapshot({ project, version, selection });
    const observed = await e1ObserveIndexedRead(project, () => Promise.all([
      withGenerationSourceReads(async () => ({
        archived: expectOk(await read(merged), "read the merged selection"),
        baseline: expectOk(await read(baseline), "read the baseline selection in the same scope"),
        complete: expectOk(await readSpecSnapshot({ project, version: merged }), "verify the complete merged source"),
      })),
      withGenerationSourceReads(() => read(merged)),
    ]));
    const [first, second] = observed.value;
    const archivedPath = mergedLayout.documentsRoot + "/" + fsdFile;
    const baselinePath = baselineLayout.documentsRoot + "/" + fsdFile;
    expect(expectOk(second, "read the merged selection in a concurrent scope")).toEqual(first.archived);
    expect(first.archived.sections).toEqual([expect.objectContaining({ originPath: archivedPath, originVersion: merged,
      source: expect.objectContaining({ file: fsdFile, chunk, version: merged }) })]);
    expect(first.baseline.sections).toEqual([expect.objectContaining({ originPath: baselinePath, originVersion: baseline,
      source: expect.objectContaining({ file: fsdFile, chunk, version: baseline }) })]);
    expect(first.baseline.view.mutationRevision).not.toBe(first.archived.view.mutationRevision);
    expect(first.complete.revision).toBe(first.archived.view.revision);
    expect(first.complete.documents.map(({ file }) => file)).toEqual(roots.map(({ file }) => file).sort());
    expect(observed.markdown).toEqual(roots.map(({ file }) => mergedLayout.documentsRoot + "/" + file).sort());
    expect(observed.rangeMarkdown.sort()).toEqual([archivedPath, archivedPath, baselinePath].sort());
    for (const metadataPath of [mergedLayout.graphPath, mergedLayout.indexPath]) {
      expect(observed.requests.filter(({ path }) => path === metadataPath), metadataPath).toHaveLength(3);
    }

    const afterExit = await e1ObserveIndexedRead(project, () => read(merged));
    expect(expectOk(afterExit.value, "read after both generation scopes finish")).toEqual(first.archived);
    expect(afterExit.rangeMarkdown).toEqual([archivedPath]);
    expect(afterExit.requests.filter(({ path }) => path === mergedLayout.indexPath)).toHaveLength(1);
  });

  it("reports a missing source in its own project and releases a failed generation scope", async () => {
    const project = projectAt(resolve(ordinaryProjectRoot()));
    const isolated = projectAt(mkTmp());
    mkdirSync(isolated.docsRoot, { recursive: true });
    const sourcePath = mergedLayout.documentsRoot + "/" + fsdFile;
    copyOrdinaryProjectFiles(isolated.cwd, [E1_PROFILE_PATH, mergedLayout.graphPath, mergedLayout.indexPath,
      mergedLayout.retiringPath, "project-docs/.meta/versions/" + merged.id + ".yaml"]);
    const chunk = fsd + ":format";
    const read = (project: Protocol.ProjectContext) => readMutationSnapshot({ project, version: merged,
      selection: { files: [], chunks: [chunk] } });
    const abort = new Error("generation operation failed");
    let resume!: () => void;
    const afterExit = new Promise<void>((resolve) => { resume = resolve; });
    let deferredRead: ReturnType<typeof read> | undefined;
    await expect(withGenerationSourceReads(async () => {
      expect(expectOk(await read(project), "read selected bytes from the intact project").sections).toEqual([
        expect.objectContaining({ originPath: sourcePath, source: expect.objectContaining({ file: fsdFile, chunk }) }),
      ]);
      expect(await read(isolated)).toMatchObject({ ok: false, code: "SOURCE_MISSING",
        details: { issues: [expect.objectContaining({ file: fsdFile, chunk })] } });
      // Register the continuation here so it inherits the async context that just observed the failure.
      deferredRead = afterExit.then(() => read(isolated));
      throw abort;
    })).rejects.toBe(abort);

    copyOrdinaryProjectFiles(isolated.cwd, [sourcePath]);
    const recovered = await e1ObserveIndexedRead(isolated, () => {
      resume();
      return deferredRead!;
    });
    const { sections, view } = expectOk(recovered.value, "read the restored source after the failed operation");
    expect(view.project).toEqual(isolated);
    expect(view.documents).toEqual([]);
    expect(sections).toEqual([expect.objectContaining({ originPath: sourcePath, originVersion: merged,
      source: expect.objectContaining({ file: fsdFile, chunk, version: merged }) })]);
    expect(recovered.rangeMarkdown).toEqual([sourcePath]);
    expect(recovered.requests.filter(({ path }) => path === mergedLayout.indexPath)).toHaveLength(1);
  });

  it.each([
    {
      version: baseline,
      missing: `${baselineLayout.documentsRoot}/${fsdFile}`,
      members: [baselineLayout.indexPath, baselineLayout.graphPath],
      issue: { file: fsdFile, chunk: fsd },
    },
    {
      version: baseline,
      missing: baselineLayout.indexPath,
      members: [baselineLayout.graphPath],
      issue: { file: baselineLayout.indexPath },
    },
    {
      version: baseline,
      missing: baselineLayout.graphPath,
      members: [baselineLayout.indexPath],
      issue: { file: baselineLayout.graphPath },
    },
    {
      version: merged,
      missing: mergedLayout.indexPath,
      members: [mergedLayout.graphPath, `project-docs/.meta/versions/${merged.id}.yaml`],
      issue: { file: mergedLayout.indexPath },
    },
  ])("reports the exact missing source $missing", async ({ version, missing, members, issue }) => {
    const project = projectAt(mkTmp());
    mkdirSync(project.docsRoot, { recursive: true });
    copyOrdinaryProjectFiles(project.cwd, [E1_PROFILE_PATH, ...members]);

    const observed = await e1ObserveIndexedRead(project, () => readMutationSnapshot({
      project, version, scope: { ids: [fsd], files: [] },
    }));
    const failure = expectFailure(observed.value, `read without ${missing}`);
    expect(failure.code).toBe("SOURCE_MISSING");
    expect(failure.details?.issues).toEqual([expect.objectContaining({ code: "SOURCE_MISSING", ...issue })]);
    expect(observed.requests).toContainEqual({ path: missing, range: undefined });
    expect(existsSync(safeDiskPath(project.cwd, missing))).toBe(false);
  });
});


describe("version history source read scopes", () => {
  async function withIndexedHistory(
    run: (input: { project: Protocol.ProjectContext; version: { kind: "version"; id: string }; historyPath: string; history: Specs.ChangeHistory }) => Promise<void>,
  ): Promise<void> {
    await withIndexedProject(async (project) => {
      const before = expectOk(await readMutationSnapshot({
        project,
        version: INDEXED_WORK,
        scope: INDEXED_SCOPE,
      }), "read the indexed history fixture before applying a change");
      const content = indexedPrdRoot("增加交付说明 🧪\r\n保留中文和相邻块 Ω");
      const discussion = expectOk(await reviewLayer({
        project,
        layer: "prd",
        request: INDEXED_REQUEST,
        scope: { kind: "prd", file: INDEXED_PRD_FILE },
      }), "discuss the indexed history fixture change");
      expectOk(await applyLayerDecision({
        project,
        layer: "prd",
        request: INDEXED_REQUEST,
        contextToken: discussion.contextToken,
        changes: indexedModify(before, content),
      }), "apply the indexed history fixture change");
      const selected = expectOk(await readMutationSnapshot({
        project,
        version: INDEXED_WORK,
        scope: INDEXED_SCOPE,
      }), "read the indexed history fixture after applying a change");
      const history = selected.history;
      if (history === null) throw new Error("indexed history fixture did not produce history");
      const historyPath = layoutFor(INDEXED_WORK).historyPath;
      if (historyPath === null) throw new Error("indexed history path missing");
      await run({ project, version: INDEXED_WORK, historyPath, history });
    });
  }

  it("shares one verified history read across complete, indexed, and selected snapshots", { timeout: 60_000 }, async () => {
    await withIndexedHistory(async ({ project, version, historyPath, history }) => {
      const historyBytes = readFileSync(e1ProjectFile(project, historyPath));
      const historyText = historyBytes.toString("utf8");
      const historyTextWithoutTerminator = historyText.endsWith("\n") ? historyText.slice(0, -1) : historyText;
      const readBytes = vi.spyOn(fileIo, "readBytes");
      const decode = vi.spyOn(recordCodec, "decodeRecord");
      const parse = vi.spyOn(JSON, "parse");
      try {
        const observed = await withVersionHistoryReads(async () => {
          const first = expectOk(await readVersionHistorySource(project, version.id), "read the fixed history source");
          const complete = expectOk(await readSpecSnapshot({ project, version }), "read the complete snapshot");
          const indexed = expectOk(await readMutationSnapshot({
            project,
            version,
            scope: { ids: [], files: [] },
          }), "read the indexed snapshot");
          const selected = expectOk(await readMutationSnapshot({
            project,
            version,
            selection: { files: [], chunks: [INDEXED_PRD_NEIGHBOR] },
          }), "read the selected snapshot");
          const second = expectOk(await readVersionHistorySource(project, version.id), "repeat the fixed history source");
          if (first === null) throw new Error("fixed history source unexpectedly missing");
          first.batches.length = 0;
          const third = expectOk(await readVersionHistorySource(project, version.id), "read history after local mutation");
          return { first, second, third, complete, indexed, selected };
        });

        expect(observed.second).toEqual(history);
        expect(observed.third).toEqual(history);
        expect(observed.complete).toEqual(expect.objectContaining({
          project,
          version,
          revision: expect.any(String),
        }));
        expect(observed.indexed).toMatchObject({
          project,
          version,
          history,
          scope: { ids: [], files: [] },
        });
        expect(observed.selected.view).toMatchObject({ project, version, history });
        expect(observed.selected.sections).toEqual([
          expect.objectContaining({ source: expect.objectContaining({ chunk: INDEXED_PRD_NEIGHBOR }) }),
        ]);

        const physicalHistoryReads = readBytes.mock.calls.filter(([input]) => input.path === historyPath);
        const historyDecodes = decode.mock.calls.filter(([input]) =>
          input.format === "json" && Buffer.from(input.bytes).equals(historyBytes));
        const historyParses = parse.mock.calls.filter(([input]) =>
          input === historyText || input === historyTextWithoutTerminator);
        expect(physicalHistoryReads).toHaveLength(1);
        expect(historyDecodes).toHaveLength(1);
        expect(historyParses).toHaveLength(1);
      } finally {
        parse.mockRestore();
        decode.mockRestore();
        readBytes.mockRestore();
      }
    });
  });

  it("isolates concurrent calls and releases history state after success or exception", { timeout: 60_000 }, async () => {
    await withIndexedHistory(async ({ project, version, historyPath, history }) => {
      const readBytes = vi.spyOn(fileIo, "readBytes");
      const decode = vi.spyOn(recordCodec, "decodeRecord");
      const parse = vi.spyOn(JSON, "parse");
      const abort = new Error("history scope aborted");
      try {
        const concurrent = await withVersionHistoryReads(async () => Promise.all([
          readVersionHistorySource(project, version.id),
          readVersionHistorySource(project, version.id),
        ]));
        expect(concurrent).toEqual([{ ok: true, data: history }, { ok: true, data: history }]);
        expect(readBytes.mock.calls.filter(([input]) => input.path === historyPath)).toHaveLength(1);

        const independent = await readVersionHistorySource(project, version.id);
        expect(independent).toEqual({ ok: true, data: history });
        expect(readBytes.mock.calls.filter(([input]) => input.path === historyPath)).toHaveLength(2);

        await expect(withVersionHistoryReads(async () => {
          expect(await readVersionHistorySource(project, version.id)).toEqual({ ok: true, data: history });
          throw abort;
        })).rejects.toBe(abort);
        expect(readBytes.mock.calls.filter(([input]) => input.path === historyPath)).toHaveLength(3);

        const afterException = await readVersionHistorySource(project, version.id);
        expect(afterException).toEqual({ ok: true, data: history });
        expect(readBytes.mock.calls.filter(([input]) => input.path === historyPath)).toHaveLength(4);

        const historyDecodes = decode.mock.calls.filter(([input]) => input.format === "json");
        const historyParses = parse.mock.calls.filter(([input]) => typeof input === "string" && input.includes("ait-spec-history/1"));
        expect(historyDecodes).toHaveLength(4);
        expect(historyParses).toHaveLength(4);
      } finally {
        parse.mockRestore();
        decode.mockRestore();
        readBytes.mockRestore();
      }
    });
  });

  it("keeps the loose history read successful while snapshots reject a non-canonical JSON file", { timeout: 60_000 }, async () => {
    await withIndexedHistory(async ({ project, version, historyPath, history }) => {
      expect(await readVersionHistorySource(project, version.id)).toEqual({ ok: true, data: history });
      const canonical = readFileSync(e1ProjectFile(project, historyPath));
      writeFileSync(e1ProjectFile(project, historyPath), canonical.subarray(0, -1));
      const parse = vi.spyOn(JSON, "parse");
      try {
        const observed = await withVersionHistoryReads(async () => ({
          loose: await readVersionHistorySource(project, version.id),
          complete: await readSpecSnapshot({ project, version }),
          indexed: await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }),
          selected: await readMutationSnapshot({
            project,
            version,
            selection: { files: [], chunks: [INDEXED_PRD_NEIGHBOR] },
          }),
        }));
        expect(observed.loose).toEqual({ ok: true, data: history });
        for (const result of [observed.complete, observed.indexed, observed.selected]) {
          expect(result).toMatchObject({
            ok: false,
            code: "SOURCE_INVALID",
            details: { effect: "none", issues: [expect.objectContaining({ code: "SOURCE_INVALID", file: historyPath })] },
          });
        }
        const nonCanonicalText = canonical.subarray(0, -1).toString("utf8");
        expect(parse.mock.calls.filter(([input]) => input === nonCanonicalText)).toHaveLength(1);
      } finally {
        parse.mockRestore();
      }
    });
  });

  it("preserves bad UTF-8 history diagnostics in direct, complete, indexed, and selected reads", { timeout: 60_000 }, async () => {
    await withIndexedHistory(async ({ project, version, historyPath }) => {
      writeFileSync(e1ProjectFile(project, historyPath), new Uint8Array([0xff, 0xfe, 0x00]));
      const results = await Promise.all([
        readVersionHistorySource(project, version.id),
        readSpecSnapshot({ project, version }),
        readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }),
        readMutationSnapshot({ project, version, selection: { files: [], chunks: [INDEXED_PRD_NEIGHBOR] } }),
      ]);
      for (const result of results) {
        expect(result).toMatchObject({
          ok: false,
          code: "SOURCE_INVALID",
          details: { effect: "none", issues: [expect.objectContaining({ code: "SOURCE_INVALID" })] },
        });
      }
      for (const result of results.slice(1)) {
        expect(result).toMatchObject({
          details: { issues: [expect.objectContaining({ file: historyPath })] },
        });
      }
    });
  });
});
