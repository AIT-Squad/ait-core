// [TDD]-configuration_types:TEST - configuration type contracts.
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import type {
  Layer,
  LocalPatch,
  Policy,
  Profile,
  Proposal,
  Snapshot,
} from "../src/foundation/config-types.js";

const LOCAL_RELATIVE = "project-docs/.meta/config.local.yaml";
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

type ProjectTestRunner = NonNullable<Snapshot["testRunner"]>;

// TypeScript checks these invalid constructions without executing them.
function typeBoundaryExamples(snapshot: Snapshot, proposal: Proposal, runner: ProjectTestRunner): void {
  const { fingerprint: _fingerprint, ...withoutFingerprint } = snapshot;
  const { changedKeys: _changedKeys, ...withoutChangedKeys } = proposal;

  // @ts-expect-error The known profiles form a closed set.
  const invalidProfile: Profile = "legacy";
  // @ts-expect-error An unreadable source cannot become a successful layer.
  const unreadableLayer: Layer = { ...snapshot.local, state: "unreadable" };
  // @ts-expect-error A snapshot requires its source fingerprint.
  const missingFingerprint: Snapshot = withoutFingerprint;
  // @ts-expect-error A proposal requires the actual changed keys.
  const missingChangedKeys: Proposal = withoutChangedKeys;
  // @ts-expect-error A local patch cannot introduce governance keys.
  const invalidPatch: LocalPatch = { governanceBypass: true };
  // @ts-expect-error A project runner needs a whole-file command.
  const missingFile: ProjectTestRunner = { protocol: "ait-test-runner/1" };
  // @ts-expect-error The runner protocol is versioned by its literal identifier.
  const invalidProtocol: ProjectTestRunner = { ...runner, protocol: "ait-test-runner/2" };
  // @ts-expect-error Selection belongs to the graph and is not a project runner field.
  const unknownRunnerField: ProjectTestRunner = { ...runner, selector: "unit_example" };
  // @ts-expect-error A group command uses argv rather than shell text.
  const shellGroup: ProjectTestRunner = { ...runner, group: "node test-runner.mjs" };
  // @ts-expect-error Listing the file's groups requires argv as well.
  const shellList: ProjectTestRunner = { ...runner, list: "node test-runner.mjs" };
  // @ts-expect-error A session command uses argv rather than shell text.
  const shellSession: ProjectTestRunner = { ...runner, session: "node test-runner.mjs" };
  // @ts-expect-error Every argument in a session command must be a string.
  const mixedSession: ProjectTestRunner = { ...runner, session: ["node", 42] };
  // @ts-expect-error The optional session command cannot be null.
  const nullSession: ProjectTestRunner = { ...runner, session: null };
  // @ts-expect-error The optional session command is omitted when absent.
  const undefinedSession: ProjectTestRunner = { ...runner, session: undefined };
  // @ts-expect-error Named preparation values also use argv.
  const shellPrepare: ProjectTestRunner = { ...runner, prepare: { build: "npm run build" } };
  // @ts-expect-error The default timeout override is a number of milliseconds.
  const stringTimeout: ProjectTestRunner = { ...runner, timeoutMs: "120000" };
  // @ts-expect-error The internally derived graph execution flag is true when present.
  const disabledGraphPolicy: Policy = { ...snapshot.configuredPolicy, graphTestExecution: false };
  // @ts-expect-error Local patches cannot set the internally derived policy flag.
  const policyPatch: LocalPatch = { graphTestExecution: true };
  void [invalidProfile, unreadableLayer, missingFingerprint, missingChangedKeys, invalidPatch];
  void [missingFile, invalidProtocol, unknownRunnerField, shellGroup, shellList, shellPrepare, stringTimeout];
  void [shellSession, mixedSession, nullSession, undefinedSession];
  void [disabledGraphPolicy, policyPatch];
}
void typeBoundaryExamples;

