// [TDD]-index_manager:TEST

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
import { parse as parseYaml } from "yaml";
import { resolveProjectRoot } from "../src/foundation/root.js";
import { commitWriteSet, toPosixRel } from "../src/foundation/io.js";
import type * as Foundation from "../src/foundation/types.js";
import { dumpModel } from "../src/foundation/yaml.js";
import { parseSpecDocument, readChunk } from "../src/doc-model/chunk-parser.js";
import {
  VersionMetaSchema,
  encodeIndexedGraph,
  encodeIndexedHistory,
  hashChangeBatch,
  hashMutation,
  hashSnapshot,
  hashStorage,
  materializeSpecStorage,
  type Specs,
} from "../src/doc-model/schemas.js";
import type * as Protocol from "../src/protocol/types.js";
import {
  IndexError,
  IndexManager,
  rebuildBaseline,
  VersionIndexError,
  type VersionChunkEntry,
  type VersionIndex,
} from "../src/indexing/index-manager.js";
import { emptySpecState, syncSpecgraph } from "../src/specgraph/graph-model.js";
import { readMutationSnapshot, readSpecSnapshot } from "../src/specgraph/snapshot.js";
import { applyLayerDecision, reviewLayer } from "../src/new-model/model-manager.js";
import { openVersion } from "../src/versioning/version-manager.js";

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

function setup(base: string): {
  im: IndexManager;
  docsRoot: string;
  metaRoot: string;
} {
  const root = path.join(base, "project-docs");
  const docsRoot = path.join(root, "docs");
  const metaRoot = path.join(root, ".meta");
  for (const layer of ["prd", "fsd", "tdd"]) {
    fs.mkdirSync(path.join(docsRoot, layer), { recursive: true });
  }
  fs.mkdirSync(path.join(metaRoot, "versions"), { recursive: true });
  const im = new IndexManager(resolveProjectRoot(base));
  return { im, docsRoot, metaRoot };
}

const ALPHA_MD = `# Alpha 文档

<!-- @id:[PRD]-alpha -->
## Alpha 需求
alpha 正文第一行，非空且不是任何摘要。

<!-- @id:[PRD]-beta -->
## Beta 需求
beta 正文。
`;

const GAMMA_MD = `# Gamma 文档

<!-- @id:[FSD]-gamma -->
## Gamma 分解
gamma 正文。
`;

const DELTA_MD = `# Delta 文档

<!-- @id:[TDD]-delta -->
## Delta 设计
delta 正文。
`;

/** 写入含若干 chunk 的 prd/fsd/tdd 文件。 */
function writeDocs(docsRoot: string): void {
  fs.writeFileSync(path.join(docsRoot, "prd", "alpha.md"), ALPHA_MD, "utf8");
  fs.writeFileSync(path.join(docsRoot, "fsd", "gamma.md"), GAMMA_MD, "utf8");
  fs.writeFileSync(path.join(docsRoot, "tdd", "delta.md"), DELTA_MD, "utf8");
}

/** 取某 chunk 的正文区间（用于人工在文档里插 @summary 注释）。 */
const BETA_BLOCK = `<!-- @id:[PRD]-beta -->
## Beta 需求
beta 正文。`;

/** 把 alpha.md 里 beta chunk 的正文替换为给定块，返回写回的完整文本。 */
function alphaWithBetaBlock(block: string): string {
  return ALPHA_MD.replace(BETA_BLOCK, block);
}

/** 读基线索引文件为裸对象（用于人工注入既有摘要）。 */
function readBaselineModel(metaRoot: string): {
  chunks: { id: string; summary: string | null }[];
} {
  const text = fs.readFileSync(path.join(metaRoot, "chunks-index.yaml"), "utf8");
  return parseYaml(text) as { chunks: { id: string; summary: string | null }[] };
}

/** 把基线索引里某 id 的摘要改写为给定值（含 null），写回磁盘。 */
function patchBaselineSummary(
  metaRoot: string,
  chunkId: string,
  summary: string | null,
): void {
  const p = path.join(metaRoot, "chunks-index.yaml");
  const model = readBaselineModel(metaRoot);
  const entry = model.chunks.find((c) => c.id === chunkId);
  if (entry === undefined) {
    throw new Error(`基线索引缺少 chunk: ${chunkId}`);
  }
  entry.summary = summary;
  fs.writeFileSync(p, JSON.stringify(model, null, 2), "utf8");
}

function versionEntry(
  overrides: Partial<VersionChunkEntry> & { id: string },
): VersionChunkEntry {
  return {
    file: "prd/alpha",
    heading: "Alpha 需求",
    level: 2,
    action: "modify",
    state: "working",
    commit_id: null,
    overrides: null,
    amends: null,
    insert_after: null,
    base_hash: null,
    source_req: null,
    discussion_usage: null,
    summary: null,
    metadata: {},
    ...overrides,
  };
}

