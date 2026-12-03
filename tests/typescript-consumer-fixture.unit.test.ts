import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveAitDeclarationEntry, withTypeScriptConsumer } from "./fixtures/typescript-consumer.js";

const declarationEntry = resolveAitDeclarationEntry(import.meta.url);

const invalidSource = `import { createCoreApi } from "ait-core";
createCoreApi({ gitUsername: 42 });`;

const validSource = `import { createCoreApi } from "ait-core";
createCoreApi({ gitUsername: "consumer" });`;

describe("unit_typescript_consumer_fixture", () => {
  it("isolates consumer diagnostics and resolves the copied public declaration closure", () => {
    const invalidDirectory = withTypeScriptConsumer(declarationEntry, invalidSource, ({
      program, directory, filename, diagnostics,
    }) => {
      const consumer = program.getSourceFile(filename);
      expect(consumer?.text).toBe(invalidSource);
      expect(diagnostics).toEqual([
        `${consumer?.fileName}:2: Type 'number' is not assignable to type 'string'.`,
      ]);
      expect(fs.existsSync(filename)).toBe(true);
      return directory;
    });
    expect(fs.existsSync(invalidDirectory)).toBe(false);

    const validDirectory = withTypeScriptConsumer(declarationEntry, validSource, ({
      program, directory, packageDirectory, filename, diagnostics, implementationReads,
    }) => {
      expect(program.getSourceFile(filename)?.text).toBe(validSource);
      expect(diagnostics).toEqual([]);
      expect(implementationReads).toEqual([]);
      expect(program.getSourceFile(path.join(packageDirectory, "index.d.ts"))?.isDeclarationFile).toBe(true);
      expect(program.getSourceFile(path.join(packageDirectory, "api", "core.d.ts"))?.isDeclarationFile).toBe(true);
      expect(program.getSourceFile(path.join(packageDirectory, "api", "types.d.ts"))?.isDeclarationFile).toBe(true);
      expect(fs.existsSync(filename)).toBe(true);
      return directory;
    });
    expect(validDirectory).not.toBe(invalidDirectory);
    expect(fs.existsSync(validDirectory)).toBe(false);
  });

  it("removes the temporary directory when inspection throws", () => {
    const inspectionError = new Error("consumer inspection failed");
    let temporaryDirectory = "";

    expect(() => withTypeScriptConsumer(declarationEntry, "export {};", ({ directory }) => {
      temporaryDirectory = directory;
      expect(fs.existsSync(directory)).toBe(true);
      throw inspectionError;
    })).toThrow(inspectionError);

    expect(temporaryDirectory).not.toBe("");
    expect(fs.existsSync(temporaryDirectory)).toBe(false);
  });
});
