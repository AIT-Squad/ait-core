// [TDD]-generation_receipts:TEST — immutable receipts, current validity and ordinary reuse.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { createHash, randomUUID } from "node:crypto";

import { execFileSync } from "node:child_process";

import fs from "node:fs";

import os from "node:os";

import path from "node:path";

import { fileURLToPath } from "node:url";

import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";

import * as ChunkParsing from "../src/doc-model/chunk-parser.js";

import * as SourceSelection from "../src/context/sources.js";

import { encodeIndexedGraph, hashSnapshot, materializeSpecStorage, type Specs } from "../src/doc-model/schemas.js";

import { writeLocalConfig } from "../src/foundation/config.js";

import * as ConfigurationReads from "../src/foundation/config.js";

import type { ProjectRoot } from "../src/foundation/root.js";

import type * as Foundation from "../src/foundation/types.js";

import type * as Protocol from "../src/protocol/types.js";

import { IndexManager } from "../src/indexing/index-manager.js";

import { applyLayerDecision, confirmLayer, NewModelManager, reopenLayer, reviewLayer,
  type CreateOpts, type DocLayer } from "../src/new-model/model-manager.js";

import { buildGenerationContext } from "../src/new-model/codegen.js";

import * as CodegenContext from "../src/new-model/codegen.js";

import { emptySpecState, SpecGraphStore } from "../src/specgraph/graph-model.js";

import { readMutationSnapshot } from "../src/specgraph/snapshot.js";

import * as SnapshotReads from "../src/specgraph/snapshot.js";

import { confirmVersion, openVersion, readMigrationPreflight, readVersionHeader, VersionManager } from "../src/versioning/version-manager.js";

import { initializeProject } from "../src/init/init-manager.js";

import { writeRepositories } from "../src/init/repository-config.js";

import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";

import { mergeVersion, versionMerge } from "../src/versioning/merge-engine.js";

import { planDelivery, prepareDelivery, type PreparedDelivery } from "../src/orchestration/context-delivery.js";

import * as ArtifactReads from "../src/orchestration/generation-artifact.js";

import {
  generationRecordOwner, inspectArtifact, observeGenerationReceipt, planArtifactReuses, planDeliveryRegistration, planGenerationResult, planObservedGenerationResult,
  proposeGenerationInvalidation, readGenerationRecords, readObservedGenerationRecords, readVersionArtifacts,
  recordGenerationResult, registerGenerationReceipt, resolveGenerationToken, revalidateDeliveryRegistration, verifyGeneration,
  type PreparedGenerationResult,
} from "../src/orchestration/generation-receipts.js";

import * as Evidence from "../src/evidence/registry.js";

import * as Acceptance from "../src/evidence/acceptance.js";

import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";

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

function treeSnapshot(root: ProjectRoot, includeGit = true): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!includeGit && entry.name === ".git") continue;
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

function artifact(root: ProjectRoot, content = "export const generated = '雪 🧪';\r\n", target = TARGET): Buffer {
  const absolute = path.join(root.cwd, target);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
  return fs.readFileSync(absolute);
}

const E3_VERSION = "v1.0";

const E3_WORKING = { kind: "version", id: E3_VERSION } as const;

const E3_BASELINE = { kind: "baseline" } as const;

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
    docs: workspace.project.docsRoot, meta: workspace.project.metaRoot }, false);
}

function writeEmptyHistoricalGraph(project: Protocol.ProjectContext): void {
  const graph = e3Data(encodeIndexedGraph({
    nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
  }), "encode the canonical historical generation graph");
  fs.writeFileSync(path.join(project.metaRoot, "specgraph.yaml"), graph);
}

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

async function e3BuildContext(snapshot: Specs.Snapshot, spec: E3TddSpec,
  artifactAction: "write" | "delete" = "write", before?: Specs.Snapshot) {
  const inspected = e3Data(await inspectArtifact({ project: snapshot.project, target: spec.target }), "actual target");
  const artifact = inspected.state === "loaded"
    ? { state: "loaded" as const, target: inspected.target, content: inspected.content, sha256: inspected.sha256 }
    : inspected;
  return e3Data(buildGenerationContext({ snapshot, tdd: spec.file, artifact, artifactAction,
    ...(before === undefined ? {} : { before }) }), "complete generation context");
}

async function e3PlanDelivery(snapshot: Specs.Snapshot, spec: E3TddSpec,
  output: "memory" | "file" = "memory", artifactAction: "write" | "delete" = "write",
  before?: Specs.Snapshot): Promise<E3InlinePreparedDelivery> {
  const context = await e3BuildContext(snapshot, spec, artifactAction, before);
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

function emptyGenerationChanges(): Specs.ChangeSet {
  return { decisions: [], graph: { nodes: { set: [], remove: [] }, add: [], remove: [],
    artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } } };
}

async function initializeManagedGeneration(graph: "historical" | "direct"): Promise<E3Workspace> {
  const cwd = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-managed-generation-"));
  trackDirectory(cwd);
  const docs = path.join(cwd, "project-docs");
  const project = { cwd, docsRoot: path.join(docs, "docs"), metaRoot: path.join(docs, ".meta") };
  e3Data(await initializeProject({ cwd, entrypoint: { nodePath: process.execPath,
    binPath: fileURLToPath(new URL("../dist/src/bin.js", import.meta.url)) } }), "initialize the managed source fixture");
  if (graph === "historical") writeEmptyHistoricalGraph(project);
  fs.writeFileSync(path.join(cwd, ".gitignore"), "/project-docs/\n");
  fs.appendFileSync(path.join(docs, ".gitignore"), "\n.meta/acceptance/**/plan.local.json\n.meta/acceptance/**/executions/\n");
  for (const repository of [cwd, docs]) {
    if (!fs.existsSync(path.join(repository, ".git"))) {
      execFileSync("git", ["init", "-b", "main"], { cwd: repository, stdio: "ignore" });
    }
    execFileSync("git", ["add", "--all"], { cwd: repository, stdio: "ignore" });
    if (execFileSync("git", ["status", "--porcelain"], { cwd: repository, encoding: "utf8" }).trim()) {
      execFileSync("git", ["commit", "-m", "Initialize generation receipt fixture"], { cwd: repository, stdio: "ignore" });
    }
  }
  e3Data(await openVersion({ project, version: E3_VERSION }), "open the unique managed generation version");
  return { root: cwd, project };
}

