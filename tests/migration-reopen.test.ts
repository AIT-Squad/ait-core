import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

import type * as Protocol from "../src/protocol/types.js";
import type { Specs } from "../src/doc-model/schemas.js";
import type { ProjectRoot } from "../src/foundation/root.js";
import { commitWriteSet } from "../src/foundation/io.js";
import { NewModelManager, applyLayerDecision, confirmLayer, reopenLayer, reviewLayer } from "../src/new-model/model-manager.js";
import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import * as Registry from "../src/evidence/registry.js";
import * as Acceptance from "../src/evidence/acceptance.js";
import * as Generation from "../src/orchestration/generation-receipts.js";
import { prepareDelivery } from "../src/orchestration/context-delivery.js";
import { prepareGeneration, completeGeneration } from "../src/versioning/generation.js";
import { VersionManager, openVersion, readMigrationPreflight, readVersionSnapshot, readLayerWorkingState, readLayerSource,
  confirmVersion, readFinalConfirmation } from "../src/versioning/version-manager.js";
import { versionMerge, mergeVersion } from "../src/versioning/merge-engine.js";
import { writeRepositories } from "../src/init/repository-config.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { executeOperation } from "../src/api/operations.js";
import type { VersionConfirmResult } from "../src/api/types.js";

// Successful lifecycle results come from the real interfaces. Compatibility
// cases use the registry to preserve genuine results in historical forms.
const VERSION = "v1.0", LEGACY = "v0.4";
const REQUEST = "迁移完整旧设计，保留已核对的制品，退役空模块，并验证TDD返工后的真实结果连续性。";
const PRD = "[PRD]-reopen", REQUIREMENT = PRD + ":workflow", PRD_FILE = "prd/" + PRD + ".md";
const FSD = "[FSD]-reopen", RESPONSIBILITY = FSD + ":engine", MODULE_TEST = FSD + ":TEST", FSD_FILE = "fsd/" + FSD + ".md";
const OWNED = { root: "[TDD]-reopen_owned", file: "tdd/[TDD]-reopen_owned.md", target: "src/owned.cjs", run: "unit_reopen_owned" };
const UNOWNED = { root: "[TDD]-reopen_unowned", file: "tdd/[TDD]-reopen_unowned.md", target: "src/unowned.cjs", run: "unit_reopen_unowned" };
const TEST = { root: "[TDD]-reopen_test", file: "tdd/[TDD]-reopen_test.md", target: "tests/reopen.cjs", run: "quality_reopen_test" };
const SIBLING = { root: "[TDD]-reopen_sibling_test", file: "tdd/[TDD]-reopen_sibling_test.md", target: "tests/reopen_sibling.cjs",
  run: "quality_reopen_sibling", moduleRun: "module_reopen_sibling" };
