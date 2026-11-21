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
import type { ApiResult, CoreApi } from "../src/index.js";
import { resolveProjectRoot } from "../src/foundation/root.js";
import { listVersions, projectContext } from "../src/api/read-models.js";
import { readSpecSnapshot } from "../src/specgraph/snapshot.js";
import { normalizeTargetFile } from "../src/new-model/validator.js";
import { readRecords } from "../src/evidence/registry.js";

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
    .filter((fence) => fence.language === "ts" && /from ["']ait-core["']/.test(fence.text))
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

async function initialized(): Promise<{ cwd: string; core: CoreApi }> {
  const cwd = fixtureDirectory();
  const core = client(cwd);
  unwrap(await core.project.init({ name: "demo" }));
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

function replaceHistoricalPayload(cwd: string, relativeIndex: string, id: string, payload: object): void {
  const indexFile = path.join(cwd, relativeIndex);
  const recordFile = path.join(path.dirname(indexFile), "records", hash(id) + ".json");
  const envelope = JSON.parse(fs.readFileSync(recordFile, "utf8")) as {
    record: { id: string; payloadBase64: string; payloadHash: string };
  };
  const index = JSON.parse(fs.readFileSync(indexFile, "utf8")) as { records: { id: string; sha256: string }[] };
  const entries = index.records.filter((entry) => entry.id === id);
  expect(envelope.record.id).toBe(id);
  expect(entries).toHaveLength(1);
  const payloadBytes = Buffer.from(JSON.stringify(payload) + "\n");
  envelope.record.payloadBase64 = payloadBytes.toString("base64");
  envelope.record.payloadHash = hash(payloadBytes);
  // The existing index and envelope are canonical JSON. Replacing their leaf
  // values keeps the on-disk key order while binding both to the new payload.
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
      ? ' with the exact greeting '+JSON.stringify(round===1?'Hello, Ada!':'Welcome, Ada!')
      : '';
    return '1. Execute '+(isRoot?'quality_root':'quality_leaf')+' in its own filtered Node test process; assert the shared assertion helpers accept matching exports/error codes and reject a missing/extra export, a missing throw, or a wrong code.\n2. Execute '+(isRoot?'module_root and module_root_independent':'module_leaf and unit_greeting')+' as separate required runs against the real greeting implementation; assert exact success'+expectedGreeting+' and all three rejection boundaries.\n3. Execute the real oldGreeting compatibility checks; leaf unit_obsolete independently exercises its own one-file contract.\n4. A child module passing does not substitute for this module process; the root independent case repeats the public contract and verifies calls leave the real source bytes unchanged.';
  }
  throw Error('Unknown TEST contract '+id);
}
function tdd(id,title,target){const fence=String.fromCharCode(96).repeat(3),owner=id.replace(/:TEST$/,'');return spec(id,title,id.endsWith(':TEST')?testCriteria(id):'The only output is '+target+'. '+(owner===greet?'Export greet(name: string): string with exact '+(round===1?'Hello, ':'Welcome, ')+'name! output and USAGE_ERROR / PHASE_NOT_OPEN / SOURCE_UNAVAILABLE rejection.':owner===obsolete?'Export oldGreeting(name: string): string; successful Ada returns old Ada; reject invalid type, closed and unavailable with USAGE_ERROR / PHASE_NOT_OPEN / SOURCE_UNAVAILABLE.':'Generate real named quality, module and contract test cases, using the shared export/error assertion helpers and exact per-run collection filters. No business success is stubbed.')+'\n'+fence+'yaml\ntarget_file: '+target+'\n'+fence);}
function requirement(id,title){return spec(id,title,'**用户故事:** 作为调用者，我希望获得可验证的问候与持续改进，以便在迭代中保留需求身份。\n#### 验收标准\n1. WHEN 输入名称 Ada THEN 系统 SHALL 返回约定问候并保留可诊断拒绝边界。');}
function fsd(id,title,api=''){const text=id.endsWith(':TEST')?testCriteria(id):'This module owns its declared exports and exact success/rejection contract; tests run in independent module and unit processes.';return spec(id,title,text,true)+api+'\n';}
function moduleBinding(which,units,previous){const isRoot=which===root,owner=isRoot?rootTest:leafTest;return {test_chunk:which+':TEST',kind:'module',test_tdd_roots:previous?.test_tdd_roots??[owner],subjects:isRoot?[root+':engine']:[leaf+':greeting',leaf+':obsolete'],child_tests:isRoot?[leaf+':TEST']:[],unit_targets:units,runs:previous?.runs??(isRoot?[{id:'module_root',test_tdd_root:owner,scenario_chunk:owner+':TEST'},{id:'module_root_independent',test_tdd_root:owner,scenario_chunk:owner+':TEST'}]:[{id:'module_leaf',test_tdd_root:owner,scenario_chunk:owner+':TEST'}])};}
function unitBinding(owner,testRoot,run){return {test_chunk:owner+':TEST',kind:'unit',subjects:[owner],test_tdd_roots:[testRoot],child_tests:[],unit_targets:[],runs:[{id:run,test_tdd_root:testRoot,scenario_chunk:null}]};}
let round=1;
const calls=[],delivered=[];let observedBusinessFailure=null;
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
  const has=id=>c.required_decisions.some(item=>item.id===id),existingEdges=actual.edges;
  const addEdge=(src,dst,rel)=>{if(!existingEdges.some(edge=>edge.src===src&&edge.dst===dst&&edge.rel===rel))delta.add.push({src,dst,rel});};
  if(c.scope.layer==='prd'){
    put(prd,spec(prd,'完整产品规划','明确一份PRD、持续演进、模块和逐文件测试目标。'),null,'root');
    put(prd+':greeting',requirement(prd+':greeting',round===1?'可验证问候':'保留原身份的问候改进'),prd,'responsibility');
    put(prd+':obsolete',requirement(prd+':obsolete','既有问候的兼容性'),prd,'responsibility');
  }else if(c.scope.layer==='fsd'){
    const isRoot=f===fileOf(root),r=isRoot?root:leaf;
    put(r,fsd(r,isRoot?'根模块':'问候子模块'),null,'root');
    if(isRoot){put(root+':engine',fsd(root+':engine','问候边界','export function greet(name: string): string;\nname必填字符串，无默认；返回约定问候；非法输入USAGE_ERROR，关闭状态PHASE_NOT_OPEN，来源不可用SOURCE_UNAVAILABLE，失败后报告真实原因并停止本次调用。'),root,'responsibility');
      addEdge(prd,root,'derives');addEdge(prd+':greeting',root+':engine','derives');addEdge(prd+':obsolete',root+':engine','derives');
    }else{put(leaf+':greeting',fsd(leaf+':greeting','可复用问候','export function greet(name: string): string;\nname必填字符串，无默认；返回约定问候；非法输入USAGE_ERROR，状态关闭PHASE_NOT_OPEN，来源不可用SOURCE_UNAVAILABLE。'),leaf,'responsibility');
      put(leaf+':obsolete',fsd(leaf+':obsolete','兼容问候','export function oldGreeting(name: string): string;\nname必填字符串，无默认；返回旧问候；非法输入USAGE_ERROR，状态关闭PHASE_NOT_OPEN，来源不可用SOURCE_UNAVAILABLE。'),leaf,'responsibility');
      addEdge(root+':engine',leaf,'decomposes');}
    put(r+':TEST',fsd(r+':TEST','完整模块TEST'),r,'test');
  }else{
    const owner=c.scope.root_id;
    put(owner,tdd(owner,'唯一制品设计',targets[owner]),null,'root');put(owner+':TEST',tdd(owner+':TEST','文件级单元TEST',targets[owner]),owner,'test');
    const parent=owner===rootTest?root+':TEST':owner===leafTest?leaf+':TEST':owner===greet?leaf+':greeting':leaf+':obsolete';
    addEdge(parent,owner,'details');if(!has(owner))delta.artifacts.set.push({tdd_root:owner,target_file:targets[owner]});else assert.ok(c.bindings.artifacts.some(binding=>binding.tdd_root===owner&&binding.target_file===targets[owner]),'Current TDD retains its actual one-file binding');
    if(owner===rootTest||owner===leafTest){
      if(!has(owner)){delta.tests.set.push(unitBinding(owner,owner,owner===rootTest?'quality_root':'quality_leaf'));
        const units=(c.bindings.tests.find(test=>test.test_chunk===(owner===rootTest?root:leaf)+':TEST')?.unit_targets??[]);
        delta.tests.set.push(moduleBinding(owner===rootTest?root:leaf,units,c.bindings.tests.find(test=>test.test_chunk===(owner===rootTest?root:leaf)+':TEST')));}
    }else if(!has(owner)){delta.tests.set.push(unitBinding(owner,leafTest,owner===greet?'unit_greeting':'unit_obsolete'));
      const before=c.bindings.tests.find(test=>test.test_chunk===leaf+':TEST');
      const units=[...new Set([...(before?.unit_targets??[]),owner+':TEST'])];delta.tests.set.push(moduleBinding(leaf,units,before));}
  }
  const wantedMap=new Map(wanted.map(item=>[item.id,item]));
  const currentContent=id=>{const expected=c.required_decisions.find(item=>item.id===id).before_hash,candidates=new Set();for(const source of c.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===f)){const marker='<!-- @id:'+id+' -->\n',start=source.content.indexOf(marker);if(start<0)continue;const next=source.content.indexOf('\n<!-- @id:',start+marker.length),raw=source.content.slice(start,next<0?undefined:next+1);if(createHash('sha256').update(raw).digest('hex')===expected)candidates.add(raw);}assert.equal(candidates.size,1,'Expected full exact current chunk bytes for '+id);return [...candidates][0];};
  const decisions=[];
  for(const item of c.required_decisions){
    const desired=wantedMap.get(item.id);
    if(desired!==undefined&&currentContent(item.id).trimEnd()!==desired.content.trimEnd()){
      decisions.push({id:item.id,action:'modify',reason:'Update the actual text and retain its accepted identity',before_hash:item.before_hash,content:desired.content});
    }
  }
  let after=null;for(const item of wanted){if(!has(item.id))decisions.push({id:item.id,action:'add',reason:'确属缺少的新规划块',content:item.content,placement:{file:f,after_chunk:after}});after=item.id;}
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
  if(decisions.length===0&&canonicalFact(delta)===canonicalFact(graph()))calls.push('empty:'+c.scope.file);
  return {decisions,graph:delta};
}
function artifactFor(delivery){
  if(delivery.target_file==='src/greeting.mjs')return 'export function greet(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name==="closed")throw Object.assign(Error("closed"),{code:"PHASE_NOT_OPEN"});if(name==="unavailable")throw Object.assign(Error("unavailable source"),{code:"SOURCE_UNAVAILABLE"});return '+JSON.stringify(round===1?'Hello, ':'Welcome, ')+'+name+"!";}\n';
  if(delivery.target_file==='src/obsolete.mjs')return 'export function oldGreeting(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name==="closed")throw Object.assign(Error("closed"),{code:"PHASE_NOT_OPEN"});if(name==="unavailable")throw Object.assign(Error("unavailable source"),{code:"SOURCE_UNAVAILABLE"});return "old "+name;}\n';
  const isRoot=delivery.target_file.includes('root_module'),expected=round===1?'Hello, Ada!':'Welcome, Ada!',quality=isRoot?'quality_root':'quality_leaf';
  const lines=['import test from "node:test";','import assert from "node:assert/strict";','import fs from "node:fs";','import {fileURLToPath} from "node:url";','import * as api from "../src/greeting.mjs";',
    'const greetingFile=fileURLToPath(new URL("../src/greeting.mjs",import.meta.url)),legacyFile=fileURLToPath(new URL("../src/obsolete.mjs",import.meta.url));',
    'function expectCode(call,code){assert.throws(call,{code});}',
    'function expectExports(value,names){assert.deepEqual(Object.keys(value).sort(),[...names].sort());}',
    'function greetingContract(){expectExports(api,["greet"]);assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.equal(typeof api.greet("Ada"),"string");assert.ok(api.greet("Ada").endsWith("!"));expectCode(()=>api.greet(42),"USAGE_ERROR");expectCode(()=>api.greet("closed"),"PHASE_NOT_OPEN");expectCode(()=>api.greet("unavailable"),"SOURCE_UNAVAILABLE");}',
    'async function legacyContract(){assert.equal(fs.existsSync(legacyFile),true);const old=await import("../src/obsolete.mjs");expectExports(old,["oldGreeting"]);assert.equal(old.oldGreeting("Ada"),"old Ada");expectCode(()=>old.oldGreeting(42),"USAGE_ERROR");expectCode(()=>old.oldGreeting("closed"),"PHASE_NOT_OPEN");expectCode(()=>old.oldGreeting("unavailable"),"SOURCE_UNAVAILABLE");}',
    'test('+JSON.stringify(quality)+',()=>{expectExports({greet(){}},["greet"]);assert.throws(()=>expectExports({},["greet"]),{code:"ERR_ASSERTION"});assert.throws(()=>expectExports({greet(){},extra(){}},["greet"]),{code:"ERR_ASSERTION"});expectCode(()=>{throw Object.assign(Error("known"),{code:"USAGE_ERROR"});},"USAGE_ERROR");assert.throws(()=>expectCode(()=>{},"USAGE_ERROR"),{code:"ERR_ASSERTION"});assert.throws(()=>expectCode(()=>{throw Object.assign(Error("wrong"),{code:"OTHER"});},"USAGE_ERROR"),{code:"ERR_ASSERTION"});});',
    'test('+JSON.stringify(isRoot?'module_root':'module_leaf')+',async()=>{greetingContract();await legacyContract();});'];
  if(isRoot)lines.push('test("module_root_independent",async()=>{const before=fs.readFileSync(greetingFile);greetingContract();await legacyContract();assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.deepEqual(fs.readFileSync(greetingFile),before);});');
  else{lines.push('test("unit_greeting",()=>greetingContract());','test("unit_obsolete",async()=>legacyContract());');}
  return lines.join('\n')+'\n';
}
function runCommand(run){const owners={quality_root:rootTest,quality_leaf:leafTest,unit_greeting:leafTest,unit_obsolete:leafTest,module_root:rootTest,module_leaf:leafTest,module_root_independent:rootTest};assert.equal(run.test_tdd_root,owners[run.id],'Every required run selects its real test artifact');const target=targets[run.test_tdd_root];assert.ok(target);return '"'+process.execPath+'" --test --test-name-pattern="^'+run.id+'$" "'+target+'"';}
const host={
  async propose(context){assert.ok(context.context_token);assert.ok(context.evolution);const result=host.readGraph===undefined?await createCoreApi().graph.export({version:context.version,includePendingOrigins:true}):await host.readGraph(context.version);assert.equal(result.ok,true,JSON.stringify(result));return draft(context,result.data);},
  async modules(){return [{id:root,parent:prd},{id:leaf,parentSplit:root+':engine',childRootId:leaf}];},
  async tdds(){
    return [{id:rootTest,parent:root+':TEST'},{id:leafTest,parent:leaf+':TEST'},
      {id:greet,parent:leaf+':greeting'},{id:obsolete,parent:leaf+':obsolete'}];
  },
  async review(context){return {protocol:'interface-review/1',mutationId:nextId(),requestFingerprint:context.request_fingerprint,reviewer:{kind:'model',identity:'actual-docs-consumer'},items:context.targets.map(target=>{const source=context.sources.find(item=>item.chunk_id===target.target_chunk);assert.ok(source);const api=/export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];assert.ok(api);const line=source.content.split('\n').findIndex(value=>value.includes('export function'))+1;assert.ok(line>0);const anchor={sourceId:source.source_id,startLine:line,endLine:line};return {targetChunk:target.target_chunk,sourceFingerprint:target.source_fingerprint,checks:target.criteria.map(criterion=>({criterion,verdict:'supported',rationale:'实际表格定义必填字符串、结果及稳定失败，宿主逐项核对消费。',anchors:[anchor]})),scenarios:target.required_scenario_kinds.map((kind,index)=>({id:kind+'_'+index,kind,api,inputJson:JSON.stringify(kind==='invalid_input'?42:kind==='state_boundary'?'closed':kind==='failure_recovery'?'unavailable':'Ada'),expectedResultJson:JSON.stringify(kind==='success'||kind==='compatibility'?(round===1?'Hello, Ada!':'Welcome, Ada!'):{settled:'rejected',error:{code:kind==='invalid_input'?'USAGE_ERROR':kind==='state_boundary'?'PHASE_NOT_OPEN':'SOURCE_UNAVAILABLE'}}),continuation:'await真实结果；失败报告真实原因并停止本次调用。',basis:[anchor]}))};})};},
  async generate(delivery){assert.equal(Buffer.byteLength(delivery.content),delivery.bytes);assert.equal(createHash('sha256').update(delivery.content).digest('hex'),delivery.sha256);assert.ok(delivery.content.includes(delivery.tdd_root));assert.ok(delivery.content.includes('[PRD]-product'));fs.mkdirSync(path.dirname(delivery.target_file),{recursive:true});fs.writeFileSync(delivery.target_file,artifactFor(delivery));delivered.push({version:delivery.version,root:delivery.tdd_root,token:delivery.generation_token,target:delivery.target_file});},
  async removeTarget(delivery){assert.fail('Ordinary iteration unexpectedly delivered a deletion for '+delivery.target_file);},
  async acceptance(required,version){assert.ok(required.required_runs.length>0);const runs=required.required_runs.map(run=>({id:run.id,testChunkId:run.test_chunk,command:runCommand(run),after:[],timeoutMs:20000}));
    if(round===1&&observedBusinessFailure===null){const api=createCoreApi(),failedRuns=runs.map((run,index)=>index===0?{...run,command:'"'+process.execPath+'" -e "process.exit(7)"'}:run);
      unwrap(await api.acceptance.set({command:'node --test',plan:{protocol:'spec-evolution/1',version,runs:failedRuns}}));
      observedBusinessFailure=await api.acceptance.run();assert.equal(observedBusinessFailure.ok,true);assert.equal(observedBusinessFailure.data.ran,true);assert.equal(observedBusinessFailure.data.passed,false);assert.equal(observedBusinessFailure.data.exitCode,7);calls.push('actual-business-failure');}
    return {command:'node --test',plan:{protocol:'spec-evolution/1',version,runs}};}
};

