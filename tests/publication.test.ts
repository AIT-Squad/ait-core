import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { withVerifiedOperation } from "../src/foundation/io.js";
import type * as Foundation from "../src/foundation/types.js";
import * as Project from "../src/init/repository-history.js";
import type * as Protocol from "../src/protocol/types.js";
import * as Transactions from "../src/transactions/mutations.js";

const HOST_PATH = "src/app.txt";
const STAGED_PATH = "unrelated/staged.txt";
const WORKTREE_PATH = "unrelated/worktree.txt";
const DOCS_SPEC_PATH = "docs/spec.md";
const METADATA_PATH = ".meta/versions/v0.21.yaml";
const PROJECT_DOCS_SPEC_PATH = `project-docs/${DOCS_SPEC_PATH}`;
const PROJECT_METADATA_PATH = `project-docs/${METADATA_PATH}`;

interface PublicationFixture {
  root: string;
  home: string;
  docsRepository: string;
  project: Protocol.ProjectContext;
  hostA: string;
  docsA: string;
}

interface PreparedFixture {
  prepared: Project.PreparedRepositoryOperation;
  plan: Transactions.Plan;
}

const temporaryRoots = new Set<string>();
const environmentBefore = new Map<string, string | undefined>();
let operationSequence = 0;

function sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

function data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    throw new Error(`${label}: ${result.code}: ${result.error}`);
  }
  return result.data;
}

function ok<T>(value: T): Protocol.Result<T> {
  return { ok: true, data: value };
}

function rememberEnvironment(key: string): void {
  if (!environmentBefore.has(key)) environmentBefore.set(key, process.env[key]);
}

function setEnvironment(key: string, value: string): void {
  rememberEnvironment(key);
  process.env[key] = value;
}

function clearEnvironment(key: string): void {
  rememberEnvironment(key);
  delete process.env[key];
}

function temporaryRoot(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryRoots.add(directory);
  return directory;
}

function isolateProcess(home: string): void {
  fs.mkdirSync(home, { recursive: true });
  const globalConfig = path.join(home, "publication-global.gitconfig");
  fs.writeFileSync(globalConfig, "", "utf8");
  setEnvironment("HOME", home);
  setEnvironment("USERPROFILE", home);
  setEnvironment("GIT_CONFIG_GLOBAL", globalConfig);
  setEnvironment("GIT_CONFIG_NOSYSTEM", "1");
  setEnvironment("GIT_TERMINAL_PROMPT", "0");
  setEnvironment("GIT_ASKPASS", "");
  setEnvironment("SSH_ASKPASS", "");
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
  ]) clearEnvironment(key);
  expect(path.resolve(os.homedir())).toBe(path.resolve(home));
}

function gitBuffer(cwd: string, args: readonly string[], input?: string): Buffer {
  return execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    input,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

function git(cwd: string, args: readonly string[], input?: string): string {
  return gitBuffer(cwd, args, input).toString("utf8").replace(/\r?\n$/u, "");
}

function configureRepository(cwd: string): void {
  git(cwd, ["config", "user.name", "publication tests"]);
  git(cwd, ["config", "user.email", "publication@example.invalid"]);
  git(cwd, ["config", "commit.gpgsign", "false"]);
  git(cwd, ["config", "tag.gpgsign", "false"]);
  git(cwd, ["config", "core.autocrlf", "false"]);
  git(cwd, ["config", "core.hooksPath", path.join(cwd, ".git", "no-hooks")]);
}

function initializeRepository(cwd: string): void {
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, ["init", "--quiet", "--initial-branch=main"]);
  configureRepository(cwd);
}

function writeFile(cwd: string, relative: string, value: string | Uint8Array): void {
  const target = path.join(cwd, ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, value);
}

