import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";

import { parseSpecDocument, readChunk } from "../src/doc-model/chunk-parser.js";
import { hashSnapshot, materializeSpecStorage, type Specs } from "../src/doc-model/schemas.js";
import { commitWriteSet } from "../src/foundation/io.js";
import type { ProjectContext, Result, VersionRef } from "../src/protocol/types.js";
import { emptySpecState, readStoredGraph } from "../src/specgraph/graph-model.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";

const TEST_FILE = fileURLToPath(import.meta.url);
const UNIT_TEST_FILE = path.join(path.dirname(TEST_FILE), "protocol-types.unit.test.ts");
const REPOSITORY_ROOT = path.resolve(path.dirname(TEST_FILE), "..");
const SOURCE_ROOT = path.join(REPOSITORY_ROOT, "src");
const PROTOCOL_FILE = path.join(SOURCE_ROOT, "protocol", "types.ts");
const TEMPORARY_ROOT = path.resolve(os.tmpdir());
const FIXTURE_PREFIX = "ait-protocol-consumer-";

const fixtureDirectories = new Set<string>();

interface Compilation {
  consumerFile: string;
  diagnostics: readonly ts.Diagnostic[];
  program: ts.Program;
  directory: string;
}

function createFixtureDirectory(): string {
  const directory = fs.mkdtempSync(path.join(TEMPORARY_ROOT, FIXTURE_PREFIX));
  fixtureDirectories.add(directory);
  return directory;
}

function cleanFixtureDirectory(directory: string): void {
  const resolved = path.resolve(directory);
  const relative = path.relative(TEMPORARY_ROOT, resolved);
  const isInsideTemporaryRoot =
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative);

  if (
    !fixtureDirectories.has(directory) ||
    !isInsideTemporaryRoot ||
    !path.basename(resolved).startsWith(FIXTURE_PREFIX)
  ) {
    throw new Error(`Refusing to clean an unowned protocol fixture: ${directory}`);
  }

  fs.rmSync(resolved, { recursive: true, force: true });
  fixtureDirectories.delete(directory);
}

function compileConsumer(source: string): Compilation {
  const directory = createFixtureDirectory();
  const consumerFile = path.join(directory, "consumer.ts");

  fs.writeFileSync(
    path.join(directory, "package.json"),
    '{"type":"module"}\n',
    "utf8",
  );
  fs.writeFileSync(consumerFile, source, "utf8");

  const options: ts.CompilerOptions = {
    baseUrl: REPOSITORY_ROOT,
    exactOptionalPropertyTypes: true,
    forceConsistentCasingInFileNames: true,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    noEmit: true,
    noUncheckedIndexedAccess: true,
    paths: {
      "foundation-under-test": ["src/foundation/types.ts"],
      "protocol-under-test": ["src/protocol/types.ts"],
      "specs-under-test": ["src/doc-model/schemas.ts"],
    },
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
    typeRoots: [path.join(REPOSITORY_ROOT, "node_modules", "@types")],
    types: ["node"],
  };
  const program = ts.createProgram({ rootNames: [consumerFile], options });

  return {
    consumerFile,
    diagnostics: ts.getPreEmitDiagnostics(program),
    program,
    directory,
  };
}

function formatDiagnostics(diagnostics: readonly ts.Diagnostic[]): string {
  return diagnostics
    .map((diagnostic) => {
      const message = ts.flattenDiagnosticMessageText(
        diagnostic.messageText,
        "\n",
      );
      if (!diagnostic.file || diagnostic.start === undefined) {
        return `TS${diagnostic.code}: ${message}`;
      }

      const position = diagnostic.file.getLineAndCharacterOfPosition(
        diagnostic.start,
      );
      return `${diagnostic.file.fileName}:${position.line + 1}:${position.character + 1} TS${diagnostic.code}: ${message}`;
    })
    .join("\n");
}

function repositorySourceFiles(program: ts.Program): string[] {
  const sourcePrefix = `${path.resolve(SOURCE_ROOT).toLowerCase()}${path.sep}`;

  return program
    .getSourceFiles()
    .map((sourceFile) => path.resolve(sourceFile.fileName))
    .filter((file) => file.toLowerCase().startsWith(sourcePrefix))
    .map((file) => path.relative(REPOSITORY_ROOT, file).replaceAll("\\", "/"))
    .sort();
}

