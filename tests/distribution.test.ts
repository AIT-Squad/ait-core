import { execFileSync } from "node:child_process";
import { parse } from "yaml";
import { createCoreApi as createSourceCoreApi } from "../src/index.js";
import type { ApiResult, CoreApi } from "../src/index.js";
import { resolveProjectRoot } from "../src/foundation/root.js";
import { projectContext } from "../src/api/read-models.js";
import { encodeIndexedGraph } from "../src/doc-model/schemas.js";
import { readActiveVersionIdentity, readMutationSnapshot, readSpecSnapshot } from "../src/specgraph/snapshot.js";
import type { VersionRef } from "../src/protocol/types.js";
import { normalizeTargetFile } from "../src/new-model/validator.js";
import { bindSources, readRecords } from "../src/evidence/registry.js";
import type { Manifest } from "../src/evidence/registry.js";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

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
  if (owned.size === 0) return;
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
      const runtimeFiles = ["dist/src/index.js", "dist/src/index.d.ts", "dist/src/bin.js", "dist/src/api/worker.js", "dist/src/git/worker.js"];
      for (const relative of ["package.json", "README.md", "docs/node-api.md", "docs/cli.md", ...runtimeFiles]) {
        expect(hash(fs.readFileSync(path.join(installed, relative))), relative).toBe(hash(fs.readFileSync(path.join(source, relative))));
      }
      const installedManifest = JSON.parse(fs.readFileSync(path.join(installed, "package.json"), "utf8"));
      expect(installedManifest).toMatchObject({ name: "ait-core", version: record.version });
      const installedEntry = fs.realpathSync(path.join(installed, installedManifest.main));
      const script = path.join(consumer, "consumer.mjs");
      fs.writeFileSync(script, `
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import * as api from "ait-core";
const before = fs.readdirSync(".");
assert.deepEqual(Object.keys(api).sort(), ["createCoreApi", "dispatch"]);
const core = api.createCoreApi();
assert.equal(Object.values(core).reduce((n, group) => n + Object.keys(group).length, 0), 47);
assert.deepEqual(fs.readdirSync("."), before);
assert.deepEqual(await core.project.documentVersion(), { ok: true, data: { version: "unversioned" } });
const check = await core.project.init({ check: true });
assert.equal(check.ok, true);
assert.equal(check.data.ok, false);
assert.deepEqual(fs.readdirSync("."), before);
const entry = fs.realpathSync(fileURLToPath(import.meta.resolve("ait-core")));
console.log(JSON.stringify({ entry, exports: Object.keys(api).sort(), methods: 47 }));
`);
      const executed = await execute("Installed Node consumer", consumer, fixture.env, process.execPath, [script], deadline);
      expect(executed.exit, executed.diagnostic).toBe(0);
      expect(JSON.parse(executed.stdout), executed.diagnostic).toEqual({ entry: installedEntry, exports: expectedRuntime, methods: 47 });
      const consumerTs = path.join(consumer, "consumer.mts");
      fs.writeFileSync(consumerTs, `
import { createCoreApi } from "ait-core";
import type * as T from "ait-core";
// @ts-expect-error Advice types stay absent in both the transition and retired package.
import type { NextAction } from "ait-core";
// @ts-expect-error The former runtime advice type is also absent.
import type { RuntimeNextAction } from "ait-core";

type Equal<A, B> = [A] extends [B] ? [B] extends [A] ? true : false : false;
function checkType<T extends true>(): void {}
const core = createCoreApi();
const id = "[FSD]-distribution";
const version = "v1.0";
const policy = core.governance.getPolicy();
checkType<Equal<NonNullable<T.EffectiveGovernancePolicy["capabilities"]>["chunk_readiness"], 1 | undefined>>();
checkType<Equal<NonNullable<T.EffectiveGovernancePolicy["capabilities"]>["context_references"], 1 | undefined>>();
checkType<Equal<NonNullable<T.EffectiveGovernancePolicy["capabilities"]>["direct_test_artifacts"], 1 | undefined>>();
checkType<Equal<typeof policy, T.R<T.EffectiveGovernancePolicy>>>();
checkType<Equal<T.VersionStatus["graph_schema"], "ait-specgraph/1" | "ait-specgraph/2" | undefined>>();
const analysis = { protocol: "spec-evolution/1", kind: "analyze" } as const;
const contentMode: "inline" | "references" = Math.random() > 0.5 ? "inline" : "references";
const omitted = core.fsd.create({ id, evolution: analysis });
const inline = core.fsd.create({ id, evolution: { ...analysis, contentMode: "inline" } });
const referenced = core.fsd.create({ id, evolution: { ...analysis, contentMode: "references" } });
const dynamic = core.fsd.create({ id, evolution: { ...analysis, contentMode } });
checkType<Equal<typeof omitted, T.R<T.DocumentResult>>>();
checkType<Equal<typeof inline, T.R<T.DocumentResult>>>();
checkType<Equal<typeof referenced, T.R<T.ReferencedDiscussion>>>();
checkType<Equal<typeof dynamic, T.R<T.DocumentResult | T.ReferencedDiscussion>>>();
const baselineGraph = core.graph.export();
const graph = core.graph.export({ version });
const extendedGraph = core.graph.export({ version, includePendingOrigins: true });
checkType<Equal<typeof baselineGraph, T.R<T.SpecGraph>>>();
checkType<Equal<typeof graph, T.R<T.SpecGraph>>>();
checkType<Equal<typeof extendedGraph, T.R<T.GraphExportResult>>>();
const memory = core.delivery.prepare({ tddRootId: "[TDD]-one" });
const referenceMemory = core.delivery.prepare({ tddRootId: "[TDD]-one", contentMode: "references" });
const referenceFile = core.delivery.prepare({ tddRootId: "[TDD]-one", contentMode: "references", output: "file" });
checkType<Equal<typeof memory, T.R<T.TddRootDelivery<T.MemoryDelivery>>>>();
checkType<Equal<typeof referenceMemory, T.R<T.TddRootDelivery<T.MemoryDelivery>>>>();
checkType<Equal<typeof referenceFile, T.R<T.TddRootDelivery<T.DeliveryPointer>>>>();
const testMemory = core.delivery.prepare({ ownerChunkId: "[TDD]-one:TEST", contentMode: "references" });
const testFile = core.delivery.prepare({ ownerChunkId: "[FSD]-distribution:TEST", output: "file" });
checkType<Equal<typeof testMemory, T.R<T.MemoryDelivery>>>();
checkType<Equal<typeof testFile, T.R<T.DeliveryPointer>>>();
// @ts-expect-error A request selects a single artifact owner.
core.delivery.prepare({ tddRootId: "[TDD]-one", ownerChunkId: "[TDD]-one:TEST" });
async function checkReceiptTypes() {
  const prepared = await memory;
  if (!prepared.ok) return;
  const known = await core.generation.registerReceipt({ generationToken: prepared.data.generation_token });
  if (known.ok) checkType<Equal<typeof known.data.tdd_root, string>>();
  const token: string = prepared.data.generation_token;
  const general = await core.generation.registerReceipt({ generationToken: token });
  if (general.ok) {
    checkType<Equal<typeof general.data.tdd_root, string | undefined>>();
    if (general.data.owner_kind === "tdd-test") checkType<Equal<typeof general.data.owner_chunk_id, string>>();
  }
}
checkType<Equal<T.MemoryDelivery["content"], string>>();
const inspection = core.version.inspect({ version });
checkType<Equal<typeof inspection, T.R<T.VersionInspection & T.EvolutionInspection>>>();
`);
      const typed = await execute("Clean source compiler checking installed consumer declarations", consumer, fixture.env, process.execPath, [path.join(source, "node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--exactOptionalPropertyTypes", "--module", "NodeNext", "--moduleResolution", "NodeNext", "--target", "ES2022", "--typeRoots", path.join(source, "node_modules/@types"), consumerTs], deadline);
      expect(typed.exit, typed.diagnostic).toBe(0);
      const bin = fs.realpathSync(path.join(installed, installedManifest.bin.ait)), missing = await execute("Installed CLI usage error", consumer, fixture.env, process.execPath, [bin], deadline); expect(missing.exit, missing.diagnostic).toBe(1); expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, code: "USAGE_ERROR" });
      const initialized = await execute("Installed CLI init", consumer, fixture.env, process.execPath, [bin, "init", "--name", "distribution"], deadline); expect(initialized.exit, initialized.diagnostic).toBe(0); expect(JSON.parse(initialized.stdout)).toMatchObject({ ok: true, data: { project_model: "spec-evolution/1", specification_state: "empty" } });
      const reference = fs.readFileSync(path.join(installed, "docs/node-api.md"), "utf8").replace(/\r\n/g, "\n");
      const snippets = [...reference.matchAll(/^(?<fence>\x60{3}|\x7e{3})ts\n(?<body>[\s\S]*?)^\k<fence>$/gm)].map((match) => match.groups!.body!);
      const example = snippets.find((text) => text.includes("const core: CoreApi"));
      const prdExample = snippets.find((text) => text.includes("function readResult<T extends object>"));
      const fsdExample = snippets.find((text) => text.includes("export async function readFsdDiscussion"));
      if (!example || !prdExample || !fsdExample) throw new Error("Installed Node reference lacks its session or discussion example");
      const wrapper = path.join(consumer, "project-docs/.ait", process.platform === "win32" ? "ait-cli.cmd" : "ait-cli");
      expect(fs.readFileSync(wrapper, "utf8")).toContain(bin);
      const runWrapper = (stage: string, args: string[]) => process.platform === "win32"
        ? execute(stage, consumer, fixture.env, process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", '""' + wrapper + '" ' + args.join(" ") + '"'], deadline, true)
        : execute(stage, consumer, fixture.env, wrapper, args, deadline);
      const wrapperRun = await runWrapper("Generated wrapper document version", ["--version"]);
      expect(wrapperRun.exit, wrapperRun.diagnostic).toBe(0);
      expect(JSON.parse(wrapperRun.stdout)).toEqual({ ok: true, data: { version: "unversioned" } });
      const capabilities = await execute("Installed CLI capabilities", consumer, fixture.env, process.execPath, [bin, "version", "status", "--capabilities"], deadline);
      expect(capabilities.exit, capabilities.diagnostic).toBe(0);
      const capabilitiesData = JSON.parse(capabilities.stdout);
      expect(capabilitiesData).toMatchObject({ ok: true, data: { capabilities: {
        package_version: record.version, spec_evolution: 1, chunk_readiness: 1, context_references: 1, direct_test_artifacts: 1,
      } } });
      const wrapperCapabilities = await runWrapper("Generated wrapper capabilities", ["version", "status", "--capabilities"]);
      expect(wrapperCapabilities.exit, wrapperCapabilities.diagnostic).toBe(0);
      expect(JSON.parse(wrapperCapabilities.stdout)).toEqual(capabilitiesData);

      // Use the installed build to encode the historical empty baseline before opening a version.
      const seeded = await execute("Encode the canonical historical graph", consumer, fixture.env, process.execPath,
        ["--input-type=module", "-e", `
import fs from "node:fs";
import { pathToFileURL } from "node:url";
const [codec, graphFile] = process.argv.slice(1);
const { encodeIndexedGraph } = await import(pathToFileURL(codec).href);
// In the production codec, an omitted graphSchema selects ait-specgraph/1.
const graph = encodeIndexedGraph({ nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [] });
if (!graph.ok) throw new Error("Could not encode the historical distribution graph: " + graph.error);
fs.writeFileSync(graphFile, graph.data);
`, path.join(installed, "dist/src/doc-model/schemas.js"), path.join(consumer, "project-docs/.meta/specgraph.yaml")], deadline);
      expect(seeded.exit, seeded.diagnostic).toBe(0);
      const directProject = path.join(consumer, "direct-project");
      fs.mkdirSync(directProject);
      const initializedDirect = await execute("Installed CLI init for the direct TEST graph", directProject, fixture.env,
        process.execPath, [bin, "init", "--name", "distribution"], deadline);
      expect(initializedDirect.exit, initializedDirect.diagnostic).toBe(0);
      expect(JSON.parse(initializedDirect.stdout)).toMatchObject({ ok: true, data: { project_model: "spec-evolution/1", specification_state: "empty" } });
      const readme = fs.readFileSync(path.join(installed, "README.md"), "utf8").replace(/\r\n/g, "\n");
      const generationExample = [...readme.matchAll(/^\x60{3}js\n([\s\S]*?)^\x60{3}$/gm)]
        .map((match) => match[1]!).find((body) => body.includes("export async function generateArtifact("));
      if (!generationExample) throw new Error("Installed README lacks its graph-based generation example");
      fs.writeFileSync(path.join(consumer, "documented-generation.mjs"), generationExample);

      const version = "v1.0", fsd = "[FSD]-distribution";
      const discussionModule = path.join(consumer, "documented-discussion.mjs");
      const snippetsForDiscussion = "import type { ApiResult } from 'ait-core';\n" +
        prdExample.slice(prdExample.indexOf("function readResult"), prdExample.indexOf("function emptyGraphChanges")) + fsdExample;
      const transpile = (text: string) => ts.transpileModule(text, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText;
      fs.writeFileSync(discussionModule, transpile(snippetsForDiscussion));
      const documentScript = path.join(consumer, "documented-consumer.mjs");
      fs.writeFileSync(documentScript, transpile(example) + "\nconst fixture = " + JSON.stringify({ version, fsd, bin }) + "\n" + String.raw`
import assert from "node:assert/strict";
import { readFsdDiscussion } from "./documented-discussion.mjs";
import { generateArtifact } from "./documented-generation.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const unwrap = result => {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
};
const session = result;
const policy = unwrap(await core.governance.getPolicy());
const { version, fsd, bin } = fixture;
const graphSchema = process.argv[2];
assert.ok(graphSchema === "ait-specgraph/1" || graphSchema === "ait-specgraph/2");
const direct = graphSchema === "ait-specgraph/2";
async function assertGenerationRejected(code, request, args, invoke) {
  const before = fs.readdirSync(os.tmpdir()).sort();
  const node = await invoke(request);
  assert.equal(node.ok, false, JSON.stringify(node));
  assert.equal(node.code, code);
  assert.ok(!Object.hasOwn(node, "data"));
  assert.deepEqual(fs.readdirSync(os.tmpdir()).sort(), before);
  const cli = spawnSync(process.execPath, [bin, "codegen", ...args], {
    encoding: "utf8", windowsHide: true, timeout: 45_000,
  });
  assert.ifError(cli.error);
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), node);
  assert.deepEqual(fs.readdirSync(os.tmpdir()).sort(), before);
}
const assertPrepareRejected = (code, ownerChunkId, version) => assertGenerationRejected(code,
  { ownerChunkId, output: "file", ...(version === undefined ? {} : { version }) },
  ["prepare", ownerChunkId, ...(version === undefined ? [] : ["--version", version])],
  (input) => core.delivery.prepare(input));
const assertReceiptRejected = (code, generationToken) => assertGenerationRejected(code,
  { generationToken }, ["receipt", "--generation-token", generationToken],
  (input) => core.generation.registerReceipt(input));
if (direct) {
  await assertPrepareRejected("NO_ACTIVE_VERSION", fsd + ":TEST");
  await assertReceiptRejected("NO_ACTIVE_VERSION", "unissued-token");
}
const prd = "[PRD]-distribution", requirement = prd + ":workflow", file = "prd/" + prd + ".md";
const userRequest = "使用已安装的包读取独立发行流程。";
const opened = unwrap(await core.version.create({ version }));
assert.equal(opened.version, version);
assert.equal(opened.graph_schema, graphSchema);
const analysis = { protocol: "spec-evolution/1", kind: "analyze" };
const initial = unwrap(await core.prd.create({ id: prd, evolution: { ...analysis, userRequest } }));
assert.equal(initial.mode, "discussion-context");
const rootText = "<!-- @id:" + prd + " -->\n## 发行项目\n通过已安装的包读取发行规格。\n";
const detail = "**用户故事:** 作为维护者，我希望核对 Unicode 正文 雪 🧪。\n\n#### 验收标准\n1. WHEN 读取发行规格 THEN 系统 SHALL 保留完整原始文字。\n";
const requirementText = "<!-- @id:" + requirement + " -->\n## 发行流程\n" + detail;
const graphChanges = {
  nodes: { set: [
    { id: prd, file, layer: "prd", containing_chunk: null, role: "root" },
    { id: requirement, file, layer: "prd", containing_chunk: prd, role: "responsibility" },
  ], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] },
  interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] },
};
const written = unwrap(await core.prd.create({ id: prd, contextToken: initial.context_token,
  evolution: { ...analysis, kind: "apply", userRequest, graph: graphChanges, decisions: [
    { id: prd, action: "add", reason: "Create the fixture product", content: rootText, placement: { file, after_chunk: null } },
    { id: requirement, action: "add", reason: "Create the fixture requirement", content: requirementText, placement: { file, after_chunk: prd } },
  ] },
}));
assert.equal(written.mode, "written");
unwrap(await core.prd.confirm());
const inline = await readFsdDiscussion(core, fsd, false);
const references = await readFsdDiscussion(core, fsd, true);
assert.equal(inline.discussion.mode, "discussion-context");
assert.equal(references.discussion.mode, "discussion-context-references");
assert.ok(inline.background.includes(detail));
assert.equal(references.background, inline.background);
assert.deepEqual(references.sources, inline.sources);
assert.deepEqual(references.changes, inline.changes);
const fsdFile = "fsd/" + fsd + ".md", responsibility = fsd + ":workflow", test = fsd + ":TEST";
const modulePath = "tests/distribution.module.mjs";
const moduleContract = "export function distributionValue(): string; Returns 雪 🧪. Passing any argument throws TypeError.";
const moduleCoverage = (unitTargets) => ({ test_chunk: test, kind: "module", subjects: [responsibility],
  child_tests: [], unit_targets: unitTargets, test_tdd_roots: [], runs: [{ id: "distribution_module", scenario_chunk: test }] });
const fsdChunks = [
  { id: fsd, role: "root", parent: null, after: null, title: "发行模块", text: "读取已安装包的规格图。" },
  { id: responsibility, role: "responsibility", parent: fsd, after: fsd, title: "读取规格", text: "读取同一版本的公开图。" },
  { id: test, role: "test", parent: fsd, after: responsibility, title: "模块 TEST", text: [
    direct
      ? "1. WHEN 调用方从已安装包找到模块验收属主 THEN 交付 SHALL 包含该模块公开的 distributionValue 契约，验收独立核对公开值为雪 🧪。"
      : "1. 安装后的 Node 包根导出选定工作版本时，断言节点集合包含本轮两个 PRD 块、FSD 根、职责和本 TEST，并按 URI 核对两条 derives；缺省导出的基线节点仍为空。",
    "2. 安装后的 CLI 使用同一版本及原来源选项导出时，断言完整 JSON 结果与 Node 的同版图一致。",
    "3. 用已安装包的文档样例分别读取缺省讨论和显式引用讨论，断言 UTF-8 字节引用还原后的背景、来源及变更与内联结果一致。",
  ].join("\n") },
];
const fsdGraph = { ...graphChanges,
  nodes: { set: fsdChunks.map(({ id, role, parent }) => ({ id, role, layer: "fsd", containing_chunk: parent, file: fsdFile })), remove: [] },
  add: direct ? [{ src: prd, dst: fsd, rel: "derives" }]
    : [{ src: prd, dst: fsd, rel: "derives" }, { src: requirement, dst: responsibility, rel: "derives" }],
  ...(direct ? {
    artifacts: { set: [{ owner_chunk: test, target_file: modulePath }], remove: [] },
    tests: { set: [moduleCoverage([])], remove: [] },
  } : {}),
};
const proposed = unwrap(await core.fsd.create({ id: fsd, parent: prd, evolution: analysis }));
const fsdWritten = unwrap(await core.fsd.create({ id: fsd, parent: prd, contextToken: proposed.context_token,
  evolution: { ...analysis, kind: "apply", graph: fsdGraph, decisions: fsdChunks.map(({ id, after, title, text }) => ({
    id, action: "add", reason: "Establish the selected graph's fixture relations", placement: { file: fsdFile, after_chunk: after },
    content: "<!-- @id:" + id + " -->\n## " + title + "\n" + text + "\n### 对外接口\n" +
      (direct && id === fsd ? moduleContract + "\n" : ""),
  })) },
}));
assert.equal(fsdWritten.mode, "written");
const finalDiscussion = await readFsdDiscussion(core, fsd, true);
assert.equal(finalDiscussion.discussion.mode, "discussion-context-references");
const expectedNodes = [prd, requirement, fsd, responsibility, test];
const expectedEdges = [...fsdGraph.add];
const tdd = "[TDD]-distribution_file", unitTest = tdd + ":TEST", tddFile = "tdd/" + tdd + ".md";
const implementationPath = "src/distribution-value.mjs", unitPath = "tests/distribution.unit.mjs";
const implementation = 'export function distributionValue() { if (arguments.length !== 0) throw new TypeError("No arguments expected"); return "雪 🧪"; }\n';
const design = "保留被测文件的完整 Unicode 源代码。";
if (direct) {
  const review = unwrap(await core.fsd.confirm({ reviewContext: true }));
  assert.deepEqual(review.targets.map(({ target_chunk }) => target_chunk), [fsd]);
  const source = review.sources.find(({ chunk_id, content }) => chunk_id === fsd && content.includes(moduleContract));
  assert.ok(source, "The review must deliver the actual public module contract");
  const line = source.content.split("\n").findIndex(value => value.includes(moduleContract)) + 1;
  const anchors = [{ sourceId: source.source_id, startLine: line, endLine: line }];
  unwrap(await core.fsd.confirm({ review: {
    protocol: review.protocol, requestFingerprint: review.request_fingerprint, mutationId: "distribution-module-contract",
    reviewer: { kind: "model", identity: "installed-module-consumer" },
    items: review.targets.map(target => ({
      targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
      checks: target.criteria.map(criterion => ({ criterion, anchors, verdict: "supported",
        rationale: "distributionValue has no parameters, returns the exact Unicode string and throws TypeError if given any argument." })),
      scenarios: target.required_scenario_kinds.map(kind => ({ id: "distribution-" + kind, kind, basis: anchors,
        api: "distributionValue", inputJson: JSON.stringify(kind === "invalid_input" ? [1] : []),
        expectedResultJson: JSON.stringify(kind === "invalid_input" ? { error: "TypeError" } : "雪 🧪"),
        continuation: kind === "invalid_input" ? "Call distributionValue again with no arguments." : "Compare the public string exactly.",
      })),
    })),
  } }));
  const tddIntent = { id: tdd, parent: responsibility, file: tddFile };
  const tddDiscussion = unwrap(await core.tdd.create({ ...tddIntent, evolution: analysis }));
  const detail = { src: responsibility, dst: tdd, rel: "details" };
  const writtenTdd = unwrap(await core.tdd.create({ ...tddIntent, contextToken: tddDiscussion.context_token,
    evolution: { ...analysis, kind: "apply", graph: {
      ...graphChanges,
      nodes: { set: [
        { id: tdd, file: tddFile, layer: "tdd", containing_chunk: null, role: "root" },
        { id: unitTest, file: tddFile, layer: "tdd", containing_chunk: tdd, role: "test" },
      ], remove: [] },
      add: [detail],
      artifacts: { set: [
        { owner_chunk: tdd, target_file: implementationPath }, { owner_chunk: unitTest, target_file: unitPath },
      ], remove: [] },
      tests: { set: [moduleCoverage([unitTest]), {
        test_chunk: unitTest, kind: "unit", subjects: [tdd], child_tests: [], unit_targets: [],
        test_tdd_roots: [], runs: [{ id: "distribution_unit", scenario_chunk: null }],
      }], remove: [] },
    }, decisions: [
      { id: tdd, action: "add", reason: "Define the tested implementation", placement: { file: tddFile, after_chunk: null },
        content: "<!-- @id:" + tdd + " -->\n## 发行制品\n" + design + "\n" },
      { id: unitTest, action: "add", reason: "Define its independent test", placement: { file: tddFile, after_chunk: tdd },
        content: "<!-- @id:" + unitTest + " -->\n## 文件 TEST\n1. 检验对外值与原始 Unicode 字节。\n" },
    ] },
  }));
  assert.equal(writtenTdd.mode, "written");
  await assertPrepareRejected("PHASE_NOT_OPEN", test, "baseline");
  await assertPrepareRejected("VERSION_NOT_FOUND", test, "v9.9");
  for (const owner of [tdd, unitTest, test]) {
    await assertPrepareRejected("TDD_NOT_CONFIRMED", owner);
  }
  await assertReceiptRejected("TDD_NOT_CONFIRMED", tddDiscussion.context_token);
  unwrap(await core.tdd.confirm());
  expectedNodes.push(tdd, unitTest);
  expectedEdges.push(detail);
}
const graph = unwrap(await core.graph.export({ version, includePendingOrigins: true }));
const nodes = new Map(graph.specs.map(node => [node.chunk_id, node]));
assert.deepEqual(graph.specs.map(node => node.chunk_id).sort(), expectedNodes.sort());
assert.equal(graph.edges.length, expectedEdges.length);
for (const edge of expectedEdges) {
  assert.ok(graph.edges.some(({ src, dst, rel }) => src === nodes.get(edge.src).uri && dst === nodes.get(edge.dst).uri && rel === edge.rel));
}
assert.deepEqual(graph.pending_origins, []);
assert.deepEqual(graph.origin_edges, []);
assert.deepEqual(unwrap(await core.graph.export({ version })).specs, graph.specs);
assert.deepEqual(unwrap(await core.graph.export()).specs, []);
const status = unwrap(await core.version.status({ version }));
assert.equal(status.graph_schema, graphSchema);
const deliveries = [];
let rejected;
if (direct) {
  const digest = (content) => createHash("sha256").update(content).digest("hex");
  const receipt = await generateArtifact(version, implementationPath, async (delivery) => {
    assert.equal(delivery.owner_kind, "tdd-root");
    assert.equal(delivery.tdd_root, tdd);
    assert.equal(delivery.target_file, implementationPath);
    assert.equal(delivery.target_state, "absent");
    fs.mkdirSync(path.dirname(delivery.target_file), { recursive: true });
    fs.writeFileSync(delivery.target_file, implementation, "utf8");
  });
  assert.equal(receipt.tdd_root, tdd);
  assert.equal(receipt.artifact_sha256, digest(implementation));
  const installedModule = await import(pathToFileURL(path.resolve(implementationPath)).href);
  assert.equal(installedModule.distributionValue(), "雪 🧪");
  assert.throws(() => installedModule.distributionValue(1), TypeError);
  const wanted = [
    { id: test, containing: fsd, ownerFile: fsdFile, kind: "fsd-test", target: modulePath, subjects: [responsibility], basis: [
      fsdChunks[0].text, moduleContract, fsdChunks[2].text.split("\n")[0],
    ], excluded: [fsdChunks[1].text, design, implementation, "## Current tested artifact"] },
    { id: unitTest, containing: tdd, ownerFile: tddFile, kind: "tdd-test", target: unitPath, subjects: [tdd],
      basis: [fsdChunks[1].text, design, implementation], excluded: [fsdChunks[0].text] },
  ];
  for (const owner of wanted) {
    const node = graph.specs.find(({ metadata }) => metadata.artifact_binding?.target === owner.target);
    assert.equal(node?.chunk_id, owner.id);
    assert.equal(node.file, owner.ownerFile);
    assert.equal(node.metadata.role, "test");
    assert.equal(node.metadata.containingChunk, owner.containing);
    assert.deepEqual(node.metadata.artifact_binding, { owner: node.chunk_id, target: owner.target });
    assert.deepEqual(node.metadata.test_coverage.subjects, owner.subjects);
    const delivery = unwrap(await core.delivery.prepare({ version, ownerChunkId: node.chunk_id }));
    assert.equal(delivery.owner_chunk_id, owner.id);
    assert.equal(delivery.owner_file, owner.ownerFile);
    assert.equal(delivery.owner_kind, owner.kind);
    assert.equal(delivery.target_file, owner.target);
    assert.equal(delivery.target_state, "absent");
    assert.equal("tdd_root" in delivery, false);
    assert.equal(Buffer.byteLength(delivery.content, "utf8"), delivery.bytes);
    assert.equal(digest(delivery.content), delivery.sha256);
    for (const basis of owner.basis) assert.ok(delivery.content.includes(basis), basis);
    for (const excluded of owner.excluded) assert.ok(!delivery.content.includes(excluded), excluded);
    if (owner.kind === "tdd-test") {
      const tested = { tested_file: implementationPath, state: "loaded", sha256: digest(implementation), bytes: Buffer.byteLength(implementation, "utf8") };
      assert.ok(delivery.content.includes("## Current tested artifact\n\n" + JSON.stringify(tested, null, 2)));
      assert.ok(delivery.content.includes("### Exact current tested content\n\n" + implementation));
    }
    deliveries.push({ ...owner, bytes: delivery.bytes, sha256: delivery.sha256 });
  }
  rejected = await core.delivery.prepare({ version, ownerChunkId: nodes.get(responsibility).chunk_id });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "SPEC_INVALID");
}
console.log("DISTRIBUTION_DOC=" + JSON.stringify({ session, policy, graph, status, discussion: finalDiscussion.discussion, deliveries, rejected }));
`);
      const runInstalled = (stage: string, cwd: string, args: string[]) => execute(stage, cwd, fixture.env, process.execPath, args, deadline);
      const readDocumentedProject = async (cwd: string, schema: "ait-specgraph/1" | "ait-specgraph/2") => {
        const documentResult = await runInstalled("Installed documentation and Node consumer (" + schema + ")", cwd, [documentScript, schema]);
        expect(documentResult.exit, documentResult.diagnostic).toBe(0);
        const recordLine = documentResult.stdout.split(/\r?\n/).filter((line) => line.startsWith("DISTRIBUTION_DOC="));
        expect(recordLine).toHaveLength(1);
        const consumed = JSON.parse(recordLine[0]!.slice("DISTRIBUTION_DOC=".length));
        expect(consumed.session).toMatchObject({ ok: true, data: { active_version: null, phase: null, baseline_empty: true } });
        expect(consumed.policy.capabilities).toEqual(capabilitiesData.data.capabilities);
        const toolPolicy = await runInstalled("Installed CLI capabilities (" + schema + ")", cwd, [bin, "version", "status", "--capabilities"]);
        expect(toolPolicy.exit, toolPolicy.diagnostic).toBe(0);
        expect(JSON.parse(toolPolicy.stdout).data.capabilities).toEqual(capabilitiesData.data.capabilities);
        const versionStatus = await runInstalled("Installed CLI selected version format (" + schema + ")", cwd, [bin, "version", "status", version]);
        expect(versionStatus.exit, versionStatus.diagnostic).toBe(0);
        expect(JSON.parse(versionStatus.stdout)).toEqual({ ok: true, data: consumed.status });
        expect(consumed.status.graph_schema).toBe(schema);
        const graphExport = await runInstalled("Installed CLI selected version graph (" + schema + ")", cwd,
          [bin, "specgraph", "export", "--version", version, "--include-pending-origins"]);
        expect(graphExport.exit, graphExport.diagnostic).toBe(0);
        const exported = JSON.parse(graphExport.stdout);
        expect(exported).toEqual({ ok: true, data: consumed.graph });
        return { consumed, cliGraph: exported.data };
      };
      const { consumed } = await readDocumentedProject(consumer, "ait-specgraph/1");
      const requestPath = path.join(fixture.base, "distribution-analysis.json");
      fs.writeFileSync(requestPath, JSON.stringify({ protocol: "spec-evolution/1", kind: "analyze", contentMode: "references" }), "utf8");
      const discussion = await execute("Installed CLI referenced discussion", consumer, fixture.env, process.execPath,
        [bin, "fsd", "create", fsd, "--evolution-file", requestPath], deadline);
      expect(discussion.exit, discussion.diagnostic).toBe(0);
      expect(JSON.parse(discussion.stdout)).toEqual({ ok: true, data: consumed.discussion });

      const { consumed: direct, cliGraph } = await readDocumentedProject(directProject, "ait-specgraph/2");
      expect(direct.deliveries.map((item: { kind: string }) => item.kind)).toEqual(["fsd-test", "tdd-test"]);
      for (const owner of direct.deliveries as { id: string; ownerFile: string; kind: string; target: string; bytes: number; sha256: string; basis: string[]; excluded: string[] }[]) {
        const matches = (cliGraph.specs as { chunk_id: string; metadata: { artifact_binding?: { target: string } } }[])
          .filter(({ metadata }) => metadata.artifact_binding?.target === owner.target);
        expect(matches).toHaveLength(1);
        expect(matches[0]!.chunk_id).toBe(owner.id);
        const prepared = await runInstalled("Installed CLI prepare " + owner.kind, directProject,
          [bin, "codegen", "prepare", matches[0]!.chunk_id, "--version", version, "--content-mode", "references"]);
        expect(prepared.exit, prepared.diagnostic).toBe(0);
        const pointer = JSON.parse(prepared.stdout);
        expect(pointer).toMatchObject({ ok: true, data: { version, owner_chunk_id: owner.id,
          owner_file: owner.ownerFile, owner_kind: owner.kind, target_file: owner.target } });
        expect(pointer.data).not.toHaveProperty("tdd_root");
        const bundle = fs.readFileSync(pointer.data.bundle_path);
        expect(bundle.byteLength).toBe(pointer.data.bytes);
        expect(hash(bundle)).toBe(pointer.data.sha256);
        const referenced = JSON.parse(bundle.toString("utf8")) as {
          mode: string; texts: string[]; content_refs: { text_index: number; start_byte: number; end_byte: number }[];
        };
        expect(referenced.mode).toBe("generation-content-references");
        const bytes = referenced.texts.map((value) => Buffer.from(value, "utf8"));
        const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        const inline = Buffer.concat(referenced.content_refs.map(({ text_index, start_byte, end_byte }) => {
          expect([text_index, start_byte, end_byte].every(Number.isSafeInteger)).toBe(true);
          const value = bytes[text_index];
          expect(value).toBeDefined();
          expect(start_byte).toBeGreaterThanOrEqual(0);
          expect(end_byte).toBeGreaterThanOrEqual(start_byte);
          expect(end_byte).toBeLessThanOrEqual(value!.byteLength);
          const segment = value!.subarray(start_byte, end_byte);
          utf8.decode(segment);
          return segment;
        }));
        expect(inline.byteLength).toBe(owner.bytes);
        expect(hash(inline)).toBe(owner.sha256);
        const content = utf8.decode(inline);
        for (const basis of owner.basis) expect(content).toContain(basis);
        for (const excluded of owner.excluded) expect(content).not.toContain(excluded);
      }
      const rejected = await runInstalled("Installed CLI rejects a responsibility as a file owner", directProject,
        [bin, "codegen", "prepare", fsd + ":workflow", "--version", version]);
      expect(rejected.exit, rejected.diagnostic).toBe(1);
      expect(JSON.parse(rejected.stdout)).toEqual(direct.rejected);
      console.info(JSON.stringify({ distribution: {
        name: installedManifest.name, version: installedManifest.version,
        tarball: { file: record.filename, sha256: hash(fs.readFileSync(tarball)) },
        node: { executable: process.execPath, version: process.version },
        entrypoints: [installedEntry, bin, wrapper].map((file) => ({ file, sha256: hash(fs.readFileSync(file)) })),
      } }));
    } finally { expect(sourceFacts()).toEqual(original); }
  }, distributionTestTimeout);
});

