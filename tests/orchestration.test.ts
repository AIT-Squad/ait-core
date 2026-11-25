import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Inject only external IO failures and observe the bundle transport boundary.
const boundary = vi.hoisted(() => ({
  bundleWrite: false, bundleCorrupt: false, forbidBundleIO: false,
  renameTarget: "", temporaryRoot: "", createdBundles: [] as string[],
  homeRoot: "",
  trackReads: false, readCounts: new Map<string, number>(),
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const mkdtempSync = ((prefix: string): string => {
    const isBundle = prefix.includes("ait-codegen-");
    if (isBundle && boundary.forbidBundleIO) throw new Error("Memory delivery attempted to create a bundle directory");
    const directory = actual.mkdtempSync(prefix);
    if (isBundle) boundary.createdBundles.push(String(directory));
    return directory;
  }) as typeof actual.mkdtempSync;
  const writeFileSync: typeof actual.writeFileSync = (...args) => {
    if (boundary.forbidBundleIO && String(args[0]).endsWith("bundle.md")) throw new Error("Memory delivery attempted to write a bundle");
    if (boundary.bundleWrite && String(args[0]).endsWith("bundle.md")) {
      throw Object.assign(new Error("injected bundle write failure"), { code: "EIO" });
    }
    actual.writeFileSync(...args);
    if (boundary.bundleCorrupt && String(args[0]).endsWith("bundle.md")) actual.appendFileSync(args[0], "corrupt bytes");
  };
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    if (boundary.forbidBundleIO && String(args[0]).endsWith("bundle.md")) throw new Error("Memory delivery attempted to read a bundle");
    if (boundary.trackReads) {
      const file = String(args[0]);
      boundary.readCounts.set(file, (boundary.readCounts.get(file) ?? 0) + 1);
    }
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  const renameSync: typeof actual.renameSync = (source, target) => {
    if (boundary.renameTarget && String(target) === boundary.renameTarget) {
      throw Object.assign(new Error("injected metadata replacement failure"), { code: "EIO" });
    }
    actual.renameSync(source, target);
  };
  return { ...actual, mkdtempSync, readFileSync, writeFileSync, renameSync,
    default: { ...actual, mkdtempSync, readFileSync, writeFileSync, renameSync } };
});
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const tmpdir = () => {
    if (boundary.forbidBundleIO) throw new Error("Memory delivery attempted to access the temporary directory");
    return boundary.temporaryRoot || actual.tmpdir();
  };
  const homedir = () => boundary.homeRoot || actual.homedir();
  return { ...actual, tmpdir, homedir, default: { ...actual, tmpdir, homedir } };
});

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import * as ChunkParsing from "../src/doc-model/chunk-parser.js";
import { resolveSources } from "../src/context/sources.js";
import * as SourceSelection from "../src/context/sources.js";
import {
  CoreResultSchema,
  encodeIndexedGraph,
  GenerationDeliveryInputSchema,
  VersionMetaSchema,
  hashSnapshot,
  materializeSpecStorage,
  type GenerationDeliveryInput,
  type Specs,
} from "../src/doc-model/schemas.js";
import { createCoreApi, type DocumentInput } from "../src/index.js";
import { writeLocalConfig } from "../src/foundation/config.js";
import * as ConfigurationReads from "../src/foundation/config.js";
import type { ProjectRoot } from "../src/foundation/root.js";
import type * as Foundation from "../src/foundation/types.js";
import type * as Protocol from "../src/protocol/types.js";
import { loadModel, saveModel } from "../src/foundation/yaml.js";
import { IndexManager } from "../src/indexing/index-manager.js";
import { NewModelManager, applyLayerDecision, confirmLayer, reopenLayer, reviewLayer,
  type CreateOpts, type DocLayer } from "../src/new-model/model-manager.js";
import { buildGenerationContext, codegenPrepare, type GenerationContentReferences } from "../src/new-model/codegen.js";
import * as CodegenContext from "../src/new-model/codegen.js";
import { emptySpecState, SpecGraphStore } from "../src/specgraph/graph-model.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import * as SnapshotReads from "../src/specgraph/snapshot.js";
import { confirmVersion, openVersion, readMigrationPreflight, VersionManager } from "../src/versioning/version-manager.js";
import { initializeProject } from "../src/init/init-manager.js";
import { configureAcceptance } from "../src/evidence/acceptance.js";
import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";
import { writeRepositories } from "../src/init/repository-config.js";
import { mergeVersion, versionMerge } from "../src/versioning/merge-engine.js";
import { dispatch, runCli } from "../src/cli/dispatcher.js";
import {
  planDelivery,
  prepareDelivery,
  type DeliveryPointer,
  type PreparedDelivery,
} from "../src/orchestration/context-delivery.js";
import {
  inspectArtifact,
  inspectGenerationReceipts,
  issueGenerationToken,
  planArtifactRestore,
  planArtifactReuses,
  planGenerationResult,
  planVersionArtifacts,
  proposeGenerationInvalidation,
  readGenerationRecords,
  readVersionArtifacts,
  recordGenerationResult,
  registerGenerationReceipt,
  resolveGenerationToken,
  resolveRetiringBeforeSnapshot,
  verifyGenerationReceipts,
  verifyGeneration,
  type PreparedGenerationResult,
} from "../src/orchestration/generation-receipts.js";
import { executeRevert, planRevert } from "../src/versioning/recovery.js";
import * as Evidence from "../src/evidence/registry.js";
import { buildInterfaceReviewContext, readInterfaceReviewRecords,
  type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import { evaluateWriteGuard, type GuardInput } from "../src/orchestration/guard-decisions.js";
import { getSessionContext } from "../src/orchestration/session-context.js";
import { applyFileSets } from "../src/transactions/mutations.js";

const VERSION = "v0.10";
const PRD = "[PRD]-orchestration";
const FSD = "[FSD]-orchestration";
const TDD = "[TDD]-orchestration";
const TARGET = "src/生成 target.ts";
const originalCwd = process.cwd();
const temporaryRoot = path.resolve(os.tmpdir());
const ownedDirectories = new Set<string>();
const retainedOrchestrationDirectories = new Set<string>();
const governedEnvironmentRestores: Array<Record<string, string | undefined>> = [];
let governedTimedOut = false;
const inheritedGitEnvironment = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE",
  "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE",
];
const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

function trackDirectory(directory: string): void {
  const absolute = path.resolve(directory);
  const relative = path.relative(temporaryRoot, absolute);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
      || !/^ait-(?:(?:orchestration|codegen)-|oh-)/.test(path.basename(absolute))) {
    throw new Error(`Refusing to own a directory outside this test's temporary roots: ${absolute}`);
  }
  ownedDirectories.add(absolute);
}

function isolateOrchestrationEnvironment(): void {
  if (governedTimedOut) throw new Error("Prior test timeout preserves the original fixture environment");
  // Keep fixture Git configuration isolated from the user environment.
  const home = boundary.homeRoot || fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-environment-"));
  trackDirectory(home);
  const template = path.join(home, "git-template");
  fs.mkdirSync(template, { recursive: true });
  const overrides = {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config"),
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_TEMPLATE_DIR: template,
    GIT_AUTHOR_NAME: "AIT Orchestration", GIT_AUTHOR_EMAIL: "orchestration@example.invalid",
    GIT_COMMITTER_NAME: "AIT Orchestration", GIT_COMMITTER_EMAIL: "orchestration@example.invalid",
  };
  const keys = [...Object.keys(overrides), ...inheritedGitEnvironment];
  governedEnvironmentRestores.push(Object.fromEntries(keys.map((key) => [key, process.env[key]])));
  Object.assign(process.env, overrides);
  for (const key of inheritedGitEnvironment) delete process.env[key];
  boundary.homeRoot = home;
}

beforeEach(isolateOrchestrationEnvironment);

afterEach((context) => {
  if (context.task.result?.errors?.some((error) => /timed out|timeout of/i.test(error.message))) {
    // A timed-out async product call may still settle. Keep its original
    // fixtures, environment and hooks alive; reject later fixture creation
    // before changing HOME or deleting an in-flight participant.
    governedTimedOut = true;
    return;
  }
  if (governedTimedOut) return;
  boundary.bundleWrite = false;
  boundary.bundleCorrupt = false;
  boundary.forbidBundleIO = false;
  boundary.renameTarget = "";
  boundary.temporaryRoot = "";
  boundary.homeRoot = "";
  boundary.trackReads = false;
  boundary.readCounts.clear();
  vi.restoreAllMocks();
  for (const previous of governedEnvironmentRestores.reverse()) {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  governedEnvironmentRestores.length = 0;
  process.chdir(originalCwd);
  for (const directory of boundary.createdBundles) trackDirectory(directory);
  if (context.task.result?.state === "fail") {
    for (const directory of ownedDirectories) retainedOrchestrationDirectories.add(directory);
    console.error(JSON.stringify({ orchestrationFixtures: [...ownedDirectories], retained: true }));
  }
  for (const directory of ownedDirectories) {
    if (retainedOrchestrationDirectories.has(directory)) continue;
    const relative = path.relative(temporaryRoot, path.resolve(directory));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Unsafe test cleanup target");
    fs.rmSync(directory, { recursive: true, force: true });
  }
  ownedDirectories.clear();
  boundary.createdBundles.length = 0;
});

function makeRoot(): ProjectRoot {
  const cwd = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-"));
  trackDirectory(cwd);
  const root = path.join(cwd, "project-docs");
  const docs = path.join(root, "docs");
  const meta = path.join(root, ".meta");
  for (const directory of ["prd", "fsd", "tdd"]) fs.mkdirSync(path.join(docs, directory), { recursive: true });
  fs.mkdirSync(path.join(meta, "versions"), { recursive: true });
  const result = { cwd, root, docs, meta };
  new IndexManager(result).rebuildBaseline();
  new SpecGraphStore(result).sync();
  return result;
}

function treeSnapshot(root: ProjectRoot): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root.cwd, absolute).split(path.sep).join("/");
      if (entry.isDirectory()) {
        result[`${relative}/`] = "directory";
        visit(absolute);
      } else {
        result[relative] = fs.readFileSync(absolute).toString("base64");
      }
    }
  };
  visit(root.cwd);
  return result;
}

function expectCode(operation: () => unknown, code: string): void {
  expect(operation).toThrowError(expect.objectContaining({ code }));
}

function rejectWithoutWrites(root: ProjectRoot, operation: () => unknown, code: string): void {
  const before = treeSnapshot(root);
  expectCode(operation, code);
  expect(treeSnapshot(root)).toEqual(before);
}

function expectNoOrchestration(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    expect(["next_action", "next_call", "required_next_call", "NextAction"]).not.toContain(key);
    expectNoOrchestration(child);
  }
}

const prdText = [
  `<!-- @id:${PRD} -->`, "## 编排产品", "完整交付与可核验生成。",
  ...["generate", "dependency"].flatMap((name) => [
    "", `<!-- @id:${PRD}:${name} -->`, `## ${name}`,
    "**用户故事:** 作为开发者，我希望读取完整契约，以便可靠生成制品。",
    "#### 验收标准", "1. WHEN 交付完成 THEN 系统 SHALL 返回可验证结果。",
  ]),
].join("\n");
const fsdText = [
  `<!-- @id:${FSD} -->`, "## 编排功能根", "所有宿主共用同一份契约。",
  "", `<!-- @id:${FSD}:generate -->`, "## 生成能力", "```yaml",
  `derives: ["${PRD}:generate"]`, "depends_on: [dependency]", "```", "生成规格定义的唯一目标。",
  "", `<!-- @id:${FSD}:dependency -->`, "## 依赖契约", "```yaml",
  `derives: ["${PRD}:dependency"]`, "```", "依赖保留参数与 Unicode：雪、🧪、é。",
  "", `<!-- @id:${FSD}:TEST -->`, "## 接口验收", "```yaml", "depends_on: [dependency]", "```", "验收交付与实现。",
].join("\n");

function tddText(id = TDD, target = TARGET, body = "严格依据完整正文实现。雪 🧪 é。"): string {
  return [`<!-- @id:${id} -->`, "## 文件级实现", "```yaml", `target_file: ${JSON.stringify(target)}`, "```", "", body].join("\n");
}

async function writeDocument(manager: NewModelManager, layer: DocLayer, id: string, content: string, opts: CreateOpts = {}): Promise<void> {
  const discussion = await manager.createDocument(layer, id, opts);
  expect(discussion.mode).toBe("discussion-context");
  if (discussion.mode !== "discussion-context") throw new Error("Expected a real discussion token");
  expect(discussion.context_token).toMatch(/^ctx-v1\./);
  const written = await manager.createDocument(layer, id, { ...opts, content, contextToken: discussion.context_token });
  expect(written.mode).toBe("written");
  expect(written).not.toHaveProperty("audit");
}

async function writeTree(root: ProjectRoot, opts: { confirmed?: boolean; rich?: boolean; body?: string; target?: string; action?: "add" | "modify" } = {}): Promise<NewModelManager> {
  const manager = new NewModelManager(root);
  const intent: CreateOpts = { action: opts.action ?? "add" };
  await writeDocument(manager, "prd", PRD, prdText, intent);
  manager.confirmLayer("prd");
  await writeDocument(manager, "fsd", FSD, fsdText, { ...intent, parent: PRD });
  manager.confirmLayer("fsd");
  if (opts.rich) {
    await writeDocument(manager, "tdd", "[TDD]-implementation", tddText("[TDD]-implementation", "src/implementation.ts"), { ...intent, parent: `${FSD}:generate` });
  }
  await writeDocument(manager, "tdd", TDD, tddText(TDD, opts.target ?? TARGET, opts.body), { ...intent, parent: `${FSD}:${opts.rich ? "TEST" : "generate"}` });
  if (opts.confirmed !== false) manager.confirmLayer("tdd");
  return manager;
}

async function fixture(opts: Parameters<typeof writeTree>[1] = {}): Promise<{ root: ProjectRoot; manager: NewModelManager }> {
  const root = makeRoot();
  new VersionManager(root).versionCreate(VERSION);
  return { root, manager: await writeTree(root, opts) };
}

function metadata(root: ProjectRoot, version = VERSION) {
  return loadModel(path.join(root.meta, "versions", `${version}.yaml`), VersionMetaSchema);
}

function deliver(root: ProjectRoot, version?: string | null): DeliveryPointer {
  const pointer = prepareDelivery(root, { tddRoot: TDD, output: "file", ...(version === undefined ? {} : { version }) });
  trackDirectory(path.dirname(pointer.bundle_path));
  return pointer;
}

function artifact(root: ProjectRoot, content = "export const generated = '雪 🧪';\r\n", target = TARGET): Buffer {
  const absolute = path.join(root.cwd, target);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
  return fs.readFileSync(absolute);
}

function deliveryInput(pointer: DeliveryPointer): GenerationDeliveryInput {
  return { version: pointer.version, tdd_root: pointer.tdd_root, target_file: pointer.target_file,
    bundle_path: pointer.bundle_path, bundle_sha256: pointer.sha256, bytes: pointer.bytes };
}

async function inProject<T>(root: ProjectRoot, operation: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(root.cwd);
  try { return await operation(); } finally { process.chdir(previous); }
}

async function mergeFixture(root: ProjectRoot): Promise<void> {
  const confirmed = await new VersionManager(root).versionConfirm(VERSION);
  expect(confirmed.passed).toBe(true);
  expect((await versionMerge(root, VERSION)).version).toBe(VERSION);
}

async function mergedReceiptFixture(policy: "report" | "block" = "report", withReceipt = true): Promise<{
  root: ProjectRoot; pointer: DeliveryPointer; artifactBytes: Buffer;
}> {
  const { root } = await fixture();
  if (policy === "block") writeLocalConfig(root.meta, { generation_receipts: { enforcement: policy } });
  const pointer = deliver(root);
  const artifactBytes = artifact(root, "export const mergedHistory = '保留原字节';\r\n");
  if (withReceipt) registerGenerationReceipt(root, { generation_token: pointer.generation_token });
  await mergeFixture(root);
  return { root, pointer, artifactBytes };
}

const scannerTdds = [
  { id: "[TDD]-implementation", target: "src/implementation.ts", parent: `${FSD}:generate`, label: "实现甲" },
  { id: TDD, target: TARGET, parent: `${FSD}:TEST`, label: "验收乙" },
] as const;

function scannerBody(label: string): string {
  return [
    Array.from({ length: 1_800 }, (_, index) =>
      `${label}:${index}: 完整 Unicode 正文 雪 🧪 e\u0301 <tag> & \\ path  尾随空格  `).join("\n"),
    `${label}:END:完整终止标记 🧭`,
  ].join("\n");
}

async function scannerFixture() {
  const root = makeRoot();
  new VersionManager(root).versionCreate(VERSION);
  const manager = new NewModelManager(root);
  await writeDocument(manager, "prd", PRD, prdText);
  manager.confirmLayer("prd");
  await writeDocument(manager, "fsd", FSD, fsdText, { parent: PRD });
  manager.confirmLayer("fsd");
  const tdds = scannerTdds.map((spec) => ({ ...spec, body: scannerBody(spec.label) }));
  for (const spec of tdds) {
    await writeDocument(manager, "tdd", spec.id, tddText(spec.id, spec.target, spec.body), { parent: spec.parent });
  }
  manager.confirmLayer("tdd");

  boundary.forbidBundleIO = true;
  const deliveries = tdds.map((spec) => {
    const delivery = prepareDelivery(root, { tddRoot: spec.id });
    expect(delivery).toMatchObject({ tdd_root: spec.id, target_file: spec.target, target_state: "absent" });
    expect(delivery.content).toContain(spec.body);
    expect(delivery.bytes).toBeGreaterThan(120_000);
    return { spec, delivery };
  });
  const artifacts = deliveries.map(({ spec }, index) =>
    artifact(root, `export const scanner${index} = '${spec.label} 雪 🧪';\r\n`, spec.target));
  deliveries.forEach(({ delivery }, index) => {
    expect(registerGenerationReceipt(root, { generation_token: delivery.generation_token }).artifact_sha256)
      .toBe(sha256(artifacts[index]!));
  });
  expect(boundary.createdBundles).toEqual([]);
  return { root, tdds, deliveries, artifacts };
}

const E3_VERSION = "v1.0";
const E3_PRD = "[PRD]-e3-generation";
const E3_FSD = "[FSD]-e3-generation";
interface E3TddSpec { id: Protocol.ChunkId; file: Protocol.SpecFile; target: Protocol.ProjectPath; marker: string; body?: string }
function e3Data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    const issues = result.details?.issues ?? [];
    const summary = issues.map(({ code, message, severity, file, chunk, field, line }) => {
      const location = [file, line, chunk, field].filter(value => value !== undefined).join(" / ");
      return `${severity} ${code}${location ? ` (${location})` : ""}: ${message}`;
    });
    throw new Error([`${label}: ${result.code}: ${result.error}`, ...summary].join(" | "));
  }
  return result.data;
}
async function e3Apply(fileSets: Foundation.WriteSet[], label: string): Promise<void> {
  e3Data(await applyFileSets({ fileSets }), label);
}

interface E3Workspace { root: string; project: Protocol.ProjectContext }

function e3Image(workspace: E3Workspace): Record<string, string> {
  return treeSnapshot({ cwd: workspace.root, root: path.dirname(workspace.project.docsRoot),
    docs: workspace.project.docsRoot, meta: workspace.project.metaRoot });
}

function writeEmptyHistoricalGraph(project: Protocol.ProjectContext): void {
  const graph = e3Data(encodeIndexedGraph({
    nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
  }), "encode the canonical historical generation graph");
  fs.writeFileSync(path.join(project.metaRoot, "specgraph.yaml"), graph);
}

// Provider-level fixtures use the actual storage codec and finite writes.
// They do not manufacture layer confirmation, interface review or TEST results.
async function e3InitializeBaseline(specs: readonly E3TddSpec[]) {
  const root = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-e3-"));
  trackDirectory(root);
  const project = { cwd: root, docsRoot: path.join(root, "project-docs", "docs"),
    metaRoot: path.join(root, "project-docs", ".meta") };
  fs.mkdirSync(project.docsRoot, { recursive: true });
  fs.mkdirSync(path.join(project.metaRoot, "versions"), { recursive: true });
  const workspace: E3Workspace = { root, project };
  const empty = e3Data(emptySpecState({ project }), "empty baseline");
  await e3Apply([empty.writes], "initialize baseline");
  writeEmptyHistoricalGraph(project);
  const before = e3Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "empty historical sources");
  expect(before.semantic.graphSchema).toBeUndefined();
  const baseline = await e3PersistSemantic(workspace, before,
    e3Semantic(project, { kind: "baseline" }, specs));
  return { ...workspace, baseline };
}

async function e3PersistSemantic(workspace: E3Workspace, before: Specs.MutationSnapshot,
  after: Specs.Snapshot): Promise<Specs.MutationSnapshot> {
  const materialized = e3Data(materializeSpecStorage({
    before, after, history: before.history, profileState: before.profileState,
  }), "materialize ordinary sources");
  if (after.version.kind === "baseline" && after.retiring.length > 0) {
    // Explicit historical provider fixture: old baseline archives are readable,
    // while current version writes use version-owned retirement decisions.
    const original = materialized.writes.changes.find(change => change.path.endsWith("/spec-retiring/baseline.json"));
    if (original?.action !== "write") throw new Error("Historical retirement fixture has no source write");
    const canonicalValue = (value: unknown): unknown => value === null || typeof value !== "object" ? value : Array.isArray(value)
      ? value.map(canonicalValue) : Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonicalValue(item)]));
    original.bytes = Buffer.from(JSON.stringify(canonicalValue({ schema: "ait-spec-retiring/1", slices: after.retiring })) + "\n");
  }
  await e3Apply([materialized.writes], "persist ordinary sources");
  const current = e3Data(await readMutationSnapshot({
    project: workspace.project, version: after.version,
  }), "read ordinary sources");
  expect(current.history).toEqual(before.history);
  return current;
}

type E3InlinePreparedDelivery = PreparedDelivery & { contentMode?: undefined };

async function e3PlanDelivery(snapshot: Specs.Snapshot, spec: E3TddSpec,
  output: "memory" | "file" = "memory", artifactAction: "write" | "delete" = "write",
  before?: Specs.Snapshot): Promise<E3InlinePreparedDelivery> {
  const inspected = e3Data(await inspectArtifact({ project: snapshot.project, target: spec.target }), "actual target");
  const artifact = inspected.state === "loaded"
    ? { state: "loaded" as const, target: inspected.target, content: inspected.content, sha256: inspected.sha256 }
    : inspected;
  const context = e3Data(buildGenerationContext({ snapshot, tdd: spec.file, artifact, artifactAction,
    ...(before === undefined ? {} : { before }) }), "complete generation context");
  return e3Data(await planDelivery({ context, snapshot, output, artifactAction }), "ordinary delivery");
}

async function e3Deliver(prepared: E3InlinePreparedDelivery) {
  const delivery = e3Data(await prepareDelivery({ prepared }), "publish delivery");
  if (delivery.output === "file") trackDirectory(path.dirname(delivery.path));
  return delivery;
}

function e3Artifact(workspace: E3Workspace, spec: E3TddSpec, bytes: Buffer): string {
  const target = path.join(workspace.root, ...spec.target.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  return target;
}

async function e3PlanReceipt(workspace: E3Workspace, snapshot: Specs.Snapshot,
  generationToken: string, spec: E3TddSpec, artifactAction: "write" | "delete" = "write",
  before?: Specs.Snapshot): Promise<PreparedGenerationResult> {
  const tokenBinding = e3Data(await resolveGenerationToken({ project: workspace.project, generationToken }), "active token");
  return e3Data(await planGenerationResult({ project: workspace.project, snapshot, generationToken,
    tokenBinding, changedFiles: [spec.target], artifactAction,
    ...(before === undefined ? {} : { before }) }), "real result");
}

function reconstructDeliveryReferences(reference: GenerationContentReferences): Buffer {
  expect(reference.mode).toBe("generation-content-references");
  expect(Object.keys(reference).sort()).toEqual(["content_refs", "mode", "texts"]);
  expect(reference.texts.every((text) => typeof text === "string")).toBe(true);
  expect(new Set(reference.texts).size).toBe(reference.texts.length);
  const texts = reference.texts.map((text) => Buffer.from(text, "utf8"));
  const sections = reference.content_refs.map(({ text_index, start_byte, end_byte }) => {
    expect([text_index, start_byte, end_byte].every(Number.isSafeInteger)).toBe(true);
    expect(text_index).toBeGreaterThanOrEqual(0);
    expect(text_index).toBeLessThan(texts.length);
    const text = texts[text_index]!;
    expect(start_byte).toBeGreaterThanOrEqual(0);
    expect(end_byte).toBeGreaterThanOrEqual(start_byte);
    expect(end_byte).toBeLessThanOrEqual(text.byteLength);
    for (const offset of [start_byte, end_byte]) {
      expect(offset === text.byteLength || (text[offset]! & 0xc0) !== 0x80, `UTF-8 boundary at ${offset}`).toBe(true);
    }
    return text.subarray(start_byte, end_byte);
  });
  return Buffer.concat(sections);
}

const ordinarySpec: E3TddSpec = {
  id: "[TDD]-e3-context", file: "tdd/[TDD]-e3-context.md",
  target: "src/e3-context.ts", marker: "complete ordinary source 雪 🧪",
};

function e3Document(
  file: Protocol.SpecFile,
  version: Protocol.VersionRef,
  layer: Protocol.Layer,
  definitions: Array<{
    id: Protocol.ChunkId;
    title: string;
    body: string;
    containingChunk: Protocol.ChunkId | null;
    role: Specs.Chunk["role"];
  }>,
): { document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } {
  const content = `# ${file}\r\n\r\n${definitions.map((definition) => [
    `<!-- @id:${definition.id} -->`,
    `## ${definition.title}`,
    definition.body,
    "",
  ].join("\r\n")).join("")}`;
  const parsed = e3Data(parseSpecDocument({ file, version, content }), `parse ${file}`);
  const facts = new Map(definitions.map((definition) => [definition.id, definition]));
  return {
    document: parsed.document,
    chunks: parsed.chunks.map((chunk) => {
      const fact = facts.get(chunk.id);
      if (fact === undefined) throw new Error(`Missing E3 chunk fact: ${chunk.id}`);
      return {
        ...chunk,
        file,
        layer,
        containingChunk: fact.containingChunk,
        role: fact.role,
      };
    }),
  };
}

function e3Semantic(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  tdds: readonly E3TddSpec[],
  retiring: Specs.RetiringSlice[] = [],
): Specs.Snapshot {
  const prdRequirements = tdds.map((spec, index) => ({
    id: `${E3_PRD}:requirement_${index + 1}` as Protocol.ChunkId,
    title: `Requirement ${index + 1}`,
    body: `**用户故事:** 作为维护者，我希望生成 ${spec.marker}，以便验证完整编排。\r\n\r\n#### 验收标准\r\n1. WHEN 执行生成 THEN 系统 SHALL 保留真实字节。`,
    containingChunk: E3_PRD as Protocol.ChunkId,
    role: "responsibility" as const,
  }));
  const prd = e3Document("prd/[PRD]-e3-generation.md", version, "prd", [
    {
      id: E3_PRD,
      title: "E3 generation product",
      body: "完整交付、回执和有限原态回退。",
      containingChunk: null,
      role: "root",
    },
    ...prdRequirements,
  ]);
  const fsdResponsibilities = tdds.map((spec, index) => ({
    id: `${E3_FSD}:artifact_${index + 1}` as Protocol.ChunkId,
    title: `Artifact ${index + 1}`,
    body: `生成 ${spec.marker}。\r\n\r\n### 对外接口\r\nexport function artifact${index + 1}(): Uint8Array;`,
    containingChunk: E3_FSD as Protocol.ChunkId,
    role: "responsibility" as const,
  }));
  const fsd = e3Document("fsd/[FSD]-e3-generation.md", version, "fsd", [
    {
      id: E3_FSD,
      title: "E3 generation module",
      body: "模块边界。\r\n\r\n### 对外接口\r\nexport interface GenerationBoundary { ready: true }",
      containingChunk: null,
      role: "root",
    },
    ...fsdResponsibilities,
  ]);
  const tddDocuments = tdds.map((spec) => e3Document(spec.file, version, "tdd", [{
    id: spec.id,
    title: spec.marker,
    body: `target_file: ${spec.target}\r\n${spec.body ?? spec.marker + " 完整文件设计。"}`,
    containingChunk: null,
    role: "root",
  }]));
  const chunks = [...prd.chunks, ...fsd.chunks, ...tddDocuments.flatMap((entry) => entry.chunks)]
    .sort((left, right) => left.id.localeCompare(right.id, "en"));
  const documents = [prd.document, fsd.document, ...tddDocuments.map((entry) => entry.document)]
    .sort((left, right) => left.file.localeCompare(right.file, "en"));
  const edges = ([
    { src: E3_PRD, dst: E3_FSD, rel: "derives" },
    ...tdds.flatMap((spec, index): Specs.Edge[] => [
      { src: prdRequirements[index]!.id, dst: fsdResponsibilities[index]!.id, rel: "derives" },
      { src: fsdResponsibilities[index]!.id, dst: spec.id, rel: "details" },
    ]),
  ] satisfies Specs.Edge[]).sort((left, right) =>
    `${left.rel}\0${left.src}\0${left.dst}`.localeCompare(
      `${right.rel}\0${right.src}\0${right.dst}`,
      "en",
    ));
  const withoutRevision: Omit<Specs.Snapshot, "revision"> = {
    profile: "spec-evolution/1",
    project: structuredClone(project),
    version: structuredClone(version),
    chunks,
    edges,
    documents,
    artifacts: tdds.map((spec) => ({
      tdd: spec.file,
      owner: spec.id,
      target: spec.target,
    })).sort((left, right) => left.tdd.localeCompare(right.tdd, "en")),
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: structuredClone(retiring),
  };
  return {
    ...withoutRevision,
    revision: e3Data(hashSnapshot(withoutRevision), "hash E3 semantic snapshot"),
  };
}

function e3RetireTdd(
  before: Specs.Snapshot,
  spec: E3TddSpec,
): Specs.Snapshot {
  const retiring: Specs.RetiringSlice = {
    id: `retire-${spec.id.replace(/[^A-Za-z0-9_-]/g, "_")}`,
    sourceRevision: before.revision,
    roots: [spec.id],
    chunks: structuredClone(before.chunks),
    documents: structuredClone(before.documents),
    edges: structuredClone(before.edges),
    artifacts: structuredClone(before.artifacts),
    testCoverage: structuredClone(before.testCoverage),
    interfaceExports: structuredClone(before.interfaceExports),
    dependencyUses: structuredClone(before.dependencyUses),
    reason: "approved source-only artifact retirement",
    obligations: [{ owner: spec.id, target: spec.target, evidenceId: null }],
  };
  const removedIds = new Set(before.chunks.filter((chunk) => chunk.file === spec.file).map((chunk) => chunk.id));
  const withoutRevision: Omit<Specs.Snapshot, "revision"> = {
    ...structuredClone(before),
    chunks: before.chunks.filter((chunk) => !removedIds.has(chunk.id)),
    documents: before.documents.filter((document) => document.file !== spec.file),
    edges: before.edges.filter((edge) => !removedIds.has(edge.src) && !removedIds.has(edge.dst)),
    artifacts: before.artifacts.filter((artifactBinding) => artifactBinding.tdd !== spec.file),
    retiring: [retiring],
  };
  delete (withoutRevision as Partial<Specs.Snapshot>).revision;
  return {
    ...withoutRevision,
    revision: e3Data(hashSnapshot(withoutRevision), "hash retiring E3 semantic snapshot"),
  };
}

