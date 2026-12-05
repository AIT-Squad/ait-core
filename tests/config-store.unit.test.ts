// [TDD]-config_store:TEST v0.49
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readConfiguration } from "../src/foundation/config.js";
import type { Policy, Profile } from "../src/foundation/config-types.js";
import * as fileIo from "../src/foundation/io.js";
import { writeRepositories, type SetRepositoriesInput } from "../src/init/repository-config.js";
import type { ErrorCode, Failure, ProjectContext, Result, Sha256 } from "../src/protocol/types.js";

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

function replaceRepositoryFixture(project: ProjectContext, value: SetRepositoriesInput) {
  return writeRepositories({ project, value });
}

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
    expect(legacy.acceptanceCommand).toBeNull();
    expect(legacy.acceptanceSource).toBeNull();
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

  describe.each(["legacy-v019", "spec-evolution/1"] as const)(
    "acceptance command resolution (%s)",
    (profile) => {
      const originalShared = "# shared comment\r\nacceptance_command: shared-run\r\n";
      const originalLocal = "acceptanceCommand: local-run\nwrapperPath: C:/ait/wrapper.cmd\n";

      it.each([
        ["acceptance_command", "acceptance_command"],
        ["acceptance_command", "acceptanceCommand"],
        ["acceptanceCommand", "acceptance_command"],
        ["acceptanceCommand", "acceptanceCommand"],
      ] as const)(
        "resolves cross-layer aliases before applying local precedence (%s over %s)",
        async (localKey, sharedKey) => {
          const fixture = makeFixture();
          writeBytes(fixture.sharedPath, `${sharedKey}: '  shared-run  '\n`);
          writeBytes(fixture.localPath, `${localKey}: '  local-run  '\n`);
          const before = treeSnapshot(fixture.root);
          const snapshot = dataOf(await readConfiguration({ project: fixture.project, profile }));
          expect(snapshot.acceptanceCommand).toBe("local-run");
          expect(snapshot.acceptanceSource).toBe("local");
          expect(treeSnapshot(fixture.root)).toEqual(before);
        },
      );

      it.each(["''", "'   '", "null"])(
        "treats a local %s command as fallback to the shared command",
        async (localValue) => {
          const fixture = makeFixture();
          writeBytes(fixture.localPath, `acceptanceCommand: ${localValue}\n`);
          for (const sharedYaml of [
            "acceptance_command: shared-run\n",
            "acceptance_command: '  shared-run  '\nacceptanceCommand: shared-run\n",
          ]) {
            writeBytes(fixture.sharedPath, sharedYaml);
            const before = treeSnapshot(fixture.root);
            const snapshot = dataOf(await readConfiguration({ project: fixture.project, profile }));
            expect(snapshot.acceptanceCommand).toBe("shared-run");
            expect(snapshot.acceptanceSource).toBe("shared");
            expect(treeSnapshot(fixture.root)).toEqual(before);
          }
        },
      );

      it.each([
        [SHARED_RELATIVE, "shared"],
        [LOCAL_RELATIVE, "local"],
      ] as const)(
        "accepts equal trimmed aliases in %s without changing source bytes",
        async (file, source) => {
          const fixture = makeFixture();
          const target = path.join(fixture.root, file);
          const bytes = Buffer.from(
            "acceptance_command: '  npm test  '\nacceptanceCommand: npm test\n",
            "utf8",
          );
          writeBytes(target, bytes);
          const before = treeSnapshot(fixture.root);
          const snapshot = dataOf(await readConfiguration({ project: fixture.project, profile }));
          expect(snapshot.acceptanceCommand).toBe("npm test");
          expect(snapshot.acceptanceSource).toBe(source);
          expect(treeSnapshot(fixture.root)).toEqual(before);
          expect(fs.readFileSync(target)).toEqual(bytes);
        },
      );

      const aliasConflict = "acceptance_command: one\nacceptanceCommand: two\n";
      const malformedYaml = "broken: [unterminated\n";
      const secret = "fixture-secret-config-value";
      const malformedWithSecret = `token: ${secret}\n${malformedYaml}`;

      it.each([
        { caseName: "conflicting aliases", file: SHARED_RELATIVE, damage: aliasConflict },
        { caseName: "conflicting aliases", file: LOCAL_RELATIVE, damage: aliasConflict },
        { caseName: "corrupt YAML with a secret", file: SHARED_RELATIVE, damage: malformedWithSecret },
        { caseName: "corrupt YAML with a secret", file: LOCAL_RELATIVE, damage: malformedWithSecret },
        { caseName: "corrupt YAML", file: LOCAL_RELATIVE, damage: malformedYaml },
      ])(
        "reports $caseName in $file even when the other layer is healthy",
        async ({ file, damage }) => {
          const fixture = makeFixture();
          const input = { project: fixture.project, profile };
          writeBytes(fixture.sharedPath, originalShared);
          writeBytes(fixture.localPath, originalLocal);
          const original = treeSnapshot(fixture.root);
          const snapshot = dataOf(await readConfiguration(input));

          const target = path.join(fixture.root, file);
          const originalBytes = fs.readFileSync(target);
          writeBytes(target, damage);
          const damaged = treeSnapshot(fixture.root);
          const failure = failureOf(await readConfiguration(input), "CONFIG_UNREADABLE");
          expect(failure.details).toMatchObject({ effect: "none", issues: [{ file }] });
          expect(JSON.stringify(failure)).not.toContain(secret);
          expect(treeSnapshot(fixture.root)).toEqual(damaged);

          writeBytes(target, originalBytes);
          expect(dataOf(await readConfiguration(input))).toEqual(snapshot);
          expect(treeSnapshot(fixture.root)).toEqual(original);
        },
      );

      it("observes a real malformed source without writes or secret disclosure", async () => {
        const fixture = makeFixture();
        const secret = "CONFIGURATION_SECRET_SENTINEL";
        writeBytes(fixture.sharedPath, `private_token: ${secret}\nbroken: [unterminated\n`);
        const before = treeSnapshot(fixture.root);
        const failure = failureOf(
          await readConfiguration({ project: fixture.project, profile }),
          "CONFIG_UNREADABLE",
        );
        expect(failure.details).toMatchObject({ effect: "none", issues: [{ file: SHARED_RELATIVE }] });
        expect(JSON.stringify(failure)).toContain("config.yaml");
        expect(JSON.stringify(failure)).not.toContain(secret);
        expect(treeSnapshot(fixture.root)).toEqual(before);
      });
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
      const failure = failureOf(
        await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
        "CONFIG_UNREADABLE",
      );
      const file = fileName === "config.yaml" ? SHARED_RELATIVE : LOCAL_RELATIVE;
      expect(failure.details?.issues).toContainEqual(expect.objectContaining({ file, field: key }));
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

  it.each([SHARED_RELATIVE, LOCAL_RELATIVE])(
    "distinguishes an explicit empty mapping in %s from absence in the fingerprint",
    async (file) => {
      const fixture = makeFixture();
      const query = { project: fixture.project, profile: "spec-evolution/1" } as const;
      const absent = dataOf(await readConfiguration(query));
      const bytes = Buffer.from("{}\n", "utf8");
      writeBytes(path.join(fixture.root, file), bytes);
      const before = treeSnapshot(fixture.root);

      const present = dataOf(await readConfiguration(query));
      const loaded = file === SHARED_RELATIVE ? present.shared : present.local;
      const otherLayer = file === SHARED_RELATIVE ? present.local : present.shared;
      expect(loaded).toEqual({ file, state: "loaded", sha256: rawSha256(bytes), values: {} });
      expect(otherLayer.state).toBe("absent");
      expect(present.effective).toEqual(absent.effective);
      expect(present.fingerprint).not.toBe(absent.fingerprint);
      expect(treeSnapshot(fixture.root)).toEqual(before);
    },
  );

  it.each([SHARED_RELATIVE, LOCAL_RELATIVE])(
    "reports STALE_INPUT when %s changes during the read",
    async (file) => {
      const fixture = makeFixture();
      writeBytes(fixture.sharedPath, "ordinary: shared\n");
      writeBytes(fixture.localPath, "ordinary: local\n");
      const changedPath = path.join(fixture.root, file);
      const otherPath = file === SHARED_RELATIVE ? fixture.localPath : fixture.sharedPath;
      const otherBytes = fs.readFileSync(otherPath);
      const changedBytes = Buffer.from("ordinary: changed\n", "utf8");
      const readBytes = fileIo.readBytes;
      let changed = false;
      const read = vi.spyOn(fileIo, "readBytes").mockImplementation(async (input) => {
        const result = await readBytes(input);
        if (!changed && input.path === file) {
          writeBytes(changedPath, changedBytes);
          changed = true;
        }
        return result;
      });
      try {
        const failure = failureOf(
          await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
          "STALE_INPUT",
        );
        expect(failure.details).toMatchObject({ effect: "none", retryable: true });
        expect(failure.details?.issues).toContainEqual(expect.objectContaining({ file }));
        expect(fs.readFileSync(changedPath)).toEqual(changedBytes);
        expect(fs.readFileSync(otherPath)).toEqual(otherBytes);
      } finally {
        read.mockRestore();
      }
    },
  );
});
