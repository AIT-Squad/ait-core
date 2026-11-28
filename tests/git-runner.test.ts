/** [TDD]-git_runner:TEST */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { executeGit, runGit, runGitSync } from "../src/git/runner.js";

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

function executeUnknown(value: unknown): ReturnType<typeof executeGit> {
  return (executeGit as unknown as (input: unknown) => ReturnType<typeof executeGit>)(value);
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

describe("quality_git_runner_tests", () => {
  it("isolates Git HOME and configuration inside owned temporary resources", () => {
    const cwd = makeTemporaryDirectory();
    nativeGit(cwd, ["config", "--global", "ait.fixture", "isolated"]);

    const globalConfig = process.env.GIT_CONFIG_GLOBAL;
    expect(globalConfig).toBe(path.join(isolatedGitRoot, "home", "global.gitconfig"));
    expect(fs.readFileSync(globalConfig!, "utf8")).toContain("fixture = isolated");
    const origin = nativeGit(cwd, ["config", "--global", "--show-origin", "--get", "ait.fixture"]);
    expect(origin).toContain("isolated");
    expect(origin.replaceAll("\\", "/")).toContain(path.basename(globalConfig!));
    expect(temporaryDirectories.every(isOwnedTemporaryDirectory)).toBe(true);
  });

  it("collects every stable group without only, skip, or todo markers", () => {
    const suites = [
      ["git-runner.test.ts", ["quality_git_runner_tests", "unit_git_runner"]],
      ["git-types.unit.test.ts", ["unit_git_types"]],
      ["git-worker.unit.test.ts", ["unit_git_worker"]],
    ] as const;
    for (const [file, groups] of suites) {
      const source = fs.readFileSync(path.join(import.meta.dirname, file), "utf8");
      for (const group of groups) {
        expect(source, file).toContain('describe("' + group + '"');
      }
      expect(source, file).not.toMatch(/\b(?:describe|it|test)\.(?:only|skip|todo)\b/u);
    }
  });

  it("has no direct Git child-process calls and imports simple-git only in the worker", () => {
    const sourceRoot = path.resolve(import.meta.dirname, "../src");
    const files: string[] = [];
    const pending = [sourceRoot];
    while (pending.length > 0) {
      const directory = pending.pop()!;
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const target = path.join(directory, entry.name);
        if (entry.isDirectory()) pending.push(target);
        else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(target);
      }
    }

    const directGit = /\b(?:spawn|spawnSync|execFile|execFileSync|execSync)\s*\(\s*["'\x60]git["'\x60]/u;
    const simpleGitImports: string[] = [];
    for (const file of files) {
      const source = fs.readFileSync(file, "utf8");
      expect(source, path.relative(sourceRoot, file)).not.toMatch(directGit);
      if (/from\s+["']simple-git["']|import\s*\(\s*["']simple-git["']\s*\)/u.test(source)) {
        simpleGitImports.push(path.relative(sourceRoot, file).replaceAll("\\", "/"));
      }
    }
    expect(simpleGitImports).toEqual(["git/worker.ts"]);
  });
});

describe("unit_git_runner", () => {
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

  it("isolates throwing and rejecting progress handlers from the actual Git result", async () => {
    const repository = makeRepository();
    const throwing: string[] = [];
    const rejecting: string[] = [];

    const thrownResult = await executeGit({
      cwd: repository,
      command: { args: ["rev-parse", "--is-inside-work-tree"], purpose: "local" },
      onProgress(event) {
        throwing.push(event.status);
        throw new Error("observer threw");
      },
    });
    const rejectedResult = await executeGit({
      cwd: repository,
      command: { args: ["rev-parse", "--is-inside-work-tree"], purpose: "local" },
      async onProgress(event) {
        rejecting.push(event.status);
        throw new Error("observer rejected");
      },
    });
    await Promise.resolve();

    expect(thrownResult).toMatchObject({
      ok: true,
      data: { exitCode: 0, failureKind: "none" },
    });
    expect(rejectedResult).toMatchObject({
      ok: true,
      data: { exitCode: 0, failureKind: "none" },
    });
    expect(throwing).toEqual(["started", "completed"]);
    expect(rejecting).toEqual(["started", "completed"]);
  });

  it("rejects invalid purpose, remote, timeout, and unknown input fields before Git runs", async () => {
    const repository = makeRepository();
    const cases: Array<{ input: unknown; code: "USAGE_ERROR" | "INVALID_PATH" }> = [
      {
        input: {
          cwd: "relative",
          command: { args: ["status"], purpose: "local" },
        },
        code: "INVALID_PATH",
      },
      {
        input: {
          cwd: repository,
          command: { args: ["status"], purpose: "local", remote: "https://example.invalid/a.git" },
        },
        code: "USAGE_ERROR",
      },
      {
        input: {
          cwd: repository,
          command: { args: ["ls-remote"], purpose: "read" },
        },
        code: "USAGE_ERROR",
      },
      {
        input: {
          cwd: repository,
          command: {
            args: ["ls-remote"],
            purpose: "read",
            remote: "https://user:secret@example.invalid/a.git",
          },
        },
        code: "USAGE_ERROR",
      },
      {
        input: {
          cwd: repository,
          command: { args: ["status"], purpose: "local", timeoutMs: 0 },
        },
        code: "USAGE_ERROR",
      },
      {
        input: {
          cwd: repository,
          command: { args: ["status"], purpose: "local" },
          unexpected: true,
        },
        code: "USAGE_ERROR",
      },
    ];

    for (const entry of cases) {
      const result = await executeUnknown(entry.input);
      expect(result).toMatchObject({ ok: false, code: entry.code });
    }
  });

  it("rejects missing fields, invalid types, NUL, sparse arrays, and unknown fields without side effects", async () => {
    const repository = makeRepository();
    const action = ["config", "ait.sideEffect", "set"];
    const sparseArgs = new Array<string>(3);
    sparseArgs[0] = "config";
    sparseArgs[2] = "set";

    const inputs: unknown[] = [
      null,
      { cwd: repository },
      { command: { args: action, purpose: "local" } },
      { cwd: repository, command: { purpose: "local" } },
      { cwd: repository, command: { args: action } },
      {
        cwd: repository,
        command: { args: ["config", "ait.sideEffect", 123], purpose: "local" },
      },
      {
        cwd: repository,
        command: { args: action, purpose: "local", config: { "ait.marker": 123 } },
      },
      { cwd: repository, command: { args: ["config", "ait.sideEffect", "set\0"], purpose: "local" } },
      { cwd: repository, command: { args: sparseArgs, purpose: "local" } },
      {
        cwd: repository,
        command: { args: Object.assign([...action], { unexpected: true }), purpose: "local" },
      },
      { cwd: repository, command: { args: action, purpose: "local" }, unexpected: true },
      {
        cwd: repository,
        command: { args: action, purpose: "local", unexpected: true },
      },
    ];

    for (const input of inputs) {
      const result = await executeUnknown(input);
      expect(result).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    }
    const sideEffect = nativeGitResult(repository, [
      "config",
      "--local",
      "--get",
      "ait.sideEffect",
    ]);
    expect(sideEffect.status).toBe(1);
    expect(sideEffect.stdout).toBe("");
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

  it("reports unavailable working directories and Git launches as structured errors", async () => {
    const cwd = makeTemporaryDirectory();
    const missing = path.join(cwd, "missing");
    const result = await executeGit({ cwd: missing, command: { args: ["--version"], purpose: "local" } });
    expect(result).toMatchObject({ ok: false, code: "GIT_FAILED", error: expect.any(String) });

    const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    const failed = runGitSync(cwd, ["--version"], { env: { [pathKey]: cwd } });
    expect(failed).toMatchObject({
      signal: null,
      stdout: "",
      stderr: expect.any(String),
      error: { message: expect.stringMatching(/\bspawn git ENOENT\b/u) },
    });
    const { status } = failed;
    expect(
      status === null || (Number.isInteger(status) && status < 0),
      `Unexpected Git launch status: ${status}`,
    ).toBe(true);
  });

  it("uses the current caller environment on repeated executions", async () => {
    const repository = makeRepository();
    const input = { cwd: repository, command: { args: ["var", "GIT_AUTHOR_IDENT"], purpose: "local" } } as const;
    const priorAuthor = process.env.GIT_AUTHOR_NAME;
    try {
      process.env.GIT_AUTHOR_NAME = "Runtime Fixture Author";
      const first = await executeGit(input);
      expect(first).toMatchObject({ ok: true, data: { stdout: expect.stringContaining("Runtime Fixture Author") } });

      delete process.env.GIT_AUTHOR_NAME;
      const second = await executeGit(input);
      expect(second).toMatchObject({ ok: true, data: { stdout: expect.stringContaining("AIT Test") } });
    } finally {
      if (priorAuthor === undefined) delete process.env.GIT_AUTHOR_NAME;
      else process.env.GIT_AUTHOR_NAME = priorAuthor;
    }
  });
});
