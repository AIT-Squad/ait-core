import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function json(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8")) as Record<string, unknown>;
}

describe("unit_package_distribution", () => {
  it("keeps exact exports/bin/types, clean build hooks and lock-root version agreement", () => {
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
    });
    expect(lock.version).toBe(manifest.version);
    expect((lock.packages as Record<string, { version: string }>)[""]?.version).toBe(manifest.version);
  });
});
