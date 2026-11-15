// [TDD]-configuration_tests - configuration source, policy, proposal, and module acceptance.
// This file owns only tests/configuration.test.ts. Fixtures use real files and the
// real foundation/file-set paths; no production module is mocked.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire, syncBuiltinESMExports } from "node:module";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  proposeLocalConfiguration,
  readConfiguration,
} from "../src/foundation/config.js";
import type {
  ArtifactScope,
  Layer,
  LocalPatch,
  Policy,
  Profile,
  Proposal,
  Snapshot,
} from "../src/foundation/config-types.js";
import type {
  JsonValue,
  Write,
  WriteSet,
} from "../src/foundation/types.js";
import { decodeRecord } from "../src/foundation/yaml.js";
import type {
  ErrorCode,
  Failure,
  ProjectContext,
  Result,
  Sha256,
} from "../src/protocol/types.js";
import { applyFileSets } from "../src/transactions/mutations.js";
import { readRepositories, writeRepositories, type SetRepositoriesInput } from "../src/init/repository-config.js";

const SHARED_RELATIVE = "project-docs/.meta/config.yaml";
const LOCAL_RELATIVE = "project-docs/.meta/config.local.yaml";
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

const temporaryRoots = new Set<string>();
const retainedRepositoryFixtures = new Set<string>();
let configurationTimedOut = false;

interface ConfigurationFixture {
  root: string;
  project: ProjectContext;
  sharedPath: string;
  localPath: string;
}

interface TreeEntry {
  kind: "directory" | "file" | "symlink";
  path: string;
  sha256?: string;
  target?: string;
}

function pathIdentity(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isStrictlyWithin(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function makeTemporaryRoot(prefix: string): string {
  const root = path.resolve(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  if (!isStrictlyWithin(os.tmpdir(), root)) {
    throw new Error(`temporary fixture escaped os.tmpdir(): ${root}`);
  }
  temporaryRoots.add(root);
  return root;
}

function removeTemporaryRoot(root: string): void {
  const identity = pathIdentity(root);
  const owned = [...temporaryRoots].find((candidate) => pathIdentity(candidate) === identity);
  if (owned === undefined || !isStrictlyWithin(os.tmpdir(), owned)) {
    throw new Error(`refusing to remove an unowned fixture root: ${root}`);
  }
  fs.rmSync(owned, { recursive: true, force: true });
  temporaryRoots.delete(owned);
}

beforeEach(() => {
  if (configurationTimedOut)
    throw new Error("Prior configuration test timed out; its original fixture and environment remain preserved");
});
afterEach((context) => {
  const result = context.task.result;
  const timedOut = result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (result?.state === "fail" || timedOut) {
    if (timedOut) configurationTimedOut = true;
    for (const root of temporaryRoots) retainedRepositoryFixtures.add(root);
    console.error(JSON.stringify({ configurationTest: context.task.name, timedOut,
      errors: result?.errors?.map((error) => error.message) ?? [], retainedRepositoryFixtures: [...retainedRepositoryFixtures] }));
  }
  if (configurationTimedOut) return;
  const roots = [...temporaryRoots].sort((left, right) => right.length - left.length);
  for (const root of roots) if (!retainedRepositoryFixtures.has(root)) removeTemporaryRoot(root);
});

function makeFixture(): ConfigurationFixture {
  const root = makeTemporaryRoot("ait-configuration-");
  const docsRoot = path.join(root, "project-docs", "docs");
  const metaRoot = path.join(root, "project-docs", ".meta");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });
  return {
    root,
    project: {
      cwd: path.resolve(root),
      docsRoot: path.resolve(docsRoot),
      metaRoot: path.resolve(metaRoot),
    },
    sharedPath: path.join(metaRoot, "config.yaml"),
    localPath: path.join(metaRoot, "config.local.yaml"),
  };
}

function writeBytes(target: string, bytes: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
}

function rawSha256(bytes: string | Uint8Array): Sha256 {
  return createHash("sha256").update(bytes).digest("hex");
}

function treeSnapshot(root: string): TreeEntry[] {
  if (!fs.existsSync(root)) return [];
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
        entries.push({
          kind: "file",
          path: relative,
          sha256: rawSha256(fs.readFileSync(absolute)),
        });
      }
    }
  };
  visit(root);
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}

function failed(code: ErrorCode, error: string = code): Failure {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [],
      retryable: false,
      effect: "none",
    },
  };
}

function dataOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, received ${result.code}: ${result.error}\n${JSON.stringify(result)}`);
  }
  return result.data;
}

function failureOf<T>(result: Result<T>, code: ErrorCode): Failure {
  if (result.ok) throw new Error(`expected ${code}, received success`);
  expect(result.code).toBe(code);
  return result;
}

function defaultPolicy(): Policy {
  return {
    generationReceipts: "report",
    targetFileExistence: "warn",
    derivesResidue: "warn",
    artifactScopes: [],
  };
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort((left, right) => left.localeCompare(right));
}

function decodedYaml(bytes: Uint8Array): Record<string, JsonValue> {
  const decoded = dataOf(decodeRecord({ format: "yaml", bytes }));
  if (decoded.value === null || typeof decoded.value !== "object" || Array.isArray(decoded.value)) {
    throw new Error("proposal YAML was not an object");
  }
  return decoded.value;
}

function onlyWrite(proposal: Proposal): Extract<Write, { action: "write" }> {
  expect(proposal.writes.changes).toHaveLength(1);
  const change = proposal.writes.changes[0];
  if (change === undefined || change.action !== "write") {
    throw new Error("expected one local configuration write");
  }
  return change;
}

async function executeProposal(
  fixture: ConfigurationFixture,
  profile: Profile,
  proposal: Proposal,
): Promise<Result<{ changed: string[] }>> {
  const current = await readConfiguration({ project: fixture.project, profile });
  if (!current.ok) return current;
  if (current.data.fingerprint !== proposal.beforeFingerprint) {
    return failed("STALE_INPUT", "configuration proposal source changed");
  }
  return applyFileSets({ fileSets: [proposal.writes] });
}

// Compile-time configuration boundaries are checked by the normal TypeScript build.
function typeBoundaryExamples(): void {
  const project: ProjectContext = { cwd: "C:/project", docsRoot: "C:/project/project-docs/docs", metaRoot: "C:/project/project-docs/.meta" };
  const layer: Layer = { file: LOCAL_RELATIVE, state: "absent", sha256: null, values: {} };
  const policy = defaultPolicy();
  const profile: Profile = "spec-evolution/1";
  const scope: ArtifactScope = {
    prefix: "tests",
    parentSuffix: ":TEST",
    enforcement: "block",
    exemptPaths: [],
    exemptTestSplits: [],
  };
  const patch: LocalPatch = { acceptance_command: "npm test" };
  const writeSet: WriteSet = { scope: { root: project.cwd }, changes: [] };

  // @ts-expect-error profile values are closed and cannot invent a downgrade mode.
  const invalidProfile: Profile = "legacy";
  // @ts-expect-error a new snapshot cannot be constructed without its source fingerprint.
  const missingFingerprint: Snapshot = {
    project,
    profile,
    shared: layer,
    local: layer,
    effective: {},
    acceptanceCommand: null,
    acceptanceSource: null,
    configuredPolicy: policy,
    strictCore: true,
  };
  // @ts-expect-error LocalPatch is a closed set of writable machine fields.
  const invalidPatch: LocalPatch = { governanceBypass: true };
  void [scope, patch, writeSet, invalidProfile, missingFingerprint, invalidPatch];
}
void typeBoundaryExamples;

async function withRepositoryFixture<T>(work: (input: { project: ProjectContext; home: string; target: string }) => Promise<T>): Promise<T> {
  const fixture = makeFixture();
  return work({
    project: fixture.project,
    home: fixture.root,
    target: path.join(fixture.project.metaRoot, "repositories.yaml"),
  });
}
function replaceRepositoryFixture(project: ProjectContext, value: SetRepositoriesInput) {
  return writeRepositories({ project, value });
}

describe("quality_configuration_tests", () => {
  it("collects every planned run group and contains no disabled test modifiers", () => {
    const source = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
    for (const group of [
      "quality_configuration_tests",
      "unit_config_store",
      "unit_configuration_types",
      "module_configuration_configuration_tests",
    ]) {
      expect(source).toContain(`describe(\"${group}\"`);
    }
    for (const modifier of ["only", "skip", "todo"]) {
      expect(source).not.toContain(`.${modifier}(`);
      expect(source).not.toContain(`.${modifier}.`);
    }
  });

  it("cleanup removes only a registered temporary root", () => {
    const first = makeTemporaryRoot("ait-configuration-cleanup-a-");
    const second = makeTemporaryRoot("ait-configuration-cleanup-b-");
    writeBytes(path.join(first, "owned.txt"), "first");
    writeBytes(path.join(second, "owned.txt"), "second");

    expect(() => removeTemporaryRoot(path.dirname(first))).toThrow(/unowned fixture root/);
    expect(fs.existsSync(first)).toBe(true);
    expect(fs.existsSync(second)).toBe(true);

    removeTemporaryRoot(first);
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.readFileSync(path.join(second, "owned.txt"), "utf8")).toBe("second");
  });

  it("observes a real malformed source without writes or secret disclosure", async () => {
    const fixture = makeFixture();
    writeBytes(
      fixture.sharedPath,
      "private_token: CONFIGURATION_SECRET_SENTINEL\nbroken: [unterminated\n",
    );
    const before = treeSnapshot(fixture.root);

    const failure = failureOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
      "CONFIG_UNREADABLE",
    );

    expect(treeSnapshot(fixture.root)).toEqual(before);
    expect(JSON.stringify(failure)).toContain("config.yaml");
    expect(JSON.stringify(failure)).not.toContain("CONFIGURATION_SECRET_SENTINEL");
  });
});