const testRuns=['module_leaf','module_root','module_root_independent','quality_leaf','quality_root','unit_greeting','unit_obsolete'];
function confirmedEvidence(result){
  assert.equal(result.passed,true);
  const {ran,passed,exitCode,layered}=result.acceptance;
  assert.deepEqual({ran,passed,exitCode},{ran:true,passed:true,exitCode:0});
  assert.equal(layered.complete,true);
  assert.deepEqual(layered.required_runs.map(run=>run.id).sort(),testRuns);
  assert.deepEqual(layered.evidence.map(item=>item.run_id).sort(),testRuns);
  for(const item of layered.evidence){
    assert.deepEqual([item.status,item.exit_code,item.signal,item.reason,item.log_ref],['passed',0,null,null,null]);
    assert.ok(Number.isFinite(Date.parse(item.started_at))&&Date.parse(item.finished_at)>=Date.parse(item.started_at));
  }
  const ids=new Set(layered.evidence.map(item=>item.evidence_id));
  assert.equal(ids.size,testRuns.length);
  return ids;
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
function verifyCurrentConfirmations(version,first){
  const firstIds=confirmedEvidence(first);
  if(round!==2)return;
  const second=cliResult(0,['version','confirm',version]);
  assert.equal(second.ok,true,JSON.stringify(second));
  for(const id of confirmedEvidence(second.data))assert.ok(!firstIds.has(id),'Each run has a new execution identity');
}
function checkWritten(result,decisions,touched){
  assert.equal(result.mode,'written');
  assert.deepEqual(result.evolution.decisions,decisions,'written body decisions');
  assert.deepEqual([...result.chunks].sort(),[...touched].sort(),'written touched chunks');
  assert.deepEqual(result.evolution.staged_deletions,[]);
}
async function exerciseSparseDocuments(api){
  const version='v0.3',request='只调整现行问候条款，随后分别核对空差异与图关系。';
  assert.equal(cliResult(0,['version','create',version]).ok,true);
  const requirementId=prd+':greeting', untouched=prd+':obsolete', file=fileOf(prd);
  const nodeText=requirement(requirementId,'同一身份的节点调用修改');
  const untouchedText=requirement(untouched,'既有问候的兼容性');
  const fromNode=await applyPrdRevision(api,prd,request,context=>{
    assert.ok(context.required_decisions.some(item=>item.id===requirementId));
    return {id:requirementId,content:nodeText,reason:'Only this existing requirement changes'};
  });
  checkWritten(fromNode,[{id:requirementId,action:'modify'}],[requirementId]);
  assert.deepEqual(unwrap(await api.version.status({version})).by_action,{modify:1});
  checkWritten(await applyPrdRevision(api,prd,request,()=>null),[],[]);
  assert.deepEqual(unwrap(await api.version.status({version})).by_action,{modify:1});
  const args=['prd','create',prd], analyze={protocol:'spec-evolution/1',kind:'analyze',userRequest:request};
  const discussed=()=>{
    const result=cliEvolution(args,analyze);
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(result.data.mode,'discussion-context');
    assert.equal(result.data.evolution.original_request,request);
    return result.data;
  };
  const currentDocument=context=>context.evolution.sources.find(item=>item.file===file&&item.view==='current'&&item.projection==='document').content;
  const current=discussed(), original=currentDocument(current);
  assert.ok(original.includes(nodeText));
  assert.ok(original.includes(untouchedText));
  const beforeHash=current.evolution.required_decisions.find(item=>item.id===requirementId).before_hash;
  const change={id:requirementId,action:'modify',before_hash:beforeHash,reason:'Revise one existing clause through the CLI carrier',content:requirement(requirementId,'同一身份的命令行修改')};
  const proposal={...analyze,kind:'apply',decisions:[change],graph:graph()};
  const invalidGraph=graph();invalidGraph.nodes.remove.push(untouched);
  const beforeStatus=unwrap(await api.version.status({version}));
  const beforeGraph=unwrap(await api.graph.export({version}));
  for(const invalid of [
    {...proposal,decisions:[{id:requirementId,action:'keep',reason:change.reason,before_hash:beforeHash}]},
    {...proposal,decisions:[{id:requirementId,action:'delete',reason:change.reason,before_hash:beforeHash}]},
    {...proposal,graph:invalidGraph},
  ]){
    const nodeFailure=await api.prd.create({id:prd,contextToken:current.context_token,evolution:invalid});
    const cliFailure=cliEvolution(args,invalid,current.context_token,1);
    for(const result of [nodeFailure,cliFailure]){
      assert.equal(result.ok,false);
      assert.equal(result.code,'USAGE_ERROR');
      assert.equal(result.details?.effect,'none');
    }
  }
  assert.deepEqual(unwrap(await api.version.status({version})),beforeStatus);
  assert.deepEqual(unwrap(await api.graph.export({version})),beforeGraph);
  assert.equal(currentDocument(discussed()),original);
  const modified=cliEvolution(args,proposal,current.context_token);
  assert.equal(modified.ok,true,JSON.stringify(modified));
  checkWritten(modified.data,[{id:requirementId,action:'modify'}],[requirementId]);
  const after=discussed(), afterDocument=currentDocument(after);
  assert.ok(afterDocument.includes(untouchedText));
  assert.ok(afterDocument.includes(change.content));
  const statusAfter=unwrap(await api.version.status({version}));
  assert.deepEqual(statusAfter.by_action,{modify:1});
  const empty=cliEvolution(args,{...proposal,decisions:[]},after.context_token);
  assert.equal(empty.ok,true,JSON.stringify(empty));
  checkWritten(empty.data,[],[]);
  assert.deepEqual(unwrap(await api.version.status({version})).by_action,{modify:1});
  assert.equal(currentDocument(discussed()),afterDocument);
  unwrap(await api.prd.confirm());

  const edgeFor=id=>({src:id,dst:root,rel:'derives'});
  const sourceOfEdge=(context,edge)=>{
    assert.ok(context.sources.some(source=>source.id===edge.src||source.covered_chunks.some(item=>item.id===edge.src)));
    assert.ok(!context.relations.some(item=>canonicalFact(item)===canonicalFact(edge)));
    return edge;
  };
  const fromNodeEdge=edgeFor(requirementId), byCliEdge=edgeFor(untouched);
  const edgeKey=({src,dst,rel})=>canonicalFact([src,rel,dst]);
  const edgeKeys=edges=>edges.map(edgeKey).sort();
  const rootEdges=edges=>edges.filter(({src,dst})=>src===root||dst===root);
  const readAllEdges=async()=>graphFacts(unwrap(await api.graph.export({version}))).edges;
  const originalEdges=await readAllEdges();
  const originalKeys=edgeKeys(originalEdges);
  for(const edge of [fromNodeEdge,byCliEdge])assert.ok(!originalKeys.includes(edgeKey(edge)));

  const nodeWrite=await addReviewedFsdEdge(api,root,context=>sourceOfEdge(context,fromNodeEdge));
  checkWritten(nodeWrite,[],[requirementId,root]);
  const expectedAfterNode=[...originalEdges,fromNodeEdge];
  assert.deepEqual(edgeKeys(nodeWrite.edges),edgeKeys(rootEdges(expectedAfterNode)));
  const nodeQuery=unwrap(await api.graph.query({target:root,version}));
  assert.equal(nodeQuery.found,true);
  assert.deepEqual(edgeKeys(nodeQuery.edges),edgeKeys(rootEdges(expectedAfterNode)));
  assert.deepEqual(edgeKeys(await readAllEdges()),edgeKeys(expectedAfterNode));
  assert.deepEqual(unwrap(await api.version.status({version})).by_action,{modify:1});

  const fsdArgs=['fsd','create',root];
  const fsdDiscussion=cliEvolution(fsdArgs,{protocol:'spec-evolution/1',kind:'analyze'});
  assert.equal(fsdDiscussion.ok,true,JSON.stringify(fsdDiscussion));
  assert.equal(fsdDiscussion.data.mode,'discussion-context');
  const edges=graph();
  edges.add.push(sourceOfEdge(fsdDiscussion.data.evolution,byCliEdge));
  const cliWrite=cliEvolution(fsdArgs,{protocol:'spec-evolution/1',kind:'apply',decisions:[],graph:edges},fsdDiscussion.data.context_token);
  assert.equal(cliWrite.ok,true,JSON.stringify(cliWrite));
  checkWritten(cliWrite.data,[],[untouched,root]);
  const expectedFinal=[...originalEdges,fromNodeEdge,byCliEdge];
  assert.deepEqual(edgeKeys(cliWrite.data.edges),edgeKeys(rootEdges(expectedFinal)));
  const cliQuery=cliResult(0,['specgraph','query',root,'--direction','both','--version',version]);
  assert.equal(cliQuery.ok,true,JSON.stringify(cliQuery));
  assert.equal(cliQuery.data.found,true);
  assert.deepEqual(edgeKeys(cliQuery.data.edges),edgeKeys(rootEdges(expectedFinal)));
  assert.deepEqual(edgeKeys(await readAllEdges()),edgeKeys(expectedFinal));
  assert.deepEqual(unwrap(await api.version.status({version})).by_action,{modify:1});
  const cliStatus=cliResult(0,['version','status',version]);
  assert.equal(cliStatus.ok,true,JSON.stringify(cliStatus));
  assert.deepEqual(cliStatus.data.by_action,{modify:1});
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
      expect(binding.tdd).toBe(owner!.file);
      const parents = snapshot.edges.filter((edge) => edge.rel === "details" && edge.dst === binding.owner);
      expect(parents).toHaveLength(1);
      const parent = snapshot.chunks.find((chunk) => chunk.id === parents[0]!.src);
      expect(parent).toBeDefined();
      expect(parent!.layer).toBe("fsd");
    }
    expect(metadataBytes(ROOT)).toEqual(before);
  });

  it("documents every typed and runtime method with its real input and return signature", () => {
    const expected = apiMethods(), text = document(DOCS[0]), compact = (value: string) => value.replace(/\\\|/g, "|").replace(/\s+/g, "");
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
    const config = ts.readConfigFile(path.join(ROOT, "tsconfig.json"), ts.sys.readFile), options = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT).options;
    const virtual = new Map(examples.map((example, index) => [path.join(ROOT, "tests", `documentation-example-${index}.mts`), example]));
    for (const [index, file] of DOCS.entries()) virtual.set(path.join(ROOT, "tests", `documentation-reference-${index}.mts`), referenceTypes(file));
    const host = ts.createCompilerHost(options), read = host.readFile.bind(host), exists = host.fileExists.bind(host);
    host.readFile = (file) => virtual.get(path.normalize(file)) ?? read(file); host.fileExists = (file) => virtual.has(path.normalize(file)) || exists(file);
    host.getSourceFile = (file, version) => { const text = host.readFile(file); return text === undefined ? undefined : ts.createSourceFile(file, text, version, true); };
    const program = ts.createProgram([...virtual.keys()], { ...options, noEmit: true }, host), diagnostics = ts.getPreEmitDiagnostics(program);
    expect(ts.formatDiagnosticsWithColorAndContext(diagnostics, { getCanonicalFileName: (file) => file, getCurrentDirectory: () => ROOT, getNewLine: () => "\n" })).toBe("");
  }, 30_000);

  it("runs the documented package import and graph/summary examples in an isolated project", async () => {
    const { cwd, core } = await initialized();
    const imported = await executeExample(cwd, exampleContaining("const core: CoreApi"), "console.log('DOC_RESULT=' + JSON.stringify(result));");
    expect(imported).toEqual({ ok: true, data: unwrap(await core.session.get()) });
    const setup = HOST_SOURCE + String.raw`
const api=createCoreApi();unwrap(await api.version.create({version:'v0.13'}));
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
    const cwd = fixtureDirectory();
    const originalExample = exampleContaining("export async function evolve(");
    const merge = "const merged=unwrap(await core.version.merge({version}));";
    expect(originalExample.split(merge)).toHaveLength(2);
    const example = originalExample.replace(merge, "await verifyOrdinaryReuse(version);\n  verifyCurrentConfirmations(version,confirmed);\n  " + merge)
      + "\n" + exampleContaining("export async function applyPrdRevision(");
    const harness = `const cliBin = ${JSON.stringify(BIN)};\n` + HOST_SOURCE + String.raw`
const first=await evolve(host,'v0.1','建立完整可测试问候产品并保留既有兼容能力');
assert.equal(first.confirmed.passed,true);assert.ok(first.merged.merged_chunks.includes(greet));
assert.ok(calls.includes('actual-business-failure'));assert.equal(observedBusinessFailure.data.passed,false);
const api=createCoreApi();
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
assert.equal(second.confirmed.passed,true);
assert.ok(calls.includes('empty:'+fileOf(root)));
assert.deepEqual(fs.readFileSync('src/obsolete.mjs'),oldBytes);
const summary=unwrap(await api.search.baselineSummary());
assert.equal(summary.items.filter(item=>item.id===prd).length,1);
assert.ok(summary.items.some(item=>item.id===prd+':obsolete'));
const history=unwrap(await api.version.inspect({version:'v0.1'}));
assert.ok(history.acceptance.evidence.some(item=>item.run_id==='unit_obsolete'&&item.status==='passed'&&item.log_ref===null));
const cliHistory=cliResult(0,['version','status','v0.1','--inspect']);
assert.equal(cliHistory.ok,true);
assert.deepEqual(cliHistory.data.acceptance.evidence,history.acceptance.evidence);
const preview=unwrap(await api.version.revert({version:'v0.1',preview:true}));assert.equal(preview.scope.kind,'version');
const reverted=unwrap(await api.version.revert({version:'v0.1',confirm:true,expectedFingerprint:preview.fingerprint}));
assert.equal(reverted.rollback.remote_changed,false);assert.deepEqual(fs.readFileSync('src/obsolete.mjs'),oldBytes);
const restored=await import(pathToFileURL(path.resolve('src/greeting.mjs')).href+'?restored');assert.equal(restored.greet('Ada'),'Hello, Ada!');
await exerciseSparseDocuments(api);
console.log('DOC_RESULT='+JSON.stringify({reverted,deliveries:delivered.map(({version,target})=>({version,target}))}));`;
    const actual = await executeExample(cwd, example, harness, 900_000) as {
      deliveries: { version: string; target: string }[];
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
    const original = ledger.records.find((record) => record.id === id);
    if (original === undefined) throw new Error("The passing execution must have its own acceptance record: " + id);
    const carrier = JSON.parse(Buffer.from(original.payload).toString("utf8")) as {
      schema: string;
      evidence: { id: string; runId: string; logRef: string | null };
    };
    expect(carrier.schema).toBe("ait-acceptance-result/1");
    expect(carrier.evidence).toMatchObject({ id, runId: evidence.run_id, logRef: null });
    const logRef = path.join(resolveProjectRoot(cwd).meta, "acceptance", version, "logs", "previous-machine.log");
    expect(fs.existsSync(logRef)).toBe(false);
    const oldEvidence = { ...carrier.evidence, logRef };
    const oldPayload = { ...carrier, evidence: { ...oldEvidence, attempt: 1 }, logSha256: hash("Archived console output\n") };
    replaceHistoricalPayload(archive, ledger.index.path, id, oldPayload);

    const confirmationFile = path.join(project.metaRoot, "spec-confirmations", version + ".json");
    const confirmation = JSON.parse(fs.readFileSync(confirmationFile, "utf8")) as {
      schema: string;
      request: { instanceId: string; creationMutationId?: string };
      result: { acceptance: { evidence: { id: string; logRef: string | null }[] } };
    };
    expect(confirmation.schema).toBe("ait-final-confirmation/2");
    const { instanceId, ...request } = confirmation.request;
    const confirmationEvidence = confirmation.result.acceptance.evidence.filter((item) => item.id === id);
    expect(confirmationEvidence).toEqual([carrier.evidence]);
    const oldConfirmation = {
      ...confirmation,
      schema: "ait-final-confirmation/1",
      request: { ...request, creationMutationId: instanceId },
    };
    oldConfirmation.result.acceptance.evidence = confirmation.result.acceptance.evidence.map((item) => item.id === id ? oldEvidence : item);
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
    replaceHistoricalPayload(damaged, ledger.index.path, id, { ...oldPayload, evidence: { ...oldPayload.evidence, id: wrongId } });
    const damagedBytes = metadataBytes(damaged);
    const failure = { ok: false, code: "SOURCE_INVALID", error: expect.stringContaining(id + " has inconsistent identity") };
    expect(await client(damaged).version.inspect({ version })).toMatchObject(failure);
    const damagedCli = await run(damaged, inspectArgs);
    expect(damagedCli.status, damagedCli.stderr + damagedCli.stdout).toBe(1);
    expect(parseEnvelope(damagedCli)).toMatchObject(failure);
    expect(metadataBytes(damaged)).toEqual(damagedBytes);
    expect(metadataBytes(cwd)).toEqual(originalBytes);
  }, 960_000);

  it("executes every documented baseline-summary form and preserves JSON/YAML projections, nulls and baseline-only scope", async () => {
    const { cwd, core } = await initialized();
    unwrap(await core.version.create({ version: "v0.13" }));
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
    expect(unwrap(await core.graph.query({ target: "[PRD]-absent" })).direction).toBe("both");
    expect(unwrap(await core.graph.query({ target: "[PRD]-absent", rels: [] })).edges).toEqual([]);
    expect(unwrap(await core.search.baselineSummary()).scope).toBe("all");
    expect(await core.search.query({ query: "demo" })).toEqual(await core.search.query({ query: "demo", scope: "baseline", regexp: false }));
    expect(await core.acceptance.run()).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
    expect(await core.state.get()).toMatchObject({ ok: false, code: "NO_VERSION" });
    for (const input of [{ target: "x", direction: "from" }, { target: "x", signal: null }, { target: "x", cancel: true }]) expect(await Reflect.apply(core.graph.query, core.graph, [input])).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    for (const input of [{ signal: null }, { cancel: true }]) expect(() => Reflect.apply(createCoreApi, undefined, [input])).toThrow(/未知参数/);
    for (const args of [["deps", "x", "--direction", "from"], ["state", "--cancel"], ["version", "status", "--capabilities", "--inspect"]]) {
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
    // This transition explicitly leaves README bytes unchanged; the new exact
    // references are independently owned by api_docs and cli_docs.
  });
});

describe("unit_api_docs", () => {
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
    expect(exampleContaining("export async function applyPrdRevision(")).toMatch(/before_hash:\s*before\.before_hash/u);
    expect(text).toMatch(/data\.by_action[^\n]*历史[^\n]*\x60add\x60[^\n]*\x60modify\x60[^\n]*\x60delete\x60[^\n]*\x60keep\x60/u);
    expect(text).toMatch(/log_ref[^\n]*null/u);
    expect(nodeExamples().join("\n")).not.toMatch(/as any|skipContext|\.meta\//);
  });
});

describe("unit_cli_docs", () => {
  it("describes actual CLI-only JSON carriers, review, delete, effect and summary boundaries", () => {
    const text = document(DOCS[1]);
    for (const term of ["--evolution-file", "--migration-file", "--review-file", "--review-context", "--plan-file", "--rollback-file", "--include-review-context", "--artifact-action delete", "expected-fingerprint", "stdout", "stderr", "baseline-summary"]) expect(text).toContain(term);
    const scripts = fences(text).filter((fence) => fence.language === "powershell" && fence.text.includes("function Apply-Spec")); expect(scripts).toHaveLength(1);
    expect(scripts[0]!.text).not.toMatch(/import.*ait-core|createCoreApi|\.meta[/\\].*Set-Content/);
    expect(scripts[0]!.text).toContain("$context.context_token"); expect(scripts[0]!.text).toContain("$delivery.generation_token");
    expect(text).toMatch(/before_hash\s*=\s*\$prior\[0\]\.before_hash/u);
    expect(text).toMatch(/无正文或图差异[^\n]*written\.chunks[^\n]*为空/u);
    expect(text).toMatch(/仅边变更时[^\n]*decisions:\[\][^\n]*specgraph query/u);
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
