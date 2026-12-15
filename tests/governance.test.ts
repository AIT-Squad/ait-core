// [TDD]-governance:TEST — layer gates, original evidence and artifact diagnostics.

import fs from "node:fs";

import path from "node:path";

import os from "node:os";

import { createHash } from "node:crypto";

import childProcess from "node:child_process";

import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { stringify as stringifyYaml } from "yaml";

import { dispatch } from "../src/cli/dispatcher.js";

import { configureAcceptance } from "../src/evidence/acceptance.js";

import * as interfaceReviewFacts from "../src/evidence/interface-review.js";

import { encodeIndexedGraph, hashSnapshot, materializeSpecStorage, VersionMetaSchema, type Specs } from "../src/doc-model/schemas.js";

import { readRecords } from "../src/evidence/registry.js";

import { buildInterfaceReviewContext, evaluateInterfaceReview, readInterfaceReviewRecords, type InterfaceReviewContext, type InterfaceReviewSubmission, type ReviewAnchor } from "../src/evidence/interface-review.js";

import { resolveProjectRoot, type ProjectRoot } from "../src/foundation/root.js";

import type * as Foundation from "../src/foundation/types.js";

import { loadModel } from "../src/foundation/yaml.js";

import { IndexManager } from "../src/indexing/index-manager.js";

import { initializeProject } from "../src/init/init-manager.js";

import { checkArtifactScopeWrite, evaluateGovernance, evaluateLayerGovernance, governancePolicyFingerprint, type GovernanceFinding } from "../src/new-model/governance.js";

import * as discussionInput from "../src/new-model/codegen.js";

import { NewModelManager, type CreateOpts, type DocLayer } from "../src/new-model/model-manager.js";

import { validateSpec } from "../src/new-model/validator.js";

import type * as Protocol from "../src/protocol/types.js";

import { combinedView, emptySpecState, SpecGraphStore } from "../src/specgraph/graph-model.js";

import { readMutationSnapshot, readSpecSnapshot } from "../src/specgraph/snapshot.js";

import * as specQueries from "../src/specgraph/queries.js";

import { applyFileSets } from "../src/transactions/mutations.js";

import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";

import { mergeVersion, versionMerge } from "../src/versioning/merge-engine.js";

import { openVersion, planLayerWorkingState, readLayerWorkingState, VersionManager } from "../src/versioning/version-manager.js";

import { applyLayerDecision, confirmLayer, reopenLayer, reviewLayer, type Applied, type ApplyLayerDecisionInput, type Discussion, type SpecScope } from "../src/new-model/model-manager.js";

import { confirmVersion } from "../src/versioning/version-manager.js";

import { commitAll, emptyGraph, git, initializeRepository, isolatedGitEnvironment, node } from "./fixtures/lifecycle.js";

const LEGACY_PROJECT_NAME = "governance-fixture";

const PRD = `[PRD]-${LEGACY_PROJECT_NAME}`;

const FSD = `[FSD]-${LEGACY_PROJECT_NAME}`;

const REQUIREMENT = `${PRD}:behavior`;

const ALTERNATE = `${PRD}:alternate`;

const CORE = `${FSD}:core`;

const OTHER = `${FSD}:other`;

const TEST = `${FSD}:TEST`;

const CHECK = `${FSD}:CHECK`;

const IMPL = "[TDD]-implementation";

const TEST_TDD = "[TDD]-acceptance";

const temporaryRoots = new Set<string>();

type Policy = Record<string, unknown>;

type Snapshot = Record<string, string>;

interface Target { id: string; parent: string; file: string }

interface Fixture {
  cwd: string;
  root: ProjectRoot;
  model: NewModelManager;
  versions: VersionManager;
  version: string;
}

function temporaryRoot(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryRoots.add(directory);
  return directory;
}

function treeSnapshot(directory: string): Snapshot {
  const entries: Snapshot = {};
  const walk = (current: string): void => {
    for (const name of fs.readdirSync(current).sort()) {
      const file = path.join(current, name);
      const relative = path.relative(directory, file).replace(/\\/g, "/");
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) entries[relative] = `link:${fs.readlinkSync(file)}`;
      else if (stat.isDirectory()) {
        entries[`${relative}/`] = "directory";
        walk(file);
      } else entries[relative] = fs.readFileSync(file).toString("base64");
    }
  };
  walk(directory);
  return entries;
}

async function unchanged<T>(fixture: Fixture, action: () => T | Promise<T>): Promise<T> {
  const before = treeSnapshot(fixture.cwd);
  try {
    return await action();
  } finally {
    expect(treeSnapshot(fixture.cwd)).toEqual(before);
  }
}

async function failsUnchanged(fixture: Fixture, action: () => unknown | Promise<unknown>, code: string): Promise<Error> {
  const result = await unchanged(fixture, async () => {
    try {
      await action();
      return undefined;
    } catch (error) {
      return error;
    }
  });
  expect(result).toBeInstanceOf(Error);
  expect(result).toMatchObject({ code });
  return result as Error;
}

function writeFile(fixture: Fixture, relative: string, content = "export const value = 1;\n"): void {
  const filename = path.resolve(fixture.cwd, relative);
  const within = path.relative(fixture.cwd, filename);
  if (within.startsWith("..") || path.isAbsolute(within)) throw new Error("fixture path escaped");
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, content);
}

function policy(fixture: Fixture, value: Policy): void {
  fs.writeFileSync(path.join(fixture.root.meta, "config.yaml"), stringifyYaml(value));
}

function chunk(id: string, body: string): string {
  return `<!-- @id:${id} -->\n## ${id}\n\n${body}\n`;
}

function tdd(id: string, target: string): string {
  return chunk(id, `\`\`\`yaml\ntarget_file: ${JSON.stringify(target)}\n\`\`\`\n`);
}

function prd(): string {
  const requirement = (id: string) => chunk(id,
    "**用户故事:** 作为维护者，我希望真实规格门禁生效，以便发现治理缺陷。\n\n" +
    "#### 验收标准\n1. WHEN 检查制品 THEN 系统 SHALL 返回可定位的治理结果。\n");
  return chunk(PRD, "治理回归的产品范围。") + requirement(REQUIREMENT) + requirement(ALTERNATE);
}

function fsd(core = `实现 ${REQUIREMENT}。`, other = "独立的辅助功能。", acceptance = "验收入口。"): string {
  return chunk(FSD, `治理功能树；根正文可提及 ${ALTERNATE}。`) +
    chunk(CORE, `${core}\n\n\`\`\`yaml\nderives: [${JSON.stringify(REQUIREMENT)}]\n\`\`\`\n`) +
    chunk(OTHER, other) + chunk(TEST, acceptance) + chunk(CHECK, acceptance);
}

async function create(
  fixture: Fixture, layer: DocLayer, id: string, content: string,
  options: Omit<CreateOpts, "content" | "contextToken" | "skipContext"> = {},
): Promise<void> {
  const discussion = await unchanged(fixture, () => fixture.model.createDocument(layer, id, options));
  expect(discussion.mode).toBe("discussion-context");
  if (discussion.mode !== "discussion-context") throw new Error("discussion context missing");
  const written = await fixture.model.createDocument(layer, id, {
    ...options, content, contextToken: discussion.context_token,
  });
  expect(written.mode).toBe("written");
}

function seedLegacyGovernanceProject(cwd: string): void {
  const projectDocs = path.join(cwd, "project-docs");
  for (const relative of ["docs/prd", "docs/fsd", "docs/tdd", ".meta/versions"]) {
    fs.mkdirSync(path.join(projectDocs, relative), { recursive: true });
  }
  const roots = [
    { type: "fsd", id: FSD, title: `${LEGACY_PROJECT_NAME} 功能分解根`, body: "（根骨架：功能分解待补。）" },
    { type: "prd", id: PRD, title: `${LEGACY_PROJECT_NAME} 产品 PRD`, body: "（根骨架：产品需求待补。）" },
  ];
  const specs = roots.map(({ type, id, title, body }) => {
    const file = `${type}/${id}`;
    fs.writeFileSync(path.join(projectDocs, "docs", `${file}.md`), `<!-- @id:${id} -->\n## ${title}\n\n${body}\n`);
    return { uri: `spec:${type}:baseline:${id}`, title, type, version: "baseline", chunk_id: id, file, metadata: { source: "baseline" } };
  });
  const chunks = specs.map(({ chunk_id: id, title: heading, file }) => ({ id, heading, file, level: 2, summary: null, metadata: {} }));
  const edges = [{ src: `spec:prd:baseline:${PRD}`, dst: `spec:fsd:baseline:${FSD}`, rel: "derives",
    weight: 1, metadata: { source: "new-model-cli" } }];
  const updated = "2026-01-01T00:00:00.000Z";
  fs.writeFileSync(path.join(projectDocs, ".meta", "chunks-index.yaml"), stringifyYaml({ version: 1, scope: "global", updated, chunks }));
  fs.writeFileSync(path.join(projectDocs, ".meta", "specgraph.yaml"), stringifyYaml({ version: 1, updated, specs, edges }));
}

async function legacyFixture(): Promise<Fixture> {
  const cwd = temporaryRoot("ait-governance-");
  initializeRepository(cwd);
  seedLegacyGovernanceProject(cwd);
  const initialized = await initializeProject({
    cwd,
    name: LEGACY_PROJECT_NAME,
    entrypoint: {
      nodePath: process.execPath,
      binPath: fileURLToPath(new URL("../dist/src/bin.js", import.meta.url)),
    },
  });
  if (!initialized.ok) throw new Error(`initialize legacy governance fixture: ${initialized.code}: ${initialized.error}`);
  expect(initialized.data).toMatchObject({ projectModel: "legacy-v019", specificationState: "populated" });
  const root = resolveProjectRoot(cwd);
  commitAll(cwd, "fixture host baseline");
  return { cwd, root, model: new NewModelManager(root), versions: new VersionManager(root), version: "v1.0" };
}

async function fixture(options: { config?: Policy; targets?: Target[]; artifacts?: boolean; fsdContent?: string } = {}): Promise<Fixture> {
  const f = await legacyFixture();
  policy(f, options.config ?? {});
  f.versions.versionCreate(f.version);
  await create(f, "prd", PRD, prd(), { action: "modify" });
  f.model.confirmLayer("prd");
  await create(f, "fsd", FSD, options.fsdContent ?? fsd(), { parent: PRD, action: "modify" });
  f.model.confirmLayer("fsd");
  const targets = options.targets ?? [{ id: IMPL, parent: CORE, file: "src/main.ts" }];
  for (const target of targets) {
    await create(f, "tdd", target.id, tdd(target.id, target.file), { parent: target.parent });
    if (options.artifacts !== false) {
      writeFile(f, target.file);
      git(f.cwd, ["add", "--", target.file]);
    }
  }
  if (targets.length > 0) f.model.confirmLayer("tdd");
  return f;
}

async function mergeBaseline(f: Fixture): Promise<void> {
  expect((await f.versions.versionConfirm(f.version)).passed).toBe(true);
  expect((await versionMerge(f.root, f.version)).git).toBe("committed");
}

async function nextVersion(f: Fixture, fsdContent = chunk(FSD, "只更新根说明，省略既有 split。")): Promise<void> {
  f.version = "v2.0";
  f.versions.versionCreate(f.version);
  await create(f, "prd", PRD, chunk(PRD, "只更新产品说明，省略既有需求。"), { action: "modify" });
  f.model.confirmLayer("prd");
  await create(f, "fsd", FSD, fsdContent, { action: "modify" });
  f.model.confirmLayer("fsd");
}

async function diagnostic(f: Fixture, explicit = true) {
  const previous = process.cwd();
  process.chdir(f.cwd);
  try {
    return await dispatch(["specgraph", "validate-new-model", ...(explicit ? ["--version", f.version] : [])]);
  } finally {
    process.chdir(previous);
  }
}

function meta(f: Fixture) {
  return loadModel(path.join(f.root.meta, "versions", `${f.version}.yaml`), VersionMetaSchema);
}

function expectLocation(error: Error, findings: GovernanceFinding[]): void {
  for (const finding of findings) {
    for (const value of [finding.code, finding.chunkId, finding.file, finding.targetFile]) {
      if (value !== undefined) expect(error.message).toContain(value);
    }
  }
}

beforeEach(() => {
  const home = temporaryRoot("ait-governance-home-");
  const globalConfig = path.join(home, "gitconfig");
  const template = path.join(home, "git-template");
  const hooks = path.join(home, "no-hooks");
  const hooksPath = hooks.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
  fs.mkdirSync(template);
  fs.mkdirSync(hooks);
  fs.writeFileSync(globalConfig, [
    "[user]",
    "  name = governance tests",
    "  email = governance@example.invalid",
    "[commit]",
    "  gpgsign = false",
    "[tag]",
    "  gpgsign = false",
    "[core]",
    "  autocrlf = false",
    `  hooksPath = "${hooksPath}"`,
    "",
  ].join("\n"));
  const environment: NodeJS.ProcessEnv = {
    ...isolatedGitEnvironment(home, { name: "governance tests", email: "governance@example.invalid" }),
    GIT_CONFIG_SYSTEM: globalConfig,
    GIT_TEMPLATE_DIR: template,
  };
  delete environment.GIT_AUTHOR_DATE;
  delete environment.GIT_COMMITTER_DATE;
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(environment)])) {
    if (process.env[key] !== environment[key]) vi.stubEnv(key, environment[key]);
  }
});

afterEach((context) => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of temporaryRoots) {
    const resolved = fs.realpathSync(directory);
    const relative = path.relative(fs.realpathSync(os.tmpdir()), resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative) || !path.basename(resolved).startsWith("ait-governance-")) {
      throw new Error(`refusing to remove a non-fixture directory: ${resolved}`);
    }
    if (context.task.result?.state === "fail") {
      console.error(JSON.stringify({ governanceFixture: resolved, retained: true }));
    } else {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
    temporaryRoots.delete(directory);
  }
});

const GOVERNANCE_E2_VERSION = "v1.0";

const GOVERNANCE_E2_BASELINE = "v0.9";

const GOVERNANCE_E2_PRD = "[PRD]-governance_e2";

const GOVERNANCE_E2_REQUIREMENT = `${GOVERNANCE_E2_PRD}:inputs`;

const GOVERNANCE_E2_PRD_FILE = `prd/${GOVERNANCE_E2_PRD}.md`;

const GOVERNANCE_E2_FSD = "[FSD]-governance_e2";

const GOVERNANCE_E2_FSD_FILE = `fsd/${GOVERNANCE_E2_FSD}.md`;

const GOVERNANCE_E2_RESPONSIBILITY = `${GOVERNANCE_E2_FSD}:engine`;

const GOVERNANCE_E2_MODULE_TEST = `${GOVERNANCE_E2_FSD}:TEST`;

const GOVERNANCE_E2_IMPL = "[TDD]-governance_e2_impl";

const GOVERNANCE_E2_IMPL_TEST = `${GOVERNANCE_E2_IMPL}:TEST`;

const GOVERNANCE_E2_IMPL_FILE = `tdd/${GOVERNANCE_E2_IMPL}.md`;

const GOVERNANCE_E2_TESTS = "[TDD]-governance_e2_tests";

const GOVERNANCE_E2_TESTS_TEST = `${GOVERNANCE_E2_TESTS}:TEST`;

const GOVERNANCE_E2_TESTS_FILE = `tdd/${GOVERNANCE_E2_TESTS}.md`;

const GOVERNANCE_E2_IMPL_TARGET = "src/governance-e2.cjs";

const GOVERNANCE_E2_TEST_TARGET = "tests/governance-e2.test.cjs";

const GOVERNANCE_E2_CRITERIA = [
  "D19.01", "D19.02", "D19.03", "D19.04", "D19.05", "D19.06",
  "D19.07", "D19.08", "D19.09", "D19.10", "D19.11", "D19.12",
] as const;

interface GovernanceE2Fixture {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  configPath: string;
}

interface GovernanceE2ChunkInput {
  id: Protocol.ChunkId;
  layer: Protocol.Layer;
  role: Specs.Chunk["role"];
  containingChunk: Protocol.ChunkId | null;
  title: string;
  raw: string;
}

let governanceE2Sequence = 0;

function governanceE2Sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

function governanceE2Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    const issues = result.details?.issues.map((issue) => `${issue.code}:${issue.message}`).join(" | ") ?? "";
    throw new Error(`${label}: ${result.code}: ${result.error}${issues === "" ? "" : ` | ${issues}`}`);
  }
  return result.data;
}

function governanceE2Failure<T>(result: Protocol.Result<T>, code: Protocol.ErrorCode): Protocol.Failure {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error(`expected ${code}, received success`);
  expect(result.code).toBe(code);
  return result;
}

async function governanceE2CommitWrites(input: {
  writeSets: Foundation.WriteSet[];
  label: string;
}): Promise<void> {
  const fileSets = input.writeSets.filter((set) => set.changes.length > 0);
  expect(fileSets.length, `${input.label} must contain a real write set`).toBeGreaterThan(0);
  const result = governanceE2Data(await applyFileSets({ fileSets }), input.label);
  expect(result.changed.length, `${input.label} must persist real fixture files`).toBeGreaterThan(0);
}

function seedHistoricalGovernanceGraph(project: Protocol.ProjectContext): void {
  // The managed compatibility scenarios open a prior Node /1 graph before developing any version.
  const graph = governanceE2Data(encodeIndexedGraph({
    nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
  }), "encode the canonical historical governance graph");
  fs.writeFileSync(path.join(project.metaRoot, "specgraph.yaml"), graph);
}

