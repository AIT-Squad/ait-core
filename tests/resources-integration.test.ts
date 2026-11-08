// [TDD]-resources_integration_tests - independent parent acceptance for the resources domain.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { readConfiguration } from "../src/foundation/config.js";
import { fingerprint } from "../src/foundation/hash.js";
import {
  normalizePath,
  readBytes,
  withVerifiedOperation,
} from "../src/foundation/io.js";
import type {
  Before,
  OperationApproval,
  WriteSet,
} from "../src/foundation/types.js";
import {
  inspectRepository,
  resolveRemoteContext,
} from "../src/git/credentials.js";
import { executeGit } from "../src/git/runner.js";
import type { CredentialRequest, Execution } from "../src/git/types.js";
import type {
  ErrorCode,
  Failure,
  ProjectContext,
  Result,
  Sha256,
  VersionRef,
} from "../src/protocol/types.js";
import {
  executeMutation,
  prepareMutation,
  readMutation,
  type Outcome,
  type Plan,
  type PrepareInput,
} from "../src/transactions/mutations.js";

const TEMPORARY_PREFIX = "ait-resources-integration-";
const IDENTITY_REMOTE = "https://ait-resource.invalid/secure.git";
const FIXTURE_USERNAME = "resource-user";
const FIXTURE_PASSWORD = "fixture-resource-password-20261107";
const VERSION: VersionRef = { kind: "version", id: "v0.21" };
const PURPOSE = "generation.prepare";

let temporaryRoots: string[] = [];
let mutationSequence = 0;
let httpFixturePromise: Promise<HttpFixture> | undefined;

interface ProjectFixture {
  root: string;
  recoveryRoot: string;
  project: ProjectContext;
  sharedPath: string;
  localPath: string;
  specRelative: string;
  specPath: string;
  targetRelative: string;
  targetPath: string;
  unrelatedPath: string;
  baselinePath: string;
}

interface ResourceInputs {
  configFingerprint: Sha256;
  specRelative: string;
  specBytes: Uint8Array;
  specSha256: Sha256;
  targetRelative: string;
  targetAbsolute: string;
  remote: string;
  revision: Sha256;
}

interface GitEnvironment {
  config: string;
  store: string;
  env: NodeJS.ProcessEnv;
}

interface HttpFixture {
  root: string;
  baseUrl: string;
  head: string;
  server: ChildProcess;
}

function rawSha256(value: Uint8Array | string): Sha256 {
  return createHash("sha256").update(value).digest("hex");
}

function ok<T>(data: T): Result<T> {
  return { ok: true, data };
}

function failed(code: ErrorCode, error: string = code): Failure {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [],
      retryable: code === "STALE_INPUT",
      effect: "none",
      recoveryId: null,
    },
  };
}

function dataOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`${result.code}: ${result.error}`);
  }
  return result.data;
}

