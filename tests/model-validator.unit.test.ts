// [TDD]-model_validator:TEST

import { createHash } from "node:crypto";
import {
  describe,
  expect,
  it,
} from "vitest";
import { readChunk } from "../src/doc-model/chunk-parser.js";
import {
  encodeIndexedGraph,
  encodeIndexedIndex,
  hashIndexedRevisions,
  hashSnapshot,
  projectIndexedDeltaBase,
} from "../src/doc-model/schemas.js";
import type { IndexedView, IndexedViewInput, Specs } from "../src/doc-model/schemas.js";
import { scanContentRelations, validateSpec } from "../src/new-model/validator.js";
import type * as Protocol from "../src/protocol/types.js";
import { proposeSpecChange } from "../src/specgraph/model.js";
import { makeCompleteSnapshot } from "./fixtures/model-snapshot.js";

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

function rehashSnapshot(snapshot: Specs.Snapshot): Specs.Snapshot {
  const { revision: _revision, ...withoutRevision } = snapshot;
  return {
    ...snapshot,
    revision: expectOk(hashSnapshot(withoutRevision), "hashSnapshot fixture"),
  };
}

function emptySnapshot(base: Specs.Snapshot): Specs.Snapshot {
  return rehashSnapshot({
    ...base,
    chunks: [], edges: [], documents: [], artifacts: [], testCoverage: [],
    interfaceExports: [], dependencyUses: [], retiring: [],
  });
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

function replaceChunkRaw(
  snapshot: Specs.Snapshot,
  id: Protocol.ChunkId,
  raw: string,
): Specs.Snapshot {
  const chunk = snapshot.chunks.find((candidate) => candidate.id === id);
  if (chunk === undefined) throw new Error(`fixture chunk missing: ${id}`);
  const inputs = fileInputs(snapshot, chunk.file).map((input) =>
    input.id === id ? { ...input, raw } : input);
  return rebuildFile(snapshot, chunk.file, inputs);
}

function expectValidationIssue(snapshot: Specs.Snapshot, code: string): Protocol.CheckReport {
  const result = expectOk(validateSpec({ snapshot, validation: validationFor(snapshot) }), `validate ${code}`);
  expect(result.passed).toBe(false);
  expect(result.issues.map((issue) => issue.code)).toContain(code);
  return result;
}

describe("unit_model_validator | 完整图与严格结构门禁", () => {
  it("递归模块、真实 TEST、唯一制品、接口依赖的完整正例 final 零 issue", () => {
    const snapshot = makeCompleteSnapshot();
    const report = expectOk(validateSpec({ snapshot, validation: validationFor(snapshot) }), "complete graph");
    expect(report.passed).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("旧图的严格 profile 在 fsd、tdd 和 final 继续要求唯一 PRD", () => {
    const empty = emptySnapshot(makeCompleteSnapshot());
    for (const stage of ["fsd", "tdd", "final"] as const) {
      const report = expectOk(validateSpec({
        snapshot: empty,
        validation: validationFor(empty, stage, stage !== "final", []),
      }), `empty ${stage}`);
      expect(report.passed, stage).toBe(false);
      expect(report.issues.map((issue) => issue.code), stage).toContain("PRD_NOT_UNIQUE");
    }
  });

  it("历史 profile 保留空图的分阶段判定，终审仍要求已建规格", () => {
    const empty = emptySnapshot({ ...makeCompleteSnapshot(), profile: "legacy-v019" });
    for (const stage of ["prd", "fsd", "tdd"] as const) {
      expect(validateCompleteAndIndexed(empty, validationFor(empty, stage, true, [])), stage)
        .toMatchObject({ passed: true, issues: [] });
    }
    expect(validateCompleteAndIndexed(empty, validationFor(empty, "final", true, [])))
      .toMatchObject({ passed: false, issues: [{ code: "SPEC_INVALID", severity: "block" }] });
  });

  it.each([
    {
      label: "幽灵端点",
      code: "MISSING_ENDPOINT",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges.push({ src: "[FSD]-product-model:worker", dst: "[TDD]-ghost", rel: "details" });
      },
    },
    {
      label: "第二根 FSD",
      code: "ROOT_FSD_NOT_UNIQUE",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges.push({ src: "[PRD]-product", dst: "[FSD]-product-model", rel: "derives" });
      },
    },
    {
      label: "TDD 跨 FSD 多父",
      code: "STRUCTURE_INVALID",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges.push({ src: "[FSD]-product:model", dst: "[TDD]-model", rel: "details" });
      },
    },
    {
      label: "制品路径撞车",
      code: "TARGET_NOT_UNIQUE",
      mutate(snapshot: Specs.Snapshot) {
        const binding = snapshot.artifacts.find((item) => item.owner === "[TDD]-storage")!;
        binding.target = "src/model.ts";
      },
    },
    {
      label: "结构断链孤儿",
      code: "ORPHAN_CHUNK",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges = snapshot.edges.filter((edge) => edge.rel !== "derives");
      },
    },
    {
      label: "跨层 depends_on",
      code: "DEPENDENCY_INVALID",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges.push({ src: "[FSD]-product:model", dst: "[TDD]-storage", rel: "depends_on" });
      },
    },
    {
      label: "依赖环",
      code: "DEPENDENCY_CYCLE",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges.push({ src: "[FSD]-product:storage", dst: "[FSD]-product:model", rel: "depends_on" });
        snapshot.dependencyUses.push({
          consumer: "[FSD]-product:storage", provider: "[FSD]-product:model", symbols: ["ModelApi"],
          boundaryConsumer: "[FSD]-product:storage", boundaryProvider: "[FSD]-product:model",
        });
      },
    },
    {
      label: "结构树成环",
      code: "SPEC_CYCLE",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges.push({
          src: "[FSD]-product-model:worker",
          dst: "[FSD]-product",
          rel: "decomposes",
        });
      },
    },
    {
      label: "非叶普通职责直接 details",
      code: "FSD_CHILD_MODE_INVALID",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges.push({ src: "[FSD]-product:model", dst: "[TDD]-model", rel: "details" });
      },
    },
  ])("$label 返回 $code 且不是 schema 假失败", ({ code, mutate }) => {
    const snapshot = cloneFixture(makeCompleteSnapshot());
    mutate(snapshot);
    expectValidationIssue(rehashSnapshot(snapshot), code);
  });

  it("非叶父 TEST 直接 details 测试 TDD 是明确正例，普通职责仍全部 decomposes", () => {
    const snapshot = makeCompleteSnapshot();
    const parentTestEdge = snapshot.edges.find((edge) => edge.src === "[FSD]-product:TEST");
    expect(parentTestEdge).toEqual({
      src: "[FSD]-product:TEST", dst: "[TDD]-product_module_tests", rel: "details",
    });
    const report = expectOk(validateSpec({ snapshot, validation: validationFor(snapshot) }), "non-leaf TEST exception");
    expect(report.passed).toBe(true);
  });

  it("新 profile 文件名与真实根不一致、依赖提供方空接口分别阻断", () => {
    const snapshot = makeCompleteSnapshot();
    const moved = rebuildFile(
      snapshot,
      "fsd/[FSD]-product.md",
      fileInputs(snapshot, "fsd/[FSD]-product.md"),
      "fsd/[FSD]-wrong.md",
    );
    expectValidationIssue(moved, "NAMING_INVALID");

    const emptyProvider = replaceChunkRaw(snapshot, "[FSD]-product:storage", [
      "<!-- @id:[FSD]-product:storage -->",
      "## Storage boundary",
      "### 对外接口",
      "",
    ].join("\n"));
    expectValidationIssue(emptyProvider, "INTERFACE_MISSING");
  });

  it.each(["derives", "decomposes", "details", "depends_on"])(
    "已存储新 profile 正文中的真实 YAML %s 关系声明阻断",
    (relation) => {
      const snapshot = makeCompleteSnapshot();
      const contaminated = replaceChunkRaw(snapshot, "[TDD]-storage", [
        "<!-- @id:[TDD]-storage -->",
        "## Storage file",
        "```yaml",
        `${relation}:`,
        "  - src: a",
        "    dst: b",
        "```",
        "",
      ].join("\n"));
      expectValidationIssue(contaminated, "MARKDOWN_CONTAINS_RELATION");
    },
  );

  it("真实 @ref/@extract 阻断，普通 prose、inline code 与非 YAML fenced 示例不误判", () => {
    for (const marker of ["ref", "extract"] as const) {
      const snapshot = makeCompleteSnapshot();
      const contaminated = replaceChunkRaw(snapshot, "[TDD]-storage", [
        "<!-- @id:[TDD]-storage -->",
        "## Storage file",
        `<!-- @${marker}:fsd/[FSD]-product#[FSD]-product:storage -->`,
        "",
      ].join("\n"));
      expectValidationIssue(contaminated, "MARKDOWN_CONTAINS_RELATION");
    }
    const harmless = [
      "<!-- @id:[TDD]-storage -->",
      "## Storage file",
      "正文讨论 depends_on 这个词，但没有关系实例。",
      "`<!-- @ref:example -->`",
      "```text",
      "derives:",
      "  - src: example",
      "```",
      "",
    ].join("\n");
    const safe = replaceChunkRaw(makeCompleteSnapshot(), "[TDD]-storage", harmless);
    const report = expectOk(validateSpec({ snapshot: safe, validation: validationFor(safe) }), "harmless examples");
    expect(report.passed).toBe(true);
    expect(scanContentRelations("```yaml\nderives:\n  - a\n```", "fsd")).toEqual([]);
  });

  it("required 只接受显式退役 root，slice context 与不存在 migration source 均不算删除", () => {
    const base = makeCompleteSnapshot();
    const version = base.version;
    const retiredRoot = makeDocumentFixture("tdd/[TDD]-retired_root.md", version, [{
      id: "[TDD]-retired_root",
      layer: "tdd",
      role: "root",
      containingChunk: null,
      title: "Retired root",
      raw: "<!-- @id:[TDD]-retired_root -->\n## Retired root\nold\n",
    }]);
    const context = makeDocumentFixture("prd/[PRD]-retired_context.md", version, [{
      id: "[PRD]-retired_context",
      layer: "prd",
      role: "root",
      containingChunk: null,
      title: "Context only",
      raw: "<!-- @id:[PRD]-retired_context -->\n## Context only\nold context\n",
    }]);
    const withRetiring = rehashSnapshot({
      ...cloneFixture(base),
      retiring: [{
        id: `ret-${"a".repeat(64)}`,
        sourceRevision: base.revision,
        roots: ["[TDD]-retired_root"],
        chunks: [...retiredRoot.chunks, ...context.chunks],
        documents: [retiredRoot.document, context.document],
        edges: [],
        artifacts: [{
          tdd: "tdd/[TDD]-retired_root.md",
          owner: "[TDD]-retired_root",
          target: "src/retired.ts",
        }],
        testCoverage: [],
        interfaceExports: [],
        dependencyUses: [],
        reason: "explicit old root plus context",
        obligations: [{ owner: "[TDD]-retired_root", target: "src/retired.ts", evidenceId: null }],
      }],
    });
    const explicit = expectOk(validateSpec({
      snapshot: withRetiring,
      validation: validationFor(withRetiring, "final", false, ["[TDD]-retired_root"]),
    }), "explicit retired root");
    expect(explicit.issues.map((issue) => issue.code)).not.toContain("REQUIRED_INVALID");
    const contextOnly = expectOk(validateSpec({
      snapshot: withRetiring,
      validation: validationFor(withRetiring, "final", false, ["[PRD]-retired_context"]),
    }), "retiring context only");
    expect(contextOnly.issues.map((issue) => issue.code)).toContain("REQUIRED_INVALID");

    const migrationSource = makeDocumentFixture("tdd/[TDD]-old_source.md", version, [{
      id: "[TDD]-old_source",
      layer: "tdd",
      role: "root",
      containingChunk: null,
      title: "Old source",
      raw: "<!-- @id:[TDD]-old_source -->\n## Old source\nold\n",
    }]);
    const invalidMigration = cloneFixture(base);
    invalidMigration.migration = {
      protocol: "spec-migration/1",
      baselineFingerprint: "b".repeat(64),
      sourceChunks: migrationSource.chunks,
      sourceEdges: [],
      sourceDocuments: [migrationSource.document],
      sourceTestCoverage: [],
      sourceInterfaceExports: [],
      sourceDependencyUses: [],
      artifacts: [],
      auxiliaryFiles: [],
      dispositions: {
        protocol: "spec-migration/1",
        chunks: [{
          source_id: "[TDD]-nonexistent_old",
          before_hash: "c".repeat(64),
          action: "retire",
          target_ids: [],
          reason: "invalid ghost disposition",
        }],
        artifacts: [],
        auxiliary_files: [],
      },
      observation: {
        revision: "d".repeat(64), hostCommit: "host", docsCommit: "docs",
        specRevision: "e".repeat(64), configRevision: "f".repeat(64),
      },
      expectedArtifacts: [],
      authorizedEffects: [],
      artifactStates: [],
    };
    const migrationSnapshot = rehashSnapshot(invalidMigration);
    const ghostMigration = expectOk(validateSpec({
      snapshot: migrationSnapshot,
      validation: validationFor(migrationSnapshot, "final", false, ["[TDD]-nonexistent_old"]),
    }), "ghost migration disposition");
    expect(ghostMigration.issues.map((issue) => issue.code)).toContain("REQUIRED_INVALID");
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

describe("/2 structural validation and direct TEST ownership", () => {
  it("允许读取初始化空图，在 fsd、tdd 和 final 按候选阻断缺少 PRD", () => {
    const empty = emptySnapshot({ ...makeCompleteSnapshot(), graphSchema: "ait-specgraph/2" });
    expect(validateCompleteAndIndexed(empty, validationFor(empty, "prd", true, [])))
      .toMatchObject({ passed: true, issues: [] });

    for (const stage of ["fsd", "tdd", "final"] as const) {
      const report = validateCompleteAndIndexed(empty, validationFor(empty, stage, true, []));
      expect(report.passed, stage).toBe(false);
      expect(report.issues, stage).toMatchObject(stage === "final" ? [
        { code: "PRD_NOT_UNIQUE", severity: "block" },
        { code: "SPEC_INVALID", severity: "block" },
      ] : [{ code: "PRD_NOT_UNIQUE", severity: "block" }]);
    }
  });

  it("从合法空前态提出首份 PRD，之后只把未建 FSD 报作待办", () => {
    const complete = makeCompleteSnapshot();
    const empty = emptySnapshot({ ...complete, graphSchema: "ait-specgraph/2" });
    const { id, file, layer, role, containingChunk, content } = complete.chunks.find(
      (chunk) => chunk.layer === "prd" && chunk.role === "root",
    )!;
    const validation = validationFor(empty, "prd", true, [id]);
    const before = makeGraphOnlyIndexedView(empty, validation.policy, [file]);
    const original = cloneFixture(before);
    const proposal = expectOk(proposeSpecChange({
      before,
      validation,
      changes: {
        decisions: [{ action: "add", id, placement: { file, after: null }, content, reason: "建立首份 PRD" }],
        graph: {
          nodes: { set: [{ id, file, layer, role, containingChunk }], remove: [] },
          add: [], remove: [],
          artifactBindings: { set: [], removeOwners: [] },
          testCoverage: { set: [], removeTests: [] },
          interfaceExports: { set: [], remove: [] },
          dependencyUses: { set: [], remove: [] },
        },
      },
    }), "first PRD proposal");
    const pending = { code: "SPEC_PENDING", severity: "warning", chunk: id, file };
    expect(proposal.report).toMatchObject({ passed: true, issues: [pending] });
    expect(proposal.batch).not.toBeNull();
    expect(proposal.touched).toEqual([id]);
    expect(proposal.after.graph.nodes).toEqual([{ id, file, layer, role, containingChunk }]);
    expect(proposal.after.index.documents).toEqual([{ file, sha256: rawSha256(content) }]);
    expect(proposal.writes.changes).toContainEqual({
      path: before.physical.find((entry) => entry.path.endsWith(`/${file}`))!.path,
      action: "write", before: { state: "absent" }, bytes: new Uint8Array(Buffer.from(content, "utf8")),
    });
    expect(before).toEqual(original);

    const prdOnly = rehashSnapshot({
      ...empty, documents: proposal.after.documents, chunks: complete.chunks.filter((chunk) => chunk.id === id),
    });
    expect(validateCompleteAndIndexed(prdOnly, validationFor(prdOnly, "fsd", true, [])))
      .toMatchObject({ passed: true, issues: [pending] });
  });

  it("validates direct TEST owners independently of the implementation in the same TDD file", () => {
    const snapshot = makeDirectGraphSnapshot();
    const original = cloneFixture(snapshot);
    const result = validateCompleteAndIndexed(snapshot, validationFor(snapshot));
    expect(result).toMatchObject({ passed: true, issues: [] });
    expect(snapshot.chunks.filter(({ file }) => file === MODEL_TDD).map(({ id }) => id)).toEqual([
      MODEL_ROOT, "[TDD]-model:legacy_helper", MODEL_TEST,
    ]);
    expect(snapshot.artifacts.filter(({ owner }) => [MODEL_ROOT, MODEL_TEST, "[FSD]-product:TEST"].includes(owner)))
      .toEqual(expect.arrayContaining([
        { owner: MODEL_ROOT, target: MODEL_SOURCE }, { owner: MODEL_TEST, target: MODEL_UNIT_FILE },
        { owner: "[FSD]-product:TEST", target: "tests/product.test.ts" },
      ]));
    expect(snapshot).toEqual(original);
  });

  it.each([
    { code: "STRUCTURE_INVALID", edge: { src: MODEL_MODULE_TEST, dst: MODEL_ROOT, rel: "details" } },
    { code: "STRUCTURE_INVALID", edge: { src: "[FSD]-product-model:worker", dst: MODEL_TEST, rel: "details" } },
    { code: "STRUCTURE_INVALID", edge: { src: "[FSD]-product-storage:repository", dst: MODEL_ROOT, rel: "details" } },
    { code: "DEPENDENCY_INVALID", edge: { src: "[FSD]-product:model", dst: "[FSD]-product-model:worker", rel: "depends_on" } },
    { code: "DEPENDENCY_CYCLE", edge: { src: "[FSD]-product:storage", dst: "[FSD]-product:model", rel: "depends_on" } },
  ] satisfies { code: string; edge: Specs.Edge }[])("reports $code for $edge.src -> $edge.dst in a direct graph", ({ code, edge }) => {
    const snapshot = makeDirectGraphSnapshot();
    const original = cloneFixture(snapshot);
    const candidate = rehashSnapshot({ ...snapshot, edges: [...snapshot.edges, edge] });
    expectValidationIssue(candidate, code);
    expect(snapshot).toEqual(original);
  });

  it("locates invalid project-public exports and preserves unmarked module interfaces", () => {
    const root = "[FSD]-product";
    const worker = "[FSD]-product-model:worker";
    const workerFile = "fsd/[FSD]-product-model.md";
    const symbol = "ModelApi";
    let snapshot = makeDirectGraphSnapshot();
    for (const boundary of [root, STORAGE_RESPONSIBILITY, worker]) {
      const chunk = snapshot.chunks.find(({ id }) => id === boundary)!;
      snapshot = replaceChunkRaw(snapshot, boundary, chunk.content + `export interface ${symbol} { read(): string }\n`);
    }

    type InterfaceExport = Specs.Snapshot["interfaceExports"][number];
    const exportAt = (boundary: Protocol.ChunkId, implementation: Protocol.ChunkId): InterfaceExport => {
      const projected = expectOk(readChunk({ snapshot, chunk: boundary, projection: "public-interface" }), boundary);
      if (projected.state !== "present") throw new Error(`Expected an interface at ${boundary}`);
      return { boundary, symbol, definition: boundary, implementation, contractSha256: rawSha256(projected.content) };
    };
    const model: InterfaceExport = { ...exportAt(MODEL_RESPONSIBILITY, MODEL_ROOT), projectPublic: true };
    const storage = exportAt(STORAGE_RESPONSIBILITY, STORAGE_ROOT);
    const local = exportAt(worker, MODEL_ROOT);
    const reportFor = (interfaceExports: InterfaceExport[]): Protocol.CheckReport => {
      const candidate = rehashSnapshot({ ...snapshot, interfaceExports });
      return validateCompleteAndIndexed(candidate, validationFor(candidate));
    };

    expect(reportFor([model, storage, local])).toMatchObject({ passed: true, issues: [] });
    for (const { exported, file } of [
      { exported: exportAt(root, MODEL_ROOT), file: ROOT_FSD_FILE },
      { exported: local, file: workerFile },
    ]) {
      expect(reportFor([model, { ...exported, projectPublic: true }])).toMatchObject({
        passed: false, issues: [{
          code: "INTERFACE_INVALID", severity: "block", file, chunk: exported.boundary, field: "projectPublic",
        }],
      });
    }
    expect(reportFor([model, { ...storage, projectPublic: true }, local])).toMatchObject({
      passed: false,
      issues: [
        {
          code: "INTERFACE_INVALID", severity: "block", file: ROOT_FSD_FILE, chunk: MODEL_RESPONSIBILITY, field: "symbol",
          message: expect.stringContaining(`conflicts with provider ${STORAGE_RESPONSIBILITY}`),
        },
        {
          code: "INTERFACE_INVALID", severity: "block", file: ROOT_FSD_FILE, chunk: STORAGE_RESPONSIBILITY, field: "symbol",
          message: expect.stringContaining(`conflicts with provider ${MODEL_RESPONSIBILITY}`),
        },
      ],
    });
  });

  it("detects a colliding direct artifact and an ownerless obligation without reinterpreting historical form", () => {
    const snapshot = makeDirectGraphSnapshot();
    const original = cloneFixture(snapshot);
    const validation = validationFor(snapshot);
    const shared = { ...snapshot, artifacts: snapshot.artifacts.map((binding) =>
      binding.owner === "[TDD]-storage" ? { ...binding, target: MODEL_SOURCE } : binding) };
    expect(validateSpec({ snapshot: shared, validation })).toMatchObject({
      ok: false, code: "SPEC_INVALID", details: { effect: "none", issues: expect.arrayContaining([
        expect.objectContaining({ field: expect.stringMatching(/^snapshot\.artifacts\.\d+$/),
          message: "artifact owner and normalized target must each be unique" }),
      ]) },
    });
    const invalidOwner = { ...snapshot, artifacts: [...snapshot.artifacts,
      { owner: "[TDD]-model:legacy_helper", target: "tests/helper.test.ts" },
    ] };
    expect(validateSpec({ snapshot: invalidOwner, validation })).toMatchObject({
      ok: false, code: "SPEC_INVALID", details: { effect: "none", issues: expect.arrayContaining([
        expect.objectContaining({ field: expect.stringMatching(/^snapshot\.artifacts\.\d+\.owner$/),
          message: "artifact owner must be a TDD root or a TEST belonging to its actual file root" }),
      ]) },
    });
    const missingBinding = rehashSnapshot({ ...snapshot, artifacts: snapshot.artifacts.filter(({ owner }) => owner !== MODEL_TEST) });
    const report = expectValidationIssue(missingBinding, "ARTIFACT_BINDING_INVALID");
    expect(report.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "ARTIFACT_BINDING_INVALID", file: MODEL_TDD, chunk: MODEL_TEST, field: "target_file" }),
      expect.objectContaining({ code: "SPEC_PENDING", severity: "block", file: MODEL_TDD, chunk: MODEL_TEST,
        message: `TEST ${MODEL_TEST} has no unique test artifact binding yet.` }),
    ]));
    expect(snapshot).toEqual(original);
    const old = makeCompleteSnapshot();
    const historicalReport = validateCompleteAndIndexed(old, validationFor(old));
    expect(historicalReport).toMatchObject({ passed: true, issues: [] });
    expect(old.documents.some(({ file }) => file === OLD_MODEL_TEST_TDD)).toBe(true);
    expect(old.testCoverage.find(({ test }) => test === MODEL_MODULE_TEST)?.requiredRuns)
      .toEqual([{ id: "module_model", testTdd: OLD_MODEL_TEST_TDD, scenario: "[TDD]-model_module_tests:TEST" }]);
  });
});

