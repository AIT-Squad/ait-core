// [TDD]-lifecycle_test_fixtures:TEST

import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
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

  it("expands every fixed seed member byte for byte under a Unicode path with spaces", async () => {
    const { createLifecycleWorkspace, readOrdinaryProjectSeed, writeOrdinaryProjectSeed } = await import("./fixtures/lifecycle.js");
    const workspace = createLifecycleWorkspace({ initializeGit: false });
    workspaces.add(workspace);
    const root = join(workspace.base, "普通 项目");
    const seedPath = new URL("./fixtures/ordinary-project/seed.json", import.meta.url);
    const expected = JSON.parse(readFileSync(seedPath, "utf8")) as { files: Record<string, string> };

    expect(readOrdinaryProjectSeed()).toEqual(expected);
    writeOrdinaryProjectSeed(root);

    const paths = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
    expect(paths.sort()).toEqual(Object.keys(expected.files).sort());
    for (const [member, content] of Object.entries(expected.files)) {
      expect(readFileSync(join(root, member)), member).toEqual(Buffer.from(content, "utf8"));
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