function createTemporaryRoot(label: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${TEMPORARY_PREFIX}${label}-`));
  temporaryRoots.push(root);
  return root;
}

function isSafeTemporaryRoot(root: string): boolean {
  const resolved = path.resolve(root);
  const temporary = path.resolve(os.tmpdir());
  const relative = path.relative(temporary, resolved);
  return (
    relative.length > 0 &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative) &&
    path.basename(resolved).startsWith(TEMPORARY_PREFIX)
  );
}

function cleanupRegisteredRoots(): void {
  const roots = [...new Set(temporaryRoots)].reverse();
  temporaryRoots = [];
  for (const root of roots) {
    if (!isSafeTemporaryRoot(root)) {
      throw new Error(`refusing fixture cleanup outside the verified temporary scope: ${root}`);
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

afterEach(() => {
  cleanupRegisteredRoots();
});

afterAll(async () => {
  if (httpFixturePromise === undefined) return;
  const fixture = await httpFixturePromise;
  if (fixture.server.exitCode === null) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2_000);
      timer.unref();
      fixture.server.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      fixture.server.kill();
    });
  }
  if (isSafeTemporaryRoot(fixture.root)) {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

function makeProjectFixture(): ProjectFixture {
  const root = createTemporaryRoot("project");
  const recoveryRoot = createTemporaryRoot("recovery");
  const docsRoot = path.join(root, "project-docs", "docs");
  const metaRoot = path.join(root, "project-docs", ".meta");
  fs.mkdirSync(path.join(docsRoot, "specifications"), { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });

  const specRelative = "project-docs/docs/specifications/resource specification.md";
  const targetRelative = "artifacts/resource result.bin";
  const sharedPath = path.join(metaRoot, "config.yaml");
  const localPath = path.join(metaRoot, "config.local.yaml");
  const specPath = path.join(root, ...specRelative.split("/"));
  const targetPath = path.join(root, ...targetRelative.split("/"));
  const unrelatedPath = path.join(root, "unrelated.keep");
  const baselinePath = path.join(root, "baseline.txt");

  fs.writeFileSync(
    sharedPath,
    [
      "acceptance_command: node --version",
      `resource_spec: \"${specRelative}\"`,
      `resource_target: \"${targetRelative}\"`,
      `resource_remote: \"${IDENTITY_REMOTE}\"`,
      "team_value: shared",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    localPath,
    "wrapperPath: C:/isolated/ait-wrapper.cmd\nmachine_value: local\n",
    "utf8",
  );
  fs.writeFileSync(
    specPath,
    Buffer.from("resource specification\r\nwith unicode: \u8d44\u6e90\n", "utf8"),
  );
  fs.writeFileSync(unrelatedPath, Buffer.from("unrelated bytes must survive\0\xff", "latin1"));
  fs.writeFileSync(baselinePath, "baseline tracked content\n", "utf8");

  return {
    root,
    recoveryRoot,
    project: {
      cwd: path.resolve(root),
      docsRoot: path.resolve(docsRoot),
      metaRoot: path.resolve(metaRoot),
    },
    sharedPath,
    localPath,
    specRelative,
    specPath,
    targetRelative,
    targetPath,
    unrelatedPath,
    baselinePath,
  };
}

async function readResourceInputs(
  fixture: ProjectFixture,
): Promise<Result<ResourceInputs>> {
  const configuration = await readConfiguration({
    project: fixture.project,
    profile: "spec-evolution/1",
  });
  if (!configuration.ok) return configuration;

  const specValue = configuration.data.effective.resource_spec;
  const targetValue = configuration.data.effective.resource_target;
  const remoteValue = configuration.data.effective.resource_remote;
  if (
    typeof specValue !== "string" ||
    typeof targetValue !== "string" ||
    typeof remoteValue !== "string"
  ) {
    return failed("SOURCE_INVALID", "resource configuration fields must be strings");
  }

  const spec = normalizePath({ scope: { root: fixture.project.cwd }, path: specValue });
  if (!spec.ok) return spec;
  const target = normalizePath({ scope: { root: fixture.project.cwd }, path: targetValue });
  if (!target.ok) return target;

  const state = await readBytes({
    scope: { root: fixture.project.cwd },
    path: spec.data.relative,
  });
  if (!state.ok) return state;
  if (state.data.state === "absent") {
    return failed("SOURCE_MISSING", `resource specification is absent: ${spec.data.relative}`);
  }
  if (state.data.state === "unreadable") {
    return failed("READ_FAILED", state.data.issue.message);
  }
  const hashed = fingerprint({ bytes: state.data.bytes, mode: "raw" });
  if (!hashed.ok) return hashed;
  if (hashed.data.sha256 !== state.data.sha256) {
    return failed("SOURCE_INVALID", "resource specification hash observations disagree");
  }

  const revision = rawSha256(Buffer.from(JSON.stringify({
    project: configuration.data.project,
    configuration: configuration.data.fingerprint,
    specification: {
      path: spec.data.relative,
      sha256: hashed.data.sha256,
    },
    target: target.data.relative,
    remote: remoteValue,
  }), "utf8"));

  return ok({
    configFingerprint: configuration.data.fingerprint,
    specRelative: spec.data.relative,
    specBytes: state.data.bytes,
    specSha256: hashed.data.sha256,
    targetRelative: target.data.relative,
    targetAbsolute: target.data.absolute,
    remote: remoteValue,
    revision,
  });
}

