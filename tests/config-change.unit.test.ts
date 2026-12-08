// [TDD]-config_change:TEST v0.69
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { proposeSharedConfiguration } from "../src/foundation/config-change.js";
import { proposeLocalConfiguration, readConfiguration } from "../src/foundation/config.js";
import type { LocalPatch, Proposal, Snapshot } from "../src/foundation/config-types.js";
import type { JsonValue, Write } from "../src/foundation/types.js";
import { decodeRecord, encodeRecord } from "../src/foundation/yaml.js";
import type { ErrorCode, ProjectContext, Result } from "../src/protocol/types.js";

const SHARED_FILE = "project-docs/.meta/config.yaml";
const LOCAL_FILE = "project-docs/.meta/config.local.yaml";
const FIXTURE_PREFIX = "ait-config-change-";
const temporaryDirectory = path.resolve(os.tmpdir());
const fixtureRoots = new Set<string>();

const testRunner = {
  protocol: "ait-test-runner/1",
  file: ["node", "run-spec-tests.mjs", "{file}", "用例 & literal"],
  timeoutMs: 30_000,
} satisfies NonNullable<Snapshot["testRunner"]>;

interface TreeEntry {
  kind: "directory" | "file" | "symlink";
  path: string;
  sha256?: string;
  target?: string;
}

afterEach(() => {
  for (const root of fixtureRoots) {
    if (path.dirname(root) !== temporaryDirectory || !path.basename(root).startsWith(FIXTURE_PREFIX)) {
      throw new Error(`refusing to remove an invalid fixture root: ${root}`);
    }
    fs.rmSync(root, { recursive: true, force: true });
    fixtureRoots.delete(root);
  }
});

function makeFixture(): { project: ProjectContext; sharedPath: string; localPath: string } {
  const cwd = path.resolve(fs.mkdtempSync(path.join(temporaryDirectory, FIXTURE_PREFIX)));
  fixtureRoots.add(cwd);
  const docsRoot = path.join(cwd, "project-docs", "docs");
  const metaRoot = path.join(cwd, "project-docs", ".meta");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });
  return {
    project: { cwd, docsRoot, metaRoot },
    sharedPath: path.join(metaRoot, "config.yaml"),
    localPath: path.join(metaRoot, "config.local.yaml"),
  };
}

function rawSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function treeSnapshot(root: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (entry.isDirectory()) {
        entries.push({ kind: "directory", path: relative });
        visit(absolute);
      } else if (entry.isSymbolicLink()) {
        entries.push({ kind: "symlink", path: relative, target: fs.readlinkSync(absolute) });
      } else {
        entries.push({ kind: "file", path: relative, sha256: rawSha256(fs.readFileSync(absolute)) });
      }
    }
  };
  visit(root);
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}

function dataOf<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`expected success, received ${result.code}: ${result.error}`);
  return result.data;
}

function expectFailure(result: Result<Proposal>, code: ErrorCode): void {
  if (result.ok) throw new Error(`expected ${code}, received a proposal`);
  expect(result.code).toBe(code);
  expect(result).not.toHaveProperty("data");
}

function decodedYaml(bytes: Uint8Array): Record<string, JsonValue> {
  const { value } = dataOf(decodeRecord({ format: "yaml", bytes }));
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("proposal YAML was not an object");
  }
  return value;
}

function onlyConfigurationWrite(proposal: Proposal, expectedPath = LOCAL_FILE): Extract<Write, { action: "write" }> {
  expect(proposal.writes.changes).toHaveLength(1);
  const change = proposal.writes.changes[0];
  if (change === undefined || change.action !== "write") {
    throw new Error(`expected one configuration write for ${expectedPath}`);
  }
  expect(change.path).toBe(expectedPath);
  return change;
}

