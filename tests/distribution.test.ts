import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import * as sourceApi from "../src/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), owned = new Set<string>();
const distributionTestTimeout = 360_000;
const distributionCleanupReserve = 5_000;
let distributionTestTimedOut = false;
function assertDistributionFixtureActive(): void {
  if (distributionTestTimedOut) throw new Error("Prior distribution timeout retained its original installation child; later actions cannot replace it");
}
beforeEach(() => { assertDistributionFixtureActive(); });
const expectedRuntime = ["createCoreApi", "dispatch"];
const hash = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
function sandbox(): { base: string; env: NodeJS.ProcessEnv } {
  assertDistributionFixtureActive();
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ait-distribution-")); owned.add(base);
  const home = path.join(base, "home"), temporary = path.join(base, "temporary"); fs.mkdirSync(home); fs.mkdirSync(temporary);
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    TMP: temporary, TEMP: temporary, TMPDIR: temporary, GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0", npm_config_cache: path.join(base, "npm-cache") };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_TEMPLATE_DIR"]) delete env[key as keyof typeof env];
  return { base, env };
}
afterEach((context) => {
  const timedOut = context.task.result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (timedOut || context.task.result?.state === "fail") {
    const diagnostic = fs.mkdtempSync(path.join(os.tmpdir(), "ait-distribution-retained-"));
    fs.writeFileSync(path.join(diagnostic, "retained-test-result.json"), JSON.stringify({
      test: context.task.name, timedOut, roots: [...owned], retained: true,
      errors: context.task.result?.errors?.map((error) => error.message) ?? [],
    }, null, 2) + "\n");
    console.error(JSON.stringify({ distributionTest: context.task.name, timedOut, diagnostic, retainedRoots: [...owned] }));
    if (timedOut) distributionTestTimedOut = true;
  }
  if (distributionTestTimedOut) return;
  for (const root of owned) {
    if (path.dirname(fs.realpathSync(root)) !== fs.realpathSync(os.tmpdir()) || !path.basename(root).startsWith("ait-distribution-")) throw new Error("Unsafe distribution cleanup");
    if (context.task.result?.state === "fail") console.error(JSON.stringify({ distributionFixture: root, retained: true }));
    else fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  owned.clear();
});
interface ProcessResult { exit: number | null; stdout: string; stderr: string; diagnostic: string; }
function withProcessContext(error: unknown, context: string): Error {
  if (error instanceof Error) {
    error.message = context + "\n" + error.message;
    return error;
  }
  return new Error(context + "\n" + String(error));
}
async function execute(stage: string, cwd: string, env: NodeJS.ProcessEnv, executable: string, args: string[], deadline = performance.now() + 180_000, windowsVerbatimArguments = false): Promise<ProcessResult> {
  assertDistributionFixtureActive();
  const command = stage + " in " + cwd + ": " + JSON.stringify([executable, ...args]);
  let stdout = "", stderr = "";
  const outputs = () => "\nstdout:\n" + stdout + "\nstderr:\n" + stderr;
  if (deadline - performance.now() < 1) {
    throw new Error(command + " timed out before launch (no process started)" + outputs());
  }
  return new Promise((resolve, reject) => {
    try {
      const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}) });
      const diagnostic = (exit: number | null, signal: NodeJS.Signals | null) => "\nexitCode: " + exit + "\nsignal: " + signal + outputs();
      let timedOut = false;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (text: string) => { stdout += text; });
      child.stderr.on("data", (text: string) => { stderr += text; });
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch (error) {
          reject(withProcessContext(error, command + " timed out while terminating" + diagnostic(child.exitCode, child.signalCode)));
        }
      }, Math.max(0, Math.floor(deadline - performance.now())));
      child.once("error", (error) => {
        clearTimeout(timer);
        const failure = timedOut ? " timed out while terminating" : " could not start";
        reject(withProcessContext(error, command + failure + diagnostic(child.exitCode, child.signalCode)));
      });
      child.once("close", (exit, signal) => {
        clearTimeout(timer);
        if (timedOut || performance.now() >= deadline) {
          reject(new Error(command + " timed out at the local deadline" + diagnostic(exit, signal)));
        } else if (signal !== null) {
          reject(new Error(command + " terminated by signal" + diagnostic(exit, signal)));
        } else {
          resolve({ exit, stdout, stderr, diagnostic: command + diagnostic(exit, signal) });
        }
      });
    } catch (error) {
      reject(withProcessContext(error, command + " could not start" + outputs()));
    }
  });
}
function npmEntry(stage: string): string {
  const candidates = [process.env.npm_execpath, path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")];
  const result = candidates.find((file) => file !== undefined && /\.[cm]?js$/i.test(file) && fs.existsSync(file));
  if (result === undefined) throw new Error(stage + " could not start: actual npm-cli.js is required; run through npm test or a Node distribution containing npm");
  return result;
}
async function npm(stage: string, cwd: string, env: NodeJS.ProcessEnv, args: string[], deadline: number): Promise<ProcessResult> {
  const result = await execute(stage, cwd, env, process.execPath, [npmEntry(stage), ...args], deadline);
  expect(result.exit, result.diagnostic).toBe(0);
  return result;
}
function sourceFacts(): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (relative: string): void => {
    const absolute = path.join(ROOT, relative), state = fs.lstatSync(absolute);
    if (state.isSymbolicLink()) throw new Error(`Linked distribution source: ${relative}`);
    if (state.isDirectory()) for (const name of fs.readdirSync(absolute).sort()) visit(relative + "/" + name);
    else if (state.isFile()) result[relative] = hash(fs.readFileSync(absolute));
  };
  for (const relative of ["src", "tests", "docs", "README.md", "package.json", "package-lock.json", "tsconfig.json", "vitest.config.ts"]) visit(relative);
  const git = spawnSync("git", ["--no-optional-locks", "rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  result.gitHead = String(git.status) + ":" + git.stdout;
  const index = path.join(ROOT, ".git", "index"); result.gitIndex = fs.existsSync(index) ? hash(fs.readFileSync(index)) : "absent";
  return result;
}
function json(file: string): Record<string, unknown> { return JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8")) as Record<string, unknown>; }

const nextActionSource = "src/orchestration/next-action.ts";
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

describe("quality_distribution_tests", () => {
  it("keeps fixture writes outside source and detects missing executables as failures", async () => {
    const fixture = sandbox(), before = sourceFacts(), cwd = path.join(fixture.base, "consumer"); fs.mkdirSync(cwd);
    expect(path.dirname(cwd)).toBe(fixture.base); expect(fixture.env.HOME).not.toBe(process.env.HOME);
    await expect(execute("Missing executable fixture check", cwd, fixture.env, path.join(fixture.base, "nonexistent-node"), [])).rejects.toMatchObject({ code: "ENOENT" });
    expect(sourceFacts()).toEqual(before);
  });
});

describe("unit_package_entry", () => {
  it("retains exactly two runtime entries and all47 grouped method identities", () => {
    expect(Object.keys(sourceApi).sort()).toEqual(expectedRuntime);
    const client = sourceApi.createCoreApi();
    expect(Object.values(client).reduce((count, group) => count + Object.keys(group).length, 0)).toBe(47);
    expect(fs.readFileSync(path.join(ROOT, "src/index.ts"), "utf8")).not.toMatch(/export\s*\{[^}]*NextAction|next-action/);
  });
});

describe("unit_package_distribution", () => {
  it("keeps exact exports/bin/types, clean build hooks and lock-root version agreement", () => {
    const manifest = json("package.json"), lock = json("package-lock.json");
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
});

describe("unit_typescript_config", () => {
  it("preserves strict source and consumer checks with one NodeNext package output", () => {
    const parsed = ts.readConfigFile(path.join(ROOT, "tsconfig.json"), ts.sys.readFile); expect(parsed.error).toBeUndefined();
    expect(parsed.config.compilerOptions).toMatchObject({ strict: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true,
      forceConsistentCasingInFileNames: true, declaration: true, module: "NodeNext", moduleResolution: "NodeNext", outDir: "dist", rootDir: "." });
    expect(parsed.config.include).toEqual(["src/**/*.ts", "tests/**/*.ts"]);
  });
});

describe("unit_vitest_config", () => {
  it("discovers every actual test path while excluding copied builds and migration work", () => {
    const source = fs.readFileSync(path.join(ROOT, "vitest.config.ts"), "utf8");
    expect(source).toMatch(/include:\s*\["tests\/\*\*\/\*\.test\.ts"\]/); expect(source).toMatch(/environment:\s*"node"/);
    expect(source).not.toMatch(/setupFiles|globalSetup|mock\(|credential|USERPROFILE/);
    const files = fs.readdirSync(path.join(ROOT, "tests")).filter((name) => name.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(0); expect(files).toEqual(expect.arrayContaining(["distribution.test.ts", "public-api.test.ts", "api-documentation.test.ts"]));
  });
});

describe("module_delivery_distribution_tests", () => {
  it("builds from lock in a clean source copy, packs and installs real files, then consumes package types/Node/CLI/wrapper", async () => {
    // Start before preparing the fixture and leave time for failure reporting and cleanup.
    const deadline = performance.now() + distributionTestTimeout - distributionCleanupReserve;
    const fixture = sandbox(), original = sourceFacts(), source = path.join(fixture.base, "source"), consumer = path.join(fixture.base, "consumer"), packs = path.join(fixture.base, "packs");
    fs.mkdirSync(source); fs.mkdirSync(consumer); fs.mkdirSync(packs);
    try {
      for (const relative of ["src", "tests", "docs", "README.md", "package.json", "package-lock.json", "tsconfig.json", "vitest.config.ts"])
        fs.cpSync(path.join(ROOT, relative), path.join(source, relative), { recursive: true, dereference: false, errorOnExist: true });
      expect(fs.existsSync(path.join(source, "dist"))).toBe(false);
      await npm("Clean source npm ci", source, fixture.env, ["ci", "--no-audit", "--no-fund", "--fetch-retries=0", "--fetch-timeout=30000"], deadline);
      await npm("Clean source npm run build", source, fixture.env, ["run", "build"], deadline);
      const packed = await npm("Source npm pack", source, fixture.env, ["pack", "--json", "--ignore-scripts", "--pack-destination", packs], deadline);
      const records = JSON.parse(packed.stdout) as { filename: string; version: string; files: { path: string }[] }[]; expect(records).toHaveLength(1);
      const record = records[0]!, files = record.files.map((file) => file.path);
      const shimSource = path.join(source, nextActionSource);
      const boundary = nextActionBoundary(fs.existsSync(shimSource) ? fs.readFileSync(shimSource, "utf8") : null,
        [fs.readFileSync(path.join(source, "src/index.ts"), "utf8"), fs.readFileSync(path.join(source, "dist/src/index.js"), "utf8"), fs.readFileSync(path.join(source, "dist/src/index.d.ts"), "utf8")]);
      expect(files).toEqual(expect.arrayContaining(["package.json", "README.md", "docs/node-api.md", "docs/cli.md", "dist/src/index.js", "dist/src/index.d.ts", "dist/src/bin.js", "dist/src/api/worker.js", "dist/src/git/worker.js"]));
      for (const file of files) { expect(file).toMatch(/^(?:dist\/src\/|package\.json$|README\.md$|docs\/(?:node-api|cli)\.md$)/); expect(file).not.toMatch(/(?:^|\/)(?:tests|tmp|migration-records|project-docs)(?:\/|$)/); }
      assertNextActionFiles(boundary, files, (file) => fs.readFileSync(path.join(source, file), "utf8"));
      const tarball = path.join(packs, record.filename); expect(fs.statSync(tarball).size).toBeGreaterThan(0);
      fs.writeFileSync(path.join(consumer, "package.json"), '{"name":"distribution-consumer","private":true,"type":"module"}');
      await npm("Consumer npm install", consumer, fixture.env, ["install", tarball, "--no-audit", "--no-fund", "--fetch-retries=0", "--fetch-timeout=30000"], deadline);
      const installed = path.join(consumer, "node_modules/ait-core"); expect(fs.lstatSync(installed).isSymbolicLink()).toBe(false);
      assertNextActionFiles(boundary, files, (file) => fs.readFileSync(path.join(installed, file), "utf8"));
      for (const file of files.filter((file) => file.startsWith(nextActionStem))) expect(hash(fs.readFileSync(path.join(installed, file)))).toBe(hash(fs.readFileSync(path.join(source, file))));
      for (const relative of ["package.json", "README.md", "docs/node-api.md", "docs/cli.md"]) expect(hash(fs.readFileSync(path.join(installed, relative)))).toBe(hash(fs.readFileSync(path.join(source, relative))));
      const script = path.join(consumer, "consumer.mjs");
      fs.writeFileSync(script, `import assert from 'node:assert/strict';import * as api from 'ait-core';import fs from 'node:fs';const before=fs.readdirSync('.');assert.deepEqual(Object.keys(api).sort(),['createCoreApi','dispatch']);const core=api.createCoreApi();assert.equal(Object.values(core).reduce((n,g)=>n+Object.keys(g).length,0),47);assert.deepEqual(fs.readdirSync('.'),before);const version=await core.project.documentVersion();assert.deepEqual(version,{ok:true,data:{version:'unversioned'}});const check=await core.project.init({check:true});assert.equal(check.ok,true);assert.equal(check.data.ok,false);assert.deepEqual(fs.readdirSync('.'),before);console.log(JSON.stringify({exports:Object.keys(api).sort(),methods:47}));`);
      const executed = await execute("Installed Node consumer", consumer, fixture.env, process.execPath, [script], deadline); expect(executed.exit, executed.diagnostic).toBe(0); expect(JSON.parse(executed.stdout)).toEqual({ exports: expectedRuntime, methods: 47 });
      const consumerTs = path.join(consumer, "consumer.mts");
      fs.writeFileSync(consumerTs, "import {createCoreApi} from 'ait-core';import type * as T from 'ait-core';\n// @ts-expect-error Advice types stay absent in both the transition and retired package.\nimport type {NextAction} from 'ait-core';\n// @ts-expect-error The former runtime advice type is also absent.\nimport type {RuntimeNextAction} from 'ait-core';\nconst c=createCoreApi();const p:T.R<T.MemoryDelivery>=c.delivery.prepare({tddRootId:'[TDD]-one'});const r:T.R<T.VersionInspection & T.EvolutionInspection>=c.version.inspect({version:'v1.0'});void p;void r;\n");
      const typed = await execute("Installed TypeScript consumer", consumer, fixture.env, process.execPath, [path.join(source, "node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--exactOptionalPropertyTypes", "--module", "NodeNext", "--moduleResolution", "NodeNext", "--target", "ES2022", "--typeRoots", path.join(source, "node_modules/@types"), consumerTs], deadline);
      expect(typed.exit, typed.diagnostic).toBe(0);
      const bin = path.join(installed, "dist/src/bin.js"), missing = await execute("Installed CLI usage error", consumer, fixture.env, process.execPath, [bin], deadline); expect(missing.exit, missing.diagnostic).toBe(1); expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, code: "USAGE_ERROR" });
      const initialized = await execute("Installed CLI init", consumer, fixture.env, process.execPath, [bin, "init", "--name", "distribution"], deadline); expect(initialized.exit, initialized.diagnostic).toBe(0); expect(JSON.parse(initialized.stdout)).toMatchObject({ ok: true, data: { project_model: "spec-evolution/1", specification_state: "empty" } });
      const reference = fs.readFileSync(path.join(installed, "docs/node-api.md"), "utf8").replace(/\r\n/g, "\n");
      const example = [...reference.matchAll(/(?:```|~~~)ts\n([\s\S]*?)(?:```|~~~)/g)].map((match) => match[1]!).find((text) => text.includes("const core: CoreApi"));
      expect(example).toBeDefined();
      const documented = ts.transpileModule(example!, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
      const documentScript = path.join(consumer, "documented-consumer.mjs"); fs.writeFileSync(documentScript, documented + "\nconsole.log('DISTRIBUTION_DOC='+JSON.stringify(result));\n");
      const documentResult = await execute("Documented Node consumer", consumer, fixture.env, process.execPath, [documentScript], deadline); expect(documentResult.exit, documentResult.diagnostic).toBe(0);
      const recordLine = documentResult.stdout.split(/\r?\n/).filter((line) => line.startsWith("DISTRIBUTION_DOC=")); expect(recordLine).toHaveLength(1);
      expect(JSON.parse(recordLine[0]!.slice("DISTRIBUTION_DOC=".length))).toMatchObject({ ok: true, data: { active_version: null, phase: null, baseline_empty: true } });
      const wrapper = path.join(consumer, "project-docs/.ait", process.platform === "win32" ? "ait-cli.cmd" : "ait-cli"); expect(fs.readFileSync(wrapper, "utf8")).toContain(path.join(installed, "dist/src/bin.js"));
      const capabilities = await execute("Installed CLI capabilities", consumer, fixture.env, process.execPath, [bin, "version", "status", "--capabilities"], deadline); expect(capabilities.exit, capabilities.diagnostic).toBe(0); expect(JSON.parse(capabilities.stdout)).toMatchObject({ ok: true, data: { capabilities: { package_version: record.version, spec_evolution: 1 } } });
      const wrapperRun = process.platform === "win32" ? await execute("Generated Windows wrapper", consumer, fixture.env, process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `""${wrapper}" --version"`], deadline, true) : await execute("Generated wrapper", consumer, fixture.env, wrapper, ["--version"], deadline);
      expect(wrapperRun.exit, wrapperRun.diagnostic).toBe(0); expect(JSON.parse(wrapperRun.stdout)).toEqual({ ok: true, data: { version: "unversioned" } });
    } finally { expect(sourceFacts()).toEqual(original); }
  }, distributionTestTimeout);
});
