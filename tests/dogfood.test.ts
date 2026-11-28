import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function json(file: string): Record<string, unknown> { return JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8")) as Record<string, unknown>; }

const nextActionStem = "dist/src/orchestration/next-action";
type NextActionBoundary = "transitional-empty-shim" | "retired";
function emptyExportOnly(text: string, filename: string): boolean {
  // Parse declarations as ordinary TypeScript for diagnostics: transpileModule
  // cannot emit a .d.ts input. The actual filename still drives the AST below.
  const syntax = ts.transpileModule(text, { fileName: filename.replace(/\.(?:d\.ts|js)$/, ".ts"), reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).diagnostics ?? [];
  if (syntax.length !== 0) return false;
  const tree = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true);
  const statement = tree.statements[0];
  return tree.statements.length === 1 && statement !== undefined && ts.isExportDeclaration(statement) &&
    statement.moduleSpecifier === undefined && !statement.isTypeOnly && statement.modifiers === undefined &&
    statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause) && statement.exportClause.elements.length === 0;
}
function nextActionBoundary(source: string | null, publicEntries: readonly string[]): NextActionBoundary {
  if (publicEntries.some((entry) => /next[-_]action|\b(?:Runtime)?NextAction\b/.test(entry))) throw new Error("Retired advice module is referenced by a package entry");
  if (source === null) return "retired";
  if (!emptyExportOnly(source, "next-action.ts")) throw new Error("Only the current exact empty next-action shim is transitional");
  return "transitional-empty-shim";
}
function assertNextActionFiles(mode: NextActionBoundary, files: readonly string[], read: (file: string) => string): void {
  const obsolete = files.filter((file) => /next-action|next_action/.test(file));
  if (mode === "retired") { expect(obsolete).toEqual([]); return; }
  // This branch verifies the currently governed empty placeholder. It does
  // not claim that the separately planned AIT retirement has been executed.
  expect([...obsolete].sort()).toEqual([`${nextActionStem}.d.ts`, `${nextActionStem}.js`, `${nextActionStem}.js.map`].sort());
  for (const extension of [".js", ".d.ts"]) expect(emptyExportOnly(read(nextActionStem + extension), "next-action" + extension)).toBe(true);
  expect(read(nextActionStem + ".js").replace(/\/\/# sourceMappingURL=next-action\.js\.map\r?\n?$/, "").trim()).toBe("export {};");
  expect(JSON.parse(read(nextActionStem + ".js.map"))).toEqual({ version: 3, file: "next-action.js", sourceRoot: "",
    sources: ["../../../src/orchestration/next-action.ts"], names: [], mappings: "" });
}

describe("unit_package_distribution", () => {
  it("keeps exact exports/bin/types, clean build hooks and lock-root version agreement", () => {
    const manifest = json("package.json"), lock = json("package-lock.json");
    expect(manifest).toMatchObject({ name: "ait-core", version: "0.4.3", type: "module" });
    expect(lock.name).toBe(manifest.name);
    expect(manifest.main).toBe("./dist/src/index.js"); expect(manifest.types).toBe("./dist/src/index.d.ts");
    expect(manifest.exports).toEqual({ ".": { types: "./dist/src/index.d.ts", import: "./dist/src/index.js", default: "./dist/src/index.js" } });
    expect(manifest.bin).toEqual({ ait: "./dist/src/bin.js" }); expect(manifest.engines).toEqual({ node: ">=22" });
    expect(manifest.files).toEqual(["dist/src", "README.md", "docs/node-api.md", "docs/cli.md"]);
    expect(manifest.scripts).toMatchObject({ build: "tsc -p tsconfig.json", prepack: "npm run build", pretest: "npm run build" });
    expect(lock.version).toBe(manifest.version); expect((lock.packages as Record<string, { version: string }>)[""]?.version).toBe(manifest.version);
  });
  it("distinguishes the one empty transitional shim from completed retirement without relaxing public advice rejection", () => {
    expect(nextActionBoundary("/** Current governed placeholder. */\nexport {};\n", ["export { createCoreApi } from './api/core.js';"])).toBe("transitional-empty-shim");
    expect(nextActionBoundary(null, ["export { createCoreApi } from './api/core.js';"])).toBe("retired");
    for (const source of ["", "export const next = 1;", "export type NextAction = {};", "export * from './other.js';", "import './side-effect.js'; export {};", "export {}; console.log('effect');", "export { broken"]) {
      expect(() => nextActionBoundary(source, ["export {};"])).toThrow(/empty next-action shim/);
    }
    for (const entry of ["export * from './orchestration/next-action.js';", "import './orchestration/next-action.js';", "export type {NextAction} from './types.js';", "export type {RuntimeNextAction} from './types.js';"]) {
      expect(() => nextActionBoundary("export {};", [entry])).toThrow(/package entry/);
      expect(() => nextActionBoundary(null, [entry])).toThrow(/package entry/);
    }
    assertNextActionFiles("retired", [], () => { throw new Error("A retired artifact cannot be read"); });
    const outputs: Record<string, string> = { [`${nextActionStem}.js`]: "export {};\n//# sourceMappingURL=next-action.js.map\n",
      [`${nextActionStem}.d.ts`]: "/** Empty placeholder. */\nexport {};\n", [`${nextActionStem}.js.map`]: JSON.stringify({ version: 3, file: "next-action.js", sourceRoot: "", sources: ["../../../src/orchestration/next-action.ts"], names: [], mappings: "" }) };
    assertNextActionFiles("transitional-empty-shim", Object.keys(outputs), (file) => outputs[file]!);
    expect(() => assertNextActionFiles("retired", Object.keys(outputs), (file) => outputs[file]!)).toThrow();
    expect(() => assertNextActionFiles("transitional-empty-shim", [...Object.keys(outputs), "dist/src/next_action.js"], (file) => outputs[file]!)).toThrow();
    expect(() => assertNextActionFiles("transitional-empty-shim", Object.keys(outputs).filter((file) => !file.endsWith(".map")), (file) => outputs[file]!)).toThrow();
    expect(() => assertNextActionFiles("transitional-empty-shim", Object.keys(outputs), (file) => file.endsWith(".d.ts") ? "export interface NextAction {}" : outputs[file]!)).toThrow();
    expect(() => assertNextActionFiles("transitional-empty-shim", Object.keys(outputs), (file) => file.endsWith(".js") ? "export {}; console.log('effect');" : outputs[file]!)).toThrow();
    expect(() => assertNextActionFiles("transitional-empty-shim", Object.keys(outputs), (file) => file.endsWith(".map") ? outputs[file]!.replace('"mappings":""', '"mappings":"AAAA"') : outputs[file]!)).toThrow();
  });

  it("points the package manifest at built runtime files, public declarations and the same release guides", () => {
    for (const file of [
      "dist/src/index.js", "dist/src/index.d.ts", "dist/src/bin.js", "dist/src/api/worker.js",
      "README.md", "docs/node-api.md", "docs/cli.md",
    ]) {
      const absolute = path.join(ROOT, file);
      const stat = fs.statSync(absolute);
      expect(stat.isFile(), file).toBe(true);
      expect(stat.size, file).toBeGreaterThan(0);
    }
    const manifest = json("package.json");
    const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
    const cli = fs.readFileSync(path.join(ROOT, "docs/cli.md"), "utf8");
    expect(readme).toContain("ait-core " + manifest.version);
    expect(cli).toContain("ait-core-" + manifest.version + ".tgz");
    expect(readme).toContain("docs/node-api.md");
    expect(readme).toContain("docs/cli.md");
  });
});