describe("unit_context_delivery | ordinary complete delivery", () => {
  it("preserves complete Unicode sources and loaded targets across memory and external-file carriers", async () => {
    const spec = { ...ordinarySpec, body: "完整设计 雪 🧪 e\u0301  \r\nEND_FULL_SOURCE" };
    const workspace = await e3InitializeBaseline([spec]);
    const raw = Buffer.from("export const before = '雪';  \r\n");
    e3Artifact(workspace, spec, raw);
    const filePrepared = await e3PlanDelivery(workspace.baseline.semantic, spec, "file");
    const file = await e3Deliver(filePrepared);
    if (file.output !== "file") throw new Error("Expected file carrier");
    const bytes = fs.readFileSync(file.path);
    expect(path.isAbsolute(file.path)).toBe(true);
    expect(path.relative(workspace.root, file.path).startsWith("..")).toBe(true);
    expect(bytes.byteLength).toBe(file.bytes);
    expect(sha256(bytes)).toBe(file.sha256);
    expect(bytes.toString("utf8")).toContain(spec.body);
    expect(bytes.toString("utf8")).toContain(raw.toString("utf8"));
    const context = filePrepared.context;
    const keys = context.items.map((item) => JSON.stringify([item.source, item.projection, item.view]));
    expect(new Set(keys).size).toBe(keys.length);
    expect(context.items.some((item) => item.roles.includes("requirement"))).toBe(true);
    expect(context.items.some((item) => item.roles.includes("target"))).toBe(true);
    for (const item of context.items) {
      expect(context.content).toContain(item.content);
      expect(item.reasons.length).toBeGreaterThan(0);
      expect(item.origins.length).toBeGreaterThan(0);
    }
    boundary.forbidBundleIO = true;
    const memory = await e3Deliver(await e3PlanDelivery(workspace.baseline.semantic, spec));
    boundary.forbidBundleIO = false;
    if (memory.output !== "memory") throw new Error("Expected memory carrier");
    expect(Buffer.from(memory.content, "utf8")).toEqual(bytes);
    expect(memory).toMatchObject({ bytes: file.bytes, sha256: file.sha256 });
    expect(memory.token).not.toBe(file.token);
    expect(memory).not.toHaveProperty("path");
    expect(await resolveGenerationToken({ project: workspace.project, generationToken: file.token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    const records = e3Data(await readGenerationRecords({
      project: workspace.project, version: { kind: "baseline" }, mode: "historical",
    }), "ordinary delivery history");
    expect(records.deliveries.filter((entry) => entry.active)).toEqual([memory.record]);
    expect(records.deliveries.find((entry) => entry.id === file.record.id)).toEqual({ ...file.record, active: false });
    expect(records.receipts).toEqual([]);
    const target = path.join(workspace.root, spec.target);
    fs.unlinkSync(target);
    expect(e3Data(await inspectArtifact({ project: workspace.project, target: spec.target }), "absent target"))
      .toEqual({ state: "absent", target: spec.target });
    fs.mkdirSync(target);
    const unreadable = e3Data(await inspectArtifact({ project: workspace.project, target: spec.target }), "unreadable target");
    expect(unreadable.state).toBe("unreadable");
    expect(buildGenerationContext({ snapshot: workspace.baseline.semantic, tdd: spec.file, artifact: unreadable }).ok).toBe(false);
    expectNoOrchestration(memory);
    expectNoOrchestration(file);
  });

  it("preserves the earlier real receipt and token when ordinary file publication fails", async () => {
    const workspace = await e3InitializeBaseline([ordinarySpec]);
    const first = await e3Deliver(await e3PlanDelivery(workspace.baseline.semantic, ordinarySpec));
    e3Artifact(workspace, ordinarySpec, Buffer.from("export const actual = 'prior bytes';\r\n"));
    const receipt = e3Data(await recordGenerationResult({
      prepared: await e3PlanReceipt(workspace, workspace.baseline.semantic, first.token, ordinarySpec),
    }), "initial real receipt");
    const prepared = await e3PlanDelivery(workspace.baseline.semantic, ordinarySpec, "file");
    if (prepared.carrier.output !== "file") throw new Error("Expected file carrier");
    const carrier = prepared.carrier.path;
    trackDirectory(path.dirname(carrier));
    const before = e3Image(workspace);
    const referencePlan = e3Data(await planDelivery({ context: prepared.context, snapshot: workspace.baseline.semantic,
      output: "memory", contentMode: "references" }), "plan references from the same ordinary sources");
    const invalid = structuredClone(referencePlan);
    const reference = JSON.parse(invalid.context.content) as GenerationContentReferences;
    const textIndex = reference.texts.findIndex((text) => text.includes("雪"));
    expect(textIndex).toBeGreaterThanOrEqual(0);
    const text = reference.texts[textIndex]!;
    const range = reference.content_refs.find(({ text_index }) => text_index === textIndex)!;
    range.end_byte = Buffer.byteLength(text.slice(0, text.indexOf("雪"))) + 1;
    invalid.context.content = JSON.stringify(reference);
    expect(await prepareDelivery({ prepared: invalid })).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
    expect(await resolveGenerationToken({ project: workspace.project, generationToken: invalid.registration.token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(e3Image(workspace)).toEqual(before);
    const originalRename = fs.promises.rename.bind(fs.promises);
    let injected = false;
    const rename = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (!injected && path.resolve(String(to)) === path.resolve(carrier)) {
        injected = true;
        throw Object.assign(new Error("selected carrier write failure"), { code: "EIO" });
      }
      return originalRename(from, to);
    });
    const result = await prepareDelivery({ prepared }).finally(() => rename.mockRestore());
    expect(injected).toBe(true);
    expect(result.ok).toBe(false);
    expect(e3Image(workspace)).toEqual(before);
    const records = e3Data(await readGenerationRecords({
      project: workspace.project, version: { kind: "baseline" }, mode: "historical",
    }), "records after publication failure");
    expect(records.receipts).toEqual([receipt]);
    expect(e3Data(await resolveGenerationToken({
      project: workspace.project, generationToken: first.token,
    }), "previous token").deliveryId).toBe(first.record.id);
  });
});

describe("unit_generation_receipts | ordinary evidence and current validity", () => {
  it("requires real changed bytes and preserves immutable history while current bytes and active evidence change", async () => {
    const workspace = await e3InitializeBaseline([ordinarySpec]);
    const delivery = await e3Deliver(await e3PlanDelivery(workspace.baseline.semantic, ordinarySpec));
    const tokenBinding = e3Data(await resolveGenerationToken({
      project: workspace.project, generationToken: delivery.token,
    }), "real token binding");
    const input = { project: workspace.project, snapshot: workspace.baseline.semantic,
      generationToken: delivery.token, tokenBinding, changedFiles: [ordinarySpec.target] };
    const beforeRejected = e3Image(workspace);
    expect(await planGenerationResult(input)).toMatchObject({ ok: false, code: "GENERATION_INVALID" });
    expect(await planGenerationResult({ ...input, changedFiles: [ordinarySpec.target, "src/other.ts"] }))
      .toMatchObject({ ok: false, code: "GENERATION_INVALID" });
    expect(await planGenerationResult({ ...input, artifactAction: "delete" }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(e3Image(workspace)).toEqual(beforeRejected);
    const generated = Buffer.from("export const generated = 'real 雪 🧪';  \r\n");
    const target = e3Artifact(workspace, ordinarySpec, generated);
    const receipt = e3Data(await recordGenerationResult({
      prepared: e3Data(await planGenerationResult(input), "real changed result"),
    }), "real written receipt");
    expect(receipt).toMatchObject({ deliveryId: delivery.record.id, tdd: ordinarySpec.file,
      target: ordinarySpec.target, artifactAction: "write", artifactSha256: sha256(generated), active: true });
    const records = e3Data(await readGenerationRecords({
      project: workspace.project, version: { kind: "baseline" },
    }), "valid current receipt");
    expect(records.check.passed).toBe(true);
    expect(records.receipts).toEqual([receipt]);
    expect(records.reuses).toEqual([]);
    fs.writeFileSync(target, "different current bytes\r\n");
    const beforeRead = e3Image(workspace);
    const current = e3Data(await readGenerationRecords({
      project: workspace.project, version: { kind: "baseline" },
    }), "changed current artifact");
    expect(current.check.passed).toBe(false);
    expect(current.check.issues).toEqual(expect.arrayContaining([expect.objectContaining({ file: ordinarySpec.target })]));
    const history = e3Data(await readGenerationRecords({
      project: workspace.project, version: { kind: "baseline" }, mode: "historical",
    }), "immutable historical receipt");
    expect(history.receipts).toEqual([receipt]);
    expect(history.ledger).toEqual(records.ledger);
    expect(e3Image(workspace)).toEqual(beforeRead);
    const empty = e3Data(proposeGenerationInvalidation({
      records: history, affectedTdds: [], reason: "no affected owner",
    }), "empty invalidation");
    expect(empty.ids).toEqual([]);
    expect(empty.writes.changes).toEqual([]);
    const invalidation = e3Data(proposeGenerationInvalidation({
      records: history, affectedTdds: [ordinarySpec.file], reason: "explicit design rework",
    }), "ordinary invalidation");
    expect(invalidation.ids).toEqual([delivery.record.id, receipt.id].sort());
    await e3Apply([invalidation.writes], "persist ordinary invalidation");
    const inactive = e3Data(await readGenerationRecords({
      project: workspace.project, version: { kind: "baseline" }, mode: "historical",
    }), "inactive history");
    expect(inactive.ledger.records).toEqual(records.ledger.records);
    expect(inactive.receipts).toEqual([{ ...receipt, active: false }]);
    expect(await resolveGenerationToken({ project: workspace.project, generationToken: delivery.token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
  });

  it("requires new-format evidence under report policy and rejects corrupt records instead of returning empty state", async () => {
    const workspace = await e3InitializeBaseline([ordinarySpec]);
    e3Artifact(workspace, ordinarySpec, Buffer.from("unreceipted actual bytes\r\n"));
    writeLocalConfig(workspace.project.metaRoot, { generation_receipts: { enforcement: "report" } });
    const before = e3Image(workspace);
    const report = e3Data(await verifyGeneration({ project: workspace.project,
      version: { kind: "baseline" }, snapshot: workspace.baseline.semantic,
      changedFiles: [ordinarySpec.target] }), "new-format required evidence");
    expect(report.passed).toBe(false);
    expect(report.issues).toEqual(expect.arrayContaining([expect.objectContaining({ file: ordinarySpec.target })]));
    expect(e3Image(workspace)).toEqual(before);
    const ledger = e3Data(await Evidence.readRecords({
      project: workspace.project, version: { kind: "baseline" }, kind: "generation",
    }), "ordinary empty ledger");
    const index = path.resolve(workspace.root, ...ledger.index.path.split("/"));
    fs.mkdirSync(path.dirname(index), { recursive: true });
    fs.writeFileSync(index, '{"schema":"broken"}\n');
    const damaged = e3Image(workspace);
    expect(await readGenerationRecords({ project: workspace.project, version: { kind: "baseline" } }))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(e3Image(workspace)).toEqual(damaged);
  });
});

describe("unit_generation_receipts | v043_shared_generation_sources", () => {
  const specs: E3TddSpec[] = [
    { id: "[TDD]-shared_first", file: "tdd/[TDD]-shared_first.md", target: "src/shared-first.ts", marker: "first complete source 雪" },
    { id: "[TDD]-shared_second", file: "tdd/[TDD]-shared_second.md", target: "src/shared-second.ts", marker: "second complete source 🧪" },
    { id: "[TDD]-shared_provider", file: "tdd/[TDD]-shared_provider.md", target: "src/shared-provider.ts", marker: "shared public provider" },
  ];
  const consumer = `${E3_FSD}:artifact_1`, provider = `${E3_FSD}:artifact_3`;

  function rehash(snapshot: Specs.Snapshot): Specs.Snapshot {
    const { revision: _revision, ...body } = snapshot;
    return { ...body, revision: e3Data(hashSnapshot(body), "hash observed source fixture") };
  }

  function replaceDocument(snapshot: Specs.Snapshot, file: string, content: string): Specs.Snapshot {
    const previous = snapshot.documents.find((document) => document.file === file)!;
    const parsed = e3Data(parseSpecDocument({ file, version: previous.version, content }), "parse changed observed document");
    snapshot.documents = snapshot.documents.map((document) => document.file === file ? parsed.document : document);
    snapshot.chunks = snapshot.chunks.map((chunk) => {
      if (chunk.file !== file) return chunk;
      const actual = parsed.chunks.find((entry) => entry.id === chunk.id)!;
      return { ...chunk, ...actual, containingChunk: chunk.containingChunk, role: chunk.role };
    });
    return rehash(snapshot);
  }

  async function recordedSources() {
    // These are provider-composition inputs, parsed and persisted by the real
    // source codec. They do not claim a layer confirmation or TEST result.
    const workspace = await e3InitializeBaseline(specs);
    const dependent = structuredClone(workspace.baseline.semantic);
    dependent.edges.push({ src: consumer, dst: provider, rel: "depends_on" },
      { src: `${E3_FSD}:artifact_2`, dst: provider, rel: "depends_on" });
    dependent.edges.sort((left, right) => `${left.rel}\0${left.src}\0${left.dst}`
      .localeCompare(`${right.rel}\0${right.src}\0${right.dst}`, "en"));
    const current = await e3PersistSemantic(workspace, workspace.baseline, rehash(dependent));
    const receiptIds: string[] = [];
    for (const spec of specs) {
      const delivery = await e3Deliver(await e3PlanDelivery(current.semantic, spec));
      e3Artifact(workspace, spec, Buffer.from(`export const value = ${JSON.stringify(spec.marker)};  \r\n`));
      const receipt = e3Data(await recordGenerationResult({
        prepared: await e3PlanReceipt(workspace, current.semantic, delivery.token, spec),
      }), "actual shared-source receipt");
      receiptIds.push(receipt.id);
    }
    const snapshot = e3Data(await readMutationSnapshot({ project: workspace.project,
      version: { kind: "baseline" } }), "observed actual source").semantic;
    return { workspace, snapshot, receiptIds: receiptIds.sort() };
  }

  it("shares one real resolver, chunk reader and configuration across unchanged artifacts without rebuilding bundles", async () => {
    const { workspace, snapshot, receiptIds } = await recordedSources();
    const before = e3Image(workspace);
    const resolver = vi.spyOn(SourceSelection, "createSourceResolver");
    const reader = vi.spyOn(ChunkParsing, "createChunkReader");
    const parser = vi.spyOn(ChunkParsing, "parseSpecDocument");
    const configuration = vi.spyOn(ConfigurationReads, "readConfiguration");
    const readSnapshot = vi.spyOn(SnapshotReads, "readMutationSnapshot");
    const context = vi.spyOn(CodegenContext, "buildGenerationContext");
    const materialize = vi.spyOn(SourceSelection, "materializeSources");
    const input = { project: workspace.project, version: snapshot.version, observed: { snapshot } };
    const records = e3Data(await readGenerationRecords(input), "shared observed receipt read");
    expect(records.check).toMatchObject({ passed: true, issues: [] });
    expect(records.receipts.map((receipt) => receipt.id).sort()).toEqual(receiptIds);
    expect(records.receipts.every((receipt) => receipt.active)).toBe(true);
    expect(records.reuses).toEqual([]);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(configuration).toHaveBeenCalledTimes(1);
    expect(readSnapshot).not.toHaveBeenCalled();
    expect(context).not.toHaveBeenCalled();
    expect(materialize).not.toHaveBeenCalled();
    const fsd = snapshot.documents.find((document) => document.file.startsWith("fsd/"))!;
    expect(parser.mock.calls.filter(([input]) => input.file === fsd.file)).toHaveLength(1);
    const parsed = parser.mock.results.find((result) => result.type === "return"
      && result.value.ok && result.value.data.document.file === fsd.file)?.value;
    expect(parsed).toMatchObject({ ok: true, data: { document: { content: fsd.content, sha256: fsd.sha256 } } });
    expect(records.ledger.records.some((record) => record.manifest.sources.some((source) =>
      source.id === provider && source.projection === "public-interface"))).toBe(true);
    const ordinary = e3Data(await readGenerationRecords({ project: workspace.project,
      version: snapshot.version }), "same records without observed input");
    expect(ordinary).toEqual(records);
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(reader).toHaveBeenCalledTimes(2);
    expect(readSnapshot).toHaveBeenCalledTimes(1);
    expect(context).not.toHaveBeenCalled();
    expect(materialize).not.toHaveBeenCalled();
    expect(e3Image(workspace)).toEqual(before);
  });

  it.each([
    ["missing document", "SOURCE_MISSING", "snapshot.documents",
      `snapshot chunk ${specs[0]!.id} has no complete document snapshot`],
    ["changed document bytes", "SOURCE_INVALID", "snapshot.documents",
      `snapshot document ${specs[0]!.file} SHA-256 does not match its bytes`],
    ["changed chunk hash", "SOURCE_INVALID", `snapshot.documents.${specs[0]!.file}.chunks[0]`,
      `snapshot range ${specs[0]!.id} does not match its chunk source`],
    ["duplicate target owner", "SOURCE_INVALID", "snapshot.artifacts",
      `snapshot.artifacts contains duplicate identity ["${specs[1]!.file}","${specs[1]!.id}"]`],
  ] as const)("rejects %s in a malformed observed snapshot without writing", async (failure, code, field, message) => {
    const { workspace, snapshot } = await recordedSources();
    const changed = structuredClone(snapshot);
    const first = specs[0]!;
    if (failure === "missing document") changed.documents = changed.documents.filter((document) => document.file !== first.file);
    if (failure === "changed document bytes") changed.documents.find((document) => document.file === first.file)!.content += "\r\nchanged actual source bytes";
    if (failure === "changed chunk hash") changed.chunks.find((chunk) => chunk.id === first.id)!.source.sha256 = "0".repeat(64);
    if (failure === "duplicate target owner") changed.artifacts.push({ tdd: specs[1]!.file, owner: specs[1]!.id, target: first.target });
    // Intentionally malformed observations must reach the provider's validation
    // boundary directly; hashSnapshot would reject them while building the fixture.
    const before = e3Image(workspace);
    expect(await readGenerationRecords({ project: workspace.project,
      version: snapshot.version, observed: { snapshot: changed } })).toEqual({
      ok: false, code, error: message,
      details: { issues: [{ code, message, severity: "block", field }], retryable: false, effect: "none" },
    });
    expect(e3Image(workspace)).toEqual(before);
  });

  it.each(["changed provider interface", "added dependency", "removed dependency"] as const)(
    "still rejects %s with a supplied complete observation", async (failure) => {
      const { workspace, snapshot } = await recordedSources();
      let changed = structuredClone(snapshot);
      const first = specs[0]!;
      if (failure === "changed provider interface") {
        const fsd = changed.documents.find((document) => document.file.startsWith("fsd/"))!;
        changed = replaceDocument(changed, fsd.file,
          fsd.content.replace("export function artifact3(): Uint8Array;", "export function artifact3(input: string): Uint8Array;"));
        expect(changed.documents.find((document) => document.file === fsd.file)!.sha256).not.toBe(fsd.sha256);
      }
      if (failure === "added dependency") {
        const history = e3Data(await readGenerationRecords({ project: workspace.project,
          version: snapshot.version, tdd: first.file, mode: "historical" }), "original dependency manifest");
        expect(history.ledger.records.filter((record) => history.deliveries.some((delivery) => delivery.id === record.id))
          .every((record) => !record.manifest.sources.some((source) => source.id === `${E3_FSD}:artifact_2`))).toBe(true);
        changed.edges.push({ src: consumer, dst: `${E3_FSD}:artifact_2`, rel: "depends_on" });
      }
      if (failure === "removed dependency") changed.edges = changed.edges.filter((edge) =>
        !(edge.rel === "depends_on" && edge.src === consumer && edge.dst === provider));
      changed = rehash(changed);
      const before = e3Image(workspace);
      const current = e3Data(await readGenerationRecords({ project: workspace.project,
        version: snapshot.version, observed: { snapshot: changed } }), failure);
      expect(current.check.passed).toBe(false);
      expect(current.check.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "GENERATION_SPEC_CHANGED", file: first.file }),
      ]));
      expect(e3Image(workspace)).toEqual(before);
    });

  it("checks observed scope and full identity while historical reads preserve their original sources", async () => {
    const { workspace, snapshot, receiptIds } = await recordedSources();
    const input = { project: workspace.project, version: snapshot.version };
    const before = e3Image(workspace);
    expect(await readGenerationRecords({ ...input, observed: { snapshot: { ...snapshot, revision: "0".repeat(64) } } }))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    const foreign = { ...snapshot, project: { ...snapshot.project, cwd: path.join(workspace.root, "another-project") } };
    expect(await readGenerationRecords({ ...input, observed: { snapshot: foreign } }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(await readGenerationRecords({ ...input, observed: { snapshot: { ...snapshot, version: { kind: "version", id: "v9.9" } } } }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    const historical = e3Data(await readGenerationRecords({ ...input, mode: "historical", observed: { snapshot: foreign } }), "original historical scope");
    expect(historical.check).toMatchObject({ passed: true, issues: [] });
    expect(historical.receipts.map((receipt) => receipt.id).sort()).toEqual(receiptIds);
    expect(historical).toEqual(e3Data(await readGenerationRecords({ ...input, mode: "historical" }), "history without caller observation"));
    expect(e3Image(workspace)).toEqual(before);
  });

  it.each(["changed", "absent"] as const)("reads actual %s artifact bytes again between observed calls", async (state) => {
    const { workspace, snapshot } = await recordedSources();
    const input = { project: workspace.project, version: snapshot.version, observed: { snapshot } };
    expect(e3Data(await readGenerationRecords(input), "unchanged current artifacts").check.passed).toBe(true);
    const first = specs[0]!, target = path.join(workspace.root, first.target);
    if (state === "changed") fs.writeFileSync(target, "export const changed = 'different actual bytes';\r\n");
    else fs.unlinkSync(target);
    const before = e3Image(workspace);
    const current = e3Data(await readGenerationRecords(input), "changed actual artifact observation");
    expect(current.check.passed).toBe(false);
    expect(current.check.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: first.target }),
    ]));
    expect(e3Image(workspace)).toEqual(before);
  });

  it("reloads the actual generation policy between calls that share the same observed design", async () => {
    const { workspace, snapshot } = await recordedSources();
    const input = { project: workspace.project, version: snapshot.version, observed: { snapshot } };
    expect(e3Data(await readGenerationRecords(input), "original generation policy").check.passed).toBe(true);
    writeLocalConfig(workspace.project.metaRoot, { generation_receipts: { enforcement: "block" } });
    const before = e3Image(workspace);
    const current = e3Data(await readGenerationRecords(input), "changed actual generation policy");
    expect(current.check.passed).toBe(false);
    expect(current.check.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "GENERATION_SPEC_CHANGED", file: specs[0]!.file,
        message: expect.stringContaining("generation-policy") }),
    ]));
    expect(e3Image(workspace)).toEqual(before);
  });
});

describe("unit_generation_receipts | ordinary reuse", () => {
  it("v043_reuse_without_originals | keeps one immutable reuse record across later ordinary owner calls and rejects actual byte drift", async () => {
    // Provider composition test: origin is captured by a real legacy migration
    // open. The caller combines the real reuse and specification writes;
    // this does not claim Lifecycle.tdd.confirm or acceptance has run.
    const reuseTarget = "src/reuse-artifact.ts";
    const root = makeRoot();
    // The legacy merge needs both repositories already in place to bind its
    // document commit and matching host artifact through the real merge path.
    for (const cwd of [root.cwd, root.root]) {
      execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "ignore" });
    }
    fs.writeFileSync(path.join(root.cwd, ".gitignore"), "/project-docs/\n", "utf8");
    writeRepositories(root.cwd, { hostUrl: root.cwd, docsUrl: root.root, hostBranch: "main", docsBranch: "main" });
    for (const cwd of [root.cwd, root.root]) {
      execFileSync("git", ["add", "--all"], { cwd, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "initialize isolated legacy reuse repository"], { cwd, stdio: "ignore" });
    }
    const versions = new VersionManager(root);
    versions.versionCreate(VERSION);
    const manager = new NewModelManager(root);
    await writeDocument(manager, "prd", PRD, prdText);
    manager.confirmLayer("prd");
    await writeDocument(manager, "fsd", FSD, fsdText, { parent: PRD });
    manager.confirmLayer("fsd");
    await writeDocument(manager, "tdd", TDD,
      tddText(TDD, reuseTarget).replace(`target_file: ${JSON.stringify(reuseTarget)}`, `target_file: ${reuseTarget}`),
      { parent: `${FSD}:generate` });
    manager.confirmLayer("tdd");
    const delivered = prepareDelivery(root, { tddRoot: TDD, output: "memory" });
    artifact(root, "export const originalReuse = 'real bytes';\r\n", reuseTarget);
    registerGenerationReceipt(root, { generation_token: delivered.generation_token });
    const confirmed = await versions.versionConfirm(VERSION);
    expect(confirmed.passed).toBe(true);
    const merged = await versionMerge(root, VERSION);
    expect(merged).toMatchObject({ version: VERSION, git: "committed", tag_created: true, commit: expect.any(String) });
    const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
    const preflight = e3Data(await readMigrationPreflight({ project }), "reuse origin preflight");
    expect(preflight).toMatchObject({ sourceProfile: "legacy-v019", docsCommit: merged.commit, hostCommit: confirmed.code_result });
    const opened = e3Data(await openVersion({ project, version: E3_VERSION, migration: {
      protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint,
    } }), "open real reuse migration");
    expect(opened.basedOn).toBe(VERSION);
    const before = e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: E3_VERSION } }), "read real reuse origin");
    const origin = before.semantic.migration!;
    const source = origin.artifacts.find((entry) => entry.path === reuseTarget)!;
    expect(source.sha256).toBe(sha256(fs.readFileSync(path.join(root.cwd, reuseTarget))));
    const spec = { id: "[TDD]-reuse_artifact", file: "tdd/[TDD]-reuse_artifact.md", target: reuseTarget, marker: "compatible original bytes" };
    // Use the actual converted format for the current provider input. The captured origin is still legacy.
    expect(before.semantic.graphSchema).toBe("ait-specgraph/2");
    const candidate = e3Semantic(project, { kind: "version", id: E3_VERSION }, [spec]);
    candidate.graphSchema = "ait-specgraph/2";
    candidate.projection = "indexed/1";
    candidate.edges = candidate.edges.filter(({ src, rel }) => rel !== "derives" || src === E3_PRD);
    candidate.artifacts = [{ owner: spec.id, target: reuseTarget }];
    candidate.migration = {
      ...structuredClone(origin),
      dispositions: { ...structuredClone(origin.dispositions), artifacts: [{
        source_path: reuseTarget, before_sha256: source.sha256, action: "reuse", target_owner_chunk: spec.id,
        reason: "owner input explicitly keeps the original path and compatible design",
      }] },
      artifactStates: [{ sourcePath: reuseTarget, targetOwnerChunk: spec.id, action: "reuse", status: "pending",
        beforeSha256: source.sha256, currentSha256: source.sha256, evidenceId: null }],
    };
    const { revision: _candidateRevision, ...candidateBody } = candidate;
    candidate.revision = e3Data(hashSnapshot(candidateBody), "hash reuse candidate source");
    const design = await e3PersistSemantic({ root: root.cwd, project }, before, candidate);
    const generationDirectory = path.join(root.meta, "generation", E3_VERSION);
    const originalsIndex = path.join(generationDirectory, "originals.json");
    const originalsBytes = path.join(generationDirectory, "originals");
    expect(fs.existsSync(originalsIndex)).toBe(false);
    expect(fs.existsSync(originalsBytes)).toBe(false);
    const first = e3Data(await planArtifactReuses({ snapshot: design.semantic, mutationId: "orchestration-first-reuse",
      recordedAt: "2026-11-08T12:00:00.000Z" }), "plan first real artifact reuse");
    expect(first.records).toHaveLength(1);
    expect(first.evidenceRecords).toHaveLength(1);
    expect(first.writes.changes.filter((change) => /\/originals(?:\/|\.json$)/.test(change.path))).toEqual([]);
    expect(fs.existsSync(originalsIndex)).toBe(false);
    expect(fs.existsSync(originalsBytes)).toBe(false);
    const reuse = first.records[0]!;
    expect(reuse).toMatchObject({ target: reuseTarget, sourcePath: reuseTarget, beforeSha256: source.sha256,
      artifactSha256: source.sha256, baselineFingerprint: preflight.baselineFingerprint, active: true });
    const after = structuredClone(design.semantic);
    after.migration!.artifactStates[0] = { ...after.migration!.artifactStates[0]!, status: "verified", evidenceId: reuse.id };
    const { revision: _afterRevision, ...afterBody } = after;
    after.revision = e3Data(hashSnapshot(afterBody), "hash reuse participant after-state");
    const materialized = e3Data(materializeSpecStorage({ before: design, after, history: design.history,
      profileState: design.profileState }), "materialize real reuse participant");
    await e3Apply([first.writes, materialized.writes], "ordinary provider reuse composition");
    const current = e3Data(await readMutationSnapshot({ project, version: after.version }), "read committed provider reuse");
    const records = e3Data(await readGenerationRecords({ project, version: after.version, mode: "current" }), "read standalone reuse evidence");
    expect(records.check).toMatchObject({ passed: true, issues: [] });
    expect(records.receipts).toEqual([]);
    expect(records.reuses).toEqual([reuse]);
    expect(e3Data(await readVersionArtifacts({ project, version: E3_VERSION }), "no originals for unchanged reuse").entries).toEqual([]);
    expect(fs.existsSync(originalsIndex)).toBe(false);
    expect(fs.existsSync(originalsBytes)).toBe(false);
    expect(e3Data(await readGenerationRecords({ project, version: after.version,
      observed: { snapshot: current.semantic } }), "observed reuse without protected copies")).toEqual(records);
    for (const mutationId of [first.mutationId, "orchestration-next-reuse"]) {
      const next = e3Data(await planArtifactReuses({ snapshot: current.semantic, mutationId,
        recordedAt: "2026-11-08T12:01:00.000Z" }), "plan unchanged verified reuse");
      expect(next.records).toEqual(first.records);
      expect(next.evidenceRecords).toEqual(first.evidenceRecords);
      expect(next.writes.changes).toEqual([]);
    }
    expect(fs.existsSync(originalsIndex)).toBe(false);
    expect(fs.existsSync(originalsBytes)).toBe(false);
    // Explicit negative fixture: change the persisted round identity, while
    // the observed complete design and actual reused artifact stay identical.
    const lifecyclePath = path.join(root.meta, "spec-lifecycle", E3_VERSION + ".json");
    const lifecycleBytes = fs.readFileSync(lifecyclePath);
    const lifecycle = JSON.parse(lifecycleBytes.toString("utf8"));
    expect(lifecycle.schema).toBe("ait-layer-current/1");
    fs.writeFileSync(lifecyclePath, JSON.stringify({ ...lifecycle, instanceId: lifecycle.instanceId + "-another-round" }) + "\n");
    try {
      const beforeRead = treeSnapshot(root);
      const changedRound = e3Data(await readGenerationRecords({ project, version: after.version,
        observed: { snapshot: current.semantic } }), "observed design with a different actual round");
      expect(changedRound.check.passed).toBe(false);
      expect(changedRound.check.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "GENERATION_SPEC_CHANGED", file: spec.file }),
      ]));
      expect(treeSnapshot(root)).toEqual(beforeRead);
    } finally {
      fs.writeFileSync(lifecyclePath, lifecycleBytes);
    }
    expect(e3Data(await readGenerationRecords({ project, version: after.version,
      observed: { snapshot: current.semantic } }), "restored real working round").check.passed).toBe(true);
    if (process.platform !== "win32") {
      const target = path.join(root.cwd, reuseTarget), mode = fs.statSync(target).mode & 0o777;
      fs.chmodSync(target, mode ^ 0o100);
      try {
        expect(await planArtifactReuses({ snapshot: current.semantic, mutationId: "orchestration-mode-drift-reuse",
          recordedAt: "2026-11-08T12:01:30.000Z" })).toMatchObject({ ok: false, code: "MIGRATION_STALE" });
        const changedMode = e3Data(await readGenerationRecords({ project, version: after.version,
          observed: { snapshot: current.semantic } }), "actual reuse mode drift without originals");
        expect(changedMode.check.passed).toBe(false);
        expect(changedMode.check.issues).toEqual(expect.arrayContaining([
          expect.objectContaining({ code: "MIGRATION_STALE", file: spec.file }),
        ]));
      } finally {
        fs.chmodSync(target, mode);
      }
    }
    fs.appendFileSync(path.join(root.cwd, reuseTarget), "// unauthorized drift\n");
    const beforeRejected = treeSnapshot(root);
    expect(await planArtifactReuses({ snapshot: current.semantic, mutationId: "orchestration-drift-reuse",
      recordedAt: "2026-11-08T12:02:00.000Z" })).toMatchObject({ ok: false, code: "MIGRATION_STALE", details: { effect: "none" } });
    const stale = e3Data(await readGenerationRecords({ project, version: after.version,
      observed: { snapshot: current.semantic } }), "reuse actual byte drift with observed design");
    expect(stale.check.passed).toBe(false);
    expect(stale.check.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: reuseTarget }),
    ]));
    expect(treeSnapshot(root)).toEqual(beforeRejected);
  }, 90_000);

});

