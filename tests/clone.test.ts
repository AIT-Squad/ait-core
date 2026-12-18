// [TDD]-clone_manager:TEST — real docs-first clone, repository metadata, explicit
// retries, non-interactive authentication and preserved user content.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { stringify } from "yaml";

import { createCoreApi } from "../src/index.js";
import type { ApiResult, CoreApi } from "../src/index.js";
import { cloneProject } from "../src/init/clone-manager.js";
import type * as Protocol from "../src/protocol/types.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { withGitAuthentication } from "../src/git/credentials.js";

const gitObservation = vi.hoisted(() => ({
  calls: [] as Array<{ cwd: string; args: string[]; remote?: { url: string; operation: "read" | "write" } }>,
  cloneFailure: null as string | null,
}));
vi.mock("../src/git/runner.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/git/runner.js")>();
  return {
    ...original,
    runGit: async (cwd: string, args: readonly string[], options?: Parameters<typeof original.runGit>[2]) => {
      gitObservation.calls.push({ cwd, args: [...args], ...(options?.remote === undefined ? {} : { remote: { ...options.remote } }) });
      if (gitObservation.cloneFailure !== null && args[0] === "clone") {
        return { status: 128, signal: null, stdout: "", stderr: gitObservation.cloneFailure };
      }
      return original.runGit(cwd, args, options);
    },
  };
});

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "../dist/src/bin.js");
const TEMP = path.resolve(os.tmpdir());
const originalCwd = process.cwd();
const owned = new Set<string>();
let caseEnvironment: Map<string, string | undefined> | null = null;
let homeSpy: ReturnType<typeof vi.spyOn> | null = null;
let timedOut = false;

function directory(label = "fixture"): string {
  const root = path.resolve(fs.mkdtempSync(path.join(TEMP, "ait-clone-" + label + "-")));
  owned.add(root);
  return root;
}

beforeEach(() => {
  if (timedOut) throw new Error("A previous clone case is still in flight; its fixture and environment are retained");
  gitObservation.calls = []; gitObservation.cloneFailure = null;
  const home = directory("home");
  fs.writeFileSync(path.join(home, "gitconfig"),
    "[user]\n\tname = AIT Clone Test\n\temail = clone@example.invalid\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n");
  const overrides: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, "appdata"), LOCALAPPDATA: path.join(home, "localappdata"),
    XDG_CONFIG_HOME: path.join(home, "xdg"), GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
    GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
  };
  const cleared = Object.keys(process.env).filter((key) => /^GIT_/i.test(key) && !Object.hasOwn(overrides, key));
  caseEnvironment = new Map([...Object.keys(overrides), ...cleared].map((key) => [key, process.env[key]]));
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof os;
  homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home); syncBuiltinESMExports();
  Object.assign(process.env, overrides);
  for (const key of cleared) delete process.env[key];
});

afterEach((context) => {
  timedOut = context.task.result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (timedOut) {
    console.error(JSON.stringify({ cloneFixtureRetained: [...owned], reason: "in-flight timeout" }));
    return;
  }
  process.chdir(originalCwd);
  homeSpy?.mockRestore(); homeSpy = null; syncBuiltinESMExports();
  for (const [key, value] of caseEnvironment ?? []) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  caseEnvironment = null; gitObservation.calls = []; gitObservation.cloneFailure = null;
  if (context.task.result?.state === "fail") {
    console.error(JSON.stringify({ cloneFixtureRetained: [...owned], test: context.task.name }));
    owned.clear();
    return;
  }
  for (const root of owned) {
    const relative = path.relative(TEMP, root);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)
      || path.dirname(root) !== TEMP || !path.basename(root).startsWith("ait-clone-")) {
      throw new Error("Unsafe clone fixture cleanup refused: " + root);
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  owned.clear();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    env: {
      ...process.env, GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "AIT Clone Test", GIT_AUTHOR_EMAIL: "clone@example.invalid",
      GIT_COMMITTER_NAME: "AIT Clone Test", GIT_COMMITTER_EMAIL: "clone@example.invalid",
    },
  }).trim();
}

function projectUrl(projectRoot: string, repository: string): string {
  return path.relative(projectRoot, repository).split(path.sep).join("/");
}

function expectLocalOrigin(repository: { path: string; url: string }, remote: string): void {
  expect(git(repository.path, "config", "--local", "--get", "remote.origin.url")).toBe(repository.url);
  expect(path.resolve(repository.path, repository.url)).toBe(remote);
}

function api(cwd: string): CoreApi {
  const before = process.cwd(); process.chdir(cwd);
  try { return createCoreApi(); } finally { process.chdir(before); }
}

function unwrap<T extends object>(result: ApiResult<T>): T {
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error(result.code + ": " + result.error);
  return result.data;
}

function cloneOwnerData<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}

function cloneContext(cwd: string): Protocol.ProjectContext {
  return { cwd: path.resolve(cwd), docsRoot: path.resolve(cwd, "project-docs", "docs"), metaRoot: path.resolve(cwd, "project-docs", ".meta") };
}

function rejection(result: ApiResult<object>, code: string, effect?: "none" | "rolled_back" | "partial"): void {
  expect(result.ok, JSON.stringify(result)).toBe(false);
  if (result.ok) throw new Error("Expected " + code);
  expect(result.code).toBe(code);
  expect(result.error).toEqual(expect.any(String)); expect(result.error.length).toBeGreaterThan(0);
  if (effect !== undefined) expect(result.details?.effect).toBe(effect);
  if (result.details !== undefined) {
    expect(Object.keys(result.details).sort()).toEqual(["effect", "issues", "retryable"]);
    expect(typeof result.details.retryable).toBe("boolean");
    for (const issue of result.details.issues) {
      expect(issue.code).toEqual(expect.any(String)); expect(issue.message).toEqual(expect.any(String));
      if (issue.file !== undefined) expect(issue.file).toEqual(expect.any(String));
    }
  }
}