const ROOT_FSD_FILE = "fsd/[FSD]-product.md";
const ROOT_MODULE_TEST = "[FSD]-product:TEST";
const MODEL_RESPONSIBILITY = "[FSD]-product:model";
const STORAGE_RESPONSIBILITY = "[FSD]-product:storage";
const STORAGE_ROOT = "[TDD]-storage";
const STORAGE_TEST = "[TDD]-storage:TEST";
const STORAGE_DETAILS: Specs.Edge = { src: STORAGE_RESPONSIBILITY, dst: STORAGE_ROOT, rel: "details" };

function makeSiblingModesSnapshot(storageDetailed = true): Specs.Snapshot {
  const snapshot = makeDirectGraphSnapshot();
  const excludedFiles = new Set(["fsd/[FSD]-product-storage.md"]);
  if (!storageDetailed) excludedFiles.add("tdd/[TDD]-storage.md");
  const excludedChunks = new Set(snapshot.chunks.filter(({ file }) => excludedFiles.has(file)).map(({ id }) => id));
  const edges = snapshot.edges.filter(({ src, dst }) => !excludedChunks.has(src) && !excludedChunks.has(dst));
  if (storageDetailed) edges.push(STORAGE_DETAILS);
  return rehashSnapshot({
    ...snapshot,
    edges,
    documents: snapshot.documents.filter(({ file }) => !excludedFiles.has(file)),
    chunks: snapshot.chunks.filter(({ id }) => !excludedChunks.has(id)),
    artifacts: snapshot.artifacts.filter(({ owner }) => !excludedChunks.has(owner)),
    testCoverage: snapshot.testCoverage.filter(({ test }) => !excludedChunks.has(test)).map((coverage) =>
      coverage.test === ROOT_MODULE_TEST
        ? { ...coverage, childTests: [MODEL_MODULE_TEST], unitTargets: storageDetailed ? [STORAGE_TEST] : [] }
        : coverage),
  });
}

