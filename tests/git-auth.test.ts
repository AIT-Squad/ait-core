import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createCoreApi } from "../src/index.js";
import {
  executeAuthenticatedGit,
  inspectRepository,
  resolveRemoteContext,
  withGitAuthentication,
} from "../src/git/credentials.js";
import { executeGit, runGit, runGitSync } from "../src/git/runner.js";
import type { GitCredentialRequest, GitResult } from "../src/git/types.js";

const secrets = {
  alice: ["dummy", "alice", "token", "v018"].join("-"),
  bob: ["dummy", "bob", "token", "v018"].join("-"),
  replacement: ["dummy", "replacement", "token", "v018"].join("-"),
} as const;

interface Fixture {
  root: string;
  client: string;
  baseUrl: string;
  config: string;
  store: string;
  server: ChildProcess;
}

let fixture: Fixture;
const externalAuthHomes = new Set<string>();
let retainFullAuthFixture = false;
let fullAuthTimedOut = false;
let fullAuthEvidence: { directory: string; file: string; startedAt: number; home?: string; source?: string; cwd?: string } | null = null;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function recordFullAuthStage(stage: string, detail: Record<string, unknown> = {}): void {
  if (fullAuthEvidence === null) return;
  let encoded = JSON.stringify({ at: new Date().toISOString(), elapsedMs: performance.now() - fullAuthEvidence.startedAt,
    stage, home: fullAuthEvidence.home ?? null, source: fullAuthEvidence.source ?? null, cwd: fullAuthEvidence.cwd ?? null, ...detail });
  for (const secret of Object.values(secrets)) encoded = encoded.replaceAll(secret, "<fixture-secret>");
  appendFileSync(fullAuthEvidence.file, encoded + "\n");
}

interface FixtureProcessOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  pipeStdin?: boolean;
  timeout?: number;
}

function captureProcess(
  executable: string,
  args: string[],
  { cwd, env, input, pipeStdin = input !== undefined, timeout }: FixtureProcessOptions,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  // Keep the Vitest event loop available while Git, its helpers, and Node run.
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: [pipeStdin ? "pipe" : "ignore", "pipe", "pipe"],
      timeout,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin?.end(input);
  });
}

async function runFixtureNode<T>(program: string, options: FixtureProcessOptions & { input: string }): Promise<T> {
  const readInput = `
    process.stdin.setEncoding("utf8");
    let text = "";
    for await (const chunk of process.stdin) text += chunk;
    const fixtureInput = JSON.parse(text);
  `;
  const { status, stdout, stderr } = await captureProcess(
    process.execPath, ["--input-type=module", "--eval", readInput + program], options,
  );
  if (status !== 0) throw new Error(`Fixture Node process exited with ${status}: ${stderr}`);
  return JSON.parse(stdout) as T;
}

interface CoreGitFunctions {
  inspectRepository: typeof inspectRepository;
  resolveRemoteContext: typeof resolveRemoteContext;
  executeGit: typeof executeGit;
}

