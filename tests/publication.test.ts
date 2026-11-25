import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import { encodeIndexedGraph, encodeIndexedIndex, encodeRetiringRecord, type Graph, type Index } from "../src/doc-model/schemas.js";
import * as Project from "../src/init/repository-history.js";
import type * as Protocol from "../src/protocol/types.js";
import { readPublicationRefs } from "../src/versioning/version-manager.js";
import { planPublication, publishProject } from "../src/versioning/publish.js";
import { createCoreApi, type ApiResult, type CoreApi, type CoreApiOptions, type Decision, type DecomposeResult, type DocumentResult,
  type GraphChanges, type InterfaceReviewContext, type InterfaceReviewSubmission,
  type NodeInput, type TestBinding } from "../src/index.js";
import { readPendingLayerImpacts, type reviewLayer } from "../src/new-model/model-manager.js";
import { readMutationSnapshot, readSpecSnapshot } from "../src/specgraph/snapshot.js";
import { inspectProject } from "../src/init/init-manager.js";

const HOST_PATH = "src/app.txt";
const STAGED_PATH = "unrelated/staged.txt";
const WORKTREE_PATH = "unrelated/worktree.txt";
const DOCS_SPEC_PATH = "docs/spec.md";
const HISTORICAL_VERSION = "v0.21";
const METADATA_PATH = ".meta/versions/" + HISTORICAL_VERSION + ".yaml";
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

const temporaryRoots = new Set<string>();
const environmentBefore = new Map<string, string | undefined>();
const retainedPublicationFixtures = new Set<string>();
let publicationTimedOut = false;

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
  setEnvironment("XDG_CONFIG_HOME", path.join(home, "xdg"));
  setEnvironment("GIT_CONFIG_COUNT", "0");
  clearEnvironment("GIT_CONFIG_PARAMETERS");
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
    "created_at: 2026-11-12T00:00:00Z",
    "phase: merged",
    `code_result: ${codeCommit === null ? "null" : codeCommit}`,
    "revert_anchor:",
    `  docs_ref: ${docsRef}`,
    `  code_result: ${codeCommit === null ? "null" : codeCommit}`,
    "",
  ].join("\n");
}

// Fixed original storage for the historical reader exercised by the restore test.
// The publication integration below creates its managed design through the public lifecycle.
function writeHistoricalPublicationGraph(docsRepository: string): void {
  const prd = "[PRD]-historical_publication", fsd = "[FSD]-historical_publication", tdd = "[TDD]-historical_publication_tests";
  const requirement = prd + ":release", responsibility = fsd + ":release", moduleTest = fsd + ":TEST";
  const testFile = "tdd/" + tdd + ".md";
  const documents = {
    ["prd/" + prd + ".md"]: [
      { id: prd, body: "## Historical requirements\nPreserve a release with its original repository binding.\n" },
      { id: requirement, body: "## Release history\nRead the original merged release.\n" },
    ],
    ["fsd/" + fsd + ".md"]: [
      { id: fsd, body: "## Historical publication module\nPreserve the original requirement links.\n" },
      { id: responsibility, body: "## Release responsibility\nRead the committed specification.\n" },
      { id: moduleTest, body: "## Historical module TEST\nUse the separately detailed test design.\n" },
    ],
    [testFile]: [
      { id: tdd, body: "## Historical test design\n~~~yaml\ntarget_file: tests/historical-publication.test.mjs\n~~~\n" },
      { id: tdd + ":TEST", body: "## Historical test criteria\nRead the original bytes.\n" },
    ],
  } as const;
  const nodes = Object.entries(documents).flatMap(([file, members]) => members.map(({ id }, index): Graph["nodes"][number] => ({
    id, file, layer: file === testFile ? "tdd" : file.startsWith("prd/") ? "prd" : "fsd",
    containingChunk: index === 0 ? null : members[0]!.id,
    role: index === 0 ? "root" : id.endsWith(":TEST") ? "test" : "responsibility",
  })));
  const graph: Graph = { nodes, edges: [
    { src: prd, dst: fsd, rel: "derives" }, { src: requirement, dst: responsibility, rel: "derives" },
    { src: moduleTest, dst: tdd, rel: "details" },
  ], artifacts: [{ owner: tdd, tdd: testFile, target: "tests/historical-publication.test.mjs" }], testCoverage: [
    { test: moduleTest, kind: "module", subjects: [responsibility], testTdds: [testFile], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "historical_publication", testTdd: testFile, scenario: tdd + ":TEST" }] },
    { test: tdd + ":TEST", kind: "unit", subjects: [tdd], testTdds: [testFile], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "historical_publication_quality", testTdd: testFile, scenario: null }] },
  ], interfaceExports: [], dependencyUses: [] };
  const version = { kind: "version", id: HISTORICAL_VERSION } as const;
  const index: Index = { documents: [], chunks: [] };
  for (const [file, members] of Object.entries(documents)) {
    const content = members.map(({ id, body }) => "<!-- @id:" + id + " -->\n" + body).join("\n");
    const parsed = data(parseSpecDocument({ file, version, content }), "parse the original historical specification");
    index.documents.push({ file, sha256: parsed.document.sha256 });
    for (const range of parsed.document.chunks) {
      const { id, title, summary, startLine } = parsed.chunks.find((chunk) => chunk.id === range.id)!;
      index.chunks.push({ id, file, title, summary, startLine, range });
    }
    writeFile(docsRepository, "docs/" + file, content);
    writeFile(docsRepository, "versions/" + HISTORICAL_VERSION + "/" + file, content);
  }
  const graphBytes = data(encodeIndexedGraph(graph), "encode the original /1 graph");
  const indexBytes = data(encodeIndexedIndex(index), "encode the original full-text index");
  const retiringBytes = data(encodeRetiringRecord({ schema: "ait-spec-retiring/1", slices: [] }), "encode the historical empty retirements");
  writeFile(docsRepository, ".meta/profile.json", '{"basedOnVersion":null,"profile":"spec-evolution/1","schema":"ait-project-profile/1"}\n');
  writeFile(docsRepository, ".meta/specgraph.yaml", graphBytes);
  writeFile(docsRepository, ".meta/specgraph-" + HISTORICAL_VERSION + ".yaml", graphBytes);
  writeFile(docsRepository, ".meta/chunks-index.yaml", indexBytes);
  writeFile(docsRepository, ".meta/chunks-index-" + HISTORICAL_VERSION + ".yaml", indexBytes);
  writeFile(docsRepository, ".meta/spec-retiring/baseline.json", retiringBytes);
  writeFile(docsRepository, ".meta/spec-retiring/" + HISTORICAL_VERSION + ".json", retiringBytes);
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
  writeFile(docsRepository, STAGED_PATH, "docs-staged-a\n");
  writeFile(docsRepository, WORKTREE_PATH, "docs-worktree-a\n");
  if (options.restoreAnchor === true) {
    writeHistoricalPublicationGraph(docsRepository);
    writeFile(docsRepository, METADATA_PATH, versionMetadata(HISTORICAL_VERSION, hostA));
  } else {
    fs.mkdirSync(path.join(docsRepository, ".meta"), { recursive: true });
  }
  const docsA = commitAll(docsRepository, "docs a");
  if (options.restoreAnchor === true) git(docsRepository, ["tag", HISTORICAL_VERSION, docsA]);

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

beforeEach(() => {
  if (publicationTimedOut) throw new Error("Prior publication test timed out; its original fixture and environment remain preserved");
});
afterEach((context) => {
  const result = context.task.result;
  const timedOut = result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (result?.state === "fail" || timedOut) {
    if (timedOut) publicationTimedOut = true;
    for (const directory of temporaryRoots) retainedPublicationFixtures.add(directory);
    console.error(JSON.stringify({ publicationTest: context.task.name, timedOut,
      errors: result?.errors?.map((error) => error.message) ?? [], retainedPublicationFixtures: [...retainedPublicationFixtures] }));
  }
  if (publicationTimedOut) return;
  for (const [key, value] of environmentBefore) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  environmentBefore.clear();
  for (const directory of [...temporaryRoots].sort((left, right) => right.length - left.length)) {
    if (retainedPublicationFixtures.has(directory)) continue;
    const resolved = path.resolve(directory);
    const relative = path.relative(path.resolve(os.tmpdir()), resolved);
    if (
      !relative || relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
      !(path.basename(resolved).startsWith("ait-publication-") || path.basename(resolved).startsWith("ait-pub-h-"))
    ) {
      throw new Error(`refusing to remove non-publication fixture: ${resolved}`);
    }
    fs.rmSync(resolved, { recursive: true, force: true });
    temporaryRoots.delete(directory);
  }
});

interface NewPublicationFixture {
  root: string;
  home: string;
  project: Protocol.ProjectContext;
  hostRemote: string | null;
  docsRemote: string;
}

async function withNewPublication<T>(
  work: (fixture: NewPublicationFixture) => Promise<T>,
  options: { host?: boolean; hostBranch?: string; docsBranch?: string } = {},
): Promise<T> {
  const root = temporaryRoot("ait-publication-new-project-");
  const home = temporaryRoot("ait-pub-h-");
  isolateProcess(home);
  const initialized = publicData(await publicationClient(root).project.init({ name: "publication_fixture" }),
    "initialize empty publication project");
  expect(initialized).toMatchObject({ status: "fresh", project_model: "spec-evolution/1", specification_state: "empty" });
  const docs = path.join(root, "project-docs");
  const project = { cwd: root, docsRoot: path.join(docs, "docs"), metaRoot: path.join(docs, ".meta") };
  configureRepository(docs);
  const hostBranch = options.hostBranch ?? "main";
  const docsBranch = options.docsBranch ?? "main";
  if (git(docs, ["symbolic-ref", "--short", "HEAD"]) !== docsBranch) git(docs, ["branch", "-m", docsBranch]);
  let hostRemote: string | null = null;
  if (options.host !== false) {
    initializeRepository(root);
    if (hostBranch !== "main") git(root, ["branch", "-m", hostBranch]);
    fs.appendFileSync(path.join(root, ".git", "info", "exclude"), "/project-docs/\n", "utf8");
    writeFile(root, ".gitignore", "project-docs/\n");
    writeFile(root, HOST_PATH, "actual host baseline\n");
    commitAll(root, "host publication baseline");
    hostRemote = temporaryRoot("ait-publication-new-host-remote-");
    git(root, ["init", "--bare", "--initial-branch=" + hostBranch, hostRemote]);
    git(root, ["remote", "add", "origin", hostRemote]);
    git(root, ["push", "--set-upstream", "origin", hostBranch]);
  }
  const docsRemote = temporaryRoot("ait-publication-new-docs-remote-");
  git(root, ["init", "--bare", "--initial-branch=" + docsBranch, docsRemote]);
  git(docs, ["remote", "add", "origin", docsRemote]);
  git(docs, ["push", "--set-upstream", "origin", docsBranch]);
  return work({ root, home, project, hostRemote, docsRemote });
}