interface PackageManifest {
  name: string;
  version: string;
  main?: string;
  types?: string;
  bin?: Record<string, string>;
}

interface PackageLock {
  packages: Record<string, { name?: string; version?: string; bin?: Record<string, string> }>;
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(path.resolve(ROOT, file), "utf8")) as T;
}

const manifest = readJson<PackageManifest>("package.json");

describe("module_delivery_dependency_lock_tests", () => {
  it("binds the actual package and lock to one ESM, Node and published-entry contract", async () => {
    const deadline = performance.now() + 25_000;
    const locked = readJson<PackageLock>("package-lock.json").packages[""];
    if (!locked?.name || !locked.version || !locked.bin?.ait) throw new Error("The lock root has no package or CLI binding");

    const release = availableRoundPackage()?.record;
    const packageRoot = fs.realpathSync(release?.packageRoot ?? ROOT);
    const published = readJson<PackageManifest>(path.join(packageRoot, "package.json"));
    if (!published.main || !published.types || !published.bin?.ait) throw new Error("The package is missing a published entry");
    const nodeEntry = fs.realpathSync(path.join(packageRoot, published.main));
    const typesEntry = fs.realpathSync(path.join(packageRoot, published.types));
    const lockedCli = fs.realpathSync(path.join(packageRoot, locked.bin.ait));
    expect(lockedCli).toBe(fs.realpathSync(path.join(packageRoot, published.bin.ait)));
    const packed = release === undefined ? undefined : new Set(release.pack.files.map((file) => file.path));
    for (const entry of [nodeEntry, typesEntry, lockedCli]) {
      expect(fs.statSync(entry).isFile(), entry).toBe(true);
      const relative = path.relative(packageRoot, entry);
      expect(relative.split(path.sep)[0], entry).not.toBe("..");
      expect(path.isAbsolute(relative), entry).toBe(false);
      if (packed !== undefined) expect(packed.has(relative.split(path.sep).join("/")), entry).toBe(true);
    }

    const fixture = sandbox();
    const modules = path.join(fixture.base, "node_modules");
    fs.mkdirSync(modules);
    fs.symlinkSync(packageRoot, path.join(modules, published.name), process.platform === "win32" ? "junction" : "dir");
    const declaration = ts.resolveModuleName(locked.name, path.join(fixture.base, "consumer.mts"),
      { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext },
      ts.sys, undefined, undefined, ts.ModuleKind.ESNext).resolvedModule;
    expect(declaration?.packageId).toMatchObject({ name: locked.name, version: locked.version });
    expect(declaration && fs.realpathSync(declaration.resolvedFileName)).toBe(typesEntry);

    const node = await execute("Published ESM package root", fixture.base, fixture.env, process.execPath,
      ["--input-type=module", "-e", `
import fs from "node:fs";
import { fileURLToPath } from "node:url";
const name = process.argv[1];
const api = await import(name);
const entry = fs.realpathSync(fileURLToPath(import.meta.resolve(name)));
const version = await api.createCoreApi().project.documentVersion();
console.log(JSON.stringify({ entry, exports: Object.keys(api).sort(), version }));
`, locked.name], deadline);
    expect(node.exit, node.diagnostic).toBe(0);
    const cli = await execute("Published CLI from the lock root", fixture.base, fixture.env, process.execPath,
      [lockedCli, "--version"], deadline);
    expect(cli.exit, cli.diagnostic).toBe(0);
    const version = { ok: true, data: { version: "unversioned" } };
    expect(JSON.parse(cli.stdout), cli.diagnostic).toEqual(version);
    expect(JSON.parse(node.stdout), node.diagnostic).toEqual({ entry: nodeEntry, exports: expectedRuntime, version });
  }, 30_000);
});

interface RoundPackage {
  roundId: string;
  version: string;
  buildFingerprint: string;
  tarball: string;
  packageRoot: string;
  pack: { filename: string; version: string; integrity: string; files: { path: string }[] };
}

function builtArtifacts(directory: string, relative = ""): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const name = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) return builtArtifacts(path.join(directory, entry.name), name);
    if (!entry.isFile() || !name.endsWith(".ts") || name.endsWith(".d.ts")) return [];
    return [".js", ".d.ts"].map((extension) => "dist/src/" + name.slice(0, -3) + extension);
  });
}

function availableRoundPackage(): { directory: string; record: RoundPackage } | undefined {
  const requestedRound = process.env.AIT_ACCEPTANCE_ROUND_ID;
  const requestedDirectory = process.env.AIT_ACCEPTANCE_PACKAGE_DIR;
  const explicit = requestedRound !== undefined || requestedDirectory !== undefined;
  if (explicit && (!requestedRound || !requestedDirectory || !path.isAbsolute(requestedDirectory))) {
    throw new Error("The acceptance package requires a round ID and an absolute package directory");
  }
  const directory = requestedDirectory ?? path.join(ROOT, "dist", ".ait-acceptance-package");
  const ready = path.join(directory, "package.json");
  if (!explicit && !fs.existsSync(ready)) return undefined;

  const record = readJson<RoundPackage>(ready);
  expect(record.roundId).toBeTypeOf("string");
  expect(record.roundId).not.toBe("");
  if (requestedRound !== undefined) expect(record.roundId).toBe(requestedRound);
  return { directory, record };
}

function roundPackage(): RoundPackage | undefined {
  const release = availableRoundPackage();
  if (release === undefined) return undefined;
  const { directory, record } = release;
  expect(record.version).toBe(manifest.version);
  expect(record.pack.version).toBe(record.version);
  expect(record.pack.filename).toBe(manifest.name + "-" + manifest.version + ".tgz");
  for (const file of [record.tarball, record.packageRoot]) {
    expect(path.isAbsolute(file), file).toBe(true);
    const relative = path.relative(directory, file);
    expect(relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative), file).toBe(true);
  }
  expect(path.basename(record.tarball)).toBe(record.pack.filename);
  expect(fs.lstatSync(record.tarball).isFile()).toBe(true);
  expect(fs.lstatSync(record.packageRoot).isDirectory()).toBe(true);
  const tarball = fs.readFileSync(record.tarball);
  expect(record.pack.integrity).toBe("sha512-" + createHash("sha512").update(tarball).digest("base64"));

  const packaged = new Set(record.pack.files.map((file) => file.path));
  const installedFingerprint = createHash("sha256"), buildFingerprint = createHash("sha256");
  for (const artifact of builtArtifacts(path.join(ROOT, "src")).sort()) {
    expect(packaged.has(artifact), artifact).toBe(true);
    for (const [root, digest] of [[record.packageRoot, installedFingerprint], [ROOT, buildFingerprint]] as const) {
      const bytes = fs.readFileSync(path.join(root, artifact));
      digest.update(JSON.stringify([artifact, bytes.length])).update(bytes);
    }
  }
  expect(installedFingerprint.digest("hex")).toBe(record.buildFingerprint);
  expect(buildFingerprint.digest("hex")).toBe(record.buildFingerprint);
  for (const artifact of ["package.json", "README.md", "docs/node-api.md", "docs/cli.md"]) {
    expect(packaged.has(artifact), artifact).toBe(true);
    const file = path.join(record.packageRoot, artifact);
    expect(hash(fs.readFileSync(file)), artifact).toBe(hash(fs.readFileSync(path.join(ROOT, artifact))));
    expect(fs.statSync(file).mode & 0o222, file).toBe(0);
  }
  for (const file of [record.tarball, path.join(record.packageRoot, "dist/src/index.js"), path.join(record.packageRoot, "dist/src/bin.js")]) {
    expect(fs.statSync(file).mode & 0o222, file).toBe(0);
  }
  return record;
}

