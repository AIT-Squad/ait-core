// [TDD]-model_queries:TEST

import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Chunk } from "../src/doc-model/chunk-parser.js";
import {
  encodeIndexedGraph,
  encodeIndexedIndex,
  hashIndexedRevisions,
  hashSnapshot,
  projectIndexedDeltaBase,
} from "../src/doc-model/schemas.js";
import type { IndexedView, IndexedViewInput, Specs } from "../src/doc-model/schemas.js";
import type * as Protocol from "../src/protocol/types.js";
import {
  queryRelations,
  readIndexedTestScope,
  readTestScope,
  resolveArtifact,
} from "../src/specgraph/model-queries.js";
import { queryRelations as legacyQueryRelations, readTestScope as legacyReadTestScope, resolveArtifact as legacyResolveArtifact } from "../src/specgraph/model.js";
import { makeCompleteSnapshot } from "./fixtures/model-snapshot.js";

const ZERO_SHA256 = "0".repeat(64);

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

function expectFailure<T>(result: Protocol.Result<T>, label: string): Protocol.Failure {
  if (result.ok) {
    throw new Error(`${label}: 期望失败，实际成功 ${JSON.stringify(result.data)}`);
  }
  return result;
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

function rehashSnapshot(snapshot: Specs.Snapshot): Specs.Snapshot {
  const { revision: _revision, ...withoutRevision } = snapshot;
  return {
    ...snapshot,
    revision: expectOk(hashSnapshot(withoutRevision), "hashSnapshot fixture"),
  };
}

function fileInputs(snapshot: Specs.Snapshot, file: Protocol.SpecFile): FixtureChunkInput[] {
  const document = snapshot.documents.find((candidate) => candidate.file === file);
  if (document === undefined) throw new Error(`fixture document missing: ${file}`);
  return document.chunks.map((range) => {
    const chunk = snapshot.chunks.find((candidate) => candidate.id === range.id);
    if (chunk === undefined) throw new Error(`fixture chunk missing: ${range.id}`);
    return {
      id: chunk.id,
      layer: chunk.layer,
      role: chunk.role,
      containingChunk: chunk.containingChunk,
      title: chunk.title,
      summary: chunk.summary,
      raw: chunk.content,
    };
  });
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

describe("unit_spec_model | 查询、制品与 TEST 范围", () => {
  it("queryRelations 三方向/关系过滤、默认全部与空 rels 的语义精确", () => {
    const snapshot = makeCompleteSnapshot();
    const target = "[FSD]-product:model";
    const both = expectOk(queryRelations({ snapshot, target }), "query both");
    expect(both.found).toBe(true);
    expect(both.edges).toEqual([
      { src: "[FSD]-product:model", dst: "[FSD]-product-model", rel: "decomposes" },
      { src: "[FSD]-product:model", dst: "[FSD]-product:storage", rel: "depends_on" },
    ]);
    expect(expectOk(queryRelations({ snapshot, target, direction: "out", rels: ["depends_on"] }), "query filtered").edges)
      .toEqual([{ src: target, dst: "[FSD]-product:storage", rel: "depends_on" }]);
    expect(expectOk(queryRelations({ snapshot, target, rels: [] }), "query empty rels")).toEqual({
      found: true,
      edges: [],
    });
    expect(expectOk(queryRelations({ snapshot, target: "[FSD]-ghost" }), "query ghost")).toEqual({
      found: false,
      edges: [],
    });

    const storage = "[FSD]-product:storage";
    const incoming = { src: target, dst: storage, rel: "depends_on" };
    const outgoing = { src: storage, dst: "[FSD]-product-storage", rel: "decomposes" };
    const rels: Protocol.Relation[] = ["depends_on", "decomposes"];
    expect(expectOk(queryRelations({ snapshot, target: storage, direction: "in", rels }), "query incoming").edges)
      .toEqual([incoming]);
    expect(expectOk(queryRelations({ snapshot, target: storage, direction: "out", rels }), "query outgoing").edges)
      .toEqual([outgoing]);
    expect(expectOk(queryRelations({ snapshot, target: storage, direction: "both", rels }), "query both directions").edges)
      .toEqual([outgoing, incoming]);
    expect(queryRelations({ snapshot, target: storage, direction: "forward" as "in" })).toMatchObject({
      ok: false,
      code: "USAGE_ERROR",
      details: { issues: [expect.objectContaining({ field: "input.direction" })] },
    });
  });

  it("resolveArtifact 使用精确 TDD SpecFile、真实根 owner 与聚合 FSD", () => {
    const snapshot = makeCompleteSnapshot();
    expect(expectOk(resolveArtifact({ snapshot, tdd: "tdd/[TDD]-model.md" }), "resolve model"))
      .toEqual({
        tdd: "tdd/[TDD]-model.md",
        fsd: "fsd/[FSD]-product-model.md",
        owner: "[TDD]-model",
        target: "src/model.ts",
        revision: snapshot.revision,
      });
    expect(expectFailure(resolveArtifact({ snapshot, tdd: "[TDD]-model" }), "non-file tdd"))
      .toMatchObject({ code: "USAGE_ERROR", details: { issues: [expect.objectContaining({ field: "input.tdd" })] } });
  });

  it("readTestScope 先精确 chunk 后精确文件，只返回本文件主 TEST 且保留 child/unit 字段", () => {
    const snapshot = makeCompleteSnapshot();
    const byChunk = expectOk(readTestScope({ snapshot, target: "[FSD]-product:model" }), "scope by chunk");
    const byFile = expectOk(readTestScope({ snapshot, target: "fsd/[FSD]-product.md" }), "scope by file");
    expect(byChunk).toEqual(byFile);
    expect(byChunk.targets).toEqual([{
      id: "[FSD]-product:TEST",
      kind: "module",
      ownerFile: "fsd/[FSD]-product.md",
      subjectChunks: ["[FSD]-product:model", "[FSD]-product:storage"],
      testTdds: ["tdd/[TDD]-product_module_tests.md"],
      childTests: ["[FSD]-product-model:TEST", "[FSD]-product-storage:TEST"],
      unitTargets: [],
      requiredRuns: [{
        id: "module_product",
        testTdd: "tdd/[TDD]-product_module_tests.md",
        scenario: "[TDD]-product_module_tests:TEST",
      }],
    }]);
    expect(byChunk.pending).toEqual([]);
  });

  it("缺 coverage 返回 SPEC_PENDING；幽灵 coverage 返回 SPEC_INVALID", () => {
    const snapshot = makeCompleteSnapshot();
    const pendingSnapshot = rehashSnapshot({
      ...cloneFixture(snapshot),
      testCoverage: snapshot.testCoverage.filter((coverage) => coverage.test !== "[FSD]-product-model:TEST"),
    });
    const pending = expectOk(readTestScope({
      snapshot: pendingSnapshot,
      target: "fsd/[FSD]-product-model.md",
    }), "pending scope");
    expect(pending.targets).toEqual([]);
    expect(pending.pending.map((issue) => issue.code)).toEqual(["SPEC_PENDING"]);

    const ghost = cloneFixture(snapshot);
    ghost.testCoverage[0]!.subjects.push("[FSD]-ghost");
    const failure = expectFailure(readTestScope({
      snapshot: rehashSnapshot(ghost),
      target: "fsd/[FSD]-product.md",
    }), "ghost coverage");
    expect(failure.code).toBe("SPEC_INVALID");
  });

  it("49 节点深链/共享 DAG 查询只返回单跳边，不枚举组合路径", () => {
    const base = makeCompleteSnapshot();
    const file = "fsd/[FSD]-product.md";
    const extras: FixtureChunkInput[] = Array.from({ length: 49 }, (_, index) => {
      const suffix = `node_${String(index).padStart(2, "0")}`;
      return {
        id: `[FSD]-product:${suffix}`,
        layer: "fsd" as const,
        role: "responsibility" as const,
        containingChunk: "[FSD]-product",
        title: suffix,
        raw: [
          `<!-- @id:[FSD]-product:${suffix} -->`,
          `## ${suffix}`,
          "### 对外接口",
          `export interface Api_${suffix} { value: string }`,
          "",
        ].join("\n"),
      };
    });
    let snapshot = rebuildFile(base, file, [...fileInputs(base, file), ...extras]);
    const edges: Specs.Edge[] = [];
    for (let index = 0; index < 48; index += 1) {
      edges.push({
        src: `[FSD]-product:node_${String(index).padStart(2, "0")}`,
        dst: `[FSD]-product:node_${String(index + 1).padStart(2, "0")}`,
        rel: "depends_on",
      });
      if (index % 2 === 0 && index + 2 < 49) {
        edges.push({
          src: `[FSD]-product:node_${String(index).padStart(2, "0")}`,
          dst: `[FSD]-product:node_${String(index + 2).padStart(2, "0")}`,
          rel: "depends_on",
        });
      }
    }
    snapshot = rehashSnapshot({ ...snapshot, edges: [...snapshot.edges, ...edges] });
    const result = expectOk(queryRelations({
      snapshot,
      target: "[FSD]-product:node_24",
      direction: "both",
      rels: ["depends_on"],
    }), "bounded graph query");
    expect(result.found).toBe(true);
    expect(result.edges.length).toBeLessThanOrEqual(4);
    expect(result.edges.every((edge) => edge.src.endsWith("node_24") || edge.dst.endsWith("node_24"))).toBe(true);
  });
});

const MODEL_TDD = "tdd/[TDD]-model.md";

const MODEL_ROOT = "[TDD]-model";

const MODEL_TEST = "[TDD]-model:TEST";

const MODEL_MODULE_TEST = "[FSD]-product-model:TEST";

const MODEL_SOURCE = "src/model.ts";

const MODEL_UNIT_FILE = "tests/model-unit.test.ts";

const OLD_MODEL_TEST_TDD = "tdd/[TDD]-model_module_tests.md";

function targetDeclarationFixture(target: string): string {
  return ["", "```yaml", `target_file: "${target}"`, "```", "", ""].join("\n");
}

function makeDirectGraphSnapshot(legacy = makeCompleteSnapshot()): Specs.Snapshot {
  const oldTestFiles = new Set([
    "tdd/[TDD]-product_module_tests.md", OLD_MODEL_TEST_TDD, "tdd/[TDD]-storage_module_tests.md",
  ]);
  const artifacts: Specs.ArtifactBinding[] = [
    { owner: MODEL_ROOT, target: MODEL_SOURCE },
    { owner: MODEL_TEST, target: MODEL_UNIT_FILE },
    { owner: "[TDD]-storage", target: "src/storage.ts" },
    { owner: "[TDD]-storage:TEST", target: "tests/storage-unit.test.ts" },
    { owner: "[FSD]-product:TEST", target: "tests/product.test.ts" },
    { owner: MODEL_MODULE_TEST, target: "tests/model.test.ts" },
    { owner: "[FSD]-product-storage:TEST", target: "tests/storage.test.ts" },
  ];
  const targets = new Map(artifacts.map(({ owner, target }) => [owner, target]));
  const files = legacy.documents.filter(({ file }) => !oldTestFiles.has(file)).map(({ file, version }) =>
    makeDocumentFixture(file, version, fileInputs(legacy, file).map((part) => {
      const target = targets.get(part.id);
      return target === undefined ? part : {
        ...part, raw: part.raw.replace(`<!-- @id:${part.id} -->\n`, (marker) => marker + targetDeclarationFixture(target)),
      };
    })));
  const chunks = files.flatMap((file) => file.chunks);
  const testIds = new Set(chunks.filter(({ role }) => role === "test").map(({ id }) => id));
  return rehashSnapshot({
    ...legacy, graphSchema: "ait-specgraph/2", chunks, artifacts,
    documents: files.map(({ document }) => document),
    edges: legacy.edges.filter(({ src }) => !testIds.has(src)),
    testCoverage: legacy.testCoverage.filter(({ test }) => testIds.has(test)).map((coverage) => ({
      ...coverage, testTdds: [],
      requiredRuns: coverage.requiredRuns.map(({ id }) => ({ id, scenario: coverage.kind === "module" ? coverage.test : null })),
    })),
  });
}

describe("querying direct TEST ownership", () => {
  it("keeps the previous model entry point delegated to the same query implementation", () => {
    expect(legacyQueryRelations).toBe(queryRelations);
    expect(legacyResolveArtifact).toBe(resolveArtifact);
    expect(legacyReadTestScope).toBe(readTestScope);
  });

  it("resolves implementation, unit TEST, and module TEST through their distinct owner identities", () => {
    const snapshot = makeDirectGraphSnapshot();
    const before = cloneFixture(snapshot);
    const fsd = "fsd/[FSD]-product-model.md";
    const shared = { fsd, revision: snapshot.revision };
    expect(expectOk(resolveArtifact({ snapshot, tdd: MODEL_TDD }), "exact ordinary file")).toEqual({
      ...shared, tdd: MODEL_TDD, owner: MODEL_ROOT, target: MODEL_SOURCE,
    });
    expect(expectOk(resolveArtifact({ snapshot, owner: MODEL_ROOT }), "ordinary owner")).toEqual({
      ...shared, tdd: MODEL_TDD, owner: MODEL_ROOT, target: MODEL_SOURCE, ownerFile: MODEL_TDD, ownerKind: "tdd-root",
    });
    expect(expectOk(resolveArtifact({ snapshot, owner: MODEL_TEST }), "unit owner")).toEqual({
      ...shared, owner: MODEL_TEST, target: MODEL_UNIT_FILE, ownerFile: MODEL_TDD, ownerKind: "tdd-test",
    });
    expect(expectOk(resolveArtifact({ snapshot, owner: MODEL_MODULE_TEST }), "module owner")).toEqual({
      ...shared, owner: MODEL_MODULE_TEST, target: "tests/model.test.ts", ownerFile: fsd, ownerKind: "fsd-test",
    });
    for (const target of [MODEL_TEST, MODEL_MODULE_TEST]) {
      expect(queryRelations({ snapshot, target })).toEqual({ ok: true, data: { found: true, edges: [] } });
    }
    const module = expectOk(readTestScope({ snapshot, target: MODEL_MODULE_TEST }), "module coverage");
    expect(module).toMatchObject({ pending: [], targets: [{ id: MODEL_MODULE_TEST, kind: "module", ownerFile: fsd,
      targetFile: "tests/model.test.ts", subjectChunks: ["[FSD]-product-model:worker"], testTdds: [],
      childTests: [], unitTargets: [MODEL_TEST], requiredRuns: [{ id: "module_model", scenario: MODEL_MODULE_TEST }],
    }] });
    const unit = expectOk(readTestScope({ snapshot, target: "[TDD]-model:legacy_helper" }), "unit coverage through file membership");
    expect(unit).toEqual(expectOk(readTestScope({ snapshot, target: MODEL_TDD }), "unit through exact TDD file"));
    expect(unit).toMatchObject({ pending: [], targets: [{ id: MODEL_TEST, ownerFile: MODEL_TDD,
      targetFile: MODEL_UNIT_FILE, kind: "unit", subjectChunks: [MODEL_ROOT], testTdds: [] }] });
    expect(snapshot).toEqual(before);
  });

  it("distinguishes unknown owners, ghost coverage, and a duplicate direct artifact location", () => {
    const snapshot = makeDirectGraphSnapshot();
    const missing = "[TDD]-missing:TEST";
    expect(queryRelations({ snapshot, target: missing })).toEqual({ ok: true, data: { found: false, edges: [] } });
    expect(resolveArtifact({ snapshot, owner: missing })).toMatchObject({ ok: false, code: "SOURCE_MISSING" });
    expect(readTestScope({ snapshot, target: missing })).toMatchObject({ ok: false, code: "SOURCE_MISSING" });
    expect(resolveArtifact({ snapshot, owner: MODEL_ROOT, tdd: MODEL_TDD })).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    const coverage = snapshot.testCoverage.find(({ test }) => test === MODEL_TEST)!;
    const ghostCoverage = { ...coverage, subjects: [...coverage.subjects, missing] };
    const ghost = rehashSnapshot({ ...snapshot, testCoverage: snapshot.testCoverage.map((item) => item === coverage ? ghostCoverage : item) });
    expect(readTestScope({ snapshot: ghost, target: MODEL_TEST })).toMatchObject({ ok: false, code: "SPEC_INVALID",
      details: { issues: expect.arrayContaining([expect.objectContaining({ chunk: missing })]) } });
    const conflict = { ...cloneFixture(snapshot), artifacts: [...snapshot.artifacts,
      { owner: MODEL_TEST, target: MODEL_SOURCE }], };
    expect(resolveArtifact({ snapshot: conflict, owner: MODEL_ROOT })).toMatchObject({ ok: false, code: "TARGET_NOT_UNIQUE" });
  });
});

function makeIndexedTestScopeView(snapshot: Specs.Snapshot): IndexedView {
  const { index, graph } = expectOk(projectIndexedDeltaBase(snapshot), "project fixture index and graph");
  const { project, version, profile } = snapshot;
  if (version.kind !== "version") throw new Error("Expected a work version in the TEST scope fixture");
  const indexBytes = expectOk(encodeIndexedIndex(index), "encode fixture index");
  const graphBytes = expectOk(encodeIndexedGraph(graph), "encode fixture graph");
  const input: IndexedViewInput = {
    project,
    version,
    index,
    graph,
    documents: [],
    scope: { files: [], ids: [] },
    projection: "indexed/1",
    physical: [
      {
        path: "project-docs/.meta/chunks-index-" + version.id + ".yaml",
        before: { state: "loaded", sha256: rawSha256(indexBytes) },
      },
      {
        path: "project-docs/.meta/specgraph-" + version.id + ".yaml",
        before: { state: "loaded", sha256: rawSha256(graphBytes) },
      },
      { path: "project-docs/.meta/spec-history/" + version.id + ".json", before: { state: "absent" } },
      { path: "project-docs/.meta/spec-retiring/" + version.id + ".json", before: { state: "absent" } },
      { path: "project-docs/.meta/profile.json", before: { state: "absent" } },
    ],
    origins: [],
    history: null,
    profileState: { persisted: profile, view: profile, sourceFingerprint: ZERO_SHA256, transition: null },
    policy: {
      profile,
      strictCore: true,
      fingerprint: ZERO_SHA256,
      configuredPolicy: {
        generationReceipts: "block",
        targetFileExistence: "block",
        derivesResidue: "block",
        artifactScopes: [],
      },
    },
    business: { retiring: snapshot.retiring },
  };
  return { ...input, ...expectOk(hashIndexedRevisions(input), "verify fixture metadata and its revision") };
}

function readFullSnapshotTestScope(snapshot: Specs.Snapshot): Specs.TestScope {
  const files = snapshot.documents.map(({ file }) => file).filter((file) => !file.startsWith("prd/")).sort();
  const scopes = files.map((target) => expectOk(readTestScope({ snapshot, target }), target));
  return {
    revision: snapshot.revision,
    targets: scopes.flatMap(({ targets }) => targets).sort((left, right) => left.id.localeCompare(right.id)),
    pending: scopes.flatMap(({ pending }) => pending),
  };
}

const PRODUCT_FSD = "fsd/[FSD]-product.md";
const PRODUCT_TEST = "[FSD]-product:TEST";
const RUNTIME_RESPONSIBILITY = "[FSD]-product:runtime";
const RUNTIME_TDD = "tdd/[TDD]-runtime.md";
const RUNTIME_ROOT = "[TDD]-runtime";
const RUNTIME_TEST = "[TDD]-runtime:TEST";
const RUNTIME_FILE = "src/runtime.ts";
const RUNTIME_UNIT_FILE = "tests/runtime-unit.test.ts";

function makeMixedDirectGraphSnapshot(): Specs.Snapshot {
  const base = makeDirectGraphSnapshot();
  const snapshot = rebuildFile(base, PRODUCT_FSD, [...fileInputs(base, PRODUCT_FSD), {
    id: RUNTIME_RESPONSIBILITY,
    layer: "fsd",
    role: "responsibility",
    containingChunk: "[FSD]-product",
    title: "本模块运行逻辑",
    raw: `<!-- @id:${RUNTIME_RESPONSIBILITY} -->\n## 本模块运行逻辑\n\n### 对外接口\n\n`,
  }]);
  const runtime = makeDocumentFixture(RUNTIME_TDD, snapshot.version, [{
    id: RUNTIME_ROOT,
    layer: "tdd",
    role: "root",
    containingChunk: null,
    title: "运行逻辑文件设计",
    raw: `<!-- @id:${RUNTIME_ROOT} -->\n${targetDeclarationFixture(RUNTIME_FILE)}## 运行逻辑文件设计\n`,
  }, {
    id: RUNTIME_TEST,
    layer: "tdd",
    role: "test",
    containingChunk: RUNTIME_ROOT,
    title: "运行逻辑单测",
    raw: `<!-- @id:${RUNTIME_TEST} -->\n${targetDeclarationFixture(RUNTIME_UNIT_FILE)}## 运行逻辑单测\n`,
  }]);
  const moduleCoverage = snapshot.testCoverage.find(({ test }) => test === PRODUCT_TEST)!;
  moduleCoverage.subjects.push(RUNTIME_RESPONSIBILITY);
  moduleCoverage.unitTargets.push(RUNTIME_TEST);
  return rehashSnapshot({
    ...snapshot,
    projection: "indexed/1",
    chunks: [...snapshot.chunks, ...runtime.chunks],
    documents: [...snapshot.documents, runtime.document],
    edges: [...snapshot.edges, { src: RUNTIME_RESPONSIBILITY, dst: RUNTIME_ROOT, rel: "details" }],
    artifacts: [...snapshot.artifacts, { owner: RUNTIME_ROOT, target: RUNTIME_FILE },
      { owner: RUNTIME_TEST, target: RUNTIME_UNIT_FILE }],
    testCoverage: [...snapshot.testCoverage, {
      test: RUNTIME_TEST, kind: "unit", subjects: [RUNTIME_ROOT], testTdds: [], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "unit_runtime", scenario: null }],
    }],
  });
}