function readCoreGitFacts<Method extends keyof CoreGitFunctions, Name extends string>(
  method: Method,
  inputs: Record<Name, Parameters<CoreGitFunctions[Method]>[0]>,
  gitEnv: NodeJS.ProcessEnv,
): Promise<Record<Name, Awaited<ReturnType<CoreGitFunctions[Method]>>>> {
  const module = method === "executeGit" ? "runner.js" : "credentials.js";
  return runFixtureNode(`
    const { entry, method, inputs } = fixtureInput;
    const git = await import(entry);
    const results = {};
    for (const [name, input] of Object.entries(inputs)) {
      results[name] = await git[method](input);
    }
    process.stdout.write(JSON.stringify(results));
  `, {
    cwd: process.cwd(),
    env: gitEnv,
    input: JSON.stringify({ entry: pathToFileURL(join(repositoryRoot, "dist", "src", "git", module)).href, method, inputs }),
  });
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  const { status, stdout, stderr } = await captureProcess("git", args, { cwd, env });
  if (status !== 0) throw new Error(`Fixture git ${args[0]} exited with ${status}: ${stderr}`);
  return stdout;
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") return reject(new Error("no TCP port"));
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

async function waitForServer(baseUrl: string, child: ChildProcess): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`smart HTTP fixture exited: ${child.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch { /* server is still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("smart HTTP fixture did not start");
}

function writeServer(path: string): void {
  writeFileSync(path, String.raw`
const { createServer } = require("node:http");
const { spawn } = require("node:child_process");
const { Buffer } = require("node:buffer");
const root = process.argv[2];
const port = Number(process.argv[3]);
const accounts = new Map([
  ["alice", process.env.AIT_FIXTURE_ALICE],
  ["bob", process.env.AIT_FIXTURE_BOB],
  ["replacement", process.env.AIT_FIXTURE_REPLACEMENT],
]);
function challenge(res, status) {
  res.writeHead(status, { "WWW-Authenticate": 'Basic realm="ait-test"', "Content-Type": "text/plain" });
  res.end(status === 401 ? "authentication required" : status === 403 ? "permission denied" : "repository not found");
}
createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
  const path = new URL(req.url, "http://fixture.invalid").pathname;
  if (path.startsWith("/missing.git")) { challenge(res, 404); return; }
  const auth = req.headers.authorization || "";
  const decoded = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString("utf8") : "";
  const split = decoded.indexOf(":");
  const user = split < 0 ? "" : decoded.slice(0, split);
  const pass = split < 0 ? "" : decoded.slice(split + 1);
  if (!path.startsWith("/public.git")) {
    if (!accounts.has(user) || accounts.get(user) !== pass) { challenge(res, 401); return; }
    if (path.startsWith("/denied.git") || (path.startsWith("/beta.git") && user !== "bob")) { challenge(res, 403); return; }
  }
  const child = spawn("git", ["http-backend"], {
    env: { ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: path, QUERY_STRING: new URL(req.url, "http://fixture.invalid").search.slice(1), REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers["content-type"] || "", CONTENT_LENGTH: req.headers["content-length"] || "", REMOTE_USER: user },
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  let headers = Buffer.alloc(0); let sent = false;
  child.stdout.on("data", chunk => {
    if (sent) { res.write(chunk); return; }
    headers = Buffer.concat([headers, chunk]);
    const marker = headers.indexOf("\r\n\r\n");
    if (marker < 0) return;
    const lines = headers.subarray(0, marker).toString("utf8").split("\r\n");
    let status = 200; const output = {};
    for (const line of lines) { const i = line.indexOf(":"); if (i < 0) continue; const key = line.slice(0, i); const value = line.slice(i + 1).trim(); if (key.toLowerCase() === "status") status = Number(value.slice(0, 3)); else output[key] = value; }
    res.writeHead(status, output); sent = true; res.write(headers.subarray(marker + 4));
  });
  child.stdout.on("end", () => { if (!sent) res.writeHead(500); res.end(); });
  req.pipe(child.stdin); child.stderr.resume();
}).listen(port, "127.0.0.1");
`, "utf8");
}

function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    GIT_CONFIG_GLOBAL: fixture.config,
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: fixture.root,
    USERPROFILE: fixture.root,
    XDG_CONFIG_HOME: join(fixture.root, "xdg"),
    ...extra,
  };
}

function isolatedGitEnvironment(name: string, options: { shortHome?: boolean } = {}): { config: string; home: string; store: string; env: NodeJS.ProcessEnv } {
  const home = options.shortHome ? mkdtempSync(join(tmpdir(), "ait-gah-")) : mkdtempSync(join(fixture.root, `${name}-`));
  if (options.shortHome) externalAuthHomes.add(home);
  const config = join(home, "gitconfig");
  const xdg = join(home, "xdg");
  mkdirSync(xdg);
  writeFileSync(config, "", "utf8");
  return {
    config,
    home,
    store: join(home, ".git-credentials"),
    env: env({ GIT_CONFIG_GLOBAL: config, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg }),
  };
}

async function createWorkingRepository(
  name: string,
  gitEnv: NodeJS.ProcessEnv,
  commit = true,
): Promise<string> {
  const repository = mkdtempSync(join(fixture.root, `${name}-`));
  await git(repository, ["init", "--quiet", "--initial-branch=main"], gitEnv);
  await git(repository, ["config", "user.name", "AIT auth fixture"], gitEnv);
  await git(repository, ["config", "user.email", "fixture@example.invalid"], gitEnv);
  if (commit) {
    writeFileSync(join(repository, "tracked.txt"), "tracked fixture\n", "utf8");
    await git(repository, ["add", "tracked.txt"], gitEnv);
    await git(repository, ["commit", "--quiet", "-m", "fixture commit"], gitEnv);
  }
  return repository;
}

async function withProcessGitEnvironment<T>(
  overrides: NodeJS.ProcessEnv,
  work: () => Promise<T>,
): Promise<T> {
  const keys = new Set([
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "HOME",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    ...Object.keys(overrides),
  ]);
  const previous = new Map<string, string | undefined>();
  for (const key of keys) {
    previous.set(key, process.env[key]);
    const value = overrides[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await work();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function remote(path = "alpha.git", operation: "read" | "write" = "read") {
  const url = `${fixture.baseUrl}/${path}`;
  return { url, operation, options: { env: env(), remote: { url, operation } } } as const;
}

async function execute(path = "alpha.git", operation: "read" | "write" = "read"): Promise<GitResult> {
  const target = remote(path, operation);
  return await executeAuthenticatedGit(fixture.client, ["ls-remote", target.url, "HEAD"], target.options);
}

async function approve(url: string, username: string, password: string): Promise<void> {
  const { status } = await captureProcess("git", ["credential", "approve"], {
    cwd: fixture.client,
    env: env(),
    input: `url=${url}\nusername=${username}\npassword=${password}\n\n`,
  });
  if (status !== 0) throw new Error(`Fixture git credential approve exited with ${status}`);
}

function storeText(): string {
  try { return readFileSync(fixture.store, "utf8"); } catch { return ""; }
}

function code(result: GitResult): string | undefined { return result.error?.code; }
function allText(result: GitResult): string { return `${result.stdout}\n${result.stderr}\n${result.error?.message ?? ""}`; }

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), "ait-git-auth-v018-"));
  const repos = join(root, "repos"); const client = join(root, "client");
  mkdirSync(repos); mkdirSync(client); mkdirSync(join(root, "xdg"));
  for (const name of ["alpha.git", "beta.git", "public.git", "denied.git"]) {
    await git(repos, ["init", "--bare", name]);
    await git(join(repos, name), ["symbolic-ref", "HEAD", "refs/heads/main"]);
  }
  const seed = join(root, "seed"); mkdirSync(seed); await git(seed, ["init", "--initial-branch=main"]);
  await git(seed, ["config", "user.name", "AIT auth fixture"]); await git(seed, ["config", "user.email", "fixture@example.invalid"]);
  writeFileSync(join(seed, "README.md"), "isolated smart HTTP authentication fixture\n", "utf8");
  await git(seed, ["add", "README.md"]); await git(seed, ["commit", "-m", "seed"]);
  for (const name of ["alpha.git", "beta.git", "public.git", "denied.git"]) {
    await git(seed, ["push", join(repos, name), "main"]);
  }
  const store = join(root, "credentials.txt"); const config = join(root, "gitconfig");
  writeFileSync(config, `[credential]\n\thelper = store --file=${store.replace(/\\/gu, "/")}\n\tuseHttpPath = true\n`, "utf8");
  const script = join(root, "server.cjs"); writeServer(script); chmodSync(script, 0o700);
  const port = await freePort(); const baseUrl = `http://127.0.0.1:${port}`;
  writeFileSync(config, readFileSync(config, "utf8") + `[url "${baseUrl}/"]\n\tinsteadOf = https://ait-fixture.invalid/\n`, "utf8");
  const server = spawn(process.execPath, [script, repos, String(port)], {
    env: { ...process.env, AIT_FIXTURE_ALICE: secrets.alice, AIT_FIXTURE_BOB: secrets.bob, AIT_FIXTURE_REPLACEMENT: secrets.replacement },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  server.stdout?.resume(); server.stderr?.resume();
  fixture = { root, client, baseUrl, config, store, server };
  await waitForServer(baseUrl, server);
}, 30_000);

afterAll(async () => {
  if (fixture?.server.exitCode === null) {
    await new Promise<void>((resolve) => { fixture.server.once("exit", () => resolve()); fixture.server.kill(); });
  }
  if (retainFullAuthFixture) {
    recordFullAuthStage("suite-failed-fixtures-retained", { retained: true, fixtureRoot: fixture.root, externalAuthHomes: [...externalAuthHomes] });
    console.error(JSON.stringify({ retainedGitAuthFixture: fixture.root, externalAuthHomes: [...externalAuthHomes], evidence: fullAuthEvidence?.file ?? null }));
    return;
  }
  for (const home of externalAuthHomes) {
    if (dirname(home) !== resolve(tmpdir()) || !home.startsWith(join(tmpdir(), "ait-gah-")) || lstatSync(home).isSymbolicLink() || realpathSync(home) !== home)
      throw new Error("Refusing unowned external authentication HOME cleanup");
    rmSync(home, { recursive: true, force: true });
  }
  externalAuthHomes.clear();
  if (fixture?.root.startsWith(join(tmpdir(), "ait-git-auth-v018-"))) {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

afterEach((context) => {
  if (context.task.name !== "clones both authenticated repositories and pushes using the saved accounts" || fullAuthEvidence === null || context.task.result?.state !== "fail") return;
  retainFullAuthFixture = true;
  fullAuthTimedOut = context.task.result.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  recordFullAuthStage(fullAuthTimedOut ? "vitest-timeout-retained" : "vitest-failure-retained", {
    retained: true, test: context.task.name, errors: context.task.result.errors?.map((error) => error.message) ?? [],
  });
});

beforeEach(() => writeFile(fixture.store, "", "utf8"));

describe("quality_git_auth_tests | fixture isolation and fault observation", { timeout: 30_000 }, () => {
  it("collects all stable groups without focused or skipped cases", () => {
    const source = readFileSync(fileURLToPath(import.meta.url), "utf8");
    expect(source).toContain('describe("quality_git_auth_tests |');
    expect(source).toContain('describe("unit_git_credentials |');
    expect(source).toContain('describe("module_git_git_auth_tests |');
    for (const marker of ["." + "only(", "." + "skip(", "." + "todo("]) {
      expect(source).not.toContain(marker);
    }
  });

  it("keeps repository inspection read-only, including the real Git index", async () => {
    const isolated = isolatedGitEnvironment("quality-readonly");
    const repository = await createWorkingRepository("quality-repository", isolated.env);
    const tracked = join(repository, "tracked.txt");
    const index = join(repository, ".git", "index");
    const originalTracked = readFileSync(tracked);
    const originalIndex = readFileSync(index);
    const originalIndexMtime = statSync(index, { bigint: true }).mtimeNs;
    const future = new Date(Date.now() + 120_000);
    utimesSync(tracked, future, future);

    const inspected = await withProcessGitEnvironment(isolated.env, () =>
      inspectRepository({ cwd: repository }));

    expect(inspected).toMatchObject({
      ok: true,
      data: { available: true, staged: [], modified: [], untracked: [] },
    });
    expect(readFileSync(tracked)).toEqual(originalTracked);
    expect(readFileSync(index)).toEqual(originalIndex);
    expect(statSync(index, { bigint: true }).mtimeNs).toBe(originalIndexMtime);
    expect(existsSync(`${index}.lock`)).toBe(false);
    expect(readFileSync(isolated.config, "utf8")).toBe("");
    expect(existsSync(isolated.store)).toBe(false);
  });

  it("reports a broken readable Git config without echoing its value", async () => {
    const isolated = isolatedGitEnvironment("quality-broken-config");
    const sentinel = "fixture-secret-invalid-boolean";
    const target = remote();
    writeFileSync(
      isolated.config,
      `[credential "${target.url}"]\n\tuseHttpPath = ${sentinel}\n`,
      "utf8",
    );
    const before = readFileSync(isolated.config, "utf8");

    const result = await withProcessGitEnvironment(isolated.env, () =>
      resolveRemoteContext({ cwd: fixture.client, url: target.url, purpose: "read" }));

    expect(result).toMatchObject({ ok: false, code: "GIT_FAILED" });
    expect(JSON.stringify(result)).not.toContain(sentinel);
    expect(readFileSync(isolated.config, "utf8")).toBe(before);
    expect(existsSync(isolated.store)).toBe(false);
  });
});

describe("unit_git_credentials | Git authentication and identity contracts", { timeout: 30_000 }, () => {
  it("distinguishes missing, non-repository, broken, and empty repository states", async () => {
    const isolated = isolatedGitEnvironment("repository-states");
    const missing = join(isolated.home, "missing-directory");
    const nonRepository = mkdtempSync(join(isolated.home, "non-repository-"));
    const broken = mkdtempSync(join(isolated.home, "broken-repository-"));
    mkdirSync(join(broken, ".git"));
    writeFileSync(join(broken, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    const empty = await createWorkingRepository("empty-repository", isolated.env, false);

    const states = await readCoreGitFacts("inspectRepository", {
      missing: { cwd: missing },
      nonRepository: { cwd: nonRepository },
      broken: { cwd: broken },
      empty: { cwd: empty },
    }, isolated.env);

    expect(states.missing).toMatchObject({ ok: false, code: "GIT_FAILED" });
    expect(states.nonRepository).toEqual({
      ok: true,
      data: { available: false, directory: resolve(nonRepository) },
    });
    expect(states.broken).toMatchObject({ ok: false, code: "GIT_FAILED" });
    expect(states.empty).toEqual({
      ok: true,
      data: {
        available: true,
        directory: resolve(empty),
        head: null,
        branch: "main",
        upstream: null,
        staged: [],
        modified: [],
        untracked: [],
      },
    });
  });

  it("returns exact branch, upstream, staged, modified, untracked, and detached facts", async () => {
    const isolated = isolatedGitEnvironment("repository-facts");
    const repository = await createWorkingRepository("repository-facts", isolated.env);
    const bare = join(isolated.home, "upstream.git");
    await git(isolated.home, ["init", "--quiet", "--bare", bare], isolated.env);
    await git(repository, ["remote", "add", "origin", bare], isolated.env);
    await git(repository, ["push", "--quiet", "--set-upstream", "origin", "main"], isolated.env);
    writeFileSync(join(repository, "staged.txt"), "initial staged\n", "utf8");
    writeFileSync(join(repository, "modified.txt"), "initial modified\n", "utf8");
    await git(repository, ["add", "staged.txt", "modified.txt"], isolated.env);
    await git(repository, ["commit", "--quiet", "-m", "add status files"], isolated.env);
    writeFileSync(join(repository, "staged.txt"), "staged change\n", "utf8");
    await git(repository, ["add", "staged.txt"], isolated.env);
    writeFileSync(join(repository, "modified.txt"), "modified change\n", "utf8");
    const unicodePath = "未跟踪 文件.txt";
    writeFileSync(join(repository, unicodePath), "untracked\n", "utf8");

    const { attached } = await readCoreGitFacts("inspectRepository", { attached: { cwd: repository } }, isolated.env);
    expect(attached).toMatchObject({
      ok: true,
      data: {
        available: true,
        branch: "main",
        upstream: "origin/main",
        staged: ["staged.txt"],
        modified: ["modified.txt"],
        untracked: [unicodePath],
      },
    });
    if (!attached.ok || !attached.data.available) throw new Error("expected an attached repository");
    expect(attached.data.head).toMatch(/^[0-9a-f]{40}$/u);

    const detachedRepository = await createWorkingRepository("detached-repository", isolated.env);
    await git(detachedRepository, ["checkout", "--quiet", "--detach", "HEAD"], isolated.env);
    const { detached } = await readCoreGitFacts("inspectRepository", { detached: { cwd: detachedRepository } }, isolated.env);
    expect(detached).toMatchObject({
      ok: true,
      data: { available: true, branch: null, upstream: null },
    });
    if (!detached.ok || !detached.data.available) throw new Error("expected a detached repository");
    expect(detached.data.head).toMatch(/^[0-9a-f]{40}$/u);
  });

  it("resolves insteadOf and pushInsteadOf without mutating repository identity", async () => {
    const isolated = isolatedGitEnvironment("remote-context");
    const repository = await createWorkingRepository("remote-context", isolated.env);
    const originalUrl = "https://identity.ait.invalid/alpha.git";
    const pushPrefix = "ssh://git@push.ait.invalid/";
    await git(repository, ["config", "--global", `url.${fixture.baseUrl}/.insteadOf`, "https://identity.ait.invalid/"], isolated.env);
    await git(repository, ["config", "--global", `url.${pushPrefix}.pushInsteadOf`, "https://identity.ait.invalid/"], isolated.env);
    await git(repository, ["config", "--global", `credential.${fixture.baseUrl}/alpha.git.useHttpPath`, "true"], isolated.env);
    await git(repository, ["config", "--global", `credential.${fixture.baseUrl}/alpha.git.username`, "configured-account"], isolated.env);
    const configBefore = readFileSync(isolated.config, "utf8");
    const indexBefore = readFileSync(join(repository, ".git", "index"));

    const contexts = await readCoreGitFacts("resolveRemoteContext", {
      read: { cwd: repository, url: originalUrl, purpose: "read" },
      explicit: { cwd: repository, url: originalUrl, purpose: "read", username: "selected-account" },
      write: { cwd: repository, url: originalUrl, purpose: "write" },
      local: { cwd: repository, url: repository, purpose: "read" },
      ssh: { cwd: repository, url: "git@ssh.ait.invalid:repo.git", purpose: "read" },
    }, isolated.env);

    expect(contexts.read).toEqual({
      ok: true,
      data: {
        originalUrl,
        effectiveUrl: `${fixture.baseUrl}/alpha.git`,
        transport: "http",
        purpose: "read",
        username: "configured-account",
        useHttpPath: true,
      },
    });
    expect(contexts.explicit).toMatchObject({ ok: true, data: { username: "selected-account", useHttpPath: true } });
    expect(contexts.write).toEqual({
      ok: true,
      data: {
        originalUrl,
        effectiveUrl: `${pushPrefix}alpha.git`,
        transport: "ssh",
        purpose: "write",
        username: null,
        useHttpPath: false,
      },
    });
    expect(contexts.local).toMatchObject({ ok: true, data: { originalUrl: repository, transport: "local" } });
    expect(contexts.ssh).toMatchObject({ ok: true, data: { transport: "ssh", username: null, useHttpPath: false } });
    expect(readFileSync(isolated.config, "utf8")).toBe(configBefore);
    expect(readFileSync(join(repository, ".git", "index"))).toEqual(indexBefore);
  });

  it("executes literal argv in a Unicode path and returns nonzero Git outcomes as facts", async () => {
    const isolated = isolatedGitEnvironment("unicode-execution");
    const repository = await createWorkingRepository("执行 仓库", isolated.env, false);
    const file = "你好 world.txt";
    writeFileSync(join(repository, file), "Unicode payload\n", "utf8");
    await git(repository, ["add", file], isolated.env);
    await git(repository, ["commit", "--quiet", "-m", "Unicode commit"], isolated.env);

    const results = await readCoreGitFacts("executeGit", {
      found: { cwd: repository, command: { args: ["show", `HEAD:${file}`], purpose: "local" } },
      missing: { cwd: repository, command: { args: ["show", "HEAD:missing file.txt"], purpose: "local" } },
      invalidLocal: {
        cwd: repository,
        command: { args: ["status"], purpose: "local", remote: fixture.baseUrl } as never,
      },
    }, isolated.env);

    expect(results.found).toEqual({
      ok: true,
      data: { exitCode: 0, signal: null, stdout: "Unicode payload\n", stderr: "", failureKind: "none" },
    });
    expect(results.missing).toMatchObject({ ok: true, data: { failureKind: "unknown" } });
    if (!results.missing.ok) throw new Error("expected a nonzero Git execution fact");
    expect(results.missing.data.exitCode).not.toBe(0);
    expect(results.invalidLocal).toMatchObject({ ok: false, code: "USAGE_ERROR" });
  });

  it("maps anonymous, 401, 403, 404, and transport outcomes from real HTTP operations", async () => {
    const denied = remote("denied.git");
    await approve(denied.url, "alice", secrets.alice);
    const storedBefore = storeText();
    const offlinePort = await freePort();
    const offlineUrl = `http://127.0.0.1:${offlinePort}/offline.git`;

    const results = await readCoreGitFacts("executeGit", {
      anonymous: {
        cwd: fixture.client,
        command: { args: ["ls-remote", `${fixture.baseUrl}/public.git`, "HEAD"], purpose: "read", remote: `${fixture.baseUrl}/public.git` },
      },
      required: {
        cwd: fixture.client,
        command: { args: ["ls-remote", `${fixture.baseUrl}/alpha.git`, "HEAD"], purpose: "read", remote: `${fixture.baseUrl}/alpha.git` },
      },
      denied: {
        cwd: fixture.client,
        command: { args: ["ls-remote", denied.url, "HEAD"], purpose: "read", remote: denied.url },
      },
      undetermined: {
        cwd: fixture.client,
        command: { args: ["ls-remote", `${fixture.baseUrl}/missing.git`, "HEAD"], purpose: "read", remote: `${fixture.baseUrl}/missing.git` },
      },
      transport: {
        cwd: fixture.client,
        command: { args: ["ls-remote", offlineUrl, "HEAD"], purpose: "read", remote: offlineUrl },
      },
    }, env());

    expect(results.anonymous).toMatchObject({ ok: true, data: { exitCode: 0, failureKind: "none" } });
    expect(results.required).toMatchObject({ ok: false, code: "GIT_AUTH_REQUIRED" });
    expect(results.denied).toMatchObject({ ok: false, code: "GIT_REMOTE_ACCESS_DENIED" });
    expect(storeText()).toBe(storedBefore);
    expect(results.undetermined).toMatchObject({
      ok: false,
      code: "GIT_FAILED",
      details: {
        issues: [{ code: "GIT_REMOTE_ACCESS_UNDETERMINED", severity: "block" }],
        effect: "none",
      },
    });
    expect(results.transport).toMatchObject({ ok: true, data: { failureKind: "transport" } });
    expect(JSON.stringify(results)).not.toContain(secrets.alice);
  });

  it("maps partially applied helper setup to outer GIT_FAILED with STORE_FAILED diagnostics", async () => {
    const isolated = isolatedGitEnvironment("partial-helper-setup");
    const repository = await createWorkingRepository("partial-helper-repository", isolated.env, false);
    const target = remote();
    await git(repository, ["config", `credential.${target.url}.helper`, ""], isolated.env);

    const result = await withProcessGitEnvironment(isolated.env, () => executeGit({
      cwd: repository,
      command: { args: ["ls-remote", target.url, "HEAD"], purpose: "read", remote: target.url },
      onCredential: (request) => {
        expect(request.canStore).toBe(false);
        return { username: "alice", password: secrets.alice, storage: "store" };
      },
    }));

    expect(result).toMatchObject({
      ok: false,
      code: "GIT_FAILED",
      details: {
        issues: [{ code: "GIT_CREDENTIAL_STORE_FAILED", severity: "block" }],
        retryable: false,
        effect: "partial",
      },
    });
    const config = readFileSync(isolated.config, "utf8");
    expect(config).toContain("useHttpPath = true");
    expect(config).toContain("helper = store");
    expect(config).not.toContain(secrets.alice);
    expect(existsSync(isolated.store)).toBe(false);
    expect(JSON.stringify(result)).not.toContain(secrets.alice);
  });

  it("preserves STORE_FAILED diagnostics when approve succeeds but no helper data is readable", async () => {
    const isolated = isolatedGitEnvironment("approve-without-store");
    const target = remote();
    writeFileSync(isolated.config, '[credential]\n\thelper = "!f() { :; }; f"\n', "utf8");
    const before = readFileSync(isolated.config, "utf8");

    const result = await withProcessGitEnvironment(isolated.env, () => executeGit({
      cwd: fixture.client,
      command: { args: ["ls-remote", target.url, "HEAD"], purpose: "read", remote: target.url },
      onCredential: () => ({ username: "alice", password: secrets.alice }),
    }));

    expect(result).toMatchObject({
      ok: false,
      code: "GIT_FAILED",
      details: {
        issues: [{ code: "GIT_CREDENTIAL_STORE_FAILED", severity: "block" }],
        effect: "partial",
      },
    });
    expect(readFileSync(isolated.config, "utf8")).toBe(before);
    expect(existsSync(isolated.store)).toBe(false);
    expect(JSON.stringify(result)).not.toContain(secrets.alice);
  });

  it("does not treat an observable broken helper as anonymous access or replace it", async () => {
    const isolated = isolatedGitEnvironment("broken-helper");
    const sentinel = "observable-helper-secret";
    const target = remote();
    writeFileSync(
      isolated.config,
      `[credential]\n\thelper = "!f() { echo ${sentinel} >&2; exit 7; }; f"\n`,
      "utf8",
    );
    const before = readFileSync(isolated.config, "utf8");
    let calls = 0;

    const result = await withProcessGitEnvironment(isolated.env, () => executeGit({
      cwd: fixture.client,
      command: { args: ["ls-remote", target.url, "HEAD"], purpose: "read", remote: target.url },
      onCredential: () => {
        calls += 1;
        return { username: "alice", password: secrets.alice, storage: "store" };
      },
    }));

    expect(result).toMatchObject({ ok: false, code: "GIT_FAILED" });
    expect(calls).toBe(0);
    expect(readFileSync(isolated.config, "utf8")).toBe(before);
    expect(existsSync(isolated.store)).toBe(false);
    expect(JSON.stringify(result)).not.toContain(sentinel);
    expect(JSON.stringify(result)).not.toContain(secrets.alice);
  });

  it("rejects an embedded SSH password before launching the configured transport", async () => {
    const isolated = isolatedGitEnvironment("embedded-ssh-secret");
    const script = join(isolated.home, "fake-ssh.cjs");
    const marker = join(isolated.home, "ssh-launched.txt");
    const password = "embedded-ssh-password";
    writeFileSync(script, 'require("node:fs").writeFileSync(process.env.AIT_SSH_MARKER, "launched");process.exit(1);', "utf8");
    const command = `"${process.execPath.replace(/\\/gu, "/")}" "${script.replace(/\\/gu, "/")}"`;
    const url = `ssh://fixture-user:${password}@ssh.ait.invalid/repo.git`;

    const result = await executeAuthenticatedGit(fixture.client, ["ls-remote", url, "HEAD"], {
      env: { ...isolated.env, GIT_SSH_COMMAND: command, GIT_SSH_VARIANT: "ssh", AIT_SSH_MARKER: marker },
      remote: { url, operation: "read" },
    });

    expect(code(result)).toBe("GIT_AUTH_REQUIRED");
    expect(existsSync(marker)).toBe(false);
    expect(allText(result)).not.toContain(password);
  });

  it("bounds a stalled credential callback and keeps the timeout result safe", async () => {
    let requested!: () => void;
    const callbackStarted = new Promise<void>((resolve) => { requested = resolve; });
    vi.useFakeTimers();
    try {
      const pending = withProcessGitEnvironment(env(), () => executeGit({
        cwd: fixture.client,
        command: {
          args: ["ls-remote", `${fixture.baseUrl}/alpha.git`, "HEAD"],
          purpose: "read",
          remote: `${fixture.baseUrl}/alpha.git`,
        },
        onCredential: () => {
          requested();
          return new Promise<never>(() => undefined);
        },
      }));
      await callbackStarted;
      await vi.advanceTimersByTimeAsync(120_001);
      const result = await pending;
      expect(result).toMatchObject({ ok: false, code: "GIT_AUTH_REQUIRED" });
      expect(JSON.stringify(result)).toContain("timed out");
      expect(JSON.stringify(result)).not.toContain(secrets.alice);
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it("uses an existing helper credential without invoking the callback", async () => {
    const target = remote(); await approve(target.url, "alice", secrets.alice);
    let calls = 0;
    const result = await withGitAuthentication({ onCredential: () => { calls += 1; return null; } }, () => execute());
    expect(result.status).toBe(0); expect(result.stdout).toMatch(/^[0-9a-f]{40}\s+HEAD/mu); expect(calls).toBe(0); expect(allText(result)).not.toContain(secrets.alice);
  });

  it("requests, approves, fills, and uses a missing credential", async () => {
    writeFileSync(fixture.store, "", "utf8"); const seen: GitCredentialRequest[] = [];
    const result = await withGitAuthentication({ onCredential: (request) => { seen.push(request); return { username: "alice", password: secrets.alice }; } }, () => execute());
    expect(result.status, allText(result)).toBe(0); expect(result.stdout).toMatch(/^[0-9a-f]{40}\s+HEAD/mu);
    expect(seen).toEqual([{ url: `${fixture.baseUrl}/alpha.git`, operation: "read", reason: "missing", attempt: 1, canStore: true }]);
    expect(storeText()).toContain("alice"); expect(storeText()).toContain(secrets.alice); expect(allText(result)).not.toContain(secrets.alice);
  });

  it("reads a public repository anonymously and never asks", async () => {
    const unrelated = remote("alpha.git"); await approve(unrelated.url, "alice", secrets.alice);
    const before = storeText(); let calls = 0;
    const result = await withGitAuthentication({ onCredential: () => { calls += 1; return { username: "alice", password: secrets.alice }; } }, () => execute("public.git"));
    expect(result.status).toBe(0); expect(calls).toBe(0); expect(storeText()).toBe(before);
  });

  it("suppresses credential and remote trace output even when tracing is inherited", async () => {
    const target = remote(); await approve(target.url, "alice", secrets.alice);
    const trace = join(fixture.root, "sensitive-trace.log");
    const result = await withGitAuthentication({}, () => executeAuthenticatedGit(fixture.client, ["ls-remote", target.url, "HEAD"], {
      env: env({ DEBUG: "simple-git:*", GIT_TRACE: trace, GIT_TRACE_CURL: trace }), remote: target.options.remote,
    }));
    expect(result.status).toBe(0); expect(existsSync(trace)).toBe(false); expect(allText(result)).not.toContain(secrets.alice);
  });

  it("runs configured SSH transport in batch mode without HTTP credential prompts", async () => {
    const script = join(fixture.root, "fake-ssh.cjs"), output = join(fixture.root, "ssh-arguments.json");
    writeFileSync(script, 'require("node:fs").writeFileSync(process.env.AIT_SSH_ARGS, JSON.stringify(process.argv.slice(2)));process.exit(1);', "utf8");
    const executable = `"${process.execPath.replace(/\\/gu, "/")}" "${script.replace(/\\/gu, "/")}"`;
    const url = "ssh://git@ait-fixture.invalid/repo.git"; let calls = 0;
    const result = await withGitAuthentication({ onCredential: () => { calls += 1; return null; } }, () => executeAuthenticatedGit(fixture.client, ["ls-remote", url, "HEAD"], {
      env: env({ GIT_SSH_COMMAND: executable, GIT_SSH_VARIANT: "ssh", AIT_SSH_ARGS: output }), remote: { url, operation: "read" },
    }));
    expect(result.status).not.toBe(0); expect(calls).toBe(0);
    expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(expect.arrayContaining(["-oBatchMode=yes", "-oStrictHostKeyChecking=yes"]));
  });

  it("respects an explicit account hint instead of cycling two accounts", async () => {
    const target = remote("beta.git"); await approve(target.url, "alice", secrets.alice); await approve(target.url, "bob", secrets.bob);
    let calls = 0;
    const result = await withGitAuthentication({ username: "bob", onCredential: () => { calls += 1; return null; } }, () => execute("beta.git"));
    expect(result.status).toBe(0); expect(calls).toBe(0);
  });

  it("allows one bounded replacement after a rejected credential", async () => {
    const rejected = ["dummy", "rejected", "token", "v018"].join("-");
    const target = remote(); await approve(target.url, "alice", rejected); let calls = 0;
    const result = await withGitAuthentication({ onCredential: (request) => { calls += 1; expect(request.reason).toBe("rejected"); return { username: "replacement", password: secrets.replacement }; } }, () => execute());
    expect(result.status).toBe(0); expect(calls).toBe(1); expect(allText(result)).not.toContain(rejected);
  });

  it("classifies 403 as denied and retains the stored credential", async () => {
    const target = remote("denied.git"); await approve(target.url, "alice", secrets.alice); const before = storeText();
    const result = await withGitAuthentication({}, () => execute("denied.git"));
    expect(code(result)).toBe("GIT_REMOTE_ACCESS_DENIED"); expect(storeText()).toBe(before);
  });

  it("does not replace a forbidden account with another password for the same account", async () => {
    const target = remote("denied.git"); await approve(target.url, "alice", secrets.alice); const before = storeText();
    const result = await withGitAuthentication({ onCredential: () => ({ username: "alice", password: secrets.replacement }) }, () => execute("denied.git"));
    expect(code(result)).toBe("GIT_REMOTE_ACCESS_DENIED"); expect(storeText()).toBe(before);
  });

  it("can switch account after permission denial and retains the other account", async () => {
    const target = remote("beta.git"); await approve(target.url, "alice", secrets.alice);
    const result = await withGitAuthentication({ onCredential: (request) => {
      expect(request.reason).toBe("denied"); return { username: "bob", password: secrets.bob };
    } }, () => execute("beta.git"));
    expect(result.status).toBe(0); expect(storeText()).toContain(secrets.alice); expect(storeText()).toContain(secrets.bob);
  });

  it("stops after a single rejected replacement", async () => {
    const target = remote(); await approve(target.url, "alice", "wrong-fixture-password"); let calls = 0;
    const result = await withGitAuthentication({ onCredential: () => {
      calls += 1; return { username: "alice", password: "still-wrong-fixture-password" };
    } }, () => execute());
    expect(code(result)).toBe("GIT_AUTH_REJECTED"); expect(calls).toBe(1);
  });

  it("classifies 404 as undetermined without callback or erasure", async () => {
    const before = storeText(); let calls = 0;
    const result = await withGitAuthentication({ onCredential: () => { calls += 1; return null; } }, () => execute("missing.git"));
    expect(code(result)).toBe("GIT_REMOTE_ACCESS_UNDETERMINED"); expect(calls).toBe(0); expect(storeText()).toBe(before);
  });

  it("returns an ordinary network failure without callback or erasure", async () => {
    const before = storeText(); let calls = 0; const port = await freePort(); const url = `http://127.0.0.1:${port}/offline.git`;
    const result = await withGitAuthentication({ onCredential: () => { calls += 1; return null; } }, () => executeAuthenticatedGit(fixture.client, ["ls-remote", url, "HEAD"], { env: env(), remote: { url, operation: "read" } }));
    expect(result.status).not.toBe(0); expect(code(result)).toBeUndefined(); expect(calls).toBe(0); expect(storeText()).toBe(before);
  });

  it("guides a missing helper through explicit scoped store setup and reuses it", async () => {
    const isolated = isolatedGitEnvironment("missing-helper");
    const target = remote(); const seen: GitCredentialRequest[] = [];
    const options = { env: isolated.env, remote: { url: target.url, operation: "read" as const } };
    const first = await withGitAuthentication({ onCredential: (request) => {
      seen.push(request); return { username: "alice", password: secrets.alice, storage: "store" };
    } }, () => executeAuthenticatedGit(fixture.client, ["ls-remote", target.url, "HEAD"], options));
    expect(first.status, allText(first)).toBe(0);
    expect(seen).toEqual([{ url: target.url, operation: "read", reason: "missing", attempt: 1, canStore: false }]);
    expect((await git(fixture.client, ["config", "--global", "--get-urlmatch", "credential.helper", target.url], isolated.env)).trim()).toBe("store");
    expect((await git(fixture.client, ["config", "--global", "--get-urlmatch", "credential.useHttpPath", target.url], isolated.env)).trim()).toBe("true");
    expect(readFileSync(isolated.store, "utf8")).toContain(`/alpha.git`);
    expect(readFileSync(isolated.config, "utf8")).not.toContain(secrets.alice);
    expect(readFileSync(isolated.config, "utf8")).not.toContain("beta.git");
    let repeatedCalls = 0;
    const second = await withGitAuthentication({ onCredential: () => { repeatedCalls += 1; return null; } }, () =>
      executeAuthenticatedGit(fixture.client, ["ls-remote", target.url, "HEAD"], options));
    expect(second.status).toBe(0); expect(repeatedCalls).toBe(0);
  });

  it("does not write config or credentials when missing-helper setup is cancelled", async () => {
    const isolated = isolatedGitEnvironment("cancel-helper"); const target = remote();
    const before = readFileSync(isolated.config, "utf8");
    const result = await withGitAuthentication({ onCredential: (request) => {
      expect(request.canStore).toBe(false); return null;
    } }, () => executeAuthenticatedGit(fixture.client, ["ls-remote", target.url, "HEAD"], {
      env: isolated.env, remote: { url: target.url, operation: "read" },
    }));
    expect(code(result)).toBe("GIT_AUTH_CANCELLED");
    expect(readFileSync(isolated.config, "utf8")).toBe(before); expect(existsSync(isolated.store)).toBe(false);
  });

  it("returns an actionable helper error when plaintext storage was not accepted", async () => {
    const isolated = isolatedGitEnvironment("no-consent"); const target = remote();
    const result = await withGitAuthentication({ onCredential: (request) => {
      expect(request.canStore).toBe(false); return { username: "alice", password: secrets.alice };
    } }, () => executeAuthenticatedGit(fixture.client, ["ls-remote", target.url, "HEAD"], {
      env: isolated.env, remote: { url: target.url, operation: "read" },
    }));
    expect(code(result)).toBe("GIT_CREDENTIAL_HELPER_REQUIRED");
    expect(readFileSync(isolated.config, "utf8")).toBe(""); expect(existsSync(isolated.store)).toBe(false);
    expect(allText(result)).not.toContain(secrets.alice);
  });

  it("rejects invalid storage values without changing the isolated Git config", async () => {
    const isolated = isolatedGitEnvironment("invalid-storage"); const target = remote();
    const result = await withGitAuthentication({ onCredential: () => (
      { username: "alice", password: secrets.alice, storage: "cache" } as never
    ) }, () => executeAuthenticatedGit(fixture.client, ["ls-remote", target.url, "HEAD"], {
      env: isolated.env, remote: { url: target.url, operation: "read" },
    }));
    expect(code(result)).toBe("GIT_AUTH_REJECTED"); expect(readFileSync(isolated.config, "utf8")).toBe("");
    expect(existsSync(isolated.store)).toBe(false);
  });

  it("fails safely when scoped helper configuration cannot be written", async () => {
    const isolated = isolatedGitEnvironment("config-failure"); const target = remote();
    const unwritableConfig = join(isolated.home, "missing-parent", "gitconfig");
    const result = await withGitAuthentication({ onCredential: (request) => {
      expect(request.canStore).toBe(false); return { username: "alice", password: secrets.alice, storage: "store" };
    } }, () => executeAuthenticatedGit(fixture.client, ["ls-remote", target.url, "HEAD"], {
      env: { ...isolated.env, GIT_CONFIG_GLOBAL: unwritableConfig }, remote: { url: target.url, operation: "read" },
    }));
    expect(code(result)).toBe("GIT_CREDENTIAL_STORE_FAILED"); expect(allText(result)).not.toContain(secrets.alice);
    expect(existsSync(isolated.store)).toBe(false);
  });

  it("fails when an approve command succeeds but the helper stores nothing", async () => {
    const config = join(fixture.root, "noop.gitconfig");
    writeFileSync(config, '[credential]\n\thelper = "!f() { :; }; f"\n', "utf8");
    const target = remote();
    const result = await withGitAuthentication({ onCredential: () => ({ username: "alice", password: secrets.alice }) }, () =>
      executeAuthenticatedGit(fixture.client, ["ls-remote", target.url, "HEAD"], { env: env({ GIT_CONFIG_GLOBAL: config }), remote: target.options.remote }));
    expect(code(result)).toBe("GIT_CREDENTIAL_STORE_FAILED"); expect(allText(result)).not.toContain(secrets.alice);
  });

  it("does not bypass a stronger repository-local empty helper reset", async () => {
    const isolated = isolatedGitEnvironment("local-reset"); const target = remote();
    const local = join(isolated.home, "repository"); mkdirSync(local);
    await git(local, ["init", "--quiet"], isolated.env);
    await git(local, ["config", `credential.${target.url}.helper`, ""], isolated.env);
    try {
      const result = await withGitAuthentication({ onCredential: (request) => {
        expect(request.canStore).toBe(false); return { username: "alice", password: secrets.alice, storage: "store" };
      } }, () => executeAuthenticatedGit(local, ["ls-remote", target.url, "HEAD"], {
        env: isolated.env, remote: target.options.remote,
      }));
      expect(code(result)).toBe("GIT_CREDENTIAL_STORE_FAILED"); expect(existsSync(isolated.store)).toBe(false);
    } finally {
      await git(local, ["config", "--unset-all", `credential.${target.url}.helper`], isolated.env);
    }
  });

  it("preserves an existing helper even when the response includes storage consent", async () => {
    const target = remote(); const before = readFileSync(fixture.config, "utf8");
    const result = await withGitAuthentication({ onCredential: (request) => {
      expect(request.canStore).toBe(true); return { username: "alice", password: secrets.alice, storage: "store" };
    } }, () => execute());
    expect(result.status).toBe(0); expect(readFileSync(fixture.config, "utf8")).toBe(before);
  });

  it.each([
    ["missing callback", undefined, "GIT_AUTH_REQUIRED"],
    ["cancelled callback", (): null => null, "GIT_AUTH_CANCELLED"],
    ["throwing callback", (): never => { throw new Error(`do not echo ${secrets.alice}`); }, "GIT_AUTH_REQUIRED"],
  ] as const)("handles %s safely", async (_name, onCredential, expected): Promise<void> => {
    writeFileSync(fixture.store, "", "utf8");
    const result: GitResult = await withGitAuthentication(onCredential ? { onCredential } : {}, () => execute());
    expect(code(result)).toBe(expected); expect(allText(result)).not.toContain(secrets.alice);
  });

  it("rejects authenticated callback reentry without deadlocking", async () => {
    writeFileSync(fixture.store, "", "utf8"); let nestedCode = "";
    const result = await withGitAuthentication({ onCredential: async () => {
      try { await withGitAuthentication({}, () => execute()); } catch (error) { nestedCode = (error as { code?: string }).code ?? ""; }
      return null;
    } }, () => execute());
    expect(nestedCode).toBe("GIT_AUTH_REQUIRED"); expect(code(result)).toBe("GIT_AUTH_CANCELLED");
  });

  it("keeps credentials for two repositories independent", async () => {
    writeFileSync(fixture.store, "", "utf8"); let calls = 0;
    const handler = (request: GitCredentialRequest) => { calls += 1; return request.url.endsWith("beta.git") ? { username: "bob", password: secrets.bob } : { username: "alice", password: secrets.alice }; };
    const first = await withGitAuthentication({ onCredential: handler }, () => execute("alpha.git"));
    const second = await withGitAuthentication({ onCredential: handler }, () => execute("beta.git"));
    expect([first.status, second.status]).toEqual([0, 0]); expect(calls).toBe(2);
    expect(storeText()).toContain("/alpha.git"); expect(storeText()).toContain("/beta.git");
  });

  it("bridges a public API credential callback in the main thread without exposing its secret", async () => {
    const cwd = mkdtempSync(join(fixture.root, "api-clone-"));
    const isolated = isolatedGitEnvironment("api-bridge");
    const docsUrl = "https://ait-fixture.invalid/alpha.git";
    await git(cwd, ["config", "--global", `url.${fixture.baseUrl}/.insteadOf`, "https://ait-fixture.invalid/"], isolated.env);

    // The credential callback still runs on the public API caller's main thread.
    // Give that caller its own cwd and Git environment while Vitest awaits the result.
    const { result, requests, secretExposed } = await runFixtureNode<{
      result: Awaited<ReturnType<ReturnType<typeof createCoreApi>["project"]["clone"]>> | null;
      requests: Array<Pick<GitCredentialRequest, "reason" | "canStore"> & { mainThread: boolean }>;
      secretExposed: boolean;
    }>(`
      import { isMainThread } from "node:worker_threads";
      const { entry, cwd, docsUrl, password } = fixtureInput;
      const { createCoreApi } = await import(entry);
      const requests = [];
      const previousCwd = process.cwd();
      process.chdir(cwd);
      const api = createCoreApi({ onCredential: async (request) => {
        requests.push({ reason: request.reason, canStore: request.canStore, mainThread: isMainThread });
        if (request.reason !== "missing" || request.canStore !== false) return null;
        await Promise.resolve();
        return { username: "alice", password, storage: "store" };
      } });
      process.chdir(previousCwd);
      const result = await api.project.clone({ docsUrl });
      const payload = JSON.stringify({ result, requests, secretExposed: false });
      process.stdout.write(payload.includes(password)
        ? JSON.stringify({ result: null, requests: [], secretExposed: true })
        : payload);
    `, {
      cwd: process.cwd(),
      env: isolated.env,
      input: JSON.stringify({
        entry: pathToFileURL(join(repositoryRoot, "dist", "src", "index.js")).href,
        cwd,
        docsUrl,
        password: secrets.alice,
      }),
    });
    expect(secretExposed).toBe(false);
    expect(requests).toEqual([{ reason: "missing", canStore: false, mainThread: true }]);
    // alpha.git is a real authenticated Git repository, but deliberately has
    // no AIT repository association. Report that configuration error while
    // keeping the docs repository already fetched by this call.
    expect(result).toMatchObject({ ok: false, code: "REPOSITORIES_NOT_FOUND", details: {
      effect: "partial",
      issues: expect.arrayContaining([expect.objectContaining({ code: "REPOSITORIES_NOT_FOUND" })]),
    } });
    if (!result || result.ok) throw new Error("Expected the authenticated docs clone to report its missing repository association");
    const docs = join(cwd, "project-docs"), metadata = join(docs, ".meta", "repositories.yaml");
    expect(result.error).toContain(metadata);
    expect(result.error).toContain(docs);
    expect(existsSync(join(docs, ".git"))).toBe(true);
    expect(existsSync(join(cwd, ".git"))).toBe(false);
    expect(existsSync(metadata)).toBe(false);
    expect(readFileSync(join(docs, "README.md"), "utf8")).toBe("isolated smart HTTP authentication fixture\n");
    expect((await git(docs, ["config", "--local", "--get", "remote.origin.url"], isolated.env)).trim()).toBe(docsUrl);
    const head = (await git(docs, ["rev-parse", "HEAD"], isolated.env)).trim();
    expect(head).toBe((await git(join(fixture.root, "repos", "alpha.git"), ["rev-parse", "refs/heads/main"], isolated.env)).trim());
  }, 30_000);

  it("reports a stable safe code when the CLI has no TTY for credential input", async () => {
    const entry = pathToFileURL(join(repositoryRoot, "dist", "src", "cli", "authentication.js")).href;
    const program = "const m=await import(process.argv[1]);try{await m.requestGitCredential({url:'http://127.0.0.1/repo.git',operation:'read',reason:'missing',attempt:1,canStore:true});console.log('NO_ERROR')}catch(e){console.log(JSON.stringify({code:e.code,message:e.message}))}";
    const { status, stdout: output } = await captureProcess(process.execPath, ["--input-type=module", "--eval", program, entry], {
      cwd: process.cwd(), pipeStdin: true,
    });
    expect(status).toBe(0);
    expect(JSON.parse(output) as { code: string }).toMatchObject({ code: "GIT_AUTH_REQUIRED" });
    expect(output).not.toContain(secrets.alice);
  });
});

describe("module_git_git_auth_tests | independent Git authentication acceptance", { timeout: 60_000 }, () => {
  it("clones both authenticated repositories and pushes using the saved accounts", async () => {
    const evidenceDirectory = mkdtempSync(join(tmpdir(), "ait-gah-log-"));
    fullAuthEvidence = { directory: evidenceDirectory, file: join(evidenceDirectory, "progress.jsonl"), startedAt: performance.now() };
    console.info(JSON.stringify({ gitAuthenticationModuleEvidence: fullAuthEvidence.file, retained: true }));
    recordFullAuthStage("module:entered");
    const source = mkdtempSync(join(fixture.root, "docs-source-"));
    const cwd = mkdtempSync(join(fixture.root, "full-clone-"));
    // Only this native bootstrap/dual-auth scenario needs the short external
    // HOME proved by the real long-path failure and same-input short control.
    const isolated = isolatedGitEnvironment("full-clone-auth", { shortHome: true });
    fullAuthEvidence.home = isolated.home; fullAuthEvidence.source = source; fullAuthEvidence.cwd = cwd;
    recordFullAuthStage("module:private-fixtures-created", { sourceLength: source.length, homeLength: isolated.home.length });
    const previousCwd = process.cwd();
    const previousConfig = process.env.GIT_CONFIG_GLOBAL;
    const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    const previousXdg = process.env.XDG_CONFIG_HOME;
    try {
      process.env.GIT_CONFIG_GLOBAL = isolated.config; process.env.GIT_CONFIG_NOSYSTEM = "1";
      process.env.HOME = isolated.home; process.env.USERPROFILE = isolated.home;
      process.env.XDG_CONFIG_HOME = String(isolated.env.XDG_CONFIG_HOME);
      recordFullAuthStage("module:environment-configured");
      await git(source, ["config", "--global", `url.${fixture.baseUrl}/.insteadOf`, "https://ait-fixture.invalid/"], isolated.env);
      process.chdir(source);
      const setup = createCoreApi({ onProgress: (event) => recordFullAuthStage("setup-owner:" + event.stage + ":" + event.status) });
      recordFullAuthStage("module:init-started");
      const initialized = await setup.project.init({ name: "authenticated-fixture" });
      recordFullAuthStage("module:init-settled", { response: initialized });
      expect(initialized).toMatchObject({ ok: true });
      const associated = await setup.project.setRepositories({ docsUrl: "https://ait-fixture.invalid/docs.git", hostUrl: "https://ait-fixture.invalid/beta.git", docsBranch: "main", hostBranch: "main" });
      recordFullAuthStage("module:repositories-settled", { response: associated });
      expect(associated).toMatchObject({ ok: true });
      const docs = join(source, "project-docs");
      await git(docs, ["config", "user.name", "AIT auth fixture"]); await git(docs, ["config", "user.email", "fixture@example.invalid"]);
      await git(docs, ["checkout", "-B", "main"]); await git(docs, ["add", "."]); await git(docs, ["commit", "-m", "publish fixture"]);
      await git(fixture.root, ["clone", "--bare", docs, join(fixture.root, "repos", "docs.git")]);
      recordFullAuthStage("module:actual-docs-remote-ready");
      const docsUrl = `${fixture.baseUrl}/docs.git`;
      const configBeforeCancel = readFileSync(isolated.config);
      const cancel = vi.fn(() => null);
      const cancelled = await executeGit({
        cwd: docs,
        command: { args: ["ls-remote", docsUrl, "HEAD"], purpose: "read", remote: docsUrl },
        onCredential: cancel,
      });
      recordFullAuthStage("module:credential-cancellation-settled", { response: cancelled });
      expect(cancelled).toMatchObject({ ok: false, code: "GIT_AUTH_CANCELLED" });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledWith({
        url: docsUrl, operation: "read", reason: "missing", attempt: 1, canStore: false,
      });
      expect(readFileSync(isolated.config).equals(configBeforeCancel)).toBe(true);
      expect(existsSync(isolated.store)).toBe(false);
      process.chdir(cwd);
      const requested: string[] = [];
      const api = createCoreApi({ onProgress: (event) => recordFullAuthStage("clone-publish-owner:" + event.stage + ":" + event.status), onCredential: async (request) => {
        requested.push(request.url);
        recordFullAuthStage("module:credential-requested", { url: request.url, reason: request.reason, count: requested.length });
        expect(request.reason).toBe("missing");
        expect(request.canStore).toBe(false);
        const nested = await api.project.clone({ docsUrl: "https://ait-fixture.invalid/docs.git" });
        expect(nested).toMatchObject({ ok: false, code: "USAGE_ERROR" });
        return request.url.endsWith("beta.git")
          ? { username: "bob", password: secrets.bob, storage: "store" }
          : { username: "alice", password: secrets.alice, storage: "store" };
      } });
      recordFullAuthStage("module:dual-auth-clone-started");
      const cloned = await api.project.clone({ docsUrl: "https://ait-fixture.invalid/docs.git" });
      recordFullAuthStage("module:dual-auth-clone-settled", { response: cloned });
      expect(cloned, JSON.stringify(cloned)).toMatchObject({ ok: true });
      expect(requested).toEqual([`${fixture.baseUrl}/docs.git`, `${fixture.baseUrl}/beta.git`]);
      expect((await git(cwd, ["remote", "get-url", "--push", "origin"])).trim()).toBe(`${fixture.baseUrl}/beta.git`);
      const inspected = await inspectRepository({ cwd });
      expect(inspected).toMatchObject({ ok: true, data: { available: true, branch: "main" } });
      const localRead = await executeGit({
        cwd,
        command: { args: ["rev-parse", "--is-inside-work-tree"], purpose: "local" },
      });
      expect(localRead).toMatchObject({ ok: true, data: { exitCode: 0, stdout: "true\n", failureKind: "none" } });
      const anonymousRead = await executeGit({
        cwd,
        command: {
          args: ["ls-remote", `${fixture.baseUrl}/public.git`, "HEAD"],
          purpose: "read",
          remote: `${fixture.baseUrl}/public.git`,
        },
      });
      expect(anonymousRead).toMatchObject({ ok: true, data: { exitCode: 0, failureKind: "none" } });
      expect(requested).toHaveLength(2);
      await git(cwd, ["config", "user.name", "AIT auth fixture"]); await git(cwd, ["config", "user.email", "fixture@example.invalid"]);
      writeFileSync(join(cwd, "pushed.txt"), "real authenticated push\n", "utf8");
      await git(cwd, ["add", "pushed.txt"]); await git(cwd, ["commit", "-m", "authenticated push"]);
      recordFullAuthStage("module:authenticated-push-started");
      const pushed = await api.publish.push();
      recordFullAuthStage("module:authenticated-push-settled", { response: pushed });
      expect(pushed, JSON.stringify(pushed)).toMatchObject({ ok: true, data: { host: { status: "pushed" } } });
      expect(requested).toHaveLength(2);
      expect(readFileSync(isolated.config, "utf8")).not.toContain(secrets.alice);
      expect(readFileSync(isolated.config, "utf8")).not.toContain(secrets.bob);
      expect(readFileSync(isolated.store, "utf8")).toContain("/docs.git");
      expect(readFileSync(isolated.store, "utf8")).toContain("/beta.git");
      expect(await git(join(fixture.root, "repos", "beta.git"), ["show", "main:pushed.txt"])).toBe("real authenticated push\n");
      expect(JSON.stringify({ cloned, inspected, localRead, anonymousRead, pushed })).not.toContain(secrets.bob);
      recordFullAuthStage("module:all-original-assertions-completed", { passed: true });
    } catch (error) {
      retainFullAuthFixture = true;
      recordFullAuthStage("module:failed-retained", { retained: true, error: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      if (fullAuthTimedOut) recordFullAuthStage("module:late-finally-retained", { retained: true });
      else {
      process.chdir(previousCwd);
      if (previousConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previousConfig;
      if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousUserProfile;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg;
      }
    }
  }, 600_000);

  it("returns tag and commit facts and distinguishes rejected credentials from denied access", async () => {
    const gitEnv = env();
    const cwd = await createWorkingRepository("git-module-facts", gitEnv);
    const expectedCommit = (await git(cwd, ["rev-parse", "HEAD"], gitEnv)).trim();
    const tag = "git-module-fixture";
    const tagRef = `refs/tags/${tag}`;
    const rejected = remote("alpha.git").url;
    const denied = remote("denied.git").url;
    await approve(rejected, "alice", secrets.replacement);
    await approve(denied, "alice", secrets.alice);
    const deniedStoreEntry = () => storeText().split(/\r?\n/u).find((entry) => entry.endsWith("/denied.git"));
    const storedDeniedCredential = deniedStoreEntry();

    const facts = await readCoreGitFacts("executeGit", {
      tagCreated: { cwd, command: { args: ["tag", tag], purpose: "local" } },
      tag: { cwd, command: { args: ["show-ref", "--verify", tagRef], purpose: "local" } },
      commit: { cwd, command: { args: ["rev-parse", "--verify", "HEAD^{commit}"], purpose: "local" } },
      rejected: { cwd, command: { args: ["ls-remote", rejected, "HEAD"], purpose: "read", remote: rejected } },
      denied: { cwd, command: { args: ["ls-remote", denied, "HEAD"], purpose: "read", remote: denied } },
    }, gitEnv);

    expect(facts.tagCreated).toMatchObject({ ok: true, data: { exitCode: 0, failureKind: "none" } });
    expect(facts.tag).toMatchObject({ ok: true, data: { exitCode: 0, stdout: `${expectedCommit} ${tagRef}\n` } });
    expect(facts.commit).toMatchObject({ ok: true, data: { exitCode: 0, stdout: `${expectedCommit}\n` } });
    expect(facts.rejected).toMatchObject({ ok: false, code: "GIT_AUTH_REJECTED" });
    expect(facts.denied).toMatchObject({ ok: false, code: "GIT_REMOTE_ACCESS_DENIED" });
    expect(storedDeniedCredential !== undefined && deniedStoreEntry() === storedDeniedCredential).toBe(true);
    const serialized = JSON.stringify(facts);
    expect([secrets.alice, secrets.replacement].some((secret) => serialized.includes(secret))).toBe(false);
  });
});

describe("unit_git_credentials | CLI compatibility", { timeout: 30_000 }, () => {
  it("returns one JSON result from the actual non-TTY clone CLI", async () => {
    const cwd = mkdtempSync(join(fixture.root, "cli-clone-"));
    const result = await captureProcess(process.execPath, [join(repositoryRoot, "dist/src/bin.js"), "clone", "https://ait-fixture.invalid/alpha.git", "--git-username", "alice"], {
      cwd, env: env(), timeout: 30_000, pipeStdin: true,
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: "GIT_AUTH_REQUIRED" });
    expect(result.stdout + result.stderr).not.toContain(secrets.alice);
    expect(storeText()).toBe("");
  });
});

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createSyncFn } from "synckit";
import type { GitRequest } from "../src/git/types.js";

describe("unit_git_runner", () => {
  const TEMPORARY_PREFIX = "ait-git-runner-";

  const temporaryDirectories: string[] = [];

  const isolatedEnvironmentKeys = [
    "HOME",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_TERMINAL_PROMPT",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "GIT_TEMPLATE_DIR",
  ] as const;

  let previousEnvironment = new Map<string, string | undefined>();

  let isolatedGitRoot = "";

  function makeTemporaryDirectory(): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), TEMPORARY_PREFIX));
    temporaryDirectories.push(directory);
    return directory;
  }

  function isOwnedTemporaryDirectory(directory: string): boolean {
    const base = path.resolve(os.tmpdir());
    const resolved = path.resolve(directory);
    const relative = path.relative(base, resolved);
    return (
      relative.length > 0 &&
      !relative.startsWith("..") &&
      !path.isAbsolute(relative) &&
      !relative.includes(path.sep) &&
      path.basename(resolved).startsWith(TEMPORARY_PREFIX)
    );
  }

  function nativeGitResult(
    cwd: string,
    args: string[],
    input?: string,
    environment: NodeJS.ProcessEnv = {},
  ) {
    return spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      input,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        ...environment,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "",
        SSH_ASKPASS: "",
      },
    });
  }

  function nativeGit(cwd: string, args: string[], input?: string): string {
    const result = nativeGitResult(cwd, args, input);
    if (result.error !== undefined || result.status !== 0) {
      throw result.error ?? new Error(result.stderr || "git exited " + String(result.status ?? "?"));
    }
    return result.stdout;
  }

  function makeRepository(): string {
    const repository = makeTemporaryDirectory();
    nativeGit(repository, ["init", "--quiet"]);
    nativeGit(repository, ["config", "user.name", "AIT Test"]);
    nativeGit(repository, ["config", "user.email", "ait@example.invalid"]);
    fs.writeFileSync(path.join(repository, "alpha.txt"), "alpha\n", "utf8");
    nativeGit(repository, ["add", "alpha.txt"]);
    nativeGit(repository, ["commit", "--quiet", "-m", "fixture"]);
    return repository;
  }

  function compiledRunnerUrl(): string {
    return new URL(
      import.meta.url.endsWith(".ts")
        ? "../dist/src/git/runner.js"
        : "../src/git/runner.js",
      import.meta.url,
    ).href;
  }

  beforeEach(() => {
    previousEnvironment = new Map(
      isolatedEnvironmentKeys.map((key) => [key, process.env[key]]),
    );
    isolatedGitRoot = makeTemporaryDirectory();
    const home = path.join(isolatedGitRoot, "home");
    const xdg = path.join(isolatedGitRoot, "xdg");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(xdg, { recursive: true });
    const globalConfig = path.join(home, "global.gitconfig");
    const systemConfig = path.join(isolatedGitRoot, "system.gitconfig");
    fs.writeFileSync(globalConfig, "", "utf8");
    fs.writeFileSync(systemConfig, "", "utf8");
  
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_SYSTEM = systemConfig;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.GIT_TERMINAL_PROMPT = "0";
    process.env.GIT_ASKPASS = "";
    process.env.SSH_ASKPASS = "";
    delete process.env.GIT_TEMPLATE_DIR;
  });

  afterEach(() => {
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    previousEnvironment.clear();
    isolatedGitRoot = "";
  
    for (const directory of temporaryDirectories.splice(0)) {
      if (!isOwnedTemporaryDirectory(directory)) {
        throw new Error("Refusing to clean an unowned test directory: " + directory);
      }
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it("runs local commands without remote authentication context", async () => {
      const repository = makeRepository();
      const result = await runGit(repository, ["rev-parse", "--is-inside-work-tree"]);
  
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe("true");
      expect(result.error).toBeUndefined();
    });

  it("returns an execution fact for actual unknown Git arguments instead of treating nonzero as call failure", async () => {
      const repository = makeRepository();
      const result = await executeGit({
        cwd: repository,
        command: {
          args: ["ait-command-that-does-not-exist"],
          purpose: "local",
        },
      });
  
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.data.exitCode).not.toBe(0);
      expect(result.data.signal).toBeNull();
      expect(result.data.failureKind).toBe("unknown");
      expect(result.data.stderr).toMatch(/not a git command|unknown/i);
    });

  it("preserves raw output and quiet nonzero exits through source and compiled runner entry points", () => {
      const repository = makeRepository();
      const listing = ["ls-files", "-z"];
      const log = ["log", "-1", "--format=%B%x00"];
      const absent = ["show-ref", "--verify", "--quiet", "refs/heads/missing"];
      const results = [listing, log, absent].map((args) => runGitSync(repository, args));
  
      expect(results).toEqual([
        { status: 0, signal: null, stdout: "alpha.txt\0", stderr: "" },
        { status: 0, signal: null, stdout: "fixture\n\0\n", stderr: "" },
        { status: 1, signal: null, stdout: "", stderr: "" },
      ]);
  
      const script = [
        "const { runGitSync } = await import(process.argv[1]);",
        "const [cwd, commands] = process.argv.slice(2);",
        "const results = JSON.parse(commands).map(args => runGitSync(cwd, args));",
        "process.stdout.write(JSON.stringify(results));",
      ].join("\n");
      const child = spawnSync(process.execPath, [
        "--input-type=module", "--eval", script, compiledRunnerUrl(), repository,
        JSON.stringify([listing, log, absent]),
      ], { encoding: "utf8", timeout: 10_000, windowsHide: true });
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual(results);
    });
});

describe("unit_git_worker", () => {
  const TEMPORARY_PREFIX = "ait-git-runner-";

  const temporaryDirectories: string[] = [];

  const isolatedEnvironmentKeys = [
    "HOME",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_TERMINAL_PROMPT",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "GIT_TEMPLATE_DIR",
  ] as const;

  let previousEnvironment = new Map<string, string | undefined>();

  let isolatedGitRoot = "";

  let windowsTimeoutAliasPidFile: string | undefined;

  function makeTemporaryDirectory(): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), TEMPORARY_PREFIX));
    temporaryDirectories.push(directory);
    return directory;
  }

  function isOwnedTemporaryDirectory(directory: string): boolean {
    const base = path.resolve(os.tmpdir());
    const resolved = path.resolve(directory);
    const relative = path.relative(base, resolved);
    return (
      relative.length > 0 &&
      !relative.startsWith("..") &&
      !path.isAbsolute(relative) &&
      !relative.includes(path.sep) &&
      path.basename(resolved).startsWith(TEMPORARY_PREFIX)
    );
  }

  function nativeGitResult(
    cwd: string,
    args: string[],
    input?: string,
    environment: NodeJS.ProcessEnv = {},
  ) {
    return spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      input,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        ...environment,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "",
        SSH_ASKPASS: "",
      },
    });
  }

  function nativeGit(cwd: string, args: string[], input?: string): string {
    const result = nativeGitResult(cwd, args, input);
    if (result.error !== undefined || result.status !== 0) {
      throw result.error ?? new Error(result.stderr || "git exited " + String(result.status ?? "?"));
    }
    return result.stdout;
  }

  function makeRepository(): string {
    const repository = makeTemporaryDirectory();
    nativeGit(repository, ["init", "--quiet"]);
    nativeGit(repository, ["config", "user.name", "AIT Test"]);
    nativeGit(repository, ["config", "user.email", "ait@example.invalid"]);
    fs.writeFileSync(path.join(repository, "alpha.txt"), "alpha\n", "utf8");
    nativeGit(repository, ["add", "alpha.txt"]);
    nativeGit(repository, ["commit", "--quiet", "-m", "fixture"]);
    return repository;
  }

  function writeGitAlias(repository: string, alias: string, script: string): void {
    const scriptName = "ait-" + alias + ".mjs";
    fs.writeFileSync(path.join(repository, scriptName), script, "utf8");
    nativeGit(repository, ["config", "alias." + alias, "!node ./" + scriptName]);
  }

  async function waitForWindowsTimeoutAliasExit(pidFile: string): Promise<void> {
    const deadline = performance.now() + 5_000;
    let pid: number | undefined;
    while (performance.now() < deadline) {
      if (pid === undefined) {
        try {
          const record = fs.readFileSync(pidFile, "utf8");
          if (record.endsWith("\n")) pid = Number(record);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (pid !== undefined && (!Number.isSafeInteger(pid) || pid <= 0)) {
          throw new Error("Invalid timeout alias PID in " + pidFile);
        }
      }
      if (pid !== undefined) {
        try {
          process.kill(pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
          throw error;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(pid === undefined
      ? "Timed out waiting for the Windows timeout alias to write its PID to " + pidFile
      : "Timed out waiting for Windows timeout alias process " + pid + " to exit (" + pidFile + ")");
  }

  beforeEach(() => {
    previousEnvironment = new Map(
      isolatedEnvironmentKeys.map((key) => [key, process.env[key]]),
    );
    isolatedGitRoot = makeTemporaryDirectory();
    const home = path.join(isolatedGitRoot, "home");
    const xdg = path.join(isolatedGitRoot, "xdg");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(xdg, { recursive: true });
    const globalConfig = path.join(home, "global.gitconfig");
    const systemConfig = path.join(isolatedGitRoot, "system.gitconfig");
    fs.writeFileSync(globalConfig, "", "utf8");
    fs.writeFileSync(systemConfig, "", "utf8");
  
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_SYSTEM = systemConfig;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.GIT_TERMINAL_PROMPT = "0";
    process.env.GIT_ASKPASS = "";
    process.env.SSH_ASKPASS = "";
    delete process.env.GIT_TEMPLATE_DIR;
  });

  afterEach(async () => {
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    previousEnvironment.clear();
    isolatedGitRoot = "";
  
    const pidFile = windowsTimeoutAliasPidFile;
    windowsTimeoutAliasPidFile = undefined;
    const directories = temporaryDirectories.splice(0);
    const windowsAliasDirectory = pidFile === undefined ? undefined : path.dirname(pidFile);
    if (pidFile !== undefined) await waitForWindowsTimeoutAliasExit(pidFile);
    for (const directory of directories) {
      if (!isOwnedTemporaryDirectory(directory)) {
        throw new Error("Refusing to clean an unowned test directory: " + directory);
      }
      if (directory === windowsAliasDirectory) {
        // Windows can briefly keep handles open after the alias process has exited.
        await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } else {
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  });

  function repositoryWitness(repository: string) {
    return {
      head: nativeGit(repository, ["rev-parse", "HEAD"]),
      index: fs.readFileSync(path.join(repository, ".git", "index")),
      alpha: fs.readFileSync(path.join(repository, "alpha.txt")),
    };
  }

  function workerBridge(): (request: GitRequest) => GitResult {
    const worker = new URL(
      import.meta.url.endsWith(".ts") ? "../dist/src/git/worker.js" : "../src/git/worker.js",
      import.meta.url,
    );
    return createSyncFn<(request: GitRequest) => Promise<GitResult>>(worker, {
      execArgv: [],
      globalShims: [],
    });
  }

  it("keeps real quiet nonzero and stderr-producing Git exits authoritative with exact raw output", async () => {
      const repository = makeRepository();
      const before = repositoryWitness(repository);
      for (const args of [
        ["show-ref", "--verify", "--quiet", "refs/heads/missing"],
        ["rev-parse", "--verify", "missing-actual-ref"],
      ]) {
        const expected = nativeGitResult(repository, args);
        expect(expected.status).not.toBe(0);
  
        const actual = await runGit(repository, args);
  
        expect(actual).toEqual({
          status: expected.status,
          signal: null,
          stdout: expected.stdout,
          stderr: expected.stderr,
        });
      }
      expect(repositoryWitness(repository)).toEqual(before);
    });

  it("preserves actual exit 32 and NUL output through the ordinary runner", async () => {
      const repository = makeRepository();
      writeGitAlias(
        repository,
        "exit-thirty-two",
        "process.stdout.write('actual\\0output\\n');process.exit(32);\n",
      );
  
      const result = await runGit(repository, ["exit-thirty-two"]);
  
      expect(result).toEqual({
        status: 32,
        signal: null,
        stdout: "actual\0output\n",
        stderr: "",
      });
      expect(runGitSync(repository, ["status", "--porcelain"]).status).toBe(0);
    });

  it("fetches from an actual local remote using the original business argv and preserves selected commit", async () => {
      const remote = makeRepository();
      const repository = makeRepository();
      const expected = nativeGit(remote, ["rev-parse", "HEAD"]).trim();
      nativeGit(repository, ["remote", "add", "origin", remote]);
      const before = repositoryWitness(repository);
      const args = ["fetch", "--no-recurse-submodules", "origin", "refs/heads/*:refs/remotes/origin/*", "--tags"];
  
      const result = await runGit(repository, args, {
        remote: { url: remote, operation: "read" },
      });
  
      expect(result.status, result.stderr || result.error?.message).toBe(0);
      expect(result.signal).toBeNull();
      expect(result.error).toBeUndefined();
      expect(nativeGit(repository, ["rev-parse", "FETCH_HEAD"]).trim()).toBe(expected);
      expect(repositoryWitness(repository)).toEqual(before);
    });

  it("returns actual ordinary Git DTOs through the real synchronous bridge", () => {
      const repository = makeRepository();
      const request: GitRequest = {
        cwd: repository,
        args: ["ls-files", "-z"],
        options: { env: { ...process.env } },
      };
      expect(structuredClone(request)).toEqual(request);
  
      const result = workerBridge()(request);
  
      expect(result).toEqual({
        status: 0,
        signal: null,
        stdout: "alpha.txt\0",
        stderr: "",
      });
    });
});
