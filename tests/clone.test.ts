// [TDD]-clone_tests — real docs-first clone, repository metadata, explicit
// retries, non-interactive authentication and preserved user content.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire, syncBuiltinESMExports } from "node:module";

import { createCoreApi } from "../src/index.js";
import type { ApiResult, CoreApi } from "../src/index.js";
import type { GraphChanges, NodeInput, Decision, TestBinding } from "../src/api/types.js";
import { encodeIndexedGraph } from "../src/doc-model/schemas.js";
import { cloneProject } from "../src/init/clone-manager.js";
import { initProject as initializeLegacyFixture } from "../src/init/init-manager.js";
import { validateRepositoryUrl, writeRepositories as writeLegacyRepositories } from "../src/init/repository-config.js";
import type * as Protocol from "../src/protocol/types.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { withGitAuthentication } from "../src/git/credentials.js";
import type { GitCredentialRequest } from "../src/git/types.js";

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

interface Fixture {
  root: string; hostRemote: string; docsRemote: string; hostBranch: string; docsBranch: string;
  hostHead: string; docsHead: string; repositories: string;
}

async function makeFixture(options: {
  hostBranch?: string; docsBranch?: string; hostTree?: Record<string, string>; rootLabel?: string;
  omitBranches?: boolean; profile?: "legacy-v019"; historicalGraph?: boolean;
} = {}): Promise<Fixture> {
  const root = directory(options.rootLabel ?? "remotes"), hostBranch = options.hostBranch ?? "trunk-host", docsBranch = options.docsBranch ?? "specs-live";
  const hostWork = path.join(root, "host work"), docsWork = path.join(root, "docs work");
  const hostRemote = path.join(root, "host remote.git"), docsRemote = path.join(root, "docs remote.git");
  fs.mkdirSync(hostWork); git(hostWork, "init", "-b", hostBranch);
  for (const [relative, content] of Object.entries(options.hostTree ?? { "README.md": "host repository\n", "src/value.txt": "value\n" })) {
    const target = path.join(hostWork, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content);
  }
  git(hostWork, "add", "."); git(hostWork, "commit", "-m", "host baseline");
  git(root, "clone", "--bare", hostWork, hostRemote); git(hostRemote, "symbolic-ref", "HEAD", "refs/heads/" + hostBranch);
  fs.mkdirSync(docsWork);
  if (options.profile === "legacy-v019") initializeLegacyFixture(docsWork, { name: "clone-fixture" });
  else {
    unwrap(await api(docsWork).project.init({ name: "clone-fixture" }));
    if (options.historicalGraph) {
      // Start the historical release from the canonical /1 empty graph.
      const graph = cloneOwnerData(encodeIndexedGraph({
        nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
      }), "encode the historical clone graph");
      fs.writeFileSync(path.join(cloneContext(docsWork).metaRoot, "specgraph.yaml"), graph);
    }
  }
  const repositories = path.join(docsWork, "project-docs", ".meta", "repositories.yaml");
  const repositoryInput = { hostUrl: hostRemote, docsUrl: docsRemote, ...(options.omitBranches ? {} : { hostBranch, docsBranch }) };
  if (options.profile === "legacy-v019") writeLegacyRepositories(docsWork, repositoryInput);
  else unwrap(await api(docsWork).project.setRepositories(repositoryInput));
  fs.writeFileSync(path.join(docsWork, "project-docs", ".gitattributes"), ".meta/repositories.yaml -text\n");
  const docs = path.join(docsWork, "project-docs");
  git(docs, "checkout", "-B", docsBranch); git(docs, "add", "."); git(docs, "commit", "-m", "associate repositories");
  git(docs, "tag", "docs-v1"); git(root, "clone", "--bare", docs, docsRemote);
  git(docsRemote, "symbolic-ref", "HEAD", "refs/heads/" + docsBranch);
  return { root, hostRemote, docsRemote, hostBranch, docsBranch, hostHead: git(hostWork, "rev-parse", "HEAD"),
    docsHead: git(docs, "rev-parse", "HEAD"), repositories: fs.readFileSync(repositories, "utf8") };
}

describe("quality_clone_tests", () => {
  it("uses an isolated HOME and rejects unknown public and owner inputs before any effect", async () => {
    const cwd = directory("invalid-input"), before = treeHash(cwd), docsUrl = path.join(os.homedir(), "unused.git");
    const relative = path.relative(path.resolve(HERE, ".."), cwd);
    expect(path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)).toBe(true);
    rejection(await api(cwd).project.clone({ docsUrl, force: true } as Parameters<CoreApi["project"]["clone"]>[0]), "USAGE_ERROR", "none");
    expect(await failedClone(cwd, { docsUrl, force: true } as Parameters<typeof cloneProject>[1])).toMatchObject({ code: "USAGE_ERROR" });
    expect(gitObservation.calls).toEqual([]); expect(treeHash(cwd)).toBe(before);
  });
});

describe("unit_repository_config", () => {
  it("preserves supported URL spellings and rejects malformed or secret-bearing values", () => {
    const local = path.join(TEMP, "space 中文", "repo.git");
    for (const url of ["https://github.com/AIT-Squad/ait-core.git", "https://[::1]/repo.git", "ssh://git@example.invalid/team/repo.git",
      "git@example.invalid:team/repo.git", pathToFileURL(local).href, local]) expect(validateRepositoryUrl(url)).toBe(url);
    for (const url of ["ext::unknown-command", "../relative.git", "https:example.invalid/repo.git", "https:/example.invalid/repo.git",
      "https:\\example.invalid\\repo.git", "https://example.invalid/repo name.git", "[repo](https://example.invalid/repo.git)",
      "<https://example.invalid/repo.git>", "https://user:FIXTURE_SECRET@example.invalid/docs.git", "https://example.invalid/docs.git?token=secret"]) {
      expect(() => validateRepositoryUrl(url)).toThrowError(expect.objectContaining({ code: "REPOSITORIES_INVALID" }));
    }
    expect(gitObservation.calls).toEqual([]);
  });
});

