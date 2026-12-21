import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parse } from "yaml";
import type {
  AcceptanceConfigResult, AcceptanceOutcome, AcceptanceSetInput, DocumentResult, FailureDetails,
  GenerationVerification, GraphChanges, InterfaceReviewContext, LayerConfirmResult, ModelDiscussion,
  ModelInput, ModelInterfaceReviewContext, ProjectCheckResult, SpecGraph, TestBinding, VersionConfirmResult, VersionMergeResult,
} from "../src/index.js";
import { copyOrdinaryProjectFiles, ordinaryProjectRoot } from "./fixtures/lifecycle.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_DOC = "docs/cli.md";
const source = (file: string): string => fs.readFileSync(path.join(ROOT, file), "utf8");

function document(file: typeof CLI_DOC): string {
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
function referenceTypes(file: typeof CLI_DOC): string {
  const declarations = fences(document(file)).filter((fence) => {
    if (fence.language !== "ts") return false;
    const tree = ts.createSourceFile(file, fence.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    return tree.statements.some((node) => (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name.text === "EvolutionContext");
  });
  expect(declarations, `${file} supplies one complete local type reference`).toHaveLength(1);
  expect(declarations[0]!.text, `${file} types must close without private modules`).not.toMatch(/^\s*(?:import\b|export\s+(?:type\s+)?\{[^}]*\}\s+from\b)/mu);
  return declarations[0]!.text;
}

function modelExamples(file: typeof CLI_DOC): string[] {
  const section = document(file).split("\n## 模型阅读载体\n")[1]?.split("\n## ")[0];
  if (section === undefined) throw new Error("Missing the model carrier examples");
  return fences(section).filter(({ language }) => language === "powershell").map(({ text }) => text);
}

function documentedModelArgs(assignment: string, values: Record<string, string> = {}): string[] {
  const prefix = assignment + " = Invoke-Ait @(";
  const lines = modelExamples(CLI_DOC).flatMap((example) => example.split("\n"))
    .filter((line) => line.startsWith(prefix));
  expect(lines, assignment + " uses one documented CLI argument array").toHaveLength(1);
  const line = lines[0]!;
  expect(line.endsWith(")")).toBe(true);
  return line.slice(prefix.length, -1).split(/,\s*/u).map((argument) => {
    const literal = /^'([^']*)'$/u.exec(argument);
    if (literal !== null) return literal[1]!;
    const value = values[argument];
    if (value === undefined) throw new Error("No public value for documented argument " + argument);
    return value;
  });
}