function makeVersionIndex(): VersionIndex {
  return {
    version: 1,
    scope: "version",
    version_name: "v9.9",
    based_on_hash: null,
    status: "developing",
    chunks: [
      // 同 id 三条：working、staged、committed——当前条目应取 committed 中 commit_id 最大者
      versionEntry({
        id: "[PRD]-alpha",
        action: "add",
        state: "working",
        heading: "Alpha 需求 v1",
        summary: "首次写入",
      }),
      versionEntry({
        id: "[PRD]-alpha",
        state: "staged",
        heading: "Alpha 需求 v2",
        summary: "二次写入",
      }),
      versionEntry({
        id: "[PRD]-alpha",
        state: "committed",
        commit_id: "c2",
        heading: "Alpha 需求 v3",
        summary: "三次写入",
      }),
      versionEntry({
        id: "[PRD]-alpha",
        state: "committed",
        commit_id: "c10",
        heading: "Alpha 需求 v4",
        summary: "四次写入",
      }),
      versionEntry({
        id: "[FSD]-gamma",
        file: "fsd/gamma",
        heading: "Gamma 分解",
        state: "committed",
        commit_id: "c1",
        summary: "gamma 修改",
      }),
      versionEntry({
        id: "[TDD]-delta",
        file: null,
        heading: null,
        level: null,
        action: "delete",
        state: "working",
      }),
    ],
    commits: [],
    stats: {
      total_chunks: 99,
      by_action: { add: 99, modify: 99 },
      by_state: { working: 99, staged: 99, committed: 99 },
      tasks_summary: {},
    },
  };
}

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