function restoreInput(fixture: PublicationFixture): Project.RestoreRepositoriesInput {
  return {
    project: fixture.project,
    target: { version: HISTORICAL_VERSION, docsCommit: fixture.docsA, hostCommit: fixture.hostA, docsAnchor: HISTORICAL_VERSION },
    scope: "both",
    paths: [HOST_PATH, PROJECT_DOCS_SPEC_PATH, PROJECT_METADATA_PATH],
  };
}

function preserveUserChanges(directory: string, label: string): () => void {
  const staged = Buffer.from(label + " staged\n");
  const worktree = Buffer.from(label + " worktree\n");
  const untracked = Buffer.from([0x75, 0x73, 0x65, 0x72, 0x00, 0xff]);
  writeFile(directory, STAGED_PATH, staged);
  git(directory, ["add", "--", STAGED_PATH]);
  writeFile(directory, STAGED_PATH, label + " staged worktree\n");
  writeFile(directory, WORKTREE_PATH, worktree);
  writeFile(directory, "unrelated/untracked.bin", untracked);
  const stagedBlob = gitBuffer(directory, ["show", `:${STAGED_PATH}`]);
  return () => {
    expect(gitBuffer(directory, ["show", `:${STAGED_PATH}`])).toEqual(stagedBlob);
    expect(fs.readFileSync(path.join(directory, STAGED_PATH))).toEqual(Buffer.from(label + " staged worktree\n"));
    expect(fs.readFileSync(path.join(directory, WORKTREE_PATH))).toEqual(worktree);
    expect(fs.readFileSync(path.join(directory, "unrelated/untracked.bin"))).toEqual(untracked);
    expect(git(directory, ["diff", "--cached", "--name-only"])).toBe(STAGED_PATH);
  };
}

function installPublicationHook(remote: string, events: string, label: "host" | "docs", rejectedRef?: string): string {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const hooks = path.join(remote, "hooks");
  const hook = path.join(hooks, "update");
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(hook, "#!/bin/sh\nprintf '%s:%s\\n' " + quote(label) + ' "$1" >> ' +
    quote(events.replaceAll("\\", "/")) + "\n" + (rejectedRef === undefined ? "" :
      'if [ "$1" = ' + quote(rejectedRef) + " ]; then echo 'owned-publication-tag-rejected' >&2; exit 1; fi\n") + "exit 0\n");
  fs.chmodSync(hook, 0o755);
  git(remote, ["config", "core.hooksPath", hooks]);
  return hook;
}

describe("unit_publish", () => {
  it.each(["remote", "upstream", "tracking"] as const)("rejects missing local %s evidence without inventing an empty publication difference", { timeout: 180_000 }, async (missing) => {
    await withNewPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot);
      const expectedCode = { remote: "REMOTE_NOT_CONFIGURED", upstream: "PUSH_NO_UPSTREAM", tracking: "SOURCE_MISSING" }[missing];
      if (missing === "remote") git(fixture.root, ["remote", "remove", "origin"]);
      else if (missing === "upstream") git(fixture.root, ["branch", "--unset-upstream"]);
      else git(fixture.root, ["update-ref", "-d", "refs/remotes/origin/main"]);
      const before = git(fixture.docsRemote, ["rev-parse", "refs/heads/main"]);
      const refs = data(await readPublicationRefs({ project: fixture.project }), "actual registered empty publication refs");
      expect(refs.bindings).toEqual([]); expect(refs.docsTags).toEqual([]);
      const rejected = await planPublication({ project: fixture.project, refs });
      expect(rejected).toMatchObject({ ok: false, code: expectedCode, details: { effect: "none" } });
      expect(await publicationClient(fixture.root).publish.push()).toMatchObject({ ok: false, code: expectedCode });
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(before);
      expect(git(docs, ["rev-parse", "HEAD"])).toBe(before);
    });
  });

  it("keeps dry-run remote evidence unverified and does not authenticate, push or publish arbitrary tags", { timeout: 180_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot), hostHead = git(fixture.hostRemote!, ["rev-parse", "refs/heads/main"]), docsHead = git(fixture.docsRemote, ["rev-parse", "refs/heads/main"]);
      writeFile(fixture.root, HOST_PATH, "new actual host bytes\n"); commitAll(fixture.root, "actual local-only host change");
      writeFile(docs, "release-note.txt", "actual local-only docs change\n"); commitAll(docs, "actual local-only docs change"); git(docs, ["tag", "v99.0"]);
      git(fixture.root, ["remote", "set-url", "--push", "origin", "https://offline.invalid/never-contact-host.git"]);
      git(docs, ["remote", "set-url", "--push", "origin", "https://offline.invalid/never-contact-docs.git"]);
      let callbacks = 0;
      const client = publicationClient(fixture.root, { onCredential: async () => { callbacks++; return null; } });
      const result = publicData(await client.publish.push({ dryRun: true }), "public dry-run publication");
      expect(callbacks).toBe(0); expect(result.publication).toMatchObject({ dryRun: true, complete: false, codePrerequisite: { state: "unverified" } });
      expect(result.publication?.repositories.flatMap((repository) => repository.refs).every((ref) => ref.status === "not-run")).toBe(true);
      expect(result.publication?.repositories.flatMap((repository) => repository.refs).some((ref) => ref.kind === "tag")).toBe(false);
      expect(git(fixture.hostRemote!, ["rev-parse", "refs/heads/main"])).toBe(hostHead); expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsHead);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");
    });
  });
});

describe("module_project_publication_tests", () => {
  it("observes the actual divergent host remote, leaves docs not-run, then publishes both without force after a real merge", { timeout: 240_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot), docsBefore = git(fixture.docsRemote, ["rev-parse", "refs/heads/main"]);
      writeFile(fixture.root, HOST_PATH, "local changed host bytes\n"); const localHost = commitAll(fixture.root, "local host change");
      writeFile(docs, "release-note.txt", "new real document bytes\n"); const localDocs = commitAll(docs, "local docs change");
      const plan = data(await planPublication({ project: fixture.project, refs: data(await readPublicationRefs({ project: fixture.project }), "actual original owner refs") }), "fixed local publication plan");
      const other = temporaryRoot("ait-publication-competing-host-"); git(other, ["clone", fixture.hostRemote!, "."]); configureRepository(other);
      writeFile(other, "independent.txt", "actual competing commit\n"); const competing = commitAll(other, "remote competing host commit"); git(other, ["push", "origin", "main"]);
      expect(competing).not.toBe(localHost);
      const failed = data(await publishProject({ plan, expectedFingerprint: plan.fingerprint }), "actual remote host rejection");
      expect(failed.complete).toBe(false); expect(failed.codePrerequisite.state).toBe("failed");
      expect(failed.repositories[0]).toMatchObject({ name: "host", status: "failed", refs: [{ expectedCommit: localHost, observedCommit: null }] });
      expect(failed.repositories[0]?.refs[0]).toMatchObject({ status: "failed", code: "GIT_FAILED", error: expect.any(String) });
      expect(failed.repositories[0]!.refs[0]!.error).toMatch(/reject|fetch first|non.fast.forward/i);
      expect(failed.repositories[1]?.refs.every((ref) => ref.status === "not-run")).toBe(true);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBefore); expect(git(fixture.hostRemote!, ["rev-parse", "refs/heads/main"])).toBe(competing);
      git(fixture.root, ["fetch", "origin"]); git(fixture.root, ["merge", "--no-edit", "origin/main"]);
      const next = data(await planPublication({ project: fixture.project, refs: data(await readPublicationRefs({ project: fixture.project }), "same actual docs refs after legal host merge") }), "new actual publication plan");
      const completed = data(await publishProject({ plan: next, expectedFingerprint: next.fingerprint }), "host then docs publication");
      expect(completed.complete).toBe(true); expect(completed.codePrerequisite.state).toBe("verified");
      expect(git(fixture.hostRemote!, ["rev-parse", "refs/heads/main"])).toBe(git(fixture.root, ["rev-parse", "HEAD"]));
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(localDocs);
      const repeatedPlan = data(await planPublication({ project: fixture.project,
        refs: data(await readPublicationRefs({ project: fixture.project }), "owner refs for exact repeated publication") }), "current same-head plan");
      const repeated = data(await publishProject({ plan: repeatedPlan, expectedFingerprint: repeatedPlan.fingerprint }), "same remote ref no-op");
      expect(repeated.repositories.every((repository) => repository.status === "nothing")).toBe(true);
    });
  });

  it("publishes only docs when the actual host is non-Git and there are no registered code bindings", { timeout: 180_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot); writeFile(docs, "release-note.txt", "actual docs-only change\n"); const expected = commitAll(docs, "docs-only publication");
      const refs = data(await readPublicationRefs({ project: fixture.project }), "actual no-code binding refs"); expect(refs.bindings).toEqual([]);
      const plan = data(await planPublication({ project: fixture.project, refs }), "actual docs-only plan");
      const result = data(await publishProject({ plan, expectedFingerprint: plan.fingerprint }), "actual docs-only publication");
      expect(result).toMatchObject({ complete: true, codePrerequisite: { state: "not-applicable" }, repositories: [{ name: "host", status: "not-applicable" }, { name: "docs", status: "pushed" }] });
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(expected); expect(fs.existsSync(path.join(fixture.root, ".git"))).toBe(false);
    }, { host: false });
  });
});