describe("直接 TEST 图按同一模块内的具体职责定位制品", () => {
  it("分别保留兄弟职责的分解与细化、文件属主和两类直属前置", () => {
    const snapshot = makeMixedDirectGraphSnapshot();
    const branch = "[FSD]-product:model";
    const rels: Protocol.Relation[] = ["decomposes", "details"];
    expect(queryRelations({ snapshot, target: branch, direction: "out", rels })).toEqual({
      ok: true, data: { found: true, edges: [{ src: branch, dst: "[FSD]-product-model", rel: "decomposes" }] },
    });
    expect(queryRelations({ snapshot, target: RUNTIME_RESPONSIBILITY, direction: "out", rels })).toEqual({
      ok: true, data: { found: true, edges: [{ src: RUNTIME_RESPONSIBILITY, dst: RUNTIME_ROOT, rel: "details" }] },
    });
    const shared = { ownerFile: RUNTIME_TDD, fsd: PRODUCT_FSD, revision: snapshot.revision };
    expect(expectOk(resolveArtifact({ snapshot, owner: RUNTIME_ROOT }), "普通制品")).toEqual({
      ...shared, tdd: RUNTIME_TDD, owner: RUNTIME_ROOT, ownerKind: "tdd-root", target: RUNTIME_FILE,
    });
    expect(expectOk(resolveArtifact({ snapshot, owner: RUNTIME_TEST }), "单测制品")).toEqual({
      ...shared, owner: RUNTIME_TEST, ownerKind: "tdd-test", target: RUNTIME_UNIT_FILE,
    });

    const moduleScope = expectOk(readTestScope({ snapshot, target: PRODUCT_TEST }), "模块前置");
    expect(moduleScope).toMatchObject({ pending: [], targets: [{
      id: PRODUCT_TEST, childTests: [MODEL_MODULE_TEST, "[FSD]-product-storage:TEST"], unitTargets: [RUNTIME_TEST],
    }] });
    const indexScope = expectOk(readIndexedTestScope(makeIndexedTestScopeView(snapshot)), "整版索引 TEST 范围");
    expect(indexScope).toEqual(readFullSnapshotTestScope(snapshot));
    expect(indexScope.targets.find(({ id }) => id === RUNTIME_TEST)).toMatchObject({
      ownerFile: RUNTIME_TDD, targetFile: RUNTIME_UNIT_FILE, subjectChunks: [RUNTIME_ROOT],
      requiredRuns: [{ id: "unit_runtime", scenario: null }],
    });
  });

  it("拒绝同一具体职责同时分解与细化并定位该职责", () => {
    const valid = makeMixedDirectGraphSnapshot();
    const branch = "[FSD]-product:model";
    const edges = valid.edges.map((edge) => edge.dst === RUNTIME_ROOT ? { ...edge, src: branch } : edge);
    const snapshot = rehashSnapshot({ ...valid, edges });
    const view = makeIndexedTestScopeView(valid);
    view.graph.edges = edges;
    const failure = {
      ok: false,
      code: "SPEC_INVALID",
      details: { issues: [expect.objectContaining({ file: PRODUCT_FSD, chunk: branch, field: "changes.graph" })] },
    };
    expect(queryRelations({ snapshot, target: branch })).toMatchObject(failure);
    expect(resolveArtifact({ snapshot, owner: RUNTIME_ROOT })).toMatchObject(failure);
    expect(resolveArtifact({ snapshot, owner: RUNTIME_TEST })).toMatchObject(failure);
    expect(readTestScope({ snapshot, target: RUNTIME_TEST })).toMatchObject(failure);
    expect(readIndexedTestScope(view)).toMatchObject(failure);
  });

  it("继续拒绝普通 TDD 根的第二条 details 父边", () => {
    const valid = makeMixedDirectGraphSnapshot();
    const edges: Specs.Edge[] = [...valid.edges, { src: "[FSD]-product-model:worker", dst: RUNTIME_ROOT, rel: "details" }];
    const snapshot = rehashSnapshot({ ...valid, edges });
    const view = makeIndexedTestScopeView(valid);
    view.graph.edges = edges;
    expect(resolveArtifact({ snapshot, owner: RUNTIME_ROOT })).toMatchObject({
      ok: false, code: "TARGET_NOT_UNIQUE",
      details: { issues: [expect.objectContaining({ file: RUNTIME_TDD, chunk: RUNTIME_ROOT })] },
    });
    expect(readIndexedTestScope(view)).toMatchObject({
      ok: false, code: "SPEC_INVALID",
      details: { issues: [expect.objectContaining({ file: RUNTIME_TDD, chunk: RUNTIME_ROOT, field: "changes.graph" })] },
    });
  });

  it("旧图继续聚合同一 FSD 通往 TDD 文件的细化并读取旧测试 TDD", () => {
    const legacy = makeCompleteSnapshot();
    const snapshot = rehashSnapshot({ ...legacy, edges: [...legacy.edges, {
      src: "[FSD]-product-model:worker", dst: "[TDD]-model:legacy_helper", rel: "details",
    }] });
    expect(expectOk(resolveArtifact({ snapshot, tdd: MODEL_TDD }), "旧图普通制品")).toEqual({
      tdd: MODEL_TDD, fsd: "fsd/[FSD]-product-model.md", owner: MODEL_ROOT, target: MODEL_SOURCE,
      revision: snapshot.revision,
    });
    expect(expectOk(readTestScope({ snapshot, target: MODEL_TEST }), "旧图单测范围")).toStrictEqual({
      revision: snapshot.revision,
      pending: [],
      targets: [{
        id: MODEL_TEST,
        kind: "unit",
        ownerFile: MODEL_TDD,
        subjectChunks: [MODEL_ROOT],
        testTdds: [OLD_MODEL_TEST_TDD],
        childTests: [],
        unitTargets: [],
        requiredRuns: [{ id: "unit_model", testTdd: OLD_MODEL_TEST_TDD, scenario: null }],
      }],
    });
  });
});