function governanceE2Document(
  file: Protocol.SpecFile,
  version: Protocol.VersionRef,
  inputs: readonly GovernanceE2ChunkInput[],
): { document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } {
  let content = "";
  let line = 1;
  const chunks: Specs.Chunk[] = [];
  const ranges: Specs.ChunkRange[] = [];
  for (const input of inputs) {
    const raw = input.raw.endsWith("\n") ? input.raw : `${input.raw}\n`;
    const startByte = Buffer.byteLength(content, "utf8");
    const startLine = line;
    content += raw;
    line += raw.split("\n").length - 1;
    const endByte = Buffer.byteLength(content, "utf8");
    const sha256 = governanceE2Sha256(raw);
    ranges.push({ id: input.id, startByte, endByte, sha256 });
    chunks.push({
      id: input.id,
      file,
      layer: input.layer,
      title: input.title,
      content: raw,
      source: { file, chunk: input.id, version: structuredClone(version), sha256 },
      summary: null,
      startLine,
      containingChunk: input.containingChunk,
      role: input.role,
    });
  }
  return {
    document: {
      file,
      version: structuredClone(version),
      content,
      sha256: governanceE2Sha256(content),
      headerEndByte: 0,
      chunks: ranges,
    },
    chunks,
  };
}

function governanceE2FsdChunk(
  id: Protocol.ChunkId,
  title: string,
  body: string,
  publicInterface = "",
): string {
  return [
    `<!-- @id:${id} -->`,
    `## ${title}`,
    body,
    "### 对外接口",
    publicInterface,
    "",
  ].join("\n");
}

function governanceE2TddChunk(id: Protocol.ChunkId, title: string, body: string): string {
  return [`<!-- @id:${id} -->`, `## ${title}`, body, ""].join("\n");
}

function governanceE2Requirement(note: string): string {
  return chunk(GOVERNANCE_E2_REQUIREMENT,
    "**用户故事:** 作为维护者，我希望门禁能核对输入来源，以便调用者获得可处理的结论。\n\n" +
    `#### 验收标准\n1. WHEN 调用门禁 THEN 系统 SHALL ${note}。\n`);
}

function governanceE2Semantic(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  contract = "export function govern(input: string): Promise<{ accepted: boolean }>;",
): Specs.Snapshot {
  const prd = governanceE2Document(GOVERNANCE_E2_PRD_FILE, version, [{
    id: GOVERNANCE_E2_PRD,
    layer: "prd",
    role: "root",
    containingChunk: null,
    title: "Governance E2 product",
    raw: [
      `<!-- @id:${GOVERNANCE_E2_PRD} -->`,
      "## Governance E2 product",
      "治理门禁必须基于真实规格、接口审阅和制品事实。",
      "",
    ].join("\n"),
  }, {
    id: GOVERNANCE_E2_REQUIREMENT,
    layer: "prd",
    role: "responsibility",
    containingChunk: GOVERNANCE_E2_PRD,
    title: GOVERNANCE_E2_REQUIREMENT,
    raw: governanceE2Requirement("核对输入的完整来源"),
  }]);
  const fsd = governanceE2Document(GOVERNANCE_E2_FSD_FILE, version, [
    {
      id: GOVERNANCE_E2_FSD,
      layer: "fsd",
      role: "root",
      containingChunk: null,
      title: "Governance E2 module",
      raw: governanceE2FsdChunk(
        GOVERNANCE_E2_FSD,
        "Governance E2 module",
        "模块协调结构、审阅与文件事实。",
      ),
    },
    {
      id: GOVERNANCE_E2_RESPONSIBILITY,
      layer: "fsd",
      role: "responsibility",
      containingChunk: GOVERNANCE_E2_FSD,
      title: "engine responsibility",
      raw: governanceE2FsdChunk(
        GOVERNANCE_E2_RESPONSIBILITY,
        "engine responsibility",
        "读取完整来源并返回可处理的门禁结论。",
        contract,
      ),
    },
    {
      id: GOVERNANCE_E2_MODULE_TEST,
      layer: "fsd",
      role: "test",
      containingChunk: GOVERNANCE_E2_FSD,
      title: "TEST module acceptance",
      raw: governanceE2FsdChunk(
        GOVERNANCE_E2_MODULE_TEST,
        "TEST module acceptance",
        "验证结构、审阅、目标文件和陈旧输入的组合边界。",
      ),
    },
  ]);
  const implementation = governanceE2Document(GOVERNANCE_E2_IMPL_FILE, version, [
    {
      id: GOVERNANCE_E2_IMPL,
      layer: "tdd",
      role: "root",
      containingChunk: null,
      title: "governance implementation",
      raw: governanceE2TddChunk(
        GOVERNANCE_E2_IMPL,
        "governance implementation",
        "实现只读治理协调并区分缺失、不可读和陈旧来源。",
      ),
    },
    {
      id: GOVERNANCE_E2_IMPL_TEST,
      layer: "tdd",
      role: "test",
      containingChunk: GOVERNANCE_E2_IMPL,
      title: "governance implementation TEST",
      raw: governanceE2TddChunk(
        GOVERNANCE_E2_IMPL_TEST,
        "governance implementation TEST",
        "验证实际输入、错误分支与无写副作用。",
      ),
    },
  ]);
  const tests = governanceE2Document(GOVERNANCE_E2_TESTS_FILE, version, [
    {
      id: GOVERNANCE_E2_TESTS,
      layer: "tdd",
      role: "root",
      containingChunk: null,
      title: "governance module tests",
      raw: governanceE2TddChunk(
        GOVERNANCE_E2_TESTS,
        "governance module tests",
        "组合验证模块验收与实现文件单元判据。",
      ),
    },
    {
      id: GOVERNANCE_E2_TESTS_TEST,
      layer: "tdd",
      role: "test",
      containingChunk: GOVERNANCE_E2_TESTS,
      title: "governance module tests TEST",
      raw: governanceE2TddChunk(
        GOVERNANCE_E2_TESTS_TEST,
        "governance module tests TEST",
        "验证测试制品本身可以独立收集并准确报告失败。",
      ),
    },
  ]);
  const withoutRevision: Omit<Specs.Snapshot, "revision"> = {
    profile: "spec-evolution/1",
    project: structuredClone(project),
    version,
    chunks: [...prd.chunks, ...fsd.chunks, ...implementation.chunks, ...tests.chunks],
    edges: [
      { src: GOVERNANCE_E2_PRD, dst: GOVERNANCE_E2_FSD, rel: "derives" },
      { src: GOVERNANCE_E2_REQUIREMENT, dst: GOVERNANCE_E2_RESPONSIBILITY, rel: "derives" },
      { src: GOVERNANCE_E2_RESPONSIBILITY, dst: GOVERNANCE_E2_IMPL, rel: "details" },
      { src: GOVERNANCE_E2_MODULE_TEST, dst: GOVERNANCE_E2_TESTS, rel: "details" },
    ],
    documents: [prd.document, fsd.document, implementation.document, tests.document],
    artifacts: [
      { tdd: GOVERNANCE_E2_IMPL_FILE, owner: GOVERNANCE_E2_IMPL, target: GOVERNANCE_E2_IMPL_TARGET },
      { tdd: GOVERNANCE_E2_TESTS_FILE, owner: GOVERNANCE_E2_TESTS, target: GOVERNANCE_E2_TEST_TARGET },
    ],
    testCoverage: [
      {
        test: GOVERNANCE_E2_MODULE_TEST,
        kind: "module",
        subjects: [GOVERNANCE_E2_RESPONSIBILITY],
        testTdds: [GOVERNANCE_E2_TESTS_FILE],
        childTests: [],
        unitTargets: [GOVERNANCE_E2_IMPL_TEST],
        requiredRuns: [{
          id: "module_governance_e2",
          testTdd: GOVERNANCE_E2_TESTS_FILE,
          scenario: GOVERNANCE_E2_TESTS_TEST,
        }],
      },
      {
        test: GOVERNANCE_E2_IMPL_TEST,
        kind: "unit",
        subjects: [GOVERNANCE_E2_IMPL],
        testTdds: [GOVERNANCE_E2_TESTS_FILE],
        childTests: [],
        unitTargets: [],
        requiredRuns: [{ id: "unit_governance_e2", testTdd: GOVERNANCE_E2_TESTS_FILE, scenario: null }],
      },
      {
        test: GOVERNANCE_E2_TESTS_TEST,
        kind: "unit",
        subjects: [GOVERNANCE_E2_TESTS],
        testTdds: [GOVERNANCE_E2_TESTS_FILE],
        childTests: [],
        unitTargets: [],
        requiredRuns: [{ id: "quality_governance_e2", testTdd: GOVERNANCE_E2_TESTS_FILE, scenario: null }],
      },
    ],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  };
  return {
    ...withoutRevision,
    revision: governanceE2Data(hashSnapshot(withoutRevision), "hash governance E2 snapshot"),
  };
}

function governanceE2Required(snapshot: Specs.Snapshot, layer: Protocol.Layer): Protocol.ChunkId[] {
  return snapshot.chunks
    .filter((chunk) => chunk.layer === layer)
    .map((chunk) => chunk.id)
    .sort();
}

async function governanceE2InstallBaseline(
  fixture: GovernanceE2Fixture,
): Promise<Specs.MutationSnapshot> {
  const before = governanceE2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "baseline" },
  }), "read governance E2 baseline snapshot");
  const semantic = governanceE2Semantic(fixture.project, { kind: "baseline" });
  const materialized = governanceE2Data(materializeSpecStorage({
    before,
    after: semantic,
    history: before.history,
    profileState: before.profileState,
  }), "materialize governance E2 snapshot");
  await governanceE2CommitWrites({
    writeSets: [materialized.writes],
    label: "persist governance E2 baseline",
  });
  const reread = governanceE2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "baseline" },
  }), "re-read governance E2 baseline");
  expect(reread.semantic.revision).toBe(semantic.revision);
  return reread;
}

async function governanceE2CreateProject(historical = true): Promise<GovernanceE2Fixture> {
  const cwd = temporaryRoot("ait-governance-e2-");
  const projectDocs = path.join(cwd, "project-docs");
  const docsRoot = path.join(projectDocs, "docs");
  const metaRoot = path.join(projectDocs, ".meta");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });
  const project: Protocol.ProjectContext = { cwd, docsRoot, metaRoot };
  const configPath = path.join(metaRoot, "config.yaml");
  fs.writeFileSync(configPath, [
    "generation_receipts:",
    "  enforcement: report",
    "target_file_existence:",
    "  enforcement: warn",
    "derives_residue:",
    "  enforcement: warn",
    "artifact_scopes:",
    "  tests/:",
    "    parent_suffix: ':TEST'",
    "    enforcement: warn",
    "",
  ].join("\n"));
  const initial = governanceE2Data(emptySpecState({ project }), "empty governance E2 state");
  const fixture: GovernanceE2Fixture = {
    project,
    version: GOVERNANCE_E2_VERSION,
    configPath,
  };
  await governanceE2CommitWrites({
    writeSets: [initial.writes],
    label: "initialize governance E2 project",
  });
  if (historical) seedHistoricalGovernanceGraph(project);
  return fixture;
}

async function governanceE2ApplyDesign(fixture: GovernanceE2Fixture, design: Specs.Snapshot,
  layer: Protocol.Layer, scope: SpecScope): Promise<void> {
  const graph = emptyGraph();
  const nodes = design.chunks.filter((entry) => entry.file === scope.file);
  const ids = new Set(nodes.map(({ id }) => id));
  graph.nodes.set = nodes.map(({ id, containingChunk, role }) => node(id, scope.file, layer, containingChunk, role));
  graph.add = design.edges.filter((edge) => ids.has(edge.dst));
  graph.artifactBindings.set = design.artifacts.filter((binding) => binding.tdd === scope.file);
  if (layer === "tdd") {
    // The test TDD introduces the module runs; the implementation TDD adds its unit TEST.
    graph.testCoverage.set = design.testCoverage
      .filter((coverage) => ids.has(coverage.test) || coverage.test === GOVERNANCE_E2_MODULE_TEST)
      .map((coverage) => scope.file === GOVERNANCE_E2_TESTS_FILE && coverage.kind === "module"
        ? { ...coverage, unitTargets: [] } : coverage);
  }
  await governanceFlowApply({ fixture, layer, scope, changes: {
    graph, decisions: nodes.map(({ id, content }, index) => governanceFlowAdd(id, scope.file, content, nodes[index - 1]?.id ?? null)),
  } });
}

async function governanceE2OpenFirst(fixture: GovernanceE2Fixture): Promise<Specs.Snapshot> {
  expect(governanceE2Data(await openVersion({ project: fixture.project, version: fixture.version }),
    "open the first empty governance version")).toMatchObject({ phase: "empty", basedOn: null });
  const design = governanceE2Semantic(fixture.project, { kind: "version", id: fixture.version });
  await governanceE2ApplyDesign(fixture, design, "prd", { kind: "prd", file: GOVERNANCE_E2_PRD_FILE });
  expect(governanceE2Data(await confirmLayer({ project: fixture.project, layer: "prd" }),
    "confirm the original governance PRD").phase).toBe("prd-confirm");
  await governanceE2ApplyDesign(fixture, design, "fsd", { kind: "fsd", file: GOVERNANCE_E2_FSD_FILE, parent: GOVERNANCE_E2_PRD });
  return design;
}

async function governanceE2ApplyTdd(fixture: GovernanceE2Fixture, design: Specs.Snapshot): Promise<void> {
  const tests = { kind: "tdd", file: GOVERNANCE_E2_TESTS_FILE, parent: GOVERNANCE_E2_MODULE_TEST } as const;
  await governanceE2ApplyDesign(fixture, design, "tdd", tests);
  await governanceE2ApplyDesign(fixture, design, "tdd",
    { kind: "tdd", file: GOVERNANCE_E2_IMPL_FILE, parent: GOVERNANCE_E2_RESPONSIBILITY });
  expect((await governanceFlowEdit({ fixture, layer: "tdd", scope: tests })).applied.changed).toEqual([]);
}

async function governanceE2ConfirmDesign(fixture: GovernanceE2Fixture): Promise<Specs.Snapshot> {
  const { project } = fixture;
  const design = await governanceE2OpenFirst(fixture);
  expect(governanceE2Data(await confirmLayer({ project, layer: "fsd",
    review: governanceE2Submission(await governanceE2ReviewContext(fixture)),
  }), "confirm the governance FSD").phase).toBe("fsd-confirm");
  await governanceE2ApplyTdd(fixture, design);
  expect(governanceE2Data(await confirmLayer({ project, layer: "tdd" }),
    "confirm the governance file designs").phase).toBe("tdd-confirm");
  return design;
}

async function governanceE2Fixture(): Promise<GovernanceE2Fixture> {
  const fixture = await governanceE2CreateProject();
  const { project } = fixture;
  const parent = { ...fixture, version: GOVERNANCE_E2_BASELINE };
  governanceFlowInitializeRepositories(project);
  const design = await governanceE2ConfirmDesign(parent);
  await governanceFlowGenerate(parent, GOVERNANCE_E2_IMPL, GOVERNANCE_E2_IMPL_TARGET,
    'module.exports = async (input) => ({ accepted: input.trim().length > 0 });\n');
  await governanceFlowGenerate(parent, GOVERNANCE_E2_TESTS, GOVERNANCE_E2_TEST_TARGET, [
    'const assert = require("node:assert/strict");',
    'const govern = require("../src/governance-e2.cjs");',
    'async function main() {',
    '  switch (process.argv[2]) {',
    '    case "unit_governance_e2": assert.deepEqual(await govern("source"), { accepted: true }); break;',
    '    case "module_governance_e2": assert.deepEqual(await govern(" "), { accepted: false }); break;',
    '    case "quality_governance_e2": assert.equal(typeof govern, "function"); break;',
    '    default: assert.fail("unknown fixture run");',
    '  }',
    '}',
    'main().catch((error) => { console.error(error); process.exitCode = 1; });', '',
  ].join("\n"));
  const runs = design.testCoverage.flatMap((coverage) => coverage.requiredRuns.map(({ id }) => ({
    id, testChunkId: coverage.test,
    command: `"${process.execPath}" "${GOVERNANCE_E2_TEST_TARGET}" "${id}"`, after: [], timeoutMs: 10_000,
  })));
  const configured = governanceE2Data(await configureAcceptance({ project, command: runs[0]!.command,
    publicPlan: { protocol: "spec-evolution/1", version: parent.version, runs },
  }), "configure the producing version's real TEST runs");
  expect(configured.check.passed, JSON.stringify(configured.check.issues)).toBe(true);
  const confirmed = governanceE2Data(await confirmVersion({ project, version: parent.version, accepted: true }),
    "run the producing version's acceptance and bind its code");
  expect(confirmed.acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0 });
  const merged = governanceE2Data(await mergeVersion({ project, version: parent.version, accepted: true,
    confirmationToken: confirmed.confirmationToken,
  }), "merge the producing version and create its document tag");
  expect(merged.binding).toMatchObject({ version: parent.version, docsAnchor: parent.version, hostCommit: confirmed.binding.hostCommit });
  expect(git(path.dirname(project.docsRoot), ["rev-parse", parent.version])).toBe(merged.binding.docsCommit);
  const opened = governanceE2Data(await openVersion({ project, version: fixture.version, title: "governance E2 fixture" }),
    "open governance E2 version from the actual merged parent");
  expect(opened).toMatchObject({ phase: "empty", basedOn: parent.version, binding: { codeBase: confirmed.binding.hostCommit } });
  return fixture;
}

async function governanceE2ReviewContext(fixture: GovernanceE2Fixture): Promise<InterfaceReviewContext> {
  const snapshot = governanceE2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "version", id: fixture.version },
  }), "read governance review snapshot");
  const records = governanceE2Data(await readInterfaceReviewRecords({
    project: fixture.project,
    version: fixture.version,
  }), "read governance review records");
  return governanceE2Data(buildInterfaceReviewContext({
    snapshot: snapshot.semantic,
    existing: records.records,
  }), "build governance review context");
}