describe("unit_config_store", () => {
  it("reads two absent layers without creating files and binds profile into the fingerprint", async () => {
    const fixture = makeFixture();
    const before = treeSnapshot(fixture.root);
    const legacy = dataOf(
      await readConfiguration({ project: fixture.project, profile: "legacy-v019" }),
    );
    const current = dataOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
    );

    expect(treeSnapshot(fixture.root)).toEqual(before);
    expect(current.project).toEqual(fixture.project);
    expect(current.shared).toEqual({
      file: SHARED_RELATIVE,
      state: "absent",
      sha256: null,
      values: {},
    });
    expect(current.local).toEqual({
      file: LOCAL_RELATIVE,
      state: "absent",
      sha256: null,
      values: {},
    });
    expect(current.effective).toEqual({});
    expect(current.acceptanceCommand).toBeNull();
    expect(current.acceptanceSource).toBeNull();
    expect(current.configuredPolicy).toEqual(defaultPolicy());
    expect(current.strictCore).toBe(true);
    expect(legacy.strictCore).toBe(false);
    expect(current.fingerprint).toMatch(SHA256_PATTERN);
    expect(legacy.fingerprint).toMatch(SHA256_PATTERN);
    expect(current.fingerprint).not.toBe(legacy.fingerprint);
  });

  it.each(["legacy-v019", "spec-evolution/1"] as const)(
    "v035_configuration_continuity keeps ordinary nested mutations local to one read (%s)",
    async (profile) => {
      const fixture = makeFixture();
      const sharedBytes = Buffer.from(
        "# shared CRLF\r\nordinary: { detail: { value: shared }, items: [one, two] }\r\nacceptance_command: shared-run\r\n",
        "utf8",
      );
      const localBytes = Buffer.from(
        "ordinary: { detail: { value: local }, items: [three, four] }\nacceptanceCommand: local-run\n",
        "utf8",
      );
      writeBytes(fixture.sharedPath, sharedBytes);
      writeBytes(fixture.localPath, localBytes);
      dataOf(await replaceRepositoryFixture(fixture.project, {
        hostUrl: path.join(fixture.root, "host.git"),
        docsUrl: path.join(fixture.root, "docs.git"),
      }));
      const repositoriesPath = path.join(fixture.project.metaRoot, "repositories.yaml");
      const repositoriesBytes = fs.readFileSync(repositoriesPath);
      const snapshot = dataOf(await readConfiguration({ project: fixture.project, profile }));
      const originalFingerprint = snapshot.fingerprint;

      for (const [name, values] of [
        ["shared", snapshot.shared.values],
        ["local", snapshot.local.values],
        ["effective", snapshot.effective],
      ] as const) {
        const ordinary = values.ordinary as { detail: { value: string }; items: string[] };
        ordinary.detail.value = `${name}-changed`;
        ordinary.items[0] = `${name}-assigned`;
        ordinary.items.push(`${name}-appended`);
        expect(ordinary.detail.value).toBe(`${name}-changed`);
        expect(ordinary.items[0]).toBe(`${name}-assigned`);
        expect(ordinary.items.at(-1)).toBe(`${name}-appended`);
      }

      const reread = dataOf(await readConfiguration({ project: fixture.project, profile }));
      expect(reread.shared.values.ordinary).toEqual({
        detail: { value: "shared" }, items: ["one", "two"],
      });
      expect(reread.local.values.ordinary).toEqual({
        detail: { value: "local" }, items: ["three", "four"],
      });
      expect(reread.effective.ordinary).toEqual({
        detail: { value: "local" }, items: ["three", "four"],
      });
      expect(reread.fingerprint).toBe(originalFingerprint);
      expect(reread.shared.sha256).toBe(rawSha256(sharedBytes));
      expect(reread.local.sha256).toBe(rawSha256(localBytes));
      expect(fs.readFileSync(fixture.sharedPath)).toEqual(sharedBytes);
      expect(fs.readFileSync(fixture.localPath)).toEqual(localBytes);
      expect(fs.readFileSync(repositoriesPath)).toEqual(repositoriesBytes);
    },
  );

  it("merges ordinary keys, resolves the local command, and fingerprints exact source bytes", async () => {
    const fixture = makeFixture();
    const sharedBytes = Buffer.from(
      "# shared CRLF\r\nordinary: shared\r\nsharedOnly: [one, two]\r\nacceptance_command: '  shared-run  '\r\ngeneration_receipts:\r\n  enforcement: block\r\ntarget_file_existence:\r\n  enforcement: block\r\nderives_residue:\r\n  enforcement: block\r\n",
      "utf8",
    );
    const localBytes = Buffer.from(
      "ordinary: local\nlocalOnly: { keep: true }\nacceptanceCommand: '  local-run  '\nskillDir: C:/machine/skill\n",
      "utf8",
    );
    writeBytes(fixture.sharedPath, sharedBytes);
    writeBytes(fixture.localPath, localBytes);
    const before = treeSnapshot(fixture.root);

    const snapshot = dataOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
    );

    expect(treeSnapshot(fixture.root)).toEqual(before);
    expect(snapshot.shared).toMatchObject({
      file: SHARED_RELATIVE,
      state: "loaded",
      sha256: rawSha256(sharedBytes),
    });
    expect(snapshot.local).toMatchObject({
      file: LOCAL_RELATIVE,
      state: "loaded",
      sha256: rawSha256(localBytes),
    });
    expect(snapshot.shared.values).toMatchObject({ ordinary: "shared", sharedOnly: ["one", "two"] });
    expect(snapshot.local.values).toMatchObject({ ordinary: "local", localOnly: { keep: true } });
    expect(snapshot.effective).toMatchObject({
      ordinary: "local",
      sharedOnly: ["one", "two"],
      localOnly: { keep: true },
      skillDir: "C:/machine/skill",
    });
    expect(snapshot.acceptanceCommand).toBe("local-run");
    expect(snapshot.acceptanceSource).toBe("local");
    expect(snapshot.configuredPolicy).toMatchObject({
      generationReceipts: "block",
      targetFileExistence: "block",
      derivesResidue: "block",
    });
    expect(snapshot.strictCore).toBe(true);

    const sameValuesDifferentBytes = Buffer.from(
      sharedBytes.toString("utf8").replace("# shared CRLF", "# changed comment"),
      "utf8",
    );
    writeBytes(fixture.sharedPath, sameValuesDifferentBytes);
    const reread = dataOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
    );
    expect(reread.shared.values).toEqual(snapshot.shared.values);
    expect(reread.shared.sha256).toBe(rawSha256(sameValuesDifferentBytes));
    expect(reread.fingerprint).not.toBe(snapshot.fingerprint);

    const legacy = dataOf(
      await readConfiguration({ project: fixture.project, profile: "legacy-v019" }),
    );
    expect(legacy.strictCore).toBe(false);
    expect(legacy.acceptanceCommand).toBe("local-run");
    expect(legacy.fingerprint).not.toBe(reread.fingerprint);
  });

  it.each([
    ["acceptance_command", "acceptanceCommand"],
    ["acceptanceCommand", "acceptance_command"],
  ] as const)(
    "resolves cross-layer aliases before applying local precedence (%s over %s)",
    async (localKey, sharedKey) => {
      const fixture = makeFixture();
      writeBytes(fixture.sharedPath, `${sharedKey}: '  shared-run  '\n`);
      writeBytes(fixture.localPath, `${localKey}: '  local-run  '\n`);
      const snapshot = dataOf(
        await readConfiguration({ project: fixture.project, profile: "legacy-v019" }),
      );
      expect(snapshot.acceptanceCommand).toBe("local-run");
      expect(snapshot.acceptanceSource).toBe("local");
    },
  );

  it.each([
    "''",
    "'   '",
    "null",
  ])("treats a local %s command as fallback to the shared command", async (localValue) => {
    const fixture = makeFixture();
    writeBytes(fixture.sharedPath, "acceptance_command: shared-run\n");
    writeBytes(fixture.localPath, `acceptanceCommand: ${localValue}\n`);
    const snapshot = dataOf(
      await readConfiguration({ project: fixture.project, profile: "legacy-v019" }),
    );
    expect(snapshot.acceptanceCommand).toBe("shared-run");
    expect(snapshot.acceptanceSource).toBe("shared");
  });

  it.each(["config.yaml", "config.local.yaml"])(
    "accepts equal trimmed aliases in %s without changing source bytes",
    async (fileName) => {
      const fixture = makeFixture();
      const target = path.join(fixture.project.metaRoot, fileName);
      const bytes = Buffer.from(
        "acceptance_command: '  npm test  '\nacceptanceCommand: npm test\n",
        "utf8",
      );
      writeBytes(target, bytes);
      const before = treeSnapshot(fixture.root);
      const snapshot = dataOf(
        await readConfiguration({ project: fixture.project, profile: "legacy-v019" }),
      );
      expect(snapshot.acceptanceCommand).toBe("npm test");
      expect(treeSnapshot(fixture.root)).toEqual(before);
      expect(fs.readFileSync(target)).toEqual(bytes);
    },
  );

  it.each(["config.yaml", "config.local.yaml"])(
    "rejects conflicting aliases in %s even when the other layer is healthy",
    async (fileName) => {
      const fixture = makeFixture();
      writeBytes(fixture.sharedPath, "acceptance_command: shared-run\n");
      writeBytes(fixture.localPath, "acceptanceCommand: local-run\n");
      writeBytes(
        path.join(fixture.project.metaRoot, fileName),
        "acceptance_command: python-run\nacceptanceCommand: node-run\n",
      );
      const before = treeSnapshot(fixture.root);
      failureOf(
        await readConfiguration({ project: fixture.project, profile: "legacy-v019" }),
        "CONFIG_UNREADABLE",
      );
      expect(treeSnapshot(fixture.root)).toEqual(before);
    },
  );

  it.each([
    ["config.yaml", "acceptance_command", "42"],
    ["config.yaml", "acceptanceCommand", "[npm, test]"],
    ["config.local.yaml", "acceptance_command", "true"],
    ["config.local.yaml", "acceptanceCommand", "{ command: npm test }"],
  ] as const)(
    "rejects a non-string command in %s (%s)",
    async (fileName, key, value) => {
      const fixture = makeFixture();
      writeBytes(fixture.sharedPath, "acceptance_command: shared-run\n");
      writeBytes(fixture.localPath, "acceptanceCommand: local-run\n");
      writeBytes(path.join(fixture.project.metaRoot, fileName), `${key}: ${value}\n`);
      failureOf(
        await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
        "CONFIG_UNREADABLE",
      );
    },
  );

  it.each(["config.yaml", "config.local.yaml"])(
    "does not let a healthy layer hide corrupt YAML in %s",
    async (fileName) => {
      const fixture = makeFixture();
      writeBytes(fixture.sharedPath, "acceptance_command: shared-run\n");
      writeBytes(fixture.localPath, "acceptanceCommand: local-run\n");
      writeBytes(path.join(fixture.project.metaRoot, fileName), "broken: [unterminated\n");
      failureOf(
        await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
        "CONFIG_UNREADABLE",
      );
    },
  );

  it.each(["skillDir", "cliPath", "wrapperPath"] as const)(
    "validates the known local machine field %s",
    async (field) => {
      const fixture = makeFixture();
      writeBytes(fixture.localPath, `${field}: [not, a, string]\n`);
      failureOf(
        await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
        "CONFIG_UNREADABLE",
      );
    },
  );

  it("normalizes legacy policy facts while strictCore remains mandatory for the new profile", async () => {
    const fixture = makeFixture();
    writeBytes(
      fixture.sharedPath,
      [
        "generation_receipts:",
        "  enforcement: report",
        "target_file_existence:",
        "  enforcement: warn",
        "derives_residue:",
        "  enforcement: warn",
        "artifact_scopes:",
        "  tests/:",
        "    parent_suffix: ':TEST'",
        "    enforcement: warn",
        "    exempt_paths: [tests/z.ts, tests/a.ts, tests/z.ts]",
        "    exempt_test_splits: ['[FSD]-demo:TEST', '[FSD]-demo:TEST']",
        "",
      ].join("\n"),
    );
    const current = dataOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
    );
    const legacy = dataOf(
      await readConfiguration({ project: fixture.project, profile: "legacy-v019" }),
    );
    expect(current.configuredPolicy).toEqual({
      generationReceipts: "report",
      targetFileExistence: "warn",
      derivesResidue: "warn",
      artifactScopes: [
        {
          prefix: "tests",
          parentSuffix: ":TEST",
          enforcement: "warn",
          exemptPaths: ["tests/a.ts", "tests/z.ts"],
          exemptTestSplits: ["[FSD]-demo:TEST"],
        },
      ],
    });
    expect(current.strictCore).toBe(true);
    expect(legacy.strictCore).toBe(false);
  });

  it.each([
    ["generation receipts array", "generation_receipts: []\n"],
    ["generation receipts strength", "generation_receipts: { enforcement: ignore }\n"],
    ["target existence strength", "target_file_existence: { enforcement: report }\n"],
    ["derives residue strength", "derives_residue: { enforcement: ignore }\n"],
    ["artifact scopes array", "artifact_scopes: []\n"],
    ["artifact suffix", "artifact_scopes: { tests: { parent_suffix: TEST } }\n"],
    ["artifact exemption", "artifact_scopes: { tests: { parent_suffix: ':TEST', exempt_paths: nope } }\n"],
  ] as const)("rejects malformed configured policy: %s", async (_name, yaml) => {
    const fixture = makeFixture();
    writeBytes(fixture.sharedPath, yaml);
    failureOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
      "CONFIG_UNREADABLE",
    );
  });

  it("returns a side-effect-free no-op proposal for empty and undefined patches", async () => {
    const fixture = makeFixture();
    writeBytes(fixture.sharedPath, "acceptance_command: shared-run\nsharedOnly: keep\n");
    writeBytes(fixture.localPath, "skillDir: C:/skill\nunknown: keep\n");
    const snapshot = dataOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
    );
    const before = treeSnapshot(fixture.root);

    for (const patch of [
      {},
      { skillDir: undefined } as unknown as LocalPatch,
    ]) {
      const proposal = dataOf(
        proposeLocalConfiguration({
          snapshot,
          patch,
          expectedFingerprint: snapshot.fingerprint,
        }),
      );
      expect(proposal.beforeFingerprint).toBe(snapshot.fingerprint);
      expect(proposal.after.fingerprint).toBe(snapshot.fingerprint);
      expect(proposal.changedKeys).toEqual([]);
      expect(proposal.writes.scope.root).toBe(fixture.project.cwd);
      expect(proposal.writes.changes).toEqual([]);
    }
    expect(treeSnapshot(fixture.root)).toEqual(before);
  });

  it("proposes one finite local write, canonicalizes aliases, and preserves unknown local data", async () => {
    const fixture = makeFixture();
    const sharedBytes = Buffer.from("acceptance_command: shared-run\nsharedOnly: keep\n", "utf8");
    const localBytes = Buffer.from(
      "acceptanceCommand: old-run\nunknown: { nested: [keep] }\nskillDir: C:/old-skill\n",
      "utf8",
    );
    writeBytes(fixture.sharedPath, sharedBytes);
    writeBytes(fixture.localPath, localBytes);
    const snapshot = dataOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
    );
    const before = treeSnapshot(fixture.root);

    const proposal = dataOf(
      proposeLocalConfiguration({
        snapshot,
        patch: { acceptance_command: "new-run", cliPath: "C:/ait/bin.js" },
        expectedFingerprint: snapshot.fingerprint,
      }),
    );
    const change = onlyWrite(proposal);
    expect(treeSnapshot(fixture.root)).toEqual(before);
    expect(fs.readFileSync(fixture.sharedPath)).toEqual(sharedBytes);
    expect(fs.readFileSync(fixture.localPath)).toEqual(localBytes);
    expect(proposal.beforeFingerprint).toBe(snapshot.fingerprint);
    expect(proposal.writes.scope.root).toBe(fixture.project.cwd);
    expect(proposal.writes.scope.allowRoot ?? false).toBe(false);
    expect(change.path).toBe(LOCAL_RELATIVE);
    expect(change.before).toEqual({ state: "loaded", sha256: rawSha256(localBytes) });
    expect(decodedYaml(change.bytes)).toEqual({
      acceptance_command: "new-run",
      cliPath: "C:/ait/bin.js",
      skillDir: "C:/old-skill",
      unknown: { nested: ["keep"] },
    });
    expect(sorted(proposal.changedKeys)).toEqual(
      sorted(["acceptanceCommand", "acceptance_command", "cliPath"]),
    );
    expect(proposal.after.acceptanceCommand).toBe("new-run");
    expect(proposal.after.acceptanceSource).toBe("local");
    expect(proposal.after.local.sha256).toBe(rawSha256(change.bytes));
    expect(proposal.after.fingerprint).not.toBe(snapshot.fingerprint);
  });

  it("normalizes equal dual aliases to snake case and models null as shared fallback", async () => {
    const fixture = makeFixture();
    writeBytes(fixture.sharedPath, "acceptance_command: shared-run\n");
    writeBytes(fixture.localPath, "acceptanceCommand: old-run\nunknown: keep\n");
    const snapshot = dataOf(
      await readConfiguration({ project: fixture.project, profile: "legacy-v019" }),
    );

    const equal = dataOf(
      proposeLocalConfiguration({
        snapshot,
        patch: { acceptance_command: "new-run", acceptanceCommand: "new-run" },
        expectedFingerprint: snapshot.fingerprint,
      }),
    );
    expect(decodedYaml(onlyWrite(equal).bytes)).toEqual({
      acceptance_command: "new-run",
      unknown: "keep",
    });

    const fallback = dataOf(
      proposeLocalConfiguration({
        snapshot,
        patch: { acceptanceCommand: null },
        expectedFingerprint: snapshot.fingerprint,
      }),
    );
    expect(fallback.after.acceptanceCommand).toBe("shared-run");
    expect(fallback.after.acceptanceSource).toBe("shared");
  });

  it("rejects stale fingerprints, conflicting aliases, and unknown writable keys before IO", async () => {
    const fixture = makeFixture();
    writeBytes(fixture.localPath, "acceptance_command: old-run\nunknown: keep\n");
    const snapshot = dataOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
    );
    const before = treeSnapshot(fixture.root);

    failureOf(
      proposeLocalConfiguration({
        snapshot,
        patch: { skillDir: "C:/skill" },
        expectedFingerprint: "0".repeat(64),
      }),
      "STALE_INPUT",
    );
    failureOf(
      proposeLocalConfiguration({
        snapshot,
        patch: { acceptance_command: "one", acceptanceCommand: "two" },
        expectedFingerprint: snapshot.fingerprint,
      }),
      "CONFIG_PATCH_INVALID",
    );
    failureOf(
      proposeLocalConfiguration({
        snapshot,
        patch: { governanceBypass: true } as unknown as LocalPatch,
        expectedFingerprint: snapshot.fingerprint,
      }),
      "CONFIG_PATCH_INVALID",
    );
    expect(treeSnapshot(fixture.root)).toEqual(before);
  });

  it("rejects cyclic and non-JSON derived snapshot data before IO", async () => {
    const fixture = makeFixture();
    writeBytes(fixture.sharedPath, "ordinary: shared\n");
    writeBytes(fixture.localPath, "ordinary: local\n");
    const snapshot = dataOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
    );
    const before = treeSnapshot(fixture.root);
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
      failureOf(result, "CONFIG_PATCH_INVALID");
    }
    expect(treeSnapshot(fixture.root)).toEqual(before);
  });

  it("preserves __proto__ and constructor as ordinary data and rejects unknown patch keys", async () => {
    const fixture = makeFixture();
    writeBytes(
      fixture.localPath,
      "'__proto__': { marker: inert }\nconstructor: preserved\nunknown: keep\n",
    );
    const snapshot = dataOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
    );
    expect(Object.hasOwn(snapshot.local.values, "__proto__")).toBe(true);
    expect(Object.hasOwn(snapshot.local.values, "constructor")).toBe(true);
    expect(snapshot.local.values["__proto__"]).toEqual({ marker: "inert" });
    expect(snapshot.local.values.constructor).toBe("preserved");

    const proposal = dataOf(
      proposeLocalConfiguration({
        snapshot,
        patch: { skillDir: "C:/skill" },
        expectedFingerprint: snapshot.fingerprint,
      }),
    );
    const encoded = decodedYaml(onlyWrite(proposal).bytes);
    expect(Object.hasOwn(encoded, "__proto__")).toBe(true);
    expect(Object.hasOwn(encoded, "constructor")).toBe(true);
    expect(encoded["__proto__"]).toEqual({ marker: "inert" });
    expect(encoded.constructor).toBe("preserved");

    const before = treeSnapshot(fixture.root);
    const protoPatch = {
      ["__proto__"]: { marker: "must-not-apply" },
    } as unknown as LocalPatch;
    failureOf(
      proposeLocalConfiguration({
        snapshot,
        patch: protoPatch,
        expectedFingerprint: snapshot.fingerprint,
      }),
      "CONFIG_PATCH_INVALID",
    );
    expect(treeSnapshot(fixture.root)).toEqual(before);
  });

  it("rejects invalid profiles and project identities without creating configuration files", async () => {
    const fixture = makeFixture();
    const before = treeSnapshot(fixture.root);
    failureOf(
      await readConfiguration({
        project: fixture.project,
        profile: "legacy" as Profile,
      }),
      "USAGE_ERROR",
    );
    const outsideMeta = makeTemporaryRoot("ait-configuration-outside-meta-");
    failureOf(
      await readConfiguration({
        project: { ...fixture.project, metaRoot: outsideMeta },
        profile: "spec-evolution/1",
      }),
      "USAGE_ERROR",
    );
    expect(treeSnapshot(fixture.root)).toEqual(before);
  });
});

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
    expect(absent.state).toBe("absent");
    expect(absent.sha256).toBeNull();
    expect(loaded.state).toBe("loaded");
    expect(loaded.sha256).toMatch(SHA256_PATTERN);
    expect(profiles).toEqual(["legacy-v019", "spec-evolution/1"]);
    expect(defaultPolicy()).toEqual({
      generationReceipts: "report",
      targetFileExistence: "warn",
      derivesResidue: "warn",
      artifactScopes: [],
    });
  });

  it("has no runtime or upper-layer dependency in the configuration contract file", () => {
    const target = path.resolve("src/foundation/config-types.ts");
    const source = fs.readFileSync(target, "utf8");
    const imports = source.match(/^import[^;]+;/gm) ?? [];
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.every((statement) => statement.startsWith("import type "))).toBe(true);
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

describe("module_configuration_configuration_tests", () => {
  it("replaces complete repository configuration across A to B to A within one file", async () => {
    await withRepositoryFixture(async ({ project, home, target }) => {
      const a: SetRepositoriesInput = { hostUrl: path.join(home, "host A.git"), docsUrl: path.join(home, "docs A.git"), hostBranch: "host-A", docsBranch: "docs-A" };
      const b: SetRepositoriesInput = { hostUrl: path.join(home, "host B.git"), docsUrl: path.join(home, "docs B.git") };
      const initial = treeSnapshot(project.cwd);
      expect(fs.existsSync(target)).toBe(false);

      const first = dataOf(await replaceRepositoryFixture(project, a));
      const firstBytes = fs.readFileSync(target);
      const unchanged = treeSnapshot(project.cwd);
      expect(await replaceRepositoryFixture(project, a)).toEqual({ ok: true, data: first });
      expect(treeSnapshot(project.cwd)).toEqual(unchanged);
      expect(fs.readFileSync(target)).toEqual(firstBytes);

      const second = dataOf(await replaceRepositoryFixture(project, b));
      expect(fs.readFileSync(target)).not.toEqual(firstBytes);
      expect(second.repositories.host).not.toHaveProperty("branch");
      expect(second.repositories.docs).not.toHaveProperty("branch");

      const result = dataOf(await replaceRepositoryFixture(project, a));
      expect(result.repositories).toEqual(first.repositories);
      expect(fs.readFileSync(target)).toEqual(firstBytes);
      expect(treeSnapshot(project.cwd).filter((entry) => entry.path !== "project-docs/.meta/repositories.yaml")).toEqual(initial);
      expect(dataOf(await readRepositories({ project }))).toEqual(result);
    });
  });

  it("reports a repository configuration write failure and preserves the previous bytes", async () => {
    await withRepositoryFixture(async ({ project, home, target }) => {
      const a = { hostUrl: path.join(home, "host A.git"), docsUrl: path.join(home, "docs A.git") };
      const b = { hostUrl: path.join(home, "host B.git"), docsUrl: path.join(home, "docs B.git") };
      dataOf(await replaceRepositoryFixture(project, a));
      const beforeBytes = fs.readFileSync(target);
      const before = treeSnapshot(project.cwd);
      const mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
      const rename = mutableFs.renameSync.bind(mutableFs);
      let failures = 0;
      const fault = vi.spyOn(mutableFs, "renameSync").mockImplementation((from, to) => {
        if (failures === 0 && pathIdentity(String(to)) === pathIdentity(target)) {
          failures += 1;
          throw Object.assign(new Error("controlled repository configuration write failure"), { code: "EIO" });
        }
        return rename(from, to);
      });
      try {
        // io.ts imports native ESM fs exports; synchronize the installed CJS spy.
        syncBuiltinESMExports();
        const failure = failureOf(await replaceRepositoryFixture(project, b), "WRITE_FAILED");
        expect(failure.details?.effect).toBe("none");
        expect(failure.error).toContain("controlled repository configuration write failure");
      } finally {
        fault.mockRestore();
        syncBuiltinESMExports();
      }
      expect(failures).toBe(1);
      expect(fs.readFileSync(target)).toEqual(beforeBytes);
      expect(treeSnapshot(project.cwd)).toEqual(before);

      const result = dataOf(await replaceRepositoryFixture(project, b));
      expect(result.repositories.host.url).toBe(b.hostUrl);
      expect(dataOf(await readRepositories({ project }))).toEqual(result);
    });
  });

  it("v035_configuration_continuity reads, proposes, commits a finite file set, and rereads one coherent snapshot", async () => {
    const fixture = makeFixture();
    const sharedBytes = Buffer.from(
      "acceptance_command: shared-run\nteamValue: shared\ngeneration_receipts: { enforcement: report }\nordinary: { detail: { value: shared }, items: [one, two] }\n",
      "utf8",
    );
    const localBytes = Buffer.from(
      "acceptanceCommand: old-run\nmachineValue: old\nunknown: { preserve: true }\nordinary: { detail: { value: local }, items: [three, four] }\n",
      "utf8",
    );
    writeBytes(fixture.sharedPath, sharedBytes);
    writeBytes(fixture.localPath, localBytes);
    dataOf(await replaceRepositoryFixture(fixture.project, {
      hostUrl: path.join(fixture.root, "host.git"),
      docsUrl: path.join(fixture.root, "docs.git"),
    }));
    const repositoriesPath = path.join(fixture.project.metaRoot, "repositories.yaml");
    const repositoriesBytes = fs.readFileSync(repositoriesPath);
    const originalRoot = treeSnapshot(fixture.root);

    const returnedSnapshot = dataOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
    );
    const originalFingerprint = returnedSnapshot.fingerprint;
    for (const [name, values] of [
      ["shared", returnedSnapshot.shared.values],
      ["local", returnedSnapshot.local.values],
      ["effective", returnedSnapshot.effective],
    ] as const) {
      const ordinary = values.ordinary as { detail: { value: string }; items: string[] };
      ordinary.detail.value = `${name}-changed`;
      ordinary.items[0] = `${name}-assigned`;
      ordinary.items.push(`${name}-appended`);
      expect(ordinary.detail.value).toBe(`${name}-changed`);
      expect(ordinary.items[0]).toBe(`${name}-assigned`);
      expect(ordinary.items.at(-1)).toBe(`${name}-appended`);
    }

    const snapshot = dataOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
    );
    expect(snapshot.shared.values.ordinary).toEqual({
      detail: { value: "shared" }, items: ["one", "two"],
    });
    expect(snapshot.local.values.ordinary).toEqual({
      detail: { value: "local" }, items: ["three", "four"],
    });
    expect(snapshot.effective.ordinary).toEqual({
      detail: { value: "local" }, items: ["three", "four"],
    });
    expect(snapshot.fingerprint).toBe(originalFingerprint);
    expect(snapshot.shared.sha256).toBe(rawSha256(sharedBytes));
    expect(snapshot.local.sha256).toBe(rawSha256(localBytes));
    expect(fs.readFileSync(fixture.sharedPath)).toEqual(sharedBytes);
    expect(fs.readFileSync(fixture.localPath)).toEqual(localBytes);
    expect(fs.readFileSync(repositoriesPath)).toEqual(repositoriesBytes);
    expect(treeSnapshot(fixture.root)).toEqual(originalRoot);
    failureOf(
      proposeLocalConfiguration({
        snapshot,
        patch: {
          acceptance_command: "npm run acceptance",
          machineValue: "new",
        } as unknown as LocalPatch,
        expectedFingerprint: snapshot.fingerprint,
      }),
      "CONFIG_PATCH_INVALID",
    );
    // machineValue is intentionally not writable: the rejected attempt leaves the
    // real sources unchanged before the valid module flow is committed.
    expect(treeSnapshot(fixture.root)).toEqual(originalRoot);

    const validProposal = dataOf(
      proposeLocalConfiguration({
        snapshot,
        patch: {
          acceptance_command: "npm run acceptance",
          wrapperPath: "C:/ait/wrapper.cmd",
        },
        expectedFingerprint: snapshot.fingerprint,
      }),
    );
    expect(treeSnapshot(fixture.root)).toEqual(originalRoot);
    const result = dataOf(
      await executeProposal(fixture, "spec-evolution/1", validProposal),
    );
    expect(result.changed).toEqual([path.resolve(fixture.localPath)]);
    expect(fs.readFileSync(fixture.sharedPath)).toEqual(sharedBytes);
    expect(fs.readFileSync(fixture.localPath)).toEqual(Buffer.from(onlyWrite(validProposal).bytes));
    expect(fs.readFileSync(repositoriesPath)).toEqual(repositoriesBytes);

    const reread = dataOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
    );
    expect(reread.fingerprint).toBe(validProposal.after.fingerprint);
    expect(reread.acceptanceCommand).toBe("npm run acceptance");
    expect(reread.acceptanceSource).toBe("local");
    expect(reread.effective).toMatchObject({
      teamValue: "shared",
      unknown: { preserve: true },
      ordinary: { detail: { value: "local" }, items: ["three", "four"] },
      wrapperPath: "C:/ait/wrapper.cmd",
    });
    expect(reread.strictCore).toBe(true);
    expect(treeSnapshot(fixture.root).filter((entry) => entry.path !== LOCAL_RELATIVE)).toEqual(
      originalRoot.filter((entry) => entry.path !== LOCAL_RELATIVE),
    );
  });

  it("rejects an independently changed shared source before local writes", async () => {
    const fixture = makeFixture();
    const sharedBefore = Buffer.from("acceptance_command: shared-run\nteamValue: before\n", "utf8");
    const localBefore = Buffer.from("skillDir: C:/old\nunknown: keep\n", "utf8");
    writeBytes(fixture.sharedPath, sharedBefore);
    writeBytes(fixture.localPath, localBefore);
    const snapshot = dataOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
    );
    const proposal = dataOf(
      proposeLocalConfiguration({
        snapshot,
        patch: { skillDir: "C:/new" },
        expectedFingerprint: snapshot.fingerprint,
      }),
    );
    const sharedDrift = Buffer.from(
      "acceptance_command: shared-run\nteamValue: independently-changed\n",
      "utf8",
    );
    writeBytes(fixture.sharedPath, sharedDrift);
    const afterDrift = treeSnapshot(fixture.root);

    const failure = failureOf(
      await executeProposal(fixture, "spec-evolution/1", proposal),
      "STALE_INPUT",
    );
    expect(failure.details?.effect).toBe("none");
    expect(treeSnapshot(fixture.root)).toEqual(afterDrift);
    expect(fs.readFileSync(fixture.sharedPath)).toEqual(sharedDrift);
    expect(fs.readFileSync(fixture.localPath)).toEqual(localBefore);
  });
});
