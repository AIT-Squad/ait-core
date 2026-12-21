import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadConfigFromFile } from "vite";
import { describe, expect, it, vi } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const configFile = fileURLToPath(new URL("../vitest.config.ts", import.meta.url));
const runner = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const testFile = "tests/vitest-config.unit.test.ts";
const discoveryCase = "discovers every actual test path while excluding copied builds and migration work";
const workerConfigCase = "keeps the existing worker configuration for multi-file, unfiltered, directory, pattern, and watch runs";
const execFileAsync = promisify(execFile);
const cliTimeout = 60_000;
const corpusFile = "tests/system-contracts.test.ts";
const corpusGroup = "module_root_f4_retained_corpus";
const withoutCorpusInput = { ...process.env, AIT_F4_INPUT: "" };
const withCorpusInput = { ...process.env, AIT_F4_INPUT: "package.json" };

function relativePath(directory: string, file: string): string {
  return relative(directory, file).replaceAll("\\", "/");
}

function invokeVitest(command: "list" | "run", args: string[], env = process.env, cwd = root) {
  return execFileAsync(process.execPath, [
    runner, command, ...args, "--reporter=json", "--maxWorkers=1", "--minWorkers=1",
  ], { cwd, env, encoding: "utf8", timeout: cliTimeout, windowsHide: true });
}

async function listTests(args: string[], env = process.env, cwd = root): Promise<Array<{ file: string; name?: string }>> {
  const { stdout } = await invokeVitest("list", [...args, "--json"], env, cwd);
  return JSON.parse(stdout);
}

async function passedTests(args: string[], env = process.env): Promise<Array<{ file: string; name: string }>> {
  const { stdout } = await invokeVitest("run", args, env);
  const report: {
    success: boolean;
    testResults: Array<{
      name: string;
      assertionResults: Array<{ ancestorTitles: string[]; title: string; status: string }>;
    }>;
  } = JSON.parse(stdout);
  expect(report.success).toBe(true);
  return report.testResults.flatMap(({ name: file, assertionResults }) => assertionResults
    .filter(({ status }) => status === "passed")
    .map(({ ancestorTitles, title }) => ({ file, name: [...ancestorTitles, title].join(" > ") })));
}

