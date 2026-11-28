// [TDD]-chunk_parser:TEST
import { createHash, Hash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createChunkReader, parseSpecDocument, readChunk } from "../src/doc-model/chunk-parser.js";
import { BaselineIndexSchema, hashSnapshot, SpecGraphSchema, type Specs } from "../src/doc-model/schemas.js";
import { saveModel } from "../src/foundation/yaml.js";
import type * as Protocol from "../src/protocol/types.js";
import { readSpecSnapshot } from "../src/specgraph/snapshot.js";

function at<T>(list: readonly T[], index: number, label: string): T {
  const value = list[index];
  if (value === undefined) {
    throw new Error(`${label}: 期望存在第 ${index} 项，实际数组长度 ${list.length}`);
  }
  return value;
}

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

// The original Node graph uses the /1 envelope and omits graphSchema in memory.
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

describe("unit_chunk_parser | spec-evolution/1 原字节与接口投影", () => {
  it("legacy graph-only summaries preserve actual parsed full bytes and public interfaces without weakening explicit summary checks", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ait-parser-legacy-summary-"));
    const project: Protocol.ProjectContext = { cwd, docsRoot: join(cwd, "project-docs", "docs"),
      metaRoot: join(cwd, "project-docs", ".meta") };
    const version: Protocol.VersionRef = { kind: "baseline" };
    const definitions = [
      { id: "[PRD]-legacy_summary", layer: "prd", title: "Historical product", summary: "index-only product summary",
        raw: "<!-- @id:[PRD]-legacy_summary -->\r\n## Historical product\r\nOriginal requirement Ω.\r\n" },
      { id: "[FSD]-legacy_summary", layer: "fsd", title: "Historical module", summary: "index-only module summary",
        raw: "<!-- @id:[FSD]-legacy_summary -->\r\n## Historical module\r\n### 对外接口\r\nexport function legacyValue(input: string): string;\r\n" },
    ] as const;
    try {
      mkdirSync(project.metaRoot, { recursive: true });
      for (const definition of definitions) {
        const file = join(project.docsRoot, definition.layer, `${definition.id}.md`);
        mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, definition.raw);
      }
      saveModel(join(project.metaRoot, "chunks-index.yaml"), BaselineIndexSchema.parse({ chunks: definitions.map((definition) => ({
        id: definition.id, file: `${definition.layer}/${definition.id}`, heading: definition.title, level: 2,
        summary: definition.summary, metadata: { summary: definition.summary },
      })) }));
      const uri = (definition: typeof definitions[number]): string => `spec:${definition.layer}:baseline:${definition.id}`;
      saveModel(join(project.metaRoot, "specgraph.yaml"), SpecGraphSchema.parse({
        specs: definitions.map((definition) => ({ uri: uri(definition), type: definition.layer, chunk_id: definition.id,
          file: `${definition.layer}/${definition.id}`, title: definition.title, metadata: { summary: definition.summary } })),
        edges: [{ src: uri(definitions[0]), dst: uri(definitions[1]), rel: "derives" }],
      }));
      const snapshot = expectOk(await readSpecSnapshot({ project, version }), "actual legacy summary snapshot");
      expect(snapshot.profile).toBe("legacy-v019");
      for (const definition of definitions) {
        const file = `${definition.layer}/${definition.id}.md`;
        const parsed = expectOk(parseSpecDocument({ file, version, content: definition.raw }), "actual raw legacy document");
        expect(parsed.chunks[0]?.summary).toBeNull();
        const selected = snapshot.chunks.find((chunk) => chunk.id === definition.id);
        expect(selected).toMatchObject({ summary: definition.summary, content: definition.raw,
          source: { sha256: rawSha256(definition.raw) } });
        expect(snapshot.documents.find((document) => document.file === file)).toEqual(parsed.document);
        const full = expectOk(readChunk({ snapshot, chunk: definition.id, projection: "full" }), "legacy metadata summary full bytes");
        expect(full.content).toBe(definition.raw); expect(full.content).not.toContain(definition.summary);
        expect(full.source).toEqual(parsed.chunks[0]?.source); expect(full).not.toHaveProperty("summary");
        const strict = rehashSnapshot({ ...snapshot, profile: "spec-evolution/1" });
        expect(readChunk({ snapshot: strict, chunk: definition.id, projection: "full" }))
          .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      }
      const projected = expectOk(readChunk({ snapshot, chunk: definitions[1].id, projection: "public-interface" }), "legacy metadata summary public interface");
      expect(projected).toMatchObject({ state: "present", content: "export function legacyValue(input: string): string;\r\n",
        source: { sha256: rawSha256(definitions[1].raw) } });
      expect(JSON.stringify(projected)).not.toContain(definitions[1].summary);

      const explicitRaw = definitions[1].raw.replace("## Historical module\r\n", "## Historical module\r\n<!-- @summary: explicit body summary -->\r\n");
      writeFileSync(join(project.docsRoot, "fsd", `${definitions[1].id}.md`), explicitRaw);
      const explicit = expectOk(await readSpecSnapshot({ project, version }), "actual explicit legacy summary snapshot");
      const explicitChunk = explicit.chunks.find((chunk) => chunk.id === definitions[1].id);
      if (explicitChunk === undefined) throw new Error("Actual explicit legacy chunk is missing");
      expect(explicitChunk.summary).toBe("explicit body summary");
      explicitChunk.summary = definitions[1].summary;
      expect(readChunk({ snapshot: rehashSnapshot(explicit), chunk: definitions[1].id, projection: "full" }))
        .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  it("CRLF、Unicode、尾白与无末尾换行保持精确 UTF-8 range/hash", () => {
    const prefix = [
      "前言Ω",
      "~~~~md",
      "<!-- @id:[FSD]-fake -->",
      "### 对外接口",
      "~~~~",
      "",
    ].join("\r\n");
    const raw = [
      "<!-- @id:[FSD]-real -->",
      "## 真实模块",
      "<!-- @summary:  精确摘要  -->",
      "### 对外接口 ###",
      "接口Ω",
      "### 后续",
      "尾白  ",
    ].join("\r\n");
    const content = prefix + raw;
    const parsed = expectOk(parseSpecDocument({
      file: "fsd/[FSD]-real.md",
      version: { kind: "version", id: "v0.3" },
      content,
    }), "parse exact raw");
    expect(parsed.chunks).toHaveLength(1);
    const chunk = at(parsed.chunks, 0, "parsed chunks");
    expect(chunk.id).toBe("[FSD]-real");
    expect(chunk.content).toBe(raw);
    expect(chunk.title).toBe("真实模块");
    expect(chunk.summary).toBe("精确摘要");
    expect(chunk.source.sha256).toBe(rawSha256(raw));
    expect(parsed.document.content).toBe(content);
    expect(parsed.document.sha256).toBe(rawSha256(content));
    expect(parsed.document.headerEndByte).toBe(Buffer.byteLength(prefix, "utf8"));
    expect(parsed.document.chunks).toEqual([{
      id: "[FSD]-real",
      startByte: Buffer.byteLength(prefix, "utf8"),
      endByte: Buffer.byteLength(content, "utf8"),
      sha256: rawSha256(raw),
    }]);
  });

  it.each([
    {
      label: "missing",
      raw: "<!-- @id:[FSD]-one -->\n## One\n正文。\n",
      state: "missing",
      projected: undefined,
    },
    {
      label: "empty",
      raw: "<!-- @id:[FSD]-one -->\n## One\n### 对外接口\n \t\n",
      state: "empty",
      projected: "",
    },
    {
      label: "present",
      raw: "<!-- @id:[FSD]-one -->\n## One\n### 对外接口\nApiΩ\n#### 细节\n仍属接口\n### 后续\n停止\n",
      state: "present",
      projected: "ApiΩ\n#### 细节\n仍属接口\n",
    },
  ])("接口 $label 与完整 source 独立返回", ({ raw, state, projected }) => {
    const built = makeDocumentFixture("fsd/[FSD]-one.md", { kind: "baseline" }, [{
      id: "[FSD]-one",
      layer: "fsd",
      role: "root",
      containingChunk: null,
      title: "One",
      raw,
    }]);
    const snapshot = rehashSnapshot({
      profile: "spec-evolution/1",
      project: { cwd: "C:/one", docsRoot: "C:/one/docs", metaRoot: "C:/one/meta" },
      version: { kind: "baseline" },
      revision: ZERO_SHA256,
      chunks: built.chunks,
      edges: [],
      documents: [built.document],
      artifacts: [],
      testCoverage: [],
      interfaceExports: [],
      dependencyUses: [],
      retiring: [],
    });
    const result = expectOk(readChunk({
      snapshot,
      chunk: "[FSD]-one",
      projection: "public-interface",
    }), `read ${state}`);
    expect(result.state).toBe(state);
    expect(result.source.sha256).toBe(rawSha256(raw));
    if (result.state === "present") expect(result.content).toBe(projected);
    if (result.state === "empty") expect(result.content).toBe("");
    if (result.state === "missing") expect(result).not.toHaveProperty("content");
  });

  it("较长围栏、波浪围栏、缩进代码与引用中的伪标记/标题均不生效", () => {
    const content = [
      "````markdown",
      "<!-- @id:[FSD]-fenced -->",
      "### 对外接口",
      "```",
      "````",
      "~~~~",
      "<!-- @id:[FSD]-tilde -->",
      "~~~~",
      "    <!-- @id:[FSD]-indented -->",
      "> <!-- @id:[FSD]-quoted -->",
      "<!-- @id:[FSD]-real -->",
      "## Real",
      "### 对外接口",
      "Api",
      "",
    ].join("\n");
    const parsed = expectOk(parseSpecDocument({
      file: "fsd/[FSD]-real.md",
      version: { kind: "baseline" },
      content,
    }), "fence parser");
    expect(parsed.chunks.map((chunk) => chunk.id)).toEqual(["[FSD]-real"]);
  });

  it("重复真实接口标题和不成对 surrogate 明确拒绝", () => {
    const duplicate = parseSpecDocument({
      file: "fsd/[FSD]-dup.md",
      version: { kind: "baseline" },
      content: [
        "<!-- @id:[FSD]-dup -->",
        "## Dup",
        "### 对外接口",
        "A",
        "### 对外接口 ###",
        "B",
        "",
      ].join("\n"),
    });
    expect(expectFailure(duplicate, "duplicate interface").code).toBe("SPEC_INVALID");
    const invalidUtf16 = parseSpecDocument({
      file: "fsd/[FSD]-bad.md",
      version: { kind: "baseline" },
      content: "<!-- @id:[FSD]-bad -->\n## Bad\n\ud800",
    });
    const failure = expectFailure(invalidUtf16, "unpaired surrogate");
    expect(failure.code).toBe("SPEC_INVALID");
    expect(failure.details?.issues[0]?.code).toBe("SPEC_UTF8_INVALID");
  });

  it("readChunk 对篡改 document/range/source 不回退为看似正常内容", () => {
    const snapshot = makeCompleteSnapshot();
    const damaged = cloneFixture(snapshot);
    const document = damaged.documents.find((candidate) => candidate.file === "fsd/[FSD]-product.md")!;
    document.sha256 = "f".repeat(64);
    const result = readChunk({
      snapshot: damaged,
      chunk: "[FSD]-product:storage",
      projection: "full",
    });
    const failure = expectFailure(result, "damaged document");
    expect(failure.code).toBe("SOURCE_INVALID");
    expect(failure.details?.issues.map((issue) => issue.code)).toContain("DOCUMENT_IDENTITY_MISMATCH");
  });
});

describe("unit_chunk_parser | invocation-local ChunkReader", () => {
  const file = "fsd/[FSD]-reader.md";
  const api = "[FSD]-reader:api";
  const version: Protocol.VersionRef = { kind: "version", id: "v0.25" };
  function readerFixture(apiBody = "export function readValue(input: string): string;") {
    const definitions = [
      { id: "[FSD]-reader", role: "root" as const, containingChunk: null,
        raw: "<!-- @id:[FSD]-reader -->\r\n## Reader root\r\nOriginal root Ω.\r\n" },
      { id: api, role: "responsibility" as const, containingChunk: "[FSD]-reader",
        raw: `<!-- @id:${api} -->\r\n## API\r\n### 对外接口 ###\r\n${apiBody}\r\n#### Detail\r\nApi Ω\r\n### Implementation\r\nPrivate body.\r\n` },
      { id: "[FSD]-reader:empty", role: "responsibility" as const, containingChunk: "[FSD]-reader",
        raw: "<!-- @id:[FSD]-reader:empty -->\r\n## Empty\r\n### 对外接口\r\n \t\r\n" },
      { id: "[FSD]-reader:missing", role: "responsibility" as const, containingChunk: "[FSD]-reader",
        raw: "<!-- @id:[FSD]-reader:missing -->\r\n## Missing\r\nNo public section.  " },
    ];
    const content = "Complete document header Ω\r\n" + definitions.map((entry) => entry.raw).join("");
    const parsed = expectOk(parseSpecDocument({ file, version, content }), "actual reader fixture document");
    const snapshot = rehashSnapshot({
      profile: "spec-evolution/1",
      project: { cwd: "D:/reader-fixture", docsRoot: "D:/reader-fixture/project-docs/docs", metaRoot: "D:/reader-fixture/project-docs/.meta" },
      version: cloneFixture(version), revision: ZERO_SHA256,
      documents: [parsed.document],
      chunks: parsed.chunks.map((chunk): Specs.Chunk => {
        const declared = definitions.find((entry) => entry.id === chunk.id);
        if (declared === undefined) throw new Error(`Undeclared reader fixture chunk ${chunk.id}`);
        return { ...chunk, file, layer: "fsd", role: declared.role, containingChunk: declared.containingChunk };
      }),
      edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [], retiring: [],
    });
    return { snapshot, definitions, content };
  }

  it("reads every chunk repeatedly with exact raw bytes, independent interface states and original readChunk parity", () => {
    const fixture = readerFixture(), original = cloneFixture(fixture.snapshot);
    const reader = expectOk(createChunkReader({ snapshot: fixture.snapshot }), "create one document reader");
    for (let pass = 0; pass < 2; pass += 1) for (const declared of fixture.definitions) {
      const full = reader.read(declared.id, "full");
      expect(full).toEqual(readChunk({ snapshot: fixture.snapshot, chunk: declared.id, projection: "full" }));
      expect(expectOk(full, `complete ${declared.id}`)).toEqual({
        source: { file, chunk: declared.id, version, sha256: rawSha256(declared.raw) },
        content: declared.raw,
      });
      const projected = reader.read(declared.id, "public-interface");
      expect(projected).toEqual(readChunk({ snapshot: fixture.snapshot, chunk: declared.id, projection: "public-interface" }));
      const result = expectOk(projected, `interface ${declared.id}`);
      expect(result.source).toEqual(expectOk(full, "full source").source);
      if (declared.id === api) {
        expect(result).toMatchObject({ state: "present",
          content: "export function readValue(input: string): string;\r\n#### Detail\r\nApi Ω\r\n" });
      } else if (declared.id.endsWith(":empty")) {
        expect(result).toMatchObject({ state: "empty", content: "" });
      } else {
        expect(result.state).toBe("missing"); expect(result).not.toHaveProperty("content");
      }
    }
    expect(fixture.snapshot.documents[0]?.content).toBe(fixture.content);
    expect(fixture.snapshot.documents[0]?.sha256).toBe(rawSha256(fixture.content));
    expect(fixture.snapshot).toEqual(original);
  });

  it("isolates returned values and captured input while a new reader observes changed bytes on the same input object", () => {
    const fixture = readerFixture(), original = cloneFixture(fixture.snapshot);
    const reader = expectOk(createChunkReader({ snapshot: fixture.snapshot }), "capture original reader");
    const full = expectOk(reader.read(api, "full"), "original full");
    const projection = expectOk(reader.read(api, "public-interface"), "original interface");
    const expectedFull = cloneFixture(full), expectedProjection = cloneFixture(projection);
    full.source.chunk = "changed-returned-source";
    full.source.version = { kind: "baseline" };
    full.content = "changed returned full text";
    if (projection.state !== "present") throw new Error("Real reader interface is required");
    projection.content = "changed returned interface";
    projection.source.sha256 = ZERO_SHA256;
    expect(reader.read(api, "full")).toEqual({ ok: true, data: expectedFull });
    expect(reader.read(api, "public-interface")).toEqual({ ok: true, data: expectedProjection });
    expect(fixture.snapshot).toEqual(original);

    const changed = readerFixture("export function readNewValue(input: string): string;");
    Object.assign(fixture.snapshot, changed.snapshot);
    const next = expectOk(createChunkReader({ snapshot: fixture.snapshot }), "capture changed same-object input");
    expect(reader.read(api, "full")).toEqual({ ok: true, data: expectedFull });
    expect(reader.read(api, "public-interface")).toEqual({ ok: true, data: expectedProjection });
    const fresh = expectOk(next.read(api, "full"), "new reader full bytes");
    expect(fresh.content).toContain("readNewValue"); expect(fresh.content).not.toContain("readValue(");
    expect(fresh.source.sha256).toBe(rawSha256(changed.definitions[1]!.raw));
    expect(fresh.source.sha256).not.toBe(expectedFull.source.sha256);
    fixture.snapshot.documents[0]!.sha256 = ZERO_SHA256;
    const invalid = expectOk(createChunkReader({ snapshot: fixture.snapshot }), "new reader still validates changed source");
    expect(expectFailure(invalid.read(api, "full"), "damaged new reader source").code).toBe("SOURCE_INVALID");
    expect(next.read(api, "full")).toEqual({ ok: true, data: fresh });
  });

  const damages: { name: string; code: Protocol.ErrorCode; issue: string; change(snapshot: Specs.Snapshot): void }[] = [
    { name: "missing source document", code: "SOURCE_MISSING", issue: "SNAPSHOT_DOCUMENT_MISSING", change: (snapshot) => { snapshot.documents = []; } },
    { name: "duplicate source document", code: "SOURCE_INVALID", issue: "SNAPSHOT_DOCUMENT_DUPLICATE", change: (snapshot) => { snapshot.documents.push(cloneFixture(snapshot.documents[0]!)); } },
    { name: "duplicate chunk", code: "SOURCE_INVALID", issue: "SNAPSHOT_CHUNK_DUPLICATE", change: (snapshot) => { snapshot.chunks.push(cloneFixture(snapshot.chunks.find((chunk) => chunk.id === api)!)); } },
    { name: "source identity", code: "SOURCE_INVALID", issue: "CHUNK_SOURCE_INVALID", change: (snapshot) => { snapshot.chunks.find((chunk) => chunk.id === api)!.source.file = "fsd/[FSD]-foreign.md"; } },
    { name: "source hash", code: "SOURCE_INVALID", issue: "CHUNK_SOURCE_MISMATCH", change: (snapshot) => { snapshot.chunks.find((chunk) => chunk.id === api)!.source.sha256 = ZERO_SHA256; } },
    { name: "chunk body", code: "SOURCE_INVALID", issue: "CHUNK_SOURCE_MISMATCH", change: (snapshot) => { snapshot.chunks.find((chunk) => chunk.id === api)!.content += "unrecorded text"; } },
    { name: "document hash", code: "SOURCE_INVALID", issue: "DOCUMENT_IDENTITY_MISMATCH", change: (snapshot) => { snapshot.documents[0]!.sha256 = ZERO_SHA256; } },
    { name: "document range", code: "SOURCE_INVALID", issue: "DOCUMENT_IDENTITY_MISMATCH", change: (snapshot) => { snapshot.documents[0]!.chunks[1]!.endByte--; } },
    { name: "document range hash", code: "SOURCE_INVALID", issue: "DOCUMENT_IDENTITY_MISMATCH", change: (snapshot) => { snapshot.documents[0]!.chunks[1]!.sha256 = ZERO_SHA256; } },
    { name: "document version", code: "SOURCE_INVALID", issue: "DOCUMENT_VERSION_INVALID", change: (snapshot) => { snapshot.documents[0]!.version = { kind: "baseline" }; } },
    { name: "missing raw chunk", code: "SOURCE_INVALID", issue: "DOCUMENT_CHUNK_MISSING", change: (snapshot) => {
      snapshot.documents[0] = expectOk(parseSpecDocument({ file, version, content: snapshot.chunks[0]!.content }), "parse actual missing API document").document;
    } },
    { name: "duplicate raw marker", code: "SPEC_INVALID", issue: "CHUNK_ID_DUPLICATE", change: (snapshot) => {
      snapshot.documents[0]!.content += "\r\n" + snapshot.chunks.find((chunk) => chunk.id === api)!.content;
      snapshot.documents[0]!.sha256 = rawSha256(snapshot.documents[0]!.content);
    } },
    { name: "duplicate actual interface heading", code: "SPEC_INVALID", issue: "PUBLIC_INTERFACE_DUPLICATE", change: (snapshot) => {
      snapshot.documents[0]!.content = snapshot.documents[0]!.content.replace("### Implementation\r\n", "### 对外接口\r\nsecond\r\n### Implementation\r\n");
      snapshot.documents[0]!.sha256 = rawSha256(snapshot.documents[0]!.content);
    } },
  ];
  it.each(damages)("keeps original failure and source location for $name in both projections", ({ name, code, issue, change }) => {
    const snapshot = readerFixture().snapshot;
    change(snapshot);
    const original = cloneFixture(snapshot), reader = expectOk(createChunkReader({ snapshot }), `reader for ${name}`);
    const full = expectFailure(reader.read(api, "full"), `${name} full`);
    const projected = expectFailure(reader.read(api, "public-interface"), `${name} interface`);
    expect(full).toEqual(readChunk({ snapshot, chunk: api, projection: "full" }));
    expect(projected).toEqual(readChunk({ snapshot, chunk: api, projection: "public-interface" }));
    expect(full.code).toBe(code); expect(projected.code).toBe(code);
    expect(full.details?.issues.map((entry) => entry.code)).toContain(issue);
    expect(projected.details?.issues.map((entry) => entry.code)).toContain(issue);
    expect(full.details?.effect).toBe("none"); expect(snapshot).toEqual(original);
    const expected = cloneFixture(full);
    full.details!.issues[0]!.message = "mutated returned diagnostic";
    expect(reader.read(api, "full")).toEqual(expected);
  });

  it("distinguishes a missing chunk and retains strict ordinary factory input validation", () => {
    const snapshot = readerFixture().snapshot, reader = expectOk(createChunkReader({ snapshot }), "missing chunk reader");
    for (const projection of ["full", "public-interface"] as const) {
      const failed = projection === "full"
        ? expectFailure(reader.read("[FSD]-reader:absent", "full"), "actual missing full chunk")
        : expectFailure(reader.read("[FSD]-reader:absent", "public-interface"), "actual missing interface chunk");
      expect(failed.code).toBe("SOURCE_MISSING");
      expect(failed.details?.issues[0]).toMatchObject({ code: "SNAPSHOT_CHUNK_MISSING", chunk: "[FSD]-reader:absent" });
    }
    const cyclic: { snapshot: unknown } = { snapshot };
    cyclic.snapshot = cyclic;
    for (const input of [{ snapshot, trusted: true }, { snapshot: { ...snapshot, chunks: new Array(1) } }, cyclic]) {
      const failed = expectFailure(createChunkReader(input as Parameters<typeof createChunkReader>[0]), "invalid ordinary reader input");
      expect(failed.code).toBe("USAGE_ERROR");
      expect(failed.details?.issues[0]?.code).toBe("CREATE_CHUNK_READER_INPUT_INVALID");
    }
  });
});

describe("unit_chunk_parser | 已受理的局部正文解析", () => {
  it("两次更新只重算修改块，保留相邻原字节和摘要并更新定位", () => {
    const file = "prd/[PRD]-product.md";
    const version = { kind: "version", id: "v0.2" } as const;
    const ids = ["[PRD]-product", "[PRD]-product:scope"];
    const header = "标题 Ω\r\n";
    const neighbor = "<!-- @id:[PRD]-product:scope -->\r\n## 相邻范围\r\n保留 Ω。";
    const body = (note: string) => "<!-- @id:[PRD]-product -->\r\n## 产品\r\n" + note + "\r\n";
    const baseline = expectOk(parseSpecDocument({ file, version: { kind: "baseline" },
      content: header + body("基线") + neighbor }), "parse inherited file");
    let before = baseline.document;
    for (const changed of [body("第一次增写 🧪"), body("第二次调整 Ω\r\n保留原生换行")]) {
      const content = header + changed + neighbor;
      const expectedDigests = [content, changed];
      const digest = vi.spyOn(Hash.prototype, "update");
      let computed: ReturnType<typeof parseSpecDocument>;
      try {
        computed = parseSpecDocument({ file, version, content,
          selection: { before, changedIds: [ids[0]!], expectedIds: ids } });
        expect(digest.mock.calls.flatMap(([input]: [unknown, ...unknown[]]) =>
          ArrayBuffer.isView(input)
            ? [Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString("utf8")]
            : typeof input === "string" ? [input] : [],
        )).toEqual(expectedDigests);
      } finally {
        digest.mockRestore();
      }
      const parsed = expectOk(computed, "parse selected ranges");
      expect(parsed).toEqual(expectOk(parseSpecDocument({ file, version, content }), "parse full file"));
      expect(parsed.document.chunks[1]?.sha256).toBe(baseline.document.chunks[1]?.sha256);
      expect(parsed.document.chunks[1]?.startByte).toBe(Buffer.byteLength(header + changed, "utf8"));
      expect(parsed.chunks[1]?.startLine).toBe((header + changed).split("\r\n").length);
      expect(parsed.chunks[1]?.content).toBe(neighbor);
      before = parsed.document;
    }
  });

  it("拒绝未闭合围栏吞掉相邻 ID 或修改未经选择的字节", () => {
    const file = "prd/[PRD]-product.md";
    const version = { kind: "version", id: "v0.2" } as const;
    const root = "<!-- @id:[PRD]-product -->\r\n## 产品\r\n";
    const neighbor = "<!-- @id:[PRD]-product:scope -->\r\n## 相邻要求\r\nΩ";
    const before = expectOk(parseSpecDocument({ file, version, content: root + neighbor }), "parse original ranges").document;
    const selection = { before, changedIds: ["[PRD]-product"], expectedIds: ["[PRD]-product", "[PRD]-product:scope"] };
    const swallowed = expectFailure(parseSpecDocument({ file, version,
      content: root + "~~~markdown\r\n" + neighbor, selection }), "unclosed fence");
    expect(swallowed).toMatchObject({ code: "SPEC_INVALID", details: { issues: [expect.objectContaining({
      file, chunk: "[PRD]-product:scope", code: "PARSE_SELECTION_BOUNDARY_MISMATCH",
    })] } });
    const changedNeighbor = expectFailure(parseSpecDocument({ file, version,
      content: root + neighbor.replace("Ω", "β"), selection }), "unselected bytes changed");
    expect(changedNeighbor).toMatchObject({ code: "SOURCE_INVALID", details: { issues: [expect.objectContaining({
      file, chunk: "[PRD]-product:scope", code: "PARSE_SELECTION_CHUNK_MISMATCH",
    })] } });
  });
});