describe("proposeLocalConfiguration", () => {
  it("returns a side-effect-free no-op proposal for empty and undefined patches", async () => {
    const { project, sharedPath, localPath } = makeFixture();
    fs.writeFileSync(sharedPath, "acceptance_command: shared-run\nsharedOnly: keep\n");
    fs.writeFileSync(localPath, "skillDir: C:/skill\nunknown: keep\n");
    const snapshot = dataOf(await readConfiguration({ project, profile: "spec-evolution/1" }));
    const before = treeSnapshot(project.cwd);

    for (const patch of [{}, { skillDir: undefined } as unknown as LocalPatch]) {
      const proposal = dataOf(proposeLocalConfiguration({
        snapshot,
        patch,
        expectedFingerprint: snapshot.fingerprint,
      }));
      expect(proposal.beforeFingerprint).toBe(snapshot.fingerprint);
      expect(proposal.after.fingerprint).toBe(snapshot.fingerprint);
      expect(proposal.changedKeys).toEqual([]);
      expect(proposal.writes.scope.root).toBe(project.cwd);
      expect(proposal.writes.changes).toEqual([]);
    }
    expect(treeSnapshot(project.cwd)).toEqual(before);
  });

  it("proposes one finite local write, canonicalizes aliases, and preserves unknown local data", async () => {
    const { project, sharedPath, localPath } = makeFixture();
    const sharedBytes = Buffer.from("acceptance_command: shared-run\nsharedOnly: keep\n", "utf8");
    const localBytes = Buffer.from(
      "acceptanceCommand: old-run\nunknown: { nested: [keep] }\nskillDir: C:/old-skill\n",
      "utf8",
    );
    fs.writeFileSync(sharedPath, sharedBytes);
    fs.writeFileSync(localPath, localBytes);
    const snapshot = dataOf(await readConfiguration({ project, profile: "spec-evolution/1" }));
    const before = treeSnapshot(project.cwd);

    const proposal = dataOf(proposeLocalConfiguration({
      snapshot,
      patch: { acceptance_command: "new-run", cliPath: "C:/ait/bin.js" },
      expectedFingerprint: snapshot.fingerprint,
    }));
    const change = onlyConfigurationWrite(proposal);
    expect(treeSnapshot(project.cwd)).toEqual(before);
    expect(fs.readFileSync(sharedPath)).toEqual(sharedBytes);
    expect(fs.readFileSync(localPath)).toEqual(localBytes);
    expect(proposal.beforeFingerprint).toBe(snapshot.fingerprint);
    expect(proposal.writes.scope.root).toBe(project.cwd);
    expect(proposal.writes.scope.allowRoot ?? false).toBe(false);
    expect(change.before).toEqual({ state: "loaded", sha256: rawSha256(localBytes) });
    expect(decodedYaml(change.bytes)).toEqual({
      acceptance_command: "new-run",
      cliPath: "C:/ait/bin.js",
      skillDir: "C:/old-skill",
      unknown: { nested: ["keep"] },
    });
    expect([...proposal.changedKeys].sort()).toEqual(["acceptanceCommand", "acceptance_command", "cliPath"]);
    expect(proposal.after.acceptanceCommand).toBe("new-run");
    expect(proposal.after.acceptanceSource).toBe("local");
    expect(proposal.after.local.sha256).toBe(rawSha256(change.bytes));
    expect(proposal.after.fingerprint).not.toBe(snapshot.fingerprint);
    expect(proposal.after.shared).toEqual(snapshot.shared);
  });

  it("normalizes equal dual aliases to snake case and models null as shared fallback", async () => {
    const { project, sharedPath, localPath } = makeFixture();
    fs.writeFileSync(sharedPath, "acceptance_command: shared-run\n");
    fs.writeFileSync(localPath, "acceptanceCommand: old-run\nunknown: keep\n");
    const snapshot = dataOf(await readConfiguration({ project, profile: "legacy-v019" }));
    const before = treeSnapshot(project.cwd);

    const equal = dataOf(proposeLocalConfiguration({
      snapshot,
      patch: { acceptance_command: "new-run", acceptanceCommand: "new-run" },
      expectedFingerprint: snapshot.fingerprint,
    }));
    expect(decodedYaml(onlyConfigurationWrite(equal).bytes)).toEqual({
      acceptance_command: "new-run",
      unknown: "keep",
    });

    const fallback = dataOf(proposeLocalConfiguration({
      snapshot,
      patch: { acceptanceCommand: null },
      expectedFingerprint: snapshot.fingerprint,
    }));
    expect(decodedYaml(onlyConfigurationWrite(fallback).bytes)).toEqual({
      acceptanceCommand: null,
      unknown: "keep",
    });
    expect(fallback.after.acceptanceCommand).toBe("shared-run");
    expect(fallback.after.acceptanceSource).toBe("shared");
    expect(treeSnapshot(project.cwd)).toEqual(before);
  });

  it("rejects stale fingerprints, conflicting aliases, and unknown writable keys before IO", async () => {
    const { project, localPath } = makeFixture();
    fs.writeFileSync(localPath, "acceptance_command: old-run\nunknown: keep\n");
    const snapshot = dataOf(await readConfiguration({ project, profile: "spec-evolution/1" }));
    const before = treeSnapshot(project.cwd);

    expectFailure(proposeLocalConfiguration({
      snapshot,
      patch: { skillDir: "C:/skill" },
      expectedFingerprint: "0".repeat(64),
    }), "STALE_INPUT");
    expectFailure(proposeLocalConfiguration({
      snapshot,
      patch: { acceptance_command: "one", acceptanceCommand: "two" },
      expectedFingerprint: snapshot.fingerprint,
    }), "CONFIG_PATCH_INVALID");
    expectFailure(proposeLocalConfiguration({
      snapshot,
      patch: { governanceBypass: true } as unknown as LocalPatch,
      expectedFingerprint: snapshot.fingerprint,
    }), "CONFIG_PATCH_INVALID");
    expect(treeSnapshot(project.cwd)).toEqual(before);

    fs.writeFileSync(localPath, "acceptance_command: current-run\nunknown: keep\n");
    const current = dataOf(await readConfiguration({ project, profile: "spec-evolution/1" }));
    const currentTree = treeSnapshot(project.cwd);
    expect(current.fingerprint).not.toBe(snapshot.fingerprint);
    expectFailure(proposeLocalConfiguration({
      snapshot: current,
      patch: { skillDir: "C:/skill" },
      expectedFingerprint: snapshot.fingerprint,
    }), "STALE_INPUT");
    expect(treeSnapshot(project.cwd)).toEqual(currentTree);
  });

  it("rejects cyclic and non-JSON derived snapshot data before IO", async () => {
    const { project, sharedPath, localPath } = makeFixture();
    fs.writeFileSync(sharedPath, "ordinary: shared\n");
    fs.writeFileSync(localPath, "ordinary: local\n");
    const snapshot = dataOf(await readConfiguration({ project, profile: "spec-evolution/1" }));
    const before = treeSnapshot(project.cwd);
    const toJsonValue = {
      toJSON() {
        return { forged: true };
      },
    };
    const cyclicValue: Record<string, unknown> = {};
    cyclicValue.self = cyclicValue;

    for (const effective of [toJsonValue, cyclicValue]) {
      let result: Result<Proposal> | undefined;
      expect(() => {
        result = proposeLocalConfiguration({
          snapshot: { ...snapshot, effective } as unknown as Snapshot,
          patch: {},
          expectedFingerprint: snapshot.fingerprint,
        });
      }).not.toThrow();
      if (result === undefined) throw new Error("proposal returned no Result");
      expectFailure(result, "CONFIG_PATCH_INVALID");
    }
    expect(treeSnapshot(project.cwd)).toEqual(before);
  });

  it("preserves __proto__ and constructor as ordinary data and rejects unknown patch keys", async () => {
    const { project, localPath } = makeFixture();
    fs.writeFileSync(localPath, "'__proto__': { marker: inert }\nconstructor: preserved\nunknown: keep\n");
    const snapshot = dataOf(await readConfiguration({ project, profile: "spec-evolution/1" }));
    const before = treeSnapshot(project.cwd);
    expect(Object.hasOwn(snapshot.local.values, "__proto__")).toBe(true);
    expect(Object.hasOwn(snapshot.local.values, "constructor")).toBe(true);
    expect(snapshot.local.values["__proto__"]).toEqual({ marker: "inert" });
    expect(snapshot.local.values.constructor).toBe("preserved");

    const proposal = dataOf(proposeLocalConfiguration({
      snapshot,
      patch: { skillDir: "C:/skill" },
      expectedFingerprint: snapshot.fingerprint,
    }));
    const encoded = decodedYaml(onlyConfigurationWrite(proposal).bytes);
    expect(Object.hasOwn(encoded, "__proto__")).toBe(true);
    expect(Object.hasOwn(encoded, "constructor")).toBe(true);
    expect(encoded["__proto__"]).toEqual({ marker: "inert" });
    expect(encoded.constructor).toBe("preserved");

    const protoPatch = {
      ["__proto__"]: { marker: "must-not-apply" },
    } as unknown as LocalPatch;
    expectFailure(proposeLocalConfiguration({
      snapshot,
      patch: protoPatch,
      expectedFingerprint: snapshot.fingerprint,
    }), "CONFIG_PATCH_INVALID");
    expect(treeSnapshot(project.cwd)).toEqual(before);
  });

  it("proposes exactly one shared runner write and skips equivalent input", async () => {
    const { project, sharedPath, localPath } = makeFixture();
    const sharedBytes = Buffer.from("acceptance_command: shared-run\nsharedOnly: { nested: [keep] }\n");
    fs.writeFileSync(sharedPath, sharedBytes);
    fs.writeFileSync(localPath, "acceptanceCommand: old-local-run\nskillDir: C:/skill\n");
    const snapshot = dataOf(await readConfiguration({ project, profile: "spec-evolution/1" }));
    const before = treeSnapshot(project.cwd);

    const proposal = dataOf(proposeSharedConfiguration({
      snapshot,
      testRunner,
      expectedFingerprint: snapshot.fingerprint,
    }));
    const change = onlyConfigurationWrite(proposal, SHARED_FILE);
    expect(proposal.beforeFingerprint).toBe(snapshot.fingerprint);
    expect(proposal.writes.scope.root).toBe(project.cwd);
    expect(change.before).toEqual({ state: "loaded", sha256: rawSha256(sharedBytes) });
    expect(decodedYaml(change.bytes)).toEqual({
      acceptance_command: "shared-run",
      sharedOnly: { nested: ["keep"] },
      acceptance_runner: testRunner,
    });
    expect(proposal.changedKeys).toEqual(["acceptance_runner"]);
    expect(proposal.after.shared.sha256).toBe(rawSha256(change.bytes));
    expect(proposal.after.fingerprint).not.toBe(snapshot.fingerprint);
    expect(proposal.after.local).toEqual(snapshot.local);
    expect(proposal.after.testRunner).toEqual(testRunner);
    expect(proposal.after.acceptanceCommand).toBe("old-local-run");
    expect(proposal.after.acceptanceSource).toBe("local");

    const repeated = dataOf(proposeSharedConfiguration({
      snapshot: proposal.after,
      testRunner: {
        timeoutMs: testRunner.timeoutMs,
        file: [...testRunner.file],
        protocol: testRunner.protocol,
      },
      expectedFingerprint: proposal.after.fingerprint,
    }));
    expect(repeated.after).toEqual(proposal.after);
    expect(repeated.changedKeys).toEqual([]);
    expect(repeated.writes.changes).toEqual([]);
    expect(treeSnapshot(project.cwd)).toEqual(before);
  });

  it("carries the configured runner and legacy local command across proposal previews", async () => {
    const { project, sharedPath, localPath } = makeFixture();
    const { bytes } = dataOf(encodeRecord({
      format: "yaml",
      value: { acceptance_runner: testRunner, acceptance_command: "shared-run" },
    }));
    fs.writeFileSync(sharedPath, bytes);
    fs.writeFileSync(localPath, "acceptanceCommand: old-local-run\n");
    const snapshot = dataOf(await readConfiguration({ project, profile: "spec-evolution/1" }));
    const before = treeSnapshot(project.cwd);
    expect(snapshot.testRunner).toEqual(testRunner);
    expect(snapshot.configuredPolicy.graphTestExecution).toBe(true);

    const local = dataOf(proposeLocalConfiguration({
      snapshot,
      patch: { acceptance_command: "new-local-run" },
      expectedFingerprint: snapshot.fingerprint,
    }));
    expect(decodedYaml(onlyConfigurationWrite(local).bytes)).toEqual({
      acceptance_command: "new-local-run",
    });
    expect(local.after.shared).toEqual(snapshot.shared);
    expect(local.after.testRunner).toEqual(testRunner);
    expect(local.after.configuredPolicy.graphTestExecution).toBe(true);
    expect(local.after.acceptanceCommand).toBe("new-local-run");
    expect(local.after.acceptanceSource).toBe("local");

    const updatedRunner = { ...testRunner, timeoutMs: 45_000 };
    const shared = dataOf(proposeSharedConfiguration({
      snapshot: local.after,
      testRunner: updatedRunner,
      expectedFingerprint: local.after.fingerprint,
    }));
    expect(decodedYaml(onlyConfigurationWrite(shared, SHARED_FILE).bytes)).toEqual({
      acceptance_runner: updatedRunner,
      acceptance_command: "shared-run",
    });
    expect(shared.after.testRunner).toEqual(updatedRunner);
    expect(shared.after.configuredPolicy.graphTestExecution).toBe(true);
    expect(shared.after.local).toEqual(local.after.local);
    expect(shared.after.acceptanceCommand).toBe("new-local-run");
    expect(shared.after.acceptanceSource).toBe("local");
    expect(treeSnapshot(project.cwd)).toEqual(before);
  });

  it("rejects invalid runner fields and stale fingerprints before IO", async () => {
    const { project, sharedPath, localPath } = makeFixture();
    fs.writeFileSync(sharedPath, "sharedOnly: keep\n");
    fs.writeFileSync(localPath, "acceptance_command: old-local-run\n");
    const snapshot = dataOf(await readConfiguration({ project, profile: "spec-evolution/1" }));
    const before = treeSnapshot(project.cwd);

    for (const { runner, field } of [
      { runner: { ...testRunner, file: [] }, field: "acceptance_runner.file" },
      { runner: { ...testRunner, file: ["tools/node"] }, field: "acceptance_runner.file" },
      { runner: { ...testRunner, timeoutMs: 0 }, field: "acceptance_runner.timeoutMs" },
    ]) {
      const result = proposeSharedConfiguration({
        snapshot,
        testRunner: runner,
        expectedFingerprint: snapshot.fingerprint,
      });
      expectFailure(result, "CONFIG_PATCH_INVALID");
      expect(result).toMatchObject({ details: { effect: "none", issues: [{ field }] } });
    }
    expect(treeSnapshot(project.cwd)).toEqual(before);

    fs.writeFileSync(localPath, "acceptance_command: current-local-run\n");
    const current = dataOf(await readConfiguration({ project, profile: "spec-evolution/1" }));
    const currentTree = treeSnapshot(project.cwd);
    expect(current.fingerprint).not.toBe(snapshot.fingerprint);
    const stale = proposeSharedConfiguration({
      snapshot: current,
      testRunner,
      expectedFingerprint: snapshot.fingerprint,
    });
    expectFailure(stale, "STALE_INPUT");
    expect(stale).toMatchObject({ details: { effect: "none", retryable: true } });
    expect(treeSnapshot(project.cwd)).toEqual(currentTree);
  });
});
