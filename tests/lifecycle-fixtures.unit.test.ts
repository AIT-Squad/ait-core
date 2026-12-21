// [TDD]-lifecycle_test_fixtures:TEST

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { gzipSync } from "node:zlib";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LifecycleWorkspace } from "./fixtures/lifecycle.js";

const workspaces = new Set<LifecycleWorkspace>();

afterEach(() => {
  for (const workspace of workspaces) workspace.cleanup();
  workspaces.clear();
});

function npmTarball(manifest: object, files: Record<string, string> = {}): Buffer {
  // A minimal ustar archive, so even the tiny fixture has a real package manifest.
  const blocks = Object.entries({ "package.json": JSON.stringify(manifest), ...files }).flatMap(([name, contents]) => {
    const data = Buffer.from(contents);
    const header = Buffer.alloc(512);
    header.write(`package/${name}`, 0);
    header.write("0000755\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.fill(0x20, 148, 156);
    header.write("0", 156);
    header.write("ustar\0" + "00", 257);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
    return [header, data, Buffer.alloc((512 - data.length % 512) % 512)];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

function cacheTarball(bytes: Buffer) {
  const digest = createHash("sha512").update(bytes).digest();
  const hex = digest.toString("hex");
  return {
    bytes,
    integrity: `sha512-${digest.toString("base64")}`,
    file: join("_cacache", "content-v2", "sha512", hex.slice(0, 2), hex.slice(2, 4), hex.slice(4)),
  };
}

function cacheFiles(directory: string) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)))
    .sort()
    .map((file) => [file, readFileSync(join(directory, file))] as const);
}