function governanceE2Anchor(
  context: InterfaceReviewContext,
  target: Protocol.ChunkId,
): ReviewAnchor {
  const source = context.sources.find((candidate) =>
    candidate.chunk_id === target && candidate.content.trim().length > 0);
  if (source === undefined) throw new Error(`missing interface source for ${target}`);
  const lines = source.content.split("\n");
  const line = Math.max(0, lines.findIndex((value) => value.trim().length > 0));
  return { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
}

function governanceE2Submission(
  context: InterfaceReviewContext,
  blocked = false,
): InterfaceReviewSubmission {
  return {
    protocol: "interface-review/1",
    mutationId: `governance-review-${String(++governanceE2Sequence).padStart(6, "0")}`,
    requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "governance-e2-tests" },
    items: context.targets.map((target) => {
      const anchor = governanceE2Anchor(context, target.target_chunk);
      return {
        targetChunk: target.target_chunk,
        sourceFingerprint: target.source_fingerprint,
        checks: GOVERNANCE_E2_CRITERIA.map((criterion, index) => ({
          criterion,
          verdict: blocked && index === 0 ? "blocked" as const : "supported" as const,
          rationale: blocked && index === 0
            ? "The current source leaves the required entry and failure boundary unresolved."
            : `${criterion} is supported by the delivered interface input, result, failure, and ordering contract.`,
          anchors: [{ ...anchor }],
        })),
        scenarios: target.required_scenario_kinds.map((kind, index) => ({
          id: `${kind}_${index + 1}`,
          kind,
          api: "govern",
          inputJson: JSON.stringify({ input: kind }),
          expectedResultJson: JSON.stringify({ accepted: kind === "success", branch: kind }),
          continuation: `The caller handles the ${kind} branch without private state.`,
          basis: [{ ...anchor }],
        })),
      };
    }),
  };
}

function governanceE2TargetPath(
  fixture: GovernanceE2Fixture,
  target: Protocol.ProjectPath,
): string {
  return path.resolve(fixture.project.cwd, ...target.split("/"));
}

function governanceE2DocumentPath(
  snapshot: Specs.MutationSnapshot,
  file: Protocol.SpecFile,
): string {
  const entry = snapshot.storage.entries.find((candidate) =>
    candidate.key.role === "document" && candidate.key.file === file);
  if (entry === undefined) throw new Error(`missing storage entry for ${file}`);
  return path.resolve(snapshot.semantic.project.cwd, ...entry.path.split("/"));
}

async function governanceE2Gate(
  fixture: GovernanceE2Fixture,
  stage: Protocol.Layer,
  review?: InterfaceReviewSubmission,
): Protocol.AsyncResult<Protocol.CheckReport> {
  const current = governanceE2Data(await readMutationSnapshot({
    project: fixture.project,
    version: { kind: "version", id: fixture.version },
  }), `read ${stage} governance source`);
  return evaluateLayerGovernance({
    project: fixture.project,
    version: fixture.version,
    stage,
    required: governanceE2Required(current.semantic, stage),
    pendingAllowed: true,
    ...(review === undefined ? {} : { review }),
  });
}

async function governanceDirectFixture() {
  const fixture = await governanceE2CreateProject(false);
  const { project, version } = fixture;
  const design = governanceE2Semantic(project, { kind: "version", id: version });
  const reference = (id: Protocol.ChunkId): string => {
    const source = design.chunks.find((candidate) => candidate.id === id);
    if (source === undefined) throw new Error(`missing reference design ${id}`);
    return source.content;
  };
  const otherResponsibility = `${GOVERNANCE_E2_FSD}:audit`;
  const otherRoot = "[TDD]-governance_e2_audit";
  const otherFile = `tdd/${otherRoot}.md`;
  const otherTarget = "src/governance-audit.cjs";
  const unitTarget = "tests/governance-engine.unit.test.cjs";
  const moduleCoverage: Specs.TestCoverage = {
    test: GOVERNANCE_E2_MODULE_TEST, kind: "module", subjects: [GOVERNANCE_E2_RESPONSIBILITY, otherResponsibility],
    childTests: [], unitTargets: [], testTdds: [], requiredRuns: [{ id: "governance_module", scenario: null }],
  };
  const designNodes = (layer: Protocol.Layer, file: Protocol.SpecFile, root: Protocol.ChunkId,
    members: ReadonlyArray<readonly [Protocol.ChunkId, Specs.NodeFact["role"]]>): Specs.NodeFact[] =>
    [node(root, file, layer, null, "root"), ...members.map(([id, role]) => node(id, file, layer, root, role))];

  governanceE2Data(await openVersion({ project, version }), "open direct governance version");
  await governanceE2ApplyDesign(fixture, design, "prd", { kind: "prd", file: GOVERNANCE_E2_PRD_FILE });
  governanceE2Data(await confirmLayer({ project, layer: "prd" }), "confirm direct governance PRD");

  const graph = emptyGraph();
  graph.nodes.set = designNodes("fsd", GOVERNANCE_E2_FSD_FILE, GOVERNANCE_E2_FSD,
    [[GOVERNANCE_E2_RESPONSIBILITY, "responsibility"], [otherResponsibility, "responsibility"], [GOVERNANCE_E2_MODULE_TEST, "test"]]);
  graph.add = [{ src: GOVERNANCE_E2_PRD, dst: GOVERNANCE_E2_FSD, rel: "derives" }];
  graph.artifactBindings.set = [{ owner: GOVERNANCE_E2_MODULE_TEST, target: GOVERNANCE_E2_TEST_TARGET }];
  graph.testCoverage.set = [moduleCoverage];
  const responsibility = governanceE2FsdChunk(GOVERNANCE_E2_RESPONSIBILITY, "engine responsibility", "读取完整来源并返回门禁结论。");
  const documents = new Map([
    [GOVERNANCE_E2_FSD, reference(GOVERNANCE_E2_FSD)], [GOVERNANCE_E2_RESPONSIBILITY, responsibility],
    [otherResponsibility, governanceE2FsdChunk(otherResponsibility, "audit responsibility", "保存已有治理结论的审计数据。")],
    [GOVERNANCE_E2_MODULE_TEST, reference(GOVERNANCE_E2_MODULE_TEST)],
  ]);
  await governanceFlowApply({ fixture, layer: "fsd", scope: { kind: "fsd", file: GOVERNANCE_E2_FSD_FILE, parent: GOVERNANCE_E2_PRD },
    changes: { graph, decisions: graph.nodes.set.map(({ id }, index) =>
      governanceFlowAdd(id, GOVERNANCE_E2_FSD_FILE, documents.get(id)!, graph.nodes.set[index - 1]?.id ?? null)) } });
  governanceE2Data(await confirmLayer({ project, layer: "fsd" }), "confirm direct governance FSD");

  const addTdd = async (root: Protocol.ChunkId, parent: Protocol.ChunkId, target: string, testTarget: string) => {
    const test = `${root}:TEST`;
    const file = `tdd/${root}.md`;
    const graph = emptyGraph();
    graph.nodes.set = designNodes("tdd", file, root, [[test, "test"]]);
    graph.add = [{ src: parent, dst: root, rel: "details" }];
    graph.artifactBindings.set = [{ owner: root, target }, { owner: test, target: testTarget }];
    graph.testCoverage.set = [
      { test, kind: "unit", subjects: [root], childTests: [], unitTargets: [], testTdds: [],
        requiredRuns: [{ id: root === GOVERNANCE_E2_IMPL ? "governance_engine_unit" : "governance_audit_unit", scenario: null }] },
      { ...moduleCoverage, unitTargets: [...moduleCoverage.unitTargets, test] },
    ];
    const decisions = [
      governanceFlowAdd(root, file, governanceE2TddChunk(root, "File design", "执行父职责定义的治理行为。"), null),
      governanceFlowAdd(test, file, governanceE2TddChunk(test, "File TEST", "验证成功和失败的文件级结果。"), root),
    ];
    const scope = { kind: "tdd", file, parent } as const;
    if (root === otherRoot) {
      const discussion = governanceE2Data(await reviewLayer({ project, layer: "tdd", request: GOVERNANCE_FLOW_REQUEST, scope }),
        "obtain the second real file discussion");
      const duplicate = structuredClone(graph);
      duplicate.artifactBindings.set[0] = { owner: root, target: GOVERNANCE_E2_IMPL_TARGET };
      const before = treeSnapshot(project.cwd);
      const conflicted = governanceE2Failure(await applyLayerDecision({ project, layer: "tdd", contextToken: discussion.contextToken,
        request: GOVERNANCE_FLOW_REQUEST, changes: { graph: duplicate, decisions } }), "TARGET_NOT_UNIQUE");
      expect(conflicted.error).toContain(GOVERNANCE_E2_IMPL_TARGET);
      expect(conflicted.details?.effect).toBe("none");
      const ownerFiles = new Map([[root, file], [GOVERNANCE_E2_IMPL, GOVERNANCE_E2_IMPL_FILE]]);
      const collision = conflicted.details?.issues.find(({ code }) => code === "TARGET_NOT_UNIQUE");
      expect(collision).toMatchObject({ field: "changes.graph.artifactBindings", severity: "block" });
      expect(ownerFiles.has(collision?.chunk ?? "")).toBe(true);
      expect(collision?.file).toBe(ownerFiles.get(collision?.chunk ?? ""));
      expect(treeSnapshot(project.cwd)).toEqual(before);
    }
    await governanceFlowApply({ fixture, layer: "tdd", scope, changes: { graph, decisions } });
    moduleCoverage.unitTargets.push(test);
  };
  await addTdd(GOVERNANCE_E2_IMPL, GOVERNANCE_E2_RESPONSIBILITY, GOVERNANCE_E2_IMPL_TARGET, unitTarget);
  await addTdd(otherRoot, otherResponsibility, otherTarget, "tests/governance-audit.unit.test.cjs");
  return { fixture, otherFile, otherTarget, unitTarget };
}

const GOVERNANCE_CHILD_FSD = `${GOVERNANCE_E2_FSD}-engine`;
const GOVERNANCE_CHILD_FILE = `fsd/${GOVERNANCE_CHILD_FSD}.md`;
const GOVERNANCE_CHILD_RESPONSIBILITY = `${GOVERNANCE_CHILD_FSD}:validation`;

const GOVERNANCE_PROVIDER_INTERFACE = [
  "export type SourceValue = { value: string };",
  "export function readSource(input: SourceValue): boolean;",
  "export function readAudit(): boolean;",
].join("\n");

function governanceProviderChunk(id: Protocol.ChunkId, publicInterface = GOVERNANCE_PROVIDER_INTERFACE): string {
  return governanceE2FsdChunk(id, "Source provider", "提供候选来源与独立的审计读取接口。", publicInterface);
}

function governanceProviderUse(consumer: Protocol.ChunkId, provider: Protocol.ChunkId): Specs.Snapshot["dependencyUses"][number] {
  return { consumer, provider, boundaryConsumer: consumer,
    boundaryProvider: provider, symbols: ["readSource"] };
}

async function governanceNestedFsdFixture(withProviders = false) {
  const fixture = await governanceE2CreateProject(false);
  const { project, version } = fixture;
  const design = governanceE2Semantic(project, { kind: "version", id: version });
  const topRoot = GOVERNANCE_E2_FSD + "-top";
  const topFile = "fsd/" + topRoot + ".md";
  const topResponsibility = topRoot + ":module";
  const topTest = topRoot + ":TEST";
  const parentRoot = withProviders ? topRoot + "-module" : GOVERNANCE_E2_FSD;
  const parentFile = "fsd/" + parentRoot + ".md";
  const parentResponsibility = parentRoot + ":engine";
  const parentTest = parentRoot + ":TEST";
  const childRoot = parentRoot + "-engine";
  const childFile = "fsd/" + childRoot + ".md";
  const childResponsibility = childRoot + ":validation";
  const provider = parentRoot + ":source";
  const alternateProvider = parentRoot + ":alternate_source";
  const parentScope = withProviders
    ? { kind: "decompose", file: parentFile, parent: topResponsibility, childRoot: parentRoot } as const
    : { kind: "fsd", file: parentFile, parent: GOVERNANCE_E2_PRD } as const;
  const childScope = { kind: "decompose", file: childFile, parent: parentResponsibility,
    childRoot: childRoot } as const;
  governanceE2Data(await openVersion({ project, version }), "open ordinary nested FSD version");
  await governanceE2ApplyDesign(fixture, design, "prd", { kind: "prd", file: GOVERNANCE_E2_PRD_FILE });
  governanceE2Data(await confirmLayer({ project, layer: "prd" }), "confirm the requirement that feeds the parent");

  const moduleCoverage = (test: Protocol.ChunkId, subject: Protocol.ChunkId, run: string): Specs.TestCoverage => ({
    test, kind: "module", subjects: [subject], childTests: [], unitTargets: [], testTdds: [],
    requiredRuns: [{ id: run, scenario: null }],
  });
  const topCoverage = moduleCoverage(topTest, topResponsibility, "governance_top");
  if (withProviders) {
    const graph = emptyGraph();
    graph.add = [{ src: GOVERNANCE_E2_PRD, dst: topRoot, rel: "derives" }];
    graph.nodes.set = [node(topRoot, topFile, "fsd", null, "root"),
      node(topResponsibility, topFile, "fsd", topRoot, "responsibility"), node(topTest, topFile, "fsd", topRoot, "test")];
    graph.artifactBindings.set = [{ owner: topTest, target: "tests/governance-top.module.test.cjs" }];
    graph.testCoverage.set = [topCoverage];
    await governanceFlowApply({ fixture, layer: "fsd", scope: { kind: "fsd", file: topFile, parent: GOVERNANCE_E2_PRD },
      changes: { graph, decisions: [
        governanceFlowAdd(topRoot, topFile, governanceE2FsdChunk(topRoot, "Top module", "定义治理模块的范围。"), null),
        governanceFlowAdd(topResponsibility, topFile,
          governanceE2FsdChunk(topResponsibility, "Top responsibility", "委托治理模块核实输入来源。"), topRoot),
        governanceFlowAdd(topTest, topFile, governanceE2FsdChunk(topTest, "Top TEST", "验证治理模块的对外结果。"), topResponsibility),
      ] } });
  }
  const providers = withProviders ? [provider, alternateProvider] : [];
  const parentCoverage = moduleCoverage(parentTest, parentResponsibility, "governance_parent");
  parentCoverage.subjects.push(...providers);
  const parentGraph = emptyGraph();
  parentGraph.add = [{ src: parentScope.parent, dst: parentRoot,
    rel: parentScope.kind === "decompose" ? "decomposes" : "derives" }];
  if (withProviders) {
    parentGraph.add.push({ src: parentResponsibility, dst: provider, rel: "depends_on" });
    parentGraph.dependencyUses.set = [governanceProviderUse(parentResponsibility, provider)];
    parentGraph.interfaceExports.set = providers.flatMap((boundary) => ["SourceValue", "readSource", "readAudit"].map((symbol) =>
      ({ boundary, symbol, definition: boundary, implementation: boundary })));
  }
  parentGraph.artifactBindings.set = [{ owner: parentTest, target: GOVERNANCE_E2_TEST_TARGET }];
  parentGraph.testCoverage.set = withProviders
    ? [parentCoverage, { ...topCoverage, childTests: [parentTest] }]
    : [parentCoverage];
  parentGraph.nodes.set = [
    node(parentRoot, parentScope.file, "fsd", null, "root"),
    node(parentResponsibility, parentScope.file, "fsd", parentRoot, "responsibility"),
    ...providers.map((provider) => node(provider, parentScope.file, "fsd", parentRoot, "responsibility")),
    node(parentTest, parentScope.file, "fsd", parentRoot, "test"),
  ];
  await governanceFlowApply({ fixture, layer: "fsd", scope: parentScope, changes: { graph: parentGraph, decisions: [
    governanceFlowAdd(parentRoot, parentScope.file, governanceE2FsdChunk(parentRoot, "Parent module", "协调治理子模块。"), null),
    governanceFlowAdd(parentResponsibility, parentScope.file,
      governanceE2FsdChunk(parentResponsibility, "engine responsibility", "要求子模块核对候选输入的来源。"), parentRoot),
    ...providers.map((provider, index) => governanceFlowAdd(provider, parentScope.file,
      governanceProviderChunk(provider), providers[index - 1] ?? parentResponsibility)),
    governanceFlowAdd(parentTest, parentScope.file,
      governanceE2FsdChunk(parentTest, "Parent module TEST", "验证父模块实际协调结果。"), providers.at(-1) ?? parentResponsibility),
  ] } });
  const childTest = `${childRoot}:TEST`;
  const childGraph = emptyGraph();
  childGraph.add = [{ src: childScope.parent, dst: childScope.childRoot, rel: "decomposes" }];
  childGraph.artifactBindings.set = [{ owner: childTest, target: "tests/governance-engine.module.test.cjs" }];
  childGraph.testCoverage.set = [
    moduleCoverage(childTest, childResponsibility, "governance_child"),
    { ...parentCoverage, childTests: [childTest] },
  ];
  childGraph.nodes.set = [
    node(childScope.childRoot, childScope.file, "fsd", null, "root"),
    node(childResponsibility, childScope.file, "fsd", childScope.childRoot, "responsibility"),
    node(childTest, childScope.file, "fsd", childScope.childRoot, "test"),
  ];
  await governanceFlowApply({ fixture, layer: "fsd", scope: childScope, changes: { graph: childGraph, decisions: [
    governanceFlowAdd(childScope.childRoot, childScope.file, governanceE2FsdChunk(childScope.childRoot, "Child module", "分解来源核对。"), null),
    governanceFlowAdd(childResponsibility, childScope.file,
      governanceE2FsdChunk(childResponsibility, "Validation responsibility", "核实候选输入的来源。"), childScope.childRoot),
    governanceFlowAdd(childTest, childScope.file, governanceE2FsdChunk(childTest, "Child module TEST", "验证真实来源和缺失来源。"), childResponsibility),
  ] } });
  // The child creates its TEST before the parent can accept the completed coverage.
  if (withProviders) {
    expect((await governanceFlowEdit({ fixture, layer: "fsd", scope: { kind: "fsd", file: topFile, parent: GOVERNANCE_E2_PRD } })).applied.changed)
      .toEqual([]);
  }
  expect((await governanceFlowEdit({ fixture, layer: "fsd", scope: parentScope })).applied.changed).toEqual([]);
  const review = withProviders ? governanceE2Submission(await governanceE2ReviewContext(fixture)) : undefined;
  const confirmed = governanceE2Data(await confirmLayer({ project, layer: "fsd", ...(review === undefined ? {} : { review }) }),
    "confirm the real parent and child FSDs");
  expect(confirmed.phase).toBe("fsd-confirm");

  const capture = governanceE2Data(await readLayerWorkingState({ project, version }), "read the original FSD acceptances");
  const parent = capture?.state.acceptedFiles.find(({ file }) => file === parentScope.file);
  const child = capture?.state.acceptedFiles.find(({ file }) => file === childScope.file);
  const upstream = parent?.confirmationSources?.find(({ source, target }) =>
    source === GOVERNANCE_E2_REQUIREMENT && target === childScope.parent);
  const snapshot = await governanceFlowSnapshot(fixture);
  const parentBatch = snapshot.history?.batches.find(({ changes }) => changes.decisions.some(({ id, action }) =>
    id === childScope.parent && action === "add"));
  if (capture === null || parentBatch === undefined || child?.batchId == null || upstream === undefined) {
    throw new Error("Expected actual accepted parent and child batches and the parent responsibility source");
  }
  const inherited = { confirmationId: upstream.confirmationId, source: upstream.source, parentBatchId: parentBatch.id };
  expect(child.confirmationSources).toEqual(expect.arrayContaining(
    [childScope.childRoot, childResponsibility].map((target) => ({ ...inherited, target })),
  ));
  return { fixture, parentScope, childScope, childResponsibility, provider, alternateProvider, inherited,
    childBatchId: child.batchId, epoch: capture.state.epochs.fsd };
}

