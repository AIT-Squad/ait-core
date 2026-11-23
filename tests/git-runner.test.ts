/** [TDD]-git_runner_tests — unified Git runner integration contracts. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createSyncFn } from "synckit";
import { executeGit, runGit, runGitSync } from "../src/git/runner.js";
import type {
  CredentialHandler,
  CredentialRequest,
  CredentialResponse,
  GitCredentialHandler,
  GitCredentialRequest,
  GitCredentialResponse,
  GitRequest,
  GitResult,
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

function makeGitTemplateFixture(): { template: string; marker: string } {
  const root = makeTemporaryDirectory();
  const template = path.join(root, "template with spaces 中文");
  const marker = "ait-global-template.marker";
  fs.mkdirSync(template);
  fs.writeFileSync(path.join(template, marker), "controlled Git template\n", "utf8");
  nativeGit(root, ["config", "--global", "init.templateDir", template]);
  const control = makeTemporaryDirectory();
  nativeGit(control, ["init", "--quiet"]);
  expect(fs.readFileSync(path.join(control, ".git", marker), "utf8")).toBe("controlled Git template\n");
  return { template, marker };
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
  cwd: string,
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
    cwd,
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
  it("initializes an actual empty-template repository without copying the configured global template", () => {
    const { template, marker } = makeGitTemplateFixture();
    const cwd = makeTemporaryDirectory();
    const globalBefore = fs.readFileSync(process.env.GIT_CONFIG_GLOBAL!);
    const result = runGitSync(cwd, ["init", "--template=", "--initial-branch=ait-empty-template"], {
      config: ["core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null")],
      env: { GIT_TEMPLATE_DIR: template },
    });

    expect(result.status, result.stderr || result.error?.message).toBe(0);
    expect(result.error).toBeUndefined();
    expect(fs.lstatSync(path.join(cwd, ".git")).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(cwd, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/ait-empty-template\n");
    expect(fs.existsSync(path.join(cwd, ".git", marker))).toBe(false);
    expect(fs.readFileSync(process.env.GIT_CONFIG_GLOBAL!)).toEqual(globalBefore);
  });

  it("clones a real local repository with an empty template and treats template-like operands after -- as paths", async () => {
    const source = makeRepository();
    const expectedCommit = nativeGit(source, ["rev-parse", "HEAD"]).trim();
    const { template, marker } = makeGitTemplateFixture();
    const parent = makeTemporaryDirectory();
    const sourceName = "--template=source";
    const targetName = "--template=target";
    fs.renameSync(source, path.join(parent, sourceName));
    const globalBefore = fs.readFileSync(process.env.GIT_CONFIG_GLOBAL!);
    const result = await runGit(parent, ["clone", "--no-recurse-submodules", "--template=", "--", sourceName, targetName], {
      config: ["core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null")],
      env: { GIT_TEMPLATE_DIR: template },
    });
    const target = path.join(parent, targetName);

    expect(result.status, result.stderr || result.error?.message).toBe(0);
    expect(result.error).toBeUndefined();
    expect(nativeGit(target, ["rev-parse", "HEAD"]).trim()).toBe(expectedCommit);
    expect(fs.lstatSync(path.join(target, ".git")).isDirectory()).toBe(true);
    expect(fs.realpathSync(path.join(target, ".git"))).not.toBe(fs.realpathSync(path.join(parent, sourceName, ".git")));
    expect(fs.readFileSync(path.join(target, "alpha.txt"), "utf8")).toBe("alpha\n");
    expect(fs.existsSync(path.join(target, ".git", marker))).toBe(false);
    expect(fs.readFileSync(process.env.GIT_CONFIG_GLOBAL!)).toEqual(globalBefore);
  });

  it("removes GIT_TEMPLATE_DIR injection while retaining the independently configured global template", () => {
    const { marker } = makeGitTemplateFixture();
    const injected = path.join(makeTemporaryDirectory(), "injected-template");
    fs.mkdirSync(injected);
    fs.writeFileSync(path.join(injected, "ait-injected-template.marker"), "must not copy\n");
    const cwd = makeTemporaryDirectory();
    const result = runGitSync(cwd, ["init", "--quiet"], { env: { GIT_TEMPLATE_DIR: injected } });

    expect(result.status, result.stderr || result.error?.message).toBe(0);
    expect(result.error).toBeUndefined();
    expect(fs.readFileSync(path.join(cwd, ".git", marker), "utf8")).toBe("controlled Git template\n");
    expect(fs.existsSync(path.join(cwd, ".git", "ait-injected-template.marker"))).toBe(false);
  });

  const invalidTemplateRequests: Array<{ name: string; args: (template: string) => string[]; config?: (template: string) => string[] }> = [
    { name: "nonempty long template", args: (template) => ["init", "--template=" + template] },
    { name: "separated template path", args: (template) => ["init", "--template", template] },
    { name: "standalone templ abbreviation", args: (template) => ["init", "--templ=" + template] },
    { name: "standalone temp abbreviation", args: (template) => ["init", "--temp=" + template] },
    { name: "standalone t abbreviation", args: (template) => ["init", "--t=" + template] },
    { name: "standalone separated abbreviation", args: (template) => ["init", "--temp", template] },
    { name: "duplicate empty template", args: () => ["init", "--template=", "--template="] },
    { name: "second nonempty template", args: (template) => ["init", "--template=", "--template=" + template] },
    { name: "second templ abbreviation", args: (template) => ["init", "--template=", "--templ=" + template] },
    { name: "second temp abbreviation", args: (template) => ["init", "--template=", "--temp=" + template] },
    { name: "second t abbreviation", args: (template) => ["init", "--template=", "--t=" + template] },
    { name: "separated abbreviated template", args: (template) => ["init", "--template=", "--temp", template] },
    { name: "other subcommand", args: () => ["status", "--template="] },
    { name: "explicit init template config", args: () => ["init", "--template="], config: (template) => ["init.templateDir=" + template] },
    { name: "other explicit template config", args: () => ["init", "--template="], config: (template) => ["core.templateDir=" + template] },
    { name: "separated -c template config", args: (template) => ["init", "--template=", "-c", "init.templateDir=" + template] },
    { name: "attached -c template config", args: (template) => ["init", "--template=", "-cinit.templateDir=" + template] },
    { name: "attached config template", args: (template) => ["init", "--template=", "--config=init.templateDir=" + template] },
    { name: "config-env template", args: () => ["init", "--template=", "--config-env=init.templateDir=AIT_TEMPLATE_FIXTURE"] },
  ];

  it.each(invalidTemplateRequests)("rejects $name before creating a repository or copying a template", ({ args, config }) => {
    const { template, marker } = makeGitTemplateFixture();
    const cwd = makeTemporaryDirectory();
    const globalBefore = fs.readFileSync(process.env.GIT_CONFIG_GLOBAL!);
    const result = runGitSync(cwd, args(template), config === undefined ? {} : { config: config(template) });

    expect(result.status).not.toBe(0);
    expect(result.error?.message).toMatch(/template|allowUnsafeTemplateDir/i);
    expect(fs.existsSync(path.join(cwd, ".git"))).toBe(false);
    expect(fs.existsSync(path.join(cwd, marker))).toBe(false);
    expect(fs.readdirSync(cwd)).toEqual([]);
    expect(fs.readFileSync(process.env.GIT_CONFIG_GLOBAL!)).toEqual(globalBefore);
  });

  it("rejects a nonempty clone template before cloning the local source", async () => {
    const source = makeRepository();
    const { template } = makeGitTemplateFixture();
    const parent = makeTemporaryDirectory();
    const target = path.join(parent, "blocked-clone");
    const result = await runGit(parent, ["clone", "--template=" + template, "--", source, target]);

    expect(result.status).not.toBe(0);
    expect(result.error?.message).toMatch(/template|allowUnsafeTemplateDir/i);
    expect(fs.existsSync(target)).toBe(false);
    expect(nativeGit(source, ["rev-parse", "--is-inside-work-tree"]).trim()).toBe("true");
  });

  it("does not use the empty-template opt-in to permit an arbitrary credential helper", () => {
    const cwd = makeTemporaryDirectory();
    const result = runGitSync(cwd, ["init", "--template="], {
      config: ["credential.helper=!echo must-not-be-enabled"],
    });

    expect(result.status).not.toBe(0);
    expect(result.error?.message).toMatch(/credential|helper/i);
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  it("supports a normal long temporary path for Git initialization and commit without persisting core.longpaths", () => {
    const root = makeTemporaryDirectory();
    let cwd = path.join(root, "normal-long-path");
    while (cwd.length < 240) cwd = path.join(cwd, "x".repeat(Math.min(32, Math.max(1, 240 - cwd.length - 1))));
    fs.mkdirSync(cwd, { recursive: true });
    const globalBefore = fs.readFileSync(process.env.GIT_CONFIG_GLOBAL!);
    const hooks = "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null");
    const initialized = runGitSync(cwd, ["init", "--template=", "--initial-branch=ait-long-path"], {
      config: ["core.longpaths=false", hooks],
    });
    expect(initialized.status, initialized.stderr || initialized.error?.message).toBe(0);
    expect(initialized.error).toBeUndefined();
    expect(fs.readFileSync(path.join(cwd, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/ait-long-path\n");

    const committed = runGitSync(cwd, ["commit", "--allow-empty", "--no-gpg-sign", "-m", "long path fixture"], {
      config: ["user.name=AIT Test", "user.email=ait@example.invalid", hooks],
    });
    expect(committed.status, committed.stderr || committed.error?.message).toBe(0);
    expect(committed.error).toBeUndefined();
    expect(nativeGit(cwd, ["-c", "core.longpaths=true", "rev-parse", "HEAD"]).trim()).toMatch(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
    const persisted = nativeGitResult(cwd, ["-c", "core.longpaths=true", "config", "--local", "--get", "core.longpaths"]);
    expect(persisted.status).toBe(1);
    expect(persisted.stdout).toBe("");
    expect(fs.readFileSync(process.env.GIT_CONFIG_GLOBAL!)).toEqual(globalBefore);
  });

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
    const windows = process.platform === "win32";
    // Git for Windows can leave an alias shell running briefly after killing Git.
    // Keep its working directory outside the fixture directories that we remove.
    const cwd = windows ? os.tmpdir() : makeRepository();
    const fixtureDirectory = windows ? isolatedGitRoot : cwd;
    const marker = path.join(fixtureDirectory, windows ? "delay.pid" : "delay-completed.marker");
    const alias = windows ? "ait-fixture-delay" : "delay";
    const script = [
      "import fs from 'node:fs';",
      "const marker = " + JSON.stringify(marker) + ";",
      "if (process.platform === 'win32') {",
      "  fs.writeFileSync(marker, String(process.pid) + '\\n', 'utf8');",
      "}",
      "setTimeout(() => {",
      "  if (process.platform !== 'win32') fs.writeFileSync(marker, 'completed\\n', 'utf8');",
      "  process.exit(0);",
      "}, process.platform === 'win32' ? 2_000 : 300);",
    ].join("\n");

    if (windows) {
      const scriptPath = path.join(fixtureDirectory, "ait-delay.mjs");
      fs.writeFileSync(scriptPath, script, "utf8");
      const shellPath = scriptPath.replaceAll("\\", "/").replaceAll("'", "'\\''");
      nativeGit(cwd, ["config", "--global", "alias." + alias, "!node '" + shellPath + "'"]);
      windowsTimeoutAliasPidFile = marker;
    } else {
      writeGitAlias(cwd, alias, script);
    }

    // Give Git for Windows time to launch the alias before the deliberate idle period.
    const child = spawnExecuteGit(cwd, alias, windows ? 1_000 : 40);
    if (!windows) await waitForPathOrTimeout(marker, 2_000);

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

describe("unit_git_worker", () => {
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

  it("preserves actual SDK argv rejection without manufacturing a successful Git exit", async () => {
    const cwd = makeTemporaryDirectory();
    const { simpleGit, GitPluginError } = await import("simple-git");
    let sdkStatus: number | null = null;
    let sdkSpawns = 0;
    let sdkErrors = 0;
    const config = ["credential.helper=!echo must-not-execute"];
    const control = simpleGit({
      baseDir: cwd,
      config,
      unsafe: { allowUnsafeTemplateDir: true },
      errors(error, result) {
        sdkErrors += 1;
        sdkStatus = result.exitCode;
        return error;
      },
    });
    control.outputHandler(() => { sdkSpawns += 1; });

    await expect(control.raw(["init", "--template="])).rejects.toBeInstanceOf(GitPluginError);
    expect(sdkErrors).toBe(0);
    expect(sdkStatus).toBeNull();
    expect(sdkSpawns).toBe(0);
    expect(fs.readdirSync(cwd)).toEqual([]);

    const result = runGitSync(cwd, ["init", "--template="], { config });

    expect(result.status).toBeNull();
    expect(result.signal).toBeNull();
    expect(result.error?.message).toMatch(/credential|helper/i);
    expect(fs.readdirSync(cwd)).toEqual([]);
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

  if (process.platform !== "win32") {
    it("preserves the actual POSIX Git termination result with an unavailable SDK signal", async () => {
      const repository = makeRepository();
      fs.writeFileSync(path.join(repository, "ait-native-signal.mjs"), [
        "process.kill(process.ppid, 'SIGTERM');",
        "setTimeout(() => process.exit(0), 100);",
      ].join("\n"));
      nativeGit(repository, ["config", "alias.native-signal", "!exec node ./ait-native-signal.mjs"]);
      const before = repositoryWitness(repository);

      const result = await runGit(repository, ["native-signal"]);

      expect(result.status).toBeNull();
      // simple-git's public task result does not expose the terminating signal.
      expect(result.signal).toBeNull();
      expect(repositoryWitness(repository)).toEqual(before);
    }, 15_000);
  }
});