async function initializeGenerationRepositories(
  project: Protocol.ProjectContext, graph: "ait-specgraph/1" | "ait-specgraph/2",
): Promise<void> {
  const cwd = project.cwd, docs = path.dirname(project.docsRoot);
  e3Data(await initializeProject({ cwd, entrypoint: { nodePath: process.execPath,
    binPath: fileURLToPath(new URL("../dist/src/bin.js", import.meta.url)) } }), "initialize ordinary generation fixture");
  if (graph === "ait-specgraph/1") writeEmptyHistoricalGraph(project);
  fs.writeFileSync(path.join(cwd, ".gitignore"), "/project-docs/\n");
  for (const repository of [cwd, docs]) {
    if (!fs.existsSync(path.join(repository, ".git"))) execFileSync("git", ["init", "-b", "main"], { cwd: repository, stdio: "ignore" });
    execFileSync("git", ["add", "--all"], { cwd: repository, stdio: "ignore" });
    if (execFileSync("git", ["status", "--porcelain"], { cwd: repository, encoding: "utf8" }).trim()) {
      execFileSync("git", ["commit", "-m", "Isolated generation fixture"], { cwd: repository, stdio: "ignore" });
    }
  }
}

async function openGenerationDesignFixture(
  cwd: string, version: string, implementation: Omit<E3TddSpec, "file">, tests: Omit<E3TddSpec, "file">,
  criterion: string, companion?: Omit<E3TddSpec, "file">,
) {
  const docs = path.join(cwd, "project-docs");
  const project = { cwd, docsRoot: path.join(docs, "docs"), metaRoot: path.join(docs, ".meta") };
  const workspace = { root: cwd, project };
  const request = "完整分析规格文件，核对制品的实际字节、独立 TEST 和可恢复范围。";
  const prd = "[PRD]-reuse_generation", requirement = `${prd}:artifact`, prdFile = `prd/${prd}.md`;
  const fsd = "[FSD]-reuse_generation", responsibility = `${fsd}:artifact`, moduleTest = `${fsd}:TEST`, fsdFile = `fsd/${fsd}.md`;
  const implFile = `tdd/${implementation.id}.md`, testFile = `tdd/${tests.id}.md`;
  const implTest = `${implementation.id}:TEST`, testQuality = `${tests.id}:TEST`;
  const companionRequirement = `${prd}:negative_examples`, companionResponsibility = `${fsd}:negative_examples`;
  const companionFile = companion === undefined ? null : `tdd/${companion.id}.md`;
  const companionTest = companion === undefined ? null : `${companion.id}:TEST`;
  const companionScope = companionFile === null ? null : { kind: "tdd" as const, file: companionFile, parent: companionResponsibility };
  const firstCompanionCriterion = "1. WHEN 输入 -2 THEN 系统 SHALL 返回 -4。";
  const graph = (): Specs.GraphDelta => ({ nodes: { set: [], remove: [] }, add: [], remove: [],
    artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } });
  const empty = (): Specs.ChangeSet => ({ graph: graph(), decisions: [] });

  function birth(file: string, layer: Protocol.Layer, definitions: Parameters<typeof e3Document>[3]): Specs.ChangeSet {
    const { chunks } = e3Document(file, { kind: "version", id: version }, layer, definitions);
    const changes = empty();
    changes.graph.nodes.set = chunks.map(({ id, containingChunk, role }) => ({ id, file, layer, containingChunk, role }));
    changes.decisions = chunks.map((chunk, index) => ({ id: chunk.id, action: "add", content: chunk.content,
      placement: { file, after: chunks[index - 1]?.id ?? null }, reason: "Establish the actual file design and its stated TEST." }));
    return changes;
  }

  await initializeGenerationRepositories(project, "ait-specgraph/1");
  const scopes = {
    prd: { kind: "prd", file: prdFile },
    fsd: { kind: "fsd", file: fsdFile, parent: prd },
    impl: { kind: "tdd", file: implFile, parent: responsibility },
    test: { kind: "tdd", file: testFile, parent: moduleTest },
  } as const;
  const snapshot = async (version: string) => e3Data(await readMutationSnapshot({ project,
    version: { kind: "version", id: version } }), `read ${version} actual sources`);
  const discuss = async (layer: Protocol.Layer, scope: Parameters<typeof reviewLayer>[0]["scope"], includeChunks: string[] = []) =>
    e3Data(await reviewLayer({ project, layer, scope, request, includeChunks }), `discuss ${scope.file}`);
  const apply = async (layer: Protocol.Layer, scope: Parameters<typeof reviewLayer>[0]["scope"], changes: Specs.ChangeSet, includeChunks: string[] = []) => {
    const discussion = await discuss(layer, scope, includeChunks);
    const applied = e3Data(await applyLayerDecision({ project, layer, request, changes, includeChunks,
      contextToken: discussion.contextToken }), `apply ${scope.file}`);
    return { discussion, applied };
  };
  const confirmDesign = async (layer: Protocol.Layer) => {
    const confirmation = e3Data(await confirmLayer({ project, layer }), `confirm ${layer}`);
    expect(confirmation.phase).toBe(`${layer}-confirm`);
    return confirmation;
  };
  const initializeRound = async (version: string) => e3Data(await openVersion({ project, version }), `open ${version}`);
  expect((await initializeRound(version)).basedOn).toBeNull();
  expect((await snapshot(version)).semantic.graphSchema).toBeUndefined();
  await apply("prd", scopes.prd, birth(prdFile, "prd", [
    { id: prd, title: "Artifact generation", body: "Deliver and verify the managed implementation and TEST.", containingChunk: null, role: "root" },
    { id: requirement, title: implementation.marker, containingChunk: prd, role: "responsibility",
      body: `**用户故事:** 作为维护者，我希望核对制品的真实结果。\n\n#### 验收标准\n${criterion}` },
    ...(companion === undefined ? [] : [{ id: companionRequirement, title: companion.marker, containingChunk: prd,
      role: "responsibility" as const,
      body: `**用户故事:** 作为维护者，我希望核对独立的负数示例。\n\n#### 验收标准\n${firstCompanionCriterion}` }]),
  ]));
  await confirmDesign("prd");
  const fsdChanges = birth(fsdFile, "fsd", [
    { id: fsd, title: "Value module", body: "Coordinates generation and testing.\n\n### 对外接口\n", containingChunk: null, role: "root" },
    { id: responsibility, title: implementation.marker, body: `${criterion}\n\n### 对外接口\n`, containingChunk: fsd, role: "responsibility" },
    ...(companion === undefined ? [] : [{ id: companionResponsibility, title: companion.marker,
      body: `${firstCompanionCriterion}\n\n### 对外接口\n`, containingChunk: fsd, role: "responsibility" as const }]),
    { id: moduleTest, title: "TEST module behavior", body: "1. Assert the managed behavior for representative inputs.\n\n### 对外接口\n", containingChunk: fsd, role: "test" },
  ]);
  fsdChanges.graph.add = [{ src: prd, dst: fsd, rel: "derives" }, { src: requirement, dst: responsibility, rel: "derives" }];
  if (companion !== undefined) fsdChanges.graph.add.push({ src: companionRequirement, dst: companionResponsibility, rel: "derives" });
  await apply("fsd", scopes.fsd, fsdChanges);
  await confirmDesign("fsd");
  const fsdOnly = await snapshot(version);
  expect(fsdOnly.semantic.artifacts).toEqual([]);
  expect(fsdOnly.semantic.testCoverage).toEqual([]);

  const tdd = (spec: typeof implementation, file: string, parent: string, testCriteria: string): Specs.ChangeSet => {
    const body = ["```yaml", `target_file: ${spec.target}`, "```", "", spec.body ?? testCriteria].join("\n");
    const changes = birth(file, "tdd", [
      { id: spec.id, title: spec.marker, body, containingChunk: null, role: "root" },
      { id: `${spec.id}:TEST`, title: "TEST file criteria", body: testCriteria, containingChunk: spec.id, role: "test" },
    ]);
    changes.graph.add = [{ src: parent, dst: spec.id, rel: "details" }];
    changes.graph.artifactBindings.set = [{ tdd: file, owner: spec.id, target: spec.target }];
    return changes;
  };
  const moduleSubjects = companion === undefined ? [responsibility] : [responsibility, companionResponsibility].sort();
  const moduleCoverage: Specs.TestCoverage = { test: moduleTest, kind: "module", subjects: moduleSubjects,
    testTdds: [testFile], childTests: [], unitTargets: [], requiredRuns: [{ id: "reuse_module", testTdd: testFile, scenario: testQuality }] };
  const unitCoverage = (test: string, subject: string, run: string): Specs.TestCoverage => ({ test, kind: "unit", subjects: [subject],
    testTdds: [testFile], childTests: [], unitTargets: [], requiredRuns: [{ id: run, testTdd: testFile, scenario: null }] });
  const testDesign = tdd(tests, testFile, moduleTest,
    "1. Assert that the independent test program loads the managed implementation and checks its declared behavior.");
  testDesign.graph.testCoverage.set = [unitCoverage(testQuality, tests.id, "reuse_quality"), moduleCoverage];
  await apply("tdd", scopes.test, testDesign);
  const readModuleCoverage = (state: Specs.MutationSnapshot): Specs.TestCoverage => {
    const coverage = state.semantic.testCoverage.find(item => item.test === moduleTest);
    if (coverage === undefined) throw new Error(`Missing persisted coverage for ${moduleTest}`);
    return coverage;
  };
  const testBorn = await snapshot(version);
  expect(readModuleCoverage(testBorn)).toEqual(moduleCoverage);
  expect(testBorn.semantic.chunks.some(chunk => chunk.id === implTest || chunk.id === companionTest)).toBe(false);
  const addImplementation = async (before: Specs.MutationSnapshot, spec: typeof implementation,
    scope: typeof scopes.impl | NonNullable<typeof companionScope>, unit: string, run: string, testCriteria: string) => {
    const prior = readModuleCoverage(before);
    expect(prior.subjects).toContain(scope.parent);
    expect(prior.unitTargets).not.toContain(unit);
    const design = tdd(spec, scope.file, scope.parent, testCriteria);
    const coverage = { ...prior, unitTargets: [...prior.unitTargets, unit].sort() };
    design.graph.testCoverage.set = [unitCoverage(unit, spec.id, run), coverage];
    await apply("tdd", scope, design);
    const after = await snapshot(version);
    expect(readModuleCoverage(after)).toEqual(coverage);
    expect(after.semantic.edges).toContainEqual({ src: scope.parent, dst: spec.id, rel: "details" });
    expect(after.semantic.artifacts).toContainEqual({ owner: spec.id, tdd: scope.file, target: spec.target });
    return after;
  };
  const implBorn = await addImplementation(testBorn, implementation, scopes.impl, implTest, "reuse_unit", criterion);
  expect(readModuleCoverage(implBorn).unitTargets).toEqual([implTest]);
  const testSources = [implementation.id, implTest];
  if (companion !== undefined && companionScope !== null && companionTest !== null) {
    const companionBorn = await addImplementation(implBorn, companion, companionScope, companionTest,
      "reuse_companion_unit", firstCompanionCriterion);
    expect(readModuleCoverage(companionBorn).unitTargets).toEqual([implTest, companionTest].sort());
    testSources.push(companion.id, companionTest);
  }
  await apply("tdd", scopes.test, empty(), testSources);
  await confirmDesign("tdd");
  return { project, workspace, request, scopes, snapshot, discuss, apply, confirmDesign, initializeRound, empty,
    prdFile, requirement, moduleTest, implFile, testFile, implTest, testQuality, testSources,
    companionRequirement, companionResponsibility, companionScope, companionTest, firstCompanionCriterion };
}