async function planResourceWrite(
  fixture: ProjectFixture,
  source: ResourceInputs,
  bytes: Uint8Array,
): Promise<Result<Plan>> {
  const beforeState = await readBytes({
    scope: { root: fixture.project.cwd },
    path: source.targetRelative,
  });
  if (!beforeState.ok) return beforeState;
  if (beforeState.data.state === "unreadable") {
    return failed("READ_FAILED", beforeState.data.issue.message);
  }
  const before: Before = beforeState.data.state === "loaded"
    ? { state: "loaded", sha256: beforeState.data.sha256 }
    : { state: "absent" };
  const writeSet: WriteSet = {
    scope: { root: fixture.project.cwd },
    changes: [{
      path: source.targetRelative,
      before,
      action: "write",
      bytes: new Uint8Array(bytes),
    }],
  };
  const mutationId = `resources-parent-${String(++mutationSequence).padStart(6, "0")}`;
  const requestFingerprint = rawSha256(Buffer.from(JSON.stringify({
    mutationId,
    configuration: source.configFingerprint,
    specification: source.specSha256,
    target: source.targetRelative,
    bytes: { sha256: rawSha256(bytes), length: bytes.byteLength },
    remote: source.remote,
  }), "utf8"));
  const input: PrepareInput = {
    project: fixture.project,
    mutationId,
    requestFingerprint,
    intent: {
      version: VERSION,
      purpose: PURPOSE,
      sourceRevision: source.revision,
    },
    fileSets: [writeSet],
    recoveryRoot: fixture.recoveryRoot,
  };
  return prepareMutation(input);
}

async function executeResourceWrite(
  fixture: ProjectFixture,
  source: ResourceInputs,
  plan: Plan,
  onExecute?: () => void,
): Promise<Result<Outcome>> {
  const observe = async (): Promise<Result<{ revision: Sha256 }>> => {
    const current = await readResourceInputs(fixture);
    if (!current.ok) return current;
    if (current.data.revision !== source.revision) {
      return failed("STALE_INPUT", "resource configuration or specification changed");
    }
    return ok({ revision: current.data.revision });
  };

  return withVerifiedOperation({
    authorize: async () => {
      const current = await observe();
      if (!current.ok) return current;
      return ok<OperationApproval>({
        project: fixture.project,
        version: VERSION,
        purpose: PURPOSE,
        expectedRevision: current.data.revision,
        grants: plan.executionUses.map((use) => use.grant),
      });
    },
    revalidate: async (approval) => {
      const current = await observe();
      if (!current.ok) return current;
      if (current.data.revision !== approval.expectedRevision) {
        return failed("STALE_INPUT", "resource approval revision changed");
      }
      return ok({ revision: approval.expectedRevision });
    },
    execute: (operation) => {
      onExecute?.();
      return executeMutation({ operation, plan });
    },
  });
}

async function runGitSuccess(cwd: string, args: readonly string[]): Promise<Execution> {
  const result = dataOf(await executeGit({
    cwd,
    command: { args, purpose: "local" },
  }));
  expect(result.exitCode).toBe(0);
  expect(result.signal).toBeNull();
  expect(result.failureKind).toBe("none");
  return result;
}

async function initializeRepository(fixture: ProjectFixture): Promise<string> {
  await runGitSuccess(fixture.root, ["init", "--quiet", "--initial-branch=main"]);
  await runGitSuccess(fixture.root, ["config", "user.name", "AIT resources fixture"]);
  await runGitSuccess(fixture.root, ["config", "user.email", "resources@example.invalid"]);
  await runGitSuccess(fixture.root, ["config", "commit.gpgsign", "false"]);
  await runGitSuccess(fixture.root, ["add", "--", path.basename(fixture.baselinePath)]);
  await runGitSuccess(fixture.root, ["commit", "--quiet", "-m", "resource baseline"]);
  const state = dataOf(await inspectRepository({ cwd: fixture.root }));
  if (!state.available || state.head === null) throw new Error("expected initialized repository HEAD");
  return state.head;
}

function makeGitEnvironment(baseUrl: string, helper?: string): GitEnvironment {
  const configRoot = createTemporaryRoot("git-config");
  const xdg = path.join(configRoot, "xdg");
  const config = path.join(configRoot, "gitconfig");
  const store = path.join(configRoot, "credentials.store");
  const selectedHelper = helper ?? `store --file=${store.replace(/\\/gu, "/")}`;
  fs.mkdirSync(xdg);
  fs.writeFileSync(
    config,
    [
      `[url "${baseUrl}/"]`,
      `\tinsteadOf = https://ait-resource.invalid/`,
      `[credential "${baseUrl}/secure.git"]`,
      `\thelper = ${selectedHelper}`,
      "\tuseHttpPath = true",
      "",
    ].join("\n"),
    "utf8",
  );
  return {
    config,
    store,
    env: {
      GIT_CONFIG_GLOBAL: config,
      GIT_CONFIG_NOSYSTEM: "1",
      XDG_CONFIG_HOME: xdg,
    },
  };
}