async function governanceReopenedProviderFixture() {
  const nested = await governanceNestedFsdFixture(true);
  const { project } = nested.fixture;
  const original = await governanceFlowSnapshot(nested.fixture);
  expect(original.semantic.graphSchema).toBe("ait-specgraph/2");
  expect(original.semantic.dependencyUses).toContainEqual(governanceProviderUse(nested.childScope.parent, nested.provider));
  expect(governanceE2Data(await reopenLayer({ project, layer: "fsd" }), "reopen FSD with an accepted named dependency").phase)
    .toBe("fsd-creating");
  return { ...nested, original };
}

async function governanceExpectBlockedChild(
  nested: Awaited<ReturnType<typeof governanceReopenedProviderFixture>>,
): Promise<Protocol.Issue[]> {
  const { fixture, childScope, childResponsibility, original, inherited } = nested;
  const { project } = fixture;
  const current = await governanceFlowSnapshot(fixture);
  expect(current.semantic.documents.find(({ file }) => file === childScope.file))
    .toEqual(original.semantic.documents.find(({ file }) => file === childScope.file));
  const review = governanceE2Submission(await governanceE2ReviewContext(fixture));
  const before = treeSnapshot(project.cwd);
  const gate = governanceE2Data(await governanceE2Gate(fixture, "fsd", review), "check retained child acceptance against changed inputs");
  expect(gate.passed).toBe(false);
  const issues = gate.issues.filter(({ code, field, file }) =>
    code === "IMPACT_PENDING" && field === "confirmationSources" && file === childScope.file);
  for (const chunk of [childScope.childRoot, childResponsibility]) {
    expect(issues).toContainEqual(expect.objectContaining({ chunk, severity: "block",
      message: expect.stringContaining("parent responsibility " + childScope.parent + " in batch " + inherited.parentBatchId) }));
  }
  const rejected = governanceE2Failure(await confirmLayer({ project, layer: "fsd", review }), "SPEC_INVALID");
  expect(rejected.details).toMatchObject({ effect: "none", issues: expect.arrayContaining(issues) });
  expect(treeSnapshot(project.cwd)).toEqual(before);
  return gate.issues;
}

describe("quality_governance_tests", () => {
  it("collects both E2 groups without disabled modifiers", () => {
    const source = fs.readFileSync(new URL(import.meta.url), "utf8");
    expect(source).toContain('describe("quality_governance_tests"');
    expect(source).toContain('describe("unit_governance"');
    const unitSuite = source.match(/^describe\("unit_governance", \(\) => \{[\s\S]*?^\}\);/m)?.[0];
    expect(unitSuite?.match(/^ {2,4}it\(/gm)).toHaveLength(17);
    for (const modifier of ["only", "skip", "todo"]) {
      expect(source).not.toContain(`.${modifier}(`);
      expect(source).not.toContain(`.${modifier}.`);
    }
  });

  it("rejects a populated codec baseline with no producing version without writing", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    const baseline = await governanceE2InstallBaseline(fixture);
    expect(baseline.semantic.documents).toHaveLength(4);
    const before = treeSnapshot(fixture.project.cwd);
    const failure = governanceE2Failure(await openVersion({ project: fixture.project, version: fixture.version }), "SOURCE_MISSING");
    expect(failure.error).toContain("The populated baseline has no document repository commit");
    expect(failure.details?.effect).toBe("none");
    expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
  });

  it("opens a complete codec-backed baseline from its real merge before validating it", { timeout: 90_000 }, async () => {
    const fixture = await governanceE2Fixture();
    const current = governanceE2Data(await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "version", id: fixture.version },
    }), "read quality governance snapshot");
    expect(current.policy).toMatchObject({
      profile: "spec-evolution/1",
      strictCore: true,
      configuredPolicy: {
        generationReceipts: "report",
        targetFileExistence: "warn",
        derivesResidue: "warn",
      },
    });
    expect(current.storage.entries.filter((entry) => entry.key.role === "document" && entry.state === "loaded"))
      .toHaveLength(4);
    expect(current.history).toBeNull();
    const report = governanceE2Data(validateSpec({
      snapshot: current.semantic,
      validation: {
        stage: "tdd",
        required: governanceE2Required(current.semantic, "tdd"),
        pendingAllowed: false,
        policy: current.policy,
      },
    }), "validate quality governance snapshot");
    expect(report.passed, JSON.stringify(report.issues)).toBe(true);
    const before = treeSnapshot(fixture.project.cwd);
    const prd = governanceE2Data(await evaluateLayerGovernance({
      project: fixture.project,
      version: fixture.version,
      stage: "prd",
      required: governanceE2Required(current.semantic, "prd"),
      pendingAllowed: true,
    }), "run read-only PRD governance");
    expect(prd.passed, JSON.stringify(prd.issues)).toBe(true);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
  });
});