describe("module_generation_orchestration_tests | file-level reuse after complete analysis", () => {
  const originalVersion = "v1.0", reuseVersion = "v1.1";
  const implementation = { id: "[TDD]-reuse_implementation", target: "src/reuse-value.cjs", marker: "implementation",
    body: "完整实现设计 雪 🧪 e\u0301  \r\n保留混合换行与末尾空格。  " };
  const tests = { id: "[TDD]-reuse_tests", target: "tests/reuse-check.cjs", marker: "independent TEST" };
  const companion = { id: "[TDD]-reuse_negative_examples", target: "src/reuse-negative.cjs", marker: "negative input examples" };
  const runIds = ["reuse_unit", "reuse_companion_unit", "reuse_quality", "reuse_module"] as const;
  const existingBytes = Buffer.from("module.exports = value => value * 2;\r\n");
  const companionBytes = Buffer.from("module.exports = value => value + value;\r\n");
  const testProgram = Buffer.from([
    'const assert = require("node:assert/strict");',
    'const fs = require("node:fs");',
    'const { randomUUID } = require("node:crypto");',
    'const double = require("../src/reuse-value.cjs");',
    'const negativeExample = require("../src/reuse-negative.cjs");',
    'const [run, events] = process.argv.slice(2);',
    'if (run === "reuse_unit") assert.equal(double(21), 42);',
    'else if (run === "reuse_companion_unit") assert.equal(negativeExample(-2), -4);',
    'else if (run === "reuse_quality") assert.equal(typeof double, "function");',
    'else if (run === "reuse_module") {',
    '  assert.deepEqual([0, -3, 7].map(double), [0, -6, 14]);',
    '  assert.deepEqual([-2, -3].map(negativeExample), [-4, -6]);',
    '}',
    'else assert.fail("Unexpected TEST " + run);',
    'fs.appendFileSync(events, JSON.stringify({ run, invocation: randomUUID() }) + "\\n");',
  ].join("\n") + "\n");

  it("binds real receipts, rejects missing analysis or a competing owner, and executes every TEST on reused bytes", async () => {
    const cwd = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-file-reuse-"));
    trackDirectory(cwd);
    const eventsPath = path.join(boundary.homeRoot, "file-reuse-test-runs.jsonl");
    const readEvents = (): Array<{ run: string; invocation: string }> => fs.existsSync(eventsPath)
      ? fs.readFileSync(eventsPath, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    const { project, workspace, request, scopes, snapshot, discuss, apply, confirmDesign, initializeRound, empty,
      prdFile, requirement, moduleTest, implFile, testFile, implTest, testQuality, testSources,
      companionRequirement, companionResponsibility, companionScope, companionTest, firstCompanionCriterion } =
      await openGenerationDesignFixture(cwd, originalVersion, implementation, tests,
        "1. WHEN 输入 21 THEN 系统 SHALL 返回 42。", companion);
    if (companionScope === null || companionTest === null) throw new Error("Expected the independent example design");
    const companionFile = companionScope.file;
    const initialDesign = await snapshot(originalVersion);
    const awaitingGeneration = e3Data(await planArtifactReuses({ snapshot: initialDesign.semantic,
      mutationId: "orchestration-new-design-without-receipt", recordedAt: "2026-11-20T00:00:00.000Z" }),
    "read the new design dispositions before any receipt");
    expect(awaitingGeneration.records).toEqual([]);
    expect(awaitingGeneration.targets).toEqual(expect.arrayContaining([
      expect.objectContaining({ tdd: implFile, target: implementation.target, state: "generate" }),
      expect.objectContaining({ tdd: companionFile, target: companion.target, state: "generate" }),
      expect.objectContaining({ tdd: testFile, target: tests.target, state: "generate" }),
    ]));

    const deliverCurrent = async (tdd: string, output: "memory" | "file") => {
      const prepared = e3Data(await prepareGeneration({ project, tdd, output }), `deliver ${tdd} (${output})`);
      if (prepared.mode !== "prepare") throw new Error("A delivery cannot already have a receipt");
      if (prepared.delivery.output === "file") trackDirectory(path.dirname(prepared.delivery.path));
      return prepared.delivery;
    };
    const memory = await deliverCurrent(implFile, "memory");
    const external = await deliverCurrent(implFile, "file");
    if (memory.output !== "memory" || external.output !== "file") throw new Error("Expected the requested delivery carriers");
    expect(fs.readFileSync(external.path)).toEqual(Buffer.from(memory.content));
    expect(external).toMatchObject({ bytes: Buffer.byteLength(memory.content), sha256: sha256(memory.content) });
    expect(await resolveGenerationToken({ project, generationToken: memory.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
    const beforeAbsentReceipt = e3Image(workspace);
    expect(await completeGeneration({ project, generationToken: external.token, changedFiles: [implementation.target] }))
      .toMatchObject({ ok: false, code: "GENERATION_INVALID" });
    expect(e3Image(workspace)).toEqual(beforeAbsentReceipt);
    const publishReferences = async (output: "memory" | "file", tdd = implFile) => {
      const result = e3Data(await prepareGeneration({ project, tdd, output, contentMode: "references" }),
        `deliver actual generation references (${output})`);
      if (result.mode !== "prepare") throw new Error("Expected an actual generation delivery");
      if (result.delivery.output === "file") trackDirectory(path.dirname(result.delivery.path));
      return result.delivery;
    };
    const readReferences = (delivery: Awaited<ReturnType<typeof publishReferences>>) => {
      if (delivery.output !== "memory" || typeof delivery.content === "string") throw new Error("Expected memory references");
      const encoded = Buffer.from(JSON.stringify(delivery.content), "utf8");
      expect(delivery).toMatchObject({ bytes: encoded.byteLength, sha256: sha256(encoded), record: {
        tdd: implFile, target: implementation.target, contextSha256: sha256(encoded),
      } });
      return { references: delivery.content, encoded, inline: reconstructDeliveryReferences(delivery.content) };
    };
    const absent = await publishReferences("memory");
    const absentCarrier = readReferences(absent);
    expect(absentCarrier.inline).toEqual(Buffer.from(memory.content, "utf8"));
    expect(absent.record.beforeArtifactSha256).toBeNull();
    expect(absentCarrier.inline.toString("utf8")).toMatch(/"state": "absent",\n  "sha256": null,\n  "bytes": 0\n}\n$/);

    const implementationPath = e3Artifact(workspace, { ...implementation, file: implFile }, Buffer.alloc(0));
    const emptyDelivery = await publishReferences("memory");
    const emptyCarrier = readReferences(emptyDelivery);
    const emptyIndex = emptyCarrier.references.texts.indexOf("");
    expect(emptyIndex).toBeGreaterThanOrEqual(0);
    expect(emptyCarrier.references.content_refs.at(-1)).toEqual({ text_index: emptyIndex, start_byte: 0, end_byte: 0 });
    expect(emptyDelivery.record.beforeArtifactSha256).toBe(sha256(Buffer.alloc(0)));
    expect(emptyCarrier.inline.toString("utf8")).toMatch(/"state": "loaded",\n  "sha256": "[a-f0-9]{64}",\n  "bytes": 0\n}\n\n### Exact current target content\n\n$/);

    const confirmed = await snapshot(originalVersion);
    const sameText = confirmed.semantic.documents.find(({ file }) => file === implFile)!.content;
    expect(sameText).toContain("雪 🧪 e\u0301  \r\n");
    fs.writeFileSync(implementationPath, sameText, "utf8");
    const inline = await deliverCurrent(implFile, "memory");
    const referencedMemory = await publishReferences("memory");
    const referencedFile = await publishReferences("file");
    if (inline.output !== "memory" || referencedFile.output !== "file") throw new Error("Expected real inline and file deliveries");
    const referenced = readReferences(referencedMemory);
    const fileBytes = fs.readFileSync(referencedFile.path);
    expect(fileBytes).toEqual(referenced.encoded);
    expect(referencedFile).toMatchObject({ bytes: fileBytes.byteLength, sha256: sha256(fileBytes), record: {
      target: implementation.target, tdd: implFile, sourceRevision: confirmed.semantic.revision,
      beforeArtifactSha256: sha256(sameText), contextSha256: sha256(fileBytes),
    } });
    expect(path.isAbsolute(referencedFile.path)).toBe(true);
    expect(path.relative(cwd, referencedFile.path).startsWith(`..${path.sep}`)).toBe(true);
    expect(referencedFile.sha256).not.toBe(inline.sha256);
    expect(referenced.inline).toEqual(Buffer.from(inline.content, "utf8"));
    const fileReferences = JSON.parse(fileBytes.toString("utf8")) as GenerationContentReferences;
    expect(reconstructDeliveryReferences(fileReferences)).toEqual(referenced.inline);
    const sharedIndex = fileReferences.texts.indexOf(sameText);
    expect(sharedIndex).toBeGreaterThanOrEqual(0);
    expect(fileReferences.texts.filter((text) => text === sameText)).toHaveLength(1);
    expect(fileReferences.content_refs.filter(({ text_index, start_byte, end_byte }) =>
      text_index === sharedIndex && start_byte === 0 && end_byte === Buffer.byteLength(sameText))).toHaveLength(2);
    expect(referenced.inline.toString("utf8").endsWith(sameText)).toBe(true);
    expect(referencedFile.token).not.toBe(referencedMemory.token);

    const receiptInput = { project, generationToken: referencedFile.token, changedFiles: [implementation.target] };
    const beforeRejectedToken = e3Image(workspace);
    for (const previous of [inline, referencedMemory]) {
      expect(await completeGeneration({ ...receiptInput, generationToken: previous.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
    }
    expect(e3Image(workspace)).toEqual(beforeRejectedToken);
    fs.writeFileSync(implementationPath, sameText, "utf8");
    const sameWrite = e3Data(await completeGeneration(receiptInput), "record the original implementation bytes against the reference file");
    expect(sameWrite).toMatchObject({ mode: "result", receipt: { target: implementation.target, tdd: implFile,
      deliveryId: referencedFile.record.id, artifactAction: "write", artifactSha256: sha256(sameText), active: true } });
    const registered = e3Data(await readGenerationRecords({ project, version: confirmed.semantic.version, mode: "historical" }),
      "read the delivery evidence named by the receipt");
    const deliveryRecord = registered.ledger.records.find(({ id }) => id === referencedFile.record.id)!;
    const payload = Buffer.from(deliveryRecord.payload);
    expect(deliveryRecord.payloadHash).toBe(sha256(payload));
    expect(JSON.parse(payload.toString("utf8"))).toMatchObject({ protocol: "generation/1", type: "delivery",
      delivery: { id: referencedFile.record.id, tdd: implFile, target: implementation.target, contextSha256: sha256(fileBytes) },
      contextBytes: fileBytes.byteLength, tokenDigest: sha256(referencedFile.token),
    });
    expect(registered.check).toMatchObject({ passed: true, issues: [] });
    expect(registered.receipts).toEqual([expect.objectContaining({ deliveryId: referencedFile.record.id, active: true })]);
    const updatedImplementation = await publishReferences("file");
    expect(updatedImplementation.record).toMatchObject({ target: implementation.target, tdd: implFile,
      beforeArtifactSha256: sha256(sameText) });
    expect(await completeGeneration(receiptInput)).toMatchObject({ ok: false, code: "STALE_INPUT" });
    fs.writeFileSync(implementationPath, existingBytes);
    const written = e3Data(await completeGeneration({ ...receiptInput, generationToken: updatedImplementation.token }),
      "record different implementation bytes against a new reference delivery");
    expect(written).toMatchObject({ mode: "result", receipt: { target: implementation.target, tdd: implFile,
      deliveryId: updatedImplementation.record.id, artifactAction: "write", artifactSha256: sha256(existingBytes), active: true } });
    const companionDelivery = await deliverCurrent(companionFile, "memory");
    const companionPath = e3Artifact(workspace, { ...companion, file: companionFile }, companionBytes);
    e3Data(await completeGeneration({ project, generationToken: companionDelivery.token, changedFiles: [companion.target] }),
      "record the actual negative example artifact");
    const testDelivery = await deliverCurrent(testFile, "memory");
    fs.mkdirSync(path.join(cwd, "tests"));
    const testPath = path.join(cwd, tests.target);
    fs.writeFileSync(testPath, testProgram);
    e3Data(await completeGeneration({ project, generationToken: testDelivery.token, changedFiles: [tests.target] }), "record the actual TEST program");

    const configure = async (version: string) => {
      const publicPlan = { protocol: "spec-evolution/1" as const, version,
        runs: runIds.map((id, index) => ({ id, testChunkId: [implTest, companionTest, testQuality, moduleTest][index]!,
          command: `"${process.execPath}" "${testPath}" "${id}" "${eventsPath}"`, after: [], timeoutMs: 10_000 })) };
      const configured = e3Data(await configureAcceptance({ project, command: "run artifact and TEST verification", publicPlan }), "configure the actual complete TEST plan");
      expect(configured.plan?.runs.map(run => run.id).sort()).toEqual([...runIds].sort());
    };
    const confirmAll = async (version: string) => {
      const before = readEvents();
      const confirmed = e3Data(await confirmVersion({ project, version, accepted: true }), `run every current TEST in ${version}`);
      expect(confirmed.acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0, issues: [] });
      expect(confirmed.acceptance.evidence.map(entry => entry.runId).sort()).toEqual([...runIds].sort());
      for (const evidence of confirmed.acceptance.evidence) {
        expect(evidence).toMatchObject({ status: "passed", exitCode: 0, signal: null, reason: null,
          startedAt: expect.any(String), finishedAt: expect.any(String) });
      }
      const events = readEvents();
      expect(events.slice(0, before.length)).toEqual(before);
      const thisCall = events.slice(before.length);
      expect(thisCall.map(event => event.run).sort()).toEqual([...runIds].sort());
      expect(thisCall.at(-1)?.run).toBe("reuse_module");
      expect(new Set(events.map(event => event.invocation)).size).toBe(events.length);
      return confirmed;
    };
    await configure(originalVersion);
    const original = await confirmAll(originalVersion);
    expect(e3Data(await mergeVersion({ project, version: originalVersion, accepted: true,
      confirmationToken: original.confirmationToken }), "merge the real receipt origins").merged).toBe(true);
    const readRecords = (version: string, mode: "current" | "historical" = "current") =>
      readGenerationRecords({ project, version: { kind: "version", id: version }, mode });
    const history = e3Data(await readRecords(originalVersion, "historical"), "original version's receipts");
    expect(history.receipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ tdd: implFile, target: implementation.target }),
      expect.objectContaining({ tdd: companionFile, target: companion.target }),
      expect.objectContaining({ tdd: testFile, target: tests.target }),
    ]));
    expect(history.receipts.every((receipt) => receipt.owner === undefined && receipt.ownerFile === undefined)).toBe(true);
    expect(history.receipts.filter(entry => entry.active).map(entry => entry.target).sort())
      .toEqual([implementation.target, companion.target, tests.target].sort());
    expect(history.receipts.filter(entry => !entry.active)).toEqual([expect.objectContaining({
      deliveryId: referencedFile.record.id, target: implementation.target, artifactAction: "write", artifactSha256: sha256(sameText),
    })]);

    expect((await initializeRound(reuseVersion)).basedOn).toBe(originalVersion);
    const base = await snapshot(reuseVersion);
    const prdRoot = base.semantic.chunks.find(chunk => chunk.file === prdFile && chunk.role === "root")!;
    const fsdRoot = base.semantic.chunks.find(chunk => chunk.file === scopes.fsd.file && chunk.role === "root")!;
    const rootDerives = { src: prdRoot.id, dst: fsdRoot.id, rel: "derives" };
    expect(base.semantic.edges).toContainEqual(rootDerives);
    const inheritedContract = base.semantic.chunks.find(chunk => chunk.id === scopes.impl.parent)!;
    const inheritedDetails = { src: inheritedContract.id, dst: implementation.id, rel: "details" };
    expect(base.semantic.edges).toContainEqual(inheritedDetails);
    const prdBackground = { previous: "Deliver and verify the managed implementation and TEST.",
      next: "Deliver and verify the managed implementation and TEST together as one maintained product." };
    const fsdBackground = { previous: "Coordinates generation and testing.",
      next: "Coordinates generation and testing within one maintained module." };
    const modify = (state: Specs.MutationSnapshot, id: Protocol.ChunkId,
      previous: string, next: string, reason: string): Specs.ChangeSet => {
      const chunk = state.semantic.chunks.find(item => item.id === id)!;
      const document = state.semantic.documents.find(item => item.file === chunk.file)!;
      expect(chunk.content).toContain(previous);
      const changes = empty();
      changes.decisions = [{ id, action: "modify", before: { file: document.file, documentSha256: document.sha256,
        range: document.chunks.find(item => item.id === id)! }, content: chunk.content.replace(previous, next), reason }];
      return changes;
    };
    const acceptRequirement = async (previous: string, next: string, updateBackground = false) => {
      const current = await snapshot(reuseVersion);
      const changes = modify(current, companionRequirement, previous, next, "Specify the negative examples required for the companion behavior.");
      if (updateBackground) changes.decisions.push(...modify(current, prdRoot.id, prdBackground.previous, prdBackground.next,
        "Clarify the overall product background without changing its file-level requirements.").decisions);
      expect((await apply("prd", scopes.prd, changes)).applied.changed.sort()).toEqual(changes.decisions.map(({ id }) => id).sort());
      return confirmDesign("prd");
    };
    const acceptExampleContract = async (previous: string, next: string,
      prdConfirmation: Awaited<ReturnType<typeof confirmDesign>>, updateBackground = false) => {
      const current = await snapshot(reuseVersion);
      const requireConfirmedSource = (discussion: Awaited<ReturnType<typeof discuss>>,
        target: string, origin: string, oldText: string, newText: string) => {
        const selected = discussion.input.targetStates?.find(entry => entry.id === target);
        expect(selected).toMatchObject({ id: target, file: scopes.fsd.file, state: "ready", blocked_by: [] });
        const source = selected?.sources.find(entry => entry.source_id === origin
          && prdConfirmation.confirmedBatchIds.includes(entry.batch_id));
        if (source === undefined) throw new Error(`Missing current confirmation for ${origin} on ${target}`);
        expect(source.confirmation_id).toEqual(expect.any(String));
        const material = discussion.input.upstreamChanges.find(change => change.source === origin
          && change.confirmationId === source.confirmation_id && change.batchIds.includes(source.batch_id)
          && change.targetChunks.includes(target));
        expect(material).toMatchObject({ before: expect.objectContaining({ content: expect.stringContaining(oldText) }),
          after: expect.objectContaining({ content: expect.stringContaining(newText) }) });
        return material;
      };
      const discussion = await discuss("fsd", scopes.fsd);
      requireConfirmedSource(discussion, companionResponsibility, companionRequirement, previous, next.split("\n").at(-1)!);
      const changes = modify(current, companionResponsibility, previous, next, "Carry the selected requirement into its direct file contract.");
      if (updateBackground) {
        const selectedRoot = requireConfirmedSource(discussion, fsdRoot.id, prdRoot.id, prdBackground.previous, prdBackground.next);
        expect(selectedRoot?.afterRelations).toContainEqual(rootDerives);
        changes.decisions.push(...modify(current, fsdRoot.id, fsdBackground.previous, fsdBackground.next,
          "Carry the clarified background into the module root without changing the direct file contracts.").decisions);
      }
      const expectedChanged = changes.decisions.map(({ id }) => id).sort();
      const applied = e3Data(await applyLayerDecision({ project, layer: "fsd", request,
        contextToken: discussion.contextToken, changes }), "apply the selected root and changed contract");
      expect(applied.changed.sort()).toEqual(expectedChanged);
      const remaining = await discuss("fsd", scopes.fsd);
      if (!updateBackground) {
        expect(remaining.input.targetStates ?? []).toEqual([]);
        return;
      }

      // The shared root change also selects the existing sibling responsibility.
      // Accept its actual PRD source after the changed responsibilities have been applied.
      expect(remaining.input.targetStates?.map(({ id }) => id)).toEqual([inheritedContract.id]);
      const retainedSource = requireConfirmedSource(remaining, inheritedContract.id, prdRoot.id,
        prdBackground.previous, prdBackground.next);
      expect(retainedSource?.afterRelations).toContainEqual(rootDerives);
      const beforeRetention = await snapshot(reuseVersion);
      const beforeRejection = e3Image(workspace);
      expect(await confirmLayer({ project, layer: "fsd" })).toMatchObject({
        ok: false, code: "SPEC_INVALID", details: { effect: "none", issues: expect.arrayContaining([
          expect.objectContaining({ code: "IMPACT_PENDING", file: scopes.fsd.file, chunk: inheritedContract.id, severity: "block" }),
        ]) },
      });
      expect(e3Image(workspace)).toEqual(beforeRejection);
      const retained = e3Data(await applyLayerDecision({ project, layer: "fsd", request,
        contextToken: remaining.contextToken, changes: empty() }), "accept the shared source for the unchanged responsibility");
      expect(retained.changed).toEqual([]);
      expect(retained.pending).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "IMPACT_PENDING", file: scopes.fsd.file, chunk: inheritedContract.id }),
      ]));
      const afterRetention = await snapshot(reuseVersion);
      expect(afterRetention.semantic).toEqual(beforeRetention.semantic);
      expect(afterRetention.history).toEqual(beforeRetention.history);
      expect(afterRetention.semantic.chunks.find(({ id }) => id === inheritedContract.id)).toMatchObject({
        content: inheritedContract.content, source: { sha256: inheritedContract.source.sha256 },
      });
      const settled = await discuss("fsd", scopes.fsd);
      expect(settled.input.targetStates ?? []).toEqual([]);
      expect(settled.input.upstreamChanges).toEqual([]);
    };
    const requireReady = (discussion: Awaited<ReturnType<typeof discuss>>, target: string, file: string) => {
      expect(discussion.input.targetStates).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: target, file, state: "ready", blocked_by: [], sources: expect.arrayContaining([
          expect.objectContaining({ source_id: companionResponsibility, confirmation_id: expect.any(String) }),
        ]) }),
      ]));
    };
    const acceptReadyTdd = async (discussion: Awaited<ReturnType<typeof discuss>>, owner: string, includeChunks: string[] = []) => {
      requireReady(discussion, owner, discussion.input.scope.file);
      const accepted = e3Data(await applyLayerDecision({ project, layer: "tdd", request, includeChunks,
        contextToken: discussion.contextToken, changes: empty() }), `accept ${owner} without changing its TDD`);
      expect(accepted.changed).toEqual([]);
    };
    const expectRejectedDelivery = async (tdd: string, file: string, chunk?: string) => {
      for (const options of [{}, { contentMode: "references" as const }]) {
        expect(await prepareGeneration({ project, tdd, ...options })).toMatchObject({
          ok: false, code: "TDD_NOT_CONFIRMED", details: { effect: "none", issues: expect.arrayContaining([
            expect.objectContaining({ file, ...(chunk === undefined ? {} : { chunk }), severity: "block" }),
          ]) },
        });
      }
    };
    const requirementChunk = base.semantic.chunks.find(chunk => chunk.id === requirement)!;
    const newCriterion = "2. WHEN 输入 -3 THEN 系统 SHALL 返回 -6。";
    const nextCriteria = `${firstCompanionCriterion}\n${newCriterion}`;
    const prdConfirmation = await acceptRequirement(firstCompanionCriterion, nextCriteria, true);
    await acceptExampleContract(firstCompanionCriterion, nextCriteria, prdConfirmation, true);
    await confirmDesign("fsd");

    const unreviewed = await snapshot(reuseVersion);
    const beforeReview = e3Image(workspace);
    const reusePlan = async (at: Specs.Snapshot, association: string) => e3Data(await planArtifactReuses({ snapshot: at,
      mutationId: association, recordedAt: "2026-11-20T00:00:00.000Z" }), association);
    const currentPrdRoot = unreviewed.semantic.chunks.find(chunk => chunk.id === prdRoot.id)!;
    const currentFsdRoot = unreviewed.semantic.chunks.find(chunk => chunk.id === fsdRoot.id)!;
    for (const [before, after, background] of [[prdRoot, currentPrdRoot, prdBackground], [fsdRoot, currentFsdRoot, fsdBackground]] as const) {
      expect(after.source.sha256).not.toBe(before.source.sha256);
      expect(after.content).toContain(background.next);
    }
    expect(unreviewed.semantic.edges).toEqual(base.semantic.edges);
    expect(unreviewed.semantic.interfaceExports).toEqual(base.semantic.interfaceExports);
    expect(unreviewed.semantic.dependencyUses).toEqual(base.semantic.dependencyUses);
    expect(unreviewed.semantic.testCoverage).toEqual(base.semantic.testCoverage);
    expect(unreviewed.semantic.chunks.find(chunk => chunk.id === inheritedContract.id)?.source.sha256)
      .toBe(inheritedContract.source.sha256);
    expect(unreviewed.semantic.chunks.find(chunk => chunk.id === requirement)?.source.sha256).toBe(requirementChunk.source.sha256);
    const deliveredRoot = (content: string, chunk: Specs.Chunk, roles: string[]) => {
      const sources = [...content.matchAll(/^## Source [a-f0-9]{64}\r?\n(\{[^\r\n]+\})$/gm)].map(([, metadata]) =>
        JSON.parse(metadata!) as { view: string; source: Protocol.Source; roles: string[] });
      const matching = sources.filter(entry => entry.view === "current" && entry.source.chunk === chunk.id);
      expect(matching).toHaveLength(1);
      expect(matching[0]?.source).toMatchObject({ file: chunk.file, chunk: chunk.id, sha256: chunk.source.sha256 });
      expect(matching[0]?.roles.slice().sort()).toEqual([...roles].sort());
      expect(content).toContain(chunk.content);
    };
    deliveredRoot(inline.content, prdRoot, ["ancestor", "requirement"]);
    deliveredRoot(inline.content, fsdRoot, ["ancestor"]);
    expect(unreviewed.semantic.chunks.find(chunk => chunk.id === companionResponsibility)?.content).toContain(newCriterion);
    expect(unreviewed.semantic.testCoverage.find(coverage => coverage.test === moduleTest)?.subjects).toContain(companionResponsibility);
    expect(unreviewed.semantic.documents.find(item => item.file === prdFile)?.content).toContain(newCriterion);
    const originalReceipt = history.receipts.find(({ target, active }) => target === implementation.target && active)!;
    const originalManifest = history.ledger.records.find(({ id }) => id === originalReceipt.id)!.manifest;
    const inheritedSource = { version: originalVersion, tdd: implFile, target: implementation.target,
      designFingerprint: originalManifest.fingerprint, artifactFingerprint: sha256(existingBytes) };
    const beforeAnalysis = await reusePlan(unreviewed.semantic, "unreviewed-file-reuse");
    expect(beforeAnalysis.records).toEqual([expect.objectContaining({ tdd: implFile,
      target: implementation.target, source: inheritedSource, artifactSha256: sha256(existingBytes), active: true })]);
    expect(beforeAnalysis.writes.changes.some((change) => /\/originals(?:\/|\.json$)/.test(change.path))).toBe(false);
    expect(beforeAnalysis.targets).toEqual(expect.arrayContaining([
      expect.objectContaining({ tdd: implFile, target: implementation.target, state: "reuse" }),
      expect.objectContaining({ tdd: companionFile, target: companion.target, state: "blocked", issue: expect.objectContaining({
        code: "GENERATION_INVALID", file: companionFile, chunk: companion.id, message: expect.stringContaining(companionResponsibility),
      }) }),
    ]));
    await expectRejectedDelivery(companionFile, companionFile);
    expect(await confirmLayer({ project, layer: "tdd" })).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN", details: { effect: "none" } });
    const review = await discuss("tdd", companionScope);
    requireReady(review, companion.id, companionFile);
    const competingOwner = empty();
    competingOwner.graph.artifactBindings.set = [{ tdd: companionFile, owner: companion.id, target: implementation.target }];
    const rejected = await applyLayerDecision({ project, layer: "tdd", request, contextToken: review.contextToken, changes: competingOwner });
    expect(rejected).toMatchObject({ ok: false, code: "MUTATION_CONFLICT", details: { effect: "none", issues: expect.arrayContaining([
      expect.objectContaining({ chunk: companion.id, file: companionFile, field: "changes.graph.artifactBindings" }),
    ]) } });
    expect(e3Image(workspace)).toEqual(beforeReview);

    const inherited = unreviewed.semantic.documents.find(item => item.file === implFile)!;
    const affectedDesign = unreviewed.semantic.documents.find(item => item.file === companionFile)!;
    const priorDesign = { file: companionFile, documentSha256: affectedDesign.sha256,
      range: affectedDesign.chunks.find(item => item.id === companion.id)! };
    for (const action of ["keep", "delete"] as const) {
      const oldDecision = empty();
      oldDecision.decisions = [{ id: companion.id, action, before: priorDesign, reason: "Try a historical decision in an ordinary version." }];
      expect(await applyLayerDecision({ project, layer: "tdd", request, contextToken: review.contextToken, changes: oldDecision }))
        .toEqual({ ok: false, code: "SPEC_INVALID",
          error: `Current discussion decisions only accept add or modify: ${companion.id}` });
      expect(e3Image(workspace)).toEqual(beforeReview);
    }
    await acceptReadyTdd(review, companion.id);
    const pendingTest = e3Image(workspace);
    const testReview = await discuss("tdd", scopes.test, testSources);
    requireReady(testReview, tests.id, testFile);
    expect(await confirmLayer({ project, layer: "tdd" })).toMatchObject({
      ok: false, code: "SPEC_INVALID", details: { effect: "none", issues: expect.arrayContaining([
        expect.objectContaining({ code: "IMPACT_PENDING", file: testFile, chunk: tests.id, severity: "block" }),
      ]) },
    });
    expect(e3Image(workspace)).toEqual(pendingTest);
    await acceptReadyTdd(testReview, tests.id, testSources);
    expect(testReview.input.upstreamChanges).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: companionResponsibility, targetChunks: expect.arrayContaining([tests.id]),
        before: expect.objectContaining({ content: expect.stringContaining(firstCompanionCriterion) }),
        after: expect.objectContaining({ content: expect.stringContaining(newCriterion) }) }),
    ]));
    const analyzed = await snapshot(reuseVersion);
    expect(analyzed.semantic.artifacts).toEqual(unreviewed.semantic.artifacts);
    const designs = (state: Specs.MutationSnapshot) => state.semantic.documents.filter(item => item.file.startsWith("tdd/"));
    expect(designs(analyzed)).toEqual(designs(unreviewed));
    const reviewedPlan = await reusePlan(analyzed.semantic, "reviewed-file-reuse");
    expect(reviewedPlan.records.map(entry => entry.target).sort()).toEqual([implementation.target, companion.target, tests.target].sort());
    fs.writeFileSync(testPath, Buffer.concat([testProgram, Buffer.from("// drift\r\n")]));
    try {
      const driftReady = e3Image(workspace);
      const drift = await reusePlan(analyzed.semantic, "changed-artifact-reuse");
      expect(drift.records.map(entry => entry.target).sort()).toEqual([implementation.target, companion.target].sort());
      expect(e3Image(workspace)).toEqual(driftReady);
    } finally {
      fs.writeFileSync(testPath, testProgram);
    }
    const testMode = fs.statSync(testPath).mode & 0o777;
    try {
      fs.chmodSync(testPath, process.platform === "win32" ? testMode & ~0o222 : testMode ^ 0o100);
      expect(fs.statSync(testPath).mode & 0o777).not.toBe(testMode);
      expect(fs.readFileSync(testPath)).toEqual(testProgram);
      const modeDrift = await reusePlan(analyzed.semantic, "changed-artifact-mode-reuse");
      expect(modeDrift.records.map(entry => entry.target).sort()).toEqual([implementation.target, companion.target].sort());
    } finally {
      fs.chmodSync(testPath, testMode);
    }

    await confirmDesign("tdd");
    expect(e3Data(await readVersionArtifacts({ project, version: reuseVersion }), "unchanged files have no saved originals").entries).toEqual([]);
    expect(fs.existsSync(path.join(project.metaRoot, "generation", reuseVersion, "originals.json"))).toBe(false);
    const reused = e3Data(await readRecords(reuseVersion), "current file-level reuse evidence");
    expect(reused.check).toMatchObject({ passed: true, issues: [] });
    expect(reused.receipts).toEqual([]);
    expect(reused.deliveries).toEqual([]);
    expect(reused.reuses.find(entry => entry.target === implementation.target)?.source).toEqual(inheritedSource);
    expect([...reused.reuses].sort((a, b) => a.target.localeCompare(b.target))
      .map(({ target, tdd, beforeSha256, artifactSha256, active }) => ({ target, tdd, beforeSha256, artifactSha256, active })))
      .toEqual([
        { target: companion.target, tdd: companionFile, beforeSha256: sha256(companionBytes), artifactSha256: sha256(companionBytes), active: true },
        { target: implementation.target, tdd: implFile, beforeSha256: sha256(existingBytes), artifactSha256: sha256(existingBytes), active: true },
        { target: tests.target, tdd: testFile, beforeSha256: sha256(testProgram), artifactSha256: sha256(testProgram), active: true },
      ]);
    expect(fs.readFileSync(implementationPath)).toEqual(existingBytes);
    expect(fs.readFileSync(testPath)).toEqual(testProgram);
    fs.appendFileSync(implementationPath, "// bytes changed after reuse\r\n");
    const beforeRead = e3Image(workspace);
    const stale = e3Data(await readRecords(reuseVersion), "current file no longer matches reuse");
    expect(stale.check).toMatchObject({ passed: false, issues: expect.arrayContaining([
      expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: implementation.target }),
    ]) });
    expect(e3Data(await readRecords(originalVersion, "historical"), "read original receipts despite current byte drift")).toEqual(history);
    expect(e3Image(workspace)).toEqual(beforeRead);
    fs.writeFileSync(implementationPath, existingBytes);
    await configure(reuseVersion);
    const first = await confirmAll(reuseVersion);
    const second = await confirmAll(reuseVersion);
    const earlier = new Set([...original.acceptance.evidence, ...first.acceptance.evidence].map(entry => entry.id));
    expect(second.acceptance.evidence.every(entry => !earlier.has(entry.id))).toBe(true);
    const priorDelivery = await deliverCurrent(testFile, "memory");
    expect(await resolveGenerationToken({ project, generationToken: priorDelivery.token })).toMatchObject({
      ok: true, data: { deliveryId: priorDelivery.record.id, tdd: testFile, target: tests.target },
    });
    expect(e3Data(await reopenLayer({ project, layer: "prd" }), "reopen the actual requirement").phase).toBe("prd-creating");
    const currentCriterion = "3. WHEN 输入 -1 THEN 系统 SHALL 返回 -2。";
    const currentCriteria = `${newCriterion}\n${currentCriterion}`;
    const refreshedPrdConfirmation = await acceptRequirement(newCriterion, currentCriteria);
    await acceptExampleContract(newCriterion, currentCriteria, refreshedPrdConfirmation);
    const pendingFsd = e3Image(workspace);
    await expectRejectedDelivery(companionFile, scopes.fsd.file, companionResponsibility);
    expect(e3Image(workspace)).toEqual(pendingFsd);

    await confirmDesign("fsd");
    const pendingTdd = await snapshot(reuseVersion);
    expect(designs(pendingTdd)).toEqual(designs(analyzed));
    expect(fs.readFileSync(testPath)).toEqual(testProgram);
    const beforeReanalysis = e3Image(workspace);
    expect((await reusePlan(pendingTdd.semantic, "prior-analysis-cannot-reuse")).records.map(entry => entry.target))
      .not.toContain(tests.target);
    await expectRejectedDelivery(companionFile, companionFile);
    const oldReceipt = { project, generationToken: priorDelivery.token, changedFiles: [tests.target] };
    expect(await completeGeneration(oldReceipt)).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(await applyLayerDecision({ project, layer: "tdd", request, changes: empty(),
      includeChunks: testSources, contextToken: testReview.contextToken }))
      .toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE" });
    expect(e3Image(workspace)).toEqual(beforeReanalysis);

    await acceptReadyTdd(await discuss("tdd", companionScope), companion.id);
    const reanalyzed = await discuss("tdd", scopes.test, testSources);
    await acceptReadyTdd(reanalyzed, tests.id, testSources);
    expect(reanalyzed.input.upstreamChanges).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: companionResponsibility,
        after: expect.objectContaining({ content: expect.stringContaining(currentCriterion) }) }),
    ]));
    await confirmDesign("tdd");
    const confirmedDesign = await snapshot(reuseVersion);
    expect(designs(confirmedDesign)).toEqual(designs(analyzed));
    const renewed = e3Data(await readRecords(reuseVersion), "reuse after current upstream confirmation");
    expect(renewed.check).toMatchObject({ passed: true, issues: [] });
    const activeTestReuses = renewed.reuses.filter(entry => entry.target === tests.target && entry.active);
    expect(activeTestReuses).toEqual([expect.objectContaining({ tdd: testFile, artifactSha256: sha256(testProgram) })]);
    expect(reused.reuses.map(entry => entry.id)).not.toContain(activeTestReuses[0]!.id);
    expect(renewed.receipts).toEqual([]);

    const currentDelivery = await deliverCurrent(testFile, "memory");
    if (currentDelivery.output !== "memory") throw new Error("Expected the current complete TEST delivery");
    expect(currentDelivery.record).toMatchObject({ version: { kind: "version", id: reuseVersion },
      target: tests.target, tdd: testFile, beforeArtifactSha256: sha256(testProgram) });
    expect(currentDelivery.content).toContain(currentCriterion);
    expect(currentDelivery.content).toContain(confirmedDesign.semantic.documents.find(item => item.file === testFile)!.content);
    expect(currentDelivery.content).toContain(testProgram.toString("utf8"));
    expect(currentDelivery.content).toContain(newCriterion);
    const currentReference = await publishReferences("memory", testFile);
    if (currentReference.output !== "memory" || typeof currentReference.content === "string" || testDelivery.output !== "memory") {
      throw new Error("Expected complete original and current TEST memory deliveries");
    }
    const recomposedTest = reconstructDeliveryReferences(currentReference.content);
    expect(recomposedTest).toEqual(Buffer.from(currentDelivery.content, "utf8"));
    expect(recomposedTest.toString("utf8")).toContain(currentCriterion);
    expect(testDelivery.content).not.toContain(currentCriterion);
    expect(currentReference.record.sourceRevision).toBe(confirmedDesign.semantic.revision);
    const currentReceipt = { project, generationToken: currentReference.token, changedFiles: [currentReference.record.target] };
    const beforeRejectedReceipt = e3Image(workspace);
    expect(await completeGeneration(oldReceipt)).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(await completeGeneration({ ...currentReceipt, changedFiles: [implementation.target] }))
      .toMatchObject({ ok: false, code: "GENERATION_INVALID", details: { effect: "none" } });
    expect(e3Image(workspace)).toEqual(beforeRejectedReceipt);

    fs.writeFileSync(testPath, testProgram);
    const sameTestWrite = e3Data(await completeGeneration(currentReceipt), "record the original bytes of the current confirmed TEST target");
    const sameTestReceipt = { deliveryId: currentReference.record.id, tdd: testFile, target: tests.target,
      artifactAction: "write", artifactSha256: sha256(testProgram), active: true };
    expect(sameTestWrite).toMatchObject({ mode: "result", receipt: sameTestReceipt });
    const sameTestRecords = e3Data(await readRecords(reuseVersion), "verify the current same-byte TEST receipt");
    expect(sameTestRecords.check).toMatchObject({ passed: true, issues: [] });
    expect(sameTestRecords.receipts).toEqual([expect.objectContaining(sameTestReceipt)]);

    const updatedTest = Buffer.from(testProgram.toString("utf8")
      .replace("[-2, -3].map(negativeExample), [-4, -6]", "[-2, -3, -1].map(negativeExample), [-4, -6, -2]"));
    expect(updatedTest).not.toEqual(testProgram);
    const updatedTestDelivery = await publishReferences("memory", testFile);
    expect(updatedTestDelivery.record).toMatchObject({ target: tests.target, tdd: testFile,
      beforeArtifactSha256: sha256(testProgram) });
    expect(await completeGeneration(currentReceipt)).toMatchObject({ ok: false, code: "STALE_INPUT" });
    fs.writeFileSync(testPath, updatedTest);
    const currentWrite = e3Data(await completeGeneration({ ...currentReceipt, generationToken: updatedTestDelivery.token }),
      "record different TEST bytes against a new delivery");
    expect(currentWrite).toMatchObject({ mode: "result", receipt: { deliveryId: updatedTestDelivery.record.id,
      tdd: testFile, target: tests.target, artifactAction: "write", artifactSha256: sha256(updatedTest), active: true } });
    const finalRecords = e3Data(await readRecords(reuseVersion), "current receipt alongside independent reuse");
    expect(finalRecords.check).toMatchObject({ passed: true, issues: [] });
    expect(finalRecords.reuses.filter(entry => entry.active).map(entry => entry.target).sort())
      .toEqual([implementation.target, companion.target].sort());
    expect(fs.readFileSync(companionPath)).toEqual(companionBytes);
    expect(fs.readFileSync(implementationPath)).toEqual(existingBytes);
    expect(fs.readFileSync(testPath)).toEqual(updatedTest);
    expect((await snapshot(reuseVersion)).semantic.documents).toEqual(confirmedDesign.semantic.documents);
    await configure(reuseVersion);
    await confirmAll(reuseVersion);
    const inheritedDelivery = await deliverCurrent(implFile, "memory");
    if (inheritedDelivery.output !== "memory") throw new Error("Expected the inherited implementation delivery");
    expect(inheritedDelivery.record).toMatchObject({ tdd: implFile, target: implementation.target,
      beforeArtifactSha256: sha256(existingBytes) });
    expect(inheritedDelivery.content).toContain(inherited.content);
    expect(inheritedDelivery.content).toContain(inheritedContract.content);
    expect(inheritedDelivery.content).toContain(requirementChunk.content);
    deliveredRoot(inheritedDelivery.content, currentPrdRoot, ["ancestor", "requirement"]);
    deliveredRoot(inheritedDelivery.content, currentFsdRoot, ["ancestor"]);
    expect(inheritedDelivery.content).not.toContain(newCriterion);
    expect(inheritedDelivery.content).not.toContain(currentCriterion);
    expect(inheritedDelivery.content).toContain(existingBytes.toString("utf8"));
  }, 120_000);
});

