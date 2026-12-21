import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire, isBuiltin } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createCoreApi } from "../src/index.js";
import type {
  AcceptanceConfigResult, AcceptanceSetInput, ApiResult, CoreApi, Decision, EvolutionWrittenResult,
  GenerationItemStatus, GenerationReceipt, GenerationVerification, GraphChanges, MemoryDelivery, ModelInput,
  ModelInterfaceReviewContext, TestBinding, VersionConfirmResult, VersionMergeResult,
} from "../src/index.js";
import { ordinaryProjectRoot, readTrace, sessionTestProgram } from "./fixtures/lifecycle.js";

// Documentation is an independently governed artifact. Only temporary fixtures
// below are isolated from the repository.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NODE_REFERENCE = "docs/node-api.md" as const;

const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const source = (file: string): string => fs.readFileSync(path.join(ROOT, file), "utf8");

function document(file: typeof NODE_REFERENCE): string {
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
  return fences(document(NODE_REFERENCE))
    .filter((fence) => fence.language === "ts" && (/from ["']ait-core["']/.test(fence.text) || /^export async function /m.test(fence.text)))
    .map((fence) => fence.text);
}

function referenceTypes(file: typeof NODE_REFERENCE): string {
  const declarations = fences(document(file)).filter((fence) => {
    if (fence.language !== "ts") return false;
    const tree = ts.createSourceFile(file, fence.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    return tree.statements.some((node) => (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name.text === "CoreApi");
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

const isolatedEnvironmentKeys = [
  "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_COUNT", "GIT_TERMINAL_PROMPT", "GIT_DIR", "GIT_WORK_TREE",
  "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR",
  "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
] as const;

function unwrap<T extends object>(result: ApiResult<T>): T {
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`, { cause: result.details });
  return result.data;
}

function client(cwd: string, createClient = createCoreApi): CoreApi {
  const previous = process.cwd();
  process.chdir(cwd);
  try { return createClient(); } finally { process.chdir(previous); }
}

function initializeGitFixture(cwd: string, home: string): void {
  fs.mkdirSync(cwd);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "gitconfig"), "[user]\n\tname = Documentation Test\n\temail = docs@example.invalid\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n", "utf8");
  for (const key of isolatedEnvironmentKeys) delete process.env[key];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Documentation Test", GIT_AUTHOR_EMAIL: "docs@example.invalid", GIT_COMMITTER_NAME: "Documentation Test", GIT_COMMITTER_EMAIL: "docs@example.invalid" });
  fs.writeFileSync(path.join(cwd, ".gitignore"), "project-docs/\n");
  execFileSync("git", ["init", "--initial-branch=main", "--template="], { cwd, windowsHide: true, stdio: "pipe" });
  execFileSync("git", ["add", "--", ".gitignore"], { cwd, windowsHide: true, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgSign=false", "commit", "-m", "isolated documentation infrastructure"], { cwd, windowsHide: true, stdio: "pipe" });
  expect(path.resolve(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", windowsHide: true }).trim()).toLowerCase()).toBe(cwd.toLowerCase());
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

function apiMethods(): Map<string, string[]> {
  const tree = ast("src/api/types.ts"), definitions = new Map(tree.statements.filter(ts.isInterfaceDeclaration).map((item) => [item.name.text, item]));
  const expected = new Map<string, string[]>();
  for (const group of definitions.get("CoreApi")!.members) {
    if (!ts.isPropertySignature(group) || !group.type || !ts.isTypeReferenceNode(group.type)) throw new Error("CoreApi group is not explicit");
    for (const method of definitions.get(group.type.typeName.getText(tree))!.members) {
      if (!ts.isMethodSignature(method) || !method.type) throw new Error("Public method needs concrete type");
      const name = propertyName(group.name) + "." + propertyName(method.name);
      const typeParameters = method.typeParameters?.map((parameter) => parameter.getText(tree));
      const generic = typeParameters === undefined ? "" : `<${typeParameters.join(",")}>`;
      const parameters = method.parameters.map((parameter) => parameter.getText(tree)).join(",");
      const signature = `core.${name}${generic}(${parameters}):${method.type.getText(tree)}`;
      expected.set(name, [...expected.get(name) ?? [], signature]);
    }
  }
  return expected;
}

function checkNamedMethods(text: string): void {
  const methods = apiMethods();
  expect(methods.size).toBe(47);
  const headings = [...text.matchAll(/^### `core\.([\w]+\.[\w]+)`$/gm)];
  expect(headings.map((heading) => heading[1]).sort()).toEqual([...methods.keys()].sort());

  const compact = (value: string) => value
    .replace(/\\\|/g, "|")
    .replace(/\((GenerationReceipt|DeletionReceipt)\)/g, "$1")
    .replace(/\s+/g, "");
  for (const [name, signatures] of methods) {
    const row = documentedMethodRow(NODE_REFERENCE, `core.${name}`, "调用签名");
    for (const signature of signatures) expect(compact(row), name).toContain(compact(signature));
  }
  const runtime = Object.entries(createCoreApi()).flatMap(([group, methods]) =>
    Object.entries(methods).map(([name, method]) => {
      expect(method, `${group}.${name}`).toBeTypeOf("function");
      return `${group}.${name}`;
    }));
  expect(runtime.sort()).toEqual([...methods.keys()].sort());
}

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

function trackedDocumentationCarrierDeclaration(file: typeof NODE_REFERENCE): void {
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
  const file = path.join(ROOT, NODE_REFERENCE);
  const before = fs.readFileSync(file);
  expect(Date.now() - trackedDocumentationStarted).toBeLessThan(20_000);
  try { work(); } finally {
    expect(fs.readFileSync(file), `${NODE_REFERENCE} stays read-only`).toEqual(before);
    expect(Date.now() - trackedDocumentationStarted, "complete short documentation scope budget").toBeLessThanOrEqual(20_000);
  }
}

function ordinaryDocumentationDecisions(file: typeof NODE_REFERENCE): void {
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

function documentedMethodRows(file: typeof NODE_REFERENCE, method: string): string[][] {
  const lines = document(file).split("\n");
  const heading = "### `" + method + "`";
  const start = lines.indexOf(heading);
  expect(start, file + " has a dedicated entry for " + method).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, index) => index > start && /^#{2,3} /u.test(line));
  return trackedDocumentationTables(lines.slice(start + 1, end < 0 ? undefined : end).join("\n")).flat();
}

function documentedMethodRow(file: typeof NODE_REFERENCE, method: string, label: string): string {
  const rows = documentedMethodRows(file, method).filter((row) => trackedDocumentationField(row[0] ?? "") === label);
  expect(rows, method + " documents " + label + " in its own table").toHaveLength(1);
  return rows[0]!.slice(1).join(" ").replaceAll("`", "");
}

function checkDocumentedLayerConfirmations(file: typeof NODE_REFERENCE): void {
  for (const layer of ["prd", "fsd", "tdd"]) {
    const method = `core.${layer}.confirm`;
    const result = documentedMethodRow(file, method, "返回分支");
    expect(result).toMatch(/confirmed_batches\?:\s*string\[\]/u);
    expect(result).toMatch(/普通[^。]*确认[^。]*confirmed_batches|confirmed_batches[^。]*普通[^。]*确认/u);
    expect(result).toMatch(/按生效顺序[^。]*(?:批次 ID|变更批次)/u);
    expect(result).toMatch(/(?:无|没有)[^。]*\[\]/u);
    expect(result).toMatch(/兼容[^。]*可(?:以)?省略/u);
    if (layer === "fsd") expect(result).toMatch(/只读预览[^；。]*不含[^；。]*confirmed_batches/u);
  }
}

type GenerateFileAndTests = (
  core: CoreApi,
  version: string,
  prepareDesign: (core: CoreApi, version: string) => Promise<string>,
  generate: (delivery: MemoryDelivery) => Promise<void>,
) => Promise<GenerationVerification>;

type PrepareReferencedBundle = (
  core: CoreApi, version: string, root: string, output: "memory" | "file",
) => Promise<{
  body: string;
  targetState: "loaded" | "absent";
  delivery: { generation_token: string; bundle_path?: string };
}>;

function loadNodeExample(
  exports: Record<string, unknown>, fragment: string, expose = "",
  requireModule: (id: string) => unknown = createRequire(import.meta.url),
): void {
  const compiled = ts.transpileModule(exampleContaining(fragment), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    reportDiagnostics: true,
  });
  expect(compiled.diagnostics).toEqual([]);
  new Function("exports", "require", "readResult", "readTextRef", "checkDelivery", compiled.outputText + expose)(
    exports, requireModule, unwrap, exports.readTextRef, exports.checkDelivery,
  );
}

type ProjectRunner = NonNullable<AcceptanceSetInput["runner"]>;

function documentedRunner(text: string): ProjectRunner {
  const examples = fences(text).filter(({ language, text: body }) =>
    language === "json" && /"protocol"\s*:\s*"ait-test-runner\/1"/u.test(body));
  expect(examples, "one shared project runner JSON example").toHaveLength(1);
  return JSON.parse(examples[0]!.text) as ProjectRunner;
}

function acceptanceExamples(core: CoreApi) {
  const exports: Record<string, unknown> = {};
  const requireModule = createRequire(import.meta.url);
  loadNodeExample(exports, "export async function configureProjectRunner(", "",
    (id) => id === "ait-core" ? { createCoreApi: () => core } : requireModule(id));
  return {
    configureProjectRunner: exports.configureProjectRunner as (core: CoreApi, runner: ProjectRunner) => Promise<AcceptanceConfigResult>,
    confirmConfiguredVersion: exports.confirmConfiguredVersion as (version: string) => Promise<
      | { stage: "configuration" | "confirmation" }
      | { stage: "merged"; confirmed: VersionConfirmResult; merged: VersionMergeResult }
    >,
  };
}

function generationExamples() {
  const exports: Record<string, unknown> = {};
  const load = (signature: string, expose = ""): void => loadNodeExample(exports, signature, expose);
  load("export function readTextRef(");
  load("export async function prepareReferencedBundle(");
  load("export async function generateFileAndTests(", "\nexports.checkDelivery = checkDelivery;");
  load("export async function generationRepairCandidates(");
  load("export function readModelSource(");
  return {
    readModelSource: exports.readModelSource as (carrier: ModelInput, index: number) => string,
    discussPrdWithModel: exports.discussPrdWithModel as (
      core: CoreApi, id: string, request: string,
      model: (text: string) => Promise<{ decisions: Decision[]; graph: GraphChanges }>,
    ) => Promise<{ written: EvolutionWrittenResult; firstSource: string | null }>,
    readModelReview: exports.readModelReview as (
      core: CoreApi, model: (text: string) => Promise<void>,
    ) => Promise<{ review: ModelInterfaceReviewContext; firstSource: string | null }>,
    generateWithModel: exports.generateWithModel as (
      core: CoreApi, version: string, owner: string, output: "memory" | "file",
      model: (text: string) => Promise<string>,
      writeTarget: (target: string, content: string) => Promise<void>,
    ) => Promise<GenerationReceipt>,
    generateFileAndTests: exports.generateFileAndTests as GenerateFileAndTests,
    prepareReferencedBundle: exports.prepareReferencedBundle as PrepareReferencedBundle,
    generationRepairCandidates: exports.generationRepairCandidates as (core: CoreApi, version: string) => Promise<{
      passed: boolean;
      candidates: GenerationItemStatus[];
      deferred: GenerationVerification["findings"];
    }>,
    regenerateCandidate: exports.regenerateCandidate as (
      core: CoreApi, version: string, item: GenerationItemStatus, generate: (delivery: MemoryDelivery) => Promise<void>,
    ) => Promise<GenerationReceipt>,
  };
}

function fixtureGraph(): GraphChanges {
  return {
    nodes: { set: [], remove: [] }, add: [], remove: [],
    artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] },
    interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] },
  };
}

const examplePrd = "[PRD]-greeting";
const exampleRequirement = `${examplePrd}:greeting`;
const greetingRequirement = (acceptance: string): string => [
  `<!-- @id:${exampleRequirement} -->`, "### 本地语言问候", "",
  "**用户故事:** 作为访问者，我希望收到保留姓名汉字的问候，以便正确显示姓名。", "",
  "#### 验收标准", `1. ${acceptance}`, "",
].join("\n");
const exampleFsd = "[FSD]-greeting";
const exampleLeaf = `${exampleFsd}:greeting`;
const exampleModule = `${exampleFsd}:TEST`;
const exampleRoot = "[TDD]-greeting";
const exampleUnit = `${exampleRoot}:TEST`;
const exampleTargets = {
  "tdd-root": "src/greeting.cjs",
  "tdd-test": "tests/greeting-unit.cjs",
  "fsd-test": "tests/greeting-module.cjs",
} as const;
const exampleUnitRun = { id: "greeting-unit", scenario_chunk: null, execution: { select: "file" as const } };
const exampleGroupRuns = [
  { id: "greeting-module", scenario_chunk: exampleModule,
    execution: { select: { group: "greeting-text" }, prepare: ["fixtures"] } },
  { id: "greeting-module-invalid", scenario_chunk: null,
    execution: { select: { group: "greeting-invalid" }, after: [{ test: exampleModule, run: "greeting-module" }],
      prepare: ["fixtures"], timeoutMs: 90_000 } },
] satisfies TestBinding["runs"];
const exampleModuleInventory = [
  { file: exampleTargets["fsd-test"], name: "greeting-text > returns the visitor's greeting" },
  { file: exampleTargets["fsd-test"], name: "greeting-invalid > rejects non-string input" },
] as const;
const fixtureArgument = "示例 数据/输入 & 输出.json";

function exampleModuleProgram(): string {
  return sessionTestProgram({
    "greeting-module": "assert.equal(require('../src/greeting.cjs')('访问者'), '你好，访问者');",
    "greeting-module-invalid": "assert.throws(() => require('../src/greeting.cjs')(1), TypeError);",
  }, Object.fromEntries(exampleGroupRuns.map(({ id, execution }) => [id, execution.select.group])));
}

async function writeExampleDesign(core: CoreApi, examples: ReturnType<typeof generationExamples>): Promise<string> {
  const protocol = "spec-evolution/1" as const;
  const analyze = { protocol, kind: "analyze" } as const;
  const userRequest = "向用户显示保留姓名汉字的问候。";
  const prdIntent = { id: examplePrd, file: `prd/${examplePrd}.md` };
  const fsdIntent = { id: exampleFsd, file: `fsd/${exampleFsd}.md`, parent: examplePrd };
  const tddIntent = { id: exampleRoot, file: `tdd/${exampleRoot}.md`, parent: exampleLeaf };
  const add = (id: string, file: string, after_chunk: string | null, body: string): Decision => ({
    action: "add", id, reason: "Specify the greeting and how its Chinese text is retained.", placement: { file, after_chunk }, content: `<!-- @id:${id} -->\n${body}\n`,
  });
  const token = (result: Awaited<ReturnType<CoreApi["prd"]["create"]>>): string => {
    const discussion = unwrap(result);
    if (discussion.mode !== "discussion-context" || discussion.evolution === undefined) {
      throw new Error("The consumer requires the full analysis returned by the public API");
    }
    return discussion.context_token;
  };
  const prdGraph = fixtureGraph();
  prdGraph.nodes.set.push(
    { id: examplePrd, file: prdIntent.file, layer: "prd", role: "root", containing_chunk: null },
    { id: exampleRequirement, file: prdIntent.file, layer: "prd", role: "responsibility", containing_chunk: examplePrd },
  );
  const prdToken = token(await core.prd.create({ ...prdIntent, evolution: { ...analyze, userRequest } }));
  unwrap(await core.prd.create({ ...prdIntent, contextToken: prdToken, evolution: {
    protocol, kind: "apply", userRequest, graph: prdGraph,
    decisions: [
      add(examplePrd, prdIntent.file, null, `## 问候需求\n\n${userRequest}`),
      { id: exampleRequirement, action: "add", reason: "Establish the user-visible greeting.",
        placement: { file: prdIntent.file, after_chunk: examplePrd },
        content: greetingRequirement("WHEN 输入「访问者」 THEN 系统 SHALL 返回「你好，访问者」。") },
    ],
  } }));
  const prdAnalysis = { ...analyze, userRequest };
  const inlinePrd = unwrap(await core.prd.create({ id: examplePrd, evolution: prdAnalysis }));
  if (inlinePrd.mode !== "discussion-context" || inlinePrd.evolution === undefined) {
    throw new Error("The documented PRD example needs its complete inline counterpart");
  }
  const modeledPrd = unwrap(await core.prd.create({
    id: examplePrd, evolution: { ...prdAnalysis, contentMode: "model" },
  }));
  expect(modeledPrd).toMatchObject({ mode: "discussion-context-model", id: examplePrd });
  expect(modeledPrd).not.toHaveProperty("background");
  expect(modeledPrd).not.toHaveProperty("texts");
  expect(modeledPrd.evolution.sources.map(({ content_ref, ...identity }) => ({
    ...identity, content: examples.readModelSource(modeledPrd.model_input, content_ref),
  }))).toEqual(inlinePrd.evolution.sources);
  expect(modeledPrd.evolution.original_request).toBe(userRequest);
  expect(modeledPrd.model_input.text).toContain(userRequest);
  expect(inlinePrd.background).toContain("本地语言问候");
  const discussion = await examples.discussPrdWithModel(core, examplePrd, userRequest, async (...args) => {
    expect(args).toEqual([modeledPrd.model_input.text]);
    return { decisions: [], graph: fixtureGraph() };
  });
  expect(discussion.firstSource).toBe(inlinePrd.evolution.sources[0]?.content ?? null);
  expect(discussion.written).toMatchObject({ id: examplePrd, chunks: [], evolution: { decisions: [] } });
  unwrap(await core.prd.confirm());

  const fsdGraph = fixtureGraph();
  fsdGraph.nodes.set.push(
    { id: exampleFsd, file: fsdIntent.file, layer: "fsd", role: "root", containing_chunk: null },
    { id: exampleLeaf, file: fsdIntent.file, layer: "fsd", role: "responsibility", containing_chunk: exampleFsd },
    { id: exampleModule, file: fsdIntent.file, layer: "fsd", role: "test", containing_chunk: exampleFsd },
  );
  const moduleCoverage = (unit_targets: string[]): TestBinding => ({
    test_chunk: exampleModule, kind: "module", subjects: [exampleLeaf], child_tests: [], unit_targets,
    test_tdd_roots: [], runs: exampleGroupRuns,
  });
  fsdGraph.add.push({ src: examplePrd, dst: exampleFsd, rel: "derives" });
  fsdGraph.artifacts.set.push({ owner_chunk: exampleModule, target_file: exampleTargets["fsd-test"] });
  fsdGraph.tests.set.push(moduleCoverage([]));
  const fsdToken = token(await core.fsd.create({ ...fsdIntent, evolution: analyze }));
  unwrap(await core.fsd.create({ ...fsdIntent, contextToken: fsdToken, evolution: {
    protocol, kind: "apply", graph: fsdGraph, decisions: [
      add(exampleFsd, fsdIntent.file, null, "## 问候模块\n\n显示问候。\n\n### 对外接口\n\n`greet(name: string): string` 返回带原样姓名的问候。无默认参数；非字符串抛出 `TypeError`。"),
      add(exampleLeaf, fsdIntent.file, exampleFsd, "## 格式化\n\n输入用户姓名，输出保留输入汉字的问候。\n\n### 对外接口"),
      add(exampleModule, fsdIntent.file, exampleLeaf, "## 模块验收\n\n1. WHEN 调用模块公开的 `greet` 并传入「访问者」 THEN 验证返回「你好，访问者」。\n2. WHEN 传入非字符串 THEN 验证抛出 `TypeError`。\n\n### 对外接口"),
    ],
  } }));
  const review = unwrap(await core.fsd.confirm({ reviewContext: true }));
  const beforePreview = unwrap(await core.session.get());
  expect(await Reflect.apply(core.fsd.confirm, core.fsd, [{ contentMode: "model" }]))
    .toMatchObject({ ok: false, code: "USAGE_ERROR" });
  let reviewText: string | undefined;
  const modeled = await examples.readModelReview(core, async (...args) => {
    expect(args).toHaveLength(1);
    [reviewText] = args;
  });
  const { model_input, sources, ...reviewIdentity } = modeled.review;
  expect(reviewText).toBe(model_input.text);
  expect(reviewText).toContain("返回带原样姓名的问候");
  expect({
    ...reviewIdentity,
    sources: sources.map(({ content_ref, ...identity }) => ({
      ...identity, content: examples.readModelSource(model_input, content_ref),
    })),
  }).toEqual(review);
  expect(modeled.firstSource).toBe(review.sources[0]?.content ?? null);
  expect(unwrap(await core.session.get())).toEqual(beforePreview);
  expect(review.targets.map((target) => target.target_chunk)).toEqual([exampleFsd]);
  unwrap(await core.fsd.confirm({ review: {
    protocol: review.protocol, mutationId: "node-api-greeting-review", requestFingerprint: review.request_fingerprint,
    reviewer: { kind: "model", identity: "node-api-documentation-fixture" },
    items: review.targets.map((target) => {
      const source = review.sources.find((entry) => entry.chunk_id === target.target_chunk);
      if (source === undefined) throw new Error(`Missing review source for ${target.target_chunk}`);
      const anchors = [{ sourceId: source.source_id, startLine: 1, endLine: source.content.trimEnd().split("\n").length }];
      return {
        targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
        checks: target.criteria.map((criterion) => ({
          criterion, anchors, verdict: "supported" as const,
          rationale: "The module declares one synchronous greet call with a required string, a Unicode string return and TypeError for invalid input.",
        })),
        scenarios: target.required_scenario_kinds.map((kind) => ({
          id: `greeting-${kind}`, kind, basis: anchors, api: "greet",
          inputJson: JSON.stringify({ name: kind === "invalid_input" ? 1 : "访问者" }),
          expectedResultJson: JSON.stringify(kind === "invalid_input" ? { error: "TypeError" } : "你好，访问者"),
          continuation: kind === "invalid_input" ? "Ask for a name as text." : "Display the formatted greeting to the visitor.",
        })),
      };
    }),
  } }));

  const tddGraph = fixtureGraph();
  tddGraph.nodes.set.push(
    { id: exampleRoot, file: tddIntent.file, layer: "tdd", role: "root", containing_chunk: null },
    { id: exampleUnit, file: tddIntent.file, layer: "tdd", role: "test", containing_chunk: exampleRoot },
  );
  tddGraph.add.push({ src: exampleLeaf, dst: exampleRoot, rel: "details" });
  tddGraph.artifacts.set.push(
    { owner_chunk: exampleRoot, target_file: exampleTargets["tdd-root"] },
    { owner_chunk: exampleUnit, target_file: exampleTargets["tdd-test"] },
  );
  tddGraph.tests.set.push({
    test_chunk: exampleUnit, kind: "unit", subjects: [exampleRoot], child_tests: [], unit_targets: [],
    test_tdd_roots: [], runs: [exampleUnitRun],
  }, moduleCoverage([exampleUnit]));
  const tddToken = token(await core.tdd.create({ ...tddIntent, evolution: analyze }));
  const written = unwrap(await core.tdd.create({ ...tddIntent, contextToken: tddToken, evolution: {
    protocol, kind: "apply", graph: tddGraph, decisions: [
      add(exampleRoot, tddIntent.file, null, "## 问候实现\n\n加上问候前缀并完整保留中文姓名。参数非字符串时抛出 `TypeError`。\n\n### 对外接口\n\n以 CommonJS 默认导出 `greet(name)`。"),
      add(exampleUnit, tddIntent.file, exampleRoot, "## 单元测试\n\n1. WHEN `greet` 收到「世界」 THEN 验证姓名按 UTF-8 原样保留。\n2. WHEN `greet` 收到非字符串 THEN 断言抛出 `TypeError`。"),
    ],
  } }));
  if (written.mode !== "written") throw new Error("The design callback did not write the TDD");
  return written.id;
}

describe("unit_api_docs", () => {
  it("documents confirmed design batches, their complete downstream source and final confirmation scheduling in each method table", () => {
    const file = NODE_REFERENCE;
    checkDocumentedLayerConfirmations(file);
    const structuralEdges = [
      ["core.fsd.create", "/2 顶层结构边", "derives"],
      ["core.fsd.decompose", "/2 子模块结构边", "decomposes"],
      ["core.tdd.create", "/2 普通制品结构边", "details"],
    ] as const;
    for (const [method, label, relation] of structuralEdges) {
      const row = documentedMethodRow(file, method, label);
      expect(row).toContain("evolution.graph.add");
      expect(row).toContain('rel:"' + relation + '"');
      expect(row).toContain("必填");
    }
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
    expect(schedule).toMatch(/物理 CPU 核心总数[^。]*准备任务与实际运行项共享的并发上限/u);
    expect(schedule).toMatch(/等待依赖的会话入口不占执行名额/u);
    expect(schedule).toMatch(/after[^。]*直接前置实际成功[^。]*结果[^。]*可靠保存/u);
    expect(schedule).toMatch(/直接后继[^。]*通过结果成功保存后才可启动/u);
    expect(schedule).toMatch(/失败或超时[^。]*阻断依赖分支[^。]*not_run[^。]*reason[^。]*started_at[^。]*finished_at[^。]*exit_code 为 null/u);
    expect(schedule).toMatch(/其他就绪分支继续执行/u);
    const result = documentedMethodRow(file, "core.version.confirm", "acceptance");
    expect(result).toMatch(/layered\.evidence[^。]*计划顺序[^。]*run_id/u);
    expect(result).toMatch(/同轮保留的通过项[^。]*原 run_id[^。]*evidence_id[^。]*started_at[^。]*finished_at[^。]*原执行结果[^。]*本次重跑[^。]*新证据/u);
  });
  it("documents project-public interface registration and correction of an inherited top-level responsibility", () => {
    const file = NODE_REFERENCE;
    const create = "core.fsd.create";
    const registration = documentedMethodRow(file, create, "evolution.graph.interfaces.set / remove");
    expect(registration).toMatch(/普通顶层 FSD 的职责[^。]*project_public:true[^。]*模块专用符号省略/u);
    expect(registration).toMatch(/定义和实现[^。]*实际结构承接范围[^。]*有效声明/u);
    for (const code of ["USAGE_ERROR", "MUTATION_CONFLICT", "INTERFACE_MISSING", "SOURCE_MISSING"]) {
      expect(registration).toContain(code);
    }
    const exports = documentedMethodRow(file, "core.graph.export", "data.specs[].metadata.interface_exports");
    expect(exports).toContain("projectPublic?:true");
    expect(exports).toMatch(/只有显式项目公开登记带 projectPublic:true[^。]*。历史导出保留当版原值/u);
    const rootTest = documentedMethodRow(file, "core.delivery.prepare", "根模块 TEST 的公开调用来源");
    expect(rootTest).toMatch(/FSD 根自己的接口区段可为空[^。]*。[^。]*有效图[^。]*project_public:true/u);
    expect(rootTest).toMatch(/真实定义[^。]*签名、参数、返回、错误[^。]*递归[^。]*类型/u);
    expect(rootTest).toMatch(/模块专用符号仅按原模块边界[^。]*子模块 TEST 正文、测试代码与执行结果均不进入/u);

    const register = exampleContaining("export async function registerOrderInterfaces(");
    expect(register).toMatch(/Pick<OrderApi\.InterfaceBinding,\s*"boundary_chunk"\s*\|\s*"definition_chunk"\s*\|\s*"implementation_chunk">/u);
    expect(register).toMatch(/new Set\(\[locations\.definition_chunk, locations\.implementation_chunk\]\)/u);
    expect(register).toMatch(/kind:\s*"analyze",\s*includeChunkIds/u);
    expect(register).toMatch(/graph\.interfaces\.set\.push\(\s*\{\s*\.\.\.locations,\s*symbol:\s*"readOrder",\s*project_public:\s*true\s*\},\s*\{\s*\.\.\.locations,\s*symbol:\s*"readOrderCache"\s*\},?\s*\)/u);
    expect(register).toMatch(/contextToken:\s*discussed\.context_token,\s*evolution:\s*\{[^}]*kind:\s*"apply",\s*includeChunkIds,\s*decisions:\s*\[\],\s*graph/u);

    expect(documentedMethodRow(file, create, "顶层与下层来源"))
      .toMatch(/完整已确认 PRD 和现有顶层 FSD 全文[^。]*PRD 空差异/u);
    const correction = documentedMethodRow(file, create, "顶层已有职责纠错");
    expect(correction).toMatch(/PRD 空差异提交并确认后[^。]*没有其他上游变更或 FSD 待办[^。]*唯一 derives/u);
    expect(correction).toMatch(/evolution\.upstream_changes 可为 \[\][^。]*evolution\.required_decisions/u);
    expect(correction).toMatch(/原职责 ID[^。]*context_token[^。]*modify[^。]*完整新正文、修正理由/u);
    const correct = exampleContaining("export async function correctTopLevelFsd(");
    expect(correct).toMatch(/core\.graph\.export\(\{ version \}\)[\s\S]*edge\.rel === "derives"[\s\S]*derivesEdges\.length !== 1/u);
    expect(correct).toMatch(/await applyPrdRevision\([\s\S]*?await checkRequirement\(discussion\);\s*return null;[\s\S]*?await core\.prd\.confirm\(\)[\s\S]*?kind:\s*"analyze"/u);
    expect(correct).toMatch(/analyzed\.evolution\.required_decisions[\s\S]*?node\.metadata\.role === "responsibility"[\s\S]*?proposeCorrection\(\{ \.\.\.analyzed, evolution: analyzed\.evolution \}, targets\)/u);
    expect(correct).toMatch(/targets\.includes\(change\.id\)[\s\S]*?\.\.\.intent, contextToken:\s*analyzed\.context_token,[\s\S]*?kind:\s*"apply",\s*decisions:\s*\[change\],\s*graph:\s*emptyGraphChanges\(\)/u);
  });

  it("describes exact public unions, capability checks and complete requirement sources", () => {
    const text = document(NODE_REFERENCE);
    checkNamedMethods(text);
    expect(text.split("\n\n")[1]).toMatch(/随包提供的公开 Node 接口[\s\S]*core\.governance\.getPolicy\(\)[^。]*package_version[^。]*capabilities/u);

    const init = "core.project.init";
    expect(documentedMethodRow(NODE_REFERENCE, init, "data.ok"))
      .toMatch(/外层\s*ok:\s*true[^。]*检查已执行[^。]*data\.ok:\s*true/u);
    const missing = documentedMethodRow(NODE_REFERENCE, init, "data.missing");
    expect(missing).toMatch(/入口(?:文件|脚本)?确实缺失[^。]*才[^。]*项目相对路径/u);
    expect(missing).toMatch(/数组为空[^。]*data\.ok[^。]*就绪/u);
    const wrapperIssue = documentedMethodRow(NODE_REFERENCE, init, "data.wrapper_issue");
    expect(wrapperIssue).toMatch(/^"missing"\s*\|\s*"not_executable"\s*\|\s*"mismatch"\s+input\.check\s*=\s*true/u);
    expect(wrapperIssue).toMatch(/\bmissing\b\s*表示[^。]*入口(?:文件|脚本)?缺失/u);
    expect(wrapperIssue).toMatch(/\bnot_executable\b\s*表示[^。]*脚本[^。]*无法[^。]*执行[^。]*模板损坏/u);
    expect(wrapperIssue).toMatch(/\bmismatch\b\s*表示[^。]*合法脚本[^。]*(?:期望|预期)入口(?:不同|不一致|不符)/u);
    expect(wrapperIssue).toMatch(/三种原因[^。]*data\.ok\s*为\s*false/u);
    expect(wrapperIssue).toMatch(/(?:健康|正常)[^。]*省略[^。]*字段/u);

    const initUsage = documentedMethodRow(NODE_REFERENCE, init, "Node 用法");
    expect(initUsage).toMatch(/core\.project\.init\(\{\s*check:\s*true\s*\}\)[^。]*只读[^。]*外层\s*ok[^。]*data\.ok/u);
    expect(initUsage).toMatch(/core\.project\.init\(\{\s*refreshWrapper:\s*true\s*\}\)[^。]*(?:单独|显式)刷新/u);
    expect(documentedMethodRow(NODE_REFERENCE, init, "check + refreshWrapper"))
      .toMatch(/均为\s*true[^。]*互斥[^。]*USAGE_ERROR[^。]*不执行[^。]*检查、刷新或初始化/u);
    expect(documentedMethodRow(NODE_REFERENCE, init, "错误、前置条件与副作用"))
      .toMatch(/检查分支只读[^。]*。[^。]*WRAPPER_PATH_UNRESOLVED/u);
    const initSection = text.split('### `core.project.init`')[1]?.split(/^### /mu)[0];
    expect(initSection?.replaceAll("`", ""))
      .toMatch(/旧版检查结果[^。]*只提供[^。]*\bok\b[^。]*\bmissing\b[^。]*data\.ok[^。]*就绪/u);

    const publish = "core.publish.push";
    expect(documentedMethodRow(NODE_REFERENCE, publish, "input.dryRun")).toMatch(/缺省\s*false/u);
    expect(documentedMethodRow(NODE_REFERENCE, publish, "data.host")).toMatch(/status[^。]*detail。[^。]*not_applicable[^。]*仍可发布文档。[^。]*缺失或损坏[^。]*错误/u);
    expect(documentedMethodRow(NODE_REFERENCE, publish, "data.docs")).toMatch(/PushResult.*host 分别判断/u);
    for (const method of ["core.project.clone", "core.project.setRepositories"]) {
      const addressRules = documentedMethodRow(NODE_REFERENCE, method, "调用与缺省语义");
      expect(addressRules).toMatch(/合法 HTTPS、SSH、(?:SCP|scp)[^。]*(?:相对于宿主项目根[^。]*路径|从宿主项目根定位[^。]*相对路径)/u);
      expect(addressRules).toMatch(/空格[^。]*Unicode/u);
      expect(addressRules).toMatch(/拒绝[^。]*绝对[^。]*盘符[^。]*UNC[^。]*file URL/u);
      expect(documentedMethodRow(NODE_REFERENCE, method, "Node 用法")).toMatch(/\.\.\/共享 仓库/u);
    }
    expect(documentedMethodRow(NODE_REFERENCE, publish, "v1 能力"))
      .toMatch(/publication_details\s*===\s*1.*publication:\s*PublicationResult.*status\s*=\s*failed/u);
    const execution = documentedMethodRow(NODE_REFERENCE, publish, "v1执行");
    expect(execution).toMatch(/dryRun:true[^。]*只读取本地引用[^。]*不访问远端或触发认证/u);
    expect(execution).toMatch(/publication\.dryRun=true.*complete=false.*codePrerequisite\.state="unverified"/u);
    expect(execution).toMatch(/先[^。]*代码当前分支[^。]*已配置的上游。[^。]*成功或已同步后[^。]*文档仓[^。]*当前分支[^。]*全部已登记的版本标签[^。]*一次推送中共同发送[^。]*使用 Git 原子推送/u);
    expect(execution).toMatch(/未登记标签不在推送范围内。[^。]*双仓[^。]*每仓各推送一次/u);
    expect(execution).toMatch(/代码分支推送失败或结果无法确认时[^。]*文档仓不执行/u);
    expect(documentedMethodRow(NODE_REFERENCE, publish, "代码绑定"))
      .toMatch(/version\.confirm[^。]*建立[^。]*代码提交绑定[^。]*version\.merge[^。]*核对绑定[^。]*文档提交和版本标签。[^。]*不重读[^。]*code_result[^。]*不复查[^。]*可达性/u);
    const codeBranch = documentedMethodRow(NODE_REFERENCE, publish, "代码分支结果");
    expect(codeBranch).toMatch(/codePrerequisite[^。]*实际代码分支推送[^。]*。[^。]*observedCommit[^。]*成功或已同步[^。]*代码分支提交/u);
    expect(codeBranch).toMatch(/requiredCommits\s*始终为\s*\[\]/u);
    const failure = documentedMethodRow(NODE_REFERENCE, publish, "v1失败");
    expect(failure).toMatch(/成功信封[^。]*逐仓及逐引用[^。]*publication\.complete=false。预检或输入错误[^。]*失败信封/u);
    expect(failure).toMatch(/代码分支推送失败或结果未知时[^。]*文档仓及其目标引用均为\s*not-run[^。]*原因见宿主结果/u);
    expect(failure.match(/\bnot-run\b/gu), "only the host prerequisite can block the document batch").toHaveLength(1);
    expect(failure).toMatch(/文档仓同批各目标的结果见\s*publication\.repositories\[\]\.refs/u);
    expect(failure).toMatch(/pushed 表示已推送，nothing 表示已同步，failed 表示明确失败，unknown 表示结果无法确认/u);
    expect(failure).toMatch(/失败或未知的原因[^。]*相应引用的 code 和 error/u);
    expect(failure).toMatch(/任一引用被拒绝时[^。]*文档仓本批全部引用均不更新/u);
    expect(failure).toMatch(/远端不支持原子推送时[^。]*文档仓报告\s*failed\s*和\s*GIT_FAILED[^。]*不降级为非原子推送/u);
    expect(failure).toMatch(/同批原本已同步的引用保留\s*nothing[^。]*与失败或结果未知的引用共存时[^。]*文档仓报告\s*partial。已成功的远端更新保留[^。]*代码仓已经成功的推送不撤回/u);
    expect(failure).toMatch(/修正原因后可再次调用[^。]*文档分支已同步也能补齐[^。]*已登记标签/u);
    expect(documentedMethodRow(NODE_REFERENCE, "core.version.merge", "前置与副作用"))
      .toMatch(/标签短名直接取\s*D\s*内\s*\.meta\.docs_ref[^。]*vx\.x/u);
    for (const term of ["required_decisions", "before_hash", "required_runs", "original_request", "TRANSPORT_RESULT_UNKNOWN", "before_interfaces", "before_dependency_uses", "publication_details", "spec-evolution/1", "InterfaceReviewSubmission", "GitCredentialRequest.attempt"]) expect(text).toContain(term);
    for (const method of ["core.delivery.prepare", "core.generation.registerReceipt"]) {
      const version = documentedMethodRow(NODE_REFERENCE, method, "data.version");
      expect(version).toMatch(/^string\s*\|\s*null/u);
      expect(version).toMatch(/活动版本(?:的字符串)?\s*ID/u);
      expect(version).toMatch(/null[^。]*兼容历史/u);
      const errors = documentedMethodRow(NODE_REFERENCE, method, "错误、前置条件与副作用");
      for (const code of ["USAGE_ERROR", "NO_ACTIVE_VERSION", "ACTIVE_VERSION_CONFLICT", "TDD_NOT_CONFIRMED"]) {
        expect(errors, method).toContain(code);
      }
      expect(errors).toMatch(/(?:本版|本轮)\s*TDD\s*(?:尚)?未有效确认/u);
      const owners = documentedMethodRow(NODE_REFERENCE, method, "data.owner_kind");
      for (const kind of Object.keys(exampleTargets)) expect(owners, method).toContain(`"${kind}"`);
    }
    const prepare = "core.delivery.prepare";
    expect(documentedMethodRow(NODE_REFERENCE, prepare, "input.version")).toMatch(/省略.*唯一活动版.*显式.*相同.*基线.*已合入.*只读/u);
    expect(documentedMethodRow(NODE_REFERENCE, prepare, "input.output")).toMatch(/默认.*memory.*file.*bundle_path/u);
    const prepareErrors = documentedMethodRow(NODE_REFERENCE, prepare, "错误、前置条件与副作用");
    expect(prepareErrors).toMatch(/baseline.*已合入.*PHASE_NOT_OPEN/u);
    expect(prepareErrors).toMatch(/VERSION_NOT_FOUND/u);
    expect(prepareErrors).toMatch(/之前|零/u);
    expect(prepareErrors).toMatch(/生成正文.*(?:签发|令牌).*写交付文件.*登记交付/u);
    const receipt = "core.generation.registerReceipt";
    expect(documentedMethodRow(NODE_REFERENCE, receipt, "input.generationToken")).toMatch(/活动版本.*generation_token.*原样/u);
    const receiptErrors = documentedMethodRow(NODE_REFERENCE, receipt, "错误、前置条件与副作用");
    expect(receiptErrors).toMatch(/读取生成正文.*写入回执.*零/u);
    expect(receiptErrors).toMatch(/基线.*历史.*令牌.*不能登记/u);
    expect(receiptErrors).toMatch(/GENERATION_TOKEN_INVALID.*GENERATION_TOKEN_STALE/u);
    const readOnly = text.split("#### 只读查询基线设计与历史回执")[1]?.split(/^### /mu)[0];
    expect(readOnly).toMatch(/graph\.export\(\{version:"baseline"\}\).*version\.list/u);
    for (const method of ["version.inspect", "graph.export", "generation.status", "generation.verifyReceipts"]) {
      expect(readOnly).toContain(`core.${method}({version})`);
    }
    expect(readOnly).toMatch(/receipt_present.*receipt_artifact_sha256.*artifact_state.*artifact_sha256/u);
    expect(text).not.toMatch(/from ['"](?:\.\.?\/|.*contracts\.js)/);
    for (const fence of fences(text).filter(({ language }) => language === "ts")) {
      const tree = ts.createSourceFile(NODE_REFERENCE, fence.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      for (const statement of tree.statements) {
        if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
        const specifier = statement.moduleSpecifier;
        if (specifier === undefined) continue;
        expect(ts.isStringLiteral(specifier) && (specifier.text === "ait-core" || isBuiltin(specifier.text)), specifier.getText(tree)).toBe(true);
      }
    }
    expect(nodeExamples().some((example) => example.includes("export async function twoRounds"))).toBe(true);
    const prd = exampleContaining("export async function applyPrdRevision(");
    expect(prd).toMatch(/kind:\s*"analyze", userRequest/u);
    expect(prd).toMatch(/await decide\(\{ \.\.\.discussed, evolution: discussed\.evolution \}\)/u);
    expect(prd).toMatch(/contextToken:\s*discussed\.context_token/u);
    expect(prd).toMatch(/decisions:\s*change === null \? \[\] : \[change\]/u);
    ordinaryDocumentationDecisions(NODE_REFERENCE);
    for (const method of ["core.prd.create", "core.fsd.create", "core.fsd.decompose", "core.tdd.create"]) {
      const mode = documentedMethodRow(NODE_REFERENCE, method, "evolution.contentMode");
      expect(mode).toMatch(/仅 analyze[^。]*默认.*inline/u);
      expect(mode).toMatch(/apply[^。]*USAGE_ERROR/u);
      expect(documentedMethodRow(NODE_REFERENCE, method, "discussion-context-references")).toMatch(/texts.*background_refs.*content_ref/u);
      expect(documentedMethodRow(NODE_REFERENCE, method, "model 成功分支"))
        .toMatch(/discussion-context-model.*context_token.*model_input.*content_ref.*before_ref.*after_ref/u);
    }
    expect(documentedMethodRow(NODE_REFERENCE, "core.version.inspect", "evolution.pending[].targets")).toMatch(/blocked_by.*source_id.*confirmation_id.*batch_id/u);
    expect(documentedMethodRow(NODE_REFERENCE, "core.graph.export", "调用与缺省语义")).toMatch(/正式基线.*完整有效图.*空增量.*继承/u);
    const reviewMode = documentedMethodRow(NODE_REFERENCE, "core.fsd.confirm", "参数与默认");
    expect(reviewMode).toMatch(/reviewContext:true.*contentMode:"model".*省略.*InterfaceReviewContext/u);
    expect(reviewMode).toMatch(/非法组合.*USAGE_ERROR/u);
    expect(documentedMethodRow(NODE_REFERENCE, "core.fsd.confirm", "返回分支"))
      .toMatch(/request_fingerprint.*targets.*ModelInterfaceReviewContext.*content_ref.*model_input\.text/u);
    expect(documentedMethodRow(NODE_REFERENCE, "core.delivery.prepare", "input.contentMode"))
      .toMatch(/默认.*inline.*references.*model_input:1.*model.*UTF-8 JSON/u);
    expect(documentedMethodRow(NODE_REFERENCE, "core.delivery.prepare", "data.model_input"))
      .toMatch(/text.*有序 UTF-8 半开区间.*bundle_path.*JSON/u);
    const modelGuide = text.split("## 模型阅读载体的完整消费")[1]?.split(/^## /mu)[0];
    expect(modelGuide).toMatch(/只将该 `text` 送给模型/u);
    expect(modelGuide).toMatch(/UTF-8 字节计，起点包含、终点排除。按原顺序连接/u);
    expect(modelGuide).toMatch(/ranges:\[\][^。]*空正文[^。]*before_ref:null[^。]*after_ref:null/u);

    const acceptanceSet = "core.acceptance.set";
    const setInput = documentedMethodRow(NODE_REFERENCE, acceptanceSet, "参数与默认");
    expect(setInput).toMatch(/\{runner\}[^。]*。[^。]*\{command,plan\?\}[^。]*。两个分支互斥/u);
    expect(setInput).toMatch(/plan\.version.*"current".*唯一活动版本/u);
    expect(documentedMethodRow(NODE_REFERENCE, acceptanceSet, "项目配置")).toMatch(/共享配置[^。]*后续版本/u);
    expect(documentedMethodRow(NODE_REFERENCE, acceptanceSet, "runner.file"))
      .toMatch(/只有一项且选择整文件[^。]*file[^。]*独立参数传入\s*\{file\}/u);
    const session = documentedMethodRow(NODE_REFERENCE, acceptanceSet, "runner.session");
    expect(session).toMatch(/可选。[^。]*多个必需项时必须配置[^。]*分组[^。]*list/u);
    expect(session).toMatch(/属主及绑定文件启动一次共享进程[^。]*。[^。]*补验只剩一项[^。]*session/u);
    expect(session).toMatch(/独立参数传入\s*\{file\}[^。]*禁止[^。]*\{group\}[^。]*\{groupPattern\}[^。]*\{runId\}/u);
    expect(documentedMethodRow(NODE_REFERENCE, acceptanceSet, "runner.group / runner.list"))
      .toMatch(/只有一个分组项时用 group[^。]*\{file\}[^。]*\{group\}[^。]*\{groupPattern\}[^。]*。[^。]*list[^。]*绑定文件[^。]*\{file\}/u);
    expect(documentedMethodRow(NODE_REFERENCE, acceptanceSet, "错误"))
      .toMatch(/ACCEPTANCE_PLAN_REQUIRED[^。]*details\.issues[^。]*ACCEPTANCE_RUN_NOT_CONFIGURED[^。]*TEST[^。]*绑定文件[^。]*运行项[^。]*所缺入口/u);
    expect(text).toMatch(/省略 `session` 的旧项目运行器配置仍可读取和登记[^。]*单项整文件或单项分组/u);
    const protocol = text.split("#### 共用入口的逐行协议")[1]?.split(/^#### /mu)[0];
    expect(protocol).toMatch(/UTF-8 逐行 JSON[^。]*完整对象[^。]*换行符结束/u);
    expect(protocol).toMatch(/type:"run"[^\n]*id:string[^\n]*testChunkId:string[^\n]*file:string[^\n]*select:[^\n]*timeoutMs:number/u);
    expect(protocol).toMatch(/type:"started"[^\n]*id:string[^\n]*select:/u);
    expect(protocol).toMatch(/type:"result"[^\n]*id:string[^\n]*select:[^\n]*status:[^\n]*exitCode:[^\n]*signal:[^\n]*count:[^\n]*reason:/u);
    expect(protocol).toMatch(/type:"cancel"[^\n]*id:string[^\n]*只中止这个 ID 对应的执行/u);
    expect(protocol).toMatch(/所有选中用例和钩子均已完成[^。]*count > 0[^。]*exitCode:0[^。]*signal:null[^。]*reason:null/u);
    expect(protocol).toMatch(/共享进程的退出码不能代替分项状态。[^。]*关闭标准输入/u);
    expect(protocol).toMatch(/前置实际通过且已保存后才能放行/u);
    expect(documentedMethodRow(NODE_REFERENCE, acceptanceSet, "runner.prepare")).toMatch(/Record<string,string\[\]>.*execution\.prepare/u);
    expect(documentedMethodRow(NODE_REFERENCE, acceptanceSet, "runner.timeoutMs")).toMatch(/600000.*1\.\.2147483647/u);
    expect(documentedMethodRow(NODE_REFERENCE, "core.generation.registerReceipt", "图模式 TEST 入口核验"))
      .toMatch(/绑定文件.*list[^。]*唯一非空组[^。]*。[^。]*错文件[^。]*空组[^。]*GENERATION_INVALID/u);
    expect(documentedMethodRow(NODE_REFERENCE, acceptanceSet, "run.command")).toMatch(/argv.*互斥/u);
    expect(documentedMethodRow(NODE_REFERENCE, acceptanceSet, "run.argv")).toMatch(/string\[\].*工具名.*逐项原样传递.*项目根/u);
    expect(documentedMethodRow(NODE_REFERENCE, acceptanceSet, "返回分支")).toMatch(/layered\.plan\.version.*实际版本号/u);

    const documentedTypes = ts.createSourceFile(NODE_REFERENCE, referenceTypes(NODE_REFERENCE), ts.ScriptTarget.Latest, true);
    const publicTypes = ast("src/api/types.ts");
    for (const name of ["AcceptanceRun", "AcceptancePlan", "InterfaceBinding", "TestRunExecution"]) {
      const declaration = (tree: ts.SourceFile) => tree.statements
        .find((node) => ts.isInterfaceDeclaration(node) && node.name.text === name)?.getText(tree).replace(/\s+/gu, " ");
      const expected = declaration(publicTypes);
      expect(expected, "public declaration for " + name).toBeDefined();
      expect(declaration(documentedTypes), "documented declaration for " + name).toBe(expected);
    }

    const setUnion = (tree: ts.SourceFile) => tree.statements.filter(ts.isTypeAliasDeclaration)
      .find((node) => node.name.text === "AcceptanceSetInput")?.type.getText(tree).replace(/\s+/gu, "");
    const publicSetUnion = setUnion(publicTypes);
    expect(publicSetUnion).toBeDefined();
    expect(setUnion(documentedTypes)?.replace("ProjectTestRunner", 'NonNullable<ConfigurationSnapshot["testRunner"]>'))
      .toBe(publicSetUnion);

    expect(documentedRunner(text)).toEqual({
      protocol: "ait-test-runner/1",
      file: ["node", "node_modules/vitest/vitest.mjs", "run", "{file}"],
      group: ["node", "node_modules/vitest/vitest.mjs", "run", "{file}", "-t", "{groupPattern}"],
      list: ["node", "node_modules/vitest/vitest.mjs", "list", "{file}", "--json"],
      session: ["node", "node_modules/vite-node/vite-node.mjs", "--script", "vitest.config.ts", "--ait-session", "{file}"],
      prepare: { fixtures: ["node", "scripts/prepare test fixtures.mjs", fixtureArgument] },
      timeoutMs: 120_000,
    } satisfies ProjectRunner);
    const bindings: Record<string, unknown> = {};
    loadNodeExample(bindings, "const unitTest: TestBinding", "\nObject.assign(exports, { unitArtifact, unitTest, moduleArtifact, moduleTest });");
    expect(bindings).toMatchObject({
      unitArtifact: { owner_chunk: "[TDD]-orders:TEST", target_file: "tests/订单 单测.test.ts" },
      unitTest: { test_chunk: "[TDD]-orders:TEST", kind: "unit", test_tdd_roots: [],
        runs: [{ id: "orders-unit", scenario_chunk: null, execution: { select: "file" } }] },
      moduleArtifact: { owner_chunk: "[FSD]-orders:TEST", target_file: "tests/订单 验收.test.ts" },
      moduleTest: { test_chunk: "[FSD]-orders:TEST", kind: "module", test_tdd_roots: [], runs: [
        { id: "orders-read", scenario_chunk: null, execution: { select: { group: "orders-read" }, prepare: ["fixtures"] } },
        { id: "orders-write", scenario_chunk: null, execution: { select: { group: "orders-write" },
          after: [{ test: "[FSD]-orders:TEST", run: "orders-read" }], prepare: ["fixtures"], timeoutMs: 90_000 } },
      ] },
    });
    const workflow = exampleContaining("export async function twoGraphRounds(");
    expect(workflow).toMatch(/core\.acceptance\.set\(\{\s*runner\s*\}\)/u);
    expect(workflow).toMatch(/twoGraphRounds[^]*?await evolve\(host,'v0\.1',[^\n]*,undefined,runner\)/u);
    expect(workflow).toMatch(/twoGraphRounds[^]*?return evolve\(host,'v0\.2',[^\n]*,undefined,undefined,true\)/u);

    const portablePlan = fences(text).filter(({ language, text: body }) =>
      language === "json" && /"version"\s*:\s*"current"/u.test(body));
    expect(portablePlan).toHaveLength(1);
    const plan: unknown = JSON.parse(portablePlan[0]!.text);
    expect(plan).toMatchObject({ protocol: "spec-evolution/1", version: "current", runs: [{
      id: "module_orders", testChunkId: "[FSD]-orders:TEST",
      argv: ["node", "tests/订单 验收.mjs", "示例 数据/输入 & 输出.json"],
    }] });
    expect(plan).not.toHaveProperty("runs.0.command");

    const artifact = documentedMethodRow(NODE_REFERENCE, "core.graph.export", "data.specs[].metadata.artifact_binding");
    expect(artifact).toMatch(/owner[^。]*chunk_id/u);
    expect(artifact).toMatch(/target[^。]*项目根[^。]*文件路径/u);
    const coverage = documentedMethodRow(NODE_REFERENCE, "core.graph.export", "data.specs[].metadata.test_coverage");
    expect(coverage).toMatch(/新图\s*testTdds\s*为\s*\[\][^。]*省略[^。]*testTdd/u);
    expect(coverage).toMatch(/subjects[^。]*childTests[^。]*unitTargets[^。]*requiredRuns/u);
    const testDiscussion = documentedMethodRow(NODE_REFERENCE, "core.tdd.create", "普通测试制品现状");
    expect(testDiscussion).toMatch(/一次\s*analyze[^。]*根设计[^。]*同文件直接单测判据[^。]*来源/u);
    expect(testDiscussion).toMatch(/实际路径[^。]*完整 UTF-8 正文/u);
    expect(testDiscussion).toMatch(/图(?:自动)?定位/u);
    expect(testDiscussion).toMatch(/background_refs[^。]*还原(?:同一|该)段/u);
    expect(testDiscussion).toMatch(/test_artifact[^。]*loaded[^。]*absent[^。]*content_ref[^。]*完整原文/u);
    expect(testDiscussion).toMatch(/不存在[^。；]*省略/u);
    expect(testDiscussion).toMatch(/不可读[^。]*READ_FAILED[^。]*文件定位/u);
    expect(testDiscussion).toMatch(/\/1[^。]*旧测试 TDD[^。]*原规则/u);

    const rootOnly = documentedMethodRow(NODE_REFERENCE, "core.tdd.create", "/2 仅改既有普通根");
    expect(rootOnly).toMatch(/同一次讨论的原令牌[^。]*根的\s*modify/u);
    expect(rootOnly).toMatch(/根与单测[^。]*就绪[^。]*测试文件已读[^。]*依据已经覆盖[^。]*判据[^。]*同次受理/u);
    expect(rootOnly).toMatch(/evolution\.decisions\s*只列实际修改的根/u);
    expect(rootOnly).toMatch(/仍缺依据[^。]*阻塞[^。]*测试文件缺失[^。]*待办/u);

    const rootRevisionSignature = "export async function reviseTddRoot(";
    const rootRevision = exampleContaining(rootRevisionSignature);
    expect(rootRevision.match(/core\.tdd\.create\s*\(/gu)).toHaveLength(2);
    expect(rootRevision).toMatch(/kind:\s*"analyze",\s*contentMode:\s*"model"/u);
    expect(rootRevision).toMatch(/binding\.target_file\s*===\s*testArtifact\.target/u);
    const readerName = /const testText\s*=\s*testArtifact\.state\s*===\s*"loaded"\s*\?\s*([a-zA-Z_$][\w$]*)\(discussion\.model_input,\s*testArtifact\.content_ref\)\s*:\s*null/u.exec(rootRevision)?.[1];
    if (readerName === undefined) throw new Error("The example must read the loaded unit test from the original discussion");
    const rootRevisionExports: Record<string, unknown> = {};
    loadNodeExample(rootRevisionExports, rootRevisionSignature, `\nexports.readUnitTest = ${readerName};`);
    const readUnitTest = rootRevisionExports.readUnitTest as (input: ModelInput, index: number) => string;
    const carrier: ModelInput = { mode: "model-input", text: "前单测😀后", sources: [
      { id: "design", view: "current", roles: ["target"], ranges: [[0, 3]] },
      { id: "unit-test", view: "current", roles: ["test"], ranges: [[9, 13], [3, 9]] },
    ] };
    expect(readUnitTest(carrier, 1)).toBe("😀单测");
    expect(rootRevision).toMatch(/proposeRoot\(discussion,\s*testArtifact\.target,\s*testText\)/u);
    expect(rootRevision).toMatch(/change\.id\s*!==\s*scope\.root_id/u);
    expect(rootRevision).toMatch(/id:\s*scope\.root_id,\s*file:\s*scope\.file,\s*contextToken:\s*discussion\.context_token,\s*evolution:\s*\{[^}]*kind:\s*"apply",\s*decisions:\s*\[change\]/u);
    expect(rootRevision).toMatch(/core\.version\.inspect\(\{\s*version:\s*discussion\.version\s*\}\)/u);
    expect(rootRevision).toMatch(/current\.evolution\.pending\.filter\(item\s*=>\s*item\.layer\s*===\s*"tdd"\s*&&\s*item\.file\s*===\s*written\.file\s*&&\s*item\.root_id\s*===\s*written\.id/u);

    const rootPending = documentedMethodRow(NODE_REFERENCE, "core.version.inspect", "同文件单测待办");
    expect(rootPending).toMatch(/written\.evolution\.pending[^。]*当前状态[^。]*。[^。]*file[^。]*root_id[^。]*targets\[\]\.id/u);
    expect(rootPending).toMatch(/已覆盖的单测来源退出[^。]*仍缺的来源和阻塞方继续列出/u);
    expect(rootPending).toMatch(/设计处置[^。]*运行证据[^。]*acceptance/u);
    const rootNotes = text.split("#### 在一次讨论后只修改既有 TDD 根")[1]?.split(/^#### /mu)[0];
    expect(rootNotes).toMatch(/判据仍适用[^。]*待办已结清[^。]*无需[^。]*重提[^。]*空差异[^。]*。[^。]*真实 TEST 计划执行/u);
    expect(rootNotes).toMatch(/待办仍指向[^。]*testId[^。]*targets[^。]*state[^。]*blocked_by[^。]*sources/u);
    expect(rootNotes).toMatch(/重新调用[^。]*analyze[^。]*最新[^。]*令牌[^。]*。需要改判据时[^。]*testId[^。]*modify/u);
    expect(rootNotes).toMatch(/正文与图均无需改变[^。]*新[^。]*context_token[^。]*decisions:\[\][^。]*空图差异/u);
    expect(rootNotes).toMatch(/令牌失效报\s*`CONTEXT_TOKEN_STALE`[^。]*重新讨论/u);
    for (const capability of ["chunk_readiness", "context_references", "direct_test_artifacts", "model_input", "graph_test_execution"]) {
      expect(documentedMethodRow(NODE_REFERENCE, "core.governance.getPolicy", "data.capabilities." + capability)).toMatch(/1.*可省略/u);
    }
    expect(text).toMatch(/data\.by_action[^\n]*当前普通写入仅计 `add`、`modify`[^\n]*历史 `add`、`modify`、`delete`、`keep`/u);
    const confirmation = "core.version.confirm";
    const prerequisites = documentedMethodRow(NODE_REFERENCE, confirmation, "前置与副作用");
    expect(prerequisites).toMatch(/终审单独计轮[^。]*新版本[^。]*产品或测试代码变化[^。]*成功后主动再确认[^。]*全量运行/u);
    expect(prerequisites).toMatch(/同一未完成轮[^。]*保留已保存且仍有效的通过项[^。]*只补失败、超时、未启动、未完成、未成功保存的项/u);
    expect(prerequisites).toMatch(/末项已保存[^。]*正式确认未完成[^。]*再次确认核验整轮[^。]*code_result[^。]*所有通过仍有效[^。]*不启动新的 TEST 进程/u);
    const acceptance = documentedMethodRow(NODE_REFERENCE, confirmation, "acceptance");
    expect(acceptance).toMatch(/ran 表示本次调用有 TEST 实际开始。[^。]*session[^。]*有效 started[^。]*每个实际开始的项/u);
    expect(acceptance).toMatch(/按计划顺序[^。]*首个非零分项退出码[^。]*最后一个实际启动项的退出码/u);
    expect(acceptance).toMatch(/未启动 TEST[^。]*ran:false[^。]*exitCode:null/u);
    expect(acceptance).toMatch(/acceptance\.passed:true[^。]*layered\.complete:true[^。]*每个必需项[^。]*已保存且经核验的真实通过/u);
    expect(acceptance).toMatch(/全部结果已保存后继续完成正式确认[^。]*仍可通过[^。]*本次未启动 TEST/u);
    expect(text).toMatch(/log_ref[^\n]*null/u);
    expect(nodeExamples().join("\n")).not.toMatch(/as any|skipContext|\.meta\//);
    const inspect = text.split("### `core.version.inspect`")[1]?.split("### ")[0];
    expect(inspect).toMatch(/recovery[^\n]*历史只读摘要/u);
  });

  it("runs the documented generation consumer for all three active owners and reads merged evidence", async () => {
    const sessionSection = document(NODE_REFERENCE).split("#### 用仓库适配器执行两项真实测试")[1];
    expect(sessionSection).toBeDefined();
    const sessionExamples = fences(sessionSection!.split(/^#### |^### /mu)[0]!).filter(({ language }) => language === "js");
    expect(sessionExamples).toHaveLength(1);
    // Execute the documented client verbatim against the shipped test adapter and its two real groups.
    execFileSync(process.execPath, ["--input-type=module", "-"], {
      cwd: ROOT, input: sessionExamples[0]!.text, encoding: "utf8", timeout: 60_000, windowsHide: true,
    });

    // Use the checked-in baseline for the historical part of the public example.
    {
      const cwd = ordinaryProjectRoot();
      const core = client(cwd);
      const before = metadataBytes(cwd);
      const history = unwrap(await core.version.list()).versions;
      expect(history).toMatchObject([{ version: "v0.1", phase: "merged" }]);
      const { version } = history[0]!;
      const historical = unwrap(await core.graph.export({ version }));
      const baseline = unwrap(await core.graph.export({ version: "baseline" }));
      for (const { specs } of [historical, baseline]) {
        expect(specs.find((spec) => spec.chunk_id === exampleRoot)?.metadata.artifact_binding)
          .toMatchObject({ owner: exampleRoot, target: "src/main.mjs" });
      }
      expect(await core.delivery.prepare({ version, tddRootId: exampleRoot })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
      expect(metadataBytes(cwd)).toEqual(before);
    }

    const tempRoot = fs.realpathSync(os.tmpdir());
    const base = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot, "ait-documentation-生成-")));
    const cwd = path.join(base, "project");
    const home = path.join(base, "home");
    const originalEnvironment = new Map(isolatedEnvironmentKeys.map((key) => [key, process.env[key]]));
    const bundlesToRemove: string[] = [];
    const rememberBundle = (bundlePath: string): void => {
      const relative = path.relative(tempRoot, bundlePath);
      if (relative !== "" && !path.isAbsolute(relative) && relative !== ".." &&
          !relative.startsWith(`..${path.sep}`)) {
        bundlesToRemove.push(bundlePath);
      }
    };
    try {
      const { createCoreApi: createBuiltCore } = await import("ait-core");
      initializeGitFixture(cwd, home);
      const core = client(cwd, createBuiltCore);
      unwrap(await core.project.init({ name: "documentation-greeting" }));
      const baselineBefore = unwrap(await core.graph.export({ version: "baseline" }));
      const formalBefore = metadataBytes(cwd);
      expect(baselineBefore.specs).toEqual([]);
      expect(await core.delivery.prepare({ tddRootId: exampleRoot, version: "baseline" })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
      expect(await core.generation.registerReceipt({ generationToken: "unissued" })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
      expect(metadataBytes(cwd)).toEqual(formalBefore);

      const examples = generationExamples();
      const { readModelSource } = examples;
      const shared: ModelInput = { mode: "model-input", text: "前需求😀后", sources: [
        { id: "reordered", view: "current", roles: ["target"], ranges: [[9, 13], [3, 9]] },
        { id: "empty", view: "before", roles: ["target"], ranges: [] },
        { id: "invalid", view: "current", roles: ["target"], ranges: [[1, 3]] },
      ] };
      expect(readModelSource(shared, 0)).toBe("😀需求");
      expect(readModelSource(shared, 1)).toBe("");
      expect(() => readModelSource(shared, 2)).toThrow(RangeError);
      expect(() => readModelSource(shared, 3)).toThrow(RangeError);
      const { generateFileAndTests, prepareReferencedBundle, generationRepairCandidates, regenerateCandidate } = examples;
      const { configureProjectRunner, confirmConfiguredVersion } = acceptanceExamples(core);
      const version = "v0.1";
      const generated: MemoryDelivery[] = [];
      const bodyByKind = {
        "tdd-root": "module.exports = name => {\n  if (typeof name !== 'string') throw new TypeError('expected a name');\n  return '你好，' + name;\n};\n",
        "tdd-test": sessionTestProgram({
          [exampleUnitRun.id]: "const greet = require('../src/greeting.cjs');\nassert.equal(greet('世界'), '你好，世界');\nassert.throws(() => greet(null), TypeError);",
        }),
        "fsd-test": exampleModuleProgram(),
      };
      const singleRunRunner: ProjectRunner = {
        protocol: "ait-test-runner/1",
        file: ["node", "{file}", "{runId}"],
        group: ["node", "{file}", "{runId}", "{group}"],
        list: ["node", "{file}", "--list-groups"],
        prepare: { fixtures: ["node", "-e",
          "require('node:assert/strict').deepEqual(process.argv.slice(1), " + JSON.stringify([fixtureArgument]) + ")",
          fixtureArgument] },
        timeoutMs: documentedRunner(document(NODE_REFERENCE)).timeoutMs!,
      };
      const sessionCommand = ["node", "{file}", "--session"];
      const runner: ProjectRunner = { ...singleRunRunner, session: sessionCommand };
      const verification = await generateFileAndTests(core, version, async (openedCore, activeVersion) => {
        expect(activeVersion).toBe(version);
        const { capabilities } = unwrap(await openedCore.governance.getPolicy());
        if (capabilities === undefined) throw new Error("The documented runner requires the policy capabilities");
        expect(capabilities.graph_test_execution).toBe(1);
        const configured = await configureProjectRunner(openedCore, runner);
        expect(configured).toMatchObject({ command: null, layered: { version, plan: null, evidence: [], complete: false } });
        const root = await writeExampleDesign(openedCore, examples);
        const beforeRejections = metadataBytes(cwd);
        expect(await openedCore.delivery.prepare({ tddRootId: root })).toMatchObject({ ok: false, code: "TDD_NOT_CONFIRMED" });
        expect(await openedCore.delivery.prepare({ tddRootId: root, contentMode: "model" }))
          .toMatchObject({ ok: false, code: "TDD_NOT_CONFIRMED" });
        expect(await openedCore.generation.registerReceipt({ generationToken: "unissued" })).toMatchObject({ ok: false, code: "TDD_NOT_CONFIRMED" });
        expect(await openedCore.delivery.prepare({ version: "baseline", tddRootId: root, output: "file" })).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
        expect(await openedCore.delivery.prepare({ version: "v9.9", tddRootId: root })).toMatchObject({ ok: false, code: "VERSION_NOT_FOUND" });
        expect(metadataBytes(cwd)).toEqual(beforeRejections);
        return root;
      }, async (delivery) => {
        const kind = delivery.owner_kind;
        if (kind === undefined) throw new Error("The direct TEST example requires a concrete owner kind");
        const target = exampleTargets[kind];
        expect(delivery).toMatchObject({ version, target_file: target, bytes: Buffer.byteLength(delivery.content), sha256: hash(delivery.content) });
        if (kind === "tdd-root") {
          expect(delivery.content).toContain("加上问候前缀并完整保留中文姓名");
        } else {
          expect(delivery).not.toHaveProperty("tdd_root");
          if (kind === "tdd-test") {
            expect(delivery.content).toContain("Current tested artifact");
            expect(delivery.content).toContain(bodyByKind["tdd-root"].trimEnd());
          } else {
            expect(delivery.content).toContain("greet(name: string): string");
            expect(delivery.content).not.toContain("加上问候前缀并完整保留中文姓名");
          }
        }
        generated.push(delivery);
        const file = path.join(cwd, target);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (kind === "fsd-test") {
          const [firstCase, secondCase] = exampleModuleInventory;
          for (const { inventory, reason } of [
            { inventory: [{ ...firstCase, file: exampleTargets["tdd-test"] }, secondCase],
              reason: "different file" },
            { inventory: [firstCase], reason: "missing or empty: greeting-invalid" },
          ]) {
            fs.writeFileSync(file, `console.log(${JSON.stringify(JSON.stringify(inventory))});\n`, "utf8");
            expect(await core.generation.registerReceipt({ generationToken: delivery.generation_token }))
              .toMatchObject({ ok: false, code: "GENERATION_INVALID", details: { issues: expect.arrayContaining([
                expect.objectContaining({ file: target, chunk_id: exampleModule, message: expect.stringContaining(reason) }),
              ]) } });
          }
        }
        fs.writeFileSync(file, bodyByKind[kind], "utf8");
      });
      expect(verification).toMatchObject({ passed: true, findings: [] });
      expect(generated.map((delivery) => delivery.owner_kind)).toEqual(["tdd-root", "tdd-test", "fsd-test"]);
      expect(new Set(generated.map((delivery) => delivery.generation_token)).size).toBe(3);
      const inline = unwrap(await core.delivery.prepare({ tddRootId: exampleRoot }));
      expect(inline).toMatchObject({ version, target_state: "loaded" });
      const reference = await prepareReferencedBundle(core, version, exampleRoot, "memory");
      expect(reference.targetState).toBe("loaded");
      expect(reference.body).toBe(inline.content);
      expect(reference.body).toContain("加上问候前缀并完整保留中文姓名");
      const fileReference = await prepareReferencedBundle(core, version, exampleRoot, "file");
      const bundlePath = fileReference.delivery.bundle_path;
      if (bundlePath === undefined) throw new Error("File output must supply the real bundle path");
      rememberBundle(bundlePath);
      expect(fileReference.targetState).toBe("loaded");
      expect(fileReference.body).toBe(reference.body);
      expect(path.isAbsolute(bundlePath)).toBe(true);
      expect(path.relative(cwd, bundlePath)).toMatch(/^\.\.(?:[/\\]|$)/u);
      expect(unwrap(await core.generation.registerReceipt({ generationToken: fileReference.delivery.generation_token })))
        .toMatchObject({ version, tdd_root: exampleRoot, target_file: exampleTargets["tdd-root"] });

      const unitTarget = exampleTargets["tdd-test"];
      const originalUnit = generated.find((delivery) => delivery.owner_chunk_id === exampleUnit)!;
      const unitFile = path.join(cwd, unitTarget);
      const beforeEdit = fs.readFileSync(unitFile);
      fs.appendFileSync(unitFile, "// 本轮制品已变化\n", "utf8");
      const { candidates, deferred } = await generationRepairCandidates(core, version);
      expect(deferred).toEqual([]);
      expect(candidates).toHaveLength(1);
      const candidate = candidates[0]!;
      expect(candidate).toMatchObject({
        owner_chunk_id: exampleUnit, owner_file: originalUnit.owner_file, owner_kind: "tdd-test", target_file: unitTarget,
        receipt_present: true, receipt_artifact_sha256: hash(beforeEdit), artifact_sha256: hash(fs.readFileSync(unitFile)),
      });
      expect(candidate.findings).not.toHaveLength(0);
      for (const finding of candidate.findings) expect(finding.code).toBe("GENERATION_ARTIFACT_CHANGED");
      const repaired = await regenerateCandidate(core, version, candidate, async (delivery) => {
        expect(delivery).toMatchObject({ version, owner_chunk_id: exampleUnit, target_file: unitTarget, target_state: "loaded" });
        expect(delivery.generation_token).not.toBe(originalUnit.generation_token);
        fs.writeFileSync(path.join(cwd, delivery.target_file), beforeEdit);
      });
      expect(repaired).toMatchObject({ version, owner_chunk_id: exampleUnit, owner_kind: "tdd-test",
        target_file: unitTarget, artifact_sha256: hash(beforeEdit) });
      const beforeStaleReceipt = metadataBytes(cwd);
      expect(await core.generation.registerReceipt({ generationToken: originalUnit.generation_token }))
        .toMatchObject({ ok: false, code: "GENERATION_TOKEN_STALE" });
      expect(metadataBytes(cwd)).toEqual(beforeStaleReceipt);

      const modelRequest = { version, ownerChunkId: exampleUnit, contentMode: "model" } as const;
      const modelDelivery = unwrap(await core.delivery.prepare(modelRequest));
      expect(modelDelivery).toMatchObject({ version, owner_chunk_id: exampleUnit, owner_kind: "tdd-test",
        target_file: unitTarget, target_state: "loaded" });
      expect(modelDelivery).not.toHaveProperty("content");
      expect(modelDelivery).not.toHaveProperty("tdd_root");
      const carrier = modelDelivery.model_input;
      const contextIndex = carrier.sources.findIndex((entry) => entry.id === "Generation context");
      const context = JSON.parse(readModelSource(carrier, contextIndex)) as {
        artifacts: { id: string; tested_file?: string; state: string; bytes: number; sha256: string | null }[];
      };
      const tested = context.artifacts.find((entry) => entry.tested_file === exampleTargets["tdd-root"]);
      expect(tested).toMatchObject({ state: "loaded", bytes: Buffer.byteLength(bodyByKind["tdd-root"]),
        sha256: hash(bodyByKind["tdd-root"]) });
      const testedSource = carrier.sources.findIndex((entry) => entry.id === tested?.id && entry.roles.includes("test"));
      expect(testedSource).toBeGreaterThanOrEqual(0);
      expect(readModelSource(carrier, testedSource)).toBe(bodyByKind["tdd-root"]);
      const expectedBytes = Buffer.from(JSON.stringify({ mode: carrier.mode, text: carrier.text, sources: carrier.sources }), "utf8");
      expect(modelDelivery).toMatchObject({ bytes: expectedBytes.length, sha256: hash(expectedBytes) });
      const modelFile = unwrap(await core.delivery.prepare({ ...modelRequest, output: "file" }));
      rememberBundle(modelFile.bundle_path);
      expect(modelFile).toMatchObject({ version, target_file: unitTarget, bytes: expectedBytes.length, sha256: hash(expectedBytes) });
      expect(modelFile).not.toHaveProperty("model_input");
      expect(fs.readFileSync(modelFile.bundle_path)).toEqual(expectedBytes);

      const replacement = beforeEdit.toString("utf8") + "// 模型交付保留中文\n";
      const modelReceipt = await examples.generateWithModel(core, version, exampleUnit, "memory", async (...args) => {
        expect(args).toEqual([carrier.text]);
        return replacement;
      }, async (target, content) => {
        expect(target).toBe(unitTarget);
        expect(content).toBe(replacement);
        fs.writeFileSync(unitFile, content, "utf8");
      });
      expect(modelReceipt).toMatchObject({ version, owner_chunk_id: exampleUnit, owner_kind: "tdd-test",
        target_file: unitTarget, bundle_sha256: hash(expectedBytes), artifact_sha256: hash(replacement) });
      expect(unwrap(await core.generation.verifyReceipts({ version }))).toMatchObject({ passed: true, findings: [] });

      // The old project shape remains valid for single runs. Its group command cannot stand in for a missing session.
      const missingSession = await configureProjectRunner(core, singleRunRunner);
      expect(missingSession).toMatchObject({ command: null, layered: { version, plan: null, evidence: [], complete: false } });
      const moduleTarget = exampleTargets["fsd-test"];
      const rejectedRun = await core.acceptance.run();
      expect(rejectedRun).toMatchObject({ ok: false, code: "ACCEPTANCE_PLAN_REQUIRED" });
      if (rejectedRun.ok) throw new Error("A multi-run TEST requires the shared session entry");
      const moduleOwnerFile = generated.find(delivery => delivery.owner_chunk_id === exampleModule)?.owner_file;
      expect(moduleOwnerFile).toBeDefined();
      expect(rejectedRun.details?.issues).toEqual(exampleGroupRuns.map(({ id }) => expect.objectContaining({
        code: "ACCEPTANCE_RUN_NOT_CONFIGURED", chunk_id: exampleModule, file: moduleOwnerFile,
        message: expect.stringContaining(`run ${id} (${moduleTarget}): requires acceptance_runner.session`),
      })));
      const traceFile = path.join(cwd, "run-events.jsonl");
      expect(fs.existsSync(traceFile)).toBe(false);
      await configureProjectRunner(core, runner);

      const shown = unwrap(await core.acceptance.show());
      expect(shown).toMatchObject({ command: null, layered: { version, evidence: [], complete: false } });
      const layered = shown.layered;
      if (layered === undefined || layered.plan === null) throw new Error("The shared runner must derive the current plan");
      const { plan, required_runs: requiredRuns } = layered;
      expect(plan).toMatchObject({ version });
      expect(requiredRuns).toHaveLength(3);
      expect(requiredRuns).toEqual(expect.arrayContaining([
        expect.objectContaining({ ...exampleUnitRun, file: unitTarget, test_chunk: exampleUnit }),
        ...exampleGroupRuns.map((run) => expect.objectContaining({ ...run, file: exampleTargets["fsd-test"], test_chunk: exampleModule })),
      ]));
      expect(plan.runs).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "greeting-unit", argv: ["node", unitTarget, exampleUnitRun.id] }),
        expect.objectContaining({ id: "greeting-module", argv: ["node", moduleTarget, "--session"], after: ["greeting-unit"] }),
        expect.objectContaining({ id: "greeting-module-invalid", argv: ["node", moduleTarget, "--session"], timeoutMs: 90_000,
          after: expect.arrayContaining(["greeting-unit", "greeting-module"]) }),
      ]));

      const failureSwitch = path.join(cwd, "fail-greeting-module-invalid");
      fs.writeFileSync(failureSwitch, "");
      try {
        const tested = unwrap(await core.acceptance.run());
        expect(tested).toMatchObject({ ran: true, passed: false, exitCode: 23, layered: { complete: false } });
        const byRun = new Map(tested.layered!.evidence.map(entry => [entry.run_id, entry]));
        expect(byRun.size).toBe(3);
        expect(byRun.get("greeting-module")).toMatchObject({ test_chunk: exampleModule,
          status: "passed", exit_code: 0, signal: null, reason: null });
        expect(byRun.get("greeting-module-invalid")).toMatchObject({ test_chunk: exampleModule,
          status: "failed", exit_code: 23, signal: null, reason: "controlled direct module failure" });
        const trace = readTrace<{ runId: string; testFile: string; pid: number }>(traceFile);
        const moduleRuns = trace.filter(entry => entry.testFile === moduleTarget);
        expect(trace.map(entry => entry.runId)).toEqual([exampleUnitRun.id, ...exampleGroupRuns.map(run => run.id)]);
        expect(new Set(moduleRuns.map(entry => entry.pid)).size).toBe(1);
        expect(trace[0]?.testFile).toBe(unitTarget);
      } finally {
        fs.unlinkSync(failureSwitch);
      }

      const result = await confirmConfiguredVersion(version);
      expect(result.stage).toBe("merged");
      if (result.stage !== "merged") throw new Error("The documented workflow did not merge the configured version");
      expect(result.confirmed).toMatchObject({ version, passed: true, acceptance: {
        ran: true, passed: true, exitCode: 0, layered: { complete: true, uncovered_runs: [] },
      } });
      const evidence = result.confirmed.acceptance.layered!.evidence;
      expect(evidence.map(({ run_id, test_chunk }) => ({ id: run_id, testChunkId: test_chunk })))
        .toEqual(plan.runs.map(({ id, testChunkId }) => ({ id, testChunkId })));
      expect(new Set(evidence.map(entry => entry.evidence_id)).size).toBe(plan.runs.length);
      for (const entry of evidence) expect(entry).toMatchObject({ status: "passed", exit_code: 0, signal: null, reason: null,
        log_ref: null, started_at: expect.any(String), finished_at: expect.any(String) });
      expect(result.merged).toMatchObject({ version, git: "committed", tag_created: true,
        generation_receipts: { passed: true, findings: [] } });
      expect(unwrap(await core.version.inspect({ version }))).toMatchObject({ phase: "merged",
        acceptance: { complete: true, evidence: expect.arrayContaining(evidence) } });

      const nextVersion = "v0.2";
      expect(unwrap(await core.version.create({ version: nextVersion }))).toMatchObject({
        based_on: version, graph_schema: "ait-specgraph/2",
      });
      const inherited = unwrap(await core.acceptance.show());
      expect(inherited).toMatchObject({ command: null, layered: { version: nextVersion, evidence: [], complete: false } });
      expect(inherited.layered!.required_runs).toHaveLength(requiredRuns.length);
      expect(inherited.layered!.required_runs).toEqual(expect.arrayContaining(requiredRuns));
    } finally {
      for (const [key, value] of originalEnvironment) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (path.dirname(base) !== tempRoot || !path.basename(base).startsWith("ait-documentation-")) {
        throw new Error(`Unexpected temporary fixture location: ${base}`);
      }
      for (const bundle of bundlesToRemove) fs.rmSync(bundle, { force: true });
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 120_000);
});

describe("unit_api_docs | tracked-unowned", () => {
  it("tracked-unowned defines the complete typed optional selector and seven-field original carrier at the actual public boundary", () => trackedDocumentationBudget(() => {
    const text = document(NODE_REFERENCE), section = trackedDocumentationSection(text);
    trackedDocumentationCarrierDeclaration(NODE_REFERENCE);
    trackedDocumentationRules(text);
    expect([...text.matchAll(/^### `core\./gm)]).toHaveLength(47);
    const documented = ts.createSourceFile(NODE_REFERENCE, referenceTypes(NODE_REFERENCE), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const implementation = ast("src/api/types.ts");
    const selectorType = (tree: ts.SourceFile, name: string): string | undefined => {
      const declarations = new Map(tree.statements
        .filter((node) => ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node))
        .map((node) => [node.name.text, node]));
      const declaration = declarations.get(name);
      if (declaration === undefined) throw new Error(tree.fileName + " must declare " + name);
      const fields: ts.PropertySignature[] = [];
      const seen = new Set<ts.Node>();
      const collect = (node: ts.Node): void => {
        if (seen.has(node)) return;
        seen.add(node);
        if (ts.isTypeAliasDeclaration(node) || ts.isParenthesizedTypeNode(node)) {
          collect(node.type);
        } else if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
          node.types.forEach(collect);
        } else if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
          const referenced = declarations.get(node.typeName.text);
          if (referenced !== undefined) collect(referenced);
        } else if (ts.isInterfaceDeclaration(node) || ts.isTypeLiteralNode(node)) {
          for (const field of node.members) {
            if (ts.isPropertySignature(field) && propertyName(field.name) === "includeArtifactPaths") fields.push(field);
          }
        }
      };
      collect(declaration);
      const label = tree.fileName + ": " + name;
      expect(fields, label + " declares one selector").toHaveLength(1);
      expect(fields[0]!.questionToken, label + " selector is optional").toBeDefined();
      return fields[0]!.type?.getText(tree);
    };
    for (const name of ["EvolutionAnalyze", "EvolutionApply"]) {
      const actualType = selectorType(implementation, name);
      expect(actualType).toBe("string[]");
      expect(selectorType(documented, name)).toBe(actualType);
    }
    const selectors = trackedDocumentationTables(section).flat().filter((row) => trackedDocumentationField(row[0] ?? "") === "evolution.includeArtifactPaths");
    expect(selectors, "the shared selector table covers analyze and apply semantics").toHaveLength(1);
    expect(selectors[0]![1]!.replaceAll("`", "")).toMatch(/^string\[\].*可省略/u);
    expect(selectors[0]![1]!.length).toBeGreaterThan(40);
    const carrier = trackedDocumentationTables(text).flat().filter((row) => trackedDocumentationField(row[0] ?? "") === "MigrationArtifactSource");
    expect(carrier, "the complete carrier has independent source semantics").toHaveLength(1);
    expect(carrier[0]!.join(" ")).toMatch(/host_commit[^\n]*(?:绑定|commit|原来源)/u);
    expect(carrier[0]!.join(" ")).toMatch(/原完整\s*raw\s*字节/iu);
    expect(referenceTypes(NODE_REFERENCE)).toMatch(/artifact_sources\?:\s*MigrationArtifactSource\[\]/u);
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
    const section = trackedDocumentationSection(document(NODE_REFERENCE));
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

describe("quality_docs_tests", () => {
  it("uses an OS temp Git boundary with independent HOME and observes rejected inputs without formal writes", async () => {
    const tempRoot = fs.realpathSync(os.tmpdir());
    const base = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot, "ait-documentation-含空格-")));
    const cwd = path.join(base, "project");
    const home = path.join(base, "home");
    const originalEnvironment = new Map(isolatedEnvironmentKeys.map((key) => [key, process.env[key]]));
    try {
      initializeGitFixture(cwd, home);
      const core = client(cwd);
      unwrap(await core.project.init({ name: "demo" }));
      const formalBefore = metadataBytes(cwd);
      const gitBefore = repositoryBytes(cwd);
      const relative = path.relative(ROOT, cwd);
      expect(path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)).toBe(true);
      expect(process.env.HOME).toBe(home);
      expect(home).not.toBe(path.resolve(originalEnvironment.get("HOME") ?? ROOT));
      const rejected = await Reflect.apply(core.prd.create, core.prd, [{ id: "[PRD]-x", unapproved: true }]);
      expect(rejected).toMatchObject({ ok: false, code: "USAGE_ERROR" });
      expect(metadataBytes(cwd)).toEqual(formalBefore);
      expect(repositoryBytes(cwd)).toEqual(gitBefore);
    } finally {
      for (const [key, value] of originalEnvironment) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (path.dirname(base) !== tempRoot || !path.basename(base).startsWith("ait-documentation-")) {
        throw new Error(`Unexpected temporary fixture location: ${base}`);
      }
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 120_000);
});