describe("unit_vitest_config", () => {
  it(discoveryCase, async () => {
    const source = fs.readFileSync(new URL("../vitest.config.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/setupFiles|globalSetup|mock\(|credential|USERPROFILE/);
    const expectedFiles = fs.readdirSync(new URL("./", import.meta.url), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
      .map((entry) => relativePath(root, resolve(entry.parentPath, entry.name)));
    const listedFiles = (await listTests(["--filesOnly"])).map(({ file }) => relativePath(root, file));
    expect(listedFiles.sort()).toEqual(expectedFiles.sort());
    expect(listedFiles).toEqual(expect.arrayContaining([
      testFile, "tests/distribution.test.ts", "tests/public-api.test.ts", "tests/api-documentation.test.ts",
    ]));

    const sampleProject = fs.mkdtempSync(resolve(tmpdir(), "ait-vitest-discovery-"));
    try {
      const sampleFile = "tests/ordinary.test.ts";
      const sameName = "runs a suite with the same name in another file";
      const nearName = `${corpusGroup}_ordinary`;
      const sharedSuite = "quality_system_contract_tests | v030_continuation_inputs";
      const sharedSpecialty = "validates the supplied continuation manifest, retained history, inventory and reviewed keep inputs without launching the corpus";
      fs.mkdirSync(resolve(sampleProject, "tests"));
      fs.writeFileSync(resolve(sampleProject, sampleFile), `
        describe("ordinary sample suite", () => {
          it("collects a sample case", () => {
            expect(globalThis[Symbol.for("ait-vitest-worker-module-probe")]).toBe(true);
          });
        });
        describe(${JSON.stringify(corpusGroup)}, () => {
          it(${JSON.stringify(sameName)}, () => {});
        });
      `);
      fs.writeFileSync(resolve(sampleProject, corpusFile), `
        describe(${JSON.stringify(corpusGroup)}, () => {
          it("PRD reopen and discard", () => {
            throw new Error("The retained corpus specialty ran during ordinary discovery");
          });
        });
        describe(${JSON.stringify(nearName)}, () => {
          it("PRD reopen and discard", () => {});
        });
        describe(${JSON.stringify(sharedSuite)}, () => {
          it(${JSON.stringify(sharedSpecialty)}, () => {
            throw new Error("The continuation specialty ran during ordinary discovery");
          });
          it("validates built-in continuation inputs", () => {});
        });
        describe("ordinary continuation suite", () => {
          it(${JSON.stringify(sharedSpecialty)}, () => {});
        });
      `);
      for (const dir of ["tmp", "dist", "migration-records"]) {
        fs.mkdirSync(resolve(sampleProject, dir));
        fs.writeFileSync(resolve(sampleProject, dir, "copied.test.ts"), `it("stays outside test discovery", () => {});`);
      }

      const sampleEnv = { ...withCorpusInput, AIT_REAL_CORPUS_CONTINUATION: "package.json" };
      const names = (rows: Array<{ file: string; name?: string }>) => rows
        .map(({ file, name }) => `${relativePath(sampleProject, file)} > ${name}`).sort();
      const sameNameCase = `${sampleFile} > ${corpusGroup} > ${sameName}`;
      const expected = [
        sameNameCase,
        `${sampleFile} > ordinary sample suite > collects a sample case`,
        `${corpusFile} > ${nearName} > PRD reopen and discard`,
        `${corpusFile} > ${sharedSuite} > validates built-in continuation inputs`,
        `${corpusFile} > ordinary continuation suite > ${sharedSpecialty}`,
      ].sort();
      const configArgs = ["--config", configFile, "--globals"];
      expect(names(await listTests(configArgs, sampleEnv, sampleProject))).toEqual(expected);

      const crossRootArgs = [...configArgs, "--root", sampleProject];
      const multiFileArgs = [sampleFile, corpusFile, ...crossRootArgs];
      expect(names(await listTests(multiFileArgs, sampleEnv))).toEqual(expected);
      // Only ordinary workers are guarded. The Vitest CLI still loads the configured project normally.
      const toolchainGuard = Buffer.from(String.raw`
        export function load(url, context, nextLoad) {
          if (/\/node_modules\/(?:vitest\/dist\/config\.[cm]?js|(?:vite|esbuild|rollup)\/)/.test(url)) {
            throw new Error("Ordinary worker loaded config tooling: " + url);
          }
          return nextLoad(url, context);
        }
      `).toString("base64");
      const workerProbe = Buffer.from(`
        import { register } from "node:module";
        if (process.env.TINYPOOL_WORKER_ID && !process.argv[1]?.endsWith("vitest.mjs")) {
          register("data:text/javascript;base64,${toolchainGuard}");
          globalThis[Symbol.for("ait-vitest-worker-module-probe")] = true;
        }
      `).toString("base64");
      const guardedEnv = {
        ...sampleEnv,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=data:text/javascript;base64,${workerProbe}`].filter(Boolean).join(" "),
      };
      expect(names(await passedTests([...multiFileArgs, "--pool=forks"], guardedEnv))).toEqual(expected);

      const ordinarySelection = [sampleFile, "-t", corpusGroup, ...crossRootArgs];
      expect(names(await listTests(ordinarySelection, withoutCorpusInput))).toEqual([sameNameCase]);
      expect(names(await passedTests(ordinarySelection, withoutCorpusInput))).toEqual([sameNameCase]);
    } finally {
      fs.rmSync(sampleProject, { recursive: true, force: true });
    }

    // A nonempty input registers the specialist cases during collection without executing them.
    const ordinary = await listTests([corpusFile], withCorpusInput);
    const ordinaryNames = ordinary.map(({ name }) => name);
    expect(ordinaryNames.some((name) => name?.endsWith(
      " > always continues a built-in Python-shaped merged project through actual generation and merge",
    ))).toBe(true);
    expect(ordinaryNames.some((name) => name?.startsWith(corpusGroup + " > "))).toBe(false);

    const selected = await listTests([corpusFile, "-t", corpusGroup], withCorpusInput);
    const selectedNames = selected.map(({ name }) => name);
    expect(selectedNames).toContain(corpusGroup + " > PRD reopen and discard");
    expect(selectedNames.every((name) => name?.startsWith(corpusGroup + " > "))).toBe(true);
    await expect(invokeVitest("run", [corpusFile, "-t", corpusGroup], withoutCorpusInput)).rejects.toMatchObject({
      code: 1,
      stdout: "",
      stderr: expect.stringContaining(`Set AIT_F4_INPUT to run the ${corpusGroup} external corpus tests (${corpusFile})`),
    });
  }, 9 * cliTimeout + 30_000);

  it("uses one worker slot for a real single-file run with report, filter, and worker options", async () => {
    // Record allocated fork slots, including idle workers the selected test would never see.
    const probe = Buffer.from(`
      import { createRequire, syncBuiltinESMExports } from "node:module";
      const childProcess = createRequire(process.cwd() + "/package.json")("node:child_process");
      const fork = childProcess.fork;
      childProcess.fork = (file, args, options) => {
        const slot = options?.env?.TINYPOOL_WORKER_ID;
        if (slot) process.stderr.write("worker-slot=" + slot + "\\n");
        return fork(file, args, options);
      };
      syncBuiltinESMExports();
    `).toString("base64");
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      "--import", `data:text/javascript;base64,${probe}`,
      runner, "run", testFile,
      "-t", `${workerConfigCase}|tests/distribution.test.ts`,
      "--reporter=json", "--pool=forks", "--minWorkers=3", "--maxWorkers=3",
    ], { cwd: root, encoding: "utf8", timeout: cliTimeout, windowsHide: true });

    const slots = new Set(Array.from(stderr.matchAll(/^worker-slot=(\d+)$/gm), ([, slot]) => slot));
    expect([...slots]).toEqual(["1"]);
    expect(JSON.parse(stdout)).toMatchObject({ success: true, numPassedTests: 1 });
  }, 75_000);

  it("shares a real Vitest engine and source transform across separately released isolated session groups", async () => {
    const sampleProject = fs.mkdtempSync(resolve(tmpdir(), "ait-vitest-session-test-"));
    const coverageDir = resolve(sampleProject, "coverage");
    const sampleName = "session-probe.test.ts";
    const sampleFile = `tests/${sampleName}`;
    const tool = resolve(root, "node_modules/vite-node/vite-node.mjs");
    const dependencies = resolve(sampleProject, "node_modules");
    fs.mkdirSync(coverageDir);
    fs.mkdirSync(resolve(sampleProject, "tests"));
    fs.writeFileSync(resolve(sampleProject, sampleFile), `
      import { existsSync, writeFileSync } from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      import { afterAll, describe, expect, it } from "vitest";

      let activeGroup;
      async function hold(id) {
        expect(activeGroup).toBeUndefined();
        expect(process.env.AIT_VITEST_PROBE_GROUP).toBe("");
        activeGroup = id;
        process.env.AIT_VITEST_PROBE_GROUP = id;
        process.stdout.write("fixture stdout " + id + "\\n");
        console.error("fixture console " + id);
        writeFileSync(id + ".pid", String(process.pid));
        while (!existsSync(id + ".release")) await delay(20);
        expect(activeGroup).toBe(id);
        expect(process.env.AIT_VITEST_PROBE_GROUP).toBe(id);
      }

      describe("first [ready]", () => {
        it("waits for release", () => hold("first"), 40_000);
        it("reports a second passing case", () => {});
      });
      describe("failing group", () => {
        it("reports its own error", async () => {
          await hold("failure");
          throw new Error("fixture assertion failed");
        }, 40_000);
      });
      describe("cancel group", () => {
        it("remains active until cancelled", () => hold("cancel"), 40_000);
      });
      describe("teardown group", () => {
        afterAll(() => { throw new Error("fixture afterAll failed"); });
        it("passes its body before the hook fails", () => {});
      });
    `);
    fs.symlinkSync(resolve(root, "node_modules"), dependencies, process.platform === "win32" ? "junction" : "dir");
    const session = spawn(process.execPath, [tool, "--script", configFile, "--ait-session", sampleFile], {
      cwd: sampleProject, windowsHide: true, timeout: cliTimeout,
      env: {
        ...process.env, AIT_VITEST_PROBE_GROUP: "", NODE_V8_COVERAGE: coverageDir,
        DEBUG: "vite:transform", DEBUG_COLORS: "0", NO_COLOR: "1", VITE_DEBUG_FILTER: sampleName,
      },
    });
    const closed = once(session, "close");
    let diagnostics = "";
    session.stderr.setEncoding("utf8").on("data", (data: string) => { diagnostics += data; });
    session.stdin.on("error", (error) => { diagnostics += `${error.message}\n`; });
    const output = createInterface({ input: session.stdout, crlfDelay: Infinity });
    const lines = output[Symbol.asyncIterator]();

    const receive = async () => {
      const line = await lines.next();
      expect(line.done, diagnostics).toBe(false);
      return JSON.parse(line.value as string) as unknown;
    };
    const send = (message: object) => new Promise<void>((done, reject) => {
      session.stdin.write(`${JSON.stringify(message)}\n`, (error) => error ? reject(error) : done());
    });
    const start = async (id: string, group: string, timeoutMs = 40_000) => {
      const select = { group };
      await send({ type: "run", id, testChunkId: "session-probe", file: sampleFile, select, timeoutMs });
      expect(await receive()).toEqual({ type: "started", id, select });
      return { type: "result", id, select };
    };
    const workerPid = (id: string) => vi.waitFor(() => {
      const pid = Number(fs.readFileSync(resolve(sampleProject, `${id}.pid`), "utf8"));
      expect(pid).toBeGreaterThan(0);
      return pid;
    }, { timeout: 20_000 });
    const release = (id: string) => fs.writeFileSync(resolve(sampleProject, `${id}.release`), "");

    try {
      const first = await start("first", "first [ready]");
      const firstPid = await workerPid("first");
      const failure = await start("failure", "failing group");
      expect(await workerPid("failure")).not.toBe(firstPid);
      release("failure");
      expect(await receive()).toEqual({
        ...failure, status: "failed", exitCode: 1, signal: null, count: 1, reason: "fixture assertion failed",
      });

      const cancel = await start("cancel", "cancel group");
      expect(await workerPid("cancel")).not.toBe(firstPid);
      await send({ type: "cancel", id: "cancel" });
      expect(await receive()).toEqual({
        ...cancel, status: "failed", exitCode: null, signal: expect.any(String), count: 0,
        reason: expect.stringMatching(/cancel/i),
      });
      release("first");
      expect(await receive()).toEqual({
        ...first, status: "passed", exitCode: 0, signal: null, count: 2, reason: null,
      });

      const teardown = await start("teardown", "teardown group");
      expect(await receive()).toEqual({
        ...teardown, status: "failed", exitCode: 1, signal: null, count: 1, reason: "fixture afterAll failed",
      });
      const unmatched = await start("unmatched", "first [missing]");
      expect(await receive()).toEqual({
        ...unmatched, status: "failed", exitCode: 1, signal: null, count: 0,
        reason: expect.stringMatching(/no selected/i),
      });
      const timeout = await start("timeout", "cancel group", 1_000);
      expect(await receive()).toEqual({
        ...timeout, status: "failed", exitCode: null, signal: expect.any(String), count: 0,
        reason: expect.stringMatching(/timed out/i),
      });

      session.stdin.end();
      expect((await lines.next()).done).toBe(true);
      expect(await closed, diagnostics).toEqual([0, null]);
      expect(diagnostics).toContain("fixture stdout first");
      expect(diagnostics).toContain("fixture console first");
      expect(diagnostics.split(/\r?\n/).filter((line) => line.includes("vite:transform") && line.includes(sampleName)))
        .toHaveLength(1);

      // Count executed createVitest calls in every subprocess using Node's native coverage.
      const calls = fs.readdirSync(coverageDir).flatMap((name) => {
        const coverage: { result: Array<{
          url: string;
          functions: Array<{ functionName: string; ranges: Array<{ count: number }> }>;
        }> } = JSON.parse(fs.readFileSync(resolve(coverageDir, name), "utf8"));
        return coverage.result.filter(({ url }) => /\/vitest\/dist\/chunks\/cli-api\.[^/]+\.js$/.test(url))
          .flatMap(({ functions }) => functions.filter(({ functionName }) => functionName === "createVitest")
            .map(({ ranges }) => ranges[0]!.count));
      });
      expect(calls.reduce((total, count) => total + count, 0)).toBe(1);
    } finally {
      if (session.exitCode === null && session.signalCode === null) session.kill();
      await closed;
      output.close();
      fs.unlinkSync(dependencies);
      fs.rmSync(sampleProject, { recursive: true, force: true });
    }
  }, cliTimeout + 15_000);

  it(workerConfigCase, async () => {
    const invocations = [
      ["run", testFile, "tests/distribution.test.ts"],
      ["run"],
      ["run", "tests"],
      ["run", "tests/*.test.ts"],
      ["watch", testFile],
    ];
    const originalArgv = process.argv;
    try {
      for (const args of invocations) {
        process.argv = [process.execPath, runner, ...args];
        const loaded = await loadConfigFromFile({ command: "serve", mode: "test" }, configFile, root);
        expect(loaded, args.join(" ")).not.toBeNull();
        const test = loaded?.config.test;
        expect(test).toMatchObject({ include: ["tests/**/*.test.ts"], environment: "node" });
        expect([test?.minWorkers, test?.maxWorkers, test?.fileParallelism], args.join(" "))
          .toEqual([undefined, undefined, undefined]);
      }
    } finally {
      process.argv = originalArgv;
    }
  }, 30_000);
});