describe("unit_governance", () => {
  it("rejects malformed ordinary layer-gate inputs without reading project state", async () => {
    const cwd = temporaryRoot("ait-governance-input-");
    const project = { cwd, docsRoot: path.join(cwd, "project-docs", "docs"), metaRoot: path.join(cwd, "project-docs", ".meta") };
    fs.mkdirSync(project.docsRoot, { recursive: true });
    fs.mkdirSync(project.metaRoot, { recursive: true });
    fs.writeFileSync(path.join(cwd, "sentinel.bin"), Buffer.from([0, 255, 10, 13, 128]));
    const base = { project, version: GOVERNANCE_E2_VERSION, stage: "prd" as const, required: [GOVERNANCE_E2_PRD], pendingAllowed: true };
    const before = treeSnapshot(cwd);
    const inputs: unknown[] = [null, {},
      { ...base, required: [""] }, { ...base, required: [GOVERNANCE_E2_PRD, GOVERNANCE_E2_PRD] }];
    for (const input of inputs) {
      const result = await evaluateLayerGovernance(input as Parameters<typeof evaluateLayerGovernance>[0]);
      expect(result).toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
      expect(treeSnapshot(cwd)).toEqual(before);
    }
  });

  it("keeps ordinary layer-gate inputs and repeated reports compatible", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    await governanceE2OpenFirst(fixture);
    const current = governanceE2Data(await readMutationSnapshot({
      project: fixture.project, version: { kind: "version", id: fixture.version },
    }), "read ordinary layer-gate input source");
    const ordinary: Parameters<typeof evaluateLayerGovernance>[0] = {
      project: { ...fixture.project }, version: fixture.version, stage: "prd",
      required: governanceE2Required(current.semantic, "prd"), pendingAllowed: true,
    };
    const original = JSON.stringify(ordinary), before = treeSnapshot(fixture.project.cwd);
    const first = governanceE2Data(await evaluateLayerGovernance(ordinary), "ordinary layer-gate input");
    const second = governanceE2Data(await evaluateLayerGovernance(structuredClone(ordinary)), "equivalent ordinary layer-gate input");
    expect(first.passed, JSON.stringify(first.issues)).toBe(true);
    expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(second).toEqual(first);
    const emptyRequired = governanceE2Data(await evaluateLayerGovernance({ ...ordinary, required: [] }), "ordinary empty required array");
    expect(emptyRequired.passed, JSON.stringify(emptyRequired.issues)).toBe(true);
    expect(JSON.stringify(ordinary)).toBe(original);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
  });

  it("admits only the selected confirmed owner and reads its exact needed sources", { timeout: 60_000 }, async () => {
    const { fixture, otherFile, otherTarget, unitTarget } = await governanceDirectFixture();
    const { project, version } = fixture;
    const current = await governanceFlowSnapshot(fixture);
    expect(current.semantic.graphSchema).toBe("ait-specgraph/2");
    const gate = (owner: Protocol.ChunkId) => evaluateLayerGovernance({ project, version, stage: "tdd",
      required: [owner], pendingAllowed: false });
    const deliver = (owner: Protocol.ChunkId) => prepareGeneration({ project, owner, output: "memory" });
    const beforeConfirm = treeSnapshot(project.cwd);
    governanceE2Failure(await deliver(GOVERNANCE_E2_IMPL), "TDD_NOT_CONFIRMED");
    expect(treeSnapshot(project.cwd)).toEqual(beforeConfirm);

    // Add the second physical observation that a migration capture carries beside the current document.
    const workingPath = `${current.storage.layout.view.documentsRoot}/${GOVERNANCE_E2_IMPL_FILE}`;
    const workingSource = current.storage.entries.find((entry) => entry.path === workingPath);
    if (workingSource?.state !== "loaded") throw new Error("missing the current TDD origin");
    const priorSource: Specs.StorageEntry = {
      ...workingSource,
      path: `project-docs/versions/${GOVERNANCE_E2_BASELINE}/${GOVERNANCE_E2_IMPL_FILE}`,
      key: { role: "document", file: GOVERNANCE_E2_IMPL_FILE, version: { kind: "version", id: GOVERNANCE_E2_BASELINE } },
      bytes: workingSource.bytes.slice(),
    };
    const request = { project, version, stage: "tdd" as const,
      required: governanceE2Required(current.semantic, "tdd"), pendingAllowed: false };
    const ordinary = governanceE2Data(await evaluateLayerGovernance(request, { current }), "project the current TDD for confirmation");
    expect(ordinary.passed, JSON.stringify(ordinary.issues)).toBe(true);
    const overlapping = { ...current, storage: { ...current.storage, entries: [priorSource, ...current.storage.entries] } };
    const projected = vi.spyOn(interfaceReviewFacts, "readInterfaceReviewFacts");
    try {
      expect(governanceE2Data(await evaluateLayerGovernance(request, { current: overlapping }),
        "project a byte-identical historical observation and its current TDD")).toEqual(ordinary);
      const view = projected.mock.calls.at(-1)?.[0].snapshot;
      if (view === undefined || !("origins" in view)) throw new Error("missing the indexed review projection");
      expect(view.origins.filter(({ file }) => file === GOVERNANCE_E2_IMPL_FILE)).toEqual([
        { file: GOVERNANCE_E2_IMPL_FILE, path: workingPath },
      ]);
      expect(view.physical).toEqual(expect.arrayContaining([workingPath, priorSource.path].map((path) => ({
        path, before: { state: "loaded", sha256: workingSource.sha256 },
      }))));
    } finally {
      projected.mockRestore();
    }
    expect(treeSnapshot(project.cwd)).toEqual(beforeConfirm);

    const unreadableArtifact = governanceE2TargetPath(fixture, otherTarget);
    fs.mkdirSync(unreadableArtifact, { recursive: true });
    const beforeBlocked = treeSnapshot(project.cwd);
    const blocked = governanceE2Failure(await confirmLayer({ project, layer: "tdd" }), "SPEC_INVALID");
    expect(blocked.details?.issues).toContainEqual(expect.objectContaining({ code: "READ_FAILED", file: otherTarget, severity: "block" }));
    expect(treeSnapshot(project.cwd)).toEqual(beforeBlocked);
    fs.rmdirSync(unreadableArtifact);
    expect(governanceE2Data(await confirmLayer({ project, layer: "tdd" }), "confirm all direct-governance designs").phase)
      .toBe("tdd-confirm");

    const missingOwner = `${GOVERNANCE_E2_IMPL}_absent`;
    for (const result of [await gate(missingOwner), await deliver(missingOwner)] as Protocol.Result<unknown>[]) {
      const absent = governanceE2Failure(result, "SOURCE_MISSING");
      expect(absent.details?.issues).toContainEqual(expect.objectContaining({ chunk: missingOwner }));
    }
    const fsdPath = governanceE2DocumentPath(current, GOVERNANCE_E2_FSD_FILE);
    const tddPath = governanceE2DocumentPath(current, GOVERNANCE_E2_IMPL_FILE);
    const otherPath = governanceE2DocumentPath(current, otherFile);
    const fsdDocument = current.semantic.documents.find(({ file }) => file === GOVERNANCE_E2_FSD_FILE);
    const expected = fsdDocument?.chunks.find(({ id }) => id === GOVERNANCE_E2_RESPONSIBILITY);
    if (expected === undefined) throw new Error("missing the real FSD responsibility range");

    const fullReads: string[] = [];
    const opened: string[] = [];
    const ranges: Array<{ file: string; start: number; end: number }> = [];
    const observed = new Set([fsdPath, tddPath, otherPath]);
    const readFile = fs.promises.readFile;
    const readSpy = vi.spyOn(fs.promises, "readFile").mockImplementation((...args) => {
      const [file] = args;
      if (typeof file === "string" && observed.has(file)) fullReads.push(file);
      return readFile(...args);
    });
    const openFile = fs.promises.open;
    const openSpy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await openFile(...args);
      const [file] = args;
      if (typeof file === "string" && observed.has(file)) opened.push(file);
      if (file === fsdPath) {
        const read = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementation(async (...readArgs) => {
          const result = await Reflect.apply(read, handle, readArgs) as Awaited<ReturnType<typeof read>>;
          const start = (readArgs as readonly unknown[])[3];
          if (typeof start === "number") ranges.push({ file, start, end: start + result.bytesRead });
          return result;
        });
      }
      return handle;
    });
    try {
      const admitted = governanceE2Data(await gate(GOVERNANCE_E2_IMPL), "evaluate the selected confirmed root");
      expect(admitted.passed, JSON.stringify(admitted.issues)).toBe(true);
    } finally {
      openSpy.mockRestore();
      readSpy.mockRestore();
    }
    expect(fullReads).toContain(tddPath);
    expect(fullReads).not.toContain(fsdPath);
    expect(fullReads).not.toContain(otherPath);
    expect(opened).not.toContain(otherPath);
    expect(ranges).toContainEqual({ file: fsdPath, start: expected.startByte, end: expected.endByte });
    expect(ranges.every(({ start, end }) => start >= expected.startByte && end <= expected.endByte)).toBe(true);

    const prepared = governanceE2Data(await deliver(GOVERNANCE_E2_IMPL), "deliver the selected confirmed file");
    expect(prepared).toMatchObject({ mode: "prepare", delivery: { record: {
      owner: GOVERNANCE_E2_IMPL, ownerFile: GOVERNANCE_E2_IMPL_FILE, target: GOVERNANCE_E2_IMPL_TARGET,
    } } });

    for (const [owner, target] of [[GOVERNANCE_E2_IMPL_TEST, unitTarget], [GOVERNANCE_E2_MODULE_TEST, GOVERNANCE_E2_TEST_TARGET]] as const) {
      expect(governanceE2Data(await deliver(owner), `deliver direct TEST ${owner}`)).toMatchObject({
        mode: "prepare", delivery: { record: { owner, target } },
      });
    }

    const otherBytes = fs.readFileSync(otherPath);
    fs.appendFileSync(otherPath, "\nInvalid unselected specification bytes.\n");
    const independent = governanceE2Data(await gate(GOVERNANCE_E2_IMPL), "ignore corrupt unselected body for generation");
    expect(independent.passed, JSON.stringify(independent.issues)).toBe(true);
    const full = governanceE2Failure(await readSpecSnapshot({ project, version: { kind: "version", id: version } }), "SOURCE_INVALID");
    expect(full.details?.issues).toContainEqual(expect.objectContaining({ file: otherFile }));
    fs.writeFileSync(otherPath, otherBytes);

    const fsdBytes = fs.readFileSync(fsdPath);
    const damaged = Buffer.from(fsdBytes);
    damaged[expected.startByte] = damaged[expected.startByte]! ^ 1;
    fs.writeFileSync(fsdPath, damaged);
    const beforeStale = treeSnapshot(project.cwd);
    for (const result of [await gate(GOVERNANCE_E2_IMPL), await deliver(GOVERNANCE_E2_IMPL)] as Protocol.Result<unknown>[]) {
      const stale = governanceE2Failure(result, "SOURCE_INVALID");
      expect(stale.details?.issues).toContainEqual(expect.objectContaining({ file: GOVERNANCE_E2_FSD_FILE, chunk: GOVERNANCE_E2_RESPONSIBILITY }));
    }
    expect(treeSnapshot(project.cwd)).toEqual(beforeStale);
  });

  describe("dedicated providers", () => {
    let fixture: GovernanceE2Fixture;

    beforeEach(async () => {
      fixture = await governanceE2CreateProject(false);
    }, 30_000);

    it("rejects codegen and final until their real generation and acceptance providers exist", { timeout: 15_000 }, async () => {
      const before = treeSnapshot(fixture.project.cwd);
      for (const stage of ["codegen", "final"] as const) {
        const result = await evaluateLayerGovernance({
          project: fixture.project,
          version: fixture.version,
          stage,
          required: [],
          pendingAllowed: false,
        } as unknown as Parameters<typeof evaluateLayerGovernance>[0]);
        const failure = governanceE2Failure(result, "USAGE_ERROR");
        expect(failure.error).toContain("dedicated providers");
        expect(failure.details?.effect).toBe("none");
        expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
      }
    });
  });

  it("keeps strict core violations blocking under legacy warn and report policy facts", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    await governanceE2OpenFirst(fixture);
    const current = governanceE2Data(await readMutationSnapshot({
      project: fixture.project,
      version: { kind: "version", id: fixture.version },
    }), "read strict governance snapshot");
    expect(current.policy).toMatchObject({
      strictCore: true,
      configuredPolicy: {
        generationReceipts: "report",
        targetFileExistence: "warn",
        derivesResidue: "warn",
      },
    });
    const validation = governanceE2Data(validateSpec({
      snapshot: current.semantic,
      validation: {
        stage: "prd",
        required: ["[PRD]-missing_required"],
        pendingAllowed: true,
        policy: current.policy,
      },
    }), "validate strict required source");
    expect(validation.passed).toBe(false);
    expect(validation.issues).toContainEqual(expect.objectContaining({
      code: "REQUIRED_INVALID",
      severity: "block",
    }));
    const gate = governanceE2Data(await evaluateLayerGovernance({
      project: fixture.project,
      version: fixture.version,
      stage: "prd",
      required: ["[PRD]-missing_required"],
      pendingAllowed: true,
    }), "run strict required governance");
    expect(gate.passed).toBe(false);
    expect(gate.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "REQUIRED_INVALID", severity: "block" }),
    ]));
  });

  it("requires real review evidence, rejects a fresh blocked conclusion, and accepts a complete inline FSD review", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    await governanceE2OpenFirst(fixture);
    const context = await governanceE2ReviewContext(fixture);
    expect(context.targets.length).toBeGreaterThan(0);
    const before = treeSnapshot(fixture.project.cwd);
    const missing = governanceE2Data(await governanceE2Gate(fixture, "fsd"), "run missing-review FSD governance");
    expect(missing.passed).toBe(false);
    expect(missing.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "INTERFACE_REVIEW_REQUIRED", severity: "block", field: "interfaceReview" }),
    ]));
    const missingConfirmation = governanceE2Failure(await confirmLayer({
      project: fixture.project, layer: "fsd",
    }), "INTERFACE_REVIEW_REQUIRED");
    expect(missingConfirmation.details?.issues).toContainEqual(expect.objectContaining({
      code: "INTERFACE_REVIEW_RECORD_MISSING", field: "existing",
      chunk: GOVERNANCE_E2_RESPONSIBILITY, severity: "block",
    }));
    expect(missingConfirmation.details?.effect).toBe("none");

    const blocked = governanceE2Submission(context, true);
    const blockedGate = governanceE2Data(
      await governanceE2Gate(fixture, "fsd", blocked),
      "run blocked inline FSD governance",
    );
    expect(blockedGate.passed).toBe(false);
    expect(blockedGate.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "INTERFACE_REVIEW_CONCLUSION_BLOCKED", severity: "block" }),
    ]));

    const valid = governanceE2Submission(context);
    const inline = governanceE2Data(
      await governanceE2Gate(fixture, "fsd", valid),
      "run valid inline FSD governance",
    );
    expect(inline.passed, JSON.stringify(inline.issues)).toBe(true);
    expect(governanceE2Data(await readInterfaceReviewRecords({
      project: fixture.project,
      version: fixture.version,
    }), "verify inline review remains read-only").records).toEqual([]);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(before);
  });

  it("reconfirms an unchanged reopened FSD through governance without replacing its invalidated review payload", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    const design = await governanceE2OpenFirst(fixture);
    const context = await governanceE2ReviewContext(fixture);
    expect(context.targets.map((target) => target.target_chunk)).toEqual([GOVERNANCE_E2_RESPONSIBILITY]);
    const review = governanceE2Submission(context);
    review.items[0]!.checks[0]!.rationale = "本轮核对完整接口的入参、原始错误与返回契约。";
    const reviewed = governanceE2Data(await confirmLayer({
      project: fixture.project, layer: "fsd", review,
    }), "confirm FSD with its actual complete interface review");
    expect(reviewed.phase).toBe("fsd-confirm");
    expect(reviewed.interfaceReview).toMatchObject({
      state: "valid", required_targets: [GOVERNANCE_E2_RESPONSIBILITY], valid_targets: [GOVERNANCE_E2_RESPONSIBILITY],
    });
    const beforeReopen = await governanceFlowSnapshot(fixture);
    const original = governanceE2Data(await readRecords({
      project: fixture.project, version: fixture.version, kind: "review",
    }), "read the original confirmed review ledger");
    const originalSubmission = original.records.find(({ id }) => id === review.mutationId);
    if (originalSubmission === undefined) throw new Error("Missing the original interface review submission");
    expect(original.activeIds).toContain(review.mutationId);
    expect(original.invalidations).toEqual([]);
    expect(originalSubmission.payloadHash).toBe(governanceE2Sha256(originalSubmission.payload));
    const saved = governanceE2Data(await readInterfaceReviewRecords({
      project: fixture.project, version: fixture.version,
    }), "read the original confirmed review projection");
    expect(saved.records).toHaveLength(1);

    const reopened = governanceE2Data(await reopenLayer({
      project: fixture.project, layer: "fsd",
    }), "reopen the reviewed FSD through the real lifecycle");
    expect(reopened.phase).toBe("fsd-creating");
    expect(reopened.invalidated.evidenceIds).toContain(review.mutationId);
    expect((await governanceFlowSnapshot(fixture)).semantic).toEqual(beforeReopen.semantic);
    const invalidated = governanceE2Data(await readRecords({
      project: fixture.project, version: fixture.version, kind: "review",
    }), "read the physical review invalidation after reopen");
    expect(invalidated.records).toEqual(original.records);
    expect(invalidated.activeIds).toEqual([]);
    expect(invalidated.invalidations).toEqual([expect.objectContaining({
      kind: "review", recordIds: expect.arrayContaining([review.mutationId]), reason: "Layer fsd was reopened.",
    })]);
    const reviewDirectory = path.dirname(governanceE2TargetPath(fixture, invalidated.index.path));
    const invalidatedReviewFiles = treeSnapshot(reviewDirectory);
    const openTree = treeSnapshot(fixture.project.cwd);
    expect(governanceE2Data(await readInterfaceReviewRecords({
      project: fixture.project, version: fixture.version,
    }), "plain read keeps the open phase physically inactive").records).toEqual([]);
    const blocked = governanceE2Data(await governanceE2Gate(fixture, "fsd", governanceE2Submission(context, true)),
      "a fresh blocked review still rejects unchanged reopened sources");
    expect(blocked.passed).toBe(false);
    expect(blocked.issues).toContainEqual(expect.objectContaining({
      code: "INTERFACE_REVIEW_CONCLUSION_BLOCKED", severity: "block",
    }));
    const gate = governanceE2Data(await governanceE2Gate(fixture, "fsd"),
      "governance qualifies the original review using its actual snapshot");
    expect(gate.passed, JSON.stringify(gate.issues)).toBe(true);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(openTree);

    const assemble = vi.spyOn(discussionInput, "prepareDiscussionInput");
    const impacts = vi.spyOn(specQueries, "queryImpact");
    const rebuildReview = vi.spyOn(interfaceReviewFacts, "buildInterfaceReviewContext");
    const reconfirmed = await (async () => {
      try {
        const confirmed = governanceE2Data(await confirmLayer({
          project: fixture.project, layer: "fsd",
        }), "reconfirm unchanged FSD without a replacement review submission");
        expect(assemble).not.toHaveBeenCalled();
        expect(impacts).not.toHaveBeenCalled();
        expect(rebuildReview).not.toHaveBeenCalled();
        return confirmed;
      } finally {
        assemble.mockRestore();
        impacts.mockRestore();
        rebuildReview.mockRestore();
      }
    })();
    expect(reconfirmed.phase).toBe("fsd-confirm");
    expect(reconfirmed.interfaceReview).toMatchObject({
      state: "valid", request_fingerprint: context.request_fingerprint,
      required_targets: [GOVERNANCE_E2_RESPONSIBILITY], valid_targets: [GOVERNANCE_E2_RESPONSIBILITY],
    });
    const confirmedTree = treeSnapshot(fixture.project.cwd);
    expect(governanceE2Data(await readInterfaceReviewRecords({
      project: fixture.project, version: fixture.version,
    }), "ordinary reads qualify the original review after FSD confirmation").records).toEqual(saved.records);
    const after = governanceE2Data(await readRecords({
      project: fixture.project, version: fixture.version, kind: "review",
    }), "read the unchanged payload and invalidation history after reconfirmation");
    expect(after.records.find(({ id }) => id === review.mutationId)).toEqual(originalSubmission);
    expect(after.records.filter(({ id }) => original.records.some((record) => record.id === id))).toEqual(original.records);
    expect(after.activeIds).not.toContain(review.mutationId);
    expect(after.invalidations).toEqual(invalidated.invalidations);
    const reviewFiles = treeSnapshot(reviewDirectory);
    for (const [file, bytes] of Object.entries(invalidatedReviewFiles)) {
      if (file !== path.basename(invalidated.index.path)) expect(reviewFiles[file]).toBe(bytes);
    }
    expect(treeSnapshot(fixture.project.cwd)).toEqual(confirmedTree);
    await governanceE2ApplyTdd(fixture, design);
    const tddTree = treeSnapshot(fixture.project.cwd);
    const tddGate = governanceE2Data(await governanceE2Gate(fixture, "tdd"), "TDD governance consumes the qualified original review");
    expect(tddGate.passed, JSON.stringify(tddGate.issues)).toBe(true);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(tddTree);
  });

  it("reconfirms a reopened child FSD from its unchanged accepted parent responsibility", { timeout: 30_000 }, async () => {
    const { fixture, inherited, epoch } = await governanceNestedFsdFixture();
    const { project, version } = fixture;
    const original = await governanceFlowSnapshot(fixture);
    expect(original.semantic.graphSchema).toBe("ait-specgraph/2");
    expect(governanceE2Data(await reopenLayer({ project, layer: "fsd" }), "reopen the ordinary FSD").phase).toBe("fsd-creating");
    const reopened = governanceE2Data(await readLayerWorkingState({ project, version }), "read the reopened acceptance epoch");
    expect(reopened?.state.epochs.fsd).toBeGreaterThan(epoch);
    expect(reopened?.state.acceptedFiles.find(({ file }) => file === GOVERNANCE_CHILD_FILE)?.confirmationSources)
      .toContainEqual({ ...inherited, target: GOVERNANCE_CHILD_RESPONSIBILITY });
    const beforeGate = treeSnapshot(project.cwd);
    const gate = governanceE2Data(await governanceE2Gate(fixture, "fsd"), "read the reopened child FSD governance");
    expect(gate.passed, JSON.stringify(gate.issues)).toBe(true);
    expect(gate.issues.filter(({ code, file }) => code === "IMPACT_PENDING" && file === GOVERNANCE_CHILD_FILE)).toEqual([]);
    expect(governanceE2Data(await governanceE2Gate(fixture, "fsd"), "repeat the same read-only FSD gate")).toEqual(gate);
    expect(treeSnapshot(project.cwd)).toEqual(beforeGate);

    const confirmed = governanceE2Data(await confirmLayer({ project, layer: "fsd" }), "reconfirm the parent and child without another decision");
    expect(confirmed.phase).toBe("fsd-confirm");
    expect(confirmed.confirmedChunks).toContain(GOVERNANCE_CHILD_RESPONSIBILITY);
    const after = await governanceFlowSnapshot(fixture);
    expect(after.semantic).toEqual(original.semantic);
    expect(after.history).toEqual(original.history);
  });

  it("reuses a reopened child FSD after an independent clause of its provider changes", { timeout: 30_000 }, async () => {
    const { fixture, parentScope, childScope, childResponsibility, provider, original, inherited } = await governanceReopenedProviderFixture();
    const { project, version } = fixture;
    const edited = await governanceFlowEdit({ fixture, layer: "fsd", scope: parentScope, modifications: {
      [provider]: governanceProviderChunk(provider,
        GOVERNANCE_PROVIDER_INTERFACE.replace("readAudit(): boolean", "readAudit(): string")),
    } });
    expect(edited.applied.changed).toEqual([provider]);
    const revised = await governanceFlowSnapshot(fixture);
    const contractHash = (snapshot: Specs.MutationSnapshot) => snapshot.semantic.interfaceExports.find(({ boundary, symbol }) =>
      boundary === provider && symbol === "readSource")?.contractSha256;
    expect(contractHash(original)).toBeDefined();
    expect(contractHash(revised)).toBeDefined();
    expect(contractHash(revised)).not.toBe(contractHash(original));
    const review = governanceE2Submission(await governanceE2ReviewContext(fixture));
    const beforeGate = treeSnapshot(project.cwd);
    const gate = governanceE2Data(await governanceE2Gate(fixture, "fsd", review), "check the untouched child against the independent clause change");
    expect(gate.issues.filter(({ code, file, chunk }) => code === "IMPACT_PENDING" &&
      (file === childScope.file || chunk === childScope.parent))).toEqual([]);
    expect(treeSnapshot(project.cwd)).toEqual(beforeGate);

    expect((await governanceFlowEdit({ fixture, layer: "fsd", scope: parentScope })).applied.changed).toEqual([]);
    const retainedReview = governanceE2Submission(await governanceE2ReviewContext(fixture));
    const confirmed = governanceE2Data(await confirmLayer({ project, layer: "fsd", review: retainedReview }),
      "confirm without reapplying the child design");
    expect(confirmed.phase).toBe("fsd-confirm");
    expect(confirmed.confirmedChunks).toContain(childResponsibility);
    const confirmedState = governanceE2Data(await readLayerWorkingState({ project, version }), "read the retained child origin");
    expect(confirmedState?.state.acceptedFiles.find(({ file }) => file === childScope.file)?.confirmationSources)
      .toContainEqual({ ...inherited, target: childResponsibility });
    const after = await governanceFlowSnapshot(fixture);
    expect(after.semantic.documents.find(({ file }) => file === childScope.file))
      .toEqual(original.semantic.documents.find(({ file }) => file === childScope.file));
  });

  it("blocks reopening confirmation after a consumed FSD contract changes", { timeout: 30_000 }, async () => {
    const nested = await governanceReopenedProviderFixture();
    const { fixture, parentScope, childScope, provider } = nested;
    const edited = await governanceFlowEdit({ fixture, layer: "fsd", scope: parentScope, modifications: {
      [provider]: governanceProviderChunk(provider,
        GOVERNANCE_PROVIDER_INTERFACE.replace("readSource(input: SourceValue): boolean", "readSource(input: SourceValue): string")),
    } });
    expect(edited.applied.changed).toEqual([provider]);
    const issues = await governanceExpectBlockedChild(nested);
    expect(issues).toContainEqual(expect.objectContaining({ code: "IMPACT_PENDING", severity: "block",
      file: parentScope.file, chunk: childScope.parent,
      message: expect.stringContaining("contract source " + provider) }));
  });

  it("blocks reopening confirmation after a necessary FSD contract type changes", { timeout: 30_000 }, async () => {
    const nested = await governanceReopenedProviderFixture();
    const { fixture, parentScope, childScope, provider } = nested;
    const edited = await governanceFlowEdit({ fixture, layer: "fsd", scope: parentScope, modifications: {
      [provider]: governanceProviderChunk(provider,
        GOVERNANCE_PROVIDER_INTERFACE.replace("value: string", "value: number")),
    } });
    expect(edited.applied.changed).toEqual([provider]);
    const issues = await governanceExpectBlockedChild(nested);
    expect(issues).toContainEqual(expect.objectContaining({ code: "IMPACT_PENDING", severity: "block",
      file: parentScope.file, chunk: childScope.parent,
      message: expect.stringContaining("contract source " + provider) }));
  });

  it("blocks reopening confirmation when a dependency moves to an identical FSD contract", { timeout: 30_000 }, async () => {
    const nested = await governanceReopenedProviderFixture();
    const { fixture, parentScope, childScope, provider, alternateProvider, original } = nested;
    const graph = emptyGraph();
    graph.remove = [{ src: childScope.parent, dst: provider, rel: "depends_on" }];
    graph.add = [{ src: childScope.parent, dst: alternateProvider, rel: "depends_on" }];
    graph.dependencyUses.remove = [{ consumer: childScope.parent, provider: provider, symbol: "readSource" }];
    graph.dependencyUses.set = [governanceProviderUse(childScope.parent, alternateProvider)];
    await governanceFlowEdit({ fixture, layer: "fsd", scope: parentScope, graph });
    const revised = await governanceFlowSnapshot(fixture);
    expect(revised.semantic.documents).toEqual(original.semantic.documents);
    expect(revised.semantic.interfaceExports).toEqual(original.semantic.interfaceExports);
    expect(revised.semantic.dependencyUses).toEqual([governanceProviderUse(childScope.parent, alternateProvider)]);
    await governanceExpectBlockedChild(nested);
  });

  it("blocks reopened FSD confirmation when its real parent responsibility changes", { timeout: 30_000 }, async () => {
    const { fixture, parentScope, childScope, inherited } = await governanceNestedFsdFixture();
    const { project } = fixture;
    const original = await governanceFlowSnapshot(fixture);
    await governanceConfirmRequirement(fixture, GOVERNANCE_E2_PRD_FILE, GOVERNANCE_E2_REQUIREMENT,
      governanceE2Requirement("拒绝缺少来源的候选输入并指出原因"));
    const edited = await governanceFlowEdit({ fixture, layer: "fsd", scope: parentScope, modifications: {
      [childScope.parent]: governanceE2FsdChunk(childScope.parent, "engine responsibility", "要求子模块拒绝缺少来源的候选输入并指出原因。"),
    } });
    expect(edited.applied.changed).toEqual([childScope.parent]);
    const current = await governanceFlowSnapshot(fixture);
    expect(current.semantic.documents.find(({ file }) => file === childScope.file))
      .toEqual(original.semantic.documents.find(({ file }) => file === childScope.file));

    const before = treeSnapshot(project.cwd);
    const gate = governanceE2Data(await governanceE2Gate(fixture, "fsd"), "check the child against its superseded parent decision");
    const childBlockers = gate.issues.filter(({ code, field, file }) =>
      code === "IMPACT_PENDING" && field === "confirmationSources" && file === childScope.file);
    expect(gate.passed).toBe(false);
    expect(childBlockers).toEqual(expect.arrayContaining([childScope.childRoot, GOVERNANCE_CHILD_RESPONSIBILITY].map((target) =>
      expect.objectContaining({ chunk: target, severity: "block",
        message: expect.stringContaining(`parent responsibility ${childScope.parent} in batch ${inherited.parentBatchId}`) }),
    )));
    const refused = governanceE2Failure(await confirmLayer({ project, layer: "fsd" }), "SPEC_INVALID");
    expect(refused.details).toMatchObject({ effect: "none", issues: expect.arrayContaining(childBlockers) });
    expect(treeSnapshot(project.cwd)).toEqual(before);
  });

  it("rejects reopened child FSD sources missing the parent acceptance or bound to the wrong batch", { timeout: 30_000 }, async () => {
    const { fixture, parentScope, childScope, inherited, childBatchId } = await governanceNestedFsdFixture();
    const { project, version } = fixture;
    expect(governanceE2Data(await reopenLayer({ project, layer: "fsd" }), "reopen the FSD before altering its fixture sources").phase)
      .toBe("fsd-creating");
    const capture = governanceE2Data(await readLayerWorkingState({ project, version }), "read the real reopened layer sources");
    if (capture === null) throw new Error("Expected the reopened FSD state");
    const parent = capture.state.acceptedFiles.find(({ file }) => file === parentScope.file);
    const child = capture.state.acceptedFiles.find(({ file }) => file === childScope.file);
    if (parent?.confirmationSources === undefined || child?.confirmationSources === undefined) {
      throw new Error("Expected recorded parent and child confirmation sources");
    }
    const correctOrigin = parent.confirmationSources.find(({ target, confirmationId, source }) =>
      target === childScope.parent && confirmationId === inherited.confirmationId && source === inherited.source);
    if (correctOrigin === undefined) throw new Error("Expected the original source on the actual parent responsibility");
    const remaining = parent.confirmationSources.filter((source) => source !== correctOrigin);
    const missingParent = { ...parent, confirmationSources: remaining,
      confirmationIds: [...new Set(remaining.map(({ confirmationId }) => confirmationId))] };
    const wrongBatch = { ...child, confirmationSources: child.confirmationSources.map((source) =>
      source.parentBatchId === inherited.parentBatchId ? { ...source, parentBatchId: childBatchId } : source) };
    const location = { file: childScope.file, field: "confirmationSources", severity: "block" };
    for (const changed of [missingParent, wrongBatch]) {
      const observed = governanceE2Data(await readLayerWorkingState({ project, version }), "read fixture state before replacing one binding");
      if (observed === null) throw new Error("Expected the fixture layer state");
      const updates = governanceE2Data(planLayerWorkingState({ project, capture: observed, state: {
        ...capture.state, acceptedFiles: capture.state.acceptedFiles.map((entry) => entry.file === changed.file ? changed : entry),
      } }), "prepare the fixture with one faulty source binding");
      await governanceE2CommitWrites({ writeSets: [updates], label: "install the isolated faulty FSD source binding" });
      const before = treeSnapshot(project.cwd);
      const gate = await governanceE2Gate(fixture, "fsd");
      const confirmation = await confirmLayer({ project, layer: "fsd" });
      if (changed === missingParent) {
        const report = governanceE2Data(gate, "check the child without the parent responsibility acceptance");
        const issue = expect.objectContaining({ ...location, code: "IMPACT_PENDING", chunk: GOVERNANCE_CHILD_RESPONSIBILITY,
          message: expect.stringContaining(childScope.parent) });
        expect(report.passed).toBe(false);
        expect(report.issues).toContainEqual(issue);
        expect(governanceE2Failure(confirmation, "SPEC_INVALID").details)
          .toMatchObject({ effect: "none", issues: expect.arrayContaining([issue]) });
      } else {
        const issue = expect.objectContaining({ ...location, code: "SOURCE_INVALID",
          message: expect.stringContaining("parent responsibility batch") });
        for (const result of [gate, confirmation] as Protocol.Result<unknown>[]) {
          const failure = governanceE2Failure(result, "SOURCE_INVALID");
          expect(failure.details).toMatchObject({ effect: "none", issues: [issue] });
          expect([childScope.childRoot, GOVERNANCE_CHILD_RESPONSIBILITY]).toContain(failure.details?.issues[0]?.chunk);
        }
      }
      expect(treeSnapshot(project.cwd)).toEqual(before);
    }
  });

  it("reads a real saved review for TDD, allows absent targets, and invalidates changed FSD review sources", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    const design = await governanceE2OpenFirst(fixture);
    const context = await governanceE2ReviewContext(fixture);
    expect(governanceE2Data(await confirmLayer({ project: fixture.project, layer: "fsd",
      review: governanceE2Submission(context),
    }), "persist current review through ordinary FSD confirmation").interfaceReview?.state).toBe("valid");
    await governanceE2ApplyTdd(fixture, design);
    const saved = governanceE2Data(await readInterfaceReviewRecords({
      project: fixture.project, version: fixture.version,
    }), "read saved review before design change");
    const evidence = governanceE2Data(await readRecords({
      project: fixture.project, version: fixture.version, kind: "review",
    }), "read original review evidence");

    const fsdGate = governanceE2Data(await governanceE2Gate(fixture, "fsd"), "run saved-review FSD governance");
    expect(fsdGate.passed, JSON.stringify(fsdGate.issues)).toBe(true);
    const tddGate = governanceE2Data(await governanceE2Gate(fixture, "tdd"), "run absent-target TDD governance");
    expect(tddGate.passed, JSON.stringify(tddGate.issues)).toBe(true);
    expect(fs.existsSync(governanceE2TargetPath(fixture, GOVERNANCE_E2_IMPL_TARGET))).toBe(false);
    expect(fs.existsSync(governanceE2TargetPath(fixture, GOVERNANCE_E2_TEST_TARGET))).toBe(false);

    governanceE2Data(await reopenLayer({ project: fixture.project, layer: "fsd" }), "reopen the actual saved FSD review");
    await governanceE2EditEngine(fixture, "同时核对输入来源和调用者提供的版本",
      "读取完整来源和版本并返回可处理的门禁结论。",
      "export function govern(input: string, revision: string): Promise<{ accepted: boolean }>;");
    const staleReview = governanceE2Data(evaluateInterfaceReview({
      context: await governanceE2ReviewContext(fixture),
      existing: saved.records,
    }), "evaluate saved review against changed source");
    const changedTree = treeSnapshot(fixture.project.cwd);
    expect(staleReview.status.state).toBe("stale");
    expect(staleReview.status.issues).toContainEqual(expect.objectContaining({
      code: "INTERFACE_REVIEW_RECORD_STALE", severity: "block", chunk: GOVERNANCE_E2_RESPONSIBILITY,
    }));
    const stale = governanceE2Data(await governanceE2Gate(fixture, "tdd"), "run stale-review TDD governance");
    expect(stale.passed).toBe(false);
    expect(stale.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "INTERFACE_REVIEW_STALE", severity: "block", chunk: GOVERNANCE_E2_RESPONSIBILITY }),
    ]));
    const invalidated = governanceE2Data(await readRecords({
      project: fixture.project, version: fixture.version, kind: "review",
    }), "read invalidated original review evidence");
    expect(invalidated.records).toEqual(evidence.records);
    expect(invalidated.activeIds).toEqual([]);
    expect(governanceE2Data(await readInterfaceReviewRecords({
      project: fixture.project,
      version: fixture.version,
    }), "re-read active review after design change").records).toEqual([]);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(changedTree);
  });

  it("blocks unreadable directories and real-path escaping symlinks while preserving an absent target as pending", { timeout: 30_000 }, async () => {
    const fixture = await governanceE2CreateProject();
    await governanceE2ConfirmDesign(fixture);
    const target = governanceE2TargetPath(fixture, GOVERNANCE_E2_IMPL_TARGET);
    expect(fs.existsSync(target)).toBe(false);
    const absent = governanceE2Data(await governanceE2Gate(fixture, "tdd"), "run initial absent-target governance");
    expect(absent.passed, JSON.stringify(absent.issues)).toBe(true);

    fs.mkdirSync(target, { recursive: true });
    const directoryTree = treeSnapshot(fixture.project.cwd);
    const unreadable = governanceE2Data(await governanceE2Gate(fixture, "tdd"), "run directory-target governance");
    expect(unreadable.passed).toBe(false);
    expect(unreadable.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "READ_FAILED", severity: "block", file: GOVERNANCE_E2_IMPL_TARGET }),
    ]));
    expect(fs.statSync(target).isDirectory()).toBe(true);
    expect(treeSnapshot(fixture.project.cwd)).toEqual(directoryTree);
    fs.rmdirSync(target);

    const external = temporaryRoot("ait-governance-external-");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(external, target, process.platform === "win32" ? "junction" : "dir");
    const escaped = governanceE2Data(await governanceE2Gate(fixture, "tdd"), "run escaping-symlink governance");
    expect(escaped.passed).toBe(false);
    expect(escaped.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "INVALID_PATH", severity: "block", file: GOVERNANCE_E2_IMPL_TARGET }),
    ]));
    expect(fs.realpathSync(target)).toBe(fs.realpathSync(external));
    expect(fs.readdirSync(external)).toEqual([]);
  });

  describe("read-only failures", () => {
    let sourceFixture: GovernanceE2Fixture;
    let configFixture: GovernanceE2Fixture;

    beforeEach(async () => {
      sourceFixture = await governanceE2Fixture();
    }, 90_000);

    beforeEach(async () => {
      configFixture = await governanceE2CreateProject();
      await governanceE2OpenFirst(configFixture);
    }, 30_000);

    it("rejects a mismatched inherited FSD and unreadable configuration without repairing either", { timeout: 30_000 }, async () => {
      const sourceSnapshot = governanceE2Data(await readMutationSnapshot({
        project: sourceFixture.project,
        version: { kind: "version", id: sourceFixture.version },
      }), "read source before corruption");
      const sourcePath = governanceE2DocumentPath(sourceSnapshot, GOVERNANCE_E2_FSD_FILE);
      const sourceRelative = `project-docs/versions/${GOVERNANCE_E2_BASELINE}/${GOVERNANCE_E2_FSD_FILE}`;
      const historicalPath = governanceE2TargetPath(sourceFixture, sourceRelative);
      expect(sourcePath).toBe(historicalPath);
      const baselinePath = path.join(sourceFixture.project.docsRoot, GOVERNANCE_E2_FSD_FILE);
      const activePath = governanceE2TargetPath(sourceFixture,
        `project-docs/versions/${sourceFixture.version}/${GOVERNANCE_E2_FSD_FILE}`);
      expect(fs.existsSync(activePath)).toBe(false);
      expect(fs.readFileSync(baselinePath)).toEqual(fs.readFileSync(sourcePath));
      const sourceGate = () => evaluateLayerGovernance({
        project: sourceFixture.project,
        version: sourceFixture.version,
        stage: "tdd",
        required: [GOVERNANCE_E2_IMPL],
        pendingAllowed: true,
      });
      fs.appendFileSync(sourcePath, Buffer.from([0xff]));
      const corruptBytes = fs.readFileSync(sourcePath);
      const sourceTree = treeSnapshot(sourceFixture.project.cwd);
      const mismatched = governanceE2Failure(await sourceGate(), "SOURCE_INVALID");
      expect(mismatched.error).toBe(`Selected document bytes do not match the index: ${sourceRelative}`);
      expect(mismatched.details?.effect).toBe("none");
      expect(mismatched.details?.issues).toContainEqual(expect.objectContaining({
        code: "SOURCE_INVALID", file: GOVERNANCE_E2_FSD_FILE,
      }));
      expect(fs.readFileSync(sourcePath)).toEqual(corruptBytes);
      expect(treeSnapshot(sourceFixture.project.cwd)).toEqual(sourceTree);

      fs.appendFileSync(baselinePath, Buffer.from([0xfe]));
      const corruptBaselineBytes = fs.readFileSync(baselinePath);
      const displaced = path.join(sourceFixture.project.cwd, "damaged-inherited-fsd.bin");
      fs.renameSync(sourcePath, displaced);
      const missingTree = treeSnapshot(sourceFixture.project.cwd);
      const missing = governanceE2Failure(await sourceGate(), "SOURCE_MISSING");
      expect(missing.error).toBe(`Indexed version document source is missing: ${sourceRelative}`);
      expect(missing.details?.effect).toBe("none");
      expect(missing.details?.issues).toContainEqual(expect.objectContaining({
        code: "SOURCE_MISSING", file: GOVERNANCE_E2_FSD_FILE,
      }));
      expect(fs.readFileSync(displaced)).toEqual(corruptBytes);
      expect(fs.readFileSync(baselinePath)).toEqual(corruptBaselineBytes);
      expect(fs.existsSync(sourcePath)).toBe(false);
      expect(fs.existsSync(activePath)).toBe(false);
      expect(treeSnapshot(sourceFixture.project.cwd)).toEqual(missingTree);

      fs.writeFileSync(configFixture.configPath, "artifact_scopes: [unterminated\n");
      const configBytes = fs.readFileSync(configFixture.configPath);
      const configTree = treeSnapshot(configFixture.project.cwd);
      const configFailure = await evaluateLayerGovernance({
        project: configFixture.project,
        version: configFixture.version,
        stage: "prd",
        required: [GOVERNANCE_E2_PRD],
        pendingAllowed: true,
      });
      governanceE2Failure(configFailure, "CONFIG_UNREADABLE");
      expect(fs.readFileSync(configFixture.configPath)).toEqual(configBytes);
      expect(treeSnapshot(configFixture.project.cwd)).toEqual(configTree);
    });
  });

  describe("legacy projects", () => {
    describe("target_file_existence against real effective specifications", () => {
      it("reports the same missing target under default and explicit warn, and blocks when configured", async () => {
        const f = await fixture({ artifacts: false });
        const evaluate = () => unchanged(f, () => evaluateGovernance(f.root, f.version));
        const location = { code: "TDD_TARGET_FILE_MISSING", chunkId: IMPL,
          file: "tdd/" + IMPL, targetFile: "src/main.ts" };
        const missing = await evaluate();
        expect(missing.target_file_missing).toEqual([expect.objectContaining({ ...location, enforcement: "warn" })]);
        expect(missing.violations).toEqual([]);
        expect(missing.warnings).toEqual(missing.target_file_missing);
        policy(f, { target_file_existence: { enforcement: "warn" } });
        expect(await evaluate()).toEqual(missing);
        policy(f, { target_file_existence: { enforcement: "block" } });
        const blocked = await evaluate();
        expect(blocked.target_file_missing).toEqual([expect.objectContaining({ ...location, enforcement: "block" })]);
        expect(blocked.violations).toEqual(blocked.target_file_missing);
        expect(blocked.warnings).toEqual([]);
      }, 30_000);

      it("treats directories and ENOTDIR targets as missing files with their TDD location", async () => {
        const f = await fixture({ artifacts: false, targets: [
          { id: IMPL, parent: CORE, file: "src/directory.ts" },
          { id: "[TDD]-nested", parent: OTHER, file: "src/plain/child.ts" },
        ] });
        fs.mkdirSync(path.join(f.cwd, "src", "directory.ts"), { recursive: true });
        writeFile(f, "src/plain", "not a directory");
        const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
        expect(report.target_file_missing.map((item) => [item.chunkId, item.targetFile])).toEqual([
          [IMPL, "src/directory.ts"], ["[TDD]-nested", "src/plain/child.ts"],
        ]);
        expect(report.target_file_missing.every((item) => item.file?.startsWith("tdd/") && item.enforcement === "warn")).toBe(true);
      });

      it("preserves spaces, Unicode, and the actual filesystem case of declared targets", async () => {
        const f = await fixture({ targets: [{ id: IMPL, parent: CORE, file: "src/MiXeD 资料.ts" }] });
        expect((await unchanged(f, () => evaluateGovernance(f.root, f.version))).target_file_missing).toEqual([]);
        const other = await fixture({ artifacts: false, targets: [{ id: IMPL, parent: CORE, file: "src/mixed 资料.ts" }] });
        writeFile(other, "src/MiXeD 资料.ts");
        const report = await unchanged(other, () => evaluateGovernance(other.root, other.version));
        expect(report.target_file_missing.map((item) => item.targetFile)).toEqual(process.platform === "win32" ? [] : ["src/mixed 资料.ts"]);
      }, 30_000);

      it("does not convert a real stat IO failure into a missing-file warning", async () => {
        const f = await fixture();
        const target = path.join(f.cwd, "src", "main.ts");
        const original = fs.statSync;
        vi.spyOn(fs, "statSync").mockImplementation(((filename, ...args) => {
          if (String(filename) === target) throw Object.assign(new Error("fixture access denied"), { code: "EACCES" });
          return Reflect.apply(original, fs, [filename, ...args]);
        }) as typeof fs.statSync);
        const error = await failsUnchanged(f, () => evaluateGovernance(f.root, f.version), "GOVERNANCE_IO_ERROR");
        expect(error.message).toContain("src/main.ts");
        expect(error.message).toContain("access denied");
      });

      it("checks an unchanged baseline TDD in a documentation-only version", async () => {
        const f = await fixture({ config: { target_file_existence: { enforcement: "block" } } });
        await mergeBaseline(f);
        await nextVersion(f);
        expect(new IndexManager(f.root).queryVersion(f.version, IMPL)).toBeNull();
        fs.unlinkSync(path.join(f.cwd, "src", "main.ts"));
        const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
        expect(report.violations).toEqual([expect.objectContaining({ code: "TDD_TARGET_FILE_MISSING", chunkId: IMPL, file: `tdd/${IMPL}`, targetFile: "src/main.ts", enforcement: "block" })]);
        expectLocation(await failsUnchanged(f, () => f.versions.versionConfirm(f.version), "INVARIANT_VIOLATION"), report.violations);
      }, 30_000);

      it.each(["missing file", "missing chunk", "parse error"])("never falls back to baseline after a version %s", async (fault) => {
        const f = await fixture();
        await mergeBaseline(f);
        await nextVersion(f);
        await create(f, "tdd", IMPL, tdd(IMPL, "src/new.ts"), { action: "modify" });
        f.model.confirmLayer("tdd");
        writeFile(f, "src/new.ts");
        const source = path.join(f.root.root, "versions", f.version, "tdd", `${IMPL}.md`);
        expect(fs.existsSync(path.join(f.root.docs, "tdd", `${IMPL}.md`))).toBe(true);
        if (fault === "missing file") fs.unlinkSync(source);
        else if (fault === "missing chunk") fs.writeFileSync(source, tdd("[TDD]-different", "src/new.ts"));
        else fs.appendFileSync(source, `\n${tdd(IMPL, "src/new.ts")}`);
        const error = await failsUnchanged(f, () => evaluateGovernance(f.root, f.version), fault === "parse error" ? "CHUNK_PARSE_ERROR" : "GOVERNANCE_SOURCE_MISSING");
        expect(error.message).toContain(IMPL);
        if (fault === "parse error") {
          expect(error).toMatchObject({ file: `versions/${f.version}/tdd/${IMPL}.md`, line: expect.any(Number) });
          expect((error as Error & { line: number }).line).toBeGreaterThan(0);
        } else expect(error.message).toContain(f.version);
      }, 30_000);

      it("fails explicitly for an absent version and a missing version index", async () => {
        const f = await fixture();
        await failsUnchanged(f, () => evaluateGovernance(f.root, "v9.9"), "VERSION_NOT_FOUND");
        fs.unlinkSync(path.join(f.root.meta, `chunks-index-${f.version}.yaml`));
        await unchanged(f, () => expect(() => evaluateGovernance(f.root, f.version)).toThrow());
      });
    });

    describe("artifact_scopes use real tracked files and exact exemptions", () => {
      it("ignores untracked caches, honors exact normalized exemptions, and respects directory boundaries", async () => {
        const f = await fixture({
          config: { artifact_scopes: { "tests/": {
            parent_suffix: ":TEST", enforcement: "block", exempt_paths: ["./tests/nested/../exempt.ts"],
          } } },
          targets: [{ id: TEST_TDD, parent: TEST, file: "tests/owned.ts" }],
        });
        const tracked = ["tests/orphan.ts", "tests/exempt.ts", "tests/exempt.ts.backup", "tests-other/adjacent.ts", "tests/retired.ts"];
        for (const file of [...tracked, "tests/cache/untracked.ts"]) writeFile(f, file);
        git(f.cwd, ["add", "--", ...tracked]);
        fs.unlinkSync(path.join(f.cwd, "tests", "retired.ts"));
        const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
        expect(report.warnings).toEqual([]);
        expect(report.violations).toEqual([
          expect.objectContaining({ code: "UNCOVERED_ARTIFACT", file: "tests/exempt.ts.backup", targetFile: "tests/exempt.ts.backup", enforcement: "block" }),
          expect.objectContaining({ code: "UNCOVERED_ARTIFACT", file: "tests/orphan.ts", targetFile: "tests/orphan.ts", enforcement: "block" }),
        ]);
      });

      it("reports configured acceptance suffixes with independent strengths and exact split exemptions", async () => {
        const f = await fixture({ targets: [], config: { artifact_scopes: {
          "tests/": { parent_suffix: ":TEST", exempt_test_splits: [`${TEST}_other`] },
          "checks/": { parent_suffix: ":CHECK", enforcement: "block", exempt_test_splits: [`${CHECK}_other`] },
        } } });
        const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
        expect(report.warnings).toEqual([expect.objectContaining({ code: "TEST_SPLIT_UNCOVERED", chunkId: TEST, file: `fsd/${FSD}`, enforcement: "warn" })]);
        expect(report.violations).toEqual([expect.objectContaining({ code: "TEST_SPLIT_UNCOVERED", chunkId: CHECK, file: `fsd/${FSD}`, enforcement: "block" })]);
        policy(f, { artifact_scopes: {
          "tests/": { parent_suffix: ":TEST", exempt_test_splits: [TEST] },
          "checks/": { parent_suffix: ":CHECK", enforcement: "block", exempt_test_splits: [CHECK] },
        } });
        expect(await unchanged(f, () => evaluateGovernance(f.root, f.version))).toEqual({ violations: [], warnings: [], target_file_missing: [], derives_residue: [] });
      });

      it("deduplicates the same uncovered acceptance split with block taking precedence", async () => {
        const f = await fixture({ targets: [], config: { artifact_scopes: {
          "tests/": { parent_suffix: ":TEST", enforcement: "warn" },
          "specs/": { parent_suffix: ":TEST", enforcement: "block" },
        } } });
        const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
        expect(report.warnings).toEqual([]);
        expect(report.violations).toEqual([expect.objectContaining({ code: "TEST_SPLIT_UNCOVERED", chunkId: TEST, enforcement: "block" })]);
      });

      it("fails when configured coverage cannot enumerate the host Git repository", async () => {
        const f = await fixture({ config: { artifact_scopes: { "tests/": { parent_suffix: ":TEST" } } } });
        fs.renameSync(path.join(f.cwd, ".git"), path.join(f.cwd, ".host-git-disabled"));
        const error = await failsUnchanged(f, () => evaluateGovernance(f.root, f.version), "GOVERNANCE_IO_ERROR");
        expect(error.message).toContain("Git");
      });

      it("requires no Git command when no scopes are configured", async () => {
        const f = await fixture();
        fs.renameSync(path.join(f.cwd, ".git"), path.join(f.cwd, ".host-git-disabled"));
        const spawn = vi.spyOn(childProcess, "spawnSync");
        const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
        expect(report.violations).toEqual([]);
        expect(report.warnings).toEqual([]);
        expect(spawn).not.toHaveBeenCalled();
      });

      it("fails on tracked-artifact IO errors instead of treating the scope as empty", async () => {
        const f = await fixture({ config: { artifact_scopes: { "tests/": { parent_suffix: ":TEST", exempt_test_splits: [TEST] } } } });
        writeFile(f, "tests/unowned.ts");
        git(f.cwd, ["add", "--", "tests/unowned.ts"]);
        const target = path.join(f.cwd, "tests", "unowned.ts");
        const original = fs.statSync;
        vi.spyOn(fs, "statSync").mockImplementation(((filename, ...args) => {
          if (String(filename) === target) throw Object.assign(new Error("tracked IO failure"), { code: "EIO" });
          return Reflect.apply(original, fs, [filename, ...args]);
        }) as typeof fs.statSync);
        const error = await failsUnchanged(f, () => evaluateGovernance(f.root, f.version), "GOVERNANCE_IO_ERROR");
        expect(error.message).toContain("tests/unowned.ts");
      });
    });

    describe("the production TDD create path enforces both directions before writing", () => {
      it("creates an absent target under the right parent and defers existence blocking to confirm", async () => {
        const f = await fixture({ targets: [], config: {
          artifact_scopes: { "tests/": { parent_suffix: ":TEST", enforcement: "block" } },
          target_file_existence: { enforcement: "block" },
        } });
        await unchanged(f, () => checkArtifactScopeWrite(f.root, TEST_TDD, "tests/new.ts", TEST));
        await create(f, "tdd", TEST_TDD, tdd(TEST_TDD, "tests/new.ts"), { parent: TEST });
        expect(fs.existsSync(path.join(f.cwd, "tests", "new.ts"))).toBe(false);
        expect(new IndexManager(f.root).queryVersion(f.version, TEST_TDD)).not.toBeNull();
        expect(combinedView(f.root, f.version).edgesTo(TEST_TDD, "details").map((edge) => edge.src)).toEqual([TEST]);
        f.model.confirmLayer("tdd");
        const error = await failsUnchanged(f, () => f.versions.versionConfirm(f.version), "INVARIANT_VIOLATION");
        expect(error.message).toContain("TDD_TARGET_FILE_MISSING");
        expect(error.message).toContain("tests/new.ts");
      });

      it.each([
        ["tests/wrong.ts", CORE, "TEST_SCOPE_PARENT_MISMATCH"],
        ["src/reverse.ts", TEST, "TEST_SCOPE_PARENT_MISMATCH"],
        ["tests-other/neighbor.ts", TEST, "TEST_SCOPE_PARENT_MISMATCH"],
        ["tests/../src/escape.ts", TEST, "TARGET_FILE_SCOPE_ESCAPE"],
        ["tests\\..\\src\\escape.ts", TEST, "TARGET_FILE_SCOPE_ESCAPE"],
        ["tests/../../outside.ts", TEST, "TARGET_FILE_SCOPE_ESCAPE"],
      ])("rejects target %s with parent %s without changing any bytes", async (target, parent, code) => {
        const f = await fixture({ targets: [], config: { artifact_scopes: {
          "tests/": { parent_suffix: ":TEST", enforcement: "warn", exempt_paths: ["tests/wrong.ts"], exempt_test_splits: [TEST] },
        } } });
        const options = { parent: parent! };
        const context = await unchanged(f, () => f.model.createDocument("tdd", TEST_TDD, options));
        if (context.mode !== "discussion-context") throw new Error("context missing");
        await failsUnchanged(f, () => f.model.createDocument("tdd", TEST_TDD, {
          ...options, content: tdd(TEST_TDD, target!), contextToken: context.context_token,
        }), code!);
      });

      it("allows adjacent unmanaged directories under ordinary parents", async () => {
        const f = await fixture({ targets: [], config: { artifact_scopes: { "tests/": { parent_suffix: ":TEST" } } } });
        await create(f, "tdd", IMPL, tdd(IMPL, "tests-other/main.ts"), { parent: CORE });
        expect(new IndexManager(f.root).queryVersion(f.version, IMPL)).not.toBeNull();
      });

      it("uses the union of scopes sharing a suffix and supports a custom acceptance suffix", async () => {
        const f = await fixture({ targets: [], config: { artifact_scopes: {
          "tests/": { parent_suffix: ":TEST" },
          "specs/": { parent_suffix: ":TEST" },
          "checks/": { parent_suffix: ":CHECK" },
        } } });
        for (const [id, parent, target] of [
          ["[TDD]-first", TEST, "tests/./nested/../first.ts"],
          ["[TDD]-second", TEST, "specs/second.ts"],
          ["[TDD]-custom", CHECK, "checks/custom.ts"],
        ]) await create(f, "tdd", id!, tdd(id!, target!), { parent: parent! });
        f.model.confirmLayer("tdd");
        const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
        expect(report.violations).toEqual([]);
        expect(report.warnings.map((item) => item.code)).toEqual(["TDD_TARGET_FILE_MISSING", "TDD_TARGET_FILE_MISSING", "TDD_TARGET_FILE_MISSING"]);
      });

      it.each(["parent", "target"])("diagnoses an existing TDD whose %s was damaged outside the manager", async (damage) => {
        const f = await fixture();
        policy(f, { artifact_scopes: { "tests/": { parent_suffix: ":TEST", enforcement: "warn" } } });
        if (damage === "parent") {
          const store = new SpecGraphStore(f.root);
          const graph = store.load(f.version);
          const edge = graph.edges.find((item) => item.rel === "details" && item.dst.endsWith(`:${IMPL}`));
          expect(edge).toBeDefined();
          edge!.src = edge!.src.replace(/:core$/, ":TEST");
          store.save(f.version, graph);
        } else fs.writeFileSync(path.join(f.root.root, "versions", f.version, "tdd", `${IMPL}.md`), tdd(IMPL, "tests/damaged.ts"));
        const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
        expect(report.violations).toEqual([expect.objectContaining({
          code: "TEST_SCOPE_PARENT_MISMATCH", chunkId: IMPL, file: `tdd/${IMPL}`,
          targetFile: damage === "parent" ? "src/main.ts" : "tests/damaged.ts", enforcement: "block",
        })]);
      });
    });

    describe("derives_residue scans effective functional split bodies", () => {
      it("reports only the unmapped functional split with its configured severity", async () => {
        const artifactScopes = { "checks/": { parent_suffix: ":CHECK", exempt_test_splits: [CHECK] } };
        const f = await fixture({
          config: { artifact_scopes: artifactScopes },
          fsdContent: fsd(`实现 ${REQUIREMENT}；同时声称 ${ALTERNATE} 和 ${ALTERNATE}。`, "普通辅助功能。", `验收 ${ALTERNATE}。`),
        });
        const evaluate = () => unchanged(f, () => evaluateGovernance(f.root, f.version));
        const warning = await evaluate();
        expect(warning.derives_residue).toEqual([expect.objectContaining({
          code: "DERIVES_RESIDUE", chunkId: CORE, file: "fsd/" + FSD, enforcement: "warn",
        })]);
        expect(warning.derives_residue[0]!.message).toContain(ALTERNATE);
        expect(warning.derives_residue[0]!.message).not.toContain(REQUIREMENT);
        expect(warning.violations).toEqual([]);
        expect(warning.warnings).toEqual(warning.derives_residue);
        policy(f, { artifact_scopes: artifactScopes, derives_residue: { enforcement: "warn" } });
        expect(await evaluate()).toEqual(warning);
        policy(f, { artifact_scopes: artifactScopes, derives_residue: { enforcement: "block" } });
        const blocked = await evaluate();
        expect(blocked.derives_residue).toEqual(warning.derives_residue.map((finding) => ({ ...finding, enforcement: "block" })));
        expect(blocked.violations).toEqual(blocked.derives_residue);
        expect(blocked.warnings).toEqual([]);
      });

      it("uses version replacements while inheriting omitted baseline splits", async () => {
        const f = await fixture({ fsdContent: fsd(`声称 ${ALTERNATE}。`, `也声称 ${ALTERNATE}。`) });
        await mergeBaseline(f);
        const baseline = await unchanged(f, () => evaluateGovernance(f.root));
        expect(baseline.derives_residue.map((item) => item.chunkId)).toEqual([CORE, OTHER]);
        await nextVersion(f, chunk(FSD, "更新根说明。") + chunk(CORE, "当前实现不再声称额外需求。"));
        const effective = await unchanged(f, () => evaluateGovernance(f.root, f.version));
        expect(effective.derives_residue.map((item) => item.chunkId)).toEqual([OTHER]);
        expect(await unchanged(f, () => evaluateGovernance(f.root, "v1.0"))).toEqual(baseline);
      }, 30_000);
    });

    describe("governance policy compatibility and deterministic read-only results", () => {
      it("keeps missing and null defaults compatible and generation_receipts report independent", async () => {
        const f = await legacyFixture();
        const initial = await unchanged(f, () => governancePolicyFingerprint(f.root));
        expect(initial).toMatch(/^[a-f0-9]{64}$/);
        policy(f, { artifact_scopes: null, target_file_existence: null, derives_residue: null });
        expect(await unchanged(f, () => governancePolicyFingerprint(f.root))).toBe(initial);
        policy(f, { generation_receipts: { enforcement: "report" }, unrelated_future_key: [1, 2, 3] });
        expect(await unchanged(f, () => governancePolicyFingerprint(f.root))).toBe(initial);
        expect(await unchanged(f, () => evaluateGovernance(f.root))).toEqual({ violations: [], warnings: [], target_file_missing: [], derives_residue: [] });
      });

      const badPolicies: [string, Policy][] = [
        ["scope array", { artifact_scopes: [] }],
        ["scope number", { artifact_scopes: 2 }],
        ["scope null entry", { artifact_scopes: { tests: null } }],
        ["scope array entry", { artifact_scopes: { tests: [] } }],
        ["missing suffix", { artifact_scopes: { tests: {} } }],
        ["non-colon suffix", { artifact_scopes: { tests: { parent_suffix: "TEST" } } }],
        ["empty suffix", { artifact_scopes: { tests: { parent_suffix: ":" } } }],
        ["scope report strength", { artifact_scopes: { tests: { parent_suffix: ":TEST", enforcement: "report" } } }],
        ["scope boolean strength", { artifact_scopes: { tests: { parent_suffix: ":TEST", enforcement: true } } }],
        ["path exemption string", { artifact_scopes: { tests: { parent_suffix: ":TEST", exempt_paths: "tests/a.ts" } } }],
        ["path exemption item", { artifact_scopes: { tests: { parent_suffix: ":TEST", exempt_paths: [3] } } }],
        ["split exemption string", { artifact_scopes: { tests: { parent_suffix: ":TEST", exempt_test_splits: TEST } } }],
        ["split exemption item", { artifact_scopes: { tests: { parent_suffix: ":TEST", exempt_test_splits: [null] } } }],
        ["empty prefix", { artifact_scopes: { "": { parent_suffix: ":TEST" } } }],
        ["absolute prefix", { artifact_scopes: { "/outside": { parent_suffix: ":TEST" } } }],
        ["drive prefix", { artifact_scopes: { "C:\\outside": { parent_suffix: ":TEST" } } }],
        ["UNC prefix", { artifact_scopes: { "//server/share": { parent_suffix: ":TEST" } } }],
        ["escaping prefix", { artifact_scopes: { "../outside": { parent_suffix: ":TEST" } } }],
        ["escaping exemption", { artifact_scopes: { tests: { parent_suffix: ":TEST", exempt_paths: ["../outside.ts"] } } }],
        ["absolute exemption", { artifact_scopes: { tests: { parent_suffix: ":TEST", exempt_paths: ["C:/outside.ts"] } } }],
        ["existence array", { target_file_existence: [] }],
        ["existence number", { target_file_existence: 1 }],
        ["existence report strength", { target_file_existence: { enforcement: "report" } }],
        ["residue array", { derives_residue: [] }],
        ["residue number", { derives_residue: 1 }],
        ["residue report strength", { derives_residue: { enforcement: "report" } }],
      ];
      it("rejects malformed legacy policies without writing", async () => {
        const f = await legacyFixture();
        for (const [name, config] of badPolicies) {
          policy(f, config);
          await unchanged(f, () => {
            expect(() => evaluateGovernance(f.root), name).toThrow(expect.objectContaining({ code: "CONFIG_UNREADABLE" }));
          });
        }
      });

      it("rejects malformed YAML and invalid local policy overrides", async () => {
        const f = await legacyFixture();
        fs.writeFileSync(path.join(f.root.meta, "config.yaml"), "artifact_scopes: [unterminated\n");
        await failsUnchanged(f, () => evaluateGovernance(f.root), "CONFIG_UNREADABLE");
        policy(f, { target_file_existence: { enforcement: "warn" } });
        fs.writeFileSync(path.join(f.root.meta, "config.local.yaml"), stringifyYaml({ target_file_existence: { enforcement: "report" } }));
        await failsUnchanged(f, () => evaluateGovernance(f.root), "CONFIG_UNREADABLE");
      });

      it("rejects invalid policy through real create and confirm entry points with zero writes", async () => {
        const f = await fixture({ targets: [] });
        const context = await unchanged(f, () => f.model.createDocument("tdd", IMPL, { parent: CORE }));
        if (context.mode !== "discussion-context") throw new Error("context missing");
        policy(f, { target_file_existence: { enforcement: "report" } });
        await failsUnchanged(f, () => f.model.createDocument("tdd", IMPL, {
          parent: CORE, content: tdd(IMPL, "src/main.ts"), contextToken: context.context_token,
        }), "CONFIG_UNREADABLE");
        await failsUnchanged(f, () => f.versions.versionConfirm(f.version), "CONFIG_UNREADABLE");
        await failsUnchanged(f, () => governancePolicyFingerprint(f.root), "CONFIG_UNREADABLE");
        await failsUnchanged(f, () => checkArtifactScopeWrite(f.root, TEST_TDD, "tests/new.ts", TEST), "CONFIG_UNREADABLE");
      });

      it("normalizes policy order, path spelling, null defaults, and exemption sets deterministically", async () => {
        const f = await legacyFixture();
        policy(f, { artifact_scopes: {
          "./tests/nested/../": { parent_suffix: ":TEST", enforcement: null, exempt_paths: ["tests/b.ts", "tests/./a.ts", "tests/a.ts"], exempt_test_splits: [TEST, CHECK, TEST] },
          checks: { parent_suffix: ":CHECK", enforcement: "block", exempt_paths: null, exempt_test_splits: null },
        }, target_file_existence: null, derives_residue: {} });
        const fingerprint = await unchanged(f, () => governancePolicyFingerprint(f.root));
        policy(f, { derives_residue: { enforcement: "warn" }, target_file_existence: { enforcement: "warn" }, artifact_scopes: {
          "checks/": { parent_suffix: ":CHECK", enforcement: "block", exempt_test_splits: [], exempt_paths: [] },
          "tests/": { parent_suffix: ":TEST", enforcement: "warn", exempt_test_splits: [CHECK, TEST], exempt_paths: ["tests/a.ts", "tests/b.ts"] },
        } });
        expect(await unchanged(f, () => governancePolicyFingerprint(f.root))).toBe(fingerprint);
      });
    });

    describe("diagnostic, confirm, and merge consume the same governance facts", () => {
      async function warningFixture(): Promise<Fixture> {
        const f = await fixture({
          artifacts: false,
          config: { artifact_scopes: { "tests/": { parent_suffix: ":TEST", enforcement: "warn" } } },
          fsdContent: fsd(`声称 ${ALTERNATE}。`),
        });
        writeFile(f, "tests/unowned.ts");
        git(f.cwd, ["add", "--", "tests/unowned.ts"]);
        return f;
      }

      it("projects one warning report through explicit and automatic diagnostics, confirm, and merge", async () => {
        const f = await warningFixture();
        const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
        expect(report.warnings.map((item) => item.code)).toEqual([
          "DERIVES_RESIDUE", "TDD_TARGET_FILE_MISSING", "TEST_SPLIT_UNCOVERED", "UNCOVERED_ARTIFACT",
        ]);
        for (const explicit of [true, false]) {
          const result = await unchanged(f, () => diagnostic(f, explicit));
          expect(result).toMatchObject({ ok: true, data: {
            passed: true, violations: [], policy_violations: report.violations,
            warnings: report.warnings, target_file_missing: report.target_file_missing,
            derives_residue: report.derives_residue,
          } });
        }
        const keys = report.warnings.map((item) => [item.code, item.chunkId ?? "", item.file ?? "", item.targetFile ?? "", item.message].join("\0"));
        expect(keys).toEqual([...keys].sort());
        expect((await f.versions.versionConfirm(f.version)).warnings).toEqual(report.warnings);
        expect((await versionMerge(f.root, f.version)).warnings).toEqual(report.warnings);
      }, 30_000);

      it("projects the same blockers through diagnostic and confirm before any effects", async () => {
        const f = await fixture({ artifacts: false, config: {
          target_file_existence: { enforcement: "block" }, derives_residue: { enforcement: "block" },
          artifact_scopes: { "tests/": { parent_suffix: ":TEST", enforcement: "block" } },
          acceptance_command: `"${process.execPath}" ".acceptance-marker.cjs"`,
        }, fsdContent: fsd(`声称 ${ALTERNATE}。`) });
        writeFile(f, "tests/unowned.ts");
        writeFile(f, ".acceptance-marker.cjs", 'require("node:fs").writeFileSync("acceptance-ran", "unexpected");\n');
        git(f.cwd, ["add", "--", "tests/unowned.ts"]);
        const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
        const result = await unchanged(f, () => diagnostic(f));
        expect(result).toMatchObject({ ok: true, data: {
          passed: true, violations: [], policy_violations: report.violations,
          warnings: report.warnings, target_file_missing: report.target_file_missing,
          derives_residue: report.derives_residue,
        } });
        const head = git(f.cwd, ["rev-parse", "HEAD"]);
        expectLocation(await failsUnchanged(f, () => f.versions.versionConfirm(f.version), "INVARIANT_VIOLATION"), report.violations);
        expect(git(f.cwd, ["rev-parse", "HEAD"])).toBe(head);
        expect(meta(f).confirmed_plan).toBeNull();
        expect(fs.existsSync(path.join(f.cwd, "acceptance-ran"))).toBe(false);
      });

      it.each(["missing artifact", "uncovered artifact"])("rechecks %s after confirmation and blocks confirm and merge without writes", async (change) => {
        const f = await fixture({ config: {
          target_file_existence: { enforcement: "block" },
          artifact_scopes: { "tests/": { parent_suffix: ":TEST", enforcement: "block", exempt_test_splits: [TEST] } },
        } });
        await f.versions.versionConfirm(f.version);
        if (change === "missing artifact") fs.unlinkSync(path.join(f.cwd, "src", "main.ts"));
        else {
          writeFile(f, "tests/late.ts");
          git(f.cwd, ["add", "--", "tests/late.ts"]);
        }
        const report = await unchanged(f, () => evaluateGovernance(f.root, f.version));
        expect(report.violations.map((item) => item.code)).toEqual([change === "missing artifact" ? "TDD_TARGET_FILE_MISSING" : "UNCOVERED_ARTIFACT"]);
        expectLocation(await failsUnchanged(f, () => f.versions.versionConfirm(f.version), "INVARIANT_VIOLATION"), report.violations);
        expectLocation(await failsUnchanged(f, () => versionMerge(f.root, f.version), change === "missing artifact" ? "CONFIRMATION_STALE" : "INVARIANT_VIOLATION"), report.violations);
      }, 30_000);

      it("rejects merge without writes for each changed legacy policy fact after one confirmation", async () => {
        const baseScope = { parent_suffix: ":TEST", enforcement: "warn", exempt_test_splits: [TEST], exempt_paths: [] as string[] };
        const f = await fixture({ config: { artifact_scopes: { tests: baseScope } } });
        expect((await f.versions.versionConfirm(f.version)).passed).toBe(true);
        const variations: [string, Policy][] = [
          ["target policy", { artifact_scopes: { tests: baseScope }, target_file_existence: { enforcement: "block" } }],
          ["derives policy", { artifact_scopes: { tests: baseScope }, derives_residue: { enforcement: "block" } }],
          ["path exemption", { artifact_scopes: { tests: { ...baseScope, exempt_paths: ["tests/retired.ts"] } } }],
          ["split exemption", { artifact_scopes: { tests: { ...baseScope, exempt_test_splits: [TEST, FSD + ":another_TEST"] } } }],
        ];
        const before = meta(f).confirmed_plan;
        expect(before).not.toBeNull();
        for (const [name, next] of variations) {
          policy(f, next);
          const failure = await failsUnchanged(f, () => versionMerge(f.root, f.version), "CONFIRMATION_STALE");
          expect(failure, name).toMatchObject({ code: "CONFIRMATION_STALE" });
          expect(meta(f).confirmed_plan, name).toEqual(before);
        }
      }, 30_000);
    });
  });
});

