import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parse, stringify } from "yaml";
import { createCoreApi } from "../src/index.js";
import type { ApiResult, CoreApi, DocumentResult, GraphChanges, TestBinding } from "../src/index.js";
import { resolveProjectRoot } from "../src/foundation/root.js";
import { listVersions, projectContext } from "../src/api/read-models.js";
import { encodeIndexedGraph } from "../src/doc-model/schemas.js";
import { readSpecSnapshot } from "../src/specgraph/snapshot.js";
import { normalizeTargetFile } from "../src/new-model/validator.js";
import { bindSources, readRecords } from "../src/evidence/registry.js";
import type { Manifest } from "../src/evidence/registry.js";

// Documentation is an independently governed artifact. Only temporary fixtures
// below are written directly; the real project specification is always read-only.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "dist/src/bin.js");
const DOCS = ["docs/node-api.md", "docs/cli.md"] as const;
const temporary = new Set<string>();
let documentationTestTimedOut = false;
function assertDocumentationFixtureActive(): void {
  if (documentationTestTimedOut) throw new Error("Prior documentation timeout retained its original child and environment; later actions cannot replace them");
}
beforeEach(() => { assertDocumentationFixtureActive(); });
const initialCwd = process.cwd();
const isolatedEnvironmentKeys = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_COUNT", "GIT_TERMINAL_PROMPT", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
const initialEnvironment = new Map(isolatedEnvironmentKeys.map((key) => [key, process.env[key]]));
const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const source = (file: string): string => fs.readFileSync(path.join(ROOT, file), "utf8");