describe("unit_index_manager | legacy-v019 兼容读取与受控重建", () => {
  it("rejects an unknown rebuild input field before writing the index", async () => {
    const fixture = e1LegacyFixture();
    const sourceBytes = [fixture.prdPath, fixture.fsdPath].map((file) => fs.readFileSync(file));
    const input = { project: fixture.project, unexpected: true };
    await expect(rebuildBaseline(input)).resolves.toMatchObject({
      ok: false,
      code: "USAGE_ERROR",
      details: { effect: "none" },
    });
    expect([fixture.prdPath, fixture.fsdPath].map((file) => fs.readFileSync(file))).toEqual(sourceBytes);
    expect(fs.existsSync(fixture.indexPath)).toBe(false);
  });

  it("keeps ordinary rebuild results and repeated index bytes compatible", async () => {
    const fixture = e1LegacyFixture(), project = Object.freeze({ ...fixture.project });
    const input = Object.freeze({ project }), original = JSON.stringify(input);
    const sourceBytes = [fixture.prdPath, fixture.fsdPath].map((file) => fs.readFileSync(file));
    const first = e1Data(await rebuildBaseline(input), "ordinary real rebuild");
    expect(first.index.chunks.map((chunk) => chunk.id)).toEqual(["[FSD]-legacy", "[PRD]-legacy"]);
    const indexBytes = fs.readFileSync(fixture.indexPath), mtime = fs.statSync(fixture.indexPath).mtimeMs;
    expect(parseYaml(indexBytes.toString("utf8"))).toEqual(first.index);
    expect(await rebuildBaseline({ project: { ...project } })).toEqual({ ok: true, data: first });
    expect(fs.readFileSync(fixture.indexPath)).toEqual(indexBytes);
    expect(fs.statSync(fixture.indexPath).mtimeMs).toBe(mtime);
    expect([fixture.prdPath, fixture.fsdPath].map((file) => fs.readFileSync(file))).toEqual(sourceBytes);
    expect(fs.existsSync(fixture.graphPath)).toBe(false);
    expect(JSON.stringify(input)).toBe(original);
  });

  it("实际非 no-op 重建只改派生索引，保留图字节；重复调用幂等，坏正文零写入", async () => {
    const fixture = e1LegacyFixture();
    const tddFile = "tdd/legacy.md";
    const tddPath = path.join(fixture.project.docsRoot, tddFile);
    const baseline = { kind: "baseline" } as const;
    fs.writeFileSync(tddPath, "<!-- @id:[TDD]-legacy -->\n## Legacy design\n\n```yaml\ntarget_file: src/legacy.ts\n```\n");
    const first = e1Data(await rebuildBaseline({ project: fixture.project }), "first legacy rebuild");
    expect(first.index.chunks.map((chunk) => chunk.id)).toEqual([
      "[FSD]-legacy",
      "[PRD]-legacy",
      "[TDD]-legacy",
    ]);
    expect(fs.existsSync(fixture.indexPath)).toBe(true);

    const { graph } = e1Data(await syncSpecgraph({ project: fixture.project }), "seed legacy graph");
    const edge: Specs.Edge = { src: "[FSD]-legacy", dst: "[TDD]-legacy", rel: "details" };
    const nodeUri = (id: string) => graph.specs.find((spec) => spec.chunk_id === id)!.uri;
    fs.writeFileSync(fixture.graphPath, dumpModel({ ...graph,
      edges: [{ src: nodeUri(edge.src), dst: nodeUri(edge.dst), rel: edge.rel, weight: 1, metadata: {} }],
    }));
    const graphBefore = fs.readFileSync(fixture.graphPath);
    const indexBeforeChange = fs.readFileSync(fixture.indexPath);
    fs.writeFileSync(
      fixture.prdPath,
      fs.readFileSync(fixture.prdPath, "utf8").replace(
        "<!-- @id:[PRD]-legacy -->",
        "<!-- @id:[PRD]-legacy -->\n<!-- @summary: explicit legacy summary -->",
      ),
      "utf8",
    );

    const changed = e1Data(await rebuildBaseline({ project: fixture.project }), "changed legacy rebuild");
    expect(changed.index.chunks.find((chunk) => chunk.id === "[PRD]-legacy")?.summary)
      .toBe("explicit legacy summary");
    expect(fs.readFileSync(fixture.indexPath).equals(indexBeforeChange)).toBe(false);
    expect(fs.readFileSync(fixture.graphPath).equals(graphBefore)).toBe(true);
    const snapshot = e1Data(await readSpecSnapshot({ project: fixture.project, version: baseline }), "read preserved legacy bindings");
    expect(snapshot.edges).toEqual([edge]);
    expect(snapshot.artifacts).toEqual([{ tdd: tddFile, owner: edge.dst, target: "src/legacy.ts" }]);

    const stableIndex = fs.readFileSync(fixture.indexPath);
    const repeated = e1Data(await rebuildBaseline({ project: fixture.project }), "idempotent rebuild");
    expect(repeated.index.chunks).toEqual(changed.index.chunks);
    expect(fs.readFileSync(fixture.indexPath).equals(stableIndex)).toBe(true);
    expect(fs.readFileSync(fixture.graphPath).equals(graphBefore)).toBe(true);

    const prdBytes = fs.readFileSync(fixture.prdPath);
    fs.appendFileSync(
      fixture.prdPath,
      "\n<!-- @id:[PRD]-legacy -->\n## Duplicate\ninvalid duplicate source\n",
      "utf8",
    );
    const rejected = await rebuildBaseline({ project: fixture.project });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.code).toBe("SPEC_INVALID");
    expect(fs.readFileSync(fixture.indexPath).equals(stableIndex)).toBe(true);
    expect(fs.readFileSync(fixture.graphPath).equals(graphBefore)).toBe(true);

    fs.writeFileSync(fixture.prdPath, prdBytes);
    fs.unlinkSync(tddPath);
    const missing = e1TreeDigests(fixture.base);
    expect(await rebuildBaseline({ project: fixture.project })).toMatchObject({
      ok: false, code: "SOURCE_MISSING", details: { effect: "none",
        issues: expect.arrayContaining([expect.objectContaining({ file: tddFile, chunk: edge.dst })]),
      },
    });
    expect(e1TreeDigests(fixture.base)).toEqual(missing);
  });

  it("reports a real index write failure and preserves the source files", async () => {
    const fixture = e1LegacyFixture();
    const sourceBytes = [fixture.prdPath, fixture.fsdPath].map((file) => fs.readFileSync(file));
    const rename = e1MutableFs.promises.rename;
    const failure = vi.spyOn(e1MutableFs.promises, "rename").mockImplementation(async (source, target) => {
      if (path.resolve(String(target)) === path.resolve(fixture.indexPath)) {
        throw Object.assign(new Error("EACCES: indexing test write denied"), { code: "EACCES" });
      }
      return Reflect.apply(rename, e1MutableFs.promises, [source, target]);
    });
    let result: Awaited<ReturnType<typeof rebuildBaseline>>;
    try {
      result = await rebuildBaseline({ project: fixture.project });
    } finally {
      failure.mockRestore();
    }
    expect(result).toMatchObject({
      ok: false,
      code: "WRITE_FAILED",
      error: expect.stringContaining("EACCES: indexing test write denied"),
      details: {
        effect: "none",
        retryable: false,
        issues: [expect.objectContaining({
          code: "WRITE_FAILED",
          file: "project-docs/.meta/chunks-index.yaml",
        })],
      },
    });
    if (!result.ok) expect(result.details).not.toHaveProperty("recoveryId");
    expect([fixture.prdPath, fixture.fsdPath].map((file) => fs.readFileSync(file))).toEqual(sourceBytes);
    expect(fs.existsSync(fixture.indexPath)).toBe(false);
    expect(fs.existsSync(fixture.graphPath)).toBe(false);
    expect(fs.readdirSync(fixture.project.metaRoot).sort()).toEqual(["versions"]);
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

describe("effective index and historical changes", () => {
  it("inherits an empty delta and counts only the derived row accepted by the child", { timeout: 60_000 }, async () => {
    await withE1InheritedIndex(async ({ base, project, parent, version }) => {
      const id = "[PRD]-widget";
      const file = "prd/[PRD]-widget.md";
      const index = new IndexManager(resolveProjectRoot(base));
      const layout = e1Layout(version);
      const root = path.dirname(project.docsRoot);
      const childIndex = e1ProjectFile(project, layout.indexPath);
      const parentLayout = e1Layout(parent);
      const parentPath = e1ProjectFile(project, parentLayout.indexPath);
      const indexScope = { files: [], ids: [] };
      const documentScope = { files: [], ids: [id] };
      const parentBytes = fs.readFileSync(parentPath);
      const before = e1TreeDigests(root);
      const capture = await e1ObserveIndexedRead(project, async () => ({
        parent: e1Data(
          await readMutationSnapshot({ project, version: parent, scope: { files: [], ids: [] } }),
          "read the complete parent index",
        ),
        current: e1Data(
          await readMutationSnapshot({ project, version, scope: { files: [], ids: [] } }),
          "read the empty index delta",
        ),
        changes: index.loadVersionIndex(version.id),
        row: index.queryVersion(version.id, id),
      }));
      expect(capture.markdown).toEqual([]);
      expect(capture.value.current.index).toEqual(capture.value.parent.index);
      expect(capture.value.current.index.chunks.find((row) => row.id === id)).toMatchObject({ title: "Widget product", file });
      expect(capture.value.changes.chunks).toEqual([]);
      expect(capture.value.changes.stats).toEqual({ total_chunks: 0, by_action: {}, by_state: {}, tasks_summary: {} });
      expect(capture.value.row).toBeNull();
      expect(fs.existsSync(childIndex)).toBe(false);
      expect(e1TreeDigests(root)).toEqual(before);

      const inherited = await e1ObserveIndexedRead(project, () => readMutationSnapshot({
        project, version, scope: documentScope,
      }));
      const mutation = e1Data(inherited.value, "read the one inherited source needed for the change");
      expect(inherited.markdown).toContain(`project-docs/docs/${file}`);
      expect(inherited.markdown.every((candidate) => candidate.endsWith(`/${file}`))).toBe(true);
      expect(mutation.documents.map((entry) => entry.file)).toEqual([file]);
      expect(capture.value.current.revision).toBe(mutation.revision);
      const document = mutation.documents[0]!;
      const row = mutation.index.chunks.find((entry) => entry.id === id)!;
      const original = Buffer.from(document.content, "utf8").subarray(row.range.startByte, row.range.endByte).toString("utf8");
      const title = "Widget index update";
      const content = original.replace("Widget product", title);
      const request = "修改一个已继承条目的标题";
      const scope = { kind: "prd", file } as const;
      const discussion = e1Data(await reviewLayer({ project, layer: "prd", request, scope }), "discuss the index change");
      e1Data(await applyLayerDecision({ project, layer: "prd", request, contextToken: discussion.contextToken, changes: {
        decisions: [{ id, action: "modify", reason: request, before: { file, documentSha256: document.sha256, range: row.range }, content }],
        graph: e1EmptyGraphDelta(),
      } }), "accept the index change");
      const changed = e1Data(await readMutationSnapshot({ project, version, scope: { ids: [id], files: [] } }), "read the newly accepted source");
      const keepRow = changed.index.chunks.find((entry) => entry.id === id)!;
      const keep = "验证现行条目并保留原字节";
      const keepDecision: Specs.Decision = {
        id, action: "keep", reason: keep,
        before: { file, documentSha256: changed.documents[0]!.sha256, range: keepRow.range },
      };
      const discussedKeep = e1Data(await reviewLayer({ project, layer: "prd", request, scope }), "discuss the proposed keep decision");
      const beforeRejectedKeep = e1TreeDigests(root);
      const rejectedKeep = await applyLayerDecision({ project, layer: "prd", request,
        contextToken: discussedKeep.contextToken, changes: { decisions: [keepDecision], graph: e1EmptyGraphDelta() },
      });
      expect(rejectedKeep).toMatchObject({ ok: false, code: "SPEC_INVALID",
        error: expect.stringContaining("only accept add or modify"),
      });
      expect(e1TreeDigests(root)).toEqual(beforeRejectedKeep);

      // Import an original-format history batch with a genuine no-change decision.
      // The action reader must see its persisted history and omit keep from the index.
      const history = changed.history;
      const accepted = history?.batches.at(-1);
      if (history == null || accepted === undefined || layout.historyPath === null) {
        throw new Error("the accepted modification must have stored change history");
      }
      const legacyBatch: Omit<Specs.ChangeBatch, "id"> = {
        baseRevision: changed.mutationRevision,
        candidateSemanticRevision: changed.revision,
        changes: { decisions: [keepDecision], graph: e1EmptyGraphDelta() },
        validation: accepted.validation,
        reportFingerprint: accepted.reportFingerprint,
      };
      const batchId = `chg-${e1Data(hashChangeBatch(legacyBatch), "hash the historical keep batch")}`;
      const historical = { ...history, batches: [...history.batches, { ...legacyBatch, id: batchId }] };
      const historyFile = e1ProjectFile(project, layout.historyPath);
      const historicalBytes = e1Data(encodeIndexedHistory(historical), "encode the original history with keep");
      fs.writeFileSync(historyFile, historicalBytes);
      const stored = e1Data(await readMutationSnapshot({ project, version, scope: indexScope }), "read the imported history from storage");
      expect(stored.history?.batches.at(-1)?.changes.decisions).toEqual([keepDecision]);
      expect(stored.revision).toBe(changed.revision);
      const after = e1TreeDigests(root);
      const modified = await e1ObserveIndexedRead(project, async () => ({
        current: e1Data(
          await readMutationSnapshot({ project, version, scope: indexScope, expectedMutationRevision: stored.mutationRevision }),
          "read the modified index",
        ),
        changes: index.loadVersionIndex(version.id),
        row: index.queryVersion(version.id, id),
        stale: await readMutationSnapshot({ project, version, scope: indexScope, expectedMutationRevision: capture.value.current.mutationRevision }),
      }));
      expect(modified.markdown).toEqual([]);
      expect(modified.value.current.revision).toBe(stored.revision);
      expect(modified.value.current.index.chunks.map((entry) => entry.id)).toEqual(capture.value.parent.index.chunks.map((entry) => entry.id));
      expect(modified.value.current.index.chunks.find((entry) => entry.id === id)).toMatchObject({
        title, file, range: { sha256: e1Sha256(content) },
      });
      expect(modified.value.current.index.chunks.filter((entry) => entry.id !== id)).toEqual(
        capture.value.current.index.chunks.filter((entry) => entry.id !== id),
      );
      expect(modified.value.current.index.documents.filter((entry) => entry.file !== file)).toEqual(
        capture.value.current.index.documents.filter((entry) => entry.file !== file),
      );
      expect(modified.value.changes.chunks).toEqual([expect.objectContaining({ id, action: "modify", heading: title })]);
      expect(modified.value.row).toEqual(modified.value.changes.chunks[0]);
      expect(modified.value.changes.stats).toEqual({
        total_chunks: 1, by_action: { modify: 1 }, by_state: { working: 1 }, tasks_summary: {},
      });
      expect(modified.value.stale).toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      expect(fs.readFileSync(historyFile)).toEqual(Buffer.from(historicalBytes));
      expect(fs.readFileSync(parentPath)).toEqual(parentBytes);
      expect(e1TreeDigests(root)).toEqual(after);

      const target = `${layout.documentsRoot}/${file}`;
      const selected = await e1ObserveIndexedRead(project, async () => ({
        current: e1Data(await readMutationSnapshot({ project, version, scope: documentScope }), "read edited document"),
        parent: e1Data(await readMutationSnapshot({ project, version: parent, scope: documentScope }), "read original document"),
      }));
      expect(selected.markdown).toEqual([`${parentLayout.documentsRoot}/${file}`, target].sort());
      expect(selected.value.current.documents[0]?.content).toContain(title);
      expect(selected.value.parent.documents[0]?.content).toBe(document.content);
      expect(e1TreeDigests(root)).toEqual(after);

      const childIndexBytes = fs.readFileSync(childIndex);
      fs.writeFileSync(childIndex, "{broken: [", "utf8");
      for (const code of ["SOURCE_INVALID", "SOURCE_MISSING"]) {
        const damaged = e1TreeDigests(root);
        const blocked = await e1ObserveIndexedRead(project, async () => ({
          current: await readMutationSnapshot({ project, version, scope: indexScope }),
          parent: e1Data(await readMutationSnapshot({ project, version: parent, scope: indexScope }), "read unfaulted parent"),
        }));
        expect(blocked.markdown).toEqual([]);
        expect(blocked.value.current).toMatchObject({ ok: false, code,
          details: { effect: "none", issues: expect.arrayContaining([expect.objectContaining({ file: layout.indexPath })]) },
        });
        expect(blocked.value.parent.index).toEqual(capture.value.parent.index);
        expect(blocked.value.parent.revision).toBe(capture.value.parent.revision);
        expect(e1TreeDigests(root)).toEqual(damaged);
        if (code === "SOURCE_INVALID") fs.unlinkSync(childIndex);
      }
      fs.writeFileSync(childIndex, childIndexBytes);
      fs.unlinkSync(e1ProjectFile(project, target));
      const missing = e1TreeDigests(root);
      expect(await readMutationSnapshot({ project, version, scope: documentScope })).toMatchObject({
        ok: false, code: "SOURCE_MISSING", error: expect.stringContaining(target),
        details: { effect: "none", issues: expect.arrayContaining([expect.objectContaining({ file, chunk: id })]) },
      });
      expect(e1TreeDigests(root)).toEqual(missing);

      fs.unlinkSync(parentPath);
      const missingParent = e1TreeDigests(root);
      const unresolved = await e1ObserveIndexedRead(project, () => readMutationSnapshot({ project, version, scope: indexScope }));
      expect(unresolved.markdown).toEqual([]);
      expect(unresolved.value).toMatchObject({ ok: false, code: "SOURCE_MISSING",
        details: { effect: "none", issues: expect.arrayContaining([expect.objectContaining({ file: parentLayout.indexPath })]) },
      });
      expect(e1TreeDigests(root)).toEqual(missingParent);
    });
  });
});

describe("legacy IndexManager compatibility", () => {
  it("rebuilds and queries a baseline from the three managed layers", () => {
    const { im, docsRoot, metaRoot } = setup(mkTmp());
    writeDocs(docsRoot);
    fs.writeFileSync(path.join(docsRoot, "loose.md"), "<!-- @id:[PRD]-loose -->\n## Loose\n正文。\n");
    const indexPath = path.join(metaRoot, "chunks-index.yaml");
    expect(fs.existsSync(indexPath)).toBe(false);
    const original = im.rebuildBaseline();
    expect(original).toEqual({
      version: 1,
      scope: "global",
      updated: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      chunks: [
        { id: "[FSD]-gamma", file: "fsd/gamma", heading: "Gamma 分解", level: 2, summary: null, metadata: {} },
        { id: "[PRD]-alpha", file: "prd/alpha", heading: "Alpha 需求", level: 2, summary: null, metadata: {} },
        { id: "[PRD]-beta", file: "prd/alpha", heading: "Beta 需求", level: 2, summary: null, metadata: {} },
        { id: "[TDD]-delta", file: "tdd/delta", heading: "Delta 设计", level: 2, summary: null, metadata: {} },
      ],
    });
    expect(parseYaml(fs.readFileSync(indexPath, "utf8"))).toEqual(original);
    expect(im.queryBaseline("[TDD]-delta")).toEqual(original.chunks[3]);
    expect(im.queryBaseline("[PRD]-ghost")).toBeNull();

    const storedAt = new Date("2000-01-01T00:00:00.000Z");
    const previous = {
      ...original,
      updated: storedAt.toISOString(),
      chunks: original.chunks.map((chunk) => chunk.id === "[PRD]-alpha"
        ? { ...chunk, summary: "保留的旧摘要" } : chunk),
    };
    fs.writeFileSync(indexPath, "# Existing legacy index\n" + dumpModel(previous), "utf8");
    fs.utimesSync(indexPath, storedAt, storedAt);
    const indexBytes = fs.readFileSync(indexPath);
    const mtime = fs.statSync(indexPath).mtimeMs;

    const read = vi.spyOn(e1MutableFs, "readFileSync");
    try {
      expect(im.rebuildBaseline()).toEqual(previous);
      expect(read.mock.calls.filter(([file]) => file === indexPath)).toHaveLength(1);
    } finally {
      read.mockRestore();
    }
    expect(im.rebuildBaseline()).toEqual(previous);
    expect(fs.readFileSync(indexPath)).toEqual(indexBytes);
    expect(fs.statSync(indexPath).mtimeMs).toBe(mtime);
  });

  it("writes the first baseline when the managed directories are empty", () => {
    const { im, metaRoot } = setup(mkTmp());
    const indexPath = path.join(metaRoot, "chunks-index.yaml");
    expect(fs.existsSync(indexPath)).toBe(false);

    const created = im.rebuildBaseline();

    expect(created).toEqual({
      version: 1,
      scope: "global",
      updated: expect.any(String),
      chunks: [],
    });
    expect(parseYaml(fs.readFileSync(indexPath, "utf8"))).toEqual(created);
  });

  it("carries legacy summaries forward and uses an explicit summary from the document", () => {
    const { im, docsRoot, metaRoot } = setup(mkTmp());
    writeDocs(docsRoot);
    im.rebuildBaseline();
    patchBaselineSummary(metaRoot, "[PRD]-alpha", "人工摘要");
    patchBaselineSummary(metaRoot, "[PRD]-beta", "旧摘要");
    const indexPath = path.join(metaRoot, "chunks-index.yaml");
    const previous = { ...im.loadBaseline(), updated: "2000-01-01T00:00:00.000Z" };
    fs.writeFileSync(indexPath, dumpModel(previous), "utf8");
    const previousBytes = fs.readFileSync(indexPath);
    fs.writeFileSync(path.join(docsRoot, "prd", "alpha.md"), alphaWithBetaBlock(`<!-- @id:[PRD]-beta -->
<!-- @summary: 新摘要 -->
## Beta 需求更新
beta 正文。`), "utf8");

    const rebuilt = im.rebuildBaseline();
    expect(rebuilt.chunks.map(({ id, summary }) => [id, summary])).toEqual([
      ["[FSD]-gamma", null], ["[PRD]-alpha", "人工摘要"], ["[PRD]-beta", "新摘要"], ["[TDD]-delta", null],
    ]);
    expect(rebuilt.updated).toEqual(expect.any(String));
    expect(rebuilt.updated).not.toBe(previous.updated);
    expect(rebuilt.chunks.find(({ id }) => id === "[PRD]-beta")?.heading).toBe("Beta 需求更新");
    const rebuiltBytes = fs.readFileSync(indexPath);
    expect(rebuiltBytes).not.toEqual(previousBytes);
    expect(parseYaml(rebuiltBytes.toString("utf8"))).toEqual(rebuilt);
    expect(im.loadBaseline()).toEqual(rebuilt);
  });

  it("rejects a malformed document before replacing the baseline index", () => {
    const { im, docsRoot, metaRoot } = setup(mkTmp());
    writeDocs(docsRoot);
    im.rebuildBaseline();
    const indexPath = path.join(metaRoot, "chunks-index.yaml");
    const storedAt = new Date("2000-01-01T00:00:00.000Z");
    fs.utimesSync(indexPath, storedAt, storedAt);
    const mtime = fs.statSync(indexPath).mtimeMs;
    const root = path.dirname(metaRoot);

    fs.writeFileSync(path.join(docsRoot, "prd", "alpha.md"), ALPHA_MD.replace("Alpha 需求", "Alpha 需求更新"), "utf8");
    fs.appendFileSync(path.join(docsRoot, "tdd", "delta.md"), "\n" + DELTA_MD, "utf8");
    const before = e1TreeDigests(root);

    expect(() => im.rebuildBaseline()).toThrow(expect.objectContaining({
      code: "CHUNK_PARSE_ERROR",
      file: "tdd/delta.md",
      message: expect.stringContaining("重复 chunk id: [TDD]-delta"),
    }));
    expect(e1TreeDigests(root)).toEqual(before);
    expect(fs.statSync(indexPath).mtimeMs).toBe(mtime);
  });

  it("recalculates every statistic on each developing version save and retains every action row", () => {
    const { im } = setup(mkTmp());
    const original = makeVersionIndex();
    im.saveVersionIndex(original);
    const loaded = im.loadVersionIndex(original.version_name);
    expect(loaded.chunks).toEqual(original.chunks);
    expect(loaded.stats).toEqual({
      total_chunks: 6,
      by_action: { add: 1, modify: 4, delete: 1 },
      by_state: { working: 2, staged: 1, committed: 3 },
      tasks_summary: {},
    });

    const chunks = [versionEntry({ id: "[PRD]-alpha", state: "staged" })];
    im.saveVersionIndex({ ...loaded, chunks });
    const saved = im.loadVersionIndex(original.version_name);
    expect(saved.chunks).toEqual(chunks);
    expect(saved.stats).toEqual({
      total_chunks: 1, by_action: { modify: 1 }, by_state: { staged: 1 }, tasks_summary: {},
    });
  });

  it("rejects saves before changing a merged legacy index or recalculating the candidate stats", () => {
    const { im, metaRoot } = setup(mkTmp());
    const developing = makeVersionIndex();
    im.saveVersionIndex(developing);
    const merged = { ...im.loadVersionIndex(developing.version_name), status: "merged" as const };
    const indexPath = path.join(metaRoot, `chunks-index-${merged.version_name}.yaml`);
    fs.writeFileSync(indexPath, dumpModel(merged));
    expect(im.loadVersionIndex(merged.version_name)).toEqual(merged);
    const before = e1TreeDigests(metaRoot);

    const candidate = { ...makeVersionIndex(), chunks: [] };
    expect(() => im.saveVersionIndex(candidate)).toThrow(expect.objectContaining({
      constructor: IndexError, code: "INDEX_READONLY", message: expect.stringContaining(indexPath),
    }));
    expect(candidate.stats.total_chunks).toBe(99);
    expect(e1TreeDigests(metaRoot)).toEqual(before);
  });

  it("retains duplicate committed, staged and working rows in stored order and queries by precedence", () => {
    const { im } = setup(mkTmp());
    const index = makeVersionIndex();
    const version = index.version_name;
    const id = "[PRD]-alpha";
    im.saveVersionIndex(index);
    const rows = im.allVersionRecords(version, id);
    expect(rows.map(({ heading, state, commit_id }) => [heading, state, commit_id])).toEqual([
      ["Alpha 需求 v1", "working", null], ["Alpha 需求 v2", "staged", null],
      ["Alpha 需求 v3", "committed", "c2"], ["Alpha 需求 v4", "committed", "c10"],
    ]);
    expect(im.queryVersion(version, "[FSD]-gamma")).toEqual(index.chunks[4]);
    expect(im.queryVersion(version, "[TDD]-ghost")).toBeNull();
    expect(im.allVersionRecords(version, "[PRD]-beta")).toEqual([]);

    const [working, staged, c2, c10] = rows as [VersionChunkEntry, VersionChunkEntry, VersionChunkEntry, VersionChunkEntry];
    const latestWorking = { ...working, heading: "Latest working entry" };
    const latestStaged = { ...staged, heading: "Latest staged entry" };
    const ordered = [c10, c2, staged, working, latestStaged, latestWorking];
    im.saveVersionIndex({ ...index, chunks: ordered });
    expect(im.allVersionRecords(version, id)).toEqual(ordered);
    expect(im.queryVersion(version, id)).toEqual(c10);
    im.saveVersionIndex({ ...index, chunks: [staged, working, latestStaged, latestWorking] });
    expect(im.queryVersion(version, id)).toEqual(latestStaged);
    im.saveVersionIndex({ ...index, chunks: [working, latestWorking] });
    expect(im.queryVersion(version, id)).toEqual(latestWorking);
  });

  it("lists legacy versions in numerical order and handles empty and absent version directories", () => {
    const { im, metaRoot } = setup(mkTmp());
    const versions = path.join(metaRoot, "versions");
    expect(im.listVersions()).toEqual([]);
    fs.rmdirSync(versions);
    expect(im.listVersions()).toEqual([]);
    fs.mkdirSync(versions);
    for (const name of ["v2.10.yaml", "v1.0.yaml", "v2.9.yaml", "v10.1.yaml", "notes.txt", "other.yaml"]) {
      fs.writeFileSync(path.join(versions, name), "version: x\n");
    }
    expect(im.listVersions()).toEqual(["v1.0", "v2.9", "v2.10", "v10.1"]);
  });

  it("returns an empty missing baseline and reports an absent version through every legacy read", () => {
    const { im } = setup(mkTmp());
    const id = "[PRD]-alpha";
    expect(im.loadBaseline()).toEqual({ version: 1, scope: "global", updated: null, chunks: [] });
    expect(im.queryBaseline(id)).toBeNull();
    for (const read of [
      () => im.loadVersionIndex("v0.0"),
      () => im.queryVersion("v0.0", id),
      () => im.allVersionRecords("v0.0", id),
    ]) {
      expect(read).toThrow(expect.objectContaining({ constructor: VersionIndexError, code: "VERSION_NOT_FOUND" }));
    }
  });

  it("rejects malformed baseline YAML and invalid version index schemas through legacy reads and writes", () => {
    const { im, docsRoot, metaRoot } = setup(mkTmp());
    writeDocs(docsRoot);
    const baselinePath = path.join(metaRoot, "chunks-index.yaml");
    const versionPath = path.join(metaRoot, "chunks-index-v1.0.yaml");
    const damagedVersionPath = path.join(metaRoot, "chunks-index-v2.0.yaml");
    fs.writeFileSync(baselinePath, "ok: 1\nbad: [unclosed\n");
    fs.writeFileSync(versionPath, "version: v1.0\nrecords: not-a-list\n");
    fs.writeFileSync(damagedVersionPath, "status: [unclosed\n");
    const before = e1TreeDigests(path.dirname(metaRoot));

    const brokenBaseline = expect.objectContaining({ constructor: IndexError, code: "INDEX_UNREADABLE",
      message: expect.stringContaining(baselinePath) });
    expect(() => im.loadBaseline()).toThrow(brokenBaseline);
    expect(() => im.queryBaseline("[PRD]-alpha")).toThrow(brokenBaseline);
    expect(() => im.rebuildBaseline()).toThrow(brokenBaseline);
    const brokenVersion = expect.objectContaining({ constructor: IndexError, code: "INDEX_UNREADABLE",
      message: expect.stringContaining(versionPath) });
    expect(() => im.loadVersionIndex("v1.0")).toThrow(brokenVersion);
    const candidate = { ...makeVersionIndex(), version_name: "v1.0" };
    expect(() => im.saveVersionIndex(candidate)).toThrow(brokenVersion);
    expect(candidate.stats.total_chunks).toBe(99);
    expect(() => im.saveVersionIndex({ ...makeVersionIndex(), version_name: "v2.0" })).toThrow(
      expect.objectContaining({ constructor: IndexError, code: "INDEX_UNREADABLE", message: expect.stringContaining(damagedVersionPath) }),
    );
    expect(e1TreeDigests(path.dirname(metaRoot))).toEqual(before);
  });
});