describe("unit_spec_model | 整版索引 TEST 范围", () => {
  it("从无正文的索引视图取得与同版完整快照一致的修订、目标、运行项和前置", () => {
    const direct = makeDirectGraphSnapshot();
    const modelCoverage = direct.testCoverage.find(({ test }) => test === MODEL_MODULE_TEST)!;
    const extraRun = { id: "module_model_failure", scenario: "[FSD]-product-model:worker" };
    modelCoverage.requiredRuns.unshift(extraRun);
    const snapshot = rehashSnapshot({ ...direct, projection: "indexed/1" });
    const view = makeIndexedTestScopeView(snapshot);
    const before = cloneFixture(view);
    const scope = expectOk(readIndexedTestScope(view), "read whole TEST scope from metadata");

    expect(view.documents).toEqual([]);
    expect(view.index.documents).toHaveLength(snapshot.documents.length);
    expect(scope).toEqual(readFullSnapshotTestScope(snapshot));
    expect(scope.pending).toEqual([]);
    expect(scope.targets.map(({ id, targetFile }) => ({ id, targetFile }))).toEqual([
      { id: "[FSD]-product:TEST", targetFile: "tests/product.test.ts" },
      { id: MODEL_MODULE_TEST, targetFile: "tests/model.test.ts" },
      { id: "[FSD]-product-storage:TEST", targetFile: "tests/storage.test.ts" },
      { id: MODEL_TEST, targetFile: MODEL_UNIT_FILE },
      { id: "[TDD]-storage:TEST", targetFile: "tests/storage-unit.test.ts" },
    ].sort((left, right) => left.id.localeCompare(right.id)));
    expect(scope.targets.find(({ id }) => id === "[FSD]-product:TEST")).toMatchObject({
      kind: "module",
      childTests: [MODEL_MODULE_TEST, "[FSD]-product-storage:TEST"],
      unitTargets: [],
      requiredRuns: [{ id: "module_product", scenario: "[FSD]-product:TEST" }],
    });
    const moduleTarget = scope.targets.find(({ id }) => id === MODEL_MODULE_TEST);
    expect(moduleTarget).toMatchObject({ kind: "module", childTests: [], unitTargets: [MODEL_TEST] });
    expect(moduleTarget?.requiredRuns).toStrictEqual([{ id: "module_model", scenario: MODEL_MODULE_TEST }, extraRun]);
    expect(scope.targets.find(({ id }) => id === MODEL_TEST)).toMatchObject({
      kind: "unit",
      ownerFile: MODEL_TDD,
      subjectChunks: [MODEL_ROOT],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{ id: "unit_model", scenario: null }],
    });
    expect(view).toEqual(before);
  });

  it("从索引保留同一 TEST 文件内两项的执行选择和唯一属主，规格正文读取为零", () => {
    const direct = makeDirectGraphSnapshot();
    const ownerFile = "fsd/[FSD]-product-model.md";
    const targetFile = "tests/model.test.ts";
    const runs: Specs.TestCoverage["requiredRuns"] = [{
      id: "module_model",
      scenario: MODEL_MODULE_TEST,
      execution: { select: "file" },
    }, {
      id: "module_model_failure",
      scenario: "[FSD]-product-model:worker",
      execution: {
        select: { group: "model_failure_cases" },
        after: [{ test: MODEL_TEST, run: "unit_model" }],
        prepare: ["build"],
      },
    }];
    const testCoverage = direct.testCoverage.map((coverage): Specs.TestCoverage => ({
      ...coverage,
      requiredRuns: coverage.test === MODEL_MODULE_TEST
        ? cloneFixture(runs).reverse()
        : coverage.requiredRuns.map((run) => ({ ...run, execution: { select: "file" } })),
    }));
    const snapshot = rehashSnapshot({ ...direct, projection: "indexed/1", testCoverage });
    const view = makeIndexedTestScopeView(snapshot);
    expect(view.documents).toEqual([]);

    const readers = [
      vi.spyOn(fs, "readFileSync"), vi.spyOn(fs.promises, "readFile"),
      vi.spyOn(fs, "openSync"), vi.spyOn(fs.promises, "open"),
    ];
    syncBuiltinESMExports();
    let scope: Specs.TestScope;
    try {
      scope = expectOk(readIndexedTestScope(view), "索引运行项");
      for (const reader of readers) expect(reader).not.toHaveBeenCalled();
    } finally {
      readers.forEach((reader) => reader.mockRestore());
      syncBuiltinESMExports();
    }

    expect(scope).toEqual(readFullSnapshotTestScope(snapshot));
    expect(scope.pending).toEqual([]);
    expect(scope.targets.filter((target) => target.id === MODEL_MODULE_TEST || target.targetFile === targetFile))
      .toStrictEqual([{
        id: MODEL_MODULE_TEST,
        kind: "module",
        ownerFile,
        targetFile,
        subjectChunks: ["[FSD]-product-model:worker"],
        testTdds: [],
        childTests: [],
        unitTargets: [MODEL_TEST],
        requiredRuns: runs,
      }]);
  });

  it("缺覆盖和缺测试文件各自保留 SPEC_PENDING 与归属定位", () => {
    const direct = makeDirectGraphSnapshot();
    const snapshot = rehashSnapshot({
      ...direct,
      projection: "indexed/1",
      artifacts: direct.artifacts.filter(({ owner }) => owner !== MODEL_TEST),
      testCoverage: direct.testCoverage.filter(({ test }) => test !== MODEL_MODULE_TEST),
    });
    const scope = expectOk(readIndexedTestScope(makeIndexedTestScopeView(snapshot)), "read pending TEST scope");

    expect(scope).toEqual(readFullSnapshotTestScope(snapshot));
    expect(scope.pending).toEqual([
      expect.objectContaining({ code: "SPEC_PENDING", severity: "warning", file: "fsd/[FSD]-product-model.md", chunk: MODEL_MODULE_TEST }),
      expect.objectContaining({ code: "SPEC_PENDING", severity: "warning", file: MODEL_TDD, chunk: MODEL_TEST }),
    ]);
    expect(scope.targets.find(({ id }) => id === MODEL_MODULE_TEST)).toBeUndefined();
    const unbound = scope.targets.find(({ id }) => id === MODEL_TEST);
    expect(unbound).toMatchObject({ id: MODEL_TEST });
    expect(unbound).not.toHaveProperty("targetFile");
  });

  it.each([
    { reason: "同一属主绑定两个文件", target: "tests/another-unit.test.ts" },
    { reason: "两个属主绑定同一文件", target: MODEL_SOURCE },
  ])("拒绝$reason", ({ target }) => {
    const view = makeIndexedTestScopeView(makeDirectGraphSnapshot());
    view.graph.artifacts.push({ owner: MODEL_TEST, target });
    expect(readIndexedTestScope(view)).toMatchObject({
      ok: false,
      code: "TARGET_NOT_UNIQUE",
      details: { issues: [expect.objectContaining({ chunk: MODEL_TEST, file: MODEL_TDD, field: "changes.graph.artifactBindings" })] },
    });
  });

  it("拒绝指向不存在场景的显式运行项", () => {
    const view = makeIndexedTestScopeView(makeDirectGraphSnapshot());
    const coverage = view.graph.testCoverage.find(({ test }) => test === MODEL_MODULE_TEST)!;
    const missing = "[FSD]-product-model:missing";
    coverage.requiredRuns.push({ id: "module_missing", scenario: missing });
    expect(readIndexedTestScope(view)).toMatchObject({
      ok: false,
      code: "SPEC_INVALID",
      details: { issues: [expect.objectContaining({ chunk: missing, field: "snapshot.testCoverage" })] },
    });
  });

  it("拒绝方向反转的 details 边并定位到错误端点", () => {
    const view = makeIndexedTestScopeView(makeDirectGraphSnapshot());
    const details = view.graph.edges.find(({ rel, dst }) => rel === "details" && dst === MODEL_ROOT)!;
    view.graph.edges = view.graph.edges.map((edge) => edge === details ? { ...edge, src: edge.dst, dst: edge.src } : edge);
    expect(readIndexedTestScope(view)).toMatchObject({
      ok: false,
      code: "SPEC_INVALID",
      details: { issues: [expect.objectContaining({ file: "fsd/[FSD]-product-model.md", chunk: details.src, field: "changes.graph" })] },
    });
  });
});