function parseTypeScriptFile(file: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    fs.readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
}

function collectDisabledTestCalls(sourceFile: ts.SourceFile): string[] {
  const disabled: string[] = [];

  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ["only", "skip", "todo"].includes(node.expression.name.text)
    ) {
      const position = sourceFile.getLineAndCharacterOfPosition(node.getStart());
      disabled.push(
        `${node.expression.name.text}@${position.line + 1}:${position.character + 1}`,
      );
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return disabled;
}

function graphData<T>(result: Result<T>, operation: string): T {
  if (!result.ok) throw new Error(operation + " (" + result.code + "): " + result.error);
  return result.data;
}

function protocolDocument(
  version: VersionRef,
  file: string,
  parts: readonly { id: string; role: Specs.Chunk["role"]; title: string; body?: string }[],
): { document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } {
  const content = parts.map(({ id, title, body }) =>
    ["<!-- @id:" + id + " -->", "## " + title, "", body ?? "Retain the declared protocol facts.", "", ""].join("\n"),
  ).join("");
  const parsed = graphData(parseSpecDocument({ file, version, content }), "parse " + file);
  const [layer] = parsed.document.file.split("/", 1);
  if (layer !== "prd" && layer !== "fsd" && layer !== "tdd") {
    throw new Error("Unexpected protocol fixture layer: " + parsed.document.file);
  }
  const root = parts[0]?.id;
  return {
    document: parsed.document,
    chunks: parsed.chunks.map((chunk, index) => {
      const part = parts[index];
      if (!part || root === undefined || chunk.id !== part.id) throw new Error("Unexpected protocol fixture chunk");
      return { ...chunk, file: parsed.document.file, layer, role: part.role, containingChunk: part.role === "root" ? null : root };
    }),
  };
}

afterEach(() => {
  for (const directory of [...fixtureDirectories]) {
    cleanFixtureDirectory(directory);
  }
});

function testGroups(sourceFile: ts.SourceFile): string[] {
  return sourceFile.statements
    .filter(ts.isExpressionStatement)
    .map((statement) => statement.expression)
    .filter(ts.isCallExpression)
    .filter(
      (call) =>
        ts.isIdentifier(call.expression) && call.expression.text === "describe",
    )
    .map((call) => call.arguments[0])
    .filter(
      (argument): argument is ts.StringLiteral =>
        argument !== undefined && ts.isStringLiteral(argument),
    )
    .map((argument) => argument.text);
}

describe("quality_protocol_tests", () => {
  it("keeps module, quality, and independently owned unit tests enabled", () => {
    const moduleSource = parseTypeScriptFile(TEST_FILE);
    const unitSource = parseTypeScriptFile(UNIT_TEST_FILE);

    expect(testGroups(moduleSource)).toEqual([
      "quality_protocol_tests",
      "module_protocol_protocol_tests",
    ]);
    expect(testGroups(unitSource)).toEqual(["unit_protocol_types"]);
    expect(collectDisabledTestCalls(moduleSource)).toEqual([]);
    expect(collectDisabledTestCalls(unitSource)).toEqual([]);
  });

  it("uses the real compiler, resolves only the protocol source, and cleans its owned fixture", () => {
    const compilation = compileConsumer(`
      import type { Result, Source } from "protocol-under-test";

      declare const result: Result<Source>;
      const selected = result.ok ? result.data.chunk : result.code;
      void selected;
    `);

    expect(
      compilation.diagnostics,
      formatDiagnostics(compilation.diagnostics),
    ).toHaveLength(0);
    expect(repositorySourceFiles(compilation.program)).toEqual([
      "src/protocol/types.ts",
    ]);
    expect(fs.existsSync(compilation.directory)).toBe(true);

    cleanFixtureDirectory(compilation.directory);

    expect(fs.existsSync(compilation.directory)).toBe(false);
  });

  it("has no reverse module edge or import-time action", () => {
    const protocolSource = parseTypeScriptFile(PROTOCOL_FILE);
    const moduleEdges = protocolSource.statements.filter(
      (statement) =>
        ts.isImportDeclaration(statement) ||
        (ts.isExportDeclaration(statement) &&
          statement.moduleSpecifier !== undefined),
    );
    const runtimeStatements = protocolSource.statements.filter(
      (statement) =>
        !ts.isInterfaceDeclaration(statement) &&
        !ts.isTypeAliasDeclaration(statement),
    );

    expect(moduleEdges).toEqual([]);
    expect(runtimeStatements).toEqual([]);
  });
});

