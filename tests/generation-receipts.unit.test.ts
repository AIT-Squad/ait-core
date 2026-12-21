// [TDD]-generation_receipts:TEST — immutable receipts, current validity and ordinary reuse.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { AsyncLocalStorage } from "node:async_hooks";

import { createHash, randomUUID } from "node:crypto";

import { execFileSync } from "node:child_process";

import fs from "node:fs";

import os from "node:os";

import path from "node:path";

import { fileURLToPath } from "node:url";

import { TextDecoder } from "node:util";

import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";

import * as ChunkParsing from "../src/doc-model/chunk-parser.js";

import * as SourceSelection from "../src/context/sources.js";

import { encodeIndexedGraph, hashSnapshot, materializeSpecStorage, type SelectedGenerationView, type Specs } from "../src/doc-model/schemas.js";

import { writeLocalConfig } from "../src/foundation/config.js";

import * as ConfigurationReads from "../src/foundation/config.js";

import * as FileReads from "../src/foundation/io.js";

import * as Yaml from "../src/foundation/yaml.js";

import type { ProjectRoot } from "../src/foundation/root.js";

import type * as Foundation from "../src/foundation/types.js";

import type * as Protocol from "../src/protocol/types.js";

import { IndexManager } from "../src/indexing/index-manager.js";

import { executeOperation } from "../src/api/operations.js";

import { applyLayerDecision, confirmLayer, NewModelManager, reopenLayer, reviewLayer,
  type CreateOpts, type DocLayer } from "../src/new-model/model-manager.js";

import { buildGenerationContext } from "../src/new-model/codegen.js";

import * as CodegenContext from "../src/new-model/codegen.js";

import { emptySpecState, SpecGraphStore } from "../src/specgraph/graph-model.js";

import { readMutationSnapshot } from "../src/specgraph/snapshot.js";

import * as SnapshotReads from "../src/specgraph/snapshot.js";

import { confirmVersion, openVersion, readLayerConfirmations, readLayerWorkingState, readMigrationPreflight, readVersionHeader, VersionManager } from "../src/versioning/version-manager.js";

import * as VersionReads from "../src/versioning/version-manager.js";

import { initializeProject } from "../src/init/init-manager.js";

import { writeRepositories } from "../src/init/repository-config.js";

import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";

import { mergeVersion, versionMerge } from "../src/versioning/merge-engine.js";

import { planDelivery, prepareDelivery, type PreparedDelivery } from "../src/orchestration/context-delivery.js";

import * as ArtifactReads from "../src/orchestration/generation-artifact.js";

import { readArtifactOriginalBytes } from "../src/orchestration/generation-restore.js";

import {
  decodeGenerationPayload, generationRecordOwner, inspectArtifact, observeGenerationReceipt, planArtifactRestore, planArtifactReuses, planDeliveryRegistration, planGenerationResult, planObservedGenerationResult,
  proposeGenerationInvalidation, readGenerationRecords, readGenerationTokenBinding, readIndexedAcceptanceGeneration, readObservedGenerationRecords, readVersionArtifacts,
  recordGenerationResult, registerGenerationReceipt, resolveGenerationToken, revalidateDeliveryRegistration, verifyGeneration, withReceiptSourceReads,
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

function removeOrchestrationDirectory(directory: string): void {
  const absolute = path.resolve(directory);
  const relative = path.relative(temporaryRoot, absolute);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Unsafe test cleanup target");
  fs.rmSync(absolute, { recursive: true, force: true });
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
    if (!retainedOrchestrationDirectories.has(directory)) {
      removeOrchestrationDirectory(directory);
    }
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

function generationFixture<Seed extends E3Workspace>() {
  let saved: { directory: string; seed: Seed } | undefined;
  const copyOptions = { recursive: true, verbatimSymlinks: true } as const;

  afterAll(() => {
    if (saved !== undefined && !governedTimedOut) removeOrchestrationDirectory(saved.directory);
  });

  return {
    restore(): Seed | undefined {
      // A failed case retains its working directory. Any later case builds a fresh fixture.
      if (saved === undefined || fs.existsSync(saved.seed.root)) return undefined;
      // Restore the exact original path used by the version metadata and generation tokens.
      // The current case already has a fresh HOME and owns only its working copy.
      trackDirectory(saved.seed.root);
      fs.cpSync(saved.directory, saved.seed.root, copyOptions);
      return structuredClone(saved.seed);
    },
    save(seed: Seed): Seed {
      const directory = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-template-"));
      try {
        const copy = structuredClone(seed);
        fs.cpSync(seed.root, directory, copyOptions);
        if (saved !== undefined) removeOrchestrationDirectory(saved.directory);
        saved = { directory, seed: copy };
        return seed;
      } catch (error) {
        removeOrchestrationDirectory(directory);
        throw error;
      }
    },
  };
}

function e3Image(workspace: E3Workspace): Record<string, string> {
  return treeSnapshot({ cwd: workspace.root, root: path.dirname(workspace.project.docsRoot),
    docs: workspace.project.docsRoot, meta: workspace.project.metaRoot }, false);
}

async function withoutGenerationSpecReads<T>(project: Protocol.ProjectContext, read: () => Promise<T>) {
  const whole = vi.spyOn(fs.promises, "readFile");
  const ranges = vi.spyOn(fs.promises, "open");
  const bundle = vi.spyOn(CodegenContext, "buildGenerationContext");
  const materialize = vi.spyOn(SourceSelection, "materializeSources");
  boundary.readCounts.clear();
  boundary.trackReads = true;
  try {
    const result = await read();
    const files = [
      ...[...boundary.readCounts].flatMap(([file, count]) => Array<string>(count).fill(file)),
      ...whole.mock.calls.map(([file]) => file), ...ranges.mock.calls.map(([file]) => file),
    ].flatMap(file => {
      const absolute = file instanceof URL ? fileURLToPath(file) : file;
      return typeof absolute === "string" && path.isAbsolute(absolute)
        ? [path.relative(project.cwd, absolute).split(path.sep).join("/")] : [];
    });
    expect(files.filter(file => /(?:^|\/)(?:prd|fsd|tdd)\/[^/]+\.md$/i.test(file))).toEqual([]);
    expect(bundle).not.toHaveBeenCalled();
    expect(materialize).not.toHaveBeenCalled();
    return { result, files };
  } finally {
    boundary.trackReads = false;
    boundary.readCounts.clear();
    materialize.mockRestore();
    bundle.mockRestore();
    ranges.mockRestore();
    whole.mockRestore();
  }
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

const managedGenerationEntrypoint = { nodePath: process.execPath,
  binPath: fileURLToPath(new URL("../dist/src/bin.js", import.meta.url)) };

type GenerationBootstrapFile = Readonly<{ path: string; content: string; mode: number }>;

let sharedGenerationBootstrap: readonly GenerationBootstrapFile[] | undefined;

/** Capture the paths emitted by init before any project configuration or version exists. */
function captureGenerationBootstrap(cwd: string, created: readonly string[]): readonly GenerationBootstrapFile[] {
  const files = new Set(created);
  const read = (relative: string): GenerationBootstrapFile[] => {
    const file = path.join(cwd, relative);
    const stat = fs.statSync(file);
    if (stat.isDirectory()) {
      return fs.readdirSync(file).flatMap(name => read(path.join(relative, name)));
    }
    return [{ path: relative, content: fs.readFileSync(file).toString("base64"), mode: stat.mode & 0o777 }];
  };
  return [...files].flatMap(file => read(file));
}

const historicalOpening = generationFixture<E3Workspace>();
const directOpening = generationFixture<E3Workspace>();

async function initializeManagedGeneration(graph: "historical" | "direct",
  configure?: (workspace: E3Workspace) => void): Promise<E3Workspace> {
  const fixture = configure !== undefined ? undefined : graph === "historical" ? historicalOpening : directOpening;
  const restored = fixture?.restore();
  if (restored !== undefined) return restored;
  const cwd = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-managed-generation-"));
  trackDirectory(cwd);
  const docs = path.join(cwd, "project-docs");
  const project = { cwd, docsRoot: path.join(docs, "docs"), metaRoot: path.join(docs, ".meta") };
  if (sharedGenerationBootstrap === undefined) {
    const initialized = e3Data(await initializeProject({ cwd, entrypoint: managedGenerationEntrypoint }),
      "initialize the managed source fixture");
    sharedGenerationBootstrap = captureGenerationBootstrap(cwd, initialized.created.map(file =>
      path.isAbsolute(file) ? path.relative(cwd, file) : file));
  } else {
    for (const directory of ["prd", "fsd", "tdd"]) fs.mkdirSync(path.join(project.docsRoot, directory), { recursive: true });
    fs.mkdirSync(path.join(project.metaRoot, "versions"), { recursive: true });
    // Write isolated files, including the initialized documentation Git metadata.
    for (const { path: relative, content, mode } of sharedGenerationBootstrap) {
      const file = path.join(cwd, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(content, "base64"), { mode });
    }
  }
  if (graph === "historical") writeEmptyHistoricalGraph(project);
  configure?.({ root: cwd, project });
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
  const workspace = { root: cwd, project };
  return fixture?.save(workspace) ?? workspace;
}

const generationRequest = "保留生成制品的真实字节，并分别确认实际实现、单测和模块验收。";

type GenerationReviewScope = Parameters<typeof reviewLayer>[0]["scope"];

async function applyGenerationDesign(project: Protocol.ProjectContext, layer: Protocol.Layer,
  scope: GenerationReviewScope, changes: Specs.ChangeSet): Promise<void> {
  const includeChunks = changes.migration?.chunks.map(({ source_id }) => source_id).sort();
  const selection = includeChunks === undefined ? {} : { includeChunks };
  const review = e3Data(await reviewLayer({ project, layer, request: generationRequest, scope, ...selection }), "review " + scope.file);
  e3Data(await applyLayerDecision({ project, layer, request: generationRequest, changes,
    contextToken: review.contextToken, ...selection }), "accept " + scope.file);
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
          const declaration = /export (?:function|interface|type)\s+(\w+)/;
          const definition = snapshot.interfaceExports.find(({ boundary }) => boundary === target.target_chunk)?.definition;
          const source = context.sources.find(({ chunk_id, content }) => chunk_id === target.target_chunk && declaration.test(content))
            ?? context.sources.find(({ chunk_id, content }) => chunk_id === definition && declaration.test(content));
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

async function prepareHistoricalGeneration(specs: readonly E3TddSpec[], dependencies: Specs.Edge[]) {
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
  return workspace;
}

const ordinaryUnconfirmed = generationFixture<E3Workspace>();

async function e3InitializeWorking(specs: readonly E3TddSpec[], dependencies: Specs.Edge[] = []) {
  const fixture = specs.length === 1 && specs[0] === ordinarySpec && dependencies.length === 0 ? ordinaryUnconfirmed : undefined;
  const restored = fixture?.restore();
  const workspace = restored ?? await prepareHistoricalGeneration(specs, dependencies);
  if (restored === undefined) fixture?.save(workspace);
  const { project } = workspace;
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
    const registrationReads = vi.spyOn(Evidence, "readRecords");
    const prepared = await withReceiptSourceReads(async () => {
      const proposed = await e3PlanDelivery(snapshot, ordinarySpec);
      expect(await revalidateDeliveryRegistration({ prepared: proposed.registration, context: proposed.context, snapshot }))
        .toEqual({ ok: true, data: null });
      return proposed;
    });
    expect(registrationReads.mock.calls).toEqual([[{ project: workspace.project, version: E3_VERSION, kind: "generation" }]]);
    const delivery = await e3Deliver(prepared);
    expect(registrationReads).toHaveBeenCalledTimes(2);
    registrationReads.mockRestore();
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
    const ledger = vi.spyOn(Evidence, "readRecords");
    const readHistory = () => readGenerationRecords({ project: workspace.project, version: E3_WORKING, mode: "historical" });
    const failedScope: { run?: ReturnType<typeof AsyncLocalStorage.snapshot> } = {};
    const failedRead = new Error("abort the receipt source read");
    await expect(withReceiptSourceReads(async () => {
      expect(e3Data(await readHistory(), "active history in the read scope").receipts).toEqual([receipt]);
      failedScope.run = AsyncLocalStorage.snapshot();
      throw failedRead;
    })).rejects.toBe(failedRead);
    expect(ledger).toHaveBeenCalledTimes(1);
    if (failedScope.run === undefined) throw new Error("Expected the failed read's async context");
    await e3Apply([invalidation.writes], "persist ordinary invalidation");
    const inactive = e3Data(await failedScope.run(readHistory), "inactive history after the failed read");
    expect(ledger).toHaveBeenCalledTimes(2);
    expect(inactive.ledger.records).toEqual(records.ledger.records);
    expect(inactive.receipts).toEqual([{ ...receipt, active: false }]);
    expect(inactive.ledger.activeIds).toEqual([]);
    expect(await resolveGenerationToken({ project: workspace.project, generationToken: delivery.token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(ledger).toHaveBeenCalledTimes(3);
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
  it("registers a real corrected outer TEST deletion for only its original owner and unchanged input", { timeout: 180_000 }, async () => {
    const workspace = await initializeManagedGeneration("direct");
    const { project, root } = workspace;
    const prdFile = "prd/" + E3_PRD + ".md", fsdFile = "fsd/" + E3_FSD + ".md";
    const duty = E3_FSD + ":artifact_1", moduleTest = E3_FSD + ":TEST";
    const moduleFile = "tests/receipt-correction-module.cjs";
    const implementation = { owner: "[TDD]-receipt_correction_impl", file: "tdd/[TDD]-receipt_correction_impl.md",
      target: "src/receipt-correction.cjs", test: "[TDD]-receipt_correction_impl:TEST",
      testFile: "tests/receipt-correction-unit.cjs", run: "receipt_unit" };
    const input = { owner: "[TDD]-receipt_correction_input", file: "tdd/[TDD]-receipt_correction_input.md",
      target: "tests/fixtures/receipt-correction-input.cjs", test: "[TDD]-receipt_correction_input:TEST",
      testFile: "tests/receipt-correction-outer.cjs", run: "receipt_width_unit" };
    const moduleCoverage: Specs.TestCoverage = { test: moduleTest, kind: "module", subjects: [duty],
      testTdds: [], childTests: [], unitTargets: [], requiredRuns: [{ id: "receipt_leaf", scenario: null }] };
    const fsdScope = { kind: "fsd", file: fsdFile, parent: E3_PRD } as const;
    const tddScope = (file: Protocol.SpecFile) => ({ kind: "tdd" as const, file, parent: duty });
    const changeFile = (layer: Protocol.Layer, file: Protocol.SpecFile, entries: Parameters<typeof e3Document>[3]) =>
      addGenerationFile(e3Document(file, E3_WORKING, layer, entries).chunks, file);
    const criterion = "1. WHEN 输入为空 THEN 测试 SHALL 核对结果为零。";
    await applyGenerationDesign(project, "prd", { kind: "prd", file: prdFile }, changeFile("prd", prdFile, [
      { id: E3_PRD, role: "root", title: "Correction receipts", body: "确认保留输入和需要删除的 TEST。", containingChunk: null },
      { id: E3_PRD + ":requirement_1", role: "responsibility", title: "Measure input", containingChunk: E3_PRD,
        body: "**用户故事:** 作为维护者，我希望计算输入宽度。\n\n### 验收标准\n" + criterion },
    ]));
    await confirmGenerationLayer(project, "prd");
    const fsd = changeFile("fsd", fsdFile, [
      { id: E3_FSD, role: "root", title: "Correction module", containingChunk: null,
        body: "提供输入宽度。\n\n### 对外接口\nexport function width(value: string): number;" },
      { id: duty, role: "responsibility", title: "Calculate width", containingChunk: E3_FSD,
        body: "返回输入长度。\n\n### 对外接口\nexport function width(value: string): number;" },
      { id: moduleTest, role: "test", title: "TEST module width", containingChunk: E3_FSD,
        body: criterion + "\n\n### 对外接口\n" },
    ]);
    fsd.graph.add = [{ src: E3_PRD, dst: E3_FSD, rel: "derives" }];
    fsd.graph.artifactBindings.set = [{ owner: moduleTest, target: moduleFile }];
    fsd.graph.testCoverage.set = [moduleCoverage];
    await applyGenerationDesign(project, "fsd", fsdScope, fsd);
    await confirmGenerationLayer(project, "fsd");
    const unitTargets: Protocol.ChunkId[] = [];
    for (const spec of [implementation, input]) {
      const design = changeFile("tdd", spec.file, [
        { id: spec.owner, role: "root", title: "Width input design", containingChunk: null,
          body: "```yaml\ntarget_file: " + spec.target + "\n```\n\n提供被测内容。" },
        { id: spec.test, role: "test", title: "TEST width input", containingChunk: spec.owner,
          body: "```yaml\ntarget_file: " + spec.testFile + "\n```\n\n" + criterion },
      ]);
      unitTargets.push(spec.test);
      design.graph.add = [{ src: duty, dst: spec.owner, rel: "details" }];
      design.graph.artifactBindings.set = [{ owner: spec.owner, target: spec.target }, { owner: spec.test, target: spec.testFile }];
      design.graph.testCoverage.set = [{ test: spec.test, kind: "unit", subjects: [spec.owner], testTdds: [], childTests: [],
        unitTargets: [], requiredRuns: [{ id: spec.run, scenario: null }] }, { ...moduleCoverage, unitTargets: [...unitTargets] }];
      await applyGenerationDesign(project, "tdd", tddScope(spec.file), design);
    }
    e3Data(await reopenLayer({ project, layer: "fsd" }), "reopen FSD for the two direct unit prerequisites");
    await applyGenerationDesign(project, "fsd", fsdScope, emptyGenerationChanges());
    await confirmGenerationLayer(project, "fsd");
    for (const spec of [implementation, input]) await applyGenerationDesign(project, "tdd", tddScope(spec.file), emptyGenerationChanges());
    await confirmGenerationLayer(project, "tdd");

    const inputBytes = Buffer.from("module.exports = ''; // retained input 雪\r\n");
    const outerBytes = Buffer.from("require('node:assert/strict').equal(require('./fixtures/receipt-correction-input.cjs'), '');\r\n");
    const inputPath = path.join(root, input.target), testPath = path.join(root, input.testFile);
    fs.mkdirSync(path.dirname(inputPath), { recursive: true });
    fs.writeFileSync(inputPath, inputBytes);
    fs.writeFileSync(testPath, outerBytes);
    e3Data(await reopenLayer({ project, layer: "tdd" }), "reopen the same TDD version for correction");
    const correction = { owner: input.owner, inputFile: input.target, inputSha256: sha256(inputBytes),
      testOwner: input.test, testFile: input.testFile, testSha256: sha256(outerBytes), reason: "Keep the fixture input and withdraw its outer TEST." };
    await applyGenerationDesign(project, "tdd", tddScope(input.file), { ...emptyGenerationChanges(), testInputCorrection: correction });
    await applyGenerationDesign(project, "tdd", tddScope(implementation.file), emptyGenerationChanges());
    await confirmGenerationLayer(project, "tdd");

    const history = async () => e3Data(await readGenerationRecords({ project, version: E3_WORKING, target: input.testFile, mode: "historical" }),
      "read the actual outer TEST history");
    const prepareDelete = (owner: Protocol.ChunkId) => prepareGeneration({ project, version: E3_VERSION, owner, artifactAction: "delete" });
    const beforeDelivery = await history();
    expect(await prepareDelete(input.owner)).toMatchObject({ ok: false, code: "GENERATION_INVALID",
      details: { issues: [expect.objectContaining({ file: input.file, chunk: input.test })] } });
    expect(await history()).toEqual(beforeDelivery);
    const prepared = e3Data(await prepareDelete(input.test), "prepare the corrected TEST deletion");
    if (prepared.mode !== "prepare") throw new Error("Expected the real outer TEST delete delivery");
    const { delivery } = prepared;
    expect(delivery.record).toMatchObject({ owner: input.test, ownerFile: input.file, target: input.testFile, version: E3_WORKING,
      artifactAction: "delete", beforeArtifactSha256: correction.testSha256 });
    expect(delivery.record).not.toHaveProperty("tdd");
    expect(fs.readFileSync(path.join(root, delivery.record.beforeRestoreRef))).toEqual(outerBytes);
    const originals = e3Data(await readVersionArtifacts({ project, version: E3_VERSION }), "read the protected correction target");
    expect(originals.entries).toEqual([expect.objectContaining({ target: input.testFile, owner: input.test, ownerFile: input.file,
      state: "loaded", sha256: correction.testSha256 })]);

    const request = { project, generationToken: delivery.token, changedFiles: [input.testFile], artifactAction: "delete" as const };
    const published = await history();
    expect(published.deliveries).toEqual([delivery.record]);
    expect(published.receipts).toEqual([]);
    expect(await completeGeneration(request)).toMatchObject({ ok: false, code: "GENERATION_INVALID",
      details: { issues: [expect.objectContaining({ file: input.testFile })] } });
    expect(fs.readFileSync(testPath)).toEqual(outerBytes);
    expect(await history()).toEqual(published);

    fs.unlinkSync(testPath);
    fs.appendFileSync(inputPath, "// input drift\r\n");
    try {
      expect(await completeGeneration(request)).toMatchObject({ ok: false, code: "STALE_INPUT",
        details: { issues: [expect.objectContaining({ file: input.target })] } });
      expect(await history()).toEqual(published);
    } finally {
      fs.writeFileSync(inputPath, inputBytes);
    }
    const result = e3Data(await completeGeneration(request), "record the actual outer TEST absence");
    if (result.mode !== "result") throw new Error("Expected a real outer TEST deletion receipt");
    const { receipt } = result;
    expect(receipt).toMatchObject({ deliveryId: delivery.record.id, owner: input.test, ownerFile: input.file,
      target: input.testFile, version: E3_WORKING, artifactAction: "delete", artifactState: "absent",
      beforeArtifactSha256: correction.testSha256, active: true });
    expect(receipt).not.toHaveProperty("tdd");
    expect(fs.existsSync(testPath)).toBe(false);
    expect(fs.readFileSync(inputPath)).toEqual(inputBytes);
    expect((await history()).receipts).toEqual([receipt]);

    for (const { owner, bytes } of [
      { owner: implementation.owner, bytes: "exports.width = value => value.length;\r\n" },
      { owner: implementation.test, bytes: "require('node:assert/strict').equal(require('../src/receipt-correction.cjs').width(''), 0);\r\n" },
      { owner: moduleTest, bytes: "require('node:assert/strict').equal(typeof require('../src/receipt-correction.cjs').width, 'function');\r\n" },
    ]) {
      const write = e3Data(await prepareGeneration({ project, owner }), "prepare the current artifact " + owner);
      if (write.mode !== "prepare") throw new Error("Expected a current write delivery");
      const { target } = write.delivery.record;
      const file = path.join(root, target);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes);
      e3Data(await completeGeneration({ project, generationToken: write.delivery.token, changedFiles: [target] }),
        "record the current artifact " + owner);
    }
    const { view } = e3Data(await readMutationSnapshot({ project, version: E3_WORKING, selection: { files: [], chunks: [] } }),
      "read the confirmed correction index");
    const indexed = async () => e3Data(await readIndexedAcceptanceGeneration(view), "read indexed correction evidence");
    const accepted = await indexed();
    expect(accepted.check).toMatchObject({ passed: true, issues: [] });
    expect(accepted.receipts.filter(({ target }) => target === input.testFile)).toEqual([receipt]);
    fs.appendFileSync(inputPath, "// input drift after receipt\r\n");
    try {
      expect((await indexed()).check).toMatchObject({ passed: false,
        issues: expect.arrayContaining([expect.objectContaining({ file: input.target })]) });
      expect((await history()).receipts).toEqual([receipt]);
    } finally {
      fs.writeFileSync(inputPath, inputBytes);
    }
  });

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
    const otherInput = { ...input, generationToken: other.token };
    const before = e3Image(workspace);
    const ledger = vi.spyOn(Evidence, "readRecords");
    const decoder = vi.spyOn(TextDecoder.prototype, "decode");
    const prepared = await withReceiptSourceReads(async () => {
      const route = e3Data(await readGenerationTokenBinding(input), "route the first active token");
      const observation = e3Data(await observeGenerationReceipt(input), "observe the first active delivery");
      expect(observation.binding).toEqual(route);
      expect(route).toMatchObject({ deliveryId: delivery.record.id, target: ordinarySpec.target, tdd: ordinarySpec.file });
      const otherRoute = e3Data(await readGenerationTokenBinding(otherInput), "route the other active token");
      expect(otherRoute).toMatchObject({ deliveryId: other.record.id, target: second.target, tdd: second.file });
      expect(await readGenerationTokenBinding({ ...input, generationToken: "invalid" }))
        .toMatchObject({ ok: false, code: "GENERATION_INVALID" });
      const records = e3Data(readObservedGenerationRecords({ observation }), "read the token's exact owner records");
      expect(records.ledger.activeIds).toEqual(expect.arrayContaining([delivery.record.id, other.record.id]));
      expect(records.deliveries.map(({ id }) => id)).toEqual([delivery.record.id]);
      const otherHistory = e3Data(await readGenerationRecords({ project: workspace.project, version: other.record.version,
        tdd: second.file, target: second.target, mode: "historical" }), "select the other delivery from the shared ledger");
      expect(otherHistory.deliveries).toEqual([other.record]);
      expect(otherHistory.ledger.fingerprint).toBe(records.ledger.fingerprint);
      expect(await planObservedGenerationResult({ observation, changedFiles: [second.target] })).toMatchObject({
        ok: false, code: "GENERATION_INVALID",
        details: { effect: "none", issues: [expect.objectContaining({ field: "changedFiles" })] },
      });
      const plan = e3Data(await planObservedGenerationResult({ observation, changedFiles: [ordinarySpec.target] }), "plan the exact target");
      if (plan.mode !== "prepared") throw new Error("Expected a new receipt plan");
      expect(ledger.mock.calls).toEqual([[{ project: workspace.project, version: E3_VERSION, kind: "generation" }]]);
      for (const { payload } of records.ledger.records) {
        expect(decoder.mock.calls.filter(([data]) => data instanceof Uint8Array && Buffer.from(data).equals(payload)))
          .toHaveLength(1);
      }
      return plan.prepared;
    });
    decoder.mockRestore();
    expect(await recordGenerationResult({ prepared: { ...prepared, generationToken: other.token } })).toMatchObject({
      ok: false, code: "STALE_INPUT", details: { effect: "none" },
    });
    expect(ledger).toHaveBeenCalledTimes(2);
    expect(e3Image(workspace)).toEqual(before);

    fs.writeFileSync(target, "export const generated = 'later target bytes';\r\n");
    const changedTarget = e3Image(workspace);
    expect(await recordGenerationResult({ prepared })).toMatchObject({ ok: false, code: "STALE_INPUT",
      error: expect.stringContaining("actual target"), details: { effect: "none" } });
    expect(ledger).toHaveBeenCalledTimes(3);
    expect(e3Image(workspace)).toEqual(changedTarget);

    fs.writeFileSync(target, bytes);
    writeLocalConfig(workspace.project.metaRoot, { generation_receipts: { enforcement: "block" } });
    const changedPolicy = e3Image(workspace);
    expect(await recordGenerationResult({ prepared })).toMatchObject({ ok: false, code: "STALE_INPUT",
      error: expect.stringContaining("Token source"), details: { effect: "none" } });
    expect(ledger).toHaveBeenCalledTimes(4);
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

  async function prepareRecordedSources() {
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
    return { ...workspace, snapshot, receiptIds: receiptIds.sort(), baselineImage: e3Image(workspace) };
  }

  const recordedSourceFixture = generationFixture<Awaited<ReturnType<typeof prepareRecordedSources>>>();

  async function recordedSources() {
    const { root, project, ...inputs } = recordedSourceFixture.restore() ?? recordedSourceFixture.save(await prepareRecordedSources());
    return { workspace: { root, project }, ...inputs };
  }

  it("shares one real resolver, chunk reader and configuration across unchanged artifacts without rebuilding bundles", { timeout: 90_000 }, async () => {
    const { workspace, snapshot, receiptIds, baselineImage: before } = await recordedSources();
    const resolver = vi.spyOn(SourceSelection, "createSourceResolver");
    const reader = vi.spyOn(ChunkParsing, "createChunkReader");
    const parser = vi.spyOn(ChunkParsing, "parseSpecDocument");
    const configuration = vi.spyOn(ConfigurationReads, "readConfiguration");
    const ledger = vi.spyOn(Evidence, "readRecords");
    const artifact = vi.spyOn(ArtifactReads, "inspectRawArtifactFact");
    const readSnapshot = vi.spyOn(SnapshotReads, "readMutationSnapshot");
    const context = vi.spyOn(CodegenContext, "buildGenerationContext");
    const materialize = vi.spyOn(SourceSelection, "materializeSources");
    const input = { project: workspace.project, version: snapshot.version, observed: { snapshot } };
    const expectRealReads = () => {
      expect(ledger.mock.calls.filter(([request]) => request.kind === "generation")).toEqual([
        [{ project: workspace.project, version: E3_VERSION, kind: "generation" }],
      ]);
      expect(artifact.mock.calls).toHaveLength(specs.length);
      for (const { target } of specs) {
        expect(artifact.mock.calls.filter(([project, file]) => project.cwd === workspace.root && file === target))
          .toEqual([[workspace.project, target]]);
      }
    };
    const records = e3Data(await readGenerationRecords(input), "shared observed receipt read");
    expectRealReads();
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
    ledger.mockClear();
    artifact.mockClear();
    const ordinary = e3Data(await readGenerationRecords({ project: workspace.project,
      version: snapshot.version }), "same records without observed input");
    expect(ordinary).toEqual(records);
    expectRealReads();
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
    const { workspace, snapshot, baselineImage: before } = await recordedSources();
    const changed = snapshot;
    const first = specs[0]!;
    if (failure === "missing document") changed.documents = changed.documents.filter((document) => document.file !== first.file);
    if (failure === "changed document bytes") changed.documents.find((document) => document.file === first.file)!.content += "\r\nchanged actual source bytes";
    if (failure === "changed chunk hash") changed.chunks.find((chunk) => chunk.id === first.id)!.source.sha256 = "0".repeat(64);
    if (failure === "duplicate target owner") changed.artifacts.push({ tdd: specs[1]!.file, owner: specs[1]!.id, target: first.target });
    // Intentionally malformed observations must reach the provider's validation
    // boundary directly; hashSnapshot would reject them while building the fixture.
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
      const { workspace, snapshot, baselineImage: before } = await recordedSources();
      let changed = snapshot;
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
      const current = e3Data(await readGenerationRecords({ project: workspace.project,
        version: snapshot.version, observed: { snapshot: changed } }), failure);
      expect(current.check.passed).toBe(false);
      expect(current.check.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "GENERATION_SPEC_CHANGED", file: first.file }),
      ]));
      expect(e3Image(workspace)).toEqual(before);
    });

  it("checks observed scope and full identity while historical reads preserve their original sources", { timeout: 90_000 }, async () => {
    const { workspace, snapshot, receiptIds, baselineImage: before } = await recordedSources();
    const input = { project: workspace.project, version: snapshot.version };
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

describe("unit_generation_receipts | indexed migration retirement", () => {
  it("requires the actual delete receipt and original sources before treating a retired file as absent", { timeout: 180_000 }, async () => {
    const implementation = { ...ordinarySpec, target: "src/retirement-value.cjs" };
    const workspace = await e3InitializeWorking([implementation]);
    const { project, current } = workspace;
    const retired = current.semantic.artifacts.find(({ owner }) => owner !== implementation.id);
    if (retired?.tdd === undefined) throw new Error("The /1 TEST design must own its actual artifact");
    const retiredFile = retired.tdd;
    const retiredPath = path.join(project.cwd, retired.target);
    const originalBytes = "require('node:assert/strict').equal(require('../src/retirement-value.cjs'), 'before');\n";
    const docsRepository = path.dirname(project.docsRoot);
    writeRepositories(project.cwd, { hostUrl: ".", docsUrl: "project-docs", hostBranch: "main", docsBranch: "main" });
    execFileSync("git", ["add", "--", ".meta/repositories.yaml"], { cwd: docsRepository, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "Record fixture repository locations"], { cwd: docsRepository, stdio: "ignore" });
    const writeReceipt = async (owner: { tdd: string } | { owner: string }, content: string) => {
      const prepared = e3Data(await prepareGeneration({ project, ...owner }), "prepare the fixture artifact");
      if (prepared.mode !== "prepare") throw new Error("Expected a live generation delivery");
      const target = path.join(project.cwd, prepared.delivery.record.target);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
      e3Data(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: [prepared.delivery.record.target] }),
        "register the actual write receipt");
    };
    await writeReceipt({ tdd: implementation.file }, "module.exports = 'before';\n");
    await writeReceipt({ tdd: retiredFile }, originalBytes);
    const configuration = e3Data(await Acceptance.readAcceptanceConfiguration({ project }), "read the original TEST bindings");
    const configuredRuns: Acceptance.TestRun[] = configuration.scope.targets.flatMap((target) =>
      target.requiredRuns.map(({ id, testTdd, scenario }) => {
        const file = current.semantic.artifacts.find(({ tdd }) => tdd === testTdd)?.target;
        if (testTdd === undefined || file === undefined) throw new Error("Original TEST run lacks its historical TDD binding");
        return { id, target: target.id, testTdd, scenario, after: [],
          command: { executable: process.execPath, args: [file], cwd: project.cwd } };
      }));
    const plan = e3Data(Acceptance.planAcceptance({ version: E3_VERSION, snapshot: current.semantic, affected: [], existing: [], configuredRuns,
      sources: e3Data(await Acceptance.readAcceptanceSources({ project, version: E3_VERSION, configuredRuns }), "observe original artifact bytes"),
      generation: e3Data(await readGenerationRecords({ project, version: E3_WORKING }), "read original write receipts"),
    }), "plan the original TEST runs");
    e3Data(await Acceptance.configureAcceptance({ project, command: "node", plan }), "register the original TEST runs");
    const confirmed = e3Data(await confirmVersion({ project, version: E3_VERSION, accepted: true }), "confirm the original /1 version");
    expect(confirmed.acceptance).toMatchObject({ ran: true, passed: true });
    e3Data(await mergeVersion({ project, version: E3_VERSION, accepted: true, confirmationToken: confirmed.confirmationToken }),
      "merge the real indexed /1 source");

    const version = { kind: "version", id: "v1.1" } as const;
    const preflight = e3Data(await readMigrationPreflight({ project }), "observe the actual /1 migration source");
    expect(preflight.sourceGraphSchema).toBe("ait-specgraph/1");
    e3Data(await openVersion({ project, version: version.id, migration: { protocol: "spec-migration/1",
      baselineFingerprint: preflight.baselineFingerprint } }), "open the /2 migration");
    const opening = e3Data(await readMutationSnapshot({ project, version }), "read the immutable migration sources").semantic;
    const migration = opening.migration;
    if (migration === undefined) throw new Error("Expected actual migration sources");
    const prdFile = "prd/" + E3_PRD + ".md", fsdFile = "fsd/" + E3_FSD + ".md";
    const fsdScope = { kind: "fsd", file: fsdFile, parent: E3_PRD } as const;
    const tddScope = { kind: "tdd", file: implementation.file, parent: E3_FSD + ":artifact_1" } as const;
    const moduleTest = E3_FSD + ":TEST", unitTest = implementation.id + ":TEST";
    const moduleTarget = "tests/retirement-module.cjs", unitTarget = "tests/retirement-unit.cjs";
    const copiedFile = (file: string) => addGenerationFile(migration.sourceChunks.filter((chunk) => chunk.file === file)
      .sort((left, right) => left.startLine - right.startLine), file);
    const dispositions = (layer: Protocol.Layer): NonNullable<Specs.ChangeSet["migration"]> => ({
      protocol: "spec-migration/1", artifacts: [], auxiliary_files: [],
      chunks: migration.sourceChunks.filter((chunk) => chunk.layer === layer).map((chunk) => ({
        source_id: chunk.id, before_hash: chunk.source.sha256, action: "replace",
        target_ids: chunk.file === retiredFile ? [moduleTest, unitTest] : [chunk.id], reason: "移交已审核的原始职责。",
      })),
    });
    const prd = copiedFile(prdFile);
    prd.migration = dispositions("prd");
    await applyGenerationDesign(project, "prd", { kind: "prd", file: prdFile }, prd);
    await confirmGenerationLayer(project, "prd");
    const fsd = copiedFile(fsdFile);
    const moduleCriterion = fsd.decisions.find((decision) => decision.id === moduleTest);
    if (moduleCriterion?.action !== "add") throw new Error("Expected the source module TEST");
    moduleCriterion.content = moduleCriterion.content.replace("### 对外接口", "```yaml\ntarget_file: " + moduleTarget + "\n```\n\n### 对外接口");
    const moduleCoverage: Specs.TestCoverage = { test: moduleTest, kind: "module", subjects: [tddScope.parent],
      testTdds: [], childTests: [], unitTargets: [], requiredRuns: [{ id: "receipt_module", scenario: null }] };
    fsd.graph.add = [{ src: E3_PRD, dst: E3_FSD, rel: "derives" }];
    fsd.graph.artifactBindings.set = [{ owner: moduleTest, target: moduleTarget }];
    fsd.graph.testCoverage.set = [moduleCoverage];
    fsd.migration = dispositions("fsd");
    await applyGenerationDesign(project, "fsd", fsdScope, fsd);
    await confirmGenerationLayer(project, "fsd");
    const tdd = copiedFile(implementation.file);
    const unitCriterion = tdd.decisions.find((decision) => decision.id === unitTest);
    if (unitCriterion?.action !== "add") throw new Error("Expected the source unit TEST");
    unitCriterion.content += "\n```yaml\ntarget_file: " + unitTarget + "\n```\n";
    tdd.graph.add = [{ src: tddScope.parent, dst: implementation.id, rel: "details" }];
    tdd.graph.artifactBindings.set = [{ owner: implementation.id, target: implementation.target }, { owner: unitTest, target: unitTarget }];
    tdd.graph.testCoverage.set = [{ ...moduleCoverage, unitTargets: [unitTest] }, { test: unitTest, kind: "unit",
      subjects: [implementation.id], testTdds: [], childTests: [], unitTargets: [], requiredRuns: [{ id: "receipt_unit", scenario: null }] }];
    tdd.migration = dispositions("tdd");
    tdd.migration.artifacts = migration.artifacts.filter(({ owner }) => owner !== null).map(({ path: source_path, sha256: before_sha256 }) =>
      source_path === retired.target
        ? { source_path, before_sha256, action: "retire", target_owner_chunk: null, reason: "旧测试文件由独立 TEST 承接。" }
        : { source_path, before_sha256, action: "regenerate", target_owner_chunk: implementation.id, reason: "按当前设计重新生成实现。" });
    await applyGenerationDesign(project, "tdd", tddScope, tdd);
    e3Data(await reopenLayer({ project, layer: "fsd" }), "reopen FSD for the direct unit prerequisite");
    await applyGenerationDesign(project, "fsd", fsdScope, emptyGenerationChanges());
    await confirmGenerationLayer(project, "fsd");
    await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
    await confirmGenerationLayer(project, "tdd");
    await writeReceipt({ owner: implementation.id }, "module.exports = 'after';\n");
    const directTestBytes = "require('node:assert/strict').equal(require('../src/retirement-value.cjs'), 'after');\n";
    await writeReceipt({ owner: moduleTest }, directTestBytes);
    await writeReceipt({ owner: unitTest }, directTestBytes);

    const retirementDesign = e3Data(await readMutationSnapshot({ project, version }), "read the approved retirement owner").semantic;
    expect(generationRecordOwner(retirementDesign, {
      tdd: retiredFile, owner: implementation.id, ownerFile: retiredFile, target: retired.target,
    })).toMatchObject({ ok: false, code: "TARGET_NOT_UNIQUE" });
    expect(generationRecordOwner(retirementDesign, {
      tdd: implementation.file, owner: retired.owner, ownerFile: retiredFile, target: retired.target,
    })).toMatchObject({ ok: false, code: "TARGET_NOT_UNIQUE" });
    const delivery = e3Data(await prepareGeneration({ project, tdd: retiredFile, artifactAction: "delete" }), "prepare the real retirement");
    if (delivery.mode !== "prepare") throw new Error("Expected an actual delete delivery");
    expect(delivery.delivery.record).toMatchObject({ owner: retired.owner, ownerFile: retiredFile, tdd: retiredFile, target: retired.target });
    const request = { project, generationToken: delivery.delivery.token, artifactAction: "delete" as const, changedFiles: [retired.target] };
    expect(await completeGeneration(request)).toMatchObject({ ok: false, code: "GENERATION_INVALID" });
    fs.unlinkSync(retiredPath);
    const missingReceipt = e3Data(await readGenerationRecords({ project, version, mode: "historical", target: retired.target }),
      "read the real delete delivery before any receipt");
    expect(missingReceipt.deliveries).toEqual([delivery.delivery.record]);
    expect(missingReceipt.receipts).toEqual([]);
    const completed = e3Data(await completeGeneration(request), "register the actual absent target");
    if (completed.mode !== "result") throw new Error("Expected an actual delete receipt");
    const receipt = completed.receipt;
    expect(receipt).toMatchObject({ tdd: retiredFile, owner: retired.owner, ownerFile: retiredFile, target: retired.target,
      artifactAction: "delete", artifactState: "absent", beforeArtifactSha256: sha256(originalBytes),
      deliveryId: delivery.delivery.record.id, active: true });
    const loadIndexed = async () => {
      const selected = e3Data(await readMutationSnapshot({ project, version, selection: { files: [], chunks: [] } }),
        "read the actual completed migration index");
      expect(selected.view.documents).toEqual([]);
      return selected.view;
    };
    const indexed = await withoutGenerationSpecReads(project, async () => {
      const view = await loadIndexed();
      expect(view.business.retiring).toEqual([]);
      expect(view.business.retirementBindings).toEqual(expect.arrayContaining([expect.objectContaining({
        obligations: expect.arrayContaining([expect.objectContaining({ owner: retired.owner, target: retired.target })]),
      })]));
      return { view, records: e3Data(await readIndexedAcceptanceGeneration(view), "verify the absent receipt from the index") };
    });
    expect(indexed.result.records.check).toMatchObject({ passed: true, issues: [] });
    expect(indexed.result.records.receipts).toContainEqual(receipt);
    const historical = await withoutGenerationSpecReads(project, () =>
      readGenerationRecords({ project, version, mode: "historical", target: retired.target }));
    const archived = e3Data(historical.result, "read the original deletion records");
    expect(archived.receipts).toEqual([receipt]);
    expect(archived.deliveries).toEqual([delivery.delivery.record]);
    expect(archived.ledger).toEqual(indexed.result.records.ledger);

    fs.writeFileSync(retiredPath, originalBytes);
    const present = await withoutGenerationSpecReads(project, () => readIndexedAcceptanceGeneration(indexed.result.view));
    expect(e3Data(present.result, "reject the recreated retired target").check).toMatchObject({ passed: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: retired.target })]) });
    fs.unlinkSync(retiredPath);
    const originals = e3Data(await readVersionArtifacts({ project, version: version.id }), "read the saved original");
    const original = originals.entries.find(({ target }) => target === retired.target);
    if (original?.state !== "git") throw new Error("Expected the retirement original in the bound code commit");
    expect(original).toMatchObject({ owner: retired.owner, ownerFile: retiredFile, sha256: sha256(originalBytes),
      commit: confirmed.binding.hostCommit, representation: "raw" });
    expect(delivery.delivery.record.beforeRestoreRef).toBe("project-docs/.meta/generation/" + version.id + "/originals.json");
    const beforePath = path.join(project.cwd, delivery.delivery.record.beforeRestoreRef);
    expect(fs.existsSync(path.join(path.dirname(beforePath), "originals", sha256(retired.target) + ".bin"))).toBe(false);
    expect(Buffer.from(e3Data(await readArtifactOriginalBytes(project, version.id, original), "read the committed retirement bytes")))
      .toEqual(Buffer.from(originalBytes));
    const indexBytes = fs.readFileSync(beforePath);
    const changeOriginal = (patch: Partial<typeof original>) => fs.writeFileSync(beforePath,
      JSON.stringify({ ...originals, entries: originals.entries.map(entry => entry === original ? { ...entry, ...patch } : entry) }) + "\n");
    try {
      changeOriginal({ sha256: sha256("different original bytes\n") });
      const changedSource = await withoutGenerationSpecReads(project, () => readIndexedAcceptanceGeneration(indexed.result.view));
      expect(e3Data(changedSource.result, "reject a different saved original").check).toMatchObject({ passed: false,
        issues: expect.arrayContaining([expect.objectContaining({ code: "GENERATION_INVALID", file: retiredFile })]) });
      changeOriginal({ representation: "crlf" });
      const changedBytes = await withoutGenerationSpecReads(project, () => readIndexedAcceptanceGeneration(indexed.result.view));
      expect(changedBytes.result).toMatchObject({ ok: false, code: "SOURCE_INVALID",
        details: { issues: [expect.objectContaining({ file: retired.target })] } });
      expect(fs.existsSync(retiredPath)).toBe(false);
    } finally {
      fs.writeFileSync(beforePath, indexBytes);
    }
    expect(await readGenerationRecords({ project, version, mode: "historical", target: retired.target })).toEqual(historical.result);
    const invalidation = e3Data(proposeGenerationInvalidation({ records: archived, affectedTdds: [retiredFile],
      reason: "Invalidate the original retirement proof" }), "invalidate the actual deletion records");
    await e3Apply([invalidation.writes], "persist the invalidated deletion pair");
    const inactive = await withoutGenerationSpecReads(project, () => readIndexedAcceptanceGeneration(indexed.result.view));
    const rejected = e3Data(inactive.result, "reject an absent target with no valid receipt");
    expect(rejected.check).toMatchObject({ passed: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "GENERATION_INVALID", file: retired.target, chunk: retired.owner })]) });
    expect(rejected.receipts).toContainEqual({ ...receipt, active: false });
    expect(rejected.inheritedRetirements).toBeUndefined();
  });
});

