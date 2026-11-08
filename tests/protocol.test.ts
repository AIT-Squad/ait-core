import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";

import { operationBrand } from "../src/protocol/types.js";
import type {
  CheckReport,
  ErrorCode,
  Failure,
  Progress,
  ProgressHandler,
  Result,
  Source,
  VerifiedOperation,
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
      "protocol-under-test": ["src/protocol/types.ts"],
    },
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
    types: [],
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

  it("has no reverse module edge and no import-time action beyond creating the nominal symbol", () => {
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
    expect(runtimeStatements).toHaveLength(1);

    const runtimeStatement = runtimeStatements[0];
    expect(runtimeStatement && ts.isVariableStatement(runtimeStatement)).toBe(
      true,
    );
    if (!runtimeStatement || !ts.isVariableStatement(runtimeStatement)) {
      throw new Error("Expected operationBrand to be the only runtime statement");
    }

    const declarations = runtimeStatement.declarationList.declarations;
    expect(declarations).toHaveLength(1);
    const declaration = declarations[0];
    expect(declaration?.name.getText(protocolSource)).toBe("operationBrand");
    expect(
      declaration?.initializer && ts.isCallExpression(declaration.initializer),
    ).toBe(true);
    if (
      !declaration?.initializer ||
      !ts.isCallExpression(declaration.initializer)
    ) {
      throw new Error("Expected operationBrand to be initialized by Symbol");
    }

    expect(declaration.initializer.expression.getText(protocolSource)).toBe(
      "Symbol",
    );
    expect(declaration.initializer.arguments).toHaveLength(1);
    expect(declaration.initializer.arguments[0]?.getText(protocolSource)).toBe(
      '"ait-core.protocol.verified-operation"',
    );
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
          recoveryId: null,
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
          recoveryId: null,
        },
      },
      {
        ok: false,
        code: "RECOVERY_PENDING",
        error: "manual recovery required",
        details: {
          issues: [],
          retryable: false,
          effect: "partial",
          recoveryId: "recovery-17",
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
          recoveryId: null,
        },
      }),
    ).toBe("SOURCE_INVALID:none");
  });

  it("exposes the stable operation-handle failure codes", () => {
    const operationErrors = [
      "OPERATION_INVALID",
      "OPERATION_EXPIRED",
      "OPERATION_SCOPE_MISMATCH",
    ] as const satisfies readonly ErrorCode[];

    expect(operationErrors).toEqual([
      "OPERATION_INVALID",
      "OPERATION_EXPIRED",
      "OPERATION_SCOPE_MISMATCH",
    ]);
  });

  it("keeps the operation brand nominal rather than treating it as runtime authorization", () => {
    const operation: VerifiedOperation = {
      [operationBrand]: true,
      operationId: "operation-22",
      project: {
        cwd: "D:/Research/ait-core",
        docsRoot: "D:/Research/ait-core/project-docs/docs",
        metaRoot: "D:/Research/ait-core/project-docs/.meta",
      },
      version: { kind: "version", id: "v0.22" },
      expectedRevision:
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      purpose: "generate tests/protocol.test.ts",
      allowedPaths: ["tests/protocol.test.ts"],
    };

    expect(typeof operationBrand).toBe("symbol");
    expect(Object.getOwnPropertySymbols(operation)).toEqual([operationBrand]);
    expect(JSON.stringify(operation)).toBe(
      '{"operationId":"operation-22","project":{"cwd":"D:/Research/ait-core","docsRoot":"D:/Research/ait-core/project-docs/docs","metaRoot":"D:/Research/ait-core/project-docs/.meta"},"version":{"kind":"version","id":"v0.22"},"expectedRevision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","purpose":"generate tests/protocol.test.ts","allowedPaths":["tests/protocol.test.ts"]}',
    );

    const copiedOperation: VerifiedOperation = { ...operation };
    expect(Object.getOwnPropertySymbols(copiedOperation)).toEqual([
      operationBrand,
    ]);
    expect(copiedOperation).not.toBe(operation);

    const roundTripped: unknown = JSON.parse(JSON.stringify(operation));
    expect(Object.getOwnPropertySymbols(roundTripped as object)).toEqual([]);
  });
});

describe("module_protocol_protocol_tests", () => {
  it("compiles an independent consumer that composes identities, results, progress, and an internal brand", () => {
    const compilation = compileConsumer(`
      import {
        operationBrand,
        type CheckReport,
        type ErrorCode,
        type Failure,
        type ProgressHandler,
        type Result,
        type Source,
        type VerifiedOperation,
        type VersionRef,
      } from "protocol-under-test";

      const version: VersionRef = { kind: "version", id: "v0.22" };
      const operationErrors: ErrorCode[] = [
        "OPERATION_INVALID",
        "OPERATION_EXPIRED",
        "OPERATION_SCOPE_MISMATCH",
      ];
      const source: Source = {
        file: "tdd/[TDD]-protocol_types.md",
        chunk: "[TDD]-protocol_types",
        version,
        sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      };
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
          issues: [],
          retryable: true,
          effect: "none",
          recoveryId: null,
        },
      };
      const progress: ProgressHandler = (event) => {
        const stable: string = event.operationId + ":" + event.stage + ":" + event.status;
        void stable;
      };
      const operation: VerifiedOperation = {
        [operationBrand]: true,
        operationId: "operation-22",
        project: {
          cwd: "D:/Research/ait-core",
          docsRoot: "D:/Research/ait-core/project-docs/docs",
          metaRoot: "D:/Research/ait-core/project-docs/.meta",
        },
        version,
        expectedRevision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        purpose: "generate tests/protocol.test.ts",
        allowedPaths: ["tests/protocol.test.ts"],
      };

      function consume(value: Result<{ source: Source; report: CheckReport }>): string {
        if (!value.ok) return value.code + ":" + value.error;
        if (!value.data.report.passed) return "blocked:" + value.data.report.issues.length;
        return value.data.source.chunk + ":" + value.data.source.version.kind;
      }

      progress({
        operationId: operation.operationId,
        operation: "codegen",
        stage: "deliver",
        status: "completed",
      });
      void consume(result);
      void failure;
      void operationErrors;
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
      name: "ordinary object posing as a verified operation",
      expectedCode: 2741,
      expectedText: "operationBrand",
      source: `
        import type { VerifiedOperation } from "protocol-under-test";
        const operation: VerifiedOperation = {
          operationId: "operation-22",
          project: {
            cwd: "D:/Research/ait-core",
            docsRoot: "D:/Research/ait-core/project-docs/docs",
            metaRoot: "D:/Research/ait-core/project-docs/.meta",
          },
          version: { kind: "version", id: "v0.22" },
          expectedRevision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          purpose: "generate tests/protocol.test.ts",
          allowedPaths: ["tests/protocol.test.ts"],
        };
        void operation;
      `,
    },
    {
      name: "unknown secret-bearing failure field",
      expectedCode: 2353,
      expectedText: "password",
      source: `
        import type { Failure } from "protocol-under-test";
        const failure: Failure = {
          ok: false,
          code: "INTERNAL_ERROR",
          error: "redacted",
          password: "must-not-be-part-of-the-contract",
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
