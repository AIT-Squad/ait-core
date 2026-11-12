import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";

import type {
  CheckReport,
  Failure,
  Progress,
  ProgressHandler,
  Result,
  Source,
  VersionRef,
} from "../src/protocol/types.js";

const TEST_FILE = fileURLToPath(import.meta.url);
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

afterEach(() => {
  for (const directory of [...fixtureDirectories]) {
    cleanFixtureDirectory(directory);
  }
});

describe("quality_protocol_tests", () => {
  it("keeps every test enabled and exposes the three independently runnable groups", () => {
    const testSource = parseTypeScriptFile(TEST_FILE);
    const groupNames = testSource.statements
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

    expect(groupNames).toEqual([
      "quality_protocol_tests",
      "unit_protocol_types",
      "module_protocol_protocol_tests",
    ]);
    expect(collectDisabledTestCalls(testSource)).toEqual([]);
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

describe("unit_protocol_types", () => {
  it("preserves exact source, result, effect, and progress value shapes", () => {
    const baseline: VersionRef = { kind: "baseline" };
    const source: Source = {
      file: "tdd/[TDD]-protocol_types.md",
      chunk: "[TDD]-protocol_types",
      version: { kind: "version", id: "v0.22" },
      sha256:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    };
    const report: CheckReport = {
      passed: false,
      issues: [
        {
          code: "SOURCE_STALE",
          message: "source revision changed",
          severity: "block",
          file: "tdd/[TDD]-protocol_types.md",
          chunk: "[TDD]-protocol_types",
          field: "source.sha256",
          line: 7,
        },
      ],
      fingerprint:
        "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    };
    const success: Result<{ source: Source; report: CheckReport }> = {
      ok: true,
      data: { source, report },
    };
    const failures: Failure[] = [
      {
        ok: false,
        code: "READ_FAILED",
        error: "read failed",
        details: {
          issues: [],
          retryable: true,
          effect: "none",
        },
      },
      {
        ok: false,
        code: "WRITE_FAILED",
        error: "write rolled back",
        details: {
          issues: [],
          retryable: true,
          effect: "rolled-back",
        },
      },
      {
        ok: false,
        code: "WRITE_FAILED",
        error: "write failed after partial changes",
        details: {
          issues: [],
          retryable: false,
          effect: "partial",
        },
      },
    ];
    const progress: Progress[] = [
      {
        operationId: "operation-22",
        operation: "codegen",
        stage: "read",
        status: "started",
      },
      {
        operationId: "operation-22",
        operation: "codegen",
        stage: "deliver",
        status: "completed",
      },
    ];

    type Effect = NonNullable<Failure["details"]>["effect"];
    const effectToPublic = {
      none: "none",
      "rolled-back": "rolled_back",
      partial: "partial",
    } as const satisfies Record<Effect, "none" | "rolled_back" | "partial">;

    const observedProgress: string[] = [];
    const handler: ProgressHandler = (event) => {
      observedProgress.push(
        `${event.operationId}:${event.operation}:${event.stage}:${event.status}`,
      );
    };
    for (const event of progress) {
      handler(event);
    }

    expect(JSON.stringify(baseline)).toBe('{"kind":"baseline"}');
    expect(JSON.stringify(source)).toBe(
      '{"file":"tdd/[TDD]-protocol_types.md","chunk":"[TDD]-protocol_types","version":{"kind":"version","id":"v0.22"},"sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}',
    );
    expect(success.ok && success.data.report.passed).toBe(false);
    expect(failures.map((failure) => failure.details?.effect)).toEqual([
      "none",
      "rolled-back",
      "partial",
    ]);
    expect(effectToPublic).toEqual({
      none: "none",
      "rolled-back": "rolled_back",
      partial: "partial",
    });
    expect(observedProgress).toEqual([
      "operation-22:codegen:read:started",
      "operation-22:codegen:deliver:completed",
    ]);
  });

  it("narrows success and failure without treating outer success as a passed check", () => {
    const summarize = (result: Result<CheckReport>): string => {
      if (!result.ok) {
        return `${result.code}:${result.details?.effect ?? "none"}`;
      }
      return result.data.passed
        ? `passed:${result.data.fingerprint}`
        : `blocked:${result.data.issues.length}`;
    };

    expect(
      summarize({
        ok: true,
        data: {
          passed: false,
          issues: [
            {
              code: "INTERFACE_MISSING",
              message: "interface section is missing",
              severity: "block",
            },
          ],
          fingerprint: "report-fingerprint",
        },
      }),
    ).toBe("blocked:1");
    expect(
      summarize({
        ok: false,
        code: "SOURCE_INVALID",
        error: "invalid source",
        details: {
          issues: [],
          retryable: false,
          effect: "none",
        },
      }),
    ).toBe("SOURCE_INVALID:none");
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