describe("unit_generation_receipts | direct module TEST reuse", () => {
  const ordinaryDesign = generationFixture<E3Workspace>();
  const ordinaryParentDesign = generationFixture<E3Workspace>();
  const unitExecutionParentDesign = generationFixture<E3Workspace>();
  const ordinaryPrd = generationFixture<E3Workspace>();

  const checkDirectModuleReuse = async (scenario: "reviewed-sources" | "leaf-interface" | "named-clause" | "projection-generation" | "root-publication" | "root-contract-format" | "retained-reconfirmation" | "tdd-reopen" | "same-version-tdd-reopen" | "checkout-handoff" | "unit-execution" | "legacy-group-coverage" | "fsd-reopen", historicalOwned = false) => {
    const verifyLeafInterface = scenario === "leaf-interface";
    const projectionGeneration = scenario === "projection-generation";
    const rootPublication = scenario === "root-publication";
    const rootContractFormat = scenario === "root-contract-format";
    const typedContract = projectionGeneration || rootPublication || rootContractFormat;
    const scopedAncestor = scenario === "named-clause";
    const namedClause = scopedAncestor || typedContract;
    const fsdReopen = scenario === "fsd-reopen";
    const hasWidth = (!namedClause || scopedAncestor) && !fsdReopen;
    const checkoutHandoff = scenario === "checkout-handoff";
    const legacyGroups = scenario === "legacy-group-coverage";
    const grouped = scenario === "same-version-tdd-reopen" || legacyGroups;
    const unitExecution = scenario === "unit-execution";
    const lateDiscovery = grouped && !legacyGroups;
    const widthTarget = "src/receipt-width.cjs";
    const runnerTarget = "receipt-runner.cjs";
    const defaultRunner = "node_modules/vitest/vitest.mjs";
    const preferredDefault = "vitest.config.ts";
    const fallbackDefault = "vite.config.ts";
    const alpha = { id: "receipt_leaf_alpha", group: "leaf_alpha", name: "Outer > leaf_alpha | display values > Nested > repeated value" };
    const beta = { id: "receipt_leaf_beta", group: "leaf_beta", name: "Outer > leaf_beta | empty input > handles empty input" };
    const listingPath = unitExecution ? "project-docs/.meta/acceptance/receipt-fixture/executions/listings.jsonl" : "receipt-runner.log";
    const runner = {
      protocol: "ait-test-runner/1" as const,
      file: ["node", "{file}"],
      group: ["node", "receipt-runner.cjs", "group", "{file}", "{groupPattern}"],
      list: ["node", unitExecution ? defaultRunner : runnerTarget, "list", "{file}", ...(lateDiscovery ? ["--config", widthTarget] : [])],
      session: ["node", runnerTarget, "--session", "{file}"],
      ...(unitExecution ? { prepare: { check_fixture: ["node", "--check", "{file}"] } } : {}),
    };
    const { session: _session, ...runnerWithoutSession } = runner;
    // These three scenarios start from the same graph, then sign their own artifacts.
    const designFixture = scenario === "reviewed-sources" || scenario === "retained-reconfirmation" || scenario === "tdd-reopen"
      ? ordinaryDesign : undefined;
    // The two unit-execution cases share the parent design, then bind different provider graphs.
    const parentFixture = namedClause || grouped || checkoutHandoff ? undefined
      : unitExecution ? unitExecutionParentDesign : ordinaryParentDesign;
    const prdFixture = rootContractFormat || grouped || unitExecution || checkoutHandoff ? undefined : ordinaryPrd;
    const confirmedDesign = designFixture?.restore();
    const parentPrepared = confirmedDesign ?? parentFixture?.restore();
    const prdPrepared = parentPrepared ?? prdFixture?.restore();
    const workspace = prdPrepared ?? await initializeManagedGeneration("direct", rootContractFormat ? ({ project }) => {
      writeLocalConfig(project.metaRoot, { generation_receipts: { enforcement: "block" } });
    } : grouped || unitExecution ? ({ root, project }) => {
      const initialRunner = lateDiscovery ? runnerWithoutSession : runner;
      fs.appendFileSync(path.join(project.metaRoot, "config.yaml"), "\nacceptance_runner: " + JSON.stringify(initialRunner) + "\n");
      fs.writeFileSync(path.join(root, runnerTarget), [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const [mode, file, pattern, discoveryConfig] = process.argv.slice(2);',
        'if (!fs.statSync(file).isFile()) process.exit(1);',
        'if (mode === "--session") {',
        '  const { createInterface } = require("node:readline");',
        '  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });',
        '  let chain = Promise.resolve();',
        '  const runSelection = async select => {',
        '    const selected = select === "file" ? null : String(select.group);',
        '    const suites = [], pending = [];',
        '    let executed = 0;',
        '    const defineTests = require(path.resolve(file));',
        '    defineTests({',
        '      describe(name, collect) { suites.push(name); collect(); suites.pop(); },',
        '      it(name, run) {',
        '        const fullName = [...suites, name].join(" ");',
        '        if (selected === null || fullName.split(" ").includes(selected)) { executed++; pending.push(Promise.resolve().then(run)); }',
        '      },',
        '    });',
        '    await Promise.all(pending);',
        '    return executed;',
        '  };',
        '  input.on("line", line => {',
        '    chain = chain.then(async () => {',
        '      const message = JSON.parse(line);',
        '      if (message.type === "cancel") return;',
        '      if (message.type !== "run" || message.file !== file || typeof message.id !== "string") throw new Error("invalid session request");',
        '      process.stdout.write(JSON.stringify({ type: "started", id: message.id, select: message.select }) + "\\n");',
        '      try {',
        '        const count = await runSelection(message.select);',
        '        const passed = count > 0;',
        '        process.stdout.write(JSON.stringify({ type: "result", id: message.id, select: message.select, status: passed ? "passed" : "failed", exitCode: passed ? 0 : 1, signal: null, count, reason: passed ? null : "no selected cases" }) + "\\n");',
        '      } catch (error) {',
        '        const reason = error instanceof Error ? error.message : String(error);',
        '        process.stdout.write(JSON.stringify({ type: "result", id: message.id, select: message.select, status: "failed", exitCode: 1, signal: null, count: 0, reason }) + "\\n");',
        '      }',
        '    }).catch(error => { console.error(error); process.exitCode = 1; });',
        '  });',
        '} else {',
        'if ((mode !== "list" && mode !== "group") || !fs.statSync(file).isFile()) process.exit(1);',
        'if (mode === "list") {',
        '  const log = ' + JSON.stringify(listingPath) + ';',
        '  fs.mkdirSync(path.dirname(log), { recursive: true });',
        '  fs.appendFileSync(log, JSON.stringify({ mode, file }) + "\\n");',
        '  if (fs.existsSync("receipt-inventory.json")) {',
        '    process.stdout.write(fs.readFileSync("receipt-inventory.json", "utf8"));',
        '    process.exit(0);',
        '  }',
        '}',
        'const suites = [], rows = [];',
        'const selected = mode === "group" ? new RegExp(pattern) : null;',
        'let executed = 0;',
        'const defineTests = require(path.resolve(file));',
        'defineTests({',
        '  describe(name, collect) { suites.push(name); collect(); suites.pop(); },',
        '  it(name, run) {',
        '    if (selected === null) rows.push({ name: [...suites, name].join(" > "), file });',
        '    else if (selected.test([...suites, name].join(" "))) { run(); executed++; }',
        '  },',
        '});',
        'if (mode === "list") {',
        '  if (pattern === "--config" && require(path.resolve(discoveryConfig)).extraRegularCase) {',
        '    rows.push({ file, name: "Outer > uncaptured > newly discovered regular case" });',
        '  }',
        '  process.stdout.write(JSON.stringify(rows.reverse()));',
        '}',
        'else if (executed === 0) process.exitCode = 1;',
        '}',
      ].join("\n"));
      if (unitExecution) {
        const executable = path.join(root, defaultRunner);
        fs.mkdirSync(path.dirname(executable), { recursive: true });
        fs.writeFileSync(executable, [
          'import { createRequire } from "node:module";',
          'createRequire(import.meta.url)("../../receipt-runner.cjs");',
        ].join("\n"));
        fs.writeFileSync(path.join(root, fallbackDefault), "export default {};\n");
      }
    } : undefined);
    const { project } = workspace;
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    if (checkoutHandoff) {
      fs.writeFileSync(path.join(workspace.root, ".gitattributes"), "*.cjs text\nsrc/receipt-width.cjs -text\n");
      git(workspace.root, "add", "--", ".gitattributes");
      git(workspace.root, "commit", "-m", "Track text and byte-preserving artifacts");
    }
    const prd = "[PRD]-receipt_reuse", parent = "[FSD]-receipt_reuse", leaf = "[FSD]-receipt_reuse-display";
    const requirementId = prd + ":value";
    const parentDuty = parent + ":display", parentTest = parent + ":TEST";
    const leafDuty = leaf + ":value", widthDuty = leaf + ":width", leafTest = leaf + ":TEST";
    const implementation = "[TDD]-receipt_value", unitTest = implementation + ":TEST";
    const width = "[TDD]-receipt_width", widthTest = width + ":TEST";
    const earlierDependencyOwner = (owner: string | undefined) => historicalOwned && (owner === width || owner === widthTest);
    const widthDesignBody = "Display width uses the input string length.";
    const prdFile = "prd/" + prd + ".md", parentFile = "fsd/" + parent + ".md";
    const leafFile = "fsd/" + leaf + ".md", tddFile = "tdd/" + implementation + ".md";
    const widthFile = "tdd/" + width + ".md";
    const implementationTarget = "src/receipt-value.cjs", unitTarget = "tests/receipt-value-unit.cjs";
    const widthTestTarget = "tests/receipt-width-unit.cjs";
    const leafTarget = "tests/receipt-display-module.cjs", parentTarget = "tests/receipt-root-module.cjs";
    const prdScope = { kind: "prd", file: prdFile } as const;
    const parentScope = { kind: "fsd", file: parentFile, parent: prd } as const;
    const leafScope = { kind: "decompose", file: leafFile, parent: parentDuty, childRoot: leaf } as const;
    const tddScope = { kind: "tdd", file: tddFile, parent: leafDuty } as const;
    const widthScope = { kind: "tdd", file: widthFile, parent: widthDuty } as const;
    const parentBytes = "const { format } = require('../src/receipt-value.cjs'); require('node:assert/strict').deepEqual(['first', 'second'].map(format), ['stage:first', 'stage:second']);\r\n" +
      (rootContractFormat ? "require('node:assert/strict').equal(require('../src/receipt-value.cjs').siblingOnly('雪'), '雪');\r\n" : "");
    const leafBytes = grouped ? [
      'const { equal } = require("node:assert/strict");',
      'const { format } = require("../src/receipt-value.cjs");',
      'function defineTests({ describe, it }) {',
      '  describe("Outer", () => {',
      '    describe("leaf_alpha | display values", () => {',
      '      describe("Nested", () => {',
      '        for (const value of ["leaf", "second"]) it("repeated value", () => equal(format(value), "stage:" + value));',
      '      });',
      '    });',
      '    describe("leaf_beta | empty input", () => {',
      '      it("handles empty input", () => equal(format(""), "stage:"));',
      '    });',
      '  });',
      '}',
      'module.exports = defineTests;',
      'if (require.main === module) defineTests(require("node:test"));',
      '',
    ].join("\r\n") :
      "require('node:assert/strict').equal(require('../src/receipt-value.cjs').format('leaf'), 'stage:leaf');\r\n" +
      (namedClause ? "require('node:assert/strict').throws(() => require('../src/receipt-value.cjs').format(null), TypeError);\r\n" : "") +
      (checkoutHandoff ? "// Mixed endings retained byte-for-byte by the first successor.\n" : "");
    const unitGroups = {
      value: { group: "unit_value", name: "formats a string", check: 'equal(format("test"), "stage:test")' },
      empty: { group: "unit_empty", name: "formats empty input", check: 'equal(format(""), "stage:")' },
      zero: { group: "unit_zero", name: "formats numeric zero", check: 'equal(format(0), "stage:0")' },
    };
    const widthGroup = { group: "width_empty", name: "measures empty input", check: 'equal(width(""), 0)' };
    const groupedUnit = (source: string, cases: Array<{ group: string; name: string; check: string }>) => [
      'const { equal } = require("node:assert/strict");', source,
      'module.exports = ({ describe, it }) => {',
      ...cases.map(({ group, name, check }) =>
        '  describe(' + JSON.stringify(group) + ', () => it(' + JSON.stringify(name) + ', () => ' + check + '));'),
      '};',
      'if (require.main === module) module.exports(require("node:test"));',
      '',
    ].join("\r\n");
    const artifacts = [
      { owner: implementation, ownerFile: tddFile, target: implementationTarget, bytes: namedClause
        ? "exports.format = value => { if (value === null) throw new TypeError('Expected a value'); return 'stage:' + value; };\r\n" +
          "exports.siblingOnly = value => value;\r\n"
        : (verifyLeafInterface
          ? "const { width } = require('./receipt-width.cjs'); exports.format = value => width(String(value)) === 0 ? 'stage:' : 'stage:' + value;\r\n"
          : "exports.format = value => 'stage:' + value;\r\n") +
          (checkoutHandoff ? "// Mixed ending in the original generated implementation.\n" : "") +
          (unitExecution ? "exports.siblingOnly = value => String(value);\r\n" : "") },
      { owner: unitTest, ownerFile: tddFile, target: unitTarget, bytes: unitExecution
        ? groupedUnit('const { format } = require("../src/receipt-value.cjs");', Object.values(unitGroups))
        : "require('node:assert/strict').equal(require('../src/receipt-value.cjs').format(0), 'stage:0');\r\n" },
      ...(!hasWidth ? [] : [
        { owner: width, ownerFile: widthFile, target: widthTarget, bytes: (unitExecution
          ? "const { format } = require('./receipt-value.cjs'); exports.width = value => format(value).length - 'stage:'.length;\r\n"
          : "exports.width = value => value.length;\r\n") +
          (checkoutHandoff ? "// Protected binary byte: \0\r\n" : "") },
        { owner: widthTest, ownerFile: widthFile, target: widthTestTarget,
          bytes: unitExecution ? groupedUnit('const { width } = require("../src/receipt-width.cjs");', [widthGroup])
            : "require('node:assert/strict').equal(require('../src/receipt-width.cjs').width(''), 0);\r\n" },
      ]),
      { owner: leafTest, ownerFile: leafFile, target: leafTarget, bytes: leafBytes },
      { owner: parentTest, ownerFile: parentFile, target: parentTarget, bytes: parentBytes },
    ];
    const coverage = (test: string, kind: Specs.TestCoverage["kind"], subject: string, run: string): Specs.TestCoverage => ({
      test, kind, subjects: [subject], testTdds: [], childTests: [], unitTargets: [], requiredRuns: [{ id: run, scenario: null }],
    });
    const parentCoverage = coverage(parentTest, "module", parentDuty, "receipt_parent");
    const leafCoverage = { ...coverage(leafTest, "module", leafDuty, "receipt_leaf"),
      subjects: hasWidth ? [leafDuty, widthDuty] : [leafDuty] };
    const unitCoverage = coverage(unitTest, "unit", implementation, "receipt_unit");
    const widthCoverage = coverage(widthTest, "unit", width, "receipt_width_unit");
    if (grouped) {
      for (const row of [parentCoverage, unitCoverage, widthCoverage]) {
        row.requiredRuns[0]!.execution = { select: "file" };
      }
      leafCoverage.requiredRuns = [beta, alpha].map(({ id, group }) => ({ id, scenario: null, execution: { select: { group } } }));
    }
    if (unitExecution) {
      parentCoverage.requiredRuns[0]!.execution = { select: "file" };
      leafCoverage.requiredRuns[0]!.execution = { select: "file" };
      unitCoverage.requiredRuns = [
        { ...unitCoverage.requiredRuns[0]!, execution: { select: { group: unitGroups.value.group } } },
        { id: "receipt_unit_empty", scenario: null, execution: { select: { group: unitGroups.empty.group } } },
        { id: "receipt_unit_file", scenario: null, execution: { select: "file" } },
      ];
      widthCoverage.requiredRuns[0]!.execution = { select: { group: widthGroup.group } };
    }
    const leafUnitTargets = [unitTest, widthTest];
    const design = (layer: Protocol.Layer, file: string, root: string,
      bodies: { id: string; title: string; body: string; role: Specs.Chunk["role"] }[]) => {
      const chunks = e3Document(file, E3_WORKING, layer, bodies.map(body => ({ ...body,
        containingChunk: body.role === "root" ? null : root }))).chunks;
      return addGenerationFile(chunks, file);
    };
    const readDesign = async (version: Protocol.VersionRef) =>
      e3Data(await readMutationSnapshot({ project, version }), "read the actual generation sources").semantic;
    async function changeChunk(version: Protocol.VersionRef, layer: Protocol.Layer, scope: GenerationReviewScope,
      id: Protocol.ChunkId, previous: string, replacement: string, changes = emptyGenerationChanges()): Promise<void> {
      const snapshot = await readDesign(version);
      const chunk = snapshot.chunks.find(candidate => candidate.id === id)!;
      const document = snapshot.documents.find(({ file }) => file === scope.file)!;
      const range = document.chunks.find(candidate => candidate.id === id)!;
      expect(chunk.content).toContain(previous);
      changes.decisions.push({ id, action: "modify", before: { file: scope.file, documentSha256: document.sha256, range },
        content: chunk.content.replace(previous, replacement), reason: generationRequest });
      await applyGenerationDesign(project, layer, scope, changes);
    }
    const acceptFsdContractImpact = async (version: Protocol.VersionRef, source: Protocol.ChunkId,
      reviews: ReadonlyArray<{ scope: typeof parentScope | typeof leafScope; targets: readonly Protocol.ChunkId[] }>) => {
      const { history } = e3Data(await readMutationSnapshot({ project, version }), "read the actual FSD contract change batch");
      const batch = history?.batches.at(-1);
      if (batch === undefined || version.kind !== "version") throw new Error("Expected a recorded FSD contract change");
      expect(batch.validation).toMatchObject({ stage: "fsd", pendingAllowed: true });
      expect(batch.changes.decisions.some(({ id }) => id === source) ||
        batch.changes.graph.interfaceExports.set.some(({ boundary }) => boundary === source)).toBe(true);
      const pending = async () => {
        const working = e3Data(await readLayerWorkingState({ project, version: version.id }), "read the FSD contract obligations");
        if (working === null) throw new Error("Expected the current FSD working state");
        return working.state.pending.filter(({ code, field }) => code === "IMPACT_PENDING" && field?.startsWith("contractImpact:"))
          .map(({ file, chunk, field }) => ({ file, chunk, field }));
      };
      const field = `contractImpact:${batch.id}:${source}`;
      const expected = reviews.flatMap(({ scope, targets }) => targets.map(chunk => ({ file: scope.file, chunk, field })));
      const initial = await pending();
      expect(initial).toHaveLength(expected.length);
      expect(initial).toEqual(expect.arrayContaining(expected));
      let remaining = expected;
      for (const { scope, targets } of reviews) {
        const discussion = e3Data(await reviewLayer({ project, layer: "fsd", request: generationRequest, scope }),
          "discuss the recorded FSD contract change for " + scope.file);
        expect(discussion.input.requiredDecisions).toEqual(expect.arrayContaining([...targets]));
        expect(discussion.input.upstreamChanges.filter(change => change.batchId === batch.id && change.source === source))
          .toEqual([expect.objectContaining({ confirmationId: null, batchIds: [batch.id], targetChunks: [...targets].sort() })]);
        const accepted = e3Data(await applyLayerDecision({ project, layer: "fsd", request: generationRequest,
          contextToken: discussion.contextToken, changes: emptyGenerationChanges() }), "accept the scoped FSD contract review");
        expect(accepted).toMatchObject({ changed: [], retained: [] });
        remaining = remaining.filter(item => item.file !== scope.file);
        const actual = await pending();
        expect(actual).toHaveLength(remaining.length);
        expect(actual).toEqual(expect.arrayContaining(remaining));
      }
    };
    const tddCriterion = "1. WHEN 输入零 THEN 单测 SHALL 核对 stage:0。";
    const fsdInterface = "\n\n### 对外接口\n";
    const formatDeclaration = "export function format(value: string): " + (typedContract ? "FormatResult;" : "string;");
    const resultType = "export type FormatResult = " + (projectionGeneration ? "FormatLabel;" : "string;");
    const resultClause = "#### `Display.FormatResult`\n" + resultType + "\nThe formatted stage value." +
      (projectionGeneration ? " 雪 🧪." : "") + "\n\n";
    const issuedProviderType = "export type FormatLabel = string;";
    const issuedProviderClause = "#### `Display.FormatLabel`\n" + issuedProviderType + "\nThe original label.\n";
    const aliasLine = "`export type FormatInput = string;` (Alias: `Display.FormatInput`)";
    const formatContract = "#### `Display.format`\n" + formatDeclaration + "\nReturns the value with the stage prefix.\n" +
      (scopedAncestor ? "\n" + aliasLine + "\nStage prefix notes: 雪 🧪.\n" : "") + "\n";
    const siblingContract = "#### `Display.siblingOnly`\nexport function siblingOnly(value: string): string;\nReturns the input unchanged.";
    const unusedContract = "#### `Display.internalNote`\nInternal diagnostic guidance.";
    const ancestorCommon = "Shared caller rules: preserve input order 雪 🧪.";
    const widthDependencyType = "export type WidthInput = string;";
    const widthDependency = [ancestorCommon, "#### `Display.format`", "export function format(value: WidthInput): string;",
      "#### `Display.WidthInput`", widthDependencyType, siblingContract].join("\n\n");
    const widthDeclaration = "export function width(value: string): number;";
    const ancestorSibling = "#### `Display.width`\n" + widthDeclaration + "\nMeasure the input length.\n\n";
    const ancestorFormat = "Exposes `format` to callers and preserves their input.";
    const ancestorInterface = ancestorCommon + "\n\n" + ancestorSibling +
      "#### `Display.format`\n" + ancestorFormat + "\n";
    if (prdPrepared === undefined) {
      await applyGenerationDesign(project, "prd", prdScope, design("prd", prdFile, prd, [
        { id: prd, role: "root", title: "Receipt reuse", body: "验证制品按独立属主保留。" },
        { id: requirementId, role: "responsibility", title: "Observe actual bytes",
          body: "**用户故事:** 作为维护者，我希望保留相同文件的真实字节。\n\n### 验收标准\n1. WHEN 使用版本前缀 THEN 系统 SHALL 返回完整值。" },
      ]));
      await confirmGenerationLayer(project, "prd");
      prdFixture?.save(workspace);
    }
    if (parentPrepared === undefined) {
      const parentDesign = design("fsd", parentFile, parent, [
        { id: parent, role: "root", title: "Receipt module",
          body: "组合展示。" + fsdInterface + "export function format(value: string): string;" },
        { id: parentDuty, role: "responsibility", title: "Display results",
          body: "子模块提供显示值。" + fsdInterface + (scopedAncestor ? ancestorInterface : namedClause ? "Exposes `format` to callers." +
            (typedContract ? " It returns `FormatResult`." : "") +
            (projectionGeneration ? " Its output uses `FormatLabel`." : "") +
            (rootContractFormat ? " It also exposes `siblingOnly` to callers." : "") : formatDeclaration) },
        { id: parentTest, role: "test", title: "TEST root module",
          body: "1. WHEN 显示两个值 THEN 验收 SHALL 核对值与顺序。" +
            (rootContractFormat ? "\n2. WHEN 回显 Unicode 文本 THEN 验收 SHALL 核对文本不变。" : "") + fsdInterface },
      ]);
      parentDesign.graph.add = [{ src: prd, dst: parent, rel: "derives" }];
      parentDesign.graph.artifactBindings.set = [{ owner: parentTest, target: parentTarget }];
      parentDesign.graph.testCoverage.set = [parentCoverage];
      await applyGenerationDesign(project, "fsd", parentScope, parentDesign);
      parentFixture?.save(workspace);
    }
    if (confirmedDesign === undefined) {
      const leafDesign = design("fsd", leafFile, leaf, [
        { id: leaf, role: "root", title: "Display leaf", body: "生成显示值。" + fsdInterface +
          (projectionGeneration ? issuedProviderClause : historicalOwned ? "Publishes `siblingOnly` from the formatting responsibility." : "") },
        { id: leafDuty, role: "responsibility", title: "Format value",
          body: "拼接阶段前缀。" + fsdInterface + (namedClause
            ? (rootContractFormat ? unusedContract + "\n\n" : "") + formatContract + (typedContract ? resultClause : "") + siblingContract
            : unitExecution ? widthDependency : "") },
        ...(hasWidth ? [{ id: widthDuty, role: "responsibility" as const, title: "Measure width", body: "测量输入宽度。" + fsdInterface +
          (scopedAncestor ? ancestorSibling : verifyLeafInterface ? widthDeclaration : "") }] : []),
        { id: leafTest, role: "test", title: "TEST leaf module",
          body: "1. WHEN 传入 leaf THEN 验收 SHALL 核对 stage:leaf。" + fsdInterface },
      ]);
      leafDesign.graph.add = [{ src: parentDuty, dst: leaf, rel: "decomposes" }];
      if (verifyLeafInterface) {
        leafDesign.graph.add.push({ src: leafDuty, dst: widthDuty, rel: "depends_on" });
        leafDesign.graph.interfaceExports.set = [{ boundary: widthDuty, symbol: "width", definition: widthDuty, implementation: widthDuty }];
        leafDesign.graph.dependencyUses.set = [{ consumer: leafDuty, provider: widthDuty,
          boundaryConsumer: leafDuty, boundaryProvider: widthDuty, symbols: ["width"] }];
      }
      if (unitExecution) {
        leafDesign.graph.add.push({ src: widthDuty, dst: leafDuty, rel: "depends_on" });
        leafDesign.graph.interfaceExports.set = ["format", "WidthInput", "siblingOnly"].map(symbol => ({
          boundary: historicalOwned && symbol === "siblingOnly" ? leaf : leafDuty,
          symbol, definition: leafDuty, implementation: leafDuty,
        }));
        leafDesign.graph.dependencyUses.set = [{ consumer: widthDuty, provider: leafDuty,
          boundaryConsumer: widthDuty, boundaryProvider: leafDuty, symbols: ["format"] }];
      }
      leafDesign.graph.artifactBindings.set = [{ owner: leafTest, target: leafTarget }];
      leafDesign.graph.testCoverage.set = [leafCoverage, { ...parentCoverage, childTests: [leafTest] }];
      await applyGenerationDesign(project, "fsd", leafScope, leafDesign);
      if (namedClause) {
        e3Data(await reopenLayer({ project, layer: "prd" }), "reopen the format requirement");
        await changeChunk(E3_WORKING, "prd", prdScope, requirementId, "系统 SHALL 返回完整值。",
          "系统 SHALL 返回完整值。\n2. WHEN 输入为 null THEN 系统 SHALL 抛出 TypeError。");
        await confirmGenerationLayer(project, "prd");
        const exposure = emptyGenerationChanges();
        const symbols = rootContractFormat ? ["format", "siblingOnly", "FormatResult"] : typedContract ? ["format", "FormatResult"] : ["format"];
        exposure.graph.interfaceExports.set = symbols.map(symbol => ({ boundary: parentDuty, symbol, definition: leafDuty,
          implementation: leafDuty, ...(rootContractFormat && symbol !== "FormatResult" || projectionGeneration && symbol === "format"
            ? { projectPublic: true } : {}) }));
        if (projectionGeneration) exposure.graph.interfaceExports.set.push({ boundary: parentDuty, symbol: "FormatLabel",
          definition: leaf, implementation: leafDuty });
        if (scopedAncestor) exposure.graph.interfaceExports.set.push({ boundary: parentDuty, symbol: "width",
          definition: widthDuty, implementation: widthDuty });
        await changeChunk(E3_WORKING, "fsd", parentScope, parentDuty, "子模块提供显示值。", "子模块提供显示值并拒绝 null 输入。", exposure);
        const leafChanges = emptyGenerationChanges();
        if (projectionGeneration) {
          leafChanges.graph.interfaceExports.set = ["format", "FormatResult"].map(symbol => ({
            boundary: leafDuty, symbol, definition: leafDuty, implementation: leafDuty,
          }));
        }
        if (scopedAncestor) {
          const snapshot = await readDesign(E3_WORKING);
          const document = snapshot.documents.find(({ file }) => file === leafFile)!;
          const widthSource = snapshot.chunks.find(({ id }) => id === widthDuty)!;
          leafChanges.decisions.push({ id: widthDuty, action: "modify",
            before: { file: leafFile, documentSha256: document.sha256, range: document.chunks.find(({ id }) => id === widthDuty)! },
            content: widthSource.content.replace("测量输入宽度。", "测量输入宽度并保留原始长度单位。"), reason: generationRequest });
        }
        await changeChunk(E3_WORKING, "fsd", leafScope, leafDuty, "Returns the value with the stage prefix.",
          "Returns the value with the stage prefix.\nThrows TypeError when the value is null.", leafChanges);
      }
      await confirmGenerationLayer(project, "fsd");
      const tddDesign = design("tdd", tddFile, implementation, [
        { id: implementation, role: "root", title: "Formatting implementation", body: "实现 stage: 前缀。" },
        { id: unitTest, role: "test", title: "TEST format value", body: tddCriterion },
      ]);
      tddDesign.graph.add = [{ src: leafDuty, dst: implementation, rel: "details" }];
      tddDesign.graph.artifactBindings.set = [{ owner: implementation, target: implementationTarget }, { owner: unitTest, target: unitTarget }];
      tddDesign.graph.testCoverage.set = [unitCoverage, { ...leafCoverage, unitTargets: [unitTest] }];
      await applyGenerationDesign(project, "tdd", tddScope, tddDesign);
      if (hasWidth) {
        const widthDesign = design("tdd", widthFile, width, [
          { id: width, role: "root", title: "Width implementation", body: widthDesignBody },
          { id: widthTest, role: "test", title: "TEST measure width", body: "1. WHEN 输入空字符串 THEN 单测 SHALL 核对宽度为零。" },
        ]);
        widthDesign.graph.add = [{ src: widthDuty, dst: width, rel: "details" }];
        widthDesign.graph.artifactBindings.set = [{ owner: width, target: widthTarget }, { owner: widthTest, target: widthTestTarget }];
        widthDesign.graph.testCoverage.set = [widthCoverage, { ...leafCoverage, unitTargets: leafUnitTargets }];
        await applyGenerationDesign(project, "tdd", widthScope, widthDesign);
      }
      e3Data(await reopenLayer({ project, layer: "fsd" }), "reopen FSD for its new unit prerequisite");
      await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
      await applyGenerationDesign(project, "fsd", leafScope, emptyGenerationChanges());
      await confirmGenerationLayer(project, "fsd");
      await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
      if (hasWidth) await applyGenerationDesign(project, "tdd", widthScope, emptyGenerationChanges());
      await confirmGenerationLayer(project, "tdd");
      designFixture?.save(workspace);
    }

    const selectedProvider = async (signatureClosure: boolean, version: Protocol.VersionRef = E3_WORKING,
      observed?: Specs.Snapshot) => {
      const snapshot = observed ?? await readDesign(version);
      const resolver = e3Data(SourceSelection.createSourceResolver({ current: snapshot, signatureClosure }), "read the actual interface projection");
      const sources = e3Data(resolver.resolve({ profile: "generation", owner: leafTest, target: leafFile, prdChanges: [] }),
        "resolve the leaf TEST interface");
      return sources.items.filter(item => item.view === "current" && item.projection === "public-interface" && item.source.chunk === leafDuty);
    };
    const providerProjectionHash = (items: SourceSelection.Item[]) => {
      const projected = items.map(({ roles, source, text }) => JSON.stringify({ file: source.file,
        roles: [...new Set(roles.map(role => role === "type" ? "dependency" : role))].sort(), sha256: sha256(text) }));
      return sha256(JSON.stringify(projected.sort()));
    };
    const providerRangeHash = (items: SourceSelection.Item[]) => sha256(JSON.stringify(items.map(({ roles, source, text, ranges }) =>
      JSON.stringify({ file: source.file, originalSha256: source.sha256, ranges,
        roles: [...new Set(roles.map(role => role === "type" ? "dependency" : role))].sort(), sha256: sha256(text) })).sort()));
    const selectionMarker = "generation-source-selection/1";
    const rangeRecord = (chunk: string, projection: "content" | "public-interface") =>
      "generation-source-ranges:" + JSON.stringify([chunk, projection]);
    const generationClosure = "generation-precise-effective-closure:" + leafTest;
    const isProviderProjection = ({ id, projection }: Evidence.SourceEntry) => id === leafDuty && projection === "public-interface";
    const inventoryPath = path.join(workspace.root, "receipt-inventory.json");
    const listingLog = path.join(workspace.root, listingPath);
    const captureListings = (): { mode: string; file: string }[] => fs.existsSync(listingLog)
      ? fs.readFileSync(listingLog, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    const leafListing = { mode: "list", file: leafTarget };
    const entrypointSources = ({ manifest }: { manifest: Evidence.Manifest }) => manifest.sources.filter(({ id }) =>
      id === "generation-test-cases" || id === "generation-test-entrypoints");
    const alphaCase = { name: alpha.name, file: path.join(workspace.root, leafTarget) };
    const betaCase = { name: beta.name, file: leafTarget };
    const leafCases = [
      { cases: [alpha.name, alpha.name], id: alpha.group },
      { cases: [beta.name], id: beta.group },
    ];
    const expectedCases = sha256(JSON.stringify(leafCases));
    const extraGroup = "leaf_extra";
    const extraTitle = "handles zero [0]";
    const extraCase = { ...betaCase, name: "Outer > " + extraGroup + " | additional input > " + extraTitle };
    const rootProvider = async (version: Protocol.VersionRef, scopedContracts: boolean, observed?: Specs.Snapshot) => {
      const current = observed ?? await readDesign(version);
      const resolver = e3Data(SourceSelection.createSourceResolver({ current, signatureClosure: true, scopedContracts }),
        "open the root TEST's real contract projection");
      const sources = e3Data(resolver.resolve({ profile: "generation", owner: parentTest, target: parentFile, prdChanges: [] }),
        "select the published calls and their signature types");
      return sources.items.filter(item => item.view === "current" && item.projection === "public-interface" && item.source.chunk === leafDuty);
    };
    const providerOwners = [implementation, unitTest];
    const ownsProviderContract = (owner: string | undefined) => owner !== undefined && providerOwners.includes(owner);
    const withIssuedGenerationRules = async <T>(snapshot: Specs.Snapshot, run: () => Promise<T>): Promise<T> => {
      const scoped = e3Data(SourceSelection.historicalScopedEvidenceResolver(snapshot, historicalOwned ? "owned" : undefined),
        "open the issued scoped rule");
      const provider = historicalOwned ? undefined : e3Data(SourceSelection.historicalProviderEvidenceResolver(snapshot), "open the issued provider rule");
      const issuedResolver = (request: SourceSelection.SourcesRequest) => {
        if (request.profile !== "generation") return undefined;
        if (historicalOwned) return earlierDependencyOwner(request.owner) && request.target === widthFile ? scoped : undefined;
        if (request.owner === parentTest && request.target === parentFile) return scoped;
        if (ownsProviderContract(request.owner) && request.target === tddFile) return provider;
        return undefined;
      };
      const resolve = SourceSelection.resolveSources;
      const resolveWithIssuedRule = (input: SourceSelection.ResolveInput | SourceSelection.GenerationReadInput) => {
        if (!("current" in input)) return resolve(input);
        const { current: _current, before: _before, ...request } = input;
        return issuedResolver(request)?.resolve(request) ?? resolve(input);
      };
      const resolveSpy = vi.spyOn(SourceSelection, "resolveSources").mockImplementation(resolveWithIssuedRule as typeof resolve);
      const create = SourceSelection.createSourceResolver;
      const createSpy = vi.spyOn(SourceSelection, "createSourceResolver").mockImplementation(input => {
        const result = create(input);
        if (!result.ok) return result;
        return { ok: true, data: { resolve: request => (issuedResolver(request) ?? result.data).resolve(request) } };
      });
      try {
        return await run();
      } finally {
        createSpy.mockRestore();
        resolveSpy.mockRestore();
      }
    };
    const projectionCapture = projectionGeneration || historicalOwned
      ? e3Data(await readMutationSnapshot({ project, version: E3_WORKING }), "capture the project at historical issuance") : undefined;
    const issuedDesign = projectionCapture?.semantic;
    const issuedPrdChanges = projectionCapture === undefined ? [] : e3Data(
      await readLayerConfirmations({ project, version: E3_VERSION, layer: "prd" }), "read PRD sources at old issuance").flatMap(confirmation => {
      const batches = (projectionCapture.history?.batches ?? []).filter(({ id }) => confirmation.batchIds.includes(id));
      return confirmation.changedChunks.flatMap(chunk => {
        const before = confirmation.before.chunks.find(candidate => candidate.id === chunk) ?? null;
        const after = confirmation.after.chunks.find(candidate => candidate.id === chunk);
        const batchId = [...batches].reverse().find(batch => batch.changes.decisions.some(decision => decision.id === chunk &&
          (decision.action === "add" || decision.action === "modify")))?.id;
        return after?.layer === "prd" && after.source.sha256 !== before?.source.sha256 && batchId !== undefined
          ? [{ chunk, before, after, confirmationId: confirmation.id, batchId }] : [];
      });
    });
    const ownedProviderItems = (items: SourceSelection.Item[]) => items.filter(item =>
      item.source.chunk === leafDuty && item.view === "current" && item.projection === "public-interface");
    let parentToken = "", leafToken = "";
    let pendingConfig: { request: Parameters<typeof completeGeneration>[0]; absolute: string; bytes: string } | undefined;
    const issueOrder = lateDiscovery ? [...artifacts.filter(({ owner }) => owner !== widthTest),
      ...artifacts.filter(({ owner }) => owner === widthTest)] : artifacts;
    for (const { owner, ownerFile, target, bytes } of issueOrder) {
      if (fsdReopen && owner !== leafTest) continue;
      if (issuedDesign !== undefined && (earlierDependencyOwner(owner) || projectionGeneration &&
          (owner === parentTest || ownsProviderContract(owner)))) {
        const snapshot = issuedDesign;
        const request = { profile: "generation" as const, owner, target: ownerFile, prdChanges: [] };
        const historical = e3Data(earlierDependencyOwner(owner) ? SourceSelection.historicalScopedEvidenceResolver(snapshot, "owned")
          : owner === parentTest ? SourceSelection.historicalScopedEvidenceResolver(snapshot)
            : SourceSelection.historicalProviderEvidenceResolver(snapshot), "open the original signing scope");
        const previous = e3Data(historical.resolve(request), "resolve the original scoped design");
        const latest = e3Data(SourceSelection.resolveSources({ ...request, current: snapshot }), "resolve the same design under today's rule");
        if (earlierDependencyOwner(owner)) {
          expect(snapshot.dependencyUses).toContainEqual({ consumer: widthDuty, provider: leafDuty,
            boundaryConsumer: widthDuty, boundaryProvider: leafDuty, symbols: ["format"] });
          expect(snapshot.interfaceExports.filter(({ symbol }) => symbol === "siblingOnly")).toEqual([
            expect.objectContaining({ boundary: leaf, definition: leafDuty, implementation: leafDuty }),
          ]);
          const issued = ownedProviderItems(previous.items), current = ownedProviderItems(latest.items);
          const publicInterface = e3Data(ChunkParsing.readChunk({ snapshot, chunk: leafDuty, projection: "public-interface" }),
            "read the defining responsibility's original public section");
          if (publicInterface.state !== "present") throw new Error("Expected the defining responsibility's public section");
          const originalBytes = Buffer.from(publicInterface.content, "utf8");
          const issuedText = issued.map(({ text }) => text).join("\n");
          const currentText = current.map(({ text }) => text).join("\n");
          for (const text of [issuedText, currentText]) {
            expect(text).toContain(ancestorCommon);
            expect(text).toContain("export function format(value: WidthInput): string;");
            expect(text).toContain(widthDependencyType);
          }
          expect(issuedText).toContain(siblingContract);
          expect(currentText).not.toContain("siblingOnly");
          for (const item of [...issued, ...current]) {
            if (item.ranges === undefined) throw new Error("Expected actual dependency byte ranges");
            expect(item.source).toEqual(publicInterface.source);
            expect(Buffer.concat(item.ranges.map(([start, end]) => originalBytes.subarray(start, end))))
              .toEqual(Buffer.from(item.text, "utf8"));
          }
        } else if (owner === parentTest) {
          const hasNewType = (item: SourceSelection.Item) => item.source.chunk === leaf && item.text.includes(issuedProviderType);
          expect(previous.items.some(hasNewType)).toBe(false);
          const added = latest.items.filter(hasNewType);
          expect(added).toHaveLength(1);
          const original = e3Data(ChunkParsing.readChunk({ snapshot, chunk: leaf, projection: "public-interface" }),
            "read the actual definition of the newly selected type");
          if (original.state !== "present") throw new Error("Expected the current provider's entire public interface");
          expect(added[0]).toMatchObject({ source: original.source, projection: "public-interface", text: original.content });
          const provider = e3Data(ChunkParsing.readChunk({ snapshot, chunk: leafDuty, projection: "public-interface" }),
            "read the original provider of the format and result declarations");
          if (provider.state !== "present") throw new Error("Expected the original provider's public interface");
          const providerBytes = Buffer.from(provider.content, "utf8");
          for (const declaration of [formatDeclaration, resultType]) {
            const locate = (items: SourceSelection.Item[]) => items.find(item => item.source.chunk === leafDuty && item.text.includes(declaration));
            const issued = locate(previous.items);
            const selected = locate(latest.items);
            if (issued?.ranges === undefined) throw new Error("Expected the original provider's UTF-8 range for " + declaration);
            expect(issued.source).toEqual(provider.source);
            expect(selected).toMatchObject({ source: issued.source, ranges: issued.ranges, text: issued.text });
            expect(Buffer.concat(issued.ranges.map(([start, end]) => providerBytes.subarray(start, end))))
              .toEqual(Buffer.from(issued.text, "utf8"));
          }
        } else {
          expect(ownedProviderItems(previous.items).some(({ text }) => text.includes(resultType))).toBe(false);
          const added = ownedProviderItems(latest.items).find(({ text }) => text.includes(resultType));
          const original = e3Data(ChunkParsing.readChunk({ snapshot, chunk: leafDuty, projection: "public-interface" }),
            "read the implementation's actual contract owner");
          if (added?.ranges === undefined || original.state !== "present") throw new Error("Expected the owned declaration's original ranges");
          expect(added.source).toEqual(original.source);
          expect(added.roles).toContain("type");
          const raw = Buffer.from(original.content, "utf8");
          expect(Buffer.concat(added.ranges.map(([start, end]) => raw.subarray(start, end)))).toEqual(Buffer.from(added.text, "utf8"));
          expect(added.text).not.toContain("siblingOnly");
        }
        await withIssuedGenerationRules(snapshot, async () => {
          const testedTarget = owner === unitTest ? implementationTarget : owner === widthTest ? widthTarget : undefined;
          const testedArtifact = testedTarget === undefined ? undefined
            : e3Data(await inspectArtifact({ project, target: testedTarget }), "read the actual tested implementation");
          if (testedArtifact !== undefined) expect(testedArtifact).toMatchObject({ state: "loaded", target: testedTarget });
          const context = e3Data(buildGenerationContext({ snapshot, owner, prdChanges: issuedPrdChanges,
            artifact: { state: "absent", target }, ...(testedArtifact === undefined ? {} : { testedArtifact }) }),
            "build delivery with the original scoped declarations");
          const prepared = e3Data(await planDeliveryRegistration({ snapshot, context }), "plan the original scoped delivery");
          await e3Apply([prepared.writes], "register the original scoped delivery");
          if (owner === parentTest) parentToken = prepared.token;
          const absolute = path.join(workspace.root, target);
          fs.mkdirSync(path.dirname(absolute), { recursive: true });
          fs.writeFileSync(absolute, bytes);
          const receipt = await e3PlanReceipt(workspace, snapshot, prepared.token, { id: owner, file: ownerFile, target, marker: "original projection" });
          const registered = e3Data(await recordGenerationResult({ prepared: receipt }), "sign the original scoped receipt");
          expect(registered).toMatchObject({ owner, ownerFile, target, deliveryId: prepared.record.id,
            artifactAction: "write", artifactSha256: sha256(bytes) });
          if (earlierDependencyOwner(owner)) {
            if (owner === widthTest) expect(prepared.record).not.toHaveProperty("tdd");
            const issuedRange = providerRangeHash(ownedProviderItems(previous.items));
            expect(issuedRange).not.toBe(providerRangeHash(ownedProviderItems(latest.items)));
            for (const { manifest } of [prepared.evidenceRecord, receipt.evidenceRecord]) {
              expect(manifest.sources).toContainEqual(expect.objectContaining({ id: rangeRecord(leafDuty, "public-interface"),
                version: E3_WORKING, sha256: issuedRange }));
            }
          }
        });
        continue;
      }
      const prepare = () => prepareGeneration({ project, version: E3_VERSION, owner, output: "memory", contentMode: "references" });
      let delivered: Awaited<ReturnType<typeof prepare>>;
      if (rootContractFormat && owner === parentTest) {
        const clauses = await rootProvider(E3_WORKING, false);
        expect(clauses).toHaveLength(3);
        expect(clauses.map(({ text }) => text)).toEqual(expect.arrayContaining([
          expect.stringContaining(formatDeclaration), expect.stringContaining("export function siblingOnly"), expect.stringContaining(resultType),
        ]));
        expect(clauses.every(({ ranges }) => ranges === undefined)).toBe(true);
        // The old precise issuer aggregated the actual public declaration bodies by provider.
        const hashes = [...new Set(clauses.map(({ text }) => sha256(text)))].sort();
        const oldProjection = sha256(JSON.stringify(hashes));
        const propose = Evidence.proposeTransition;
        const issuer = vi.spyOn(Evidence, "proposeTransition").mockImplementationOnce(request => propose({ ...request,
          append: request.append.map(record => {
            expect(record.manifest.sources).toEqual(expect.arrayContaining([
              expect.objectContaining({ id: selectionMarker }),
              expect.objectContaining({ id: rangeRecord(leafDuty, "public-interface") }),
            ]));
            const sources = record.manifest.sources.filter(({ id }) => id !== selectionMarker && !id.startsWith("generation-source-ranges:"))
              .map(source => isProviderProjection(source) ? { ...source, sha256: oldProjection } : source);
            return { ...record, manifest: e3Data(Evidence.bindSources({ policyVersion: record.manifest.policyVersion, sources }),
              "issue the original precise root TEST manifest") };
          }),
        }));
        try {
          delivered = await prepare();
          expect(issuer).toHaveBeenCalledTimes(1);
        } finally {
          issuer.mockRestore();
        }
      } else if (projectionGeneration && owner === leafTest) {
        if (issuedDesign === undefined) throw new Error("Expected the actual original issuance snapshot");
        const legacy = (await selectedProvider(false, E3_WORKING, issuedDesign)).map(({ text }) => text);
        expect(legacy).toEqual([expect.stringContaining(resultType)]);
        const precise = await selectedProvider(true, E3_WORKING, issuedDesign);
        expect(precise).toHaveLength(2);
        expect(precise.every(({ ranges }) => ranges !== undefined)).toBe(true);
        const propose = Evidence.proposeTransition;
        // Use a real delivery's identity and storage proposal, replacing only the old projection at issuance.
        const issuer = vi.spyOn(Evidence, "proposeTransition").mockImplementationOnce(request => propose({ ...request,
          append: request.append.map(record => {
            expect(record.manifest.sources).toContainEqual(expect.objectContaining({ id: generationClosure }));
            const sources = record.manifest.sources.filter(source => source.id !== selectionMarker &&
              !source.id.startsWith("generation-source-ranges:")).map(source => source.id === generationClosure
              ? { ...source, id: "generation-effective-closure:" + leafTest }
              : isProviderProjection(source) ? { ...source, sha256: sha256(legacy[0]!) } : source);
            return { ...record, manifest: e3Data(Evidence.bindSources({ policyVersion: record.manifest.policyVersion, sources }), "bind old projection") };
          }),
        }));
        try {
          delivered = await prepare();
          expect(issuer).toHaveBeenCalledTimes(1);
        } finally {
          issuer.mockRestore();
        }
      } else if (scopedAncestor && (owner === implementation || owner === unitTest || owner === leafTest)) {
        const builder = vi.spyOn(CodegenContext, "buildGenerationContext");
        try {
          delivered = await prepare();
          const [call] = builder.mock.calls;
          const built: Protocol.Result<CodegenContext.GenerationContext> | undefined = builder.mock.results[0]?.value;
          if (call === undefined || !("selected" in call[0]) || !built?.ok) {
            throw new Error("Expected the actual owner-selected generation context");
          }
          const selected = call[0].selected as SelectedGenerationView;
          const context = built.data;
          expect(context).toMatchObject({ owner, ownerFile, target });
          if (owner !== leafTest) {
            const ancestor = context.items.find(item => item.source.chunk === parentDuty && item.projection === "full" &&
              item.roles.includes("ancestor"));
            const original = selected.sections.find(item => item.source.chunk === parentDuty);
            if (ancestor?.ranges === undefined || original === undefined) throw new Error("Expected the actual ancestor byte ranges");
            const bytes = Buffer.from(original.content, "utf8");
            expect(ancestor.source).toEqual(original.source);
            expect(Buffer.concat(ancestor.ranges.map(([start, end]) => bytes.subarray(start, end))))
              .toEqual(Buffer.from(ancestor.content, "utf8"));
            expect(ancestor.content).toContain(ancestorCommon);
            expect(ancestor.content).toContain(ancestorFormat);
            expect(ancestor.content).not.toContain(widthDeclaration);
          } else {
            const clause = context.items.find(item => item.source.chunk === leafDuty && item.projection === "public-interface" &&
              item.content.includes(aliasLine));
            if (clause?.ranges?.length !== 1) throw new Error("Expected the actual byte range for the named declaration");
            const [[start, end]] = clause.ranges as [[number, number]];
            const cut = clause.content.indexOf("value: string") + "value:".length;
            expect(cut).toBeGreaterThan(clause.content.indexOf(formatDeclaration));
            const partial = clause.content.slice(0, cut);
            const partialEnd = start + Buffer.byteLength(partial, "utf8");
            expect(partialEnd).toBeLessThan(end);
            const persisted = e3Image(workspace);
            const plan = (claim: typeof context) => planDeliveryRegistration({ context: claim, selected, artifactAction: "write" });
            for (const altered of [
              { ...clause, content: partial, ranges: [[start, partialEnd]] as [[number, number]] },
              { ...clause, ranges: [[start, end + 1]] as [[number, number]] },
            ]) {
              expect(await plan({ ...context, items: context.items.map(item => item === clause ? altered : item) }))
                .toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
            }
            expect(await plan({ ...context, owner: parentTest, ownerFile: parentFile })).toMatchObject({ ok: false,
              code: expect.stringMatching(/^(SOURCE_INVALID|TARGET_NOT_UNIQUE)$/u), details: { effect: "none" } });
            expect(e3Image(workspace)).toEqual(persisted);
          }
        } finally {
          builder.mockRestore();
        }
      } else {
        delivered = await prepare();
      }
      const result = e3Data(delivered, "deliver " + owner);
      if (result.mode !== "prepare") throw new Error("Expected a real direct delivery");
      const { delivery } = result;
      expect(delivery.record).toMatchObject({ owner, ownerFile, target });
      if (owner !== implementation && owner !== width) expect(delivery.record).not.toHaveProperty("tdd");
      const actual = path.join(workspace.root, target);
      fs.mkdirSync(path.dirname(actual), { recursive: true });
      fs.writeFileSync(actual, bytes);
      const resultRequest = { project, generationToken: delivery.token, changedFiles: [target] };
      if (lateDiscovery && owner === width) {
        // This fixture's regulated width artifact also supplies its explicit discovery configuration.
        pendingConfig = { request: resultRequest, absolute: actual, bytes };
        continue;
      }
      if (grouped && !legacyGroups && owner === leafTest) {
        const readHistory = async () => e3Data(await readGenerationRecords({ project, version: E3_WORKING,
          owner, target, mode: "historical" }), "read the selected receipt history");
        const beforeReceipt = await readHistory();
        expect(beforeReceipt.deliveries).toEqual([delivery.record]);
        expect(beforeReceipt.receipts).toEqual([]);
        expect(captureListings()).toEqual([]);
        expect(await completeGeneration(resultRequest)).toMatchObject({ ok: false, code: "GENERATION_INVALID",
          details: { effect: "none", issues: [alpha.id, beta.id].map(field => expect.objectContaining({
            code: "GENERATION_INVALID", file: leafTarget, chunk: leafTest, field,
            message: expect.stringContaining("acceptance_runner.session"),
          })) } });
        expect(captureListings()).toEqual([]);
        expect(await readHistory()).toEqual(beforeReceipt);
        e3Data(await Acceptance.configureAcceptance({ project, runner }), "configure the shared session for the existing delivery");
        expect(await readHistory()).toEqual(beforeReceipt);
        for (const { output, runs, message } of [
          { output: [alphaCase], runs: [beta.id], message: "missing or empty" },
          { output: { groups: [{ id: alpha.group, cases: [] }, { id: beta.group, cases: [beta.name] }] },
            runs: [alpha.id], message: "missing or empty" },
          { output: [alphaCase, { ...betaCase, file: parentTarget }], runs: [alpha.id, beta.id], message: "different file" },
          { output: [{ ...alphaCase, name: "Outer > leaf_alpha | display values > leaf_beta | empty input > repeated value" }],
            runs: [alpha.id, beta.id], message: "matches multiple groups" },
          { output: [{ ...alphaCase, name: "Outer > leaf_alpha appears in the case title" }],
            runs: [alpha.id], message: "outside the suite path" },
          { output: { groups: [{ id: alpha.group, cases: [alpha.name] }, { id: alpha.group, cases: [alpha.name] }] },
            runs: [alpha.id], message: "group is ambiguous" },
          { output: "{invalid JSON", runs: [alpha.id, beta.id], message: "valid JSON" },
        ]) {
          fs.writeFileSync(inventoryPath, typeof output === "string" ? output : JSON.stringify(output));
          const calls = captureListings().length;
          expect(await completeGeneration(resultRequest)).toMatchObject({ ok: false, code: "GENERATION_INVALID",
            details: { effect: "none", issues: runs.map(field => expect.objectContaining({
              file: leafTarget, chunk: leafTest, field, code: "GENERATION_INVALID", message: expect.stringContaining(message),
            })) } });
          expect(captureListings().slice(calls)).toEqual([leafListing]);
        }
        for (const { output, unassigned } of [
          { output: [betaCase, alphaCase, extraCase, alphaCase], unassigned: extraCase.name },
          { output: { groups: [...leafCases, { id: extraGroup, cases: [extraTitle] }] }, unassigned: extraGroup + " > " + extraTitle },
        ]) {
          fs.writeFileSync(inventoryPath, JSON.stringify(output));
          const calls = captureListings().length;
          expect(await completeGeneration(resultRequest)).toMatchObject({ ok: false, code: "GENERATION_INVALID",
            details: { effect: "none", issues: [alpha.id, beta.id].map(field => expect.objectContaining({
              code: "GENERATION_INVALID", file: leafTarget, chunk: leafTest, field,
              message: "TEST list contains unassigned regular cases: " + JSON.stringify(unassigned),
            })) } });
          expect(captureListings().slice(calls)).toEqual([leafListing]);
          expect(await readHistory()).toEqual(beforeReceipt);
        }
        expect(e3Data(await Acceptance.readAcceptanceRecords({ project, version: E3_VERSION }), "read acceptance after refused receipts")
          .evidence).toEqual([]);
        fs.writeFileSync(inventoryPath, JSON.stringify({ groups: [...leafCases].reverse() }));
        fs.writeFileSync(listingLog, "");
      }
      const complete = () => completeGeneration(resultRequest);
      let completed: Awaited<ReturnType<typeof complete>>;
      if (legacyGroups && owner === leafTest) {
        // Issue the previous selection fingerprint through the real ledger writer.
        const legacySelection = sha256(JSON.stringify({ artifact: sha256(bytes), group: runner.group,
          list: ["node", "receipt-runner.cjs", "list", leafTarget], owner, protocol: runner.protocol,
          runs: [alpha, beta].map(({ id, group }) => ({ id, select: { group } })), target }));
        const propose = Evidence.proposeRecord;
        const issuer = vi.spyOn(Evidence, "proposeRecord").mockImplementationOnce(request => {
          const { record } = request;
          expect(record.manifest.sources).toContainEqual(expect.objectContaining({ id: "generation-test-cases", sha256: expectedCases }));
          const sources = record.manifest.sources.map(source => source.id === "generation-test-entrypoints"
            ? { ...source, sha256: legacySelection } : source);
          const manifest = e3Data(Evidence.bindSources({ policyVersion: record.manifest.policyVersion, sources }), "bind the old group proof");
          return propose({ ...request, record: { ...record, manifest } });
        });
        try {
          completed = await complete();
          expect(issuer).toHaveBeenCalledTimes(1);
        } finally {
          issuer.mockRestore();
        }
      } else {
        completed = await complete();
      }
      if (grouped && !legacyGroups && owner === leafTest) fs.unlinkSync(inventoryPath);
      const registered = e3Data(completed, "record " + owner);
      if (registered.mode !== "result") throw new Error("Expected a real direct receipt");
      expect(registered.receipt).toMatchObject({ owner, ownerFile, target, deliveryId: delivery.record.id,
        artifactAction: "write", artifactSha256: sha256(bytes) });
      if (owner === parentTest) parentToken = delivery.token;
      if (owner === leafTest) leafToken = delivery.token;
      if (lateDiscovery && owner === leafTest) {
        if (pendingConfig === undefined) throw new Error("Expected the prepared managed discovery configuration");
        const { request, absolute, bytes: configBytes } = pendingConfig;
        const history = async () => e3Data(await readGenerationRecords({ project, version: E3_WORKING, mode: "historical" }),
          "read the real TEST and configuration records");
        const readLeaf = async () => e3Data(await readGenerationRecords({ project, version: E3_WORKING, owner: leafTest, target: leafTarget }),
          "read the group's current discovery proof");
        const originalTest = await history();
        const testPair = originalTest.ledger.records.filter(({ id }) => id === delivery.record.id || id === registered.receipt.id);
        expect(testPair).toHaveLength(2);
        const extraCase = "Outer > uncaptured > newly discovered regular case";
        fs.writeFileSync(absolute, configBytes + "exports.extraRegularCase = true;\r\n");
        expect(await completeGeneration(request)).toMatchObject({ ok: false, code: "GENERATION_INVALID",
          details: { effect: "none", issues: [alpha.id, beta.id].map(field => expect.objectContaining({
            code: "GENERATION_INVALID", file: leafTarget, chunk: leafTest, field, message: expect.stringContaining(extraCase),
          })) } });
        expect(await history()).toEqual(originalTest);
        expect(captureListings()).toEqual([leafListing, leafListing]);

        const corrected = configBytes + "exports.extraRegularCase = false;\r\n";
        fs.writeFileSync(absolute, corrected);
        expect((await readLeaf()).check.passed).toBe(false);
        const signed = e3Data(await completeGeneration(request), "sign the corrected discovery configuration");
        if (signed.mode !== "result") throw new Error("Expected a configuration receipt");
        expect(signed.receipt).toMatchObject({ owner: width, target: widthTarget, artifactSha256: sha256(corrected) });
        expect(captureListings()).toEqual([leafListing, leafListing, leafListing]);
        const fresh = await readLeaf();
        expect(fresh.check).toMatchObject({ passed: true, issues: [] });
        expect(fresh.receipts).toEqual([registered.receipt]);
        expect(fresh.ledger.records.filter(record => testPair.some(({ id }) => id === record.id))).toEqual(testPair);
        expect(fresh.ledger.records.find(({ id }) => id === signed.receipt.id)?.manifest.sources)
          .toContainEqual(expect.objectContaining({ id: expect.stringMatching(/^generation-test-discovery-refresh\/1:/u), sha256: expectedCases }));
        const { view } = e3Data(await readMutationSnapshot({ project, version: E3_WORKING, selection: { files: [], chunks: [] } }),
          "read the refreshed discovery index");
        const readIndexedLeaf = async () => e3Data(await readIndexedAcceptanceGeneration(view), "verify the same discovery proof in the index");
        const indexed = await readIndexedLeaf();
        expect(indexed.check.issues.filter(({ chunk }) => chunk === leafTest)).toEqual([]);
        expect(indexed.receipts).toContainEqual(registered.receipt);

        for (const contents of [null, corrected + "// later discovery bytes\r\n"]) {
          if (contents === null) fs.unlinkSync(absolute);
          else fs.writeFileSync(absolute, contents);
          try {
            expect((await readIndexedLeaf()).check.issues).toEqual(expect.arrayContaining([alpha.id, beta.id].map(field =>
              expect.objectContaining({ file: leafTarget, chunk: leafTest, field }))));
            expect((await readLeaf()).check.passed).toBe(false);
            expect((await history()).ledger).toEqual(fresh.ledger);
            expect(captureListings()).toEqual([leafListing, leafListing, leafListing]);
          } finally {
            fs.writeFileSync(absolute, corrected);
          }
        }
        const prepared = e3Data(await prepareGeneration({ project, version: E3_VERSION, owner: width, output: "memory" }),
          "prepare to restore the initial discovery inputs for the same-version renewal case");
        if (prepared.mode !== "prepare") throw new Error("Expected a configuration write delivery");
        fs.writeFileSync(absolute, configBytes);
        e3Data(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: [widthTarget] }),
          "sign the original configuration bytes again");
        expect(captureListings()).toEqual([leafListing, leafListing, leafListing]);
      }
    }
    const readOriginal = () => readGenerationRecords({ project, version: E3_WORKING,
      mode: legacyGroups || projectionGeneration ? "historical" : "current" });
    const original = e3Data(historicalOwned && issuedDesign !== undefined
      ? await withIssuedGenerationRules(issuedDesign, readOriginal) : await readOriginal(), "read original direct receipts");
    expect(original.check).toMatchObject({ passed: true, issues: [] });
    const originalListings = lateDiscovery ? [leafListing, leafListing, leafListing] : [leafListing];
    if (grouped) expect(captureListings()).toEqual(originalListings);
    if (fsdReopen) {
      const readRound = async () => {
        const working = e3Data(await readLayerWorkingState({ project, version: E3_VERSION }), "read the active layer evidence");
        if (working === null) throw new Error("Expected the active ordinary version");
        return working.state;
      };
      const before = await readRound();
      const oldTdd = before.acceptedFiles.find(({ file }) => file === tddFile);
      const oldModule = before.acceptedFiles.find(({ file }) => file === leafFile);
      expect(oldTdd).toMatchObject({ batchId: null, retainedEpoch: before.epochs.tdd,
        source: { selection: { file: tddFile, graphSchema: "ait-specgraph/2" } } });
      expect(oldModule).toMatchObject({ batchId: null, retainedEpoch: before.epochs.fsd,
        source: { selection: { file: leafFile, graphSchema: "ait-specgraph/2" } } });
      const [receipt] = original.receipts;
      const receiptRecord = original.ledger.records.find(({ id }) => id === receipt?.id);
      if (oldTdd === undefined || oldModule === undefined || receipt?.artifactAction !== "write" || receiptRecord === undefined) {
        throw new Error("Expected retained discussions and a real module write receipt");
      }
      expect(receipt).toMatchObject({ owner: leafTest, ownerFile: leafFile, target: leafTarget, active: true });
      expect(e3Data(await reopenLayer({ project, layer: "fsd" }), "reopen FSD with no design changes").phase).toBe("fsd-creating");
      expect(await readRound()).toMatchObject({ instanceId: before.instanceId,
        epochs: { ...before.epochs, fsd: before.epochs.fsd + 1, tdd: before.epochs.tdd + 1 },
        historyLength: before.historyLength, historyHead: before.historyHead,
        acceptedFiles: expect.arrayContaining([oldTdd, oldModule]) });
      await confirmGenerationLayer(project, "fsd");
      const afterFsd = await readRound();
      expect(afterFsd).toMatchObject({ historyLength: before.historyLength, historyHead: before.historyHead });
      expect(afterFsd.acceptedFiles.find(({ file }) => file === tddFile)).toEqual(oldTdd);
      expect(afterFsd.acceptedFiles.find(({ file }) => file === leafFile)?.source).toEqual(oldModule.source);

      const selection = { project, version: E3_WORKING, owner: leafTest, target: leafTarget };
      const readHistory = async () => e3Data(await readGenerationRecords({ ...selection, mode: "historical" }), "read module TEST history");
      const beforeRetry = await readHistory();
      const sourcePath = path.join(workspace.root, oldTdd.source.path);
      const unavailable = sourcePath + ".unavailable";
      fs.renameSync(sourcePath, unavailable);
      try {
        expect(await confirmLayer({ project, layer: "tdd" })).toMatchObject({ ok: false, code: "SOURCE_MISSING",
          details: { effect: "none", issues: expect.arrayContaining([expect.objectContaining({ file: oldTdd.source.path })]) } });
        expect(await readHistory()).toEqual(beforeRetry);
      } finally {
        fs.renameSync(unavailable, sourcePath);
      }

      const snapshot = await readDesign(E3_WORKING);
      const planReuses = async (mutationId: string) => e3Data(await planArtifactReuses({ snapshot, mutationId,
        recordedAt: "2026-12-12T12:00:00.000Z" }), "plan from the retained discussions");
      const testPath = path.join(workspace.root, leafTarget);
      const testBytes = fs.readFileSync(testPath);
      fs.appendFileSync(testPath, "// Edited after the original TEST receipt.\r\n");
      try {
        const drifted = await planReuses("receipt-fsd-reopen-drift");
        expect(drifted.records.some(({ owner }) => owner === leafTest)).toBe(false);
        expect(await readHistory()).toEqual(beforeRetry);
      } finally {
        fs.writeFileSync(testPath, testBytes);
      }

      const plan = await planReuses("receipt-fsd-reopen-retained");
      expect(plan.targets).toEqual(expect.arrayContaining([
        { owner: implementation, tdd: tddFile, target: implementationTarget, state: "generate", analysisSource: oldTdd.source },
        { owner: unitTest, tdd: tddFile, target: unitTarget, state: "generate", analysisSource: oldTdd.source },
      ]));
      await confirmGenerationLayer(project, "tdd");
      const afterTdd = await readRound();
      expect(afterTdd).toMatchObject({ historyLength: before.historyLength, historyHead: before.historyHead });
      expect(afterTdd.acceptedFiles.find(({ file }) => file === tddFile)?.source).toEqual(oldTdd.source);
      const current = e3Data(await readGenerationRecords(selection), "verify the confirmed TEST reuse");
      expect(current.check).toMatchObject({ passed: true, issues: [] });
      expect(current.receipts).toEqual([{ ...receipt, active: false }]);
      expect(current.reuses).toEqual([expect.objectContaining({ active: true, owner: leafTest, ownerFile: leafFile,
        target: leafTarget, artifactSha256: sha256(testBytes), source: { version: E3_VERSION, owner: leafTest,
          ownerFile: leafFile, target: leafTarget, designFingerprint: receiptRecord.manifest.fingerprint,
          artifactFingerprint: receipt.artifactSha256 } })]);
      expect(current.ledger.records.find(({ id }) => id === receipt.id)).toEqual(receiptRecord);
      expect(fs.readFileSync(testPath)).toEqual(testBytes);
      expect(await resolveGenerationToken({ project, generationToken: leafToken })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      expect(e3Data(await Acceptance.readAcceptanceRecords({ project, version: E3_VERSION }), "read TEST execution evidence").evidence).toEqual([]);
      const retainedArtifacts = artifacts.filter(({ owner }) => owner === implementation || owner === unitTest);
      for (const { owner, target, bytes } of retainedArtifacts) {
        const prepared = e3Data(await prepareGeneration({ project, version: E3_VERSION, owner, output: "memory" }),
          "deliver the retained TDD for " + owner);
        if (prepared.mode !== "prepare" || prepared.delivery.output !== "memory") throw new Error("Expected a real TDD delivery");
        expect(prepared.delivery.record).toMatchObject({ owner, ownerFile: tddFile, target, version: E3_WORKING });
        const file = path.join(workspace.root, target);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bytes);
        if (owner === implementation) {
          e3Data(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: [target] }),
            "sign the unchanged design's ordinary implementation");
        }
      }
      const ordinarySelection = { project, version: E3_WORKING, tdd: tddFile };
      const signed = e3Data(await readGenerationRecords(ordinarySelection), "read both deliverables before reopening TDD");
      const [signedReceipt] = signed.receipts;
      const signedEvidence = signed.ledger.records.find(({ id }) => id === signedReceipt?.id);
      expect(signed.check).toMatchObject({ passed: true, issues: [] });
      if (signedReceipt?.artifactAction !== "write" || signedEvidence === undefined) throw new Error("Expected one real implementation receipt");
      expect(signed.receipts).toHaveLength(1);
      expect(signedReceipt).toMatchObject({ owner: implementation, target: implementationTarget, active: true });
      const pending = signed.deliveries.find(({ active, owner }) => active && owner === unitTest);
      if (pending === undefined) throw new Error("Expected the prepared but unsigned TEST");
      expect(pending).toMatchObject({ ownerFile: tddFile, target: unitTarget, version: E3_WORKING });

      const confirmedDesign = await readDesign(E3_WORKING);
      expect(e3Data(await reopenLayer({ project, layer: "tdd" }), "reopen only the confirmed TDD").phase).toBe("tdd-creating");
      expect((await readDesign(E3_WORKING)).revision).toBe(confirmedDesign.revision);
      await confirmGenerationLayer(project, "tdd");
      const reopened = e3Data(await readGenerationRecords(ordinarySelection), "verify the retained implementation result");
      expect(reopened.check).toMatchObject({ passed: true, issues: [] });
      expect(reopened.receipts).toEqual([{ ...signedReceipt, active: false }]);
      expect(reopened.deliveries).toContainEqual({ ...pending, active: false });
      expect(reopened.reuses).toEqual([expect.objectContaining({ owner: implementation, ownerFile: tddFile,
        target: implementationTarget, artifactSha256: signedReceipt.artifactSha256, active: true,
        source: expect.objectContaining({ version: E3_VERSION, owner: implementation, target: implementationTarget,
          artifactFingerprint: signedReceipt.artifactSha256, designFingerprint: signedEvidence.manifest.fingerprint }) })]);
      expect(reopened.ledger.records.find(({ id }) => id === signedReceipt.id)).toEqual(signedEvidence);
      const { view } = e3Data(await readMutationSnapshot({ project, version: E3_WORKING, selection: { files: [], chunks: [] } }),
        "capture the reconfirmed ordinary design index");
      const indexed = e3Data(await readIndexedAcceptanceGeneration(view), "check the completed and unsigned targets independently");
      expect(indexed.reuses).toContainEqual(reopened.reuses[0]);
      expect(indexed.check.issues.filter(({ chunk, file }) => chunk === implementation || file === implementationTarget)).toEqual([]);
      expect(indexed.check.issues).toContainEqual(expect.objectContaining({ code: "GENERATION_INVALID", file: unitTarget, chunk: unitTest }));
      expect(indexed.reuses.some(({ owner }) => owner === unitTest)).toBe(false);
      expect(fs.readFileSync(path.join(workspace.root, unitTarget))).toEqual(Buffer.from(retainedArtifacts.find(({ owner }) => owner === unitTest)!.bytes));
      return;
    }
    const parentReceipt = original.receipts.find(({ owner }) => owner === parentTest);
    if (parentReceipt === undefined) throw new Error("Expected the parent's actual write receipt");
    expect(parentReceipt).toMatchObject({ owner: parentTest, ownerFile: parentFile, target: parentTarget,
      artifactAction: "write", artifactSha256: sha256(parentBytes), active: true });
    if (scenario === "named-clause") {
      const snapshot = await readDesign(E3_WORKING);
      expect(snapshot.interfaceExports.filter(({ boundary }) => boundary === parentDuty)).toEqual([
        expect.objectContaining({ symbol: "format", definition: leafDuty }),
        expect.objectContaining({ symbol: "width", definition: widthDuty }),
      ]);
      for (const { owner, id } of original.receipts.filter(item => item.owner === implementation || item.owner === unitTest)) {
        expect(original.ledger.records.find(record => record.id === id)?.manifest.sources, owner)
          .toContainEqual(expect.objectContaining({ id: rangeRecord(parentDuty, "content"), version: E3_WORKING }));
      }
      const provider = e3Data(ChunkParsing.readChunk({ snapshot, chunk: leafDuty, projection: "public-interface" }),
        "read the provider's complete public interface");
      if (provider.state !== "present") throw new Error("Expected both named contracts in the provider");
      const clauses = e3Data(ChunkParsing.readNamedContractSections(provider.content), "locate the two named contracts");
      expect(clauses.map(({ symbol }) => symbol)).toEqual(["Display.format", "Display.siblingOnly"]);
      const body = Buffer.from(provider.content, "utf8");
      const [selectedClause, siblingClause] = clauses.map(({ startByte, endByte }) => body.subarray(startByte, endByte));
      const selectedText = selectedClause!.toString("utf8");
      expect(selectedText).toContain(formatDeclaration);
      expect(selectedText).toContain(aliasLine);
      expect(selectedText).not.toContain("siblingOnly");
      const [selected] = await selectedProvider(true, E3_WORKING, snapshot);
      expect(selected).toMatchObject({ source: provider.source, text: selectedText,
        ranges: [[clauses[0]!.startByte, clauses[0]!.endByte]] });
      const aliases = e3Data(ChunkParsing.readContractOccurrences(selectedText), "read the actual aliased declaration");
      const alias = aliases.find(entry => entry.symbol === "FormatInput" && entry.aliases.includes("Display.FormatInput"));
      if (alias === undefined) throw new Error("Expected the alias in the selected clause");
      expect(Buffer.from(selectedText).subarray(alias.startByte, alias.endByte).toString("utf8")).toContain(aliasLine);
      const receipt = original.receipts.find(({ owner }) => owner === leafTest);
      const records = original.ledger.records.filter(({ id }) => id === receipt?.id || id === receipt?.deliveryId);
      if (receipt?.artifactAction !== "write" || records.length !== 2) throw new Error("Expected actual module receipt and delivery");
      const proof: Evidence.SourceEntry = { kind: "chunk", id: leafDuty, view: "current", projection: "public-interface",
        version: E3_WORKING, state: "loaded", sha256: providerProjectionHash([selected!]) };
      expect(proof.sha256).not.toBe(sha256(provider.content));
      const isProviderProof = ({ id, projection }: Evidence.SourceEntry) => id === leafDuty && projection === "public-interface";
      for (const { manifest } of records) {
        expect(manifest.sources.filter(isProviderProof)).toEqual([proof]);
        expect(manifest.sources).toContainEqual(expect.objectContaining({ id: selectionMarker, kind: "graph", version: E3_WORKING }));
        expect(manifest.sources).toContainEqual(expect.objectContaining({ id: rangeRecord(leafDuty, "public-interface"),
          kind: "graph", projection: "record", version: E3_WORKING, state: "loaded" }));
      }

      const { view } = e3Data(await readMutationSnapshot({ project, version: E3_WORKING, selection: { files: [], chunks: [] } }),
        "capture the confirmed module index");
      const beforeRead = e3Image(workspace);
      const indexed = e3Data(await readIndexedAcceptanceGeneration(view), "verify the selected contract against the indexed provider");
      expect(indexed.check).toMatchObject({ passed: true, issues: [] });
      expect(indexed.receipts).toContainEqual(receipt);

      // Supply inconsistent proofs at the registry's read boundary. Both returned records still agree
      // with each other, so only the independent indexed comparison can reject the changed projection.
      const exportLine = selectedText.indexOf(formatDeclaration);
      const missingLine = selectedText.replace(/^Throws TypeError when the value is null\.\r?\n/mu, "");
      expect(exportLine).toBeGreaterThan(0);
      expect(missingLine).not.toBe(selectedText);
      const withBytes = (text: string): Evidence.SourceEntry => ({ ...proof, sha256: sha256(text) });
      const sharedOwners = [implementation, unitTest];
      const sharedReceiptIds = new Set(original.receipts.filter(({ owner }) => owner !== undefined && sharedOwners.includes(owner))
        .map(({ id }) => id));
      expect(sharedReceiptIds.size).toBe(sharedOwners.length);
      for (const [reason, replacement, issueSource] of [
        ["substituted sibling", withBytes(siblingClause!.toString("utf8")), leafDuty],
        ["missing clause", null, leafDuty],
        ["same clause at another provider", { ...withBytes(selectedText), id: leaf }, leafDuty],
        ["half of the selected clause", withBytes(selectedText.slice(0, exportLine)), leafDuty],
        ["one missing contract line", withBytes(missingLine), leafDuty],
        ["stale signature", withBytes(selectedText.replace("value: string", "value: number")), leafDuty],
        ["whole provider interface", withBytes(provider.content), leafDuty],
      ] as const) {
        const exerciseSharedSelection = reason === "substituted sibling";
        const trackPrdReads = exerciseSharedSelection || reason === "missing clause";
        const confirmationReads = trackPrdReads ? vi.spyOn(VersionReads, "readLayerConfirmations") : undefined;
        const selectedReads = exerciseSharedSelection ? vi.spyOn(SourceSelection, "readGenerationSources") : undefined;
        const bytesRead = trackPrdReads ? vi.spyOn(FileReads, "readBytes") : undefined;
        const registry = vi.spyOn(Evidence, "readRecords").mockResolvedValueOnce({
          ok: true,
          data: { ...original.ledger, records: original.ledger.records.map(record => {
            if (exerciseSharedSelection && sharedReceiptIds.has(record.id)) {
              // Older receipts without an indexed selection proof reconstruct their own sources.
              const sources = record.manifest.sources.filter(({ id }) => id !== "generation-indexed-selection/1");
              expect(sources).toHaveLength(record.manifest.sources.length - 1);
              return { ...record, manifest: e3Data(Evidence.bindSources({ policyVersion: record.manifest.policyVersion, sources }),
                "read the receipt without a recorded indexed selection") };
            }
            if (!records.includes(record)) return record;
            const sources = replacement === null
              ? record.manifest.sources.filter(source => !isProviderProof(source))
              : record.manifest.sources.map(source => isProviderProof(source) ? replacement : source);
            return { ...record, manifest: e3Data(Evidence.bindSources({ policyVersion: record.manifest.policyVersion, sources }), reason) };
          }) },
        });
        try {
          const rejected = e3Data(await readIndexedAcceptanceGeneration(view), reason);
          expect(rejected.check).toMatchObject({ passed: false, issues: expect.arrayContaining([
            expect.objectContaining({ code: "GENERATION_SPEC_CHANGED", file: leafFile, chunk: leafTest,
              message: "Generation source changed: " + issueSource }),
          ]) });
          if (selectedReads !== undefined) {
            expect(rejected.check.issues.filter(({ chunk, file }) => file === tddFile || file === implementationTarget ||
              file === unitTarget || chunk !== undefined && sharedOwners.includes(chunk))).toEqual([]);
            expect(selectedReads.mock.calls.map(([request]) => request.owner).filter(owner => sharedOwners.includes(owner)).sort())
              .toEqual([...sharedOwners].sort());
          }
          if (confirmationReads !== undefined && bytesRead !== undefined) {
            const requests = confirmationReads.mock.calls.map(([request]) => request).filter(({ layer }) => layer === "prd");
            expect(requests).toHaveLength(2);
            expect(requests[0]).toEqual({ project, version: E3_VERSION, layer: "prd", projection: "graph" });
            const graphCall = confirmationReads.mock.calls.findIndex(([request]) => request.layer === "prd");
            const observation = confirmationReads.mock.results[graphCall];
            if (observation?.type !== "return") throw new Error("Expected the actual PRD confirmation graph");
            const graph = e3Data(await observation.value, "read the actual confirmed PRD graph");
            const sources = graph.flatMap(({ id: confirmationId, changedChunks, before, after }) => {
              const sourceIds = changedChunks.filter(id => (id === prd || id === requirementId) && after.chunks.some(next =>
                next.id === id && next.source.sha256 !== before.chunks.find(previous => previous.id === id)?.source.sha256));
              return sourceIds.length === 0 ? [] : [{ confirmationId, sourceIds }];
            });
            expect(sources.flatMap(({ sourceIds }) => sourceIds)).toContain(requirementId);
            expect(requests[1]).toEqual({ project, version: E3_VERSION, layer: "prd", sources });
            expect(bytesRead.mock.calls.filter(([{ path: file, range }]) => file.endsWith("/" + prdFile) && range === undefined))
              .toEqual([]);
          }
        } finally {
          registry.mockRestore();
          bytesRead?.mockRestore();
          selectedReads?.mockRestore();
          confirmationReads?.mockRestore();
        }
      }
      const historical = e3Data(await readGenerationRecords({ project, version: E3_WORKING, owner: leafTest, mode: "historical" }),
        "read the real immutable named-clause proof");
      expect(historical.receipts).toEqual([receipt]);
      expect(historical.ledger.records).toEqual(original.ledger.records);
      expect(e3Image(workspace)).toEqual(beforeRead);

      const leafPath = path.join(workspace.root, leafTarget);
      const oldContract = "Throws TypeError when the value is null.";
      const currentContract = "Throws TypeError when the value is null, before concatenating.";
      e3Data(await reopenLayer({ project, layer: "fsd" }), "reopen the confirmed interface");
      await changeChunk(E3_WORKING, "fsd", leafScope, leafDuty, oldContract, currentContract);
      await acceptFsdContractImpact(E3_WORKING, leafDuty, [{ scope: leafScope, targets: [leafTest] }]);
      await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
      await confirmGenerationLayer(project, "fsd");
      await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
      await applyGenerationDesign(project, "tdd", widthScope, emptyGenerationChanges());
      const currentDesign = await readDesign(E3_WORKING);
      const plan = e3Data(await planArtifactReuses({ snapshot: currentDesign, mutationId: "receipt-reconfirmed-named-clause",
        recordedAt: "2026-12-06T12:00:00.000Z" }), "plan generation with the reconfirmed named source");
      expect(plan.targets?.find(({ owner }) => owner === leafTest)).toMatchObject({ state: "generate", target: leafTarget });
      expect(plan.records.some(({ target }) => target === leafTarget)).toBe(false);
      await confirmGenerationLayer(project, "tdd");
      expect(await resolveGenerationToken({ project, generationToken: leafToken })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      expect(fs.readFileSync(leafPath, "utf8")).toBe(leafBytes);

      const reissued = e3Data(await prepareGeneration({ project, version: E3_VERSION, owner: leafTest, output: "memory",
        contentMode: "references" }), "deliver the current TEST from the reconfirmed clause");
      if (reissued.mode !== "prepare") throw new Error("Expected a new write delivery for the reconfirmed clause");
      const { delivery } = reissued;
      expect(delivery.record).toMatchObject({ owner: leafTest, ownerFile: leafFile, version: E3_WORKING,
        target: leafTarget, beforeArtifactSha256: receipt.artifactSha256 });
      expect(delivery.record.id).not.toBe(receipt.deliveryId);
      const newBytes = Buffer.from(leafBytes + "// Null is rejected before concatenating.\r\n");
      fs.writeFileSync(leafPath, newBytes);
      const completed = e3Data(await completeGeneration({ project, generationToken: delivery.token, changedFiles: [leafTarget] }),
        "record the new TEST bytes");
      if (completed.mode !== "result") throw new Error("Expected a new receipt for the reconfirmed clause");
      expect(completed.receipt).toMatchObject({ deliveryId: delivery.record.id, artifactAction: "write", artifactSha256: sha256(newBytes), active: true });
      const current = e3Data(await readGenerationRecords({ project, version: E3_WORKING, owner: leafTest, target: leafTarget }),
        "verify the current write and preserved history");
      expect(current.check).toMatchObject({ passed: true, issues: [] });
      expect(current.receipts).toEqual(expect.arrayContaining([{ ...receipt, active: false }, completed.receipt]));
      expect(current.receipts).toHaveLength(2);
      for (const originalRecord of records) expect(current.ledger.records.find(({ id }) => id === originalRecord.id)).toEqual(originalRecord);
      const currentSelection = await selectedProvider(true);
      expect(currentSelection.map(({ text }) => text)).toEqual([selectedText.replace(oldContract, currentContract)]);
      const currentProof = { ...proof, sha256: providerProjectionHash(currentSelection) };
      expect(currentProof.sha256).not.toBe(proof.sha256);
      for (const id of [delivery.record.id, completed.receipt.id]) {
        expect(current.ledger.records.find(record => record.id === id)?.manifest.sources.filter(isProviderProof)).toEqual([currentProof]);
      }
      const updated = e3Data(await readMutationSnapshot({ project, version: E3_WORKING, selection: { files: [], chunks: [] } }),
        "capture the reconfirmed TEST index").view;
      const checked = e3Data(await readIndexedAcceptanceGeneration(updated), "verify the reconfirmed TEST source and artifact bytes");
      expect(checked.check.issues.filter(({ file, chunk }) => file === leafFile || file === leafTarget || chunk === leafTest)).toEqual([]);
      expect(checked.receipts).toContainEqual(completed.receipt);
      fs.writeFileSync(leafPath, leafBytes);
      try {
        const drifted = e3Data(await readIndexedAcceptanceGeneration(updated), "reject the old bytes under the new receipt");
        expect(drifted.check.issues).toContainEqual(expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED",
          file: leafTarget, chunk: leafTest }));
        expect(drifted.ledger.records).toEqual(checked.ledger.records);
      } finally {
        fs.writeFileSync(leafPath, newBytes);
      }
      return;
    }

    if (rootContractFormat) {
      if (parentReceipt.artifactAction !== "write") throw new Error("Expected the root TEST's original write");
      const rootTarget = { owner: parentTest, ownerFile: parentFile, target: parentTarget };
      const publicationId = "generation-project-public";
      const originalPair = original.ledger.records.filter(({ id }) => id === parentReceipt.id || id === parentReceipt.deliveryId);
      expect(originalPair).toHaveLength(2);
      const oldReceipt = originalPair.find(({ id }) => id === parentReceipt.id)!;
      const oldProjection = oldReceipt.manifest.sources.find(isProviderProjection);
      const publication = oldReceipt.manifest.sources.find(({ id }) => id === publicationId);
      expect(oldProjection?.sha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(publication).toMatchObject({ kind: "graph", version: E3_WORKING, state: "loaded" });
      for (const { manifest } of originalPair) {
        expect(manifest.sources).toEqual(expect.arrayContaining([oldProjection, publication,
          expect.objectContaining({ id: "generation-precise-effective-closure:" + parentTest }),
        ]));
        expect(manifest.sources.some(({ id }) => id === selectionMarker || id.startsWith("generation-source-ranges:"))).toBe(false);
      }
      const prdConfirmations = e3Data(await readLayerConfirmations({ project, version: E3_VERSION, layer: "prd" }),
        "read the predecessor's actual confirmed PRD amendments");
      const amendment = prdConfirmations.find(record => record.changedChunks.includes(requirementId) &&
        record.after.chunks.some(chunk => chunk.id === requirementId && chunk.content.includes("系统 SHALL 抛出 TypeError。")));
      expect(amendment?.batchIds).toEqual(expect.arrayContaining([expect.stringMatching(/^chg-/u)]));
      const oldLeafItems = await selectedProvider(true);
      expect(oldLeafItems.length).toBeGreaterThan(0);
      expect(oldLeafItems.every(({ text, ranges }) => ranges !== undefined && !text.includes(unusedContract))).toBe(true);
      const runs = ([[unitCoverage, unitTarget], [leafCoverage, leafTarget], [parentCoverage, parentTarget]] as const)
        .map(([row, target]) => ({ id: row.requiredRuns[0]!.id, testChunkId: row.test, after: [], timeoutMs: 10_000,
          command: '"' + process.execPath + '" "' + target + '"' }));
      const confirmFixture = async (version: Protocol.VersionId) => {
        e3Data(await Acceptance.configureAcceptance({ project, command: "node",
          publicPlan: { protocol: "spec-evolution/1", version, runs } }), "configure the three actual TESTs");
        const result = e3Data(await confirmVersion({ project, version, accepted: true }), "confirm real acceptance for " + version);
        expect(result.acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0 });
        return result;
      };
      const confirmed = await confirmFixture(E3_VERSION);
      e3Data(await mergeVersion({ project, version: E3_VERSION, accepted: true, confirmationToken: confirmed.confirmationToken }),
        "merge the old root TEST receipt with its actual delivery and sources");
      const successor = { kind: "version", id: "v1.1" } as const;
      const readHistory = () => readGenerationRecords({ project, version: E3_WORKING, mode: "historical" });
      expect(e3Data(await openVersion({ project, version: successor.id }), "open the successor of the real old receipt").basedOn).toBe(E3_VERSION);
      await applyGenerationDesign(project, "prd", prdScope, emptyGenerationChanges());
      await confirmGenerationLayer(project, "prd");
      await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
      const unselectedAddition = " Additional unselected guidance 雪 🧪.";
      await changeChunk(successor, "fsd", leafScope, leafDuty, unusedContract, unusedContract + unselectedAddition);
      await confirmGenerationLayer(project, "fsd");
      await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
      const successorDesign = await readDesign(successor);
      const shiftedLeafItems = await selectedProvider(true, successor, successorDesign);
      const shift = Buffer.byteLength(unselectedAddition, "utf8");
      const orderedSelection = (items: SourceSelection.Item[], displacement: number) => items.map(({ text, roles, ranges }) => {
        if (ranges === undefined) throw new Error("Expected the selected provider's UTF-8 intervals");
        return { text, roles, ranges: ranges.map(([start, end]) => [start - displacement, end - displacement]) };
      }).sort((left, right) => left.ranges[0]![0]! - right.ranges[0]![0]!);
      expect(orderedSelection(shiftedLeafItems, shift)).toEqual(orderedSelection(oldLeafItems, 0));
      const currentClauses = await rootProvider(successor, true, successorDesign);
      expect(currentClauses.map(({ text }) => text).sort()).toEqual((await rootProvider(E3_WORKING, false)).map(({ text }) => text).sort());
      expect(currentClauses).toHaveLength(3);
      const chunkReader = e3Data(ChunkParsing.createChunkReader({ snapshot: successorDesign }), "open the original provider section");
      const provider = e3Data(chunkReader.read(leafDuty, "public-interface"), "read the provider interface without selecting ranges");
      if (provider.state !== "present") throw new Error("Expected the provider's complete public interface");
      const designBytes = Buffer.from(provider.content, "utf8");
      for (const clause of currentClauses) {
        expect(clause.ranges).toBeDefined();
        expect(Buffer.concat(clause.ranges!.map(([start, end]) => designBytes.subarray(start, end))).toString("utf8"))
          .toBe(clause.text);
      }

      const missingChange = path.join(project.metaRoot, "changes", amendment!.batchIds.at(-1) + ".yaml");
      const saved = fs.readFileSync(missingChange);
      fs.renameSync(missingChange, missingChange + ".unavailable");
      try {
        expect(await confirmLayer({ project, layer: "tdd" })).toMatchObject({ ok: false, code: "SOURCE_MISSING",
          details: { issues: expect.arrayContaining([expect.objectContaining({
            code: "SOURCE_MISSING", file: "project-docs/.meta/changes/" + path.basename(missingChange),
          })]) } });
        const refused = e3Data(await readGenerationRecords({ project, version: successor, mode: "historical" }),
          "read the successor after a missing historical source");
        expect(refused.reuses.some(({ owner }) => owner === parentTest)).toBe(false);
      } finally {
        fs.renameSync(missingChange + ".unavailable", missingChange);
      }
      expect(fs.readFileSync(missingChange)).toEqual(saved);

      await confirmGenerationLayer(project, "tdd");
      const registered = e3Data(await readGenerationRecords({ project, version: successor, mode: "historical" }),
        "read the reuse TDD confirmation wrote to the ledger");
      const reuse = registered.reuses.find(({ owner }) => owner === parentTest);
      expect(reuse).toMatchObject({ ...rootTarget, sourcePath: parentTarget, version: successor.id, active: true,
        beforeSha256: parentReceipt.artifactSha256, artifactSha256: parentReceipt.artifactSha256,
        source: { ...rootTarget, version: E3_VERSION, artifactFingerprint: parentReceipt.artifactSha256,
          designFingerprint: oldReceipt.manifest.fingerprint } });
      const sources = registered.ledger.records.find(({ id }) => id === reuse?.id)!.manifest.sources;
      expect(sources).toEqual(expect.arrayContaining([
        { ...publication, version: successor },
        expect.objectContaining({ id: selectionMarker, version: successor }),
        expect.objectContaining({ id: rangeRecord(leafDuty, "public-interface"), version: successor }),
        expect.objectContaining({ id: leafDuty, projection: "public-interface", sha256: providerProjectionHash(currentClauses) }),
      ]));
      expect(sources.find(isProviderProjection)?.sha256).not.toBe(oldProjection?.sha256);
      const leafWrite = original.receipts.find(({ owner }) => owner === leafTest);
      const leafEvidence = original.ledger.records.find(({ id }) => id === leafWrite?.id);
      const leafReuse = registered.reuses.find(({ owner }) => owner === leafTest);
      if (leafWrite?.artifactAction !== "write" || leafEvidence === undefined || leafReuse === undefined) {
        throw new Error("Expected the leaf TEST's immutable write and current reuse");
      }
      expect(leafReuse).toMatchObject({ owner: leafTest, ownerFile: leafFile, target: leafTarget, active: true,
        beforeSha256: leafWrite.artifactSha256, artifactSha256: leafWrite.artifactSha256,
        source: { version: E3_VERSION, owner: leafTest, ownerFile: leafFile, target: leafTarget,
          designFingerprint: leafEvidence.manifest.fingerprint, artifactFingerprint: leafWrite.artifactSha256 } });
      const leafSources = registered.ledger.records.find(({ id }) => id === leafReuse.id)?.manifest.sources;
      expect(leafSources).toContainEqual(expect.objectContaining({ id: rangeRecord(leafDuty, "public-interface"),
        version: successor, sha256: providerRangeHash(shiftedLeafItems) }));
      expect(leafSources?.some(({ id }) => id === "generation-accepted-analysis")).toBe(false);
      expect(leafEvidence.manifest.sources).toContainEqual(expect.objectContaining({ id: rangeRecord(leafDuty, "public-interface"),
        version: E3_WORKING, sha256: providerRangeHash(oldLeafItems) }));
      expect(fs.readFileSync(path.join(workspace.root, leafTarget))).toEqual(Buffer.from(leafBytes));
      expect(registered.receipts).toEqual([]);
      expect(registered.deliveries).toEqual([]);
      expect(e3Data(await Acceptance.readAcceptanceRecords({ project, version: successor.id }), "read before real TEST execution").evidence).toEqual([]);
      // The public operation behind `codegen verify` runs against this checkout's source.
      const publicVerify = () => executeOperation(workspace.root, "generation.verifyReceipts", { version: successor.id });
      expect(await publicVerify()).toMatchObject({ enforcement: "block", passed: true, findings: [] });
      const { view } = e3Data(await readMutationSnapshot({ project, version: successor, selection: { files: [], chunks: [] } }),
        "read the same index used for final acceptance");
      const read = vi.spyOn(FileReads, "readBytes");
      try {
        expect(e3Data(await readIndexedAcceptanceGeneration(view), "verify both module TESTs against the final index"))
          .toMatchObject({ check: { passed: true, issues: [] }, reuses: expect.arrayContaining([reuse, leafReuse]) });
        const providerReads = read.mock.calls.map(([request]) => request)
          .filter(({ path: file, range }) => file === "project-docs/versions/" + successor.id + "/" + leafFile && range !== undefined);
        const indexedProvider = view.index.chunks.find(({ id }) => id === leafDuty);
        expect(indexedProvider).toBeDefined();
        const providerRange = indexedProvider!.range;
        expect(providerReads.filter(({ range }) => range?.startByte === providerRange.startByte && range?.endByte === providerRange.endByte))
          .toHaveLength(1);
      } finally {
        read.mockRestore();
      }
      await confirmFixture(successor.id);

      e3Data(await reopenLayer({ project, layer: "fsd" }), "reopen the successor to withdraw one published call");
      const scopeChange = emptyGenerationChanges();
      scopeChange.graph.interfaceExports.set.push({ boundary: parentDuty, symbol: "siblingOnly", definition: leafDuty,
        implementation: leafDuty });
      await applyGenerationDesign(project, "fsd", parentScope, scopeChange);
      await acceptFsdContractImpact(successor, parentDuty, [{ scope: parentScope, targets: [parentTest] }]);
      await applyGenerationDesign(project, "fsd", leafScope, emptyGenerationChanges());
      await confirmGenerationLayer(project, "fsd");
      await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
      const plan = e3Data(await planArtifactReuses({ snapshot: await readDesign(successor), mutationId: "scope-change-root-test",
        recordedAt: "2026-12-11T12:00:00.000Z" }), "plan a real change to the published scope");
      expect(plan.targets?.find(({ owner }) => owner === parentTest)).toMatchObject({ target: parentTarget, state: "generate" });
      expect(plan.records.some(({ owner }) => owner === parentTest)).toBe(false);
      await confirmGenerationLayer(project, "tdd");
      expect(await publicVerify()).toMatchObject({ enforcement: "block", passed: false,
        findings: expect.arrayContaining([expect.objectContaining({ owner_chunk_id: parentTest, owner_file: parentFile,
          target_file: parentTarget, code: "GENERATION_RECEIPT_MISSING" })]),
      });
      expect(await confirmVersion({ project, version: successor.id, accepted: true })).toMatchObject({ ok: false,
        code: "GENERATION_INVALID", details: { issues: expect.arrayContaining([
          expect.objectContaining({ code: "GENERATION_INVALID", file: parentTarget, chunk: parentTest }),
        ]) },
      });
      const changed = e3Data(await readGenerationRecords({ project, version: successor, mode: "historical" }),
        "read the original successor reuse after confirming a changed public scope");
      expect(changed.reuses.filter(({ owner }) => owner === parentTest)).toEqual([{ ...reuse, active: false }]);
      expect(e3Data(await readHistory(), "read the immutable old root TEST receipt").ledger.records).toEqual(original.ledger.records);
      expect(fs.readFileSync(path.join(workspace.root, parentTarget))).toEqual(Buffer.from(parentBytes));
      return;
    }

    if (rootPublication) {
      if (parentReceipt.artifactAction !== "write") throw new Error("Expected the original root TEST write receipt");
      const rootTarget = { owner: parentTest, ownerFile: parentFile, target: parentTarget };
      const publicationSource = "generation-project-public";
      const originalRecord = original.ledger.records.find(({ id }) => id === parentReceipt.id);
      if (originalRecord === undefined) throw new Error("Expected the root TEST's original ledger record");
      expect(originalRecord.manifest.sources.some(({ id }) => id === publicationSource)).toBe(false);
      const runs = ([[unitCoverage, unitTarget], [leafCoverage, leafTarget], [parentCoverage, parentTarget]] as const)
        .map(([row, target]) => ({ id: row.requiredRuns[0]!.id, testChunkId: row.test, after: [], timeoutMs: 10_000,
          command: '"' + process.execPath + '" "' + target + '"' }));
      const mergeFixture = async (version: Protocol.VersionId) => {
        e3Data(await Acceptance.configureAcceptance({ project, command: "node",
          publicPlan: { protocol: "spec-evolution/1", version, runs } }), "configure the actual fixture TESTs");
        const result = e3Data(await confirmVersion({ project, version, accepted: true }), "confirm the fixture version");
        expect(result.acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0 });
        e3Data(await mergeVersion({ project, version, accepted: true, confirmationToken: result.confirmationToken }), "merge the fixture version");
      };
      const openSuccessor = async (version: Protocol.VersionId, basedOn: Protocol.VersionId, changes: Specs.ChangeSet) => {
        expect(e3Data(await openVersion({ project, version }), "open the successor of the real root TEST result").basedOn).toBe(basedOn);
        await applyGenerationDesign(project, "prd", prdScope, emptyGenerationChanges());
        await confirmGenerationLayer(project, "prd");
        await applyGenerationDesign(project, "fsd", parentScope, changes);
        if (changes.graph.interfaceExports.set.some(({ projectPublic }) => projectPublic === true)) {
          await acceptFsdContractImpact({ kind: "version", id: version }, parentDuty, [{ scope: parentScope, targets: [parentTest] }]);
        }
        await applyGenerationDesign(project, "fsd", leafScope, emptyGenerationChanges());
        await confirmGenerationLayer(project, "fsd");
        await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
      };
      const readIndexedRoot = async (version: Protocol.VersionRef) => {
        const { view } = e3Data(await readMutationSnapshot({ project, version, selection: { files: [], chunks: [] } }),
          "read the current root TEST index");
        return e3Data(await readIndexedAcceptanceGeneration(view), "verify indexed evidence for the public root TEST");
      };
      const originalDesign = await readDesign(E3_WORKING);
      const originalExport = originalDesign.interfaceExports.find(({ boundary, symbol }) => boundary === parentDuty && symbol === "format");
      if (originalExport === undefined) throw new Error("Expected the original module export");
      expect(originalExport).not.toHaveProperty("projectPublic");
      await mergeFixture(E3_VERSION);
      const published = { kind: "version", id: "v1.1" } as const;
      const publication = emptyGenerationChanges();
      publication.graph.interfaceExports.set.push({ boundary: parentDuty, symbol: "format", definition: leafDuty,
        implementation: leafDuty, projectPublic: true });
      await openSuccessor(published.id, E3_VERSION, publication);
      const snapshot = await readDesign(published);
      expect(snapshot.interfaceExports.find(({ boundary, symbol }) => boundary === parentDuty && symbol === "format"))
        .toEqual({ ...originalExport, definition: leafDuty, projectPublic: true });
      const rootPath = path.join(workspace.root, parentTarget);
      expect(fs.readFileSync(rootPath)).toEqual(Buffer.from(parentBytes));
      const plan = e3Data(await planArtifactReuses({ snapshot, mutationId: "receipt-project-public-change",
        recordedAt: "2026-12-09T12:00:00.000Z" }), "plan after accepting the new project-public interface");
      expect(plan.targets?.find(({ owner }) => owner === parentTest)).toMatchObject({ state: "generate", target: parentTarget });
      expect(plan.records.map(({ owner }) => owner).sort()).toEqual([implementation, unitTest, leafTest].sort());
      await confirmGenerationLayer(project, "tdd");
      const missing = await readIndexedRoot(published);
      expect(missing.check).toMatchObject({ passed: false, issues: expect.arrayContaining([
        expect.objectContaining({ code: "GENERATION_INVALID", file: parentTarget, chunk: parentTest }),
      ]) });
      expect(missing.reuses.some(({ owner }) => owner === parentTest)).toBe(false);
      expect(missing.receipts.some(({ owner }) => owner === parentTest)).toBe(false);
      expect(await resolveGenerationToken({ project, generationToken: parentToken })).toMatchObject({ ok: false, code: "STALE_INPUT" });

      const prepared = e3Data(await prepareGeneration({ project, version: published.id, owner: parentTest, output: "memory" }),
        "deliver the newly published operation to the root TEST");
      if (prepared.mode !== "prepare" || prepared.delivery.output !== "memory") throw new Error("Expected the current root TEST delivery");
      expect(prepared.delivery.record).toMatchObject({ ...rootTarget, beforeArtifactSha256: parentReceipt.artifactSha256 });
      expect(prepared.delivery.content).toContain(formatDeclaration);
      expect(prepared.delivery.content).toContain(resultType);
      expect(prepared.delivery.content).not.toContain("siblingOnly");
      const currentBytes = parentBytes + "require('node:assert/strict').throws(() => format(null), TypeError);\r\n";
      fs.writeFileSync(rootPath, currentBytes);
      const completed = e3Data(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: [parentTarget] }),
        "record the root TEST for the reviewed public interface");
      if (completed.mode !== "result" || completed.receipt.artifactAction !== "write") throw new Error("Expected the new root TEST receipt");
      const receipt = completed.receipt;
      expect(receipt).toMatchObject({ ...rootTarget, artifactSha256: sha256(currentBytes), deliveryId: prepared.delivery.record.id });
      const current = await readIndexedRoot(published);
      expect(current.check).toMatchObject({ passed: true, issues: [] });
      expect(current.receipts).toContainEqual(receipt);
      const receiptRecord = current.ledger.records.find(({ id }) => id === receipt.id);
      const publicSource = receiptRecord?.manifest.sources.find(({ id }) => id === publicationSource);
      if (receiptRecord === undefined || publicSource === undefined) throw new Error("Expected the reviewed public interface in the new receipt");
      expect(publicSource).toMatchObject({ kind: "graph", view: "current", projection: "record", version: published });
      expect(receiptRecord.manifest.sources).toContainEqual(expect.objectContaining({ id: leafDuty, projection: "public-interface" }));

      await mergeFixture(published.id);
      const unchanged = { kind: "version", id: "v1.2" } as const;
      await openSuccessor(unchanged.id, published.id, emptyGenerationChanges());
      await confirmGenerationLayer(project, "tdd");
      const inherited = await readIndexedRoot(unchanged);
      expect(inherited.check).toMatchObject({ passed: true, issues: [] });
      expect(inherited.receipts).toEqual([]);
      const reused = inherited.reuses.find(({ owner }) => owner === parentTest);
      expect(reused).toMatchObject({ ...rootTarget, artifactSha256: receipt.artifactSha256,
        source: { ...rootTarget, version: published.id, designFingerprint: receiptRecord.manifest.fingerprint,
          artifactFingerprint: receipt.artifactSha256 } });
      expect(inherited.ledger.records.find(({ id }) => id === reused?.id)?.manifest.sources)
        .toContainEqual({ ...publicSource, version: unchanged });
      expect(e3Data(await readGenerationRecords({ project, version: unchanged, owner: parentTest, target: parentTarget }),
        "verify the current root TEST through the complete reader")).toMatchObject({ check: { passed: true, issues: [] }, reuses: [reused] });
      const historical = e3Data(await readGenerationRecords({ project, version: E3_WORKING, owner: parentTest,
        target: parentTarget, mode: "historical" }), "read the unmarked predecessor after the public interface change");
      expect(historical.receipts).toEqual([parentReceipt]);
      expect(historical.ledger.records).toEqual(original.ledger.records);
      expect(fs.readFileSync(rootPath)).toEqual(Buffer.from(currentBytes));
      return;
    }

    if (projectionGeneration) {
      const moduleReceipt = original.receipts.find(({ owner }) => owner === leafTest);
      if (moduleReceipt?.artifactAction !== "write") throw new Error("Expected the original module receipt");
      const historicalPair = original.ledger.records.filter(({ id }) => id === moduleReceipt.id || id === moduleReceipt.deliveryId);
      expect(historicalPair).toHaveLength(2);
      for (const { manifest } of historicalPair) {
        expect(manifest.sources).toContainEqual(expect.objectContaining({ id: "generation-effective-closure:" + leafTest }));
        expect(manifest.sources.some(source => source.id === selectionMarker ||
          source.id === rangeRecord(leafDuty, "public-interface"))).toBe(false);
      }
      const rootPair = original.ledger.records.filter(({ id }) => id === parentReceipt.id || id === parentReceipt.deliveryId);
      expect(rootPair).toHaveLength(2);
      for (const { manifest } of rootPair) {
        expect(manifest.sources).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: "generation-precise-effective-closure:" + parentTest }),
          expect.objectContaining({ id: selectionMarker }),
          expect.objectContaining({ id: rangeRecord(leafDuty, "public-interface") }),
        ]));
        expect(manifest.sources.some(({ kind, id, projection }) => kind === "chunk" && id === leaf &&
          projection === "public-interface")).toBe(false);
      }
      const providerReceipts = artifacts.filter(({ owner }) => ownsProviderContract(owner)).map(spec => {
        const receipt = original.receipts.find(({ owner }) => owner === spec.owner);
        const evidence = original.ledger.records.find(({ id }) => id === receipt?.id);
        const delivery = original.ledger.records.find(({ id }) => id === receipt?.deliveryId);
        if (receipt?.artifactAction !== "write" || evidence === undefined || delivery === undefined) {
          throw new Error("Expected the signed provider receipt and delivery for " + spec.owner);
        }
        expect(receipt).toMatchObject({ version: E3_WORKING, owner: spec.owner, ownerFile: spec.ownerFile,
          target: spec.target, artifactSha256: sha256(spec.bytes), active: true });
        for (const { manifest } of [delivery, evidence]) {
          expect(manifest.sources).toContainEqual(expect.objectContaining({ id: selectionMarker, version: E3_WORKING }));
          expect(manifest.sources).toContainEqual(expect.objectContaining({ kind: "chunk", id: leafDuty,
            projection: "content", version: E3_WORKING }));
          if (spec.owner === unitTest) expect(manifest.sources).toContainEqual({ kind: "artifact", id: implementationTarget,
            view: "current", projection: "raw", version: E3_WORKING, state: "loaded",
            sha256: sha256(fs.readFileSync(path.join(workspace.root, implementationTarget))) });
          expect(manifest.sources.some(isProviderProjection)).toBe(false);
        }
        return { ...spec, receipt, evidence };
      });
      expect(providerReceipts).toHaveLength(2);
      if (issuedDesign === undefined) throw new Error("Expected the actual original issuance snapshot");
      const indexed = async (version: Protocol.VersionRef) => {
        const { view } = e3Data(await readMutationSnapshot({ project, version, selection: { files: [], chunks: [] } }), "capture the mixed projection index");
        return e3Data(await readIndexedAcceptanceGeneration(view), "verify the indexed projections");
      };
      await withIssuedGenerationRules(issuedDesign, async () => {
        expect(await indexed(E3_WORKING)).toMatchObject({ check: { passed: true, issues: [] }, receipts: original.receipts });
      });
      const runs = ([[unitCoverage, unitTarget], [leafCoverage, leafTarget], [parentCoverage, parentTarget]] as const)
        .map(([row, target]) => ({ id: row.requiredRuns[0]!.id, testChunkId: row.test, after: [], timeoutMs: 10_000,
          command: '"' + process.execPath + '" "' + target + '"' }));
      await withIssuedGenerationRules(issuedDesign, async () => {
        const configuration = e3Data(await Acceptance.configureAcceptance({ project, command: "node",
          publicPlan: { protocol: "spec-evolution/1", version: E3_VERSION, runs } }), "configure the predecessor's actual TESTs");
        expect(configuration.check.passed).toBe(true);
        const confirmed = e3Data(await confirmVersion({ project, version: E3_VERSION, accepted: true }), "confirm mixed evidence in its own version");
        expect(confirmed.acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0 });
        e3Data(await mergeVersion({ project, version: E3_VERSION, accepted: true, confirmationToken: confirmed.confirmationToken }), "merge the mixed evidence");
      });

      const successor = { kind: "version", id: "v1.1" } as const;
      expect(e3Data(await openVersion({ project, version: successor.id }), "open the successor of the mixed ledger").basedOn).toBe(E3_VERSION);
      await applyGenerationDesign(project, "prd", prdScope, emptyGenerationChanges());
      await confirmGenerationLayer(project, "prd");
      await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
      await changeChunk(successor, "fsd", leafScope, leafDuty, "Returns the input unchanged.",
        "Returns the original input for the independently used sibling operation.");
      await confirmGenerationLayer(project, "fsd");
      await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
      const successorDesign = await readDesign(successor);
      const signedRange = rangeRecord(leafDuty, "public-interface");
      const wrongRange = sha256("different original provider interval");
      const damagedLedger = { ...original.ledger, records: original.ledger.records.map(record => {
        let sources = record.manifest.sources;
        if (rootPair.some(({ id }) => id === record.id)) {
          sources = sources.map(entry => entry.id === signedRange ? { ...entry, sha256: wrongRange } : entry);
        } else if (providerReceipts.some(({ receipt }) => record.id === receipt.id || record.id === receipt.deliveryId)) {
          const claimedRange: Evidence.SourceEntry = { kind: "graph", view: "current", projection: "record",
            id: signedRange, version: E3_WORKING, state: "loaded", sha256: wrongRange };
          sources = [...sources, claimedRange];
        } else return record;
        return { ...record, manifest: e3Data(Evidence.bindSources({ policyVersion: record.manifest.policyVersion, sources }),
          "bind matching delivery and receipt with an incorrect original range") };
      }) };
      const readLedger = Evidence.readRecords;
      const damaged = vi.spyOn(Evidence, "readRecords").mockImplementation(request => request.kind === "generation" && request.version === E3_VERSION
        ? Promise.resolve({ ok: true, data: damagedLedger }) : readLedger(request));
      try {
        const plan = e3Data(await planArtifactReuses({ snapshot: successorDesign, mutationId: "receipt-old-range-mismatch",
          recordedAt: "2026-12-12T12:00:00.000Z" }), "reject approval with an incorrect original range");
        expect(plan.records.some(({ owner }) => owner === parentTest)).toBe(false);
        expect(plan.targets?.find(({ owner }) => owner === parentTest)).toMatchObject({ target: parentTarget,
          issue: expect.objectContaining({ file: parentFile }) });
        for (const { owner, target } of providerReceipts) {
          expect(plan.records.some(item => item.owner === owner)).toBe(false);
          const proposed = plan.targets?.find(item => item.owner === owner);
          expect(proposed).toMatchObject({ owner, target });
          expect(proposed?.state).not.toBe("reuse");
        }
        expect(plan.writes.changes).toEqual([]);
      } finally {
        damaged.mockRestore();
      }
      await confirmGenerationLayer(project, "tdd");
      expect((await selectedProvider(true, successor, successorDesign)).map(({ text }) => text).sort())
        .toEqual((await selectedProvider(true, E3_WORKING, issuedDesign)).map(({ text }) => text).sort());
      const lifecycleInputs = [E3_VERSION, successor.id].map(version => {
        const file = path.join(project.metaRoot, "spec-lifecycle", version + ".json");
        return { version, file, bytes: fs.readFileSync(file) };
      });
      const readSuccessorRecords = async () => {
        const ledger = vi.spyOn(Evidence, "readRecords");
        const historicalSources = vi.spyOn(VersionReads, "readFinalAcceptanceSources");
        const physicalReads = vi.spyOn(fs.promises, "readFile");
        // These real version readers consume the working state. Separate graph observations
        // also decode the parentless opening's marker from the same original bytes.
        const lifecycleScope = new AsyncLocalStorage<Protocol.VersionId>();
        const readRound = VersionReads.readLayerRound;
        const roundReader = vi.spyOn(VersionReads, "readLayerRound").mockImplementation(input =>
          lifecycleScope.run(input.version, () => readRound(input)));
        const readSemanticObservation = VersionReads.readLayerSemanticObservation;
        const semanticReader = vi.spyOn(VersionReads, "readLayerSemanticObservation").mockImplementation(input =>
          lifecycleScope.run(input.version, () => readSemanticObservation(input)));
        const decodeRecord = Yaml.decodeRecord;
        const decodedVersions: string[] = [];
        const lifecycleDecoder = vi.spyOn(Yaml, "decodeRecord").mockImplementation(request => {
          const input = lifecycleInputs.find(({ version }) => version === lifecycleScope.getStore());
          if (request.format === "json" && input?.bytes.equals(request.bytes)) decodedVersions.push(input.version);
          return decodeRecord(request);
        });
        try {
          const records = e3Data(await readGenerationRecords({ project, version: successor }),
            "verify the successor's full generation sources");
          expect(ledger.mock.calls.filter(([request]) => request.kind === "generation")
            .map(([request]) => [request.project.cwd, request.version])).toEqual([
            [project.cwd, successor.id], [project.cwd, E3_VERSION],
          ]);
          expect(historicalSources.mock.calls).toEqual([[{ project, version: E3_VERSION }]]);
          expect(decodedVersions.sort()).toEqual([E3_VERSION, successor.id].sort());
          const currentLifecycle = lifecycleInputs.find(({ version }) => version === successor.id)!;
          expect(physicalReads.mock.calls.filter(([file]) => file === currentLifecycle.file)).toHaveLength(1);
          return records;
        } finally {
          lifecycleDecoder.mockRestore();
          semanticReader.mockRestore();
          roundReader.mockRestore();
          physicalReads.mockRestore();
          historicalSources.mockRestore();
          ledger.mockRestore();
        }
      };
      const full = await readSuccessorRecords();
      expect(full.check).toMatchObject({ passed: true, issues: [] });
      expect(full.reuses.find(({ owner }) => owner === parentTest)).toMatchObject({ target: parentTarget,
        source: { version: E3_VERSION, owner: parentTest, restoredScopedDesign: expect.stringMatching(/^[a-f0-9]{64}$/u) } });
      expect(full.deliveries).toEqual([]);
      expect(full.receipts).toEqual([]);
      for (const { owner, ownerFile, target, bytes, receipt, evidence } of providerReceipts) {
        const providerItems = (snapshot: Specs.Snapshot) => ownedProviderItems(e3Data(SourceSelection.resolveSources({
          current: snapshot, profile: "generation", owner, target: ownerFile, prdChanges: [],
        }), "read the actual provider contract for " + owner).items);
        const selected = providerItems(successorDesign);
        expect(selected.map(({ text, roles }) => ({ text, roles }))).toEqual(
          providerItems(issuedDesign).map(({ text, roles }) => ({ text, roles })));
        expect(selected.some(({ text }) => text.includes(resultType))).toBe(true);
        const reuse = full.reuses.find(item => item.owner === owner);
        expect(reuse).toMatchObject({ owner, ownerFile, target, version: successor.id, active: true,
          beforeSha256: receipt.artifactSha256, artifactSha256: receipt.artifactSha256,
          source: { owner, ownerFile, target, version: E3_VERSION, designFingerprint: evidence.manifest.fingerprint,
            artifactFingerprint: receipt.artifactSha256, restoredScopedDesign: expect.stringMatching(/^[a-f0-9]{64}$/u) } });
        expect(full.ledger.records.find(({ id }) => id === reuse?.id)?.manifest.sources).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: "chunk", id: leafDuty, projection: "public-interface", version: successor,
            sha256: providerProjectionHash(selected) }),
          expect.objectContaining({ id: signedRange, version: successor, sha256: providerRangeHash(selected) }),
        ]));
        expect(fs.readFileSync(path.join(workspace.root, target))).toEqual(Buffer.from(bytes));
      }
      const inherited = full.reuses.find(({ owner }) => owner === leafTest);
      expect(inherited).toMatchObject({ version: successor.id, owner: leafTest, target: leafTarget, artifactSha256: moduleReceipt.artifactSha256,
        source: { version: E3_VERSION, owner: leafTest, target: leafTarget, artifactFingerprint: moduleReceipt.artifactSha256,
          designFingerprint: historicalPair.find(({ id }) => id === moduleReceipt.id)?.manifest.fingerprint } });
      expect(full.ledger.records.find(({ id }) => id === inherited?.id)?.manifest.sources).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: generationClosure }),
        expect.objectContaining({ id: selectionMarker, version: successor }),
        expect.objectContaining({ id: rangeRecord(leafDuty, "public-interface"), version: successor }),
      ]));
      expect(await indexed(successor)).toMatchObject({ check: { passed: true, issues: [] }, reuses: full.reuses });
      expect(e3Data(await verifyGeneration({ project, version: successor, snapshot: await readDesign(successor), changedFiles: [] }),
        "verify the actual merged origin through the receipt gate")).toMatchObject({ passed: true, issues: [] });
      const moduleFile = path.join(workspace.root, leafTarget);
      const originalBytes = fs.readFileSync(moduleFile);
      const unitPath = path.join(workspace.root, unitTarget);
      const originalUnitBytes = fs.readFileSync(unitPath);
      fs.appendFileSync(moduleFile, "// Different TEST bytes.\r\n");
      fs.appendFileSync(unitPath, "// Different unit TEST bytes.\r\n");
      try {
        const drifted = await indexed(successor);
        expect(drifted.check).toMatchObject({ passed: false, issues: expect.arrayContaining([
          expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: leafTarget, chunk: leafTest }),
          expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: unitTarget, chunk: unitTest }),
        ]) });
        const currentDrift = await readSuccessorRecords();
        expect(currentDrift.check).toMatchObject({ passed: false, issues: expect.arrayContaining([
          expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: leafTarget }),
          expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: unitTarget }),
        ]) });
        expect(currentDrift.check.issues.some(({ file }) => file === parentFile || file === parentTarget)).toBe(false);
        expect(currentDrift.ledger).toEqual(full.ledger);
      } finally {
        fs.writeFileSync(moduleFile, originalBytes);
        fs.writeFileSync(unitPath, originalUnitBytes);
      }
      const historical = e3Data(await readGenerationRecords({ project, version: E3_WORKING, mode: "historical" }), "read the original mixed ledger");
      expect(historical.ledger.records).toEqual(original.ledger.records);

      const issued = e3Data(await prepareGeneration({ project, version: successor.id, owner: leafTest }), "issue under the current projection");
      if (issued.mode !== "prepare") throw new Error("Expected a current leaf TEST delivery");
      const modulePath = path.join(workspace.root, leafTarget);
      fs.appendFileSync(modulePath, "// Verify the current result type.\r\n");
      const written = e3Data(await completeGeneration({ project, generationToken: issued.delivery.token, changedFiles: [leafTarget] }),
        "record the current leaf TEST");
      if (written.mode !== "result") throw new Error("Expected a current leaf TEST receipt");
      const selection = { project, version: successor, owner: leafTest, target: leafTarget };
      const current = e3Data(await readGenerationRecords(selection), "verify the current write and its actual provider types");
      expect(current.check).toMatchObject({ passed: true, issues: [] });
      expect(await indexed(successor)).toMatchObject({ check: { passed: true, issues: [] }, receipts: [written.receipt] });
      const clauses = await selectedProvider(true, successor);
      expect(clauses.filter(({ text }) => text.includes(resultType))).toHaveLength(1);
      const currentHash = providerProjectionHash(clauses);
      const staleTypeHash = providerProjectionHash(clauses.map(clause => ({ ...clause,
        text: clause.text.replace(resultType, "export type FormatResult = number;") })));
      expect(staleTypeHash).not.toBe(currentHash);
      const pair = new Set([issued.delivery.record.id, written.receipt.id]);
      const staleRecords = current.ledger.records.map(record => {
        if (!pair.has(record.id)) return record;
        expect(record.manifest.sources.filter(isProviderProjection)).toEqual([expect.objectContaining({ sha256: currentHash })]);
        const sources = record.manifest.sources.map(source => isProviderProjection(source) ? { ...source, sha256: staleTypeHash } : source);
        return { ...record, manifest: e3Data(Evidence.bindSources({ policyVersion: record.manifest.policyVersion, sources }), "bind the stale type proof") };
      });
      const staleLedger = { ok: true, data: { ...current.ledger, records: staleRecords } } as const;
      const registry = vi.spyOn(Evidence, "readRecords").mockResolvedValueOnce(staleLedger).mockResolvedValueOnce(staleLedger);
      try {
        const staleFull = e3Data(await readGenerationRecords(selection), "reject the stale type in a current receipt");
        expect(staleFull.check).toMatchObject({ passed: false, issues: expect.arrayContaining([
          expect.objectContaining({ code: "GENERATION_SPEC_CHANGED", file: leafFile }),
        ]) });
        const staleIndexed = await indexed(successor);
        expect(staleIndexed.check).toMatchObject({ passed: false, issues: expect.arrayContaining([
          expect.objectContaining({ code: "GENERATION_SPEC_CHANGED", file: leafFile, chunk: leafTest,
            message: "Generation source changed: " + leafDuty }),
        ]) });
      } finally {
        registry.mockRestore();
      }
      expect(e3Data(await readGenerationRecords({ ...selection, mode: "historical" }), "read immutable current ledger records").ledger)
        .toEqual(current.ledger);
      e3Data(await reopenLayer({ project, layer: "fsd" }), "reopen the provider to change a consumed declaration");
      await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
      await changeChunk(successor, "fsd", leafScope, leafDuty, resultType, "export type FormatResult = FormatLabel | number;");
      await acceptFsdContractImpact(successor, leafDuty, [
        { scope: leafScope, targets: [leafTest] }, { scope: parentScope, targets: [parentTest] },
      ]);
      await confirmGenerationLayer(project, "fsd");
      const changed = await readDesign(successor);
      const changedPlan = e3Data(await planArtifactReuses({ snapshot: changed, mutationId: "receipt-changed-owned-declaration",
        recordedAt: "2026-12-12T12:00:00.000Z" }), "reject unchanged files when their actual provider declaration changes");
      expect(changedPlan.writes.changes).toEqual([]);
      const changedIndex = await indexed(successor);
      expect(changedIndex.check.passed).toBe(false);
      for (const { owner, target, bytes } of providerReceipts) {
        expect(changedPlan.records.some(item => item.owner === owner)).toBe(false);
        expect(changedPlan.targets).toContainEqual(expect.objectContaining({ owner, target,
          state: "blocked", issue: expect.objectContaining({ code: "GENERATION_INVALID", file: tddFile }) }));
        expect(changedIndex.check.issues).toContainEqual(expect.objectContaining({
          code: "GENERATION_INVALID", file: target, chunk: owner }));
        expect(fs.readFileSync(path.join(workspace.root, target))).toEqual(Buffer.from(bytes));
      }
      expect(e3Data(await readGenerationRecords({ project, version: E3_WORKING, mode: "historical" }),
        "read the original provider records after a current declaration change").ledger).toEqual(historical.ledger);
      return;
    }

    const captureIndex = async (version: Protocol.VersionRef, at = project) => {
      const selected = e3Data(await readMutationSnapshot({ project: at, version,
        selection: { files: [], chunks: [] } }), "load the accepted TEST index and graph");
      expect(selected.view.graph.graphSchema).toBe("ait-specgraph/2");
      expect(selected.view.documents).toEqual([]);
      expect(selected.sections).toEqual([]);
      return selected.view;
    };
    const readIndexed = (version: Protocol.VersionRef, at = project) => withoutGenerationSpecReads(at, async () =>
      readIndexedAcceptanceGeneration(await captureIndex(version, at)));
    const verifyIndex = (view: SelectedGenerationView["view"]) =>
      withoutGenerationSpecReads(view.project, () => readIndexedAcceptanceGeneration(view));
    if (grouped) {
      expect(e3Data(await readVersionHeader({ project }), "read the active version with no merged parent"))
        .toMatchObject({ version: E3_VERSION, basedOn: null, merged: false, phase: "tdd-confirm" });
      const receipt = original.receipts.find(({ owner }) => owner === leafTest);
      const receiptEvidence = original.ledger.records.find(({ id }) => id === receipt?.id);
      if (receipt?.artifactAction !== "write" || receiptEvidence === undefined) throw new Error("Expected the leaf's original write");
      expect(receipt).toMatchObject({ version: E3_WORKING, owner: leafTest, ownerFile: leafFile, target: leafTarget,
        artifactSha256: sha256(leafBytes), active: true });
      const proof = entrypointSources(receiptEvidence);
      const proofIdentity = { kind: "graph", projection: "record", view: "current", version: E3_WORKING, state: "loaded" };
      expect(proof).toEqual([
        { ...proofIdentity, id: "generation-test-cases", sha256: expectedCases },
        { ...proofIdentity, id: "generation-test-entrypoints", sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
      ]);
      const originalDelivery = original.ledger.records.find(({ id }) => id === receipt.deliveryId);
      if (originalDelivery === undefined) throw new Error("Expected the corresponding leaf delivery");
      expect(entrypointSources(originalDelivery)).toEqual([]);
      expect(e3Data(await Acceptance.readAcceptanceRecords({ project, version: E3_VERSION }), "read after group collection").evidence).toEqual([]);
      if (legacyGroups) {
        const indexed = e3Data((await readIndexed(E3_WORKING)).result, "check if the old group proof authorizes current acceptance");
        expect(indexed.check.passed).toBe(false);
        expect(indexed.check.issues).toEqual(expect.arrayContaining([alpha.id, beta.id].map(field => expect.objectContaining({
          code: "GENERATION_SPEC_CHANGED", file: leafTarget, chunk: leafTest, field,
          message: expect.stringContaining("TEST entrypoint evidence does not match"),
        }))));
        expect(captureListings()).toEqual(originalListings);
      }

      const configPath = path.join(project.metaRoot, "config.yaml");
      const configBytes = fs.readFileSync(configPath);
      const changedRunner = { ...runner, session: [...runner.session, "changed-selection-rule"] };
      const config = e3Data(await ConfigurationReads.readConfiguration({ project, profile: "spec-evolution/1" }),
        "read the shared configuration before changing the session");
      const { bytes: changedConfig } = e3Data(Yaml.encodeRecord({ format: "yaml", value: {
        ...config.shared.values, acceptance_runner: changedRunner,
      } }), "encode the changed session configuration");
      const observed = { snapshot: await readDesign(E3_WORKING) };
      fs.writeFileSync(configPath, changedConfig);
      try {
        const staleSelection = e3Data(await readGenerationRecords({ project, version: E3_WORKING, observed }),
          "check the configured group selection against the original receipts");
        expect(staleSelection.check).toMatchObject({ passed: false, issues: [expect.objectContaining({
          code: "GENERATION_SPEC_CHANGED", file: leafFile, message: expect.stringContaining("runner selection"),
        })] });
        expect(staleSelection.ledger).toEqual(original.ledger);
        expect(captureListings()).toEqual(originalListings);
      } finally {
        fs.writeFileSync(configPath, configBytes);
      }
      expect(e3Data(await resolveGenerationToken({ project, generationToken: leafToken }), "resolve the leaf write before reopening")
        .deliveryId).toBe(receipt.deliveryId);
      const selection = { project, version: E3_WORKING, owner: leafTest, target: leafTarget };
      const history = async () => e3Data(await readGenerationRecords({ ...selection, mode: "historical" }), "read leaf TEST history");
      const readRound = async () => {
        const working = e3Data(await readLayerWorkingState({ project, version: E3_VERSION }), "read the current instance and epochs");
        if (working === null) throw new Error("Expected the original active version");
        return working.state;
      };
      const retainTddDesigns = async () => {
        await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
        await applyGenerationDesign(project, "tdd", widthScope, emptyGenerationChanges());
      };

      // Reopen the owning layer once to put the real write into history and establish the first reuse.
      const originalRound = await readRound();
      expect(e3Data(await reopenLayer({ project, layer: "fsd" }), "reopen the module's original FSD round").phase).toBe("fsd-creating");
      await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
      await applyGenerationDesign(project, "fsd", leafScope, emptyGenerationChanges());
      await confirmGenerationLayer(project, "fsd");
      await retainTddDesigns();
      if (legacyGroups) {
        const beforeRecheck = await history();
        fs.writeFileSync(inventoryPath, JSON.stringify([betaCase, alphaCase, extraCase, alphaCase]));
        expect(await confirmLayer({ project, layer: "tdd" })).toMatchObject({ ok: false, code: "GENERATION_INVALID",
          details: { effect: "none", issues: [alpha.id, beta.id].map(field => expect.objectContaining({
            code: "GENERATION_INVALID", file: leafTarget, chunk: leafTest, field, message: expect.stringContaining(extraCase.name),
          })) } });
        expect(await history()).toEqual(beforeRecheck);
        expect(captureListings()).toEqual([leafListing, leafListing]);
        fs.unlinkSync(inventoryPath);
      }
      await confirmGenerationLayer(project, "tdd");
      const priorRound = await readRound();
      expect(priorRound.instanceId).toBe(originalRound.instanceId);
      expect(priorRound.epochs.tdd).toBeGreaterThan(originalRound.epochs.tdd);
      const priorRecords = e3Data(await readGenerationRecords(selection), "verify the explicit same-version reuse");
      expect(priorRecords.check).toMatchObject({ passed: true, issues: [] });
      const prior = priorRecords.reuses.find(({ active }) => active);
      const priorEvidence = priorRecords.ledger.records.find(({ id }) => id === prior?.id);
      if (prior === undefined || priorEvidence === undefined) throw new Error("Expected a reuse of this version's real write");
      expect(prior.source).toEqual({ version: E3_VERSION, owner: leafTest, ownerFile: leafFile, target: leafTarget,
        designFingerprint: receiptEvidence.manifest.fingerprint, artifactFingerprint: receipt.artifactSha256 });
      expect(priorRecords.receipts).toEqual([{ ...receipt, active: false }]);
      expect(priorRecords.ledger.records.find(({ id }) => id === receipt.id)).toEqual(receiptEvidence);
      if (legacyGroups) {
        const renewed = entrypointSources(priorEvidence);
        expect(renewed).toEqual([
          proof[0],
          { ...proofIdentity, id: "generation-test-entrypoints", sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
        ]);
        expect(renewed[1]?.sha256).not.toBe(proof[1]?.sha256);
        expect(captureListings()).toEqual([leafListing, leafListing, leafListing]);
        const indexed = e3Data((await readIndexed(E3_WORKING)).result, "verify the refreshed group proof from the acceptance index");
        expect(indexed.check.issues.filter(({ chunk }) => chunk === leafTest)).toEqual([]);
        expect(indexed.reuses).toContainEqual(prior);
        expect(captureListings()).toEqual([leafListing, leafListing, leafListing]);
        expect(e3Data(await Acceptance.readAcceptanceRecords({ project, version: E3_VERSION }), "read acceptance after proof renewal")
          .evidence).toEqual([]);
        return;
      }
      expect(entrypointSources(priorEvidence)).toEqual(proof);
      expect(captureListings()).toEqual(originalListings);

      const priorDesign = await readDesign(E3_WORKING);
      expect(e3Data(await reopenLayer({ project, layer: "tdd" }), "reopen only TDD in the same version").phase).toBe("tdd-creating");
      await retainTddDesigns();
      expect(await readRound()).toMatchObject({ instanceId: priorRound.instanceId,
        epochs: { ...priorRound.epochs, tdd: priorRound.epochs.tdd + 1 } });
      const reopenedDesign = await readDesign(E3_WORKING);
      expect(reopenedDesign.revision).toBe(priorDesign.revision);
      const beforeRenewal = await history();
      const targetPath = path.join(workspace.root, leafTarget);
      const bytes = fs.readFileSync(targetPath);
      expect(sha256(bytes)).toBe(receipt.artifactSha256);
      try {
        fs.appendFileSync(targetPath, "// changed bytes before same-version renewal\r\n");
        const drifted = e3Image(workspace);
        const refused = e3Data(await planArtifactReuses({ snapshot: reopenedDesign,
          mutationId: "receipt-same-version-drift", recordedAt: "2026-11-29T12:00:00.000Z" }), "plan with actual module byte drift");
        expect(refused.records.some(({ target }) => target === leafTarget)).toBe(false);
        expect(captureListings()).toEqual(originalListings);
        expect(await history()).toEqual(beforeRenewal);
        expect(e3Image(workspace)).toEqual(drifted);
      } finally {
        fs.writeFileSync(targetPath, bytes);
      }

      await confirmGenerationLayer(project, "tdd");
      const renewedRecords = e3Data(await readGenerationRecords(selection), "verify reuse registered in the new TDD round");
      expect(renewedRecords.check).toMatchObject({ passed: true, issues: [] });
      const renewed = renewedRecords.reuses.find(({ active }) => active);
      const renewedEvidence = renewedRecords.ledger.records.find(({ id }) => id === renewed?.id);
      if (renewed === undefined || renewedEvidence === undefined) throw new Error("Expected the renewed same-version module reuse");
      expect(renewed.id).not.toBe(prior.id);
      expect(renewed).toEqual({ ...prior, id: renewed.id, createdAt: renewed.createdAt, designFingerprint: renewedEvidence.manifest.fingerprint });
      const instance = "generation-instance";
      expect(renewedEvidence.manifest.policyVersion).toBe(priorEvidence.manifest.policyVersion);
      expect(renewedEvidence.manifest.sources.filter(({ id }) => id !== instance))
        .toEqual(priorEvidence.manifest.sources.filter(({ id }) => id !== instance));
      expect(renewedEvidence.manifest.sources.find(({ id }) => id === instance))
        .toMatchObject({ version: E3_WORKING, sha256: expect.any(String) });
      expect(renewedEvidence.manifest.sources.find(({ id }) => id === instance)?.sha256)
        .not.toBe(priorEvidence.manifest.sources.find(({ id }) => id === instance)?.sha256);
      expect(renewedRecords.reuses).toHaveLength(2);
      expect(renewedRecords.reuses).toContainEqual({ ...prior, active: false });
      expect(renewedRecords.receipts).toEqual(priorRecords.receipts);
      expect(renewedRecords.deliveries).toEqual(priorRecords.deliveries);
      for (const record of [receiptEvidence, priorEvidence]) {
        expect(renewedRecords.ledger.records.find(({ id }) => id === record.id)).toEqual(record);
      }
      expect(fs.readFileSync(targetPath)).toEqual(bytes);
      expect(await resolveGenerationToken({ project, generationToken: leafToken })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      const beforeRead = e3Image(workspace);
      const view = e3Data(await readMutationSnapshot({ project, version: E3_WORKING,
        selection: { chunks: [], files: [] } }), "load the current TEST index").view;
      const indexed = e3Data(await readIndexedAcceptanceGeneration(view), "verify the indexed same-version module reuse");
      expect(indexed.reuses).toContainEqual(renewed);
      expect(entrypointSources(renewedEvidence)).toEqual(proof);
      expect(indexed.check.issues.filter(({ file, chunk }) => file === leafTarget || file === leafFile || chunk === leafTest)).toEqual([]);
      expect(captureListings()).toEqual(originalListings);
      expect(e3Data(await Acceptance.readAcceptanceRecords({ project, version: E3_VERSION }), "read TEST execution evidence").evidence).toEqual([]);
      expect(e3Image(workspace)).toEqual(beforeRead);
      fs.appendFileSync(targetPath, "// changed bytes after renewal\r\n");
      try {
        const drifted = e3Data(await readIndexedAcceptanceGeneration(view), "verify the reused TEST after changing its bytes");
        expect(drifted.check.passed).toBe(false);
        expect(drifted.check.issues).toContainEqual(expect.objectContaining({
          code: "GENERATION_ARTIFACT_CHANGED", file: leafTarget, chunk: leafTest,
        }));
        expect(drifted.ledger).toEqual(indexed.ledger);
        expect(captureListings()).toEqual(originalListings);
      } finally {
        fs.writeFileSync(targetPath, bytes);
      }
      return;
    }

    const designAtDelivery = issuedDesign ?? await readDesign(E3_WORKING);
    expect(designAtDelivery.interfaceExports.some(({ boundary }) => boundary === parentDuty)).toBe(false);
    const publicSection = e3Data(ChunkParsing.readChunk({ snapshot: designAtDelivery, chunk: parentDuty, projection: "public-interface" }),
      "read the real public section of the module boundary");
    if (publicSection.state !== "present") throw new Error("Expected a non-empty public interface");
    expect(publicSection.content).toContain("export function format(value: string): string;");
    const leafReceipt = original.receipts.find(({ owner }) => owner === leafTest);
    if (leafReceipt?.artifactAction !== "write") throw new Error("Expected the leaf module's actual write receipt");
    expect(original.ledger.records.find(({ id }) => id === leafReceipt.id)?.manifest.sources).toContainEqual({
      kind: "chunk", id: parentDuty, view: "current", projection: "public-interface", version: E3_WORKING,
      state: "loaded", sha256: sha256(publicSection.content),
    });
    const beforeIndexedRead = e3Image(workspace);
    const { result: predecessorIndex } = await withoutGenerationSpecReads(project, () => captureIndex(E3_WORKING));
    const indexed = await verifyIndex(predecessorIndex);
    expect(e3Data(indexed.result, "verify actual ordinary, module and unit receipts from the TEST index"))
      .toMatchObject({ check: { passed: true, issues: [] }, receipts: original.receipts,
        deliveries: original.deliveries, reuses: [], ledger: original.ledger });
    expect(indexed.files).toEqual(expect.arrayContaining(artifacts.map(({ target }) => target)));
    expect(e3Image(workspace)).toEqual(beforeIndexedRead);

    if (unitExecution) {
      const configPath = path.join(project.metaRoot, "config.yaml");
      const config = fs.readFileSync(configPath, "utf8");
      const changedRunner = { ...runner, group: [...runner.group, "changed-group-entrypoint"] };
      const changedConfig = config.replace(JSON.stringify(runner), JSON.stringify(changedRunner));
      expect(changedConfig).not.toBe(config);
      const originalListings = captureListings();
      fs.writeFileSync(configPath, changedConfig);
      try {
        const readSelections = () => readGenerationRecords({ project, version: E3_WORKING, observed: { snapshot: designAtDelivery } });
        const observedSelections = historicalOwned && issuedDesign !== undefined
          ? await withIssuedGenerationRules(issuedDesign, readSelections) : await readSelections();
        const checked = e3Data(observedSelections, "verify the signed TEST selections after changing the single-group entrypoint");
        expect(checked.check).toMatchObject({ passed: false, issues: [expect.objectContaining({
          code: "GENERATION_SPEC_CHANGED", file: widthFile, message: expect.stringContaining("runner selection"),
        })] });
        expect(checked.receipts.find(({ owner }) => owner === unitTest))
          .toEqual(original.receipts.find(({ owner }) => owner === unitTest));
        expect(checked.ledger).toEqual(original.ledger);
        expect(captureListings()).toEqual(originalListings);
      } finally {
        fs.writeFileSync(configPath, config);
      }
    }

    const implementationPath = path.join(workspace.root, implementationTarget);
    const implementationBytes = fs.readFileSync(implementationPath);
    const unitPath = path.join(workspace.root, unitTarget);
    const unitBytes = fs.readFileSync(unitPath);
    try {
      if (checkoutHandoff) fs.writeFileSync(implementationPath, implementationBytes.toString("utf8").replaceAll("\r\n", "\n"));
      else fs.appendFileSync(implementationPath, "// change a tested artifact after registration\r\n");
      const changed = e3Data((await verifyIndex(predecessorIndex)).result, "check changed target and changed unit TEST source");
      expect(changed.check.passed).toBe(false);
      expect(changed.check.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: implementationTarget }),
        expect.objectContaining({ code: "GENERATION_SPEC_CHANGED", file: tddFile, chunk: unitTest }),
      ]));
      expect(fs.readFileSync(unitPath)).toEqual(unitBytes);
      expect(changed.ledger).toEqual(original.ledger);
    } finally {
      fs.writeFileSync(implementationPath, implementationBytes);
    }

    const deliveryRecordPath = path.posix.join(path.posix.dirname(original.ledger.index.path),
      "records", sha256(parentReceipt.deliveryId) + ".json");
    const deliveryPath = path.join(workspace.root, deliveryRecordPath);
    const removedDelivery = path.join(workspace.root, "removed-delivery.json");
    fs.renameSync(deliveryPath, removedDelivery);
    try {
      expect((await verifyIndex(predecessorIndex)).result).toMatchObject({ ok: false, code: "SOURCE_INVALID",
        details: { issues: [expect.objectContaining({ file: deliveryRecordPath })] } });
    } finally {
      fs.renameSync(removedDelivery, deliveryPath);
    }
    expect(e3Image(workspace)).toEqual(beforeIndexedRead);

    const configuredRuns = ([
      [unitCoverage, unitTarget], [widthCoverage, widthTestTarget], [leafCoverage, leafTarget], [parentCoverage, parentTarget],
    ] as const).map(([row, target]) => ({
      id: row.requiredRuns[0]!.id, testChunkId: row.test, after: [], timeoutMs: 10_000,
      command: '"' + process.execPath + '" "' + target + '"',
    }));
    const registration = await withoutGenerationSpecReads(project, () => unitExecution
      ? Acceptance.configureAcceptance({ project, runner })
      : Acceptance.configureAcceptance({ project, command: "node",
          publicPlan: { protocol: "spec-evolution/1", version: E3_VERSION, runs: configuredRuns },
        }));
    const configuration = e3Data(registration.result, "configure predecessor TEST runs");
    expect(configuration.check.passed).toBe(true);
    const bundle = vi.spyOn(CodegenContext, "buildGenerationContext");
    const confirmPredecessor = () => confirmVersion({ project, version: E3_VERSION, accepted: true });
    const confirmed = e3Data(historicalOwned && issuedDesign !== undefined
      ? await withIssuedGenerationRules(issuedDesign, confirmPredecessor) : await confirmPredecessor(), "confirm real predecessor");
    expect(bundle).not.toHaveBeenCalled();
    bundle.mockRestore();
    expect(confirmed.acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0 });
    if (unitExecution) {
      expect(confirmed.acceptance.evidence.filter(({ target }) => target === unitTest || target === widthTest)
        .map(({ runId, status, exitCode }) => ({ runId, status, exitCode }))).toEqual(expect.arrayContaining(
          [...unitCoverage.requiredRuns, ...widthCoverage.requiredRuns].map(({ id }) => ({ runId: id, status: "passed", exitCode: 0 })),
        ));
    }
    const mergePredecessor = () => mergeVersion({ project, version: E3_VERSION, accepted: true,
      confirmationToken: confirmed.confirmationToken });
    e3Data(historicalOwned && issuedDesign !== undefined
      ? await withIssuedGenerationRules(issuedDesign, mergePredecessor) : await mergePredecessor(), "merge predecessor receipt sources");

    const next = { kind: "version", id: "v1.1" } as const;
    if (checkoutHandoff) {
      const clone = (from: Protocol.ProjectContext, crlf: boolean): Protocol.ProjectContext => {
        const cwd = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-checkout-"));
        trackDirectory(cwd);
        const docs = path.join(cwd, "project-docs");
        git(cwd, "clone", "--quiet", "-c", `core.autocrlf=${crlf}`, "-c", `core.eol=${crlf ? "crlf" : "lf"}`,
          "-c", "core.filemode=false", "--", from.cwd, cwd);
        git(cwd, "clone", "--quiet", "-c", "core.autocrlf=false", "--", path.dirname(from.docsRoot), docs);
        return { cwd, docsRoot: path.join(docs, "docs"), metaRoot: path.join(docs, ".meta") };
      };
      const advance = async (at: Protocol.ProjectContext, version: Protocol.VersionId, basedOn: Protocol.VersionId) => {
        expect(e3Data(await openVersion({ project: at, version }), "open exact merged predecessor").basedOn).toBe(basedOn);
        await applyGenerationDesign(at, "prd", prdScope, emptyGenerationChanges());
        await confirmGenerationLayer(at, "prd");
        await applyGenerationDesign(at, "fsd", parentScope, emptyGenerationChanges());
        await applyGenerationDesign(at, "fsd", leafScope, emptyGenerationChanges());
        await confirmGenerationLayer(at, "fsd");
        await applyGenerationDesign(at, "tdd", tddScope, emptyGenerationChanges());
        await applyGenerationDesign(at, "tdd", widthScope, emptyGenerationChanges());
      };
      const local = (at: Protocol.ProjectContext, target: string) => fs.readFileSync(path.join(at.cwd, target));
      const ending = (bytes: string, crlf: boolean) => {
        const normalized = bytes.replaceAll("\r\n", "\n");
        return Buffer.from(crlf ? normalized.replaceAll("\n", "\r\n") : normalized);
      };
      const lf = clone(project, false);
      expect(lf.cwd).not.toBe(project.cwd);
      expect(await resolveGenerationToken({ project: lf, generationToken: parentToken })).toMatchObject({ ok: false });
      for (const { target, bytes } of artifacts) {
        expect(local(lf, target)).toEqual(target === widthTarget ? Buffer.from(bytes) : ending(bytes, false));
      }
      await advance(lf, next.id, E3_VERSION);
      const snapshot = e3Data(await readMutationSnapshot({ project: lf, version: next }), "read the successor design").semantic;
      const implementationPath = path.join(lf.cwd, implementationTarget), widthPath = path.join(lf.cwd, widthTarget);
      const implementationLf = local(lf, implementationTarget), widthOriginal = local(lf, widthTarget);
      fs.appendFileSync(implementationPath, "// Substantive working-tree change.\n");
      fs.writeFileSync(widthPath, ending(widthOriginal.toString("utf8"), false));
      git(lf.cwd, "update-index", "--chmod=+x", "--", parentTarget);
      try {
        const rejected = e3Data(await planArtifactReuses({ snapshot, mutationId: "checkout-handoff-drift",
          recordedAt: "2026-12-06T12:00:00.000Z" }), "plan despite code, binary and Git mode drift");
        expect(rejected.records.map(({ target, active }) => ({ target, active }))).toEqual([{ target: leafTarget, active: false }]);
        expect(rejected.targets?.filter(({ state }) => state === "reuse").map(({ target }) => target)).toEqual([leafTarget]);
        expect(rejected.writes.changes).toEqual([]);
      } finally {
        fs.writeFileSync(implementationPath, implementationLf);
        fs.writeFileSync(widthPath, widthOriginal);
        git(lf.cwd, "update-index", "--chmod=-x", "--", parentTarget);
      }
      const hostCommit = confirmed.binding.hostCommit;
      if (hostCommit === null) throw new Error("Expected the bound predecessor host commit");
      const leafPath = path.join(lf.cwd, leafTarget);
      fs.writeFileSync(leafPath, leafBytes);
      await confirmGenerationLayer(lf, "tdd");
      const { result: lfIndex } = await withoutGenerationSpecReads(lf, () => captureIndex(next, lf));
      const registered = e3Data((await verifyIndex(lfIndex)).result, "verify LF reuses from the index");
      expect(registered.check).toMatchObject({ passed: true, issues: [] });
      expect(registered.receipts).toEqual([]);
      expect(registered.reuses).toHaveLength(artifacts.length);
      for (const { owner, ownerFile, target, bytes } of artifacts) {
        const hash = sha256(local(lf, target));
        const reuse = registered.reuses.find(entry => entry.target === target);
        expect(reuse).toMatchObject({ owner, ownerFile, target, beforeSha256: hash, artifactSha256: hash,
          source: { version: E3_VERSION, owner, ownerFile, target, artifactFingerprint: sha256(bytes) } });
        if (hash !== sha256(bytes)) expect(reuse?.source?.checkout).toEqual({ commit: hostCommit,
          blob: git(lf.cwd, "rev-parse", hostCommit + ":" + target), executable: false });
        else expect(reuse?.source?.checkout).toBeUndefined();
      }
      const originalUnit = original.receipts.find(entry => entry.owner === unitTest);
      const successorUnit = registered.reuses.find(entry => entry.owner === unitTest);
      const rawInput = { kind: "artifact", id: implementationTarget, view: "current", projection: "raw", state: "loaded" };
      expect(original.ledger.records.find(({ id }) => id === originalUnit?.id)?.manifest.sources).toContainEqual({
        ...rawInput, version: E3_WORKING, sha256: sha256(artifacts[0]!.bytes),
      });
      expect(registered.ledger.records.find(({ id }) => id === successorUnit?.id)?.manifest.sources).toContainEqual({
        ...rawInput, version: next, sha256: sha256(implementationLf),
      });
      const full = e3Data(await readGenerationRecords({ project: lf, version: next, mode: "current" }), "verify LF reuses through the full reader");
      expect(full.check).toMatchObject({ passed: true, issues: [] });
      expect(full.reuses).toEqual(registered.reuses);
      expect(e3Data(await readVersionArtifacts({ project: lf, version: next.id }), "read originals after reuse").entries).toEqual([]);
      const archived = e3Data((await withoutGenerationSpecReads(lf, () =>
        readGenerationRecords({ project: lf, version: E3_WORKING, mode: "historical" }))).result, "read the original receipts in the clone");
      expect(archived.receipts).toEqual(original.receipts);
      expect(archived.ledger.records).toEqual(original.ledger.records);

      const unitPath = path.join(lf.cwd, unitTarget);
      const unitLf = local(lf, unitTarget), leafMode = fs.statSync(leafPath).mode & 0o777;
      fs.writeFileSync(unitPath, ending(unitLf.toString("utf8"), true));
      fs.chmodSync(leafPath, leafMode ^ 0o200);
      try {
        expect(fs.statSync(leafPath).mode & 0o777).not.toBe(leafMode);
        const drifted = e3Data((await verifyIndex(lfIndex)).result, "reject same-round byte and mode conversions");
        expect(drifted.check).toMatchObject({ passed: false, issues: expect.arrayContaining([
          expect.objectContaining({ file: unitTarget, code: "GENERATION_ARTIFACT_CHANGED" }),
          expect.objectContaining({ file: leafFile, code: "GENERATION_SPEC_CHANGED" }),
        ]) });
      } finally {
        fs.writeFileSync(unitPath, unitLf);
        fs.chmodSync(leafPath, leafMode);
      }
      const docs = path.dirname(lf.docsRoot), ancestor = git(docs, "rev-parse", E3_VERSION);
      git(docs, "tag", "-f", E3_VERSION, ancestor + "^1");
      try {
        expect((await readIndexed(next, lf)).result).toMatchObject({ ok: false, code: expect.stringMatching(/^SOURCE_(MISSING|INVALID)$/u) });
      } finally {
        git(docs, "tag", "-f", E3_VERSION, ancestor);
      }
      const configured = e3Data(await Acceptance.configureAcceptance({ project: lf, command: "node",
        publicPlan: { protocol: "spec-evolution/1", version: next.id, runs: configuredRuns } }), "configure successor TESTs");
      expect(configured.check.passed).toBe(true);
      const finished = e3Data(await confirmVersion({ project: lf, version: next.id, accepted: true }), "confirm the LF successor");
      expect(finished.acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0 });
      e3Data(await mergeVersion({ project: lf, version: next.id, accepted: true, confirmationToken: finished.confirmationToken }),
        "merge the successor using actual LF reuses");
      const crlf = clone(lf, true);
      const later = { kind: "version", id: "v1.2" } as const;
      expect(local(crlf, implementationTarget)).toEqual(ending(artifacts[0]!.bytes, true));
      expect(local(crlf, widthTarget)).toEqual(widthOriginal);
      await advance(crlf, later.id, next.id);
      await confirmGenerationLayer(crlf, "tdd");
      const onward = e3Data((await readIndexed(later, crlf)).result, "verify CRLF reuses from the immediate merged successor");
      expect(onward.check).toMatchObject({ passed: true, issues: [] });
      expect(onward.reuses).toHaveLength(artifacts.length);
      for (const { target, artifactSha256 } of registered.reuses) {
        const hash = sha256(local(crlf, target));
        const reuse = onward.reuses.find(entry => entry.target === target);
        expect(reuse).toMatchObject({ beforeSha256: hash, artifactSha256: hash,
          source: { version: next.id, target, artifactFingerprint: artifactSha256 } });
        if (hash !== artifactSha256) expect(reuse?.source?.checkout?.commit).toBe(finished.binding.hostCommit);
      }
      return;
    }
    expect(e3Data(await openVersion({ project, version: next.id }), "open successor").basedOn).toBe(E3_VERSION);
    expect(await resolveGenerationToken({ project, generationToken: parentToken })).toMatchObject({ ok: false, code: "STALE_INPUT" });
    const historical = await withoutGenerationSpecReads(project, () =>
      readGenerationRecords({ project, version: E3_WORKING, mode: "historical" }));
    const mergedRecords = e3Data(historical.result, "read the original merged delivery and receipt identities");
    expect(mergedRecords).toMatchObject({ check: { passed: true, issues: [] }, deliveries: original.deliveries,
      receipts: original.receipts, reuses: [], ledger: original.ledger });
    expect(mergedRecords.receipts).toContainEqual(parentReceipt);
    await applyGenerationDesign(project, "prd", prdScope, emptyGenerationChanges());
    await confirmGenerationLayer(project, "prd");
    if (historicalOwned) {
      await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
      await changeChunk(next, "fsd", leafScope, leafDuty, "siblingOnly(value: string)", "siblingOnly(value: number)");
      await acceptFsdContractImpact(next, leafDuty, []);
      await confirmGenerationLayer(project, "fsd");
      const successor = await readDesign(next);
      const widthTargets = [[width, widthTarget], [widthTest, widthTestTarget]] as const;
      const widthOwners = new Set<string>([width, widthTest]);
      for (const [owner] of widthTargets) {
        const selected = e3Data(SourceSelection.resolveSources({ current: successor, profile: "generation", owner,
          target: widthFile, prdChanges: [] }), "read the scoped successor's dependency");
        const items = ownedProviderItems(selected.items);
        const closure = items.map(({ text }) => text).join("\n");
        expect(closure).toContain(ancestorCommon);
        expect(closure).toContain("export function format(value: WidthInput): string;");
        expect(closure).toContain(widthDependencyType);
        expect(closure).not.toContain("siblingOnly");
      }

      const widthReceiptIds = new Set(mergedRecords.receipts.filter(({ owner }) => earlierDependencyOwner(owner))
        .flatMap(({ id, deliveryId }) => [id, deliveryId]));
      expect(widthReceiptIds.size).toBe(4);
      const issuedRangeId = rangeRecord(leafDuty, "public-interface");
      const damagedHistory = { ...mergedRecords.ledger, records: mergedRecords.ledger.records.map(record => {
        if (!widthReceiptIds.has(record.id)) return record;
        const sources = record.manifest.sources.filter(({ id }) => id !== issuedRangeId);
        expect(sources).toHaveLength(record.manifest.sources.length - 1);
        return { ...record, manifest: e3Data(Evidence.bindSources({ policyVersion: record.manifest.policyVersion, sources }),
          "leave an otherwise matching receipt and delivery without their original owned range") };
      }) };
      const readLedger = Evidence.readRecords;
      const wrongRange = vi.spyOn(Evidence, "readRecords").mockImplementation(request =>
        request.kind === "generation" && request.version === E3_VERSION
          ? Promise.resolve({ ok: true, data: damagedHistory }) : readLedger(request));
      try {
        const rejected = e3Data(await planArtifactReuses({ snapshot: successor, mutationId: "receipt-missing-owned-range",
          recordedAt: "2026-12-09T12:00:00.000Z" }), "refuse the incomplete historical owned projection");
        expect(rejected.targets).toEqual(expect.arrayContaining(widthTargets.map(([owner, target]) =>
          expect.objectContaining({ owner, target, state: "blocked", issue: expect.objectContaining({ file: widthFile }) }))));
        expect(rejected.records.some(({ owner }) => earlierDependencyOwner(owner))).toBe(false);
        expect(rejected.writes.changes).toEqual([]);
      } finally {
        wrongRange.mockRestore();
      }
      const plan = e3Data(await planArtifactReuses({ snapshot: successor, mutationId: "receipt-valid-owned-range",
        recordedAt: "2026-12-09T12:00:00.000Z" }), "accept the unchanged dependency after recovering its original signed ranges");
      for (const [owner, target] of widthTargets) {
        expect(plan.targets).toContainEqual(expect.objectContaining({ owner, target, state: "reuse" }));
      }
      await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
      await confirmGenerationLayer(project, "tdd");
      const view = await captureIndex(next);
      const indexed = e3Data(await readIndexedAcceptanceGeneration(view), "verify the restored dependency from the acceptance index");
      const current = e3Data(await readGenerationRecords({ project, version: next }), "verify the restored dependency from the complete reader");
      const inherited = (records: typeof current) => records.reuses.filter(({ owner, active }) => active && widthOwners.has(owner ?? ""));
      const relatedIssues = (records: typeof current) => records.check.issues.filter(({ chunk, file }) =>
        widthOwners.has(chunk ?? "") || file === widthFile || file === widthTarget || file === widthTestTarget);
      expect(relatedIssues(indexed)).toEqual([]);
      expect(relatedIssues(current)).toEqual([]);
      expect(inherited(indexed)).toEqual(inherited(current));
      expect(inherited(indexed)).toHaveLength(widthTargets.length);
      for (const [owner, target] of widthTargets) {
        const receipt = mergedRecords.receipts.find(item => item.owner === owner);
        const signed = mergedRecords.ledger.records.find(({ id }) => id === receipt?.id);
        const artifact = fs.readFileSync(path.join(workspace.root, target));
        expect(inherited(current)).toContainEqual(expect.objectContaining({ owner, target, artifactSha256: sha256(artifact),
          source: expect.objectContaining({ version: E3_VERSION, owner, target, designFingerprint: signed?.manifest.fingerprint,
            restoredScopedDesign: expect.stringMatching(/^[a-f0-9]{64}$/u) }) }));
      }
      expect(e3Data(await readGenerationRecords({ project, version: E3_WORKING, mode: "historical" }), "read the immutable owned receipts"))
        .toEqual(mergedRecords);
      return;
    }
    if (unitExecution) {
      await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
      await applyGenerationDesign(project, "fsd", leafScope, emptyGenerationChanges());
      await confirmGenerationLayer(project, "fsd");
      const { value, empty, zero } = unitGroups;
      const firstRun = unitCoverage.requiredRuns[0]!;
      const emptyRun = unitCoverage.requiredRuns[1]!;
      const fileRun = unitCoverage.requiredRuns[2]!;
      const widthRun = widthCoverage.requiredRuns[0]!;
      const unitRuns = (group: string): Specs.TestCoverage["requiredRuns"] => [
        { ...firstRun, execution: { select: { group } } }, emptyRun, fileRun,
      ];
      const selectUnitGroup = (group: string) => {
        const changes = emptyGenerationChanges();
        changes.graph.testCoverage.set = [{ ...unitCoverage, requiredRuns: unitRuns(group) }];
        return applyGenerationDesign(project, "tdd", tddScope, changes);
      };
      const widthRuns: Specs.TestCoverage["requiredRuns"] = [
        { ...widthRun, execution: { select: { group: widthGroup.group }, prepare: ["check_fixture"], timeoutMs: 12_000 } },
      ];
      const prepareWidth = emptyGenerationChanges();
      prepareWidth.graph.testCoverage.set = [{ ...widthCoverage, requiredRuns: widthRuns }];
      await selectUnitGroup("unit_missing");
      await applyGenerationDesign(project, "tdd", widthScope, prepareWidth);
      const listUnit = { mode: "list", file: unitTarget };
      const parentListings = [listUnit, { mode: "list", file: widthTestTarget }];
      expect(captureListings()).toEqual(parentListings);
      const confirmTdd = () => confirmLayer({ project, layer: "tdd" });
      const history = () => readGenerationRecords({ project, version: next, mode: "historical" });
      const revisedWidthDesign = widthDesignBody + " An empty input measures zero without a fallback.";
      const widthTestPath = path.join(workspace.root, widthTestTarget);
      const widthTestBytes = fs.readFileSync(widthTestPath);
      const widthTestMode = fs.statSync(widthTestPath).mode & 0o777;
      // Leave the direct TEST outside the root discussion's usable materials.
      fs.unlinkSync(widthTestPath);
      try {
        await changeChunk(next, "tdd", widthScope, width, widthDesignBody, revisedWidthDesign);
      } finally {
        fs.writeFileSync(widthTestPath, widthTestBytes, { mode: widthTestMode });
      }
      const incompleteDesign = e3Data(await readLayerWorkingState({ project, version: next.id }), "read the uncovered width TEST obligation");
      expect(incompleteDesign?.state.pending).toContainEqual(expect.objectContaining({
        code: "IMPACT_PENDING", file: widthFile, chunk: widthTest,
      }));
      const beforeIncompleteDesign = e3Data(await history(), "read the ledger with an unreviewed width unit design");
      const incomplete = e3Data(await planArtifactReuses({ snapshot: await readDesign(next),
        mutationId: "receipt-design-before-listing", recordedAt: "2026-12-09T12:00:00.000Z" }),
      "determine design eligibility before invoking the TEST listing runner");
      expect(incomplete.targets).toContainEqual(expect.objectContaining({ owner: widthTest, target: widthTestTarget,
        state: "blocked", issue: expect.objectContaining({ code: "GENERATION_INVALID", file: widthFile }) }));
      expect(incomplete.targets).toContainEqual(expect.objectContaining({ owner: unitTest, target: unitTarget, state: "reuse" }));
      expect(incomplete.writes.changes).toEqual([]);
      expect(captureListings()).toEqual(parentListings);
      expect(e3Data(await history(), "check the ledger after the blocked plan")).toEqual(beforeIncompleteDesign);
      await changeChunk(next, "tdd", widthScope, width, revisedWidthDesign, widthDesignBody);
      await applyGenerationDesign(project, "tdd", widthScope, prepareWidth);
      const beforeInvalid = e3Data(await history(), "read the generation history before checking the changed groups");
      expect(await confirmTdd()).toMatchObject({ ok: false, code: "GENERATION_INVALID", details: { effect: "none", issues: [
        expect.objectContaining({ code: "GENERATION_INVALID", chunk: unitTest, field: firstRun.id,
          file: unitTarget, message: expect.stringContaining("unit_missing") }),
      ] } });
      expect(e3Data(await history(), "read history after failed TDD confirmation")).toEqual(beforeInvalid);
      expect(captureListings()).toEqual([...parentListings, listUnit]);

      await selectUnitGroup(zero.group);
      const nextDesign = await readDesign(next);
      expect(nextDesign.graphSchema).toBe("ait-specgraph/2");
      expect(nextDesign.migration).toBeUndefined();
      for (const { file, sha256: documentHash } of designAtDelivery.documents) {
        expect(nextDesign.documents.find(document => document.file === file)?.sha256).toBe(documentHash);
      }
      expect(nextDesign.artifacts).toEqual(designAtDelivery.artifacts);
      expect(nextDesign.edges).toEqual(designAtDelivery.edges);
      expect(nextDesign.testCoverage).toEqual(designAtDelivery.testCoverage.map(row => {
        if (row.test === unitTest) return { ...row, requiredRuns: unitRuns(zero.group) };
        if (row.test === widthTest) return { ...row, requiredRuns: widthRuns };
        return row;
      }));
      expect(e3Data(await confirmTdd(), "confirm TDD with only selection and preparation changes").phase).toBe("tdd-confirm");
      const successorListings = [...parentListings, listUnit, listUnit];
      expect(captureListings()).toEqual(successorListings);

      const { result: discoveryIndex } = await withoutGenerationSpecReads(project, () => captureIndex(next));
      const indexedReuses = e3Data((await verifyIndex(discoveryIndex)).result, "verify the ordinary and unit TEST reuses from the current index");
      expect(indexedReuses.check).toMatchObject({ passed: true, issues: [] });
      expect(indexedReuses.deliveries).toEqual([]);
      expect(indexedReuses.receipts).toEqual([]);
      expect(indexedReuses.reuses).toHaveLength(artifacts.length);
      const proof = (manifest: Evidence.Manifest, id: string) => manifest.sources.find(source => source.id === id);
      const cases = "generation-test-cases", selection = "generation-test-entrypoints", preparation = "generation-test-preparations";
      const discovery = "generation-test-discovery/1";
      const caseName = ({ group, name }: { group: string; name: string }) => group + " > " + name;
      const casesHash = (selected: Array<{ group: string; name: string }>, fileOnly?: { group: string; name: string }) => {
        const groups = selected.map(test => ({ cases: [caseName(test)], id: test.group }))
          .sort((left, right) => left.id.localeCompare(right.id));
        return sha256(JSON.stringify(fileOnly === undefined ? groups : { fileCases: [caseName(fileOnly)], groups }));
      };
      for (const { owner, ownerFile, target, bytes } of artifacts) {
        const previous = mergedRecords.receipts.find(receipt => receipt.owner === owner);
        const parentRecord = mergedRecords.ledger.records.find(record => record.id === previous?.id);
        const reuse = indexedReuses.reuses.find(record => record.owner === owner);
        const currentRecord = indexedReuses.ledger.records.find(record => record.id === reuse?.id);
        if (previous?.artifactAction !== "write" || parentRecord === undefined || reuse === undefined || currentRecord === undefined) {
          throw new Error("Expected the parent receipt and current reuse for " + owner);
        }
        expect(previous).toMatchObject({ owner, ownerFile, target, artifactSha256: sha256(bytes), active: true });
        expect(reuse).toMatchObject({ version: next.id, owner, ownerFile, target, beforeSha256: sha256(bytes), artifactSha256: sha256(bytes), active: true,
          source: { version: E3_VERSION, owner, ownerFile, target, artifactFingerprint: previous.artifactSha256,
            designFingerprint: parentRecord.manifest.fingerprint } });
        expect(fs.readFileSync(path.join(workspace.root, target))).toEqual(Buffer.from(bytes));
        if (owner === implementation || owner === width) {
          expect(currentRecord.manifest.sources.filter(({ id }) => [cases, selection, preparation].includes(id))).toEqual([]);
        } else if (owner === unitTest || owner === widthTest) {
          expect(parentRecord.manifest.sources).toContainEqual(expect.objectContaining({
            id: "generation-design/2:generation-precise-effective-closure:" + owner,
          }));
          const priorFixture = owner === unitTest ? [value, empty] : [widthGroup];
          const currentFixture = owner === unitTest ? [zero, empty] : [widthGroup];
          expect(proof(parentRecord.manifest, cases)).toMatchObject({ version: E3_WORKING,
            sha256: casesHash(priorFixture, owner === unitTest ? zero : undefined) });
          expect(proof(currentRecord.manifest, cases)).toMatchObject({ version: next,
            sha256: casesHash(currentFixture, owner === unitTest ? value : undefined) });
          const priorDiscovery = proof(parentRecord.manifest, discovery);
          expect(priorDiscovery).toMatchObject({ version: E3_WORKING, sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
          expect(proof(currentRecord.manifest, discovery)).toEqual({ ...priorDiscovery, version: next });
          const priorSelection = proof(parentRecord.manifest, selection)?.sha256;
          expect(priorSelection).toMatch(/^[a-f0-9]{64}$/u);
          const currentSelection = proof(currentRecord.manifest, selection);
          expect(currentSelection).toMatchObject({ version: next, sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
          if (owner === widthTest) {
            expect(currentSelection?.sha256).toBe(priorSelection);
            expect(proof(parentRecord.manifest, preparation)).toBeUndefined();
            expect(proof(currentRecord.manifest, preparation)).toMatchObject({ version: next, sha256: sha256(JSON.stringify([
              { argv: ["node", "--check", widthTestTarget], id: widthRun.id, name: "check_fixture" },
            ])) });
          } else {
            expect(currentSelection?.sha256).not.toBe(priorSelection);
          }
        }
      }
      const current = e3Data(await readGenerationRecords({ project, version: next }), "verify the reuses through the full reader");
      expect(current.check).toMatchObject({ passed: true, issues: [] });
      expect(current.reuses).toEqual(indexedReuses.reuses);
      expect(captureListings()).toEqual(successorListings);
      expect(e3Data(await readVersionArtifacts({ project, version: next.id }), "read successor originals").entries).toEqual([]);
      expect(e3Data(await Acceptance.readAcceptanceRecords({ project, version: next.id }), "read successor execution evidence").evidence).toEqual([]);
      expect(e3Data(await readGenerationRecords({ project, version: E3_WORKING, mode: "historical" }), "read the immutable parent receipts"))
        .toEqual(mergedRecords);

      const groupRuns = [
        { owner: unitTest, file: unitTarget, runs: [firstRun.id, emptyRun.id] },
        { owner: widthTest, file: widthTestTarget, runs: [widthRun.id] },
      ];
      const configuredInput = path.join(workspace.root, fallbackDefault);
      const preferredInput = path.join(workspace.root, preferredDefault);
      const projectScript = path.join(workspace.root, runnerTarget);
      const unrelatedInput = path.join(workspace.root, "other.config.ts");
      for (const { file, replacement, stale } of [
        { file: unrelatedInput, replacement: "export default {};\n", stale: false },
        { file: configuredInput, replacement: "export default { test: { isolate: false } };\n", stale: true },
        { file: configuredInput, replacement: null, stale: true },
        { file: preferredInput, replacement: fs.readFileSync(configuredInput), stale: true },
        { file: projectScript, replacement: fs.readFileSync(projectScript, "utf8") + "\n// changed project-owned discovery script\n", stale: true },
        { file: projectScript, replacement: null, stale: true },
      ]) {
        const before = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
        if (replacement === null) fs.unlinkSync(file);
        else fs.writeFileSync(file, replacement);
        try {
          const checked = e3Data((await verifyIndex(discoveryIndex)).result, "verify the actual discovery inputs after changing " + path.basename(file));
          expect(checked.check.passed).toBe(!stale);
          if (stale) {
            expect(checked.check.issues).toEqual(expect.arrayContaining(groupRuns.flatMap(({ owner, file, runs }) =>
              runs.map(field => expect.objectContaining({ chunk: owner, file, field })))));
            expect(checked.check.issues.some(({ chunk }) => chunk === parentTest || chunk === leafTest)).toBe(false);
          }
          expect(checked.ledger).toEqual(indexedReuses.ledger);
          expect(captureListings()).toEqual(successorListings);
        } finally {
          if (before === undefined) fs.unlinkSync(file);
          else fs.writeFileSync(file, before);
        }
      }

      try {
        fs.appendFileSync(unitPath, "// Changed unit TEST bytes with both groups still available.\r\n");
        const drifted = e3Data((await verifyIndex(discoveryIndex)).result, "reject the changed file with both groups still available");
        expect(drifted.check).toMatchObject({ passed: false, issues: expect.arrayContaining([
          expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", chunk: unitTest, file: unitTarget }),
        ]) });
        expect(drifted.check.issues.some(issue => issue.chunk === implementation || issue.file === implementationTarget)).toBe(false);
        expect(captureListings()).toEqual(successorListings);
      } finally {
        fs.writeFileSync(unitPath, unitBytes);
      }
      e3Data(await reopenLayer({ project, layer: "tdd" }), "reopen TDD for a genuine criterion change");
      await changeChunk(next, "tdd", tddScope, unitTest, tddCriterion,
        tddCriterion + "\n2. WHEN 输入含空格 THEN 单测 SHALL 核对空格原样保留。");
      await applyGenerationDesign(project, "tdd", widthScope, emptyGenerationChanges());
      const revised = await readDesign(next);
      expect(revised.testCoverage.find(row => row.test === unitTest)?.requiredRuns).toEqual(unitRuns(zero.group));
      expect(fs.readFileSync(unitPath)).toEqual(unitBytes);
      const changedDesign = e3Data(await planArtifactReuses({ snapshot: revised, mutationId: "receipt-revised-unit-criterion",
        recordedAt: "2026-12-09T12:00:00.000Z" }), "plan reuse with a changed TEST criterion and unchanged groups");
      expect(changedDesign.records.some(record => record.owner === unitTest)).toBe(false);
      expect(changedDesign.targets?.find(record => record.owner === unitTest)).toMatchObject({ target: unitTarget, state: "generate" });

      const consumedWidthContract = (snapshot: Specs.Snapshot, owner: Protocol.ChunkId) => e3Data(SourceSelection.resolveSources({
        current: snapshot, profile: "generation", owner, target: widthFile, prdChanges: [],
      }), "read the real width dependency projection").items
        .filter(item => item.source.chunk === leafDuty && item.projection === "public-interface").map(({ text }) => text).sort();
      const editProvider = async (previous: string, replacement: string, targets: readonly Protocol.ChunkId[]) => {
        expect(e3Data(await reopenLayer({ project, layer: "fsd" }), "reopen the provider interface").phase).toBe("fsd-creating");
        await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
        await changeChunk(next, "fsd", leafScope, leafDuty, previous, replacement);
        await acceptFsdContractImpact(next, leafDuty, targets.length === 0 ? [] : [{ scope: leafScope, targets }]);
        await confirmGenerationLayer(project, "fsd");
        return readDesign(next);
      };
      const scopedSibling = await editProvider("siblingOnly(value: string)", "siblingOnly(value: number)", []);
      const boundaryHashes = (snapshot: Specs.Snapshot) => [...new Set(snapshot.interfaceExports
        .filter(({ boundary }) => boundary === leafDuty).map(({ contractSha256 }) => contractSha256))];
      expect(boundaryHashes(designAtDelivery)).toHaveLength(1);
      expect(boundaryHashes(scopedSibling)).toHaveLength(1);
      expect(boundaryHashes(scopedSibling)).not.toEqual(boundaryHashes(designAtDelivery));
      for (const owner of [width, widthTest]) {
        const previous = consumedWidthContract(designAtDelivery, owner);
        expect(previous.join("\n")).toContain(ancestorCommon);
        expect(previous.join("\n")).toContain(widthDependencyType);
        expect(previous.join("\n")).not.toContain("siblingOnly");
        expect(consumedWidthContract(scopedSibling, owner)).toEqual(previous);
      }
      const siblingPlan = e3Data(await planArtifactReuses({ snapshot: scopedSibling, mutationId: "receipt-unused-sibling-declaration",
        recordedAt: "2026-12-09T12:00:00.000Z" }), "plan after changing only an unused declaration in the shared boundary");
      const widthTargets = [[width, widthTarget], [widthTest, widthTestTarget]] as const;
      for (const [owner, target] of widthTargets) {
        expect(siblingPlan.targets).toContainEqual(expect.objectContaining({ owner, target, state: "reuse" }));
      }
      expect(siblingPlan.targets).toEqual(expect.arrayContaining([implementation, unitTest].map(owner =>
        expect.objectContaining({ owner, state: "blocked", issue: expect.objectContaining({ file: tddFile }) }))));
      expect(captureListings()).toEqual(successorListings);
      await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
      await confirmGenerationLayer(project, "tdd");
      const scopedView = e3Data(await readMutationSnapshot({ project, version: next, selection: { files: [], chunks: [] } }),
        "capture the real successor index after the sibling edit").view;
      const scopedRecords = e3Data(await readIndexedAcceptanceGeneration(scopedView), "verify the scoped reuses in the successor index");
      const widthOwners = [width, widthTest];
      expect(scopedRecords.check.issues.filter(({ chunk, file }) => widthOwners.includes(chunk ?? "") || file === widthFile ||
        file === widthTarget || file === widthTestTarget)).toEqual([]);
      for (const { owner, target, bytes } of artifacts.filter(item => widthOwners.includes(item.owner))) {
        const receipt = mergedRecords.receipts.find(item => item.owner === owner);
        const signed = mergedRecords.ledger.records.find(({ id }) => id === receipt?.id);
        expect(scopedRecords.reuses).toContainEqual(expect.objectContaining({ owner, target, active: true, artifactSha256: sha256(bytes),
          source: expect.objectContaining({ version: E3_VERSION, owner, target, designFingerprint: signed?.manifest.fingerprint }) }));
      }
      const widthReuses = scopedRecords.reuses.filter(({ active, owner }) => active && widthOwners.includes(owner ?? ""));
      expect(widthReuses).toHaveLength(widthTargets.length);
      const fullScopedRecords = e3Data(await readGenerationRecords({ project, version: next, mode: "current" }),
        "verify the precise sibling-edit reuses through the complete reader");
      expect(fullScopedRecords.reuses.filter(({ active, owner }) => active && widthOwners.includes(owner ?? ""))).toEqual(widthReuses);
      expect(fullScopedRecords.check.issues.filter(({ message, chunk, file }) => message.includes("generation-confirmations") ||
        widthOwners.includes(chunk ?? "") || file === widthFile || file === widthTarget || file === widthTestTarget)).toEqual([]);
      expect(fullScopedRecords.ledger).toEqual(scopedRecords.ledger);
      expect(captureListings()).toEqual(successorListings);
      const revisedWidthType = "export type WidthInput = number;";
      const changedType = await editProvider(widthDependencyType, revisedWidthType, [widthDuty]);
      const typePlan = e3Data(await planArtifactReuses({ snapshot: changedType, mutationId: "receipt-used-type-declaration",
        recordedAt: "2026-12-09T12:00:00.000Z" }), "reject the earlier design after changing the actually consumed type");
      for (const [owner, target] of widthTargets) {
        expect(consumedWidthContract(changedType, owner).join("\n")).toContain(revisedWidthType);
        expect(typePlan.targets).toContainEqual(expect.objectContaining({ owner, target, state: "blocked",
          issue: expect.objectContaining({ file: widthFile, code: "GENERATION_INVALID" }) }));
      }
      expect(captureListings()).toEqual(successorListings);
      expect(e3Data(await history(), "read unchanged generation history after planning").ledger.records).toEqual(scopedRecords.ledger.records);
      expect(e3Data(await readGenerationRecords({ project, version: E3_WORKING, mode: "historical" }),
        "read the original generation index after the scoped comparisons").ledger).toEqual(mergedRecords.ledger);
      return;
    }
    if (scenario === "retained-reconfirmation") {
      await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
      await changeChunk(next, "fsd", leafScope, leafDuty, "拼接阶段前缀。", "拼接阶段前缀，空字符串返回 stage:。");
      await confirmGenerationLayer(project, "fsd");
      await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
      await applyGenerationDesign(project, "tdd", widthScope, emptyGenerationChanges());
      const readRound = async () => {
        const working = e3Data(await readLayerWorkingState({ project, version: next.id }), "read the retained ordinary TDD state");
        if (working === null) throw new Error("Expected a working ordinary successor");
        return working.state;
      };
      const selection = { project, version: next, tdd: tddFile };
      const readCurrent = async () => e3Data(await readGenerationRecords({ ...selection, mode: "current" }), "verify the retained TDD reuses");
      const readHistory = async () => e3Data(await readGenerationRecords({ ...selection, mode: "historical" }), "read the retained TDD history");
      const acceptance = (state: Awaited<ReturnType<typeof readRound>>) => state.acceptedFiles.find(({ file }) => file === tddFile);
      const initialRound = await readRound();
      const retained = acceptance(initialRound);
      if (retained === undefined) throw new Error("Expected a real accepted TDD discussion");
      expect(retained).toMatchObject({ layer: "tdd", batchId: null, retainedEpoch: initialRound.epochs.tdd,
        source: { selection: { file: tddFile, graphSchema: "ait-specgraph/2" } },
        confirmationSources: expect.arrayContaining([expect.objectContaining({ source: leafDuty, target: implementation })]),
      });
      await confirmGenerationLayer(project, "tdd");
      expect(acceptance(await readRound())).toEqual(retained);
      const initial = await readCurrent();
      expect(initial).toMatchObject({ check: { passed: true, issues: [] }, deliveries: [], receipts: [] });
      expect(initial.reuses).toHaveLength(2);

      expect(e3Data(await reopenLayer({ project, layer: "tdd" }), "reopen the same TDD without changing its design").phase).toBe("tdd-creating");
      const reopened = await readRound();
      expect(reopened).toMatchObject({ instanceId: initialRound.instanceId,
        historyLength: initialRound.historyLength, historyHead: initialRound.historyHead,
        epochs: { ...initialRound.epochs, tdd: initialRound.epochs.tdd + 1 } });
      expect(acceptance(reopened)).toEqual(retained);
      const snapshot = await readDesign(next);
      const unchanged = e3Image(workspace);
      for (const confirmedRetentions of [[tddFile, tddFile], [leafFile], ["tdd/../outside.md"]]) {
        expect(await planArtifactReuses({ snapshot, confirmedRetentions, mutationId: "receipt-invalid-retention-list",
          recordedAt: "2026-12-14T12:00:00.000Z" })).toMatchObject({ ok: false, code: "USAGE_ERROR",
          details: { effect: "none", issues: [expect.objectContaining({ field: "confirmedRetentions" })] } });
      }
      expect(e3Image(workspace)).toEqual(unchanged);

      const beforeRetry = await readHistory();
      const sourcePath = path.join(workspace.root, retained.source.path);
      fs.renameSync(sourcePath, sourcePath + ".unavailable");
      try {
        expect(await confirmLayer({ project, layer: "tdd" })).toMatchObject({ ok: false, code: "SOURCE_MISSING",
          details: { effect: "none", issues: expect.arrayContaining([expect.objectContaining({ file: retained.source.path })]) } });
      } finally {
        fs.renameSync(sourcePath + ".unavailable", sourcePath);
      }
      expect(await readHistory()).toEqual(beforeRetry);
      expect(acceptance(await readRound())).toEqual(retained);

      await confirmGenerationLayer(project, "tdd");
      const reconfirmed = await readRound();
      expect(reconfirmed).toMatchObject({ epochs: reopened.epochs, historyLength: reopened.historyLength, historyHead: reopened.historyHead });
      expect(acceptance(reconfirmed)).toEqual({ ...retained, retainedEpoch: reopened.epochs.tdd });
      const pair = artifacts.filter(({ ownerFile }) => ownerFile === tddFile);
      const verifyRenewal = async (earlier: typeof initial) => {
        const current = await readCurrent();
        expect(current).toMatchObject({ check: { passed: true, issues: [] }, deliveries: [], receipts: [] });
        const active = current.reuses.filter(reuse => reuse.active);
        expect(active).toHaveLength(pair.length);
        expect(current.reuses).toHaveLength(earlier.reuses.length + pair.length);
        const { view } = e3Data(await readMutationSnapshot({ project, version: next, selection: { files: [], chunks: [] } }),
          "capture the reconfirmed TDD index");
        const indexed = e3Data(await readIndexedAcceptanceGeneration(view), "verify the retained TDD reuses from the index");
        expect(indexed.check.issues.filter(({ chunk, file }) => file === tddFile ||
          pair.some(({ target, owner }) => file === target || chunk === owner))).toEqual([]);
        expect(indexed.reuses.filter(({ active, ownerFile }) => active && ownerFile === tddFile)).toEqual(active);
        for (const previous of earlier.reuses) {
          expect(current.reuses).toContainEqual({ ...previous, active: false });
          expect(current.ledger.activeIds).not.toContain(previous.id);
          expect(current.ledger.records.find(({ id }) => id === previous.id))
            .toEqual(earlier.ledger.records.find(({ id }) => id === previous.id));
        }
        const analysisProof = (records: typeof current, reuseId: string) => records.ledger.records.find(({ id }) => id === reuseId)
          ?.manifest.sources.find(({ id }) => id === "generation-accepted-analysis");
        for (const { owner, target, bytes } of pair) {
          const previous = earlier.reuses.find(item => item.owner === owner && item.active);
          const renewed = active.find(item => item.owner === owner);
          const receipt = mergedRecords.receipts.find(item => item.owner === owner);
          const origin = mergedRecords.ledger.records.find(({ id }) => id === receipt?.id);
          if (receipt?.artifactAction !== "write" || origin === undefined || previous === undefined || renewed === undefined) {
            throw new Error("Expected the original receipt and both ordinary reuses for " + owner);
          }
          expect(renewed).toMatchObject({ owner, ownerFile: tddFile, target, version: next.id,
            beforeSha256: receipt.artifactSha256, artifactSha256: receipt.artifactSha256,
            source: { version: E3_VERSION, owner, ownerFile: tddFile, target, artifactFingerprint: receipt.artifactSha256,
              designFingerprint: origin.manifest.fingerprint } });
          expect(renewed.id).not.toBe(previous.id);
          expect(current.ledger.activeIds).toContain(renewed.id);
          const oldProof = analysisProof(earlier, previous.id), newProof = analysisProof(current, renewed.id);
          expect(oldProof).toMatchObject({ version: next, sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
          expect(newProof).toMatchObject({ ...oldProof, sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
          expect(newProof?.sha256).not.toBe(oldProof?.sha256);
          expect(fs.readFileSync(path.join(workspace.root, target))).toEqual(Buffer.from(bytes));
        }
        return current;
      };
      const carried = await verifyRenewal(initial);

      expect(e3Data(await reopenLayer({ project, layer: "fsd" }), "reopen the successor's FSD to change the accepted source")
        .phase).toBe("fsd-creating");
      await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
      await changeChunk(next, "fsd", leafScope, leafDuty, "拼接阶段前缀，空字符串返回 stage:。",
        "拼接阶段前缀，空字符串返回 stage:。原字符串中的空格保持不变。");
      await confirmGenerationLayer(project, "fsd");
      await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
      await applyGenerationDesign(project, "tdd", widthScope, emptyGenerationChanges());
      const freshRound = await readRound();
      expect(freshRound.instanceId).toBe(reconfirmed.instanceId);
      expect(freshRound.epochs.fsd).toBeGreaterThan(reconfirmed.epochs.fsd);
      expect(freshRound.epochs.tdd).toBeGreaterThan(reconfirmed.epochs.tdd);
      const fresh = acceptance(freshRound);
      const fsdConfirmation = [...(freshRound.confirmations ?? [])].reverse()
        .find(record => record.layer === "fsd" && !record.invalidated);
      if (fresh === undefined || fsdConfirmation === undefined) throw new Error("Expected a fresh TDD discussion under the new FSD confirmation");
      expect(fresh).toMatchObject({ layer: "tdd", batchId: null, retainedEpoch: freshRound.epochs.tdd,
        source: { selection: { file: tddFile, graphSchema: "ait-specgraph/2" } },
        confirmationSources: expect.arrayContaining([expect.objectContaining({
          confirmationId: fsdConfirmation.id, source: leafDuty, target: implementation,
        })]),
      });
      expect(fresh.source.path).not.toBe(retained.source.path);
      expect(fresh.confirmationSources).not.toEqual(retained.confirmationSources);
      await confirmGenerationLayer(project, "tdd");
      expect(acceptance(await readRound())).toEqual(fresh);
      await verifyRenewal(carried);
      expect(e3Data(await readGenerationRecords({ project, version: E3_WORKING, mode: "historical" }), "read the immutable parent receipts"))
        .toEqual(mergedRecords);
      return;
    }
    if (scenario === "tdd-reopen") {
      await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
      await applyGenerationDesign(project, "fsd", leafScope, emptyGenerationChanges());
      await confirmGenerationLayer(project, "fsd");
      const retainTddDesigns = async () => {
        await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
        await applyGenerationDesign(project, "tdd", widthScope, emptyGenerationChanges());
      };
      const readModuleHistory = async () => e3Data(await readGenerationRecords({
        project, version: next, owner: parentTest, target: parentTarget, mode: "historical",
      }), "read the successor module TEST history");
      const readRound = async () => {
        const working = e3Data(await readLayerWorkingState({ project, version: next.id }), "read the successor round");
        if (working === null) throw new Error("Expected an active successor round");
        return working.state;
      };
      await retainTddDesigns();
      await confirmGenerationLayer(project, "tdd");
      const initial = e3Data((await readIndexed(next)).result, "verify the original baseline reuses");
      expect(initial.check).toMatchObject({ passed: true, issues: [] });
      const prior = initial.reuses.find(({ owner, active }) => owner === parentTest && active);
      const priorEvidence = initial.ledger.records.find(({ id }) => id === prior?.id);
      if (prior === undefined || priorEvidence === undefined) throw new Error("Expected the verified baseline module reuse");
      expect(prior).toMatchObject({ owner: parentTest, ownerFile: parentFile, target: parentTarget, artifactSha256: sha256(parentBytes),
        source: { version: E3_VERSION, owner: parentTest, ownerFile: parentFile, target: parentTarget, artifactFingerprint: sha256(parentBytes) } });
      expect(e3Data(await readVersionArtifacts({ project, version: next.id }), "read originals after baseline reuse").entries).toEqual([]);

      const prepareWrite = () => prepareGeneration({ project, version: next.id, owner: implementation, output: "memory" });
      const prepared = e3Data(await prepareWrite(), "prepare an ordinary write before reopening TDD");
      if (prepared.mode !== "prepare") throw new Error("Expected an ordinary write delivery");
      const first = prepared.delivery;
      const selectedOriginals = e3Data(await readVersionArtifacts({ project, version: next.id }), "read the first ordinary original");
      const [saved] = selectedOriginals.entries;
      if (saved?.state !== "git") throw new Error("Expected a reference to the original code commit");
      expect(selectedOriginals.entries).toEqual([expect.objectContaining({ owner: implementation, ownerFile: tddFile,
        target: implementationTarget, sha256: sha256(implementationBytes), commit: confirmed.binding.hostCommit })]);
      expect(first.record.beforeRestoreRef).toBe("project-docs/.meta/generation/" + next.id + "/originals.json");
      expect(first.record.beforeArtifactSha256).toBe(saved.sha256);
      e3Data(await resolveGenerationToken({ project, generationToken: first.token }), "resolve the first ordinary write token");

      const intermediate = Buffer.concat([implementationBytes, Buffer.from("// Bytes before the next delivery.\r\n")]);
      fs.writeFileSync(implementationPath, intermediate);
      const preparedAgain = e3Data(await prepareWrite(), "prepare the same target after an actual byte change");
      if (preparedAgain.mode !== "prepare") throw new Error("Expected a second ordinary write delivery");
      const { record: latest, token } = preparedAgain.delivery;
      expect(latest).toMatchObject({ owner: implementation, ownerFile: tddFile, target: implementationTarget,
        beforeRestoreRef: first.record.beforeRestoreRef, beforeArtifactSha256: sha256(intermediate) });
      expect(latest.id).not.toBe(first.record.id);
      expect(await resolveGenerationToken({ project, generationToken: first.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
      const redelivery = e3Data(await readGenerationRecords({ project, version: next, target: implementationTarget,
        mode: "historical" }), "read the two actual ordinary deliveries");
      expect(redelivery.deliveries).toEqual(expect.arrayContaining([{ ...first.record, active: false }, latest]));
      for (const delivery of [first.record, latest]) {
        const entry = redelivery.ledger.records.find(({ id }) => id === delivery.id);
        if (entry === undefined) throw new Error("Expected the exact delivery record " + delivery.id);
        expect(e3Data(decodeGenerationPayload(entry), "read the actual delivery payload")).toMatchObject({ type: "delivery",
          restoreSha256: saved.sha256, expected: { artifacts: [{ path: implementationTarget, sha256: delivery.beforeArtifactSha256 }] } });
      }
      expect(e3Data(await readVersionArtifacts({ project, version: next.id }), "read first originals after redelivery"))
        .toEqual(selectedOriginals);
      const wrongTarget = await planArtifactRestore({ project, version: next, targets: [unitTarget] });
      expect(wrongTarget).toMatchObject({ ok: false, code: "SOURCE_MISSING",
        details: { issues: [expect.objectContaining({ file: unitTarget })] } });
      expect(fs.readFileSync(implementationPath)).toEqual(intermediate);
      const restore = e3Data(await planArtifactRestore({ project, version: next, targets: [implementationTarget] }),
        "read the recovery plan for the exact saved target");
      expect(restore.invalidateDeliveryIds).toEqual([latest.id]);
      const [restored] = restore.writes.changes;
      expect(restore.writes.changes).toHaveLength(1);
      if (restored?.action !== "write") throw new Error("Expected the original bytes to be restored");
      expect(restored).toMatchObject({ path: implementationTarget,
        before: { state: "loaded", sha256: sha256(intermediate) }, afterMode: saved.mode });
      expect(Buffer.from(restored.bytes)).toEqual(implementationBytes);
      // The existing TDD reopen still exercises token invalidation after the file is restored.
      await e3Apply([restore.writes], "restore the original ordinary artifact bytes");
      expect(fs.readFileSync(implementationPath)).toEqual(implementationBytes);
      expect(fs.readFileSync(unitPath)).toEqual(unitBytes);
      e3Data(await resolveGenerationToken({ project, generationToken: token }), "resolve the latest ordinary write token");
      const beforeReopen = await readRound();
      const designBeforeReopen = await readDesign(next);
      expect(e3Data(await reopenLayer({ project, layer: "tdd" }), "reopen only TDD").phase).toBe("tdd-creating");
      await retainTddDesigns();
      expect(await readRound()).toMatchObject({ instanceId: beforeReopen.instanceId,
        epochs: { ...beforeReopen.epochs, tdd: beforeReopen.epochs.tdd + 1 } });
      expect((await readDesign(next)).revision).toBe(designBeforeReopen.revision);
      const beforeRenewal = await readModuleHistory();
      expect(beforeRenewal.reuses).toEqual([prior]);

      const modulePath = path.join(workspace.root, parentTarget);
      const originalBytes = fs.readFileSync(modulePath);
      try {
        fs.appendFileSync(modulePath, "// changed module TEST bytes\r\n");
        const withDrift = e3Image(workspace);
        expect(await confirmLayer({ project, layer: "tdd" })).toMatchObject({ ok: false, code: "IMPACT_UNRESOLVED",
          details: { issues: expect.arrayContaining([expect.objectContaining({ code: "GENERATION_INVALID", file: parentFile, chunk: parentTest })]) } });
        expect(await readModuleHistory()).toEqual(beforeRenewal);
        expect(e3Image(workspace)).toEqual(withDrift);
      } finally {
        fs.writeFileSync(modulePath, originalBytes);
      }

      await confirmGenerationLayer(project, "tdd");
      const renewedRecords = e3Data((await readIndexed(next)).result, "verify the renewed module reuse from the index");
      expect(renewedRecords.check).toMatchObject({ passed: true, issues: [] });
      const renewed = renewedRecords.reuses.find(({ owner, active }) => owner === parentTest && active);
      const renewedEvidence = renewedRecords.ledger.records.find(({ id }) => id === renewed?.id);
      if (renewed === undefined || renewedEvidence === undefined) throw new Error("Expected the renewed module TEST evidence");
      expect(renewed.id).not.toBe(prior.id);
      expect(renewed.designFingerprint).not.toBe(prior.designFingerprint);
      expect(renewed).toMatchObject({ owner: prior.owner, ownerFile: prior.ownerFile, target: prior.target,
        beforeSha256: prior.beforeSha256, artifactSha256: prior.artifactSha256, source: prior.source });
      const previousSources = priorEvidence.manifest.sources.filter(({ id }) => id !== "generation-instance");
      expect(renewedEvidence.manifest.policyVersion).toBe(priorEvidence.manifest.policyVersion);
      expect(renewedEvidence.manifest.sources.filter(({ id }) => id !== "generation-instance")).toEqual(previousSources);
      expect(renewedEvidence.manifest.sources.find(({ id }) => id === "generation-instance")?.sha256)
        .not.toBe(priorEvidence.manifest.sources.find(({ id }) => id === "generation-instance")?.sha256);
      const renewedHistory = await readModuleHistory();
      expect(renewedHistory.reuses).toHaveLength(2);
      expect(renewedHistory.reuses).toContainEqual({ ...prior, active: false });
      expect(renewedHistory.reuses).toContainEqual(renewed);
      expect(renewedHistory.ledger.records.find(({ id }) => id === prior.id)).toEqual(priorEvidence);
      expect(renewedHistory.deliveries).toEqual([]);
      expect(renewedHistory.receipts).toEqual([]);
      expect(fs.readFileSync(modulePath)).toEqual(originalBytes);
      expect(await resolveGenerationToken({ project, generationToken: token })).toMatchObject({ ok: false, code: "STALE_INPUT" });

      const beforeRepeat = e3Image(workspace);
      const repeated = e3Data(await planArtifactReuses({ snapshot: await readDesign(next),
        mutationId: "receipt-repeat-after-tdd-reopen", recordedAt: "2026-11-29T12:00:00.000Z" }), "replan the verified same-round reuses");
      expect(repeated.records).toContainEqual(renewed);
      expect(repeated.writes.changes).toEqual([]);
      expect(await readModuleHistory()).toEqual(renewedHistory);
      expect(e3Image(workspace)).toEqual(beforeRepeat);
      expect(e3Data(await Acceptance.readAcceptanceRecords({ project, version: next.id }), "read TEST results before final confirmation").evidence)
        .toEqual([]);
      const config = e3Data(await Acceptance.configureAcceptance({ project, command: "node",
        publicPlan: { protocol: "spec-evolution/1", version: next.id, runs: configuredRuns } }), "configure all successor TEST runs");
      expect(config.check.passed).toBe(true);
      const finished = e3Data(await confirmVersion({ project, version: next.id, accepted: true }), "run every TEST in the reopened iteration");
      expect(finished.acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0 });
      expect(finished.acceptance.evidence).toHaveLength(configuredRuns.length);
      for (const { id, testChunkId } of configuredRuns) {
        expect(finished.acceptance.evidence).toContainEqual(expect.objectContaining({ runId: id, target: testChunkId,
          status: "passed", startedAt: expect.any(String), exitCode: 0 }));
      }
      return;
    }

    const schedule = emptyGenerationChanges();
    schedule.graph.testCoverage.set = [{ ...leafCoverage, unitTargets: leafUnitTargets,
      requiredRuns: [{ id: "receipt_leaf_rescheduled", scenario: null }] }];
    await applyGenerationDesign(project, "fsd", leafScope, schedule);
    const reuse = (snapshot: Specs.Snapshot, mutationId: string) => planArtifactReuses({ snapshot, mutationId,
      recordedAt: "2026-11-29T12:00:00.000Z" });
    const acceptCurrentTdds = async () => {
      await applyGenerationDesign(project, "tdd", widthScope, emptyGenerationChanges());
      await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
    };
    const scheduled = await readDesign(next);
    expect(scheduled.testCoverage.find(({ test }) => test === leafTest)?.requiredRuns.map(({ id }) => id))
      .toEqual(["receipt_leaf_rescheduled"]);
    expect(scheduled.testCoverage.find(({ test }) => test === parentTest)).toEqual({ ...parentCoverage, childTests: [leafTest] });
    expect(scheduled.artifacts.find(({ owner }) => owner === parentTest)).toEqual({ owner: parentTest, target: parentTarget });
    expect(sha256(fs.readFileSync(path.join(workspace.root, parentTarget)))).toBe(sha256(parentBytes));
    const expected = { owner: parentTest, ownerFile: parentFile, target: parentTarget, artifactSha256: sha256(parentBytes),
      source: expect.objectContaining({ version: E3_VERSION, owner: parentTest, ownerFile: parentFile, target: parentTarget }) };
    const readScheduledHistory = async (version: Protocol.VersionRef) =>
      e3Data(await readGenerationRecords({ project, version, mode: "historical" }), "read the actual generation history");
    const beforeSchedule = await readScheduledHistory(next);
    const afterSchedule = e3Data(await reuse(scheduled, "receipt-child-schedule"), "reuse despite child scheduling");
    expect(afterSchedule.records).toContainEqual(expect.objectContaining({ ...expected, active: false }));
    expect(afterSchedule.records).toContainEqual(expect.objectContaining({ owner: leafTest, target: leafTarget, active: false }));
    for (const [owner, target] of [[parentTest, parentTarget], [leafTest, leafTarget]] as const) {
      const preview = afterSchedule.records.find(record => record.owner === owner && record.target === target);
      if (preview === undefined) throw new Error("Expected a reuse preview for " + target);
      expect(preview.active).toBe(false);
      expect(afterSchedule.targets?.find(record => record.owner === owner))
        .toMatchObject({ state: "reuse", target, evidenceId: preview.id });
      expect(afterSchedule.evidenceRecords.some(({ id }) => id === preview.id)).toBe(true);
      expect([...beforeSchedule.ledger.records, ...mergedRecords.ledger.records].some(({ id }) => id === preview.id)).toBe(false);
    }
    expect(await readScheduledHistory(next)).toEqual(beforeSchedule);
    expect((await readScheduledHistory(E3_WORKING)).ledger).toEqual(mergedRecords.ledger);
    expect(afterSchedule.targets?.some(({ state }) => state === "blocked")).toBe(true);
    expect(afterSchedule.writes.changes).toEqual([]);

    const beforeWrongOwner = e3Image(workspace);
    expect(generationRecordOwner(scheduled, { owner: leafTest, ownerFile: leafFile, target: parentTarget }))
      .toMatchObject({ ok: false, code: "TARGET_NOT_UNIQUE",
        details: { effect: "none", issues: [expect.objectContaining({ file: parentTarget })] } });
    expect(e3Image(workspace)).toEqual(beforeWrongOwner);

    async function confirmRequirementChange(previous: string, nextText: string): Promise<void> {
      expect(e3Data(await reopenLayer({ project, layer: "prd" }), "reopen the parent module requirement").phase).toBe("prd-creating");
      await changeChunk(next, "prd", prdScope, requirementId, previous, nextText);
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
    await applyGenerationDesign(project, "fsd", leafScope, emptyGenerationChanges());
    await confirmGenerationLayer(project, "fsd");
    await acceptCurrentTdds();
    const accepted = await readDesign(next);
    const proposal = e3Data(await reuse(accepted, "receipt-reviewed-module-source"), "reuse with the correctly accepted FSD design");
    const record = proposal.records.find(({ owner }) => owner === parentTest);
    expect(record).toMatchObject({ ...expected, active: true, beforeSha256: sha256(parentBytes) });
    expect(proposal.targets?.filter(({ state }) => state === "blocked")).toEqual([]);
    expect(proposal.writes.changes.length).toBeGreaterThan(0);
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
    const { result: scheduledIndex } = await withoutGenerationSpecReads(project, () => captureIndex(next));
    const indexedReuse = e3Data((await verifyIndex(scheduledIndex)).result, "verify the module's actual reuse from the TEST index");
    expect(indexedReuse.ledger.version).toBe(next.id);
    expect(indexedReuse.reuses).toContainEqual(record);
    expect(indexedReuse.receipts.some(({ owner }) => owner === parentTest)).toBe(false);
    expect(indexedReuse.check.issues.filter(({ file, chunk }) => file === parentTarget || file === parentFile || chunk === parentTest))
      .toEqual([]);
    const parentPath = path.join(workspace.root, parentTarget);
    fs.appendFileSync(parentPath, "// drifted actual original bytes\r\n");
    const drift = e3Image(workspace);
    const refused = e3Data(await readGenerationRecords({ project, version: next, owner: parentTest,
      target: parentTarget, observed: { snapshot: accepted } }), "reject the drifted original");
    expect(refused.check).toMatchObject({ passed: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: parentTarget })]),
    });
    const indexedDrift = e3Data((await verifyIndex(scheduledIndex)).result, "reject changed bytes on the reused module TEST");
    expect(indexedDrift.check).toMatchObject({ passed: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: parentTarget })]),
    });
    expect(e3Image(workspace)).toEqual(drift);

    const reviseDesign = async (layer: "fsd" | "tdd", scope: typeof parentScope | typeof leafScope | typeof widthScope,
      revisions: readonly { id: string; before: string; after: string }[]) => {
      const snapshot = await readDesign(next);
      const document = snapshot.documents.find(({ file }) => file === scope.file)!;
      const changes = emptyGenerationChanges();
      for (const { id, before, after } of revisions) {
        const source = snapshot.chunks.find(chunk => chunk.id === id)!;
        expect(source.content).toContain(before);
        changes.decisions.push({ id, action: "modify", before: {
          file: scope.file, documentSha256: document.sha256, range: document.chunks.find(range => range.id === id)!,
        }, content: source.content.replace(before, after), reason: generationRequest });
      }
      const discussion = e3Data(await reviewLayer({ project, layer, request: generationRequest, scope }), "review " + scope.file);
      if (verifyLeafInterface && scope.kind === "fsd") expect(discussion.input.requiredDecisions).toContain(parentDuty);
      const applied = e3Data(await applyLayerDecision({ project, layer, request: generationRequest, changes,
        contextToken: discussion.contextToken }), "accept " + scope.file);
      return { before: snapshot, discussion, applied };
    };

    fs.writeFileSync(parentPath, parentBytes);
    await confirmRequirementChange("系统 SHALL 返回完整值。", "系统 SHALL 返回完整值，包含空输入的结果，并保持输入顺序。");
    if (verifyLeafInterface) {
      await reviseDesign("fsd", parentScope, [{ id: parentDuty, before: "子模块提供显示值。",
        after: "子模块提供显示值和输入宽度，空字符串仍生成阶段前缀。" }]);
    } else {
      // Review the selected module again while preserving its public interface and implementation.
      await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
    }
    const beforeCriterionEdit = await readDesign(next);
    const previousTest = beforeCriterionEdit.chunks.find(({ id }) => id === parentTest)!;
    const testDocument = beforeCriterionEdit.documents.find(({ file }) => file === parentFile)!;
    const criterion = emptyGenerationChanges();
    criterion.decisions.push({ id: parentTest, action: "modify", before: {
      file: parentFile, documentSha256: testDocument.sha256, range: testDocument.chunks.find(({ id }) => id === parentTest)!,
    }, content: previousTest.content.replace("核对值与顺序", "核对值、顺序及空输入的结果"), reason: generationRequest });
    await applyGenerationDesign(project, "fsd", parentScope, criterion);
    if (verifyLeafInterface) {
      await changeChunk(next, "fsd", leafScope, widthDuty, "测量输入宽度。", "测量输入宽度。私有说明增加一个示例。雪 🧪。");
    }
    await confirmGenerationLayer(project, "fsd");
    if (verifyLeafInterface) await acceptCurrentTdds();
    const changedCriterion = await readDesign(next);
    expect(changedCriterion.chunks.find(({ id }) => id === parentTest)?.content).toContain("核对值、顺序及空输入的结果");
    expect(sha256(fs.readFileSync(parentPath))).toBe(sha256(parentBytes));
    const afterCriterionEdit = e3Data(await reuse(changedCriterion, "receipt-parent-criterion-edit"), "reject reuse after an actual criterion edit");
    expect(afterCriterionEdit.records.some(({ owner }) => owner === parentTest)).toBe(false);
    const indexedCriterion = e3Data((await readIndexed(next)).result, "reject the old indexed evidence after a managed TEST edit");
    expect(indexedCriterion.check).toMatchObject({ passed: false, issues: expect.arrayContaining([
      expect.objectContaining({ code: "GENERATION_INVALID", file: parentTarget, chunk: parentTest }),
    ]) });

    if (verifyLeafInterface) {
      expect(changedCriterion.migration).toBeUndefined();
      expect(changedCriterion.interfaceExports.some(({ boundary }) => boundary === parentDuty)).toBe(false);
      const retainedSection = e3Data(ChunkParsing.readChunk({ snapshot: changedCriterion, chunk: parentDuty, projection: "public-interface" }),
        "read the unchanged interface after the admitted prose edit");
      expect(retainedSection).toMatchObject({ state: "present", content: publicSection.content });
      expect(retainedSection.source.sha256).not.toBe(publicSection.source.sha256);

      const provider = (snapshot: Specs.Snapshot) => e3Data(ChunkParsing.readChunk({ snapshot, chunk: widthDuty,
        projection: "public-interface" }), "read the sibling provider's complete interface");
      const originalProvider = provider(designAtDelivery);
      const currentProvider = provider(changedCriterion);
      if (originalProvider.state !== "present" || currentProvider.state !== "present") {
        throw new Error("Expected the full width interface in both versions");
      }
      expect(currentProvider.content).toBe(originalProvider.content);
      expect(currentProvider.source.sha256).not.toBe(originalProvider.source.sha256);
      const dependentArtifacts = artifacts.filter(({ owner }) => owner === implementation || owner === unitTest);
      for (const { owner, ownerFile, target, bytes } of dependentArtifacts) {
        const consumed = (snapshot: Specs.Snapshot) => e3Data(SourceSelection.resolveSources({ current: snapshot,
          profile: "generation", owner, target: ownerFile, prdChanges: [] }), "resolve the real consumed interface").items
          .filter(item => item.view === "current" && item.projection === "public-interface" && item.source.chunk === widthDuty);
        for (const [snapshot, section] of [[designAtDelivery, originalProvider], [changedCriterion, currentProvider]] as const) {
          const items = consumed(snapshot);
          expect(items).toHaveLength(1);
          expect(items[0]).toMatchObject({ source: section.source, text: section.content });
          expect(items[0]?.ranges).toBeUndefined();
        }
        const receipt = mergedRecords.receipts.find(item => item.owner === owner);
        const origin = mergedRecords.ledger.records.find(item => item.id === receipt?.id);
        expect(origin?.manifest.sources).toContainEqual(expect.objectContaining({ kind: "chunk", id: widthDuty,
          projection: "public-interface", version: E3_WORKING, sha256: originalProvider.source.sha256 }));
        const reuse = afterCriterionEdit.records.find(item => item.owner === owner);
        expect(reuse).toMatchObject({ owner, ownerFile, target, artifactSha256: sha256(bytes),
          source: { version: E3_VERSION, owner, target, designFingerprint: origin?.manifest.fingerprint } });
        expect(afterCriterionEdit.evidenceRecords.find(({ id }) => id === reuse?.id)?.manifest.sources)
          .toContainEqual(expect.objectContaining({ kind: "chunk", id: widthDuty, projection: "public-interface",
            version: next, sha256: currentProvider.source.sha256 }));
        expect(fs.readFileSync(path.join(workspace.root, target))).toEqual(Buffer.from(bytes));
      }
      const readLeafResult = async () => {
        const capture = e3Data(await readMutationSnapshot({ project, version: next, selection: { files: [], chunks: [] } }),
          "capture current indexed generation sources");
        return e3Data(await readIndexedAcceptanceGeneration(capture.view), "verify the indexed leaf module reuse");
      };
      const leafIssues = (records: Awaited<ReturnType<typeof readLeafResult>>) => records.check.issues.filter(({ file, chunk }) =>
        file === leafFile || file === leafTarget || chunk === leafTest);
      const persistAndVerifyLeafReuse = async (plan: typeof afterCriterionEdit) => {
        const leafReuse = plan.records.find(({ owner }) => owner === leafTest);
        if (leafReuse === undefined) throw new Error("Expected a reuse of the leaf module TEST");
        expect(leafReuse).toMatchObject({ owner: leafTest, ownerFile: leafFile, target: leafTarget, artifactSha256: leafReceipt.artifactSha256,
          source: { owner: leafTest, ownerFile: leafFile, target: leafTarget, artifactFingerprint: leafReceipt.artifactSha256 } });
        expect(plan.evidenceRecords.find(({ id }) => id === leafReuse.id)?.manifest.sources).toContainEqual({
          kind: "chunk", id: parentDuty, view: "current", projection: "public-interface", version: next,
          state: "loaded", sha256: sha256(publicSection.content),
        });
        expect(leafReuse.active).toBe(true);
        expect(plan.targets?.filter(({ state }) => state === "blocked")).toEqual([]);
        expect(plan.writes.changes.length).toBeGreaterThan(0);
        await e3Apply([plan.writes], "persist the real leaf module reuse");
        const beforeRead = e3Image(workspace);
        const retainedReuse = await readLeafResult();
        expect(retainedReuse.reuses).toContainEqual(leafReuse);
        expect(leafIssues(retainedReuse)).toEqual([]);
        expect(e3Image(workspace)).toEqual(beforeRead);
        return { leafReuse, records: retainedReuse };
      };
      const { leafReuse: proseReuse, records: publicReuseCheck } = await persistAndVerifyLeafReuse(afterCriterionEdit);
      const consumesWidth = ({ owner }: { owner?: Protocol.ChunkId }) => owner === implementation || owner === unitTest;
      const consumerReuses = publicReuseCheck.reuses.filter(consumesWidth);
      const byId = (left: { id: string }, right: { id: string }) => left.id.localeCompare(right.id);
      const currentReuses = afterCriterionEdit.records.filter(consumesWidth).sort(byId);
      expect(currentReuses).toHaveLength(2);
      expect(consumerReuses.filter(({ active }) => active)).toEqual(currentReuses);
      const earlierReuses = proposal.records.filter(consumesWidth).sort(byId);
      expect(earlierReuses).toHaveLength(2);
      expect(consumerReuses.filter(({ active }) => !active)).toEqual(earlierReuses.map(record => ({ ...record, active: false })));
      for (const { id } of earlierReuses) {
        expect(publicReuseCheck.ledger.activeIds).not.toContain(id);
        expect(publicReuseCheck.ledger.records.find(record => record.id === id))
          .toEqual(proposal.evidenceRecords.find(record => record.id === id));
      }
      expect(publicReuseCheck.check.issues.filter(({ chunk, file }) => chunk === implementation || chunk === unitTest || file === tddFile))
        .toEqual([]);
      expect(e3Data(await readGenerationRecords({ project, version: E3_WORKING, mode: "historical" }),
        "read the immutable source generation index").ledger).toEqual(mergedRecords.ledger);

      await confirmRequirementChange("包含空输入的结果，并保持输入顺序。",
        "包含空输入的结果，并保持输入顺序；空字符串的宽度为零。");
      await applyGenerationDesign(project, "fsd", parentScope, emptyGenerationChanges());
      await applyGenerationDesign(project, "fsd", leafScope, emptyGenerationChanges());
      await confirmGenerationLayer(project, "fsd");
      await acceptCurrentTdds();
      const beforeInterfaceEdit = await readDesign(next);
      const currentPlan = e3Data(await reuse(beforeInterfaceEdit, "receipt-before-parent-signature"), "plan a leaf reuse in the reopened round");
      const { leafReuse } = await persistAndVerifyLeafReuse(currentPlan);
      expect(leafReuse.id).not.toBe(proseReuse.id);
      await confirmRequirementChange("空字符串的宽度为零。",
        "空字符串的宽度为零。\n2. WHEN 调用方向公开的 format 接口传入 string 或 number 值 THEN 系统 SHALL 通过同一签名接受两种输入并返回带前缀的字符串。");
      await reviseDesign("fsd", parentScope, [{ id: parentDuty, before: "format(value: string)", after: "format(value: string | number)" }]);
      const changedSignature = await readDesign(next);
      expect(e3Data(ChunkParsing.readChunk({ snapshot: changedSignature, chunk: parentDuty, projection: "public-interface" }),
        "read the newly edited public signature")).toMatchObject({ state: "present", content: expect.stringContaining("format(value: string | number)") });
      const beforeChangedRead = e3Image(workspace);
      const refusedSignature = e3Data(await reuse(changedSignature, "receipt-changed-parent-signature"), "deny leaf reuse with a changed signature");
      expect(refusedSignature.targets?.find(({ owner }) => owner === leafTest)).toMatchObject({ target: leafTarget, state: "blocked",
        issue: expect.objectContaining({ file: leafFile, code: "GENERATION_INVALID" }) });
      const staleReuse = await readLeafResult();
      expect(staleReuse.reuses).toContainEqual({ ...leafReuse, active: false });
      expect(leafIssues(staleReuse)).toContainEqual(expect.objectContaining({ code: "GENERATION_INVALID", file: leafTarget, chunk: leafTest }));
      expect(sha256(fs.readFileSync(path.join(workspace.root, leafTarget)))).toBe(leafReuse.artifactSha256);
      expect(e3Image(workspace)).toEqual(beforeChangedRead);
      return;
    }

    await confirmRequirementChange("包含空输入的结果，并保持输入顺序。",
      "包含空输入的结果，并保持输入顺序；空字符串的宽度为零。");
    await reviseDesign("fsd", parentScope, [{ id: parentDuty, before: "子模块提供显示值。",
      after: "子模块提供显示值和输入宽度，空字符串仍生成阶段前缀。" }]);
    await reviseDesign("fsd", leafScope, [
      { id: leafDuty, before: "拼接阶段前缀。", after: "拼接阶段前缀，空字符串返回 stage:。" },
      { id: widthDuty, before: "测量输入宽度。", after: "测量输入宽度，空字符串的宽度为零。" },
    ]);
    await confirmGenerationLayer(project, "fsd");

    const workingState = async () => {
      const capture = e3Data(await readLayerWorkingState({ project, version: next.id }), "read successor TDD state");
      if (capture === null) throw new Error("Expected successor TDD state");
      return capture.state;
    };
    await applyGenerationDesign(project, "tdd", tddScope, emptyGenerationChanges());
    const beforeWidthWrite = await workingState();
    const retained = beforeWidthWrite.acceptedFiles.find(({ file }) => file === tddFile);
    expect(retained).toMatchObject({ layer: "tdd", batchId: null, retainedEpoch: beforeWidthWrite.epochs.tdd,
      source: { selection: { file: tddFile, graphSchema: "ait-specgraph/2" } },
      confirmationSources: expect.arrayContaining([expect.objectContaining({ source: leafDuty, target: implementation })]),
    });
    expect(retained?.source.selection?.files).not.toContain(widthFile);
    const widthTestPath = path.join(workspace.root, widthTestTarget);
    const widthTestBytes = fs.readFileSync(widthTestPath);
    const revisedWidth = widthDesignBody + " An empty string has width zero.";
    const { before: widthBefore, discussion, applied } = await reviseDesign("tdd", widthScope,
      [{ id: width, before: widthDesignBody, after: revisedWidth }]);
    expect(discussion.input.testArtifact).toEqual({ state: "loaded", target: widthTestTarget,
      content: widthTestBytes.toString("utf8"), sha256: sha256(widthTestBytes) });
    expect(discussion.input.requiredDecisions).toEqual(expect.arrayContaining([width, widthTest]));
    const reviewedWidth = discussion.input.upstreamChanges.find(({ source }) => source === widthDuty);
    expect(reviewedWidth).toMatchObject({ confirmationId: expect.any(String), targetChunks: expect.arrayContaining([width, widthTest]) });
    expect(applied).toMatchObject({ changed: [width], retained: [] });
    const widthAfter = await readDesign(next);
    expect(widthAfter.chunks.find(({ id }) => id === width)?.content).toContain(revisedWidth);
    const unchangedBodies = (snapshot: Specs.Snapshot) => snapshot.chunks.filter(({ id }) => id !== width)
      .map(({ id, content }) => ({ id, content }));
    expect(unchangedBodies(widthAfter)).toEqual(unchangedBodies(widthBefore));
    expect(widthAfter.testCoverage).toEqual(widthBefore.testCoverage);
    expect(widthAfter.artifacts).toEqual(widthBefore.artifacts);
    expect(fs.readFileSync(widthTestPath)).toEqual(widthTestBytes);

    const afterWidthWrite = await workingState();
    expect(afterWidthWrite.acceptedFiles.find(({ file }) => file === widthFile)).toMatchObject({
      layer: "tdd", batchId: expect.any(String),
      confirmationSources: expect.arrayContaining([width, widthTest].map(target => ({
        confirmationId: reviewedWidth?.confirmationId, source: widthDuty, target,
      }))),
    });
    expect(afterWidthWrite.acceptedFiles.filter(({ file }) => file !== widthFile))
      .toEqual(beforeWidthWrite.acceptedFiles.filter(({ file }) => file !== widthFile));
    expect(afterWidthWrite.epochs.tdd).toBe(beforeWidthWrite.epochs.tdd + 1);
    expect(afterWidthWrite.pending.filter(({ file, chunk }) => file === widthFile || chunk === widthTest)).toEqual([]);
    await confirmGenerationLayer(project, "tdd");
    const confirmedTdd = await workingState();
    expect(confirmedTdd.epochs.tdd).toBe(afterWidthWrite.epochs.tdd);
    expect(confirmedTdd.acceptedFiles.find(({ file }) => file === tddFile)).toEqual(retained);

    const whole = vi.spyOn(fs.promises, "readFile");
    const ranges = vi.spyOn(fs.promises, "open");
    boundary.readCounts.clear();
    boundary.trackReads = true;
    try {
      for (const { owner, target, bytes } of [
        { owner: implementation, target: implementationTarget, bytes: "// Keep the stage prefix for an empty string.\r\n" },
        { owner: unitTest, target: unitTarget,
          bytes: "require('node:assert/strict').equal(require('../src/receipt-value.cjs').format(''), 'stage:');\r\n" },
      ]) {
        const prepared = e3Data(await prepareGeneration({ project, version: next.id, owner, output: "memory" }),
          "deliver the retained design for " + owner);
        if (prepared.mode !== "prepare" || prepared.delivery.output !== "memory") throw new Error("Expected a memory delivery");
        const { delivery } = prepared;
        expect(delivery.record).toMatchObject({ owner, ownerFile: tddFile, target });
        expect(delivery.content).not.toContain(widthDesignBody);
        const artifactPath = path.join(workspace.root, target);
        fs.appendFileSync(artifactPath, bytes);
        const completed = e3Data(await completeGeneration({ project, generationToken: delivery.token, changedFiles: [target] }),
          "record the retained design receipt for " + owner);
        if (completed.mode !== "result") throw new Error("Expected a real successor receipt");
        expect(completed.receipt).toMatchObject({ owner, ownerFile: tddFile, target, version: next,
          deliveryId: delivery.record.id, artifactAction: "write", artifactSha256: sha256(fs.readFileSync(artifactPath)), active: true });
      }
      const opened = [
        ...boundary.readCounts.keys(), ...whole.mock.calls.map(([file]) => file), ...ranges.mock.calls.map(([file]) => file),
      ].map(file => path.basename(file instanceof URL ? fileURLToPath(file) : String(file)));
      expect(opened).not.toContain(path.basename(widthFile));
    } finally {
      boundary.trackReads = false;
      boundary.readCounts.clear();
      ranges.mockRestore();
      whole.mockRestore();
    }

    if (retained === undefined) throw new Error("Expected the TDD analysis shared by the implementation and unit TEST");
    const { view: retainedView } = e3Data(await readMutationSnapshot({ project, version: next,
      selection: { files: [], chunks: [] } }), "capture the confirmed index before counting evidence reads");
    const readRetainedIndex = () => withoutGenerationSpecReads(project, () => readIndexedAcceptanceGeneration(retainedView));
    const retainedIndex = await readRetainedIndex();
    const signed = e3Data(retainedIndex.result, "verify both artifacts using the retained, signed analysis");
    expect(signed.check.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "GENERATION_INVALID", file: widthTarget, chunk: width }),
      expect.objectContaining({ code: "GENERATION_INVALID", file: widthTestTarget, chunk: widthTest }),
    ]));
    expect(signed.check.issues.filter(({ chunk, file }) => chunk === implementation || chunk === unitTest ||
      file === tddFile || file === implementationTarget || file === unitTarget)).toEqual([]);
    const proofs = [implementation, unitTest].map(owner => {
      const receipt = signed.receipts.find(candidate => candidate.owner === owner);
      if (receipt === undefined) throw new Error("Expected the real signed artifact for " + owner);
      const delivery = signed.ledger.records.find(({ id }) => id === receipt.deliveryId);
      const result = signed.ledger.records.find(({ id }) => id === receipt.id);
      const proof = (record: typeof delivery) => record?.manifest.sources.find(({ id }) => id === "generation-indexed-acceptance/1");
      const accepted = proof(delivery);
      expect(accepted).toMatchObject({ kind: "graph", view: "current", version: next,
        state: "loaded", sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
      expect(proof(result)).toEqual(accepted);
      expect(result?.manifest.sources).toContainEqual(expect.objectContaining({ id: "generation-indexed-selection/1" }));
      return accepted?.sha256;
    });
    expect(new Set(proofs).size).toBe(2);
    const sourcePath = retained.source.path;
    expect(retainedIndex.files.filter(file => file === sourcePath)).toEqual([sourcePath]);

    const unitReceipt = signed.receipts.find(({ owner }) => owner === unitTest);
    if (unitReceipt === undefined) throw new Error("Expected the signed unit TEST in the shared analysis fixture");
    const unitPair = new Set([unitReceipt.id, unitReceipt.deliveryId]);
    const registry = vi.spyOn(Evidence, "readRecords").mockResolvedValueOnce({ ok: true, data: { ...signed.ledger,
      records: signed.ledger.records.map(record => {
        if (!unitPair.has(record.id)) return record;
        const sources = record.manifest.sources.map(source => source.id === "generation-indexed-acceptance/1"
          ? { ...source, sha256: proofs[0]! } : source);
        return { ...record, manifest: e3Data(Evidence.bindSources({ policyVersion: record.manifest.policyVersion, sources }),
          "bind the implementation's accepted view to the wrong target") };
      }) } });
    try {
      const checked = await readRetainedIndex();
      const rejected = e3Data(checked.result, "reject the independently mismatched reference to the shared record");
      expect(checked.files.filter(file => file === sourcePath)).toEqual([sourcePath]);
      expect(rejected.check.issues).toContainEqual(expect.objectContaining({ code: "GENERATION_SPEC_CHANGED",
        chunk: unitTest, file: tddFile, message: expect.stringContaining("generation-indexed-acceptance/1") }));
      expect(rejected.check.issues.filter(({ chunk, file }) => chunk === implementation || file === implementationTarget)).toEqual([]);
    } finally {
      registry.mockRestore();
    }
    const source = path.join(workspace.root, sourcePath);
    const originalSource = fs.readFileSync(source);
    for (const changed of [null, Buffer.concat([originalSource, Buffer.from("\n# Changed accepted analysis\n")])]) {
      if (changed === null) fs.unlinkSync(source);
      else fs.writeFileSync(source, changed);
      try {
        const expected = changed === null ? { code: "SOURCE_MISSING", file: sourcePath } : { code: "SOURCE_INVALID", file: leafFile };
        expect((await readRetainedIndex()).result).toMatchObject({ ok: false, code: expected.code,
          details: { issues: expect.arrayContaining([expect.objectContaining(expected)]) } });
      } finally {
        fs.writeFileSync(source, originalSource);
      }
    }
  };

  it("keeps the original only for the exact module owner and current reviewed sources", { timeout: 180_000 },
    () => checkDirectModuleReuse("reviewed-sources"));
  it("authenticates the selected named public clause in ordinary module TEST receipts", { timeout: 180_000 },
    () => checkDirectModuleReuse("named-clause"));
  it("requires a new root TEST receipt for a reviewed project-public interface and reuses its unchanged successor", { timeout: 180_000 },
    () => checkDirectModuleReuse("root-publication"));
  it("registers a merged root TEST receipt across public contract formats only with its original evidence", { timeout: 180_000 },
    () => checkDirectModuleReuse("root-contract-format"));
  it("verifies coexisting projection generations and inherits their actual parent evidence", { timeout: 180_000 },
    () => checkDirectModuleReuse("projection-generation"));
  it("retains a leaf module TEST after parent prose changes and rejects a changed public signature", { timeout: 180_000 },
    () => checkDirectModuleReuse("leaf-interface"));
  it("retains prior ordinary TDD and module TEST evidence after an FSD reconfirmation with no new writes", { timeout: 180_000 },
    () => checkDirectModuleReuse("fsd-reopen"));
  it("verifies ordinary and unit reuses after confirming an earlier retained TDD in the new round", { timeout: 180_000 },
    () => checkDirectModuleReuse("retained-reconfirmation"));
  it("renews a verified baseline module TEST after reopening only TDD and still runs all TESTs", { timeout: 180_000 },
    () => checkDirectModuleReuse("tdd-reopen"));
  it("collects two groups when signing a direct module TEST and renews the same-version reuse without listing again", { timeout: 180_000 },
    () => checkDirectModuleReuse("same-version-tdd-reopen"));
  it("rechecks historical group proofs before registering complete same-version TEST reuse", { timeout: 180_000 },
    () => checkDirectModuleReuse("legacy-group-coverage"));
  it("reuses ordinary artifacts and unit TESTs from a merged parent after execution-only changes", { timeout: 180_000 },
    () => checkDirectModuleReuse("unit-execution"));
  it("reuses ordinary artifacts and unit TESTs from a merged parent after execution-only changes with historical owned source ranges", { timeout: 180_000 },
    () => checkDirectModuleReuse("unit-execution", true));
  it("authenticates checkout reuse across merged parents and keeps active artifact identity exact", { timeout: 300_000 },
    () => checkDirectModuleReuse("checkout-handoff"));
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
    writeRepositories(root.cwd, { hostUrl: ".", docsUrl: "project-docs", hostBranch: "main", docsBranch: "main" });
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