describe("module_generation_orchestration_tests | direct TEST generation", () => {
  it("delivers and verifies three independent owners with the original host tokens", async () => {
    const cwd = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-direct-owners-"));
    trackDirectory(cwd);
    const docs = path.join(cwd, "project-docs");
    const project = { cwd, docsRoot: path.join(docs, "docs"), metaRoot: path.join(docs, ".meta") };
    const workspace = { root: cwd, project };
    const version = { kind: "version", id: E3_VERSION } as const;
    await initializeGenerationRepositories(project, "ait-specgraph/2");
    e3Data(await openVersion({ project, version: version.id }), "open the direct TEST fixture version");

    const prd = "[PRD]-direct_delivery", prdFile = `prd/${prd}.md`;
    const fsd = "[FSD]-direct_delivery", fsdFile = `fsd/${fsd}.md`;
    const responsibility = `${fsd}:value`;
    const root = "[TDD]-direct_value", tdd = `tdd/${root}.md`;
    const implementation = { owner: root, ownerFile: tdd, ownerKind: "tdd-root", target: "src/direct-value.cjs",
      before: "module.exports = value => value; // 原实现 🧪  \r\n", result: "module.exports = value => value * 2; // 被测实现 雪  \r\n" };
    const unit = { owner: `${root}:TEST`, ownerFile: tdd, ownerKind: "tdd-test", target: "tests/direct-value.test.cjs",
      before: "// 单测原件 🧪  \r\n", result: "require('node:assert/strict').equal(require('../src/direct-value.cjs')(21), 42);\r\n" };
    const moduleTest = { owner: `${fsd}:TEST`, ownerFile: fsdFile, ownerKind: "fsd-test", target: "tests/direct-module.test.cjs",
      before: "// 模块验收原件 雪  \r\n", result: "require('node:assert/strict').deepEqual([0, -1].map(require('../src/direct-value.cjs')), [0, -2]);\r\n" };
    const artifacts = [implementation, moduleTest, unit];
    const request = "让同一已确认设计的实现、文件单测与模块验收分别生成并核验真实制品。";
    const empty = (): Specs.ChangeSet => ({ decisions: [], graph: { nodes: { set: [], remove: [] }, add: [], remove: [],
      artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] },
      interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } } });
    const birth = (layer: Protocol.Layer, file: Protocol.SpecFile, definitions: Parameters<typeof e3Document>[3]): Specs.ChangeSet => {
      const { chunks } = e3Document(file, version, layer, definitions);
      const changes = empty();
      changes.graph.nodes.set = chunks.map(({ id, containingChunk, role }) => ({ id, file, layer, containingChunk, role }));
      changes.decisions = chunks.map(({ id, content }, index) => ({ id, content, action: "add",
        placement: { file, after: chunks[index - 1]?.id ?? null }, reason: "建立各实际属主与验收范围。" }));
      return changes;
    };
    const apply = async (layer: Protocol.Layer, scope: Parameters<typeof reviewLayer>[0]["scope"], changes: Specs.ChangeSet) => {
      const review = e3Data(await reviewLayer({ project, layer, request, scope }), `discuss ${scope.file}`);
      e3Data(await applyLayerDecision({ project, layer, request, changes, contextToken: review.contextToken }), `apply ${scope.file}`);
    };
    const confirm = async (layer: Protocol.Layer) => {
      expect(e3Data(await confirmLayer({ project, layer }), `confirm ${layer}`).phase).toBe(`${layer}-confirm`);
    };
    const criterion = "1. WHEN 输入 21 THEN 系统 SHALL 返回 42。";
    await apply("prd", { kind: "prd", file: prdFile }, birth("prd", prdFile, [
      { id: prd, title: "Direct generation", containingChunk: null, role: "root", body: "独立核对实现与两类 TEST。" },
      { id: `${prd}:value`, title: "Value", containingChunk: prd, role: "responsibility",
        body: `**用户故事:** 作为维护者，我希望真实生成验证数值行为的三个制品。\n\n#### 验收标准\n${criterion}` },
    ]));
    await confirm("prd");
    const moduleBody = "模块根正文只在模块 TEST 中作为被测设计。";
    const moduleCriterion = "核对零值和负值通过同一模块入口组合得到预期值。";
    const fsdScope = { kind: "fsd", file: fsdFile, parent: prd } as const;
    const fsdDesign = birth("fsd", fsdFile, [
      { id: fsd, title: "Value module", containingChunk: null, role: "root", body: `${moduleBody}\n\n### 对外接口\n` },
      { id: responsibility, title: "Value calculation", containingChunk: fsd, role: "responsibility", body: `${criterion}\n\n### 对外接口\n` },
      { id: moduleTest.owner, title: "TEST module integration", containingChunk: fsd, role: "test", body: `${moduleCriterion}\n\n### 对外接口\n` },
    ]);
    const moduleCoverage = { test: moduleTest.owner, kind: "module" as const, subjects: [responsibility], testTdds: [],
      childTests: [], unitTargets: [], requiredRuns: [{ id: "direct_module", scenario: null }] };
    fsdDesign.graph.add = [{ src: prd, dst: fsd, rel: "derives" }];
    fsdDesign.graph.artifactBindings.set = [{ owner: moduleTest.owner, target: moduleTest.target }];
    fsdDesign.graph.testCoverage.set = [moduleCoverage];
    await apply("fsd", fsdScope, fsdDesign);
    await confirm("fsd");

    const implementationCriterion = "Use the full ordinary implementation design to double the input. 雪 🧪";
    const unitCriterion = "TEST 输入 21，严格断言实际普通实现返回 42。";
    const tddScope = { kind: "tdd", file: tdd, parent: responsibility } as const;
    const design = birth("tdd", tdd, [
      { id: root, title: "Complete ordinary implementation", containingChunk: null, role: "root", body: implementationCriterion },
      { id: unit.owner, title: "TEST unit criteria", containingChunk: root, role: "test", body: unitCriterion },
    ]);
    design.graph.add = [{ src: responsibility, dst: root, rel: "details" }];
    design.graph.artifactBindings.set = [implementation, unit].map(({ owner, target }) => ({ owner, target }));
    design.graph.testCoverage.set = [
      { test: unit.owner, kind: "unit", subjects: [root], testTdds: [], childTests: [], unitTargets: [],
        requiredRuns: [{ id: "direct_unit", scenario: null }] },
      { ...moduleCoverage, unitTargets: [unit.owner] },
    ];
    await apply("tdd", tddScope, design);
    e3Data(await reopenLayer({ project, layer: "fsd" }), "review the module's actual unit coverage");
    await apply("fsd", fsdScope, empty());
    await confirm("fsd");
    await apply("tdd", tddScope, empty());
    await confirm("tdd");
    const snapshot = e3Data(await readMutationSnapshot({ project, version }), "read confirmed direct owners").semantic;
    expect(snapshot.graphSchema).toBe("ait-specgraph/2");
    expect(snapshot.artifacts).toHaveLength(3);
    expect(snapshot.artifacts).toEqual(expect.arrayContaining(artifacts.map(({ owner, target }) => ({ owner, target }))));
    const ordinaryDesignText = snapshot.documents.find(({ file }) => file === tdd)!.content;
    const originalModes = new Map<string, number>();
    for (const { target, before } of artifacts) {
      const file = path.join(cwd, target);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, before, "utf8");
      originalModes.set(target, fs.statSync(file).mode & 0o777);
    }

    const client = await inProject({ cwd, root: docs, docs: project.docsRoot, meta: project.metaRoot }, async () => createCoreApi());
    const readRecords = async (mode: "current" | "historical" = "current") =>
      e3Data(await readGenerationRecords({ project, version, mode }), `read ${mode} generation records`);
    const unknown = await client.delivery.prepare({ ownerChunkId: `${root}:unknown` });
    expect(unknown).toMatchObject({ ok: false, code: "MISSING_ENDPOINT" });
    expect((await readRecords("historical")).deliveries).toEqual([]);
    expect(e3Data(await readVersionArtifacts({ project, version: version.id }), "no unselected originals").entries).toEqual([]);
    const compatibility = await client.delivery.prepare({ tddRootId: root });
    if (!compatibility.ok) throw new Error(compatibility.error);
    const rootId: string = compatibility.data.tdd_root;
    expect(rootId).toBe(root);
    expect(compatibility.data).toMatchObject({ target_file: implementation.target, owner_chunk_id: root, owner_kind: "tdd-root" });

    const receiptIds = new Map<string, string>();
    for (const artifact of artifacts) {
      const { owner, ownerFile, ownerKind, target, before, result } = artifact;
      const options = { ownerChunkId: owner, contentMode: "references" } as const;
      // Each carrier can be the final authorized delivery. Register using its returned token unchanged.
      const firstOutput = owner === moduleTest.owner ? "file" : "memory";
      const first = await client.delivery.prepare({ ...options, output: firstOutput });
      if (!first.ok) throw new Error(first.error);
      const second = await client.delivery.prepare({ ...options, output: firstOutput === "memory" ? "file" : "memory" });
      if (!second.ok) throw new Error(second.error);
      const file = "bundle_path" in first.data ? first.data : second.data;
      const memory = "content" in first.data ? first.data : second.data;
      if (!("bundle_path" in file) || !("content" in memory)) throw new Error("Expected one of each carrier");
      trackDirectory(path.dirname(file.bundle_path));
      const sourceFile = path.join(docs, "versions", version.id, ownerFile);
      const identity = { owner_chunk_id: owner, owner_kind: ownerKind, owner_file: ownerFile, target_file: target };
      const bytes = fs.readFileSync(file.bundle_path);
      expect(path.relative(cwd, file.bundle_path).startsWith(`..${path.sep}`)).toBe(true);
      expect(bytes).toEqual(Buffer.from(memory.content, "utf8"));
      expect(fs.readFileSync(sourceFile, "utf8")).toBe(snapshot.documents.find(({ file }) => file === ownerFile)!.content);
      for (const carrier of [memory, file]) {
        expect(carrier).toMatchObject({ ...identity, version: version.id, source_file: sourceFile,
          bytes: bytes.length, sha256: sha256(bytes) });
        if (owner === root) expect(carrier.tdd_root).toBe(root);
        else expect(carrier).not.toHaveProperty("tdd_root");
      }
      const contents = reconstructDeliveryReferences(JSON.parse(memory.content) as GenerationContentReferences).toString("utf8");
      expect(contents).toContain(`"target_file": "${target}"`);
      expect(contents.endsWith(`### Exact current target content\n\n${before}`)).toBe(true);
      if (owner === moduleTest.owner) {
        expect(contents).toContain(moduleBody);
        expect(contents).toContain(moduleCriterion);
        expect(contents).toContain(criterion);
      } else {
        expect(contents).toContain(ordinaryDesignText);
        expect(contents).toContain(implementationCriterion);
        expect(contents).toContain(unitCriterion);
      }
      if (owner === unit.owner) {
        expect(contents).toContain(`"tested_file": "${implementation.target}"`);
        expect(contents).toContain(`### Exact current tested content\n\n${implementation.result}`);
      } else {
        expect(contents).not.toContain("## Current tested artifact");
      }
      const bound = e3Data(await resolveGenerationToken({ project, generationToken: second.data.generation_token }), "current authentic token");
      expect(bound).toMatchObject({ version, owner, ownerFile, target, contextSha256: sha256(bytes) });
      const beforeRejected = e3Image(workspace);
      expect(await client.generation.registerReceipt({ generationToken: first.data.generation_token }))
        .toMatchObject({ ok: false, code: "STALE_INPUT" });
      const other = owner === root ? unit.target : implementation.target;
      expect(await completeGeneration({ project, generationToken: second.data.generation_token, changedFiles: [other] }))
        .toMatchObject({ ok: false, code: "GENERATION_INVALID" });
      expect(e3Image(workspace)).toEqual(beforeRejected);
      fs.writeFileSync(path.join(cwd, target), result, "utf8");
      const receipt = await client.generation.registerReceipt({ generationToken: second.data.generation_token });
      expect(receipt).toMatchObject({ ok: true, data: { ...identity, version: version.id,
        artifact_sha256: sha256(result), bundle_sha256: sha256(bytes) } });
      const current = await readRecords();
      const record = current.receipts.find(({ deliveryId }) => deliveryId === bound.deliveryId);
      expect(record).toMatchObject({ owner, ownerFile, target, artifactSha256: sha256(result), active: true });
      receiptIds.set(owner, record!.id);
    }

    const originals = e3Data(await readVersionArtifacts({ project, version: version.id }), "three first originals");
    expect(originals.entries).toHaveLength(3);
    for (const { owner, ownerFile, target, before, result } of artifacts) {
      const entry = originals.entries.find((original) => original.owner === owner);
      expect(entry).toMatchObject({ owner, ownerFile, target, state: "loaded", sha256: sha256(before), mode: originalModes.get(target) });
      if (entry?.state !== "loaded") throw new Error(`Missing original bytes for ${owner}`);
      expect(fs.readFileSync(path.join(project.metaRoot, "generation", version.id, entry.bytesFile))).toEqual(Buffer.from(before, "utf8"));
      expect(fs.readFileSync(path.join(cwd, target))).toEqual(Buffer.from(result, "utf8"));
    }
    const verified = await client.generation.verifyReceipts({ version: version.id });
    expect(verified).toMatchObject({ ok: true, data: { passed: true, findings: [] } });
    const complete = await readRecords();
    expect(complete.check).toMatchObject({ passed: true, issues: [] });
    expect(complete.receipts.map(({ id }) => id).sort()).toEqual([...receiptIds.values()].sort());

    const replacement = await client.delivery.prepare({ ownerChunkId: unit.owner });
    if (!replacement.ok) throw new Error(replacement.error);
    const history = await readRecords("historical");
    expect(history.receipts.find(({ id }) => id === receiptIds.get(unit.owner))?.active).toBe(false);
    expect(history.receipts.filter(({ active }) => active).map(({ id }) => id).sort())
      .toEqual([receiptIds.get(root), receiptIds.get(moduleTest.owner)].sort());
    const previous = complete.deliveries.find(({ owner, active }) => owner === unit.owner && active)!;
    expect(history.deliveries.find(({ id }) => id === previous.id)?.active).toBe(false);
    expect(e3Data(await readVersionArtifacts({ project, version: version.id }), "first originals after redelivery")).toEqual(originals);

    const testedPath = path.join(cwd, implementation.target);
    fs.writeFileSync(testedPath, Buffer.from([0xff]));
    const damaged = e3Image(workspace);
    expect(await client.delivery.prepare({ ownerChunkId: unit.owner })).toMatchObject({ ok: false, code: "READ_FAILED" });
    expect(e3Image(workspace)).toEqual(damaged);
    fs.writeFileSync(testedPath, implementation.result, "utf8");
    const rewritten = await client.generation.registerReceipt({ generationToken: replacement.data.generation_token });
    expect(rewritten).toMatchObject({ ok: true, data: { owner_chunk_id: unit.owner, target_file: unit.target,
      artifact_sha256: sha256(unit.result) } });
    expect(await client.generation.verifyReceipts({ version: version.id })).toMatchObject({ ok: true, data: { passed: true, findings: [] } });

    const pendingUnit = await client.delivery.prepare({ ownerChunkId: unit.owner });
    if (!pendingUnit.ok) throw new Error(pendingUnit.error);
    const nextImplementation = await client.delivery.prepare({ ownerChunkId: root });
    if (!nextImplementation.ok) throw new Error(nextImplementation.error);
    const nextBytes = implementation.result + "// New implementation bytes, same contract.\r\n";
    fs.writeFileSync(testedPath, nextBytes, "utf8");
    expect(await client.generation.registerReceipt({ generationToken: nextImplementation.data.generation_token }))
      .toMatchObject({ ok: true, data: { owner_chunk_id: root, artifact_sha256: sha256(nextBytes) } });
    const changedSource = e3Image(workspace);
    expect(await client.generation.registerReceipt({ generationToken: pendingUnit.data.generation_token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(e3Image(workspace)).toEqual(changedSource);
    const refreshed = await client.delivery.prepare({ ownerChunkId: unit.owner });
    if (!refreshed.ok) throw new Error(refreshed.error);
    expect(refreshed.data.content).toContain(`### Exact current tested content\n\n${nextBytes}`);
    expect(await client.generation.registerReceipt({ generationToken: refreshed.data.generation_token }))
      .toMatchObject({ ok: true, data: { owner_chunk_id: unit.owner, artifact_sha256: sha256(unit.result) } });
    expect(await client.generation.verifyReceipts({ version: version.id })).toMatchObject({ ok: true, data: { passed: true, findings: [] } });
  }, 120_000);
});

describe("module_generation_orchestration_tests | explicit retirement and originals", () => {
  it("delivers the complete old TDD and relation source and records deletion only after actual absence", async () => {
    const workspace = await e3InitializeBaseline([ordinarySpec]);
    const original = Buffer.from("export const retired = 'original 雪';  \r\n");
    const target = e3Artifact(workspace, ordinarySpec, original);
    const before = workspace.baseline.semantic;
    const current = await e3PersistSemantic(workspace, workspace.baseline,
      e3RetireTdd(before, ordinarySpec));
    const old = e3Data(resolveRetiringBeforeSnapshot({
      snapshot: current.semantic, tdd: ordinarySpec.file, target: ordinarySpec.target,
    }), "complete old retirement selection");
    expect(old.documents).toEqual(before.documents);
    expect(old.edges).toEqual(before.edges);
    expect(current.semantic.chunks.some((chunk) => chunk.id === ordinarySpec.id)).toBe(false);
    const prepared = await e3PlanDelivery(current.semantic, ordinarySpec, "memory", "delete", old);
    const deletion = await e3Deliver(prepared);
    if (deletion.output !== "memory") throw new Error("Expected old-source memory carrier");
    expect(deletion.content).toContain(before.documents.find((document) => document.file === ordinarySpec.file)!.content);
    expect(deletion.content).toContain(original.toString("utf8"));
    expect(deletion.record).toMatchObject({ tdd: ordinarySpec.file, target: ordinarySpec.target,
      artifactAction: "delete", beforeArtifactSha256: sha256(original) });
    const tokenBinding = e3Data(await resolveGenerationToken({
      project: workspace.project, generationToken: deletion.token,
    }), "deletion token");
    expect(await planGenerationResult({ project: workspace.project, snapshot: current.semantic,
      before: old, generationToken: deletion.token, tokenBinding,
      changedFiles: [ordinarySpec.target], artifactAction: "delete" }))
      .toMatchObject({ ok: false, code: "GENERATION_INVALID" });
    fs.unlinkSync(target);
    const receipt = e3Data(await recordGenerationResult({
      prepared: await e3PlanReceipt(workspace, current.semantic, deletion.token, ordinarySpec, "delete", old),
    }), "real deleted receipt");
    expect(receipt).toMatchObject({ artifactAction: "delete", artifactState: "absent",
      beforeArtifactSha256: sha256(original), active: true });
    expect(receipt).not.toHaveProperty("artifactSha256");
    expect(fs.readFileSync(path.resolve(workspace.root, ...prepared.registration.restore.ref.split("/")))).toEqual(original);
    const records = e3Data(await readGenerationRecords({
      project: workspace.project, version: { kind: "baseline" }, mode: "historical",
    }), "retirement history");
    expect(records.receipts).toEqual([receipt]);
    expect(records.reuses).toEqual([]);
  });

  it("saves selected binary and absent originals once and supports finite restore and active discard", async () => {
    const binary: E3TddSpec = { id: "[TDD]-binary", file: "tdd/[TDD]-binary.md",
      target: "bin/original.bin", marker: "binary original" };
    const added: E3TddSpec = { id: "[TDD]-added", file: "tdd/[TDD]-added.md",
      target: "tests/added.cjs", marker: "absent original" };
    const cwd = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-binary-original-"));
    trackDirectory(cwd);
    const { workspace, snapshot } = await openGenerationDesignFixture(cwd, E3_VERSION, binary, added,
      "1. WHEN restoring saved originals THEN assert the actual binary bytes and mode, and remove a file that was originally absent.");
    const current = await snapshot(E3_VERSION);
    expect(current.semantic.artifacts).toEqual(expect.arrayContaining([
      { target: binary.target, owner: binary.id, tdd: binary.file },
      { target: added.target, owner: added.id, tdd: added.file },
    ]));
    const originalBytes = Buffer.from([0, 255, 13, 10, 0, ...Buffer.from("雪  \r\n")]);
    const binaryTarget = e3Artifact(workspace, binary, originalBytes);
    if (process.platform !== "win32") fs.chmodSync(binaryTarget, 0o640);
    const mode = fs.statSync(binaryTarget).mode & 0o777;
    const unrelated = path.join(workspace.root, "unselected.txt");
    fs.writeFileSync(unrelated, "unselected original\r\n");
    expect(e3Data(await readVersionArtifacts({
      project: workspace.project, version: E3_VERSION,
    }), "no implicit full protection").entries).toEqual([]);
    const targets = [binary, added].map((spec) => ({ target: spec.target, owner: spec.id, tdd: spec.file }));
    const prepared = e3Data(await planVersionArtifacts({
      snapshot: current.semantic, version: E3_VERSION, targets,
    }), "explicit selected originals");
    await e3Apply([prepared.writes], "save finite originals");
    const originals = e3Data(await readVersionArtifacts({
      project: workspace.project, version: E3_VERSION,
    }), "saved selected originals");
    expect(originals.entries.map((entry) => entry.target).sort()).toEqual([binary.target, added.target].sort());
    const binaryOriginal = originals.entries.find((entry) => entry.target === binary.target);
    expect(binaryOriginal).toMatchObject({ state: "loaded", sha256: sha256(originalBytes), mode });
    expect(originals.entries.find((entry) => entry.target === added.target)).toMatchObject({ state: "absent" });
    if (binaryOriginal?.state !== "loaded") throw new Error("Expected loaded binary original");
    const material = path.join(workspace.project.metaRoot, "generation", E3_VERSION, binaryOriginal.bytesFile);
    fs.unlinkSync(material);
    const missing = e3Image(workspace);
    expect((await planArtifactRestore({ project: workspace.project,
      version: current.semantic.version, targets: [binary.target] })).ok).toBe(false);
    expect(e3Image(workspace)).toEqual(missing);
    fs.writeFileSync(material, originalBytes);
    fs.writeFileSync(binaryTarget, Buffer.from([1, 2, 3]));
    e3Artifact(workspace, added, Buffer.from("new generated target\r\n"));
    const unrelatedBytes = Buffer.from("unselected current bytes survive\r\n");
    fs.writeFileSync(unrelated, unrelatedBytes);
    expect(e3Data(await planVersionArtifacts({
      snapshot: current.semantic, version: E3_VERSION, targets,
    }), "stable first originals").writes.changes).toEqual([]);
    const restore = e3Data(await planArtifactRestore({
      project: workspace.project, version: current.semantic.version, targets: [binary.target, added.target],
    }), "finite artifact revert");
    expect(restore.writes.changes.map((change) => change.path).sort()).toEqual([binary.target, added.target].sort());
    await e3Apply([restore.writes, restore.invalidations.writes], "restore selected originals");
    expect(fs.readFileSync(binaryTarget)).toEqual(originalBytes);
    if (process.platform !== "win32") expect(fs.statSync(binaryTarget).mode & 0o777).toBe(mode);
    expect(fs.existsSync(path.join(workspace.root, added.target))).toBe(false);
    expect(fs.readFileSync(unrelated)).toEqual(unrelatedBytes);
    expect(e3Data(await readVersionArtifacts({
      project: workspace.project, version: E3_VERSION,
    }), "originals after revert")).toEqual(originals);
    const after = e3Data(await readMutationSnapshot({
      project: workspace.project, version: current.semantic.version,
    }), "specifications after artifact revert");
    expect(after.semantic).toEqual(current.semantic);
    expect(after.history).toEqual(current.history);
    // Make the selected files differ again so discarding must actually restore their originals.
    fs.writeFileSync(binaryTarget, Buffer.from([6, 5, 4]));
    e3Artifact(workspace, added, Buffer.from("module.exports = true;\r\n"));
    const target = { kind: "discard" as const, version: E3_VERSION };
    const preview = e3Data(await planRevert({ project: workspace.project, target }), "active discard preview");
    e3Data(await executeRevert({ project: workspace.project, target, confirm: true,
      expectedFingerprint: preview.fingerprint }), "active discard");
    expect(fs.readFileSync(binaryTarget)).toEqual(originalBytes);
    if (process.platform !== "win32") expect(fs.statSync(binaryTarget).mode & 0o777).toBe(mode);
    expect(fs.existsSync(path.join(workspace.root, added.target))).toBe(false);
    expect(fs.readFileSync(unrelated)).toEqual(unrelatedBytes);
    expect(fs.existsSync(material)).toBe(false);
    expect(fs.existsSync(path.join(workspace.project.metaRoot, "versions", E3_VERSION + ".yaml"))).toBe(false);
  }, 90_000);
});