const GOVERNANCE_FLOW_REQUEST = "逐层处置真实影响，完整保留来源、明确决定和失败时的原始字节。";

function governanceFlowAdd(
  id: string, file: string, content: string, after: string | null,
): Specs.Decision {
  return { id, action: "add", content, placement: { file, after }, reason: `建立真实规格 ${id}` };
}

async function governanceFlowSnapshot(fixture: GovernanceE2Fixture): Promise<Specs.MutationSnapshot> {
  return governanceE2Data(await readMutationSnapshot({
    project: fixture.project, version: { kind: "version", id: fixture.version },
  }), "read real governance layer snapshot");
}

function governanceFlowInitializeRepositories(project: Protocol.ProjectContext): void {
  fs.writeFileSync(path.join(project.cwd, ".gitignore"), "project-docs/\n");
  for (const repository of [project.cwd, path.dirname(project.docsRoot)]) {
    initializeRepository(repository);
    commitAll(repository, "empty governance fixture baseline");
  }
}

async function governanceFlowApply(input: {
  fixture: GovernanceE2Fixture;
  layer: Protocol.Layer;
  scope: SpecScope;
  changes: Specs.ChangeSet;
}): Promise<{ discussion: Discussion; applied: Applied; input: ApplyLayerDecisionInput }> {
  const discussion = governanceE2Data(await reviewLayer({
    project: input.fixture.project, layer: input.layer,
    request: GOVERNANCE_FLOW_REQUEST, scope: input.scope,
  }), "review real layer changes");
  const applyInput: ApplyLayerDecisionInput = {
    project: input.fixture.project, layer: input.layer, request: GOVERNANCE_FLOW_REQUEST,
    contextToken: discussion.contextToken,
    changes: input.changes,
  };
  const applied = governanceE2Data(await applyLayerDecision(applyInput), "apply real layer changes");
  return { discussion, applied, input: applyInput };
}