function registerDocumentationSuites(): void {
let installed = ROOT;
let BIN = path.join(ROOT, "dist/src/bin.js");
let createCoreApi = createSourceCoreApi;

async function prepareDocumentationPackage(): Promise<void> {
  const release = roundPackage();
  if (release === undefined) {
    console.info(JSON.stringify({ documentationPackage: { version: manifest.version, packageRoot: ROOT, mode: "standalone-build" } }));
    return;
  }
  installed = fs.realpathSync(release.packageRoot);
  const entry = fs.realpathSync(path.join(installed, manifest.main!));
  BIN = fs.realpathSync(path.join(installed, manifest.bin!.ait!));
  const api = await import(/* @vite-ignore */ pathToFileURL(entry).href) as Pick<typeof import("../src/index.js"), "createCoreApi" | "dispatch">;
  expect(Object.keys(api).sort()).toEqual(expectedRuntime);
  createCoreApi = api.createCoreApi;
  console.info(JSON.stringify({ documentationPackage: { roundId: release.roundId, version: release.version,
    buildFingerprint: release.buildFingerprint, packageRoot: installed, nodeEntry: entry, cliEntry: BIN,
    tarball: release.tarball, integrity: release.pack.integrity, node: process.version } }));
}

const DOCS = ["docs/node-api.md", "docs/cli.md"] as const;

const temporary = new Set<string>();

let documentationTestTimedOut = false;

function assertDocumentationFixtureActive(): void {
  if (documentationTestTimedOut) throw new Error("Prior documentation timeout retained its original child and environment; later actions cannot replace them");
}

const initialCwd = process.cwd();

const isolatedEnvironmentKeys = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_COUNT", "GIT_TERMINAL_PROMPT", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];

const initialEnvironment = new Map(isolatedEnvironmentKeys.map((key) => [key, process.env[key]]));

const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

const source = (file: string): string => fs.readFileSync(path.join(ROOT, file), "utf8");

function document(file: typeof DOCS[number]): string {
  const bytes = fs.readFileSync(path.join(installed, file));
  expect(bytes.length, `${file} must contain the reference document`).toBeGreaterThan(0);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n/g, "\n");
}

interface Fence { language: string; text: string }