describe("module_protocol_protocol_tests", () => {
  it("compiles normal file protocols with explicit roots and byte values", () => {
    const compilation = compileConsumer(`
      import type { Before, CommitResult, FileState, JsonValue, NormalizedPath,
        PathScope, Write, WriteSet } from "foundation-under-test";
      import type { Issue, ProjectContext } from "protocol-under-test";

      const project: ProjectContext = { cwd: "D:/Research/ait-core",
        docsRoot: "D:/Research/ait-core/project-docs/docs",
        metaRoot: "D:/Research/ait-core/project-docs/.meta" };
      const scope: PathScope = { root: project.cwd, allowRoot: false, directoryMode: 0o755 };
      const target: NormalizedPath = { absolute: project.cwd + "/tests/one.ts",
        relative: "tests/one.ts", identity: "tests/one.ts" };
      const issue: Issue = { code: "READ_FAILED", message: "access denied", severity: "block" };
      const bytes = new Uint8Array([0, 255, 128]);
      const states: FileState[] = [
        { state: "loaded", bytes, sha256: "a".repeat(64) },
        { state: "loaded", bytes: new Uint8Array(), sha256: "b".repeat(64) },
        { state: "absent" }, { state: "unreadable", issue },
      ];
      const before: Before = { state: "loaded", sha256: "a".repeat(64) };
      const writes: WriteSet = { scope, changes: [
        { path: target.relative, before, action: "write", bytes, afterMode: 0o644 },
        { path: "tests/old.ts", before: { state: "absent" }, action: "delete" },
      ] };
      const committed: CommitResult = { changed: [target.relative], afterFingerprint: "c".repeat(64) };
      const json: JsonValue = { request: "完整原始请求", values: [null, false, 0, "", { paths: [] }] };
      function summarize(state: FileState): string {
        if (state.state === "loaded") return state.sha256 + ":" + state.bytes.byteLength;
        if (state.state === "unreadable") return state.issue.message;
        return state.state;
      }
      function content(change: Write): Uint8Array | null {
        return change.action === "write" ? change.bytes : null;
      }
      void states.map(summarize); void writes.changes.map(content); void committed; void json;
    `);
    expect(
      compilation.diagnostics,
      formatDiagnostics(compilation.diagnostics),
    ).toHaveLength(0);
    expect(repositorySourceFiles(compilation.program)).toEqual([
      "src/foundation/types.ts",
      "src/protocol/types.ts",
    ]);
  });

  it("composes complete Specs snapshots, semantic history, and finite proposals", () => {
    const compilation = compileConsumer(`
      import type { Specs } from "specs-under-test";
      import type { WriteSet } from "foundation-under-test";
      import type { ProjectContext, Source, VersionRef } from "protocol-under-test";

      const version: VersionRef = { kind: "version", id: "v0.22" };
      const project: ProjectContext = { cwd: "D:/Research/ait-core",
        docsRoot: "D:/Research/ait-core/project-docs/docs",
        metaRoot: "D:/Research/ait-core/project-docs/.meta" };
      const file = "tdd/[TDD]-one.md";
      const revision = "a".repeat(64);
      const content = ["<!-- @id:[TDD]-one -->", "# One", ""].join(String.fromCharCode(10));
      const source: Source = { file, chunk: "[TDD]-one", version, sha256: revision };
      const range: Specs.ChunkRange = { id: source.chunk, startByte: 0,
        endByte: new TextEncoder().encode(content).byteLength, sha256: revision };
      const reference: Specs.ChunkSourceRef = { file, documentSha256: revision, range };
      const snapshot: Specs.Snapshot = {
        profile: "spec-evolution/1", project, version, revision,
        chunks: [{ id: source.chunk, file, layer: "tdd", title: "One", content,
          source, summary: null, startLine: 1, containingChunk: null, role: "root" }],
        documents: [{ file, version, content, sha256: revision, headerEndByte: 0, chunks: [range] }],
        edges: [], artifacts: [{ tdd: file, owner: source.chunk, target: "src/one.ts" }],
        testCoverage: [], interfaceExports: [], dependencyUses: [],
        retiring: [{ id: "old-source", sourceRevision: revision, roots: [source.chunk],
          chunks: [], documents: [], edges: [], artifacts: [], testCoverage: [],
          interfaceExports: [], dependencyUses: [], reason: "old responsibility was removed",
          obligations: [{ owner: source.chunk, target: "src/old.ts", evidenceId: null }] }],
        continuation: { protocol: "spec-continuation/1", origins: [], resolutions: [] },
      };
      const changes: Specs.ChangeSet = {
        decisions: [{ id: source.chunk, action: "modify", before: reference,
          content, reason: "retain the full file design" }],
        graph: { nodes: { set: [], remove: [] }, add: [], remove: [],
          artifactBindings: { set: [], removeOwners: [] },
          testCoverage: { set: [], removeTests: [] },
          interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } },
      };
      declare const policy: Specs.ValidationPolicy;
      const history: Specs.ChangeHistory = { protocol: "spec-change/1", basedOnRevision: revision,
        batches: [{ id: "semantic-change", baseRevision: revision, changes,
          validation: { stage: "tdd", required: [source.chunk], pendingAllowed: false, policy },
          candidateSemanticRevision: revision, reportFingerprint: revision }] };
      const storage: Specs.StorageSnapshot = {
        protocol: "spec-storage/1", project,
        layout: { view: { version, documentsRoot: "project-docs/versions/v0.22",
          graphPath: "project-docs/versions/v0.22/graph.yaml",
          indexPath: "project-docs/versions/v0.22/index.yaml",
          historyPath: "project-docs/versions/v0.22/changes.json", migrationPath: null,
          retiringPath: "project-docs/versions/v0.22/retiring.json" },
          profilePath: "project-docs/.meta/profile.json" },
        completeRoots: [{ version, role: "document", root: "project-docs/versions/v0.22/tdd",
          filePaths: ["project-docs/versions/v0.22/" + file] }],
        entries: [{ path: "project-docs/versions/v0.22/" + file,
          key: { role: "document", version, file }, state: "loaded", sha256: revision,
          bytes: new TextEncoder().encode(content) }], fingerprint: revision,
      };
      const mutation: Specs.MutationSnapshot = { semantic: snapshot, storage, policy,
        profileState: { persisted: "spec-evolution/1", view: "spec-evolution/1",
          sourceFingerprint: revision, transition: null }, history, revision };
      const writes: WriteSet = { scope: { root: project.cwd }, changes: [{
        path: "project-docs/versions/v0.22/" + file, before: { state: "loaded", sha256: revision },
        action: "write", bytes: new TextEncoder().encode(content) }] };
      const proposal: Specs.Proposal = { before: revision, after: mutation, history, writes,
        report: { passed: true, issues: [], fingerprint: revision }, touched: [source.chunk] };
      const evidence: Specs.VerifiedEvidenceSnapshot = { protocol: "spec-evidence/1",
        semanticRevision: revision, policyFingerprint: revision, fingerprint: revision,
        checks: [{ id: "unit-test", kind: "acceptance", subjects: [source.chunk],
          targets: ["src/one.ts"], runId: null, status: "missing", recordFingerprint: null,
          sourceFingerprint: revision, checkFingerprint: revision }] };
      void proposal.after.history; void proposal.after.semantic.retiring; void evidence;
    `);
    expect(
      compilation.diagnostics,
      formatDiagnostics(compilation.diagnostics),
    ).toHaveLength(0);
    expect(repositorySourceFiles(compilation.program)).toEqual([
      "src/doc-model/schemas.ts",
      "src/foundation/config-types.ts",
      "src/foundation/types.ts",
      "src/protocol/types.ts",
    ]);
  });

  it("compiles an independent consumer that composes identities, results, and progress", () => {
    const compilation = compileConsumer(`
      import type {
        AbsolutePath,
        AsyncResult,
        CheckReport,
        ChunkId,
        ErrorCode,
        Failure,
        Issue,
        Layer,
        Phase,
        ProgressHandler,
        ProjectContext,
        ProjectPath,
        Relation,
        Result,
        Sha256,
        Source,
        SpecFile,
        Timestamp,
        VersionId,
        VersionRef,
      } from "protocol-under-test";

      const cwd: AbsolutePath = "D:/Research/ait-core";
      const target: ProjectPath = "tests/protocol.test.ts";
      const file: SpecFile = "tdd/[TDD]-protocol_types.md";
      const chunk: ChunkId = "[TDD]-protocol_types";
      const id: VersionId = "v0.22";
      const sha256: Sha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
      const updated: Timestamp = "2026-11-12T00:00:00.000Z";
      const project: ProjectContext = { cwd,
        docsRoot: cwd + "/project-docs/docs", metaRoot: cwd + "/project-docs/.meta" };
      const version: VersionRef = { kind: "version", id };
      const baseline: VersionRef = { kind: "baseline" };
      const layers = ["prd", "fsd", "tdd"] as const satisfies readonly Layer[];
      const relations = ["derives", "decomposes", "details", "depends_on"] as const satisfies readonly Relation[];
      const phases = ["empty", "prd-creating", "prd-confirm", "fsd-creating", "fsd-confirm",
        "tdd-creating", "tdd-confirm", "version-confirmed", "merged"] as const satisfies readonly Phase[];
      type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
      const allLayers: Equal<typeof layers[number], Layer> = true;
      const allRelations: Equal<typeof relations[number], Relation> = true;
      const allPhases: Equal<typeof phases[number], Phase> = true;
      const errors: ErrorCode[] = ["USAGE_ERROR", "READ_FAILED", "WRITE_FAILED", "STALE_INPUT"];
      const source: Source = {
        file,
        chunk,
        version,
        sha256,
      };
      const issue: Issue = { code: "SOURCE_STALE", message: "source changed", severity: "warning",
        file, chunk, field: "source.sha256", line: 7 };
      const report: CheckReport = {
        passed: true,
        issues: [],
        fingerprint: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
      };
      const result: Result<{ source: Source; report: CheckReport }> = {
        ok: true,
        data: { source, report },
      };
      const failure: Failure = {
        ok: false,
        code: "STALE_INPUT",
        error: "stale input",
        details: {
          issues: [issue],
          retryable: true,
          effect: "none",
        },
      };
      const progress: ProgressHandler = (event) => {
        const stable: string = event.operationId + ":" + event.stage + ":" + event.status;
        void stable;
      };
      const minimalFailure: Failure = { ok: false, code: "SOURCE_MISSING", error: "missing source" };

      async function read(): AsyncResult<Source> {
        return { ok: true, data: source };
      }

      function consume(value: Result<{ source: Source; report: CheckReport }>): string {
        if (!value.ok) return value.code + ":" + value.error;
        if (!value.data.report.passed) return "blocked:" + value.data.report.issues.length;
        return value.data.source.chunk + ":" + value.data.source.version.kind;
      }

      progress({
        operationId: "operation-22",
        operation: "codegen",
        stage: "deliver",
        status: "completed",
      });
      void consume(result);
      void failure;
      void minimalFailure; void read; void errors; void baseline; void project; void target; void updated;
      void allLayers; void allRelations; void allPhases;
    `);

    expect(
      compilation.diagnostics,
      formatDiagnostics(compilation.diagnostics),
    ).toHaveLength(0);
    expect(repositorySourceFiles(compilation.program)).toEqual([
      "src/protocol/types.ts",
    ]);
  });

  it("exports the four /2 business relations separately from ownership and reads historical graph data", { timeout: 20_000 }, async () => {
    const cwd = createFixtureDirectory();
    const project: ProjectContext = {
      cwd,
      docsRoot: path.join(cwd, "project-docs", "docs"),
      metaRoot: path.join(cwd, "project-docs", ".meta"),
    };
    fs.mkdirSync(project.docsRoot, { recursive: true });
    fs.mkdirSync(project.metaRoot, { recursive: true });
    const initialized = graphData(emptySpecState({ project }), "initialize graph fixture");
    graphData(await commitWriteSet({ writeSet: initialized.writes }), "persist empty graph fixture");
    const version: VersionRef = { kind: "baseline" };
    const before = graphData(await readMutationSnapshot({ project, version }), "read empty graph fixture");

    const prd = "[PRD]-protocol_fixture";
    const fsd = "[FSD]-protocol_fixture";
    const boundary = fsd + ":graph";
    const leaf = "[FSD]-protocol_fixture-leaf";
    const provider = leaf + ":read";
    const consumer = leaf + ":report";
    const test = leaf + ":TEST";
    const tdd = "[TDD]-protocol_reader";
    const contract = "export function read(input: string): string;";
    const leafFile = "fsd/" + leaf + ".md";
    const binding = { owner: test, target: "tests/protocol-fixture.test.ts" };
    const coverage: Specs.TestCoverage = {
      test, kind: "module", subjects: [provider, consumer], testTdds: [], childTests: [],
      unitTargets: [], requiredRuns: [{ id: "module_protocol_fixture", scenario: null }],
    };
    const use = {
      consumer, provider, boundaryConsumer: consumer, boundaryProvider: provider, symbols: ["read"],
    };
    const documents = [
      protocolDocument(version, "prd/" + prd + ".md", [
        { id: prd, role: "root", title: "Keep protocol facts queryable" },
      ]),
      protocolDocument(version, "fsd/" + fsd + ".md", [
        { id: fsd, role: "root", title: "Protocol fixture module" },
        { id: boundary, role: "responsibility", title: "Export graph facts" },
      ]),
      protocolDocument(version, leafFile, [
        { id: leaf, role: "root", title: "Protocol graph exporter" },
        { id: provider, role: "responsibility", title: "Read the selected graph", body: "### 对外接口\n\n" + contract },
        { id: consumer, role: "responsibility", title: "Report the exported graph" },
        { id: test, role: "test", title: "Graph export acceptance", body: "### 验收标准\n\n1. WHEN a graph is exported THEN its four business relations are preserved." },
      ]),
      protocolDocument(version, "tdd/" + tdd + ".md", [
        { id: tdd, role: "root", title: "Implement the graph reader" },
      ]),
    ];
    const edges: Specs.Edge[] = [
      { src: prd, dst: fsd, rel: "derives" },
      { src: boundary, dst: leaf, rel: "decomposes" },
      { src: provider, dst: tdd, rel: "details" },
      { src: consumer, dst: provider, rel: "depends_on" },
    ];
    const semantic: Omit<Specs.Snapshot, "revision"> = {
      graphSchema: "ait-specgraph/2", profile: "spec-evolution/1", project, version, edges,
      chunks: documents.flatMap(({ chunks }) => chunks), documents: documents.map(({ document }) => document),
      artifacts: [binding, { owner: tdd, target: "src/protocol-reader.ts" }], testCoverage: [coverage],
      interfaceExports: [], dependencyUses: [use], retiring: [],
    };
    const projected = graphData(readChunk({
      snapshot: { ...semantic, revision: graphData(hashSnapshot(semantic), "hash the interface source") },
      chunk: provider,
      projection: "public-interface",
    }), "read the provider interface source");
    if (projected.state !== "present") throw new Error("Protocol graph fixture lacks its provider interface");
    const exportedInterface = {
      boundary: provider, definition: provider, implementation: tdd, symbol: "read",
      contractSha256: createHash("sha256").update(projected.content).digest("hex"),
    };
    semantic.interfaceExports.push(exportedInterface);
    const { writes } = graphData(materializeSpecStorage({
      before,
      after: { ...semantic, revision: graphData(hashSnapshot(semantic), "hash the direct graph") },
      history: null,
      profileState: before.profileState,
    }), "materialize the /2 graph fixture");
    graphData(await commitWriteSet({ writeSet: writes }), "persist the /2 graph fixture");

    const graphPath = path.join(project.metaRoot, "specgraph.yaml");
    const directBytes = fs.readFileSync(graphPath);
    expect(JSON.parse(directBytes.toString("utf8"))).toMatchObject({ schema: "ait-specgraph/2" });
    const { graph } = graphData(await readStoredGraph({ project }), "export the direct graph");
    const ids = new Map(graph.specs.map(({ uri, chunk_id }) => [uri, chunk_id]));
    expect(graph.edges.map(({ src, dst, rel }) => ({ src: ids.get(src), dst: ids.get(dst), rel })))
      .toEqual(expect.arrayContaining(edges));
    expect(graph.edges).toHaveLength(edges.length);
    const nodes = new Map(graph.specs.map((node) => [node.chunk_id, node]));
    expect(nodes.get(test)).toMatchObject({ chunk_id: test, file: leafFile, metadata: {
      containingChunk: leaf,
      artifact_binding: binding,
      test_coverage: { test, kind: "module", requiredRuns: coverage.requiredRuns },
    } });
    expect(nodes.get(provider)?.metadata.interface_exports).toEqual([exportedInterface]);
    expect(nodes.get(consumer)?.metadata.dependency_uses).toEqual([use]);
    expect(nodes.get(leaf)?.metadata.containingChunk).toBeNull();
    expect(nodes.get(boundary)?.metadata.containingChunk).toBe(fsd);

    // These two records and their edge are from the v0.22 stored graph format.
    const oldVersion = "v0.22";
    const oldModule = "[FSD]-ait-core-doc_model:TEST";
    const oldDesign = "[TDD]-protocol_tests";
    const oldGraph: Specs.StoredGraph = {
      version: 1, updated: "2026-11-12T07:33:23.992Z",
      specs: [
        { uri: "spec:fsd:v0.22:" + oldModule, title: "数据模块 TEST", type: "fsd", version: oldVersion,
          chunk_id: oldModule, file: "fsd/[FSD]-ait-core-doc_model",
          metadata: { source: "version", state: "committed", action: "modify", commit_id: "c2", fsd_declaration_overrides: {} } },
        { uri: "spec:tdd:v0.22:" + oldDesign, title: "tests/protocol.test.ts 完整文件设计", type: "tdd", version: oldVersion,
          chunk_id: oldDesign, file: "tdd/[TDD]-protocol_tests",
          metadata: { source: "version", state: "committed", action: "modify", commit_id: "c4" } },
      ],
      edges: [{ src: "spec:fsd:v0.22:" + oldModule, dst: "spec:tdd:v0.22:" + oldDesign,
        rel: "details", weight: 1, metadata: { source: "new-model-cli" } }],
    };
    const historicalPath = path.join(project.metaRoot, "specgraph-" + oldVersion + ".yaml");
    const historicalBytes = JSON.stringify(oldGraph) + "\n";
    fs.writeFileSync(historicalPath, historicalBytes);
    expect(graphData(await readStoredGraph({ project, version: oldVersion }), "export the historical graph").graph)
      .toEqual(oldGraph);
    expect(nodes.has(oldDesign)).toBe(false);

    fs.writeFileSync(graphPath, '{"schema":"ait-specgraph/unknown"}\n');
    expect(await readStoredGraph({ project })).toMatchObject({
      ok: false, code: "GRAPH_UNREADABLE", error: expect.stringContaining("specgraph.yaml"),
    });
    expect(graphData(await readStoredGraph({ project, version: oldVersion }), "read unaffected history").graph)
      .toEqual(oldGraph);
    fs.writeFileSync(graphPath, directBytes);
    expect(graphData(await readStoredGraph({ project }), "read the restored direct graph").graph).toEqual(graph);
    expect(fs.readFileSync(historicalPath, "utf8")).toBe(historicalBytes);
  });

  it.each([
    {
      name: "missing required source identity",
      expectedCode: 2741,
      expectedText: "file",
      source: `
        import type { Source } from "protocol-under-test";
        const source: Source = {
          chunk: "[TDD]-protocol_types",
          version: { kind: "baseline" },
          sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        };
        void source;
      `,
    },
    {
      name: "null error branch",
      expectedCode: 2322,
      expectedText: "null",
      source: `
        import type { Result } from "protocol-under-test";
        const result: Result<string> = {
          ok: false,
          code: "READ_FAILED",
          error: null,
        };
        void result;
      `,
    },
    {
      name: "unknown phase",
      expectedCode: 2322,
      expectedText: "codegen",
      source: `
        import type { Phase } from "protocol-under-test";
        const phase: Phase = "codegen";
        void phase;
      `,
    },
    {
      name: "undeclared failure field",
      expectedCode: 2353,
      expectedText: "unexpected",
      source: `
        import type { Failure } from "protocol-under-test";
        const failure: Failure = {
          ok: false,
          code: "INTERNAL_ERROR",
          error: "internal failure",
          unexpected: true,
        };
        void failure;
      `,
    },
  ])("rejects $name in an isolated consumer", ({
    expectedCode,
    expectedText,
    source,
  }) => {
    const compilation = compileConsumer(source);
    const formatted = formatDiagnostics(compilation.diagnostics);

    expect(compilation.diagnostics, formatted).toHaveLength(1);
    expect(compilation.diagnostics[0]?.code, formatted).toBe(expectedCode);
    expect(
      ts.flattenDiagnosticMessageText(
        compilation.diagnostics[0]?.messageText ?? "",
        "\n",
      ),
    ).toContain(expectedText);
    expect(path.resolve(compilation.diagnostics[0]?.file?.fileName ?? "")).toBe(
      path.resolve(compilation.consumerFile),
    );
  });
});