describe("quality_publication_tests", () => {
  it("rejects publication refs that do not match committed owner metadata", { timeout: 180_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const refs = data(await readPublicationRefs({ project: fixture.project }), "registered empty publication refs");
      const hostBefore = git(fixture.hostRemote!, ["rev-parse", "refs/heads/main"]);
      const docsBefore = git(fixture.docsRemote, ["rev-parse", "refs/heads/main"]);
      const rejected = await planPublication({ project: fixture.project, refs: { ...refs, docsTags: ["v99.0"] } });
      expect(rejected).toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      const plan = data(await planPublication({ project: fixture.project, refs }), "actual owner plan");
      const extraField = { plan, expectedFingerprint: plan.fingerprint, tagName: "v99.0" };
      expect(await publishProject(extraField)).toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
      expect(await publishProject({ plan, expectedFingerprint: sha256("unrelated project publication") }))
        .toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      expect(git(fixture.hostRemote!, ["rev-parse", "refs/heads/main"])).toBe(hostBefore);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBefore);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");
    });
  });
});

describe("unit_repository_history", () => {
  it("commits only selected host files, preserves user work and staging, and returns an actual clean no-op", { timeout: 180_000 }, async () => {
    const fixture = createFixture();
    const managed = Buffer.from("host-b-雪\n");
    writeFile(fixture.root, HOST_PATH, managed);
    const checkUserChanges = preserveUserChanges(fixture.root, "host");
    const headBefore = git(fixture.root, ["rev-parse", "HEAD"]);
    const rejected = await Project.bindArtifactCommit({
      project: fixture.project, paths: [PROJECT_DOCS_SPEC_PATH], message: "reject document artifact scope",
    });
    expect(rejected).toMatchObject({ ok: false, code: "INVALID_PATH", details: { effect: "none" } });
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(headBefore);
    const committed = data(await Project.bindArtifactCommit({
      project: fixture.project, paths: [HOST_PATH], message: "bind finite artifact",
    }), "bind artifact commit");
    expect(committed).toMatchObject({ created: true, files: [HOST_PATH] });
    expect(committed.commit).toBe(git(fixture.root, ["rev-parse", "HEAD"]));
    expect(git(fixture.root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])).toBe(HOST_PATH);
    expect(gitBuffer(fixture.root, ["show", `HEAD:${HOST_PATH}`])).toEqual(managed);
    checkUserChanges();
    const clean = data(await Project.bindArtifactCommit({
      project: fixture.project, paths: [HOST_PATH], message: "clean finite artifact",
    }), "bind unchanged artifact");
    expect(clean).toEqual({ commit: committed.commit, files: [], created: false });
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(committed.commit);
    checkUserChanges();
  });

  it("commits D with the metadata short tag and preserves unrelated document work and staging", { timeout: 180_000 }, async () => {
    const fixture = createFixture();
    git(fixture.docsRepository, ["tag", "v9.9", fixture.docsA]);
    const metadata = Buffer.from(versionMetadata("v0.21", fixture.hostA));
    writeFile(fixture.docsRepository, METADATA_PATH, metadata);
    writeFile(fixture.docsRepository, DOCS_SPEC_PATH, "docs-v0.21\n");
    const checkUserChanges = preserveUserChanges(fixture.docsRepository, "docs");
    const input: Project.CommitSpecificationCheckpointInput = {
      project: fixture.project,
      docsPaths: [METADATA_PATH, DOCS_SPEC_PATH],
      binding: { hostCommit: fixture.hostA },
      message: "commit specification v0.21",
      version: "v0.21",
      metadataPath: METADATA_PATH,
    };
    const invalidInput = { ...input, tagName: "v9.9" };
    expect(await Project.commitSpecificationCheckpoint(invalidInput)).toMatchObject({
      ok: false, code: "USAGE_ERROR", details: { effect: "none" },
    });
    expect(git(fixture.docsRepository, ["rev-parse", "HEAD"])).toBe(fixture.docsA);
    checkUserChanges();
    const binding = data(await Project.commitSpecificationCheckpoint(input), "commit finite specification scope");
    expect(binding).toEqual({ version: "v0.21", docsCommit: git(fixture.docsRepository, ["rev-parse", "HEAD"]),
      hostCommit: fixture.hostA, docsAnchor: "v0.21" });
    expect(git(fixture.docsRepository, ["rev-parse", "refs/tags/v0.21^{commit}"])).toBe(binding.docsCommit);
    expect(git(fixture.docsRepository, ["rev-parse", "refs/tags/v9.9^{commit}"])).toBe(fixture.docsA);
    expect(gitBuffer(fixture.docsRepository, ["show", `${binding.docsCommit}:${METADATA_PATH}`])).toEqual(metadata);
    expect(git(fixture.docsRepository, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).split("\n").sort())
      .toEqual([METADATA_PATH, DOCS_SPEC_PATH].sort());
    checkUserChanges();
  });

  it("explicitly restores D and C while retaining readable version metadata and unrelated user state", { timeout: 180_000 }, async () => {
    const fixture = createFixture({ restoreAnchor: true });
    advanceToC(fixture);
    const checkHost = preserveUserChanges(fixture.root, "host restore");
    const checkDocs = preserveUserChanges(fixture.docsRepository, "docs restore");
    const input = restoreInput(fixture);
    const result = data(await Project.restoreRepositories(input), "restore both repositories");
    expect(result).toEqual({ restored: ["docs", "host"], binding: input.target, files: [...input.paths].sort() });
    expect(git(fixture.docsRepository, ["rev-parse", "HEAD"])).toBe(fixture.docsA);
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(fixture.hostA);
    expect(fs.readFileSync(path.join(fixture.root, HOST_PATH), "utf8")).toBe("host-a\n");
    expect(fs.readFileSync(path.join(fixture.docsRepository, DOCS_SPEC_PATH), "utf8")).toBe("docs-a\n");
    expect(fs.readFileSync(path.join(fixture.docsRepository, METADATA_PATH), "utf8")).toBe(versionMetadata("v0.21", fixture.hostA));
    expect(git(fixture.docsRepository, ["rev-parse", "refs/tags/" + HISTORICAL_VERSION + "^{commit}"])).toBe(fixture.docsA);
    const historical = data(await readSpecSnapshot({ project: fixture.project, version: { kind: "version", id: HISTORICAL_VERSION } }),
      "read the restored original /1 version");
    expect(historical.graphSchema).toBeUndefined();
    expect(historical.edges).toEqual(expect.arrayContaining([
      { src: "[PRD]-historical_publication:release", dst: "[FSD]-historical_publication:release", rel: "derives" },
      { src: "[FSD]-historical_publication:TEST", dst: "[TDD]-historical_publication_tests", rel: "details" },
    ]));
    const originalTestFile = "tdd/[TDD]-historical_publication_tests.md";
    expect(historical.artifacts).toEqual([{ owner: "[TDD]-historical_publication_tests", tdd: originalTestFile,
      target: "tests/historical-publication.test.mjs" }]);
    expect(historical.testCoverage.find(({ kind }) => kind === "module")).toMatchObject({
      test: "[FSD]-historical_publication:TEST", testTdds: [originalTestFile],
      requiredRuns: [{ id: "historical_publication", testTdd: originalTestFile, scenario: "[TDD]-historical_publication_tests:TEST" }],
    });
    expect(historical.documents).toHaveLength(3);
    for (const record of [".meta/profile.json", ".meta/specgraph-" + HISTORICAL_VERSION + ".yaml",
      ".meta/chunks-index-" + HISTORICAL_VERSION + ".yaml"]) {
      expect(fs.readFileSync(path.join(fixture.docsRepository, record)))
        .toEqual(gitBuffer(fixture.docsRepository, ["show", fixture.docsA + ":" + record]));
    }
    for (const { content, file } of historical.documents) {
      const original = gitBuffer(fixture.docsRepository, ["show", fixture.docsA + ":versions/" + HISTORICAL_VERSION + "/" + file]);
      expect(Buffer.from(content, "utf8")).toEqual(original);
    }
    checkHost();
    checkDocs();
  });

  it("reports the real second-repository failure and rolls the local two-repository switch back", { timeout: 180_000 }, async () => {
    const fixture = createFixture({ restoreAnchor: true });
    const current = advanceToC(fixture);
    const checkHost = preserveUserChanges(fixture.root, "host failed restore");
    const checkDocs = preserveUserChanges(fixture.docsRepository, "docs failed restore");
    const gitDirectory = git(fixture.root, ["rev-parse", "--absolute-git-dir"]);
    const lock = path.join(gitDirectory, "refs", "heads", "main.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "foreign ref lock", "utf8");
    const result = await Project.restoreRepositories(restoreInput(fixture));
    expect(result).toMatchObject({ ok: false, code: "GIT_FAILED", details: { effect: "rolled-back" } });
    if (result.ok) throw new Error("Locked host ref unexpectedly restored");
    expect(result.error).toMatch(/lock|update-ref/i);
    expect(git(fixture.docsRepository, ["rev-parse", "HEAD"])).toBe(current.docsC);
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(current.hostC);
    expect(fs.readFileSync(path.join(fixture.docsRepository, DOCS_SPEC_PATH), "utf8")).toBe("docs-c\n");
    expect(fs.readFileSync(path.join(fixture.root, HOST_PATH), "utf8")).toBe("host-c\n");
    expect(fs.readFileSync(lock, "utf8")).toBe("foreign ref lock");
    checkHost();
    checkDocs();
  });
});

