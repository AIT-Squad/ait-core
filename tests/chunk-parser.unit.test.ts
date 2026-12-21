// [TDD]-chunk_parser:TEST
import { createHash, Hash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createChunkReader, parseSpecDocument, readChunk, readContractOccurrences, readContractSummaryRows, readNamedContractSections,
} from "../src/doc-model/chunk-parser.js";
import { BaselineIndexSchema, hashSnapshot, SpecGraphSchema, type Specs } from "../src/doc-model/schemas.js";
import { saveModel } from "../src/foundation/yaml.js";
import type * as Protocol from "../src/protocol/types.js";
import { readSpecSnapshot } from "../src/specgraph/snapshot.js";
import { makeCompleteSnapshot } from "./fixtures/model-snapshot.js";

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
    { label: "LF", newline: "\n" },
    { label: "CRLF", newline: "\r\n" },
  ])("$label 命名契约保留中文、围栏原文和准确的 UTF-8 范围", ({ newline }) => {
    const prefix = [
      "### 对外接口",
      "独有前置约束 🧪",
      "> #### `Quoted.fake`",
      "    #### `Indented.fake`",
      "",
    ].join(newline);
    const first = [
      "  #### `Specs.readChunk` ####",
      "接口说明 Ω  ",
      "````markdown",
      "#### `Literal.fenced`",
      "```",
      "### 围栏内伪边界",
      "<!-- @id:[FSD]-example -->",
      "````",
      "##### 调用细节",
      "嵌套说明 🧪",
      "",
    ].join(newline);
    const second = [
      "#### `目录.读取`",
      "读取契约正文",
      "~~~~markdown",
      "#### `Literal.tilde`",
      "~~~~",
      "保留尾白  ",
      "",
    ].join(newline);
    const suffix = ["### 独有条款", "独立说明保留完整，末尾没有换行。  "].join(newline);
    const content = prefix + first + second + suffix;
    const bytes = Buffer.from(content, "utf8");
    const sections = expectOk(readNamedContractSections(content), "read named contract sections");
    const firstStart = Buffer.byteLength(prefix, "utf8");
    const secondStart = firstStart + Buffer.byteLength(first, "utf8");
    const secondEnd = secondStart + Buffer.byteLength(second, "utf8");

    expect(sections).toEqual([
      { symbol: "Specs.readChunk", startByte: firstStart, endByte: secondStart },
      { symbol: "目录.读取", startByte: secondStart, endByte: secondEnd },
    ]);
    expect(sections.map(({ startByte, endByte }) => bytes.subarray(startByte, endByte))).toEqual([
      Buffer.from(first, "utf8"),
      Buffer.from(second, "utf8"),
    ]);
    expect(bytes.subarray(0, sections[0]!.startByte)).toEqual(Buffer.from(prefix, "utf8"));
    expect(bytes.subarray(sections[1]!.endByte)).toEqual(Buffer.from(suffix, "utf8"));
  });

  it("实际 chunk 标记结束上一契约，末段延续到 UTF-8 文件末尾", () => {
    const firstMarker = "<!-- @id:[FSD]-catalog:one -->\n";
    const first = "#### `Specs.first`\n第一项。\n";
    const nextMarker = "<!-- @id:[FSD]-catalog:two -->\n相邻来源独有条款。\n";
    const second = "##### `Specs.second`\n最后一项 🧪  ";
    const content = firstMarker + first + nextMarker + second;
    const firstStart = Buffer.byteLength(firstMarker, "utf8");
    const firstEnd = Buffer.byteLength(firstMarker + first, "utf8");
    const secondStart = Buffer.byteLength(firstMarker + first + nextMarker, "utf8");

    expect(expectOk(readNamedContractSections(content), "read adjacent contracts")).toEqual([
      { symbol: "Specs.first", startByte: firstStart, endByte: firstEnd },
      { symbol: "Specs.second", startByte: secondStart, endByte: Buffer.byteLength(content, "utf8") },
    ]);
  });

  it.each([
    { label: "LF", newline: "\n" },
    { label: "CRLF", newline: "\r\n" },
  ])("$label 从真实声明按原顺序和 UTF-8 字节读取命令、重载及限定类型", ({ newline }) => {
    const fixed = ["#### `codegen prepare`", "固定子命令说明 Ω。", ""].join(newline);
    const commandPath = "| 命令路径 | `codegen prepare` |";
    const prepare = "`ait codegen prepare <ownerChunkId> --version <v>`";
    const prepareWithMode = "`ait.cmd codegen prepare <ownerChunkId> --content-mode model`";
    const verify = ["#### `ait codegen verify --version <v>`", "核验本版回执。", ""].join(newline);
    const factory = [
      "#### `Specs.createChunkReader(input: { snapshot: Specs.Snapshot }): Protocol.Result<Specs.ChunkReader>`",
      "在当前组装中复用读取器 🧪。  ",
      "",
    ].join(newline);
    const full = '`Specs.readChunk(input: { chunk: Protocol.ChunkId; projection: "full" }): Protocol.Result<Specs.ChunkText>`';
    const projected = '`Specs.readChunk(input: { chunk: Protocol.ChunkId; projection: "public-interface" }): Protocol.Result<Specs.InterfaceText>`';
    const interfaceText = '| `doc_model_schemas.Specs.InterfaceText`（别名：`Specs.InterfaceText`、`接口.正文`） | ``type InterfaceText = { state: "empty" } \\| { state: `present` };`` | 读取状态 \\| 中文 |';
    const chunkText = '| `doc_model_schemas.Specs.ChunkText` (aliases: `Specs.ChunkText`) | `interface ChunkText { content: string; }` | 含原字节 |';
    const chunkRange = '| `doc_model_schemas.Specs.ChunkRange` (alias: `Specs.ChunkRange`) | `interface ChunkRange { startByte: number; endByte: number; }` | 字节范围 |';
    const last = ["#### `Specs.parseSpecDocument(input: ParseInput): Protocol.Result<Specs.ParsedSpecDocument>`", "最后一项，无末尾换行。  "].join(newline);
    const content = [
      "<!-- @id:[FSD]-catalog:contracts -->",
      "### CLI 命令",
      "前置说明 汉字 🧪",
      fixed + "##### 参数约束",
      "按属主取得源文档。",
      "#### 调用规约",
      "| 项目 | 规约 |",
      "| --- | --- |",
      commandPath,
      `| CLI 用法 | ${prepare} 或 ${prepareWithMode} |`,
      "| 命令示例 | `ait codegen receipt --version <v>` |",
      verify + "### 对外接口",
      factory + "##### 调用细节",
      "读取器归本次组装使用。",
      "#### 调用签名",
      "| 项目 | 规约 |",
      "| --- | --- |",
      `| 返回重载 | ${full} 或 ${projected} |`,
      "| 调用示例 | `Specs.readChunk(input)` |",
      "#### 类型区段",
      "| 类型身份 | 完整声明 | 语义 |",
      "| --- | --- | --- |",
      interfaceText,
      chunkText,
      chunkRange,
      '| `Specs.截断类型` | `type 截断类型 =` | 省略声明 |',
      "<!-- @id:[FSD]-catalog:next -->",
      "相邻 chunk 说明。",
      last,
    ].join(newline);
    const expected = [
      ["command", "codegen prepare", [], fixed],
      ["command", "codegen prepare", [], commandPath + newline],
      ["command", "codegen prepare", [], prepare],
      ["command", "codegen prepare", [], prepareWithMode],
      ["command", "codegen verify", [], verify],
      ["signature", "Specs.createChunkReader", [], factory],
      ["signature", "Specs.readChunk", [], full],
      ["signature", "Specs.readChunk", [], projected],
      ["type", "doc_model_schemas.Specs.InterfaceText", ["Specs.InterfaceText", "接口.正文"], interfaceText + newline],
      ["type", "doc_model_schemas.Specs.ChunkText", ["Specs.ChunkText"], chunkText + newline],
      ["type", "doc_model_schemas.Specs.ChunkRange", ["Specs.ChunkRange"], chunkRange + newline],
      ["signature", "Specs.parseSpecDocument", [], last],
    ] as const;
    const bytes = Buffer.from(content, "utf8");
    const occurrences = expectOk(readContractOccurrences(content), "read declared contracts");
    expect(occurrences).toEqual(expected.map(([kind, symbol, aliases, raw]) => {
      const rawBytes = Buffer.from(raw, "utf8");
      const startByte = bytes.indexOf(rawBytes);
      expect(startByte).toBeGreaterThanOrEqual(0);
      expect(bytes.lastIndexOf(rawBytes)).toBe(startByte);
      return { kind, symbol, aliases, startByte, endByte: startByte + rawBytes.length };
    }));
    expect(occurrences.map(({ startByte, endByte }) => bytes.subarray(startByte, endByte))).toEqual(
      expected.map(([, , , raw]) => Buffer.from(raw, "utf8")),
    );
  });

  it("过滤假标题、调用、函数体与截断签名，真实 chunk 截断上一区段", () => {
    const before = [
      "<!-- @id:[FSD]-catalog:one -->",
      "### 对外接口",
      "> #### `Specs.readChunk(input: Input): Output`",
      "    #### `Specs.readChunk(input: Input): Output`",
      "~~~~markdown",
      "#### `Specs.readChunk(input: Input): Output`",
      "<!-- @id:[FSD]-catalog:fake -->",
      "~~~~",
      "#### CLI 示例",
      "##### `ait codegen prepare <ownerChunkId>`",
      "#### 函数示例",
      "##### `Specs.readChunk(input: Input): Output`",
      "#### `Specs.readChunk(input)`",
      "#### `Specs.readChunk(input: { chunk: Protocol.ChunkId): Output`",
      "#### `Specs.readChunk(input: Input): Protocol.Result<`",
      "#### `Specs.readChunk(input: Input): Output { return input; }`",
      "",
    ].join("\n");
    const first = "#### `Specs.readChunk(input: Input): Output`\n真实声明。\n";
    const next = "<!-- @id:[FSD]-catalog:two -->\n相邻块正文。";
    const content = before + first + next;
    expect(expectOk(readContractOccurrences(content), "ignore non-declarations")).toEqual([{
      symbol: "Specs.readChunk",
      kind: "signature",
      aliases: [],
      startByte: Buffer.byteLength(before, "utf8"),
      endByte: Buffer.byteLength(before + first, "utf8"),
    }]);
  });

  it("限定名标题下无显式别名的独立导出声明保留短名及完整原区间", () => {
    const prefix = "<!-- @id:[FSD]-catalog:display -->\r\n### 对外接口\r\n";
    const heading = "#### `Display.width`\r\n";
    const declaration = "export function width(input: number): number;\r\n";
    const suffix = "### 后续\r\n正文。";
    const content = prefix + heading + declaration + suffix;
    const bytes = Buffer.from(content, "utf8");
    const startByte = Buffer.byteLength(prefix, "utf8");
    const endByte = startByte + Buffer.byteLength(heading + declaration, "utf8");

    const occurrences = expectOk(readContractOccurrences(content), "read short name under qualified heading");
    expect(occurrences).toEqual([{
      kind: "signature",
      symbol: "width",
      aliases: [],
      startByte,
      endByte,
    }]);
    expect(bytes.subarray(startByte, endByte)).toEqual(Buffer.from(heading + declaration, "utf8"));
  });

  it.each([
    { label: "LF", newline: "\n" },
    { label: "CRLF", newline: "\r\n" },
  ])("$label 交错注释和列表围栏时保留重复标题与公开声明的原始区间", ({ newline }) => {
    const title = "`Lookup.read`（显式别名：`Lookup.open`、`目录.读取`）";
    const heading = `#### ${title} ####` + newline;
    const hidden = [
      "<!-- 隐藏说明 Ω",
      "~~~~markdown",
      "### 对外接口",
      "#### `Lookup.commented(input: Input): Output`",
      "-->",
      "- ````markdown",
      "  <!-- 围栏中未闭合的注释",
      "  ```",
      "  ### 对外接口",
      "  #### `Lookup.fenced(input: Input): Output`",
      "  ````",
      "",
    ].join(newline);
    const readByKey = [
      "function read(",
      "  input: { key: string; bounds: { limit: number } },",
      '): Result<{ found: string }, { code: "SOURCE_MISSING" | "SPEC_INVALID" }>;',
      "",
    ].join(newline);
    const readById = [
      "function read(input: { id: number }):",
      '  Result<{ found: number }, { error: { code: "SOURCE_MISSING" | "USAGE_ERROR" } }>;',
      "",
    ].join(newline);
    const implementation = [
      "function read(input: { key: string } | { id: number }): Result<unknown, Failure> {",
      "  return executeLookup(input);",
      "}",
      "Lookup.read(input)",
      "",
    ].join(newline);
    const failure = [
      "export type LookupFailure =",
      '  | { error: { code: "SOURCE_MISSING"; source: { file: string } } }',
      '  | { error: { code: "SPEC_INVALID" | "USAGE_ERROR" } };',
      "",
    ].join(newline);
    const detail = "##### 错误类型" + newline + failure;
    const first = heading + hidden + readByKey + readById + implementation + detail;
    const second = heading + [
      "function read(input: { all: true }): Result<string[], LookupFailure>;",
      "读取全部数据。  ",
      "",
    ].join(newline);
    const api = "### 对外接口" + newline + first + second;
    const last = ["### `Lookup.close(): void`", "关闭目录，末行无换行 🧪  "].join(newline);
    const content = "<!-- @id:[FSD]-catalog:main -->" + newline + api
      + "<!-- @id:[FSD]-catalog:next -->" + newline + last;
    const bytes = Buffer.from(content, "utf8");
    const range = (raw: string) => {
      const rawBytes = Buffer.from(raw, "utf8");
      const startByte = bytes.indexOf(rawBytes);
      expect(startByte).toBeGreaterThanOrEqual(0);
      expect(bytes.lastIndexOf(rawBytes)).toBe(startByte);
      return { startByte, endByte: startByte + rawBytes.length };
    };

    const aliases = ["Lookup.open", "目录.读取"];
    const occurrences = expectOk(readContractOccurrences(content), "read real overloads and error type");
    expect(occurrences).toEqual([
      { kind: "signature", symbol: "Lookup.read", aliases, ...range(readByKey) },
      { kind: "signature", symbol: "Lookup.read", aliases, ...range(readById) },
      { kind: "type", symbol: "LookupFailure", aliases: [], ...range(failure) },
      { kind: "signature", symbol: "Lookup.read", aliases, ...range(second) },
      { kind: "signature", symbol: "Lookup.close", aliases: [], ...range(last) },
    ]);
    expect(occurrences.map(({ startByte, endByte }) => bytes.subarray(startByte, endByte))).toEqual(
      [readByKey, readById, failure, second, last].map((raw) => Buffer.from(raw, "utf8")),
    );

    const selected = expectOk(readContractOccurrences(content, { includeSections: true }), "read real Markdown sections");
    expect(selected.filter(({ kind }) => kind !== "section")).toEqual(occurrences);
    const sections = selected.filter(({ kind }) => kind === "section");
    expect(sections).toEqual([
      { kind: "section", title: "对外接口", level: 3, ...range(api) },
      { kind: "section", title, level: 4, ...range(first) },
      { kind: "section", title: "错误类型", level: 5, ...range(detail) },
      { kind: "section", title, level: 4, ...range(second) },
      { kind: "section", title: "`Lookup.close(): void`", level: 3, ...range(last) },
    ]);
    expect(sections.map(({ startByte, endByte }) => bytes.subarray(startByte, endByte))).toEqual(
      [api, first, detail, second, last].map((raw) => Buffer.from(raw, "utf8")),
    );
  });

  it("交错注释和列表围栏中的规约表不影响后续真实行", () => {
    const columns = "| 具体 API | 参数与缺省语义 | 结果、前置及副作用 |";
    const alignment = "| :--- | ---: | :---: |";
    const parameters = "接收 `key`，省略时使用默认键 🧪。";
    const results = "返回对应条目，无写入。";
    const row = (symbol: string) => `| \`${symbol}\` | ${parameters} | ${results} |`;
    const prefix = [
      "### 调用规约",
      "<!-- 隐藏规约",
      "~~~~markdown",
      columns,
      alignment,
      row("Lookup.commented"),
      "-->",
      "1. ```markdown",
      "   <!-- 围栏中未闭合的注释",
      `   ${columns}`,
      `   ${alignment}`,
      `   ${row("Lookup.fenced")}`,
      "   ```",
      "### 调用规约",
      columns,
      alignment,
      "",
    ].join("\r\n");
    const visible = row("目录.读取");
    const markdown = prefix + visible;
    const bytes = Buffer.from(markdown, "utf8");
    const rows = expectOk(readContractSummaryRows(markdown), "read visible contract summary after comment and fence");
    expect(rows).toEqual([{
      symbol: "目录.读取",
      body: `${parameters}\n${results}`,
      startByte: Buffer.byteLength(prefix, "utf8"),
      endByte: bytes.length,
    }]);
    expect(rows.map(({ startByte, endByte }) => bytes.subarray(startByte, endByte))).toEqual([Buffer.from(visible, "utf8")]);
  });

  it("一参数旧入口保留冻结原文的结果形状及字节区间", () => {
    const content = "<!-- @id:[FSD]-catalog:legacy -->\r\n### 对外接口\r\n"
      + "#### `Specs.readChunk`\r\n接口正文 Ω  \r\n"
      + "#### `ait codegen verify --version <v>`\r\n新版命令。\r\n<!-- @id:[FSD]-catalog:next -->\r\n"
      + "##### `目录.读取`\r\n末项 🧪  ";
    const bytes = Buffer.from(content, "utf8");
    const legacy = expectOk(readNamedContractSections(content), "read frozen legacy sections");
    expect(legacy).toEqual([
      { symbol: "Specs.readChunk", startByte: 53, endByte: 96 },
      { symbol: "目录.读取", startByte: 187, endByte: 223 },
    ]);
    expect(legacy.map(({ startByte, endByte }) => bytes.subarray(startByte, endByte).toString("utf8"))).toEqual([
      "#### `Specs.readChunk`\r\n接口正文 Ω  \r\n",
      "##### `目录.读取`\r\n末项 🧪  ",
    ]);
    expect(expectOk(readContractOccurrences(content), "read current declaration in frozen Markdown")).toEqual([
      { symbol: "codegen verify", kind: "command", aliases: [], startByte: 96, endByte: 154 },
    ]);
  });

  it.each([
    { label: "LF", newline: "\n" },
    { label: "CRLF", newline: "\r\n" },
  ])("$label 调用规约按行保留限定名、正文和原始 UTF-8 范围", ({ newline }) => {
    const prefix = [
      "### 调用规约",
      "多接口共享参数，保留中文和多字节字符 🧪。",
      "",
      "| 具体 API | 参数与缺省语义 | 结果、前置及副作用 |",
      "| :--- | ---: | :---: |",
      "",
    ].join(newline);
    const sharedParameters = '接收 `mode: "快" | "慢"`，省略时取 `"快"`。';
    const sharedResults = "返回计数 \\| 命中说明，不修改目录。";
    const sharedRow = '| `目录.读取` / `Lookup.find`, `Lookup.byId`、`Lookup.byName`'
      + ` |  ${sharedParameters}  | ${sharedResults} |  `;
    const betweenRows = [
      "",
      "",
      "Return values and side effects | Callable name | Arguments and default semantics",
      "---: | :---: | :---",
      "",
    ].join(newline);
    const singleParameters = "接收 `key`，省略时取空串。";
    const singleResults = "仅在命中时返回缓存值；读取不修改缓存。";
    const singleRow = `${singleResults}  | \`Cache.lookup\` |  ${singleParameters}  `;
    const markdown = prefix + sharedRow + betweenRows + singleRow;
    const bytes = Buffer.from(markdown, "utf8");
    const rows = expectOk(readContractSummaryRows(markdown), "read call-summary rows");
    const sharedStart = Buffer.byteLength(prefix, "utf8");
    const singleStart = Buffer.byteLength(prefix + sharedRow + betweenRows, "utf8");

    expect(rows).toEqual([
      ...["目录.读取", "Lookup.find", "Lookup.byId", "Lookup.byName"].map((symbol) => ({
        symbol,
        body: `${sharedParameters}\n${sharedResults}`,
        startByte: sharedStart,
        endByte: sharedStart + Buffer.byteLength(sharedRow + newline, "utf8"),
      })),
      {
        symbol: "Cache.lookup",
        body: `${singleParameters}\n${singleResults}`,
        startByte: singleStart,
        endByte: bytes.length,
      },
    ]);
    expect(rows.map(({ startByte, endByte }) => bytes.subarray(startByte, endByte).toString("utf8")))
      .toEqual([sharedRow + newline, sharedRow + newline, sharedRow + newline, sharedRow + newline, singleRow]);
  });

  it("忽略缺项、无关表、代码、注释、引文、示例和测试反例", () => {
    const columns = "| 具体 API | 参数与缺省语义 | 结果、前置及副作用 |";
    const alignment = "| --- | --- | --- |";
    const complete = [columns, alignment, "| `Lookup.find` | 接收 `key`，省略取默认项。 | 返回查询结果，无写入。 |"];
    const excluded = [
      { label: "缺结果单元格", lines: [columns, alignment, "| `Lookup.find` | 接收 `key`，省略取默认项。 |"] },
      { label: "缺参数正文", lines: [columns, alignment, "| `Lookup.find` | 待补充 | 返回查询结果，无写入。 |"] },
      { label: "无关表头", lines: ["| 具体 API | 参数与缺省语义 | 备注 |", ...complete.slice(1)] },
      { label: "对齐行不合法", lines: [columns, "| --- | broken | --- |", complete[2]!] },
      { label: "普通调用", lines: [columns, alignment, "| `Lookup.find(key)` | 接收 `key`，省略取默认项。 | 返回查询结果，无写入。 |"] },
      { label: "调用示例下的子节", lines: ["## 调用示例", "### 最小请求", ...complete] },
      { label: "测试反例说明", lines: ["测试反例：", "", ...complete] },
      { label: "代码围栏内的表", lines: ["````markdown", "```", ...complete, "````"] },
      { label: "缩进代码内的表", lines: complete.map((line) => `    ${line}`) },
      { label: "注释内的表", lines: ["<!--", ...complete, "-->"] },
      { label: "参数只在注释中", lines: [columns, alignment, "| `Lookup.find` | <!-- 接收 `key`。 --> | 返回查询结果，无写入。 |"] },
      { label: "引文内的表", lines: complete.map((line) => `> ${line}`) },
    ];
    for (const { label, lines } of excluded) {
      expect(expectOk(readContractSummaryRows(lines.join("\n")), label), label).toEqual([]);
    }
  });

  it("只描述调用方自己的传参和返回消费时不产生规约行", () => {
    const markdown = [
      "| 具体 API | 参数与缺省语义 | 结果、前置及副作用 |",
      "| --- | --- | --- |",
      "| `Lookup.find` | 本模块只传入 `key`。 | 本模块读取命中项。 |",
      "| `Lookup.scan` | 本调用方只向提供方传入 `limit=1`。 | 本调用方仅取返回的第一项。 |",
    ].join("\n");
    expect(expectOk(readContractSummaryRows(markdown), "caller-local selection only")).toEqual([]);

    const parameters = "本调用方只向提供方传入 `limit=1`；所有调用方必须传入 `limit`，无缺省值。";
    const results = "返回至多 `limit` 条记录，无写入。";
    const mixedRow = `| \`Lookup.scan\` | ${parameters} | ${results} |`;
    const prefix = markdown + "\n";
    const expanded = prefix + mixedRow;
    expect(expectOk(readContractSummaryRows(expanded), "caller selection alongside an API requirement")).toEqual([{
      symbol: "Lookup.scan",
      body: `${parameters}\n${results}`,
      startByte: Buffer.byteLength(prefix, "utf8"),
      endByte: Buffer.byteLength(expanded, "utf8"),
    }]);
  });

  it("调用规约只增加归属证据，原有声明与章节选源保留原语义", () => {
    const original = [
      "### 对外接口",
      "#### `Lookup.find`",
      "`Lookup.find(input: FindInput): FindResult`",
      "### 调用规约",
      "",
    ].join("\n");
    const expanded = original + [
      "| 具体 API | 参数与缺省语义 | 结果、前置及副作用 |",
      "| --- | --- | --- |",
      "| `Lookup.find` / `Lookup.scan` | 参数 `key` 可选，缺省取空串。 | 返回结果及计数，无写入。 |",
    ].join("\n");
    const expectedDeclarations = expectOk(readContractOccurrences(original), "original declarations");
    expect(expectedDeclarations).toMatchObject([{ kind: "signature", symbol: "Lookup.find" }]);
    expect(expectOk(readContractOccurrences(expanded), "declarations with summary")).toEqual(expectedDeclarations);
    const expectedNamedSections = expectOk(readNamedContractSections(original), "original named sections");
    expect(expectedNamedSections).toMatchObject([{ symbol: "Lookup.find" }]);
    expect(expectOk(readNamedContractSections(expanded), "named sections with summary")).toEqual(expectedNamedSections);
    const expectedSections = expectOk(readContractOccurrences(original, { includeSections: true }), "original section selection");
    expect(expectOk(readContractOccurrences(expanded, { includeSections: true }), "section selection with summary"))
      .toEqual(expectedSections.map((selection) => selection.kind === "section" && selection.title === "调用规约"
        ? { ...selection, endByte: Buffer.byteLength(expanded, "utf8") }
        : selection));
    expect(expectOk(readContractSummaryRows(expanded), "separate ownership rows").map(({ symbol }) => symbol))
      .toEqual(["Lookup.find", "Lookup.scan"]);
  });

  it("调用规约读取沿用普通输入和 UTF-8 错误定位", () => {
    const missingText = expectFailure(readContractSummaryRows(null as unknown as string), "invalid summary input");
    expect(missingText).toMatchObject({ code: "USAGE_ERROR", details: { effect: "none", issues: [
      expect.objectContaining({ field: "content" }),
    ] } });
    const malformed = expectFailure(readContractSummaryRows("标题 Ω\r\n错误：\ud800"), "invalid summary UTF-8");
    expect(malformed).toMatchObject({ code: "SPEC_INVALID", details: { effect: "none", issues: [
      expect.objectContaining({ code: "SPEC_UTF8_INVALID", field: "content", line: 2 }),
    ] } });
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