function makeGraphOnlyIndexedView(
  snapshot: Specs.Snapshot,
  policy = validationFor(snapshot).policy,
  absentFiles: readonly Protocol.SpecFile[] = [],
): IndexedView {
  const { project, version, profile } = snapshot;
  if (version.kind !== "version") throw new Error("Expected an active version in the validator fixture");
  const { index, graph } = expectOk(projectIndexedDeltaBase(snapshot), "project fixture graph and index");
  const metadata = "project-docs/.meta";
  const input: IndexedViewInput = {
    project, version, index, graph, projection: "indexed/1",
    documents: [], origins: [], scope: { ids: [], files: [...absentFiles] },
    physical: [
      { path: metadata + "/chunks-index-" + version.id + ".yaml",
        before: { state: "loaded", sha256: rawSha256(expectOk(encodeIndexedIndex(index), "encode fixture index")) } },
      { path: metadata + "/specgraph-" + version.id + ".yaml",
        before: { state: "loaded", sha256: rawSha256(expectOk(encodeIndexedGraph(graph), "encode fixture graph")) } },
      { path: metadata + "/spec-history/" + version.id + ".json", before: { state: "absent" } },
      { path: metadata + "/spec-retiring/" + version.id + ".json", before: { state: "absent" } },
      { path: metadata + "/profile.json", before: { state: "absent" } },
      ...absentFiles.map((file) => ({
        path: `project-docs/versions/${version.id}/${file}`, before: { state: "absent" as const },
      })),
    ],
    history: null,
    profileState: { persisted: profile, view: profile, sourceFingerprint: ZERO_SHA256, transition: null },
    policy,
    business: { retiring: snapshot.retiring },
  };
  return { ...input, ...expectOk(hashIndexedRevisions(input), "bind indexed validator fixture") };
}