describe("shared repository configuration", { timeout: 30_000 }, () => {
  it("reports missing and malformed metadata at its actual path without disclosing secrets", async () => {
    const cwd = directory("missing-repositories");
    unwrap(await api(cwd).project.init({ name: "missing-repositories" }));
    const file = path.join(cwd, "project-docs", ".meta", "repositories.yaml"), before = treeHash(cwd);
    const missing = await api(cwd).project.getRepositories();
    rejection(missing, "REPOSITORIES_NOT_FOUND");
    if (missing.ok) throw new Error("Expected missing metadata");
    expect(missing.error).toContain(file); expect(treeHash(cwd)).toBe(before);
    const secret = "yaml-private-value";
    fs.writeFileSync(file, "host: [https://user:" + secret + "@example.invalid/repo\n");
    const failed = await api(cwd).project.getRepositories();
    rejection(failed, "REPOSITORIES_INVALID");
    if (failed.ok) throw new Error("Expected malformed metadata");
    expect(failed.error).toContain(file); expect(JSON.stringify(failed)).not.toContain(secret);
  });

  it("round-trips complete replacements without changing remotes or committing", async () => {
    const cwd = directory("repositories");
    unwrap(await api(cwd).project.init({ name: "repositories" }));
    const docs = path.join(cwd, "project-docs"), head = git(docs, "rev-parse", "HEAD");
    gitObservation.calls = [];
    const value = unwrap(await api(cwd).project.setRepositories({
      hostUrl: "git@example.com:team/host.git", docsUrl: "ssh://git@example.com/team/docs.git", hostBranch: "release/one", docsBranch: "specs/one",
    }));
    expect(value.repositories).toEqual({ schema_version: 1, host: { url: "git@example.com:team/host.git", branch: "release/one" },
      docs: { url: "ssh://git@example.com/team/docs.git", branch: "specs/one", path: "project-docs" } });
    expect(path.isAbsolute(value.path)).toBe(true); expect(unwrap(await api(cwd).project.getRepositories())).toEqual(value);
    expect(gitObservation.calls).toEqual([]);
    expect(git(docs, "rev-parse", "HEAD")).toBe(head); expect(git(docs, "remote")).toBe("");
    const replaced = unwrap(await api(cwd).project.setRepositories({ hostUrl: path.join(cwd, "host.git"), docsUrl: path.join(cwd, "docs.git") }));
    expect(replaced.repositories.host).toEqual({ url: path.join(cwd, "host.git") });
    expect(replaced.repositories.docs).toEqual({ url: path.join(cwd, "docs.git"), path: "project-docs" });
  });

  it("rejects unsafe URLs, branches and unknown fields without changing metadata", async () => {
    const cwd = directory("repositories-invalid");
    unwrap(await api(cwd).project.init({ name: "repositories-invalid" }));
    const core = api(cwd);
    unwrap(await core.project.setRepositories({ hostUrl: "https://example.invalid/h.git", docsUrl: "https://example.invalid/d.git" }));
    const file = path.join(cwd, "project-docs", ".meta", "repositories.yaml"), before = fs.readFileSync(file);
    for (const input of [
      { hostUrl: "https://user:secret@example.invalid/h.git", docsUrl: "https://example.invalid/d.git" },
      { hostUrl: "https://example.invalid/h.git?token=secret", docsUrl: "https://example.invalid/d.git" },
      { hostUrl: "../host.git", docsUrl: "https://example.invalid/d.git" },
      { hostUrl: "ext::sh -c bad", docsUrl: "https://example.invalid/d.git" },
      { hostUrl: "https://example.invalid/h.git", docsUrl: "https://example.invalid/d.git", hostBranch: "--upload-pack=bad" },
      { hostUrl: "https://example.invalid/h.git", docsUrl: "https://example.invalid/d.git", docsBranch: "@{-1}" },
      { hostUrl: "https://example.invalid/h.git", docsUrl: "https://example.invalid/d.git", surprise: true },
    ]) {
      rejection(await (core.project.setRepositories as (value: unknown) => Promise<ApiResult<object>>)(input),
        Object.hasOwn(input, "surprise") ? "USAGE_ERROR" : "REPOSITORIES_INVALID");
      expect(fs.readFileSync(file)).toEqual(before);
    }
  });

  it("rejects unknown metadata and linked configuration without touching the outside file", async () => {
    const cwd = directory("repositories-linked");
    unwrap(await api(cwd).project.init({ name: "repositories-linked" }));
    const file = path.join(cwd, "project-docs", ".meta", "repositories.yaml");
    fs.writeFileSync(file, "schema_version: 2\nhost: {}\ndocs: {}\nunknown: true\n"); rejection(await api(cwd).project.getRepositories(), "REPOSITORIES_INVALID");
    fs.rmSync(file);
    const outside = path.join(cwd, "outside.yaml"); fs.writeFileSync(outside, "do-not-touch\n");
    try { fs.symlinkSync(outside, file, "file"); }
    catch (error) {
      if (!["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      const meta = path.dirname(file), moved = path.join(cwd, "external-meta");
      fs.renameSync(meta, moved); fs.symlinkSync(moved, meta, "junction");
      rejection(await api(cwd).project.getRepositories(), "PROJECT_DOCS_MALFORMED");
      expect(fs.readFileSync(outside, "utf8")).toBe("do-not-touch\n");
      return;
    }
    rejection(await api(cwd).project.getRepositories(), "REPOSITORIES_INVALID"); expect(fs.readFileSync(outside, "utf8")).toBe("do-not-touch\n");
  });
});

describe("unit_clone_manager", { timeout: 120_000 }, () => {
  it("clones docs before host and restores empty skeleton directories without rewriting tracked remote content", async () => {
    const fixture = await makeFixture({ omitBranches: true }), cwd = directory("empty-skeleton 中文 space");
    const remotePaths = git(fixture.docsRemote, "ls-tree", "-r", "--name-only", "HEAD").split(/\r?\n/).filter(Boolean);
    expect(remotePaths.some((relative) => relative.startsWith("docs/") || relative.startsWith(".meta/versions/") || relative.endsWith(".gitkeep"))).toBe(false);
    const work = path.join(fixture.root, "docs work", "project-docs");
    const hashes = new Map(remotePaths.map((relative) => [relative, createHash("sha256").update(fs.readFileSync(path.join(work, relative))).digest("hex")]));
    gitObservation.calls = [];
    const result = await cloneProject(cwd, { docsUrl: fixture.docsRemote }), docs = path.join(cwd, "project-docs");
    expect(result).toMatchObject({ resumed: false, host: { commit: fixture.hostHead }, docs: { commit: fixture.docsHead } });
    const docsCall = gitObservation.calls.findIndex((call) => call.args[0] === "clone" && call.args.includes(fixture.docsRemote));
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
});

describe("docs-first clone", { timeout: 120_000 }, () => {
  it("clones two non-main default branches in place through the public API", async () => {
    const fixture = await makeFixture({ rootLabel: "unicode-中文", omitBranches: true }), cwd = directory("destination with space 中文");
    let credentialCalls = 0;
    const result = await withGitAuthentication({ onCredential: async () => { credentialCalls++; return null; } },
      async () => unwrap(await api(cwd).project.clone({ docsUrl: fixture.docsRemote })));
    expect(credentialCalls).toBe(0);
    expect(result.directory).toBe(cwd); expect(result.resumed).toBe(false); expect(result.warnings).toEqual([]);
    expect(result.host).toEqual({ path: cwd, url: fixture.hostRemote, branch: fixture.hostBranch, commit: fixture.hostHead });
    expect(result.docs).toEqual({ path: path.join(cwd, "project-docs"), url: fixture.docsRemote, branch: fixture.docsBranch, commit: fixture.docsHead });
    expect(path.isAbsolute(result.wrapper)).toBe(true); expect(fs.readFileSync(result.wrapper).length).toBeGreaterThan(0);
    for (const [root, url, branch] of [[cwd, fixture.hostRemote, fixture.hostBranch], [path.join(cwd, "project-docs"), fixture.docsRemote, fixture.docsBranch]] as const) {
      expect(git(root, "config", "--local", "--get", "remote.origin.url")).toBe(url);
      expect(git(root, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/" + branch);
      expect(git(root, "status", "--porcelain", "--untracked-files=all")).toBe("");
    }
    expect(git(path.join(cwd, "project-docs"), "tag", "--list", "docs-v1")).toBe("docs-v1");
    expect(fs.readFileSync(path.join(cwd, "project-docs", ".meta", "repositories.yaml"), "utf8")).toBe(fixture.repositories);
  });

  it("supports independent selected branches and a host override without rewriting shared association", async () => {
    const configured = await makeFixture({ hostBranch: "host-release", docsBranch: "docs-release" });
    const override = await makeFixture({ hostBranch: "override-host", docsBranch: "unused-docs" }), cwd = directory("override");
    const result = unwrap(await api(cwd).project.clone({
      docsUrl: configured.docsRemote, hostUrl: override.hostRemote, branch: override.hostBranch, docsBranch: configured.docsBranch,
    }));
    expect(result.host).toMatchObject({ url: override.hostRemote, branch: override.hostBranch, commit: override.hostHead });
    expect(result.docs).toMatchObject({ url: configured.docsRemote, branch: configured.docsBranch, commit: configured.docsHead });
    expect(git(cwd, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/" + override.hostBranch);
    expect(git(path.join(cwd, "project-docs"), "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/" + configured.docsBranch);
    expect(fs.readFileSync(path.join(cwd, "project-docs", ".meta", "repositories.yaml"), "utf8")).toBe(configured.repositories);
  });

  it("runs the real CLI and generated wrapper with one JSON stdout and progress on stderr", async () => {
    const fixture = await makeFixture(), cwd = directory("cli");
    const run = await runBin(cwd, ["clone", fixture.docsRemote]);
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
    const cwd = directory("bad-cli"), before = treeHash(cwd), docsUrl = path.join(os.homedir(), "unused.git");
    for (const args of [["clone"], ["clone", docsUrl, "extra-directory"], ["clone", docsUrl, "--unknown"], ["clone", docsUrl, "--branch", "--bad"]]) {
      const run = await runBin(cwd, args);
      expect(run.status).toBe(1); expect(JSON.parse(run.stdout)).toMatchObject({ ok: false, code: "USAGE_ERROR" }); expect(treeHash(cwd)).toBe(before);
    }
    for (const malformed of ["https:example.invalid/repo.git", "[repo](https://example.invalid/repo.git)", "https://user:PRIVATE_URL_SECRET@example.invalid/docs.git"]) {
      const failed = await api(cwd).project.clone({ docsUrl: malformed });
      rejection(failed, "REPOSITORIES_INVALID", "none"); expect(JSON.stringify(failed)).not.toContain("PRIVATE_URL_SECRET");
      const run = await runBin(cwd, ["clone", malformed]);
      expect(run.status).toBe(1); expect(JSON.parse(run.stdout)).toMatchObject({ ok: false, code: "REPOSITORIES_INVALID" });
      expect(run.stdout + run.stderr).not.toContain("PRIVATE_URL_SECRET"); expect(treeHash(cwd)).toBe(before);
    }
  });

  it("refuses nonempty destinations and host paths colliding with project-docs without overwriting", async () => {
    const fixture = await makeFixture(), nonempty = directory("nonempty");
    fs.writeFileSync(path.join(nonempty, "valuable.txt"), "keep\n");
    const before = treeHash(nonempty);
    rejection(await api(nonempty).project.clone({ docsUrl: fixture.docsRemote }), "CLONE_DIRECTORY_NOT_EMPTY", "none"); expect(treeHash(nonempty)).toBe(before);
    const collision = await makeFixture({ hostTree: { "Project-Docs/owned.txt": "collision\n" } }), target = directory("collision");
    rejection(await api(target).project.clone({ docsUrl: collision.docsRemote }), "CLONE_PATH_CONFLICT", "partial");
    expect(fs.existsSync(path.join(target, "project-docs", ".git"))).toBe(true);
    expect(fs.existsSync(path.join(target, "Project-Docs", "owned.txt"))).toBe(false);
  });

  it("preserves acquired docs through host failure and completes a later explicit call from actual repositories", async () => {
    const fixture = await makeFixture(), cwd = directory("explicit-retry"), missingHost = path.join(fixture.root, "temporarily-missing.git");
    const input = { docsUrl: fixture.docsRemote, hostUrl: missingHost };
    const first = await api(cwd).project.clone(input); rejection(first, "CLONE_GIT_FAILED", "partial");
    if (first.ok) throw new Error("Expected real host failure");
    expect(first.error).toContain("代码仓拉取失败"); expect(first.error).toContain(missingHost);
    const docs = path.join(cwd, "project-docs"), head = git(docs, "rev-parse", "HEAD");
    expect(head).toBe(fixture.docsHead); expect(fs.readFileSync(path.join(docs, ".meta", "repositories.yaml"), "utf8")).toBe(fixture.repositories);
    fs.renameSync(fixture.hostRemote, missingHost);
    const result = unwrap(await api(cwd).project.clone(input));
    expect(result).toMatchObject({ resumed: true, host: { url: missingHost, commit: fixture.hostHead }, docs: { commit: head } });
    expect(fs.readFileSync(path.join(docs, ".meta", "repositories.yaml"), "utf8")).toBe(fixture.repositories);
  });

  it("keeps completed repeats and later user changes, HEADs, origins and wrapper bytes unchanged", async () => {
    const fixture = await makeFixture(), cwd = directory("repeat"), input = { docsUrl: fixture.docsRemote };
    const first = unwrap(await api(cwd).project.clone(input)), docs = path.join(cwd, "project-docs");
    const wrapper = fs.readFileSync(first.wrapper), pristine = treeHash(cwd);
    expect(unwrap(await api(cwd).project.clone(input)).resumed).toBe(true); expect(treeHash(cwd)).toBe(pristine);
    fs.appendFileSync(path.join(cwd, "README.md"), "my tracked edit\n");
    fs.writeFileSync(path.join(cwd, "local-change.txt"), "mine\n"); fs.writeFileSync(path.join(docs, "local-note.txt"), "my docs note\n");
    const dirty = treeHash(cwd), repeated = unwrap(await api(cwd).project.clone(input));
    expect(repeated).toMatchObject({ resumed: true, host: { commit: first.host.commit }, docs: { commit: first.docs.commit } });
    expect(treeHash(cwd)).toBe(dirty); expect(fs.readFileSync(first.wrapper)).toEqual(wrapper);
    expect(git(cwd, "config", "--local", "--get", "remote.origin.url")).toBe(first.host.url);
    expect(git(docs, "config", "--local", "--get", "remote.origin.url")).toBe(first.docs.url);
  });

  it("rejects mismatched actual origins without changing completed local content", async () => {
    const fixture = await makeFixture(), cwd = directory("repository-mismatch"), input = { docsUrl: fixture.docsRemote };
    unwrap(await api(cwd).project.clone(input));
    git(cwd, "remote", "set-url", "origin", path.join(fixture.root, "other-origin.git"));
    const changed = treeHash(cwd);
    rejection(await api(cwd).project.clone(input), "CLONE_REPOSITORY_MISMATCH"); expect(treeHash(cwd)).toBe(changed);
    expect(git(path.join(cwd, "project-docs"), "rev-parse", "HEAD")).toBe(fixture.docsHead);
  });

  it("reports a real docs transport failure at its actual URL and directory before host initialization", async () => {
    const cwd = directory("missing-docs"), missing = path.join(cwd, "missing-source.git");
    const failed = await api(cwd).project.clone({ docsUrl: missing }); rejection(failed, "CLONE_GIT_FAILED", "partial");
    if (failed.ok) throw new Error("Expected real docs failure");
    expect(failed.error).toContain("文档仓克隆失败"); expect(failed.error).toContain(missing); expect(failed.error).toContain(path.join(cwd, "project-docs"));
    expect(failed.error).not.toContain("<repository-url>"); expect(failed.error).not.toContain("clone clone");
    expect(fs.existsSync(path.join(cwd, ".git"))).toBe(false); expect(fs.readdirSync(path.join(cwd, "project-docs"))).toEqual([]);
  });

  it("rejects missing docs branches before writing and retries a host branch after it becomes available", async () => {
    const fixture = await makeFixture(), docsMissing = directory("missing-docs-branch"), before = treeHash(docsMissing);
    rejection(await api(docsMissing).project.clone({ docsUrl: fixture.docsRemote, docsBranch: "absent-docs" }), "CLONE_BRANCH_NOT_FOUND");
    expect(treeHash(docsMissing)).toBe(before);
    const hostMissing = directory("missing-host-branch"), input = { docsUrl: fixture.docsRemote, branch: "future-branch" };
    rejection(await api(hostMissing).project.clone(input), "CLONE_BRANCH_NOT_FOUND", "partial");
    const docs = path.join(hostMissing, "project-docs"), head = git(docs, "rev-parse", "HEAD");
    git(fixture.hostRemote, "update-ref", "refs/heads/future-branch", fixture.hostHead);
    const result = unwrap(await api(hostMissing).project.clone(input));
    expect(result).toMatchObject({ resumed: true, host: { branch: "future-branch", commit: fixture.hostHead }, docs: { commit: head } });
    expect(git(hostMissing, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/future-branch");
  });

  it("keeps user files intact when the host is still unborn after a failed fetch", async () => {
    const fixture = await makeFixture(), cwd = directory("partial-user-content");
    const input = { docsUrl: fixture.docsRemote, hostUrl: path.join(fixture.root, "unavailable.git") };
    rejection(await api(cwd).project.clone(input), "CLONE_GIT_FAILED", "partial");
    fs.writeFileSync(path.join(cwd, "valuable.txt"), "keep unchanged\n");
    const before = treeHash(cwd);
    rejection(await api(cwd).project.clone(input), "CLONE_DIRECTORY_NOT_EMPTY"); expect(treeHash(cwd)).toBe(before);
    expect(fs.readFileSync(path.join(cwd, "valuable.txt"), "utf8")).toBe("keep unchanged\n");
  });

  it("rejects corrupt shared metadata before any host initialization", async () => {
    const fixture = await makeFixture(), work = path.join(fixture.root, "corrupt-docs");
    git(fixture.root, "clone", fixture.docsRemote, work);
    fs.writeFileSync(path.join(work, ".meta", "repositories.yaml"), "schema_version: nope\n");
    git(work, "add", ".meta/repositories.yaml"); git(work, "commit", "-m", "corrupt metadata");
    const cwd = directory("invalid-metadata"), failed = await api(cwd).project.clone({ docsUrl: work });
    rejection(failed, "REPOSITORIES_INVALID", "partial");
    if (failed.ok) throw new Error("Expected invalid repository metadata");
    expect(failed.error).toContain(path.join(cwd, "project-docs", ".meta", "repositories.yaml"));
    expect(fs.existsSync(path.join(cwd, ".git"))).toBe(false); expect(fs.existsSync(path.join(cwd, "project-docs", ".git"))).toBe(true);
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
      const cwd = directory(kind), failed = await api(cwd).project.clone({ docsUrl: work });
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
    rejection(await api(directory("invalid-graph")).project.clone({ docsUrl: work }), "SOURCE_INVALID", "partial");
    const parent = directory("linked-parent"), outside = directory("outside"), link = path.join(parent, "linked");
    fs.writeFileSync(path.join(outside, "valuable.txt"), "outside unchanged\n");
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    const before = treeHash(outside);
    expect(await failedClone(link, { docsUrl: fixture.docsRemote })).toMatchObject({ code: "CLONE_PATH_CONFLICT" }); expect(treeHash(outside)).toBe(before);
    const target = directory("linked-docs");
    fs.symlinkSync(outside, path.join(target, "project-docs"), process.platform === "win32" ? "junction" : "dir");
    rejection(await api(target).project.clone({ docsUrl: fixture.docsRemote }), "CLONE_PATH_CONFLICT"); expect(treeHash(outside)).toBe(before);
  });

  it("preserves raw configured URLs while insteadOf chooses the actual offline transports", async () => {
    const fixture = await makeFixture(), cwd = directory("url-mapping"), config = path.join(fixture.root, "isolated-git-config"), trace = path.join(fixture.root, "git-trace.jsonl");
    const docsAlias = "https://offline.invalid/docs.git", hostAlias = "https://offline.invalid/host.git";
    const docsParent = path.join(fixture.root, "docs work"), docsWork = path.join(docsParent, "project-docs");
    unwrap(await api(docsParent).project.setRepositories({ hostUrl: hostAlias, docsUrl: docsAlias, hostBranch: fixture.hostBranch, docsBranch: fixture.docsBranch }));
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

const POPULATED_CLONE_VERSION = "v1.0";
const POPULATED_CLONE_RUNS = ["module_clone_populated", "quality_clone_populated", "unit_clone_populated"];

const CLONE_HTTP_BACKEND_SCRIPT = String.raw`
const fs=await import('node:fs'),http=await import('node:http'),{spawnSync}=await import('node:child_process'),path=await import('node:path');
const cfg=JSON.parse(process.argv[1]);
const server=http.createServer((req,res)=>{
 const parts=[];req.on('data',chunk=>parts.push(Buffer.from(chunk)));req.on('end',()=>{
 const url=new URL(req.url,'http://fixture.invalid'),body=Buffer.concat(parts),authorization=req.headers.authorization??'';
 const authenticated=authorization==='Basic '+Buffer.from(cfg.user+':'+cfg.password).toString('base64');
 const record={method:req.method,path:url.pathname,authenticated};fs.appendFileSync(cfg.requests,JSON.stringify(record)+'\n');
 if(!authenticated||req.method==='POST'&&!fs.existsSync(cfg.allow)){
   res.writeHead(401,{'WWW-Authenticate':'Basic realm="actual-clone-fixture"','Content-Type':'text/plain'});res.end('authentication required');return;
 }
 const result=spawnSync('git',['http-backend'],{encoding:null,windowsHide:true,input:body,env:{...process.env,GIT_PROJECT_ROOT:cfg.root,GIT_HTTP_EXPORT_ALL:'1',PATH_INFO:decodeURIComponent(url.pathname),QUERY_STRING:url.search.slice(1),REQUEST_METHOD:req.method,CONTENT_TYPE:req.headers['content-type']??'',CONTENT_LENGTH:String(body.length),REMOTE_USER:cfg.user}});
 if(result.error||result.status!==0){res.writeHead(500);res.end('fixture backend failure');return;}
 const output=Buffer.from(result.stdout),boundary=output.indexOf('\r\n\r\n'),fallback=output.indexOf('\n\n'),index=boundary>=0?boundary:fallback,separator=boundary>=0?4:2;
 if(index<0){res.writeHead(500);res.end('fixture missing headers');return;}
 const headers={},lines=output.subarray(0,index).toString('utf8').split(/\r?\n/);let status=200;
 for(const line of lines){const colon=line.indexOf(':');if(colon<0)continue;const key=line.slice(0,colon),value=line.slice(colon+1).trim();if(key.toLowerCase()==='status')status=Number(value.split(' ')[0]);else headers[key]=value;}
 res.writeHead(status,headers);res.end(output.subarray(index+separator));
 });
});server.listen(0,'127.0.0.1',()=>fs.writeFileSync(cfg.ready,JSON.stringify({port:server.address().port})));
const timer=setInterval(()=>{if(!fs.existsSync(cfg.ready)||fs.existsSync(cfg.stop)){clearInterval(timer);server.close(()=>process.exit(0));}},25);
`;

/** Publish the /1 fixture through the public lifecycle with real receipts and TEST results. */
async function makePopulatedCloneFixture(): Promise<Fixture> {
  const fixture = await makeFixture({ historicalGraph: true });
  const work = path.join(fixture.root, "docs work"), docs = path.join(work, "project-docs"), core = api(work);
  git(work, "init", "-b", fixture.hostBranch); fs.writeFileSync(path.join(work, ".gitignore"), "/project-docs/\n");
  fs.writeFileSync(path.join(work, "README.md"), "real populated clone host\n"); git(work, "add", ".gitignore", "README.md"); git(work, "commit", "-m", "real populated host start");
  const version = POPULATED_CLONE_VERSION, request = "生成可复用文件和真实单元/模块验收，使完整规格可由克隆接手。";
  const prd = "[PRD]-clone_populated", fsd = "[FSD]-clone_populated", tdd = "[TDD]-clone_populated", tests = "[TDD]-clone_populated_tests";
  const target = "src/clone-populated.mjs", testTarget = "tests/clone-populated.test.mjs", fence = "```";
  const file = (id: string) => `${id.startsWith("[PRD]") ? "prd" : id.startsWith("[FSD]") ? "fsd" : "tdd"}/${id}.md`;
  const graph = (): GraphChanges => ({ nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } });
  const chunk = (id: string, title: string, text: string, exported?: string) => `<!-- @id:${id} -->\n## ${title}\n${text}\n${exported === undefined ? "" : `### 对外接口\n${exported}\n`}`;
  const node = (id: string, layer: NodeInput["layer"], parent: string | null, role: NodeInput["role"]): NodeInput => ({ id, file: file(id.split(":")[0]!), layer, containing_chunk: parent, role });
  const coverage = (id: string, run: string): TestBinding => ({ test_chunk: `${id}:TEST`, kind: "unit", subjects: [id], test_tdd_roots: [tests], child_tests: [], unit_targets: [], runs: [{ id: run, test_tdd_root: tests, scenario_chunk: null }] });
  const moduleCoverage = (units: string[]): TestBinding => ({ test_chunk: `${fsd}:TEST`, kind: "module", subjects: [`${fsd}:engine`], test_tdd_roots: [tests], child_tests: [], unit_targets: units,
    runs: [{ id: "module_clone_populated", test_tdd_root: tests, scenario_chunk: `${tests}:TEST` }] });
  async function apply(layer: "prd" | "fsd" | "tdd", id: string, parent: string | undefined, contents: Array<{ id: string; content: string }>, changes: GraphChanges) {
    const intent = { id, ...(parent === undefined ? {} : { parent }) };
    const context = unwrap(await (layer === "prd" ? core.prd.create({ id, evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: request } }) :
      core[layer].create({ ...intent, evolution: { protocol: "spec-evolution/1", kind: "analyze" } })));
    if (context.mode !== "discussion-context" || context.evolution === undefined) throw new Error("Real populated source did not yield full evolution context");
    const decisions: Decision[] = [];
    let after: string | null = null;
    for (const item of contents) { decisions.push({ id: item.id, action: "add", reason: "新增实际需求/模块/制品", content: item.content, placement: { file: file(id), after_chunk: after } }); after = item.id; }
    const evolution = { protocol: "spec-evolution/1" as const, kind: "apply" as const, decisions, graph: changes };
    const result = unwrap(await (layer === "prd" ? core.prd.create({ id, contextToken: context.context_token, evolution: { ...evolution, userRequest: request } }) :
      core[layer].create({ ...intent, contextToken: context.context_token, evolution })));
    expect(result.mode).toBe("written");
  }
  unwrap(await core.version.create({ version }));
  let changes = graph(); changes.nodes.set = [node(prd, "prd", null, "root"), node(`${prd}:generate`, "prd", prd, "responsibility")];
  await apply("prd", prd, undefined, [{ id: prd, content: chunk(prd, "克隆产品规划", "保持一份需求、模块和逐文件交付。") },
    { id: `${prd}:generate`, content: chunk(`${prd}:generate`, "完整实际交付", "**用户故事:** 作为开发者，我希望克隆完整可验证规格，以便继续同一工程。\n#### 验收标准\n1. WHEN 交付有效 THEN 系统 SHALL 保留规格、制品和真实验收。") }], changes); unwrap(await core.prd.confirm());
  changes = graph(); changes.nodes.set = [node(fsd, "fsd", null, "root"), node(`${fsd}:engine`, "fsd", fsd, "responsibility"), node(`${fsd}:TEST`, "fsd", fsd, "test")];
  changes.add = [{ src: prd, dst: fsd, rel: "derives" }, { src: `${prd}:generate`, dst: `${fsd}:engine`, rel: "derives" }];
  await apply("fsd", fsd, prd, [{ id: fsd, content: chunk(fsd, "可克隆模块", "完整模块与独立验收。", "") },
    { id: `${fsd}:engine`, content: chunk(`${fsd}:engine`, "字符串接口", "name必填字符串，无默认；成功返回精确问候。非字符串抛USAGE_ERROR，closed边界抛PHASE_NOT_OPEN。", "export function greet(name: string): string;") },
    { id: `${fsd}:TEST`, content: chunk(`${fsd}:TEST`, "模块独立TEST", "独立组合场景按顺序断言有效输入、普通类型错误、阶段边界和再次提交有效输入的结果。", "") }], changes);
  const review = unwrap(await core.fsd.confirm({ reviewContext: true }));
  const examples = new Map<string, { input: string | number; result: unknown }>([
    ["success", { input: "Ada", result: "Hello, Ada!" }],
    ["invalid_input", { input: 42, result: { code: "USAGE_ERROR" } }],
    ["state_boundary", { input: "closed", result: { code: "PHASE_NOT_OPEN" } }],
    ["compatibility", { input: "中文", result: "Hello, 中文!" }],
  ]);
  unwrap(await core.fsd.confirm({ review: { protocol: "interface-review/1", mutationId: "clone-populated-review", requestFingerprint: review.request_fingerprint,
    reviewer: { kind: "model", identity: "clone-populated-consumer" }, items: review.targets.map((target) => {
      const source = review.sources.find((item) => item.chunk_id === target.target_chunk); if (source === undefined) throw new Error("Missing complete actual interface source");
      const line = source.content.split("\n").findIndex((text) => text.includes("export function")) + 1; expect(line).toBeGreaterThan(0);
      const anchor = { sourceId: source.source_id, startLine: line, endLine: line };
      return { targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint, checks: target.criteria.map((criterion) => ({ criterion, verdict: "supported" as const,
        rationale: "规格声明了字符串输入、精确结果、输入错误以及阶段边界。", anchors: [anchor] })),
        scenarios: target.required_scenario_kinds.map((kind, index) => {
          const example = examples.get(kind);
          if (example === undefined) throw new Error("The populated clone fixture has no declared example for " + kind);
          return { id: `${kind}_${index}`, kind, api: "greet", inputJson: JSON.stringify(example.input),
            expectedResultJson: JSON.stringify(example.result), continuation: "下一次调用按自己的输入产生结果。", basis: [anchor] };
        }) };
    }) } }));
  changes = graph(); changes.nodes.set = [node(tests, "tdd", null, "root"), node(`${tests}:TEST`, "tdd", tests, "test")]; changes.add = [{ src: `${fsd}:TEST`, dst: tests, rel: "details" }];
  changes.artifacts.set = [{ tdd_root: tests, target_file: testTarget }]; changes.tests.set = [moduleCoverage([]), coverage(tests, "quality_clone_populated")];
  await apply("tdd", tests, `${fsd}:TEST`, [{ id: tests, content: chunk(tests, "实际测试文件", `${fence}yaml\ntarget_file: ${testTarget}\n${fence}\n使用Node test导入真实greet并逐项断言。`) },
    { id: `${tests}:TEST`, content: chunk(`${tests}:TEST`, "测试制品质量", "1. 每个受管运行用Node test执行自身场景，禁only/skip/todo。\n2. 独立质量场景验证缺失值与Unicode值。\n3. 独立模块场景验证有效调用、普通错误、阶段错误与下一次有效调用。\n4. 任一断言失败必须非零退出。") }], changes);
  changes = graph(); changes.nodes.set = [node(tdd, "tdd", null, "root"), node(`${tdd}:TEST`, "tdd", tdd, "test")]; changes.add = [{ src: `${fsd}:engine`, dst: tdd, rel: "details" }];
  changes.artifacts.set = [{ tdd_root: tdd, target_file: target }]; changes.tests.set = [coverage(tdd, "unit_clone_populated"), moduleCoverage([`${tdd}:TEST`])];
  await apply("tdd", tdd, `${fsd}:engine`, [{ id: tdd, content: chunk(tdd, "单文件完整实现", `${fence}yaml\ntarget_file: ${target}\n${fence}\n导出greet并严格实现已声明所有边界。`) },
    { id: `${tdd}:TEST`, content: chunk(`${tdd}:TEST`, "文件单元TEST", "1. 实际调用greet(Ada)断言精确问候。\n2. greet(42)抛USAGE_ERROR。\n3. greet(closed)抛PHASE_NOT_OPEN。") }], changes);
  await apply("tdd", tests, `${fsd}:TEST`, [], graph()); unwrap(await core.tdd.confirm());
  for (const id of [tdd, tests]) {
    const delivery = unwrap(await core.delivery.prepare({ version, tddRootId: id }));
    const code = id === tdd ? `export function greet(name) {
  if (typeof name !== "string") throw Object.assign(new Error("name"), { code: "USAGE_ERROR" });
  if (name === "closed") throw Object.assign(new Error("closed"), { code: "PHASE_NOT_OPEN" });
  return "Hello, " + name + "!";
}
` : `import test from "node:test";
import assert from "node:assert/strict";
import { greet } from "../src/clone-populated.mjs";

const scenarios = {
  unit_clone_populated() {
    assert.equal(greet("Ada"), "Hello, Ada!");
    assert.throws(() => greet(42), { code: "USAGE_ERROR" });
    assert.throws(() => greet("closed"), { code: "PHASE_NOT_OPEN" });
  },
  quality_clone_populated() {
    assert.throws(() => greet(), { code: "USAGE_ERROR" });
    assert.equal(greet("中文"), "Hello, 中文!");
  },
  module_clone_populated() {
    assert.equal(greet("First"), "Hello, First!");
    assert.throws(() => greet(null), { code: "USAGE_ERROR" });
    assert.throws(() => greet("closed"), { code: "PHASE_NOT_OPEN" });
    assert.equal(greet("Next"), "Hello, Next!");
  },
};
const runId = process.argv[2];
assert.ok(Object.hasOwn(scenarios, runId), "Unknown populated clone TEST run: " + runId);
test(runId, scenarios[runId]);
`;
    const targetFile = path.resolve(work, delivery.target_file); fs.mkdirSync(path.dirname(targetFile), { recursive: true }); fs.writeFileSync(targetFile, code);
    expect(unwrap(await core.generation.registerReceipt({ generationToken: delivery.generation_token })).artifact_sha256).toBe(createHash("sha256").update(code).digest("hex"));
  }
  expect(unwrap(await core.generation.verifyReceipts({ version })).findings).toEqual([]);
  const inspected = unwrap(await core.version.inspect({ version }));
  if (inspected.acceptance === undefined) throw new Error("Actual populated source has no required acceptance plan");
  const runs = inspected.acceptance.required_runs.map((run) => ({ id: run.id, testChunkId: run.test_chunk,
    command: `"${process.execPath}" "${testTarget}" ${run.id}`, timeoutMs: 20_000, after: [] as string[] }));
  expect(runs.map((run) => run.id).sort()).toEqual(POPULATED_CLONE_RUNS);
  unwrap(await core.acceptance.set({ command: "node --test", plan: { protocol: "spec-evolution/1", version, runs } }));
  const accepted = unwrap(await core.acceptance.run()); expect(accepted).toMatchObject({ ran: true, passed: true, layered: { complete: true } });
  expect(unwrap(await core.version.confirm({ version })).passed).toBe(true); unwrap(await core.version.merge({ version }));
  const baseline = cloneOwnerData(await readMutationSnapshot({ project: cloneContext(work), version: { kind: "baseline" } }), "actual populated baseline");
  expect(baseline.semantic.profile).toBe("spec-evolution/1"); expect(baseline.semantic.chunks.length).toBeGreaterThan(0);
  const hostHead = git(work, "rev-parse", "HEAD"), docsHead = git(docs, "rev-parse", "HEAD");
  // Preserve shared raw remote values: the fresh advertised populated remotes
  // replace only fixture-owned originals before the destination is cloned.
  fs.renameSync(fixture.hostRemote, `${fixture.hostRemote}.empty-source`); fs.renameSync(fixture.docsRemote, `${fixture.docsRemote}.empty-source`);
  git(fixture.root, "clone", "--bare", work, fixture.hostRemote); git(fixture.root, "clone", "--bare", docs, fixture.docsRemote);
  return { ...fixture, hostHead, docsHead, repositories: fs.readFileSync(path.join(docs, ".meta/repositories.yaml"), "utf8") };
}

async function cloneHttpBackend(fixture: Fixture) {
  const control = directory("http-control"), ready = path.join(control, "ready.json"), requests = path.join(control, "requests.jsonl");
  const allow = path.join(control, "allow-post"), stop = path.join(control, "stop");
  const username = "clone-test-user", password = "CLONE_PRIVATE_PASSWORD_SENTINEL";
  const child = spawn(process.execPath, ["--input-type=module", "--eval", CLONE_HTTP_BACKEND_SCRIPT,
    JSON.stringify({ root: fixture.root, ready, requests, allow, stop, user: username, password })],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } });
  let stderr = ""; child.stderr.setEncoding("utf8"); child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(ready) && child.exitCode === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  if (!fs.existsSync(ready)) { child.kill(); throw new Error("Actual HTTP fixture did not start: " + stderr); }
  const port = (JSON.parse(fs.readFileSync(ready, "utf8")) as { port: number }).port;
  const transportUrl = "http://127.0.0.1:" + port + "/" + encodeURIComponent(path.basename(fixture.hostRemote));
  const url = "https://clone-auth.invalid/" + encodeURIComponent(path.basename(fixture.hostRemote));
  git(os.homedir(), "config", "--file", process.env.GIT_CONFIG_GLOBAL!, "url." + transportUrl + ".insteadOf", url);
  expect(validateRepositoryUrl(url)).toBe(url);
  return { url, transportUrl, password, allow, requests, credential: { username, password, storage: "store" as const },
    async close() {
      fs.writeFileSync(stop, "stop exact fixture server\n");
      const deadline = Date.now() + 5_000;
      while (child.exitCode === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      if (child.exitCode === null) child.kill();
    } };
}

describe("module_clone_clone_tests | actual non-interactive authentication", () => {
  it("prepares credentials without a helper, preserves docs on rejection and succeeds on a later explicit call", { timeout: 240_000 }, async () => {
    const fixture = await makeFixture(), server = await cloneHttpBackend(fixture), cwd = directory("http-auth");
    const input = { docsUrl: fixture.docsRemote, hostUrl: server.url }, requests: GitCredentialRequest[] = [];
    try {
      const failed = await withGitAuthentication({ onCredential: async (request) => { requests.push(request); return server.credential; } },
        () => failedClone(cwd, input));
      expect(failed).toMatchObject({ code: "GIT_AUTH_REJECTED", details: { effect: "partial" } });
      expect(failed.message).toContain(server.url); expect(failed.message).toContain("代码仓拉取失败"); expect(failed.message).toContain(cwd);
      expect(requests.length).toBeGreaterThan(0); expect(requests[0]?.canStore).toBe(false);
      const docs = path.join(cwd, "project-docs"), docsHead = git(docs, "rev-parse", "HEAD");
      expect(docsHead).toBe(fixture.docsHead);
      const traffic = fs.readFileSync(server.requests, "utf8").trim().split("\n")
        .map((line) => JSON.parse(line) as { method: string; authenticated: boolean });
      expect(traffic.some((request) => request.method === "GET" && !request.authenticated)).toBe(true);
      expect(traffic.some((request) => request.method === "GET" && request.authenticated)).toBe(true);
      expect(traffic.some((request) => request.method === "POST")).toBe(true);
      expect(failed.message).not.toContain(server.password); expect(JSON.stringify(failed)).not.toContain(server.password);
      fs.writeFileSync(server.allow, "allow exact authenticated transport\n");
      const result = await withGitAuthentication({ onCredential: async (request) => { requests.push(request); return server.credential; } },
        () => cloneProject(cwd, input));
      expect(result).toMatchObject({ resumed: true, host: { url: server.url, commit: fixture.hostHead }, docs: { commit: docsHead } });
      expect(git(cwd, "config", "--local", "--get", "remote.origin.url")).toBe(server.url);
      expect(git(cwd, "remote", "get-url", "origin")).toBe(server.transportUrl);
      expect(fs.readFileSync(path.join(docs, ".meta", "repositories.yaml"), "utf8")).toBe(fixture.repositories);
      expect(fs.readFileSync(path.join(cwd, ".git", "config"), "utf8")).not.toContain(server.password);
      expect(JSON.stringify(requests)).not.toContain(server.password);
    } finally { if (!timedOut) await server.close(); }
  });
});

describe("module_clone_clone_tests | populated full baseline", () => {
  it("clones a merged populated profile and reads its saved TEST results without console logs", { timeout: 510_000 }, async () => {
    const fixture = await makePopulatedCloneFixture(), cwd = directory("populated 中文 space"), input = { docsUrl: fixture.docsRemote };
    const expected = git(fixture.docsRemote, "ls-tree", "-r", "HEAD").split(/\r?\n/u).filter(Boolean);
    const result = await cloneProject(cwd, input), docs = path.join(cwd, "project-docs");
    expect(result).toMatchObject({ resumed: false, host: { commit: fixture.hostHead, branch: fixture.hostBranch },
      docs: { commit: fixture.docsHead, branch: fixture.docsBranch } });
    const snapshot = cloneOwnerData(await readMutationSnapshot({ project: cloneContext(cwd), version: { kind: "baseline" } }), "cloned populated baseline");
    expect(snapshot.semantic.profile).toBe("spec-evolution/1"); expect(snapshot.semantic.chunks.length).toBeGreaterThan(0);
    expect(snapshot.semantic.graphSchema).toBeUndefined();
    expect(snapshot.semantic.edges).toContainEqual({ src: "[PRD]-clone_populated:generate", dst: "[FSD]-clone_populated:engine", rel: "derives" });
    expect(git(docs, "ls-tree", "-r", "HEAD").split(/\r?\n/u).filter(Boolean)).toEqual(expected);
    expect(fs.readFileSync(path.join(docs, ".meta", "repositories.yaml"), "utf8")).toBe(fixture.repositories);
    expect(git(cwd, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/" + fixture.hostBranch);
    expect(git(docs, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/" + fixture.docsBranch);
    const tag = "refs/tags/" + POPULATED_CLONE_VERSION;
    expect(git(docs, "rev-parse", tag)).toBe(git(fixture.docsRemote, "rev-parse", tag));
    expect(git(cwd, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(git(docs, "status", "--porcelain", "--untracked-files=all")).toBe("");
    const wrapper = fs.readFileSync(result.wrapper), before = treeHash(cwd);
    expect(wrapper.length).toBeGreaterThan(0); expect((await cloneProject(cwd, input)).resumed).toBe(true);
    expect(treeHash(cwd)).toBe(before); expect(fs.readFileSync(result.wrapper)).toEqual(wrapper);

    const historical = unwrap(await api(cwd).version.inspect({ version: POPULATED_CLONE_VERSION }));
    expect(historical).toMatchObject({ phase: "merged", bindings: { docs_ref: POPULATED_CLONE_VERSION, code_result: fixture.hostHead },
      acceptance: { version: POPULATED_CLONE_VERSION, complete: true, uncovered_runs: [] } });
    expect(historical.acceptance?.evidence.map(({ run_id, status, exit_code }) => ({ run_id, status, exit_code }))
      .sort((left, right) => left.run_id.localeCompare(right.run_id))).toEqual(
      POPULATED_CLONE_RUNS.map((run_id) => ({ run_id, status: "passed", exit_code: 0 })));
    expect(fs.existsSync(path.join(docs, ".meta", "acceptance", POPULATED_CLONE_VERSION, "logs"))).toBe(false);
    expect(treeHash(cwd)).toBe(before);
  });
});