async function withProcessGitEnvironment<T>(
  overrides: NodeJS.ProcessEnv,
  work: () => Promise<T>,
): Promise<T> {
  const keys = new Set([
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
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

function directoryContains(root: string, needle: string): boolean {
  const bytes = Buffer.from(needle, "utf8");
  if (!fs.existsSync(root)) return false;
  const visit = (directory: string): boolean => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (visit(absolute)) return true;
      } else if (fs.readFileSync(absolute).includes(bytes)) {
        return true;
      }
    }
    return false;
  };
  return visit(root);
}

function fixtureGit(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", [...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("loopback fixture did not receive a TCP port"));
        return;
      }
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

async function waitForHttpFixture(baseUrl: string, server: ChildProcess): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (server.exitCode !== null) {
      throw new Error(`smart HTTP fixture exited before readiness: ${server.exitCode}`);
    }
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      // The loopback server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("smart HTTP fixture did not become ready");
}

function writeHttpServerScript(target: string): void {
  fs.writeFileSync(target, String.raw`
const { createServer } = require("node:http");
const { spawn } = require("node:child_process");
const { Buffer } = require("node:buffer");
const root = process.argv[2];
const port = Number(process.argv[3]);
const expectedUser = process.env.AIT_RESOURCE_USER;
const expectedPassword = process.env.AIT_RESOURCE_PASSWORD;
function challenge(res, status) {
  res.writeHead(status, { "WWW-Authenticate": 'Basic realm="ait-resources"', "Content-Type": "text/plain" });
  res.end(status === 401 ? "authentication required" : "repository not found");
}
createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
  const requestUrl = new URL(req.url, "http://fixture.invalid");
  if (!requestUrl.pathname.startsWith("/secure.git")) { challenge(res, 404); return; }
  const authorization = req.headers.authorization || "";
  const decoded = authorization.startsWith("Basic ")
    ? Buffer.from(authorization.slice(6), "base64").toString("utf8")
    : "";
  const separator = decoded.indexOf(":");
  const username = separator < 0 ? "" : decoded.slice(0, separator);
  const password = separator < 0 ? "" : decoded.slice(separator + 1);
  if (username !== expectedUser || password !== expectedPassword) { challenge(res, 401); return; }
  const child = spawn("git", ["http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: requestUrl.pathname,
      QUERY_STRING: requestUrl.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers["content-type"] || "",
      CONTENT_LENGTH: req.headers["content-length"] || "",
      REMOTE_USER: username,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let headers = Buffer.alloc(0);
  let sent = false;
  child.stdout.on("data", chunk => {
    if (sent) { res.write(chunk); return; }
    headers = Buffer.concat([headers, chunk]);
    const marker = headers.indexOf("\r\n\r\n");
    if (marker < 0) return;
    const lines = headers.subarray(0, marker).toString("utf8").split("\r\n");
    let status = 200;
    const output = {};
    for (const line of lines) {
      const index = line.indexOf(":");
      if (index < 0) continue;
      const key = line.slice(0, index);
      const value = line.slice(index + 1).trim();
      if (key.toLowerCase() === "status") status = Number(value.slice(0, 3));
      else output[key] = value;
    }
    res.writeHead(status, output);
    sent = true;
    res.write(headers.subarray(marker + 4));
  });
  child.stdout.on("end", () => { if (!sent) res.writeHead(500); res.end(); });
  child.on("error", () => { if (!sent) res.writeHead(500); res.end(); });
  req.pipe(child.stdin);
  child.stderr.resume();
}).listen(port, "127.0.0.1");
`, "utf8");
}