function fences(markdown: string): Fence[] {
  const result: Fence[] = [];
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const opening = /^(`{3,}|~{3,})([\w-]*)\s*$/.exec(lines[i]!);
    if (!opening) continue;
    const marker = opening[1]!;
    const body: string[] = [];
    i += 1;
    while (i < lines.length && !new RegExp(`^${marker[0]}{${marker.length},}\\s*$`).test(lines[i]!)) {
      body.push(lines[i++]!);
    }
    expect(i, "Unclosed Markdown code fence").toBeLessThan(lines.length);
    result.push({ language: opening[2]!, text: body.join("\n") });
  }
  return result;
}

function nodeExamples(): string[] {
  return fences(document(DOCS[0]))
    .filter((fence) => fence.language === "ts" && (/from ["']ait-core["']/.test(fence.text) || /^export async function /m.test(fence.text)))
    .map((fence) => fence.text);
}

function referenceTypes(file: typeof DOCS[number]): string {
  const name = file === DOCS[0] ? "CoreApi" : "EvolutionContext";
  const declarations = fences(document(file)).filter((fence) => {
    if (fence.language !== "ts") return false;
    const tree = ts.createSourceFile(file, fence.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    return tree.statements.some((node) => (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name.text === name);
  });
  expect(declarations, `${file} supplies one complete local type reference`).toHaveLength(1);
  expect(declarations[0]!.text, `${file} types must close without private modules`).not.toMatch(/^\s*(?:import\b|export\s+(?:type\s+)?\{[^}]*\}\s+from\b)/mu);
  return declarations[0]!.text;
}

function exampleContaining(fragment: string): string {
  const examples = nodeExamples().filter((example) => example.includes(fragment));
  expect(examples, `One executable Node example must contain ${fragment}`).toHaveLength(1);
  return examples[0]!;
}

function withDocumentedImports(...fragments: string[]): string {
  const bindings = new Map<string, string>();
  return fragments.map((fragment) => fragment.replace(/^import (type )?\{ ([^}]+) \} from (["'])(ait-core|node:[\w/]+)\3;$/gm,
    (_line, typeOnly: string | undefined, imports: string, quote: string, module: string) => {
      const unique = imports.split(", ").filter((binding) => {
        const kind = `${module}:${typeOnly ?? "value"}`;
        const previous = bindings.get(binding);
        if (previous === kind || previous === `${module}:value`) return false;
        expect(previous, `Duplicate local binding in a documented example: ${binding}`).toBeUndefined();
        bindings.set(binding, kind);
        return true;
      });
      return unique.length === 0 ? "" : `import ${typeOnly ?? ""}{ ${unique.join(", ")} } from ${quote}${module}${quote};`;
    })).join("\n");
}

function unwrap<T extends object>(result: ApiResult<T>): T {
  noAdvice(result);
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
  return result.data;
}

function noAdvice(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    expect(["next_action", "next_call", "required_next_call", "NextAction"]).not.toContain(key);
    noAdvice(child);
  }
}

function client(cwd: string): CoreApi {
  assertDocumentationFixtureActive();
  const previous = process.cwd();
  process.chdir(cwd);
  try { return createCoreApi(); } finally { process.chdir(previous); }
}

function documentationConsumer(): string {
  assertDocumentationFixtureActive();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ait-documentation-含空格-")), cwd = path.join(base, "project");
  temporary.add(path.resolve(base));
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(cwd, "node_modules"));
  const packageLink = path.join(cwd, "node_modules/ait-core");
  fs.symlinkSync(installed, packageLink, process.platform === "win32" ? "junction" : "dir");
  expect(fs.realpathSync(packageLink)).toBe(fs.realpathSync(installed));
  return cwd;
}

function fixtureDirectory(): string {
  const cwd = documentationConsumer();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ait-dh-"));
  temporary.add(path.resolve(home));
  fs.writeFileSync(path.join(home, "gitconfig"), "[user]\n\tname = Documentation Test\n\temail = docs@example.invalid\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n", "utf8");
  for (const key of isolatedEnvironmentKeys) delete process.env[key];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Documentation Test", GIT_AUTHOR_EMAIL: "docs@example.invalid", GIT_COMMITTER_NAME: "Documentation Test", GIT_COMMITTER_EMAIL: "docs@example.invalid" });
  fs.mkdirSync(path.join(cwd, "scratch"));
  fs.writeFileSync(path.join(cwd, ".gitignore"), "project-docs/\nnode_modules/\nscratch/\n");
  execFileSync("git", ["init", "--initial-branch=main", "--template="], { cwd, windowsHide: true, stdio: "pipe" });
  execFileSync("git", ["add", "--", ".gitignore"], { cwd, windowsHide: true, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgSign=false", "commit", "-m", "isolated documentation infrastructure"], { cwd, windowsHide: true, stdio: "pipe" });
  expect(path.resolve(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", windowsHide: true }).trim()).toLowerCase()).toBe(cwd.toLowerCase());
  return cwd;
}

function registerDocumentationFixtureHooks(): void {
  beforeAll(prepareDocumentationPackage);
  beforeEach(() => { assertDocumentationFixtureActive(); });
  afterEach((context) => {
    const timedOut = context.task.result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
    if (timedOut || context.task.result?.state === "fail") {
      const diagnostic = fs.mkdtempSync(path.join(os.tmpdir(), "ait-documentation-retained-"));
      fs.writeFileSync(path.join(diagnostic, "retained-test-result.json"), JSON.stringify({
        test: context.task.name, timedOut, roots: [...temporary], retained: true,
        errors: context.task.result?.errors?.map((error) => error.message) ?? [],
      }, null, 2) + "\n");
      console.error(JSON.stringify({ documentationTest: context.task.name, timedOut, diagnostic, retainedRoots: [...temporary] }));
      if (timedOut) documentationTestTimedOut = true;
    }
    // Keep the original HOME/cwd until the isolated test process ends; a timeout
    // is not the child-process close event or a settled original callback.
    if (documentationTestTimedOut) return;
    process.chdir(initialCwd);
    for (const [key, value] of initialEnvironment) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    for (const cwd of temporary) {
      const relative = path.relative(path.resolve(os.tmpdir()), cwd);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)
        || path.dirname(relative) !== "." || !/^(?:ait-documentation-|ait-dh-)/.test(path.basename(cwd))) {
        throw new Error(`Refusing unsafe fixture cleanup: ${cwd}`);
      }
      if (context.task.result?.state === "fail") console.error(JSON.stringify({ documentationFixture: cwd, retained: true }));
      else fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    temporary.clear();
  });
}

interface ProcessResult { status: number | null; stdout: string; stderr: string }

function run(cwd: string, argv: string[], timeoutMs = 90_000): Promise<ProcessResult> {
  assertDocumentationFixtureActive();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, {
      cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env, TMP: path.join(cwd, "scratch"), TEMP: path.join(cwd, "scratch"), TMPDIR: path.join(cwd, "scratch"),
        GIT_AUTHOR_NAME: "Documentation Test", GIT_AUTHOR_EMAIL: "docs@example.invalid",
        GIT_COMMITTER_NAME: "Documentation Test", GIT_COMMITTER_EMAIL: "docs@example.invalid",
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    let timedOut = false; let failure: Error | undefined;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    const onError = (error: Error): void => { failure = error; };
    child.once("error", onError);
    child.once("close", (status) => {
      clearTimeout(timer); child.removeListener("error", onError);
      if (timedOut) reject(new Error(`Document example timed out after ${timeoutMs}ms: ${stderr}`));
      else if (failure !== undefined) reject(failure); else resolve({ status, stdout, stderr });
    });
  });
}

async function executeExample(cwd: string, example: string, assertionSource: string, timeoutMs = 90_000): Promise<unknown> {
  assertDocumentationFixtureActive();
  const compiled = ts.transpileModule(example, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const filename = path.join(cwd, "scratch", "documentation-example.mjs");
  fs.writeFileSync(filename, `${compiled}\n${assertionSource}`);
  const result = await run(cwd, [filename], timeoutMs);
  expect(result.status, result.stderr + result.stdout).toBe(0);
  const records = result.stdout.split(/\r?\n/).filter((line) => line.startsWith("DOC_RESULT="));
  expect(records, result.stdout).toHaveLength(1);
  const value: unknown = JSON.parse(records[0]!.slice("DOC_RESULT=".length));
  noAdvice(value);
  return value;
}

function progress(result: ProcessResult): void {
  for (const line of result.stderr.trim().split(/\r?\n/).filter(Boolean)) {
    const event = JSON.parse(line) as Record<string, unknown>;
    expect(Object.keys(event).sort()).toEqual(["operation", "operationId", "stage", "status"]);
    expect(event.operationId).toBeTypeOf("string");
    expect(["read", "validate", "assemble", "write_bundle", "register_delivery", "acceptance", "git", "persist"]).toContain(event.stage);
    expect(["started", "completed", "failed"]).toContain(event.status);
  }
}

function parseEnvelope(result: ProcessResult): Record<string, unknown> {
  expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
  const value = JSON.parse(result.stdout) as Record<string, unknown>;
  noAdvice(value);
  progress(result);
  return value;
}

function seedHistoricalGraph(cwd: string): void {
  // Omitting graphSchema selects the original /1 envelope without changing the initialized index.
  const encoded = encodeIndexedGraph({
    nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
  });
  if (!encoded.ok) throw new Error(`${encoded.code}: ${encoded.error}`);
  fs.writeFileSync(path.join(cwd, "project-docs", ".meta", "specgraph.yaml"), encoded.data);
}

async function initialized(historical = false): Promise<{ cwd: string; core: CoreApi }> {
  const cwd = fixtureDirectory();
  const core = client(cwd);
  unwrap(await core.project.init({ name: "demo" }));
  const wrapper = path.join(cwd, "project-docs/.ait", process.platform === "win32" ? "ait-cli.cmd" : "ait-cli");
  expect(fs.readFileSync(wrapper, "utf8")).toContain(BIN);
  if (historical) seedHistoricalGraph(cwd);
  return { cwd, core };
}

function metadataBytes(cwd: string): Record<string, string> {
  const root = path.join(cwd, "project-docs");
  const result: Record<string, string> = {};
  const visit = (folder: string): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === ".ait" || entry.name === "snapshots") continue;
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) result[path.relative(root, file)] = hash(fs.readFileSync(file));
    }
  };
  visit(root);
  return result;
}

function copyHistoricalProject(from: string, folder: string): string {
  const cwd = path.join(path.dirname(from), folder);
  fs.mkdirSync(path.join(cwd, "scratch"), { recursive: true });
  fs.cpSync(path.join(from, "project-docs"), path.join(cwd, "project-docs"), {
    recursive: true, filter: (file) => path.basename(file) !== ".git",
  });
  return cwd;
}

function replaceHistoricalPayload(cwd: string, relativeIndex: string, id: string, payload: object, roundSourceId?: string): void {
  const indexFile = path.join(cwd, relativeIndex);
  const recordFile = path.join(path.dirname(indexFile), "records", hash(id) + ".json");
  const envelope = JSON.parse(fs.readFileSync(recordFile, "utf8")) as {
    record: { id: string; payloadBase64: string; payloadHash: string; manifest: Manifest };
  };
  const index = JSON.parse(fs.readFileSync(indexFile, "utf8")) as { records: { id: string; sha256: string; round?: object }[] };
  const entries = index.records.filter((entry) => entry.id === id);
  expect(envelope.record.id).toBe(id);
  expect(entries).toHaveLength(1);
  const payloadBytes = Buffer.from(JSON.stringify(payload) + "\n");
  envelope.record.payloadBase64 = payloadBytes.toString("base64");
  envelope.record.payloadHash = hash(payloadBytes);
  if (roundSourceId !== undefined) {
    const manifest = envelope.record.manifest;
    const sources = manifest.sources.filter((entry) => entry.kind !== "command" || entry.id !== roundSourceId);
    expect(sources).toHaveLength(manifest.sources.length - 1);
    const binding = bindSources({ policyVersion: manifest.policyVersion, sources });
    if (!binding.ok) throw new Error(binding.code + ": " + binding.error);
    manifest.fingerprint = binding.data.fingerprint;
    manifest.sources = sources;
    delete entries[0]!.round;
  }
  // Keep the canonical key order of the stored envelope and index when rebinding their bytes.
  const envelopeBytes = Buffer.from(JSON.stringify(envelope) + "\n");
  entries[0]!.sha256 = hash(envelopeBytes);
  fs.writeFileSync(recordFile, envelopeBytes);
  fs.writeFileSync(indexFile, JSON.stringify(index) + "\n");
}

function repositoryBytes(cwd: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, directory] of [["host", cwd], ["docs", path.join(cwd, "project-docs")]] as const) {
    if (!fs.existsSync(path.join(directory, ".git"))) continue;
    result[name + ":HEAD"] = execFileSync("git", ["--no-optional-locks", "rev-parse", "HEAD"], { cwd: directory, encoding: "utf8", windowsHide: true }).trim();
    const index = path.join(directory, ".git", "index");
    result[name + ":index"] = fs.existsSync(index) ? hash(fs.readFileSync(index)) : "absent";
    result[name + ":status"] = execFileSync("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: directory, encoding: "utf8", windowsHide: true });
  }
  return result;
}

function ast(file: string): ts.SourceFile {
  return ts.createSourceFile(file, source(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function propertyName(node: ts.PropertyName): string {
  if (ts.isIdentifier(node) || ts.isStringLiteral(node)) return node.text;
  throw new Error(`Unsupported public property name: ${node.getText()}`);
}

const HOST_SOURCE = String.raw`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {randomUUID,createHash} from 'node:crypto';
const prd='[PRD]-product',root='[FSD]-product',leaf='[FSD]-product-engine';
const rootTest='[TDD]-product_root_tests',leafTest='[TDD]-product_leaf_tests',greet='[TDD]-product_greeting',obsolete='[TDD]-product_obsolete';
const fileOf=id=>(id.startsWith('[PRD]')?'prd/':id.startsWith('[FSD]')?'fsd/':'tdd/')+id+'.md';
const targets={[rootTest]:'tests/root_module.test.mjs',[leafTest]:'tests/leaf_module.test.mjs',[greet]:'src/greeting.mjs',[obsolete]:'src/obsolete.mjs'};
function graph(){return {nodes:{set:[],remove:[]},add:[],remove:[],artifacts:{set:[],remove:[]},tests:{set:[],remove:[]},interfaces:{set:[],remove:[]},uses:{set:[],remove:[]}};}
function node(id,file,layer,parent,role){return {id,file,layer,containing_chunk:parent,role};}
function spec(id,title,text,fsd=false){return '<!-- @id:'+id+' -->\n## '+title+'\n'+text+'\n'+(fsd?'### 对外接口\n':'');}
function testCriteria(id){
  const owner=id.replace(/:TEST$/,''),isRoot=owner===root||owner===rootTest,isLeaf=owner===leaf||owner===leafTest;
  if(owner===greet)return '1. WHEN greet("Ada") is called THEN assert the exact current greeting, its string result, and the final exclamation suffix.\n2. WHEN a number, "closed", or "unavailable" is supplied THEN assert USAGE_ERROR, PHASE_NOT_OPEN, or SOURCE_UNAVAILABLE respectively; no success value is substituted.\n3. Run unit_greeting from the independent leaf test artifact against this one implementation file.';
  if(owner===obsolete)return '1. WHEN oldGreeting("Ada") is called in the initial product THEN assert "old Ada" and the unique oldGreeting export.\n2. WHEN invalid type, closed state, or unavailable source is supplied THEN assert the exact USAGE_ERROR, PHASE_NOT_OPEN, or SOURCE_UNAVAILABLE code.\n3. An unrelated requirements change preserves the original artifact and its unique implementation contract.';
  if(isRoot||isLeaf){
    const expectedGreeting=owner===rootTest||owner===leafTest
      ? ' with the exact greeting from the current covered design'
      : '';
    return '1. Execute '+(isRoot?'quality_root':'quality_leaf')+' in its own filtered Node test process; assert the shared assertion helpers accept matching exports/error codes and reject a missing/extra export, a missing throw, or a wrong code.\n2. Execute '+(isRoot?'module_root and module_root_independent':'module_leaf and unit_greeting')+' as separate required runs against the real greeting implementation; assert exact success'+expectedGreeting+' and all three rejection boundaries.\n3. Execute the real oldGreeting compatibility checks; leaf unit_obsolete independently exercises its own one-file contract.\n4. A child module passing does not substitute for this module process; the root independent case repeats the public contract and verifies calls leave the real source bytes unchanged.';
  }
  throw Error('Unknown TEST contract '+id);
}
function tdd(id,title,target,iteration=round,moduleGreeting){
  const fence=String.fromCharCode(96).repeat(3),owner=id.replace(/:TEST$/,'');
  let design;
  if(id.endsWith(':TEST'))design=testCriteria(id);
  else if(owner===greet)design='Export greet(name: string): string with exact '+(iteration===1?'Hello, ':'Welcome, ')+'name! output and USAGE_ERROR / PHASE_NOT_OPEN / SOURCE_UNAVAILABLE rejection.';
  else if(owner===obsolete)design='Export oldGreeting(name: string): string; successful Ada returns old Ada; reject invalid type, closed and unavailable with USAGE_ERROR / PHASE_NOT_OPEN / SOURCE_UNAVAILABLE.';
  else{
    assert.ok(moduleGreeting,'The test design needs the exact greeting from its selected FSD contract');
    design='Generate real named quality, module and contract test cases, using the shared export/error assertion helpers and exact per-run collection filters. '+
      'Exact test expectation for greet("Ada"): '+JSON.stringify(moduleGreeting)+'. No business success is stubbed.';
  }
  return spec(id,title,(id.endsWith(':TEST')?'':'The only output is '+target+'. ')+design+'\n'+fence+'yaml\ntarget_file: '+target+'\n'+fence);
}
function moduleGreetingContract(content){
  return /Ada 的返回为 ([^\r\n]+?)；/.exec(content)?.[1];
}
function selectedModuleGreeting(context,actual,owner){
  const [parent]=actual.edges.filter(edge=>edge.rel==='details'&&edge.dst===owner);
  const coverage=actual.tests.find(item=>item.test_chunk===(parent?.src??(owner===rootTest?root:leaf)+':TEST'));
  const subject=owner===rootTest?root+':engine':leaf+':greeting';
  if(coverage!==undefined)assert.ok(coverage.subjects.includes(subject)&&coverage.test_tdd_roots.includes(owner));
  else assert.ok(!actual.facts.has(owner),'Only a new test TDD may plan its first module coverage');
  const values=new Set(context.sources.filter(item=>item.file===actual.facts.get(subject)?.file&&item.view==='current'&&item.state==='active'&&
    (item.id===subject||item.covered_chunks.some(chunk=>chunk.id===subject))).map(item=>{
    if(item.projection!=='document')return item.id===subject?moduleGreetingContract(item.content):undefined;
    const marker='<!-- @id:'+subject+' -->\n', start=item.content.indexOf(marker);
    assert.ok(start>=0,'Full current source contains its covered greeting responsibility');
    const end=item.content.indexOf('\n<!-- @id:',start+marker.length);
    return moduleGreetingContract(item.content.slice(start,end<0?undefined:end));
  }).filter(value=>value!==undefined));
  assert.deepEqual([...values],[round===1?'Hello, Ada!':'Welcome, Ada!'],'The selected current FSD contract supplies the test expectation');
  return [...values][0];
}
function requirement(id,title){return spec(id,title,'**用户故事:** 作为调用者，我希望获得可验证的问候与持续改进，以便在迭代中保留需求身份。\n#### 验收标准\n1. WHEN 输入名称 Ada THEN 系统 SHALL 返回约定问候并保留可诊断拒绝边界。');}
function fsd(id,title,api=''){const text=id.endsWith(':TEST')?testCriteria(id):'This module owns its declared exports and exact success/rejection contract; tests run in independent module and unit processes.';return spec(id,title,text,true)+api+'\n';}
function greetingFsd(output){
  return fsd(leaf+':greeting','可复用问候','export function greet(name: string): string;\nname必填字符串，无默认；Ada 的返回为 '+output+'；非法输入USAGE_ERROR，状态关闭PHASE_NOT_OPEN，来源不可用SOURCE_UNAVAILABLE。');
}
function greetingBoundary(output){
  return fsd(root+':engine','问候边界','export function greet(name: string): string;\nname必填字符串，无默认；Ada 的返回为 '+output+'；非法输入USAGE_ERROR，关闭状态PHASE_NOT_OPEN，来源不可用SOURCE_UNAVAILABLE，失败后报告真实原因并停止本次调用。');
}
function moduleBinding(which,units,previous){const isRoot=which===root,owner=isRoot?rootTest:leafTest;return {test_chunk:which+':TEST',kind:'module',test_tdd_roots:previous?.test_tdd_roots??[owner],subjects:isRoot?[root+':engine']:[leaf+':greeting',leaf+':obsolete'],child_tests:isRoot?[leaf+':TEST']:[],unit_targets:units,runs:previous?.runs??(isRoot?[{id:'module_root',test_tdd_root:owner,scenario_chunk:owner+':TEST'},{id:'module_root_independent',test_tdd_root:owner,scenario_chunk:owner+':TEST'}]:[{id:'module_leaf',test_tdd_root:owner,scenario_chunk:owner+':TEST'}])};}
function unitBinding(owner,testRoot,run){return {test_chunk:owner+':TEST',kind:'unit',subjects:[owner],test_tdd_roots:[testRoot],child_tests:[],unit_targets:[],runs:[{id:run,test_tdd_root:testRoot,scenario_chunk:null}]};}
let round=1;
const calls=[],delivered=[];
const testStarts=path.resolve('scratch','test-starts.txt');
const moduleFailure=path.resolve('scratch','fail-leaf-module');
let standaloneEvidence, failedConfirmation, finalEvidence;
function startedRuns(){return fs.existsSync(testStarts)?fs.readFileSync(testStarts,'utf8').trim().split('\n').filter(Boolean):[];}
function checkStarts(previous,expected){
  const actual=startedRuns().slice(previous);
  assert.deepEqual([...actual].sort(),[...expected].sort(),'Actual TEST callbacks started');
  if(actual.includes('module_leaf')&&actual.includes('unit_greeting'))assert.ok(actual.indexOf('module_leaf')>actual.indexOf('unit_greeting'));
  for(const rootRun of ['module_root','module_root_independent'])if(actual.includes(rootRun))assert.ok(actual.indexOf(rootRun)>actual.indexOf('module_leaf'));
}
const nextId=()=>randomUUID().replaceAll('-','_');
function graphFacts(graph){
  assert.ok(Array.isArray(graph.specs)&&Array.isArray(graph.edges),'Read the actual public graph projection');
  const facts=new Map(),uris=new Map();for(const entry of graph.specs){assert.equal(entry.metadata.source,'spec-evolution/1');assert.ok(!facts.has(entry.chunk_id));assert.equal(typeof entry.metadata.role,'string');assert.ok(entry.metadata.containingChunk===null||typeof entry.metadata.containingChunk==='string');facts.set(entry.chunk_id,{id:entry.chunk_id,file:entry.file,layer:entry.type,containing_chunk:entry.metadata.containingChunk,role:entry.metadata.role});uris.set(entry.uri,entry.chunk_id);}
  const edges=graph.edges.map(edge=>{assert.ok(uris.has(edge.src)&&uris.has(edge.dst));return {src:uris.get(edge.src),dst:uris.get(edge.dst),rel:edge.rel};});
  const tests=graph.specs.filter(entry=>entry.metadata.test_coverage!==undefined).map(entry=>{const value=entry.metadata.test_coverage;const rootFor=file=>{const roots=[...facts.values()].filter(fact=>fact.file===file&&fact.role==='root');assert.equal(roots.length,1);return roots[0].id};return {test_chunk:value.test,kind:value.kind,test_tdd_roots:value.testTdds.map(rootFor),subjects:value.subjects,child_tests:value.childTests,unit_targets:value.unitTargets,runs:value.requiredRuns.map(run=>({id:run.id,test_tdd_root:rootFor(run.testTdd),scenario_chunk:run.scenario}))};});
  const artifacts=graph.specs.filter(entry=>entry.metadata.artifact_binding!==undefined).map(entry=>{const value=entry.metadata.artifact_binding;return {tdd_root:value.owner,target_file:value.target}});
  return {facts,edges,tests,artifacts};
}
function canonicalFact(value){if(Array.isArray(value))return '['+value.map(canonicalFact).join(',')+']';if(value!==null&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonicalFact(value[key])).join(',')+'}';return JSON.stringify(value);}
function canonicalCoverage(value){return canonicalFact({...value,test_tdd_roots:[...value.test_tdd_roots].sort(),subjects:[...value.subjects].sort(),child_tests:[...value.child_tests].sort(),unit_targets:[...value.unit_targets].sort(),runs:[...value.runs].sort((a,b)=>a.id.localeCompare(b.id))});}
function draft(context,actualGraph){
  const c=context.evolution,f=c.scope.file,delta=graph(),wanted=[],actual=graphFacts(actualGraph),wantedFacts=new Map();
  const put=(id,content,parent,role)=>{wanted.push({id,content});wantedFacts.set(id,node(id,f,c.scope.layer,parent,role));};
  const existingEdges=actual.edges;
  const addEdge=(src,dst,rel)=>{if(!existingEdges.some(edge=>edge.src===src&&edge.dst===dst&&edge.rel===rel))delta.add.push({src,dst,rel});};
  if(c.scope.layer==='prd'){
    put(prd,spec(prd,'完整产品规划','明确一份PRD、持续演进、模块和逐文件测试目标。'),null,'root');
    put(prd+':greeting',requirement(prd+':greeting',round===1?'可验证问候':'保留原身份的问候改进'),prd,'responsibility');
    put(prd+':obsolete',requirement(prd+':obsolete','既有问候的兼容性'),prd,'responsibility');
  }else if(c.scope.layer==='fsd'){
    const isRoot=f===fileOf(root),r=isRoot?root:leaf;
    put(r,fsd(r,isRoot?'根模块':'问候子模块'),null,'root');
    if(isRoot){put(root+':engine',greetingBoundary(round===1?'Hello, Ada!':'Welcome, Ada!'),root,'responsibility');
      addEdge(prd,root,'derives');addEdge(prd+':greeting',root+':engine','derives');addEdge(prd+':obsolete',root+':engine','derives');
    }else{put(leaf+':greeting',greetingFsd(round===1?'Hello, Ada!':'Welcome, Ada!'),leaf,'responsibility');
      put(leaf+':obsolete',fsd(leaf+':obsolete','兼容问候','export function oldGreeting(name: string): string;\nname必填字符串，无默认；返回旧问候；非法输入USAGE_ERROR，状态关闭PHASE_NOT_OPEN，来源不可用SOURCE_UNAVAILABLE。'),leaf,'responsibility');
      addEdge(root+':engine',leaf,'decomposes');}
    put(r+':TEST',fsd(r+':TEST','完整模块TEST'),r,'test');
  }else{
    const owner=c.scope.root_id;
    const greeting=owner===rootTest||owner===leafTest?selectedModuleGreeting(c,actual,owner):undefined;
    put(owner,tdd(owner,'唯一制品设计',targets[owner],round,greeting),null,'root');
    put(owner+':TEST',tdd(owner+':TEST','文件级单元TEST',targets[owner]),owner,'test');
    const parent=owner===rootTest?root+':TEST':owner===leafTest?leaf+':TEST':owner===greet?leaf+':greeting':leaf+':obsolete';
    addEdge(parent,owner,'details');
    if(!actual.facts.has(owner)){
      delta.artifacts.set.push({tdd_root:owner,target_file:targets[owner]});
      const module=owner===rootTest?root:leaf;
      const before=c.bindings.tests.find(test=>test.test_chunk===module+':TEST');
      if(owner===rootTest||owner===leafTest){
        delta.tests.set.push(unitBinding(owner,owner,owner===rootTest?'quality_root':'quality_leaf'));
        delta.tests.set.push(moduleBinding(module,before?.unit_targets??[],before));
      }else{
        delta.tests.set.push(unitBinding(owner,leafTest,owner===greet?'unit_greeting':'unit_obsolete'));
        const units=[...new Set([...(before?.unit_targets??[]),owner+':TEST'])];
        delta.tests.set.push(moduleBinding(leaf,units,before));
      }
    }else{
      assert.ok(actual.artifacts.some(binding=>binding.tdd_root===owner&&binding.target_file===targets[owner]),'Current TDD retains its actual one-file binding');
    }
  }
  const wantedMap=new Map(wanted.map(item=>[item.id,item]));
  const currentContent=id=>{const expected=c.required_decisions.find(item=>item.id===id).before_hash,candidates=new Set();for(const source of c.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===f)){const marker='<!-- @id:'+id+' -->\n',start=source.content.indexOf(marker);if(start<0)continue;const next=source.content.indexOf('\n<!-- @id:',start+marker.length),raw=source.content.slice(start,next<0?undefined:next+1);if(createHash('sha256').update(raw).digest('hex')===expected)candidates.add(raw);}assert.equal(candidates.size,1,'Expected full exact current chunk bytes for '+id);return [...candidates][0];};
  const decisions=[];
  // The current discussion selects the existing chunks eligible for modification.
  for(const item of c.required_decisions){
    const desired=wantedMap.get(item.id);
    if(desired!==undefined&&currentContent(item.id).trimEnd()!==desired.content.trimEnd()){
      decisions.push({id:item.id,action:'modify',reason:'Update the actual text and retain its accepted identity',
        ...(c.scope.layer==='prd'&&round===2?{}:{before_hash:item.before_hash}),content:desired.content});
    }
  }
  let after=null;
  for(const item of wanted){
    if(!actual.facts.has(item.id)){
      decisions.push({id:item.id,action:'add',reason:'确属缺少的新规划块',content:item.content,placement:{file:f,after_chunk:after}});
    }
    after=item.id;
  }
  for(const [id,fact]of wantedFacts){
    const previous=actual.facts.get(id);
    if(previous===undefined)delta.nodes.set.push(fact);
    else assert.deepEqual(previous,fact,'Existing node facts retain their original identity and placement');
  }
  delta.artifacts.set=delta.artifacts.set.filter(binding=>!actual.artifacts.some(previous=>canonicalFact(previous)===canonicalFact(binding)));
  delta.tests.set=delta.tests.set.filter(binding=>!actual.tests.some(previous=>canonicalCoverage(previous)===canonicalCoverage(binding)));
  for(const fact of delta.nodes.set)assert.ok(decisions.some(decision=>decision.id===fact.id&&(decision.action==='add'||decision.action==='modify')));
  if(c.scope.layer==='prd'&&round===2){
    assert.deepEqual(decisions.map(({id,action})=>({id,action})),[{id:prd+':greeting',action:'modify'}]);
  }
  if(c.scope.layer==='tdd'&&c.scope.root_id.endsWith('_tests')&&decisions.some(item=>item.action==='modify')){
    assert.deepEqual(decisions.map(({id,action})=>({id,action})),[{id:c.scope.root_id,action:'modify'}]);
    calls.push('refresh:'+c.scope.root_id);
  }
  if(decisions.length===0&&canonicalFact(delta)===canonicalFact(graph()))calls.push('empty:'+c.scope.file);
  return {decisions,graph:delta};
}
function artifactFor(delivery){
  if(delivery.target_file==='src/greeting.mjs')return 'export function greet(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name==="closed")throw Object.assign(Error("closed"),{code:"PHASE_NOT_OPEN"});if(name==="unavailable")throw Object.assign(Error("unavailable source"),{code:"SOURCE_UNAVAILABLE"});return '+JSON.stringify(round===1?'Hello, ':'Welcome, ')+'+name+"!";}\n';
  if(delivery.target_file==='src/obsolete.mjs')return 'export function oldGreeting(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name==="closed")throw Object.assign(Error("closed"),{code:"PHASE_NOT_OPEN"});if(name==="unavailable")throw Object.assign(Error("unavailable source"),{code:"SOURCE_UNAVAILABLE"});return "old "+name;}\n';
  const isRoot=delivery.target_file===targets[rootTest],quality=isRoot?'quality_root':'quality_leaf';
  assert.equal(delivery.tdd_root,isRoot?rootTest:leafTest);
  const design=delivery.content.split('\n\n## Current target artifact\n\n')[0];
  const expectations=new Set([...design.matchAll(/Exact test expectation for greet\("Ada"\): ("[^"\r\n]+")\./g)].map(match=>JSON.parse(match[1])));
  assert.deepEqual([...expectations],[round===1?'Hello, Ada!':'Welcome, Ada!']);
  const [expected]=expectations;
  const lines=['import test from "node:test";','import assert from "node:assert/strict";','import fs from "node:fs";','import {fileURLToPath} from "node:url";','import * as api from "../src/greeting.mjs";',
    'const greetingFile=fileURLToPath(new URL("../src/greeting.mjs",import.meta.url)),legacyFile=fileURLToPath(new URL("../src/obsolete.mjs",import.meta.url));',
    'function observed(name,body){test(name,()=>{fs.appendFileSync('+JSON.stringify(testStarts)+',name+"\\n");return body();});}',
    'function expectCode(call,code){assert.throws(call,{code});}',
    'function expectExports(value,names){assert.deepEqual(Object.keys(value).sort(),[...names].sort());}',
    'function greetingContract(){expectExports(api,["greet"]);assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.equal(typeof api.greet("Ada"),"string");assert.ok(api.greet("Ada").endsWith("!"));expectCode(()=>api.greet(42),"USAGE_ERROR");expectCode(()=>api.greet("closed"),"PHASE_NOT_OPEN");expectCode(()=>api.greet("unavailable"),"SOURCE_UNAVAILABLE");}',
    'async function legacyContract(){assert.equal(fs.existsSync(legacyFile),true);const old=await import("../src/obsolete.mjs");expectExports(old,["oldGreeting"]);assert.equal(old.oldGreeting("Ada"),"old Ada");expectCode(()=>old.oldGreeting(42),"USAGE_ERROR");expectCode(()=>old.oldGreeting("closed"),"PHASE_NOT_OPEN");expectCode(()=>old.oldGreeting("unavailable"),"SOURCE_UNAVAILABLE");}',
    'observed('+JSON.stringify(quality)+',()=>{expectExports({greet(){}},["greet"]);assert.throws(()=>expectExports({},["greet"]),{code:"ERR_ASSERTION"});assert.throws(()=>expectExports({greet(){},extra(){}},["greet"]),{code:"ERR_ASSERTION"});expectCode(()=>{throw Object.assign(Error("known"),{code:"USAGE_ERROR"});},"USAGE_ERROR");assert.throws(()=>expectCode(()=>{},"USAGE_ERROR"),{code:"ERR_ASSERTION"});assert.throws(()=>expectCode(()=>{throw Object.assign(Error("wrong"),{code:"OTHER"});},"USAGE_ERROR"),{code:"ERR_ASSERTION"});});',
    'observed('+JSON.stringify(isRoot?'module_root':'module_leaf')+',async()=>{greetingContract();await legacyContract();'+(isRoot?'':'assert.ok(!fs.existsSync('+JSON.stringify(moduleFailure)+'),"Leaf module fixture fails while its external trigger exists");')+'});'];
  if(isRoot)lines.push('observed("module_root_independent",async()=>{const before=fs.readFileSync(greetingFile);greetingContract();await legacyContract();assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.deepEqual(fs.readFileSync(greetingFile),before);});');
  else{lines.push('observed("unit_greeting",()=>greetingContract());','observed("unit_obsolete",async()=>legacyContract());');}
  return lines.join('\n')+'\n';
}
function runCommand(run){const owners={quality_root:rootTest,quality_leaf:leafTest,unit_greeting:leafTest,unit_obsolete:leafTest,module_root:rootTest,module_leaf:leafTest,module_root_independent:rootTest};assert.equal(run.test_tdd_root,owners[run.id],'Every required run selects its real test artifact');const target=targets[run.test_tdd_root];assert.ok(target);return '"'+process.execPath+'" --test --test-name-pattern="^'+run.id+'$" "'+target+'"';}
const designDiscussions=new Map();
let sawInitialNullReference=false;
function observeCliDiscussion(args,context){
  const analyze={protocol:'spec-evolution/1',kind:'analyze'};
  const inline=unwrap(cliEvolution(args,analyze));
  assert.equal(inline.mode,'discussion-context');
  assert.equal(inline.version,context.version);
  assert.equal(inline.parent,context.parent);
  assert.equal(inline.background,context.background);
  assert.deepEqual(inline.evolution,context.evolution);
  const referenced=unwrap(cliEvolution(args,{...analyze,contentMode:'references'}));
  verifyReferencedDiscussion(inline,referenced);
  return referenced;
}
function verifyReferencedDiscussion(inline,referenced){
  assert.equal(inline.mode,'discussion-context');
  assert.equal(referenced.mode,'discussion-context-references');
  const {mode,texts,background_refs,evolution,...identity}=referenced;
  const {mode:oldMode,background,evolution:oldEvolution,...oldIdentity}=inline;
  assert.deepEqual(identity,oldIdentity);
  const read=ref=>readTextRef(texts,ref);
  assert.match(background,/完整|问候/u);
  assert.equal(background_refs.map(read).join(''),background);
  const {sources,upstream_changes,...facts}=evolution;
  const {sources:oldSources,upstream_changes:oldChanges,...oldFacts}=oldEvolution;
  assert.deepEqual(sources.map(({content_ref,...source})=>({...source,content:read(content_ref)})),oldSources);
  assert.deepEqual(upstream_changes?.map(({before_ref,after_ref,...change})=>({...change,
    before:before_ref===null?null:read(before_ref),after:after_ref===null?null:read(after_ref),
  })),oldChanges);
  assert.deepEqual(facts,oldFacts);
}
async function verifyOpeningGraph(api,opened,baseline,selected){
  const old=graphFacts(baseline), current=graphFacts(selected);
  const ordered=facts=>[...facts].sort(([left],[right])=>left.localeCompare(right));
  const edges=facts=>facts.edges.map(canonicalFact).sort();
  assert.deepEqual(ordered(current.facts),ordered(old.facts));
  assert.deepEqual(edges(current),edges(old));
  assert.deepEqual(current.artifacts.map(canonicalFact).sort(),old.artifacts.map(canonicalFact).sort());
  const child={parentSplit:root+':engine',childRootId:leaf,file:fileOf(leaf)};
  assert.deepEqual(await inheritedModules(api,opened),{modules:[child],pendingOrigins:[],originEdges:[]});
  for(const field of ['pending_origins','origin_edges'])assert.ok(!Object.hasOwn(selected,field));
  const cliBaseline=unwrap(cliResult(0,['specgraph','export']));
  assert.deepEqual(cliBaseline,baseline);
  const selectedArgs=['specgraph','export','--version',opened.version];
  assert.deepEqual(unwrap(cliResult(0,selectedArgs)),selected);
  assert.deepEqual(unwrap(cliResult(0,[...selectedArgs,'--include-pending-origins'])),
    {...selected,pending_origins:[],origin_edges:[]});
}
async function currentDesign(layer){
  const api=createCoreApi(), {active_version:version}=unwrap(await api.session.get());
  const inspection=unwrap(await api.version.inspect({version}));
  assert.equal(inspection.version,version);
  const graph=graphFacts(unwrap(await api.graph.export({version})));
  const pendingFor=id=>{
    const file=graph.facts.get(id)?.file;
    assert.equal(file,fileOf(id));
    const matches=inspection.evolution.pending.filter(item=>item.layer===layer&&item.root_id===id);
    for(const item of matches){
      assert.equal(item.file,file);
      assert.ok(item.causes.length>0&&item.reason.length>0);
      for(const target of item.targets??[])assert.equal(graph.facts.get(target.id)?.file,file);
    }
    return matches;
  };
  return {...graph,pendingFor};
}
const host={
  async propose(context){
    assert.ok(context.context_token);assert.ok(context.evolution);
    const {root_id:id}=context.evolution.scope;
    if(round===1&&id===root&&!sawInitialNullReference&&typeof readTextRef==='function'){
      const referenced=unwrap(await createCoreApi().fsd.create({id,file:context.evolution.scope.file,
        ...(context.parent===null?{}:{parent:context.parent}),
        evolution:{protocol:'spec-evolution/1',kind:'analyze',contentMode:'references'}}));
      verifyReferencedDiscussion(context,referenced);
      assert.ok(referenced.evolution.upstream_changes.some(item=>item.before_ref===null&&item.after_ref!==null));
      sawInitialNullReference=true;
    }
    const {layer,file}=context.evolution.scope;
    if(round===2&&layer!=='prd'){
      const records=designDiscussions.get(id)??[];
      const args=layer==='fsd'&&context.parent!==null
        ? ['fsd','decompose',context.parent,id,'--file',file]
        : [layer,'create',id,'--file',file,...(context.parent===null?[]:['--parent',context.parent])];
      const cliReferenced=records.some(record=>record.source_revision===context.evolution.source_revision&&
        canonicalFact(record.pending)===canonicalFact(context.evolution.pending))?undefined:observeCliDiscussion(args,context);
      records.push(context.evolution);
      designDiscussions.set(id,records);
      if(id===root&&records.length===1){
        const api=createCoreApi();
        const {background,sources,changes,discussion}=await readFsdDiscussion(api,id,true);
        const inline=unwrap(await api.fsd.create({id,file,evolution:{protocol:'spec-evolution/1',kind:'analyze',contentMode:'inline'}}));
        assert.equal(background,inline.background);
        assert.deepEqual(sources,inline.evolution.sources);
        assert.deepEqual(changes,inline.evolution.upstream_changes);
        verifyReferencedDiscussion(inline,discussion);
        assert.deepEqual(cliReferenced,discussion);
        const chosen=context.evolution.pending.filter(item=>item.file===file).flatMap(item=>item.targets??[])
          .find(item=>item.id===root+':engine');
        assert.ok(chosen,'The confirmed PRD change selects the existing root responsibility');
        assert.equal(chosen.state,'ready');
        assert.deepEqual(chosen.blocked_by,[]);
        const changed=context.evolution.upstream_changes.find(item=>item.target_ids.includes(chosen.id));
        assert.ok(changed&&chosen.sources.some(item=>item.source_id===changed.source_id&&item.batch_id===changed.batch_id));
      }
    }
    const result=host.readGraph===undefined?await createCoreApi().graph.export({version:context.version,includePendingOrigins:true}):await host.readGraph(context.version);
    assert.equal(result.ok,true,JSON.stringify(result));
    return draft(context,result.data);
  },
  async modules(){
    if(round===1)return [{id:root,parent:prd},{id:leaf,parentSplit:root+':engine',childRootId:leaf}];
    const {edges,facts,pendingFor}=await currentDesign('fsd');
    const file=facts.get(root).file;
    assert.ok(pendingFor(root).some(item=>item.targets?.some(target=>target.state==='ready')));
    assert.deepEqual(edges.filter(edge=>edge.rel==='derives'&&edge.dst===root),[{src:prd,dst:root,rel:'derives'}]);
    const children=edges.filter(edge=>edge.rel==='decomposes'&&facts.get(edge.src).file===file);
    assert.deepEqual(children,[{src:root+':engine',dst:leaf,rel:'decomposes'}]);
    // The documented pending loop finds the inherited child after this parent is accepted.
    return [{id:root,file}];
  },
  async tdds(){
    if(round===1)return [{id:rootTest,parent:root+':TEST'},{id:leafTest,parent:leaf+':TEST'},
      {id:greet,parent:leaf+':greeting'},{id:obsolete,parent:leaf+':obsolete'}];
    const {edges,facts,artifacts,tests,pendingFor}=await currentDesign('tdd');
    assert.ok(pendingFor(greet).some(item=>item.targets?.some(target=>target.state==='ready')));
    const tasks=[greet,leafTest,rootTest,obsolete].map(id=>{
      const node=facts.get(id);
      assert.ok(node&&node.role==='root'&&node.layer==='tdd');
      const parents=edges.filter(edge=>edge.rel==='details'&&edge.dst===id);
      assert.equal(parents.length,1);
      const [{src:parent}]=parents;
      assert.deepEqual(artifacts.filter(item=>item.tdd_root===id),[{tdd_root:id,target_file:targets[id]}]);
      return {id,parent,file:node.file};
    });
    assert.deepEqual(tasks.map(({parent})=>parent),[leaf+':greeting',leaf+':TEST',root+':TEST',leaf+':obsolete']);
    const leafCoverage=tests.find(test=>test.test_chunk===tasks[1].parent);
    assert.ok(leafCoverage?.unit_targets.includes(greet+':TEST')&&leafCoverage.test_tdd_roots.includes(leafTest));
    const rootCoverage=tests.find(test=>test.test_chunk===tasks[2].parent);
    assert.ok(rootCoverage?.subjects.includes(root+':engine')&&rootCoverage.test_tdd_roots.includes(rootTest));
    return tasks;
  },
  async review(context){return {protocol:'interface-review/1',mutationId:nextId(),requestFingerprint:context.request_fingerprint,reviewer:{kind:'model',identity:'actual-docs-consumer'},items:context.targets.map(target=>{const source=context.sources.find(item=>item.chunk_id===target.target_chunk);assert.ok(source);const api=/export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];assert.ok(api);const line=source.content.split('\n').findIndex(value=>value.includes('export function'))+1;assert.ok(line>0);const anchor={sourceId:source.source_id,startLine:line,endLine:line};return {targetChunk:target.target_chunk,sourceFingerprint:target.source_fingerprint,checks:target.criteria.map(criterion=>({criterion,verdict:'supported',rationale:'实际表格定义必填字符串、结果及稳定失败，宿主逐项核对消费。',anchors:[anchor]})),scenarios:target.required_scenario_kinds.map((kind,index)=>({id:kind+'_'+index,kind,api,inputJson:JSON.stringify(kind==='invalid_input'?42:kind==='state_boundary'?'closed':kind==='failure_recovery'?'unavailable':'Ada'),expectedResultJson:JSON.stringify(kind==='success'||kind==='compatibility'?(round===1?'Hello, Ada!':'Welcome, Ada!'):{settled:'rejected',error:{code:kind==='invalid_input'?'USAGE_ERROR':kind==='state_boundary'?'PHASE_NOT_OPEN':'SOURCE_UNAVAILABLE'}}),continuation:'await真实结果；失败报告真实原因并停止本次调用。',basis:[anchor]}))};})};},
  async generate(delivery){assert.equal(Buffer.byteLength(delivery.content),delivery.bytes);assert.equal(createHash('sha256').update(delivery.content).digest('hex'),delivery.sha256);assert.ok(delivery.content.includes(delivery.tdd_root));assert.ok(delivery.content.includes('[PRD]-product'));if([greet,leafTest,rootTest].includes(delivery.tdd_root))assert.ok(delivery.content.includes(round===1?'Hello, Ada!':'Welcome, Ada!'),'The changed greeting is present in the actual generation sources');fs.mkdirSync(path.dirname(delivery.target_file),{recursive:true});fs.writeFileSync(delivery.target_file,artifactFor(delivery));delivered.push({version:delivery.version,root:delivery.tdd_root,token:delivery.generation_token,target:delivery.target_file});},
  async removeTarget(delivery){assert.fail('Ordinary iteration unexpectedly delivered a deletion for '+delivery.target_file);},
  async acceptance(required,version){
    const order=['quality_leaf','quality_root','unit_greeting','unit_obsolete','module_leaf','module_root','module_root_independent'];
    assert.deepEqual(required.required_runs.map(run=>run.id).sort(),[...order].sort());
    const runs=order.map(id=>{
      const run=required.required_runs.find(item=>item.id===id);
      return {id,testChunkId:run.test_chunk,command:runCommand(run),after:[],timeoutMs:20000};
    });
    const input={command:'node --test',plan:{protocol:'spec-evolution/1',version,runs}};
    if(round===1){
      const api=createCoreApi();
      unwrap(await api.acceptance.set(input));
      const before=fixtureArtifacts();
      let offset=startedRuns().length;
      fs.writeFileSync(moduleFailure,'force one real module assertion to fail');
      // A failed acceptance business result still returns a CLI success envelope.
      const failed=unwrap(cliResult(0,['acceptance','run']));
      assert.deepEqual([failed.ran,failed.passed,failed.exitCode],[true,false,1]);
      assert.equal(failed.layered.complete,false);
      checkStarts(offset,initialStarts);
      const evidence=failedRound(failed.layered);
      fs.unlinkSync(moduleFailure);
      assert.deepEqual(fixtureArtifacts(),before);
      offset=startedRuns().length;
      const retried=unwrap(await api.acceptance.run());
      standaloneEvidence=passedRound(retried);
      checkRetry(evidence,standaloneEvidence);
      checkStarts(offset,retryStarts);
    }
    return input;
  },
};

const testRuns=['module_leaf','module_root','module_root_independent','quality_leaf','quality_root','unit_greeting','unit_obsolete'];
const retryStarts=['module_leaf','module_root','module_root_independent'];
const initialStarts=['module_leaf','quality_leaf','quality_root','unit_greeting','unit_obsolete'];
function fixtureArtifacts(){return Object.values(targets).map(target=>fs.readFileSync(target));}
function evidenceByRun(layered){
  assert.deepEqual(layered.required_runs.map(run=>run.id).sort(),testRuns);
  assert.deepEqual(layered.evidence.map(item=>item.run_id).sort(),testRuns);
  assert.equal(new Set(layered.evidence.map(item=>item.evidence_id)).size,testRuns.length);
  return new Map(layered.evidence.map(item=>[item.run_id,item]));
}
function passedRound({ran,passed,exitCode,layered}){
  assert.deepEqual({ran,passed,exitCode},{ran:true,passed:true,exitCode:0});
  assert.equal(layered.complete,true);
  for(const item of layered.evidence){
    assert.deepEqual([item.status,item.exit_code,item.signal,item.reason,item.log_ref],['passed',0,null,null,null]);
    assert.ok(Number.isFinite(Date.parse(item.started_at))&&Date.parse(item.finished_at)>=Date.parse(item.started_at));
  }
  return evidenceByRun(layered);
}
function failedRound(layered){
  const evidence=evidenceByRun(layered), leaf=evidence.get('module_leaf');
  assert.equal(layered.complete,false);
  assert.equal(leaf.status,'failed');
  assert.equal(leaf.exit_code,1);
  assert.ok(leaf.started_at!==null&&leaf.finished_at!==null);
  for(const id of retryStarts.slice(1)){
    const root=evidence.get(id);
    assert.deepEqual([root.status,root.started_at,root.finished_at,root.exit_code],['not_run',null,null,null]);
    assert.match(root.reason,/prerequisite/i);
    assert.equal(root.signal,null);
  }
  for(const id of initialStarts.filter(id=>id!=='module_leaf')){
    const item=evidence.get(id);
    assert.deepEqual([item.status,item.exit_code],['passed',0]);
    assert.ok(item.started_at!==null&&item.finished_at!==null);
  }
  return evidence;
}
function checkRetry(previous,current){
  for(const [id,item] of current){
    const prior=previous.get(id);
    if(retryStarts.includes(id))assert.notEqual(item.evidence_id,prior.evidence_id,'A newly started run has new evidence: '+id);
    else assert.deepEqual([item.evidence_id,item.started_at,item.finished_at],
      [prior.evidence_id,prior.started_at,prior.finished_at],'A passing prerequisite keeps its original execution: '+id);
  }
}
function checkNewRound(previous,current){
  const priorIds=new Set([...previous.values()].map(item=>item.evidence_id));
  for(const item of current.values())assert.ok(!priorIds.has(item.evidence_id),'A full round reruns '+item.run_id);
}
function cliResult(exitCode,args){
  const result=spawnSync(process.execPath,[cliBin,...args],{encoding:'utf8',windowsHide:true,timeout:240000,maxBuffer:8*1024*1024});
  assert.ifError(result.error);
  assert.equal(result.status,exitCode,result.stdout+result.stderr);
  assert.equal(result.stdout.trim().split(/\r?\n/).length,1,result.stdout);
  return JSON.parse(result.stdout);
}
function cliEvolution(args,evolution,contextToken,expected=0){
  const file=path.resolve('scratch','公开演进提案.json');
  fs.writeFileSync(file,JSON.stringify(evolution),'utf8');
  return cliResult(expected,[...args,'--evolution-file',file,...(contextToken===undefined?[]:['--context-token',contextToken])]);
}
async function prepareCurrentConfirmation(api,version){
  if(round===2){
    const before=fixtureArtifacts();
    const offset=startedRuns().length;
    fs.writeFileSync(moduleFailure,'force a failure in the first final confirmation');
    const rejected=cliResult(1,['version','confirm',version]);
    assert.equal(rejected.ok,false);
    assert.equal(rejected.code,'ACCEPTANCE_FAILED');
    const inspected=cliResult(0,['version','status',version,'--inspect']);
    assert.equal(inspected.ok,true);
    assert.equal(inspected.data.phase,'tdd-confirm');
    assert.equal(inspected.data.confirmation.state,'missing');
    assert.deepEqual(inspected.data.acceptance,unwrap(await api.version.inspect({version})).acceptance);
    failedConfirmation=failedRound(inspected.data.acceptance);
    assert.deepEqual(unwrap(await api.search.baselineSummary({scope:'prd'})).items.map(item=>item.id).sort(),[prd,prd+':greeting',prd+':obsolete']);
    const early=await api.version.merge({version});
    assert.equal(early.ok,false);
    assert.equal(early.code,'CONFIRMATION_REQUIRED');
    checkStarts(offset,initialStarts);
    fs.unlinkSync(moduleFailure);
    assert.deepEqual(fixtureArtifacts(),before);
  }
  return startedRuns().length;
}
let firstConfirmationCodeFingerprint;
async function verifyCurrentConfirmations(api,version,first,offset){
  assert.deepEqual([first.version,first.passed],[version,true]);
  assert.match(first.code_result,/^[0-9a-f]{40,64}$/u);
  const firstEvidence=passedRound(first.acceptance);
  assert.deepEqual(first.acceptance.layered.evidence.map(item=>item.run_id),
    first.acceptance.layered.plan.runs.map(run=>run.id),'Final confirmation returns the configured plan order');
  if(round===1){
    checkStarts(offset,testRuns);
    checkNewRound(standaloneEvidence,firstEvidence);
    finalEvidence=firstEvidence;
    const artifacts=Object.values(targets).sort((left,right)=>left.localeCompare(right)).map(file=>({
      path:file,sha256:createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    }));
    firstConfirmationCodeFingerprint=createHash('sha256').update(JSON.stringify(artifacts)).digest('hex');
  }else{
    checkStarts(offset,retryStarts);
    checkRetry(failedConfirmation,firstEvidence);
    const afterRetry=startedRuns().length;
    const second=cliResult(0,['version','confirm',version]);
    assert.equal(second.ok,true,JSON.stringify(second));
    finalEvidence=passedRound(second.data.acceptance);
    assert.deepEqual(second.data.acceptance.layered.evidence.map(item=>item.run_id),
      second.data.acceptance.layered.plan.runs.map(run=>run.id),'CLI confirmation preserves the same plan order');
    checkNewRound(firstEvidence,finalEvidence);
    checkStarts(afterRetry,testRuns);
    const current=unwrap(await api.version.inspect({version}));
    assert.equal(current.confirmation.state,'valid');
    assert.equal(current.acceptance.complete,true);
    const currentIds=new Set(second.data.acceptance.layered.evidence.map(item=>item.evidence_id));
    const currentEvidence=current.acceptance.evidence.filter(item=>currentIds.has(item.evidence_id));
    assert.deepEqual(evidenceByRun({...current.acceptance,evidence:currentEvidence}),finalEvidence);
  }
  return startedRuns().length;
}
async function verifyActualMerge(api,version,merged,offset){
  assert.deepEqual([merged.version,merged.git,merged.tag_created],[version,'committed',true]);
  assert.match(merged.commit,/^[0-9a-f]{40,64}$/u);
  checkStarts(offset,[]);
  const current=unwrap(await api.version.inspect({version}));
  assert.equal(current.phase,'merged');
  assert.equal(current.bindings.docs_ref,version);
  assert.equal(current.bindings.docs_commit,null);
  assert.equal(current.acceptance.complete,true);
  assert.deepEqual(evidenceByRun(current.acceptance),finalEvidence);
}
function checkWritten(result,decisions,touched){
  assert.equal(result.mode,'written');
  assert.deepEqual(result.evolution.decisions,decisions,'written body decisions');
  assert.deepEqual([...result.chunks].sort(),[...touched].sort(),'written touched chunks');
  assert.deepEqual(result.evolution.staged_deletions,[]);
}
function currentPrd(discussion,request,expected){
  assert.equal(discussion.mode,'discussion-context');
  assert.equal(discussion.id,prd);
  const context=discussion.evolution;
  assert.equal(context.original_request,request);
  assert.deepEqual(context.scope,{root_id:prd,file:fileOf(prd),layer:'prd'});
  const documents=context.sources.filter(item=>item.file===context.scope.file&&item.view==='current'&&item.state==='active'&&item.projection==='document');
  assert.equal(documents.length,1,'The model receives one entire current PRD');
  const source=documents[0];
  assert.deepEqual(source.covered_chunks.map(item=>item.id).sort(),Object.keys(expected).sort());
  assert.deepEqual(context.required_decisions.map(item=>item.id).sort(),Object.keys(expected).sort());
  const chunks=new Map([...source.content.matchAll(/^<!-- @id:(.+) -->$/gm)].map((marker,index,markers)=>
    [marker[1],source.content.slice(marker.index,markers[index+1]?.index)]));
  assert.deepEqual([...chunks.keys()].sort(),Object.keys(expected).sort());
  for(const [id,text] of Object.entries(expected)){
    const raw=chunks.get(id);
    assert.equal(raw.trimEnd(),text.trimEnd(),'Complete current text of '+id);
    assert.ok(discussion.background.includes(text.trimEnd()));
  }
  assert.equal(source.hash,createHash('sha256').update(source.content).digest('hex'));
  return source.content;
}
function checkConfirmedSources(first,second){
  const sha256=/^[a-f0-9]{64}$/;
  for(const [layer,name] of [['prd','prdConfirmation'],['fsd','fsdConfirmation'],['tdd','tddConfirmation']]){
    assert.deepEqual([second[name].version,second[name].phase],['v0.2',layer+'-confirm']);
    const batches=second[name].confirmed_batches;
    assert.ok(Array.isArray(batches)&&batches.length>0&&batches.every(id=>typeof id==='string'&&id.length>0));
    assert.equal(new Set(batches).size,batches.length);
    assert.ok(batches.every(id=>!first[name].confirmed_batches.includes(id)));
  }
  const required=prd+':greeting', boundary=root+':engine', childGreeting=leaf+':greeting';
  const oldPrd=requirement(required,'可验证问候'),newPrd=requirement(required,'保留原身份的问候改进');
  const [oldTdd,newTdd]=[1,2].map(iteration=>tdd(greet,'唯一制品设计',targets[greet],iteration));
  const checks=[
    [root,'fsd',second.prdConfirmation,required,boundary,oldPrd,newPrd],
    [leaf,'fsd',second.prdConfirmation,required,leaf,oldPrd,newPrd],
    [leaf,'fsd',second.fsdConfirmation,boundary,childGreeting,greetingBoundary('Hello, Ada!'),greetingBoundary('Welcome, Ada!')],
    [greet,'tdd',second.fsdConfirmation,childGreeting,greet,greetingFsd('Hello, Ada!'),greetingFsd('Welcome, Ada!')],
    [leafTest,'tdd',second.tddConfirmation,greet,leafTest,oldTdd,newTdd],
    [rootTest,'tdd',second.fsdConfirmation,boundary,rootTest,greetingBoundary('Hello, Ada!'),greetingBoundary('Welcome, Ada!')],
  ];
  for(const [id,layer,confirmation,sourceId,targetId,before,after] of checks){
    const discussions=designDiscussions.get(id)??[];
    const observed=discussions.flatMap(node=>node.upstream_changes.map(change=>({node,change})))
      .filter(({change})=>change.source_id===sourceId&&change.target_ids.includes(targetId)&&
        confirmation.confirmed_batches.includes(change.batch_id));
    assert.equal(new Set(observed.map(({change})=>change.batch_id)).size,1,
      'Find the effective confirmed batch for '+sourceId+' at '+targetId);
    for(const {node,change} of observed){
      assert.deepEqual(node.scope,{root_id:id,file:fileOf(id),layer});
      assert.equal(node.original_request,'修改既有问候并保留未改的兼容需求');
      assert.deepEqual(Object.keys(change).sort(),['after','batch_id','before','reasons','revision','source_id','source_revision','target_ids']);
      assert.match(change.source_revision,sha256);
      assert.match(change.revision,sha256);
      assert.notEqual(change.source_revision,change.revision);
      assert.equal(change.before.trimEnd(),before.trimEnd(),'Complete upstream text before acceptance');
      assert.equal(change.after.trimEnd(),after.trimEnd(),'Complete upstream text after acceptance');
      assert.equal(new Set(change.target_ids).size,change.target_ids.length);
      assert.ok(change.reasons.length>0&&change.reasons.every(reason=>typeof reason==='string'&&reason.length>0));
      assert.equal(new Set(change.reasons).size,change.reasons.length);
      if(id===leaf&&sourceId===boundary){
        const parentSource=node.pending.filter(item=>item.file===node.scope.file).flatMap(item=>item.targets??[])
          .find(item=>item.id===targetId)?.sources.find(source=>source.source_id===required&&source.batch_id===change.batch_id);
        assert.ok(parentSource?.confirmation_id,'The recursive discussion uses the parent batch for the confirmed requirement');
      }
      if(id===leafTest){
        const coveredSource=node.pending.filter(item=>item.file===node.scope.file).flatMap(item=>item.targets??[])
          .flatMap(target=>target.sources).find(source=>source.source_id===greet&&source.batch_id===change.batch_id);
        assert.equal(coveredSource?.confirmation_id,null,'The covered implementation comes from the same TDD layer');
      }
    }
  }
  const child=designDiscussions.get(leaf);
  assert.ok(child?.length>1,'The same child file is discussed again after its first body change');
  const requiredIds=entry=>entry.required_decisions.map(item=>item.id);
  assert.ok(requiredIds(child[0]).includes(childGreeting));
  assert.ok(child.slice(1).some(entry=>!requiredIds(entry).includes(childGreeting)&&requiredIds(entry).includes(leaf+':obsolete')));
  assert.ok((designDiscussions.get(obsolete)??[]).some(entry=>entry.upstream_changes.some(change=>
    change.source_id===boundary&&change.target_ids.includes(obsolete))),
    'The unchanged compatibility design still analyzes the changed parent boundary');
}
async function exerciseSparseDocuments(api){
  const version='v0.3',request='请让默认问候更亲切，保持现有兼容性。\n另需安静模式只显示错误，并能稳定导出问候记录。';
  assert.equal(cliResult(0,['version','create',version]).ok,true);
  const requirementId=prd+':greeting', untouched=prd+':obsolete';
  const rootText=spec(prd,'完整产品规划','明确一份PRD、持续演进、模块和逐文件测试目标。');
  const nodeText=requirement(requirementId,'同一身份的节点调用修改');
  const untouchedText=requirement(untouched,'既有问候的兼容性');
  const beforeNode={ [prd]:rootText,[requirementId]:requirement(requirementId,'可验证问候'),[untouched]:untouchedText };
  const beforeGraphChange=unwrap(await api.graph.export({version}));
  const fromNode=await applyPrdRevision(api,prd,request,async discussion=>{
    const complete=currentPrd(discussion,request,beforeNode);
    const marker=/^<!-- @id:(.+) -->\n## 可验证问候$/m.exec(complete);
    assert.ok(marker);
    return {id:marker[1],action:'modify',content:nodeText,reason:'Only this existing requirement changes'};
  });
  checkWritten(fromNode,[{id:requirementId,action:'modify'}],[requirementId]);
  assert.deepEqual(unwrap(await api.version.status({version})).by_action,{modify:1});
  let expected={...beforeNode,[requirementId]:nodeText};
  checkWritten(await applyPrdRevision(api,prd,request,async discussion=>{
    currentPrd(discussion,request,expected);
    return null;
  }),[],[]);
  assert.deepEqual(graphFacts(unwrap(await api.graph.export({version}))).edges,graphFacts(beforeGraphChange).edges);
  assert.deepEqual(unwrap(await api.version.status({version})).by_action,{modify:1});
  const args=['prd','create',prd], analyze={protocol:'spec-evolution/1',kind:'analyze',userRequest:request};
  const discussed=()=>{
    const result=cliEvolution(args,analyze);
    assert.equal(result.ok,true,JSON.stringify(result));
    const content=currentPrd(result.data,request,expected);
    return {discussion:result.data,content};
  };
  const {discussion:current,content:original}=discussed();
  const reference=unwrap(await api.prd.create({id:prd,evolution:{...analyze,contentMode:'references'}}));
  verifyReferencedDiscussion(current,reference);
  const selected=/^<!-- @id:(.+) -->\n## 同一身份的节点调用修改$/m.exec(original);
  assert.ok(selected);
  const beforeHash=current.evolution.required_decisions.find(item=>item.id===selected[1]).before_hash;
  const change={id:selected[1],action:'modify',reason:'Revise one existing clause through the CLI carrier',content:requirement(requirementId,'同一身份的命令行修改')};
  const proposal={...analyze,kind:'apply',decisions:[change],graph:graph()};
  const invalidGraph=graph();invalidGraph.nodes.remove.push(untouched);
  const beforeStatus=unwrap(await api.version.status({version}));
  const beforeGraph=unwrap(await api.graph.export({version}));
  for(const invalid of [
    {...proposal,decisions:[{id:requirementId,action:'keep',reason:change.reason,before_hash:beforeHash}]},
    {...proposal,decisions:[{id:requirementId,action:'delete',reason:change.reason,before_hash:beforeHash}]},
    {...proposal,graph:invalidGraph},
    {...proposal,contentMode:'inline'},
    {...proposal,contentMode:'references'},
  ]){
    const nodeFailure=await api.prd.create({id:prd,contextToken:current.context_token,evolution:invalid});
    const cliFailure=cliEvolution(args,invalid,current.context_token,1);
    for(const result of [nodeFailure,cliFailure]){
      assert.equal(result.ok,false);
      assert.equal(result.code,'USAGE_ERROR');
      assert.equal(result.details?.effect,'none');
    }
  }
  const wrongHash={...proposal,decisions:[{...change,before_hash:'0'.repeat(64)}]};
  for(const result of [await api.prd.create({id:prd,contextToken:current.context_token,evolution:wrongHash}),cliEvolution(args,wrongHash,current.context_token,1)]){
    assert.equal(result.ok,false);
    assert.equal(result.code,'CONTEXT_TOKEN_STALE');
    assert.equal(result.details?.effect,'none');
  }
  assert.deepEqual(unwrap(await api.version.status({version})),beforeStatus);
  assert.deepEqual(unwrap(await api.graph.export({version})),beforeGraph);
  assert.equal(discussed().content,original);
  const modified=cliEvolution(args,proposal,current.context_token);
  assert.equal(modified.ok,true,JSON.stringify(modified));
  checkWritten(modified.data,[{id:requirementId,action:'modify'}],[requirementId]);
  expected={...expected,[requirementId]:change.content};
  const {discussion:afterOmitted}=discussed();
  const supplied={...change,content:requirement(requirementId,'显式核对原摘要的问候修改'),
    before_hash:afterOmitted.evolution.required_decisions.find(item=>item.id===change.id).before_hash};
  assert.notEqual(supplied.before_hash,beforeHash);
  const checked=cliEvolution(args,{...proposal,decisions:[supplied]},afterOmitted.context_token);
  assert.equal(checked.ok,true,JSON.stringify(checked));
  checkWritten(checked.data,[{id:requirementId,action:'modify'}],[requirementId]);
  expected={...expected,[requirementId]:supplied.content};
  const {discussion:after,content:afterDocument}=discussed();
  const statusAfter=unwrap(await api.version.status({version}));
  assert.deepEqual(statusAfter.by_action,{modify:1});
  const empty=cliEvolution(args,{...proposal,decisions:[]},after.context_token);
  assert.equal(empty.ok,true,JSON.stringify(empty));
  checkWritten(empty.data,[],[]);
  assert.deepEqual(unwrap(await api.version.status({version})).by_action,{modify:1});
  assert.equal(discussed().content,afterDocument);
  const visibility=prd+':visibility',format=prd+':format';
  const visibilityText=spec(visibility,'输出可见性','**用户故事:** 作为操作员，我希望在安静模式中隐藏普通消息。\n#### 验收标准\n1. 安静模式只输出诊断消息。');
  const formatText=spec(format,'导出格式','**用户故事:** 作为集成人员，我希望能用于导出审计的问候记录。\n#### 验收标准\n1. 导出返回 UTF-8 JSON，含原始姓名及问候字段。');
  const added=await applyPrdRevision(api,prd,request,async discussion=>{
    currentPrd(discussion,request,expected);
    const context=discussion.evolution;
    return {id:visibility,action:'add',reason:'现行问候和兼容性均不涉及诊断可见性，原来源 '+context.source_revision,
      content:visibilityText,placement:{file:context.scope.file,after_chunk:untouched}};
  });
  checkWritten(added,[{id:visibility,action:'add'}],[visibility]);
  expected={...expected,[visibility]:visibilityText};
  const formatDiscussion=cliEvolution(args,analyze);
  assert.equal(formatDiscussion.ok,true);
  currentPrd(formatDiscussion.data,request,expected);
  const context=formatDiscussion.data.evolution;
  const addGraph=graph();
  addGraph.nodes.set.push(node(format,context.scope.file,'prd',prd,'responsibility'));
  const addedThroughCli=cliEvolution(args,{...analyze,kind:'apply',graph:addGraph,decisions:[{
    id:format,action:'add',reason:'诊断可见性与已有问候条款均不定义导出，原来源 '+context.source_revision,
    content:formatText,placement:{file:context.scope.file,after_chunk:visibility},
  }]},formatDiscussion.data.context_token);
  assert.equal(addedThroughCli.ok,true);
  checkWritten(addedThroughCli.data,[{id:format,action:'add'}],[format]);
  expected={...expected,[format]:formatText};
  const finalPrd=cliEvolution(args,analyze);
  assert.equal(finalPrd.ok,true);
  const finalDocument=currentPrd(finalPrd.data,request,expected);
  assert.ok(finalDocument.indexOf(visibilityText)<finalDocument.indexOf(formatText));
  assert.deepEqual(unwrap(await api.version.status({version})).by_action,{modify:1,add:2});

  const confirmed=unwrap(await api.prd.confirm());
  assert.ok(confirmed.confirmed_batches.length>0);

  const edgeFor=id=>({src:id,dst:root,rel:'derives'});
  const sourceOfEdge=(context,edge)=>{
    assert.ok(context.sources.some(source=>source.id===edge.src||source.covered_chunks.some(item=>item.id===edge.src)));
    assert.ok(!context.relations.some(item=>canonicalFact(item)===canonicalFact(edge)));
    return edge;
  };
  const fromNodeEdge=edgeFor(visibility), byCliEdge=edgeFor(format);
  const edgeKey=({src,dst,rel})=>canonicalFact([src,rel,dst]);
  const edgeKeys=edges=>edges.map(edgeKey).sort();
  const rootEdges=edges=>edges.filter(({src,dst})=>src===root||dst===root);
  const readAllEdges=async()=>graphFacts(unwrap(await api.graph.export({version}))).edges;
  const originalEdges=await readAllEdges();
  const originalKeys=edgeKeys(originalEdges);
  for(const edge of [fromNodeEdge,byCliEdge])assert.ok(!originalKeys.includes(edgeKey(edge)));

  const nodeWrite=await addReviewedFsdEdge(api,root,context=>sourceOfEdge(context,fromNodeEdge));
  checkWritten(nodeWrite,[],[visibility,root]);
  const expectedAfterNode=[...originalEdges,fromNodeEdge];
  assert.deepEqual(edgeKeys(nodeWrite.edges),edgeKeys(rootEdges(expectedAfterNode)));
  const nodeQuery=unwrap(await api.graph.query({target:root,version}));
  assert.equal(nodeQuery.found,true);
  assert.deepEqual(edgeKeys(nodeQuery.edges),edgeKeys(rootEdges(expectedAfterNode)));
  assert.deepEqual(edgeKeys(await readAllEdges()),edgeKeys(expectedAfterNode));
  assert.deepEqual(unwrap(await api.version.status({version})).by_action,{modify:1,add:2});

  const fsdArgs=['fsd','create',root];
  const fsdDiscussion=cliEvolution(fsdArgs,{protocol:'spec-evolution/1',kind:'analyze'});
  assert.equal(fsdDiscussion.ok,true,JSON.stringify(fsdDiscussion));
  assert.equal(fsdDiscussion.data.mode,'discussion-context');
  const edges=graph();
  edges.add.push(sourceOfEdge(fsdDiscussion.data.evolution,byCliEdge));
  const cliWrite=cliEvolution(fsdArgs,{protocol:'spec-evolution/1',kind:'apply',decisions:[],graph:edges},fsdDiscussion.data.context_token);
  assert.equal(cliWrite.ok,true,JSON.stringify(cliWrite));
  checkWritten(cliWrite.data,[],[format,root]);
  const expectedFinal=[...originalEdges,fromNodeEdge,byCliEdge];
  assert.deepEqual(edgeKeys(cliWrite.data.edges),edgeKeys(rootEdges(expectedFinal)));
  const cliQuery=cliResult(0,['specgraph','query',root,'--direction','both','--version',version]);
  assert.equal(cliQuery.ok,true,JSON.stringify(cliQuery));
  assert.equal(cliQuery.data.found,true);
  assert.deepEqual(edgeKeys(cliQuery.data.edges),edgeKeys(rootEdges(expectedFinal)));
  assert.deepEqual(edgeKeys(await readAllEdges()),edgeKeys(expectedFinal));
  assert.deepEqual(unwrap(await api.version.status({version})).by_action,{modify:1,add:2});
  const cliStatus=cliResult(0,['version','status',version]);
  assert.equal(cliStatus.ok,true,JSON.stringify(cliStatus));
  assert.deepEqual(cliStatus.data.by_action,{modify:1,add:2});
}
`;

function apiMethods(): Map<string, string[]> {
  const tree = ast("src/api/types.ts"), definitions = new Map(tree.statements.filter(ts.isInterfaceDeclaration).map((item) => [item.name.text, item]));
  const expected = new Map<string, string[]>();
  for (const group of definitions.get("CoreApi")!.members) {
    if (!ts.isPropertySignature(group) || !group.type || !ts.isTypeReferenceNode(group.type)) throw new Error("CoreApi group is not explicit");
    for (const method of definitions.get(group.type.typeName.getText(tree))!.members) {
      if (!ts.isMethodSignature(method) || !method.type) throw new Error("Public method needs concrete type");
      const name = propertyName(group.name) + "." + propertyName(method.name);
      const signature = `core.${name}(${method.parameters.map((parameter) => parameter.getText(tree)).join(",")}):${method.type.getText(tree)}`;
      expected.set(name, [...expected.get(name) ?? [], signature]);
    }
  }
  return expected;
}

describe("independently governed public documentation", () => {
  registerDocumentationFixtureHooks();

  it("keeps each UTF-8 reference owned by exactly one effective TDD with an FSD details parent", async () => {
    for (const file of DOCS) expect(document(file)).toMatch(/^# .+参考/m);
    const before = metadataBytes(ROOT), project = projectContext(resolveProjectRoot(ROOT));
    const active = await readActiveVersionIdentity({ project });
    if (!active.ok && active.code !== "NO_ACTIVE_VERSION") throw new Error(`${active.code}: ${active.error}`);
    const version: VersionRef = active.ok ? { kind: "version", id: active.data.version } : { kind: "baseline" };
    // An empty source scope still returns the complete effective graph.
    const indexed = await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } });
    let snapshot;
    if (indexed.ok) {
      const { artifacts, edges, graphSchema, nodes } = indexed.data.graph;
      snapshot = { artifacts, edges, graphSchema, chunks: nodes, profile: indexed.data.profileState.view };
    } else {
      if (indexed.code !== "MIGRATION_REQUIRED" && (indexed.code !== "SOURCE_INVALID" ||
          !indexed.error.includes("original full-text revision projection"))) {
        throw new Error(`${indexed.code}: ${indexed.error}`);
      }
      const result = await readSpecSnapshot({ project, version });
      if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
      snapshot = result.data;
    }
    for (const file of DOCS) {
      const owners = snapshot.artifacts.filter((binding) => {
        let target = binding.target;
        if (snapshot.profile === "legacy-v019") {
          const parsed: unknown = parse(target);
          expect(parsed, `${binding.owner} declares a string target_file`).toBeTypeOf("string");
          if (typeof parsed !== "string") throw new Error(`Invalid target_file in ${binding.owner}`);
          target = parsed;
        }
        return normalizeTargetFile(target, "win32") === normalizeTargetFile(file, "win32");
      });
      expect(owners).toHaveLength(1);
      const binding = owners[0]!, owner = snapshot.chunks.find((chunk) => chunk.id === binding.owner);
      expect(owner).toBeDefined();
      expect(owner!.layer).toBe("tdd");
      expect(owner!.role).toBe("root");
      expect(owner!.containingChunk).toBeNull();
      expect(binding.owner).not.toContain(":");
      if (snapshot.graphSchema === "ait-specgraph/2") expect(binding.tdd).toBeUndefined();
      else expect(binding.tdd).toBe(owner!.file);
      const parents = snapshot.edges.filter((edge) => edge.rel === "details" && edge.dst === binding.owner);
      expect(parents).toHaveLength(1);
      const parent = snapshot.chunks.find((chunk) => chunk.id === parents[0]!.src);
      expect(parent).toBeDefined();
      expect(parent!.layer).toBe("fsd");
    }
    expect(metadataBytes(ROOT)).toEqual(before);
  }, 120_000);

  it("documents every typed and runtime method with its real input and return signature", () => {
    const expected = apiMethods(), text = document(DOCS[0]);
    const compact = (value: string) => value.replace(/\\\|/g, "|").replace(/\((GenerationReceipt|DeletionReceipt)\)/g, "$1").replace(/\s+/g, "");
    const entries = [...text.matchAll(/^### `(core\.([\w]+\.[\w]+))`\n([\s\S]*?)(?=^### |^## |$(?![\s\S]))/gm)];
    expect(entries).toHaveLength(47);
    expect(entries.map((entry) => entry[2]).sort()).toEqual([...expected.keys()].sort());
    for (const entry of entries) for (const signature of expected.get(entry[2]!)!) expect(compact(entry[3]!), entry[2]).toContain(compact(signature));
    expect(Object.entries(createCoreApi()).flatMap(([group, methods]) => Object.keys(methods).map((name) => `${group}.${name}`)).sort()).toEqual([...expected.keys()].sort());
  });

  it("documents every dispatcher command as a command declaration", () => {
    const tree = ast("src/cli/dispatcher.ts"), declaration = tree.statements.filter(ts.isVariableStatement).flatMap((statement) => [...statement.declarationList.declarations])
      .find((item) => item.name.getText(tree) === "COMMANDS");
    if (declaration?.initializer === undefined || !ts.isObjectLiteralExpression(declaration.initializer)) throw new Error("Actual command registry is missing");
    const expected = ["--version", ...declaration.initializer.properties.map((item) => { if (!ts.isPropertyAssignment(item)) throw new Error("Unnamed command"); return propertyName(item.name); })];
    expect(expected).toHaveLength(39);
    const declared = fences(document(DOCS[1])).filter((fence) => fence.language === "text").flatMap((fence) => fence.text.split("\n").filter((line) => line.startsWith("ait ")));
    const found = new Set<string>();
    for (const line of declared) { const name = [...expected].sort((a, b) => b.length - a.length).find((item) => line === `ait ${item}` || line.startsWith(`ait ${item} `)); expect(name, line).toBeDefined(); found.add(name!); }
    expect([...found].sort()).toEqual(expected.sort());
  });

  it("typechecks complete reference declarations and actual executable TypeScript fences against the public package", () => {
    const examples = nodeExamples(); expect(examples.length).toBeGreaterThanOrEqual(4);
    const groups = [
      ["export async function evolve(", "export async function migrateLegacy(", "export async function previewArtifacts("],
      ["export async function applyPrdRevision(", "export async function addReviewedFsdEdge(",
        "export async function readFsdDiscussion(", "export async function acceptProviderThenConsumer(",
        "export async function prepareReferencedBundle(", "export async function inheritedModules(",
        "export async function generateFileAndTests(", "export async function generationRepairCandidates("],
      ["export async function resolveOriginal(", "export async function deleteApprovedTarget("],
    ].map((fragments) => fragments.map(exampleContaining));
    const shared = new Set(groups.flat());
    const standalone = [...examples.filter((example) => !shared.has(example)), ...groups.map((group) => withDocumentedImports(...group))];
    const cwd = documentationConsumer();
    // NodeNext finds the installed package through the consumer's node_modules and exports.
    fs.symlinkSync(path.join(ROOT, "node_modules/@types"), path.join(cwd, "node_modules/@types"), process.platform === "win32" ? "junction" : "dir");
    const config = ts.readConfigFile(path.join(ROOT, "tsconfig.json"), ts.sys.readFile);
    expect(config.error).toBeUndefined();
    const { options, errors } = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, cwd);
    expect(errors).toEqual([]);
    const files: string[] = [];
    const writeExample = (name: string, contents: string): void => {
      const file = path.join(cwd, name);
      fs.writeFileSync(file, contents, "utf8");
      files.push(file);
    };
    for (const [index, example] of standalone.entries()) writeExample(`documentation-example-${index}.mts`, example);
    const rootTokenOverloads = `
async function checkRootToken(core: CoreApi) {
  const delivery = await core.delivery.prepare({ tddRootId: "actual-root" });
  if (!delivery.ok) return;
  const direct = await core.generation.registerReceipt({ generationToken: delivery.data.generation_token });
  if (direct.ok) { const root: string = direct.data.tdd_root; void root; }
  const token: string = delivery.data.generation_token;
  const generic = await core.generation.registerReceipt({ generationToken: token });
  if (generic.ok) {
    // @ts-expect-error A deserialized string has no static guarantee of a TDD root.
    const root: string = generic.data.tdd_root; void root;
    if (generic.data.owner_kind === "tdd-test" || generic.data.owner_kind === "fsd-test") {
      const omitted: undefined = generic.data.tdd_root; void omitted;
    }
  }
}
`;
    for (const [index, file] of DOCS.entries()) {
      const types = referenceTypes(file);
      writeExample(`documentation-reference-${index}.mts`, index === 0 ? types + rootTokenOverloads : types);
    }
    writeExample("documentation-public-root-token.mts", 'import type { CoreApi } from "ait-core";\n' + rootTokenOverloads);
    const compilerOptions = { ...options, noEmit: true };
    const host = ts.createCompilerHost(compilerOptions);
    host.getCurrentDirectory = () => cwd;
    const program = ts.createProgram(files, compilerOptions, host);
    const diagnostics = ts.getPreEmitDiagnostics(program);
    expect(ts.formatDiagnosticsWithColorAndContext(diagnostics, { getCanonicalFileName: (file) => file, getCurrentDirectory: () => cwd, getNewLine: () => "\n" })).toBe("");
  }, 30_000);

  it("runs the documented package import and graph/summary examples in an isolated project", async () => {
    const { cwd, core } = await initialized(true);
    const imported = await executeExample(cwd, exampleContaining("const core: CoreApi"), "console.log('DOC_RESULT=' + JSON.stringify(result));");
    expect(imported).toEqual({ ok: true, data: unwrap(await core.session.get()) });
    const setup = HOST_SOURCE + String.raw`
const api=createCoreApi();assert.equal(unwrap(await api.version.create({version:'v0.13'})).graph_schema,'ait-specgraph/1');
let context=unwrap(await api.prd.create({id:prd,evolution:{protocol:'spec-evolution/1',kind:'analyze',userRequest:'原文、图与摘要真实消费'}}));
unwrap(await api.prd.create({id:prd,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',userRequest:'原文、图与摘要真实消费',...await host.propose(context)}}));unwrap(await api.prd.confirm());
for(const task of await host.modules()){
if(task.parentSplit){const intent={parentSplit:task.parentSplit,childRootId:task.childRootId};context=unwrap(await api.fsd.decompose({...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze'}}));unwrap(await api.fsd.decompose({...intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...await host.propose(context)}}));}
else{const intent={id:task.id,parent:task.parent};context=unwrap(await api.fsd.create({...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze'}}));unwrap(await api.fsd.create({...intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...await host.propose(context)}}));}}
const neighbors=unwrap(await api.graph.query({target:root+':engine',direction:'out',rels:['decomposes','depends_on']}));assert.ok(neighbors.edges.some(edge=>edge.src===root+':engine'&&edge.dst===leaf&&edge.rel==='decomposes'));
console.log('DOC_RESULT='+JSON.stringify({neighbors,summary:unwrap(await api.search.baselineSummary({scope:'prd'})),statistics:unwrap(await api.search.baselineStats())}));`;
    const observed = await executeExample(cwd, exampleContaining("export async function evolve("), setup, 240_000) as { neighbors: { edges: unknown[] }; summary: { items: unknown[] } };
    expect(observed.neighbors.edges.length).toBeGreaterThan(0); expect(observed.summary.items).toEqual([]);
    const before = metadataBytes(cwd);
    for (const args of [["specgraph", "query", "[FSD]-product:engine", "--direction", "out", "--decomposes", "--depends-on"],
      ["deps", "[FSD]-product-engine", "--direction", "in"]]) {
      const actual = await run(cwd, [BIN, ...args]); expect(actual.status).toBe(0);
      const value = parseEnvelope(actual);
      expect(value).toMatchObject({ ok: true, data: { found: true } });
      expect((value.data as { edges: unknown[] }).edges.length).toBeGreaterThan(0);
    }
    expect(unwrap(await core.search.baselineSummary()).items).toEqual([]); expect(metadataBytes(cwd)).toEqual(before);
  }, 300_000);

  it("executes every documented baseline-summary form and preserves JSON/YAML projections, nulls and baseline-only scope", async () => {
    const { cwd, core } = await initialized(true);
    expect(unwrap(await core.version.create({ version: "v0.13" })).graph_schema).toBe("ait-specgraph/1");
    const request = "活动版本需求不会被基线摘要提前接受", id = "[PRD]-summary";
    const context = unwrap(await core.prd.create({ id, evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: request } }));
    if (context.mode !== "discussion-context") throw new Error("Expected actual analysis");
    unwrap(await core.prd.create({ id, contextToken: context.context_token, evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: request,
      decisions: [{ id, action: "add", reason: "建立活动规格", content: `<!-- @id:${id} -->\n## 仅活动版本\n完整根范围。\n`, placement: { file: `prd/${id}.md`, after_chunk: null } }],
      graph: { nodes: { set: [{ id, file: `prd/${id}.md`, layer: "prd", containing_chunk: null, role: "root" }], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } } } }));
    const before = metadataBytes(cwd);
    for (const args of [[], ["--scope", "prd"], ["--scope", "all"], ["--format", "json"], ["--scope", "prd", "--format", "json"], ["--scope", "all", "--format", "yaml"]]) {
      const actual = await run(cwd, [BIN, "baseline-summary", ...args]); expect(actual.status).toBe(0);
      const expected = unwrap(await core.search.baselineSummary(args.includes("prd") ? { scope: "prd" } : undefined)).items;
      expect(expected).toEqual([]);
      if (args.includes("json")) expect(parseEnvelope(actual)).toEqual({ ok: true, data: expected }); else { expect(parse(actual.stdout)).toEqual(expected); progress(actual); }
    }
    expect(metadataBytes(cwd)).toEqual(before);
    // Deliberate corruption is a negative source fixture, not successful setup.
    fs.writeFileSync(path.join(cwd, "project-docs/.meta/chunks-index.yaml"), "chunks: [\n");
    const actual = await run(cwd, [BIN, "baseline-summary"]); expect(actual.status).toBe(1); expect(parseEnvelope(actual)).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
  }, 180_000);

  it("checks documented defaults, rejected cancellation/legacy inputs and outer-success semantics against running interfaces", async () => {
    const { cwd, core } = await initialized(), before = metadataBytes(cwd), gitBefore = repositoryBytes(cwd);
    const policy = unwrap(await core.governance.getPolicy());
    expect(policy.capabilities).toMatchObject({ chunk_readiness: 1, context_references: 1, direct_test_artifacts: 1 });
    const cliPolicy = await run(cwd, [BIN, "version", "status", "--capabilities"]);
    expect(cliPolicy.status).toBe(0);
    expect(parseEnvelope(cliPolicy)).toEqual({ ok: true, data: policy });
    expect(unwrap(await core.graph.query({ target: "[PRD]-absent" })).direction).toBe("both");
    expect(unwrap(await core.graph.query({ target: "[PRD]-absent", rels: [] })).edges).toEqual([]);
    expect(unwrap(await core.search.baselineSummary()).scope).toBe("all");
    expect(await core.search.query({ query: "demo" })).toEqual(await core.search.query({ query: "demo", scope: "baseline", regexp: false }));
    expect(await core.acceptance.run()).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
    expect(await core.state.get()).toMatchObject({ ok: false, code: "NO_VERSION" });
    const historicalInput = { version: "v0.1", recoveryId: "historical-record" };
    expect(await Reflect.apply(core.version.inspect, core.version, [historicalInput])).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    for (const input of [{ target: "x", direction: "from" }, { target: "x", signal: null }, { target: "x", cancel: true }]) expect(await Reflect.apply(core.graph.query, core.graph, [input])).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    for (const input of [{ signal: null }, { cancel: true }]) expect(() => Reflect.apply(createCoreApi, undefined, [input])).toThrow(/未知参数/);
    for (const args of [["deps", "x", "--direction", "from"], ["state", "--cancel"], ["version", "status", "--capabilities", "--inspect"], ["version", "status", "v0.1", "--inspect", "--recovery-id", "historical-record"]]) {
      const actual = await run(cwd, [BIN, ...args]); expect(actual.status).toBe(1); expect(parseEnvelope(actual)).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    }
    const guard = core.guard.evaluate({ toolName: "write", input: { path: "project-docs/docs/prd/demo.md" } }); expect(guard).not.toBeInstanceOf(Promise); expect(unwrap(guard).decision).toBe("block");
    expect(metadataBytes(cwd)).toEqual(before);
    expect(repositoryBytes(cwd)).toEqual(gitBefore);
  }, 180_000);

  it("requires a configured acceptance plan after an active version exists", async () => {
    const { cwd, core } = await initialized();
    unwrap(await core.version.create({ version: "v0.1" }));
    const before = metadataBytes(cwd), gitBefore = repositoryBytes(cwd);
    expect(await core.acceptance.run()).toMatchObject({ ok: false, code: "ACCEPTANCE_PLAN_REQUIRED" });
    expect(metadataBytes(cwd)).toEqual(before);
    expect(repositoryBytes(cwd)).toEqual(gitBefore);
  }, 120_000);
});

describe("module_delivery_docs_lifecycle", () => {
  registerDocumentationFixtureHooks();

  it("executes the complete Node example and its sparse Node and CLI requests with actual confirmation evidence", async () => {
    const { cwd } = await initialized(true);
    const originalExample = exampleContaining("export async function evolve(");
    const opened = "const opened=unwrap(await core.version.create({version,...(migration===undefined?{}:{migration})}));";
    const inherited = "const inherited=unwrap(await core.graph.export({version:opened.version}));";
    const confirm = "const confirmed=unwrap(await core.version.confirm({version}));";
    const merge = "const merged=unwrap(await core.version.merge({version}));";
    expect(originalExample.split(opened)).toHaveLength(2);
    expect(originalExample.split(inherited)).toHaveLength(2);
    expect(originalExample.split(confirm)).toHaveLength(2);
    expect(originalExample.split(merge)).toHaveLength(2);
    const example = withDocumentedImports(
      originalExample.replace(opened, "const baseline=round===2?unwrap(await core.graph.export()):null;\n  " + opened)
        .replace(inherited, inherited + "\n  assert.equal(opened.graph_schema,'ait-specgraph/1');\n  if(round===2)await verifyOpeningGraph(core,opened,baseline,inherited);")
        .replace(confirm, "const startOfConfirmation=await prepareCurrentConfirmation(core,version);\n  " + confirm)
        .replace(merge, "await verifyOrdinaryReuse(version);\n  const startOfMerge=await verifyCurrentConfirmations(core,version,confirmed,startOfConfirmation);\n  "
          + "const merged=round===1?unwrap(await core.version.merge({version})):unwrap(cliResult(0,['version','merge',version]));"
          + "\n  await verifyActualMerge(core,version,merged,startOfMerge);"),
      exampleContaining("export async function applyPrdRevision("),
      exampleContaining("export async function addReviewedFsdEdge("),
      exampleContaining("export async function readFsdDiscussion("),
      exampleContaining("export async function inheritedModules("),
    );
    const harness = `const cliBin = ${JSON.stringify(BIN)};\n` + HOST_SOURCE + String.raw`
const first=await evolve(host,'v0.1','建立完整可测试问候产品并保留既有兼容能力');
assert.equal(first.confirmed.passed,true);assert.ok(first.merged.merged_chunks.includes(greet));
assert.ok(standaloneEvidence.has('module_root'));
assert.equal(sawInitialNullReference,true);
assert.equal(readTextRef(['前需求😀后'],{text_index:0,start_byte:13,end_byte:13}),'');
assert.throws(()=>readTextRef(['前需求😀后'],{text_index:0,start_byte:4,end_byte:13}),RangeError);
const api=createCoreApi();
const firstConfirmation={
  evidenceIds:first.confirmed.acceptance.layered.evidence.map(item=>item.evidence_id),
  codeFingerprint:firstConfirmationCodeFingerprint,
};
const firstSummary=unwrap(await api.search.baselineSummary());
assert.ok(firstSummary.items.some(item=>item.summary===null));
const oldBytes=fs.readFileSync('src/obsolete.mjs');
async function verifyOrdinaryReuse(version){
  if(round!==2)return;
  const status=unwrap(await api.generation.status({version,tddRootId:obsolete}));
  assert.equal(status.version,version);
  assert.deepEqual(status.items,[{
    tdd_root:obsolete,
    target_file:targets[obsolete],
    delivery_present:false,
    receipt_present:false,
    artifact_state:'loaded',
    artifact_sha256:createHash('sha256').update(oldBytes).digest('hex'),
    receipt_artifact_sha256:null,
    findings:[],
  }],'The unchanged artifact has current reuse evidence for its original bytes');
}
round=2;
const second=await evolve(host,'v0.2','修改既有问候并保留未改的兼容需求');
checkConfirmedSources(first,second);
assert.equal(second.confirmed.passed,true);
assert.deepEqual(calls.filter(call=>call.startsWith('refresh:')).sort(),['refresh:'+leafTest,'refresh:'+rootTest].sort());
assert.ok(calls.includes('empty:'+fileOf(leaf)),'The later child discussion accepts unchanged responsibilities without another body change');
assert.deepEqual(fs.readFileSync('src/obsolete.mjs'),oldBytes);
const summary=unwrap(await api.search.baselineSummary());
assert.equal(summary.items.filter(item=>item.id===prd).length,1);
assert.ok(summary.items.some(item=>item.id===prd+':obsolete'));
const history=unwrap(await api.version.inspect({version:'v0.1'}));
const historicalStatus=unwrap(await api.version.status({version:'v0.1'}));
assert.equal(historicalStatus.graph_schema,'ait-specgraph/1');
assert.deepEqual(unwrap(cliResult(0,['version','status','v0.1'])),historicalStatus);
const historicalGraph=unwrap(await api.graph.export({version:'v0.1'}));
assert.deepEqual(unwrap(cliResult(0,['specgraph','export','--version','v0.1'])),historicalGraph);
const historicalTest=historicalGraph.specs.find(node=>node.chunk_id===leaf+':TEST');
const historicalOwner=historicalGraph.specs.find(node=>node.chunk_id===leafTest);
assert.ok(historicalTest&&historicalOwner);
assert.deepEqual(historicalOwner.metadata.artifact_binding,{tdd:historicalOwner.file,owner:leafTest,target:targets[leafTest]});
assert.ok(historicalGraph.edges.some(edge=>edge.src===historicalTest.uri&&edge.dst===historicalOwner.uri&&edge.rel==='details'));
assert.deepEqual(historicalTest.metadata.test_coverage.testTdds,[historicalOwner.file]);
assert.ok(historicalTest.metadata.test_coverage.requiredRuns.every(run=>run.testTdd===historicalOwner.file));
const historicalGeneration=unwrap(await api.generation.status({version:'v0.1',tddRootId:leafTest}));
assert.equal(historicalGeneration.items.length,1);
assert.equal(historicalGeneration.items[0].tdd_root,leafTest);
assert.equal(historicalGeneration.items[0].target_file,targets[leafTest]);
assert.ok(!Object.hasOwn(historicalGeneration.items[0],'owner_kind'));
assert.deepEqual(unwrap(cliResult(0,['codegen','verify','--version','v0.1'])),unwrap(await api.generation.verifyReceipts({version:'v0.1'})));
assert.ok(history.acceptance.evidence.some(item=>item.run_id==='unit_obsolete'&&item.status==='passed'&&item.log_ref===null));
const cliHistory=cliResult(0,['version','status','v0.1','--inspect']);
assert.equal(cliHistory.ok,true);
assert.deepEqual(cliHistory.data.acceptance.evidence,history.acceptance.evidence);
const preview=unwrap(await api.version.revert({version:'v0.1',preview:true}));assert.equal(preview.scope.kind,'version');
const reverted=unwrap(await api.version.revert({version:'v0.1',confirm:true,expectedFingerprint:preview.fingerprint}));
assert.equal(reverted.rollback.remote_changed,false);assert.deepEqual(fs.readFileSync('src/obsolete.mjs'),oldBytes);
const restored=await import(pathToFileURL(path.resolve('src/greeting.mjs')).href+'?restored');assert.equal(restored.greet('Ada'),'Hello, Ada!');
await exerciseSparseDocuments(api);
console.log('DOC_RESULT='+JSON.stringify({reverted,firstConfirmation,deliveries:delivered.map(({version,target})=>({version,target}))}));`;
    const actual = await executeExample(cwd, example, harness, 900_000) as {
      deliveries: { version: string; target: string }[];
      firstConfirmation: { evidenceIds: string[]; codeFingerprint: string };
      reverted: { rollback: { remote_changed: boolean } };
    };
    const revisedTargets = ["src/greeting.mjs", "tests/leaf_module.test.mjs", "tests/root_module.test.mjs"];
    expect(actual.deliveries.map(({ version, target }) => version + ":" + target).sort()).toEqual([
      "v0.1:src/obsolete.mjs",
      ...["v0.1", "v0.2"].flatMap((version) => revisedTargets.map((target) => version + ":" + target)),
    ].sort());
    expect(actual.reverted.rollback.remote_changed).toBe(false);

    const api = client(cwd), version = "v0.1";
    const historical = unwrap(await api.version.inspect({ version }));
    const acceptance = historical.acceptance;
    const evidence = acceptance?.evidence.find((item) => item.run_id === "unit_obsolete" && item.status === "passed");
    if (acceptance === undefined || evidence === undefined) throw new Error("The first version must have a real passing unit_obsolete execution");
    expect(historical.phase).toBe("merged");
    expect(acceptance.complete).toBe(true);
    expect(evidence.log_ref).toBeNull();
    const originalBytes = metadataBytes(cwd);
    const archive = copyHistoricalProject(cwd, "historical project 空格");
    const archivedApi = client(archive);
    expect(unwrap(await archivedApi.version.inspect({ version }))).toEqual(historical);

    const project = projectContext(resolveProjectRoot(archive));
    const records = await readRecords({ project, version, kind: "acceptance" });
    if (!records.ok) throw new Error(records.code + ": " + records.error);
    const ledger = records.data;
    const id = evidence.evidence_id;
    const logRef = path.join(resolveProjectRoot(cwd).meta, "acceptance", version, "logs", "previous-machine.log");
    expect(fs.existsSync(logRef)).toBe(false);
    expect(acceptance.evidence.map((item) => item.evidence_id).sort()).toEqual([...actual.firstConfirmation.evidenceIds].sort());
    const roundSourceIds = new Set<string>();
    const roundBindingIds = new Set<string>();
    const finalExecutions = new Map(acceptance.evidence.map((item) => [item.run_id, item.evidence_id]));
    const originalRecords = new Map(ledger.records.map((record) => [record.id, record]));
    // Convert the full final round together so the legacy archive retains every execution ID.
    const archivedPayloads = new Map(acceptance.evidence.map((item) => {
      const original = originalRecords.get(item.evidence_id);
      if (original === undefined) throw new Error("Missing acceptance execution " + item.evidence_id);
      const carrier = JSON.parse(Buffer.from(original.payload).toString("utf8")) as {
        schema: string;
        evidence: { id: string; runId: string; logRef: string | null };
        command: object;
        materialFingerprint: string;
        roundBinding: { recordId: string; payloadHash: string };
        prerequisites: { runId: string; recordId: string; payloadHash: string }[];
      };
      expect(Object.keys(carrier).sort()).toEqual(["command", "evidence", "materialFingerprint", "prerequisites", "roundBinding", "schema"]);
      const binding = originalRecords.get(carrier.roundBinding.recordId);
      if (binding === undefined) throw new Error("Missing shared acceptance round " + carrier.roundBinding.recordId);
      expect(carrier.roundBinding.payloadHash).toBe(binding.payloadHash);
      expect(JSON.parse(Buffer.from(binding.payload).toString("utf8"))).toMatchObject({
        schema: "ait-acceptance-round/1", roundId: binding.id, purpose: "version.confirm", codeFingerprint: actual.firstConfirmation.codeFingerprint,
      });
      roundBindingIds.add(binding.id);
      const prerequisites = new Set<string>();
      for (const reference of carrier.prerequisites) {
        expect(prerequisites.has(reference.runId)).toBe(false);
        prerequisites.add(reference.runId);
        expect(reference.recordId).toBe(finalExecutions.get(reference.runId));
        expect(reference.payloadHash).toBe(originalRecords.get(reference.recordId)?.payloadHash);
      }
      if (item.run_id === "module_root") expect(prerequisites.has("module_leaf")).toBe(true);
      if (item.run_id === "module_leaf") expect(prerequisites.has("unit_greeting")).toBe(true);
      expect(carrier.schema).toBe("ait-acceptance-result/1");
      expect(carrier.evidence).toMatchObject({ id: item.evidence_id, runId: item.run_id, logRef: null });
      expect(carrier.evidence).not.toHaveProperty("attempt");
      expect(original.version).toBe(version);
      const roundSources = original.manifest.sources.filter((entry) => entry.id.startsWith("acceptance-round:"));
      expect(roundSources).toHaveLength(1);
      const roundSource = roundSources[0]!;
      expect(roundSource).toEqual({
        kind: "command",
        id: expect.stringMatching(/^acceptance-round:version\.confirm:[A-Za-z0-9_-]{8,128}$/u),
        view: "current",
        projection: "record",
        version: { kind: "version", id: version },
        state: "loaded",
        sha256: actual.firstConfirmation.codeFingerprint,
      });
      roundSourceIds.add(roundSource.id);
      const log = item.evidence_id === id ? logRef : null;
      const payload = {
        schema: carrier.schema, command: carrier.command, materialFingerprint: carrier.materialFingerprint,
        evidence: { ...carrier.evidence, logRef: log, attempt: 1 },
        ...(log === null ? {} : { logSha256: hash("Archived console output\n") }),
      };
      replaceHistoricalPayload(archive, ledger.index.path, item.evidence_id, payload, roundSource.id);
      return [item.evidence_id, { current: carrier.evidence, payload }] as const;
    }));
    expect(roundSourceIds.size).toBe(1);
    expect(roundBindingIds.size).toBe(1);
    const legacyUnit = archivedPayloads.get(id)!;

    const confirmationFile = path.join(project.metaRoot, "spec-confirmations", version + ".json");
    const confirmation = JSON.parse(fs.readFileSync(confirmationFile, "utf8")) as {
      schema: string;
      request: { instanceId: string; creationMutationId?: string };
      result: { acceptance: { evidence: { id: string; logRef: string | null }[] } };
    };
    expect(confirmation.schema).toBe("ait-final-confirmation/2");
    const { instanceId, ...request } = confirmation.request;
    const confirmationEvidence = confirmation.result.acceptance.evidence.filter((item) => item.id === id);
    expect(confirmationEvidence).toEqual([legacyUnit.current]);
    const oldConfirmation = {
      ...confirmation,
      schema: "ait-final-confirmation/1",
      request: { ...request, creationMutationId: instanceId },
    };
    oldConfirmation.result.acceptance.evidence = confirmation.result.acceptance.evidence.map((item) => {
      const original = archivedPayloads.get(item.id);
      expect(original?.current).toEqual(item);
      const { attempt: _legacy, ...archived } = original!.payload.evidence;
      return archived;
    });
    fs.writeFileSync(confirmationFile, JSON.stringify(oldConfirmation) + "\n");

    const expectedHistory = {
      ...acceptance,
      evidence: acceptance.evidence.map((item) => item.evidence_id === id ? { ...item, log_ref: logRef } : item),
    };
    const archiveBytes = metadataBytes(archive);
    const oldNode = unwrap(await archivedApi.version.inspect({ version }));
    expect(oldNode.acceptance).toEqual(expectedHistory);
    const inspectArgs = [BIN, "version", "status", version, "--inspect"];
    const oldCli = await run(archive, inspectArgs);
    expect(oldCli.status, oldCli.stderr + oldCli.stdout).toBe(0);
    const oldCliResult = parseEnvelope(oldCli);
    expect(oldCliResult.ok).toBe(true);
    expect(oldCliResult).toHaveProperty("data.acceptance", expectedHistory);
    expect(metadataBytes(archive)).toEqual(archiveBytes);
    expect(fs.existsSync(logRef)).toBe(false);

    // Keep the ledger key and the confirmation intact; only the payload identity is inconsistent.
    const damaged = copyHistoricalProject(archive, "history with mismatched execution ID");
    const wrongId = "different_archived_execution";
    expect(ledger.records.map((record) => record.id)).not.toContain(wrongId);
    replaceHistoricalPayload(damaged, ledger.index.path, id, {
      ...legacyUnit.payload, evidence: { ...legacyUnit.payload.evidence, id: wrongId },
    });
    const damagedBytes = metadataBytes(damaged);
    const failure = { ok: false, code: "SOURCE_INVALID", error: expect.stringContaining(id + " has inconsistent identity") };
    expect(await client(damaged).version.inspect({ version })).toMatchObject(failure);
    const damagedCli = await run(damaged, inspectArgs);
    expect(damagedCli.status, damagedCli.stderr + damagedCli.stdout).toBe(1);
    expect(parseEnvelope(damagedCli)).toMatchObject(failure);
    expect(metadataBytes(damaged)).toEqual(damagedBytes);
    expect(metadataBytes(cwd)).toEqual(originalBytes);
  }, 960_000);

  it("executes the documented direct TEST generation and repair paths with real Node and CLI owners", async () => {
    const { cwd } = await initialized();
    const version = "v0.48";
    const prd = "[PRD]-documentation", fsd = "[FSD]-documentation", responsibility = fsd + ":report";
    const root = "[TDD]-documentation_report", unit = root + ":TEST", module = fsd + ":TEST";
    const prdFile = `prd/${prd}.md`, fsdFile = `fsd/${fsd}.md`, tddFile = `tdd/${root}.md`;
    const implementation = "src/report.txt", unitFile = "tests/report.unit.mjs", moduleFile = "tests/report.module.mjs";
    const userRequest = "生成并独立验证报告：雪🌏";
    const report = "报告：雪🌏\n";
    const design = "Write the complete report as UTF-8 with one LF.";
    const moduleBody = "Publish the documented report.";
    const moduleCriterion = "Check the module's public report bytes from an independent process.";
    const nodeExample = withDocumentedImports(
      exampleContaining("export async function applyPrdRevision("),
      exampleContaining("export async function generateFileAndTests("),
      exampleContaining("export async function generationRepairCandidates("),
    );
    const cliExamples = fences(document(DOCS[1])).filter((fence) => fence.language === "powershell" && fence.text.includes("$ownerGraph"));
    expect(cliExamples).toHaveLength(1);
    const cliExample = cliExamples[0]!;
    expect(cliExample.text).toMatch(/^\$Version = \$tddConfirmed\.version$/mu);
    const documentedCalls = [...cliExample.text.matchAll(/Invoke-Ait\s+@\(([^\r\n]*)\)/gu)].map(([, argumentsText]) =>
      argumentsText!.split(/\s*,\s*/u).map((argument) => argument.trim().replace(/^'([^']*)'$/u, "$1")));
    const invocation = (...command: string[]): string[] => {
      const matches = documentedCalls.filter((argv) => command.every((part, index) => argv[index] === part));
      expect(matches).toHaveLength(1);
      return matches[0]!;
    };
    const graphArgs = invocation("specgraph", "export");
    const prepareArgs = invocation("codegen", "prepare");
    const receiptArgs = invocation("codegen", "receipt");
    const verifyArgs = invocation("codegen", "verify");
    expect(graphArgs).toEqual(["specgraph", "export", "--version", "$Version"]);
    expect(prepareArgs.slice(0, 3)).toEqual(["codegen", "prepare", "$owner.chunk_id"]);
    const prepareOptions = prepareArgs.slice(3);
    expect(prepareOptions.length % 2).toBe(0);
    const optionPairs = prepareOptions.filter((_item, index) => index % 2 === 0)
      .map((option, index) => [option, prepareOptions[index * 2 + 1]!] as const);
    const options = new Map(optionPairs);
    const expectedOptions = new Map([["--content-mode", "references"]]);
    if (options.has("--version")) expectedOptions.set("--version", "$Version");
    expect(options.size).toBe(optionPairs.length);
    expect(options).toEqual(expectedOptions);
    expect(receiptArgs).toEqual(["codegen", "receipt", "--generation-token", "$delivery.generation_token"]);
    expect(verifyArgs).toEqual(["codegen", "verify", "--version", "$Version"]);
    const carriers = path.join(path.dirname(cwd), "delivery-carriers");
    fs.mkdirSync(carriers);
    const fixture = { version, prd, root, unit, module, fsd, responsibility, prdFile, tddFile, fsdFile,
      implementation, unitFile, moduleFile, userRequest, report, design, moduleBody, moduleCriterion, bin: BIN, carriers,
      graphArgs, prepareArgs, receiptArgs, verifyArgs };
    const observed = await executeExample(cwd, nodeExample, `const fixture = ${JSON.stringify(fixture)};\n` + String.raw`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createCoreApi } from 'ait-core';
const {version,prd,root,unit,module,fsd,responsibility,prdFile,tddFile,fsdFile,implementation,unitFile,moduleFile,
  userRequest,report,design,moduleBody,moduleCriterion,bin,carriers,graphArgs,prepareArgs,receiptArgs,verifyArgs}=fixture;
const core=createCoreApi();
function cli(args,status=0){
  const result=spawnSync(process.execPath,[bin,...args],{encoding:'utf8',windowsHide:true,timeout:45000,
    env:{...process.env,TEMP:carriers,TMP:carriers,TMPDIR:carriers}});
  assert.ifError(result.error);
  assert.equal(result.status,status,result.stdout+result.stderr);
  return JSON.parse(result.stdout);
}
function documented(args, values={}){
  const aliases={...values,'$Version':version};
  return args.map(arg=>Object.hasOwn(aliases,arg)?aliases[arg]:arg);
}
let prdToken;
async function prepareDesign(client, selectedVersion){
  assert.equal(client,core);
  assert.equal(selectedVersion,version);
  const protocol='spec-evolution/1';
  const analyze={protocol,kind:'analyze'}, apply={protocol,kind:'apply'};
  const graph = () => ({
    nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
    tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] },
  });
  const add = (id, file, after_chunk, title, body) => ({
    id, action: "add", reason: userRequest, placement: { file, after_chunk },
    content: "<!-- @id:" + id + " -->\n## " + title + "\n" + body + "\n",
  });
  const discussionToken = (value) => {
    if (value.mode !== "discussion-context") throw new Error("Expected a real discussion token");
    return value.context_token;
  };
  const prdGraph = graph();
  prdGraph.nodes.set.push(
    { id: prd, file: prdFile, layer: "prd", role: "root", containing_chunk: null },
    { id: prd + ":report", file: prdFile, layer: "prd", role: "responsibility", containing_chunk: prd },
  );
  prdToken = discussionToken(readResult(await core.prd.create({ id: prd, evolution: { ...analyze, userRequest } })));
  readResult(await core.prd.create({ id: prd, contextToken: prdToken, evolution: { ...apply, userRequest, graph: prdGraph, decisions: [
    add(prd, prdFile, null, "Report scope", userRequest),
    add(prd + ":report", prdFile, prd, "Read the published report",
      "**用户故事:** 作为读者，我希望查看完整报告。\n\n### 验收标准\n1. WHEN 读取报告 THEN 系统 SHALL 返回完整 UTF-8 内容。"),
  ] } }));
  readResult(await core.prd.confirm());

  const fsdIntent = { id: fsd, file: fsdFile, parent: prd };
  const fsdGraph = graph();
  fsdGraph.nodes.set.push(
    { id: fsd, file: fsdFile, layer: "fsd", role: "root", containing_chunk: null },
    { id: responsibility, file: fsdFile, layer: "fsd", role: "responsibility", containing_chunk: fsd },
    { id: module, file: fsdFile, layer: "fsd", role: "test", containing_chunk: fsd },
  );
  fsdGraph.add.push({ src: prd, dst: fsd, rel: "derives" });
  fsdGraph.artifacts.set.push({ owner_chunk: module, target_file: moduleFile });
  const moduleCoverage = (unit_targets) => ({
    test_chunk: module, kind: "module", test_tdd_roots: [], subjects: [responsibility], child_tests: [], unit_targets,
    runs: [{ id: "module_report", scenario_chunk: module }],
  });
  fsdGraph.tests.set.push(moduleCoverage([]));
  const fsdToken = discussionToken(readResult(await core.fsd.create({ ...fsdIntent, evolution: analyze })));
  readResult(await core.fsd.create({ ...fsdIntent, contextToken: fsdToken, evolution: { ...apply, graph: fsdGraph, decisions: [
    add(fsd, fsdFile, null, "Report module", moduleBody + "\n\n### 对外接口\n"),
    add(responsibility, fsdFile, fsd, "Report file", design + "\n\n### 对外接口\n"),
    add(module, fsdFile, responsibility, "Module report TEST", "1. WHEN the report is published THEN " + moduleCriterion + "\n\n### 对外接口\n"),
  ] } }));
  readResult(await core.fsd.confirm());

  const tddIntent = { id: root, file: tddFile, parent: responsibility };
  const tddGraph = graph();
  tddGraph.nodes.set.push(
    { id: root, file: tddFile, layer: "tdd", role: "root", containing_chunk: null },
    { id: unit, file: tddFile, layer: "tdd", role: "test", containing_chunk: root },
  );
  tddGraph.add.push({ src: responsibility, dst: root, rel: "details" });
  tddGraph.artifacts.set.push({ owner_chunk: root, target_file: implementation }, { owner_chunk: unit, target_file: unitFile });
  tddGraph.tests.set.push({ test_chunk: unit, kind: "unit", test_tdd_roots: [], subjects: [root], child_tests: [], unit_targets: [],
    runs: [{ id: "unit_report", scenario_chunk: null }] }, moduleCoverage([unit]));
  const tddToken = discussionToken(readResult(await core.tdd.create({ ...tddIntent, evolution: analyze })));
  readResult(await core.tdd.create({ ...tddIntent, contextToken: tddToken, evolution: { ...apply, graph: tddGraph, decisions: [
    add(root, tddFile, null, "UTF-8 report implementation", design),
    add(unit, tddFile, root, "Report unit TEST", "1. WHEN the file is generated THEN check its complete bytes."),
  ] } }));
  return root;
}
function checkOwner(value,owner){
  assert.deepEqual([value.owner_chunk_id,value.owner_file,value.owner_kind,value.target_file,value.version],
    [owner.id,owner.file,owner.kind,owner.target,version],owner.id);
  if(owner.kind==='tdd-root')assert.equal(value.tdd_root,owner.id);
  else assert.ok(!Object.hasOwn(value,'tdd_root'),owner.id);
}
const checksum=text=>createHash('sha256').update(text).digest('hex');
const testedMetadata={tested_file:implementation,state:'loaded',sha256:checksum(report),bytes:Buffer.byteLength(report)};
function checkTested(body){
  const tested=body.split('\n\n## Current tested artifact\n\n');
  assert.equal(tested.length,2);
  const [observation,original]=tested[1].split('\n\n### Exact current tested content\n\n');
  assert.deepEqual(JSON.parse(observation),testedMetadata);
  assert.ok(original.startsWith(report+'\n\n## Current target artifact\n\n'));
  assert.ok(tested[0].includes(design));
}
const testProgram='import test from "node:test";\nimport assert from "node:assert/strict";\nimport fs from "node:fs";\ntest("report",()=>assert.equal(fs.readFileSync(new URL("../src/report.txt",import.meta.url),"utf8"),'+JSON.stringify(report)+'));\n';
function write(target,text){fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,text,'utf8');}
const memory=new Map();
const owners=[
  {id:root,file:tddFile,kind:'tdd-root',target:implementation,containing:null},
  {id:unit,file:tddFile,kind:'tdd-test',target:unitFile,containing:root},
  {id:module,file:fsdFile,kind:'fsd-test',target:moduleFile,containing:fsd},
];
const verified=await generateFileAndTests(core,version,prepareDesign,async delivery=>{
  const owner=owners.find(item=>item.target===delivery.target_file);
  checkOwner(delivery,owner);
  assert.equal(delivery.target_state,'absent');
  assert.ok(!Object.hasOwn(delivery,'bundle_path'));
  assert.ok(delivery.content.startsWith('# AIT source bundle'));
  if(owner.kind==='tdd-test')checkTested(delivery.content);
  if(owner.kind==='fsd-test'){
    assert.ok(delivery.content.includes(moduleBody));
    assert.ok(delivery.content.includes(moduleCriterion));
    assert.ok(!delivery.content.includes(design));
    assert.ok(!delivery.content.includes('## Current tested artifact'));
  }
  assert.equal(typeof delivery.generation_token,'string');
  assert.notEqual(delivery.generation_token,prdToken);
  write(owner.target,owner.kind==='tdd-root'?report:testProgram);
  memory.set(owner.id,delivery);
});
const graph=readResult(await core.graph.export({version}));
assert.deepEqual(readResult(cli(documented(graphArgs))),graph);
for(const owner of owners){
  const nodes=graph.specs.filter(node=>node.metadata.artifact_binding?.target===owner.target);
  assert.equal(nodes.length,1,owner.target);
  assert.equal(nodes[0].chunk_id,owner.id);
  assert.equal(nodes[0].file,owner.file);
  assert.equal(nodes[0].metadata.artifact_binding.owner,owner.id);
  assert.equal(nodes[0].metadata.containingChunk,owner.containing);
}
assert.deepEqual(readResult(await core.graph.query({version,target:root,direction:'in',rels:['details']})).edges
  .map(({src,dst,rel})=>({src,dst,rel})),[{src:responsibility,dst:root,rel:'details'}]);
const runs=readResult(await core.acceptance.show()).layered.required_runs;
for(const [id,owner] of [['unit_report',unit],['module_report',module]]){
  const run=runs.find(item=>item.id===id);
  assert.equal(run?.test_chunk,owner);
  assert.ok(!Object.hasOwn(run,'test_tdd_root'));
}
const rejected=await core.delivery.prepare({version,tddRootId:unit});
assert.equal(rejected.code,'USAGE_ERROR');
assert.equal((await core.delivery.prepare({version,tddRootId:root,ownerChunkId:unit})).code,'USAGE_ERROR');
assert.equal((await core.delivery.prepare({version,ownerChunkId:responsibility})).code,'SPEC_INVALID');
assert.equal(cli(['codegen','prepare',responsibility,'--version',version],1).code,'SPEC_INVALID');
const missing='[TDD]-documentation_missing';
assert.equal((await core.delivery.prepare({version,tddRootId:missing})).code,'TDD_NOT_FOUND');
assert.equal((await core.delivery.prepare({version,ownerChunkId:missing})).code,'MISSING_ENDPOINT');
assert.equal(cli(['codegen','prepare',missing,'--version',version],1).code,'MISSING_ENDPOINT');
assert.equal(cli(['codegen','prepare',unit,'--content-mode','bad','--version',version],1).code,'USAGE_ERROR');
assert.equal((await core.generation.registerReceipt({generationToken:prdToken})).code,'GENERATION_TOKEN_INVALID');
assert.equal(cli(['codegen','receipt','--generation-token',prdToken],1).code,'GENERATION_TOKEN_INVALID');
assert.deepEqual([...memory.keys()],[root,unit,module]);
assert.equal(new Set([...memory.values()].map(value=>value.generation_token)).size,3);
assert.equal(verified.passed,true);
assert.deepEqual(verified.findings,[]);
for(const owner of owners){
  const status=readResult(await core.generation.status({version,ownerChunkId:owner.id}));
  assert.equal(status.items.length,1);
  checkOwner({...status.items[0],version},owner);
  const generated=owner.kind==='tdd-root'?report:testProgram;
  assert.equal(status.items[0].receipt_present,true);
  assert.equal(status.items[0].receipt_artifact_sha256,checksum(generated));
  assert.deepEqual(status.items[0].findings,[]);
}

// A replacement delivery expires the earlier token for both ordinary and module files.
for(const owner of [owners[0],owners[2]]){
  const node=graph.specs.find(entry=>entry.metadata.artifact_binding?.target===owner.target);
  assert.equal(node?.chunk_id,owner.id);
  const replacement=readResult(cli(documented(prepareArgs,{'$owner.chunk_id':node.chunk_id})));
  checkOwner(replacement,owner);
  const earlier=memory.get(owner.id).generation_token;
  assert.notEqual(replacement.generation_token,earlier);
  assert.equal(cli(documented(receiptArgs,{'$delivery.generation_token':earlier}),1).code,'GENERATION_TOKEN_STALE');
  const receipt=readResult(cli(documented(receiptArgs,{'$delivery.generation_token':replacement.generation_token})));
  const expected=owner.kind==='tdd-root'?report:testProgram;
  checkOwner(receipt,owner);
  assert.equal(receipt.bundle_sha256,replacement.sha256);
  assert.equal(receipt.artifact_sha256,checksum(expected));
  assert.equal(fs.readFileSync(owner.target,'utf8'),expected);
}

// Read the same reference carrier through the Node and CLI routes before repairing its receipt.
const referenced=readResult(await core.delivery.prepare({version,ownerChunkId:unit,contentMode:'references'}));
const unitOwner=graph.specs.find(node=>node.chunk_id===unit&&node.metadata.artifact_binding?.owner===unit);
assert.ok(unitOwner);
const pointer=readResult(cli(documented(prepareArgs,{'$owner.chunk_id':unitOwner.chunk_id})));
checkOwner(pointer,owners[1]);
assert.ok(!Object.hasOwn(pointer,'target_state')&&!Object.hasOwn(pointer,'content'));
assert.equal(path.dirname(path.dirname(pointer.bundle_path)),fs.realpathSync(carriers));
const bytes=fs.readFileSync(pointer.bundle_path);
assert.equal(bytes.byteLength,pointer.bytes);
assert.equal(checksum(bytes),pointer.sha256);
assert.deepEqual(bytes,Buffer.from(referenced.content,'utf8'));
const encoded=JSON.parse(bytes.toString('utf8'));
assert.equal(encoded.mode,'generation-content-references');
const decoder=new TextDecoder('utf-8',{fatal:true});
const body=encoded.content_refs.map(ref=>decoder.decode(Buffer.from(encoded.texts[ref.text_index]).subarray(ref.start_byte,ref.end_byte))).join('');
checkTested(body);
assert.ok(body.endsWith(testProgram));
assert.equal((await core.generation.registerReceipt({generationToken:referenced.generation_token})).code,'GENERATION_TOKEN_STALE');
assert.notEqual(pointer.generation_token,referenced.generation_token);
assert.equal((await core.generation.registerReceipt({generationToken:pointer.generation_token,artifactAction:'delete'})).code,'GENERATION_INVALID');
assert.equal(cli(['codegen','receipt','--generation-token',pointer.generation_token,'--artifact-action','delete'],1).code,'GENERATION_INVALID');
write(unitFile,testProgram+'// CLI generation\n');
const receipt=readResult(cli(documented(receiptArgs,{'$delivery.generation_token':pointer.generation_token})));
checkOwner(receipt,owners[1]);
assert.equal(receipt.bundle_sha256,pointer.sha256);
assert.equal(receipt.artifact_sha256,checksum(testProgram+'// CLI generation\n'));

write(moduleFile,testProgram+'// stale module output\n');
const stale=readResult(cli(documented(verifyArgs)));
assert.deepEqual(stale,readResult(await core.generation.verifyReceipts({version})));
assert.equal(stale.enforcement,'report');
assert.equal(stale.passed,true);
assert.ok(stale.findings.some(finding=>finding.code==='GENERATION_ARTIFACT_CHANGED'));
for(const finding of stale.findings)checkOwner({...finding,version},owners[2]);
const repair=await generationRepairCandidates(core,version);
assert.equal(repair.passed,true);
assert.deepEqual(repair.deferred,[]);
assert.equal(repair.candidates.length,1);
checkOwner({...repair.candidates[0],version},owners[2]);
const repaired=await regenerateCandidate(core,version,repair.candidates[0],async delivery=>{
  checkOwner(delivery,owners[2]);
  assert.equal(delivery.target_state,'loaded');
  write(delivery.target_file,testProgram+'// repaired module output\n');
});
checkOwner(repaired,owners[2]);
assert.equal(repaired.artifact_sha256,checksum(testProgram+'// repaired module output\n'));
assert.equal(fs.readFileSync(implementation,'utf8'),report);
const final=readResult(cli(documented(verifyArgs)));
assert.equal(final.passed,true);
assert.deepEqual(final.findings,[]);
console.log('DOC_RESULT='+JSON.stringify(owners.map(({id,kind,target})=>({id,kind,target}))));`, 240_000);
    expect(observed).toEqual([
      { id: root, kind: "tdd-root", target: implementation },
      { id: unit, kind: "tdd-test", target: unitFile },
      { id: module, kind: "fsd-test", target: moduleFile },
    ]);
  }, 300_000);

});
}

registerDocumentationSuites();