function document(file: typeof DOCS[number]): string {
  const bytes = fs.readFileSync(path.join(ROOT, file));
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

// The reference labels these fragments as using the bindings of another example.
// Join the fragments into one module and keep each shared import binding once.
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

function fixtureDirectory(): string {
  assertDocumentationFixtureActive();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ait-documentation-含空格-")), cwd = path.join(base, "project");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ait-dh-"));
  temporary.add(path.resolve(base)); temporary.add(path.resolve(home)); fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(home, "gitconfig"), "[user]\n\tname = Documentation Test\n\temail = docs@example.invalid\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n", "utf8");
  for (const key of isolatedEnvironmentKeys) delete process.env[key];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Documentation Test", GIT_AUTHOR_EMAIL: "docs@example.invalid", GIT_COMMITTER_NAME: "Documentation Test", GIT_COMMITTER_EMAIL: "docs@example.invalid" });
  fs.mkdirSync(path.join(cwd, "node_modules"));
  // Installed-package coverage belongs to dogfood.test.ts; this fixture still
  // resolves the documented bare import through the package's actual exports.
  fs.symlinkSync(ROOT, path.join(cwd, "node_modules/ait-core"), process.platform === "win32" ? "junction" : "dir");
  fs.mkdirSync(path.join(cwd, "scratch"));
  fs.writeFileSync(path.join(cwd, ".gitignore"), "project-docs/\nnode_modules/\nscratch/\n");
  execFileSync("git", ["init", "--initial-branch=main", "--template="], { cwd, windowsHide: true, stdio: "pipe" });
  execFileSync("git", ["add", "--", ".gitignore"], { cwd, windowsHide: true, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgSign=false", "commit", "-m", "isolated documentation infrastructure"], { cwd, windowsHide: true, stdio: "pipe" });
  expect(path.resolve(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", windowsHide: true }).trim()).toLowerCase()).toBe(cwd.toLowerCase());
  return cwd;
}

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

// Both the Vitest callers and the documented subprocesses use this initialized fixture.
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
  const index = JSON.parse(fs.readFileSync(indexFile, "utf8")) as { records: { id: string; sha256: string }[] };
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

// The complete host below only plans public DTOs and writes delivered artifacts.
// It never edits AIT specifications or invents a successful core result.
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
  it("keeps each UTF-8 reference owned by exactly one effective TDD with an FSD details parent", async () => {
    for (const file of DOCS) expect(document(file)).toMatch(/^# .+参考/m);
    const before = metadataBytes(ROOT), root = resolveProjectRoot(ROOT);
    const active = listVersions(root).versions.filter((version) => !version.merged);
    expect(active.length).toBeLessThanOrEqual(1);
    const result = await readSpecSnapshot({
      project: projectContext(root),
      version: active[0] === undefined ? { kind: "baseline" } : { kind: "version", id: active[0].version },
    });
    if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
    const snapshot = result.data;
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
  });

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
    const config = ts.readConfigFile(path.join(ROOT, "tsconfig.json"), ts.sys.readFile), options = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT).options;
    const virtual = new Map(standalone.map((example, index) => [path.join(ROOT, "tests", `documentation-example-${index}.mts`), example]));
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
      virtual.set(path.join(ROOT, "tests", `documentation-reference-${index}.mts`), index === 0 ? types + rootTokenOverloads : types);
    }
    virtual.set(path.join(ROOT, "tests", "documentation-public-root-token.mts"), 'import type { CoreApi } from "ait-core";\n' + rootTokenOverloads);
    const host = ts.createCompilerHost(options), read = host.readFile.bind(host), exists = host.fileExists.bind(host);
    host.readFile = (file) => virtual.get(path.normalize(file)) ?? read(file); host.fileExists = (file) => virtual.has(path.normalize(file)) || exists(file);
    host.getSourceFile = (file, version) => { const text = host.readFile(file); return text === undefined ? undefined : ts.createSourceFile(file, text, version, true); };
    const program = ts.createProgram([...virtual.keys()], { ...options, noEmit: true }, host), diagnostics = ts.getPreEmitDiagnostics(program);
    expect(ts.formatDiagnosticsWithColorAndContext(diagnostics, { getCanonicalFileName: (file) => file, getCurrentDirectory: () => ROOT, getNewLine: () => "\n" })).toBe("");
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
    // Convert the full final round together so the legacy archive retains every execution ID.
    const archivedPayloads = new Map(acceptance.evidence.map((item) => {
      const original = ledger.records.find((record) => record.id === item.evidence_id);
      if (original === undefined) throw new Error("Missing acceptance execution " + item.evidence_id);
      const carrier = JSON.parse(Buffer.from(original.payload).toString("utf8")) as {
        schema: string;
        evidence: { id: string; runId: string; logRef: string | null };
        command: object;
        materialFingerprint: string;
      };
      expect(Object.keys(carrier).sort()).toEqual(["command", "evidence", "materialFingerprint", "schema"]);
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
    const { cwd, core } = await initialized();
    const version = "v0.48", protocol = "spec-evolution/1" as const;
    const analyze = { protocol, kind: "analyze" as const };
    const apply = { protocol, kind: "apply" as const };
    const prd = "[PRD]-documentation", fsd = "[FSD]-documentation", responsibility = fsd + ":report";
    const root = "[TDD]-documentation_report", unit = root + ":TEST", module = fsd + ":TEST";
    const prdFile = `prd/${prd}.md`, fsdFile = `fsd/${fsd}.md`, tddFile = `tdd/${root}.md`;
    const implementation = "src/report.txt", unitFile = "tests/report.unit.mjs", moduleFile = "tests/report.module.mjs";
    const userRequest = "生成并独立验证报告：雪🌏";
    const report = "报告：雪🌏\n";
    const design = "Write the complete report as UTF-8 with one LF.";
    const moduleCriterion = "Check the module's public report bytes from an independent process.";
    const graph = (): GraphChanges => ({
      nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
      tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] },
    });
    const add = (id: string, file: string, after_chunk: string | null, title: string, body: string) => ({
      id, action: "add" as const, reason: userRequest, placement: { file, after_chunk },
      content: `<!-- @id:${id} -->\n## ${title}\n${body}\n`,
    });
    const discussionToken = (value: DocumentResult): string => {
      if (value.mode !== "discussion-context") throw new Error("Expected a real discussion token");
      return value.context_token;
    };
    expect(unwrap(await core.version.create({ version })).graph_schema).toBe("ait-specgraph/2");
    const prdGraph = graph();
    prdGraph.nodes.set.push(
      { id: prd, file: prdFile, layer: "prd", role: "root", containing_chunk: null },
      { id: prd + ":report", file: prdFile, layer: "prd", role: "responsibility", containing_chunk: prd },
    );
    const prdToken = discussionToken(unwrap(await core.prd.create({ id: prd, evolution: { ...analyze, userRequest } })));
    unwrap(await core.prd.create({ id: prd, contextToken: prdToken, evolution: { ...apply, userRequest, graph: prdGraph, decisions: [
      add(prd, prdFile, null, "Report scope", userRequest),
      add(prd + ":report", prdFile, prd, "Read the published report",
        "**用户故事:** 作为读者，我希望查看完整报告。\n\n### 验收标准\n1. WHEN 读取报告 THEN 系统 SHALL 返回完整 UTF-8 内容。"),
    ] } }));
    unwrap(await core.prd.confirm());

    const fsdIntent = { id: fsd, file: fsdFile, parent: prd };
    const fsdGraph = graph();
    fsdGraph.nodes.set.push(
      { id: fsd, file: fsdFile, layer: "fsd", role: "root", containing_chunk: null },
      { id: responsibility, file: fsdFile, layer: "fsd", role: "responsibility", containing_chunk: fsd },
      { id: module, file: fsdFile, layer: "fsd", role: "test", containing_chunk: fsd },
    );
    fsdGraph.add.push({ src: prd, dst: fsd, rel: "derives" });
    fsdGraph.artifacts.set.push({ owner_chunk: module, target_file: moduleFile });
    const moduleCoverage = (unit_targets: string[]): TestBinding => ({
      test_chunk: module, kind: "module", test_tdd_roots: [], subjects: [responsibility], child_tests: [], unit_targets,
      runs: [{ id: "module_report", scenario_chunk: module }],
    });
    fsdGraph.tests.set.push(moduleCoverage([]));
    const fsdToken = discussionToken(unwrap(await core.fsd.create({ ...fsdIntent, evolution: analyze })));
    unwrap(await core.fsd.create({ ...fsdIntent, contextToken: fsdToken, evolution: { ...apply, graph: fsdGraph, decisions: [
      add(fsd, fsdFile, null, "Report module", "Publish the documented report.\n\n### 对外接口\n"),
      add(responsibility, fsdFile, fsd, "Report file", design + "\n\n### 对外接口\n"),
      add(module, fsdFile, responsibility, "Module report TEST", `1. WHEN the report is published THEN ${moduleCriterion}\n\n### 对外接口\n`),
    ] } }));
    unwrap(await core.fsd.confirm());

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
    const tddToken = discussionToken(unwrap(await core.tdd.create({ ...tddIntent, evolution: analyze })));
    unwrap(await core.tdd.create({ ...tddIntent, contextToken: tddToken, evolution: { ...apply, graph: tddGraph, decisions: [
      add(root, tddFile, null, "UTF-8 report implementation", design),
      add(unit, tddFile, root, "Report unit TEST", "1. WHEN the file is generated THEN check its complete bytes."),
    ] } }));
    unwrap(await core.tdd.confirm());

    const nodeExample = withDocumentedImports(
      exampleContaining("export async function applyPrdRevision("),
      exampleContaining("export async function generateFileAndTests("),
      exampleContaining("export async function generationRepairCandidates("),
    );
    const cliExamples = fences(document(DOCS[1])).filter((fence) => fence.language === "powershell" && fence.text.includes("$ownerGraph"));
    expect(cliExamples).toHaveLength(1);
    const cliExample = cliExamples[0]!;
    expect(cliExample.text).toMatch(/'specgraph', 'export', '--version', \$Version/u);
    expect(cliExample.text).toMatch(/'codegen', 'prepare', \$owner\.chunk_id, '--version', \$Version, '--content-mode', 'references'/u);
    expect(cliExample.text).toMatch(/'codegen', 'receipt', '--generation-token', \$delivery\.generation_token/u);
    expect(cliExample.text).toMatch(/'codegen', 'verify', '--version', \$Version/u);
    const carriers = path.join(path.dirname(cwd), "delivery-carriers");
    fs.mkdirSync(carriers);
    const fixture = { version, prdToken, root, unit, module, fsd, responsibility, tddFile, fsdFile,
      implementation, unitFile, moduleFile, report, design, moduleCriterion, bin: BIN, carriers };
    const observed = await executeExample(cwd, nodeExample, `const fixture = ${JSON.stringify(fixture)};\n` + String.raw`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createCoreApi } from 'ait-core';
const {version,prdToken,root,unit,module,fsd,responsibility,tddFile,fsdFile,implementation,unitFile,moduleFile,report,design,moduleCriterion,bin,carriers}=fixture;
const core=createCoreApi();
function cli(args,status=0){
  const result=spawnSync(process.execPath,[bin,...args],{encoding:'utf8',windowsHide:true,timeout:45000,
    env:{...process.env,TEMP:carriers,TMP:carriers,TMPDIR:carriers}});
  assert.ifError(result.error);
  assert.equal(result.status,status,result.stdout+result.stderr);
  return JSON.parse(result.stdout);
}
const graph=readResult(await core.graph.export({version}));
assert.deepEqual(readResult(cli(['specgraph','export','--version',version])),graph);
const owners=[
  {id:root,file:tddFile,kind:'tdd-root',target:implementation,containing:null},
  {id:unit,file:tddFile,kind:'tdd-test',target:unitFile,containing:root},
  {id:module,file:fsdFile,kind:'fsd-test',target:moduleFile,containing:fsd},
];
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
const missing=root+':missing';
assert.equal((await core.delivery.prepare({version,tddRootId:missing})).code,'TDD_NOT_FOUND');
assert.equal((await core.delivery.prepare({version,ownerChunkId:missing})).code,'MISSING_ENDPOINT');
assert.equal(cli(['codegen','prepare',missing,'--version',version],1).code,'MISSING_ENDPOINT');
assert.equal(cli(['codegen','prepare',unit,'--content-mode','bad','--version',version],1).code,'USAGE_ERROR');
assert.equal((await core.generation.registerReceipt({generationToken:prdToken})).code,'GENERATION_INVALID');
assert.equal(cli(['codegen','receipt','--generation-token',prdToken],1).code,'GENERATION_INVALID');
function checkOwner(value,owner){
  assert.deepEqual([value.owner_chunk_id,value.owner_file,value.owner_kind,value.target_file,value.version],
    [owner.id,owner.file,owner.kind,owner.target,version],owner.id);
  if(owner.kind==='tdd-root')assert.equal(value.tdd_root,owner.id);
  else assert.ok(!Object.hasOwn(value,'tdd_root'),owner.id);
}
const checksum=text=>createHash('sha256').update(text).digest('hex');
const pendingFiles=owners.filter(owner=>owner.kind!=='tdd-test').map(owner=>{
  const pointer=readResult(cli(['codegen','prepare',owner.id,'--version',version]));
  checkOwner(pointer,owner);
  assert.equal(path.dirname(path.dirname(pointer.bundle_path)),fs.realpathSync(carriers));
  const bytes=fs.readFileSync(pointer.bundle_path);
  assert.equal(bytes.byteLength,pointer.bytes);
  assert.equal(checksum(bytes),pointer.sha256);
  assert.ok(bytes.toString('utf8').startsWith('# AIT source bundle'));
  return pointer;
});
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
const verified=await generateFileAndTests(core,version,root,async delivery=>{
  const owner=owners.find(item=>item.target===delivery.target_file);
  checkOwner(delivery,owner);
  assert.equal(delivery.target_state,'absent');
  assert.ok(!Object.hasOwn(delivery,'bundle_path'));
  assert.ok(delivery.content.startsWith('# AIT source bundle'));
  if(owner.kind==='tdd-test')checkTested(delivery.content);
  if(owner.kind==='fsd-test')assert.ok(delivery.content.includes(moduleCriterion));
  assert.equal(typeof delivery.generation_token,'string');
  assert.notEqual(delivery.generation_token,prdToken);
  write(owner.target,owner.kind==='tdd-root'?report:testProgram);
  memory.set(owner.id,delivery);
});
assert.deepEqual([...memory.keys()],[root,unit,module]);
assert.equal(new Set([...memory.values()].map(value=>value.generation_token)).size,3);
for(const pointer of pendingFiles){
  assert.notEqual(memory.get(pointer.owner_chunk_id).generation_token,pointer.generation_token);
  assert.equal(cli(['codegen','receipt','--generation-token',pointer.generation_token],1).code,'STALE_INPUT');
}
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

// Read the same reference carrier through the Node and CLI routes before repairing its receipt.
const referenced=readResult(await core.delivery.prepare({version,ownerChunkId:unit,contentMode:'references'}));
const pointer=readResult(cli(['codegen','prepare',unit,'--version',version,'--content-mode','references']));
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
assert.equal((await core.generation.registerReceipt({generationToken:referenced.generation_token})).code,'STALE_INPUT');
assert.notEqual(pointer.generation_token,referenced.generation_token);
assert.equal((await core.generation.registerReceipt({generationToken:pointer.generation_token,artifactAction:'delete'})).code,'GENERATION_INVALID');
assert.equal(cli(['codegen','receipt','--generation-token',pointer.generation_token,'--artifact-action','delete'],1).code,'GENERATION_INVALID');
write(unitFile,testProgram+'// CLI generation\n');
const receipt=readResult(cli(['codegen','receipt','--generation-token',pointer.generation_token]));
checkOwner(receipt,owners[1]);
assert.equal(receipt.bundle_sha256,pointer.sha256);
assert.equal(receipt.artifact_sha256,checksum(testProgram+'// CLI generation\n'));

write(moduleFile,testProgram+'// stale module output\n');
const stale=readResult(cli(['codegen','verify','--version',version]));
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
const final=readResult(cli(['codegen','verify','--version',version]));
assert.equal(final.passed,true);
assert.deepEqual(final.findings,[]);
console.log('DOC_RESULT='+JSON.stringify(owners.map(({id,kind,target})=>({id,kind,target}))));`, 240_000);
    expect(observed).toEqual([
      { id: root, kind: "tdd-root", target: implementation },
      { id: unit, kind: "tdd-test", target: unitFile },
      { id: module, kind: "fsd-test", target: moduleFile },
    ]);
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

describe("quality_docs_tests", () => {
  it("uses an OS temp Git boundary with independent HOME and observes rejected inputs without formal writes", async () => {
    const { cwd, core } = await initialized(), before = metadataBytes(cwd), gitBefore = repositoryBytes(cwd);
    const relative = path.relative(ROOT, cwd);
    expect(path.isAbsolute(relative) || relative.startsWith("..")).toBe(true); expect(path.resolve(process.env.HOME!)).not.toBe(path.resolve(initialEnvironment.get("HOME") ?? ROOT));
    const failed = await Reflect.apply(core.prd.create, core.prd, [{ id: "[PRD]-x", unapproved: true }]); expect(failed).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(metadataBytes(cwd)).toEqual(before);
    expect(repositoryBytes(cwd)).toEqual(gitBefore);
  }, 120_000);
});

describe("unit_package_readme", () => {
  it("keeps existing README local links, source/tarball entry instructions and authentication boundaries readable", () => {
    const readme = source("README.md");
    for (const match of readme.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) if (!/^(?:https?:|#)/.test(match[1]!)) expect(fs.existsSync(path.resolve(ROOT, match[1]!.split("#")[0]!)), match[1]).toBe(true);
    expect(readme).toMatch(/npm|tarball/); expect(readme).toMatch(/clone/); expect(readme).toMatch(/credential|凭据/);
    expect(readme).not.toMatch(/password:\s*['"][^'"]+['"]/);
    expect(readme).toMatch(/完整 PRD/u);
    const quickstart = readme.split(/\r?\n### 第二轮迭代[^\n]*\n/u)[1]?.split(/\r?\n### /u)[0] ?? "";
    expect(quickstart).toMatch(/graph\.export\(\)[\s\S]*graph\.export\(\{ version: opened\.version \}\)/u);
    expect(quickstart).toMatch(/'specgraph', 'export'[\s\S]*'--version', \$opened\.version/u);
    expect(quickstart).toContain("userRequest");
    expect(readme).toMatch(/before_hash[^\n]*可省略[^\n]*真实旧摘要/u);
    expect(readme).toMatch(/同一入口[^\n]*代码未变[^\n]*补验[^\n]*证据 ID 与起止时间沿用[^\n]*全量新轮次/u);
    const delivery = readme.split(/\r?\n### 交付、生成与回执\r?\n/u)[1]?.split(/\r?\n### /u)[0] ?? "";
    expect(delivery).toMatch(/artifact_binding\.owner[^\n]*chunk_id[^\n]*artifact_binding\.target[^\n]*containingChunk/u);
    expect(delivery).toMatch(/tdd-test[^\n]*TDD 全文[^\n]*现有代码[^\n]*现有单测文件内容/u);
    expect(delivery).toMatch(/tested_file[^\n]*只读[^\n]*absent/u);
    expect(delivery).toMatch(/tddRootId[^\n]*旧图[^\n]*ownerChunkId[^\n]*三类属主/u);
    expect(readme).toMatch(/source_graph_schema:"ait-specgraph\/1"[^\n]*target_graph_schema:"ait-specgraph\/2"[^\n]*target_owner_chunk/u);
  });
});

function ordinaryDocumentationDecisions(file: typeof DOCS[number]): void {
  const tree = ts.createSourceFile(file, referenceTypes(file), ts.ScriptTarget.Latest, true);
  const decision = tree.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === "Decision");
  if (decision === undefined || !ts.isTypeAliasDeclaration(decision)) throw new Error(`${file} lacks its ordinary Decision declaration`);
  const members = new Map<string, ts.PropertySignature[]>();
  const visit = (node: ts.Node): void => {
    if (ts.isTypeLiteralNode(node)) {
      const fields = node.members.filter(ts.isPropertySignature);
      const action = fields.find((field) => propertyName(field.name) === "action")?.type;
      if (action !== undefined) {
        expect(ts.isLiteralTypeNode(action)).toBe(true);
        members.set(action.getText(tree).replace(/["']/g, ""), fields);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(decision.type);
  expect([...members.keys()].sort()).toEqual(["add", "modify"]);
  const field = (branch: string, name: string) => members.get(branch)!.find((member) => propertyName(member.name) === name);
  expect(field("add", "placement")?.getText(tree)).toMatch(/^placement:\s*Placement/u);
  expect(field("add", "before_hash")).toBeUndefined();
  expect(field("modify", "before_hash")?.getText(tree)).toMatch(/^before_hash\?:\s*string/u);
  for (const action of ["add", "modify"]) expect(field(action, "content")?.getText(tree)).toMatch(/^content:\s*string/u);
}

function documentedMethodRows(file: typeof DOCS[number], method: string): string[][] {
  const lines = document(file).split("\n");
  const heading = "### `" + method + "`";
  const start = lines.indexOf(heading);
  expect(start, file + " has a dedicated entry for " + method).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, index) => index > start && /^#{2,3} /u.test(line));
  return trackedDocumentationTables(lines.slice(start + 1, end < 0 ? undefined : end).join("\n")).flat();
}

function documentedMethodRow(file: typeof DOCS[number], method: string, label: string): string {
  const rows = documentedMethodRows(file, method).filter((row) => trackedDocumentationField(row[0] ?? "") === label);
  expect(rows, method + " documents " + label + " in its own table").toHaveLength(1);
  return rows[0]!.slice(1).join(" ").replaceAll("`", "");
}

function checkDocumentedLayerConfirmations(file: typeof DOCS[number], node: boolean): void {
  for (const layer of ["prd", "fsd", "tdd"]) {
    const method = node ? "core." + layer + ".confirm" : layer + " confirm";
    const result = documentedMethodRow(file, method, node ? "返回分支" : "成功data");
    expect(result).toMatch(/confirmed_batches\?:\s*string\[\]/u);
    expect(result).toMatch(/普通[^。]*确认[^。]*confirmed_batches|confirmed_batches[^。]*普通[^。]*确认/u);
    expect(result).toMatch(/按生效顺序[^。]*(?:批次 ID|变更批次)/u);
    expect(result).toMatch(/(?:无|没有)[^。]*\[\]/u);
    expect(result).toMatch(/兼容[^。]*可(?:以)?省略/u);
    if (layer === "fsd") expect(result).toMatch(node ? /reviewContext=true[^；。]*confirmed_batches/u : /--review-context[^。]*无批次字段/u);
  }
}

describe("unit_api_docs", () => {
  it("documents confirmed design batches, their complete downstream source and final confirmation scheduling in each method table", () => {
    const file = DOCS[0];
    checkDocumentedLayerConfirmations(file, true);
    expect(documentedMethodRow(file, "core.delivery.prepare", "调用与缺省语义")).toMatch(/tddRootId.*ownerChunkId.*恰选一个.*memory.*inline/u);
    expect(documentedMethodRow(file, "core.delivery.prepare", "测试输入与写入范围")).toMatch(/containingChunk.*TDD.*Current tested artifact.*tested_file.*Current target artifact/u);
    expect(documentedMethodRow(file, "core.generation.registerReceipt", "TypeScript 结果")).toMatch(/generation_token.*tdd_root.*string.*string.*通用联合/u);
    const sources = [
      ["core.fsd.create", /根模块[^。]*已确认 PRD/u],
      ["core.fsd.decompose", /子模块[^。]*上层来源/u],
      ["core.tdd.create", /当前文件设计[^。]*已确认 FSD/u],
    ] as const;
    for (const [method, selection] of sources) {
      const row = documentedMethodRow(file, method, "evolution.upstream_changes");
      for (const requirement of [selection, /普通 analyze[^。]*\[\]/u, /历史兼容[^。]*迁移[^。]*originId[^。]*可省略/u,
        /batch_id\s*:\s*string[^。]*(?:上层确认|confirmed_batches|变更批次)/u,
        /source_id\s*:\s*string[^。]*稳定[^。]*chunk\s*ID/u,
        /source_revision:string[^。]*revision:string[^。]*前、后修订/u,
        /target_ids:string\[\][^。]*当前文件[^。]*reasons:string\[\][^。]*去重[^。]*原因/u,
        /before、after[^。]*string \| null[^。]*完整[^。]*chunk 正文[^。]*null/u,
        /多条路径[^。]*合并原因[^。]*不同确认[^。]*分别保留/u]) expect(row, method).toMatch(requirement);
    }
    const schedule = documentedMethodRow(file, "core.version.confirm", "TEST 调度");
    expect(schedule).toMatch(/物理 CPU 核心总数[^。]*同时运行[^。]*上限/u);
    expect(schedule).toMatch(/after[^。]*前置[^。]*通过/u);
    expect(schedule).toMatch(/失败或超时[^。]*阻断依赖分支[^。]*not_run[^。]*reason[^。]*其他就绪分支继续/u);
    const result = documentedMethodRow(file, "core.version.confirm", "acceptance");
    expect(result).toMatch(/layered\.evidence[^。]*计划顺序[^。]*run_id/u);
    expect(result).toMatch(/同轮补验[^。]*evidence_id[^。]*started_at[^。]*finished_at[^。]*新证据/u);
  });
  it("describes exact public unions, capability checks and complete requirement sources", () => {
    const text = document(DOCS[0]);
    expect([...text.matchAll(/^### `core\./gm)]).toHaveLength(47);
    for (const term of ["required_decisions", "before_hash", "required_runs", "original_request", "TRANSPORT_RESULT_UNKNOWN", "before_interfaces", "before_dependency_uses", "publication_details", "spec-evolution/1", "InterfaceReviewSubmission", "GitCredentialRequest.attempt"]) expect(text).toContain(term);
    const delivery = /^### `core\.delivery\.prepare`\n([\s\S]*?)(?=^### |^## |$(?![\s\S]))/mu.exec(text);
    expect(delivery, "the delivery reference defines its nullable version result").not.toBeNull();
    const versions = trackedDocumentationTables(delivery![1]!).flat().filter((row) => trackedDocumentationField(row[0] ?? "") === "data.version");
    expect(versions).toHaveLength(1);
    expect(versions[0]![1]!.replaceAll("`", "").replace(/\s+/gu, "")).toBe("string|null");
    expect(versions[0]![2]).toMatch(/memory/u); expect(versions[0]![2]).toMatch(/file/u);
    expect(versions[0]!.slice(3).join(" ")).toMatch(/null[^\n]*基线|基线[^\n]*null/u);
    expect(text).not.toMatch(/from ['"](?:\.\.?\/|.*contracts\.js)/);
    expect(nodeExamples().some((example) => example.includes("export async function twoRounds"))).toBe(true);
    const prd = exampleContaining("export async function applyPrdRevision(");
    expect(prd).toMatch(/kind:\s*"analyze", userRequest/u);
    expect(prd).toMatch(/await decide\(\{ \.\.\.discussed, evolution: discussed\.evolution \}\)/u);
    expect(prd).toMatch(/contextToken:\s*discussed\.context_token/u);
    expect(prd).toMatch(/decisions:\s*change === null \? \[\] : \[change\]/u);
    ordinaryDocumentationDecisions(DOCS[0]);
    for (const method of ["core.prd.create", "core.fsd.create", "core.fsd.decompose", "core.tdd.create"]) {
      const mode = documentedMethodRow(DOCS[0], method, "evolution.contentMode");
      expect(mode).toMatch(/仅 analyze[^。]*默认.*inline/u);
      expect(mode).toMatch(/apply[^。]*USAGE_ERROR/u);
      expect(documentedMethodRow(DOCS[0], method, "discussion-context-references")).toMatch(/texts.*background_refs.*content_ref/u);
    }
    expect(documentedMethodRow(DOCS[0], "core.version.inspect", "evolution.pending[].targets")).toMatch(/blocked_by.*source_id.*confirmation_id.*batch_id/u);
    expect(documentedMethodRow(DOCS[0], "core.graph.export", "调用与缺省语义")).toMatch(/正式基线.*完整有效图.*空增量.*继承/u);
    expect(documentedMethodRow(DOCS[0], "core.delivery.prepare", "input.contentMode")).toMatch(/默认.*inline.*references/u);
    for (const capability of ["chunk_readiness", "context_references", "direct_test_artifacts"]) {
      expect(documentedMethodRow(DOCS[0], "core.governance.getPolicy", "data.capabilities." + capability)).toMatch(/1.*可省略/u);
    }
    expect(text).toMatch(/data\.by_action[^\n]*当前普通写入仅计 `add`、`modify`[^\n]*历史 `add`、`modify`、`delete`、`keep`/u);
    const final = text.split("### `core.version.confirm`")[1]!.split("### `core.version.merge`")[0]!;
    expect(final).toMatch(/同轮补验[^\n]*evidence_id[^\n]*started_at[^\n]*finished_at/u);
    expect(final).toMatch(/再次调用[^\n]*开启新轮[^\n]*全部必需 run/u);
    expect(text).toMatch(/log_ref[^\n]*null/u);
    expect(nodeExamples().join("\n")).not.toMatch(/as any|skipContext|\.meta\//);
    const inspect = text.split("### `core.version.inspect`")[1]?.split("### ")[0];
    expect(inspect).toMatch(/recovery[^\n]*历史只读摘要/u);
  });
});

describe("unit_cli_docs", () => {
  it("documents the CLI carriers and exact confirmed source fields where consumers use them", () => {
    const file = DOCS[1];
    checkDocumentedLayerConfirmations(file, false);
    for (const command of ["prd create", "fsd create", "fsd decompose", "tdd create"]) {
      const mode = documentedMethodRow(file, command, "analyze JSON 的 contentMode");
      expect(mode).toMatch(/默认.*inline.*references/u);
      expect(mode).toMatch(/apply[^。]*USAGE_ERROR/u);
      expect(documentedMethodRow(file, command, "references 成功结果")).toMatch(/texts.*background_refs.*content_ref/u);
    }
    expect(documentedMethodRow(file, "version status", "pending[].targets")).toMatch(/ready.*blocked.*blocked_by.*source_id.*confirmation_id.*batch_id/u);
    const capabilities = documentedMethodRow(file, "version status", "--capabilities 的能力位");
    expect(capabilities).toMatch(/chunk_readiness\?:1.*context_references\?:1.*direct_test_artifacts\?:1/u);
    expect(documentedMethodRow(file, "specgraph export", "--version <v>")).toMatch(/正式基线.*完整有效图.*继承/u);
    expect(documentedMethodRow(file, "codegen prepare", "--content-mode <inline|references>")).toMatch(/默认.*inline.*references.*重复.*USAGE_ERROR/u);
    expect(documentedMethodRow(file, "codegen prepare", "文件载体")).toMatch(/content_refs.*UTF-8.*bytes.*sha256/u);
    expect(documentedMethodRow(file, "codegen prepare", "<ownerChunkId>")).toMatch(/specgraph export.*普通 TDD 根.*FSD 模块 TEST.*TDD 单测 TEST/u);
    expect(documentedMethodRow(file, "codegen prepare", "/2 直接 TEST")).toMatch(/owner_chunk_id.*owner_file.*owner_kind.*fsd-test.*tdd-test.*省略.*tdd_root/u);
    expect(documentedMethodRow(file, "codegen prepare", "原图 TDD")).toMatch(/tdd_root.*原版实际文件属主.*省略.*owner_\*/u);
    expect(documentedMethodRow(file, "codegen receipt", "--generation-token <token>")).toMatch(/必填字符串.*本次成功 prepare.*data\.generation_token/u);
    for (const [method, selection] of [["fsd create", /已确认 PRD[^。]*图关系/u],
      ["fsd decompose", /父职责[^。]*模块树[^。]*已确认 PRD/u],
      ["tdd create", /已确认 FSD[^。]*模块 TEST/u]] as const) {
      const row = documentedMethodRow(file, method, "普通 analyze 的上游来源");
      expect(row, method).toMatch(/data\.evolution\.upstream_changes 必有/u);
      expect(row, method).toMatch(selection);
      expect(row, method).toMatch(/无相关[^。]*\[\]/u);
      if (method !== "fsd create") expect(row).toContain("[fsd create](#fsd-create)");
      const rows = documentedMethodRows(file, method);
      expect(rows.some(([label]) => label?.includes("--evolution-file")), method).toBe(true);
      expect(rows.some(([label]) => label?.includes("--context-token")), method).toBe(true);
    }
    const fields = [
      ["batch_id / source_id", [/均为\s+string/u, /batch_id[^。]*(?:确认|变更批次)/u,
        /confirmed_batches/u, /source_id[^。]*稳定[^。]*ID/u]],
      ["source_revision / revision", [/均为 string[^。]*前后的来源修订/u]],
      ["target_ids / reasons", [/均为 string\[\][^。]*。[^。]*当前文件[^。]*责任 ID[^。]*去重[^。]*原因/u]],
      ["before / after", [/string \| null[^。]*完整源 chunk 正文/u, /before_ref[^。]*after_ref[^。]*TextRef \| null/u, /null[^。]*不存在[^。]*零长度/u]],
    ] as const;
    for (const [field, semantics] of fields) {
      const row = documentedMethodRow(file, "fsd create", field);
      for (const pattern of semantics) expect(row, field).toMatch(pattern);
    }
    const batchExample = fences(document(file)).find((fence) =>
      fence.language === "powershell" && fence.text.includes(".evolution.upstream_changes") && fence.text.includes(".confirmed_batches"));
    expect(batchExample, "the executable CLI example consumes the returned batch IDs").toBeDefined();
    expect(batchExample!.text.match(/\$_\.batch_id\s+-cin\s+\$\w+\.confirmed_batches/gu)).toHaveLength(2);
    const scope = documentedMethodRow(file, "fsd create", "普通 analyze 的上游来源");
    expect(scope).toMatch(/多条路径[^。]*去重[^。]*。[^。]*不同确认[^。]*保留/u);
    expect(scope).toMatch(/历史兼容[^。]*迁移原来源[^。]*允许省略/u);
    const schedule = documentedMethodRow(file, "version confirm", "最终确认调度");
    expect(schedule).toMatch(/物理 CPU 核心总数[^。]*限制同时运行/u);
    expect(schedule).toMatch(/前置[^。]*after[^。]*有效通过/u);
    expect(schedule).toMatch(/失败或超时[^。]*阻断[^。]*not_run[^。]*其他就绪分支继续/u);
    expect(documentedMethodRow(file, "version confirm", "逐项结果")).toMatch(/run_id[^。]*layered\.evidence[^。]*计划顺序/u);
  });
  it("describes actual CLI-only JSON carriers, review, delete, effect and summary boundaries", () => {
    const text = document(DOCS[1]);
    for (const term of ["--evolution-file", "--migration-file", "--review-file", "--review-context", "--plan-file", "--rollback-file", "--include-review-context", "--artifact-action delete", "expected-fingerprint", "stdout", "stderr", "baseline-summary"]) expect(text).toContain(term);
    const scripts = fences(text).filter((fence) => fence.language === "powershell" && fence.text.includes("function Apply-Spec")); expect(scripts).toHaveLength(1);
    expect(scripts[0]!.text).not.toMatch(/import.*ait-core|createCoreApi|\.meta[/\\].*Set-Content/);
    expect(scripts[0]!.text).toContain("$context.context_token"); expect(scripts[0]!.text).toContain("$delivery.generation_token");
    ordinaryDocumentationDecisions(DOCS[1]);
    const modify = fences(text).find((fence) => fence.language === "powershell" && fence.text.includes("$prior[0].id"));
    expect(modify?.text).toMatch(/id=\$prior\[0\]\.id; action='modify'/u);
    expect(modify?.text).not.toContain("before_hash");
    expect(text).toMatch(/同轮补验[^\n]*evidence_id[^\n]*started_at[^\n]*finished_at/u);
    expect(text).toMatch(/首次确认[^\n]*全量开始[^\n]*再次确认[^\n]*全量开始/u);
    expect(text).toMatch(/无正文或图差异[^\n]*written\.chunks[^\n]*为空/u);
    expect(text).toMatch(/仅边变更时[^\n]*decisions:\[\][^\n]*specgraph query/u);
    const examples = fences(text);
    const analyze = examples.find((fence) => fence.language === "json" && fence.text.includes('"kind":"analyze","userRequest"'));
    const analyzed: unknown = JSON.parse(analyze?.text ?? "null");
    expect(analyzed).toEqual({ protocol: "spec-evolution/1", kind: "analyze", userRequest: expect.stringMatching(/^[^:[\]]+。$/u) });
    const addition = examples.find((fence) => fence.language === "powershell" && /action='add'/.test(fence.text));
    expect(addition?.text).toMatch(/placement=\s*@\{file=\$scope\.file;\s*after_chunk=\$scope\.root_id/u);
    expect(addition?.text).toMatch(/nodes\.set/u);
    expect(text).toMatch(/log_ref[^\n]*null/u);
  });
});

// These short checks consume the public reference as types, tables and a
// source-to-analyze-to-apply data flow. They never execute a lifecycle or treat
// text/typechecking as proof of original-source authority or completed reuse.
function trackedDocumentationTables(text: string): string[][][] {
  const tables: string[][][] = [];
  let rows: string[][] = [];
  for (const line of [...text.split("\n"), ""]) {
    if (/^\|.*\|\s*$/u.test(line)) {
      const cells = line.slice(1, line.lastIndexOf("|")).split(/(?<!\\)\|/u).map((cell) => cell.trim().replaceAll("\\|", "|"));
      if (!cells.every((cell) => /^:?-+:?$/u.test(cell))) rows.push(cells);
    } else if (rows.length) { tables.push(rows); rows = []; }
  }
  return tables;
}

function trackedDocumentationField(value: string): string {
  return value.replaceAll("`", "").replace(/^(?:data\.evolution\.migration\.artifact_sources\[\]\.|MigrationArtifactSource\.)/u, "").trim();
}

function trackedDocumentationPublicFields(): Map<string, string> {
  const tree = ast("src/api/types.ts"), declaration = tree.statements.find((node) => ts.isInterfaceDeclaration(node) && node.name.text === "MigrationArtifactSource");
  if (declaration === undefined || !ts.isInterfaceDeclaration(declaration)) throw new Error("Actual public MigrationArtifactSource declaration is missing");
  const result = new Map<string, string>();
  for (const member of declaration.members) {
    if (!ts.isPropertySignature(member) || member.type === undefined || member.questionToken !== undefined) throw new Error("The public original carrier requires seven explicit fields");
    result.set(propertyName(member.name), member.type.getText(tree));
  }
  expect(result.size).toBe(7);
  return result;
}

function trackedDocumentationCarrierDeclaration(file: typeof DOCS[number]): void {
  const expected = trackedDocumentationPublicFields();
  const tree = ts.createSourceFile(file, referenceTypes(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declaration = tree.statements.find((node) => (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name.text === "MigrationArtifactSource");
  if (declaration === undefined) throw new Error(`${file} must declare the complete original carrier`);
  const actual = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (ts.isPropertySignature(node)) {
      if (node.type === undefined || node.questionToken !== undefined) throw new Error(`${file} carrier fields are required and concrete`);
      const name = propertyName(node.name);
      expect(actual.has(name), `${file} has one declaration for ${name}`).toBe(false);
      actual.set(name, node.type.getText(tree).replaceAll("'", '"').replace(/\s+/gu, ""));
    }
    ts.forEachChild(node, visit);
  };
  visit(declaration);
  expect([...actual.entries()].sort()).toEqual([...expected.entries()].map(([name, type]) => [name, type.replaceAll("'", '"').replace(/\s+/gu, "")]).sort());
}

function trackedDocumentationCarrierTable(text: string): string[][] {
  const fields = trackedDocumentationPublicFields();
  const tables = trackedDocumentationTables(text).filter((rows) => {
    const names = rows.slice(1).map((row) => trackedDocumentationField(row[0] ?? ""));
    return names.length === fields.size && names.every((name) => fields.has(name)) && new Set(names).size === fields.size;
  });
  expect(tables, "one independent complete seven-field public carrier table").toHaveLength(1);
  const rows = tables[0]!, heading = rows[0]!;
  const typeColumn = heading.findIndex((cell) => /类型|type/iu.test(cell));
  expect(typeColumn).toBeGreaterThan(0);
  expect(heading.some((cell) => /默认|缺省|出现|条件/u.test(cell)) || /全部必有[^\n]*无默认/u.test(text)).toBe(true);
  expect(heading.some((cell) => /来源|语义|说明/u.test(cell))).toBe(true);
  const compact = (value: string) => value.replaceAll("`", "").replaceAll("'", '"').replace(/\s+/gu, "");
  for (const row of rows.slice(1)) {
    const name = trackedDocumentationField(row[0]!);
    expect(compact(row[typeColumn] ?? ""), name).toBe(compact(fields.get(name)!));
    expect(row.filter((_cell, index) => index !== 0 && index !== typeColumn).join(" ").length, name + " default and source contract").toBeGreaterThan(8);
  }
  return rows;
}

function trackedDocumentationSection(text: string): string {
  const headings = [...text.matchAll(/^(#{2,6})[^\n]*tracked-unowned[^\n]*\n/gmu)];
  expect(headings, "a focused tracked-unowned consumer section").toHaveLength(1);
  const heading = headings[0]!, start = heading.index!;
  const after = text.slice(start + heading[0].length), next = new RegExp("^#{1," + heading[1]!.length + "} ", "mu").exec(after);
  return heading[0] + (next === null ? after : after.slice(0, next.index));
}

function trackedDocumentationRules(text: string): void {
  const prose = text.replaceAll("`", "");
  const rules = [
    /(?:0\s*(?:或|\/|、)\s*1|零或一|最多一|一个)[^\n]*(?:path|路径|项)/iu,
    /(?:路径|path)[^\n]*(?:规范|绝对路径|盘符|反斜杠)/iu,
    /(?:省略|缺省)[^\n]*undefined[^\n]*\[\][^\n]*(?:无选择|不选择|未选择)/u,
    /(?:migration|迁移)[^\n]*(?:TDD|tdd)[^\n]*(?:current|当前)[^\n]*(?:origin|普通)/u,
    /(?:analyze[^\n]*apply|apply[^\n]*analyze|apply[^\n]*相同来源)[^\n]*(?:一致|相同|原样)/u,
    /(?:旧\s*runtime|旧运行时|旧版)[^\n]*(?:未知|不支持|未支持)[^\n]*(?:停止|拒绝)[^\n]*(?:fallback|回退)/iu,
    /(?:候选|枚举)[^\n]*(?:不等于|不代表|不自动)[^\n]*(?:纳管|接管)/u,
    /(?:未选|未选择)[^\n]*(?:保护|expected)[^\n]*(?:pending|必需|欠账)/u,
    /reuse[^\n]*(?:不产生|没有|不是|无)[^\n]*(?:write\s*Receipt|write\s*receipt|写入回执)[^\n]*(?:测试|验收)|(?:真实复用)[^\n]*(?:不是|不产生)[^\n]*write\s*Receipt[^\n]*(?:测试|验收)/iu,
    /mode[^\n]*(?:低九位|低\s*9\s*位)/u,
    /(?:UTF-8|utf8)[^\n]*base64/iu,
    /(?:完整|lossless|原始|raw)[^\n]*(?:载体|bytes|字节)/iu,
    /BOM[^\n]*CRLF[^\n]*NUL/u,
    /原[^\n]*来源[^\n]*(?:缺|坏)[^\n]*(?:错误|拒绝|停止)/u,
    /跨调用[^\n]*来源[^\n]*(?:改变|变化)[^\n]*(?:MIGRATION_STALE|CONTEXT_TOKEN_STALE)[^\n]*拒绝/u,
    /(?:normal|普通)[^\n]*(?:后继|后续)[^\n]*版本/iu,
  ];
  for (const rule of rules) expect(prose, "complete independently consumable rule " + String(rule)).toMatch(rule);
}

let trackedDocumentationStarted: number | undefined;
function trackedDocumentationBudget(work: () => void): void {
  trackedDocumentationStarted ??= Date.now();
  const before = new Map(DOCS.map((file) => [file, fs.readFileSync(path.join(ROOT, file))]));
  expect(Date.now() - trackedDocumentationStarted).toBeLessThan(20_000);
  try { work(); } finally {
    for (const [file, bytes] of before) expect(fs.readFileSync(path.join(ROOT, file)), file + " stays read-only").toEqual(bytes);
    expect(Date.now() - trackedDocumentationStarted, "complete short documentation scope budget").toBeLessThanOrEqual(20_000);
  }
}

describe("unit_api_docs | tracked-unowned", () => {
  it("tracked-unowned defines the complete typed optional selector and seven-field original carrier at the actual public boundary", () => trackedDocumentationBudget(() => {
    const text = document(DOCS[0]), section = trackedDocumentationSection(text);
    trackedDocumentationCarrierDeclaration(DOCS[0]);
    trackedDocumentationRules(text);
    expect([...text.matchAll(/^### `core\./gm)]).toHaveLength(47);
    const documented = ts.createSourceFile(DOCS[0], referenceTypes(DOCS[0]), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const name of ["EvolutionAnalyze", "EvolutionApply"]) {
      const tree = ast("src/api/types.ts"), declaration = tree.statements.find((node) =>
        (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name.text === name);
      if (declaration === undefined) throw new Error("Actual public selector type is missing: " + name);
      const fields: ts.PropertySignature[] = [];
      const findField = (node: ts.Node): void => {
        if (ts.isPropertySignature(node) && propertyName(node.name) === "includeArtifactPaths") fields.push(node);
        ts.forEachChild(node, findField);
      }; findField(declaration);
      expect(fields, name + " has one actual public selector declaration").toHaveLength(1);
      expect(fields[0]!.questionToken, name + " selector is optional").toBeDefined();
      expect(fields[0]!.type?.getText(tree)).toBe("string[]");
      const documentedDeclaration = documented.statements.find((node) =>
        (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name.text === name);
      if (documentedDeclaration === undefined) throw new Error("The public reference must declare " + name);
      const documentedFields: ts.PropertySignature[] = [];
      const findDocumentedField = (node: ts.Node): void => {
        if (ts.isPropertySignature(node) && propertyName(node.name) === "includeArtifactPaths") documentedFields.push(node);
        ts.forEachChild(node, findDocumentedField);
      }; findDocumentedField(documentedDeclaration);
      expect(documentedFields, name + " independently declares the selector").toHaveLength(1);
      expect(documentedFields[0]!.questionToken, name + " documents optional selection").toBeDefined();
      expect(documentedFields[0]!.type?.getText(documented)).toBe(fields[0]!.type?.getText(tree));
    }
    const selectors = trackedDocumentationTables(section).flat().filter((row) => trackedDocumentationField(row[0] ?? "") === "evolution.includeArtifactPaths");
    expect(selectors, "the shared selector table covers analyze and apply semantics").toHaveLength(1);
    expect(selectors[0]![1]!.replaceAll("`", "")).toMatch(/^string\[\].*可省略/u);
    expect(selectors[0]![1]!.length).toBeGreaterThan(40);
    const carrier = trackedDocumentationTables(text).flat().filter((row) => trackedDocumentationField(row[0] ?? "") === "MigrationArtifactSource");
    expect(carrier, "the complete carrier has independent source semantics").toHaveLength(1);
    expect(carrier[0]!.join(" ")).toMatch(/host_commit[^\n]*(?:绑定|commit|原来源)/u);
    expect(carrier[0]!.join(" ")).toMatch(/原完整\s*raw\s*字节/iu);
    expect(referenceTypes(DOCS[0])).toMatch(/artifact_sources\?:\s*MigrationArtifactSource\[\]/u);
    expect(section.replaceAll("`", "")).toMatch(/artifact_sources[^\n]*(?:恰有一个|恰一项)/u);
    expect(section.replaceAll("`", "")).toMatch(/background[^\n]*(?:完整|独立)[^\n]*(?:原制品来源|原文件来源)/u);
    expect(section.replaceAll("`", "")).toMatch(/(?:includeChunkIds|version\.create|MigrationRequest)[^\n]*(?:不|禁止|保持)|(?:不放入|不是)[^\n]*includeChunkIds/u);
    const bytes = Buffer.from("\ufeff文档消费\r\n\0END"), data: import("../src/index.js").MigrationArtifactSource = {
      path: "src/original.bin", sha256: hash(bytes), byte_length: bytes.length, mode: 0o640, encoding: "utf8", content: bytes.toString("utf8"),
      host_commit: "1".repeat(40),
    };
    for (const original of [data, { ...data, encoding: "base64" as const, content: bytes.toString("base64") }]) {
      const carrier = JSON.parse(JSON.stringify(original)) as import("../src/index.js").MigrationArtifactSource;
      expect(Object.keys(carrier).sort()).toEqual([...trackedDocumentationPublicFields().keys()].sort());
      const decoded = Buffer.from(carrier.content, carrier.encoding);
      expect(decoded).toEqual(bytes); expect(decoded.length).toBe(carrier.byte_length); expect(hash(decoded)).toBe(carrier.sha256);
    }
  }), 5_000);

  it("tracked-unowned typechecks the real short consumer and follows analyze source, proposal, selector and original token into apply", () => trackedDocumentationBudget(() => {
    const caseStarted = performance.now();
    const section = trackedDocumentationSection(document(DOCS[0]));
    const examples = fences(section).filter((fence) => fence.language === "ts" && /from ["']ait-core["']/u.test(fence.text) && fence.text.includes("includeArtifactPaths"));
    expect(examples).toHaveLength(1);
    const example = examples[0]!.text;
    expect(example).not.toMatch(/as any|\.meta[/\\]|skipContext|includeArtifactPaths:\s*\[\s*\]/u);
    const config = ts.readConfigFile(path.join(ROOT, "tsconfig.json"), ts.sys.readFile);
    const projectOptions = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT).options;
    // A consumer checks the built package's declaration closure. Project
    // output mappings would redirect this self import back into src/index.ts
    // and repeat the full product semantic check already performed by build.
    const { rootDir: _rootDir, outDir: _outDir, declaration: _declaration, sourceMap: _sourceMap, ...options } = projectOptions;
    expect(options.strict).toBe(true); expect(options.module).toBe(ts.ModuleKind.NodeNext);
    expect(options.moduleResolution).toBe(ts.ModuleResolutionKind.NodeNext);
    const filename = path.join(ROOT, "tests", "tracked-unowned-document-consumer.mts"), host = ts.createCompilerHost(options);
    const read = host.readFile.bind(host), exists = host.fileExists.bind(host);
    host.readFile = (file) => path.normalize(file) === filename ? example : read(file);
    host.fileExists = (file) => path.normalize(file) === filename || exists(file);
    host.getSourceFile = (file, version) => { const value = host.readFile(file); return value === undefined ? undefined : ts.createSourceFile(file, value, version, true); };
    const packageMetadata = JSON.parse(source("package.json")) as { types?: unknown };
    if (typeof packageMetadata.types !== "string") throw new Error("The public package must declare its actual types entry");
    const packageTypes = fs.realpathSync(path.resolve(ROOT, packageMetadata.types));
    expect(packageTypes).toMatch(/\.d\.ts$/u);
    const resolved = ts.resolveModuleName("ait-core", filename, options, host, undefined, undefined, ts.ModuleKind.ESNext).resolvedModule;
    expect(resolved, "the real package import resolves to its public declarations").toBeDefined();
    expect(fs.realpathSync(resolved!.resolvedFileName)).toBe(packageTypes);
    const program = ts.createProgram([filename], { ...options, noEmit: true }, host);
    expect(program.getCompilerOptions().noEmit).toBe(true);
    const productRoot = path.join(ROOT, "src");
    const implementationSources = program.getSourceFiles().filter((file) => {
      const relative = path.relative(productRoot, path.resolve(file.fileName));
      return !file.isDeclarationFile && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
    });
    expect(implementationSources.map((file) => file.fileName), "consumer checks declarations, without recompiling product implementations").toEqual([]);
    expect(ts.formatDiagnostics(ts.getPreEmitDiagnostics(program), { getCanonicalFileName: (file) => file, getCurrentDirectory: () => ROOT, getNewLine: () => "\n" })).toBe("");
    const tree = ts.createSourceFile(filename, example, ts.ScriptTarget.Latest, true), declarations = new Map<string, ts.Expression>(), calls: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) declarations.set(node.name.text, node.initializer);
      if (ts.isCallExpression(node) && /\.tdd\.create$/u.test(node.expression.getText(tree))) calls.push(node);
      ts.forEachChild(node, visit);
    }; visit(tree);
    const object = (node: ts.Expression | undefined, active = new Set<string>()): ts.ObjectLiteralExpression | undefined => {
      if (node === undefined) return undefined;
      if (ts.isObjectLiteralExpression(node)) return node;
      if (ts.isIdentifier(node) && !active.has(node.text)) { active.add(node.text); return object(declarations.get(node.text), active); }
      if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) return object(node.expression, active);
      return undefined;
    };
    const property = (node: ts.ObjectLiteralExpression | undefined, name: string): ts.Expression | undefined => {
      if (node === undefined) return undefined;
      for (const member of [...node.properties].reverse()) {
        if (ts.isPropertyAssignment(member) && propertyName(member.name) === name) return member.initializer;
        if (ts.isShorthandPropertyAssignment(member) && member.name.text === name) return member.name;
        if (ts.isSpreadAssignment(member)) { const found = property(object(member.expression), name); if (found !== undefined) return found; }
      } return undefined;
    };
    expect(calls).toHaveLength(2);
    const analyze = object(calls[0]!.arguments[0]), apply = object(calls[1]!.arguments[0]);
    const evolution = (input: ts.ObjectLiteralExpression | undefined) => object(property(input, "evolution"));
    expect(property(evolution(analyze), "kind")?.getText(tree)).toMatch(/^["']analyze["']$/u);
    expect(property(evolution(apply), "kind")?.getText(tree)).toMatch(/^["']apply["']$/u);
    const selector = property(evolution(analyze), "includeArtifactPaths")?.getText(tree);
    expect(selector).toBeDefined(); expect(property(evolution(apply), "includeArtifactPaths")?.getText(tree)).toBe(selector);
    for (const name of ["id", "parent"]) {
      const before = property(analyze, name), after = property(apply, name);
      if (before !== undefined || after !== undefined) {
        expect(before, "analyze declares " + name).toBeDefined(); expect(after, "apply declares " + name).toBeDefined();
        expect(after!.getText(tree)).toBe(before!.getText(tree));
      } else {
        const spreads = (node: ts.ObjectLiteralExpression | undefined) => node?.properties.filter(ts.isSpreadAssignment).map((member) => member.expression.getText(tree)) ?? [];
        expect(spreads(analyze)).not.toHaveLength(0); expect(spreads(apply)).toEqual(spreads(analyze));
      }
    }
    expect(property(apply, "contextToken")?.getText(tree)).toMatch(/\.context_token$/u);
    expect(example).toMatch(/\.evolution\??\.migration\??\.artifact_sources/u);
    expect(section).toMatch(/background/u);
    const proposalCalls: ts.CallExpression[] = [];
    const collectProposal = (node: ts.Node): void => { if (ts.isCallExpression(node) && /\.(?:propose|design|analy[sz]e)$/iu.test(node.expression.getText(tree))) proposalCalls.push(node); ts.forEachChild(node, collectProposal); };
    collectProposal(tree); expect(proposalCalls).toHaveLength(1);
    expect(proposalCalls[0]!.arguments.length).toBeGreaterThanOrEqual(2);
    expect(proposalCalls[0]!.arguments[0]!.getText(tree)).toContain(property(apply, "contextToken")!.getText(tree).replace(/\.context_token$/u, ""));
    expect(example).toMatch(/(?:byte_length|sha256|encoding|content)/u);
    expect(example).not.toMatch(/\.version\.create\(/u);
    const elapsedMs = performance.now() - caseStarted;
    console.info(JSON.stringify({ trackedUnownedDocumentConsumerElapsedMs: elapsedMs }));
    expect(elapsedMs, "synchronous consumer semantic check and data-flow assertions obey the real 5 second budget").toBeLessThanOrEqual(5_000);
  }), 5_000);
});

describe("unit_cli_docs | tracked-unowned", () => {
  it("tracked-unowned defines the same strict JSON carrier, defaults and source boundary without another route or flag", () => trackedDocumentationBudget(() => {
    const text = document(DOCS[1]), section = trackedDocumentationSection(text);
    trackedDocumentationRules(text); trackedDocumentationCarrierTable(text); trackedDocumentationCarrierDeclaration(DOCS[1]);
    const tree = ast("src/cli/dispatcher.ts"), declaration = tree.statements.filter(ts.isVariableStatement).flatMap((statement) => [...statement.declarationList.declarations]).find((node) => node.name.getText(tree) === "COMMANDS");
    if (declaration?.initializer === undefined || !ts.isObjectLiteralExpression(declaration.initializer)) throw new Error("Actual command registry is absent");
    expect(declaration.initializer.properties.length + 1).toBe(39);
    const createFlags = tree.statements.filter(ts.isVariableStatement).flatMap((statement) => [...statement.declarationList.declarations]).find((node) => node.name.getText(tree) === "CREATE_FLAGS");
    if (createFlags?.initializer === undefined || !ts.isObjectLiteralExpression(createFlags.initializer)) throw new Error("Actual create flags are absent");
    const names = createFlags.initializer.properties.map((node) => { if (!ts.isPropertyAssignment(node)) throw new Error("Unclosed actual flag"); return propertyName(node.name); });
    expect(names).toContain("evolution-file"); expect(names).toContain("context-token");
    expect(names).not.toContain("include-artifact-paths"); expect(names).not.toContain("artifact-source");
    expect(section).toMatch(/(?:不新增|没有新|无新)[^\n]*(?:flag|参数|路由)/iu);
    expect(text).toMatch(/--evolution-file[^\n]*(?:JSON|json)/u);
    const carriers = trackedDocumentationTables(text).flat().filter((row) => /^Evolution (?:analyze|apply)$/u.test(row[0] ?? ""));
    expect(carriers).toHaveLength(2);
    for (const row of carriers) expect(row.join(" ")).toContain("includeArtifactPaths?");
  }), 5_000);

  it("tracked-unowned keeps the short CLI proposal tied to the analyzed carrier and same original selector and token", () => trackedDocumentationBudget(() => {
    const section = trackedDocumentationSection(document(DOCS[1]));
    const examples = fences(section).filter((fence) => fence.language === "powershell" && fence.text.includes("includeArtifactPaths"));
    expect(examples).toHaveLength(1);
    const example = examples[0]!.text;
    expect(example).not.toMatch(/createCoreApi|import.*ait-core|\.meta[/\\]|--include-artifact-paths|--artifact-source/u);
    expect(example).toMatch(/kind\s*=\s*['"]analyze['"]/u);
    expect(example).toMatch(/kind\s*=\s*['"]apply['"]/u);
    const selections = [...example.matchAll(/(?<![\w$])includeArtifactPaths\s*=\s*([^;\r\n}]+)/gu)].map((match) => match[1]!.trim());
    expect(selections).toHaveLength(2); expect(selections[1]).toBe(selections[0]); expect(selections[0]).toMatch(/^\$[\w]+$/u);
    expect(example).toMatch(/\.evolution\.migration\.artifact_sources/u);
    expect(section).toMatch(/background/u);
    expect(example).toMatch(/--context-token[^\n]*\.context_token/u);
    expect(example.match(/--evolution-file/gu)?.length).toBeGreaterThanOrEqual(2);
    expect(example).toMatch(/ConvertTo-Json[^\n]*-Depth/u);
    const proposal = /\$proposal\s*=\s*&\s*\$Propose\s+(\$[\w]+)\s+(\$[\w]+)\s+(\$[\w]+)/u.exec(example);
    expect(proposal, "proposal consumes the complete actual analysis, source and original bytes").not.toBeNull();
    expect(proposal![1]).toBe(/(\$[\w]+)\.context_token/u.exec(example)?.[1]);
    expect(proposal![2]).toBe(/(\$[\w]+)\.encoding/u.exec(example)?.[1]);
    expect(proposal![3]).toBe(/HashData\((\$[\w]+)\)/u.exec(example)?.[1]);
    expect(example).toMatch(/(?:\.decisions|decisions\s*=)[\s\S]*(?:\.graph|graph\s*=)/u);
    expect(example).not.toMatch(/ait version create|ait version merge|ait version confirm/u);
    expect(section).toMatch(/(?:旧TDD|old_tdd_root)[^\n]*null[^\n]*(?:不|原文件|source)/u);
  }), 5_000);
});