function validateCompleteAndIndexed(
  snapshot: Specs.Snapshot,
  validation: Specs.ValidationInput,
): Protocol.CheckReport {
  const complete = expectOk(validateSpec({ snapshot, validation }), `complete ${validation.stage} validation`);
  const view = makeGraphOnlyIndexedView(snapshot, validation.policy);
  const indexed = expectOk(validateSpec({ view, validation }), `indexed ${validation.stage} validation`);
  expect(indexed).toMatchObject({ passed: complete.passed, issues: complete.issues });
  return complete;
}

describe("unit_model_validator | /2 普通职责向下去向", () => {
  it("允许兄弟职责分别分解和细化，父 TEST 同时覆盖直属单测和子模块 TEST", () => {
    const snapshot = makeSiblingModesSnapshot();
    const validation = validationFor(snapshot, "tdd");
    const view = makeGraphOnlyIndexedView(snapshot);
    expect(expectOk(validateSpec({ view, validation }), "indexed TDD confirmation"))
      .toMatchObject({ passed: true, issues: [] });
    expect(expectOk(validateSpec({ snapshot, validation: validationFor(snapshot) }), "full final inspection"))
      .toMatchObject({ passed: true, issues: [] });
  });

  it("同一职责混用时拒绝建边提案，确认报告定位到违规 chunk", () => {
    const snapshot = makeSiblingModesSnapshot();
    const before = makeGraphOnlyIndexedView(snapshot);
    const original = cloneFixture(before);
    const mixedDetails = { ...STORAGE_DETAILS, src: MODEL_RESPONSIBILITY };
    const proposal = proposeSpecChange({
      before,
      validation: validationFor(snapshot, "tdd", true),
      changes: {
        decisions: [],
        graph: {
          nodes: { set: [], remove: [] },
          add: [mixedDetails],
          remove: [STORAGE_DETAILS],
          artifactBindings: { set: [], removeOwners: [] },
          testCoverage: { set: [], removeTests: [] },
          interfaceExports: { set: [], remove: [] },
          dependencyUses: { set: [], remove: [] },
        },
      },
    });
    expect(proposal).toMatchObject({
      ok: false, code: "SPEC_INVALID",
      details: { effect: "none", issues: expect.arrayContaining([
        expect.objectContaining({ file: ROOT_FSD_FILE, chunk: MODEL_RESPONSIBILITY, field: "changes.graph" }),
      ]) },
    });
    expect(before).toEqual(original);

    const candidate = rehashSnapshot({ ...snapshot, edges: snapshot.edges.map((edge) =>
      edge.rel === "details" && edge.dst === STORAGE_ROOT ? mixedDetails : edge) });
    const view = makeGraphOnlyIndexedView(candidate);
    const validation = validationFor(candidate, "tdd");
    const indexed = expectOk(validateSpec({ view, validation }), "indexed TDD confirmation rejects mixed modes");
    const complete = expectOk(validateSpec({ snapshot: candidate, validation: validationFor(candidate) }),
      "full final inspection rejects mixed modes");
    for (const report of [indexed, complete]) {
      expect(report.passed).toBe(false);
      expect(report.issues.filter(({ code }) => code === "FSD_CHILD_MODE_INVALID")).toMatchObject([
        { severity: "block", file: ROOT_FSD_FILE, chunk: MODEL_RESPONSIBILITY },
      ]);
    }
  });

  it.each([
    { stage: "fsd", passed: true, severity: "warning" },
    { stage: "tdd", passed: false, severity: "block" },
  ] as const)("$stage 按阶段报告尚未细化的同级职责", ({ stage, passed, severity }) => {
    const snapshot = makeSiblingModesSnapshot(false);
    const validation = validationFor(snapshot, stage, true);
    const report = validateCompleteAndIndexed(snapshot, validation);
    expect(report).toMatchObject({ passed, issues: [
      { code: "SPEC_PENDING", severity, file: ROOT_FSD_FILE, chunk: STORAGE_RESPONSIBILITY },
    ] });
  });

  it.each([
    {
      label: "显式前置和直属单测前置成环",
      prerequisiteOwner: MODEL_MODULE_TEST,
      code: "DEPENDENCY_CYCLE",
      file: "fsd/[FSD]-product-model.md",
      chunk: MODEL_MODULE_TEST,
      diagnostic: `${MODEL_MODULE_TEST}/module_model -> ${MODEL_TEST}/unit_model -> ${MODEL_MODULE_TEST}/module_model`,
    },
    {
      label: "显式前置的运行项错属主",
      prerequisiteOwner: ROOT_MODULE_TEST,
      code: "TEST_COVERAGE_INVALID",
      file: MODEL_TDD,
      chunk: MODEL_TEST,
      diagnostic: `TEST ${MODEL_TEST} run unit_model references prerequisite ${ROOT_MODULE_TEST}/module_model, whose actual TEST owner is ${MODEL_MODULE_TEST}`,
    },
  ])("$label 时一致阻断完整校验、索引校验和候选提案", ({ prerequisiteOwner, code, file, chunk, diagnostic }) => {
    const snapshot = makeSiblingModesSnapshot();
    const before = makeGraphOnlyIndexedView(snapshot);
    const original = cloneFixture(before);
    const unit = snapshot.testCoverage.find(({ test }) => test === MODEL_TEST)!;
    const updated: Specs.TestCoverage = {
      ...unit,
      requiredRuns: unit.requiredRuns.map((run) => ({
        ...run,
        execution: { select: "file", after: [{ test: prerequisiteOwner, run: "module_model" }] },
      })),
    };
    const candidate = rehashSnapshot({
      ...snapshot,
      testCoverage: snapshot.testCoverage.map((coverage) => coverage === unit ? updated : coverage),
    });
    const validation = validationFor(snapshot, "tdd", true);
    const report = validateCompleteAndIndexed(candidate, validation);
    expect(report).toMatchObject({ passed: false, issues: [{
      code, file, chunk, severity: "block", field: "requiredRuns.execution.after",
      message: expect.stringContaining(diagnostic),
    }] });

    const proposal = expectOk(proposeSpecChange({
      before,
      validation,
      changes: {
        decisions: [],
        graph: {
          nodes: { set: [], remove: [] }, add: [], remove: [],
          artifactBindings: { set: [], removeOwners: [] },
          testCoverage: { set: [updated], removeTests: [] },
          interfaceExports: { set: [], remove: [] },
          dependencyUses: { set: [], remove: [] },
        },
      },
    }), "candidate TEST run prerequisites");
    expect(proposal.report).toMatchObject({ passed: false, issues: report.issues });
    expect(proposal.writes.changes).toEqual([]);
    expect(proposal.batch).toBeNull();
    expect(before).toEqual(original);
  });

  it("项目运行器启用时 FSD 只阻断当前层缺少的运行入口", () => {
    const snapshot = makeSiblingModesSnapshot(false);
    const validation = validationFor(snapshot, "fsd", true);
    validation.policy.configuredPolicy.graphTestExecution = true;
    const withModuleExecution = (includeRoot: boolean): Specs.Snapshot => rehashSnapshot({
      ...snapshot,
      testCoverage: snapshot.testCoverage.map((coverage) =>
        coverage.kind === "module" && (includeRoot || coverage.test !== ROOT_MODULE_TEST)
          ? { ...coverage, requiredRuns: coverage.requiredRuns.map((run) => ({ ...run, execution: { select: "file" } })) }
          : coverage),
    });
    const fsdReady = withModuleExecution(true);
    expect(validateCompleteAndIndexed(fsdReady, validation)).toMatchObject({
      passed: true,
      issues: [{ code: "SPEC_PENDING", severity: "warning", file: ROOT_FSD_FILE, chunk: STORAGE_RESPONSIBILITY }],
    });

    const fsdMissing = validateCompleteAndIndexed(withModuleExecution(false), validation);
    expect(fsdMissing.passed).toBe(false);
    expect(fsdMissing.issues.filter(({ severity }) => severity === "block")).toMatchObject([{
      code: "SPEC_PENDING", file: ROOT_FSD_FILE, chunk: ROOT_MODULE_TEST, field: "requiredRuns.execution",
      message: expect.stringContaining(`TEST ${ROOT_MODULE_TEST} run module_product`),
    }]);

    const tddPending = validateCompleteAndIndexed(fsdReady, { ...validation, stage: "tdd" });
    expect(tddPending.passed).toBe(false);
    expect(tddPending.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "SPEC_PENDING", severity: "block", file: MODEL_TDD, chunk: MODEL_TEST, field: "requiredRuns.execution",
        message: expect.stringContaining(`TEST ${MODEL_TEST} run unit_model`),
      }),
    ]));
  });
});
