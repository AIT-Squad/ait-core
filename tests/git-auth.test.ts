import { spawn, type ChildProcess } from "node:child_process";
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
import { inspectRepository, resolveRemoteContext } from "../src/git/credentials.js";
import { executeGit } from "../src/git/runner.js";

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
}

function captureProcess(
  executable: string,
  args: string[],
  { cwd, env, input }: FixtureProcessOptions,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  // Keep the Vitest event loop available while Git, its helpers, and Node run.
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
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

async function readExecutionFacts<Name extends string>(
  inputs: Record<Name, Parameters<typeof executeGit>[0]>,
  gitEnv: NodeJS.ProcessEnv,
): Promise<Record<Name, Awaited<ReturnType<typeof executeGit>>>> {
  const program = `
    process.stdin.setEncoding("utf8");
    let text = "";
    for await (const chunk of process.stdin) text += chunk;
    const { entry, inputs } = JSON.parse(text);
    const { executeGit } = await import(entry);
    const results = {};
    for (const [name, input] of Object.entries(inputs)) {
      results[name] = await executeGit(input);
    }
    process.stdout.write(JSON.stringify(results));
  `;
  const entry = pathToFileURL(join(repositoryRoot, "dist", "src", "git", "runner.js")).href;
  const { status, stdout, stderr } = await captureProcess(
    process.execPath, ["--input-type=module", "--eval", program], {
      cwd: process.cwd(),
      env: gitEnv,
      input: JSON.stringify({ entry, inputs }),
    },
  );
  if (status !== 0) throw new Error(`Fixture Node process exited with ${status}: ${stderr}`);
  return JSON.parse(stdout) as Record<Name, Awaited<ReturnType<typeof executeGit>>>;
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
): Promise<string> {
  const repository = mkdtempSync(join(fixture.root, `${name}-`));
  await git(repository, ["init", "--quiet", "--initial-branch=main"], gitEnv);
  await git(repository, ["config", "user.name", "AIT auth fixture"], gitEnv);
  await git(repository, ["config", "user.email", "fixture@example.invalid"], gitEnv);
  writeFileSync(join(repository, "tracked.txt"), "tracked fixture\n", "utf8");
  await git(repository, ["add", "tracked.txt"], gitEnv);
  await git(repository, ["commit", "--quiet", "-m", "fixture commit"], gitEnv);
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
    expect(source).toMatch(/^describe\("quality_git_auth_tests \|/mu);
    expect(source).toMatch(/^describe\("module_git_git_auth_tests \|/mu);
    expect(source).toMatch(/^describe\("module_resources_git_git_runner_tests \|/mu);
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
    const url = `${fixture.baseUrl}/alpha.git`;
    writeFileSync(
      isolated.config,
      `[credential "${url}"]\n\tuseHttpPath = ${sentinel}\n`,
      "utf8",
    );
    const before = readFileSync(isolated.config, "utf8");

    const result = await withProcessGitEnvironment(isolated.env, () =>
      resolveRemoteContext({ cwd: fixture.client, url, purpose: "read" }));

    expect(result).toMatchObject({ ok: false, code: "GIT_FAILED" });
    expect(JSON.stringify(result)).not.toContain(sentinel);
    expect(readFileSync(isolated.config, "utf8")).toBe(before);
    expect(existsSync(isolated.store)).toBe(false);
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
    const rejected = `${fixture.baseUrl}/alpha.git`;
    const denied = `${fixture.baseUrl}/denied.git`;
    await approve(rejected, "alice", secrets.replacement);
    await approve(denied, "alice", secrets.alice);
    const deniedStoreEntry = () => storeText().split(/\r?\n/u).find((entry) => entry.endsWith("/denied.git"));
    const storedDeniedCredential = deniedStoreEntry();

    const facts = await readExecutionFacts({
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

describe("module_resources_git_git_runner_tests | Git execution and repository state", { timeout: 60_000 }, () => {
  it("fetches a resolved local remote and reports its refs without changing the worktree", async () => {
    const isolated = isolatedGitEnvironment("local-fetch");
    const source = await createWorkingRepository("local-fetch-source", isolated.env);
    const cwd = await createWorkingRepository("local-fetch-client", isolated.env);
    const sourceUrl = pathToFileURL(source).href;
    const fetchedFile = "remote file.txt";
    writeFileSync(join(source, fetchedFile), "fetched content\n", "utf8");
    await git(source, ["add", fetchedFile], isolated.env);
    await git(source, ["commit", "--quiet", "-m", "publish local fixture"], isolated.env);
    const sourceHead = (await git(source, ["rev-parse", "HEAD"], isolated.env)).trim();

    await git(cwd, ["remote", "add", "origin", sourceUrl], isolated.env);
    writeFileSync(join(cwd, "staged.txt"), "staged locally\n", "utf8");
    await git(cwd, ["add", "staged.txt"], isolated.env);
    const tracked = join(cwd, "tracked.txt");
    writeFileSync(tracked, "edited locally\n", "utf8");
    const index = join(cwd, ".git", "index");
    const originalIndex = readFileSync(index);

    await withProcessGitEnvironment(isolated.env, async () => {
      const before = await inspectRepository({ cwd });
      expect(before).toMatchObject({
        ok: true,
        data: { available: true, branch: "main", staged: ["staged.txt"], modified: ["tracked.txt"], untracked: [] },
      });

      const remote = await resolveRemoteContext({ cwd, url: sourceUrl, purpose: "read" });
      expect(remote).toEqual({
        ok: true,
        data: { originalUrl: sourceUrl, effectiveUrl: sourceUrl, transport: "local", purpose: "read", username: null, useHttpPath: false },
      });
      if (!remote.ok) throw new Error(remote.error);

      const onCredential = vi.fn(() => null);
      const fetched = await executeGit({
        cwd,
        command: {
          args: ["fetch", "--no-recurse-submodules", "origin", "refs/heads/*:refs/remotes/origin/*", "--tags"],
          purpose: remote.data.purpose,
          remote: remote.data.originalUrl,
        },
        onCredential,
      });
      expect(fetched).toMatchObject({ ok: true, data: { exitCode: 0, signal: null, failureKind: "none" } });
      expect(onCredential).not.toHaveBeenCalled();
      expect((await git(cwd, ["rev-parse", "FETCH_HEAD"], isolated.env)).trim()).toBe(sourceHead);
      expect((await git(cwd, ["rev-parse", "refs/remotes/origin/main"], isolated.env)).trim()).toBe(sourceHead);

      const selected = await executeGit({
        cwd,
        command: { args: ["ls-tree", "-z", "--name-only", "refs/remotes/origin/main", "--", fetchedFile], purpose: "local" },
      });
      expect(selected).toEqual({
        ok: true,
        data: { exitCode: 0, signal: null, stdout: fetchedFile + "\0", stderr: "", failureKind: "none" },
      });
      const absent = await executeGit({
        cwd,
        command: { args: ["show-ref", "--verify", "--quiet", "refs/remotes/origin/not-fetched"], purpose: "local" },
      });
      expect(absent).toEqual({
        ok: true,
        data: { exitCode: 1, signal: null, stdout: "", stderr: "", failureKind: "unknown" },
      });
      expect(await inspectRepository({ cwd })).toEqual(before);
    });
    expect(readFileSync(index)).toEqual(originalIndex);
    expect(readFileSync(tracked, "utf8")).toBe("edited locally\n");
    expect(existsSync(isolated.store)).toBe(false);
  });
});
