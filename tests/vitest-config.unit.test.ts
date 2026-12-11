import { execFile } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadConfigFromFile } from "vite";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const configFile = fileURLToPath(new URL("../vitest.config.ts", import.meta.url));
const runner = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const testFile = "tests/vitest-config.unit.test.ts";
const discoveryCase = "discovers every actual test path while excluding copied builds and migration work";
const workerConfigCase = "keeps the existing worker configuration for multi-file, unfiltered, directory, pattern, and watch runs";
const execFileAsync = promisify(execFile);

async function listTests(args: string[], env = process.env, cwd = root): Promise<Array<{ file: string; name?: string }>> {
  const { stdout } = await execFileAsync(process.execPath, [
    runner, "list", ...args, "--reporter=json", "--json", "--maxWorkers=1", "--minWorkers=1",
  ], { cwd, env, encoding: "utf8", timeout: 15_000, windowsHide: true });
  return JSON.parse(stdout);
}

describe("unit_vitest_config", () => {
  it(discoveryCase, async () => {
    const source = fs.readFileSync(new URL("../vitest.config.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/setupFiles|globalSetup|mock\(|credential|USERPROFILE/);
    const relativePath = (file: string) => relative(root, file).replaceAll("\\", "/");
    const expectedFiles = fs.readdirSync(new URL("./", import.meta.url), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
      .map((entry) => relativePath(resolve(entry.parentPath, entry.name)));
    const listedFiles = (await listTests(["--filesOnly"])).map(({ file }) => relativePath(file));
    expect(listedFiles.sort()).toEqual(expectedFiles.sort());
    expect(listedFiles).toEqual(expect.arrayContaining([
      testFile, "tests/distribution.test.ts", "tests/public-api.test.ts", "tests/api-documentation.test.ts",
    ]));

    const sampleProject = fs.mkdtempSync(resolve(tmpdir(), "ait-vitest-discovery-"));
    try {
      const sampleFile = resolve(sampleProject, "tests/ordinary.test.ts");
      fs.mkdirSync(resolve(sampleProject, "tests"));
      fs.writeFileSync(sampleFile, `
        describe("ordinary sample suite", () => {
          it("collects a sample case", () => {});
        });
      `);
      const sampleTests = await listTests(["--config", configFile, "--globals"], process.env, sampleProject);
      expect(sampleTests.map(({ file, name }) => ({ file: relative(sampleProject, file).replaceAll("\\", "/"), name })))
        .toEqual([{ file: "tests/ordinary.test.ts", name: "ordinary sample suite > collects a sample case" }]);
    } finally {
      fs.rmSync(sampleProject, { recursive: true, force: true });
    }

    const corpusFile = "tests/system-contracts.test.ts";
    const corpusGroup = "module_root_f4_retained_corpus";
    // A nonempty input registers the specialist cases during collection without executing them.
    const withCorpusInput = { ...process.env, AIT_F4_INPUT: "package.json" };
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
    await expect(execFileAsync(process.execPath, [
      runner, "run", corpusFile, "-t", corpusGroup, "--reporter=json", "--maxWorkers=1", "--minWorkers=1",
    ], { cwd: root, env: { ...process.env, AIT_F4_INPUT: "" }, encoding: "utf8", timeout: 15_000, windowsHide: true }))
      .rejects.toMatchObject({
        code: 1,
        stdout: "",
        stderr: expect.stringContaining("Set AIT_F4_INPUT to run the " + corpusGroup + " external corpus tests"),
      });
  }, 45_000);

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
    ], { cwd: root, encoding: "utf8", timeout: 15_000, windowsHide: true });

    const slots = new Set(Array.from(stderr.matchAll(/^worker-slot=(\d+)$/gm), ([, slot]) => slot));
    expect([...slots]).toEqual(["1"]);
    expect(JSON.parse(stdout)).toMatchObject({ success: true, numPassedTests: 1 });
  }, 20_000);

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
  });
});
