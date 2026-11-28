import { describe, expect, it } from "vitest";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const configPath = fileURLToPath(new URL("../tsconfig.json", import.meta.url));

describe("unit_typescript_config", () => {
  it("preserves strict source and consumer checks with one NodeNext package output", () => {
    const parsed = ts.readConfigFile(configPath, ts.sys.readFile); expect(parsed.error).toBeUndefined();
    expect(parsed.config.compilerOptions).toMatchObject({ strict: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true,
      forceConsistentCasingInFileNames: true, declaration: true, sourceMap: true, target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", outDir: "dist", rootDir: "." });
    expect(parsed.config.include).toEqual(["src/**/*.ts", "tests/**/*.ts"]);
  });
});