function ast(file: string): ts.SourceFile {
  return ts.createSourceFile(file, source(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function propertyName(node: ts.PropertyName): string {
  if (ts.isIdentifier(node) || ts.isStringLiteral(node)) return node.text;
  throw new Error(`Unsupported public property name: ${node.getText()}`);
}

function ordinaryDocumentationDecisions(file: typeof CLI_DOC): void {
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

function documentedMethodSection(file: typeof CLI_DOC, method: string): string {
  const lines = document(file).split("\n");
  const heading = "### `" + method + "`";
  const start = lines.indexOf(heading);
  expect(start, file + " has a dedicated entry for " + method).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, index) => index > start && /^#{2,3} /u.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

function documentedMethodRows(file: typeof CLI_DOC, method: string): string[][] {
  return trackedDocumentationTables(documentedMethodSection(file, method)).flat();
}

function documentedMethodRow(file: typeof CLI_DOC, method: string, label: string): string {
  const rows = documentedMethodRows(file, method).filter((row) => trackedDocumentationField(row[0] ?? "") === label);
  expect(rows, method + " documents " + label + " in its own table").toHaveLength(1);
  return rows[0]!.slice(1).join(" ").replaceAll("`", "");
}

function checkDocumentedLayerConfirmations(file: typeof CLI_DOC): void {
  for (const layer of ["prd", "fsd", "tdd"]) {
    const method = layer + " confirm";
    const result = documentedMethodRow(file, method, "成功data");
    expect(result).toMatch(/confirmed_batches\?:\s*string\[\]/u);
    expect(result).toMatch(/普通[^。]*确认[^。]*confirmed_batches|confirmed_batches[^。]*普通[^。]*确认/u);
    expect(result).toMatch(/按生效顺序[^。]*(?:批次 ID|变更批次)/u);
    expect(result).toMatch(/(?:无|没有)[^。]*\[\]/u);
    expect(result).toMatch(/兼容[^。]*可(?:以)?省略/u);
    if (layer === "fsd") expect(result).toMatch(/--review-context[^。]*无批次字段/u);
  }
}


function checkDocumentedWrapperCheck(file: typeof CLI_DOC): void {
  const section = documentedMethodSection(file, "init");
  expect(documentedMethodRow(file, "init", "--check")).toMatch(/缺省 false.*只读检查.*--refresh-wrapper.*互斥/u);
  expect(section).toMatch(/只读，不会创建、修复或刷新入口。[^\n]*外层 .*ok:true.*退出 .*0.*data\.ok.*data\.missing/u);
  expect(documentedMethodRow(file, "init", "missing")).toMatch(/文件缺失.*data\.ok=false.*列出.*项目相对路径/u);
  expect(documentedMethodRow(file, "init", "not_executable")).toMatch(/存在.*无法.*执行.*模板损坏.*data\.ok=false.*省略/u);
  expect(documentedMethodRow(file, "init", "mismatch")).toMatch(/格式合法.*期望的入口不一致.*data\.ok=false.*省略/u);
  expect(section).toMatch(/入口正常时省略[^\n]*wrapper_issue[^\n]*其他项目结构的缺项[^\n]*data\.missing/u);
  expect(section).toMatch(/--refresh-wrapper[^。]*显式刷新[^。]*--check[^。]*。[^。]*同传返回[^。]*USAGE_ERROR/u);
}

function checkDocumentedContextTokenFile(file: typeof CLI_DOC, command: string): void {
  const syntax = fences(documentedMethodSection(file, command)).find(({ language }) => language === "text");
  expect(syntax?.text, command).toContain("[--context-token <token> | --context-token-file <path>]");
  expect(documentedMethodRow(file, command, "--context-token <token>"))
    .toMatch(/直接传入同次讨论返回的 data\.context_token。apply[^。]*选一种，analyze[^。]*省略两者。旧正文写入保留原直接参数/u);
  const carrier = documentedMethodRow(file, command, "--context-token-file <path>");
  expect(carrier).toMatch(/仅用于 --evolution-file 的 kind:"apply"，与 --context-token 互斥/u);
  expect(carrier).toMatch(/相对路径按 CLI 调用时的工作目录解析.*严格 UTF-8 的一行完整令牌.*一个 BOM.*一个 LF 或 CRLF/u);
  expect(carrier).toMatch(/冲突或坏文件返回 USAGE_ERROR，不写入规格/u);
}

function documentedContextTokenFileExample(markdown: string, template: string): string {
  const section = markdown.split("\n### 讨论令牌文件\n")[1]?.split(/\n#{2,3} /u)[0];
  if (section === undefined) throw new Error("Missing the discussion token file example");
  expect(section).toMatch(/缺值、重复文件选项、同时传直接令牌[^。]*analyze 或 legacy/u);
  expect(section).toMatch(/文件缺失、不可读、UTF-8 字节非法、令牌为空[^。]*USAGE_ERROR[^。]*退出[^。]*1[^。]*不写入规格/u);
  expect(section).toMatch(/额外的换行、单独的 CR 或第二个开头的 BOM/u);
  expect(section).toMatch(/作用域、来源及有效性校验[^\n]*CONTEXT_TOKEN_STALE[^\n]*同一目标重新讨论/u);
  expect(section).toMatch(/四个入口都复用[^\n]*\$BaseArgs[^\n]*各自 analyze 所用的参数/u);
  expect(template).toContain("$context=Invoke-Ait ($BaseArgs+@('--evolution-file',$inputFile))");
  expect(template).toContain("return Invoke-Ait ($BaseArgs+@('--evolution-file',$ProposalFile,'--context-token',$context.context_token))");
  const examples = fences(section).filter(({ language }) => language === "powershell");
  expect(examples).toHaveLength(1);
  const example = examples[0]!.text;
  const filename = /^\s*\$tokenFile = Join-Path \$DraftRoot '([^'\r\n]+)'/mu.exec(example)?.[1];
  if (filename === undefined) throw new Error("Missing the documented relative token filename");
  expect(filename).toMatch(/[^\x00-\x7f]/u);
  expect(filename).toContain(" ");
  expect(filename).not.toMatch(/[/\\]/u);
  const steps = [
    "$tokenPath = [IO.Path]::GetFullPath($tokenFile, (Get-Location).Path)",
    "[IO.File]::WriteAllText($tokenPath, $context.context_token, [Text.UTF8Encoding]::new($false))",
    "return Invoke-Ait ($BaseArgs + @('--evolution-file', $ProposalFile, '--context-token-file', $tokenFile))",
  ];
  expect(example.trim().split("\n").slice(1).map((line) => line.trim())).toEqual(steps);
  return filename;
}

function checkDocumentedSameFileTdd(file: typeof CLI_DOC): void {
  const create = documentedMethodRow(file, "tdd create", "同一次讨论修改普通根");
  expect(create).toMatch(/普通 \/2 TDD 的 analyze[^。]*根设计[^。]*同文件直接 TEST 的判据[^。]*实际绑定文件的现行原文/u);
  expect(create).toMatch(/现行测试文件[^。]*background_refs/u);
  expect(create).toMatch(/evolution\.test_artifact[^。]*target[^。]*state[^。]*loaded[^。]*sha256[^。]*content_ref/u);
  const createSection = documentedMethodSection(file, "tdd create");
  expect(createSection).toMatch(/已绑定的单测文件缺失[^。\n]*state:"absent"[^。\n]*。缺失文件不能作为同次结清的依据/u);
  expect(createSection).toMatch(/不可读的绑定文件[^。\n]*READ_FAILED[^。\n]*。[^。\n]*测试文件跨调用[^。\n]*CONTEXT_TOKEN_STALE[^。\n]*重新分析/u);

  const confirm = documentedMethodSection(file, "tdd confirm");
  expect(confirm).toMatch(/已覆盖单测对候选根的影响[^。\n]*判据仍适用[^。\n]*待办已结清[^。\n]*无需再提交空差异/u);
  expect(confirm).toMatch(/仍有本文件 TEST 待办[^。\n]*重新 analyze。[^。\n]*新令牌提交空差异[^。\n]*。[^。\n]*真实的 TEST [^。\n]*modify/u);
  expect(confirm).toMatch(/设计确认保留单测与模块 TEST 各自的生成、回执和最终验收/u);

  const section = document(file).split("\n### 仅修改已有普通 TDD 的根\n")[1]?.split("\n### ")[0];
  if (section === undefined) throw new Error("Missing the same-file TDD discussion example");
  const examples = fences(section).filter(({ language }) => language === "powershell");
  expect(examples).toHaveLength(1);
  const example = examples[0]!.text;
  for (const step of [
    "$Version = $fsdConfirmed.version",
    "'specgraph', 'export', '--version', $Version",
    "$_.file -ceq $root[0].file",
    "$_.metadata.containingChunk -ceq $rootId",
    "$_.metadata.artifact_binding.owner -ceq $_.chunk_id",
    "$tddArgs = @('tdd', 'create', $rootId, '--file', $root[0].file)",
    "kind='analyze';contentMode='model'",
    "$discussion = Invoke-Ait ($tddArgs + @('--evolution-file', $analyzeFile))",
    "$artifact = $discussion.evolution.test_artifact",
    "$rootId -cnotin $discussion.evolution.required_decisions.id",
    "$artifact.target -cne $test[0].metadata.artifact_binding.target",
    "$artifact.state -cne 'loaded'",
    "$rootId -cnotin $discussedIds",
    "$test[0].chunk_id -cnotin $discussedIds",
    "Read-AitModelSource $discussion.model_input $artifact.content_ref",
    "(Get-AitSha256 ($utf8.GetBytes($testText))) -cne $artifact.sha256",
    "Write-AitModelText $discussion.model_input $modelFile",
    "Invoke-Ait ($tddArgs + @('--evolution-file', $applyFile, '--context-token', $discussion.context_token))",
  ]) expect(example, step).toContain(step);
  expect(example).toMatch(/kind='apply';graph=\(New-EmptyGraphChanges\)\s+decisions=@\(@\{id=\$rootId;action='modify'[^\n]*\s+content=\(Get-Content[^\n]*-Encoding utf8\)\}\)/u);
  expect(example).toMatch(/\$accepted = @\(\$written\.evolution\.decisions\)[\s\S]*?\$accepted\.Count -ne 1[\s\S]*?\$accepted\[0\]\.id -cne \$rootId/u);
  expect(example).toMatch(/\$written\.evolution\.pending[^\n]*\$written\.file[\s\S]*?'version', 'status', \$Version, '--inspect'\)\s+\$remaining = @\(\$current\.evolution\.pending[^\n]*\$written\.file/u);
  expect(example).toMatch(/if \(\$remaining\.Count\) \{\s+\$remaining \| Select-Object root_id,file,targets,causes,reason/u);
  expect(section).toMatch(/已覆盖候选根对单测的影响[^。\n]*判据仍适用[^。\n]*待办已结清时[^。\n]*无需再提交/u);
  expect(section).toMatch(/仍有待办时[^。\n]*blocked_by[^。\n]*。[^。\n]*Apply-Spec \$tddArgs/u);
  expect(section).toMatch(/新的[^。\n]*current-context\.json[^。\n]*这次讨论返回的令牌/u);
}

function objectLiteral(node: ts.Node | undefined, label: string): ts.ObjectLiteralExpression {
  if (node === undefined || !ts.isObjectLiteralExpression(node)) throw new Error("Missing " + label);
  return node;
}

function initializer(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  const property = object.properties.filter(ts.isPropertyAssignment).find((item) => propertyName(item.name) === name);
  return property?.initializer;
}

function dispatcherDeclarations() {
  const tree = ast("src/cli/dispatcher.ts");
  const variables = tree.statements.filter(ts.isVariableStatement).flatMap((node) => [...node.declarationList.declarations]);
  const variable = (name: string) => variables.find((item) => item.name.getText(tree) === name)?.initializer;
  const factory = (name: string) => {
    const statement = tree.statements.filter(ts.isFunctionDeclaration).find((node) => node.name?.text === name);
    const returned = statement?.body?.statements.filter(ts.isReturnStatement)[0]?.expression;
    return objectLiteral(returned, name);
  };
  return { variable, factory, routes: objectLiteral(variable("COMMANDS"), "COMMANDS") };
}

function checkDocumentedRoutes(file: typeof CLI_DOC): void {
  const { variable, factory, routes } = dispatcherDeclarations();
  const actual = new Map<string, string[]>([["--version", []]]);
  for (const route of routes.properties) {
    if (!ts.isPropertyAssignment(route)) throw new Error("Every route must have an explicit name");
    const name = propertyName(route.name);
    const expression = route.initializer;
    let flags: string[];
    if (ts.isCallExpression(expression)) {
      const called = expression.expression.getText();
      if (called === "docCreate") {
        const flagsName = initializer(factory(called), "flags")?.getText() ?? "";
        flags = flagNames(objectLiteral(variable(flagsName), flagsName));
        // The parser forwards parent but the public PRD input rejects it.
        if (name === "prd create") flags = flags.filter((flag) => flag !== "parent");
      } else if (called === "docConfirm") {
        const conditional = initializer(factory(called), "flags");
        if (conditional === undefined || !ts.isConditionalExpression(conditional)) throw new Error("Missing review flags");
        flags = flagNames(objectLiteral(name === "fsd confirm" ? conditional.whenTrue : conditional.whenFalse, name));
      } else if (called === "depsLike") {
        const object = objectLiteral(initializer(factory(called), "flags"), name);
        flags = flagNames(object);
        if (expression.arguments[0]?.kind === ts.SyntaxKind.TrueKeyword) {
          const spread = object.properties.find(ts.isSpreadAssignment)?.expression;
          const condition = spread !== undefined && ts.isParenthesizedExpression(spread) ? spread.expression : spread;
          if (condition === undefined || !ts.isConditionalExpression(condition) || !ts.isAsExpression(condition.whenTrue)) {
            throw new Error("Missing graph filter flags");
          }
          flags.push(...flagNames(objectLiteral(condition.whenTrue.expression, name)));
        }
      } else if (called === "docRevert") {
        flags = flagNames(objectLiteral(initializer(factory(called), "flags"), name));
      } else {
        throw new Error("Unhandled command factory " + called);
      }
    } else {
      const flagSpec = initializer(objectLiteral(expression, name), "flags");
      const flagObject = flagSpec !== undefined && ts.isIdentifier(flagSpec) ? variable(flagSpec.text) : flagSpec;
      flags = flagNames(objectLiteral(flagObject, name));
    }
    actual.set(name, flags);
  }

  expect(actual.size).toBe(39);
  const text = document(file);
  const catalogue = text.split("## 39 条 CLI 路由\n")[1]?.split("\n## ")[0];
  expect(catalogue).toBeDefined();
  const headings = [...catalogue!.matchAll(/^### `([^\n]+)`$/gmu)].map((match) => match[1]!);
  expect(headings.sort()).toEqual([...actual.keys()].sort());
  for (const [name, flags] of actual) {
    const entry = documentedMethodSection(file, name);
    const syntax = fences(entry).filter((fence) => fence.language === "text").flatMap((fence) => fence.text.split("\n"));
    expect(syntax.length, name).toBeGreaterThan(0);
    for (const line of syntax) expect(line === "ait " + name || line.startsWith("ait " + name + " "), line).toBe(true);
    const parameterTable = trackedDocumentationTables(entry).find((rows) => rows[0]?.[0] === "参数");
    expect(parameterTable, name).toBeDefined();
    const documentedFlags = parameterTable!.slice(1).flatMap(([label]) =>
      [...(label ?? "").matchAll(/--([\w-]+)/gu)].map((match) => match[1]!));
    expect([...new Set(documentedFlags)].sort(), name).toEqual([...flags].sort());
    expect(documentedMethodRow(file, name, "Node映射"), name).toMatch(/core\./u);
    expect(documentedMethodRow(file, name, "成功data"), name).not.toBe("");
    expect(documentedMethodRow(file, name, "退出码"), name).toMatch(/ok=true退出0.*ok=false退出1/u);
    expect(documentedMethodRow(file, name, "副作用/错误/重试"), name).not.toBe("");
  }
}

function checkDocumentedGeneration(file: typeof CLI_DOC): void {
  const contracts = [
    ["codegen prepare", "--version <v>", /可省略.*默认项目唯一活动版本.*显式.*同一个活动版本/u],
    ["codegen prepare", "成功data", /bundle_path:string.*仓外绝对路径.*sha256:string.*bytes:number.*version:string.*target_file:string.*source_file:string.*generation_token:string/u],
    ["codegen prepare", "交付准入", /普通写入.*已批准退役.*唯一活动版本.*TDD 层已有效确认.*继承设计/u],
    ["codegen prepare", "版本和阶段错误",
      /无活动版本.*NO_ACTIVE_VERSION.*多个活动版本.*ACTIVE_VERSION_CONFLICT/u,
      /基线.*已合入版本.*PHASE_NOT_OPEN.*不存在.*VERSION_NOT_FOUND.*TDD_NOT_CONFIRMED/u,
      /读取生成正文前.*交付文件和记录均未写入.*无令牌/u],
    ["codegen prepare", "/2 普通 TDD 根", /owner_chunk_id:string.*owner_file:string.*owner_kind:"tdd-root".*tdd_root:string/u],
    ["codegen prepare", "交付正文与写入范围",
      /模块验收取得所属 FSD 根.*自己的 TEST 判据.*模块公开能力的调用契约.*必要类型.*验收文件现状/u,
      /子模块 TEST 和文件单测按 ID 参与调度.*正文不作为本模块的生成依据/u],
    ["codegen receipt", "--generation-token <token>", /必填字符串.*原样.*本次成功 (?:codegen )?prepare.*data\.generation_token/u],
    ["codegen receipt", "--artifact-action delete", /省略.*普通写入.*退役.*delete.*当次交付/u],
    ["codegen receipt", "登记准入", /普通写入和退役.*唯一活动版本.*TDD 层已有效确认.*先核对活动版本和阶段.*再核对令牌/u],
    ["codegen receipt", "版本和阶段错误",
      /无活动版本.*NO_ACTIVE_VERSION.*多个活动版本.*ACTIVE_VERSION_CONFLICT.*TDD_NOT_CONFIRMED.*核验制品前.*回执未登记/u,
      /基线.*已合入版本.*已被替换的交付令牌.*拒绝/u],
    ["codegen receipt", "成功data",
      /普通回执.*version:string.*target_file:string.*bundle_sha256:string.*artifact_sha256:string.*generated_at:string/u,
      /删除回执.*artifact_action:"delete".*artifact_state:"absent".*before_artifact_sha256:string.*deleted_at:string/u],
    ["codegen receipt", "结果属主", /owner_chunk_id.*owner_file.*owner_kind.*普通根.*tdd_root.*两类 TEST 省略.*旧图返回该版真实 tdd_root/u],
    ["codegen receipt", "副作用/错误/重试", /实际文件字节计算 SHA-256.*删除回执核实该路径不存在.*相同有效令牌与相同目标结果可重复登记/u],
    ["codegen verify", "定位失败文件", /target_file.*code.*message.*owner_chunk_id.*tdd_root.*codegen prepare.*历史发现.*原文件绑定/u],
    ["codegen verify", "副作用/错误/重试", /只读.*历史绑定与current drift分开/u],
    ["acceptance show", "成功data", /required_runs\[\].*test_chunk.*同版图查唯一测试文件.*省略 test_tdd_root.*旧图.*真实测试 TDD 根/u],
  ] as const;
  for (const [command, label, ...rules] of contracts) {
    const row = documentedMethodRow(file, command, label);
    for (const rule of rules) expect(row, `${command} · ${label}`).toMatch(rule);
  }

  const text = document(file);
  expect(text).toMatch(/已合入版本可用实际版本 ID[^\n]*specgraph export --version <v>[^\n]*version status <v>[^\n]*codegen verify --version <v>/u);
  expect(text).toMatch(/历史测试制品的原属主仍是该版的测试 TDD 根/u);
  expect(text).toMatch(/叶模块、父模块和根模块[^\n]*黑盒验收[^\n]*公开调用[^\n]*各自实际执行的结果/u);
  expect(text).toMatch(/child_tests[^\n]*unit_targets[^\n]*执行前置[^\n]*subjects[^\n]*要验证的能力/u);
}

function flagNames(object: ts.ObjectLiteralExpression): string[] {
  return object.properties.filter(ts.isPropertyAssignment).map((flag) => propertyName(flag.name));
}


type TextRef = { text_index: number; start_byte: number; end_byte: number };
type CliFailure = { ok: false; code: string; error: string; details?: FailureDetails };
type ProjectRunner = NonNullable<AcceptanceSetInput["runner"]>;
const fixtureArgument = "示例 数据/输入 & 输出.json";

function documentedRunner(markdown: string): ProjectRunner {
  const examples = fences(markdown).filter(({ language, text }) =>
    language === "json" && /"protocol"\s*:\s*"ait-test-runner\/1"/u.test(text));
  expect(examples, "one CLI project runner JSON example").toHaveLength(1);
  return JSON.parse(examples[0]!.text) as ProjectRunner;
}

function readTextRef(texts: string[], { text_index, start_byte, end_byte }: TextRef): string {
  expect(Number.isSafeInteger(text_index) && text_index >= 0 && text_index < texts.length).toBe(true);
  const bytes = Buffer.from(texts[text_index]!, "utf8");
  return readUtf8Range(bytes, start_byte, end_byte);
}

function readUtf8Range(bytes: Buffer, start: number, end: number): string {
  expect(Number.isSafeInteger(start) && Number.isSafeInteger(end)).toBe(true);
  expect(0 <= start && start <= end && end <= bytes.length).toBe(true);
  for (const endpoint of [start, end]) {
    if (endpoint < bytes.length) expect(bytes[endpoint]! & 0xc0).not.toBe(0x80);
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(start, end));
}

function readModelSource(model: ModelInput, index: number): string {
  expect(model.mode).toBe("model-input");
  expect(Number.isSafeInteger(index) && index >= 0 && index < model.sources.length).toBe(true);
  const bytes = Buffer.from(model.text, "utf8");
  return model.sources[index]!.ranges.map((range) => {
    expect(range).toHaveLength(2);
    return readUtf8Range(bytes, range[0], range[1]);
  }).join("");
}

function assertModelGeneration(
  carrier: string, version: string, owner: string, target: string, testedFile: string, testedText: string,
  expectedRunner: Partial<ProjectRunner>,
): void {
  const model = JSON.parse(carrier) as ModelInput;
  expect(model.sources[0]?.id).toBe("Generation context");
  const context = JSON.parse(readModelSource(model, 0)) as {
    items: { id: string; sourceNumber: number; textBytes: number; textSha256: string }[];
    artifacts: { id: string; sourceNumber: number; target_file?: string; tested_file?: string;
      state: string; bytes: number; sha256: string | null }[];
  };
  expect(context).toMatchObject({ version: { kind: "version", id: version }, owner, target });
  expect(context.items.length).toBeGreaterThan(0);
  for (const item of context.items) {
    const index = item.sourceNumber - 1;
    const bytes = Buffer.from(readModelSource(model, index), "utf8");
    expect(model.sources[index]?.id).toBe(item.id);
    expect(bytes.length).toBe(item.textBytes);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(item.textSha256);
  }
  expect(context.artifacts).toEqual([
    expect.objectContaining({ tested_file: testedFile, state: "loaded", bytes: Buffer.byteLength(testedText),
      sha256: createHash("sha256").update(testedText, "utf8").digest("hex") }),
    expect.objectContaining({ target_file: target, state: "absent", bytes: 0, sha256: null }),
  ]);
  const [tested, absent] = context.artifacts;
  for (const artifact of context.artifacts) expect(model.sources[artifact.sourceNumber - 1]?.id).toBe(artifact.id);
  expect(Buffer.from(readModelSource(model, tested!.sourceNumber - 1), "utf8")).toEqual(Buffer.from(testedText, "utf8"));
  expect(model.text).toContain(testedText);
  expect(model.sources[absent!.sourceNumber - 1]?.ranges).toEqual([]);
  const runnerIndex = model.sources.length - 1;
  expect(model.sources[runnerIndex]).toMatchObject({ id: "Current TEST runner selection", view: "current", roles: ["test"] });
  expect(JSON.parse(readModelSource(model, runnerIndex))).toEqual(expectedRunner);
}

type ExpectedBundleArtifact = { kind: "tested" | "target"; file: string; content?: string };

function assertReferencedGenerationParts(
  parts: readonly string[], artifacts: readonly ExpectedBundleArtifact[],
  expectedExecution: object, expectedRunner: Partial<ProjectRunner>,
): void {
  expect(parts[0]).toBe("# AIT source bundle\n\n");
  expect(JSON.parse(parts[1]!)).toMatchObject({ edges: expect.any(Array), fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u) });
  let index = 2;
  while (parts[index]?.startsWith("\n## Source ")) {
    const header = /^\n## Source ([0-9a-f]{64})\n(\{[^\n]*\})\n\n$/u.exec(parts[index]!);
    if (header === null) throw new Error("The ordered source header is malformed");
    const meta = JSON.parse(header[2]!) as { textBytes: number; textSha256: string };
    const content = parts[index + 1];
    if (content === undefined) throw new Error("The ordered source has no complete body");
    expect(Buffer.byteLength(content, "utf8")).toBe(meta.textBytes);
    expect(createHash("sha256").update(content, "utf8").digest("hex")).toBe(meta.textSha256);
    expect(parts[index + 2]).toBe("\n\n<!-- end-source:" + header[1] + " -->\n");
    index += 3;
  }
  expect(index).toBeGreaterThan(2);
  expect(parts[index++]).toBe("\n\n## Current TEST execution\n\n");
  const execution = parts[index++];
  expect(execution).toMatch(/^\{[^\r\n]*\}(?![\s\S])/u);
  expect(JSON.parse(execution!)).toEqual(expectedExecution);
  for (const { kind, file, content } of artifacts) {
    const prefix = "\n\n## Current " + kind + " artifact\n\n";
    const segment = parts[index++];
    expect(segment?.startsWith(prefix)).toBe(true);
    const observed = JSON.parse(segment!.slice(prefix.length));
    const pathField = kind === "tested" ? "tested_file" : "target_file";
    if (content === undefined) {
      expect(observed).toEqual({ [pathField]: file, state: "absent", bytes: 0, sha256: null });
    } else {
      expect(observed).toEqual({ [pathField]: file, state: "loaded", bytes: Buffer.byteLength(content, "utf8"),
        sha256: createHash("sha256").update(content, "utf8").digest("hex") });
      expect(parts[index++]).toBe("\n### Exact current " + kind + " content\n\n");
      expect(parts[index++]).toBe(content);
    }
  }
  const runnerSection = /^\n\n## Current TEST runner selection\n\n(\{[^\r\n]*\})\n(?![\s\S])/u.exec(parts[index++] ?? "");
  if (runnerSection === null) throw new Error("Missing the ordered TEST runner selection");
  expect(JSON.parse(runnerSection[1]!)).toEqual(expectedRunner);
  expect(index).toBe(parts.length);
}

function emptyGraph(): GraphChanges {
  return {
    nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
    tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] },
  };
}

function exerciseDocumentedCli(
  analyzeExample: string, analyzeCommand: string, runnerExample: ProjectRunner, tokenFilename: string,
): void {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ait-cli-reference-"));
  let cwd = path.join(temp, "project");
  const home = path.join(temp, "home");
  const config = path.join(home, "gitconfig");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
    TEMP: temp, TMP: temp, TMPDIR: temp,
  });
  const bin = path.join(ROOT, "dist/src/bin.js");
  let observedProgress = false;
  const launch = (args: string[], status: number): string => {
    const proc = spawnSync(process.execPath, [bin, ...args], {
      cwd, env, encoding: "utf8", windowsHide: true, timeout: 45_000, maxBuffer: 16 * 1024 * 1024,
    });
    if (proc.error !== undefined) throw proc.error;
    expect(proc.status, args.join(" ") + "\n" + proc.stdout + proc.stderr).toBe(status);
    for (const line of proc.stderr.trim().split(/\r?\n/u).filter(Boolean)) {
      expect(JSON.parse(line)).toMatchObject({ operationId: expect.any(String), operation: expect.any(String),
        stage: expect.any(String), status: expect.stringMatching(/^(?:started|completed|failed)$/u) });
      observedProgress = true;
    }
    return proc.stdout.trim();
  };
  const envelope = <T,>(args: string[], status = 0): { ok: true; data: T } | CliFailure => {
    const stdout = launch(args, status);
    expect(stdout.split(/\r?\n/u), args.join(" ") + " emits exactly one final envelope").toHaveLength(1);
    const value = JSON.parse(stdout) as { ok: true; data: T } | CliFailure;
    expect(value.ok).toBe(status === 0);
    return value;
  };
  const invoke = <T,>(...args: string[]): T => {
    const result = envelope<T>(args);
    if (!result.ok) throw new Error(result.code + ": " + result.error);
    return result.data;
  };
  const reject = (args: string[], code = "USAGE_ERROR") => {
    const result = envelope(args, 1);
    expect(result).toMatchObject({ ok: false, code, error: expect.any(String) });
    if (result.ok) throw new Error("Expected a CLI failure");
    return result;
  };
  const jsonFile = (name: string, body: unknown): string => {
    const file = path.join(temp, name);
    fs.writeFileSync(file, JSON.stringify(body), "utf8");
    return file;
  };
  const protocol = "spec-evolution/1";
  const analyze = { protocol, kind: "analyze" };
  const prdAnalyze = JSON.parse(analyzeExample) as { protocol: string; kind: "analyze"; userRequest: string };
  const inlineDiscussion = (context: DocumentResult) => {
    if (context.mode !== "discussion-context" || context.evolution === undefined) throw new Error("Missing inline discussion");
    return { ...context, evolution: context.evolution };
  };
  const discussion = (args: string[], body: object = analyze) =>
    inlineDiscussion(invoke<DocumentResult>(...args, "--evolution-file", jsonFile("analyze.json", body)));
  const documentedPrd = (id: string) => {
    const [executable, ...args] = analyzeCommand.trim().split(/\s+/u);
    expect(executable).toBe("ait");
    const analyzeFile = jsonFile("prd-analyze.json", prdAnalyze);
    return inlineDiscussion(invoke<DocumentResult>(...args.map((arg) => {
      if (arg === "$PrdRoot") return id;
      if (arg === ".\\prd-analyze.json") return analyzeFile;
      return arg;
    })));
  };
  const apply = (args: string[], token: string, decisions: unknown[], graph: GraphChanges, userRequest?: string) =>
    invoke<{ mode: string; chunks: string[] }>(...args, "--evolution-file",
      jsonFile("apply.json", { protocol, kind: "apply", userRequest, decisions, graph }), "--context-token", token);
  const add = (id: string, file: string, after_chunk: string | null, heading: string, body: string) => ({
    id, action: "add", reason: prdAnalyze.userRequest,
    placement: { file, after_chunk }, content: '<!-- @id:' + id + ' -->\n## ' + heading + '\n' + body + '\n',
  });
  const prd = "[PRD]-documentation";
  const requirement = prd + ":report";
  const fsd = "[FSD]-documentation";
  const responsibility = fsd + ":report";
  const module = fsd + ":TEST";
  const tdd = "[TDD]-documentation_report";
  const unit = tdd + ":TEST";
  const prdFile = 'prd/' + prd + '.md';
  const fsdFile = 'fsd/' + fsd + '.md';
  const tddFile = 'tdd/' + tdd + '.md';
  const implementation = "src/report.txt";
  const unitFile = "tests/报告 & 单测.mjs";
  const moduleFile = "tests/报告 & 验收.mjs";
  const preparedInput = path.join(temp, "prepared-input.txt");
  const rejectUnit = path.join(temp, "reject-unit");
  const prepareScript = "scripts/prepare test fixtures.mjs";
  const sessionLaunches = path.join(temp, "session-launches.txt");
  // Use the documented runner shape with the isolated project's Node scripts.
  const singleItemRunner = {
    ...runnerExample,
    file: ["node", "{file}", fixtureArgument],
    group: ["node", "{file}", "{group}"],
    list: ["node", "{file}", "--list"],
    prepare: { fixtures: ["node", prepareScript, fixtureArgument] },
  } satisfies ProjectRunner;
  const runner = { ...singleItemRunner, session: ["node", "{file}", "--session"] } satisfies ProjectRunner;
  const { prepare: _prepare, ...incompleteRunner } = runner;
  const { list: _list, ...runnerWithoutList } = runner;
  const runnerFile = jsonFile("test runner 配置.json", runner);
  const incompleteRunnerFile = jsonFile("runner with missing preparation.json", incompleteRunner);
  const runnerSelection = (file: string) => ["acceptance", "set", "--runner-file", file];
  const unitExecutions = [
    { id: "unit_report", scenario_chunk: null, execution: { select: { group: "exact report bytes" } } },
    { id: "unit_rejected", scenario_chunk: null, execution: { select: { group: "reject invalid report" } } },
  ] satisfies TestBinding["runs"];
  const moduleExecution = { select: "file" as const, prepare: ["fixtures"] };
  const report = "报告：雪🌏\n";
  const requestedVersion = "v0.1";
  const prdArgs = ["prd", "create", prd];
  const fsdArgs = ["fsd", "create", fsd, "--file", fsdFile, "--parent", prd];
  const tddArgs = ["tdd", "create", tdd, "--file", tddFile, "--parent", responsibility];
  const moduleCoverage = (targets: string[]): TestBinding => ({
    test_chunk: module, kind: "module", test_tdd_roots: [], subjects: [responsibility], child_tests: [], unit_targets: targets,
    runs: [{ id: "module_report", scenario_chunk: module, execution: moduleExecution }],
  });
  const graphExport = (...args: string[]) => invoke<SpecGraph>("specgraph", "export", ...args);
  const preparation = (owner: string, ...options: string[]) => ["codegen", "prepare", owner, ...options];
  const registration = (token: string) => ["codegen", "receipt", "--generation-token", token];
  try {
    fs.mkdirSync(cwd);
    fs.mkdirSync(home);
    fs.writeFileSync(config, "[user]\n\tname = Documentation Test\n\temail = docs@example.invalid\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n");
    fs.writeFileSync(path.join(cwd, ".gitignore"), "project-docs/\n");
    for (const args of [["init", "--initial-branch=main", "--template="], ["add", "--", ".gitignore"],
      ["commit", "-m", "Isolated CLI documentation fixture"]]) {
      execFileSync("git", args, { cwd, env, windowsHide: true, stdio: "pipe" });
    }
    expect(invoke<ProjectCheckResult>("init", "--check").ok).toBe(false);
    expect(fs.existsSync(path.join(cwd, "project-docs"))).toBe(false);
    invoke("init", "--name", "demo");
    const windows = process.platform === "win32";
    const wrapperFile = "project-docs/.ait/" + (windows ? "ait-cli.cmd" : "ait-cli");
    const wrapper = path.join(cwd, wrapperFile);
    const wrapperState = () => fs.existsSync(wrapper) ? {
      bytes: fs.readFileSync(wrapper), mode: fs.statSync(wrapper).mode & 0o777,
    } : null;
    const checkWrapper = (expected: ProjectCheckResult) => {
      const beforeCheck = wrapperState();
      const actual = invoke<ProjectCheckResult>("init", "--check");
      expect(actual).toMatchObject(expected);
      expect(actual.wrapper_issue).toBe(expected.wrapper_issue);
      expect(wrapperState()).toEqual(beforeCheck);
    };
    checkWrapper({ ok: true, missing: [] });
    const originalWrapper = wrapperState()!;
    fs.unlinkSync(wrapper);
    checkWrapper({ ok: false, missing: [wrapperFile], wrapper_issue: "missing" });
    fs.writeFileSync(wrapper, "invalid entrypoint\n", "utf8");
    if (!windows) fs.chmodSync(wrapper, originalWrapper.mode);
    checkWrapper({ ok: false, missing: [], wrapper_issue: "not_executable" });

    const alternateBin = path.join(temp, "alternate-bin.cjs");
    fs.writeFileSync(alternateBin, 'throw new Error("Wrapper checks must not execute the entrypoint");\n');
    const escapePath = (file: string) => windows ? file.replaceAll("%", "%%") : file.replaceAll("'", "'\\''");
    const originalText = originalWrapper.bytes.toString("utf8");
    const mismatched = originalText.replace(escapePath(bin), () => escapePath(alternateBin));
    expect(mismatched).not.toBe(originalText);
    fs.writeFileSync(wrapper, mismatched, "utf8");
    checkWrapper({ ok: false, missing: [], wrapper_issue: "mismatch" });
    reject(["init", "--check", "--refresh-wrapper"]);
    expect(fs.readFileSync(wrapper, "utf8")).toBe(mismatched);
    invoke("init", "--refresh-wrapper");
    checkWrapper({ ok: true, missing: [] });
    expect(wrapperState()).toEqual(originalWrapper);
    expect(invoke("version", "status", "--capabilities")).toMatchObject({
      capabilities: { direct_test_artifacts: 1, context_references: 1, model_input: 1, graph_test_execution: 1 },
    });
    for (const args of [
      ["unknown"], ["--version", "extra"], ["init", "--check=true"],
      ["version", "confirm", requestedVersion, "--root", cwd], ["version", "confirm", requestedVersion, "--cancel"],
      ["version", "status", "--capabilities", "--capabilities"], ["version", "status", "--capabilities", requestedVersion],
      ["fsd", "confirm", "--review-context", "--review-file", "unused.json"], ["codegen", "receipt"],
      ["fsd", "confirm", "--content-mode", "model"],
      ["fsd", "confirm", "--review-file", "unused.json", "--content-mode", "model"],
      ["fsd", "confirm", "--review-context", "--content-mode"],
      ["fsd", "confirm", "--review-context", "--content-mode="],
      ["fsd", "confirm", "--review-context", "--content-mode", "inline"],
      ["fsd", "confirm", "--review-context", "--content-mode", "references"],
      ["fsd", "confirm", "--review-context", "--content-mode", "model", "--content-mode", "model"],
      [...prdArgs, "--content", "text", "--content-file", "unused.md"],
      [...fsdArgs, "--evolution-file", "unused.json", "--content", "text"],
      ["codegen", "prepare", tdd, "--content-mode", "inline", "--content-mode", "references"],
    ]) reject(args);
    reject(preparation(tdd), "NO_ACTIVE_VERSION");
    reject(registration("unissued"), "NO_ACTIVE_VERSION");
    reject(runnerSelection(runnerFile), "NO_ACTIVE_VERSION");
    const opened = invoke<{ version: string; graph_schema: string }>("version", "create", requestedVersion);
    expect(opened).toMatchObject({ version: requestedVersion, graph_schema: "ait-specgraph/2" });
    const { version } = opened;
    const meta = path.join(cwd, "project-docs", ".meta");
    const sharedConfig = path.join(meta, "config.yaml");
    const readSharedConfig = () => fs.existsSync(sharedConfig) ? fs.readFileSync(sharedConfig) : null;
    const planFile = path.join(meta, "acceptance", version, "plan.local.json");
    const originalConfig = readSharedConfig();
    const unreadRunner = path.join(temp, "nonexistent runner.json");
    for (const args of [
      ["acceptance", "set", "node --test", "--runner-file", unreadRunner],
      [...runnerSelection(unreadRunner), "--plan-file", path.join(temp, "nonexistent plan.json")],
      [...runnerSelection(unreadRunner), "--runner-file", runnerFile],
    ]) reject(args);
    expect(readSharedConfig()).toEqual(originalConfig);
    const configured = invoke<AcceptanceConfigResult>(...runnerSelection(incompleteRunnerFile));
    expect(configured).toMatchObject({ command: null, layered: { version, plan: null, evidence: [], complete: false } });
    expect(parse(readSharedConfig()!.toString("utf8"))).toMatchObject({ acceptance_runner: incompleteRunner });
    expect(fs.existsSync(planFile)).toBe(false);
    expect(fs.existsSync(preparedInput)).toBe(false);
    reject(preparation(tdd, "--version", "baseline"), "PHASE_NOT_OPEN");
    reject(preparation(tdd, "--version", "v0.99"), "VERSION_NOT_FOUND");
    const prdContext = documentedPrd(prd);
    expect(prdContext.evolution.original_request).toBe(prdAnalyze.userRequest);
    const prdGraph = emptyGraph();
    prdGraph.nodes.set.push(
      { id: prd, file: prdFile, layer: "prd", role: "root", containing_chunk: null },
      { id: requirement, file: prdFile, layer: "prd", role: "responsibility", containing_chunk: prd },
    );
    const requirementBody = "**用户故事:** 作为读者，我希望查看完整报告。\n\n### 验收标准\n1. WHEN 读取报告 THEN 系统 SHALL 返回完整 UTF-8 内容。";
    const firstRequirement = add(requirement, prdFile, prd, "Read the published report", requirementBody);
    const tokenFile = path.join(".cli-drafts", tokenFilename);
    const tokenPath = path.join(cwd, tokenFile);
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
    fs.writeFileSync(tokenPath, prdContext.context_token, "utf8");
    const prdApplyFile = jsonFile("prd-apply.json", {
      protocol, kind: "apply", userRequest: prdAnalyze.userRequest, graph: prdGraph,
      decisions: [add(prd, prdFile, null, "Report scope", prdAnalyze.userRequest), firstRequirement],
    });
    const tokenFileApply = [...prdArgs, "--evolution-file", prdApplyFile, "--context-token-file", tokenFile];
    const graphBeforeConflict = graphExport("--version", version);
    reject([...tokenFileApply, "--context-token", "conflicting-direct-option"]);
    expect(graphExport("--version", version)).toEqual(graphBeforeConflict);
    expect(invoke(...tokenFileApply)).toMatchObject({ mode: "written", id: prd,
      chunks: expect.arrayContaining([prd, requirement]) });
    fs.unlinkSync(tokenPath);
    expect(parse(launch(["baseline-summary"], 0))).toEqual([]);
    expect(envelope(["baseline-summary", "--scope", "prd", "--format", "json"])).toEqual({ ok: true, data: [] });
    invoke("prd", "confirm");
    const fsdContext = discussion(fsdArgs);
    const explicitInline = discussion(fsdArgs, { ...analyze, contentMode: "inline" });
    expect(explicitInline.background).toBe(fsdContext.background);
    const refs = invoke<{ mode: string; texts: string[]; background_refs: TextRef[]; evolution: {
      sources: { id: string; content_ref: TextRef }[];
    } }>(...fsdArgs, "--evolution-file", jsonFile("references.json", { ...analyze, contentMode: "references" }));
    expect(refs.mode).toBe("discussion-context-references");
    expect(refs.background_refs.map((ref) => readTextRef(refs.texts, ref)).join("")).toBe(fsdContext.background);
    expect(refs.evolution.sources.map(({ id, content_ref }) => ({ id, content: readTextRef(refs.texts, content_ref) })))
      .toEqual(fsdContext.evolution.sources.map(({ id, content }) => ({ id, content })));
    expect(readTextRef(["前需求😀后"], { text_index: 0, start_byte: 3, end_byte: 13 })).toBe("需求😀");
    const fsdGraph = emptyGraph();
    fsdGraph.nodes.set.push(
      { id: fsd, file: fsdFile, layer: "fsd", role: "root", containing_chunk: null },
      { id: responsibility, file: fsdFile, layer: "fsd", role: "responsibility", containing_chunk: fsd },
      { id: module, file: fsdFile, layer: "fsd", role: "test", containing_chunk: fsd },
    );
    fsdGraph.add.push({ src: prd, dst: fsd, rel: "derives" });
    fsdGraph.artifacts.set.push({ owner_chunk: module, target_file: moduleFile });
    fsdGraph.tests.set.push(moduleCoverage([]));
    apply(fsdArgs, fsdContext.context_token, [
      add(fsd, fsdFile, null, "Report module", "Publish the documented report.\n\n### 对外接口\n"),
      add(responsibility, fsdFile, fsd, "Report file", "Write the complete UTF-8 report.\n\n### 对外接口\n"),
      add(module, fsdFile, responsibility, "Module report TEST", "1. WHEN published THEN independently check the report.\n\n### 对外接口\n"),
    ], fsdGraph);
    invoke("fsd", "confirm");
    const tddContext = discussion(tddArgs);
    const tddGraph = emptyGraph();
    tddGraph.nodes.set.push(
      { id: tdd, file: tddFile, layer: "tdd", role: "root", containing_chunk: null },
      { id: unit, file: tddFile, layer: "tdd", role: "test", containing_chunk: tdd },
    );
    tddGraph.add.push({ src: responsibility, dst: tdd, rel: "details" });
    tddGraph.artifacts.set.push({ owner_chunk: tdd, target_file: implementation }, { owner_chunk: unit, target_file: unitFile });
    tddGraph.tests.set.push({ test_chunk: unit, kind: "unit", test_tdd_roots: [], subjects: [tdd], child_tests: [], unit_targets: [],
      runs: unitExecutions }, moduleCoverage([unit]));
    apply(tddArgs, tddContext.context_token, [
      add(tdd, tddFile, null, "UTF-8 report implementation", "Write 报告：雪🌏 with one LF."),
      add(unit, tddFile, tdd, "Report unit TEST", "1. WHEN generated THEN check its complete bytes."),
    ], tddGraph);
    reject(preparation(tdd), "TDD_NOT_CONFIRMED");
    reject(registration("unissued"), "TDD_NOT_CONFIRMED");
    const tddConfirmed = invoke<LayerConfirmResult>("tdd", "confirm");
    expect(tddConfirmed.version).toBe(version);

    const exported = invoke<SpecGraph>(...documentedModelArgs("$ownerGraph", { $Version: tddConfirmed.version }));
    const byUri = new Map(exported.specs.map((node) => [node.uri, node.chunk_id]));
    expect(exported.edges.map(({ src, dst, rel }) => [byUri.get(src), byUri.get(dst), rel]))
      .toContainEqual([responsibility, tdd, "details"]);
    const owners = exported.specs.filter((node) => {
      const binding = node.metadata.artifact_binding as { owner?: string } | undefined;
      return binding?.owner === node.chunk_id;
    });
    expect(owners.map(({ chunk_id }) => chunk_id).sort()).toEqual([tdd, unit, module].sort());
    const imports = 'import assert from "node:assert/strict";\nimport fs from "node:fs";\n';
    const reportCheck = 'assert.equal(fs.readFileSync(new URL("../src/report.txt", import.meta.url), "utf8"), ' + JSON.stringify(report) + ');';
    const unitBody = imports + [
      'import { createInterface } from "node:readline";',
      'const runs = new Map(' + JSON.stringify(unitExecutions.map(({ id, execution }) => [id, execution.select])) + ');',
      'if (process.argv[2] === "--list") {',
      '  const groups = Array.from(runs.values(), ({ group: id }) => ({ id, cases: [id] }));',
      '  console.log(JSON.stringify({ groups }));',
      '} else {',
      '  assert.deepEqual(process.argv.slice(2), ["--session"]);',
      '  fs.appendFileSync(' + JSON.stringify(sessionLaunches) + ', process.pid + "\\n");',
      '  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });',
      '  const seen = new Set();',
      '  for await (const line of input) {',
      '    const { type, id, testChunkId, file, select, timeoutMs } = JSON.parse(line);',
      '    if (type === "cancel") continue;',
      '    assert.equal(type, "run");',
      '    assert.equal(testChunkId, ' + JSON.stringify(unit) + ');',
      '    assert.equal(file, ' + JSON.stringify(unitFile) + ');',
      '    assert.ok(runs.has(id) && !seen.has(id));',
      '    assert.deepEqual(select, runs.get(id));',
      '    assert.equal(timeoutMs, ' + JSON.stringify(runner.timeoutMs) + ');',
      '    seen.add(id);',
      '    console.log(JSON.stringify({ type: "started", id, select }));',
      '    let reason = null;',
      '    try {',
      '      ' + reportCheck,
      '      if (id === "unit_rejected") {',
      '        assert.ok(!fs.existsSync(' + JSON.stringify(rejectUnit) + '), "The invalid report check failed");',
      '      }',
      '    } catch (error) {',
      '      reason = error.message;',
      '    }',
      '    console.log(JSON.stringify({ type: "result", id, select, count: 1, signal: null, reason,',
      '      status: reason === null ? "passed" : "failed", exitCode: reason === null ? 0 : 7 }));',
      '  }',
      '}', '',
    ].join("\n");
    const moduleBody = imports + [
      reportCheck,
      'assert.deepEqual(process.argv.slice(2), ' + JSON.stringify([fixtureArgument]) + ');',
      'assert.equal(fs.readFileSync(' + JSON.stringify(preparedInput) + ', "utf8"), process.argv[2]);', '',
    ].join("\n");
    fs.mkdirSync(path.join(cwd, "scripts"));
    fs.writeFileSync(path.join(cwd, prepareScript), imports +
      'assert.deepEqual(process.argv.slice(2), ' + JSON.stringify([fixtureArgument]) + ');\n' +
      'fs.writeFileSync(' + JSON.stringify(preparedInput) + ', process.argv[2]);\n', "utf8");
    const bodies = new Map([[implementation, report], [unitFile, unitBody], [moduleFile, moduleBody]]);
    type Delivery = { bundle_path: string; bytes: number; sha256: string; generation_token: string; target_file: string;
      owner_chunk_id: string; owner_kind: string; owner_file: string; tdd_root?: string; version: string; source_file: string };
    const verification = () => invoke<GenerationVerification>("codegen", "verify", "--version", version);
    const unitFinding = verification().findings.find(({ target_file }) => target_file === unitFile);
    expect(unitFinding).toMatchObject({ owner_chunk_id: unit, owner_file: tddFile, owner_kind: "tdd-test",
      code: expect.any(String), message: expect.any(String) });
    expect(unitFinding).not.toHaveProperty("tdd_root");
    const orderedOwners = [...owners].sort((left, right) => Number(right.chunk_id === tdd) - Number(left.chunk_id === tdd));
    for (const node of orderedOwners) {
      const binding = node.metadata.artifact_binding as { target: string };
      const ordinary = node.chunk_id === tdd;
      const mode = ordinary ? [] : ["--version", version, "--content-mode", "references"];
      const delivery = invoke<Delivery>(...preparation(node.chunk_id, ...mode));
      const owner = { owner_chunk_id: node.chunk_id, owner_file: node.file,
        owner_kind: ordinary ? "tdd-root" : node.type + "-test" };
      expect(delivery).toMatchObject({ ...owner, version, target_file: binding.target,
        generation_token: expect.stringMatching(/\S/u) });
      if (ordinary) expect(delivery.tdd_root).toBe(tdd);
      else expect(delivery).not.toHaveProperty("tdd_root");
      expect(path.isAbsolute(delivery.bundle_path)).toBe(true);
      const bundleFromProject = path.relative(cwd, delivery.bundle_path);
      expect(path.isAbsolute(bundleFromProject) || bundleFromProject.split(path.sep)[0] === "..").toBe(true);
      expect(path.normalize(delivery.source_file).endsWith(path.sep + path.normalize(node.file))).toBe(true);
      const bytes = fs.readFileSync(delivery.bundle_path);
      expect(bytes.length).toBe(delivery.bytes);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(delivery.sha256);
      const carrier = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const unitOwner = node.chunk_id === unit;
      const selectedRunner = {
        protocol: runner.protocol, timeoutMs: runner.timeoutMs ?? 600_000,
        ...(unitOwner ? { session: runner.session, list: runner.list } : { file: runner.file }),
      };
      if (mode.length > 0) {
        const encoded = JSON.parse(carrier) as { mode: string; texts: string[]; content_refs: TextRef[] };
        expect(encoded.mode).toBe("generation-content-references");
        expect(encoded.content_refs.length).toBeGreaterThan(0);
        const parts = encoded.content_refs.map((ref) => readTextRef(encoded.texts, ref));
        expect(encoded.texts.every((text) => typeof text === "string")).toBe(true);
        expect(new Set(encoded.texts).size).toBe(encoded.texts.length);
        const containing = node.metadata.containingChunk;
        const testedRoots = exported.specs.filter(({ chunk_id, type, metadata }) => chunk_id === containing &&
          type === "tdd" && metadata.role === "root" &&
          (metadata.artifact_binding as { owner?: string } | undefined)?.owner === chunk_id);
        const artifacts: ExpectedBundleArtifact[] = [{ kind: "target", file: delivery.target_file }];
        if (unitOwner) {
          expect(testedRoots).toHaveLength(1);
          const tested = testedRoots[0]!.metadata.artifact_binding as { target: string };
          expect(tested.target).toBe(implementation);
          artifacts.unshift({ kind: "tested", file: tested.target, content: report });
        }
        const selections = unitOwner
          ? [...unitExecutions].sort((left, right) => left.id.localeCompare(right.id)).map(({ id, execution }) => ({
            select: execution.select, requiredRuns: [{ id, scenario: null }],
          }))
          : [{ select: "file", requiredRuns: [{ id: "module_report", scenario: module, prepare: ["fixtures"] }] }];
        assertReferencedGenerationParts(parts, artifacts, {
          owner: node.chunk_id, target_file: delivery.target_file, childTests: [], unitTargets: unitOwner ? [] : [unit], selections,
        }, selectedRunner);
      } else {
        expect(carrier).toMatch(/^# AIT source bundle/u);
        const targetState = carrier.split("\n## Current target artifact\n").at(-1);
        expect(JSON.parse(targetState!)).toMatchObject({ target_file: delivery.target_file, state: "absent" });
      }
      const useModel = node.chunk_id === unit;
      const resultDelivery = useModel ? invoke<Delivery>(...documentedModelArgs("$delivery", {
        "$selected[0].chunk_id": node.chunk_id, $Version: tddConfirmed.version,
      })) : delivery;
      if (useModel) {
        expect(resultDelivery).toMatchObject({ ...owner, version, target_file: binding.target });
        expect(resultDelivery).not.toHaveProperty("tdd_root");
        expect(resultDelivery.generation_token).toMatch(/\S/u);
        expect(path.isAbsolute(resultDelivery.bundle_path)).toBe(true);
        const fileBytes = fs.readFileSync(resultDelivery.bundle_path);
        expect(fileBytes.length).toBe(resultDelivery.bytes);
        expect(createHash("sha256").update(fileBytes).digest("hex")).toBe(resultDelivery.sha256);
        assertModelGeneration(new TextDecoder("utf-8", { fatal: true }).decode(fileBytes),
          version, node.chunk_id, binding.target, implementation, report, selectedRunner);
      }
      const body = bodies.get(delivery.target_file);
      if (body === undefined) throw new Error("Unexpected target " + delivery.target_file);
      const artifact = path.join(cwd, delivery.target_file);
      fs.mkdirSync(path.dirname(artifact), { recursive: true });
      fs.writeFileSync(artifact, body);
      const receiptArgs = useModel ? documentedModelArgs("$receipt", {
        "$delivery.generation_token": resultDelivery.generation_token,
      }) : registration(resultDelivery.generation_token);
      const receipt = invoke(...receiptArgs);
      expect(receipt).toMatchObject({ ...owner, version, target_file: delivery.target_file, bundle_sha256: resultDelivery.sha256,
        artifact_sha256: createHash("sha256").update(body, "utf8").digest("hex"), generated_at: expect.any(String) });
      if (ordinary) expect(receipt).toHaveProperty("tdd_root", tdd);
      else expect(receipt).not.toHaveProperty("tdd_root");
    }
    const verified = verification();
    expect(verified).toMatchObject({ passed: true, findings: [] });

    const missing = invoke<AcceptanceConfigResult>("acceptance", "show");
    expect(missing).toMatchObject({ command: null, layered: { version, plan: null, plan_fingerprint: null,
      uncovered_runs: expect.arrayContaining(["module_report"]), complete: false, evidence: [] } });
    const requiredRunIds = [...unitExecutions.map(({ id }) => id), "module_report"].sort();
    const blocked = reject(["version", "confirm", version], "ACCEPTANCE_PLAN_REQUIRED");
    expect(blocked.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "ACCEPTANCE_RUN_NOT_CONFIGURED", chunk_id: module,
        message: expect.stringContaining("undefined preparation fixtures") }),
    ]));
    expect(fs.existsSync(preparedInput)).toBe(false);
    const unitRunIds = unitExecutions.map(({ id }) => id);
    for (const [capability, configuration] of [["session", singleItemRunner], ["list", runnerWithoutList]] as const) {
      // The older runner configuration remains readable. The active graph identifies the missing capability.
      const inputFile = jsonFile("runner without " + capability + ".json", configuration);
      expect(invoke<AcceptanceConfigResult>(...runnerSelection(inputFile))).toMatchObject({ command: null });
      expect(parse(readSharedConfig()!.toString("utf8")).acceptance_runner).toEqual(configuration);
      const located = invoke<AcceptanceConfigResult>("acceptance", "show");
      expect(located.layered).toMatchObject({ version, plan: null, plan_fingerprint: null, complete: false, evidence: [],
        uncovered_runs: expect.arrayContaining(unitRunIds), required_runs: expect.arrayContaining(unitExecutions.map((run) =>
          expect.objectContaining({ ...run, test_chunk: unit, file: unitFile }))),
      });
      const refused = reject(["acceptance", "run"], "ACCEPTANCE_PLAN_REQUIRED");
      expect(refused.details?.issues).toEqual(expect.arrayContaining(unitRunIds.map((id) => expect.objectContaining({
        code: "ACCEPTANCE_RUN_NOT_CONFIGURED", chunk_id: unit,
        message: expect.stringContaining("TEST " + unit + ", run " + id + " (" + unitFile + "): requires acceptance_runner." + capability),
      }))));
      expect(fs.existsSync(preparedInput)).toBe(false);
      expect(fs.existsSync(sessionLaunches)).toBe(false);
    }

    invoke<AcceptanceConfigResult>(...runnerSelection(runnerFile));
    expect(parse(readSharedConfig()!.toString("utf8"))).toMatchObject({ acceptance_runner: runner });
    const configuredBytes = readSharedConfig();
    const required = invoke<AcceptanceConfigResult>("acceptance", "show");
    expect(readSharedConfig()).toEqual(configuredBytes);
    expect(fs.existsSync(planFile)).toBe(false);
    expect(fs.existsSync(preparedInput)).toBe(false);
    const currentPlan = required.layered?.plan;
    if (currentPlan === undefined || currentPlan === null) throw new Error("The current graph must supply an execution plan");
    expect(currentPlan.version).toBe(version);
    const requiredRuns = required.layered!.required_runs;
    expect(requiredRuns.map(({ id }) => id).sort()).toEqual(requiredRunIds);
    expect(requiredRuns).toEqual(expect.arrayContaining([
      ...unitExecutions.map((run) => expect.objectContaining({ ...run, test_chunk: unit, file: unitFile })),
      expect.objectContaining({ id: "module_report", test_chunk: module, file: moduleFile, execution: moduleExecution }),
    ]));
    for (const run of requiredRuns) expect(run).not.toHaveProperty("test_tdd_root");
    expect(currentPlan.runs).toEqual(expect.arrayContaining([
      ...unitExecutions.map(({ id }) => expect.objectContaining({ id, testChunkId: unit,
        argv: ["node", unitFile, "--session"] })),
      expect.objectContaining({ id: "module_report", argv: ["node", moduleFile, fixtureArgument],
        after: expect.arrayContaining(unitExecutions.map(({ id }) => id)) }),
    ]));
    fs.writeFileSync(rejectUnit, "fail the selected group");
    const failed = invoke<AcceptanceOutcome>("acceptance", "run");
    expect(failed).toMatchObject({ ran: true, passed: false, exitCode: 7, layered: { complete: false } });
    expect(failed.layered?.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ run_id: "unit_report", test_chunk: unit, status: "passed", exit_code: 0, reason: null, log_ref: null }),
      expect.objectContaining({ run_id: "unit_rejected", test_chunk: unit, status: "failed", exit_code: 7,
        reason: "The invalid report check failed", log_ref: null }),
      expect.objectContaining({ run_id: "module_report", status: "not_run", reason: expect.any(String),
        started_at: null, finished_at: null, exit_code: null }),
    ]));
    const sessionStarts = () => fs.readFileSync(sessionLaunches, "utf8").trim().split("\n");
    expect(sessionStarts()).toHaveLength(1);
    fs.unlinkSync(rejectUnit);
    const confirmed = invoke<VersionConfirmResult>("version", "confirm", version);
    expect(confirmed).toMatchObject({ version, passed: true, acceptance: {
      ran: true, passed: true, exitCode: 0, layered: { complete: true, uncovered_runs: [] },
    } });
    expect(sessionStarts()).toHaveLength(2);
    const evidence = confirmed.acceptance.layered!.evidence;
    expect(evidence.map(({ run_id }) => run_id)).toEqual(currentPlan.runs.map(({ id }) => id));
    const standaloneEvidenceIds = new Set(failed.layered?.evidence.map(({ evidence_id }) => evidence_id));
    for (const entry of evidence) {
      expect(entry).toMatchObject({ status: "passed", exit_code: 0, started_at: expect.any(String), finished_at: expect.any(String) });
      expect(standaloneEvidenceIds.has(entry.evidence_id)).toBe(false);
    }
    expect(fs.readFileSync(preparedInput, "utf8")).toBe(fixtureArgument);
    expect(invoke<VersionMergeResult>("version", "merge", version)).toMatchObject({
      version, git: "committed", tag_created: true, generation_receipts: { passed: true, findings: [] },
    });
    expect(invoke("version", "status", version, "--inspect")).toMatchObject({ phase: "merged",
      acceptance: { evidence: expect.arrayContaining(evidence) } });
    expect(fs.existsSync(planFile)).toBe(false);

    // Reuse the checked-in merged project for historical and inherited inputs.
    cwd = path.join(temp, "inherited-project");
    const fixture = JSON.parse(fs.readFileSync(path.join(ordinaryProjectRoot(), "seed.json"), "utf8")) as { files: string[] };
    copyOrdinaryProjectFiles(cwd, fixture.files);
    expect(invoke("init")).toMatchObject({ specification_state: "populated" });
    execFileSync("git", ["tag", "v0.1"], { cwd: path.join(cwd, "project-docs"), env, windowsHide: true, stdio: "pipe" });
    const baseline = graphExport();
    const next = invoke<{ version: string; based_on: string }>("version", "create", "v0.2");
    const historicalGraph = graphExport("--version", next.based_on);
    const inherited = graphExport("--version", next.version);
    const projectFacts = (graph: SpecGraph) => {
      const ids = new Map(graph.specs.map(({ uri, chunk_id }) => [uri, chunk_id]));
      return {
        nodes: graph.specs.map(({ chunk_id }) => chunk_id).sort(),
        edges: graph.edges.map(({ src, dst, rel }) => {
          if (!ids.has(src) || !ids.has(dst)) throw new Error("Exported edge has no matching node URI");
          return [ids.get(src), ids.get(dst), rel];
        }),
      };
    };
    expect(projectFacts(inherited)).toEqual(projectFacts(baseline));
    expect(projectFacts(historicalGraph)).toEqual(projectFacts(baseline));
    expect(graphExport()).toEqual(baseline);
    expect(invoke("version", "status", next.based_on)).toMatchObject({ version: next.based_on, phase: "merged" });
    const inheritedPrd = inherited.specs.find((node) => node.type === "prd" && node.metadata.role === "root");
    const inheritedFsd = inherited.specs.find((node) => node.type === "fsd" && node.metadata.role === "root");
    const inheritedTdd = inherited.specs.find((node) => node.type === "tdd" && node.metadata.role === "root");
    if (!inheritedPrd || !inheritedFsd || !inheritedTdd) throw new Error("Expected the inherited design roots");
    reject(preparation(inheritedTdd.chunk_id, "--version", next.based_on), "PHASE_NOT_OPEN");

    const inlineReview = invoke<InterfaceReviewContext>("fsd", "confirm", "--review-context");
    const modelReview = invoke<ModelInterfaceReviewContext>(...documentedModelArgs("$review"));
    const { sources: inlineSources, ...reviewFacts } = inlineReview;
    const { sources: modelSources, model_input: reviewModel, ...modelReviewFacts } = modelReview;
    expect(inlineSources.length).toBeGreaterThan(0);
    expect(modelReviewFacts).toEqual(reviewFacts);
    expect(modelReviewFacts).toMatchObject({ version: next.version, request_fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u) });
    expect(modelReviewFacts).not.toHaveProperty("confirmed_batches");
    expect(modelSources.map(({ content_ref, ...entry }) => {
      const content = readModelSource(reviewModel, content_ref);
      expect(reviewModel.sources[content_ref]?.id).toBe(entry.source_id);
      expect(createHash("sha256").update(content, "utf8").digest("hex")).toBe(entry.hash);
      return { ...entry, content };
    })).toEqual(inlineSources);
    expect(invoke("version", "status", next.version)).toMatchObject({ phase: "empty" });

    const scope = ["prd", "create", inheritedPrd.chunk_id];
    const current = documentedPrd(inheritedPrd.chunk_id);
    expect(current.version).toBe(next.version);
    expect(current.evolution.original_request).toBe(prdAnalyze.userRequest);
    const original = current.evolution.sources.find((item) =>
      item.id === inheritedPrd.chunk_id && item.projection === "document" && item.view === "current");
    const selected = current.evolution.required_decisions.find(({ id }) => id === inheritedPrd.chunk_id);
    if (!original || !selected) throw new Error("Missing the complete PRD source and its original block ID");
    const removal = emptyGraph();
    removal.nodes.remove.push(selected.id);
    reject([...scope, "--evolution-file", jsonFile("remove.json", { protocol, kind: "apply", userRequest: prdAnalyze.userRequest,
      decisions: [], graph: removal }), "--context-token", current.context_token]);
    const unchanged = documentedPrd(inheritedPrd.chunk_id);
    expect(unchanged.evolution).toEqual(current.evolution);
    const model = invoke<ModelDiscussion>(...documentedModelArgs("$discussion", {
      $PrdRoot: inheritedPrd.chunk_id,
      $analysis: jsonFile("prd-model-analyze.json", { ...prdAnalyze, contentMode: "model" }),
    }));
    expect(model).toMatchObject({ mode: "discussion-context-model", version: next.version, id: inheritedPrd.chunk_id,
      context_token: expect.stringMatching(/\S/u), evolution: { original_request: prdAnalyze.userRequest } });
    expect(model.model_input.text).toContain(prdAnalyze.userRequest);
    const modelPrd = model.evolution.sources.find(({ id, view, projection }) =>
      id === inheritedPrd.chunk_id && view === "current" && projection === "document");
    if (modelPrd === undefined) throw new Error("Model discussion did not identify the current PRD source");
    const originalBytes = Buffer.from(original.content, "utf8");
    expect(model.model_input.sources[modelPrd.content_ref]?.id).toBe(original.id);
    expect(Buffer.from(readModelSource(model.model_input, modelPrd.content_ref), "utf8")).toEqual(originalBytes);
    const revisedText = original.content.trimEnd() + "\n\n" + prdAnalyze.userRequest + "\n";
    expect(apply(scope, model.context_token, [{ id: selected.id, action: "modify",
      reason: prdAnalyze.userRequest, content: revisedText }], emptyGraph(), prdAnalyze.userRequest).chunks).toEqual([selected.id]);
    const revised = documentedPrd(inheritedPrd.chunk_id);
    expect(apply(scope, revised.context_token, [], emptyGraph(), prdAnalyze.userRequest).chunks).toEqual([]);
    const confirmedPrd = invoke<LayerConfirmResult>("prd", "confirm");
    const downstream = discussion(["fsd", "create", inheritedFsd.chunk_id, "--file", inheritedFsd.file]);
    const actualChange = downstream.evolution.upstream_changes?.find((item) =>
      item.source_id === selected.id && confirmedPrd.confirmed_batches?.includes(item.batch_id));
    expect(actualChange?.before).toContain(original.content.trimEnd());
    expect(actualChange?.after).toContain(prdAnalyze.userRequest);
    expect(observedProgress).toBe(true);
  } finally {
    if (path.dirname(temp) !== path.resolve(os.tmpdir()) || !path.basename(temp).startsWith("ait-cli-reference-")) {
      throw new Error("Unexpected CLI fixture path " + temp);
    }
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

describe("unit_cli_docs", () => {
  it("documents the CLI carriers and exact confirmed source fields where consumers use them", () => {
    const file = CLI_DOC;
    checkDocumentedRoutes(file);
    checkDocumentedLayerConfirmations(file);
    checkDocumentedGeneration(file);
    checkDocumentedSameFileTdd(file);
    checkDocumentedWrapperCheck(file);
    for (const command of ["prd create", "fsd create", "fsd decompose", "tdd create"]) {
      checkDocumentedContextTokenFile(file, command);
      const mode = documentedMethodRow(file, command, "analyze JSON 的 contentMode");
      expect(mode).toMatch(/默认.*inline.*references.*model.*model_input/u);
      expect(mode).toMatch(/apply[^。]*USAGE_ERROR/u);
      expect(documentedMethodRow(file, command, "references 成功结果")).toMatch(/texts.*background_refs.*content_ref/u);
      expect(documentedMethodRow(file, command, "model 成功结果"))
        .toMatch(/discussion-context-model.*context_token.*model_input\.text.*content_ref.*model_input\.sources/u);
    }
    expect(documentedMethodRow(file, "version status", "pending[].targets")).toMatch(/ready.*blocked.*blocked_by.*source_id.*confirmation_id.*batch_id/u);
    const capabilities = documentedMethodRow(file, "version status", "--capabilities 的能力位");
    expect(capabilities).toMatch(/chunk_readiness\?:1.*context_references\?:1.*model_input\?:1.*direct_test_artifacts\?:1/u);
    expect(capabilities).toMatch(/graph_test_execution\?:1[^。]*共享项目运行器[^。]*ait-specgraph\/2/u);
    expect(documentedMethodRow(file, "specgraph export", "--version <v>")).toMatch(/正式基线.*完整有效图.*继承/u);
    expect(documentedMethodRow(file, "codegen prepare", "--content-mode <inline|references|model>"))
      .toMatch(/默认.*inline.*references.*model_input.*model.*缺值.*空值.*未知值.*重复.*USAGE_ERROR/u);
    expect(documentedMethodRow(file, "codegen prepare", "文件载体"))
      .toMatch(/content_refs.*UTF-8.*model.*bundle_path.*model-input.*text.*sources.*bytes.*sha256/u);
    expect(documentedMethodRow(file, "fsd confirm", "--content-mode model"))
      .toMatch(/仅与.*--review-context.*省略.*原内联.*缺值.*空值.*重复.*inline.*references.*实际确认.*提交审阅.*USAGE_ERROR/u);
    const examples = modelExamples(file);
    expect(examples.some((example) => /kind='analyze'; contentMode='model'; userRequest=\$UserRequest/u.test(example))).toBe(true);
    expect(examples.some((example) => example.includes("Read-AitModelSource $review.model_input $source.content_ref"))).toBe(true);
    expect(examples.some((example) => example.includes("[IO.File]::ReadAllBytes($delivery.bundle_path)") &&
      example.includes("Read-AitModelSource $model 0") && example.includes("Write-AitModelText $model"))).toBe(true);
    const template = fences(document(file)).find(({ language, text }) => language === "powershell" &&
      text.includes("function Read-AitGenerationBundle"));
    expect(template?.text).toContain("[System.Text.Json.JsonDocument]::Parse");
    expect(template?.text).toContain("$text.GetString()");
    expect(template?.text).toContain("$sourceMeta.textSha256");
    expect(template?.text).toContain("$Owner.metadata.containingChunk");
    expect(template?.text).toMatch(/Current TEST execution[\s\S]*Current \$kind artifact[\s\S]*Current TEST runner selection[\s\S]*if \(\$i -ne \$parts\.Count\)/u);
    expect(documentedMethodRow(file, "codegen prepare", "<ownerChunkId>")).toMatch(/specgraph export.*普通 TDD 根.*FSD 模块 TEST.*TDD 单测 TEST/u);
    expect(documentedMethodRow(file, "codegen prepare", "/2 直接 TEST")).toMatch(/owner_chunk_id.*owner_file.*owner_kind.*fsd-test.*tdd-test.*省略.*tdd_root/u);
    expect(documentedMethodRow(file, "codegen prepare", "原图 TDD")).toMatch(/tdd_root.*原版实际文件属主.*省略.*owner_\*/u);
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
    expect(schedule).toMatch(/准备命令与实际运行项共同计入并发[^。]*最多占用执行机器的物理 CPU 核心总数/u);
    expect(schedule).toMatch(/等待前置的会话不占运行名额/u);
    expect(schedule).toMatch(/自动前置[^。]*after[^。]*实际通过[^。]*结果已可靠保存[^。]*后继才可启动/u);
    expect(schedule).toMatch(/前置失败、超时或所需准备未通过[^。]*受阻项[^。]*not_run[^。]*原因[^。]*独立分支继续/u);
    expect(documentedMethodRow(file, "version confirm", "逐项结果")).toMatch(/run_id[^。]*layered\.evidence[^。]*计划顺序/u);
  });
  it("documents top-level FSD correction and the root TEST public contract", () => {
    const correction = documentedMethodRow(CLI_DOC, "fsd create", "顶层既有职责纠错");
    expect(correction).toMatch(/PRD 空差异确认有效[^。]*没有其他上游变更或待处置依据/u);
    expect(correction).toMatch(/唯一 derives[^。]*required_decisions[^。]*同文件[^。]*modify/u);
    expect(correction).toMatch(/陈旧令牌[^。]*CONTEXT_TOKEN_STALE[^。]*SPEC_INVALID/u);
    const registration = documentedMethodRow(CLI_DOC, "fsd create", "项目公开接口");
    expect(registration).toMatch(/graph\.interfaces\.set[^。]*可选 project_public: true/u);
    expect(registration).toMatch(/唯一顶层 FSD 的普通具体功能 chunk[^。]*符号/u);
    expect(registration).toMatch(/evolution\.interfaces[^。]*evolution\.before_interfaces[^。]*实际登记/u);
    expect(registration).toMatch(/false[^。]*null[^。]*字符串[^。]*USAGE_ERROR/u);
    expect(documentedMethodRow(CLI_DOC, "specgraph export", "specs[].metadata.interface_exports"))
      .toMatch(/projectPublic\?:true[^。]*。[^。]*只在[^。]*真实登记/u);

    const correctionExample = fences(documentedMethodSection(CLI_DOC, "fsd create")).find(({ language, text }) =>
      language === "powershell" && text.includes("$prdConfirmed.confirmed_batches"));
    expect(correctionExample?.text).toMatch(/decisions=@\(\); graph=\(New-EmptyGraphChanges\)[\s\S]*\$prdConfirmed\.confirmed_batches\.Count -ne 0/u);
    expect(correctionExample?.text).toMatch(/\$discussion\.evolution\.required_decisions\.id[\s\S]*id=\$id; action='modify'[\s\S]*'--context-token', \$discussion\.context_token/u);
    expect(correctionExample?.text).toMatch(/\$delta\.interfaces\.set = @\([\s\S]*symbol=\$publicName; definition_chunk=\$public\[0\]\.definition_chunk\s+implementation_chunk=\$public\[0\]\.implementation_chunk; project_public=\$true\}/u);
    expect(correctionExample?.text).toMatch(/symbol=\$moduleName; definition_chunk=\$module\[0\]\.definition_chunk\s+implementation_chunk=\$module\[0\]\.implementation_chunk\}/u);
    expect(correctionExample?.text).toContain("$_.PSObject.Properties['projectPublic']");

    const rootTest = documentedMethodRow(CLI_DOC, "codegen prepare", "根模块 TEST");
    expect(rootTest).toMatch(/实际顶层 FSD 的 TEST ID[^。]*。根接口区段可以为空/u);
    expect(rootTest).toMatch(/project_public: true[^。]*实际提供方[^。]*完整声明、参数、返回、错误及签名所需的公开类型/u);
    const prepare = documentedMethodSection(CLI_DOC, "codegen prepare");
    const rootExample = fences(prepare).find(({ language, text }) => language === "powershell" && text.includes("$rootTests ="));
    expect(rootExample?.text).toContain("$Version = $tddConfirmed.version");
    expect(rootExample?.text).toContain("$_.metadata.artifact_binding.owner -ceq $_.chunk_id");
    expect(rootExample?.text).toMatch(/'codegen', 'prepare', \$rootTest\.chunk_id, '--version', \$Version/u);
    expect(rootExample?.text).toContain("$delivery.target_file -cne $rootTest.metadata.artifact_binding.target");
    expect(rootExample?.text).toContain("'codegen', 'receipt', '--generation-token', $delivery.generation_token");
    expect(prepare).toMatch(/readOrderRow[^\n]*供模块协作[^\n]*不因位于同一职责就进入根验收输入/u);
  });
  it("describes actual CLI-only JSON carriers, review, delete, effect and summary boundaries", () => {
    const text = document(CLI_DOC);
    for (const term of ["--evolution-file", "--migration-file", "--review-file", "--review-context", "--plan-file", "--rollback-file", "--include-review-context", "--artifact-action delete", "expected-fingerprint", "stdout", "stderr", "baseline-summary"]) expect(text).toContain(term);
    const set = "acceptance set";
    expect(documentedMethodRow(CLI_DOC, set, "--runner-file <path>"))
      .toMatch(/UTF-8 JSON[^。]*ProjectTestRunner[^。]*。[^。]*<command>[^。]*--plan-file[^。]*互斥[^。]*重复[^。]*USAGE_ERROR/u);
    const configure = documentedMethodRow(CLI_DOC, set, "副作用/错误/重试");
    expect(configure).toMatch(/唯一活动[^。]*共享运行定义[^。]*acceptance_runner/u);
    expect(configure).toMatch(/后续版本[^。]*不会写逐版显式计划或启动测试/u);
    expect(configure).toMatch(/单个必需运行项继续按 file 或 group[^。]*list/u);
    expect(configure).toMatch(/同一 TEST 声明多个必需运行项[^。]*session[^。]*分组选择[^。]*list/u);
    expect(documentedMethodRow(CLI_DOC, set, "runner.session"))
      .toMatch(/\{file\} 作为独立参数[^。]*不能包含 \{group\}、\{groupPattern\} 或 \{runId\}/u);
    expect(documentedMethodRow(CLI_DOC, set, "计划拒绝"))
      .toMatch(/缺少 session[^。]*缺少 list[^。]*layered[^。]*实际运行项[^。]*ACCEPTANCE_RUN_NOT_CONFIGURED/u);
    expect(documentedMethodRow(CLI_DOC, "acceptance run", "副作用/错误/重试"))
      .toMatch(/清单缺项报 ACCEPTANCE_PLAN_REQUIRED[^。]*details\.issues[^。]*对应运行项或配置/u);
    expect(documentedMethodRow(CLI_DOC, "acceptance show", "副作用/错误/重试"))
      .toMatch(/当前有效图[^。]*。[^。]*。[^。]*不会启动 TEST、枚举测试组、执行准备或写入计划/u);
    expect(documentedMethodRow(CLI_DOC, "version confirm", "副作用/错误/重试"))
      .toMatch(/有效图和共享配置[^。]*旧显式模式[^。]*。.*ACCEPTANCE_PLAN_REQUIRED.*details\.issues.*ACCEPTANCE_FAILED/u);
    const runner = documentedRunner(text);
    expect(runner).toEqual({
      protocol: "ait-test-runner/1",
      file: ["node", "node_modules/vitest/vitest.mjs", "run", "{file}"],
      group: ["node", "node_modules/vitest/vitest.mjs", "run", "{file}", "-t", "{groupPattern}"],
      list: ["node", "node_modules/vitest/vitest.mjs", "list", "{file}", "--json"],
      prepare: { fixtures: ["node", "scripts/prepare test fixtures.mjs", fixtureArgument] },
      timeoutMs: 120_000,
    } satisfies ProjectRunner);
    const runnerSection = text.split("\n### 配置项目运行器并绑定 TEST\n")[1]?.split("\n### ")[0];
    if (runnerSection === undefined) throw new Error("Missing the project runner examples");
    expect(runnerSection).toMatch(/已有单项配置可以省略 .session/u);
    expect(runnerSection).toMatch(/实际执行用例数大于零[^。]*status:"passed"[^。]*exitCode:0[^。]*signal:null[^。]*reason:null/u);
    expect(runnerSection).toMatch(/会话进程的退出码也不能代替逐项结果/u);
    expect(runnerSection).toMatch(/\{type:"cancel",id\}[^。]*只中止该项/u);
    const runnerExamples = fences(runnerSection);
    const sessionConfig = runnerExamples.find(({ language, text }) => language === "json" && /^\s*"session"\s*:/mu.test(text));
    if (sessionConfig === undefined) throw new Error("Missing the runnable session configuration");
    const sessionArgs = ["node", "node_modules/vite-node/vite-node.mjs", "--script", "vitest.config.ts", "--ait-session", "{file}"];
    expect(JSON.parse(sessionConfig.text)).toEqual({ session: sessionArgs });
    const sessionExample = runnerExamples.find(({ language, text }) => language === "powershell" && text.includes("--ait-session"));
    if (sessionExample === undefined) throw new Error("Missing the public session protocol example");
    const [hereString, ...sessionLines] = sessionExample.text.split("\n");
    const testFile = "tests/baseline-summary.unit.test.ts";
    expect(hereString).toBe("@'");
    expect(sessionLines.pop()).toBe("'@ | " + sessionArgs.map((arg) => arg === "{file}" ? testFile : arg).join(" "));
    expect(sessionLines.map((line) => JSON.parse(line))).toEqual(["baseline_summary", "baseline_stats"].map((group) => ({
      type: "run", id: group, testChunkId: "[TDD]-baseline_summary:TEST", file: testFile, select: { group }, timeoutMs: 120_000,
    })));
    expect(text).toMatch(/Windows PowerShell[^\n]*acceptance set --runner-file[^\n]*test-runner\.json/u);
    expect(text).toMatch(/Linux \/ macOS[^\n]*acceptance set --runner-file[^\n]*test-runner\.json/u);
    expect(documentedMethodRow(CLI_DOC, set, "plan.version")).toMatch(/"current".*唯一活动版本.*vMAJOR\.MINOR/u);
    expect(documentedMethodRow(CLI_DOC, set, "runs[].command")).toMatch(/argv.*互斥/u);
    expect(documentedMethodRow(CLI_DOC, set, "runs[].argv")).toMatch(/非空字符串数组.*工具名.*原样.*项目根/u);
    expect(documentedMethodRow(CLI_DOC, set, "成功data")).toMatch(/data\.layered\.plan\.version.*实际活动版本号/u);
    const [portablePlan, ...otherPlans] = fences(documentedMethodSection(CLI_DOC, set)).filter(({ language }) => language === "json");
    expect(otherPlans).toEqual([]);
    expect(portablePlan).toBeDefined();
    const plan: unknown = JSON.parse(portablePlan!.text);
    expect(plan).toEqual({ protocol: "spec-evolution/1", version: "current", runs: [{
      id: "module_orders", testChunkId: "[FSD]-orders:TEST",
      argv: ["node", "tests/订单 验收.mjs", "示例 数据/输入 & 输出.json"],
    }] });

    const documentedTypes = ts.createSourceFile(CLI_DOC, referenceTypes(CLI_DOC), ts.ScriptTarget.Latest, true);
    const publicTypes = ast("src/api/types.ts");
    const profile = publicTypes.statements.find((node): node is ts.TypeAliasDeclaration =>
      ts.isTypeAliasDeclaration(node) && node.name.text === "Profile");
    if (profile === undefined) throw new Error("Missing the public acceptance protocol");
    for (const name of ["AcceptanceRun", "AcceptancePlan", "TestRunExecution"]) {
      const documented = documentedTypes.statements.find((node): node is ts.TypeAliasDeclaration =>
        ts.isTypeAliasDeclaration(node) && node.name.text === name);
      const actual = publicTypes.statements.find((node): node is ts.InterfaceDeclaration =>
        ts.isInterfaceDeclaration(node) && node.name.text === name);
      if (documented === undefined || !ts.isTypeLiteralNode(documented.type) || actual === undefined) {
        throw new Error("Missing the CLI or public declaration for " + name);
      }
      const fields = (members: ts.NodeArray<ts.TypeElement>) => members.filter(ts.isPropertySignature).map((member) => ({
        name: propertyName(member.name), optional: member.questionToken !== undefined,
        type: member.type?.getText().replace(/^Profile$/u, () => profile.type.getText()).replaceAll("'", '"')
          .replace(/\s+/gu, "").replace(/;(?=\})/gu, ""),
      }));
      expect(fields(documented.type.members), name).toEqual(fields(actual.members));
    }

    const scripts = fences(text).filter((fence) => fence.language === "powershell" && fence.text.includes("function Apply-Spec")); expect(scripts).toHaveLength(1);
    expect(scripts[0]!.text).not.toMatch(/import.*ait-core|createCoreApi|\.meta[/\\].*Set-Content/);
    const workflow = scripts[0]!.text;
    expect(workflow).toContain("$context.context_token");
    const steps = [
      "$opened=Invoke-Ait @('version','create',$Version)",
      "if ($RunnerFile) { $null=Invoke-Ait @('acceptance','set','--runner-file',$RunnerFile) }",
      "$openingGraph=Invoke-Ait @('specgraph','export','--version',$opened.version",
      "$tddConfirmed=Invoke-Ait @('tdd','confirm')",
      "$generationGraph=Invoke-Ait @('specgraph','export','--version',$Version)",
      "$_.metadata.artifact_binding.owner -ceq $_.chunk_id",
      "$prepareArgs=@('codegen','prepare',$task.id",
      "$bundle = Read-AitGenerationBundle $delivery $testedFile",
      "$receiptArgs=@('codegen','receipt','--generation-token',$delivery.generation_token)",
      "$null=Invoke-Ait $receiptArgs",
      "$verified=Invoke-Ait @('codegen','verify','--version',$Version)",
      "$requirements=Invoke-Ait @('acceptance','show')",
      "$confirmed=Confirm-Current $Version",
      "$merged=Invoke-Ait @('version','merge',$Version)",
    ];
    let previous = -1;
    for (const step of steps) {
      const current = workflow.indexOf(step, previous + 1);
      expect(current, step).toBeGreaterThan(previous);
      previous = current;
    }
    expect(workflow).toContain("if ($RunnerFile -and $AcceptanceCommand)");
    const configurationBranch = workflow.split("$opened=Invoke-Ait")[1]?.split("$openingGraph=Invoke-Ait")[0];
    expect(configurationBranch).toMatch(/if \(-not \$AcceptanceCommand\)[\s\S]*graph_test_execution[\s\S]*ait-specgraph\/2/u);
    const middle = workflow.split("$requirements=Invoke-Ait @('acceptance','show')")[1]?.split("$confirmed=Confirm-Current $Version")[0];
    const oldBranch = /if \(\$AcceptanceCommand\) \{([\s\S]*?)\n\} elseif/u.exec(middle ?? "");
    expect(oldBranch?.[1]).toMatch(/'acceptance','set',\$AcceptanceCommand,'--plan-file'[^\n]*\n[^\n]*'acceptance','run'/u);
    const graphBranch = middle?.slice((oldBranch?.index ?? 0) + (oldBranch?.[0].length ?? 0));
    expect(graphBranch).toMatch(/\$requirements\.layered\.plan[\s\S]*required_runs[\s\S]*uncovered_runs/u);
    expect(graphBranch).not.toMatch(/'acceptance','(?:set|run)'/u);
    expect(workflow).toMatch(/function Confirm-Current[^\n]*\n[^\n]*'version','confirm',\$Version/u);
    expect(documentedMethodRow(CLI_DOC, "version revert", "按实际属主回退")).toMatch(/ownerChunkIds.*普通 TDD 根.*FSD TEST.*TDD TEST/u);
    expect(documentedMethodRow(CLI_DOC, "version revert", "按 TDD 根回退")).toMatch(/tddRootIds.*旧图.*ownerChunkIds.*互斥/u);
    expect(documentedMethodRow(CLI_DOC, "version revert", "--expected-fingerprint <sha>")).toMatch(/可省略.*真实预览.*SHA-256.*STALE_INPUT/u);
    expect(documentedMethodRow(CLI_DOC, "version revert", "副作用/错误/重试")).toMatch(/执行需.*--confirm.*目标自身.*缺标签\/代码绑定.*远端不变/u);
    expect(documentedMethodRow(CLI_DOC, "version backfill-tags", "副作用/错误/重试")).toMatch(/可验证历史锚点.*不造缺失commit.*不任意扫描v\*/u);
    expect(documentedMethodRow(CLI_DOC, "version merge", "副作用/错误/重试")).toMatch(/有效.*docs_ref.*短标签.*CONFIRMATION_REQUIRED.*CONFIRMATION_STALE/u);
    const push = documentedMethodSection(CLI_DOC, "push");
    expect(push).toMatch(/version confirm[^。]*代码提交[^。]*绑定。[^。]*version merge[^。]*文档仓[^。]*短标签/u);
    expect(push).toMatch(/先将宿主仓当前代码分支推送到已配置的上游/u);
    expect(push).toMatch(
      /宿主分支推送成功或远端已同步[^。]*文档仓才[^。]*当前分支[^。]*同一次推送[^。]*全部已登记的版本短标签/u,
    );
    expect(push).toMatch(/文档仓以一次原子推送完成整批更新/u);
    expect(push).toMatch(/正常双仓发布各执行一次推送/u);
    expect(push).toMatch(/宿主分支推送失败或结果未知[^。]*文档仓不执行/u);
    expect(push).toMatch(/沿用[^。]*确认及合入结果[^。]*不重新检查[^。]*代码提交可达性/u);
    expect(push).toMatch(/任一引用被明确拒绝[^。]*原子推送整批不更新/u);
    expect(push).toMatch(/远端不支持原子推送[^。]*failed[^。]*GIT_FAILED[^。]*不会降级为非原子推送/u);
    expect(push).toMatch(/未登记的标签排除在批次外/u);
    expect(documentedMethodRow(CLI_DOC, "push", "--dry-run")).toMatch(/仅根据本地引用[^。]*不联系远端[^。]*不推送/u);
    const prerequisite = documentedMethodRow(CLI_DOC, "push", "publication.codePrerequisite");
    expect(prerequisite).toMatch(/requiredCommits\s*(?:固定为|始终为)\s*\[\]/u);
    expect(prerequisite).toMatch(/推送成功或远端已同步[^。]*observedCommit[^。]*远端宿主分支的提交/u);
    const pushEffects = documentedMethodRow(CLI_DOC, "push", "副作用/错误/重试");
    expect(pushEffects).toMatch(
      /publication\.repositories\[\]\.refs[^。]*分支和标签已推送、已同步、明确拒绝、结果未知（unknown）或未执行（not-run）/u,
    );
    expect(pushEffects).toMatch(/跨仓部分成功[^。]*publication\.complete[^。]*false/u);
    expect(pushEffects).toMatch(/原来就已同步的引用仍为 nothing[^。]*partial/u);
    expect(pushEffects).toMatch(/同批待更新的引用不会标为已推送/u);
    expect(pushEffects).toMatch(/连接中断且无法确认结果时保留 unknown/u);
    expect(pushEffects).toMatch(/保留已确认成功的引用[^。]*远端推送不回滚[^。]*已发布的宿主代码不撤回/u);
    expect(pushEffects).toMatch(/显式重试 ait push/u);
    expect(pushEffects).toMatch(/分支已经同步[^。]*补齐远端缺失的已登记标签/u);
    expect(pushEffects).toMatch(/不(?:强推|force)/u);

    const clone = documentedMethodSection(CLI_DOC,
      "ait clone <docs-url> [--host-url <url>] [--branch <host-branch>] [--docs-branch <docs-branch>] [--git-username <account>]");
    expect(clone).toMatch(/仓库地址接受[^。]*项目相对路径/u);
    expect(clone).toMatch(/两仓相对地址都从宿主项目根定位/u);
    expect(clone).toMatch(/允许空格和 Unicode/u);
    expect(clone).toMatch(/在所有平台，机器本地绝对路径、盘符地址、UNC 和 `file:\/\/` URL 一律拒绝/u);
    expect(clone).toMatch(/原样传递合法网络地址/u);
    expect(clone).toMatch(/Git[^。]*`url\.\*\.insteadOf`[^。]*选择实际传输端点[^。]*保留声明的来源身份和现有映射/u);
    const repositoriesShow = documentedMethodSection(CLI_DOC, "ait repos show");
    expect(repositoriesShow).toMatch(/旧机器地址[^。]*配置文件与字段（`host\.url` 或 `docs\.url`）/u);
    expect(repositoriesShow).toMatch(/用 `ait repos set` 一次提供两仓的有效地址/u);
    expect(repositoriesShow).toMatch(/在接手目录完整更正已取得的关联后，用原参数显式重试/u);
    const repositoriesSet = documentedMethodSection(CLI_DOC,
      "ait repos set --host-url <url> --docs-url <url> [--host-branch <branch>] [--docs-branch <branch>]");
    expect(repositoriesSet).toMatch(/完整验证后原子替换共享配置/u);
    expect(repositoriesSet).toMatch(/不修改两仓 Git remote/u);
    expect(repositoriesSet).toMatch(/地址和分支采用与 `clone` 相同的规则/u);
    expect(documentedMethodRow(CLI_DOC, "baseline-summary", "成功data")).toMatch(/默认直接YAML.*无JSON信封/u);
    expect(text).toMatch(/认证准备是 stderr 的明确例外[^\n]*stdout 仍只包含最终单行结果信封/u);
    expect(text).toMatch(/TRANSPORT_RESULT_UNKNOWN[^\n]*只有 ok\/code\/error[^\n]*无 details/u);
    ordinaryDocumentationDecisions(CLI_DOC);
    const modify = fences(text).find((fence) => fence.language === "powershell" && fence.text.includes("$prior[0].id"));
    expect(modify?.text).toMatch(/id=\$prior\[0\]\.id; action='modify'/u);
    expect(modify?.text).not.toContain("before_hash");
    const confirmation = documentedMethodSection(CLI_DOC, "version confirm").replaceAll("`", "");
    expect(confirmation).toMatch(/version confirm 与 acceptance run 各自计轮/u);
    expect(confirmation).toMatch(/首次最终确认[^。]*独立验收[^。]*从全量开始/u);
    expect(confirmation).toMatch(/已成功后主动再次确认[^。]*产品或测试代码发生变化[^。]*新版本首次确认[^。]*从全量开始/u);
    expect(confirmation).toMatch(/当前轮因失败或中断未结束[^。]*从同一项目根再次执行 ait version confirm <version>/u);
    expect(confirmation).toMatch(/产品与测试代码未变[^。]*沿用本轮已保存且仍有效的通过结果[^。]*只补失败、超时、未启动、未完成、未成功保存的项/u);
    expect(confirmation).toMatch(/沿用的通过项保留原 evidence_id、started_at 和 finished_at/u);
    expect(confirmation).toMatch(/最后一项结果已保存而正式确认尚未完成[^。]*再次执行同一命令[^。]*核实整轮依据并完成确认[^。]*acceptance\.ran=false[^。]*acceptance\.exitCode=null/u);
    expect(confirmation).toMatch(/整轮证据仍有效[^。]*passed[^。]*acceptance\.passed[^。]*acceptance\.layered\.complete[^。]*都为 true/u);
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
    const analyzeCommand = examples.find((fence) => fence.language === "powershell" &&
      /^ait prd create \$PrdRoot --evolution-file /u.test(fence.text));
    expect(analyzeCommand).toBeDefined();
    const tokenFilename = documentedContextTokenFileExample(text, workflow);
    exerciseDocumentedCli(analyze!.text, analyzeCommand!.text, runner, tokenFilename);
  }, 180_000);
});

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

function trackedDocumentationCarrierDeclaration(file: typeof CLI_DOC): void {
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
  const before = fs.readFileSync(path.join(ROOT, CLI_DOC));
  expect(Date.now() - trackedDocumentationStarted).toBeLessThan(20_000);
  try { work(); } finally {
    expect(fs.readFileSync(path.join(ROOT, CLI_DOC)), CLI_DOC + " stays read-only").toEqual(before);
    expect(Date.now() - trackedDocumentationStarted, "complete short documentation scope budget").toBeLessThanOrEqual(20_000);
  }
}

describe("unit_cli_docs | tracked-unowned", () => {
  it("tracked-unowned defines the same strict JSON carrier, defaults and source boundary without another route or flag", () => trackedDocumentationBudget(() => {
    const text = document(CLI_DOC), section = trackedDocumentationSection(text);
    trackedDocumentationRules(text); trackedDocumentationCarrierTable(text); trackedDocumentationCarrierDeclaration(CLI_DOC);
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
    const section = trackedDocumentationSection(document(CLI_DOC));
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