describe("unit_configuration_types", () => {
  it("keeps absent and loaded source facts, profiles, and strict policy facts distinguishable", () => {
    const absent: Layer = {
      file: LOCAL_RELATIVE,
      state: "absent",
      sha256: null,
      values: {},
    };
    const loaded: Layer = {
      file: LOCAL_RELATIVE,
      state: "loaded",
      sha256: "a".repeat(64),
      values: { acceptance_command: null, unknown: [1, true] },
    };
    const profiles: Profile[] = ["legacy-v019", "spec-evolution/1"];
    const configuredPolicy: Policy = {
      generationReceipts: "report",
      targetFileExistence: "warn",
      derivesResidue: "warn",
      artifactScopes: [],
    };
    expect(absent.state).toBe("absent");
    expect(absent.sha256).toBeNull();
    expect(loaded.state).toBe("loaded");
    expect(loaded.sha256).toMatch(SHA256_PATTERN);
    expect(profiles).toEqual(["legacy-v019", "spec-evolution/1"]);
    expect(configuredPolicy).toEqual({
      generationReceipts: "report",
      targetFileExistence: "warn",
      derivesResidue: "warn",
      artifactScopes: [],
    });

    const withoutLocal: Snapshot = {
      project: {
        cwd: "C:/project",
        docsRoot: "C:/project/project-docs/docs",
        metaRoot: "C:/project/project-docs/.meta",
      },
      profile: "spec-evolution/1",
      shared: {
        file: "project-docs/.meta/config.yaml",
        state: "loaded",
        sha256: "b".repeat(64),
        values: { acceptance_command: "npm test" },
      },
      local: absent,
      effective: {},
      acceptanceCommand: "npm test",
      acceptanceSource: "shared",
      configuredPolicy,
      strictCore: true,
      fingerprint: "c".repeat(64),
    };
    const explicitFallback: Snapshot = {
      ...withoutLocal,
      local: loaded,
      effective: { unknown: [1, true] },
      fingerprint: "d".repeat(64),
    };
    const legacy: Snapshot = {
      ...withoutLocal,
      profile: "legacy-v019",
      strictCore: false,
      fingerprint: "e".repeat(64),
    };

    expect(withoutLocal.local.values).toEqual({});
    expect(explicitFallback.local.values).toEqual({ acceptance_command: null, unknown: [1, true] });
    expect(withoutLocal).toMatchObject({ acceptanceCommand: "npm test", acceptanceSource: "shared" });
    expect(explicitFallback).toMatchObject({ acceptanceCommand: "npm test", acceptanceSource: "shared" });
    expect(withoutLocal).toMatchObject({ profile: "spec-evolution/1", strictCore: true });
    expect(legacy).toMatchObject({ profile: "legacy-v019", strictCore: false });
    expect(withoutLocal.fingerprint).toMatch(SHA256_PATTERN);
    expect(explicitFallback.fingerprint).toMatch(SHA256_PATTERN);
    expect(explicitFallback.fingerprint).not.toBe(withoutLocal.fingerprint);
    expect(legacy.fingerprint).not.toBe(withoutLocal.fingerprint);

    const fileRunner: ProjectTestRunner = {
      protocol: "ait-test-runner/1",
      file: ["node", "test-runner.mjs", "run", "{file}"],
    };
    const groupedRunner: ProjectTestRunner = {
      ...fileRunner,
      group: ["node", "test-runner.mjs", "group", "{file}", "{groupPattern}"],
      list: ["node", "test-runner.mjs", "list", "{file}"],
      prepare: { build: ["npm", "run", "build"] },
      timeoutMs: 120_000,
    };
    const sharedValues = { ...withoutLocal.shared.values, acceptance_runner: groupedRunner };
    const withRunner: Snapshot = {
      ...withoutLocal,
      shared: { ...withoutLocal.shared, values: sharedValues },
      effective: sharedValues,
      testRunner: groupedRunner,
      configuredPolicy: { ...configuredPolicy, graphTestExecution: true },
    };
    expect(legacy).toMatchObject({ acceptanceCommand: "npm test", acceptanceSource: "shared" });
    expect(legacy).not.toHaveProperty("testRunner");
    expect(legacy.configuredPolicy).not.toHaveProperty("graphTestExecution");
    expect(withRunner).toMatchObject({
      acceptanceCommand: "npm test",
      acceptanceSource: "shared",
      testRunner: groupedRunner,
      configuredPolicy: { graphTestExecution: true },
    });
    expect(withRunner.testRunner).not.toHaveProperty("session");

    const sessionRunner = {
      ...groupedRunner,
      session: ["node", "test-runner.mjs", "session", "{file}"],
    } satisfies ProjectTestRunner;
    const sharedSessionValues = { ...sharedValues, acceptance_runner: sessionRunner };
    const withSession: Snapshot = {
      ...withRunner,
      shared: { ...withRunner.shared, values: sharedSessionValues },
      effective: sharedSessionValues,
      testRunner: sessionRunner,
    };
    expect(withSession.testRunner).toEqual({
      ...groupedRunner,
      session: ["node", "test-runner.mjs", "session", "{file}"],
    });

    const patch = { acceptance_command: "npm run test:local" } satisfies LocalPatch;
    const newValues = { ...loaded.values, ...patch };
    const newBytes = Buffer.from("acceptance_command: npm run test:local\nunknown:\n  - 1\n  - true\n");
    const proposal: Proposal = {
      beforeFingerprint: explicitFallback.fingerprint,
      after: {
        ...explicitFallback,
        local: { ...loaded, sha256: "f".repeat(64), values: newValues },
        acceptanceCommand: patch.acceptance_command,
        acceptanceSource: "local",
        fingerprint: "1".repeat(64),
      },
      writes: {
        scope: { root: explicitFallback.project.cwd },
        changes: [{
          action: "write",
          path: LOCAL_RELATIVE,
          before: { state: "loaded", sha256: "a".repeat(64) },
          bytes: newBytes,
        }],
      },
      changedKeys: ["acceptance_command"],
    };

    expect(proposal.beforeFingerprint).toBe(explicitFallback.fingerprint);
    expect(proposal.after.fingerprint).toMatch(SHA256_PATTERN);
    expect(proposal.after.fingerprint).not.toBe(proposal.beforeFingerprint);
    expect(proposal.after).toMatchObject({
      local: { values: { acceptance_command: "npm run test:local", unknown: [1, true] } },
      effective: { unknown: [1, true] },
      acceptanceCommand: "npm run test:local",
      acceptanceSource: "local",
    });
    expect(proposal.writes.scope).toEqual({ root: "C:/project" });
    expect(proposal.writes.changes).toEqual([{
      action: "write",
      path: LOCAL_RELATIVE,
      before: { state: "loaded", sha256: loaded.sha256 },
      bytes: newBytes,
    }]);
    expect(proposal.changedKeys).toEqual(["acceptance_command"]);

    const program = ts.createProgram([path.resolve("tests/configuration-types.unit.test.ts")], {
      module: ts.ModuleKind.NodeNext,
      target: ts.ScriptTarget.ES2022,
      strict: true,
      exactOptionalPropertyTypes: true,
      skipLibCheck: true,
      noEmit: true,
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    expect(ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: (fileName) => fileName,
      getCurrentDirectory: () => process.cwd(),
      getNewLine: () => "\n",
    })).toBe("");
  });

  it("has no runtime or upper-layer dependency in the configuration contract file", () => {
    const target = path.resolve("src/foundation/config-types.ts");
    const source = fs.readFileSync(target, "utf8");
    const syntax = ts.createSourceFile(target, source, ts.ScriptTarget.Latest);
    const imports = syntax.statements.filter(ts.isImportDeclaration);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.every((statement) => statement.importClause?.isTypeOnly === true)).toBe(true);
    for (const statement of imports) {
      expect(ts.isStringLiteral(statement.moduleSpecifier)).toBe(true);
      if (ts.isStringLiteral(statement.moduleSpecifier)) {
        expect(["../protocol/types.js", "./types.js"]).toContain(statement.moduleSpecifier.text);
      }
    }
    for (const forbidden of [
      "/api/",
      "/cli/",
      "/new-model/",
      "/orchestration/",
      "/versioning/",
    ]) {
      expect(source).not.toContain(forbidden);
    }
  });
});