describe("v031_retiring_profile", () => {
  const spec: E3TddSpec = { id: TDD, file: `tdd/${TDD}.md`,
    target: "src/v031-retired.ts", marker: "完整旧 TDD 雪 🧪 END_V031_OLD_TDD" };
  const dependencyContract = "export function legacyDependency(value: string): Uint8Array;";

  function rehash(snapshot: Specs.Snapshot): Specs.Snapshot {
    const { revision: _revision, ...body } = snapshot;
    return { ...body, revision: e3Data(hashSnapshot(body), "hash v0.31 source fixture") };
  }

  async function legacyRetirementFixture(dependencyInterface = true) {
    const root = makeRoot();
    new VersionManager(root).versionCreate(VERSION);
    const manager = new NewModelManager(root);
    await writeDocument(manager, "prd", PRD, prdText);
    manager.confirmLayer("prd");
    const fsd = fsdText
      .replace("生成规格定义的唯一目标。", "生成规格定义的唯一目标。\n\n### 对外接口\nexport function legacyGenerate(): void;")
      .replace("依赖保留参数与 Unicode：雪、🧪、é。",
        `依赖保留参数与 Unicode：雪、🧪、é。${dependencyInterface ? `\n\n### 对外接口\n${dependencyContract}` : ""}`);
    await writeDocument(manager, "fsd", FSD, fsd, { parent: PRD });
    manager.confirmLayer("fsd");
    await writeDocument(manager, "tdd", TDD,
      tddText(TDD, spec.target, spec.marker)
        .replace(`target_file: ${JSON.stringify(spec.target)}`, `target_file: ${spec.target}`),
      { parent: `${FSD}:generate` });
    manager.confirmLayer("tdd");
    const delivery = prepareDelivery(root, { tddRoot: TDD, output: "memory" });
    const original = artifact(root, "export const retired = '真实旧制品 雪';  \r\n", spec.target);
    const keptTarget = "src/v031-kept.ts";
    const keptBytes = artifact(root, "export const kept = '共享依赖的其他制品';  \r\n", keptTarget);
    registerGenerationReceipt(root, { generation_token: delivery.generation_token });
    await mergeFixture(root);
    // This labelled pre-migration legacy fixture stores native baseline index
    // summaries after merge, without changing the real Markdown or captured sources.
    const index = new IndexManager(root).loadBaseline();
    for (const chunk of index.chunks) chunk.summary = `旧索引摘要 ${chunk.id}`;
    saveModel(path.join(root.meta, "chunks-index.yaml"), index);
    for (const cwd of [root.cwd, root.root]) {
      execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "retirement@example.invalid"], { cwd });
      execFileSync("git", ["config", "user.name", "Generation retirement"], { cwd });
    }
    writeRepositories(root.cwd, { hostUrl: root.cwd, docsUrl: root.root, hostBranch: "main", docsBranch: "main" });
    fs.writeFileSync(path.join(root.cwd, ".gitignore"), "/project-docs/\n", "utf8");
    execFileSync("git", ["add", "--", ".gitignore", spec.target, keptTarget], { cwd: root.cwd });
    execFileSync("git", ["commit", "-m", "capture real retirement artifact"], { cwd: root.cwd, stdio: "ignore" });
    execFileSync("git", ["add", "--all"], { cwd: root.root });
    execFileSync("git", ["commit", "-m", "capture legacy retirement source"], { cwd: root.root, stdio: "ignore" });
    const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
    const workspace: E3Workspace = { root: root.cwd, project };
    const baseline = e3Data(await readMutationSnapshot({ project, version: { kind: "baseline" } }), "legacy retirement baseline");
    const preflight = e3Data(await readMigrationPreflight({ project }), "retirement migration preflight");
    e3Data(await openVersion({ project, version: E3_VERSION, migration: {
      protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint,
    } }), "open real retirement migration");
    const opened = e3Data(await readMutationSnapshot({ project,
      version: { kind: "version", id: E3_VERSION } }), "captured migration retirement source");
    const migration = opened.semantic.migration;
    if (migration === undefined) throw new Error("Expected captured legacy migration");
    expect(baseline.semantic.profile).toBe("legacy-v019");
    expect(opened.semantic.profile).toBe("spec-evolution/1");
    expect(migration.observation.specRevision).toBe(baseline.semantic.revision);
    expect(migration.sourceChunks).toEqual(baseline.semantic.chunks);
    expect(migration.sourceDocuments).toEqual(baseline.semantic.documents);
    expect(migration.sourceEdges).toEqual(baseline.semantic.edges);
    for (const chunk of migration.sourceChunks) expect(chunk.summary).toBe(`旧索引摘要 ${chunk.id}`);
    for (const document of migration.sourceDocuments) expect(document.content).not.toContain("@summary");
    const request = "明确退役旧制品，完整承接旧需求和接口来源，确认新的独立实现与 TEST 设计。";
    const prdFile = `prd/${E3_PRD}.md`, requirement = `${E3_PRD}:retirement`;
    const fsdFile = `fsd/${E3_FSD}.md`, responsibility = `${E3_FSD}:retirement`, moduleTest = `${E3_FSD}:TEST`;
    const testSpec = { id: "[TDD]-v031_retirement_test", file: "tdd/[TDD]-v031_retirement_test.md",
      target: "tests/v031-retirement.test.ts" };
    const implementationSpec = { id: "[TDD]-v031_retirement_impl", file: "tdd/[TDD]-v031_retirement_impl.md",
      target: "src/v031-retirement.ts" };
    const testQuality = `${testSpec.id}:TEST`, implementationQuality = `${implementationSpec.id}:TEST`;
    const snapshot = async () => e3Data(await readMutationSnapshot({ project,
      version: opened.semantic.version }), "real v0.31 migration layer source");
    const emptyGraph = (): Specs.GraphDelta => ({ nodes: { set: [], remove: [] }, add: [], remove: [],
      artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] },
      interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } });
    const birth = (document: ReturnType<typeof e3Document>): Specs.ChangeSet => {
      const graph = emptyGraph();
      graph.nodes.set = document.chunks.map(({ id, file, layer, containingChunk, role }) =>
        ({ id, file, layer, containingChunk, role }));
      return { graph, decisions: document.chunks.map((chunk, index): Specs.Decision => ({
        id: chunk.id, action: "add", content: chunk.content,
        placement: { file: chunk.file, after: document.chunks[index - 1]?.id ?? null },
        reason: "建立经完整讨论的当前文件设计",
      })) };
    };
    const apply = async (layer: Protocol.Layer, scope: Parameters<typeof reviewLayer>[0]["scope"],
      changes: Specs.ChangeSet): Promise<void> => {
      const includeChunks = changes.migration?.chunks.map((entry) => entry.source_id).sort();
      const discussion = e3Data(await reviewLayer({ project, layer, request, scope,
        ...(includeChunks === undefined ? {} : { includeChunks }) }), `v0.31 ${layer} discussion`);
      e3Data(await applyLayerDecision({ project, layer, request, changes, contextToken: discussion.contextToken,
        ...(includeChunks === undefined ? {} : { includeChunks }) }), `v0.31 ${layer} apply`);
    };
    const migrate = (layer: Protocol.Layer, changes: Specs.ChangeSet): Specs.ChangeSet => {
      const dispositions: NonNullable<Specs.ChangeSet["migration"]> = {
        protocol: "spec-migration/1", chunks: [], artifacts: [], auxiliary_files: [],
      };
      for (const source of migration.sourceChunks.filter((chunk) => chunk.layer === layer)) {
        const document = migration.sourceDocuments.find((entry) => entry.file === source.file)!;
        const range = document.chunks.find((entry) => entry.id === source.id)!;
        changes.decisions.push({ id: source.id, action: "delete",
          before: { file: source.file, documentSha256: document.sha256, range: structuredClone(range) },
          reason: "明确处置完整原来源，旧正文及关系继续只读保留" });
        const target = layer === "prd" ? source.containingChunk === null ? E3_PRD : requirement
          : source.containingChunk === null ? E3_FSD : source.role === "test" ? moduleTest : responsibility;
        dispositions.chunks.push({ source_id: source.id, before_hash: source.source.sha256,
          action: layer === "tdd" ? "retire" : "replace", target_ids: layer === "tdd" ? [] : [target],
          reason: layer === "tdd" ? "只退役所选旧 TDD，完整原文继续支撑删除交付" : "完整当前同层设计承接旧来源" });
      }
      if (layer === "tdd") dispositions.artifacts.push({ source_path: spec.target,
        before_sha256: sha256(original), action: "retire", target_tdd_root: null,
        reason: "唯一所选旧制品须由真实 delete 回执闭合" });
      changes.migration = dispositions;
      return changes;
    };
    const prd = birth(e3Document(prdFile, opened.semantic.version, "prd", [
      { id: E3_PRD, title: "Retirement 产品需求", body: "完整承接来源并明确制品退役。", containingChunk: null, role: "root" },
      { id: requirement, title: "真实退役交付", containingChunk: E3_PRD, role: "responsibility",
        body: "**用户故事:** 作为维护者，我希望旧规格与其他文件保留，以便只删除明确选中的制品。\n\n#### 验收标准\n1. WHEN 删除发生 THEN 系统 SHALL 在真实缺席后登记回执并保留完整来源。" },
    ]));
    await apply("prd", { kind: "prd", file: prdFile }, migrate("prd", prd));
    expect(e3Data(await confirmLayer({ project, layer: "prd" }), "v0.31 real PRD confirmation").phase).toBe("prd-confirm");
    const interfaceBody = (api: string): string => "完整交付与真实失败边界。\n\n### 对外接口\n"
      + `export function ${api}(input: string): Promise<string>;\n`
      + "input 是必填字符串；成功解析为 ok。非法输入拒绝 USAGE_ERROR，阶段未开放拒绝 PHASE_NOT_OPEN，读取失败拒绝 READ_FAILED。调用方 await 结果；失败后停止并读取当前阶段。";
    const fsdBirth = birth(e3Document(fsdFile, opened.semantic.version, "fsd", [
      { id: E3_FSD, title: "Retirement 根模块", body: interfaceBody("retirementRoot"), containingChunk: null, role: "root" },
      { id: responsibility, title: "Retirement 叶责任", body: interfaceBody("retireArtifact"), containingChunk: E3_FSD, role: "responsibility" },
      { id: moduleTest, title: "TEST 独立模块验收", containingChunk: E3_FSD, role: "test",
        body: "1. WHEN 执行退役 THEN 系统 SHALL 验证完整来源、正常删除与失败拒绝。\n" + interfaceBody("verifyRetirement") },
    ]));
    fsdBirth.graph.add = [{ src: E3_PRD, dst: E3_FSD, rel: "derives" },
      { src: requirement, dst: responsibility, rel: "derives" }];
    await apply("fsd", { kind: "fsd", file: fsdFile, parent: E3_PRD }, migrate("fsd", fsdBirth));
    const fsdSnapshot = await snapshot();
    const reviews = e3Data(await readInterfaceReviewRecords({ project, version: E3_VERSION }), "v0.31 actual interface review records");
    const reviewContext = e3Data(buildInterfaceReviewContext({ snapshot: fsdSnapshot.semantic,
      existing: reviews.records }), "v0.31 actual interface review sources");
    const review: InterfaceReviewSubmission = { protocol: "interface-review/1", mutationId: "v031-retirement-interface-review",
      requestFingerprint: reviewContext.request_fingerprint, reviewer: { kind: "model", identity: "v031-retirement-fixture" },
      items: reviewContext.targets.map((entry) => {
        const source = reviewContext.sources.find((item) => item.chunk_id === entry.target_chunk)!;
        const line = source.content.split("\n").findIndex((value) => value.includes("export function"));
        const api = /export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];
        if (line < 0 || api === undefined) throw new Error(`Missing real review interface ${entry.target_chunk}`);
        const anchor = { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
        return { targetChunk: entry.target_chunk, sourceFingerprint: entry.source_fingerprint,
          checks: entry.criteria.map((criterion) => ({ criterion, verdict: "supported" as const,
            rationale: `${criterion} 由该接口声明及其完整参数、结果和拒绝边界支持。`, anchors: [anchor] })),
          scenarios: entry.required_scenario_kinds.map((kind, index) => ({ id: `${kind}_${index + 1}`, kind, api,
            inputJson: JSON.stringify(kind === "invalid_input" ? 42 : "input"),
            expectedResultJson: JSON.stringify(kind === "success" || kind === "compatibility" ? "ok"
              : { settled: "rejected", error: { code: kind === "failure_recovery" ? "READ_FAILED" : kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR" } }),
            continuation: kind === "success" || kind === "compatibility" ? "await 结果后继续读取当前版本。" : "停止并按错误码读取当前阶段。",
            basis: [anchor] })),
        };
      }),
    };
    expect(e3Data(await confirmLayer({ project, layer: "fsd", review }), "v0.31 real reviewed FSD confirmation").phase).toBe("fsd-confirm");
    const tddBirth = (tdd: typeof testSpec): Specs.ChangeSet => birth(e3Document(tdd.file, opened.semantic.version, "tdd", [
      { id: tdd.id, title: "Retirement 完整文件设计", containingChunk: null, role: "root",
        body: `target_file: ${tdd.target}\n完整实现与明确失败边界。` },
      { id: `${tdd.id}:TEST`, title: "TEST 文件单元判据", containingChunk: tdd.id, role: "test",
        body: `target_file: ${tdd.target}\n验证完整来源、正常行为及真实失败，不伪造回执。` },
    ]));
    const moduleCoverage: Specs.TestCoverage = { test: moduleTest, kind: "module", subjects: [responsibility],
      testTdds: [testSpec.file], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "v031_module_retirement", testTdd: testSpec.file, scenario: testQuality }] };
    const testBirth = tddBirth(testSpec);
    testBirth.graph.add = [{ src: moduleTest, dst: testSpec.id, rel: "details" }];
    testBirth.graph.artifactBindings.set = [{ tdd: testSpec.file, owner: testSpec.id, target: testSpec.target }];
    testBirth.graph.testCoverage.set = [{ test: testQuality, kind: "unit", subjects: [testSpec.id],
      testTdds: [testSpec.file], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "v031_quality_retirement_test", testTdd: testSpec.file, scenario: null }] }, moduleCoverage];
    await apply("tdd", { kind: "tdd", file: testSpec.file, parent: moduleTest }, migrate("tdd", testBirth));
    const implementationBirth = tddBirth(implementationSpec);
    implementationBirth.graph.add = [{ src: responsibility, dst: implementationSpec.id, rel: "details" }];
    implementationBirth.graph.artifactBindings.set = [{ tdd: implementationSpec.file, owner: implementationSpec.id, target: implementationSpec.target }];
    implementationBirth.graph.testCoverage.set = [{ test: implementationQuality, kind: "unit", subjects: [implementationSpec.id],
      testTdds: [testSpec.file], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "v031_unit_retirement_impl", testTdd: testSpec.file, scenario: null }] },
    { ...moduleCoverage, unitTargets: [implementationQuality] }];
    await apply("tdd", { kind: "tdd", file: implementationSpec.file, parent: responsibility }, implementationBirth);
    // The later implementation birth affects the already accepted shared TEST;
    // explicitly review its complete real file again before layer confirmation.
    await apply("tdd", { kind: "tdd", file: testSpec.file, parent: moduleTest }, { graph: emptyGraph(), decisions: [] });
    expect(e3Data(await confirmLayer({ project, layer: "tdd" }), "v0.31 real TDD confirmation").phase).toBe("tdd-confirm");
    const current = await snapshot();
    return { workspace, before: baseline.semantic, current: current.semantic, original, implementationSpec, testSpec,
      target: path.join(root.cwd, spec.target), keptTarget: path.join(root.cwd, keptTarget), keptBytes };
  }

  it("v043_delivery_originals | saves the first write and delete originals through real preparation and restores only selected artifacts", async () => {
    const { workspace, current, original, target, keptTarget, keptBytes, implementationSpec, testSpec } = await legacyRetirementFixture();
    const loaded: E3TddSpec = { ...implementationSpec, marker: "existing write target" };
    const absent: E3TddSpec = { ...testSpec, marker: "new write target" };
    const writeOriginal = Buffer.from("export const original = 'first 雪 🧪';  \r\n");
    const loadedTarget = e3Artifact(workspace, loaded, writeOriginal);
    if (process.platform !== "win32") fs.chmodSync(loadedTarget, 0o640);
    const originalMode = fs.statSync(loadedTarget).mode & 0o777;
    const originalsRoot = path.join(workspace.project.metaRoot, "generation", E3_VERSION);
    const originalsIndex = path.join(originalsRoot, "originals.json");
    expect(fs.existsSync(originalsIndex)).toBe(false);
    const originalWrites = (prepared: PreparedDelivery) => prepared.registration.writes.changes
      .filter((change) => /\/originals(?:\/|\.json$)/.test(change.path));
    const first = await e3PlanDelivery(current, loaded);
    expect(originalWrites(first).map((change) => path.posix.basename(change.path)).sort())
      .toEqual([sha256(loaded.target) + ".bin", "originals.json"].sort());
    expect(fs.existsSync(originalsIndex)).toBe(false);
    const delivered = await e3Deliver(first);
    const saved = e3Data(await readVersionArtifacts({ project: workspace.project, version: E3_VERSION }), "first real write original");
    expect(saved.entries).toEqual([{ target: loaded.target, owner: loaded.id, tdd: loaded.file,
      state: "loaded", sha256: sha256(writeOriginal), mode: originalMode, bytesFile: "originals/" + sha256(loaded.target) + ".bin" }]);
    const savedIndex = fs.readFileSync(originalsIndex);
    const savedBytesPath = path.join(originalsRoot, "originals", sha256(loaded.target) + ".bin");
    expect(fs.readFileSync(savedBytesPath)).toEqual(writeOriginal);
    const generated = Buffer.from("export const generated = 'first actual write';\r\n");
    fs.writeFileSync(loadedTarget, generated);
    if (process.platform !== "win32") fs.chmodSync(loadedTarget, 0o600);
    e3Data(await recordGenerationResult({ prepared: await e3PlanReceipt(workspace, current, delivered.token, loaded) }), "first actual write receipt");
    expect(fs.readFileSync(originalsIndex)).toEqual(savedIndex);
    expect(fs.readFileSync(savedBytesPath)).toEqual(writeOriginal);
    const repeated = await e3PlanDelivery(current, loaded);
    expect(originalWrites(repeated)).toEqual([]);
    const replacement = await e3Deliver(repeated);
    expect(fs.readFileSync(originalsIndex)).toEqual(savedIndex);
    expect(fs.readFileSync(savedBytesPath)).toEqual(writeOriginal);
    fs.writeFileSync(loadedTarget, "export const generated = 'second actual write';\r\n");
    e3Data(await recordGenerationResult({ prepared: await e3PlanReceipt(workspace, current, replacement.token, loaded) }), "second actual write receipt");
    expect(fs.readFileSync(originalsIndex)).toEqual(savedIndex);
    expect(fs.readFileSync(savedBytesPath)).toEqual(writeOriginal);

    const added = await e3PlanDelivery(current, absent);
    expect(originalWrites(added).map((change) => path.posix.basename(change.path))).toEqual(["originals.json"]);
    const addedDelivery = await e3Deliver(added);
    e3Artifact(workspace, absent, Buffer.from("export const newArtifact = true;\r\n"));
    e3Data(await recordGenerationResult({ prepared: await e3PlanReceipt(workspace, current, addedDelivery.token, absent) }), "new target actual receipt");
    const afterAdded = fs.readFileSync(originalsIndex);
    const addedAgain = await e3PlanDelivery(current, absent);
    expect(originalWrites(addedAgain)).toEqual([]);
    await e3Deliver(addedAgain);
    expect(fs.readFileSync(originalsIndex)).toEqual(afterAdded);
    expect(fs.existsSync(path.join(originalsRoot, "originals", sha256(absent.target) + ".bin"))).toBe(false);

    const old = e3Data(resolveRetiringBeforeSnapshot({ snapshot: current, tdd: spec.file, target: spec.target }), "real delete original source");
    const deletion = await e3PlanDelivery(current, spec, "memory", "delete", old);
    expect(originalWrites(deletion).map((change) => path.posix.basename(change.path)).sort())
      .toEqual([sha256(spec.target) + ".bin", "originals.json"].sort());
    await e3Deliver(deletion);
    const deleteIndex = fs.readFileSync(originalsIndex);
    const deleteBytesPath = path.join(originalsRoot, "originals", sha256(spec.target) + ".bin");
    expect(fs.readFileSync(deleteBytesPath)).toEqual(original);
    const deleteAgain = await e3PlanDelivery(current, spec, "memory", "delete", old);
    expect(originalWrites(deleteAgain)).toEqual([]);
    const deleted = await e3Deliver(deleteAgain);
    expect(fs.readFileSync(originalsIndex)).toEqual(deleteIndex);
    fs.unlinkSync(target);
    e3Data(await recordGenerationResult({ prepared: await e3PlanReceipt(workspace, current, deleted.token, spec, "delete", old) }), "real target deletion receipt");
    expect(fs.readFileSync(originalsIndex)).toEqual(deleteIndex);
    expect(fs.readFileSync(deleteBytesPath)).toEqual(original);
    const originals = e3Data(await readVersionArtifacts({ project: workspace.project, version: E3_VERSION }), "all selected first originals");
    expect(originals.entries.map((entry) => entry.target).sort()).toEqual([loaded.target, absent.target, spec.target].sort());
    expect(originals.entries.find((entry) => entry.target === absent.target)).toMatchObject({ state: "absent" });
    const beforeRevert = e3Data(await readMutationSnapshot({ project: workspace.project, version: current.version }), "sources before actual artifact revert");
    const revertTarget = { kind: "artifacts" as const, version: E3_VERSION, tdds: [loaded.file, absent.file, spec.file] };
    const preview = e3Data(await planRevert({ project: workspace.project, target: revertTarget }), "actual selected artifact revert preview");
    e3Data(await executeRevert({ project: workspace.project, target: revertTarget, confirm: true,
      expectedFingerprint: preview.fingerprint }), "actual selected artifact revert");
    expect(fs.readFileSync(loadedTarget)).toEqual(writeOriginal);
    if (process.platform !== "win32") expect(fs.statSync(loadedTarget).mode & 0o777).toBe(originalMode);
    expect(fs.readFileSync(target)).toEqual(original);
    expect(fs.existsSync(path.join(workspace.root, absent.target))).toBe(false);
    expect(fs.readFileSync(keptTarget)).toEqual(keptBytes);
    expect(fs.readFileSync(originalsIndex)).toEqual(deleteIndex);
    expect(fs.readFileSync(savedBytesPath)).toEqual(writeOriginal);
    const afterRevert = e3Data(await readMutationSnapshot({ project: workspace.project, version: current.version }), "designs preserved after artifact revert");
    expect(afterRevert.semantic.documents).toEqual(beforeRevert.semantic.documents);
    expect(afterRevert.semantic.edges).toEqual(beforeRevert.semantic.edges);
    expect(afterRevert.semantic.artifacts).toEqual(beforeRevert.semantic.artifacts);
    expect(afterRevert.history).toEqual(beforeRevert.history);
    const records = e3Data(await readGenerationRecords({ project: workspace.project, version: current.version, mode: "historical" }), "invalidated real results after revert");
    expect(records.deliveries.every((delivery) => !delivery.active)).toBe(true);
    expect(records.receipts.every((receipt) => !receipt.active)).toBe(true);
    expect(await resolveGenerationToken({ project: workspace.project, generationToken: replacement.token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
  }, 90_000);

  it("delivers index-only legacy summaries in memory and file and closes a delete receipt only after real deletion", async () => {
    const { workspace, before, current, original, target, keptTarget, keptBytes } = await legacyRetirementFixture();
    const untouchedSource = structuredClone(current);
    const old = e3Data(resolveRetiringBeforeSnapshot({ snapshot: current,
      tdd: spec.file, target: spec.target }), "legacy retiring before");
    expect(old).toEqual(before);
    expect(old.profile).toBe("legacy-v019");
    expect(old.version).toEqual({ kind: "baseline" });
    expect(current).toEqual(untouchedSource);
    for (const failure of ["chunk hash", "document hash", "historical identity"] as const) {
      const damaged = structuredClone(current);
      const slice = damaged.retiring.find((entry) => entry.obligations.some((obligation) => obligation.target === spec.target))!;
      if (failure === "chunk hash") slice.chunks.find((chunk) => chunk.id === spec.id)!.source.sha256 = "0".repeat(64);
      if (failure === "document hash") slice.documents.find((document) => document.file === spec.file)!.sha256 = "0".repeat(64);
      if (failure === "historical identity") {
        for (const document of slice.documents) document.version = { kind: "version", id: "v9.9" };
        for (const chunk of slice.chunks) chunk.source.version = { kind: "version", id: "v9.9" };
      }
      expect(resolveRetiringBeforeSnapshot({ snapshot: damaged, tdd: spec.file, target: spec.target }), failure)
        .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    }
    const unrelatedOrigin = structuredClone(current);
    unrelatedOrigin.retiring.find((entry) => entry.obligations.some((obligation) => obligation.target === spec.target))!
      .sourceRevision = "0".repeat(64);
    const unrelated = rehash(unrelatedOrigin);
    const unrelatedBefore = e3Data(resolveRetiringBeforeSnapshot({ snapshot: unrelated,
      tdd: spec.file, target: spec.target }), "unmatched migration source keeps current profile");
    expect(unrelatedBefore.profile).toBe("spec-evolution/1");
    expect(buildGenerationContext({ snapshot: unrelated, before: unrelatedBefore, tdd: spec.file,
      artifact: { state: "loaded", target: spec.target, content: original.toString("utf8"), sha256: sha256(original) },
      artifactAction: "delete" })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(current).toEqual(untouchedSource);
    const prepared = await e3PlanDelivery(current, spec, "memory", "delete", old);
    const oldTdd = old.documents.find((document) => document.file === spec.file)!;
    const targetItem = prepared.context.items.find((item) => item.roles.includes("target"));
    expect(targetItem).toMatchObject({ view: "before", state: "retiring", projection: "document",
      source: { file: spec.file, version: old.version }, content: oldTdd.content });
    expect(targetItem!.coveredChunks).toEqual(old.chunks.filter((chunk) => chunk.file === spec.file).map((chunk) => chunk.source));
    expect(prepared.context.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ view: "before", source: expect.objectContaining({ chunk: `${PRD}:generate`, version: old.version }),
        content: old.chunks.find((chunk) => chunk.id === `${PRD}:generate`)!.content }),
      expect.objectContaining({ view: "before", projection: "public-interface",
        source: expect.objectContaining({ chunk: `${FSD}:dependency`, version: old.version }),
        content: expect.stringContaining(dependencyContract) }),
    ]));
    boundary.forbidBundleIO = true;
    const memory = await e3Deliver(prepared).finally(() => { boundary.forbidBundleIO = false; });
    if (memory.output !== "memory") throw new Error("Expected legacy memory deletion delivery");
    expect(memory.content).toContain(oldTdd.content);
    expect(memory.content).toContain(spec.marker);
    expect(memory.content).toContain(original.toString("utf8"));
    expect(memory.content).toContain(dependencyContract);
    expect(memory.bytes).toBe(Buffer.byteLength(memory.content, "utf8"));
    expect(memory.sha256).toBe(sha256(memory.content));
    expect(memory.record).toMatchObject({ version: current.version, tdd: spec.file, target: spec.target,
      sourceRevision: current.revision, artifactAction: "delete", beforeArtifactSha256: sha256(original) });
    const file = await e3Deliver(await e3PlanDelivery(current, spec, "file", "delete", old));
    if (file.output !== "file") throw new Error("Expected legacy file deletion delivery");
    expect(path.isAbsolute(file.path)).toBe(true);
    expect(path.relative(workspace.root, file.path).startsWith("..")).toBe(true);
    const fileBytes = fs.readFileSync(file.path);
    expect(fileBytes).toEqual(Buffer.from(memory.content, "utf8"));
    expect(file).toMatchObject({ bytes: fileBytes.byteLength, sha256: sha256(fileBytes) });
    expect(file.token).not.toBe(memory.token);
    expect(await resolveGenerationToken({ project: workspace.project, generationToken: memory.token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    const tokenBinding = e3Data(await resolveGenerationToken({ project: workspace.project,
      generationToken: file.token }), "current legacy delete token");
    const unchanged = e3Image(workspace);
    expect(await planGenerationResult({ project: workspace.project, snapshot: current, before: old,
      generationToken: file.token, tokenBinding, changedFiles: [spec.target], artifactAction: "delete" }))
      .toMatchObject({ ok: false, code: "GENERATION_INVALID" });
    expect(fs.readFileSync(target)).toEqual(original);
    expect(e3Data(await readGenerationRecords({ project: workspace.project, version: current.version,
      tdd: spec.file, mode: "historical" }), "no premature legacy receipt").receipts).toEqual([]);
    expect(e3Image(workspace)).toEqual(unchanged);
    fs.unlinkSync(target);
    const receipt = e3Data(await recordGenerationResult({
      prepared: await e3PlanReceipt(workspace, current, file.token, spec, "delete", old),
    }), "real legacy deleted receipt");
    expect(receipt).toMatchObject({ deliveryId: file.record.id, version: current.version, tdd: spec.file,
      target: spec.target, artifactAction: "delete", artifactState: "absent",
      beforeArtifactSha256: sha256(original), active: true });
    expect(receipt).not.toHaveProperty("artifactSha256");
    const afterReceipt = e3Image(workspace);
    for (const mode of ["current", "historical"] as const) {
      const records = e3Data(await readGenerationRecords({ project: workspace.project,
        version: current.version, tdd: spec.file, mode }), `${mode} legacy deleted receipt`);
      expect(records.check).toMatchObject({ passed: true, issues: [] });
      expect(records.receipts).toEqual([receipt]);
      expect(records.reuses).toEqual([]);
      expect(records.deliveries.filter((entry) => entry.active)).toEqual([file.record]);
      expect(records.deliveries.find((entry) => entry.id === memory.record.id)).toEqual({ ...memory.record, active: false });
    }
    expect(e3Image(workspace)).toEqual(afterReceipt);
    // This orchestration provider records the actual receipt only; coordinator
    // migration bookkeeping is separate and must not be invented by this fixture.
    const persisted = e3Data(await readMutationSnapshot({ project: workspace.project,
      version: current.version }), "unchanged legacy original after receipt");
    expect(persisted.semantic).toEqual(current);
    expect(persisted.semantic.migration!.sourceDocuments).toEqual(before.documents);
    expect(persisted.semantic.migration!.sourceEdges).toEqual(before.edges);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readFileSync(keptTarget)).toEqual(keptBytes);
    for (const document of before.documents) {
      expect(fs.readFileSync(path.join(workspace.project.docsRoot, ...document.file.split("/"))))
        .toEqual(Buffer.from(document.content, "utf8"));
    }
  }, 90_000);

  describe("v032_legacy_delete", () => {
    it("delivers complete headerless legacy dependency content in memory and file and records only the real target deletion", async () => {
      const { workspace, before, current, original, target, keptTarget, keptBytes } = await legacyRetirementFixture(false);
      const old = e3Data(resolveRetiringBeforeSnapshot({ snapshot: current,
        tdd: spec.file, target: spec.target }), "v0.32 exact legacy retiring source");
      expect(old).toEqual(before);
      expect(old.profile).toBe("legacy-v019");
      const dependency = old.chunks.find((chunk) => chunk.id === `${FSD}:dependency`)!;
      const dependencyDocument = old.documents.find((document) => document.file === dependency.file)!;
      const dependencyRange = dependencyDocument.chunks.find((range) => range.id === dependency.id)!;
      const dependencyBytes = Buffer.from(dependencyDocument.content, "utf8")
        .subarray(dependencyRange.startByte, dependencyRange.endByte);
      expect(dependency.content).not.toContain("对外接口");
      expect(dependency.content).not.toContain(dependencyContract);
      expect(dependencyBytes).toEqual(Buffer.from(dependency.content, "utf8"));
      expect(dependencyBytes.byteLength).toBe(Buffer.byteLength(dependency.content, "utf8"));
      expect(sha256(dependencyBytes)).toBe(dependency.source.sha256);
      expect(dependencyRange.sha256).toBe(dependency.source.sha256);
      expect(old.interfaceExports.filter((entry) => entry.boundary === dependency.id)).toEqual([]);
      expect(old.dependencyUses.filter((entry) => entry.boundaryProvider === dependency.id && entry.symbols.length > 0)).toEqual([]);
      const sources = e3Data(resolveSources({ current, before: old, profile: "generation",
        target: spec.file, artifactAction: "delete" }), "v0.32 headerless legacy delete sources");
      const dependencyItems = sources.items.filter((item) => item.source.chunk === dependency.id);
      expect(dependencyItems).toHaveLength(1);
      expect(dependencyItems[0]).toMatchObject({ projection: "content", view: "before",
        source: dependency.source, text: dependency.content, roles: expect.arrayContaining(["dependency"]) });
      expect(sources.items.some((item) => item.source.chunk === dependency.id && item.projection === "public-interface")).toBe(false);
      expect(sources.edges).toEqual(expect.arrayContaining([expect.objectContaining({ view: "before",
        edge: { src: `${FSD}:generate`, dst: dependency.id, rel: "depends_on" } })]));
      const memoryPrepared = await e3PlanDelivery(current, spec, "memory", "delete", old);
      expect(memoryPrepared.context.items).toEqual(expect.arrayContaining([expect.objectContaining({
        source: dependency.source, projection: "full", view: "before", state: "retiring", content: dependency.content,
        roles: expect.arrayContaining(["dependency"]),
      })]));
      const oldTdd = old.documents.find((document) => document.file === spec.file)!;
      boundary.forbidBundleIO = true;
      const memory = await e3Deliver(memoryPrepared).finally(() => { boundary.forbidBundleIO = false; });
      if (memory.output !== "memory") throw new Error("Expected headerless legacy memory carrier");
      expect(memory.content).toContain(oldTdd.content);
      expect(memory.content).toContain(dependency.content);
      expect(memory.content).toContain(dependency.source.sha256);
      expect(memory.content).toContain(original.toString("utf8"));
      expect(memory).toMatchObject({ bytes: Buffer.byteLength(memory.content, "utf8"), sha256: sha256(memory.content) });
      const file = await e3Deliver(await e3PlanDelivery(current, spec, "file", "delete", old));
      if (file.output !== "file") throw new Error("Expected headerless legacy file carrier");
      expect(path.isAbsolute(file.path)).toBe(true);
      expect(path.relative(workspace.root, file.path).startsWith("..")).toBe(true);
      const bytes = fs.readFileSync(file.path);
      expect(bytes).toEqual(Buffer.from(memory.content, "utf8"));
      expect(file).toMatchObject({ bytes: bytes.byteLength, sha256: sha256(bytes), record: {
        version: current.version, tdd: spec.file, target: spec.target, artifactAction: "delete",
        sourceRevision: current.revision, beforeArtifactSha256: sha256(original),
      } });
      expect(await resolveGenerationToken({ project: workspace.project, generationToken: memory.token }))
        .toMatchObject({ ok: false, code: "STALE_INPUT" });
      const tokenBinding = e3Data(await resolveGenerationToken({ project: workspace.project,
        generationToken: file.token }), "v0.32 active legacy delete token");
      const beforeRejection = e3Image(workspace);
      expect(await planGenerationResult({ project: workspace.project, snapshot: current, before: old,
        generationToken: file.token, tokenBinding, changedFiles: [spec.target], artifactAction: "delete" }))
        .toMatchObject({ ok: false, code: "GENERATION_INVALID" });
      expect(e3Data(await readGenerationRecords({ project: workspace.project, version: current.version,
        tdd: spec.file, mode: "historical" }), "v0.32 no premature delete receipt").receipts).toEqual([]);
      expect(e3Image(workspace)).toEqual(beforeRejection);
      expect(fs.readFileSync(target)).toEqual(original);
      fs.unlinkSync(target);
      const receipt = e3Data(await recordGenerationResult({
        prepared: await e3PlanReceipt(workspace, current, file.token, spec, "delete", old),
      }), "v0.32 real headerless legacy delete receipt");
      expect(receipt).toMatchObject({ deliveryId: file.record.id, version: current.version, tdd: spec.file,
        target: spec.target, artifactAction: "delete", artifactState: "absent",
        beforeArtifactSha256: sha256(original), active: true });
      expect(receipt).not.toHaveProperty("artifactSha256");
      for (const mode of ["current", "historical"] as const) {
        const records = e3Data(await readGenerationRecords({ project: workspace.project,
          version: current.version, tdd: spec.file, mode }), `v0.32 ${mode} headerless legacy delete receipt`);
        expect(records.check).toMatchObject({ passed: true, issues: [] });
        expect(records.receipts).toEqual([receipt]);
        expect(records.reuses).toEqual([]);
        expect(records.deliveries.filter((entry) => entry.active)).toEqual([file.record]);
      }
      const persisted = e3Data(await readMutationSnapshot({ project: workspace.project,
        version: current.version }), "v0.32 unchanged original sources after provider receipt");
      expect(persisted.semantic).toEqual(current);
      expect(persisted.semantic.migration!.sourceChunks).toEqual(before.chunks);
      expect(persisted.semantic.migration!.sourceDocuments).toEqual(before.documents);
      expect(persisted.semantic.migration!.sourceEdges).toEqual(before.edges);
      expect(e3Data(resolveRetiringBeforeSnapshot({ snapshot: persisted.semantic,
        tdd: spec.file, target: spec.target }), "v0.32 traceable original source after deletion")).toEqual(old);
      expect(fs.existsSync(target)).toBe(false);
      expect(fs.readFileSync(keptTarget)).toEqual(keptBytes);
      for (const document of before.documents) {
        expect(fs.readFileSync(path.join(workspace.project.docsRoot, ...document.file.split("/"))))
          .toEqual(Buffer.from(document.content, "utf8"));
      }
    }, 90_000);
  });

  it("rejects corrupt and conflicting legacy source facts while keeping current new-model retirement strict", async () => {
    const workspace = await e3InitializeBaseline([spec]);
    const original = Buffer.from("export const retired = 'current format';\r\n");
    e3Artifact(workspace, spec, original);
    const artifact = { state: "loaded" as const, target: spec.target,
      content: original.toString("utf8"), sha256: sha256(original) };
    const currentBefore = workspace.baseline.semantic;
    const current = e3RetireTdd(currentBefore, spec);
    const selected = e3Data(resolveRetiringBeforeSnapshot({ snapshot: current,
      tdd: spec.file, target: spec.target }), "strict current retirement");
    expect(selected.profile).toBe("spec-evolution/1");
    expect(buildGenerationContext({ snapshot: current, before: selected, tdd: spec.file,
      artifact, artifactAction: "delete" }).ok).toBe(true);
    const indexOnly = structuredClone(currentBefore);
    indexOnly.chunks.find((chunk) => chunk.id === spec.id)!.summary = "index metadata without a raw summary";
    const strict = e3RetireTdd(rehash(indexOnly), spec);
    const strictBefore = e3Data(resolveRetiringBeforeSnapshot({ snapshot: strict,
      tdd: spec.file, target: spec.target }), "index-only current retirement");
    expect(strictBefore.profile).toBe("spec-evolution/1");
    expect(buildGenerationContext({ snapshot: strict, before: strictBefore, tdd: spec.file,
      artifact, artifactAction: "delete" })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });

    // Pure rejection inputs model captured historical facts. The actual stored
    // project is never changed to manufacture a passing legacy source.
    const legacyBefore = rehash({ ...indexOnly, profile: "legacy-v019" });
    const legacy = e3RetireTdd(legacyBefore, spec);
    const legacyOld = e3Data(resolveRetiringBeforeSnapshot({ snapshot: legacy,
      tdd: spec.file, target: spec.target }), "legitimate standalone legacy before");
    expect(buildGenerationContext({ snapshot: legacy, before: legacyOld, tdd: spec.file,
      artifact, artifactAction: "delete" }).ok).toBe(true);
    const explicit = structuredClone(legacyBefore);
    const sourceDocument = explicit.documents.find((document) => document.file === spec.file)!;
    const parsed = e3Data(parseSpecDocument({ file: spec.file, version: sourceDocument.version,
      content: sourceDocument.content.replace(`<!-- @id:${spec.id} -->`,
        `<!-- @id:${spec.id} -->\r\n<!-- @summary: explicit raw summary -->`) }), "explicit old summary source");
    expect(parsed.chunks[0]!.summary).toBe("explicit raw summary");
    explicit.documents = explicit.documents.map((document) => document.file === spec.file ? parsed.document : document);
    explicit.chunks = explicit.chunks.map((chunk) => chunk.file === spec.file
      ? { ...chunk, ...parsed.chunks.find((entry) => entry.id === chunk.id)!, summary: chunk.summary }
      : chunk);
    const conflict = e3RetireTdd(rehash(explicit), spec);
    const conflictBefore = e3Data(resolveRetiringBeforeSnapshot({ snapshot: conflict,
      tdd: spec.file, target: spec.target }), "explicit summary conflict before");
    expect(conflictBefore.profile).toBe("legacy-v019");
    expect(buildGenerationContext({ snapshot: conflict, before: conflictBefore, tdd: spec.file,
      artifact, artifactAction: "delete" })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    const badHash = structuredClone(legacy);
    badHash.retiring[0]!.chunks.find((chunk) => chunk.id === spec.id)!.source.sha256 = "0".repeat(64);
    expect(resolveRetiringBeforeSnapshot({ snapshot: badHash, tdd: spec.file, target: spec.target }))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    const wrongVersion = structuredClone(legacy);
    wrongVersion.retiring[0]!.documents[0]!.version = { kind: "version", id: "v9.9" };
    expect(resolveRetiringBeforeSnapshot({ snapshot: wrongVersion, tdd: spec.file, target: spec.target }))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(workspace.baseline.semantic).toEqual(currentBefore);
  });
});