async function startHttpFixture(): Promise<HttpFixture> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${TEMPORARY_PREFIX}http-`));
  const repositories = path.join(root, "repositories");
  const seed = path.join(root, "seed");
  const configRoot = path.join(root, "git-config");
  const xdg = path.join(configRoot, "xdg");
  const globalConfig = path.join(configRoot, "gitconfig");
  fs.mkdirSync(repositories);
  fs.mkdirSync(seed);
  fs.mkdirSync(xdg, { recursive: true });
  fs.writeFileSync(globalConfig, "", "utf8");
  const gitEnv: NodeJS.ProcessEnv = {
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    XDG_CONFIG_HOME: xdg,
  };

  fixtureGit(repositories, ["init", "--quiet", "--bare", "secure.git"], gitEnv);
  fixtureGit(path.join(repositories, "secure.git"), ["symbolic-ref", "HEAD", "refs/heads/main"], gitEnv);
  fixtureGit(seed, ["init", "--quiet", "--initial-branch=main"], gitEnv);
  fixtureGit(seed, ["config", "user.name", "AIT resources HTTP fixture"], gitEnv);
  fixtureGit(seed, ["config", "user.email", "http-fixture@example.invalid"], gitEnv);
  fs.writeFileSync(path.join(seed, "README.md"), "isolated resource remote\n", "utf8");
  fixtureGit(seed, ["add", "README.md"], gitEnv);
  fixtureGit(seed, ["commit", "--quiet", "-m", "resource remote seed"], gitEnv);
  fixtureGit(seed, ["push", "--quiet", path.join(repositories, "secure.git"), "main"], gitEnv);
  const head = fixtureGit(
    path.join(repositories, "secure.git"),
    ["rev-parse", "refs/heads/main"],
    gitEnv,
  ).trim();

  const script = path.join(root, "server.cjs");
  writeHttpServerScript(script);
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [script, repositories, String(port)], {
    env: {
      ...process.env,
      ...gitEnv,
      AIT_RESOURCE_USER: FIXTURE_USERNAME,
      AIT_RESOURCE_PASSWORD: FIXTURE_PASSWORD,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  server.stdout?.resume();
  server.stderr?.resume();
  await waitForHttpFixture(baseUrl, server);
  return { root, baseUrl, head, server };
}

async function getHttpFixture(): Promise<HttpFixture> {
  httpFixturePromise ??= startHttpFixture();
  return httpFixturePromise;
}

describe("quality_resources_integration_tests", () => {
  it("restores isolated Git configuration after a failing fixture and cleans only registered roots", async () => {
    const tracked = createTemporaryRoot("quality-cleanup");
    const unregistered = fs.mkdtempSync(path.join(os.tmpdir(), "ait-resources-unregistered-"));
    const config = path.join(tracked, "gitconfig");
    const xdg = path.join(tracked, "xdg");
    fs.mkdirSync(xdg);
    fs.writeFileSync(config, "", "utf8");
    const keys = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "XDG_CONFIG_HOME"];
    const before = new Map(keys.map((key) => [key, process.env[key]]));

    await expect(withProcessGitEnvironment({
      GIT_CONFIG_GLOBAL: config,
      GIT_CONFIG_NOSYSTEM: "1",
      XDG_CONFIG_HOME: xdg,
    }, async () => {
      expect(process.env.GIT_CONFIG_GLOBAL).toBe(config);
      expect(process.env.XDG_CONFIG_HOME).toBe(xdg);
      throw new Error("injected fixture failure");
    })).rejects.toThrow("injected fixture failure");
    for (const [key, value] of before) expect(process.env[key]).toBe(value);

    cleanupRegisteredRoots();
    expect(fs.existsSync(tracked)).toBe(false);
    expect(fs.existsSync(unregistered)).toBe(true);
    fs.rmSync(unregistered, { recursive: true, force: true });
  });

  it("observes a real link-swap escape while preserving both byte sources", async () => {
    const root = createTemporaryRoot("quality-link-root");
    const outside = createTemporaryRoot("quality-link-outside");
    const inside = path.join(root, "inside");
    const link = path.join(root, "current");
    const insideBytes = Buffer.from("inside bytes\0\u8d44\u6e90", "utf8");
    const outsideBytes = Buffer.from("outside bytes must remain", "utf8");
    fs.mkdirSync(inside);
    fs.writeFileSync(path.join(inside, "payload.bin"), insideBytes);
    fs.writeFileSync(path.join(outside, "payload.bin"), outsideBytes);
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(inside, link, linkType);

    const first = dataOf(await readBytes({
      scope: { root },
      path: "current/payload.bin",
    }));
    expect(first.state).toBe("loaded");
    if (first.state !== "loaded") throw new Error("expected loaded link target");
    expect(Buffer.from(first.bytes)).toEqual(insideBytes);

    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(outside, link, linkType);
    expect(await readBytes({ scope: { root }, path: "current/payload.bin" }))
      .toMatchObject({ ok: false, code: "INVALID_PATH" });
    expect(fs.readFileSync(path.join(inside, "payload.bin"))).toEqual(insideBytes);
    expect(fs.readFileSync(path.join(outside, "payload.bin"))).toEqual(outsideBytes);
  });
});

describe(
  "module_resources_resources_integration_tests",
  { timeout: 60_000 },
  () => {
    it("combines one configuration and source identity with a file transaction, local Git commit, and authenticated HTTP read", async () => {
      const http = await getHttpFixture();
      const fixture = makeProjectFixture();
      const gitEnvironment = makeGitEnvironment(http.baseUrl);
      const gitConfigBefore = fs.readFileSync(gitEnvironment.config);
      const originalSpec = fs.readFileSync(fixture.specPath);
      const originalShared = fs.readFileSync(fixture.sharedPath);
      const originalLocal = fs.readFileSync(fixture.localPath);
      const originalUnrelated = fs.readFileSync(fixture.unrelatedPath);
      const outputBytes = Buffer.from([
        0x00, 0x41, 0x49, 0x54, 0x0a, 0xe8, 0xb5, 0x84, 0xe6, 0xba, 0x90, 0xff,
      ]);
      const callbackRequests: CredentialRequest[] = [];
      let secondCallbackCalls = 0;
      let completedMutationId = "";

      await withProcessGitEnvironment(gitEnvironment.env, async () => {
        const baselineHead = await initializeRepository(fixture);
        const source = dataOf(await readResourceInputs(fixture));
        expect(source.specRelative).toBe(fixture.specRelative);
        expect(source.targetRelative).toBe(fixture.targetRelative);
        expect(source.targetAbsolute).toBe(path.resolve(fixture.targetPath));
        expect(source.remote).toBe(IDENTITY_REMOTE);
        expect(source.specSha256).toBe(rawSha256(originalSpec));

        const plan = dataOf(await planResourceWrite(fixture, source, outputBytes));
        completedMutationId = plan.input.mutationId;
        expect(fs.existsSync(fixture.targetPath)).toBe(false);
        expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
        const outcome = dataOf(await executeResourceWrite(fixture, source, plan));
        expect(outcome).toMatchObject({
          mutationId: plan.input.mutationId,
          status: "completed",
          replayed: false,
          issues: [],
        });
        expect(outcome.changed).toEqual([path.resolve(fixture.targetPath)]);
        expect(fs.readFileSync(fixture.targetPath)).toEqual(outputBytes);

        await runGitSuccess(fixture.root, ["add", "--", fixture.targetRelative]);
        await runGitSuccess(fixture.root, ["commit", "--quiet", "-m", "commit resource result"]);
        const committed = dataOf(await inspectRepository({ cwd: fixture.root }));
        if (!committed.available || committed.head === null) {
          throw new Error("expected committed resource repository");
        }
        expect(committed.directory).toBe(fixture.project.cwd);
        expect(committed.head).not.toBe(baselineHead);
        expect(committed.staged).toEqual([]);
        expect(committed.modified).toEqual([]);
        expect(committed.untracked).toContain(path.basename(fixture.unrelatedPath));

        const authenticated = await executeGit({
          cwd: fixture.root,
          command: {
            args: ["ls-remote", source.remote, "HEAD"],
            purpose: "read",
            remote: source.remote,
            timeoutMs: 30_000,
          },
          onCredential: (request) => {
            callbackRequests.push(request);
            return {
              username: FIXTURE_USERNAME,
              password: FIXTURE_PASSWORD,
            };
          },
        });
        expect(authenticated).toMatchObject({
          ok: true,
          data: { exitCode: 0, signal: null, failureKind: "none" },
        });
        if (!authenticated.ok) throw new Error(authenticated.error);
        expect(authenticated.data.stdout).toContain(http.head);
        expect(callbackRequests).toEqual([{
          url: `${http.baseUrl}/secure.git`,
          operation: "read",
          reason: "missing",
          attempt: 1,
          canStore: true,
        }]);

        const reused = await executeGit({
          cwd: fixture.root,
          command: {
            args: ["ls-remote", source.remote, "HEAD"],
            purpose: "read",
            remote: source.remote,
            timeoutMs: 30_000,
          },
          onCredential: () => {
            secondCallbackCalls += 1;
            return null;
          },
        });
        expect(reused).toMatchObject({
          ok: true,
          data: { exitCode: 0, failureKind: "none" },
        });
        expect(secondCallbackCalls).toBe(0);

        const remoteContext = dataOf(await resolveRemoteContext({
          cwd: fixture.root,
          url: source.remote,
          purpose: "read",
        }));
        expect(remoteContext).toEqual({
          originalUrl: IDENTITY_REMOTE,
          effectiveUrl: `${http.baseUrl}/secure.git`,
          transport: "http",
          purpose: "read",
          username: null,
          useHttpPath: true,
        });
        expect(JSON.stringify({ authenticated, reused, remoteContext }))
          .not.toContain(FIXTURE_PASSWORD);
      });

      const record = dataOf(await readMutation({
        project: fixture.project,
        recoveryRoot: fixture.recoveryRoot,
        mutationId: completedMutationId,
      }));
      expect(record).toMatchObject({
        state: "completed",
        canResume: false,
        canCompensate: false,
        outcome: { status: "completed" },
      });
      expect(fs.readFileSync(fixture.specPath)).toEqual(originalSpec);
      expect(fs.readFileSync(fixture.sharedPath)).toEqual(originalShared);
      expect(fs.readFileSync(fixture.localPath)).toEqual(originalLocal);
      expect(fs.readFileSync(fixture.unrelatedPath)).toEqual(originalUnrelated);
      expect(fs.readFileSync(gitEnvironment.store, "utf8")).toContain(FIXTURE_PASSWORD);
      expect(fs.readFileSync(gitEnvironment.config)).toEqual(gitConfigBefore);
      expect(directoryContains(fixture.root, FIXTURE_PASSWORD)).toBe(false);
      expect(directoryContains(fixture.recoveryRoot, FIXTURE_PASSWORD)).toBe(false);
    });

    it("rejects corrupt configuration and lexical or linked path escapes without changing unrelated state", async () => {
      const corrupt = makeProjectFixture();
      const localBefore = fs.readFileSync(corrupt.localPath);
      const unrelatedBefore = fs.readFileSync(corrupt.unrelatedPath);
      fs.writeFileSync(corrupt.sharedPath, "broken: [unterminated\n", "utf8");
      expect(await readConfiguration({
        project: corrupt.project,
        profile: "spec-evolution/1",
      })).toMatchObject({ ok: false, code: "CONFIG_UNREADABLE" });
      expect(fs.readFileSync(corrupt.localPath)).toEqual(localBefore);
      expect(fs.readFileSync(corrupt.unrelatedPath)).toEqual(unrelatedBefore);
      expect(fs.existsSync(corrupt.targetPath)).toBe(false);
      expect(fs.readdirSync(corrupt.recoveryRoot)).toEqual([]);

      const escaped = makeProjectFixture();
      const source = dataOf(await readResourceInputs(escaped));
      expect(normalizePath({
        scope: { root: escaped.project.cwd },
        path: "../outside.bin",
      })).toMatchObject({ ok: false, code: "INVALID_PATH" });
      const badInput: PrepareInput = {
        project: escaped.project,
        mutationId: `resources-invalid-${String(++mutationSequence).padStart(6, "0")}`,
        requestFingerprint: rawSha256("invalid-path-request"),
        intent: {
          version: VERSION,
          purpose: PURPOSE,
          sourceRevision: source.revision,
        },
        fileSets: [{
          scope: { root: escaped.project.cwd },
          changes: [{
            path: "../outside.bin",
            before: { state: "absent" },
            action: "write",
            bytes: new Uint8Array([1, 2, 3]),
          }],
        }],
        recoveryRoot: escaped.recoveryRoot,
      };
      expect(await prepareMutation(badInput)).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });

      const outside = createTemporaryRoot("module-link-outside");
      const outsideBytes = Buffer.from("outside remains untouched", "utf8");
      fs.writeFileSync(path.join(outside, "payload.bin"), outsideBytes);
      fs.symlinkSync(
        outside,
        path.join(escaped.root, "linked"),
        process.platform === "win32" ? "junction" : "dir",
      );
      expect(await readBytes({
        scope: { root: escaped.project.cwd },
        path: "linked/payload.bin",
      })).toMatchObject({ ok: false, code: "INVALID_PATH" });
      expect(fs.readFileSync(path.join(outside, "payload.bin"))).toEqual(outsideBytes);
      expect(fs.readdirSync(escaped.recoveryRoot)).toEqual([]);
      expect(fs.existsSync(escaped.targetPath)).toBe(false);
    });

    it("rejects a stale specification before persistence and preserves the external bytes", async () => {
      const fixture = makeProjectFixture();
      const source = dataOf(await readResourceInputs(fixture));
      const targetBytes = Buffer.from("planned result\0", "utf8");
      const plan = dataOf(await planResourceWrite(fixture, source, targetBytes));
      const unrelatedBefore = fs.readFileSync(fixture.unrelatedPath);
      const externalSpec = Buffer.from("externally changed specification\n", "utf8");
      fs.writeFileSync(fixture.specPath, externalSpec);
      let executeCalls = 0;

      expect(await executeResourceWrite(fixture, source, plan, () => {
        executeCalls += 1;
      })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      expect(executeCalls).toBe(0);
      expect(fs.existsSync(fixture.targetPath)).toBe(false);
      expect(fs.readFileSync(fixture.specPath)).toEqual(externalSpec);
      expect(fs.readFileSync(fixture.unrelatedPath)).toEqual(unrelatedBefore);
      expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
      expect(await readMutation({
        project: fixture.project,
        recoveryRoot: fixture.recoveryRoot,
        mutationId: plan.input.mutationId,
      })).toEqual({ ok: true, data: null });
    });

    it("keeps a broken credential-helper failure visible after a file participant succeeds", async () => {
      const http = await getHttpFixture();
      const fixture = makeProjectFixture();
      const helperSentinel = "broken-helper-secret-sentinel";
      const helper = `"!f() { echo ${helperSentinel} >&2; exit 7; }; f"`;
      const gitEnvironment = makeGitEnvironment(http.baseUrl, helper);
      const configBefore = fs.readFileSync(gitEnvironment.config);
      const unrelatedBefore = fs.readFileSync(fixture.unrelatedPath);
      let callbackCalls = 0;

      await withProcessGitEnvironment(gitEnvironment.env, async () => {
        const baselineHead = await initializeRepository(fixture);
        const source = dataOf(await readResourceInputs(fixture));
        const outputBytes = Buffer.from("file participant completed\0\xff", "latin1");
        const plan = dataOf(await planResourceWrite(fixture, source, outputBytes));
        const fileOutcome = dataOf(await executeResourceWrite(fixture, source, plan));
        expect(fileOutcome.status).toBe("completed");
        expect(fs.readFileSync(fixture.targetPath)).toEqual(outputBytes);

        const gitResult = await executeGit({
          cwd: fixture.root,
          command: {
            args: ["ls-remote", source.remote, "HEAD"],
            purpose: "read",
            remote: source.remote,
            timeoutMs: 30_000,
          },
          onCredential: () => {
            callbackCalls += 1;
            return {
              username: FIXTURE_USERNAME,
              password: FIXTURE_PASSWORD,
            };
          },
        });
        expect(gitResult).toMatchObject({ ok: false, code: "GIT_FAILED" });
        expect(callbackCalls).toBe(0);
        expect(JSON.stringify(gitResult)).not.toContain(helperSentinel);
        expect(JSON.stringify(gitResult)).not.toContain(FIXTURE_PASSWORD);

        const repository = dataOf(await inspectRepository({ cwd: fixture.root }));
        if (!repository.available) throw new Error("expected repository to remain available");
        expect(repository.head).toBe(baselineHead);
        expect(repository.staged).toEqual([]);
        expect(repository.modified).toEqual([]);
        expect(repository.untracked).toContain(fixture.targetRelative);
        expect(repository.untracked).toContain(path.basename(fixture.unrelatedPath));
      });

      expect(fs.readFileSync(gitEnvironment.config)).toEqual(configBefore);
      expect(fs.existsSync(gitEnvironment.store)).toBe(false);
      expect(fs.readFileSync(fixture.unrelatedPath)).toEqual(unrelatedBefore);
      expect(directoryContains(fixture.root, FIXTURE_PASSWORD)).toBe(false);
      expect(directoryContains(fixture.recoveryRoot, FIXTURE_PASSWORD)).toBe(false);
    });
  },
);