function governanceFlowDecisionSource(snapshot: Specs.MutationSnapshot, id: Protocol.ChunkId): Specs.ChunkSourceRef {
  const actual = snapshot.semantic.chunks.find((candidate) => candidate.id === id);
  const document = snapshot.semantic.documents.find((candidate) => candidate.file === actual?.file);
  const range = document?.chunks.find((candidate) => candidate.id === id);
  if (document === undefined || range === undefined) throw new Error(`missing actual decision source ${id}`);
  return { file: document.file, documentSha256: document.sha256, range };
}

async function governanceFlowEdit(input: {
  fixture: GovernanceE2Fixture;
  layer: Protocol.Layer;
  scope: SpecScope;
  modifications?: Readonly<Record<string, string>>;
  graph?: Specs.ChangeSet["graph"];
}): Promise<{ discussion: Discussion; applied: Applied; input: ApplyLayerDecisionInput }> {
  const discussion = governanceE2Data(await reviewLayer({
    project: input.fixture.project, layer: input.layer, request: GOVERNANCE_FLOW_REQUEST, scope: input.scope,
  }), "review existing real layer file");
  const current = await governanceFlowSnapshot(input.fixture);
  const decisions = Object.entries(input.modifications ?? {}).map(([id, content]): Specs.Decision => {
    expect(discussion.input.requiredDecisions).toContain(id);
    return { id, action: "modify", before: governanceFlowDecisionSource(current, id),
      content, reason: `明确修改当前来源 ${id}` };
  });
  const applyInput: ApplyLayerDecisionInput = {
    project: input.fixture.project, layer: input.layer, request: GOVERNANCE_FLOW_REQUEST,
    contextToken: discussion.contextToken,
    changes: { decisions, graph: input.graph ?? emptyGraph() },
  };
  return { discussion, applied: governanceE2Data(await applyLayerDecision(applyInput), "apply existing real layer file"), input: applyInput };
}