function commitAll(cwd: string, message: string): string {
  git(cwd, ["add", "--all"]);
  git(cwd, ["commit", "--quiet", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

function versionMetadata(
  version: string,
  codeCommit: string | null,
  docsRef = version,
): string {
  return [
    `version: ${version}`,
    `code_result: ${codeCommit === null ? "null" : codeCommit}`,
    "revert_anchor:",
    `  docs_ref: ${docsRef}`,
    "",
  ].join("\n");
}

function createFixture(options: { restoreAnchor?: boolean } = {}): PublicationFixture {
  const root = temporaryRoot("ait-publication-project-");
  const home = temporaryRoot("ait-publication-home-");
  isolateProcess(home);
  initializeRepository(root);
  fs.appendFileSync(path.join(root, ".git", "info", "exclude"), "/project-docs/\n", "utf8");
  writeFile(root, HOST_PATH, "host-a\n");
  writeFile(root, STAGED_PATH, "staged-a\n");
  writeFile(root, WORKTREE_PATH, "worktree-a\n");
  const hostA = commitAll(root, "host a");

  const docsRepository = path.join(root, "project-docs");
  initializeRepository(docsRepository);
  writeFile(docsRepository, DOCS_SPEC_PATH, "docs-a\n");
  if (options.restoreAnchor === true) {
    writeFile(docsRepository, METADATA_PATH, versionMetadata("v0.21", hostA));
  } else {
    fs.mkdirSync(path.join(docsRepository, ".meta"), { recursive: true });
  }
  const docsA = commitAll(docsRepository, "docs a");
  if (options.restoreAnchor === true) git(docsRepository, ["tag", "v0.21", docsA]);

  return {
    root,
    home,
    docsRepository,
    project: {
      cwd: root,
      docsRoot: path.join(docsRepository, "docs"),
      metaRoot: path.join(docsRepository, ".meta"),
    },
    hostA,
    docsA,
  };
}

function planRecipe(plan: Transactions.Plan): Transactions.MutationRecipe {
  return {
    project: plan.input.project,
    requestFingerprint: plan.input.requestFingerprint,
    intent: plan.input.intent,
    fileSets: plan.input.fileSets,
    ...(plan.input.repositories === undefined
      ? {}
      : { repositories: plan.input.repositories }),
    ...(plan.input.recoveryRoot === undefined
      ? {}
      : { recoveryRoot: plan.input.recoveryRoot }),
  };
}

async function prepareProjectOperation(input: {
  fixture: PublicationFixture;
  checkpoint: Project.Checkpoint;
  request: Project.PreparedRepositoryRequest;
  version?: Protocol.VersionRef;
}): Promise<PreparedFixture> {
  const sequence = ++operationSequence;
  const requestFingerprint = sha256(
    `publication-request-${sequence}\n${JSON.stringify(input.request)}`,
  );
  const sourceRevision = sha256(`publication-source-${sequence}`);
  const prepared = data(await Project.planRepositoryOperation({
    project: input.fixture.project,
    checkpoint: input.checkpoint,
    requestFingerprint,
    sourceRevision,
    version: input.version ?? { kind: "version", id: "v0.21" },
    bindingWrites: [],
    request: input.request,
  }), "plan repository operation");
  const plan = data(await Transactions.prepareMutation({
    ...prepared.recipe,
    mutationId: `publication-${String(sequence).padStart(6, "0")}`,
  }), "prepare repository mutation");
  return { prepared, plan };
}

async function runProjectOperation<T>(input: {
  plan: Transactions.Plan;
  purpose?: string;
  execute: (operation: Protocol.VerifiedOperation) => Protocol.AsyncResult<T>;
}): Protocol.AsyncResult<T> {
  return withVerifiedOperation({
    authorize: async () => ok<Foundation.OperationApproval>({
      project: structuredClone(input.plan.input.project),
      version: structuredClone(input.plan.input.intent.version),
      purpose: input.purpose ?? input.plan.input.intent.purpose,
      expectedRevision: input.plan.input.intent.sourceRevision,
      grants: input.plan.executionUses.map((use) => structuredClone(use.grant)),
    }),
    revalidate: async (approval) => ok({ revision: approval.expectedRevision }),
    execute: input.execute,
  });
}

function expectPreparedPlanMatch(prepared: Project.PreparedRepositoryOperation, plan: Transactions.Plan): void {
  const preparedBytes = data(
    Transactions.encodeMutationRecipeBytes({ recipe: prepared.recipe }),
    "encode prepared recipe",
  );
  const planBytes = data(
    Transactions.encodeMutationRecipeBytes({ recipe: planRecipe(plan) }),
    "encode actual plan recipe",
  );
  expect(planBytes.sha256).toBe(preparedBytes.sha256);
  expect(Buffer.from(planBytes.bytes)).toEqual(Buffer.from(preparedBytes.bytes));
}

function advanceToC(fixture: PublicationFixture): { hostC: string; docsC: string } {
  writeFile(fixture.root, HOST_PATH, "host-b\n");
  commitAll(fixture.root, "host b");
  writeFile(fixture.docsRepository, DOCS_SPEC_PATH, "docs-b\n");
  commitAll(fixture.docsRepository, "docs b");
  writeFile(fixture.root, HOST_PATH, "host-c\n");
  const hostC = commitAll(fixture.root, "host c");
  writeFile(fixture.docsRepository, DOCS_SPEC_PATH, "docs-c\n");
  const docsC = commitAll(fixture.docsRepository, "docs c");
  return { hostC, docsC };
}

async function prepareRestore(fixture: PublicationFixture): Promise<{
  checkpoint: Project.Checkpoint;
  prepared: Project.PreparedRepositoryOperation;
  plan: Transactions.Plan;
  paths: Protocol.ProjectPath[];
  target: Project.Binding;
}> {
  const paths = [HOST_PATH, PROJECT_DOCS_SPEC_PATH, PROJECT_METADATA_PATH];
  const checkpoint = data(await Project.captureRepositoryState({
    project: fixture.project,
    paths,
  }), "capture restore checkpoint");
  const target: Project.Binding = {
    docsCommit: fixture.docsA,
    hostCommit: fixture.hostA,
    docsAnchor: "v0.21",
  };
  const operation = await prepareProjectOperation({
    fixture,
    checkpoint,
    request: {
      kind: "restore-repositories",
      target: {
        version: "v0.21",
        metadataPath: METADATA_PATH,
        binding: {
          docsCommit: fixture.docsA,
          hostCommit: fixture.hostA,
          docsAnchor: "v0.21",
        },
      },
      scope: "both",
      paths,
    },
  });
  return { checkpoint, ...operation, paths, target };
}

afterEach(() => {
  for (const [key, value] of environmentBefore) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  environmentBefore.clear();
  for (const directory of [...temporaryRoots].sort((left, right) => right.length - left.length)) {
    const resolved = path.resolve(directory);
    const relative = path.relative(path.resolve(os.tmpdir()), resolved);
    if (
      relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      !path.basename(resolved).startsWith("ait-publication-")
    ) {
      throw new Error(`refusing to remove non-publication fixture: ${resolved}`);
    }
    fs.rmSync(resolved, { recursive: true, force: true });
    temporaryRoots.delete(directory);
  }
});

describe("quality_publication_tests", () => {
  it("collects only the implemented E3 publication-history groups without disabled modifiers", () => {
    const source = fs.readFileSync(new URL(import.meta.url), "utf8");
    expect(source).toContain('describe("quality_publication_tests"');
    expect(source).toContain('describe("unit_repository_history"');
    for (const modifier of ["only", "skip", "todo"]) {
      expect(source).not.toContain(`.${modifier}(`);
      expect(source).not.toContain(`.${modifier}.`);
    }
    for (const api of [
      "Project.captureRepositoryState",
      "Project.planRepositoryOperation",
      "Project.bindArtifactCommit",
      "Project.commitSpecificationCheckpoint",
      "Project.restoreRepositories",
    ]) expect(source).toContain(api);
  });
});

describe("unit_repository_history", () => {
  it("captures cold and warm byte-complete checkpoints with real index and refs", { timeout: 60_000 }, async () => {
    const fixture = createFixture();
    const stagedBytes = Buffer.from("host-index-雪\n", "utf8");
    const worktreeBytes = Buffer.from([0x68, 0x6f, 0x73, 0x74, 0x00, 0xff, 0x0a]);
    writeFile(fixture.root, HOST_PATH, stagedBytes);
    git(fixture.root, ["add", "--", HOST_PATH]);
    writeFile(fixture.root, HOST_PATH, worktreeBytes);
    git(fixture.root, ["tag", "checkpoint-ref", fixture.hostA]);
    const indexPath = git(fixture.root, ["rev-parse", "--git-path", "index"]);
    const rawIndexBefore = fs.readFileSync(
      path.isAbsolute(indexPath) ? indexPath : path.resolve(fixture.root, indexPath),
    );

    const roots = data(await Transactions.resolveRepositoryStorageRoots({
      project: fixture.project,
    }), "resolve checkpoint roots");
    expect(fs.existsSync(roots.checkpointRoot)).toBe(false);
    expect(fs.existsSync(roots.recoveryRoot)).toBe(false);
    const first = data(await Project.captureRepositoryState({
      project: fixture.project,
      paths: [HOST_PATH, PROJECT_DOCS_SPEC_PATH],
    }), "capture cold checkpoint");
    expect(fs.existsSync(first.restoreRef)).toBe(true);
    expect(first.restoreRef.startsWith(roots.checkpointRoot)).toBe(true);
    expect(first.repositories.map((repository) => repository.name)).toEqual(["host", "docs"]);

    const hostRecord = first.repositories.find((repository) => repository.name === "host");
    if (hostRecord === undefined) throw new Error("host checkpoint missing");
    const snapshotBytes = fs.readFileSync(hostRecord.restoreRef);
    expect(sha256(snapshotBytes)).toBe(hostRecord.snapshotSha256);
    const snapshot = data(Transactions.decodeRepositorySnapshotBytes({
      bytes: snapshotBytes,
      expectedSha256: hostRecord.snapshotSha256,
    }), "decode host checkpoint");
    expect(snapshot.index.state).toBe("loaded");
    if (snapshot.index.state !== "loaded") throw new Error("host index was not captured");
    expect(Buffer.from(snapshot.index.bytes)).toEqual(rawIndexBefore);
    expect(snapshot.index.sha256).toBe(sha256(rawIndexBefore));
    const managed = snapshot.files.find((file) => file.path === HOST_PATH);
    expect(managed?.state).toBe("loaded");
    if (managed?.state !== "loaded") throw new Error("managed file was not captured");
    expect(Buffer.from(managed.bytes)).toEqual(worktreeBytes);
    expect(snapshot.refs).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "refs/heads/main" }),
      expect.objectContaining({ name: "refs/tags/checkpoint-ref", oid: fixture.hostA }),
    ]));
    const firstManifest = fs.readFileSync(first.restoreRef);

    const second = data(await Project.captureRepositoryState({
      project: fixture.project,
      paths: [HOST_PATH, PROJECT_DOCS_SPEC_PATH],
    }), "capture warm checkpoint");
    expect(second.id).not.toBe(first.id);
    expect(fs.readFileSync(first.restoreRef)).toEqual(firstManifest);
    expect(fs.existsSync(second.restoreRef)).toBe(true);
    expect(fs.existsSync(roots.recoveryRoot)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(hostRecord.restoreRef).mode & 0o777).toBe(0o600);
    }
  });

  it("commits a finite host scope, rejects wrong authority, preserves unrelated state, and avoids fake clean commits", { timeout: 180_000 }, async () => {
    const fixture = createFixture();
    const managedAfter = Buffer.from("host-b-雪\n", "utf8");
    const stagedAfter = Buffer.from("user-staged\n", "utf8");
    const worktreeAfter = Buffer.from("user-worktree\n", "utf8");
    const untrackedAfter = Buffer.from([0x75, 0x73, 0x65, 0x72, 0x00, 0xff]);
    writeFile(fixture.root, HOST_PATH, managedAfter);
    writeFile(fixture.root, STAGED_PATH, stagedAfter);
    git(fixture.root, ["add", "--", STAGED_PATH]);
    writeFile(fixture.root, WORKTREE_PATH, worktreeAfter);
    writeFile(fixture.root, "unrelated/untracked.bin", untrackedAfter);
    const stagedBlobBefore = gitBuffer(fixture.root, ["show", `:${STAGED_PATH}`]);
    const checkpoint = data(await Project.captureRepositoryState({
      project: fixture.project,
      paths: [HOST_PATH],
    }), "capture host commit checkpoint");
    const operation = await prepareProjectOperation({
      fixture,
      checkpoint,
      request: {
        kind: "bind-artifact",
        paths: [HOST_PATH],
        message: "bind finite artifact",
      },
    });
    expectPreparedPlanMatch(operation.prepared, operation.plan);

    const headBefore = git(fixture.root, ["rev-parse", "HEAD"]);
    const rejected = await runProjectOperation({
      plan: operation.plan,
      purpose: "version.merge",
      execute: (verified) => Project.bindArtifactCommit({
        operation: verified,
        prepared: operation.prepared,
        plan: operation.plan,
        checkpoint,
        paths: [HOST_PATH],
        message: "bind finite artifact",
      }),
    });
    expect(rejected).toMatchObject({ ok: false, code: "OPERATION_SCOPE_MISMATCH" });
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(headBefore);

    const committed = data(await runProjectOperation({
      plan: operation.plan,
      execute: (verified) => Project.bindArtifactCommit({
        operation: verified,
        prepared: operation.prepared,
        plan: operation.plan,
        checkpoint,
        paths: [HOST_PATH],
        message: "bind finite artifact",
      }),
    }), "bind artifact commit");
    expect(committed).toMatchObject({ created: true, files: [HOST_PATH] });
    expect(committed.commit).toBe(git(fixture.root, ["rev-parse", "HEAD"]));
    expect(
      gitBuffer(fixture.root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "HEAD"])
        .toString("utf8").split("\0").filter(Boolean),
    ).toEqual([HOST_PATH]);
    expect(gitBuffer(fixture.root, ["show", `:${STAGED_PATH}`])).toEqual(stagedBlobBefore);
    expect(fs.readFileSync(path.join(fixture.root, ...STAGED_PATH.split("/")))).toEqual(stagedAfter);
    expect(fs.readFileSync(path.join(fixture.root, ...WORKTREE_PATH.split("/")))).toEqual(worktreeAfter);
    expect(fs.readFileSync(path.join(fixture.root, "unrelated", "untracked.bin"))).toEqual(untrackedAfter);

    const cleanCheckpoint = data(await Project.captureRepositoryState({
      project: fixture.project,
      paths: [HOST_PATH],
    }), "capture clean host checkpoint");
    const cleanOperation = await prepareProjectOperation({
      fixture,
      checkpoint: cleanCheckpoint,
      request: {
        kind: "bind-artifact",
        paths: [HOST_PATH],
        message: "clean finite artifact",
      },
    });
    const cleanHead = git(fixture.root, ["rev-parse", "HEAD"]);
    const clean = data(await runProjectOperation({
      plan: cleanOperation.plan,
      execute: (verified) => Project.bindArtifactCommit({
        operation: verified,
        prepared: cleanOperation.prepared,
        plan: cleanOperation.plan,
        checkpoint: cleanCheckpoint,
        paths: [HOST_PATH],
        message: "clean finite artifact",
      }),
    }), "bind clean artifact");
    expect(clean).toEqual({ commit: cleanHead, files: [], created: false });
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(cleanHead);
  });

  it("commits D and creates only the short tag read from committed version metadata", { timeout: 60_000 }, async () => {
    const fixture = createFixture();
    git(fixture.docsRepository, ["tag", "v9.9", fixture.docsA]);
    const metadata = Buffer.from(versionMetadata("v0.21", fixture.hostA), "utf8");
    writeFile(fixture.docsRepository, METADATA_PATH, metadata);
    writeFile(fixture.docsRepository, DOCS_SPEC_PATH, "docs-v0.21\n");
    const checkpoint = data(await Project.captureRepositoryState({
      project: fixture.project,
      paths: [PROJECT_METADATA_PATH, PROJECT_DOCS_SPEC_PATH],
    }), "capture specification checkpoint");
    const request: Project.PreparedRepositoryRequest = {
      kind: "commit-specification",
      docsPaths: [METADATA_PATH, DOCS_SPEC_PATH],
      binding: { hostCommit: fixture.hostA },
      message: "commit specification v0.21",
      layout: { version: "v0.21", metadataPath: METADATA_PATH },
    };
    const invalid = await Project.planRepositoryOperation({
      project: fixture.project,
      checkpoint,
      requestFingerprint: sha256("alternate tag input"),
      sourceRevision: sha256("alternate tag source"),
      version: { kind: "version", id: "v0.21" },
      bindingWrites: [],
      request: { ...request, tagName: "v9.9" } as unknown as Project.PreparedRepositoryRequest,
    });
    expect(invalid).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(git(fixture.docsRepository, ["rev-parse", "HEAD"])).toBe(fixture.docsA);

    const operation = await prepareProjectOperation({ fixture, checkpoint, request });
    expect(Object.hasOwn(operation.prepared.request, "tagName")).toBe(false);
    const binding = data(await runProjectOperation({
      plan: operation.plan,
      execute: (verified) => Project.commitSpecificationCheckpoint({
        operation: verified,
        prepared: operation.prepared,
        plan: operation.plan,
        checkpoint,
        docsPaths: [METADATA_PATH, DOCS_SPEC_PATH],
        binding: { hostCommit: fixture.hostA },
        message: "commit specification v0.21",
      }),
    }), "commit specification checkpoint");
    expect(binding.hostCommit).toBe(fixture.hostA);
    expect(binding.docsAnchor).toBe("v0.21");
    expect(binding.docsCommit).toBe(git(fixture.docsRepository, ["rev-parse", "HEAD"]));
    expect(git(fixture.docsRepository, ["rev-parse", "refs/tags/v0.21^{commit}"]))
      .toBe(binding.docsCommit);
    expect(git(fixture.docsRepository, ["rev-parse", "refs/tags/v9.9^{commit}"]))
      .toBe(fixture.docsA);
    expect(gitBuffer(fixture.docsRepository, ["show", `${binding.docsCommit}:${METADATA_PATH}`]))
      .toEqual(metadata);
  });

  it("restores both repositories from c to a and keeps the a-version metadata readable", { timeout: 60_000 }, async () => {
    const fixture = createFixture({ restoreAnchor: true });
    advanceToC(fixture);
    const restore = await prepareRestore(fixture);
    expectPreparedPlanMatch(restore.prepared, restore.plan);
    const result = data(await runProjectOperation({
      plan: restore.plan,
      execute: (verified) => Project.restoreRepositories({
        operation: verified,
        prepared: restore.prepared,
        plan: restore.plan,
        before: restore.checkpoint,
        target: restore.target,
        scope: "both",
        paths: restore.paths,
      }),
    }), "restore both repositories");
    expect(result.restored).toEqual(["docs", "host"]);
    expect(result.binding).toEqual(restore.target);
    expect(result.recoveryId).toMatch(/^mu-[0-9a-f]{64}$/u);
    expect(git(fixture.docsRepository, ["rev-parse", "HEAD"])).toBe(fixture.docsA);
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(fixture.hostA);
    expect(fs.readFileSync(path.join(fixture.root, ...HOST_PATH.split("/")), "utf8")).toBe("host-a\n");
    expect(fs.readFileSync(path.join(fixture.docsRepository, ...DOCS_SPEC_PATH.split("/")), "utf8"))
      .toBe("docs-a\n");
    expect(fs.readFileSync(path.join(fixture.docsRepository, ...METADATA_PATH.split("/")), "utf8"))
      .toBe(versionMetadata("v0.21", fixture.hostA));
    expect(git(fixture.docsRepository, ["rev-parse", "refs/tags/v0.21^{commit}"]))
      .toBe(fixture.docsA);
  });

  it("compensates the original two-repository plan after the second repository fails and preserves unknown bytes", { timeout: 60_000 }, async () => {
    const fixture = createFixture({ restoreAnchor: true });
    const current = advanceToC(fixture);
    const restore = await prepareRestore(fixture);
    const unknown = Buffer.from([0x74, 0x68, 0x69, 0x72, 0x64, 0x00, 0xff]);
    writeFile(fixture.root, "third-party.keep", unknown);
    const gitDirectory = git(fixture.root, ["rev-parse", "--absolute-git-dir"]);
    const lockPath = path.join(gitDirectory, "refs", "heads", "main.lock");
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, "foreign ref lock", "utf8");

    const result = await runProjectOperation({
      plan: restore.plan,
      execute: (verified) => Project.restoreRepositories({
        operation: verified,
        prepared: restore.prepared,
        plan: restore.plan,
        before: restore.checkpoint,
        target: restore.target,
        scope: "both",
        paths: restore.paths,
      }),
    });
    expect(result).toMatchObject({
      ok: false,
      code: "GIT_FAILED",
      details: {
        effect: "rolled-back",
        retryable: true,
        recoveryId: restore.plan.storage.recoveryId,
      },
    });
    expect(git(fixture.docsRepository, ["rev-parse", "HEAD"])).toBe(current.docsC);
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(current.hostC);
    expect(fs.readFileSync(path.join(fixture.docsRepository, ...DOCS_SPEC_PATH.split("/")), "utf8"))
      .toBe("docs-c\n");
    expect(fs.readFileSync(path.join(fixture.root, ...HOST_PATH.split("/")), "utf8")).toBe("host-c\n");
    expect(fs.readFileSync(path.join(fixture.root, "third-party.keep"))).toEqual(unknown);
    expect(fs.readFileSync(lockPath, "utf8")).toBe("foreign ref lock");
  });
});