describe("context delivery", () => {
  it("defaults to complete memory content without accessing a temporary bundle and still persists a verifiable delivery", async () => {
    const body = Array.from({ length: 5000 }, (_, index) => `${index}: 内存完整正文 雪 🧪 é  `).join("\n")
      + "\n规格原文：下一步由宿主决定，不能删除这句原文。";
    const { root } = await fixture({ rich: true, body });
    const beforeArtifact = artifact(root);
    const expected = codegenPrepare(root, null, TDD);
    const before = treeSnapshot(root);
    boundary.forbidBundleIO = true;
    const delivery = prepareDelivery(root, { tddRoot: TDD });
    expect(delivery).toMatchObject({ version: VERSION, target_file: TARGET, tdd_root: TDD, target_state: "loaded" });
    expect(delivery).not.toHaveProperty("bundle_path");
    expectNoOrchestration(delivery);
    expect(delivery.content).toContain(body);
    expect(delivery.content).toContain(beforeArtifact.toString("utf8"));
    expect(delivery.bytes).toBe(Buffer.byteLength(delivery.content, "utf8"));
    expect(delivery.bytes).toBeGreaterThan(200_000);
    expect(delivery.sha256).toBe(sha256(delivery.content));
    for (const item of [...expected.upstream, ...expected.dependencies]) {
      expect(delivery.content).toContain(item.content);
      expect(delivery.content).toContain(`id: ${JSON.stringify(item.id)}`);
      expect(delivery.content).toContain(`source_file: ${JSON.stringify(item.file)}`);
      expect(delivery.content).toContain(`selection_reason: ${JSON.stringify(item.selectionReason)}`);
    }
    expect(boundary.createdBundles).toEqual([]);
    const after = treeSnapshot(root);
    expect(Object.keys(after).filter((name) => before[name] !== after[name])).toEqual([`project-docs/.meta/versions/${VERSION}.yaml`]);
    const stored = metadata(root).generation?.deliveries[0];
    expect(stored).toMatchObject({ bundle_sha256: delivery.sha256, token_digest: sha256(delivery.generation_token),
      before_artifact: { state: "loaded", sha256: sha256(beforeArtifact) } });
    expect(stored).not.toHaveProperty("content");
    expect(stored).not.toHaveProperty("bundle_path");
    expect(fs.readFileSync(path.join(root.meta, "versions", `${VERSION}.yaml`), "utf8")).not.toContain(delivery.generation_token);
    const generated = artifact(root, "export const memoryGenerated = '雪';\n");
    expect(registerGenerationReceipt(root, { generation_token: delivery.generation_token })).toMatchObject({
      bundle_sha256: delivery.sha256, artifact_sha256: sha256(generated),
    });
    expect(verifyGenerationReceipts(root, VERSION).findings).toEqual([
      expect.objectContaining({ tdd_root: "[TDD]-implementation", code: "GENERATION_RECEIPT_MISSING" }),
    ]);
  });

  it.each(["absent", "unreadable"] as const)("returns structured memory target state %s without consulting the temporary directory", async (state) => {
    const { root } = await fixture();
    if (state === "unreadable") fs.mkdirSync(path.join(root.cwd, TARGET), { recursive: true });
    boundary.forbidBundleIO = true;
    const delivery = prepareDelivery(root, { tddRoot: TDD, output: "memory" });
    expect(delivery.target_state).toBe(state);
    expect(delivery.content).toContain(`target_state: ${state}`);
    expect(delivery.content).not.toContain(`target_state: ${state === "absent" ? "unreadable" : "absent"}`);
    expect(delivery).not.toHaveProperty("bundle_path");
    expectNoOrchestration(delivery);
    expect(metadata(root).generation?.deliveries[0]?.before_artifact).toEqual({ state, sha256: null });
    expect(boundary.createdBundles).toEqual([]);
  });

  it.each(["memory", "file"] as const)("keeps both carriers byte equivalent and invalidates the previous %s delivery", async (firstOutput) => {
    const { root } = await fixture();
    artifact(root);
    const first = prepareDelivery(root, { tddRoot: TDD, output: firstOutput });
    const firstBytes = "content" in first ? Buffer.from(first.content, "utf8") : fs.readFileSync(first.bundle_path);
    registerGenerationReceipt(root, { generation_token: first.generation_token });
    const second = prepareDelivery(root, { tddRoot: TDD, output: firstOutput === "memory" ? "file" : "memory" });
    const secondBytes = "content" in second ? Buffer.from(second.content, "utf8") : fs.readFileSync(second.bundle_path);
    expect(secondBytes).toEqual(firstBytes);
    for (const key of ["sha256", "bytes", "version", "target_file", "tdd_root", "source_file"] as const) expect(second[key]).toEqual(first[key]);
    expect(second.generation_token).not.toBe(first.generation_token);
    expect(metadata(root).generation?.deliveries).toHaveLength(1);
    expect(metadata(root).generation?.deliveries[0]?.receipt).toBeNull();
    rejectWithoutWrites(root, () => registerGenerationReceipt(root, { generation_token: first.generation_token }), "GENERATION_TOKEN_STALE");
    expect(registerGenerationReceipt(root, { generation_token: second.generation_token }).bundle_sha256).toBe(second.sha256);
    expect(verifyGenerationReceipts(root, VERSION)).toEqual({ enforcement: "report", passed: true, findings: [] });
    expectNoOrchestration(first);
    expectNoOrchestration(second);
  });

  it("preserves an earlier delivery and receipt when memory metadata persistence fails", async () => {
    const { root } = await fixture();
    artifact(root);
    const first = prepareDelivery(root, { tddRoot: TDD });
    const receipt = registerGenerationReceipt(root, { generation_token: first.generation_token });
    boundary.forbidBundleIO = true;
    boundary.renameTarget = path.join(root.meta, "versions", `${VERSION}.yaml`);
    rejectWithoutWrites(root, () => prepareDelivery(root, { tddRoot: TDD }), "EIO");
    boundary.renameTarget = "";
    expect(registerGenerationReceipt(root, { generation_token: first.generation_token })).toEqual(receipt);
    expect(boundary.createdBundles).toEqual([]);
  });

  it("delivers a large Unicode body, explicit ordered roles, exact bytes and a small CLI pointer", async () => {
    const body = Array.from({ length: 5000 }, (_, index) => `${index}: 完整正文 雪 🧪 é <tag> & \\ path  `).join("\n") + "\n正文结束。";
    const { root } = await fixture({ rich: true, body });
    const oldArtifact = "// before generation 雪\r\nexport const before = 1;\r\n";
    artifact(root, oldArtifact);
    const expected = codegenPrepare(root, null, TDD);
    const beforeTarget = fs.readFileSync(path.join(root.cwd, TARGET));
    let output = "";
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { output += String(chunk); return true; });
    let exitCode: number;
    try { exitCode = await inProject(root, () => runCli(["codegen", "prepare", TDD])); } finally { stdout.mockRestore(); }
    expect(exitCode).toBe(0);
    expect(output.trim().split("\n")).toHaveLength(1);
    const rawResult: unknown = JSON.parse(output);
    expectNoOrchestration(rawResult);
    const result = CoreResultSchema.parse(rawResult);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    const pointer = result.data as unknown as DeliveryPointer;
    trackDirectory(path.dirname(pointer.bundle_path));
    expect(path.isAbsolute(pointer.bundle_path)).toBe(true);
    const relative = path.relative(root.cwd, pointer.bundle_path);
    expect(path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)).toBe(true);
    expect(pointer).toMatchObject({ version: VERSION, target_file: TARGET, tdd_root: TDD,
      source_file: path.join(root.root, "versions", VERSION, "tdd", `${TDD}.md`) });
    const bytes = fs.readFileSync(pointer.bundle_path);
    const text = bytes.toString("utf8");
    expect(bytes.length).toBeGreaterThan(200_000);
    expect(pointer.bytes).toBe(bytes.length);
    expect(pointer.sha256).toBe(sha256(bytes));
    expect(Buffer.byteLength(output)).toBeLessThan(10_000);
    expect(output).not.toContain("4999: 完整正文");
    expect(text).toContain(body);
    expect(text).toContain(oldArtifact);
    const roles = ["实现规格", "直接开发依据", "依赖的对外接口", "所属域约束", "相关实现参考", "产品意图", "目标文件现状"];
    const positions = roles.map((role, index) => text.indexOf(`## ${index + 1}. ${role}`));
    expect(positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1]!))).toBe(true);
    for (const item of [...expected.upstream, ...expected.dependencies]) {
      expect(text).toContain(item.content);
      expect(text).toContain(`id: ${JSON.stringify(item.id)}`);
      expect(text).toContain(`source_file: ${JSON.stringify(item.file)}`);
      expect(text).toContain(`selection_reason: ${JSON.stringify(item.selectionReason)}`);
    }
    expect(fs.readFileSync(path.join(root.cwd, TARGET))).toEqual(beforeTarget);
    expectNoOrchestration(pointer);
    expect(pointer).not.toHaveProperty("content");
    expect(pointer).not.toHaveProperty("target_state");
    expect(text).not.toMatch(/core 不调用 LLM|下一步|registerGenerationReceipt|不得以空内容覆盖/);
    const persisted = fs.readFileSync(path.join(root.meta, "versions", `${VERSION}.yaml`), "utf8");
    expect(persisted).not.toContain(pointer.generation_token);
    expect(metadata(root).generation?.deliveries[0]).toMatchObject({ token_digest: sha256(pointer.generation_token), before_artifact: { state: "loaded", sha256: sha256(beforeTarget) } });
  }, 30_000);

  it("preserves CRLF and trailing spaces from an existing confirmed source byte for byte", async () => {
    const { root } = await fixture();
    // This isolated compatibility case changes only source encoding, after the real confirmation flow.
    const source = path.join(root.root, "versions", VERSION, "tdd", `${TDD}.md`);
    const raw = fs.readFileSync(source, "utf8").replace(/\r?\n/g, "\r\n").replace(/\r\n$/, "  \r\n");
    fs.writeFileSync(source, raw);
    const pointer = deliver(root);
    expect(fs.readFileSync(pointer.bundle_path, "utf8")).toContain(raw);
  });

  it.each(["absent", "unreadable"] as const)("keeps target state %s distinct and marks empty roles explicitly", async (state) => {
    const { root } = await fixture();
    if (state === "unreadable") fs.mkdirSync(path.join(root.cwd, TARGET), { recursive: true });
    const pointer = deliver(root);
    const text = fs.readFileSync(pointer.bundle_path, "utf8");
    expect(text).toContain(`target_state: ${state}`);
    expect(text).toMatch(/## 5\. 相关实现参考\s+（无）/);
    expect(metadata(root).generation?.deliveries[0]?.before_artifact).toEqual({ state, sha256: null });
    if (state === "unreadable") {
      expect(text).not.toContain("target_state: absent");
      expect(text).toContain("目标文件存在但读取失败");
    }
    expectNoOrchestration(pointer);
    expect(text).not.toMatch(/不得以空内容覆盖|暂停覆盖|下一步/);
  });

  it("rejects unconfirmed active TDD through both APIs without issuing a token", async () => {
    const { root } = await fixture({ confirmed: false });
    for (const output of ["memory", "file"] as const) {
      rejectWithoutWrites(root, () => prepareDelivery(root, { tddRoot: TDD, output }), "TDD_NOT_CONFIRMED");
    }
    const before = treeSnapshot(root);
    const result = await inProject(root, () => dispatch(["codegen", "prepare", TDD]));
    expect(result).toMatchObject({ ok: false, code: "TDD_NOT_CONFIRMED" });
    expect(result).not.toHaveProperty("data");
    expectNoOrchestration(result);
    expect(treeSnapshot(root)).toEqual(before);
    expect(metadata(root).generation).toBeNull();
  }, 30_000);

  it.each([
    ["missing file", "CODEGEN_SOURCE_MISSING"],
    ["missing chunk", "CODEGEN_CHUNK_MISSING"],
    ["invalid chunk syntax", "CHUNK_PARSE_ERROR"],
  ])("rejects an active override with %s instead of falling back to baseline", async (failure, code) => {
    const { root } = await fixture();
    await mergeFixture(root);
    new VersionManager(root).versionCreate("v0.11");
    await writeTree(root, { action: "modify", body: "CURRENT_VERSION_BODY", target: "src/current.ts" });
    const pointer = deliver(root);
    expect(pointer).toMatchObject({ version: "v0.11", target_file: "src/current.ts" });
    expect(fs.readFileSync(pointer.bundle_path, "utf8")).toContain("CURRENT_VERSION_BODY");
    const baseline = fs.readFileSync(path.join(root.docs, "tdd", `${TDD}.md`));
    if (failure === "missing file") fs.unlinkSync(pointer.source_file);
    else if (failure === "missing chunk") fs.writeFileSync(pointer.source_file, "<!-- @id:[TDD]-other -->\n## Other\n");
    else fs.writeFileSync(pointer.source_file, "<!-- @id:[TDD]-INVALID -->\n## Invalid\n");
    const generation = metadata(root, "v0.11").generation;
    for (const output of ["memory", "file"] as const) {
      rejectWithoutWrites(root, () => prepareDelivery(root, { tddRoot: TDD, output }), code!);
    }
    expect(metadata(root, "v0.11").generation).toEqual(generation);
    expect(fs.readFileSync(path.join(root.docs, "tdd", `${TDD}.md`))).toEqual(baseline);
  });

  it.each(["bundle", "readback", "metadata"] as const)("preserves the previous delivery and receipt when %s fails", async (failure) => {
    const { root } = await fixture();
    const pointer = deliver(root);
    artifact(root);
    const receipt = registerGenerationReceipt(root, { generation_token: pointer.generation_token });
    const oldBundle = fs.readFileSync(pointer.bundle_path);
    const createdBefore = boundary.createdBundles.length;
    if (failure === "bundle") boundary.bundleWrite = true;
    else if (failure === "readback") boundary.bundleCorrupt = true;
    else boundary.renameTarget = path.join(root.meta, "versions", `${VERSION}.yaml`);
    rejectWithoutWrites(root, () => prepareDelivery(root, { tddRoot: TDD, output: "file" }), failure === "readback" ? "DELIVERY_CONTENT_MISMATCH" : "EIO");
    boundary.bundleWrite = false;
    boundary.bundleCorrupt = false;
    boundary.renameTarget = "";
    expect(boundary.createdBundles.length).toBe(createdBefore + 1);
    for (const directory of boundary.createdBundles.slice(createdBefore)) expect(fs.existsSync(directory)).toBe(false);
    expect(fs.readFileSync(pointer.bundle_path)).toEqual(oldBundle);
    expect(registerGenerationReceipt(root, { generation_token: pointer.generation_token })).toEqual(receipt);
  });

  it("rejects a system temporary directory inside the project without touching old delivery state", async () => {
    const { root } = await fixture();
    const pointer = deliver(root);
    boundary.temporaryRoot = root.cwd;
    rejectWithoutWrites(root, () => prepareDelivery(root, { tddRoot: TDD, output: "file" }), "DELIVERY_PATH_INVALID");
    expect(metadata(root).generation?.deliveries[0]?.token_digest).toBe(sha256(pointer.generation_token));
  });

  it("defaults to baseline only after there is no active version", async () => {
    const { root } = await fixture();
    await mergeFixture(root);
    const pointer = deliver(root);
    expect(pointer).toMatchObject({ version: null, source_file: path.join(root.docs, "tdd", `${TDD}.md`) });
    expect(fs.existsSync(path.join(root.meta, "generation-baseline.yaml"))).toBe(true);
    artifact(root);
    expect(registerGenerationReceipt(root, { generation_token: pointer.generation_token }).version).toBeNull();
    new VersionManager(root).versionCreate("v0.11");
    rejectWithoutWrites(root, () => registerGenerationReceipt(root, { generation_token: pointer.generation_token }), "GENERATION_TOKEN_STALE");
  });
});

describe("generation receipts", () => {
  it("records actual artifact bytes after generation and makes unchanged registration idempotent", async () => {
    const { root } = await fixture();
    const before = artifact(root, "// before\r\n");
    const pointer = deliver(root);
    expect(metadata(root).generation?.deliveries[0]?.before_artifact).toEqual({ state: "loaded", sha256: sha256(before) });
    const generated = artifact(root, "export const result = '完整 🧪';\r\n");
    const receipt = registerGenerationReceipt(root, { generation_token: pointer.generation_token });
    expect(receipt).toEqual({ version: VERSION, tdd_root: TDD, target_file: TARGET,
      bundle_sha256: pointer.sha256, artifact_sha256: sha256(generated), generated_at: expect.any(String) });
    expect(Number.isNaN(Date.parse(receipt.generated_at))).toBe(false);
    expect(receipt.artifact_sha256).not.toBe(sha256(before));
    const snapshot = treeSnapshot(root);
    expect(registerGenerationReceipt(root, { generation_token: pointer.generation_token })).toEqual(receipt);
    expect(verifyGenerationReceipts(root, VERSION)).toEqual({ enforcement: "report", passed: true, findings: [] });
    expect(treeSnapshot(root)).toEqual(snapshot);
  });

  it("rejects a forged token and a valid token from another project without any partial record", async () => {
    const { root } = await fixture();
    const other = await fixture();
    const pointer = deliver(root);
    artifact(root);
    artifact(other.root);
    rejectWithoutWrites(root, () => registerGenerationReceipt(root, { generation_token: "fabricated-token" }), "GENERATION_TOKEN_INVALID");
    rejectWithoutWrites(other.root, () => registerGenerationReceipt(other.root, { generation_token: pointer.generation_token }), "GENERATION_TOKEN_STALE");
    expect(metadata(other.root).generation).toBeNull();
    expect(metadata(root).generation?.deliveries[0]?.receipt).toBeNull();
  });

  it("invalidates an old token and receipt even when redelivery has the identical bundle hash", async () => {
    const { root } = await fixture();
    artifact(root);
    const first = deliver(root);
    registerGenerationReceipt(root, { generation_token: first.generation_token });
    const oldRecord = metadata(root).generation?.deliveries[0];
    const second = deliver(root);
    expect(second.sha256).toBe(first.sha256);
    expect(second.generation_token).not.toBe(first.generation_token);
    expect(metadata(root).generation?.deliveries).toHaveLength(1);
    expect(metadata(root).generation?.deliveries[0]?.delivery_id).not.toBe(oldRecord?.delivery_id);
    expect(metadata(root).generation?.deliveries[0]?.receipt).toBeNull();
    rejectWithoutWrites(root, () => registerGenerationReceipt(root, { generation_token: first.generation_token }), "GENERATION_TOKEN_STALE");
    expect(verifyGenerationReceipts(root, VERSION).findings).toEqual([
      expect.objectContaining({ code: "GENERATION_RECEIPT_MISSING", tdd_root: TDD, target_file: TARGET }),
    ]);
    expect(registerGenerationReceipt(root, { generation_token: second.generation_token }).bundle_sha256).toBe(second.sha256);
  });

  it("rejects changed specifications, then invalidates the old identity on different-content redelivery", async () => {
    const { root } = await fixture();
    const first = deliver(root);
    artifact(root);
    registerGenerationReceipt(root, { generation_token: first.generation_token });
    fs.appendFileSync(first.source_file, "\n规格发生外部变化。\n");
    rejectWithoutWrites(root, () => registerGenerationReceipt(root, { generation_token: first.generation_token }), "GENERATION_SPEC_CHANGED");
    expect(verifyGenerationReceipts(root, VERSION).findings).toEqual([
      expect.objectContaining({ code: "GENERATION_SPEC_CHANGED", tdd_root: TDD }),
    ]);
    const second = deliver(root);
    expect(second.sha256).not.toBe(first.sha256);
    rejectWithoutWrites(root, () => registerGenerationReceipt(root, { generation_token: first.generation_token }), "GENERATION_TOKEN_STALE");
  });

  it("invalidates the old token through the real TDD revert and reconfirm flow", async () => {
    const { root, manager } = await fixture();
    const pointer = deliver(root);
    artifact(root);
    registerGenerationReceipt(root, { generation_token: pointer.generation_token });
    manager.revertLayer("tdd");
    await writeDocument(manager, "tdd", TDD, tddText(TDD, TARGET, "返工后的规格。"), { parent: `${FSD}:generate`, action: "add" });
    manager.confirmLayer("tdd");
    expect(metadata(root).generation).toBeNull();
    rejectWithoutWrites(root, () => registerGenerationReceipt(root, { generation_token: pointer.generation_token }), "GENERATION_TOKEN_STALE");
    expect(verifyGenerationReceipts(root, VERSION).findings[0]?.code).toBe("GENERATION_RECEIPT_MISSING");
  });

  it("does not revive a token after deleting and recreating the same version", async () => {
    const { root } = await fixture();
    const pointer = deliver(root);
    artifact(root);
    registerGenerationReceipt(root, { generation_token: pointer.generation_token });
    const versions = new VersionManager(root);
    expect((await versions.versionRevert(VERSION, { confirm: true })).mode).toBe("unmerged");
    versions.versionCreate(VERSION);
    await writeTree(root);
    expect(metadata(root).generation).toBeNull();
    rejectWithoutWrites(root, () => registerGenerationReceipt(root, { generation_token: pointer.generation_token }), "GENERATION_TOKEN_STALE");
  });

  it("rejects a changed target declaration without registering against either path", async () => {
    const { root } = await fixture();
    const pointer = deliver(root);
    artifact(root);
    artifact(root, "// other target\n", "src/other.ts");
    fs.writeFileSync(pointer.source_file, tddText(TDD, "src/other.ts"));
    rejectWithoutWrites(root, () => registerGenerationReceipt(root, { generation_token: pointer.generation_token }), "GENERATION_SPEC_CHANGED");
    expect(metadata(root).generation?.deliveries[0]?.receipt).toBeNull();
  });

  it.each([
    ["absent", "GENERATION_ARTIFACT_MISSING"],
    ["unreadable", "GENERATION_ARTIFACT_UNREADABLE"],
  ])("rejects an %s artifact without creating a receipt", async (state, code) => {
    const { root } = await fixture();
    const pointer = deliver(root);
    if (state === "unreadable") fs.mkdirSync(path.join(root.cwd, TARGET), { recursive: true });
    rejectWithoutWrites(root, () => registerGenerationReceipt(root, { generation_token: pointer.generation_token }), code!);
    expect(metadata(root).generation?.deliveries[0]?.receipt).toBeNull();
  });

  it.each([
    ["changed", "GENERATION_ARTIFACT_CHANGED"],
    ["missing", "GENERATION_ARTIFACT_MISSING"],
    ["unreadable", "GENERATION_ARTIFACT_UNREADABLE"],
  ])("detects a registered artifact becoming %s and cannot wash the change through registration", async (state, code) => {
    const { root } = await fixture();
    const pointer = deliver(root);
    artifact(root);
    const receipt = registerGenerationReceipt(root, { generation_token: pointer.generation_token });
    if (state === "changed") artifact(root, "// tampered bytes\n");
    else {
      fs.unlinkSync(path.join(root.cwd, TARGET));
      if (state === "unreadable") fs.mkdirSync(path.join(root.cwd, TARGET));
    }
    rejectWithoutWrites(root, () => registerGenerationReceipt(root, { generation_token: pointer.generation_token }), code!);
    const before = treeSnapshot(root);
    expect(verifyGenerationReceipts(root, VERSION).findings).toEqual([
      expect.objectContaining({ code, tdd_root: TDD, target_file: TARGET }),
    ]);
    expect(treeSnapshot(root)).toEqual(before);
    expect(metadata(root).generation?.deliveries[0]?.receipt).toMatchObject(receipt);
  });

  it("preserves a pending delivery when atomic receipt persistence fails", async () => {
    const { root } = await fixture();
    const pointer = deliver(root);
    artifact(root);
    boundary.renameTarget = path.join(root.meta, "versions", `${VERSION}.yaml`);
    rejectWithoutWrites(root, () => registerGenerationReceipt(root, { generation_token: pointer.generation_token }), "EIO");
    boundary.renameTarget = "";
    expect(metadata(root).generation?.deliveries[0]?.receipt).toBeNull();
    expect(registerGenerationReceipt(root, { generation_token: pointer.generation_token }).artifact_sha256).toBe(sha256(fs.readFileSync(path.join(root.cwd, TARGET))));
  });

  it.each(["bytes", "hash", "target", "version", "inside-project", "relative-path"] as const)("validates %s before issuing any replacement token", async (field) => {
    const { root } = await fixture();
    const pointer = deliver(root);
    const input = deliveryInput(pointer);
    if (field === "bytes") input.bytes += 1;
    if (field === "hash") input.bundle_sha256 = "0".repeat(64);
    if (field === "target") input.target_file = "src/other.ts";
    if (field === "version") input.version = null;
    if (field === "inside-project") {
      input.bundle_path = path.join(root.cwd, "copied-bundle.md");
      fs.copyFileSync(pointer.bundle_path, input.bundle_path);
    }
    if (field === "relative-path") input.bundle_path = "bundle.md";
    rejectWithoutWrites(root, () => issueGenerationToken(root, input), field === "target" || field === "version" ? "GENERATION_SPEC_CHANGED" : "GENERATION_TOKEN_INVALID");
    expect(metadata(root).generation?.deliveries[0]?.token_digest).toBe(sha256(pointer.generation_token));
  });

  it.each(["bytes", "hash", "target", "version", "body", "source"] as const)("validates actual memory %s before replacing a valid delivery", async (field) => {
    const { root } = await fixture();
    const delivery = prepareDelivery(root, { tddRoot: TDD });
    const input = { version: delivery.version, tdd_root: delivery.tdd_root, target_file: delivery.target_file,
      content: delivery.content, bundle_sha256: delivery.sha256, bytes: delivery.bytes };
    if (field === "bytes") input.bytes += 1;
    if (field === "hash") input.bundle_sha256 = "0".repeat(64);
    if (field === "target") input.target_file = "src/other.ts";
    if (field === "version") input.version = null;
    if (field === "body" || field === "source") {
      const source = codegenPrepare(root, null, TDD).upstream[0]!;
      input.content = input.content.split(field === "body" ? source.content : JSON.stringify(source.file)).join("");
      input.bytes = Buffer.byteLength(input.content, "utf8");
      input.bundle_sha256 = sha256(input.content);
    }
    rejectWithoutWrites(root, () => issueGenerationToken(root, input), field === "bytes" || field === "hash" ? "GENERATION_TOKEN_INVALID" : "GENERATION_SPEC_CHANGED");
    expect(metadata(root).generation?.deliveries[0]?.token_digest).toBe(sha256(delivery.generation_token));
  });

  it("rejects incomplete or malformed delivery identities for both carriers without writing", async () => {
    const { root } = await fixture();
    const pointer = deliver(root);
    const fileInput = deliveryInput(pointer);
    const { bundle_path: _bundlePath, ...identity } = fileInput;
    const memoryInput = { ...identity, content: fs.readFileSync(pointer.bundle_path, "utf8") };
    const before = treeSnapshot(root);
    for (const input of [fileInput, memoryInput]) {
      for (const field of Object.keys(input)) {
        const incomplete: Record<string, unknown> = { ...input };
        delete incomplete[field];
        expect(GenerationDeliveryInputSchema.safeParse(incomplete).success).toBe(false);
      }
      for (const bytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(GenerationDeliveryInputSchema.safeParse({ ...input, bytes }).success).toBe(false);
      }
      expect(GenerationDeliveryInputSchema.safeParse({ ...input, bundle_sha256: "not-a-digest" }).success).toBe(false);
    }
    expect(treeSnapshot(root)).toEqual(before);
  });
});

describe("B0 compact receipt scanning", () => {
  it("keeps multi-TDD Unicode scans compact, bounded, filterable, and fail-closed", async () => {
    const { root, tdds, deliveries, artifacts } = await scannerFixture();
    const beforeCleanScan = treeSnapshot(root);
    const versionSources = path.join(root.root, "versions", VERSION);
    const sourceFiles = [
      path.join(versionSources, "prd", `${PRD}.md`),
      path.join(versionSources, "fsd", `${FSD}.md`),
      ...deliveries.map(({ delivery }) => delivery.source_file),
    ];

    boundary.readCounts.clear();
    boundary.trackReads = true;
    const clean = inspectGenerationReceipts(root, VERSION);
    boundary.trackReads = false;
    expect(clean.verification).toEqual({ enforcement: "report", passed: true, findings: [] });
    expect(clean.candidates.map((candidate) => candidate.tdd_root))
      .toEqual(tdds.map((spec) => spec.id).sort());
    for (const candidate of clean.candidates) {
      expect(Object.keys(candidate).sort()).toEqual(["artifact", "target_file", "tdd_root"]);
      expect(candidate.artifact).toMatchObject({ state: "loaded", sha256: expect.any(String) });
      expect(candidate).not.toHaveProperty("bundle");
      expect(candidate).not.toHaveProperty("content");
    }
    for (const record of clean.deliveries) {
      expect(record).not.toHaveProperty("bundle");
      expect(record).not.toHaveProperty("bundle_path");
      expect(record).not.toHaveProperty("content");
    }
    const compact = JSON.stringify(clean);
    expect(Buffer.byteLength(compact, "utf8")).toBeLessThan(20_000);
    for (const spec of tdds) expect(compact).not.toContain(`${spec.label}:END:完整终止标记`);
    const uniqueSources = [...new Set(sourceFiles)];
    const sourceReads = Object.fromEntries(uniqueSources.map((source) => [source, boundary.readCounts.get(source) ?? 0]));
    expect(sourceReads[sourceFiles[0]!]).toBe(1);
    expect(sourceReads[sourceFiles[1]!]).toBe(1);
    for (const { delivery } of deliveries) {
      expect(sourceReads[delivery.source_file]).toBeGreaterThan(0);
      expect(sourceReads[delivery.source_file]).toBeLessThanOrEqual(2);
    }
    expect(Object.values(sourceReads).reduce((sum, count) => sum + count, 0))
      .toBeLessThanOrEqual(uniqueSources.length + tdds.length);
    for (const spec of tdds) {
      const reads = boundary.readCounts.get(path.join(root.cwd, spec.target)) ?? 0;
      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThanOrEqual(2);
    }
    expect(treeSnapshot(root)).toEqual(beforeCleanScan);
    expect(boundary.createdBundles).toEqual([]);

    const previous = deliveries.find(({ spec }) => spec.id === TDD)!;
    const replacement = prepareDelivery(root, { tddRoot: TDD });
    expect(replacement.content).toContain(previous.spec.body);
    expect(replacement.generation_token).not.toBe(previous.delivery.generation_token);
    rejectWithoutWrites(root, () => registerGenerationReceipt(root, {
      generation_token: previous.delivery.generation_token,
    }), "GENERATION_TOKEN_STALE");
    const missing = inspectGenerationReceipts(root, VERSION);
    expect(missing.verification).toEqual({ enforcement: "report", passed: true, findings: [
      expect.objectContaining({ code: "GENERATION_RECEIPT_MISSING", tdd_root: TDD, target_file: TARGET }),
    ] });
    expect(registerGenerationReceipt(root, { generation_token: replacement.generation_token }).artifact_sha256)
      .toBe(sha256(artifacts[tdds.findIndex((spec) => spec.id === TDD)]!));
    expect(inspectGenerationReceipts(root, VERSION).verification.findings).toEqual([]);

    const selectedDelivery = deliveries.find(({ spec }) => spec.id !== TDD)!;
    const damaged = deliveries.find(({ spec }) => spec.id === TDD)!;
    // Explicit negative fixture: only this historical source is malformed.
    fs.writeFileSync(damaged.delivery.source_file,
      tddText("[TDD]-different", damaged.spec.target, "不相关损坏来源。"));
    writeLocalConfig(root.meta, { generation_receipts: { enforcement: "block" } });

    const beforeSelected = treeSnapshot(root);
    boundary.readCounts.clear();
    boundary.trackReads = true;
    const selected = inspectGenerationReceipts(root, VERSION, selectedDelivery.spec.id);
    boundary.trackReads = false;
    expect(selected).toMatchObject({
      verification: { enforcement: "block", passed: true, findings: [] },
      candidates: [{ tdd_root: selectedDelivery.spec.id, target_file: selectedDelivery.spec.target }],
      deliveries: [{ tdd_root: selectedDelivery.spec.id, target_file: selectedDelivery.spec.target }],
    });
    // combinedView validates every TDD declaration once; filtering prevents a second read to assemble this TDD's bundle.
    expect(boundary.readCounts.get(damaged.delivery.source_file) ?? 0).toBe(1);
    expect(treeSnapshot(root)).toEqual(beforeSelected);

    const beforeFullError = treeSnapshot(root);
    const fullError = inspectGenerationReceipts(root, VERSION);
    expect(fullError.verification).toEqual({ enforcement: "block", passed: false, findings: [
      expect.objectContaining({
        code: "GENERATION_SPEC_CHANGED", tdd_root: damaged.spec.id, target_file: damaged.spec.target,
      }),
    ] });
    expect(fullError.candidates.find((candidate) => candidate.tdd_root === damaged.spec.id)).toMatchObject({
      target_file: damaged.spec.target,
      spec_error_code: "CODEGEN_CHUNK_MISSING",
      spec_error: expect.any(String),
    });
    expect(verifyGenerationReceipts(root, VERSION)).toEqual(fullError.verification);
    expect(treeSnapshot(root)).toEqual(beforeFullError);
    expect(boundary.createdBundles).toEqual([]);
  }, 60_000);
});

