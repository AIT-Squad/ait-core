/** [TDD]-git_runner_tests — unified Git runner integration contracts. */
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { runGit, runGitSync } from "../src/git/runner.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ait-git-runner-"));
  temporaryDirectories.push(directory);
  return directory;
}

function nativeGit(cwd: string, args: string[], input?: string): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  if (result.error !== undefined || result.status !== 0) {
    throw result.error ?? new Error(result.stderr || `git exited ${result.status ?? "?"}`);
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

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("runGitSync", () => {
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
    expect(missingResult.error?.message).toBeTruthy();
  });

  it("removes redirect and interactive environment while retaining trusted config paths", () => {
    const repository = makeRepository();
    const globalConfig = path.join(makeTemporaryDirectory(), "global.gitconfig");
    fs.writeFileSync(globalConfig, "[ait]\n\tmarker = trusted\n", "utf8");

    const status = runGitSync(repository, ["status", "--porcelain"], {
      env: {
        GIT_DIR: path.join(repository, "bogus-git-dir"),
        GIT_WORK_TREE: path.join(repository, "bogus-work-tree"),
        GIT_INDEX_FILE: path.join(repository, "bogus-index"),
        PAGER: "definitely-not-a-program",
        EDITOR: "definitely-not-a-program",
        VISUAL: "definitely-not-a-program",
        PREFIX: "bogus-prefix",
      },
    });
    expect(status.status).toBe(0);

    const config = runGitSync(repository, ["config", "--global", "--get", "ait.marker"], {
      env: { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" },
    });
    expect(config.status).toBe(0);
    expect(config.stdout.trim()).toBe("trusted");
  });

  it("removes inherited environment values deleted after the worker starts", () => {
    const repository = makeRepository();
    const runnerUrl = new URL(import.meta.url.endsWith(".ts") ? "../dist/src/git/runner.js" : "../src/git/runner.js", import.meta.url).href;
    const script = String.raw`
      const { runGitSync } = await import(process.argv[1]);
      const repository = process.argv[2];
      process.env.GIT_AUTHOR_NAME = "Inherited Author";
      process.env.GIT_AUTHOR_EMAIL = "inherited@example.invalid";
      const first = runGitSync(repository, ["var", "GIT_AUTHOR_IDENT"]);
      delete process.env.GIT_AUTHOR_NAME;
      delete process.env.GIT_AUTHOR_EMAIL;
      const second = runGitSync(repository, ["var", "GIT_AUTHOR_IDENT"]);
      process.stdout.write(JSON.stringify({ first, second }));
    `;
    const child = spawnSync(process.execPath, [
      "--input-type=module",
      "--eval",
      script,
      runnerUrl,
      repository,
    ], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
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
});

describe("runGit", () => {
  it("runs local commands without remote authentication context", async () => {
    const repository = makeRepository();
    const result = await runGit(repository, ["rev-parse", "--is-inside-work-tree"]);

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("true");
    expect(result.error).toBeUndefined();
  });
});

describe("production Git subprocess boundary", () => {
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

    const directGit = /\b(?:spawn|spawnSync|execFile|execFileSync|execSync)\s*\(\s*["'`]git["'`]/;
    const simpleGitImports: string[] = [];
    for (const file of files) {
      const source = fs.readFileSync(file, "utf8");
      expect(source, path.relative(sourceRoot, file)).not.toMatch(directGit);
      if (/from\s+["']simple-git["']|import\s*\(\s*["']simple-git["']\s*\)/.test(source)) {
        simpleGitImports.push(path.relative(sourceRoot, file).replaceAll("\\", "/"));
      }
    }
    expect(simpleGitImports).toEqual(["git/worker.ts"]);
  });
});
