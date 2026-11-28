import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createCoreApi } from "../src/index.js";
import type { ApiResult, CoreApi } from "../src/index.js";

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
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
  return result.data;
}

function client(cwd: string): CoreApi {
  const previous = process.cwd();
  process.chdir(cwd);
  try { return createCoreApi(); } finally { process.chdir(previous); }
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
      const signature = `core.${name}(${method.parameters.map((parameter) => parameter.getText(tree)).join(",")}):${method.type.getText(tree)}`;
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
    if (layer === "fsd") expect(result).toMatch(/reviewContext=true[^；。]*不含[^；。]*confirmed_batches/u);
  }
}

describe("unit_api_docs", () => {
  it("documents confirmed design batches, their complete downstream source and final confirmation scheduling in each method table", () => {
    const file = NODE_REFERENCE;
    checkDocumentedLayerConfirmations(file);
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
    const text = document(NODE_REFERENCE);
    checkNamedMethods(text);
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
    ordinaryDocumentationDecisions(NODE_REFERENCE);
    for (const method of ["core.prd.create", "core.fsd.create", "core.fsd.decompose", "core.tdd.create"]) {
      const mode = documentedMethodRow(NODE_REFERENCE, method, "evolution.contentMode");
      expect(mode).toMatch(/仅 analyze[^。]*默认.*inline/u);
      expect(mode).toMatch(/apply[^。]*USAGE_ERROR/u);
      expect(documentedMethodRow(NODE_REFERENCE, method, "discussion-context-references")).toMatch(/texts.*background_refs.*content_ref/u);
    }
    expect(documentedMethodRow(NODE_REFERENCE, "core.version.inspect", "evolution.pending[].targets")).toMatch(/blocked_by.*source_id.*confirmation_id.*batch_id/u);
    expect(documentedMethodRow(NODE_REFERENCE, "core.graph.export", "调用与缺省语义")).toMatch(/正式基线.*完整有效图.*空增量.*继承/u);
    expect(documentedMethodRow(NODE_REFERENCE, "core.delivery.prepare", "input.contentMode")).toMatch(/默认.*inline.*references/u);

    const artifact = documentedMethodRow(NODE_REFERENCE, "core.graph.export", "data.specs[].metadata.artifact_binding");
    expect(artifact).toMatch(/owner[^。]*chunk_id/u);
    expect(artifact).toMatch(/target[^。]*项目根[^。]*文件路径/u);
    const coverage = documentedMethodRow(NODE_REFERENCE, "core.graph.export", "data.specs[].metadata.test_coverage");
    expect(coverage).toMatch(/新图\s*testTdds\s*为\s*\[\][^。]*省略[^。]*testTdd/u);
    expect(coverage).toMatch(/subjects[^。]*childTests[^。]*unitTargets[^。]*requiredRuns/u);
    const testDiscussion = documentedMethodRow(NODE_REFERENCE, "core.tdd.create", "普通测试制品现状");
    expect(testDiscussion).toMatch(/实际路径[^。]*完整 UTF-8 正文/u);
    expect(testDiscussion).toMatch(/图自动定位/u);
    expect(testDiscussion).toMatch(/background_refs[^。]*同一段/u);
    expect(testDiscussion).toMatch(/不存在[^。；]*省略/u);
    expect(testDiscussion).toMatch(/不可读[^。]*失败/u);
    for (const capability of ["chunk_readiness", "context_references", "direct_test_artifacts"]) {
      expect(documentedMethodRow(NODE_REFERENCE, "core.governance.getPolicy", "data.capabilities." + capability)).toMatch(/1.*可省略/u);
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

describe("unit_api_docs | tracked-unowned", () => {
  it("tracked-unowned defines the complete typed optional selector and seven-field original carrier at the actual public boundary", () => trackedDocumentationBudget(() => {
    const text = document(NODE_REFERENCE), section = trackedDocumentationSection(text);
    trackedDocumentationCarrierDeclaration(NODE_REFERENCE);
    trackedDocumentationRules(text);
    expect([...text.matchAll(/^### `core\./gm)]).toHaveLength(47);
    const documented = ts.createSourceFile(NODE_REFERENCE, referenceTypes(NODE_REFERENCE), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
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
