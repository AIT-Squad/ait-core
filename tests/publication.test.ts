import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type * as Protocol from "../src/protocol/types.js";
import { readPublicationRefs } from "../src/versioning/version-manager.js";
import { planPublication, publishProject } from "../src/versioning/publish.js";
import { createCoreApi, type ApiResult, type CoreApi, type CoreApiOptions } from "../src/index.js";

const HOST_PATH = "src/app.txt";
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
  project: Protocol.ProjectContext;
  hostRemote: string;
  docsRemote: string;
}

async function withNewPublication<T>(
  work: (fixture: NewPublicationFixture) => Promise<T>,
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
  if (git(docs, ["symbolic-ref", "--short", "HEAD"]) !== "main") git(docs, ["branch", "-m", "main"]);
  initializeRepository(root);
  fs.appendFileSync(path.join(root, ".git", "info", "exclude"), "/project-docs/\n", "utf8");
  writeFile(root, ".gitignore", "project-docs/\n");
  writeFile(root, HOST_PATH, "actual host baseline\n");
  commitAll(root, "host publication baseline");
  const hostRemote = temporaryRoot("ait-publication-new-host-remote-");
  git(root, ["init", "--bare", "--initial-branch=main", hostRemote]);
  git(root, ["remote", "add", "origin", hostRemote]);
  git(root, ["push", "--set-upstream", "origin", "main"]);
  const docsRemote = temporaryRoot("ait-publication-new-docs-remote-");
  git(root, ["init", "--bare", "--initial-branch=main", docsRemote]);
  git(docs, ["remote", "add", "origin", docsRemote]);
  git(docs, ["push", "--set-upstream", "origin", "main"]);
  return work({ root, project, hostRemote, docsRemote });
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
      const docs = path.dirname(fixture.project.docsRoot), hostHead = git(fixture.hostRemote, ["rev-parse", "refs/heads/main"]), docsHead = git(fixture.docsRemote, ["rev-parse", "refs/heads/main"]);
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
      expect(git(fixture.hostRemote, ["rev-parse", "refs/heads/main"])).toBe(hostHead); expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsHead);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");
    });
  });

  it("publishes only a pending host commit while preserving dirty bytes and leaving configured acceptance idle", { timeout: 180_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot);
      const docsBefore = git(fixture.docsRemote, ["rev-parse", "refs/heads/main"]);
      writeFile(fixture.root, HOST_PATH, "publish this host commit\n");
      const hostCommit = commitAll(fixture.root, "actual only-host publication");
      const dirty = Buffer.from("keep these uncommitted host bytes\n");
      writeFile(fixture.root, HOST_PATH, dirty);
      const marker = path.join(fixture.root, "unexpected-acceptance.txt");
      const script = path.join(fixture.root, "publication-acceptance.cjs");
      writeFile(fixture.root, "publication-acceptance.cjs",
        'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "unexpected acceptance");\n');
      const command = '"' + process.execPath + '" "' + script + '"';
      writeFile(docs, ".meta/config.local.yaml", "acceptance_command: " + JSON.stringify(command) + "\n");

      const pushed = publicData(await publicationClient(fixture.root).publish.push(), "host-only publication");
      expect(pushed.publication).toMatchObject({ complete: true, repositories: [
        { name: "host", status: "pushed", dirty: true, refs: [{ expectedCommit: hostCommit, observedCommit: hostCommit }] },
        { name: "docs", status: "nothing", refs: [{ expectedCommit: docsBefore, observedCommit: docsBefore }] },
      ] });
      expect(git(fixture.hostRemote, ["rev-parse", "refs/heads/main"])).toBe(hostCommit);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBefore);
      expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(hostCommit);
      expect(fs.readFileSync(path.join(fixture.root, HOST_PATH))).toEqual(dirty);
      expect(fs.existsSync(marker)).toBe(false);
    });
  });
});

describe("quality_publication_tests", () => {
  it("rejects publication refs that do not match committed owner metadata", { timeout: 180_000 }, async () => {
    await withNewPublication(async (fixture) => {
      const refs = data(await readPublicationRefs({ project: fixture.project }), "registered empty publication refs");
      const hostBefore = git(fixture.hostRemote, ["rev-parse", "refs/heads/main"]);
      const docsBefore = git(fixture.docsRemote, ["rev-parse", "refs/heads/main"]);
      const rejected = await planPublication({ project: fixture.project, refs: { ...refs, docsTags: ["v99.0"] } });
      expect(rejected).toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      const plan = data(await planPublication({ project: fixture.project, refs }), "actual owner plan");
      const extraField = { plan, expectedFingerprint: plan.fingerprint, tagName: "v99.0" };
      expect(await publishProject(extraField)).toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
      expect(await publishProject({ plan, expectedFingerprint: sha256("unrelated project publication") }))
        .toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      expect(git(fixture.hostRemote, ["rev-parse", "refs/heads/main"])).toBe(hostBefore);
      expect(git(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBefore);
      expect(git(fixture.docsRemote, ["tag", "--list"])).toBe("");
    });
  });
});
function publicData<T extends object>(result: ApiResult<T>, label: string): T {
  expect(result.ok, label + ": " + JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}

function publicationClient(cwd: string, options?: CoreApiOptions): CoreApi {
  const previous = process.cwd(); process.chdir(cwd);
  try { return createCoreApi(options); } finally { process.chdir(previous); }
}
