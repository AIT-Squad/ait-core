// [FSD]-ait_core-resources-configuration:TEST - configuration module and quality acceptance.
// This file owns only tests/configuration.test.ts. Fixtures use real files and the
// real foundation/file-set paths; no production module is mocked.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  proposeLocalConfiguration,
  readConfiguration,
} from "../src/foundation/config.js";
import { proposeSharedConfiguration } from "../src/foundation/config-change.js";
import type { LocalPatch, Profile, Proposal } from "../src/foundation/config-types.js";
import type { JsonValue, Write } from "../src/foundation/types.js";
import { decodeRecord } from "../src/foundation/yaml.js";
import type {
  ErrorCode,
  Failure,
  ProjectContext,
  Result,
  Sha256,
} from "../src/protocol/types.js";
import { applyFileSets } from "../src/transactions/mutations.js";
import { writeRepositories } from "../src/init/repository-config.js";

const LOCAL_RELATIVE = "project-docs/.meta/config.local.yaml";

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

describe("quality_configuration_tests", () => {
  it("collects every planned run group and contains no disabled test modifiers", () => {
    const source = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
    for (const group of [
      "quality_configuration_tests",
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
});

describe("module_configuration_configuration_tests", () => {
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
    dataOf(await writeRepositories({
      project: fixture.project,
      value: {
        hostUrl: "host.git",
        docsUrl: "docs.git",
      },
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
    expect(validProposal.beforeFingerprint).toBe(snapshot.fingerprint);
    expect(validProposal.changedKeys).toEqual(["acceptanceCommand", "acceptance_command", "wrapperPath"]);
    expect(validProposal.writes.scope.root).toBe(fixture.project.cwd);
    const localWrite = onlyWrite(validProposal);
    expect(localWrite).toMatchObject({
      path: LOCAL_RELATIVE,
      before: { state: "loaded", sha256: rawSha256(localBytes) },
    });
    const encodedLocal = decodedYaml(localWrite.bytes);
    expect(encodedLocal.acceptance_command).toBe("npm run acceptance");
    expect(encodedLocal).not.toHaveProperty("acceptanceCommand");
    expect(encodedLocal).not.toHaveProperty("cliPath");
    expect(treeSnapshot(fixture.root)).toEqual(originalRoot);
    const result = dataOf(
      await executeProposal(fixture, "spec-evolution/1", validProposal),
    );
    expect(result.changed).toEqual([path.resolve(fixture.localPath)]);
    expect(fs.readFileSync(fixture.sharedPath)).toEqual(sharedBytes);
    expect(fs.readFileSync(fixture.localPath)).toEqual(Buffer.from(localWrite.bytes));
    expect(fs.readFileSync(repositoriesPath)).toEqual(repositoriesBytes);

    const reread = dataOf(
      await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }),
    );
    expect(reread).toEqual(validProposal.after);
    expect(reread.fingerprint).not.toBe(originalFingerprint);
    expect(reread.acceptanceCommand).toBe("npm run acceptance");
    expect(reread.acceptanceSource).toBe("local");
    expect(reread.effective).toMatchObject({
      teamValue: "shared",
      machineValue: "old",
      unknown: { preserve: true },
      ordinary: { detail: { value: "local" }, items: ["three", "four"] },
      wrapperPath: "C:/ait/wrapper.cmd",
    });
    expect(reread.strictCore).toBe(true);

    const committed = treeSnapshot(fixture.root);
    const fallback = dataOf(proposeLocalConfiguration({
      snapshot: reread,
      patch: { acceptanceCommand: null },
      expectedFingerprint: reread.fingerprint,
    }));
    const fallbackWrite = onlyWrite(fallback);
    expect(fallbackWrite).toMatchObject({
      path: LOCAL_RELATIVE,
      before: { state: "loaded", sha256: rawSha256(localWrite.bytes) },
    });
    const encodedFallback = decodedYaml(fallbackWrite.bytes);
    expect(encodedFallback.acceptanceCommand).toBeNull();
    expect(encodedFallback).not.toHaveProperty("acceptance_command");
    expect(treeSnapshot(fixture.root)).toEqual(committed);
    expect(dataOf(await executeProposal(fixture, "spec-evolution/1", fallback)).changed)
      .toEqual([path.resolve(fixture.localPath)]);
    const fromShared = dataOf(await readConfiguration({ project: fixture.project, profile: "spec-evolution/1" }));
    expect(fromShared).toEqual(fallback.after);
    expect(fromShared.fingerprint).not.toBe(reread.fingerprint);
    expect(fromShared.acceptanceCommand).toBe("shared-run");
    expect(fromShared.acceptanceSource).toBe("shared");
    expect(fromShared.effective.wrapperPath).toBe("C:/ait/wrapper.cmd");
    expect(fs.readFileSync(fixture.localPath)).toEqual(Buffer.from(fallbackWrite.bytes));
    expect(fs.readFileSync(fixture.sharedPath)).toEqual(sharedBytes);
    expect(fs.readFileSync(repositoriesPath)).toEqual(repositoriesBytes);
    expect(treeSnapshot(fixture.root).filter((entry) => entry.path !== LOCAL_RELATIVE)).toEqual(
      originalRoot.filter((entry) => entry.path !== LOCAL_RELATIVE),
    );
  });

  it("v069_portable_runner reads exact argv through a local edit and locates a damaged shared field", async () => {
    const fixture = makeFixture();
    const input = { project: fixture.project, profile: "spec-evolution/1" } as const;
    const runner = {
      protocol: "ait-test-runner/1",
      file: ["node", "tools/验收 runner.mjs", "{file}", "two words", "项目 & 测试"],
      group: ["node", "tools/验收 runner.mjs", "{file}", "{group}"],
      list: ["node", "tools/验收 runner.mjs", "{file}", "--list", "{group}"],
    };
    const sharedConfigBytes = (definition: unknown): Buffer => Buffer.from(
      `acceptance_runner: ${JSON.stringify(definition)}\nteamName: shared\n`,
      "utf8",
    );
    const sharedBytes = sharedConfigBytes(runner);
    const localBytes = Buffer.from("wrapperPath: tools/old-wrapper\nnotes: { modes: [fast, full] }\n", "utf8");
    writeBytes(fixture.sharedPath, sharedBytes);
    writeBytes(fixture.localPath, localBytes);
    dataOf(await writeRepositories({
      project: fixture.project,
      value: { hostUrl: "host.git", docsUrl: "docs.git" },
    }));
    const repositoriesPath = path.join(fixture.project.metaRoot, "repositories.yaml");
    const repositoriesBytes = fs.readFileSync(repositoriesPath);
    const originalRoot = treeSnapshot(fixture.root);

    const snapshot = dataOf(await readConfiguration(input));
    expect(snapshot.testRunner).toEqual(runner);
    expect(snapshot.shared).toMatchObject({
      file: "project-docs/.meta/config.yaml", state: "loaded", sha256: rawSha256(sharedBytes),
    });
    expect(dataOf(await readConfiguration(input))).toEqual(snapshot);

    const newWrapper = "tools/新版 wrapper.cmd";
    const proposal = dataOf(proposeLocalConfiguration({
      snapshot,
      patch: { wrapperPath: newWrapper },
      expectedFingerprint: snapshot.fingerprint,
    }));
    expect(proposal.beforeFingerprint).toBe(snapshot.fingerprint);
    expect(proposal.changedKeys).toEqual(["wrapperPath"]);
    const localWrite = onlyWrite(proposal);
    expect(localWrite).toMatchObject({
      path: LOCAL_RELATIVE, before: { state: "loaded", sha256: rawSha256(localBytes) },
    });
    expect(decodedYaml(localWrite.bytes)).toEqual({ wrapperPath: newWrapper, notes: { modes: ["fast", "full"] } });
    expect(treeSnapshot(fixture.root)).toEqual(originalRoot);

    expect(dataOf(await executeProposal(fixture, input.profile, proposal)).changed).toEqual([fixture.localPath]);
    const updated = dataOf(await readConfiguration(input));
    expect(updated).toEqual(proposal.after);
    expect(updated.fingerprint).not.toBe(snapshot.fingerprint);
    expect(updated.testRunner).toEqual(runner);
    expect(updated.effective).toMatchObject({ teamName: "shared", wrapperPath: newWrapper });
    expect(fs.readFileSync(fixture.sharedPath)).toEqual(sharedBytes);
    expect(fs.readFileSync(repositoriesPath)).toEqual(repositoriesBytes);
    const committed = treeSnapshot(fixture.root);
    expect(committed.filter((entry) => entry.path !== LOCAL_RELATIVE)).toEqual(
      originalRoot.filter((entry) => entry.path !== LOCAL_RELATIVE),
    );

    const damagedBytes = sharedConfigBytes({ ...runner, file: "node tools/验收 runner.mjs" });
    writeBytes(fixture.sharedPath, damagedBytes);
    const damaged = treeSnapshot(fixture.root);
    const failure = failureOf(await readConfiguration(input), "CONFIG_UNREADABLE");
    expect(failure.details).toMatchObject({
      effect: "none",
      issues: [{ file: "project-docs/.meta/config.yaml", field: "acceptance_runner.file" }],
    });
    expect(treeSnapshot(fixture.root)).toEqual(damaged);

    writeBytes(fixture.sharedPath, sharedBytes);
    expect(dataOf(await readConfiguration(input))).toEqual(updated);
    expect(treeSnapshot(fixture.root)).toEqual(committed);

    const updatedRunner = {
      protocol: "ait-test-runner/1" as const,
      file: ["node", "tools/新版 runner.mjs", "{file}", "参数 含空格 & Unicode"],
      group: ["node", "tools/新版 runner.mjs", "{file}", "{group}", "组 名"],
      list: ["node", "tools/新版 runner.mjs", "{file}", "--list", "{groupPattern}", "列表 参数"],
      session: ["node", "tools/新版 runner.mjs", "--session", "{file}", "会话 参数 & Unicode"],
    };
    const sharedProposal = dataOf(proposeSharedConfiguration({
      snapshot: updated,
      testRunner: updatedRunner,
      expectedFingerprint: updated.fingerprint,
    }));
    expect(sharedProposal.beforeFingerprint).toBe(updated.fingerprint);
    expect(sharedProposal.changedKeys).toEqual(["acceptance_runner"]);
    expect(sharedProposal.writes.scope.root).toBe(fixture.project.cwd);
    const sharedWrite = onlyWrite(sharedProposal);
    expect(sharedWrite).toMatchObject({
      path: "project-docs/.meta/config.yaml",
      before: { state: "loaded", sha256: rawSha256(sharedBytes) },
    });
    expect(decodedYaml(sharedWrite.bytes)).toEqual({
      acceptance_runner: updatedRunner,
      teamName: "shared",
    });
    expect(fs.readFileSync(fixture.sharedPath)).toEqual(sharedBytes);
    expect(fs.readFileSync(fixture.localPath)).toEqual(Buffer.from(localWrite.bytes));
    expect(fs.readFileSync(repositoriesPath)).toEqual(repositoriesBytes);
    expect(treeSnapshot(fixture.root)).toEqual(committed);

    expect(dataOf(await executeProposal(fixture, input.profile, sharedProposal)).changed)
      .toEqual([fixture.sharedPath]);
    const reread = dataOf(await readConfiguration(input));
    const committedWithSharedRunner = treeSnapshot(fixture.root);
    expect(reread).toEqual(sharedProposal.after);
    expect(reread.fingerprint).not.toBe(updated.fingerprint);
    expect(reread.testRunner).toEqual(updatedRunner);
    expect(reread.effective).toMatchObject({ teamName: "shared", wrapperPath: newWrapper });
    expect(fs.readFileSync(fixture.localPath)).toEqual(Buffer.from(localWrite.bytes));
    expect(fs.readFileSync(repositoriesPath)).toEqual(repositoriesBytes);
    expect(fs.readFileSync(fixture.sharedPath)).toEqual(Buffer.from(sharedWrite.bytes));
    expect(committedWithSharedRunner.filter((entry) => entry.path !== sharedWrite.path)).toEqual(
      committed.filter((entry) => entry.path !== sharedWrite.path),
    );

    const localRunner = {
      protocol: "ait-test-runner/1",
      file: ["node", "tools/本地 runner.mjs", "{file}", "本地 参数"],
    };
    writeBytes(fixture.localPath, Buffer.concat([
      localWrite.bytes,
      Buffer.from(`\nacceptance_runner: ${JSON.stringify(localRunner)}\n`, "utf8"),
    ]));
    const withLocalRunner = dataOf(await readConfiguration(input));
    expect(withLocalRunner.shared.values.acceptance_runner).toEqual(updatedRunner);
    expect(withLocalRunner.testRunner).toStrictEqual(localRunner);
    expect(withLocalRunner.effective).toMatchObject({ teamName: "shared", wrapperPath: newWrapper });
    const committedWithLocalRunner = treeSnapshot(fixture.root);

    writeBytes(fixture.sharedPath, sharedConfigBytes({
      ...updatedRunner,
      session: updatedRunner.session.filter((arg) => arg !== "{file}"),
    }));
    const damagedSessionTree = treeSnapshot(fixture.root);
    const damagedSession = failureOf(await readConfiguration(input), "CONFIG_UNREADABLE");
    expect(damagedSession.details).toMatchObject({
      effect: "none",
      issues: [{ file: sharedWrite.path, field: "acceptance_runner.session" }],
    });
    expect(treeSnapshot(fixture.root)).toEqual(damagedSessionTree);

    writeBytes(fixture.sharedPath, sharedWrite.bytes);
    expect(dataOf(await readConfiguration(input))).toEqual(withLocalRunner);
    expect(treeSnapshot(fixture.root)).toEqual(committedWithLocalRunner);
    writeBytes(fixture.localPath, localWrite.bytes);
    expect(dataOf(await readConfiguration(input))).toEqual(reread);
    expect(treeSnapshot(fixture.root)).toEqual(committedWithSharedRunner);
  });

  it("reports the damaged layer and rereads the original configuration after its bytes are restored", async () => {
    const fixture = makeFixture();
    const input = { project: fixture.project, profile: "spec-evolution/1" } as const;
    const sharedBytes = Buffer.from("# shared comment\r\nacceptance_command: shared-run\r\n", "utf8");
    const localBytes = Buffer.from("acceptanceCommand: local-run\nwrapperPath: C:/ait/wrapper.cmd\n", "utf8");
    writeBytes(fixture.sharedPath, sharedBytes);
    writeBytes(fixture.localPath, localBytes);
    const original = treeSnapshot(fixture.root);
    const snapshot = dataOf(await readConfiguration(input));

    const secret = "CONFIGURATION_SECRET_SENTINEL";
    const damagedBytes = Buffer.from(`private_token: ${secret}\nbroken: [unterminated\n`, "utf8");
    writeBytes(fixture.localPath, damagedBytes);
    const damaged = treeSnapshot(fixture.root);
    const failure = failureOf(await readConfiguration(input), "CONFIG_UNREADABLE");
    expect(failure.details).toMatchObject({ effect: "none", issues: [{ file: LOCAL_RELATIVE }] });
    expect(JSON.stringify(failure)).not.toContain(secret);
    expect(treeSnapshot(fixture.root)).toEqual(damaged);

    writeBytes(fixture.localPath, localBytes);
    expect(dataOf(await readConfiguration(input))).toEqual(snapshot);
    expect(fs.readFileSync(fixture.sharedPath)).toEqual(sharedBytes);
    expect(fs.readFileSync(fixture.localPath)).toEqual(localBytes);
    expect(treeSnapshot(fixture.root)).toEqual(original);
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
