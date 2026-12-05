// [TDD]-lifecycle_test_fixtures:TEST

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LifecycleWorkspace } from "./fixtures/lifecycle.js";

const workspaces = new Set<LifecycleWorkspace>();

afterEach(() => {
  for (const workspace of workspaces) workspace.cleanup();
  workspaces.clear();
});

describe("unit-lifecycle_test_fixtures", () => {
  it("imports the fixture without launching processes or registering tests or hooks", async () => {
    const launch = vi.fn();
    const register = vi.fn();
    const processCalls = {
      exec: launch,
      execFile: launch,
      execFileSync: launch,
      execSync: launch,
      fork: launch,
      spawn: launch,
      spawnSync: launch,
    };
    const testCalls = {
      test: register,
      it: register,
      describe: register,
      suite: register,
      before: register,
      beforeAll: register,
      beforeEach: register,
      after: register,
      afterAll: register,
      afterEach: register,
    };
    vi.resetModules();
    vi.doMock("node:child_process", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:child_process")>();
      return { ...actual, ...processCalls, default: { ...actual, ...processCalls } };
    });
    vi.doMock("node:test", () => ({ ...testCalls, default: Object.assign(register, testCalls) }));
    vi.doMock("vitest", async (importOriginal) => ({
      ...await importOriginal<typeof import("vitest")>(),
      ...testCalls,
      onTestFailed: register,
      onTestFinished: register,
    }));

    try {
      await import("./fixtures/lifecycle.js");
      expect(launch).toHaveBeenCalledTimes(0);
      expect(register).toHaveBeenCalledTimes(0);
    } finally {
      vi.doUnmock("node:child_process");
      vi.doUnmock("node:test");
      vi.doUnmock("vitest");
      vi.resetModules();
    }
  });

  it("isolates Git, HOME, ledger data and the environment across workspaces and cleanup", async () => {
    const { createLifecycleWorkspace, git } = await import("./fixtures/lifecycle.js");
    const first = createLifecycleWorkspace();
    workspaces.add(first);
    const second = createLifecycleWorkspace();
    workspaces.add(second);

    expect(first.base).not.toBe(second.base);
    expect(realpathSync(first.project.cwd)).not.toBe(realpathSync(second.project.cwd));
    expect(first.env).not.toBe(second.env);
    for (const [label, workspace] of [["first", first], ["second", second]] as const) {
      const { base, home, env, ledgerRoot, project: { cwd, metaRoot } } = workspace;
      expect(cwd.startsWith(base + sep)).toBe(true);
      expect(home).toBe(join(base, "home"));
      expect(metaRoot).toBe(join(cwd, "project-docs", ".meta"));
      expect(ledgerRoot).toBe(join(metaRoot, "evidence"));
      expect(env).toMatchObject({
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, "xdg"),
        GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
      });
      expect(realpathSync(git(cwd, ["rev-parse", "--show-toplevel"], env))).toBe(realpathSync(cwd));
      git(cwd, ["config", "--local", "fixture.workspace", label], env);
      writeFileSync(join(home, "owner.txt"), label);
      writeFileSync(join(ledgerRoot, "entries.jsonl"), JSON.stringify({ label }) + "\n");
    }

    const secondAuthorName = second.env.GIT_AUTHOR_NAME;
    first.env.GIT_AUTHOR_NAME = "first workspace editor";
    git(first.project.cwd, ["config", "--local", "fixture.workspace", "edited"], first.env);
    writeFileSync(join(first.home, "owner.txt"), "edited");
    writeFileSync(join(first.ledgerRoot, "entries.jsonl"), '{"label":"edited"}\n');

    expect(second.env.GIT_AUTHOR_NAME).toBe(secondAuthorName);
    expect(git(second.project.cwd, ["config", "--local", "--get", "fixture.workspace"], second.env)).toBe("second");
    expect(readFileSync(join(second.home, "owner.txt"), "utf8")).toBe("second");
    expect(readFileSync(join(second.ledgerRoot, "entries.jsonl"), "utf8")).toBe('{"label":"second"}\n');

    first.cleanup();
    workspaces.delete(first);

    expect(existsSync(first.base)).toBe(false);
    expect(git(second.project.cwd, ["config", "--local", "--get", "fixture.workspace"], second.env)).toBe("second");
    expect(readFileSync(join(second.home, "owner.txt"), "utf8")).toBe("second");
    expect(readFileSync(join(second.ledgerRoot, "entries.jsonl"), "utf8")).toBe('{"label":"second"}\n');
  });

  it("locates the same checked-in project without reading a seed or creating a workspace", async () => {
    const readFile = vi.fn();
    const createDirectory = vi.fn();
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => ({
      ...await importOriginal<typeof import("node:fs")>(),
      readFileSync: readFile,
      mkdirSync: createDirectory,
      mkdtempSync: createDirectory,
    }));

    try {
      const { ordinaryProjectRoot } = await import("./fixtures/lifecycle.js");
      const expectedRoot = fileURLToPath(new URL("./fixtures/ordinary-project", import.meta.url));
      const root = ordinaryProjectRoot();
      expect(root).toBe(expectedRoot);
      expect(ordinaryProjectRoot()).toBe(root);
      expect(statSync(root).isDirectory()).toBe(true);
      expect(readFile).not.toHaveBeenCalled();
      expect(createDirectory).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
  });

  it("runs the fixed project entrypoint and its bundled tests without changing fixture bytes", async () => {
    const { ordinaryProjectRoot } = await import("./fixtures/lifecycle.js");
    const cwd = ordinaryProjectRoot();
    const root = realpathSync(cwd);
    const seedFile = join(cwd, "seed.json");
    const seedBefore = readFileSync(seedFile);
    const seed = JSON.parse(seedBefore.toString("utf8")) as { files: string[] };

    expect(Object.keys(seed)).toEqual(["files"]);
    expect(Array.isArray(seed.files)).toBe(true);
    expect(seed.files).toHaveLength(19);
    expect(new Set(seed.files).size).toBe(19);

    const bytesBefore = new Map<string, Buffer>();
    for (const member of seed.files) {
      expect(typeof member).toBe("string");
      expect(isAbsolute(member), member).toBe(false);
      expect(member).not.toMatch(/[\\:\0]/u);
      expect(member.split("/").some((part) => part === "" || part === "." || part === ".."), member).toBe(false);
      const file = join(cwd, member);
      expect(statSync(file).isFile(), member).toBe(true);
      const resolved = relative(root, realpathSync(file));
      expect(resolved === ".." || resolved.startsWith(".." + sep) || isAbsolute(resolved), member).toBe(false);
      bytesBefore.set(member, readFileSync(file));
    }

    const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { main: string };
    const options = { cwd, encoding: "utf8", timeout: 10_000, windowsHide: true } as const;
    expect(manifest.main).toBe("src/main.mjs");
    expect(execFileSync(process.execPath, [manifest.main], options)).toBe("Hello, world!\n");
    expect(execFileSync(process.execPath, [manifest.main, "Ada"], options)).toBe("Hello, Ada!\n");
    execFileSync(process.execPath, ["--test", "tests/main.test.mjs", "tests/cli.test.mjs"], options);

    expect(readFileSync(seedFile)).toEqual(seedBefore);
    for (const [member, before] of bytesBefore) {
      expect(readFileSync(join(cwd, member)), member).toEqual(before);
    }
  });

  it("copies only selected ordinary project files to a writable path with spaces and Unicode", async () => {
    const { copyOrdinaryProjectFiles, createLifecycleWorkspace, ordinaryProjectRoot } = await import("./fixtures/lifecycle.js");
    const workspace = createLifecycleWorkspace({ initializeGit: false });
    workspaces.add(workspace);
    const source = ordinaryProjectRoot();
    const destination = join(workspace.base, "普通 项目");
    const members = ["package.json", "project-docs/docs/fsd/[FSD]-greeting.md"];

    copyOrdinaryProjectFiles(destination, members);

    const paths = readdirSync(destination, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(destination, join(entry.parentPath, entry.name)).split(sep).join("/"));
    expect(paths.sort()).toEqual([...members].sort());
    for (const member of members) {
      expect(readFileSync(join(destination, member)), member).toEqual(readFileSync(join(source, member)));
    }
  });

  it("rejects nonmembers and out-of-scope paths before creating a copy", async () => {
    const { copyOrdinaryProjectFiles, createLifecycleWorkspace } = await import("./fixtures/lifecycle.js");
    const workspace = createLifecycleWorkspace({ initializeGit: false });
    workspaces.add(workspace);
    const destination = join(workspace.base, "rejected copy");
    const outside = join(workspace.base, "outside.txt");

    for (const member of ["unlisted.txt", "../outside.txt", outside]) {
      expect(() => copyOrdinaryProjectFiles(destination, ["package.json", member]), member).toThrow();
      expect(existsSync(destination)).toBe(false);
      expect(existsSync(outside)).toBe(false);
    }
  });

  it("generates valid direct-runner JavaScript with nested newline escapes", async () => {
    const { directTestProgram } = await import("./fixtures/lifecycle.js");
    const program = directTestProgram({
      "direct-fixture-run": String.raw`assert.equal("one\ntwo", ["one", "two"].join("\n"));`,
    });

    expect(() => new Script(program, { filename: "direct-fixture-run.cjs" })).not.toThrow();
  });
});