const generationRequest = "保留生成制品的真实字节，并分别确认实际实现、单测和模块验收。";

type GenerationReviewScope = Parameters<typeof reviewLayer>[0]["scope"];

async function applyGenerationDesign(project: Protocol.ProjectContext, layer: Protocol.Layer,
  scope: GenerationReviewScope, changes: Specs.ChangeSet): Promise<void> {
  const review = e3Data(await reviewLayer({ project, layer, request: generationRequest, scope }), "review " + scope.file);
  e3Data(await applyLayerDecision({ project, layer, request: generationRequest, changes,
    contextToken: review.contextToken }), "accept " + scope.file);
}

function addGenerationFile(chunks: Specs.Chunk[], chunkFile: Protocol.SpecFile): Specs.ChangeSet {
  const changes = emptyGenerationChanges();
  const fileChunks = chunks.filter(({ file }) => file === chunkFile);
  changes.graph.nodes.set = fileChunks.map(({ id, file, layer, containingChunk, role }) => ({ id, file, layer, containingChunk, role }));
  changes.decisions = fileChunks.map(({ id, content }, index) => ({ id, content, action: "add",
    placement: { file: chunkFile, after: fileChunks[index - 1]?.id ?? null }, reason: generationRequest }));
  return changes;
}

async function confirmGenerationLayer(project: Protocol.ProjectContext, layer: Protocol.Layer): Promise<void> {
  let review: InterfaceReviewSubmission | undefined;
  if (layer === "fsd") {
    const active = e3Data(await readVersionHeader({ project }), "read version for interface review");
    const { semantic: snapshot } = e3Data(await readMutationSnapshot({ project,
      version: { kind: "version", id: active.version } }), "read confirmed design candidate");
    const existing = e3Data(await readInterfaceReviewRecords({ project, version: active.version }), "read stored interface reviews");
    const context = e3Data(buildInterfaceReviewContext({ snapshot, existing: existing.records }), "read interface review sources");
    if (context.targets.length > 0) {
      review = { protocol: "interface-review/1", mutationId: "receipts-" + randomUUID(),
        requestFingerprint: context.request_fingerprint, reviewer: { kind: "model", identity: "receipts-test-fixture" },
        items: context.targets.map((target) => {
          const declaration = /export (?:function|interface)\s+(\w+)/;
          const source = context.sources.find(({ chunk_id, content }) => chunk_id === target.target_chunk && declaration.test(content));
          if (source === undefined) throw new Error("Missing review source for " + target.target_chunk);
          const line = source.content.split("\n").findIndex((value) => declaration.test(value));
          const api = declaration.exec(source.content)?.[1];
          if (line < 0 || api === undefined) throw new Error("Missing declared API for " + target.target_chunk);
          const anchor = { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
          return { targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
            checks: target.criteria.map(criterion => ({ criterion, verdict: "supported" as const,
              rationale: "The declaration names the exercised operation and its result.", anchors: [anchor] })),
            scenarios: target.required_scenario_kinds.map((kind, index) => ({
              id: kind + "_" + index, kind, api, inputJson: JSON.stringify(kind === "invalid_input" ? 42 : "input"),
              expectedResultJson: JSON.stringify(kind === "success" || kind === "compatibility"
                ? "ok" : { settled: "rejected", error: { code: kind === "failure_recovery" ? "READ_FAILED" : kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR" } }),
              continuation: "Observe the return value or the declared error before continuing.", basis: [anchor],
            })),
          };
        }),
      };
    }
  }
  expect(e3Data(await confirmLayer({ project, layer, ...(review === undefined ? {} : { review }) }), "confirm " + layer).phase)
    .toBe(layer + "-confirm");
}

async function e3InitializeWorking(specs: readonly E3TddSpec[], dependencies: Specs.Edge[] = []) {
  const workspace = await initializeManagedGeneration("historical");
  const { project } = workspace;
  const design = e3Semantic(project, E3_WORKING, specs);
  const prdFile = "prd/[PRD]-e3-generation.md", fsdFile = "fsd/[FSD]-e3-generation.md";
  const fsdScope = { kind: "fsd", file: fsdFile, parent: E3_PRD } as const;
  const moduleTest = E3_FSD + ":TEST";
  const quality: E3TddSpec = { id: "[TDD]-receipt_quality", file: "tdd/[TDD]-receipt_quality.md",
    target: "tests/receipt-quality.test.cjs", marker: "Receipt quality tests" };
  const criterion = "1. WHEN 读取制品 THEN 测试 SHALL 核对实际字节。";
  const fsdTest = e3Document(fsdFile, E3_WORKING, "fsd", [{ id: moduleTest, title: "TEST receipt module",
    body: criterion + "\n\n### 对外接口\n", role: "test", containingChunk: E3_FSD }]);
  const qualityTest = quality.id + ":TEST";
  const moduleCoverage = { test: moduleTest, kind: "module" as const,
    subjects: specs.map((_, index) => E3_FSD + ":artifact_" + (index + 1)), testTdds: [quality.file], childTests: [],
    unitTargets: specs.map(({ id }) => id + ":TEST"), requiredRuns: [{ id: "receipt_module", testTdd: quality.file, scenario: qualityTest }] };
  await applyGenerationDesign(project, "prd", { kind: "prd", file: prdFile }, addGenerationFile(
    design.chunks.filter(({ file }) => file === prdFile).sort((first, second) => Number(second.role === "root") - Number(first.role === "root")), prdFile));
  await confirmGenerationLayer(project, "prd");
  const fsd = addGenerationFile([...design.chunks.filter(({ file }) => file === fsdFile)
    .sort((first, second) => Number(second.role === "root") - Number(first.role === "root")), ...fsdTest.chunks], fsdFile);
  fsd.graph.add = [...design.edges.filter(({ rel }) => rel === "derives"), ...dependencies];
  if (dependencies.length > 0) {
    fsd.graph.interfaceExports.set = moduleCoverage.subjects.map((boundary, index) => ({
      boundary, symbol: "artifact" + (index + 1), definition: boundary, implementation: boundary,
    }));
    fsd.graph.dependencyUses.set = dependencies.map(({ src, dst }) => ({
      consumer: src, provider: dst, boundaryConsumer: src, boundaryProvider: dst,
      symbols: ["artifact" + (moduleCoverage.subjects.indexOf(dst) + 1)],
    }));
  }
  await applyGenerationDesign(project, "fsd", fsdScope, fsd);
  await confirmGenerationLayer(project, "fsd");
  for (const [index, spec] of [quality, ...specs].entries()) {
    const parent = index === 0 ? moduleTest : moduleCoverage.subjects[index - 1]!;
    const test = spec.id + ":TEST";
    const document = e3Document(spec.file, E3_WORKING, "tdd", [
      { id: spec.id, title: spec.marker, role: "root", containingChunk: null,
        body: ["```yaml", `target_file: ${JSON.stringify(spec.target)}`, "```", "",
          spec.body ?? spec.marker + " 完整文件设计。"].join("\r\n") },
      { id: test, title: "TEST receipt bytes", body: criterion, role: "test", containingChunk: spec.id },
    ]);
    const changes = addGenerationFile(document.chunks, spec.file);
    changes.graph.add = [{ src: parent, dst: spec.id, rel: "details" }];
    changes.graph.artifactBindings.set = [{ tdd: spec.file, owner: spec.id, target: spec.target }];
    changes.graph.testCoverage.set = [
      { test, kind: "unit", subjects: [spec.id], testTdds: [quality.file], childTests: [], unitTargets: [],
        requiredRuns: [{ id: "receipt_unit_" + index, testTdd: quality.file, scenario: null }] },
      { ...moduleCoverage, unitTargets: moduleCoverage.unitTargets.slice(0, index) },
    ];
    await applyGenerationDesign(project, "tdd", { kind: "tdd", file: spec.file, parent }, changes);
  }
  await applyGenerationDesign(project, "tdd", { kind: "tdd", file: quality.file, parent: moduleTest }, emptyGenerationChanges());
  const { semantic: unconfirmed } = e3Data(await readMutationSnapshot({ project, version: E3_WORKING }), "unconfirmed receipt design");
  expect(unconfirmed.graphSchema).toBeUndefined();
  const unconfirmedContext = await e3BuildContext(unconfirmed, specs[0]!);
  expect(await planDeliveryRegistration({ context: unconfirmedContext, snapshot: unconfirmed }))
    .toMatchObject({ ok: false, code: "TDD_NOT_CONFIRMED" });
  await confirmGenerationLayer(project, "tdd");
  expect(e3Data(await readVersionHeader({ project }), "current generation gate")).toMatchObject({
    version: E3_VERSION, phase: "tdd-confirm", merged: false,
  });
  const current = e3Data(await readMutationSnapshot({ project, version: E3_WORKING }), "confirmed receipt sources");
  return { ...workspace, current };
}

describe("unit_generation_receipts | ordinary evidence and current validity", () => {
  it("refuses generation writes without an active confirmed version and preserves baseline reads", { timeout: 90_000 }, async () => {
    const workspace = await e3InitializeBaseline([ordinarySpec]);
    const { project, baseline } = workspace;
    const context = await e3BuildContext(baseline.semantic, ordinarySpec);
    const before = e3Image(workspace);
    expect(await planDeliveryRegistration({ context, snapshot: baseline.semantic })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
    expect(e3Data(await readGenerationRecords({ project, version: E3_BASELINE, mode: "historical" }), "read empty baseline history"))
      .toMatchObject({ deliveries: [], receipts: [], reuses: [] });
    expect(e3Image(workspace)).toEqual(before);

    const managed = await initializeManagedGeneration("historical");
    const empty = e3Data(await readMutationSnapshot({ project: managed.project, version: E3_BASELINE }), "read the managed baseline");
    const { semantic: snapshot } = await e3PersistSemantic(managed, empty,
      e3Semantic(managed.project, E3_BASELINE, [ordinarySpec]));
    const baselineContext = await e3BuildContext(snapshot, ordinarySpec);
    const managedBefore = e3Image(managed);
    expect(await planDeliveryRegistration({ context: baselineContext, snapshot })).toMatchObject({ ok: false, code: "PHASE_NOT_OPEN" });
    expect(e3Data(await readGenerationRecords({ project: managed.project, version: snapshot.version, mode: "historical" }), "read the managed baseline"))
      .toMatchObject({ deliveries: [], receipts: [], reuses: [] });
    expect(e3Image(managed)).toEqual(managedBefore);
  });

  it("requires real changed bytes and preserves immutable history while current bytes and active evidence change", { timeout: 90_000 }, async () => {
    const workspace = await e3InitializeWorking([ordinarySpec]);
    const snapshot = workspace.current.semantic;
    const prepared = await e3PlanDelivery(snapshot, ordinarySpec);
    expect(await revalidateDeliveryRegistration({ prepared: prepared.registration, context: prepared.context, snapshot }))
      .toEqual({ ok: true, data: null });
    const delivery = await e3Deliver(prepared);
    const tokenBinding = e3Data(await resolveGenerationToken({
      project: workspace.project, generationToken: delivery.token,
    }), "real token binding");
    const input = { project: workspace.project, snapshot: workspace.current.semantic,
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
      project: workspace.project, version: E3_WORKING,
    }), "valid current receipt");
    expect(records.check.passed).toBe(true);
    expect(records.receipts).toEqual([receipt]);
    expect(records.reuses).toEqual([]);
    fs.writeFileSync(target, "different current bytes\r\n");
    const beforeRead = e3Image(workspace);
    const current = e3Data(await readGenerationRecords({
      project: workspace.project, version: E3_WORKING,
    }), "changed current artifact");
    expect(current.check.passed).toBe(false);
    expect(current.check.issues).toEqual(expect.arrayContaining([expect.objectContaining({ file: ordinarySpec.target })]));
    const history = e3Data(await readGenerationRecords({
      project: workspace.project, version: E3_WORKING, mode: "historical",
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
      project: workspace.project, version: E3_WORKING, mode: "historical",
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

describe("unit_generation_receipts | observed receipt planning", () => {
  it("shares current receipt facts while planning and returns the original valid receipt on repeat", { timeout: 90_000 }, async () => {
    const workspace = await e3InitializeWorking([ordinarySpec]);
    const delivery = await e3Deliver(await e3PlanDelivery(workspace.current.semantic, ordinarySpec));
    const bytes = Buffer.from("export const observed = 'real 雪 🧪';  \r\n");
    const target = e3Artifact(workspace, ordinarySpec, bytes);
    const input = { project: workspace.project, generationToken: delivery.token };
    const changedFiles = [ordinarySpec.target];
    const ledger = vi.spyOn(Evidence, "readRecords");
    const sources = vi.spyOn(SourceSelection, "resolveSources");
    const snapshot = vi.spyOn(SnapshotReads, "readMutationSnapshot");
    const artifact = vi.spyOn(ArtifactReads, "inspectRawArtifactFact");
    const context = vi.spyOn(CodegenContext, "buildGenerationContext");
    const materialize = vi.spyOn(SourceSelection, "materializeSources");
    const before = e3Image(workspace);

    const observation = e3Data(await observeGenerationReceipt(input), "observe a real delivery");
    const observedRecords = e3Data(readObservedGenerationRecords({ observation }), "read the observed delivery");
    expect(observedRecords.deliveries.map(({ id }) => id)).toEqual([delivery.record.id]);
    expect(observedRecords.receipts).toEqual([]);
    const plan = e3Data(await planObservedGenerationResult({ observation, changedFiles }), "plan the observed receipt");
    expect(plan.mode).toBe("prepared");
    if (plan.mode !== "prepared") throw new Error("Expected the first receipt plan");
    expect(plan.prepared.receipt).toMatchObject({ deliveryId: delivery.record.id, target: ordinarySpec.target,
      artifactAction: "write", artifactSha256: sha256(bytes), active: true });
    expect(e3Image(workspace)).toEqual(before);
    expect(ledger).toHaveBeenCalledTimes(1);
    expect(sources).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(artifact).toHaveBeenCalledTimes(1);
    expect(artifact).toHaveBeenCalledWith(workspace.project, ordinarySpec.target);

    const receipt = e3Data(await recordGenerationResult({ prepared: plan.prepared }), "commit the real receipt");
    expect(receipt).toEqual(plan.prepared.receipt);
    expect(ledger).toHaveBeenCalledTimes(2);
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(artifact).toHaveBeenCalledTimes(2);
    const committed = e3Image(workspace);
    const repeat = e3Data(await observeGenerationReceipt(input), "observe the committed receipt");
    expect(e3Data(readObservedGenerationRecords({ observation: repeat }), "read the committed receipt").receipts).toEqual([receipt]);
    expect(e3Data(await planObservedGenerationResult({ observation: repeat, changedFiles }), "repeat the valid receipt"))
      .toEqual({ mode: "repeated", receipt });
    expect(await planObservedGenerationResult({ observation: repeat, changedFiles, allowRepeat: false }))
      .toMatchObject({ ok: false, code: "GENERATION_INVALID" });
    expect(e3Image(workspace)).toEqual(committed);
    expect(ledger).toHaveBeenCalledTimes(3);
    expect(sources).toHaveBeenCalledTimes(3);
    expect(snapshot).toHaveBeenCalledTimes(3);
    expect(artifact).toHaveBeenCalledTimes(3);

    fs.writeFileSync(target, "export const observed = 'changed actual bytes';\r\n");
    const changed = e3Image(workspace);
    const stale = e3Data(await observeGenerationReceipt(input), "observe drift after the commit");
    expect(await planObservedGenerationResult({ observation: stale, changedFiles })).toMatchObject({
      ok: false, code: "GENERATION_INVALID", details: { effect: "none", issues: expect.arrayContaining([
        expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: ordinarySpec.target }),
      ]) },
    });
    expect(e3Image(workspace)).toEqual(changed);
    expect(context).not.toHaveBeenCalled();
    expect(materialize).not.toHaveBeenCalled();
  });

  it("rejects another target and rechecks actual bytes and policy before committing an observed plan", { timeout: 90_000 }, async () => {
    const second: E3TddSpec = { id: "[TDD]-e3-other", file: "tdd/[TDD]-e3-other.md",
      target: "src/e3-other.ts", marker: "other receipt owner" };
    const workspace = await e3InitializeWorking([ordinarySpec, second]);
    const delivery = await e3Deliver(await e3PlanDelivery(workspace.current.semantic, ordinarySpec));
    const other = await e3Deliver(await e3PlanDelivery(workspace.current.semantic, second));
    const bytes = Buffer.from("export const generated = 'selected target';\r\n");
    const target = e3Artifact(workspace, ordinarySpec, bytes);
    e3Artifact(workspace, second, Buffer.from("export const other = 'another target';\r\n"));
    const input = { project: workspace.project, generationToken: delivery.token };
    const observation = e3Data(await observeGenerationReceipt(input), "observe one token in a shared ledger");
    const records = e3Data(readObservedGenerationRecords({ observation }), "read the token's exact owner records");
    expect(records.ledger.activeIds).toEqual(expect.arrayContaining([delivery.record.id, other.record.id]));
    expect(records.deliveries.map(({ id }) => id)).toEqual([delivery.record.id]);
    const before = e3Image(workspace);
    expect(await planObservedGenerationResult({ observation, changedFiles: [second.target] })).toMatchObject({
      ok: false, code: "GENERATION_INVALID",
      details: { effect: "none", issues: [expect.objectContaining({ field: "changedFiles" })] },
    });
    const plan = e3Data(await planObservedGenerationResult({ observation, changedFiles: [ordinarySpec.target] }), "plan the exact target");
    if (plan.mode !== "prepared") throw new Error("Expected a new receipt plan");
    const { prepared } = plan;
    expect(await recordGenerationResult({ prepared: { ...prepared, generationToken: other.token } })).toMatchObject({
      ok: false, code: "STALE_INPUT", details: { effect: "none" },
    });
    expect(e3Image(workspace)).toEqual(before);

    fs.writeFileSync(target, "export const generated = 'later target bytes';\r\n");
    const changedTarget = e3Image(workspace);
    expect(await recordGenerationResult({ prepared })).toMatchObject({ ok: false, code: "STALE_INPUT",
      error: expect.stringContaining("actual target"), details: { effect: "none" } });
    expect(e3Image(workspace)).toEqual(changedTarget);

    fs.writeFileSync(target, bytes);
    writeLocalConfig(workspace.project.metaRoot, { generation_receipts: { enforcement: "block" } });
    const changedPolicy = e3Image(workspace);
    expect(await recordGenerationResult({ prepared })).toMatchObject({ ok: false, code: "STALE_INPUT",
      error: expect.stringContaining("Token source"), details: { effect: "none" } });
    expect(e3Image(workspace)).toEqual(changedPolicy);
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
    snapshot.interfaceExports = snapshot.interfaceExports.map((exported) => {
      if (!snapshot.chunks.some((chunk) => chunk.id === exported.boundary && chunk.file === file)) return exported;
      const section = e3Data(ChunkParsing.readChunk({ snapshot, chunk: exported.boundary, projection: "public-interface" }),
        "read the revised fixture's actual interface");
      if (section.state !== "present") throw new Error("Missing revised interface " + exported.boundary);
      return { ...exported, contractSha256: sha256(section.content) };
    });
    return rehash(snapshot);
  }

  async function recordedSources() {
    const workspace = await e3InitializeWorking(specs, [
      { src: consumer, dst: provider, rel: "depends_on" },
      { src: E3_FSD + ":artifact_2", dst: provider, rel: "depends_on" },
    ]);
    const { current } = workspace;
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
      version: E3_WORKING }), "observed actual source").semantic;
    return { workspace, snapshot, receiptIds: receiptIds.sort() };
  }

  it("shares one real resolver, chunk reader and configuration across unchanged artifacts without rebuilding bundles", { timeout: 90_000 }, async () => {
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
    expect(configuration).toHaveBeenCalledTimes(2);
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
  ] as const)("rejects %s in a malformed observed snapshot without writing", { timeout: 90_000 }, async (failure, code, field, message) => {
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
    const label = snapshot.projection === "indexed/1" ? (field === "snapshot.artifacts" ? "graph" : "index") : "snapshot";
    const diagnostic = { message: label + message.slice("snapshot".length), field: label + field.slice("snapshot".length) };
    expect(await readGenerationRecords({ project: workspace.project,
      version: snapshot.version, observed: { snapshot: changed } })).toEqual({
      ok: false, code, error: diagnostic.message,
      details: { issues: [{ code, message: diagnostic.message, severity: "block", field: diagnostic.field }], retryable: false, effect: "none" },
    });
    expect(e3Image(workspace)).toEqual(before);
  });

  it.each(["changed provider interface", "added dependency", "removed dependency"] as const)(
    "still rejects %s with a supplied complete observation", { timeout: 90_000 }, async (failure) => {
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
        const newProvider = `${E3_FSD}:artifact_2`;
        changed.edges.push({ src: consumer, dst: newProvider, rel: "depends_on" });
        changed.dependencyUses.push({ consumer, provider: newProvider, boundaryConsumer: consumer,
          boundaryProvider: newProvider, symbols: ["artifact2"] });
      }
      if (failure === "removed dependency") {
        changed.edges = changed.edges.filter((edge) =>
          !(edge.rel === "depends_on" && edge.src === consumer && edge.dst === provider));
        changed.dependencyUses = changed.dependencyUses.filter(({ consumer: from, provider: to }) =>
          from !== consumer || to !== provider);
      }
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

  it("checks observed scope and full identity while historical reads preserve their original sources", { timeout: 90_000 }, async () => {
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

  it.each(["changed", "absent"] as const)("reads actual %s artifact bytes again between observed calls", { timeout: 90_000 }, async (state) => {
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

  it("reloads the actual generation policy between calls that share the same observed design", { timeout: 90_000 }, async () => {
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

describe("unit_generation_receipts | direct module TEST reuse", () => {
  it("keeps the original only for the exact module owner and current reviewed sources", { timeout: 180_000 }, async () => {
    const workspace = await initializeManagedGeneration("direct");
    const { project } = workspace;
    const prd = "[PRD]-receipt_reuse", parent = "[FSD]-receipt_reuse", leaf = "[FSD]-receipt_reuse-display";
    const requirementId = prd + ":value";
    const parentDuty = parent + ":display", parentTest = parent + ":TEST";
    const leafDuty = leaf + ":value", leafTest = leaf + ":TEST";
    const implementation = "[TDD]-receipt_value", unitTest = implementation + ":TEST";
    const prdFile = "prd/" + prd + ".md", parentFile = "fsd/" + parent + ".md";
    const leafFile = "fsd/" + leaf + ".md", tddFile = "tdd/" + implementation + ".md";
    const implementationTarget = "src/receipt-value.cjs", unitTarget = "tests/receipt-value-unit.cjs";
    const leafTarget = "tests/receipt-display-module.cjs", parentTarget = "tests/receipt-root-module.cjs";
    const prdScope = { kind: "prd", file: prdFile } as const;
    const parentScope = { kind: "fsd", file: parentFile, parent: prd } as const;
    const leafScope = { kind: "decompose", file: leafFile, parent: parentDuty, childRoot: leaf } as const;
    const tddScope = { kind: "tdd", file: tddFile, parent: leafDuty } as const;
    const parentBytes = "const { format } = require('../src/receipt-value.cjs'); require('node:assert/strict').deepEqual(['first', 'second'].map(format), ['stage:first', 'stage:second']);\r\n";
    const artifacts = [
      { owner: implementation, ownerFile: tddFile, target: implementationTarget, bytes: "exports.format = value => 'stage:' + value;\r\n" },
      { owner: unitTest, ownerFile: tddFile, target: unitTarget, bytes: "require('node:assert/strict').equal(require('../src/receipt-value.cjs').format(0), 'stage:0');\r\n" },
      { owner: leafTest, ownerFile: leafFile, target: leafTarget, bytes: "require('node:assert/strict').equal(require('../src/receipt-value.cjs').format('leaf'), 'stage:leaf');\r\n" },
      { owner: parentTest, ownerFile: parentFile, target: parentTarget, bytes: parentBytes },
    ];
    const coverage = (test: string, kind: Specs.TestCoverage["kind"], subject: string, run: string): Specs.TestCoverage => ({
      test, kind, subjects: [subject], testTdds: [], childTests: [], unitTargets: [], requiredRuns: [{ id: run, scenario: null }],
    });
    const parentCoverage = coverage(parentTest, "module", parentDuty, "receipt_parent");
    const leafCoverage = coverage(leafTest, "module", leafDuty, "receipt_leaf");
    const unitCoverage = coverage(unitTest, "unit", implementation, "receipt_unit");
    const design = (layer: Protocol.Layer, file: string, root: string,
      bodies: { id: string; title: string; body: string; role: Specs.Chunk["role"] }[]) => {
      const chunks = e3Document(file, E3_WORKING, layer, bodies.map(body => ({ ...body,
        containingChunk: body.role === "root" ? null : root }))).chunks;
      return addGenerationFile(chunks, file);
    };
    const tddCriterion = "1. WHEN 输入零 THEN 单测 SHALL 核对 stage:0。";
    const fsdInterface = "\n\n### 对外接口\n";
    await applyGenerationDesign(project, "prd", prdScope, design("prd", prdFile, prd, [
      { id: prd, role: "root", title: "Receipt reuse", body: "验证制品按独立属主保留。" },
      { id: requirementId, role: "responsibility", title: "Observe actual bytes",
        body: "**用户故事:** 作为维护者，我希望保留相同文件的真实字节。\n\n### 验收标准\n1. WHEN 使用版本前缀 THEN 系统 SHALL 返回完整值。" },
    ]));
    await confirmGenerationLayer(project, "prd");
    const parentDesign = design("fsd", parentFile, parent, [
      { id: parent, role: "root", title: "Receipt module",
        body: "组合展示。" + fsdInterface + "export function format(value: string): string;" },
      { id: parentDuty, role: "responsibility", title: "Display results", body: "子模块提供显示值。" + fsdInterface },
      { id: parentTest, role: "test", title: "TEST root module",
        body: "1. WHEN 显示两个值 THEN 验收 SHALL 核对值与顺序。" + fsdInterface },
    ]);
    parentDesign.graph.add = [{ src: prd, dst: parent, rel: "derives" }];
    parentDesign.graph.artifactBindings.set = [{ owner: parentTest, target: parentTarget }];
    parentDesign.graph.testCoverage.set = [parentCoverage];
    await applyGenerationDesign(project, "fsd", parentScope, parentDesign);
    const leafDesign = design("fsd", leafFile, leaf, [
      { id: leaf, role: "root", title: "Display leaf", body: "生成显示值。" + fsdInterface },
      { id: leafDuty, role: "responsibility", title: "Format value", body: "拼接阶段前缀。" + fsdInterface },
      { id: leafTest, role: "test", title: "TEST leaf module",
        body: "1. WHEN 传入 leaf THEN 验收 SHALL 核对 stage:leaf。" + fsdInterface },
    ]);
    leafDesign.graph.add = [{ src: parentDuty, dst: leaf, rel: "decomposes" }];
    leafDesign.graph.artifactBindings.set = [{ owner: leafTest, target: leafTarget }];
    leafDesign.graph.testCoverage.set = [leafCoverage, { ...parentCoverage, childTests: [leafTest] }];
    await applyGenerationDesign(project, "fsd", leafScope, leafDesign);
    await confirmGenerationLayer(project, "fsd");
    const tddDesign = design("tdd", tddFile, implementation, [
      { id: implementation, role: "root", title: "Formatting implementation", body: "实现 stage: 前缀。" },
      { id: unitTest, role: "test", title: "TEST format value", body: tddCriterion },
    ]);
    tddDesign.graph.add = [{ src: leafDuty, dst: implementation, rel: "details" }];
    tddDesign.graph.artifactBindings.set = [{ owner: implementation, target: implementationTarget }, { owner: unitTest, target: unitTarget }];
    tddDesign.graph.testCoverage.set = [unitCoverage, { ...leafCoverage, unitTargets: [unitTest] }];
    await applyGenerationDesign(project, "tdd", tddScope, tddDesign);
    e3Data(await reopenLayer({ project, layer: "fsd" }), "reopen FSD for its new unit prerequisite");
    await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
    await applyGenerationDesign(project, "fsd", leafScope, emptyGenerationChanges());
    await confirmGenerationLayer(project, "fsd");
    await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
    await confirmGenerationLayer(project, "tdd");

    let parentToken = "";
    for (const { owner, ownerFile, target, bytes } of artifacts) {
      const result = e3Data(await prepareGeneration({ project, version: E3_VERSION, owner,
        output: "memory", contentMode: "references" }), "deliver " + owner);
      if (result.mode !== "prepare") throw new Error("Expected a real direct delivery");
      const { delivery } = result;
      expect(delivery.record).toMatchObject({ owner, ownerFile, target });
      if (owner !== implementation) expect(delivery.record).not.toHaveProperty("tdd");
      const actual = path.join(workspace.root, target);
      fs.mkdirSync(path.dirname(actual), { recursive: true });
      fs.writeFileSync(actual, bytes);
      const completed = e3Data(await completeGeneration({ project, generationToken: delivery.token, changedFiles: [target] }),
        "record " + owner);
      if (completed.mode !== "result") throw new Error("Expected a real direct receipt");
      expect(completed.receipt).toMatchObject({ owner, ownerFile, target, artifactAction: "write", artifactSha256: sha256(bytes) });
      if (owner === parentTest) parentToken = delivery.token;
    }
    const readDesign = async (version: Protocol.VersionRef) =>
      e3Data(await readMutationSnapshot({ project, version }), "read the actual generation sources").semantic;
    const original = e3Data(await readGenerationRecords({ project, version: E3_WORKING }), "read original direct receipts");
    expect(original.check).toMatchObject({ passed: true, issues: [] });
    const parentReceipt = original.receipts.find(({ owner }) => owner === parentTest);
    if (parentReceipt === undefined) throw new Error("Expected the parent's actual write receipt");
    expect(parentReceipt).toMatchObject({ owner: parentTest, ownerFile: parentFile, target: parentTarget,
      artifactAction: "write", artifactSha256: sha256(parentBytes), active: true });
    const configuredRuns = ([
      [unitCoverage, unitTarget], [leafCoverage, leafTarget], [parentCoverage, parentTarget],
    ] as const).map(([row, target]) => ({
      id: row.requiredRuns[0]!.id, testChunkId: row.test, after: [], timeoutMs: 10_000,
      command: '"' + process.execPath + '" "' + target + '"',
    }));
    const configuration = e3Data(await Acceptance.configureAcceptance({ project, command: "node",
      publicPlan: { protocol: "spec-evolution/1", version: E3_VERSION, runs: configuredRuns },
    }), "configure predecessor TEST runs");
    expect(configuration.check.passed).toBe(true);
    const bundle = vi.spyOn(CodegenContext, "buildGenerationContext");
    const confirmed = e3Data(await confirmVersion({ project, version: E3_VERSION, accepted: true }), "confirm real predecessor");
    expect(bundle).not.toHaveBeenCalled();
    bundle.mockRestore();
    expect(confirmed.acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0 });
    e3Data(await mergeVersion({ project, version: E3_VERSION, accepted: true,
      confirmationToken: confirmed.confirmationToken }), "merge predecessor receipt sources");

    const next = { kind: "version", id: "v1.1" } as const;
    expect(e3Data(await openVersion({ project, version: next.id }), "open successor").basedOn).toBe(E3_VERSION);
    expect(await resolveGenerationToken({ project, generationToken: parentToken })).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(e3Data(await readGenerationRecords({ project, version: E3_WORKING, mode: "historical" }), "read merged receipt").receipts)
      .toContainEqual(parentReceipt);
    await applyGenerationDesign(project, "prd", prdScope, emptyGenerationChanges());
    await confirmGenerationLayer(project, "prd");
    const schedule = emptyGenerationChanges();
    schedule.graph.testCoverage.set = [{ ...leafCoverage, unitTargets: [unitTest],
      requiredRuns: [{ id: "receipt_leaf_rescheduled", scenario: null }] }];
    await applyGenerationDesign(project, "fsd", leafScope, schedule);
    const reuse = (snapshot: Specs.Snapshot, mutationId: string) => planArtifactReuses({ snapshot, mutationId,
      recordedAt: "2026-11-29T12:00:00.000Z" });
    const scheduled = await readDesign(next);
    expect(scheduled.testCoverage.find(({ test }) => test === leafTest)?.requiredRuns.map(({ id }) => id))
      .toEqual(["receipt_leaf_rescheduled"]);
    expect(scheduled.testCoverage.find(({ test }) => test === parentTest)).toEqual({ ...parentCoverage, childTests: [leafTest] });
    expect(scheduled.artifacts.find(({ owner }) => owner === parentTest)).toEqual({ owner: parentTest, target: parentTarget });
    expect(sha256(fs.readFileSync(path.join(workspace.root, parentTarget)))).toBe(sha256(parentBytes));
    const expected = { owner: parentTest, ownerFile: parentFile, target: parentTarget, artifactSha256: sha256(parentBytes),
      source: expect.objectContaining({ version: E3_VERSION, owner: parentTest, ownerFile: parentFile, target: parentTarget }) };
    const afterSchedule = e3Data(await reuse(scheduled, "receipt-child-schedule"), "reuse despite child scheduling");
    expect(afterSchedule.records).toContainEqual(expect.objectContaining(expected));
    expect(afterSchedule.targets?.find(({ owner }) => owner === parentTest)).toMatchObject({ state: "reuse", target: parentTarget });

    const beforeWrongOwner = e3Image(workspace);
    expect(generationRecordOwner(scheduled, { owner: leafTest, ownerFile: leafFile, target: parentTarget }))
      .toMatchObject({ ok: false, code: "TARGET_NOT_UNIQUE",
        details: { effect: "none", issues: [expect.objectContaining({ file: parentTarget })] } });
    expect(e3Image(workspace)).toEqual(beforeWrongOwner);

    async function confirmRequirementChange(previous: string, nextText: string): Promise<void> {
      expect(e3Data(await reopenLayer({ project, layer: "prd" }), "reopen the parent module requirement").phase).toBe("prd-creating");
      const snapshot = await readDesign(next);
      const requirement = snapshot.chunks.find(({ id }) => id === requirementId)!;
      const document = snapshot.documents.find(({ file }) => file === prdFile)!;
      const range = document.chunks.find(({ id }) => id === requirementId)!;
      expect(requirement.content).toContain(previous);
      const changes = emptyGenerationChanges();
      changes.decisions.push({ id: requirementId, action: "modify", before: { file: prdFile, documentSha256: document.sha256, range },
        content: requirement.content.replace(previous, nextText), reason: generationRequest });
      await applyGenerationDesign(project, "prd", prdScope, changes);
      await confirmGenerationLayer(project, "prd");
    }

    await confirmRequirementChange("WHEN 使用版本前缀", "WHEN 为字符串或数字添加版本前缀");
    const beforeContractEdit = await readDesign(next);
    const change = emptyGenerationChanges();
    const ownSource = beforeContractEdit.chunks.find(({ id }) => id === parent)!;
    const ownDocument = beforeContractEdit.documents.find(({ file }) => file === parentFile)!;
    const ownRange = ownDocument.chunks.find(({ id }) => id === parent)!;
    const newContract = ownSource.content.replace("format(value: string)", "format(value: string | number)");
    expect(newContract).not.toBe(ownSource.content);
    change.decisions.push({ id: parent, action: "modify", before: {
      file: parentFile, documentSha256: ownDocument.sha256, range: ownRange,
    }, content: newContract, reason: generationRequest });
    await applyGenerationDesign(project, "fsd", parentScope, change);
    await confirmGenerationLayer(project, "fsd");
    const accepted = await readDesign(next);
    const proposal = e3Data(await reuse(accepted, "receipt-reviewed-module-source"), "reuse with the correctly accepted FSD design");
    const record = proposal.records.find(({ owner }) => owner === parentTest);
    expect(record).toMatchObject({ ...expected, beforeSha256: sha256(parentBytes) });
    const scheduledRecord = afterSchedule.records.find(({ owner }) => owner === parentTest);
    expect(record?.id).not.toBe(scheduledRecord?.id);
    expect(record?.designFingerprint).not.toBe(scheduledRecord?.designFingerprint);
    expect(proposal.evidenceRecords.find(({ id }) => id === record?.id)?.manifest.sources)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: "generation-accepted-analysis" })]));
    expect(proposal.writes.changes.some(({ path: file }) => /\/originals(?:\/|\.json$)/.test(file))).toBe(false);
    await e3Apply([proposal.writes], "persist the approved ordinary reuse");
    expect(e3Data(await readVersionArtifacts({ project, version: next.id }), "read successor originals").entries).toEqual([]);
    expect(e3Data(await readGenerationRecords({ project, version: next, owner: parentTest, target: parentTarget,
      observed: { snapshot: accepted } }), "check the actual persisted module reuse")).toMatchObject({
      check: { passed: true, issues: [] }, receipts: [], reuses: [record],
    });
    expect(e3Data(await Acceptance.readAcceptanceRecords({ project, version: next.id }), "read successor TEST evidence").evidence).toEqual([]);
    const parentPath = path.join(workspace.root, parentTarget);
    fs.appendFileSync(parentPath, "// drifted actual original bytes\r\n");
    const drift = e3Image(workspace);
    const refused = e3Data(await readGenerationRecords({ project, version: next, owner: parentTest,
      target: parentTarget, observed: { snapshot: accepted } }), "reject the drifted original");
    expect(refused.check).toMatchObject({ passed: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: parentTarget })]),
    });
    expect(e3Image(workspace)).toEqual(drift);

    fs.writeFileSync(parentPath, parentBytes);
    await confirmRequirementChange("系统 SHALL 返回完整值。", "系统 SHALL 返回完整值，包含空输入的结果，并保持输入顺序。");
    // Review the selected module again while preserving its public interface and implementation.
    await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
    const beforeCriterionEdit = await readDesign(next);
    const previousTest = beforeCriterionEdit.chunks.find(({ id }) => id === parentTest)!;
    const testDocument = beforeCriterionEdit.documents.find(({ file }) => file === parentFile)!;
    const criterion = emptyGenerationChanges();
    criterion.decisions.push({ id: parentTest, action: "modify", before: {
      file: parentFile, documentSha256: testDocument.sha256, range: testDocument.chunks.find(({ id }) => id === parentTest)!,
    }, content: previousTest.content.replace("核对值与顺序", "核对值、顺序及空输入的结果"), reason: generationRequest });
    await applyGenerationDesign(project, "fsd", parentScope, criterion);
    await confirmGenerationLayer(project, "fsd");
    const changedCriterion = await readDesign(next);
    expect(changedCriterion.chunks.find(({ id }) => id === parentTest)?.content).toContain("核对值、顺序及空输入的结果");
    expect(sha256(fs.readFileSync(parentPath))).toBe(sha256(parentBytes));
    const afterCriterionEdit = e3Data(await reuse(changedCriterion, "receipt-parent-criterion-edit"), "reject reuse after an actual criterion edit");
    expect(afterCriterionEdit.records.some(({ owner }) => owner === parentTest)).toBe(false);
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
