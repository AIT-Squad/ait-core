import { exec as execCallback } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const exec = promisify(execCallback);
const PREPARE_ENTRY = "dist/tests/fixtures/lifecycle.js";
const VITEST_ENTRY = "node_modules/vitest/vitest.mjs";

function json(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8")) as Record<string, unknown>;
}

describe("unit_package_distribution", () => {
  it("keeps exact exports/bin/types, clean build hooks and lock-root version agreement", async () => {
    const manifest = json("package.json");
    const lock = json("package-lock.json");

    expect(manifest).toMatchObject({ name: "ait-core", version: "0.4.3", type: "module" });
    expect(lock.name).toBe(manifest.name);
    expect(manifest.main).toBe("./dist/src/index.js");
    expect(manifest.types).toBe("./dist/src/index.d.ts");
    expect(manifest.exports).toEqual({
      ".": {
        types: "./dist/src/index.d.ts",
        import: "./dist/src/index.js",
        default: "./dist/src/index.js",
      },
    });
    expect(manifest.bin).toEqual({ ait: "./dist/src/bin.js" });
    expect(manifest.engines).toEqual({ node: ">=22" });
    expect(manifest.files).toEqual(["dist/src", "README.md", "docs/node-api.md", "docs/cli.md"]);
    expect(manifest.scripts).toMatchObject({
      build: "tsc -p tsconfig.json",
      prepack: "npm run build",
      pretest: "npm run build",
      test: `node ${PREPARE_ENTRY} prepare-round-package && node ${VITEST_ENTRY} run`,
    });
    expect(lock.version).toBe(manifest.version);
    expect((lock.packages as Record<string, { version: string }>)[""]?.version).toBe(manifest.version);

    // Exercise npm's lifecycle shell and argument forwarding with lightweight entrypoint probes.
    const temporaryRoot = fs.realpathSync(os.tmpdir());
    const cwd = fs.mkdtempSync(path.join(temporaryRoot, "ait-test-script-"));
    try {
      fs.copyFileSync(path.join(ROOT, "package.json"), path.join(cwd, "package.json"));
      const probes = {
        [PREPARE_ENTRY]: `
          console.log(JSON.stringify(["prepare", ...process.argv.slice(2)]));
          if (process.env.AIT_TEST_PREPARATION_FAIL === "1") process.exitCode = 23;
        `,
        [VITEST_ENTRY]: `
          console.log(JSON.stringify(["vitest", ...process.argv.slice(2)]));
        `,
      };
      for (const [file, contents] of Object.entries(probes)) {
        const target = path.join(cwd, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, contents);
      }

      const command = 'npm --silent --ignore-scripts test -- tests/dogfood.test.ts -t "keeps exact exports/bin/types"';
      const options = { cwd, timeout: 10_000, windowsHide: true };
      const prepared = await exec(command, {
        ...options,
        env: { ...process.env, AIT_TEST_PREPARATION_FAIL: "0" },
      });
      expect(prepared.stdout.trimEnd().split(/\r?\n/u).map((line) => JSON.parse(line))).toEqual([
        ["prepare", "prepare-round-package"],
        ["vitest", "run", "tests/dogfood.test.ts", "-t", "keeps exact exports/bin/types"],
      ]);
      await expect(exec(command, {
        ...options,
        env: { ...process.env, AIT_TEST_PREPARATION_FAIL: "1" },
      })).rejects.toMatchObject({
        code: 23,
        stdout: expect.stringMatching(/^\["prepare","prepare-round-package"\]\r?\n$/u),
      });
    } finally {
      if (path.dirname(fs.realpathSync(cwd)) === temporaryRoot) {
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    }
  }, 30_000);
});