describe("read-only receipt verification", () => {
  it.each(["report", "block"] as const)("keeps a clean merged receipt verifiable under %s policy through internal, public, dispatch, and bin entry points", async (policy) => {
    const { root, pointer, artifactBytes } = await mergedReceiptFixture(policy);
    const before = treeSnapshot(root);
    const expected = { enforcement: policy, passed: true, findings: [] };
    expect(verifyGenerationReceipts(root, VERSION)).toEqual(expected);
    expect(treeSnapshot(root)).toEqual(before);

    const core = await inProject(root, async () => createCoreApi());
    expect(await core.generation.verifyReceipts({ version: VERSION })).toEqual({ ok: true, data: expected });
    expect(await core.generation.status({ version: VERSION, tddRootId: TDD })).toEqual({ ok: true, data: {
      version: VERSION, enforcement: policy, items: [{
        tdd_root: TDD, target_file: TARGET, delivery_present: true, receipt_present: true,
        artifact_state: "loaded", artifact_sha256: sha256(artifactBytes),
        receipt_artifact_sha256: sha256(artifactBytes), findings: [],
      }],
    } });
    expect(await inProject(root, () => dispatch(["codegen", "verify", "--version", VERSION])))
      .toEqual({ ok: true, data: expected });

    const { spawnSync } = await import("node:child_process");
    const bin = spawnSync(process.execPath, [path.join(originalCwd, "dist/src/bin.js"), "codegen", "verify", "--version", VERSION], {
      cwd: root.cwd, encoding: "utf8", windowsHide: true,
    });
    expect(bin.status, bin.stderr).toBe(0);
    const lines = bin.stdout.trim().split(/\r?\n/);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({ ok: true, data: expected });
    expect(treeSnapshot(root)).toEqual(before);
    rejectWithoutWrites(root, () => registerGenerationReceipt(root, { generation_token: pointer.generation_token }), "GENERATION_TOKEN_STALE");
  }, 30_000);

  it.each([
    ["changed", "loaded", "GENERATION_ARTIFACT_CHANGED"],
    ["missing", "absent", "GENERATION_ARTIFACT_MISSING"],
    ["unreadable", "unreadable", "GENERATION_ARTIFACT_UNREADABLE"],
  ] as const)("reports a merged artifact becoming %s without mutating history", async (state, artifactState, code) => {
    const { root } = await mergedReceiptFixture();
    const target = path.join(root.cwd, TARGET);
    if (state === "changed") artifact(root, "// changed after merge\n");
    else {
      fs.unlinkSync(target);
      if (state === "unreadable") fs.mkdirSync(target);
    }
    const before = treeSnapshot(root);
    expect(verifyGenerationReceipts(root, VERSION)).toEqual({ enforcement: "report", passed: true, findings: [
      expect.objectContaining({ code, tdd_root: TDD, target_file: TARGET }),
    ] });
    const core = await inProject(root, async () => createCoreApi());
    expect(await core.generation.status({ version: VERSION, tddRootId: TDD })).toMatchObject({ ok: true, data: { items: [{
      tdd_root: TDD, target_file: TARGET, delivery_present: true, receipt_present: true,
      artifact_state: artifactState, artifact_sha256: state === "changed" ? expect.any(String) : null,
      findings: [{ code }],
    }] } });
    expect(treeSnapshot(root)).toEqual(before);
  }, 30_000);

  it("keeps a merged version bound to its historical target after a later real version changes the baseline target", async () => {
    const { root, artifactBytes } = await mergedReceiptFixture();
    const oldVersionSnapshot = treeSnapshot(root);
    const nextVersion = "v0.11";
    new VersionManager(root).versionCreate(nextVersion);
    await writeTree(root, { action: "modify", target: "src/replacement-target.ts" });
    artifact(root, "export const replacement = true;\n", "src/replacement-target.ts");
    expect((await new VersionManager(root).versionConfirm(nextVersion)).passed).toBe(true);
    expect((await versionMerge(root, nextVersion)).version).toBe(nextVersion);
    const afterLaterMerge = treeSnapshot(root);

    expect(verifyGenerationReceipts(root, VERSION)).toEqual({ enforcement: "report", passed: true, findings: [] });
    const core = await inProject(root, async () => createCoreApi());
    expect(await core.generation.status({ version: VERSION, tddRootId: TDD })).toMatchObject({ ok: true, data: { items: [{
      target_file: TARGET, artifact_state: "loaded", artifact_sha256: sha256(artifactBytes), findings: [],
    }] } });
    expect(treeSnapshot(root)).toEqual(afterLaterMerge);
    expect(oldVersionSnapshot[`project-docs/versions/${VERSION}/tdd/${TDD}.md`])
      .toEqual(afterLaterMerge[`project-docs/versions/${VERSION}/tdd/${TDD}.md`]);
  }, 30_000);

  it("retains a missing-receipt finding after a report-policy version is really merged", async () => {
    const { root } = await mergedReceiptFixture("report", false);
    const before = treeSnapshot(root);
    expect(verifyGenerationReceipts(root, VERSION)).toEqual({ enforcement: "report", passed: true, findings: [
      expect.objectContaining({ code: "GENERATION_RECEIPT_MISSING", tdd_root: TDD, target_file: TARGET }),
    ] });
    const core = await inProject(root, async () => createCoreApi());
    expect(await core.generation.status({ version: VERSION, tddRootId: TDD })).toMatchObject({ ok: true, data: { items: [{
      delivery_present: true, receipt_present: false,
      findings: [{ code: "GENERATION_RECEIPT_MISSING" }],
    }] } });
    expect(treeSnapshot(root)).toEqual(before);
  }, 30_000);

  it.each(["missing source", "damaged source", "damaged metadata identity"] as const)("fails closed for merged history with %s and preserves every byte", async (failure) => {
    const { root, pointer } = await mergedReceiptFixture();
    if (failure === "missing source") fs.unlinkSync(pointer.source_file);
    if (failure === "damaged source") fs.writeFileSync(pointer.source_file, "<!-- @id:[TDD]-broken -->\n## broken\n");
    if (failure === "damaged metadata identity") {
      const meta = metadata(root);
      saveModel(path.join(root.meta, "versions", `${VERSION}.yaml`), { ...meta, created_at: "2000-01-01T00:00:00.000Z" });
    }
    const before = treeSnapshot(root);
    const expectedCode = failure === "damaged metadata identity" ? "GENERATION_TOKEN_STALE" : "GENERATION_SPEC_CHANGED";
    expect(verifyGenerationReceipts(root, VERSION).findings).toEqual([
      expect.objectContaining({ code: expectedCode, tdd_root: TDD, target_file: TARGET }),
    ]);
    expect(treeSnapshot(root)).toEqual(before);
  }, 30_000);

  it.each(["report", "block"] as const)("includes a declared TDD never prepared under %s policy", async (policy) => {
    const { root } = await fixture();
    artifact(root);
    if (policy === "block") writeLocalConfig(root.meta, { generation_receipts: { enforcement: policy } });
    const before = treeSnapshot(root);
    const result = verifyGenerationReceipts(root, VERSION);
    expect(result).toEqual({ enforcement: policy, passed: policy === "report", findings: [
      { code: "GENERATION_RECEIPT_MISSING", tdd_root: TDD, target_file: TARGET, message: expect.any(String) },
    ] });
    expect(verifyGenerationReceipts(root, VERSION)).toEqual(result);
    expect(treeSnapshot(root)).toEqual(before);
    expect(metadata(root).generation).toBeNull();
  });

  it("does not assign unrelated artifacts to a pure documentation version", async () => {
    const root = makeRoot();
    new VersionManager(root).versionCreate(VERSION);
    const manager = new NewModelManager(root);
    await writeDocument(manager, "prd", PRD, prdText);
    manager.confirmLayer("prd");
    await writeDocument(manager, "fsd", FSD, fsdText, { parent: PRD });
    manager.confirmLayer("fsd");
    artifact(root, "// unrelated repository artifact\n");
    writeLocalConfig(root.meta, { generation_receipts: { enforcement: "block" } });
    const before = treeSnapshot(root);
    expect(verifyGenerationReceipts(root, VERSION)).toEqual({ enforcement: "block", passed: true, findings: [] });
    expect(treeSnapshot(root)).toEqual(before);
  });

  it("returns findings in stable order and never creates a state panel", async () => {
    const { root } = await fixture({ rich: true });
    const before = treeSnapshot(root);
    const result = verifyGenerationReceipts(root, VERSION);
    expect(result.findings.map((finding) => finding.tdd_root)).toEqual(["[TDD]-implementation", TDD]);
    expect(verifyGenerationReceipts(root, VERSION)).toEqual(result);
    expect(treeSnapshot(root)).toEqual(before);
    expect(Object.keys(before).some((name) => name.endsWith("/state.md"))).toBe(false);
  });

  it.each([
    ["invalid policy", "CONFIG_UNREADABLE"],
    ["invalid config YAML", "CONFIG_UNREADABLE"],
    ["invalid generation storage", "SCHEMA_VALIDATION_ERROR"],
    ["invalid version YAML", "YAML_PARSE_ERROR"],
    ["invalid index", "INDEX_UNREADABLE"],
  ])("fails closed on %s without writing", async (failure, code) => {
    const { root } = await fixture();
    if (failure === "invalid policy") writeLocalConfig(root.meta, { generation_receipts: { enforcement: "ignore" } });
    if (failure === "invalid config YAML") fs.writeFileSync(path.join(root.meta, "config.yaml"), "[broken");
    if (failure === "invalid generation storage") saveModel(path.join(root.meta, "versions", `${VERSION}.yaml`), { ...metadata(root), generation: { epoch: 7, deliveries: [] } });
    if (failure === "invalid version YAML") fs.writeFileSync(path.join(root.meta, "versions", `${VERSION}.yaml`), "[broken");
    if (failure === "invalid index") fs.writeFileSync(path.join(root.meta, `chunks-index-${VERSION}.yaml`), "chunks: invalid\n");
    rejectWithoutWrites(root, () => verifyGenerationReceipts(root, VERSION), code!);
  });

  it("shares report/block semantics with version confirm and still runs independent acceptance", async () => {
    const { root } = await fixture();
    const versions = new VersionManager(root);
    expect((await versions.versionConfirm(VERSION)).generation_receipts).toMatchObject({ enforcement: "report", passed: true, findings: [expect.objectContaining({ code: "GENERATION_RECEIPT_MISSING" })] });
    writeLocalConfig(root.meta, { generation_receipts: { enforcement: "block" } });
    const before = treeSnapshot(root);
    await expect(versions.versionConfirm(VERSION)).rejects.toMatchObject({ code: "GENERATION_RECEIPTS_FAILED" });
    expect(treeSnapshot(root)).toEqual(before);
    const pointer = deliver(root);
    artifact(root);
    registerGenerationReceipt(root, { generation_token: pointer.generation_token });
    writeLocalConfig(root.meta, { acceptance_command: `"${process.execPath}" -e "process.exit(7)"` });
    const beforeAcceptance = treeSnapshot(root);
    await expect(versions.versionConfirm(VERSION)).rejects.toMatchObject({ code: "ACCEPTANCE_FAILED" });
    expect(treeSnapshot(root)).toEqual(beforeAcceptance);
  });
});

describe("facts for host orchestration", () => {
  it("lets the host submit its original CLI intent with the returned discussion token", async () => {
    const root = makeRoot();
    new VersionManager(root).versionCreate(VERSION);
    const before = treeSnapshot(root);
    const intent = ["prd", "create", PRD, "--action", "add", "--file", "中文 file.md"];
    const result = await inProject(root, () => dispatch(intent));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.data).toMatchObject({ mode: "discussion-context", layer: "prd", version: VERSION,
      id: PRD, parent: null, background: expect.any(String), context_token: expect.stringMatching(/^ctx-v1\./) });
    expectNoOrchestration(result);
    expect(treeSnapshot(root)).toEqual(before);
    // The caller keeps the requested intent and supplies its own body; no call string is returned.
    const argv = [...intent, "--context-token", String(result.data.context_token), "--content", prdText];
    const written = await inProject(root, () => dispatch(argv));
    expect(written).toMatchObject({ ok: true, data: { mode: "written", layer: "prd", id: PRD } });
    expectNoOrchestration(written);
    expect(fs.readFileSync(path.join(root.root, "versions", VERSION, "prd", "中文 file.md"), "utf8")).toContain("完整交付与可核验生成。");
  }, 30_000);

  it("preserves Unicode and quoted intent in host data and still enforces context token binding", async () => {
    const { root } = await fixture({ confirmed: false });
    const core = await inProject(root, async () => createCoreApi());
    const file = '中文 "file" \\ slash\u2028line.md';
    type LegacyIntent = Extract<DocumentInput, { evolution?: never }>;
    const intent: LegacyIntent = { id: TDD, parent: `${FSD}:generate`, action: "modify", file, overrides: "[TDD]-previous" };
    const before = treeSnapshot(root);
    const result = await core.tdd.create(intent);
    expect(result.ok).toBe(true);
    if (!result.ok || result.data.mode !== "discussion-context") throw new Error("Expected discussion");
    expect(result.data).toMatchObject({ layer: "tdd", version: VERSION, id: TDD, parent: intent.parent });
    expectNoOrchestration(result);
    expect(await core.tdd.create(JSON.parse(JSON.stringify(intent)) as DocumentInput)).toEqual(result);
    expect(treeSnapshot(root)).toEqual(before);
    const token = result.data.context_token;
    const changes: Partial<LegacyIntent>[] = [
      { id: "[TDD]-another" }, { parent: `${FSD}:TEST` }, { action: "add" },
      { file: "another.md" }, { overrides: "[TDD]-different" },
    ];
    for (const change of changes) {
      const rejected = await core.tdd.create({ ...intent, ...change, content: tddText(), contextToken: token });
      expect(rejected).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE" });
      expectNoOrchestration(rejected);
      expect(treeSnapshot(root)).toEqual(before);
    }
    for (const contextToken of [undefined, "fabricated-token"]) {
      const rejected = await core.tdd.create({ ...intent, content: tddText(), ...(contextToken === undefined ? {} : { contextToken }) });
      expect(rejected).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_INVALID" });
      expectNoOrchestration(rejected);
      expect(treeSnapshot(root)).toEqual(before);
    }
  }, 30_000);

  it("lets the host pass complete memory content and later register through the public receipt method", async () => {
    const { root } = await fixture();
    const core = await inProject(root, async () => createCoreApi());
    const prepared = await core.delivery.prepare({ tddRootId: TDD });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error(prepared.error);
    expectNoOrchestration(prepared);
    expect(prepared.data).not.toHaveProperty("bundle_path");
    const task = { target: prepared.data.target_file, prompt: prepared.data.content };
    expect(task.prompt).toContain(tddText());
    expect(Buffer.byteLength(task.prompt)).toBe(prepared.data.bytes);
    expect(sha256(task.prompt)).toBe(prepared.data.sha256);
    const generated = artifact(root, "export const hostGenerated = '雪';\n", task.target);
    const registered = await core.generation.registerReceipt({ generationToken: prepared.data.generation_token });
    expect(registered).toMatchObject({ ok: true, data: { target_file: TARGET,
      bundle_sha256: prepared.data.sha256, artifact_sha256: sha256(generated) } });
    expectNoOrchestration(registered);
    const before = treeSnapshot(root);
    const verified = await core.generation.verifyReceipts({ version: VERSION });
    expect(verified).toEqual({ ok: true, data: { enforcement: "report", passed: true, findings: [] } });
    expectNoOrchestration(verified);
    expect(treeSnapshot(root)).toEqual(before);
  }, 30_000);

  it("returns confirmation facts and errors without suggested calls or invented host progress", async () => {
    const { root, manager } = await fixture();
    manager.revertLayer("tdd");
    const core = await inProject(root, async () => createCoreApi());
    const confirmed = await core.tdd.confirm();
    expect(confirmed).toMatchObject({ ok: true, data: { version: VERSION, phase: "tdd-confirm", confirmed: [TDD] } });
    expectNoOrchestration(confirmed);
    const before = treeSnapshot(root);
    const unknown = await inProject(root, () => dispatch(["unknown-operation"]));
    expect(unknown).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expectNoOrchestration(unknown);
    const session = await core.session.get();
    expect(session).toMatchObject({ ok: true, data: { active_version: VERSION, phase: "tdd-confirm" } });
    expectNoOrchestration(session);
    if (!session.ok) throw new Error(session.error);
    expect(session.data.text).not.toMatch(/core 不调用 LLM|回执不证明语义正确|下一步|await dispatch|subagent|正在运行|等待用户/);
    expect(treeSnapshot(root)).toEqual(before);
    writeLocalConfig(root.meta, { generation_receipts: { enforcement: "block" } });
    const beforeFailure = treeSnapshot(root);
    const refused = await core.version.confirm({ version: VERSION });
    expect(refused).toMatchObject({ ok: false, code: "GENERATION_RECEIPTS_FAILED" });
    expectNoOrchestration(refused);
    expect(treeSnapshot(root)).toEqual(beforeFailure);
  }, 30_000);
});

type GuardCase = { name: string; request: GuardInput; decision: "allow" | "block" };
const posixRoot = "/work/项目 space";
const windowsRoot = "C:\\Work\\项目 space";
function guardCase(name: string, toolName: string, input: unknown, decision: "allow" | "block", windows = false, cwd?: string): GuardCase {
  const projectRoot = windows ? windowsRoot : posixRoot;
  return { name, request: { projectRoot, cwd: cwd ?? (windows ? `${projectRoot}\\src` : `${projectRoot}/src`), toolName, input }, decision };
}
const guardCases: GuardCase[] = [
  ...["write", "edit"].flatMap((tool) => [
    ...["path", "file_path", "target_file"].flatMap((field) => [
      guardCase(`${tool}/${field} POSIX relative`, tool, { [field]: "../project-docs/docs/a.md" }, "block"),
      guardCase(`${tool}/${field} Windows separators/case`, tool, { [field]: "../PROJECT-DOCS\\Docs\\a.md" }, "block", true),
    ]),
    ...["docs", "versions", ".meta"].flatMap((directory) => [
      guardCase(`${tool} POSIX protected directory ${directory}`, tool, { path: `${posixRoot}/project-docs/${directory}` }, "block"),
      guardCase(`${tool} Windows protected directory ${directory}`, tool, { path: `c:/WORK/项目 space/project-docs/${directory}` }, "block", true),
    ]),
    guardCase(`${tool} resolves POSIX dot segments`, tool, { path: "./../project-docs/docs/sub/../a.md" }, "block"),
    guardCase(`${tool} resolves Windows dot segments`, tool, { path: "..\\project-docs\\docs\\sub\\..\\a.md" }, "block", true),
    guardCase(`${tool} cwd inside protected directory`, tool, { path: "./a.md" }, "block", false, `${posixRoot}/project-docs/.meta`),
    guardCase(`${tool} checks every recognized path field`, tool, { path: "safe.ts", file_path: "../project-docs/docs/a.md" }, "block"),
    guardCase(`${tool} similar directory`, tool, { path: "../project-docs/docs-old/a.md" }, "allow"),
    guardCase(`${tool} similar root`, tool, { path: "../project-docs-old/docs/a.md" }, "allow"),
    guardCase(`${tool} sibling project`, tool, { path: "/work/another/project-docs/docs/a.md" }, "allow"),
    guardCase(`${tool} POSIX case differs`, tool, { path: "../project-docs/DOCS/a.md" }, "allow"),
    guardCase(`${tool} escapes protected directory`, tool, { path: "../project-docs/docs/../../scratch.md" }, "allow"),
    guardCase(`${tool} Windows nearby directory`, tool, { path: "..\\project-docs\\versions-old\\a.md" }, "allow", true),
    guardCase(`${tool} another Windows drive`, tool, { path: "D:\\Work\\项目 space\\project-docs\\docs\\a.md" }, "allow", true),
    guardCase(`${tool} unknown drive-relative path`, tool, { path: "D:project-docs\\docs\\a.md" }, "allow", true),
  ]),
  guardCase("shell adjacent output redirect", "shell", { command: "echo x>../project-docs/docs/a.md" }, "block"),
  guardCase("shell quoted append target", "shell", { cmd: "echo x >> '../project-docs/.meta/a b.yaml'" }, "block"),
  guardCase("shell absolute target with spaces", "shell", { command: `echo x > "${posixRoot}/project-docs/versions/v1/a.md"` }, "block"),
  guardCase("shell Windows quoted path", "shell", { command: 'echo x>"..\\PROJECT-DOCS\\DOCS\\a b.md"' }, "block", true),
  guardCase("shell Windows single quotes and dot segments", "shell", { cmd: "echo x >> '..\\project-docs\\versions\\v1\\..\\a.md'" }, "block", true),
  guardCase("shell checks later redirect", "shell", { command: "echo x > safe.txt; echo y > ../project-docs/docs/a.md" }, "block"),
  guardCase("AIT command is not a redirect whitelist", "shell", { command: "ait state > ../project-docs/docs/state.md" }, "block"),
  guardCase("shell stderr redirect", "shell", { command: "command 2>../project-docs/.meta/errors.log" }, "block"),
  guardCase("shell read-only input redirect", "shell", { command: "cat < ../project-docs/docs/a.md" }, "allow"),
  guardCase("shell ordinary read", "shell", { command: "cat ../project-docs/docs/a.md" }, "allow"),
  guardCase("shell quoted redirect text", "shell", { command: "echo 'text > ../project-docs/docs/a.md'" }, "allow"),
  guardCase("shell escaped redirect operator", "shell", { command: "echo x \\> ../project-docs/docs/a.md" }, "allow"),
  guardCase("shell escaped space in static target", "shell", { command: "echo x > ../project-docs/docs/a\\ b.md" }, "block"),
  guardCase("shell variable target", "shell", { command: 'echo x > "$ROOT/project-docs/docs/a.md"' }, "allow"),
  guardCase("shell command substitution target", "shell", { command: 'echo x > "$(pwd)/../project-docs/docs/a.md"' }, "allow"),
  guardCase("shell glob target is unknown", "shell", { command: "echo x > ../project-docs/docs/*.md" }, "allow"),
  guardCase("shell Windows environment variable", "shell", { command: 'echo x>"%ROOT%\\project-docs\\docs\\a.md"' }, "allow", true),
  guardCase("shell Windows delayed expansion", "shell", { command: 'echo x>"!ROOT!\\project-docs\\docs\\a.md"' }, "allow", true),
  guardCase("shell descriptor duplication", "shell", { command: "command 2>&1" }, "allow"),
  guardCase("shell comments are not redirections", "shell", { command: "echo ok # > ../project-docs/docs/a.md" }, "allow"),
  guardCase("heredoc body is opaque", "shell", { command: "cat <<EOF\n> ../project-docs/docs/a.md\nEOF" }, "allow"),
  guardCase("shell near directory", "shell", { command: "echo x > ../project-docs/.meta-old/a.yaml" }, "allow"),
  guardCase("read tool", "read", { path: "../project-docs/docs/a.md" }, "allow"),
  guardCase("unknown tool", "custom-tool", { path: "../project-docs/docs/a.md" }, "allow"),
  ...[null, undefined, [], "../project-docs/docs/a.md", 7, {}, { path: 7 }, { path: "" }, { unknown: "../project-docs/docs/a.md" }]
    .map((input, index) => guardCase(`incomplete input ${index}`, "write", input, "allow")),
];

describe("pure write guard", () => {
  it.each(guardCases)("$name", ({ request, decision }) => {
    const before = JSON.stringify(request);
    const first = evaluateWriteGuard(request);
    expect(first.decision).toBe(decision);
    if (decision === "block") expect(first.reason).toMatch(/AIT/);
    else expect(first.reason).toBeNull();
    expect(evaluateWriteGuard(request)).toEqual(first);
    expect(JSON.stringify(request)).toBe(before);
  });

  it("has no filesystem or process dependency and does not need paths to exist", () => {
    const source = fs.readFileSync(fileURLToPath(new URL("../src/orchestration/guard-decisions.ts", import.meta.url)), "utf8");
    expect(source).not.toMatch(/(?:from\s*|import\s*\(|require\s*\()\s*["'](?:node:)?(?:fs(?:\/promises)?|child_process)["']/);
    const root = makeRoot();
    const before = treeSnapshot(root);
    expect(evaluateWriteGuard({ projectRoot: root.cwd, cwd: root.cwd, toolName: "write", input: { path: "project-docs/docs/not-created.md" } }).decision).toBe("block");
    expect(treeSnapshot(root)).toEqual(before);
  });
});

const emptyLayers = () => ({
  prd: { working: 0, staged: 0, committed: 0 },
  fsd: { working: 0, staged: 0, committed: 0 },
  tdd: { working: 0, staged: 0, committed: 0 },
});

function readSessionWithoutWrites(root: ProjectRoot) {
  const before = treeSnapshot(root);
  const first = getSessionContext(root);
  expect(getSessionContext(root)).toEqual(first);
  expect(first.project_root).toBe(root.cwd);
  expectNoOrchestration(first);
  expect(first.text).toBe([
    `项目：${first.project_root}`,
    `活动版本：${first.active_version ?? "无"}`,
    `阶段：${first.phase ?? "无"}`,
    ...(["prd", "fsd", "tdd"] as const).map((layer) => {
      const counts = first.layers[layer];
      return `${layer.toUpperCase()}：working=${counts.working}, staged=${counts.staged}, committed=${counts.committed}`;
    }),
    `基线：${first.baseline_empty ? "空" : "非空"}`,
  ].join("\n"));
  expect(first.text).not.toMatch(/core 不调用 LLM|回执不证明语义正确|下一步|await dispatch|subagent|正在运行|等待用户/);
  expect(treeSnapshot(root)).toEqual(before);
  expect(Object.keys(before).some((name) => name.endsWith("/state.md"))).toBe(false);
  return first;
}

describe("session context", () => {
  it("distinguishes empty baseline and no active version without changing state command behavior", async () => {
    const root = makeRoot();
    expect(readSessionWithoutWrites(root)).toMatchObject({ active_version: null, phase: null, baseline_empty: true, layers: emptyLayers() });
    const before = treeSnapshot(root);
    expect(await inProject(root, () => dispatch(["state"]))).toMatchObject({ ok: false, code: "NO_VERSION" });
    expect(treeSnapshot(root)).toEqual(before);
  }, 30_000);

  it("counts real records at every current PRD/FSD/TDD phase deterministically", async () => {
    const root = makeRoot();
    new VersionManager(root).versionCreate(VERSION);
    const manager = new NewModelManager(root);
    const layers = emptyLayers();
    const check = (phase: string): void => {
      expect(readSessionWithoutWrites(root)).toMatchObject({ active_version: VERSION, phase, baseline_empty: true, layers });
    };
    check("empty");
    await writeDocument(manager, "prd", PRD, prdText);
    layers.prd.working = 3;
    check("prd-creating");
    manager.confirmLayer("prd");
    layers.prd = { working: 0, staged: 0, committed: 3 };
    check("prd-confirm");
    await writeDocument(manager, "fsd", FSD, fsdText, { parent: PRD });
    layers.fsd.working = 4;
    check("fsd-creating");
    manager.confirmLayer("fsd");
    layers.fsd = { working: 0, staged: 0, committed: 4 };
    check("fsd-confirm");
    await writeDocument(manager, "tdd", TDD, tddText(), { parent: `${FSD}:generate` });
    layers.tdd.working = 1;
    check("tdd-creating");
    manager.confirmLayer("tdd");
    layers.tdd = { working: 0, staged: 0, committed: 1 };
    check("tdd-confirm");
  });

  it("counts staged, working and committed records from the persisted index", async () => {
    const { root } = await fixture();
    // This isolated historical-state case changes existing records through the index domain API.
    const indexes = new IndexManager(root);
    const index = indexes.loadVersionIndex(VERSION);
    const states = ["working", "staged", "committed"] as const;
    for (const layer of ["PRD", "FSD", "TDD"]) {
      index.chunks.filter((entry) => entry.id.startsWith(`[${layer}]-`)).forEach((entry, position) => {
        entry.state = states[position % states.length]!;
      });
    }
    indexes.saveVersionIndex(index);
    expect(readSessionWithoutWrites(root).layers).toEqual({
      prd: { working: 1, staged: 1, committed: 1 },
      fsd: { working: 2, staged: 1, committed: 1 },
      tdd: { working: 1, staged: 0, committed: 0 },
    });
  });

  it("returns zero current counts with a nonempty baseline after a real merge", async () => {
    const { root } = await fixture();
    await mergeFixture(root);
    expect(readSessionWithoutWrites(root)).toMatchObject({ active_version: null, phase: null, baseline_empty: false, layers: emptyLayers() });
  });

  it.each([
    ["metadata YAML", "YAML_PARSE_ERROR"],
    ["metadata schema", "SCHEMA_VALIDATION_ERROR"],
    ["missing active index", "VERSION_NOT_FOUND"],
    ["damaged active index", "INDEX_UNREADABLE"],
    ["damaged baseline index", "INDEX_UNREADABLE"],
  ])("reports %s corruption instead of an empty project", async (failure, code) => {
    const { root } = await fixture();
    const metaFile = path.join(root.meta, "versions", `${VERSION}.yaml`);
    if (failure === "metadata YAML") fs.writeFileSync(metaFile, "[broken");
    if (failure === "metadata schema") saveModel(metaFile, { ...metadata(root), phase: "invented-phase" });
    if (failure === "missing active index") fs.unlinkSync(path.join(root.meta, `chunks-index-${VERSION}.yaml`));
    if (failure === "damaged active index") fs.writeFileSync(path.join(root.meta, `chunks-index-${VERSION}.yaml`), "[broken");
    if (failure === "damaged baseline index") fs.writeFileSync(path.join(root.meta, "chunks-index.yaml"), "chunks: invalid\n");
    rejectWithoutWrites(root, () => getSessionContext(root), code!);
  });

  it("fails explicitly on multiple active versions without arbitrarily selecting one", async () => {
    const { root } = await fixture();
    // Production creation rejects this state; only this corruption fixture writes a second metadata record.
    saveModel(path.join(root.meta, "versions", "v0.11.yaml"), { ...metadata(root), version: "v0.11" });
    rejectWithoutWrites(root, () => getSessionContext(root), "ACTIVE_VERSION_CONFLICT");
  });
});

