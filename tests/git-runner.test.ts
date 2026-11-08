/** [TDD]-git_runner_tests — unified Git runner integration contracts. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { executeGit, runGit, runGitSync } from "../src/git/runner.js";
import type {
  CredentialHandler,
  CredentialRequest,
  CredentialResponse,
  GitCredentialHandler,
  GitCredentialRequest,
  GitCredentialResponse,
  Purpose,
} from "../src/git/types.js";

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

function writeGitAlias(repository: string, alias: string, script: string): void {
  const scriptName = "ait-" + alias + ".mjs";
  fs.writeFileSync(path.join(repository, scriptName), script, "utf8");
  nativeGit(repository, ["config", "alias." + alias, "!node ./" + scriptName]);
}

function compiledRunnerUrl(): string {
  return new URL(
    import.meta.url.endsWith(".ts")
      ? "../dist/src/git/runner.js"
      : "../src/git/runner.js",
    import.meta.url,
  ).href;
}

function spawnExecuteGit(
  repository: string,
  alias: string,
  timeoutMs: number,
) {
  const script = [
    "const { executeGit } = await import(process.argv[1]);",
    "const result = await executeGit({",
    "  cwd: process.argv[2],",
    "  command: {",
    "    args: [process.argv[3]],",
    "    purpose: 'local',",
    "    timeoutMs: Number(process.argv[4]),",
    "  },",
    "});",
    "process.stdout.write(JSON.stringify(result));",
  ].join("\n");

  return spawnSync(process.execPath, [
    "--input-type=module",
    "--eval",
    script,
    compiledRunnerUrl(),
    repository,
    alias,
    String(timeoutMs),
  ], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 10_000,
    env: { ...process.env },
  });
}

async function waitForPathOrTimeout(target: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(target) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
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
    fs.rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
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
    const source = fs.readFileSync(path.join(import.meta.dirname, "git-runner.test.ts"), "utf8");
    for (const group of [
      "quality_git_runner_tests",
      "unit_git_runner",
      "unit_git_types",
      "unit_git_worker",
    ]) {
      expect(source).toContain('describe("' + group + '"');
    }
    expect(source).not.toMatch(/\b(?:describe|it|test)\.(?:only|skip|todo)\b/u);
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

describe("unit_git_worker", () => {
  it("preserves raw NUL-delimited and newline output", () => {
    const repository = makeRepository();
    fs.writeFileSync(path.join(repository, "space 中文.txt"), "content\n", "utf8");
    nativeGit(repository, ["add", "space 中文.txt"]);

    const result = runGitSync(repository, ["ls-files", "-z"]);

    expect(result).toMatchObject({ status: 0, signal: null, stderr: "" });
    expect(result.error).toBeUndefined();
    expect(result.stdout).toContain("alpha.txt\0");
    expect(result.stdout).toContain("space 中文.txt\0");
    expect(result.stdout.endsWith("\0")).toBe(true);
    const log = runGitSync(repository, ["log", "-1", "--format=%B%x00"]);
    expect(log.stdout).toBe("fixture\n\0\n");
  });

  it("delivers input only to the requested command", () => {
    const repository = makeRepository();
    const content = "stdin payload\nwith unicode 中文\n";
    const expected = nativeGit(repository, ["hash-object", "--stdin"], content).trim();

    const withInput = runGitSync(repository, ["hash-object", "--stdin"], { input: content });
    const following = runGitSync(repository, ["status", "--porcelain"]);

    expect(withInput.status).toBe(0);
    expect(withInput.stdout.trim()).toBe(expected);
    expect(following.status).toBe(0);
    expect(following.stdout).toBe("");
  });

  it("preserves quiet nonzero exit status with empty diagnostics", () => {
    const repository = makeRepository();
    const result = runGitSync(repository, ["show-ref", "--verify", "--quiet", "refs/heads/missing"]);

    expect(result.status).toBe(1);
    expect(result.signal).toBeNull();
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.error).toBeUndefined();
  });

  it("distinguishes non-repositories and missing working directories", () => {
    const nonRepository = makeTemporaryDirectory();
    const nonRepoResult = runGitSync(nonRepository, ["rev-parse", "--git-dir"]);
    expect(nonRepoResult.status).not.toBe(0);
    expect(nonRepoResult.stderr).toMatch(/not a git repository/i);

    const missing = path.join(makeTemporaryDirectory(), "does-not-exist");
    const missingResult = runGitSync(missing, ["status", "--porcelain"]);
    expect(missingResult.status).toBeNull();
    expect(missingResult.signal).toBeNull();
    expect(missingResult.error?.message).toBeTruthy();
  });

  it("reports an actual Git startup failure without manufacturing exit zero", () => {
    const repository = makeRepository();
    const emptyPath = makeTemporaryDirectory();
    const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    const result = runGitSync(repository, ["--version"], {
      env: { [pathKey]: emptyPath },
    });

    expect(result.status).not.toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stdout).toBe("");
    expect(result.error?.message).toBeTruthy();
  });

  it("removes redirect and interactive environment while retaining trusted config paths", () => {
    const repository = makeRepository();
    const globalConfig = path.join(makeTemporaryDirectory(), "global.gitconfig");
    fs.writeFileSync(globalConfig, "[ait]\n\tmarker = trusted\n", "utf8");
    writeGitAlias(
      repository,
      "print-env",
      [
        "const names = [",
        "  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',",
        "  'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0',",
        "  'PAGER', 'EDITOR', 'VISUAL', 'PREFIX',",
        "  'GIT_TERMINAL_PROMPT', 'GIT_ASKPASS', 'SSH_ASKPASS',",
        "];",
        "process.stdout.write(JSON.stringify(Object.fromEntries(",
        "  names.map((name) => [name, process.env[name] ?? null]),",
        ")));",
      ].join("\n"),
    );

    const environment = runGitSync(repository, ["print-env"], {
      env: {
        GIT_DIR: path.join(repository, "bogus-git-dir"),
        GIT_WORK_TREE: path.join(repository, "bogus-work-tree"),
        GIT_INDEX_FILE: path.join(repository, "bogus-index"),
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "alias.status",
        GIT_CONFIG_VALUE_0: "!node -e process.exit(99)",
        GIT_TERMINAL_PROMPT: "1",
        GIT_ASKPASS: "definitely-not-a-program",
        SSH_ASKPASS: "definitely-not-a-program",
        PAGER: "definitely-not-a-program",
        EDITOR: "definitely-not-a-program",
        VISUAL: "definitely-not-a-program",
        PREFIX: "bogus-prefix",
      },
    });
    expect(environment.status).toBe(0);
    const values = JSON.parse(environment.stdout) as Record<string, string | null>;
    expect(values).toMatchObject({
      GIT_DIR: null,
      GIT_WORK_TREE: null,
      GIT_INDEX_FILE: null,
      GIT_CONFIG_COUNT: null,
      GIT_CONFIG_KEY_0: null,
      GIT_CONFIG_VALUE_0: null,
      PAGER: null,
      EDITOR: null,
      VISUAL: null,
      PREFIX: null,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
    });

    const config = runGitSync(repository, ["config", "--global", "--get", "ait.marker"], {
      env: { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" },
    });
    expect(config.status).toBe(0);
    expect(config.stdout.trim()).toBe("trusted");
  });

  it("removes inherited environment values deleted after the worker starts", () => {
    const repository = makeRepository();
    const script = [
      "const { runGitSync } = await import(process.argv[1]);",
      "const repository = process.argv[2];",
      "process.env.GIT_AUTHOR_NAME = 'Inherited Author';",
      "process.env.GIT_AUTHOR_EMAIL = 'inherited@example.invalid';",
      "const first = runGitSync(repository, ['var', 'GIT_AUTHOR_IDENT']);",
      "delete process.env.GIT_AUTHOR_NAME;",
      "delete process.env.GIT_AUTHOR_EMAIL;",
      "const second = runGitSync(repository, ['var', 'GIT_AUTHOR_IDENT']);",
      "process.stdout.write(JSON.stringify({ first, second }));",
    ].join("\n");
    const child = spawnSync(process.execPath, [
      "--input-type=module",
      "--eval",
      script,
      compiledRunnerUrl(),
      repository,
    ], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 10_000,
      env: { ...process.env },
    });

    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    const result = JSON.parse(child.stdout) as {
      first: { status: number | null; stdout: string };
      second: { status: number | null; stdout: string };
    };
    expect(result.first.status).toBe(0);
    expect(result.first.stdout).toContain("Inherited Author <inherited@example.invalid>");
    expect(result.second.status).toBe(0);
    expect(result.second.stdout).toContain("AIT Test <ait@example.invalid>");
    expect(result.second.stdout).not.toContain("Inherited Author");
  });

  it("scrubs DEBUG and Git trace settings for sensitive calls", () => {
    const repository = makeRepository();
    const secret = "runner-secret-must-not-appear";
    const result = runGitSync(repository, ["status", "--porcelain"], {
      sensitive: true,
      env: {
        DEBUG: secret,
        GIT_TRACE: "1",
        GIT_TRACE_PACKET: "1",
        GIT_TRACE_SETUP: "1",
      },
    });

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain(secret);
    expect(result.stderr).not.toContain(secret);
    expect(result.stderr).not.toMatch(/trace:/i);
    expect(result.error?.message ?? "").not.toContain(secret);
  });

  it("classifies an actual delayed Git alias as a timeout", async () => {
    const repository = makeRepository();
    const completed = path.join(repository, "delay-completed.marker");
    writeGitAlias(
      repository,
      "delay",
      [
        "import fs from 'node:fs';",
        "setTimeout(() => {",
        "  fs.writeFileSync(" + JSON.stringify(completed) + ", 'completed\\n', 'utf8');",
        "  process.exit(0);",
        "}, 300);",
      ].join("\n"),
    );

    const child = spawnExecuteGit(repository, "delay", 40);
    await waitForPathOrTimeout(completed, 2_000);

    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toMatchObject({
      ok: true,
      data: {
        exitCode: null,
        signal: null,
        failureKind: "timeout",
      },
    });
  }, 15_000);

  it("does not classify an ordinary Git alias exit 124 as a timeout", () => {
    const repository = makeRepository();
    writeGitAlias(repository, "exit-124", "process.exit(124);\n");

    const child = spawnExecuteGit(repository, "exit-124", 5_000);

    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toMatchObject({
      ok: true,
      data: {
        exitCode: 124,
        signal: null,
        failureKind: "unknown",
      },
    });
  }, 15_000);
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

  it("reads no getters and rejects symbol, sparse, accessor, and unknown input shapes without side effects", async () => {
    const repository = makeRepository();
    const action = ["config", "ait.sideEffect", "set"];
    let getterReads = 0;

    const topLevelGetter = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(topLevelGetter, "cwd", {
      enumerable: true,
      get() {
        getterReads += 1;
        return repository;
      },
    });
    Object.defineProperty(topLevelGetter, "command", {
      enumerable: true,
      value: { args: action, purpose: "local" },
    });

    const commandWithGetter = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(commandWithGetter, "args", {
      enumerable: true,
      get() {
        getterReads += 1;
        return action;
      },
    });
    Object.defineProperty(commandWithGetter, "purpose", {
      enumerable: true,
      value: "local",
    });

    const configWithGetter = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(configWithGetter, "ait.marker", {
      enumerable: true,
      get() {
        getterReads += 1;
        return "value";
      },
    });

    const symbolInput = {
      cwd: repository,
      command: { args: action, purpose: "local" },
    } as Record<PropertyKey, unknown>;
    Object.defineProperty(symbolInput, Symbol("hidden"), {
      enumerable: true,
      value: "unexpected",
    });

    const sparseArgs = new Array<string>(3);
    sparseArgs[0] = "config";
    sparseArgs[2] = "set";
    const symbolArgs = [...action] as Array<string> & Record<PropertyKey, unknown>;
    Object.defineProperty(symbolArgs, Symbol("hidden"), {
      enumerable: true,
      value: "unexpected",
    });

    const inputs: unknown[] = [
      topLevelGetter,
      { cwd: repository, command: commandWithGetter },
      {
        cwd: repository,
        command: { args: action, purpose: "local", config: configWithGetter },
      },
      symbolInput,
      { cwd: repository, command: { args: sparseArgs, purpose: "local" } },
      { cwd: repository, command: { args: symbolArgs, purpose: "local" } },
      {
        cwd: repository,
        command: { args: action, purpose: "local", unexpected: true },
      },
    ];

    for (const input of inputs) {
      const result = await executeUnknown(input);
      expect(result).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    }
    expect(getterReads).toBe(0);
    const sideEffect = nativeGitResult(repository, [
      "config",
      "--local",
      "--get",
      "ait.sideEffect",
    ]);
    expect(sideEffect.status).toBe(1);
    expect(sideEffect.stdout).toBe("");
  });

});

describe("unit_git_types", () => {
  it("keeps public credential callbacks assignable and rejects invalid type samples", async () => {
    const request: GitCredentialRequest = {
      url: "https://example.invalid/repository.git",
      operation: "read",
      reason: "missing",
      attempt: 1,
      canStore: false,
    };
    const response: GitCredentialResponse = {
      username: "alice",
      password: "fixture-secret",
      storage: "store",
    };
    const handler: GitCredentialHandler = async (
      received: GitCredentialRequest,
    ): Promise<GitCredentialResponse | null> => received.attempt === 1 ? response : null;
    const internalHandler: CredentialHandler = handler;
    const internalRequest: CredentialRequest = request;
    const internalResponse: CredentialResponse | null = await Promise.resolve(
      internalHandler(internalRequest),
    );

    expect(internalResponse).toEqual(response);

    if (false) {
      const invalidStorage: GitCredentialResponse = {
        username: "alice",
        password: "secret",
        // @ts-expect-error storage accepts only the literal "store"
        storage: "vault",
      };
      const invalidPassword: CredentialResponse = {
        username: "alice",
        // @ts-expect-error password is always a string
        password: 123,
      };
      const invalidOperation: CredentialRequest = {
        ...request,
        // @ts-expect-error credential operation is read or write
        operation: "delete",
      };
      // @ts-expect-error Git purpose is local, read, or write
      const invalidPurpose: Purpose = "clone";
      void invalidStorage;
      void invalidPassword;
      void invalidOperation;
      void invalidPurpose;
    }
  });
});