function initializedModuleInterface(): string {
  const rejected = (name: string, message: string, code: string) => JSON.stringify({ settled: "rejected", error: { name, message, code } });
  return [
    "#### identity(name)",
    "| 项目 | 本接口契约 |", "| --- | --- |",
    '| 入口与环境 | Node.js >=22 同步 ES module 命名导出 identity，制品 src/native-init.mjs。测试通过 import { identity } from "../src/native-init.mjs" 调用。无第三方依赖、初始化或释放；真实生成和回执完成后才能消费文件。 |',
    '| 签名与类型 | export function identity(name: string): string; 唯一必填 JavaScript string 参数，成功同步返回 string；不是 Promise/信封。失败抛 Error 或 TypeError，其 name/message/code 都是 string。没有隐藏依赖类型。 |',
    '| 输入 | name 必填且无默认；undefined、null、number、boolean、array、object 均因 typeof name !== "string" 拒绝。空串合法，其他字符原样保留，不 trim、不解析URL/路径/凭据。精确字符串 "closed" 和 "unavailable" 是下述输入哨兵。 |',
    '| 结果 | identity("Ada") 精确返回 "Hello, Ada!"；一般成功等于 "Hello, " + name + "!"，空串返回 "Hello, !"。结果仅证明本次纯函数求值，不证明AIT生成、回执或整体验收完成。 |',
    '| 非法输入 | 非string先抛 TypeError，message="string required"、code="USAGE_ERROR"，例如identity(42)；非法类型优先于两个字符串哨兵。 |',
    '| 状态边界 | name==="closed" 时抛 Error，message="closed"、code="PHASE_NOT_OPEN"。仅是夹具输入，不读取或改变AIT阶段。 |',
    '| 失败结果 | name==="unavailable" 时抛 Error，message="source unavailable"、code="SOURCE_MISSING"。调用方捕获后停止本次求值，不自动重试或换身份；相同输入仍抛同码，失败时返回精确异常。 |',
    '| 状态顺序 | 先完成真实文件交付及回执，再import和调用；每次调用独立。成功后可作后续独立调用；抛错不会返回成功值，不推进AIT阶段。规格确认与验收仍由AIT实际owners完成。 |',
    '| 副作用 | 不写文件、Git、图、配置或入参，不启动进程，不访问网络/凭据，不改变共享状态；成功和所有抛错分支均无外部效果，因此无补偿需求。 |',
    '| 重复与并发 | 同参数同版本结果或错误相同；多个纯函数调用互不影响。没有callback、progress、cancel、timeout或重入写入。AIT同项目写调用仍由宿主串行await，不因纯函数可并发扩大权限。 |',
    '| 版本与载体 | 本夹具版本v1.0固定上述结果。Node内存同步函数，无CLI/文件返回/自动兼容回退；制品缺失先停止，不能借旧文件伪造完成。 |',
    '| 完整走查 | 先import真实模块；try identity("Ada")并比较精确字符串，再分别try 42、"closed"、"unavailable"并在catch检查error.name/message/code；失败停止本次调用，后续合法输入是独立求值。下方input JSON与expected JSON是可直接消费的具体场景。 |',
    "| 场景 | input JSON | expected JSON | 后续 |", "| --- | --- | --- | --- |",
    '| success | "Ada" | "Hello, Ada!" | 比较精确结果后继续独立调用。 |',
    "| invalid_input | 42 | " + rejected("TypeError", "string required", "USAGE_ERROR") + " | 捕获并停止本次求值。 |",
    '| state_boundary | "closed" | ' + rejected("Error", "closed", "PHASE_NOT_OPEN") + " | 停止本次求值，不改变AIT阶段。 |",
    '| failure_recovery | "unavailable" | ' + rejected("Error", "source unavailable", "SOURCE_MISSING") + " | 捕获错误并停止本次调用。 |",
    '| compatibility | "Ada" | "Hello, Ada!" | 核对此版本，不改用另一版本。 |',
  ].join("\n") + "\n";
}

function initializedModuleReview(context: InterfaceReviewContext, mutationId: string): InterfaceReviewSubmission {
  const criteria: Record<string, { rows: string[]; required: string[] }> = {
    "D19.01": { rows: ["入口与环境"], required: ["Node.js >=22", "import { identity }", "无第三方依赖"] },
    "D19.02": { rows: ["输入"], required: ["必填且无默认", "undefined", "空串合法"] },
    "D19.03": { rows: ["签名与类型"], required: ["export function identity(name: string): string;", "Error 或 TypeError", "隐藏依赖类型"] },
    "D19.04": { rows: ["结果"], required: ["Hello, Ada!", "Hello, !", "不证明AIT"] },
    "D19.05": { rows: ["非法输入", "状态边界", "失败结果"], required: ["USAGE_ERROR", "PHASE_NOT_OPEN", "SOURCE_MISSING"] },
    "D19.06": { rows: ["状态顺序"], required: ["抛错不会返回成功值", "不推进AIT阶段", "实际owners"] },
    "D19.07": { rows: ["副作用"], required: ["不写文件", "不启动进程", "无外部效果"] },
    "D19.08": { rows: ["失败结果"], required: ["不自动重试或换身份", "失败时返回精确异常"] },
    "D19.09": { rows: ["完整走查"], required: ["先import真实模块", '"Ada"', '"closed"', '"unavailable"', "error.name/message/code"] },
    "D19.10": { rows: ["重复与并发"], required: ["互不影响", "宿主串行await", "callback"] },
    "D19.11": { rows: ["版本与载体"], required: ["v1.0", "Node内存同步函数", "无CLI/文件返回/自动兼容回退"] },
    "D19.12": { rows: ["完整走查", "success", "invalid_input", "state_boundary", "failure_recovery", "compatibility"], required: ["input JSON", "expected JSON"] },
  };
  return { protocol: "interface-review/1", mutationId, requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "independent-init-module-consumer" }, items: context.targets.map((target) => {
      const source = context.sources.filter((item) => item.chunk_id === target.target_chunk && item.content.includes("export function identity"))
        .sort((left, right) => left.content.length - right.content.length)[0];
      if (source === undefined) throw new Error("Actual interface source missing for " + target.target_chunk);
      expect(createHash("sha256").update(source.content).digest("hex")).toBe(source.hash);
      const lines = source.content.split(/\r?\n/u), anchor = (label: string) => {
        const line = lines.findIndex((value) => value.startsWith("| " + label + " |"));
        if (line < 0) throw new Error("Actual interface row missing: " + label);
        return { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
      };
      return { targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
        checks: target.criteria.map((criterion) => {
          const rule = criteria[criterion]; if (rule === undefined) throw new Error("Unknown required interface criterion: " + criterion);
          const anchors = rule.rows.map(anchor), actual = anchors.map((item) => lines[item.startLine - 1]!).join("\n");
          for (const required of rule.required) expect(actual).toContain(required);
          return { criterion, verdict: "supported", rationale: "逐行核对identity接口的" + rule.rows.join("、") + "具体参数、结果和适用失败；以下锚点为本次实际来源。", anchors };
        }), scenarios: target.required_scenario_kinds.map((kind, index) => {
          const input = kind === "invalid_input" ? 42 : kind === "state_boundary" ? "closed" : kind === "failure_recovery" ? "unavailable" : "Ada";
          const expected = kind === "success" || kind === "compatibility" ? "Hello, Ada!" : { settled: "rejected", error: {
            name: kind === "invalid_input" ? "TypeError" : "Error", message: kind === "invalid_input" ? "string required" : kind === "state_boundary" ? "closed" : "source unavailable",
            code: kind === "invalid_input" ? "USAGE_ERROR" : kind === "state_boundary" ? "PHASE_NOT_OPEN" : "SOURCE_MISSING" } };
          return { id: "init_" + kind + "_" + index, kind, api: "identity", inputJson: JSON.stringify(input), expectedResultJson: JSON.stringify(expected),
            continuation: kind === "success" || kind === "compatibility" ? "比较本版本精确结果后允许下一次独立调用。" : "捕获完整错误并停止本次求值，不改变AIT状态或自动重试。", basis: [anchor(kind)] };
        }) };
    }) };
}

