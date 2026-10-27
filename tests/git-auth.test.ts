import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createCoreApi } from "../src/index.js";
import { executeAuthenticatedGit, withGitAuthentication } from "../src/git/credentials.js";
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
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync("git", args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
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

function isolatedGitEnvironment(name: string): { config: string; home: string; store: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(fixture.root, `${name}-`));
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

function remote(path = "alpha.git", operation: "read" | "write" = "read") {
  const url = `${fixture.baseUrl}/${path}`;
  return { url, operation, options: { env: env(), remote: { url, operation } } } as const;
}

async function execute(path = "alpha.git", operation: "read" | "write" = "read"): Promise<GitResult> {
  const target = remote(path, operation);
  return await executeAuthenticatedGit(fixture.client, ["ls-remote", target.url, "HEAD"], target.options);
}

function approve(url: string, username: string, password: string): void {
  execFileSync("git", ["credential", "approve"], { cwd: fixture.client, env: { ...process.env, ...env() }, input: `url=${url}\nusername=${username}\npassword=${password}\n\n`, encoding: "utf8" });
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
    git(repos, ["init", "--bare", name]);
    git(join(repos, name), ["symbolic-ref", "HEAD", "refs/heads/main"]);
  }
  const seed = join(root, "seed"); mkdirSync(seed); git(seed, ["init", "--initial-branch=main"]);
  git(seed, ["config", "user.name", "AIT auth fixture"]); git(seed, ["config", "user.email", "fixture@example.invalid"]);
  writeFileSync(join(seed, "README.md"), "isolated smart HTTP authentication fixture\n", "utf8");
  git(seed, ["add", "README.md"]); git(seed, ["commit", "-m", "seed"]);
  for (const name of ["alpha.git", "beta.git", "public.git", "denied.git"]) {
    git(seed, ["push", join(repos, name), "main"]);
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
  if (fixture?.root.startsWith(join(tmpdir(), "ait-git-auth-v018-"))) {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

beforeEach(() => { writeFileSync(fixture.store, "", "utf8"); });

describe("Git authentication against an isolated smart HTTP server", { timeout: 30_000 }, () => {
  it("uses an existing helper credential without invoking the callback", async () => {
    const target = remote(); approve(target.url, "alice", secrets.alice);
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
    const unrelated = remote("alpha.git"); approve(unrelated.url, "alice", secrets.alice);
    const before = storeText(); let calls = 0;
    const result = await withGitAuthentication({ onCredential: () => { calls += 1; return { username: "alice", password: secrets.alice }; } }, () => execute("public.git"));
    expect(result.status).toBe(0); expect(calls).toBe(0); expect(storeText()).toBe(before);
  });

  it("suppresses credential and remote trace output even when tracing is inherited", async () => {
    const target = remote(); approve(target.url, "alice", secrets.alice);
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
    const target = remote("beta.git"); approve(target.url, "alice", secrets.alice); approve(target.url, "bob", secrets.bob);
    let calls = 0;
    const result = await withGitAuthentication({ username: "bob", onCredential: () => { calls += 1; return null; } }, () => execute("beta.git"));
    expect(result.status).toBe(0); expect(calls).toBe(0);
  });

  it("allows one bounded replacement after a rejected credential", async () => {
    const rejected = ["dummy", "rejected", "token", "v018"].join("-");
    const target = remote(); approve(target.url, "alice", rejected); let calls = 0;
    const result = await withGitAuthentication({ onCredential: (request) => { calls += 1; expect(request.reason).toBe("rejected"); return { username: "replacement", password: secrets.replacement }; } }, () => execute());
    expect(result.status).toBe(0); expect(calls).toBe(1); expect(allText(result)).not.toContain(rejected);
  });

  it("classifies 403 as denied and retains the stored credential", async () => {
    const target = remote("denied.git"); approve(target.url, "alice", secrets.alice); const before = storeText();
    const result = await withGitAuthentication({}, () => execute("denied.git"));
    expect(code(result)).toBe("GIT_REMOTE_ACCESS_DENIED"); expect(storeText()).toBe(before);
  });

  it("does not replace a forbidden account with another password for the same account", async () => {
    const target = remote("denied.git"); approve(target.url, "alice", secrets.alice); const before = storeText();
    const result = await withGitAuthentication({ onCredential: () => ({ username: "alice", password: secrets.replacement }) }, () => execute("denied.git"));
    expect(code(result)).toBe("GIT_REMOTE_ACCESS_DENIED"); expect(storeText()).toBe(before);
  });

  it("can switch account after permission denial and retains the other account", async () => {
    const target = remote("beta.git"); approve(target.url, "alice", secrets.alice);
    const result = await withGitAuthentication({ onCredential: (request) => {
      expect(request.reason).toBe("denied"); return { username: "bob", password: secrets.bob };
    } }, () => execute("beta.git"));
    expect(result.status).toBe(0); expect(storeText()).toContain(secrets.alice); expect(storeText()).toContain(secrets.bob);
  });

  it("stops after a single rejected replacement", async () => {
    const target = remote(); approve(target.url, "alice", "wrong-fixture-password"); let calls = 0;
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
    expect(git(fixture.client, ["config", "--global", "--get-urlmatch", "credential.helper", target.url], isolated.env).trim()).toBe("store");
    expect(git(fixture.client, ["config", "--global", "--get-urlmatch", "credential.useHttpPath", target.url], isolated.env).trim()).toBe("true");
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
    git(local, ["init", "--quiet"], isolated.env);
    git(local, ["config", `credential.${target.url}.helper`, ""], isolated.env);
    try {
      const result = await withGitAuthentication({ onCredential: (request) => {
        expect(request.canStore).toBe(false); return { username: "alice", password: secrets.alice, storage: "store" };
      } }, () => executeAuthenticatedGit(local, ["ls-remote", target.url, "HEAD"], {
        env: isolated.env, remote: target.options.remote,
      }));
      expect(code(result)).toBe("GIT_CREDENTIAL_STORE_FAILED"); expect(existsSync(isolated.store)).toBe(false);
    } finally {
      git(local, ["config", "--unset-all", `credential.${target.url}.helper`], isolated.env);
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
    const previousCwd = process.cwd();
    const previousConfig = process.env.GIT_CONFIG_GLOBAL;
    const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    const previousXdg = process.env.XDG_CONFIG_HOME;
    let calls = 0;
    try {
      process.env.GIT_CONFIG_GLOBAL = isolated.config;
      process.env.GIT_CONFIG_NOSYSTEM = "1";
      process.env.HOME = isolated.home;
      process.env.USERPROFILE = isolated.home;
      process.env.XDG_CONFIG_HOME = String(isolated.env.XDG_CONFIG_HOME);
      git(cwd, ["config", "--global", `url.${fixture.baseUrl}/.insteadOf`, "https://ait-fixture.invalid/"], isolated.env);
      process.chdir(cwd);
      const api = createCoreApi({ onCredential: async (request: GitCredentialRequest) => {
        calls += 1;
        expect(request.reason).toBe("missing");
        expect(request.canStore).toBe(false);
        await Promise.resolve();
        return { username: "alice", password: secrets.alice, storage: "store" };
      } });
      process.chdir(previousCwd);
      const result = await api.project.clone({ docsUrl: "https://ait-fixture.invalid/alpha.git" });
      expect(calls).toBe(1);
      expect(JSON.stringify(result)).not.toContain(secrets.alice);
      expect(result).toMatchObject({ ok: false, code: "REPOSITORIES_INVALID" });
    } finally {
      process.chdir(previousCwd);
      if (previousConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previousConfig;
      if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousUserProfile;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg;
    }
  }, 30_000);

  it("reports a stable safe code when the CLI has no TTY for credential input", async () => {
    const entry = pathToFileURL(join(repositoryRoot, "dist", "src", "cli", "authentication.js")).href;
    const program = "const m=await import(process.argv[1]);try{await m.requestGitCredential({url:'http://127.0.0.1/repo.git',operation:'read',reason:'missing',attempt:1,canStore:true});console.log('NO_ERROR')}catch(e){console.log(JSON.stringify({code:e.code,message:e.message}))}";
    const output = execFileSync(process.execPath, ["--input-type=module", "--eval", program, entry], {
      cwd: process.cwd(), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    });
    expect(JSON.parse(output) as { code: string }).toMatchObject({ code: "GIT_AUTH_REQUIRED" });
    expect(output).not.toContain(secrets.alice);
  });

  it("clones both authenticated repositories and pushes using the saved accounts", async () => {
    const source = mkdtempSync(join(fixture.root, "docs-source-"));
    const cwd = mkdtempSync(join(fixture.root, "full-clone-"));
    const isolated = isolatedGitEnvironment("full-clone-auth");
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
      git(source, ["config", "--global", `url.${fixture.baseUrl}/.insteadOf`, "https://ait-fixture.invalid/"], isolated.env);
      process.chdir(source);
      const setup = createCoreApi();
      expect(await setup.project.init({ name: "authenticated-fixture" })).toMatchObject({ ok: true });
      expect(await setup.project.setRepositories({ docsUrl: "https://ait-fixture.invalid/docs.git", hostUrl: "https://ait-fixture.invalid/beta.git", docsBranch: "main", hostBranch: "main" })).toMatchObject({ ok: true });
      const docs = join(source, "project-docs");
      git(docs, ["config", "user.name", "AIT auth fixture"]); git(docs, ["config", "user.email", "fixture@example.invalid"]);
      git(docs, ["checkout", "-B", "main"]); git(docs, ["add", "."]); git(docs, ["commit", "-m", "publish fixture"]);
      git(fixture.root, ["clone", "--bare", docs, join(fixture.root, "repos", "docs.git")]);
      process.chdir(cwd);
      const requested: string[] = [];
      const api = createCoreApi({ onCredential: async (request) => {
        requested.push(request.url);
        expect(request.reason).toBe("missing");
        expect(request.canStore).toBe(false);
        const nested = await api.project.clone({ docsUrl: "https://ait-fixture.invalid/docs.git" });
        expect(nested).toMatchObject({ ok: false, code: "USAGE_ERROR" });
        return request.url.endsWith("beta.git")
          ? { username: "bob", password: secrets.bob, storage: "store" }
          : { username: "alice", password: secrets.alice, storage: "store" };
      } });
      const cloned = await api.project.clone({ docsUrl: "https://ait-fixture.invalid/docs.git" });
      expect(cloned, JSON.stringify(cloned)).toMatchObject({ ok: true });
      expect(requested).toEqual([`${fixture.baseUrl}/docs.git`, `${fixture.baseUrl}/beta.git`]);
      expect(git(cwd, ["remote", "get-url", "--push", "origin"]).trim()).toBe(`${fixture.baseUrl}/beta.git`);
      git(cwd, ["config", "user.name", "AIT auth fixture"]); git(cwd, ["config", "user.email", "fixture@example.invalid"]);
      writeFileSync(join(cwd, "pushed.txt"), "real authenticated push\n", "utf8");
      git(cwd, ["add", "pushed.txt"]); git(cwd, ["commit", "-m", "authenticated push"]);
      const pushed = await api.publish.push();
      expect(pushed, JSON.stringify(pushed)).toMatchObject({ ok: true, data: { host: { status: "pushed" } } });
      expect(requested).toHaveLength(2);
      expect(readFileSync(isolated.config, "utf8")).not.toContain(secrets.alice);
      expect(readFileSync(isolated.config, "utf8")).not.toContain(secrets.bob);
      expect(readFileSync(isolated.store, "utf8")).toContain("/docs.git");
      expect(readFileSync(isolated.store, "utf8")).toContain("/beta.git");
      expect(git(join(fixture.root, "repos", "beta.git"), ["show", "main:pushed.txt"])).toBe("real authenticated push\n");
      expect(JSON.stringify({ cloned, pushed })).not.toContain(secrets.bob);
    } finally {
      process.chdir(previousCwd);
      if (previousConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previousConfig;
      if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousUserProfile;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg;
    }
  }, 60_000);

  it("returns one JSON result from the actual non-TTY clone CLI", () => {
    const cwd = mkdtempSync(join(fixture.root, "cli-clone-"));
    const result = spawnSync(process.execPath, [join(repositoryRoot, "dist/src/bin.js"), "clone", "https://ait-fixture.invalid/alpha.git", "--git-username", "alice"], {
      cwd, env: { ...process.env, ...env() }, encoding: "utf8", timeout: 30_000,
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: "GIT_AUTH_REQUIRED" });
    expect(result.stdout + result.stderr).not.toContain(secrets.alice);
    expect(storeText()).toBe("");
  });
});

