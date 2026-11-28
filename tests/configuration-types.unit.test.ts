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

// TypeScript checks these invalid constructions without executing them.
function typeBoundaryExamples(snapshot: Snapshot, proposal: Proposal): void {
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
  void [invalidProfile, unreadableLayer, missingFingerprint, missingChangedKeys, invalidPatch];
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