async function buildManagedPublication(fixture: NewPublicationFixture) {
  const cwd = fixture.root, project = fixture.project;
  const client = publicationClient(cwd);
  publicData(await client.project.setRepositories({
    hostUrl: fixture.hostRemote!, docsUrl: fixture.docsRemote, hostBranch: "main", docsBranch: "main",
  }), "actual shared publication association");
  const docsDirectory = path.dirname(project.docsRoot);
  git(docsDirectory, ["add", "--", ".meta/repositories.yaml"]);
  git(docsDirectory, ["commit", "--quiet", "-m", "actual publication association before managed version"]);
  git(cwd, ["rm", "--", HOST_PATH]);
  git(cwd, ["commit", "--quiet", "-m", "remove fixture infrastructure source before managed version"]);
  const initialized = data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "actual empty publication source");
  expect(initialized.semantic.graphSchema).toBe("ait-specgraph/2");
  expect(initialized.semantic.chunks).toEqual([]);
  const version = "v1.0", request = "从合法空项目完整讨论产品，递归拆分可复用模块，并逐文件设计实现与各级TEST；初始化不能伪造规格。";
  const prd = "[PRD]-native_init", root = "[FSD]-native_init", leaf = "[FSD]-native_init-engine";
  const rootTests = root + ":TEST", leafTests = leaf + ":TEST";
  const implementation = "[TDD]-native_init_identity", unitTest = implementation + ":TEST";
  const files: Record<string, string> = { [prd]: "prd/" + prd + ".md", [root]: "fsd/" + root + ".md",
    [leaf]: "fsd/" + leaf + ".md", [implementation]: "tdd/" + implementation + ".md" };
  const targets: Record<string, string> = { [rootTests]: "tests/native-init-root.test.mjs", [leafTests]: "tests/native-init-leaf.test.mjs",
    [implementation]: "src/native-init.mjs", [unitTest]: "tests/native-init-identity.test.mjs" };
  const owners = [
    { id: implementation, file: files[implementation]!, kind: "tdd-root" },
    { id: unitTest, file: files[implementation]!, kind: "tdd-test" },
    { id: leafTests, file: files[leaf]!, kind: "fsd-test" },
    { id: rootTests, file: files[root]!, kind: "fsd-test" },
  ] as const;
  const declaration = (owner: string) => "~~~yaml\ntarget_file: " + targets[owner] + "\n~~~\n";
  const moduleCoverage = (module: string, children: string[], units: string[]): TestBinding => {
    const isRoot = module === root;
    const test = module + ":TEST";
    const level = isRoot ? "root" : "leaf";
    return { test_chunk: test, kind: "module", subjects: [module + (isRoot ? ":engine" : ":identity")],
      test_tdd_roots: [], child_tests: children, unit_targets: units,
      runs: [{ id: "quality_native_init_" + level, scenario_chunk: null },
        { id: "module_native_init_" + level, scenario_chunk: test }] };
  };
  const graph = (): GraphChanges => ({ nodes: { set: [], remove: [] }, add: [], remove: [],
    artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] },
    interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } });
  const chunk = (id: string, title: string, body: string, fsd = false) => "<!-- @id:" + id + " -->\n## " + title + "\n" + body + "\n" + (fsd ? "### 对外接口\n" : "");
  const node = (id: string, file: string, layer: Protocol.Layer, parent: string | null, role: NodeInput["role"]): NodeInput => ({ id, file, layer, containing_chunk: parent, role });
  const current = async () => data(await readMutationSnapshot({ project, version: { kind: "version", id: version } }), "actual initialized module snapshot");
  async function apply(layer: Protocol.Layer, scope: Parameters<typeof reviewLayer>[0]["scope"],
    contents: Array<{ id: string; content: string }>, delta: GraphChanges) {
    const id = scope.kind === "decompose" ? scope.childRoot : Object.keys(files).find((key) => files[key] === scope.file)!;
    const invoke = (step: { kind: "analyze" } | { kind: "apply"; contextToken: string; decisions: Decision[]; graph: GraphChanges }) => {
      const protocol = "spec-evolution/1" as const;
      const input = { id, file: scope.file };
      if (scope.kind === "prd") {
        return step.kind === "analyze"
          ? client.prd.create({ ...input, evolution: { protocol, kind: "analyze", userRequest: request } })
          : client.prd.create({ ...input, contextToken: step.contextToken, evolution: {
            protocol, kind: "apply", userRequest: request, decisions: step.decisions, graph: step.graph,
          } });
      }
      const value = step.kind === "analyze"
        ? { evolution: { protocol, kind: "analyze" as const } }
        : { contextToken: step.contextToken, evolution: { protocol, kind: "apply" as const, decisions: step.decisions, graph: step.graph } };
      if (scope.kind === "decompose") return client.fsd.decompose({ parentSplit: scope.parent, childRootId: id, file: scope.file, ...value });
      const documentInput = { ...input, ...(scope.parent === undefined ? {} : { parent: scope.parent }), ...value };
      return scope.kind === "fsd" ? client.fsd.create(documentInput) : client.tdd.create(documentInput);
    };
    const before = await current();
    const discussion = publicData<DocumentResult | DecomposeResult>(await invoke({ kind: "analyze" }), "public " + layer + " discussion");
    if (discussion.mode !== "discussion-context" || discussion.evolution === undefined) throw new Error("Complete public discussion missing");
    expect(discussion.context_token).toEqual(expect.any(String));
    expect(discussion.context_token).not.toBe("");
    expect(discussion.version).toBe(version);
    expect(discussion.evolution.scope).toEqual({ root_id: id, file: scope.file, layer });
    expect(discussion.evolution.original_request).toBe(request);
    const document = before.semantic.documents.find((entry) => entry.file === scope.file);
    const documentIds = document?.chunks.map((entry) => entry.id) ?? [];
    expect([...documentIds].sort()).toEqual(before.semantic.chunks.filter((entry) => entry.file === scope.file)
      .map((entry) => entry.id).sort());
    if (document === undefined) expect(discussion.evolution.required_decisions).toEqual([]);
    for (const required of discussion.evolution.required_decisions) {
      expect(document?.chunks.find((entry) => entry.id === required.id)?.sha256).toBe(required.before_hash);
    }
    if (scope.kind === "tdd" && document === undefined) {
      const ids = new Set(discussion.evolution.sources.filter((source) => source.view === "current" && source.state === "active")
        .flatMap((source) => [source.id, ...source.covered_chunks.map((entry) => entry.id)]));
      expect([...ids]).toEqual(expect.arrayContaining([leaf + ":identity", leafTests]));
    }
    const decisions: Decision[] = [];
    let after = document?.chunks.at(-1)?.id ?? null;
    for (const value of contents) {
      decisions.push({ id: value.id, action: "add", content: value.content, reason: "建立实际缺少的需求、模块或制品设计",
        placement: { file: scope.file, after_chunk: after } });
      after = value.id;
    }
    const result = publicData<DocumentResult | DecomposeResult>(await invoke({ kind: "apply", contextToken: discussion.context_token,
      decisions, graph: delta }), "public " + layer + " apply");
    if (result.mode !== "written" || result.evolution === undefined) throw new Error("Complete public apply result missing");
    expect(result).toMatchObject(scope.kind === "decompose"
      ? { file: scope.file, src: scope.parent, dst: id, rel: "decomposes" }
      : { file: scope.file, layer, id });
    expect(result.evolution.revision).toMatch(/^[0-9a-f]{64}$/u);
    expect(result.evolution.decisions.map(({ id, action }) => [id, action]).sort())
      .toEqual(decisions.map(({ id, action }) => [id, action]).sort());
  }
  async function reviewPending(layer: "fsd" | "tdd") {
    expect(data(await readPendingLayerImpacts({ project, version }), "pending before " + layer + " confirmation")).toEqual([]);
    expect((await current()).semantic.continuation?.origins ?? []).toEqual([]);
  }
  expect(publicData(await client.version.create({ version }), "public version open")).toMatchObject({ version, based_on: null });
  let delta = graph(); delta.nodes.set = [node(prd, files[prd]!, "prd", null, "root"), node(prd + ":start", files[prd]!, "prd", prd, "responsibility")];
  await apply("prd", { kind: "prd", file: files[prd]! }, [
    { id: prd, content: chunk(prd, "初始化后的完整产品规划", "保持唯一PRD并从真实空现状逐层形成模块、文件和测试。") },
    { id: prd + ":start", content: chunk(prd + ":start", "可验证的模块起点", "**用户故事:** 作为开发者，我希望空项目能持续形成完整模块和文件设计，以便后续生成不丢失需求身份。\n#### 验收标准\n1. WHEN 初始化并完成逐层讨论 THEN 系统 SHALL 保留唯一文件属主、PRD追溯链及独立TEST。") },
  ], delta);
  publicData(await client.prd.confirm(), "public PRD confirmation");
  delta = graph(); delta.nodes.set = [node(root, files[root]!, "fsd", null, "root"), node(root + ":engine", files[root]!, "fsd", root, "responsibility"), node(root + ":TEST", files[root]!, "fsd", root, "test")];
  delta.add = [{ src: prd, dst: root, rel: "derives" }];
  delta.artifacts.set = [{ owner_chunk: rootTests, target_file: targets[rootTests]! }];
  delta.tests.set = [moduleCoverage(root, [], [])];
  await apply("fsd", { kind: "fsd", file: files[root]!, parent: prd }, [
    { id: root, content: chunk(root, "产品根模块", "根模块提供稳定边界并递归分解复用子模块，模块验收独立于子模块。", true) },
    { id: root + ":engine", content: chunk(root + ":engine", "可复用函数边界", "本职责只分解子模块，完整接口由以下契约约束。", true) + initializedModuleInterface() },
    { id: rootTests, content: chunk(rootTests, "根模块完整验收", declaration(rootTests) + "1. WHEN 后续执行根模块验收 THEN 断言公开函数的成功与三个错误边界。\n2. WHEN 子模块通过 THEN 仍须独立执行本模块的真实root运行，不能复制子结果。", true) },
  ], delta);
  delta = graph(); delta.nodes.set = [node(leaf, files[leaf]!, "fsd", null, "root"), node(leaf + ":identity", files[leaf]!, "fsd", leaf, "responsibility"), node(leaf + ":TEST", files[leaf]!, "fsd", leaf, "test")];
  delta.add = [{ src: root + ":engine", dst: leaf, rel: "decomposes" }];
  delta.artifacts.set = [{ owner_chunk: leafTests, target_file: targets[leafTests]! }];
  delta.tests.set = [moduleCoverage(leaf, [], []), moduleCoverage(root, [leafTests], [])];
  await apply("fsd", { kind: "decompose", file: files[leaf]!, parent: root + ":engine", childRoot: leaf }, [
    { id: leaf, content: chunk(leaf, "纯函数子模块", "最下级模块拥有唯一实现与本模块独立TEST。", true) },
    { id: leaf + ":identity", content: chunk(leaf + ":identity", "唯一文件纯函数", "本叶职责只detail到一个文件TDD，输入与错误可直接消费。", true) + initializedModuleInterface() },
    { id: leafTests, content: chunk(leafTests, "叶模块完整验收", declaration(leafTests) + "1. WHEN 后续执行leaf模块运行 THEN 在真实实现上分别断言成功、非法输入、状态错误和缺失来源。\n2. WHEN 单元测试通过 THEN 仍须独立运行模块验收。", true) },
  ], delta); await reviewPending("fsd");
  const context = publicData(await client.fsd.confirm({ reviewContext: true }), "public complete interface review sources");
  expect(context.targets.map((target) => target.target_chunk).sort()).toEqual([root + ":engine", leaf + ":identity"].sort());
  const review = initializedModuleReview(context, "native-init-first-interface-review");
  expect(review.items).toHaveLength(2);
  expect(review.items.every((item) => item.checks.length === 12 && item.scenarios.length === 5)).toBe(true);
  publicData(await client.fsd.confirm({ review }), "public recursive FSD confirmation");
  const file = files[implementation]!;
  const parent = leaf + ":identity";
  delta = graph();
  delta.nodes.set = [node(implementation, file, "tdd", null, "root"), node(unitTest, file, "tdd", implementation, "test")];
  delta.add = [{ src: parent, dst: implementation, rel: "details" }];
  delta.artifacts.set = [implementation, unitTest].map((id) => ({ owner_chunk: id, target_file: targets[id]! }));
  delta.tests.set = [
    { test_chunk: unitTest, kind: "unit", subjects: [implementation], test_tdd_roots: [], child_tests: [], unit_targets: [],
      runs: [{ id: "unit_native_init_identity", scenario_chunk: null }] },
    moduleCoverage(leaf, [], [unitTest]),
  ];
  await apply("tdd", { kind: "tdd", file, parent }, [
    { id: implementation, content: chunk(implementation, "唯一文件完整设计", declaration(implementation) +
      "仅生成identity，严格实现上层完整参数、返回和三个失败边界。") },
    { id: unitTest, content: chunk(unitTest, "本文件单元约束", declaration(unitTest) +
      "1. WHEN 后续执行本文件单测 THEN 真实断言成功输出及USAGE_ERROR/PHASE_NOT_OPEN/SOURCE_MISSING。\n" +
      "2. WHEN 缺少导出或没有抛错 THEN 测试必须非零失败。\n3. WHEN 实现/来源变化 THEN 原结果不能代替新的实际运行。") },
  ], delta);

  const designed = (await current()).semantic;
  expect(designed.edges).toHaveLength(3);
  expect(designed.edges).toEqual(expect.arrayContaining([
    { src: prd, dst: root, rel: "derives" }, { src: root + ":engine", dst: leaf, rel: "decomposes" },
    { src: parent, dst: implementation, rel: "details" },
  ]));
  expect(designed.artifacts).toHaveLength(owners.length);
  expect(designed.artifacts).toEqual(expect.arrayContaining(owners.map(({ id }) => ({ owner: id, target: targets[id] }))));
  expect(designed.testCoverage).toHaveLength(3);
  expect(designed.testCoverage).toEqual(expect.arrayContaining([
    { test: rootTests, kind: "module", subjects: [root + ":engine"], testTdds: [], childTests: [leafTests], unitTargets: [],
      requiredRuns: expect.arrayContaining([{ id: "module_native_init_root", scenario: rootTests }, { id: "quality_native_init_root", scenario: null }]) },
    { test: leafTests, kind: "module", subjects: [parent], testTdds: [], childTests: [], unitTargets: [unitTest],
      requiredRuns: expect.arrayContaining([{ id: "module_native_init_leaf", scenario: leafTests }, { id: "quality_native_init_leaf", scenario: null }]) },
    { test: unitTest, kind: "unit", subjects: [implementation], testTdds: [], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "unit_native_init_identity", scenario: null }] },
  ]));

  // Reconfirm the leaf TEST after its unit coverage gains the actual TDD owner.
  publicData(await client.fsd.revert(), "reopen FSD for the actual unit TEST coverage");
  await apply("fsd", { kind: "fsd", file: files[root]!, parent: prd }, [], graph());
  await apply("fsd", { kind: "decompose", file: files[leaf]!, parent: root + ":engine", childRoot: leaf }, [], graph());
  const updatedReview = publicData(await client.fsd.confirm({ reviewContext: true }), "updated FSD interface sources");
  const refreshedReview = initializedModuleReview(updatedReview, "native-init-confirmed-coverage-review");
  publicData(await client.fsd.confirm({ review: refreshedReview }), "confirm FSD with its actual unit coverage");
  await apply("tdd", { kind: "tdd", file, parent }, [], graph());
  await reviewPending("tdd");
  publicData(await client.tdd.confirm(), "public complete file-TDD confirmation");
  return { version, prd, rootTests, leafTests, unitTest, owners, targets, client };
}