async function failedClone(cwd: string, input: Parameters<typeof cloneProject>[1]) {
  let caught: unknown;
  try { await cloneProject(cwd, input); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  return caught as Error & { code: string; details?: Protocol.Failure["details"] };
}

function treeHash(root: string): string {
  const hash = createHash("sha256");
  const visit = (folder: string): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(folder, entry.name), relative = path.relative(root, absolute).split(path.sep).join("/");
      hash.update(relative + "\0" + (entry.isDirectory() ? "d" : "f") + "\0");
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) hash.update(fs.readFileSync(absolute));
      else hash.update("link").update(fs.readlinkSync(absolute));
    }
  };
  visit(root);
  return hash.digest("hex");
}

function runBin(cwd: string, args: string[], extraEnv: Record<string, string | undefined> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extraEnv },
    });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("clone CLI timed out\n" + stderr)); }, 90_000);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

function seedLegacyBaseline(cwd: string): void {
  const { docsRoot, metaRoot } = cloneContext(cwd);
  for (const folder of [path.join(docsRoot, "prd"), path.join(docsRoot, "fsd"), path.join(docsRoot, "tdd"), path.join(metaRoot, "versions")]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  const prd = "[PRD]-clone_fixture", fsd = "[FSD]-clone_fixture";
  const roots = [
    { type: "fsd", id: fsd, title: "clone_fixture 功能分解根", body: "（根骨架：功能分解待补。）" },
    { type: "prd", id: prd, title: "clone_fixture 产品 PRD", body: "（根骨架：产品需求待补。）" },
  ];
  const specs = roots.map(({ type, id, title, body }) => {
    const file = `${type}/${id}`;
    fs.writeFileSync(path.join(docsRoot, `${file}.md`), `<!-- @id:${id} -->\n## ${title}\n\n${body}\n`);
    return { uri: `spec:${type}:baseline:${id}`, title, type, version: "baseline", chunk_id: id, file, metadata: { source: "baseline" } };
  });
  const chunks = specs.map(({ chunk_id: id, title: heading, file }) => ({ id, heading, file, level: 2, summary: null, metadata: {} }));
  const edges = [{ src: `spec:prd:baseline:${prd}`, dst: `spec:fsd:baseline:${fsd}`, rel: "derives",
    weight: 1, metadata: { source: "new-model-cli" } }];
  const updated = "2026-01-01T00:00:00.000Z";
  fs.writeFileSync(path.join(metaRoot, "chunks-index.yaml"), stringify({ version: 1, scope: "global", updated, chunks }));
  fs.writeFileSync(path.join(metaRoot, "specgraph.yaml"), stringify({ version: 1, updated, specs, edges }));
}

interface Fixture {
  root: string; docsWork: string; docsUrl: string;
  hostRemote: string; docsRemote: string; hostBranch: string; docsBranch: string;
  hostHead: string; docsHead: string; repositories: string;
}

async function makeFixture(options: {
  hostBranch?: string; docsBranch?: string; hostTree?: Record<string, string>; rootLabel?: string;
  omitBranches?: boolean; profile?: "legacy-v019";
} = {}): Promise<Fixture> {
  const root = directory(options.rootLabel ?? "remotes"), hostBranch = options.hostBranch ?? "trunk-host", docsBranch = options.docsBranch ?? "specs-live";
  const hostWork = path.join(root, "host work"), docsWork = directory("docs-work");
  const hostRemote = path.join(root, "host remote.git"), docsRemote = path.join(root, "docs remote.git");
  fs.mkdirSync(hostWork); git(hostWork, "init", "-b", hostBranch);
  for (const [relative, content] of Object.entries(options.hostTree ?? { "README.md": "host repository\n", "src/value.txt": "value\n" })) {
    const target = path.join(hostWork, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content);
  }
  git(hostWork, "add", "."); git(hostWork, "commit", "-m", "host baseline");
  git(root, "clone", "--bare", hostWork, hostRemote); git(hostRemote, "symbolic-ref", "HEAD", "refs/heads/" + hostBranch);
  if (options.profile === "legacy-v019") seedLegacyBaseline(docsWork);
  const core = api(docsWork);
  const initialized = unwrap(await core.project.init({ name: "clone-fixture" }));
  if (options.profile === "legacy-v019") {
    expect(initialized).toMatchObject({
      status: "existing", project_model: "legacy-v019", specification_state: "populated", chunks: 2, specs: 2,
    });
  }
  const repositories = path.join(docsWork, "project-docs", ".meta", "repositories.yaml");
  // Source project and clone targets are siblings, so each resolves the same shared addresses.
  const docsUrl = projectUrl(docsWork, docsRemote), hostUrl = projectUrl(docsWork, hostRemote);
  const repositoryInput = { hostUrl, docsUrl, ...(options.omitBranches ? {} : { hostBranch, docsBranch }) };
  unwrap(await core.project.setRepositories(repositoryInput));
  fs.writeFileSync(path.join(docsWork, "project-docs", ".gitattributes"), ".meta/repositories.yaml -text\n");
  const docs = path.join(docsWork, "project-docs");
  git(docs, "checkout", "-B", docsBranch); git(docs, "add", "."); git(docs, "commit", "-m", "associate repositories");
  git(docs, "tag", "docs-v1"); git(root, "clone", "--bare", docs, docsRemote);
  git(docsRemote, "symbolic-ref", "HEAD", "refs/heads/" + docsBranch);
  return { root, docsWork, docsUrl, hostRemote, docsRemote, hostBranch, docsBranch, hostHead: git(hostWork, "rev-parse", "HEAD"),
    docsHead: git(docs, "rev-parse", "HEAD"), repositories: fs.readFileSync(repositories, "utf8") };
}

describe("quality_clone_tests", () => {
  it("uses an isolated HOME and rejects unknown public and owner inputs before any effect", async () => {
    const cwd = directory("invalid-input"), before = treeHash(cwd), docsUrl = projectUrl(cwd, path.join(os.homedir(), "unused.git"));
    const relative = path.relative(path.resolve(HERE, ".."), cwd);
    expect(path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)).toBe(true);
    rejection(await api(cwd).project.clone({ docsUrl, force: true } as Parameters<CoreApi["project"]["clone"]>[0]), "USAGE_ERROR", "none");
    expect(await failedClone(cwd, { docsUrl, force: true } as Parameters<typeof cloneProject>[1])).toMatchObject({ code: "USAGE_ERROR" });
    expect(gitObservation.calls).toEqual([]); expect(treeHash(cwd)).toBe(before);
  });
});

