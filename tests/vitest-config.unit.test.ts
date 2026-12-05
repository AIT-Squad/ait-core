import { execFile } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadConfigFromFile } from "vite";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const configFile = fileURLToPath(new URL("../vitest.config.ts", import.meta.url));
const runner = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const testFile = "tests/vitest-config.unit.test.ts";
const discoveryCase = "discovers every actual test path while excluding copied builds and migration work";

describe("unit_vitest_config", () => {
  it(discoveryCase, () => {
    const source = fs.readFileSync(new URL("../vitest.config.ts", import.meta.url), "utf8");
    expect(source).toMatch(/include:\s*\["tests\/\*\*\/\*\.test\.ts"\]/); expect(source).toMatch(/environment:\s*"node"/);
    expect(source).not.toMatch(/setupFiles|globalSetup|mock\(|credential|USERPROFILE/);
    const files = fs.readdirSync(new URL("./", import.meta.url)).filter((name) => name.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(0); expect(files).toEqual(expect.arrayContaining(["distribution.test.ts", "public-api.test.ts", "api-documentation.test.ts", "vitest-config.unit.test.ts"]));
  });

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
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [
      "--import", `data:text/javascript;base64,${probe}`,
      runner, "run", testFile,
      "-t", `${discoveryCase}|tests/distribution.test.ts`,
      "--reporter=json", "--pool=forks", "--minWorkers=3", "--maxWorkers=3",
    ], { cwd: root, encoding: "utf8", timeout: 15_000, windowsHide: true });

    const slots = new Set(Array.from(stderr.matchAll(/^worker-slot=(\d+)$/gm), ([, slot]) => slot));
    expect([...slots]).toEqual(["1"]);
    expect(JSON.parse(stdout)).toMatchObject({ success: true, numPassedTests: 1 });
  }, 20_000);

  it("keeps the existing worker configuration for multi-file, unfiltered, directory, pattern, and watch runs", async () => {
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