function publicData<T extends object>(result: ApiResult<T>, label: string): T {
  expect(result.ok, label + ": " + JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}

function publicationClient(cwd: string, options?: CoreApiOptions): CoreApi {
  const previous = process.cwd(); process.chdir(cwd);
  try { return createCoreApi(options); } finally { process.chdir(previous); }
}

function managedPublicationArtifact(target: string, managed: Pick<Awaited<ReturnType<typeof buildManagedPublication>>, "targets" | "rootTests" | "unitTest">): string {
  if (target === "src/native-init.mjs") return 'export function identity(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name==="closed")throw Object.assign(Error("closed"),{code:"PHASE_NOT_OPEN"});if(name==="unavailable")throw Object.assign(Error("source unavailable"),{code:"SOURCE_MISSING"});return "Hello, "+name+"!";}\n';
  const unit = target === managed.targets[managed.unitTest];
  const level = target === managed.targets[managed.rootTests] ? "root" : "leaf";
  const quality = "quality_native_init_" + level, module = "module_native_init_" + level;
  const lines = [
    'import test from "node:test";import assert from "node:assert/strict";import fs from "node:fs";import * as api from "../src/native-init.mjs";',
    'function exportsAre(value){assert.deepEqual(Object.keys(value).sort(),["identity"]);}',
    'function codeIs(call,code){assert.throws(call,{code});}',
    'function contract(){exportsAre(api);assert.equal(api.identity("Ada"),"Hello, Ada!");assert.equal(api.identity(""),"Hello, !");assert.equal(typeof api.identity("Ada"),"string");codeIs(()=>api.identity(42),"USAGE_ERROR");codeIs(()=>api.identity("closed"),"PHASE_NOT_OPEN");codeIs(()=>api.identity("unavailable"),"SOURCE_MISSING");}',
    'test(' + JSON.stringify(quality) + ',()=>{exportsAre({identity(){}});assert.throws(()=>exportsAre({}),{code:"ERR_ASSERTION"});assert.throws(()=>exportsAre({identity(){},extra(){}}),{code:"ERR_ASSERTION"});codeIs(()=>{throw Object.assign(Error("known"),{code:"USAGE_ERROR"})},"USAGE_ERROR");assert.throws(()=>codeIs(()=>{},"USAGE_ERROR"),{code:"ERR_ASSERTION"});assert.throws(()=>codeIs(()=>{throw Object.assign(Error("wrong"),{code:"OTHER"})},"USAGE_ERROR"),{code:"ERR_ASSERTION"});});',
    'test(' + JSON.stringify(module) + ',()=>{const file=new URL("../src/native-init.mjs",import.meta.url),before=fs.readFileSync(file);contract();assert.deepEqual(fs.readFileSync(file),before);});',
  ];
  if (unit) return [...lines.slice(0, 4), 'test("unit_native_init_identity",()=>contract());'].join("\n") + "\n";
  return lines.join("\n") + "\n";
}

/** Separate real committed history for the unrelated-code-branch rejection. */
function publicationHistoryCopy(source: { root: string; project: Protocol.ProjectContext }, label: string) {
  const root = temporaryRoot("ait-publication-bound-" + label + "-"), docs = path.join(root, "project-docs");
  git(root, ["clone", "--no-hardlinks", "--", source.root, "."]);
  git(root, ["clone", "--no-hardlinks", "--", path.dirname(source.project.docsRoot), docs]);
  configureRepository(root); configureRepository(docs);
  return { root, docs, project: { cwd: root, docsRoot: path.join(docs, "docs"), metaRoot: path.join(docs, ".meta") } };
}

describe("module_project_publication_tests", () => {
  it("uses independent custom branches and their actual upstream destinations", { timeout: 180_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot);
      writeFile(fixture.root, HOST_PATH, "custom host branch bytes\n");
      const hostCommit = commitAll(fixture.root, "custom host publication");
      publicData(await publicationClient(fixture.root).project.setRepositories({
        hostUrl: fixture.hostRemote!, docsUrl: fixture.docsRemote, hostBranch: "code-main", docsBranch: "docs-main",
      }), "share the two actual custom branch destinations");
      writeFile(docs, "release-note.txt", "custom docs branch bytes\n");
      const docsCommit = commitAll(docs, "custom docs publication");
      const plan = data(await planPublication({ project: fixture.project,
        refs: data(await readPublicationRefs({ project: fixture.project }), "custom branch owner refs") }), "custom branch plan");
      expect(plan.repositories.map((repository) => [repository.localRef, repository.remoteRef, repository.upstream])).toEqual([
        ["refs/heads/code-main", "refs/heads/code-main", "refs/remotes/origin/code-main"],
        ["refs/heads/docs-main", "refs/heads/docs-main", "refs/remotes/origin/docs-main"],
      ]);
      const result = data(await publishProject({ plan, expectedFingerprint: plan.fingerprint }), "custom branch publication");
      expect(result).toMatchObject({ complete: true, repositories: [
        { name: "host", status: "pushed", refs: [{ source: "refs/heads/code-main", destination: "refs/heads/code-main", observedCommit: hostCommit }] },
        { name: "docs", status: "pushed", refs: [{ source: "refs/heads/docs-main", destination: "refs/heads/docs-main", observedCommit: docsCommit }] },
      ] });
      expect(git(fixture.hostRemote!, ["rev-parse", "refs/heads/code-main"])).toBe(hostCommit);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/docs-main"])).toBe(docsCommit);

      const cloneRoot = temporaryRoot("ait-publication-retry-clone-");
      const client = publicationClient(cloneRoot);
      const input = { docsUrl: fixture.docsRemote, docsBranch: "docs-main", branch: "code-retry" };
      const failed = await client.project.clone(input);
      expect(failed).toMatchObject({ ok: false, code: "CLONE_BRANCH_NOT_FOUND", error: expect.stringContaining("code-retry"),
        details: { effect: "partial" } });
      const checkoutDocs = path.join(cloneRoot, "project-docs");
      expect(git(checkoutDocs, ["rev-parse", "HEAD"])).toBe(docsCommit);
      expect(fs.existsSync(path.join(cloneRoot, HOST_PATH))).toBe(false);
      const localNote = Buffer.from("user changes between clone calls\n");
      writeFile(checkoutDocs, "local-note.txt", localNote);
      git(fixture.root, ["push", "origin", "HEAD:refs/heads/code-retry"]);
      const retried = publicData(await client.project.clone(input), "repeat clone after the requested code branch is available");
      expect(retried).toMatchObject({ resumed: true,
        host: { url: fixture.hostRemote, branch: "code-retry", commit: hostCommit },
        docs: { url: fixture.docsRemote, branch: "docs-main", commit: docsCommit },
      });
      expect(git(checkoutDocs, ["rev-parse", "HEAD"])).toBe(docsCommit);
      expect(fs.readFileSync(path.join(checkoutDocs, "local-note.txt"))).toEqual(localNote);
      expect(fs.readFileSync(path.join(cloneRoot, HOST_PATH), "utf8")).toBe("custom host branch bytes\n");
    }, { hostBranch: "code-main", docsBranch: "docs-main" });
  });

  it("publishes real C/D bindings in order, retries the short tag, and restores the version in a fresh clone", { timeout: 1_200_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const hostRemote = fixture.hostRemote;
      if (hostRemote === null) throw new Error("Bound publication requires the host remote");
      const docs = path.dirname(fixture.project.docsRoot);
      const managed = await buildManagedPublication(fixture);
      const client = managed.client;
      const expectedArtifacts = new Map<string, Buffer>();
      for (const { id, file, kind } of managed.owners) {
        const delivery = publicData(await client.delivery.prepare({ ownerChunkId: id, version: managed.version, output: "memory" }),
          "public one-file delivery");
        expect(Buffer.byteLength(delivery.content, "utf8")).toBe(delivery.bytes);
        expect(sha256(delivery.content)).toBe(delivery.sha256);
        expect(delivery.content).toContain("<!-- @id:" + id + " -->");
        expect(delivery.content).toContain("<!-- @id:" + managed.prd + " -->");
        const owner = { owner_chunk_id: id, owner_kind: kind, owner_file: file, target_file: managed.targets[id] };
        expect(delivery).toMatchObject({ ...owner, version: managed.version, target_state: "absent" });
        if (kind === "tdd-root") expect(delivery.tdd_root).toBe(id);
        else expect(delivery).not.toHaveProperty("tdd_root");
        if (kind === "tdd-test") {
          const tested = expectedArtifacts.get("src/native-init.mjs");
          expect(tested).toBeDefined();
          expect(delivery.content).toContain('"tested_file": "src/native-init.mjs"');
          expect(delivery.content).toContain(tested!.toString("utf8"));
        }
        const bytes = Buffer.from(managedPublicationArtifact(delivery.target_file, managed));
        writeFile(fixture.root, delivery.target_file, bytes);
        expectedArtifacts.set(delivery.target_file, bytes);
        const receipt = publicData(await client.generation.registerReceipt({ generationToken: delivery.generation_token }),
          "public one-file receipt");
        expect(receipt).toMatchObject({ ...owner, version: managed.version,
          bundle_sha256: delivery.sha256, artifact_sha256: sha256(bytes) });
      }
      expect(publicData(await client.generation.verifyReceipts({ version: managed.version }), "complete bound receipts"))
        .toMatchObject({ passed: true, findings: [] });
      const inspection = publicData(await client.version.inspect({ version: managed.version }), "required publication runs");
      if (inspection.acceptance === undefined) throw new Error("Bound acceptance contract missing");
      expect([...inspection.acceptance.required_runs].sort((left, right) => left.id.localeCompare(right.id))).toEqual([
        { id: "module_native_init_leaf", test_chunk: managed.leafTests, scenario_chunk: managed.leafTests },
        { id: "module_native_init_root", test_chunk: managed.rootTests, scenario_chunk: managed.rootTests },
        { id: "quality_native_init_leaf", test_chunk: managed.leafTests, scenario_chunk: null },
        { id: "quality_native_init_root", test_chunk: managed.rootTests, scenario_chunk: null },
        { id: "unit_native_init_identity", test_chunk: managed.unitTest, scenario_chunk: null },
      ]);
      const runs = inspection.acceptance.required_runs.map((run) => {
        expect(run).not.toHaveProperty("test_tdd_root");
        const target = managed.targets[run.test_chunk];
        if (target === undefined) throw new Error("Run selects an unowned TEST");
        return { id: run.id, testChunkId: run.test_chunk,
          command: '"' + process.execPath + '" --test --test-name-pattern="^' + run.id + '$" "' + target + '"',
          timeoutMs: 20_000, after: run.id === "module_native_init_root" ? ["module_native_init_leaf"] : [] };
      });
      publicData(await client.acceptance.set({ command: "node --test", plan: { protocol: "spec-evolution/1", version: managed.version, runs } }), "five independent run plan");
      const accepted = publicData(await client.acceptance.run(), "five independent publication runs");
      expect(accepted).toMatchObject({ ran: true, passed: true, exitCode: 0, layered: { complete: true, uncovered_runs: [] } });
      if (accepted.layered === undefined) throw new Error("Actual run evidence missing");
      const confirmed = publicData(await client.version.confirm({ version: managed.version }), "final bound confirmation");
      expect(confirmed).toMatchObject({ version: managed.version, passed: true, acceptance: { ran: true, passed: true, exitCode: 0,
        layered: { complete: true, uncovered_runs: [] } } });
      const confirmedEvidence = confirmed.acceptance.layered?.evidence;
      if (confirmedEvidence === undefined) throw new Error("Final confirmation run evidence missing");
      for (const run of runs) {
        const expected = { status: "passed", exit_code: 0, signal: null, reason: null, log_ref: null,
          started_at: expect.any(String), finished_at: expect.any(String), source_fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u) };
        const evidence = accepted.layered.evidence.filter((entry) => entry.run_id === run.id).at(-1);
        const current = confirmedEvidence.filter((entry) => entry.run_id === run.id).at(-1);
        expect(evidence).toMatchObject(expected);
        expect(current).toMatchObject(expected);
        expect(current!.evidence_id).not.toBe(evidence!.evidence_id);
      }
      const merged = publicData(await client.version.merge({ version: managed.version }), "final bound merge");
      expect(merged.git).toBe("committed");
      const codeCommit = git(fixture.root, ["rev-parse", "HEAD"]);
      const docsCommit = git(docs, ["rev-parse", "HEAD"]);
      expect(confirmed.code_result).toBe(codeCommit);
      expect(merged.commit).toBe(docsCommit);
      expect(git(docs, ["rev-parse", "refs/tags/" + managed.version])).toBe(docsCommit);
      const refs = data(await readPublicationRefs({ project: fixture.project }), "committed C D and metadata tags");
      expect(refs.docsTags).toEqual([managed.version]);
      expect(refs.bindings.length).toBeGreaterThanOrEqual(2);
      for (const binding of refs.bindings) {
        expect(binding.codeCommit).toBe(codeCommit);
        expect(binding.docsCommit).toBe(docsCommit);
        expect(sha256(gitBuffer(docs, ["show", binding.docsCommit + ":" + binding.metadataPath]))).toBe(binding.metadataSha256);
      }
      const semantic = data(await readMutationSnapshot({ project: fixture.project, version: { kind: "baseline" } }), "merged bound graph").semantic;
      expect(semantic.graphSchema).toBe("ait-specgraph/2");
      expect(semantic.chunks).toHaveLength(10);
      expect(semantic.artifacts).toHaveLength(4);

      const unreachable = publicationHistoryCopy(fixture, "unreachable-code");
      fs.appendFileSync(path.join(unreachable.root, ".git", "info", "exclude"), "\n/project-docs/\n");
      git(unreachable.root, ["checkout", "--orphan", "publication-orphan"]);
      git(unreachable.root, ["rm", "-rf", "--", "."]);
      writeFile(unreachable.root, "orphan.txt", "unrelated host history\n");
      git(unreachable.root, ["add", "--", "orphan.txt"]);
      git(unreachable.root, ["commit", "--quiet", "-m", "unrelated publication branch"]);
      git(unreachable.root, ["branch", "--set-upstream-to=origin/main", "publication-orphan"]);
      const unreachRefs = data(await readPublicationRefs({ project: unreachable.project }), "locally available bound C in unrelated branch");
      const rejected = await planPublication({ project: unreachable.project, refs: unreachRefs });
      expect(rejected).toMatchObject({ ok: false, code: "PUSH_CODE_BINDING_UNAVAILABLE", details: { effect: "none" } });
      expect(git(hostRemote, ["rev-parse", "refs/heads/main"])).not.toBe(codeCommit);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");

      const docsBeforePush = git(fixture.docsRemote, ["rev-parse", "refs/heads/main"]);
      const hostBeforePush = git(hostRemote, ["rev-parse", "refs/heads/main"]);
      git(unreachable.docs, ["tag", "--delete", managed.version]);
      const missingTag = await publicationClient(unreachable.root).publish.push();
      expect(missingTag).toMatchObject({ ok: false, code: "SOURCE_MISSING",
        error: expect.stringContaining("refs/tags/" + managed.version) });
      git(unreachable.docs, ["tag", managed.version, docsCommit]);
      const unavailableGit = path.join(unreachable.root, "unavailable-host-git");
      fs.renameSync(path.join(unreachable.root, ".git"), unavailableGit);
      const missingHost = await publicationClient(unreachable.root).publish.push();
      expect(missingHost).toMatchObject({ ok: false, code: "SOURCE_INVALID", error: expect.stringMatching(/host is unavailable/i) });
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBeforePush);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");

      // This local fixture endpoint produces a real transport failure without a per-ref response.
      const missingPushEndpoint = path.join(fixture.home, "unavailable-push.git");
      git(fixture.root, ["remote", "set-url", "--push", "origin", missingPushEndpoint]);
      const unknown = publicData(await client.publish.push(), "host transport failure without a ref response");
      expect(unknown).toMatchObject({ host: { status: "failed" }, docs: { status: "failed" }, publication: {
        complete: false, codePrerequisite: { state: "failed", observedCommit: null }, repositories: [
          { name: "host", status: "failed", refs: [{ kind: "branch", status: "unknown", expectedCommit: codeCommit,
            observedCommit: null, code: "GIT_FAILED", error: expect.stringMatching(/git repository|could not read|does not exist/i) }] },
          { name: "docs", status: "not-run", refs: [
            { kind: "branch", status: "not-run", expectedCommit: docsCommit, observedCommit: null },
            { kind: "tag", status: "not-run", expectedCommit: docsCommit, observedCommit: null },
          ] },
        ],
      } });
      expect(git(hostRemote, ["rev-parse", "refs/heads/main"])).toBe(hostBeforePush);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBeforePush);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");
      git(fixture.root, ["config", "--unset-all", "remote.origin.pushurl"]);

      const checkHost = preserveUserChanges(fixture.root, "host publication");
      const checkDocs = preserveUserChanges(docs, "docs publication");
      const events = path.join(fixture.home, "published-refs.txt");
      installPublicationHook(hostRemote, events, "host");
      const docsHook = installPublicationHook(fixture.docsRemote, events, "docs", "refs/tags/" + managed.version);
      const partial = publicData(await client.publish.push(), "ordered publication with actual tag rejection");
      if (partial.publication === undefined) throw new Error("Detailed publication result missing");
      expect(partial).toMatchObject({ host: { status: "pushed" }, docs: { status: "failed" } });
      expect(partial.publication).toMatchObject({ complete: false, codePrerequisite: { state: "verified", observedCommit: codeCommit }, repositories: [
        { name: "host", status: "pushed", refs: [{ status: "pushed", expectedCommit: codeCommit, observedCommit: codeCommit }] },
        { name: "docs", status: "partial", refs: [
          { kind: "branch", status: "pushed", expectedCommit: docsCommit, observedCommit: docsCommit },
          { kind: "tag", status: "failed", code: "GIT_FAILED", expectedCommit: docsCommit, observedCommit: null },
        ] },
      ] });
      expect(partial.publication.repositories[1]!.refs[1]!.error).toMatch(/owned-publication-tag-rejected|hook declined|reject/i);
      expect(git(hostRemote, ["rev-parse", "refs/heads/main"])).toBe(codeCommit);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsCommit);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");
      expect(fs.readFileSync(events, "utf8").trim().split(/\r?\n/u)).toEqual([
        "host:refs/heads/main", "docs:refs/heads/main", "docs:refs/tags/" + managed.version,
      ]);
      checkHost();
      checkDocs();
      fs.unlinkSync(docsHook);
      git(fixture.root, ["fetch", "--no-tags", "origin"]);
      git(docs, ["fetch", "--no-tags", "origin"]);
      git(docs, ["tag", "v99.0", docsCommit]);
      const tagRefs = data(await readPublicationRefs({ project: fixture.project }), "registered short tag selection");
      expect(tagRefs.docsTags).toEqual([managed.version]);
      const tagPlan = data(await planPublication({ project: fixture.project, refs: tagRefs }), "tag-only plan");
      expect(tagPlan.repositories.every((repository) => repository.commits.length === 0)).toBe(true);
      const completed = publicData(await client.publish.push(), "publish the missing short tag");
      expect(completed.publication).toMatchObject({ complete: true, codePrerequisite: { state: "verified", observedCommit: codeCommit }, repositories: [
        { name: "host", status: "nothing", refs: [{ status: "nothing" }] },
        { name: "docs", status: "pushed", refs: [{ kind: "branch", status: "nothing" },
          { kind: "tag", status: "pushed", expectedCommit: docsCommit, observedCommit: docsCommit }] },
      ] });
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe(managed.version);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/tags/" + managed.version])).toBe(docsCommit);
      expect(publicData(await client.publish.push(), "repeat completed publication").publication?.repositories.every((repository) => repository.status === "nothing")).toBe(true);
      expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(codeCommit);
      expect(git(docs, ["rev-parse", "HEAD"])).toBe(docsCommit);
      checkHost();
      checkDocs();

      const cloneRoot = temporaryRoot("ait-publication-bound-fresh-clone-");
      const cloneClient = publicationClient(cloneRoot);
      const cloned = publicData(await cloneClient.project.clone({ docsUrl: fixture.docsRemote }), "docs-first clone of published version");
      expect(cloned).toMatchObject({ resumed: false,
        host: { path: cloneRoot, url: hostRemote, branch: "main", commit: codeCommit },
        docs: { path: path.join(cloneRoot, "project-docs"), url: fixture.docsRemote, branch: "main", commit: docsCommit },
      });
      expect(git(path.join(cloneRoot, "project-docs"), ["tag", "--list"])).toBe(managed.version);
      expect(git(cloneRoot, ["rev-parse", "--abbrev-ref", "@{upstream}"])).toBe("origin/main");
      expect(git(path.join(cloneRoot, "project-docs"), ["rev-parse", "--abbrev-ref", "@{upstream}"])).toBe("origin/main");
      for (const [target, bytes] of expectedArtifacts) expect(fs.readFileSync(path.resolve(cloneRoot, target))).toEqual(bytes);
      expect(fs.statSync(cloned.wrapper).isFile()).toBe(true);
      expect(data(await inspectProject({ cwd: cloneRoot }), "cloned project inspection"))
        .toMatchObject({ ready: true, projectModel: "spec-evolution/1", specificationState: "populated" });
      const cloneProject: Protocol.ProjectContext = { cwd: cloneRoot, docsRoot: path.join(cloneRoot, "project-docs", "docs"), metaRoot: path.join(cloneRoot, "project-docs", ".meta") };
      const cloneSemantic = data(await readMutationSnapshot({ project: cloneProject, version: { kind: "baseline" } }), "cloned managed baseline").semantic;
      expect(cloneSemantic.chunks.map((chunk) => [chunk.id, chunk.file, chunk.role, chunk.containingChunk]))
        .toEqual(semantic.chunks.map((chunk) => [chunk.id, chunk.file, chunk.role, chunk.containingChunk]));
      expect(cloneSemantic.graphSchema).toBe("ait-specgraph/2");
      expect(cloneSemantic.edges).toEqual(semantic.edges);
      expect(cloneSemantic.artifacts).toEqual(semantic.artifacts);
      expect(cloneSemantic.testCoverage).toEqual(semantic.testCoverage);
      for (const binding of cloneSemantic.artifacts) {
        const pending = [binding.owner], seen = new Set<string>();
        while (pending.length > 0) {
          const id = pending.pop()!;
          if (seen.has(id)) continue;
          seen.add(id);
          const chunk = cloneSemantic.chunks.find((entry) => entry.id === id);
          expect(chunk).toBeDefined();
          if (chunk?.containingChunk) pending.push(chunk.containingChunk);
          for (const edge of cloneSemantic.edges) if (edge.dst === id && ["derives", "decomposes", "details"].includes(edge.rel)) pending.push(edge.src);
        }
        expect(seen.has(managed.prd)).toBe(true);
        expect(cloneSemantic.artifacts.filter((entry) => entry.target === binding.target)).toHaveLength(1);
      }
      expect(publicData(await cloneClient.project.clone({ docsUrl: fixture.docsRemote }), "repeat completed clone").resumed).toBe(true);
      expect(git(cloneRoot, ["rev-parse", "HEAD"])).toBe(codeCommit);
      expect(git(path.join(cloneRoot, "project-docs"), ["rev-parse", "HEAD"])).toBe(docsCommit);
      for (const [target, bytes] of expectedArtifacts) expect(fs.readFileSync(path.resolve(cloneRoot, target))).toEqual(bytes);

      const historical = publicData(await cloneClient.version.inspect({ version: managed.version }), "cloned historical TEST evidence");
      expect(historical.acceptance?.complete).toBe(true);
      expect(historical.acceptance?.required_runs).toHaveLength(runs.length);
      expect(historical.acceptance?.required_runs).toEqual(expect.arrayContaining(inspection.acceptance.required_runs));
      for (const run of runs) {
        const expected = confirmedEvidence.filter((entry) => entry.run_id === run.id).at(-1);
        expect(expected).toBeDefined();
        expect(historical.acceptance?.evidence.filter((entry) => entry.run_id === run.id).at(-1)).toEqual(expected);
      }
      const cloneDocs = path.dirname(cloneProject.docsRoot);
      configureRepository(cloneRoot);
      configureRepository(cloneDocs);
      const hostExtra = "extra-host.txt", docsExtra = "extra-docs.txt";
      writeFile(cloneRoot, hostExtra, "local code repository work after clone\n");
      const laterHost = commitAll(cloneRoot, "local code change beyond the published binding");
      writeFile(cloneDocs, docsExtra, "local document repository work after clone\n");
      const laterDocs = commitAll(cloneDocs, "local docs change beyond the published binding");
      const preview = publicData(await cloneClient.version.revert({ version: managed.version, preview: true }),
        "preview the committed dual-repository binding from the cloned history");
      expect(preview.binding).toEqual({ docs_commit: docsCommit, code_commit: codeCommit, docs_ref: managed.version });
      expect(preview.repositories).toEqual([
        { name: "docs", directory: cloneDocs, current_commit: laterDocs, target_commit: docsCommit,
          changed_paths: ["project-docs/.meta/versions/" + managed.version + ".yaml", "project-docs/" + docsExtra] },
        { name: "host", directory: cloneRoot, current_commit: laterHost, target_commit: codeCommit, changed_paths: [hostExtra] },
      ]);
      expect(preview.issues).toEqual([]);
      expect(git(cloneRoot, ["rev-parse", "HEAD"])).toBe(laterHost);
      expect(git(cloneDocs, ["rev-parse", "HEAD"])).toBe(laterDocs);
      const restored = publicData(await cloneClient.version.revert({ version: managed.version, confirm: true,
        expectedFingerprint: preview.fingerprint }), "explicitly restore the cloned dual-repository version");
      expect(restored).toMatchObject({ mode: "merged", docs_anchor: docsCommit, host_anchor: codeCommit,
        rollback: { kind: "version", remote_changed: false } });
      expect(git(cloneRoot, ["rev-parse", "HEAD"])).toBe(codeCommit);
      expect(git(cloneDocs, ["rev-parse", "HEAD"])).toBe(docsCommit);
      expect(fs.existsSync(path.join(cloneRoot, hostExtra))).toBe(false);
      expect(fs.existsSync(path.join(cloneDocs, docsExtra))).toBe(false);
      expect(git(hostRemote, ["rev-parse", "refs/heads/main"])).toBe(codeCommit);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsCommit);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe(managed.version);
      for (const [target, bytes] of expectedArtifacts) expect(fs.readFileSync(path.resolve(cloneRoot, target))).toEqual(bytes);
    });
  });
});