async function governanceConfirmRequirement(
  fixture: GovernanceE2Fixture, file: Protocol.SpecFile, id: Protocol.ChunkId, content: string,
): Promise<void> {
  const { project } = fixture;
  expect(governanceE2Data(await reopenLayer({ project, layer: "prd" }), "reopen the real requirement").phase)
    .toBe("prd-creating");
  const revised = await governanceFlowEdit({ fixture, layer: "prd", scope: { kind: "prd", file },
    modifications: { [id]: content } });
  expect(revised.applied.changed).toEqual([id]);
  expect(governanceE2Data(await confirmLayer({ project, layer: "prd" }), "confirm the changed requirement").phase)
    .toBe("prd-confirm");
}

async function governanceE2EditEngine(fixture: GovernanceE2Fixture, requirement: string, body: string,
  signature = "export function govern(input: string): Promise<{ accepted: boolean }>;",
): Promise<void> {
  await governanceConfirmRequirement(fixture, GOVERNANCE_E2_PRD_FILE,
    GOVERNANCE_E2_REQUIREMENT, governanceE2Requirement(requirement));
  const revised = await governanceFlowEdit({ fixture, layer: "fsd",
    scope: { kind: "fsd", file: GOVERNANCE_E2_FSD_FILE, parent: GOVERNANCE_E2_PRD },
    modifications: { [GOVERNANCE_E2_RESPONSIBILITY]: governanceE2FsdChunk(
      GOVERNANCE_E2_RESPONSIBILITY, "engine responsibility", body, signature,
    ) },
  });
  expect(revised.applied.changed).toEqual([GOVERNANCE_E2_RESPONSIBILITY]);
}

async function governanceFlowGenerate(fixture: GovernanceE2Fixture, root: string, target: string, content: string): Promise<void> {
  const file = `tdd/${root}.md`;
  const prepared = governanceE2Data(await prepareGeneration({ project: fixture.project, tdd: file }), `deliver ${target}`);
  if (prepared.mode !== "prepare") throw new Error(`unexpected generation mode for ${target}`);
  expect(prepared.delivery.record).toMatchObject({ tdd: file, target, beforeArtifactSha256: null });
  const destination = governanceE2TargetPath(fixture, target);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, content);
  const result = governanceE2Data(await completeGeneration({ project: fixture.project,
    generationToken: prepared.delivery.token, changedFiles: [target] }), `record ${target}`);
  expect(result).toMatchObject({ mode: "result", receipt: {
    target, tdd: file, artifactAction: "write", artifactSha256: governanceE2Sha256(content),
  } });
}