describe("unit_clone_manager", { timeout: 120_000 }, () => {
  it("round-trips shared configuration without changing either repository HEAD or remotes", { timeout: 30_000 }, async () => {
    const cwd = directory("repositories"), core = api(cwd);
    unwrap(await core.project.init({ name: "repositories" }));
    git(cwd, "init", "--template=");
    git(cwd, "commit", "--allow-empty", "-m", "host baseline");
    const docs = path.join(cwd, "project-docs");
    git(cwd, "remote", "add", "origin", path.join(cwd, "existing-host.git"));
    git(docs, "remote", "add", "origin", path.join(cwd, "existing-docs.git"));
    const repositoryRoots = [cwd, docs];
    const gitState = () => repositoryRoots.map((root) => ({
      head: git(root, "rev-parse", "HEAD"), remotes: git(root, "remote", "-v"),
    }));
    const before = gitState();
    gitObservation.calls = [];
    const value = unwrap(await core.project.setRepositories({
      hostUrl: "git@example.com:team/host.git", docsUrl: "ssh://git@example.com/team/docs.git",
      hostBranch: "release/one", docsBranch: "specs/one",
    }));
    expect(value).toEqual({
      path: path.join(docs, ".meta", "repositories.yaml"),
      repositories: { schema_version: 1, host: { url: "git@example.com:team/host.git", branch: "release/one" },
        docs: { url: "ssh://git@example.com/team/docs.git", branch: "specs/one", path: "project-docs" } },
    });
    expect(unwrap(await core.project.getRepositories())).toEqual(value);
    expect(gitObservation.calls).toEqual([]);
    expect(gitState()).toEqual(before);
  });

  it("reports a linked metadata directory as a malformed project through the public API", { timeout: 30_000 }, async () => {
    const cwd = directory("repositories-linked"), core = api(cwd);
    unwrap(await core.project.init({ name: "repositories-linked" }));
    const meta = path.join(cwd, "project-docs", ".meta"), actualMeta = path.join(cwd, "external-meta");
    fs.renameSync(meta, actualMeta);
    fs.symlinkSync(actualMeta, meta, process.platform === "win32" ? "junction" : "dir");
    const before = treeHash(actualMeta);
    rejection(await core.project.getRepositories(), "PROJECT_DOCS_MALFORMED");
    expect(treeHash(actualMeta)).toBe(before);
  });

  it("clones docs before host and restores empty skeleton directories without rewriting tracked remote content", async () => {
    const fixture = await makeFixture({ omitBranches: true }), cwd = directory("empty-skeleton 中文 space");
    const remotePaths = git(fixture.docsRemote, "ls-tree", "-r", "--name-only", "HEAD").split(/\r?\n/).filter(Boolean);
    expect(remotePaths.some((relative) => relative.startsWith("docs/") || relative.startsWith(".meta/versions/") || relative.endsWith(".gitkeep"))).toBe(false);
    const work = path.join(fixture.docsWork, "project-docs");
    const hashes = new Map(remotePaths.map((relative) => [relative, createHash("sha256").update(fs.readFileSync(path.join(work, relative))).digest("hex")]));
    gitObservation.calls = [];
    const result = await cloneProject(cwd, { docsUrl: fixture.docsUrl }), docs = path.join(cwd, "project-docs");
    expect(result).toMatchObject({ resumed: false, host: { commit: fixture.hostHead }, docs: { commit: fixture.docsHead } });
    const docsCall = gitObservation.calls.findIndex((call) => call.cwd === docs && call.args[0] === "clone"
      && path.resolve(call.cwd, call.args.at(-2)!) === fixture.docsRemote);
    const hostCall = gitObservation.calls.findIndex((call) => call.cwd === cwd && call.args[0] === "init");
    expect(docsCall).toBeGreaterThanOrEqual(0); expect(hostCall).toBeGreaterThan(docsCall);
    for (const relative of [".meta/versions", "docs/prd", "docs/fsd", "docs/tdd"]) {
      const stat = fs.lstatSync(path.join(docs, relative));
      expect(stat.isDirectory()).toBe(true); expect(stat.isSymbolicLink()).toBe(false); expect(fs.readdirSync(path.join(docs, relative))).toEqual([]);
    }
    for (const [relative, sha] of hashes) expect(createHash("sha256").update(fs.readFileSync(path.join(docs, relative))).digest("hex")).toBe(sha);
    expect(git(docs, "ls-files", "-z").split("\0").filter(Boolean).sort()).toEqual([...remotePaths].sort());
    const snapshot = cloneOwnerData(await readMutationSnapshot({ project: cloneContext(cwd), version: { kind: "baseline" } }), "cloned empty baseline");
    expect(snapshot.semantic.profile).toBe("spec-evolution/1"); expect(snapshot.semantic.chunks).toEqual([]);
    expect(git(docs, "status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  it.each([false, true])("preserves docs checkout bytes and host attributes under core.autocrlf=true (resume=%s)", async (resume) => {
    git(os.homedir(), "config", "--global", "core.autocrlf", "false");
    const fixture = await makeFixture({ profile: "legacy-v019", rootLabel: "relative remotes 中文", hostTree: {
      ".gitattributes": "explicit-lf.txt text eol=lf\n",
      "explicit-lf.txt": "host keeps LF\n",
      "default.txt": "host uses its Git settings\n",
    } });
    const sourceDocs = path.join(fixture.docsWork, "project-docs");
    const prd = "docs/prd/[PRD]-clone_fixture.md";
    const fsd = "docs/fsd/[FSD]-clone_fixture.md";
    const index = ".meta/chunks-index.yaml";
    const crlf = (text: string): string => text.replace(/\r?\n/g, "\r\n");
    fs.writeFileSync(path.join(sourceDocs, fsd), crlf(fs.readFileSync(path.join(sourceDocs, fsd), "utf8")));
    fs.appendFileSync(path.join(sourceDocs, ".gitattributes"), "docs/explicit-crlf.txt text eol=crlf\n");
    fs.writeFileSync(path.join(sourceDocs, "docs/explicit-crlf.txt"), "docs honor eol attributes\n");
    git(sourceDocs, "add", "--", ".gitattributes", fsd, "docs/explicit-crlf.txt");
    git(sourceDocs, "commit", "-m", "track raw line endings and an explicit checkout attribute");
    const docsHead = git(sourceDocs, "rev-parse", "HEAD");
    git(sourceDocs, "push", fixture.docsRemote, "HEAD:refs/heads/" + fixture.docsBranch);
    const expectedDocs = [prd, fsd, index].map((relative) => [relative, fs.readFileSync(path.join(sourceDocs, relative))] as const);
    const cwd = directory("autocrlf 中文 space"), docs = path.join(cwd, "project-docs");
    expect(process.cwd()).not.toBe(cwd);
    const docsOrigin = projectUrl(docs, fixture.docsRemote);
    git(os.homedir(), "config", "--global", "core.autocrlf", "true");
    if (resume) {
      fs.mkdirSync(docs);
      git(docs, "init", "-b", fixture.docsBranch);
      git(docs, "remote", "add", "origin", docsOrigin);
      git(docs, "config", "--local", "core.autocrlf", "true");
      git(docs, "fetch", "origin");
      expect(fs.readdirSync(docs)).toEqual([".git"]);
      git(cwd, "init", "-b", fixture.hostBranch);
      git(cwd, "config", "--local", "core.autocrlf", "true");
    }

    const result = await cloneProject(cwd, { docsUrl: fixture.docsUrl });
    expect(result).toMatchObject({ resumed: resume, docs: { commit: docsHead }, host: { commit: fixture.hostHead } });
    expectLocalOrigin(result.docs, fixture.docsRemote);
    expectLocalOrigin(result.host, fixture.hostRemote);
    if (resume) expect(result.docs.url).toBe(docsOrigin);
    expect(git(docs, "config", "--local", "--get", "core.autocrlf")).toBe("false");
    expect(git(cwd, "config", "--get", "core.autocrlf")).toBe("true");
    const hostLineEndings = git(cwd, "config", "--local", "--list").split(/\r?\n/)
      .filter((entry) => entry.startsWith("core.autocrlf="));
    expect(hostLineEndings).toEqual(resume ? ["core.autocrlf=true"] : []);
    expect(git(os.homedir(), "config", "--global", "--get", "core.autocrlf")).toBe("true");
    for (const [relative, bytes] of expectedDocs) {
      expect(fs.readFileSync(path.join(docs, relative)), relative).toEqual(bytes);
    }
    const attributedDoc = path.join(docs, "docs/explicit-crlf.txt");
    expect(fs.readFileSync(attributedDoc)).toEqual(Buffer.from("docs honor eol attributes\r\n"));
    expect(fs.readFileSync(path.join(cwd, "explicit-lf.txt"))).toEqual(Buffer.from("host keeps LF\n"));
    expect(fs.readFileSync(path.join(cwd, "default.txt"))).toEqual(Buffer.from("host uses its Git settings\r\n"));
    expect(git(docs, "status", "--porcelain")).toBe("");
    expect(git(cwd, "status", "--porcelain")).toBe("");
    expect(result.wrapper).toBe(path.join(docs, ".ait", process.platform === "win32" ? "ait-cli.cmd" : "ait-cli"));
    const wrapper = fs.readFileSync(result.wrapper);
    expect(wrapper.length).toBeGreaterThan(0);

    git(docs, "config", "--local", "core.autocrlf", "input");
    const docsConfig = fs.readFileSync(path.join(docs, ".git", "config"));
    const hostConfig = fs.readFileSync(path.join(cwd, ".git", "config"));
    const dirtyDocs = Buffer.from("local docs edit\r\n"), dirtyHost = Buffer.from("local host edit\n");
    fs.writeFileSync(attributedDoc, dirtyDocs);
    fs.writeFileSync(path.join(cwd, "explicit-lf.txt"), dirtyHost);
    const repeated = await cloneProject(cwd, { docsUrl: fixture.docsUrl });
    expect(repeated).toMatchObject({ resumed: true, docs: result.docs, host: result.host, wrapper: result.wrapper });
    expect(fs.readFileSync(path.join(docs, ".git", "config"))).toEqual(docsConfig);
    expect(fs.readFileSync(path.join(cwd, ".git", "config"))).toEqual(hostConfig);
    expect(fs.readFileSync(attributedDoc)).toEqual(dirtyDocs);
    expect(fs.readFileSync(path.join(cwd, "explicit-lf.txt"))).toEqual(dirtyHost);
    expect(fs.readFileSync(repeated.wrapper)).toEqual(wrapper);
  });

  it("retains original Git argv while redacting credentials only from failure display", async () => {
    const cwd = directory("failure-redaction"), docsUrl = "https://github.com/AIT-Squad/ait-core-project-docs.git";
    gitObservation.cloneFailure = "fatal: unable to access '" + docsUrl + "/': failure\nredirected to https://TOKEN_ONLY@example.invalid/team/repo.git?token=QUERY_SECRET#FRAGMENT_SECRET\nother https://alice:PASSWORD_SECRET@example.invalid/path.git";
    const failed = await failedClone(cwd, { docsUrl });
    expect(failed).toMatchObject({ code: "CLONE_GIT_FAILED", details: { effect: "partial" } });
    expect(failed.message).toContain(docsUrl); expect(failed.message).toContain("example.invalid/team/repo.git");
    expect(failed.message).toContain("文档仓克隆失败"); expect(failed.message).toContain(path.join(cwd, "project-docs")); expect(failed.message).not.toContain("<repository-url>");
    for (const secret of ["TOKEN_ONLY", "QUERY_SECRET", "FRAGMENT_SECRET", "PASSWORD_SECRET"]) {
      expect(failed.message).not.toContain(secret); expect(JSON.stringify(failed)).not.toContain(secret);
    }
    const call = gitObservation.calls.find((item) => item.args[0] === "clone");
    expect(call?.args.slice(-3)).toEqual(["--", docsUrl, "."]); expect(call?.remote).toEqual({ url: docsUrl, operation: "read" });
    expect(call?.args.some((arg) => /<repository-url>|<credentials>|<redacted>/.test(arg))).toBe(false);
  });

  it("clones a legacy project in place with two non-main default branches through the public API", async () => {
    const fixture = await makeFixture({ rootLabel: "unicode-中文", omitBranches: true, profile: "legacy-v019" });
    const cwd = directory("destination with space 中文");
    let credentialCalls = 0;
    const result = await withGitAuthentication({ onCredential: async () => { credentialCalls++; return null; } },
      async () => unwrap(await api(cwd).project.clone({ docsUrl: fixture.docsUrl })));
    expect(credentialCalls).toBe(0);
    expect(result.directory).toBe(cwd); expect(result.resumed).toBe(false); expect(result.warnings).toEqual([]);
    expect(result.host).toEqual({ path: cwd, url: expect.any(String), branch: fixture.hostBranch, commit: fixture.hostHead });
    expect(result.docs).toEqual({ path: path.join(cwd, "project-docs"), url: expect.any(String), branch: fixture.docsBranch, commit: fixture.docsHead });
    expect(path.isAbsolute(result.wrapper)).toBe(true); expect(fs.readFileSync(result.wrapper).length).toBeGreaterThan(0);
    expectLocalOrigin(result.host, fixture.hostRemote);
    expectLocalOrigin(result.docs, fixture.docsRemote);
    for (const { path: root, branch } of [result.host, result.docs]) {
      expect(git(root, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/" + branch);
      expect(git(root, "status", "--porcelain", "--untracked-files=all")).toBe("");
    }
    expect(git(path.join(cwd, "project-docs"), "tag", "--list", "docs-v1")).toBe("docs-v1");
    expect(fs.readFileSync(path.join(cwd, "project-docs", ".meta", "repositories.yaml"), "utf8")).toBe(fixture.repositories);
    const snapshot = cloneOwnerData(await readMutationSnapshot({ project: cloneContext(cwd), version: { kind: "baseline" } }), "cloned legacy baseline");
    expect(snapshot.semantic.profile).toBe("legacy-v019");
  });

  it("supports independent selected branches and a host override without rewriting shared association", async () => {
    const configured = await makeFixture({ hostBranch: "host-release", docsBranch: "docs-release" });
    const overrideBranch = "override-host", overrideWork = path.join(configured.root, "host work");
    const overrideRemote = path.join(configured.root, "override-host.git"), cwd = directory("override");
    git(overrideWork, "checkout", "-b", overrideBranch);
    git(overrideWork, "commit", "--allow-empty", "-m", "override host baseline");
    const overrideHead = git(overrideWork, "rev-parse", "HEAD");
    git(configured.root, "clone", "--bare", overrideWork, overrideRemote);
    const result = unwrap(await api(cwd).project.clone({
      docsUrl: configured.docsUrl, hostUrl: projectUrl(cwd, overrideRemote), branch: overrideBranch, docsBranch: configured.docsBranch,
    }));
    expect(result.host).toMatchObject({ path: cwd, branch: overrideBranch, commit: overrideHead });
    expect(result.docs).toMatchObject({ path: path.join(cwd, "project-docs"), branch: configured.docsBranch, commit: configured.docsHead });
    expectLocalOrigin(result.host, overrideRemote);
    expectLocalOrigin(result.docs, configured.docsRemote);
    expect(git(cwd, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/" + overrideBranch);
    expect(git(path.join(cwd, "project-docs"), "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/" + configured.docsBranch);
    expect(fs.readFileSync(path.join(cwd, "project-docs", ".meta", "repositories.yaml"), "utf8")).toBe(configured.repositories);
  });

  it("runs the real CLI and generated wrapper with one JSON stdout and progress on stderr", async () => {
    const fixture = await makeFixture(), cwd = directory("cli");
    const run = await runBin(cwd, ["clone", fixture.docsUrl]);
    expect(run.status, run.stderr).toBe(0); expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    expect(JSON.parse(run.stdout)).toMatchObject({ ok: true, data: { host: { commit: fixture.hostHead }, docs: { commit: fixture.docsHead } } });
    for (const stage of ["git", "read", "validate", "persist"]) expect(run.stderr).toContain(stage);
    const wrapper = path.join(cwd, "project-docs", ".ait", process.platform === "win32" ? "ait-cli.cmd" : "ait-cli");
    const wrapperRun = process.platform === "win32"
      ? spawnSync("cmd.exe", ["/d", "/s", "/v:on", "/c", '""!AIT_CLONE_TEST_WRAPPER!" --version"'],
        { cwd, encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true, env: { ...process.env, AIT_CLONE_TEST_WRAPPER: wrapper } })
      : spawnSync(wrapper, ["--version"], { cwd, encoding: "utf8", windowsHide: true });
    expect(wrapperRun.status, wrapperRun.stderr).toBe(0);
    expect(wrapperRun.stdout.trim().split(/\r?\n/)).toHaveLength(1); expect(JSON.parse(wrapperRun.stdout)).toMatchObject({ ok: true });
  });

  it("rejects missing, extra and unknown CLI arguments and malformed URLs before writing", async () => {
    const cwd = directory("bad-cli"), before = treeHash(cwd), docsUrl = projectUrl(cwd, path.join(os.homedir(), "unused.git"));
    for (const args of [["clone"], ["clone", docsUrl, "extra-directory"], ["clone", docsUrl, "--unknown"], ["clone", docsUrl, "--branch", "--bad"]]) {
      const run = await runBin(cwd, args);
      expect(run.status).toBe(1); expect(JSON.parse(run.stdout)).toMatchObject({ ok: false, code: "USAGE_ERROR" }); expect(treeHash(cwd)).toBe(before);
    }
    const absolute = path.join(os.homedir(), "unused.git");
    for (const malformed of ["https:example.invalid/repo.git", "[repo](https://example.invalid/repo.git)",
      "https://user:PRIVATE_URL_SECRET@example.invalid/docs.git", absolute]) {
      const failed = await api(cwd).project.clone({ docsUrl: malformed });
      rejection(failed, "REPOSITORIES_INVALID", "none"); expect(JSON.stringify(failed)).not.toContain("PRIVATE_URL_SECRET");
      const run = await runBin(cwd, ["clone", malformed]);
      expect(run.status).toBe(1); expect(JSON.parse(run.stdout)).toMatchObject({ ok: false, code: "REPOSITORIES_INVALID" });
      expect(run.stdout + run.stderr).not.toContain("PRIVATE_URL_SECRET"); expect(treeHash(cwd)).toBe(before);
    }
    const host = await runBin(cwd, ["clone", docsUrl, "--host-url", absolute]);
    expect(host.status).toBe(1);
    expect(JSON.parse(host.stdout)).toMatchObject({ ok: false, code: "REPOSITORIES_INVALID", details: { effect: "none" } });
    expect(treeHash(cwd)).toBe(before);
  });

  it("rejects either explicit machine-local address before Git or writes", async () => {
    const cwd = directory("machine-addresses"), before = treeHash(cwd), core = api(cwd);
    const nativeAbsolute = path.join(os.homedir(), "remote.git");
    const relative = projectUrl(cwd, nativeAbsolute);
    const machineAddresses = [nativeAbsolute, "/srv/docs.git", "D:/docs.git", "D:docs.git",
      String.raw`\\server\share\docs.git`, pathToFileURL(nativeAbsolute).href];
    for (const address of machineAddresses) {
      for (const input of [{ docsUrl: address, hostUrl: relative }, { docsUrl: relative, hostUrl: address }]) {
        rejection(await core.project.clone(input), "REPOSITORIES_INVALID", "none");
        expect(await failedClone(cwd, input)).toMatchObject({ code: "REPOSITORIES_INVALID", details: { effect: "none" } });
        expect(gitObservation.calls).toEqual([]);
        expect(treeHash(cwd)).toBe(before);
      }
    }
  });

  it("refuses nonempty destinations and host paths colliding with project-docs without overwriting", async () => {
    const fixture = await makeFixture({ hostTree: { "Project-Docs/owned.txt": "collision\n" } });
    const nonempty = directory("nonempty"), input = { docsUrl: fixture.docsUrl };
    fs.writeFileSync(path.join(nonempty, "valuable.txt"), "keep\n");
    const before = treeHash(nonempty);
    rejection(await api(nonempty).project.clone(input), "CLONE_DIRECTORY_NOT_EMPTY", "none");
    expect(treeHash(nonempty)).toBe(before);

    const target = directory("collision");
    rejection(await api(target).project.clone(input), "CLONE_PATH_CONFLICT", "partial");
    expect(fs.existsSync(path.join(target, "project-docs", ".git"))).toBe(true);
    expect(fs.existsSync(path.join(target, "Project-Docs", "owned.txt"))).toBe(false);
  });

  it("preserves acquired docs and protects an unborn host before retrying a missing host remote", async () => {
    const fixture = await makeFixture(), cwd = directory("explicit-retry"), missingHost = path.join(fixture.root, "temporarily-missing.git");
    const input = { docsUrl: fixture.docsUrl, hostUrl: projectUrl(cwd, missingHost) };
    const first = await api(cwd).project.clone(input); rejection(first, "CLONE_GIT_FAILED", "partial");
    if (first.ok) throw new Error("Expected real host failure");
    expect(first.error).toContain("代码仓拉取失败"); expect(first.error).toContain(missingHost);
    const docs = path.join(cwd, "project-docs"), head = git(docs, "rev-parse", "HEAD");
    expect(head).toBe(fixture.docsHead); expect(fs.readFileSync(path.join(docs, ".meta", "repositories.yaml"), "utf8")).toBe(fixture.repositories);
    const userFile = path.join(cwd, "valuable.txt");
    fs.writeFileSync(userFile, "keep unchanged\n");
    const before = treeHash(cwd);
    rejection(await api(cwd).project.clone(input), "CLONE_DIRECTORY_NOT_EMPTY", "none");
    expect(treeHash(cwd)).toBe(before);
    expect(fs.readFileSync(userFile, "utf8")).toBe("keep unchanged\n");

    fs.unlinkSync(userFile);
    fs.renameSync(fixture.hostRemote, missingHost);
    const result = unwrap(await api(cwd).project.clone(input));
    expect(result).toMatchObject({ resumed: true, host: { commit: fixture.hostHead }, docs: { commit: head } });
    expectLocalOrigin(result.host, missingHost);
    expect(fs.readFileSync(path.join(docs, ".meta", "repositories.yaml"), "utf8")).toBe(fixture.repositories);
  });

  it("keeps completed repeats and later user changes, HEADs, origins and wrapper bytes unchanged", async () => {
    const fixture = await makeFixture(), cwd = directory("repeat"), input = { docsUrl: fixture.docsUrl };
    const first = unwrap(await api(cwd).project.clone(input)), docs = path.join(cwd, "project-docs");
    const wrapper = fs.readFileSync(first.wrapper);
    fs.appendFileSync(path.join(cwd, "README.md"), "my tracked edit\n");
    fs.writeFileSync(path.join(cwd, "local-change.txt"), "mine\n"); fs.writeFileSync(path.join(docs, "local-note.txt"), "my docs note\n");
    const dirty = treeHash(cwd), repeated = unwrap(await api(cwd).project.clone(input));
    expect(repeated).toMatchObject({ resumed: true, host: { commit: first.host.commit }, docs: { commit: first.docs.commit } });
    expect(treeHash(cwd)).toBe(dirty); expect(fs.readFileSync(first.wrapper)).toEqual(wrapper);
    expect(git(cwd, "config", "--local", "--get", "remote.origin.url")).toBe(first.host.url);
    expect(git(docs, "config", "--local", "--get", "remote.origin.url")).toBe(first.docs.url);
  });

  it("rejects mismatched actual origins without changing completed local content", async () => {
    const fixture = await makeFixture(), cwd = directory("repository-mismatch"), input = { docsUrl: fixture.docsUrl };
    unwrap(await api(cwd).project.clone(input));
    git(cwd, "remote", "set-url", "origin", path.join(fixture.root, "other-origin.git"));
    const changed = treeHash(cwd);
    rejection(await api(cwd).project.clone(input), "CLONE_REPOSITORY_MISMATCH"); expect(treeHash(cwd)).toBe(changed);
    expect(git(path.join(cwd, "project-docs"), "rev-parse", "HEAD")).toBe(fixture.docsHead);
  });

  it("reports a real docs transport failure at its actual URL and directory before host initialization", async () => {
    const cwd = directory("missing-docs"), missing = path.join(cwd, "missing-source.git");
    const failed = await api(cwd).project.clone({ docsUrl: projectUrl(cwd, missing) }); rejection(failed, "CLONE_GIT_FAILED", "partial");
    if (failed.ok) throw new Error("Expected real docs failure");
    expect(failed.error).toContain("文档仓克隆失败"); expect(failed.error).toContain(missing); expect(failed.error).toContain(path.join(cwd, "project-docs"));
    expect(failed.error).not.toContain("<repository-url>"); expect(failed.error).not.toContain("clone clone");
    expect(fs.existsSync(path.join(cwd, ".git"))).toBe(false); expect(fs.readdirSync(path.join(cwd, "project-docs"))).toEqual([]);
  });

  it("rejects missing docs branches before writing and retries a host branch after it becomes available", async () => {
    const fixture = await makeFixture(), docsMissing = directory("missing-docs-branch"), before = treeHash(docsMissing);
    rejection(await api(docsMissing).project.clone({ docsUrl: fixture.docsUrl, docsBranch: "absent-docs" }), "CLONE_BRANCH_NOT_FOUND");
    expect(treeHash(docsMissing)).toBe(before);
    const hostMissing = directory("missing-host-branch"), input = { docsUrl: fixture.docsUrl, branch: "future-branch" };
    rejection(await api(hostMissing).project.clone(input), "CLONE_BRANCH_NOT_FOUND", "partial");
    const docs = path.join(hostMissing, "project-docs"), head = git(docs, "rev-parse", "HEAD");
    git(fixture.hostRemote, "update-ref", "refs/heads/future-branch", fixture.hostHead);
    const result = unwrap(await api(hostMissing).project.clone(input));
    expect(result).toMatchObject({ resumed: true, host: { branch: "future-branch", commit: fixture.hostHead }, docs: { commit: head } });
    expect(git(hostMissing, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/future-branch");
  });

  it.each(["schema_version", "host.url", "docs.url"] as const)("rejects corrupt shared metadata (%s) before any host initialization", async (field) => {
    const fixture = await makeFixture(), work = path.join(fixture.root, "corrupt-docs"), cwd = directory("invalid-metadata");
    const hostUrl = projectUrl(cwd, fixture.hostRemote), docsUrl = projectUrl(cwd, work);
    git(fixture.root, "clone", fixture.docsRemote, work);
    const repositories = ".meta/repositories.yaml";
    const invalid = field === "schema_version" ? "schema_version: nope\n" : stringify({
      schema_version: 1,
      host: { url: field === "host.url" ? fixture.hostRemote : hostUrl, branch: fixture.hostBranch },
      docs: { url: field === "docs.url" ? pathToFileURL(fixture.docsRemote).href : fixture.docsUrl, branch: fixture.docsBranch, path: "project-docs" },
    });
    fs.writeFileSync(path.join(work, repositories), invalid);
    git(work, "add", repositories); git(work, "commit", "-m", "corrupt metadata");
    const failed = await api(cwd).project.clone({ docsUrl, ...(field === "schema_version" ? {} : { hostUrl }) });
    rejection(failed, "REPOSITORIES_INVALID", "partial");
    if (failed.ok) throw new Error("Expected invalid repository metadata");
    const docs = path.join(cwd, "project-docs");
    expect(failed.error).toContain(path.join(docs, repositories));
    expect(failed.error).toContain(field);
    expect(fs.existsSync(path.join(cwd, ".git"))).toBe(false);
    expect(git(docs, "rev-parse", "HEAD")).toBe(git(work, "rev-parse", "HEAD"));
    expect(fs.readFileSync(path.join(docs, repositories), "utf8")).toBe(invalid);
  });

  it("rejects missing baseline storage and tracked wrappers without synthesizing or overwriting them", async () => {
    const fixture = await makeFixture();
    for (const kind of ["missing-index", "tracked-wrapper"] as const) {
      const work = path.join(fixture.root, kind); git(fixture.root, "clone", fixture.docsRemote, work);
      if (kind === "missing-index") git(work, "rm", ".meta/chunks-index.yaml");
      else {
        fs.mkdirSync(path.join(work, ".ait")); fs.writeFileSync(path.join(work, ".ait", "ait-cli.cmd"), "shared-wrapper-do-not-overwrite\n");
        git(work, "add", "-f", ".ait/ait-cli.cmd");
      }
      git(work, "commit", "-m", kind);
      const cwd = directory(kind), failed = await api(cwd).project.clone({ docsUrl: projectUrl(cwd, work) });
      rejection(failed, kind === "missing-index" ? "SOURCE_MISSING" : "CLONE_PATH_CONFLICT", "partial");
      if (kind === "missing-index") expect(fs.existsSync(path.join(cwd, "project-docs", ".meta", "chunks-index.yaml"))).toBe(false);
      else expect(fs.readFileSync(path.join(cwd, "project-docs", ".ait", "ait-cli.cmd"), "utf8")).toBe("shared-wrapper-do-not-overwrite\n");
      expect(fs.existsSync(path.join(cwd, ".git"))).toBe(false);
    }
  });

  it("rejects invalid graph content and linked destinations without touching outside content", async () => {
    const fixture = await makeFixture({ profile: "legacy-v019" }), work = path.join(fixture.root, "bad-graph");
    git(fixture.root, "clone", fixture.docsRemote, work);
    const graph = path.join(work, ".meta", "specgraph.yaml"), original = fs.readFileSync(graph, "utf8");
    fs.writeFileSync(graph, original.replace(/^edges:[\s\S]*$/m, "edges: []\n"));
    git(work, "add", ".meta/specgraph.yaml"); git(work, "commit", "-m", "remove derives edge");
    const invalidGraph = directory("invalid-graph");
    rejection(await api(invalidGraph).project.clone({ docsUrl: projectUrl(invalidGraph, work) }), "SOURCE_INVALID", "partial");
    const parent = directory("linked-parent"), outside = directory("outside"), link = path.join(parent, "linked");
    fs.writeFileSync(path.join(outside, "valuable.txt"), "outside unchanged\n");
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    const before = treeHash(outside);
    expect(await failedClone(link, { docsUrl: projectUrl(link, fixture.docsRemote) })).toMatchObject({ code: "CLONE_PATH_CONFLICT" }); expect(treeHash(outside)).toBe(before);
    const target = directory("linked-docs");
    fs.symlinkSync(outside, path.join(target, "project-docs"), process.platform === "win32" ? "junction" : "dir");
    rejection(await api(target).project.clone({ docsUrl: fixture.docsUrl }), "CLONE_PATH_CONFLICT"); expect(treeHash(outside)).toBe(before);
  });

  it("preserves raw configured URLs while insteadOf chooses the actual offline transports", async () => {
    const fixture = await makeFixture(), cwd = directory("url-mapping"), config = path.join(fixture.root, "isolated-git-config"), trace = path.join(fixture.root, "git-trace.jsonl");
    const docsAlias = "https://offline.invalid/docs.git", hostAlias = "https://offline.invalid/host.git";
    const docsWork = path.join(fixture.docsWork, "project-docs");
    unwrap(await api(fixture.docsWork).project.setRepositories({ hostUrl: hostAlias, docsUrl: docsAlias, hostBranch: fixture.hostBranch, docsBranch: fixture.docsBranch }));
    git(docsWork, "add", ".meta/repositories.yaml"); git(docsWork, "commit", "-m", "public URLs for offline mapping");
    git(docsWork, "push", fixture.docsRemote, "HEAD:refs/heads/" + fixture.docsBranch);
    const metadata = fs.readFileSync(path.join(docsWork, ".meta", "repositories.yaml"));
    git(fixture.root, "config", "--file", config, "url." + pathToFileURL(fixture.docsRemote).href + ".insteadOf", docsAlias);
    git(fixture.root, "config", "--file", config, "url." + pathToFileURL(fixture.hostRemote).href + ".insteadOf", hostAlias);
    git(fixture.root, "config", "--file", config, "trace2.eventTarget", trace);
    const env = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" };
    const run = await runBin(cwd, ["clone", docsAlias], env);
    expect(run.status, run.stderr).toBe(0); expect(JSON.parse(run.stdout)).toMatchObject({ ok: true, data: { host: { url: hostAlias }, docs: { url: docsAlias } } });
    expect(git(cwd, "config", "--local", "--get", "remote.origin.url")).toBe(hostAlias);
    expect(git(path.join(cwd, "project-docs"), "config", "--local", "--get", "remote.origin.url")).toBe(docsAlias);
    expect(fs.readFileSync(path.join(cwd, "project-docs", ".meta", "repositories.yaml"))).toEqual(metadata);
    expect(git(cwd, "rev-parse", "HEAD")).toBe(fixture.hostHead);
    const starts = fs.readFileSync(trace, "utf8").split(/\r?\n/).filter(Boolean)
      .map((line) => JSON.parse(line) as { event?: string; argv?: string[] }).filter((event) => event.event === "start").map((event) => event.argv ?? []);
    expect(starts.some((argv) => argv.includes("clone") && argv.includes(docsAlias))).toBe(true);
    expect(starts.some((argv) => argv.includes("remote") && argv.includes("add") && argv.includes(hostAlias))).toBe(true);
    expect(starts.flat().some((arg) => arg.includes("<repository-url>"))).toBe(false);
    const before = treeHash(cwd), repeated = await runBin(cwd, ["clone", docsAlias], env);
    expect(repeated.status, repeated.stderr).toBe(0); expect(JSON.parse(repeated.stdout).data.resumed).toBe(true); expect(treeHash(cwd)).toBe(before);
  });
});