const SIBLING_PRIVATE = "旁支测试私有正文：独立运行完整模块判据，不是原TEST的被测来源。";
const RETIRED = { root: "[TDD]-retired", file: "tdd/[TDD]-retired.md", target: "src/retired.cjs" };
const roots: string[] = [];
const ref = { kind: "version" as const, id: VERSION };

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error + " " + JSON.stringify(result.details?.issues ?? []));
  return result.data;
}
function sha(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function temporary(): string { const root = fs.mkdtempSync(path.join(os.tmpdir(), "ait-migration-reopen-")); roots.push(root); return root; }
function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error !== undefined || result.status !== 0) throw new Error("fixture git: " + String(result.error ?? result.stderr));
}
function initRepository(cwd: string): void {
  git(cwd, ["init"]); git(cwd, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(cwd, ["config", "user.name", "ait-reopen-test"]); git(cwd, ["config", "user.email", "ait-reopen@localhost"]);
}
function commit(cwd: string, message: string): void { git(cwd, ["add", "-A"]); git(cwd, ["commit", "-m", message]); }
async function isolated<T>(work: () => Promise<T>): Promise<T> {
  const home = temporary(), mutableOs = createRequire(import.meta.url)("node:os") as typeof os;
  const previousHome = mutableOs.homedir;
  const updates = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
    GIT_AUTHOR_NAME: "ait-reopen-test", GIT_AUTHOR_EMAIL: "ait-reopen@localhost",
    GIT_COMMITTER_NAME: "ait-reopen-test", GIT_COMMITTER_EMAIL: "ait-reopen@localhost" };
  const clear = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR", "GIT_NAMESPACE", "AIT_CORPUS_DIRS"];
  const previous = new Map([...Object.keys(updates), ...clear].map(key => [key, process.env[key]]));
  mutableOs.homedir = () => home; syncBuiltinESMExports();
  Object.assign(process.env, updates); for (const key of clear) delete process.env[key];
  try { return await work(); }
  finally {
    mutableOs.homedir = previousHome; syncBuiltinESMExports();
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}
function bytesUnder(root: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const walk = (directory: string): void => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute); else files.set(path.relative(root, absolute), fs.readFileSync(absolute));
    }
  };
  walk(root); return files;
}
function originalArtifactFiles(project: Protocol.ProjectContext): Map<string, Buffer> {
  const directory = path.join(project.metaRoot, "generation", VERSION);
  const files = new Map<string, Buffer>(["originals.json", "migration-sources.json"]
    .map(file => [file, fs.readFileSync(path.join(directory, file))]));
  for (const [file, bytes] of bytesUnder(path.join(directory, "originals"))) files.set(path.join("originals", file), bytes);
  return files;
}
function emptyGraph(): Specs.GraphDelta {
  return { nodes: { set: [], remove: [] }, add: [], remove: [], artifactBindings: { set: [], removeOwners: [] },
    testCoverage: { set: [], removeTests: [] }, interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } };
}
function node(id: string, file: string, layer: Protocol.Layer, containingChunk: string | null, role: Specs.NodeFact["role"]): Specs.NodeFact {
  return { id, file, layer, containingChunk, role };
}
function add(id: string, file: string, content: string, after: string | null): Specs.Decision {
  return { id, action: "add", content, placement: { file, after }, reason: "完整讨论后建立真实目标与判据。" };
}
const implementation = (revision = 1): string => `"use strict";\nexports.value = 1;\nexports.revision = ${revision};\nexports.generateValue = async input => {
  if (typeof input !== 'string') throw Object.assign(new Error('string required'), {code:'USAGE_ERROR'});
  if (input === 'state-boundary') throw Object.assign(new Error('closed'), {code:'PHASE_NOT_OPEN'});
  if (input === 'failure-recovery') throw Object.assign(new Error('read failed'), {code:'READ_FAILED'});
  return input === 'input' ? 'ok' : input;
};\n`;
const testProgram = String.raw`'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs');
const run = process.argv[2];
async function check(file) {
  const value = require('./../' + file);
  assert.equal(value.value, 1);
  assert.equal(await value.generateValue('input'), 'ok');
  assert.equal(await value.generateValue('ordinary'), 'ordinary');
  await assert.rejects(value.generateValue(42), {code:'USAGE_ERROR'});
  await assert.rejects(value.generateValue('state-boundary'), {code:'PHASE_NOT_OPEN'});
  await assert.rejects(value.generateValue('failure-recovery'), {code:'READ_FAILED'});
}
(async () => {
  fs.appendFileSync('.git/reopen-events.jsonl', JSON.stringify({run, pid:process.pid}) + '\n');
  if (fs.existsSync('.git/reopen-fail') && fs.readFileSync('.git/reopen-fail', 'utf8') === run)
    assert.fail('deliberate real TEST failure ' + run);
  if (run === 'quality_reopen_test') {
    const source = fs.readFileSync(__filename, 'utf8');
    for (const id of ['quality_reopen_test','unit_reopen_owned','unit_reopen_unowned','module_reopen']) assert.ok(source.includes(id));
    assert.equal(typeof check, 'function');
  } else if (run === 'unit_reopen_owned') await check('src/owned.cjs');
  else if (run === 'unit_reopen_unowned') await check('src/unowned.cjs');
  else {
    assert.equal(run, 'module_reopen'); await check('src/owned.cjs'); await check('src/unowned.cjs');
    assert.equal(fs.existsSync('src/retired.cjs'), false);
  }
  console.log('migration_tdd_reopen_continuity completed ' + run);
})().catch(error => {console.error(error); process.exitCode = 1;});
`;
const siblingTestProgram = String.raw`'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs');
const run = process.argv[2];
async function check(file) {
  const value = require('./../' + file);
  assert.equal(value.value, 1);
  assert.equal(await value.generateValue('input'), 'ok');
  assert.equal(await value.generateValue('ordinary'), 'ordinary');
  await assert.rejects(value.generateValue(42), {code:'USAGE_ERROR'});
  await assert.rejects(value.generateValue('state-boundary'), {code:'PHASE_NOT_OPEN'});
  await assert.rejects(value.generateValue('failure-recovery'), {code:'READ_FAILED'});
}
(async () => {
  fs.appendFileSync('.git/reopen-events.jsonl', JSON.stringify({run, pid:process.pid}) + '\n');
  if (run === 'quality_reopen_sibling') {
    const source = fs.readFileSync(__filename, 'utf8');
    assert.ok(source.includes('quality_reopen_sibling'));
    assert.ok(source.includes('module_reopen_sibling'));
    assert.equal(typeof check, 'function');
  } else {
    assert.equal(run, 'module_reopen_sibling');
    await check('src/owned.cjs'); await check('src/unowned.cjs');
    assert.equal(fs.existsSync('src/retired.cjs'), false);
  }
  console.log('migration_tdd_reopen_continuity completed ' + run);
})().catch(error => {console.error(error); process.exitCode = 1;});
`;
function prdChanges(): Specs.ChangeSet {
  const graph = emptyGraph(); graph.nodes.set.push(node(PRD, PRD_FILE, "prd", null, "root"), node(REQUIREMENT, PRD_FILE, "prd", PRD, "responsibility"));
  return { graph, decisions: [add(PRD, PRD_FILE, `<!-- @id:${PRD} -->\n## 重开连续性产品\n完整维护迁移与真实交付。\n`, null),
    add(REQUIREMENT, PRD_FILE, `<!-- @id:${REQUIREMENT} -->\n## 迁移结果连续性\n**用户故事:** 作为维护者，我希望未变成果持续有效，以便安全返工。\n#### 验收标准\n1. WHEN 迁移TDD返工 THEN 系统 SHALL 核验真实来源、制品及TEST。\n`, PRD)] };
}
function fsdChunk(id: string, api: string): string {
  const responsibility = id.endsWith(":TEST")
    ? "1. WHEN 模块验收执行 THEN 系统 SHALL 独立验证两个实现的正常返回和真实失败，并断言退役文件实际不存在。"
    : "负责真实文件生成及失败边界。";
  return `<!-- @id:${id} -->\n## ${id.endsWith(":TEST") ? "TEST 模块验收" : "迁移模块职责"}\n${responsibility}\n### 对外接口\nexport function ${api}(input: string): Promise<string>;\n`;
}
function fsdChanges(): Specs.ChangeSet {
  const graph = emptyGraph(); graph.nodes.set.push(node(FSD, FSD_FILE, "fsd", null, "root"),
    node(RESPONSIBILITY, FSD_FILE, "fsd", FSD, "responsibility"), node(MODULE_TEST, FSD_FILE, "fsd", FSD, "test"));
  graph.add.push({ src: PRD, dst: FSD, rel: "derives" }, { src: REQUIREMENT, dst: RESPONSIBILITY, rel: "derives" });
  return { graph, decisions: [add(FSD, FSD_FILE, fsdChunk(FSD, "generationRoot"), null),
    add(RESPONSIBILITY, FSD_FILE, fsdChunk(RESPONSIBILITY, "generateValue"), FSD), add(MODULE_TEST, FSD_FILE, fsdChunk(MODULE_TEST, "verifyGeneration"), RESPONSIBILITY)] };
}
type Artifact = typeof OWNED;
function tddChanges(artifact: Artifact, existingUnits: string[]): Specs.ChangeSet {
  const graph = emptyGraph(), test = artifact.root + ":TEST";
  graph.nodes.set.push(node(artifact.root, artifact.file, "tdd", null, "root"), node(test, artifact.file, "tdd", artifact.root, "test"));
  graph.add.push({ src: artifact.root === TEST.root ? MODULE_TEST : RESPONSIBILITY, dst: artifact.root, rel: "details" });
  graph.artifactBindings.set.push({ tdd: artifact.file, owner: artifact.root, target: artifact.target });
  const units = artifact.root === TEST.root ? existingUnits : [...existingUnits, test];
  graph.testCoverage.set.push({ test, kind: "unit", subjects: [artifact.root], testTdds: [TEST.file], childTests: [], unitTargets: [],
    requiredRuns: [{ id: artifact.run, testTdd: TEST.file, scenario: null }] },
  { test: MODULE_TEST, kind: "module", subjects: [RESPONSIBILITY], testTdds: [TEST.file], childTests: [], unitTargets: units,
    requiredRuns: [{ id: "module_reopen", testTdd: TEST.file, scenario: TEST.root + ":TEST" }] });
  const content = (id: string) => {
    const assertions = id.endsWith(":TEST")
      ? artifact.root === TEST.root
        ? "1. WHEN 质量、文件和模块判据分别执行 THEN 系统 SHALL 验证必需run身份及独立断言，真实失败返回非零码并保留日志。"
        : "1. WHEN generateValue接受合法字符串 THEN 系统 SHALL 验证正常返回且value=1。\n2. WHEN 输入非法或触发失败边界 THEN 系统 SHALL 断言USAGE_ERROR、PHASE_NOT_OPEN和READ_FAILED。"
      : artifact.root === TEST.root ? "独立执行质量、文件和模块判据，保留实际退出结果。"
        : "实现generateValue的正常返回、USAGE_ERROR、PHASE_NOT_OPEN和READ_FAILED，保持value=1。";
    return `<!-- @id:${id} -->\n## ${id.endsWith(":TEST") ? "TEST 文件验证" : "完整文件设计"}\n\`\`\`yaml\ntarget_file: ${artifact.target}\n\`\`\`\n${assertions}\n`;
  };
  return { graph, decisions: [add(artifact.root, artifact.file, content(artifact.root), null), add(test, artifact.file, content(test), artifact.root)] };
}
function siblingTddChanges(current: Specs.Snapshot): Specs.ChangeSet {
  const graph = emptyGraph(), test = SIBLING.root + ":TEST";
  const coverage = current.testCoverage.find(item => item.test === MODULE_TEST);
  if (coverage === undefined) throw new Error("Missing real module coverage before sibling TEST birth");
  graph.nodes.set.push(node(SIBLING.root, SIBLING.file, "tdd", null, "root"), node(test, SIBLING.file, "tdd", SIBLING.root, "test"));
  graph.add.push({ src: MODULE_TEST, dst: SIBLING.root, rel: "details" });
  graph.artifactBindings.set.push({ tdd: SIBLING.file, owner: SIBLING.root, target: SIBLING.target });
  graph.testCoverage.set.push({ test, kind: "unit", subjects: [SIBLING.root], testTdds: [SIBLING.file], childTests: [], unitTargets: [],
    requiredRuns: [{ id: SIBLING.run, testTdd: SIBLING.file, scenario: null }] },
    { ...structuredClone(coverage), testTdds: [...coverage.testTdds, SIBLING.file], requiredRuns: [...coverage.requiredRuns,
      { id: SIBLING.moduleRun, testTdd: SIBLING.file, scenario: test }] });
  const content = (id: string) => `<!-- @id:${id} -->\n## ${id.endsWith(":TEST") ? "TEST 旁支文件验证" : "完整旁支测试文件设计"}\n` +
    `\`\`\`yaml\ntarget_file: ${SIBLING.target}\n\`\`\`\n${SIBLING_PRIVATE}\n` +
    "1. WHEN 旁支质量run执行 THEN 系统 SHALL 核对独立运行身份和实际文件中的模块判据。\n" +
    "2. WHEN 旁支模块run执行 THEN 系统 SHALL 独立验证两个实现的正常返回、USAGE_ERROR、PHASE_NOT_OPEN、READ_FAILED及真实退役结果。\n";
  return { graph, decisions: [add(SIBLING.root, SIBLING.file, content(SIBLING.root), null),
    add(test, SIBLING.file, content(test), SIBLING.root)] };
}
function reviewSubmission(context: ReturnType<typeof buildInterfaceReviewContext> extends Protocol.Result<infer T> ? T : never): InterfaceReviewSubmission {
  return { protocol: "interface-review/1", mutationId: "review-" + randomUUID(), requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "migration-reopen-fixture-review" }, items: context.targets.map(target => {
      const source = context.sources.find(item => item.chunk_id === target.target_chunk);
      if (source === undefined) throw new Error("Missing actual interface review source");
      const line = source.content.split("\n").findIndex(item => item.includes("export function"));
      const api = /export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];
      if (line < 0 || api === undefined) throw new Error("Missing actual API declaration");
      const anchor = { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
      return { targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
        checks: target.criteria.map(criterion => ({ criterion, verdict: "supported" as const, rationale: "完整接口和真实调用判据覆盖本项。", anchors: [anchor] })),
        scenarios: target.required_scenario_kinds.map((kind, index) => ({ id: kind + "_" + index, kind, api,
          inputJson: JSON.stringify(kind === "invalid_input" ? 42 : "input"),
          expectedResultJson: JSON.stringify(kind === "success" || kind === "compatibility" ? "ok" :
            { settled: "rejected", error: { code: kind === "failure_recovery" ? "READ_FAILED" : kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR" } }),
          continuation: "成功后继续当前版本；失败按稳定错误码停止并读状态。", basis: [anchor] })) };
    }) };
}
async function snapshot(project: Protocol.ProjectContext, version = VERSION): Promise<Specs.MutationSnapshot> {
  return data(await readMutationSnapshot({ project, version: { kind: "version", id: version } }), "current snapshot");
}
async function apply(project: Protocol.ProjectContext, layer: Protocol.Layer, file: string, changes: Specs.ChangeSet,
  includeArtifactPaths?: string[], includeChunks?: string[]) {
  const scope: Parameters<typeof reviewLayer>[0]["scope"] = layer === "prd" ? { kind: "prd", file } :
    { kind: layer, file, parent: layer === "fsd" ? PRD : file === TEST.file || file === SIBLING.file ? MODULE_TEST : RESPONSIBILITY };
  const migrationChunks = changes.migration?.chunks.map(item => item.source_id);
  const selectedChunks = includeChunks === undefined && migrationChunks === undefined ? undefined :
    [...new Set([...(migrationChunks ?? []), ...(includeChunks ?? [])])].sort();
  const selection = { ...(selectedChunks === undefined ? {} : { includeChunks: selectedChunks }), ...(includeArtifactPaths === undefined ? {} : { includeArtifactPaths }) };
  const discussion = data(await reviewLayer({ project, layer, request: REQUEST, scope, ...selection }), layer + " discussion");
  for (const disposition of changes.migration?.chunks ?? []) {
    const migration = discussion.input.migration;
    const original = migration?.sourceChunks.find(chunk => chunk.id === disposition.source_id);
    const document = migration?.sourceDocuments.find(item => item.file === original?.file);
    if (original === undefined || document === undefined) throw new Error("Missing immutable source " + disposition.source_id);
    expect(document.chunks.find(range => range.id === original.id)?.sha256).toBe(disposition.before_hash);
    const supplied = discussion.input.items.find(item => item.view === "before" && item.continuation === undefined && (
      (item.projection === "full" && item.source.chunk === original.id && item.source.sha256 === disposition.before_hash) ||
      (item.projection === "document" && item.source.file === document.file && item.source.sha256 === document.sha256 &&
        item.coveredChunks.some(covered => covered.chunk === original.id && covered.sha256 === disposition.before_hash))
    ));
    if (supplied === undefined) throw new Error("Missing complete discussion source " + original.id);
    expect(supplied.source.version).toEqual(original.source.version);
    expect(supplied.content).toBe(supplied.projection === "document" ? document.content : original.content);
  }
  const input = { project, layer, request: REQUEST, changes, contextToken: discussion.contextToken, ...selection };
  data(await applyLayerDecision(input), layer + " decision"); return input;
}
function noSpecEdits(): Specs.ChangeSet {
  return { graph: emptyGraph(), decisions: [] };
}
function sourceDisposition(current: Specs.Snapshot, layer: Protocol.Layer, changes: Specs.ChangeSet): Specs.ChangeSet {
  const migration = current.migration;
  if (migration === undefined) throw new Error("Expected an explicit migration with immutable source documents");
  const chunks: NonNullable<Specs.ChangeSet["migration"]>["chunks"] = [];
  for (const source of migration.sourceChunks.filter(chunk => chunk.layer === layer)) {
    const document = migration.sourceDocuments.find(item => item.file === source.file);
    const range = document?.chunks.find(item => item.id === source.id);
    if (range?.sha256 !== source.source.sha256) throw new Error("Missing original source range " + source.id);
    const retired = layer === "tdd" && source.id === RETIRED.root;
    const target = layer === "prd" ? (source.containingChunk === null ? PRD : REQUIREMENT) :
      layer === "fsd" ? (source.containingChunk === null ? FSD : RESPONSIBILITY) : OWNED.root;
    chunks.push({ source_id: source.id, before_hash: range.sha256,
      action: retired ? "retire" : "replace", target_ids: retired ? [] : [target],
      reason: retired ? "完整核对旧设计后退役，保留原来源。" : "完整核对旧设计后由本层现行正文承接。" });
  }
  return { ...changes, migration: { protocol: "spec-migration/1", chunks, artifacts: [], auxiliary_files: [] } };
}
interface Fixture { root: ProjectRoot; project: Protocol.ProjectContext; originals: Map<string, Buffer>; legacyBytes: Map<string, Buffer> }
async function legacyFixture(withSibling = false): Promise<Fixture> {
  const base = temporary(), docs = path.join(base, "project-docs"), root: ProjectRoot = {
    cwd: base, root: docs, docs: path.join(docs, "docs"), meta: path.join(docs, ".meta") };
  for (const directory of [root.docs, path.join(root.docs, "prd"), path.join(root.docs, "fsd"), path.join(root.docs, "tdd"),
    path.join(root.meta, "versions"), path.join(base, "src"), path.join(base, "tests")]) fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(base, ".gitignore"), "project-docs/\n");
  fs.writeFileSync(path.join(docs, ".gitignore"), ".meta/snapshots/\n.ait/\nconfig.local.yaml\n.meta/acceptance/**/plan.local.json\n");
  initRepository(base); commit(base, "initial host"); initRepository(docs); commit(docs, "initial documentation");
  writeRepositories(base, { hostUrl: base, docsUrl: docs, hostBranch: "main", docsBranch: "main" }); commit(docs, "repository identities");
  const vm = new VersionManager(root), model = new NewModelManager(root); vm.versionCreate(LEGACY);
  const create = async (layer: Protocol.Layer, id: string, content: string, parent?: string): Promise<void> => {
    const context = await model.createDocument(layer, id, parent === undefined ? {} : { parent });
    if (context.mode !== "discussion-context") throw new Error("Expected real legacy discussion");
    const result = await model.createDocument(layer, id, { content, contextToken: context.context_token, ...(parent === undefined ? {} : { parent }) });
    expect(result.mode).toBe("written");
  };
  await create("prd", PRD, `<!-- @id:${PRD} -->\n## 旧产品\n维护原有文件。\n` +
    `<!-- @id:${PRD}:behavior -->\n## 原文件需求\n**用户故事:** 作为维护者，我希望保留原文件，以便继续演进。\n#### 验收标准\n1. WHEN 旧版合入 THEN 系统 SHALL 保留value导出。\n`);
  model.confirmLayer("prd");
  await create("fsd", "[FSD]-legacy", "<!-- @id:[FSD]-legacy -->\n## 旧模块\n管理原有与将退役的空模块。\n" +
    "<!-- @id:[FSD]-legacy:owned -->\n## 旧实现\n提供generateValue与value。\n" +
    "<!-- @id:[FSD]-legacy:empty -->\n## 空模块\n明确退出的无业务模块。\n", PRD);
  model.confirmLayer("fsd");
  for (const [id, target, parent] of [["[TDD]-owned", OWNED.target, "[FSD]-legacy:owned"], [RETIRED.root, RETIRED.target, "[FSD]-legacy:empty"]]) {
    await create("tdd", id!, `<!-- @id:${id} -->\n## 原文件设计\n\`\`\`yaml\ntarget_file: ${target}\n\`\`\`\n提供原文件，保留真实生成来源。\n`, parent);
  }
  model.confirmLayer("tdd");
  for (const [id, target, content] of [["[TDD]-owned", OWNED.target, implementation()], [RETIRED.root, RETIRED.target, "exports.obsolete = true;\r\n"]]) {
    const delivery = prepareDelivery(root, { tddRoot: id!, version: LEGACY, output: "file" }); roots.push(path.dirname(delivery.bundle_path));
    const bundle = fs.readFileSync(delivery.bundle_path); expect(sha(bundle)).toBe(delivery.sha256); expect(bundle.length).toBe(delivery.bytes);
    fs.writeFileSync(path.join(base, target!), content!);
    const receipt = Generation.registerGenerationReceipt(root, { generation_token: delivery.generation_token });
    expect(receipt.artifact_sha256).toBe(sha(content!));
  }
  await vm.versionConfirm(LEGACY); await versionMerge(root, LEGACY);
  // These two tracked files genuinely have no legacy TDD owner.
  fs.writeFileSync(path.join(base, UNOWNED.target), implementation()); fs.writeFileSync(path.join(base, TEST.target), testProgram);
  if (withSibling) fs.writeFileSync(path.join(base, SIBLING.target), siblingTestProgram);
  commit(base, "tracked original unowned implementation and TEST");
  const originals = new Map([OWNED.target, UNOWNED.target, TEST.target, RETIRED.target, ...(withSibling ? [SIBLING.target] : [])]
    .map(target => [target, fs.readFileSync(path.join(base, target))]));
  const project = { cwd: base, docsRoot: root.docs, metaRoot: root.meta };
  const legacyBytes = new Map([...bytesUnder(path.join(docs, "versions", LEGACY))].map(([file, bytes]) => [path.join(docs, "versions", LEGACY, file), bytes]));
  for (const file of [path.join(root.meta, "versions", LEGACY + ".yaml"), path.join(root.meta, "specgraph-" + LEGACY + ".yaml"), path.join(root.meta, "chunks-index-" + LEGACY + ".yaml")]) {
    if (fs.existsSync(file)) legacyBytes.set(file, fs.readFileSync(file));
  }
  return { root, project, originals, legacyBytes };
}
async function confirmFsd(project: Protocol.ProjectContext, version = VERSION): Promise<void> {
  const current = await snapshot(project, version), records = data(await readInterfaceReviewRecords({ project, version }), "interface records");
  const context = data(buildInterfaceReviewContext({ snapshot: current.semantic, existing: records.records }), "actual interface context");
  data(await confirmLayer({ project, layer: "fsd", review: reviewSubmission(context) }), "FSD confirm");
}
async function retainTdds(project: Protocol.ProjectContext, version = VERSION, withSibling = false): Promise<void> {
  for (const artifact of [OWNED, UNOWNED, TEST, ...(withSibling ? [SIBLING] : [])]) {
    const current = (await snapshot(project, version)).semantic;
    const unowned = current.migration?.artifacts.find(item => item.path === artifact.target && item.owner === null);
    let includeChunks: string[] | undefined;
    if (artifact.root === TEST.root || artifact.root === SIBLING.root) {
      const coveredFiles = new Set(current.testCoverage.filter(coverage => coverage.testTdds.includes(artifact.file))
        .flatMap(coverage => coverage.unitTargets.map(id => {
          const chunk = current.chunks.find(item => item.id === id && item.layer === "tdd");
          if (chunk === undefined) throw new Error("Missing real covered TDD " + id);
          return chunk.file;
        })));
      includeChunks = current.chunks.filter(chunk => coveredFiles.has(chunk.file)).map(chunk => chunk.id).sort();
    }
    await apply(project, "tdd", artifact.file, noSpecEdits(), unowned === undefined ? undefined : [artifact.target], includeChunks);
  }
}
async function migrationFixture(withSibling = false): Promise<Fixture> {
  const fixture = await legacyFixture(withSibling), { project } = fixture;
  const preflight = data(await readMigrationPreflight({ project }), "real legacy preflight");
  data(await openVersion({ project, version: VERSION, migration: { protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint } }), "migration open");
  const catalogPath = path.join(project.metaRoot, "generation", VERSION, "migration-sources.json"), catalogBytes = fs.readFileSync(catalogPath);
  // The same-ID current root is a real addition in the new view. Its original
  // body and the cross-ID requirement still need separate source dispositions.
  await apply(project, "prd", PRD_FILE, prdChanges());
  const prdBeforeDisposition = await snapshot(project);
  const originalPrd = prdBeforeDisposition.semantic.migration?.sourceChunks.find(chunk => chunk.id === PRD);
  const activePrd = prdBeforeDisposition.semantic.chunks.find(chunk => chunk.id === PRD);
  expect(originalPrd?.content).toContain("旧产品");
  expect(activePrd?.content).toContain("重开连续性产品");
  const pendingPrd = data(await readVersionSnapshot({ project }), "pending immutable source after same-ID addition");
  expect(pendingPrd.migration?.pendingSourceIds).toEqual(expect.arrayContaining([PRD, PRD + ":behavior"]));
  const prdDispositions = sourceDisposition(prdBeforeDisposition.semantic, "prd", noSpecEdits());
  expect(prdDispositions.migration?.chunks.map(item => [item.source_id, item.action, item.target_ids]))
    .toEqual(expect.arrayContaining([[PRD, "replace", [PRD]], [PRD + ":behavior", "replace", [REQUIREMENT]]]));
  await apply(project, "prd", PRD_FILE, prdDispositions);
  const prdAfterDisposition = await snapshot(project);
  expect(prdAfterDisposition.semantic.documents).toEqual(prdBeforeDisposition.semantic.documents);
  expect(prdAfterDisposition.semantic.migration?.sourceDocuments).toEqual(prdBeforeDisposition.semantic.migration?.sourceDocuments);
  expect(prdAfterDisposition.history?.batches.at(-1)?.changes.decisions).toEqual([]);
  const settledPrd = data(await readVersionSnapshot({ project }), "settled same-ID and cross-ID PRD sources");
  expect(settledPrd.migration?.pendingSourceIds).not.toContain(PRD);
  expect(settledPrd.migration?.pendingSourceIds).not.toContain(PRD + ":behavior");
  data(await confirmLayer({ project, layer: "prd" }), "migration PRD confirm");
  await apply(project, "fsd", FSD_FILE, sourceDisposition((await snapshot(project)).semantic, "fsd", fsdChanges())); await confirmFsd(project);
  const selected = async (artifact: Artifact, units: string[], birth = tddChanges(artifact, units)) => {
    birth.migration = { protocol: "spec-migration/1", chunks: [], auxiliary_files: [], artifacts: [{ source_path: artifact.target,
      before_sha256: sha(fixture.originals.get(artifact.target)!), action: "reuse", target_tdd_root: artifact.root, reason: "完整原字节参与设计，保持路径、模式及唯一属主。" }] };
    const original = data(await Generation.readMigrationArtifactSource({ project, version: VERSION, path: artifact.target }), "unowned original source");
    expect(original.originalBytesMatch).toBe(true); expect(Buffer.from(original.original.bytes)).toEqual(fixture.originals.get(artifact.target));
    await apply(project, "tdd", artifact.file, birth, [artifact.target]);
  };
  await selected(TEST, []);
  await apply(project, "tdd", OWNED.file, tddChanges(OWNED, []));
  await selected(UNOWNED, [OWNED.root + ":TEST"]);
  const current = (await snapshot(project)).semantic;
  const dispositions = sourceDisposition(current, "tdd", noSpecEdits());
  dispositions.migration!.artifacts = current.migration!.artifacts.filter(item => item.owner !== null).map(item => ({
    source_path: item.path, before_sha256: item.sha256, action: item.path === RETIRED.target ? "retire" : "reuse",
    target_tdd_root: item.path === RETIRED.target ? null : OWNED.root, reason: item.path === RETIRED.target ? "空模块明确退役，随后实际删除。" : "原属主替换后保留同路径和原字节。" }));
  await apply(project, "tdd", OWNED.file, dispositions);
  if (withSibling) await selected(SIBLING, [], siblingTddChanges((await snapshot(project)).semantic));
  // Initial TDD births add the module's real unitTargets. Complete the resulting
  // FSD TEST analysis through its ordinary lifecycle before testing TDD-only reopen.
  expect(data(await readVersionSnapshot({ project }), "initial coverage impact").pending)
    .toEqual(expect.arrayContaining([expect.objectContaining({ code: "IMPACT_PENDING", chunk: MODULE_TEST })]));
  data(await reopenLayer({ project, layer: "fsd" }), "reopen initial module TEST coverage analysis");
  await apply(project, "fsd", FSD_FILE, noSpecEdits());
  await confirmFsd(project); await retainTdds(project, VERSION, withSibling);
  data(await confirmLayer({ project, layer: "tdd" }), "real migration TDD confirm");
  expect(data(await Generation.readVersionArtifacts({ project, version: VERSION }), "reuse needs no new original copies").entries).toEqual([]);
  expect(fs.existsSync(path.join(project.metaRoot, "generation", VERSION, "originals.json"))).toBe(false);
  expect(fs.readFileSync(catalogPath)).toEqual(catalogBytes);
  const delivery = data(await prepareGeneration({ project, tdd: RETIRED.file, artifactAction: "delete" }), "real delete delivery");
  if (delivery.mode !== "prepare") throw new Error("Expected deletion delivery");
  const selectedOriginals = data(await Generation.readVersionArtifacts({ project, version: VERSION }), "only actual deletion saves its original");
  expect(selectedOriginals.entries.map(item => item.target)).toEqual([RETIRED.target]);
  const retiredOriginal = selectedOriginals.entries[0]!;
  if (retiredOriginal.state !== "loaded") throw new Error("Deletion must retain its real original bytes");
  expect(retiredOriginal.sha256).toBe(sha(fixture.originals.get(RETIRED.target)!));
  expect(fs.readFileSync(path.join(project.metaRoot, "generation", VERSION, retiredOriginal.bytesFile))).toEqual(fixture.originals.get(RETIRED.target));
  fs.rmSync(path.join(project.cwd, RETIRED.target));
  const withoutReceipt = data(await Generation.verifyGeneration({ project, version: ref, snapshot: (await snapshot(project)).semantic, changedFiles: [] }), "delete without receipt");
  expect(withoutReceipt.passed).toBe(false);
  const deleted = data(await completeGeneration({ project, generationToken: delivery.delivery.token, changedFiles: [RETIRED.target], artifactAction: "delete" }), "actual delete receipt");
  if (deleted.mode !== "result") throw new Error("Expected deletion receipt");
  expect(deleted.receipt).toMatchObject({ artifactAction: "delete", artifactState: "absent", target: RETIRED.target, active: true });
  const generation = data(await Generation.readGenerationRecords({ project, version: ref }), "genuine completion records");
  expect(generation.reuses.filter(item => item.active).map(item => item.target).sort())
    .toEqual([OWNED.target, UNOWNED.target, TEST.target, ...(withSibling ? [SIBLING.target] : [])].sort());
  expect(generation.receipts.filter(item => item.artifactAction === "write")).toEqual([]);
  expect(generation.check.passed, JSON.stringify(generation.check.issues)).toBe(true);
  expect(fs.readFileSync(catalogPath)).toEqual(catalogBytes);
  return fixture;
}
async function configure(project: Protocol.ProjectContext, afterQuality = false, version = VERSION, changedCommandRun?: string): Promise<Acceptance.Plan> {
  const current = await snapshot(project, version), configuration = data(await Acceptance.readAcceptanceConfiguration({ project }), "required TEST scope");
  const runs: Acceptance.TestRun[] = configuration.scope.targets.flatMap(target => target.requiredRuns.map(run => ({
    id: run.id, target: target.id, testTdd: run.testTdd, scenario: run.scenario,
    after: afterQuality && run.id !== TEST.run ? [TEST.run] : [], command: { executable: process.execPath,
      args: [...(run.id === changedCommandRun ? ["--no-warnings"] : []),
        path.join(project.cwd, current.semantic.artifacts.find(artifact => artifact.tdd === run.testTdd)!.target), run.id],
      cwd: project.cwd, timeoutMs: 10_000 } })));
  const plan = data(Acceptance.planAcceptance({ version, snapshot: current.semantic, affected: [], configuredRuns: runs,
    generation: data(await Generation.readGenerationRecords({ project, version: { kind: "version", id: version } }), "plan generation"),
    existing: data(await Acceptance.readAcceptanceRecords({ project, version }), "plan original TEST records").evidence,
    sources: data(await Acceptance.readAcceptanceSources({ project, version, configuredRuns: runs }), "actual TEST sources") }), "real acceptance plan");
  const saved = data(await Acceptance.configureAcceptance({ project, command: "migration_tdd_reopen_continuity actual independent TEST", plan }), "save acceptance plan");
  expect(saved.check.passed, JSON.stringify(saved.check.issues)).toBe(true);
  if (saved.plan === null) throw new Error("Missing saved plan"); return saved.plan;
}
async function run(project: Protocol.ProjectContext, plan: Acceptance.Plan): Promise<Acceptance.Outcome> {
  return data(await Acceptance.executeAcceptance({ project, plan, purpose: "acceptance.run" }), "actual TEST execution");
}
type RunEvent = { run: string; pid: number };
function executionEvents(project: Protocol.ProjectContext): RunEvent[] {
  const file = path.join(project.cwd, ".git/reopen-events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line) as RunEvent);
}
function readPayload(record: Registry.Record<Registry.EvidenceVersion>): {
  schema: string; evidence: Acceptance.Evidence; command: Acceptance.Command; materialFingerprint: string; logSha256?: string;
} {
  return JSON.parse(Buffer.from(record.payload).toString("utf8"));
}
async function expectRealExecution(project: Protocol.ProjectContext, plan: Acceptance.Plan, outcome: Acceptance.Outcome,
  firstEvent: number, previous: readonly Acceptance.Evidence[] = []): Promise<void> {
  expect(outcome).toMatchObject({ ran: true, passed: true, exitCode: 0, changedFiles: [] });
  const expected = plan.targets.flatMap(target => target.requiredRuns.map(run => [run.id, target.id]));
  expect(outcome.evidence.map(item => [item.runId, item.target]).sort()).toEqual(expected.sort());
  expect(new Set(outcome.evidence.map(item => item.id)).size).toBe(expected.length);
  expect(outcome.evidence.some(item => previous.some(old => old.id === item.id))).toBe(false);
  const events = executionEvents(project).slice(firstEvent);
  expect(events.map(event => event.run)).toEqual(plan.runs.map(run => run.id));
  expect(events.every(event => Number.isInteger(event.pid) && event.pid > 0 && event.pid !== process.pid)).toBe(true);
  const ledger = data(await Registry.readRecords({ project, version: plan.version, kind: "acceptance" }), "actual execution ledger");
  for (const evidence of outcome.evidence) {
    const command = plan.runs.find(run => run.id === evidence.runId)!.command;
    const source = plan.runFingerprints.find(run => run.runId === evidence.runId)!;
    expect(evidence).toMatchObject({ status: "passed", exitCode: 0, signal: null, reason: null, logRef: null,
      planId: plan.id, sourceFingerprint: source.fingerprint, startedAt: expect.any(String), finishedAt: expect.any(String) });
    expect(Date.parse(evidence.startedAt!)).toBeLessThanOrEqual(Date.parse(evidence.finishedAt!));
    const record = ledger.records.find(item => item.id === evidence.id)!;
    expect(record.version).toBe(plan.version);
    expect(record.payloadHash).toBe(sha(record.payload));
    const payload = readPayload(record);
    expect(payload).toEqual({ schema: "ait-acceptance-result/1", evidence, command,
      materialFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
  }
}
async function expectPublicConfirmation(project: Protocol.ProjectContext, plan: Acceptance.Plan,
  previous: readonly Acceptance.Evidence[]): Promise<Acceptance.Outcome> {
  const firstEvent = executionEvents(project).length;
  const publicResult = await executeOperation(project.cwd, "version.confirm", { version: plan.version }) as VersionConfirmResult;
  expect(publicResult).toMatchObject({ passed: true, acceptance: { ran: true, passed: true, exitCode: 0,
    layered: { complete: true, uncovered_targets: [], uncovered_runs: [] } } });
  const confirmed = data(await readFinalConfirmation({ project, version: plan.version }), "current final confirmation");
  expect(confirmed).not.toBeNull();
  expect(data(await readVersionSnapshot({ project, version: plan.version }), "current version phase").phase).toBe("version-confirmed");
  const outcome = confirmed!.result.acceptance;
  expect(publicResult.acceptance.layered!.required_runs.map(run => [run.id, run.test_chunk]).sort())
    .toEqual(plan.runs.map(run => [run.id, run.target]).sort());
  expect(publicResult.acceptance.layered!.evidence).toEqual(outcome.evidence.map(item => ({
    evidence_id: item.id, plan_id: item.planId, test_chunk: item.target, run_id: item.runId,
    status: item.status, source_fingerprint: item.sourceFingerprint, exit_code: item.exitCode, signal: item.signal,
    reason: item.reason, started_at: item.startedAt, finished_at: item.finishedAt, log_ref: item.logRef,
  })));
  await expectRealExecution(project, plan, outcome, firstEvent, previous);
  return outcome;
}
async function appendArchivedExecution(project: Protocol.ProjectContext, execution: Acceptance.Evidence): Promise<Acceptance.Evidence> {
  const existing = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "genuine execution for historical log fixture");
  const original = existing.records.find(item => item.id === execution.id)!;
  const logRef = path.join(project.metaRoot, "acceptance", VERSION, "logs", execution.runId + ".log");
  const evidence = { ...execution, id: "archived-" + randomUUID(), logRef };
  // Only the historical storage form changes. Keep the real command, source
  // manifest, timestamps and exit result, with the old console file unavailable.
  const payload = Buffer.from(JSON.stringify({ ...readPayload(original), evidence,
    logSha256: sha("Archived console output is unavailable in this fixture.\n") }), "utf8");
  expect(fs.existsSync(logRef)).toBe(false);
  const writes = data(Registry.proposeTransition({ project, existing,
    append: [{ ...original, id: evidence.id, payload, payloadHash: sha(payload) }], invalidations: [] }), "historical log record");
  data(await commitWriteSet({ writeSet: writes }), "archive an actual result with unavailable console output");
  return evidence;
}
async function appendInvalidation(project: Protocol.ProjectContext, kind: "generation" | "acceptance", reason: string): Promise<void> {
  const ledger = data(await Registry.readRecords({ project, version: VERSION, kind }), "original raw ledger");
  // Explicit historical compatibility fixture: preserve original payloads, IDs,
  // manifests and logs, and append the precise administrative event via Registry.
  const writes = data(Registry.proposeInvalidation({ project, records: ledger, ids: ledger.records.map(item => item.id),
    reason, invalidationId: "reopen-fixture-" + randomUUID() }), "legacy invalidation proposal");
  data(await commitWriteSet({ writeSet: writes }), "legacy invalidation event");
}
async function compatibleReopen(project: Protocol.ProjectContext): Promise<void> {
  data(await reopenLayer({ project, layer: "tdd" }), "real TDD reopen");
  await appendInvalidation(project, "generation", "Layer tdd was reopened.");
  await appendInvalidation(project, "acceptance", "Layer tdd was reopened.");
}
async function currentFacts(project: Protocol.ProjectContext) { return data(await Acceptance.readCurrentAcceptanceFacts({ project, version: VERSION }), "current source-qualified facts"); }
function expectOriginalRecords(before: Registry.LedgerSnapshot<Registry.EvidenceVersion>, after: Registry.LedgerSnapshot<Registry.EvidenceVersion>): void {
  for (const record of before.records) expect(after.records.find(item => item.id === record.id)).toEqual(record);
}

describe("migration_tdd_reopen_continuity", () => {
  it("retains real owned/unowned reuse and completed deletion on TDD reopen while expiring write tokens and final confirmation", { timeout: 300_000 }, async () => isolated(async () => {
    const fixture = await migrationFixture(), { project } = fixture;
    const plan = await configure(project), outcome = await run(project, plan);
    await expectRealExecution(project, plan, outcome, 0);
    const actual = await expectPublicConfirmation(project, plan, outcome.evidence);
    const confirmed = data(await readFinalConfirmation({ project, version: VERSION }), "original actual final confirmation")!.result;
    const acceptanceBefore = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "original TEST results");
    const eventsBefore = executionEvents(project);
    const before = await snapshot(project), beforeGeneration = data(await Generation.readGenerationRecords({ project, version: ref }), "before reopen generation");
    const originals = data(await Generation.readVersionArtifacts({ project, version: VERSION }), "authentic artifact originals");
    expect(originals.entries.map(item => item.target)).toEqual([RETIRED.target]);
    const priorRound = data(await readLayerWorkingState({ project, version: VERSION }), "original current round")!;
    data(await reopenLayer({ project, layer: "tdd" }), "migration only unlock");
    const discussion = data(await reviewLayer({ project, layer: "tdd", request: REQUEST, scope: { kind: "tdd", file: OWNED.file, parent: RESPONSIBILITY } }), "write context in reopened epoch");
    await retainTdds(project);
    data(await confirmLayer({ project, layer: "tdd" }), "unchanged TDD reconfirm");
    const unchanged = await currentFacts(project);
    expect(unchanged.generation.check.passed, JSON.stringify(unchanged.generation.check.issues)).toBe(true);
    expect(unchanged.records.check.passed, JSON.stringify(unchanged.records.check.issues)).toBe(true);
    expect(unchanged.records.evidence).toEqual(expect.arrayContaining(actual.evidence));
    expectOriginalRecords(acceptanceBefore, unchanged.records.ledger);
    expect(executionEvents(project)).toEqual(eventsBefore);
    const prepared = data(await prepareGeneration({ project, tdd: OWNED.file }), "real prior-epoch write token");
    if (prepared.mode !== "prepare") throw new Error("Expected real preparation");
    const preparedOriginals = data(await Generation.readVersionArtifacts({ project, version: VERSION }), "actual write now saves its original");
    expect(preparedOriginals.entries.map(item => item.target).sort()).toEqual([OWNED.target, RETIRED.target].sort());
    expect(preparedOriginals.entries.find(item => item.target === RETIRED.target)).toEqual(originals.entries[0]);
    const writeOriginal = preparedOriginals.entries.find(item => item.target === OWNED.target)!;
    if (writeOriginal.state !== "loaded") throw new Error("Write preparation must retain its real original bytes");
    expect(writeOriginal.sha256).toBe(sha(fixture.originals.get(OWNED.target)!));
    expect(fs.readFileSync(path.join(project.metaRoot, "generation", VERSION, writeOriginal.bytesFile))).toEqual(fixture.originals.get(OWNED.target));
    const originalFiles = originalArtifactFiles(project);
    data(await reopenLayer({ project, layer: "tdd" }), "second migration unlock");
    expect(await applyLayerDecision({ project, layer: "tdd", request: REQUEST, contextToken: discussion.contextToken,
      changes: noSpecEdits() })).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE" });
    expect(await Generation.resolveGenerationToken({ project, generationToken: prepared.delivery.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: [OWNED.target] }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    const after = await snapshot(project), round = data(await readLayerWorkingState({ project, version: VERSION }), "new current epoch")!;
    expect(round.state.instanceId).toBe(priorRound.state.instanceId); expect(round.state.epochs.tdd).toBeGreaterThan(priorRound.state.epochs.tdd);
    for (const field of ["documents", "chunks", "edges", "artifacts", "testCoverage", "retiring"] as const) expect(after.semantic[field]).toEqual(before.semantic[field]);
    expect(data(await readVersionSnapshot({ project }), "reopened version")).toMatchObject({ phase: "tdd-creating", confirmationToken: null });
    expect(data(await readFinalConfirmation({ project, version: VERSION }), "reopen removes final confirmation")).toBeNull();
    expect(await mergeVersion({ project, version: VERSION, accepted: true, confirmationToken: confirmed.confirmationToken }))
      .toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED" });
    expect(data(await Generation.readVersionArtifacts({ project, version: VERSION }), "preserved selected originals")).toEqual(preparedOriginals);
    for (const [file, bytes] of originalFiles) expect(fs.readFileSync(path.join(project.metaRoot, "generation", VERSION, file))).toEqual(bytes);
    expect(fs.existsSync(path.join(project.cwd, RETIRED.target))).toBe(false);
    for (const target of [OWNED.target, UNOWNED.target, TEST.target]) expect(fs.readFileSync(path.join(project.cwd, target))).toEqual(fixture.originals.get(target));
    expectOriginalRecords(beforeGeneration.ledger, data(await Registry.readRecords({ project, version: VERSION, kind: "generation" }), "preserved raw generation"));
    expectOriginalRecords(acceptanceBefore, data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "preserved raw TEST results"));
    expect(executionEvents(project)).toEqual(eventsBefore);
    for (const [file, bytes] of fixture.legacyBytes) expect(fs.readFileSync(file)).toEqual(bytes);
  }));

  it("preserves old completion and result identities through reopen while each public confirmation executes every required run", { timeout: 300_000 }, async () => isolated(async () => {
    const fixture = await migrationFixture(), { project } = fixture;
    const plan = await configure(project), outcome = await run(project, plan);
    await expectRealExecution(project, plan, outcome, 0);
    const archived = await appendArchivedExecution(project, outcome.evidence.find(item => item.runId === OWNED.run)!);
    const generationBefore = data(await Generation.readGenerationRecords({ project, version: ref }), "original generation history");
    const acceptanceBefore = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "original TEST history");
    const originals = originalArtifactFiles(project), initialEvents = executionEvents(project);
    const beforeReopen = await snapshot(project);
    const retiredSource = beforeReopen.semantic.migration?.sourceChunks.find(item => item.id === RETIRED.root);
    if (retiredSource === undefined) throw new Error("Missing immutable retired TDD source");
    expect(beforeReopen.semantic.migration?.dispositions.chunks).toContainEqual(expect.objectContaining({
      source_id: RETIRED.root, before_hash: retiredSource.source.sha256, action: "retire", target_ids: [],
    }));
    expect(beforeReopen.semantic.retiring.some(slice => slice.obligations.some(item =>
      item.owner === RETIRED.root && item.target === RETIRED.target))).toBe(true);
    const actions = beforeReopen.history?.batches.flatMap(batch => batch.changes.decisions.map(decision => decision.action)) ?? [];
    expect(actions).toContain("add");
    expect(actions.every(action => action === "add" || action === "modify")).toBe(true);
    const beforeReopenView = data(await readVersionSnapshot({ project }), "current migration change history");
    expect(beforeReopenView.chunkStates.every(item => item.action === "add" || item.action === "modify")).toBe(true);
    await compatibleReopen(project);
    const inactiveGeneration = data(await Registry.readRecords({ project, version: VERSION, kind: "generation" }), "physically inactive history");
    expect(inactiveGeneration.activeIds).toEqual([]);
    expect(inactiveGeneration.invalidations).toEqual(expect.arrayContaining([expect.objectContaining({ reason: "Layer tdd was reopened." })]));
    const qualified = data(await Generation.readGenerationRecords({ project, version: ref }), "qualified actual unchanged completion");
    expect(qualified.check.passed, JSON.stringify(qualified.check.issues)).toBe(true);
    expect(qualified.reuses.filter(item => item.active).map(item => ({ id: item.id, target: item.target, tdd: item.tdd,
      artifactSha256: item.artifactSha256 })).sort((a, b) => a.target.localeCompare(b.target)))
      .toEqual([OWNED, UNOWNED, TEST].map(artifact => ({
        id: generationBefore.reuses.find(item => item.active && item.target === artifact.target)!.id,
        target: artifact.target, tdd: artifact.file, artifactSha256: sha(fixture.originals.get(artifact.target)!),
      })).sort((a, b) => a.target.localeCompare(b.target)));
    const deletion = qualified.receipts.find(item => item.artifactAction === "delete")!;
    const originalDeletion = generationBefore.receipts.find(item => item.artifactAction === "delete")!;
    expect(deletion).toEqual(originalDeletion);
    expect(qualified.ledger.activeIds).not.toContain(deletion.id);
    expect(fs.existsSync(path.join(project.cwd, RETIRED.target))).toBe(false);
    await retainTdds(project);
    data(await confirmLayer({ project, layer: "tdd" }), "normal TDD confirm after legacy invalidation");
    const facts = await currentFacts(project);
    expect(facts.generation.check.passed, JSON.stringify(facts.generation.check.issues)).toBe(true);
    expect(facts.records.check.passed, JSON.stringify(facts.records.check.issues)).toBe(true);
    for (const original of [...outcome.evidence, archived]) {
      expect(facts.records.evidence.find(item => item.id === original.id)).toMatchObject({
        id: original.id, runId: original.runId, target: original.target, status: "passed", startedAt: original.startedAt,
        finishedAt: original.finishedAt, exitCode: 0, logRef: original.logRef,
      });
    }
    expect(fs.existsSync(archived.logRef!)).toBe(false);
    expect(facts.records.ledger.activeIds).toEqual([]);
    expectOriginalRecords(generationBefore.ledger, facts.generation.ledger);
    expectOriginalRecords(acceptanceBefore, facts.records.ledger);
    expect(facts.generation.receipts.filter(item => item.artifactAction === "write")).toEqual([]);
    expect(facts.generation.receipts.filter(item => item.artifactAction === "delete").map(item => item.id)).toEqual([deletion.id]);
    expect(executionEvents(project)).toEqual(initialEvents);
    const ready = facts.currentPlan!;
    expect(ready.runs).toEqual(plan.runs);
    const actual = await expectPublicConfirmation(project, ready, [...outcome.evidence, archived]);
    const confirmed = data(await readFinalConfirmation({ project, version: VERSION }), "confirmed after current TEST execution")!;
    const eventsAfterConfirmation = executionEvents(project);
    data(await mergeVersion({ project, version: VERSION, accepted: true, confirmationToken: confirmed.result.confirmationToken }), "merge current TEST execution");
    const historical = data(await Acceptance.readAcceptanceView({ project, version: VERSION, mode: "historical" }), "merged version acceptance history");
    expect(historical).toMatchObject({ version: VERSION, mode: "historical", evidence: actual.evidence, check: { passed: true } });
    expect(executionEvents(project)).toEqual(eventsAfterConfirmation);
    expectOriginalRecords(acceptanceBefore, data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "preserved prior executions"));
    for (const [file, bytes] of originals) expect(fs.readFileSync(path.join(project.metaRoot, "generation", VERSION, file))).toEqual(bytes);
    for (const [file, bytes] of fixture.legacyBytes) expect(fs.readFileSync(file)).toEqual(bytes);

    const next = "v1.1";
    data(await openVersion({ project, version: next }), "ordinary nonmigration successor");
    await apply(project, "prd", PRD_FILE, noSpecEdits());
    data(await confirmLayer({ project, layer: "prd" }), "ordinary PRD confirm");
    await apply(project, "fsd", FSD_FILE, noSpecEdits());
    await confirmFsd(project, next);
    await retainTdds(project, next);
    data(await confirmLayer({ project, layer: "tdd" }), "ordinary TDD confirm");
    const nextRef = { kind: "version" as const, id: next };
    const ordinaryBefore = data(await Generation.readGenerationRecords({ project, version: nextRef }), "ordinary authentic reuse");
    expect(ordinaryBefore.reuses.filter(item => item.active)).toHaveLength(3);
    const successor = (await snapshot(project, next)).semantic;
    expect(data(await readVersionSnapshot({ project, version: next }), "ordinary empty-delta history").chunkStates).toEqual([]);
    expect(successor.migration).toBeUndefined();
    expect(successor.retiring).toEqual([]);
    expect(ordinaryBefore.receipts.filter(item => item.artifactAction === "delete")).toEqual([]);
    expect(data(await Generation.readVersionArtifacts({ project, version: next }), "ordinary reuse needs no original copies").entries).toEqual([]);
    const successorPlan = await configure(project, false, next);
    expect(executionEvents(project)).toEqual(eventsAfterConfirmation);
    const successorOutcome = await expectPublicConfirmation(project, successorPlan, [...outcome.evidence, archived, ...actual.evidence]);
    expectOriginalRecords(acceptanceBefore, data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "baseline execution payloads stay original"));

    const ownedBytes = fs.readFileSync(path.join(project.cwd, OWNED.target));
    const successorOwned = successorOutcome.evidence.find(item => item.runId === OWNED.run)!;
    fs.appendFileSync(path.join(project.cwd, OWNED.target), "\nexports.changedAfterMigration = true;\n");
    try {
      const changed = data(await Acceptance.readCurrentAcceptanceFacts({ project, version: next }), "changed bytes invalidate current TEST");
      expect(changed.generation.check.passed).toBe(false);
      expect(changed.records.check.passed).toBe(false);
      expect(changed.currentPlan?.runFingerprints.find(item => item.runId === OWNED.run)?.fingerprint).not.toBe(successorOwned.sourceFingerprint);
    } finally { fs.writeFileSync(path.join(project.cwd, OWNED.target), ownedBytes); }
    const eventsAfterSuccessor = executionEvents(project);
    await configure(project, false, next, OWNED.run);
    const changedCommand = data(await Acceptance.readCurrentAcceptanceFacts({ project, version: next }), "changed actual command invalidates its old TEST result");
    expect(changedCommand.records.check.passed).toBe(false);
    expect(changedCommand.records.evidence.find(item => item.id === successorOwned.id)?.status).toBe("stale");
    expect(changedCommand.currentPlan?.runFingerprints.find(item => item.runId === OWNED.run)?.fingerprint).not.toBe(successorOwned.sourceFingerprint);
    expect(executionEvents(project)).toEqual(eventsAfterSuccessor);
    data(await reopenLayer({ project, layer: "tdd" }), "ordinary TDD reopen");
    const ordinary = data(await Generation.readGenerationRecords({ project, version: nextRef }), "ordinary physically invalidated reuse");
    expect(ordinary.reuses.every(item => !item.active)).toBe(true);
    expect(ordinary.ledger.activeIds).toEqual([]);
    expect(ordinary.ledger.invalidations.some(event => event.reason === "Layer tdd was reopened.")).toBe(true);
  }));

  it("changes the same owned root and TEST into explicit regenerate without false FSD pending and requires the new real receipt", { timeout: 300_000 }, async () => isolated(async () => {
    const fixture = await migrationFixture(true), { project } = fixture;
    const previousPlan = await configure(project), outcome = await run(project, previousPlan);
    await expectRealExecution(project, previousPlan, outcome, 0);
    expect(outcome.evidence.map(item => item.runId).sort())
      .toEqual([TEST.run, OWNED.run, UNOWNED.run, "module_reopen", SIBLING.run, SIBLING.moduleRun].sort());
    await compatibleReopen(project); await retainTdds(project, VERSION, true);
    data(await confirmLayer({ project, layer: "tdd" }), "renew unchanged source results");
    const priorTestReuse = data(await Generation.readGenerationRecords({ project, version: ref }), "original TEST reuse before refinement")
      .reuses.find(item => item.active && item.tdd === TEST.file)!;
    expect(priorTestReuse).toBeDefined();
    data(await reopenLayer({ project, layer: "tdd" }), "reopen for actual file change");
    const before = await snapshot(project), document = before.semantic.documents.find(item => item.file === OWNED.file)!;
    const fsd = before.semantic.documents.find(item => item.file === FSD_FILE)!;
    const changes = noSpecEdits();
    changes.decisions = document.chunks.map(range => ({ id: range.id, action: "modify", before: { file: document.file, documentSha256: document.sha256, range },
      content: before.semantic.chunks.find(item => item.id === range.id)!.content + "\n同一原文件修正：新增revision=2，保留generateValue行为与原属主。\n", reason: "明确修正同路径实现及该文件TEST，保持父模块契约。" }));
    changes.migration = { protocol: "spec-migration/1", chunks: [], auxiliary_files: [], artifacts: [{ source_path: OWNED.target,
      before_sha256: sha(fixture.originals.get(OWNED.target)!), action: "regenerate", target_tdd_root: OWNED.root, reason: "同路径同属主真实重新生成。" }] };
    await apply(project, "tdd", OWNED.file, changes);
    const modified = await snapshot(project);
    expect(modified.semantic.documents.find(item => item.file === FSD_FILE)).toEqual(fsd);
    expect(modified.semantic.edges).toEqual(before.semantic.edges);
    expect(modified.semantic.artifacts).toEqual(before.semantic.artifacts);
    expect(modified.semantic.testCoverage).toEqual(before.semantic.testCoverage);
    expect(modified.semantic.interfaceExports).toEqual(before.semantic.interfaceExports);
    expect(modified.semantic.dependencyUses).toEqual(before.semantic.dependencyUses);
    const fsdIds = new Set(modified.semantic.chunks.filter(chunk => chunk.layer === "fsd").map(chunk => chunk.id));
    const pending = data(await readVersionSnapshot({ project }), "actual TDD refinement pending").pending;
    expect(pending.filter(issue => issue.file?.startsWith("fsd/") ||
      (issue.chunk !== undefined && fsdIds.has(issue.chunk)))).toEqual([]);
    const selectedSource = path.join(project.cwd, TEST.target);
    const selectedBytes = fs.readFileSync(selectedSource);
    fs.rmSync(selectedSource);
    try {
      expect(await reviewLayer({ project, layer: "tdd", request: REQUEST,
        scope: { kind: "tdd", file: TEST.file, parent: MODULE_TEST }, includeArtifactPaths: [TEST.target] }))
        .toMatchObject({ ok: false, code: "SOURCE_MISSING" });
    } finally { fs.writeFileSync(selectedSource, selectedBytes); }
    await retainTdds(project, VERSION, true);
    const acceptedCurrent = await snapshot(project);
    const acceptedRound = data(await readLayerWorkingState({ project, version: VERSION }), "real accepted TEST source round")!;
    const acceptedTests = acceptedRound.state.acceptedFiles.filter(item => item.layer === "tdd" && item.file === TEST.file);
    expect(acceptedTests).toHaveLength(1);
    const accepted = data(await readLayerSource({ project, version: VERSION, source: acceptedTests[0]!.source }), "actual selected TEST source");
    const sourceRecord = path.join(project.cwd, acceptedTests[0]!.source.path);
    const sourceRecordBytes = fs.readFileSync(sourceRecord);
    fs.rmSync(sourceRecord);
    try {
      expect(await readLayerSource({ project, version: VERSION, source: acceptedTests[0]!.source }, acceptedCurrent))
        .toMatchObject({ ok: false, code: "SOURCE_MISSING" });
    } finally { fs.writeFileSync(sourceRecord, sourceRecordBytes); }
    const siblingEdge = { src: MODULE_TEST, dst: SIBLING.root, rel: "details" };
    expect(acceptedCurrent.semantic.edges).toContainEqual(siblingEdge);
    expect(acceptedCurrent.semantic.documents.find(item => item.file === SIBLING.file)?.content).toContain(SIBLING_PRIVATE);
    expect(acceptedCurrent.semantic.testCoverage.find(item => item.test === MODULE_TEST)?.testTdds).toContain(SIBLING.file);
    expect(accepted.chunks.some(item => item.id === MODULE_TEST)).toBe(true);
    for (const artifact of [OWNED, UNOWNED]) {
      const requiredDocument = acceptedCurrent.semantic.documents.find(item => item.file === artifact.file)!;
      expect(accepted.documents.find(item => item.file === artifact.file)).toEqual(requiredDocument);
    }
    expect(accepted.artifacts.filter(item => item.target === TEST.target)).toEqual([
      { owner: TEST.root, tdd: TEST.file, target: TEST.target },
    ]);
    expect(accepted.chunks.filter(item => item.file === SIBLING.file)).toEqual([]);
    expect(accepted.documents.some(item => item.file === SIBLING.file || item.content.includes(SIBLING_PRIVATE))).toBe(false);
    expect(accepted.edges).not.toContainEqual(siblingEdge);
    data(await confirmLayer({ project, layer: "tdd" }), "changed file TDD confirmation");
    const renewedTestReuse = data(await Generation.readGenerationRecords({ project, version: ref }), "new TEST reuse from exact accepted closure")
      .reuses.find(item => item.active && item.tdd === TEST.file)!;
    expect(renewedTestReuse).toMatchObject({ target: TEST.target, artifactSha256: sha(fixture.originals.get(TEST.target)!) });
    expect(renewedTestReuse.id).not.toBe(priorTestReuse.id);
    expect(renewedTestReuse.designFingerprint).not.toBe(priorTestReuse.designFingerprint);
    const prepared = data(await prepareGeneration({ project, tdd: OWNED.file }), "same owner regenerated delivery");
    if (prepared.mode !== "prepare") throw new Error("Expected real write delivery");
    fs.writeFileSync(path.join(project.cwd, OWNED.target), implementation(2));
    const missing = data(await Generation.verifyGeneration({ project, version: ref, snapshot: (await snapshot(project)).semantic, changedFiles: [OWNED.target] }), "real change missing its receipt");
    expect(missing.passed).toBe(false);
    const beforeReceiptEvents = executionEvents(project);
    expect(await confirmVersion({ project, version: VERSION, accepted: true })).toMatchObject({ ok: false, code: "MIGRATION_INCOMPLETE" });
    expect(executionEvents(project)).toEqual(beforeReceiptEvents);
    expect(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: [UNOWNED.target] }))
      .toMatchObject({ ok: false, code: "GENERATION_INVALID" });
    const completed = data(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: [OWNED.target] }), "new actual write receipt");
    if (completed.mode !== "result") throw new Error("Expected actual receipt");
    expect(completed.receipt).toMatchObject({ artifactAction: "write", target: OWNED.target, artifactSha256: sha(implementation(2)), active: true });
    const generation = data(await Generation.readGenerationRecords({ project, version: ref }), "exact current target result");
    expect(generation.receipts.filter(item => item.active && item.artifactAction === "write").map(item => item.id)).toEqual([completed.receipt.id]);
    expect(generation.reuses.filter(item => item.active).map(item => item.target).sort()).toEqual([UNOWNED.target, TEST.target, SIBLING.target].sort());
    expect(generation.receipts.find(item => item.artifactAction === "delete")?.active).toBe(true);
    expect(fs.readFileSync(path.join(project.cwd, UNOWNED.target))).toEqual(fixture.originals.get(UNOWNED.target));
    const refreshed = await configure(project), facts = await currentFacts(project);
    const oldOwned = outcome.evidence.find(item => item.runId === OWNED.run)!;
    expect(facts.records.evidence.find(item => item.id === oldOwned.id)?.status).toBe("stale");
    expect(refreshed.runFingerprints.find(item => item.runId === OWNED.run)?.fingerprint).not.toBe(oldOwned.sourceFingerprint);
    const unchangedFileQuality = outcome.evidence.find(item => item.runId === TEST.run)!;
    expect(refreshed.runFingerprints.find(item => item.runId === TEST.run)?.fingerprint).toBe(unchangedFileQuality.sourceFingerprint);
    expect(facts.records.evidence.find(item => item.id === unchangedFileQuality.id)?.status).toBe("passed");
    await expectPublicConfirmation(project, refreshed, outcome.evidence);
    const final = data(await readFinalConfirmation({ project, version: VERSION }), "actual new receipt final confirmation")!.result;
    data(await mergeVersion({ project, version: VERSION, accepted: true, confirmationToken: final.confirmationToken }), "same owner regeneration merge");
  }));

  it("rejects changed artifacts, wrong TEST bindings and missing original sources while preserving historical payloads", { timeout: 300_000 }, async () => isolated(async () => {
    const fixture = await migrationFixture(), { project } = fixture;
    const plan = await configure(project), outcome = await run(project, plan);
    await expectRealExecution(project, plan, outcome, 0);
    await compatibleReopen(project);
    await retainTdds(project);
    data(await confirmLayer({ project, layer: "tdd" }), "qualified unchanged design");
    expect((await currentFacts(project)).records.check.passed).toBe(true);
    const raw = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "original results to retain");
    const original = outcome.evidence.find(item => item.runId === OWNED.run)!;
    const wrongTarget = outcome.evidence.map(item => item.id === original.id ? { ...item, target: TEST.root + ":TEST" } : item);
    expect(Acceptance.verifyAcceptance({ plan, evidence: wrongTarget, currentFingerprint: plan.fingerprint }))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    const wrongSource = outcome.evidence.map(item => item.id === original.id ? { ...item, sourceFingerprint: sha("another source") } : item);
    expect(data(Acceptance.verifyAcceptance({ plan, evidence: wrongSource, currentFingerprint: plan.fingerprint }), "wrong TEST source"))
      .toMatchObject({ passed: false, issues: expect.arrayContaining([expect.objectContaining({ code: "ACCEPTANCE_STALE" })]) });
    let facts: Awaited<ReturnType<typeof currentFacts>>;
    const owned = fs.readFileSync(path.join(project.cwd, OWNED.target)); fs.appendFileSync(path.join(project.cwd, OWNED.target), "\nexports.changed = true;\n");
    facts = await currentFacts(project); expect(facts.generation.check.passed).toBe(false); expect(facts.records.check.passed).toBe(false);
    fs.writeFileSync(path.join(project.cwd, OWNED.target), owned);
    const current = await snapshot(project), source = current.semantic.migration!.sourceDocuments.find(item => item.file === "tdd/[TDD]-owned") ??
      current.semantic.migration!.sourceDocuments.find(item => item.file.includes("[TDD]-owned"))!;
    const oldFile = [...fixture.legacyBytes.keys()].find(file => file.endsWith("[TDD]-owned.md"));
    expect(source).toBeDefined(); if (oldFile === undefined) throw new Error("Missing real immutable old TDD file");
    const sourceBytes = fs.readFileSync(oldFile); expect(sourceBytes).toEqual(Buffer.from(source.content, "utf8"));
    fs.rmSync(oldFile);
    try {
      // The current migration retains the complete original document, ranges,
      // hashes and graph. Removing an extra history copy does not remove that source.
      const retainedSource = data(await Generation.readGenerationRecords({ project, version: ref }), "complete migration source survives missing history copy");
      expect(retainedSource.check.passed, JSON.stringify(retainedSource.check.issues)).toBe(true);
      expect((await snapshot(project)).semantic.migration!.sourceDocuments.find(item => item.file === source.file)).toEqual(source);
    } finally { fs.writeFileSync(oldFile, sourceBytes); }
    const catalogPath = path.join(project.metaRoot, "generation", VERSION, "migration-sources.json"), catalogBytes = fs.readFileSync(catalogPath);
    const historyQuery = { project, version: ref, mode: "historical" as const };
    const registered = data(await Generation.readGenerationRecords(historyQuery), "genuine registered generation history");
    expect(registered.reuses).toContainEqual(expect.objectContaining({ target: UNOWNED.target }));
    expect(registered.receipts).toContainEqual(expect.objectContaining({ target: RETIRED.target, artifactAction: "delete" }));
    fs.rmSync(catalogPath);
    try {
      expect(data(await Generation.readGenerationRecords(historyQuery), "registered history without migration catalog")).toEqual(registered);
      expect(await Generation.readMigrationArtifactSource({ project, version: VERSION, path: UNOWNED.target }))
        .toMatchObject({ ok: false, code: "SOURCE_MISSING", details: { issues: [
          { file: expect.stringMatching(/\/migration-sources\.json$/) },
        ] } });
    } finally { fs.writeFileSync(catalogPath, catalogBytes); }
    // A restore proposal for the retired target reads its exact saved bytes.
    const savedOriginals = data(await Generation.readVersionArtifacts({ project, version: VERSION }), "real retirement original source");
    const retiredOriginal = savedOriginals.entries.find(item => item.target === RETIRED.target);
    if (retiredOriginal?.state !== "loaded") throw new Error("Retirement has no actual original bytes");
    const retiredBytesPath = path.resolve(project.metaRoot, "generation", VERSION, retiredOriginal.bytesFile);
    const relativeOriginal = path.relative(project.cwd, retiredBytesPath);
    expect(path.isAbsolute(relativeOriginal) || relativeOriginal === ".." || relativeOriginal.startsWith(".." + path.sep)).toBe(false);
    const retiredBytes = fs.readFileSync(retiredBytesPath); expect(sha(retiredBytes)).toBe(retiredOriginal.sha256);
    expect(retiredBytes).toEqual(fixture.originals.get(RETIRED.target));
    fs.rmSync(retiredBytesPath);
    try {
      expect(data(await Generation.readGenerationRecords(historyQuery), "registered deletion without restore bytes")).toEqual(registered);
      expect(await Generation.planArtifactRestore({ project, version: ref, targets: [RETIRED.target] }))
        .toMatchObject({ ok: false, code: "SOURCE_MISSING", details: { issues: [
          { file: relativeOriginal.split(path.sep).join("/") },
        ] } });
    } finally { fs.writeFileSync(retiredBytesPath, retiredBytes); }
    // Explicit negative historical fixture: an otherwise genuine original index
    // must not be accepted as belonging to another work instance.
    const originalIndex = path.join(project.metaRoot, "generation", VERSION, "originals.json");
    const indexBytes = fs.readFileSync(originalIndex), wrongInstance = JSON.parse(indexBytes.toString("utf8")) as { instanceId: string };
    const round = data(await readLayerWorkingState({ project, version: VERSION }), "actual original owner instance")!;
    expect(wrongInstance.instanceId).toBe(round.state.instanceId);
    wrongInstance.instanceId = randomUUID(); fs.writeFileSync(originalIndex, JSON.stringify(wrongInstance));
    try {
      expect(data(await Generation.readGenerationRecords(historyQuery), "registered history with unrelated original index identity"))
        .toEqual(registered);
      expect(await Generation.readVersionArtifacts({ project, version: VERSION }))
        .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    } finally { fs.writeFileSync(originalIndex, indexBytes); }
    await configure(project, true);
    const reconfigured = await currentFacts(project);
    expect(reconfigured.records.check.passed).toBe(false);
    expect(reconfigured.records.evidence.find(item => item.id === original.id)?.status).toBe("stale");
    await appendInvalidation(project, "acceptance", "Actual TEST input changed independently of reopening.");
    facts = await currentFacts(project); expect(facts.records.check.passed).toBe(false);
    expect(facts.records.evidence.find(item => item.id === original.id)?.status).toBe("stale");
    expectOriginalRecords(raw, facts.records.ledger);
    await appendInvalidation(project, "generation", "Artifact was independently reverted.");
    const generation = data(await Generation.readGenerationRecords({ project, version: ref }), "other invalidation cannot be ignored");
    expect(generation.check.passed).toBe(false); expect(generation.reuses.every(item => !item.active)).toBe(true);
    expect(await confirmVersion({ project, version: VERSION, accepted: true })).toMatchObject({ ok: false, code: "GENERATION_INVALID" });
  }));

  it("preserves real latest failed and not-run statuses across old administrative invalidation instead of reviving an earlier pass", { timeout: 300_000 }, async () => isolated(async () => {
    const { project } = await migrationFixture();
    const plan = await configure(project, true), first = await run(project, plan);
    await expectRealExecution(project, plan, first, 0);
    const passed = await expectPublicConfirmation(project, plan, first.evidence);
    const completed = data(await readFinalConfirmation({ project, version: VERSION }), "previous successful confirmation")!.result;
    const beforeFail = executionEvents(project).length;
    fs.writeFileSync(path.join(project.cwd, ".git/reopen-fail"), TEST.run);
    await expect(executeOperation(project.cwd, "version.confirm", { version: VERSION })).rejects.toMatchObject({ code: "ACCEPTANCE_FAILED" });
    expect(executionEvents(project).slice(beforeFail).map(event => event.run)).toEqual([TEST.run]);
    expect(data(await readFinalConfirmation({ project, version: VERSION }), "latest failure revokes old confirmation")).toBeNull();
    expect(await mergeVersion({ project, version: VERSION, accepted: true, confirmationToken: completed.confirmationToken }))
      .toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED" });
    const afterFailure = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "recent failed confirmation records");
    const priorIds = new Set([...first.evidence, ...passed.evidence].map(item => item.id));
    const failed = afterFailure.records.filter(item => !priorIds.has(item.id)).map(record => readPayload(record).evidence);
    expect(failed.map(item => item.runId).sort()).toEqual(plan.runs.map(item => item.id).sort());
    expect(failed.find(item => item.runId === TEST.run)).toMatchObject({ status: "failed", exitCode: 1,
      startedAt: expect.any(String), finishedAt: expect.any(String), signal: null, logRef: null });
    for (const item of failed.filter(item => item.runId !== TEST.run)) {
      expect(item).toMatchObject({ status: "not-run", startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null });
    }
    fs.rmSync(path.join(project.cwd, ".git/reopen-fail")); await compatibleReopen(project);
    await retainTdds(project);
    data(await confirmLayer({ project, layer: "tdd" }), "design confirmation does not promote TEST results");
    const facts = await currentFacts(project); expect(facts.records.check.passed).toBe(false);
    for (const result of failed) expect(facts.records.evidence.find(item => item.id === result.id)?.status).toBe(result.status);
    const raw = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "actual failure payloads");
    expectOriginalRecords(afterFailure, raw);
    for (const result of failed) expect(readPayload(raw.records.find(item => item.id === result.id)!).evidence).toEqual(result);
    await expectPublicConfirmation(project, facts.currentPlan!, [...first.evidence, ...passed.evidence, ...failed]);
  }));

  it.each(["prd", "fsd"] as const)("keeps the existing migration %s reopen invalidation contract", { timeout: 300_000 }, async layer => isolated(async () => {
    const { project } = await migrationFixture();
    const outcome = await run(project, await configure(project));
    expect(outcome).toMatchObject({ ran: true, passed: true });
    const events = executionEvents(project);
    const reviews = data(await readInterfaceReviewRecords({ project, version: VERSION }), "accepted FSD review before upper reopen");
    expect(reviews.records.length).toBeGreaterThan(0);
    const acceptanceBefore = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "original upper-layer TEST results");
    const delivery = data(await prepareGeneration({ project, tdd: OWNED.file }), "write token before upper reopen");
    if (delivery.mode !== "prepare") throw new Error("Expected real preparation");
    const generationBefore = data(await Registry.readRecords({ project, version: VERSION, kind: "generation" }), "original upper-layer generation records");

    const reopened = data(await reopenLayer({ project, layer }), "ordinary upper-layer reopen");
    const reason = `Layer ${layer} was reopened.`;
    const records = data(await Registry.readRecords({ project, version: VERSION, kind: "generation" }), "upper-layer raw invalidation");
    expectOriginalRecords(generationBefore, records);
    expect(records.activeIds).toEqual([]);
    expect(records.invalidations).toContainEqual(expect.objectContaining({ reason, recordIds: expect.arrayContaining([delivery.delivery.record.id]) }));
    expect(await Generation.resolveGenerationToken({ project, generationToken: delivery.delivery.token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    const acceptanceAfter = data(await Registry.readRecords({ project, version: VERSION, kind: "acceptance" }), "upper-layer invalidated TEST history");
    expectOriginalRecords(acceptanceBefore, acceptanceAfter);
    expect(acceptanceAfter.invalidations).toContainEqual(expect.objectContaining({ reason }));
    expect(reopened.phase).toBe(layer + "-creating");
    expect(data(await readVersionSnapshot({ project }), "upper-layer phase").phase).toBe(layer + "-creating");
    expect(await confirmVersion({ project, version: VERSION, accepted: true })).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });

    const invalidatedReview = data(await Registry.readRecords({ project, version: VERSION, kind: "review" }), "physical review history after upper reopen");
    expect(invalidatedReview.activeIds).toEqual([]);
    expect(data(await readInterfaceReviewRecords({ project, version: VERSION }), "review in the reopened phase").records).toEqual([]);
    if (layer === "prd") {
      data(await confirmLayer({ project, layer: "prd" }), "reconfirm unchanged PRD");
      await apply(project, "fsd", FSD_FILE, noSpecEdits());
    }
    expect(data(await confirmLayer({ project, layer: "fsd" }), "requalify unchanged FSD review during confirmation"))
      .toMatchObject({ phase: "fsd-confirm", interfaceReview: { state: "valid" } });
    expect(data(await readInterfaceReviewRecords({ project, version: VERSION }), "original review after source requalification")).toEqual(reviews);
    expect(data(await Registry.readRecords({ project, version: VERSION, kind: "review" }), "preserved review ledger")).toEqual(invalidatedReview);
    expect(executionEvents(project)).toEqual(events);
  }));
});
