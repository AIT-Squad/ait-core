// [TDD]-model_validator:TEST

import { createHash } from "node:crypto";
import {
  describe,
  expect,
  it,
} from "vitest";
import type { Chunk } from "../src/doc-model/chunk-parser.js";
import { hashSnapshot } from "../src/doc-model/schemas.js";
import type { Specs } from "../src/doc-model/schemas.js";
import { scanContentRelations, validateSpec } from "../src/new-model/validator.js";
import type * as Protocol from "../src/protocol/types.js";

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

function makeCompleteSnapshot(
  project: Protocol.ProjectContext = {
    cwd: "D:/ait-fixture",
    docsRoot: "D:/ait-fixture/project-docs/docs",
    metaRoot: "D:/ait-fixture/project-docs/.meta",
  },
  version: Protocol.VersionRef = { kind: "version", id: "v0.1" },
): Specs.Snapshot {
  const prd = makeDocumentFixture("prd/[PRD]-product.md", version, [
    {
      id: "[PRD]-product",
      layer: "prd",
      role: "root",
      containingChunk: null,
      title: "Product",
      raw: [
        "<!-- @id:[PRD]-product -->",
        "# Product",
        "用户故事：开发者持续演进一份完整产品规格。",
        "1. 验收：递归模块、文件设计和测试均可追溯。",
        "",
      ].join("\n"),
    },
  ]);

  const rootFsd = makeDocumentFixture("fsd/[FSD]-product.md", version, [
    {
      id: "[FSD]-product",
      layer: "fsd",
      role: "root",
      containingChunk: null,
      title: "Product module",
      raw: [
        "<!-- @id:[FSD]-product -->",
        "## Product module",
        "根模块组织两个递归子模块。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-product:model",
      layer: "fsd",
      role: "responsibility",
      containingChunk: "[FSD]-product",
      title: "Model boundary",
      raw: [
        "<!-- @id:[FSD]-product:model -->",
        "## Model boundary",
        "模型边界使用存储能力。",
        "### 对外接口",
        "export interface ModelApi { run(input: string): string }",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-product:storage",
      layer: "fsd",
      role: "responsibility",
      containingChunk: "[FSD]-product",
      title: "Storage boundary",
      raw: [
        "<!-- @id:[FSD]-product:storage -->",
        "## Storage boundary",
        "存储边界提供确定接口。",
        "### 对外接口",
        "export interface StorageApi { load(key: string): string }",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-product:TEST",
      layer: "fsd",
      role: "test",
      containingChunk: "[FSD]-product",
      title: "Product TEST",
      raw: [
        "<!-- @id:[FSD]-product:TEST -->",
        "## Product TEST",
        "验证：父模块组合、依赖失败和子模块结果必须独立验收。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
  ]);

  const modelFsd = makeDocumentFixture("fsd/[FSD]-product-model.md", version, [
    {
      id: "[FSD]-product-model",
      layer: "fsd",
      role: "root",
      containingChunk: null,
      title: "Model module",
      raw: [
        "<!-- @id:[FSD]-product-model -->",
        "## Model module",
        "模型子模块。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-product-model:worker",
      layer: "fsd",
      role: "responsibility",
      containingChunk: "[FSD]-product-model",
      title: "Model worker",
      raw: [
        "<!-- @id:[FSD]-product-model:worker -->",
        "## Model worker",
        "文件级模型实现。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-product-model:TEST",
      layer: "fsd",
      role: "test",
      containingChunk: "[FSD]-product-model",
      title: "Model TEST",
      raw: [
        "<!-- @id:[FSD]-product-model:TEST -->",
        "## Model TEST",
        "验证：模型子模块正常与失败路径均必须通过。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
  ]);

  const storageFsd = makeDocumentFixture("fsd/[FSD]-product-storage.md", version, [
    {
      id: "[FSD]-product-storage",
      layer: "fsd",
      role: "root",
      containingChunk: null,
      title: "Storage module",
      raw: [
        "<!-- @id:[FSD]-product-storage -->",
        "## Storage module",
        "存储子模块。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-product-storage:repository",
      layer: "fsd",
      role: "responsibility",
      containingChunk: "[FSD]-product-storage",
      title: "Repository",
      raw: [
        "<!-- @id:[FSD]-product-storage:repository -->",
        "## Repository",
        "文件级存储实现。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-product-storage:TEST",
      layer: "fsd",
      role: "test",
      containingChunk: "[FSD]-product-storage",
      title: "Storage TEST",
      raw: [
        "<!-- @id:[FSD]-product-storage:TEST -->",
        "## Storage TEST",
        "验证：存储子模块正常与损坏输入路径均必须通过。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
  ]);

  const makeTdd = (
    root: string,
    file: string,
    title: string,
    testText: string,
    extras: FixtureChunkInput[] = [],
  ): { document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } =>
    makeDocumentFixture(file, version, [
      {
        id: root,
        layer: "tdd",
        role: "root",
        containingChunk: null,
        title,
        raw: [`<!-- @id:${root} -->`, `## ${title}`, "完整文件设计。", ""].join("\n"),
      },
      ...extras,
      {
        id: `${root}:TEST`,
        layer: "tdd",
        role: "test",
        containingChunk: root,
        title: `${title} TEST`,
        raw: [
          `<!-- @id:${root}:TEST -->`,
          `## ${title} TEST`,
          `验证：${testText}`,
          "",
        ].join("\n"),
      },
    ]);

  const modelTdd = makeTdd(
    "[TDD]-model",
    "tdd/[TDD]-model.md",
    "Model file",
    "模型文件单元行为与错误分支。\n",
    [{
      id: "[TDD]-model:legacy_helper",
      layer: "tdd",
      role: "responsibility",
      containingChunk: "[TDD]-model",
      title: "Legacy helper",
      raw: [
        "<!-- @id:[TDD]-model:legacy_helper -->",
        "## Legacy helper",
        "待本轮显式退役的旧内部设计。",
        "",
      ].join("\n"),
    }],
  );
  const storageTdd = makeTdd("[TDD]-storage", "tdd/[TDD]-storage.md", "Storage file", "存储文件单元行为与错误分支。\n");
  const productTestsTdd = makeTdd(
    "[TDD]-product_module_tests",
    "tdd/[TDD]-product_module_tests.md",
    "Product module tests",
    "父模块测试制品自身质量与模块场景。\n",
  );
  const modelTestsTdd = makeTdd(
    "[TDD]-model_module_tests",
    "tdd/[TDD]-model_module_tests.md",
    "Model module tests",
    "模型模块测试制品自身质量与模块场景。\n",
  );
  const storageTestsTdd = makeTdd(
    "[TDD]-storage_module_tests",
    "tdd/[TDD]-storage_module_tests.md",
    "Storage module tests",
    "存储模块测试制品自身质量与模块场景。\n",
  );

  const chunks = [
    ...prd.chunks,
    ...rootFsd.chunks,
    ...modelFsd.chunks,
    ...storageFsd.chunks,
    ...modelTdd.chunks,
    ...storageTdd.chunks,
    ...productTestsTdd.chunks,
    ...modelTestsTdd.chunks,
    ...storageTestsTdd.chunks,
  ];
  const documents = [
    prd.document,
    rootFsd.document,
    modelFsd.document,
    storageFsd.document,
    modelTdd.document,
    storageTdd.document,
    productTestsTdd.document,
    modelTestsTdd.document,
    storageTestsTdd.document,
  ];
  const edges: Specs.Edge[] = [
    { src: "[PRD]-product", dst: "[FSD]-product", rel: "derives" },
    { src: "[FSD]-product:model", dst: "[FSD]-product-model", rel: "decomposes" },
    { src: "[FSD]-product:storage", dst: "[FSD]-product-storage", rel: "decomposes" },
    { src: "[FSD]-product:model", dst: "[FSD]-product:storage", rel: "depends_on" },
    { src: "[FSD]-product:TEST", dst: "[TDD]-product_module_tests", rel: "details" },
    { src: "[FSD]-product-model:worker", dst: "[TDD]-model", rel: "details" },
    { src: "[FSD]-product-model:TEST", dst: "[TDD]-model_module_tests", rel: "details" },
    { src: "[FSD]-product-storage:repository", dst: "[TDD]-storage", rel: "details" },
    { src: "[FSD]-product-storage:TEST", dst: "[TDD]-storage_module_tests", rel: "details" },
  ];
  const artifacts: Specs.ArtifactBinding[] = [
    { tdd: "tdd/[TDD]-model.md", owner: "[TDD]-model", target: "src/model.ts" },
    { tdd: "tdd/[TDD]-storage.md", owner: "[TDD]-storage", target: "src/storage.ts" },
    {
      tdd: "tdd/[TDD]-product_module_tests.md",
      owner: "[TDD]-product_module_tests",
      target: "tests/product-module.test.ts",
    },
    {
      tdd: "tdd/[TDD]-model_module_tests.md",
      owner: "[TDD]-model_module_tests",
      target: "tests/model.test.ts",
    },
    {
      tdd: "tdd/[TDD]-storage_module_tests.md",
      owner: "[TDD]-storage_module_tests",
      target: "tests/storage.test.ts",
    },
  ];
  const testCoverage: Specs.TestCoverage[] = [
    {
      test: "[FSD]-product:TEST",
      kind: "module",
      subjects: ["[FSD]-product:model", "[FSD]-product:storage"],
      testTdds: ["tdd/[TDD]-product_module_tests.md"],
      childTests: ["[FSD]-product-model:TEST", "[FSD]-product-storage:TEST"],
      unitTargets: [],
      requiredRuns: [{
        id: "module_product",
        testTdd: "tdd/[TDD]-product_module_tests.md",
        scenario: "[TDD]-product_module_tests:TEST",
      }],
    },
    {
      test: "[FSD]-product-model:TEST",
      kind: "module",
      subjects: ["[FSD]-product-model:worker"],
      testTdds: ["tdd/[TDD]-model_module_tests.md"],
      childTests: [],
      unitTargets: ["[TDD]-model:TEST"],
      requiredRuns: [{
        id: "module_model",
        testTdd: "tdd/[TDD]-model_module_tests.md",
        scenario: "[TDD]-model_module_tests:TEST",
      }],
    },
    {
      test: "[FSD]-product-storage:TEST",
      kind: "module",
      subjects: ["[FSD]-product-storage:repository"],
      testTdds: ["tdd/[TDD]-storage_module_tests.md"],
      childTests: [],
      unitTargets: ["[TDD]-storage:TEST"],
      requiredRuns: [{
        id: "module_storage",
        testTdd: "tdd/[TDD]-storage_module_tests.md",
        scenario: "[TDD]-storage_module_tests:TEST",
      }],
    },
    {
      test: "[TDD]-model:TEST",
      kind: "unit",
      subjects: ["[TDD]-model"],
      testTdds: ["tdd/[TDD]-model_module_tests.md"],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{ id: "unit_model", testTdd: "tdd/[TDD]-model_module_tests.md", scenario: null }],
    },
    {
      test: "[TDD]-storage:TEST",
      kind: "unit",
      subjects: ["[TDD]-storage"],
      testTdds: ["tdd/[TDD]-storage_module_tests.md"],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{ id: "unit_storage", testTdd: "tdd/[TDD]-storage_module_tests.md", scenario: null }],
    },
    {
      test: "[TDD]-product_module_tests:TEST",
      kind: "unit",
      subjects: ["[TDD]-product_module_tests"],
      testTdds: ["tdd/[TDD]-product_module_tests.md"],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{
        id: "quality_product_tests",
        testTdd: "tdd/[TDD]-product_module_tests.md",
        scenario: null,
      }],
    },
    {
      test: "[TDD]-model_module_tests:TEST",
      kind: "unit",
      subjects: ["[TDD]-model_module_tests"],
      testTdds: ["tdd/[TDD]-model_module_tests.md"],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{
        id: "quality_model_tests",
        testTdd: "tdd/[TDD]-model_module_tests.md",
        scenario: null,
      }],
    },
    {
      test: "[TDD]-storage_module_tests:TEST",
      kind: "unit",
      subjects: ["[TDD]-storage_module_tests"],
      testTdds: ["tdd/[TDD]-storage_module_tests.md"],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{
        id: "quality_storage_tests",
        testTdd: "tdd/[TDD]-storage_module_tests.md",
        scenario: null,
      }],
    },
  ];

  return rehashSnapshot({
    profile: "spec-evolution/1",
    project: cloneFixture(project),
    version: cloneFixture(version),
    revision: ZERO_SHA256,
    chunks,
    edges,
    documents,
    artifacts,
    testCoverage,
    interfaceExports: [],
    dependencyUses: [{
      consumer: "[FSD]-product:model",
      provider: "[FSD]-product:storage",
      symbols: ["StorageApi"],
      boundaryConsumer: "[FSD]-product:model",
      boundaryProvider: "[FSD]-product:storage",
    }],
    retiring: [],
  });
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

  it("初始化空 prestate 可作为存储输入，但 fsd/tdd/final candidate 不得冒充有效规格", () => {
    const complete = makeCompleteSnapshot();
    const empty = rehashSnapshot({
      ...cloneFixture(complete),
      chunks: [], edges: [], documents: [], artifacts: [], testCoverage: [],
      interfaceExports: [], dependencyUses: [], retiring: [], revision: ZERO_SHA256,
    });
    for (const stage of ["fsd", "tdd", "final"] as const) {
      const report = expectOk(validateSpec({
        snapshot: empty,
        validation: validationFor(empty, stage, stage !== "final", []),
      }), `empty ${stage}`);
      expect(report.passed, stage).toBe(false);
      expect(report.issues.map((issue) => issue.code), stage).toContain("PRD_NOT_UNIQUE");
    }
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
  it("validates direct TEST owners independently of the implementation in the same TDD file", () => {
    const snapshot = makeDirectGraphSnapshot();
    const original = cloneFixture(snapshot);
    const result = expectOk(validateSpec({ snapshot, validation: validationFor(snapshot, "final", false) }), "direct graph report");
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
    const historicalReport = expectOk(validateSpec({ snapshot: old, validation: validationFor(old, "final", false) }), "original graph report");
    expect(historicalReport).toMatchObject({ passed: true, issues: [] });
    expect(old.documents.some(({ file }) => file === OLD_MODEL_TEST_TDD)).toBe(true);
  });
});