async function offlineNpmFixture() {
  const { createLifecycleWorkspace, prepareOfflineNpmInstall } = await import("./fixtures/lifecycle.js");
  const workspace = createLifecycleWorkspace({ initializeGit: false });
  workspaces.add(workspace);
  const projectRoot = workspace.project.cwd;
  const sourceCache = join(workspace.base, "source npm cache");
  const cacheDir = join(workspace.base, "private npm cache");
  const version = "1.0.0";
  const manifest = {
    name: "release-fixture", version,
    dependencies: { "runtime-fixture": version },
    devDependencies: { "build-fixture": version },
    optionalDependencies: { "other-platform-fixture": version },
    bin: { "release-fixture": "bin.js" },
    engines: { node: ">=22" },
  };
  const nestedDependency = { "nested-fixture": version };
  const runtime = cacheTarball(npmTarball({ name: "runtime-fixture", version, dependencies: nestedDependency }));
  const nested = cacheTarball(npmTarball({ name: "nested-fixture", version }));
  const build = cacheTarball(npmTarball({ name: "build-fixture", version }));
  const unrelated = cacheTarball(npmTarball({ name: "unrelated-fixture", version }));
  const otherPlatform = cacheTarball(npmTarball({ name: "other-platform-fixture", version }));
  const lockPath = join(projectRoot, "package-lock.json");
  const locked = (name: string, entry: { integrity: string }) => ({
    version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity: entry.integrity,
  });
  const lockBytes = Buffer.from(JSON.stringify({
    name: manifest.name,
    version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": manifest,
      "node_modules/runtime-fixture": { ...locked("runtime-fixture", runtime), dependencies: nestedDependency },
      "node_modules/runtime-fixture/node_modules/nested-fixture": locked("nested-fixture", nested),
      "node_modules/build-fixture": { ...locked("build-fixture", build), dev: true },
      "node_modules/other-platform-fixture": {
        ...locked("other-platform-fixture", otherPlatform), optional: true, os: [`!${process.platform}`],
      },
    },
  }));
  writeFileSync(join(projectRoot, "package.json"), JSON.stringify(manifest));
  writeFileSync(lockPath, lockBytes);
  for (const entry of [runtime, nested, build, unrelated]) {
    const file = join(sourceCache, entry.file);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, entry.bytes);
  }
  writeFileSync(join(sourceCache, "unrelated-history.txt"), "local npm history");
  return {
    prepareOfflineNpmInstall, projectRoot, sourceCache, cacheDir, lockPath, lockBytes,
    base: workspace.base, env: workspace.env, manifest, runtime, nested, build, unrelated,
  };
}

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

  it("runs two selected groups in one session with independent results and keeps direct mode compatible", async () => {
    const { createLifecycleWorkspace, directTestProgram, readTrace, sessionTestProgram } = await import("./fixtures/lifecycle.js");
    const workspace = createLifecycleWorkspace({ initializeGit: false });
    workspaces.add(workspace);
    const cwd = workspace.project.cwd;
    const sessionFile = join(cwd, "session fixture.cjs");
    const sessionSource = sessionTestProgram(
      {
        "session-pass": String.raw`
          await new Promise((resolve) => setTimeout(resolve, 20));
          assert.equal(runId, "session-pass");
          assert.equal(event.runId, runId);
          assert.equal(event.testFile, "session fixture.cjs");
        `,
        "session-fail": String.raw`
          await new Promise((resolve) => setTimeout(resolve, 10));
          assert.equal(runId, "session-fail");
          assert.fail("intentional session assertion failure");
        `,
      },
      { "session-pass": "pass-group", "session-fail": "fail-group" },
    );
    writeFileSync(sessionFile, sessionSource);

    const sessionResult = spawnSync(process.execPath, [sessionFile, "--session"], {
      cwd,
      env: workspace.env,
      input: [
        JSON.stringify({
          type: "run", id: "session-pass", testChunkId: "fixture-test", file: "session fixture.cjs",
          select: { group: "pass-group" }, timeoutMs: 2_000,
        }),
        JSON.stringify({
          type: "run", id: "session-fail", testChunkId: "fixture-test", file: "session fixture.cjs",
          select: { group: "fail-group" }, timeoutMs: 2_000,
        }),
      ].join("\n") + "\n",
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    });
    expect(sessionResult.error).toBeUndefined();
    expect(sessionResult.status).toBe(0);
    const protocol = sessionResult.stdout.trim().split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line) as {
      type: "started" | "result";
      id: string;
      select: "file" | { group: string };
      status?: string;
      exitCode?: number | null;
      signal?: string | null;
      count?: number;
      reason?: string | null;
    });
    const started = new Map(protocol.filter((message) => message.type === "started").map((message) => [message.id, message]));
    const results = new Map(protocol.filter((message) => message.type === "result").map((message) => [message.id, message]));
    expect([...started.keys()].sort()).toEqual(["session-fail", "session-pass"]);
    expect([...results.keys()].sort()).toEqual(["session-fail", "session-pass"]);
    expect(started.get("session-pass")).toMatchObject({ id: "session-pass", select: { group: "pass-group" } });
    expect(started.get("session-fail")).toMatchObject({ id: "session-fail", select: { group: "fail-group" } });
    expect(results.get("session-pass")).toMatchObject({
      id: "session-pass", select: { group: "pass-group" }, status: "passed", exitCode: 0, signal: null, count: 1, reason: null,
    });
    expect(results.get("session-fail")).toMatchObject({
      id: "session-fail", select: { group: "fail-group" }, status: "failed", exitCode: 1, signal: null, count: 1,
    });
    expect(results.get("session-fail")?.reason).toContain("intentional session assertion failure");

    const events = readTrace<{ runId: string; testFile: string; pid: number; nonce: string; cwd: string; startedAt: number }>(join(cwd, "run-events.jsonl"));
    const finishes = readTrace<{ runId: string; nonce: string; finishedAt: number }>(join(cwd, "run-finishes.jsonl"));
    expect(events).toHaveLength(2);
    expect(finishes).toHaveLength(2);
    expect(new Set(events.map((event) => event.pid)).size).toBe(1);
    for (const event of events) {
      expect(["session-pass", "session-fail"]).toContain(event.runId);
      expect(event.testFile).toBe("session fixture.cjs");
      expect(event.cwd).toBe(cwd);
      expect(Number.isInteger(event.startedAt)).toBe(true);
      expect(event.startedAt).toBeGreaterThan(0);
      const finish = finishes.find((candidate) => candidate.runId === event.runId);
      expect(finish?.nonce).toBe(event.nonce);
      expect(finish?.finishedAt).toBeGreaterThanOrEqual(event.startedAt);
    }

    const directFile = join(cwd, "direct fixture.cjs");
    writeFileSync(directFile, directTestProgram({
      "direct-pass": "assert.equal(runId, 'direct-pass');",
    }));
    const directResult = spawnSync(process.execPath, [directFile, "direct-pass"], {
      cwd,
      env: workspace.env,
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    });
    expect(directResult.error).toBeUndefined();
    expect(directResult.status).toBe(0);
    expect(directResult.stdout).toBe("");
    expect(readTrace<{ runId: string }>(join(cwd, "run-events.jsonl")).filter((event) => event.runId === "direct-pass")).toHaveLength(1);
    expect(readTrace<{ runId: string }>(join(cwd, "run-finishes.jsonl")).filter((event) => event.runId === "direct-pass")).toHaveLength(1);
  });
  it("prepares only the applicable, locked npm tarballs and preserves the source inputs", async () => {
    const { writeFile } = await import("./fixtures/lifecycle.js");
    const {
      prepareOfflineNpmInstall, base, env, projectRoot, sourceCache, cacheDir, lockPath, lockBytes, runtime, nested, build, unrelated,
    } = await offlineNpmFixture();
    const sourceBefore = cacheFiles(sourceCache);

    await expect(prepareOfflineNpmInstall({ projectRoot, sourceCache, cacheDir })).resolves.toBeUndefined();

    const expected = [runtime, nested, build];
    const actualBlobs = cacheFiles(cacheDir).filter(([file]) => file.startsWith(join("_cacache", "content-v2") + sep));
    expect(Object.fromEntries(actualBlobs)).toEqual(Object.fromEntries(expected.map(({ file, bytes }) => [file, bytes])));
    expect(existsSync(join(cacheDir, unrelated.file))).toBe(false);
    expect(existsSync(join(cacheDir, "unrelated-history.txt"))).toBe(false);
    expect(cacheFiles(sourceCache)).toEqual(sourceBefore);
    expect(readFileSync(lockPath)).toEqual(lockBytes);

    // The independently selected unit file prepares its own executable copy of the fixture.
    const fixtureSource = readFileSync(new URL("./fixtures/lifecycle.ts", import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(fixtureSource, {
      fileName: "lifecycle.ts",
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    writeFile(base, "compiled fixture/package.json", '{"type":"module"}\n');
    writeFile(base, "compiled fixture/lifecycle.js", outputText);

    const packageDir = join(base, "round package");
    const oldMarker = Buffer.from('{"roundId":"previous-round"}\n');
    writeFile(packageDir, "package.json", oldMarker);
    const sourceBytes = Buffer.from("export const ready = true;\n");
    writeFile(projectRoot, "src/index.ts", sourceBytes);
    const manifestPath = join(projectRoot, "package.json");
    const manifestBytes = readFileSync(manifestPath);

    const result = spawnSync(process.execPath, [join(base, "compiled fixture", "lifecycle.js"), "prepare-round-package"], {
      cwd: projectRoot,
      env: { ...env, AIT_ACCEPTANCE_ROUND_ID: "next-round", AIT_ACCEPTANCE_PACKAGE_DIR: packageDir },
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.status ?? 0).not.toBe(0);
    expect(result.stderr).toContain("Missing or stale build output");
    expect(result.stderr).toContain(join(projectRoot, "dist", "src", "index.js"));
    expect(readdirSync(packageDir)).toEqual(["package.json"]);
    expect(readFileSync(join(packageDir, "package.json"))).toEqual(oldMarker);
    expect(readFileSync(join(projectRoot, "src", "index.ts"))).toEqual(sourceBytes);
    expect(readFileSync(manifestPath)).toEqual(manifestBytes);
    expect(readFileSync(lockPath)).toEqual(lockBytes);
  });

  it.each(["missing", "corrupt"] as const)("reports a %s locked npm tarball with its package and path", async (reason) => {
    const { prepareOfflineNpmInstall, projectRoot, sourceCache, cacheDir, lockPath, lockBytes, runtime } = await offlineNpmFixture();
    const tarball = join(sourceCache, runtime.file);
    if (reason === "missing") rmSync(tarball);
    else writeFileSync(tarball, "invalid cached tarball bytes");
    const sourceBefore = cacheFiles(sourceCache);

    const preparation = prepareOfflineNpmInstall({ projectRoot, sourceCache, cacheDir });
    await expect(preparation).rejects.toThrow("node_modules/runtime-fixture@1.0.0");
    await expect(preparation).rejects.toThrow(lockPath);
    await expect(preparation).rejects.toThrow(sourceCache);
    await expect(preparation).rejects.toThrow(reason === "missing" ? /missing/i : /corrupt|integrity/i);
    expect(cacheFiles(sourceCache)).toEqual(sourceBefore);
    expect(readFileSync(lockPath)).toEqual(lockBytes);
  });

  it("prepares a fresh consumer lock for the real tarball and its locked runtime tree", async () => {
    const { prepareOfflineNpmInstall, projectRoot, sourceCache, cacheDir, lockPath, lockBytes, base, manifest, runtime, nested, build } = await offlineNpmFixture();
    const directory = join(base, "consumer 空格");
    const tarball = join(base, "release-fixture-1.0.0.tgz");
    const release = cacheTarball(npmTarball(manifest, { "bin.js": "#!/usr/bin/env node\n" }));
    writeFileSync(tarball, release.bytes);
    const sourceBefore = cacheFiles(sourceCache);

    await expect(prepareOfflineNpmInstall({ projectRoot, sourceCache, cacheDir, consumer: { directory, tarball } })).resolves.toBeUndefined();

    const consumerLock = JSON.parse(readFileSync(join(directory, "package-lock.json"), "utf8"));
    const resolved = `file:${relative(directory, tarball).split(sep).join("/")}`;
    expect(consumerLock).toMatchObject({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { [manifest.name]: resolved } },
        "node_modules/release-fixture": {
          name: manifest.name,
          version: manifest.version,
          resolved,
          integrity: release.integrity,
          bin: manifest.bin,
          engines: manifest.engines,
          dependencies: manifest.dependencies,
        },
        "node_modules/runtime-fixture": { integrity: runtime.integrity },
        "node_modules/runtime-fixture/node_modules/nested-fixture": { integrity: nested.integrity },
      },
    });
    expect(Object.keys(consumerLock.packages).sort()).toEqual([
      "", "node_modules/release-fixture", "node_modules/runtime-fixture", "node_modules/runtime-fixture/node_modules/nested-fixture",
    ]);
    expect(consumerLock.packages["node_modules/release-fixture"]).not.toHaveProperty("devDependencies");
    expect(readFileSync(join(cacheDir, runtime.file))).toEqual(runtime.bytes);
    expect(readFileSync(join(cacheDir, nested.file))).toEqual(nested.bytes);
    expect(existsSync(join(cacheDir, build.file))).toBe(false);
    expect(cacheFiles(sourceCache)).toEqual(sourceBefore);
    expect(readFileSync(lockPath)).toEqual(lockBytes);
    expect(readFileSync(tarball)).toEqual(release.bytes);
  });
});
